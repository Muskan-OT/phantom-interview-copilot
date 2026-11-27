const test = require('node:test');
const assert = require('node:assert/strict');
const { SpeakerRegistry, parseVoiceKey } = require('../src/utils/speakerRegistry');

const PEOPLE = [
    { id: 'me', name: 'Ali', side: 'team', role: 'Account Manager', isMe: true },
    { id: 'ahmed', name: 'Ahmed', side: 'team', role: 'Tech Lead' },
    { id: 'sarah', name: 'Sarah', side: 'client', role: 'CTO' },
    { id: 'frank', name: 'Frank', side: 'client', role: '' },
];

function makeRegistry() {
    let t = 1000;
    const registry = new SpeakerRegistry({ now: () => (t += 10) });
    registry.setParticipants(PEOPLE);
    return registry;
}

function hear(registry, channel, speaker, text, start = 1) {
    const voiceKey = registry.voiceKey(channel, speaker);
    registry.noteSegment({ voiceKey, text, start });
    return voiceKey;
}

test('voice keys carry epoch, channel and speaker', () => {
    const r = makeRegistry();
    assert.equal(r.voiceKey('mic', 0), 'c1-mic-0');
    assert.equal(r.voiceKey('call', 2), 'c1-call-2');
    assert.deepEqual(parseVoiceKey('c3-call-2'), { epoch: 3, channel: 'call', speaker: 2 });
    assert.equal(parseVoiceKey('c1-other-0'), null);
    assert.equal(parseVoiceKey('<b>x</b>'), null);
});

test('unassigned voices are UNKNOWN — never client, and mic-0 is not automatically me', () => {
    const r = makeRegistry();
    const mic0 = hear(r, 'mic', 0, 'hello there');
    const call1 = hear(r, 'call', 1, 'hi everyone');
    assert.equal(r.labelLine(mic0, 'hello there'), '[UNKNOWN c1-mic-0]: hello there');
    assert.equal(r.labelLine(call1, 'hi'), '[UNKNOWN c1-call-1]: hi');
    assert.ok(!r.labelFor(call1).includes('CLIENT'));
    assert.ok(!r.labelFor(mic0).includes('ME'));
});

test('assignment labels lines as [Name | SIDE | Role]', () => {
    const r = makeRegistry();
    const mic0 = hear(r, 'mic', 0, 'a');
    const mic1 = hear(r, 'mic', 1, 'b');
    const call2 = hear(r, 'call', 2, 'c');
    const call3 = hear(r, 'call', 3, 'd');
    assert.ok(r.assign(mic0, 'me'));
    assert.ok(r.assign(mic1, 'ahmed'));
    assert.ok(r.assign(call2, 'sarah'));
    assert.ok(r.assign(call3, 'frank'));
    assert.equal(r.labelLine(mic0, 'x'), '[Ali | ME | Account Manager]: x');
    assert.equal(r.labelLine(mic1, 'x'), '[Ahmed | TEAM | Tech Lead]: x');
    assert.equal(r.labelLine(call2, 'x'), '[Sarah | CLIENT | CTO]: x');
    assert.equal(r.labelLine(call3, 'x'), '[Frank | CLIENT]: x', 'empty role is left out');
});

test('assign rejects unknown voices and participants; unassign returns to UNKNOWN', () => {
    const r = makeRegistry();
    const call1 = hear(r, 'call', 1, 'hi');
    assert.equal(r.assign('c1-call-9', 'sarah'), false, 'voice never heard');
    assert.equal(r.assign(call1, 'nobody'), false, 'participant does not exist');
    assert.ok(r.assign(call1, 'sarah'));
    assert.ok(r.unassign(call1));
    assert.equal(r.labelFor(call1), 'UNKNOWN c1-call-1');
});

test('removing a participant turns their voices back to UNKNOWN', () => {
    const r = makeRegistry();
    const call1 = hear(r, 'call', 1, 'hi');
    r.assign(call1, 'sarah');
    r.setParticipants(PEOPLE.filter(p => p.id !== 'sarah'));
    assert.equal(r.labelFor(call1), 'UNKNOWN c1-call-1');
});

