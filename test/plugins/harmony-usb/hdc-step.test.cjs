'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runHdcStep } = require('../../../desktop/plugins/harmony-usb/hdc-step.cjs');

const start = { command: 'start_app', bundleName: 'com.example.demo', abilityName: 'EntryAbility' };
const query = { command: 'device_model' };

test('HDC steps compile a closed command set for the selected USB target and bound the response', async () => {
  const signal = AbortSignal.timeout(5000);
  for (const [args, command, text] of [
    [start, ['aa', 'start', '-b', start.bundleName, '-a', start.abilityName], 'start ability successfully.'],
    [{ command: 'stop_app', bundleName: start.bundleName }, ['aa', 'force-stop', start.bundleName], 'force stop process successfully.'],
    [{ command: 'list_apps' }, ['bm', 'dump', '-a'], 'com.example.failed\n'.repeat(350)],
    [query, ['param', 'get', 'const.product.model'], 'Phone'],
  ]) {
    const receipt = await runHdcStep('fake-hdc', 'phone', args, signal, async (binary, argv, options) => {
      assert.equal(binary, 'fake-hdc');
      assert.deepEqual(argv, ['-t', 'phone', 'shell', ...command]);
      assert.ok(options.timeout > 0 && options.timeout <= 15000);
      assert.ok(options.maxBuffer > 4096 && options.maxBuffer <= 1024 * 1024);
      assert.equal(options.signal, signal);
      assert.ok(!options.shell);
      return { stdout: text + '\n', stderr: '' };
    });
    assert.deepEqual(receipt, { output: text.trim().slice(0, 4096), truncated: text.trim().length > 4096 });
  }
});

test('HDC steps reject unscoped commands, unexpected keys and invalid identifiers before execution', async () => {
  let calls = 0;
  const run = async () => { ++calls; };
  for (const args of [
    undefined, null, {}, ['list_apps'], { command: 'shell' }, { command: 'constructor' },
    { ...query, deviceId: 'other' }, { ...query, args: [] }, { ...start, shell: true },
    { ...start, abilityName: 'Entry;exit' }, { ...start, abilityName: ' Entry' },
    { ...start, bundleName: '-t' }, { ...start, bundleName: 'a'.repeat(201) },
    { ...start, bundleName: '../example' }, { ...start, bundleName: 'a\nb' },
    { command: 'stop_app', bundleName: '' }, { command: 'start_app', bundleName: 'example' },
  ]) await assert.rejects(runHdcStep('hdc', 'phone', args, undefined, run), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(runHdcStep('hdc', '-t other', query, undefined, run), /设备/);
  await assert.rejects(runHdcStep('hdc', 'phone', query, AbortSignal.abort(), run), { code: 'CANCELLED' });
  assert.equal(calls, 0);
});

test('HDC steps distinguish cancellation and timeouts, reject device-side errors and omit raw diagnostics', async () => {
  const pending = new AbortController();
  for (const [args, code, run, signal] of [
    [query, 'HDC_FAILED', async () => ({ stdout: '[Fail] secret', stderr: '' })],
    [query, 'HDC_FAILED', async () => ({ stdout: '', stderr: 'permission denied' })],
    [start, 'HDC_FAILED', async () => ({ stdout: 'error: ability not found', stderr: '' })],
    [start, 'HDC_FAILED', async () => ({ stdout: '', stderr: '' })],
    [start, 'HDC_FAILED', async () => ({ stdout: 'start ability successfully.', stderr: '[Error] secret' })],
    [{ command: 'stop_app', bundleName: start.bundleName }, 'HDC_FAILED', async () => ({ stdout: '', stderr: '' })],
    [query, 'HDC_FAILED', async () => { throw Error('secret'); }],
    [query, 'HDC_TIMEOUT', async () => { throw Object.assign(Error('secret'), { killed: true }); }],
    [query, 'CANCELLED', async () => { pending.abort(); throw Error('secret'); }, pending.signal],
  ]) await assert.rejects(runHdcStep('hdc', 'phone', args, signal, run), error => {
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});
