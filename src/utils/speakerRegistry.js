// Team Client Meeting speaker registry: which detected voice is which participant.
//
// Each voice Deepgram reports is keyed "c<epoch>-<channel>-<speaker>" (e.g. "c1-mic-0",
// "c2-call-3"). The epoch goes up on every Deepgram reconnection, because Deepgram's speaker
// numbers start over on a new connection and can't be trusted to mean the same person.
//
// Rules this module enforces:
// - A voice is only ever labelled with a participant the user assigned to it in the current epoch.
//   Everything else is UNKNOWN — never assumed to be a client, and mic-0 is not assumed to be "me".
// - On reconnect, old assignments are kept (so old transcript lines keep the label they had) but
//   frozen: they are never carried over to the new epoch's keys.
//
// Plain Node (no Electron) so it can be unit-tested on its own.

const { normalizeParticipants, sideLabel } = require('./teamParticipants');
const { ME_VOICE_KEY } = require('./spokenAnswers');

const RECENT_WORDS = 12;
// Speech in the first INTRO_SECONDS of an epoch is kept for "suggest assignments from introductions".
const INTRO_SECONDS = 60;
const MAX_INTRO_SEGMENTS = 300;
const KEY_PATTERN = /^c(\d+)-(mic|call)-(\d+)$/;

function parseVoiceKey(key) {
    const match = typeof key === 'string' ? KEY_PATTERN.exec(key) : null;
    if (!match) return null;
    return { epoch: Number(match[1]), channel: match[2], speaker: Number(match[3]) };
}

class SpeakerRegistry {
    constructor({ now = () => Date.now() } = {}) {
        this.now = now;
        this.participants = [];
        this.byId = new Map();
        this.listeners = new Set();
        this.startSession();
    }

    // A fresh Team session: epoch 1, no voices or assignments. Participants are kept.
    // `scripted` (My mic: Off): only call voices exist, and the "This is me" participant is never
    // assigned to a voice — the user's lines come from their answers (ME_VOICE_KEY).
    startSession({ scripted = false } = {}) {
        this.scripted = !!scripted;
        this.epoch = 1;
        this.voices = new Map(); // key -> voice
        this.assignments = new Map(); // key -> participantId (all epochs; old ones are frozen)
        this.frozenLabels = new Map(); // old-epoch key -> label as it was rendered at reconnect
        this.previousEpochNames = []; // [{ participantId, name, side }] assigned before the last reconnect
        this.resetNotice = false;
        this.suggestions = new Map(); // key -> participantId (never applied automatically)
        this.introLog = [];
        this._emit();
    }

