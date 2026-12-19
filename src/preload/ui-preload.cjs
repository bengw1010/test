'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lingualens', {
  getState: () => ipcRenderer.invoke('ll:ui-state'),
  navigate: (text) => ipcRenderer.invoke('ll:ui-navigate', text),
  newTab: () => ipcRenderer.invoke('ll:ui-new-tab'),
  selectTab: (id) => ipcRenderer.invoke('ll:ui-select-tab', id),
  closeTab: (id) => ipcRenderer.invoke('ll:ui-close-tab', id),
  back: () => ipcRenderer.invoke('ll:ui-command', 'back'),
  forward: () => ipcRenderer.invoke('ll:ui-command', 'forward'),
  reload: () => ipcRenderer.invoke('ll:ui-command', 'reload'),
  home: () => ipcRenderer.invoke('ll:ui-command', 'home'),
  setSettings: (patch) => ipcRenderer.invoke('ll:ui-set-settings', patch),
  translate: () => ipcRenderer.invoke('ll:ui-translate'),
  restore: () => ipcRenderer.invoke('ll:ui-restore'),
  setContentTop: (value) => ipcRenderer.send('ll:ui-content-top', value),
  onNavigation: (callback) => {
    ipcRenderer.on('ll:ui-navigation', (_event, payload) => callback(payload));
  },
  onFocusAddress: (callback) => {
    ipcRenderer.on('ll:ui-focus-address', () => callback());
  },
  onError: (callback) => {
    ipcRenderer.on('ll:ui-error', (_event, message) => callback(message));
  },
});
