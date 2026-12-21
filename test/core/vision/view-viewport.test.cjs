'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectViewport } = require('../../../desktop/core/vision/view-pixels.cjs');

function picture(left, right, { portrait = false, rows = 120 } = {}) {
  const width = portrait ? 120 : 180;
  const height = portrait ? 180 : 120;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < 120; y++) {
    for (let x = 0; x < 180; x++) {
      const offset = portrait ? x * width + y : y * width + x;
      const value = y < rows && x >= left && x < right ? 230 : 40 + (x + y) % 30;
      data.set([value, value, value, 255], offset * 4);
    }
  }
  return { width, height, data };
}

test('detects a centered portrait app over a textured background despite partial occlusion', () => {
  assert.deepEqual(detectViewport(picture(60, 120, { rows: 108 })), {
    x: 1 / 3, y: 0, width: 1 / 3, height: 1,
  });
});

test('detects a letterboxed landscape app on a portrait device', () => {
  assert.deepEqual(detectViewport(picture(60, 120, { portrait: true })), {
    x: 0, y: 1 / 3, width: 1, height: 1 / 3,
  });
});

test('ignores full-screen content, off-center panes and partial-height panels', () => {
  assert.equal(detectViewport(picture(0, 180)), undefined);
  assert.equal(detectViewport(picture(30, 90)), undefined);
  assert.equal(detectViewport(picture(60, 120, { rows: 75 })), undefined);
});
