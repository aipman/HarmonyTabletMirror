'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const source = path.join(__dirname, '../../desktop/plugins');
const packager = path.join(__dirname, '../../scripts/package-desktop.cjs');

function loadPlugin(name, root = source) {
  const dir = path.join(root, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.version, '1.0.0');
  return { manifest, api: require(path.join(dir, manifest.entry)) };
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmt-plugins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Harmony USB resolves HDC and exposes the original mirroring service and input capabilities', async t => {
  const { manifest, api } = loadPlugin('harmony-usb');
  assert.equal(manifest.id, 'harmony.usb');
  assert.equal(manifest.kind, 'device');
  const previous = process.env.HDC_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.HDC_PATH;
    else process.env.HDC_PATH = previous;
  });
  process.env.HDC_PATH = 'mock-hdc';
  const device = api.createDevice({ resourcesPath: temp(t) }, {
    listUsbDevices: async hdc => {
      assert.equal(hdc, 'mock-hdc');
      return [{ id: 'tablet' }];
    },
  });
  t.after(() => device.close());
  assert.deepEqual(await device.listDevices(), [{ id: 'tablet' }]);
  assert.equal(typeof device.actions.connect, 'function');
  assert.equal(typeof device.actions.signInstallCapture, 'function');
  assert.equal(device.maxInputTextLength, 4096);
  assert.equal(device.validateKeyCode('KeyQ'), true);
  assert.equal(device.validateKeyCode('Bogus'), false);
  await assert.rejects(device.actions.tap({ x: 0, y: 0 }), { code: 'NO_ACTIVE_SESSION' });
});

test('Harmony tree only reads the selected physical target and removes its private dump', async () => {
  const { manifest, api } = loadPlugin('harmony-tree');
  assert.equal(manifest.id, 'harmony.tree');
  assert.equal(manifest.kind, 'context');
  assert.equal(manifest.device, 'harmony.usb');
  const calls = [];
  const tree = { attributes: { text: '设备' }, children: [] };
  const run = async (hdc, args, options) => {
    calls.push(args);
    assert.ok(options.timeout > 0 && options.timeout <= 5000);
    assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 2 * 1024 * 1024);
    assert.equal(options.shell, undefined);
    return { stdout: args[3] === 'cat' ? JSON.stringify(tree) : '' };
  };
  const request = { deviceId: 'TAB_1-USB', options: { path: '../ignored' } };
  assert.deepEqual(await api.collect(request, run), tree);
  const file = calls[0].at(-1);
  assert.match(file, /^\/data\/local\/tmp\/[a-z0-9-]+\.json$/i);
  const target = ['-t', request.deviceId, 'shell'];
  assert.deepEqual(calls, [
    [...target, 'uitest', 'dumpLayout', '-p', file],
    [...target, 'cat', file],
    [...target, 'rm', '-f', file],
  ]);
  await api.collect(request, run);
  assert.notEqual(calls[3].at(-1), file);
});

