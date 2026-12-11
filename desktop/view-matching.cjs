'use strict';

const { visionError } = require('./view-contract.cjs');
const { decode, pixelRect, normalize, grayscale, cropPng } = require('./view-pixels.cjs');

const algorithms = [
  { kind: 'color', algorithmId: 'color.connected-rgb', version: 1, defaults: { threshold: 0.45, colorTolerance: 36 },
    parameters: { threshold: '0–1 area relative to reference region', color: '#RRGGBB; defaults to center pixel', colorTolerance: '0–255 RGB channel tolerance' } },
  { kind: 'template', algorithmId: 'template.zncc', version: 1, defaults: { threshold: 0.82 },
    parameters: { threshold: '0–1 zero-mean correlation; higher is better' } },
  { kind: 'contour', algorithmId: 'contour.gradient', version: 1, defaults: { threshold: 0.72, edgeThreshold: 48 },
    parameters: { threshold: '0–1 edge similarity; higher is better', edgeThreshold: '1–255 minimum grayscale gradient' } },
  { kind: 'text', algorithmId: 'text.tesseract', version: 1,
    defaults: { threshold: 0.65, language: 'chi_sim', textMode: 'line', textMatch: 'exact' },
    parameters: { threshold: '0–1 OCR confidence', expectedText: 'required text', language: ['chi_sim', 'eng'],
      textMode: ['line', 'sparse'], textMatch: ['exact', 'contains'] } },
];

function gradient(data, width, height, threshold) {
  const edges = new Uint8Array(data.length);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const dx = Math.abs(data[i - 1] - data[i + 1]);
      const dy = Math.abs(data[i - width] - data[i + width]);
      if (dx + dy >= threshold) edges[i] = dx >= dy ? 1 : 2;
    }
  }
  return edges;
}

function shrink(gray, { width, height }, size) {
  const small = new Uint8Array(size.width * size.height);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const at = Math.floor((y + 0.5) * height / size.height) * width + Math.floor((x + 0.5) * width / size.width);
      small[y * size.width + x] = gray[at];
    }
  }
  return small;
}

function sameLayout(aspect, frame) {
  const orientation = aspect >= 1;
  const ratio = frame.width / frame.height;
  return orientation === (ratio >= 1) && Math.abs(Math.log(aspect / ratio)) <= 0.14;
}

function makePattern(kind, params, rect, region, samples) {
  const scale = Math.min(1, 44 / Math.max(rect.width, rect.height));
  const size = { width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) };
  if (size.width < 5 || size.height < 5) throw visionError('WEAK_FEATURE', '特征区域过小，请扩大框选范围');
  const patterns = samples.map(frame => {
    const box = pixelRect(region, frame);
    const values = shrink(grayscale(frame, box), box, size);
    return kind === 'contour' ? gradient(values, size.width, size.height, params.edgeThreshold) : values;
  });
  const points = [];
  let sum = 0;
  let squares = 0;
  let edgeCount = 0;
  const step = 2;
  for (let y = 1; y < size.height - 1; y += step) {
    for (let x = 1; x < size.width - 1; x += step) {
      const i = y * size.width + x;
      const value = patterns[0][i];
      const tolerance = kind === 'contour' ? 0 : 30;
      if (!patterns.every(sample => Math.abs(sample[i] - value) <= tolerance)) continue;
      points.push([x, y, value]);
      sum += value;
      squares += value * value;
      if (value) edgeCount++;
    }
  }
  const variance = squares - sum * sum / points.length;
  if (points.length < 8 || (kind === 'contour' ? edgeCount < 4 : variance / points.length < 12)) {
    throw visionError('WEAK_FEATURE', '框选区域缺少可区分的稳定特征');
  }
  return { size, points, sum, variance, edgeCount };
}

function extract(raw, refs, feature) {
  const algorithm = algorithms.find(item => item.kind === feature.kind);
  const params = { ...algorithm.defaults, ...feature.params };
  const frame = decode(raw);
  const aspect = frame.width / frame.height;
  const rect = pixelRect(feature.region, frame);
  const samples = [frame, ...refs.map(decode)];
  if (!samples.every(sample => sameLayout(aspect, sample))) {
    throw visionError('LAYOUT_MISMATCH', '参考样本与登记画面布局不一致');
  }
  let signature;
  if (feature.kind === 'color') {
    if (raw.grayscale) throw visionError('INVALID_FRAME', '颜色特征需要彩色截图');
    const at = ((rect.y + Math.floor(rect.height / 2)) * frame.width + rect.x + Math.floor(rect.width / 2)) * 4;
    signature = params.color
      ? params.color.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16))
      : [...frame.data.subarray(at, at + 3)];
    params.color = '#' + Buffer.from(signature).toString('hex');
  } else if (feature.kind !== 'text') {
    signature = makePattern(feature.kind, params, rect, feature.region, samples);
  }
  return { ...feature, params, aspect, ...(signature ? { signature } : {}),
    algorithmId: algorithm.algorithmId, algorithmVersion: algorithm.version };
}

