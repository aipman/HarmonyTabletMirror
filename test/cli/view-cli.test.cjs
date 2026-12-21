'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('CLI uses the desktop service with its own local authorization and preserves view IDs', async t => {
  const { startViewCli } = require('../../desktop/cli/view-cli-server.cjs');
  const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');
  const { createViewService } = require('../../desktop/core/views/view-service.cjs');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-cli-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = createViewService({});
  const { viewId } = await service.call('createView', { appId: 'game', name: 'Daily' });
  const server = await startViewCli({ directory, call: service.call, capture: async () => ({ frameRef: 'frame:local' }) });
  t.after(async () => {
    await server.close();
    await service.close();
  });
  const request = (command, args = {}) => callViewCli(directory, command, args);
  const { groupId } = await request('create_view_group', { appId: 'game', name: 'Tasks' });
  await request('move_view', { groupId, viewId });
  const local = await service.call('getViewDetails', { viewId });
  assert.equal(local.view.groupId, groupId);
  assert.equal((await request('capture_view_reference')).frameRef, 'frame:local');
  const response = await fetch(server.url, { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
});
