'use strict';

const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { listUsbDevices, UsbVideoSession } = require('./transport.cjs');
const { installCapture } = require('./install.cjs');
const { TouchInput } = require('./touch-input.cjs');
const { LiveTouchSession } = require('./live-touch.cjs');
const { sendControl } = require('./control.cjs');

const devEcoHdc = '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc';
const hdc = process.env.HDC_PATH || (existsSync(devEcoHdc) ? devEcoHdc : 'hdc');
let window;
let active;
let installation;
let quitting = false;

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

handle('devices', () => listUsbDevices(hdc));

handle('connect', async (id, attempt) => {
  if (active) throw new Error('已有 USB 投屏会话');
  if (installation) throw new Error('请等待采集应用安装结束');
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,159}$/.test(id) || !Number.isSafeInteger(attempt)) {
    throw new Error('请选择 USB 平板');
  }
  const current = { id, attempt, screen: null, session: null, closing: false, controlling: false };
  active = current;
  try {
    const session = new UsbVideoSession({
      hdcPath: hdc,
      deviceId: id,
      onHeader(screen) {
        if (active !== current || current.closing) return;
        current.screen = screen;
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
        void stopTouch(current).catch(failure => console.error(failure.message)).finally(() => {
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

async function selectCapturePackage() {
  const developmentBuild = path.join(__dirname, '../device/entry/build/default/outputs/default/entry-default-signed.hap');
  const bundledBuild = path.join(process.resourcesPath, 'capture.hap');
  const built = [bundledBuild, developmentBuild].find(file => existsSync(file));
  if (built) return built;

  const result = await dialog.showOpenDialog(window, {
    title: '选择已签名的投屏采集应用',
    buttonLabel: '安装到平板',
    properties: ['openFile'],
    filters: [{ name: '鸿蒙应用安装包', extensions: ['hap'] }],
  });
  return result.canceled ? null : result.filePaths[0];
}

handle('install', async id => {
  if (active || installation) throw new Error('请结束当前操作后再安装');
  installation = (async () => {
    const file = await selectCapturePackage();
    if (!file) return false;
    await installCapture(hdc, id, file);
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
    const results = await Promise.allSettled([stopTouch(current), current.session?.stop()]);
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
    await current.touch?.flush();
    if (current.closing) return;
    const { physicalWidth, physicalHeight } = current.screen;
    await sendControl(hdc, current.id, action, physicalWidth, physicalHeight);
  } finally {
    current.controlling = false;
  }
});

app.whenReady().then(() => {
  window = new BrowserWindow({
    title: '鸿蒙平板投屏 ' + app.getVersion(),
    width: 1100,
    height: 810,
    minWidth: 730,
    minHeight: 480,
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
  window.loadFile(path.join(__dirname, 'index.html'));
  window.on('blur', () => active?.touch?.release());
  window.on('closed', () => {
    window = null;
    app.quit();
  });
});

app.on('before-quit', event => {
  if (quitting || (!active && !installation)) return;
  event.preventDefault();
  quitting = true;
  Promise.allSettled([disconnect(), installation]).then(results => {
    for (const result of results) {
      if (result.status === 'rejected') console.error(result.reason.message);
    }
    app.quit();
  });
});
