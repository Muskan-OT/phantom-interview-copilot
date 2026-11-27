const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeParticipants, parseLegacyParticipants, sideLabel } = require('../src/utils/teamParticipants');

test('normalizeParticipants cleans rows and allows only one "me"', () => {
    const rows = normalizeParticipants([
        { id: 'a', name: '  Ali  ', side: 'team', role: ' AM ', isMe: true, extra: 'x' },
        { id: 'b', name: 'Bob', side: 'boss', isMe: true },
        { id: 'a', name: 'Dup id', side: 'client' },
        { id: '<script>', name: 'Bad id', side: 'client' },
        null,
        'nope',
    ]);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], { id: 'a', name: 'Ali', side: 'team', role: 'AM', isMe: true });
    assert.equal(rows[1].side, 'client', 'unknown side falls back to client in the row (voices still need assigning)');
    assert.equal(rows[1].isMe, false, 'second "me" is dropped');
    assert.notEqual(rows[2].id, 'a', 'duplicate id replaced');
    assert.match(rows[3].id, /^p-/, 'invalid id replaced');
    assert.deepEqual(normalizeParticipants('not an array'), []);
});

test('sideLabel', () => {
    assert.equal(sideLabel({ side: 'team', isMe: true }), 'ME');
    assert.equal(sideLabel({ side: 'team' }), 'TEAM');
    assert.equal(sideLabel({ side: 'client' }), 'CLIENT');
    assert.equal(sideLabel(null), 'UNKNOWN');
});

test('legacy free text migrates to rows; unreadable lines are kept for the user', () => {
    const text = [
        'Ali — my team — business: pricing, contract, scope',
        'Frank — client — owner, decision maker',
        'Mike - client - operations',
        'Zoe | customer | buyer',
        'Somebody without a side',
        'Kim — the vendor — ?',
    ].join('\n');
    const { participants, unparsed } = parseLegacyParticipants(text, { yourName: 'Adeel', yourRole: 'Tech lead' });
    assert.deepEqual(
        participants.map(p => [p.name, p.side, p.role, p.isMe]),
        [
            ['Adeel', 'team', 'Tech lead', true],
            ['Ali', 'team', 'business: pricing, contract, scope', false],
            ['Frank', 'client', 'owner, decision maker', false],
            ['Mike', 'client', 'operations', false],
            ['Zoe', 'client', 'buyer', false],
        ]
    );
    assert.deepEqual(unparsed, ['Somebody without a side', 'Kim — the vendor — ?']);
});

test('legacy text that already names "me" does not get a second me row', () => {
    const { participants } = parseLegacyParticipants('Adeel — me — tech lead', { yourName: 'Adeel' });
    assert.equal(participants.length, 1);
    assert.equal(participants[0].isMe, true);
});
