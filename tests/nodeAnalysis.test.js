const test = require('node:test');
const assert = require('node:assert/strict');

function backend(t, options) {
    const { createAnalysis } = require('../backend/node_analysis.cjs');
    const analysis = createAnalysis(options);
    t.after(() => analysis.dispose());
    return analysis;
}

test('Node FFT supports summary-only and packed phase output', async t => {
    const { run } = backend(t);
    const task = { kind: 'fft', values: Float64Array.of(1, 0, -1, 0), windowType: 'rectangular' };
    assert.deepEqual(await run({ ...task, includeSummary: true, summaryOnly: true }), {
        mags: [], fftSize: 4, dominantBin: 1,
        statistics: { min: -1, max: 1, pp: 2, mean: 0, stdDev: Math.sqrt(0.5) }
    });
    const spectrum = await run(task);
    assert.deepEqual(spectrum.mags, Float64Array.of(0, 1, 0));
    assert.equal(spectrum.phases[1], 0);
    assert.ok(spectrum.unwrappedPhases instanceof Float64Array);
});

test('Node analysis uses all requested worker slots above twelve', async t => {
    const { Worker } = require('node:worker_threads');
    const workerIds = new Set(), postMessage = Worker.prototype.postMessage;
    t.mock.method(Worker.prototype, 'postMessage', function(...args) {
        workerIds.add(this.threadId);
        return postMessage.apply(this, args);
    });
    const { run } = backend(t, { workers: 15 });
    const fft = { kind: 'fft', values: Float64Array.of(1, 0, -1, 0), windowType: 'rectangular' };
    const stft = { kind: 'spectrogram-open', sourceKey: 'worker-budget', windowPoints: 4, sampleRate: 16 };
    await Promise.all([run({ kind: 'workspace-sync', operation: 'dispose', key: 'worker-budget' }),
        run(stft), run({ ...fft, kind: 'wavelet', basis: 'morlet', rate: 16,
            values: new Float64Array(16), frequencyRows: 2 }), ...Array.from({ length: 12 }, () => run(fft))]);
    assert.equal(workerIds.size, 15);
});

test('Node paired trajectory packs recovered samples and discontinuities', async t => {
    const { run } = backend(t);
    const pair = { x: 0, y: 1 };
    const [trace] = await run({ kind: 'trajectory', budget: 64, paired: [[pair,
        Float64Array.of(2, 3, 10, 1, 0, 4, 5, 11, 0, 1, 6, 7, 22, 1, 0)]] });
    assert.equal(trace.stride, 6);
    assert.deepEqual(trace.points, Float64Array.of(2, 3, 10, 1, 0, 0, 4, 5, 11, 1, 1, 1, 6, 7, 22, 2, 2, 0));
    assert.deepEqual(trace.limits, [2, 6, 3, 7]);
});

test('Node histogram handles skipped, invalid and out-of-range values', async t => {
    const { run } = backend(t);
    assert.deepEqual(await run({ kind: 'histogram', values: Float64Array.of(-1, 0, 1, 2, NaN, 10),
        ignored: Uint8Array.of(0, 0, 0, 0, 0, 1), bins: { edges: [0, 1, 2], closure: 'leftClosed', overflow: true } }), {
        counts: Uint32Array.of(1, 1, 1), matched: 3, missed: 1, invalid: 1
    });
});

test('Node STFT retains shared columns while keeping independent cursors', async t => {
    const { run, clear } = backend(t);
    const settings = { kind: 'spectrogram-open', sourceKey: 'sample-source', windowPoints: 4,
        sampleRate: 64, overlapPercent: 50, windowType: 'rectangular', removeDc: false, retainColumns: 32 };
    const one = await run(settings), two = await run(settings);
    assert.notEqual(one.subscriptionId, two.subscriptionId);
    const read = (sub, fields) => run({ kind: 'spectrogram-read', subscriptionId: sub.subscriptionId, ...fields });
    const first = await read(one, { first: 0, values: Float64Array.of(1, 0, -1, 0, 1) });
    assert.deepEqual(first.columns[0], { first: 0, magnitude: Float32Array.of(0, 1, 0), phase: Float32Array.of(NaN, 0, NaN) });
    assert.deepEqual(await read(two, { first: 0 }), first);
    const next = await read(one, { first: 5, values: Float64Array.of(0, -1, 0), cuts: [0] });
    assert.deepEqual(next.columns.map(column => column.first), [2, 4]);
    for (const column of next.columns) assert.ok(column.magnitude.every(Number.isNaN));
    assert.deepEqual(await read(two, { requestFirst: 0, requestEnd: 2 }), first);
    await clear();
    await assert.rejects(read(two, {}), { code: 'spectrogram-subscription-stale' });
});

