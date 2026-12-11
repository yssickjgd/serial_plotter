const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameBuffer } = require('../frameBuffer');
const { WaveletWindow, heatmapColorScale, waveletCell } = require('../waveletPlot');
const { createWaveletProcessor } = require('../wavelet');

const source = count => {
    const frames = new FrameBuffer(1, count);
    for (let i = 0; i < count; i++) frames.append([Math.cos(i / 10)], undefined, '', i + 1, i);
    return frames;
};
const clock = i => ({ time: i / 1000, rate: 1000 });
const base = { channel: 0, basis: 'morlet' };

test('a fixed Y range limits calculated wavelet rows and zoom only changes the viewport', t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const { AnalysisPlot } = require('../analysisPlot');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const view = new AnalysisPlot(f.document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
        'wavelet', source(512), { ...base, frequencyRows: 4, yAuto: false, yMin: 60, yMax: 220 }, 256, clock);
    t.after(() => view.dispose());
    view.setPaused(true);
    view.renderNow();
    const { result } = view.wavelet.snapshot;
    assert.equal(result.frequencies[0], 60);
    assert.equal(result.frequencies.at(-1), 220);
    view.zoom = { y: [100, 185] };
    view.renderNow();
    assert.equal(view.wavelet.snapshot.result, result);
    view.setSettings({ ...view.settings, yMin: 600, yMax: 850 });
    view.renderNow();
    assert.equal(view.waveletDrawSnapshot, null);
    assert.match(view.wavelet.message, /超出可分析频带/);
});

test('STFT and paused wavelet wheel previews keep cached coefficients and defer viewport computation', t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const { AnalysisPlot } = require('../analysisPlot');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    let now = 0, id = 0;
    const queued = new Map();
    Object.assign(f.window, {
        performance: { now: () => now },
        requestAnimationFrame: callback => { queued.set(++id, callback); return id; },
        cancelAnimationFrame: id => queued.delete(id)
    });
    const advance = time => {
        now = time;
        const callbacks = [...queued.values()];
        queued.clear();
        callbacks.forEach(callback => callback(time));
    };
    for (const paused of [false, true]) {
        const svg = f.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const view = new AnalysisPlot(svg, 'wavelet', source(512),
            { ...base, stftWindowPoints: 64, frequencyRows: 4, yAuto: false, yMin: 60, yMax: 220 }, 256, clock);
        t.after(() => view.dispose());
        view.setPaused(paused);
        view.renderNow();
        assert.equal(view.showingStft, !paused);
        const cache = view.heatmap.snapshot;
        const [first, last] = view.range;
        let calls = 0;
        const update = view.updateWavelet.bind(view);
        view.updateWavelet = (...args) => { calls++; return update(...args); };
        const { left, right, top, bottom } = view.area;
        svg.dispatchEvent({ type: 'wheel', clientX: (left + right) / 2, clientY: (top + bottom) / 2, deltaY: -1 });
        advance(now + 32);
        view.renderNow();
        assert.ok(view.range[1] - view.range[0] < last - first);
        assert.equal(view.heatmap.snapshot, cache);
        assert.equal(calls, 0);
        advance(now + 168);
        view.renderNow();
        assert.equal(calls, 1);
        view.dispose();
    }
});

test('wavelet calculation and time resolution stay bounded within a longer presentation and historical selection', t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const { AnalysisPlot } = require('../analysisPlot');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const frames = source(512);
    const svg = f.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const settings = { ...base, computeWindowPoints: 96, timeColumns: 128, frequencyRows: 4 };
    const view = new AnalysisPlot(svg, 'wavelet', frames, settings, 256, clock);
    t.after(() => view.dispose());
    view.setPaused(true);
    view.renderNow();
    assert.equal(view.wavelet.snapshot.windowCount, 96);
    assert.equal(view.wavelet.snapshot.result.fullColumns, 96);
    assert.ok(Math.abs(view.range[0] - .256) < 1e-12);
    assert.ok(Math.abs(view.wavelet.snapshot.t0 - .416) < 1e-12);
    view.zoom = { x: [.12, .3] };
    view.renderNow();
    assert.equal(view.wavelet.snapshot.windowCount, 96);
    assert.ok(Math.abs(view.range[0] - .12) < 1e-12);
    assert.ok(Math.abs(view.range[1] - .3) < 1e-12);
    assert.ok(view.exportSvg().includes('svg'));
    view.zoom = { x: [.25, .28] };
    view.setSettings({ ...view.settings, computeWindowPoints: 64 });
    view.renderNow();
    assert.equal(view.wavelet.snapshot.windowCount, 64);
    assert.equal(view.wavelet.snapshot.result.fullColumns, 64);
});

