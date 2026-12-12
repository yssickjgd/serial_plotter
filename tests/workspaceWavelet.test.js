const test = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceWaveletBackend } = require('../workspaceWavelet');
const { WaveletWindow } = require('../waveletPlot');
const { AnalysisPlot } = require('../analysisPlot');
const { StftStreamView } = require('../spectrogramPlot');
const { waveletResolutionGrid } = require('../wavelet');
const { FrameBuffer } = require('../frameBuffer');

const base = { basis: 'morlet', frequencyScale: 'log', edgeExtension: 'mirror', first: 0, last: 65535,
    visibleLength: 65536, visibleStart: 256, rate: 48000 };

function response(task) {
    const grid = waveletResolutionGrid(task);
    const count = grid.rows * grid.columns;
    return { hop: grid.hop, columns: grid.columns, frequencies: new Float64Array(grid.rows),
        magnitude: new Float64Array(count).fill(.25), phase: new Float64Array(count),
        reference: new Uint8Array(count), runs: [], peak: .25,
        streaming: { rows: 44, reused: 1200, computed: 25 } };
}

test('workspace worker transfers new samples and retains the original input for exact export', async () => {
    const messages = [];
    const worker = {
        postMessage(message, transfer) {
            messages.push(structuredClone(message, { transfer }));
        },
        terminate() {}
    };
    const backend = new WorkspaceWaveletBackend(() => worker);
    const task = { ...base, liveBlocks: { key: 'pcm/0', first: 5000 }, values: new Float64Array(65792) };
    const solve = async input => {
        const waiting = backend.run(input);
        worker.onmessage({ data: { id: messages.at(-1).id, ok: true, result: response(input) } });
        return waiting;
    };
    const first = await solve(task);
    assert.equal(task.values.length, 65792);
    assert.equal(first.engine, 'v2');
    assert.equal(first.fullColumns, first.columns);
    assert.equal(first.fullRows, first.frequencies.length);
    assert.equal(first.minMagnitude, .25);
    assert.ok(first.highBandStart > 0 && first.highBandStart < task.rate / 2);
    const later = { ...task, liveBlocks: { ...task.liveBlocks, first: 6024 }, values: new Float64Array(task.values.length) };
    await solve(later);
    assert.equal(messages[0].window.values.length, 65792);
    assert.equal(messages[1].window.values.length, 1024);
    assert.equal(messages[1].window.payloadFirst, messages[0].window.end);
    assert.equal(messages[1].window.first, 6280);
    await solve({ ...later, removeDc: true, liveBlocks: { ...later.liveBlocks, first: 7048 } });
    assert.equal(messages[2].window.values.length, 65792);
    assert.equal(messages[2].window.removeDc, true);
    assert.notEqual(messages[2].streamRevision, messages[1].streamRevision);
    await solve({ ...later, liveBlocks: { key: 'pcm/1', first: 0 } });
    assert.equal(messages[3].window.values.length, 65792);
    backend.releaseStream('pcm');
    assert.equal(backend.previous, null);
    assert.equal(backend.worker, null);
});

test('workspace streaming passes the actual target-band centers and separates band revisions', async () => {
    let posted;
    const worker = { postMessage(message) { posted = message; }, terminate() {} };
    const backend = new WorkspaceWaveletBackend(() => worker);
    const task = { ...base, liveBlocks: { key: 'pcm/0', first: 5000 }, values: new Float64Array(65792) };
    const calculate = async input => {
        const pending = backend.run(input);
        const grid = waveletResolutionGrid(input);
        const centers = Float64Array.from({ length: grid.rows }, (_, i) => grid.frequencyAt(i));
        assert.deepEqual(posted.window.frequencyCenters, centers);
        worker.onmessage({ data: { id: posted.id, ok: true, result: { ...response(input), frequencies: centers } } });
        const result = await pending;
        assert.deepEqual(result.frequencyBand, grid.frequencyBand);
        return posted.streamRevision;
    };
    const first = await calculate({ ...task, frequencyBand: [500, 2000] });
    const second = await calculate({ ...task, frequencyBand: [600, 2500] });
    assert.notEqual(first, second);
});

test('original wavelet window uses V2 for live PCM and keeps exact export and paused history', async t => {
    const legacy = [], dispatched = [];
    const pool = { available: true, async runTask(task) { legacy.push(task); return response(task); } };
    const backend = { available: true, async run(task) {
        dispatched.push(task);
        return { ...response(task), engine: 'v2', incremental: { rows: 44 } };
    } };
    const view = new WaveletWindow(pool, () => {}, undefined, backend);
    t.after(() => view.clear());
    const frames = { length: 65792, head: 0, generation: 1, version: 1, rawChannelCount: 1, channelCount: 1,
        copyChannel: (_channel, start, end) => new Float64Array(end - start) };
    const clock = index => ({ time: index / 48000, rate: 48000, pcm: true });
    const settings = { ...base, channel: 0, viewMode: 'magnitude' };
    const update = (paused, options = settings) => view.update(frames, 256, frames.length, clock, options, null, paused);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    update(false);
    await settle();
    assert.equal(dispatched.length, 1);
    assert.equal(view.snapshot.result.engine, 'v2');
    assert.equal(view.snapshot.viewOrdinal, frames.length - 1);
    await view.snapshotForExport(view.snapshot);
    assert.equal(legacy[0].liveBlocks, undefined);
    assert.equal(legacy[0].values, dispatched[0].values);
    update(true);
    await settle();
    assert.equal(legacy.length, 2);
    assert.equal(dispatched.length, 1);
    update(false, { ...settings, timeColumns: 450 });
    await settle();
    assert.equal(legacy.length, 3);
    view.clear();
    assert.equal(view.snapshot, null);
    update(false);
    await settle();
    assert.notEqual(dispatched[0].liveBlocks.key, dispatched[1].liveBlocks.key);
});

