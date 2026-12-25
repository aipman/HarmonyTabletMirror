'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator } = require('../../desktop/shared/i18n.js');

function node(tag) {
  return {
    tag, children: [], dataset: {}, open: false, textContent: '',
    append(...items) { items.forEach(item => { item.parent = this; this.children.push(item); }); },
    insertBefore(item, before) { item.parent = this; this.children.splice(this.children.indexOf(before), 0, item); },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    get lastElementChild() { return this.children.at(-1); },
    get childElementCount() { return this.children.length; },
    set innerHTML(_) { assert.fail('Trace content must be plain text'); },
  };
}

const text = item => item.textContent + item.children.map(text).join('');
const script = readFileSync(require.resolve('../../desktop/renderer/agent-trace.js'), 'utf8');

function fixture() {
  const messages = node('div');
  const trace = runInNewContext(script + '\ncreateAgentTrace(messages)', {
    document: { createElement: node }, messages, t: translator('zh-CN'),
    activityName: () => '识别视图',
  });
  return { messages, trace, steps: () => messages.children[0].children[1].children };
}

test('idle thoughts create no empty row, and progress deltas share collapsed steps', () => {
  const { messages, trace, steps } = fixture();
  trace.push({ type: 'phase', phase: 'thinking', text: 'not for display' });
  assert.equal(trace.status(), '正在思考…');
  assert.equal(messages.children.length, 0);
  trace.push({ type: 'summary', id: 'a', text: '核对' });
  trace.push({ type: 'progress', id: 'b', text: '读取设备' });
  trace.push({ type: 'summary', id: 'a', text: '预期结果' });
  assert.equal(messages.children.length, 1);
  const root = messages.children[0];
  assert.equal(root.tag, 'details');
  assert.equal(root.open, false);
  assert.match(text(root.children[0]), /执行过程.*2 步/);
  assert.ok(steps().every(row => row.tag === 'details' && !row.open));
  assert.match(text(steps()[0]), /核对预期结果/);
  assert.doesNotMatch(text(root), /not for display/);
});

test('interleaved tools retain order and expanded state across updates, with bounded plain-text details', () => {
  const { messages, trace, steps } = fixture();
  const a = { type: 'tool', id: 'a', text: 'vibe_testing.recognize_view' };
  const b = { type: 'tool', id: 'b', text: '执行命令' };
  trace.push({ ...a, status: 'running', detail: 'requested view' });
  const row = steps()[0];
  messages.children[0].open = row.open = true;
  trace.push({ ...b, status: 'running' });
  trace.push({ ...b, status: 'failed', result: '<svg onload="bad">' + 'x'.repeat(150000) });
  assert.equal(trace.status(), '调用工具 · 识别视图');
  trace.push({ ...a, status: 'completed', result: '0.93' });
  assert.equal(trace.status(), '查看结果 · 识别视图');
  assert.equal(steps().length, 2);
  assert.equal(row, steps()[0]);
  assert.equal(row.open, true);
  assert.equal(row.dataset.status, 'completed');
  assert.match(text(row), /requested view.*0.93/s);
  assert.match(text(steps()[1]), /<svg onload="bad">/);
  assert.ok(text(steps()[1]).length < 17000);
  trace.finish('done');
  assert.equal(trace.status(), '');
  assert.equal(steps()[1].dataset.status, 'failed');
  assert.match(text(messages.children[0].children[0]), /调用失败/);
});

test('folds a pre-tool Markdown reply in place without moving subsequent user guidance', () => {
  const { messages, trace } = fixture();
  const user = node('div'), reply = node('div'), steer = node('div');
  reply.className = 'agent-reply';
  reply.append(node('small'), node('div'));
  reply.lastElementChild.textContent = '核对画面';
  messages.append(user, reply, steer);
  trace.foldReply(reply);
  assert.equal(messages.children.length, 3);
  assert.equal(messages.children[0], user);
  assert.equal(messages.children[2], steer);
  const group = messages.children[1];
  assert.equal(group.tag, 'details');
  assert.match(text(group), /核对画面/);
  assert.notEqual(reply.parent, messages);
});

test('legacy tool pairs coalesce, and an interrupted turn never receives late updates', () => {
  const { trace, steps } = fixture();
  const call = { type: 'tool', text: 'vibe_testing.recognize_view' };
  trace.push({ ...call, status: 'running' });
  trace.push({ ...call, status: 'completed' });
  trace.push({ ...call, status: 'running' });
  trace.finish('stopped');
  trace.push({ ...call, status: 'completed' });
  assert.equal(steps().length, 2);
  assert.equal(steps()[0].dataset.status, 'completed');
  assert.equal(steps()[1].dataset.status, 'interrupted');
});
