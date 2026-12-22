'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const script = name => readFileSync(require.resolve('../../desktop/renderer/' + name + '.js'), 'utf8');
const pcm = (pts, samples = 960) => ({ pts, data: new Uint8Array(4 * samples) });
const frame = timestamp => ({ timestamp, closed: false, close() { this.closed = true; } });

function graphNode() {
  return {
    outputs: new Set(),
    connect(node) { this.outputs.add(node); },
    disconnect(node) { if (node) this.outputs.delete(node); else this.outputs.clear(); },
  };
}

function fixture() {
  const contexts = [], paints = [], timers = new Map();
  class AudioContext {
    constructor(options) {
      Object.assign(this, { options, state: 'running', currentTime: 0, baseLatency: 0.005,
        outputLatency: 0.01, destination: {}, gains: [], sources: [] });
      contexts.push(this);
    }
    createGain() {
      const node = { ...graphNode(), gain: { value: 1, setTargetAtTime(value) { this.value = value; } } };
      this.gains.push(node);
      return node;
    }
    createBuffer(count, samples, rate) {
      const channels = Array.from({ length: count }, () => new Float32Array(samples));
      return { rate, getChannelData(index) { return channels[index]; } };
    }
    createBufferSource() {
      const node = { ...graphNode(), playbackRate: {}, start(time) { this.time = time; }, stop() { this.stopped = true; } };
      this.sources.push(node);
      return node;
    }
    createMediaStreamDestination() {
      const track = { readyState: 'live', stop() { this.readyState = 'ended'; } };
      return { stream: { getAudioTracks: () => [track] } };
    }
    async close() { this.state = 'closed'; }
  }
  const runtime = {
    AudioContext, performance: { now: () => contexts.at(-1).currentTime * 1000 },
    setTimeout(handler, delay) { timers.set(handler, delay); return handler; },
    clearTimeout(handler) { timers.delete(handler); },
  };
  runInNewContext(script('audio-playback'), runtime);
  const start = () => runtime.createAudioPlayback({
    level: 0.8, draw(picture) { paints.push(picture.timestamp); picture.close(); }, failed: assert.fail,
  });
  return { runtime, contexts, paints, timers, start };
}

test('48 kHz stereo PCM handles unaligned views and variable lengths with recording upstream of volume', () => {
  const { start, contexts } = fixture();
  const audio = start();
  const [context] = contexts;
  assert.equal(context.options.sampleRate, 48000);
  assert.equal(audio.record(), undefined);
  for (const packet of [pcm(-1), pcm(0, 0), pcm(0, 16385), { pts: 0, data: new Uint8Array(3) }]) audio.push(packet);
  assert.equal(context.sources.length, 0);
  const data = Uint8Array.of(99, 0x00, 0x80, 0xff, 0x7f, 0x00, 0x40, 0x00, 0xc0).subarray(1);
  audio.push({ pts: 0, data });
  audio.push(pcm(42, 16384));
  assert.equal(context.sources.length, 2);
  const [first, second] = context.sources;
  assert.equal(first.buffer.rate, 48000);
  assert.deepEqual([...first.buffer.getChannelData(0)], [-1, 0.5]);
  assert.deepEqual([...first.buffer.getChannelData(1)], [32767 / 32768, -0.5]);
  assert.equal(second.buffer.getChannelData(0).length, 16384);
  const [mix, monitor] = context.gains;
  assert.equal(monitor.gain.value, 0.8);
  assert.ok(first.outputs.has(mix) && mix.outputs.has(monitor) && monitor.outputs.has(context.destination));
  audio.setVolume(0);
  const capture = audio.record();
  assert.equal(monitor.gain.value, 0);
  assert.equal(mix.gain.value, 1);
  assert.equal(mix.outputs.size, 2);
  assert.ok([...mix.outputs].some(node => node.stream?.getAudioTracks()[0] === capture.track));
  capture.close();
  assert.equal(mix.outputs.size, 1);
  assert.equal(capture.track.readyState, 'ended');
  const fresh = audio.record();
  first.onended();
  assert.equal(first.outputs.size, 0);
  audio.close();
  audio.close();
  assert.equal(fresh.track.readyState, 'ended');
  assert.equal(second.stopped, true);
  assert.equal(context.state, 'closed');
});

