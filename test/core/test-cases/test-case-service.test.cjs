'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');
const { createTestCaseService } = require('../../../desktop/core/test-cases/test-case-service.cjs');
const { createSequenceService } = require('../../../desktop/core/sequences/sequence-service.cjs');

const manual = { action: '打开输入框', expectedResult: '出现键盘' };
const definition = { title: '输入法', preconditions: '已有账号', postconditions: '回到首页', steps: [manual] };
const version = ({ caseId, revision }) => ({ caseId, revision });
const tap = { type: 'tap', x: 0.25, y: 0.4 };
const verify = { type: 'assert_frame', checks: [
  { kind: 'color', region: { x: 0, y: 0, width: 1, height: 1 }, expected: '#00FF00' },
] };

function mirror(t, opts = {}) {
  const api = createMirrorApi(opts);
  t.after(() => api.close());
  return api;
}

async function bind(api, steps, name = '检查颜色') {
  const saved = await api.sequence('saveSequence', { name, steps });
  return { action: name, expectedResult: '绿色', sequenceId: saved.sequenceId, sequenceRevision: saved.revision };
}

async function temporaryProject(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vt-cases-'));
  const handles = new Set();
  function open(options = {}) {
    const api = createMirrorApi({ file: path.join(root, 'views.sqlite'), ...options });
    handles.add(api);
    return api;
  }
  async function close(api) {
    await api.close();
    handles.delete(api);
  }
  // Windows requires all SQLite handles to be closed before removing the files.
  t.after(async () => {
    await Promise.all(Array.from(handles, close));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, open, close };
}

test('offline creation, literal search, pagination, revision checks and immutable results survive reopen', async t => {
  const { root, open, close } = await temporaryProject(t);
  const changes = [];
  const first = open({ onTestCaseChanged: value => changes.push(value) });
  const create = await first.testCase('saveTestCase', definition);
  const identity = version(create);
  assert.equal(create.revision, 1);
  assert.deepEqual(await fs.readdir(root), ['test-cases.sqlite']);
  await first.testCase('saveTestCase', { title: 'Ready', steps: [{ action: 'A%_"', expectedResult: '测试' }] });
  const record = await first.testCase('recordTestCaseResult', {
    ...identity, results: [{ status: 'passed', actualResult: '键盘已显示' }],
  });
  assert.equal(record.source, 'manual');
  assert.deepEqual(changes.map(item => item.removed), [false, false, false]);
  await close(first);
  const { testCase: call } = open();
  const page = await call('listTestCases', { limit: 1, offset: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.testCases.length, 1);
  assert.equal(page.testCases[0].caseId, create.caseId);
  assert.equal(page.testCases[0].latestStatus, 'passed');
  assert.equal(page.testCases[0].automatedCount, 0);
  assert.equal(page.testCases[0].stepCount, 1);
  for (const query of ['ready', '%_"', '输入法', '已有账号', '回到首页', '出现键盘']) {
    assert.equal((await call('listTestCases', { query })).total, 1);
  }
  assert.deepEqual(await call('listTestCases', { query: 'action' }), { testCases: [], total: 0 });
  assert.deepEqual(await call('getTestCase', { caseId: create.caseId }), create);
  const edited = await call('saveTestCase', { ...identity, title: '新版', steps: [manual, manual] });
  assert.equal(edited.revision, 2);
  assert.equal((await call('listTestCases')).testCases[0].latestStatus, undefined);
  for (const [method, args] of [['removeTestCase', identity], ['runTestCase', identity],
    ['recordTestCaseResult', { ...identity, results: [{ status: 'failed', actualResult: '不同' }] }],
    ['saveTestCase', { ...identity, ...definition }]]) {
    await assert.rejects(call(method, args), { code: 'TEST_CASE_CONFLICT' });
  }
  const key = { caseId: create.caseId };
  assert.deepEqual(await call('listTestCaseRuns', key), { total: 1, runs: [record] });
  assert.deepEqual(record.results[0], { ...manual, status: 'passed', actualResult: '键盘已显示' });
  assert.equal(record.title, definition.title);
  await call('removeTestCase', version(edited));
  for (const method of ['getTestCase', 'listTestCaseRuns']) {
    await assert.rejects(call(method, key), { code: 'TEST_CASE_NOT_FOUND' });
  }
  const db = new DatabaseSync(path.join(root, 'test-cases.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM case_runs').get().n, 0);
  } finally {
    db.close();
  }
});

test('strict definitions, mandatory revision and ordered, complete observations before a manual pass', async t => {
  const { testCase: call } = mirror(t);
  for (const bad of [{ title: '  ' }, { revision: 1 }, { caseId: 'missing' }, { source: 'automatic' }, { steps: [] },
    { steps: [{ ...manual, sequenceId: 's' }] }, { steps: [{ ...manual, sequenceRevision: 4 }] },
    { steps: [{ action: 'x', expectedResult: ' ' }] }, { steps: Array(129).fill(manual) }]) {
    await assert.rejects(call('saveTestCase', { ...definition, ...bad }), { code: 'INVALID_ARGUMENT' });
  }
  const key = version(await call('saveTestCase', { title: 'Two steps', steps: [manual, manual] }));
  const result = status => ({ status, actualResult: 'Observed' });
  const passed = result('passed');
  for (const bad of [[passed], [passed, { ...passed, actualResult: ' ' }], [passed, result('automatic')]]) {
    await assert.rejects(call('recordTestCaseResult', { ...key, results: bad }), { code: 'INVALID_ARGUMENT' });
  }
  for (const status of ['passed', 'blocked', 'skipped', 'failed']) {
    const run = await call('recordTestCaseResult', { ...key, results: [passed, result(status)] });
    assert.equal(run.status, status);
  }
  const page = await call('listTestCaseRuns', { caseId: key.caseId, limit: 2, offset: 1 });
  assert.equal(page.total, 4);
  assert.deepEqual(page.runs.map(run => run.status), ['skipped', 'blocked']);
  await assert.rejects(call('runTestCase', key), { code: 'TEST_CASE_MANUAL' });
});

test('reject incorrect, oversized or stale automation plans before any device action', async t => {
  let locks = 0;
  const api = mirror(t, { currentSession: () => ({ screen: {} }), withInput: () => { locks++; } });
  const save = steps => api.testCase('saveTestCase', { title: 'Bound', steps });
  for (const end of [tap, { type: 'recognize_view' }, { type: 'wait', durationMs: 1 }]) {
    await assert.rejects(save([await bind(api, [verify, end])]), { code: 'TEST_CASE_UNVERIFIED' });
  }
  const long = await bind(api, [...Array(64).fill(tap), verify]);
  await assert.rejects(save([long, long]), { code: 'INVALID_ARGUMENT' });
  const first = await bind(api, [tap, verify]);
  const second = await bind(api, [{ type: 'recognize_view', viewId: 'v' }]);
  const third = await bind(api, [{ type: 'execute_step', linkId: 'l' }]);
  const cases = await save([first, second, third]);
  assert.equal(cases.automatedCount, 3);
  const partial = await save([first, manual]);
  await assert.rejects(api.testCase('runTestCase', version(partial)), { code: 'TEST_CASE_MANUAL' });
  const changed = await api.sequence('saveSequence', {
    sequenceId: third.sequenceId, revision: third.sequenceRevision, name: 'New', steps: [verify],
  });
  await assert.rejects(api.testCase('runTestCase', version(cases)), { code: 'SEQUENCE_CONFLICT' });
  await api.sequence('removeSequence', { sequenceId: third.sequenceId, revision: changed.revision });
  await assert.rejects(api.testCase('runTestCase', version(cases)), { code: 'SEQUENCE_NOT_FOUND' });
  assert.equal(locks, 0);
});

test('one locked plan maps verification, failure and skipped actions, keeping evidence only in the live reply', async t => {
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  let locks = 0, frames = 0, taps = 0, failing = true;
  const api = mirror(t, {
    currentSession: () => session,
    withInput(fn) {
      locks++;
      return fn({ tap: () => { taps++; }, hdc: () => ({ output: 'PRIVATE_OUTPUT' }) });
    },
    requestCapture: async () => ({
      frameId: 's:' + ++frames, capturedAt: Date.now(), attempt: 1, width: 1, height: 1, mime: 'image/rgba',
      data: Buffer.from(failing && frames === 2 ? [255, 0, 0, 255] : [0, 255, 0, 255]),
    }),
  });
  const first = await bind(api, [{ type: 'hdc', command: 'device_model' }, verify]);
  const next = await bind(api, [tap, verify]);
  const key = version(await api.testCase('saveTestCase', { title: 'Batch', steps: [first, next, next] }));
  const run = await api.testCase('runTestCase', key, { saveEvidence: () => 'artifact://expired' });
  assert.equal(run.status, 'failed');
  assert.equal(run.historySaved, true);
  assert.equal(locks, 1);
  assert.equal(taps, 1);
  assert.deepEqual(run.results.map(r => r.status), ['passed', 'failed', 'skipped']);
  assert.equal(run.results[1].evidenceRef, 'artifact://expired');
  assert.equal(run.sequence.steps[0].output, 'PRIVATE_OUTPUT');
  const { runs } = await api.testCase('listTestCaseRuns', { caseId: key.caseId });
  assert.doesNotMatch(JSON.stringify(runs), /expired|PRIVATE_OUTPUT/);
  assert.equal(runs[0].results[1].reason, run.reason);
  failing = false;
  const replay = await api.testCase('runTestCase', key);
  assert.equal(replay.status, 'passed');
  assert.equal(replay.assertionSummary.passed, 3);
  assert.equal(locks, 2);
  assert.equal(taps, 3);
  await api.testCase('removeTestCase', key);
  assert.equal((await api.sequence('listSequences')).sequences.length, 2);
});

test('preflight failure and unconfirmed input stay distinct from a successful execution', async t => {
  let taps = 0;
  const session = { screen: {}, screenId: 'original' };
  const api = mirror(t, {
    currentSession: () => session,
    withInput: fn => fn({ tap: () => { taps++; session.screenId = 'changed'; } }),
  });
  const first = await bind(api, [tap, verify]);
  const other = await bind(api, [{ type: 'hdc', command: 'list_apps' }, verify]);
  const run = async steps => api.testCase('runTestCase', version(await api.testCase('saveTestCase', { title: 'Dispatch', steps })));
  const preflight = await run([first, other]);
  assert.equal(preflight.status, 'not_executed');
  assert.equal(preflight.reason, 'UNSUPPORTED_DEVICE');
  assert.deepEqual(preflight.results.map(r => r.status), ['skipped', 'not_executed']);
  assert.equal(taps, 0);
  const dispatched = await run([first, first]);
  assert.equal(dispatched.status, 'sent_unconfirmed');
  assert.deepEqual(dispatched.results.map(r => r.status), ['sent_unconfirmed', 'skipped']);
  assert.equal(taps, 1);
});

test('concurrent handles preserve the original binding and version after an offline run and later edits', async t => {
  const { open } = await temporaryProject(t);
  const api = open();
  const second = open();
  const binding = await bind(api, [verify]);
  const record = { title: 'Retain the old definition', steps: [binding] };
  const key = version(await api.testCase('saveTestCase', record));
  const result = await second.testCase('runTestCase', key);
  assert.equal(result.status, 'not_executed');
  assert.equal(result.results[0].reason, 'NO_ACTIVE_SESSION');
  await api.testCase('saveTestCase', { ...key, ...definition });
  await assert.rejects(second.testCase('saveTestCase', { ...key, ...record }), { code: 'TEST_CASE_CONFLICT' });
  const { runs } = await api.testCase('listTestCaseRuns', { caseId: key.caseId });
  assert.equal(runs[0].title, record.title);
  assert.equal(runs[0].revision, 1);
  assert.equal(runs[0].results[0].sequenceId, binding.sequenceId);
  assert.equal(runs[0].results[0].sequenceRevision, binding.sequenceRevision);
});

test('failure to persist after dispatch never discards the device outcome or replays the action', async t => {
  const { open } = await temporaryProject(t);
  const other = open();
  const session = { screen: {}, screenId: 'original' };
  let key, taps = 0;
  const api = open({
    currentSession: () => session,
    withInput: fn => fn({ tap: async () => {
      taps++;
      await other.testCase('removeTestCase', key);
      session.screenId = 'changed';
    } }),
  });
  key = version(await api.testCase('saveTestCase', { title: 'Dispatch', steps: [await bind(api, [tap, verify])] }));
  const result = await api.testCase('runTestCase', key);
  assert.equal(result.historySaved, false);
  assert.equal(result.historyError, 'TEST_CASE_NOT_FOUND');
  assert.equal(result.status, 'sent_unconfirmed');
  assert.equal(result.sequence.steps[0].type, 'tap');
  assert.equal(taps, 1);
});

test('in-memory batch deletion keeps case histories and notifications in sync with the other stores', async t => {
  const changes = [];
  const service = createTestCaseService({ onChanged: change => changes.push(change) });
  t.after(() => service.close());
  const first = await service.call('saveTestCase', definition);
  const second = await service.call('saveTestCase', { ...definition, title: 'Second' });
  const key = version(first);
  const result = await service.call('recordTestCaseResult', {
    ...key, results: [{ status: 'passed', actualResult: 'Seen' }],
  });
  const history = [{ ...key, runId: result.runId }];
  const page = await service.call('listTestCases', { query: first.caseId.toUpperCase() });
  assert.deepEqual(page.testCases.map(row => row.caseId), [first.caseId]);
  assert.deepEqual(service.readRunIndex(), history);
  changes.length = 0;
  assert.throws(() => service.removeLibrary([first, second], () => { throw new Error('rollback'); }), /rollback/);
  assert.deepEqual(service.readRunIndex(), history);
  assert.deepEqual(service.readLibrary(), [first, second]);
  assert.deepEqual(changes, []);
  service.removeLibrary([first, second], () => {});
  assert.deepEqual(service.readRunIndex(), []);
  assert.deepEqual(service.readLibrary(), []);
  assert.deepEqual(changes, [{ removedCaseIds: [first.caseId, second.caseId] }]);
});

test('closing a standalone case service cancels active work and cannot modify an unrelated database', async t => {
  const { root } = await temporaryProject(t);
  const file = path.join(root, 'other.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE unrelated(value TEXT)');
  db.close();
  const foreign = createTestCaseService({ file });
  await assert.rejects(foreign.call('listTestCases'), { code: 'STORE_VERSION' });
  await foreign.close();
  const session = { screen: {} };
  const sequences = createSequenceService({ currentSession: () => session });
  t.after(() => sequences.close());
  const service = createTestCaseService({ sequences });
  const linked = await bind({ sequence: sequences.call }, [{ type: 'wait', durationMs: 30000 }, verify]);
  const key = version(await service.call('saveTestCase', { title: 'Cancel', steps: [linked] }));
  const started = Promise.withResolvers();
  const run = service.call('runTestCase', key, { onRunStarted: started.resolve });
  assert.throws(() => service.checkLibraryIdle(), { code: 'BUSY' });
  await started.promise;
  assert.throws(() => sequences.checkLibraryIdle(), { code: 'BUSY' });
  await assert.rejects(service.call('removeTestCase', key), { code: 'BUSY' });
  await assert.rejects(service.call('runTestCase', key), { code: 'BUSY' });
  await service.close();
  assert.equal((await run).status, 'cancelled');
  assert.throws(() => service.checkLibraryIdle(), { code: 'CANCELLED' });
  await assert.rejects(service.call('getTestCase', { caseId: key.caseId }), { code: 'CANCELLED' });
});
