'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, screen: desktopScreen } = require('electron');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { networkInterfaces } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { listUsbDevices, UsbVideoSession } = require('./transport.cjs');
const { loginHuawei, signAndInstall } = require('./sign-install.cjs');
const { installAndLaunchCapture, installHap } = require('./install.cjs');
const { TouchRecovery } = require('./touch-recovery.cjs');
const { LiveTouchSession } = require('./live-touch.cjs');
const { minimumWindow, mirrorBounds } = require('./window-fit.cjs');
const { sendControl, sendText } = require('./control.cjs');
const { DeviceKeyboard, keyCodeFor } = require('./keyboard.cjs');
const { devEcoPaths } = require('./host-tools.cjs');
const { chooseLocale, translator } = require('./i18n.js');

const resourcesPath = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../dist');
const { studio, clt, devEcoHdc, hdc } = devEcoPaths({ resourcesPath });
let window;
let active;
let installation;
let accountLogin;
let browserAuth;
let quitting = false;
let mcp;
let mcpChange;
let mcpConnecting = false;
let mcpPreference = { host: '127.0.0.1', port: 38765 };
let remoteAttempt = 0;
let locale = 'en';
let t = translator(locale);
let viewService;
let viewCli;
let activityLog;
const handlers = new Map();

// Reuse the previous app's signing and account state after changing its display name.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const legacyPath = path.join(app.getPath('appData'), '鸿蒙平板投屏');
  if (existsSync(legacyPath)) app.setPath('userData', legacyPath);
}

function event(name, payload) {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send(name, payload);
  }
}

function isTrusted(request) {
  return window && request.sender === window.webContents && request.senderFrame === window.webContents.mainFrame;
}

function activity() {
  activityLog ??= require('./activity-log.cjs').createActivityLog({
    file: path.join(app.getPath('userData'), 'activity.json'),
    onChange: entry => event('activity-changed', entry),
  });
  return activityLog;
}

function traceDesktop(name, handler, args) {
  if (['version', 'mcp-config', 'activity-list'].includes(name)) return handler(...args);
  const command = name === 'view-call' ? args[0] : name === 'control' ? args[1]?.kind ?? name : name;
  return activity().run('desktop', '', command, () => handler(...args));
}

function handle(name, handler) {
  handlers.set(name, handler);
  ipcMain.handle(name, (request, ...args) => {
    if (!isTrusted(request)) {
      throw new Error('无效的客户端请求');
    }
    return traceDesktop(name, handler, args);
  });
}

handle('version', () => app.getVersion());
handle('activity-list', () => activity().list());

handle('devices', () => listUsbDevices(hdc));

