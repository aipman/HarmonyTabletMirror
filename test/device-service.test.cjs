'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDeviceService } = require('../desktop/device-service.cjs');
const { createMirrorApi } = require('../desktop/mirror-api.cjs');
const { createMcpTools } = require('../desktop/mcp-tools.cjs');

const screen = { width: 80, height: 40, physicalWidth: 160, physicalHeight: 80 };

function fixture(t, overrides = {}) {
  const events = [], video = [], touches = [], controls = [], restored = [];
  const device = createDeviceService({
    hdc: 'test-hdc', signingAssets: () => ({}),
    onEvent: (name, payload) => events.push([name, payload]),
  }, {
    listUsbDevices: async () => [{ id: 'tablet' }, { id: 'phone' }],
    UsbVideoSession: class {
      constructor(options) { this.options = options; video.push(options); }
      async start() { this.options.onHeader(screen); }
      async stop() { this.options.onEnd(); }
    },
    DeviceKeyboard: class {
      release() {}
      async flush() {}
    },
    TouchRecovery: class {
      input = { flush: async () => {}, push: (...args) => touches.push(args) };
      live = { send: async (...args) => touches.push(args) };
      async start() {}
      async stop() {}
    },
    KeepAwakeSession: class {
      constructor({ deviceId }) { this.id = deviceId; }
      async setEnabled() {}
      async stop() { restored.push(this.id); }
    },
    sendControl: async (...args) => { controls.push(args); },
    signAndInstall: async () => false,
    loginHuawei: async () => {},
    installHap: async () => {},
    ...overrides,
  });
  t.after(() => device.close());
  return { device, api: device.actions, events, video, touches, controls, restored };
}

test('switching devices shares the session and ignores stale UI events and late cancellation', async t => {
  const { device, api, events, touches, video, restored } = fixture(t);
  await api.connect('tablet', undefined, 7);
  await assert.rejects(api.connect('missing'));
  assert.equal(device.currentSession().attempt, 7);
  const request = new AbortController();
  const result = await api.connect('phone', request.signal);
  assert.equal(result.screen, screen);
  const { attempt } = device.currentSession();
  assert.ok(attempt < 0);
  const started = events.findIndex(([name]) => name === 'session-starting');
  assert.deepEqual(events[started]?.[1], { deviceId: 'phone', attempt });
  assert.ok(events.findIndex(([name, data]) => name === 'geometry' && data.attempt === attempt) > started);
  request.abort();
  await api.disconnect(7);
  video[0].onEnd(new Error('late'));
  api.touch(7, 'down', 1, 1);
  api.touch(attempt, 'down', 1, 1);
  assert.deepEqual(touches, [['down', 159, 79]]);
  assert.equal(device.currentSession().id, 'phone');
  assert.deepEqual(restored, ['tablet']);
});

test('aborting a pending connection stops its transport and permits a retry', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const { device, api } = fixture(t, {
    UsbVideoSession: class {
      constructor(options) { this.options = options; }
      async start() {
        if (this.options.deviceId === 'phone') return this.options.onHeader(screen);
        started.resolve();
        await pending.promise;
      }
      async stop() { pending.reject(new Error('stopped')); this.options.onEnd(); }
    },
  });
  const request = new AbortController();
  const connecting = api.connect('tablet', request.signal);
  await started.promise;
  await assert.rejects(api.connect('phone'));
  request.abort();
  await assert.rejects(connecting);
  assert.ok(!device.currentSession());
  assert.equal((await api.connect('phone')).connected, true);
});

test('cancelled gesture releases the pointer and input lock shared by all clients', async t => {
  const { device, api, touches, controls } = fixture(t);
  await api.connect('tablet', undefined, 3);
  const down = Promise.withResolvers();
  device.currentSession().touchRecovery.live.send = async (...args) => {
    touches.push(args);
    if (args[0] === 'down') down.resolve();
  };
  const request = new AbortController();
  const swipe = api.swipe({ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], durationMs: 1000 }, request.signal);
  await down.promise;
  await assert.rejects(api.tap({ x: 1, y: 1 }));
  api.touch(3, 'down', 1, 1);
  request.abort();
  await assert.rejects(swipe);
  assert.deepEqual(touches, [['down', 0, 0], ['up', 0, 0]]);
  await api.systemKey('home');
  await api.control(3, { kind: 'key', key: 'home' });
  assert.deepEqual(controls, Array(2).fill(['test-hdc', 'tablet', { kind: 'key', key: 'home' }, 160, 80, undefined]));
});

