'use strict';

const { randomUUID } = require('node:crypto');
const { signalCheck, visionError } = require('../../contracts/errors.cjs');
const { getOrCreateView } = require('../views/view-rules.cjs');
const { checkBoundSequence } = require('../test-cases/test-case-rules.cjs');
const { checkLimits } = require('./library-merge.cjs');

function viewItem({ viewId, name, appId, groupId, features }) {
  return { id: viewId, name, appId, groupId: groupId ?? null, featureCount: features.length };
}
function sequenceItem({ sequenceId, name, revision, stepCount }) {
  return { id: sequenceId, name, revision, stepCount };
}
function caseItem({ caseId, title, revision, stepCount, automatedCount }) {
  return { id: caseId, name: title, revision, stepCount, automatedCount };
}

async function listItems({ views, sequences, testCases }, { scope, offset, limit, query }, signal) {
  if (scope === 'testCases') {
    const page = await testCases.call('listTestCases', { query, offset, limit }, { signal });
    return { scope, offset, limit, total: page.total, items: page.testCases.map(caseItem) };
  }
  const items = scope === 'sequences'
    ? (await sequences.call('listSequences', {}, { signal })).sequences.map(sequenceItem)
    : await views.transferLibrary(signal, data => ({ result: data.views.map(viewItem) }));
  const term = query.toLowerCase();
  const found = term ? items.filter(row => [row.id, row.name, row.appId].some(s => s?.toLowerCase().includes(term))) : items;
  return { scope, offset, limit, total: found.length, items: found.slice(offset, offset + limit) };
}

function counts(rows) {
  return {
    groups: rows.groups.length, views: rows.views.length, links: rows.links.length,
    features: rows.views.reduce((sum, view) => sum + view.features.length, 0),
    sequences: rows.sequences.length, testCases: rows.testCases.length, caseRuns: rows.runs?.length ?? 0,
  };
}

function newRecords(existing, items, key, verify) {
  let now = existing.reduce((stamp, row) => Math.max(stamp, row.updatedAt), Date.now() - 1);
  return (items || []).map((item, index) => {
    try { verify(item.steps); }
    catch (error) {
      const table = key === 'caseId' ? 'testCases' : 'sequences';
      throw visionError(error.code, error.message + ' · ' + table + '[' + index + ']');
    }
    now++;
    return { ...item, [key]: randomUUID(), revision: 1, stepCount: item.steps.length, createdAt: now, updatedAt: now,
      ...(key === 'caseId' && { automatedCount: item.steps.filter(step => step.sequenceId).length }) };
  });
}

// Prepare everything before writing. New records receive server IDs, so any
// explicitly supplied reference must resolve to an already saved dependency.
function planCreation(data, args) {
  const visual = { groups: data.groups, views: [...data.views], links: data.links };
  const reusedViews = [];
  for (const input of args.views || []) {
    const size = visual.views.length;
    const view = getOrCreateView(visual, input);
    if (size === visual.views.length) reusedViews.push(viewItem(view));
  }
  const viewIds = new Set(data.views.map(item => item.viewId));
  const links = new Map(data.links.map(item => [item.linkId, item]));
  const existing = new Map(data.sequences.map(item => [item.sequenceId, item]));
  function verifyReferences(steps) {
    for (const step of steps) {
      if (step.viewId && !viewIds.has(step.viewId)) throw visionError('VIEW_NOT_FOUND', '找不到已登记的视图');
      if (step.linkId && !links.get(step.linkId)?.targetId) throw visionError('LINK_NOT_FOUND', '找不到可执行的视图跳转');
    }
  }
  const sequences = newRecords(data.sequences, args.sequences, 'sequenceId', verifyReferences);
  const testCases = newRecords(data.testCases, args.testCases, 'caseId', steps => {
    let total = 0;
    for (const step of steps) {
      if (!step.sequenceId) continue;
      const seq = existing.get(step.sequenceId);
      if (!seq) throw visionError('SEQUENCE_NOT_FOUND', '找不到指定的步骤序列');
      if (seq.revision !== step.sequenceRevision) {
        throw visionError('SEQUENCE_CONFLICT', '步骤序列已被修改，请刷新后重试');
      }
      verifyReferences(seq.steps);
      total = checkBoundSequence(seq.steps, total);
    }
  });
  checkLimits({ ...visual, sequences: data.sequences.concat(sequences), testCases: data.testCases.concat(testCases) });
  const rows = { views: visual.views.slice(data.views.length), groups: [], links: [], sequences, testCases };
  const created = { views: rows.views.map(viewItem), sequences: sequences.map(sequenceItem), testCases: testCases.map(caseItem) };
  return { result: { counts: counts(rows), created, reusedViews }, rows, next: rows.views.length ? visual : undefined };
}

