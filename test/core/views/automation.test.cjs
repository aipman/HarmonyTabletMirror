'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');
const { createMcpTools } = require('../../../desktop/mcp/mcp-tools.cjs');

function sample(page) {
  const data = Buffer.alloc(80 * 40 * 4);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) {
    const pos = (y * 80 + x) * 4;
    data[pos + 3] = 255;
    if (y >= 10 && y < 20) {
      if (x >= 10 && x < 20) data[pos + page] = 255;
      if (x >= 50 && x < 60) data[pos] = data[pos + 1] = 255;
    }
  }
  return { data, mime: 'image/rgba', width: 80, height: 40 };
}

async function setup(t) {
  const active = { id: 'tablet', screen: {}, attempt: 2, viewSessionId: 's', screenId: 'screen' };
  const frames = [0, 1, 2].map(sample);
  const state = { page: 0, seq: 10, age: 0, taps: [], events: [], locked: false };
  const api = createMirrorApi({
    currentSession: () => active, onRecognized: e => state.events.push(e),
    withInput: async run => {
      assert.equal(state.locked, false);
      state.locked = true;
      try {
        return await run({ tap: async point => {
          state.taps.push(point);
          if (state.onTap) await state.onTap();
          else state.page++;
        } });
      } finally { state.locked = false; }
    },
    async requestCapture() {
      if (!state.frozen) state.seq++;
      const f = { ...frames[state.page], frameId: '2:' + state.seq, attempt: 2, capturedAt: Date.now() - state.age };
      state.afterCapture?.();
      return f;
    },
  });
  t.after(() => api.close());
  const ids = [], refs = [];
  const call = api.view;
  for (let i = 0; i < 3; i++) {
    const { viewId } = await call('createView', { name: ['数据', '地块', '详情'][i], appId: 'test' });
    ids.push(viewId);
    state.page = i;
    const { frameRef } = await api.captureReference();
    refs.push(frameRef);
    for (const target of [false, true]) {
      await call('createViewFeature', { viewId, frameRef, feature: {
        kind: 'color', role: 'required', params: { searchMode: 'local' },
        region: { x: (target ? 50 : 10) / 80, y: 0.25, width: 0.125, height: 0.25 },
        ...(target ? { targetId: 'next', state: 'ready' } : {}),
      } });
    }
  }
  state.page = 0;
  const direct = { fromViewId: ids[0], action: { type: 'tap', targetId: 'next', state: 'ready' },
    expect: { viewId: ids[1] } };
  const link = i => call('linkViews', { fromViewId: ids[i], toViewId: ids[i + 1], targetId: 'next', fromState: 'ready' });
  return { api, active, call, state, ids, direct, refs, link, frames };
}

test('a saved sequence checks pages and executes a verified link inside one input lock', async t => {
  const { api, state, ids, link, call } = await setup(t);
  const { linkId } = await link(0);
  const { sequenceId } = await api.sequence('saveSequence', { name: '地块入口', steps: [
    { type: 'recognize_view', viewId: ids[0] },
    { type: 'execute_step', linkId },
    { type: 'recognize_view', viewId: ids[1] },
  ] });
  const result = await api.sequence('runSequence', { sequenceId });
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(result.steps[1].observed.viewId, ids[1]);
  assert.equal(result.steps[2].viewId, ids[1]);
  assert.equal(state.taps.length, 1);
  assert.equal(state.locked, false);
  const wrong = await api.sequence('runSequence', { sequenceId });
  assert.equal(wrong.failedIndex, 0);
  assert.equal(wrong.steps[0].viewId, ids[1]);
  assert.equal(state.taps.length, 1);
  await call('unlinkViews', { linkId });
  const stale = await api.sequence('runSequence', { sequenceId });
  assert.equal(stale.status, 'not_executed');
  assert.equal(stale.failedIndex, 1);
  assert.equal(stale.steps.length, 0);
  assert.equal((await api.sequence('getSequence', { sequenceId })).steps.length, 3);
});

