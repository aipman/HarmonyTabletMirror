'use strict';

const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createAgentService } = require('../../desktop/agents/service.cjs');

const target = { sessionId: randomUUID(), provider: 'opencode' };
const state = service => service.status().sessions.find(s => s.sessionId === target.sessionId)?.state;

// Only the local CLI peer is simulated. Use a real, authenticated HTTP
// transport and the same in-memory stores and handlers as the desktop app.
function fixture(t, { listTools = true, codex = false, reasoning = false, confirmFullAccess } = {}) {
  const mirror = createMirrorApi({
    currentSession: () => ({ screen: {}, id: 'mock', screenId: '1', attempt: 1, viewSessionId: 'test' }),
    withInput: run => run({}),
  });
  const events = [];
  const updates = new EventEmitter();
  updates.on('error', () => {});
  const clients = [];
  const peers = [];
  function spawnRpc(cli, launch) {
    const peer = {};
    peers.push(peer);
    const closeHandlers = [];
    return {
      onClose: fn => closeHandlers.push(fn),
      onRequest: fn => { peer.ask = fn; },
      onNotification: fn => { peer.update = fn; },
      async request(method, params) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
        if (method === 'session/new' || method === 'thread/start') {
          const isCodex = method === 'thread/start';
          const url = isCodex ? /url="([^"]+)"/.exec(launch.args.find(s => s.startsWith('mcp_servers.vibe_testing=')))[1]
            : params.mcpServers[0].url;
          peer.url = url;
          peer.token = isCodex ? launch.env.VIBE_TESTING_MCP_TOKEN : params.mcpServers[0].headers[0].value.slice('Bearer '.length);
          const client = new Client({ name: 'acp-test', version: '1' });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: 'Bearer ' + peer.token } },
          }));
          peer.call = (name, args = {}) => client.callTool({ name, arguments: args });
          if (listTools) await client.listTools();
          peer.exit = () => closeHandlers.forEach(fn => fn(new Error('peer exited')));
          updates.emit('new');
          if (reasoning && !isCodex) {
            peer.model = 'lite';
            peer.effort = 'default';
            peer.config = () => [
              { id: 'model', category: 'model', type: 'select', currentValue: peer.model,
                options: [{ value: 'lite' }, { value: 'reason' }] },
              ...(peer.model === 'reason' ? [
                { id: 'effort', category: 'thought_level', type: 'select', currentValue: peer.effort,
                  options: [{ value: 'default' }, { value: 'deep', name: peer.token }, { value: peer.token }] },
              ] : []),
            ];
            return { sessionId: 'test', configOptions: peer.config() };
          }
          return isCodex ? { thread: { id: 'thread' } } : { sessionId: 'test' };
        }
        if (method === 'session/set_config_option') {
          peer[params.configId] = params.value;
          return { configOptions: peer.config() };
        }
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'vibe_testing', tools: { help: {} } }] };
        if (method === 'model/list') {
          peer.listed = (peer.listed || 0) + 1;
          return { data: [
            { model: 'fast', displayName: 'Fast', ...(reasoning && {
              supportedReasoningEfforts: ['low', 'high', peer.token, 'Bearer secret'].map(reasoningEffort => ({ reasoningEffort })),
              defaultReasoningEffort: 'low',
            }) },
            { model: 'other', displayName: peer.token },
            { model: peer.token }, { model: 'Bearer secret' }, { model: 'bad\nvalue' },
          ] };
        }
        if (method === 'turn/start') {
          peer.policy = { sandbox: params.sandboxPolicy?.type, approval: params.approvalPolicy };
          peer.model = params.model;
          peer.effort = params.effort;
          peer.prompt = params.input[0].text;
          const turn = { id: randomUUID(), status: 'inProgress' };
          peer.turnId = turn.id;
          peer.update('turn/started', { threadId: 'thread', turn });
          peer.finish = (status = 'completed') => peer.update('turn/completed', { threadId: 'thread', turn: { ...turn, status } });
          return { turn };
        }
        if (method === 'turn/steer') {
          peer.guidance = params;
          return peer.receipt ?? { turnId: peer.turnId };
        }
        if (method === 'turn/interrupt') {
          assert.equal(params.turnId, peer.turnId);
          peer.finish('interrupted');
          return {};
        }
        assert.equal(method, 'session/prompt');
        peer.prompt = params.prompt[0].text;
        const { promise, resolve } = Promise.withResolvers();
        peer.finish = (stopReason = 'end_turn') => resolve({ stopReason });
        return promise;
      },
      notify(method) {
        if (method === 'initialized') return;
        assert.equal(method, 'session/cancel');
        peer.finish('cancelled');
      },
      close() { peer.finish?.('cancelled'); peer.exit?.(); },
    };
  }
  const service = createAgentService({
    mirror, locale: 'zh-CN', spawnRpc, confirmFullAccess,
    emit: event => { events.push(event); updates.emit(event.type, event); },
    locate: id => id === 'opencode' || codex ? { path: '/mock/' + id, args: [] } : null,
  });
  t.after(async () => {
    await service.closeAll();
    for (const client of clients) await client.close();
    await mirror.close();
  });
  return { service, events, peers, mirror, updates };
}

