// T3: launches the real app with a throwaway config and a stand-in for the Claude API, then walks the main flow:
// check a key, start a session, stream a long answer, end the session, read the debrief. Nothing leaves the machine.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
let home;

test.beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-e2e-'));
    const configDir =
        {
            win32: path.join(home, 'AppData', 'Roaming', 'phantom-config'),
            darwin: path.join(home, 'Library', 'Application Support', 'phantom-config'),
        }[process.platform] || path.join(home, '.config', 'phantom-config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ configVersion: 1, onboarded: true, layout: 'normal' }));
    app = await electron.launch({
        args: [`--user-data-dir=${path.join(home, 'userData')}`, path.join(__dirname, '..')],
        env: { ...process.env, HOME: home, USERPROFILE: home },
    });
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

test.afterEach(async () => {
    await app?.close();
    fs.rmSync(home, { recursive: true, force: true });
});

test('a session streams an answer without long frames and ends with a debrief', async () => {
    const page = await app.firstWindow();

    const claudeKey = page.getByPlaceholder('Optional (sk-ant-...)');
    await claudeKey.fill('test-key');
    await claudeKey.blur();
    await expect(page.getByText('Key works.')).toBeVisible();

    await page.getByRole('button', { name: /Start Session/ }).click();
    const input = page.getByPlaceholder('Type a message...');
    await expect(input).toBeVisible();

    // L5 guard: while the long answer streams, under 1 frame in 5 may take over 50 ms. Measured on the real code:
    // 0-2 such frames a run, the browser laying out the growing answer. Rendering on every token instead of once
    // per frame makes most frames long, and so does a render over 50 ms. Long animation frames, not long tasks:
    // the long-task API does not count requestAnimationFrame work.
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
    expect(longFrames.length, summary).toBeLessThan(frames / 5);

    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByTitle('End session and get debrief').click();
    await expect(page.getByText('The candidate answered clearly.')).toBeVisible({ timeout: 30000 });

    const requests = await app.evaluate(() => globalThis.__claudeRequests);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(QUESTION);
    expect(requests[1]).toContain(QUESTION); // the debrief covers the question that was asked
});
