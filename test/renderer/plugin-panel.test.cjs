'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const hmtI18n = require('../../desktop/shared/i18n.js');
const { translator } = hmtI18n;

const html = readFileSync(require.resolve('../../desktop/renderer/index.html'), 'utf8');
const script = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');

function node(tagName) {
  return {
    tagName, dataset: {}, children: [], textContent: '',
    setAttribute(key, value) { this[key] = value; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    showModal() { this.open = true; },
    addEventListener(type, handler) { this[type] = handler; },
    get text() { return [this.textContent, ...this.children.map(item => item.text)].join(' '); },
    get buttons() { return this.tagName === 'button' ? [this] : this.children.flatMap(item => item.buttons); },
  };
}

function panel(plugins = [], locale = 'en') {
  assert.ok(html.includes('src="plugin-panel.js"'), 'the main window must load plugin-panel.js');
  const elements = Object.fromEntries([...html.matchAll(/<(\w+)[^>]* id="plugin-([\w-]+)"/g)]
    .map(([, tag, id]) => ['plugin-' + id, node(tag)]));
  const document = { getElementById: id => elements[id], createElement: node };
  const calls = [];
  const tablet = { async viewCall(method, args) {
    calls.push([method, { ...args }]);
    return { plugins, restartRequired: plugins.some(plugin => plugin.active !== plugin.enabled) };
  } };
  const window = { confirm: () => false };
  const t = translator(locale);
  runInNewContext(script('plugin-panel.js'), {
    document, tablet, window, t,
    message: e => hmtI18n.localizeDiagnostic(locale, e.message || String(e)),
    viewFeatureLabel: kind => t(hmtI18n.viewFeatureLabels[kind]),
  });
  return { tablet, window, calls, ...Object.fromEntries(Object.entries(elements).map(([id, el]) => [id.slice(7), el])) };
}

const builtin = { id: 'color.connected-rgb', kind: 'feature', source: 'builtin', name: 'color', version: '1', enabled: true, active: true };
const device = { ...builtin, id: 'harmony.usb', kind: 'device', source: 'bundled', name: 'USB' };
const local = { ...builtin, id: 'app.context', name: '<b>App</b>', source: 'installed', kind: 'context', active: false };

test('opens the plugin manager and distinguishes built-in, bundled and installed plugins', async () => {
  const ui = panel([builtin, device, local, { ...local, id: 'view.nav', kind: 'view', error: 'invalid plugin' }]);
  await ui.open.click();
  assert.ok(ui.panel.open);
  assert.deepEqual(ui.calls, [['listPlugins', {}]]);
  for (const label of ['Device', 'Feature', 'Context', 'View', 'Built-in', 'Bundled', 'Installed',
    'Active', 'Enable on restart', '<b>App</b>', 'app.context', 'invalid plugin']) assert.ok(ui.list.text.includes(label), label);
  assert.equal(ui.restart.hidden, false);
  assert.equal(ui.list.buttons.filter(button => button.textContent === 'Uninstall').length, 2);
  assert.equal(ui.list.buttons.length, 5);
});

test('uses the returned device selection and keeps current activation distinct until restart', async () => {
  const second = { ...device, name: 'LAN', id: 'other', active: false, enabled: false };
  const ui = panel([device, second], 'zh-CN');
  await ui.open.click();
  assert.equal(ui.restart.hidden, true);
  const enable = ui.list.buttons.find(button => button.textContent === '启用');
  ui.tablet.viewCall = async (method, args) => {
    ui.calls.push([method, { ...args }]);
    return { plugins: [{ ...device, enabled: false }, { ...second, enabled: true }], restartRequired: true };
  };
  await enable.click();
  assert.deepEqual(ui.calls.at(-1), ['setPluginEnabled', { id: 'other', enabled: true }]);
  assert.match(ui.list.text, /重启后停用/);
  assert.match(ui.list.text, /重启后启用/);
  assert.equal(ui.restart.hidden, false);
});

test('identifies dependencies, translates built-ins and allows removing broken local packages', async () => {
  const ui = panel([builtin, { ...local, device: device.id, requires: ['app.tree'] }, {
    name: 'broken', id: 'broken', kind: 'unknown', source: 'installed', error: '无法读取插件清单或入口',
  }]);
  await ui.open.click();
  assert.match(ui.list.text, /Color/);
  assert.match(ui.list.text, /Requires harmony.usb, app.tree/);
  assert.match(ui.list.text, /Could not read the plugin manifest or entry file/);
  assert.equal(ui.list.buttons.length, 3);
  ui.window.confirm = () => true;
  await ui.list.buttons.at(-1).click();
  assert.deepEqual(ui.calls.at(-1), ['removePlugin', { id: 'broken' }]);
});

test('installs a local directory only after selection and confirmation of host permissions', async () => {
  const ui = panel();
  await ui.open.click();
  ui.tablet.choosePlugin = async () => null;
  await ui.install.click();
  ui.tablet.choosePlugin = async () => '/example/plugin';
  let prompt;
  ui.window.confirm = text => { prompt = text; return false; };
  await ui.install.click();
  assert.match(prompt, /permissions/);
  assert.match(prompt, /\/example\/plugin/);
  assert.equal(ui.calls.length, 1);
  ui.window.confirm = () => true;
  await ui.install.click();
  assert.deepEqual(ui.calls.at(-1), ['installPlugin', { directory: '/example/plugin' }]);
});

test('requires confirmation before removal and recovers after host errors', async () => {
  const ui = panel([local]);
  await ui.open.click();
  const remove = ui.list.buttons.find(button => button.textContent === 'Uninstall');
  await remove.click();
  assert.equal(ui.calls.length, 1);
  ui.window.confirm = prompt => prompt.includes(local.name);
  await remove.click();
  assert.deepEqual(ui.calls.at(-1), ['removePlugin', { id: local.id }]);
  ui.tablet.viewCall = async () => { throw new Error('Access denied'); };
  await ui.refresh.click();
  assert.equal(ui.status.textContent, 'Access denied');
  assert.equal(ui.refresh.disabled, false);
});

test('the preload bridge exposes the folder chooser, touch recovery and raw frame payloads', async () => {
  let tablet, received;
  const contextBridge = { exposeInMainWorld: (_, bridge) => { tablet = bridge; } };
  const listeners = {};
  const ipcRenderer = { invoke: async name => name, on: (name, fn) => { listeners[name] = fn; } };
  runInNewContext(script('../electron/preload.cjs'), { require: () => ({ contextBridge, ipcRenderer }), process });
  assert.equal(typeof tablet.choosePlugin, 'function');
  assert.equal(await tablet.choosePlugin(), 'choose-plugin');
  ipcRenderer.invoke = async (...args) => {
    assert.deepEqual(args, ['retry-touch', 10, true]);
    return { ready: false };
  };
  assert.equal(await tablet.retryTouch(10, true), false);
  assert.equal(typeof tablet.rgbaFrame, 'function');
  tablet.rgbaFrame(frame => { received = frame; });
  const frame = { attempt: 10, data: new Uint8Array(4) };
  listeners['rgba-frame']({}, frame);
  assert.equal(received, frame);
});

async function renderer(viewCall) {
  const nodes = new Map();
  const draws = [];
  const events = {};
  function querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      ...node('div'), hidden: false, value: '', options: [], getAttribute() {}, classList: { toggle() {} },
      add(option) { this.options.push(option); },
      getContext: () => ({ putImageData: frame => draws.push(frame), drawImage: frame => draws.push(frame) }),
    });
    return nodes.get(selector);
  }
  const document = { documentElement: {}, title: '', querySelector, querySelectorAll: () => [] };
  const callbacks = Object.fromEntries(['mcpSession', 'geometry', 'rgbaFrame', 'ended', 'captureRequest', 'video', 'touchState']
    .map(name => [name, listener => { events[name] = listener; }]));
  const tablet = new Proxy({ viewCall, ...callbacks, locale: 'en', devices: async () => [], version: async () => '1' },
    { get: (target, key) => key in target ? target[key] : () => {} });
  const context = {
    document, tablet, hmtI18n, Event, AbortController, window: { addEventListener() {}, dispatchEvent() {} },
    getComputedStyle: () => ({ getPropertyValue: () => 0 }), setTimeout() {}, clearTimeout() {},
    ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } },
    Option: class { constructor(text) { this.text = text; } }, ResizeObserver: class { observe() {} },
  };
  runInNewContext(script('renderer.js'), context);
  await new Promise(resolve => setImmediate(resolve));
  return { querySelector, context, events, draws };
}

