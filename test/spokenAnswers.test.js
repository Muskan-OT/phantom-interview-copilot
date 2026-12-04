const test = require('node:test');
const assert = require('node:assert/strict');
const { SpokenAnswers, withSpokenAnswers, ME_VOICE_KEY } = require('../src/utils/spokenAnswers');
const { SpeakerRegistry } = require('../src/utils/speakerRegistry');
const { LabeledTranscript } = require('../src/utils/teamAudio');
const { shouldOpenMic } = require('../src/utils/micPolicy');

const PARTICIPANTS = [
    { id: 'me', name: 'Ali', side: 'team', role: 'Tech lead', isMe: true },
    { id: 'sarah', name: 'Sarah', side: 'client', role: 'CTO' },
];

// A final Deepgram result on channel 0 (scripted mode is mono call audio, diarized).
function result(start, text, speaker = 0) {
    const words = text.split(' ').map((w, i) => ({ word: w, punctuated_word: w, start: start + i * 0.1, speaker }));
    return { channel_index: [0, 1], start, duration: 1, is_final: true, channel: { alternatives: [{ transcript: text, words }] } };
}

test('a finished answer becomes a ME line on the next take, then is gone', () => {
    const spoken = new SpokenAnswers();
    const session = {};
    const token = spoken.answerStarted();
    assert.equal(spoken.answerFinished(token, { text: 'We can  start\nMonday.', at: 2, session }), true);
    assert.deepEqual(spoken.take(session), [{ voiceKey: ME_VOICE_KEY, start: 2, text: 'We can start Monday.' }]);
    assert.deepEqual(spoken.take(session), []);
});

test('Discard after the answer finished: it is not inserted', () => {
    const spoken = new SpokenAnswers();
    const token = spoken.answerStarted();
    spoken.answerFinished(token, { text: 'Skip me.', at: 1, session: {} });
    assert.equal(spoken.skipLast(), true);
    assert.equal(spoken.hasPending(), false);
    assert.equal(spoken.skipLast(), false, 'nothing left to skip');
});

test('Discard while the answer is still generating: it is not inserted when it finishes', () => {
    const spoken = new SpokenAnswers();
    const token = spoken.answerStarted();
    assert.equal(spoken.skipLast(), true);
    assert.equal(spoken.answerFinished(token, { text: 'Too late.', at: 1, session: {} }), false);
    assert.equal(spoken.hasPending(), false);
});

test('Discard skips only the latest answer', () => {
    const spoken = new SpokenAnswers();
    const session = {};
    spoken.answerFinished(spoken.answerStarted(), { text: 'First.', at: 1, session });
    spoken.answerFinished(spoken.answerStarted(), { text: 'Second.', at: 2, session });
    spoken.skipLast();
    assert.deepEqual(
        spoken.take(session).map(l => l.text),
        ['First.']
    );
});

test('a failed or empty answer is never inserted', () => {
    const spoken = new SpokenAnswers();
    const failed = spoken.answerStarted();
    spoken.answerFailed(failed);
    assert.equal(spoken.answerFinished(spoken.answerStarted(), { text: '   ', at: 1, session: {} }), false);
    assert.equal(spoken.hasPending(), false);
});

test('onSkip gets the history entry of every skipped answer, and only of those', () => {
    let clock = 0;
    const skipped = [];
    const spoken = new SpokenAnswers({ now: () => clock, onSkip: entry => skipped.push(entry) });
    const session = {};

    // Discard after it finished.
    spoken.answerFinished(spoken.answerStarted(), { text: 'Discarded after.', at: 1, session, entry: 'e1' });
    spoken.skipLast();
    // Discard while still generating.
    const generating = spoken.answerStarted();
    spoken.skipLast();
    spoken.answerFinished(generating, { text: 'Discarded during.', at: 2, session, entry: 'e2' });
    // Quick re-press (4 words need 1.6s; pressed after 1s).
    spoken.answerFinished(spoken.answerStarted(), { text: 'Pressed again too soon.', at: 3, session, entry: 'e3' });
    clock += 1000;
    spoken.skipIfRepressedTooSoon();
    assert.deepEqual(skipped, ['e1', 'e2', 'e3']);

    // Said answers (re-pressed late enough, then taken into the transcript) are never handed over.
    spoken.answerFinished(spoken.answerStarted(), { text: 'Said.', at: 4, session, entry: 'e4' });
    clock += 10_000;
    assert.equal(spoken.skipIfRepressedTooSoon(), null);
    spoken.take(session);
    // Neither is a failed answer, nor a skip with nothing pending.
    const failed = spoken.answerStarted();
    spoken.answerFailed(failed);
    spoken.skipLast();
    assert.deepEqual(skipped, ['e1', 'e2', 'e3']);
});

