'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');
const { createTestCaseService } = require('../../desktop/core/test-cases/test-case-service.cjs');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');

function node(tag) {
  return {
    tag, dataset: {}, children: [], value: '', textContent: '',
    addEventListener(type, fn) { this['on' + type] = fn; },
    setAttribute(name, value) { this[name] = value; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    scrollIntoView() {}, focus() { this.focused = true; },
    get firstElementChild() { return this.children[0]; },
    get all() { return [this, ...this.children.flatMap(item => item.all)]; },
    get text() { return this.all.map(item => item.textContent).join(' '); },
    set(value) { this.value = value; this.oninput?.(); this.onchange?.(); },
  };
}

// Use the real in-memory case database. Only the device-side automation is simulated.
function panel(t) {
  const nodes = Object.fromEntries([...read('index.html').matchAll(/<(\w+)[^>]* id="((?:test-case|user-selection)[\w-]*)"/g)]
    .map(([, tag, id]) => [id, node(tag)]));
  const el = name => nodes['test-case-' + name] ?? el('content').all.find(item => item.id === 'test-case-' + name);
  const fields = name => el('content').all.filter(item => item.className === 'case-' + name);
  const state = { confirm: true, sequence: { sequenceId: 'seq', revision: 1, name: 'Check home',
    steps: [{ type: 'recognize_view', viewId: 'home' }] }, runs: 0 };
  const sequences = {
    async call(method, args) {
      if (method === 'getSequence') return state.sequence;
      if (method === 'listSequences') {
        if (state.sequenceError) throw new Error('unavailable');
        return { sequences: [state.sequence] };
      }
      assert.equal(method, 'runSteps');
      state.runs++;
      return { status: 'passed', runId: 'auto-' + state.runs, steps: args.steps.map(step => ({ ...step, status: 'passed' })) };
    },
  };
  const service = createTestCaseService({ file: ':memory:', sequences, onChanged: change => state.changed(change) });
  t.after(() => service.close());
  const tablet = {
    sequenceCall: sequences.call, testCaseChanged(listener) { state.changed = listener; },
    sequenceChanged(listener) { state.sequenceChanged = listener; },
    async setUserSelection(item) { state.selection = structuredClone(item); },
    async testCaseCall(method, args) {
      if (state.historyError && method === 'listTestCaseRuns') throw new Error('unavailable');
      const result = await service.call(method, args);
      if (method === 'runTestCase' && state.historyLost) result.historySaved = false;
      return result;
    },
  };
  const document = { createElement: node, getElementById: id => nodes[id] };
  runInNewContext(['user-selection.js', 'test-case-panel.js'].map(read).join('\n'), {
    tablet, document, window: { confirm: () => state.confirm }, t: translator('zh-CN'), locale: 'zh-CN',
    isReferenceClick: event => !!event.ctrlKey, message: error => error.message, setTimeout, clearTimeout,
  });
  const show = () => el('panel')['onsidebar-show']();
  const click = (item, ctrlKey = false) => (typeof item === 'string' ? el(item) : item).onclick({ ctrlKey });
  return { el, fields, state, tablet, click, show, call: service.call };
}

test('project export works across filters and blocks a second transfer while the desktop dialog is open', async t => {
  const { el, tablet, click, show } = panel(t);
  await show();
  assert.equal(el('transfer').hidden, false);
  assert.match(el('export').title, /用例绑定.*执行记录不随文件迁移/);
  el('search').value = '局部筛选';
  const pending = Promise.withResolvers();
  const calls = [];
  tablet.exportLibrary = (...args) => { calls.push(args); return pending.promise; };
  tablet.importLibrary = () => calls.push('import');
  const exporting = click('export');
  assert.ok(el('import').disabled && el('export').disabled && el('body').disabled);
  await click('import');
  assert.deepEqual(calls, [['project']]);
  pending.resolve({ counts: { testCases: 60, views: 7, sequences: 42 }, staleBindings: 3 });
  await exporting;
  assert.match(el('status').textContent, /用例 60.*视图 7.*序列 42\n有 3 处步骤绑定已失效/);
  assert.equal(el('search').value, '局部筛选');
  assert.equal(el('export').disabled, false);
});

test('project import refreshes the catalog and resolves bindings, without running the imported case', async t => {
  const { el, state, tablet, click, show, call } = panel(t);
  await show();
  el('search').value = '旧筛选';
  const calls = [];
  tablet.importLibrary = async (...args) => {
    calls.push(args);
    await call('saveTestCase', { title: '新用例', steps: [
      { action: '打开', expectedResult: '主页', sequenceId: 'seq', sequenceRevision: 1 },
    ] });
    state.changed({ imported: 1 });
    return { counts: { testCases: 1, views: 4, sequences: 2, groups: 1, links: 3 }, staleBindings: 0 };
  };
  await click('import');
  assert.deepEqual(calls, [['project']]);
  assert.equal(el('search').value, '');
  assert.match(el('status').textContent, /用例 1.*视图 4.*序列 2.*分组 1.*跳转 3/);
  assert.doesNotMatch(el('status').textContent, /失效/);
  assert.match(el('list').text, /新用例/);
  await click(el('list').firstElementChild);
  assert.match(el('content').text, /Check home/);
  assert.equal(el('run').disabled, false);
  assert.equal(state.runs, 0);
  assert.equal(el('transfer').hidden, true);
  await click('edit');
  el('title').set('未保存草稿');
  await state.changed({ imported: 1 });
  assert.equal(el('title').value, '未保存草稿');
  assert.ok(el('import').disabled && el('export').disabled);
});

test('cancelled, failed and duplicate transfers preserve the current catalog', async t => {
  const { el, tablet, click, show } = panel(t);
  await show();
  el('search').value = '保留筛选';
  const before = el('list').firstElementChild;
  tablet.importLibrary = tablet.exportLibrary = async () => null;
  await click('import');
  await click('export');
  assert.equal(el('status').textContent, '');
  tablet.exportLibrary = async () => { throw new Error('未能写入文件'); };
  await click('export');
  assert.equal(el('status').dataset.error, 'true');
  assert.equal(el('status').textContent, '未能写入文件');
  tablet.importLibrary = async () => ({ counts: { testCases: 0, views: 0, sequences: 0 }, staleBindings: 2 });
  await click('import');
  assert.match(el('status').textContent, /没有需要新增的内容。\n有 2 处步骤绑定已失效/);
  assert.equal(el('list').firstElementChild, before);
  assert.equal(el('search').value, '保留筛选');
  assert.equal(el('import').disabled, false);
});

test('an external project import cannot interrupt a new unsaved case', async t => {
  const { el, state, click, show } = panel(t);
  await show();
  await click('new');
  el('title').set('新草稿');
  await state.changed({ imported: 1 });
  assert.equal(el('title').value, '新草稿');
  assert.equal(el('transfer').hidden, true);
  assert.equal(el('status').textContent, '');
});

test('author ordered steps, record manual results and preserve the original text in revision history', async t => {
  const { el, fields, state, click, show, call } = panel(t);
  await show();
  await click('new');
  el('title').set('首页');
  fields('action')[0].set('检查菜单');
  fields('expected')[0].set('可见');
  await click('add');
  fields('action')[1].set('打开首页');
  fields('expected')[1].set('标题出现');
  const second = el('steps').children[1];
  await click(second.firstElementChild.children[1]);
  await click('save');
  const [entry] = (await call('listTestCases')).testCases;
  assert.ok(entry);
  const { caseId } = entry;
  assert.deepEqual((await call('getTestCase', { caseId })).steps.map(row => row.action), ['打开首页', '检查菜单']);
  assert.equal(el('run').disabled, true);
  await click('manual');
  fields('outcome')[0].set('passed');
  fields('actual')[0].set('标题正确');
  fields('outcome')[1].set('failed');
  await click('record');
  assert.equal(fields('actual')[1].focused, true);
  fields('actual')[1].set('缺少菜单');
  await click('record');
  assert.ok(el('content').firstElementChild.open);
  assert.match(el('content').text, /缺少菜单/);
  await click('back');
  await click('edit');
  fields('action')[0].set('新版步骤');
  await click('save');
  assert.match(el('content').text, /新版步骤/);
  await click('history');
  assert.match(el('content').text, /打开首页/);
  assert.doesNotMatch(el('content').text, /新版步骤/);
  assert.equal(state.runs, 0);
});

test('Control-click references a saved case without opening it and revision conflicts keep the draft', async t => {
  const { el, fields, state, show, click, call } = panel(t);
  el('panel').hidden = true;
  const saved = await call('saveTestCase', { title: '旧标题', steps: [{ action: '打开', expectedResult: '展示' }] });
  el('panel').hidden = false;
  await show();
  const row = el('list').firstElementChild;
  await click(row, true);
  assert.deepEqual(state.selection, { kind: 'testCase', caseId: saved.caseId, revision: 1 });
  assert.equal(row.dataset.userSelected, 'true');
  assert.equal(el('selected').hidden, true);
  await click(row);
  await click('selected', true);
  assert.equal(state.selection, null);
  await click('edit');
  fields('action')[0].set('保留草稿');
  await call('saveTestCase', { caseId: saved.caseId, revision: saved.revision, title: '其他修改', steps: saved.steps });
  await show();
  await click('save');
  assert.equal(el('status').dataset.error, 'true');
  assert.equal(fields('action')[0].value, '保留草稿');
  state.confirm = false;
  await click('cancel');
  assert.equal(fields('action')[0].value, '保留草稿');
  state.confirm = true;
  await click('cancel');
  assert.equal(el('selected').textContent, '其他修改');
  await click('edit');
  await click('remove');
  assert.equal((await call('listTestCases')).total, 0);
});

test('automation requires confirmation and stale bindings are never silently upgraded on tab switch', async t => {
  const { el, fields, state, click, show, call } = panel(t);
  await show();
  await click('new');
  el('title').set('已绑定');
  fields('action')[0].set('打开');
  fields('expected')[0].set('展示');
  fields('binding')[0].set('seq');
  state.sequence.revision++;
  await show();
  assert.equal(fields('binding')[0].value, 'stale');
  await click('save');
  assert.equal((await call('listTestCases')).total, 0);
  fields('binding')[0].set('seq');
  await click('save');
  assert.equal(el('run').disabled, false);
  state.confirm = false;
  await click('run');
  assert.equal(state.runs, 0);
  state.confirm = true;
  state.historyLost = true;
  await click('run');
  assert.equal(state.runs, 1);
  assert.equal(el('status').dataset.error, 'true');
  assert.match(el('content').text, /识别视图 · home · 通过/);
  await show();
  assert.match(el('content').text, /识别视图 · home · 通过/);
  assert.equal(state.runs, 1);
  await click('back');
  state.sequence.revision++;
  await state.sequenceChanged();
  assert.equal(el('run').disabled, true);
  state.sequenceError = true;
  await show();
  assert.equal(el('manual').disabled, false);
});

test('search across pages, then keep a submitted result visible if refreshing run history fails', async t => {
  const { el, fields, state, click, show, call } = panel(t);
  el('panel').hidden = true;
  for (let i = 0; i < 31; i++) {
    await call('saveTestCase', { title: '项目 ' + i, steps: [{ action: '打开', expectedResult: i ? '稳定' : '100%' }] });
  }
  el('panel').hidden = false;
  await show();
  assert.equal(el('list').children.length, 30);
  await click('next');
  assert.equal(el('list').children.length, 1);
  assert.equal(el('next').disabled, true);
  await click('prev');
  el('search').set('100%');
  await click('refresh');
  assert.equal(el('list').children.length, 1);
  await click(el('list').firstElementChild);
  assert.equal(el('selected').textContent, '项目 0');
  await click('manual');
  fields('outcome')[0].set('blocked');
  fields('actual')[0].set('测试环境不可用');
  state.historyError = true;
  await click('record');
  assert.equal(el('status').dataset.error, 'true');
  assert.equal(el('record').hidden, true);
  assert.match(el('content').text, /测试环境不可用/);
  const [saved] = (await call('listTestCases', { query: '100%' })).testCases;
  assert.equal(saved.latestStatus, 'blocked');
  assert.equal((await call('listTestCaseRuns', { caseId: saved.caseId })).total, 1);
});

test('a batch removal while bindings refresh preserves the edited case and clears its reference', async t => {
  const { el, fields, state, show, click, call } = panel(t);
  el('panel').hidden = true;
  const saved = await call('saveTestCase', { title: '旧标题', steps: [{ action: '打开', expectedResult: '展示' }] });
  el('panel').hidden = false;
  await show();
  await click(el('list').firstElementChild, true);
  await click(el('list').firstElementChild);
  await click('edit');
  fields('action')[0].set('保留草稿');
  const refresh = state.sequenceChanged();
  await state.changed({ removedCaseIds: [saved.caseId] });
  await refresh;
  assert.equal(state.selection, null);
  assert.equal(el('remove').hidden, true);
  assert.equal(fields('action')[0].value, '保留草稿');
  await click('save');
  assert.notEqual((await call('listTestCases', {})).testCases[0].caseId, saved.caseId);
});
