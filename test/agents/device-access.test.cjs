'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createDeviceAccess } = require('../../desktop/agents/device-access.cjs');
const { openBridge } = require('../../desktop/agents/mcp-bridge.cjs');

test('device access drains all requests and ignores repeated or stale turn completion', () => {
  const changes = [];
  const access = createDeviceAccess(id => changes.push(id));
  const first = { provider: 'codex' }, next = { provider: 'opencode' };
  const release = access.acquire('a', first);
  const second = access.acquire('a', first);
  release();
  assert.equal(access.acquire('a', next), null);
  access.finish(first);
  access.finish(first);
  assert.equal(access.ownerProvider(), 'codex');
  assert.equal(access.acquire('b', next), null);
  second();
  const releaseNext = access.acquire('b', next);
  access.finish(first);
  releaseNext();
  assert.equal(access.ownerProvider(), 'opencode');
  assert.deepEqual(changes, ['a', null, 'b']);
  access.finish(next);
  assert.equal(access.ownerProvider(), undefined);
  assert.deepEqual(changes, ['a', null, 'b', null]);
});

const point = { x: 0.1, y: 0.2 };
const wait = { type: 'wait', durationMs: 30000 };

// Distinct authenticated MCP servers and one real sequence runner, with
// simulated input and capture. No provider process or hardware is involved.
async function fixture(t, { tap = () => {}, approve = () => true, offline = false } = {}) {
  const changes = [];
  const approvals = [];
  const deviceAccess = createDeviceAccess(id => changes.push(id));
  const session = { screen: {}, id: 'mock', screenId: '1', attempt: 1, viewSessionId: 'test' };
  const mirror = createMirrorApi(offline ? {} : {
    currentSession: () => session, listDevices: () => [{ id: 'mock' }],
    withInput: run => run({ tap }),
    requestCapture: () => ({ attempt: 1, frameId: '1:1', mime: 'image/png', data: Buffer.from('frame') }),
  });
  if (offline) mirror.listPlugins = () => ({ plugins: [], activeDevice: null });
  else mirror.tap = tap;
  t.after(() => mirror.close());

  async function peer(sessionId, locale) {
    const connection = new AbortController();
    const start = () => ({ signal: connection.signal, getSelection: () => ({ selection: null }) });
    let turn = start();
    const server = await openBridge({
      sessionId, locale, deviceAccess, mirror, signal: connection.signal, turn: () => turn,
      approve(request) { approvals.push(request); return approve(request); },
    });
    const client = new Client({ name: 'agent-test', version: '1' });
    t.after(async () => {
      connection.abort();
      deviceAccess.finish(turn);
      await client.close();
      await server.close();
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
    }));
    return {
      call: (name, args = {}) => client.callTool({ name, arguments: args }),
      next() { deviceAccess.finish(turn); turn = start(); },
      disconnect() { connection.abort(); deviceAccess.finish(turn); turn = null; },
    };
  }
  const a = await peer('private-a', 'zh-CN');
  const b = await peer('private-b', 'en');
  return { a, b, changes, approvals, mirror };
}

async function busy(result) {
  const { isError, structuredContent, content } = await result;
  assert.ok(isError);
  assert.equal(structuredContent?.code, 'DEVICE_BUSY');
  assert.equal(structuredContent.ok, false);
  assert.doesNotMatch(JSON.stringify({ structuredContent, content }), /private-/);
  return structuredContent.message;
}

