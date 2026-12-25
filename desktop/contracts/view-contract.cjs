'use strict';

const { z } = require('zod');
const { pluginId, pluginOptions, pluginSchemas, pluginTools } = require('./plugin-contract.cjs');

const id = z.string().trim().min(1).max(120);
const frameRef = z.string().min(1).max(200);
const ratio = z.number().min(0).max(1);
const fraction = z.number().positive().max(1);
const region = z.strictObject({ x: ratio, y: ratio, width: fraction, height: fraction })
  .refine(rect => rect.x + rect.width <= 1 + 1e-9 && rect.y + rect.height <= 1 + 1e-9, '区域必须位于画面内');
const role = z.enum(['draft', 'required', 'support']);
const searchMode = z.enum(['auto', 'local', 'full']).describe(
  'auto: try the registered region, map the app window, then search the full frame on a miss. local: stay in the mapped region. full: search the whole frame. Defaults to local for colors and targets with an explicit searchRegion, auto otherwise.');
const params = z.strictObject({
  options: pluginOptions.optional().describe('Extension-specific JSON options for a registered algorithm.'),
  searchMode: searchMode.optional(),
  scaleFactors: z.array(z.number().min(0.25).max(4)).min(1).max(5).optional()
    .describe('Target size multipliers for a full-frame search, relative to the mapped feature size.'),
  threshold: ratio.optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  colorTolerance: z.number().min(0).max(255).optional(),
  colorWeight: ratio.optional().describe('Template color weight. 0 keeps grayscale matching, 0.5 combines color and shape.'),
  edgeThreshold: z.number().min(1).max(255).optional(),
  expectedText: z.string().trim().min(1).max(120).optional(),
  language: z.enum(['chi_sim', 'eng']).optional(),
  textMode: z.enum(['line', 'sparse']).optional(),
  textMatch: z.enum(['exact', 'contains']).optional(),
}).default({});
const feature = z.strictObject({
  kind: z.union([z.enum(['color', 'template', 'contour', 'text']), pluginId])
    .describe('Built-in kind or plugin ID returned by list_feature_algorithms.'),
  region,
  searchRegion: region.optional(),
  role: role.default('draft'),
  variantOf: id.optional().describe('Existing feature of the same view and target. Alternative appearances count as a single match.'),
  targetId: id.optional(),
  state: id.optional(),
  params,
}).superRefine((value, ctx) => {
  if (value.kind === 'text' && !value.params.expectedText) {
    ctx.addIssue({ code: 'custom', path: ['params', 'expectedText'], message: '文字特征需要预期文字' });
  }
  if (value.state && !value.targetId) {
    ctx.addIssue({ code: 'custom', path: ['state'], message: '状态需要目标标识' });
  }
  const common = ['threshold', 'searchMode'];
  const fields = {
    color: ['color', 'colorTolerance', 'scaleFactors'], template: ['scaleFactors', 'colorWeight'], contour: ['edgeThreshold', 'scaleFactors'],
    text: ['expectedText', 'language', 'textMode', 'textMatch'],
  };
  for (const key of Object.keys(value.params)) {
    if (!common.includes(key) && !(fields[value.kind] ?? ['options']).includes(key)) {
      ctx.addIssue({ code: 'custom', path: ['params', key], message: '参数与特征类型不匹配' });
    }
  }
});

const sampleFrameRefs = z.array(frameRef).max(4).default([]);
const viewMetadata = {
  viewType: z.enum(['page', 'loading', 'logo']).optional(),
  description: z.string().trim().max(500).optional(),
};
const mode = z.enum(['normal', 'fast', 'expected', 'exhaustive']).describe(
  'normal/exhaustive: all configured candidates. fast/expected: local regions and window mapping unless searchMode overrides. Inspect scope.complete.').optional();
