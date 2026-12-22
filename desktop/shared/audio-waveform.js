'use strict';

// 120 stereo sample frames per 2.5 ms bin. Retain only the signed peaks,
// never the raw PCM. Audio device time places each bin, wall time scrolls
// through gaps even if a silent app stops supplying buffers altogether.
function createAudioWaveform() {
  const bins = 2400;
  const peaks = new Int16Array(bins * 4);
  const stamps = new Float64Array(bins).fill(-1);
  let last = -1;
  let received = 0;

  function push({ data, pts }, now = performance.now()) {
    if (!Number.isSafeInteger(pts) || pts < 0 || !ArrayBuffer.isView(data) || data.BYTES_PER_ELEMENT !== 1 ||
        !data.byteLength || data.byteLength % 4 || data.byteLength > 65536) return;
    const pcm = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let bin = Math.floor(pts / 2500);
    let remaining = 120 - Math.floor((pts % 2500) * 120 / 2500);
    for (let offset = 0; offset < data.byteLength; bin++, remaining = 120) {
      const limit = Math.min(offset + remaining * 4, data.byteLength);
      if (bin < last) {
        offset = limit;
        continue;
      }
      const slot = bin % bins;
      const i = slot * 4;
      if (stamps[slot] !== bin) {
        peaks[i] = peaks[i + 1] = pcm.getInt16(offset, true);
        peaks[i + 2] = peaks[i + 3] = pcm.getInt16(offset + 2, true);
        stamps[slot] = bin;
      }
      for (; offset < limit; offset += 4) {
        const l = pcm.getInt16(offset, true);
        const r = pcm.getInt16(offset + 2, true);
        peaks[i] = Math.min(peaks[i], l);
        peaks[i + 1] = Math.max(peaks[i + 1], l);
        peaks[i + 2] = Math.min(peaks[i + 2], r);
        peaks[i + 3] = Math.max(peaks[i + 3], r);
      }
      last = bin;
      received = now;
    }
  }

  function read(columns = 60, now = performance.now()) {
    const left = new Array(columns * 2).fill(0);
    const right = new Array(columns * 2).fill(0);
    const first = last + 1 + Math.floor(Math.max(0, now - received) / 2.5) - bins;
    for (let x = 0; x < columns; x++) {
      const start = Math.max(0, first + Math.floor(x * bins / columns));
      const stop = Math.min(last + 1, first + Math.floor((x + 1) * bins / columns));
      const p = x * 2;
      let found = false;
      for (let bin = start; bin < stop; bin++) {
        const slot = bin % bins;
        if (stamps[slot] !== bin) continue;
        const i = slot * 4;
        left[p] = found ? Math.min(left[p], peaks[i]) : peaks[i];
        left[p + 1] = found ? Math.max(left[p + 1], peaks[i + 1]) : peaks[i + 1];
        right[p] = found ? Math.min(right[p], peaks[i + 2]) : peaks[i + 2];
        right[p + 1] = found ? Math.max(right[p + 1], peaks[i + 3]) : peaks[i + 3];
        found = true;
      }
    }
    return { durationMs: 6000, columns, left, right };
  }

  return { push, read };
}

if (typeof module === 'object') module.exports = { createAudioWaveform };
