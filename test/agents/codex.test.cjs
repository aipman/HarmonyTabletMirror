'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { launch, createAdapter } = require('../../desktop/agents/codex.cjs');

const options = { url: 'http://127.0.0.1:34567/mcp', token: 'private-bearer', cwd: '/tmp/work dir' };
const server = { name: 'vibe_testing', httpUrl: options.url, runtimeStatus: 'connected', tools: { help: {} } };
const ids = { threadId: 'thread', turnId: 'one' };

function fixture({ servers = [server], approve = async () => false, started, threadInfo, list, steer } = {}) {
  const calls = [];
  const events = [];
  let next = 0;
  const rpc = {
    onNotification(fn) { this.event = fn; },
    onRequest(fn) { this.ask = fn; },
    onClose(fn) { this.close = fn; },
    notify(method, params) { calls.push({ method, params }); },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: ids.threadId }, ...threadInfo };
      if (method === 'mcpServerStatus/list') return { data: [servers.shift()] };
      if (method === 'model/list') return list ? list(params) : { data: [] };
      if (method === 'turn/steer') return steer(params);
      if (method === 'turn/start') {
        if (started) return started;
        const turn = { id: ['one', 'two'][next++], status: 'inProgress' };
        this.event('turn/started', { threadId: ids.threadId, turn });
        return { turn };
      }
      return {};
    },
  };
  const adapter = createAdapter({ ...options, rpc, emit: event => events.push(event), approve });
  function end(status = 'completed', id = 'one') {
    rpc.event('turn/completed', { threadId: ids.threadId, turn: { id, status } });
  }
  return { adapter, calls, events, rpc, end };
}

test('Codex only receives the MCP credential in its environment and excludes it from shell commands', () => {
  const { args, env } = launch(options);
  assert.equal(args[0], 'app-server');
  assert.ok(!args.join(' ').includes(options.token));
  assert.deepEqual(env, { VIBE_TESTING_MCP_TOKEN: options.token });
  assert.ok(args.some(arg => arg.includes('mcp_servers.vibe_testing') && arg.includes(options.url) &&
    arg.includes('bearer_token_env_var="VIBE_TESTING_MCP_TOKEN"') &&
    arg.includes('default_tools_approval_mode="approve"') && !arg.includes('enabled=true')));
  assert.ok(args.includes('shell_environment_policy.filters.VIBE_TESTING_MCP_TOKEN="exclude"'));
  assert.ok(args.some(arg => arg.includes('mcp_servers.framepilot') && arg.includes('enabled=false')));
  assert.ok(args.some(arg => arg.includes('mcp_servers.harmony_device') && arg.includes('enabled=false')));
});

test('Codex starts a read-only ephemeral thread and waits for this endpoint to supply tools', async () => {
  const { adapter, calls } = fixture({ servers: [{ ...server, runtimeStatus: 'starting', tools: {} }, server] });
  await adapter.start();
  assert.deepEqual(calls.map(c => c.method),
    ['initialize', 'initialized', 'thread/start', 'mcpServerStatus/list', 'mcpServerStatus/list']);
  assert.deepEqual(calls[2].params, {
    cwd: options.cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  });
  assert.deepEqual(calls[3].params, { threadId: 'thread', serverName: 'vibe_testing', detail: 'toolsAndAuthOnly' });
  for (const override of [{ httpUrl: 'http://other/mcp' }, { runtimeStatus: 'authenticationRequired' }]) {
    const failed = fixture({ servers: [{ ...server, ...override }] });
    await assert.rejects(failed.adapter.start(), /MCP/);
    await assert.rejects(failed.adapter.send('hello'));
  }
});

test('Codex lists the thread provider’s visible models by request slug across pages', async () => {
  const { adapter, calls } = fixture({
    threadInfo: { model: 'private-default', modelProvider: 'custom' },
    list: ({ cursor }) => cursor
      ? { data: [{ model: 'a' }, { model: 'b' }], nextCursor: null }
      : {
          data: [
            { id: 'alias', model: 'a', displayName: 'Model A', isDefault: true },
            { model: 'hidden', hidden: true }, null, { model: '' },
          ],
          nextCursor: 'next page',
        },
  });
  await adapter.start();
  assert.deepEqual(await adapter.models(), {
    current: 'private-default', models: [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'b' }],
  });
  assert.deepEqual(calls.slice(-2).map(call => call.params), [
    { includeHidden: false, modelProvider: 'custom' },
    { includeHidden: false, modelProvider: 'custom', cursor: 'next page' },
  ]);
});

