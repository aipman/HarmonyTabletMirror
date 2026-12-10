'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function observe(name, listener) {
  ipcRenderer.on(name, (_event, payload) => listener(payload));
}

contextBridge.exposeInMainWorld('tablet', {
  devices: () => ipcRenderer.invoke('devices'),
  install: id => ipcRenderer.invoke('install', id),
  connect: (id, attempt) => ipcRenderer.invoke('connect', id, attempt),
  disconnect: attempt => ipcRenderer.invoke('disconnect', attempt),
  touch: (attempt, phase, x, y) => ipcRenderer.send('touch', attempt, phase, x, y),
  touchState: listener => observe('touch-state', listener),
  control: (attempt, action) => ipcRenderer.invoke('control', attempt, action),
  geometry: listener => observe('geometry', listener),
  video: listener => observe('video', listener),
  ended: listener => observe('ended', listener),
});
