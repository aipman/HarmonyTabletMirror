'use strict';

const { visionError } = require('../../contracts/errors.cjs');
const { decode, pixelRect, normalize, grayscale, cropPng, detectViewport } = require('./view-pixels.cjs');
const { renderInspection } = require('./view-inspection.cjs');

const screen = { x: 0, y: 0, width: 1, height: 1 };
const denseSearchLimit = 7000;

const algorithms = [
  { kind: 'color', algorithmId: 'color.connected-rgb', version: 1, defaults: { threshold: 0.45, colorTolerance: 36 },
    parameters: { threshold: '0–1 area relative to reference region', color: '#RRGGBB; defaults to center pixel', colorTolerance: '0–255 RGB channel tolerance' } },
  { kind: 'template', algorithmId: 'template.zncc', version: 1, defaults: { threshold: 0.82, colorWeight: 0 },
    parameters: { threshold: '0–1 minimum template similarity',
      colorWeight: '0–1 chroma penalty on ZNCC, 0 for grayscale, 0.5 for colored button states' } },
  { kind: 'contour', algorithmId: 'contour.gradient', version: 1, defaults: { threshold: 0.72, edgeThreshold: 48 },
    parameters: { threshold: '0–1 edge similarity; higher is better', edgeThreshold: '1–255 minimum grayscale gradient' } },
  { kind: 'text', algorithmId: 'text.tesseract', version: 1,
    defaults: { threshold: 0.65, language: 'chi_sim', textMode: 'line', textMatch: 'exact' },
    parameters: { threshold: '0–1 OCR confidence', expectedText: 'required text', language: ['chi_sim', 'eng'],
      textMode: ['line', 'sparse'], textMatch: ['exact', 'contains'] } },
];
for (const algorithm of algorithms) {
  algorithm.defaults.searchMode = 'auto';
  algorithm.parameters.searchMode = ['auto', 'local', 'full'];
  if (algorithm.kind !== 'text') {
    algorithm.parameters.scaleFactors = '1–5 full-frame size multipliers from 0.25 to 4, default [1]';
  }
}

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

// Ignore small color shifts on neutral pixels from lossy capture.
function chroma(delta) {
  return Math.abs(delta) <= 10 ? 0 : delta;
}

// Extraction and inspection sample exactly the grid used by patternMatch.
function samplePattern(frame, box, size, kind, params) {
  const values = shrink(grayscale(frame, box), box, size);
  return kind === 'contour' ? gradient(values, size.width, size.height, params.edgeThreshold) : values;
}

function sampleChroma({ width, data }, box, size, x, y) {
  const px = box.x + Math.floor((x + 0.5) * box.width / size.width);
  const py = box.y + Math.floor((y + 0.5) * box.height / size.height);
  const at = (py * width + px) * 4;
  return [chroma(data[at] - data[at + 1]), chroma(data[at + 2] - data[at + 1])];
}

function makePattern(kind, params, rect, region, samples) {
  const scale = Math.min(1, 44 / Math.max(rect.width, rect.height));
  const size = { width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) };
  if (size.width < 5 || size.height < 5) throw visionError('WEAK_FEATURE', '特征区域过小，请扩大框选范围');
  const useColor = kind === 'template' && params.colorWeight > 0;
  if (useColor && samples.some(frame => frame.grayscale)) {
    throw visionError('INVALID_FRAME', '颜色特征需要彩色截图');
  }
  const boxes = samples.map(frame => pixelRect(region, frame));
  const patterns = samples.map((frame, index) => samplePattern(frame, boxes[index], size, kind, params));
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
      const point = [x, y, value];
      if (useColor) {
        const colors = samples.map((frame, index) => sampleChroma(frame, boxes[index], size, x, y));
        const [rg, bg] = colors[0];
        if (!colors.every(([r, b]) => Math.abs(r - rg) <= tolerance && Math.abs(b - bg) <= tolerance)) continue;
        point.push(rg, bg);
      }
      points.push(point);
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

function defaultSearchMode(feature, algorithm) {
  if (algorithm?.match) return algorithm.defaults.searchMode;
  // A bounded color (for example, a selected tab) loses its identity if any
  // equally colored icon elsewhere on screen is allowed to count.
  return feature.searchRegion && (feature.kind === 'color' || feature.targetId) ? 'local' : 'auto';
}