test('a sequence can wait for a page without retrying input and refuses an old observation', async t => {
  const { api, state, ids } = await setup(t);
  const save = timeoutMs => api.sequence('saveSequence', { name: '等待地块', steps: [
    { type: 'recognize_view', viewId: ids[1], timeoutMs },
    { type: 'tap', x: 0.3, y: 0.7 },
  ] });
  state.afterCapture = () => { state.page = 1; };
  const wait = await save(2000);
  assert.equal((await api.sequence('runSequence', { sequenceId: wait.sequenceId })).status, 'passed');
  assert.equal(state.taps.length, 1);
  state.page = 1;
  state.age = 8000;
  const single = await save(0);
  const result = await api.sequence('runSequence', { sequenceId: single.sequenceId });
  assert.equal(result.reason, 'STALE_FRAME');
  assert.equal(result.failedIndex, 0);
  assert.equal(state.taps.length, 1);
});

test('a verified tap binds the source, checks the destination on fresh frames and returns compact proof', async t => {
  const { state, call, direct, ids } = await setup(t);
  const result = await call('executeStep', direct);
  assert.equal(result.status, 'passed');
  assert.equal(result.observed.viewId, ids[1]);
  assert.equal(result.observed.viewName, '地块');
  assert.equal(result.observed.similarity, 1);
  assert.notEqual(result.beforeFrameId, result.observed.frameId);
  assert.ok(result.checkedFrames >= 2);
  assert.deepEqual(state.taps, [{ x: 55 / 80, y: 15 / 40 }]);
  assert.equal(state.locked, false);
  assert.equal(result.evidenceRef, undefined);
});

test('a stale precondition, wrong page or state cannot dispatch input', async t => {
  const { state, call, direct } = await setup(t);
  state.age = 15000;
  const stale = await call('executeStep', direct);
  assert.deepEqual([stale.status, stale.reason], ['not_executed', 'STALE_FRAME']);
  state.age = 0;
  state.page = 2;
  assert.equal((await call('executeStep', direct)).status, 'not_executed');
  state.page = 0;
  direct.action.state = 'disabled';
  assert.equal((await call('executeStep', direct)).status, 'not_executed');
  assert.equal(state.taps.length, 0);
});

test('the same frame never confirms a transition even if its pixels changed, and input is never retried', async t => {
  const { state, direct, call } = await setup(t);
  state.frozen = true;
  const reply = await call('executeStep', { ...direct, timeoutMs: 300 });
  assert.equal(reply.status, 'sent_unconfirmed');
  assert.equal(reply.reason, 'NO_NEW_FRAME');
  assert.match(reply.evidenceRef, /^frame:/);
  assert.equal(state.taps.length, 1);
  assert.equal(state.locked, false);
});

test('a changed session after dispatch or interrupted input yields an uncertain outcome', async t => {
  const { state, direct, active, call } = await setup(t);
  state.onTap = () => { active.screenId = 'portrait'; };
  const result = await call('executeStep', direct);
  assert.deepEqual([result.status, result.reason], ['sent_unconfirmed', 'SESSION_CHANGED']);
  state.onTap = () => { throw new Error('lost ack'); };
  const failed = await call('executeStep', direct);
  assert.deepEqual([failed.status, failed.reason], ['sent_unconfirmed', 'INPUT_FAILED']);
  assert.equal(state.taps.length, 2);
});

test('a stored action works across MCP and direct API and a batch stops after the first failed check', async t => {
  const { api, state, call, link, ids } = await setup(t);
  const { linkId } = await link(0);
  const tools = new Map(createMcpTools(api, {}).map(tool => [tool.name, tool]));
  const response = await tools.get('execute_step').handler({ linkId });
  assert.equal(response.structuredContent.status, 'passed');
  assert.equal(response.structuredContent.observed.viewId, ids[1]);
  const report = await call('runTest', { steps: [{ linkId }, { linkId: (await link(1)).linkId }] });
  assert.equal(report.status, 'not_executed');
  assert.equal(report.failedIndex, 0);
  assert.equal(report.steps.length, 1);
  assert.equal(state.taps.length, 1);
});