test('Node STFT calculates a 48 kHz window independently of a queued wavelet job', async t => {
    const { run, getEngine } = backend(t, { workers: 3 });
    await getEngine();
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'pcm', windowPoints: 8192, sampleRate: 48000 });
    const values = Float64Array.from({ length: 16384 }, (_, index) => Math.sin(index / 10));
    const wavelet = run({ kind: 'wavelet', basis: 'morlet', rate: 16384, values, frequencyRows: 256 });
    // Queue the wavelet after its capture check, then verify STFT can bypass it.
    await Promise.resolve();
    const spectrogram = run({ kind: 'spectrogram-read', subscriptionId, first: 0, values });
    assert.equal(await Promise.race([wavelet.then(() => 'wavelet'), spectrogram.then(() => 'STFT')]), 'STFT');
    assert.equal((await spectrogram).columns.length, 5);
    await wavelet;
});

test('Node STFT returns an exact live column without shifting the workspace history grid', async t => {
    const { run } = backend(t, { workers: 2 });
    const values = Float64Array.of(1, 0, -1, 0, 1, 0, -1, 0, 1);
    await run({ kind: 'workspace-sync', operation: 'computed', key: 'samples', revision: 1, first: 0,
        rawChannels: 1, capacity: 12, names: [], definitions: [], columns: [values] });
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'computed', windowPoints: 4,
        sampleRate: 64, overlapPercent: 0, windowType: 'rectangular', removeDc: false });
    const read = fields => run({ kind: 'spectrogram-read', subscriptionId, ...fields });
    const reference = { first: 5, latestFirst: 5,
        workspaceRead: { key: 'samples', token: '1', computed: true, channel: 0, first: 5, end: 9 } };
    const live = await read(reference);
    assert.deepEqual(live.columns.map(column => column.first), [5]);
    assert.equal(live.columns[0].magnitude[1], 1);
    assert.ok(Math.abs(live.columns[0].phase[1] - Math.PI / 2) < 1e-6);
    const history = await read({ first: 0, values });
    assert.deepEqual(history.columns.map(column => column.first), [0, 4]);
    assert.equal(history.nextFirst, 8);
    const gap = await read({ first: 9, latestFirst: 9, values: values.slice(0, 4), cuts: [2] });
    assert.equal(gap.columns[0].first, 9);
    assert.ok(gap.columns[0].magnitude.every(Number.isNaN));
    assert.ok(gap.columns[0].phase.every(Number.isNaN));
    await run({ kind: 'workspace-sync', operation: 'computed-dispose', key: 'samples' });
    await assert.rejects(read(reference), { code: 'spectrogram-input-stale' });
});

test('Node STFT distinguishes a trimmed live workspace window from a retained gap', async t => {
    const { run } = backend(t, { workers: 2 });
    const values = Float64Array.of(1, 0, -1, 0, 1, 0, NaN, 0);
    await run({ kind: 'workspace-sync', operation: 'computed', key: 'samples', revision: 1, first: 0,
        rawChannels: 1, capacity: 4, names: [], definitions: [], columns: [values] });
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'computed', windowPoints: 4,
        sampleRate: 64, overlapPercent: 75, windowType: 'rectangular', removeDc: false });
    const read = (first, fields, clip) => run({ kind: 'spectrogram-read', subscriptionId, first, ...fields,
        workspaceRead: { key: 'samples', token: '1', computed: true, channel: 0, first, end: first + 4, ...clip } });

    await assert.rejects(read(1, { latestFirst: 1 }), { code: 'spectrogram-input-stale' });
    await assert.rejects(read(1, { latestFirst: 1 }, { clipFirst: 4, clipEnd: 5 }), { code: 'spectrogram-input-stale' });
    const historical = await read(1, { requestFirst: 1, requestEnd: 2 });
    assert.equal(historical.columns[0].first, 1);
    assert.ok(historical.columns[0].magnitude.every(Number.isNaN));
    const live = await read(4, { latestFirst: 4 });
    assert.equal(live.columns[0].first, 4);
    assert.ok(live.columns[0].magnitude.every(Number.isNaN));
});

