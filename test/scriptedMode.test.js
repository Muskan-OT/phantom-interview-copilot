// End-to-end Team scripted mode through openai.js, with Electron, storage, the Deepgram socket and
// the OpenAI API stubbed: Answer Now, Discard, quick re-press, the mic toggle, Deepgram key terms,
// and the screenshot prompt. Date is mocked so "time since the answer finished" is controlled.
const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const prefs = {
    profileIntake: {
        team: {
            participants: [
                { id: 'me', name: 'Ali', side: 'team', role: 'Tech lead', isMe: true },
                { id: 'sarah', name: 'Sarah', side: 'client', role: 'CTO' },
                { id: 'areesha', name: 'Areesha', side: 'client', role: 'Owner' },
            ],
            myCompany: 'Acme Studio',
            clientCompany: 'Glow Salons',
        },
    },
};

// Fake Deepgram socket: records what is sent and answers Finalize like Deepgram does.
const sockets = [];
class FakeWS extends EventEmitter {
    constructor(url, opts) {
        super();
        this.url = url;
        this.opts = opts;
        this.readyState = 0;
        this.audioBytes = 0;
        sockets.push(this);
    }
    send(data) {
        if (typeof data !== 'string') {
            this.audioBytes += data.length;
            return;
        }
        if (JSON.parse(data).type === 'Finalize') {
            setImmediate(() =>
                this.deliver({
                    channel_index: [0, 1],
                    is_final: true,
                    from_finalize: true,
                    channel: { alternatives: [{ transcript: '', words: [] }] },
                })
            );
        }
    }
    close() {
        this.readyState = 3;
    }
    deliver(message) {
        this.emit('message', Buffer.from(JSON.stringify({ type: 'Results', ...message })), false);
    }
}
FakeWS.OPEN = 1;

const handlers = {};
const statuses = [];
const origLoad = Module._load;
Module._load = function (req, ...rest) {
    if (req === 'ws') return FakeWS;
    if (req === 'electron') {
        return {
            BrowserWindow: {
                getAllWindows: () => [{ webContents: { send: (channel, data) => channel === 'update-status' && statuses.push(data) } }],
            },
            ipcMain: { handle: (name, fn) => (handlers[name] = fn), on() {} },
            app: {},
        };
    }
    if (req === '../storage') {
        return {
            getApiKey: () => 'sk-test',
            getClaudeApiKey: () => '',
            getDeepgramApiKey: () => 'dg-test',
            getPreferences: () => prefs,
            updatePreference() {},
            saveSession() {},
            getSession() {},
        };
    }
    return origLoad.call(this, req, ...rest);
};
mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
const openai = require('../src/utils/openai');
Module._load = origLoad;

// Fake OpenAI streaming endpoint: records request bodies, streams back the next queued answer.
const requests = [];
const answers = [];
global.fetch = async (url, init) => {
    requests.push(JSON.parse(init.body));
    const text = answers.shift() || 'OK.';
    const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
    let done = false;
    return {
        ok: true,
        body: {
            getReader: () => ({
                read: async () => (done ? { done: true } : ((done = true), { done: false, value: new TextEncoder().encode(payload) })),
            }),
        },
    };
};

const sessionRef = { current: null };
global.geminiSessionRef = sessionRef;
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

// Call speech: a final result on the (only) channel, from diarized speaker 0.
function hear(ws, start, text) {
    const words = text.split(' ').map((w, i) => ({ word: w, punctuated_word: w, start: start + i * 0.05, end: start + i * 0.05 + 0.05, speaker: 0 }));
    ws.deliver({
        channel_index: [0, 1],
        start,
        duration: 0.5,
        is_final: true,
        speech_final: true,
        channel: { alternatives: [{ transcript: text, words }] },
    });
}
// Advances the session's audio clock by sending `seconds` of call audio.
const sendCallAudio = seconds => invoke('send-audio-content', { data: Buffer.alloc(24000 * 2 * seconds).toString('base64') });

async function answerNow(answerText) {
    answers.push(answerText);
    const before = requests.length;
    await openai.answerNow();
    await until(() => requests.length > before && statuses.at(-1) === 'Listening...', 'the answer');
    return requests.at(-1);
}
const lastUserMessage = body => body.messages.at(-1).content;

