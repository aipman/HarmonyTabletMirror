'use strict';

const { safeText } = require('../core/activity-log.cjs');
const { name, version } = require('../../package.json');

function launch() {
  return { args: ['acp'], env: {} };
}

function handleError(error) {
  if (error?.code === -32000) throw Object.assign(new Error('请在终端运行 opencode auth login 后重试'), { code: error.code });
  throw error;
}

function createAdapter({ rpc, cwd, url, token, emit, approve }) {
  let sessionId;
  let turn;

  async function start() {
    const info = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name, version },
    });
    if (info?.protocolVersion !== 1 || info.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new Error('请升级 OpenCode 至支持 ACP v1 和 HTTP MCP 的版本');
    }
    // ACP session/new has no per-server status. The MCP listener verifies the connection.
    const session = await rpc.request('session/new', {
      cwd,
      mcpServers: [{
        type: 'http', name: 'framepilot', url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
      }],
    }).catch(handleError);
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('OpenCode 未返回会话 ID');
    sessionId = session.sessionId;
  }

  rpc.onRequest(async (method, params) => {
    if (method !== 'session/request_permission') {
      throw Object.assign(new Error('不支持该 ACP 请求'), { code: -32601 });
    }
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const current = turn;
    const call = params?.toolCall;
    if (!current || current.cancelled || params?.sessionId !== sessionId || !call || !Array.isArray(params.options)) {
      return cancelled;
    }
    const once = kind => params.options.find(item => item?.kind === kind && typeof item.optionId === 'string')?.optionId;
    const allow = once('allow_once');
    const reject = once('reject_once');
    const selected = optionId => optionId ? { outcome: { outcome: 'selected', optionId } } : cancelled;
    if (!allow || allow === reject) return cancelled;
    const paths = Array.isArray(call.locations) ? call.locations.map(location => location?.path) : [];
    const input = call.rawInput;
    const details = [call.kind !== 'other' && call.kind, call.title, input?.command, input?.cmd, input?.cwd, input?.workdir, ...paths]
      .filter(value => typeof value === 'string' && value);
    const detail = [...new Set(details)].join('\n');
    if (!detail || safeText(detail, token, 1024) !== detail) return selected(reject);
    const accepted = await Promise.race([
      approve({ title: '允许 OpenCode 执行此操作？', detail }),
      current.done.promise,
    ]);
    if (!sessionId || current !== turn || current.cancelled) return cancelled;
    return selected(accepted === true ? allow : reject);
  });

  rpc.onNotification((method, params) => {
    if (method !== 'session/update' || !turn || turn.cancelled || params?.sessionId !== sessionId) return;
    const update = params.update;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const text = update.content.text;
      if (typeof text === 'string' && text) emit({ type: 'text', text: text.replaceAll(token, '[redacted]') });
      return;
    }
    if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) || !update.toolCallId) return;
    const previous = turn.tools.get(update.toolCallId);
    if (update.sessionUpdate === 'tool_call_update' && !update.status) return;
    const status = ['completed', 'failed'].includes(update.status) ? update.status : 'running';
    if (previous?.status === status) return;
    const text = previous?.text || safeText(update.title, token) || safeText(update.kind, token) || 'OpenCode';
    turn.tools.set(update.toolCallId, { text, status });
    emit({ type: 'tool', text, status });
  });

  rpc.onClose(() => {
    sessionId = undefined;
    turn?.done.resolve();
  });

  async function send(text) {
    if (!sessionId) throw new Error('OpenCode 会话尚未就绪');
    if (turn) throw new Error('OpenCode 正在处理上一条消息');
    turn = { tools: new Map(), done: Promise.withResolvers(), cancelled: false };
    try {
      const reply = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 0).catch(handleError);
      if (turn.cancelled || reply?.stopReason === 'cancelled') {
        throw Object.assign(new Error('已取消'), { name: 'AbortError', code: 'CANCELLED' });
      }
      if (reply?.stopReason === 'refusal') throw new Error('OpenCode 拒绝了本次请求');
      if (reply?.stopReason === 'max_tokens') throw new Error('OpenCode 已达到模型输出长度上限');
      if (reply?.stopReason !== 'end_turn') throw new Error('OpenCode 未完成本次请求');
    } finally {
      turn.done.resolve();
      turn = undefined;
    }
  }

  async function cancel() {
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    turn.done.resolve();
    await rpc.notify('session/cancel', { sessionId });
  }

  return { start, send, cancel };
}

module.exports = { launch, createAdapter };