test('1024-point transforms backfill a five-second PCM view and reuse already-computed columns', async t => {
    const rate = 48000, count = rate * 5;
    const frames = new FrameBuffer(1, count + 12000);
    const pcmClock = index => ({ time: index / rate, rate, pcm: true });
    const sample = i => Math.sin(2 * Math.PI * 1024 * i / rate);
    for (let i = 0; i < count; i++) frames.append([sample(i)], undefined, '', i + 1, i * 1000 / rate);
    frames.rawSignalCount = 1;
    frames.waveletCaptureReads = [{ stream: 'mic', epoch: 1, kind: 'pcm', offset: 0, first: 0, end: count }];
    let requests = 0, computed = 0;
    const backend = { state: 'bound', session: 'bound', supportsAnalysis: task => task.kind === 'wavelet-history',
        runAnalysis: async ({ kind, blocks }) => {
            assert.equal(kind, 'wavelet-history');
            requests++;
            return blocks.map(({ tile, task, pcmRead }) => {
                assert.ok(pcmRead, 'backend receives a capture range instead of copied samples');
                assert.equal(task.values, undefined);
                assert.equal(pcmRead.end - pcmRead.first, 1024);
                computed++;
                const values = Float64Array.from({ length: 1024 }, (_, i) => {
                    const ordinal = pcmRead.first + i;
                    return ordinal >= pcmRead.clipFirst && ordinal < pcmRead.clipEnd ? sample(ordinal) : NaN;
                });
                const processor = createWaveletProcessor({ ...task, values });
                processor.step(Infinity);
                return { tile, result: processor.result() };
            });
        } };
    const view = new WaveletWindow({ backend, runTask() { assert.fail('bound history should run via the backend'); } }, () => {});
    t.after(() => view.clear());
    const run = () => view.update(frames, 0, frames.length, pcmClock, { ...base, computeWindowPoints: 1024,
        yAuto: false, yMin: 500, yMax: 2000, frequencyRows: 4, timeColumns: 48 }, null, false,
    { windowPoints: count, presentationSeconds: 5 });
    const fill = async () => {
        for (let i = 0; i < 20; i++) {
            run();
            if (!view.request) return;
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(view.error, '');
        }
        assert.fail('wavelet history still backfilling');
    };
    await fill();
    assert.ok(requests > 1);
    assert.ok(view.snapshot.coverage[1] - view.snapshot.coverage[0] > 4.999);
    for (const time of [.15, 1, 2.5, 4.9]) assert.ok(Number.isFinite(waveletCell(view.snapshot, time, 1024)?.magnitude));
    const before = computed;
    for (let i = count; i < count + 5000; i++) frames.append([sample(i)], undefined, '', i + 1, i * 1000 / rate);
    frames.waveletCaptureReads[0].end = count + 5000;
    await fill();
    assert.ok(computed - before <= 3);
    assert.ok(view.snapshot.lastTime > 5.1);
});

