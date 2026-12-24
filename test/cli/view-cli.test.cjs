'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');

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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-testing-output-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const server = await startViewCli({
    directory,
    videoOutput(name, args, { signal }) {
      assert.ok(signal instanceof AbortSignal);
      if (name.startsWith('videoOutputObs') && args.obsPort === undefined) return { supported: false, state: 'password_required' };
      return { name, args };
    },
  });
  t.after(() => server.close());
  assert.match(help, /mpegts/);
  assert.match(help, /"pureMode":false/);
  assert.match(help, /"obsPort":4455/);
  assert.match(help, /record_video/);
  assert.match(help, /audioAvailable=true/);
  assert.match(help, /"volume":55,"muted":false/);
  const options = {
    videoOutputStart: { deviceId: 'USB-12', port: 38888, pureMode: true, includeAudio: true },
    videoOutputSetMonitor: { volume: 55, muted: true },
    videoOutputSetPureMode: { pureMode: false },
    videoOutputObsDetect: { obsPort: 4455 },
    videoOutputObsConnect: { deviceId: 'USB-12', obsPort: 4456, port: 38888, includeAudio: true },
  };
  for (const [command, name] of videoOutputTools) {
    assert.ok(help.includes(command));
    const args = options[name] ?? {};
    assert.deepEqual(await callViewCli(directory, command, args), { name, args });
  }
  assert.deepEqual((await callViewCli(directory, 'video_output_start')).args, {});
  for (const options of [{}, { volume: -1 }, { volume: 101 }, { muted: 'true' }]) {
    await assert.rejects(callViewCli(directory, 'video_output_set_monitor', options), { code: 'INVALID_ARGUMENT' });
  }
  for (const options of [{ volume: 0 }, { volume: 100 }, { muted: false }]) {
    assert.deepEqual((await callViewCli(directory, 'video_output_set_monitor', options)).args, options);
  }
  for (const command of ['video_output_obs_detect', 'video_output_obs_connect']) {
    await assert.rejects(callViewCli(directory, command, { password: 'rejected' }), { code: 'INVALID_ARGUMENT' });
  }
  const invoke = command => promisify(execFile)(process.execPath, [client, '--profile', directory, command]);
  const probe = JSON.parse((await invoke('video_output_obs_detect')).stdout);
  assert.equal(probe.state, 'password_required');
  assert.match(probe.message, /桌面端/);
  await assert.rejects(invoke('video_output_obs_connect'), error =>
    error.code === 1 && JSON.parse(error.stdout).state === 'password_required');
  await assert.rejects(callViewCli(directory, 'video_output_unknown'), { code: 'INVALID_ARGUMENT' });
});

test('CLI saves binary WebM locally, defaults to silent compressed video and never sends the path', async t => {
  const { startViewCli, portFile } = require('../../desktop/cli/view-cli-server.cjs');
  const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-testing-record-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls = [];
  const data = Buffer.alloc(250_000, 0xf8);
  const server = await startViewCli({
    directory,
    async recordVideo(options, signal) {
      assert.ok(signal instanceof AbortSignal);
      calls.push(options);
      return { data, mime: 'video/webm' };
    },
  });
  t.after(() => server.close());
  const client = require.resolve('../../desktop/cli/view-cli-client.cjs');
  const file = '投屏 sample.webm';
  const { stdout } = await promisify(execFile)(process.execPath, [
    client, '--profile', directory, 'record_video', JSON.stringify({ file, durationSeconds: 1 }),
  ], { cwd: directory });
  const defaults = { durationSeconds: 1, includeAudio: false, quality: 'compressed', grayscale: false };
  assert.deepEqual(calls, [defaults]);
  const target = path.join(directory, file);
  assert.deepEqual(JSON.parse(stdout), { file: target, mime: 'video/webm', bytes: data.length, ...defaults });
  assert.deepEqual(await fs.readFile(target), data);
  const options = { durationSeconds: 60, quality: 'original', grayscale: true, includeAudio: true };
  const result = await callViewCli(directory, 'record_video', { file: path.join(directory, 'audio.webm'), ...options });
  assert.deepEqual(calls[1], options);
  assert.equal(result.includeAudio, true);
  await assert.rejects(callViewCli(directory, 'record_video', { file: target, ...options }), { code: 'EEXIST' });
  for (const bad of [{ file: '' }, { durationSeconds: 0 }, { durationSeconds: 61 }, { includeAudio: 1 },
    { quality: 'high' }, { grayscale: 'on' }, { kind: 'frame' }]) {
    await assert.rejects(callViewCli(directory, 'record_video', { file: target, ...options, ...bad }), { code: 'INVALID_ARGUMENT' });
  }
  const { token } = JSON.parse(await fs.readFile(path.join(directory, portFile), 'utf8'));
  const rejected = await fetch(server.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ command: 'record_video', args: { file, ...options } }),
  });
  assert.equal((await rejected.json()).code, 'INVALID_ARGUMENT');
  assert.equal(calls.length, 2);
});

test('CLI rejects capture errors, invalid media, oversize recordings and concurrent destination creation', async t => {
  const { startViewCli, maxVideoBytes } = require('../../desktop/cli/view-cli-server.cjs');
  const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-testing-record-fail-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'capture.webm');
  const server = await startViewCli({
    directory,
    async recordVideo({ durationSeconds }) {
      if (durationSeconds === 1) throw Object.assign(new Error('preview paused'), { code: 'PREVIEW_PAUSED' });
      if (durationSeconds === 2) return { data: Buffer.from([1]), mime: 'image/jpeg' };
      if (durationSeconds === 3) return { data: Buffer.alloc(0), mime: 'video/webm' };
      if (durationSeconds === 4) return { data: Buffer.allocUnsafe(maxVideoBytes + 1), mime: 'video/webm' };
      await fs.writeFile(file, 'kept');
      return { data: Buffer.from([1]), mime: 'video/webm' };
    },
  });
  t.after(() => server.close());
  const record = durationSeconds => callViewCli(directory, 'record_video', { file, durationSeconds });
  await assert.rejects(record(1), { code: 'PREVIEW_PAUSED' });
  for (const seconds of [2, 3, 4]) await assert.rejects(record(seconds), { code: 'INVALID_CAPTURE' });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await assert.rejects(record(5), { code: 'EEXIST' });
  assert.equal(await fs.readFile(file, 'utf8'), 'kept');
});
