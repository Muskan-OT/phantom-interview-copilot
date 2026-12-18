// Starts the real app for an e2e test, with a throwaway home folder (config, keys, history) and user-data folder,
// and onboarding already done, so a test never touches the user's own Phantom data.
const { _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// fakeOpenAI: preload a stand-in for OpenAI's API and live-audio socket into the main process (fakeOpenAI.js).
// args: extra Chromium switches, such as a fake microphone.
async function launchApp({ fakeOpenAI = false, args = [] } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-e2e-'));
    const configDir =
        {
            win32: path.join(home, 'AppData', 'Roaming', 'phantom-config'),
            darwin: path.join(home, 'Library', 'Application Support', 'phantom-config'),
        }[process.platform] || path.join(home, '.config', 'phantom-config');
    fs.mkdirSync(path.join(configDir, 'history'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ configVersion: 1, onboarded: true, layout: 'normal' }));
    const app = await electron.launch({
        args: [
            ...(fakeOpenAI ? ['-r', path.join(__dirname, 'fakeOpenAI.js')] : []),
            ...args,
            `--user-data-dir=${path.join(home, 'userData')}`,
            path.join(__dirname, '..'),
        ],
        env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    const page = await app.firstWindow();
    const close = async () => {
        // A test may have replaced app.quit; Playwright closes the app through it.
        await app.evaluate(({ app: electronApp }) => globalThis.__realQuit && (electronApp.quit = globalThis.__realQuit)).catch(() => {});
        await app.close().catch(() => {});
        fs.rmSync(home, { recursive: true, force: true });
    };
    return { app, page, home, configDir, close };
}

module.exports = { launchApp };
