'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
const { createMcpTools } = require('../../../desktop/mcp/mcp-tools.cjs');

const region = { x: 0.1, y: 0.2, width: 0.2, height: 0.2 };
const frame = { width: 80, height: 40, data: Buffer.alloc(80 * 40 * 4, 255), mime: 'image/rgba', frameId: 'test' };
const context = { readFrame: async () => frame };

async function fixture(t, file) {
  const service = createViewService({ file });
  if (!file) t.after(() => service.close());
  const call = service.call;
  const fromViewId = (await call('createView', { appId: 'demo', name: 'Home' })).viewId;
  const toViewId = (await call('createView', { appId: '@device', name: 'Settings' })).viewId;
  const add = (viewId, fields = {}) => call('createViewFeature', {
    viewId, frameRef: 'test', feature: { kind: 'color', region, role: 'required', ...fields },
  }, context);
  const details = viewId => call('getViewDetails', { viewId });
  const link = { fromViewId, toViewId, action: 'Open settings', targetId: 'settings', fromState: 'ready' };
  return { service, call, add, fromViewId, toViewId, details, link };
}

test('legacy SQLite links receive durable IDs and differently targeted transitions can share a label', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-links-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'views.sqlite');
  const { service, add, fromViewId, toViewId, link } = await fixture(t, file);
  await add(fromViewId);
  await add(toViewId);
  for (const targetId of ['settings', 'shortcut']) await add(fromViewId, { targetId, state: 'ready' });
  await service.close();
  const db = new DatabaseSync(file);
  const legacy = { fromViewId, toViewId, action: link.action };
  db.prepare('INSERT INTO view_links (id, payload) VALUES (?, ?)').run(
    JSON.stringify([fromViewId, toViewId, legacy.action]), JSON.stringify(legacy));
  db.close();

  const before = createViewService({ file });
  const [old] = (await before.call('getViewDetails', { viewId: toViewId })).links;
  assert.ok(old.linkId);
  await before.close();
  const edit = createViewService({ file });
  assert.deepEqual(await edit.call('linkViews', legacy), old);
  const saved = await edit.call('linkViews', link);
  assert.equal(saved.timeoutMs, 3000);
  assert.equal((await edit.call('linkViews', { ...link, timeoutMs: 400 })).linkId, saved.linkId);
  const other = await edit.call('linkViews', { ...link, targetId: 'shortcut' });
  await edit.close();

  const replay = createViewService({ file });
  try {
    const { links } = await replay.call('listViews', { appId: 'demo' });
    assert.equal(new Set(links.map(item => item.linkId)).size, 3);
    assert.deepEqual(links, [old, { ...saved, timeoutMs: 400 }, other]);
  } finally {
    // Windows needs the SQLite handle closed before the directory cleanup hook runs.
    await replay.close();
  }
});

test('only executable links require both page anchors and verified targets, and conflicts fail atomically', async t => {
  const { call, add, fromViewId, toViewId, link, details } = await fixture(t);
  await call('linkViews', { fromViewId, toViewId });
  const invalid = (change, code) => assert.rejects(call('linkViews', { ...link, ...change }), { code });
  await invalid({}, 'LINK_VIEW_NOT_READY');
  await add(fromViewId);
  await add(toViewId);
  await add(fromViewId, { targetId: 'settings', state: 'ready', role: 'support' });
  await invalid({}, 'LINK_TARGET_NOT_READY');
  await add(fromViewId, { targetId: 'settings', state: 'ready' });
  await invalid({ targetId: undefined }, 'INVALID_ARGUMENT');
  await invalid({ timeoutMs: 299 }, 'INVALID_ARGUMENT');
  await invalid({ timeoutMs: 30001 }, 'INVALID_ARGUMENT');
  await invalid({ expectState: 'on' }, 'INVALID_ARGUMENT');
  await invalid({ toViewId: fromViewId }, 'INVALID_ARGUMENT');
  await invalid({ expectTargetId: 'wifi' }, 'LINK_TARGET_NOT_READY');
  await add(toViewId, { targetId: 'wifi', state: 'on' });
  await invalid({ expectTargetId: 'wifi', expectState: 'off' }, 'LINK_TARGET_NOT_READY');
  const checked = await call('linkViews', { ...link, expectTargetId: 'wifi', expectState: 'on' });
  await invalid({ fromState: undefined }, 'LINK_CONFLICT');
  await invalid({}, 'LINK_CONFLICT');
  await add(fromViewId, { targetId: 'settings', state: 'alternate' });
  const distinct = await call('linkViews', { ...link, fromState: 'alternate' });
  assert.notEqual(checked.linkId, distinct.linkId);
  const { links } = await details(fromViewId);
  assert.equal(links.length, 3);
  links.find(item => item.linkId === checked.linkId).targetId = 'modifiedByClient';
  assert.deepEqual((await details(fromViewId)).links.find(item => item.linkId === checked.linkId), checked);
});

