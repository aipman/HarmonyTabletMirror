'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openSequenceStore } = require('../../../desktop/core/sequences/sequence-store.cjs');
const { openTestCaseStore } = require('../../../desktop/core/test-cases/test-case-store.cjs');
const { openViewStore } = require('../../../desktop/core/views/view-store.cjs');

function temporaryFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-testing-steps-'));
  const file = path.join(root, 'profile', 'sequences.sqlite');
  const stores = [];
  t.after(() => {
    // Windows requires all handles to be closed before unlinking the file.
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function open() {
    const store = openSequenceStore(file);
    stores.push(store);
    return store;
  }
  return { file, open };
}

const example = {
  name: '巡检', description: '从首页打开菜单',
  steps: [
    { type: 'recognize_view', viewId: 'home' },
    { type: 'tap', x: 0.3, y: 0.4 },
    { type: 'swipe', points: [{ x: 0, y: 1 }, { x: 0.3, y: 0.7 }, { x: 1, y: 0 }], durationMs: 200 },
    { type: 'hdc', command: 'device_model' },
  ],
};

test('an ordered sequence survives reopening independently of the view library', t => {
  const { file, open } = temporaryFile(t);
  const store = open();
  const saved = store.save(example);
  store.close();
  assert.match(saved.sequenceId, /^[0-9a-f-]{36}$/);
  assert.equal(saved.revision, 1);
  assert.equal(saved.stepCount, example.steps.length);
  assert.equal(saved.updatedAt, saved.createdAt);
  assert.deepEqual(saved.steps, example.steps);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['sequences.sqlite']);

  const reopened = open();
  const { steps, ...summary } = saved;
  assert.deepEqual(reopened.list(), { sequences: [summary] });
  assert.deepEqual(reopened.get(saved), saved);
  steps[0].viewId = 'other';
  assert.deepEqual(reopened.get(saved).steps, example.steps);
});

test('latest edits sort first even within one millisecond and duplicate names keep distinct IDs', t => {
  t.mock.method(Date, 'now', () => 1770000000000);
  const store = openSequenceStore();
  t.after(() => store.close());
  const first = store.save(example);
  const second = store.save(example);
  assert.notEqual(first.sequenceId, second.sequenceId);
  const ids = () => store.list().sequences.map(item => item.sequenceId);
  assert.deepEqual(ids(), [second.sequenceId, first.sequenceId]);
  const updated = store.save({ ...first, name: '改名', description: '', steps: [{ type: 'wait', durationMs: 100 }] });
  assert.equal(updated.createdAt, first.createdAt);
  assert.equal(updated.revision, 2);
  assert.equal(updated.description, '');
  assert.equal(updated.stepCount, 1);
  assert.deepEqual(updated.steps, [{ type: 'wait', durationMs: 100 }]);
  assert.deepEqual(ids(), [first.sequenceId, second.sequenceId]);
  assert.deepEqual(store.get(second), second);
});

test('stale revisions cannot overwrite or delete edits made through a second handle', t => {
  const { open } = temporaryFile(t);
  const a = open();
  const b = open();
  const original = a.save(example);
  const current = b.save({ ...original, name: '保留此版本' });
  assert.throws(() => a.save(original), { code: 'SEQUENCE_CONFLICT' });
  assert.throws(() => a.remove(original), { code: 'SEQUENCE_CONFLICT' });
  assert.deepEqual(a.get(original), current);
  const { sequenceId } = current;
  assert.deepEqual(a.remove(current), { sequenceId, removed: true });
  assert.deepEqual(b.list(), { sequences: [] });
  assert.throws(() => b.get({ sequenceId }), { code: 'SEQUENCE_NOT_FOUND' });
  assert.throws(() => b.save(current), { code: 'SEQUENCE_NOT_FOUND' });
  assert.throws(() => b.remove({ sequenceId }), { code: 'SEQUENCE_NOT_FOUND' });
});

test('an unrelated SQLite file cannot be initialized or modified as a sequence store', t => {
  const { file, open } = temporaryFile(t);
  fs.mkdirSync(path.dirname(file));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE views (id TEXT PRIMARY KEY); PRAGMA user_version = 1');
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(open, { code: 'STORE_VERSION' });
  assert.deepEqual(fs.readFileSync(file), before);
});

