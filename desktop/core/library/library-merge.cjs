'use strict';

const { createHash } = require('node:crypto');
const { z } = require('zod');
const { visionError } = require('../../contracts/errors.cjs');
const { viewSchemas, region } = require('../../contracts/view-contract.cjs');
const { sequenceSchemas } = require('../../contracts/sequence-contract.cjs');
const { testCaseSchemas } = require('../../contracts/test-case-contract.cjs');
const { checkBoundSequence } = require('../test-cases/test-case-rules.cjs');
const { maxViewsPerApp, maxFeaturesPerView, validateTransition, sameLinkSlot } = require('../views/view-rules.cjs');

const tables = ['groups', 'views', 'links', 'sequences'];
const projectTables = [...tables, 'testCases'];
const tablesFor = data => data && Object.hasOwn(data, 'testCases') ? projectTables : tables;
const counters = keys => Object.fromEntries(keys.map(key => [key, 0]));
const invalid = () => { throw visionError('LIBRARY_INVALID', '导入文件中的视图或步骤数据无效'); };
const missing = () => { throw visionError('LIBRARY_REFERENCE_MISSING', '导入文件中的视图、特征或跳转引用不完整'); };
const limit = () => { throw visionError('LIMIT_REACHED', '导入后数据量超出视图库、步骤库或用例库上限'); };

const id = viewSchemas.getViewDetails.shape.viewId;
const featureSchema = viewSchemas.createViewFeature.shape.feature.safeExtend({
  featureId: id, aspect: z.number().positive(), viewport: region.optional(),
  algorithmId: id.optional(), algorithmVersion: z.number().int().positive().optional(),
  signature: z.unknown().optional(),
});
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const schemas = {
  groups: viewSchemas.createViewGroup.extend({ groupId: id }),
  views: viewSchemas.createView.extend({ viewId: id, features: z.array(featureSchema).max(maxFeaturesPerView) }),
  links: viewSchemas.linkViews.extend({ linkId: id }),
  sequences: sequenceSchemas.saveSequence.extend({
    sequenceId: id, revision: z.number().int().positive(), stepCount: z.number().int().positive(),
    createdAt: timestamp, updatedAt: timestamp,
  }),
  testCases: testCaseSchemas.saveTestCase.safeExtend({
    ...testCaseSchemas.removeTestCase.shape,
    stepCount: z.number().int().positive(), automatedCount: z.number().int().nonnegative(),
    createdAt: timestamp, updatedAt: timestamp,
  }),
};

const byte = z.number().int().min(0).max(255);
const rgb = z.tuple([byte, byte, byte]);
const dimension = z.number().int().positive().max(64);
const pattern = z.strictObject({
  size: z.strictObject({ width: dimension, height: dimension }),
  points: z.array(z.array(z.number().int().min(-255).max(255)).max(5)).min(1).max(4096),
  sum: z.number().nonnegative(), variance: z.number().nonnegative(), edgeCount: z.number().int().nonnegative(),
});
const json = z.json();

// Extraction adds the signature after the public feature contract is checked.
// Imported data must be safe to pass directly to the matching worker.
function validateSignature({ kind, signature, params }) {
  if (kind === 'text') {
    if (signature !== undefined) invalid();
  } else if (kind === 'color') {
    if (!rgb.safeParse(signature).success) invalid();
  } else if (kind === 'template' || kind === 'contour') {
    if (!pattern.safeParse(signature).success) invalid();
    const { points, size } = signature;
    for (const point of points) {
      const [x, y, value] = point;
      if ((point.length !== 3 && point.length !== 5) || (params.colorWeight > 0 && point.length !== 5) ||
          x < 0 || y < 0 || x >= size.width || y >= size.height || value < 0 || (kind === 'contour' && value > 2)) invalid();
    }
  } else if (!json.safeParse(signature).success) invalid();
}

function checkLimits(data) {
  let count = 0;
  for (const key of tablesFor(data)) {
    if (!Array.isArray(data?.[key])) invalid();
    count += data[key].length;
  }
  if (count > 100_000) limit();
  for (const rows of [data.views, data.groups]) {
    const perApp = new Map();
    for (const row of rows) {
      if (!row) invalid();
      const total = (perApp.get(row.appId) ?? 0) + 1;
      if (total > maxViewsPerApp) limit();
      perApp.set(row.appId, total);
    }
  }
  for (const { features } of data.views) {
    if (!Array.isArray(features)) invalid();
    count += features.length;
    if (features.length > maxFeaturesPerView || count > 100_000) limit();
  }
}

