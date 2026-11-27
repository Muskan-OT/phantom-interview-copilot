const test = require('node:test');
const assert = require('node:assert/strict');
const { LabeledTranscript, segmentsFromResult } = require('../src/utils/teamAudio');
const { SpeakerRegistry } = require('../src/utils/speakerRegistry');

// A Deepgram multichannel result: channel 0 = mic, 1 = call.
function result(channel, start, words, { isFinal = true } = {}) {
    return {
        type: 'Results',
        channel_index: [channel, 2],
        start,
        is_final: isFinal,
        channel: {
            alternatives: [
                {
                    transcript: words.map(w => w[0]).join(' '),
                    words: words.map(([word, speaker], i) => ({ word, punctuated_word: word, speaker, start: start + i * 0.3 })),
                },
            ],
        },
    };
}

test('segmentsFromResult splits by speaker on both channels', () => {
    const segs = segmentsFromResult(
        result(0, 1, [
            ['Hi', 0],
            ['all.', 0],
            ["I'm", 1],
            ['Ahmed.', 1],
        ])
    );
    assert.deepEqual(
        segs.map(s => [s.channel, s.speaker, s.text]),
        [
            ['mic', 0, 'Hi all.'],
            ['mic', 1, "I'm Ahmed."],
        ]
    );
});

test('two people on the mic become two voices; labels follow assignments, unassigned is UNKNOWN', () => {
    const registry = new SpeakerRegistry();
    registry.setParticipants([
        { id: 'me', name: 'Ali', side: 'team', role: 'AM', isMe: true },
        { id: 'ahmed', name: 'Ahmed', side: 'team', role: 'Tech Lead' },
    ]);
    const t = new LabeledTranscript(registry);
    t.addFinal(
        result(0, 1, [
            ['Hi', 0],
            ['all.', 0],
            ["I'm", 1],
            ['Ahmed.', 1],
        ]),
        0
    );
    t.addFinal(result(1, 3, [['Welcome.', 0]]), 0);

    assert.deepEqual(
        registry.getVoices().map(v => v.key),
        ['c1-mic-0', 'c1-mic-1', 'c1-call-0']
    );
    registry.assign('c1-mic-0', 'me');
    registry.assign('c1-mic-1', 'ahmed');
    assert.equal(t.text(), ['[Ali | ME | AM]: Hi all.', "[Ahmed | TEAM | Tech Lead]: I'm Ahmed.", '[UNKNOWN c1-call-0]: Welcome.'].join('\n'));
    assert.deepEqual(t.segments()[0], { voiceKey: 'c1-mic-0', start: 1, text: 'Hi all.' });
});

test('discard cutoff drops earlier words', () => {
    const registry = new SpeakerRegistry();
    const t = new LabeledTranscript(registry);
    t.addFinal(
        result(1, 1, [
            ['old', 0],
            ['words', 0],
            ['new', 0],
        ]),
        1.5
    );
    assert.equal(t.text(), '[UNKNOWN c1-call-0]: new');
});

test('interim words are included but do not register voices', () => {
    const registry = new SpeakerRegistry();
    const t = new LabeledTranscript(registry);
    t.setInterim(result(1, 1, [['maybe', 2]], { isFinal: false }), 0);
    assert.equal(t.text(), '[UNKNOWN c1-call-2]: maybe');
    assert.equal(registry.getVoices().length, 0);
});
