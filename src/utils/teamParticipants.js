// Team Client Meeting participants: structured rows of { id, name, side, role, isMe }.
//
// Plain Node (no Electron) so it can be unit-tested and used from the main process. Rows come from
// the renderer, so everything here treats its input as untrusted and returns clean copies.

const crypto = require('crypto');

const SIDES = ['team', 'client'];
const MAX_PARTICIPANTS = 30;
const MAX_NAME = 80;
const MAX_ROLE = 120;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function newParticipantId() {
    return `p-${crypto.randomUUID().slice(0, 8)}`;
}

function cleanText(value, max) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

// Returns a validated copy of `rows`: unknown fields dropped, text trimmed, side forced to
// team/client, ids kept when valid (generated otherwise, and de-duplicated), at most one isMe.
// Rows without a name are kept so the editor can show half-filled rows.
function normalizeParticipants(rows) {
    if (!Array.isArray(rows)) return [];
    const seenIds = new Set();
    let meTaken = false;
    const out = [];
    for (const row of rows.slice(0, MAX_PARTICIPANTS)) {
        if (!row || typeof row !== 'object') continue;
        let id = typeof row.id === 'string' && ID_PATTERN.test(row.id) ? row.id : newParticipantId();
        while (seenIds.has(id)) id = newParticipantId();
        seenIds.add(id);
        const isMe = row.isMe === true && !meTaken;
        if (isMe) meTaken = true;
        out.push({
            id,
            name: cleanText(row.name, MAX_NAME),
            side: SIDES.includes(row.side) ? row.side : 'client',
            role: cleanText(row.role, MAX_ROLE),
            isMe,
        });
    }
    return out;
}

// Side of a participant as it appears in transcript labels.
function sideLabel(participant) {
    if (!participant) return 'UNKNOWN';
    if (participant.isMe) return 'ME';
    return participant.side === 'team' ? 'TEAM' : 'CLIENT';
}

function detectSide(text) {
    const t = (text || '').toLowerCase().trim();
    if (!t) return null;
    if (/^(me|myself|i|me \(.*\))$/.test(t) || /\bthis is me\b/.test(t)) return 'me';
    if (/\b(client|customer|prospect|their side|them)\b/.test(t)) return 'client';
    if (/\b(my|our)\s+team\b|\bteam(mate)?\b|\bpartner\b|\bcolleague\b|\bus\b|\bours?\b|\binternal\b/.test(t)) return 'team';
    return null;
}

// Migrates the old free-text Participants field ("name — side — role", one per line) to rows.
// Lines whose side can't be recognised are returned in `unparsed` for the user to fix by hand.
// If no line is marked as "me", a "me" row is added from `yourName` / `yourRole` when given.
function parseLegacyParticipants(text, { yourName = '', yourRole = '' } = {}) {
    const lines = String(text || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
    const rows = [];
    const unparsed = [];
    for (const line of lines) {
        const parts = line
            .split(/\s+[—–-]\s+|\s*[—–|]\s*/)
            .map(part => part.trim())
            .filter(Boolean);
        const [name, sideText = '', ...roleParts] = parts;
        const side = detectSide(sideText);
        if (!name || !side) {
            unparsed.push(line);
            continue;
        }
        rows.push({ name, side: side === 'me' ? 'team' : side, role: roleParts.join(' — '), isMe: side === 'me' });
    }
    if (!rows.some(r => r.isMe) && cleanText(yourName, MAX_NAME)) {
        rows.unshift({ name: yourName, side: 'team', role: yourRole, isMe: true });
    }
    return { participants: normalizeParticipants(rows), unparsed };
}

// Extra Deepgram key terms for a Team session: every participant name plus my company and the
// client's company, so names like "Areesha" aren't heard as common words. Trimmed, de-duplicated
// (case-insensitive) and capped so the request stays well inside Deepgram's key term limits.
const MAX_TEAM_KEYTERMS = 40;
const MAX_KEYTERM_LENGTH = 60;
function teamKeyterms(participants, { myCompany = '', clientCompany = '' } = {}) {
    const terms = [];
    const seen = new Set();
    const names = (Array.isArray(participants) ? participants : []).map(p => p && p.name);
    for (const raw of [...names, myCompany, clientCompany]) {
        const term = String(raw || '')
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, MAX_KEYTERM_LENGTH);
        const key = term.toLowerCase();
        if (!term || seen.has(key)) continue;
        seen.add(key);
        terms.push(term);
        if (terms.length >= MAX_TEAM_KEYTERMS) break;
    }
    return terms;
}

module.exports = {
    teamKeyterms,
    SIDES,
    MAX_PARTICIPANTS,
    normalizeParticipants,
    parseLegacyParticipants,
    sideLabel,
    newParticipantId,
};