test('history rereads an evicted capture range without shifting the retained samples', async t => {
    const frames = new FrameBuffer(1, 40);
    const append = i => frames.append([i], undefined, '', i + 1, i);
    for (let i = 0; i < 40; i++) append(i);
    frames.waveletCaptureReads = [{ stream: 'mic', epoch: 1, kind: 'pcm', offset: 0, first: 0, end: 40 }];
    let reject, fallback;
    const backend = { state: 'bound', session: 'bound', supportsAnalysis: () => true,
        runAnalysis: ({ blocks }) => {
            if (!reject) return new Promise((_, fail) => { reject = fail; });
            fallback = blocks;
            return [];
        } };
    const view = new WaveletWindow({ backend }, () => {});
    t.after(() => view.clear());
    view.updateTiles(frames, null, { ...base, yAuto: true },
        { ...base, rate: 1000, visibleLength: 16, frequencyRows: 3, timeStride: 2 }, {},
        { first: 0, end: 16, from: 0, until: 40, anchor: 0, anchorTime: 0, displayPoints: 40 });
    await Promise.resolve();
    assert.ok(reject);
    for (let i = 40; i < 45; i++) append(i);
    reject(Object.assign(new Error('evicted'), { code: 'wavelet-input-stale' }));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(fallback?.length);
    for (const block of fallback) {
        const tile = view.tileHistory.tiles.get(Number(block.tile));
        assert.equal(tile, undefined, 'no result was returned by the fake backend');
        assert.equal(block.task.values.length, 16);
        const actual = block.task.values.filter(Number.isFinite);
        assert.ok(actual.every(sample => sample >= 5));
        if (actual[0] === 5) {
            const offset = block.task.values.findIndex(Number.isFinite);
            assert.ok(offset > 0, 'padding stays before the oldest retained sample');
        }
    }
});

test('a paused wavelet history batch retries on backend reconnection', async t => {
    const frames = source(300);
    let attempts = 0;
    const backend = { state: 'bound', session: 'owner', supportsAnalysis: () => true,
        async runAnalysis({ blocks }) {
            if (++attempts === 1) throw new Error('disconnected while computing');
            return blocks.map(({ tile, task }) => {
                const processor = createWaveletProcessor(task);
                processor.step(Infinity);
                return { tile, result: processor.result() };
            });
        } };
    const view = new WaveletWindow({ backend }, () => {});
    t.after(() => view.clear());
    const grid = { ...base, rate: 1000, visibleLength: 64, frequencyRows: 3, timeStride: 8 };
    const window = { first: 100, end: 225, from: 0, until: 300, anchor: 0, anchorTime: 0, displayPoints: 125 };
    const draw = () => view.updateTiles(frames, null, base, grid, {}, window);
    draw();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(view.error, /disconnected/);
    view.cancel();
    draw();
    await new Promise(resolve => setImmediate(resolve));
    draw();
    assert.equal(attempts, 2);
    assert.equal(view.error, '');
    assert.ok(view.snapshot.result.magnitude.some(Number.isFinite));
});

test('unbound wavelet history draws subcell zooms from the fixed sample grid', async t => {
    const frames = source(1200), view = new WaveletWindow(null, () => {});
    t.after(() => view.clear());
    const grid = { ...base, rate: 1000, visibleLength: 64, frequencyRows: 3, timeStride: 16 };
    const position = { zoom: true, selection: [.103, .107] };
    const span = { first: 103, end: 108, from: 0, until: 1200, anchor: 0, anchorTime: 0, displayPoints: 1000 };
    view.updateTiles(frames, null, base, grid, position, span);
    await new Promise(resolve => setImmediate(resolve));
    view.updateTiles(frames, null, base, grid, position, span);
    assert.equal(view.snapshot.result.columns, 2);
    assert.ok(Number.isFinite(waveletCell(view.snapshot, .104, view.snapshot.result.frequencies[1])?.magnitude));
});

