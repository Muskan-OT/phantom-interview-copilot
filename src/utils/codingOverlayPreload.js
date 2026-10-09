// Preload script for the coding overlay window.
// Exposes a minimal IPC bridge so the overlay HTML can receive solution
// and question updates from the main process.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codingBridge', {
    onQuestionUpdate: (callback) => {
        ipcRenderer.on('question-update', (_, data) => callback(data));
    },
    onSolutionUpdate: (callback) => {
        ipcRenderer.on('solution-update', (_, data) => callback(data));
    },
    close: () => ipcRenderer.send('close-coding-overlay-window'),
});
