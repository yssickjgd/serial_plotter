const test = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceWaveletBackend } = require('../workspaceWavelet');
const { WaveletWindow } = require('../waveletPlot');
const { AnalysisPlot } = require('../analysisPlot');
const { waveletResolutionGrid } = require('../wavelet');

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
    await solve({ ...later, liveBlocks: { key: 'pcm/1', first: 0 } });
    assert.equal(messages[2].window.values.length, 65792);
    backend.releaseStream('pcm');
    assert.equal(backend.previous, null);
    assert.equal(backend.worker, null);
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
    update(false, { ...settings, frequencyScale: 'linear' });
    await settle();
    assert.equal(legacy.length, 3);
    view.clear();
    assert.equal(view.snapshot, null);
    update(false);
    await settle();
    assert.notEqual(dispatched[0].liveBlocks.key, dispatched[1].liveBlocks.key);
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

test('a visible live V2 window can start analysis while a paint is pending', () => {
    let scheduled = 0;
    const view = { visible: true, pending: 1, wavelet: { backend: { available: true },
        snapshot: { result: { engine: 'v2' } } }, scheduleWaveletAnalysis() { scheduled++; } };
    const invalidate = () => AnalysisPlot.prototype.invalidateData.call(view);
    invalidate();
    assert.equal(scheduled, 1);
    assert.equal(view.pending, 1);
    view.wavelet.request = {};
    invalidate();
    delete view.wavelet.request;
    view.isPaused = true;
    invalidate();
    view.isPaused = false;
    view.visible = false;
    invalidate();
    assert.equal(scheduled, 1);
});
