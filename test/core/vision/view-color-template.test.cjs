'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extract, match } = require('../../../desktop/core/vision/view-matching.cjs');

const region = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
const template = { kind: 'template', region };
const colored = { ...template, params: { colorWeight: 0.5 } };

function button(active, scale = 1) {
  const width = 80 * scale;
  const height = 60 * scale;
  const data = new Uint8Array(width * height * 4).fill(255);
  // Just 16 of the 1200 button pixels change color, with identical luminance.
  const ink = active ? [0, 180, 0] : [105, 105, 105];
  for (let y = 27 * scale; y < 31 * scale; y++) {
    for (let x = 36 * scale; x < 40 * scale; x++) {
      data.set(ink, (y * width + x) * 4);
    }
  }
  return { width, height, data, mime: 'image/rgba' };
}

test('new default and legacy templates keep the grayscale signature and score', async () => {
  const saved = extract(button(true), [], template);
  assert.equal(saved.params.colorWeight, 0);
  assert.ok(saved.signature.points.every(point => point.length === 3));
  assert.equal((await match(button(false), saved)).score, 1);
  delete saved.params.colorWeight;
  assert.equal((await match(button(false), saved)).status, 'matched');
});

test('weighted template separates a small green icon from gray on white at two resolutions', async () => {
  for (const active of [true, false]) {
    const saved = JSON.parse(JSON.stringify(extract(button(active), [], colored)));
    for (const scale of [1, 2]) {
      const hit = await match(button(active, scale), saved);
      assert.equal(hit.status, 'matched');
      assert.equal(hit.score, 1);
      assert.deepEqual(hit.bounds, region);
      const miss = await match(button(!active, scale), saved);
      assert.equal(miss.status, 'miss');
      assert.ok(miss.score < saved.params.threshold);
    }
  }
});

test('color templates exclude unstable chroma and reject grayscale-only samples', () => {
  assert.throws(() => extract(button(true), [button(false)], colored), { code: 'WEAK_FEATURE' });
  assert.throws(() => extract(button(true), [{ ...button(true), grayscale: true }], colored),
    { code: 'INVALID_FRAME' });
});

test('full search chooses the green icon when two identical shapes are side by side', async () => {
  const frame = button(false);
  const active = button(true);
  for (let y = 0; y < frame.height; y++) {
    const row = y * frame.width * 4;
    frame.data.copyWithin(row, row + 20 * 4, row + 60 * 4);
    frame.data.set(active.data.subarray(row + 20 * 4, row + 60 * 4), row + 40 * 4);
  }
  const options = { searchMode: 'full' };
  assert.equal((await match(frame, extract(active, [], template), options)).status, 'ambiguous');
  const hit = await match(frame, extract(active, [], colored), options);
  assert.equal(hit.status, 'matched');
  // The template is sampled every other pixel, so adjacent offsets can tie.
  assert.ok(Math.abs(hit.bounds.x * frame.width - 40) <= 1);
  assert.ok(Math.abs(hit.bounds.y * frame.height - 15) <= 1);
});

test('full search scales the chroma grid with the template', async () => {
  const saved = extract(button(true), [], { ...colored, params: { colorWeight: 0.5, scaleFactors: [2] } });
  for (const active of [true, false]) {
    const frame = button(false);
    const enlarged = button(active, 2);
    for (let y = 0; y < frame.height; y++) {
      const row = ((30 + y) * enlarged.width + 40) * 4;
      frame.data.set(enlarged.data.subarray(row, row + frame.width * 4), y * frame.width * 4);
    }
    const hit = await match(frame, saved, { searchMode: 'full' });
    assert.equal(hit.status, active ? 'matched' : 'miss');
    assert.equal(hit.score, active ? 1 : 0.5);
  }
});