test('Codex keeps model discovery optional and stops on invalid pagination', async () => {
  const { adapter, end, calls } = fixture({ list: () => ({ data: [], nextCursor: 'same' }) });
  await adapter.start();
  await assert.rejects(adapter.models(), /模型列表/);
  const sent = adapter.send('hello', '');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'model'), false);
  end();
  await sent;
});

test('Codex applies turn model overrides, honors reroutes and preserves the thread choice when omitted', async () => {
  const { adapter, rpc, calls, end } = fixture({ threadInfo: { model: 'old' } });
  await adapter.start();
  const sent = adapter.send('first', 'new');
  assert.deepEqual(calls.at(-1), {
    method: 'turn/start', params: { threadId: 'thread', model: 'new', input: [{ type: 'text', text: 'first' }] },
  });
  assert.equal((await adapter.models()).current, 'new');
  rpc.event('model/rerouted', { ...ids, toModel: 'actual' });
  rpc.event('model/rerouted', { ...ids, turnId: 'other', toModel: 'unrelated' });
  end();
  await sent;
  const next = adapter.send('again');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'model'), false);
  end('completed', 'two');
  await next;
  assert.equal((await adapter.models()).current, 'actual');
});

test('Codex prefers the confirmed model and leaves the previous model on a rejected request', async () => {
  const { adapter } = fixture({ started: { turn: { id: 'one', status: 'completed' }, model: 'actual' } });
  await adapter.start();
  assert.equal((await adapter.models()).current, null);
  await adapter.send('first', 'alias');
  assert.equal((await adapter.models()).current, 'actual');
  const rejected = fixture({ threadInfo: { model: 'previous' }, started: Promise.reject(new Error('unavailable')) });
  await rejected.adapter.start();
  await assert.rejects(rejected.adapter.send('hello', 'unknown'), /unavailable/);
  assert.equal((await rejected.adapter.models()).current, 'previous');
});

function reasoningFixture(overrides = {}) {
  return fixture({
    threadInfo: { model: 'full' },
    list: () => ({ data: [
      {
        model: 'full', defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'medium' }, { reasoningEffort: 'high', description: options.token },
          { reasoningEffort: 'ultra', description: 'Delegates tasks automatically' },
          { reasoningEffort: 'high' }, { reasoningEffort: '' }, { reasoningEffort: 1 }, null,
          { reasoningEffort: options.token }, { reasoningEffort: 'high\ninvalid' },
        ],
      },
      { model: 'fast', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      { model: 'legacy' },
    ] }),
    started: { turn: { id: 'one', status: 'completed' } },
    ...overrides,
  });
}

test('Codex reads effort levels per model without inventing options or overriding CLI defaults', async () => {
  const { adapter, calls } = reasoningFixture();
  await adapter.start();
  const catalog = await adapter.models();
  assert.equal(catalog.currentEffort, 'medium');
  assert.equal(catalog.initialEffort, undefined);
  assert.deepEqual(catalog.models[0].efforts, [
    { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' },
    { id: 'ultra', name: 'ultra', description: 'Delegates tasks automatically' },
  ]);
  assert.equal(catalog.models[0].defaultEffort, 'medium');
  assert.deepEqual(catalog.models[2], { id: 'legacy', name: 'legacy' });
  await adapter.send('default');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'effort'), false);
  await adapter.send('no levels', 'legacy');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'effort'), false);
  const before = calls.length;
  await assert.rejects(adapter.send('invalid', 'fast', 'high'), /不支持该推理强度/);
  assert.equal(calls.length, before);
});