test('wavelet views share pending coefficients only for identical source windows and cancel independently', async t => {
    const queued = [], pool = { runTask(task, { signal }) {
        return new Promise(resolve => queued.push({ task, signal, resolve }));
    } };
    const frames = source(256);
    const reads = t.mock.method(frames, 'copyChannel');
    const views = Array.from({ length: 5 }, () => new WaveletWindow(pool, () => {}));
    t.after(() => views.forEach(view => view.clear()));
    const update = (view, data, options) => view.update(data, 0, data.length, clock, { ...base, ...options }, null, true);
    update(views[0], frames, { viewMode: 'magnitude' });
    assert.equal(queued[0].task.needMagnitudes, false);
    update(views[1], frames, { viewMode: 'phase' });
    assert.equal(queued.length, 1);
    assert.equal(queued[0].task.phaseSummary, true, 'a phase subscriber needs the weak-coefficient visibility mask');
    assert.equal(queued[0].task.needMagnitudes, false, 'a full phase view can use the mask without reading every amplitude');
    assert.equal(reads.mock.callCount(), 1);
    update(views[2], frames, { frequencyScale: 'linear' });
    update(views[3], source(256), {});
    update(views[4], frames, { edgeExtension: 'zero' });
    assert.equal(queued.length, 4);
    assert.equal(queued[0].task.edgeExtension, 'mirror');
    assert.equal(queued[3].task.edgeExtension, 'zero', 'different boundary values require their own coefficients');
    views[0].clear();
    assert.equal(queued[0].signal.aborted, false);
    views[2].clear();
    assert.equal(queued[1].signal.aborted, true);
    const proc = createWaveletProcessor(queued[0].task);
    proc.step(Infinity);
    queued[0].resolve(proc.result());
    await Promise.resolve();
    assert.equal(views[1].snapshot.result, proc.result());
    assert.equal(views[0].snapshot, null);
});

test('scrolling a full wavelet window between samples still requests a complete GPU-compatible phase grid', t => {
    const queued = [], frames = source(10000);
    const window = new WaveletWindow({runTask(task) {
        queued.push(task);
        return new Promise(() => {});
    }}, () => {});
    t.after(() => window.clear());
    const options = { ...base, viewMode:'phase', frequencyRows:192, timeColumns:5000 };
    window.update(frames, 5000, frames.length, clock, options, [2.5004,7.4994], false);
    assert.equal(queued[0].visibleLength,5000);
    assert.deepEqual([queued[0].first,queued[0].last],[0,4999]);
    assert.equal(queued[0].needMagnitudes,false);
    assert.equal(queued[0].phaseSummary,true);
    window.cancel();
    window.update(frames, 5000, frames.length, clock, options, [2.5,6.5], false);
    assert.equal(queued[1].needMagnitudes,true,'a narrower viewport still needs its own color scale');
});

test('an underfilled window can use GPU rows when the requested columns resolve to one per sample', t => {
    const { rowCount } = require('../waveletGpu');
    const { waveletResolutionGrid } = require('../wavelet');
    const original = Object.getOwnPropertyDescriptor(navigator,'gpu');
    Object.defineProperty(navigator,'gpu',{configurable:true,value:{}});
    t.after(() => {
        if (original) Object.defineProperty(navigator,'gpu',original);
        else delete navigator.gpu;
    });
    const task = { ...base, rate:1000, values:new Float64Array(4350), visibleLength:4350, frequencyRows:192,
        first:0, last:4349, timeColumns:5000 };
    assert.ok(rowCount({},task,waveletResolutionGrid(task),4)>0);
    const cropped = { ...task, last:task.last-1 };
    assert.equal(rowCount({},cropped,waveletResolutionGrid(cropped),4),0);
});

test('a superseded full-width scroll can keep workers warm without publishing the old result', async t => {
    let resolveWork, signal, redraws = 0;
    const window = new WaveletWindow({runTask(task, options) {
        signal = options.signal;
        return new Promise(resolve => { resolveWork = resolve; });
    }}, () => { redraws++; });
    t.after(() => window.clear());
    const frames = source(512);
    window.update(frames,0,frames.length,clock,base,null,false);
    window.discardPending();
    assert.equal(signal.aborted,false);
    resolveWork({});
    await Promise.resolve();
    assert.equal(window.snapshot,null);
    assert.equal(window.request,null);
    assert.equal(redraws,1);
});

