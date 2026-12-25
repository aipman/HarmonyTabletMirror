'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, screen: desktopScreen, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { networkInterfaces } = require('node:os');
const { visionError } = require('../contracts/errors.cjs');
const { createPluginHost } = require('../core/plugin-host.cjs');
const { chooseProfile } = require('../shared/profile.cjs');
const { productName } = require('../../package.json');
const { minimumWindow, mirrorBounds } = require('./window-fit.cjs');
const { showLibraryDialog } = require('./library-dialog.cjs');
const { managementSchemas } = require('../contracts/library-management-contract.cjs');
const { chooseLocale, translator } = require('../shared/i18n.js');

let window;
let quitting = false;
let mcp;
let mcpChange;
let mcpPreference = { host: '127.0.0.1', port: 38765 };
let locale = 'en';
let t = translator(locale);
let mirror;
let agents;
let viewCli;
let activityLog;

// Reuse the previous app's signing and account state after changing its display name.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const profile = chooseProfile(app.getPath('appData'));
  if (existsSync(profile)) app.setPath('userData', profile);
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
  activityLog ??= require('../core/activity-log.cjs').createActivityLog({
    file: path.join(app.getPath('userData'), 'activity.json'),
    onChange: entry => event('activity-changed', entry),
  });
  return activityLog;
}

function traceDesktop(name, handler, args) {
  // Chat content and approvals are transient. The MCP service separately
  // records sanitized device actions just like those of external clients.
  if (name.startsWith('agent-')) return handler(...args);
  if (['version', 'mcp-config', 'activity-list', 'set-user-selection'].includes(name)) return handler(...args);
  if (name === 'sequence-call' && args[0] === 'sequenceStatus') return handler(...args);
  if (name === 'video-output-call' && args[0] === 'videoOutputStatus') return handler(...args);
  const command = ['view-call', 'sequence-call', 'test-case-call', 'manage-library', 'video-output-call'].includes(name) ? args[0]
    : name === 'control' ? args[1]?.kind ?? name : name;
  return activity().run('desktop', '', command, () => handler(...args));
}

function handle(name, handler) {
  ipcMain.handle(name, (request, ...args) => {
    if (!isTrusted(request)) {
      throw new Error('无效的客户端请求');
    }
    return traceDesktop(name, handler, args);
  });
}

handle('version', () => app.getVersion());
handle('activity-list', () => activity().list());
handle('agent-status', () => agents.status());
handle('agent-models', target => agents.models(target));
handle('agent-open-link', async value => {
  if (typeof value !== 'string' || value.length > 4096 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  const { response } = await dialog.showMessageBox(window, {
    type: 'question', message: t('在浏览器中打开此链接？'), detail: url.href,
    buttons: [t('取消'), t('打开链接')], defaultId: 0, cancelId: 0,
  });
  if (response === 1) await shell.openExternal(url.href);
});
handle('agent-connect', target => agents.connect(target));
handle('agent-disconnect', provider => agents.disconnect(provider));
handle('agent-close', sessionId => agents.close(sessionId));
handle('agent-send', message => agents.send(message));
handle('agent-set-access', request => agents.setAccess(request));
handle('agent-steer', message => agents.steer(message));
handle('agent-cancel', sessionId => agents.cancel(sessionId));
handle('agent-approve', answer => agents.answer(answer));

handle('devices', async () => (await mirror.listDevices()).devices);
handle('connect', (id, attempt) => mirror.connect(id, undefined, attempt));
handle('disconnect', attempt => mirror.disconnect(attempt));
handle('huawei-login', () => mirror.authorizeHuawei());
handle('install', id => mirror.signInstallCapture(id));
handle('install-signed', id => mirror.installSignedCapture(id, chooseSignedCapture));
handle('control', (attempt, action) => mirror.control(attempt, action));
handle('retry-touch', async (attempt, restart) => {
  const ready = await mirror.retryTouch(attempt, restart === true ? async () => {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning', message: t('重启设备上的 UiTest 触控服务？'),
      detail: t('将再次检查服务状态，只重启卡住的触控进程。这可能中断其他工具在该设备上的测试。'),
      buttons: [t('取消'), t('恢复触控')], defaultId: 0, cancelId: 0,
    });
    return response === 1;
  } : undefined);
  return { ready };
});
handle('set-keep-awake', (attempt, enabled) => mirror.setKeepAwake(enabled, undefined, attempt));

