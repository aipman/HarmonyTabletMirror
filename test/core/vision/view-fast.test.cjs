'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { extract } = require('../../../desktop/core/vision/view-matching.cjs');

function matcher(t) {
  const worker = new Worker(require.resolve('../../../desktop/core/vision/view-worker.cjs'));
  t.after(() => worker.terminate());
  return async (operation, args) => {
    const reply = once(worker, 'message');
    worker.postMessage({ operation, args });
    const [{ value, error }] = await reply;
    assert.ifError(error);
    return value;
  };
}

const box = x => ({ x, y: 0.25, width: 0.1, height: 0.1 });
const red = box(0.1), green = box(0.4), blue = box(0.7);
const frame = { width: 100, height: 100, mime: 'image/rgba', data: Buffer.alloc(40_000, 255) };
for (const [channel, region] of [red, green, blue].entries()) {
  for (let y = 25; y < 35; y++) {
    for (let x = region.x * 100; x < region.x * 100 + 10; x++) {
      const p = (y * 100 + x) * 4;
      frame.data.fill(0, p, p + 3);
      frame.data[p + channel] = 255;
    }
  }
}

function color(featureId, region, fields = {}) {
  return extract(frame, [], { featureId, region, kind: 'color', role: 'required', ...fields });
}

const home = { viewId: 'home', features: [color('title', red), color('icon', green),
  color('button', blue, { targetId: 'open', state: 'enabled' })] };
const moved = { viewId: 'moved', features: [color('moved-icon', green, { params: { color: '#ff0000' } })] };

test('fast and expected recognition disclose local coverage and explicit retries restore full candidates', async t => {
  const run = matcher(t);
  const request = { frame, views: [moved, home], diagnostics: true };
  const normal = await run('recognize', request);
  assert.equal(normal.status, 'ambiguous');
  assert.equal(normal.matches.length, 2);
  for (const mode of ['fast', 'expected']) {
    const local = await run('recognize', { ...request, mode, expectedViewId: 'home' });
    assert.equal(local.viewId, 'home');
    assert.deepEqual(local.scope, { mode, coverage: 'local', complete: false, assessedViews: 2, totalViews: 2,
      expectedViewId: 'home' });
    assert.deepEqual(local.diagnostics.map(item => item.viewId), ['home', 'moved']);
    assert.equal(local.diagnostics[1].evidence[0].searchStage, 'local');
    const retried = await run('recognize', { ...request, mode, searchMode: 'auto' });
    assert.equal(retried.scope.complete, true);
    assert.deepEqual(retried.matches, normal.matches);
  }
  const all = await run('recognize', { ...request, mode: 'exhaustive', priorityViewIds: ['home'] });
  assert.deepEqual(all.matches, normal.matches);
  assert.equal(all.scope.complete, true);
});

test('prioritizing a view never suppresses conflicting partial matches or permits an unsafe tap', async t => {
  const run = matcher(t);
  const partial = { viewId: 'other', features: [color('shared', red), ...moved.features] };
  const request = { frame, views: [partial, home], mode: 'fast', priorityViewIds: ['home'] };
  const result = await run('recognize', { ...request, diagnostics: true });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.diagnostics.map(item => item.viewId), ['home', 'other']);
  assert.deepEqual(result.matches.map(item => item.matchedFeatureCount), [2, 1]);
  const locate = { ...request, viewId: 'home', targetId: 'open' };
  const blocked = await run('locate', locate);
  assert.equal(blocked.reason, 'view_not_confirmed');
  assert.equal(blocked.status, 'ambiguous');
  assert.equal(blocked.scope.complete, false);
  assert.equal(blocked.point, undefined);
  const found = await run('locate', { ...locate, views: [home] });
  assert.equal(found.state, 'enabled');
  assert.deepEqual(found.point, { x: 0.75, y: 0.3 });
  assert.equal(found.scope.complete, false);
});

test('local search still maps the application window and returns full-frame tap coordinates', async t => {
  const run = matcher(t);
  const tablet = { ...frame, width: 300, data: Buffer.alloc(300 * frame.height * 4) };
  for (let y = 0; y < frame.height; y++) {
    frame.data.copy(tablet.data, (y * tablet.width + 100) * 4, y * 400, (y + 1) * 400);
  }
  const request = { frame: tablet, views: [home], mode: 'fast' };
  const observed = await run('recognize', request);
  assert.equal(observed.viewId, 'home');
  assert.equal(observed.matchFeature.searchStage, 'viewport');
  const button = await run('locate', { ...request, viewId: 'home', targetId: 'open' });
  assert.equal(button.status, 'matched');
  assert.equal(button.matchFeature.searchStage, 'viewport');
  assert.ok(Math.abs(button.point.x - 175 / 300) < 1e-9);
});

