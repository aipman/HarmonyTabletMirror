'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { visionError } = require('../../contracts/errors.cjs');
const { assertFresh } = require('../vision/frame-freshness.cjs');

const elapsed = start => Math.round(performance.now() - start);
const failure = reason => { throw visionError(reason, reason); };

function resolveView(data, viewId, name, appId) {
  if (!!viewId === !!name) failure('INVALID_ARGUMENT');
  const choices = data.views.filter(view => (!appId || view.appId === appId) &&
    (viewId ? view.viewId === viewId : view.name === name));
  if (choices.length !== 1) failure(choices.length ? 'AMBIGUOUS_VIEW_NAME' : 'VIEW_NOT_FOUND');
  return choices[0].viewId;
}

function resolveStep(data, args, validateLink) {
  let link;
  const { linkId, appId, fromViewId, fromView, action, expect } = args;
  if (linkId) {
    if (appId || fromViewId || fromView || action || expect) failure('INVALID_ARGUMENT');
    link = data.links.find(item => item.linkId === linkId);
    if (!link?.targetId) failure('LINK_NOT_EXECUTABLE');
  } else {
    if (!action || !expect) failure('INVALID_ARGUMENT');
    link = {
      fromViewId: resolveView(data, fromViewId, fromView, appId),
      toViewId: resolveView(data, expect.viewId, expect.view, expect.viewId ? undefined : appId),
      targetId: action.targetId, fromState: action.state, sameRowAs: action.sameRowAs,
      expectTargetId: expect.targetId, expectState: expect.state,
    };
  }
  validateLink(data, link);
  return { ...link, timeoutMs: args.timeoutMs ?? link.timeoutMs ?? 3000, stableFrames: args.stableFrames ?? 2 };
}

// Only explicit executable links are edges. A label or a stored point is never a gesture.
function shortestPath(data, source, destination, maxSteps) {
  const edges = new Map();
  for (const link of data.links) {
    if (!link.targetId || !link.linkId) continue;
    if (!edges.has(link.fromViewId)) edges.set(link.fromViewId, []);
    edges.get(link.fromViewId).push(link);
  }
  const visited = new Set([source]);
  const queue = [{ viewId: source, path: [] }];
  for (const { viewId, path } of queue) {
    if (viewId === destination) return path;
    if (path.length >= maxSteps) continue;
    for (const link of edges.get(viewId) ?? []) {
      if (visited.has(link.toViewId)) continue;
      visited.add(link.toViewId);
      queue.push({ viewId: link.toViewId, path: [...path, link.linkId] });
    }
  }
  failure('NO_PATH');
}

function summary(result) {
  const page = result.observed ?? result;
  const match = page.matches?.find(item => item.viewId === page.viewId);
  return {
    status: page.status, viewId: page.viewId, viewName: page.viewName, appId: page.appId,
    frameId: result.frameId, similarity: match?.similarity, state: result.state,
    ...(page.status === 'ambiguous' ? { candidates: page.candidates } : {}),
  };
}

// Attach details only on failure, using comparisons from the exact observed
// frame. Never send the full library or a second screenshot to diagnose a step.
function diagnostics(result, expectedViewId, targetId) {
  const page = result.observed ?? result;
  const evidence = result.targetEvidence ?? page.diagnostics?.[0]?.evidence ?? [];
  return {
    expectedViewId, targetId, scope: result.scope,
    candidates: (page.matches ?? []).slice(0, 5).map(({ viewId, viewName, similarity }) => ({ viewId, viewName, similarity })),
    evidence: evidence.slice(0, 8).map(({ featureId, kind, status, state, reason, score, threshold, searchStage }) =>
      ({ featureId, kind, status, state, reason, score, threshold, searchStage })),
    ...(evidence.length > 8 || page.matches?.length > 5 ? { truncated: true } : {}),
  };
}