test('returning from a crop reuses the retained full wavelet window until the underlying data changes', () => {
    const frames = source(256), job = new WaveletWindow(null, () => {});
    const update = zoom => job.update(frames, 0, frames.length, clock, base, zoom, true);
    update(null);
    const original = job.snapshot.result;
    update([.1, .15]);
    assert.notEqual(job.snapshot.result, original);
    update(null);
    assert.equal(job.snapshot.result, original);
    frames.append([10], undefined, '', 257, 256);
    update(null);
    assert.notEqual(job.snapshot.result, original);
});

test('resetting the wavelet widget restores the full grid and publishes its automatic column count', t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const { source, view } = f.app.widgets.create({ type: 'wavelet', settings: {
        viewMode: 'magnitude', freezeXOnZoom: true, frequencyRows: 3
    } });
    view.wavelet.pool = null;
    view.setPaused(true);
    source.sampleRate.rate = 1000;
    for (let i = 0; i < 1000; i++) source.frames.append([Math.cos(i / 10)], undefined, '', i + 1, i);
    const columns = [];
    view.onWaveletResolutionInfo = () => columns.push(view.wavelet.snapshot?.result.fullColumns);
    view.renderNow();
    const full = view.wavelet.snapshot;
    const crop = () => { view.setZoom([.81, .92], null); view.renderNow(); };
    crop();
    assert.notEqual(columns.at(-1), full.result.fullColumns);
    view.resetZoom();
    view.renderNow();
    assert.equal(view.waveletDrawSnapshot.result, full.result, 'the widget reset reuses the retained matrix');
    assert.equal(columns.at(-1), full.result.fullColumns);

    crop();
    source.frames.append([7], undefined, '', 1001, 1000);
    view.wavelet.pool = { runTask() { return new Promise(() => {}); } };
    view.followLatest();
    assert.equal(view.wavelet.displaySnapshot(null), null, 'CSV cannot access the previous window after returning to live data');
    assert.throws(() => view.exportSvg(), /没有可导出/);
    view.renderNow();
    assert.equal(view.waveletDrawSnapshot, null, 'pending current data cannot display the old transform as the latest');
    view.wavelet.cancel(); view.wavelet.pool = null; view.renderNow();
    assert.notEqual(view.waveletDrawSnapshot.result, full.result);
    assert.equal(view.waveletDrawSnapshot.lastTime, 1);
    assert.equal(view.wavelet.displaySnapshot(null), view.waveletDrawSnapshot);
});

test('a cancelled wavelet job settling late cannot remove its replacement from the sharing table', async t => {
    const queued = [], frames = source(128);
    const pool = { runTask(task, { signal }) { return new Promise((resolve, reject) => queued.push({ reject, signal })); } };
    const views = Array.from({ length: 3 }, () => new WaveletWindow(pool, () => {}));
    t.after(() => views.forEach(view => view.clear()));
    const update = view => view.update(frames, 0, frames.length, clock, base, null, true);
    update(views[0]);
    views[0].clear();
    update(views[1]);
    queued[0].reject(new Error('cancelled'));
    await Promise.resolve();
    update(views[2]);
    assert.equal(queued.length, 2);
    views[1].clear();
    assert.equal(queued[1].signal.aborted, false);
    views[2].clear();
    assert.equal(queued[1].signal.aborted, true);
});

test('live wavelet starts the latest window on the next paint and coalesces input during a transform', async t => {
    let now = 500;
    t.mock.method(performance, 'now', () => now);
    const queued = [], pool = { available: true, runTask(task) {
        return new Promise(resolve => queued.push({ task, resolve }));
    } };
    const window = new WaveletWindow(pool, () => {});
    t.after(() => window.clear());
    const frames = source(256);
    const update = () => window.update(frames, 0, frames.length, clock, { ...base, frequencyRows: 2 }, null, false);
    update();
    for (let i = 256; i < 264; i++) {
        frames.append([i], undefined, '', i + 1, i);
        update();
    }
    assert.equal(queued.length, 1);
    const processor = createWaveletProcessor(queued[0].task);
    processor.step(Infinity);
    queued[0].resolve(processor.result());
    await Promise.resolve();
    now += 17;
    update();
    assert.equal(queued.length, 2);
    assert.equal(queued[1].task.values.at(-1), 263);
});