test('one click opens a private session, gates tool calls and revokes the previous credential', async t => {
  const { service, events, peers } = fixture(t);
  assert.deepEqual(service.status().providers.map(p => [p.id, p.installed]), [['codex', false], ['opencode', true]]);
  await assert.rejects(service.connect({ ...target, provider: '__proto__' }), /不支持/);
  await assert.rejects(service.connect({ ...target, provider: 'codex' }), /未找到/);
  await service.connect(target);
  const [peer] = peers;
  assert.equal(state(service), 'ready');
  const { url, token } = peer;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok((await peer.call('help')).isError);
  assert.throws(() => service.send({ ...target, text: ' ' }));
  await assert.rejects(service.send({ ...target, text: 'x', selection: { kind: 'view', viewId: 'id', instructions: 'test' } }));
  await service.send({ ...target, text: '使用指南' });
  await assert.rejects(service.send({ ...target, text: 'duplicate' }));
  await assert.rejects(service.connect(target));
  const guide = await peer.call('read_skill_section', { section: 1 });
  assert.match(guide.content[0].text, /建立真机连接/);
  assert.match(guide.content[0].text, /vibe_testing/);
  assert.match(guide.content[0].text, /氛围测试采集端/);
  assert.doesNotMatch(guide.content[0].text, /如何生成回归步骤/);
  assert.equal((await peer.call('help')).structuredContent.ok, true);
  await assert.rejects(service.disconnect(target.provider), /正在运行/);
  await service.close(target.sessionId);
  await assert.rejects(fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token } }));
  await service.connect(target);
  assert.notEqual(token, peers[1].token);
  assert.ok(!JSON.stringify([...events, service.status()]).includes(token));
});

test('selection is fixed per turn, rechecks revision and can be omitted even with a desktop selection', async t => {
  const { service, peers, mirror, updates } = fixture(t);
  await service.connect(target);
  const [peer] = peers;
  const data = { name: 'reference', steps: [{ type: 'wait', durationMs: 10 }] };
  const { sequenceId, revision } = await mirror.sequence('saveSequence', data);
  const ref = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  mirror.setUserSelection(ref);
  await service.send({ ...target, text: '解释这一项', selection: ref });
  mirror.setUserSelection(null);
  assert.ok(peer.prompt.includes(sequenceId));
  assert.match(peer.prompt, /氛围测试任务请只用 vibe_testing MCP/);
  assert.match(peer.prompt, /list_library_items.*create_library_items.*remove_library_items.*clear_library/);
  assert.match(peer.prompt, /scope=project.*dryRun=false.*digest/);
  assert.ok(!peer.prompt.includes('durationMs'));
  const selection = async () => (await peer.call('get_user_selection')).structuredContent.selection;
  assert.equal((await selection()).step.durationMs, 10);
  const changed = await mirror.sequence('saveSequence', { ...data, sequenceId, revision });
  assert.equal(await selection(), null);
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  mirror.setUserSelection({ ...ref, revision: changed.revision });
  await service.send({ ...target, text: '无引用', selection: null });
  assert.ok(!peer.prompt.includes(sequenceId));
  assert.equal(await selection(), null);
});

test('guidance is scoped to the running conversation, provider and desktop turn', async t => {
  const { service, events, peers, updates } = fixture(t, { codex: true });
  const first = { ...target, provider: 'codex' };
  const other = { ...first, sessionId: randomUUID() };
  await service.connect(first);
  await service.send({ ...first, text: 'first' });
  await service.send({ ...other, text: 'other' });
  const [a, b] = peers;
  const guidance = ({ sessionId, provider }) => ({
    sessionId, provider, text: 'continue', turnId: events.findLast(e => e.sessionId === sessionId && e.state === 'running').turnId,
  });
  const old = guidance(first);
  assert.notEqual(old.turnId, a.turnId);
  await assert.rejects(service.steer({ ...old, turnId: undefined }), /消息或引用无效/);
  await assert.rejects(service.steer({ ...old, provider: 'opencode' }), /当前任务/);
  await assert.rejects(service.steer({ ...old, sessionId: other.sessionId }), /当前任务/);
  assert.equal(a.guidance, undefined);
  assert.equal(b.guidance, undefined);
  service.cancel(first.sessionId);
  const ready = once(updates, 'state');
  await assert.rejects(service.steer(old), /当前任务/);
  await ready;
  await service.send({ ...first, text: 'next' });
  assert.notEqual(guidance(first).turnId, old.turnId);
  await assert.rejects(service.steer(old), /当前任务/);
  assert.deepEqual(await service.steer(guidance(other)), { delivery: 'steered' });
  assert.deepEqual(b.guidance, { threadId: 'thread', expectedTurnId: b.turnId, input: [{ type: 'text', text: 'continue' }] });
  assert.equal(a.guidance, undefined);
});