function signingAssets(resourcesPath) {
  const assets = path.join(resourcesPath, 'signing-assets');
  const input = path.join(assets, 'capture-unsigned.hap');
  const template = path.join(assets, 'signing-project');
  if (!existsSync(input) || !existsSync(path.join(template, 'build-profile.json5'))) {
    throw new Error('缺少内置 HAP 或签名工程。开发模式请先执行 npm run prepare:signing。');
  }
  return { input, template };
}

async function confirmGeneration(bundle) {
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: bundle ? t('为当前设备申请 {bundle} 的华为调试签名？', { bundle }) : t('为当前设备申请华为调试签名？'),
    detail: t('DevEco CLI 可能替换该华为团队此前由 CLI 生成的同名调试证书。这可能影响仍在使用该证书的其他调试包。宜和团队确认后继续。'),
    buttons: [t('生成调试签名'), t('取消')],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

async function chooseSignedCapture() {
  const result = await dialog.showOpenDialog(window, {
    title: t('选择已签名的投屏采集应用'),
    buttonLabel: t('安装到设备'),
    properties: ['openFile'],
    filters: [{ name: t('鸿蒙应用安装包'), extensions: ['hap'] }],
  });
  return result.canceled ? undefined : result.filePaths[0];
}

function deviceEvent(name, payload) {
  if (name === 'keyboard-focus') {
    if (window && !window.isDestroyed()) window.webContents.setIgnoreMenuShortcuts(payload.focused);
    return;
  }
  if (name === 'keyboard-error') {
    activity().record({ id: randomUUID(), source: 'desktop', command: 'keyboard', status: 'failed', result: new Error(payload.message) });
  }
  if (name === 'touch-state' && !payload.ready && payload.message) {
    // Diagnostics may contain HDC output or a local path. Log the failure category only.
    activity().record({ id: randomUUID(), source: 'desktop', command: 'touch', status: 'failed',
      result: { ready: false, code: payload.canRestart ? 'UITEST_STALLED' : 'TOUCH_UNAVAILABLE' } });
  }
  if (name === 'geometry' && window && !window.isDestroyed() && !window.isFullScreen() && !window.isMaximized()) {
    const { screen } = payload;
    const bounds = window.getBounds();
    const monitor = desktopScreen.getDisplayMatching(bounds);
    window.setBounds(mirrorBounds(bounds, monitor.workArea, screen.physicalWidth, screen.physicalHeight));
  }
  event(name === 'session-starting' ? 'mcp-session' : name, payload);
}

ipcMain.on('keyboard-focus', (request, attempt, focused) => {
  if (isTrusted(request) && typeof focused === 'boolean') mirror.focusKeyboard(attempt, focused && window.isFocused());
});

ipcMain.on('keyboard-input', (request, attempt, input) => {
  if (isTrusted(request) && window.isFocused() && mirror.keyboardInput(attempt, input)) {
    activity().record({ id: randomUUID(), source: 'desktop', command: 'keyboard', status: 'completed', result: { status: 'queued' } });
  }
});

ipcMain.on('touch', (request, attempt, phase, x, y) => {
  if (isTrusted(request) && mirror.touch(attempt, phase, x, y) && phase === 'up') {
    activity().record({ id: randomUUID(), source: 'desktop', command: 'touch', status: 'completed', result: { status: 'queued' } });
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

handle('view-call', (name, args) => mirror.view(name, args));
handle('sequence-call', (name, args) => mirror.sequence(name, args));
handle('test-case-call', (name, args) => mirror.testCase(name, args));
handle('manage-library', (name, args) => {
  // File paths still require the native import/export dialogs.
  if (typeof name !== 'string' || !Object.hasOwn(managementSchemas, name)) {
    throw visionError('INVALID_ARGUMENT', '库管理参数无效');
  }
  return mirror.library(name, args);
});
handle('set-user-selection', target => mirror.setUserSelection(target));
handle('video-output-call', (name, args) => {
  if (name === 'videoOutputObsDetect' || name === 'videoOutputObsConnect') {
    // Keep OBS credentials out of the serializable CLI/MCP command contract.
    const { password, ...options } = args ?? {};
    if (password !== undefined && (typeof password !== 'string' || password.length > 1024)) {
      throw visionError('INVALID_ARGUMENT', '视频输出参数无效');
    }
    return mirror.videoOutput(name, options, { obsPassword: password });
  }
  return mirror.videoOutput(name, args);
});
handle('video-output-copy', async () => {
  const { enabled, url } = await mirror.videoOutput('videoOutputStatus');
  if (!enabled) throw visionError('NOT_RUNNING', '视频输出尚未开启');
  clipboard.writeText(url);
});
handle('video-output-copy-format', async () => {
  const { format } = await mirror.videoOutput('videoOutputStatus');
  clipboard.writeText(format);
});
let libraryDialogOpen = false;
async function libraryDialog(method, scope, signal) {
  if (!window || window.isDestroyed() || quitting) return null;
  if (libraryDialogOpen) throw visionError('BUSY', '请先处理已有的数据库操作');
  libraryDialogOpen = true;
  try {
    return await showLibraryDialog({
      dialog, window, t, userData: app.getPath('userData'), library: mirror.library,
    }, method, scope, signal);
  } finally {
    libraryDialogOpen = false;
  }
}
handle('export-library', scope => libraryDialog('exportLibrary', scope));
handle('import-library', scope => libraryDialog('importLibrary', scope));
handle('choose-plugin', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
  return canceled ? null : filePaths[0];
});
handle('reveal-view-snapshot', async snapshotId => {
  shell.showItemInFolder(await mirror.view('snapshotFile', { snapshotId }));
});
handle('view-capture', async () => {
  const { preview, mime, ...reference } = await mirror.captureReference();
  return { ...reference, url: 'data:' + mime + ';base64,' + preview.toString('base64') };
});

async function confirmFullAccess(agent) {
  const owner = window;
  if (!owner || owner.isDestroyed() || quitting) return false;
  const { response } = await dialog.showMessageBox(owner, {
    type: 'warning', message: t('允许本对话中的 {agent} 完全访问？', { agent }),
    detail: [
      t('Agent 将能以当前系统用户的权限运行命令、读写或删除文件、访问网络，并自动批准工具请求。请只对可信任务启用。'),
      t('氛围测试仍会确认设备选择、插件安装与卸载、数据库导入等操作。系统和组织的限制仍然有效。'),
      t('仅对此对话中的该 Agent 生效。切回默认授权、关闭对话或断开接入即可撤销。'),
    ].join('\n\n'),
    buttons: [t('取消'), t('启用完全访问')], defaultId: 0, cancelId: 0,
  });
  return response === 1 && owner === window && !owner.isDestroyed() && !quitting;
}

async function confirmPluginChange({ method, directory, id }, signal) {
  if (!window || window.isDestroyed() || signal?.aborted) return false;
  const install = method === 'installPlugin';
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', signal,
    message: t(install ? 'MCP 请求安装插件' : 'MCP 请求卸载插件'),
    detail: install
      ? t('从以下文件夹安装并启用插件？插件将以桌面应用的权限运行。安装设备插件会切换设备支持。仅在信任来源时继续。\n\n{directory}', { directory })
      : t('卸载插件「{id}」？原始目录将保留，依赖它的插件可能无法运行。', { id }),
    buttons: [t(install ? '安装插件' : '卸载插件'), t('取消')],
    defaultId: 1, cancelId: 1,
  });
  return response === 0 && !signal?.aborted;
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
    const { startMcpServer } = require('../mcp/mcp-server.cjs');
    const { createMcpTools } = require('../mcp/mcp-tools.cjs');
    const server = await startMcpServer({
      host, port, tools: artifacts => createMcpTools(mirror, artifacts, locale, controller.signal, { confirmPluginChange, libraryDialog }),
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
  const harmony = mirror.listPlugins().activeDevice === 'harmony.usb';
  const settings = JSON.stringify({
    mcpServers: { vibe_testing: { type: 'http', url, headers: { Authorization: 'Bearer ' + token } } },
  }, null, 2);
  clipboard.writeText([
    t('请把下面的氛围测试服务通过 Streamable HTTP MCP 接入当前 Agent 客户端。若配置格式不同，请保留同一个 URL 和 Authorization 请求头。'),
    settings,
    t(harmony ? '连接后先调用 help 查看用法，再调用 download_skill 下载 SKILL.md 并读取。只操作我明确选定的 USB 鸿蒙设备。'
      : '连接后先调用 help 查看可用插件和操作。只操作我明确选定的设备。'),
    t('接入配置中的 Bearer 令牌允许控制设备和读取画面，请仅在这个 Agent 客户端使用。'),
  ].join('\n\n'));
});

app.whenReady().then(async () => {
  locale = chooseLocale(app.getPreferredSystemLanguages());
  t = translator(locale);
  const plugins = await createPluginHost({ root: path.join(app.getPath('userData'), 'plugins') });
  const resourcesPath = plugins.deviceResources(app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../dist'));
  const device = plugins.createDevice({
    resourcesPath, onEvent: deviceEvent, signingAssets: () => signingAssets(resourcesPath),
    localProject: process.env.DEVECO_SIGNING_PROJECT || (!app.isPackaged ? path.join(__dirname, '../../device') : undefined),
    signingState: path.join(app.getPath('userData'), 'capture-signing'),
    authorizeGeneration: confirmGeneration,
  });
  mirror = require('../core/mirror-api.cjs').createMirrorApi({
    file: path.join(app.getPath('userData'), 'visual-views.sqlite'),
    sequenceFile: path.join(app.getPath('userData'), 'step-sequences.sqlite'),
    testCaseFile: path.join(app.getPath('userData'), 'test-cases.sqlite'),
    legacyFile: path.join(app.getPath('userData'), 'visual-views.json'),
    device, plugins, resourcesPath,
    requestCapture: device.requestCapture ?? ((request, signal) => {
      if (!window || window.isDestroyed()) throw Object.assign(new Error('请先连接投屏'), { code: 'NO_ACTIVE_SESSION' });
      return require('./capture.cjs').requestCapture(window.webContents, request, { signal });
    }),
    onChanged: change => event('view-library-changed', change),
    onSequenceChanged: change => event('sequence-changed', change),
    onTestCaseChanged: change => event('test-case-changed', change),
    onVideoOutputChanged: status => event('video-output-changed', status),
    onRecognized: result => event('view-recognized', result),
  });
  agents = require('../agents/service.cjs').createAgentService({
    mirror, locale, confirmPluginChange, libraryDialog, confirmFullAccess,
    emit: update => event('agent-event', update),
    onActivity: entry => activity().record({ ...entry, actor: entry.agent, source: 'mcp' }),
  });
  viewCli = require('../cli/view-cli-server.cjs').startViewCli({
    directory: app.getPath('userData'),
    call: (name, args, context) => activity().run('cli', '', name, () => mirror.view(name, args, context)),
    sequence: (name, args, context) => activity().run('cli', '', name, () => mirror.sequence(name, args, context)),
    testCase: (name, args, context) => activity().run('cli', '', name, () => mirror.testCase(name, args, context)),
    library: (name, args, context) => activity().run('cli', '', name, () => mirror.library(name, args, context)),
    videoOutput: (name, args, context) => activity().run('cli', '', name, () => mirror.videoOutput(name, args, context)),
    capture: signal => activity().run('cli', '', 'capture_view_reference', () => mirror.captureReference(signal)),
    recordVideo: (options, signal) => activity().run('cli', '', 'record_video', () =>
      mirror.capture({ ...options, kind: 'video' }, signal)),
  }).catch(error => {
    console.error('View CLI unavailable:', error.code || error.message);
  });
  window = new BrowserWindow({
    title: t(productName) + ' ' + app.getVersion(),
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
  window.webContents.on('did-start-loading', () => {
    void agents.closeAll();
    mirror.setUserSelection(null);
  });
  window.webContents.on('render-process-gone', () => {
    void agents.closeAll();
    mirror.setUserSelection(null);
    void mirror.releaseInput().catch(error => console.error(error.message));
  });
  window.loadFile(path.join(__dirname, '../renderer/index.html'));
  window.on('blur', () => {
    void mirror.releaseInput().catch(error => console.error(error.message));
  });
  window.on('closed', () => {
    mirror.setUserSelection(null);
    window = null;
    app.quit();
  });
});

app.on('before-quit', event => {
  if (quitting || (!mcp && !mcpChange && !mirror && !viewCli && !activityLog)) return;
  event.preventDefault();
  quitting = true;
  const closeMcp = async () => {
    await mcpChange?.catch(() => {});
    await configureMcp({ enabled: false });
  };
  const closeViewCli = viewCli?.then(server => server?.close());
  Promise.allSettled([agents?.closeAll(), closeMcp(), closeViewCli, mirror?.close()]).then(async results => {
    for (const result of results) {
      if (result.status === 'rejected') console.error(result.reason.message);
    }
    await activityLog?.close();
    app.quit();
  });
});