test('Node STFT rejects an evicted capture prefix and preserves retained interior gaps', async t => {
    const { NodeCapture } = require('../backend/node_capture.cjs');
    const capture = new NodeCapture();
    const source = { key: 'audio', stream: 'pcm', settings: {} };
    capture.open(source);
    t.after(() => capture.dispose());
    const { run } = backend(t, { readCapture: (reference, options) => capture.read(reference, options) });
    const values = Float32Array.of(1, 0, -1, 0);
    capture.receivePcm(source, 0, 64, 1, values);
    capture.receivePcm(source, 8, 64, 1, values);
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'pcm', windowPoints: 4,
        sampleRate: 64, overlapPercent: 0, windowType: 'rectangular', removeDc: false });
    const request = { kind: 'spectrogram-read', subscriptionId, first: 0, requestFirst: 0, requestEnd: 12,
        pcmRead: { stream: source.stream, epoch: 1, channel: 0, first: 0, end: 12 } };
    const result = await run(request);
    assert.deepEqual(result.columns.map(column => column.magnitude[1]), [1, NaN, 1]);
    const gap = await run({ ...request, first: 4, requestFirst: 4, requestEnd: 8,
        pcmRead: { ...request.pcmRead, first: 4, end: 8 } });
    assert.equal(gap.columns.length, 1);
    assert.ok(gap.columns[0].magnitude.every(Number.isNaN));
    capture.configure(1024 * 1024, 4);
    await assert.rejects(run(request), { code: 'spectrogram-input-stale' });
    await assert.rejects(run({ ...request, pcmRead: { ...request.pcmRead, epoch: 0 } }), { code: 'spectrogram-input-stale' });
});

test('Node STFT capture does not join its tail across a discontinuity at the start of a read', async t => {
    const { NodeCapture } = require('../backend/node_capture.cjs');
    const capture = new NodeCapture();
    const source = { key: 'audio', stream: 'pcm', settings: {} };
    capture.open(source);
    t.after(() => capture.dispose());
    const { run } = backend(t, { readCapture: (reference, options) => capture.read(reference, options) });
    const values = Float32Array.of(1, 0, -1, 0);
    capture.receivePcm(source, 0, 64, 1, values);
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'pcm', windowPoints: 4,
        sampleRate: 64, overlapPercent: 50, windowType: 'rectangular', removeDc: false });
    const read = first => run({ kind: 'spectrogram-read', subscriptionId, first,
        pcmRead: { stream: source.stream, epoch: 1, channel: 0, first, end: first + 4 } });
    assert.equal((await read(0)).nextFirst, 2);
    capture.receivePcm(source, 4, 64, 1, values, { discontinuity: true });
    const { columns } = await read(4);
    assert.deepEqual(columns.map(column => [column.first, column.magnitude[1]]), [[2, NaN], [4, 1]]);
});

test('Node STFT reads workspace state before subsequent disposal and closes in request order', async t => {
    const { run } = backend(t, { workers: 2 });
    await run({ kind: 'workspace-sync', operation: 'computed', key: 'samples', revision: 1, first: 0,
        rawChannels: 1, capacity: 8, names: [], definitions: [], columns: [Float64Array.of(1, 0, -1, 0)] });
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'computed', windowPoints: 4,
        sampleRate: 64, overlapPercent: 0, windowType: 'rectangular', removeDc: false });
    const request = { kind: 'spectrogram-read', subscriptionId, first: 0,
        workspaceRead: { key: 'samples', token: '1', computed: true, channel: 0, first: 0, end: 4 } };
    const [result] = await Promise.all([run(request), run({ kind: 'spectrogram-close', subscriptionId }),
        run({ kind: 'workspace-sync', operation: 'computed-dispose', key: 'samples' })]);
    assert.deepEqual(result.columns[0].magnitude, Float32Array.of(0, 1, 0));
    await assert.rejects(run({ kind: 'spectrogram-read', subscriptionId }), { code: 'spectrogram-subscription-stale' });
});

