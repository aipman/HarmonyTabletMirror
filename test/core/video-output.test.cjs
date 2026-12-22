'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once, EventEmitter } = require('node:events');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { createVideoOutputService } = require('../../desktop/core/video-output/video-output-service.cjs');

const config = Buffer.from('000000016742001e00000168ce06', 'hex');
const key = Buffer.from('00000165805678', 'hex');
const delta = Buffer.from('0000014180abcd', 'hex');
const session = () => ({ id: 'tablet', screen: { width: 640, height: 360 }, screenId: 'one', attempt: 1 });
const host = '127.0.0.1';

async function reserve() {
  const server = net.createServer();
  server.listen(0, host);
  await once(server, 'listening');
  return { port: server.address().port, release: () => new Promise(resolve => server.close(resolve)) };
}

async function fixture(t) {
  const { port, release } = await reserve();
  await release();
  const active = session();
  const changes = [];
  const service = createVideoOutputService({
    currentSession: () => active, onChanged: status => changes.push(status),
  });
  t.after(service.close);
  function video(data, pts = 0, attempt = 1) {
    service.onDeviceEvent('video', { attempt, packet: { data, pts } });
  }
  const start = () => service.call('videoOutputStart', { port, deviceId: 'tablet' });
  const status = () => service.call('videoOutputStatus');
  async function connect() {
    const socket = net.connect({ host, port });
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    return socket;
  }
  return { ...service, active, changes, video, start, status, connect, port };
}