test('only accepted guidance with new references changes the pinned MCP selection', async t => {
  const { service, events, peers, mirror, updates } = fixture(t, { codex: true });
  const codex = { ...target, provider: 'codex' };
  await service.connect(codex);
  await service.connect(target);
  const [code, open] = peers;
  const steps = [10, 20].map(durationMs => ({ type: 'wait', durationMs }));
  const { sequenceId, revision } = await mirror.sequence('saveSequence', { name: 'example', steps });
  const initial = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  const replacement = { ...initial, stepIndex: 1 };
  await service.send({ ...codex, text: 'original', selection: initial });
  const turnId = events.findLast(e => e.state === 'running').turnId;
  const guide = { ...codex, turnId, selection: [replacement], selectionLabels: ['new step'] };
  const duration = async () => (await code.call('get_user_selection')).structuredContent.selection.step.durationMs;
  code.receipt = { turnId: randomUUID() };
  await assert.rejects(service.steer({ ...guide, text: 'rejected' }), /未确认/);
  assert.equal(await duration(), 10);
  const ack = Promise.withResolvers();
  code.receipt = ack.promise;
  const pending = service.steer({ ...guide, text: 'accepted' });
  assert.equal(await duration(), 10);
  await assert.rejects(service.steer({ ...guide, text: 'duplicate' }), /当前任务/);
  ack.resolve({ turnId: code.turnId });
  await pending;
  assert.match(code.guidance.input[0].text, /new step/);
  mirror.setUserSelection(initial);
  assert.equal(await duration(), 20);
  await service.steer({ ...codex, turnId, text: 'plain' });
  assert.equal(code.guidance.input[0].text, 'plain');
  assert.equal(await duration(), 20);
  const ready = once(updates, 'state');
  code.finish();
  await ready;
  await service.send({ ...target, text: 'handoff' });
  assert.match(open.prompt, /original.*accepted.*plain/);
  assert.doesNotMatch(open.prompt, /rejected|duplicate|new step/);
  assert.ok(!open.prompt.includes(sequenceId));
});

test('an agent can inspect a case reference, but cannot silently follow a newer revision', async t => {
  const { service, peers, mirror } = fixture(t);
  await service.connect(target);
  const definition = { title: 'Account', steps: [{ action: 'Open profile', expectedResult: 'Check unique result' }] };
  const { caseId, revision } = await mirror.testCase('saveTestCase', definition);
  const selection = { kind: 'testCase', caseId, revision };
  await service.send({ ...target, text: '解释用例', selection });
  const [peer] = peers;
  assert.ok(peer.prompt.includes(caseId));
  assert.ok(!peer.prompt.includes(definition.steps[0].expectedResult));
  const read = async () => (await peer.call('get_user_selection')).structuredContent.selection;
  assert.equal((await read()).title, definition.title);
  const full = (await peer.call('get_test_case', { caseId })).structuredContent;
  assert.deepEqual(full.steps, definition.steps);
  await mirror.testCase('saveTestCase', { ...definition, caseId, revision, title: 'Edited' });
  assert.equal(await read(), null);
});

test('a turn pins multiple numbered regions and step references independently of the live desktop', async t => {
  const { service, peers, mirror, updates } = fixture(t);
  await service.connect(target);
  const [peer] = peers;
  const data = { name: 'Private name', steps: [{ type: 'wait', durationMs: 10 }] };
  const { sequenceId, revision } = await mirror.sequence('saveSequence', data);
  const step = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  const first = { kind: 'region', number: 3, frameWidth: 1080, frameHeight: 1920,
    region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } };
  const second = { ...first, number: 5, region: { ...first.region, x: 0.5 } };
  const refs = [step, first, second, step];
  await assert.rejects(service.send({ ...target, text: 'bad', selection: [...refs, { ...step, draft: data }] }));
  assert.equal(peer.prompt, undefined);
  await service.send({ ...target, text: '比较这两个框', selection: refs });
  mirror.setUserSelection({ kind: 'view', viewId: 'unrelated' });
  first.region.x = 0.6;
  refs.length = 0;
  assert.match(peer.prompt, /capture_frame/);
  assert.doesNotMatch(peer.prompt, /durationMs|Private name|unrelated/);
  const ids = JSON.parse(peer.prompt.split('Vibe Testing selection: ')[1].split('\n')[0]);
  assert.deepEqual(ids.map(item => item.number ?? item.kind), [3, 5, 'step']);
  const read = async () => (await peer.call('get_user_selection')).structuredContent;
  const result = await read();
  assert.equal(result.selection.step.durationMs, 10);
  assert.equal(result.selections[0].region.x, 0.1);
  assert.equal(result.selections[1].number, 5);
  await mirror.sequence('saveSequence', { ...data, sequenceId, revision });
  const changed = await read();
  assert.deepEqual(changed.selections.map(item => item.number), [3, 5]);
  assert.equal(changed.selection.number, 5);
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  mirror.setUserSelection(second);
  await service.send({ ...target, text: '无引用', selection: [] });
  assert.deepEqual((await read()).selections, []);
  assert.doesNotMatch(peer.prompt, /"region"|frameWidth/);
});

