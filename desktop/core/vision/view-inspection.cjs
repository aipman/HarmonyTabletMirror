'use strict';

const { PNG } = require('pngjs');
const { pixelRect } = require('./view-pixels.cjs');

const limit = 256;

function png({ width, height, data }) {
  return 'data:image/png;base64,' + PNG.sync.write({ width, height, data }).toString('base64');
}

// Nearest-neighbour keeps individual RGB values intact for the tolerance mask.
function thumbnail(frame, box) {
  const scale = Math.min(1, limit / Math.max(box.width, box.height));
  const width = Math.max(1, Math.round(box.width * scale));
  const height = Math.max(1, Math.round(box.height * scale));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = box.y + Math.floor((y + 0.5) * box.height / height);
    for (let x = 0; x < width; x++) {
      const column = box.x + Math.floor((x + 0.5) * box.width / width);
      const from = (row * frame.width + column) * 4;
      data.set(frame.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

function sampleColor(legend, value, rg, bg) {
  if (legend === 'contour') return [[20, 27, 35], [83, 215, 255], [255, 180, 84]][value];
  if (legend === 'grayscale') return [value, value, value];
  // The stored luminance uses (77R + 150G + 29B) >> 8. Near-neutral
  // chroma was suppressed during training, so this is an approximation.
  const g = value - ((77 * rg + 29 * bg) >> 8);
  return [g + rg, g, g + bg].map(c => Math.min(255, Math.max(0, c)));
}

function pattern({ size, points }, legend, sample) {
  // Compact the stride-2 grid. Holes from moving/unstable pixels stay transparent.
  const compact = points.every(([x, y]) => x % 2 && y % 2 && x < size.width - 1 && y < size.height - 1);
  const step = compact ? 2 : 1;
  const width = compact ? Math.floor((size.width - 1) / 2) : size.width;
  const height = compact ? Math.floor((size.height - 1) / 2) : size.height;
  const data = Buffer.alloc(width * height * 4);
  for (const [x, y, ...stored] of points) {
    const at = (Math.floor(y / step) * width + Math.floor(x / step)) * 4;
    const values = sample ? sample(x, y) : stored;
    data.set(sampleColor(legend, ...values), at);
    data[at + 3] = 255;
  }
  return png({ width, height, data });
}

function renderInspection(frame, feature, result, details, { selectColor, samplePattern, sampleChroma }) {
  const { kind, params, signature } = feature;
  const box = frame && (result.bounds || details.region) && pixelRect(result.bounds ?? details.region, frame);
  const crop = box && thumbnail(frame, box);
  if (crop) details.crop = png(crop);
  if (result.status === 'unavailable') return details;
  if (kind === 'text') {
    details.legend = 'text';
  } else if (kind === 'color') {
    details.legend = 'color';
    details.color = '#' + Buffer.from(signature).toString('hex');
    details.reference = png({ width: 1, height: 1, data: Buffer.from([...signature, 255]) });
    if (result.bounds) {
      const { width, height, data } = crop;
      const mask = new Uint8Array(width * height);
      selectColor(crop, { x: 0, y: 0, width, height }, feature, mask);
      for (let i = 0; i < mask.length; i++) {
        data.fill(mask[i] ? 255 : 0, i * 4, i * 4 + 3);
        data[i * 4 + 3] = 255;
      }
      details.candidate = png(crop);
    }
  } else if (kind === 'template' || kind === 'contour') {
    const color = kind === 'template' && params.colorWeight > 0;
    const legend = kind === 'contour' ? 'contour' : color ? 'chroma' : 'grayscale';
    details.legend = legend;
    details.sampleCount = signature.points.length;
    if (kind === 'contour') details.edgeCount = signature.edgeCount;
    details.reference = pattern(signature, legend);
    if (result.bounds) {
      const { size } = signature;
      const values = samplePattern(frame, box, size, kind, params);
      details.candidate = pattern(signature, legend, (x, y) => {
        const value = values[y * size.width + x];
        return color ? [value, ...sampleChroma(frame, box, size, x, y)] : [value];
      });
    }
  }
  return details;
}

module.exports = { renderInspection };
