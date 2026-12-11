'use strict';

const { parentPort } = require('node:worker_threads');
const { extract, match, sameLayout, separate } = require('./view-matching.cjs');
const { decode, cropPng, pixelRect } = require('./view-pixels.cjs');
const { createLocalOcr } = require('./view-ocr.cjs');
const { visionError } = require('./view-contract.cjs');

const ocr = createLocalOcr();

function matcher(frame) {
  const text = new Map();
  const readText = async (image, params) => {
    const { createHash } = require('node:crypto');
    const key = params.language + ':' + params.textMode + ':' + createHash('sha1').update(image).digest('base64');
    if (!text.has(key)) text.set(key, ocr.readText(image, params));
    return text.get(key);
  };
  const results = new Map();
  return (feature, restrict) => {
    const key = restrict ? feature.featureId + ':' + JSON.stringify(restrict) : feature.featureId;
    if (!key) return match(frame, feature, { readText, restrict });
    if (!results.has(key)) results.set(key, match(frame, feature, { readText, restrict }));
    return results.get(key);
  };
}

async function evaluate(frame, compare, features, restrict) {
  const relevant = features.filter(feature => feature.role !== 'draft' && sameLayout(feature.aspect, frame));
  const required = relevant.filter(feature => feature.role === 'required');
  const evidence = [];
  if (!required.length) return { status: 'unrecognized', evidence };
  for (const item of required) {
    const result = await compare(item, restrict);
    evidence.push({ featureId: item.featureId, kind: item.kind, threshold: item.params.threshold, ...result });
    if (result.status !== 'matched') {
      return { status: result.status === 'ambiguous' ? 'ambiguous' : 'unrecognized', evidence };
    }
  }

  let support = 0;
  const auxiliary = relevant.filter(feature => feature.role === 'support');
  for (const item of auxiliary) {
    const result = await compare(item, restrict);
    evidence.push({ featureId: item.featureId, kind: item.kind, threshold: item.params.threshold, ...result });
    if (result.status === 'matched') support++;
  }
  const area = ({ bounds }) => bounds.width * bounds.height;
  const anchor = evidence.slice(0, required.length).reduce((a, b) => area(a) <= area(b) ? a : b);
  const { bounds, featureId, kind, score, threshold } = anchor;
  return { status: 'matched', bounds, matchFeature: { featureId, kind, score, threshold }, evidence, support };
}

async function recognize(frame, compare, views, diagnostics = false) {
  const matches = [];
  const uncertain = [];
  const details = [];
  for (const view of views) {
    const result = await evaluate(frame, compare, view.features.filter(item => !item.targetId));
    if (diagnostics) details.push({ viewId: view.viewId, ...result });
    if (result.status === 'matched') {
      const { bounds, matchFeature, support } = result;
      matches.push({ viewId: view.viewId, bounds, matchFeature, support });
    }
    if (result.status === 'ambiguous') uncertain.push(view.viewId);
  }
  matches.sort((a, b) => b.support - a.support);
  const [first, next] = matches;
  let conclusion;
  if (first && !uncertain.length && (!next || first.support > next.support)) {
    const { viewId, bounds, matchFeature } = first;
    conclusion = { status: 'matched', viewId, bounds, matchFeature };
  } else if (first || uncertain.length) {
    conclusion = { status: 'ambiguous', candidates: [...matches.map(item => item.viewId), ...uncertain] };
  } else {
    conclusion = { status: 'unrecognized', reason: views.length ? 'no_matching_view' : 'no_registered_views' };
  }
  return diagnostics ? { ...conclusion, diagnostics: details } : conclusion;
}

async function locate(frame, compare, view, targetId, restrict) {
  const variants = new Map();
  for (const feature of view.features.filter(item => item.targetId === targetId)) {
    const state = feature.state ?? null;
    if (!variants.has(state)) variants.set(state, []);
    variants.get(state).push(feature);
  }
  if (!variants.size) return { status: 'unrecognized', reason: 'no_registered_target' };
  const matches = [];
  const ambiguous = [];
  for (const [state, features] of variants) {
    const result = await evaluate(frame, compare, features, restrict);
    if (result.status === 'matched') {
      const bounds = result.evidence.filter(item => features.some(f => f.featureId === item.featureId && f.role === 'required'))
        .map(item => item.bounds);
      if (bounds.some(box => separate(box, result.bounds))) ambiguous.push(state);
      else matches.push({ state, bounds: result.bounds, matchFeature: result.matchFeature });
    }
    if (result.status === 'ambiguous') ambiguous.push(state);
  }
  if (matches.length > 1 || ambiguous.length) {
    return { status: 'ambiguous', reason: 'multiple_targets', states: [...matches.map(item => item.state), ...ambiguous] };
  }
  return matches.length ? { status: 'matched', ...matches[0] } : { status: 'unrecognized', reason: 'no_matching_target' };
}

