'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createFeaturePlugins } = require('./feature-plugins.cjs');
const { extract, match, inspect, sameLayout, separate } = require('./view-matching.cjs');
const { decode, cropPng, pixelRect } = require('./view-pixels.cjs');
const { createLocalOcr } = require('./view-ocr.cjs');
const { assertFrame } = require('./frame-assertions.cjs');
const { visionError } = require('../../contracts/errors.cjs');

const ocr = createLocalOcr();
const plugins = createFeaturePlugins(workerData?.features);

function matcher(frame, searchMode) {
  const cache = {};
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
    const options = { readText, restrict, searchMode, cache, plugins };
    if (!key) return match(frame, feature, options);
    if (!results.has(key)) results.set(key, match(frame, feature, options));
    return results.get(key);
  };
}

// A global retry must not turn a single icon into two independent pieces of evidence.
function deduplicate(evidence, features) {
  for (const [index, item] of evidence.entries()) {
    if (item.status !== 'matched' || item.searchStage !== 'full') continue;
    const duplicate = evidence.some((other, i) => other.status === 'matched' && other.kind === item.kind &&
      (other.searchStage !== 'full' || i < index) && separate(features[index].region, features[i].region) &&
      !separate(item.bounds, other.bounds));
    if (duplicate) {
      item.status = 'miss';
      item.reason = 'reused_match';
    }
  }
}

function groupFeatures(features) {
  const groups = new Map();
  for (const feature of features) {
    const groupId = feature.variantOf ?? feature.featureId;
    if (!groups.has(groupId)) groups.set(groupId, []);
    groups.get(groupId).push(feature);
  }
  return [...groups.values()];
}

async function compareGroup(compare, group, restrict, uniquePosition = false) {
  const results = [];
  for (const feature of group) {
    const { featureId, kind, variantOf } = feature;
    const evidence = { featureId, kind, threshold: feature.params.threshold,
      ...(variantOf ? { variantOf } : {}), ...await compare(feature, restrict) };
    results.push({ feature, evidence });
  }
  const matched = results.filter(item => item.evidence.status === 'matched');
  const ambiguous = results.find(item => item.evidence.status === 'ambiguous');
  const best = matched.length
    ? matched.reduce((a, b) => a.evidence.score >= b.evidence.score ? a : b)
    : ambiguous ?? results.find(item => item.evidence.status === 'miss') ?? results[0];
  const evidence = { ...best.evidence };
  const { feature } = best;
  if (group.length > 1 || feature.variantOf) {
    evidence.featureGroupId = feature.variantOf ?? feature.featureId;
    evidence.variants = results.map(item => item.evidence);
  }
  if (uniquePosition && matched.length && (ambiguous || matched.some((item, index) =>
    matched.slice(index + 1).some(other => separate(item.evidence.bounds, other.evidence.bounds))))) {
    evidence.status = 'ambiguous';
    evidence.reason = 'multiple_variant_positions';
  }
  return { feature, evidence };
}

function matchAnchor(evidence) {
  const area = ({ bounds }) => bounds.width * bounds.height;
  const anchor = evidence.reduce((a, b) => area(a) <= area(b) ? a : b);
  const { bounds, featureId, kind, score, threshold, searchStage, featureGroupId, variantOf } = anchor;
  const matchFeature = { featureId, kind, score, threshold, searchStage,
    ...(featureGroupId ? { featureGroupId } : {}), ...(variantOf ? { variantOf } : {}) };
  return { bounds, matchFeature };
}

