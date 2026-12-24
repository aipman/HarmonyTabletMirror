'use strict';

const { z } = require('zod');
const { translator } = require('../shared/i18n.js');
const { selectionLimit } = require('../core/user-selection.cjs');
const { findCli } = require('./cli.cjs');
const { createDeviceAccess } = require('./device-access.cjs');
const { createConnection } = require('./connection.cjs');

const providers = {
  codex: { name: 'Codex', ...require('./codex.cjs') },
  opencode: { name: 'OpenCode', ...require('./opencode.cjs') },
};
const sessionKey = z.string().uuid();
const reference = z.object({}).passthrough();
const optionId = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/).refine(id => !!id.trim());
const message = z.strictObject({
  sessionId: sessionKey,
  provider: z.string(),
  modelId: optionId.optional(),
  effort: optionId.optional(),
  text: z.string().trim().min(1).max(16000),
  // The turn's private selection store validates and snapshots each target.
  selection: reference.or(z.array(reference).max(selectionLimit)).nullable().default(null),
  selectionLabels: z.array(z.string().min(1).max(512)).max(selectionLimit).optional(),
}).refine(({ selection, selectionLabels }) => !selectionLabels ||
  selectionLabels.length === (Array.isArray(selection) ? selection.length : Number(!!selection)));