test('live Morlet phase and linear frequency rows use the V2 Worker', async t => {
    const dispatched = [];
    const pool = { available: true, async runTask() { assert.fail('supported PCM layouts must use V2'); } };
    const backend = { available: true, async run(task) {
        dispatched.push(task);
        return { ...response(task), engine: 'v2' };
    } };
    const view = new WaveletWindow(pool, () => {}, undefined, backend);
    t.after(() => view.clear());
    const frames = { length: 65792, generation: 1, version: 1, rawChannelCount: 1, channelCount: 1,
        copyChannel: (_channel, start, end) => new Float64Array(end - start) };
    const clock = index => ({ time: index / 48000, rate: 48000, pcm: true });
    view.update(frames, 256, frames.length, clock, { ...base, channel: 0, viewMode: 'phase', frequencyScale: 'linear', frequencyRows: 72 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].frequencyScale, 'linear');
    assert.equal(dispatched[0].frequencyRows, 72);
    assert.equal(view.snapshot.result.engine, 'v2');
});

test('worker failure falls back without detaching samples or retaining a pending request', async () => {
    const worker = { postMessage() {}, terminate() { this.terminated = true; } };
    const backend = new WorkspaceWaveletBackend(() => worker);
    const values = new Float64Array(65792);
    const task = { ...base, liveBlocks: { key: 'pcm', first: 0 }, values };
    const pending = backend.run(task);
    worker.onerror();
    assert.equal(await pending, null);
    assert.equal(backend.available, false);
    assert.equal(worker.terminated, true);
    assert.equal(values.length, 65792);
    assert.equal(await backend.run(task), null);
});

test('clearing an in-flight transform ignores its late result and starts a fresh stream', async () => {
    const workers = [];
    const backend = new WorkspaceWaveletBackend(() => {
        const worker = { postMessage(message) { this.message = message; }, terminate() { this.terminated = true; } };
        workers.push(worker);
        return worker;
    });
    const task = { ...base, liveBlocks: { key: '1/pcm', first: 0 }, values: new Float64Array(65792) };
    const controller = new AbortController();
    const first = backend.run(task, { signal: controller.signal });
    controller.abort();
    assert.equal(await first, null);
    assert.equal(workers[0].terminated, true);
    assert.equal(backend.available, true);
    const second = backend.run({ ...task, liveBlocks: { key: '2/pcm', first: 0 } });
    const reply = worker => worker.onmessage({ data: { id: worker.message.id, ok: true, result: response(task) } });
    reply(workers[0]);
    assert.equal(backend.job.id, workers[1].message.id);
    assert.equal(workers[1].message.window.values.length, task.values.length);
    reply(workers[1]);
    assert.equal((await second).engine, 'v2');
});

test('visible STFT can start new columns while a paint is pending', () => {
    let scheduled = 0;
    const view = { visible: true, pending: 1, wavelet: {}, spectrogram: {}, showingStft: true,
        scheduleWaveletAnalysis() { scheduled++; } };
    const invalidate = () => AnalysisPlot.prototype.invalidateData.call(view);
    invalidate();
    assert.equal(scheduled, 1);
    assert.equal(view.pending, 1);
    view.spectrogram.request = {};
    invalidate();
    delete view.spectrogram.request;
    view.showingStft = false;
    view.wavelet.request = {};
    invalidate();
    view.showingStft = true;
    view.visible = false;
    invalidate();
    assert.equal(scheduled, 1);
});

