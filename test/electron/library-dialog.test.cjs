'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');
const { showLibraryDialog } = require('../../desktop/electron/library-dialog.cjs');

test('the preload bridge passes only the chosen scope to the main process', async () => {
  let bridge;
  const contextBridge = { exposeInMainWorld(name, api) { bridge = api; } };
  const ipcRenderer = { invoke: (...args) => args };
  const preload = await fs.readFile(require.resolve('../../desktop/electron/preload.cjs'), 'utf8');
  runInNewContext(preload, { require: () => ({ contextBridge, ipcRenderer }), process });
  assert.deepEqual(bridge.exportLibrary('all', 'arbitrary.sqlite'), ['export-library', 'all']);
  assert.deepEqual(bridge.importLibrary('sequences', { dryRun: false }), ['import-library', 'sequences']);
  assert.deepEqual(bridge.exportLibrary('project', 'arbitrary.sqlite'), ['export-library', 'project']);
  assert.deepEqual(bridge.importLibrary('project', { dryRun: false }), ['import-library', 'project']);
});

async function fixture(t, locale = 'en') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'library-dialog-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const userData = path.join(dir, 'profile');
  await fs.mkdir(userData);
  const state = { path: path.join(dir, 'one.sqlite'), canceled: false, response: 0, calls: [] };
  const dialog = {
    async showSaveDialog(_, options) {
      state.save = options;
      return { canceled: state.canceled, filePath: state.path };
    },
    async showOpenDialog(_, options) {
      state.open = options;
      return { canceled: state.canceled, filePaths: [state.path] };
    },
    async showMessageBox(_, options) {
      state.confirmation = options;
      state.onConfirm?.();
      return { response: state.response };
    },
  };
  state.counts = { groups: 1, views: 3, links: 2, sequences: 4 };
  const library = async (name, args) => {
    state.calls.push([name, args]);
    const cases = count => args.scope === 'project' ? { testCases: count } : {};
    return {
      ...args, counts: state.counts, digest: 'a'.repeat(64),
      ...(args.scope === 'project' && { staleBindings: state.staleBindings }),
      skipped: { groups: 0, views: 7, links: 0, sequences: 0, ...cases(6) },
      renamed: { groups: 0, views: 0, links: 0, sequences: 5, ...cases(9) },
    };
  };
  const deps = { dialog, window: {}, userData, t: translator(locale), library };
  state.run = (method, scope, signal) => showLibraryDialog(deps, method, scope, signal);
  return { state, userData };
}

test('export picks one SQLite file, permits native overwrite confirmation and does not disclose the path', async t => {
  const { state } = await fixture(t);
  const result = await state.run('exportLibrary', 'all');
  assert.deepEqual(state.calls, [['exportLibrary', { filePath: state.path, scope: 'all', overwrite: true }]]);
  assert.deepEqual(state.save.filters[0].extensions, ['sqlite']);
  assert.match(state.save.defaultPath, /\.sqlite$/);
  assert.ok(state.save.properties.includes('showOverwriteConfirmation'));
  assert.deepEqual(result.counts, state.counts);
  assert.equal(result.filePath, undefined);
  state.canceled = true;
  assert.equal(await state.run('exportLibrary', 'sequences'), null);
  assert.equal(await state.run('importLibrary', 'all'), null);
  assert.equal(state.calls.length, 1);
});

test('reject untrusted scopes, unintended extensions and user data paths before export', async t => {
  const { state, userData } = await fixture(t);
  await assert.rejects(state.run('exportLibrary', { scope: 'all', filePath: state.path }));
  await assert.rejects(state.run('badMethod', 'all'));
  assert.equal(state.save, undefined);
  state.path += '.txt';
  await assert.rejects(state.run('exportLibrary', 'all'));
  await assert.rejects(state.run('importLibrary', 'sequences'));
  state.path = path.join(userData, 'visual-views.sqlite');
  await assert.rejects(state.run('exportLibrary', 'all'));
  const alias = path.join(path.dirname(userData), 'alias');
  await fs.symlink(userData, alias, 'junction');
  state.path = path.join(alias, 'step-sequences.sqlite');
  await assert.rejects(state.run('exportLibrary', 'sequences'));
  assert.equal(state.calls.length, 0);
});

