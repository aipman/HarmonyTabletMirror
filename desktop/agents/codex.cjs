'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { safeText } = require('../core/activity-log.cjs');
const { version, productName } = require('../../package.json');

function launch({ url, token }) {
  const endpoint = JSON.stringify(url);
  return {
    args: [
      'app-server', '--listen', 'stdio://',
      // FramePilot confirms sensitive actions in the MCP handlers. Preserve per-tool overrides.
      '-c', `mcp_servers.framepilot={url=${endpoint}, required=true, bearer_token_env_var="FRAMEPILOT_MCP_TOKEN", default_tools_approval_mode="approve"}`,
      // Codex merges overrides into the user's settings. Even a disabled entry needs a transport.
      '-c', `mcp_servers.harmony_device={url=${endpoint}, enabled=false}`,
      '-c', 'shell_environment_policy.filters.FRAMEPILOT_MCP_TOKEN="exclude"',
    ],
    env: { FRAMEPILOT_MCP_TOKEN: token },
  };
}

async function waitForTools(rpc, threadId, url) {
  const deadline = Date.now() + 12000;
  do {
    const { data } = await rpc.request('mcpServerStatus/list', {
      threadId, serverName: 'framepilot', detail: 'toolsAndAuthOnly',
    }, Math.max(1, deadline - Date.now()));
    const server = data.find(entry => entry.name === 'framepilot');
    if (server?.httpUrl && server.httpUrl !== url) throw new Error('Codex 连接的帧控台 MCP 地址不匹配');
    if (['authenticationRequired', 'failed', 'cancelled', 'disabled'].includes(server?.runtimeStatus)) {
      throw new Error('Codex 无法连接帧控台 MCP 服务');
    }
    const names = Object.keys(server?.tools || {});
    if (names.length && (!server.runtimeStatus || server.runtimeStatus === 'connected')) return new Set(names);
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error('Codex 未加载帧控台 MCP 工具，请检查连接后重试');
}

function createAdapter({ rpc, cwd, url, token, emit, approve }) {
  let threadId;
  let tools;
  let active;
  let closed;
  const redact = text => token ? text.replaceAll(token, '[redacted]') : text;

  async function start() {
    await rpc.request('initialize', { clientInfo: { name: 'framepilot', title: productName, version } });
    rpc.notify('initialized', {});
    const { thread, sandbox } = await rpc.request('thread/start', {
      cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
    });
    if (!thread?.id) throw new Error('Codex 未返回会话 ID');
    if (sandbox?.type && sandbox.type !== 'readOnly') throw new Error('Codex 未启用只读沙箱');
    tools = await waitForTools(rpc, thread.id, url);
    threadId = thread.id;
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

  function itemEvent(turn, item, done) {
    if (item.type === 'agentMessage') {
      if (done && item.text && !turn.streamed.has(item.id)) emit({ type: 'text', text: redact(item.text) });
      return;
    }
    let text;
    if (item.type === 'mcpToolCall') text = safeText(`${item.server}.${item.tool}`, token);
    else if (item.type === 'commandExecution') text = safeText(item.command, token) || '执行命令';
    else if (item.type === 'fileChange') {
      text = '修改文件';
      if (!done) turn.files.set(item.id, item.changes.map(change => change.path).join('\n'));
    } else return;
    const status = !done ? 'running' : item.status === 'completed' ? 'completed' : 'failed';
    emit({ type: 'tool', text, status });
  }

  rpc.onNotification((method, params) => {
    const turn = active;
    if (!turn || params.threadId !== threadId) return;
    // App Server can send turn/started before replying to turn/start.
    if (method === 'turn/started') turn.id ??= params.turn.id;
    if (!turn.id || (params.turnId || params.turn?.id) !== turn.id) return;
    if (method === 'turn/completed') return complete(turn, params.turn);
    if (turn.cancelled) return;
    if (method === 'error' && !params.willRetry) turn.error = params.error?.message;
    if (method === 'item/agentMessage/delta' && params.delta) {
      turn.streamed.add(params.itemId);
      emit({ type: 'text', text: redact(params.delta) });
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
      if (!current() || params.serverName !== 'framepilot' || params.mode !== 'form' ||
          params.requestedSchema?.type !== 'object' || Object.keys(params.requestedSchema.properties || {}).length ||
          meta?.codex_approval_kind !== 'mcp_tool_call' || !tools.has(meta.tool_name)) return decline;
      const args = safeText(JSON.stringify(meta.tool_params || {}), token, 1024);
      const accepted = await approve({ title: 'Codex · framepilot', detail: meta.tool_name + '\n' + args });
      // An empty form accepts this call only. Never return the session or always persistence options.
      return accepted === true && current() ? { action: 'accept', content: {} } : decline;
    }
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    let title;
    let detail;
    if (method === 'item/commandExecution/requestApproval') {
      title = '允许 Codex 执行此命令？';
      detail = [params.command, params.cwd, params.networkApprovalContext?.host, params.reason].filter(Boolean).join('\n');
      if (!params.command || (params.kind && params.kind !== 'command')) return { decision: 'decline' };
    } else if (method === 'item/fileChange/requestApproval') {
      title = '允许 Codex 修改文件？';
      // grantRoot asks for writes to a directory for the remainder of the session.
      const paths = turn?.files.get(params.itemId);
      if (!paths || params.grantRoot != null) return { decision: 'decline' };
      detail = [paths, params.reason].filter(Boolean).join('\n');
    } else throw new Error('不支持此 Codex 请求');
    if (!current() || safeText(detail, token, 1024) !== detail) return { decision: 'decline' };
    const accepted = await approve({ title, detail });
    return { decision: accepted === true && current() ? 'accept' : 'decline' };
  });

  async function send(text) {
    if (closed) throw closed;
    if (!threadId || active) throw new Error('Codex 会话尚未就绪或正在执行');
    return new Promise((resolve, reject) => {
      const turn = { resolve, reject, streamed: new Set(), files: new Map() };
      active = turn;
      turn.started = rpc.request('turn/start', { threadId, input: [{ type: 'text', text }] })
        .then(({ turn: result }) => {
          if (!result?.id) throw new Error('Codex 未返回任务 ID');
          turn.id = result.id;
          if (result.status && result.status !== 'inProgress') complete(turn, result);
        })
        .catch(error => finish(turn, error));
    });
  }

  async function cancel() {
    const turn = active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    await turn.started;
    if (active === turn) await rpc.request('turn/interrupt', { threadId, turnId: turn.id }, 5000);
  }

  return { start, send, cancel };
}

module.exports = { launch, createAdapter };
