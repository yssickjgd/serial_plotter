import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { RealFFT } from '../dsp/fft.mjs';
import { spectrum } from '../dsp/spectrum.mjs';
import { MorletTransform } from '../dsp/morlet.mjs';

const require = createRequire(import.meta.url);
const { createWaveletProcessor, waveletResolutionGrid } = require('../../wavelet');
const { prepareFrequencySeries } = require('../../spectrum');

test('real FFT returns every nonnegative bin, including DC and Nyquist', () => {
    const input = Float64Array.of(2, -1, 4, 2, 3, 1, 0, 7);
    const { real, imag } = new RealFFT(input.length).forward(input);
    for (let bin = 0; bin <= input.length / 2; bin++) {
        const angle = -2 * Math.PI * bin / input.length;
        assert.ok(Math.abs(real[bin] - input.reduce((s, x, i) => s + x * Math.cos(i * angle), 0)) < 1e-12);
        assert.ok(Math.abs(imag[bin] - input.reduce((s, x, i) => s + x * Math.sin(i * angle), 0)) < 1e-12);
    }
});

test('one-sided Hann spectrum agrees with main for a window beyond 65536 samples', () => {
    const samples = Float64Array.from({ length: 96000 }, (_, i) => 3 + Math.sin(2 * Math.PI * 440 * i / 48000));
    const found = spectrum(samples, { removeDc: true });
    const expected = prepareFrequencySeries(samples, true, 'hann');
    assert.equal(found.size, expected.fftSize);
    assert.equal(found.dominantBin, expected.dominantBin);
    assert.ok(found.amplitude.every((value, i) => Math.abs(value - expected.mags[i]) < 1e-9));
});

test('Morlet matches the explicit row count on linear and logarithmic grids with the same endpoints', () => {
    const solver = new MorletTransform();
    const values = Float64Array.from({ length: 9216 }, (_, i) => 5 + Math.sin(i * .47) + Math.cos(i * .016));
    for (const frequencyScale of ['log', 'linear', 'log']) {
        const options = { basis: 'morlet', values, frequencyRows: 24, frequencyScale, rate: 48000,
            visibleStart: 1024, visibleLength: 8192, cuts: [8400], removeDc: true };
        const ref = createWaveletProcessor(options);
        ref.step(Infinity);
        const expected = ref.result(), actual = solver.calculate(options);
        assert.deepEqual(actual.frequencies, expected.frequencies);
        assert.deepEqual(actual.reference, expected.reference);
        assert.deepEqual(actual.runs, expected.runs);
        for (let i = 0; i < actual.magnitude.length; i++) {
            assert.equal(Number.isFinite(actual.magnitude[i]), Number.isFinite(expected.magnitude[i]));
            if (!Number.isFinite(expected.magnitude[i])) continue;
            assert.ok(Math.abs(actual.magnitude[i] - expected.magnitude[i]) / expected.peak < 1e-8);
            if (expected.magnitude[i] > expected.peak * 1e-4) {
                const delta = actual.phase[i] - expected.phase[i];
                assert.ok(Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) < 1e-5);
            }
        }
    }
});

test('Morlet uses classic target-band centers and their reduced support', () => {
    const solver = new MorletTransform();
    const values = Float64Array.from({ length: 8600 }, (_, i) => 5 + Math.sin(i * .47) + Math.cos(i * .016));
    for (const rows of [0, 12]) {
        const options = { values, basis: 'morlet', rate: 48000, visibleStart: 408, visibleLength: 8192, cuts: [2200],
            frequencyRows: rows, frequencyBand: [500, 2000], removeDc: true, edgeExtension: 'hold' };
        const plan = waveletResolutionGrid(options);
        const frequencyCenters = Float64Array.from({ length: plan.rows }, (_, i) => plan.frequencyAt(i));
        const ref = createWaveletProcessor(options);
        ref.step(Infinity);
        const expected = ref.result(), actual = solver.calculate({ ...options, frequencyCenters });
        assert.deepEqual(actual.frequencies, frequencyCenters);
        assert.deepEqual(actual.frequencies, expected.frequencies);
        assert.deepEqual(actual.reference, expected.reference);
        assert.deepEqual(actual.runs, expected.runs);
        for (let i = 0; i < actual.magnitude.length; i++) {
            const magnitude = expected.magnitude[i];
            assert.equal(Number.isFinite(actual.magnitude[i]), Number.isFinite(magnitude));
            if (!Number.isFinite(magnitude)) continue;
            assert.ok(Math.abs(actual.magnitude[i] - magnitude) / expected.peak < 1e-8);
            if (magnitude > expected.peak * 1e-4) {
                const delta = actual.phase[i] - expected.phase[i];
                assert.ok(Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) < 1e-5);
            }
        }
    }
});

test('Morlet 48 kHz, 5 s, exact folded coefficients match main, including omitted and reference cells', t => {
    const solver = new MorletTransform();
    const tone = Float64Array.from({ length: 300000 }, (_, i) => .8 * Math.sin(i * .053) +
        .3 * Math.cos(i * .829) + .06 * Math.sin(i * 2.23) + (i % 5731 === 0 ? 1.1 : 0));
    const cases = [
        { values: tone, edgeExtension: 'mirror' },
        { values: tone, edgeExtension: 'hold', cuts: [174001] },
        { values: Float64Array.from(tone, (x, i) => i > 299200 && i < 299800 ? NaN : x), edgeExtension: 'zero' }
    ];
    let cells = 0, blank = 0, edge = 0, maxMagnitude = 0, maxPhase = 0;
    for (const [iCase, input] of cases.entries()) {
        const args = { ...input, visibleStart: 60000, visibleLength: 240000, rate: 48000 };
        const ref = createWaveletProcessor({ ...args, basis: 'morlet' });
        ref.step(Infinity);
        const expected = ref.result(), actual = solver.calculate(args);
        if (!iCase) {
            const bank = [...solver.banks.values()][0];
            assert.ok(bank.filters.every(band => band.weights), 'a steady 5 s window reuses all 96 frequency bands');
            assert.ok(solver.bankBytes <= solver.maxBankBytes);
        }
        assert.equal(actual.columns, 469);
        assert.equal(actual.frequencies.length, 96);
        assert.deepEqual(actual.frequencies, expected.frequencies);
        assert.deepEqual(actual.runs, expected.runs);
        assert.deepEqual(actual.reference, expected.reference);
        for (let i = 0; i < actual.magnitude.length; i++) {
            const target = expected.magnitude[i];
            cells++; edge += expected.reference[i];
            assert.equal(Number.isFinite(actual.magnitude[i]), Number.isFinite(target));
            if (!Number.isFinite(target)) { blank++; continue; }
            const difference = Math.abs(actual.magnitude[i] - target) / expected.peak;
            maxMagnitude = Math.max(maxMagnitude, difference);
            assert.ok(difference < 1e-8);
            if (target > 1e-4 * expected.peak) {
                const d = actual.phase[i] - expected.phase[i];
                const distance = Math.abs(Math.atan2(Math.sin(d), Math.cos(d)));
                maxPhase = Math.max(maxPhase, distance);
                assert.ok(distance < 1e-5);
            }
        }
    }
    t.diagnostic(JSON.stringify({ cells, blank, edge, maxMagnitude, maxPhase }));
});