test('latency monitoring identifies a received STFT column before its first paint', () => {
    const spectrogram = new StftStreamView();
    spectrogram.following = true;
    spectrogram.requestedWindow = { eligibleColumnEnd: 256 };
    spectrogram.stream = { windowPoints: 64, liveRequest: {}, key: 'private-stft-stream-key' };
    const view = { type: 'wavelet', visible: true, viewport: {}, wavelet: {}, spectrogram, showingStft: true,
        settings: { viewMode: 'spectrogram' }, frames: { length: 256 },
        latencyReady: AnalysisPlot.prototype.latencyReady, latencyPaint: [{ id: 'stft', position: 224, at: 80 }] };
    const progress = () => AnalysisPlot.prototype.latencyProgress.call(view);
    assert.equal(progress().mode, 'spectrogram');
    assert.equal(progress().revision, spectrogram.stream.key);
    assert.equal(progress().status, 'analysis');
    assert.equal(progress().tracks[0].ready, undefined);
    spectrogram.stream.liveRequest = null;
    spectrogram.stream.liveColumn = { first: 192, readyAt: 100, magnitude: Float32Array.of(1) };
    assert.deepEqual(progress().tracks[0], { id: 'stft', eligible: 256, ready: 256, readyAt: 100,
        painted: 224, paintedAt: undefined, paintedReadyAt: 80 });
    spectrogram.stream.liveColumn.magnitude[0] = NaN;
    assert.equal(progress().tracks[0].ready, undefined);
});

test('live STFT submits once before the next painting turn and can cancel a queued submission', async () => {
    let submitted = 0;
    const view = { visible: true, viewport: {}, wavelet: {}, spectrogram: {}, showingStft: true,
        waveletAnalysisDirty: true, windowPoints: 64, analysisEndIndex: () => 255,
        invalidateData: () => {}, analyseWavelet: AnalysisPlot.prototype.analyseWavelet, updateWavelet(first, end) {
            assert.deepEqual([first, end], [192, 256]);
            submitted++;
        } };
    const schedule = () => AnalysisPlot.prototype.scheduleWaveletAnalysis.call(view);
    const cancel = () => AnalysisPlot.prototype.cancelWaveletAnalysis.call(view);
    schedule(); schedule();
    await Promise.resolve();
    assert.equal(submitted, 1);
    view.waveletAnalysisDirty = true;
    schedule(); cancel();
    await Promise.resolve();
    assert.equal(submitted, 1);
});

test('live PCM reads only newly retained samples and an earlier exact export survives ring overwrite', async t => {
    const messages = [], exports = [];
    const worker = { postMessage(message, transfer) { messages.push(structuredClone(message, { transfer })); }, terminate() {} };
    const backend = new WorkspaceWaveletBackend(() => worker);
    const pool = { available: true, async runTask(task) { exports.push(task.values); return response(task); } };
    const view = new WaveletWindow(pool, () => {}, undefined, backend);
    t.after(() => view.clear());
    const frameLimit = 70000;
    const frames = new FrameBuffer(1, frameLimit);
    frames.rawChannelCount = 1;
    let tail = 0, samplesRead = 0;
    const append = count => {
        frames.appendAudio([Float32Array.from({ length: count }, (_, index) => tail + index)],
            tail / 48, 1 / 48, tail);
        tail += count;
    };
    const copy = frames.copyChannel.bind(frames);
    frames.copyChannel = (channel, start, end) => {
        samplesRead += end - start;
        return copy(channel, start, end);
    };
    const settings = { ...base, channel: 0, viewMode: 'magnitude' };
    const analyze = async () => {
        view.update(frames, frames.length - base.visibleLength, frames.length,
            index => ({ time: frames.frameOrdinalAt(index) / 48000, rate: 48000, pcm: true }), settings);
        const msg = messages.at(-1);
        worker.onmessage({ data: { id: msg.id, ok: true, result: response(base) } });
        await new Promise(resolve => setImmediate(resolve));
    };
    append(65792);
    await analyze();
    const first = view.snapshot;
    assert.equal(samplesRead, 65792);
    samplesRead = 0;
    append(1024);
    await analyze();
    assert.equal(samplesRead, 1024, 'unchanged PCM blocks must stay out of the main-thread copy');
    assert.equal(messages.at(-1).window.values.length, 1024);
    append(frameLimit);
    await view.snapshotForExport(first);
    assert.equal(samplesRead, 1024, 'exact export uses pinned inputs even after their acquisition slots are overwritten');
    assert.equal(exports[0].length, 65792);
    assert.equal(exports[0][0], 0);
    assert.equal(exports[0].at(-1), 65791);
});

test('workspace sends DC removal to streaming Worker and retains whole-window fallback', async t => {
    const messages = [], fallback = [];
    const workers = [];
    const backend = new WorkspaceWaveletBackend(() => {
        const worker = { postMessage(message) { messages.push(message); }, terminate() {} };
        workers.push(worker);
        return worker;
    });
    const pool = { available: true, async runTask(task) { fallback.push(task); return response(task); } };
    const view = new WaveletWindow(pool, () => {}, undefined, backend);
    t.after(() => view.clear());
    const frames = { length: 65792, head: 0, generation: 1, version: 1, rawChannelCount: 1, channelCount: 1,
        copyChannel: (_channel, start, end) => new Float64Array(end - start) };
    const clock = index => ({ time: index / 48000, rate: 48000, pcm: true });
    const settings = { ...base, channel: 0, viewMode: 'magnitude', removeDc: true };
    view.update(frames, 256, frames.length, clock, settings);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].window.removeDc, true);
    workers[0].onerror();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].removeDc, true);
    assert.equal(fallback[0].liveBlocks, undefined);
});
