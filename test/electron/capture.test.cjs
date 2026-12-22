const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { requestCapture } = require('../../desktop/electron/capture.cjs');

class Renderer extends EventEmitter {
  constructor() {
    super();
    this.mainFrame = {};
    this.messages = [];
  }

  isDestroyed() { return false; }

  send(...args) {
    this.messages.push(args);
  }
}

const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const frame = { mime: 'image/png', width: 300, height: 400, data: png };

test('accepts only normalized in-frame viewport metadata for screenshots', async () => {
  const ipc = new EventEmitter();
  const target = new Renderer();
  function reply(viewport) {
    const pending = requestCapture(target, { kind: 'frame' }, { ipc });
    const { id } = target.messages.at(-1)[1];
    ipc.emit('capture-result', { sender: target, senderFrame: target.mainFrame }, id, { ...frame, viewport });
    return pending;
  }
  const viewport = { x: 0.25, y: 0, width: 0.5, height: 1 };
  assert.deepEqual((await reply(viewport)).viewport, viewport);
  assert.equal('viewport' in await reply(undefined), false);
  for (const invalid of [null, { ...viewport, x: -0.01 }, { ...viewport, width: 0 },
    { ...viewport, height: Infinity }, { ...viewport, y: 0.1 }, { ...viewport, x: '0.2' }]) {
    await assert.rejects(reply(invalid), /无效/);
  }
});

test('validates capture requests before doing any work in the renderer', async () => {
  const target = new Renderer();
  const ipc = new EventEmitter();
  await assert.rejects(requestCapture(target, { kind: 'frame', quality: 'raw' }, { ipc }), /画质/);
  await assert.rejects(requestCapture(target, { kind: 'video', durationSeconds: 61 }, { ipc }), /60/);
  await assert.rejects(requestCapture(target, { kind: 'video', durationSeconds: 2, includeAudio: 1 }, { ipc }), /includeAudio/);
  await assert.rejects(requestCapture(target, { kind: 'frame', includeAudio: true }, { ipc }), /includeAudio/);
  await assert.rejects(requestCapture(target, { kind: 'video', durationSeconds: '2' }, { ipc }), /秒/);
  assert.deepEqual(target.messages, []);
});

test('captures the main frame and ignores replies from another web contents or frame', async () => {
  const target = new Renderer();
  const ipc = new EventEmitter();
  const reply = requestCapture(target, { kind: 'frame', grayscale: true }, { ipc });
  const [channel, payload] = target.messages[0];
  assert.equal(channel, 'capture-request');
  assert.deepEqual(payload.request, { kind: 'frame', quality: 'original', grayscale: true });

  ipc.emit('capture-result', { sender: new Renderer(), senderFrame: target.mainFrame }, payload.id, { error: 'wrong sender' });
  ipc.emit('capture-result', { sender: target, senderFrame: {} }, payload.id, { error: 'wrong frame' });
  ipc.emit('capture-result', { sender: target, senderFrame: target.mainFrame }, 'wrong id', { error: 'wrong id' });
  ipc.emit('capture-result', { sender: target, senderFrame: target.mainFrame }, payload.id, frame);
  const result = await reply;
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(result.data, Buffer.from(png));
  assert.equal(ipc.listenerCount('capture-result'), 0);
});

test('cancels recording and releases its slot after abort or renderer loss', async () => {
  const target = new Renderer();
  const ipc = new EventEmitter();
  const signal = new AbortController();
  const request = { kind: 'video', durationSeconds: 2 };
  const first = requestCapture(target, request, { ipc, signal: signal.signal });
  await assert.rejects(requestCapture(target, request, { ipc }), /进行中/);
  const id = target.messages[0][1].id;
  const canceled = assert.rejects(first, /取消/);
  signal.abort();
  await canceled;
  assert.deepEqual(target.messages[1], ['capture-cancel', id]);

  const second = requestCapture(target, request, { ipc });
  const exited = assert.rejects(second, /已关闭/);
  target.emit('render-process-gone');
  await exited;
  assert.equal(ipc.listenerCount('capture-result'), 0);
});