test('Harmony tree rejects missing targets, cancellation and malformed or oversized dumps without leaking data', async () => {
  const { api } = loadPlugin('harmony-tree');
  for (const deviceId of ['', undefined, 'test;echo', '-t']) {
    await assert.rejects(api.collect({ deviceId }, assert.fail), /USB/);
  }
  await assert.rejects(api.collect({ deviceId: 'tab', signal: AbortSignal.abort() }, assert.fail), { name: 'AbortError' });
  for (const mode of ['cancel', 'invalid', 'oversize', 'unavailable', 'timeout']) {
    const commands = [];
    const controller = new AbortController();
    const run = async (_, args, options) => {
      const command = args[3];
      commands.push(command);
      if (command === 'rm') {
        assert.equal(options.signal, undefined);
        return { stdout: '' };
      }
      assert.equal(options.signal, controller.signal);
      if (mode === 'unavailable') return { stdout: 'sh: uitest: not found' };
      if (mode === 'timeout') throw Object.assign(new Error('private'), { killed: true });
      if (command === 'uitest') {
        if (mode === 'cancel') controller.abort();
        return { stdout: '' };
      }
      if (mode === 'oversize') throw Object.assign(new Error('private'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      return { stdout: 'private' };
    };
    await assert.rejects(api.collect({ deviceId: 'tab', signal: controller.signal }, run), error => {
      assert.doesNotMatch(error.message, /private/);
      if (mode === 'cancel') assert.equal(error.name, 'AbortError');
      return true;
    });
    assert.deepEqual(commands, ['oversize', 'invalid'].includes(mode) ? ['uitest', 'cat', 'rm'] : ['uitest', 'rm']);
  }
});

test('the USB plugin can load directly from a copy of its source directory', t => {
  const dir = temp(t);
  fs.cpSync(path.join(source, 'harmony-usb'), path.join(dir, 'harmony-usb'), { recursive: true });
  assert.equal(typeof loadPlugin('harmony-usb', dir).api.createDevice, 'function');
});

test('core-only excludes every Harmony module while without-tree keeps USB and the default includes both', () => {
  const { desktopIgnores } = require(packager);
  const excludes = flags => file => desktopIgnores(flags).some(pattern => pattern.test(file));
  const core = excludes({ coreOnly: true });
  const noTree = excludes({ withoutTree: true });
  const all = excludes({});
  for (const file of fs.readdirSync(path.join(source, 'harmony-usb'))) {
    const modulePath = '/desktop/plugins/harmony-usb/' + file;
    assert.ok(core(modulePath), file);
    assert.equal(noTree(modulePath), false);
    assert.equal(all(modulePath), false);
    assert.ok(!fs.existsSync(path.join(source, '..', file)), file);
  }
  for (const ignore of [core, noTree, all]) {
    assert.ok(ignore('/device'));
    assert.equal(ignore('/' + require('../../package.json').main), false);
    assert.equal(ignore('/desktop/core/views/view-service.cjs'), false);
    assert.equal(ignore('/node_modules/zod'), false);
  }
  assert.ok(core('/desktop/plugins/harmony-tree'));
  assert.ok(noTree('/desktop/plugins/harmony-tree/index.cjs'));
  assert.equal(all('/desktop/plugins/harmony-tree'), false);
  const result = spawnSync(process.execPath, [packager, '--core-only', '--assets-only'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--core-only/);
});

test('standalone Harmony plugins load outside the project and contain only their own resources', async t => {
  const { exportPlugins } = require(packager);
  const { createPluginHost } = require('../../desktop/core/plugin-host.cjs');
  const dir = temp(t);
  const resource = path.join(dir, 'hdc');
  fs.mkdirSync(resource);
  fs.writeFileSync(path.join(resource, 'marker'), 'fixture');
  const dest = path.join(dir, 'plugins');
  exportPlugins(dest, [resource], {});
  assert.ok(!fs.existsSync(path.join(dest, 'harmony-tree/resources')));
  const start = () => createPluginHost({ root: path.join(dir, 'profile'), bundled: path.join(dir, 'empty') });
  const core = await start();
  assert.equal(core.list().activeDevice, null);
  await core.install({ directory: path.join(dest, 'harmony-usb') });
  await core.install({ directory: path.join(dest, 'harmony-tree') });
  fs.rmSync(dest, { recursive: true });
  const host = await start();
  assert.equal(host.list().activeDevice, 'harmony.usb');
  assert.deepEqual(host.enrichers.map(p => p.id), ['harmony.tree']);
  assert.equal(typeof require(host.enrichers[0].entry).collect, 'function');
  const resourcesPath = host.deviceResources();
  assert.equal(fs.readFileSync(path.join(resourcesPath, 'hdc/marker'), 'utf8'), 'fixture');
  const device = host.createDevice({ resourcesPath });
  assert.equal(device.validateKeyCode('KeyQ'), true);
  await assert.rejects(device.actions.tap({ x: 0, y: 0 }), { code: 'NO_ACTIVE_SESSION' });
  await device.close();
  const minimal = path.join(dir, 'usb');
  exportPlugins(minimal, [resource], { withoutTree: true });
  assert.deepEqual(fs.readdirSync(minimal), ['harmony-usb']);
});

test('standalone plugin export dereferences internal resource links and refuses links leaving the bundle', {
  skip: process.platform === 'win32',
}, t => {
  const { exportPlugins } = require(packager);
  const dir = temp(t);
  const resource = path.join(dir, 'runtime');
  fs.mkdirSync(resource);
  fs.writeFileSync(path.join(resource, 'file'), 'fixture');
  fs.symlinkSync('file', path.join(resource, 'link'));
  exportPlugins(path.join(dir, 'plugins'), [resource], {});
  assert.ok(fs.lstatSync(path.join(dir, 'plugins/harmony-usb/resources/runtime/link')).isFile());
  fs.writeFileSync(path.join(dir, 'outside'), 'fixture');
  fs.symlinkSync('../outside', path.join(resource, 'bad'));
  assert.throws(() => exportPlugins(path.join(dir, 'bad'), [resource], {}), /链接/);
});
