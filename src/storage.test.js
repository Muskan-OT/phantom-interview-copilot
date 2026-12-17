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

const { saveSession, getSession } = require('./storage');

test('storage writes under the temp home, not the real one', () => {
    saveSession('1700000000000', { profile: 'interview' });
    const files = fs.readdirSync(home, { recursive: true }).map(String);
    assert.ok(files.some(f => f.endsWith('1700000000000.json')));
});

test('saveSession keeps the debrief and session metadata through later partial saves', () => {
    const id = '1700000000001';
    saveSession(id, { profile: 'interview', customPrompt: 'ctx', conversationHistory: [{ transcription: 'q1' }] });
    saveSession(id, { debrief: { summary: 'went well' } });
    saveSession(id, { conversationHistory: [{ transcription: 'q1' }, { transcription: 'q2' }] });

    const saved = getSession(id);
    assert.deepStrictEqual(saved.debrief, { summary: 'went well' });
    assert.strictEqual(saved.profile, 'interview');
    assert.strictEqual(saved.customPrompt, 'ctx');
    assert.strictEqual(saved.createdAt, 1700000000001);
    assert.strictEqual(saved.conversationHistory.length, 2);
});
