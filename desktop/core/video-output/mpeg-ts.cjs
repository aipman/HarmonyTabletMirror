'use strict';

// ISO/IEC 13818-1, one program with AVC and optional SMPTE 302M audio. The capture
// encoder uses Baseline (no B frames), so decode order is presentation order.
const PACKET = 188;
const PAYLOAD = PACKET - 4;
const VIDEO_PID = 0x100;
const AUDIO_PID = 0x101;
const PMT_PID = 0x1000;
const AUD = Buffer.from([0, 0, 0, 1, 9, 0xf0]);
const START = Buffer.from([0, 0, 1]);

function tablePacket(pid, section) {
  const packet = Buffer.alloc(PACKET, 0xff);
  packet.set([0x47, 0x40 | (pid >> 8), pid & 255, 0x10, 0]); // start, payload only, pointer_field
  packet.set(section, 5);
  let crc = 0xffffffff;
  for (const byte of section) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  packet.writeUInt32BE(crc >>> 0, 5 + section.length);
  return packet;
}

const PAT = tablePacket(0, [
  0, 0xb0, 13, 0, 1, 0xc1, 0, 0,
  0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 255,
]);

function programMap(audio) {
  const extra = audio ? [
    0x06, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 255, 0xf0, 6,
    0x05, 4, 0x42, 0x53, 0x53, 0x44, // registration descriptor "BSSD"
  ] : [];
  return tablePacket(PMT_PID, [
    2, 0xb0, 18 + extra.length, 0, 1, 0xc1, 0, 0,
    0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 255, 0xf0, 0, // PCR on video PID
    0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 255, 0xf0, 0,
    ...extra,
  ]);
}

const reversed = Uint8Array.from({ length: 256 }, (_, value) => {
  let bits = 0;
  for (let i = 0; i < 8; i++) bits = (bits << 1) | ((value >> i) & 1);
  return bits;
});

// ST 302M: two 16-bit little-endian samples become two 20-bit AES3 subframes.
// Each sample is sent LSB first, followed by four control bits. F marks the
// start of a 192-sample block, independent of USB or PES packet boundaries.
function packStereo(pcm, blockPosition) {
  const size = pcm.length / 4 * 5;
  const bytes = Buffer.allocUnsafe(size + 4);
  bytes.writeUInt16BE(size, 0);
  bytes.writeUInt16BE(0, 2); // stereo, channel ID 0, 16-bit, 48 kHz
  for (let i = 0, pos = 4; i < pcm.length; i += 4, pos += 5) {
    const lo = reversed[pcm[i + 2]];
    const hi = reversed[pcm[i + 3]];
    bytes[pos] = reversed[pcm[i]];
    bytes[pos + 1] = reversed[pcm[i + 1]];
    bytes[pos + 2] = (lo >> 4) | (blockPosition === 0 ? 0x10 : 0);
    bytes[pos + 3] = (lo << 4) | (hi >> 4);
    bytes[pos + 4] = hi << 4;
    blockPosition = (blockPosition + 1) % 192;
  }
  return bytes;
}

// The source may already contain an access unit delimiter. If cached SPS/PPS
// were prepended to it, move it back to the front, before the parameter sets.
function accessUnit(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = data.indexOf(START); i >= 0; i = data.indexOf(START, i + 4)) {
    const type = data[i + 3] & 31;
    if (type >= 1 && type <= 5) break;
    if (type !== 9) continue;
    const offset = data[i - 1] === 0 ? i - 1 : i;
    if (offset === 0) return { data, addAud: false };
    let next = data.indexOf(START, i + 4);
    if (next < 0) break;
    if (data[next - 1] === 0) next--;
    return { data: Buffer.concat([data.subarray(offset, next), data.subarray(0, offset), data.subarray(next)]), addAud: false };
  }
  return { data, addAud: true };
}