test('corrections respect links and deleting a view removes only its own features and incident links', async t => {
  const { call, add, fromViewId, toViewId, link, details } = await fixture(t);
  const third = await call('createView', { name: 'Other', appId: 'demo' });
  const source = await add(fromViewId);
  await add(toViewId);
  const target = await add(fromViewId, { targetId: 'settings', state: 'ready' });
  const check = await add(toViewId, { targetId: 'wifi' });
  await call('linkViews', { ...link, expectTargetId: 'wifi' });
  await call('linkViews', { fromViewId: third.viewId, toViewId: fromViewId });
  const retained = await call('linkViews', { fromViewId: third.viewId, toViewId });
  await assert.rejects(call('updateView', { viewId: fromViewId, name: 'Other' }), { code: 'VIEW_NAME_EXISTS' });
  const changed = await call('updateView', { viewId: fromViewId, name: 'Settings' });
  assert.equal((await call('createView', { name: changed.name, appId: 'demo' })).viewId, fromViewId);
  await assert.rejects(call('setViewFeatureRole', { featureId: source.featureId, role: 'draft' }), { code: 'FEATURE_IN_USE' });
  await assert.rejects(call('updateViewFeature', { featureId: target.featureId, state: 'hidden' }), { code: 'FEATURE_IN_USE' });
  await assert.rejects(call('removeViewFeature', { featureId: check.featureId }), { code: 'FEATURE_IN_USE' });
  assert.equal((await details(fromViewId)).view.features[1].state, 'ready');
  assert.deepEqual(await call('removeView', { viewId: fromViewId }), {
    viewId: fromViewId, removedFeatures: 2, removedLinks: 2,
  });
  await assert.rejects(details(fromViewId), { code: 'VIEW_NOT_FOUND' });
  assert.deepEqual((await details(toViewId)).links, [retained]);
  await call('removeViewFeature', { featureId: check.featureId });
  await call('unlinkViews', { linkId: retained.linkId });
  await assert.rejects(call('unlinkViews', { linkId: retained.linkId }), { code: 'LINK_NOT_FOUND' });
  assert.equal((await details(toViewId)).view.features.length, 1);
});

test('MCP edits a color signature, synchronizes target metadata and promotes a remaining appearance', async t => {
  const { call, add, fromViewId, details } = await fixture(t);
  const { featureId } = await add(fromViewId);
  const first = await add(fromViewId, { variantOf: featureId });
  const second = await add(fromViewId, { variantOf: featureId });
  const tools = new Map(createMcpTools({ view: call }, {}).map(tool => [tool.name, tool]));
  const changed = await tools.get('update_view_feature').handler({
    featureId, targetId: 'switch', state: 'on', params: { color: '#000000', threshold: 0.85 },
  });
  assert.equal(changed.structuredContent.params.color, '#000000');
  const tested = await call('testViewFeature', { featureId, frameRef: 'test' }, context);
  assert.equal(tested.status, 'miss');
  await assert.rejects(call('updateViewFeature', { featureId, params: { colorWeight: 1 } }), { code: 'INVALID_ARGUMENT' });
  const removed = await tools.get('remove_view_feature').handler({ featureId });
  assert.equal(removed.structuredContent.promotedFeatureId, first.featureId);
  const { view } = await details(fromViewId);
  assert.deepEqual(view.features.map(f => [f.featureId, f.targetId, f.state, f.variantOf]), [
    [first.featureId, 'switch', 'on', undefined], [second.featureId, 'switch', 'on', first.featureId],
  ]);
  await call('updateViewFeature', { featureId: second.featureId, targetId: null });
  assert.deepEqual((await details(fromViewId)).view.targets, []);
});

test('a late extraction cannot recreate an orphan after its parent disappears', async t => {
  const { call, add, fromViewId, details } = await fixture(t);
  const { featureId } = await add(fromViewId);
  const reading = Promise.withResolvers();
  const sample = Promise.withResolvers();
  const pending = call('addViewFeatureVariant', { featureId, frameRef: 'test' }, {
    readFrame: () => { reading.resolve(); return sample.promise; },
  });
  await reading.promise;
  await call('removeViewFeature', { featureId });
  sample.resolve(frame);
  await assert.rejects(pending, { code: 'INVALID_ARGUMENT' });
  assert.deepEqual((await details(fromViewId)).view.features, []);
});

test('edits preserve extracted template data and reject settings that require missing colors', async t => {
  const { call, fromViewId, details } = await fixture(t);
  const data = Buffer.from(frame.data);
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < 16; x++) data.set([20, 80, 150], 4 * (y * frame.width + x));
  }
  const save = colorWeight => call('createViewFeature', {
    viewId: fromViewId, frameRef: 'sample',
    feature: { kind: 'template', region, params: { colorWeight } },
  }, { readFrame: async () => ({ ...frame, data }) });
  const mono = await save(0);
  await assert.rejects(call('updateViewFeature', {
    featureId: mono.featureId, role: 'required', params: { colorWeight: 0.5 },
  }), { code: 'REEXTRACTION_REQUIRED' });
  assert.equal((await details(fromViewId)).view.features[0].role, 'draft');
  const { featureId } = await save(0.25);
  const updated = await call('updateViewFeature', { featureId, params: { colorWeight: 0.5 } });
  assert.equal(updated.params.colorWeight, 0.5);
});