test('navigation plans through executable links only, and verifies each hop', async t => {
  const { state, call, ids, link } = await setup(t);
  await call('linkViews', { fromViewId: ids[0], toViewId: ids[2], action: 'not executable' });
  const hops = [(await link(0)).linkId, (await link(1)).linkId];
  const dry = await call('navigateToView', { destination: '详情', dryRun: true });
  assert.deepEqual(dry.linkIds, hops);
  assert.equal(state.taps.length, 0);
  const result = await call('navigateToView', { viewId: ids[2] });
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.linkIds, hops);
  assert.equal(state.page, 2);
  assert.equal(state.taps.length, 2);
});

test('fast recognition reports scope and offline labeled replay does not change the live selection', async t => {
  const { state, call, ids, refs } = await setup(t);
  const fast = await call('recognizeView', { mode: 'fast' });
  assert.equal(fast.scope.complete, false);
  assert.equal(state.events.at(-1).scope.complete, false);
  const report = await call('replayViewSamples', { appId: 'test', samples: [
    { frameRef: refs[0], expectedViewId: ids[0] }, { frameRef: refs[2], expectedViewId: ids[1] },
  ] });
  assert.equal(report.counts.correct, 1);
  assert.equal(report.counts.wrong, 1);
  assert.equal(report.results[1].viewId, ids[2]);
  assert.equal(state.events.length, 1);
  assert.equal(state.taps.length, 0);
});

test('real MCP transport preserves failure phase, observation and reusable evidence without returning image bytes', async t => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { startMcpServer } = require('../../../desktop/mcp/mcp-server.cjs');
  const { api, state, direct, ids } = await setup(t);
  const activity = [];
  const server = await startMcpServer({ host: '127.0.0.1', port: 0, onActivity: e => activity.push(e),
    tools: artifacts => createMcpTools(api, artifacts) });
  const client = new Client({ name: 'step-regression', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  state.onTap = () => { state.page = 2; };
  const result = await call('execute_step', { ...direct, timeoutMs: 450 });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.status, 'sent_unconfirmed');
  assert.equal(result.structuredContent.observed.viewId, ids[2]);
  assert.equal(result.structuredContent.diagnostics.expectedViewId, ids[1]);
  assert.equal(result.structuredContent.diagnostics.evidence[0].status, 'miss');
  assert.equal(result.structuredContent.diagnostics.candidates[0].viewId, ids[2]);
  assert.equal(result.structuredContent.diagnostics.candidates[0].similarity, 1);
  assert.equal(result.content.some(entry => entry.type === 'image'), false);
  assert.equal(activity.at(-1).status, 'failed');
  assert.equal(activity.at(-1).response.observed.viewName, '详情');
  const uri = result.structuredContent.evidenceRef;
  assert.equal(result.content[1].uri, uri);
  const frame = await server.readFrame(uri);
  assert.equal(frame.frameId, result.structuredContent.observed.frameId);
  const saved = await call('save_view_sample', { frameRef: uri, expectedViewId: ids[2], label: 'wrong destination' });
  assert.ok(saved.structuredContent.sampleId);
  await call('release_artifacts', { uris: [uri] });
  assert.equal(await server.readFrame(uri), null);
  const replay = await call('replay_view_samples', { samples: [{ sampleId: saved.structuredContent.sampleId }] });
  assert.equal(replay.structuredContent.counts.correct, 1);
  assert.equal(state.taps.length, 1);
});

test('a labeled sample remains usable after edits and does not silently become an unknown-page sample', async t => {
  const { call, ids, refs } = await setup(t);
  const { sampleId } = await call('saveViewSample', { frameRef: refs[0], expectedViewId: ids[2] });
  await call('removeView', { viewId: ids[2] });
  const { samples } = await call('listViewSamples', {});
  assert.equal(samples[0].expectedMissing, true);
  assert.equal(samples[0].data, undefined);
  await assert.rejects(call('replayViewSamples', { samples: [{ sampleId }] }), { code: 'INVALID_ARGUMENT' });
  await call('labelViewSample', { sampleId, expectedViewId: ids[0] });
  assert.equal((await call('replayViewSamples', { samples: [{ sampleId }] })).counts.correct, 1);
  await call('removeViewSample', { sampleId });
  assert.deepEqual((await call('listViewSamples', {})).samples, []);
});

