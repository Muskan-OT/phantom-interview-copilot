const test = require('node:test');
const assert = require('node:assert');

// window.js needs Electron's screen and the stored preferences: both are faked here.
const displays = [
    { id: 11, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
    { id: 22, bounds: { x: -1080, y: 0, width: 1080, height: 1920 } },
];
let picked = 'auto';
const held = new Set();
const fake = (name, exports) => {
    require.cache[require.resolve(name)] = { id: name, filename: name, loaded: true, exports };
};
fake('electron', {
    BrowserWindow: function () {},
    globalShortcut: {
        register: accelerator => held.add(accelerator) && true,
        unregister: accelerator => held.delete(accelerator),
        unregisterAll: () => held.clear(),
    },
    ipcMain: {},
    screen: {
        getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 720 } }),
        getAllDisplays: () => displays,
        getDisplayMatching: bounds => (bounds.x < 0 ? displays[1] : displays[0]),
    },
});
fake('../storage', { getPreferences: () => ({ screenDisplay: picked }) });
const { captureDisplay, sourceForDisplay, getDefaultKeybinds, updateGlobalShortcuts, setSessionShortcuts } = require('./window');

const windowOn = x => ({ getBounds: () => ({ x, y: 10, width: 300, height: 600 }) });

test('screen capture uses the display Phantom is on, or the picked one while it is connected (B9)', () => {
    picked = 'auto';
    assert.strictEqual(captureDisplay(windowOn(10)).id, 11);
    assert.strictEqual(captureDisplay(windowOn(-900)).id, 22);
    picked = '22';
    assert.strictEqual(captureDisplay(windowOn(10)).id, 22);
    picked = '99'; // unplugged since it was picked
    assert.strictEqual(captureDisplay(windowOn(10)).id, 11);
});

test('the capture source is the one for that display, else the first (B9)', () => {
    const sources = [
        { id: 'screen:0:0', display_id: '11' },
        { id: 'screen:1:0', display_id: '22' },
    ];
    assert.strictEqual(sourceForDisplay(sources, displays[1]).id, 'screen:1:0');
    assert.strictEqual(sourceForDisplay([{ id: 'screen:0:0', display_id: '' }], displays[1]).id, 'screen:0:0');
});

test('a shortcut without a modifier is held only during a session (B8)', () => {
    const update = keybinds => updateGlobalShortcuts(keybinds, {}, () => {}, { current: null });
    const keybinds = getDefaultKeybinds();
    update(keybinds);
    assert.ok(held.has(keybinds.emergencyErase));
    assert.ok(!held.has('Plus') && !held.has('numadd'), 'the + keys are free outside a session');

    setSessionShortcuts(true);
    assert.ok(held.has('Plus') && held.has('numadd'));
    update(keybinds); // keybinds saved mid-session
    assert.ok(held.has('Plus'));

    setSessionShortcuts(false);
    assert.ok(!held.has('Plus') && !held.has('numadd'));
    assert.ok(held.has(keybinds.emergencyErase), 'other shortcuts stay');

    update({ ...keybinds, analyzeScreen: 'Ctrl+Shift+S' });
    assert.ok(held.has('Ctrl+Shift+S'), 'with a modifier it works outside a session');
});
