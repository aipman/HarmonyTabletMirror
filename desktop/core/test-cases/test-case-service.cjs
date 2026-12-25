'use strict';

const { randomUUID } = require('node:crypto');
const { statSync } = require('node:fs');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');
const { steps } = require('../../contracts/sequence-contract.cjs');
const { testCaseSchemas } = require('../../contracts/test-case-contract.cjs');
const { openTestCaseStore } = require('./test-case-store.cjs');
const { checkBoundSequence } = require('./test-case-rules.cjs');

function snapshot(record, source) {
  const { caseId, revision, title, preconditions, postconditions } = record;
  return { caseId, revision, title, preconditions, postconditions, source, startedAt: Date.now() };
}

function manualRun(record, results) {
  if (record.steps.length !== results.length) {
    throw visionError('INVALID_ARGUMENT', '实测结果必须与用例步骤一一对应');
  }
  const status = ['failed', 'blocked', 'skipped', 'passed'].find(value => results.some(step => step.status === value));
  return {
    ...snapshot(record, 'manual'), runId: randomUUID(), status,
    results: results.map((result, i) => ({ ...record.steps[i], ...result })),
  };
}

// Persist bounded observations only. Never copy raw input, OCR text, HDC
// output, screenshots or short-lived artifact URIs into the case database.
function observation(step, status, reason) {
  const viewId = step?.viewId ?? step?.observed?.viewId;
  const checks = step?.checks?.map(check => ({
    kind: check.kind, status: check.status,
    ...(check.kind === 'color'
      ? { color: check.expected, ratio: check.actual, minRatio: check.minRatio, tolerance: check.tolerance }
      : { confidence: check.confidence, minConfidence: check.minConfidence }),
    ...(check.reason && { reason: check.reason }),
  }));
  const summary = checks?.map((check, index) => {
    const metric = check.kind === 'color' ? check.ratio : check.confidence;
    const value = typeof metric === 'number' ? ' ' + metric.toFixed(4) : '';
    return '#' + (index + 1) + ' ' + check.kind + ' ' + check.status + value;
  });
  return {
    actualResult: [step?.type, status, reason, viewId, summary?.join(', ')].filter(Boolean).join(' · '),
    ...(step && { instruction: step.type }), ...(viewId && { viewId }), ...(checks && { checks }),
  };
}

function finish(record, run, ranges, sequence) {
  const { status, reason, elapsedMs, assertionSummary, runId } = sequence;
  const results = ranges.map(({ start, end }, index) => {
    const failure = sequence.failedIndex >= start && sequence.failedIndex < end;
    const step = sequence.steps[failure ? sequence.failedIndex : end - 1];
    const state = failure ? status : step?.status ?? 'skipped';
    const cause = failure ? reason : step?.reason;
    return {
      ...record.steps[index], status: state, ...observation(step, state, cause),
      ...(cause && { reason: cause }),
    };
  });
  return {
    ...run, runId, sequenceRunId: runId, elapsedMs, results,
    status: status === 'passed' && results.some(entry => entry.status !== 'passed') ? 'failed' : status,
    ...(reason && { reason }), ...(assertionSummary && { assertionSummary }),
  };
}

