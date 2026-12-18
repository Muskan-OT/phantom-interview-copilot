// Preloaded into the app's main process (`launchApp({ fakeOpenAI: true })`) for tests that use an OpenAI key. It
// stands in for OpenAI's live-audio socket and its HTTP API, so nothing leaves the machine. Tests drive it from
// `app.evaluate` through globalThis.__openai.
const { EventEmitter } = require('node:events');
const { net } = require('electron');

// expiresIn[i]: seconds until socket i's session ends, as its session.created reports (default 1 hour).
// keepAudio: false counts audio chunks (audioChunks) instead of keeping them, for long runs such as the soak test.
const fake = (globalThis.__openai = { openDelay: 0, expiresIn: [], sockets: [], requests: [], answer: 'Stand-in OpenAI answer.', keepAudio: true });

class FakeSocket extends EventEmitter {
    constructor(url) {
        super();
        this.url = url;
        this.readyState = FakeSocket.CONNECTING;
        this.sent = [];
        fake.sockets.push(this);
        setTimeout(() => {
            if (this.readyState !== FakeSocket.CONNECTING) return;
            this.readyState = FakeSocket.OPEN;
            this.emit('open');
            const expiresIn = fake.expiresIn[fake.sockets.indexOf(this)] ?? 3600;
            this.serverSends({ type: 'session.created', session: { expires_at: Math.floor(Date.now() / 1000) + expiresIn } });
        }, fake.openDelay);
    }
    serverSends(event) {
        this.emit('message', Buffer.from(JSON.stringify(event)));
    }
    send(data) {
        const message = JSON.parse(data);
        if (!fake.keepAudio && message.type === 'input_audio_buffer.append') this.audioChunks = (this.audioChunks || 0) + 1;
        else this.sent.push(message);
    }
    close() {
        if (this.readyState === FakeSocket.CLOSED) return;
        this.readyState = FakeSocket.CLOSED;
        setImmediate(() => this.emit('close', 1000, Buffer.alloc(0)));
    }
    // The server ends the connection, as when a realtime session reaches its time limit or the network drops.
    drop() {
        this.readyState = FakeSocket.CLOSED;
        this.emit('close', 1006, Buffer.alloc(0));
    }
}
Object.assign(FakeSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
const wsPath = require.resolve('ws');
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeSocket };

const sse = events => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
const usage = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } };

async function fakeFetch(url, init = {}) {
    const { hostname, pathname } = new URL(String(url));
    if (hostname !== 'api.openai.com') throw new Error(`blocked in the e2e test: ${hostname}`);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    fake.requests.push({ pathname, body, at: Date.now(), socketOpen: fake.sockets.some(s => s.readyState === FakeSocket.OPEN) });
    if (pathname.startsWith('/v1/models')) return Response.json({ id: 'gpt-4.1-mini', object: 'model' });
    if (pathname !== '/v1/chat/completions') return Response.json({ error: { message: 'not faked' } }, { status: 404 });
    if (!body.stream) return Response.json({ choices: [{ message: { role: 'assistant', content: fake.answer } }], usage });
    const chunks = [{ choices: [{ delta: { content: fake.answer } }] }, { choices: [], usage }];
    return new Response(sse(chunks), { headers: { 'content-type': 'text/event-stream' } });
}
net.fetch = fakeFetch;
globalThis.fetch = fakeFetch;
