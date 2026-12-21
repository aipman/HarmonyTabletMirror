'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { KeepAwakeSession } = require('../../../desktop/plugins/harmony-usb/keep-awake.cjs');

const hour = 3_600_000;
const inspect = 'hidumper -s PowerManagerService -a -s';
const restore = 'power-shell timeout -r';
const override = ms => 'power-shell timeout -o ' + ms;

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const device = { timeout: 120000, ...options };
  const commands = [];
  const states = [];
  async function run(hdcPath, args) {
    assert.equal(hdcPath, 'test-hdc');
    assert.deepEqual(args.slice(0, 3), ['-t', 'selected-usb', 'shell']);
    const command = args.slice(3).join(' ');
    commands.push(command);
    if (command === inspect) {
      if (device.disconnected) throw new Error('USB unavailable');
      return device.dump ?? ('ScreenOffTime: Timeout=' + device.timeout + 'ms' +
        (device.override === undefined ? '' : ', OverrideTimeout=' + device.override + 'ms'));
    }
    if (command === restore) {
      if (!device.refuseRestore) delete device.override;
      return 'Restore screen off time';
    }
    assert.match(command, /^power-shell timeout -o \d+$/);
    const ms = Number(args.at(-1));
    if (device.pending) await device.pending;
    if (!device.refuse) device.override = ms;
    if (device.loseConnection) device.disconnected = true;
    return 'Override screen off time to ' + ms;
  }
  const session = new KeepAwakeSession({
    hdcPath: 'test-hdc', deviceId: 'selected-usb', onState: state => states.push(state),
  }, { run });
  const advance = async () => {
    t.mock.timers.tick(hour / 2);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { session, states, commands, device, advance };
}

test('holds the selected device without simulated input, extends for idle sessions and restores once', async t => {
  const { session, commands, device, states, advance } = fixture(t);
  assert.deepEqual(await session.setEnabled(true), { enabled: true, status: 'enabled', timeoutMs: hour });
  assert.deepEqual(commands, [inspect, override(hour), inspect]);
  await advance();
  assert.equal(device.override, 1.5 * hour);
  assert.equal(states.at(-1).timeoutMs, 1.5 * hour);
  await session.setEnabled(false);
  assert.equal(states.at(-1).status, 'disabled');
  assert.equal(device.override, undefined);
  const count = commands.length;
  await advance();
  assert.equal(commands.length, count);
  await session.setEnabled(true);
  await Promise.all([session.stop(), session.stop()]);
  assert.equal(device.override, undefined);
  assert.equal(commands.filter(item => item === restore).length, 2);
  assert.ok(commands.every(item => item === inspect || item.startsWith('power-shell timeout ')));
});

test('does not shorten long native timeouts or take ownership of an existing override', async t => {
  const { session, commands, device, advance } = fixture(t, { timeout: 2 * hour });
  assert.equal((await session.setEnabled(true)).status, 'preserved');
  await advance();
  device.override = hour;
  await session.setEnabled(true);
  await session.setEnabled(false);
  device.override = 12000;
  assert.equal((await session.setEnabled(true)).status, 'unavailable');
  await session.stop();
  assert.equal(device.override, 12000);
  assert.ok(commands.every(command => command === inspect));
});

test('honors another writer replacing or removing the timeout, including on disconnect', async t => {
  const { session, commands, device, advance } = fixture(t);
  await session.setEnabled(true);
  device.override = 456000;
  await advance();
  assert.equal(device.override, 456000);
  delete device.override;
  await advance();
  assert.equal(device.override, undefined);
  await session.setEnabled(true);
  device.override = 900000;
  await session.stop();
  assert.equal(device.override, 900000);
  assert.ok(!commands.includes(restore));
});

test('falls back safely for unsupported dumps, refused writes and restore failures', async t => {
  const { session, commands, device } = fixture(t);
  for (const dump of ['permission denied', 'ScreenOffTime: Timeout=-1ms', 'ScreenOffTime: Timeout=120000ms OverrideTimeout=?']) {
    device.dump = dump;
    assert.equal((await session.setEnabled(true)).status, 'unavailable');
  }
  assert.ok(commands.every(command => command === inspect));
  delete device.dump;
  device.refuse = true;
  assert.equal((await session.setEnabled(true)).status, 'unavailable');
  device.refuse = false;
  await session.setEnabled(true);
  device.refuseRestore = true;
  assert.equal((await session.setEnabled(false)).status, 'restore_failed');
  device.refuseRestore = false;
  await session.stop();
  assert.equal(device.override, undefined);
});

test('disconnect waits for an in-flight override and releases it without restarting timers', async t => {
  const { session, commands, device, advance } = fixture(t);
  let complete;
  device.pending = new Promise(resolve => { complete = resolve; });
  const enabling = session.setEnabled(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(commands.includes(override(hour)));
  const stopping = session.stop();
  complete();
  await Promise.all([enabling, stopping]);
  assert.equal(device.override, undefined);
  const count = commands.length;
  await advance();
  assert.equal(commands.length, count);
});

test('a failed renewal retains ownership of the earlier confirmed timeout for shutdown', async t => {
  const { session, device, advance, states } = fixture(t);
  await session.setEnabled(true);
  device.refuse = true;
  await advance();
  assert.equal(states.at(-1).status, 'unavailable');
  assert.equal(device.override, hour);
  await session.stop();
  assert.equal(device.override, undefined);
});

test('a native timeout increased during a session takes precedence over our shorter setting', async t => {
  const { session, device, advance, states } = fixture(t);
  await session.setEnabled(true);
  device.timeout = 3 * hour;
  device.refuseRestore = true;
  await advance();
  assert.equal(states.at(-1).status, 'restore_failed');
  device.refuseRestore = false;
  assert.equal((await session.setEnabled(true)).status, 'preserved');
  assert.equal(device.override, undefined);
  await session.stop();
  assert.equal(device.timeout, 3 * hour);
});

test('tries to restore an acknowledged write even after a readback failure', async t => {
  const { session, device } = fixture(t, { loseConnection: true });
  assert.equal((await session.setEnabled(true)).status, 'unavailable');
  assert.equal(device.override, hour);
  device.disconnected = false;
  await session.stop();
  assert.equal(device.override, undefined);
});
