const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The session modules load storage.js, so point the home folder at a temp dir before requiring them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-openai-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
// B7: a fake Claude client, so the debrief's Claude path can be checked without the network.
const claudeCalls = [];
let claudeError = null;
const claudePath = require.resolve('./claude');
require.cache[claudePath] = {
    id: claudePath,
    filename: claudePath,
    loaded: true,
    exports: {
        CLAUDE_MODEL: 'fake-claude',
        describeClaudeError: error => `Claude says: ${error.message}`,
        checkClaudeKey: async key => (key === 'good-claude' ? null : 'Anthropic rejected the Claude API key.'),
        streamClaudeScreenAnswer: async args => {
            claudeCalls.push(args);
            if (claudeError) throw claudeError;
            return { text: ' ## Session Summary\nFrom Claude ' };
        },
    },
};
// B2: just enough Electron to register the IPC handlers and answer with no window open. A test may add a window.
const handlers = new Map();
const windows = [];
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
        app: { isPackaged: true },
        BrowserWindow: { getAllWindows: () => windows },
        globalShortcut: { register: () => true, unregister: () => {}, unregisterAll: () => {} },
        ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => handlers.set(channel, fn) },
        net: { fetch: (...args) => globalThis.fetch(...args) },
    },
};
// C2: SystemAudioDump runs only on macOS, so the test stands in for the capture and hands chunks to the app itself.
let macOnAudio = null;
const macAudioPath = require.resolve('./macAudio');
require.cache[macAudioPath] = {
    id: macAudioPath,
    filename: macAudioPath,
    loaded: true,
    exports: { startMacOSAudioCapture: async onAudio => ((macOnAudio = onAudio), true), stopMacOSAudioCapture: () => {} },
};
const { sendSpeakerAudio, sendMicAudio } = require('./liveSession');
const { setupSessionIpcHandlers } = require('./sessionIpc');
const { readChatStream } = require('./openaiAnswer');
const { isAddressedToCandidate, isMeaningfulTranscript } = require('./questionDetection');
const { generateSessionDebrief } = require('./debrief');
const { describeOpenAIError } = require('./openaiErrors');
const storage = require('../storage');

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

test('the debrief uses whichever key is set, covers screen-only sessions and reports errors (B7)', async t => {
    const realFetch = globalThis.fetch;
    t.after(() => (globalThis.fetch = realFetch));
    const fetchCalls = [];
    let reply = { status: 200, body: { choices: [{ message: { content: ' ## Session Summary\nFrom OpenAI ' } }] } };
    globalThis.fetch = async (url, init) => {
        fetchCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify(reply.body), { status: reply.status });
    };
    const screenOnly = [{ prompt: 'Answer what is on this screen', response: 'Use a hash map, O(n).' }];
    storage.initializeStorage();

    assert.strictEqual(await generateSessionDebrief([], [], 'interview'), null, 'nothing asked, nothing to debrief');
    await assert.rejects(generateSessionDebrief([], screenOnly, 'interview'), /Add an OpenAI or Claude API key/);

    storage.setClaudeApiKey('fake-claude-key');
    assert.strictEqual(await generateSessionDebrief([], screenOnly, 'interview'), '## Session Summary\nFrom Claude');
    assert.strictEqual(claudeCalls[0].apiKey, 'fake-claude-key');
    assert.match(claudeCalls[0].prompt, /Use a hash map/);
    assert.strictEqual(fetchCalls.length, 0);
    claudeError = new Error('overloaded');
    await assert.rejects(generateSessionDebrief([], screenOnly, 'interview'), /Claude says: overloaded/);

    storage.setApiKey('fake-openai-key');
    assert.strictEqual(
        await generateSessionDebrief([{ transcription: 'What is a closure?', ai_response: 'A function with its scope.' }], [], 'interview'),
        '## Session Summary\nFrom OpenAI'
    );
    assert.match(fetchCalls[0].messages[1].content, /Q: What is a closure\?/);
    reply = { status: 429, body: { error: { message: 'Rate limit reached' } } };
    await assert.rejects(generateSessionDebrief([], screenOnly, 'interview'), /OpenAI rate limit reached/);
});

