'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { createVideoOutputService } = require('../../desktop/core/video-output/video-output-service.cjs');

async function fixture(t) {
  const free = net.createServer();
  free.listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  await new Promise(resolve => free.close(resolve));
  const session = { screen: { width: 1920, height: 1280 }, screenId: 'a', attempt: 9, id: 'USB-12' };
  const writes = [];
  const inputs = [];
  const sceneItems = [];
  const replies = {
    GetInputKindList: { inputKinds: ['ffmpeg_source'] },
    GetCurrentProgramScene: { currentProgramSceneName: 'Studio' },
    GetInputList: { inputs }, GetInputSettings: {}, GetSceneItemList: { sceneItems },
    GetVideoSettings: { baseWidth: 1920, baseHeight: 1080 },
    GetStreamStatus: { outputActive: false }, GetRecordStatus: { outputActive: false },
    GetVirtualCamStatus: { outputActive: false }, GetReplayBufferStatus: { outputActive: false },
    CreateInput: { sceneItemId: 41 }, CreateSceneItem: { sceneItemId: 42 }, SetSceneItemTransform: {},
  };
  const availableRequests = Object.keys(replies);
  const service = createVideoOutputService({
    currentSession: () => session,
    async openObs({ obsPort, password }) {
      assert.equal(obsPort, 4455);
      if (!password) throw Object.assign(new Error('hidden'), { state: 'password_required' });
      return {
        async request(name, args) {
          if (name === 'GetVersion') return { availableRequests, obsVersion: '33.0.1' };
          if (!name.startsWith('Get')) writes.push([name, args]);
          if (typeof replies[name] === 'function') return replies[name]();
          return replies[name];
        },
        close() {},
      };
    },
  });
  t.after(service.close);
  service.onDeviceEvent('video', { attempt: 9,
    packet: { data: Buffer.from('0000016742001e00000168ce06', 'hex'), pts: 0 } });
  const context = { obsPassword: 'only-on-desktop' };
  const attach = args => service.call('videoOutputObsConnect', { port, ...args }, context);
  const detect = () => service.call('videoOutputObsDetect', {}, context);
  const status = () => service.call('videoOutputStatus');
  return { port, session, replies, service, writes, inputs, sceneItems, attach, detect, status };
}

test('detection is read-only and one-click setup only fits a new media source', async t => {
  const { service, port, writes, inputs, sceneItems, replies, attach, detect, status } = await fixture(t);
  await assert.rejects(service.call('videoOutputObsDetect', { password: 'not-allowed' }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await service.call('videoOutputObsDetect')).state, 'password_required');
  replies.GetReplayBufferStatus = () => { throw Object.assign(new Error(), { requestCode: 604 }); };
  assert.equal((await detect()).state, 'ready');
  assert.equal((await status()).enabled, false);
  assert.equal(writes.length, 0);
  const info = await attach({ pureMode: true });
  assert.equal(info.created, true);
  assert.equal(info.state, 'connected');
  assert.ok((await status()).pureMode);
  assert.deepEqual(writes.map(([name]) => name), ['CreateInput', 'SetSceneItemTransform']);
  const [, created] = writes[0];
  assert.equal(created.inputName, 'Vibe Testing (' + port + ')');
  assert.equal(created.inputKind, 'ffmpeg_source');
  assert.equal(created.inputSettings.input, 'tcp://127.0.0.1:' + port);
  assert.equal(created.inputSettings.input_format, 'mpegts');
  assert.equal(created.inputSettings.is_local_file, false);
  assert.equal(created.sceneName, 'Studio');
  assert.equal(writes[1][1].sceneItemTransform.boundsWidth, 1920);
  assert.equal(writes[1][1].sceneItemId, 41);
  assert.ok(!JSON.stringify([info, writes]).includes('only-on-desktop'));
  inputs.push(created);
  replies.GetInputSettings = created;
  sceneItems.push({ sourceName: created.inputName, sceneItemEnabled: true });
  assert.equal((await attach()).created, false);
  assert.equal(writes.length, 2);
  sceneItems.pop();
  await attach();
  assert.equal(writes[2][0], 'CreateSceneItem');
  assert.equal(writes[3][1].sceneItemId, 42);
});

test('one-click audio uses the default media probe and requires device audio before editing OBS', async t => {
  const { session, attach, writes, status } = await fixture(t);
  await assert.rejects(attach({ includeAudio: true }), { code: 'UNSUPPORTED_DEVICE' });
  assert.equal(writes.length, 0);
  session.screen.audio = true;
  assert.equal((await attach({ includeAudio: true })).state, 'connected');
  assert.equal(writes[0][1].inputSettings.ffmpeg_options, undefined);
  assert.equal((await status()).audio, true);
});

test('an existing FramePilot source keeps its name, layout and single connection', async t => {
  const { port, writes, inputs, sceneItems, replies, attach } = await fixture(t);
  const inputName = 'FramePilot (' + port + ')';
  inputs.push({ inputName, inputKind: 'ffmpeg_source' });
  replies.GetInputSettings = { inputSettings: {
    input: 'tcp://127.0.0.1:' + port, input_format: 'mpegts', is_local_file: false,
  } };
  sceneItems.push({ sourceName: inputName, sceneItemEnabled: true });
  const result = await attach();
  assert.equal(result.inputName, inputName);
  assert.equal(result.created, false);
  assert.deepEqual(writes, []);
});

test('unsafe or unsupported OBS state leaves the scene untouched and output off', async t => {
  const { replies, port, inputs, attach, status, writes } = await fixture(t);
  replies.GetStreamStatus.outputActive = true;
  assert.equal((await attach()).state, 'busy');
  replies.GetStreamStatus.outputActive = false;
  await assert.rejects(attach({ deviceId: 'other' }), { code: 'SESSION_CHANGED' });
  inputs.push({ inputName: 'FramePilot (' + port + ')', inputKind: 'ffmpeg_source' });
  replies.GetInputSettings = { inputSettings: { input: 'another source' } };
  assert.equal((await attach()).state, 'source_conflict');
  replies.GetInputKindList.inputKinds = [];
  assert.equal((await attach()).state, 'unsupported');
  assert.equal(writes.length, 0);
  assert.equal((await status()).enabled, false);
});

test('failed setup rolls back its own listener and preserves a pre-existing output', async t => {
  const { service, port, attach, status, replies } = await fixture(t);
  replies.CreateInput = () => { throw new Error('do not echo this into the log'); };
  const failure = await attach();
  assert.equal(failure.state, 'failed');
  assert.doesNotMatch(JSON.stringify(failure), /echo/);
  assert.equal((await status()).enabled, false);
  await service.call('videoOutputStart', { port });
  assert.equal((await attach({ pureMode: true })).state, 'failed');
  assert.equal((await status()).enabled, true);
  assert.equal((await status()).pureMode, false);
});

test('stopping during OBS checks cancels setup before creating a source', async t => {
  const { service, replies, attach, status, writes } = await fixture(t);
  const pause = Promise.withResolvers();
  replies.GetInputKindList = () => pause.promise;
  const call = attach();
  await service.call('videoOutputStop');
  pause.resolve({ inputKinds: ['ffmpeg_source'] });
  await assert.rejects(call, { code: 'CANCELLED' });
  assert.equal((await status()).enabled, false);
  assert.equal(writes.length, 0);
});