test('conflicting requests stop before another tap, and abort after sending never cancels the warning', async t => {
  const { call, state, direct } = await setup(t);
  const controller = new AbortController();
  const down = Promise.withResolvers();
  state.onTap = async () => { down.resolve(); };
  const run = call('executeStep', direct, { signal: controller.signal });
  await down.promise;
  assert.equal((await call('executeStep', direct)).reason, 'BUSY');
  controller.abort();
  const result = await run;
  assert.equal(result.status, 'sent_unconfirmed');
  assert.equal(result.reason, 'CANCELLED');
  assert.equal(state.taps.length, 1);
  assert.equal(state.locked, false);
});

test('batch validates the entire plan before input, reports previous successes if a later step fails', async t => {
  const { call, state, direct, frames, link } = await setup(t);
  const invalid = await call('runTest', { steps: [direct, { linkId: 'missing' }] });
  assert.equal(invalid.status, 'not_executed');
  assert.equal(state.taps.length, 0);
  const disconnected = await call('runTest', { steps: [direct, direct] });
  assert.equal(disconnected.status, 'not_executed');
  assert.equal(disconnected.failedIndex, 1);
  assert.equal(state.taps.length, 0);
  // The page is correct but its expected button is missing at runtime.
  for (let y = 10; y < 20; y++) frames[1].data.fill(0, (y * 80 + 50) * 4, (y * 80 + 60) * 4);
  const interrupted = await call('runTest', { steps: [direct, { linkId: (await link(1)).linkId }] });
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.steps[0].status, 'passed');
  assert.equal(interrupted.steps[1].status, 'not_executed');
  assert.equal(interrupted.steps[1].diagnostics.targetId, 'next');
  assert.equal(interrupted.steps[1].diagnostics.evidence[0].status, 'miss');
  assert.equal(interrupted.failedIndex, 1);
  assert.equal(state.taps.length, 1);
});

test('clicking by name uses an unambiguous app and expected button state with a new frame', async t => {
  const { call, state, ids } = await setup(t);
  const args = { fromView: '数据', action: { type: 'tap', targetId: 'next' },
    expect: { view: '地块', targetId: 'next', state: 'ready' } };
  await call('createView', { appId: 'other', name: '数据' });
  assert.equal((await call('executeStep', args)).reason, 'AMBIGUOUS_VIEW_NAME');
  const result = await call('executeStep', { ...args, appId: 'test' });
  assert.equal(result.status, 'passed');
  assert.equal(result.observed.viewId, ids[1]);
  assert.equal(result.observed.state, 'ready');
  assert.equal(result.observed.similarity, 1);
  assert.equal(result.diagnostics, undefined);
  assert.equal(state.taps.length, 1);
});

test('same-page state checks keep the row anchor and cannot accept a different row', async t => {
  const { call, frames, state, refs, ids } = await setup(t);
  const viewId = ids[0];
  const add = (targetId, state, x, y, color) => call('createViewFeature', { viewId, frameRef: refs[0], feature: {
    kind: 'color', targetId, state, role: 'required', params: { searchMode: 'local', color },
    region: { x: x / 80, y: y / 40, width: 10 / 80, height: 0.25 },
  } });
  await add('row', undefined, 10, 10, '#ff0000');
  await add('next', 'done', 50, 29, '#00ffff');
  state.onTap = () => {
    for (let y = 10; y < 20; y++) for (let x = 50; x < 60; x++) {
      frames[0].data.writeUInt32BE(0x000000ff, (y * 80 + x) * 4);
      frames[0].data.writeUInt32BE(0x00ffffff, ((y + 19) * 80 + x) * 4);
    }
  };
  const reply = await call('executeStep', { fromViewId: viewId,
    action: { type: 'tap', targetId: 'next', state: 'ready', sameRowAs: 'row' },
    expect: { viewId, targetId: 'next', state: 'done' }, timeoutMs: 400 });
  assert.equal(reply.status, 'sent_unconfirmed');
  assert.equal(state.taps.length, 1);
});
