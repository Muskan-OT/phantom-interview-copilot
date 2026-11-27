// Team Client Meeting support: two-channel audio + speaker-labeled transcripts.
//
// In the "team" profile the user's microphone and the call (system) audio are sent to Deepgram
// as one 2-channel stream (multichannel + diarize), so we always know which side a voice came
// from: channel 0 = the user's mic, channel 1 = the call. Everything here is plain Node (no
// Electron), so it can be unit-tested on its own.

const MIC_CHANNEL = 0;
const CALL_CHANNEL = 1;
const CHANNEL_LABELS = { [MIC_CHANNEL]: 'Mic', [CALL_CHANNEL]: 'Call' };

// Interleaves two mono PCM16 streams (mic + call) into one stereo PCM16 stream.
//
// The sources arrive independently (mic from the renderer over IPC, call audio from the native
// helper), in ~100 ms chunks with some jitter. Output is driven by whichever source is ahead:
// once either queue holds a frame plus a jitter allowance, a frame is emitted and the other
// channel is padded with silence if its matching audio hasn't arrived yet. No timers involved,
// so nothing keeps running once audio stops.
class StereoMixer {
    constructor({ sampleRate = 24000, frameMs = 100, jitterMs = 200, onFrame }) {
        const bytesPerMs = (sampleRate * 2) / 1000; // mono PCM16
        this.bytesPerSecondMono = sampleRate * 2;
        this.frameBytes = evenBytes(frameMs * bytesPerMs);
        this.thresholdBytes = evenBytes((frameMs + jitterMs) * bytesPerMs);
        this.onFrame = onFrame;
        this.queues = [Buffer.alloc(0), Buffer.alloc(0)];
    }

    push(channel, monoBuffer) {
        if (channel !== MIC_CHANNEL && channel !== CALL_CHANNEL) return;
        if (!monoBuffer || monoBuffer.length < 2) return;
        const usable = monoBuffer.length % 2 ? monoBuffer.subarray(0, monoBuffer.length - 1) : monoBuffer;
        this.queues[channel] = Buffer.concat([this.queues[channel], usable]);
        while (this._maxQueued() >= this.thresholdBytes) this._emit(this.frameBytes);
    }

    // Sends everything still queued (used before asking Deepgram to finalize).
    flush() {
        const bytes = this._maxQueued();
        if (bytes > 0) this._emit(bytes);
    }

    // Seconds of audio received but not yet sent — needed so a discard also covers it.
    pendingSeconds() {
        return this._maxQueued() / this.bytesPerSecondMono;
    }

    clear() {
        this.queues = [Buffer.alloc(0), Buffer.alloc(0)];
    }

    _maxQueued() {
        return Math.max(this.queues[0].length, this.queues[1].length);
    }

    _take(channel, bytes) {
        const queue = this.queues[channel];
        const taken = queue.subarray(0, Math.min(bytes, queue.length));
        this.queues[channel] = queue.subarray(taken.length);
        return taken;
    }

    _emit(bytes) {
        const left = this._take(MIC_CHANNEL, bytes);
        const right = this._take(CALL_CHANNEL, bytes);
        const samples = bytes / 2;
        const stereo = Buffer.alloc(samples * 4); // zero-filled = silence padding
        for (let i = 0; i < samples; i++) {
            if (i * 2 < left.length) stereo.writeInt16LE(left.readInt16LE(i * 2), i * 4);
            if (i * 2 < right.length) stereo.writeInt16LE(right.readInt16LE(i * 2), i * 4 + 2);
        }
        this.onFrame(stereo);
    }
}

function evenBytes(n) {
    const rounded = Math.round(n);
    return rounded % 2 ? rounded + 1 : rounded;
}

// "Me" for the user's own mic (teammates join from their own computers, so only the user is on
// it — diarization there only splits one voice in two); "Call-1", "Call-2", ... for call voices.
function speakerLabel(channel, speaker) {
    if (channel === MIC_CHANNEL) return 'Me';
    const source = CHANNEL_LABELS[channel] || `Ch${channel}`;
    const voice = Number.isInteger(speaker) ? speaker + 1 : 1;
    return `${source}-${voice}`;
}

function channelOf(message) {
    return Array.isArray(message.channel_index) ? message.channel_index[0] : 0;
}

