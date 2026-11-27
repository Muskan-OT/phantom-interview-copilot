const test = require('node:test');
const assert = require('node:assert/strict');
const { PanelClickThrough } = require('../src/utils/panelClickThrough');

test('opening turns click-through off; closing restores it', () => {
    const g = new PanelClickThrough();
    assert.equal(g.onPanelOpen(true), false);
    assert.equal(g.onPanelClose(false), true);
});

test('click-through that was already off stays off', () => {
    const g = new PanelClickThrough();
    assert.equal(g.onPanelOpen(false), false);
    assert.equal(g.onPanelClose(false), false);
});

test('pressing Cmd+4 again while open keeps the original state to restore', () => {
    const g = new PanelClickThrough();
    g.onPanelOpen(true);
    g.onPanelOpen(false); // second press: click-through is already off now
    assert.equal(g.onPanelClose(false), true);
});

test('a manual click-through toggle while open wins over the restore', () => {
    const g = new PanelClickThrough();
    g.onPanelOpen(true);
    g.onUserToggle(); // user turned it back on (or off) themselves
    assert.equal(g.onPanelClose(true), true);
    const h = new PanelClickThrough();
    h.onPanelOpen(true);
    h.onUserToggle();
    assert.equal(h.onPanelClose(false), false, 'the user chose off — not restored to on');
});

test('closing a panel that Cmd+4 did not open changes nothing', () => {
    const g = new PanelClickThrough();
    assert.equal(g.onPanelClose(true), true);
    assert.equal(g.onPanelClose(false), false);
});
