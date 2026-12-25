'use strict';

const { z } = require('zod');

const id = z.string().trim().min(1).max(120);
const revision = z.number().int().positive();
const page = (size, max) => ({
  limit: z.number().int().min(1).max(max).default(size),
  offset: z.number().int().nonnegative().default(0),
});
const version = { caseId: id, revision };
const step = z.strictObject({
  action: z.string().trim().min(1).max(1000).describe('What to do or observe. Never executed as code.'),
  expectedResult: z.string().trim().min(1).max(1000).describe('Observable outcome required for this step.'),
  sequenceId: id.optional().describe('Optional saved sequence ending in assert_frame, recognize_view with viewId, or execute_step with linkId.'),
  sequenceRevision: revision.optional().describe('Required together with sequenceId. Check the exact sequence before binding.'),
}).refine(s => !!s.sequenceId === !!s.sequenceRevision, { path: ['sequenceRevision'] });

const definition = {
  title: z.string().trim().min(1).max(160),
  preconditions: z.string().trim().max(2000).default('').describe('Setup the caller must verify before running.'),
  postconditions: z.string().trim().max(2000).default('').describe('Follow-up or cleanup for the caller. Not executed automatically.'),
  steps: z.array(step).min(1).max(128).describe('Ordered manual steps. Bind every step to run automatically, at most 128 instructions in total.'),
};
const manualResult = z.strictObject({
  status: z.enum(['passed', 'failed', 'blocked', 'skipped']),
  actualResult: z.string().trim().min(1).max(2000).describe('Actual observation or reason this step could not be verified.'),
});

const testCaseSchemas = {
  listTestCases: z.strictObject({
    query: z.string().trim().max(200).default('').describe('Literal substring of the ID, title, conditions, actions or expected results.'),
    ...page(50, 200),
  }),
  getTestCase: z.strictObject({ caseId: id }),
  saveTestCase: z.strictObject({
    caseId: id.optional().describe('Omit both caseId and revision to create a new case.'),
    revision: revision.optional().describe('Required with caseId to replace the full definition.'),
    ...definition,
  }).refine(c => !!c.caseId === !!c.revision, { path: ['revision'] }),
  removeTestCase: z.strictObject(version),
  runTestCase: z.strictObject(version),
  recordTestCaseResult: z.strictObject({
    ...version,
    results: z.array(manualResult).min(1).max(128).describe('One result per case step, in order. Records only, no device access.'),
  }),
  listTestCaseRuns: z.strictObject({ caseId: id, ...page(10, 50) }),
};

const testCaseTools = [
  ['list_test_cases', 'listTestCases', '分页检索测试用例，返回版本、步骤数、绑定数和当前版本最近结果'],
  ['get_test_case', 'getTestCase', '读取测试用例的前后置条件、逐步操作、预期结果及序列绑定'],
  ['save_test_case', 'saveTestCase', '新建或完整替换测试用例，修改时提供 caseId 和 revision。只保存，不执行'],
  ['remove_test_case', 'removeTestCase', '删除指定版本的测试用例及其运行历史，保留步骤序列和视图库'],
  ['run_test_case', 'runTestCase', '按绑定的序列版本执行整个测试用例，失败即停。先自行确认前置条件，结束后自行处理后置条件'],
  ['record_test_case_result', 'recordTestCaseResult', '按步骤顺序记录人工实测结果，自动汇总用例状态，不操作设备'],
  ['list_test_case_runs', 'listTestCaseRuns', '按最新优先分页读取用例历史，含各次运行的原始操作、预期和逐步实测'],
];

module.exports = { testCaseSchemas, testCaseTools };
