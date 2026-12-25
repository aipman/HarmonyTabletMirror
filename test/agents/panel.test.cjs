'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');
const { translator } = require('../../desktop/shared/i18n.js');

const source = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');
const script = ['agent-input.js', 'agent-trace.js', 'agent-panel.js'].map(source).join('\n');

function panel({ opencode = false, locale = 'zh-CN' } = {}) {
  const nodes = new Map();
  function node() {
    return {
      hidden: false, disabled: false, checked: true, value: '', textContent: '', dataset: {}, children: [],
      setAttribute(name, value) { this[name] = value; },
      toggleAttribute(name, state) { if (state) this[name] = ''; else delete this[name]; },
      get childNodes() { return this.children; },
      contains(item) { return item === this || this.children.includes(item); },
      querySelectorAll(selector) { return this.children.filter(child => '.' + child.className === selector); },
      scrollIntoView() {}, focus() {},
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); },
      addEventListener(name, listener) { this[name] = listener; },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      append(...children) { for (const child of children) child.parent = this; this.children.push(...children); },
      appendChild(child) { this.append(child); return child; },
      insertBefore(child, ref) { child.parent = this; this.children.splice(this.children.indexOf(ref), 0, child); },
      prepend(child) { child.parent = this; this.children.unshift(child); },
      get childElementCount() { return this.children.length; },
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
  const providers = [{ id: 'codex', installed: true }, { id: 'opencode', installed: opencode }];
  const api = {
    async setUserSelection(targets) { this.externalSelection = structuredClone(targets); },
    onAgentEvent(handler) { this.emit = handler; },
    async agentStatus() { return { providers, deviceOwner: null }; },
    async agentModels() { return { current: null, models: [] }; },
    async agentConnect(item) {
      calls.push(item);
      this.emit({ ...item, type: 'state', state: 'connecting' });
      providers.find(tool => tool.id === item.provider).connected = true;
      this.emit({ type: 'providers', providers });
      this.emit({ ...item, type: 'state', state: 'ready' });
    },
    async agentDisconnect(provider) {
      calls.push(provider);
      providers.find(tool => tool.id === provider).connected = false;
      this.emit({ type: 'providers', providers });
    },
    async agentSend(item) {
      calls.push(item);
      this.emit({ ...item, type: 'state', state: 'running', turnId: 'turn-' + calls.length });
    },
    async agentSteer(item) { calls.push(item); return { delivery: 'steered' }; },
    async agentSetAccess(item) { calls.push(item); return { mode: item.mode }; },
    async agentApprove(item) { calls.push(item); },
    async agentCancel(sessionId) { calls.push(sessionId); },
    async agentClose(sessionId) { calls.push(sessionId); },
  };
  const selection = { kind: 'step', sequenceId: 's', revision: 3, stepIndex: 1 };
  const cursor = {
    get rangeCount() { return this.range ? 1 : 0; },
    getRangeAt() { return this.range; },
    addRange(range) { this.range = range; },
    removeAllRanges() { this.range = null; },
  };
  const document = {
    getElementById: id => nodes.get(id), createElement: node, addEventListener() {},
    getSelection: () => cursor,
    createTextNode: data => ({ nodeType: 3, data }),
    createRange: () => ({
      collapsed: true,
      get commonAncestorContainer() { return this.startContainer; },
      setStart(container, offset) { this.startContainer = container; this.startOffset = offset; },
      setStartBefore(item) { this.setStart(item.parent, item.parent.children.indexOf(item)); },
      setStartAfter(item) { this.setStart(item.parent, item.parent.children.indexOf(item) + 1); },
      selectNodeContents(item) { this.setStart(item, item.children.length); },
      collapse() {},
      cloneRange() { return { ...this }; },
      insertNode(item) { item.parent = this.startContainer; item.parent.children.splice(this.startOffset, 0, item); },
    }),
  };
  const store = runInNewContext(source('user-selection.js') + '\nuserSelection;', {
    document, tablet: api, t: translator(locale),
  });
  store.select(selection, 'Sequence / Step 2');
  const window = { confirm: () => true };
  let nextId = 0;
  runInNewContext(script, {
    document, structuredClone,
    agentMarkdown: item => item.appendChild({ text: '', appendData(text) { this.text += text; }, finish() {} }),
    crypto: { randomUUID: () => 'session-' + (++nextId) },
    ResizeObserver: class { observe() {} },
    tablet: api, t: translator(locale), message: String, activityName: () => '读取用户选中项',
    userSelection: store, window,
  });
  const row = sessionId => get('list').children.find(item => item.dataset.id === sessionId);
  const switchTo = sessionId => row(sessionId).children[0].onclick();
  const messages = () => get('messages').lastElementChild;
  const draft = text => {
    get('input').value = text;
    get('input').input();
  };
  const send = text => {
    draft(text);
    return get('send').onclick();
  };
  const start = async () => {
    get('open').onclick();
    await tick();
    await get('codex').onclick();
    return calls[0].sessionId;
  };
  const emit = (sessionId, event, provider = 'codex') => api.emit({ sessionId, provider, ...event });
  const access = mode => {
    get('access').value = mode;
    return get('access').onchange();
  };
  return { get, api, calls, selection, store, row, switchTo, messages, draft, send, start, emit, access, window, document };
}