const step = z.strictObject({
  linkId: id.optional().describe('Use an executable link instead of fromViewId, action and expect.'),
  appId: id.optional(),
  fromViewId: id.optional(),
  fromView: id.optional().describe('Unique source name, optionally scoped by appId. Prefer IDs for ambiguous names.'),
  action: z.strictObject({ type: z.literal('tap'), targetId: id, state: id.optional(), sameRowAs: id.optional() }).optional(),
  expect: z.strictObject({ viewId: id.optional(), view: id.optional(), targetId: id.optional(), state: id.optional() }).optional(),
  timeoutMs: z.number().int().min(300).max(30000).optional().describe('Total step timeout in milliseconds. Default 3000.'),
  stableFrames: z.number().int().min(1).max(5).optional().describe('Consecutive distinct post-action frames. Default 2.'),
});
const viewSchemas = {
  ...pluginSchemas,
  createView: z.strictObject({ appId: id, name: id, groupId: id.nullable().optional(), ...viewMetadata }),
  updateView: z.strictObject({ viewId: id, name: id.optional(), ...viewMetadata }),
  removeView: z.strictObject({ viewId: id }),
  listViewLibrary: z.strictObject({}),
  createLibrarySnapshot: z.strictObject({ label: id.optional() }),
  listLibrarySnapshots: z.strictObject({}),
  snapshotFile: z.strictObject({ snapshotId: z.uuidv4() }),
  restoreLibrarySnapshot: z.strictObject({ snapshotId: z.uuidv4() }),
  getViewDetails: z.strictObject({ viewId: id }),
  createViewGroup: z.strictObject({ appId: id, name: id }),
  renameViewGroup: z.strictObject({ groupId: id, name: id }),
  removeViewGroup: z.strictObject({ groupId: id }),
  moveView: z.strictObject({ viewId: id, groupId: id.nullable() }),
  listViews: z.strictObject({ appId: id }),
  linkViews: z.strictObject({
    fromViewId: id, toViewId: id, action: id.optional().describe('Optional human-readable label.'),
    targetId: id.optional().describe('Tap this required source target. Omit for a descriptive link only.'),
    fromState: id.optional(), expectTargetId: id.optional(), expectState: id.optional(),
    timeoutMs: z.number().int().min(300).max(30000).optional().describe('Transition timeout in ms, default 3000.'),
  }),
  unlinkViews: z.strictObject({ linkId: id }),
  listFeatureAlgorithms: z.strictObject({}),
  createViewFeature: z.strictObject({ viewId: id, frameRef, sampleFrameRefs, feature }),
  addViewFeatureVariant: z.strictObject({ featureId: id, frameRef, sampleFrameRefs, region: region.optional(),
    searchRegion: region.optional(), params }),
  testViewFeature: z.strictObject({ featureId: id, frameRef, searchMode: searchMode.optional() }),
  // Opt-in visual diagnostics. Keep images out of the normal recognition and library responses.
  inspectViewFeature: z.strictObject({ featureId: id, referenceOnly: z.boolean().default(false) }),
  setViewFeatureRole: z.strictObject({ featureId: id, role }),
  updateViewFeature: z.strictObject({
    featureId: id, role: role.optional(), params: params.optional(),
    targetId: id.nullable().optional().describe('Applies to all appearances. null detaches the target and its state.'),
    state: id.nullable().optional().describe('Applies to all appearances. null clears the target state.'),
    searchRegion: region.nullable().optional(),
  }),
  removeViewFeature: z.strictObject({ featureId: id }),
  probeViewFeatures: z.strictObject({
    frameRef, sampleFrameRefs, features: z.array(feature).min(1).max(6),
    samples: z.array(z.strictObject({ frameRef, expected: z.boolean().optional() })).min(1).max(12),
  }),
  recognizeView: z.strictObject({ appId: id.optional(), previousViewId: id.optional(),
    plugins: z.array(pluginId).max(16).optional().describe('Select active context/view plugins listed in help. Omit for enabled defaults, [] for visual only.'),
    pluginOptions: z.record(pluginId, pluginOptions).optional().describe('Per-call options keyed by selected plugin ID.'),
    mode, expectedViewId: id.optional(), searchMode: searchMode.optional(), diagnostics: z.boolean().default(false) }),
  locateViewTarget: z.strictObject({ viewId: id, targetId: id, sameRowAs: id.optional(), searchMode: searchMode.optional(), mode }),
  executeStep: step,
  runTest: z.strictObject({ steps: z.array(step).min(1).max(32) }),
  navigateToView: z.strictObject({
    viewId: id.optional(), destination: id.optional(), appId: id.optional(), dryRun: z.boolean().default(false),
    maxSteps: z.number().int().min(1).max(16).default(8),
  }),
  saveViewSample: z.strictObject({ frameRef, expectedViewId: id.nullable(), label: z.string().trim().max(120).optional() }),
  listViewSamples: z.strictObject({}),
  previewViewSample: z.strictObject({ sampleId: id }),
  labelViewSample: z.strictObject({ sampleId: id, expectedViewId: id.nullable(), label: z.string().trim().max(120).optional() }),
  removeViewSample: z.strictObject({ sampleId: id }),
  replayViewSamples: z.strictObject({ appId: id.optional(), samples: z.array(z.union([
    z.strictObject({ frameRef, expectedViewId: id.nullable().describe('Use null for an unknown page that must not match any view.') }),
    z.strictObject({ sampleId: id }),
  ])).min(1).max(12) }),
};

