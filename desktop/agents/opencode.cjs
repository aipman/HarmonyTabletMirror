'use strict';

const { safeText } = require('../core/activity-log.cjs');
const { toolTrace } = require('./tool-trace.cjs');
const { name, version } = require('../../package.json');

function launch(_options, env = process.env) {
  // OpenCode also opens configured MCP servers before registering the private
  // ACP endpoint. Shadow only our current and legacy entries in this process.
  const source = env.OPENCODE_CONFIG_CONTENT?.trim();
  const errors = [];
  const config = source ? require('jsonc-parser').parse(source, errors, { allowTrailingComma: true }) : {};
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (errors.length || !object(config) || (config.mcp !== undefined && !object(config.mcp))) {
    throw new Error('请检查 OpenCode 的 OPENCODE_CONFIG_CONTENT 配置');
  }
  config.mcp ??= {};
  for (const id of ['vibe_testing', 'framepilot', 'harmony_device']) config.mcp[id] = { enabled: false };
  return { args: ['acp'], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } };
}

function handleError(error) {
  if (error?.code === -32000) throw Object.assign(new Error('请在终端运行 opencode auth login 后重试'), { code: error.code });
  throw error;
}

function selector(options, category, fallbackId = category) {
  return Array.isArray(options) && options.find(option =>
    option?.type === 'select' && typeof option.id === 'string' && option.id.trim() &&
    (option.category === category || (!option.category && [category, fallbackId].includes(option.id))));
}

function choicesFor(options, legacy = false) {
  const choices = new Map();
  for (const item of Array.isArray(options) ? options : []) {
    for (const option of Array.isArray(item?.options) ? item.options : [item]) {
      const id = legacy ? option?.modelId : option?.value;
      if (typeof id !== 'string' || !id.trim() || choices.has(id)) continue;
      const name = typeof option.name === 'string' && option.name.trim() ? option.name : id;
      choices.set(id, { id, name });
    }
  }
  return choices;
}

function modelOptions({ configOptions, models } = {}, defaults) {
  // Older ACP servers use session.models instead of a select config option.
  const model = selector(configOptions, 'model');
  const current = model ? model.currentValue : models?.currentModelId;
  const choices = model ? choicesFor(model.options) : choicesFor(models?.availableModels, true);
  // ACP reports reasoning settings only for the currently selected model.
  const effort = model && selector(configOptions, 'thought_level', 'effort');
  const levels = choicesFor(effort?.options);
  const active = choices.get(current);
  const currentEffort = active && levels.has(effort?.currentValue) ? effort.currentValue : undefined;
  if (active && levels.size) {
    active.efforts = [...levels.values()];
    if (levels.has('default')) defaults.set(current, 'default');
    else if (!levels.has(defaults.get(current)) && currentEffort) defaults.set(current, currentEffort);
    if (levels.has(defaults.get(current))) active.defaultEffort = defaults.get(current);
  }
  return {
    configId: model?.id, effortId: effort?.id, currentEffort,
    current: typeof current === 'string' && current.trim() ? current : null,
    models: [...choices.values()],
  };
}

