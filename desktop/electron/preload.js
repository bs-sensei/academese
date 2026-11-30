// Exposes a small, fixed API to the page as window.bridge. The page has no
// Node or Bare access; everything goes through these calls.
const { contextBridge, ipcRenderer } = require('electron')

function on (channel, listener) {
  const wrap = (evt, ...args) => listener(...args)
  ipcRenderer.on(channel, wrap)
  return () => ipcRenderer.removeListener(channel, wrap)
}

contextBridge.exposeInMainWorld('bridge', {
  isDesktop: true,
  platform: process.platform,
  // 'custom': the masthead is the title bar (Windows, macOS); 'system': the
  // system's own window frame (Linux). Same rule as CUSTOM_TITLE_BAR in main.js.
  titleBar: process.platform === 'win32' || process.platform === 'darwin' ? 'custom' : 'system',
  pkg: () => ipcRenderer.sendSync('pkg'),
  // Window buttons and background follow the page's theme ('auto', 'light', 'dark').
  setTheme: (mode) => ipcRenderer.invoke('app:theme', String(mode)),

  // Shelves: live events (('update', shelfId), ('shelves'), ('worker-exit')),
  // and opening a shelf's files with the OS.
  onShelfEvent: (listener) => on('shelf:event', listener),
  openFile: (shelfId, path) => ipcRenderer.invoke('shelf:openFile', String(shelfId), path),
  saveFile: (shelfId, path) => ipcRenderer.invoke('shelf:saveFile', String(shelfId), path),
  writeClipboard: (text) => ipcRenderer.invoke('shelf:copy', String(text)),

  // Over-the-air updates from the Pear updater worker.
  onPearEvent: (listener) => on('pear:event', listener),
  applyUpdate: () => ipcRenderer.invoke('pear:applyUpdate'),
  appAfterUpdate: () => ipcRenderer.invoke('app:afterUpdate')
})
