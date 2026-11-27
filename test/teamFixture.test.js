// Replays timings from a real scripted-mode Team call (test/fixtures/team-scripted-session.json).
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/team-scripted-session.json');
const { SpokenAnswers } = require('../src/utils/spokenAnswers');
const { teamKeyterms } = require('../src/utils/teamParticipants');

// Answer `turn`'s reply finished at its timestamp; Answer Now is pressed `afterMs` later.
function repress(turn, afterMs) {
    let now = turn.timestamp;
    const spoken = new SpokenAnswers({ now: () => now });
    const session = {};
    spoken.answerFinished(spoken.answerStarted(), { text: turn.ai_response, at: 0, session });
    now += afterMs;
    const skippedAfter = spoken.skipIfRepressedTooSoon();
    return { skippedAfter, inserted: spoken.take(session).length === 1 };
}

test('fixture: in the real call, answers re-pressed after 3-4s were inserted as spoken', () => {
    const quick = fixture.turns.filter((t, i) => i > 0 && t.timestamp - fixture.turns[i - 1].timestamp < 5000);
    assert.ok(quick.length >= 3, 'the fixture has the quick re-presses');
    for (const t of quick)
        assert.ok(
            t.segments.some(s => s.voiceKey === 'me'),
            'each got a ME line at the time'
        );
});

test('a re-press 3s after a real answer skips it', () => {
    const turn = fixture.turns[4]; // 65 words: 26s to read out
    const result = repress(turn, 3000);
    assert.equal(result.skippedAfter, 3);
    assert.equal(result.inserted, false);
});

test('a re-press after enough time inserts the real answer as a ME line', () => {
    const turn = fixture.turns[4];
    const words = turn.ai_response.trim().split(/\s+/).length;
    const result = repress(turn, Math.ceil((words / 2.5) * 1000) + 500);
    assert.equal(result.skippedAfter, null);
    assert.equal(result.inserted, true);
});

test('fixture participants become Deepgram key terms ("Areesha" was heard as "Asia")', () => {
    assert.ok(fixture.turns[0].transcription.includes('Asia'));
    const terms = teamKeyterms(fixture.participants, { myCompany: 'Hybrid Media Works', clientCompany: '' });
    for (const name of ['zaryab', 'areesha', 'abdullah', 'Hybrid Media Works']) assert.ok(terms.includes(name), name);
});

test('key terms are trimmed, de-duplicated and capped', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `Person ${i}` }));
    assert.equal(teamKeyterms(many).length, 40);
    assert.deepEqual(teamKeyterms([{ name: '  Ali\n Khan ' }, { name: 'ali khan' }, { name: '' }], { myCompany: 'Acme' }), ['Ali Khan', 'Acme']);
});