test('shared device timestamps bound picture buffering, close obsolete frames and fall back immediately on silence', () => {
  const { start, contexts, paints, timers } = fixture();
  const audio = start();
  const [context] = contexts;
  audio.present(frame(0));
  assert.deepEqual(paints, [0]);
  audio.push(pcm(1000000));
  const batch = Array.from({ length: 7 }, (_, i) => frame(1000000 + 5000 * i));
  for (const picture of batch) audio.present(picture);
  assert.equal(timers.size, 1);
  const [handler, delay] = [...timers][0];
  assert.ok(Math.abs(delay - 39) < 0.001);
  assert.equal(batch.filter(item => !item.closed).length, 4);
  context.currentTime = 0.1;
  timers.delete(handler);
  handler();
  assert.deepEqual(paints, [0, 1030000]);
  assert.ok(batch.every(item => item.closed));
  audio.present(frame(1100000));
  assert.equal(paints.at(-1), 1100000);
  audio.push(pcm(1100000));
  const pending = frame(1110000);
  audio.present(pending);
  audio.present(frame(3000000));
  assert.equal(pending.closed, true);
  assert.equal(timers.size, 0);
  assert.equal(paints.at(-1), 3000000);
  const last = frame(1120000);
  audio.present(last);
  audio.close();
  assert.equal(last.closed, true);
  assert.equal(timers.size, 0);
});

test('a drifting clock and a renderer stall do not accumulate playback delay or replay stale packets', () => {
  const { start, contexts } = fixture();
  const audio = start();
  const [context] = contexts;
  for (let i = 0; i < 3000; i++) {
    context.currentTime = i * 0.01998;
    audio.push(pcm(2000000 + i * 20000));
    const node = context.sources.at(-1);
    assert.ok(node.time - context.currentTime > 0.002 && node.time - context.currentTime < 0.055);
    assert.ok(Math.abs(node.playbackRate.value - 1) < 0.005);
    context.sources.at(-3)?.onended();
  }
  assert.ok(context.sources.at(-1).playbackRate.value > 1);
  audio.push(pcm(2000000));
  assert.equal(context.sources.length, 3000);
  context.currentTime += 2;
  audio.push(pcm(64000000));
  const first = context.sources.at(-1);
  assert.ok(Math.abs(first.time - context.currentTime - 0.024) < 1e-6);
  for (let i = 1; i < 30; i++) audio.push(pcm(64000000 + i * 20000));
  assert.ok(first.stopped);
  assert.ok(context.sources.at(-1).time - context.currentTime < 0.1);
});

test('audio is scoped to the active mirrored device and discarded across output-only mode and reconnects', async () => {
  const { runtime, contexts } = fixture();
  const listeners = {};
  const tablet = new Proxy({ locale: 'en', devices: async () => [], version: async () => 'test' }, {
    get: (api, key) => api[key] ?? (fn => { listeners[key] = fn; }),
  });
  const node = () => ({
    options: [], dataset: {}, classList: { toggle() {} },
    add(option) { this.options.push(option); }, replaceChildren() {}, addEventListener() {},
    getContext() {}, getAttribute() {}, setAttribute() {},
  });
  Object.assign(runtime, {
    tablet, Event, hmtI18n: require('../../desktop/shared/i18n.js'),
    document: { documentElement: {}, title: '', querySelector: node, querySelectorAll: () => [] },
    window: { addEventListener() {}, dispatchEvent() {} }, getComputedStyle: () => ({ getPropertyValue: () => 0 }),
    ResizeObserver: class { observe() {} }, Option: class {},
  });
  runInNewContext(script('renderer'), runtime);
  await new Promise(resolve => setImmediate(resolve));
  const connect = (attempt, audio) => {
    listeners.mcpSession({ attempt, deviceId: 'test' + attempt });
    listeners.geometry({ attempt, screen: { width: 320, height: 240, audio } });
  };
  const send = attempt => listeners.audio({ attempt, packet: pcm(0) });
  connect(1, false);
  send(1);
  assert.equal(contexts.length, 0);
  listeners.ended({ attempt: 1, message: 'done' });
  connect(2, true);
  runtime.setMonitorAudio(70, true);
  send(1);
  assert.equal(contexts.length, 0);
  send(2);
  assert.equal(contexts[0].gains[1].gain.value, 0);
  runtime.setMonitorAudio(70, false);
  assert.equal(contexts[0].gains[1].gain.value, 0.7);
  runtime.setPreviewPaused(true);
  send(2);
  assert.equal(contexts[0].state, 'closed');
  assert.equal(contexts.length, 1);
  runtime.setPreviewPaused(false);
  send(2);
  assert.equal(contexts[1].gains[1].gain.value, 0.7);
  listeners.ended({ attempt: 2, message: 'done' });
  assert.equal(contexts[1].state, 'closed');
  send(2);
  assert.equal(contexts.length, 2);
});
