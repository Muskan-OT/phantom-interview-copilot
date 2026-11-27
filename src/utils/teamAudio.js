// Team Client Meeting support: two-channel audio + speaker-labeled transcripts.
//
// In the "team" profile the user's microphone and the call (system) audio are sent to Deepgram
// as one 2-channel stream (multichannel + diarize), so we always know which channel a voice came
// from: channel 0 = the user's mic, channel 1 = the call. Who each voice is comes from the
// speaker registry (speakerRegistry.js), where the user assigns voices to participants. Everything here is plain Node (no
// Electron), so it can be unit-tested on its own.

const MIC_CHANNEL = 0;
const CALL_CHANNEL = 1;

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

function channelOf(message) {
    return Array.isArray(message.channel_index) ? message.channel_index[0] : 0;
}

function channelName(channel) {
    return channel === MIC_CHANNEL ? 'mic' : 'call';
}

// Splits one Deepgram multichannel result into speaker segments { start, channel, speaker, text },
// dropping words that started before `cutoff` (audio seconds) — the user discarded those.
// Both channels are diarized, so `speaker` separates voices on the mic as well as on the call.
// `callOnly` (scripted mode, mic off): the session is mono call audio, so channel 0 is the call.
function segmentsFromResult(message, cutoff = 0, { callOnly = false } = {}) {
    const channel = callOnly ? 'call' : channelName(channelOf(message));
    const alt = message.channel?.alternatives?.[0];
    if (!alt) return [];
    const words = Array.isArray(alt.words) ? alt.words : [];

    if (words.length === 0) {
        const text = (alt.transcript || '').trim();
        const start = typeof message.start === 'number' ? message.start : 0;
        if (!text || (cutoff && start < cutoff)) return [];
        return [{ start, channel, speaker: 0, text }];
    }

    const segments = [];
    for (const word of words) {
        if (typeof word.start !== 'number') continue;
        if (cutoff && word.start < cutoff) continue;
        const speaker = Number.isInteger(word.speaker) ? word.speaker : 0;
        const text = word.punctuated_word || word.word || '';
        if (!text) continue;
        const last = segments[segments.length - 1];
        if (last && last.speaker === speaker) last.text += ` ${text}`;
        else segments.push({ start: word.start, channel, speaker, text });
    }
    return segments;
}

// Everything heard since the last answer, kept as segments from both channels, each tagged with
// the voice key the speaker registry gave it when it was heard ("c1-mic-0", "c2-call-3"...).
// Labels are never stored here: they are rendered from the registry whenever text is needed, so
// assigning a voice later relabels its earlier lines.
class LabeledTranscript {
    // `callOnly`: scripted mode, where the only audio is the call (mono, diarized).
    constructor(registry, { callOnly = false } = {}) {
        this.registry = registry;
        this.callOnly = callOnly;
        this.reset();
    }

    reset() {
        this.finals = [];
        this.interims = {}; // channel -> latest not-yet-final segments for that channel
    }

    _keyed(message, cutoff) {
        return segmentsFromResult(message, cutoff, { callOnly: this.callOnly }).map(seg => ({
            voiceKey: this.registry.voiceKey(seg.channel, seg.speaker),
            start: seg.start,
            text: seg.text,
        }));
    }

    setInterim(message, cutoff) {
        this.interims[channelOf(message)] = this._keyed(message, cutoff);
    }

    addFinal(message, cutoff) {
        const segments = this._keyed(message, cutoff);
        for (const seg of segments) this.registry.noteSegment(seg);
        this.finals.push(...segments);
        delete this.interims[channelOf(message)];
    }

    hasFinals() {
        return this.finals.length > 0;
    }

    // Time-ordered raw segments [{ voiceKey, start, text }] — what history stores.
    segments() {
        return [...this.finals, ...Object.values(this.interims).flat()]
            .sort((a, b) => a.start - b.start)
            .map(seg => ({ voiceKey: seg.voiceKey, start: seg.start, text: seg.text }));
    }

    // "[Name | SIDE | Role]: text" lines, rendered with the registry's current assignments.
    text() {
        return this.registry.formatTranscript(this.segments());
    }
}

module.exports = {
    MIC_CHANNEL,
    CALL_CHANNEL,
    StereoMixer,
    LabeledTranscript,
    segmentsFromResult,
};
