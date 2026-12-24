'use strict';

const { z } = require('zod');

const pluginId = z.string().max(80).regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/);
const pluginOptions = z.record(z.string().max(80), z.json());

const pluginManifest = z.strictObject({
  apiVersion: z.literal(1),
  id: pluginId,
  name: z.string().trim().min(1).max(100),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/).max(64),
  kind: z.enum(['device', 'feature', 'context', 'view']),
  entry: z.string().regex(/^[\w-]+\.(cjs|cts|ts)$/),
  device: pluginId.optional(),
  requires: z.array(pluginId).max(12).default([]),
  pixels: z.boolean().default(false),
  timeoutMs: z.number().int().min(100).max(15000).default(3500),
  algorithm: z.strictObject({
    version: z.number().int().positive(),
    defaults: z.strictObject({
      threshold: z.number().min(0).max(1),
      searchMode: z.enum(['local', 'auto', 'full']).default('local'),
      options: pluginOptions.default({}),
    }),
    parameters: pluginOptions.default({}),
  }).optional(),
}).refine(p =>
  (p.kind === 'feature') === !!p.algorithm &&
  (p.kind === 'view' || p.requires.length === 0) &&
  (!p.device || p.kind === 'view' || p.kind === 'context'));

const pluginSchemas = {
  listPlugins: z.strictObject({}),
  installPlugin: z.strictObject({ directory: z.string().min(1).max(4096)
    .describe('Absolute directory on the desktop host containing plugin.json and its entry file. Unpack ZIP files first.') }),
  removePlugin: z.strictObject({ id: pluginId }),
  setPluginEnabled: z.strictObject({ id: pluginId, enabled: z.boolean() }),
};

const pluginTools = [
  ['list_plugins', 'listPlugins', '列出插件、依赖和启用状态，查看当前设备插件及重启后的选择'],
  ['install_plugin', 'installPlugin', '从氛围测试所在电脑的绝对目录安装并启用可信插件，需要在桌面确认'],
  ['remove_plugin', 'removePlugin', '卸载本地安装的插件，需要在桌面确认，保留原始目录'],
  ['set_plugin_enabled', 'setPluginEnabled', '启用或停用已有插件，启用设备插件会切换设备支持，重启后生效'],
];

module.exports = { pluginId, pluginOptions, pluginManifest, pluginSchemas, pluginTools };
