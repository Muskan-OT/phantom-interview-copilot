// The macOS call-audio helper (SystemAudioDump) watchdog through openai.js, with Electron, storage
// and child_process stubbed: a helper that exits on its own is restarted with backoff, a permission
// error is reported instead of retried, and a deliberate stop never restarts it.
const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { EventEmitter } = require('events');
const { CALL_AUDIO_STATUS, helperExitReason } = require('../src/utils/callAudioWatch');

// Fake child processes: `pkill` exits at once; the helper runs until it is killed or the test exits it.
const spawned = [];
function fakeSpawn(cmd) {
    const proc = new EventEmitter();
    proc.cmd = cmd;
    proc.pid = 1000 + spawned.length;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => setImmediate(() => proc.emit('close', null));
    spawned.push(proc);
    if (cmd === 'pkill') setImmediate(() => proc.emit('close', 0));
    return proc;
}
const helpers = () => spawned.filter(p => p.cmd !== 'pkill');

const handlers = {};
const statuses = [];
const origLoad = Module._load;
Module._load = function (req, ...rest) {
    if (req === 'child_process') return { spawn: fakeSpawn };
    if (req === 'electron') {
        return {
            BrowserWindow: {
                getAllWindows: () => [{ webContents: { send: (channel, data) => channel === 'update-status' && statuses.push(data) } }],
            },
            ipcMain: { handle: (name, fn) => (handlers[name] = fn), on() {} },
            app: { isPackaged: false },
        };
    }
    if (req === '../storage') {
        return {
            getApiKey: () => 'sk-test',
            getClaudeApiKey: () => '',
            getDeepgramApiKey: () => 'dg-test',
            getPreferences: () => ({}),
            updatePreference() {},
            saveSession() {},
            getSession() {},
        };
    }
    return origLoad.call(this, req, ...rest);
};
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
Object.defineProperty(process, 'platform', { value: 'darwin' });
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
// The stubs stay on until the end: openai.js requires electron again when it starts the helper.
const openai = require('../src/utils/openai');

const sent = [];
const sessionRef = { current: { sendAudio: data => sent.push(data) } };
openai.setupGeminiIpcHandlers(sessionRef);
const invoke = (name, ...args) => handlers[name]({}, ...args);

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check, what) {
    for (let i = 0; i < 500; i++) {
        if (check()) return;
        await tick();
    }
    throw new Error(`timed out waiting for ${what}`);
}
const CHUNK = Buffer.alloc(24000 * 2 * 2 * 0.1); // 100ms of 24kHz 16-bit stereo

async function startCapture() {
    const before = helpers().length;
    assert.deepEqual(await invoke('start-macos-audio'), { success: true });
    assert.equal(helpers().length, before + 1);
    return helpers().at(-1);
}
// Advances time well past any restart delay and lets queued work run.
async function waitLong() {
    mock.timers.tick(60_000);
    for (let i = 0; i < 20; i++) await tick();
}

test('helperExitReason: macOS capture refusals are permission errors, anything else is restartable', () => {
    assert.equal(helperExitReason('SystemAudioDump: failed to start: The user declined TCCs for application, window, display capture'), 'permission');
    assert.equal(helperExitReason('Error: not authorized to capture the display'), 'permission');
    assert.equal(helperExitReason('stream stopped: audio device changed'), 'other');
    assert.equal(helperExitReason(''), 'other');
    assert.equal(helperExitReason(undefined), 'other');
});

test('the helper exits on its own (e.g. headphones plugged in): it is restarted and audio flows again', async () => {
    const first = await startCapture();
    first.stdout.emit('data', CHUNK);
    assert.equal(sent.length, 1);

    first.emit('close', 1);
    assert.equal(statuses.at(-1), CALL_AUDIO_STATUS.restarting);
    assert.equal(helpers().length, 1, 'waits before restarting');

    mock.timers.tick(1000); // first backoff step
    await until(() => helpers().length === 2, 'the restarted helper');
    const second = helpers().at(-1);
    second.stdout.emit('data', CHUNK);
    assert.equal(sent.length, 2);
    assert.equal(statuses.at(-1), CALL_AUDIO_STATUS.back);

    // Late output from the old helper changes nothing.
    first.emit('close', 1);
    await waitLong();
    assert.equal(helpers().length, 2);

    await invoke('stop-macos-audio');
});

test('it keeps failing: restarts back off, then give up with a status after two minutes', async () => {
    const first = await startCapture();
    first.emit('close', 1);
    let restarts = 0;
    while (statuses.at(-1) !== CALL_AUDIO_STATUS.gaveUp) {
        assert.equal(statuses.at(-1), CALL_AUDIO_STATUS.restarting);
        const count = helpers().length;
        mock.timers.tick(15_000); // the longest backoff step
        await until(() => helpers().length > count, 'a restart');
        restarts += 1;
        helpers().at(-1).emit('close', 1);
        assert.ok(restarts < 20, 'gives up eventually');
    }
    assert.ok(restarts >= 5, `restarted ${restarts} times`);
    const count = helpers().length;
    await waitLong();
    assert.equal(helpers().length, count, 'no restart after giving up');
});

test('permission error: no restart, and the status says how to fix it', async () => {
    const helper = await startCapture();
    helper.stderr.emit('data', Buffer.from('SystemAudioDump: failed to start: The user declined TCCs for application, window, display capture\n'));
    helper.emit('close', 1);
    assert.equal(statuses.at(-1), CALL_AUDIO_STATUS.permission);
    await waitLong();
    assert.equal(helpers().at(-1), helper, 'not restarted');
});

test('stopping capture: the helper exiting is expected, nothing restarts', async () => {
    await startCapture();
    const count = helpers().length;
    const statusCount = statuses.length;
    await invoke('stop-macos-audio');
    await waitLong();
    assert.equal(helpers().length, count);
    assert.equal(statuses.length, statusCount, 'no status shown');
});

test('stopping capture while a restart is queued cancels it', async () => {
    const helper = await startCapture();
    helper.emit('close', 1);
    assert.equal(statuses.at(-1), CALL_AUDIO_STATUS.restarting);
    const count = helpers().length;
    await invoke('stop-macos-audio');
    await waitLong();
    assert.equal(helpers().length, count);
});

test.after(() => {
    Module._load = origLoad;
    mock.timers.reset();
    Object.defineProperty(process, 'platform', realPlatform);
});
