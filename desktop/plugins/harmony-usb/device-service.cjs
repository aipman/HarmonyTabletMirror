'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { keyCodeFor } = require('./keyboard.cjs');
const { pixel, maxInputTextLength } = require('./control.cjs');

const defaults = {
  ...require('./transport.cjs'), ...require('./keep-awake.cjs'), ...require('./keyboard.cjs'),
  ...require('./sign-install.cjs'), ...require('./install.cjs'), ...require('./control.cjs'),
  ...require('./touch-recovery.cjs'), ...require('./live-touch.cjs'), ...require('./hdc-step.cjs'),
};

// Standalone USB installs do not depend on the host's view schemas or Zod.
function deviceError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Device state belongs to the host, never to a window or an MCP connection.
function createDeviceService({
  hdc, studio, clt, devEcoHdc, resourcesPath, onEvent: event = () => {},
  signingAssets, localProject, signingState, authorizeGeneration,
}, drivers = {}) {
  const {
    UsbVideoSession, DeviceKeyboard, TouchRecovery, LiveTouchSession, KeepAwakeSession,
    listUsbDevices, loginHuawei, signAndInstall, installAndLaunchCapture, installHap, sendControl, sendText, runHdcStep,
  } = { ...defaults, ...drivers };
  const listDevices = () => listUsbDevices(hdc);
  let active;
  let installation;
  let accountLogin;
  let browserAuth;
  let connecting = false;
  let remoteAttempt = 0;
  let closed = false;

  function ensureOpen() {
    if (closed) throw new Error('投屏连接已结束');
  }

  async function startSession(id, attempt) {
    if (active) throw new Error('已有 USB 投屏会话');
    if (installation) throw new Error('请等待采集应用安装结束');
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,159}$/.test(id) || !Number.isSafeInteger(attempt)) {
      throw new Error('请选择 USB 设备');
    }
    const current = { id, attempt, viewSessionId: randomUUID(), screen: null, session: null, closing: false, inputBusy: false };
    current.keyboard = new DeviceKeyboard({
      hdcPath: hdc, deviceId: id,
      onError: error => {
        if (active === current && !current.closing) {
          event('keyboard-error', { attempt, message: error.message });
        }
      },
    });
    active = current;
    try {
      const session = new UsbVideoSession({
        hdcPath: hdc,
        deviceId: id,
        onHeader(screen) {
          if (active !== current || current.closing) return;
          current.screen = screen;
          current.screenId = randomUUID();
          event('geometry', { attempt, screen });
          if (!current.keepAwake) {
            current.keepAwake = new KeepAwakeSession({
              hdcPath: hdc, deviceId: id,
              onState(state) {
                if (active === current && (!current.closing || state.status === 'restore_failed')) {
                  event('keep-awake-state', { attempt, ...state });
                }
              },
            });
            void current.keepAwake.setEnabled(true);
          }
          void startTouch(current);
        },
        onPacket(packet) {
          if (active === current && !current.closing) event(packet.audio ? 'audio' : 'video', { attempt, packet });
        },
        onEnd(error) {
          if (active !== current) return;
          if (current.closing) {
            current.cleanupError = error;
            return;
          }
          current.closing = true;
          current.shutdown = Promise.allSettled([
            stopTouch(current), stopKeyboard(current), current.keepAwake?.stop(),
          ]).then(results => {
            for (const result of results) {
              if (result.status === 'rejected') console.error(result.reason.message);
            }
            if (active === current) active = null;
            event('ended', { attempt, message: error?.message || '视频连接已结束' });
          });
        },
      });
      current.session = session;
      await session.start();
    } catch (error) {
      if (active === current) await disconnect(attempt).catch(failure => console.error(failure.message));
      throw error;
    }
  }

  async function authorizeHuawei() {
    ensureOpen();
    if (accountLogin || installation) throw new Error('请等待当前签名操作结束');
    browserAuth = new AbortController();
    accountLogin = loginHuawei({ studio, clt, resourcesPath, signal: browserAuth.signal });
    try {
      await accountLogin;
    } finally {
      accountLogin = null;
      browserAuth = null;
    }
  }

  async function signInstallCapture(id) {
    ensureOpen();
    if (active || installation || accountLogin) throw new Error('请结束当前操作后再安装');
    const assets = signingAssets();
    browserAuth = new AbortController();
    installation = signAndInstall({
      ...assets, hdc: devEcoHdc, studio, clt, resourcesPath, id, signal: browserAuth.signal,
      localProject, state: signingState,
      onProgress: text => event('install-progress', text),
      authorizeGeneration,
    });
    try {
      return await installation;
    } finally {
      installation = null;
      browserAuth = null;
    }
  }

  async function installSignedCapture(id, file) {
    ensureOpen();
    if (active || installation || accountLogin) throw new Error('请结束当前操作后再安装');
    installation = (async () => {
      const selected = typeof file === 'function' ? await file() : file;
      if (!selected || closed) return false;
      await installAndLaunchCapture(hdc, id, selected, {
        onProgress: text => event('install-progress', text),
      });
      return true;
    })();
    try {
      return await installation;
    } finally {
      installation = null;
    }
  }

  function startTouch(current) {
    const { id, attempt } = current;
    current.touchRecovery = new TouchRecovery({
      create: onDisconnect => new LiveTouchSession({ hdcPath: hdc, deviceId: id, studio, resourcesPath, onDisconnect }),
      onState: state => {
        if (active === current && !current.closing) event('touch-state', { attempt, ...state });
      },
    });
    return current.touchRecovery.start();
  }

  function stopTouch(current) {
    return current.touchRecovery?.stop();
  }

  async function retryTouch(attempt, confirmRestart) {
    const current = active;
    const recovery = current?.touchRecovery;
    const stalledDaemon = recovery?.stalledDaemon;
    function check() {
      if (!recovery || active !== current || current.closing || current.attempt !== attempt || current.inputBusy ||
          current.touchRecovery !== recovery || recovery.stalledDaemon !== stalledDaemon) {
        throw deviceError('SESSION_CHANGED', '触控服务状态已变化，请重试');
      }
    }
    check();
    if (stalledDaemon && typeof confirmRestart === 'function') {
      if (await confirmRestart() !== true) return false;
      check();
      await recovery.start(stalledDaemon);
    } else {
      await recovery.start();
    }
    return active === current && !current.closing && current.touchRecovery === recovery && !!recovery.live;
  }

  async function stopKeyboard(current) {
    if (!current) return;
    current.keyboardFocused = false;
    event('keyboard-focus', { attempt: current.attempt, focused: false });
    current.keyboard.release();
    await current.keyboard.flush();
  }

  function focusKeyboard(attempt, focused) {
    const current = active;
    if (!current?.screen || current.attempt !== attempt || current.closing || typeof focused !== 'boolean') return;
    current.keyboardFocused = focused;
    if (!focused) current.keyboard.release();
    event('keyboard-focus', { attempt, focused });
  }

  function keyboardInput(attempt, input) {
    const current = active;
    if (!current?.keyboardFocused || current.attempt !== attempt || current.inputBusy || current.closing) return;
    if (input?.type !== 'keydown' && input?.type !== 'keyup') return;
    if (input.type === 'keydown' && input.control === true && input.code === 'Escape') {
      void stopKeyboard(current).catch(error => console.error(error.message));
      event('keyboard-release-focus');
      return;
    }
    if (keyCodeFor(input.code) == null) return;
    if (input.type === 'keyup') current.keyboard.up(input.code);
    else return current.keyboard.down(input.code, input.repeat === true);
  }

  function touch(attempt, phase, x, y) {
    const current = active;
    if (!current?.touchRecovery?.input || current.attempt !== attempt || current.inputBusy || current.closing) return;
    if (![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return;
    return current.touchRecovery.input.push(phase, ...remotePoint(current.screen, { x, y }));
  }

  function disconnect(attempt) {
    const current = active;
    if (!current || (attempt !== undefined && current.attempt !== attempt)) return;
    if (!current.shutdown) {
      current.closing = true;
      current.shutdown = (async () => {
        try {
          const results = await Promise.allSettled([
            stopTouch(current), stopKeyboard(current), current.keepAwake?.stop(), current.session?.stop(),
          ]);
          const failure = results.find(result => result.status === 'rejected');
          if (failure) throw failure.reason;
          if (current.cleanupError) throw current.cleanupError;
        } finally {
          if (active === current) active = null;
        }
      })();
    }
    return current.shutdown;
  }

  function dispatchControl(current, action, signal) {
    const { physicalWidth, physicalHeight } = current.screen;
    return sendControl(hdc, current.id, action, physicalWidth, physicalHeight, signal);
  }

  async function control(attempt, action) {
    if (!active?.screen || active.closing || active.attempt !== attempt || active.inputBusy) return;
    return runInput(current => dispatchControl(current, action));
  }

  async function runInput(operation) {
    const current = active;
    if (!current?.screen || current.closing) throw deviceError('NO_ACTIVE_SESSION', '请先连接 USB 投屏并在设备上允许录屏');
    if (current.inputBusy || current.touchRecovery?.input?.pressed) {
      throw deviceError('BUSY', '设备正在处理其他输入，请稍后重试');
    }
    current.inputBusy = true;
    try {
      await Promise.all([current.touchRecovery?.input?.flush(), current.keyboard.flush()]);
      if (active !== current || current.closing) throw deviceError('SESSION_CHANGED', '投屏连接已断开');
      return await operation(current);
    } finally {
      current.inputBusy = false;
    }
  }

  // A sequence keeps this lock across observations and actions. Its input
  // methods expire when the sequence returns, disconnects or rotates.
  function withInput(operation) {
    const screenId = active?.screenId;
    return runInput(async current => {
      let held = true;
      const check = () => {
        if (!held || active !== current || current.closing || current.screenId !== screenId) {
          throw deviceError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
        }
      };
      async function perform(signal, send) {
        check();
        if (signal?.aborted) throw deviceError('CANCELLED', '设备操作已取消');
        const result = await send();
        check();
        return result;
      }
      const gesture = (points, durationMs, signal) =>
        perform(signal, () => remoteGesture(current, points, durationMs, signal, check));
      check();
      try {
        return await operation({
          check,
          tap: (point, signal) => gesture([point], 0, signal),
          longPress: ({ x, y, durationMs = 600 }, signal) => gesture([{ x, y }], durationMs, signal),
          swipe: ({ points, durationMs = 300 }, signal) => gesture(points, durationMs, signal),
          systemKey: (key, signal) => perform(signal, () => dispatchControl(current, { kind: 'key', key }, signal)),
          hdc: (args, signal) => perform(signal, () => runHdcStep(hdc, current.id, args, signal)),
        });
      } finally {
        held = false;
      }
    });
  }

  function remotePoint(screen, point) {
    return [
      pixel(point.x, screen.physicalWidth),
      pixel(point.y, screen.physicalHeight),
    ];
  }

  async function remoteGesture(current, points, durationMs, signal, check) {
    if (signal?.aborted) throw new Error('触控操作已取消');
    const live = current.touchRecovery?.live;
    if (!live) {
      if (points.length > 2) throw new Error('多点轨迹需要实时触控。请检查设备上的 UiTest 组件并重连');
      const [start, end] = points;
      const action = end
        ? { kind: 'swipe', x: start.x, y: start.y, endX: end.x, endY: end.y, duration: durationMs }
        : { kind: durationMs ? 'longPress' : 'tap', x: start.x, y: start.y };
      await dispatchControl(current, action, signal);
      return;
    }
    let last = remotePoint(current.screen, points[0]);
    try {
      await live.send('down', ...last);
      if (points.length === 1) {
        if (durationMs) await delay(durationMs, undefined, { signal });
        return;
      }
      const start = performance.now();
      const segmentMs = durationMs / (points.length - 1);
      const steps = Math.max(1, Math.ceil(segmentMs / 32));
      for (let index = 1; index < points.length; index++) {
        const from = points[index - 1];
        const to = points[index];
        for (let step = 1; step <= steps; step++) {
          const fraction = step / steps;
          const scheduled = start + segmentMs * (index - 1 + fraction);
          await delay(Math.max(0, scheduled - performance.now()), undefined, { signal });
          check();
          last = remotePoint(current.screen, {
            x: from.x + (to.x - from.x) * fraction,
            y: from.y + (to.y - from.y) * fraction,
          });
          await live.send('move', ...last);
        }
      }
    } finally {
      await live.send('up', ...last).catch(error => {
        if (!current.closing) throw error;
      });
    }
  }

  // Interactive callers reserve a positive attempt before the first video packet.
  // Other callers can select a device and receive the allocated attempt via events.
  async function connect(deviceId, signal, localAttempt) {
    signal?.throwIfAborted();
    ensureOpen();
    if (connecting) throw new Error('正在连接另一台设备，请稍后重试');
    const select = localAttempt === undefined;
    if (!select && (!Number.isSafeInteger(localAttempt) || localAttempt <= 0)) throw new Error('请选择 USB 设备');
    if (select && active?.id === deviceId && active.screen && !active.closing) {
      const current = active;
      if (!current.inputBusy && !current.touchRecovery?.live) {
        await retryTouch(current.attempt);
        signal?.throwIfAborted();
        if (active !== current || current.closing) throw new Error('投屏连接已结束');
      }
      return { deviceId, connected: true, screen: active.screen };
    }
    connecting = true;
    try {
      if (select) {
        const previous = active;
        const devices = await listDevices();
        signal?.throwIfAborted();
        ensureOpen();
        if (!devices.some(device => device.id === deviceId)) throw new Error('所选 USB 设备已断开或尚未授权');
        if (installation || (active && active !== previous)) throw new Error('请等待当前操作结束');
        if (active) {
          try {
            await disconnect(previous.attempt);
          } catch (error) {
            if ((await listDevices()).some(device => device.id === previous.id)) throw error;
          } finally {
            event('ended', { attempt: previous.attempt, message: '已断开上一台设备' });
          }
        }
      }
      signal?.throwIfAborted();
      ensureOpen();
      const attempt = select ? --remoteAttempt : localAttempt;
      const cancel = () => {
        void Promise.resolve(disconnect(attempt)).catch(error => console.error(error.message));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (select) event('session-starting', { deviceId, attempt });
        signal?.throwIfAborted();
        await startSession(deviceId, attempt);
        signal?.throwIfAborted();
        if (active?.attempt !== attempt || active.closing) throw new Error('投屏连接已结束');
        return { deviceId, connected: true, screen: active.screen };
      } catch (error) {
        if (select) event('ended', { attempt, message: error.message });
        throw error;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    } finally {
      connecting = false;
    }
  }

  const actions = {
    connect,
    async disconnect(requestedAttempt) {
      const attempt = requestedAttempt ?? active?.attempt;
      try {
        await disconnect(attempt);
      } finally {
        if (requestedAttempt === undefined && attempt !== undefined) event('ended', { attempt, message: '已断开' });
      }
      return { disconnected: true };
    },
    authorizeHuawei, signInstallCapture, installSignedCapture,
    control, focusKeyboard, keyboardInput, touch, retryTouch,
    releaseInput() {
      active?.touchRecovery?.input?.release();
      return stopKeyboard(active);
    },
    tap: (point, signal) => withInput(input => input.tap(point, signal)),
    longPress: (args, signal) => withInput(input => input.longPress(args, signal)),
    swipe: (args, signal) => withInput(input => input.swipe(args, signal)),
    keyboard: ({ keys, repeat = 1 }, signal) => runInput(async current => {
      for (let index = 0; index < repeat; index++) {
        if (active !== current || current.closing || signal?.aborted) throw new Error('键盘操作已取消');
        await current.keyboard.chord(keys);
      }
    }),
    inputText: ({ text }, signal) => runInput(current =>
      sendText(hdc, current.id, text, signal)),
    systemKey: (key, signal) => withInput(input => input.systemKey(key, signal)),
    async installHap(deviceId, file) {
      ensureOpen();
      if (installation || accountLogin) throw new Error('请等待当前安装或账号操作完成');
      installation = installHap(hdc, deviceId, file);
      try {
        await installation;
        return { deviceId, installed: true };
      } finally {
        installation = null;
      }
    },
  };

  async function close() {
    closed = true;
    browserAuth?.abort();
    const results = await Promise.allSettled([disconnect(), installation, accountLogin]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  return {
    actions, currentSession: () => active, listDevices, withInput, close,
    maxInputTextLength, validateKeyCode: code => keyCodeFor(code) !== null,
  };
}

module.exports = { createDeviceService };
