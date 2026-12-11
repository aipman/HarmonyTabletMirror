'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const region = { x: 0.1, y: 0.2, width: 0.15, height: 0.2 };
const searchRegion = { x: 0, y: 0, width: 1, height: 1 };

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
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'views.json');
  const reference = frame(10, 'reference');
  let live = frame(58, 'live');
  const options = { file, capture: async () => live };
  const service = createViewService(options);
  t.after(() => service.close());
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Daily' });
  const feature = {
    region, searchRegion, kind: 'color', params: { color: '#f00000' }, role: 'required',
  };
  const context = { readFrame: async () => reference };
  await service.call('createViewFeature', { viewId, frameRef: 'reference', feature }, context);
  await service.call('createViewFeature', {
    viewId, frameRef: 'reference', feature: { ...feature, targetId: 'claim', state: 'ready' },
  }, context);
  const reopened = createViewService(options);
  t.after(() => reopened.close());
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