test('full access is confirmed per conversation and agent, with visible mode on each submitted turn', async () => {
  const { get, calls, row, switchTo, messages, send, start, emit, access } = panel({ opencode: true });
  assert.ok(get('access').disabled);
  const first = await start();
  assert.equal(get('access').value, 'default');
  await access('full');
  assert.deepEqual(structuredClone(calls.at(-1)), { sessionId: first, provider: 'codex', mode: 'full' });
  assert.equal(get('composer').dataset.access, 'full');
  assert.match(row(first).children[0].children[1].textContent, /完全访问/);
  await send('run');
  assert.equal(calls.at(-1).accessMode, 'full');
  assert.match(messages().lastElementChild.children[0].textContent, /完全访问/);
  assert.match(get('live').textContent, /完全访问/);
  assert.ok(get('access').disabled);
  await access('default');
  assert.equal(get('access').value, 'full');
  await send('steer');
  assert.equal(Object.hasOwn(calls.at(-1), 'accessMode'), false);
  assert.match(messages().lastElementChild.children[0].textContent, /完全访问/);
  emit(first, { type: 'state', state: 'ready' });
  get('new').onclick();
  assert.equal(get('access').value, 'default');
  await send('another chat');
  assert.equal(Object.hasOwn(calls.at(-1), 'accessMode'), false);
  switchTo(first);
  assert.equal(get('access').value, 'full');
  await get('opencode').onclick();
  assert.equal(get('access').value, 'default');
  await access('full');
  assert.equal(calls.at(-1).provider, 'opencode');
  emit(first, { type: 'access', mode: 'default' }, 'codex');
  assert.equal(get('access').value, 'full');
  get('provider').value = 'codex';
  get('provider').onchange();
  assert.equal(get('access').value, 'default');
  await access('full');
  await access('default');
  await send('normal');
  assert.equal(Object.hasOwn(calls.at(-1), 'accessMode'), false);
  assert.doesNotMatch(messages().lastElementChild.children[0].textContent, /完全访问/);
});

test('pending, dismissed or failed native confirmation cannot grant access or forward a draft', async () => {
  const { get, api, calls, draft, start, access } = panel();
  await start();
  draft('keep my draft');
  const gate = Promise.withResolvers();
  api.agentSetAccess = () => gate.promise;
  const pending = access('full');
  assert.equal(get('access').value, 'default');
  assert.ok(get('access').disabled && get('provider').disabled && get('send').disabled);
  assert.equal(get('cancel').hidden, true);
  await get('send').onclick();
  gate.resolve({ mode: 'default' });
  await pending;
  assert.equal(get('access').value, 'default');
  assert.equal(get('send').disabled, false);
  api.agentSetAccess = async () => { throw new Error('failed'); };
  await access('full');
  assert.equal(get('access').value, 'default');
  assert.match(get('error').textContent, /failed/);
  assert.equal(get('input').value, 'keep my draft');
  assert.equal(calls.length, 1);
});

test('a delayed confirmation stays with its original conversation and expires on disconnect', async () => {
  const { get, api, switchTo, start, access } = panel();
  const first = await start();
  const confirm = Promise.withResolvers();
  api.agentSetAccess = () => confirm.promise;
  const pending = access('full');
  get('new').onclick();
  confirm.resolve({ mode: 'full' });
  await pending;
  assert.equal(get('access').value, 'default');
  switchTo(first);
  assert.equal(get('access').value, 'full');
  await get('codex-disconnect').onclick();
  assert.equal(get('access').value, 'default');
  await get('codex').onclick();
  const late = Promise.withResolvers();
  api.agentSetAccess = () => late.promise;
  const expired = access('full');
  await get('codex-disconnect').onclick();
  await get('codex').onclick();
  late.resolve({ mode: 'full' });
  await expired;
  assert.equal(get('access').value, 'default');
});

test('queue entries keep the approved mode and cannot run after it is revoked', async () => {
  const { get, calls, draft, send, start, emit, access } = panel();
  const id = await start();
  await access('full');
  await send('first');
  for (const text of ['second', 'third']) {
    draft(text);
    get('enqueue').onclick();
  }
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  assert.equal(calls.at(-1).text, 'second');
  assert.equal(calls.at(-1).accessMode, 'full');
  emit(id, { type: 'access', mode: 'default' });
  emit(id, { type: 'state', state: 'ready' });
  assert.equal(calls.at(-1).text, 'second');
  assert.ok(get('access').disabled);
  assert.match(get('queue').children[0].children[0].textContent, /授权模式/);
  assert.ok(get('queue').children[0].children[1].disabled);
  get('queue').children[0].lastElementChild.onclick();
  assert.equal(get('access').disabled, false);
});