test('HarmonyOS-only controls follow the running device plugin and remain available on legacy hosts', async () => {
  for (const [viewCall, hidden] of [
    [undefined, false], [async () => ({}), false], [async () => { throw new Error('old host'); }, false],
    [async () => ({ activeDevice: 'harmony.usb' }), false],
    [async () => ({ activeDevice: 'other.usb' }), true], [async () => ({ activeDevice: null }), true],
  ]) {
    const { querySelector } = await renderer(viewCall);
    for (const id of ['#account', '#install-signed', '#install']) assert.equal(querySelector(id).hidden, hidden);
    if (hidden) assert.doesNotMatch(querySelector('#status').textContent, /USB/);
  }
});

test('only failed Harmony USB touch offers a retry, with explicit restart eligibility from the current connection', async () => {
  const { querySelector, context, events } = await renderer(async () => ({ activeDevice: 'harmony.usb' }));
  const button = querySelector('#retry-touch');
  const status = querySelector('#status');
  const calls = [];
  const pending = Promise.withResolvers();
  context.tablet.retryTouch = (...args) => { calls.push(args); return pending.promise; };
  const attempt = 56;
  const failure = { attempt, ready: false, message: '实时触控重连失败' };
  const stuck = { ...failure, canRestart: true, message: '实时触控服务未释放断开的连接，请恢复触控' };
  events.mcpSession({ attempt, deviceId: 'example' });
  events.geometry({ attempt, screen: { width: 1, height: 1 } });
  events.touchState(failure);
  assert.equal(button.hidden, true);
  events.rgbaFrame({ attempt, data: new Uint8Array(4) });
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, 'Retry touch');
  const first = button.click();
  assert.equal(button.disabled, true);
  await button.click();
  assert.deepEqual(calls, [[attempt, false]]);
  events.touchState({ ...failure, reconnecting: true });
  assert.equal(button.hidden, true);
  events.touchState(stuck);
  pending.resolve(true);
  await first;
  assert.equal(button.textContent, 'Restore touch');
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /Restore touch/);
  context.tablet.retryTouch = async (...args) => { calls.push(args); return false; };
  await button.click();
  assert.deepEqual(calls.at(-1), [attempt, true]);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Restore touch');
  context.tablet.retryTouch = async () => { throw Error('触控服务状态已变化，请重试'); };
  await button.click();
  assert.match(status.textContent, /touch service status has changed/i);
  const late = Promise.withResolvers();
  context.tablet.retryTouch = () => late.promise;
  const retry = button.click();
  events.touchState({ attempt, ready: true });
  late.reject(Error('late failure'));
  await retry;
  events.touchState({ ...stuck, attempt: 55 });
  assert.equal(button.hidden, true);
  assert.match(status.textContent, /USB · Live touch/);
  events.touchState(failure);
  events.ended({ attempt, message: 'done' });
  assert.equal(button.hidden, true);
});

