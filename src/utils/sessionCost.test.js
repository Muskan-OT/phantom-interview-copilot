const test = require('node:test');
const assert = require('node:assert');
const { resetSessionCost, addTokens, addWhisperSeconds } = require('./sessionCost');

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('the session cost adds each call at its model price, with cached input cheaper (U3)', () => {
    assert.deepStrictEqual(resetSessionCost(), { tokens: 0, cost: 0 });

    // gpt-4.1-mini: 5,000 input of which 4,000 cached, 200 output.
    let total = addTokens('gpt-4.1-mini', { input: 5000, cached: 4000, output: 200 });
    close(total.cost, (1000 * 0.4 + 4000 * 0.1 + 200 * 1.6) / 1e6);
    assert.strictEqual(total.tokens, 5200);

    // Claude Opus 5: 100 fresh, 5,000 written to the cache, 0 read, 300 output.
    const before = total.cost;
    total = addTokens('claude-opus-5', { input: 5100, cacheWrite: 5000, output: 300 });
    close(total.cost - before, (100 * 5 + 5000 * 6.25 + 300 * 25) / 1e6);
    assert.strictEqual(total.tokens, 5200 + 5400);

    // A fallback Claude model is priced as Opus 5; Whisper by the minute.
    const beforeFallback = total.cost;
    total = addTokens('claude-opus-4-8', { input: 1000, output: 0 });
    close(total.cost - beforeFallback, 0.005);
    const beforeWhisper = total.cost;
    total = addWhisperSeconds(30);
    close(total.cost - beforeWhisper, 0.003);

    assert.deepStrictEqual(resetSessionCost(), { tokens: 0, cost: 0 });
    assert.deepStrictEqual(addTokens('gpt-4.1-mini', null), { tokens: 0, cost: 0 }, 'a call without usage adds nothing');
});
