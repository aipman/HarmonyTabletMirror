'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extract, match } = require('../../../desktop/core/vision/view-matching.cjs');
const { createViewService } = require('../../../desktop/core/views/view-service.cjs');

const region = { x: 0.2, y: 0.2, width: 0.3, height: 0.15 };
const tabletRegion = { x: 0.4, y: 0.2, width: 0.1, height: 0.15 };
const viewport = { x: 1 / 3, y: 0, width: 1 / 3, height: 1 };

function screen(tablet, scale = 1, icons = [[16, 32]]) {
  const width = (tablet ? 240 : 80) * scale;
  const height = 160 * scale;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = Math.floor(x / scale) - (tablet ? 80 : 0);
      const py = Math.floor(y / scale);
      let color = px >= 0 && px < 80 ? 225 : 85;
      for (const [ox, oy] of icons) {
        const dx = px - ox;
        const dy = py - oy;
        if (dx >= 0 && dy >= 0 && dx < 24 && dy < 24) {
          color = dx < 6 || dy > 16 || dx - dy > 6 ? 10 : 145;
        }
      }
      const offset = (y * width + x) * 4;
      data.fill(color, offset, offset + 3);
      data[offset + 3] = 255;
    }
  }
  return { width, height, data, mime: 'image/rgba', frameId: 'frame', sessionId: 'device' };
}

test('maps phone and centered tablet templates in both directions, including a changed resolution', async () => {
  const phone = screen(false);
  const tablet = screen(true, 2);
  for (const kind of ['template', 'contour']) {
    const original = extract(phone, [], { kind, region });
    const onTablet = await match(tablet, original);
    assert.equal(onTablet.status, 'matched');
    assert.equal(onTablet.searchStage, 'viewport');
    assert.deepEqual(onTablet.bounds, tabletRegion);
    const saved = extract(tablet, [], { kind, region: tabletRegion });
    assert.deepEqual(saved.viewport, viewport);
    const onPhone = await match(phone, saved);
    assert.equal(onPhone.status, 'matched');
    assert.deepEqual(onPhone.bounds, region);
    delete saved.viewport;
    assert.equal((await match(phone, saved)).status, 'matched', 'legacy tablet feature');
  }
});

function tabFrame(width, height, x, y, size) {
  const frame = { width, height, data: Buffer.alloc(width * height * 4, 255), mime: 'image/rgba' };
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const u = Math.floor((col + 0.5) * 22 / size);
      const v = Math.floor((row + 0.5) * 22 / size);
      if (v < 4 || v >= 18 || u < 8 || u >= 14) continue;
      frame.data.set([0, 170, 77], ((y + row) * width + x + col) * 4);
    }
  }
  return frame;
}

test('a legacy centered tablet tab stays local on a taller phone with a different bottom inset', async () => {
  const tablet = tabFrame(960, 640, 338, 568, 22);
  const phone = tabFrame(430, 960, 23, 848, 32);
  const nextTab = tabFrame(430, 960, 111, 848, 32);
  const saved = extract(tablet, [], { kind: 'color',
    region: { x: 346 / 960, y: 572 / 640, width: 6 / 960, height: 14 / 640 },
    searchRegion: { x: 345 / 960, y: 570 / 640, width: 8 / 960, height: 18 / 640 },
    params: { threshold: 0.68 } });
  assert.equal(saved.viewport, undefined);
  const result = await match(phone, saved);
  assert.equal(result.status, 'matched');
  assert.equal(result.searchStage, 'viewport');
  assert.ok(Math.abs(result.inferredViewport.x - viewport.x) < 1e-9);
  assert.equal(result.inferredViewport.width, viewport.width);
  assert.ok(result.bounds.x > 0.07 && result.bounds.x < 0.1);
  assert.equal((await match(nextTab, saved)).status, 'miss');
  assert.equal((await match(phone, saved, { restrict: { x: 0, y: 0, width: 1, height: 0.5 } })).status, 'miss');
  assert.equal((await match(phone, { ...saved, targetId: 'tab' })).status, 'miss');
  assert.equal((await match(phone, saved, { searchMode: 'full' })).searchStage, 'full');
  assert.equal(saved.viewport, undefined);
});

