'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');

function panel() {
  const session = { id: 1, screen: { audio: true }, firstFrame: false };
  const state = { packets: [], reads: 0, now: 0 };
  const surface = { hidden: true, clientWidth: 200, clientHeight: 80, getContext: () => ({ fillRect() {}, fillText() {} }) };
  const toggle = {
    hidden: true,
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, listener) { this[type] = listener; },
  };
  const nodes = { 'audio-waveform': surface, 'audio-waveform-toggle': toggle };
  runInNewContext(read('waveform-panel.js'), {
    session, document: { getElementById: id => nodes[id] }, t: text => text,
    window: { addEventListener(type, listener) { state[type] = listener; } },
    ResizeObserver: class { constructor(observer) { state.resize = observer; } observe() {} },
    tablet: { audio(listener) { state.audio = packet => listener({ attempt: session.id, packet }); } },
    createAudioWaveform: () => ({
      push(packet) { state.packets.push(packet); },
      read() { state.reads++; return { columns: 1, left: [0, 0], right: [0, 0] }; },
    }),
    performance: { now: () => state.now },
    setInterval(listener) { assert.equal(state.timer, undefined); return state.timer = listener; },
    clearInterval(timer) { if (timer) { assert.equal(timer, state.timer); delete state.timer; } },
  });
  return { session, state, surface, toggle, sync: state['preview-changed'] };
}

test('waveform toggle is placed between display settings and playback volume, only for an active audio preview', () => {
  const html = read('index.html');
  assert.match(html, /id="display-fit"[^]*id="audio-waveform-toggle" aria-controls="audio-waveform"[^]*id="video-output-monitor"/);
  const { session, toggle, surface, sync } = panel();
  sync();
  assert.ok(toggle.hidden && surface.hidden);
  session.firstFrame = true;
  sync();
  assert.equal(toggle.hidden, false);
  assert.equal(toggle['aria-expanded'], 'true');
  assert.equal(surface.hidden, false);
  toggle.click();
  assert.equal(toggle.hidden, false);
  assert.equal(toggle['aria-expanded'], 'false');
  assert.equal(surface.hidden, true);
  session.previewPaused = true;
  sync();
  assert.ok(toggle.hidden && surface.hidden);
  session.previewPaused = false;
  sync();
  assert.equal(toggle.hidden, false);
  assert.equal(surface.hidden, true);
  session.screen = { audio: false };
  sync();
  assert.ok(toggle.hidden && surface.hidden);
});

test('collapsing stops painting but keeps the waveform history, including packets received while hidden', () => {
  const { session, state, toggle, surface, sync } = panel();
  session.firstFrame = true;
  sync();
  state.audio('first');
  state.timer();
  const painted = state.reads;
  toggle.click();
  state.audio('second');
  state.resize();
  assert.equal(state.timer, undefined);
  assert.equal(state.reads, painted);
  assert.deepEqual(state.packets, ['first', 'second']);
  toggle.click();
  assert.equal(surface.hidden, false);
  assert.equal(state.reads, painted + 1);
  state.now = 7000;
  state.timer();
  assert.equal(state.timer, undefined);
  state.audio('third');
  session.stopping = true;
  sync();
  assert.equal(state.timer, undefined);
  assert.ok(toggle.hidden && surface.hidden);
});
