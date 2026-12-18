// L9 and L10: a session does not wait for live listening to connect. The stand-in socket (fakeOpenAI.js) opens only
// after 4 s, so the test can see what the app does in the meantime.
const { test, expect } = require('@playwright/test');
const { launchApp } = require('./launch');

let app;
let page;
let close;

test.beforeEach(async () => {
    ({ app, page, close } = await launchApp({ fakeOpenAI: true }));
    await app.evaluate(() => (globalThis.__openai.openDelay = 4000));
    await page.getByPlaceholder('Needed for live listening (sk-...)').fill('test-openai-key');
});

test.afterEach(async () => close?.());

const sockets = () => app.evaluate(() => globalThis.__openai.sockets.map(s => s.readyState)); // 0 connecting, 1 open, 3 closed
const chatRequests = () =>
    app.evaluate(() =>
        globalThis.__openai.requests
            .filter(r => r.pathname === '/v1/chat/completions' && r.body.stream)
            .map(r => ({ screen: r.body.messages.some(m => Array.isArray(m.content)), socketOpen: r.socketOpen }))
    );

test('the live view opens and answers questions while live listening connects (L10)', async () => {
    await page.getByRole('button', { name: /Start Session/ }).click();
    const input = page.getByPlaceholder('Type a message...');
    await expect(input).toBeVisible();
    expect(await sockets(), 'live view shown only after the socket opened').toEqual([0]);

    await input.fill('What is a closure?');
    await input.press('Enter');
    await expect(page.getByText('Stand-in OpenAI answer.')).toBeVisible();
    expect(await chatRequests()).toEqual([{ screen: false, socketOpen: false }]);

    await expect.poll(sockets, { timeout: 10000 }).toEqual([1]);
    await expect.poll(() => page.evaluate(() => document.querySelector('phantom-app').statusText)).toBe('Live');
    expect(await app.evaluate(() => globalThis.__openai.sockets[0].sent.map(m => m.type))).toContain('session.update');
});

test('a screen question from the start screen is answered while live listening connects (L9)', async () => {
    await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('capture-screen-still');
        ipcMain.handle('capture-screen-still', () => ({ success: true, data: 'A'.repeat(2000) }));
    });
    // What a rebound Analyze Screen key (one with a modifier, so it works outside a session) does from the start screen.
    await page.evaluate(() => window.phantom.handleShortcut('analyze-screen'));
    await expect(page.getByText('Stand-in OpenAI answer.')).toBeVisible();
    expect(await chatRequests()).toEqual([{ screen: true, socketOpen: false }]);
});

test('audio that arrives while live listening connects or reconnects is sent once a socket opens (L10)', async () => {
    // Tagged chunks, so the app's own (silent) system-audio chunks can be told apart. They go on an audio port like
    // the capture's (L7), opened before the session so it cannot be mixed up with the capture's own.
    await page.evaluate(
        () =>
            new Promise(resolve => {
                window.addEventListener('message', e => e.data?.phantomAudioPort === 'speaker' && resolve((window.__testPort = e.ports[0])), {
                    once: true,
                });
                window.electron.openAudioPort('speaker');
            })
    );
    const sendAudio = tag => page.evaluate(t => window.__testPort.postMessage(new TextEncoder().encode(t).buffer), tag);
    await page.getByRole('button', { name: /Start Session/ }).click();
    await expect(page.getByPlaceholder('Type a message...')).toBeVisible();
    const sent = index => app.evaluate((_electron, i) => globalThis.__openai.sockets[i].sent, index);
    const tagged = async index =>
        (await sent(index))
            .filter(m => m.type === 'input_audio_buffer.append')
            .map(m => atob(m.audio))
            .filter(a => a.startsWith('TAG'));

    await sendAudio('TAG-01');
    await sendAudio('TAG-02');
    await expect.poll(sockets, { timeout: 10000 }).toEqual([1]);
    expect((await sent(0))[0].type, 'the session settings go first').toBe('session.update');
    expect(await tagged(0)).toEqual(['TAG-01', 'TAG-02']);

    // The server ends the connection. The app reconnects after 2 s; the new socket opens 1 s after that.
    await app.evaluate(() => {
        globalThis.__openai.openDelay = 1000;
        globalThis.__openai.sockets[0].drop();
    });
    await sendAudio('TAG-03');
    await expect.poll(sockets, { timeout: 15000 }).toEqual([3, 1]);
    expect(await tagged(1)).toEqual(['TAG-03']);
});

test('a session ended while live listening connects does not keep the socket open (L10)', async () => {
    await page.getByRole('button', { name: /Start Session/ }).click();
    await expect(page.getByPlaceholder('Type a message...')).toBeVisible();
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByTitle('End session and get debrief').click();
    expect(await sockets()).toEqual([0]);
    await page.waitForTimeout(4500); // past the moment the socket opens
    expect(await sockets()).toEqual([3]);
});
