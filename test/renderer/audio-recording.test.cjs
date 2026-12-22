'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const source = readFileSync(require.resolve('../../desktop/renderer/capture-renderer.js'), 'utf8');

function setup({ audio = true, opus = true, fail = false } = {}) {
  const callbacks = {};
  const replies = [];
  const tracks = [];
  const track = kind => ({ kind, readyState: 'live', stop() { this.readyState = 'ended'; } });
  const stream = { getTracks: () => tracks, addTrack: item => tracks.push(item) };
  const playback = audio ? { record() {
    const input = track('audio');
    return { track: input, close: () => input.stop() };
  } } : null;
  class MediaRecorder extends EventTarget {
    static isTypeSupported(format) { return opus || !format.includes('opus'); }
    constructor(stream, config) {
      super();
      if (fail) throw new Error('encoder failed');
      callbacks.config = config;
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['encoded']) }));
        this.dispatchEvent(new Event('stop'));
      });
    }
  }
  const tablet = {
    captureRequest(fn) { callbacks.start = includeAudio => fn({ id: 'record',
      request: { kind: 'video', durationSeconds: 5, includeAudio } }); },
    captureCancel(fn) { callbacks.cancel = () => fn('record'); },
    captureResult(_, result) { replies.push(result); },
  };
  const document = {
    querySelector: () => ({ width: 1920, height: 1080, hidden: false }),
    createElement: () => ({ getContext: () => ({ drawImage() {} }),
      captureStream() { stream.addTrack(track('video')); return stream; } }),
  };
  runInNewContext(source, {
    tablet, document, MediaRecorder, Blob, AbortController, session: { id: 1, playback },
    t: text => text, setInterval(fn) { callbacks.tick = fn; }, setTimeout(fn) { callbacks.end = fn; },
    clearInterval() {}, clearTimeout() {},
  });
  return { callbacks, replies, tracks };
}

test('recordings add Opus only when explicitly requested and always release their tracks', async () => {
  for (const include of [true, false, undefined]) {
    const { callbacks, tracks, replies } = setup();
    const pending = callbacks.start(include);
    assert.equal(callbacks.config.mimeType, 'video/webm;codecs=vp8' + (include ? ',opus' : ''));
    assert.deepEqual(tracks.map(item => item.kind), include ? ['video', 'audio'] : ['video']);
    callbacks.end();
    await pending;
    assert.equal(replies[0].mime, 'video/webm');
    assert.ok(tracks.every(item => item.readyState === 'ended'));
  }
});

test('explicit audio capture fails visibly on missing audio or an unsupported or broken encoder', async () => {
  for (const [options, expected] of [[{ audio: false }, /采集设备内部声音/], [{ opus: false }, /WebM/], [{ fail: true }, /encoder failed/]]) {
    const { callbacks, tracks, replies } = setup(options);
    await callbacks.start(true);
    assert.match(replies[0].error, expected);
    assert.ok(tracks.every(item => item.readyState === 'ended'));
  }
});

test('an ended audio track and a canceled request cannot return a stale recording', async () => {
  for (const cancel of [false, true]) {
    const { callbacks, tracks, replies } = setup();
    const pending = callbacks.start(true);
    if (cancel) callbacks.cancel();
    else {
      tracks[1].stop();
      callbacks.tick();
    }
    await pending;
    if (cancel) assert.equal(replies.length, 0);
    else assert.match(replies[0].error, /设备音频/);
    assert.ok(tracks.every(item => item.readyState === 'ended'));
  }
});
