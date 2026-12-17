const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractText, normalizeText } = require('./resumeParser');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-resume-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('extractText reads .txt and .md files as UTF-8', async () => {
    for (const ext of ['.txt', '.MD']) {
        const file = path.join(dir, `cv${ext}`);
        fs.writeFileSync(file, 'Jane Doe — Software Engineer', 'utf8');
        assert.strictEqual(await extractText(file), 'Jane Doe — Software Engineer');
    }
});

test('extractText rejects unsupported file types', async () => {
    const file = path.join(dir, 'cv.rtf');
    fs.writeFileSync(file, '{\\rtf1}');
    await assert.rejects(extractText(file), /Unsupported file type: \.rtf/);
});

test('normalizeText unifies line endings, trims trailing spaces and collapses blank lines', () => {
    assert.strictEqual(normalizeText('  Name  \r\nRole \t\r\n\r\n\r\n\r\nSkills  '), 'Name\nRole\n\nSkills');
    assert.strictEqual(normalizeText(null), '');
});
