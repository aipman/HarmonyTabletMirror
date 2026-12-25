'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TouchRecovery } = require('../../../desktop/plugins/harmony-usb/touch-recovery.cjs');

function fixture({ initialFailures = 0, code, firstStopFails = false } = {}) {
  const events = [];
  const channels = [];
  let onReady;
  const ready = () => new Promise(resolve => { onReady = resolve; });
  const recovery = new TouchRecovery({
    wait: async () => {},
    create(disconnected) {
      const index = channels.length;
      const channel = {
        break: disconnected,
        async start() {
          events.push(['start', index]);
          if (index < initialFailures) throw Object.assign(new Error('启动失败'), { code });
        },
        async stop() {
          events.push(['stop', index]);
          if (index === 0 && firstStopFails) throw new Error('HDC 清理超时');
        },
        async send(...args) { events.push(args); },
      };
      channels.push(channel);
      return channel;
    },
    onState(update) {
      events.push(['ready', update.ready]);
      if (update.ready) onReady?.();
    },
  });
  return { recovery, events, channels, ready };
}

test('closes the old socket before reconnecting when an established channel breaks', async () => {
  const f = fixture();
  await f.recovery.start();
  const connectedAgain = f.ready();
  f.channels[0].break(new Error('socket closed'));
  assert.equal(f.recovery.live, null);
  await connectedAgain;
  assert.deepEqual(f.events, [
    ['ready', false], ['start', 0], ['ready', true],
    ['ready', false], ['stop', 0], ['start', 1], ['ready', true],
  ]);
  assert.equal(f.recovery.live, f.channels[1]);
  f.channels[0].break(new Error('stale socket'));
  assert.equal(f.recovery.live, f.channels[1]);
  await f.recovery.stop();
  assert.equal(f.recovery.live, null);
  assert.deepEqual(f.events.at(-1), ['stop', 1]);
});

test('retries transient opening failures after disposing each old session', async () => {
  const f = fixture({ initialFailures: 2 });
  await f.recovery.start();
  assert.equal(f.recovery.live, f.channels[2]);
  assert.deepEqual(f.events.filter(([phase]) => phase !== 'ready'),
    [['start', 0], ['stop', 0], ['start', 1], ['stop', 1], ['start', 2]]);
  await f.recovery.stop();
});

test('tries a fresh channel when the closed session reports a cleanup failure', async () => {
  const f = fixture({ firstStopFails: true });
  await f.recovery.start();
  const connectedAgain = f.ready();
  f.channels[0].break();
  await connectedAgain;
  assert.equal(f.recovery.live, f.channels[1]);
  await f.recovery.stop();
});

test('stops trying for a missing assistant that cannot be provisioned', async () => {
  const f = fixture({ initialFailures: 4, code: 'TOUCH_AGENT_UNAVAILABLE' });
  await f.recovery.start();
  assert.equal(f.channels.length, 1);
  assert.equal(f.recovery.live, null);
});

test('only the last failure can authorize one restart on the first attempt of the next retry', async () => {
  const daemon = { pid: '234', start: '456' };
  const stalled = Object.assign(new Error('服务卡住'), { stalledDaemon: daemon });
  const unavailable = new Error('未连接');
  const starts = [], states = [];
  const failures = [stalled, unavailable, unavailable];
  const recovery = new TouchRecovery({
    wait: async () => {},
    create: () => ({
      async start(...args) {
        starts.push(args);
        if (failures.length) throw failures.shift();
      },
      async stop() {},
    }),
    onState: state => states.push(state),
  });
  await recovery.start();
  assert.deepEqual(states.at(-1), { ready: false, message: '未连接' });
  assert.equal(recovery.stalledDaemon, undefined);
  failures.push(stalled, stalled, stalled);
  await recovery.start();
  assert.deepEqual(states.at(-1), { ready: false, message: '服务卡住', canRestart: true });
  assert.equal(recovery.stalledDaemon, daemon);
  assert.ok(starts.every(args => !args.length));
  starts.length = 0;

  const replacement = { ...daemon };
  const nextError = Object.assign(new Error('新的故障'), { stalledDaemon: replacement });
  failures.push(nextError, nextError, nextError);
  const retry = recovery.start(daemon);
  assert.equal(recovery.stalledDaemon, undefined);
  await retry;
  assert.equal(recovery.stalledDaemon, replacement);
  await recovery.start(daemon);
  assert.deepEqual(starts, [[daemon], [], [], []]);
  assert.deepEqual(states.at(-1), { ready: true });
  assert.equal(states.filter(state => Object.hasOwn(state, 'canRestart')).length, 2);
  await recovery.stop();
});

test('stopping during a retry cancels the delay and does not open another device socket', async () => {
  let startCount = 0;
  let entered;
  const enteredWait = new Promise(resolve => { entered = resolve; });
  const recovery = new TouchRecovery({
    create: () => ({
      async start() { startCount++; throw new Error('not ready'); },
      async stop() {},
    }),
    onState() {},
    wait: async (_ms, { signal }) => {
      entered();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const opening = recovery.start();
  await enteredWait;
  await recovery.stop();
  await opening;
  assert.equal(startCount, 1);
});
