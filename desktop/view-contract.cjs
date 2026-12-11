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
const viewSchemas = {
  createView: z.strictObject({ appId: id, name: id }),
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

module.exports = { viewSchemas, visionError };