const viewTools = [
  ['create_view', 'createView', '按应用登记视图，设备系统视图使用 @device'],
  ['update_view', 'updateView', '修改视图名称、说明或类型，保留原有标识和关联'],
  ['remove_view', 'removeView', '删除指定视图、其全部特征及所有进出该视图的跳转'],
  ['list_view_library', 'listViewLibrary', '浏览应用、视图组和已登记视图'],
  ['get_view_details', 'getViewDetails', '查看单个视图的特征、按钮状态和跳转关系'],
  ['create_view_group', 'createViewGroup', '为应用创建视图组'],
  ['rename_view_group', 'renameViewGroup', '重命名视图组'],
  ['remove_view_group', 'removeViewGroup', '移除视图组并将其中的视图放回未分组'],
  ['move_view', 'moveView', '将视图移到同一应用的指定分组或未分组'],
  ['list_views', 'listViews', '查询应用的视图、特征和跳转关系'],
  ['link_views', 'linkViews', '登记跨应用或系统视图的跳转，传 targetId 创建可执行的点击跳转，两侧视图和指定按钮需有必要特征'],
  ['unlink_views', 'unlinkViews', '按 linkId 删除一条跳转，保留两侧视图和特征'],
  ['list_feature_algorithms', 'listFeatureAlgorithms', '列出本地视觉算法和可调参数'],
  ['probe_view_features', 'probeViewFeatures', '用截图的 artifact.uri 批量试验局部特征'],
  ['create_view_feature', 'createViewFeature', '从截图的 artifact.uri 登记视图或按钮特征'],
  ['add_view_feature_variant', 'addViewFeatureVariant', '用 featureId 和新截图 frameRef 追加深色等外观，任一外观命中只计一次'],
  ['test_view_feature', 'testViewFeature', '用独立截图复测已保存的特征'],
  ['set_view_feature_role', 'setViewFeatureRole', '设置已登记特征的验证角色'],
  ['update_view_feature', 'updateViewFeature', '修正特征角色、匹配参数或搜索区域，修改按钮标识和状态会同步到同组外观'],
  ['remove_view_feature', 'removeViewFeature', '删除指定特征，保留同组其他外观'],
  ['recognize_view', 'recognizeView', '识别当前画面，省略 appId 时搜索设备系统视图和所有应用'],
  ['locate_view_target', 'locateViewTarget', '在已确认的视图里找视觉按钮，返回归一化位置和状态'],
  ['execute_step', 'executeStep', '用 linkId 或 fromViewId、action 和 expect 验证一次点击。仅 passed 表示通过，sent_unconfirmed 不可盲目重试'],
  ['run_test', 'runTest', '本地依次验证最多 32 个点击步骤，遇到失败立即停止，返回每步结果和失败位置'],
  ['navigate_to_view', 'navigateToView', '从当前页沿已登记的可执行跳转前往 viewId 或 destination，dryRun=true 仅规划路径'],
  ['replay_view_samples', 'replayViewSamples', '对带有期望视图标注的截图回放识别，统计错认、漏认和多重命中，不操作设备'],
  ['save_view_sample', 'saveViewSample', '明确选择需要保留的整张截图和预期视图用于本地复测，未知页传 null。样本不会随视图库分享'],
  ['list_view_samples', 'listViewSamples', '列出本地保存的识别样本及标注，不返回图片内容'],
  ['label_view_sample', 'labelViewSample', '更正本地样本的预期视图和标签，不修改截图'],
  ['remove_view_sample', 'removeViewSample', '删除一个本地复测样本和对应截图'],
];

// Library snapshots are local only. MCP registers plugin tools separately with its approval policy.
const localViewTools = [
  ...viewTools,
  ...pluginTools,
  ['create_library_snapshot', 'createLibrarySnapshot'],
  ['list_library_snapshots', 'listLibrarySnapshots'],
  ['restore_library_snapshot', 'restoreLibrarySnapshot'],
];

module.exports = { viewSchemas, viewTools, localViewTools, region };