test('chat references remove individual items without changing an already sent list', async () => {
  const { get, api, calls, selection, store, messages, start, send, emit } = panel();
  const id = await start();
  const view = { kind: 'view', viewId: 'v' };
  const box = { kind: 'region', number: 7, region: { x: 0.2, y: 0.1, width: 0.3, height: 0.4 },
    frameWidth: 1080, frameHeight: 1920 };
  store.toggle(view, '首页');
  store.toggle(box, '标记框 #7');
  const list = get('reference-items');
  assert.deepEqual(list.children.map(item => item.children[0].textContent), ['Sequence / Step 2', '首页', '标记框 #7']);
  assert.equal(get('reference-label').textContent, '引用 3 项');
  await send('检查这些位置');
  assert.match(messages().lastElementChild.children[0].textContent, /首页 · 标记框 #7/);
  list.children[1].children[1].onclick();
  assert.deepEqual(api.externalSelection, [selection, box]);
  assert.deepEqual(structuredClone(calls.at(-1).selection), [selection, view, box]);
  assert.equal(store.has(view), false);
  list.children[0].children[1].onclick();
  assert.deepEqual(api.externalSelection, box);
  store.toggle(box, '标记框 #7');
  assert.equal(get('reference').hidden, true);
  assert.equal(api.externalSelection, null);
  emit(id, { type: 'state', state: 'ready' });
  await send('重新检查');
  assert.equal(calls.at(-1).selection, null);
});

test('inline labels follow their reference through edits, independent of their position in the sentence', async () => {
  const { get, calls, start, store, selection, document } = panel();
  await start();
  const input = get('input');
  input.append(document.createTextNode('我认为'), document.createTextNode('更适合作为图像识别的目标'));
  const cursor = document.createRange();
  cursor.setStart(input, 1);
  document.getSelection().addRange(cursor);
  const box = { kind: 'region', number: 1, region: { x: 0.2, y: 0.4, width: 0.1, height: 0.2 },
    frameWidth: 1080, frameHeight: 1920 };
  store.select(box, '标记框 #1');
  assert.equal(input.value, '我认为【标记框 #1】更适合作为图像识别的目标');
  const first = get('reference-items').children[0].children[0];
  assert.equal(first.draggable, true);
  first.onclick();
  const reordered = { ...selection, stepIndex: 2 };
  store.map(target => target === selection ? { target: reordered, name: '第 3 步' } : undefined);
  await get('send').onclick();
  assert.equal(calls.at(-1).text, '我认为【标记框 #1】【第 3 步】更适合作为图像识别的目标');
  assert.deepEqual(structuredClone(calls.at(-1).selectionLabels), ['第 3 步', '标记框 #1']);
  assert.deepEqual(structuredClone(calls.at(-1).selection), [reordered, box]);
  assert.equal(input.value, '');
  assert.equal(get('reference-items').children.length, 2);
});

test('deletion arms the adjacent chip, arrows cancel, and held or composing keys never remove it', async () => {
  const { get, start, store, document, selection } = panel();
  await start();
  const input = get('input');
  const press = (key, options) => input.keydown({ key, preventDefault() {}, ...options });
  get('reference-items').children[0].children[0].onclick();
  const token = input.children[0];
  press('Backspace', { isComposing: true });
  assert.equal(token.dataset.selected, undefined);
  press('Backspace');
  assert.equal(token.dataset.selected, 'true');
  press('Backspace', { repeat: true });
  assert.equal(store.has(selection), true);
  press('ArrowLeft');
  assert.equal(document.getSelection().range.startOffset, 0);
  assert.equal(token.dataset.selected, undefined);
  press('Delete');
  assert.equal(token.dataset.selected, 'true');
  press('ArrowRight');
  assert.equal(document.getSelection().range.startOffset, 1);
  press('Backspace');
  press('Backspace');
  assert.equal(store.has(selection), false);
  assert.equal(input.value, '');
  assert.equal(get('reference').hidden, true);
});

test('drag from the tray to a caret and move the same atom without duplicating its reference', async () => {
  const { get, start, store, document } = panel();
  await start();
  const input = get('input');
  input.append(document.createTextNode('甲'), document.createTextNode('乙'));
  const button = get('reference-items').children[0].children[0];
  function drag(source, offset) {
    document.caretPositionFromPoint = () => ({ offsetNode: input, offset });
    const data = new Map();
    const event = {
      target: { closest: () => null }, preventDefault() {},
      dataTransfer: {
        setData: (key, value) => data.set(key, value), getData: key => data.get(key),
        get types() { return [...data.keys()]; },
      },
    };
    source.ondragstart(event);
    input.dragover(event);
    input.drop(event);
    source.ondragend();
    assert.equal(get('reference-items').children[0].children[0], button);
    assert.equal(store.items().length, 1);
  }
  drag(button, 1);
  assert.equal(input.value, '甲【Sequence / Step 2】乙');
  drag(input.children[1], 0);
  assert.equal(input.value, '【Sequence / Step 2】甲乙');
  input.children[0].remove();
  input.input();
  assert.equal(store.items().length, 0);
  assert.equal(input.value, '甲乙');
});

test('drafts preserve inline IDs across sessions and never resurrect a revoked reference', async () => {
  const { get, start, switchTo, store, draft, selection } = panel();
  const first = await start();
  draft('检查');
  get('reference-items').children[0].children[0].onclick();
  get('new').onclick();
  const second = get('list').children[0].dataset.id;
  assert.equal(get('input').value, '');
  switchTo(first);
  assert.equal(get('input').value, '检查【Sequence / Step 2】');
  switchTo(second);
  store.remove(selection);
  store.select(selection, '已重新选中的步骤');
  switchTo(first);
  assert.equal(get('input').value, '检查');
});

test('excluding attachments sends only literal text, even when pasted labels look the same', async () => {
  const { get, calls, start, draft } = panel();
  await start();
  draft('【Sequence / Step 2】');
  get('reference-items').children[0].children[0].onclick();
  get('include').checked = false;
  get('include').onchange();
  await get('send').onclick();
  assert.equal(calls.at(-1).text, '【Sequence / Step 2】');
  assert.equal(calls.at(-1).selection, null);
  assert.equal(calls.at(-1).selectionLabels, undefined);
});

test('the message limit includes reference labels and does not silently truncate the prompt', async () => {
  const { get, start, draft } = panel();
  await start();
  draft('a'.repeat(16000));
  assert.equal(get('send').disabled, false);
  get('reference-items').children[0].children[0].onclick();
  assert.equal(get('send').disabled, true);
  assert.equal(get('limit').hidden, false);
  get('reference-items').children[0].children[1].onclick();
  assert.equal(get('send').disabled, false);
  assert.equal(get('limit').hidden, true);
});

test('setup enables installed agents only, preserves IME input and lets the user omit a selection', async () => {
  const { get, calls, selection, messages, emit, send } = panel();
  get('open').onclick();
  await tick();
  assert.equal(get('codex').disabled, false);
  assert.equal(get('opencode').disabled, true);
  await get('codex').onclick();
  const { sessionId } = calls[0];
  assert.equal(calls[0].provider, 'codex');
  assert.deepEqual(get('provider').children.map(option => option.value), ['codex']);
  const input = get('input');
  input.value = '问题';
  input.keydown({ key: 'Enter', isComposing: true });
  input.keydown({ key: 'Enter', keyCode: 229 });
  input.keydown({ key: 'Enter', shiftKey: true });
  assert.equal(calls.length, 1);
  input.keydown({ key: 'Enter', preventDefault() {} });
  await tick();
  assert.equal(calls[1].selection, selection);
  assert.equal(calls[1].sessionId, sessionId);
  await send('补充说明');
  assert.equal(calls[2].turnId, 'turn-2');
  assert.equal(calls[2].sessionId, sessionId);
  emit(sessionId, { type: 'state', state: 'ready' });
  get('include').checked = false;
  await send('第二条');
  assert.equal(calls[3].selection, null);
  emit(sessionId, { type: 'text', text: '<img ' });
  emit(sessionId, { type: 'text', text: 'src="untrusted">' });
  assert.equal(messages().lastElementChild.lastElementChild.text, '<img src="untrusted">');
  const tool = { type: 'tool', text: 'vibe_testing.get_user_selection' };
  emit(sessionId, { ...tool, status: 'running' });
  emit(sessionId, { ...tool, status: 'completed' });
  const trace = messages().lastElementChild;
  assert.equal(trace.className, 'agent-trace');
  assert.equal(trace.children[1].children.length, 2);
  const step = trace.children[1].lastElementChild;
  assert.equal(step.dataset.status, 'completed');
  assert.equal(step.children[0].children[0].textContent, '读取用户选中项');
  assert.equal(messages().children.length, 4);
});

test('queued approvals require separate clicks and are cleared on interruption', async () => {
  const { get, calls, start, send, emit } = panel();
  const sessionId = await start();
  await send('run');
  for (const id of ['A', 'B']) emit(sessionId, { type: 'approval', title: 'approve', detail: id, id });
  await get('allow').onclick({ detail: 1 });
  emit(sessionId, { type: 'approvalEnd', id: 'A' });
  await get('allow').onclick({ detail: 2 });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].id, 'A');
  assert.equal(calls[2].sessionId, sessionId);
  assert.equal(get('detail').textContent, 'B');
  emit(sessionId, { type: 'state', state: 'ready' });
  assert.equal(get('approval').hidden, true);
});