test('a tight template or contour keeps its shape on a narrower phone, with or without a saved window', async () => {
  const tablet = tabFrame(960, 640, 338, 568, 22);
  const phone = tabFrame(430, 960, 23, 848, 32);
  for (const kind of ['contour', 'template']) {
    const saved = extract(tablet, [], { kind,
      region: { x: 338 / 960, y: 568 / 640, width: 22 / 960, height: 22 / 640 },
      searchRegion: { x: 337 / 960, y: 567 / 640, width: 24 / 960, height: 24 / 640 },
      params: { threshold: 0.87, searchMode: 'local' } });
    for (const feature of [saved, { ...saved, viewport }]) {
      const result = await match(phone, feature);
      assert.equal(result.status, 'matched', kind);
      assert.equal(result.searchStage, 'viewport');
      assert.equal(Boolean(result.inferredViewport), !feature.viewport);
      assert.ok(result.score >= 0.87);
      assert.equal((await match(tabFrame(430, 960, 111, 848, 32), feature)).status, 'miss');
    }
  }
});

test('inset tolerance cannot borrow a color patch entirely below the registered slot', async () => {
  const tablet = tabFrame(960, 640, 338, 568, 22);
  const saved = extract(tablet, [], { kind: 'color',
    region: { x: 346 / 960, y: 572 / 640, width: 6 / 960, height: 5 / 640 },
    searchRegion: { x: 346 / 960, y: 572 / 640, width: 6 / 960, height: 5 / 640 } });
  // The mapped slot ends at y=1731. The next mark starts on that very row.
  const below = tabFrame(860, 1920, 46, 1719, 64);
  assert.equal((await match(below, { ...saved, viewport })).status, 'miss');
});

test('local matches win, misses can fall back, and ambiguous matches stay ambiguous', async () => {
  const base = { kind: 'color', region, params: { color: '#0a0a0a', threshold: 0.35 } };
  const feature = extract(screen(false), [], base);
  const moved = screen(true, 1, [[47, 94]]);
  const duplicate = screen(false, 1, [[16, 32], [47, 94]]);
  const local = await match(duplicate, feature);
  assert.equal(local.searchStage, 'local');
  assert.equal(local.status, 'matched');
  const result = await match(moved, feature);
  assert.equal(result.status, 'matched');
  assert.equal(result.searchStage, 'full');
  assert.equal(result.bounds.x, 127 / 240);
  const strict = { ...feature, params: { ...feature.params, searchMode: 'local' } };
  assert.equal((await match(screen(false, 1, [[47, 94]]), strict)).status, 'miss');
  const full = { ...feature, params: { ...feature.params, searchMode: 'full' } };
  assert.equal((await match(duplicate, full)).status, 'ambiguous');
  const row = { x: 0, y: 0.1, width: 1, height: 0.3 };
  assert.equal((await match(moved, feature, { restrict: row })).status, 'miss');
});