// Splits one Deepgram multichannel result into speaker segments, dropping words that started
// before `cutoff` (audio seconds) — the user discarded those.
function segmentsFromResult(message, cutoff = 0) {
    const channel = channelOf(message);
    const alt = message.channel?.alternatives?.[0];
    if (!alt) return [];
    const words = Array.isArray(alt.words) ? alt.words : [];

    if (words.length === 0) {
        const text = (alt.transcript || '').trim();
        const start = typeof message.start === 'number' ? message.start : 0;
        if (!text || (cutoff && start < cutoff)) return [];
        return [{ start, label: speakerLabel(channel, 0), text }];
    }

    const segments = [];
    for (const word of words) {
        if (typeof word.start !== 'number') continue;
        if (cutoff && word.start < cutoff) continue;
        const label = speakerLabel(channel, word.speaker);
        const text = word.punctuated_word || word.word || '';
        if (!text) continue;
        const last = segments[segments.length - 1];
        if (last && last.label === label) last.text += ` ${text}`;
        else segments.push({ start: word.start, label, text });
    }
    return segments;
}

const CALL_LABEL_PREFIX = `${CHANNEL_LABELS[CALL_CHANNEL]}-`;

// Picks the teammate's name from the Participants field ("name — side — role", one per line):
// the first line whose side mentions the user's team. Falls back to "Teammate".
function teammateNameFromParticipants(participants) {
    const lines = String(participants || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
    for (const line of lines) {
        const [name, side = ''] = line.split(/\s*[—–|,:-]\s+|\s+[—–-]\s*/).map(part => part.trim());
        if (!name) continue;
        if (/client|customer|prospect/i.test(side)) continue;
        if (/\b(my|our)\s+team\b|\bteam(mate)?\b|\bpartner\b|\bus\b|\bours?\b/i.test(side)) return name;
    }
    return 'Teammate';
}

// Everything heard since the last answer, kept as labeled segments from both channels and
// rendered in time order as "Label: text" lines.
//
// Once the user marks a call voice as their teammate, call labels are rendered with names:
// that voice becomes "<Name> (teammate)" and every other call voice "Client-1", "Client-2"...
// The mapping lives for the whole session (it isn't cleared after each answer).
class LabeledTranscript {
    constructor() {
        this.teammate = null; // { label: 'Call-2', name: 'Ali' }
        this.clientOrder = []; // non-teammate call labels, in the order they were first rendered
        this.lastCallLabel = null;
        this.lastCallStart = -1;
        this.reset();
    }

    reset() {
        this.finals = [];
        this.interims = {}; // channel -> latest not-yet-final segments for that channel
    }

    setInterim(message, cutoff) {
        const segments = segmentsFromResult(message, cutoff);
        this._trackCallVoice(segments);
        this.interims[channelOf(message)] = segments;
    }

    addFinal(message, cutoff) {
        const channel = channelOf(message);
        const segments = segmentsFromResult(message, cutoff);
        this._trackCallVoice(segments);
        this.finals.push(...segments);
        delete this.interims[channel];
    }

    hasFinals() {
        return this.finals.length > 0;
    }

    // The most recent voice heard on the call channel, e.g. "Call-2" (null if none yet).
    lastCallVoice() {
        return this.lastCallLabel;
    }

    // Marks a call voice as the teammate. Only one teammate voice is tracked: marking again
    // (e.g. after Deepgram re-numbered the voices) replaces the previous one.
    markTeammate(label, name) {
        this.teammate = { label, name: name || 'Teammate' };
        this.clientOrder = this.clientOrder.filter(l => l !== label);
    }

    displayLabel(label) {
        if (!this.teammate || !label.startsWith(CALL_LABEL_PREFIX)) return label;
        if (label === this.teammate.label) return `${this.teammate.name} (teammate)`;
        if (!this.clientOrder.includes(label)) this.clientOrder.push(label);
        return `Client-${this.clientOrder.indexOf(label) + 1}`;
    }

    text() {
        const all = [...this.finals, ...Object.values(this.interims).flat()].sort((a, b) => a.start - b.start);
        const lines = [];
        for (const seg of all) {
            const last = lines[lines.length - 1];
            if (last && last.label === seg.label) last.text += ` ${seg.text}`;
            else lines.push({ label: seg.label, text: seg.text });
        }
        return lines
            .map(line => `${this.displayLabel(line.label)}: ${line.text.trim()}`)
            .filter(line => !line.endsWith(':'))
            .join('\n');
    }

    _trackCallVoice(segments) {
        for (const seg of segments) {
            if (seg.label.startsWith(CALL_LABEL_PREFIX) && seg.start >= this.lastCallStart) {
                this.lastCallStart = seg.start;
                this.lastCallLabel = seg.label;
            }
        }
    }
}

module.exports = {
    MIC_CHANNEL,
    CALL_CHANNEL,
    StereoMixer,
    LabeledTranscript,
    segmentsFromResult,
    speakerLabel,
    teammateNameFromParticipants,
};