handle('connect', async (id, attempt) => {
  if (active) throw new Error('已有 USB 投屏会话');
  if (installation) throw new Error('请等待采集应用安装结束');
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,159}$/.test(id) || !Number.isSafeInteger(attempt)) {
    throw new Error('请选择 USB 设备');
  }
  const current = { id, attempt, viewSessionId: randomUUID(), screen: null, session: null, closing: false, controlling: false };
  current.keyboard = new DeviceKeyboard({
    hdcPath: hdc, deviceId: id,
    onError: error => {
      if (active === current && !current.closing) {
        activity().record({ id: randomUUID(), source: 'desktop', command: 'keyboard', status: 'failed', result: error });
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
        if (window && !window.isDestroyed() && !window.isFullScreen() && !window.isMaximized()) {
          const bounds = window.getBounds();
          const monitor = desktopScreen.getDisplayMatching(bounds);
          window.setBounds(mirrorBounds(bounds, monitor.workArea, screen.physicalWidth, screen.physicalHeight));
        }
        event('geometry', { attempt, screen });
        void startTouch(current);
      },
      onPacket(packet) {
        if (active === current && !current.closing) event('video', { attempt, packet });
      },
      onEnd(error) {
        if (active !== current) return;
        if (current.closing) {
          current.cleanupError = error;
          return;
        }
        current.closing = true;
        current.shutdown = Promise.allSettled([stopTouch(current), stopKeyboard(current)]).then(results => {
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
    if (active === current && !current.closing) active = null;
    throw error;
  }
});

function signingAssets() {
  const assets = app.isPackaged
    ? path.join(process.resourcesPath, 'signing-assets')
    : path.join(__dirname, '../dist/signing-assets');
  const input = path.join(assets, 'capture-unsigned.hap');
  const template = path.join(assets, 'signing-project');
  if (!existsSync(input) || !existsSync(path.join(template, 'build-profile.json5'))) {
    throw new Error('缺少内置 HAP 或签名工程。开发模式请先执行 npm run prepare:signing。');
  }
  return { input, template };
}

async function confirmGeneration() {
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: t('为当前设备申请华为调试签名？'),
    detail: t('DevEco CLI 可能替换该华为团队此前由 CLI 生成的同名调试证书。这可能影响仍在使用该证书的其他调试包。宜和团队确认后继续。'),
    buttons: [t('生成调试签名'), t('取消')],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

handle('huawei-login', async () => {
  if (accountLogin || installation) throw new Error('请等待当前签名操作结束');
  browserAuth = new AbortController();
  accountLogin = loginHuawei({ studio, clt, resourcesPath, signal: browserAuth.signal });
  try {
    await accountLogin;
  } finally {
    accountLogin = null;
    browserAuth = null;
  }
});

handle('install', async id => {
  if (active || installation || accountLogin) throw new Error('请结束当前操作后再安装');
  const assets = signingAssets();
  browserAuth = new AbortController();
  installation = signAndInstall({
    ...assets, hdc: devEcoHdc, studio, clt, resourcesPath, id, signal: browserAuth.signal,
    localProject: process.env.DEVECO_SIGNING_PROJECT || (!app.isPackaged ? path.join(__dirname, '../device') : undefined),
    state: path.join(app.getPath('userData'), 'capture-signing'),
    onProgress: text => event('install-progress', text),
    authorizeGeneration: confirmGeneration,
  });
  try {
    return await installation;
  } finally {
    installation = null;
    browserAuth = null;
  }
});

handle('install-signed', async id => {
  if (active || installation || accountLogin) throw new Error('请结束当前操作后再安装');
  installation = (async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择已签名的投屏采集应用'),
      buttonLabel: t('安装到设备'),
      properties: ['openFile'],
      filters: [{ name: t('鸿蒙应用安装包'), extensions: ['hap'] }],
    });
    if (result.canceled) return false;
    await installAndLaunchCapture(hdc, id, result.filePaths[0], {
      onProgress: text => event('install-progress', text),
    });
    return true;
  })();
  try {
    return await installation;
  } finally {
    installation = null;
  }
});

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

async function stopKeyboard(current) {
  if (!current) return;
  current.keyboardFocused = false;
  if (window && !window.isDestroyed()) window.webContents.setIgnoreMenuShortcuts(false);
  current.keyboard.release();
  await current.keyboard.flush();
}

ipcMain.on('keyboard-focus', (request, attempt, focused) => {
  const current = active;
  if (!isTrusted(request) || current?.attempt !== attempt || current.closing ||
      !current.screen || typeof focused !== 'boolean') return;
  current.keyboardFocused = focused && window.isFocused();
  if (!current.keyboardFocused) current.keyboard.release();
  window.webContents.setIgnoreMenuShortcuts(current.keyboardFocused);
});

ipcMain.on('keyboard-input', (request, attempt, input) => {
  const current = active;
  if (!isTrusted(request) || current?.attempt !== attempt || !current.keyboardFocused ||
      current.agentInput || current.closing || !window.isFocused()) return;
  if (input?.type !== 'keydown' && input?.type !== 'keyup') return;
  if (input.type === 'keydown' && input.control === true && input.code === 'Escape') {
    void stopKeyboard(current).catch(error => console.error(error.message));
    event('keyboard-release-focus');
    return;
  }
  if (keyCodeFor(input.code) == null) return;
  if (input.type === 'keyup') current.keyboard.up(input.code);
  else if (current.keyboard.down(input.code, input.repeat === true)) {
    activity().record({ id: randomUUID(), source: 'desktop', command: 'keyboard', status: 'completed', result: { status: 'queued' } });
  }
});

ipcMain.on('touch', (request, attempt, phase, x, y) => {
  const current = active;
  if (!isTrusted(request) || current?.attempt !== attempt || current.agentInput || current.closing || !current.touchRecovery?.input) return;
  if (![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return;
  const { physicalWidth, physicalHeight } = current.screen;
  const sent = current.touchRecovery.input.push(phase, Math.round(x * (physicalWidth - 1)), Math.round(y * (physicalHeight - 1)));
  if (sent && phase === 'up') {
    activity().record({ id: randomUUID(), source: 'desktop', command: 'touch', status: 'completed', result: { status: 'queued' } });
  }
});

function disconnect(attempt) {
  const current = active;
  if (!current || (attempt !== undefined && current.attempt !== attempt)) return;
  if (!current.shutdown) {
    current.closing = true;
    current.shutdown = (async () => {
      try {
        const results = await Promise.allSettled([stopTouch(current), stopKeyboard(current), current.session?.stop()]);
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
handle('disconnect', disconnect);

handle('control', async (attempt, action) => {
  const current = active;
  if (!current?.screen || current.closing || current.attempt !== attempt || current.controlling || current.agentInput) return;
  current.controlling = true;
  try {
    await Promise.all([current.touchRecovery?.input?.flush(), current.keyboard.flush()]);
    if (current.closing) return;
    const { physicalWidth, physicalHeight } = current.screen;
    await sendControl(hdc, current.id, action, physicalWidth, physicalHeight);
  } finally {
    current.controlling = false;
  }
});

function networkOptions() {
  const output = [{ address: '127.0.0.1', label: t('本机回环 · 127.0.0.1') }];
  const seen = new Set([output[0].address]);
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const item of addresses || []) {
      if (item.internal || item.family !== 'IPv4' || seen.has(item.address)) continue;
      output.push({ address: item.address, label: `${name} · ${item.address}` });
      seen.add(item.address);
    }
  }
  return output;
}

function mcpConfig() {
  return {
    networks: networkOptions(),
    enabled: !!mcp,
    host: mcp?.server.host || mcpPreference.host,
    port: mcp?.server.port || mcpPreference.port,
  };
}

function activeInput() {
  if (!active?.screen || active.closing) throw new Error('请先连接 USB 投屏并在设备上允许录屏');
  if (active.agentInput || active.controlling || active.touchRecovery?.input?.pressed) {
    throw new Error('设备正在处理其他输入，请稍后重试');
  }
  return active;
}

async function runAgentInput(operation) {
  const current = activeInput();
  current.agentInput = true;
  try {
    await Promise.all([current.touchRecovery?.input?.flush(), current.keyboard.flush()]);
    if (active !== current || current.closing) throw new Error('投屏连接已断开');
    return await operation(current);
  } finally {
    current.agentInput = false;
  }
}

function remotePoint(screen, point) {
  return [
    Math.round(point.x * (screen.physicalWidth - 1)),
    Math.round(point.y * (screen.physicalHeight - 1)),
  ];
}

async function remoteGesture(current, points, durationMs, signal) {
  if (signal.aborted) throw new Error('触控操作已取消');
  const live = current.touchRecovery?.live;
  if (!live) {
    if (points.length > 2) throw new Error('多点轨迹需要实时触控。请检查设备上的 UiTest 组件并重连');
    const [start, end] = points;
    const action = end
      ? { kind: 'swipe', x: start.x, y: start.y, endX: end.x, endY: end.y, duration: durationMs }
      : { kind: durationMs ? 'longPress' : 'tap', x: start.x, y: start.y };
    await sendControl(hdc, current.id, action, current.screen.physicalWidth, current.screen.physicalHeight);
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
        if (active !== current || current.closing) throw new Error('投屏连接已断开');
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

async function captureActive(request, signal) {
  const current = active;
  if (!current?.screen || current.closing || !window || window.isDestroyed()) {
    throw Object.assign(new Error('请先连接投屏'), { code: 'NO_ACTIVE_SESSION' });
  }
  const screenId = current.screenId;
  const result = await require('./capture.cjs').requestCapture(window.webContents, request, { signal });
  if (active !== current || current.closing || current.screenId !== screenId || result.attempt !== current.attempt) {
    throw Object.assign(new Error('投屏会话或画面方向已变化，请重新识别'), { code: 'SESSION_CHANGED' });
  }
  return { ...result, frameId: current.viewSessionId + ':' + result.frameId.split(':').at(-1),
    grayscale: request.grayscale === true, sessionId: current.viewSessionId, screenId };
}

function visualViews() {
  viewService ??= require('./view-service.cjs').createViewService({
    file: path.join(app.getPath('userData'), 'visual-views.sqlite'),
    legacyFile: path.join(app.getPath('userData'), 'visual-views.json'),
    onChanged: change => event('view-library-changed', change),
    onRecognized: result => event('view-recognized', result),
    capture: signal => captureActive({ kind: 'pixels' }, signal),
    isCurrent: frame => active && !active.closing && active.viewSessionId === frame.sessionId && active.screenId === frame.screenId,
  });
  return viewService;
}

handle('view-call', (name, args) => visualViews().call(name, args));
async function captureViewReference(signal, preview) {
  const timeout = AbortSignal.timeout(8000);
  const frame = await captureActive({ kind: 'frame', quality: 'original' }, signal ? AbortSignal.any([timeout, signal]) : timeout);
  const frameRef = visualViews().holdFrame(frame);
  return { frameRef, width: frame.width, height: frame.height,
    ...(preview ? { url: 'data:image/png;base64,' + frame.data.toString('base64') } : {}) };
}
handle('view-capture', () => captureViewReference(undefined, true));

function mcpActions(serviceSignal) {
  const signalFor = request => request ? AbortSignal.any([serviceSignal, request]) : serviceSignal;
  return {
    listDevices: async () => ({ devices: await listUsbDevices(hdc), activeDeviceId: active?.id ?? null }),
    async connect(deviceId, requestSignal) {
      const signal = signalFor(requestSignal);
      signal.throwIfAborted();
      if (mcpConnecting) throw new Error('正在连接另一台设备，请稍后重试');
      if (active?.id === deviceId && !active.closing) return { deviceId, connected: true, screen: active.screen };
      mcpConnecting = true;
      try {
        const previous = active;
        const devices = await listUsbDevices(hdc);
        signal.throwIfAborted();
        if (!devices.some(device => device.id === deviceId)) throw new Error('所选 USB 设备已断开或尚未授权');
        if (installation || (active && active !== previous)) throw new Error('请等待当前操作结束');
        if (active) {
          try {
            await disconnect(previous.attempt);
          } catch (error) {
            if ((await listUsbDevices(hdc)).some(device => device.id === previous.id)) throw error;
          } finally {
            event('ended', { attempt: previous.attempt, message: '已断开上一台设备' });
          }
        }
        signal.throwIfAborted();
        if (active || installation) throw new Error('请等待当前操作结束');
        const attempt = --remoteAttempt;
        const cancel = () => {
          void Promise.resolve(disconnect(attempt)).catch(error => console.error(error.message));
        };
        signal.addEventListener('abort', cancel, { once: true });
        event('mcp-session', { deviceId, attempt });
        try {
          await handlers.get('connect')(deviceId, attempt);
          signal.throwIfAborted();
          if (active?.attempt !== attempt || active.closing) throw new Error('投屏连接已结束');
          return { deviceId, connected: true, screen: active.screen };
        } catch (error) {
          event('ended', { attempt, message: error.message });
          throw error;
        } finally {
          signal.removeEventListener('abort', cancel);
        }
      } finally {
        mcpConnecting = false;
      }
    },
    async disconnect() {
      const attempt = active?.attempt;
      try {
        await disconnect(attempt);
      } finally {
        if (attempt !== undefined) event('ended', { attempt, message: '已断开' });
      }
      return { disconnected: true };
    },
    capture: (request, requestSignal) => captureActive(request, signalFor(requestSignal)),
    view: (name, args, { signal, readFrame }) => visualViews().call(name, args, { readFrame, signal: signalFor(signal) }),
    tap: (point, requestSignal) => runAgentInput(current => remoteGesture(current, [point], 0, signalFor(requestSignal))),
    longPress: ({ x, y, durationMs }, requestSignal) => runAgentInput(current =>
      remoteGesture(current, [{ x, y }], durationMs, signalFor(requestSignal))),
    swipe: ({ points, durationMs }, requestSignal) => runAgentInput(current =>
      remoteGesture(current, points, durationMs, signalFor(requestSignal))),
    keyboard: ({ keys, repeat }, requestSignal) => runAgentInput(async current => {
      const signal = signalFor(requestSignal);
      for (let index = 0; index < repeat; index++) {
        if (active !== current || current.closing || signal.aborted) throw new Error('键盘操作已取消');
        await current.keyboard.chord(keys);
      }
    }),
    inputText: ({ text }, requestSignal) => runAgentInput(current =>
      sendText(hdc, current.id, text, signalFor(requestSignal))),
    systemKey: key => runAgentInput(current => sendControl(
      hdc, current.id, { kind: 'key', key }, current.screen.physicalWidth, current.screen.physicalHeight,
    )),
    async installHap(deviceId, file) {
      if (installation || accountLogin) throw new Error('请等待当前安装或账号操作完成');
      installation = installHap(hdc, deviceId, file);
      try {
        await installation;
        return { deviceId, installed: true };
      } finally {
        installation = null;
      }
    },
    signInstallCapture: deviceId => handlers.get('install')(deviceId),
    authorizeHuawei: () => handlers.get('huawei-login')(),
  };
}

async function configureMcp({ enabled, host, port }) {
  if (enabled && (!networkOptions().some(item => item.address === host) ||
      !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('请选择本机网卡，并输入 1–65535 的端口');
  }
  if (mcp && enabled && mcp.server.host === host && mcp.server.port === port) return mcpConfig();
  const previous = mcp;
  if (enabled) {
    const controller = new AbortController();
    const { startMcpServer } = require('./mcp-server.cjs');
    const { createMcpTools } = require('./mcp-tools.cjs');
    const server = await startMcpServer({
      host, port, tools: artifacts => createMcpTools(mcpActions(controller.signal), artifacts, locale),
      onActivity: entry => activity().record({ ...entry, actor: entry.agent, source: 'mcp' }),
    });
    mcp = { server, controller };
    mcpPreference = { host, port };
  } else {
    mcp = null;
  }
  if (previous) {
    previous.controller.abort();
    await previous.server.close();
  }
  return mcpConfig();
}

handle('mcp-config', mcpConfig);
handle('mcp-change', async config => {
  if (mcpChange) throw new Error('正在调整 MCP 服务');
  mcpChange = configureMcp(config);
  try {
    return await mcpChange;
  } finally {
    mcpChange = null;
  }
});
handle('mcp-copy', () => {
  if (!mcp) throw new Error('请先启用 MCP 服务');
  const { url, token } = mcp.server;
  const settings = JSON.stringify({
    mcpServers: { harmony_device: { type: 'http', url, headers: { Authorization: 'Bearer ' + token } } },
  }, null, 2);
  clipboard.writeText([
    t('请把下面的 Streamable HTTP MCP 服务接入当前 Agent 客户端。若配置格式不同，请保留同一个 URL 和 Authorization 请求头。'),
    settings,
    t('连接后先调用 help 查看用法，再调用 download_skill 下载 SKILL.md 并读取。只操作我明确选定的 USB 鸿蒙设备。'),
    t('接入配置中的 Bearer 令牌允许控制设备和读取画面，请仅在这个 Agent 客户端使用。'),
  ].join('\n\n'));
});

app.whenReady().then(() => {
  locale = chooseLocale(app.getPreferredSystemLanguages());
  t = translator(locale);
  viewCli = require('./view-cli-server.cjs').startViewCli({
    directory: app.getPath('userData'),
    call: (name, args, context) => activity().run('cli', '', name, () => visualViews().call(name, args, context)),
    capture: signal => activity().run('cli', '', 'capture_view_reference', () => captureViewReference(signal, false)),
  }).catch(error => {
    console.error('View CLI unavailable:', error.code || error.message);
  });
  window = new BrowserWindow({
    title: t('鸿蒙高性能投屏') + ' ' + app.getVersion(),
    width: 1100,
    height: 810,
    minWidth: minimumWindow.width,
    minHeight: minimumWindow.height,
    backgroundColor: '#101316',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: [`--hmt-locale=${locale}`],
    },
  });
  if (process.platform === 'win32') window.removeMenu();
  window.on('page-title-updated', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => {
    void stopKeyboard(active).catch(error => console.error(error.message));
  });
  window.loadFile(path.join(__dirname, 'index.html'));
  window.on('blur', () => {
    active?.touchRecovery?.input?.release();
    void stopKeyboard(active).catch(error => console.error(error.message));
  });
  window.on('closed', () => {
    window = null;
    app.quit();
  });
});

app.on('before-quit', event => {
  if (quitting || (!active && !installation && !accountLogin && !mcp && !mcpChange && !viewService && !viewCli && !activityLog)) return;
  event.preventDefault();
  quitting = true;
  browserAuth?.abort();
  const closeMcp = async () => {
    await mcpChange?.catch(() => {});
    await configureMcp({ enabled: false });
  };
  const closeViewCli = viewCli?.then(server => server?.close());
  Promise.allSettled([disconnect(), installation, accountLogin, closeMcp(), closeViewCli, viewService?.close()]).then(async results => {
    for (const result of results) {
      if (result.status === 'rejected') console.error(result.reason.message);
    }
    await activityLog?.close();
    app.quit();
  });
});
