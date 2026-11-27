const { BrowserWindow, globalShortcut, ipcMain, screen } = require('electron');
const path = require('node:path');
const storage = require('../storage');

let mouseEventsIgnored = false;
// Team speaker panel: click-through is turned off while Cmd+4 has the panel open (see panelClickThrough.js).
const { PanelClickThrough } = require('./panelClickThrough');
const panelClickThrough = new PanelClickThrough();

function applyClickThrough(mainWindow, ignored) {
    if (mainWindow.isDestroyed() || ignored === mouseEventsIgnored) return;
    mouseEventsIgnored = ignored;
    if (ignored) mainWindow.setIgnoreMouseEvents(true, { forward: true });
    else mainWindow.setIgnoreMouseEvents(false);
    mainWindow.webContents.send('click-through-toggled', mouseEventsIgnored);
}
// Bounds to return to when un-maximizing; null while not maximized.
let restoreBounds = null;

// Snap presets (width × height). User can cycle between them or resize freely.
const SNAP_COMPACT  = { width: 300,  height: 680 };
const SNAP_MEDIUM   = { width: 460,  height: 620 };
const SNAP_EXPANDED = { width: 760,  height: 700 };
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
    const { width: sw } = screen.getPrimaryDisplay().workAreaSize;

    if (saved && saved.width >= MIN_WINDOW_SIZE.width && saved.height >= MIN_WINDOW_SIZE.height) {
        // Restore onto whichever display it was on (clamped in case that display changed or was unplugged)
        const area = screen.getDisplayMatching(saved).workArea;
        const width = Math.min(saved.width, area.width);
        const height = Math.min(saved.height, area.height);
        const x = Math.max(area.x, Math.min(saved.x, area.x + area.width - width));
        const y = Math.max(area.y, Math.min(saved.y, area.y + area.height - height));
        return { x, y, width, height };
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

// Shows the window on the Space the user is currently on (restoring it if minimized). It then stays on
// that Space — pinning to all Spaces for a moment is what moves it, and unpinning keeps it there.
function showOnCurrentSpace(win) {
    if (win.isMinimized()) win.restore();
    if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        win.showInactive();
        setTimeout(() => {
            if (!win.isDestroyed()) win.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: true, skipTransformProcessType: true });
        }, 150);
    } else {
        win.showInactive();
    }
}

function createWindow(sendToRenderer, geminiSessionRef) {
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
            nodeIntegration: true,
            contextIsolation: false,
            backgroundThrottling: false,
            enableBlinkFeatures: 'GetDisplayMedia',
            webSecurity: true,
            allowRunningInsecureContent: false,
        },
        backgroundColor: '#00000000',
    });

    // Persist position and size whenever the user moves or resizes the window.
    mainWindow.on('move',   () => scheduleSaveBounds(mainWindow));
    mainWindow.on('resize', () => scheduleSaveBounds(mainWindow));

    const { session, desktopCapturer } = require('electron');
    session.defaultSession.setDisplayMediaRequestHandler(
        (request, callback) => {
            desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
                callback({ video: sources[0], audio: 'loopback' });
            });
        },
        { useSystemPicker: true }
    );

    mainWindow.setContentProtection(true);
    // Stay on the Space it was placed on (don't follow the user between desktops), but still be
    // allowed on top of full-screen apps.
    mainWindow.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: true, skipTransformProcessType: true });

    // Hide from Windows taskbar
    if (process.platform === 'win32') {
        try {
            mainWindow.setSkipTaskbar(true);
        } catch (error) {
            console.warn('Could not hide from taskbar:', error.message);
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

            updateGlobalShortcuts(keybinds, mainWindow, sendToRenderer, geminiSessionRef);
        }, 150);
    });

    setupWindowIpcHandlers(mainWindow, sendToRenderer, geminiSessionRef);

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
        answerNow: isMac ? 'Cmd+1' : 'Ctrl+1',
        analyzePrimaryScreen: isMac ? 'Cmd+2' : 'Ctrl+2',
        discardHeard: isMac ? 'Cmd+3' : 'Ctrl+3',
        markTeammate: isMac ? 'Cmd+4' : 'Ctrl+4',
    };
}

// Registers one global shortcut and logs the real outcome — globalShortcut.register()
// returns false (rather than throwing) when the accelerator is invalid or already taken
// by another app, so callers must check the return value instead of assuming success.
function registerShortcut(accelerator, handler, label) {
    if (!accelerator) return;
    try {
        if (globalShortcut.register(accelerator, handler)) {
            console.log(`Registered ${label}: ${accelerator}`);
        } else {
            console.warn(`Failed to register ${label} (${accelerator}) - invalid accelerator, or already in use by another app.`);
        }
    } catch (error) {
        console.error(`Failed to register ${label} (${accelerator}):`, error);
    }
}