test('reconnect bumps the epoch, new voices are UNKNOWN, old lines keep their label', () => {
    const r = makeRegistry();
    const oldKey = hear(r, 'call', 1, 'we need it by June');
    r.assign(oldKey, 'sarah');
    r.onReconnect();

    assert.equal(r.epoch, 2);
    const newKey = hear(r, 'call', 1, 'are you still there');
    assert.equal(newKey, 'c2-call-1');
    assert.equal(r.labelFor(newKey), 'UNKNOWN c2-call-1', 'old assignment is not carried over');
    assert.equal(r.labelFor(oldKey), 'Sarah | CLIENT | CTO', 'old line keeps its label');

    // Old-epoch keys are frozen: they can't be reassigned, and participant edits don't change them.
    assert.equal(r.assign(oldKey, 'frank'), false);
    assert.equal(r.unassign(oldKey), false);
    r.setParticipants(PEOPLE.map(p => (p.id === 'sarah' ? { ...p, name: 'Sara' } : p)));
    assert.equal(r.labelFor(oldKey), 'Sarah | CLIENT | CTO');

    const state = r.getState();
    assert.equal(state.resetNotice, true);
    assert.deepEqual(
        state.voices.map(v => v.key),
        ['c2-call-1'],
        'panel only lists current-epoch voices'
    );
    assert.deepEqual(state.previousEpochNames, [{ participantId: 'sarah', name: 'Sarah', side: 'CLIENT', reassigned: false }]);

    r.assign(newKey, 'sarah');
    assert.equal(r.getState().previousEpochNames[0].reassigned, true);
    r.dismissReset();
    assert.equal(r.getState().resetNotice, false);
});

test('a second reconnect with nothing reassigned keeps the earlier names', () => {
    const r = makeRegistry();
    r.assign(hear(r, 'call', 0, 'hi'), 'sarah');
    r.onReconnect();
    r.onReconnect();
    assert.equal(r.epoch, 3);
    assert.deepEqual(
        r.getState().previousEpochNames.map(n => n.name),
        ['Sarah']
    );
});

test('segments from an old epoch are ignored by noteSegment', () => {
    const r = makeRegistry();
    r.onReconnect();
    r.noteSegment({ voiceKey: 'c1-call-0', text: 'late result', start: 1 });
    assert.equal(r.getVoices().length, 0);
});

test('formatTranscript merges consecutive lines from the same voice', () => {
    const r = makeRegistry();
    const sarah = hear(r, 'call', 2, 'x');
    const unknown = hear(r, 'call', 3, 'y');
    r.assign(sarah, 'sarah');
    const out = r.formatTranscript([
        { voiceKey: sarah, text: 'What is the timeline?' },
        { voiceKey: sarah, text: 'And the budget?' },
        { voiceKey: unknown, text: 'Also the contract.' },
        { voiceKey: sarah, text: 'Thanks.' },
    ]);
    assert.equal(
        out,
        [
            '[Sarah | CLIENT | CTO]: What is the timeline? And the budget?',
            '[UNKNOWN c1-call-3]: Also the contract.',
            '[Sarah | CLIENT | CTO]: Thanks.',
        ].join('\n')
    );
});

test('labels are rendered at format time, so assigning later relabels earlier lines', () => {
    const r = makeRegistry();
    const key = hear(r, 'call', 1, 'hi');
    const segments = [{ voiceKey: key, text: 'Can you send the estimate?' }];
    assert.equal(r.formatTranscript(segments), '[UNKNOWN c1-call-1]: Can you send the estimate?');
    r.assign(key, 'sarah');
    assert.equal(r.formatTranscript(segments), '[Sarah | CLIENT | CTO]: Can you send the estimate?');
});

test('two voices assigned to one person merge into one line', () => {
    const r = makeRegistry();
    const a = hear(r, 'call', 1, 'x');
    const b = hear(r, 'call', 4, 'y');
    r.assign(a, 'sarah');
    r.assign(b, 'sarah');
    assert.equal(
        r.formatTranscript([
            { voiceKey: a, text: 'One.' },
            { voiceKey: b, text: 'Two.' },
        ]),
        '[Sarah | CLIENT | CTO]: One. Two.'
    );
});