test('Codex restores each model default after a sticky override and refuses an ambiguous reset', async () => {
  const { adapter, calls } = reasoningFixture();
  await adapter.start();
  await adapter.models();
  await adapter.send('specific', undefined, 'ultra');
  assert.deepEqual(calls.at(-1).params, { threadId: 'thread', input: [{ type: 'text', text: 'specific' }], effort: 'ultra' });
  assert.equal((await adapter.models()).currentEffort, 'ultra');
  const before = calls.length;
  await assert.rejects(adapter.send('unsupported reset', 'legacy'), /无法恢复默认/);
  assert.equal(calls.length, before);
  await adapter.send('switch', 'fast');
  assert.equal(calls.at(-1).params.effort, 'low');
  await adapter.send('switch back', 'full');
  assert.equal(calls.at(-1).params.effort, 'medium');
  assert.equal((await adapter.models()).currentEffort, 'medium');
});

test('Codex uses the target default if it cannot handle the configured effort, then restores the preference', async () => {
  const { adapter, calls } = reasoningFixture({ threadInfo: { model: 'full', reasoningEffort: 'ultra' } });
  await adapter.start();
  await adapter.models();
  await adapter.send('initial', 'full');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'effort'), false);
  await adapter.send('switch', 'fast');
  assert.equal(calls.at(-1).params.effort, 'low');
  await adapter.send('return', 'full');
  assert.equal(calls.at(-1).params.effort, 'ultra');
  await adapter.send('unchanged');
  assert.equal(Object.hasOwn(calls.at(-1).params, 'effort'), false);
});

test('Codex restores the initial CLI effort after cancellation and ignores rejected changes', async () => {
  const threadInfo = { model: 'full', reasoningEffort: 'high' };
  const { adapter, calls, end } = reasoningFixture({ threadInfo, started: undefined });
  await adapter.start();
  assert.equal((await adapter.models()).initialEffort, 'high');
  const first = adapter.send('run', 'full', 'medium');
  await adapter.cancel();
  end('interrupted');
  await assert.rejects(first, { name: 'AbortError' });
  const next = adapter.send('reset');
  assert.equal(calls.at(-1).params.effort, 'high');
  end('completed', 'two');
  await next;
  const rejected = reasoningFixture({ threadInfo, started: { turn: { id: 'failed', status: 'failed' } } });
  await rejected.adapter.start();
  await rejected.adapter.models();
  await assert.rejects(rejected.adapter.send('fail', 'full', 'ultra'));
  assert.equal((await rejected.adapter.models()).currentEffort, 'high');
});

test('Codex steering binds the active turn without switching models or sending a second prompt', async () => {
  const { adapter, calls, end } = fixture({ steer: ({ expectedTurnId }) => ({ turnId: expectedTurnId }) });
  await adapter.start();
  await assert.rejects(adapter.steer('too soon'));
  const initial = adapter.send('inspect');
  assert.deepEqual(await adapter.steer('only this region'), { delivery: 'steered' });
  assert.deepEqual(calls.at(-1), { method: 'turn/steer', params: {
    threadId: 'thread', expectedTurnId: 'one', input: [{ type: 'text', text: 'only this region' }],
  } });
  await adapter.cancel();
  await assert.rejects(adapter.steer('too late'));
  end('interrupted');
  await assert.rejects(initial, { name: 'AbortError' });
  assert.equal(calls.filter(call => call.method === 'turn/start').length, 1);
});

test('Codex never redirects guidance across a turn ending during startup or an unconfirmed response', async () => {
  const started = Promise.withResolvers();
  const pending = fixture({ started: started.promise });
  await pending.adapter.start();
  const first = pending.adapter.send('first');
  const late = pending.adapter.steer('new instructions');
  started.resolve({ turn: { id: 'late', status: 'completed' } });
  await first;
  await assert.rejects(late);
  assert.equal(pending.calls.filter(call => call.method === 'turn/steer').length, 0);
  const { adapter, end } = fixture({ steer: () => ({ turnId: 'wrong' }) });
  await adapter.start();
  const second = adapter.send('second');
  await assert.rejects(adapter.steer('change'), /未确认/);
  end();
  await second;
});

