'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');
const { translator } = require('../../desktop/shared/i18n.js');

const source = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');
const script = source('agent-panel.js');

function panel() {
  const nodes = new Map();
  function node() {
    return {
      hidden: false, checked: true, value: '', textContent: '', dataset: {}, children: [],
      setAttribute() {}, scrollIntoView() {}, focus() {}, remove() {},
      addEventListener(name, listener) { this[name] = listener; },
      replaceChildren() { this.children = []; },
      append(child) { this.children.push(child); },
      appendChild(child) { this.append(child); return child; },
      prepend(child) { this.children.unshift(child); },
      get lastElementChild() { return this.children.at(-1); },
    };
  }
  for (const [tag, id] of source('index.html').matchAll(/<[^>]* id="([^"]+)"[^>]*>/g)) {
    const element = node();
    element.hidden = /\shidden\b/.test(tag);
    nodes.set(id, element);
  }
  const get = name => nodes.get('agent-' + name);
  const calls = [];
  const api = {
    onAgentEvent(handler) { this.emit = handler; },
    async agentStatus() {
      return { state: 'disconnected', provider: null,
        providers: [{ id: 'codex', installed: true }, { id: 'opencode', installed: false }] };
    },
    async agentConnect(id) { calls.push(id); },
    async agentSend(item) { calls.push(item); },
    async agentApprove(item) { calls.push(item); },
  };
  const selection = { kind: 'step', sequenceId: 's', revision: 3, stepIndex: 1 };
  runInNewContext(script, {
    document: { getElementById: id => nodes.get(id), createElement: node,
      createTextNode: () => ({ text: '', appendData(text) { this.text += text; } }) },
    tablet: api, t: translator('zh-CN'), message: String, activityName: () => '读取用户选中项',
    userSelection: { current: () => selection, watch() {} }, window: { confirm: () => true },
  });
  return { get, api, calls, selection };
}

test('setup enables installed agents only, preserves IME input and lets the user omit a selection', async () => {
  const { get, api, calls, selection } = panel();
  get('open').onclick();
  await tick();
  assert.equal(get('codex').disabled, false);
  assert.equal(get('opencode').disabled, true);
  await get('codex').onclick();
  assert.equal(calls[0], 'codex');
  const input = get('input');
  input.value = '问题';
  input.keydown({ key: 'Enter', isComposing: true });
  input.keydown({ key: 'Enter', shiftKey: true });
  assert.equal(calls.length, 1);
  input.keydown({ key: 'Enter', preventDefault() {} });
  await tick();
  assert.equal(calls[1].selection, selection);
  get('include').checked = false;
  input.value = '第二条';
  await get('send').onclick();
  assert.equal(calls[2].selection, null);
  api.emit({ type: 'state', provider: 'codex', state: 'running' });
  api.emit({ type: 'text', text: '<img ' });
  api.emit({ type: 'text', text: 'src="untrusted">' });
  assert.equal(get('messages').lastElementChild.lastElementChild.text, '<img src="untrusted">');
  const tool = { type: 'tool', text: 'framepilot.get_user_selection' };
  api.emit({ ...tool, status: 'running' });
  api.emit({ ...tool, status: 'completed' });
  assert.equal(get('messages').lastElementChild.textContent, '已完成 · 读取用户选中项');
  assert.equal(get('messages').children.length, 4);
});

test('queued approvals require separate clicks and are cleared on interruption', async () => {
  const { get, api, calls } = panel();
  api.emit({ type: 'state', provider: 'codex', state: 'running' });
  for (const id of ['A', 'B']) api.emit({ type: 'approval', title: 'approve', detail: id, id });
  await get('allow').onclick({ detail: 1 });
  api.emit({ type: 'approvalEnd', id: 'A' });
  await get('allow').onclick({ detail: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'A');
  assert.equal(get('detail').textContent, 'B');
  api.emit({ type: 'state', provider: 'codex', state: 'ready' });
  assert.equal(get('approval').hidden, true);
});
