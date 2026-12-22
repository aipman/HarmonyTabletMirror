'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');

const tap = { type: 'tap', x: 0.2, y: 0.4 };
const wait = { type: 'wait', durationMs: 1 };
function fake(t, overrides = {}) {
  const sent = [];
  const session = { id: 'device', screen: {}, screenId: 'a', viewSessionId: 's' };
  const input = {
    tap: point => sent.push(point), swipe: gesture => sent.push(gesture),
    longPress: press => sent.push(press), systemKey: key => sent.push(key),
    hdc: args => { sent.push(args); return { output: 'OK', truncated: false }; },
    ...overrides,
  };
  let locks = 0;
  const api = createMirrorApi({ currentSession: () => session,
    withInput: async fn => { locks++; return fn(input); } });
  t.after(() => api.close());
  const save = async steps => (await api.sequence('saveSequence', { name: 'daily', steps })).sequenceId;
  return { call: api.sequence, save, sent, session, locks: () => locks };
}

test('sequence CRUD needs no views or device and never creates a view database', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-sequences-'));
  const file = path.join(root, 'visual-views.sqlite');
  const changes = [];
  const api = createMirrorApi({ file, onSequenceChanged: change => changes.push(change) });
  let second;
  t.after(async () => {
    await second?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const saved = await api.sequence('saveSequence', { name: 'daily', steps: [wait, tap] });
  await api.close();
  assert.equal(changes[0].sequenceId, saved.sequenceId);
  assert.deepEqual(await fs.readdir(root), ['step-sequences.sqlite']);
  second = createMirrorApi({ file });
  assert.equal((await second.sequence('listSequences', {})).sequences[0].stepCount, 2);
  const args = { sequenceId: saved.sequenceId };
  const result = await second.sequence('runSequence', args);
  assert.equal(result.status, 'not_executed');
  assert.equal(result.reason, 'NO_ACTIVE_SESSION');
  assert.equal(result.steps.length, 0);
  const next = await second.sequence('saveSequence', { ...args, name: 'edited', steps: [wait], revision: 1 });
  assert.equal(next.revision, 2);
  await assert.rejects(second.sequence('runSequence', { ...args, revision: 1 }), { code: 'SEQUENCE_CONFLICT' });
  await second.sequence('removeSequence', args);
  assert.deepEqual((await second.sequence('listSequences', {})).sequences, []);
});

test('repeated runs serialize device actions in order and preserve only valid device arguments', async t => {
  const { save, call, sent, locks } = fake(t);
  const points = [{ x: 0, y: 1 }, { x: 0.4, y: 0.6 }, { x: 1, y: 0 }];
  const sequenceId = await save([tap, wait, { type: 'long_press', x: 0, y: 1, durationMs: 600 },
    { type: 'swipe', points, durationMs: 450 }, { type: 'system_key', key: 'home' },
    { type: 'hdc', command: 'start_app', bundleName: 'demo.app', abilityName: 'EntryAbility', label: '启动' }]);
  const result = await call('runSequence', { sequenceId });
  assert.equal(result.status, 'passed');
  assert.equal(result.steps[5].output, 'OK');
  assert.deepEqual(sent, [{ x: 0.2, y: 0.4 }, { x: 0, y: 1, durationMs: 600 },
    { points, durationMs: 450 }, 'home', { command: 'start_app', bundleName: 'demo.app', abilityName: 'EntryAbility' }]);
  assert.equal((await call('runSequence', { sequenceId })).status, 'passed');
  assert.equal(locks(), 2);
});

test('rejects malformed instructions and preflights later unsupported actions before a tap', async t => {
  const { save, call, sent } = fake(t, { hdc: undefined });
  for (const steps of [[], [tap, { type: 'tap', x: 1.1, y: 0 }], [{ type: 'swipe', points: [] }],
    [{ type: 'hdc', command: 'shell', args: 'invalid' }],
    [{ type: 'hdc', command: 'stop_app', bundleName: 'app bad' }],
    [{ type: 'hdc', command: 'device_model', deviceId: 'other' }], Array(129).fill(wait)]) {
    await assert.rejects(save(steps), { code: 'INVALID_ARGUMENT' });
  }
  const sequenceId = await save([tap, { type: 'hdc', command: 'device_model' }]);
  const result = await call('runSequence', { sequenceId });
  assert.equal(result.status, 'not_executed');
  assert.equal(result.failedIndex, 1);
  assert.equal(sent.length, 0);
});

test('an uncertain dispatch or replaced screen stops the run without retrying', async t => {
  let count = 0;
  const { save, call, session } = fake(t, { tap: () => { count++; session.screenId += '-rotated'; } });
  const result = await call('runSequence', { sequenceId: await save([tap, tap]) });
  assert.equal(result.status, 'sent_unconfirmed');
  assert.equal(result.reason, 'SESSION_CHANGED');
  assert.equal(result.failedIndex, 0);
  assert.equal(count, 1);
});

test('background status, explicit cancellation and shutdown all release a pending run', async t => {
  const { save, call, sent } = fake(t);
  const sequenceId = await save([{ type: 'wait', durationMs: 30000 }, tap]);
  const running = await call('runSequence', { sequenceId, background: true });
  assert.equal(running.status, 'running');
  assert.equal((await call('sequenceStatus', {})).runId, running.runId);
  await assert.rejects(call('removeSequence', { sequenceId }), { code: 'BUSY' });
  await assert.rejects(call('runSequence', { sequenceId }), { code: 'BUSY' });
  await assert.rejects(call('stopSequence', { runId: 'older' }), { code: 'RUN_NOT_FOUND' });
  await call('stopSequence', { runId: running.runId });
  await delay(10);
  const stopped = await call('sequenceStatus', {});
  assert.equal(stopped.running, false);
  assert.equal(stopped.lastRun.status, 'cancelled');
  assert.equal(sent.length, 0);
  const api = createMirrorApi({});
  const saved = await api.sequence('saveSequence', { name: 'pause', steps: [{ type: 'wait', durationMs: 30000 }] });
  const pending = api.sequence('runSequence', { sequenceId: saved.sequenceId });
  await api.close();
  assert.equal((await pending).status, 'cancelled');
});

test('a background run survives the response closing but stops when its MCP service shuts down', async t => {
  const { call, sent, save } = fake(t);
  const client = new AbortController();
  const service = new AbortController();
  const sequenceId = await save([{ type: 'wait', durationMs: 2000 }, tap]);
  const { runId } = await call('runSequence', { sequenceId, background: true },
    { signal: client.signal, serviceSignal: service.signal });
  client.abort();
  await delay(5);
  assert.ok((await call('sequenceStatus', { runId })).running);
  service.abort();
  await delay(5);
  assert.equal((await call('sequenceStatus', { runId })).lastRun.status, 'cancelled');
  assert.deepEqual(sent, []);
});
