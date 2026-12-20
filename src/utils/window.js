const { BrowserWindow, globalShortcut, ipcMain, screen } = require('electron');
const path = require('node:path');
const storage = require('../storage');
const latency = require('./latency');
const { closeCodingOverlay, setCodingOverlayVisible } = require('./codingOverlay');

let mouseEventsIgnored = false;

// The display to capture: the one picked in settings while it is connected, otherwise the one Phantom is on.
function captureDisplay(mainWindow) {
    const picked = storage.getPreferences().screenDisplay;
    return screen.getAllDisplays().find(d => String(d.id) === picked) || screen.getDisplayMatching(mainWindow.getBounds());
}

function sourceForDisplay(sources, display) {
    return sources.find(s => s.display_id === String(display.id)) || sources[0];
}

// Snap presets (width × height). User can cycle between them or resize freely.
const SNAP_COMPACT = { width: 300, height: 680 };
const SNAP_MEDIUM = { width: 460, height: 620 };
const SNAP_EXPANDED = { width: 760, height: 700 };
const MIN_WINDOW_SIZE = { width: 280, height: 220 };

// Debounce timer so we don't hammer storage on every pixel of a drag.
let saveBoundsTimer = null;
function scheduleSaveBounds(win) {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
        if (win && !win.isDestroyed() && !win.isMinimized()) {
            const [x, y] = win.getPosition();
            const [w, h] = win.getSize();
            storage.saveWindowBounds({ x, y, width: w, height: h });
        }
    }, 600);
}

function getInitialBounds() {
    // Restore last position/size if saved
    const saved = storage.getWindowBounds();
    const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;

    if (saved && saved.width >= MIN_WINDOW_SIZE.width && saved.height >= MIN_WINDOW_SIZE.height) {
        // Clamp back onto screen in case display changed
        const x = Math.max(0, Math.min(saved.x, sw - saved.width));
        const y = Math.max(0, Math.min(saved.y, sh - saved.height));
        return { x, y, width: saved.width, height: saved.height };
    }

    // First launch: compact panel docked to top-right with a small margin
    const margin = 16;
    return {
        x: sw - SNAP_COMPACT.width - margin,
        y: margin,
        width: SNAP_COMPACT.width,
        height: SNAP_COMPACT.height,
    };
}

function createWindow(sendToRenderer, liveSessionRef) {
    const { x, y, width, height } = getInitialBounds();

    const mainWindow = new BrowserWindow({
        x,
        y,
        width,
        height,
        minWidth: MIN_WINDOW_SIZE.width,
        minHeight: MIN_WINDOW_SIZE.height,
        resizable: true,
        frame: false,
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        webPreferences: {
            // S1: the page has no Node access; AI output rendered there cannot reach the system.
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, '../preload.js'),
            backgroundThrottling: false,
            enableBlinkFeatures: 'GetDisplayMedia',
            webSecurity: true,
            allowRunningInsecureContent: false,
        },
        backgroundColor: '#00000000',
    });

    // Persist position and size whenever the user moves or resizes the window.
    mainWindow.on('move', () => scheduleSaveBounds(mainWindow));
    mainWindow.on('resize', () => scheduleSaveBounds(mainWindow));

    const { session, desktopCapturer } = require('electron');
    session.defaultSession.setDisplayMediaRequestHandler(
        (request, callback) => {
            desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
                callback({ video: sourceForDisplay(sources, captureDisplay(mainWindow)), audio: 'loopback' });
            });
        },
        { useSystemPicker: true }
    );

    mainWindow.setContentProtection(true);
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    // Hide from Windows taskbar
    if (process.platform === 'win32') {
        try {
            mainWindow.setSkipTaskbar(true);
        } catch (error) {
            console.warn('Could not hide from taskbar:', error.message);
        }
    }

    // Hide from Mission Control on macOS
    if (process.platform === 'darwin') {
        try {
            mainWindow.setHiddenInMissionControl(true);
        } catch (error) {
            console.warn('Could not hide from Mission Control:', error.message);
        }
    }

    if (process.platform === 'win32') {
        mainWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    }

    mainWindow.loadFile(path.join(__dirname, '../index.html'));

    // After window is created, initialize keybinds
    mainWindow.webContents.once('dom-ready', () => {
        setTimeout(() => {
            const defaultKeybinds = getDefaultKeybinds();
            let keybinds = defaultKeybinds;

            // Load keybinds from storage
            const savedKeybinds = storage.getKeybinds();
            if (savedKeybinds) {
                keybinds = { ...defaultKeybinds, ...savedKeybinds };
            }

            updateGlobalShortcuts(keybinds, mainWindow, sendToRenderer, liveSessionRef);
        }, 150);
    });

    setupWindowIpcHandlers(mainWindow, sendToRenderer, liveSessionRef);

    return mainWindow;
}