function separate(first, second) {
  const x = Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x));
  const y = Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
  return x * y < 0.35 * Math.min(first.width * first.height, second.width * second.height);
}

function rank(candidates, frame, threshold, gap = 0.05) {
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { status: 'miss', reason: 'no_match', score: 0 };
  const result = { score: best.score, bounds: normalize(best, frame) };
  if (best.score < threshold) return { ...result, status: 'miss', reason: 'below_threshold' };
  const other = candidates.find(item => item.score >= threshold && best.score - item.score <= gap && separate(best, item));
  return { ...result, status: other ? 'ambiguous' : 'matched' };
}

function colorMatch(frame, search, feature) {
  const { threshold, colorTolerance } = feature.params;
  const [r, g, b] = feature.signature;
  const { width, height } = search;
  const selected = new Uint8Array(width * height);
  const queue = new Int32Array(selected.length);
  const expected = feature.region.width * frame.width * feature.region.height * frame.height;
  const matches = [];
  for (let y = 0; y < height; y++) {
    let pixel = ((y + search.y) * frame.width + search.x) * 4;
    for (let x = 0; x < width; x++, pixel += 4) {
      if (Math.abs(frame.data[pixel] - r) <= colorTolerance &&
          Math.abs(frame.data[pixel + 1] - g) <= colorTolerance &&
          Math.abs(frame.data[pixel + 2] - b) <= colorTolerance) selected[y * width + x] = 1;
    }
  }
  function enqueue(index, end) {
    if (!selected[index]) return end;
    selected[index] = 0;
    queue[end] = index;
    return end + 1;
  }
  for (let start = 0; start < selected.length; start++) {
    if (!selected[start]) continue;
    let end = enqueue(start, 0);
    let left = width, right = 0, top = height, bottom = 0;
    for (let head = 0; head < end; head++) {
      const i = queue[head];
      const x = i % width;
      const y = Math.floor(i / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x > 0) end = enqueue(i - 1, end);
      if (x < width - 1) end = enqueue(i + 1, end);
      if (y > 0) end = enqueue(i - width, end);
      if (y < height - 1) end = enqueue(i + width, end);
    }
    if (end < expected * 0.1) continue;
    const score = Math.min(end / expected, expected / end);
    matches.push({ x: search.x + left, y: search.y + top, width: right - left + 1, height: bottom - top + 1, score });
  }
  return rank(matches, frame, threshold);
}

