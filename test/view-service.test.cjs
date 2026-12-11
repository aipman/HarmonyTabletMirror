'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('migrates the JSON view library once into a portable SQLite file', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hmt-sqlite-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'visual-views.sqlite');
  const legacyFile = path.join(directory, 'visual-views.json');
  const view = { appId: 'game', name: 'Menu', viewId: 'menu', features: [{
    featureId: 'saved-button', targetId: 'Open', role: 'required', kind: 'template',
    region: { x: 0.125, y: 0.25, width: 0.25, height: 0.25 }, aspect: 2,
  }] };
  await writeFile(legacyFile, JSON.stringify({ version: 1, views: [view], links: [] }));
  const locations = [];
  const initial = createViewService({ file, legacyFile, onRecognized: result => locations.push(result) });
  try {
    const migrated = await initial.call('getViewDetails', { viewId: 'menu' });
    assert.equal(migrated.view.name, 'Menu');
    assert.deepEqual(migrated.view.targets[0].point, { x: 0.25, y: 0.375 });
    await initial.call('createView', { appId: 'game', name: 'Home' });
  } finally {
    await initial.close();
  }
  const { readFile, copyFile } = require('node:fs/promises');
  assert.equal((await readFile(file)).subarray(0, 15).toString(), 'SQLite format 3');
  const exported = path.join(directory, 'moved.sqlite');
  await copyFile(file, exported);
  const reopened = createViewService({ file: exported, legacyFile, capture: async () => frame(10, 'live'),
    onRecognized: result => locations.push(result) });
  try {
    assert.deepEqual((await reopened.call('listViews', { appId: 'game' })).views.map(item => item.name), ['Menu', 'Home']);
    await reopened.call('recognizeView', { appId: 'game' });
    assert.equal(locations[0].status, 'unrecognized');
  } finally {
    await reopened.close();
  }
});

const region = { x: 0.1, y: 0.2, width: 0.15, height: 0.2 };
const searchRegion = { x: 0, y: 0, width: 1, height: 1 };

test('returns a lightweight wait result and a highlight region for a registered loading view', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const sample = frame(10, 'loading-frame');
  const events = [];
  const service = createViewService({ capture: async () => sample, onRecognized: event => events.push(event) });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Loading' });
  await service.call('updateView', { viewId, viewType: 'loading', description: 'Transition before home' });
  const template = await service.call('createViewFeature', { viewId, frameRef: 'reference',
    feature: { kind: 'template', region: { x: 0.06, y: 0.14, width: 0.25, height: 0.3 }, role: 'required' },
  }, { readFrame: async () => sample });
  const color = await service.call('createViewFeature', { viewId, frameRef: 'reference',
    feature: { kind: 'color', region, role: 'required' },
  }, { readFrame: async () => sample });
  const result = await service.call('recognizeView', { appId: 'game', diagnostics: true });
  assert.equal(result.status, 'matched');
  assert.equal(result.viewType, 'loading');
  assert.equal(result.viewName, 'Loading');
  assert.ok(result.retryAfterMs >= 250);
  assert.deepEqual(result.bounds, region);
  assert.equal(result.matchFeature.featureId, color.featureId);
  assert.equal(result.matchFeature.kind, 'color');
  assert.equal(result.matchFeature.threshold, color.params.threshold);
  assert.ok(result.matchFeature.score >= result.matchFeature.threshold);
  assert.equal(result.diagnostics[0].evidence.find(item => item.featureId === template.featureId).kind, 'template');
  assert.equal(result.image, undefined);
  assert.equal(result.artifact, undefined);
  assert.deepEqual(events[0].bounds, result.bounds);
  assert.deepEqual(events[0].matchFeature, result.matchFeature);
  assert.equal((await service.call('getViewDetails', { viewId })).view.description, 'Transition before home');
});

function frame(blockX, frameId) {
  const width = 100;
  const height = 50;
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  if (blockX !== null) {
    for (let y = 10; y < 20; y++) {
      for (let x = blockX; x < blockX + 15; x++) data[(y * width + x) * 4] = 240;
    }
  }
  return { data, width, height, mime: 'image/rgba', frameId, capturedAt: Date.now(), sessionId: 'first' };
}

