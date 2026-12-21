'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createViewService } = require('../../../desktop/core/views/view-service.cjs');

const title = { x: 0.12, y: 0.15, width: 0.15, height: 0.2 };
const badge = { x: 0.6, y: 0.15, width: 0.15, height: 0.2 };
const button = { x: 0.12, y: 0.55, width: 0.15, height: 0.2 };
const secondButton = { ...button, x: 0.6, y: title.y };
const rowAnchor = { ...button, x: 0.82 };
const entireFrame = { x: 0, y: 0, width: 1, height: 1 };

function picture(frameId, patches) {
  const width = 100;
  const height = 60;
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (const [rect, color] of patches) {
    const left = Math.round(rect.x * width);
    const top = Math.round(rect.y * height);
    const right = Math.round((rect.x + rect.width) * width);
    const bottom = Math.round((rect.y + rect.height) * height);
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) data.set(color, (y * width + x) * 4);
    }
  }
  return { data, width, height, mime: 'image/rgba', frameId, capturedAt: Date.now(), sessionId: 'test' };
}

function createFeature(service, viewId, frame, region, fields = {}) {
  return service.call('createViewFeature', {
    viewId, frameRef: frame.frameId,
    feature: { kind: 'color', region, role: 'required', params: { searchMode: 'local', threshold: 0.9 }, ...fields },
  }, { readFrame: async () => frame });
}

const red = [240, 20, 20];
const blue = [20, 20, 240];
const green = [20, 240, 20];
const yellow = [240, 240, 20];

test('adding a theme by ID samples its new color and cannot cross a view or target boundary', async t => {
  const bright = picture('bright', [[title, red]]);
  const dark = picture('dark', [[title, blue]]);
  const service = createViewService({ capture: async () => dark });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'app', name: 'Dashboard' });
  const root = await createFeature(service, viewId, bright, title);
  const ctx = { readFrame: async () => dark };
  const variant = await service.call('addViewFeatureVariant', { featureId: root.featureId, frameRef: 'dark' }, ctx);
  assert.equal(variant.params.color, '#1414f0');
  assert.equal(variant.variantOf, root.featureId);
  const recognized = await service.call('recognizeView', {});
  assert.equal(recognized.matchFeature.featureId, variant.featureId);
  assert.equal(recognized.matches[0].similarity, 1);
  const other = await service.call('createView', { appId: 'app', name: 'Account' });
  await assert.rejects(createFeature(service, other.viewId, dark, title, { variantOf: root.featureId }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(createFeature(service, viewId, dark, title, { variantOf: root.featureId, targetId: 'wrong' }), { code: 'INVALID_ARGUMENT' });
});

test('light and dark appearances count once without weakening a distinct feature', async t => {
  const bright = picture('bright', [[title, red], [badge, green]]);
  const dark = picture('dark', [[title, blue], [badge, green]]);
  let current = dark;
  const service = createViewService({ capture: async () => current });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'app', name: 'Dashboard' });
  const root = await createFeature(service, viewId, bright, title);
  const alternative = await createFeature(service, viewId, dark, title, { variantOf: root.featureId });
  await createFeature(service, viewId, bright, badge);

  const result = await service.call('recognizeView', { appId: 'app', diagnostics: true });
  assert.equal(result.status, 'matched');
  assert.equal(result.matches[0].similarity, 1);
  assert.equal(result.matches[0].matchedFeatureCount, 2);
  assert.equal(result.matches[0].featureCount, 2);
  assert.equal(result.needsReview, false);
  const group = result.diagnostics[0].evidence.find(item => item.featureId === alternative.featureId);
  assert.equal(group.featureGroupId, root.featureId);
  assert.deepEqual(group.variants.map(item => [item.featureId, item.status]), [
    [root.featureId, 'miss'],
    [alternative.featureId, 'matched'],
  ]);

  current = picture('partial', [[title, blue]]);
  const partial = await service.call('recognizeView', { appId: 'app' });
  assert.equal(partial.matches[0].matchedFeatureCount, 1);
  assert.equal(partial.matches[0].featureCount, 2);
  assert.equal(partial.matches[0].similarity, 0.5);
  assert.equal(partial.needsReview, true);

  await service.call('setViewFeatureRole', { featureId: alternative.featureId, role: 'draft' });
  current = dark;
  const draft = await service.call('recognizeView', { appId: 'app', diagnostics: true });
  assert.equal(draft.matches[0].similarity, 0.5);
  assert.notEqual(draft.matches[0].matchFeature.featureId, alternative.featureId);
  assert.equal(draft.diagnostics[0].evidence.some(item => item.featureId === alternative.featureId), false);
});