test('Node wavelet history reads retained sample references and returns typed tiles', async t => {
    const { run } = backend(t, { readCapture: ref => ref.first === 0 ? {
        values: Float64Array.from({ length: 16 }, (_, i) => Math.sin(i * Math.PI / 2)), cuts: []
    } : null });
    const task = { basis: 'morlet', visibleLength: 16, rate: 16, frequencyRows: 3, timeStride: 2 };
    const blocks = [{ tile: 'test', stable: true, pcmRead: { first: 0, end: 16 }, task }];
    const [tile] = await run({ kind: 'wavelet-history', blocks });
    assert.equal(tile.tile, 'test');
    assert.equal(tile.result.computeEngine, 'cpu');
    assert.equal(tile.result.columns, 8);
    assert.equal(tile.result.magnitude.length, 24);
    assert.ok(tile.result.phase instanceof Float64Array);
    assert.deepEqual((await run({ kind: 'wavelet-history', blocks }))[0], tile);
    await assert.rejects(run({ kind: 'wavelet-history', blocks: [{ ...blocks[0], pcmRead: { first: 1, end: 17 } }] }),
        { code: 'wavelet-input-stale' });
});

test('Node legacy wavelet rebuilds delta windows and emits the binary result', async t => {
    const { runWavelet } = backend(t);
    const bytes = values => Buffer.from(Float64Array.from(values).buffer);
    const signal = Array.from({ length: 36 }, (_, i) => Math.sin(i * Math.PI / 3));
    const settings = { rate: 32, frequencyRows: 4, magnitudeOnly: true };
    await runWavelet({ ...settings, windowStream: 'stream', inputFirst: 0, inputEnd: 32, payloadFirst: 0 },
        bytes(signal.slice(0, 32)));
    const delta = await runWavelet({ ...settings, windowStream: 'stream', inputFirst: 4, inputEnd: 36, payloadFirst: 32 },
        bytes(signal.slice(32)));
    const full = await runWavelet(settings, bytes(signal.slice(4)));
    assert.deepEqual(delta.meta.lengths, [32, 1024, 0, 128]);
    assert.equal(delta.meta.engine, 'cpu');
    assert.deepEqual(delta.payload, full.payload);
});

test('Node exports match legacy numeric and synchronized text formats', async t => {
    const { run } = backend(t);
    assert.equal(await run({ kind: 'numeric-text-export', rows: 2, channels: [0, 9],
        times: Float64Array.of(0, NaN), legacyTimes: { 1: 'old time' }, markers: true,
        values: Float64Array.of(1.5, NaN, -0, Infinity) }),
    '[1970-01-01T00:00:00.000Z] RX CH00001=1.5  CH00010=\r\n[old time] RX CH00001=0  CH00010=\r\n');
    assert.equal(await run({ kind: 'synchronized-csv-export', rows: 1, channels: 1, start: 11,
        values: Float64Array.of(3), provenanceWidth: 2, provenance: ['missing', 'Device, Port'] }),
    '11,3,missing,"Device, Port"\r\n');
});

test('Node worker pool releases all outstanding jobs when the session resets', async t => {
    const { run, clear } = backend(t, { workers: 2 });
    const values = Float64Array.from({ length: 8192 }, (_, index) => Math.sin(index / 10));
    const pending = Promise.allSettled([run({ kind: 'fft', values }), run({ kind: 'fft', values }),
        run({ kind: 'spectrogram-open', sourceKey: 'stream', windowPoints: 4, sampleRate: 16 })]);
    await clear();
    const settled = await pending;
    assert.deepEqual(settled.map(item => item.reason?.code), Array(3).fill('backend-kernel-reset'));
    assert.equal((await run({ kind: 'fft', windowType: 'rectangular', values: Float64Array.of(1, 0, -1, 0) })).dominantBin, 1);
});

test('Node FFT completes independently of a queued wavelet job', async t => {
    const { run, getEngine } = backend(t, { workers: 3 });
    const fft = { kind: 'fft', windowType: 'rectangular', values: Float64Array.of(1, 0, -1, 0) };
    await Promise.all([run(fft), getEngine()]);
    const values = Float64Array.from({ length: 16384 }, (_, index) => Math.sin(index / 10));
    const wavelet = run({ kind: 'wavelet', basis: 'morlet', rate: 16384, values, frequencyRows: 256 });
    // Give the capture-reference check a turn before sending a lightweight task.
    await Promise.resolve();
    const spectrum = run(fft);
    assert.equal((await Promise.race([wavelet, spectrum])).dominantBin, 1);
    await wavelet;
});

