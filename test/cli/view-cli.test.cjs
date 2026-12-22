'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');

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

test('all video output commands are discoverable and reach the desktop API with the selected device', async t => {
  const { videoOutputTools } = require('../../desktop/contracts/video-output-contract.cjs');
  const { startViewCli } = require('../../desktop/cli/view-cli-server.cjs');
  const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');
  const client = require.resolve('../../desktop/cli/view-cli-client.cjs');
  const help = execFileSync(process.execPath, [client, '--help'], { encoding: 'utf8' });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-output-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const server = await startViewCli({
    directory,
    videoOutput(name, args, { signal }) {
      assert.ok(signal instanceof AbortSignal);
      return { name, args };
    },
  });
  t.after(() => server.close());
  assert.match(help, /mpegts/);
  for (const [command, name] of videoOutputTools) {
    assert.ok(help.includes(command));
    const args = name === 'videoOutputStart' ? { deviceId: 'USB-12', port: 38888 } : {};
    assert.deepEqual(await callViewCli(directory, command, args), { name, args });
  }
  await assert.rejects(callViewCli(directory, 'video_output_unknown'), { code: 'INVALID_ARGUMENT' });
});