test('a new conversation snapshots rectangle coordinates before the CLI handshake', async t => {
  const { service, peers } = fixture(t);
  await service.connect(target);
  const box = { kind: 'region', number: 1, frameWidth: 400, frameHeight: 800,
    region: { x: 0.2, y: 0.2, width: 0.3, height: 0.4 } };
  const selectionLabels = ['标记框 #1'];
  const text = '我认为【标记框 #1】更适合作为图像识别的目标';
  assert.throws(() => service.send({ ...target, text, selection: box, selectionLabels: [] }));
  const send = service.send({ ...target, sessionId: randomUUID(), text, selection: [box], selectionLabels });
  box.region.x = 0.5;
  selectionLabels[0] = 'different';
  await send;
  const { structuredContent } = await peers[1].call('get_user_selection');
  assert.equal(structuredContent.selection.region.x, 0.2);
  assert.match(peers[1].prompt, /"x":0.2/);
  assert.match(peers[1].prompt, /"label":"标记框 #1"/);
  assert.ok(peers[1].prompt.endsWith(text));
  assert.equal(structuredContent.selection.label, undefined);
});

test('approval is single-use and cancellation aborts the owning background run only', async t => {
  const { service, peers, updates, mirror } = fixture(t);
  await service.connect(target);
  const [peer] = peers;
  await service.send({ ...target, text: 'test' });
  const approval = once(updates, 'approval');
  const pending = peer.call('video_output_start', { deviceId: 'test', includeAudio: true, pureMode: false });
  const [request] = await approval;
  assert.match(request.detail, /includeAudio = true/);
  assert.match(request.detail, /pureMode = false/);
  service.answer({ sessionId: target.sessionId, id: request.id, allow: false });
  assert.throws(() => service.answer({ sessionId: target.sessionId, id: request.id, allow: true }));
  assert.ok((await pending).isError);
  const { runId } = (await peer.call('run_steps', {
    background: true, steps: [{ type: 'wait', durationMs: 10000 }],
  })).structuredContent;
  assert.ok(runId);
  const nextApproval = once(updates, 'approval');
  const connect = peer.call('connect', { deviceId: 'test' });
  const [request2] = await nextApproval;
  service.cancel(target.sessionId);
  assert.equal(state(service), 'stopping');
  assert.ok((await connect).isError);
  assert.equal(state(service), 'ready');
  assert.throws(() => service.answer({ sessionId: target.sessionId, id: request2.id, allow: true }));
  assert.equal((await mirror.sequence('sequenceStatus', { runId })).running, false);
  const other = await mirror.sequence('runSteps', { background: true, steps: [{ type: 'wait', durationMs: 10000 }] });
  await service.send({ ...target, text: 'anything' });
  service.cancel(target.sessionId);
  assert.equal((await mirror.sequence('sequenceStatus', { runId: other.runId })).running, true);
  await mirror.sequence('stopSequence', { runId: other.runId });
});

test('a CLI that exits before listing tools cannot show a successful connection', { timeout: 5000 }, async t => {
  const { service, peers, updates } = fixture(t, { listTools: false });
  const handshake = once(updates, 'new');
  const ready = service.connect(target);
  await handshake;
  const [peer] = peers;
  assert.equal(state(service), 'connecting');
  peer.exit();
  await assert.rejects(ready, /peer exited/);
  assert.equal(state(service), 'ready');
  assert.equal(service.status().providers[1].connected, false);
});

test('streaming credential fragments and late events are withheld', async t => {
  const { service, events, peers, updates } = fixture(t);
  await service.connect(target);
  const [peer] = peers;
  await service.send({ ...target, text: 'example' });
  function text(value) {
    peer.update('session/update', { sessionId: 'test', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value },
    } });
  }
  text('hello ' + peer.token.slice(0, 16));
  text(peer.token.slice(16) + ' done');
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  text('late');
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), 'hello [redacted] done');
});

