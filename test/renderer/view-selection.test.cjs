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
    async click(ctrlKey = false) {
      const event = { ctrlKey, preventDefault() {}, stopImmediatePropagation() { this.stopped = true; } };
      this.capture?.(event);
      if (!event.stopped) await this.onclick(event);
    },
    focus() {}, showModal() { this.open = true; }, closest() {}, getContext() {}, scrollTo() {}, scrollIntoView() {},
  };
}

async function panel() {
  const ui = Object.fromEntries([...read('index.html').matchAll(/<(\w+)[^>]* id="([\w-]+)"/g)]
    .map(([, tag, id]) => [id, node(tag)]));
  ui['view-search-mode'].append(node('option'));
  Object.assign(ui.screen, { offsetWidth: 500, offsetHeight: 800, offsetLeft: 60, offsetTop: 12 });
  Object.assign(ui.stage, { clientWidth: 700, clientHeight: 850 });
  const document = { createElement: node, createDocumentFragment: () => node('fragment'),
    activeElement: node('body'), getElementById: id => ui[id] };
  const views = ['home', 'settings'].map((id, index) => ({
    viewId: id, appId: 'app' + index, name: id, groupId: null, targets: [],
    features: ['one', 'two'].map(featureId => ({ featureId, kind: 'text', role: 'required',
      params: { threshold: 0.8, expectedText: 'hello' }, region: { x: 0.2, y: 0.1, width: 0.3, height: 0.2 } })),
  }));
  const state = { reads: [], links: [], inspections: [] };
  const tablet = {
    mcpSession() {}, viewLibraryChanged(fn) { state.refresh = fn; }, viewRecognized(fn) { state.recognized = fn; },
    async setUserSelection(target) { state.target = structuredClone(target); },
    async viewCall(method, { viewId, featureId, referenceOnly }) {
      if (method === 'inspectViewFeature') {
        state.inspections.push({ featureId, referenceOnly });
        if (state.inspect) return state.inspect(featureId);
        return { status: referenceOnly ? 'reference' : 'miss', threshold: 0.8, score: 0.6,
          bounds: { x: 0.3, y: 0.2, width: 0.2, height: 0.15 },
          searchedRegion: { x: 0, y: 0, width: 1, height: 1 },
          inspection: { legend: 'text', region: views[0].features[0].region, recognizedText: 'hello' } };
      }
      if (method === 'listViewLibrary') return { apps: views.map(({ appId, features, ...view }) =>
        ({ appId, groups: [], views: [view] })) };
      if (method === 'listFeatureAlgorithms') return { algorithms: [{ kind: 'text', defaults: {} }] };
      assert.equal(method, 'getViewDetails');
      state.reads.push(viewId);
      return { view: structuredClone(views.find(view => view.viewId === viewId)), links: state.links };
    },
  };
  const scripts = ['user-selection.js', 'view-browser.js', 'preview-geometry.js', 'feature-inspector.js', 'view-panel.js'].map(read);
  const observer = class { observe() {} };
  const references = runInNewContext([...scripts, 'userSelection'].join('\n'), {
    hmtI18n, locale: 'en', t: hmtI18n.translator('en'), document, window: node(), tablet,
    isReferenceClick: event => !!event.ctrlKey,
    Option: class { constructor(text, value) { this.value = value; } },
    matchMedia: () => ({ matches: true }), ResizeObserver: observer, MutationObserver: observer,
    requestAnimationFrame() {}, createViewSamplePanel() {}, previewPaused: { hidden: true }, viewFeatureLabel: kind => kind,
  });
  await settled();
  function entries(key) {
    assert.notEqual(ui['view-sidebar-status'].dataset.error, 'true', ui['view-sidebar-status'].textContent);
    return [...ui['view-columns'].children.map(column => column.lastElementChild),
      ui['view-condition-list'], ui['view-content-list']].flatMap(list => list.children)
      .filter(item => item.dataset.item === key);
  }
  return { ui, state, views, entries, item: key => entries(key)[0], references };
}

