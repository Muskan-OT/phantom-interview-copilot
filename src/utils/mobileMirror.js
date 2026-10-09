// Mobile mirror: a small HTTP server on the local network that streams the overlay's answers to a
// phone browser via Server-Sent Events. Nothing leaves the LAN, and every request must carry a
// random per-run token so other devices on the network can't read the answers.

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const QRCode = require('qrcode');

const DEFAULT_PORT = 7788;
const MAX_RESPONSES = 30;

let server = null;
let token = null;
let port = null;
const clients = new Set();
let responses = [];
let status = '';

function getLanAddresses() {
    const addresses = [];
    for (const iface of Object.values(os.networkInterfaces())) {
        for (const addr of iface || []) {
            if (addr.family === 'IPv4' && !addr.internal) addresses.push(addr.address);
        }
    }
    return addresses;
}

function getUrls() {
    return server ? getLanAddresses().map(ip => `http://${ip}:${port}/?t=${token}`) : [];
}

// Each link carries a QR code (PNG data URL) so the phone can just scan it.
async function getInfo() {
    if (!server) return { running: false, links: [] };
    const links = await Promise.all(getUrls().map(async url => ({ url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) })));
    return { running: true, port, links };
}

function isAuthorized(url) {
    const given = Buffer.from(url.searchParams.get('t') || '');
    const expected = Buffer.from(token || '');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function broadcast(event) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(payload);
}

function snapshot() {
    return { type: 'snapshot', responses, status };
}

// Called for every main → renderer message; mirrors the ones the overlay displays.
function handleRendererEvent(channel, data) {
    let event;
    if (channel === 'new-response') {
        responses.push(String(data ?? ''));
        if (responses.length > MAX_RESPONSES) responses = responses.slice(-MAX_RESPONSES);
        event = { type: 'response', index: responses.length - 1, text: responses[responses.length - 1] };
    } else if (channel === 'update-response') {
        if (responses.length === 0) responses.push('');
        responses[responses.length - 1] = String(data ?? '');
        event = { type: 'response', index: responses.length - 1, text: responses[responses.length - 1] };
    } else if (channel === 'update-status') {
        status = String(data ?? '');
        event = { type: 'status', status };
    } else if (channel === 'clear-sensitive-data') {
        responses = [];
        status = '';
        event = snapshot();
    } else {
        return;
    }
    if (server) broadcast(event);
}

function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET' || !isAuthorized(url)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
    }

    const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

    if (url.pathname === '/') {
        const page = fs.readFileSync(path.join(__dirname, '..', 'mobile-mirror.html'), 'utf8').replaceAll('__TOKEN__', token);
        res.writeHead(200, { ...noStore, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page);
    } else if (url.pathname === '/marked.js') {
        res.writeHead(200, { ...noStore, 'Content-Type': 'application/javascript' });
        fs.createReadStream(path.join(__dirname, '..', 'assets', 'marked-4.3.0.min.js')).pipe(res);
    } else if (url.pathname === '/events') {
        res.writeHead(200, { ...noStore, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
    } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
    }
}

function listen(onPort) {
    return new Promise((resolve, reject) => {
        const s = http.createServer(handleRequest);
        s.once('error', reject);
        s.listen(onPort, '0.0.0.0', () => resolve(s));
    });
}

async function startMobileMirror() {
    if (server) return getInfo();
    token = crypto.randomBytes(6).toString('hex');
    try {
        server = await listen(DEFAULT_PORT);
    } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        server = await listen(0);
    }
    port = server.address().port;
    // Keep proxies / phone browsers from dropping idle SSE connections.
    server.keepAliveInterval = setInterval(() => {
        for (const res of clients) res.write(': ping\n\n');
    }, 15000);
    for (const url of getUrls()) {
        console.log(`Mobile mirror running — scan or open on your phone: ${url}`);
        console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
    }
    return getInfo();
}

async function stopMobileMirror() {
    if (!server) return getInfo();
    clearInterval(server.keepAliveInterval);
    for (const res of clients) res.end();
    clients.clear();
    server.close();
    server = null;
    token = null;
    port = null;
    return getInfo();
}

module.exports = { startMobileMirror, stopMobileMirror, getInfo, handleRendererEvent };