function select(rows, key, ids, clear) {
  if (clear) return rows;
  if (!ids?.length) return [];
  const selected = new Set(ids);
  const items = rows.filter(row => selected.has(row[key]));
  if (items.length !== ids.length) throw visionError('LIBRARY_ITEMS_MISSING', '部分条目已不存在，请刷新后重新选择');
  return items;
}

function examples(views, sequences, testCases) {
  return {
    views: views.slice(0, 5).map(item => item.name),
    sequences: sequences.slice(0, 5).map(item => item.name),
    testCases: testCases.slice(0, 5).map(item => item.title),
  };
}

function planRemoval(data, args) {
  const all = args.scope === 'project';
  const clearViews = all || args.scope === 'views';
  const views = select(data.views, 'viewId', args.viewIds, clearViews);
  const sequences = select(data.sequences, 'sequenceId', args.sequenceIds, all || args.scope === 'sequences');
  const testCases = select(data.testCases, 'caseId', args.caseIds, all || args.scope === 'testCases');
  const viewIds = new Set(views.map(item => item.viewId));
  const sequenceIds = new Set(sequences.map(item => item.sequenceId));
  const caseIds = new Set(testCases.map(item => item.caseId));
  const groups = clearViews ? data.groups : [];
  const links = clearViews ? data.links : data.links.filter(l => viewIds.has(l.fromViewId) || viewIds.has(l.toViewId));
  const linkIds = new Set(links.map(item => item.linkId));
  const runs = data.runs.filter(run => caseIds.has(run.caseId));
  const rows = { groups, views, links, sequences, testCases, runs };

  // Keep dependent records for repair. Count each surviving sequence and
  // case once, including cases affected indirectly by a missing view/link.
  const affectedSequences = data.sequences.filter(seq => !sequenceIds.has(seq.sequenceId) &&
    seq.steps.some(step => viewIds.has(step.viewId) || linkIds.has(step.linkId) ||
      (viewIds.size && viewIds.size === data.views.length && step.type === 'recognize_view' && !step.viewId)));
  const affectedIds = new Set([...sequenceIds, ...affectedSequences.map(seq => seq.sequenceId)]);
  const affectedCases = data.testCases.filter(item => !caseIds.has(item.caseId) &&
    item.steps.some(step => affectedIds.has(step.sequenceId)));
  const affected = { sequences: affectedSequences.length, testCases: affectedCases.length };
  const result = {
    counts: counts(rows), affected, examples: examples(views, sequences, testCases),
    affectedExamples: examples([], affectedSequences, affectedCases),
  };
  const next = views.length || groups.length || links.length ? {
    groups: clearViews ? [] : data.groups, views: data.views.filter(view => !viewIds.has(view.viewId)),
    links: data.links.filter(link => !linkIds.has(link.linkId)),
  } : undefined;
  const change = { removedViewIds: [...viewIds], removedLinkIds: [...linkIds], removedGroupIds: groups.map(g => g.groupId) };
  return { result, rows, next, change };
}

function manageLibrary(services, method, args, signal) {
  const { views, sequences, testCases, snapshot, commit, previewDigest } = services;
  if (method === 'listLibraryItems') return listItems(services, args, signal);
  return views.transferLibrary(signal, current => {
    const data = snapshot(current, true);
    const adding = method === 'createLibraryItems';
    let digest;
    if (!adding) {
      const { dryRun, digest: expected, ...target } = args;
      data.runs = testCases.readRunIndex();
      digest = previewDigest(method, JSON.stringify(target), data);
      if (!dryRun && expected !== digest) throw visionError('LIBRARY_CHANGED', '库中数据已变化，请重新预览后再确认');
    }
    const { result, rows, next, change } = adding ? planCreation(data, args) : planRemoval(data, args);
    if (!adding) Object.assign(result, { dryRun: args.dryRun, digest });
    if (args.dryRun || !Object.values(result.counts).some(Boolean)) return { result };
    signalCheck(signal);
    sequences.checkLibraryIdle();
    testCases.checkLibraryIdle();
    commit(adding ? 'appendLibrary' : 'removeLibrary', rows);
    return { result, next, change };
  });
}

module.exports = { manageLibrary };
