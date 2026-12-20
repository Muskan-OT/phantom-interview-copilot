const test = require('node:test');
const assert = require('node:assert');

// A stand-in for Electron's BrowserWindow that records what the overlay asks of it.
const made = [];
function FakeWindow(options) {
    const handlers = {};
    Object.assign(this, {
        options,
        calls: [],
        sent: [],
        destroyed: false,
        visible: false,
        isDestroyed: () => this.destroyed,
        setContentProtection: on => this.calls.push(['setContentProtection', on]),
        setAlwaysOnTop: () => {},
        setHiddenInMissionControl: () => {},
        loadFile: () => {},
        once: (event, fn) => (handlers[event] = fn),
        on: (event, fn) => (handlers[event] = fn),
        emit: event => handlers[event](),
        showInactive: () => (this.visible = true),
        show: () => this.calls.push(['show']),
        focus: () => this.calls.push(['focus']),
        hide: () => (this.visible = false),
        close: () => ((this.destroyed = true), handlers.closed()),
        webContents: { once: (event, fn) => (handlers[event] = fn), send: (channel, data) => this.sent.push([channel, data]), getURL: () => '' },
    });
    made.push(this);
}
FakeWindow.getAllWindows = () => [];
require.cache[require.resolve('electron')] = { id: 'electron', filename: 'electron', loaded: true, exports: { BrowserWindow: FakeWindow } };
const { showCodingAnswer, openCodingOverlay, closeCodingOverlay, setCodingOverlayVisible } = require('./codingOverlay');

test('the Code Assistant is hidden from screen sharing, off the taskbar, and never takes focus', () => {
    openCodingOverlay('', '');
    const win = made.at(-1);
    assert.deepStrictEqual(win.calls[0], ['setContentProtection', true]);
    assert.strictEqual(win.options.skipTaskbar, true);
    assert.strictEqual(win.options.show, false, 'not shown before protection is on');
    win.emit('ready-to-show');
    assert.ok(win.visible && !win.calls.some(([name]) => name === 'show' || name === 'focus'));
    closeCodingOverlay();
});

test('an answer with code opens the Code Assistant by itself and fills it once loaded', () => {
    const before = made.length;
    showCodingAnswer('Reverse a linked list', '```js\nreverse()\n```');
    assert.strictEqual(made.length, before + 1, 'opened');
    const win = made.at(-1);
    assert.deepStrictEqual(win.sent, [], 'nothing sent before the page has loaded');
    win.emit('did-finish-load');
    assert.deepStrictEqual(
        win.sent.map(([channel]) => channel),
        ['question-update', 'solution-update']
    );
    assert.strictEqual(win.sent[1][1].solution, '```js\nreverse()\n```');

    // Open already: the next answer goes to the same window.
    showCodingAnswer('Now iteratively', '```js\nloop()\n```');
    assert.strictEqual(made.length, before + 1);
    assert.strictEqual(win.sent.at(-1)[1].solution, '```js\nloop()\n```');

    // The hide shortcut hides it and brings it back.
    win.emit('ready-to-show');
    setCodingOverlayVisible(false);
    assert.strictEqual(win.visible, false);
    setCodingOverlayVisible(true);
    assert.strictEqual(win.visible, true);
    closeCodingOverlay();
});
