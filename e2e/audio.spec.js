// L7: microphone audio reaches the live-audio socket in 100 ms chunks, keeps coming while the page is busy, and the
// microphone is released when the session ends. Chromium's fake microphone stands in for a real one, and
// fakeOpenAI.js for OpenAI.
const { test, expect } = require('@playwright/test');
const { launchApp } = require('./launch');

let app;
let page;
let close;

test.beforeEach(async () => {
    ({ app, page, close } = await launchApp({
        fakeOpenAI: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    }));
    const openAIKey = page.getByPlaceholder('Needed for live listening (sk-...)');
    await openAIKey.waitFor();
    await page.evaluate(async () => {
        await window.phantom.storage.updatePreference('audioMode', 'mic_only');
        // Keep every microphone stream the app opens, to check later that it was released.
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        window.__micStreams = [];
        navigator.mediaDevices.getUserMedia = async constraints => {
            const stream = await getUserMedia(constraints);
            window.__micStreams.push(stream);
            return stream;
        };
    });
    await openAIKey.fill('test-openai-key');
});

test.afterEach(async () => close?.());

test('microphone audio reaches live listening in 100 ms chunks, also while the page is busy, and is released at the end (L7)', async () => {
    await page.getByRole('button', { name: /Start Session/ }).click();
    const chunks = () =>
        app.evaluate(() =>
            (globalThis.__openai.sockets[0]?.sent || [])
                .filter(m => m.type === 'input_audio_buffer.append')
                .map(m => Buffer.byteLength(m.audio, 'base64'))
        );
    await expect.poll(async () => (await chunks()).length, { timeout: 15000 }).toBeGreaterThan(5);
    expect([...new Set(await chunks())], 'chunk sizes in bytes: 100 ms of 24 kHz 16-bit mono is 4,800').toEqual([4800]);

    // Block the page's main thread for 2 s, as a long render would. Audio must keep reaching main meanwhile, not
    // wait until the page is free again.
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const blocked = page.evaluate(() => {
        const end = Date.now() + 2000;
        while (Date.now() < end);
    });
    await wait(400);
    const atStart = (await chunks()).length;
    await wait(1000);
    const duringBlock = (await chunks()).length - atStart;
    await blocked;
    expect(duringBlock, 'chunks that reached main in 1 s while the page was blocked').toBeGreaterThanOrEqual(7);

    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByTitle('End session and get debrief').click();
    const micTracks = () => page.evaluate(() => window.__micStreams.flatMap(s => s.getTracks()).map(t => t.readyState));
    expect((await micTracks()).length, 'the app opened a microphone').toBeGreaterThan(0);
    await expect.poll(micTracks).not.toContain('live');
});
