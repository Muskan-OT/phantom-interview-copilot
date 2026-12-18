// 16-bit PCM to a WAV file, and the form upload that sends it to Whisper.

function addWavHeader(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
    const dataSize = pcmBuffer.length;
    const header = Buffer.alloc(44);

    // RIFF chunk
    header.write('RIFF', 0);
    header.writeUInt32LE(dataSize + 36, 4);
    header.write('WAVE', 8);

    // fmt sub-chunk
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); // Subchunk1Size
    header.writeUInt16LE(1, 20); // AudioFormat PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28); // ByteRate
    header.writeUInt16LE(channels * (bitsPerSample / 8), 32); // BlockAlign
    header.writeUInt16LE(bitsPerSample, 34);

    // data sub-chunk
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);

    return Buffer.concat([header, pcmBuffer]);
}

function buildMultipartBody(wavBuffer, filename, boundary, languageCode) {
    const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`
    );
    const modelPart = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`);
    const languagePart = languageCode
        ? Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${languageCode}\r\n`)
        : Buffer.from('');
    const closing = Buffer.from(`--${boundary}--\r\n`);
    return Buffer.concat([head, wavBuffer, modelPart, languagePart, closing]);
}

module.exports = { addWavHeader, buildMultipartBody };