    onChange(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    _emit() {
        for (const listener of this.listeners) {
            try {
                listener();
            } catch (error) {
                console.error('Speaker registry listener error:', error);
            }
        }
    }

    // ============ Participants ============

    setParticipants(rows) {
        this.participants = normalizeParticipants(rows);
        this.byId = new Map(this.participants.map(p => [p.id, p]));
        // Drop current-epoch assignments and suggestions that point at a removed participant (or, in
        // scripted mode, at "me").
        for (const [key, pid] of this.assignments) {
            if (!this._isCurrent(key)) continue;
            if (!this.byId.has(pid) || (this.scripted && this.byId.get(pid).isMe)) this.assignments.delete(key);
        }
        for (const [key, pid] of this.suggestions) {
            if (!this.byId.has(pid)) this.suggestions.delete(key);
        }
        this._emit();
        return this.participants;
    }

    participantsBlock() {
        const named = this.participants.filter(p => p.name);
        if (!named.length) return 'PARTICIPANTS: (none entered — every speaker is UNKNOWN)';
        const lines = named.map(p => `- ${[p.name, sideLabel(p), p.role].filter(Boolean).join(' | ')}`);
        return `PARTICIPANTS (entered and confirmed by the user):\n${lines.join('\n')}`;
    }

    // ============ Voices ============

    voiceKey(channel, speaker) {
        const ch = channel === 'mic' ? 'mic' : 'call';
        const sp = Number.isInteger(speaker) && speaker >= 0 ? speaker : 0;
        return `c${this.epoch}-${ch}-${sp}`;
    }

    _isCurrent(key) {
        const parsed = parseVoiceKey(key);
        return !!parsed && parsed.epoch === this.epoch;
    }

    _hasCurrentAssignment() {
        for (const key of this.assignments.keys()) if (this._isCurrent(key)) return true;
        return false;
    }

    // Records a finalized transcript segment { voiceKey, text, start } (start = audio seconds on
    // the current connection). Segments from an older epoch are ignored.
    noteSegment({ voiceKey, text, start }) {
        const parsed = parseVoiceKey(voiceKey);
        const words = String(text || '')
            .split(/\s+/)
            .filter(Boolean);
        if (!parsed || parsed.epoch !== this.epoch || !words.length) return;
        const at = this.now();
        let voice = this.voices.get(voiceKey);
        if (!voice) {
            voice = {
                key: voiceKey,
                channel: parsed.channel,
                speaker: parsed.speaker,
                recentWords: [],
                firstHeard: at,
                lastHeard: at,
                // A voice that shows up after the user already assigned someone this epoch may be
                // Deepgram renumbering a known speaker — the panel highlights it.
                newAfterAssignment: this._hasCurrentAssignment(),
            };
            this.voices.set(voiceKey, voice);
        }
        voice.recentWords = [...voice.recentWords, ...words].slice(-RECENT_WORDS);
        voice.lastHeard = at;
        if (typeof start === 'number' && start < INTRO_SECONDS && this.introLog.length < MAX_INTRO_SEGMENTS) {
            this.introLog.push({ voiceKey, text: words.join(' ') });
        }
        this._emit();
    }

    getVoices() {
        return [...this.voices.values()]
            .filter(v => this._isCurrent(v.key))
            .sort((a, b) => a.firstHeard - b.firstHeard)
            .map(v => ({
                key: v.key,
                channel: v.channel,
                speaker: v.speaker,
                recentText: v.recentWords.join(' '),
                firstHeard: v.firstHeard,
                lastHeard: v.lastHeard,
                participantId: this.byId.has(this.assignments.get(v.key)) ? this.assignments.get(v.key) : null,
                newAfterAssignment: v.newAfterAssignment,
                suggestedParticipantId: this.suggestions.get(v.key) || null,
            }));
    }

    // ============ Assignment ============

    // Only voices detected in the current epoch can be assigned; returns false otherwise.
    assign(voiceKey, participantId) {
        if (!this._isCurrent(voiceKey) || !this.voices.has(voiceKey) || !this.byId.has(participantId)) return false;
        if (this.scripted && this.byId.get(participantId).isMe) return false;
        this.assignments.set(voiceKey, participantId);
        this.suggestions.delete(voiceKey);
        this._emit();
        return true;
    }

    unassign(voiceKey) {
        if (!this._isCurrent(voiceKey) || !this.assignments.has(voiceKey)) return false;
        this.assignments.delete(voiceKey);
        this._emit();
        return true;
    }

    // Swaps the assignments of two current-epoch voices (for when Deepgram switches their numbers).
    // Either side may be unassigned, in which case the other one's participant just moves over.
    swap(keyA, keyB) {
        if (keyA === keyB || !this._isCurrent(keyA) || !this._isCurrent(keyB)) return false;
        if (!this.voices.has(keyA) || !this.voices.has(keyB)) return false;
        const a = this.assignments.get(keyA);
        const b = this.assignments.get(keyB);
        if (!a && !b) return false;
        if (b) this.assignments.set(keyA, b);
        else this.assignments.delete(keyA);
        if (a) this.assignments.set(keyB, a);
        else this.assignments.delete(keyB);
        this.suggestions.delete(keyA);
        this.suggestions.delete(keyB);
        this._emit();
        return true;
    }

    // Deepgram reconnected: freeze the labels of everything in the old epoch, remember who was
    // assigned (for the "reassign" banner), and start a new epoch where every voice is UNKNOWN.
    onReconnect() {
        const names = [];
        const seen = new Set();
        for (const [key, pid] of this.assignments) {
            if (!this._isCurrent(key)) continue;
            this.frozenLabels.set(key, this.labelFor(key));
            const p = this.byId.get(pid);
            if (p && !seen.has(pid)) {
                seen.add(pid);
                names.push({ participantId: pid, name: p.name, side: sideLabel(p) });
            }
        }
        // Two reconnects in a row with nothing reassigned in between keep the earlier list.
        if (names.length) this.previousEpochNames = names;
        this.epoch += 1;
        this.resetNotice = true;
        this.suggestions = new Map();
        this.introLog = [];
        this._emit();
    }

    dismissReset() {
        this.resetNotice = false;
        this._emit();
    }

    // ============ Suggestions (never applied automatically) ============

    setSuggestions(pairs) {
        this.suggestions = new Map();
        for (const pair of Array.isArray(pairs) ? pairs : []) {
            if (!pair || !this._isCurrent(pair.voiceKey) || !this.voices.has(pair.voiceKey)) continue;
            if (this.assignments.has(pair.voiceKey) || !this.byId.has(pair.participantId)) continue;
            if (this.scripted && this.byId.get(pair.participantId).isMe) continue;
            this.suggestions.set(pair.voiceKey, pair.participantId);
        }
        this._emit();
        return this.suggestions.size;
    }

    introTranscript() {
        return mergeLines(this.introLog.map(seg => ({ label: seg.voiceKey, text: seg.text })))
            .map(line => `[${line.label}]: ${line.text}`)
            .join('\n');
    }

    // ============ Labels ============

    // The text inside the brackets: "Sarah | CLIENT | CTO", "Ali | ME", or "UNKNOWN c2-call-3".
    labelFor(voiceKey) {
        if (voiceKey === ME_VOICE_KEY) {
            const me = this.participants.find(p => p.isMe);
            return [(me && me.name) || 'Me', 'ME', me && me.role].filter(Boolean).join(' | ');
        }
        const parsed = parseVoiceKey(voiceKey);
        if (parsed && parsed.epoch < this.epoch) return this.frozenLabels.get(voiceKey) || `UNKNOWN ${voiceKey}`;
        const p = this.byId.get(this.assignments.get(voiceKey));
        if (!parsed || !p) return `UNKNOWN ${voiceKey}`;
        return [p.name || '(unnamed)', sideLabel(p), p.role].filter(Boolean).join(' | ');
    }

    labelLine(voiceKey, text) {
        return `[${this.labelFor(voiceKey)}]: ${String(text || '').trim()}`;
    }

    // Renders time-ordered segments [{ voiceKey, text }] as labelled lines, merging consecutive
    // lines that end up with the same label (the same voice, or two voices assigned to one person).
    formatTranscript(segments) {
        const labelled = (Array.isArray(segments) ? segments : []).map(seg => ({ label: this.labelFor(seg.voiceKey), text: seg.text }));
        return mergeLines(labelled)
            .map(line => `[${line.label}]: ${line.text}`)
            .join('\n');
    }

    getState() {
        const assignedNow = new Set();
        for (const [key, pid] of this.assignments) if (this._isCurrent(key)) assignedNow.add(pid);
        return {
            epoch: this.epoch,
            scripted: this.scripted,
            participants: this.participants,
            voices: this.getVoices(),
            resetNotice: this.resetNotice,
            previousEpochNames: this.previousEpochNames.map(n => ({ ...n, reassigned: assignedNow.has(n.participantId) })),
        };
    }
}

function mergeLines(items) {
    const lines = [];
    for (const item of items) {
        const text = String(item.text || '').trim();
        if (!text) continue;
        const last = lines[lines.length - 1];
        if (last && last.label === item.label) last.text += ` ${text}`;
        else lines.push({ label: item.label, text });
    }
    return lines;
}

module.exports = { SpeakerRegistry, parseVoiceKey, RECENT_WORDS, INTRO_SECONDS };