function getDefaultKeybinds() {
    const isMac = process.platform === 'darwin';
    return {
        moveUp: isMac ? 'Alt+Up' : 'Ctrl+Up',
        moveDown: isMac ? 'Alt+Down' : 'Ctrl+Down',
        moveLeft: isMac ? 'Alt+Left' : 'Ctrl+Left',
        moveRight: isMac ? 'Alt+Right' : 'Ctrl+Right',
        toggleVisibility: isMac ? 'Cmd+\\' : 'Ctrl+\\',
        toggleClickThrough: isMac ? 'Cmd+M' : 'Ctrl+M',
        nextStep: isMac ? 'Cmd+Enter' : 'Ctrl+Enter',
        previousResponse: isMac ? 'Cmd+[' : 'Ctrl+[',
        nextResponse: isMac ? 'Cmd+]' : 'Ctrl+]',
        scrollUp: isMac ? 'Cmd+Shift+Up' : 'Ctrl+Shift+Up',
        scrollDown: isMac ? 'Cmd+Shift+Down' : 'Ctrl+Shift+Down',
        emergencyErase: isMac ? 'Cmd+Shift+E' : 'Ctrl+Shift+E',
        analyzeScreen: 'Plus',
    };
}

// A shortcut without a modifier (the default "+") takes that key from every app, so it is held only during a session.
const MODIFIER = /^(Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|AltGr|Shift|Super|Meta)\+/i;
let sessionActive = false;
let bareShortcuts = [];
// Keys another app held when Phantom asked (often a second Phantom still open). Asked for again every few seconds,
// so they start working once that app lets go; before, they stayed dead until Phantom restarted.
const waiting = new Map();
let retryTimer = null;

function retryWaiting() {
    for (const [accelerator, { handler, label }] of waiting) {
        if (globalShortcut.register(accelerator, handler)) {
            waiting.delete(accelerator);
            console.log(`Registered ${label}: ${accelerator} (another app had it)`);
        }
    }
    if (!waiting.size) {
        clearInterval(retryTimer);
        retryTimer = null;
    }
}

// Hides or shows Phantom, and the Code Assistant with it.
function toggleVisibility(mainWindow) {
    const visible = !mainWindow.isVisible();
    if (visible) mainWindow.showInactive();
    else mainWindow.hide();
    setCodingOverlayVisible(visible);
}

function setSessionShortcuts(active) {
    if (active === sessionActive) return;
    sessionActive = active;
    for (const { accelerator, handler, label } of bareShortcuts) {
        if (active) tryRegister(accelerator, handler, label);
        else {
            globalShortcut.unregister(accelerator);
            waiting.delete(accelerator);
        }
    }
}

function registerShortcut(accelerator, handler, label) {
    if (!accelerator) return;
    if (!MODIFIER.test(accelerator)) {
        bareShortcuts.push({ accelerator, handler, label });
        if (!sessionActive) return;
    }
    tryRegister(accelerator, handler, label);
}

// Registers one global shortcut and logs the real outcome — globalShortcut.register()
// returns false (rather than throwing) when the accelerator is invalid or already taken
// by another app, so callers must check the return value instead of assuming success.
function tryRegister(accelerator, handler, label) {
    try {
        if (globalShortcut.register(accelerator, handler)) {
            console.log(`Registered ${label}: ${accelerator}`);
        } else {
            console.warn(`${label} (${accelerator}) is in use by another app; asking again every 3 seconds.`);
            waiting.set(accelerator, { handler, label });
            retryTimer ??= setInterval(retryWaiting, 3000);
        }
    } catch (error) {
        console.error(`Failed to register ${label} (${accelerator}):`, error);
    }
}

