const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// openai.js loads storage.js, so point the home folder at a temp dir before requiring it.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-openai-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { isAddressedToCandidate, isMeaningfulTranscript, readChatStream } = require('./openai');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function streamOf(chunks) {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
            controller.close();
        },
    });
}

test('readChatStream joins tokens split across chunks and returns the usage block', async () => {
    const line = token => `data: {"choices":[{"delta":{"content":"${token}"}}]}\n\n`;
    const accent = new TextEncoder().encode(line('é'));
    const splitAt = accent.indexOf(0xc3) + 1; // cut inside the two-byte é
    const chunks = [
        ': keep-alive\n\n',
        line('Caf').slice(0, 20),
        line('Caf').slice(20),
        accent.slice(0, splitAt),
        accent.slice(splitAt),
        'data: {"choices":[],"usage":{"prompt_tokens":5000,"prompt_tokens_details":{"cached_tokens":4800}}}\n\n',
        'data: [DONE]\n\n',
    ];
    const calls = [];
    const { text, usage } = await readChatStream(streamOf(chunks), (soFar, isFirst) => calls.push([soFar, isFirst]));

    assert.strictEqual(text, 'Café');
    assert.deepStrictEqual(calls, [
        ['Caf', true],
        ['Café', false],
    ]);
    assert.strictEqual(usage.prompt_tokens_details.cached_tokens, 4800);
});

test('readChatStream returns empty text and null usage for a stream with no tokens', async () => {
    const result = await readChatStream(streamOf(['data: [DONE]\n\n']), () => assert.fail('no token expected'));
    assert.deepStrictEqual(result, { text: '', usage: null });
});

test('isAddressedToCandidate answers questions and requests, and skips filler', () => {
    const answered = [
        'Write a function to reverse a list',
        'Explain closures',
        'Is that clear?',
        'The next part covers your experience with distributed systems',
    ];
    const skipped = ['Okay.', 'Great, that makes a lot of sense to me', 'Thank you for walking me through that example'];
    for (const t of answered) assert.strictEqual(isAddressedToCandidate(t), true, t);
    for (const t of skipped) assert.strictEqual(isAddressedToCandidate(t), false, t);
});

test('isMeaningfulTranscript needs at least one real word', () => {
    for (const t of ['', '  ', 'ok', '...', '?!?']) assert.strictEqual(isMeaningfulTranscript(t), false, JSON.stringify(t));
    for (const t of ['Hello', 'こんにちは', '42 apples']) assert.strictEqual(isMeaningfulTranscript(t), true, t);
});
