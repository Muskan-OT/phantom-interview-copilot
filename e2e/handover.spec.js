// L10: a live session is replaced before OpenAI's 60-minute limit. The replacement opens 3 minutes before the end,
// so the stand-in (fakeOpenAI.js) reports the first session as ending about 3 minutes from now and it starts within
// seconds. Tagged audio chunks show which socket each piece of audio went to.
const { test, expect } = require('@playwright/test');
const { launchApp } = require('./launch');

let app;
let page;
let close;

test.beforeEach(async () => {
    ({ app, page, close } = await launchApp({ fakeOpenAI: true }));
    await page.getByPlaceholder('Needed for live listening (sk-...)').fill('test-openai-key');
    // An audio port like the capture's (L7), opened before the session so it cannot be mixed up with the capture's own.
    await page.evaluate(
        () =>
            new Promise(resolve => {
                const onPort = e => e.data?.phantomAudioPort === 'speaker' && resolve((window.__testPort = e.ports[0]));
                window.addEventListener('message', onPort, { once: true });
                window.electron.openAudioPort('speaker');
            })
    );
});

test.afterEach(async () => close?.());

const setFake = settings => app.evaluate((_electron, s) => Object.assign(globalThis.__openai, s), settings);
const sockets = () => app.evaluate(() => globalThis.__openai.sockets.map(s => s.readyState)); // 0 connecting, 1 open, 3 closed
const sent = index => app.evaluate((_electron, i) => globalThis.__openai.sockets[i].sent, index);
const sentTypes = async index => (await sent(index)).map(m => m.type);
const tagged = async index =>
    (await sent(index))
        .filter(m => m.type === 'input_audio_buffer.append')
        .map(m => atob(m.audio))
        .filter(a => a.startsWith('TAG'));
const sendAudio = tag => page.evaluate(t => window.__testPort.postMessage(new TextEncoder().encode(t).buffer), tag);
const serverSends = (index, event) => app.evaluate((_electron, [i, e]) => globalThis.__openai.sockets[i].serverSends(e), [index, event]);
const start = async () => {
    await page.getByRole('button', { name: /Start Session/ }).click();
    await expect(page.getByPlaceholder('Type a message...')).toBeVisible();
};

test('the session is replaced at a pause in speech, with overlap and no reconnect (L10)', async () => {
    await setFake({ expiresIn: [184] });
    await start();
    await expect.poll(sockets).toEqual([1]);
    await serverSends(0, { type: 'input_audio_buffer.speech_started' });
    await sendAudio('TAG-01');

    // The replacement opens while the old socket still runs, and waits: the interviewer is still speaking.
    await expect.poll(sockets, { timeout: 10000 }).toEqual([1, 1]);
    expect((await sentTypes(1))[0], 'the session settings go first').toBe('session.update');
    await sendAudio('TAG-02');
    await expect.poll(() => tagged(0)).toEqual(['TAG-01', 'TAG-02']);
    expect(await tagged(1)).toEqual([]);

    // The pause: later audio goes to the replacement only.
    await serverSends(0, { type: 'input_audio_buffer.speech_stopped', item_id: 'item-1', audio_end_ms: 0 });
    await sendAudio('TAG-03');
    await expect.poll(() => tagged(1)).toEqual(['TAG-03']);

    // The old socket still delivers the transcript of what it heard, and it is answered.
    await serverSends(0, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: 'What is a closure?' });
    await expect(page.getByText('Stand-in OpenAI answer.')).toBeVisible();

    // Then the app closes the old socket, and does not take that for a dropped connection.
    await expect.poll(sockets, { timeout: 15000 }).toEqual([3, 1]);
    await page.waitForTimeout(2500); // past the reconnect delay
    expect(await sockets()).toEqual([3, 1]);
    expect(await tagged(0)).toEqual(['TAG-01', 'TAG-02']);
    expect(await sentTypes(0)).not.toContain('input_audio_buffer.commit');
});

test('speech that runs into the end of a session is cut there, and the old session transcribes its part (L10)', async () => {
    // Ends in 33 s: the replacement starts at once, and 30 s before the end it takes over even mid-speech.
    // Each socket opens 1 s after it is created, so the test can start speech before the replacement opens.
    await setFake({ expiresIn: [33], openDelay: 1000 });
    await start();
    await expect.poll(sockets, { intervals: [50] }).toEqual([1, 0]);
    await serverSends(0, { type: 'input_audio_buffer.speech_started' });
    await sendAudio('TAG-01');

    await expect.poll(() => sentTypes(0), { timeout: 10000 }).toContain('input_audio_buffer.commit');
    await sendAudio('TAG-02');
    await expect.poll(() => tagged(1)).toEqual(['TAG-02']);
    expect(await tagged(0)).toEqual(['TAG-01']);
    await expect.poll(sockets, { timeout: 15000 }).toEqual([3, 1]);
});

test('ending the session while a replacement waits closes both sockets (L10)', async () => {
    await setFake({ expiresIn: [184] });
    await start();
    await expect.poll(sockets).toEqual([1]);
    await serverSends(0, { type: 'input_audio_buffer.speech_started' });
    await expect.poll(sockets, { timeout: 10000 }).toEqual([1, 1]);

    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByTitle('End session and get debrief').click();
    await expect.poll(sockets).toEqual([3, 3]);
    await page.waitForTimeout(2500); // past the reconnect delay
    expect(await sockets()).toEqual([3, 3]);
});