function updateGlobalShortcuts(keybinds, mainWindow, sendToRenderer, liveSessionRef) {
    console.log('Updating global shortcuts with:', keybinds);

    // Unregister all existing shortcuts
    globalShortcut.unregisterAll();
    bareShortcuts = [];
    waiting.clear();

    const primaryDisplay = screen.getPrimaryDisplay();
    const { width, height } = primaryDisplay.workAreaSize;
    const moveIncrement = Math.floor(Math.min(width, height) * 0.1);

    const movementActions = {
        moveUp: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX, currentY - moveIncrement);
        },
        moveDown: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX, currentY + moveIncrement);
        },
        moveLeft: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX - moveIncrement, currentY);
        },
        moveRight: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX + moveIncrement, currentY);
        },
    };

    Object.keys(movementActions).forEach(action => {
        registerShortcut(keybinds[action], movementActions[action], action);
    });

    // Register toggle visibility shortcut
    registerShortcut(
        keybinds.toggleVisibility,
        () => {
            toggleVisibility(mainWindow);
        },
        'toggleVisibility'
    );

    // Register toggle click-through shortcut
    registerShortcut(
        keybinds.toggleClickThrough,
        () => {
            mouseEventsIgnored = !mouseEventsIgnored;
            if (mouseEventsIgnored) {
                mainWindow.setIgnoreMouseEvents(true, { forward: true });
                console.log('Mouse events ignored');
            } else {
                mainWindow.setIgnoreMouseEvents(false);
                console.log('Mouse events enabled');
            }
            mainWindow.webContents.send('click-through-toggled', mouseEventsIgnored);
        },
        'toggleClickThrough'
    );

    // Register next step shortcut (either starts session or takes screenshot based on view)
    registerShortcut(
        keybinds.nextStep,
        async () => {
            console.log('Next step shortcut triggered');
            try {
                // Determine the shortcut key format
                const isMac = process.platform === 'darwin';
                const shortcutKey = isMac ? 'cmd+enter' : 'ctrl+enter';

                // Use the new handleShortcut function
                mainWindow.webContents.executeJavaScript(`
                phantom.handleShortcut('${shortcutKey}');
            `);
            } catch (error) {
                console.error('Error handling next step shortcut:', error);
            }
        },
        'nextStep'
    );

    // Register previous response shortcut
    registerShortcut(
        keybinds.previousResponse,
        () => {
            console.log('Previous response shortcut triggered');
            sendToRenderer('navigate-previous-response');
        },
        'previousResponse'
    );

    // Register next response shortcut
    registerShortcut(
        keybinds.nextResponse,
        () => {
            console.log('Next response shortcut triggered');
            sendToRenderer('navigate-next-response');
        },
        'nextResponse'
    );

    // Register scroll up shortcut
    registerShortcut(
        keybinds.scrollUp,
        () => {
            console.log('Scroll up shortcut triggered');
            sendToRenderer('scroll-response-up');
        },
        'scrollUp'
    );

    // Register scroll down shortcut
    registerShortcut(
        keybinds.scrollDown,
        () => {
            console.log('Scroll down shortcut triggered');
            sendToRenderer('scroll-response-down');
        },
        'scrollDown'
    );

    // Register emergency erase shortcut
    registerShortcut(
        keybinds.emergencyErase,
        () => {
            console.log('Emergency Erase triggered!');
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.hide();
                closeCodingOverlay();

                if (liveSessionRef.current) {
                    liveSessionRef.current.close();
                    liveSessionRef.current = null;
                }

                // Erase here rather than only asking the page: a busy or frozen page may not answer before the quit below.
                try {
                    storage.clearAllData();
                } catch (error) {
                    console.error('Emergency erase failed:', error);
                }
                sendToRenderer('clear-sensitive-data');

                setTimeout(() => {
                    const { app } = require('electron');
                    app.quit();
                }, 300);
            }
        },
        'emergencyErase'
    );

    // Register analyze screen shortcut (global: fires even when another app has focus)
    if (keybinds.analyzeScreen) {
        const analyzeScreen = () => {
            if (mainWindow.isDestroyed()) return;
            console.log('Analyze screen shortcut triggered');
            latency.start('screen', { keyPress: Date.now() });
            mainWindow.webContents.executeJavaScript(`phantom.handleShortcut('analyze-screen');`).catch(error => {
                console.error('Error handling analyze screen shortcut:', error);
            });
        };

        // The numpad "+" is a separate key, so bind it too when the main "+" is used.
        const accelerators = [keybinds.analyzeScreen];
        if (keybinds.analyzeScreen === 'Plus') accelerators.push('numadd');

        for (const accelerator of accelerators) registerShortcut(accelerator, analyzeScreen, 'analyzeScreen');
    }
}