test('local output validates device, port and H.264 availability and recovers after a failed bind', async t => {
  const { call, start, video, port, status } = await fixture(t);
  assert.equal((await status()).enabled, false);
  assert.deepEqual((await call('videoOutputList')).outputs[0], {
    transport: 'tcp', host, format: 'mpegts', codec: 'h264', audio: false, defaultPort: 38766, maxClients: 4,
  });
  await assert.rejects(start(), { code: 'UNSUPPORTED_DEVICE' });
  video(config, 0, 77);
  assert.equal((await status()).available, false);
  video(config);
  for (const args of [{ port: 0 }, { port: 65536 }, { host: '0.0.0.0' }, { port: 9000.1 }]) {
    await assert.rejects(call('videoOutputStart', args), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(call('videoOutputStart', { deviceId: 'wrong' }), { code: 'SESSION_CHANGED' });
  const held = await reserve();
  try {
    await assert.rejects(call('videoOutputStart', { port: held.port }), { code: 'VIDEO_OUTPUT_BIND_FAILED' });
    assert.equal((await status()).enabled, false);
  } finally {
    await held.release();
  }
  const state = await start();
  assert.equal(state.url, 'tcp://' + host + ':' + port);
  assert.deepEqual(await start(), state);
  await assert.rejects(call('videoOutputStart', { port: port === 5555 ? 5556 : 5555 }), { code: 'BUSY' });
  assert.equal((await call('videoOutputStop')).url, null);
  assert.equal((await start()).enabled, true);
});

test('local audio, shared audio and video output have independent lifecycles', async t => {
  const { call, onDeviceEvent, status, video, start, active, port } = await fixture(t);
  video(config);
  const options = { port, includeAudio: true };
  await assert.rejects(call('videoOutputStart', options), { code: 'UNSUPPORTED_DEVICE' });
  assert.equal((await status()).enabled, false);
  active.screen.audio = true;
  const pcm = { data: Buffer.alloc(3840), pts: 20000 };
  onDeviceEvent('audio', { attempt: 2, packet: pcm });
  onDeviceEvent('audio', { attempt: 1, packet: { ...pcm, data: Buffer.alloc(3) } });
  assert.equal((await status()).audioReceived, false);
  await assert.rejects(call('videoOutputAudioWaveform'), { code: 'AUDIO_UNAVAILABLE' });
  onDeviceEvent('audio', { attempt: 1, packet: pcm });
  assert.equal((await status()).audioReceived, true);
  assert.equal((await call('videoOutputAudioWaveform')).left.length, 120);
  for (const args of [{}, { volume: -1 }, { volume: 11.5 }, { volume: 101 }, { muted: 1 }]) {
    await assert.rejects(call('videoOutputSetMonitor', args), { code: 'INVALID_ARGUMENT' });
  }
  await call('videoOutputSetMonitor', { volume: 25 });
  const state = await call('videoOutputSetMonitor', { muted: true });
  assert.equal(state.monitorVolume, 25);
  assert.equal(state.monitorMuted, true);
  assert.equal(state.enabled, false);
  assert.equal((await start()).audio, false);
  await assert.rejects(call('videoOutputStart', options), { code: 'BUSY' });
  await call('videoOutputStop');
  const shared = await call('videoOutputStart', options);
  assert.equal(shared.audio, true);
  assert.equal(shared.sampleRate, 48000);
  assert.equal(shared.channels, 2);
  assert.equal((await start()).audio, true);
  await assert.rejects(call('videoOutputStart', { includeAudio: false }), { code: 'BUSY' });
  video(key, 100);
  onDeviceEvent('audio', { attempt: 1, packet: pcm });
  assert.equal((await call('videoOutputSetPureMode', { pureMode: true })).audio, true);
  await assert.rejects(call('videoOutputAudioWaveform'), { code: 'PREVIEW_PAUSED' });
  const stopped = await call('videoOutputStop');
  assert.equal(stopped.audio, false);
  assert.equal(stopped.audioAvailable, true);
  assert.equal(stopped.monitorMuted, true);
  await assert.rejects(call('videoOutputAudioWaveform'), { code: 'AUDIO_UNAVAILABLE' });
  onDeviceEvent('ended', { attempt: 1 });
  assert.equal((await status()).audioReceived, false);
  assert.equal((await status()).audioAvailable, false);
});

test('only post-start IDRs are shared, with saved parameter sets and no custom USB headers', { timeout: 5000 }, async t => {
  const { video, start, status, connect, call, changes } = await fixture(t);
  video(config);
  const secret = Buffer.from('prior-screen');
  video(Buffer.concat([key, secret]));
  await start();
  const socket = await connect();
  const received = once(socket, 'data');
  video(delta, 15);
  assert.equal((await status()).ready, false);
  video(key, 20);
  const [bytes] = await received;
  assert.equal(bytes[0], 0x47);
  assert.equal(bytes.length % 188, 0);
  assert.ok(bytes.includes(Buffer.concat([config, key])));
  assert.ok(!bytes.includes(secret) && !bytes.includes(delta));
  assert.equal((await call('videoOutputStats')).frames, 1);
  assert.equal((await status()).clients, 1);
  assert.equal((await call('videoOutputClients')).clients[0].bytesSent, bytes.length);
  assert.ok(changes.some(s => s.ready && s.clients === 1));
  const end = once(socket, 'close');
  await call('videoOutputStop');
  await end;
  assert.equal((await status()).clients, 0);
  assert.equal((await start()).ready, false);
});

test('a late receiver can read the last idle GOP and rotation drops connections and codec state', { timeout: 5000 }, async t => {
  const { active, video, start, status, connect, onDeviceEvent, changes } = await fixture(t);
  video(config);
  await start();
  video(key, 1000);
  video(delta, 1000);
  const late = await connect();
  let bytes = Buffer.alloc(0);
  while (!bytes.includes(delta)) bytes = Buffer.concat([bytes, (await once(late, 'data'))[0]]);
  assert.ok(bytes.indexOf(key) > bytes.indexOf(config) && bytes.indexOf(delta) > bytes.indexOf(key));
  const end = once(late, 'close');
  active.screenId = 'two';
  onDeviceEvent('geometry', { attempt: 1, screen: active.screen });
  assert.equal(changes.at(-1).enabled, false);
  await end;
  assert.equal((await status()).available, false);
  video(config);
  await start();
  onDeviceEvent('ended', { attempt: 2 });
  assert.ok((await status()).enabled);
  onDeviceEvent('ended', { attempt: 1 });
  assert.equal((await status()).enabled, false);
});

test('stop and cancellation racing an asynchronous bind leave no listener behind', { timeout: 5000 }, async t => {
  const { video, start, call, port, status } = await fixture(t);
  video(config);
  const pending = start();
  await call('videoOutputStop');
  await assert.rejects(pending, { code: 'CANCELLED' });
  const controller = new AbortController();
  const cancelled = call('videoOutputStart', { port }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { code: 'CANCELLED' });
  assert.equal((await status()).enabled, false);
  assert.equal((await start()).enabled, true);
});

test('a stalled receiver skips frames until the next IDR while other receivers continue', async t => {
  const { video, start, call, status } = await fixture(t);
  const server = new EventEmitter();
  server.listen = options => {
    assert.equal(options.host, host);
    setImmediate(() => server.emit('listening'));
  };
  let accept;
  t.mock.method(net, 'createServer', callback => {
    accept = callback;
    return server;
  });
  function receiver() {
    const frames = [];
    const socket = Object.assign(new EventEmitter(), {
      frames, writableLength: 0, setNoDelay() {}, write(data) { frames.push(data); }, destroy() {},
    });
    accept(socket);
    return socket;
  }
  video(config);
  await start();
  const slow = receiver();
  const normal = receiver();
  video(key);
  slow.writableLength = 1024 * 1024;
  video(delta, 33000);
  slow.writableLength = 0;
  video(delta, 66000);
  assert.equal(slow.frames.length, 1);
  video(key, 99000);
  assert.equal(normal.frames.length, 4);
  assert.equal(slow.frames.length, 2);
  assert.ok(slow.frames[1].includes(key));
  assert.equal((await status()).stats.droppedFrames, 2);
  assert.deepEqual((await call('videoOutputClients')).clients.map(c => c.droppedFrames), [2, 0]);
});

test('MCP and the desktop share one output and manual disconnect stops it even without an ended event', async t => {
  const { port, release } = await reserve();
  await release();
  let active = session();
  let emit;
  const device = {
    currentSession: () => active, actions: { disconnect() { active = null; } },
    subscribe(listener) { emit = listener; return () => { emit = null; }; }, close() {},
  };
  const api = createMirrorApi({ device });
  t.after(() => api.close());
  const tools = new Map(createMcpTools(api, {}).map(tool => [tool.name, tool]));
  const invoke = async (name, args = {}) => (await tools.get(name).handler(args)).structuredContent;
  emit('video', { attempt: 1, packet: { data: config, pts: 0 } });
  assert.equal((await invoke('video_output_start', { port })).ok, true);
  assert.equal((await api.videoOutput('videoOutputStatus')).enabled, true);
  await api.disconnect(1);
  assert.equal((await invoke('video_output_status')).enabled, false);
  await assert.rejects(api.videoOutput('videoOutputStart', { port }), { code: 'NO_ACTIVE_SESSION' });
  await api.close();
  assert.equal(emit, null);
});

test('output-only mode cancels captures and preserves the TCP connection across preview changes', { timeout: 5000 }, async t => {
  const { port, release } = await reserve();
  await release();
  const active = session();
  const gates = [];
  let emit, requests = 0;
  const device = {
    currentSession: () => active,
    subscribe(listener) { emit = listener; }, close() {},
    pausePreview(paused) { gates.push(paused); },
    requestCapture(_request, signal) {
      requests++;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))));
    },
  };
  const api = createMirrorApi({ device });
  t.after(() => api.close());
  const mode = pureMode => api.videoOutput('videoOutputSetPureMode', { pureMode });
  const video = (data, pts = 0) => emit('video', { attempt: 1, packet: { data, pts } });
  video(config);
  await assert.rejects(mode(true), { code: 'NOT_RUNNING' });
  await assert.rejects(mode(1), { code: 'INVALID_ARGUMENT' });
  const recording = assert.rejects(api.capture({ kind: 'video' }), { code: 'PREVIEW_PAUSED' });
  assert.ok((await api.videoOutput('videoOutputStart', { port, pureMode: true })).pureMode);
  await recording;
  assert.ok((await api.videoOutput('videoOutputStart')).pureMode);
  for (const kind of ['frame', 'video', 'pixels']) {
    await assert.rejects(api.capture({ kind }), { code: 'PREVIEW_PAUSED' });
  }
  assert.equal(requests, 1);
  const socket = net.connect({ port, host });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const first = once(socket, 'data');
  video(key);
  assert.ok((await first)[0].includes(key));
  const [client] = (await api.videoOutput('videoOutputClients')).clients;
  assert.equal((await mode(false)).pureMode, false);
  const next = once(socket, 'data');
  video(delta, 33333);
  assert.ok((await next)[0].includes(delta));
  assert.equal((await api.videoOutput('videoOutputClients')).clients[0].connectedAt, client.connectedAt);
  assert.equal((await mode(true)).clients, 1);
  const stopped = await api.videoOutput('videoOutputStop');
  assert.equal(stopped.pureMode, false);
  assert.deepEqual(gates, [true, false, true, false]);
});