test('one turn owns device control between calls while independent reads proceed', async t => {
  const taps = [];
  const { a, b, changes, approvals } = await fixture(t, { tap: p => taps.push(p) });
  assert.ok((await a.call('tap', point)).structuredContent.ok);
  for (const name of ['help', 'list_devices', 'get_user_selection', 'list_sequences', 'list_view_library', 'capture_frame']) {
    assert.ok((await b.call(name)).structuredContent?.ok, name);
  }
  for (const [name, args] of [
    ['disconnect'], ['connect', { deviceId: 'mock' }], ['tap', point], ['input_text', { text: 'x' }],
    ['execute_step', { linkId: 'test' }], ['run_test', { steps: [{ linkId: 'test' }] }],
    ['navigate_to_view', { viewId: 'test' }], ['run_steps', { steps: [wait] }],
    ['run_sequence', { sequenceId: 'test' }], ['video_output_stop'],
  ]) {
    assert.match(await busy(b.call(name, args)), /device/);
  }
  assert.deepEqual(approvals, []);
  assert.deepEqual(taps, [point]);
  a.next();
  assert.ok((await b.call('tap', point)).structuredContent.ok);
  assert.match(await busy(a.call('tap', point)), /设备/);
  assert.deepEqual(changes, ['private-a', null, 'private-b']);
  assert.deepEqual(taps, [point, point]);
});

test('private MCP previews never ask for permission and declined batch changes keep data intact', async t => {
  const { a, b, approvals, changes } = await fixture(t, { approve: () => false, offline: true });
  const help = (await a.call('help')).structuredContent;
  assert.equal(help.plugins.activeDevice, null);
  assert.match(help.message, /离线/);
  assert.equal((await a.call('download_skill')).structuredContent.artifact.name, 'SKILL.md');
  const sections = (await a.call('read_skill_section')).content[0].text;
  const section = Number(sections.match(/(\d+)\. 批量管理/)?.[1]);
  assert.match((await a.call('read_skill_section', { section })).content[0].text, /clear_library/);
  const { created } = (await a.call('create_library_items', {
    views: [{ appId: 'example.app', name: 'Home' }],
  })).structuredContent;
  const targets = { viewIds: [created.views[0].id] };
  const batch = (await a.call('remove_library_items', targets)).structuredContent;
  const clear = (await b.call('clear_library', { scope: 'project' })).structuredContent;
  assert.equal(batch.dryRun, true);
  assert.equal(clear.dryRun, true);
  assert.deepEqual(approvals, []);
  assert.ok((await a.call('remove_library_items', { ...targets, dryRun: false, digest: batch.digest })).isError);
  assert.ok((await b.call('clear_library', { scope: 'project', dryRun: false, digest: clear.digest })).isError);
  assert.equal(approvals.length, 2);
  assert.match(approvals[0].title, /立即删除/);
  assert.match(approvals[0].detail, /1 个视图/);
  assert.match(approvals[0].detail, /Home/);
  assert.match(approvals[1].title, /all three libraries/);
  assert.match(approvals[1].detail, /clear_library · project/);
  assert.match(approvals[1].detail, /Views 1/);
  assert.ok(!JSON.stringify(approvals).includes(batch.digest));
  assert.equal((await a.call('list_library_items', { scope: 'views' })).structuredContent.total, 1);
  assert.deepEqual(changes, []);
});

test('batch deletion rejects changes both before and while awaiting approval', async t => {
  let mutate = true;
  const { a, b, approvals } = await fixture(t, {
    async approve() {
      if (mutate) await b.call('create_library_items', { sequences: [{ name: 'Late', steps: [wait] }] });
      return true;
    },
  });
  await a.call('create_library_items', { sequences: [{ name: 'First', steps: [wait] }] });
  const scope = { scope: 'sequences' };
  const preview = (await a.call('clear_library', scope)).structuredContent;
  const commit = digest => a.call('clear_library', { ...scope, dryRun: false, digest });
  assert.equal((await commit(preview.digest)).structuredContent.code, 'LIBRARY_CHANGED');
  assert.equal((await commit(preview.digest)).structuredContent.code, 'LIBRARY_CHANGED');
  assert.equal(approvals.length, 1);
  mutate = false;
  const fresh = (await a.call('clear_library', scope)).structuredContent;
  assert.equal(fresh.counts.sequences, 2);
  assert.equal((await commit(fresh.digest)).structuredContent.dryRun, false);
  assert.equal(approvals.length, 2);
});

