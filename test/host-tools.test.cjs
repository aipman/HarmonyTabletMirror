'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { devEcoPaths } = require('../desktop/host-tools.cjs');

test('discovers the Windows SDK HDC without losing the explicit HDC override', () => {
  const studio = 'C:\\Program Files\\Huawei\\DevEco Studio';
  const bundled = studio + '\\sdk\\default\\openharmony\\toolchains\\hdc.exe';
  const options = {
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    exists: file => file === bundled || file === studio + '\\sdk\\default',
  };
  assert.deepEqual(devEcoPaths(options), { studio, devEcoHdc: bundled, hdc: bundled });
  options.env.HDC_PATH = 'D:\\SDK Tools\\hdc.exe';
  assert.equal(devEcoPaths(options).hdc, options.env.HDC_PATH);
});

test('uses Windows PATH when no SDK HDC is present and honors a custom IDE directory', () => {
  const studio = 'D:\\Huawei Tools\\DevEco Studio';
  const resolved = devEcoPaths({ platform: 'win32', env: { DEVECO_HOME: studio }, exists: () => false });
  assert.equal(resolved.studio, studio);
  assert.equal(resolved.hdc, 'hdc.exe');
});

test('uses the HDC and USB DLL shipped with the Windows app when the SDK is absent', () => {
  const resourcesPath = 'D:\\投屏客户端\\resources';
  const binary = resourcesPath + '\\hdc\\hdc.exe';
  const dll = resourcesPath + '\\hdc\\libusb_shared.dll';
  const files = new Set([binary, dll]);
  const options = { platform: 'win32', env: {}, resourcesPath, exists: file => files.has(file) };
  assert.equal(devEcoPaths(options).hdc, binary);
  assert.equal(devEcoPaths(options).devEcoHdc, binary);
  assert.equal(devEcoPaths({ ...options, env: { HDC_PATH: 'D:\\SDK\\hdc.exe' } }).hdc, 'D:\\SDK\\hdc.exe');

  files.delete(dll);
  assert.equal(devEcoPaths(options).hdc, 'hdc.exe');
});