function writePes(buffer, offset, size, ticks, video) {
  buffer.writeUInt32BE(video ? 0x000001e0 : 0x000001bd, offset);
  // Unbounded PES length is allowed for video too large for the 16-bit field.
  buffer.writeUInt16BE(size - 6 <= 0xffff ? size - 6 : 0, offset + 4);
  buffer.set([0x80, 0x80, 5], offset + 6);
  // PTS has 33 bits split into groups of 3, 15 and 15, each with a marker bit.
  buffer[offset + 9] = 0x21 | (Math.floor(ticks / 2 ** 30) << 1);
  buffer.writeUInt16BE(((ticks >>> 14) & 0xfffe) | 1, offset + 10);
  buffer.writeUInt16BE(((ticks << 1) & 0xfffe) | 1, offset + 12);
}

function createMpegTsMuxer({ audio = false } = {}) {
  const pmt = programMap(audio);
  let nextTables = -Infinity;
  let tableCounter = 0;
  const counters = { [VIDEO_PID]: 0, [AUDIO_PID]: 0 };
  let blockPosition = 0;

  function packetize(pid, data, pts, key, addAud, preroll = false) {
    const video = pid === VIDEO_PID;
    const ticks = Math.round(pts * 0.09) % 2 ** 33; // microseconds to 90 kHz
    const tables = video && (key || pts >= nextTables);
    const size = 14 + (addAud ? AUD.length : 0) + data.length;
    const firstAdaptation = video ? 8 : 2; // PCR on video, random access flag on audio
    const count = Math.ceil((size + firstAdaptation) / PAYLOAD) + (tables ? 2 : 0);
    const output = Buffer.allocUnsafe(count * PACKET);
    // A late receiver's synthetic audio probe ends immediately before the
    // current continuity counter. Other receivers see no sequence gap.
    if (preroll) counters[pid] = (counters[pid] - count) & 15;
    let offset = 0;
    if (tables) {
      output.set(PAT);
      output.set(pmt, PACKET);
      output[3] = output[PACKET + 3] = 0x10 | tableCounter;
      tableCounter = (tableCounter + 1) & 15;
      nextTables = pts + 100_000;
      offset = 2 * PACKET;
    }

    let remaining = size;
    for (; offset < output.length; offset += PACKET) {
      const first = remaining === size;
      const adaptation = Math.max(first ? firstAdaptation : 0, PAYLOAD - remaining);
      output[offset] = 0x47;
      output[offset + 1] = (first ? 0x40 : 0) | (pid >> 8);
      output[offset + 2] = pid & 255;
      output[offset + 3] = (adaptation ? 0x30 : 0x10) | counters[pid];
      counters[pid] = (counters[pid] + 1) & 15;

      let pos = offset + 4;
      if (adaptation) {
        const end = pos + adaptation;
        output[pos++] = adaptation - 1;
        if (adaptation > 1) output[pos++] = first ? (key ? 0x40 : 0) | (video ? 0x10 : 0) : 0;
        if (first && video) {
          output.writeUInt32BE(Math.floor(ticks / 2), pos);
          output[pos + 4] = ((ticks & 1) << 7) | 0x7e;
          output[pos + 5] = 0;
          pos += 6;
        }
        output.fill(0xff, pos, end);
        pos = end;
      }
      if (first) {
        writePes(output, pos, size, ticks, video);
        pos += 14;
        if (addAud) {
          output.set(AUD, pos);
          pos += AUD.length;
        }
      }
      const length = offset + PACKET - pos;
      const start = first ? 0 : data.length - remaining;
      data.copy(output, pos, start, start + length);
      remaining -= PAYLOAD - adaptation;
    }
    return output;
  }

  function mux({ data: bytes, key, pts }) {
    const { data, addAud } = accessUnit(bytes);
    return packetize(VIDEO_PID, data, pts, key, addAud);
  }

  function muxAudio({ data, pts, preroll = false }) {
    // Audio PES length includes 8 bytes of optional fields and a 4-byte AES3 header.
    if (!audio || !data.length || data.length % 4 || 12 + data.length / 4 * 5 > 0xffff) {
      throw new RangeError('Invalid stereo PCM payload');
    }
    const bytes = packStereo(data, preroll ? 0 : blockPosition);
    if (!preroll) blockPosition = (blockPosition + data.length / 4) % 192;
    return packetize(AUDIO_PID, bytes, pts, true, false, preroll);
  }

  return { mux, muxAudio };
}

module.exports = { createMpegTsMuxer };
