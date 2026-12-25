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

function fixture({ init = capabilities, session = { sessionId }, approve, select, steer } = {}) {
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
      if (method === '_session/steering') return steer(params);
      if (method === 'session/set_config_option' || method === 'session/set_model') return select(params);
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

test('OpenCode shadows only desktop MCP aliases in child config, preserving models and unrelated servers', () => {
  const disabled = { enabled: false };
  const scoped = { vibe_testing: disabled, framepilot: disabled, harmony_device: disabled };
  const inline = `{
    // This provider and the unrelated MCP must remain available.
    "model": "local/model",
    "mcp": {
      "framepilot": { "type": "remote", "url": "http://old", "headers": { "Authorization": "old-value" } },
      "other": { "type": "local", "command": ["other"] },
    },
  }`;
  const parent = { OPENCODE_CONFIG_CONTENT: inline };
  const { args, env } = launch(config, parent);
  assert.deepEqual(args, ['acp']);
  assert.equal(parent.OPENCODE_CONFIG_CONTENT, inline);
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT), {
    model: 'local/model', mcp: { ...scoped, other: { type: 'local', command: ['other'] } },
  });
  for (const value of [undefined, ' ', '{}']) {
    const result = launch(config, { OPENCODE_CONFIG_CONTENT: value });
    assert.deepEqual(JSON.parse(result.env.OPENCODE_CONFIG_CONTENT), { mcp: scoped });
  }
  for (const value of ['{ "key": "secret"', 'null', '[]', '{"mcp":false}']) {
    assert.throws(() => launch(config, { OPENCODE_CONFIG_CONTENT: value }),
      error => /OPENCODE_CONFIG_CONTENT/.test(error.message) && !error.message.includes('secret'));
  }
});

