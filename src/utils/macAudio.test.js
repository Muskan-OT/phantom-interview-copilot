const test = require('node:test');
const assert = require('node:assert');
const { convertStereoToMono } = require('./macAudio');

const stereo = pairs => {
    const buffer = Buffer.alloc(pairs.length * 4);
    pairs.forEach(([left, right], i) => {
        buffer.writeInt16LE(left, i * 4);
        buffer.writeInt16LE(right, i * 4 + 2);
    });
    return buffer;
};
const mono = buffer => Array.from({ length: buffer.length / 2 }, (_, i) => buffer.readInt16LE(i * 2));

test('macOS system audio keeps both channels when made mono (B6)', () => {
    assert.deepStrictEqual(mono(convertStereoToMono(stereo([[0, 1000]]))), [500], 'sound only on the right is kept');
    assert.deepStrictEqual(mono(convertStereoToMono(stereo([[1000, 0]]))), [500], 'sound only on the left is kept');
    assert.deepStrictEqual(
        mono(
            convertStereoToMono(
                stereo([
                    [32767, 32767],
                    [-32768, -32768],
                    [100, -100],
                ])
            )
        ),
        [32767, -32768, 0],
        'full scale does not overflow'
    );
});
