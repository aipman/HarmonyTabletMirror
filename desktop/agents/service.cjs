'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const { translator } = require('../shared/i18n.js');
const { findCli } = require('./cli.cjs');
const { startRpc } = require('./rpc.cjs');
const { openBridge, turnContext } = require('./framepilot.cjs');

const providers = {
  codex: { name: 'Codex', ...require('./codex.cjs') },
  opencode: { name: 'OpenCode', ...require('./opencode.cjs') },
};
const message = z.strictObject({
  text: z.string().trim().min(1).max(16000),
  selection: z.object({}).passthrough().nullable().default(null),
});

function redact(value, token) {
  const text = String(value || '');
  return (token ? text.replaceAll(token, '[redacted]') : text)
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]');
}

// An agent may echo a credential across multiple token boundaries. Only hold
// back an ambiguous suffix, so normal chat text still streams immediately.
function streamOutput(token, emit) {
  let tail = '';
  return (event) => {
    if (event?.type === 'tool') {
      emit({ type: 'tool', text: redact(event.text, token).slice(0, 512), status: event.status });
      return;
    }
    const text = (tail + (event?.text || '')).replaceAll(token, '[redacted]');
    let keep = event ? Math.min(text.length, token.length - 1) : 0;
    while (keep && !text.endsWith(token.slice(0, keep))) keep--;
    tail = text.slice(text.length - keep);
    if (text.length > keep) emit({ type: 'text', text: text.slice(0, text.length - keep) });
  };
}

function createAgentService({
  mirror, locale, emit, onActivity, confirmPluginChange, libraryDialog,
  locate = findCli, spawnRpc = startRpc, bridge = openBridge,
}) {
  const t = translator(locale);
  let active;
  let closing = Promise.resolve();

  function state() {
    return { state: active?.state ?? 'disconnected', provider: active?.id ?? null };
  }

  function setState(next) {
    if (active) active.state = next;
    emit({ type: 'state', ...state() });
  }

  function status() {
    return {
      ...state(),
      providers: Object.entries(providers).map(([id, { name }]) => {
        const cli = locate(id);
        return { id, name, installed: !!cli, path: cli?.args[0] || cli?.path };
      }),
    };
  }

  function approve(session, { title, detail }) {
    if (active !== session || session.state !== 'running' || session.approvals.size >= 8) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = randomUUID();
      session.approvals.set(id, resolve);
      emit({ type: 'approval', id, title: t(redact(title, session.bridge.token)), detail: redact(detail, session.bridge.token) });
    });
  }

  function answer({ id, allow }) {
    const resolve = active?.approvals.get(id);
    if (!resolve || typeof allow !== 'boolean') throw new Error(t('此授权请求已失效'));
    active.approvals.delete(id);
    emit({ type: 'approvalEnd', id });
    resolve(allow && active.state === 'running');
  }

  function denyAll(session) {
    for (const resolve of session.approvals.values()) resolve(false);
    session.approvals.clear();
  }

  function disconnect() {
    if (!active) return closing;
    const session = active;
    active = null;
    session.controller.abort();
    clearTimeout(session.stopTimeout);
    denyAll(session);
    setState('disconnected');
    closing = (async () => {
      // A connection may be interrupted while creating the directory or server.
      await session.opening?.catch(() => {});
      // Leave the endpoint available for the CLI's final DELETE. The signal
      // above already prevents any further tool calls.
      await session.rpc?.close();
      await session.bridge?.close();
      // Never recursively delete files created by a user-approved CLI command.
      if (session.cwd) await fs.rmdir(session.cwd).catch(() => {});
    })();
    return closing;
  }

  async function connect(id) {
    if (typeof id !== 'string' || !Object.hasOwn(providers, id)) throw new Error(t('不支持此 Agent'));
    if (active && active.state !== 'ready') throw new Error(t('请先结束当前操作'));
    const previous = disconnect();
    const session = { id, controller: new AbortController(), approvals: new Map() };
    const { signal } = session.controller;
    const provider = providers[id];
    active = session;
    setState('connecting');
    const confirm = request => approve(session, request);
    session.opening = (async () => {
      await previous;
      signal.throwIfAborted();
      const cli = locate(id);
      if (!cli) throw new Error(t('未找到本机命令，请先安装后重新检测'));
      session.cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-chat-'));
      signal.throwIfAborted();
      session.bridge = await bridge({
        mirror, locale, signal, onActivity, confirmPluginChange, libraryDialog,
        turn: () => session.turn, approve: confirm,
      });
      signal.throwIfAborted();
      const { url, token } = session.bridge;
      const options = { url, token, cwd: session.cwd };
      const rpc = spawnRpc(cli, provider.launch(options), session.cwd);
      session.rpc = rpc;
      session.adapter = provider.createAdapter({
        ...options, rpc, approve: confirm,
        emit: event => {
          if (active === session && session.state === 'running') session.turn.output(event);
        },
      });
      rpc.onClose(error => {
        if (active !== session) return;
        if (session.state === 'connecting') {
          session.controller.abort(error);
          return;
        }
        void disconnect();
        emit({ type: 'error', text: redact(error.message, token).slice(0, 600) });
      });
    })();

    let timer;
    try {
      await session.opening;
      signal.throwIfAborted();
      // Session creation alone can succeed even if ACP silently discarded
      // a server. Require an authenticated tools/list from this exact CLI.
      await Promise.race([
        Promise.all([session.adapter.start(), session.bridge.ready]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(t('接入超时，请检查本机 Agent 和 MCP 设置'))), 45000);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      signal.throwIfAborted();
      setState('ready');
    } catch (error) {
      if (active === session) await disconnect();
      throw new Error(provider.name + ' · ' + redact(t(error.message), session.bridge?.token).slice(0, 600));
    } finally {
      clearTimeout(timer);
    }
  }

  function send(input) {
    const session = active;
    if (session?.state !== 'ready') throw new Error(t('请等待 Agent 就绪'));
    const parsed = message.safeParse(input);
    if (!parsed.success) throw new Error(t('消息或引用无效'));
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session.controller.signal]);
    const context = turnContext(parsed.data, mirror, locale, signal);
    const output = streamOutput(session.bridge.token, emit);
    session.turn = { ...context, controller, output };
    setState('running');
    // IPC acknowledges dispatch immediately. Completion and errors are events
    // so the panel can still approve or interrupt a running request.
    void (async () => {
      try {
        await session.adapter.send(context.prompt);
      } catch (error) {
        if (!signal.aborted) {
          controller.abort();
          emit({ type: 'error', text: redact(t(error.message), session.bridge.token).slice(0, 1000) });
        }
      } finally {
        if (active === session) {
          clearTimeout(session.stopTimeout);
          denyAll(session);
          if (!signal.aborted) output();
          session.turn = null;
          setState('ready');
        }
      }
    })();
  }

  function cancel() {
    const session = active;
    if (session?.state !== 'running') return;
    const current = session.turn;
    setState('stopping');
    current.controller.abort();
    denyAll(session);
    const stop = () => {
      if (active !== session || session.turn !== current) return;
      void disconnect();
      emit({ type: 'error', text: t('Agent 未响应停止请求，已断开连接') });
    };
    session.stopTimeout = setTimeout(stop, 6000);
    session.adapter.cancel().catch(stop);
  }

  return { status, connect, send, cancel, answer, disconnect };
}

module.exports = { createAgentService };