function createTestCaseService({ file, sequences, onChanged }) {
  let database, active;
  const lifetime = new AbortController();
  const store = () => database ??= openTestCaseStore(file);

  function notify({ caseId, revision, removed = false }) {
    try { onChanged?.({ caseId, revision, removed }); }
    catch (error) { console.error('Unable to notify test case change:', error.code); }
  }

  // Each linked sequence is a reusable implementation of one human step.
  // Preflight *all* bindings, then dispatch one immutable plan so there is
  // no unlock/relock gap or device switch between the case's steps.
  async function plan(record, signal, automatic) {
    if (automatic && record.steps.some(step => !step.sequenceId)) {
      throw visionError('TEST_CASE_MANUAL', '用例步骤尚未绑定序列');
    }
    const ids = new Set(record.steps.map(step => step.sequenceId).filter(Boolean));
    const bindings = new Map(await Promise.all([...ids].map(async sequenceId =>
      [sequenceId, await sequences.call('getSequence', { sequenceId }, { signal })])));
    signalCheck(signal);
    const instructions = [], ranges = [];
    for (const step of record.steps) {
      if (!step.sequenceId) continue;
      const sequence = bindings.get(step.sequenceId);
      if (sequence.revision !== step.sequenceRevision) {
        throw visionError('SEQUENCE_CONFLICT', '步骤序列已被修改，请刷新后重试');
      }
      const parsed = steps.safeParse(sequence.steps);
      if (!parsed.success) throw visionError('SEQUENCE_CORRUPT', '保存的步骤格式无效，请检查步骤序列');
      const start = instructions.length;
      const end = checkBoundSequence(parsed.data, start);
      instructions.push(...parsed.data);
      ranges.push({ start, end });
    }
    return { instructions, ranges };
  }

  async function execute(record, context) {
    const { instructions, ranges } = await plan(record, context.signal, true);
    signalCheck(context.signal);
    const start = snapshot(record, 'automatic');
    const sequence = await sequences.call('runSteps', { steps: instructions }, context);
    const run = finish(record, start, ranges, sequence);
    try {
      store().record(run);
      run.historySaved = true;
      notify(run);
    } catch (error) {
      // A storage failure must not hide already dispatched device actions.
      run.historySaved = false;
      run.historyError = error.code ?? 'TEST_CASE_STORE_FAILED';
    }
    for (const [i, { start, end }] of ranges.entries()) {
      const evidence = sequence.steps.slice(start, end).find(step => step.evidenceRef);
      if (evidence) run.results[i].evidenceRef = evidence.evidenceRef;
    }
    return { ...run, sequence };
  }

  function checkIdle(caseId) {
    if (active && active.caseId === caseId) throw visionError('BUSY', '不能更改运行中的测试用例');
  }

  async function call(name, input = {}, context = {}) {
    if (lifetime.signal.aborted) throw visionError('CANCELLED', '测试用例服务已关闭');
    signalCheck(context.signal);
    if (!Object.hasOwn(testCaseSchemas, name)) throw visionError('INVALID_ARGUMENT', '未知测试用例操作');
    const parsed = testCaseSchemas[name].safeParse(input);
    if (!parsed.success) {
      const where = parsed.error.issues[0].path.join('.');
      throw visionError('INVALID_ARGUMENT', '测试用例参数无效' + (where && ' · ' + where));
    }
    const args = parsed.data;
    if (name === 'listTestCases') return store().list(args);
    if (name === 'getTestCase') return store().get(args);
    if (name === 'listTestCaseRuns') return store().history(args);
    const signal = context.signal ? AbortSignal.any([lifetime.signal, context.signal]) : lifetime.signal;
    if (name === 'runTestCase') {
      if (active) throw visionError('BUSY', '已有步骤序列正在执行');
      const record = store().get(args);
      const done = execute(record, { ...context, signal }).finally(() => { active = undefined; });
      active = { caseId: args.caseId, done };
      return done;
    }
    checkIdle(args.caseId);
    let result;
    if (name === 'saveTestCase') {
      await plan(args, signal, false);
      signalCheck(signal);
      checkIdle(args.caseId);
      result = store().save(args);
    } else if (name === 'recordTestCaseResult') {
      result = manualRun(store().get(args), args.results);
      store().record(result);
    } else {
      result = store().remove(args);
    }
    notify(result);
    return result;
  }

  async function close() {
    lifetime.abort();
    try { await active?.done; }
    catch (error) { if (error.code !== 'CANCELLED') throw error; }
    finally { database?.close(); database = undefined; }
  }

  function readLibrary(method) {
    signalCheck(lifetime.signal);
    // Previewing an older library must not create an empty case database.
    if (!database && (!file || file === ':memory:' || !statSync(file, { throwIfNoEntry: false }))) return [];
    return store()[method]();
  }

  function checkLibraryIdle() {
    signalCheck(lifetime.signal);
    if (active) throw visionError('BUSY', '不能更改运行中的测试用例');
  }

  function changeLibrary(method, rows, commit) {
    checkLibraryIdle();
    store()[method](rows, commit);
    const change = method === 'appendLibrary' ? { imported: rows.length }
      : { removedCaseIds: rows.map(row => row.caseId) };
    try { onChanged?.(change); }
    catch (error) { console.error('Unable to notify test case change:', error.code); }
  }

  return {
    call, close, checkLibraryIdle,
    readLibrary: () => readLibrary('readLibrary'),
    readRunIndex: () => readLibrary('readRunIndex'),
    appendLibrary: (rows, commit) => changeLibrary('appendLibrary', rows, commit),
    removeLibrary: (rows, commit) => changeLibrary('removeLibrary', rows, commit),
  };
}

module.exports = { createTestCaseService };
