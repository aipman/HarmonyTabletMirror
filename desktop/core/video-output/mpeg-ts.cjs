'use strict';

// ISO/IEC 13818-1, one program with one AVC elementary stream. The capture
// encoder uses Baseline (no B frames), so decode order is presentation order.
const PACKET = 188;
const PAYLOAD = PACKET - 4;
const VIDEO_PID = 0x100;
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
const PMT = tablePacket(PMT_PID, [
  2, 0xb0, 18, 0, 1, 0xc1, 0, 0,
  0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 255, 0xf0, 0, // PCR on video PID
  0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 255, 0xf0, 0,
]);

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

function writePes(buffer, offset, size, ticks) {
  buffer.writeUInt32BE(0x000001e0, offset);
  // Unbounded PES length is allowed for video too large for the 16-bit field.
  buffer.writeUInt16BE(size - 6 <= 0xffff ? size - 6 : 0, offset + 4);
  buffer.set([0x80, 0x80, 5], offset + 6);
  // PTS has 33 bits split into groups of 3, 15 and 15, each with a marker bit.
  buffer[offset + 9] = 0x21 | (Math.floor(ticks / 2 ** 30) << 1);
  buffer.writeUInt16BE(((ticks >>> 14) & 0xfffe) | 1, offset + 10);
  buffer.writeUInt16BE(((ticks << 1) & 0xfffe) | 1, offset + 12);
}

function createMpegTsMuxer() {
  let nextTables = -Infinity;
  let tableCounter = 0;
  let videoCounter = 0;

  function mux({ data: bytes, key, pts }) {
    const { data, addAud } = accessUnit(bytes);
    const ticks = Math.round(pts * 0.09) % 2 ** 33; // microseconds to 90 kHz
    const tables = key || pts >= nextTables;
    const size = 14 + (addAud ? AUD.length : 0) + data.length;
    // Reserve eight bytes for the first packet's adaptation field with PCR.
    const count = Math.ceil((size + 8) / PAYLOAD) + (tables ? 2 : 0);
    const output = Buffer.allocUnsafe(count * PACKET);
    let offset = 0;
    if (tables) {
      output.set(PAT);
      output.set(PMT, PACKET);
      output[3] = output[PACKET + 3] = 0x10 | tableCounter;
      tableCounter = (tableCounter + 1) & 15;
      nextTables = pts + 100_000;
      offset = 2 * PACKET;
    }

    let remaining = size;
    for (; offset < output.length; offset += PACKET) {
      const first = remaining === size;
      const adaptation = Math.max(first ? 8 : 0, PAYLOAD - remaining);
      output[offset] = 0x47;
      output[offset + 1] = (first ? 0x40 : 0) | (VIDEO_PID >> 8);
      output[offset + 2] = VIDEO_PID & 255;
      output[offset + 3] = (adaptation ? 0x30 : 0x10) | videoCounter;
      videoCounter = (videoCounter + 1) & 15;

      let pos = offset + 4;
      if (adaptation) {
        const end = pos + adaptation;
        output[pos++] = adaptation - 1;
        if (adaptation > 1) output[pos++] = first ? (key ? 0x50 : 0x10) : 0;
        if (first) {
          output.writeUInt32BE(Math.floor(ticks / 2), pos);
          output[pos + 4] = ((ticks & 1) << 7) | 0x7e;
          output[pos + 5] = 0;
          pos += 6;
        }
        output.fill(0xff, pos, end);
        pos = end;
      }
      if (first) {
        writePes(output, pos, size, ticks);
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

  return { mux };
}

module.exports = { createMpegTsMuxer };
