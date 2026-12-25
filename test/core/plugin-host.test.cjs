'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPluginHost } = require('../../desktop/core/plugin-host.cjs');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-plugin-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'host');
  const bundled = path.join(base, 'bundled');
  const start = () => createPluginHost({ root, bundled });
  async function write(id, kind, code, fields = {}, parent = base) {
    const directory = path.join(parent, id);
    await fs.mkdir(directory, { recursive: true });
    const manifest = { id, kind, name: id, version: '1.0.0', apiVersion: 1, entry: 'index.cjs', ...fields };
    await fs.writeFile(path.join(directory, 'plugin.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(directory, 'index.cjs'), code);
    return { directory };
  }
  return { start, write, bundled, root };
}

test('video output independently observes a device plugin without taking over preview events', async t => {
  const { start, write, bundled } = await setup(t);
  await write('demo.video', 'device', `
    exports.createDevice = ({ onEvent }) => {
      const current = { id: 'id', attempt: 5, screen: { width: 500, height: 360, audio: true } };
      return {
        currentSession: () => current, close() {}, listDevices: () => [],
        actions: { connect() {
          onEvent('geometry', { attempt: 5, screen: current.screen });
          onEvent('video', { attempt: 5, packet: { pts: 0, data: Buffer.from('0000016742001e00000168ce06', 'hex') } });
          onEvent('audio', { attempt: 5, packet: { pts: 0, data: Buffer.from([1, 0, 2, 0]) } });
        } },
      };
    };`, {}, bundled);
  const host = await start();
  const preview = [];
  const device = host.createDevice({ onEvent: name => preview.push(name) });
  const api = createMirrorApi({ device });
  t.after(() => api.close());
  await api.connect();
  assert.deepEqual(preview, ['geometry', 'video', 'audio']);
  const status = await api.videoOutput('videoOutputStatus');
  assert.equal(status.audioReceived, true);
  assert.equal(status.audio, false);
  assert.equal(status.available, true);
  assert.equal(status.enabled, false);
  assert.equal(status.width, 500);
  const observed = [];
  const unsubscribe = device.subscribe(name => observed.push(name));
  device.pausePreview(true);
  await api.connect();
  assert.deepEqual(preview.slice(3), ['geometry']);
  assert.deepEqual(observed, ['geometry', 'video', 'audio']);
  device.pausePreview(false);
  device.replayPreview({ attempt: 5, replay: false });
  assert.equal(preview.at(-1), 'video');
  assert.deepEqual(observed, ['geometry', 'video', 'audio']);
  unsubscribe();
});

test('the core starts without device packages and selects one trusted device after restart', async t => {
  const { start, write, bundled } = await setup(t);
  const empty = await start();
  assert.equal(empty.list().plugins.filter(p => p.source === 'builtin').length, 4);
  assert.deepEqual(await empty.createDevice({}).listDevices(), []);
  const tools = host => createMcpTools({ listPlugins: host.list }, {}, 'en');
  const core = tools(empty);
  assert.ok(!core.some(tool => ['install_hap', 'authorize_huawei', 'sign_install_capture'].includes(tool.name)));
  const help = await core.find(tool => tool.name === 'help').handler();
  assert.match(help.structuredContent.message, /device plugin/);
  const make = id => 'module.exports.createDevice = () => ({ listDevices:async()=>[{id:"' + id + '"}], actions:{},currentSession(){},close(){} })';
  await write('harmony.usb', 'device', make('usb'), {}, bundled);
  const host = await start();
  assert.equal(host.list().activeDevice, 'harmony.usb');
  assert.ok(tools(host).some(tool => tool.name === 'install_hap'));
  const input = await write('demo.pc', 'device', make('pc'));
  const saved = await host.install(input);
  assert.ok(saved.restartRequired);
  assert.equal(saved.activeDevice, 'harmony.usb');
  assert.equal(saved.plugins.find(p => p.id === 'harmony.usb').enabled, false);
  const reboot = await start();
  assert.deepEqual(await reboot.createDevice({}).listDevices(), [{ id: 'pc' }]);
  assert.equal(reboot.list().restartRequired, false);
  await reboot.enable({ id: 'demo.pc', enabled: false });
  await reboot.remove({ id: 'demo.pc' });
  assert.equal((await start()).list().activeDevice, null);
});

test('a damaged selection starts with no device and is backed up before a local change', async t => {
  const { start, root, bundled, write } = await setup(t);
  await write('harmony.usb', 'device', '', {}, bundled);
  await fs.mkdir(root);
  const config = path.join(root, 'plugins.json');
  const damaged = '{"installed":';
  await fs.writeFile(config, damaged);
  const host = await start();
  assert.equal(host.list().activeDevice, null);
  assert.ok(host.list().configurationError);
  assert.equal(await fs.readFile(config, 'utf8'), damaged);
  await host.enable({ id: 'harmony.usb', enabled: true });
  const copy = (await fs.readdir(root)).find(file => file.startsWith('plugins.json.bak-'));
  assert.equal(await fs.readFile(path.join(root, copy), 'utf8'), damaged);
  assert.equal((await start()).list().activeDevice, 'harmony.usb');
});

test('local installation refuses conflicting manifests, unsafe paths, and invalid API versions', async t => {
  const { start, write, bundled } = await setup(t);
  await write('demo.tree', 'context', 'throw Error("never load")', {}, bundled);
  const host = await start();
  for (const fields of [{ apiVersion: 2 }, { entry: '../x.cjs' }, { id: '../bad' }, { id: 'demo.tree' }]) {
    await assert.rejects(host.install(await write('bad.example', 'context', '', fields)));
  }
  const bad = await write('bad.link', 'context', '');
  await fs.symlink(path.join(bad.directory, 'plugin.json'), path.join(bad.directory, 'link.json'));
  await assert.rejects(host.install(bad));
  assert.equal(host.list().restartRequired, false);
  await assert.rejects(host.remove({ id: 'demo.tree' }));
});

function apiFor(t, plugins) {
  const current = { id: 'phone', attempt: 2, viewSessionId: 'session', screenId: 'A', screen: {} };
  let count = 0;
  const api = createMirrorApi({ plugins, currentSession: () => current, listDevices: async () => [{ id: current.id }],
    requestCapture: async () => ({ attempt: 2, frameId: '2:' + ++count, capturedAt: Date.now(), mime: 'image/rgba',
      data: Buffer.alloc(20 * 40 * 4, 123), width: 20, height: 40 }) });
  t.after(() => api.close());
  return { api, current, count: () => count };
}

test('one frame powers all providers and MCP cannot install local code without approval', async t => {
  const { start, write } = await setup(t);
  const host = await start();
  const { api: local } = apiFor(t, host);
  for (const args of [
    await write('demo.tree', 'context', 'exports.collect=({frame,deviceId,options})=>({deviceId,id:frame.frameId,text:options.text,hasPixels:!!frame.data})'),
    await write('demo.view', 'view', 'exports.recognize=({frame,extensions,views})=>({matches:extensions["demo.tree"].value.text==="ready" && frame.data[0]===123 ? [{viewId:views[0].viewId,similarity:0.9}]:[]})',
      { requires: ['demo.tree'], pixels: true }),
  ]) await local.view('installPlugin', args);
  const { api, count } = apiFor(t, await start());
  const tools = new Map(createMcpTools(api, {}).map(tool => [tool.name, tool]));
  const refused = await tools.get('install_plugin').handler({ directory: path.resolve('examples/plugins/static-device') });
  assert.equal(refused.structuredContent.code, 'PLUGIN_APPROVAL_REQUIRED');
  const { viewId } = await api.view('createView', { appId: 'game', name: 'Welcome' });
  const { structuredContent: r } = await tools.get('recognize_view').handler({
    appId: 'game', plugins: ['demo.view'], pluginOptions: { 'demo.tree': { text: 'ready' } },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(count(), 1);
  assert.equal(r.viewId, viewId);
  assert.equal(r.matches[0].viewName, 'Welcome');
  assert.equal(r.matches[0].needsReview, true);
  assert.equal(r.context.frameId, r.frameId);
  assert.equal(r.context.visual.status, 'unrecognized');
  assert.deepEqual(r.context.extensions['demo.tree'].value, { deviceId: 'phone', id: r.frameId, text: 'ready', hasPixels: false });
  assert.equal((await api.view('recognizeView', { plugins: [] })).status, 'unrecognized');
  await assert.rejects(api.view('recognizeView', { plugins: ['unknown.id'] }));
  assert.equal(count(), 2);
  assert.equal((await api.view('listPlugins', {})).plugins.length, 6);
});

test('failed, invalid and stalled extensions are isolated without hiding a competing page', async t => {
  const { start, write } = await setup(t);
  const host = await start();
  for (const args of [
    await write('demo.bad', 'context', 'exports.collect=()=>{throw Error("secret")}'),
    await write('demo.hang', 'context', 'exports.collect=()=>{while(true){}}', { timeoutMs: 200 }),
    await write('demo.invalid', 'view', 'exports.recognize=()=>({matches:[{viewId:"unknown",similarity:8}]})'),
    await write('demo.conflict', 'view', 'exports.recognize=({views})=>({matches:[{viewId:views[1].viewId,similarity:1}]})'),
  ]) await host.install(args);
  const { api } = apiFor(t, await start());
  const { viewId } = await api.view('createView', { appId: 'game', name: 'A' });
  await api.view('createView', { appId: 'game', name: 'B' });
  const { frameRef } = await api.captureReference();
  await api.view('createViewFeature', { viewId, frameRef, feature: { kind: 'color', role: 'required',
    region: { x: 0, y: 0, width: 1, height: 1 } } });
  const r = await api.view('recognizeView', {});
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.matches.length, 2);
  assert.equal(r.context.extensions['demo.hang'].code, 'PLUGIN_TIMEOUT');
  assert.equal(r.context.extensions['demo.bad'].status, 'error');
  assert.equal(r.context.extensions['demo.invalid'].status, 'error');
  assert.ok(!JSON.stringify(r).includes('secret'));
  assert.equal((await api.view('recognizeView', { plugins: [] })).viewId, viewId);
});

test('an enrichment cannot survive a rotated or replaced screen', async t => {
  const { start, write } = await setup(t);
  const host = await start();
  await host.install(await write('demo.wait', 'context', 'exports.collect=()=>new Promise(r=>setTimeout(()=>r(true),160))'));
  const { api, current } = apiFor(t, await start());
  const pending = api.view('recognizeView', {});
  setTimeout(() => { current.screenId = 'B'; }, 90);
  await assert.rejects(pending, { code: 'SESSION_CHANGED' });
});

test('local CLI installs TS examples and MCP recognizes a static frame with no native runtime', async t => {
  const { start, write, root } = await setup(t);
  const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');
  const { startViewCli } = require('../../desktop/cli/view-cli-server.cjs');
  const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { api: local } = apiFor(t, await start());
  const cli = await startViewCli({ directory: path.dirname(root), call: local.view });
  try {
    for (const example of ['static-device', 'frame-stats', 'mean-brightness', 'tree-title']) {
      const directory = path.resolve(__dirname, '../../examples/plugins', example);
      await callViewCli(path.dirname(root), 'install_plugin', { directory });
    }
    const mock = await write('harmony.tree', 'context',
      'exports.collect = () => ({ attributes: {text:"Home"}, children: [] })');
    await callViewCli(path.dirname(root), 'install_plugin', mock);
    const catalog = await callViewCli(path.dirname(root), 'list_plugins');
    assert.equal(catalog.plugins.length, 9);
    assert.equal(catalog.restartRequired, true);
  } finally { await cli.close(); }
  const plugins = await start();
  const device = plugins.createDevice({});
  const api = createMirrorApi({ plugins, device });
  const server = await startMcpServer({ host: '127.0.0.1', port: 0, tools: artifacts => createMcpTools(api, artifacts) });
  const client = new Client({ name: 'testing', version: '1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
    }));
    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, response.structuredContent?.message);
      return response.structuredContent;
    };
    const published = (await client.listTools()).tools.map(t => t.name);
    for (const name of ['list_plugins', 'set_plugin_enabled', 'install_plugin', 'remove_plugin', 'download_skill',
      'list_library_items', 'create_library_items', 'remove_library_items', 'clear_library']) {
      assert.ok(published.includes(name), name);
    }
    assert.ok(!published.some(name => name.includes('library_snapshot')));
    assert.ok(!published.some(name => ['install_hap', 'sign_install_capture', 'authorize_huawei',
      'tap', 'swipe', 'input_text', 'system_key'].includes(name)));
    const help = await call('help');
    assert.doesNotMatch(help.message, /USB|鸿蒙|HAP/);
    assert.equal(help.upload, undefined);
    assert.equal(help.plugins.activeDevice, 'example.static-device');
    assert.equal((await call('download_skill')).artifact.name, 'SKILL.md');
    assert.equal((await call('list_library_items', { scope: 'testCases' })).total, 0);
    assert.ok(!JSON.stringify(help).includes(root));
    assert.equal((await call('list_feature_algorithms')).algorithms.length, 5);
    await call('connect', { deviceId: 'static' });
    const { viewId } = await call('create_view', { name: 'Home', appId: 'game' });
    const frameRef = (await call('capture_frame', { quality: 'original' })).artifact.uri;
    const region = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    const feature = { kind: 'example.mean-brightness', role: 'required', region, params: { options: { channel: 'red' } } };
    const added = await call('create_view_feature', { feature, viewId, frameRef });
    assert.equal(added.algorithmId, feature.kind);
    assert.equal((await call('test_view_feature', { featureId: added.featureId, frameRef })).status, 'matched');
    const result = await call('recognize_view', { diagnostics: true });
    assert.equal(result.viewId, viewId);
    assert.equal(result.context.visual.matches.length, 1);
    assert.equal(result.matches.length, 1);
    assert.deepEqual(result.matches[0].plugins, ['example.tree-title']);
    assert.equal(result.context.extensions['example.frame-stats'].value.meanBrightness, 80 / 255);
    assert.ok(!JSON.stringify(result).includes(root));
    await call('disconnect');
  } finally {
    await client.close();
    await server.close();
    await api.close();
  }
});