test('idle local recovery restores just the last GOP, never forwards it to TCP or to a new session', async t => {
  const { port, release } = await reserve();
  await release();
  const active = session();
  const events = [];
  const service = createVideoOutputService({
    currentSession: () => active, replayPreview: packet => events.push(packet),
    onChanged: state => events.push(state.pureMode),
  });
  t.after(service.close);
  const video = (data, pts) => service.onDeviceEvent('video', { attempt: 1, packet: { data, pts } });
  video(config, 0);
  await service.call('videoOutputStart', { port, pureMode: true });
  video(key, 0);
  video(delta, 33333);
  video(key, 66666);
  video(delta, 99999);
  await new Promise(resolve => setTimeout(resolve, 210));
  events.length = 0;
  await service.call('videoOutputSetPureMode', { pureMode: false });
  assert.equal(events[0], false);
  assert.equal(events[1].packet.config, true);
  assert.deepEqual(events.slice(2).map(({ replay, packet }) => [replay, packet.pts]), [[true, 66666], [false, 99999]]);
  assert.equal((await service.call('videoOutputStats')).frames, 4);
  await service.call('videoOutputSetPureMode', { pureMode: true });
  events.length = 0;
  active.screenId = 'new';
  service.onDeviceEvent('geometry', { attempt: 1, screen: active.screen });
  assert.deepEqual(events, [false]);
});