test('recognition, probe, feature retest and button location use device coordinates', async t => {
  const reference = screen(false);
  const live = screen(true, 1, [[47, 94]]);
  const service = createViewService({ capture: async () => live });
  t.after(() => service.close());
  const ctx = { readFrame: async id => id === 'live' ? live : reference };
  const { viewId } = await service.call('createView', { appId: 'sample', name: 'Home' });
  const feature = { kind: 'template', region, role: 'required', params: { searchMode: 'auto' } };
  const args = { viewId, frameRef: 'reference', feature };
  const saved = await service.call('createViewFeature', args, ctx);
  await service.call('createViewFeature', { ...args, feature: { ...feature, targetId: 'icon' } }, ctx);
  const result = await service.call('recognizeView', { diagnostics: true });
  assert.equal(result.viewId, viewId);
  assert.equal(result.matches[0].needsReview, true);
  assert.equal(result.matchFeature.searchStage, 'full');
  assert.equal(result.diagnostics[0].evidence[0].searchStage, 'full');
  const target = await service.call('locateViewTarget', { viewId, targetId: 'icon' });
  assert.equal(target.status, 'matched');
  assert.ok(Math.abs(target.point.x - 139 / 240) < 0.005);
  assert.ok(Math.abs(target.point.y - 106 / 160) < 0.005);
  const tested = await service.call('testViewFeature', { featureId: saved.featureId, frameRef: 'live' }, ctx);
  assert.equal(tested.searchStage, 'full');
  const probe = await service.call('probeViewFeatures', {
    frameRef: 'reference', features: [feature], samples: [{ frameRef: 'live', expected: true }],
  }, ctx);
  assert.equal(probe.results[0].hit, 1);
  assert.equal(probe.results[0].samples[0].searchStage, 'full');
});

test('a full-screen text retry uses sparse OCR and returns the actual text box', async () => {
  const feature = extract(screen(false), [], { kind: 'text', region, params: { expectedText: 'Home' } });
  const calls = [];
  const result = await match(screen(true), feature, { readText: async (_, params) => {
    calls.push(params.textMode);
    if (params.textMode !== 'sparse') return [];
    return [{ text: 'Home', confidence: 95, words: [], bbox: { x0: 120, y0: 96, x1: 144, y1: 112 } }];
  } });
  assert.deepEqual(calls, ['line', 'sparse']);
  assert.equal(result.status, 'matched');
  assert.deepEqual(result.bounds, { x: 0.5, y: 0.6, width: 0.1, height: 0.1 });
});

test('a fixed tab color cannot move to a neighboring tab by default, including legacy records', async () => {
  const base = { kind: 'color', region, searchRegion: region, params: { color: '#0a0a0a', threshold: 0.35 } };
  const feature = extract(screen(false), [], base);
  assert.equal(feature.params.searchMode, 'local');
  delete feature.params.searchMode;
  const adjacent = screen(true, 1, [[47, 94]]);
  assert.equal((await match(adjacent, feature)).status, 'miss');
  assert.equal((await match(screen(true), feature)).status, 'matched');
  assert.equal((await match(adjacent, feature, { searchMode: 'full' })).status, 'matched');
  assert.equal((await match(adjacent, feature)).status, 'miss');
});

test('maps a resized app window inside an unchanged tablet frame', async () => {
  const initial = screen(true);
  const changed = screen(true, 1, []);
  // Expand the window from 80 to 120 pixels inside the same 240-pixel screen.
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 120; x++) {
      const dest = (y * 240 + 60 + x) * 4;
      const src = (y * 240 + 80 + Math.floor(x / 1.5)) * 4;
      changed.data.set(initial.data.subarray(src, src + 4), dest);
    }
  }
  const feature = extract(initial, [], { kind: 'template', region: tabletRegion, params: { threshold: 0.92 } });
  const result = await match(changed, feature);
  assert.equal(result.status, 'matched');
  assert.equal(result.searchStage, 'viewport');
  assert.equal(result.bounds.width, 36 / 240);
});

test('a search-mode override affects only one request, and scale factors only apply to full-frame searches', async t => {
  const ref = screen(false);
  const live = screen(false, 1, [[47, 94]]);
  const service = createViewService({ capture: async () => live });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'test', name: 'Page' });
  const params = { searchMode: 'local', scaleFactors: [0.8, 1, 1.2] };
  const feature = { kind: 'template', region, params, role: 'required' };
  await service.call('createViewFeature', { viewId, frameRef: 'ref', feature }, { readFrame: async () => ref });
  assert.equal((await service.call('recognizeView', {})).status, 'unrecognized');
  assert.equal((await service.call('recognizeView', { searchMode: 'auto' })).viewId, viewId);
  assert.equal((await service.call('recognizeView', {})).status, 'unrecognized');
});
