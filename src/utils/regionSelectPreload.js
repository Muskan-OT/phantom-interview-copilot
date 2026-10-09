// Preload script for the drag-to-select screen region window.
// Exposes only "done" and "cancel" to the selection page.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('regionSelect', {
    done: rect => ipcRenderer.send('region-select:done', rect),
    cancel: () => ipcRenderer.send('region-select:cancel'),
});
