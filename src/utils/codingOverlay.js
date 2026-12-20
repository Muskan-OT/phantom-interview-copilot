// Feature 3: Live Coding Overlay
// Creates a separate always-on-top Electron window with Monaco editor
// that shows coding questions and AI-generated solutions.

const { BrowserWindow } = require('electron');
const path = require('path');
const { sendToRenderer } = require('./toRenderer');

let codingOverlayWindow = null;

// `send` gets the new window once its page has loaded, to pass it the question and the solution.
function createOverlayWindow(send) {
    const win = new BrowserWindow({
        width: 900,
        height: 650,
        show: false,
        frame: false,
        transparent: false,
        alwaysOnTop: true,
        skipTaskbar: true,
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
    // Like the main window: left out of screen sharing and recordings, and above full-screen apps.
    win.setContentProtection(true);
    if (process.platform === 'win32') win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') win.setHiddenInMissionControl(true);

    win.loadFile(path.join(__dirname, '../coding-overlay.html'));
    // Shown without focus, so typing in the meeting or the interviewer's editor is never cut off.
    win.once('ready-to-show', () => !win.isDestroyed() && win.showInactive());
    win.webContents.once('did-finish-load', () => !win.isDestroyed() && send(win));
    win.on('closed', () => {
        if (codingOverlayWindow === win) codingOverlayWindow = null;
        sendToRenderer('coding-overlay-state', false);
    });
    sendToRenderer('coding-overlay-state', true);
    return win;
}

const isOpen = () => codingOverlayWindow && !codingOverlayWindow.isDestroyed();

function openCodingOverlay(question, starterCode) {
    // If already open, just update it
    if (isOpen()) {
        codingOverlayWindow.webContents.send('question-update', { question, starterCode });
        codingOverlayWindow.focus();
        return;
    }
    codingOverlayWindow = createOverlayWindow(win => win.webContents.send('question-update', { question, starterCode }));
}

// An answer with code in it: shown in the overlay, which opens by itself if it is closed.
function showCodingAnswer(question, solution) {
    const send = win => {
        win.webContents.send('question-update', { question, starterCode: '' });
        win.webContents.send('solution-update', { solution });
    };
    if (isOpen()) send(codingOverlayWindow);
    else codingOverlayWindow = createOverlayWindow(send);
}

function closeCodingOverlay() {
    if (isOpen()) {
        codingOverlayWindow.close();
        codingOverlayWindow = null;
    }
}

// The hide shortcut hides the overlay with the main window, and brings it back with it.
function setCodingOverlayVisible(visible) {
    if (!isOpen()) return;
    if (visible) codingOverlayWindow.showInactive();
    else codingOverlayWindow.hide();
}

module.exports = {
    openCodingOverlay,
    closeCodingOverlay,
    showCodingAnswer,
    setCodingOverlayVisible,
};
