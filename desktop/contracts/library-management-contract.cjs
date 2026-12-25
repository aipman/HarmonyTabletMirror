'use strict';

const { z } = require('zod');
const { viewSchemas } = require('./view-contract.cjs');
const { sequenceSchemas } = require('./sequence-contract.cjs');
const { testCaseSchemas } = require('./test-case-contract.cjs');

const libraries = ['views', 'sequences', 'testCases'];
const { title, preconditions, postconditions, steps } = testCaseSchemas.saveTestCase.shape;
const cases = z.strictObject({ title, preconditions, postconditions, steps });
const sequences = sequenceSchemas.saveSequence.omit({ sequenceId: true, revision: true });
const ids = schema => z.array(schema).max(1000).refine(values => new Set(values).size === values.length,
  'Provide each ID only once.').optional();
const confirmation = {
  dryRun: z.boolean().default(true).describe('Preview first. Commit only after reviewing the impact and confirming the scope.'),
  digest: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('Only for dryRun=false. Copy the digest from the same preview.'),
};
const confirmed = args => args.dryRun ? args.digest === undefined : !!args.digest;
const bounded = (keys, max) => obj => {
  const n = keys.reduce((sum, key) => sum + (obj[key]?.length ?? 0), 0);
  return n > 0 && n <= max;
};

const managementSchemas = {
  listLibraryItems: z.strictObject({
    scope: z.enum(libraries), query: z.string().trim().max(200).default(''),
    offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(50),
  }),
  createLibraryItems: z.strictObject({
    views: z.array(viewSchemas.createView).max(200).optional(),
    sequences: z.array(sequences).max(200).optional(),
    testCases: z.array(cases).max(200).optional(),
  }).refine(bounded(libraries, 200), 'Provide 1 to 200 new items in total.'),
  removeLibraryItems: z.strictObject({
    viewIds: ids(viewSchemas.removeView.shape.viewId),
    sequenceIds: ids(sequenceSchemas.removeSequence.shape.sequenceId),
    caseIds: ids(testCaseSchemas.removeTestCase.shape.caseId),
    ...confirmation,
  }).refine(bounded(['viewIds', 'sequenceIds', 'caseIds'], 1000), 'Provide 1 to 1000 IDs in total.').refine(confirmed),
  clearLibrary: z.strictObject({
    scope: z.enum([...libraries, 'project']).describe('One entire library, or project for all three. No search filters apply.'),
    ...confirmation,
  }).refine(confirmed),
};

const managementTools = [
  ['list_library_items', 'listLibraryItems', '分页查看指定库的名称、标识和摘要，可按名称或标识搜索。'],
  ['create_library_items', 'createLibraryItems', '一次新建 1 至 200 个视图、步骤序列或测试用例，整批保存，不执行步骤。'],
  ['remove_library_items', 'removeLibraryItems', '按标识批量删除 1 至 1000 项。默认只预览，确认影响后用原参数、dryRun=false 和 digest 提交。'],
  ['clear_library', 'clearLibrary', '清空整个指定库，project 表示三个库。默认只预览，确认范围后用相同 scope、dryRun=false 和 digest 提交。'],
];

module.exports = { managementSchemas, managementTools };
