const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mirrorBounds } = require('../../desktop/electron/window-fit.cjs');

test('chooses a wider window for landscape and a narrower one for portrait', () => {
  const screen = { x: 0, y: 25, width: 1440, height: 875 };
  const previous = { x: 30, y: 40, width: 1100, height: 810 };
  const landscape = mirrorBounds(previous, screen, 1920, 1280);
  const portrait = mirrorBounds(previous, screen, 1280, 1920);
  assert.ok(landscape.width > portrait.width);
  assert.ok(landscape.width > landscape.height);
  assert.ok(portrait.height > portrait.width);
});

test('clamps the window to the current display work area including negative screen origins', () => {
  const screen = { x: -800, y: -100, width: 800, height: 610 };
  const previous = { x: -920, y: -300, width: 920, height: 600 };
  const result = mirrorBounds(previous, screen, 2880, 1920);
  assert.ok(result.x >= screen.x && result.y >= screen.y);
  assert.ok(result.x + result.width <= screen.x + screen.width);
  assert.ok(result.y + result.height <= screen.y + screen.height);
});
