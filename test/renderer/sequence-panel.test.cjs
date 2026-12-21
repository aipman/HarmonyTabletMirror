'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');

function node(tagName) {
  return {
    tagName, dataset: {}, children: [], value: '', textContent: '',
    setAttribute(key, value) { this[key] = value; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    showModal() { this.open = true; }, close() { this.open = false; },
    addEventListener(type, handler) { this['on' + type] = handler; },
    scrollIntoView() {}, focus() {}, checkValidity() { return true; },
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
  const document = { createElement: node, getElementById: id => ui[id.slice(9)] };
  const state = { confirm: true, result: { status: 'passed', steps: [] } };
  const tablet = {
    sequenceChanged(callback) { state.changed = callback; },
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
  const window = { confirm: () => state.confirm };
  runInNewContext(read('sequence-panel.js'), {
    tablet, window, document, t: translator(locale), message: error => error.message,
    setTimeout(fn) { state.poll = fn; return 1; }, clearTimeout() {},
  });
  return { ui, calls, state, data };
}

function edit(field, value) {
  field.value = value;
  return field.oninput();
}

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
