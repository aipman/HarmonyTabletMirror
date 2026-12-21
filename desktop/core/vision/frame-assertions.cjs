'use strict';

const { pixelRect, cropPng } = require('./view-pixels.cjs');
const { normalizedText } = require('./view-matching.cjs');
const { visionError } = require('../../contracts/errors.cjs');

// A coverage assertion measures every matching pixel, including disconnected
// dots or glyphs. View recognition instead looks for a connected component.
function colorRatio({ width, data }, rect, expected, tolerance) {
  const [r, g, b] = expected.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16));
  let count = 0;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    let i = (y * width + rect.x) * 4;
    for (let x = 0; x < rect.width; x++, i += 4) {
      if (Math.abs(data[i] - r) <= tolerance && Math.abs(data[i + 1] - g) <= tolerance &&
          Math.abs(data[i + 2] - b) <= tolerance) count++;
    }
  }
  return count / (rect.width * rect.height);
}

async function observeText(frame, rect, readText, language, textMode) {
  // Double very small labels, but keep larger glyphs at native resolution.
  const scale = rect.height < 64 && rect.width <= 1500 ? 2 : 1;
  const image = cropPng(frame, rect, scale);
  try {
    const lines = await readText(image, { language, textMode });
    return lines.map(({ text, confidence }) => ({
      text: text.trim(), normalized: normalizedText(text),
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence / 100)) : 0,
    })).filter(line => line.normalized);
  } catch {
    return null;
  }
}

function checkText(lines, { expected, op = 'contains', minConfidence = 0.55 }) {
  const target = normalizedText(expected);
  if (!target || !['contains', 'equals', 'not_contains'].includes(op)) {
    throw visionError('INVALID_ARGUMENT', '文字断言参数无效');
  }
  const result = { op, minConfidence, actual: '', confidence: 0 };
  if (!lines?.length) return { ...result, reason: lines ? 'OCR_EMPTY' : 'OCR_FAILED' };

  const negative = op === 'not_contains';
  let match, strongest = lines[0], weakest = lines[0];
  for (const line of lines) {
    if (line.confidence > strongest.confidence) strongest = line;
    if (line.confidence < weakest.confidence) weakest = line;
    const found = op === 'equals' ? line.normalized === target : line.normalized.includes(target);
    if (found && (!match || line.confidence > match.confidence)) match = line;
  }
  // A confidently read heading does not prove that other illegible lines
  // lack the forbidden text. Fail closed rather than treating silence as proof.
  const evidence = match ?? (negative ? weakest : strongest);
  result.confidence = evidence.confidence;
  result.actual = evidence.text.slice(0, 160);
  if (!result.confidence || result.confidence < minConfidence) result.reason = 'OCR_LOW_CONFIDENCE';
  else if (negative && match) result.reason = 'TEXT_FOUND';
  else if (!negative && !match) result.reason = 'TEXT_NOT_FOUND';
  return result;
}

async function assertFrame(frame, checks, readText) {
  const cache = new Map();
  const results = [];
  for (const [index, check] of checks.entries()) {
    const { kind, label, caseId, expected } = check;
    const rect = check.region ? pixelRect(check.region, frame) : { x: 0, y: 0, width: frame.width, height: frame.height };
    const box = [rect.x, rect.y, rect.width, rect.height].join(':');
    let evidence;
    if (kind === 'text') {
      const { language = 'chi_sim', textMode = 'sparse' } = check;
      const key = box + ':' + language + ':' + textMode;
      if (!cache.has(key)) cache.set(key, await observeText(frame, rect, readText, language, textMode));
      evidence = checkText(cache.get(key), check);
    } else if (kind === 'color') {
      const { tolerance = 30, minRatio = 0.05 } = check;
      const key = box + ':' + expected + ':' + tolerance;
      if (!cache.has(key)) cache.set(key, colorRatio(frame, rect, expected, tolerance));
      const actual = cache.get(key);
      evidence = { tolerance, minRatio, actual };
      if (actual < minRatio) evidence.reason = 'COLOR_RATIO_LOW';
    } else throw visionError('INVALID_ARGUMENT', '不支持的画面断言');
    results.push({ index, kind, ...(label && { label }), ...(caseId && { caseId }), expected,
      status: evidence.reason ? 'failed' : 'passed', ...evidence });
  }
  return results.some(item => item.reason)
    ? { status: 'failed', reason: 'ASSERTION_FAILED', checks: results }
    : { status: 'passed', checks: results };
}

module.exports = { assertFrame };
