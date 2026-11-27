// Team Client Meeting, scripted mode (My mic: Off): the user's own voice isn't captured, so the
// answers they read out stand in for it. An answer that wasn't skipped with Discard becomes a ME
// line in the transcript on the next Answer Now, placed at the audio time the answer finished
// generating: after the call speech heard before that, before any call speech heard after it.
// Plain Node, unit-tested.

// Voice key of the user's own (scripted) lines; the speaker registry labels it from the "This is me" participant.
const ME_VOICE_KEY = 'me';

class SpokenAnswers {
    constructor() {
        this.reset();
    }

    reset() {
        this.pending = []; // finished answers not yet in the transcript: { text, at, session }
        this.generating = null; // token of the answer being generated, if any
    }

    // An answer started generating. Returns a token for answerFinished / answerFailed.
    answerStarted() {
        this.generating = { skipped: false };
        return this.generating;
    }

    // The answer finished. `at` is the audio time (seconds on `session`'s clock) when it finished.
    // Returns true if it will be inserted as a ME line.
    answerFinished(token, { text, at, session }) {
        if (this.generating === token) this.generating = null;
        const clean = String(text || '')
            .replace(/\s+/g, ' ')
            .trim();
        if (!token || token.skipped || !clean) return false;
        this.pending.push({ text: clean, at: typeof at === 'number' ? at : 0, session });
        return true;
    }

    answerFailed(token) {
        if (this.generating === token) this.generating = null;
    }

    // Discard: the latest answer (still generating, or finished and not yet in the transcript) was
    // not said. Returns true if an answer was marked skipped.
    skipLast() {
        if (this.generating) {
            if (this.generating.skipped) return false;
            this.generating.skipped = true;
            return true;
        }
        return this.pending.pop() !== undefined;
    }

    hasPending() {
        return this.pending.length > 0;
    }

    // The pending answers as transcript segments on `session`'s audio clock, and forgets them.
    // Answers from an earlier connection (another clock) go before everything heard on this one.
    take(session) {
        const lines = this.pending.map(a => ({ voiceKey: ME_VOICE_KEY, start: a.session === session ? a.at : -1, text: a.text }));
        this.pending = [];
        return lines;
    }
}

// Merges ME lines into time-ordered call segments. A ME line goes before any call speech that
// started at or after the moment its answer finished generating.
function withSpokenAnswers(segments, meLines) {
    const tagged = [...(meLines || []).map((seg, i) => ({ seg, order: 0, i })), ...(segments || []).map((seg, i) => ({ seg, order: 1, i }))];
    tagged.sort((a, b) => a.seg.start - b.seg.start || a.order - b.order || a.i - b.i);
    return tagged.map(t => t.seg);
}

module.exports = { ME_VOICE_KEY, SpokenAnswers, withSpokenAnswers };