test('locates a relocated visual button and reuses definitions after restart', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hmt-view-test-'));
  let reopened;
  const file = path.join(directory, 'views.sqlite');
  const reference = frame(10, 'reference');
  let live = frame(58, 'live');
  const options = { file, capture: async () => live };
  const service = createViewService(options);
  t.after(async () => {
    await reopened?.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Daily' });
  const feature = {
    region, searchRegion, kind: 'color', params: { color: '#f00000' }, role: 'required',
  };
  const context = { readFrame: async () => reference };
  await service.call('createViewFeature', { viewId, frameRef: 'reference', feature }, context);
  await service.call('createViewFeature', {
    viewId, frameRef: 'reference', feature: { ...feature, targetId: 'claim', state: 'ready' },
  }, context);
  reopened = createViewService(options);
  const result = await reopened.call('locateViewTarget', { viewId, targetId: 'claim' });
  assert.equal(result.status, 'matched');
  assert.equal(result.frameId, 'live');
  assert.equal(result.state, 'ready');
  assert.equal(result.bounds.x, 0.58);
  live = frame(null, 'next');
  assert.equal((await reopened.call('locateViewTarget', { viewId, targetId: 'claim' })).status, 'unrecognized');
});

test('rejects an out-of-frame region before taking a snapshot', async () => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const service = createViewService({ capture: () => assert.fail('unexpected capture') });
  try {
    await assert.rejects(service.call('createViewFeature', {
      viewId: 'test', frameRef: 'test', feature: { kind: 'color', region: { ...region, x: 0.95 } },
    }), { code: 'INVALID_ARGUMENT' });
  } finally {
    await service.close();
  }
});

test('matches a template when its normalized region rounds to different pixel widths', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const service = createViewService({ capture: async () => picture });
  t.after(() => service.close());
  const picture = frame(null, 'still');
  for (let y = 8; y < 18; y++) {
    for (let x = 12; x < 26; x++) {
      const offset = (y * picture.width + x) * 4;
      const level = (x * y + (x % 3) * 33) % 255;
      picture.data.fill(level, offset, offset + 3);
    }
  }
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Overlay' });
  const saved = await service.call('createViewFeature', { viewId, frameRef: 'source',
    feature: { kind: 'template', role: 'required', region: { x: 0.124, y: 0.16, width: 0.143, height: 0.2 } },
  }, { readFrame: async () => picture });
  const result = await service.call('testViewFeature', { featureId: saved.featureId, frameRef: 'source' },
    { readFrame: async () => picture });
  assert.equal(result.status, 'matched');
  assert.equal(result.score, 1);
});

test('does not choose an arbitrary button when two matches appear in the search region', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const picture = frame(10, 'duplicate');
  for (let y = 10; y < 20; y++) {
    for (let x = 50; x < 65; x++) picture.data[(y * picture.width + x) * 4] = 240;
  }
  const service = createViewService({ capture: async () => picture });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Tasks' });
  const context = { readFrame: async () => picture };
  const feature = { kind: 'color', region, role: 'required', params: { color: '#f00000' } };
  await service.call('createViewFeature', { viewId, frameRef: 'source', feature }, context);
  await service.call('createViewFeature', {
    viewId, frameRef: 'source', feature: { ...feature, searchRegion, targetId: 'claim' },
  }, context);
  const result = await service.call('locateViewTarget', { viewId, targetId: 'claim' });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.point, undefined);
});

test('loads legacy views into the library and keeps view IDs and links when moving them between groups', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hmt-view-tree-'));
  let reopened;
  const file = path.join(directory, 'views.sqlite');
  const legacyFile = path.join(directory, 'views.json');
  const legacy = { appId: '绝对演绎', name: '每日打卡', viewId: 'daily', features: [] };
  await writeFile(legacyFile, JSON.stringify({ version: 1, views: [legacy], links: [] }));
  let changes = 0;
  const service = createViewService({ file, legacyFile, onChanged: () => { changes++; } });
  t.after(async () => {
    await reopened?.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const first = await service.call('listViewLibrary', {});
  assert.deepEqual(first.apps[0].views, [{ viewId: 'daily', name: '每日打卡', groupId: null, targets: [] }]);
  const { groupId } = await service.call('createViewGroup', { appId: legacy.appId, name: '日常' });
  const { viewId: home } = await service.call('createView', { appId: legacy.appId, name: '主页', groupId });
  await service.call('linkViews', { fromViewId: home, toViewId: 'daily' });
  await service.call('moveView', { viewId: 'daily', groupId });
  const other = await service.call('createViewGroup', { appId: 'other', name: '日常' });
  await assert.rejects(service.call('moveView', { viewId: 'daily', groupId: other.groupId }), { code: 'INVALID_ARGUMENT' });
  reopened = createViewService({ file });
  const persisted = await reopened.call('getViewDetails', { viewId: 'daily' });
  assert.equal(persisted.view.groupId, groupId);
  assert.equal(persisted.links[0].fromViewId, home);
  assert.equal(changes, 5);
});

test('removing a view group preserves its views and moves them to ungrouped', async t => {
  const { createViewService } = require('../desktop/view-service.cjs');
  const service = createViewService({});
  t.after(() => service.close());
  const { groupId } = await service.call('createViewGroup', { appId: 'game', name: 'Daily' });
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Home', groupId });
  await service.call('renameViewGroup', { groupId, name: 'Daily tasks' });
  assert.equal((await service.call('listViewLibrary', {})).apps[0].groups[0].name, 'Daily tasks');
  await service.call('removeViewGroup', { groupId });
  const { apps } = await service.call('listViewLibrary', {});
  assert.deepEqual(apps[0].groups, []);
  assert.deepEqual(apps[0].views, [{ viewId, name: 'Home', groupId: null, targets: [] }]);
});
