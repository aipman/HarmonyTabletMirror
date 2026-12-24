'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const hmtI18n = require('../../desktop/shared/i18n.js');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');
const settled = () => new Promise(resolve => setImmediate(resolve));

function node(tagName) {
  return {
    tagName, value: '', style: {}, dataset: {}, children: [], classList: { add() {} },
    get childElementCount() { return this.children.length; },
    get lastElementChild() { return this.children.at(-1); },
    get options() { return this.children; },
    append(...items) {
      for (const item of items) {
        item.parentElement = this;
        item.previousElementSibling = this.lastElementChild;
        this.children.push(item);
      }
    },
    replaceChildren(...items) {
      this.children = [];
      this.append(...(items[0]?.tagName === 'fragment' ? items[0].children : items));
    },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, fn, options) { this[options?.capture ? 'capture' : 'on' + type] = fn; },
    async click() { this.capture?.(); await this.onclick(); },
    focus() {}, showModal() {}, closest() {}, getContext() {}, scrollTo() {},
  };
}

async function panel() {
  const ui = Object.fromEntries([...read('index.html').matchAll(/<(\w+)[^>]* id="([\w-]+)"/g)]
    .map(([, tag, id]) => [id, node(tag)]));
  ui['view-search-mode'].append(node('option'));
  const document = { createElement: node, createDocumentFragment: () => node('fragment'),
    activeElement: node('body'), getElementById: id => ui[id] };
  const views = ['home', 'settings'].map((id, index) => ({
    viewId: id, appId: 'app' + index, name: id, groupId: null, targets: [],
    features: ['one', 'two'].map(featureId => ({ featureId, kind: 'text', role: 'required', params: { threshold: 0.8 } })),
  }));
  const state = { reads: [] };
  const tablet = {
    mcpSession() {}, viewLibraryChanged(fn) { state.refresh = fn; }, viewRecognized(fn) { state.recognized = fn; },
    async setUserSelection(target) { state.target = structuredClone(target); },
    async viewCall(method, { viewId }) {
      if (method === 'listViewLibrary') return { apps: views.map(({ appId, features, ...view }) =>
        ({ appId, groups: [], views: [view] })) };
      if (method === 'listFeatureAlgorithms') return { algorithms: [{ kind: 'text', defaults: {} }] };
      assert.equal(method, 'getViewDetails');
      state.reads.push(viewId);
      return { view: structuredClone(views.find(view => view.viewId === viewId)), links: [] };
    },
  };
  const scripts = ['user-selection.js', 'view-browser.js', 'view-panel.js'].map(read);
  const observer = class { observe() {} };
  const references = runInNewContext([...scripts, 'userSelection'].join('\n'), {
    hmtI18n, locale: 'en', t: hmtI18n.translator('en'), document, window: node(), tablet,
    Option: class { constructor(text, value) { this.value = value; } },
    matchMedia: () => ({ matches: true }), ResizeObserver: observer, MutationObserver: observer,
    requestAnimationFrame() {}, createViewSamplePanel() {}, previewPaused: { hidden: true }, viewFeatureLabel: kind => kind,
  });
  await settled();
  function entries(key) {
    assert.notEqual(ui['view-sidebar-status'].dataset.error, 'true', ui['view-sidebar-status'].textContent);
    return ui['view-columns'].children.flatMap(column => column.lastElementChild.children)
      .filter(item => item.dataset.item === key);
  }
  return { ui, state, views, entries, item: key => entries(key)[0], references };
}

test('view and feature choices toggle independently across apps and recognition redraws', async () => {
  const { ui, state, entries, item, references } = await panel();
  await item('home').click();
  await item('one').click();
  assert.equal(ui['view-selection'].dataset.userSelected, 'true');
  assert.equal(ui['view-feature'].dataset.userSelected, 'true');
  await item('app1').click();
  await item('settings').click();
  assert.equal(state.target.length, 3);
  state.recognized({ matches: [{ viewId: 'settings', similarity: 0.97 }] });
  assert.deepEqual(entries('settings').map(button => button['aria-pressed']), ['true', 'true']);
  await item('settings').click();
  assert.ok(entries('settings').every(button => !button.dataset.userSelected));
  await item('app0').click();
  assert.equal(item('home').dataset.userSelected, 'true');
  await item('home').click();
  assert.deepEqual(state.target, { kind: 'view', viewId: 'home', featureId: 'one' });
  assert.equal(item('one').dataset.userSelected, 'true');
  references.remove(state.target);
  assert.equal(item('one')['aria-pressed'], 'false');
  assert.equal(ui['view-feature'].dataset.userSelected, undefined);
});

test('refresh updates labels and drops only missing view and feature references, even off screen', async () => {
  const { state, item, references, views, ui } = await panel();
  const step = { kind: 'step', sequenceId: 'test', stepIndex: 1, revision: 1 };
  references.select(step, 'Step');
  await item('home').click();
  await item('one').click();
  await item('two').click();
  await item('app1').click();
  await item('settings').click();
  views.pop();
  views[0].name = 'Renamed';
  views[0].features.shift();
  state.reads = [];
  state.refresh();
  await settled();
  assert.deepEqual(state.reads, ['home']);
  assert.deepEqual(state.target, [step, { kind: 'view', viewId: 'home' },
    { kind: 'view', viewId: 'home', featureId: 'two' }]);
  assert.match(ui['user-selection-label'].textContent, /Renamed.*#1/);
});
