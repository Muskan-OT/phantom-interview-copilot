// T3: launches the real app with a throwaway config and a stand-in for the Claude API, then walks the main flow:
// check a key, start a session, stream a long answer, end the session, read the debrief. No AI request leaves the machine.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchApp } = require('./launch');

const QUESTION = 'Tell me about yourself';
const DEBRIEF = '## Session Summary\nThe candidate answered clearly.\n\n## Strengths\n- A clear structure';

// About 1,500 tokens of what a real answer holds (headings, lists, code), cut into 4-character deltas.
function answerDeltas() {
    let text = '';
    for (let i = 1; text.length < 6000; i++) {
        text += `## Point ${i}\n\nThe **key idea** in part ${i} is to explain the trade-off first, then give one concrete example.\n\n`;
        text += `- the first step, with \`inline code\`\n- the second step\n- what to watch for\n\n`;
        text += '```js\nfunction step' + i + '(items) {\n    return items.map(x => x * ' + i + ');\n}\n```\n\n';
    }
    return (text + 'END-OF-ANSWER').match(/[\s\S]{1,4}/g);
}

let app;
let page;
let close;
let configDir;

test.beforeEach(async () => {
    ({ app, page, close, configDir } = await launchApp());
    // The Anthropic SDK in the main process calls the global fetch; answer it here instead of the network.
    await app.evaluate(
        (_electron, { deltas, debrief }) => {
            const sse = events => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
            const delta = text => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
            const usage = { input_tokens: 10, output_tokens: 1 };
            const head = [
                { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-e2e', content: [], usage } },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            ];
            const tail = [
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: deltas.length } },
                { type: 'message_stop' },
            ];
            globalThis.__claudeRequests = [];
            globalThis.fetch = async (url, init = {}) => {
                const { hostname, pathname } = new URL(String(url));
                if (hostname !== 'api.anthropic.com') throw new Error(`blocked in the e2e test: ${hostname}`);
                if (pathname === '/v1/models') return Response.json({ data: [], has_more: false });
                const body = JSON.parse(init.body);
                globalThis.__claudeRequests.push(JSON.stringify(body.messages));
                const pieces = JSON.stringify(body.messages).includes('debrief') ? [debrief] : deltas;
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    async start(controller) {
                        controller.enqueue(encoder.encode(sse(head)));
                        for (let i = 0; i < pieces.length; i++) {
                            controller.enqueue(encoder.encode(sse([delta(pieces[i])])));
                            if (i % 5 === 4) await new Promise(r => setTimeout(r, 4)); // arrives in bursts, like a real stream
                        }
                        controller.enqueue(encoder.encode(sse(tail)));
                        controller.close();
                    },
                });
                return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
            };
        },
        { deltas: answerDeltas(), debrief: DEBRIEF }
    );
});

test.afterEach(async () => close?.());

