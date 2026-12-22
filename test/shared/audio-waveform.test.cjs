'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAudioWaveform } = require('../../desktop/shared/audio-waveform.js');

test('stereo peaks enter from the right, move left, and expire even when the source stops', () => {
  const waveform = createAudioWaveform();
  const data = Buffer.alloc(13).subarray(1);
  [-32768, 4, 32767, -8700, 125, 12].forEach((v, index) => data.writeInt16LE(v, index * 2));
  waveform.push({ data, pts: 5000000000 }, 100);
  const start = waveform.read(6, 100);
  assert.deepEqual(start.left.slice(-2), [-32768, 32767]);
  assert.deepEqual(start.right.slice(-2), [-8700, 12]);
  data.fill(0);
  const later = waveform.read(6, 1100);
  assert.deepEqual(later.left.slice(-4), [-32768, 32767, 0, 0]);
  assert.deepEqual(later.right.slice(-4), [-8700, 12, 0, 0]);
  assert.ok(waveform.read(6, 6100).left.every(value => value === 0));
});

test('buckets follow device timestamps, retain sub-packet spikes and discard expired peaks on wrap', () => {
  const waveform = createAudioWaveform();
  const data = Buffer.alloc(3840);
  data.writeInt16LE(-222, 0);
  data.writeInt16LE(13000, data.length - 2);
  waveform.push({ data, pts: 0 }, 0);
  const high = waveform.read(2400, 0);
  assert.equal(high.left.at(-16), -222);
  assert.equal(high.right.at(-1), 13000);
  waveform.push({ data: Buffer.alloc(4), pts: 6_020_000 }, 1);
  assert.ok(waveform.read(60, 1).right.every(value => value === 0));
});