test('mic and speaker audio are mixed into one stream, and the mic alone is sent as is (B5)', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
    const sent = [];
    const session = { sendAudio: b64 => sent.push(Buffer.from(b64, 'base64')) };
    const pcm = (...samples) => {
        const b = Buffer.alloc(samples.length * 2);
        samples.forEach((s, i) => b.writeInt16LE(s, i * 2));
        return b.toString('base64');
    };
    const samples = b => Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2));

    sendMicAudio(session, pcm(1, 2, 3));
    assert.deepStrictEqual(samples(sent.pop()), [1, 2, 3], 'no speaker audio: the mic goes as is');

    sendSpeakerAudio(session, pcm(10, 20, 30));
    sendMicAudio(session, pcm(1, 2, 30000));
    assert.strictEqual(sent.length, 1, 'the mic chunk is not sent on its own');
    sendSpeakerAudio(session, pcm(100, -200, 30000));
    assert.deepStrictEqual(samples(sent.pop()), [101, -198, 32767], 'added sample by sample, clipped');

    t.mock.timers.tick(1000);
    sendMicAudio(session, pcm(5));
    assert.deepStrictEqual(samples(sent.pop()), [5], 'speaker quiet: the mic goes on its own again');
});

test('OpenAI failures are described in plain words with what to do (U2)', () => {
    assert.match(describeOpenAIError({ status: 401, message: 'Incorrect API key provided' }), /rejected the API key\. Check the OpenAI key/);
    assert.match(describeOpenAIError({ message: 'Incorrect API key provided: sk-abc' }), /rejected the API key/);
    assert.match(
        describeOpenAIError({ status: 429, code: 'insufficient_quota', message: 'You exceeded your current quota' }),
        /out of credit\. Add credit at platform\.openai\.com/
    );
    assert.match(describeOpenAIError({ status: 429, message: 'Rate limit reached for gpt-4.1' }), /rate limit reached\. Wait/);
    assert.match(describeOpenAIError({ status: 503, message: 'Service unavailable' }), /having trouble \(error 503\)/);
    assert.match(describeOpenAIError({ message: 'net::ERR_INTERNET_DISCONNECTED' }), /Could not reach OpenAI\. Check your internet connection/);
    assert.match(describeOpenAIError({ message: 'getaddrinfo ENOTFOUND api.openai.com' }), /Could not reach OpenAI/);
    assert.strictEqual(describeOpenAIError({ status: 400, message: 'Bad request' }), 'OpenAI error 400: Bad request');
    assert.strictEqual(describeOpenAIError({ message: 'Something else' }), 'Something else');
});

test('an entered key is checked with one free call, and problems come back in plain words (B10)', async t => {
    const realFetch = globalThis.fetch;
    t.after(() => (globalThis.fetch = realFetch));
    const urls = [];
    globalThis.fetch = async (url, init) => {
        urls.push(String(url));
        if (init.headers.Authorization === 'Bearer offline') throw new TypeError('fetch failed');
        if (init.headers.Authorization === 'Bearer good') return Response.json({ id: 'gpt-4.1-mini' });
        return Response.json({ error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } }, { status: 401 });
    };
    setupSessionIpcHandlers({ current: null });
    const check = (provider, key) => handlers.get('check-api-key')(null, provider, key);

    assert.deepStrictEqual(await check('openai', ' good '), { ok: true, error: null });
    assert.match((await check('openai', 'bad')).error, /OpenAI rejected the API key/);
    assert.match((await check('openai', 'offline')).error, /Could not reach OpenAI/);
    assert.deepStrictEqual(urls, Array(3).fill('https://api.openai.com/v1/models/gpt-4.1-mini'), 'a free lookup, never a chat call');
    assert.deepStrictEqual(await check('claude', 'good-claude'), { ok: true, error: null });
    assert.match((await check('claude', 'bad')).error, /rejected the Claude API key/);
    // Values from the page are checked before anything is sent.
    assert.strictEqual((await check('gemini', 'x')).error, 'Unknown provider');
    assert.strictEqual((await check('openai', { key: 'x' })).ok, false);
    assert.strictEqual((await check('openai', '   ')).ok, false);
    assert.strictEqual((await check('openai', 'x'.repeat(501))).ok, false);
    assert.strictEqual(urls.length, 3);
});

