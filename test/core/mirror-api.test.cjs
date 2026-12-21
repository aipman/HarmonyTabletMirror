'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');

test('a headless client and MCP share view data, frame coordinates, recognition and session settings', async t => {
  const frame = new PNG({ width: 80, height: 40 });
  frame.data.fill(255);
  const active = { id: 'tablet', screen: {}, attempt: 7, viewSessionId: 'test', screenId: 'landscape',
    keepAwake: { setEnabled: async enabled => ({ enabled, status: enabled ? 'enabled' : 'disabled' }) } };
  const api = createMirrorApi({
    currentSession: () => active,
    listDevices: async () => [{ id: 'tablet' }],
    requestCapture: async ({ kind }) => ({
      data: kind === 'pixels' ? frame.data : PNG.sync.write(frame), frameId: '7:42', attempt: 7,
      mime: kind === 'pixels' ? 'image/rgba' : 'image/png', width: 80, height: 40,
    }),
  });
  t.after(() => api.close());
  const tools = new Map(createMcpTools(api, {}).map(tool => [tool.name, tool]));
  const viaMcp = async (name, args) => {
    const { ok, message, ...data } = (await tools.get(name).handler(args)).structuredContent;
    assert.equal(ok, true, message);
    return data;
  };
  assert.deepEqual(await viaMcp('list_devices'), await api.listDevices());
  const { frameRef } = await api.captureReference();
  const { viewId } = await viaMcp('create_view', { appId: 'demo', name: 'Menu' });
  const feature = { kind: 'color', role: 'required', region: { x: 0.1, y: 0.2, width: 0.25, height: 0.5 } };
  await api.view('createViewFeature', { frameRef, viewId, feature });
  const result = await viaMcp('recognize_view', { appId: 'demo' });
  const direct = await api.view('recognizeView', { appId: 'demo' });
  assert.equal(result.viewId, viewId);
  assert.deepEqual(result.matches, direct.matches);
  assert.deepEqual(result.bounds, feature.region);
  assert.equal(result.frameId, 'test:42');
  assert.deepEqual(await viaMcp('set_keep_awake', { enabled: false }), await api.setKeepAwake(false));
  await assert.rejects(api.setKeepAwake(true, undefined, 6), { code: 'NO_ACTIVE_SESSION' });
});

test('a frame from the previous device orientation cannot be used after an asynchronous capture', async t => {
  const active = { id: 'tablet', screen: {}, attempt: 4, screenId: 'before', viewSessionId: 'test' };
  const api = createMirrorApi({
    currentSession: () => active,
    requestCapture: async () => {
      active.screenId = 'after';
      return { attempt: 4, frameId: '4:55' };
    },
  });
  t.after(() => api.close());
  await assert.rejects(api.captureReference(), { code: 'SESSION_CHANGED' });
});
