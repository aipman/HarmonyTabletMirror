'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createTcpOutput } = require('../../desktop/core/video-output/tcp-output.cjs');

// Inspect the wire representation, including PES boundaries and the 90 kHz clock.
function audioPackets(socket) {
  const list = [];
  for (const bytes of socket.writes) {
    for (let i = 0; i < bytes.length; i += 188) {
      const ts = bytes.subarray(i, i + 188);
      if ((ts.readUInt16BE(1) & 0x1fff) !== 0x101) continue;
      if (ts[1] & 64) list.push([]);
      list.at(-1).push(ts.subarray(ts[3] & 32 ? 5 + ts[4] : 4));
    }
  }
  return list.map(parts => {
    const pes = Buffer.concat(parts);
    assert.equal(pes.readUInt16BE(4) + 6, pes.length);
    assert.equal(pes.readUInt16BE(14) + 18, pes.length);
    const pts = ((pes[9] & 14) >> 1) * 2 ** 30 + (pes.readUInt16BE(10) >> 1) * 2 ** 15 + (pes.readUInt16BE(12) >> 1);
    const pcm = pes.subarray(18);
    return { pts, samples: pcm.length / 5, silent: pcm.every((byte, i) => !byte || (i % 5 === 2 && byte === 16)) };
  });
}

async function fixture(t, audio = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = new EventEmitter();
  server.listen = () => setImmediate(() => server.emit('listening'));
  let accept;
  t.mock.method(net, 'createServer', callback => {
    accept = callback;
    return server;
  });
  const out = createTcpOutput({ port: 38766, audio, isCurrent: () => true, onChanged() {}, onFailure: assert.fail });
  t.after(out.close);
  await out.listen();
  function join() {
    const socket = Object.assign(new EventEmitter(), {
      writableLength: 0, writes: [], setNoDelay() {}, write(bytes) { this.writes.push(bytes); }, destroy() {},
    });
    accept(socket);
    return socket;
  }
  const base = 123_456_789_000;
  const video = (offset, key = false) => out.push({ key, data: Buffer.from([0, 0, 1, key ? 101 : 65, 128]), pts: base + offset });
  const pcm = (offset, data = Buffer.alloc(480 * 4, 123)) => out.pushAudio({ data, pts: base + offset });
  return { out, join, video, pcm };
}

test('audio follows the first post-start IDR clock and does not alter video counters', async t => {
  const { out, join, video, pcm } = await fixture(t);
  assert.equal(out.audio, true);
  const socket = join();
  pcm(-10_000);
  video(-10_000);
  assert.equal(socket.writes.length, 0);
  video(0, true);
  video(66_666);
  pcm(-10_000);
  assert.deepEqual(audioPackets(socket), []);
  pcm(0);
  pcm(10_000, Buffer.alloc(65536));
  const packets = audioPackets(socket);
  assert.deepEqual(packets[0], { pts: 0, samples: 480, silent: false });
  assert.equal(packets[1].pts, 900);
  assert.ok(packets.every(p => p.samples <= 1920));
  assert.equal(packets.slice(1).reduce((n, p) => n + p.samples, 0), 16384);
  const stats = out.stats();
  assert.equal(stats.frames, 2);
  assert.equal(stats.droppedFrames, 0);
  assert.equal(stats.bitrateBps, 4 * 188 * 8);
});

test('video-clock silence allows late PCM and bounds gaps after long source pauses', async t => {
  const { join, video, pcm } = await fixture(t);
  const socket = join();
  video(0, true);
  video(100_000);
  assert.deepEqual(audioPackets(socket), []);
  video(133_333);
  pcm(33_333);
  assert.deepEqual(audioPackets(socket), [
    { pts: 0, samples: 1600, silent: true },
    { pts: 3000, samples: 480, silent: false },
  ]);
  video(3_600_000_000, true);
  assert.equal(audioPackets(socket).length, 5);
});

test('a packet spanning the output boundary excludes all earlier audio samples', async t => {
  const { join, video, pcm } = await fixture(t);
  const socket = join();
  video(0, true);
  pcm(-5_000, Buffer.concat([Buffer.alloc(240 * 4, 123), Buffer.alloc(240 * 4)]));
  assert.deepEqual(audioPackets(socket), [{ pts: 0, samples: 240, silent: true }]);
});

test('an idle GOP is primed with synthetic silence only, and backpressure is isolated per client', async t => {
  const { join, video, pcm } = await fixture(t);
  const first = join();
  video(0, true);
  pcm(0);
  video(33_333);
  const late = join();
  pcm(10_000);
  assert.equal(late.writes.length, 0);
  t.mock.timers.tick(181);
  assert.ok(late.writes[0].includes(Buffer.from('0000016580', 'hex')));
  assert.deepEqual(audioPackets(late), [{ pts: 1200, samples: 960, silent: true }]);
  first.writableLength = 1024 * 1024;
  const before = first.writes.length;
  pcm(33_333);
  assert.equal(first.writes.length, before);
  assert.deepEqual(audioPackets(late).at(-1), { pts: 3000, samples: 480, silent: false });
});

test('a video-only output ignores incoming audio and never advertises a BSSD stream', async t => {
  const { out, join, video, pcm } = await fixture(t, false);
  assert.equal(out.audio, false);
  const socket = join();
  video(0, true);
  pcm(0);
  video(200_000);
  assert.deepEqual(audioPackets(socket), []);
  assert.ok(!socket.writes[0].includes('BSSD'));
});