test('ordering: call speech before the answer finished comes first, speech from then on comes after', () => {
    const me = [{ voiceKey: ME_VOICE_KEY, start: 2, text: 'ME' }];
    const call = [
        { voiceKey: 'c1-call-0', start: 0.5, text: 'before' },
        { voiceKey: 'c1-call-0', start: 1.9, text: 'during generation' },
        { voiceKey: 'c1-call-0', start: 2, text: 'same instant' },
        { voiceKey: 'c1-call-0', start: 3, text: 'after' },
    ];
    assert.deepEqual(
        withSpokenAnswers(call, me).map(s => s.text),
        ['before', 'during generation', 'ME', 'same instant', 'after']
    );
});

test('an answer from an earlier connection goes before everything heard on the new one', () => {
    const spoken = new SpokenAnswers();
    spoken.answerFinished(spoken.answerStarted(), { text: 'Old.', at: 50, session: 'old' });
    const lines = spoken.take('new');
    assert.deepEqual(
        withSpokenAnswers([{ voiceKey: 'c2-call-0', start: 0, text: 'new' }], lines).map(s => s.text),
        ['Old.', 'new']
    );
});

test('scripted transcript renders the ME line as [name | ME | role], between client lines', () => {
    const registry = new SpeakerRegistry();
    registry.setParticipants(PARTICIPANTS);
    registry.startSession({ scripted: true });
    const transcript = new LabeledTranscript(registry, { callOnly: true });
    transcript.addFinal(result(0.5, 'When can you start?'));
    assert.equal(registry.assign('c1-call-0', 'sarah'), true);
    transcript.addFinal(result(3, 'And the budget?'));
    const segments = withSpokenAnswers(transcript.segments(), [{ voiceKey: ME_VOICE_KEY, start: 2, text: 'We can start Monday.' }]);
    assert.equal(
        registry.formatTranscript(segments),
        '[Sarah | CLIENT | CTO]: When can you start?\n[Ali | ME | Tech lead]: We can start Monday.\n[Sarah | CLIENT | CTO]: And the budget?'
    );
});

test('scripted mode: only call voices, and "me" is never assigned or suggested', () => {
    const registry = new SpeakerRegistry();
    registry.setParticipants(PARTICIPANTS);
    registry.startSession({ scripted: true });
    const transcript = new LabeledTranscript(registry, { callOnly: true });
    transcript.addFinal(result(0.5, 'Hello there', 1));
    assert.deepEqual(
        registry.getVoices().map(v => v.key),
        ['c1-call-1']
    );
    assert.equal(registry.getState().scripted, true);
    assert.equal(registry.assign('c1-call-1', 'me'), false);
    assert.equal(registry.setSuggestions([{ voiceKey: 'c1-call-1', participantId: 'me' }]), 0);
    // Ticking "This is me" on an already-assigned participant drops that assignment.
    assert.equal(registry.assign('c1-call-1', 'sarah'), true);
    registry.setParticipants([PARTICIPANTS[0], { ...PARTICIPANTS[1], isMe: true }].map((p, i) => ({ ...p, isMe: i === 1 })));
    assert.equal(registry.getVoices()[0].participantId, null);
});

test('mic on: "me" can still be assigned to a voice, as before', () => {
    const registry = new SpeakerRegistry();
    registry.setParticipants(PARTICIPANTS);
    registry.startSession();
    registry.noteSegment({ voiceKey: 'c1-mic-0', text: 'hi', start: 0 });
    assert.equal(registry.getState().scripted, false);
    assert.equal(registry.assign('c1-mic-0', 'me'), true);
});

test('mic policy: Team follows only the My mic toggle; other profiles follow Audio Mode', () => {
    for (const audioMode of ['speaker_only', 'mic_only', 'both', undefined]) {
        assert.equal(shouldOpenMic({ profile: 'team', audioMode, teamMicOn: undefined }), false, `team default, ${audioMode}`);
        assert.equal(shouldOpenMic({ profile: 'team', audioMode, teamMicOn: false }), false, `team off, ${audioMode}`);
        assert.equal(shouldOpenMic({ profile: 'team', audioMode, teamMicOn: true }), true, `team on, ${audioMode}`);
    }
    assert.equal(shouldOpenMic({ profile: 'interview', audioMode: 'speaker_only', teamMicOn: true }), false);
    assert.equal(shouldOpenMic({ profile: 'interview', audioMode: 'both' }), true);
    assert.equal(shouldOpenMic({ profile: 'sales', audioMode: 'mic_only' }), true);
});
