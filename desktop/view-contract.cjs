'use strict';

const { z } = require('zod');

const id = z.string().trim().min(1).max(120);
const frameRef = z.string().min(1).max(200);
const ratio = z.number().min(0).max(1);
const fraction = z.number().positive().max(1);
const region = z.strictObject({ x: ratio, y: ratio, width: fraction, height: fraction })
  .refine(rect => rect.x + rect.width <= 1 + 1e-9 && rect.y + rect.height <= 1 + 1e-9, '区域必须位于画面内');
const role = z.enum(['draft', 'required', 'support']);
const params = z.strictObject({
  threshold: ratio.optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  colorTolerance: z.number().min(0).max(255).optional(),
  edgeThreshold: z.number().min(1).max(255).optional(),
  expectedText: z.string().trim().min(1).max(120).optional(),
  language: z.enum(['chi_sim', 'eng']).optional(),
  textMode: z.enum(['line', 'sparse']).optional(),
  textMatch: z.enum(['exact', 'contains']).optional(),
}).default({});
const feature = z.strictObject({
  kind: z.enum(['color', 'template', 'contour', 'text']),
  region,
  searchRegion: region.optional(),
  role: role.default('draft'),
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
  const common = ['threshold'];
  const fields = {
    color: ['color', 'colorTolerance'], template: [], contour: ['edgeThreshold'],
    text: ['expectedText', 'language', 'textMode', 'textMatch'],
  };
  for (const key of Object.keys(value.params)) {
    if (!common.includes(key) && !fields[value.kind].includes(key)) {
      ctx.addIssue({ code: 'custom', path: ['params', key], message: '参数与特征类型不匹配' });
    }
  }
});

const sampleFrameRefs = z.array(frameRef).max(4).default([]);
const viewMetadata = {
  viewType: z.enum(['page', 'loading', 'logo']).optional(),
  description: z.string().trim().max(500).optional(),
};
const viewSchemas = {
  createView: z.strictObject({ appId: id, name: id, groupId: id.nullable().optional(), ...viewMetadata }),
  updateView: z.strictObject({ viewId: id, ...viewMetadata }),
  listViewLibrary: z.strictObject({}),
  getViewDetails: z.strictObject({ viewId: id }),
  createViewGroup: z.strictObject({ appId: id, name: id }),
  renameViewGroup: z.strictObject({ groupId: id, name: id }),
  removeViewGroup: z.strictObject({ groupId: id }),
  moveView: z.strictObject({ viewId: id, groupId: id.nullable() }),
  listViews: z.strictObject({ appId: id }),
  linkViews: z.strictObject({ fromViewId: id, toViewId: id, action: id.optional() }),
  listFeatureAlgorithms: z.strictObject({}),
  createViewFeature: z.strictObject({ viewId: id, frameRef, sampleFrameRefs, feature }),
  testViewFeature: z.strictObject({ featureId: id, frameRef }),
  setViewFeatureRole: z.strictObject({ featureId: id, role }),
  probeViewFeatures: z.strictObject({
    frameRef, sampleFrameRefs, features: z.array(feature).min(1).max(6),
    samples: z.array(z.strictObject({ frameRef, expected: z.boolean().optional() })).min(1).max(12),
  }),
  recognizeView: z.strictObject({ appId: id, previousViewId: id.optional(), diagnostics: z.boolean().default(false) }),
  locateViewTarget: z.strictObject({ viewId: id, targetId: id, sameRowAs: id.optional() }),
};

function visionError(code, message) {
  return Object.assign(new Error(message), { code });
}

const viewTools = [
  ['create_view', 'createView', '按应用登记一个视图'],
  ['update_view', 'updateView', '更新视图说明或标记为加载页或 Logo 页'],
  ['list_view_library', 'listViewLibrary', '浏览应用、视图组和已登记视图'],
  ['get_view_details', 'getViewDetails', '查看单个视图的特征、按钮状态和跳转关系'],
  ['create_view_group', 'createViewGroup', '为应用创建视图组'],
  ['rename_view_group', 'renameViewGroup', '重命名视图组'],
  ['remove_view_group', 'removeViewGroup', '移除视图组并将其中的视图放回未分组'],
  ['move_view', 'moveView', '将视图移到同一应用的指定分组或未分组'],
  ['list_views', 'listViews', '查询应用的视图、特征和跳转关系'],
  ['link_views', 'linkViews', '登记同一应用内的有向视图跳转'],
  ['list_feature_algorithms', 'listFeatureAlgorithms', '列出本地视觉算法和可调参数'],
  ['probe_view_features', 'probeViewFeatures', '用截图的 artifact.uri 批量试验局部特征'],
  ['create_view_feature', 'createViewFeature', '从截图的 artifact.uri 登记视图或按钮特征'],
  ['test_view_feature', 'testViewFeature', '用独立截图复测已保存的特征'],
  ['set_view_feature_role', 'setViewFeatureRole', '设置已登记特征的验证角色'],
  ['recognize_view', 'recognizeView', '从当前投屏画面识别已登记的视图'],
  ['locate_view_target', 'locateViewTarget', '在已确认的视图里找视觉按钮，返回归一化位置和状态'],
];

module.exports = { viewSchemas, viewTools, visionError };