function setupWindowIpcHandlers(mainWindow, sendToRenderer, liveSessionRef) {
    ipcMain.on('view-changed', (event, view) => {
        if (!mainWindow.isDestroyed()) {
            if (view !== 'assistant') {
                mainWindow.setIgnoreMouseEvents(false);
            }
        }
    });

    ipcMain.handle('window-minimize', () => {
        if (!mainWindow.isDestroyed()) {
            mainWindow.minimize();
        }
    });

    ipcMain.handle('toggle-window-visibility', async event => {
        try {
            if (mainWindow.isDestroyed()) {
                return { success: false, error: 'Window has been destroyed' };
            }

            toggleVisibility(mainWindow);
            return { success: true };
        } catch (error) {
            console.error('Error toggling window visibility:', error);
            return { success: false, error: error.message };
        }
    });

    // Snap to a preset size while keeping the window anchored to the right edge.
    ipcMain.handle('snap-window-size', async (event, preset) => {
        if (mainWindow.isDestroyed()) return { success: false };
        const { width: sw } = screen.getPrimaryDisplay().workAreaSize;
        const sizes = { compact: SNAP_COMPACT, medium: SNAP_MEDIUM, expanded: SNAP_EXPANDED };
        const size = sizes[preset] || SNAP_MEDIUM;
        const [currentX, currentY] = mainWindow.getPosition();
        const [currentW] = mainWindow.getSize();
        // Keep right edge in place so the window doesn't jump left
        const newX = currentX + currentW - size.width;
        const clampedX = Math.max(0, Math.min(newX, sw - size.width));
        mainWindow.setBounds({ x: clampedX, y: currentY, width: size.width, height: size.height }, true);
        scheduleSaveBounds(mainWindow);
        return { success: true, preset };
    });

    // Return current window bounds so the renderer can show the right active preset.
    ipcMain.handle('get-window-bounds', async () => {
        if (mainWindow.isDestroyed()) return null;
        const [x, y] = mainWindow.getPosition();
        const [width, height] = mainWindow.getSize();
        return { x, y, width, height };
    });

    // Still-frame screen grab for when the renderer has no live capture stream yet.
    ipcMain.handle('get-displays', () => {
        const primaryId = screen.getPrimaryDisplay().id;
        return screen.getAllDisplays().map((d, i) => ({
            id: String(d.id),
            label: `${d.label || `Display ${i + 1}`} (${d.size.width}×${d.size.height}${d.id === primaryId ? ', main' : ''})`,
        }));
    });

    ipcMain.handle('capture-screen-still', async () => {
        try {
            const { desktopCapturer } = require('electron');
            const display = captureDisplay(mainWindow);
            const scale = Math.min(1, 1280 / display.size.width);
            const sources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: {
                    width: Math.round(display.size.width * scale),
                    height: Math.round(display.size.height * scale),
                },
            });
            const source = sourceForDisplay(sources, display);
            if (!source || source.thumbnail.isEmpty()) {
                return { success: false, error: 'No screen source available' };
            }
            return { success: true, data: source.thumbnail.toJPEG(70).toString('base64') };
        } catch (error) {
            console.error('Error capturing screen still:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    captureDisplay,
    sourceForDisplay,
    setSessionShortcuts,
    createWindow,
    getDefaultKeybinds,
    updateGlobalShortcuts,
    setupWindowIpcHandlers,
};
