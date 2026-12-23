'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAdapter, launch } = require('../../desktop/agents/opencode.cjs');

const config = { cwd: '/work dir', url: 'http://127.0.0.1:12345/mcp', token: 'private-mcp-token' };
const capabilities = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
const sessionId = 'session-1';
const permission = {
  sessionId,
  toolCall: { toolCallId: 'id', kind: 'execute', title: '查看状态', rawInput: { command: 'git status' } },
  options: [
    { kind: 'allow_always', optionId: 'always' },
    { kind: 'reject_once', optionId: 'no' },
    { kind: 'allow_once', optionId: 'yes' },
  ],
};

function fixture({ init = capabilities, session = { sessionId }, approve } = {}) {
  const requests = [];
  const notifications = [];
  const events = [];
  const rpc = {
    onNotification(handler) { this.receive = handler; },
    onRequest(handler) { this.ask = handler; },
    onClose(handler) { this.close = handler; },
    notify(method, params) { notifications.push({ method, params }); },
    async request(method, params, timeout) {
      requests.push({ method, params, timeout });
      if (method === 'initialize') return init;
      if (method === 'session/new') return session;
      assert.equal(method, 'session/prompt');
      this.prompt = Promise.withResolvers();
      return this.prompt.promise;
    },
    update(update, id = sessionId) { this.receive('session/update', { sessionId: id, update }); },
    finish(stopReason = 'end_turn') { this.prompt.resolve({ stopReason }); },
  };
  const adapter = createAdapter({ ...config, rpc, emit: event => events.push(event), approve });
  return { adapter, rpc, requests, notifications, events };
}

test('OpenCode passes authenticated HTTP MCP only in session/new and reuses the ACP session', async () => {
  assert.deepEqual(launch(config), { args: ['acp'], env: {} });
  const { adapter, rpc, requests } = fixture();
  await adapter.start();
  assert.equal(requests[0].method, 'initialize');
  assert.equal(requests[0].params.protocolVersion, 1);
  assert.deepEqual(requests[0].params.clientCapabilities, {});
  assert.equal(requests[1].method, 'session/new');
  assert.deepEqual(requests[1].params, {
    cwd: config.cwd,
    mcpServers: [{
      name: 'framepilot', type: 'http', url: config.url,
      headers: [{ name: 'Authorization', value: 'Bearer ' + config.token }],
    }],
  });
  for (const text of ['第一轮', '继续']) {
    const turn = adapter.send(text);
    assert.deepEqual(requests.at(-1), {
      method: 'session/prompt', timeout: 0, params: { sessionId, prompt: [{ type: 'text', text }] },
    });
    rpc.finish();
    await turn;
  }
  assert.equal(requests.length, 4);
});

test('OpenCode rejects incompatible ACP, missing HTTP capability, and absent session IDs', async () => {
  for (const init of [{ ...capabilities, protocolVersion: 2 }, { protocolVersion: 1, agentCapabilities: {} }]) {
    const { adapter, requests } = fixture({ init });
    await assert.rejects(adapter.start(), /ACP|HTTP/);
    assert.equal(requests.length, 1);
  }
  await assert.rejects(fixture({ session: {} }).adapter.start(), /会话/);
});

test('OpenCode emits only assistant text and deduplicated tool state for this turn', async () => {
  const { adapter, rpc, events } = fixture();
  await adapter.start();
  const message = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const turn = adapter.send('检查');
  rpc.update(message('错误会话'), 'another');
  rpc.update({ ...message('用户输入'), sessionUpdate: 'user_message_chunk' });
  rpc.update({ ...message('内部推理'), sessionUpdate: 'agent_thought_chunk' });
  rpc.update(message('开始'));
  rpc.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'framepilot_list', status: 'pending' });
  const patch = { sessionUpdate: 'tool_call_update', toolCallId: 'a', rawOutput: config.token };
  rpc.update({ ...patch, status: 'in_progress' });
  rpc.update({ ...patch, status: 'completed', title: config.token });
  rpc.update(message('完成'));
  rpc.finish();
  await turn;
  rpc.update(message('过期'));
  assert.deepEqual(events, [
    { type: 'text', text: '开始' },
    { type: 'tool', text: 'framepilot_list', status: 'running' },
    { type: 'tool', text: 'framepilot_list', status: 'completed' },
    { type: 'text', text: '完成' },
  ]);
});

test('OpenCode prompts only for the active session and never grants persistent permissions', async () => {
  const approvals = [];
  const { adapter, rpc } = fixture({ approve: async item => approvals.push(item) === 1 });
  await adapter.start();
  const turn = adapter.send('检查');
  const ask = changes => rpc.ask('session/request_permission', { ...permission, ...changes });
  assert.deepEqual(await ask(), { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.match(approvals[0].detail, /git status/);
  assert.deepEqual(await ask(), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(await ask({ toolCall: { ...permission.toolCall, rawInput: { command: config.token } } }),
    { outcome: { outcome: 'selected', optionId: 'no' } });
  for (const change of [{ sessionId: 'other' }, { options: [permission.options[0]] }]) {
    assert.deepEqual(await ask(change), { outcome: { outcome: 'cancelled' } });
  }
  await assert.rejects(rpc.ask('fs/write_text_file', { sessionId }), { code: -32601 });
  assert.equal(approvals.length, 2);
  rpc.finish();
  await turn;
});

test('OpenCode cancellation ends pending permission requests and waits for session/prompt to stop', async () => {
  const { adapter, rpc, notifications } = fixture({ approve: () => new Promise(() => {}) });
  await adapter.start();
  const turn = adapter.send('测试');
  const reply = rpc.ask('session/request_permission', permission);
  await adapter.cancel();
  await adapter.cancel();
  assert.deepEqual(await reply, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(notifications, [{ method: 'session/cancel', params: { sessionId } }]);
  await assert.rejects(adapter.send('重叠'));
  rpc.finish('cancelled');
  await assert.rejects(turn, { name: 'AbortError' });
  const next = adapter.send('下一轮');
  rpc.finish('refusal');
  await assert.rejects(next, /拒绝/);
});

test('OpenCode surfaces login guidance on ACP auth_required errors', async () => {
  const { adapter, rpc } = fixture();
  await adapter.start();
  const turn = adapter.send('测试');
  rpc.prompt.reject(Object.assign(new Error('Authentication required'), { code: -32000 }));
  await assert.rejects(turn, /opencode auth login/);
});
