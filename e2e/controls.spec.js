// Drives every global shortcut, the window buttons and the emergency-erase kill switch in the real app. Shortcuts
// are captured instead of registered with the OS, screen capture and the screen answer are stubbed, and every
// network call is refused, so nothing from this machine's screen is captured or sent anywhere.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchApp } = require('./launch');

// What the settings page saves. Sending it makes the app register its shortcuts again, into the stand-in below.
// Ctrl on every OS, so the test reads the same everywhere.
const KEYBINDS = {
    moveUp: 'Ctrl+Up',
    moveDown: 'Ctrl+Down',
    moveLeft: 'Ctrl+Left',
    moveRight: 'Ctrl+Right',
    toggleVisibility: 'Ctrl+\\',
    toggleClickThrough: 'Ctrl+M',
    nextStep: 'Ctrl+Enter',
    previousResponse: 'Ctrl+[',
    nextResponse: 'Ctrl+]',
    scrollUp: 'Ctrl+Shift+Up',
    scrollDown: 'Ctrl+Shift+Down',
    emergencyErase: 'Ctrl+Shift+E',
    analyzeScreen: 'Plus',
};

let app;
let page;
let configDir;
let close;

test.beforeEach(async () => {
    ({ app, page, configDir, close } = await launchApp());
});
test.afterEach(async () => close?.());

