'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const markdownit = require('markdown-it');

const script = readFileSync(require.resolve('../../desktop/renderer/agent-markdown.js'), 'utf8');

function node(tag) {
  return {
    tag, children: [],
    append(child) { this.children.push(child); },
    replaceChildren(fragment) { this.children = fragment.children; },
    get textContent() { return this.children.map(child => child.textContent).join(''); },
    set textContent(text) { this.children = [{ textContent: text }]; },
  };
}

function fixture() {
  const item = node('article');
  const history = { scrollHeight: 200, scrollTop: 0, follow: true };
  const opened = [];
  const copied = [];
  const timers = new Map();
  let id = 0;
  const createReply = runInNewContext(script + '\nagentMarkdown', {
    markdownit, URL, t: String,
    document: { createElement: node, createTextNode: textContent => ({ textContent }), createDocumentFragment: () => node() },
    tablet: { async agentOpenLink(url) { opened.push(url); } },
    navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    setTimeout(callback) { timers.set(++id, callback); return id; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  function tick() {
    const pending = [...timers.values()];
    timers.clear();
    for (const callback of pending) callback();
  }
  function find(tag, parent = item) {
    return (parent.children || []).flatMap(child => child.tag === tag ? [child] : find(tag, child));
  }
  const reply = createReply(item, history, () => history.follow);
  return { reply, history, opened, copied, timers, tick, find, item };
}

test('Markdown batches deltas, reparses incomplete formatting and flushes the final chunk synchronously', () => {
  const { reply, history, timers, tick, find, item } = fixture();
  reply.appendData('前缀 ');
  reply.appendData('**粗');
  assert.equal(timers.size, 1);
  assert.equal(item.textContent, '');
  tick();
  assert.equal(item.textContent, '前缀 **粗');
  assert.equal(history.scrollTop, 200);

  history.follow = false;
  history.scrollTop = 15;
  reply.appendData('体** 和 `code`');
  reply.finish();
  assert.equal(timers.size, 0);
  assert.equal(item.textContent, '前缀 粗体 和 code');
  assert.equal(find('strong')[0].textContent, '粗体');
  assert.equal(find('code')[0].textContent, 'code');
  assert.equal(history.scrollTop, 15);
  const paragraph = find('p')[0];
  reply.finish();
  assert.equal(find('p')[0], paragraph);
});

test('Markdown keeps HTML and images inert and routes only safe links through the desktop bridge', () => {
  const { reply, find, opened, item } = fixture();
  reply.appendData('<script>alert(1)</script> <img src=x onerror=alert(1)> ![图片说明](https://example.org/pixel)\n');
  reply.appendData('[脚本](javascript:alert(1)) [文件](file:///tmp/test) [站内](/local) [邮箱](mailto:me@example.org) ');
  reply.appendData('[凭据](https://user:pass@example.org/) [文档](https://example.org/docs)');
  reply.finish();
  assert.match(item.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(item.textContent, /图片说明/);
  assert.equal(find('script').length, 0);
  assert.equal(find('img').length, 0);
  assert.deepEqual(opened, []);
  const links = find('a');
  assert.deepEqual(links.map(link => link.href), ['https://example.org/docs']);
  let prevented = false;
  links[0].onclick({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(opened, ['https://example.org/docs']);
});

test('Markdown preserves code for copying and renders table headings, alignment and inline text', async () => {
  const { reply, tick, find, copied } = fixture();
  const code = 'const tag = "<div>";\n';
  reply.appendData('```js title\n' + code);
  tick();
  reply.appendData('```\n\n| 标签 | 数量 |\n| :--: | --: |\n| **A** | 2 |');
  reply.finish();
  assert.equal(find('pre')[0].textContent, code);
  assert.equal(find('span')[0].textContent, 'js');
  const button = find('button')[0];
  await button.onclick();
  assert.deepEqual(copied, [code]);
  assert.equal(button.textContent, '已复制');
  tick();
  assert.equal(button.textContent, '复制代码');
  assert.equal(find('table').length, 1);
  assert.deepEqual(find('th').map(cell => cell.textContent), ['标签', '数量']);
  assert.deepEqual(find('td').map(cell => cell.className), ['align-center', 'align-right']);
  assert.equal(find('strong', find('td')[0])[0].textContent, 'A');
});
