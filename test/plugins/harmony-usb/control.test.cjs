const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { sendControl } = require('../../../desktop/plugins/harmony-usb/control.cjs');
const { launchWithNode } = require('./node-fixture.cjs');

async function fakeHdc(t, { stdout = '', stderr = '', status = 0 } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tablet-control-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'fake-hdc');
  const receipt = path.join(directory, 'arguments.json');
  await fs.writeFile(executable, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2)));
    process.stdout.write(${JSON.stringify(stdout)});
    process.stderr.write(${JSON.stringify(stderr)});
    process.exitCode = ${status};
  `, { mode: 0o700 });
  launchWithNode(t, executable);
  return { executable, receipt };
}

async function capturedArguments(receipt) {
  return JSON.parse(await fs.readFile(receipt, 'utf8'));
}

const prefix = ['-t', 'TEST-USB', 'shell', 'uitest', 'uiInput'];

test('a cancelled compatibility tap cannot launch HDC', async t => {
  const { executable, receipt } = await fakeHdc(t);
  await assert.rejects(sendControl(executable, 'TEST-USB', { kind: 'tap', x: 0.5, y: 0.5 },
    100, 100, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(fs.access(receipt), { code: 'ENOENT' });
});

test('maps taps and long presses to the physical display, including its edges', async (t) => {
  const { executable, receipt } = await fakeHdc(t);
  await sendControl(executable, 'TEST-USB', { kind: 'tap', x: 1, y: 0 }, 2880, 1920);
  assert.deepEqual(await capturedArguments(receipt), [...prefix, 'click', '2879', '0']);

  await sendControl(executable, 'TEST-USB', { kind: 'longPress', x: 0.5, y: 0.5 }, 2880, 1920);
  assert.deepEqual(await capturedArguments(receipt), [...prefix, 'longClick', '1440', '960']);
});

test('maps swipe duration to the documented range in physical pixels per second', async (t) => {
  const { executable, receipt } = await fakeHdc(t);
  const swipe = { kind: 'swipe', x: 0, y: 0, endX: 1, endY: 0, duration: 200 };
  await sendControl(executable, 'TEST-USB', swipe, 1001, 600);
  assert.deepEqual(await capturedArguments(receipt), [...prefix, 'swipe', '0', '0', '1000', '0', '5000']);

  await sendControl(executable, 'TEST-USB', { ...swipe, duration: 1 }, 1001, 600);
  assert.deepEqual(await capturedArguments(receipt), [...prefix, 'swipe', '0', '0', '1000', '0', '40000']);

  await sendControl(executable, 'TEST-USB', { ...swipe, endX: 0.1, duration: 1000 }, 1001, 600);
  assert.deepEqual(await capturedArguments(receipt), [...prefix, 'swipe', '0', '0', '100', '0', '200']);
});

test('uses UiTest aliases or documented HarmonyOS keycodes for system keys', async (t) => {
  const { executable, receipt } = await fakeHdc(t);
  const mappings = {
    back: 'Back', home: 'Home', volumeUp: '16', volumeDown: '17', power: 'Power'
  };
  for (const [key, expected] of Object.entries(mappings)) {
    await sendControl(executable, 'TEST-USB', { kind: 'key', key }, 2880, 1920);
    assert.deepEqual(await capturedArguments(receipt), [...prefix, 'keyEvent', expected]);
  }
});

test('opens recent tasks with a bottom-edge swipe and hold sized to the display', async (t) => {
  const { executable, receipt } = await fakeHdc(t);
  const action = { kind: 'key', key: 'recent' };
  await sendControl(executable, 'TEST-USB', action, 2880, 1920);
  assert.deepEqual(await capturedArguments(receipt),
    ['-t', 'TEST-USB', 'shell', 'uinput', '-T', '-m', '1440', '1918', '1440', '1459', '-k', '650', '380']);
  await sendControl(executable, 'TEST-USB', action, 1920, 2880);
  assert.deepEqual(await capturedArguments(receipt),
    ['-t', 'TEST-USB', 'shell', 'uinput', '-T', '-m', '960', '2878', '960', '2189', '-k', '650', '380']);
  await assert.rejects(sendControl(executable, 'TEST-USB', action, 2880, 0), /分辨率/);
});

test('rejects invalid gestures, keys, dimensions and shell metacharacters before starting HDC', async (t) => {
  const { executable, receipt } = await fakeHdc(t);
  await assert.rejects(sendControl(executable, 'TEST-USB', { kind: 'tap', x: 1.5, y: 0 }, 2880, 1920), /坐标/);
  await assert.rejects(sendControl(executable, 'TEST-USB', { kind: 'tap', x: 0, y: NaN }, 2880, 1920), /坐标/);
  await assert.rejects(sendControl(executable, 'TEST-USB', { kind: 'tap', x: 0, y: 0 }, 0, 1920), /分辨率/);
  await assert.rejects(sendControl(executable, 'TEST-USB', { kind: 'key', key: 'constructor' }, 2880, 1920), /按键/);
  await assert.rejects(sendControl(executable, 'TEST-USB; echo X', { kind: 'key', key: 'back' }, 2880, 1920), /设备/);
  await assert.rejects(fs.access(receipt), { code: 'ENOENT' });
});

test('reports HDC and UiTest failures even when their exit status is zero', async (t) => {
  const issue = '[Fail]Not match target founded, check connect-key please';
  const hdc = await fakeHdc(t, { stdout: issue });
  await assert.rejects(sendControl(hdc.executable, 'TEST-USB', { kind: 'key', key: 'back' }, 2880, 1920),
    /Not match target/);
  const uitest = await fakeHdc(t, { stderr: 'Error: failed to inject touch event' });
  await assert.rejects(sendControl(uitest.executable, 'TEST-USB', { kind: 'tap', x: 0, y: 0 }, 2880, 1920),
    /failed to inject/);
});