test('edited resolution cancels old requests and only publishes coefficients for the committed choices', async () => {
    const queued = [];
    const pool = { runTask(task, { signal }) {
        return new Promise(resolve => queued.push({ task, signal, resolve }));
    } };
    const info = [];
    const frames = source(256), job = new WaveletWindow(pool, () => {}, x => info.push(x));
    const run = settings => job.update(frames, 0, frames.length, clock, settings, null, true);
    const finish = async request => {
        const proc = createWaveletProcessor(request.task);
        proc.step(Infinity);
        request.resolve(proc.result());
        await Promise.resolve();
    };
    run(base); await finish(queued[0]);
    const old = job.snapshot;
    run({ ...base, frequencyRows: 7, timeStride: 2 });
    assert.equal(job.displaySnapshot(null, true), old);
    assert.equal(job.displaySnapshot(null), null);
    run({ ...base, frequencyRows: 33, timeStride: 4 });
    assert.ok(queued[1].signal.aborted);
    await finish(queued[1]); assert.equal(job.snapshot, old);
    await finish(queued[2]);
    assert.equal(job.displaySnapshot(null).result.frequencies.length, 33);
    assert.equal(job.snapshot.result.hop, 4);
    // The inspector also refreshes when automatic grid dimensions are ready.
    assert.equal(info.length, 3);
    assert.deepEqual(info.at(-1), { count: 256, rate: 1000 });
    job.clear();
    assert.equal(info.at(-1), null);
});

test('a grid over budget keeps navigable time bounds and can compute a narrow selection at full density', () => {
    const frames = source(10240), queued = [];
    const job = new WaveletWindow({ runTask(task) { queued.push(task); return new Promise(() => {}); } }, () => {});
    const run = zoom => job.update(frames, 0, frames.length, clock,
        { ...base, frequencyRows: 8193, timeStride: 1 }, zoom, true);
    run(null);
    assert.equal(queued.length, 0);
    assert.match(job.error, /MiB/);
    assert.deepEqual(job.requestedWindow.retained, [0, 10.239]);
    assert.equal(job.displaySnapshot(null), null);
    run([4.5, 4.55]);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].timeStride, 1);
    assert.equal(queued[0].frequencyRows, 8193);
    assert.ok(queued[0].last - queued[0].first < 60);
    assert.equal(job.error, '');
    job.clear();
});

test('changing slider settings on a zoomed plot preserves the viewport and exports only the new result', async t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'wavelet', settings: { viewMode: 'magnitude', freezeXOnZoom: true } });
    const { view, source } = widget;
    f.click('btn-pause');
    source.sampleRate.rate = 1000;
    for (let i = 0; i < 256; i++) source.frames.append([Math.cos(i / 10)], undefined, '', i + 1, i);
    const settle = async () => { for (let i = 0; i < 3; i++) await f.tick(); };
    view.renderNow(); await settle();
    const right = view.range[1];
    view.setZoom([right - .1, right - .02], [20, 240]); view.renderNow(); await settle();
    const previous = [...view.range];
    view.setSettings({ ...view.settings, timeColumns: 72, frequencyRows: 42 });
    view.renderNow();
    assert.throws(() => view.exportSvg(), /没有可导出/);
    await settle();
    assert.deepEqual([...view.range], previous);
    assert.equal(view.waveletDrawSnapshot.result.fullColumns, 72);
    assert.ok(view.waveletDrawSnapshot.result.columns < 72);
    assert.equal(view.waveletDrawSnapshot.result.positions.length, view.waveletDrawSnapshot.result.columns);
    assert.equal(view.waveletDrawSnapshot.result.frequencies.length, 42);
    assert.match(view.exportSvg(), /data-wavelet-heatmap/);
});

