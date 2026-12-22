'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function observe(name, listener) {
  ipcRenderer.on(name, (_event, payload) => listener(payload));
}

contextBridge.exposeInMainWorld('tablet', {
  locale: process.argv.find(argument => argument.startsWith('--hmt-locale='))?.split('=')[1],
  version: () => ipcRenderer.invoke('version'),
  mcpConfig: () => ipcRenderer.invoke('mcp-config'),
  mcpChange: config => ipcRenderer.invoke('mcp-change', config),
  mcpCopy: () => ipcRenderer.invoke('mcp-copy'),
  mcpSession: listener => observe('mcp-session', listener),
  videoOutputCall: (name, args = {}) => ipcRenderer.invoke('video-output-call', name, args),
  videoOutputCopy: () => ipcRenderer.invoke('video-output-copy'),
  videoOutputChanged: listener => observe('video-output-changed', listener),
  activityList: () => ipcRenderer.invoke('activity-list'),
  activityChanged: listener => observe('activity-changed', listener),
  captureRequest: listener => observe('capture-request', listener),
  captureCancel: listener => observe('capture-cancel', listener),
  captureResult: (id, result) => ipcRenderer.send('capture-result', id, result),
  viewCall: (name, args) => ipcRenderer.invoke('view-call', name, args),
  sequenceCall: (name, args) => ipcRenderer.invoke('sequence-call', name, args),
  exportLibrary: scope => ipcRenderer.invoke('export-library', scope),
  importLibrary: scope => ipcRenderer.invoke('import-library', scope),
  sequenceChanged: listener => observe('sequence-changed', listener),
  choosePlugin: () => ipcRenderer.invoke('choose-plugin'),
  revealViewSnapshot: snapshotId => ipcRenderer.invoke('reveal-view-snapshot', snapshotId),
  viewCapture: () => ipcRenderer.invoke('view-capture'),
  viewLibraryChanged: listener => observe('view-library-changed', listener),
  viewRecognized: listener => observe('view-recognized', listener),
  devices: () => ipcRenderer.invoke('devices'),
  loginHuawei: () => ipcRenderer.invoke('huawei-login'),
  install: id => ipcRenderer.invoke('install', id),
  installSigned: id => ipcRenderer.invoke('install-signed', id),
  installProgress: listener => observe('install-progress', listener),
  connect: (id, attempt) => ipcRenderer.invoke('connect', id, attempt),
  disconnect: attempt => ipcRenderer.invoke('disconnect', attempt),
  setKeepAwake: (attempt, enabled) => ipcRenderer.invoke('set-keep-awake', attempt, enabled),
  keepAwakeState: listener => observe('keep-awake-state', listener),
  touch: (attempt, phase, x, y) => ipcRenderer.send('touch', attempt, phase, x, y),
  keyboardFocus: (attempt, focused) => ipcRenderer.send('keyboard-focus', attempt, focused),
  keyboardInput: (attempt, input) => ipcRenderer.send('keyboard-input', attempt, input),
  keyboardError: listener => observe('keyboard-error', listener),
  keyboardReleaseFocus: listener => observe('keyboard-release-focus', listener),
  touchState: listener => observe('touch-state', listener),
  control: (attempt, action) => ipcRenderer.invoke('control', attempt, action),
  geometry: listener => observe('geometry', listener),
  video: listener => observe('video', listener),
  rgbaFrame: listener => observe('rgba-frame', listener),
  ended: listener => observe('ended', listener),
});