function updateGlobalShortcuts(keybinds, mainWindow, sendToRenderer, geminiSessionRef) {
    console.log('Updating global shortcuts with:', keybinds);

    // Unregister all existing shortcuts
    globalShortcut.unregisterAll();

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
    registerShortcut(keybinds.toggleVisibility, () => {
        if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
            mainWindow.hide();
        } else {
            showOnCurrentSpace(mainWindow);
        }
    }, 'toggleVisibility');

    // Register toggle click-through shortcut
    registerShortcut(keybinds.toggleClickThrough, () => {
        panelClickThrough.onUserToggle();
        mouseEventsIgnored = !mouseEventsIgnored;
        if (mouseEventsIgnored) {
            mainWindow.setIgnoreMouseEvents(true, { forward: true });
            console.log('Mouse events ignored');
        } else {
            mainWindow.setIgnoreMouseEvents(false);
            console.log('Mouse events enabled');
        }
        mainWindow.webContents.send('click-through-toggled', mouseEventsIgnored);
    }, 'toggleClickThrough');

    // Register next step shortcut (either starts session or takes screenshot based on view)
    registerShortcut(keybinds.nextStep, async () => {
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
    }, 'nextStep');

    // Register previous response shortcut
    registerShortcut(keybinds.previousResponse, () => {
        console.log('Previous response shortcut triggered');
        sendToRenderer('navigate-previous-response');
    }, 'previousResponse');

    // Register next response shortcut
    registerShortcut(keybinds.nextResponse, () => {
        console.log('Next response shortcut triggered');
        sendToRenderer('navigate-next-response');
    }, 'nextResponse');

    // Register scroll up shortcut
    registerShortcut(keybinds.scrollUp, () => {
        console.log('Scroll up shortcut triggered');
        sendToRenderer('scroll-response-up');
    }, 'scrollUp');

    // Register scroll down shortcut
    registerShortcut(keybinds.scrollDown, () => {
        console.log('Scroll down shortcut triggered');
        sendToRenderer('scroll-response-down');
    }, 'scrollDown');

    // Register emergency erase shortcut
    registerShortcut(keybinds.emergencyErase, () => {
        console.log('Emergency Erase triggered!');
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.hide();

            if (geminiSessionRef.current) {
                geminiSessionRef.current.close();
                geminiSessionRef.current = null;
            }

            sendToRenderer('clear-sensitive-data');

            setTimeout(() => {
                const { app } = require('electron');
                app.quit();
            }, 300);
        }
    }, 'emergencyErase');

    // Answer now: answer immediately with what has been heard so far (global, works from any app).
    registerShortcut(keybinds.answerNow, () => {
        console.log('Answer now shortcut triggered');
        require('./openai').answerNow().catch(error => console.error('Error answering now:', error));
    }, 'answerNow');

    // Discard heard: drop everything heard since the last answer without sending it (global).
    registerShortcut(keybinds.discardHeard, () => {
        console.log('Discard heard shortcut triggered');
        try {
            require('./openai').discardHeard();
        } catch (error) {
            console.error('Error discarding heard speech:', error);
        }
    }, 'discardHeard');

    // Speaker panel (Team Meeting): shows the overlay and opens the panel where voices are assigned
    // to participants (global). The keybind id stays "markTeammate" so saved keybinds keep working.
    registerShortcut(keybinds.markTeammate, () => {
        console.log('Speaker panel shortcut triggered');
        try {
            if (require('./openai').openSpeakerPanel()) {
                if (!mainWindow.isVisible() || mainWindow.isMinimized()) showOnCurrentSpace(mainWindow);
                applyClickThrough(mainWindow, panelClickThrough.onPanelOpen(mouseEventsIgnored));
            }
        } catch (error) {
            console.error('Error opening speaker panel:', error);
        }
    }, 'markTeammate');

    // Analyze main display: grab the primary display (the Mac's first screen) and answer from it.
    registerShortcut(keybinds.analyzePrimaryScreen, () => {
        if (mainWindow.isDestroyed()) return;
        console.log('Analyze main display shortcut triggered');
        mainWindow.webContents.executeJavaScript(`phantom.handleShortcut('analyze-primary-screen');`).catch(error => {
            console.error('Error handling analyze main display shortcut:', error);
        });
    }, 'analyzePrimaryScreen');

    // Register analyze screen shortcut (global: fires even when another app has focus)
    if (keybinds.analyzeScreen) {
        const analyzeScreen = () => {
            if (mainWindow.isDestroyed()) return;
            console.log('Analyze screen shortcut triggered');
            mainWindow.webContents.executeJavaScript(`phantom.handleShortcut('analyze-screen');`).catch(error => {
                console.error('Error handling analyze screen shortcut:', error);
            });
        };

        // The numpad "+" is a separate key, so bind it too when the main "+" is used.
        const accelerators = [keybinds.analyzeScreen];
        if (keybinds.analyzeScreen === 'Plus') accelerators.push('numadd');

        for (const accelerator of accelerators) {
            try {
                if (globalShortcut.register(accelerator, analyzeScreen)) {
                    console.log(`Registered analyzeScreen: ${accelerator}`);
                } else {
                    console.warn(`analyzeScreen shortcut ${accelerator} is already taken by another app`);
                }
            } catch (error) {
                console.error(`Failed to register analyzeScreen (${accelerator}):`, error);
            }
        }
    }
}