test('view and feature choices toggle independently across apps and recognition redraws', async () => {
  const { ui, state, entries, item, references } = await panel();
  await item('home').click(true);
  assert.deepEqual(state.reads, []);
  await item('home').click();
  await item('one').click(true);
  assert.equal(ui['view-selection'].dataset.userSelected, 'true');
  assert.equal(ui['view-feature'].dataset.userSelected, 'true');
  await item('app1').click();
  await item('settings').click(true);
  assert.equal(state.target.length, 3);
  state.recognized({ matches: [{ viewId: 'settings', similarity: 0.97 }] });
  assert.deepEqual(entries('settings').map(button => button['aria-pressed']), ['true', 'true']);
  await item('settings').click(true);
  assert.ok(entries('settings').every(button => !button.dataset.userSelected));
  await item('app0').click();
  assert.equal(item('home').dataset.userSelected, 'true');
  await item('home').click();
  await item('home').click(true);
  assert.deepEqual(state.target, { kind: 'view', viewId: 'home', featureId: 'one' });
  assert.equal(item('one').dataset.userSelected, 'true');
  references.remove(state.target);
  assert.equal(item('one')['aria-pressed'], 'false');
  assert.equal(ui['view-feature'].dataset.userSelected, undefined);
});

test('browsing and editing leave chat untouched, control-click toggles a reference without editing', async () => {
  const { state, item, ui, references } = await panel();
  assert.equal(ui['view-details-empty'].hidden, false);
  assert.equal(item('home').dataset.referenceTarget, 'true');
  await item('home').click();
  assert.equal(ui['view-details-empty'].hidden, true);
  assert.equal(ui['view-details-body'].dataset.viewId, 'home');
  assert.equal(ui['view-columns'].children.length, 2, 'a leaf needs no empty extra column');
  await item('one').click(true);
  assert.deepEqual(state.target, { kind: 'view', viewId: 'home', featureId: 'one' });
  assert.ok(!ui['view-panel'].open);
  assert.deepEqual(state.inspections, []);
  await item('two').click();
  assert.ok(!ui['view-panel'].open);
  assert.deepEqual(state.inspections, [{ featureId: 'two', referenceOnly: false }]);
  assert.equal(ui['feature-overlay'].hidden, false);
  assert.equal(ui['feature-overlay'].style.top, '12px');
  assert.equal(ui['feature-overlay'].style.width, '500px');
  assert.equal(ui['feature-region'].style.left, '20%');
  assert.equal(ui['feature-search'].style.width, '100%');
  assert.equal(ui['feature-bounds'].style.left, '30%');
  assert.equal(ui['feature-overlay'].dataset.status, 'miss');
  const region = ui['feature-key'].children.find(item => item.dataset.box === 'region');
  await region.click();
  assert.equal(ui['feature-bounds'].hidden, true);
  assert.equal(ui['feature-region'].hidden, false);
  assert.equal(ui['feature-search'].hidden, true);
  await region.click();
  assert.equal(ui['feature-bounds'].hidden, false);
  assert.equal(ui['feature-search'].hidden, false);
  assert.match(ui['feature-result'].textContent, /60%.*80%/);
  assert.match(ui['feature-legend'].textContent, /hello/);
  await ui['feature-edit'].click();
  assert.ok(ui['view-panel'].open);
  assert.equal(ui['view-feature'].value, 'two');
  ui['view-feature'].onchange();
  assert.equal(references.items().length, 1);
  await ui['view-feature'].click(true);
  assert.equal(state.target[1].featureId, 'two');
  await ui['view-selection'].click(true);
  assert.deepEqual(state.target[2], { kind: 'view', viewId: 'home' });
  await ui['view-details-heading'].children[0].click(true);
  assert.equal(state.target.length, 2);
});