test('every shortcut, the window buttons and the kill switch work', async () => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));

    await app.evaluate(({ app: electronApp, globalShortcut, ipcMain }) => {
        globalShortcut.unregisterAll(); // the real ones from startup
        const shortcuts = (globalThis.__shortcuts = new Map());
        globalShortcut.register = (accelerator, callback) => (shortcuts.set(accelerator, callback), true);
        globalShortcut.unregister = accelerator => shortcuts.delete(accelerator);
        globalShortcut.unregisterAll = () => shortcuts.clear();
        globalShortcut.isRegistered = accelerator => shortcuts.has(accelerator);
        globalThis.__quits = 0;
        globalThis.__realQuit = electronApp.quit;
        electronApp.quit = () => globalThis.__quits++;
        globalThis.__images = 0;
        ipcMain.removeHandler('capture-screen-still');
        ipcMain.handle('capture-screen-still', () => ({ success: true, data: 'AAAA' }));
        ipcMain.removeHandler('send-image-content');
        ipcMain.handle('send-image-content', () => (globalThis.__images++, { success: true }));
        globalThis.fetch = async url => {
            throw new Error(`blocked in the e2e test: ${url}`);
        };
    });
    // The start screen is up once the page listens for the app's messages; the app registers its shortcuts just after.
    await expect(page.getByPlaceholder('Optional (sk-ant-...)')).toBeVisible();
    await page.evaluate(keybinds => window.electron.ipcRenderer.send('update-keybinds', keybinds), KEYBINDS);

    const held = () => app.evaluate(() => [...globalThis.__shortcuts.keys()]);
    const press = accelerator =>
        app.evaluate(async (_electron, key) => {
            const callback = globalThis.__shortcuts.get(key);
            if (!callback) throw new Error(`no shortcut registered for ${key}`);
            await callback();
        }, accelerator);
    const mainWindow = await app.browserWindow(page);
    const windowState = () => mainWindow.evaluate(w => ({ position: w.getPosition(), visible: w.isVisible(), minimized: w.isMinimized() }));
    const appState = key => page.evaluate(k => document.querySelector('phantom-app')[k], key);

    await test.step('all 12 modifier shortcuts are registered, and + is free before a session (B8)', async () => {
        await expect.poll(held).toEqual(expect.arrayContaining(Object.values(KEYBINDS).filter(k => k !== 'Plus')));
        expect(await held()).not.toContain('Plus');
        expect(await held()).not.toContain('numadd');
    });

    await test.step('changing a shortcut in Settings, or resetting them all, keeps the kill switch', async () => {
        await page.evaluate(() => (document.querySelector('phantom-app').currentView = 'customize'));
        const field = page.getByRole('textbox', { name: 'Toggle Click-through' });
        await field.focus();
        await field.press('Control+Alt+J');
        await expect.poll(held).toEqual(expect.arrayContaining(['Ctrl+Alt+J', 'Ctrl+Shift+E']));
        expect(await held()).not.toContain('Ctrl+M');
        await expect(page.getByRole('textbox', { name: 'Emergency Erase' })).toHaveValue('Ctrl+Shift+E');

        await page.getByRole('button', { name: 'Reset to defaults' }).click();
        await expect.poll(held).toEqual(expect.arrayContaining(['Ctrl+M', 'Ctrl+Shift+E']));
        expect(await held()).not.toContain('Ctrl+Alt+J');

        await page.evaluate(keybinds => window.electron.ipcRenderer.send('update-keybinds', keybinds), KEYBINDS);
        await page.evaluate(() => (document.querySelector('phantom-app').currentView = 'main'));
        await expect(page.getByPlaceholder('Optional (sk-ant-...)')).toBeVisible();
    });

    await test.step('the move shortcuts move the window', async () => {
        for (const [accelerator, axis, sign] of [
            ['Ctrl+Up', 1, -1],
            ['Ctrl+Down', 1, 1],
            ['Ctrl+Left', 0, -1],
            ['Ctrl+Right', 0, 1],
        ]) {
            const before = (await windowState()).position[axis];
            await press(accelerator);
            await expect.poll(async () => Math.sign((await windowState()).position[axis] - before), { message: accelerator }).toBe(sign);
        }
    });

    await test.step('Ctrl+\\ hides then shows the window', async () => {
        await press('Ctrl+\\');
        await expect.poll(async () => (await windowState()).visible).toBe(false);
        await press('Ctrl+\\');
        await expect.poll(async () => (await windowState()).visible).toBe(true);
    });

    await test.step('Ctrl+M toggles click-through and the page hears it', async () => {
        await press('Ctrl+M');
        await expect.poll(() => appState('_isClickThrough')).toBe(true);
        await press('Ctrl+M');
        await expect.poll(() => appState('_isClickThrough')).toBe(false);
    });

    await test.step('the minimize button minimizes the window', async () => {
        // Counted as well as checked: without a window manager (CI's virtual screen) a window cannot be minimized.
        await mainWindow.evaluate(w => {
            const minimize = w.minimize.bind(w);
            globalThis.__minimizes = 0;
            w.minimize = () => (globalThis.__minimizes++, minimize());
        });
        await page.getByTitle('Minimize').click();
        await expect.poll(() => app.evaluate(() => globalThis.__minimizes)).toBe(1);
        if (process.platform !== 'linux') await expect.poll(async () => (await windowState()).minimized).toBe(true);
        await mainWindow.evaluate(w => w.restore());
        await expect.poll(async () => (await windowState()).minimized).toBe(false);
    });

    await test.step('Ctrl+Enter without a key stays on the start screen', async () => {
        await press('Ctrl+Enter');
        await page.waitForTimeout(500);
        expect(await appState('currentView')).toBe('main');
    });

    await test.step('Ctrl+Enter with a key starts a session, which holds + and numpad + (B8)', async () => {
        await page.getByPlaceholder('Optional (sk-ant-...)').fill('test-key');
        await press('Ctrl+Enter');
        await expect.poll(() => appState('currentView')).toBe('assistant');
        await expect.poll(held).toEqual(expect.arrayContaining(['Plus', 'numadd']));
    });

    await test.step('Ctrl+[ and Ctrl+] move between answers, Ctrl+Shift+Down and Up scroll', async () => {
        const long = Array.from({ length: 120 }, (_, i) => `Line ${i} of a long answer.`).join('\n\n');
        for (const text of ['First answer', 'Second answer', long]) {
            await mainWindow.evaluate((w, t) => w.webContents.send('new-response', t), text);
        }
        await expect.poll(() => appState('currentResponseIndex')).toBe(2);
        await press('Ctrl+[');
        await expect.poll(() => appState('currentResponseIndex')).toBe(1);
        await press('Ctrl+]');
        await expect.poll(() => appState('currentResponseIndex')).toBe(2);

        const scrollTop = () =>
            page.evaluate(
                () =>
                    document.querySelector('phantom-app').shadowRoot.querySelector('assistant-view').shadowRoot.querySelector('.response-container')
                        .scrollTop
            );
        await expect(page.locator('.response-container')).toContainText('Line 119');
        const top = await scrollTop();
        await press('Ctrl+Shift+Down');
        await expect.poll(scrollTop).toBeGreaterThan(top);
        const down = await scrollTop();
        await press('Ctrl+Shift+Up');
        await expect.poll(scrollTop).toBeLessThan(down);
    });

    await test.step('+ and numpad + capture the screen and send it for an answer', async () => {
        await press('Plus');
        await expect.poll(() => app.evaluate(() => globalThis.__images)).toBe(1);
        await press('numadd');
        await expect.poll(() => app.evaluate(() => globalThis.__images)).toBe(2);
    });

    await test.step('the [hide] button hides the window', async () => {
        await page.getByRole('button', { name: '[hide]' }).click();
        await expect.poll(async () => (await windowState()).visible).toBe(false);
        await press('Ctrl+\\');
        await expect.poll(async () => (await windowState()).visible).toBe(true);
    });

    await test.step('the listening toggle reaches main and flips', async () => {
        const flips = await page.evaluate(async () => {
            const view = document.querySelector('phantom-app').shadowRoot.querySelector('assistant-view');
            await view._toggleListening();
            const first = view._listening;
            await view._toggleListening();
            return [first, view._listening];
        });
        expect(typeof flips[0]).toBe('boolean');
        expect(flips[1]).toBe(!flips[0]);
    });

    await test.step('the answer-length button and Ctrl+Shift+L save the setting', async () => {
        const prefsPath = path.join(configDir, 'preferences.json');
        const length = () => (fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf8')).answerLength : 'full');
        const first = length();
        await page.evaluate(() => document.querySelector('phantom-app').shadowRoot.querySelector('assistant-view')._cycleAnswerLength());
        await expect.poll(length).not.toBe(first);
        const second = length();
        await page.keyboard.press('Control+Shift+L');
        await expect.poll(length).not.toBe(second);
    });

    await test.step('the coding overlay opens and closes, and shortcuts still reach the main window while it is open (B10)', async () => {
        const overlayOpen = () =>
            app.evaluate(({ BrowserWindow }) =>
                BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.webContents.getURL().endsWith('coding-overlay.html'))
            );
        const toggle = () =>
            page.evaluate(() => document.querySelector('phantom-app').shadowRoot.querySelector('assistant-view')._toggleCodingOverlay());
        await toggle();
        await expect.poll(overlayOpen).toBe(true);
        const index = await appState('currentResponseIndex');
        await press('Ctrl+[');
        await expect.poll(() => appState('currentResponseIndex')).toBe(index - 1);
        await toggle();
        await expect.poll(overlayOpen).toBe(false);
    });

    await test.step('a changed keybind is registered in place of the old one, and shortcuts left out keep their defaults', async () => {
        await page.evaluate(() => window.electron.ipcRenderer.send('update-keybinds', { nextStep: 'Ctrl+Alt+K' }));
        await expect.poll(held).toEqual(expect.arrayContaining(['Ctrl+Alt+K', 'Ctrl+Shift+E', 'Plus']));
        expect(await held()).not.toContain('Ctrl+Enter');
    });

    await test.step('ending the session leaves the live view and frees + (B8)', async () => {
        await page.getByRole('button', { name: 'Menu' }).click();
        await page.getByTitle('End session and get debrief').click();
        await expect.poll(() => appState('currentView')).not.toBe('assistant');
        await expect.poll(held).not.toContain('Plus');
        expect(await held()).not.toContain('numadd');
        expect(await held()).toContain('Ctrl+Shift+E');
    });

    await test.step('the close button on the start screen quits the app', async () => {
        await page.evaluate(() => (document.querySelector('phantom-app').currentView = 'main'));
        await page.getByTitle('Close').click();
        await expect.poll(() => app.evaluate(() => globalThis.__quits)).toBe(1);
    });

    expect(
        // The app's update check reads package.json from GitHub at startup, which answers 404 while the repository is private (R3).
        errors.filter(e => !/Electron Security Warning|raw\.githubusercontent\.com\/.*\/package\.json/.test(e)),
        'page errors'
    ).toEqual([]);

    await test.step('the kill switch hides the window, erases keys and history, then quits, even with the page frozen', async () => {
        await app.evaluate(({ app: electronApp }) => (electronApp.quit = globalThis.__realQuit));
        const history = path.join(configDir, 'history', '1765000000000.json');
        const preferences = path.join(configDir, 'preferences.json');
        await page.evaluate(() => window.phantom.storage.updatePreference('customPrompt', 'MY-CV: ten years of secret projects'));
        expect(fs.readFileSync(preferences, 'utf8')).toContain('MY-CV');
        fs.writeFileSync(path.join(configDir, 'credentials.json'), JSON.stringify({ apiKey: 'test-openai-key', claudeApiKey: 'test-claude-key' }));
        fs.writeFileSync(history, JSON.stringify({ sessionId: '1765000000000', conversationHistory: [{ transcription: 'secret' }] }));
        expect(await page.evaluate(() => window.phantom.storage.getApiKey())).toBe('test-openai-key'); // moves the keys into credentials.enc where available (S3)

        // Freeze the page for 2 s, as a long render would, then press the kill switch.
        await page.evaluate(() =>
            setTimeout(() => {
                const end = Date.now() + 2000;
                while (Date.now() < end);
            })
        );
        await page.waitForTimeout(100);
        const exited = app.waitForEvent('close', { timeout: 5000 });
        const pressedAt = Date.now();
        const hiddenAtOnce = await app.evaluate(({ BrowserWindow }) => {
            const main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/index.html'));
            globalThis.__shortcuts.get('Ctrl+Shift+E')();
            return !main.isVisible();
        });
        expect(hiddenAtOnce, 'window hidden at once').toBe(true);
        await exited;
        expect(Date.now() - pressedAt, 'ms until the app quit').toBeLessThan(3000);
        for (const file of ['credentials.json', 'credentials.enc', path.join('history', '1765000000000.json')]) {
            expect(fs.existsSync(path.join(configDir, file)), `${file} left after the kill switch`).toBe(false);
        }
        expect(fs.existsSync(preferences) ? fs.readFileSync(preferences, 'utf8') : '', 'the CV is erased too').not.toContain('MY-CV');
    });
});