test('two matching appearances count once and cannot inflate another feature group', async t => {
  const bright = picture('bright', [[title, red], [badge, red]]);
  const dark = picture('dark', [[title, blue]]);
  const current = picture('current', [[title, red], [{ ...title, x: 0.35 }, blue]]);
  const service = createViewService({ capture: async () => current });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'app', name: 'Dashboard' });
  const root = await createFeature(service, viewId, bright, title, { searchRegion: entireFrame });
  await createFeature(service, viewId, dark, title, { searchRegion: entireFrame, variantOf: root.featureId });
  const global = await createFeature(service, viewId, bright, badge, { params: { searchMode: 'full', threshold: 0.9 } });

  const result = await service.call('recognizeView', { appId: 'app', diagnostics: true });
  assert.equal(result.matches[0].matchedFeatureCount, 1);
  assert.equal(result.matches[0].featureCount, 2);
  assert.equal(result.matches[0].similarity, 0.5);
  const evidence = result.diagnostics[0].evidence;
  assert.deepEqual(evidence[0].variants.map(item => item.status), ['matched', 'matched']);
  assert.equal(evidence.find(item => item.featureId === global.featureId).reason, 'reused_match');
});

test('locates a dark button through a dark parent view and preserves its state', async t => {
  const bright = picture('bright', [[title, red], [button, green]]);
  const dark = picture('dark', [[title, blue], [button, yellow]]);
  const service = createViewService({ capture: async () => dark });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'app', name: 'Details' });
  const titleRoot = await createFeature(service, viewId, bright, title);
  await createFeature(service, viewId, dark, title, { variantOf: titleRoot.featureId });
  const target = { targetId: 'submit', state: 'ready' };
  const targetRoot = await createFeature(service, viewId, bright, button, target);
  const alternative = await createFeature(service, viewId, dark, button, { ...target, variantOf: targetRoot.featureId });

  const result = await service.call('locateViewTarget', { viewId, targetId: target.targetId });
  assert.equal(result.status, 'matched');
  assert.equal(result.state, 'ready');
  assert.equal(result.matchFeature.featureId, alternative.featureId);
  assert.equal(result.matchFeature.featureGroupId, targetRoot.featureId);
  assert.deepEqual(result.bounds, button);
});

test('reports ambiguity when two appearances locate the same button at different positions', async t => {
  const bright = picture('bright', [[title, red], [button, green], [rowAnchor, blue]]);
  const dark = picture('dark', [[title, red], [button, yellow]]);
  const current = picture('both', [[title, red], [button, green], [secondButton, yellow], [rowAnchor, blue]]);
  const service = createViewService({ capture: async () => current });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'app', name: 'Details' });
  await createFeature(service, viewId, bright, title);
  await createFeature(service, viewId, bright, rowAnchor, { targetId: 'row-anchor' });
  const target = { targetId: 'submit', state: 'ready', searchRegion: entireFrame };
  const root = await createFeature(service, viewId, bright, button, target);
  await createFeature(service, viewId, dark, button, { ...target, variantOf: root.featureId });

  const result = await service.call('locateViewTarget', { viewId, targetId: target.targetId });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.reason, 'multiple_targets');
  assert.equal(result.point, undefined);
  const restricted = await service.call('locateViewTarget', { viewId, targetId: target.targetId, sameRowAs: 'row-anchor' });
  assert.equal(restricted.status, 'matched');
  assert.deepEqual(restricted.bounds, button);
});
