const test = require('node:test');
const assert = require('node:assert');
const { percentile, formatTrace, formatSummary } = require('./latency');

test('percentile uses nearest rank', () => {
    const values = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    assert.strictEqual(percentile(values, 50), 5);
    assert.strictEqual(percentile(values, 90), 9);
    assert.strictEqual(percentile([42], 90), 42);
});

test('formatTrace offsets steps from the first one and skips missing steps', () => {
    const line = formatTrace({ kind: 'screen', ok: true, provider: 'Claude', frameCaptured: 1000, imageEncoded: 1040, sent: 1050, lastToken: 4000 });
    assert.match(line, /screen Claude \| frameCaptured=\+0 imageEncoded=\+40 sent=\+50 lastToken=\+3000$/);
    assert.doesNotMatch(line, /NaN|undefined/);
    assert.match(formatTrace({ kind: 'voice', ok: false, aborted: true, fragments: 1, sent: 0 }), /voice REPLACED fragments=1/);
    assert.match(formatTrace({ kind: 'voice', ok: false, fragments: 1, sent: 0 }), /voice FAILED/);
});

test('formatSummary reports headline and step gaps, with n when some traces lack a step', () => {
    const traces = [
        { kind: 'voice', speechStopped: 0, vadEvent: 800, transcript: 1000, firstRender: 3000, lastToken: 5000 },
        { kind: 'voice', speechStopped: 0, vadEvent: 900, transcript: 1300, lastToken: 6000 },
    ];
    const line = formatSummary('voice', traces);
    assert.match(line, /over last 2:/);
    assert.match(line, /speechStopped→firstRender 3000\/3000 n=1/);
    assert.match(line, /speechStopped→vadEvent 800\/900/);
    assert.doesNotMatch(line, /NaN|undefined/);
});
