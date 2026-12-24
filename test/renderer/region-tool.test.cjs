'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');

const source = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');

function node(tag) {
  return {
    style: {}, dataset: {}, children: [], offsetWidth: 40, offsetHeight: 22,
    append(...nodes) { for (const child of nodes) { child.parent = this; this.children.push(child); } },
    remove() { this.parent.children = this.parent.children.filter(item => item !== this); },
    replaceChildren() { this.children = []; },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, listener) { this[type] = listener; },
    closest(selector) { return selector === tag || selector === '.' + this.className ? this : null; },
    setPointerCapture(id) { this.pointer = id; },
    hasPointerCapture(id) { return this.pointer === id; },
    releasePointerCapture() { this.pointer = null; },
  };
}

function preview() {
  const elements = {};
  const get = id => elements[id] ??= node(id);
  const window = node();
  const session = { id: 1, firstFrame: true };
  const stage = node();
  const canvas = { ...node('canvas'), width: 800, height: 1200, clientWidth: 400, clientHeight: 600, offsetLeft: 10, offsetTop: 0,
    offsetWidth: 400, offsetHeight: 600, blur() {} };
  const store = runInNewContext(source('user-selection.js') + '\n' + source('region-tool.js') + '\nuserSelection;', {
    window, session, stage, canvas, t: translator('zh-CN'),
    tablet: { async setUserSelection() {} },
    document: { createElement: node, getElementById: get },
    ResizeObserver: class { observe() {} },
    releaseTouch() {}, updateKeyboardFocus() {},
    isReferenceClick: event => event.ctrlKey,
    point: ({ x, y }) => ({ x, y }),
    pointerDistance: (a, b) => Math.hypot((b.x - a.x) * canvas.clientWidth, (b.y - a.y) * canvas.clientHeight),
  });
  const layer = get('region-layer');
  function pointer(type, x, y, target = layer, ctrlKey = false) {
    layer[type]({ target, x, y, ctrlKey, button: 0, buttons: 1, pointerId: 9, preventDefault() {} });
  }
  function draw() {
    pointer('pointerdown', 0.75, 0.5);
    pointer('pointermove', 0.25, 0.125);
    pointer('pointerup', 0.25, 0.125);
  }
  return { store, window, canvas, session, stage, tool: get('region-tool'), layer, pointer, draw };
}

test('reverse drags create numbered full-frame references, with independent toggle and delete', () => {
  const { store, layer, tool, draw, pointer } = preview();
  draw();
  assert.equal(store.current(), null);
  tool.onclick();
  draw();
  const first = store.current();
  assert.deepEqual(structuredClone(first), { kind: 'region', number: 1, frameWidth: 800, frameHeight: 1200,
    region: { x: 0.25, y: 0.125, width: 0.5, height: 0.375 } });
  draw();
  const [one, two] = layer.children;
  assert.notDeepEqual(one.children[0].style, two.children[0].style);
  const [number, remove] = one.children[0].children;
  number.onclick({ ctrlKey: false });
  assert.equal(one.dataset.selected, 'true');
  number.onclick({ ctrlKey: true });
  assert.equal(one.dataset.selected, 'false');
  assert.equal(store.current().number, 2);
  pointer('pointerdown', 0.4, 0.3, one);
  pointer('pointerup', 0.4, 0.3);
  assert.equal(store.has(first), false);
  pointer('pointerdown', 0.4, 0.3, one, true);
  pointer('pointerup', 0.4, 0.3);
  assert.equal(store.current(), first);
  remove.onclick();
  assert.equal(store.has(first), false);
  assert.equal(layer.children.length, 1);
  draw();
  assert.equal(store.current().number, 3);
});

test('Control marks one region even when released mid-drag and leaves the toolbar mode off', () => {
  const { store, layer, tool, pointer, draw } = preview();
  pointer('pointerdown', 0.1, 0.2, layer, true);
  pointer('pointermove', 0.2, 0.3);
  assert.equal(layer.dataset.drawing, 'true');
  pointer('pointerup', 0.6, 0.8);
  assert.equal(store.items().length, 1);
  assert.equal(store.current().region.width, 0.5);
  assert.equal(tool['aria-pressed'], 'false');
  assert.equal(layer.dataset.drawing, undefined);
  draw();
  assert.equal(store.items().length, 1);
});

test('tiny drags and interrupted gestures leave no draft or new reference, Escape restores device mode', () => {
  const { store, layer, stage, window, canvas, tool, pointer } = preview();
  tool.onclick();
  assert.equal(canvas.tabIndex, -1);
  pointer('pointerdown', 0, 0);
  pointer('pointerup', 0.005, 0.5);
  for (const cancel of [() => pointer('pointercancel'), () => window.blur(), () => window.keydown({ key: 'Escape' })]) {
    pointer('pointerdown', 0, 0);
    pointer('pointermove', 0.5, 0.5);
    assert.equal(layer.children.length, 1);
    cancel();
    pointer('pointerup', 0.5, 0.5);
    assert.equal(layer.pointer, null);
    assert.equal(layer.children.length, 0);
  }
  assert.equal(stage.dataset.marking, undefined);
  assert.equal(canvas.tabIndex, 0);
  assert.equal(store.current(), null);
});

test('layout changes preserve marks, source changes clear only region references', () => {
  const { store, layer, tool, session, canvas, window, draw } = preview();
  const view = { kind: 'view', viewId: 'home' };
  store.select(view, '首页');
  tool.onclick();
  draw();
  canvas.offsetWidth = 350;
  window['preview-changed']();
  assert.equal(layer.style.width, '350px');
  assert.equal(store.items().length, 2);
  [canvas.width, canvas.height] = [canvas.height, canvas.width];
  window['preview-changed']();
  assert.equal(tool['aria-pressed'], 'false');
  assert.equal(layer.children.length, 0);
  assert.equal(store.current(), view);
  tool.onclick();
  draw();
  session.previewPaused = true;
  window['preview-changed']();
  assert.equal(tool.disabled, true);
  assert.equal(layer.hidden, true);
  assert.deepEqual(structuredClone(store.items()), [view]);
});
