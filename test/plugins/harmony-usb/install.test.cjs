const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { installCapture, installAndLaunchCapture, captureBundle } = require('../../../desktop/plugins/harmony-usb/install.cjs');
const { windowsSystemTool } = require('../../../desktop/plugins/harmony-usb/host-tools.cjs');

const hap = '/tmp/capture debug.hap';
const unpacker = process.platform === 'win32' ? windowsSystemTool('tar.exe') : '/usr/bin/unzip';

function fixture({ bundle = captureBundle, result = 'App install path:/tmp/capture debug.hap, queuesize:0, msg:install bundle successfully.\nAppMod finish', usb = true, launch = 'start ability successfully.' } = {}) {
  const commands = [];
  const run = async (file, args) => {
    commands.push([file, ...args]);
    if (file === unpacker) {
      return { stdout: JSON.stringify({ app: { bundleName: bundle }, module: { name: 'entry' } }) };
    }
    return { stdout: args[2] === 'shell' ? launch : result };
  };
  const list = async () => usb ? [{ id: 'USB-1' }] : [];
  return { commands, run, list };
}

test('the installer and the HarmonyOS capture project agree on the application identity', () => {
  const manifest = JSON.parse(readFileSync(require.resolve('../../../device/AppScope/app.json5'), 'utf8'));
  assert.equal(captureBundle, 'com.vibetesting.capture');
  assert.equal(manifest.app.bundleName, captureBundle);
});

test('installs the selected capture HAP on the exact authorized USB tablet', async () => {
  const dependencies = fixture();
  await installCapture('hdc', 'USB-1', hap, dependencies);
  assert.deepEqual(dependencies.commands[0], [unpacker, process.platform === 'win32' ? '-xOf' : '-p', hap, 'module.json']);
  assert.deepEqual(dependencies.commands[1], ['hdc', '-t', 'USB-1', 'install', '-r', hap]);
});

test('rejects the legacy capture package and unrelated packages before handing them to HDC', async () => {
  for (const bundle of ['com.harmonytabletmirror.capture', 'com.another.application']) {
    const dependencies = fixture({ bundle });
    await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), /氛围测试采集端.*com\.vibetesting\.capture/);
    assert.equal(dependencies.commands.length, 1);
  }
});

test('refuses unsigned build artifacts and reports a signing failure from HDC', async () => {
  const dependencies = fixture({ result: '[Fail] install sign verify failed' });
  await assert.rejects(installCapture('hdc', 'USB-1', '/tmp/entry-default-unsigned.hap', dependencies), /签名/);
  assert.equal(dependencies.commands.length, 0);
  await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), /签名/);
});

test('refuses a device that disappeared or is connected over TCP', async () => {
  const dependencies = fixture({ usb: false });
  await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), /USB/);
  assert.ok(dependencies.commands.every(([file]) => file !== 'hdc'));
});

test('reports unsupported device types separately from signing failures', async () => {
  const dependencies = fixture({
    result: '[Info]App install path:/tmp/capture-signed.hap msg:error: failed to install bundle. code:9568413 error: check syscap filed and device type is not supported.\nAppMod finish',
  });
  await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), error => {
    assert.match(error.message, /设备类型/);
    assert.doesNotMatch(error.message, /签名校验失败/);
    return true;
  });
});

test('does not classify a signed filename as the reason for an unrelated failure', async () => {
  const dependencies = fixture({
    result: '[Info]App install path:/tmp/capture-signed.hap msg:error: insufficient storage space.\nAppMod finish',
  });
  await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), /HDC 未确认安装成功.*insufficient storage/);
});


test('opens the capture ability on the same USB target after installation is confirmed', async () => {
  const dependencies = fixture();
  const progress = [];
  await installAndLaunchCapture('hdc', 'USB-1', hap, {
    ...dependencies, onProgress: message => progress.push(message),
  });
  assert.deepEqual(dependencies.commands.slice(1), [
    ['hdc', '-t', 'USB-1', 'install', '-r', hap],
    ['hdc', '-t', 'USB-1', 'shell', 'aa', 'start', '-b', captureBundle, '-a', 'EntryAbility'],
  ]);
  assert.equal(progress.length, 1);
  assert.match(progress[0], /已安装.*打开/);
});

test('leaves the capture ability stopped when installation fails', async () => {
  const dependencies = fixture({ result: '[Fail] install sign verify failed' });
  await assert.rejects(installAndLaunchCapture('hdc', 'USB-1', hap, dependencies), /签名校验失败/);
  assert.equal(dependencies.commands.length, 2);
});

test('reports launch failure as an already installed capture application', async () => {
  const dependencies = fixture({ launch: 'error: failed to start ability.' });
  await assert.rejects(installAndLaunchCapture('hdc', 'USB-1', hap, dependencies), error => {
    assert.equal(error.code, 'CAPTURE_LAUNCH_FAILED');
    assert.match(error.message, /应用已安装.*未能自动打开/);
    assert.match(error.message, /failed to start ability/);
    return true;
  });
});

test('keeps the completed installation when the USB device disconnects before launch', async () => {
  const dependencies = fixture();
  let scans = 0;
  dependencies.list = async () => scans++ === 0 ? [{ id: 'USB-1' }] : [{ id: 'USB-2' }];
  await assert.rejects(installAndLaunchCapture('hdc', 'USB-1', hap, dependencies), error => {
    assert.equal(error.code, 'CAPTURE_LAUNCH_FAILED');
    assert.match(error.message, /已安装.*USB/);
    return true;
  });
  assert.equal(dependencies.commands.length, 2);
});

test('reports device lock after installation without surfacing misleading developer-mode advice', async () => {
  const dependencies = fixture({
    launch: 'error: failed to start ability. Error Code:10106102 The device screen is locked. Try turning off developer mode.',
  });
  await assert.rejects(installAndLaunchCapture('hdc', 'USB-1', hap, dependencies), error => {
    assert.match(error.message, /已安装.*请解锁设备/);
    assert.doesNotMatch(error.message, /turning off developer mode/);
    return error.code === 'CAPTURE_LAUNCH_FAILED';
  });
});

test('the staged HAP installer accepts another application while retaining the selected USB target', async () => {
  const { installHap } = require('../../../desktop/plugins/harmony-usb/install.cjs');
  const dependencies = fixture({ bundle: 'com.example.anotherapp' });
  await installHap('hdc', 'USB-1', hap, dependencies);
  assert.deepEqual(dependencies.commands.at(-1), ['hdc', '-t', 'USB-1', 'install', '-r', hap]);
});