test('two chats on the same agent stream independently and retain drafts, reference choices and approvals', async () => {
  const { get, api, calls, start, send, draft, row, switchTo, emit, messages } = panel();
  const first = await start();
  await send('first\nmore');
  emit(first, { type: 'text', text: 'one' });
  draft('draft 1');
  get('include').checked = false;
  get('include').onchange();
  api.emit({ type: 'device', owner: first });
  assert.equal(get('new').disabled, false);
  get('new').onclick();
  assert.equal(get('input').value, '');
  assert.equal(get('include').checked, true);
  assert.equal(messages().children.length, 0);
  assert.equal(get('device').hidden, false);
  assert.match(get('device').textContent, /first/);
  draft('second');
  assert.equal(get('send').disabled, false);
  await get('send').onclick();
  const second = calls.at(-1).sessionId;
  assert.notEqual(second, first);
  emit(second, { type: 'text', text: 'two' });
  emit(first, { type: 'text', text: ' continued' });
  assert.equal(messages().lastElementChild.lastElementChild.text, 'two');
  get('sessions').onclick();
  assert.equal(get('list').hidden, false);
  assert.equal(row(first).children[0].children[0].textContent, 'first');
  assert.match(row(first).children[0].children[1].textContent, /未读.*占用设备/);
  for (const sessionId of [first, second]) {
    emit(sessionId, { type: 'approval', id: 'same', title: 'approve', detail: sessionId });
  }
  assert.equal(get('detail').textContent, second);
  draft('draft 2');
  assert.match(get('alert').textContent, /等待批准.*first/);
  get('alert').onclick();
  assert.equal(get('list').hidden, true);
  assert.equal(get('detail').textContent, first);
  assert.equal(get('include').checked, false);
  assert.equal(get('input').value, 'draft 1');
  assert.equal(messages().lastElementChild.lastElementChild.text, 'one continued');
  await get('deny').onclick({ detail: 1 });
  assert.equal(calls.at(-1).sessionId, first);
  assert.equal(calls.at(-1).allow, false);
  switchTo(second);
  assert.equal(get('detail').textContent, second);
  assert.equal(get('allow').disabled, false);
  assert.equal(get('input').value, 'draft 2');
  await get('cancel').onclick();
  assert.equal(calls.at(-1), second);
  assert.equal(get('state').dataset.state, 'stopping');
  switchTo(first);
  assert.equal(get('state').dataset.state, 'running');
});

