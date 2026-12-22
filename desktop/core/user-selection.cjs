'use strict';

const { z } = require('zod');
const { visionError } = require('../contracts/errors.cjs');

const id = z.string().trim().min(1).max(120);
const sequenceRef = {
  sequenceId: id.optional(),
  revision: z.number().int().positive().optional(),
  dirty: z.boolean().default(false),
};
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('view'), viewId: id, featureId: id.optional() }),
  z.strictObject({ kind: z.literal('sequence'), ...sequenceRef }),
  z.strictObject({
    kind: z.literal('step'), ...sequenceRef,
    stepIndex: z.number().int().min(0).max(127),
    checkIndex: z.number().int().min(0).max(15).optional(),
  }),
]).refine(item => item.kind === 'view' || (item.sequenceId && item.revision) ||
  (item.dirty && !item.sequenceId && !item.revision));

function stepSummary(steps, index) {
  const step = steps[index];
  if (!step) return undefined;
  const { type, label, viewId, linkId } = step;
  return { stepIndex: index, stepNumber: index + 1, type, label, viewId, linkId };
}

// Only an explicit desktop action sets this in-memory pointer. Resolve public data on
// demand so MCP cannot receive a template blob, a stale step or an editor's draft.
function createUserSelection({ view, sequence }) {
  let current = null;

  function setUserSelection(input) {
    if (input === null) {
      current = null;
      return;
    }
    const parsed = target.safeParse(input);
    if (!parsed.success) throw visionError('INVALID_ARGUMENT', '选中项参数无效');
    current = { ...parsed.data, selectedAt: Date.now() };
  }

  async function resolve(item) {
    if (item.kind === 'view') {
      const { view: details, links } = await view('getViewDetails', { viewId: item.viewId });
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
    const data = await sequence('getSequence', { sequenceId });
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
    const { lastRun } = await sequence('sequenceStatus', {});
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
    const item = current;
    if (!item) return { selection: null };
    let selection = null;
    try {
      selection = await resolve(item);
    } catch (error) {
      if (!['VIEW_NOT_FOUND', 'SEQUENCE_NOT_FOUND'].includes(error.code)) throw error;
    }
    // A different click or a window reload may have arrived while reading the store.
    if (item !== current) return { selection: null };
    if (!selection) current = null;
    return { selection };
  }

  return { setUserSelection, getUserSelection };
}

module.exports = { createUserSelection };