let ws;

test('My mic Off (default): mono call audio, diarized, and the mic is never opened or sent', async () => {
    assert.equal(await invoke('capture:should-open-mic', { profile: 'team', audioMode: 'both' }), false);

    const started = invoke('initialize-gemini', '', 'team', 'en-US');
    ws = sockets.at(-1);
    ws.readyState = 1;
    ws.emit('open');
    assert.equal(await started, true);

    const params = new URL(ws.url).searchParams;
    assert.equal(params.get('channels'), '1');
    assert.equal(params.get('multichannel'), null);
    assert.equal(params.get('diarize'), 'true');
    // Participant names and both company names are key terms, after the standard tech terms.
    const keyterms = params.getAll('keyterm');
    assert.ok(keyterms.includes('RAG'));
    for (const term of ['Ali', 'Sarah', 'Areesha', 'Acme Studio', 'Glow Salons']) assert.ok(keyterms.includes(term), term);

    // Fixed for the session: switching the toggle on mid-session doesn't open the mic.
    prefs.teamMicOn = true;
    assert.equal(await invoke('capture:should-open-mic', { profile: 'team', audioMode: 'speaker_only' }), false);
    delete prefs.teamMicOn;

    // Even if mic audio arrived, none of it reaches Deepgram.
    await invoke('send-mic-audio-content', { data: Buffer.alloc(4800).toString('base64') });
    assert.equal(ws.audioBytes, 0);
    await sendCallAudio(1);
    assert.equal(ws.audioBytes, 48000);
});

test('Answer Now: the previous answer becomes a ME line, placed by when it finished generating', async () => {
    hear(ws, 0.2, 'When can you start?');
    await sendCallAudio(1); // clock: 2s
    assert.deepEqual(await invoke('team:assign', 'c1-call-0', 'sarah'), { success: true });

    const first = await answerNow('We can start Monday.');
    mock.timers.tick(10_000); // long enough to have read it out (4 words / 2.5 = 1.6s)
    assert.equal(lastUserMessage(first), '[Sarah | CLIENT | CTO]: When can you start?');
    assert.equal(first.max_tokens, 250, 'Team answers are capped at 250 output tokens');
    // The answer finished at audio time 2s. Speech that started before that goes above the ME line.
    hear(ws, 1.9, 'Great.');
    await sendCallAudio(1); // clock: 3s
    hear(ws, 2.5, 'And the budget?');

    const second = await answerNow('Budget is confirmed separately.');
    assert.equal(
        lastUserMessage(second),
        '[Sarah | CLIENT | CTO]: Great.\n[Ali | ME | Tech lead]: We can start Monday.\n[Sarah | CLIENT | CTO]: And the budget?'
    );
    // History sent to the model: the earlier turn, rendered with labels like the other lines.
    const history = second.messages.slice(1, -1);
    assert.deepEqual(
        history.map(m => [m.role, m.content]),
        [
            ['user', '[Sarah | CLIENT | CTO]: When can you start?'],
            ['assistant', 'We can start Monday.'],
        ]
    );
});

test('Discard before speaking: the last answer is skipped and never inserted', async () => {
    openai.discardHeard();
    assert.equal(statuses.at(-1), 'Last answer skipped');

    await sendCallAudio(1); // clock: 4s
    hear(ws, 3.5, 'Anything else?');
    const third = await answerNow('That covers it.');
    assert.equal(lastUserMessage(third), '[Sarah | CLIENT | CTO]: Anything else?');
    // History: the skipped answer is gone, the transcript heard in its turn stays (with the earlier ME line).
    assert.deepEqual(
        third.messages.slice(1, -1).map(m => [m.role, m.content]),
        [
            ['user', '[Sarah | CLIENT | CTO]: When can you start?'],
            ['assistant', 'We can start Monday.'],
            ['user', '[Sarah | CLIENT | CTO]: Great.\n[Ali | ME | Tech lead]: We can start Monday.\n[Sarah | CLIENT | CTO]: And the budget?'],
        ]
    );
});