test('device factory accepts class-based implementations with bound methods', async t => {
  const { start, write } = await setup(t);
  const host = await start();
  const moduleSource = [
    'class Actions { value = 17; tap() { return this.value; } }',
    'class Service { actions = new Actions(); id = "desktop";',
    '  listDevices() { return [{id:this.id}]; } currentSession() {} close() {} }',
    'exports.createDevice = () => new Service()',
  ].join('\n');
  await host.install(await write('example.class', 'device', moduleSource));
  const plugins = await start();
  const api = createMirrorApi({ plugins, device: plugins.createDevice({}) });
  t.after(() => api.close());
  assert.equal((await api.listDevices()).devices[0].id, 'desktop');
  assert.equal(await api.tap(), 17);
});

test('switching between built-in and standalone packages preserves a selectable device', async t => {
  const { start, write, root, bundled } = await setup(t);
  const complete = await write('harmony.usb', 'device', 'module.exports={}', {}, bundled);
  const module = await write('harmony.usb', 'device', 'module.exports={}');
  const full = await start();
  await full.enable({ id: 'harmony.usb', enabled: true });
  const core = await createPluginHost({ root, bundled: path.join(root, 'none') });
  assert.equal(core.list().activeDevice, null);
  assert.equal(core.list().restartRequired, false);
  await core.install(module);
  const again = await start();
  const devices = again.list().plugins.filter(p => p.id === 'harmony.usb');
  assert.equal(devices.length, 1);
  assert.equal(devices[0].source, 'installed');
  await again.remove({ id: 'harmony.usb' });
  const restored = await start();
  assert.equal(restored.list().plugins.find(p => p.id === 'harmony.usb').source, 'bundled');
  await fs.access(complete.directory);
});

