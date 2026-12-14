'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set([
  'state', 'guide', 'clear-guide', 'card', 'card:hide', 'status', 'hands', 'display',
  'bar:open', 'bar:close', 'confirm:show', 'confirm:hide', 'key-status',
  'settings:open', 'settings:changed',
]);

contextBridge.exposeInMainWorld('companion', {
  // UI plumbing
  setInteractive: (on) => ipcRenderer.send('ui:set-interactive', !!on),
  setBarOpen: (open) => ipcRenderer.send('ui:bar', !!open),
  toggleBar: () => ipcRenderer.send('ui:bar', 'toggle'), // main owns the decision
  submit: (text) => ipcRenderer.invoke('ui:submit', String(text || '')),
  setHands: (on) => ipcRenderer.send('ui:hands', !!on),
  confirmResponse: (id, ok) => ipcRenderer.send('ui:confirm', { id, ok: !!ok }),
  abort: () => ipcRenderer.send('ui:abort'),
  quit: () => ipcRenderer.send('ui:quit'),
  ready: () => ipcRenderer.invoke('ui:ready'),
  setKey: (key) => ipcRenderer.invoke('ui:set-key', String(key || '')),

  // Settings: the global bar shortcut lives in userData/settings.json
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setShortcut: (acc) => ipcRenderer.invoke('settings:set-shortcut', String(acc || '')),
  resetShortcut: () => ipcRenderer.invoke('settings:reset-shortcut'),
  recordStart: () => ipcRenderer.send('settings:record-start'),
  recordStop: () => ipcRenderer.send('settings:record-stop'),

  // PC actions (all pass through the main-process Hands toggle + risk confirmation)
  guideTarget: (box, label) => ipcRenderer.invoke('pc:guideTarget', box, label),
  openTarget: (target) => ipcRenderer.invoke('pc:openTarget', target),
  typeText: (text, pressEnter) => ipcRenderer.invoke('pc:typeText', text, !!pressEnter),
  pressHotkey: (keys) => ipcRenderer.invoke('pc:pressHotkey', keys),
  clickAt: (x, y, opts) => ipcRenderer.invoke('pc:clickAt', x, y, opts || {}),

  // main -> renderer events
  on: (channel, cb) => {
    if (!CHANNELS.has(channel)) return () => {};
    const fn = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  },
});