test('bulk removal rechecks selected revisions, children and run history inside one write transaction', async t => {
  const { file, open } = temporaryFile(t);
  const seq = open(), writer = open();
  const caseFile = path.join(path.dirname(file), 'cases.sqlite');
  const viewFile = path.join(path.dirname(file), 'views.sqlite');
  const cases = openTestCaseStore(caseFile);
  const views = await openViewStore(viewFile);
  const other = await openViewStore(viewFile);
  try {
    const group = { groupId: 'g', appId: 'app', name: 'Open' };
    const home = { viewId: 'home', groupId: 'g', appId: 'app', name: 'Home', features: [{ featureId: 'button' }] };
    const end = { viewId: 'end', appId: 'app', name: 'End', features: [] };
    const link = { linkId: 'link', fromViewId: 'home', toViewId: 'end' };
    const visual = { views: [home, end], groups: [group], links: [link] };
    views.save(visual);
    views.read();
    const original = seq.save(example);
    const record = cases.save({ title: 'Open', preconditions: '', postconditions: '',
      steps: [{ action: 'Open', expectedResult: 'Visible' }] });
    const keep = cases.save({ title: 'Keep', preconditions: '', postconditions: '',
      steps: [{ action: 'Check', expectedResult: 'Visible' }] });
    const rows = { ...visual, views: [home], sequences: [original], testCases: [record], runs: [] };
    const remove = () => seq.removeLibrary(rows, viewFile, caseFile);
    const stale = { code: 'LIBRARY_CHANGED' };

    other.save({ ...visual, views: [end, { ...home, features: [...home.features, { featureId: 'extra' }] }] });
    assert.equal(views.readExternalChanges().views.find(v => v.viewId === 'home').features.length, 2);
    assert.equal(views.readExternalChanges(), undefined);
    assert.throws(remove, stale);
    assert.equal(views.read().views.find(v => v.viewId === 'home').features.length, 2);
    other.save({ ...visual, links: [link, { linkId: 'new', fromViewId: 'end', toViewId: 'home' }] });
    assert.throws(remove, stale);
    assert.equal(views.read().links.length, 2);
    other.save(visual);
    const newer = writer.save({ ...original, name: 'Updated' });
    assert.throws(remove, stale);
    assert.deepEqual(seq.get(newer), newer);
    rows.sequences = [newer];
    const run = { caseId: record.caseId, runId: 'run', revision: record.revision };
    cases.record({ ...run, status: 'passed', results: [] });
    assert.throws(remove, stale);
    assert.deepEqual(views.read(), visual);
    assert.deepEqual(seq.get(newer), newer);
    assert.deepEqual(cases.readRunIndex(), [run]);
    rows.runs = [run];
    remove();
    assert.deepEqual(views.read(), { views: [end], groups: [], links: [] });
    assert.deepEqual(seq.readLibrary(), []);
    assert.deepEqual(cases.readRunIndex(), []);
    assert.deepEqual(cases.readLibrary(), [keep]);
  } finally {
    other.close();
    views.close();
    cases.close();
  }
});

test('failed writes roll back and the handle closes safely even after an error', t => {
  const { file, open } = temporaryFile(t);
  const store = open();
  const saved = store.save(example);
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TRIGGER interrupt AFTER UPDATE ON sequences
             BEGIN SELECT RAISE(FAIL, 'interrupted'); END`);
    assert.throws(() => store.save({ ...saved, name: '不应保存' }), { code: 'SEQUENCE_STORE_FAILED' });
    assert.deepEqual(store.get(saved), saved);
    db.exec('DROP TRIGGER interrupt');
    assert.equal(store.save({ ...saved, name: '恢复写入' }).revision, 2);
  } finally {
    db.close();
  }
  store.close();
  assert.throws(() => store.list(), { code: 'CANCELLED' });
});

test('an unreadable database or damaged sequence reports a clear error without losing the rest', t => {
  const { file, open } = temporaryFile(t);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'broken'.repeat(100));
  assert.throws(open, { code: 'SEQUENCE_STORE_FAILED' });
  fs.unlinkSync(file);
  const store = open();
  const broken = store.save(example);
  const valid = store.save(example);
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE sequences SET steps = ? WHERE sequenceId = ?').run('[', broken.sequenceId);
  } finally {
    db.close();
  }
  assert.throws(() => store.get(broken), { code: 'SEQUENCE_CORRUPT' });
  assert.equal(store.list().sequences.length, 2);
  store.remove({ sequenceId: broken.sequenceId });
  assert.deepEqual(store.get(valid), valid);
});