test('OpenCode passes authenticated HTTP MCP only in session/new and reuses the ACP session', async () => {
  const { adapter, rpc, requests } = fixture();
  await adapter.start();
  assert.equal(requests[0].method, 'initialize');
  assert.equal(requests[0].params.protocolVersion, 1);
  assert.deepEqual(requests[0].params.clientCapabilities, {});
  assert.equal(requests[1].method, 'session/new');
  assert.deepEqual(requests[1].params, {
    cwd: config.cwd,
    mcpServers: [{
      name: 'vibe_testing', type: 'http', url: config.url,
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

function configOptions(currentValue) {
  return [
    { type: 'select', id: 'mode', category: 'mode', currentValue: 'build', options: [] },
    {
      type: 'select', id: 'picker', category: 'model', currentValue,
      options: [
        { group: 'a', name: 'Provider A', options: [{ value: 'a/model', name: 'A / Model' }] },
        { group: 'b', name: 'Provider B', options: [{ value: 'b/model', name: 'B / Model' }] },
      ],
    },
  ];
}

function withEffort(model, currentValue = 'low', ids = ['low', 'deep', 'default']) {
  return { configOptions: [
    ...configOptions(model),
    { type: 'select', id: 'speed', category: 'speed', currentValue: 'fast', options: [{ value: 'fast' }] },
    { type: 'select', id: 'thinking', category: 'thought_level', currentValue,
      options: [{ group: 'levels', name: 'Levels', options: ids.map(value => ({ value, name: value.toUpperCase() })) }] },
  ] };
}

test('OpenCode discovers model-specific reasoning levels before the first prompt and can restore default', async () => {
  const session = { sessionId, configOptions: configOptions('a/model') };
  const { adapter, requests, rpc } = fixture({ session, select: ({ configId, value }) =>
    configId === 'picker' ? withEffort(value) : withEffort('b/model', value) });
  await adapter.start();
  assert.equal((await adapter.models()).dynamicEfforts, true);
  const result = await adapter.models('b/model');
  assert.equal(result.current, 'b/model');
  assert.equal(result.currentEffort, 'low');
  assert.equal(result.models[0].efforts, undefined);
  assert.equal(result.models[1].defaultEffort, 'default');
  assert.deepEqual(result.models[1].efforts, [
    { id: 'low', name: 'LOW' }, { id: 'deep', name: 'DEEP' }, { id: 'default', name: 'DEFAULT' },
  ]);
  assert.deepEqual(requests.slice(2).map(r => r.params.value), ['b/model']);
  for (const effort of ['deep', 'default']) {
    const sent = adapter.send('question', 'b/model', effort);
    assert.deepEqual(requests.at(-1).params, { sessionId, configId: 'thinking', value: effort });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.at(-1).method, 'session/prompt');
    assert.deepEqual(requests.at(-1).params.prompt, [{ type: 'text', text: 'question' }]);
    rpc.finish();
    await sent;
    assert.equal((await adapter.models()).currentEffort, effort);
  }
  rpc.update({ sessionUpdate: 'config_option_update', configOptions: configOptions('a/model') });
  assert.equal((await adapter.models()).currentEffort, undefined);
  await assert.rejects(adapter.send('question', 'a/model', 'deep'), /强度不可用/);
});

test('OpenCode selects model before effort and keeps the original level if ACP offers no default', async () => {
  const session = { sessionId, ...withEffort('a/model') };
  const { adapter, requests, rpc } = fixture({ session, select: ({ configId, value }) =>
    withEffort('b/model', configId === 'picker' ? 'off' : value, ['off', 'on']) });
  await adapter.start();
  const sent = adapter.send('question', 'b/model', 'on');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.slice(2, 4).map(r => r.params.value), ['b/model', 'on']);
  rpc.finish();
  await sent;
  const result = await adapter.models();
  assert.equal(result.currentEffort, 'on');
  assert.equal(result.models[1].defaultEffort, 'off');
  await assert.rejects(adapter.send('question', 'b/model', 'deep'), /强度不可用/);
});

test('OpenCode handles an uncategorized effort selector and never treats speed or mode as reasoning', async () => {
  const session = { sessionId, ...withEffort('a/model') };
  const selector = session.configOptions.at(-1);
  delete selector.category;
  selector.id = 'effort';
  const { adapter, requests, rpc } = fixture({ session });
  await adapter.start();
  const sent = adapter.send('hello', undefined, 'low');
  assert.equal(requests.at(-1).method, 'session/prompt');
  rpc.finish();
  await sent;
  selector.category = 'speed';
  rpc.update({ sessionUpdate: 'config_option_update', configOptions: session.configOptions });
  const result = await adapter.models();
  assert.equal(result.currentEffort, undefined);
  assert.ok(result.models.every(model => !model.efforts));
  await assert.rejects(adapter.send('question', undefined, 'low'), /强度不可用/);
});

test('OpenCode never prompts on refused, unconfirmed or conflicted reasoning choices', async () => {
  const session = { sessionId, ...withEffort('a/model') };
  for (const select of [() => ({}), () => session, () => withEffort('b/model', 'deep'),
    () => withEffort('a/model', 'deep', ['low']), () => { throw new Error('refused'); }]) {
    const { adapter, requests } = fixture({ session, select });
    await adapter.start();
    await assert.rejects(adapter.send('question', 'a/model', 'deep'), /未确认|refused/);
    assert.deepEqual(requests.slice(2).map(r => r.method), ['session/set_config_option']);
  }
  const { adapter, requests, rpc } = fixture({ session, select: () => withEffort('a/model', 'deep') });
  await adapter.start();
  const sent = adapter.send('question', 'a/model', 'deep');
  rpc.update({ sessionUpdate: 'config_option_update', ...withEffort('a/model', 'low') });
  await assert.rejects(sent, /未确认/);
  assert.equal((await adapter.models()).currentEffort, 'low');
  assert.equal(requests.at(-1).method, 'session/set_config_option');
});

test('OpenCode prevents concurrent model preparation and honors cancellation during effort configuration', async () => {
  const session = { sessionId, ...withEffort('a/model') };
  const pending = Promise.withResolvers();
  const { adapter, requests, notifications } = fixture({ session, select: ({ configId, value }) =>
    configId === 'picker' ? withEffort(value) : pending.promise });
  await adapter.start();
  const preparing = adapter.models('b/model');
  await assert.rejects(adapter.send('question', 'a/model'), /正在处理/);
  await preparing;
  const sent = adapter.send('question', 'b/model', 'deep');
  await assert.rejects(adapter.models('a/model'), /正在处理/);
  await adapter.cancel();
  pending.resolve(withEffort('b/model', 'deep'));
  await assert.rejects(sent, { name: 'AbortError' });
  assert.equal(requests.at(-1).method, 'session/set_config_option');
  assert.deepEqual(notifications, []);
});

test('OpenCode switches by provider-qualified ID before prompting and tracks config updates while idle', async () => {
  const session = { sessionId, configOptions: configOptions('a/model') };
  const { adapter, requests, rpc } = fixture({ session, select: ({ value }) => ({ configOptions: configOptions(value) }) });
  await adapter.start();
  assert.deepEqual(await adapter.models(), {
    dynamicEfforts: true,
    current: 'a/model', models: [{ id: 'a/model', name: 'A / Model' }, { id: 'b/model', name: 'B / Model' }],
  });
  const sent = adapter.send('hello', 'b/model');
  assert.deepEqual(requests.at(-1), {
    method: 'session/set_config_option', params: { sessionId, configId: 'picker', value: 'b/model' }, timeout: undefined,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1).method, 'session/prompt');
  rpc.finish();
  await sent;
  const update = { sessionUpdate: 'config_option_update', configOptions: configOptions('a/model') };
  rpc.update(update, 'another session');
  assert.equal((await adapter.models()).current, 'b/model');
  rpc.update(update);
  assert.equal((await adapter.models()).current, 'a/model');
  const next = adapter.send('continue', 'a/model');
  rpc.finish();
  await next;
  assert.equal(requests.filter(r => r.method === 'session/set_config_option').length, 1);
});

test('OpenCode never prompts after an unknown, refused or unconfirmed model selection', async () => {
  const session = { sessionId, configOptions: configOptions('a/model') };
  for (const select of [() => session, () => ({}), () => { throw new Error('refused'); }]) {
    const { adapter, requests } = fixture({ session, select });
    await adapter.start();
    await assert.rejects(adapter.send('hello', 'unknown'), /不可用/);
    await assert.rejects(adapter.send('hello', 'b/model'), /未确认|refused/);
    assert.deepEqual(requests.slice(2).map(r => r.method), ['session/set_config_option']);
  }
});

test('OpenCode stops if config updates conflict with a pending model switch', async () => {
  const pending = Promise.withResolvers();
  const session = { sessionId, configOptions: configOptions('a/model') };
  const { adapter, rpc, requests } = fixture({ session, select: () => pending.promise });
  await adapter.start();
  const sent = adapter.send('hello', 'b/model');
  pending.resolve({ configOptions: configOptions('b/model') });
  rpc.update({
    sessionUpdate: 'config_option_update',
    configOptions: [{
      id: 'model', type: 'select', currentValue: 'c/model',
      options: [{ value: 'c/model', name: 'C' }],
    }],
  });
  await assert.rejects(sent, /未确认/);
  assert.deepEqual(await adapter.models(), {
    dynamicEfforts: true, current: 'c/model', models: [{ id: 'c/model', name: 'C' }],
  });
  assert.equal(requests.at(-1).method, 'session/set_config_option');
});

test('OpenCode cancellation during selection prevents dispatch and permission requests', async () => {
  const pending = Promise.withResolvers();
  const session = { sessionId, configOptions: configOptions('a/model') };
  const { adapter, rpc, requests } = fixture({ session, select: () => pending.promise });
  await adapter.start();
  const sent = adapter.send('hello', 'b/model');
  await assert.rejects(adapter.send('duplicate'));
  await assert.rejects(adapter.steer('too early'));
  assert.deepEqual(await rpc.ask('session/request_permission', permission), { outcome: { outcome: 'cancelled' } });
  await adapter.cancel();
  pending.resolve({ configOptions: configOptions('b/model') });
  await assert.rejects(sent, { name: 'AbortError' });
  assert.equal(requests.at(-1).method, 'session/set_config_option');
});

test('OpenCode supports legacy models and keeps unconfigured sessions usable', async () => {
  const session = {
    sessionId, models: { currentModelId: 'old', availableModels: [{ modelId: 'new', name: 'New' }] },
  };
  const { adapter, rpc, requests } = fixture({ session, select: () => ({}) });
  await adapter.start();
  assert.deepEqual(await adapter.models(), { current: 'old', models: [{ id: 'new', name: 'New' }] });
  const sent = adapter.send('hello', 'new');
  assert.equal(requests.at(-1).method, 'session/set_model');
  assert.deepEqual(requests.at(-1).params, { sessionId, modelId: 'new' });
  await new Promise(resolve => setImmediate(resolve));
  rpc.finish();
  await sent;
  assert.equal((await adapter.models()).current, 'new');
  const empty = fixture();
  await empty.adapter.start();
  assert.deepEqual(await empty.adapter.models(), { current: null, models: [] });
  await assert.rejects(empty.adapter.send('hello', 'unknown'), /不可用/);
  const defaultTurn = empty.adapter.send('default', '');
  empty.rpc.finish();
  await defaultTurn;
});

test('OpenCode rejects incompatible ACP, missing HTTP capability, and absent session IDs', async () => {
  for (const init of [{ ...capabilities, protocolVersion: 2 }, { protocolVersion: 1, agentCapabilities: {} }]) {
    const { adapter, requests } = fixture({ init });
    await assert.rejects(adapter.start(), /ACP|HTTP/);
    assert.equal(requests.length, 1);
  }
  await assert.rejects(fixture({ session: {} }).adapter.start(), /会话/);
});

test('OpenCode uses negotiated steering, never resubmits an idle or rejected native steer', async () => {
  const init = { ...capabilities, _meta: { steering: { supported: true } } };
  const { adapter, requests, rpc } = fixture({ init, steer: ({ prompt }) => prompt[0].text === 'clarify'
    ? { outcome: 'injected' } : { outcome: 'promptRequired', reason: 'noRunningTurn' } });
  await adapter.start();
  await assert.rejects(adapter.steer('too soon'));
  const pending = adapter.send('start');
  assert.deepEqual(await adapter.steer('clarify'), { delivery: 'steered' });
  assert.deepEqual(requests.at(-1).params, { sessionId, prompt: [{ type: 'text', text: 'clarify' }] });
  await assert.rejects(adapter.steer('late'));
  await adapter.cancel();
  await assert.rejects(adapter.steer('cancelled'));
  rpc.finish('cancelled');
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(requests.filter(call => call.method === 'session/prompt').length, 1);
});

test('legacy ACP steering acknowledges submission before completion and drains both prompts', async () => {
  const { adapter, requests, rpc, events } = fixture();
  await adapter.start();
  const pending = adapter.send('first');
  const first = rpc.prompt;
  assert.deepEqual(await adapter.steer('update'), { delivery: 'submitted' });
  assert.deepEqual(requests.at(-1), { method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'update' }] }, timeout: 0 });
  first.resolve({ stopReason: 'end_turn' });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(adapter.send('overlap'));
  await assert.rejects(adapter.steer('already finishing'));
  rpc.prompt.reject(new Error('untrusted private failure'));
  await pending;
  assert.equal(events.at(-1).type, 'error');
  assert.doesNotMatch(JSON.stringify(events), /private/);
  await assert.rejects(adapter.steer('late'));
});

test('a native ACP steering request cannot outlive its session turn or fall back to a new prompt', async () => {
  const reply = Promise.withResolvers();
  const init = { ...capabilities, _meta: { steering: { supported: true } } };
  const { adapter, rpc, requests } = fixture({ init, steer: () => reply.promise });
  await adapter.start();
  let complete = false;
  const pending = adapter.send('run').then(() => { complete = true; });
  const guidance = adapter.steer('update');
  rpc.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(complete, false);
  reply.reject(new Error('unsupported'));
  await assert.rejects(guidance, /unsupported/);
  await pending;
  assert.equal(requests.filter(call => call.method === 'session/prompt').length, 1);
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
  rpc.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'vibe_testing_list', status: 'pending' });
  const patch = { sessionUpdate: 'tool_call_update', toolCallId: 'a', rawOutput: config.token };
  rpc.update({ ...patch, status: 'in_progress' });
  rpc.update({ ...patch, status: 'completed', title: config.token });
  rpc.update(message('完成'));
  rpc.finish();
  await turn;
  rpc.update(message('过期'));
  assert.deepEqual(events, [
    { type: 'phase', phase: 'thinking' },
    { type: 'text', text: '开始' },
    { type: 'tool', id: 'a', text: 'vibe_testing_list', status: 'running' },
    { type: 'tool', id: 'a', text: 'vibe_testing_list', status: 'completed' },
    { type: 'text', text: '完成' },
  ]);
});