function patternMatch(frame, search, feature) {
  const data = grayscale(frame, search);
  const pattern = feature.signature;
  const { points, size, sum, variance, edgeCount } = pattern;
  const { width, height } = pixelRect(feature.region, frame);
  const maxX = search.width - width;
  const maxY = search.height - height;
  if (maxX < 0 || maxY < 0) return { status: 'miss', reason: 'search_too_small' };
  // Use the same relative gradient spacing as the downsampled reference.
  const dx = Math.max(1, Math.round(width / size.width));
  const dy = Math.max(1, Math.round(height / size.height)) * search.width;
  const positions = points.map(([x, y, value]) => {
    const ox = Math.floor((x + 0.5) * width / size.width);
    const oy = Math.floor((y + 0.5) * height / size.height);
    return [oy * search.width + ox, value, ox, oy];
  });
  function scoreTemplate(base) {
    let total = 0;
    let square = 0;
    let dot = 0;
    for (const [offset, value] of positions) {
      const pixel = data[base + offset];
      total += pixel;
      square += pixel * pixel;
      dot += pixel * value;
    }
    const scale = Math.sqrt(variance * (square - total * total / positions.length));
    return scale > 0 ? Math.max(0, Math.min(1, (dot - sum * total / positions.length) / scale)) : 0;
  }
  function scoreContour(base) {
    let matches = 0;
    let observed = 0;
    for (const [offset, value, ox, oy] of positions) {
      const at = base + offset;
      if (ox < dx || ox + dx >= width || oy * search.width < dy || (oy - height) * search.width + dy >= 0) continue;
      const x = Math.abs(data[at - dx] - data[at + dx]);
      const y = Math.abs(data[at - dy] - data[at + dy]);
      if (x + y < feature.params.edgeThreshold) continue;
      observed++;
      if (value === (x >= y ? 1 : 2)) matches++;
    }
    return observed ? 2 * matches / (observed + edgeCount) : 0;
  }
  const scoreAt = feature.kind === 'template' ? scoreTemplate : scoreContour;
  const matches = [];
  const step = Math.max(1, Math.ceil(Math.sqrt((maxX + 1) * (maxY + 1) / 7000)), Math.floor(Math.min(width, height) / 60));
  function add(x, y) {
    matches.push({ x: search.x + x, y: search.y + y, width, height, score: scoreAt(y * search.width + x) });
  }
  for (let y = 0; ; y = Math.min(maxY, y + step)) {
    for (let x = 0; ; x = Math.min(maxX, x + step)) {
      add(x, y);
      if (x === maxX) break;
    }
    if (y === maxY) break;
  }
  if (step > 1) {
    const seeds = [];
    for (const candidate of [...matches].sort((a, b) => b.score - a.score)) {
      if (seeds.every(seed => separate(seed, candidate))) seeds.push(candidate);
      if (seeds.length >= 4) break;
    }
    for (const seed of seeds) {
      const x = seed.x - search.x;
      const y = seed.y - search.y;
      const refine = Math.max(1, Math.ceil(step / 8));
      for (let nearY = Math.max(0, y - step); nearY <= Math.min(maxY, y + step); nearY += refine) {
        for (let nearX = Math.max(0, x - step); nearX <= Math.min(maxX, x + step); nearX += refine) add(nearX, nearY);
      }
    }
  }
  return rank(matches, frame, feature.params.threshold);
}

function normalizedText(text) {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/\s/g, '');
}

function intersection(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

async function match(frame, feature, { readText, restrict } = {}) {
  if (!algorithms.some(item => item.algorithmId === feature.algorithmId && item.version === feature.algorithmVersion)) {
    return { status: 'unavailable', reason: 'algorithm_version' };
  }
  if (!sameLayout(feature.aspect, frame)) return { status: 'unavailable', reason: 'layout_mismatch' };
  const region = feature.searchRegion ?? feature.region;
  const limited = restrict ? intersection(region, restrict) : region;
  if (!limited) return { status: 'miss', reason: 'outside_search' };
  const search = pixelRect(limited, frame);
  if (feature.kind === 'color') return colorMatch(frame, search, feature);
  if (feature.kind !== 'text') return patternMatch(frame, search, feature);
  const expected = normalizedText(feature.params.expectedText);
  const scale = search.height < 110 && search.width <= 1500 ? 2 : 1;
  const lines = await readText(cropPng(frame, search, scale), feature.params);
  const matches = [];
  for (const line of lines) {
    const text = normalizedText(line.text);
    if (feature.params.textMatch === 'contains' ? !text.includes(expected) : text !== expected) continue;
    const single = text === expected;
    const symbols = line.words.flatMap(word => word.symbols || [])
      .filter(symbol => normalizedText(symbol.text));
    const start = text.indexOf(expected);
    const length = [...expected].length;
    const offset = [...text.slice(0, start)].length;
    const target = symbols.slice(offset, offset + length);
    if (!single && (target.length !== length || normalizedText(target.map(symbol => symbol.text).join('')) !== expected)) continue;
    const bounds = single ? line.bbox : {
      x0: Math.min(...target.map(item => item.bbox.x0)), y0: Math.min(...target.map(item => item.bbox.y0)),
      x1: Math.max(...target.map(item => item.bbox.x1)), y1: Math.max(...target.map(item => item.bbox.y1)),
    };
    matches.push({ score: Math.max(0, Math.min(1, line.confidence / 100)),
      x: search.x + bounds.x0 / scale, y: search.y + bounds.y0 / scale,
      width: (bounds.x1 - bounds.x0) / scale, height: (bounds.y1 - bounds.y0) / scale });
    // The same phrase twice within one line is also ambiguous.
    if (text.indexOf(expected, start + expected.length) !== -1) {
      return { status: 'ambiguous', reason: 'repeated_text' };
    }
  }
  return rank(matches, frame, feature.params.threshold);
}

module.exports = { algorithms, extract, match, sameLayout, separate };
