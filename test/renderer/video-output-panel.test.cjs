'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator, localizeDiagnostic } = require('../../desktop/shared/i18n.js');

const script = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');
const html = script('index.html');
const stopped = { enabled: false, available: true, port: 38766 };
const active = { ...stopped, enabled: true, ready: true, clients: 1, width: 1920, height: 1080,
  url: 'tcp://127.0.0.1:38766', stats: { fps: 30, bitrateBps: 5000000, droppedFrames: 0 } };

async function setup(locale = 'en') {
  const ui = Object.fromEntries([...html.matchAll(/id="video-output-([\w-]+)"/g)].map(([, id]) => [id, {
    dataset: {}, showModal() { this.open = true; },
    addEventListener(type, listener) { this[type] = listener; },
    get valueAsNumber() { return Number(this.value); },
    reportValidity() { return this.valueAsNumber >= 1024 && this.valueAsNumber <= 65535; },
  }]));
  const calls = [];
  const tablet = {
    videoOutputChanged(fn) { ui.change = fn; },
    async videoOutputCall(method, args) {
      calls.push([method, { ...args }]);
      return method === 'videoOutputStart' ? { ...active, port: args.port, url: 'tcp://127.0.0.1:' + args.port } : stopped;
    },
    async videoOutputCopy() { calls.push(['copy']); },
  };
  runInNewContext(script('video-output-panel.js'), {
    tablet, document: { getElementById: id => ui[id.slice('video-output-'.length)] },
    t: translator(locale), message: error => localizeDiagnostic(locale, error.message),
    setInterval(fn) { ui.poll = fn; return fn; },
    clearInterval(fn) { assert.equal(ui.poll, fn); delete ui.poll; },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { ui, tablet, calls };
}

test('video output controls keep edited ports, use the shared API and stop polling on close', async () => {
  assert.match(html, /src="video-output-panel\.js"/);
  const { ui, calls, tablet } = await setup();
  assert.equal(ui.poll, undefined);
  await ui.open.click();
  assert.ok(ui.panel.open);
  assert.equal(ui.copy.disabled, true);
  assert.equal(ui.port.value, 38766);
  ui.port.value = '900';
  await ui.toggle.click();
  assert.ok(calls.every(([method]) => method === 'videoOutputStatus'));
  ui.port.value = '45555';
  ui.change(stopped);
  await ui.toggle.click();
  assert.deepEqual(calls.at(-1), ['videoOutputStart', { port: 45555 }]);
  assert.equal(ui.url.value, 'tcp://127.0.0.1:45555');
  assert.equal(ui.port.disabled, true);
  assert.equal(ui.copy.disabled, false);
  assert.equal(ui.size.textContent, '1920 × 1080');
  assert.equal(ui.bitrate.textContent, '5.00 Mbps');
  assert.equal(ui.fps.textContent, '30.0 fps');
  await ui.copy.click();
  assert.deepEqual(calls.at(-1), ['copy']);
  assert.match(ui.status.textContent, /copied/);
  const call = tablet.videoOutputCall;
  tablet.videoOutputCall = async method => {
    assert.equal(method, 'videoOutputStatus');
    return { ...active, stats: { ...active.stats, fps: 24 } };
  };
  await ui.poll();
  assert.equal(ui.fps.textContent, '24.0 fps');
  tablet.videoOutputCall = call;
  await ui.toggle.click();
  assert.deepEqual(calls.at(-1), ['videoOutputStop', {}]);
  assert.equal(ui.url.value, '');
  assert.equal(ui.stats.hidden, true);
  ui.panel.close();
  assert.equal(ui.poll, undefined);
});

test('push events update the indicator while closed and override stale polls on disconnect', async () => {
  const { ui, tablet } = await setup('zh-CN');
  ui.change({ ...active, ready: false });
  assert.equal(ui.open.dataset.enabled, 'true');
  assert.match(ui.open.ariaLabel, /1 个连接/);
  assert.match(ui.state.textContent, /等待关键帧/);
  ui.change({ ...active, clients: 0 });
  assert.equal(ui.state.textContent, '等待接收端连接');
  const pending = Promise.withResolvers();
  tablet.videoOutputCall = () => pending.promise;
  const opening = ui.open.click();
  ui.change({ ...stopped, available: false });
  pending.resolve(active);
  await opening;
  assert.equal(ui.open.dataset.enabled, 'false');
  assert.equal(ui.url.value, '');
  assert.equal(ui.toggle.disabled, true);
  assert.equal(ui.copy.disabled, true);
});

test('a failed start keeps setup editable and surfaces localized errors', async () => {
  const { ui, tablet } = await setup();
  await ui.open.click();
  tablet.videoOutputCall = async () => { throw new Error('视频输出端口已被占用或不可用'); };
  await ui.toggle.click();
  assert.equal(ui.toggle.disabled, false);
  assert.equal(ui.port.disabled, false);
  assert.equal(ui.status.dataset.error, 'true');
  assert.match(ui.status.textContent, /port is in use/);
});

test('preload delegates commands, clipboard writes and state changes to host IPC', async () => {
  let bridge, listener, received;
  const contextBridge = { exposeInMainWorld: (_, exposed) => { bridge = exposed; } };
  const ipcRenderer = { invoke: (...args) => args, on: (name, fn) => {
    assert.equal(name, 'video-output-changed');
    listener = fn;
  } };
  runInNewContext(script('../electron/preload.cjs'), { require: () => ({ contextBridge, ipcRenderer }), process });
  bridge.videoOutputChanged(state => { received = state; });
  listener({}, active);
  assert.equal(received, active);
  assert.deepEqual(bridge.videoOutputCall('videoOutputStart', { port: 38766 }), ['video-output-call', 'videoOutputStart', { port: 38766 }]);
  assert.deepEqual(bridge.videoOutputCopy(), ['video-output-copy']);
});