test('wavelet zoom paints the cached coefficients without submitting analysis from the animation frame', async t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const { view, source } = f.app.widgets.create({ type: 'wavelet', settings: { viewMode: 'magnitude', freezeXOnZoom: true } });
    f.click('btn-pause');
    source.sampleRate.rate = 1000;
    for (let i = 0; i < 256; i++) source.frames.append([Math.sin(i / 10)], undefined, '', i + 1, i);
    view.renderNow();
    for (let i = 0; i < 4; i++) await f.tick();
    const previous = view.waveletDrawSnapshot;
    assert.ok(previous);
    const update = t.mock.method(view.wavelet, 'update');
    const range = view.range.slice(0, 2);
    view.setZoom([range[0] + .05, range[1] - .02]);
    const paint = () => {
        const frame = f.app.widgets.presentationFrame;
        const callback = f.rafs.get(frame);
        assert.ok(callback);
        f.rafs.delete(frame);
        callback(f.context.performance.now());
    };
    paint();
    assert.equal(update.mock.callCount(), 0);
    assert.equal(view.waveletDrawSnapshot, previous);
    assert.ok(view.range[1] < range[1]);
    const { left, right, top, bottom } = view.area;
    const start = { x: left + 5, y: top + 5, inside: true };
    const end = { x: right - 5, y: bottom - 5, inside: true };
    t.mock.method(view.viewport, 'point', () => end);
    view.down({}, start);
    view.move({});
    paint();
    assert.equal(update.mock.callCount(), 0);
    assert.ok(view.overlay.querySelector('rect'), 'selection is painted while coefficients remain pending');
});

test('editing the wavelet extension invalidates pending work and labels the resulting reference regions', async t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const { view, source } = f.app.widgets.create({ type: 'wavelet', settings: { viewMode: 'magnitude', frequencyRows: 3 } });
    source.sampleRate.rate = 1000;
    for (let i = 0; i < 256; i++) source.frames.append([Math.sin(i / 10)], undefined, '', i + 1, i);
    f.click('btn-pause');
    const tasks = [];
    view.wavelet.pool = { runTask(task) {
        return new Promise(resolve => tasks.push({ task, resolve }));
    } };
    view.renderNow();
    view.setSettings({ ...view.settings, edgeExtension: 'hold' });
    view.renderNow();
    assert.equal(tasks[1].task.edgeExtension, 'hold');
    const obsolete = createWaveletProcessor(tasks[0].task);
    obsolete.step(Infinity);
    tasks[0].resolve(obsolete.result());
    await Promise.resolve();
    assert.equal(view.wavelet.snapshot, null);
    view.wavelet.cancel(); view.wavelet.pool = null;
    for (const [mode, label] of [['zero', '0 填充'], ['hold', '端点保持']]) {
        view.setSettings({ ...view.settings, edgeExtension: mode });
        assert.equal(view.waveletDrawSnapshot, null);
        view.renderNow();
        assert.ok(view.svg.querySelector('[data-wavelet-reference]').textContent.includes(label));
        assert.ok(view.exportSvg().includes(label));
        view.hover({ x: view.area.left, y: view.area.top + view.area.height / 2 });
        assert.ok(view.overlay.textContent.includes(label));
    }
});

test('switching the wavelet frequency axis recalculates retained samples and exports the selected frequency rows', async t => {
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const { waveletCsv } = require('../waveletPlot');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'wavelet', settings: {
        channel: 0, viewMode: 'magnitude', basis: 'mexicanHat', frequencyRows: 3, timeColumns: 1, frequencyScale: 'log'
    } });
    const { view, source } = widget;
    f.click('btn-pause');
    source.sampleRate.rate = 1000;
    for (let i = 0; i < 256; i++) source.frames.append([Math.cos(i / 10)], undefined, '', i + 1, i);
    const settle = async () => { view.renderNow(); for (let i = 0; i < 3; i++) await f.tick(); };
    await settle();
    const log = view.waveletDrawSnapshot.result;
    const [low, middle, high] = log.frequencies;
    assert.ok(Math.abs(middle - Math.sqrt(low * high)) < 1e-10);
    for (const scale of ['linear', 'log']) {
        view.setSettings({ ...view.settings, frequencyScale: scale });
        assert.throws(() => view.exportSvg(), /没有可导出/);
        assert.equal(view.wavelet.displaySnapshot(null, true), null);
        await settle();
        const snapshot = view.waveletDrawSnapshot;
        const expected = scale === 'linear' ? (low + high) / 2 : middle;
        assert.ok(Math.abs(snapshot.result.frequencies[1] - expected) < 1e-10);
        assert.equal(snapshot.result.frequencies[0], low);
        assert.equal(snapshot.result.frequencies[2], high);
        const csv = [...waveletCsv(snapshot)].join('').trim().split(/\r?\n/).slice(1);
        assert.deepEqual(csv.map(row => Number(row.split(',')[1])), [...snapshot.result.frequencies]);
        assert.match(view.exportSvg(), /data-wavelet-heatmap/);
    }
});

