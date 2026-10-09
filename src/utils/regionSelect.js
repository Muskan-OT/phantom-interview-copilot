// Drag-to-select screen capture for "Select Area".
//
// Shows a transparent, capture-protected selection layer over the display under the cursor,
// lets the user drag a rectangle, then captures that display at native resolution and crops
// the selected area. Capture-protected windows (this layer, the overlay) are excluded from
// the capture, so they never cover the question.
const { BrowserWindow, desktopCapturer, ipcMain, screen } = require('electron');
const path = require('node:path');

// Long-edge cap for the cropped image: keeps small code legible without sending huge images.
const MAX_EDGE = 2000;

let selectionWindow = null;

function isValidRect(rect, bounds) {
    return (
        rect &&
        ['x', 'y', 'width', 'height'].every(k => typeof rect[k] === 'number' && Number.isFinite(rect[k])) &&
        rect.width >= 10 &&
        rect.height >= 10 &&
        rect.x >= 0 &&
        rect.y >= 0 &&
        rect.x + rect.width <= bounds.width + 1 &&
        rect.y + rect.height <= bounds.height + 1
    );
}

// Resolves to { display, rect } with rect in DIPs relative to the display, or null if cancelled.
function selectRegion() {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { bounds } = display;

    const win = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        enableLargerThanScreen: true,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'regionSelectPreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    selectionWindow = win;

    // Hidden from screen sharing, like the overlay; above everything, including full-screen apps and the menu bar.
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    if (process.platform === 'darwin') win.setHiddenInMissionControl(true);
    win.loadFile(path.join(__dirname, '../region-select.html'));
    win.once('ready-to-show', () => {
        win.setBounds(bounds);
        win.show();
        win.focus();
    });

    return new Promise(resolve => {
        let settled = false;
        const finish = rect => {
            if (settled) return;
            settled = true;
            ipcMain.removeListener('region-select:done', onDone);
            ipcMain.removeListener('region-select:cancel', onCancel);
            selectionWindow = null;
            if (!win.isDestroyed()) win.close();
            resolve(rect ? { display, rect } : null);
        };
        const fromThisWindow = event => !win.isDestroyed() && event.sender === win.webContents;
        const onDone = (event, rect) => {
            if (!fromThisWindow(event)) return;
            finish(isValidRect(rect, bounds) ? rect : null);
        };
        const onCancel = event => {
            if (fromThisWindow(event)) finish(null);
        };

        ipcMain.on('region-select:done', onDone);
        ipcMain.on('region-select:cancel', onCancel);
        win.on('closed', () => finish(null));
    });
}

// Returns { success: true, data: <jpeg base64> }, { success: false, cancelled: true }, or { success: false, error }.
async function captureRegion() {
    if (selectionWindow) return { success: false, error: 'Already selecting an area' };

    const selected = await selectRegion();
    if (!selected) return { success: false, cancelled: true };
    const { display, rect } = selected;

    // Give the selection layer a moment to disappear before capturing.
    await new Promise(resolve => setTimeout(resolve, 100));

    const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
            width: Math.round(display.bounds.width * display.scaleFactor),
            height: Math.round(display.bounds.height * display.scaleFactor),
        },
    });
    const source = sources.find(s => s.display_id === String(display.id)) || sources[0];
    if (!source || source.thumbnail.isEmpty()) {
        return { success: false, error: 'No screen source available (check Screen Recording permission)' };
    }

    // The thumbnail may not be exactly the requested size, so map DIPs to its actual pixels.
    const full = source.thumbnail;
    const { width: imgW, height: imgH } = full.getSize();
    const sx = imgW / display.bounds.width;
    const sy = imgH / display.bounds.height;
    const x = Math.max(0, Math.round(rect.x * sx));
    const y = Math.max(0, Math.round(rect.y * sy));
    let cropped = full.crop({
        x,
        y,
        width: Math.min(imgW - x, Math.round(rect.width * sx)),
        height: Math.min(imgH - y, Math.round(rect.height * sy)),
    });

    const { width, height } = cropped.getSize();
    const longEdge = Math.max(width, height);
    if (longEdge > MAX_EDGE) {
        const k = MAX_EDGE / longEdge;
        cropped = cropped.resize({ width: Math.round(width * k), height: Math.round(height * k), quality: 'best' });
    }

    return { success: true, data: cropped.toJPEG(90).toString('base64') };
}

module.exports = { captureRegion };
