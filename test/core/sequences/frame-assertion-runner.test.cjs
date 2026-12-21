'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequenceSchemas } = require('../../../desktop/contracts/sequence-contract.cjs');
const { createFrameAssertionRunner } = require('../../../desktop/core/views/frame-assertion-runner.cjs');
const { createMirrorApi } = require('../../../desktop/core/mirror-api.cjs');

const region = { x: 0, y: 0, width: 1, height: 1 };
const color = { kind: 'color', region, expected: '#22CC88', caseId: 'C1' };
const text = { kind: 'text', expected: 'Ready', language: 'eng' };
const tap = { type: 'tap', x: 0.4, y: 0.6 };
const verify = { type: 'assert_frame', checks: [color] };
const frame = (n, extra) => ({ frameId: 's:' + n, capturedAt: Date.now(), ...extra });

test('reject invalid checks before sending any earlier input, and keep text defaults explicit', async t => {
  const session = { screen: {} };
  let locks = 0;
  const api = createMirrorApi({ currentSession: () => session, withInput: () => { locks++; } });
  t.after(() => api.close());
  for (const checks of [[], Array(17).fill(color), [{ ...color, region: { ...region, x: .5 } }],
    [{ ...color, expected: 'green' }], [{ ...color, minRatio: 0 }], [{ ...text, expected: '  ' }],
    [{ ...text, op: 'regex' }], [{ ...text, minConfidence: 2 }], [{ ...text, code: 'eval' }]]) {
    await assert.rejects(api.sequence('runSteps', { steps: [tap, { ...verify, checks }] }), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(locks, 0);
  const parsed = sequenceSchemas.assertFrame.parse({ checks: [text] });
  assert.equal(parsed.checks[0].minConfidence, .55);
  assert.equal(parsed.checks[0].op, 'contains');
  assert.equal(parsed.timeoutMs, 0);
});

test('post-input assertion ignores the previous frame, stale frames and duplicate pixels without tapping again', async t => {
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  const pixels = (id, green, extra) => frame(id, { attempt: 1, width: 1, height: 1, mime: 'image/rgba',
    data: Buffer.from(green ? [34, 204, 136, 255] : [100, 10, 2, 255]), ...extra });
  const sent = [], numbers = [];
  const api = createMirrorApi({
    currentSession: () => session,
    withInput: fn => fn({ tap: point => sent.push(point) }),
    requestCapture: async request => {
      numbers.push(request.afterFrameNumber);
      switch (numbers.length) {
        case 1: return pixels(1, true);
        case 2: return pixels(1, true, { unchanged: true });
        case 3: return pixels(2, true, { capturedAt: Date.now() - 6000 });
        case 4: return pixels(3, false);
        case 5: return pixels(3, true);
        default: return pixels(4, true);
      }
    },
  });
  t.after(() => api.close());
  const result = await api.sequence('runSteps', { steps: [verify, tap, { ...verify, timeoutMs: 3000 }] });
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.assertionSummary, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(sent, [{ x: .4, y: .6 }]);
  assert.deepEqual(numbers, [undefined, 1, 1, 1, 3, 3]);
  assert.equal(result.steps[2].attempts, 2);
  assert.equal(result.steps[2].frameId, 's:4');
  assert.equal(result.steps[1].verified, false);
  assert.deepEqual((await api.sequence('listSequences')).sequences, []);
});

test('an intermediate swipe frame cannot authorize another input', async t => {
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  let intermediate, taps = 0;
  const api = createMirrorApi({
    currentSession: () => session,
    withInput: fn => fn({
      async swipe() {
        intermediate = frame(2, { attempt: 1, width: 1, height: 1, mime: 'image/rgba',
          data: Buffer.from([34, 204, 136, 255]) });
        await new Promise(resolve => setTimeout(resolve, 15));
      },
      tap() { taps++; },
    }),
    requestCapture: async () => intermediate,
  });
  t.after(() => api.close());
  const swipe = { type: 'swipe', points: [{ x: .4, y: .7 }, { x: .4, y: .3 }], durationMs: 300 };
  const result = await api.sequence('runSteps', { steps: [swipe, verify, tap] });
  assert.equal(result.reason, 'NO_NEW_FRAME');
  assert.equal(taps, 0);
});

test('a standalone frame check leaves the last regression available by run ID', async t => {
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  const api = createMirrorApi({
    currentSession: () => session,
    requestCapture: async () => frame(1, { attempt: 1, width: 1, height: 1, mime: 'image/rgba',
      data: Buffer.from([34, 204, 136, 255]) }),
  });
  t.after(() => api.close());
  const { runId } = await api.sequence('runSteps', { steps: [verify] });
  const check = await api.sequence('assertFrame', { checks: [color] });
  assert.equal(check.status, 'passed');
  assert.equal((await api.sequence('sequenceStatus', { runId })).lastRun.runId, runId);
});

test('a timed observation waits for a fresh frame and never combines partial matches across frames', async () => {
  let observed = 0, captures = 0, evidence;
  const run = createFrameAssertionRunner({
    capture: async () => ++captures === 1 ? frame(1, { capturedAt: Date.now() - 5000 }) : frame(captures),
    isCurrent: () => true,
    matcher: { async run(operation, { checks }) {
      assert.equal(operation, 'assertFrame');
      observed++;
      return { status: 'failed', reason: 'ASSERTION_FAILED',
        checks: checks.map((c, i) => ({ status: i === observed % 2 ? 'passed' : 'failed' })) };
    } },
  });
  const result = await run({ checks: [color, text], timeoutMs: 520 }, {
    signal: new AbortController().signal, saveEvidence: f => { evidence = f.frameId; return 'artifact:test'; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'ASSERTION_TIMEOUT');
  assert.ok(observed >= 2);
  assert.equal(result.checks.filter(c => c.status === 'failed').length, 1);
  assert.equal(result.frameId, evidence);
  assert.equal(result.evidenceRef, 'artifact:test');
});

test('reject stale data, cancelled runs and session changes without dispatching subsequent input', async t => {
  let mode = 'stale', sent = 0;
  const session = { screen: {}, attempt: 1, screenId: 'a', viewSessionId: 's' };
  const api = createMirrorApi({
    currentSession: () => session,
    withInput: fn => fn({ tap: () => { sent++; } }),
    requestCapture: async () => {
      if (mode === 'rotated') session.screenId = 'b';
      return frame(1, { attempt: 1, capturedAt: Date.now() - 5000 });
    },
  });
  t.after(() => api.close());
  const run = () => api.sequence('runSteps', { steps: [verify, tap] });
  assert.equal((await run()).reason, 'STALE_FRAME');
  mode = 'rotated';
  const changed = await run();
  assert.equal(changed.reason, 'SESSION_CHANGED');
  assert.deepEqual(changed.assertionSummary, { total: 1, passed: 0, failed: 0, skipped: 1 });
  const { runId } = await api.sequence('runSteps',
    { steps: [{ ...verify, timeoutMs: 10000 }, tap], background: true });
  await api.sequence('stopSequence', { runId });
  const { lastRun } = await api.sequence('sequenceStatus', { runId });
  assert.equal(lastRun.status, 'cancelled');
  assert.equal(sent, 0);
});
