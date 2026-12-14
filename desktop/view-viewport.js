'use strict';

(() => {
  function detectViewport(frame) {
    const { data, width, height } = frame;
    const landscape = width > height;
    const length = Math.max(width, height);
    const across = Math.min(width, height);
    const step = landscape ? 4 : width * 4;
    const line = landscape ? width * 4 : 4;
    // A centered window in the opposite orientation is narrower than the short axis.
    const minMargin = Math.max(3, Math.ceil((length - across) / 2));
    const maxMargin = Math.floor((length - across / 3) / 2);
    const samples = Math.min(32, across);
    const minimumHits = Math.ceil(samples * 0.8);

    function contrast(a, b) {
      return Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) + Math.abs(data[a + 2] - data[b + 2]);
    }

    function findMargin(reverse) {
      let best = 0;
      let margin;
      for (let distance = minMargin; distance <= maxMargin; distance++) {
        const edge = (reverse ? length - distance : distance) * step;
        let hits = 0;
        let strength = 0;
        for (let i = 0; i < samples; i++) {
          const pos = edge + Math.floor((i + 0.5) * across / samples) * line;
          const difference = contrast(pos - step, pos);
          // Check beyond the immediate edge to reject thin divider lines.
          if (difference >= 72 && contrast(pos - 3 * step, pos + 2 * step) >= 72) {
            hits++;
            strength += difference;
          }
          if (hits + samples - i - 1 < minimumHits) break;
        }
        if (hits >= minimumHits && strength > best) {
          margin = distance;
          best = strength;
        }
      }
      return margin;
    }

    const start = findMargin(false);
    if (start === undefined) return;
    const end = findMargin(true);
    if (end === undefined || Math.abs(start - end) > Math.max(2, across * 0.015)) return;
    const span = length - start - end;
    return landscape
      ? { x: start / width, y: 0, width: span / width, height: 1 }
      : { x: 0, y: start / height, width: 1, height: span / height };
  }

  if (typeof module === 'object' && module.exports) module.exports = { detectViewport };
  else globalThis.hmtViewport = { detectViewport };
})();