function createAdapter({ rpc, cwd, url, token, emit, approve }) {
  let sessionId;
  let nativeSteering = false;
  let turn;
  let selection;
  let preparing = false;
  const defaults = new Map();

  async function start() {
    const info = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name, version },
    });
    if (info?.protocolVersion !== 1 || info.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new Error('请升级 OpenCode 至支持 ACP v1 和 HTTP MCP 的版本');
    }
    nativeSteering = info._meta?.steering?.supported === true;
    // ACP session/new has no per-server status. The MCP listener verifies the connection.
    const session = await rpc.request('session/new', {
      cwd,
      mcpServers: [{
        type: 'http', name: 'vibe_testing', url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
      }],
    }).catch(handleError);
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('OpenCode 未返回会话 ID');
    sessionId = session.sessionId;
    selection = modelOptions(session, defaults);
  }

  async function models(modelId) {
    if (!sessionId) throw new Error('OpenCode 会话尚未就绪');
    if (modelId) {
      if (turn || preparing) throw new Error('OpenCode 正在处理上一条消息');
      if (modelId !== selection.current) {
        preparing = true;
        try {
          await selectModel(modelId);
          if (!sessionId) throw new Error('OpenCode 会话尚未就绪');
        } finally {
          preparing = false;
        }
      }
    }
    return {
      current: selection.current, models: selection.models,
      ...(selection.configId && { dynamicEfforts: true }),
      ...(selection.currentEffort && { currentEffort: selection.currentEffort }),
    };
  }

  async function configure(configId, value) {
    const previous = selection;
    const result = await rpc.request('session/set_config_option', { sessionId, configId, value }).catch(handleError);
    // A config_option_update may already have changed the active model or level.
    const confirmed = modelOptions(result || {}, defaults);
    if (selection === previous) {
      selection = confirmed.configId ? confirmed : { ...previous, current: null, currentEffort: undefined };
    }
    return confirmed;
  }

  async function selectModel(modelId) {
    if (!selection.models.some(entry => entry.id === modelId)) throw new Error('OpenCode 模型不可用，请重新选择');
    let confirmedId = modelId;
    if (selection.configId) {
      const confirmed = await configure(selection.configId, modelId);
      confirmedId = confirmed.current;
    } else {
      const previous = selection;
      await rpc.request('session/set_model', { sessionId, modelId }).catch(handleError);
      if (selection === previous) selection.current = modelId;
    }
    if (confirmedId !== modelId || selection.current !== modelId) throw new Error('OpenCode 未确认模型切换，消息未发送');
  }

  rpc.onRequest(async (method, params) => {
    if (method !== 'session/request_permission') {
      throw Object.assign(new Error('不支持该 ACP 请求'), { code: -32601 });
    }
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const current = turn;
    const call = params?.toolCall;
    if (!current?.prompting || current.cancelled || !sessionId || params?.sessionId !== sessionId ||
        typeof call?.toolCallId !== 'string' || !call.toolCallId.trim() || !Array.isArray(params.options)) {
      return cancelled;
    }
    // Never let an ambiguous option ID select an allow_always rule.
    const once = kind => {
      const options = params.options.filter(item => item?.kind === kind);
      const id = options[0]?.optionId;
      if (options.length === 1 && typeof id === 'string' && id.trim() &&
          params.options.filter(item => item?.optionId === id).length === 1) return id;
    };
    const allow = once('allow_once');
    const reject = once('reject_once');
    const selected = optionId => optionId ? { outcome: { outcome: 'selected', optionId } } : cancelled;
    if (!allow) return cancelled;
    // The desktop validates the grant even when it needs no prompt details.
    let detail = '';
    if (!current.fullAccess) {
      const paths = Array.isArray(call.locations) ? call.locations.map(location => location?.path) : [];
      const input = call.rawInput;
      const details = [call.kind !== 'other' && call.kind, call.title, input?.command, input?.cmd, input?.cwd, input?.workdir, ...paths]
        .filter(value => typeof value === 'string' && value);
      detail = [...new Set(details)].join('\n');
      if (!detail || safeText(detail, token, 1024) !== detail) return selected(reject);
    }
    const accepted = await Promise.race([
      approve({ title: '允许 OpenCode 执行此操作？', detail }),
      current.done.promise,
    ]);
    if (!sessionId || current !== turn || current.cancelled) return cancelled;
    return selected(accepted === true ? allow : reject);
  });

  rpc.onNotification((method, params) => {
    if (method !== 'session/update' || !sessionId || params?.sessionId !== sessionId) return;
    const update = params.update;
    if (update?.sessionUpdate === 'config_option_update') {
      selection = modelOptions(update, defaults);
      return;
    }
    if (!turn?.prompting || turn.cancelled) return;
    if (update?.sessionUpdate === 'agent_thought_chunk') {
      // ACP thoughts are not public summaries. Report the phase, never their content.
      if (!turn.thinking) emit({ type: 'phase', phase: 'thinking' });
      turn.thinking = true;
      return;
    }
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      turn.thinking = false;
      const text = update.content.text;
      if (typeof text === 'string' && text) emit({ type: 'text', text: text.replaceAll(token, '[redacted]') });
      return;
    }
    if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) || !update.toolCallId) return;
    turn.thinking = false;
    const previous = turn.tools.get(update.toolCallId);
    if (update.sessionUpdate === 'tool_call_update' && !update.status && !previous) return;
    const state = update.status ?? previous?.status;
    const status = ['completed', 'failed'].includes(state) ? state : 'running';
    if (previous && previous.status !== 'running' && status !== previous.status) return;
    const command = update.rawInput?.command ?? update.rawInput?.cmd;
    const shell = previous?.text === '执行命令' || !!command || update.kind === 'execute';
    const title = /^[\w.-]+$/.test(update.title || '') && safeText(update.title, token);
    const text = shell ? '执行命令' : previous?.text || title || safeText(update.kind, token) || 'OpenCode';
    const patch = toolTrace({ id: update.toolCallId, text, status, input: update.rawInput, command,
      paths: !shell && Array.isArray(update.locations) ? update.locations.map(item => item?.path) : undefined,
      output: shell ? undefined : update.rawOutput, exitCode: update.rawOutput?.metadata?.exit }, token);
    // A pending call may acquire arguments or an exit code in a later patch.
    if (previous && Object.keys(patch).every(key => previous[key] === patch[key])) return;
    const event = { ...previous, ...patch };
    turn.tools.set(update.toolCallId, event);
    emit(event);
  });

  rpc.onClose(() => {
    sessionId = undefined;
    turn?.done.resolve();
  });

  function ensureActive() {
    if (turn.cancelled) throw Object.assign(new Error('已取消'), { name: 'AbortError', code: 'CANCELLED' });
    if (!sessionId) throw new Error('OpenCode 会话尚未就绪');
  }

  async function send(text, modelId, effort, accessMode = 'default') {
    if (!sessionId) throw new Error('OpenCode 会话尚未就绪');
    if (turn || preparing) throw new Error('OpenCode 正在处理上一条消息');
    turn = { tools: new Map(), steers: new Set(), done: Promise.withResolvers(),
      fullAccess: accessMode === 'full', cancelled: false, prompting: false };
    try {
      if (typeof modelId === 'string' && modelId.trim() && modelId !== selection.current) {
        await selectModel(modelId);
        ensureActive();
      }
      if (effort != null) {
        const expected = modelId || selection.current;
        const model = selection.models.find(entry => entry.id === expected);
        if (!selection.effortId || !model?.efforts?.some(item => item.id === effort)) {
          throw new Error('OpenCode 推理强度不可用，请重新选择');
        }
        if (selection.currentEffort !== effort) {
          const confirmed = await configure(selection.effortId, effort);
          ensureActive();
          if (confirmed.current !== expected || confirmed.currentEffort !== effort ||
              selection.current !== expected || selection.currentEffort !== effort) {
            throw new Error('OpenCode 未确认推理强度，消息未发送');
          }
        }
      }
      turn.prompting = true;
      const reply = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 0).catch(handleError);
      if (turn.cancelled || reply?.stopReason === 'cancelled') {
        throw Object.assign(new Error('已取消'), { name: 'AbortError', code: 'CANCELLED' });
      }
      if (reply?.stopReason === 'refusal') throw new Error('OpenCode 拒绝了本次请求');
      if (reply?.stopReason === 'max_tokens') throw new Error('OpenCode 已达到模型输出长度上限');
      if (reply?.stopReason !== 'end_turn') throw new Error('OpenCode 未完成本次请求');
    } finally {
      // ACP steering is session-scoped. Drain in-flight requests before
      // releasing the device or accepting a new turn in the same session.
      turn.ending = true;
      if (turn.steers.size) await Promise.allSettled(turn.steers);
      turn.done.resolve();
      turn = undefined;
    }
  }

  async function steer(text) {
    const current = turn;
    if (!sessionId || !current?.prompting || current.ending || current.cancelled) {
      throw new Error('当前任务已结束或尚未就绪，请重新发送');
    }
    const params = { sessionId, prompt: [{ type: 'text', text }] };
    if (nativeSteering) {
      const task = rpc.request('_session/steering', params).catch(handleError);
      current.steers.add(task);
      try {
        const reply = await task;
        // promptRequired means the target turn has gone idle. Never issue a
        // new prompt in its place, including for an unknown or failed response.
        if (reply?.outcome === 'promptRequired') throw new Error('当前任务已结束或尚未就绪，请重新发送');
        if (reply?.outcome !== 'injected') throw new Error('Agent 未确认收到引导，请检查会话后再试');
        return { delivery: 'steered' };
      } finally {
        current.steers.delete(task);
      }
    }
    // OpenCode v1 admits additional session/prompt messages while busy. Its
    // only acknowledgement is the final stopReason, not a delivery receipt.
    const failed = () => {
      if (sessionId && turn === current && !current.cancelled) {
        emit({ type: 'error', text: 'Agent 未确认收到引导，请检查会话后再试' });
      }
    };
    const task = rpc.request('session/prompt', params, 0)
      .then(reply => { if (reply?.stopReason !== 'end_turn') failed(); }, failed)
      .finally(() => current.steers.delete(task));
    current.steers.add(task);
    return { delivery: 'submitted' };
  }

  async function cancel() {
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    turn.done.resolve();
    if (turn.prompting) await rpc.notify('session/cancel', { sessionId });
  }

  return { start, models, send, steer, cancel };
}

module.exports = { launch, createAdapter };