function frameNumber(frame) {
  const n = Number(frame.frameId.split(':').at(-1));
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function createAutomation({ store, validateLink, withInput, isCurrent, capture, live, holdFrame }) {
  const shutdown = new AbortController();
  let running = false;

  async function execute(step, data, input, context) {
    const start = performance.now();
    const timeout = AbortSignal.timeout(step.timeoutMs);
    const signal = AbortSignal.any([context.signal, timeout]);
    let frame, before, observed, lastCheck, sentAt, inputComplete = false;
    let checkedFrames = 0;
    let stable = 0;
    let lastReason;
    const proof = () => ({
      ...(step.linkId ? { linkId: step.linkId } : {}),
      beforeFrameId: before?.frameId, observed, checkedFrames, elapsedMs: elapsed(start),
    });
    const check = () => {
      signal.throwIfAborted();
      input.check?.();
      if (before && !isCurrent(before)) failure('SESSION_CHANGED');
    };
    try {
      check();
      frame = before = await capture(signal);
      assertFresh(before);
      const { fromViewId, targetId, fromState, sameRowAs, toViewId, expectTargetId, expectState } = step;
      const source = await live('locate', {
        mode: 'fast', views: data.views, viewId: fromViewId, expectedViewId: fromViewId, targetId, sameRowAs,
        evidenceFor: fromViewId,
      }, signal, before);
      lastCheck = source;
      observed = summary(source);
      if (source.status === 'ambiguous') failure('AMBIGUOUS');
      if (source.status !== 'matched' || !source.point) {
        failure(source.reason === 'view_not_confirmed' ? 'VIEW_NOT_CONFIRMED' : 'TARGET_NOT_FOUND');
      }
      if (fromState && source.state !== fromState) failure('STATE_MISMATCH');
      if (data !== await store()) failure('LIBRARY_CHANGED');
      check();
      assertFresh(before);
      // Once dispatch starts an input error may mean a lost acknowledgement.
      // From here on only observe, even when the device reports a failure.
      sentAt = Date.now();
      await input.tap(source.point, signal);
      inputComplete = true;
      let lastNumber = frameNumber(before);
      const seen = new Set([before.frameId]);
      while (true) {
        check();
        const next = await capture(signal, lastNumber);
        check();
        if (next.sessionId !== before.sessionId || next.screenId !== before.screenId) failure('SESSION_CHANGED');
        const number = frameNumber(next);
        if (!next.unchanged && !seen.has(next.frameId) && next.capturedAt >= sentAt &&
            (number === undefined || lastNumber === undefined || number > lastNumber)) {
          assertFresh(next);
          seen.add(next.frameId);
          lastNumber = number;
          const options = { views: data.views, mode: 'expected', expectedViewId: toViewId, evidenceFor: toViewId };
          const result = expectTargetId
            ? await live('locate', { ...options, viewId: toViewId, targetId: expectTargetId,
              sameRowAs: fromViewId === toViewId ? sameRowAs : undefined }, signal, next)
            : await live('recognize', { ...options, verifyExpected: true }, signal, next);
          checkedFrames++;
          frame = next;
          lastCheck = result;
          observed = summary(result);
          check();
          const matched = result.status === 'matched' && observed.viewId === toViewId;
          const stateMatches = !expectState || result.state === expectState;
          if (matched && stateMatches) {
            lastReason = undefined;
            if (++stable >= step.stableFrames) {
              if (data !== await store()) failure('LIBRARY_CHANGED');
              check();
              return { status: 'passed', ...proof() };
            }
          } else {
            stable = 0;
            lastReason = result.status === 'ambiguous' ? 'AMBIGUOUS'
              : matched ? 'STATE_MISMATCH' : 'EXPECTATION_NOT_MET';
          }
        }
        await delay(50, undefined, { signal });
      }
    } catch (error) {
      const sent = sentAt !== undefined;
      const reason = context.signal.aborted ? 'CANCELLED'
        : timeout.aborted ? (inputComplete ? (!checkedFrames ? 'NO_NEW_FRAME' : lastReason ?? 'TIMEOUT') : 'TIMEOUT')
        : error.code ?? (sent && !inputComplete ? 'INPUT_FAILED' : 'CAPTURE_FAILED');
      const result = { status: sent ? 'sent_unconfirmed' : 'not_executed', reason, ...proof() };
      if (lastCheck) result.diagnostics = checkedFrames
        ? diagnostics(lastCheck, step.toViewId, step.expectTargetId)
        : diagnostics(lastCheck, step.fromViewId, step.targetId);
      if (frame && isCurrent(frame) && !context.signal.aborted) {
        try {
          result.evidenceRef = context.saveEvidence ? await context.saveEvidence(frame) : holdFrame(frame);
        } catch { result.evidenceUnavailable = true; }
      }
      return result;
    }
  }

  async function run(kind, args, context) {
    const start = performance.now();
    if (running) return { status: 'not_executed', reason: 'BUSY', elapsedMs: 0 };
    running = true;
    const signal = context.signal ? AbortSignal.any([shutdown.signal, context.signal]) : shutdown.signal;
    try {
      // A sequence owns the device input lock for the entire run. Only an
      // internal caller can supply this handle, never the public tool arguments.
      const acquire = context.lockedInput ? fn => fn(context.lockedInput) : withInput;
      if (!acquire) failure('NO_ACTIVE_SESSION');
      signal.throwIfAborted();
      return await acquire(async input => {
        const data = await store();
        const options = { ...context, signal };
        let steps = kind === 'runTest' ? args.steps : [args];
        let route = {};
        if (kind === 'navigateToView') {
          const destination = resolveView(data, args.viewId, args.destination, args.appId);
          const frame = await capture(signal);
          assertFresh(frame);
          const source = await live('recognize', { mode: 'fast', views: data.views }, signal, frame);
          if (source.status !== 'matched') failure(source.status === 'ambiguous' ? 'AMBIGUOUS' : 'VIEW_NOT_CONFIRMED');
          const linkIds = shortestPath(data, source.viewId, destination, args.maxSteps);
          route = { fromViewId: source.viewId, toViewId: destination, linkIds };
          if (args.dryRun) return { status: 'planned', ...route, elapsedMs: elapsed(start) };
          if (!linkIds.length) {
            const verified = await live('recognize', {
              mode: 'expected', views: data.views, expectedViewId: destination, verifyExpected: true,
            }, signal, frame);
            if (verified.status !== 'matched' || verified.viewId !== destination) failure('VIEW_NOT_CONFIRMED');
          }
          steps = linkIds.map(linkId => ({ linkId }));
        }
        // Reject an invalid later instruction before dispatching the first tap.
        const plan = [];
        for (const item of steps) {
          try {
            const step = resolveStep(data, item, validateLink);
            const previous = plan.at(-1);
            if (previous && (previous.toViewId !== step.fromViewId ||
                (previous.expectTargetId === step.targetId && previous.expectState && step.fromState &&
                  previous.expectState !== step.fromState))) failure('DISCONNECTED_STEPS');
            plan.push(step);
          } catch (error) {
            return { status: 'not_executed', reason: error.code ?? 'INVALID_ARGUMENT', elapsedMs: elapsed(start),
              ...(kind === 'executeStep' ? {} : { failedIndex: plan.length, steps: [] }) };
          }
        }
        if (kind === 'executeStep') return execute(plan[0], data, input, options);
        const results = [];
        for (const step of plan) {
          const outcome = await execute(step, data, input, options);
          results.push(outcome);
          if (outcome.status !== 'passed') {
            return { ...route, status: results.length === 1 ? outcome.status : 'failed',
              failedIndex: results.length - 1, reason: outcome.reason,
              steps: results, elapsedMs: elapsed(start) };
          }
        }
        return { ...route, status: 'passed', steps: results, elapsedMs: elapsed(start) };
      });
    } catch (error) {
      return { status: 'not_executed', reason: signal.aborted ? 'CANCELLED' : error.code ?? 'INPUT_UNAVAILABLE',
        elapsedMs: elapsed(start) };
    } finally {
      running = false;
    }
  }

  return { run, stop: () => shutdown.abort() };
}

module.exports = { createAutomation };
