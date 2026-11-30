import test from 'node:test';
import assert from 'node:assert/strict';
import { MorletTransform } from '../dsp/morlet.mjs';
import { StreamingMorletTransform } from '../dsp/streamingMorlet.mjs';
import { ParallelRealFFT } from '../dsp/parallelFFT.mjs';
import { RealFFT } from '../dsp/fft.mjs';

test('parallel FFT combines both halves exactly, including DC and Nyquist', async () => {
    const size = 524288, input = Float64Array.from({ length: 224311 }, (_, i) =>
        Math.sin(i * .45) + Math.cos(i * 3.012) + (i % 17 === 0 ? .3 : -.3));
    const expected = new RealFFT(size).forward(input), fft = new ParallelRealFFT();
    let requests = 0;
    fft.worker = {
        postMessage(request, transfer) {
            const { size, samples, output } = structuredClone(request, { transfer });
            assert.equal(output.length, requests++ ? 2 : 0);
            queueMicrotask(() => {
                const spectrum = new RealFFT(size).forward(samples);
                const real = output.length ? new Float64Array(output[0]) : spectrum.real.slice();
                const imag = output.length ? new Float64Array(output[1]) : spectrum.imag.slice();
                real.set(spectrum.real);
                imag.set(spectrum.imag);
                this.onmessage({ data: { real, imag, buffer: samples.buffer } });
            });
        }
    };
    const plan = new RealFFT(size);
    for (let pass = 0; pass < 2; pass++) {
        const actual = await fft.forward(plan, input);
        assert.equal(fft.failed, undefined);
        for (const axis of ['real','imag']) for (let i = 0; i < actual[axis].length; i++)
            assert.ok(Math.abs(actual[axis][i] - expected[axis][i]) < 1e-9);
    }
});

test('streaming Morlet reuses settled cells and agrees with the whole window across gaps and edges', t => {
    const exact = new MorletTransform(), stream = new StreamingMorletTransform();
    const rate = 48000, visibleLength = 240000, history = 300000, stride = 1024;
    const tape = Float64Array.from({ length: history + 74 * stride }, (_, i) =>
        .8 * Math.sin(i * .053) + .3 * Math.cos(i * .829) + .06 * Math.sin(i * 3.07)
        + (i % 5731 === 0 ? 1.1 : 0));
    tape.fill(NaN, history + 67 * stride + 500, history + 68 * stride + 100);
    let cells = 0, blank = 0, edge = 0, maxMagnitude = 0, maxPhase = 0, highWater = 0;
    function check(actual, expected) {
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
            assert.ok(difference < 1e-8, `magnitude difference ${difference} at cell ${i}`);
            if (target > 1e-4 * expected.peak) {
                const d = actual.phase[i] - expected.phase[i];
                const distance = Math.abs(Math.atan2(Math.sin(d), Math.cos(d)));
                maxPhase = Math.max(maxPhase, distance);
                assert.ok(distance < 1e-5, `phase difference ${distance} at cell ${i}`);
            }
        }
    }
    for (let n = 0; n <= 70; n++) {
        const end = history + n * stride, inputFirst = end - history;
        const first = end - visibleLength, payloadFirst = n ? end - stride : inputFirst;
        const args = { rate, visibleLength, visibleStart: first - inputFirst, first, end, inputFirst,
            payloadFirst, epoch: 1, values: tape.subarray(payloadFirst, end) };
        const actual = stream.calculate(args, 1);
        highWater = Math.max(highWater, actual.streaming.reused);
        if ([0, 2, 65, 66, 68, 70].includes(n))
            check(actual, exact.calculate({ ...args, values: tape.subarray(inputFirst, end) }));
    }
    assert.ok(highWater > 469 * 30, 'reuse extends across dozens of frequency rows');
    for (const [i, edgeExtension] of ['hold', 'zero'].entries()) {
        const end = history + (71 + i) * stride + 137, inputFirst = end - history;
        const values = tape.subarray(inputFirst, end), cuts = [history - 10000];
        const args = { rate, visibleLength, visibleStart: history - visibleLength, first: end - visibleLength,
            end, inputFirst, payloadFirst: inputFirst, epoch: 2, values, cuts, edgeExtension };
        const actual = stream.calculate(args, 2 + i);
        assert.equal(actual.streaming.reused, 0);
        check(actual, exact.calculate(args));
    }
    assert.ok(blank > 0 && edge > 0);
    t.diagnostic(JSON.stringify({ cells, blank, edge, maxMagnitude, maxPhase, highWater }));
});