async function evaluate(frame, compare, features, restrict, uniquePosition = false) {
  const groups = groupFeatures(features.filter(feature => feature.role !== 'draft'));
  const hasNativeRequired = features.some(item => item.role === 'required' && sameLayout(item.aspect, frame));
  const relevant = hasNativeRequired ? groups.filter(group => group.some(item => sameLayout(item.aspect, frame))) : groups;
  const required = relevant.filter(group => group.some(item => item.role === 'required'));
  const evidence = [];
  if (!required.length) return { status: 'unrecognized', evidence };
  const selected = [];
  for (const group of required) {
    const { feature, evidence: result } = await compareGroup(compare, group, restrict, uniquePosition);
    evidence.push(result);
    selected.push(feature);
    if (result.status !== 'matched') {
      return { status: result.status === 'ambiguous' ? 'ambiguous' : 'unrecognized', evidence };
    }
  }
  deduplicate(evidence, selected);
  if (evidence.some(item => item.status !== 'matched')) return { status: 'unrecognized', evidence };

  const anchor = matchAnchor(evidence);
  const requiredBounds = evidence.map(item => item.bounds);
  let support = 0;
  const auxiliary = relevant.filter(group => group.every(item => item.role === 'support'));
  for (const group of auxiliary) {
    const { evidence: result } = await compareGroup(compare, group, restrict, uniquePosition);
    evidence.push(result);
    if (result.status === 'matched') support++;
  }
  return { status: 'matched', ...anchor, evidence, support, requiredBounds };
}

async function compareView(frame, compare, features) {
  const groups = groupFeatures(features.filter(item => !item.targetId && item.role !== 'draft'));
  const evidence = [];
  const selected = [];
  for (const group of groups) {
    const { feature, evidence: result } = await compareGroup(compare, group);
    evidence.push(result);
    selected.push(feature);
  }
  deduplicate(evidence, selected);
  const hits = evidence.filter(item => item.status === 'matched');
  const uncertain = evidence.some(item => item.status === 'ambiguous');
  if (!hits.length) return { status: uncertain ? 'ambiguous' : 'unrecognized', evidence };
  return {
    status: 'matched', ...matchAnchor(hits), evidence,
    similarity: hits.reduce((sum, hit) => sum + Math.max(0, Math.min(1, hit.score)), 0) / groups.length,
    matchedFeatureCount: hits.length, featureCount: groups.length,
    needsReview: hits.length < groups.length || hits.length === 1 || hits.some(item => item.searchStage !== 'local'),
  };
}

// Fast requests still check competing pages in the same frame. Only the search
// area changes, so a local match does not claim uniqueness outside that area.
function searchPlan(frame, { views, mode = 'normal', searchMode, expectedViewId, priorityViewIds = [] }) {
  const quick = mode === 'fast' || mode === 'expected';
  const effective = searchMode ?? (quick ? 'local' : undefined);
  const compare = matcher(frame, effective);
  if (quick && (expectedViewId || priorityViewIds.length)) {
    const priority = new Set(priorityViewIds);
    const order = view => view.viewId === expectedViewId ? 0 : priority.has(view.viewId) ? 1 : 2;
    views = [...views].sort((a, b) => order(a) - order(b));
  }
  const complete = effective !== 'local';
  const scope = mode === 'normal' ? undefined : {
    mode, coverage: complete ? 'complete' : 'local', complete,
    assessedViews: views.length, totalViews: views.length,
    ...(expectedViewId ? { expectedViewId } : {}),
  };
  return { compare, views, scope, quick };
}

async function recognize(frame, { compare, views, scope }, diagnostics = false, strict = false, evidenceFor) {
  const matches = [];
  const uncertain = [];
  const details = [];
  for (const view of views) {
    const result = strict
      ? await evaluate(frame, compare, view.features.filter(item => !item.targetId))
      : await compareView(frame, compare, view.features);
    if (diagnostics || view.viewId === evidenceFor) details.push({ viewId: view.viewId, ...result });
    if (result.status === 'matched') {
      const { status, evidence, ...match } = result;
      matches.push({ viewId: view.viewId, ...match });
    }
    if (result.status === 'ambiguous') uncertain.push(view.viewId);
  }
  matches.sort((a, b) => strict ? b.support - a.support : b.similarity - a.similarity);
  const [first, next] = matches;
  let conclusion;
  if (first && !uncertain.length && (!next || (strict && first.support > next.support))) {
    const { viewId, bounds, matchFeature } = first;
    conclusion = { status: 'matched', viewId, bounds, matchFeature };
    if (!strict) conclusion.needsReview = first.needsReview;
  } else if (first || uncertain.length) {
    conclusion = { status: 'ambiguous', candidates: [...matches.map(item => item.viewId), ...uncertain] };
  } else {
    conclusion = { status: 'unrecognized', reason: views.length ? 'no_matching_view' : 'no_registered_views' };
  }
  if (!strict) conclusion.matches = matches;
  if (scope) conclusion.scope = scope;
  if (diagnostics || evidenceFor) conclusion.diagnostics = details;
  return conclusion;
}