function rowFor({ y, height }) {
  const top = Math.max(0, y - height * 0.55);
  const bottom = Math.min(1, y + height * 1.55);
  return { x: 0, y: top, width: 1, height: bottom - top };
}

const operations = {
  extract({ frame, samples, feature }) {
    const saved = extract(frame, samples, feature);
    const decoded = decode(frame);
    const box = pixelRect(feature.region, decoded);
    const preview = box.width * box.height <= 1_000_000 ? cropPng(decoded, box) : undefined;
    return { feature: saved, preview };
  },
  async test({ frame, feature }) {
    return matcher(decode(frame))(feature);
  },
  async probe({ frame, references, samples, features }) {
    const decoded = decode(frame);
    const sampleMatchers = samples.map(sample => matcher(decode(sample.frame)));
    const decodedReferences = references.map(decode);
    const results = [];
    for (const [index, feature] of features.entries()) {
      const start = performance.now();
      let prepared;
      try {
        prepared = extract({ ...decoded, mime: 'image/rgba' },
          decodedReferences.map(ref => ({ ...ref, mime: 'image/rgba' })), feature);
      } catch (error) {
        if (!error.code) throw error;
        results.push({ status: 'unavailable', reason: error.code, message: error.message });
        continue;
      }
      const prepareMs = performance.now() - start;
      prepared.featureId = 'probe-' + index;
      const resultsForFrames = [];
      let hit = 0, positive = 0, falseHit = 0, negative = 0, uncertain = 0;
      for (const [sampleIndex, sample] of samples.entries()) {
        const measurement = performance.now();
        const result = await sampleMatchers[sampleIndex](prepared);
        const matched = result.status === 'matched';
        if (sample.expected === true) {
          positive++;
          if (matched) hit++;
        } else if (sample.expected === false) {
          negative++;
          if (matched) falseHit++;
        }
        if (result.status === 'unavailable' || result.status === 'ambiguous') uncertain++;
        resultsForFrames.push({ frameId: sample.frame.frameId, expected: sample.expected, ...result, matchMs: performance.now() - measurement });
      }
      results.push({ status: 'tested', algorithmId: prepared.algorithmId, params: prepared.params, prepareMs,
        hit, positive, falseHit, negative, uncertain, samples: resultsForFrames });
    }
    return { results };
  },
  recognize({ frame, views, diagnostics }) {
    const decoded = decode(frame);
    return recognize(decoded, matcher(decoded), views, diagnostics);
  },
  async locate({ frame, views, viewId, targetId, sameRowAs }) {
    const decoded = decode(frame);
    const compare = matcher(decoded);
    const recognized = await recognize(decoded, compare, views);
    if (recognized.status !== 'matched' || recognized.viewId !== viewId) {
      return { status: recognized.status === 'ambiguous' ? 'ambiguous' : 'unrecognized',
        reason: 'view_not_confirmed', observed: recognized };
    }
    const view = views.find(item => item.viewId === viewId);
    let restrict;
    if (sameRowAs) {
      const anchor = await locate(decoded, compare, view, sameRowAs);
      if (anchor.status !== 'matched') return { status: anchor.status, reason: 'row_anchor_not_confirmed', observed: recognized };
      restrict = rowFor(anchor.bounds);
    }
    const target = await locate(decoded, compare, view, targetId, restrict);
    if (target.status !== 'matched') return { ...target, observed: recognized };
    const { x, y, width, height } = target.bounds;
    return { ...target, point: { x: x + width / 2, y: y + height / 2 }, observed: recognized };
  },
};

parentPort.on('message', async ({ operation, args }) => {
  try {
    if (!Object.hasOwn(operations, operation)) throw visionError('INVALID_ARGUMENT', '未知视图操作');
    parentPort.postMessage({ value: await operations[operation](args) });
  } catch (error) {
    parentPort.postMessage({ error: { code: error.code || 'MATCH_FAILED', message: error.message } });
  }
});
