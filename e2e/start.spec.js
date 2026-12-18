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

test('a session ended while live listening connects does not keep the socket open (L10)', async () => {
    await page.getByRole('button', { name: /Start Session/ }).click();
    await expect(page.getByPlaceholder('Type a message...')).toBeVisible();
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByTitle('End session and get debrief').click();
    expect(await sockets()).toEqual([0]);
    await page.waitForTimeout(4500); // past the moment the socket opens
    expect(await sockets()).toEqual([3]);
});