function indexBy(rows, key) {
  const byId = new Map(rows.map(row => [row[key], row]));
  if (byId.size !== rows.length) invalid();
  return byId;
}

function linkIndex() {
  const slots = new Map();
  return link => {
    const { fromViewId, toViewId, action, targetId } = link;
    const slot = JSON.stringify(targetId ? [fromViewId, targetId] : [fromViewId, null, toViewId, action]);
    const entries = slots.get(slot) ?? [];
    const existing = entries.find(item => sameLinkSlot(item, link));
    if (existing) return existing;
    entries.push(link);
    slots.set(slot, entries);
  };
}

// Older bindings may point to a deleted or modified sequence. Preserve them
// as unresolved, and apply the normal save rules to each executable binding.
function validateCases(rows, sequences) {
  try {
    const cases = rows.map(row => schemas.testCases.parse(row));
    indexBy(cases, 'caseId');
    for (const { steps, stepCount, automatedCount } of cases) {
      if (stepCount !== steps.length || steps.filter(s => s.sequenceId).length !== automatedCount) invalid();
      let count = 0;
      for (const step of steps) {
        if (!step.sequenceId) continue;
        const target = sequences.get(step.sequenceId);
        if (target?.revision === step.sequenceRevision) count = checkBoundSequence(target.steps, count);
      }
    }
    return cases;
  } catch {
    throw visionError('LIBRARY_INVALID', '导入文件中的测试用例数据无效');
  }
}

function countStaleBindings(data) {
  if (!data.testCases?.length) return 0;
  const sequences = indexBy(data.sequences, 'sequenceId');
  let count = 0;
  for (const { steps } of data.testCases) {
    for (const step of steps) {
      if (step.sequenceId && sequences.get(step.sequenceId)?.revision !== step.sequenceRevision) count++;
    }
  }
  return count;
}

function validateLibrary(input) {
  checkLimits(input);
  if (Object.keys(input).some(key => !projectTables.includes(key))) invalid();
  const data = {};
  try {
    for (const key of tables) data[key] = input[key].map(row => schemas[key].parse(row));
    for (const view of data.views) view.features.forEach(validateSignature);
  } catch {
    invalid();
  }
  for (const rows of [data.groups, data.views]) {
    if (new Set(rows.map(row => JSON.stringify([row.appId, row.name]))).size !== rows.length) invalid();
  }
  const groups = indexBy(data.groups, 'groupId');
  const views = indexBy(data.views, 'viewId');
  const links = indexBy(data.links, 'linkId');
  const sequences = indexBy(data.sequences, 'sequenceId');
  const featureIds = new Set();
  for (const view of data.views) {
    if (view.groupId && groups.get(view.groupId)?.appId !== view.appId) missing();
    const features = indexBy(view.features, 'featureId');
    for (const item of view.features) {
      if (featureIds.has(item.featureId)) invalid();
      featureIds.add(item.featureId);
      if (item.variantOf) {
        const base = features.get(item.variantOf);
        if (!base || base.variantOf || base.targetId !== item.targetId || base.state !== item.state) missing();
      }
    }
  }
  const rememberLink = linkIndex();
  for (const link of data.links) {
    const from = views.get(link.fromViewId), to = views.get(link.toViewId);
    if (!from || !to) missing();
    validateTransition(from, to, link);
    if (rememberLink(link)) invalid();
  }
  for (const { steps, stepCount } of data.sequences) {
    if (stepCount !== steps.length) invalid();
    for (const step of steps) {
      if ((step.viewId && !views.has(step.viewId)) || (step.linkId && !links.get(step.linkId)?.targetId)) missing();
    }
  }
  if (input.testCases) data.testCases = validateCases(input.testCases, sequences);
  return data;
}

function selectLibrary(data, scope) {
  if (scope === 'project') return { testCases: [], ...data };
  if (scope === 'all') return Object.fromEntries(tables.map(key => [key, data[key]]));
  if (scope !== 'sequences') invalid();
  const linkIds = new Set(), viewIds = new Set();
  let allViews = false;
  for (const { steps } of data.sequences) {
    for (const step of steps) {
      if (step.linkId) linkIds.add(step.linkId);
      if (step.viewId) viewIds.add(step.viewId);
      // An unrestricted recognition depends on the whole candidate set.
      if (step.type === 'recognize_view' && !step.viewId) allViews = true;
    }
  }
  const links = data.links.filter(link => linkIds.has(link.linkId));
  for (const link of links) {
    viewIds.add(link.fromViewId);
    viewIds.add(link.toViewId);
  }
  const views = data.views.filter(view => allViews || viewIds.has(view.viewId));
  const groupIds = new Set(views.map(view => view.groupId));
  return { groups: data.groups.filter(group => groupIds.has(group.groupId)), views, links, sequences: data.sequences };
}

