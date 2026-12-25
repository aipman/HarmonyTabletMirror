'use strict';

const { z } = require('zod');
const { visionError } = require('../contracts/errors.cjs');
const { region } = require('../contracts/view-contract.cjs');

const selectionLimit = 128;
const id = z.string().trim().min(1).max(120);
const sequenceRef = {
  sequenceId: id.optional(),
  revision: z.number().int().positive().optional(),
  dirty: z.boolean().default(false),
};
const target = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('region'), number: z.number().int().positive(), region,
    frameWidth: z.number().int().positive(), frameHeight: z.number().int().positive(),
  }),
  z.strictObject({ kind: z.literal('view'), viewId: id, featureId: id.optional() }),
  z.strictObject({ kind: z.literal('testCase'), caseId: id, revision: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('sequence'), ...sequenceRef }),
  z.strictObject({
    kind: z.literal('step'), ...sequenceRef,
    stepIndex: z.number().int().min(0).max(127),
    checkIndex: z.number().int().min(0).max(15).optional(),
  }),
]).refine(item => ['view', 'region', 'testCase'].includes(item.kind) || (item.sequenceId && item.revision) ||
  (item.dirty && !item.sequenceId && !item.revision));
const targets = z.array(target).max(selectionLimit);

function identity(item) {
  if (item.kind === 'region') return item.number;
  if (item.kind === 'testCase') return 'case/' + item.caseId;
  if (item.kind === 'view') return JSON.stringify([item.kind, item.viewId, item.featureId]);
  return JSON.stringify([item.kind, item.sequenceId, item.stepIndex, item.checkIndex]);
}

function stepSummary(steps, index) {
  const step = steps[index];
  if (!step) return undefined;
  const { type, label, viewId, linkId } = step;
  return { stepIndex: index, stepNumber: index + 1, type, label, viewId, linkId };
}

// Resolve only validated references on demand. Never include an editor's draft,
// a template blob or an image of the desktop in the selection.
function createUserSelection({ view, sequence, testCase }) {
  let current = new Map();

  function setUserSelection(input) {
    const parsed = targets.safeParse(input === null ? [] : Array.isArray(input) ? input : [input]);
    if (!parsed.success) throw visionError('INVALID_ARGUMENT', '选中项参数无效');
    const next = new Map();
    for (const item of parsed.data) {
      const key = identity(item);
      next.delete(key);
      next.set(key, { ...item, selectedAt: current.get(key)?.selectedAt ?? Date.now() });
    }
    current = next;
    // The agent prompt receives these identifiers, never the caller's raw object.
    return Array.from(next.values(), ({ selectedAt, ...ref }) => {
      if (ref.kind === 'region') ref.region = { ...ref.region };
      return ref;
    });
  }

  async function resolve(item, read) {
    if (item.kind === 'region') return { ...item, region: { ...item.region } };
    if (item.kind === 'testCase') {
      if (!testCase) return null;
      const data = await read('case:' + item.caseId, () => testCase('getTestCase', { caseId: item.caseId }));
      if (data.revision !== item.revision) return null;
      return { ...item, title: data.title, stepCount: data.steps.length };
    }
    if (item.kind === 'view') {
      const { view: details, links } = await read('view:' + item.viewId,
        () => view('getViewDetails', { viewId: item.viewId }));
      if (!item.featureId) return { ...item, view: details, links };
      const { features, targets, ...summary } = details;
      const feature = features.find(entry => entry.featureId === item.featureId);
      if (!feature) return null;
      const button = feature.targetId && targets.find(entry => entry.targetId === feature.targetId);
      return { ...item, view: summary, feature, ...(button && { target: button }) };
    }
    const { sequenceId, revision, stepIndex, checkIndex } = item;
    const ref = { ...item,
      ...(stepIndex !== undefined && { stepNumber: stepIndex + 1 }),
      ...(checkIndex !== undefined && { checkNumber: checkIndex + 1 }),
    };
    // Unsaved insertions, deletions or moves make positions unsafe to resolve.
    if (item.dirty) return ref;
    const data = await read('sequence:' + sequenceId, () => sequence('getSequence', { sequenceId }));
    if (data.revision !== revision) return null;
    const { name, description, steps } = data;
    const result = { ...ref, sequenceName: name, description, stepCount: steps.length };
    if (item.kind === 'sequence') return result;
    const step = steps[stepIndex];
    if (!step || (checkIndex !== undefined && !step.checks?.[checkIndex])) return null;
    result.step = step;
    if (checkIndex !== undefined) result.check = step.checks[checkIndex];
    result.previousStep = stepSummary(steps, stepIndex - 1);
    result.nextStep = stepSummary(steps, stepIndex + 1);
    const { lastRun } = await read('status', () => sequence('sequenceStatus', {}));
    if (lastRun?.sequenceId === sequenceId && lastRun.revision === revision) {
      const executed = lastRun.steps?.find(entry => entry.index === stepIndex);
      if (executed) {
        result.lastExecution = {
          runId: lastRun.runId, startedAt: lastRun.startedAt, status: executed.status,
          reason: executed.reason, elapsedMs: executed.elapsedMs,
          checks: executed.checks?.filter(entry => checkIndex === undefined || entry.index === checkIndex),
        };
      }
    }
    return result;
  }

  async function getUserSelection() {
    const snapshot = current;
    // Share one read per view, sequence and execution status within this call.
    const cache = new Map();
    function read(key, load) {
      if (!cache.has(key)) cache.set(key, load());
      return cache.get(key);
    }
    const entries = [...snapshot];
    const results = await Promise.all(entries.map(async ([, item]) => {
      try {
        return await resolve(item, read);
      } catch (error) {
        if (['VIEW_NOT_FOUND', 'SEQUENCE_NOT_FOUND', 'TEST_CASE_NOT_FOUND'].includes(error.code)) return null;
        throw error;
      }
    }));
    if (snapshot !== current) return { selection: null, selections: [] };
    results.forEach((result, index) => {
      if (!result) snapshot.delete(entries[index][0]);
    });
    const selections = results.filter(Boolean);
    return { selection: selections.at(-1) ?? null, selections };
  }

  return { setUserSelection, getUserSelection };
}

module.exports = { createUserSelection, selectionLimit };
