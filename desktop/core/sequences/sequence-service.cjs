'use strict';

const { randomUUID } = require('node:crypto');
const { sequenceSchemas, steps } = require('../../contracts/sequence-contract.cjs');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');
const { openSequenceStore } = require('./sequence-store.cjs');
const { runSteps } = require('./sequence-runner.cjs');

function createSequenceService({ file, currentSession, withInput, views, onChanged }) {
  let database, active, lastRun, lastCheck;
  let closed = false;
  const store = () => database ??= openSequenceStore(file);

  function loadSequence(args) {
    const record = store().get(args);
    if (args.revision !== undefined && args.revision !== record.revision) {
      throw visionError('SEQUENCE_CONFLICT', '步骤序列已被修改，请刷新后重试');
    }
    const validated = steps.safeParse(record.steps);
    if (!validated.success) throw visionError('SEQUENCE_CORRUPT', '保存的步骤格式无效，请检查步骤序列');
    return { ...record, steps: validated.data };
  }

  function run(args, context, standalone = false) {
    if (active) throw visionError('BUSY', '已有步骤序列正在执行');
    const record = args.steps ? { steps: args.steps } : loadSequence(args);
    const controller = new AbortController();
    // Background calls outlive their HTTP request, but not the service owning it.
    const parent = args.background ? context.serviceSignal : context.signal;
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const info = { runId: randomUUID(),
      ...(record.sequenceId && { sequenceId: record.sequenceId, revision: record.revision }),
      stepCount: record.steps.length, startedAt: Date.now() };
    const progress = { ...info, index: 0 };
    const execution = { controller, progress };
    active = execution;
    execution.done = runSteps({
      record, currentSession, withInput, views, progress,
      context: { signal, saveEvidence: context.saveEvidence },
    }).then(result => {
      const completed = { ...info, ...result };
      if (standalone) lastCheck = completed;
      else lastRun = completed;
      return completed;
    }).finally(() => { active = undefined; });
    if (!standalone) context.onRunStarted?.(info.runId, execution.done);
    return args.background ? { ...info, status: 'running' } : execution.done;
  }

  async function call(name, input = {}, context = {}) {
    if (closed) throw visionError('CANCELLED', '步骤服务已关闭');
    signalCheck(context.signal);
    if (!Object.hasOwn(sequenceSchemas, name)) throw visionError('INVALID_ARGUMENT', '未知步骤操作');
    const parsed = sequenceSchemas[name].safeParse(input);
    if (!parsed.success) {
      const where = parsed.error.issues[0].path.join('.');
      throw visionError('INVALID_ARGUMENT', '步骤参数无效' + (where && ' · ' + where));
    }
    const args = parsed.data;
    if (name === 'sequenceStatus') {
      if (active && (!args.runId || active.progress.runId === args.runId)) return { running: true, ...active.progress };
      if (args.runId && args.runId === lastCheck?.runId) return { running: false, lastRun: lastCheck };
      if (args.runId && args.runId !== lastRun?.runId) throw visionError('RUN_NOT_FOUND', '找不到指定的运行记录');
      return { running: false, ...(lastRun && { lastRun }) };
    }
    if (name === 'stopSequence') {
      if (args.runId && args.runId !== active?.progress.runId) throw visionError('RUN_NOT_FOUND', '找不到指定的运行记录');
      if (!active) return { stopped: false };
      const execution = active;
      execution.controller.abort();
      const { runId, status } = await execution.done;
      return { stopped: true, runId, status };
    }
    if (name === 'listSequences') return store().list();
    if (name === 'getSequence') return store().get(args);
    if (name === 'runSequence' || name === 'runSteps') return run(args, context);
    if (name === 'assertFrame') {
      const result = await run({ steps: [{ type: 'assert_frame', ...args }] }, context, true);
      const { runId, status, reason, assertionSummary, elapsedMs } = result;
      return { ...result.steps[0], runId, status, ...(reason && { reason }), assertionSummary, elapsedMs };
    }
    if (args.sequenceId && args.sequenceId === active?.progress.sequenceId) {
      throw visionError('BUSY', '不能更改运行中的步骤序列');
    }
    if (args.revision !== undefined && !args.sequenceId) throw visionError('INVALID_ARGUMENT', '新建步骤序列无需版本号');
    const result = name === 'saveSequence' ? store().save(args) : store().remove(args);
    try { onChanged?.({ sequenceId: result.sequenceId, removed: !!result.removed }); }
    catch (error) { console.error('Unable to notify sequence change:', error.code); }
    return result;
  }

  async function close() {
    closed = true;
    active?.controller.abort();
    await active?.done;
    database?.close();
  }
  function checkLibraryIdle() {
    if (closed) throw visionError('CANCELLED', '步骤服务已关闭');
    if (active) throw visionError('BUSY', '已有步骤序列正在执行');
  }

  function changeLibrary(method, rows, viewFile, caseFile) {
    checkLibraryIdle();
    store()[method](rows, viewFile, caseFile);
    if (rows.sequences.length) {
      const change = method === 'appendLibrary' ? { imported: rows.sequences.length }
        : { removedSequenceIds: rows.sequences.map(row => row.sequenceId) };
      try { onChanged?.(change); }
      catch (error) { console.error('Unable to notify sequence change:', error.code); }
    }
  }

  function readLibrary() {
    if (closed) throw visionError('CANCELLED', '步骤服务已关闭');
    return store().readLibrary();
  }

  return {
    call, close, readLibrary, checkLibraryIdle,
    appendLibrary: (rows, viewFile, caseFile) => changeLibrary('appendLibrary', rows, viewFile, caseFile),
    removeLibrary: (rows, viewFile, caseFile) => changeLibrary('removeLibrary', rows, viewFile, caseFile),
  };
}

module.exports = { createSequenceService };