// Preview and commit must allocate the same IDs, including when an existing
// library already holds a different object with the source ID.
function reserveId(used, original) {
  let value = original;
  for (let n = 1; used.has(value); n++) {
    const hex = createHash('sha256').update(JSON.stringify([original, n])).digest('hex');
    value = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
  }
  used.add(value);
  return value;
}

function viewContent({ groupId, viewType, description, features }) {
  // Compare variant relationships by position so remapped IDs do not turn a
  // second import into another copy of the same view.
  const position = new Map(features.map(({ featureId }, i) => [featureId, i]));
  return { groupId: groupId ?? null, viewType, description, features: features.map(({ featureId, variantOf, ...rest }) =>
    ({ ...rest, variantOf: position.get(variantOf) })) };
}

function sequenceContent({ description, steps }) {
  return { description, steps };
}

function caseContent({ preconditions, postconditions, steps }) {
  return { preconditions, postconditions, steps };
}

// Match persisted JSON semantics across process boundaries. Object property
// order and optional fields omitted during serialization are not differences.
function fingerprint(value) {
  const json = JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

function nameIndex(rows, incoming, content, maxLength, field = 'name') {
  const key = (row, name = row[field]) => JSON.stringify([row.appId, name]);
  const reserved = new Set(incoming.map(row => key(row)));
  const occupied = new Set(), exact = new Map(), aliases = new Map(), next = new Map();
  function register(row) {
    const id = key(row);
    const digest = fingerprint(content(row));
    occupied.add(id);
    exact.set(id + digest, row);
    const alias = /^(.*) \([1-9][0-9]*\)$/s.exec(row[field]);
    if (alias && !reserved.has(id)) aliases.set(key(row, alias[1]) + digest, row);
  }
  rows.forEach(register);
  function find(row) {
    const id = key(row);
    if (!occupied.has(id)) return { name: row[field] };
    // Leave room for ' (100000)' without splitting a surrogate pair.
    const stem = row[field].slice(0, maxLength - 9).replace(/[\uD800-\uDBFF]$/, '');
    const prefix = key(row, stem);
    const digest = fingerprint(content(row));
    const existing = exact.get(id + digest) ?? aliases.get(prefix + digest);
    if (existing) return { existing };
    // A sequence library may contain thousands of entries with the same name.
    let n = next.get(prefix) ?? 2, name;
    do { name = stem + ' (' + n++ + ')'; }
    while (occupied.has(key(row, name)) || reserved.has(key(row, name)));
    next.set(prefix, n);
    return { name };
  }
  return { register, find };
}

function remapBinding(step, mappings, sequenceIds) {
  if (!step.sequenceId) return step;
  const mapping = mappings.get(step.sequenceId);
  if (mapping) {
    const { originalRevision, target } = mapping;
    if (originalRevision === step.sequenceRevision) {
      return { ...step, sequenceId: target.sequenceId, sequenceRevision: target.revision };
    }
    // Only a strictly older revision is guaranteed to stay stale after edits.
    if (step.sequenceRevision < target.revision) return { ...step, sequenceId: target.sequenceId };
  }
  if (!sequenceIds.has(step.sequenceId)) return step;
  // An unrelated local sequence may have the same ID and revision, now
  // or in the future. Keep a stable orphan ID across preview and re-import.
  let n = 0, sequenceId;
  do { sequenceId = 'missing-' + fingerprint([step.sequenceId, step.sequenceRevision, n++]); }
  while (sequenceIds.has(sequenceId));
  return { ...step, sequenceId };
}

function mergeLibrary(current, incoming) {
  const keys = tablesFor(incoming);
  const data = Object.fromEntries(keys.map(key => [key, [...(current[key] ?? [])]]));
  const counts = counters(keys), skipped = counters(keys), renamed = counters(keys);
  const renameIds = { groups: new Map(), views: new Map(), links: new Map() };
  const used = {
    groups: new Set(data.groups.map(g => g.groupId)), views: new Set(data.views.map(v => v.viewId)),
    links: new Set(data.links.map(l => l.linkId)), sequences: new Set(data.sequences.map(s => s.sequenceId)),
    features: new Set(data.views.flatMap(v => v.features.map(f => f.featureId))),
  };
  // A deleted view can leave a saved step orphaned. An unrelated imported
  // object must never accidentally make that step executable again.
  for (const { steps } of current.sequences) {
    for (const step of steps) {
      if (step.viewId) used.views.add(step.viewId);
      if (step.linkId) used.links.add(step.linkId);
    }
  }
  for (const { steps } of current.testCases ?? []) {
    for (const step of steps) if (step.sequenceId) used.sequences.add(step.sequenceId);
  }
  const add = (key, row) => {
    data[key].push(row);
    counts[key]++;
  };
  const groups = new Map(data.groups.map(group => [JSON.stringify([group.appId, group.name]), group.groupId]));
  for (const group of incoming.groups) {
    const key = JSON.stringify([group.appId, group.name]);
    let groupId = groups.get(key);
    if (groupId) skipped.groups++;
    else {
      groupId = reserveId(used.groups, group.groupId);
      groups.set(key, groupId);
      add('groups', { ...group, groupId });
    }
    renameIds.groups.set(group.groupId, groupId);
  }
  const views = nameIndex(data.views, incoming.views, viewContent, 120);
  for (const item of incoming.views) {
    const view = { ...item, groupId: renameIds.groups.get(item.groupId) ?? null };
    const { existing, name } = views.find(view);
    if (existing) {
      skipped.views++;
      renameIds.views.set(view.viewId, existing.viewId);
      continue;
    }
    if (name !== view.name) renamed.views++;
    const viewId = reserveId(used.views, view.viewId);
    const ids = new Map(view.features.map(f => [f.featureId, reserveId(used.features, f.featureId)]));
    const features = view.features.map(f => ({ ...f, featureId: ids.get(f.featureId),
      ...(f.variantOf && { variantOf: ids.get(f.variantOf) }) }));
    const copy = { ...view, name, viewId, features };
    add('views', copy);
    views.register(copy);
    renameIds.views.set(view.viewId, viewId);
  }
  const rememberLink = linkIndex();
  data.links.forEach(rememberLink);
  for (const item of incoming.links) {
    const link = { ...item, fromViewId: renameIds.views.get(item.fromViewId), toViewId: renameIds.views.get(item.toViewId) };
    const existing = rememberLink(link);
    if (existing) {
      if (fingerprint(existing) !== fingerprint({ ...link, linkId: existing.linkId })) {
        throw visionError('LINK_CONFLICT', '该按钮的起始状态已有其他跳转，请先解除冲突的关联');
      }
      skipped.links++;
    } else {
      link.linkId = reserveId(used.links, item.linkId);
      add('links', link);
    }
    renameIds.links.set(item.linkId, existing?.linkId ?? link.linkId);
  }
  const sequences = nameIndex(data.sequences, incoming.sequences, sequenceContent, 80);
  const bindings = new Map();
  for (const item of incoming.sequences) {
    const steps = item.steps.map(step => ({ ...step,
      ...(step.linkId && { linkId: renameIds.links.get(step.linkId) }),
      ...(step.viewId && { viewId: renameIds.views.get(step.viewId) }),
    }));
    const { existing, name } = sequences.find({ ...item, steps });
    if (existing) {
      bindings.set(item.sequenceId, { originalRevision: item.revision, target: existing });
      skipped.sequences++;
      continue;
    }
    if (name !== item.name) renamed.sequences++;
    const copy = { ...item, name, steps, sequenceId: reserveId(used.sequences, item.sequenceId) };
    add('sequences', copy);
    sequences.register(copy);
    bindings.set(item.sequenceId, { originalRevision: item.revision, target: copy });
  }
  if (incoming.testCases?.length) {
    const sequenceIds = new Set(data.sequences.map(s => s.sequenceId));
    const caseIds = new Set(data.testCases.map(c => c.caseId));
    const cases = nameIndex(data.testCases, incoming.testCases, caseContent, 160, 'title');
    for (const item of incoming.testCases) {
      const steps = item.steps.map(step => remapBinding(step, bindings, sequenceIds));
      const { existing, name: title } = cases.find({ ...item, steps });
      if (existing) {
        skipped.testCases++;
        continue;
      }
      if (title !== item.title) renamed.testCases++;
      const copy = { ...item, title, steps, caseId: reserveId(caseIds, item.caseId) };
      add('testCases', copy);
      cases.register(copy);
    }
  }
  checkLimits(data);
  return { data, counts, skipped, renamed };
}

module.exports = { selectLibrary, mergeLibrary, validateLibrary, countStaleBindings, checkLimits };
