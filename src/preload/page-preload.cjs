'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// This is deliberately the only surface the page script can call in the main
// process: translation, OCR, and read-only settings.
contextBridge.exposeInMainWorld('lingualensHost', {
  translate: (message) => ipcRenderer.invoke('ll:page-translate', message),
  ocr: (payload) => ipcRenderer.invoke('ll:page-ocr', payload),
  getSettings: () => ipcRenderer.invoke('ll:page-settings'),
});