test('Quick re-press: Answer Now within (words / 2.5) seconds means the previous answer was not said', async () => {
    const twentyWords = 'We would set up each salon with its own login so the owner sees everything while staff see their own bookings only.';
    assert.equal(twentyWords.split(' ').length, 22); // needs 8.8s to read out
    await sendCallAudio(1); // clock: 5s
    hear(ws, 4.5, 'How would logins work?');
    await answerNow(twentyWords);

    const logged = [];
    const log = mock.method(console, 'log', (...args) => logged.push(args.join(' ')));
    mock.timers.tick(3_000);
    await sendCallAudio(1); // clock: 6s
    hear(ws, 5.5, 'Sorry, say that again?');
    const repressed = await answerNow(twentyWords);
    log.mock.restore();
    assert.equal(lastUserMessage(repressed), '[Sarah | CLIENT | CTO]: Sorry, say that again?');
    assert.ok(logged.includes('[Scripted] previous answer skipped (re-pressed after 3.0s)'), logged.join('\n'));
    // The skipped answers are not in the history; the questions heard in their turns are. ("That covers
    // it." from the test above was also re-pressed too soon: no time passed before this Answer Now.)
    assert.deepEqual(
        repressed.messages.slice(-3, -1).map(m => [m.role, m.content]),
        [
            ['user', '[Sarah | CLIENT | CTO]: Anything else?'],
            ['user', '[Sarah | CLIENT | CTO]: How would logins work?'],
        ]
    );

    // Re-pressed after enough time: the answer counts as said, and stays in the history.
    mock.timers.tick(9_000);
    await sendCallAudio(1); // clock: 7s
    hear(ws, 6.5, 'Got it.');
    const later = await answerNow('OK.');
    assert.equal(lastUserMessage(later), `[Ali | ME | Tech lead]: ${twentyWords}\n[Sarah | CLIENT | CTO]: Got it.`);
    assert.deepEqual(
        later.messages.slice(-4, -1).map(m => [m.role, m.content]),
        [
            ['user', '[Sarah | CLIENT | CTO]: How would logins work?'],
            ['user', '[Sarah | CLIENT | CTO]: Sorry, say that again?'],
            ['assistant', twentyWords],
        ]
    );
});

test('Team screenshots use the Team screenshot prompt; other profiles get the renderer prompt unchanged', async () => {
    const renderer = fs.readFileSync(path.join(__dirname, '../src/utils/renderer.js'), 'utf8');
    const manualPrompt = /const MANUAL_SCREENSHOT_PROMPT = `([\s\S]*?)`;/.exec(renderer)[1].replace(/\\`/g, '`');
    const image = Buffer.alloc(2000, 1).toString('base64');

    const send = async () => {
        const before = requests.length;
        await invoke('send-image-content', { data: image, prompt: manualPrompt });
        assert.equal(requests.length, before + 1);
        return requests.at(-1).messages.at(-1).content[0].text;
    };

    assert.equal(await send(), openai.TEAM_SCREENSHOT_PROMPT);
    for (const profile of ['interview', 'sales', 'meeting', 'presentation', 'negotiation', 'exam']) {
        openai.initializeNewSession(profile, '');
        assert.equal(await send(), manualPrompt, profile);
    }
});

test('other profiles: every answer stays in the history sent to the model, exactly as before', async () => {
    sessionRef.current.close();
    sessionRef.current = null;
    for (const profile of ['interview', 'sales', 'meeting', 'presentation', 'negotiation', 'exam']) {
        openai.initializeNewSession(profile, '');
        answers.push('First answer.', 'Second answer.');
        await invoke('send-text-message', 'First question?');
        openai.discardHeard(); // no live session: nothing to skip
        await invoke('send-text-message', 'Second question?');
        const body = requests.at(-1);
        assert.deepEqual(
            body.messages.slice(1),
            [
                { role: 'user', content: 'First question?' },
                { role: 'assistant', content: 'First answer.' },
                { role: 'user', content: 'Second question?' },
            ],
            profile
        );
    }
});

test.after(() => {
    if (sessionRef.current) sessionRef.current.close();
});
