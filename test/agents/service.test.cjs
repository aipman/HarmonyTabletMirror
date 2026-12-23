'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createAgentService } = require('../../desktop/agents/service.cjs');

// Only the local ACP peer is simulated. Use a real, authenticated HTTP
// transport and the same in-memory stores and handlers as the desktop app.
function fixture(t, { listTools = true } = {}) {
  const mirror = createMirrorApi({
    currentSession: () => ({ screen: {}, id: 'mock', screenId: '1', attempt: 1, viewSessionId: 'test' }),
    withInput: run => run({}),
  });
  const events = [];
  const updates = new EventEmitter();
  const clients = [];
  const peer = {};
  function spawnRpc() {
    const closeHandlers = [];
    return {
      onClose: fn => closeHandlers.push(fn),
      onRequest: fn => { peer.ask = fn; },
      onNotification: fn => { peer.update = fn; },
      async request(method, params) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
        if (method === 'session/new') {
          const [{ url, headers }] = params.mcpServers;
          peer.url = url;
          peer.token = headers[0].value.slice('Bearer '.length);
          const client = new Client({ name: 'acp-test', version: '1' });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: 'Bearer ' + peer.token } },
          }));
          peer.call = (name, args = {}) => client.callTool({ name, arguments: args });
          if (listTools) await client.listTools();
          peer.exit = () => closeHandlers.forEach(fn => fn(new Error('peer exited')));
          updates.emit('new');
          return { sessionId: 'test' };
        }
        assert.equal(method, 'session/prompt');
        peer.prompt = params.prompt[0].text;
        const { promise, resolve } = Promise.withResolvers();
        peer.finish = (stopReason = 'end_turn') => resolve({ stopReason });
        return promise;
      },
      notify(method) {
        assert.equal(method, 'session/cancel');
        peer.finish('cancelled');
      },
      close() { peer.exit?.(); },
    };
  }
  const service = createAgentService({
    mirror, locale: 'zh-CN', spawnRpc,
    emit: event => { events.push(event); updates.emit(event.type, event); },
    locate: id => id === 'opencode' ? { path: '/mock/opencode', args: [] } : null,
  });
  t.after(async () => {
    await service.disconnect();
    for (const client of clients) await client.close();
    await mirror.close();
  });
  return { service, events, peer, mirror, updates };
}

test('one click opens a private session, gates tool calls and revokes the previous credential', async t => {
  const { service, events, peer } = fixture(t);
  assert.deepEqual(service.status().providers.map(p => [p.id, p.installed]), [['codex', false], ['opencode', true]]);
  await assert.rejects(service.connect('__proto__'), /不支持/);
  await assert.rejects(service.connect('codex'), /未找到/);
  await service.connect('opencode');
  assert.equal(service.status().state, 'ready');
  const { url, token } = peer;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok((await peer.call('help')).isError);
  assert.throws(() => service.send({ text: ' ' }));
  assert.throws(() => service.send({ text: 'x', selection: { kind: 'view', viewId: 'id', instructions: 'test' } }));
  service.send({ text: '使用指南' });
  assert.throws(() => service.send({ text: 'duplicate' }));
  await assert.rejects(service.connect('opencode'));
  const guide = await peer.call('read_skill_section', { section: 1 });
  assert.match(guide.content[0].text, /建立真机连接/);
  assert.doesNotMatch(guide.content[0].text, /如何生成回归步骤/);
  assert.equal((await peer.call('help')).structuredContent.ok, true);
  await service.disconnect();
  await assert.rejects(fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token } }));
  await service.connect('opencode');
  assert.notEqual(token, peer.token);
  assert.ok(!JSON.stringify([...events, service.status()]).includes(token));
});

test('selection is fixed per turn, rechecks revision and can be omitted even with a desktop selection', async t => {
  const { service, peer, mirror, updates } = fixture(t);
  await service.connect('opencode');
  const data = { name: 'reference', steps: [{ type: 'wait', durationMs: 10 }] };
  const { sequenceId, revision } = await mirror.sequence('saveSequence', data);
  const ref = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  mirror.setUserSelection(ref);
  service.send({ text: '解释这一项', selection: ref });
  mirror.setUserSelection(null);
  assert.ok(peer.prompt.includes(sequenceId));
  assert.ok(!peer.prompt.includes('durationMs'));
  const selection = async () => (await peer.call('get_user_selection')).structuredContent.selection;
  assert.equal((await selection()).step.durationMs, 10);
  const changed = await mirror.sequence('saveSequence', { ...data, sequenceId, revision });
  assert.equal(await selection(), null);
  const ready = once(updates, 'state');
  peer.finish();
  await ready;
  mirror.setUserSelection({ ...ref, revision: changed.revision });
  service.send({ text: '无引用', selection: null });
  assert.ok(!peer.prompt.includes(sequenceId));
  assert.equal(await selection(), null);
});

test('approval is single-use and cancellation aborts the owning background run only', async t => {
  const { service, peer, updates, mirror } = fixture(t);
  await service.connect('opencode');
  service.send({ text: 'test' });
  const approval = once(updates, 'approval');
  const pending = peer.call('video_output_start', { deviceId: 'test', includeAudio: true, pureMode: false });
  const [request] = await approval;
  assert.match(request.detail, /includeAudio = true/);
  assert.match(request.detail, /pureMode = false/);
  service.answer({ id: request.id, allow: false });
  assert.throws(() => service.answer({ id: request.id, allow: true }));
  assert.ok((await pending).isError);
  const { runId } = (await peer.call('run_steps', {
    background: true, steps: [{ type: 'wait', durationMs: 10000 }],
  })).structuredContent;
  assert.ok(runId);
  const nextApproval = once(updates, 'approval');
  const connect = peer.call('connect', { deviceId: 'test' });
  const [request2] = await nextApproval;
  service.cancel();
  assert.equal(service.status().state, 'stopping');
  assert.ok((await connect).isError);
  assert.equal(service.status().state, 'ready');
  assert.throws(() => service.answer({ id: request2.id, allow: true }));
  assert.equal((await mirror.sequence('sequenceStatus', { runId })).running, false);
  const other = await mirror.sequence('runSteps', { background: true, steps: [{ type: 'wait', durationMs: 10000 }] });
  service.send({ text: 'anything' });
  service.cancel();
  assert.equal((await mirror.sequence('sequenceStatus', { runId: other.runId })).running, true);
  await mirror.sequence('stopSequence', { runId: other.runId });
});

test('a CLI that exits before listing tools cannot show a successful connection', { timeout: 5000 }, async t => {
  const { service, peer, updates } = fixture(t, { listTools: false });
  const handshake = once(updates, 'new');
  const ready = service.connect('opencode');
  await handshake;
  assert.equal(service.status().state, 'connecting');
  peer.exit();
  await assert.rejects(ready, /peer exited/);
  assert.equal(service.status().state, 'disconnected');
});

test('streaming credential fragments and late events are withheld', async t => {
  const { service, events, peer, updates } = fixture(t);
  await service.connect('opencode');
  service.send({ text: 'example' });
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
