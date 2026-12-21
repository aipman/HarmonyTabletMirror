'use strict';

const { z } = require('zod');
const { pluginId } = require('./plugin-contract.cjs');
const { point, trajectory, pressDuration, swipeDuration, systemKey } = require('./input-contract.cjs');

const id = z.string().trim().min(1).max(120);
const revision = z.number().int().positive().optional();
const duration = (min, max) => z.number().int().min(min).max(max);
const component = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,199}$/);
const step = (type, fields) => z.strictObject({
  type: z.literal(type), label: z.string().trim().max(80).optional(), ...fields,
});

// A sequence is data. Only the named operations below can be dispatched.
const instruction = z.union([
  step('recognize_view', {
    viewId: id.optional().describe('Require this view. Omit to accept any single unambiguous match.'),
    timeoutMs: duration(0, 30_000).default(0).describe('Retry recognition for this long. Zero checks one frame.'),
    plugins: z.array(pluginId).max(16).optional(),
  }),
  step('execute_step', { linkId: id.describe('Existing executable view link with pre- and postconditions.') }),
  step('tap', point),
  step('long_press', { ...point, durationMs: pressDuration }),
  step('swipe', { points: trajectory, durationMs: swipeDuration }),
  step('wait', { durationMs: duration(1, 60_000) }),
  step('system_key', { key: systemKey }),
  step('hdc', { command: z.literal('start_app'), bundleName: component, abilityName: component }),
  step('hdc', { command: z.literal('stop_app'), bundleName: component }),
  step('hdc', { command: z.enum(['list_apps', 'device_model']) }),
]);
const steps = z.array(instruction).min(1).max(128).describe(
  'Ordered instructions. Coordinates are fractions of the screen from 0 to 1. Durations are milliseconds.');

const sequenceSchemas = {
  listSequences: z.strictObject({}),
  getSequence: z.strictObject({ sequenceId: id }),
  saveSequence: z.strictObject({
    sequenceId: id.optional().describe('Omit to create. Supply an ID to replace the entire sequence.'),
    revision, name: z.string().trim().min(1).max(80), description: z.string().trim().max(1000).default(''), steps,
  }),
  removeSequence: z.strictObject({ sequenceId: id, revision }),
  runSequence: z.strictObject({
    sequenceId: id, revision,
    background: z.boolean().default(false).describe('Return a run ID immediately. Poll sequence_status and use stop_sequence to cancel.'),
  }),
  sequenceStatus: z.strictObject({ runId: id.optional() }),
  stopSequence: z.strictObject({ runId: id.optional().describe('Use the run ID from sequence_status to avoid stopping a later run.') }),
};

const sequenceTools = [
  ['list_sequences', 'listSequences', '列出独立保存的步骤序列，返回 ID、名称、版本和步骤数'],
  ['get_sequence', 'getSequence', '按 sequenceId 读取完整有序步骤，执行前检查操作和目标'],
  ['save_sequence', 'saveSequence', '新建或完整替换步骤序列，编辑时带 sequenceId 和 revision。只保存，不执行'],
  ['remove_sequence', 'removeSequence', '删除指定步骤序列，保留视图库'],
  ['run_sequence', 'runSequence', '在当前设备上依次执行已保存步骤，失败即停。长流程可传 background=true'],
  ['sequence_status', 'sequenceStatus', '查看当前步骤进度或最近一次运行结果，步骤下标从 0 开始'],
  ['stop_sequence', 'stopSequence', '停止指定运行，不重试已经发出的输入'],
];

module.exports = { sequenceSchemas, sequenceTools, steps };
