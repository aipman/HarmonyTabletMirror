'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vibe-testing-library-'));
  const filePath = path.join(root, 'combined.sqlite');
  const open = (name, options) => createMirrorApi({ file: path.join(root, name, 'views.sqlite'), ...options });
  const events = [];
  const src = open('one'), dest = open('two', {
    onChanged: () => events.push('view'), onSequenceChanged: () => events.push('sequence'),
    onTestCaseChanged: () => events.push('case'),
  });
  t.after(async () => {
    await Promise.all([src.close(), dest.close()]);
    await fs.rm(root, { recursive: true, force: true });
  });
  const group = await src.view('createViewGroup', { appId: 'app', name: 'Group' });
  const view = await src.view('createView', { appId: 'app', groupId: group.groupId, name: 'Screen' });
  const other = await src.view('createView', { appId: 'app', name: 'Unrelated' });
  const region = { x: .1, y: .1, width: .4, height: .4 };
  await src.view('createViewFeature', {
    viewId: view.viewId, frameRef: 'transient-reference', feature: { kind: 'color', role: 'required', region },
  }, { readFrame: async () => ({ frameId: 'not-exported', width: 40, height: 30,
    data: Buffer.alloc(4800, 255), mime: 'image/rgba' }) });
  await src.view('linkViews', { fromViewId: view.viewId, toViewId: other.viewId, action: 'Next' });
  const seq = await src.sequence('saveSequence', { name: 'Check', steps: [
    { type: 'recognize_view', viewId: view.viewId },
    { type: 'assert_frame', checks: [{ kind: 'color', region, expected: '#FFFFFF', caseId: 'Case1' }] },
  ] });
  const save = (args = {}) => src.library('exportLibrary', { filePath, ...args });
  const preview = (args = {}) => dest.library('importLibrary', { filePath, ...args });
  const commit = ({ digest, scope }) => preview({ dryRun: false, digest, scope });
  return { src, dest, filePath, events, root, view, seq, open, save, preview, commit };
}

const full = { groups: 1, views: 2, links: 1, sequences: 1 };
const empty = { groups: 0, views: 0, links: 0, sequences: 0 };
const names = async api => (await api.view('listViews', { appId: 'app' })).views.map(row => row.name);
const ids = async api => (await api.sequence('listSequences')).sequences.map(row => row.sequenceId);

async function addCase(api, seq) {
  return api.testCase('saveTestCase', {
    title: '首页显示', preconditions: '进入首页', postconditions: '停留在首页',
    steps: [{ action: '检查首页', expectedResult: '白色背景', sequenceId: seq.sequenceId, sequenceRevision: seq.revision }],
  });
}

test('a single project file transfers runnable cases, bindings and visual features without run snapshots', async t => {
  const { src, dest, seq, save, preview, commit, filePath, events, open } = await fixture(t);
  const record = await addCase(src, seq);
  const { caseId, revision } = record;
  await src.testCase('recordTestCaseResult', {
    caseId, revision, results: [{ status: 'passed', actualResult: 'private-run-observation' }],
  });
  const scope = 'project';
  const exported = await save({ scope });
  assert.deepEqual(exported.counts, { ...full, testCases: 1 });
  assert.equal(exported.staleBindings, 0);
  assert.equal((await fs.readFile(filePath)).includes('private-run-observation'), false);
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT caseId FROM test_cases').get().caseId, caseId);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'case_runs'").get(), undefined);
  } finally { db.close(); }
  const plan = await preview({ scope });
  assert.deepEqual(plan.counts, exported.counts);
  assert.equal((await dest.testCase('listTestCases')).total, 0);
  assert.deepEqual(events, []);
  assert.deepEqual((await commit(plan)).counts, plan.counts);
  assert.deepEqual(events.sort(), ['case', 'sequence', 'view']);
  const again = await preview({ scope });
  assert.deepEqual(again.skipped, exported.counts);
  assert.deepEqual((await commit(again)).counts, { ...empty, testCases: 0 });
  assert.equal(events.length, 3);
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  let frames = 0;
  const reopened = open('two', {
    currentSession: () => session, withInput: fn => fn({}),
    requestCapture: async () => ({
      frameId: 's:' + ++frames, capturedAt: Date.now(), attempt: 1, width: 40, height: 30,
      data: Buffer.alloc(4800, 255), mime: 'image/rgba',
    }),
  });
  try {
    assert.deepEqual(await reopened.testCase('getTestCase', { caseId }), record);
    assert.equal((await reopened.testCase('listTestCaseRuns', { caseId })).total, 0);
    const run = await reopened.testCase('runTestCase', { caseId, revision });
    assert.equal(run.status, 'passed');
    assert.equal(run.historySaved, true);
    assert.deepEqual(run.sequence.steps.map(step => step.type), ['recognize_view', 'assert_frame']);
  } finally { await reopened.close(); }
});