test('provider switching keeps text, warns of shared context and does not silently route a disconnected chat', async () => {
  const { get, calls, start, send, emit, messages, draft } = panel({ opencode: true, locale: 'en' });
  const sessionId = await start();
  await send('question');
  emit(sessionId, { type: 'text', text: 'answer' });
  emit(sessionId, { type: 'state', state: 'ready' });
  get('settings').onclick();
  await get('opencode').onclick();
  assert.equal(calls.at(-1).sessionId, sessionId);
  assert.deepEqual(get('provider').children.map(option => option.value), ['codex', 'opencode']);
  assert.equal(get('provider').value, 'opencode');
  assert.equal(get('context').hidden, false);
  assert.equal(messages().children.length, 2);
  const picker = get('provider');
  picker.value = 'codex';
  picker.onchange();
  assert.equal(get('context').hidden, true);
  picker.value = 'opencode';
  picker.onchange();
  assert.equal(get('context').hidden, false);
  await send('follow up');
  assert.equal(calls.at(-1).provider, 'opencode');
  assert.equal(calls.at(-1).sessionId, sessionId);
  assert.equal(calls.at(-1).text, 'follow up');
  assert.equal(picker.disabled, true);
  assert.equal(messages().lastElementChild.children[0].textContent, 'To OpenCode · Sequence / Step 2');
  emit(sessionId, { type: 'state', state: 'ready' }, 'opencode');
  get('settings').onclick();
  await get('opencode-disconnect').onclick();
  get('return').onclick();
  assert.equal(calls.at(-1), 'opencode');
  assert.equal(messages().children.length, 3);
  draft('next');
  assert.equal(picker.value, '');
  assert.equal(get('send').disabled, true);
  picker.value = 'codex';
  picker.onchange();
  assert.equal(get('send').disabled, false);
  assert.equal(get('context').hidden, false);
  get('new').onclick();
  assert.equal(get('context').hidden, true);
});

test('connecting another agent mid-turn opens a new chat and exposes background failures', async () => {
  const { get, start, send, calls, emit, messages } = panel({ opencode: true });
  const first = await start();
  await send('first');
  get('settings').onclick();
  await get('opencode').onclick();
  const second = calls.at(-1).sessionId;
  assert.notEqual(first, second);
  assert.equal(get('provider').value, 'opencode');
  await send('second');
  emit(first, { type: 'error', text: 'failed' });
  emit(first, { type: 'state', state: 'ready' });
  assert.match(get('alert').textContent, /出错.*first/);
  assert.equal(get('error').hidden, true);
  get('back').onclick();
  assert.equal(get('splitter').hidden, true);
  assert.equal(get('badge').textContent, '出错');
  get('open').onclick();
  assert.equal(get('splitter').hidden, false);
  get('alert').onclick();
  assert.equal(get('error').textContent, 'failed');
  assert.equal(messages().lastElementChild.textContent, 'first');
});

test('a late dispatch failure restores only its source draft and closing requires confirmation', async () => {
  const { get, api, window, calls, start, send, draft, row, switchTo, emit, messages } = panel();
  const first = await start();
  let fail;
  api.agentSend = () => new Promise((resolve, reject) => { fail = reject; });
  const pending = send(' retry me ');
  get('new').onclick();
  draft('leave alone');
  fail('dispatch failed');
  await pending;
  assert.equal(get('input').value, 'leave alone');
  assert.equal(get('error').hidden, true);
  switchTo(first);
  assert.equal(get('input').value, ' retry me ');
  assert.equal(messages().children.length, 0);
  assert.equal(get('error').textContent, 'dispatch failed');
  window.confirm = () => false;
  await row(first).children[1].onclick();
  assert.equal(get('list').children.length, 2);
  window.confirm = () => true;
  await row(first).children[1].onclick();
  assert.equal(calls.at(-1), first);
  assert.equal(get('list').children.length, 1);
  assert.equal(get('input').value, 'leave alone');
  emit(first, { type: 'error', text: 'late' });
  assert.equal(get('alert').hidden, true);
  assert.equal(get('error').hidden, true);
});