function extract(raw, refs, feature, referenceLayout, plugins) {
  const algorithm = algorithms.find(item => item.kind === feature.kind) ?? plugins?.get(feature.kind);
  if (!algorithm) throw visionError('PLUGIN_UNAVAILABLE', '特征算法插件不可用：' + feature.kind);
  const params = { ...algorithm.defaults, searchMode: defaultSearchMode(feature, algorithm), ...feature.params };
  const frame = decode(raw);
  const aspect = frame.width / frame.height;
  const viewport = detectViewport(frame);
  if (referenceLayout && needsMapping(referenceLayout, frame, viewport)) {
    const mapped = mapWindow({ ...feature, ...referenceLayout }, frame, viewport);
    const region = intersection(mapped.region, screen);
    const searchRegion = mapped.searchRegion && intersection(mapped.searchRegion, screen);
    if (!region || (mapped.searchRegion && !searchRegion)) {
      throw visionError('LAYOUT_MISMATCH', '参考样本与登记画面布局不一致');
    }
    feature = { ...feature, region, searchRegion };
  }
  const rect = pixelRect(feature.region, frame);
  const samples = [frame, ...refs.map(decode)];
  if (!samples.every(sample => sameLayout(aspect, sample))) {
    throw visionError('LAYOUT_MISMATCH', '参考样本与登记画面布局不一致');
  }
  let signature;
  if (algorithm.extract) {
    params.options = { ...algorithm.defaults.options, ...params.options };
    signature = algorithm.extract(frame, samples.slice(1), feature, params);
  } else if (feature.kind === 'color') {
    if (raw.grayscale) throw visionError('INVALID_FRAME', '颜色特征需要彩色截图');
    const at = ((rect.y + Math.floor(rect.height / 2)) * frame.width + rect.x + Math.floor(rect.width / 2)) * 4;
    signature = params.color
      ? params.color.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16))
      : [...frame.data.subarray(at, at + 3)];
    params.color = '#' + Buffer.from(signature).toString('hex');
  } else if (feature.kind !== 'text') {
    signature = makePattern(feature.kind, params, rect, feature.region, samples);
  }
  const inside = viewport && contains(viewport, feature.region);
  return { ...feature, params, aspect, ...(inside ? { viewport } : {}), ...(signature !== undefined ? { signature } : {}),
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

function selectColor(frame, search, feature, selected) {
  const { colorTolerance } = feature.params;
  const [r, g, b] = feature.signature;
  const { width, height } = search;
  let any = false;
  for (let y = 0; y < height; y++) {
    let pixel = ((y + search.y) * frame.width + search.x) * 4;
    for (let x = 0; x < width; x++, pixel += 4) {
      if (Math.abs(frame.data[pixel] - r) <= colorTolerance &&
          Math.abs(frame.data[pixel + 1] - g) <= colorTolerance &&
          Math.abs(frame.data[pixel + 2] - b) <= colorTolerance) {
        selected[y * width + x] = 1;
        any = true;
      }
    }
  }
  return any;
}

function colorMatch(frame, search, feature, sizes, buffers, slot) {
  const { threshold } = feature.params;
  const { width, height } = search;
  // Flood fill consumes every selected pixel, so the arrays can be reused for the next color.
  const selected = buffers.selected ??= new Uint8Array(width * height);
  const areas = sizes.map(size => size.width * size.height);
  const minimum = Math.min(...areas) * 0.1;
  const matches = [];
  if (!selectColor(frame, search, feature, selected)) return rank(matches, frame, threshold);
  const queue = buffers.queue ??= new Int32Array(selected.length);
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
    if (end < minimum) continue;
    if (slot) {
      // Padding may reveal the rest of a mark, but must not pick up a
      // different mark centered in the adjacent row.
      const center = search.y + (top + bottom + 1) / 2;
      if (center < slot.y || center >= slot.y + slot.height) continue;
    }
    let score = 0;
    for (const expected of areas) score = Math.max(score, Math.min(end / expected, expected / end));
    matches.push({ x: search.x + left, y: search.y + top, width: right - left + 1, height: bottom - top + 1, score });
  }
  return rank(matches, frame, threshold);
}

