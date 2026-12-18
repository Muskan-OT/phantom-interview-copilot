// B3: a question asked while an answer is being written replaces that answer, except that a typed or spoken question
// waits for a screen answer. The stand-in Claude API holds each answer open after its first words until the test
// lets it finish, and records whether the app cut the request off.
const { test, expect } = require('@playwright/test');
const { launchApp } = require('./launch');

let app;
let page;
let close;

test.beforeEach(async () => {
    ({ app, page, close } = await launchApp());
    await app.evaluate(() => {
        const sse = events => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
        const delta = text => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        const usage = { input_tokens: 10, output_tokens: 1 };
        const head = [
            { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-e2e', content: [], usage } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ];
        const tail = [
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
            { type: 'message_stop' },
        ];
        const requests = (globalThis.__requests = []);
        globalThis.__finish = label => requests.find(r => r.label === label && !r.finished)?.finish();
        globalThis.fetch = async (url, init = {}) => {
            const { hostname, pathname } = new URL(String(url));
            if (hostname !== 'api.anthropic.com') throw new Error(`blocked in the e2e test: ${hostname}`);
            if (pathname === '/v1/models') return Response.json({ data: [], has_more: false });
            const messages = JSON.parse(init.body).messages;
            const label = JSON.stringify(messages[messages.length - 1]).match(/[A-Z]+-\d/)?.[0] || '?';
            const request = { label, aborted: false, finished: false };
            requests.push(request);
            const finished = new Promise(resolve => (request.finish = resolve));
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
                async start(controller) {
                    const send = events => controller.enqueue(encoder.encode(sse(events)));
                    send([...head, delta(`${label} first words. `)]);
                    const aborted = new Promise(resolve => init.signal?.addEventListener('abort', resolve));
                    if ((await Promise.race([finished.then(() => 'finished'), aborted.then(() => 'aborted')])) === 'aborted') {
                        request.aborted = true;
                        controller.error(new DOMException('The operation was aborted.', 'AbortError'));
                        return;
                    }
                    request.finished = true;
                    send([delta(`${label} rest of the answer.`), ...tail]);
                    controller.close();
                },
            });
            return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        };
    });
});

test.afterEach(async () => close?.());

test('a newer question replaces the answer being written, and a typed question waits for a screen answer (B3)', async () => {
    await page.getByPlaceholder('Optional (sk-ant-...)').fill('test-key');
    await page.getByRole('button', { name: /Start Session/ }).click();
    const input = page.getByPlaceholder('Type a message...');
    await expect(input).toBeVisible();
    await page.evaluate(() => {
        window.__statuses = [];
        window.electron.ipcRenderer.on('update-status', (_, status) => window.__statuses.push(status));
    });

    const requests = () => app.evaluate(() => globalThis.__requests.map(({ label, aborted, finished }) => ({ label, aborted, finished })));
    const finish = label => app.evaluate((_electron, l) => globalThis.__finish(l), label);
    const responses = () => page.evaluate(() => document.querySelector('phantom-app').responses);
    const ask = async text => {
        await input.fill(text);
        await input.press('Enter');
    };
    const sendScreen = label =>
        page.evaluate(l => {
            window.electron.ipcRenderer.invoke('send-image-content', { data: 'A'.repeat(2000), prompt: `Solve ${l}` }); // not awaited: it ends when the answer does
        }, label);

    await test.step('a typed question replaces the one being answered', async () => {
        await ask('Question Q-1');
        await expect.poll(responses).toEqual(['Q-1 first words. ']);
        await ask('Question Q-2');
        await expect.poll(requests).toEqual([
            { label: 'Q-1', aborted: true, finished: false },
            { label: 'Q-2', aborted: false, finished: false },
        ]);
        await finish('Q-2');
        // The cut-off answer keeps its first words on screen; the new one gets its own card.
        await expect.poll(responses).toEqual(['Q-1 first words. ', 'Q-2 first words. Q-2 rest of the answer.']);
    });

    await test.step('a screen question replaces a screen question', async () => {
        await sendScreen('S-1');
        await expect.poll(async () => (await requests()).length).toBe(3);
        await sendScreen('S-2');
        await expect
            .poll(async () => (await requests()).slice(2))
            .toEqual([
                { label: 'S-1', aborted: true, finished: false },
                { label: 'S-2', aborted: false, finished: false },
            ]);
    });

    await test.step('a typed question waits for the screen answer, then is answered', async () => {
        await ask('Question Q-3');
        await page.waitForTimeout(500);
        expect((await requests()).length, 'Q-3 sent while the screen answer was still being written').toBe(4);
        await finish('S-2');
        await expect.poll(async () => (await requests()).map(r => r.label)).toEqual(['Q-1', 'Q-2', 'S-1', 'S-2', 'Q-3']);
        await finish('Q-3');
        await expect.poll(async () => (await responses()).at(-1)).toBe('Q-3 first words. Q-3 rest of the answer.');
        expect((await requests())[3]).toEqual({ label: 'S-2', aborted: false, finished: true });
    });

    const statuses = await page.evaluate(() => window.__statuses);
    expect(statuses.filter(s => /error|already answering/i.test(s))).toEqual([]);
    expect(statuses.at(-1)).toBe('Listening...');
});