test('voices keep only the last 12 words', () => {
    const r = makeRegistry();
    const key = hear(r, 'call', 0, 'one two three four five six seven eight');
    hear(r, 'call', 0, 'nine ten eleven twelve thirteen fourteen');
    const voice = r.getVoices().find(v => v.key === key);
    assert.equal(voice.recentText, 'three four five six seven eight nine ten eleven twelve thirteen fourteen');
});

test('voices that first appear after an assignment are flagged as new', () => {
    const r = makeRegistry();
    const first = hear(r, 'call', 0, 'hi');
    const beforeAssign = hear(r, 'call', 1, 'hello');
    r.assign(first, 'sarah');
    const after = hear(r, 'call', 2, 'hey');
    const byKey = Object.fromEntries(r.getVoices().map(v => [v.key, v]));
    assert.equal(byKey[first].newAfterAssignment, false);
    assert.equal(byKey[beforeAssign].newAfterAssignment, false);
    assert.equal(byKey[after].newAfterAssignment, true);

    // After a reconnect nothing is assigned yet, so new voices are not flagged until someone is.
    r.onReconnect();
    const fresh = hear(r, 'call', 0, 'back again');
    assert.equal(r.getVoices().find(v => v.key === fresh).newAfterAssignment, false);
});

test('swap exchanges two assignments, or moves one onto an unassigned voice', () => {
    const r = makeRegistry();
    const a = hear(r, 'call', 1, 'x');
    const b = hear(r, 'call', 2, 'y');
    const c = hear(r, 'call', 3, 'z');
    r.assign(a, 'sarah');
    r.assign(b, 'frank');
    assert.ok(r.swap(a, b));
    assert.equal(r.labelFor(a), 'Frank | CLIENT');
    assert.equal(r.labelFor(b), 'Sarah | CLIENT | CTO');

    assert.ok(r.swap(b, c));
    assert.equal(r.labelFor(b), 'UNKNOWN c1-call-2');
    assert.equal(r.labelFor(c), 'Sarah | CLIENT | CTO');

    assert.equal(r.swap(a, a), false, 'same voice');
    const d = hear(r, 'call', 4, 'w');
    assert.equal(r.swap(b, d), false, 'both unassigned');
    r.onReconnect();
    assert.equal(r.swap(a, c), false, 'old epoch');
});

test('suggestions are validated and never applied', () => {
    const r = makeRegistry();
    const a = hear(r, 'call', 1, 'I am Sarah', 5);
    const b = hear(r, 'call', 2, 'Frank here', 8);
    r.assign(b, 'frank');
    const count = r.setSuggestions([
        { voiceKey: a, participantId: 'sarah' },
        { voiceKey: b, participantId: 'ahmed' }, // already assigned
        { voiceKey: 'c1-call-9', participantId: 'sarah' }, // never heard
        { voiceKey: a, participantId: 'ghost' }, // unknown participant (later entry overwrites nothing valid)
    ]);
    assert.equal(count, 1);
    assert.equal(r.labelFor(a), 'UNKNOWN c1-call-1', 'suggestion is not an assignment');
    assert.equal(r.getVoices().find(v => v.key === a).suggestedParticipantId, 'sarah');
    r.assign(a, 'sarah');
    assert.equal(r.getVoices().find(v => v.key === a).suggestedParticipantId, null);
});

test('intro transcript only keeps the first 60 seconds of the epoch', () => {
    const r = makeRegistry();
    hear(r, 'call', 1, 'Hi, I am Sarah', 3);
    hear(r, 'call', 1, 'the CTO', 4);
    hear(r, 'mic', 0, 'Later talk', 75);
    assert.equal(r.introTranscript(), '[c1-call-1]: Hi, I am Sarah the CTO');
});

test('participants block lists name, side and role', () => {
    const r = makeRegistry();
    assert.equal(
        r.participantsBlock(),
        [
            'PARTICIPANTS (entered and confirmed by the user):',
            '- Ali | ME | Account Manager',
            '- Ahmed | TEAM | Tech Lead',
            '- Sarah | CLIENT | CTO',
            '- Frank | CLIENT',
        ].join('\n')
    );
    r.setParticipants([]);
    assert.match(r.participantsBlock(), /none entered/);
});
