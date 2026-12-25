'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');

function node(tagName) {
  return {
    tagName, dataset: {}, children: [], value: '', textContent: '',
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this[key] = value; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() { this.focused = true; },
    get text() { return [this.textContent, ...this.children.map(child => child.text)].join(' '); },
    get selectedOptions() { return this.children.slice(0, 1); },
    querySelectorAll(tag) { return this.children.flatMap(item => item.tagName === tag ? item : item.querySelectorAll(tag)); },
  };
}

// Use the shipped dialog IDs and real API, backed by independent temporary
// SQLite databases. No device or renderer-specific storage is involved.
function panel(t) {
  const html = read('index.html');
  assert.ok(html.includes('src="library-manager.js"'));
  const nodes = Object.fromEntries([...html.matchAll(/<(\w+)[^>]* id="([\w-]+)"/g)]
    .map(([, tag, id]) => [id, node(tag)]));
  const dir = mkdtempSync(path.join(tmpdir(), 'vt-manager-'));
  const api = createMirrorApi({ file: path.join(dir, 'views.sqlite') });
  t.after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const state = { calls: [] };
  const tablet = {
    testCaseChanged(listener) { state.case = listener; },
    viewLibraryChanged(listener) { state.view = listener; },
    sequenceChanged(listener) { state.sequence = listener; },
    viewCall: api.view,
    manageLibrary(method, args) {
      const copy = structuredClone(args);
      state.calls.push({ method, args: copy });
      return api.library(method, copy);
    },
  };
  const document = { createElement: node, getElementById: id => nodes[id] };
  runInNewContext(read('library-manager.js'), {
    tablet, document, window: { confirm: () => state.discard }, t: translator('zh-CN'), message: error => error.message,
    setTimeout(fn) { state.search = fn; }, clearTimeout() { state.search = undefined; },
  });
  const el = id => nodes['library-' + id];
  const click = id => el(id).onclick();
  const open = name => nodes[name + '-manage'].onclick();
  const list = scope => api.library('listLibraryItems', { scope });
  const input = value => { el('input').value = value; el('input').oninput(); };
  const select = checkbox => { checkbox.checked = !checkbox.checked; checkbox.onchange(); };
  return { el, click, open, select, input, list, state, api, tablet };
}

test('library batch creation validates rows, supports JSON, and inserts a real view reference without running it', async t => {
  const { el, click, open, input, list, api } = panel(t);
  await open('view');
  await click('new');
  input('Home\nProfile | User account\nHome');
  await click('save');
  assert.match(el('status').textContent, /应用标识/);
  el('app').value = 'demo';
  await click('save');
  assert.match(el('status').textContent, /新建 2 项，复用 1/);
  await click('close');
  await open('sequence');
  await click('new');
  await click('insert');
  await click('save');
  const { items } = await list('sequences');
  const sequence = await api.sequence('getSequence', { sequenceId: items[0].id });
  assert.equal(sequence.steps[0].viewId, (await list('views')).items.find(view => view.name === sequence.name).id);
  await click('close');
  await open('test-case');
  await click('new');
  input('First\tOpen\tVisible\nUnfinished');
  await click('save');
  assert.match(el('status').textContent, /第 2 行/);
  await click('close');
  assert.equal(el('manager').open, true);
  assert.equal((await list('testCases')).total, 0);
  el('format').value = 'json';
  el('format').onchange();
  await click('example');
  const json = el('input').value;
  input('{}');
  await click('save');
  assert.match(el('status').textContent, /JSON/);
  el('format').value = 'lines';
  el('format').onchange();
  assert.match(el('input').value, /Unfinished/);
  input('First\tOpen\tVisible\nSecond | Tap | Done');
  await click('save');
  await click('new');
  el('format').value = 'json';
  el('format').onchange();
  input(json);
  await click('save');
  assert.equal((await list('testCases')).total, 4);
  const { id: caseId, revision } = (await list('testCases')).items[0];
  await api.testCase('recordTestCaseResult', { caseId, revision, results: [{ status: 'passed', actualResult: 'OK' }] });
  await click('clear');
  assert.match(el('status').textContent, /不包含用例执行记录/);
});

test('library selections span pages, search resets them, cancel keeps records, and only confirmed IDs are removed', async t => {
  const { el, click, open, select, state, api, list } = panel(t);
  await api.library('createLibraryItems', { views: Array.from({ length: 52 }, (_, i) => ({ appId: 'app', name: 'Row ' + i })) });
  await open('view');
  select(el('page'));
  await click('next');
  assert.equal(el('page').checked, false);
  select(el('items').querySelectorAll('input')[1]);
  assert.equal(el('page').indeterminate, true);
  await click('remove');
  assert.equal(state.calls.at(-1).args.viewIds.length, 51);
  assert.equal(state.calls.at(-1).args.dryRun, true);
  await click('cancel');
  assert.equal((await list('views')).total, 52);
  el('search').value = 'Row 51';
  el('search').oninput();
  await state.search();
  assert.equal(el('items').children.length, 1);
  assert.equal(el('remove').disabled, true);
  await click('clear');
  assert.match(el('question').textContent, /不受当前搜索条件限制/);
  await click('cancel');
  select(el('page'));
  await click('remove');
  assert.doesNotMatch(el('question').textContent, /搜索条件/);
  const target = state.calls.at(-1).args.viewIds;
  await Promise.all([click('confirm'), click('confirm')]);
  const commits = state.calls.filter(call => call.args.dryRun === false);
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0].args.viewIds, target);
  assert.match(commits[0].args.digest, /^[0-9a-f]{64}$/);
  assert.equal((await list('views')).total, 51);
});

test('library preview includes retained dependencies and rejects stale changes with and without a client event', async t => {
  const { el, click, open, state, api, list } = panel(t);
  const view = await api.view('createView', { appId: 'demo', name: 'Lobby' });
  await api.sequence('saveSequence', { name: 'Visit lobby', steps: [{ type: 'recognize_view', viewId: view.viewId }] });
  await open('view');
  await click('clear');
  assert.match(el('impact').text, /失去引用.*Visit lobby/);
  await state.sequence();
  assert.equal(el('confirm').disabled, true);
  await click('cancel');
  await click('clear-all');
  assert.equal(state.calls.at(-1).args.scope, 'project');
  await api.view('createView', { appId: 'demo', name: 'New' });
  await click('confirm');
  assert.equal(el('confirm').disabled, true);
  assert.equal(el('status').dataset.error, 'true');
  assert.equal((await list('views')).total, 2);
  await click('cancel');
  await click('clear-all');
  await click('confirm');
  assert.equal((await list('views')).total, 0);
  assert.equal((await list('sequences')).total, 0);
});