test('other device plugins cannot trigger Harmony touch recovery', async () => {
  const { querySelector, events } = await renderer(async () => ({ activeDevice: 'other.usb' }));
  const attempt = 57;
  events.mcpSession({ attempt, deviceId: 'example' });
  events.geometry({ attempt, screen: { width: 1, height: 1 } });
  events.rgbaFrame({ attempt, data: new Uint8Array(4) });
  events.touchState({ attempt, ready: false, message: 'failed', canRestart: true });
  assert.equal(querySelector('#retry-touch').hidden, true);
});

test('feature labels preserve the IDs of extension algorithms and still translate built-ins', async () => {
  const { context } = await renderer();
  assert.equal(context.recognitionFeatureText({ kind: 'color' }), 'Color');
  assert.equal(context.recognitionFeatureText({ kind: 'example.pixel' }), 'example.pixel');
  assert.equal(context.recognitionFeatureText({ kind: 'constructor' }), 'constructor');
  assert.equal(context.recognitionFeatureText(), '');
});

test('RGBA sessions share the mirrored canvas and capture counter, ignoring invalid or stale frame data', async () => {
  const { querySelector, context, events, draws } = await renderer(async () => ({ activeDevice: 'demo.screen' }));
  assert.equal(typeof events.rgbaFrame, 'function');
  runInNewContext(script('capture-renderer.js'), context);
  const attempt = 51;
  const data = new Uint8Array([23, 250, 10, 5, 255, 40]).subarray(1, 5);
  events.mcpSession({ deviceId: 'example', attempt });
  events.rgbaFrame({ attempt, data });
  events.geometry({ attempt, screen: { width: 1, height: 1 } });
  events.rgbaFrame({ attempt: 50, data });
  events.rgbaFrame({ attempt, data: new Uint8Array(3) });
  assert.equal(draws.length, 0);
  events.rgbaFrame({ attempt, data });
  events.rgbaFrame({ attempt, data });
  assert.equal(draws.length, 2);
  assert.deepEqual([...draws[0].data], [250, 10, 5, 255]);
  assert.equal(querySelector('#screen').width, 1);
  assert.equal(querySelector('#screen').height, 1);
  assert.equal(querySelector('#placeholder').hidden, true);
  assert.equal(querySelector('#details').textContent, 'RGBA · 1 × 1');
  assert.equal(querySelector('#status').textContent, 'Mirroring');
  let result;
  context.tablet.captureResult = (_, frame) => { result = frame; };
  await events.captureRequest({ id: 'sample', request: { kind: 'pixels', afterFrameNumber: 2 } });
  assert.equal(result.unchanged, true);
  assert.equal(result.frameId, '51:2');
  assert.ok(result.capturedAt);
  events.ended({ attempt, message: 'done' });
  events.rgbaFrame({ attempt, data });
  assert.equal(draws.length, 2);
  assert.equal(querySelector('#screen').hidden, true);
});

