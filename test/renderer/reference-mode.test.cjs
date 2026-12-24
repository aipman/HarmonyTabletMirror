'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

function desktop() {
  const attributes = new Set();
  const listeners = {};
  const clicks = [];
  const pick = runInNewContext(readFileSync(require.resolve('../../desktop/renderer/reference-mode.js'), 'utf8') +
    '\nisReferenceClick;', {
    document: { documentElement: {
      toggleAttribute: (name, on) => on ? attributes.add(name) : attributes.delete(name),
      hasAttribute: name => attributes.has(name),
    } },
    window: { addEventListener(type, handler) { listeners[type] = handler; } },
    MouseEvent: class { constructor(type, init) { Object.assign(this, { type, button: 0 }, init); } },
  });
  const item = {
    closest: selector => selector === '[data-reference-target]' ? item : null,
    dispatchEvent(event) { clicks.push(event); },
  };
  function fire(type, init) {
    const event = { button: 0, target: item, pointerId: 1, preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this.stopped = true; }, ...init };
    listeners[type](event);
    return event;
  }
  return { attributes, clicks, pick, fire };
}

test('Control preserves the composer caret and selects exactly once with either native click sequence', () => {
  for (const menu of [true, false]) {
    const { attributes, clicks, pick, fire } = desktop();
    fire('keydown', { key: 'Control' });
    assert.ok(attributes.has('data-reference-mode'));
    assert.ok(fire('pointerdown', { ctrlKey: true }).prevented);
    if (menu) assert.ok(fire('contextmenu', { ctrlKey: true }).prevented);
    fire('keyup', { key: 'Control' });
    assert.equal(attributes.size, 0);
    fire('pointerup');
    assert.equal(clicks.length, 1);
    assert.ok(pick(clicks[0]));
    if (!menu) assert.ok(fire('click', { isTrusted: true, detail: 1 }).stopped);
    assert.ok(!fire('pointerdown').prevented);
    assert.ok(!fire('click', { isTrusted: true, detail: 1 }).stopped);
  }
});

test('ordinary clicks, unrelated menus, secondary buttons and aborted reference gestures are left alone', () => {
  const { attributes, clicks, fire } = desktop();
  assert.ok(!fire('pointerdown', { metaKey: true }).prevented);
  assert.ok(!fire('contextmenu', { target: {}, ctrlKey: true }).prevented);
  assert.ok(!fire('pointerdown', { ctrlKey: true, button: 2 }).prevented);
  assert.ok(!fire('contextmenu', { ctrlKey: true, button: 2 }).prevented);
  for (const cancel of ['pointercancel', 'blur']) {
    fire('keydown', { key: 'Control' });
    fire('pointerdown');
    fire(cancel);
    fire('pointerup');
  }
  assert.equal(clicks.length, 0);
  assert.equal(attributes.size, 0);
});
