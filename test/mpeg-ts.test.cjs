'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMpegTsMuxer } = require('../desktop/core/video-output/mpeg-ts.cjs');

const aud = Buffer.from('0000000109f0', 'hex');
const idr = Buffer.from('0000016580', 'hex');

function readFrame(ts, counters = new Map()) {
  assert.equal(ts.length % 188, 0);
  const parts = [];
  const tables = [];
  let pcr, key;
  for (let i = 0; i < ts.length; i += 188) {
    const packet = ts.subarray(i, i + 188);
    assert.equal(packet[0], 0x47);
    const pid = packet.readUInt16BE(1) & 0x1fff;
    const counter = packet[3] & 15;
    if (counters.has(pid)) assert.equal(counter, (counters.get(pid) + 1) % 16);
    counters.set(pid, counter);
    if (pid !== 0x100) {
      // PAT and PMT for program 1, including pointer field and MPEG-2 CRC.
      const expected = pid === 0 ? '0000b00d0001c100000001f0002ab104b2' : '0002b0120001c10000e100f0001be100f00015bd4d56';
      assert.equal(packet.subarray(4, 4 + expected.length / 2).toString('hex'), expected);
      tables.push(pid);
      continue;
    }
    assert.equal(Boolean(packet[1] & 0x40), parts.length === 0);
    if (!parts.length) {
      assert.ok(packet[3] & 0x20);
      assert.ok(packet[5] & 0x10);
      key = Boolean(packet[5] & 0x40);
      pcr = packet.readUInt32BE(6) * 2 + (packet[10] >> 7);
    }
    parts.push(packet.subarray(packet[3] & 0x20 ? 5 + packet[4] : 4));
  }
  const pes = Buffer.concat(parts);
  assert.equal(pes.readUInt32BE(0), 0x000001e0);
  assert.equal(pes.readUInt16BE(4), pes.length - 6 > 65535 ? 0 : pes.length - 6);
  assert.equal(pes[8], 5);
  assert.equal(pes[9] & 0xf1, 0x21);
  assert.equal(pes[11] & pes[13] & 1, 1);
  const pts = ((pes[9] & 14) >> 1) * 2 ** 30 + (pes.readUInt16BE(10) >> 1) * 2 ** 15 + (pes.readUInt16BE(12) >> 1);
  assert.equal(pcr, pts);
  return { tables, pts, key, data: pes.subarray(14) };
}

test('MPEG-TS repeats program tables on start, keyframes and every 100 ms with independent continuity counters', () => {
  const { mux } = createMpegTsMuxer();
  const counters = new Map();
  for (let i = 0; i < 90; i++) {
    const key = i % 5 === 1;
    const pts = Math.round(i * 1_000_000 / 30);
    const frame = readFrame(mux({ data: key ? idr : Buffer.from('0000014180', 'hex'), key, pts }), counters);
    assert.deepEqual(frame.tables, i === 0 || key || i % 5 === 4 ? [0, 0x1000] : []);
    assert.equal(frame.pts, i * 3000);
    assert.equal(frame.key, key);
  }
});

test('PES payload survives one-byte and zero stuffing, 16-bit PES length limits and the 33-bit clock wrap', () => {
  const { mux } = createMpegTsMuxer();
  const counters = new Map();
  for (const length of [5, 155, 156, 157, 338, 339, 340, 341, 65521, 65522, 205000]) {
    const data = Buffer.alloc(length, 0x55);
    data.set(idr);
    const ticks = 2 ** 33 - 340 + length;
    const pts = Math.round(ticks * 100 / 9);
    const frame = readFrame(mux({ data, key: true, pts }), counters);
    assert.equal(frame.pts, ticks % 2 ** 33);
    assert.deepEqual(frame.data, Buffer.concat([aud, data]));
  }
});

test('an existing AUD goes before cached SPS/PPS and is never duplicated', () => {
  const { mux } = createMpegTsMuxer();
  const config = Buffer.from('0000000167428000000168f0', 'hex');
  for (const delimiter of [aud, Buffer.from('0000010910', 'hex')]) {
    const expected = Buffer.concat([delimiter, config, idr]);
    for (const input of [expected, Buffer.concat([config, delimiter, idr])]) {
      const data = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      assert.deepEqual(readFrame(mux({ data, key: true, pts: 0 })).data, expected);
    }
  }
});

test('BSSD registration and stereo ST 302M payload match an independently encoded 48 kHz FFmpeg fixture', () => {
  const { mux, muxAudio } = createMpegTsMuxer({ audio: true });
  const ts = mux({ data: idr, key: true, pts: 0 });
  const pmt = '0002b01d0001c10000e100f0001be100f00006e101f006050442535344b54a2baa';
  assert.equal(ts.subarray(192, 192 + pmt.length / 2).toString('hex'), pmt);
  const data = Buffer.from('010002003412cdabffff00000080ff7f00000000', 'hex');
  const packet = muxAudio({ data, pts: 10_000 });
  assert.equal(packet.length, 188);
  assert.equal(packet.readUInt16BE(1), 0x4101);
  const pes = packet.subarray(5 + packet[4]);
  assert.equal(pes.readUInt32BE(0), 0x000001bd);
  assert.equal(pes.readUInt16BE(4), pes.length - 6);
  assert.equal(pes.subarray(14).toString('hex'), '0019000080001400002c480b3d50ffff00000000010fffe00000000000');
  assert.throws(() => muxAudio({ data: Buffer.alloc(65536), pts: 0 }), RangeError);
  assert.throws(() => muxAudio({ data: Buffer.alloc(3), pts: 0 }), RangeError);
});

test('AES3 framing spans PES boundaries and a late listener probe never changes the live audio stream', () => {
  const { muxAudio } = createMpegTsMuxer({ audio: true });
  const first = muxAudio({ data: Buffer.alloc(191 * 4), pts: 0 });
  const probe = muxAudio({ data: Buffer.alloc(960 * 4), pts: 0, preroll: true });
  const next = muxAudio({ data: Buffer.alloc(2 * 4), pts: 3980 });
  for (const before of [first, probe]) {
    assert.equal((before.at(-185) + 1) & 15, next[3] & 15);
  }
  assert.equal(next.at(-8), 0);
  assert.equal(next.at(-3), 0x10);
});
