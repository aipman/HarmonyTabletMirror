'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { visionError } = require('../../contracts/errors.cjs');
const { assertFresh, frameNumber } = require('../vision/frame-freshness.cjs');

// Only observations are retried. Each attempt must satisfy the entire group
// on one frame, never a union of matches from different screens.
function createFrameAssertionRunner({ capture, matcher, isCurrent, holdFrame }) {
  return async function assertFrame({ checks, timeoutMs }, { signal, saveEvidence, afterInput }) {
    const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    const observing = timeout ? AbortSignal.any([signal, timeout]) : signal;
    let frame, last, attempts = 0, stale = false, lastNumber = afterInput?.number;
    function check(current) {
      signal.throwIfAborted();
      if (!isCurrent(current)) throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
    }
    try {
      do {
        const next = await capture(observing, lastNumber);
        check(next);
        const number = frameNumber(next);
        if (!next.unchanged && next.frameId !== frame?.frameId && next.frameId !== afterInput?.frameId &&
            (lastNumber === undefined || number === undefined || number > lastNumber) &&
            (!afterInput || next.capturedAt >= afterInput.at)) {
          lastNumber = number;
          try {
            assertFresh(next);
          } catch (error) {
            if (!timeout || error.code !== 'STALE_FRAME') throw error;
            stale = true;
            await delay(100, undefined, { signal: observing });
            continue;
          }
          const result = await matcher.run('assertFrame', { frame: next, checks }, observing);
          check(next);
          observing.throwIfAborted();
          frame = next;
          last = { ...result, frameId: next.frameId, capturedAt: next.capturedAt, attempts: ++attempts };
          if (last.status === 'passed') return last;
        }
        if (!timeout) break;
        await delay(100, undefined, { signal: observing });
      } while (!observing.aborted);
    } catch (error) {
      if (!timeout?.aborted || signal.aborted || error.code === 'SESSION_CHANGED') throw error;
    }
    if (!last) return { status: 'failed', reason: stale ? 'STALE_FRAME'
      : timeout?.aborted ? 'ASSERTION_TIMEOUT' : 'NO_NEW_FRAME', attempts };
    check(frame);
    if (timeout?.aborted) last.reason = 'ASSERTION_TIMEOUT';
    try {
      last.evidenceRef = saveEvidence ? await saveEvidence(frame) : holdFrame(frame);
    } catch { last.evidenceUnavailable = true; }
    check(frame);
    return last;
  };
}

module.exports = { createFrameAssertionRunner };
