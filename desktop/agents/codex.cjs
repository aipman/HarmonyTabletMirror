'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { safeText } = require('../core/activity-log.cjs');
const { toolTrace } = require('./tool-trace.cjs');
const { name, version, productName } = require('../../package.json');

function launch({ url, token }) {
  const endpoint = JSON.stringify(url);
  return {
    args: [
      'app-server', '--listen', 'stdio://',
      // Vibe Testing confirms sensitive actions in the MCP handlers. Preserve per-tool overrides.
      '-c', `mcp_servers.vibe_testing={url=${endpoint}, required=true, bearer_token_env_var="VIBE_TESTING_MCP_TOKEN", default_tools_approval_mode="approve"}`,
      // Codex merges overrides into the user's settings. Even a disabled entry needs a transport.
      '-c', `mcp_servers.framepilot={url=${endpoint}, enabled=false}`,
      '-c', `mcp_servers.harmony_device={url=${endpoint}, enabled=false}`,
      '-c', 'shell_environment_policy.filters.VIBE_TESTING_MCP_TOKEN="exclude"',
    ],
    env: { VIBE_TESTING_MCP_TOKEN: token },
  };
}

async function waitForTools(rpc, threadId, url) {
  const deadline = Date.now() + 12000;
  do {
    const { data } = await rpc.request('mcpServerStatus/list', {
      threadId, serverName: 'vibe_testing', detail: 'toolsAndAuthOnly',
    }, Math.max(1, deadline - Date.now()));
    const server = data.find(entry => entry.name === 'vibe_testing');
    if (server?.httpUrl && server.httpUrl !== url) throw new Error('Codex 连接的氛围测试 MCP 地址不匹配');
    if (['authenticationRequired', 'failed', 'cancelled', 'disabled'].includes(server?.runtimeStatus)) {
      throw new Error('Codex 无法连接氛围测试 MCP 服务');
    }
    const names = Object.keys(server?.tools || {});
    if (names.length && (!server.runtimeStatus || server.runtimeStatus === 'connected')) return new Set(names);
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error('Codex 未加载氛围测试 MCP 工具，请检查连接后重试');
}

function createAdapter({ rpc, cwd, url, token, emit, approve }) {
  let threadId;
  let modelProvider;
  let currentModel = null;
  let catalog = new Map();
  let initialEffort;
  let threadEffort;
  let sentAccessOverride = false;
  let tools;
  let active;
  let closed;
  const redact = text => token ? text.replaceAll(token, '[redacted]') : text;
  const validLevel = id => typeof id === 'string' && id.trim() && !/[\x00-\x1f\x7f]/.test(id) && safeText(id, token) === id;

  async function start() {
    await rpc.request('initialize', { clientInfo: { name, title: productName, version } });
    rpc.notify('initialized', {});
    const { thread, sandbox, model, modelProvider: provider, reasoningEffort } = await rpc.request('thread/start', {
      cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
    });
    if (!thread?.id) throw new Error('Codex 未返回会话 ID');
    if (sandbox?.type && sandbox.type !== 'readOnly') throw new Error('Codex 未启用只读沙箱');
    tools = await waitForTools(rpc, thread.id, url);
    threadId = thread.id;
    modelProvider = provider;
    currentModel = typeof model === 'string' && model.trim() ? model : null;
    const configured = reasoningEffort ?? thread.reasoningEffort;
    if (validLevel(configured)) initialEffort = threadEffort = configured;
  }

  const supports = (model, effort) => model?.efforts?.some(option => option.id === effort);
  const defaultFor = model => supports(model, initialEffort) ? initialEffort : model?.defaultEffort;

  async function models() {
    if (closed) throw closed;
    if (!threadId) throw new Error('Codex 会话尚未就绪或正在执行');
    const choices = new Map();
    const cursors = new Set();
    const params = { includeHidden: false };
    if (modelProvider) params.modelProvider = modelProvider;
    for (;;) {
      const { data, nextCursor } = await rpc.request('model/list', { ...params }) || {};
      if (!Array.isArray(data)) throw new Error('Codex 模型列表无效');
      for (const entry of data) {
        // The picker ID may differ from the model slug accepted by turn/start.
        const id = entry?.model ?? entry?.id;
        if (entry?.hidden || typeof id !== 'string' || !id.trim() || choices.has(id)) continue;
        const name = typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName : id;
        const model = { id, name };
        const levels = new Map();
        for (const item of Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : []) {
          const level = item?.reasoningEffort;
          if (!validLevel(level) || levels.has(level)) continue;
          const option = { id: level, name: level };
          const description = item.description;
          if (typeof description === 'string' && description.trim() && safeText(description, token, 512) === description) {
            option.description = description;
          }
          levels.set(level, option);
        }
        if (levels.size) model.efforts = [...levels.values()];
        if (levels.has(entry.defaultReasoningEffort)) model.defaultEffort = entry.defaultReasoningEffort;
        choices.set(id, model);
      }
      if (!nextCursor) break;
      if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) throw new Error('Codex 模型列表无效');
      cursors.add(nextCursor);
      params.cursor = nextCursor;
    }
    catalog = choices;
    const model = catalog.get(currentModel);
    const currentEffort = supports(model, threadEffort) ? threadEffort : defaultFor(model);
    return {
      current: currentModel, models: [...catalog.values()],
      ...(initialEffort && { initialEffort }), ...(currentEffort && { currentEffort }),
    };
  }

  function finish(turn, error) {
    if (active !== turn) return;
    active = null;
    if (error) turn.reject(error);
    else turn.resolve();
  }

  rpc.onClose(error => {
    closed = error || new Error('Codex 连接已断开');
    if (active) finish(active, closed);
  });

  function complete(turn, result) {
    if (result.status === 'completed') return finish(turn);
    if (result.status === 'interrupted') {
      return finish(turn, Object.assign(new Error('已取消'), { name: 'AbortError' }));
    }
    finish(turn, new Error(redact(result.error?.message || turn.error || 'Codex 执行失败')));
  }

  function confirmModel(turn, model) {
    // A notification can precede the start response. Keep the last confirmed
    // value when a later message has no model of its own.
    if (typeof model === 'string' && model.trim()) turn.model = model;
    if (turn.model) currentModel = turn.model;
    if (turn.effort) threadEffort = turn.effort;
  }

  function messageEvent(turn, id, value) {
    if (turn.commentary.has(id)) emit({ type: 'progress', id, text: redact(value) });
    else emit({ type: 'text', text: redact(value) });
  }

  function itemEvent(turn, item, done) {
    if (item.type === 'agentMessage') {
      if (item.phase === 'commentary') turn.commentary.add(item.id);
      if (done && item.text && !turn.streamed.has(item.id)) messageEvent(turn, item.id, item.text);
      return;
    }
    if (item.type === 'reasoning') {
      // Only the app-server's public summaries are meant for display.
      if (!done) emit({ type: 'phase', phase: 'thinking' });
      else if (!turn.summaries.has(item.id) && Array.isArray(item.summary) && item.summary.length) {
        emit({ type: 'summary', id: item.id, text: redact(item.summary.join('\n')) });
      }
      return;
    }
    let text;
    if (item.type === 'mcpToolCall') text = safeText(`${item.server}.${item.tool}`, token);
    else if (item.type === 'dynamicToolCall' || item.type === 'collabAgentToolCall') {
      text = /^[\w.-]+$/.test(item.tool || '') ? safeText(item.tool, token) : item.type;
    } else if (item.type === 'webSearch' || item.type === 'imageView') text = item.type;
    else if (item.type === 'commandExecution') text = '执行命令';
    else if (item.type === 'fileChange') {
      text = '修改文件';
      if (!done) turn.files.set(item.id, item.changes.map(change => change.path).join('\n'));
    } else return;
    // webSearch and imageView signal completion via item/completed only.
    const success = item.status === 'completed' || item.status == null && ['webSearch', 'imageView'].includes(item.type);
    const status = !done ? 'running' : success ? 'completed' : 'failed';
    emit(toolTrace({ id: item.id, text, status, input: item.arguments, output: item.result,
      paths: item.changes?.map(change => change.path), command: item.command,
      exitCode: item.exitCode, durationMs: item.durationMs }, token));
  }

  rpc.onNotification((method, params) => {
    const turn = active;
    if (!turn || params.threadId !== threadId) return;
    // App Server can send turn/started before replying to turn/start.
    if (method === 'turn/started') turn.id ??= params.turn.id;
    if (!turn.id || (params.turnId || params.turn?.id) !== turn.id) return;
    if (method === 'model/rerouted') return confirmModel(turn, params.toModel);
    if (method === 'turn/started' || method === 'turn/completed') {
      confirmModel(turn, params.model || params.turn?.model);
    }
    if (method === 'turn/completed') return complete(turn, params.turn);
    if (turn.cancelled) return;
    if (method === 'error' && !params.willRetry) turn.error = params.error?.message;
    if (method === 'item/agentMessage/delta' && params.delta) {
      turn.streamed.add(params.itemId);
      messageEvent(turn, params.itemId, params.delta);
    }
    if (method === 'item/reasoning/summaryTextDelta' && params.delta) {
      const previous = turn.summaries.get(params.itemId);
      const index = params.summaryIndex ?? 0;
      turn.summaries.set(params.itemId, index);
      const separator = previous !== undefined && previous !== index ? '\n' : '';
      emit({ type: 'summary', id: params.itemId, text: separator + redact(params.delta) });
    }
    if (method === 'item/started' || method === 'item/completed') {
      itemEvent(turn, params.item, method === 'item/completed');
    }
  });

  rpc.onRequest(async (method, params) => {
    const turn = active;
    const current = () => turn && turn === active && !turn.cancelled &&
      params.threadId === threadId && turn.id && params.turnId === turn.id;
    if (method === 'mcpServer/elicitation/request') {
      const meta = params._meta;
      const decline = { action: 'decline', content: null };
      if (!current() || params.serverName !== 'vibe_testing' || params.mode !== 'form' ||
          params.requestedSchema?.type !== 'object' || Object.keys(params.requestedSchema.properties || {}).length ||
          meta?.codex_approval_kind !== 'mcp_tool_call' || !tools.has(meta.tool_name)) return decline;
      const detail = turn.fullAccess ? ''
        : meta.tool_name + '\n' + safeText(JSON.stringify(meta.tool_params || {}), token, 1024);
      const accepted = await approve({ title: 'Codex · vibe_testing', detail });
      // An empty form accepts this call only. Never return the session or always persistence options.
      return accepted === true && current() ? { action: 'accept', content: {} } : decline;
    }
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    let title;
    let detail = '';
    if (method === 'item/commandExecution/requestApproval') {
      title = '允许 Codex 执行此命令？';
      if (typeof params.command !== 'string' || !params.command.trim() ||
          (params.kind != null && params.kind !== 'command')) return { decision: 'decline' };
      if (!turn?.fullAccess) {
        detail = [params.command, params.cwd, params.networkApprovalContext?.host, params.reason].filter(Boolean).join('\n');
      }
    } else if (method === 'item/fileChange/requestApproval') {
      title = '允许 Codex 修改文件？';
      // grantRoot asks for writes to a directory for the remainder of the session.
      const paths = turn?.files.get(params.itemId);
      if (!paths || params.grantRoot != null) return { decision: 'decline' };
      if (!turn.fullAccess) detail = [paths, params.reason].filter(Boolean).join('\n');
    } else throw new Error('不支持此 Codex 请求');
    if (!current() || safeText(detail, token, 1024) !== detail) return { decision: 'decline' };
    const accepted = await approve({ title, detail });
    return { decision: accepted === true && current() ? 'accept' : 'decline' };
  });

  async function send(text, modelId, effort, accessMode = 'default') {
    if (closed) throw closed;
    if (!threadId || active) throw new Error('Codex 会话尚未就绪或正在执行');
    return new Promise((resolve, reject) => {
      const params = { threadId, input: [{ type: 'text', text }] };
      if (typeof modelId === 'string' && modelId.trim()) params.model = modelId;
      const model = catalog.get(params.model || currentModel);
      const overridden = threadEffort !== initialEffort;
      const switching = params.model && params.model !== currentModel;
      if (effort) {
        if (!supports(model, effort)) throw new Error('当前模型不支持该推理强度，请重新选择');
        params.effort = effort;
      } else if (threadEffort && (overridden || switching)) {
        // Codex keeps the previous effort across model changes, even for
        // effort: null. Restore the initial CLI preference or this model's default.
        const fallback = defaultFor(model);
        if (!fallback && overridden) throw new Error('Codex 无法恢复默认推理强度，请选择具体档位或新建会话');
        if (fallback && fallback !== threadEffort) params.effort = fallback;
      }
      // Codex persists turn/start overrides on this thread. Once attempted,
      // always specify both policies, even after a failed or cancelled turn.
      const fullAccess = accessMode === 'full';
      if (fullAccess || sentAccessOverride) {
        params.sandboxPolicy = fullAccess ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false };
        params.approvalPolicy = fullAccess ? 'never' : 'on-request';
        sentAccessOverride = true;
      }
      const turn = { resolve, reject, fullAccess, streamed: new Set(), commentary: new Set(), summaries: new Map(),
        files: new Map(), model: params.model, effort: params.effort };
      active = turn;
      turn.started = rpc.request('turn/start', params)
        .then(({ turn: result, model }) => {
          if (active !== turn) return;
          if (!result?.id) throw new Error('Codex 未返回任务 ID');
          turn.id = result.id;
          if (result.status !== 'failed' || model || result.model) confirmModel(turn, model || result.model);
          if (result.status && result.status !== 'inProgress') complete(turn, result);
        })
        .catch(error => finish(turn, error));
    });
  }

  async function steer(text) {
    const turn = active;
    if (turn && !turn.cancelled && !turn.id) await turn.started;
    if (!turn?.id || active !== turn || turn.cancelled) throw new Error('当前任务已结束或尚未就绪，请重新发送');
    const expectedTurnId = turn.id;
    const reply = await rpc.request('turn/steer', {
      threadId, expectedTurnId, input: [{ type: 'text', text }],
    });
    if (reply?.turnId !== expectedTurnId) throw new Error('Agent 未确认收到引导，请检查会话后再试');
    return { delivery: 'steered' };
  }

  async function cancel() {
    const turn = active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    await turn.started;
    if (active === turn) await rpc.request('turn/interrupt', { threadId, turnId: turn.id }, 5000);
  }

  return { start, models, send, steer, cancel };
}

module.exports = { launch, createAdapter };
