'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { requestCapture } = require('../../desktop/electron/capture.cjs');

function channel() {
  const ipc = new EventEmitter();
  const target = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  const capture = request => requestCapture(target, request, { ipc });
  const reply = (id, result) => ipc.emit('capture-result', { sender: target, senderFrame: target.mainFrame }, id, result);
  return { target, capture, reply };
}

test('polling waits for a newer frame without allocating a canvas or reading stale pixels', async () => {
  const { target, capture, reply } = channel();
  const source = { width: 2, height: 1, hidden: false };
  const session = { id: -3, frameNumber: 8, frameCapturedAt: 100 };
  const draws = [];
  const document = {
    querySelector: () => source,
    createElement() {
      draws.push('create');
      return { getContext: () => ({
        drawImage() { draws.push('draw'); },
        getImageData() { draws.push('read'); return { data: new Uint8ClampedArray(8) }; },
      }) };
    },
  };
  const tablet = {
    captureRequest(handler) { target.send = (_, payload) => handler(payload); },
    captureResult: reply, captureCancel() {},
  };
  const script = readFileSync(require.resolve('../../desktop/renderer/capture-renderer.js'), 'utf8');
  runInNewContext(script, { document, tablet, session, t: text => text, AbortController, Uint8Array });
  for (const afterFrameNumber of [8, 9]) {
    assert.deepEqual(await capture({ kind: 'pixels', afterFrameNumber }),
      { unchanged: true, attempt: -3, frameId: '-3:8', capturedAt: 100 });
  }
  source.hidden = true;
  await assert.rejects(capture({ kind: 'pixels', afterFrameNumber: 8 }), /等待投屏/);
  assert.deepEqual(draws, []);
  source.hidden = false;
  session.frameNumber++;
  const updated = await capture({ kind: 'pixels', afterFrameNumber: 8 });
  assert.equal(updated.frameId, '-3:9');
  assert.equal(updated.data.byteLength, 8);
  assert.deepEqual(draws, ['create', 'draw', 'read']);
  assert.deepEqual(await capture({ kind: 'pixels' }), updated);
});

test('only pixel polling can request and receive a validated unchanged marker', async () => {
  const { target, capture, reply } = channel();
  const valid = { unchanged: true, attempt: 3, frameId: '3:12', capturedAt: 100 };
  const pixels = { kind: 'pixels', afterFrameNumber: 12 };
  target.send = (_, { id }) => reply(id, valid);
  for (const afterFrameNumber of [0, -1, 1.1, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(capture({ kind: 'pixels', afterFrameNumber }), /正整数帧号/);
  }
  for (const kind of ['frame', 'video']) {
    await assert.rejects(capture({ kind, durationSeconds: 1, afterFrameNumber: 12 }), /像素采集/);
    await assert.rejects(capture({ kind, durationSeconds: 1 }), /无效/);
  }
  await assert.rejects(capture({ kind: 'pixels' }), /无效/);
  for (const invalid of [
    { unchanged: 1 }, { frameId: '3:13' }, { frameId: '4:12' }, { frameId: '3:0' },
    { frameId: '3:1.5' }, { frameId: '3:01' }, { frameId: '3:1:2' }, { frameId: undefined },
    { attempt: '3' }, { capturedAt: NaN }, { data: new Uint8Array(4) },
  ]) {
    target.send = (_, { id }) => reply(id, { ...valid, ...invalid });
    await assert.rejects(capture(pixels), /无效/);
  }
});
