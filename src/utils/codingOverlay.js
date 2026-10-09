// Feature 3: Live Coding Overlay
// Creates a separate always-on-top Electron window with Monaco editor
// that shows coding questions and AI-generated solutions.

const { BrowserWindow, ipcMain } = require('electron');
const path = require('path');

let codingOverlayWindow = null;

function openCodingOverlay(question, starterCode) {
    // If already open, just update it
    if (codingOverlayWindow && !codingOverlayWindow.isDestroyed()) {
        codingOverlayWindow.webContents.send('question-update', { question, starterCode });
        codingOverlayWindow.focus();
        return;
    }

    codingOverlayWindow = new BrowserWindow({
        width: 900,
        height: 650,
        frame: false,
        transparent: false,
        alwaysOnTop: true,
        resizable: true,
        minimizable: true,
        maximizable: true,
        backgroundColor: '#0A0A0A',
        title: 'Code Assistant',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'codingOverlayPreload.js'),
        },
    });

    // Same as the main window: exclude from screen sharing and screenshots.
    codingOverlayWindow.setContentProtection(true);
    if (process.platform === 'darwin') {
        codingOverlayWindow.setHiddenInMissionControl(true);
    }

    const overlayPath = path.join(__dirname, '../coding-overlay.html');
    codingOverlayWindow.loadFile(overlayPath);

    codingOverlayWindow.webContents.once('did-finish-load', () => {
        if (codingOverlayWindow && !codingOverlayWindow.isDestroyed()) {
            codingOverlayWindow.webContents.send('question-update', { question, starterCode });
        }
    });

    codingOverlayWindow.on('closed', () => {
        codingOverlayWindow = null;
    });
}

function closeCodingOverlay() {
    if (codingOverlayWindow && !codingOverlayWindow.isDestroyed()) {
        codingOverlayWindow.close();
        codingOverlayWindow = null;
    }
}

function updateCodingOverlay(solution) {
    if (codingOverlayWindow && !codingOverlayWindow.isDestroyed()) {
        codingOverlayWindow.webContents.send('solution-update', { solution });
    }
}

// Send a new question to the overlay only if it is already open.
// Never creates a new window — the toolbar button controls that.
function notifyOverlayIfOpen(question) {
    if (codingOverlayWindow && !codingOverlayWindow.isDestroyed()) {
        codingOverlayWindow.webContents.send('question-update', { question, starterCode: '' });
    }
}

module.exports = {
    openCodingOverlay,
    closeCodingOverlay,
    updateCodingOverlay,
    notifyOverlayIfOpen,
};
