'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { translator, localizeDiagnostic } = require('../../desktop/shared/i18n.js');

const script = file => readFileSync(require.resolve('../../desktop/renderer/' + file), 'utf8');
const html = script('index.html');
const stopped = { enabled: false, available: true, port: 38766, format: 'mpegts' };
const active = { ...stopped, enabled: true, ready: true, clients: 1, width: 1920, height: 1080,
  url: 'tcp://127.0.0.1:38766', stats: { fps: 30, bitrateBps: 5000000, droppedFrames: 0 } };

async function setup(locale = 'en') {
  const ui = Object.fromEntries([...html.matchAll(/id="video-output-([\w-]+)"/g)].map(([, id]) => [id, {
    dataset: {}, showModal() { this.open = true; }, scrollIntoView() {},
    addEventListener(type, listener) { this[type] = listener; },
    get valueAsNumber() { return Number(this.value); },
    reportValidity() { return this.valueAsNumber >= 1024 && this.valueAsNumber <= 65535; },
  }]));
  const calls = [];
  ui['obs-port'].value = '4455';
  const tablet = {
    videoOutputChanged(fn) { ui.change = fn; },
    async videoOutputCall(method, args) {
      calls.push([method, { ...args }]);
      return method === 'videoOutputStart' ? { ...active, port: args.port, url: 'tcp://127.0.0.1:' + args.port } : stopped;
    },
    async videoOutputCopy() { calls.push(['copy']); },
    async videoOutputCopyFormat() { calls.push(['copy-format']); },
  };
  runInNewContext(script('video-output-panel.js'), {
    tablet, document: { getElementById: id => ui[id.slice('video-output-'.length)] },
    setPreviewPaused(paused) { ui.paused = paused; },
    setMonitorAudio(volume, muted) { ui.playback = { volume, muted }; },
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

test('manual OBS setup shows both fields and can copy the format independently of the live URL', async () => {
  const { ui, calls, tablet } = await setup();
  await ui.open.click();
  assert.equal(ui.format.value, 'mpegts');
  assert.equal(ui['copy-format'].disabled, false);
  assert.equal(ui.copy.disabled, true);
  await ui['copy-format'].click();
  assert.deepEqual(calls.at(-1), ['copy-format']);
  assert.match(ui.status.textContent, /copied.*mpegts/i);
  ui.change(active);
  assert.equal(ui.url.value, active.url);
  assert.equal(ui.format.value, active.format);
  tablet.videoOutputCopyFormat = async () => { throw new Error('clipboard unavailable'); };
  await ui['copy-format'].click();
  assert.equal(ui.status.dataset.error, 'true');
  ui.change(stopped);
  assert.equal(ui.format.value, 'mpegts');
  assert.equal(ui.url.value, '');
});

test('both OBS guides are visible and localized, including authentication and the two manual fields', () => {
  const panel = html.match(/<dialog id="video-output-panel"[\s\S]*?<\/dialog>/)[0];
  const labels = [...panel.matchAll(/data-i18n>([^<]+)</g)].map(([, key]) => key);
  const english = labels.map(key => translator('en')(key)).join(' ');
  assert.doesNotMatch(english, /\p{Script=Han}/u);
  assert.match(english, /Local File.*Input.*Input Format.*mpegts/);
  assert.match(english, /WebSocket Server Settings.*Enable Authentication.*4455.*Show Connect Info.*Server Password/);
  assert.match(panel, /id="video-output-format" readonly/);
  assert.match(panel, /id="video-output-obs-password" type="password" autocomplete="off"/);
});

test('desktop playback is independent of OBS, output mode and device volume keys', async () => {
  const { ui, tablet, calls } = await setup();
  assert.equal(ui.monitor.hidden, true);
  assert.equal(ui.audio.disabled, true);
  const source = { ...stopped, audioAvailable: true, audioReceived: true, monitorVolume: 80, monitorMuted: false };
  ui.change(source);
  assert.equal(ui.monitor.hidden, false);
  assert.equal(ui.playback.volume, 80);
  assert.equal(ui.audio.checked, false);
  assert.equal(ui.audio.disabled, false);
  assert.match(ui['audio-state'].textContent, /received/);
  tablet.videoOutputCall = async (method, args) => {
    calls.push([method, { ...args }]);
    if (method === 'videoOutputSetMonitor') {
      if (args.volume !== undefined) source.monitorVolume = args.volume;
      if (args.muted !== undefined) source.monitorMuted = args.muted;
    }
    return method === 'videoOutputStart' ? { ...source, ...active, audio: args.includeAudio } : { ...source };
  };
  ui.volume.value = '35';
  ui.volume.input();
  assert.equal(ui.playback.volume, 35);
  await ui.volume.change();
  assert.deepEqual(calls.at(-1), ['videoOutputSetMonitor', { volume: 35 }]);
  ui.muted.checked = true;
  await ui.muted.change();
  assert.deepEqual(calls.at(-1), ['videoOutputSetMonitor', { muted: true }]);
  assert.deepEqual(ui.playback, { volume: 35, muted: true });
  ui.audio.checked = true;
  ui.audio.change();
  await ui.toggle.click();
  assert.deepEqual(calls.at(-1), ['videoOutputStart', { port: 38766, includeAudio: true }]);
  assert.equal(ui.audio.disabled, true);
  assert.match(ui.codecs.textContent, /48 kHz/);
  ui.change({ ...source, ...active, audio: true, pureMode: true });
  assert.equal(ui.monitor.hidden, true);
  ui.change(stopped);
  assert.equal(ui.audio.checked, false);
});

test('output-only mode is opt-in, follows external changes and resumes without stopping output', async () => {
  const { ui, tablet, calls } = await setup();
  await ui.open.click();
  ui.pure.checked = true;
  await ui.pure.change();
  ui.change(stopped);
  assert.equal(ui.paused, false);
  tablet.videoOutputCall = async (method, args) => {
    calls.push([method, { ...args }]);
    return { ...active, pureMode: args.pureMode };
  };
  await ui.toggle.click();
  assert.deepEqual(calls.at(-1), ['videoOutputStart', { port: 38766, pureMode: true }]);
  assert.equal(ui.paused, true);
  ui.pure.checked = false;
  await ui.pure.change();
  assert.deepEqual(calls.at(-1), ['videoOutputSetPureMode', { pureMode: false }]);
  assert.equal(ui.paused, false);
  ui.change({ ...active, pureMode: true });
  assert.equal(ui.pure.checked, true);
  assert.equal(ui.resume.disabled, false);
  await ui.resume.click();
  assert.deepEqual(calls.at(-1), ['videoOutputSetPureMode', { pureMode: false }]);
  assert.equal(ui.pure.checked, false);
  assert.equal(ui.paused, false);
  assert.equal(ui.open.dataset.enabled, 'true');
  ui.change({ ...active, pureMode: true });
  ui.change(stopped);
  assert.equal(ui.paused, false);
});

test('a failed mode change restores the checkbox to the actual stream state', async () => {
  const { ui, tablet } = await setup();
  await ui.open.click();
  ui.change(active);
  tablet.videoOutputCall = async () => { throw new Error('视频输出尚未开启'); };
  ui.pure.checked = true;
  await ui.pure.change();
  assert.equal(ui.pure.disabled, false);
  assert.equal(ui.pure.checked, false);
  assert.equal(ui.paused, false);
  assert.match(ui.status.textContent, /Video output is off/);
});

test('OBS detection does not require mirroring or send output settings and never echoes a password', async () => {
  const { ui, tablet, calls } = await setup();
  await ui.open.click();
  ui.change({ ...stopped, available: false });
  assert.equal(ui['obs-detect'].disabled, false);
  assert.equal(ui['obs-connect'].disabled, true);
  tablet.videoOutputCall = async (method, args) => {
    calls.push([method, { ...args }]);
    return { state: 'password_required' };
  };
  await ui['obs-detect'].click();
  assert.deepEqual(calls.at(-1), ['videoOutputObsDetect', { obsPort: 4455 }]);
  assert.match(ui['obs-status'].textContent, /password/);
  ui['obs-password'].value = 'test_secret';
  tablet.videoOutputCall = async (_, args) => { throw new Error('Failed ' + args.password); };
  await ui['obs-detect'].click();
  assert.equal(ui['obs-status'].dataset.error, 'true');
  assert.doesNotMatch(ui['obs-status'].textContent, /test_secret/);
  ui.panel.close();
  assert.equal(ui['obs-password'].value, '');
});

test('one-click OBS setup respects draft output settings, then safely reuses a running stream', async () => {
  const { ui, tablet, calls } = await setup('zh-CN');
  await ui.open.click();
  ui['obs-password'].value = 'example';
  ui['obs-port'].value = '4459';
  ui.pure.checked = true;
  ui.port.value = '38801';
  let created = true;
  tablet.videoOutputCall = async (method, args) => {
    calls.push([method, { ...args }]);
    if (method === 'videoOutputStatus') return { ...active, pureMode: true };
    return { state: 'connected', created, obsVersion: '33', sceneName: 'My Scene', inputName: 'Vibe Testing' };
  };
  await ui['obs-connect'].click();
  assert.deepEqual(calls.at(-2), ['videoOutputObsConnect', { obsPort: 4459, password: 'example', port: 38801, pureMode: true }]);
  assert.equal(calls.at(-1)[0], 'videoOutputStatus');
  assert.ok(ui.paused);
  assert.match(ui['obs-status'].textContent, /已添加媒体源.*OBS 33.*My Scene.*Vibe Testing/);
  assert.equal(ui['obs-password'].value, '');
  created = false;
  await ui['obs-connect'].click();
  assert.deepEqual(calls.at(-2), ['videoOutputObsConnect', { obsPort: 4459 }]);
  assert.match(ui['obs-status'].textContent, /已复用媒体源/);
});

test('OBS reports actionable guidance without automatic retries or port changes', async () => {
  const { ui, tablet } = await setup();
  await ui.open.click();
  for (const [state, expected] of [
    ['unreachable', /port/], ['auth_failed', /rejected/], ['unsupported', /manually/],
    ['busy', /Stop active outputs/], ['source_conflict', /unchanged/], ['failed', /before retrying/], ['ready', /ready/],
  ]) {
    let count = 0;
    tablet.videoOutputCall = async () => { count++; return { state }; };
    await ui['obs-detect'].click();
    assert.equal(count, 1);
    assert.match(ui['obs-status'].textContent, expected);
    assert.equal(ui['obs-status'].dataset.error, String(state !== 'ready'));
  }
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
  assert.deepEqual(bridge.videoOutputCopyFormat(), ['video-output-copy-format']);
});