test('the session cost counts an OpenAI answer from its usage block, cached input at the cached price (U3)', async t => {
    storage.initializeStorage();
    storage.setApiKey('fake-openai-key');
    storage.setClaudeApiKey('');
    setupSessionIpcHandlers({ current: null });
    const sent = [];
    windows.push({
        isDestroyed: () => false,
        webContents: { getURL: () => 'file:///app/index.html', send: (channel, data) => sent.push([channel, data]) },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
        new Response(
            streamOf([
                'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
                'data: {"choices":[],"usage":{"prompt_tokens":5000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":4000}}}\n\n',
                'data: [DONE]\n\n',
            ])
        );
    t.after(() => {
        globalThis.fetch = realFetch;
        windows.length = 0;
        storage.setApiKey('');
    });

    await handlers.get('start-new-session')(null, 'interview', '');
    await handlers.get('send-text-message')(null, 'What is a closure?');
    const costs = sent.filter(([channel]) => channel === 'session-cost').map(([, total]) => total);
    assert.deepStrictEqual(costs[0], { tokens: 0, cost: 0 }, 'a new session starts at zero');
    assert.strictEqual(costs.at(-1).tokens, 5200);
    assert.ok(Math.abs(costs.at(-1).cost - (1000 * 0.4 + 4000 * 0.1 + 200 * 1.6) / 1e6) < 1e-12, String(costs.at(-1).cost));
});

test('a Claude-only session answers with the profile and CV it was started with (B2)', async () => {
    storage.initializeStorage();
    storage.setApiKey('');
    storage.setClaudeApiKey('fake-claude-key');
    claudeError = null;
    setupSessionIpcHandlers({ current: null });
    const ask = async () => {
        await handlers.get('send-text-message')(null, 'Tell me about yourself');
        return claudeCalls.at(-1).systemPrompt;
    };

    await handlers.get('start-new-session')(null, 'interview', 'CV: five years building payment systems at Acme.');
    const prompt = await ask();
    assert.match(prompt, /a job interview/);
    assert.match(prompt, /payment systems at Acme/);

    // Values from the page that are not strings are dropped, not passed into the prompt.
    await handlers.get('start-new-session')(null, { evil: 1 }, ['CV']);
    const fallback = await ask();
    assert.match(fallback, /a live conversation/);
    assert.doesNotMatch(fallback, /Acme|\[object/);
});

test('macOS system audio is not sent while listening is paused, like the page capture', async t => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
    const sent = [];
    setupSessionIpcHandlers({ current: { sendAudio: b64 => sent.push(b64) } });
    await handlers.get('set-listening')(null, { enabled: false }); // also clears audio left by earlier tests
    await handlers.get('set-listening')(null, { enabled: true });
    assert.deepStrictEqual(await handlers.get('start-macos-audio')(), { success: true });

    macOnAudio('AAAA');
    assert.deepStrictEqual(sent, ['AAAA']);
    await handlers.get('set-listening')(null, { enabled: false });
    macOnAudio('BBBB');
    assert.deepStrictEqual(sent, ['AAAA'], 'paused: not sent');
    await handlers.get('set-listening')(null, { enabled: true });
    macOnAudio('CCCC');
    assert.deepStrictEqual(sent, ['AAAA', 'CCCC']);
});
