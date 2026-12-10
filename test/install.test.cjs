const assert = require('node:assert/strict');
const { test } = require('node:test');
const { installCapture, captureBundle } = require('../desktop/install.cjs');

const hap = '/tmp/capture debug.hap';

function fixture({ bundle = captureBundle, result = 'App install path:/tmp/capture debug.hap, queuesize:0, msg:install bundle successfully.\nAppMod finish', usb = true } = {}) {
  const commands = [];
  const run = async (file, args) => {
    commands.push([file, ...args]);
    if (file === '/usr/bin/unzip') {
      return { stdout: JSON.stringify({ app: { bundleName: bundle }, module: { name: 'entry' } }) };
    }
    return { stdout: result };
  };
  const list = async () => usb ? [{ id: 'USB-1' }] : [];
  return { commands, run, list };
}

test('installs the selected capture HAP on the exact authorized USB tablet', async () => {
  const dependencies = fixture();
  await installCapture('hdc', 'USB-1', hap, dependencies);
  assert.deepEqual(dependencies.commands[1], ['hdc', '-t', 'USB-1', 'install', '-r', hap]);
});

test('rejects a different package before handing it to HDC', async () => {
  const dependencies = fixture({ bundle: 'com.another.application' });
  await assert.rejects(installCapture('hdc', 'USB-1', hap, dependencies), /投屏采集应用/);
  assert.equal(dependencies.commands.length, 1);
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
