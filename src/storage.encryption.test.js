const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A temp home, and a fake electron whose safeStorage XORs bytes, so files on disk never hold the key text.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-keys-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const fake = { available: true, breakReadBack: false };
const safeStorage = {
    isEncryptionAvailable: () => fake.available,
    encryptString: text => Buffer.from(Buffer.from(text, 'utf8').map(b => b ^ 0x5a)),
    decryptString: buffer => (fake.breakReadBack ? '{}' : Buffer.from(buffer.map(b => b ^ 0x5a)).toString('utf8')),
};
require.cache[require.resolve('electron')] = { id: 'electron', filename: 'electron', loaded: true, exports: { safeStorage } };
const storage = require('./storage');

const dir = storage.getConfigDir();
const plainPath = path.join(dir, 'credentials.json');
const encPath = path.join(dir, 'credentials.enc');
const writePlain = keys => fs.writeFileSync(plainPath, JSON.stringify(keys));

test('startup moves plaintext keys into the encrypted file and deletes the plaintext (S3)', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, onboarded: true, layout: 'normal' }));
    writePlain({ apiKey: 'sk-plain-openai', groqApiKey: '', claudeApiKey: 'plain-claude' });
    storage.initializeStorage();
    assert.ok(!fs.existsSync(plainPath), 'plaintext file deleted');
    assert.ok(!fs.readFileSync(encPath).toString('latin1').includes('sk-plain-openai'), 'key is not readable on disk');
    assert.strictEqual(storage.getApiKey(), 'sk-plain-openai');
    assert.strictEqual(storage.getClaudeApiKey(), 'plain-claude');
});

test('new keys are saved encrypted, with no plaintext file', () => {
    storage.setApiKey('sk-new-openai');
    assert.strictEqual(storage.getApiKey(), 'sk-new-openai');
    assert.strictEqual(storage.getClaudeApiKey(), 'plain-claude', 'other keys kept');
    assert.ok(!fs.existsSync(plainPath));
    assert.ok(!fs.readFileSync(encPath).toString('latin1').includes('sk-new-openai'));
});

test('a plaintext file written later fills in only its non-empty keys', () => {
    writePlain({ apiKey: '', groqApiKey: '', claudeApiKey: 'newer-claude' });
    assert.strictEqual(storage.getApiKey(), 'sk-new-openai', 'an empty plaintext value does not wipe the encrypted key');
    assert.strictEqual(storage.getClaudeApiKey(), 'newer-claude');
    assert.ok(!fs.existsSync(plainPath));
});

test('the plaintext file stays when the encrypted copy does not read back', () => {
    writePlain({ apiKey: 'sk-keep-me' });
    fake.breakReadBack = true;
    storage.getCredentials();
    fake.breakReadBack = false;
    assert.ok(fs.existsSync(plainPath), 'not deleted after a failed check');
    assert.strictEqual(storage.getApiKey(), 'sk-keep-me', 'migrated on the next read');
    assert.ok(!fs.existsSync(plainPath));
});

test('the emergency erase removes the encrypted keys too', () => {
    storage.clearAllData();
    assert.ok(!fs.existsSync(encPath) && !fs.existsSync(plainPath));
    assert.strictEqual(storage.getApiKey(), '');
});
