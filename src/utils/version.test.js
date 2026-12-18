const test = require('node:test');
const assert = require('node:assert');

test('a version is newer only when a number is higher, compared as numbers', async () => {
    const { isNewerVersion } = await import('./version.js');
    assert.strictEqual(isNewerVersion('0.7.1', '0.7.0'), true);
    assert.strictEqual(isNewerVersion('0.8.0', '0.7.9'), true);
    assert.strictEqual(isNewerVersion('1.0.0', '0.99.99'), true);
    assert.strictEqual(isNewerVersion('0.10.0', '0.9.0'), true, 'compared as numbers, not text');
    assert.strictEqual(isNewerVersion('0.7.0', '0.7.0'), false);
    assert.strictEqual(isNewerVersion('0.6.9', '0.7.0'), false);
    assert.strictEqual(isNewerVersion('0.7.0', '0.10.0'), false);
});

test('a malformed version never counts as an update', async () => {
    const { isNewerVersion } = await import('./version.js');
    for (const remote of [undefined, null, '', '1.0', '1.0.0-beta', 'v1.0.0', '1.x.0']) {
        assert.strictEqual(isNewerVersion(remote, '0.7.0'), false, String(remote));
    }
    assert.strictEqual(isNewerVersion('9.9.9', undefined), false);
});
