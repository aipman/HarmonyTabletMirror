'use strict';

const { app, BrowserWindow, dialog, ipcMain, screen: desktopScreen } = require('electron');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { listUsbDevices, UsbVideoSession } = require('./transport.cjs');
const { loginHuawei, signAndInstall } = require('./sign-install.cjs');
const { installAndLaunchCapture } = require('./install.cjs');
const { TouchInput } = require('./touch-input.cjs');
const { LiveTouchSession } = require('./live-touch.cjs');
const { minimumWindow, mirrorBounds } = require('./window-fit.cjs');
const { sendControl } = require('./control.cjs');
const { DeviceKeyboard, keyCodeFor } = require('./keyboard.cjs');

const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';
const devEcoHdc = path.join(studio, 'sdk/default/openharmony/toolchains/hdc');
const hdc = process.env.HDC_PATH || (existsSync(devEcoHdc) ? devEcoHdc : 'hdc');
let window;
let active;
let installation;
let accountLogin;
let browserAuth;
let quitting = false;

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

function handle(name, handler) {
  ipcMain.handle(name, (request, ...args) => {
    if (!isTrusted(request)) {
      throw new Error('无效的客户端请求');
    }
    return handler(...args);
  });
}

handle('version', () => app.getVersion());

handle('devices', () => listUsbDevices(hdc));

handle('connect', async (id, attempt) => {
  if (active) throw new Error('已有 USB 投屏会话');
  if (installation) throw new Error('请等待采集应用安装结束');
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,159}$/.test(id) || !Number.isSafeInteger(attempt)) {
    throw new Error('请选择 USB 设备');
  }
  const current = { id, attempt, screen: null, session: null, closing: false, controlling: false };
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
        void Promise.allSettled([stopTouch(current), stopKeyboard(current)]).then(results => {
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
    message: '为当前设备申请华为调试签名？',
    detail: 'DevEco CLI 可能替换该华为团队此前由 CLI 生成的同名调试证书。这可能影响仍在使用该证书的其他调试包。宜和团队确认后继续。',
    buttons: ['生成调试签名', '取消'],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

handle('huawei-login', async () => {
  if (accountLogin || installation) throw new Error('请等待当前签名操作结束');
  browserAuth = new AbortController();
  accountLogin = loginHuawei({ studio, signal: browserAuth.signal });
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
    ...assets, hdc: devEcoHdc, studio, id, signal: browserAuth.signal,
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
      title: '选择已签名的投屏采集应用',
      buttonLabel: '安装到设备',
      properties: ['openFile'],
      filters: [{ name: '鸿蒙应用安装包', extensions: ['hap'] }],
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

async function startTouch(current) {
  const { id, attempt } = current;
  const live = new LiveTouchSession({ hdcPath: hdc, deviceId: id });
  current.live = live;
  try {
    await live.start();
    if (active !== current || current.closing) return;
    current.touch = new TouchInput(
      (phase, x, y) => live.send(phase, x, y),
      error => {
        event('touch-state', { attempt, ready: false, message: error.message });
        void stopTouch(current).catch(failure => console.error(failure.message));
      },
    );
    event('touch-state', { attempt, ready: true });
  } catch (error) {
    if (active === current && !current.closing) {
      event('touch-state', { attempt, ready: false, message: error.message });
    }
    await stopTouch(current).catch(failure => console.error(failure.message));
  }
}

function stopTouch(current) {
  if (!current.touchStop) {
    current.touchStop = (async () => {
      current.touch?.release();
      await current.touch?.flush();
      await current.live?.stop();
    })();
  }
  return current.touchStop;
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
      current.closing || !window.isFocused()) return;
  if (input?.type !== 'keydown' && input?.type !== 'keyup') return;
  if (input.type === 'keydown' && input.control === true && input.code === 'Escape') {
    void stopKeyboard(current).catch(error => console.error(error.message));
    event('keyboard-release-focus');
    return;
  }
  if (keyCodeFor(input.code) == null) return;
  if (input.type === 'keyup') current.keyboard.up(input.code);
  else current.keyboard.down(input.code, input.repeat === true);
});

ipcMain.on('touch', (request, attempt, phase, x, y) => {
  const current = active;
  if (!isTrusted(request) || current?.attempt !== attempt || current.closing || !current.touch) return;
  if (![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return;
  const { physicalWidth, physicalHeight } = current.screen;
  current.touch.push(phase, Math.round(x * (physicalWidth - 1)), Math.round(y * (physicalHeight - 1)));
});

async function disconnect(attempt) {
  const current = active;
  if (!current || (attempt !== undefined && current.attempt !== attempt)) return;
  current.closing = true;
  try {
    const results = await Promise.allSettled([stopTouch(current), stopKeyboard(current), current.session?.stop()]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (current.cleanupError) throw current.cleanupError;
  } finally {
    if (active === current) active = null;
  }
}
handle('disconnect', disconnect);

handle('control', async (attempt, action) => {
  const current = active;
  if (!current?.screen || current.closing || current.attempt !== attempt || current.controlling) return;
  current.controlling = true;
  try {
    await Promise.all([current.touch?.flush(), current.keyboard.flush()]);
    if (current.closing) return;
    const { physicalWidth, physicalHeight } = current.screen;
    await sendControl(hdc, current.id, action, physicalWidth, physicalHeight);
  } finally {
    current.controlling = false;
  }
});

app.whenReady().then(() => {
  window = new BrowserWindow({
    title: '鸿蒙高性能投屏 ' + app.getVersion(),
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
    },
  });
  window.on('page-title-updated', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => {
    void stopKeyboard(active).catch(error => console.error(error.message));
  });
  window.loadFile(path.join(__dirname, 'index.html'));
  window.on('blur', () => {
    active?.touch?.release();
    void stopKeyboard(active).catch(error => console.error(error.message));
  });
  window.on('closed', () => {
    window = null;
    app.quit();
  });
});

app.on('before-quit', event => {
  if (quitting || (!active && !installation && !accountLogin)) return;
  event.preventDefault();
  quitting = true;
  browserAuth?.abort();
  Promise.allSettled([disconnect(), installation, accountLogin]).then(results => {
    for (const result of results) {
      if (result.status === 'rejected') console.error(result.reason.message);
    }
    app.quit();
  });
});
