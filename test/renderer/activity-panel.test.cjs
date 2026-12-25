'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { mcpActivity } = require('../../desktop/core/activity-log.cjs');
const { translator } = require('../../desktop/shared/i18n.js');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { viewTools } = require('../../desktop/contracts/view-contract.cjs');
const { sequenceTools } = require('../../desktop/contracts/sequence-contract.cjs');
const { testCaseTools } = require('../../desktop/contracts/test-case-contract.cjs');
const { videoOutputTools } = require('../../desktop/contracts/video-output-contract.cjs');

const script = readFileSync(require.resolve('../../desktop/renderer/activity-panel.js'), 'utf8');

function element(tagName) {
  return {
    tagName, children: [], dataset: {}, open: false,
    get firstElementChild() { return this.children[0]; },
    get lastElementChild() { return this.children.at(-1); },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    insertBefore(item, next) { this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, item); },
    querySelectorAll() { return this.children; },
    querySelector(selector) { return this.children.find(child => '.' + child.className === selector); },
  };
}

function panel(locale) {
  const stream = element('div');
  const document = { createElement: element, querySelector: id => id === '#activity-items' ? stream : element('p') };
  let show;
  const tablet = { activityList: async () => [], activityChanged: listener => { show = listener; } };
  runInNewContext(script, { document, tablet, locale, t: translator(locale) });
  return { show, stream };
}

test('uses localized labels for each MCP tool and its desktop and CLI aliases', () => {
  const commands = new Set(createMcpTools({ getUserSelection() {} }, {}).map(tool => tool.name));
  for (const [tool] of sequenceTools) commands.add(tool);
  for (const [tool] of testCaseTools) commands.add(tool);
  const aliases = [...viewTools, ...sequenceTools, ...testCaseTools, ...videoOutputTools];
  for (const [tool] of videoOutputTools) commands.add(tool);
  const desktop = ['devices', 'install', 'install-signed', 'huawei-login', 'touch', 'key', 'longPress',
    'view-capture', 'capture_view_reference', 'mcp-change', 'mcp-copy', 'video-output-copy', 'video-output-copy-format',
    'set-keep-awake', 'keep-awake'];
  for (const locale of ['zh-CN', 'en']) {
    const { show, stream } = panel(locale);
    const titles = new Map();
    for (const command of [...commands, ...desktop, ...aliases.map(([, method]) => method)]) {
      show({ id: command, command, source: 'mcp', status: 'running', startedAt: titles.size });
      const row = stream.firstElementChild;
      const title = row.firstElementChild.firstElementChild.children[1].textContent;
      assert.notEqual(title, translator(locale)('其他操作'), command);
      assert.notEqual(title, command, command);
      assert.equal(/\p{Script=Han}/u.test(title), locale === 'zh-CN', command);
      titles.set(command, title);
    }
    for (const [tool, method] of aliases) assert.equal(titles.get(tool), titles.get(method), tool);
  }
});

test('keeps command details and formatted payloads collapsed and preserves expanded arguments on completion', () => {
  const { show, stream } = panel('zh-CN');
  const base = { id: '1', source: 'mcp', actor: 'Agent', startedAt: 1000, command: 'recognize_view',
    args: { diagnostics: true } };
  show({ ...base, status: 'running' });
  const row = stream.firstElementChild;
  assert.equal(row.open, false);
  assert.equal(row.children[1].children[1].textContent, base.command);
  row.open = true;
  const args = row.querySelector('.activity-args');
  assert.equal(args.open, false);
  assert.equal(args.lastElementChild.textContent, '');
  args.open = true;
  args.ontoggle();
  assert.equal(args.lastElementChild.textContent, JSON.stringify(base.args, null, 2));
  const response = { matches: [{ similarity: 0.95 }] };
  show({ ...base, status: 'completed', finishedAt: 1200, response, result: { status: 'matched' } });
  assert.equal(stream.children.length, 1);
  assert.equal(row.open, true);
  assert.equal(row.querySelector('.activity-args').open, true);
  const result = row.querySelector('.activity-response');
  assert.equal(result.open, false);
  assert.equal(result.firstElementChild.textContent, '响应');
  result.open = true;
  result.ontoggle();
  assert.equal(result.lastElementChild.textContent, JSON.stringify(response, null, 2));
  show({ id: '2', source: 'CLI', startedAt: 2000, command: 'recognizeView', status: 'completed', result: { ok: true } });
  const history = stream.firstElementChild;
  assert.equal(history.querySelector('.activity-args'), undefined);
  assert.equal(history.querySelector('.activity-response').firstElementChild.textContent, '结果摘要');
});

test('labels redacted arguments and keeps private input out of expanded details', () => {
  const { show, stream } = panel('zh-CN');
  for (const command of ['input_text', 'keyboard']) {
    const entry = { id: command, source: 'mcp', startedAt: 1, command, status: 'completed' };
    const details = mcpActivity({ ...entry, args: { text: 'private', keys: ['KeyA'] }, response: { name: 'private' } });
    show({ ...entry, ...details });
    const row = stream.firstElementChild;
    assert.match(row.querySelector('.activity-args').firstElementChild.textContent, /已隐藏敏感内容/);
    for (const section of row.children.slice(2)) {
      section.open = true;
      section.ontoggle();
      assert.doesNotMatch(section.lastElementChild.textContent, /private|KeyA/);
    }
  }
});