test('a local connection can display static RGBA frames without a WebCodecs decoder', async () => {
  const { querySelector, events, draws } = await renderer(async () => ({ activeDevice: 'demo.screen' }));
  querySelector('#device').value = 'example';
  querySelector('#connection').click();
  assert.doesNotMatch(querySelector('#status').textContent, /WebCodecs/);
  events.geometry({ attempt: 1, screen: { width: 2, height: 3 } });
  events.rgbaFrame({ attempt: 1, data: new Uint8Array(24) });
  assert.equal(draws.length, 1);
  assert.equal(querySelector('#details').textContent, 'RGBA · 2 × 3');
});

test('the shared drawing path closes each H.264 frame, including late decoder output', async () => {
  const { context, events, querySelector, draws } = await renderer();
  events.mcpSession({ attempt: 5, deviceId: 'harmony' });
  events.geometry({ attempt: 5, screen: { width: 3, height: 4 } });
  let closed = 0;
  context.frame = { displayWidth: 3, displayHeight: 4, close() { closed++; } };
  runInNewContext('const output = draw.bind(null, session); output(frame);', context);
  assert.equal(querySelector('#details').textContent, 'H.264 · 3 × 4');
  events.ended({ attempt: 5, message: 'done' });
  runInNewContext('output(frame)', context);
  assert.equal(closed, 2);
  assert.equal(draws.length, 1);
});