function createAgentService(options) {
  const { locale, emit, locate = findCli } = options;
  const t = translator(locale);
  // A successfully connected provider becomes available to all conversations.
  // Open a separate private CLI thread lazily for each (conversation, provider).
  const connected = new Set();
  const modelChoices = new Map();
  const disconnecting = new Set();
  const sessions = new Map();
  const closing = new Set();
  let deviceOwner = null;
  const deviceAccess = createDeviceAccess(owner => {
    deviceOwner = owner;
    emit({ type: 'device', owner });
  });

  function providerList() {
    return Object.entries(providers).map(([id, { name }]) => {
      const cli = locate(id);
      return { id, name, installed: !!cli, path: cli?.args[0] || cli?.path, connected: connected.has(id) };
    });
  }

  function changed() {
    emit({ type: 'providers', providers: providerList() });
  }

  function status() {
    return {
      providers: providerList(), deviceOwner,
      sessions: Array.from(sessions.values(), s => ({ sessionId: s.id, provider: s.active, state: s.state })),
    };
  }

  function checkProvider(provider) {
    if (typeof provider !== 'string' || !Object.hasOwn(providers, provider)) throw new Error(t('不支持此 Agent'));
    if (disconnecting.has(provider)) throw new Error(t('正在断开该 Agent，请稍后重试'));
  }

  function current(session) {
    return sessions.get(session.id) === session;
  }

  function setState(session, provider, state) {
    session.state = state;
    session.active = state === 'ready' ? null : provider;
    emit({ type: 'state', sessionId: session.id, provider, state });
  }

  function dispose(connection) {
    const done = connection.close().catch(error => {
      console.error('Could not close agent resources', error.code);
    });
    closing.add(done);
    done.finally(() => closing.delete(done));
    return done;
  }

  function attach(session, provider) {
    const owned = () => current(session) && session.links.get(provider) === connection;
    function publish(event) {
      if (owned()) emit({ ...event, sessionId: session.id, provider });
    }
    const connection = createConnection({
      ...options, provider, backend: providers[provider], sessionId: session.id, deviceAccess,
      emit: publish,
      onExit(text) {
        if (!owned()) return;
        publish({ type: 'error', text });
        session.links.delete(provider);
        void dispose(connection);
        if (session.active === provider) setState(session, provider, 'ready');
        if (![...sessions.values()].some(s => s.links.has(provider))) {
          connected.delete(provider);
          modelChoices.delete(provider);
          changed();
        }
      },
    });
    session.links.set(provider, connection);
    return connection;
  }

  async function dispatch({ sessionId, provider }, input) {
    if (!sessionKey.safeParse(sessionId).success) throw new Error(t('会话标识无效'));
    checkProvider(provider);
    if (input && !connected.has(provider)) throw new Error(t('请先接入所选 Agent'));
    let session = sessions.get(sessionId);
    if (session?.active) throw new Error(t('请先结束当前操作'));
    if (!session) {
      session = { id: sessionId, links: new Map(), history: [], active: null };
      sessions.set(sessionId, session);
    }
    let connection = session.links.get(provider);
    try {
      if (!connection) {
        // A new conversation starts its own CLI asynchronously. Snapshot the
        // nested region coordinates now, before the caller can change them.
        if (input?.selection) input.selection = structuredClone(input.selection);
        setState(session, provider, 'connecting');
        connection = attach(session, provider);
        try {
          await connection.start();
          if (!current(session) || session.state === 'stopping' || session.links.get(provider) !== connection) {
            throw new Error(t('会话已关闭'));
          }
        } catch (error) {
          session.links.delete(provider);
          await dispose(connection);
          throw error;
        }
      }
      if (!input) {
        connected.add(provider);
        changed();
        setState(session, provider, 'ready');
        return;
      }
      // Share only recent visible Q&A from this conversation on a handoff.
      // Never replay prompts, attachments, tool output, approvals or errors.
      const last = session.history.findLastIndex(entry => entry.source === connection.key);
      const history = session.history.slice(last + 1).map(({ user, assistant }) => ({ user, assistant }));
      setState(session, provider, 'running');
      connection.send(input, history, reply => {
        if (!current(session) || session.links.get(provider) !== connection) return;
        if (reply !== null) {
          session.history.push({ source: connection.key, user: input.text.slice(-2000), assistant: reply });
          if (session.history.length > 4) session.history.shift();
        }
        setState(session, provider, 'ready');
      });
    } catch (error) {
      if (current(session)) setState(session, provider, 'ready');
      throw error;
    }
  }

  async function models({ sessionId, provider, modelId }) {
    if (!sessionKey.safeParse(sessionId).success) throw new Error(t('会话标识无效'));
    checkProvider(provider);
    if (!connected.has(provider)) throw new Error(t('请先接入所选 Agent'));
    // ACP exposes effort choices only for its selected model. An explicit
    // selection must run on this conversation's own private connection.
    if (modelId !== undefined) {
      if (!optionId.safeParse(modelId).success) throw new Error(t('模型不可用，请重新选择'));
      if (!sessions.get(sessionId)?.links.has(provider)) await dispatch({ sessionId, provider });
      const session = sessions.get(sessionId);
      if (!session?.links.has(provider)) throw new Error(t('会话已关闭'));
      if (session.active) throw new Error(t('请先结束当前操作'));
    }
    const own = sessions.get(sessionId);
    if (!own?.links.has(provider) && modelChoices.has(provider)) {
      return modelChoices.get(provider);
    }
    const source = own?.links.has(provider) ? own : [...sessions.values()].find(s => s.links.has(provider));
    if (!source) return { current: null, models: [] };
    const connection = source.links.get(provider);
    const result = await connection.models(modelId);
    if (!current(source) || source.links.get(provider) !== connection) throw new Error(t('会话已关闭'));
    // Do not leak session preferences into a blank conversation.
    const choices = result.dynamicEfforts
      ? { current: null, dynamicEfforts: true, models: result.models.map(({ id, name }) => ({ id, name })) }
      : { current: null, models: result.models };
    if (result.models.length) modelChoices.set(provider, choices);
    return source === own ? result : choices;
  }

  function send(input) {
    const parsed = message.safeParse(input);
    if (!parsed.success) throw new Error(t('消息或引用无效'));
    return dispatch(parsed.data, parsed.data);
  }

  function cancel(sessionId) {
    const session = sessions.get(sessionId);
    if (!session?.active || session.state === 'stopping') return;
    setState(session, session.active, 'stopping');
    session.links.get(session.active)?.cancel();
  }

  function answer({ sessionId, id, allow }) {
    const session = sessions.get(sessionId);
    if (session?.state !== 'running') throw new Error(t('此授权请求已失效'));
    session.links.get(session.active).answer({ id, allow });
  }

  async function disconnect(provider) {
    checkProvider(provider);
    if (deviceAccess.ownerProvider() === provider || [...sessions.values()].some(s => s.active === provider)) {
      throw new Error(t('该 Agent 正在运行或占用设备，请结束任务后再断开'));
    }
    disconnecting.add(provider);
    connected.delete(provider);
    modelChoices.delete(provider);
    try {
      changed();
      const pending = [];
      for (const session of sessions.values()) {
        const link = session.links.get(provider);
        if (link) {
          session.links.delete(provider);
          pending.push(dispose(link));
        }
      }
      await Promise.all(pending);
    } finally {
      disconnecting.delete(provider);
    }
  }

  async function close(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    session.history.length = 0;
    await Promise.all([...session.links.values()].map(dispose));
  }

  async function closeAll() {
    connected.clear();
    modelChoices.clear();
    await Promise.all([...sessions.keys()].map(close));
    await Promise.all(closing);
  }

  return { status, connect: target => dispatch(target), models, send, cancel, answer, disconnect, close, closeAll };
}

module.exports = { createAgentService };