test('project export and import include test cases in one database, with confirmation for case-only changes', async t => {
  for (const locale of ['zh-CN', 'en']) {
    const { state } = await fixture(t, locale);
    state.counts = { ...state.counts, testCases: 60 };
    state.staleBindings = 13;
    const written = await state.run('exportLibrary', 'project');
    assert.equal(written.counts.testCases, 60);
    assert.equal(written.staleBindings, 13);
    assert.equal(state.save.defaultPath, 'VibeTesting-project.sqlite');
    assert.match(state.save.message, locale === 'en' ? /run history/i : /执行记录/);
    assert.equal(written.filePath, undefined);
    state.counts = { groups: 0, views: 0, links: 0, sequences: 0, testCases: 12 };
    const imported = await state.run('importLibrary', 'project');
    assert.equal(imported.counts.testCases, 12);
    assert.equal(imported.staleBindings, 13);
    assert.equal(imported.filePath, undefined);
    assert.equal(state.open.message, state.save.message);
    assert.equal(state.calls.length, 3);
    assert.ok(state.calls.every(([, args]) => args.scope === 'project'));
    assert.equal(state.calls[2][1].digest, 'a'.repeat(64));
    const { detail, defaultId, cancelId } = state.confirmation;
    assert.equal(defaultId, cancelId);
    assert.match(detail, locale === 'en' ? /Cases 12.*Cases 6.*Cases 9/is : /用例 12.*用例 6.*用例 9/s);
    assert.equal(/[\u4e00-\u9fff]/.test(detail), locale === 'zh-CN');
    assert.match(detail, /13/);
    state.staleBindings = 0;
    const retry = await state.run('importLibrary', 'project');
    assert.equal(retry.staleBindings, 0);
    assert.equal(state.confirmation.detail.split('\n').length, detail.split('\n').length - 1);
  }
});

test('preview additions, duplicates and conflicts before committing exactly the confirmed digest', async t => {
  const { state } = await fixture(t);
  const result = await state.run('importLibrary', 'sequences');
  const params = { scope: 'sequences', filePath: state.path };
  assert.deepEqual(state.calls, [
    ['importLibrary', { ...params, dryRun: true }],
    ['importLibrary', { ...params, dryRun: false, digest: 'a'.repeat(64) }],
  ]);
  assert.deepEqual(state.open.properties, ['openFile']);
  const { message, detail, defaultId, cancelId } = state.confirmation;
  assert.equal(defaultId, cancelId);
  assert.match(detail, /7/);
  assert.match(detail, /5/);
  assert.match(detail, /all candidate views/);
  assert.match(detail, /run/i);
  assert.doesNotMatch(message + detail, /[\u4e00-\u9fff]/);
  assert.equal(result.filePath, undefined);
});

test('cancellation, interrupted confirmation and duplicate imports never write', async t => {
  const { state } = await fixture(t, 'zh-CN');
  state.response = 1;
  assert.equal(await state.run('importLibrary', 'all'), null);
  assert.match(state.confirmation.detail, /不会自动执行/);
  const controller = new AbortController();
  state.response = 0;
  state.onConfirm = () => controller.abort();
  await assert.rejects(state.run('importLibrary', 'all', controller.signal));
  state.counts = { groups: 0, views: 0, links: 0, sequences: 0 };
  state.confirmation = undefined;
  const noChanges = await state.run('importLibrary', 'all');
  assert.deepEqual(noChanges.counts, state.counts);
  assert.equal(state.confirmation, undefined);
  assert.equal(state.calls.length, 3);
  assert.ok(state.calls.every(([, args]) => args.dryRun));
});
