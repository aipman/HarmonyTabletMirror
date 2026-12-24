'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chooseLocale, translator, localizeDiagnostic } = require('../../desktop/shared/i18n.js');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

test('selects the first supported system language and falls back to English', () => {
  assert.equal(chooseLocale(['fr-CA', 'zh-Hans-CN', 'en-US']), 'zh-CN');
  assert.equal(chooseLocale(['en-GB', 'zh-CN']), 'en');
  assert.equal(chooseLocale(['fr-CA']), 'en');
  assert.equal(chooseLocale([]), 'en');
});

test('translates diagnostics while preserving SDK output and error codes', () => {
  const detail = '[Fail] ERRNO:123\nUSB device offline';
  assert.equal(localizeDiagnostic('en', `HDC 命令失败：${detail}`), `HDC command failed: ${detail}`);
  assert.equal(localizeDiagnostic('en', '包内 UiTest 连续触控组件 agent.so 校验失败'),
    'The bundled UiTest live touch component agent.so failed verification');
  assert.equal(localizeDiagnostic('zh-CN', `HDC 命令失败：${detail}`), `HDC 命令失败：${detail}`);
});

test('formats translated messages and leaves argument content intact', () => {
  const t = translator('en');
  assert.equal(t('连接'), 'Connect');
  assert.equal(t('MCP 已监听 {host}:{port}', { host: '127.0.0.1', port: 38765 }),
    'MCP is listening on 127.0.0.1:38765');
  assert.equal(translator('zh-CN')('连接'), '连接');
});

test('returns the English MCP guide under the same download name and tool schema', async () => {
  let skill;
  const artifacts = {
    uploadUrl: 'http://localhost/upload',
    async addArtifact(file) {
      skill = file;
      return { name: file.name, uri: 'vibe-testing://skill', mime: file.mime, bytes: file.data.length };
    },
  };
  const chinese = createMcpTools({}, artifacts);
  const english = createMcpTools({}, artifacts, 'en');
  assert.deepEqual(english.map(tool => tool.name), chinese.map(tool => tool.name));
  const help = await english.find(tool => tool.name === 'help').handler();
  assert.equal(help.structuredContent.product, 'Vibe Testing');
  assert.match(help.structuredContent.message, /^Call list_devices/);
  await english.find(tool => tool.name === 'download_skill').handler();
  assert.equal(skill.name, 'SKILL.md');
  assert.match(skill.data.toString(), /name: vibe-testing-mcp/);
  assert.match(skill.data.toString(), /# Vibe Testing MCP/);
});

test('includes both language resources for native capture states and the desktop version', () => {
  const device = path.resolve(__dirname, '../../device');
  const source = readFileSync(path.join(device, 'entry/src/main/cpp/capture.cpp'), 'utf8');
  const keys = new Set([...source.matchAll(/"(capture_[a-z_]+)"/g)].map(match => match[1]));
  const version = require('../../package.json').version;
  for (const locale of ['base', 'zh']) {
    const file = path.join(device, 'AppScope/resources', locale, 'element/string.json');
    const { string } = JSON.parse(readFileSync(file, 'utf8'));
    const translations = new Map(string.map(({ name, value }) => [name, value]));
    for (const key of keys) assert.ok(translations.get(key), `${locale}: ${key}`);
    assert.ok(translations.get('pc_client_version').endsWith(` ${version}`));
    assert.match(translations.get('capture_initialization_failed'), /%1\$d/);
  }
});
