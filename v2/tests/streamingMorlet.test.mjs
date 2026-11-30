import test from 'node:test';
import assert from 'node:assert/strict';
import { MorletTransform, MorletBandBatch } from '../dsp/morlet.mjs';
import { StreamingMorletTransform } from '../dsp/streamingMorlet.mjs';
import { ParallelRealFFT } from '../dsp/parallelFFT.mjs';
import { RealFFT } from '../dsp/fft.mjs';

function attachFoldWorker(fft) {
    const calculator = new MorletBandBatch();
    fft.worker = {
        postMessage(request, transfer) {
            const message = structuredClone(request, { transfer });
            queueMicrotask(() => this.onmessage({ data: calculator.run(message) }));
        },
        terminate() {}
    };
}

test('the FFT Worker folds a balanced group of the widest remaining Morlet bands', async () => {
    const size = 524288, folded = 256, fft = new ParallelRealFFT();
    const spectrum = { real: Float64Array.from({length:size/2+1}, (_, i) => Math.sin(i*.07)),
        imag: Float64Array.from({length:size/2+1}, (_, i) => Math.cos(i*.13)) };
    const bands = Array.from({length:8}, (_, row) => ({ first:1, last:size/2, center:180000+9000*row }));
    attachFoldWorker(fft);
    for (let pass = 0; pass < 2; pass++) {
        const job = fft.scheduleFolds(spectrum, size, folded, bands.map((band, row) => ({ row, band })));
        assert.equal(job.rows.size, 4);
        const output = await job.pending;
        assert.equal(output.coefficients.length, job.rows.size * 2 * folded);
        for (const [row, offset] of job.rows) for (const bin of [0, 13, folded-1]) {
            let re = 0, im = 0;
            for (let k = bin || folded; k <= size/2; k += folded) {
                const ratio = k/bands[row].center;
                const gain = Math.exp(-18*(ratio-1)**2)*-Math.expm1(-36*ratio)/-Math.expm1(-36)*(k === size/2 ? 1 : 2);
                re += spectrum.real[k]*gain;
                im += spectrum.imag[k]*gain;
            }
            assert.ok(Math.abs(output.coefficients[offset+bin]-re) < 1e-10);
            assert.ok(Math.abs(output.coefficients[offset+folded+bin]-im) < 1e-10);
        }
    }
});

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

test('streaming Morlet reuses settled cells and agrees with the whole window across gaps and edges', async t => {
    const exact = new MorletTransform(), stream = new StreamingMorletTransform();
    const parallel = new ParallelRealFFT();
    attachFoldWorker(parallel);
    // Exercise the complete band dispatch and merge without a browser Worker in Node.
    parallel.forward = async (plan, input) => plan.forward(input);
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
        const useParallel = n >= 65;
        if (n === 70) parallel.worker.postMessage = () => { throw new Error('FFT Worker unavailable'); };
        const actual = useParallel ? await stream.calculateAsync(args, 1, parallel) : stream.calculate(args, 1);
        if (n === 65) assert.equal(actual.streaming.parallelBands, 4);
        if (n === 70) {
            assert.equal(parallel.failed, true);
            assert.equal(actual.streaming.parallelBands, 0);
        }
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
        const actual = await stream.calculateAsync(args, 2 + i, parallel);
        assert.equal(actual.streaming.reused, 0);
        check(actual, exact.calculate(args));
    }
    assert.ok(blank > 0 && edge > 0);
    t.diagnostic(JSON.stringify({ cells, blank, edge, maxMagnitude, maxPhase, highWater }));
});

test('DC-removed streaming tiles remain valid as the window mean changes', t => {
    const exact = new MorletTransform(), stream = new StreamingMorletTransform();
    const rate = 48000, visibleLength = 65536, history = 74000, stride = 1024;
    const tape = Float64Array.from({ length: history + 62 * stride }, (_, i) =>
        1e10 + 4 * Math.sin(i * .012) + .6 * Math.cos(i * 1.143) + i / 4300 + (i % 4211 === 0 ? 2 : 0));
    tape.fill(NaN, history + 57 * stride + 200, history + 57 * stride + 794);
    const breakAt = history + 58 * stride + 240;
    let reused = 0, cells = 0, missing = 0, reference = 0, maxMagnitude = 0, maxPhase = 0;
    for (let n = 0; n <= 61; n++) {
        const end = history + n * stride, inputFirst = end - history, first = end - visibleLength;
        const payloadFirst = n > 0 ? end - stride : inputFirst;
        const edgeExtension = n === 60 ? 'hold' : n === 61 ? 'zero' : 'mirror';
        const removeDc = n !== 59;
        const cuts = breakAt < end ? [breakAt - inputFirst] : [];
        const window = { rate, visibleLength, inputFirst, payloadFirst, first, end, epoch: 1,
            visibleStart: first - inputFirst, values: tape.subarray(payloadFirst, end), edgeExtension, removeDc, cuts };
        const actual = stream.calculate(window, 1);
        if (removeDc) reused = Math.max(reused, actual.streaming.reused);
        if ([59, 60].includes(n)) assert.equal(actual.streaming.reused, 0, 'changing DC mode resets cached tiles');
        if ([0, 48, 57, 58, 60, 61].includes(n)) {
            const expected = exact.calculate({ ...window, values: tape.subarray(inputFirst, end) });
            assert.deepEqual(actual.reference, expected.reference);
            assert.deepEqual(actual.runs, expected.runs);
            for (let i = 0; i < actual.magnitude.length; i++) {
                const expectedValue = expected.magnitude[i], value = actual.magnitude[i];
                cells++; reference += expected.reference[i];
                assert.equal(Number.isFinite(value), Number.isFinite(expectedValue));
                if (!Number.isFinite(expectedValue)) { missing++; continue; }
                const amplitudeError = Math.abs(value - expectedValue) / expected.peak;
                maxMagnitude = Math.max(maxMagnitude, amplitudeError);
                assert.ok(amplitudeError < 1e-8, `relative magnitude error ${amplitudeError} at window ${n} cell ${i}`);
                if (expectedValue > 1e-4 * expected.peak) {
                    const delta = actual.phase[i] - expected.phase[i];
                    const phaseError = Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta)));
                    maxPhase = Math.max(maxPhase, phaseError);
                    const weightedError = phaseError * (expectedValue / expected.peak);
                    assert.ok(weightedError < 1e-8 && phaseError < 1e-4,
                        `phase error ${phaseError} at window ${n} cell ${i}`);
                }
            }
        }
    }
    t.diagnostic(JSON.stringify({ reused, cells, missing, reference, maxMagnitude, maxPhase }));
    assert.ok(reused > 512 * 20, 'DC-removed windows must reuse more than twenty rows of stable coefficients');
    assert.ok(missing > 0 && reference > 0);
});