test('OpenCode shows safe tool fields without streaming shell input, raw output or thoughts', async () => {
  const { adapter, rpc, events } = fixture();
  await adapter.start();
  const pending = adapter.send('start');
  const thought = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private' } };
  rpc.update(thought);
  rpc.update(thought);
  rpc.update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'echo private', kind: 'execute',
    rawInput: { command: 'echo private' } });
  rpc.update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed',
    rawOutput: { metadata: { exit: 0 }, output: 'private' } });
  rpc.update({ sessionUpdate: 'tool_call', toolCallId: 'frame', title: 'vibe_testing_capture_frame',
    rawInput: { scale: 0.5, environment: 'private' } });
  rpc.update({ sessionUpdate: 'tool_call_update', toolCallId: 'frame', status: 'completed',
    rawOutput: { output: JSON.stringify({ width: 600, height: 800, image: 'private' }) } });
  rpc.finish();
  await pending;
  assert.deepEqual(events.map(e => e.type), ['phase', 'tool', 'tool', 'tool', 'tool']);
  assert.match(events[2].result, /0/);
  assert.match(events[4].result, /600/);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('OpenCode retains useful details added after a pending tool event and ignores duplicate or stale updates', async () => {
  const { adapter, rpc, events } = fixture();
  await adapter.start();
  const pending = adapter.send('start');
  rpc.update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'bash', kind: 'execute', status: 'pending' });
  const patch = { sessionUpdate: 'tool_call_update', toolCallId: 'cmd' };
  const running = { ...patch, status: 'in_progress', rawInput: { command: 'npm test -- private' } };
  rpc.update(running);
  rpc.update(running);
  rpc.update({ ...patch, status: 'completed' });
  rpc.update({ ...patch, rawOutput: { metadata: { exit: 0 }, output: 'private' } });
  rpc.update(running);
  rpc.finish();
  await pending;
  assert.deepEqual(events.map(event => event.status), ['running', 'running', 'completed', 'completed']);
  assert.match(events.at(-1).detail, /npm test/);
  assert.match(events.at(-1).result, /exitCode=0/);
  assert.doesNotMatch(JSON.stringify(events), /private/);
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