test('stopping a pending connection allows retry and disconnect errors do not remove the provider', async () => {
  const { get, api, start, calls, emit } = panel();
  let fail;
  const connect = api.agentConnect;
  api.agentConnect = item => {
    calls.push(item);
    return new Promise((resolve, reject) => { fail = reject; });
  };
  const connecting = start();
  await tick();
  const { sessionId } = calls[0];
  assert.equal(get('cancel').disabled, false);
  await get('cancel').onclick();
  assert.equal(calls.at(-1), sessionId);
  emit(sessionId, { type: 'state', state: 'ready' });
  fail('aborted');
  await connecting;
  assert.equal(get('error').hidden, true);
  assert.equal(get('codex').disabled, false);
  api.agentConnect = connect;
  await get('codex').onclick();
  get('settings').onclick();
  api.agentDisconnect = async () => { throw 'in use'; };
  await get('codex-disconnect').onclick();
  assert.equal(get('error').textContent, 'in use');
  assert.equal(get('codex-disconnect').disabled, false);
  get('return').onclick();
  assert.equal(get('provider').value, 'codex');
});

test('context notice persists after a failed handoff and reappears when an agent reconnects', async () => {
  const { get, start, send, emit } = panel({ opencode: true });
  const first = await start();
  await send('hello');
  emit(first, { type: 'state', state: 'ready' });
  get('settings').onclick();
  await get('opencode').onclick();
  await send('try');
  emit(first, { type: 'error', text: 'failed' }, 'opencode');
  emit(first, { type: 'state', state: 'ready' }, 'opencode');
  assert.equal(get('context').hidden, false);
  get('provider').value = 'codex';
  get('provider').onchange();
  assert.equal(get('context').hidden, true);
  get('settings').onclick();
  await get('codex-disconnect').onclick();
  await get('codex').onclick();
  assert.equal(get('context').hidden, false);
});

test('a failed background tool takes priority over an unread reply', async () => {
  const { get, start, send, emit } = panel();
  const first = await start();
  await send('first');
  get('new').onclick();
  emit(first, { type: 'text', text: 'starting' });
  assert.match(get('alert').textContent, /未读/);
  emit(first, { type: 'tool', status: 'failed', text: 'vibe_testing.get_user_selection' });
  assert.match(get('alert').textContent, /出错/);
});

test('each conversation remembers its model per agent and only sends explicit choices', async () => {
  const { get, api, calls, emit, send, start, switchTo } = panel({ opencode: true });
  api.agentModels = async ({ provider }) => ({
    current: provider + '/base',
    models: ['base', 'fast'].map(id => ({ id: provider + '/' + id, name: 'Model' })),
  });
  const first = await start();
  const model = get('model');
  assert.equal(model.value, 'codex/base');
  assert.match(model.children[1].textContent, /codex\/fast/);
  model.value = 'codex/fast';
  model.onchange();
  await get('opencode').onclick();
  assert.equal(model.value, 'opencode/base');
  get('provider').value = 'codex';
  get('provider').onchange();
  assert.equal(model.value, 'codex/fast');
  await send('one');
  assert.equal(calls.at(-1).modelId, 'codex/fast');
  assert.ok(model.disabled);
  get('new').onclick();
  await tick();
  assert.equal(model.value, 'codex/base');
  await send('two');
  assert.ok(!Object.hasOwn(calls.at(-1), 'modelId'));
  emit(first, { type: 'state', state: 'ready' });
  await tick();
  switchTo(first);
  assert.equal(model.value, 'codex/fast');
  assert.equal(model.disabled, false);
});

test('failed discovery allows the default, supports retry and blocks a vanished choice', async () => {
  const { get, api, calls, start, emit, send, draft } = panel();
  api.agentModels = async () => { throw new Error('not supported'); };
  const id = await start();
  assert.equal(get('model-retry').hidden, false);
  await send('default');
  assert.ok(!Object.hasOwn(calls.at(-1), 'modelId'));
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  api.agentModels = async () => ({ current: null, models: [{ id: 'fast', name: 'Fast' }] });
  await get('model-retry').onclick();
  assert.equal(get('model-retry').hidden, true);
  get('model').value = 'fast';
  get('model').onchange();
  await send('use fast');
  api.agentModels = async () => ({ current: null, models: [] });
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  draft('third');
  assert.ok(get('send').disabled);
  get('model').value = '';
  get('model').onchange();
  assert.equal(get('send').disabled, false);
});

test('a late model list cannot overwrite another agent or survive disconnect', async () => {
  const { get, api, start } = panel({ opencode: true });
  const delayed = Promise.withResolvers();
  api.agentModels = () => delayed.promise;
  await start();
  api.agentModels = async () => ({ current: 'op', models: [{ id: 'op', name: 'Open' }] });
  await get('opencode').onclick();
  await get('codex-disconnect').onclick();
  delayed.resolve({ current: 'old', models: [{ id: 'old', name: 'old' }] });
  await tick();
  assert.equal(get('model').value, 'op');
  await get('codex').onclick();
  assert.ok(!get('model').children.some(item => item.value === 'old'));
});