test('large no-worker calculations yield and can be cancelled before retaining a matrix', async () => {
    const frames = source(1200);
    let redraws = 0;
    const job = new WaveletWindow(null, () => { redraws++; });
    job.update(frames, 0, frames.length, clock, { ...base, frequencyRows: 901, timeStride: 1 }, null, true);
    assert.ok(job.request);
    assert.ok(!job.snapshot);
    job.update(frames, 0, frames.length, clock, { ...base, frequencyRows: 901, timeStride: 512 }, null, true);
    assert.ok(job.request, 'computing hundreds of frequency scales still yields with sparse output columns');
    job.clear();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(redraws, 0);
    assert.equal(job.snapshot, null);
});

test('zoom inside a retained analysis window preserves the original rounded centers and their coefficients', () => {
    const frames = source(1400), windowPoints = 256;
    const settings = { ...base, timeColumns: 21, frequencyRows: 7 };
    const job = new WaveletWindow(null, () => {});
    const update = zoom => job.update(frames, frames.length - windowPoints, frames.length,
        clock, settings, zoom, true, { windowPoints });
    update(null);
    const full = job.snapshot;
    const zoom = [1.187, 1.251];
    update(zoom);
    const selected = job.snapshot;
    assert.equal(selected.t0, full.t0);
    assert.equal(selected.lastTime, full.lastTime);
    assert.ok(selected.result.columns < full.result.columns);
    for (const [column, sample] of selected.result.positions.entries()) {
        const index = full.result.positions.indexOf(sample);
        assert.ok(index >= 0);
        assert.equal(selected.result.magnitude[column], full.result.magnitude[index]);
    }
    update([.321, .405]);
    assert.ok(job.snapshot.lastTime < full.t0);
    assert.ok(job.displaySnapshot([.321, .405]));
});

test('block-indexed color scale matches a direct viewport scan, including gaps and phase masking', () => {
    const count = 2048;
    const values = Float64Array.from({ length: count }, (_, i) => i % 721 === 0 ? NaN : Math.cos(i / 10));
    const proc = createWaveletProcessor({ values, basis: 'morlet', rate: 1000, frequencyRows: 601, timeStride: 1 });
    proc.step(Infinity);
    const result = proc.result();
    assert.equal(result.blockWidth, 128);
    const viewport = { range: [.081, 1.929, 3.14, 410.62] };
    for (const phase of [false, true]) {
        const indexed = heatmapColorScale(viewport, { result, t0: 0, rate: 1000 }, phase);
        const linear = heatmapColorScale(viewport, { result: { ...result, blockWidth: 0 }, t0: 0, rate: 1000 }, phase);
        assert.deepEqual(indexed, linear);
    }
    const highest = result.frequencies.at(-1);
    const highBand = { range: [.081, 1.929, highest - .001, 500] };
    const scale = heatmapColorScale(highBand, { result, t0: 0, rate: 1000 }, true);
    const direct = heatmapColorScale(highBand, { result: { ...result, blockWidth: 0 }, t0: 0, rate: 1000 }, true);
    assert.deepEqual(scale, direct);
    assert.ok(scale.max > 0, 'the highest computed row can have a visible phase');
});
