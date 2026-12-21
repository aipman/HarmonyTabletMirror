'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { devEcoPaths, missingSigningJavaModules } = require('../../../desktop/plugins/harmony-usb/host-tools.cjs');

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

test('prefers the macOS HDC and libusb shipped with the app over DevEco Studio', () => {
  const resourcesPath = '/Applications/投屏.app/Contents/Resources';
  const packaged = resourcesPath + '/hdc/hdc';
  const sdk = '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc';
  const dylib = resourcesPath + '/hdc/libusb_shared.dylib';
  const files = new Set([packaged, dylib, sdk]);
  const options = { platform: 'darwin', env: {}, resourcesPath, exists: file => files.has(file) };
  assert.equal(devEcoPaths(options).hdc, packaged);
  assert.equal(devEcoPaths(options).devEcoHdc, packaged);
  files.delete(dylib);
  assert.equal(devEcoPaths(options).hdc, sdk);
});

test('selects a bundled signing runtime when present without requiring DEVECO_HOME', () => {
  const resourcesPath = 'D:\\投屏\\resources';
  const portable = resourcesPath + '\\deveco-runtime';
  const marker = portable + '\\product-info.json';
  const options = { platform: 'win32', resourcesPath, env: {}, exists: file => file === marker };
  assert.equal(devEcoPaths(options).studio, portable);
});

test('recognizes the native Command Line Tools layout in the Windows package', () => {
  const resourcesPath = 'D:\\投屏\\resources';
  const clt = resourcesPath + '\\deveco-runtime';
  const hdc = clt + '\\sdk\\default\\openharmony\\toolchains\\hdc.exe';
  const files = new Set([clt + '\\version.txt', hdc]);
  const options = { platform: 'win32', resourcesPath, env: {}, exists: file => files.has(file) };
  assert.equal(devEcoPaths(options).clt, clt);
  assert.equal(devEcoPaths(options).hdc, hdc);
  assert.equal(devEcoPaths({ ...options, env: { DEVECO_HOME: 'D:\\Studio' } }).clt, undefined);
});

test('rejects a Java image that can start the signer but cannot generate a key pair', () => {
  const trimmed = 'JAVA_VERSION="21"\r\nMODULES="java.base java.compiler java.management java.naming java.rmi java.scripting java.sql jdk.compiler jdk.crypto.ec jdk.unsupported"\r\n';
  assert.deepEqual(missingSigningJavaModules(trimmed, true), ['java.desktop']);
  const complete = trimmed.replace('jdk.compiler', 'java.desktop jdk.compiler');
  assert.deepEqual(missingSigningJavaModules(complete, true), []);
  assert.deepEqual(missingSigningJavaModules(complete.replace(' jdk.compiler', ''), false), []);
  assert.deepEqual(missingSigningJavaModules(complete.replace('java.rmi ', '').replace('jdk.unsupported', ''), true),
    ['java.rmi', 'jdk.unsupported']);
});
