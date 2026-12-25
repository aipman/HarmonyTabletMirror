'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');

const home = { appId: 'app', name: 'Home' };
const manual = { title: 'Manual', steps: [{ action: 'Check', expectedResult: 'Visible' }] };
const full = { groups: 1, views: 2, features: 1, links: 1, sequences: 1, testCases: 2, caseRuns: 1 };
const clear = (api, scope = 'project') => api.library('clearLibrary', { scope });
const commit = (api, { digest }, args = { scope: 'project' }) => api.library(
  args.scope ? 'clearLibrary' : 'removeLibraryItems', { ...args, digest, dryRun: false });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vibe-testing-management-'));
  const file = path.join(root, 'views.sqlite');
  const events = [];
  const notify = event => events.push(event);
  const api = createMirrorApi({ file, onChanged: notify, onSequenceChanged: notify, onTestCaseChanged: notify });
  t.after(async () => {
    await api.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const add = args => api.library('createLibraryItems', args);
  const { groupId } = await api.view('createViewGroup', { appId: home.appId, name: 'Group' });
  const { created: { views: [view, other] } } = await add({ views: [{ ...home, groupId }, { ...home, name: 'Other' }] });
  const viewId = view.id;
  await api.view('createViewFeature', {
    viewId, frameRef: 'frame', feature: { kind: 'color', role: 'required', region: { x: .1, y: .1, width: .4, height: .4 } },
  }, { readFrame: async () => ({ frameId: 'f', width: 40, height: 30, data: Buffer.alloc(4800, 255), mime: 'image/rgba' }) });
  await api.view('linkViews', { fromViewId: viewId, toViewId: other.id, action: 'Next' });
  const { created: { sequences: [seq] } } = await add({
    sequences: [{ name: 'Home', steps: [{ type: 'recognize_view', viewId }] }],
  });
  const step = { ...manual.steps[0], sequenceId: seq.id, sequenceRevision: seq.revision };
  const { created: { testCases: [bound, unbound] } } = await add({
    testCases: [{ title: 'Automated', steps: [step] }, manual],
  });
  const record = () => api.testCase('recordTestCaseResult', {
    caseId: bound.id, revision: 1, results: [{ status: 'passed', actualResult: 'visible' }],
  });
  await record();
  events.length = 0;
  return { api, file, root, events, add, record, viewId, seq, bound, unbound, step, groupId };
}

test('offline creation reuses views and lists compact, searchable, paged records', async t => {
  const { api, viewId, add, seq, bound, groupId } = await fixture(t);
  const list = (scope, options) => api.library('listLibraryItems', { scope, ...options });
  const { created, counts, reusedViews } = await add({ views: [home], testCases: [manual] });
  assert.deepEqual([counts.views, counts.testCases], [0, 1]);
  assert.deepEqual(reusedViews, [{ ...home, id: viewId, featureCount: 1, groupId }]);
  assert.deepEqual((await list('views', { query: 'HOME' })).items, reusedViews);
  assert.deepEqual((await list('sequences', { query: seq.id })).items, [seq]);
  assert.deepEqual((await list('testCases', { query: bound.id })).items, [bound]);
  assert.equal(bound.automatedCount, 1);
  const page = await list('testCases', { query: 'Manual', offset: 1, limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  assert.notEqual(page.items[0].id, created.testCases[0].id);
});

test('invalid batch entries and unsafe removal requests leave the whole project unchanged', async t => {
  const { api, add, events, viewId, step } = await fixture(t);
  const before = await clear(api);
  const views = [{ ...home, name: 'Never saved' }];
  await assert.rejects(add({ views, testCases: [manual, { ...manual, steps: [{ ...step, sequenceRevision: 2 }] }] }),
    { code: 'SEQUENCE_CONFLICT' });
  await assert.rejects(add({ views, sequences: [{ name: 'Missing', steps: [{ type: 'recognize_view', viewId: 'unknown' }] }] }),
    { code: 'VIEW_NOT_FOUND' });
  for (const bad of [{}, { views: Array(201).fill(home) }, { testCases: [{ ...manual, caseId: 'mine' }] }]) {
    await assert.rejects(add(bad), { code: 'INVALID_ARGUMENT' });
  }
  for (const bad of [{}, { viewIds: [viewId, viewId] }, { viewIds: [viewId], dryRun: false },
    { caseIds: Array.from({ length: 1000 }, (_, i) => String(i)), viewIds: [viewId] }]) {
    await assert.rejects(api.library('removeLibraryItems', bad), { code: 'INVALID_ARGUMENT' });
  }
  for (const bad of [{}, { scope: 'all' }, { scope: 'views', query: 'Home' }, { scope: 'project', dryRun: false }]) {
    await assert.rejects(api.library('clearLibrary', bad), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(api.library('removeLibraryItems', { viewIds: [viewId, 'absent'] }), { code: 'LIBRARY_ITEMS_MISSING' });
  assert.deepEqual(await clear(api), before);
  assert.deepEqual(events, []);
});

test('selected deletion preserves unselected records and reports indirect dependencies without deleting them', async t => {
  const { api, viewId, seq, bound, unbound, groupId, events, file } = await fixture(t);
  const selection = { viewIds: [viewId], caseIds: [unbound.id] };
  const impact = await api.library('removeLibraryItems', selection);
  assert.equal(impact.dryRun, true);
  assert.deepEqual(impact.counts, { ...full, groups: 0, views: 1, sequences: 0, testCases: 1, caseRuns: 0 });
  assert.deepEqual(impact.affected, { sequences: 1, testCases: 1 });
  assert.deepEqual((await clear(api)).counts, full);
  await assert.rejects(commit(api, impact, { caseIds: [bound.id] }), { code: 'LIBRARY_CHANGED' });
  assert.equal(events.length, 0);
  assert.equal((await commit(api, impact, selection)).dryRun, false);
  assert.equal(events.length, 2);
  assert.ok(events.some(e => e.removedCaseIds?.includes(unbound.id)));
  assert.ok(events.some(e => e.removedViewIds?.includes(viewId) && e.removedLinkIds.length === 1));
  const remaining = await clear(api, 'views');
  assert.equal(remaining.counts.groups, 1);
  await commit(api, remaining, { scope: 'views' });
  assert.ok(events.some(e => e.removedGroupIds?.includes(groupId)));
  const sequences = await clear(api, 'sequences');
  assert.deepEqual(sequences.affected, { sequences: 0, testCases: 1 });
  await commit(api, sequences, { scope: 'sequences' });
  assert.ok(events.some(e => e.removedSequenceIds?.includes(seq.id)));
  const reopened = createMirrorApi({ file });
  try {
    const cases = await clear(reopened, 'testCases');
    assert.deepEqual(cases.counts, { ...full, views: 0, groups: 0, links: 0, features: 0, sequences: 0, testCases: 1 });
    assert.equal((await reopened.testCase('listTestCaseRuns', { caseId: bound.id })).total, 1);
    await commit(reopened, cases, { scope: 'testCases' });
    assert.equal((await clear(reopened)).counts.caseRuns, 0);
  } finally { await reopened.close(); }
});

test('preview binds scope and run history, refuses live executions, and project definitions can be restored', async t => {
  const { api, root, record } = await fixture(t);
  const backup = { scope: 'project', filePath: path.join(root, 'backup.sqlite') };
  const snapshot = await api.view('createLibrarySnapshot', { label: 'baseline' });
  await api.library('exportLibrary', backup);
  const before = await clear(api);
  await assert.rejects(commit(api, before, { scope: 'views' }), { code: 'LIBRARY_CHANGED' });
  await record();
  await assert.rejects(commit(api, before), { code: 'LIBRARY_CHANGED' });
  const plan = await clear(api);
  assert.deepEqual(plan.counts, { ...full, caseRuns: 2 });
  const { runId } = await api.sequence('runSteps', { background: true, steps: [{ type: 'wait', durationMs: 60000 }] });
  try { await assert.rejects(commit(api, plan), { code: 'BUSY' }); }
  finally { await api.sequence('stopSequence', { runId }); }
  await commit(api, plan);
  assert.ok(Object.values((await clear(api)).counts).every(n => n === 0));
  assert.deepEqual((await api.view('listLibrarySnapshots', {})).snapshots, [snapshot]);
  const { digest } = await api.library('importLibrary', backup);
  await api.library('importLibrary', { ...backup, dryRun: false, digest });
  assert.deepEqual((await clear(api)).counts, { ...full, caseRuns: 0 });
});

test('late SQLite failure rolls back deletes in all three stores without publishing a change', async t => {
  const { api, root, events, file } = await fixture(t);
  const plan = await clear(api);
  const db = new DatabaseSync(path.join(root, 'test-cases.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_case BEFORE DELETE ON test_cases BEGIN SELECT RAISE(ABORT, 'full'); END");
    await assert.rejects(commit(api, plan), { code: 'LIBRARY_IO_FAILED' });
  } finally { db.close(); }
  assert.deepEqual(events, []);
  assert.deepEqual(await clear(api), plan);
  const reopened = createMirrorApi({ file });
  try { assert.deepEqual((await clear(reopened)).counts, full); }
  finally { await reopened.close(); }
});

test('a full page can be created offline and a thousand selected IDs removed without touching other items', async t => {
  const api = createMirrorApi({});
  t.after(() => api.close());
  const caseIds = [];
  const { created } = await api.library('createLibraryItems', { views: [home], testCases: [manual] });
  for (let batch = 0; batch < 5; batch++) {
    const testCases = Array.from({ length: 200 }, (_, i) => ({ ...manual, title: 'Bulk ' + batch + '-' + i }));
    const result = await api.library('createLibraryItems', { testCases });
    caseIds.push(...result.created.testCases.map(row => row.id));
  }
  const list = () => api.library('listLibraryItems', { scope: 'testCases', limit: 200 });
  assert.equal((await list()).items.length, 200);
  const plan = await api.library('removeLibraryItems', { caseIds });
  assert.equal(plan.counts.testCases, 1000);
  assert.equal(plan.examples.testCases.length, 5);
  await commit(api, plan, { caseIds });
  assert.deepEqual((await list()).items, created.testCases);
  assert.equal((await clear(api)).counts.views, 1);
});