test('repeated full-frame colors keep separate sizes, thresholds, tolerances and frame contents', async t => {
  const run = matcher(t);
  const wide = { ...green, width: 0.2 };
  const features = [
    color('first', green, { params: { color: '#ff0000' } }),
    color('second', blue, { params: { color: '#ff0000' } }),
    color('large', wide, { params: { color: '#ff0000', threshold: 0.9 } }),
    color('relaxed', wide, { params: { color: '#ff0000', threshold: 0.4 } }),
    color('precise', green, { params: { color: '#fe0000', colorTolerance: 0 } }),
    color('tolerant', green, { params: { color: '#fe0000', colorTolerance: 1 } }),
    color('elsewhere', red, { params: { color: '#00ff00' } }),
  ];
  const views = features.map(feature => ({ viewId: feature.featureId, features: [feature] }));
  const result = await run('recognize', { views, frame });
  assert.deepEqual(result.matches.map(item => item.viewId), ['first', 'second', 'tolerant', 'elsewhere', 'relaxed']);
  assert.deepEqual(result.matches[3].bounds, green);
  const blank = { ...frame, data: Buffer.alloc(frame.data.length, 255) };
  assert.equal((await run('recognize', { views, frame: blank })).status, 'unrecognized');
});

test('only the internal expected-page check requires the expected view’s required evidence', async t => {
  const run = matcher(t);
  const support = color('support', red, { role: 'support' });
  const options = { frame, mode: 'expected', expectedViewId: 'next', diagnostics: true };
  for (const features of [[support], [support, ...moved.features]]) {
    const request = { ...options, views: [{ viewId: 'next', features }] };
    const observed = await run('recognize', request);
    assert.equal(observed.status, 'matched');
    const checked = await run('recognize', { ...request, verifyExpected: true });
    assert.equal(checked.status, 'unrecognized');
    assert.equal(checked.reason, 'required_not_confirmed');
    assert.equal(checked.viewId, undefined);
    assert.deepEqual(checked.matches, observed.matches);
    assert.deepEqual(checked.diagnostics, observed.diagnostics);
  }
  const single = { viewId: 'next', features: [color('required', red)] };
  const checked = await run('recognize', { ...options, views: [single], verifyExpected: true });
  assert.equal(checked.viewId, 'next');
  const conflict = await run('recognize', { ...options, views: [home, single], verifyExpected: true });
  assert.equal(conflict.status, 'ambiguous');
  const other = await run('recognize', { ...options, views: [home], verifyExpected: true });
  assert.equal(other.viewId, 'home');
});

test('five pages on a 1920 × 1280 frame skip eight unnecessary template searches', async t => {
  const run = matcher(t);
  const width = 1920, height = 1280;
  const image = { width, height, mime: 'image/rgba', data: Buffer.alloc(width * height * 4, 255) };
  const views = [];
  // Only page zero is visible. Build deterministic, distinct icon signatures.
  for (let page = 4; page >= 0; page--) {
    image.data.fill(255);
    let seed = page + 100;
    const features = [];
    for (let icon = 0; icon < 2; icon++) {
      const x = 600 + page * 52, y = 1160 + icon * 32;
      for (let row = y; row < y + 24; row++) {
        for (let col = x; col < x + 24; col++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const p = (row * width + col) * 4;
          image.data.fill(seed >>> 24, p, p + 3);
        }
      }
      features.push(extract(image, [], {
        featureId: 'icon-' + page + '-' + icon, kind: 'template', role: 'required', params: { threshold: 0.98 },
        region: { x: x / width, y: y / height, width: 24 / width, height: 24 / height },
      }));
    }
    views.push({ viewId: 'page-' + page, features });
  }
  const request = { frame: image, views, diagnostics: true };
  await run('recognize', { ...request, mode: 'fast' });
  for (const mode of ['normal', 'fast', 'expected']) {
    const start = performance.now();
    const result = await run('recognize', { ...request, mode, expectedViewId: 'page-0', verifyExpected: true });
    const elapsed = performance.now() - start;
    assert.equal(result.viewId, 'page-0');
    const evidence = result.diagnostics.flatMap(view => view.evidence);
    const full = evidence.filter(item => item.searchStage === 'full').length;
    // Check work rather than absolute timing to stay reliable on busy machines.
    assert.equal(evidence.length, 10);
    assert.equal(full, mode === 'normal' ? 8 : 0);
    t.diagnostic(mode + ' — ' + full + ' full searches, ' + elapsed.toFixed(2) + ' ms including worker transfer');
  }
});