test('reasoning belongs to a single conversation, agent and model and never changes the user prompt', async () => {
  const { get, api, calls, emit, start, send, switchTo, messages } = panel({ opencode: true });
  const efforts = ['low', 'high'].map(id => ({ id, name: id }));
  api.agentModels = async () => ({
    current: 'full', initialEffort: 'low',
    models: [
      { id: 'full', name: 'Full', efforts, defaultEffort: 'high' },
      { id: 'small', name: 'Small', efforts: [efforts[0]], defaultEffort: 'low' },
      { id: 'plain', name: 'Plain' },
    ],
  });
  const first = await start();
  const field = get('effort');
  assert.equal(field.value, '');
  assert.equal(field.children[0].textContent, '默认 · 低');
  field.value = 'high';
  field.onchange();
  await send('original');
  assert.equal(calls.at(-1).modelId, 'full');
  assert.equal(calls.at(-1).effort, 'high');
  assert.equal(calls.at(-1).text, 'original');
  assert.match(messages().lastElementChild.children[0].textContent, /推理强度 · 高/);
  assert.ok(field.disabled);
  emit(first, { type: 'state', state: 'ready' });
  await tick();
  get('model').value = 'small';
  get('model').onchange();
  assert.deepEqual(field.children.map(item => item.value), ['', 'low']);
  get('model').value = 'plain';
  get('model').onchange();
  assert.equal(field.disabled, true);
  get('model').value = 'full';
  get('model').onchange();
  assert.equal(field.value, 'high');
  await get('opencode').onclick();
  assert.equal(field.value, '');
  get('provider').value = 'codex';
  get('provider').onchange();
  assert.equal(field.value, 'high');
  get('new').onclick();
  await tick();
  assert.equal(field.value, '');
  switchTo(first);
  assert.equal(field.value, 'high');
  field.value = '';
  field.onchange();
  await send('reset');
  assert.ok(!Object.hasOwn(calls.at(-1), 'effort'));
});

test('OpenCode waits for model-specific reasoning choices and blocks unconfirmed requests', async () => {
  const { get, api, calls, start, draft } = panel({ opencode: true, locale: 'en' });
  await start();
  const waiting = Promise.withResolvers();
  const makeList = (current, currentEffort) => ({
    dynamicEfforts: true, current, currentEffort,
    models: [{ id: 'fast', name: 'Fast' }, { id: 'pro', name: 'Pro', ...(current === 'pro' && {
      efforts: [{ id: 'deep', name: 'Deep mode' }, { id: 'default', name: 'Default' }],
    }) }],
  });
  api.agentModels = ({ modelId }) => modelId ? waiting.promise : Promise.resolve(makeList('fast'));
  await get('opencode').onclick();
  const model = get('model');
  const field = get('effort');
  assert.equal(field.disabled, true);
  draft('before first message');
  model.value = 'pro';
  const pending = model.onchange();
  assert.ok(field.disabled && get('send').disabled && get('access').disabled);
  waiting.resolve(makeList('fast'));
  await pending;
  assert.ok(get('send').disabled);
  assert.equal(get('model-retry').hidden, false);
  api.agentModels = async ({ modelId }) => makeList(modelId, 'default');
  await get('model-retry').onclick();
  assert.equal(field.value, 'default');
  assert.equal(field.children[0].textContent, 'Deep mode');
  field.value = 'deep';
  field.onchange();
  model.value = 'fast';
  await model.onchange();
  assert.equal(field.disabled, true);
  model.value = 'pro';
  await model.onchange();
  assert.equal(field.value, 'deep');
  await get('send').onclick();
  assert.equal(calls.at(-1).effort, 'deep');
  assert.equal(calls.at(-1).modelId, 'pro');
  assert.equal(calls.at(-1).text, 'before first message');
});

test('a removed reasoning level requires re-selection before sending again', async () => {
  const { get, api, emit, start, send, draft } = panel();
  api.agentModels = async () => ({ current: 'm', models: [{ id: 'm', name: 'M', efforts: [{ id: 'high', name: 'High' }] }] });
  const id = await start();
  const effort = get('effort');
  effort.value = 'high';
  effort.onchange();
  await send('one');
  api.agentModels = async () => ({ current: 'm', models: [{ id: 'm', name: 'M' }] });
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  draft('another');
  assert.equal(get('send').disabled, true);
  assert.equal(effort.disabled, false);
  assert.equal(effort.children[0].disabled, true);
  effort.value = '';
  effort.onchange();
  assert.equal(get('send').disabled, false);
});