test('Codex streams only user-visible messages and tool names and reuses the thread', async () => {
  const { adapter, calls, events, rpc, end } = fixture();
  await adapter.start();
  const sent = adapter.send('hello');
  await assert.rejects(adapter.send('duplicate'));
  const delta = { ...ids, itemId: 'answer', delta: '你好' };
  rpc.event('item/agentMessage/delta', { ...delta, threadId: 'other' });
  rpc.event('item/agentMessage/delta', { ...delta, turnId: 'other' });
  rpc.event('item/reasoning/textDelta', delta);
  rpc.event('item/agentMessage/delta', delta);
  rpc.event('item/completed', { ...ids, item: { type: 'agentMessage', id: 'answer', text: '你好' } });
  const item = { id: 'tool', type: 'mcpToolCall', server: 'vibe_testing', tool: 'help', arguments: options };
  rpc.event('item/started', { ...ids, item });
  rpc.event('item/completed', { ...ids, item: { ...item, status: 'completed', result: options } });
  rpc.event('item/completed', { ...ids, item: { type: 'agentMessage', id: 'other', text: '完成' } });
  end();
  await sent;
  assert.deepEqual(events, [
    { type: 'text', text: '你好' },
    { type: 'tool', id: 'tool', text: 'vibe_testing.help', status: 'running' },
    { type: 'tool', id: 'tool', text: 'vibe_testing.help', status: 'completed' },
    { type: 'text', text: '完成' },
  ]);
  const next = adapter.send('follow up');
  end('failed', 'one');
  end('completed', 'two');
  await next;
  assert.deepEqual(calls.at(-1).params, { threadId: 'thread', input: [{ type: 'text', text: 'follow up' }] });
});

test('Codex separates progress, public summaries and answers, without exposing private reasoning', async () => {
  const { adapter, rpc, end, events } = fixture();
  await adapter.start();
  const running = adapter.send('read');
  const item = (type, id, data = {}, method = 'completed') =>
    rpc.event('item/' + method, { ...ids, item: { type, id, ...data } });
  item('reasoning', 'r1', {}, 'started');
  rpc.event('item/reasoning/textDelta', { ...ids, itemId: 'r1', delta: 'private reasoning' });
  rpc.event('item/reasoning/summaryTextDelta', { ...ids, itemId: 'r1', summaryIndex: 0, delta: 'checking' });
  item('reasoning', 'r1', { summary: ['checking'], content: ['private reasoning'] });
  item('reasoning', 'r2', { summary: ['follow up'], content: ['private reasoning'] });
  item('agentMessage', 'a', { phase: 'commentary' }, 'started');
  rpc.event('item/agentMessage/delta', { ...ids, itemId: 'a', delta: 'working' });
  item('agentMessage', 'a', { phase: 'commentary', text: 'working' });
  item('agentMessage', 'b', { phase: 'commentary', text: 'found it' });
  item('agentMessage', 'c', { phase: 'final_answer', text: 'answer' });
  end();
  await running;
  assert.deepEqual(events, [
    { type: 'phase', phase: 'thinking' },
    { type: 'summary', id: 'r1', text: 'checking' },
    { type: 'summary', id: 'r2', text: 'follow up' },
    { type: 'progress', id: 'a', text: 'working' },
    { type: 'progress', id: 'b', text: 'found it' },
    { type: 'text', text: 'answer' },
  ]);
});

test('Codex tool details expose selected facts, never arbitrary commands, output, credentials or typed text', async () => {
  const { adapter, rpc, end, events } = fixture();
  await adapter.start();
  const running = adapter.send('read');
  const done = item => rpc.event('item/completed', { ...ids, item: { ...item, status: 'completed' } });
  done({ type: 'commandExecution', id: 'exec', command: 'FOO=private-command node test.js', exitCode: 0,
    aggregatedOutput: 'private-output', durationMs: 43 });
  done({ type: 'mcpToolCall', id: 'mcp', server: 'vibe_testing', tool: 'recognize_view',
    arguments: { appId: 'my-app', description: 'private-name' },
    result: { structuredContent: { status: 'matched', score: 0.96, raw: 'private-response' },
      content: [{ type: 'image', data: 'private-picture' }] } });
  done({ type: 'mcpToolCall', id: 'typing', server: 'vibe_testing', tool: 'input_text',
    arguments: { text: 'private-text' }, result: { structuredContent: { name: 'private-text' } } });
  done({ type: 'commandExecution', id: 'git', command: '/bin/zsh -lc "git diff -- private-path"', exitCode: 1 });
  end();
  await running;
  assert.match(events[0].result, /0/);
  assert.match(events[1].detail, /my-app/);
  assert.match(events[1].result, /matched/);
  assert.match(events.at(-1).detail, /git diff/);
  assert.doesNotMatch(JSON.stringify(events), /private-|FOO=/);
});

