const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// B4: realtime events are fed to liveSession.js with fake Electron and fake network; the questions sent
// for an answer and the Whisper calls are recorded. Timers are mocked, so no real waiting.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-b4-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const answered = [];
const whisperCalls = [];
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
        BrowserWindow: { getAllWindows: () => [] },
        ipcMain: {},
        globalShortcut: {},
        screen: {},
        net: {
            fetch: async (url, init) => {
                const body = JSON.parse(init.body);
                if (body.stream) answered.push(body.messages.at(-1).content);
                return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
            },
        },
    },
};
globalThis.fetch = async url => {
    whisperCalls.push(url);
    return new Response(JSON.stringify({ text: 'Explain how a hash map works.' }), { status: 200 });
};

const storage = require('../storage');
const { handleRealtimeMessage, OpenAIRealtimeSession } = require('./liveSession');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('Whisper runs only for an utterance with no usable transcript, and each utterance is answered once (B4)', async t => {
    storage.initializeStorage();
    storage.setApiKey('fake-openai-key');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
        for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const session = new OpenAIRealtimeSession({ readyState: 1, send: () => {} }); // an open socket
    const ev = (type, extra = {}) => handleRealtimeMessage({ type, ...extra }, session);
    const speak = (itemId, seconds) => {
        ev('input_audio_buffer.speech_started', { item_id: itemId });
        for (let i = 0; i < seconds * 10; i++) session.sendAudio(Buffer.alloc(4800).toString('base64')); // 100 ms chunks
    };
    const stop = itemId => ev('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: 0 });
    const transcript = (itemId, text) => ev('conversation.item.input_audio_transcription.completed', { item_id: itemId, transcript: text });

    // A 12-second question is not transcribed while it is still being asked.
    speak('a', 12);
    t.mock.timers.tick(12000);
    await settle();
    assert.strictEqual(whisperCalls.length, 0, 'no Whisper call mid-question');
    stop('a');
    transcript('a', 'What is a closure in JavaScript?');
    await settle();
    t.mock.timers.tick(6000);
    await settle();
    assert.deepStrictEqual(answered, ['What is a closure in JavaScript?']);
    assert.strictEqual(whisperCalls.length, 0, 'no Whisper call once the transcript came');

    // A failed transcript falls back to Whisper at once, and a late transcript is dropped.
    t.mock.timers.tick(60000);
    speak('b', 3);
    stop('b');
    ev('conversation.item.input_audio_transcription.failed', { item_id: 'b' });
    await settle();
    assert.strictEqual(whisperCalls.length, 1);
    assert.strictEqual(answered.at(-1), 'Explain how a hash map works.');
    transcript('b', 'Explain how a hash map works');
    await settle();
    assert.strictEqual(answered.length, 2, 'the late transcript is not answered again');

    // No transcript at all: Whisper after 5 s of silence, and a later transcript is dropped.
    t.mock.timers.tick(60000);
    speak('c', 3);
    stop('c');
    t.mock.timers.tick(4000);
    await settle();
    assert.strictEqual(whisperCalls.length, 1, 'still waiting for the transcript');
    t.mock.timers.tick(1500);
    await settle();
    assert.strictEqual(whisperCalls.length, 2);
    assert.strictEqual(answered.length, 3);
    transcript('c', 'Explain how a hash map works');
    await settle();
    assert.strictEqual(answered.length, 3);
});
