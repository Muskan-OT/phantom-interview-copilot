// L13 soak test: runs a live session in the real app for an hour and checks it does not degrade. Chromium's fake
// microphone streams audio the whole time, and fakeOpenAI.js stands in for OpenAI, so nothing leaves the machine and
// no key is used. A question comes every 20 seconds; memory and CPU are sampled every minute.
// Run: node e2e/soak.js [minutes, default 60] [results.json]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launchApp } = require('./launch');

const MINUTES = Number(process.argv[2]) || 60;
const OUT = process.argv[3] || path.join(os.tmpdir(), `phantom-soak-${Date.now()}.json`);
const QUESTION_EVERY_MS = 20000;
const IDLE_MS = 60000; // no questions in the first and last minute, to measure idle CPU

// About the length of a real answer (1,500 characters of markdown), so rendering and history grow as in a session.
const ANSWER = Array.from(
    { length: 6 },
    (_, i) =>
        `## Part ${i + 1}\n\nI would **start with the goal**, then the trade-off, then one example.\n\n- the first step\n- what to watch for\n\n`
).join('');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mb = bytes => Math.round(bytes / 1048576);
const median = values => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];

(async () => {
    const { app, page, configDir, close } = await launchApp({
        fakeOpenAI: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--js-flags=--expose-gc'],
    });
    // The [latency] lines the main process prints for each answer (L1); with the stand-in they time the app itself.
    const latency = [];
    app.process().stdout.on('data', data => {
        for (const line of String(data).split('\n')) {
            const m = line.match(/^\[latency\] voice (\S+).*\| (.*)$/);
            if (!m) continue;
            const steps = Object.fromEntries(m[2].split(' ').map(s => s.split('=+').map((v, i) => (i ? Number(v) : v))));
            latency.push({
                at: Date.now(),
                status: m[1],
                toFirstRender: steps.firstRender - steps.transcript,
                toLastToken: steps.lastToken - steps.transcript,
            });
        }
    });

    const openAIKey = page.getByPlaceholder('Needed for live listening (sk-...)');
    await openAIKey.waitFor();
    await page.evaluate(() => window.phantom.storage.updatePreference('audioMode', 'mic_only'));
    await openAIKey.fill('test-openai-key');
    await app.evaluate((_electron, answer) => Object.assign(globalThis.__openai, { keepAudio: false, answer }), ANSWER);
    await page.getByRole('button', { name: /Start Session/ }).click();
    await page.getByPlaceholder('Type a message...').waitFor();

    const started = Date.now();
    const samples = [];
    let asked = 0;
    let nextQuestion = started + IDLE_MS;
    let nextSample = started + 60000;
    const ask = n =>
        app.evaluate((_electron, n) => {
            const socket = globalThis.__openai.sockets.filter(s => s.readyState === 1).at(-1);
            if (!socket) return false;
            const item = `soak-${n}`;
            socket.serverSends({ type: 'input_audio_buffer.speech_started', item_id: item });
            socket.serverSends({ type: 'input_audio_buffer.speech_stopped', item_id: item, audio_end_ms: 0 });
            socket.serverSends({
                type: 'conversation.item.input_audio_transcription.completed',
                item_id: item,
                transcript: `Tell me about a time you led a team through a difficult project, number ${n}?`,
            });
            globalThis.__openai.requests.length = 0; // the stand-in's own log would grow too
            return true;
        }, n);
    const sample = async () => {
        const main = await app.evaluate(({ app: electronApp }) => {
            globalThis.gc?.();
            const fake = globalThis.__openai;
            return {
                heap: process.memoryUsage().heapUsed,
                processes: electronApp
                    .getAppMetrics()
                    .map(p => ({ type: p.type, cpu: p.cpu.percentCPUUsage, workingSetKB: p.memory.workingSetSize })),
                sockets: fake.sockets.map(s => s.readyState),
                audioChunks: fake.sockets.reduce((sum, s) => sum + (s.audioChunks || 0), 0),
            };
        });
        const renderer = await page.evaluate(() => {
            globalThis.gc?.();
            return { heap: performance.memory.usedJSHeapSize };
        });
        const historyDir = path.join(configDir, 'history');
        const sessionBytes = fs.readdirSync(historyDir).reduce((sum, f) => sum + fs.statSync(path.join(historyDir, f)).size, 0);
        const s = {
            minute: Math.round((Date.now() - started) / 60000),
            asked,
            answered: latency.filter(l => l.status !== 'FAILED' && l.status !== 'REPLACED').length,
            mainHeapMB: mb(main.heap),
            rendererHeapMB: mb(renderer.heap),
            workingSetMB: Math.round(main.processes.reduce((sum, p) => sum + p.workingSetKB, 0) / 1024),
            cpuPercent: Math.round(main.processes.reduce((sum, p) => sum + p.cpu, 0) * 10) / 10,
            sessionFileKB: Math.round(sessionBytes / 1024),
            audioChunks: main.audioChunks,
            sockets: main.sockets.join(''),
        };
        samples.push(s);
        console.log(JSON.stringify(s));
    };

    await sample(); // the first CPU reading only starts the measurement window
    while (Date.now() - started < MINUTES * 60000) {
        const now = Date.now();
        if (now >= nextSample) {
            await sample();
            nextSample += 60000;
        }
        if (now >= nextQuestion && now < started + MINUTES * 60000 - IDLE_MS) {
            if (await ask(asked + 1)) asked++;
            nextQuestion += QUESTION_EVERY_MS;
        }
        await sleep(250);
    }
    await sample();

    const answered = latency.filter(l => Number.isFinite(l.toFirstRender));
    const firstTen = answered.slice(0, 10);
    const lastTen = answered.slice(-10);
    const summary = {
        minutes: MINUTES,
        asked,
        answered: answered.length,
        failed: latency.length - answered.length,
        firstRenderMedianMs: { firstTen: median(firstTen.map(l => l.toFirstRender)), lastTen: median(lastTen.map(l => l.toFirstRender)) },
        lastTokenMedianMs: { firstTen: median(firstTen.map(l => l.toLastToken)), lastTen: median(lastTen.map(l => l.toLastToken)) },
    };
    console.log(JSON.stringify(summary));
    fs.writeFileSync(OUT, JSON.stringify({ summary, samples, latency }, null, 2));
    console.log(`Results: ${OUT}`);
    await close();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
