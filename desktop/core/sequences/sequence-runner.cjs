'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { visionError } = require('../../contracts/errors.cjs');
const { assertFresh, frameNumber } = require('../vision/frame-freshness.cjs');

const elapsed = start => Math.round(performance.now() - start);
const inputs = {
  tap: 'tap', long_press: 'longPress', swipe: 'swipe', system_key: 'systemKey', hdc: 'hdc', execute_step: 'tap',
};

async function recognize(step, views, signal) {
  const timeout = step.timeoutMs ? AbortSignal.timeout(step.timeoutMs) : undefined;
  const observation = timeout ? AbortSignal.any([signal, timeout]) : signal;
  let last = {};
  try {
    do {
      const result = await views.call('recognizeView', { plugins: step.plugins,
        ...(step.viewId && { mode: 'expected', expectedViewId: step.viewId }),
      }, { signal: observation, verifyExpected: !!step.viewId });
      last = {
        frameId: result.frameId, viewId: result.viewId, viewName: result.viewName,
        needsReview: !!result.needsReview,
        matches: result.matches.slice(0, 5).map(({ viewId, similarity }) => ({ viewId, similarity })),
      };
      const reason = result.status === 'ambiguous' ? 'AMBIGUOUS'
        : result.status !== 'matched' ? 'VIEW_NOT_CONFIRMED'
          : step.viewId && result.context && result.context.visual.viewId !== step.viewId ? 'VIEW_NOT_CONFIRMED'
            : step.viewId && step.viewId !== result.viewId ? 'VIEW_MISMATCH' : undefined;
      if (!reason) {
        assertFresh(result);
        return { status: 'passed', ...last };
      }
      if (!timeout) return { status: 'failed', reason, ...last };
      await delay(100, undefined, { signal: observation });
    } while (!observation.aborted);
  } catch (error) {
    if (signal.aborted || !timeout?.aborted) throw error;
  }
  return { status: 'failed', reason: 'VIEW_TIMEOUT', ...last };
}

// A run always binds to the session seen at the start. A reconnect, rotation
// or library edit must not redirect a later action to a different target.
async function runSteps({ record, currentSession, withInput, views, progress, context }) {
  const { signal } = context;
  const start = performance.now();
  const steps = [];
  const total = record.steps.reduce((n, step) => n + (step.checks?.length ?? 0), 0);
  const assertionSummary = { total, passed: 0, failed: 0, skipped: total };
  const finish = (status, reason, failedIndex) => ({
    status, steps, elapsedMs: elapsed(start), ...(reason && { reason }),
    ...(total && { assertionSummary }),
    ...(failedIndex !== undefined && { failedIndex }),
  });
  const needsDevice = record.steps.some(step => step.type !== 'wait');
  const needsInput = record.steps.some(step => inputs[step.type]);
  const session = needsDevice && currentSession?.();
  const screenId = session?.screenId;
  const sessionId = session?.viewSessionId;
  if (needsDevice && (!session?.screen || session.closing)) return finish('not_executed', 'NO_ACTIVE_SESSION', 0);
  const check = input => {
    signal.throwIfAborted();
    if (needsDevice && (currentSession() !== session || session.closing ||
        session.screenId !== screenId || session.viewSessionId !== sessionId)) {
      throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
    }
    input?.check?.();
  };

  async function execute(input) {
    check(input);
    const references = record.steps.some(s => s.viewId || s.linkId) ? await views.automationReferences() : null;
    for (const [index, step] of record.steps.entries()) {
      const method = inputs[step.type];
      if (method && typeof input?.[method] !== 'function') return finish('not_executed', 'UNSUPPORTED_DEVICE', index);
      if (step.viewId && !references.hasView(step.viewId)) return finish('not_executed', 'VIEW_NOT_FOUND', index);
      if (step.linkId) {
        try { references.checkLink(step.linkId); }
        catch (error) { return finish('not_executed', error.code ?? 'LINK_NOT_EXECUTABLE', index); }
      }
    }

    let guard, afterInput;
    for (const [index, step] of record.steps.entries()) {
      const { type, label, ...args } = step;
      progress.index = index;
      const began = performance.now();
      let result, dispatched = false;
      try {
        if (references && !await references.isCurrent()) throw visionError('LIBRARY_CHANGED', '视图库已变化');
        check(input);
        const sendsInput = inputs[type] && (type !== 'hdc' || ['start_app', 'stop_app'].includes(args.command));
        if (sendsInput && guard) assertFresh(guard);
        if (type === 'wait') {
          await delay(step.durationMs, undefined, { signal });
          result = { status: 'passed' };
        } else if (type === 'recognize_view') {
          result = await recognize(step, views, signal);
        } else if (type === 'assert_frame') {
          result = await views.assertFrame(args, { ...context, afterInput });
          guard = result;
        } else if (type === 'execute_step') {
          result = await views.call('executeStep', args, { ...context, lockedInput: input });
          dispatched = result.status === 'passed' || result.status === 'sent_unconfirmed';
        } else {
          // Only a verified link proves its postcondition. A raw gesture only
          // confirms delivery. Never retry an input after an uncertain error.
          dispatched = sendsInput;
          const response = await input[inputs[type]](type === 'system_key' ? args.key : args, signal);
          result = { status: 'passed', verified: false };
          if (type === 'hdc') {
            result.output = response.output;
            result.truncated = response.truncated;
          }
        }
        if (result.status === 'passed') {
          check(input);
          // A swipe or long press can span many frames. Only observations
          // captured after the input finished can confirm its result.
          if (sendsInput) {
            afterInput = { at: Date.now(), frameId: guard?.frameId, number: guard && frameNumber(guard) };
            guard = undefined;
          }
        }
      } catch (error) {
        result = {
          status: dispatched ? 'sent_unconfirmed' : signal.aborted ? 'cancelled' : 'failed',
          reason: signal.aborted ? 'CANCELLED' : error.code ?? 'STEP_FAILED',
        };
      }
      for (const item of result.checks ?? []) {
        if (item.status === 'passed' || item.status === 'failed') {
          assertionSummary[item.status]++;
          assertionSummary.skipped--;
        }
      }
      steps.push({ index, type, ...(label && { label }), ...result, elapsedMs: elapsed(began) });
      if (result.status !== 'passed') {
        const status = result.status === 'not_executed' && index > 0 ? 'failed' : result.status;
        return finish(status, result.reason, index);
      }
    }
    return finish('passed');
  }

  try {
    if (needsInput && !withInput) return finish('not_executed', 'UNSUPPORTED_DEVICE', 0);
    return await (needsInput ? withInput(execute) : execute());
  } catch (error) {
    return finish(signal.aborted ? 'cancelled' : steps.length ? 'failed' : 'not_executed',
      signal.aborted ? 'CANCELLED' : error.code ?? 'INPUT_UNAVAILABLE', progress.index);
  }
}

module.exports = { runSteps };