test('the inspector coalesces rapid clicks and ignores a late response after switching views', async () => {
  const { ui, item, state } = await panel();
  await item('home').click();
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  state.inspect = id => id === 'one' ? first.promise : last.promise;
  const pending = item('one').click();
  await item('two').click();
  await item('two').click();
  assert.equal(ui['feature-region'].style.left, '20%');
  assert.deepEqual(state.inspections.map(x => x.featureId), ['one']);
  first.resolve({ status: 'matched', inspection: { region: { x: 0.9 } } });
  await settled();
  assert.deepEqual(state.inspections.map(x => x.featureId), ['one', 'two']);
  assert.equal(ui['feature-region'].style.left, '20%');
  await item('app1').click();
  last.resolve({ status: 'matched', inspection: {} });
  await pending;
  assert.equal(ui['feature-inspector'].hidden, true);
  assert.equal(ui['feature-overlay'].hidden, true);
});

test('a bound link previews the source target offline and keeps navigation explicit', async () => {
  const { ui, views, state, item, entries } = await panel();
  ui.screen.hidden = true;
  views[0].features[0].targetId = 'save';
  state.links = [{ fromViewId: 'home', toViewId: 'settings', targetId: 'save', action: 'tap' }];
  await item('home').click();
  await entries('settings').at(-1).click();
  assert.deepEqual(state.inspections, [{ featureId: 'one', referenceOnly: true }]);
  assert.equal(ui['feature-overlay'].hidden, true);
  assert.equal(ui['feature-follow'].hidden, false);
  assert.deepEqual(state.reads, ['home']);
  await ui['feature-follow'].click();
  assert.deepEqual(state.reads, ['home', 'settings']);
  assert.equal(ui['feature-inspector'].hidden, true);
});

test('tree groups destinations while details separate recognition groups from buttons and actions', async () => {
  const { state, item, entries, views, ui } = await panel();
  const view = views[0];
  view.targets.push({ targetId: 'save', states: ['enabled'] });
  view.features[1].variantOf = 'one';
  view.features.push({ ...view.features[0], featureId: 'button', targetId: 'save', state: 'enabled' });
  view.features.push({ ...view.features[0], featureId: 'draft', role: 'draft' });
  state.links = ['tap', 'confirm'].map(action => ({ fromViewId: 'home', toViewId: 'settings', action }));
  await item('home').click();
  const columns = ui['view-columns'].children;
  assert.equal(columns.length, 3);
  const links = columns[2].lastElementChild.children.filter(node => node.dataset.item);
  assert.equal(links.length, 1);
  assert.equal(links[0].dataset.linkedView, 'settings');
  assert.equal(entries('settings').length, 3);
  assert.deepEqual(ui['view-condition-list'].children.map(n => n.dataset.item).filter(Boolean), ['one', 'two', 'draft']);
  assert.equal(ui['view-condition-count'].textContent, 1);
  assert.equal(item('draft').dataset.role, 'draft');
  assert.equal(item('two').dataset.variantOf, 'one');
  assert.equal(ui['view-content-count'].textContent, 3);
  assert.equal(item('button').dataset.targetId, 'save');
  await item('button').click(true);
  assert.deepEqual(state.target, { kind: 'view', viewId: 'home', featureId: 'button' });
  await links[0].click(true);
  assert.equal(state.target[1].viewId, 'settings');
  assert.ok(entries('settings').every(button => button.dataset.userSelected));
  assert.deepEqual(state.reads, ['home']);
  await links[0].click();
  assert.deepEqual(state.reads, ['home', 'settings']);
  assert.equal(ui['view-details-body'].dataset.viewId, 'settings');
  assert.equal(state.target.length, 2);
});

test('refresh updates labels and drops only missing view and feature references, even off screen', async () => {
  const { state, item, references, views, ui } = await panel();
  const step = { kind: 'step', sequenceId: 'test', stepIndex: 1, revision: 1 };
  references.select(step, 'Step');
  await item('home').click();
  await item('home').click(true);
  await item('one').click(true);
  await item('two').click(true);
  await item('app1').click();
  await item('settings').click(true);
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