test('Node history analysis treats a null calibration slot as the identity', async t => {
    const { run } = backend(t);
    const calibration = [null, { gainEnabled: true, gain: -2, offsetEnabled: true, offset: 2 }];
    const values = Float64Array.of(4, -1, 4.5, -.75, NaN, -1.3);
    assert.deepEqual(await run({ kind: 'monitor-search', orders: BigInt64Array.of(99n, 101n, 105n),
        start: 20, firstOwned: 1, channels: [52, 7], values,
        search: { kind: 'number', value: 4, tolerance: .5, channelSettings: calibration } }), [
        { startOrder: 101, endOrder: 101, startFrame: 21, endFrame: 21, channel: 52 },
        { startOrder: 101, endOrder: 101, startFrame: 21, endFrame: 21, channel: 7 }
    ]);
    assert.equal(await run({ kind: 'csv-export', rows: 3, start: 20, values, channelSettings: calibration }),
        '20,4,4\r\n21,4.5,3.5\r\n22,,4.6\r\n');
});

test('Node STFT removes DC without rounding away samples on a large offset', async t => {
    const { run } = backend(t);
    const { subscriptionId } = await run({ kind: 'spectrogram-open', sourceKey: 'offset', windowPoints: 4,
        sampleRate: 16, windowType: 'rectangular', removeDc: true });
    const values = Float64Array.of(1e16, 1e16 + 2, 1e16 + 4, 1e16 + 6);
    const { columns: [column] } = await run({ kind: 'spectrogram-read', subscriptionId, first: 0, values });
    assert.equal(column.magnitude[0], 0);
    assert.ok(Math.abs(column.magnitude[1] - Math.sqrt(8)) < 1e-6);
});

test('Node Welch anchors direct and workspace spectra at the newest sample of each run', async t => {
    const { pairSpectrum } = require('../pairSpectrum');
    const { run } = backend(t);
    const x = Float64Array.from({ length: 5000 }, (_, i) => Math.sin(i / 7));
    const y = Float64Array.from(x, (value, i) => value * (i < 4620 ? 1 : -2));
    const options = { fftSize: 2048, fftOverlap: 50, gainUnit: 'ratio' };
    const anchored = starts => pairSpectrum(starts.map(start => ({
        x: x.subarray(start, start + 2048), y: y.subarray(start, start + 2048)
    })), options);
    const direct = await run({ kind: 'pairSpectrum', segments: [{ x, y }], options });
    assert.deepEqual(direct, anchored([904, 1928, 2952]));

    const snapshot = values => ({
        head: 0, length: values.length, segments: [{ first: 0, time: 0, step: 1 }],
        method: 'nearest', expiry: 1, waitMs: 0,
        events: Array.from(values, (value, i) => ({
            timestamp: i, traceTime: i, value, sealedThrough: -Infinity, origin: { breakBefore: i === 2050 }
        }))
    });
    const result = await run({ kind: 'pairSpectrum', workspacePair: [snapshot(x), snapshot(y)], options, rate: 1000 });
    assert.deepEqual([result.recovered, result.samples, result.fftSize, result.rate, result.blocks], [0, 5000, 2048, 1000, 2]);
    assert.deepEqual(result, { recovered: 0, samples: 5000, fftSize: 2048, rate: 1000, ...anchored([2, 2952]) });

    for (const input of [{ segments: [{ x, y }] }, { workspacePair: [snapshot(x), snapshot(y)] }]) {
        const { spectrumTiming, ...profiled } = await run({ kind: 'pairSpectrum', ...input, options, rate: 1000,
            profileSpectrum: true });
        assert.deepEqual(profiled, input.workspacePair ? result : direct);
        assert.ok(spectrumTiming?.fftMs >= 0);
        assert.ok(spectrumTiming?.fftFinishedAtMs > 0);
        if (input.workspacePair) assert.ok(spectrumTiming?.pairingMs >= 0);
    }
});
