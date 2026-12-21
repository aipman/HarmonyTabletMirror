const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DeviceKeyboard, keyCodeFor } = require('../../../desktop/plugins/harmony-usb/keyboard.cjs');

const hdcPath = '/fake/hdc';
const deviceId = 'TEST_USB';
const prefix = ['-t', deviceId, 'shell', 'uinput'];

function fixture(result = async () => ({ stdout: '', stderr: '' })) {
  const calls = [];
  const errors = [];
  const keyboard = new DeviceKeyboard({ hdcPath, deviceId, onError: error => errors.push(error.message) }, {
    run: async (executable, args) => {
      assert.equal(executable, hdcPath);
      assert.deepEqual(args.slice(0, prefix.length), prefix);
      const command = args.slice(prefix.length);
      calls.push(command);
      return result(command);
    },
  });
  return { keyboard, calls, errors };
}

test('maps DOM physical keys to HarmonyOS input keycodes', () => {
  for (const [key, code] of Object.entries({
    KeyA: 2017, KeyZ: 2042, Digit0: 2000, Digit9: 2009, ArrowUp: 2012,
    Backspace: 2055, Delete: 2071, ShiftRight: 2048, ControlLeft: 2072,
    MetaRight: 2077, Escape: 2070, Home: 2081, F12: 2101, NumpadEnter: 2119,
    Numpad7: 2110, NumpadDecimal: 2117, IntlBackslash: 2602,
  })) {
    assert.equal(keyCodeFor(key), code);
  }
  for (const key of ['a', 'F01', 'F25', 'KeyA; reboot', 'constructor', null]) {
    assert.equal(keyCodeFor(key), null);
  }
});

test('keeps physical modifier state and injects a chord in one closed device command', async () => {
  const { keyboard, calls, errors } = fixture();
  keyboard.down('ShiftLeft');
  keyboard.down('ControlRight');
  keyboard.down('KeyA');
  keyboard.up('KeyA');
  keyboard.up('ControlRight');
  keyboard.down('KeyZ');
  keyboard.up('ShiftLeft');
  keyboard.up('KeyZ');
  await keyboard.flush();
  assert.deepEqual(calls, [
    ['-K', '-d', '2047', '-d', '2073', '-d', '2017', '-u', '2017', '-u', '2073', '-u', '2047'],
    ['-K', '-d', '2047', '-d', '2042', '-u', '2042', '-u', '2047'],
  ]);
  assert.deepEqual(errors, []);
});

test('suppresses duplicate downs and accepts host auto-repeat while a key remains pressed', async () => {
  const { keyboard, calls } = fixture();
  assert.equal(keyboard.up('ArrowRight'), false);
  assert.equal(keyboard.down('unsupported'), false);
  assert.equal(keyboard.down('ArrowRight', true), false);
  assert.equal(keyboard.down('ArrowRight'), true);
  assert.equal(keyboard.down('ArrowRight'), false);
  assert.equal(keyboard.down('ArrowRight', true), true);
  assert.equal(keyboard.up('ArrowRight'), true);
  assert.equal(keyboard.down('ArrowRight', true), false);
  await keyboard.flush();
  assert.deepEqual(calls, [
    ['-K', '-d', '2015', '-u', '2015'],
    ['-K', '-d', '2015', '-u', '2015'],
  ]);
});

test('releases host modifier state and drops pending input on blur', async () => {
  let finish;
  let started;
  const waitForFirst = new Promise(resolve => { started = resolve; });
  const { keyboard, calls } = fixture(async () => {
    if (!finish) {
      await new Promise(resolve => {
        finish = resolve;
        started();
      });
    }
    return { stdout: '', stderr: '' };
  });
  keyboard.down('AltRight');
  keyboard.down('KeyA');
  keyboard.down('ArrowRight');
  await waitForFirst;
  keyboard.release();
  assert.equal(keyboard.up('AltRight'), false);
  keyboard.down('KeyZ');
  finish();
  await keyboard.flush();
  assert.deepEqual(calls, [
    ['-K', '-d', '2046', '-d', '2017', '-u', '2017', '-u', '2046'],
    ['-K', '-d', '2042', '-u', '2042'],
  ]);
});

test('reports HDC failures printed on successful exit and continues sending later keys', async () => {
  const { keyboard, calls, errors } = fixture(async command => command.includes('2017')
    ? { stdout: '[Fail] Device unavailable', stderr: '' }
    : { stdout: '', stderr: '' });
  keyboard.down('KeyA');
  keyboard.up('KeyA');
  keyboard.down('KeyZ');
  await keyboard.flush();
  assert.deepEqual(calls, [
    ['-K', '-d', '2017', '-u', '2017'],
    ['-K', '-d', '2042', '-u', '2042'],
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Device unavailable/);
});

test('bounds queued repeat presses and accepts new input after refocusing', async () => {
  let finish;
  let started;
  const waitForFirst = new Promise(resolve => { started = resolve; });
  const { keyboard, calls } = fixture(async () => {
    if (!finish) {
      await new Promise(resolve => {
        finish = resolve;
        started();
      });
    }
    return { stdout: '', stderr: '' };
  });
  keyboard.down('KeyA');
  await waitForFirst;
  const repeats = Array.from({ length: 40 }, () => keyboard.down('KeyA', true));
  assert.equal(repeats.filter(Boolean).length, 31);
  keyboard.release();
  const acceptedAfterRefocus = keyboard.down('KeyZ');
  finish();
  await keyboard.flush();
  assert.equal(acceptedAfterRefocus, true);
  assert.deepEqual(calls, [['-K', '-d', '2017', '-u', '2017'], ['-K', '-d', '2042', '-u', '2042']]);
});