function setupWindowIpcHandlers(mainWindow, sendToRenderer, geminiSessionRef) {
    // Team speaker panel closed: restore the click-through state from before Cmd+4 opened it.
    ipcMain.on('team:panel-closed', () => {
        applyClickThrough(mainWindow, panelClickThrough.onPanelClose(mouseEventsIgnored));
    });

    ipcMain.on('view-changed', (event, view) => {
        if (!mainWindow.isDestroyed()) {
            if (view !== 'assistant') {
                mainWindow.setIgnoreMouseEvents(false);
            }
        }
    });

    // Maximize toggle: fill the work area of the display the window is on, or restore the previous bounds.
    // (Native maximize is unreliable for transparent frameless windows on macOS, so do it manually.)
    ipcMain.handle('window-toggle-maximize', () => {
        if (mainWindow.isDestroyed()) return { maximized: false };
        if (restoreBounds) {
            mainWindow.setBounds(restoreBounds, true);
            restoreBounds = null;
        } else {
            restoreBounds = mainWindow.getBounds();
            mainWindow.setBounds(screen.getDisplayMatching(restoreBounds).workArea, true);
        }
        scheduleSaveBounds(mainWindow);
        return { maximized: !!restoreBounds };
    });

    ipcMain.handle('window-minimize', () => {
        if (!mainWindow.isDestroyed()) {
            mainWindow.minimize();
        }
    });

    ipcMain.on('update-keybinds', (event, newKeybinds) => {
        if (!mainWindow.isDestroyed()) {
            updateGlobalShortcuts(newKeybinds, mainWindow, sendToRenderer, geminiSessionRef);
        }
    });

    ipcMain.handle('toggle-window-visibility', async event => {
        try {
            if (mainWindow.isDestroyed()) {
                return { success: false, error: 'Window has been destroyed' };
            }

            if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
                mainWindow.hide();
            } else {
                showOnCurrentSpace(mainWindow);
            }
            return { success: true };
        } catch (error) {
            console.error('Error toggling window visibility:', error);
            return { success: false, error: error.message };
        }
    });

    // Snap to a preset size while keeping the window anchored to the right edge.
    ipcMain.handle('snap-window-size', async (event, preset) => {
        if (mainWindow.isDestroyed()) return { success: false };
        const area = screen.getDisplayMatching(mainWindow.getBounds()).workArea;
        const sizes = { compact: SNAP_COMPACT, medium: SNAP_MEDIUM, expanded: SNAP_EXPANDED };
        const size = sizes[preset] || SNAP_MEDIUM;
        const [currentX, currentY] = mainWindow.getPosition();
        const [currentW] = mainWindow.getSize();
        // Keep right edge in place so the window doesn't jump left, and stay on the current display
        const newX = currentX + currentW - size.width;
        const clampedX = Math.max(area.x, Math.min(newX, area.x + area.width - size.width));
        restoreBounds = null;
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
    // "Select Area": drag a rectangle on screen, get back just that area as a jpeg.
    ipcMain.handle('capture-screen-region', async () => {
        try {
            return await require('./regionSelect').captureRegion();
        } catch (error) {
            console.error('Error capturing screen region:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('capture-screen-still', async () => {
        try {
            const { desktopCapturer } = require('electron');
            const display = screen.getPrimaryDisplay();
            const scale = Math.min(1, 1920 / display.size.width);
            const sources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: {
                    width: Math.round(display.size.width * scale),
                    height: Math.round(display.size.height * scale),
                },
            });
            const source = sources.find(s => s.display_id === String(display.id)) || sources[0];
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
    createWindow,
    getDefaultKeybinds,
    updateGlobalShortcuts,
    setupWindowIpcHandlers,
};