test('output-only mode drops local input and preview, then renders only the final cached picture', async () => {
  const { context, events, querySelector, draws } = await renderer();
  const screen = querySelector('#screen');
  const decoders = [], touches = [], focus = [];
  const timers = new Map();
  Object.assign(context, require('../../desktop/shared/avc.js'), {
    VideoDecoder: class {
      constructor(callbacks) { Object.assign(this, callbacks); decoders.push(this); this.chunks = []; }
      get decodeQueueSize() { return this.chunks.length; }
      configure() { this.state = 'configured'; }
      decode(chunk) { this.chunks.push(chunk); }
      close() { this.state = 'closed'; }
      async flush() { this.flushed = true; }
    },
    EncodedVideoChunk: class { constructor(input) { Object.assign(this, input); } },
    setTimeout(handler, ms) { timers.set(ms, handler); return ms; },
    clearTimeout(ms) { timers.delete(ms); },
  });
  context.tablet.touch = (_, action) => touches.push(action);
  context.tablet.keyboardFocus = (_, focused) => focus.push(focused);
  context.document.hasFocus = () => true;
  Object.assign(screen, {
    focus() { context.document.activeElement = this; this.focused = true; },
    blur() { this.focused = false; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 3, height: 4 }; },
    setPointerCapture() {}, hasPointerCapture() { return false; },
  });
  const attempt = 42;
  const packet = (type, pts, replay) => events.video({ attempt, replay, packet: { data: [0, 0, 1, type, 1], pts } });
  const frame = timestamp => ({ timestamp, displayWidth: 3, displayHeight: 4, close() { this.closed = true; } });
  events.mcpSession({ attempt, deviceId: 'harmony' });
  events.geometry({ attempt, screen: { width: 3, height: 4 } });
  assert.ok(timers.has(75000));
  events.video({ attempt, packet: { data: [0, 0, 1, 0x67, 0x42, 0, 0x28, 0, 0, 1, 0x68, 1] } });
  context.setPreviewPaused(true);
  assert.equal(timers.has(75000), false);
  packet(0x65, 0);
  assert.equal(decoders.length, 0);
  context.setPreviewPaused(false);
  packet(0x41, 1);
  assert.equal(decoders.length, 0);
  packet(0x65, 2);
  assert.equal(decoders.length, 1);
  decoders[0].output(frame(2));
  events.touchState({ attempt, ready: true });
  const down = { pointerId: 1, clientX: 1, clientY: 1, button: 0 };
  screen.pointerdown(down);
  context.setPreviewPaused(true);
  assert.equal(decoders[0].state, 'closed');
  assert.equal(screen.width, 0);
  assert.equal(screen.hidden, true);
  assert.equal(screen.focused, false);
  assert.equal(focus.at(-1), false);
  assert.equal(querySelector('#preview-paused').hidden, false);
  screen.pointerdown(down);
  assert.deepEqual(touches, ['down', 'up']);
  context.setPreviewPaused(false);
  const late = frame(3);
  decoders[0].output(late);
  assert.equal(late.closed, true);
  packet(0x65, 4, true);
  for (let i = 5; i < 20; i++) packet(0x41, i, true);
  packet(0x41, 20, false);
  const decoder = decoders[1];
  assert.equal(decoder.chunks.length, 17);
  assert.equal(decoder.state, 'configured');
  for (const chunk of decoder.chunks.slice(0, -1)) {
    const historical = frame(chunk.timestamp);
    decoder.output(historical);
    assert.equal(historical.closed, true);
  }
  assert.equal(draws.length, 1);
  assert.equal(screen.hidden, true);
  timers.get(250)();
  assert.ok(decoder.flushed);
  decoder.output(frame(decoder.chunks.at(-1).timestamp));
  assert.equal(draws.length, 2);
  assert.equal(draws[1].timestamp, 20);
  assert.equal(screen.hidden, false);
  assert.equal(querySelector('#preview-paused').hidden, true);
});
