// Team Client Meeting, scripted mode (My mic: Off): the user's own voice isn't captured, so the
// answers they read out stand in for it. An answer that wasn't skipped with Discard becomes a ME
// line in the transcript on the next Answer Now, placed at the audio time the answer finished
// generating: after the call speech heard before that, before any call speech heard after it.
// Answer Now pressed again sooner than the previous answer could have been read out (its word
// count / READ_WORDS_PER_SECOND) also means it wasn't spoken.
// A skipped answer's chat-history entry (passed to answerFinished) is handed to `onSkip`, so the
// caller can drop it from the history sent to the model.
// Plain Node, unit-tested.

// Reading speed used for the re-press check: an answer of N words takes at least N / 2.5 seconds to say.
const READ_WORDS_PER_SECOND = 2.5;

// Voice key of the user's own (scripted) lines; the speaker registry labels it from the "This is me" participant.
const ME_VOICE_KEY = 'me';

class SpokenAnswers {
    constructor({ now = () => Date.now(), onSkip = () => {} } = {}) {
        this.now = now;
        this.onSkip = onSkip;
        this.reset();
    }

    reset() {
        this.pending = []; // finished answers not yet in the transcript: { text, words, at, finishedAt, session, entry }
        this.generating = null; // token of the answer being generated, if any
    }

    // An answer wasn't said: hand its chat-history entry (if any) to onSkip.
    dropped(entry) {
        if (entry !== undefined) this.onSkip(entry);
    }

    // An answer started generating. Returns a token for answerFinished / answerFailed.
    answerStarted() {
        this.generating = { skipped: false };
        return this.generating;
    }

    // The answer finished. `at` is the audio time (seconds on `session`'s clock) when it finished.
    // `entry` is the answer's chat-history entry, handed to onSkip if the answer turns out unsaid.
    // Returns true if it will be inserted as a ME line.
    answerFinished(token, { text, at, session, entry }) {
        if (this.generating === token) this.generating = null;
        const clean = String(text || '')
            .replace(/\s+/g, ' ')
            .trim();
        if (token && token.skipped) {
            this.dropped(entry); // Discarded while still generating
            return false;
        }
        if (!token || !clean) return false;
        this.pending.push({
            text: clean,
            words: clean.split(' ').length,
            at: typeof at === 'number' ? at : 0,
            finishedAt: this.now(),
            session,
            entry,
        });
        return true;
    }

    // Answer Now was pressed. If that came sooner after the latest answer finished than it takes to
    // read it out, the user didn't say it: drop it. Returns the seconds since it finished when it
    // was dropped, else null.
    skipIfRepressedTooSoon() {
        const last = this.pending[this.pending.length - 1];
        if (!last) return null;
        const elapsed = (this.now() - last.finishedAt) / 1000;
        if (elapsed >= last.words / READ_WORDS_PER_SECOND) return null;
        this.pending.pop();
        this.dropped(last.entry);
        return elapsed;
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
        const last = this.pending.pop();
        if (last === undefined) return false;
        this.dropped(last.entry);
        return true;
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

module.exports = { ME_VOICE_KEY, READ_WORDS_PER_SECOND, SpokenAnswers, withSpokenAnswers };