test('a session streams an answer without long frames and ends with a debrief', async () => {
    const claudeKey = page.getByPlaceholder('Optional (sk-ant-...)');
    const startButton = page.getByRole('button', { name: /Start Session/ });
    const startTop = () => startButton.evaluate(b => b.getBoundingClientRect().top);
    await claudeKey.fill('test-key');
    const topBefore = await startTop();
    await claudeKey.blur();
    await expect(page.getByText('Key works.')).toBeVisible();
    // A click on Start Session takes focus from a key field, and that starts the key check. A check line that
    // pushed the button down before the click ended lost the click (seen on Linux CI).
    expect(await startTop(), 'Start Session moved when the key check showed').toBe(topBefore);

    await startButton.click();
    const input = page.getByPlaceholder('Type a message...');
    await expect(input).toBeVisible();

    // L5 guard: while the long answer streams, under half the frames may take over 50 ms. The real code: 0-3% on a
    // desktop, 22% on a CI runner that paints without a GPU. Rendering on every token instead of once per frame:
    // 81%; a render over 50 ms: 86%. Long animation frames, not long tasks: the long-task API does not count
    // requestAnimationFrame work.
    await page.evaluate(() => {
        window.__frames = 0;
        window.__counting = true;
        const tick = () => {
            window.__frames++;
            if (window.__counting) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        window.__longFrames = [];
        new PerformanceObserver(list => window.__longFrames.push(...list.getEntries().map(e => Math.round(e.duration)))).observe({
            type: 'long-animation-frame',
        });
    });
    await input.fill(QUESTION);
    await input.press('Enter');
    await expect(page.locator('#responseContainer')).toContainText('END-OF-ANSWER', { timeout: 60000 });
    await expect(page.locator('#responseContainer')).toContainText('Point 1');
    const { frames, longFrames } = await page.evaluate(() => {
        window.__counting = false;
        return { frames: window.__frames, longFrames: window.__longFrames };
    });
    const summary = `${longFrames.length} of ${frames} frames over 50 ms: [${longFrames.join(', ')}]`;
    test.info().annotations.push({ type: 'stream frames', description: summary });
    expect(longFrames.length, summary).toBeLessThan(frames / 2);

    // U3: the live bar shows what the answer cost. The stand-in reports 10 input tokens and one output token per
    // piece, at Claude Opus 5 prices ($5 and $25 per million).
    const pieces = answerDeltas().length;
    const cost = ((10 * 5 + pieces * 25) / 1e6).toFixed(2);
    await expect(page.getByText(`~$${cost} · ${((10 + pieces) / 1000).toFixed(1)}k tokens`)).toBeVisible();

    // The answer has code, so the Code Assistant opens by itself with the question and the code.
    const overlayPage = () => app.windows().find(w => w.url().endsWith('coding-overlay.html'));
    await expect.poll(overlayPage).toBeTruthy();
    await expect(overlayPage().locator('#questionText')).toHaveText(QUESTION);
    await expect(overlayPage().locator('#solutionBody')).toContainText('function step1');
    await expect(page.locator('.overlay-btn.active'), 'the toolbar button shows it open').toBeVisible();

    // L13: main saves each answered question itself, in the background, before the session ends.
    const historyDir = path.join(configDir, 'history');
    const saved = () => {
        const files = fs.readdirSync(historyDir);
        if (files.length !== 1) return { files };
        const session = JSON.parse(fs.readFileSync(path.join(historyDir, files[0]), 'utf8'));
        const turn = session.conversationHistory[0] || {};
        return { question: turn.transcription, answered: !!turn.ai_response?.endsWith('END-OF-ANSWER'), debrief: JSON.stringify(session.debrief) };
    };
    await expect.poll(saved).toEqual({ question: QUESTION, answered: true, debrief: 'null' });

    // From another page (Settings) during a session, the top bar and the menu lead back to it, with the answer still there.
    const menu = page.getByRole('button', { name: 'Menu' });
    await menu.click();
    await page.getByTitle('Settings', { exact: true }).click();
    await page.getByRole('button', { name: '← Back to session' }).click();
    await expect(page.locator('#responseContainer')).toContainText('END-OF-ANSWER');
    await menu.click();
    await page.getByTitle('Settings', { exact: true }).click();
    await menu.click();
    await page.getByRole('button', { name: 'Back to Session', exact: true }).click();
    await expect(page.locator('#responseContainer')).toContainText('END-OF-ANSWER');

    // Ended from another page: the red dot ends the session with a debrief; it used to quit the app there.
    await menu.click();
    await page.getByTitle('Settings', { exact: true }).click();
    await page.getByTitle('Close').click();
    await expect(page.getByText('The candidate answered clearly.')).toBeVisible({ timeout: 30000 });

    const requests = await app.evaluate(() => globalThis.__claudeRequests);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(QUESTION);
    expect(requests[1]).toContain(QUESTION); // the debrief covers the question that was asked

    // The debrief is added to the saved session, which keeps the question and answer.
    await expect.poll(() => [saved().answered, saved().debrief?.includes('answered clearly')]).toEqual([true, true]);
});
