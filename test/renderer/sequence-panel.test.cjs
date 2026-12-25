'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');
const ctrlClick = item => item.onclick({ ctrlKey: true });
const checkTitle = check => check.all.find(item => item.tagName === 'strong');

function node(tagName) {
  return {
    tagName, dataset: {}, style: {}, children: [], value: '', textContent: '',
    setAttribute(key, value) { this[key] = value; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    addEventListener(type, handler) { this['on' + type] = handler; },
    scrollIntoView() { this.scrolled = true; }, focus() {}, checkValidity() { return true; },
    get all() { return [this, ...this.children.flatMap(item => item.all)]; },
    get text() { return this.all.map(item => item.textContent).join(' '); },
  };
}

function panel(data = [], locale = 'en') {
  const html = read('index.html');
  assert.ok(html.includes('src="sequence-panel.js"'));
  const ui = Object.fromEntries([...html.matchAll(/<(\w+)[^>]* id="sequence-([\w-]+)"/g)]
    .map(([, tag, id]) => [id, node(tag)]));
  const calls = [];
  const screen = { ...node('canvas'), hidden: true };
  const stage = node('section');
  const selection = { 'user-selection': node('div'), 'user-selection-label': node('span'), 'user-selection-clear': node('button') };
  const document = { createElement: node, getElementById: id => ({ screen, stage, ...selection })[id] ?? ui[id.slice(9)] };
  ui.panel.hidden = true;
  const state = { confirm: true, result: { status: 'passed', steps: [] } };
  const tablet = {
    async setUserSelection(target) { state.target = structuredClone(target); },
    sequenceChanged(callback) { state.changed = callback; },
    viewLibraryChanged(callback) { state.viewsChanged = callback; },
    async viewCall(method) {
      if (state.libraryError) throw new Error('broken library');
      if (method === 'listViewLibrary') return { apps: [{ appId: 'game', views: [{ name: 'Home', viewId: 'home' }] }] };
      return { links: [{ linkId: 'open', fromViewId: 'home', toViewId: 'next', targetId: 'play' }] };
    },
    async sequenceCall(method, args) {
      calls.push({ method, args: structuredClone(args) });
      if (method === 'sequenceStatus') return state.progress ?? { running: false };
      if (method === 'listSequences') return { sequences: data.map(entry => ({ ...entry, stepCount: entry.steps.length })) };
      const index = data.findIndex(item => item.sequenceId === args.sequenceId);
      if (method === 'getSequence') return data[index];
      if (method === 'saveSequence') {
        const item = { ...args, sequenceId: 'abc', revision: (args.revision ?? 0) + 1 };
        data.splice(index < 0 ? data.length : index, index < 0 ? 0 : 1, item);
        return item;
      }
      if (method === 'removeSequence') data.splice(index, 1);
      if (method === 'runSequence') return state.result;
    },
  };
  const window = { confirm: () => state.confirm, addEventListener(type, fn) { state[type] = fn; } };
  const sidebar = {
    close() {
      ui.panel.hidden = true;
      ui.panel['onsidebar-hide']();
    },
  };
  ui.open.onclick = () => {
    if (!ui.panel.hidden) return sidebar.close();
    ui.panel.hidden = false;
    return ui.panel['onsidebar-show']();
  };
  const scripts = ['user-selection.js', 'preview-geometry.js', 'sequence-preview.js', 'sequence-panel.js'].map(read);
  const references = runInNewContext([...scripts, 'userSelection'].join('\n'), {
    ResizeObserver: class { constructor(fn) { state.resize = fn; } observe() {} },
    tablet, window, document, sidebar, t: translator(locale), message: error => error.message,
    isReferenceClick: event => !!event?.ctrlKey,
    setTimeout(fn) { state.poll = fn; return 1; }, clearTimeout() {},
  });
  return { ui, calls, state, data, tablet, screen, stage, selection, references };
}

function edit(field, value) {
  field.value = value;
  return field.oninput();
}

test('frame assertions edit text and color checks in one step without losing optional fields', async () => {
  const { ui, data, state } = panel();
  await ui.open.onclick();
  edit(ui.name, 'Data');
  ui.type.value = 'assert_frame';
  await ui.add.onclick();
  const field = (name, index = 0) => ui.steps.all.filter(item => item.name === name)[index];
  const button = title => ui.steps.all.find(item => item.tagName === 'button' && item.textContent === title);
  edit(field('timeoutMs'), '2500');
  edit(field('expected'), 'Work data');
  edit(field('caseId'), 'C1');
  edit(field('language'), 'eng');
  edit(field('op'), 'equals');
  edit(field('textMode'), 'line');
  edit(field('minConfidence'), '0.7');
  button('Add check').onclick();
  edit(field('kind', 1), 'color');
  edit(field('expected', 1), '#00c488');
  edit(field('region', 1), '0.05, 0.9, 0.1, 0.1');
  edit(field('tolerance', 1), '10');
  edit(field('minRatio', 1), '0.2');
  await ui.save.onclick();
  assert.equal(data[0].steps[0].type, 'assert_frame');
  assert.equal(data[0].steps[0].timeoutMs, 2500);
  const checks = structuredClone(data[0].steps[0].checks);
  assert.deepEqual(checks[0], { kind: 'text', expected: 'Work data', caseId: 'C1',
    op: 'equals', language: 'eng', textMode: 'line', minConfidence: 0.7 });
  assert.deepEqual(checks[1], { kind: 'color', expected: '#00c488', region: { x: 0.05, y: 0.9, width: 0.1, height: 0.1 },
    tolerance: 10, minRatio: 0.2 });
  edit(ui.description, 'Regression');
  await ui.save.onclick();
  assert.deepEqual(structuredClone(data[0].steps[0].checks), checks);
  state.result = { status: 'failed', failedIndex: 0, assertionSummary: { passed: 1, failed: 1, skipped: 0 },
    steps: [{ status: 'failed', checks: [
      { index: 0, kind: 'text', status: 'failed', caseId: 'C1', op: 'equals',
        expected: 'Work data', actual: 'Home', reason: 'TEXT_MISMATCH' },
      { index: 1, kind: 'color', status: 'passed', expected: '#00c488', minRatio: 0.2, actual: 0.25 },
    ] }] };
  await ui.run.onclick();
  assert.match(ui.status.text, /Checks passed 1, failed 1, skipped 0/);
  const outcome = ui.steps.all.find(item => item.className === 'sequence-result');
  assert.match(outcome.text, /C1.*Work data.*Home.*TEXT_MISMATCH/);
  assert.match(outcome.text, /#00c488.*0\.25/);
  button('Remove check').onclick();
  await ui.save.onclick();
  assert.deepEqual(structuredClone(data[0].steps[0].checks), [checks[1]]);
});

test('assertion fields reject invalid colors and regions, and limit the batch to sixteen checks', async () => {
  const { ui, calls } = panel([], 'zh-CN');
  await ui.open.onclick();
  edit(ui.name, '验证');
  ui.type.value = 'assert_frame';
  await ui.add.onclick();
  const field = key => ui.steps.all.find(item => item.name === key);
  edit(field('kind'), 'color');
  edit(field('expected'), 'bad');
  edit(field('region'), '0,0,1,1');
  await ui.save.onclick();
  assert.match(ui.status.textContent, /颜色/);
  edit(field('expected'), '#00a97f');
  edit(field('region'), '0,0.5,1,0.6');
  await ui.save.onclick();
  assert.match(ui.status.textContent, /区域/);
  assert.ok(!calls.some(entry => entry.method === 'saveSequence'));
  const add = ui.steps.all.find(item => item.textContent === '添加检查项');
  for (let i = 0; i < 15; i++) add.onclick();
  assert.equal(add.disabled, true);
  assert.equal(ui.steps.all.filter(item => item.name === 'kind').length, 16);
});

test('the independent editor orders and persists operations, and never runs an unsaved revision', async () => {
  const { ui, calls, data, state } = panel();
  await ui.open.onclick();
  edit(ui.name, 'Daily');
  for (const kind of ['tap', 'swipe', 'recognize_view', 'hdc', 'execute_step']) {
    ui.type.value = kind;
    await ui.add.onclick();
  }
  const field = key => ui.steps.all.find(item => item.name === key);
  edit(field('viewId'), 'home');
  edit(field('linkId'), 'open');
  edit(field('points'), '0, 0\n0.3, 0.7\n1, 1');
  ui.steps.children[1].all.find(item => item.title === 'Move up').onclick();
  await ui.save.onclick();
  assert.equal(data.length, 1);
  assert.deepEqual(Array.from(data[0].steps, s => s.type), ['swipe', 'tap', 'recognize_view', 'hdc', 'execute_step']);
  assert.equal(data[0].steps[0].points.length, 3);
  assert.equal(data[0].steps[2].viewId, 'home');
  assert.equal(data[0].steps[4].linkId, 'open');
  edit(ui.description, 'Changed');
  assert.equal(ui.run.disabled, true);
  await ui.run.onclick();
  assert.ok(!calls.some(entry => entry.method === 'runSequence'));
  await ui.save.onclick();
  assert.equal(calls.filter(entry => entry.method === 'saveSequence').at(-1).args.revision, 1);
  state.result = { status: 'sent_unconfirmed', failedIndex: 1, reason: 'TIMEOUT', steps: [] };
  await ui.run.onclick();
  assert.equal(calls.find(entry => entry.method === 'runSequence').args.revision, 2);
  assert.match(ui.status.textContent, /Step 2/);
  assert.equal(ui.steps.children[1].dataset.state, 'failed');
  state.confirm = false;
  await ui.remove.onclick();
  assert.equal(data.length, 1);
  state.confirm = true;
  await ui.remove.onclick();
  assert.equal(data.length, 0);
});

test('step validation rejects invalid trajectories and edits survive an external refresh', async () => {
  const { ui, calls, state } = panel([], 'zh-CN');
  await ui.open.onclick();
  edit(ui.name, '每日');
  ui.type.value = 'swipe';
  await ui.add.onclick();
  edit(ui.steps.all.find(item => item.name === 'points'), '0.5, 0.4\n3, 1');
  await ui.save.onclick();
  assert.ok(!calls.some(entry => entry.method === 'saveSequence'));
  assert.match(ui.status.textContent, /轨迹/);
  await state.changed({ sequenceId: 'remote' });
  assert.equal(ui.name.value, '每日');
  assert.equal(ui.steps.children.length, 1);
});

test('sequence file transfers refresh dependencies, respect unsaved edits and never run the imported steps', async () => {
  const { ui, calls, state, data, tablet } = panel();
  const counts = { groups: 0, views: 1, links: 0, sequences: 1 };
  const scopes = [];
  tablet.exportLibrary = async scope => { scopes.push(scope); return { counts }; };
  tablet.importLibrary = async scope => {
    scopes.push(scope);
    assert.equal(ui.import.disabled, true);
    assert.equal(ui.export.disabled, true);
    data.push({ name: 'Imported', sequenceId: 'new', revision: 1, steps: [{ type: 'tap', x: .1, y: .5 }] });
    await state.changed();
    return { counts };
  };
  await ui.open.onclick();
  await ui.import.onclick();
  assert.equal(ui.name.value, 'Imported');
  assert.match(ui.status.text, /Merge complete.*Views 1.*Sequences 1/);
  await ui.export.onclick();
  assert.deepEqual(scopes, ['sequences', 'sequences']);
  assert.match(ui.status.text, /Exported to one database file/);
  tablet.importLibrary = async () => null;
  await ui.import.onclick();
  assert.equal(ui.name.value, 'Imported');
  assert.equal(ui.import.disabled, false);
  edit(ui.name, 'Draft');
  assert.equal(ui.import.disabled, true);
  assert.equal(ui.export.disabled, true);
  assert.ok(!calls.some(call => ['runSequence', 'saveSequence', 'runSteps'].includes(call.method)));
});

test('a run started by MCP is monitored and stopped by its own run ID', async () => {
  const { ui, calls, state } = panel([{ name: '<b>Test</b>', sequenceId: 'abc', revision: 1,
    steps: [{ type: 'wait', durationMs: 500 }] }]);
  state.progress = { running: true, sequenceId: 'abc', runId: 'r1', index: 0, stepCount: 1 };
  await ui.open.onclick();
  assert.equal(ui.stop.disabled, false);
  assert.equal(ui.run.disabled, true);
  assert.match(ui.list.text, /<b>Test<\/b>/);
  await ui.stop.onclick();
  assert.equal(calls.find(entry => entry.method === 'stopSequence').args.runId, 'r1');
});

test('a broken view library cannot block standalone steps or change their references', async () => {
  const { ui, data, state } = panel([{ name: 'Independent', sequenceId: 'abc', revision: 1, steps: [
    { type: 'wait', durationMs: 500 },
    { type: 'recognize_view', viewId: 'home', plugins: [] },
    { type: 'execute_step', linkId: 'link' },
  ] }]);
  state.libraryError = true;
  await ui.open.onclick();
  assert.match(ui.list.text, /Independent/);
  assert.match(ui.status.textContent, /view library/i);
  assert.equal(ui.steps.children.length, 3);
  edit(ui.steps.all.find(item => item.name === 'durationMs'), '1000');
  await ui.save.onclick();
  assert.equal(data[0].steps[0].durationMs, 1000);
  assert.equal(data[0].steps[1].viewId, 'home');
  assert.equal(data[0].steps[1].plugins.length, 0);
  assert.equal(data[0].steps[2].linkId, 'link');
});

test('the dock follows an individual check and the mirrored viewport without changing the saved data', async () => {
  const { ui, calls, screen, stage, state } = panel([{ name: 'Case 12', sequenceId: 'a', revision: 2, steps: [
    { type: 'assert_frame', checks: [
      { kind: 'text', expected: 'Home' },
      { kind: 'color', expected: '#00AA60', minRatio: 0.035, tolerance: 52,
        region: { x: 0.05, y: 0.88, width: 0.085, height: 0.042 } },
    ] },
  ] }]);
  assert.equal(ui.panel.tagName, 'aside');
  await ui.open.onclick();
  assert.equal(ui.panel.hidden, false);
  assert.equal(ui.overlay.hidden, true);
  assert.match(ui['region-info'].text, /Full frame/);
  Object.assign(screen, { hidden: false, offsetWidth: 300, offsetHeight: 600, offsetLeft: 55, offsetTop: 0 });
  state['preview-changed']();
  assert.equal(ui.overlay.hidden, false);
  assert.equal(ui.overlay.style.left, '55px');
  assert.equal(ui.outline.style.width, '100%');
  ui.next.onclick();
  assert.equal(ui.marker.text, '1 · 2');
  assert.equal(ui.outline.style.left, '5%');
  assert.equal(ui.outline.style.top, '88%');
  assert.equal(ui.swatch.style.backgroundColor, '#00AA60');
  assert.match(ui.expectation.text, /3.5%.*52/);
  await ui.open.onclick();
  assert.equal(ui.overlay.hidden, true);
  await ui.open.onclick();
  assert.equal(ui.marker.text, '1 · 2', 'return to the same assertion after switching workspaces');
  assert.equal(ui.overlay.hidden, false);
  stage.dataset.display = 'original';
  Object.assign(stage, { scrollTop: 200, scrollLeft: 200, clientWidth: 320, clientHeight: 600 });
  Object.assign(screen, { offsetWidth: 866, offsetHeight: 1920, offsetLeft: 0 });
  state.resize();
  assert.equal(ui.overlay.style.width, '866px');
  assert.equal(ui.overlay.style.left, '0px');
  assert.ok(stage.scrollTop > 1000);
  stage.scrollTop = 41;
  state.resize();
  assert.equal(stage.scrollTop, 41, 'resizing must not undo manual scrolling');
  screen.hidden = true;
  state['preview-changed']();
  assert.equal(ui.overlay.hidden, true);
  assert.match(ui['region-info'].text, /Region preview/);
  screen.hidden = false;
  state['preview-changed']();
  assert.equal(ui.overlay.hidden, false);
  ui.prev.onclick();
  assert.equal(ui.swatch.hidden, true);
  ui.clear.onclick();
  assert.equal(ui.overlay.hidden, true);
  assert.equal(ui.inspector.hidden, true);
  await ui.open.onclick();
  assert.equal(ui.panel.hidden, true);
  assert.ok(!calls.some(call => ['saveSequence', 'runSequence', 'runSteps'].includes(call.method)));
});

test('editing and removing checks never leaves a stale or invalid region on the screen', async () => {
  const { ui, screen, state } = panel();
  Object.assign(screen, { hidden: false, offsetWidth: 300, offsetHeight: 600, offsetLeft: 0, offsetTop: 0 });
  await ui.open.onclick();
  ui.type.value = 'assert_frame';
  await ui.add.onclick();
  const field = name => ui.steps.all.find(item => item.name === name);
  const button = title => ui.steps.all.find(item => item.tagName === 'button' && item.textContent === title);
  edit(field('region'), '0.1, 0.2, 0.4, 0.25');
  assert.equal(ui.outline.style.height, '25%');
  edit(field('region'), '0.1, 0.2, 0.4, 0.9');
  assert.equal(ui.overlay.hidden, true);
  assert.equal(ui['map-region'].hidden, true);
  edit(field('region'), '');
  assert.equal(ui.outline.style.width, '100%');
  edit(field('kind'), 'color');
  assert.equal(ui.overlay.hidden, true, 'a color check cannot default to the full screen');
  edit(field('region'), '0.5，0，0.5，1');
  assert.equal(ui.outline.style.left, '50%');
  button('Add check').onclick();
  assert.equal(ui.outline.style.left, '0%');
  button('Remove check').onclick();
  assert.equal(ui.marker.text, '1 · 1');
  edit(field('region'), '0.5，0，0.5，1');
  state.confirm = false;
  await ui.open.onclick();
  assert.equal(ui.panel.hidden, true);
  assert.equal(ui.overlay.hidden, true);
  state.resize();
  assert.equal(ui.overlay.hidden, true, 'an inactive step tab cannot mark the live screen');
  await ui.open.onclick();
  assert.equal(ui.panel.hidden, false);
  assert.equal(ui.overlay.hidden, false);
  assert.equal(field('region').value, '0.5，0，0.5，1');
  ui.close.onclick();
  assert.equal(ui.panel.hidden, false);
  button('Delete').onclick();
  assert.equal(ui.overlay.hidden, true);
  assert.equal(ui.inspector.hidden, true);
});

test('returning to the step tab refreshes changed sequences and view-dependent controls', async () => {
  const { ui, state, data } = panel([{ sequenceId: 'a', name: 'First', revision: 1,
    steps: [{ type: 'wait', durationMs: 30 }] }]);
  await ui.open.onclick();
  const row = ui.steps.children[0];
  await ui.open.onclick();
  state.viewsChanged();
  await ui.open.onclick();
  assert.notEqual(ui.steps.children[0], row);
  await ui.open.onclick();
  data[0] = { ...data[0], name: 'Updated', revision: 2 };
  await state.changed({ sequenceId: 'a', revision: 2 });
  await ui.open.onclick();
  assert.equal(ui.name.value, 'Updated');
});

test('search selects a saved sequence and failed results locate the original check index', async () => {
  const region = { x: 0.2, y: 0.4, width: 0.2, height: 0.05 };
  const { ui, state, screen } = panel([
    { name: 'Other', sequenceId: 'a', revision: 1, steps: [{ type: 'wait', durationMs: 100 }] },
    { name: 'C345 Report', sequenceId: 'b', revision: 2, steps: [
      { type: 'wait', durationMs: 50 },
      { type: 'assert_frame', checks: [
        { kind: 'text', expected: 'Alpha', region }, { kind: 'text', expected: 'Beta', region },
      ] },
    ] },
  ]);
  Object.assign(screen, { hidden: false, offsetWidth: 300, offsetHeight: 600, offsetLeft: 0, offsetTop: 0 });
  await ui.open.onclick();
  assert.equal(ui.inspector.hidden, true);
  ui.picker.onclick();
  edit(ui.search, 'c345');
  assert.equal(ui.list.children.length, 1);
  await ui.list.children[0].onclick();
  assert.equal(ui.catalog.hidden, true);
  assert.match(ui.expectation.text, /Alpha/);
  state.result = { status: 'failed', failedIndex: 1, steps: [
    { status: 'passed' },
    { status: 'failed', checks: [
      { index: 0, kind: 'text', status: 'passed', expected: 'Alpha', actual: 'Alpha' },
      { index: 1, kind: 'text', status: 'failed', expected: 'Beta', actual: 'Alpha' },
    ] },
  ] };
  await ui.run.onclick();
  assert.equal(ui.marker.text, '2 · 2');
  assert.match(ui.expectation.text, /Beta/);
  assert.equal(ui.outline.style.top, '40%');
  ui.locate.onclick();
  const checks = ui.steps.all.filter(item => item.className === 'sequence-check');
  assert.equal(checks[1].scrolled, true);
  checks[0].onfocusin();
  assert.match(ui.expectation.text, /Alpha/);
  ui.close.onclick();
  assert.equal(ui.overlay.hidden, true);
});

test('only Control-click selects a sequence, step or check, independently of preview, refresh or playback', async () => {
  const { ui, selection, state } = panel([{ sequenceId: 'abc', name: 'Order', revision: 3, steps: [
    { type: 'wait', durationMs: 10 },
    { type: 'assert_frame', checks: [
      { kind: 'text', expected: 'First' }, { kind: 'text', expected: 'Second' },
    ] },
  ] }]);
  await ui.open.onclick();
  assert.equal(ui.inspector.hidden, false);
  assert.equal(state.target, undefined);
  await ui.list.children[0].onclick();
  assert.equal(state.target, undefined);
  ctrlClick(ui.picker);
  assert.equal(ui.catalog.hidden, true);
  assert.equal(ui.picker['aria-pressed'], 'true');
  assert.equal(state.target.kind, 'sequence');
  assert.equal(ui.list.children[0]['aria-pressed'], 'true');
  ctrlClick(ui.list.children[0]);
  assert.equal(state.target, null);
  assert.equal(ui.list.children[0]['aria-pressed'], 'false');
  const step = ui.steps.children[1];
  const heading = step.all.find(button => button.className === 'sequence-select');
  heading.onclick();
  assert.equal(heading['aria-expanded'], 'true');
  assert.equal(state.target, null);
  ctrlClick(heading);
  assert.equal(heading['aria-expanded'], 'true');
  assert.deepEqual(state.target, { kind: 'step', sequenceId: 'abc', revision: 3, stepIndex: 1, dirty: false });
  assert.equal(step.dataset.userSelected, 'true');
  ui.next.onclick();
  assert.equal(state.target.checkIndex, undefined);
  ctrlClick(ui.locate);
  assert.equal(ui.marker.text, '2 · 2');
  assert.equal(ui.locate['aria-pressed'], 'true');
  ui.prev.onclick();
  assert.equal(ui.locate['aria-pressed'], 'false');
  ui.next.onclick();
  assert.equal(ui.locate['aria-pressed'], 'true');
  assert.equal(state.target.length, 2);
  assert.equal(state.target[1].checkIndex, 1);
  assert.match(selection['user-selection-label'].text, /Step 2.*Check 2/);
  heading.onclick();
  assert.equal(state.target.length, 2);
  ctrlClick(step.all.find(item => item.className === 'sequence-index'));
  assert.equal(heading['aria-expanded'], 'false');
  assert.equal(step.dataset.userSelected, undefined);
  assert.equal(state.target.checkIndex, 1);
  const checks = step.all.filter(item => item.className === 'sequence-check');
  assert.equal(checks[1].dataset.userSelected, 'true');
  const chosen = state.target;
  await state.changed({ sequenceId: 'elsewhere' });
  assert.equal(ui.marker.text, '2 · 2');
  state.result = { status: 'failed', failedIndex: 1, steps: [{ status: 'passed' },
    { status: 'failed', checks: [{ index: 0, kind: 'text', status: 'failed', expected: 'First' }] }] };
  await ui.run.onclick();
  assert.equal(ui.marker.text, '2 · 1');
  assert.equal(state.target, chosen);
  ui.close.onclick();
  assert.equal(state.target, chosen);
  await ui.open.onclick();
  assert.equal(ui.marker.text, '2 · 2');
  selection['user-selection-clear'].onclick();
  assert.equal(state.target, null);
  assert.equal(selection['user-selection'].hidden, true);
  assert.equal(ui.steps.children[1].dataset.userSelected, undefined);
});

test('draft positions never publish field values, and save rebinds to the new revision', async () => {
  const { ui, state, data } = panel([{ sequenceId: 'abc', name: 'Update', revision: 1, steps: [
    { type: 'assert_frame', checks: [{ kind: 'text', expected: 'Start' }] },
    { type: 'wait', durationMs: 40 },
  ] }]);
  await ui.open.onclick();
  const step = ui.steps.children[0];
  ctrlClick(step.all.find(item => item.className === 'sequence-select'));
  const check = step.all.find(item => item.className === 'sequence-check');
  check.onfocusin();
  checkTitle(check).onclick();
  assert.equal(state.target.checkIndex, undefined);
  ctrlClick(checkTitle(check));
  edit(step.all.find(field => field.name === 'expected'), 'unsaved value');
  const dirty = { kind: 'step', sequenceId: 'abc', revision: 1, dirty: true, stepIndex: 0 };
  assert.deepEqual(state.target, [dirty, { ...dirty, checkIndex: 0 }]);
  step.all.find(item => item.textContent === '↓').onclick();
  assert.deepEqual(state.target.map(item => item.stepIndex), [1, 1]);
  assert.equal(check.dataset.userSelected, 'true');
  await ui.save.onclick();
  const saved = { ...dirty, revision: 2, dirty: false, stepIndex: 1 };
  assert.deepEqual(state.target, [saved, { ...saved, checkIndex: 0 }]);
  data[0].revision++;
  await state.changed({ sequenceId: 'abc', revision: 3 });
  assert.equal(state.target, null);
});

test('swapping steps and deleting a check or step only changes references to the same editor nodes', async () => {
  const { ui, state, references } = panel([{ sequenceId: 'abc', name: 'Swap', revision: 1, steps: [
    { type: 'wait', durationMs: 5 },
    { type: 'assert_frame', checks: [
      { kind: 'text', expected: 'Start' }, { kind: 'text', expected: 'End' },
    ] },
  ] }]);
  const region = { kind: 'region', number: 3 };
  references.select(region, '#3');
  await ui.open.onclick();
  const [wait, step] = ui.steps.children;
  for (const row of [wait, step]) ctrlClick(row.all.find(item => item.className === 'sequence-select'));
  const [start, end] = step.all.filter(item => item.className === 'sequence-check');
  const click = item => ctrlClick(checkTitle(item));
  click(start);
  click(end);
  click(start);
  assert.equal(start.dataset.userSelected, undefined);
  assert.equal(end.dataset.userSelected, 'true');
  click(start);
  assert.equal(state.target.length, 5);
  wait.all.find(item => item.textContent === '↓').onclick();
  assert.deepEqual(state.target.slice(1).map(item => item.stepIndex), [1, 0, 0, 0]);
  start.all.find(item => item.textContent === 'Remove check').onclick();
  assert.equal(state.target.length, 4);
  assert.equal(state.target.at(-1).checkIndex, 0);
  assert.equal(end.dataset.userSelected, 'true');
  step.all.find(item => item.textContent === 'Delete').onclick();
  assert.deepEqual(state.target, [region, { kind: 'step', sequenceId: 'abc', revision: 1, dirty: true, stepIndex: 0 }]);
  ui.close.onclick();
  assert.deepEqual(state.target, region);
});

test('mixed references survive switching sequences, removing a single chip and unrelated library changes', async () => {
  const { ui, state, data, references } = panel(['a', 'b'].map(sequenceId => ({
    sequenceId, name: sequenceId, revision: 1, steps: [{ type: 'wait', durationMs: 5 }],
  })));
  const view = { kind: 'view', viewId: 'home' };
  references.select(view, 'Home');
  await ui.open.onclick();
  const chooseStep = () => ctrlClick(ui.steps.children[0].all.find(item => item.className === 'sequence-select'));
  chooseStep();
  ctrlClick(ui.list.children[1]);
  assert.equal(ui.name.value, 'a');
  await ui.list.children[1].onclick();
  chooseStep();
  assert.deepEqual(state.target.map(target => target.sequenceId), [undefined, 'a', 'b', 'b']);
  references.remove(state.target[3]);
  assert.equal(ui.steps.children[0].dataset.userSelected, undefined);
  assert.equal(ui.list.children[1].dataset.userSelected, 'true');
  chooseStep();
  data[0].revision++;
  await state.changed({ sequenceId: 'a', revision: 2 });
  assert.deepEqual(state.target.map(target => target.sequenceId), [undefined, 'b', 'b']);
  ui.close.onclick();
  await state.changed({ sequenceId: 'b', removed: true });
  assert.deepEqual(state.target, view);
});

test('Control-click on a different sequence preserves the current draft and leaves the catalog open', async () => {
  const { ui, state, calls } = panel(['a', 'b'].map(sequenceId => ({
    sequenceId, name: sequenceId, revision: 5, steps: [{ type: 'wait', durationMs: 30 }],
  })));
  await ui.open.onclick();
  edit(ui.name, 'unsaved');
  state.confirm = false;
  ui.picker.onclick();
  const other = ui.list.children[1];
  const before = calls.length;
  ctrlClick(other);
  assert.deepEqual(state.target, { kind: 'sequence', sequenceId: 'b', revision: 5, dirty: false });
  assert.equal(ui.catalog.hidden, false);
  assert.equal(ui.name.value, 'unsaved');
  assert.equal(calls.length, before);
  ctrlClick(ui.list.children[0]);
  assert.deepEqual(state.target.at(-1), { kind: 'sequence', sequenceId: 'a', revision: 5, dirty: true });
  ctrlClick(other);
  assert.equal(state.target.sequenceId, 'a');
  assert.equal(ui.name.value, 'unsaved');
});

test('a batch removal preserves an edited sequence as a new draft and drops deleted saved references', async () => {
  const { ui, state, data } = panel(['a', 'b'].map(sequenceId => ({
    sequenceId, name: sequenceId, revision: 5, steps: [{ type: 'wait', durationMs: 30 }],
  })));
  await ui.open.onclick();
  edit(ui.name, 'draft');
  assert.equal(ui.manage.disabled, true);
  ctrlClick(ui.picker);
  ctrlClick(ui.list.children[1]);
  data.length = 0;
  await state.changed({ removedSequenceIds: ['a', 'b'] });
  assert.deepEqual(state.target, { kind: 'sequence', dirty: true });
  assert.equal(ui.name.value, 'draft');
  assert.equal(ui.remove.disabled, true);
  await ui.save.onclick();
  assert.equal(data[0].name, 'draft');
  assert.equal(data[0].revision, 1);
});