test('interleaved public summaries, progress and tool traces never expose the private MCP token', async t => {
  const { service, events, peers, updates } = fixture(t, { codex: true });
  const codex = { ...target, provider: 'codex' };
  await service.connect(codex);
  await service.send({ ...codex, text: 'inspect' });
  const [peer] = peers;
  const send = (method, params) => peer.update(method, { threadId: 'thread', turnId: peer.turnId, ...params });
  const summary = delta => send('item/reasoning/summaryTextDelta', { itemId: 'summary', delta });
  const progress = delta => send('item/agentMessage/delta', { itemId: 'notice', delta });
  send('item/started', { item: { type: 'agentMessage', id: 'notice', phase: 'commentary' } });
  summary('checking ' + peer.token.slice(0, 12));
  progress('running ' + peer.token.slice(0, 16));
  send('item/reasoning/textDelta', { itemId: 'summary', delta: 'private-data' });
  send('item/agentMessage/delta', { itemId: 'answer', delta: 'answer' });
  summary(peer.token.slice(12));
  progress(peer.token.slice(16));
  send('item/completed', { item: {
    id: 'tool-' + peer.token, type: 'mcpToolCall', server: 'vibe_testing', tool: 'inspect', status: 'completed',
    arguments: { x: 42, viewId: peer.token, text: 'private-data' },
    result: { structuredContent: { ok: true, viewName: peer.token, data: 'private-data' } },
  } });
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  const text = type => events.filter(e => e.type === type).map(e => e.text).join('');
  assert.ok(!JSON.stringify(events).includes(peer.token));
  assert.doesNotMatch(JSON.stringify(events), /private-data/);
  assert.equal(text('summary'), 'checking [redacted]');
  assert.equal(text('progress'), 'running [redacted]');
  assert.equal(text('text'), 'answer');
  const tool = events.find(e => e.type === 'tool');
  assert.match(tool.detail, /42/);
  assert.match(tool.result, /true/);
});

test('concurrent conversations with the same provider isolate approvals, errors, text and cancellation', async t => {
  const { service, peers, events, updates } = fixture(t);
  const other = { ...target, sessionId: randomUUID() };
  await service.connect(target);
  await Promise.all([service.send({ ...target, text: 'first' }), service.send({ ...other, text: 'second' })]);
  const [a, b] = peers;
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.url, b.url);
  assert.deepEqual(service.status().sessions.map(s => s.state), ['running', 'running']);
  const requests = [a, b].map((peer, index) => peer.call('connect', { deviceId: 'mock-' + index }));
  while (events.filter(e => e.type === 'approval').length < 2) await once(updates, 'approval');
  const approval = events.find(e => e.type === 'approval' && e.sessionId === other.sessionId);
  assert.throws(() => service.answer({ ...target, id: approval.id, allow: true }), /失效/);
  service.cancel(target.sessionId);
  assert.ok((await requests[0]).isError);
  assert.equal(service.status().sessions[1].state, 'running');
  service.answer({ ...other, id: approval.id, allow: false });
  assert.ok((await requests[1]).isError);
  b.update('session/update', { sessionId: 'test', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second answer' },
  } });
  a.exit();
  assert.ok(events.some(e => e.type === 'error' && e.sessionId === target.sessionId));
  assert.ok(service.status().providers.find(p => p.id === other.provider).connected);
  assert.ok((await b.call('help')).structuredContent.ok);
  const ready = once(updates, 'state');
  b.finish();
  await ready;
  const replies = events.filter(e => e.type === 'text');
  assert.equal(replies.map(e => e.text).join(''), 'second answer');
  assert.ok(replies.every(e => e.sessionId === other.sessionId && e.provider === other.provider));
});

test('switching agents passes up to four completed visible exchanges, never an attachment or another conversation', async t => {
  const { service, peers, updates } = fixture(t, { codex: true });
  const codex = { ...target, provider: 'codex' };
  await assert.rejects(service.send({ ...codex, text: 'no' }), /请先接入/);
  await service.connect(target);
  await service.connect(codex);
  const [open, code] = peers;
  for (let i = 1; i <= 5; i++) {
    await service.send({ ...target, text: 'question-' + i, selection: { kind: 'view', viewId: 'private-view' } });
    open.update('session/update', { sessionId: 'test', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer-' + i },
    } });
    const ready = once(updates, 'state');
    open.finish();
    await ready;
  }
  await service.send({ ...codex, text: 'switch-agent' });
  assert.match(code.prompt, /question-2/);
  assert.match(code.prompt, /answer-5/);
  assert.doesNotMatch(code.prompt, /question-1|answer-1|private-view/);
  assert.ok(!code.prompt.includes(open.token));
  const ready = once(updates, 'state');
  code.finish();
  await ready;
  await service.send({ ...target, text: 'switch-back' });
  assert.match(open.prompt, /switch-agent/);
  assert.doesNotMatch(open.prompt, /answer-5/);
  await service.send({ ...codex, sessionId: randomUUID(), text: 'new-session' });
  assert.doesNotMatch(peers[2].prompt, /question-|switch-agent|switch-back|answer-/);
});

