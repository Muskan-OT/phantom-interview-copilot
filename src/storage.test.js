const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// storage.js keeps its files under the home directory; point that at a temp dir so the
// test never touches the real config or session history.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-storage-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const storage = require('./storage');
const { saveSession, getSession } = storage;

test('storage writes under the temp home, not the real one', async () => {
    await saveSession('1700000000000', { profile: 'interview' });
    const files = fs.readdirSync(home, { recursive: true }).map(String);
    assert.ok(files.some(f => f.endsWith('1700000000000.json')));
});

test('saveSession keeps the debrief and session metadata through later partial saves', async () => {
    const id = '1700000000001';
    // Not awaited in between: saves to one session must still run in order, each merging with the last (L13).
    saveSession(id, { profile: 'interview', customPrompt: 'ctx', conversationHistory: [{ transcription: 'q1' }] });
    saveSession(id, { debrief: { summary: 'went well' } });
    await saveSession(id, { conversationHistory: [{ transcription: 'q1' }, { transcription: 'q2' }] });

    const saved = getSession(id);
    assert.deepStrictEqual(saved.debrief, { summary: 'went well' });
    assert.strictEqual(saved.profile, 'interview');
    assert.strictEqual(saved.customPrompt, 'ctx');
    assert.strictEqual(saved.createdAt, 1700000000001);
    assert.strictEqual(saved.conversationHistory.length, 2);
});

test('session ids other than 13 digits never reach a file path (S2)', () => {
    const outside = path.join(home, 'outside.json');
    for (const bad of ['../../outside', '..\\..\\outside', '1700000000000/../../outside', '170000000000', '', 1700000000000, null]) {
        assert.throws(() => saveSession(bad, { profile: 'x' }), /Invalid session id/, String(bad));
        assert.throws(() => getSession(bad), /Invalid session id/, String(bad));
        assert.throws(() => storage.deleteSession(bad), /Invalid session id/, String(bad));
    }
    assert.ok(!fs.existsSync(outside));
    fs.writeFileSync(path.join(path.dirname(storage.getConfigDir()), 'not-a-session.json'), '{}');
    fs.writeFileSync(path.join(storage.getConfigDir(), 'history', 'stray.json'), '{}');
    assert.ok(
        storage.getAllSessions().every(s => /^\d{13}$/.test(s.sessionId)),
        'listing only shows sessions that can be opened'
    );
});

test('settings writes accept only known keys with the type of their default (S2)', () => {
    storage.updatePreference('answerLength', 'quick');
    storage.updatePreference('fontSize', 18);
    storage.updatePreference('contextIntake', { role: 'engineer' });
    storage.updateConfig('onboarded', true);
    assert.strictEqual(storage.getPreferences().answerLength, 'quick');
    assert.strictEqual(storage.getPreferences().fontSize, 18);

    assert.throws(() => storage.updatePreference('apiKey', 'x'), /Invalid setting/);
    assert.throws(() => storage.updatePreference('fontSize', '18px'), /Invalid setting/);
    assert.throws(() => storage.updatePreference('contextIntake', ['a']), /Invalid setting/);
    assert.throws(() => storage.updatePreference('__proto__', {}), /Invalid setting/);
    assert.throws(() => storage.updateConfig('configVersion', 2), /Invalid setting/, 'a new version would wipe the config folder on next start');
    assert.throws(() => storage.setPreferences({ answerLength: 'full', evil: true }), /Invalid setting/);
    assert.throws(() => storage.setConfig('onboarded'), /must be an object/);
    assert.strictEqual(storage.getPreferences().answerLength, 'quick', 'a rejected batch writes nothing');
    assert.strictEqual(storage.getConfig().configVersion, 1);
});

test('sessions older than the retention setting are deleted, and 0 keeps them all (U1)', async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 1800000000000;
    const old = String(now - 31 * day);
    const recent = String(now - 29 * day);
    await saveSession(old, { profile: 'interview' });
    await saveSession(recent, { profile: 'interview' });

    assert.strictEqual(storage.pruneOldSessions(now), 0, 'kept forever by default');
    storage.updatePreference('historyRetentionDays', 30);
    try {
        assert.ok(storage.pruneOldSessions(now) >= 1);
        assert.strictEqual(getSession(old), null);
        assert.ok(getSession(recent), 'a session inside the window stays');
    } finally {
        storage.updatePreference('historyRetentionDays', 0);
    }
});

// L13: session writes are asynchronous, so an erase can come while one is still on its way to disk.
test('an erase during a session write leaves no session file behind', async () => {
    const historyDir = path.join(storage.getConfigDir(), 'history');
    const realWriteFile = fs.promises.writeFile;
    let eraseError = null;
    storage.updatePreference('historyRetentionDays', 7); // preferences.json comes after history/ in the erase
    try {
        // Erase while the file is open for writing. Under Electron 30 on Windows, its folder cannot be removed yet.
        fs.promises.writeFile = async (file, data) => {
            const handle = await fs.promises.open(file, 'w');
            try {
                storage.clearAllData();
            } catch (error) {
                eraseError = error;
            }
            try {
                await handle.writeFile(data);
            } finally {
                await handle.close();
            }
        };
        assert.strictEqual(await saveSession('1700000000002', { profile: 'interview' }), false);
        assert.strictEqual(eraseError, null, 'the erase itself must not fail');
        assert.strictEqual(storage.getPreferences().historyRetentionDays, 0, 'files after the busy folder are erased too');
        fs.promises.writeFile = realWriteFile;

        // Erase after the save was asked for, before it ran.
        const queued = saveSession('1700000000003', { profile: 'interview' });
        storage.clearAllData();
        assert.strictEqual(await queued, false);

        assert.deepStrictEqual(fs.readdirSync(historyDir), [], 'no session and no temp file');
        assert.strictEqual(await saveSession('1700000000004', { profile: 'interview' }), true, 'saving works again after the erase');
    } finally {
        fs.promises.writeFile = realWriteFile;
    }
});

test('deleting a session waits for its write, so the write cannot bring it back', async () => {
    const id = '1700000000005';
    saveSession(id, { profile: 'interview' });
    assert.strictEqual(await storage.deleteSession(id), true);
    assert.strictEqual(getSession(id), null);
});