test('approval neither reserves the device nor bypasses a competing acquisition', async t => {
  const asked = Promise.withResolvers(), decision = Promise.withResolvers();
  const { a, b, changes } = await fixture(t, {
    approve() { asked.resolve(); return decision.promise; },
  });
  const pending = a.call('connect', { deviceId: 'mock' });
  await asked.promise;
  assert.deepEqual(changes, []);
  assert.ok((await b.call('tap', point)).structuredContent.ok);
  decision.resolve(true);
  await busy(pending);
  assert.deepEqual(changes, ['private-b']);
});

test('a late tool error releases only the finished turn after its input has settled', async t => {
  const sent = Promise.withResolvers(), delivery = Promise.withResolvers();
  t.after(() => delivery.resolve());
  const { a, b, changes } = await fixture(t, {
    tap() { sent.resolve(); return delivery.promise; },
  });
  const pending = a.call('tap', point);
  await sent.promise;
  a.next();
  await busy(b.call('disconnect'));
  delivery.reject(new Error('connection lost'));
  assert.ok((await pending).isError);
  assert.deepEqual(changes, ['private-a', null]);
});

test('only the originating bridge can stop its background steps across turns', async t => {
  const { a, b, approvals, changes, mirror } = await fixture(t);
  const { runId } = (await a.call('run_steps', { background: true, steps: [wait] })).structuredContent;
  assert.ok(runId);
  a.next();
  await busy(a.call('tap', point));
  await busy(b.call('stop_sequence', { runId }));
  await busy(b.call('stop_sequence'));
  assert.deepEqual(approvals, []);
  assert.ok((await a.call('sequence_status', { runId })).structuredContent.running);
  assert.ok((await a.call('stop_sequence')).structuredContent.stopped);
  assert.ok(approvals[0].detail.includes(runId));
  assert.deepEqual(changes, ['private-a', null]);
  const other = await mirror.sequence('runSteps', { background: true, steps: [wait] });
  assert.equal((await b.call('stop_sequence')).structuredContent.code, 'RUN_NOT_FOUND');
  assert.ok((await mirror.sequence('sequenceStatus', { runId: other.runId })).running);
});

test('a stale stop approval cannot cancel a newer saved sequence', async t => {
  const asked = Promise.withResolvers(), decision = Promise.withResolvers();
  const { a, b, mirror } = await fixture(t, {
    approve() { asked.resolve(); return decision.promise; },
  });
  const { sequenceId } = await mirror.sequence('saveSequence', { name: 'test', steps: [wait] });
  const start = async () => (await a.call('run_sequence', { sequenceId, background: true })).structuredContent.runId;
  const first = await start();
  assert.ok(first);
  a.next();
  const stop = a.call('stop_sequence');
  await asked.promise;
  await mirror.sequence('stopSequence', { runId: first });
  const next = await start();
  assert.ok(next);
  decision.resolve(true);
  assert.ok((await stop).isError);
  await busy(b.call('stop_sequence', { runId: next }));
  assert.ok((await mirror.sequence('sequenceStatus', { runId: next })).running);
});

test('disconnect cannot release a saved background run while device input is still in flight', async t => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.after(() => pending.resolve());
  const { a, b, mirror, changes } = await fixture(t, {
    tap() { started.resolve(); return pending.promise; },
  });
  const { sequenceId } = await mirror.sequence('saveSequence', { name: 'test', steps: [{ type: 'tap', ...point }] });
  const { runId } = (await a.call('run_sequence', { sequenceId, background: true })).structuredContent;
  assert.ok(runId);
  await started.promise;
  a.next();
  a.disconnect();
  await busy(b.call('disconnect'));
  assert.deepEqual(changes, ['private-a']);
  pending.resolve();
  assert.ok((await b.call('tap', point)).structuredContent.ok);
  assert.deepEqual(changes, ['private-a', null, 'private-b']);
  assert.equal((await mirror.sequence('sequenceStatus', { runId })).running, false);
});