test('an idle extension crash is contained and the next request starts a new worker', async t => {
  const { start, write } = await setup(t);
  const host = await start();
  await host.install(await write('demo.crash', 'context',
    'exports.collect=({options})=>{ if(options.crash) setTimeout(()=>{throw Error("late")},20); return true; }',
    { timeoutMs: 1000 }));
  const { api } = apiFor(t, await start());
  await api.view('recognizeView', { pluginOptions: { 'demo.crash': { crash: true } } });
  await new Promise(resolve => setTimeout(resolve, 100));
  const result = await api.view('recognizeView', {});
  assert.equal(result.context.extensions['demo.crash'].status, 'ok');
});

test('closing the host waits for plugin cleanup after cancellation', async t => {
  const { start, write, root } = await setup(t);
  const host = await start();
  const plugin = await write('demo.cleanup', 'context', [
    "const fs = require('node:fs');",
    'exports.collect = ({ options, signal }) => new Promise(resolve => {',
    '  signal.addEventListener("abort", () => setTimeout(() => {',
    '    fs.writeFileSync(options.path, "closed");resolve(true);',
    '  }, 100));',
    '  fs.writeFileSync(options.path, "started");',
    '});',
  ].join('\n'));
  await host.install(plugin);
  const { api } = apiFor(t, await start());
  const flag = path.join(root, 'status');
  const controller = new AbortController();
  const result = api.view('recognizeView', { pluginOptions: { 'demo.cleanup': { path: flag } } }, { signal: controller.signal });
  for (let i = 0; i < 100 && !(await fs.stat(flag).catch(() => null)); i++) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(await fs.readFile(flag, 'utf8'), 'started');
  controller.abort();
  await assert.rejects(result);
  await api.close();
  assert.equal(await fs.readFile(flag, 'utf8'), 'closed');
});
