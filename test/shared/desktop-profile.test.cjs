'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chooseProfile } = require('../../desktop/shared/profile.cjs');
const { name, productName, executableName } = require('../../package.json');
const { translator } = require('../../desktop/shared/i18n.js');

test('desktop and CLI keep legacy profiles without moving or merging user files', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hmt-profiles-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(chooseProfile(base), path.join(base, productName));
  fs.mkdirSync(path.join(base, productName));
  for (const name of ['帧控台', '鸿蒙高性能投屏', '鸿蒙平板投屏']) {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    assert.equal(chooseProfile(base), dir);
  }
});

test('desktop branding, translations and launchers agree with the packaged executable', () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
  assert.equal(name, 'vibe-testing');
  assert.equal(productName, '氛围测试');
  assert.equal(translator('en')(productName), 'Vibe Testing');
  assert.equal(executableName, 'VibeTesting');
  assert.ok(read('scripts/package-desktop.cjs').includes("appBundleId: 'com.vibetesting.mac'"));
  assert.ok(read('desktop/renderer/index.html').includes('<title>' + productName + '</title>'));
  assert.ok(read('scripts/hmt-view').includes('/MacOS/' + executableName));
  assert.ok(read('scripts/hmt-view.cmd').includes(executableName + '.exe'));
});
