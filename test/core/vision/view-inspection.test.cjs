'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { extract, inspect, match } = require('../../../desktop/core/vision/view-matching.cjs');

const region = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
const green = [0, 180, 0];
const gray = [105, 105, 105];

function button(ink = green, scale = 1) {
  const width = 40 * scale;
  const data = Buffer.alloc(width * width * 4, 255);
  for (let y = 18 * scale; y < 30 * scale; y++) {
    for (let x = 18 * scale; x < 30 * scale; x++) data.set(ink, (y * width + x) * 4);
  }
  return { width, height: width, mime: 'image/rgba', data };
}

function read(url) {
  assert.match(url, /^data:image\/png;base64,/);
  const { width, height, data } = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  return { width, height, pixel(x, y) {
    const start = (y * width + x) * 4;
    return [...data.subarray(start, start + 4)];
  } };
}

test('shows only stable samples, with true luminance or stored chroma according to the score', async () => {
  const flicker = button();
  flicker.data.set([0, 0, 0], (11 * 40 + 11) * 4);
  for (const colorWeight of [0, 0.5]) {
    const feature = extract(button(), [flicker], { region, kind: 'template', params: { colorWeight } });
    const frame = button(gray);
    const { inspection, ...result } = await inspect(frame, feature);
    assert.deepEqual(result, await match(frame, feature));
    assert.equal(inspection.legend, colorWeight ? 'chroma' : 'grayscale');
    assert.equal(inspection.sampleCount, 80);
    assert.equal(result.status, colorWeight ? 'miss' : 'matched');
    const expected = read(inspection.reference);
    const actual = read(inspection.candidate);
    for (const grid of [expected, actual]) {
      assert.deepEqual([grid.width, grid.height], [9, 9]);
      assert.equal(grid.pixel(0, 0)[3], 0);
    }
    assert.deepEqual(expected.pixel(4, 4), [...(colorWeight ? green : gray), 255]);
    assert.deepEqual(actual.pixel(4, 4), [...gray, 255]);
    assert.equal(read(inspection.crop).width, 20);
  }
});

test('contour previews reuse the saved directional gradient grid across screen resolutions', async () => {
  const feature = extract(button(), [], { kind: 'contour', region });
  const { status, inspection: offline } = await inspect(null, feature);
  assert.equal(status, 'reference');
  assert.equal(offline.crop, undefined);
  assert.equal(offline.candidate, undefined);
  assert.equal(offline.edgeCount, 10);
  const grid = read(offline.reference);
  assert.deepEqual(grid.pixel(3, 5), [83, 215, 255, 255]);
  assert.deepEqual(grid.pixel(5, 3), [255, 180, 84, 255]);
  const { inspection, score } = await inspect(button(green, 2), feature);
  assert.equal(score, 1);
  assert.equal(inspection.legend, 'contour');
  assert.equal(inspection.candidate, offline.reference);
  assert.equal(read(inspection.crop).width, 40);
});

test('the color preview uses the signature, tolerance and actual candidate bounds', async () => {
  const feature = extract(button(), [], { kind: 'color', region, params: { colorTolerance: 10 } });
  delete feature.params.color;
  const frame = button();
  frame.data.set([10, 170, 10], (19 * 40 + 19) * 4);
  frame.data.set([11, 170, 10], (20 * 40 + 20) * 4);
  const { inspection, ...result } = await inspect(frame, feature);
  assert.deepEqual(result, await match(frame, feature));
  assert.deepEqual(inspection.region, region);
  assert.equal(inspection.color, '#00b400');
  assert.deepEqual(read(inspection.reference).pixel(0, 0), [...green, 255]);
  const mask = read(inspection.candidate);
  assert.equal(mask.width, 12);
  assert.deepEqual(mask.pixel(1, 1), [255, 255, 255, 255]);
  assert.deepEqual(mask.pixel(2, 2), [0, 0, 0, 255]);
  assert.deepEqual(read(inspection.crop).pixel(2, 2), [11, 170, 10, 255]);
});

test('an empty search shows a bounded crop at the mapped registration position without inventing candidates', async () => {
  const feature = extract(button(), [], { kind: 'color', region });
  const frame = button(gray, 32);
  const cache = { viewport: { x: 0.25, y: 0, width: 0.5, height: 1 } };
  const { status, inspection } = await inspect(frame, { ...feature, aspect: 0.5 }, { cache });
  assert.equal(status, 'miss');
  assert.deepEqual(inspection.region, { x: 0.375, y: 0.25, width: 0.25, height: 0.5 });
  const { width, height } = read(inspection.crop);
  assert.deepEqual([width, height], [128, 256]);
  assert.equal(inspection.candidate, undefined);
});

test('OCR inspection reads once, follows the ranked line and bounds unrelated text on a miss', async () => {
  const feature = extract(button(), [], { kind: 'text', region, params: { expectedText: 'Check', searchMode: 'local' } });
  const line = (text, confidence, y0) => ({ text, confidence, words: [], bbox: { x0: 0, y0, x1: 30, y1: y0 + 10 } });
  let reads = 0;
  const { inspection, status } = await inspect(button(), feature, { readText: async () => {
    reads++;
    return [line('Check', 70, 0), line(' Check ', 98, 20)];
  } });
  assert.equal(reads, 1);
  assert.equal(status, 'matched');
  assert.equal(inspection.recognizedText, ' Check ');
  const miss = await inspect(button(), feature, { searchMode: 'full',
    readText: async () => [line('Elsewhere', 90, 0), line('N'.repeat(200), 75, 22)] });
  assert.equal(miss.inspection.recognizedText, 'N'.repeat(120));
});

test('a reference from an unsupported algorithm version is never decoded as a current signature', async () => {
  const legacy = { kind: 'template', algorithmId: 'template.zncc', algorithmVersion: 0, region };
  const result = await inspect(null, legacy);
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.inspection, { region });
});

test('unavailable plugins keep the position and crop without pretending to interpret a signature', async () => {
  const feature = { kind: 'fixture.plugin', algorithmId: 'external', region, signature: { private: 'opaque' } };
  const { inspection, status } = await inspect(button(), feature);
  assert.equal(status, 'unavailable');
  assert.deepEqual(Object.keys(inspection).sort(), ['crop', 'region']);
  assert.deepEqual((await inspect(null, feature)).inspection, { region });
});