test('unexpected end racing with shutdown restores the device exactly once', async t => {
  const { device, api, video, restored, events } = fixture(t);
  await api.connect('tablet');
  video[0].onEnd(new Error('lost connection'));
  await Promise.all([device.close(), device.close()]);
  assert.ok(!device.currentSession());
  assert.deepEqual(restored, ['tablet']);
  assert.equal(events.filter(([name]) => name === 'ended').length, 1);
});

test('capture signing, uploaded HAPs and login share operation guards and shutdown cancels login', async t => {
  const started = Promise.withResolvers();
  const { device, api } = fixture(t, {
    loginHuawei: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(), { once: true });
      started.resolve(signal);
    }),
  });
  await api.connect('tablet');
  await assert.rejects(api.signInstallCapture('tablet'));
  assert.equal((await api.installHap('tablet', 'app.hap')).installed, true);
  await api.disconnect();
  assert.equal(await api.signInstallCapture('tablet'), false);
  const login = api.authorizeHuawei();
  const signal = await started.promise;
  await assert.rejects(api.signInstallCapture('tablet'));
  await assert.rejects(api.installHap('tablet', 'app.hap'));
  await device.close();
  await login;
  assert.equal(signal.aborted, true);
});

test('closing while choosing a signed capture file prevents a late installation', async t => {
  const file = Promise.withResolvers();
  const installAndLaunchCapture = t.mock.fn();
  const { device, api } = fixture(t, { installAndLaunchCapture });
  const selecting = api.installSignedCapture('tablet', () => file.promise);
  await assert.rejects(api.connect('tablet'));
  const closing = device.close();
  file.resolve('signed.hap');
  assert.equal(await selecting, false);
  await closing;
  await assert.rejects(api.installSignedCapture('tablet', 'signed.hap'));
  await assert.rejects(api.signInstallCapture('tablet'));
  await assert.rejects(api.installHap('tablet', 'app.hap'));
  await assert.rejects(api.authorizeHuawei());
  assert.equal(installAndLaunchCapture.mock.callCount(), 0);
});

test('MCP and a custom client see one device and cancelling MCP leaves the client connected', async t => {
  const { device, restored, controls } = fixture(t);
  const api = createMirrorApi({ device });
  t.after(() => api.close());
  const service = new AbortController();
  const tools = new Map(createMcpTools(api, {}, 'zh-CN', service.signal).map(tool => [tool.name, tool]));
  const request = new AbortController();
  await api.connect('tablet', undefined, 1);
  const listed = await tools.get('list_devices').handler();
  assert.equal(listed.structuredContent.activeDeviceId, 'tablet');
  const down = Promise.withResolvers();
  device.currentSession().touchRecovery.live.send = async phase => {
    if (phase === 'down') down.resolve();
  };
  const gesture = tools.get('long_press').handler({ x: 0.5, y: 0.5, durationMs: 600 }, { signal: request.signal });
  await down.promise;
  service.abort();
  assert.equal((await gesture).isError, true);
  assert.equal(request.signal.aborted, false);
  assert.equal((await tools.get('disconnect').handler()).isError, true);
  assert.equal((await api.listDevices()).activeDeviceId, 'tablet');
  await api.control(1, { kind: 'key', key: 'back' });
  assert.equal(controls.length, 1);
  await api.close();
  assert.deepEqual(restored, ['tablet']);
});

test('one exclusive input session spans verification and cannot tap after a rotation', async t => {
  const { api, device, touches, controls, video } = fixture(t);
  await api.connect('tablet', undefined, 15);
  const gate = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const verifying = device.withInput(async input => {
    await input.tap({ x: 1, y: 1 });
    sent.resolve();
    await gate.promise;
    await input.tap({ x: 0, y: 0 });
  });
  await sent.promise;
  await assert.rejects(api.systemKey('back'), { code: 'BUSY' });
  await api.control(15, { kind: 'key', key: 'back' });
  api.touch(15, 'down', 0, 1);
  assert.deepEqual(controls, []);
  video[0].onHeader({ ...screen, physicalWidth: 80, physicalHeight: 160 });
  gate.resolve();
  await assert.rejects(verifying, { code: 'SESSION_CHANGED' });
  assert.deepEqual(touches, [['down', 159, 79], ['up', 159, 79]]);
  await api.systemKey('back');
  assert.equal(controls.length, 1);
});

test('exclusive input forwards its deadline to compatibility HDC calls', async t => {
  const { api, device, controls } = fixture(t);
  await api.connect('tablet');
  device.currentSession().touchRecovery.live = null;
  const signal = AbortSignal.timeout(500);
  await device.withInput(input => input.tap({ x: 0.2, y: 0.3 }, signal));
  assert.equal(controls[0].at(-1), signal);
});