test('Codex traces built-in and extension tools without leaking query text, images or child prompts', async () => {
  const { adapter, rpc, end, events } = fixture();
  await adapter.start();
  const running = adapter.send('inspect');
  const done = item => rpc.event('item/completed', { ...ids, item });
  done({ id: 'a', type: 'webSearch', query: 'private search' });
  done({ id: 'b', type: 'imageView', path: '/private/frame.png' });
  done({ id: 'c', type: 'dynamicToolCall', tool: 'read', contentItems: ['private content'], status: 'failed' });
  done({ id: 'd', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'private prompt', status: 'completed' });
  end();
  await running;
  assert.deepEqual(events.map(event => [event.text, event.status]), [
    ['webSearch', 'completed'], ['imageView', 'completed'], ['read', 'failed'], ['spawnAgent', 'completed'],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('Codex sets full access per turn and restores default permissions in the same thread after cancellation', async () => {
  const approvals = [];
  const { adapter, calls, rpc, end } = fixture({
    approve: async prompt => { approvals.push(prompt); return true; },
    steer: ({ expectedTurnId }) => ({ turnId: expectedTurnId }),
  });
  await adapter.start();
  const sent = adapter.send('first', 'custom', undefined, 'full');
  assert.deepEqual(calls.at(-1), { method: 'turn/start', params: {
    threadId: ids.threadId, input: [{ type: 'text', text: 'first' }], model: 'custom',
    sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never',
  } });
  await adapter.steer('more');
  assert.deepEqual(calls.at(-1), { method: 'turn/steer', params: {
    threadId: ids.threadId, expectedTurnId: ids.turnId, input: [{ type: 'text', text: 'more' }],
  } });
  const cmd = 'item/commandExecution/requestApproval';
  const request = { ...ids, command: 'private command ' + options.token };
  assert.deepEqual(await rpc.ask(cmd, request), { decision: 'accept' });
  for (const override of [{ threadId: 'other' }, { turnId: 'old' }, { kind: 'unknown' }, { command: '' }, { command: [] }]) {
    assert.deepEqual(await rpc.ask(cmd, { ...request, ...override }), { decision: 'decline' });
  }
  rpc.event('item/started', { ...ids, item: { type: 'fileChange', id: 'item', changes: [{ path: 'private.txt' }] } });
  const change = 'item/fileChange/requestApproval';
  assert.deepEqual(await rpc.ask(change, { ...ids, itemId: 'item' }), { decision: 'accept' });
  assert.deepEqual(await rpc.ask(change, { ...ids, itemId: 'item', grantRoot: '/tmp' }), { decision: 'decline' });
  assert.deepEqual(await rpc.ask('item/permissions/requestApproval', ids), { permissions: {}, scope: 'turn' });
  assert.equal(approvals.length, 2);
  assert.doesNotMatch(JSON.stringify(approvals), /private/);
  const pending = rpc.ask(cmd, request);
  await adapter.cancel();
  assert.deepEqual(await pending, { decision: 'decline' });
  end('interrupted');
  await assert.rejects(sent, { name: 'AbortError' });
  const next = adapter.send('second');
  const params = calls.at(-1).params;
  assert.equal(params.threadId, ids.threadId);
  assert.equal(params.approvalPolicy, 'on-request');
  assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.deepEqual(await rpc.ask(cmd, { ...request, turnId: 'two' }), { decision: 'decline' });
  assert.equal(calls.filter(item => item.method === 'thread/start').length, 1);
  end('completed', 'two');
  await next;
});

test('a denied Codex sandbox change never retries the prompt or leaves later turns with inherited access', async () => {
  const { adapter, calls, rpc } = fixture();
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params) => {
    if (method !== 'turn/start') return send(method, params);
    calls.push({ method, params });
    throw new Error('policy denied');
  };
  await adapter.start();
  for (const mode of ['full', 'default', undefined]) {
    await assert.rejects(adapter.send('run', undefined, undefined, mode), /policy denied/);
  }
  assert.deepEqual(calls.filter(c => c.method === 'turn/start').map(({ params }) =>
    [params.sandboxPolicy?.type, params.approvalPolicy]), [
    ['dangerFullAccess', 'never'], ['readOnly', 'on-request'], ['readOnly', 'on-request'],
  ]);
});

test('Codex approval is single-use and cannot grant permission after cancellation', async () => {
  const prompts = [];
  const { adapter, rpc, end } = fixture({ approve: async prompt => { prompts.push(prompt); return true; } });
  await adapter.start();
  const sent = adapter.send('run');
  const command = 'item/commandExecution/requestApproval';
  const params = { ...ids, command: 'ls', cwd: options.cwd };
  assert.deepEqual(await rpc.ask(command, params), { decision: 'accept' });
  assert.match(prompts[0].detail, /ls/);
  assert.deepEqual(await rpc.ask(command, { ...params, turnId: 'other' }), { decision: 'decline' });
  assert.deepEqual(await rpc.ask(command, { ...params, command: options.token }), { decision: 'decline' });
  assert.deepEqual(await rpc.ask('item/permissions/requestApproval', ids), { permissions: {}, scope: 'turn' });
  rpc.event('item/started', { ...ids, item: { type: 'fileChange', id: 'edit', changes: [{ path: 'example.js' }] } });
  const change = 'item/fileChange/requestApproval';
  assert.deepEqual(await rpc.ask(change, { ...ids, itemId: 'edit', grantRoot: '/tmp' }), { decision: 'decline' });
  await assert.rejects(rpc.ask('unknown', ids));
  assert.equal(prompts.length, 1);
  assert.deepEqual(await rpc.ask(change, { ...ids, itemId: 'edit' }), { decision: 'accept' });
  assert.match(prompts[1].detail, /example.js/);
  const pending = rpc.ask(command, params);
  await adapter.cancel();
  assert.deepEqual(await pending, { decision: 'decline' });
  end('interrupted');
  await assert.rejects(sent, { name: 'AbortError' });
});

test('Codex only confirms a known Vibe Testing tool call and never persists MCP approval', async () => {
  const prompts = [];
  const { adapter, rpc, end } = fixture({ approve: async prompt => { prompts.push(prompt); return true; } });
  await adapter.start();
  const sent = adapter.send('call help');
  const request = 'mcpServer/elicitation/request';
  const params = {
    ...ids, serverName: 'vibe_testing', mode: 'form', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'help', tool_params: {}, persist: ['session', 'always'] },
  };
  for (const override of [
    { serverName: 'other' }, { serverName: 'framepilot' }, { serverName: 'harmony_device' },
    { mode: 'url' }, { _meta: {} }, { turnId: 'old' },
    { _meta: { ...params._meta, tool_name: 'unknown' } },
    { requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } },
  ]) {
    assert.deepEqual(await rpc.ask(request, { ...params, ...override }), { action: 'decline', content: null });
  }
  assert.deepEqual(await rpc.ask(request, params), { action: 'accept', content: {} });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].detail, /help/);
  end();
  await sent;
});

test('Codex waits for turn id before interrupting and rejects failed or disconnected turns', async () => {
  let release;
  const started = new Promise(resolve => { release = resolve; });
  const { adapter, rpc, end, calls } = fixture({ started });
  await adapter.start();
  const sent = adapter.send('hello');
  const cancelled = adapter.cancel();
  release({ turn: { id: 'one', status: 'inProgress' } });
  await cancelled;
  assert.deepEqual(calls.at(-1), { method: 'turn/interrupt', params: ids });
  end('interrupted');
  await assert.rejects(sent, { name: 'AbortError' });
  const failure = adapter.send('try again');
  await new Promise(resolve => setImmediate(resolve));
  rpc.event('error', { ...ids, willRetry: false, error: { message: 'model unavailable' } });
  end('failed');
  await assert.rejects(failure, /model unavailable/);
  const closed = adapter.send('hello');
  rpc.close(new Error('offline'));
  await assert.rejects(closed, /offline/);
  await assert.rejects(adapter.send('again'), /offline/);
});
