'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('migrates the JSON view library once into a portable SQLite file', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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

test('inspection uses one live frame, keeps visual evidence private and rejects a changed screen', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
  let captures = 0;
  let current = true;
  const service = createViewService({
    capture: async () => frame(32, 'shot-' + ++captures), isCurrent: () => current,
    onRecognized: () => assert.fail('inspection is not view recognition'),
  });
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Inspector' });
  const { featureId } = await service.call('createViewFeature', {
    viewId, frameRef: 'source', feature: { kind: 'color', role: 'required', region, searchRegion, targetId: 'button' },
  }, { readFrame: async () => frame(10, 'source') });
  const reference = await service.call('inspectViewFeature', { featureId, referenceOnly: true });
  assert.equal(reference.status, 'reference');
  assert.equal(captures, 0);
  assert.equal(reference.inspection.crop, undefined);
  assert.equal(reference.inspection.color, '#f00000');
  const live = await service.call('inspectViewFeature', { featureId });
  assert.equal(captures, 1);
  assert.equal(live.frameId, 'shot-1');
  assert.equal(live.width, 100);
  assert.equal(live.status, 'matched');
  assert.equal(live.bounds.x, 0.32);
  assert.equal(live.inspection.region.x, 0.1);
  assert.equal(live.inspection.reference, reference.inspection.reference);
  assert.match(live.inspection.candidate, /^data:image\/png;base64,/);
  assert.match(live.inspection.crop, /^data:image\/png;base64,/);
  const plain = await service.call('testViewFeature', { featureId, frameRef: 'same' },
    { readFrame: async () => frame(32, 'same') });
  assert.equal(plain.score, live.score);
  assert.equal(plain.inspection, undefined);
  assert.equal(live.signature, undefined);
  current = false;
  await assert.rejects(service.call('inspectViewFeature', { featureId }), { code: 'SESSION_CHANGED' });
});

test('locates a relocated visual button and reuses definitions after restart', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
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

test('recognizes device and application views together or within a single app', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
  const picture = frame(10, 'device');
  const events = [];
  const service = createViewService({ capture: async () => picture, onRecognized: result => events.push(result) });
  t.after(() => service.close());
  const desktop = await service.call('createView', { appId: '@device', name: 'Desktop' });
  const settings = await service.call('createView', { appId: 'settings', name: 'Home' });
  for (const { viewId } of [desktop, settings]) {
    await service.call('createViewFeature', { viewId, frameRef: 'reference',
      feature: { kind: 'color', region, role: 'required' },
    }, { readFrame: async () => picture });
  }
  const all = await service.call('recognizeView', {});
  assert.equal(all.status, 'ambiguous');
  assert.deepEqual(all.matches.map(match => match.appId), ['@device', 'settings']);
  assert.deepEqual(events.at(-1).matches, all.matches);
  for (const { appId, viewId } of [settings, desktop]) {
    const result = await service.call('recognizeView', { appId });
    assert.equal(result.status, 'matched');
    assert.equal(result.appId, appId);
    assert.equal(result.viewId, viewId);
    assert.deepEqual(result.matches.map(match => match.appId), [appId]);
    assert.equal(events.at(-1).appId, appId);
  }
});

test('links a legacy app to system and other app views and prioritizes persisted destinations', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hmt-device-library-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'views.sqlite');
  const legacyFile = path.join(directory, 'views.json');
  const legacy = { appId: 'game', name: 'Home', viewId: 'home', features: [] };
  await writeFile(legacyFile, JSON.stringify({ version: 1, views: [legacy], links: [] }));
  const service = createViewService({ file, legacyFile });
  let settings, recent;
  try {
    recent = await service.call('createView', { appId: '@device', name: 'Recent tasks' });
    settings = await service.call('createView', { appId: 'settings', name: 'Permissions' });
    const link = { fromViewId: legacy.viewId, toViewId: settings.viewId, action: 'Permissions' };
    await service.call('linkViews', link);
    await service.call('linkViews', link);
    await service.call('linkViews', { fromViewId: settings.viewId, toViewId: recent.viewId });
    await assert.rejects(service.call('linkViews', { ...link, fromViewId: 'missing' }), { code: 'VIEW_NOT_FOUND' });
    await assert.rejects(service.call('linkViews', { ...link, toViewId: 'missing' }), { code: 'VIEW_NOT_FOUND' });
  } finally {
    await service.close();
  }
  const reopened = createViewService({ file, capture: async () => frame(10, 'live') });
  try {
    const details = await reopened.call('getViewDetails', { viewId: settings.viewId });
    assert.equal(details.links.length, 2);
    const all = await reopened.call('recognizeView', { previousViewId: legacy.viewId, diagnostics: true });
    assert.deepEqual(all.diagnostics.map(item => item.viewId), [legacy.viewId, settings.viewId, recent.viewId]);
    const scoped = await reopened.call('listViews', { appId: legacy.appId });
    assert.deepEqual(scoped.views.map(view => view.viewId), [legacy.viewId]);
    assert.deepEqual(scoped.links.map(link => link.toViewId), [settings.viewId]);
  } finally {
    await reopened.close();
  }
});

test('ranks partial view matches and reports every candidate with its description', async t => {
  const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
  let current = frame(10, 'current');
  const events = [];
  const service = createViewService({ capture: async () => current, onRecognized: event => events.push(event) });
  t.after(() => service.close());
  const first = await service.call('createView', { appId: 'game', name: 'Home', description: 'Home toolbar' });
  const second = await service.call('createView', { appId: 'game', name: 'Shop', description: 'Item catalog' });
  async function add(viewId, area, reference = current) {
    await service.call('createViewFeature', { viewId, frameRef: 'reference',
      feature: { kind: 'color', region: area, role: 'required' },
    }, { readFrame: async () => reference });
  }
  await add(first.viewId, region);
  await add(first.viewId, { ...region, x: 0.6 }, frame(60, 'other'));
  const partial = await service.call('recognizeView', { appId: 'game' });
  assert.equal(partial.viewId, first.viewId);
  assert.equal(partial.needsReview, true);
  assert.equal(partial.matches[0].similarity, 0.5);

  await add(second.viewId, region);
  const result = await service.call('recognizeView', { appId: 'game' });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.viewId, undefined);
  assert.deepEqual(result.matches.map(item => [item.viewId, item.description, item.similarity]), [
    [second.viewId, 'Item catalog', 1],
    [first.viewId, 'Home toolbar', 0.5],
  ]);
  assert.equal(result.matches[1].matchedFeatureCount, 1);
  assert.equal(result.matches[1].featureCount, 2);
  assert.deepEqual(events.at(-1).matches, result.matches);

  current = frame(null, 'no-match');
  const miss = await service.call('recognizeView', { appId: 'game' });
  assert.equal(miss.status, 'unrecognized');
  assert.deepEqual(miss.matches, []);
  assert.deepEqual(events.at(-1).matches, []);
});
