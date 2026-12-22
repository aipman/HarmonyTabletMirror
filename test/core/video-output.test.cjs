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
