const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Load the preload against a fake electron module and keep the API it exposes.
const ipc = new EventEmitter();
ipc.invokes = [];
ipc.sends = [];
ipc.invoke = async (...args) => (ipc.invokes.push(args), 'ok');
ipc.send = (...args) => ipc.sends.push(args);
let exposed = null;
const fakeElectron = { ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (name, api) => (exposed = { name, api }) } };
require.cache[require.resolve('electron')] = { id: 'electron', filename: 'electron', loaded: true, exports: fakeElectron };
require('./preload');
const bridge = exposed.api.ipcRenderer;

test('the preload exposes window.electron with the platform', () => {
    assert.strictEqual(exposed.name, 'electron');
    assert.strictEqual(exposed.api.platform, process.platform);
});

test('invoke forwards allowlisted channels and rejects others without sending them', async () => {
    assert.strictEqual(await bridge.invoke('storage:get-preferences', 1, { a: 2 }), 'ok');
    assert.deepStrictEqual(ipc.invokes.pop(), ['storage:get-preferences', 1, { a: 2 }]);
    await assert.rejects(bridge.invoke('storage:read-any-file', '../../x'), /not allowed/);
    assert.strictEqual(ipc.invokes.length, 0);
});

test('send forwards allowlisted channels and throws on others', () => {
    assert.strictEqual(bridge.send('view-changed', 'assistant'), undefined);
    assert.deepStrictEqual(ipc.sends.pop(), ['view-changed', 'assistant']);
    assert.throws(() => bridge.send('quit-application'), /not allowed/);
    assert.strictEqual(ipc.sends.length, 0);
});

test('on hides the IPC event from the page and returns a working unsubscribe', () => {
    const calls = [];
    const unsubscribe = bridge.on('update-status', (...args) => calls.push(args));
    ipc.emit('update-status', { sender: ipc }, 'Listening...');
    assert.deepStrictEqual(calls, [[null, 'Listening...']]);
    assert.strictEqual(unsubscribe(), undefined, 'unsubscribe must not hand the page the real ipcRenderer');
    ipc.emit('update-status', { sender: ipc }, 'again');
    assert.strictEqual(calls.length, 1);
    assert.throws(() => bridge.on('some-other-channel', () => {}), /not allowed/);
    assert.throws(() => bridge.removeAllListeners('some-other-channel'), /not allowed/);
});

// The page's own code: the scripts index.html loads, and every module they import (vendored assets excluded).
function pageSources() {
    const sources = new Map();
    const visit = file => {
        if (sources.has(file) || file.includes(`${path.sep}assets${path.sep}`)) return;
        const source = fs.readFileSync(file, 'utf8');
        sources.set(file, source);
        for (const [, spec] of source.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) visit(path.resolve(path.dirname(file), spec));
    };
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    for (const [, src] of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) visit(path.join(__dirname, src));
    return [...sources].map(([file, source]) => ({ file: path.relative(__dirname, file), source }));
}

test('every IPC channel the page uses is allowlisted in the preload', async () => {
    const used = [];
    for (const { file, source } of pageSources()) {
        // \s* lets the scan see calls split across lines, such as `ipcRenderer\n.invoke('generate-debrief')`.
        for (const [, method, channel] of source.matchAll(/ipcRenderer\s*\.(invoke|send|on|removeAllListeners)\(\s*['"`]([^'"`]+)['"`]/g)) {
            used.push({ file, method, channel });
        }
    }
    assert.ok(used.length > 50, `found only ${used.length} IPC calls; did the scan break?`);
    for (const { file, method, channel } of used) {
        const where = `${file}: ${method}('${channel}')`;
        if (method === 'invoke') await assert.doesNotReject(bridge.invoke(channel), where);
        else if (method === 'send') assert.doesNotThrow(() => bridge.send(channel), where);
        else assert.doesNotThrow(() => bridge.on(channel, () => {})(), where);
    }
});

test('page code calls only bridge methods, always with a literal channel', () => {
    for (const { file, source } of pageSources()) {
        for (const [call, method] of source.matchAll(/ipcRenderer\s*\.\s*(\w+)\(\s*(?:['"`])?/g)) {
            assert.ok(Object.keys(bridge).includes(method), `${file}: ipcRenderer.${method} does not exist on the bridge`);
            assert.match(call, /['"`]$/, `${file}: ipcRenderer.${method} with a computed channel cannot be checked against the allowlist`);
        }
    }
});

test('page code does not use Node', () => {
    for (const { file, source } of pageSources()) {
        assert.doesNotMatch(source, /\bwindow\.require\b|(^|[^.\w])require\(|(^|[^.\w])process\./m, file);
    }
});
