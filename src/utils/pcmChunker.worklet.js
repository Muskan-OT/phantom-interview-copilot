// L7: runs on the audio thread. Cuts the input into chunks of `samplesPerChunk` samples of 16-bit PCM and posts each
// one straight to the main process on the port the page sends first, so the page's thread never handles audio.
class PcmChunker extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.chunk = new Int16Array(options.processorOptions.samplesPerChunk);
        this.filled = 0;
        this.out = null;
        this.port.onmessage = e => (this.out = e.data.out);
    }

    process(inputs) {
        const samples = inputs[0][0]; // the node down-mixes to one channel; absent while nothing is connected
        if (!samples || !this.out) return true;
        for (let i = 0; i < samples.length; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            this.chunk[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
            if (this.filled === this.chunk.length) {
                // Posted as a copy, not transferred: the main process does not take a transferred buffer.
                this.out.postMessage(this.chunk.buffer);
                this.filled = 0;
            }
        }
        return true;
    }
}

registerProcessor('pcm-chunker', PcmChunker);