function patternMatch(data, search, feature, { width, height }, frame) {
  const pattern = feature.signature;
  const { points, size, sum, variance, edgeCount } = pattern;
  const maxX = search.width - width;
  const maxY = search.height - height;
  if (maxX < 0 || maxY < 0) return [];
  // Sample each neighbor on the same grid as shrink(), even when the live
  // target has fewer pixels than the stored contour.
  const xAt = x => Math.floor((x + 0.5) * width / size.width);
  const rowAt = y => Math.floor((y + 0.5) * height / size.height);
  const yAt = y => rowAt(y) * search.width;
  const positions = points.map(([x, y, value]) => {
    const ox = xAt(x);
    const oy = yAt(y);
    return { offset: oy + ox, value, left: oy + xAt(x - 1), right: oy + xAt(x + 1),
      top: yAt(y - 1) + ox, bottom: yAt(y + 1) + ox };
  });
  const weight = feature.kind === 'template' ? feature.params.colorWeight ?? 0 : 0;
  const colors = weight > 0 && points.map(([x, y, , rg, bg]) => ({
    offset: (rowAt(y) * frame.width + xAt(x)) * 4, rg, bg,
  }));
  function scoreColor(x, y) {
    const base = ((search.y + y) * frame.width + search.x + x) * 4;
    let dot = 0;
    let energy = 0;
    for (const { offset, rg, bg } of colors) {
      const at = base + offset;
      const r = chroma(frame.data[at] - frame.data[at + 1]);
      const b = chroma(frame.data[at + 2] - frame.data[at + 1]);
      dot += r * rg + b * bg;
      energy += r * r + b * b + rg * rg + bg * bg;
    }
    // Normalize by chroma energy so a white background cannot mask a small green icon.
    return energy ? Math.max(0, 2 * dot / energy) : 1;
  }
  function scoreTemplate(base) {
    let total = 0;
    let square = 0;
    let dot = 0;
    for (const { offset, value } of positions) {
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
    for (const point of positions) {
      const x = Math.abs(data[base + point.left] - data[base + point.right]);
      const y = Math.abs(data[base + point.top] - data[base + point.bottom]);
      if (x + y < feature.params.edgeThreshold) continue;
      observed++;
      if (point.value === (x >= y ? 1 : 2)) matches++;
    }
    return observed ? 2 * matches / (observed + edgeCount) : 0;
  }
  const scoreAt = feature.kind === 'template' ? scoreTemplate : scoreContour;
  const matches = [];
  const area = (maxX + 1) * (maxY + 1);
  const step = Math.max(1, Math.ceil(Math.sqrt(area / 48000)),
    Math.min(Math.ceil(Math.sqrt(area / denseSearchLimit)), Math.floor(Math.min(width, height) / 5)));
  function add(x, y) {
    let score = scoreAt(y * search.width + x);
    if (colors && score > 0) score *= 1 - weight * (1 - scoreColor(x, y));
    matches.push({ x: search.x + x, y: search.y + y, width, height, score });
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
  return matches;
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

function contains(outer, inner) {
  return inner.x >= outer.x - 1e-9 && inner.y >= outer.y - 1e-9 &&
    inner.x + inner.width <= outer.x + outer.width + 1e-9 &&
    inner.y + inner.height <= outer.y + outer.height + 1e-9;
}

function needsMapping(feature, frame, viewport) {
  return !sameLayout(feature.aspect, frame) || (feature.viewport && viewport &&
    !(contains(feature.viewport, viewport) && contains(viewport, feature.viewport)));
}

function mapWindow(feature, frame, viewport) {
  const source = feature.viewport ?? screen;
  const aspect = feature.aspect * source.width / source.height;
  const ratio = frame.width / frame.height;
  let target = viewport;
  if (!target && !sameLayout(aspect, frame)) {
    // Old tablet records have no viewport. A centered phone window spans the
    // reference height, so the tablet margins project outside the phone.
    const width = aspect / ratio;
    const center = feature.region.x + feature.region.width / 2;
    const legacy = !feature.viewport && aspect >= 1 && ratio < 1 && Math.abs(center - 0.5) * width < 0.5;
    target = width < 1 || legacy
      ? { x: (1 - width) / 2, y: 0, width, height: 1 }
      : { x: 0, y: (1 - 1 / width) / 2, width: 1, height: 1 / width };
  }
  target ??= screen;
  const sx = target.width / source.width;
  const sy = target.height / source.height;
  const project = rect => ({
    x: target.x + (rect.x - source.x) * sx, y: target.y + (rect.y - source.y) * sy,
    width: rect.width * sx, height: rect.height * sy,
  });
  return { ...feature, region: project(feature.region),
    searchRegion: feature.searchRegion && project(feature.searchRegion) };
}

// Old landscape captures did not store the centered portrait window. Try a
// 1:2 window only after a miss, and only for small, bounded page evidence.
// Never guess a tap position, override an observed window or change extraction.
function portraitRetry(feature, frame, viewport) {
  if (viewport || feature.aspect < 1 || frame.width >= frame.height ||
      feature.targetId || feature.kind === 'text' || !feature.searchRegion) return;
  const width = 0.5 / feature.aspect;
  const source = feature.viewport ?? { x: (1 - width) / 2, y: 0, width, height: 1 };
  const aspect = feature.aspect * source.width / source.height;
  if (!sameLayout(aspect, frame) || !contains(source, feature.searchRegion)) return;
  const item = mapWindow({ ...feature, viewport: source }, frame, screen);
  const { region, searchRegion: box } = item;
  if (box.width > 0.25 || box.height > 0.25 || !contains(box, region)) return;

  // Bound inset drift to half a feature or 0.5% of the frame. Keep colors
  // inside the same horizontal slot, even if adjacent tabs share a color.
  const dx = item.kind === 'color' ? 0 : Math.min(0.005, region.width / 2);
  const dy = Math.min(0.005, region.height / 2);
  item.searchRegion = { x: box.x - dx, y: box.y - dy, width: box.width + 2 * dx, height: box.height + 2 * dy };
  if (item.kind === 'color') return { item, slot: pixelRect(box, frame) };

  // Icons retain their aspect even when the layout stretches. Use the mean
  // of the two axis scales and allow one pixel of rounding on either axis.
  const scale = (frame.width / aspect + frame.height) / 2;
  const w = Math.round(region.width * aspect * scale);
  const h = Math.round(region.height * scale);
  const search = pixelRect(item.searchRegion, frame);
  // Do not multiply the cost of broad searches by nine.
  if (Math.max(1, search.width - w + 2) * Math.max(1, search.height - h + 2) > denseSearchLimit) return;
  const sizes = [];
  for (let width = Math.max(1, w - 1); width <= w + 1; width++) {
    for (let height = Math.max(1, h - 1); height <= h + 1; height++) sizes.push({ width, height });
  }
  return { item, sizes };
}

function compatibleAlgorithm(feature, plugins) {
  const algorithm = algorithms.find(item => item.kind === feature.kind) ?? plugins?.get(feature.kind);
  if (algorithm && algorithm.algorithmId === feature.algorithmId && algorithm.version === feature.algorithmVersion) return algorithm;
}

async function match(frame, feature, { readText, restrict, searchMode, cache = {}, plugins } = {}, trace) {
  const algorithm = compatibleAlgorithm(feature, plugins);
  if (!algorithm) return { status: 'unavailable', reason: 'algorithm_version' };
  const mode = searchMode ?? feature.params.searchMode ?? defaultSearchMode(feature, algorithm);
  const native = sameLayout(feature.aspect, frame);
  const limit = restrict ?? screen;
  async function runSearch(item, searchStage, retry, details) {
    const full = searchStage === 'full';
    const region = full ? limit : intersection(item.searchRegion ?? item.region, limit);
    if (!region) return { status: 'miss', reason: 'outside_search', searchStage };
    if (algorithm.match) {
      const result = algorithm.match(frame, item, region, full ? 'full' : 'local');
      if (result.status === 'matched' && !contains(region, result.bounds)) {
        return { status: 'miss', reason: 'outside_search', searchStage, searchedRegion: region };
      }
      return { ...result, searchStage, searchedRegion: region };
    }
    const search = pixelRect(region, frame);
    const whole = search.width === frame.width && search.height === frame.height;
    const buffers = whole ? cache : {};
    let result;
    if (item.kind === 'text') {
      const params = full ? { ...item.params, textMode: 'sparse' } : item.params;
      result = await textMatch(frame, search, params, readText, buffers, details);
    } else {
      const rect = item.region;
      const width = Math.round((rect.x + rect.width) * frame.width) - Math.round(rect.x * frame.width);
      const height = Math.round((rect.y + rect.height) * frame.height) - Math.round(rect.y * frame.height);
      const factors = full ? item.params.scaleFactors ?? [1] : [1];
      const sizes = retry?.sizes ?? factors.map(factor => ({
        width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)),
      }));
      if (item.kind === 'color' && whole) {
        // Several tabs may use the same active color. Once the search covers
        // the entire frame its result depends on the color and size, not the
        // original tab position. This cache belongs to this one decoded frame.
        const colors = cache.colors ??= new Map();
        const key = JSON.stringify([item.signature, item.params.colorTolerance, item.params.threshold, sizes]);
        if (!colors.has(key)) colors.set(key, colorMatch(frame, search, item, sizes, buffers));
        result = colors.get(key);
      } else if (item.kind === 'color') {
        result = colorMatch(frame, search, item, sizes, buffers, retry?.slot);
      } else {
        const data = buffers.gray ??= grayscale(frame, search);
        const candidates = sizes.flatMap(size => patternMatch(data, search, item, size, frame));
        result = candidates.length ? rank(candidates, frame, item.params.threshold)
          : { status: 'miss', reason: 'search_too_small' };
      }
    }
    return { ...result, searchStage, searchedRegion: normalize(search, frame) };
  }

  // Local, mapped and full searches can all miss. Keep the exact input of
  // the returned attempt, which is not necessarily the last attempt made.
  const searchAt = trace ? async (item, stage, retry) => {
    const details = { region: item.region };
    const result = await runSearch(item, stage, retry, details);
    trace.set(result, details);
    return result;
  } : runSearch;
  if (!('viewport' in cache)) cache.viewport = detectViewport(frame);
  const mapped = needsMapping(feature, frame, cache.viewport) ? mapWindow(feature, frame, cache.viewport) : feature;
  if (mode !== 'full' && native && mapped !== feature) {
    const original = await searchAt(feature, 'local');
    if (original.status !== 'miss') return original;
  }
  if (mode !== 'full') {
    let result = await searchAt(mapped, mapped === feature ? 'local' : 'viewport');
    if (result.status !== 'miss') return result;
    const retry = !algorithm.match && portraitRetry(feature, frame, cache.viewport);
    if (retry) {
      const alternate = await searchAt(retry.item, 'viewport', retry);
      if (!feature.viewport) alternate.inferredViewport = retry.item.viewport;
      if (alternate.status !== 'miss') return alternate;
      if ((alternate.score ?? 0) > (result.score ?? 0)) result = alternate;
    }
    if (mode === 'local') return result;
    // An explicit full-frame ROI has already covered all possible positions.
    if (mapped.searchRegion && contains(mapped.searchRegion, limit) && feature.kind !== 'text' &&
        !feature.params.scaleFactors) return result;
  }
  return searchAt(mapped, 'full');
}

async function textMatch(frame, search, params, readText, buffers, details) {
  const expected = normalizedText(params.expectedText);
  const scale = search.height < 110 && search.width <= 1500 ? 2 : 1;
  const image = buffers.png ??= cropPng(frame, search, scale);
  const lines = await readText(image, params);
  if (details) details.recognizedText = '';
  const matches = [];
  for (const line of lines) {
    if (details && !matches.length && details.recognizedText.length < 120) {
      const { x0, y0, x1, y1 } = line.bbox;
      const area = normalize({ x: search.x + x0 / scale, y: search.y + y0 / scale,
        width: (x1 - x0) / scale, height: (y1 - y0) / scale }, frame);
      if (intersection(area, details.region)) {
        details.recognizedText = [details.recognizedText, line.text].filter(Boolean).join(' · ').slice(0, 120);
      }
    }
    const text = normalizedText(line.text);
    if (params.textMatch === 'contains' ? !text.includes(expected) : text !== expected) continue;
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
    if (details) matches.at(-1).text = line.text.slice(0, 120);
    // The same phrase twice within one line is also ambiguous.
    if (text.indexOf(expected, start + expected.length) !== -1) {
      if (details) details.recognizedText = matches.at(-1).text;
      return { status: 'ambiguous', reason: 'repeated_text' };
    }
  }
  const result = rank(matches, frame, params.threshold);
  if (details && matches.length) details.recognizedText = matches[0].text;
  return result;
}

async function inspect(frame, feature, options) {
  const trace = new WeakMap();
  const result = frame ? await match(frame, feature, options, trace)
    : compatibleAlgorithm(feature, options?.plugins) ? { status: 'reference' }
      : { status: 'unavailable', reason: 'algorithm_version' };
  const details = trace.get(result) ?? { region: feature.region };
  if (frame && !contains(screen, details.region)) details.region = intersection(details.region, screen);
  const inspection = renderInspection(frame, feature, result, details, { selectColor, samplePattern, sampleChroma });
  return { ...result, inspection };
}

module.exports = { algorithms, extract, match, inspect, sameLayout, separate, defaultSearchMode, normalizedText };