test('OpenCode full access uses only a unique allow_once for the active turn and omits private details', async () => {
  const approvals = [];
  const { adapter, rpc, requests } = fixture({ approve: async prompt => { approvals.push(prompt); return true; } });
  await adapter.start();
  const ask = changes => rpc.ask('session/request_permission', { ...permission, ...changes });
  const cancelled = { outcome: { outcome: 'cancelled' } };
  const allow = { outcome: { outcome: 'selected', optionId: 'yes' } };
  const minimal = { toolCall: { toolCallId: 'one' } };
  const secret = { toolCall: { ...permission.toolCall, rawInput: { command: config.token } } };
  const sent = adapter.send('first', undefined, undefined, 'full');
  assert.deepEqual(await ask(minimal), allow);
  assert.deepEqual(await ask(secret), allow);
  for (const override of [
    { sessionId: 'other' }, { toolCall: {} }, { options: [permission.options[0]] },
    { options: [...permission.options, { kind: 'allow_always', optionId: 'yes' }] },
    { options: [...permission.options, { kind: 'allow_once', optionId: 'other' }] },
  ]) assert.deepEqual(await ask(override), cancelled);
  assert.equal(approvals.length, 2);
  assert.doesNotMatch(JSON.stringify(approvals), /private/);
  assert.equal(requests.some(request => request.method === 'session/set_config_option'), false);
  const pending = ask(minimal);
  await adapter.cancel();
  assert.deepEqual(await pending, cancelled);
  rpc.finish('cancelled');
  await assert.rejects(sent, { name: 'AbortError' });
  assert.deepEqual(await ask(), cancelled);
  const next = adapter.send('default');
  assert.deepEqual(await ask(minimal), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(await ask(secret), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(await ask(), allow);
  assert.match(approvals.at(-1).detail, /git status/);
  rpc.finish();
  await next;
});

test('OpenCode full access is still bound to the desktop grant', async () => {
  const { adapter, rpc } = fixture({ approve: async () => false });
  await adapter.start();
  const turn = adapter.send('active', undefined, undefined, 'full');
  const reply = await rpc.ask('session/request_permission', permission);
  assert.deepEqual(reply, { outcome: { outcome: 'selected', optionId: 'no' } });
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