test('project import still reads v1, and narrower imports of v2 exclude test cases', async t => {
  const { src, dest, seq, save, preview, commit } = await fixture(t);
  const record = await addCase(src, seq);
  const scope = 'project';
  for (const mode of ['all', 'sequences']) {
    const exportResult = await save({ scope: mode, overwrite: true });
    assert.equal(Object.hasOwn(exportResult.counts, 'testCases'), false);
    assert.deepEqual((await preview({ scope })).counts, { ...exportResult.counts, testCases: 0 });
  }
  await save({ scope, overwrite: true });
  assert.deepEqual((await preview({ scope: 'sequences' })).counts, { ...full, views: 1, links: 0 });
  assert.deepEqual((await commit(await preview())).counts, full);
  assert.equal((await dest.testCase('listTestCases')).total, 0);
  assert.deepEqual((await commit(await preview({ scope }))).counts, { ...empty, testCases: 1 });
  assert.deepEqual(await dest.testCase('getTestCase', { caseId: record.caseId }), record);
});

test('case changes invalidate the preview and a failed case insert rolls all three libraries back', async t => {
  const { src, dest, root, save, preview, seq, commit, events } = await fixture(t);
  const scope = 'project';
  await addCase(src, seq);
  await save({ scope });
  const stale = await preview({ scope });
  const local = await dest.testCase('saveTestCase', { title: '已有用例', steps: [{ action: '1', expectedResult: '2' }] });
  await assert.rejects(commit(stale), { code: 'LIBRARY_CHANGED' });
  events.length = 0;
  const plan = await preview({ scope });
  const db = new DatabaseSync(path.join(root, 'two', 'test-cases.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_case BEFORE INSERT ON test_cases BEGIN SELECT RAISE(ABORT, 'full'); END");
    await assert.rejects(commit(plan), { code: 'LIBRARY_IO_FAILED' });
    assert.deepEqual(events, []);
    assert.deepEqual(await ids(dest), []);
    assert.deepEqual(await names(dest), []);
    assert.equal((await dest.testCase('listTestCases')).total, 1);
    assert.deepEqual(await dest.testCase('getTestCase', { caseId: local.caseId }), local);
    db.exec('DROP TRIGGER reject_case');
    assert.deepEqual((await commit(plan)).counts, { ...full, testCases: 1 });
  } finally { db.close(); }
});

test('project transfer preserves stale automation and never executes a newer sequence implicitly', async t => {
  const { src, dest, save, preview, seq, commit } = await fixture(t);
  const { caseId, revision } = await addCase(src, seq);
  await src.sequence('saveSequence', {
    sequenceId: seq.sequenceId, revision: seq.revision, name: seq.name, steps: [{ type: 'wait', durationMs: 2 }],
  });
  const scope = 'project';
  assert.equal((await save({ scope })).staleBindings, 1);
  const plan = await preview({ scope });
  assert.equal(plan.staleBindings, 1);
  assert.equal((await commit(plan)).staleBindings, 1);
  await assert.rejects(dest.testCase('runTestCase', { caseId, revision }), { code: 'SEQUENCE_CONFLICT' });
});

test('manual-only projects work with private in-memory stores and no connected device', async t => {
  const { filePath } = await fixture(t);
  const first = createMirrorApi({}), second = createMirrorApi({});
  t.after(() => Promise.all([first.close(), second.close()]));
  const record = await first.testCase('saveTestCase', {
    title: '首次启动', steps: [{ action: '打开应用', expectedResult: '显示欢迎页' }],
  });
  const args = { filePath, scope: 'project' };
  const exported = await first.library('exportLibrary', args);
  assert.deepEqual(exported.counts, { ...empty, testCases: 1 });
  const { digest } = await second.library('importLibrary', args);
  await second.library('importLibrary', { ...args, digest, dryRun: false });
  assert.deepEqual(await second.testCase('getTestCase', { caseId: record.caseId }), record);
});

test('preview does not initialize a missing case file and the project can be imported after a busy run', async t => {
  const { src, dest, seq, root, save, preview, commit } = await fixture(t);
  const scope = 'project';
  await addCase(src, seq);
  await save({ scope });
  const plan = await preview({ scope });
  const target = path.join(root, 'two', 'test-cases.sqlite');
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  const { runId } = await dest.sequence('runSteps', { background: true, steps: [{ type: 'wait', durationMs: 60000 }] });
  try { await assert.rejects(commit(plan), { code: 'BUSY' }); }
  finally { await dest.sequence('stopSequence', { runId }); }
  assert.equal((await dest.testCase('listTestCases')).total, 0);
  assert.equal((await commit(plan)).counts.testCases, 1);
});

test('reject malformed project files and protect the source case database', async t => {
  const { src, root, seq, save, preview, filePath } = await fixture(t);
  const scope = 'project';
  await addCase(src, seq);
  const live = path.join(root, 'one', 'test-cases.sqlite');
  await assert.rejects(save({ scope, filePath: live, overwrite: true }), { code: 'LIBRARY_PATH_INVALID' });
  for (const sql of [
    'PRAGMA user_version=1', "UPDATE library_info SET scope='all'", 'ALTER TABLE test_cases ADD unknown TEXT',
    'UPDATE test_cases SET automatedCount=0', "UPDATE test_cases SET steps='not-json'",
  ]) {
    await save({ scope, overwrite: true });
    const db = new DatabaseSync(filePath);
    try { db.exec(sql); } finally { db.close(); }
    await assert.rejects(preview({ scope }), { code: 'LIBRARY_INVALID' });
  }
});

test('portable database carries templates and steps as one private file, preview is read only, reimport is idempotent', async t => {
  const { src, dest, events, filePath, root, seq, save, preview, commit, open } = await fixture(t);
  await src.view('createLibrarySnapshot', { label: 'local-only' });
  assert.deepEqual((await save()).counts, full);
  assert.deepEqual((await fs.readdir(root)).filter(name => name !== 'one'), ['combined.sqlite']);
  const file = await fs.readFile(filePath);
  assert.equal(file.subarray(0, 15).toString(), 'SQLite format 3');
  assert.ok(!file.includes('local-only') && !file.includes('transient-reference'));
  if (process.platform !== 'win32') assert.equal((await fs.stat(filePath)).mode & 0o077, 0);
  const db = new DatabaseSync(filePath, { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM view_features').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sequences').get().n, 1);
  db.close();
  const plan = await preview();
  assert.deepEqual(plan.counts, full);
  assert.deepEqual(await names(dest), []);
  assert.deepEqual(await ids(dest), []);
  assert.deepEqual(events, []);
  assert.deepEqual((await commit(plan)).counts, full);
  assert.deepEqual(await names(dest), ['Screen', 'Unrelated']);
  assert.deepEqual(await ids(dest), [seq.sequenceId]);
  assert.deepEqual(events.sort(), ['sequence', 'view']);
  const again = await preview();
  assert.deepEqual(again.skipped, full);
  assert.deepEqual((await commit(again)).counts, empty);
  assert.equal(events.length, 2);
  const reopened = open('two');
  try {
    assert.deepEqual(await names(reopened), await names(dest));
    assert.deepEqual(await reopened.sequence('getSequence', { sequenceId: seq.sequenceId }), seq);
    assert.deepEqual(await reopened.view('listViewLibrary', {}), await src.view('listViewLibrary', {}));
  } finally { await reopened.close(); }
});

test('scoped export and scoped import both retain only dependencies, including group and feature', async t => {
  const { dest, save, preview, commit } = await fixture(t);
  const partial = { groups: 1, views: 1, links: 0, sequences: 1 };
  const scope = 'sequences';
  assert.deepEqual((await save({ scope })).counts, partial);
  assert.deepEqual((await preview()).counts, partial);
  await save({ overwrite: true });
  const plan = await preview({ scope });
  assert.deepEqual(plan.counts, partial);
  await commit(plan);
  assert.deepEqual(await names(dest), ['Screen']);
  assert.equal((await dest.view('listViews', { appId: 'app' })).views[0].features.length, 1);
  assert.deepEqual((await preview()).counts, { ...empty, views: 1, links: 1 });
});

test('confirmation rejects file, scope or destination edits and must include the digest', async t => {
  const { src, dest, save, preview, commit } = await fixture(t);
  await save();
  const plan = await preview();
  await assert.rejects(preview({ dryRun: false }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(commit({ ...plan, scope: 'sequences' }), { code: 'LIBRARY_CHANGED' });
  await src.view('createView', { name: 'New', appId: 'app' });
  await save({ overwrite: true });
  await assert.rejects(commit(plan), { code: 'LIBRARY_CHANGED' });
  const next = await preview();
  await dest.sequence('saveSequence', { name: 'Local', steps: [{ type: 'wait', durationMs: 5 }] });
  await assert.rejects(commit(next), { code: 'LIBRARY_CHANGED' });
  assert.deepEqual(await names(dest), []);
  assert.equal((await ids(dest)).length, 1);
});

test('a failure inserting steps rolls back both SQLite databases and leaves view cache untouched', async t => {
  const { root, save, preview, commit, dest, events, open } = await fixture(t);
  await save();
  const plan = await preview();
  const db = new DatabaseSync(path.join(root, 'two', 'step-sequences.sqlite'));
  db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON sequences BEGIN SELECT RAISE(ABORT, 'full'); END");
  await assert.rejects(commit(plan), { code: 'SEQUENCE_STORE_FAILED' });
  assert.deepEqual(events, []);
  assert.deepEqual(await ids(dest), []);
  assert.deepEqual(await names(dest), []);
  const second = open('two');
  try { assert.deepEqual(await names(second), []); } finally { await second.close(); }
  db.exec('DROP TRIGGER reject_insert');
  db.close();
  assert.deepEqual((await commit(plan)).counts, full);
});

test('unsafe destinations, extra schema objects, invalid data and arbitrary SQLite files are rejected', async t => {
  const { src, dest, filePath, root, save, preview } = await fixture(t);
  await save();
  await assert.rejects(save(), { code: 'LIBRARY_FILE_EXISTS' });
  for (const file of ['views.sqlite', 'step-sequences.sqlite']) {
    await assert.rejects(save({ filePath: path.join(root, 'one', file), overwrite: true }), { code: 'LIBRARY_PATH_INVALID' });
  }
  await assert.rejects(preview({ filePath: path.join(root, 'one', 'views.sqlite') }), { code: 'LIBRARY_INVALID' });
  let db = new DatabaseSync(filePath);
  db.exec('CREATE VIEW unexpected AS SELECT * FROM views');
  db.close();
  await assert.rejects(preview(), { code: 'LIBRARY_INVALID' });
  await save({ overwrite: true });
  db = new DatabaseSync(filePath);
  db.exec("UPDATE sequences SET steps = '[]'");
  db.close();
  await assert.rejects(preview(), { code: 'LIBRARY_INVALID' });
  await fs.writeFile(filePath, 'not a database');
  await assert.rejects(preview(), { code: 'LIBRARY_INVALID' });
  assert.deepEqual(await names(src), ['Screen', 'Unrelated']);
  assert.deepEqual(await ids(dest), []);
});

test('do not modify the destination during automation or after cancellation', async t => {
  const { dest, save, preview, commit, filePath } = await fixture(t);
  await save();
  const plan = await preview();
  const { runId } = await dest.sequence('runSteps', { background: true, steps: [{ type: 'wait', durationMs: 60000 }] });
  try { await assert.rejects(commit(plan), { code: 'BUSY' }); }
  finally { await dest.sequence('stopSequence', { runId }); }
  await assert.rejects(dest.library('importLibrary', { filePath, digest: plan.digest, dryRun: false },
    { signal: AbortSignal.abort() }));
  assert.deepEqual(await names(dest), []);
  assert.deepEqual(await ids(dest), []);
});
