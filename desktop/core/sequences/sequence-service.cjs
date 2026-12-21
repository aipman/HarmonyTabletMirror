'use strict';

const { randomUUID } = require('node:crypto');
const { sequenceSchemas, steps } = require('../../contracts/sequence-contract.cjs');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');
const { openSequenceStore } = require('./sequence-store.cjs');
const { runSteps } = require('./sequence-runner.cjs');

function createSequenceService({ file, currentSession, withInput, views, onChanged }) {
  let database, active, lastRun;
  let closed = false;
  const store = () => database ??= openSequenceStore(file);

  function run(args, context) {
    if (active) throw visionError('BUSY', '已有步骤序列正在执行');
    const record = store().get(args);
    if (args.revision !== undefined && args.revision !== record.revision) {
      throw visionError('SEQUENCE_CONFLICT', '步骤序列已被修改，请刷新后重试');
    }
    const validated = steps.safeParse(record.steps);
    if (!validated.success) throw visionError('SEQUENCE_CORRUPT', '保存的步骤格式无效，请检查步骤序列');
    const controller = new AbortController();
    // Background calls outlive their HTTP request, but not the service owning it.
    const parent = args.background ? context.serviceSignal : context.signal;
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const info = { runId: randomUUID(), sequenceId: record.sequenceId, revision: record.revision,
      stepCount: record.steps.length, startedAt: Date.now() };
    const progress = { ...info, index: 0 };
    const execution = { controller, progress };
    active = execution;
    execution.done = runSteps({
      record: { ...record, steps: validated.data }, currentSession, withInput, views, progress,
      context: { signal, saveEvidence: context.saveEvidence },
    }).then(result => {
      lastRun = { ...info, ...result };
      return lastRun;
    }).finally(() => { active = undefined; });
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
    if (name === 'runSequence') return run(args, context);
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
  return { call, close };
}

module.exports = { createSequenceService };