async function locate(frame, compare, view, targetId, restrict, evidence) {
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
    const result = await evaluate(frame, compare, features, restrict, true);
    if (evidence) evidence.push(...result.evidence.map(item => ({ ...item, state })));
    if (result.status === 'matched') {
      if (result.requiredBounds.some(box => separate(box, result.bounds))) ambiguous.push(state);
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
  assertFrame({ frame, checks }) {
    return assertFrame(decode(frame), checks, ocr.readText);
  },
  extract({ frame, samples, feature, referenceLayout }) {
    const decoded = decode(frame);
    const saved = extract({ ...decoded, mime: 'image/rgba' }, samples, feature, referenceLayout, plugins);
    const box = pixelRect(saved.region, decoded);
    const preview = box.width * box.height <= 1_000_000 ? cropPng(decoded, box) : undefined;
    return { feature: saved, preview };
  },
  async test({ frame, feature, searchMode }) {
    return matcher(decode(frame), searchMode)(feature);
  },
  async inspect({ frame, feature }) {
    return inspect(frame && decode(frame), feature, { readText: ocr.readText, plugins });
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
          decodedReferences.map(ref => ({ ...ref, mime: 'image/rgba' })), feature, undefined, plugins);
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
  async recognize({ frame, diagnostics, verifyExpected, ...options }) {
    const decoded = decode(frame);
    const plan = searchPlan(decoded, options);
    const observed = await recognize(decoded, plan, diagnostics, false, options.evidenceFor);
    if (verifyExpected === true && options.mode === 'expected' &&
        observed.status === 'matched' && observed.viewId === options.expectedViewId) {
      const view = plan.views.find(item => item.viewId === observed.viewId);
      const required = await evaluate(decoded, plan.compare, view.features.filter(item => !item.targetId));
      if (required.status !== 'matched') {
        return { status: 'unrecognized', reason: 'required_not_confirmed', matches: observed.matches,
          scope: plan.scope, ...(observed.diagnostics ? { diagnostics: observed.diagnostics } : {}) };
      }
    }
    return observed;
  },
  async locate({ frame, viewId, targetId, sameRowAs, ...options }) {
    const decoded = decode(frame);
    const plan = searchPlan(decoded, options);
    const { compare, views, scope, quick } = plan;
    const coverage = scope ? { scope } : {};
    // A strict parent check alone can hide a competing partial match. Use
    // the same cached comparisons to veto unsafe actions before locating.
    const observed = quick && await recognize(decoded, plan, false, false, options.evidenceFor);
    if (quick && (observed.status !== 'matched' || observed.viewId !== viewId)) {
      return { status: observed.status === 'ambiguous' ? 'ambiguous' : 'unrecognized',
        reason: 'view_not_confirmed', observed, ...coverage };
    }
    const recognized = await recognize(decoded, plan, false, true);
    if (options.evidenceFor && observed) {
      recognized.matches = observed.matches;
      recognized.diagnostics = observed.diagnostics;
    }
    if (recognized.status !== 'matched' || recognized.viewId !== viewId) {
      return { status: recognized.status === 'ambiguous' ? 'ambiguous' : 'unrecognized',
        reason: 'view_not_confirmed', observed: recognized, ...coverage };
    }
    const view = views.find(item => item.viewId === viewId);
    let restrict;
    if (sameRowAs) {
      const anchor = await locate(decoded, compare, view, sameRowAs);
      if (anchor.status !== 'matched') return { status: anchor.status, reason: 'row_anchor_not_confirmed', observed: recognized, ...coverage };
      restrict = rowFor(anchor.bounds);
    }
    const targetEvidence = options.evidenceFor ? [] : undefined;
    const target = await locate(decoded, compare, view, targetId, restrict, targetEvidence);
    if (targetEvidence) target.targetEvidence = targetEvidence;
    if (target.status !== 'matched') return { ...target, observed: recognized, ...coverage };
    const { x, y, width, height } = target.bounds;
    return { ...target, point: { x: x + width / 2, y: y + height / 2 }, observed: recognized, ...coverage };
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
