const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWaveletProcessor } = require('../wavelet');
const { fftInPlace } = require('../spectrum');

function result(processor) {
    while (!processor.step(Infinity)) {}
    return processor.result();
}

function task(basis = 'morlet', options = {}) {
    const length = options.length ?? 8192;
    return { basis, rate: 4096, frequencyRows: 16, frequencyBand: [40, 1700], ...options,
        values: Float64Array.from({ length }, (_, index) => 4 + Math.sin(index / 19) + Math.cos(index / 3.14) * .27) };
}

function compare(expected, actual) {
    assert.equal(actual.columns, expected.columns);
    assert.deepEqual(actual.frequencies, expected.frequencies);
    assert.deepEqual(actual.reference, expected.reference);
    assert.deepEqual(actual.runs, expected.runs);
    assert.ok(Math.abs(actual.peak - expected.peak) < 1e-8);
    for (let i = 0; i < expected.magnitude.length; i++) {
        const amplitude = expected.magnitude[i];
        if (Number.isNaN(amplitude)) {
            assert.ok(Number.isNaN(actual.magnitude[i]));
            continue;
        }
        assert.ok(Math.abs(amplitude - actual.magnitude[i]) < 1e-8, 'magnitude mismatch at ' + i);
        if (amplitude < 1e-6) continue;
        if (expected.sign) assert.equal(actual.sign[i], expected.sign[i]);
        if (expected.phase) {
            const error = Math.sin((actual.phase[i] - expected.phase[i]) / 2);
            assert.ok(Math.abs(error) < 1e-6, 'phase mismatch at ' + i);
        }
    }
}

test('wavelet inverse hook uses natural FFT order and preserves folded gapped output', () => {
    const input = task('morlet', { cuts: [4096], edgeExtension: 'hold', removeDc: true, timeStride: 8 });
    input.values[297] = NaN;
    const range = { rowStart: 2, rowEnd: 10 };
    let transforms = 0;
    const actual = result(createWaveletProcessor(input, range, (real, imaginary) => {
        transforms++;
        fftInPlace(real, imaginary);
    }));
    assert.ok(transforms > 0);
    const expected = result(createWaveletProcessor(input, range));
    compare(expected, actual);
    compare(expected, result(createWaveletProcessor(input, range, () => false)));
});

test('native CUDA wavelet matches CPU in dense complex and folded signed windows', async t => {
    const { createCuda } = require('../backend/node_cuda.cjs');
    const cuda = await createCuda();
    if (!cuda) {
        assert.notEqual(process.env.NODE_CUDA_TEST_REQUIRED, '1', 'CUDA runtime and cuFFT were expected');
        return t.skip('CUDA is unavailable');
    }
    const dense = task('morlet', { length: 2048 });
    const folded = task('mexicanHat', { timeStride: 8, cuts: [4096], removeDc: true, edgeExtension: 'zero',
        waveletRows: { rowStart: 1, rowEnd: 12 } });
    for (const input of [dense, folded]) {
        const processor = createWaveletProcessor(input, input.waveletRows);
        const actual = await cuda.calculate(input, processor);
        assert.equal(actual?.computeEngine, 'cuda');
        compare(result(createWaveletProcessor(input, input.waveletRows)), actual);
    }
    dense.values.fill(NaN);
    assert.equal(await cuda.calculate(dense, createWaveletProcessor(dense)), null);
});
