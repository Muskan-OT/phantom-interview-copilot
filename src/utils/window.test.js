const test = require('node:test');
const assert = require('node:assert');

// window.js needs Electron's screen and the stored preferences: both are faked here.
const displays = [
    { id: 11, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
    { id: 22, bounds: { x: -1080, y: 0, width: 1080, height: 1920 } },
];
let picked = 'auto';
const fake = (name, exports) => {
    require.cache[require.resolve(name)] = { id: name, filename: name, loaded: true, exports };
};
fake('electron', {
    BrowserWindow: function () {},
    globalShortcut: {},
    ipcMain: {},
    screen: { getAllDisplays: () => displays, getDisplayMatching: bounds => (bounds.x < 0 ? displays[1] : displays[0]) },
});
fake('../storage', { getPreferences: () => ({ screenDisplay: picked }) });
const { captureDisplay, sourceForDisplay } = require('./window');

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