test('active turn accepts Enter guidance, tracks public activity and keeps the final Markdown reply separate', async () => {
  const { get, calls, messages, selection, draft, start, send, emit } = panel();
  const id = await start();
  await send('check page');
  assert.equal(get('send').textContent, '引导');
  assert.equal(get('live').textContent, '正在思考…');
  emit(id, { type: 'phase', phase: 'thinking' });
  assert.equal(messages().children.length, 1);
  emit(id, { type: 'summary', id: 's', text: '检查' });
  emit(id, { type: 'summary', id: 's', text: '页面' });
  const trace = messages().lastElementChild;
  assert.equal(trace.className, 'agent-trace');
  assert.equal(!!trace.open, false);
  const tool = { type: 'tool', id: 't', text: 'vibe_testing.get_user_selection' };
  emit(id, { ...tool, status: 'running' });
  assert.match(get('live').textContent, /调用工具.*读取用户选中项/);
  emit(id, { type: 'approval', id: 'A', title: 'approve', detail: 'x' });
  assert.equal(get('live').textContent, '等待批准');
  emit(id, { type: 'approvalEnd', id: 'A' });
  assert.match(get('live').textContent, /调用工具/);
  draft('limit scope');
  get('input').keydown({ key: 'Enter', preventDefault() {} });
  await tick();
  assert.deepEqual(structuredClone(calls.at(-1)), {
    sessionId: id, provider: 'codex', turnId: 'turn-2', text: 'limit scope',
    selection, selectionLabels: ['Sequence / Step 2'],
  });
  assert.equal(get('input').value, '');
  assert.match(messages().lastElementChild.children[0].textContent, /已引导/);
  emit(id, { ...tool, status: 'completed' });
  assert.match(get('live').textContent, /查看结果.*读取用户选中项/);
  assert.equal(trace.children[1].children.length, 2);
  emit(id, { type: 'text', text: '**ok**' });
  assert.equal(get('live').textContent, '正在回复…');
  emit(id, { type: 'state', state: 'ready' });
  assert.equal(get('live').hidden, true);
  assert.equal(get('send').textContent, '发送');
  assert.equal(messages().lastElementChild.lastElementChild.text, '**ok**');
});

test('Tab queues a snapshot per chat and drains in order without replacing a different chat draft', async () => {
  const { api, get, calls, selection, store, draft, start, send, switchTo, emit } = panel();
  api.agentModels = async () => ({ models: [{ id: 'm', name: 'Model', efforts: [{ id: 'high' }] }] });
  const id = await start();
  get('model').value = 'm';
  get('model').onchange();
  get('effort').value = 'high';
  get('effort').onchange();
  await send('one');
  const input = get('input');
  let prevented = 0;
  const tab = { key: 'Tab', preventDefault() { prevented++; } };
  input.keydown(tab);
  draft('two');
  input.keydown({ ...tab, shiftKey: true });
  input.keydown({ ...tab, isComposing: true });
  assert.equal(prevented, 0);
  input.keydown(tab);
  assert.equal(prevented, 1);
  assert.equal(input.value, '');
  store.remove(selection);
  draft('remove me');
  get('enqueue').onclick();
  draft('three');
  get('enqueue').onclick();
  assert.equal(get('queue').children.length, 3);
  get('queue').children[1].lastElementChild.onclick();
  get('new').onclick();
  draft('other draft');
  assert.equal(get('queue').hidden, true);
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(structuredClone(calls[2]), {
    sessionId: id, provider: 'codex', text: 'two', modelId: 'm', effort: 'high',
    selection, selectionLabels: ['Sequence / Step 2'],
  });
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  assert.equal(calls[3].text, 'three');
  assert.equal(calls[3].selection, null);
  assert.equal(input.value, 'other draft');
  switchTo(id);
  assert.equal(get('queue').hidden, true);
  assert.equal(input.value, '');
});

test('Escape and a failed turn both pause the queue until explicitly resumed', async () => {
  const { get, calls, draft, start, send, emit } = panel();
  const id = await start();
  await send('one');
  for (const text of ['two', 'three']) {
    draft(text);
    get('enqueue').onclick();
  }
  get('input').keydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(calls.at(-1), id);
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  assert.equal(calls.length, 3);
  get('queue').children[0].children[1].onclick();
  await tick();
  assert.equal(calls.at(-1).text, 'two');
  emit(id, { type: 'error', text: 'lost connection' });
  emit(id, { type: 'state', state: 'ready' });
  await tick();
  assert.equal(calls.length, 4);
  assert.match(get('queue').children[0].children[0].textContent, /three/);
  get('queue').children[0].lastElementChild.onclick();
  assert.equal(get('queue').hidden, true);
});

test('unconfirmed steering cannot overwrite a new draft or silently start a fresh turn', async () => {
  const { api, get, messages, calls, draft, start, send, emit } = panel();
  const id = await start();
  await send('first');
  api.agentSteer = async () => { throw new Error('rejected'); };
  await send('recover');
  assert.equal(get('input').value, 'recover');
  const late = Promise.withResolvers();
  api.agentSteer = () => late.promise;
  const pending = send('late');
  emit(id, { type: 'state', state: 'ready' });
  draft('new draft');
  late.reject(new Error('expired'));
  await pending;
  assert.equal(get('input').value, 'new draft');
  assert.equal(calls.length, 2);
  assert.match(messages().lastElementChild.children[0].textContent, /引导未送达/);
  assert.match(get('error').textContent, /expired/);
});