test('blank conversations share only safe model choices and validate the model with their own CLI', async t => {
  const { service, peers, updates } = fixture(t, { codex: true });
  const first = { ...target, provider: 'codex' };
  const second = { ...first, sessionId: randomUUID() };
  await assert.rejects(service.models(first), /请先接入/);
  await service.connect(first);
  const results = await Promise.all([service.models(first), service.models(first)]);
  assert.equal(peers[0].listed, 1);
  assert.deepEqual(results[0].models, [{ id: 'fast', name: 'Fast' }, { id: 'other', name: 'other' }]);
  await service.send({ ...first, text: 'first', modelId: 'fast' });
  assert.equal(peers[0].model, 'fast');
  assert.doesNotMatch(peers[0].prompt, /fast/);
  const ready = once(updates, 'state');
  peers[0].finish();
  await ready;
  assert.equal((await service.models(first)).current, 'fast');
  assert.deepEqual(await service.models(second), { current: null, models: results[0].models });
  assert.equal(peers.length, 1);
  await service.send({ ...second, text: 'second', modelId: 'other' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peers[1].listed, 1);
  assert.equal(peers[1].model, 'other');
  assert.equal(peers[0].model, 'fast');
});

test('a Codex reasoning choice uses the local CLI catalog, never the prompt or another thread', async t => {
  const { service, peers, events } = fixture(t, { codex: true, reasoning: true });
  const first = { ...target, provider: 'codex' };
  const other = { ...first, sessionId: randomUUID() };
  await service.connect(first);
  const { models } = await service.models(first);
  assert.deepEqual(models[0].efforts.map(item => item.id), ['low', 'high']);
  assert.equal(models[0].defaultEffort, 'low');
  assert.deepEqual(await service.models(other), { current: null, models });
  assert.throws(() => service.send({ ...first, text: 'invalid', effort: 'high\nlow' }), /消息或引用无效/);
  await service.send({ ...first, text: 'invalid', modelId: 'other', effort: 'high' });
  assert.ok(events.some(event => event.type === 'error' && /推理强度/.test(event.text)));
  assert.equal(peers[0].prompt, undefined);
  await service.send({ ...other, text: 'ready', modelId: 'fast', effort: 'high' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peers[1].effort, 'high');
  assert.doesNotMatch(peers[1].prompt, /high/);
  assert.equal(peers[0].effort, undefined);
});

test('ACP effort discovery for a new conversation never changes the original session', async t => {
  const { service, peers } = fixture(t, { reasoning: true });
  await service.connect(target);
  const other = { ...target, sessionId: randomUUID() };
  const loaded = await service.models(target);
  assert.ok(loaded.dynamicEfforts);
  assert.equal((await service.models(other)).current, null);
  assert.equal(peers.length, 1);
  const preview = await service.models({ ...other, modelId: 'reason' });
  assert.equal(peers.length, 2);
  assert.equal(peers[0].model, 'lite');
  assert.equal(peers[1].prompt, undefined);
  assert.deepEqual(preview.models[1].efforts, [{ id: 'default', name: 'default' }, { id: 'deep', name: 'deep' }]);
  assert.equal(preview.currentEffort, 'default');
  const blank = await service.models({ ...target, sessionId: randomUUID() });
  assert.ok(blank.dynamicEfforts);
  assert.equal(blank.currentEffort, undefined);
  assert.equal(blank.models[1].efforts, undefined);
  await service.send({ ...other, text: 'question', modelId: 'reason', effort: 'deep' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peers[1].effort, 'deep');
  assert.doesNotMatch(peers[1].prompt, /deep/);
  await assert.rejects(service.models({ ...other, modelId: 'lite' }), /请先结束当前操作/);
  assert.equal(peers[0].effort, 'default');
});

test('invalid or stale model IDs never dispatch the prompt with a different model', async t => {
  const { service, peers, events } = fixture(t, { codex: true });
  const codex = { ...target, provider: 'codex' };
  await service.connect(codex);
  assert.throws(() => service.send({ ...codex, text: 'invalid', modelId: 'a\nb' }), /消息或引用无效/);
  await service.models(codex);
  await service.send({ ...codex, text: 'not sent', modelId: 'removed' });
  assert.equal(peers[0].prompt, undefined);
  assert.ok(events.some(e => e.type === 'error' && /模型不可用/.test(e.text)));
  assert.equal(state(service), 'ready');
  await service.disconnect('codex');
  await assert.rejects(service.models(codex), /请先接入/);
});

test('device state remains pinned to the owning session for a background run after its reply', async t => {
  const { service, peers, updates } = fixture(t);
  const other = { ...target, sessionId: randomUUID() };
  await service.connect(target);
  await service.send({ ...target, text: 'run' });
  const run = await peers[0].call('run_steps', { background: true, steps: [{ type: 'wait', durationMs: 30000 }] });
  assert.equal(run.structuredContent.status, 'running');
  assert.equal(service.status().deviceOwner, target.sessionId);
  const ready = once(updates, 'state');
  peers[0].finish();
  await ready;
  await assert.rejects(service.disconnect(target.provider), /占用/);
  await service.send({ ...other, text: 'question' });
  assert.ok((await peers[1].call('list_sequences')).structuredContent.ok);
  assert.ok((await peers[1].call('list_test_cases')).structuredContent.ok);
  const testRun = await peers[1].call('run_test_case', { caseId: randomUUID(), revision: 1 });
  assert.equal(testRun.structuredContent.code, 'DEVICE_BUSY');
  assert.equal((await peers[1].call('tap', { x: 0.4, y: 0.7 })).structuredContent.code, 'DEVICE_BUSY');
  const released = once(updates, 'device');
  await service.close(target.sessionId);
  assert.equal((await released)[0].owner, null);
  assert.equal(service.status().sessions[0].state, 'running');
  assert.ok((await peers[1].call('help')).structuredContent.ok);
});

test('aborting an unfinished handshake frees only that conversation', { timeout: 5000 }, async t => {
  const { service, updates } = fixture(t, { listTools: false });
  const handshake = once(updates, 'new');
  const ready = service.connect(target);
  await handshake;
  service.cancel(target.sessionId);
  await assert.rejects(ready);
  assert.equal(service.status().providers[1].connected, false);
  assert.equal(state(service), 'ready');
  await service.closeAll();
  assert.equal(service.status().sessions.length, 0);
});

test('only a confirmed desktop grant enables full access for one conversation and provider', async t => {
  const confirmations = [];
  const { service, updates, peers } = fixture(t, {
    codex: true, confirmFullAccess: name => { confirmations.push(name); return confirmations.length > 1; },
  });
  const code = { ...target, provider: 'codex' };
  const other = { ...code, sessionId: randomUUID() };
  const full = { ...code, mode: 'full' };
  const message = { text: 'test', accessMode: 'full' };
  await assert.rejects(service.setAccess(full), /请先接入/);
  await service.connect(code);
  await service.connect(target);
  await assert.rejects(service.setAccess({ ...full, mode: 'always' }), /授权模式/);
  await assert.rejects(service.setAccess({ ...full, approved: true }), /授权模式/);
  assert.deepEqual(await service.setAccess(full), { mode: 'default' });
  await assert.rejects(service.send({ ...code, ...message }), /授权模式/);
  assert.deepEqual(await service.setAccess(full), { mode: 'full' });
  assert.deepEqual(confirmations, ['Codex', 'Codex']);
  await assert.rejects(service.send({ ...target, ...message }), /授权模式/);
  await assert.rejects(service.send({ ...other, ...message }), /授权模式/);
  await assert.rejects(service.send({ ...code, text: 'old queued draft' }), /授权模式/);
  await service.send({ ...code, ...message });
  const [peer] = peers;
  assert.deepEqual(peer.policy, { sandbox: 'dangerFullAccess', approval: 'never' });
  await assert.rejects(service.setAccess({ ...code, mode: 'default' }), /请先结束当前操作/);
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  assert.deepEqual(await service.setAccess({ ...code, mode: 'default' }), { mode: 'default' });
  await assert.rejects(service.send({ ...code, ...message }), /授权模式/);
  await service.send({ ...code, text: 'read-only' });
  assert.deepEqual(peer.policy, { sandbox: 'readOnly', approval: 'on-request' });
  assert.equal(peers.length, 2);
});

test('a delayed access decision cannot cross closure, disconnection or another confirmation', async t => {
  let decision = Promise.withResolvers();
  const { service } = fixture(t, { confirmFullAccess: () => decision.promise });
  const full = { ...target, mode: 'full' };
  await service.connect(target);
  const pending = service.setAccess(full);
  await assert.rejects(service.setAccess(full), /请先结束当前操作/);
  await assert.rejects(service.send({ ...target, text: 'not yet' }), /请先结束当前操作/);
  await service.close(target.sessionId);
  await service.connect(target);
  decision.resolve(true);
  await assert.rejects(pending, /已失效/);
  decision = Promise.withResolvers();
  const second = service.setAccess(full);
  await service.disconnect(target.provider);
  await service.connect(target);
  decision.resolve(true);
  await assert.rejects(second, /已失效/);
  await assert.rejects(service.send({ ...target, text: 'test', accessMode: 'full' }), /授权模式/);
});

test('full access grants one-time ACP and private MCP calls but still requires a device choice', async t => {
  const { service, events, peers, updates, mirror } = fixture(t, { confirmFullAccess: () => true });
  await service.connect(target);
  const [peer] = peers;
  const request = {
    sessionId: 'test', toolCall: { toolCallId: 'one', kind: 'read', title: 'inspect log' },
    options: [{ kind: 'allow_always', optionId: 'persistent' }, { kind: 'allow_once', optionId: 'yes' },
      { kind: 'reject_once', optionId: 'no' }],
  };
  const { caseId, revision } = await mirror.testCase('saveTestCase', {
    title: 'temporary', steps: [{ action: 'inspect', expectedResult: 'done' }],
  });
  await service.setAccess({ ...target, mode: 'full' });
  assert.ok((await peer.call('remove_test_case', { caseId, revision })).isError);
  await service.send({ ...target, text: 'test', accessMode: 'full' });
  assert.equal((await peer.ask('session/request_permission', request)).outcome.optionId, 'yes');
  const result = await peer.call('remove_test_case', { caseId, revision });
  assert.equal(result.structuredContent.removed, true);
  const scope = { scope: 'views' };
  await peer.call('create_library_items', { views: [{ appId: 'example.app', name: 'Home' }] });
  assert.ok((await peer.call('clear_library', { ...scope, dryRun: false })).isError);
  const preview = (await peer.call('clear_library', scope)).structuredContent;
  assert.equal(preview.counts.views, 1);
  const commit = await peer.call('clear_library', { ...scope, dryRun: false, digest: preview.digest });
  assert.equal(commit.structuredContent.dryRun, false);
  assert.equal(events.some(e => e.type === 'approval'), false);
  const choice = once(updates, 'approval');
  const connection = peer.call('connect', { deviceId: 'other-device' });
  const [approval] = await choice;
  assert.match(approval.detail, /other-device/);
  service.answer({ ...target, id: approval.id, allow: false });
  assert.ok((await connection).isError);
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  assert.equal((await peer.ask('session/request_permission', request)).outcome.outcome, 'cancelled');
  await service.setAccess({ ...target, mode: 'default' });
  await service.send({ ...target, text: 'ask' });
  const manual = once(updates, 'approval');
  const pending = peer.ask('session/request_permission', request);
  const [ask] = await manual;
  service.answer({ ...target, id: ask.id, allow: false });
  assert.equal((await pending).outcome.optionId, 'no');
});

test('a CLI exit revokes full access even while a second chat keeps the provider connected', async t => {
  const { service, peers, events } = fixture(t, { confirmFullAccess: () => true });
  await service.connect(target);
  await service.connect({ ...target, sessionId: randomUUID() });
  await service.setAccess({ ...target, mode: 'full' });
  peers[0].exit();
  assert.ok(events.some(e => e.type === 'access' && e.sessionId === target.sessionId && e.mode === 'default'));
  await assert.rejects(service.send({ ...target, text: 'stale', accessMode: 'full' }), /授权模式/);
  await service.send({ ...target, text: 'safe' });
});

test('a missing desktop confirmation handler cannot authorize a new chat', async t => {
  const { service } = fixture(t);
  await service.connect(target);
  const other = { ...target, sessionId: randomUUID() };
  assert.deepEqual(await service.setAccess({ ...other, mode: 'full' }), { mode: 'default' });
  await assert.rejects(service.send({ ...other, text: 'test', accessMode: 'full' }), /授权模式/);
});

test('a full-access chat cannot use the device or stop an active run owned by another chat', async t => {
  const { service, peers, events } = fixture(t, { confirmFullAccess: () => true });
  const other = { ...target, sessionId: randomUUID() };
  await service.connect(target);
  await service.send({ ...target, text: 'hold the device' });
  const { runId } = (await peers[0].call('run_steps', {
    background: true, steps: [{ type: 'wait', durationMs: 30000 }],
  })).structuredContent;
  assert.ok(runId);
  await service.setAccess({ ...other, mode: 'full' });
  await service.send({ ...other, text: 'do not interrupt', accessMode: 'full' });
  const guest = peers[1];
  assert.equal((await guest.call('stop_sequence', { runId })).structuredContent.code, 'DEVICE_BUSY');
  assert.equal((await guest.call('tap', { x: 0.5, y: 0.5 })).structuredContent.code, 'DEVICE_BUSY');
  assert.equal(service.status().deviceOwner, target.sessionId);
  assert.equal(events.some(e => e.type === 'approval'), false);
});
