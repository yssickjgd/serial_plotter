const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fftFixture({ capacity = 32, window = 6, overlap = 50, workerPool, synchronized = false,
    Worker, queueMicrotask, clock = performance } = {}) {
    const ctx = new Proxy({}, { get: (_, key) => key === 'measureText'
        ? () => ({ width: 20 }) : () => {} });
    const document = { defaultView: { Worker, queueMicrotask } };
    const canvas = { ownerDocument: document, parentElement: {
        getBoundingClientRect: () => ({ width: 600, height: 320 })
    }, getContext: () => ctx };
    const files = ['projectLimits.js', 'frameBuffer.js', 'plotMath.js', 'channelTransform.js',
        'spectrum.js', 'plotViewport.js', 'plotter.js'];
    if (synchronized) files.push('reservedNames.js', 'channelRegistry.js', 'channelSymbols.js',
        'channelOperations.js', 'engineFrames.js');
    const context = vm.createContext({ performance: clock, requestAnimationFrame() {} });
    for (const file of files)
        vm.runInContext(fs.readFileSync(require.resolve(`../${file}`), 'utf8'), context, { filename: file });
    const { FrameBuffer, Plotter, SynchronizedFrames, prepareFrequencySeries } = context.SerialPlotter;
    const frames = synchronized ? new SynchronizedFrames(1, capacity) : new FrameBuffer(1, capacity);
    const plotter = new Plotter(canvas, frames, { viewOnly: true, fftWorkerPool: workerPool });
    plotter.setChannelCount(1);
    plotter.setChannelVisible(0, true);
    plotter.setMaxPoints(capacity);
    plotter.setPlotWindowPoints(window);
    plotter.setDisplayOptions({ displayMode: 'frequency', freqXScale: 'linear',
        fftWindow: 'rectangular', fftOverlap: overlap });
    let next = 0;
    const append = count => {
        for (let i = 0; i < count; i++, next++) {
            if (synchronized) frames.ingest(next, [[0, next]], { order: next });
            else frames.append([next], undefined, '', next, next);
        }
        plotter.invalidateData();
    };
    return { plotter, frames, append, FrameBuffer, prepareFrequencySeries };
}

test('dense live waveform paints worker extrema with their own time window and preserves gaps', () => {
    const queued = [], microtasks = [];
    class Worker {
        constructor() { queued.push(this); }
        postMessage(job) { this.job = job; }
        terminate() {}
    }
    const { plotter, frames, append } = fftFixture({ capacity: 16384, window: 8192, Worker, clock: { now: () => 0 },
        queueMicrotask: task => microtasks.push(task) });
    plotter.setDisplayOptions({ displayMode: 'time' });
    // Use nonuniform times and a source gap so a wrong axis or lost break is visible in the result.
    frames.rawTraceAt = (_channel, start, end) => {
        const values = frames.copyChannel(0, start, end);
        values[100] = NaN;
        const times = Float64Array.from(values, (_, i) => (start + i) * 2);
        return { values, times, recoveredIndices: new Set([101]), syntheticStart: true };
    };
    frames.liveTimeBounds = () => ({ first: (frames.length - 8192) * 2, last: (frames.length - 1) * 2 });
    append(8196);
    plotter.draw();
    const initial = plotter._drawState;
    append(10);
    assert.equal(microtasks.length, 1);
    microtasks.shift()();
    assert.equal(queued.length, 1, 'the worker starts before the animation callback');
    assert.equal(plotter._drawState, initial, 'preparation does not change the visible frame');
    const envelope = queued[0].job;
    const context = vm.createContext({ importScripts() {}, performance, Float64Array, postMessage: reply =>
        queued[0].onmessage({ data: reply }) });
    context.self = context;
    for (const file of ['plotMath.js', 'waveformPointsWorker.js'])
        vm.runInContext(fs.readFileSync(require.resolve('../' + file), 'utf8'), context, { filename: file });
    append(4);
    context.onmessage({ data: envelope });
    plotter.renderLoop();
    const { aligned, traces, plotW } = plotter._drawState;
    assert.equal(aligned.last, 16410, 'the points use the frame submitted to the worker');
    assert.equal(plotter.waveformWorkerPaints, 1);
    assert.equal(traces[0].points.at(-1).x, plotW);
    assert.ok(traces[0].points.some(point => point.break && point.recovered));
    assert.equal(traces[0].points[0].synthetic, true);
    microtasks.shift()();
    assert.notEqual(queued[0].job, envelope);
    plotter.setChannelVisible(0, false);
    context.onmessage({ data: queued[0].job });
    plotter.renderLoop();
    assert.equal(plotter._drawState, null, 'completed work does not restore a channel hidden in the meantime');
});

test('waveform markers use the committed formula recovery flags in the selected time window', async () => {
    const { plotter, frames } = fftFixture({ synchronized: true });
    await frames.updateDefinitions([{ number: 2, type: 'formula', expression: 'CH1*2' }]);
    plotter.setChannelCount(2);
    plotter.setChannelVisible(0, false);
    plotter.setChannelVisible(1, true);
    plotter.setDisplayOptions({ displayMode: 'time', traceMode: 'line-points' });
    frames.ingest(100, [[0, 1]], { order: 1 });
    frames.ingest(102, [[0, 2]], { order: 2 });
    plotter.invalidateData();
    const series = plotter._collectWindowSeries(1, 3, null, { first: 101, last: 102 });
    plotter._prepareTracePoints(series, 1, 3, 300, 'linear', 300, { first: 101, last: 102 });
    assert.deepEqual(Array.from(series[0].points, ({ x, value, recovered }) => [x, value, Boolean(recovered)]),
        [[0, 2, true], [300, 4, false]]);
});

function formulaTraceFixture(holdMs = 10) {
    const { WorkspaceChannelCapture } = require('../workspaceChannels');
    const capture = new WorkspaceChannelCapture({ sampleRate: 1000, holdMs, methods: { primary: 'linear' },
        mappings: [{ sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'primary1', color: '#123456' }],
        channelDefinitions: [{ id: 'scaled', number: 2, type: 'formula', expression: 'CH1 * 2' }] }, 64);
    const { plotter } = fftFixture();
    const frames = capture.numericSource.frames;
    plotter.setFrames(frames);
    plotter.setChannelVisible(0, false);
    plotter.setChannelVisible(1, true);
    plotter.setDisplayOptions({ displayMode: 'time', traceMode: 'both' });
    plotter.vp.time.autoFollow = false;
    const ingest = samples => {
        capture.ingest(samples.map(([time, value]) => ({ time, values: [[0, value]], origin: {} })));
        plotter.invalidateData();
    };
    const draw = (first, last) => {
        plotter._setTimeZoomBounds({ first, last }, frames.lastTimestamp);
        plotter.draw();
        const view = plotter._drawState;
        return Array.from(view?.traces[0]?.points ?? [], point => ({
            position: point.x / view.plotW, value: point.value, gap: Boolean(point.break),
            synthetic: Boolean(point.synthetic), recovered: Boolean(point.recovered)
        }));
    };
    return { frames, ingest, draw };
}

test('narrow synchronized formula traces join both viewport edges while keeping the recovered sample markers', () => {
    const { ingest, draw } = formulaTraceFixture();
    ingest([[100, 0], [106, 6]]);
    const points = draw(101.5, 104.5);
    assert.deepEqual(points.map(point => point.value), [3, 4, 6, 8, 9]);
    assert.deepEqual(points.map(point => point.synthetic), [true, false, false, false, true]);
    assert.deepEqual(points.map(point => point.recovered), [false, true, true, true, false]);
    assert.equal(points[0].position, 0);
    assert.equal(points.at(-1).position, 1);
    assert.ok(points.every(point => !point.gap));

    // A fractional viewport may lie entirely between two synchronized rows.
    assert.deepEqual(draw(102.25, 102.75), [
        { position: 0, value: 4.5, gap: false, synthetic: true, recovered: false },
        { position: 1, value: 5.5, gap: false, synthetic: true, recovered: false }
    ]);
    assert.deepEqual(draw(102, 105).map(point => point.synthetic), [false, false, false, false]);
});

test('a synchronized formula edge only extends across adjacent finite samples', () => {
    const { ingest, draw } = formulaTraceFixture(2);
    ingest([[100, 0], [102, 2], [106, 6], [108, 8]]);
    const left = draw(101.5, 104.5);
    assert.deepEqual(left.map(point => [point.value, point.synthetic]), [[3, true], [4, false]]);
    const right = draw(103.5, 106.5);
    assert.deepEqual(right.map(point => [point.value, point.synthetic]), [[12, false], [13, true]]);
    assert.equal(right.at(-1).position, 1);
    assert.deepEqual(draw(104.25, 104.75), []);
    const both = draw(100.5, 107.5);
    assert.deepEqual(both.filter(point => point.gap).map(point => point.value), [12]);
    assert.equal(both[0].position, 0);
    assert.equal(both.at(-1).position, 1);
});

test('a fractional viewport never connects formula samples across grid segments', () => {
    const { frames, ingest, draw } = formulaTraceFixture();
    ingest([[100, 0], [101, 1]]);
    frames.stop();
    ingest([[102, 2], [103, 3]]);
    assert.equal(frames.getValue(1, 1), 2);
    assert.equal(frames.getValue(1, 2), 4);
    assert.equal(frames.segments.length, 2);
    assert.deepEqual(draw(101.25, 101.75), []);
});

test('a late point Worker cannot delay a live waveform or redraw its synchronous fallback', () => {
    let now = 0, worker, reads = 0, requests = 0;
    class Worker {
        constructor() { worker = this; }
        postMessage(job) { this.job = job; requests++; }
        terminate() {}
    }
    const { plotter, frames, append } = fftFixture({ capacity: 16384, window: 8192, Worker, clock: { now: () => now } });
    frames.liveTimeBounds = () => ({ first: frames.length - 8192, last: frames.length - 1 });
    frames.rawTraceAt = (_channel, start, end) => {
        reads++;
        const values = frames.copyChannel(0, start, end);
        return { values, times: Float64Array.from(values, (_, i) => start + i) };
    };
    plotter.setDisplayOptions({ displayMode: 'time' });
    append(8196);
    plotter.draw();
    append(10);
    plotter.renderLoop();
    const readsBeforeFallback = reads;
    assert.equal(plotter._drawState.aligned.last, 8195);
    assert.equal(requests, 1);
    now = 1;
    plotter.renderLoop();
    assert.equal(plotter._drawState.aligned.last, 8205);
    assert.equal(reads, readsBeforeFallback, 'fallback reuses the already selected samples');
    assert.equal(plotter.waveformWorkerFallbacks, 1);
    const draws = plotter.completedDraws;
    worker.onmessage({ data: { id: worker.job.id, points: [Float64Array.of(0, -1, 0)] } });
    plotter.renderLoop();
    assert.equal(plotter.completedDraws, draws);
    assert.equal(plotter._drawState.traces[0].points.at(-1).value, 8205);
});

test('FFT overlap advances by actual sample count and uses the newest eligible window in both modes', () => {
    const { plotter, append } = fftFixture({ window: 10 });
    plotter.setComputeWindowPoints(6);
    append(6);
    plotter.draw();
    const first = plotter._frequencyForChannel(0);
    assert.equal(first.fftSize, 8);
    assert.equal(first.mags[0], 2.5);
    const drawCount = plotter.completedDraws;
    append(2);
    plotter.renderLoop();
    assert.equal(plotter.completedDraws, drawCount);
    assert.equal(plotter._frequencyForChannel(0), first);
    append(5);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 9.5,
        'the submitted window includes the latest sample rather than stopping on the old grid');
    plotter.setDisplayOptions({ displayMode: 'phase' });
    assert.equal(plotter._frequencyForChannel(0).mags[0], 9.5);
});

test('75% FFT overlap uses the last submitted window as a minimum step', () => {
    const { plotter, append } = fftFixture({ capacity: 8192, window: 4096, overlap: 75 });
    append(4096);
    const first = plotter._frequencyForChannel(0);
    append(1023);
    assert.equal(plotter._frequencyForChannel(0), first);
    append(1);
    const next = plotter._frequencyForChannel(0);
    assert.equal(next.mags[0], 3071.5);
    append(1300);
    const latest = plotter._frequencyForChannel(0);
    assert.equal(latest.mags[0], 4371.5);
    append(1023);
    assert.equal(plotter._frequencyForChannel(0), latest);
});

test('75% FFT overlap rounds the overlap down with synchronized sample ordinals', () => {
    const { plotter, append } = fftFixture({ overlap: 75, capacity: 8, synchronized: true });
    append(6);
    const first = plotter._frequencyForChannel(0);
    assert.equal(first.mags[0], 2.5);
    append(1);
    assert.equal(plotter._frequencyForChannel(0), first);
    append(3);
    const latest = plotter._frequencyForChannel(0);
    assert.equal(latest.mags[0], 6.5);
    append(1);
    assert.equal(plotter._frequencyForChannel(0), latest, 'retention offsets do not change the absolute FFT window');
});

test('0% overlap waits a full window while disabled FFT follows the latest samples', () => {
    const { plotter, append } = fftFixture({ overlap: 0 });
    append(6);
    const first = plotter._frequencyForChannel(0);
    append(5);
    assert.equal(plotter._frequencyForChannel(0), first);
    append(1);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 8.5);
    plotter.setDisplayOptions({ fftOverlap: null });
    append(1);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 9.5);
});

test('waveform FFT keeps synchronized history at its original rate after a prospective grid change', () => {
    const { plotter, frames, append } = fftFixture({ overlap: 50, window: 8, synchronized: true });
    append(8);
    frames.stop();
    frames.sampleRate = 2000;
    plotter.setSampleRateHz(2000);
    frames.ingest(8, [[0, 30]], { order: 8 });
    frames.ingest(8.5, [[0, 10]], { order: 9 });

    assert.equal(plotter._frequencyForChannel(0).fftSize, 2);
    assert.equal(plotter._formatFrequencyBin(1, 2, 'hz'), '1000 Hz');
    plotter.isPaused = true;
    plotter._timeViewportRange = () => ({ start: 0, end: 8 });
    assert.equal(plotter._frequencyForChannel(0).fftSize, 8);
    assert.equal(plotter._formatFrequencyBin(1, 8, 'hz'), '125 Hz');
});

test('FFT overlap catches up to the live edge when a full hop arrives in a one-window ring', () => {
    const { plotter, append } = fftFixture({ capacity: 6 });
    append(6);
    const first = plotter._frequencyForChannel(0);
    append(2);
    assert.equal(plotter._frequencyForChannel(0), first, 'the next hop has not arrived');
    append(2);
    const latest = plotter._frequencyForChannel(0);
    assert.equal(latest.mags[0], 6.5, 'the newest samples remain available even after eviction');
    append(2);
    assert.equal(plotter._frequencyForChannel(0), latest, 'the full window became the new hop reference');
    append(1);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 9.5);
});

test('FFT overlap keeps its clock through retention resize and resets on source clear or replacement', () => {
    const { plotter, frames, append, FrameBuffer } = fftFixture();
    append(6);
    const first = plotter._frequencyForChannel(0);
    frames.resize(64);
    append(2);
    assert.equal(plotter._frequencyForChannel(0), first);
    const replacement = new FrameBuffer(1, 32);
    for (let i = 0; i < 8; i++) replacement.append([20 + i]);
    frames.replaceFrom(replacement);
    plotter.invalidateData();
    assert.equal(plotter._frequencyForChannel(0).mags[0], 24.5);
    frames.clear();
    for (let i = 0; i < 9; i++) frames.append([40 + i]);
    plotter.invalidateData();
    assert.equal(plotter._frequencyForChannel(0).mags[0], 45.5);
    const other = new FrameBuffer(1, 32);
    for (let i = 0; i < 10; i++) other.append([60 + i]);
    plotter.setFrames(other);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 66.5);
});

test('FFT overlap gives jumps and pause their exact window and resumes at the live edge', () => {
    const { plotter, append } = fftFixture();
    append(6);
    plotter._frequencyForChannel(0);
    append(5);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 7.5);
    plotter.jumpToFrame(2);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 2.5);
    plotter.followLatest();
    plotter.togglePause();
    assert.equal(plotter._frequencyForChannel(0).mags[0], 7.5);
    plotter.togglePause();
    assert.equal(plotter._frequencyForChannel(0).mags[0], 7.5);
    append(2);
    assert.equal(plotter._frequencyForChannel(0).mags[0], 7.5);
});

test('a pending FFT coalesces live hops and keeps statistics tied to the completed input', async () => {
    const requests = [];
    const workerPool = { requestFft(source, options, readValues) {
        const values = readValues();
        return new Promise(resolve => requests.push({ values, resolve }));
    } };
    const { plotter, append, prepareFrequencySeries } = fftFixture({ capacity: 10, workerPool });
    let summary;
    plotter.onStatsUpdate = value => { summary = value; };
    const complete = async index => {
        const { values, resolve } = requests[index];
        resolve(prepareFrequencySeries(values, false, 'rectangular'));
        await new Promise(resolveTick => setImmediate(resolveTick));
    };
    append(6);
    plotter.draw();
    append(8);
    plotter.draw();
    assert.equal(requests.length, 1);
    await complete(0);
    plotter.draw();
    assert.equal(requests.length, 2);
    assert.deepEqual([...requests[1].values], [8, 9, 10, 11, 12, 13]);
    assert.deepEqual([summary.min, summary.max, summary.mean], [0, 5, 2.5]);
    assert.equal(plotter._drawState.traces[0].points[0].value, 2.5);
    await complete(1);
    plotter.draw();
    assert.equal(requests.length, 2);
    assert.deepEqual([summary.min, summary.max, summary.mean], [8, 13, 10.5]);
});

test('waveform FFT and statistics cap compute windows at 65,536 samples', () => {
    const { frames, plotter } = fftFixture({ capacity: 70000, window: 70000, overlap: null });
    frames.appendAudio([Float64Array.from({ length: 70000 }, (_, i) => i)], 0, 1, 1);
    plotter.invalidateData();
    assert.equal(plotter._frequencyForChannel(0).fftSize, 65536);
    plotter.setComputeWindowPoints(69000);
    assert.equal(plotter._frequencyForChannel(0).fftSize, 65536);
    let summary;
    plotter.onStatsUpdate = value => { summary = value; };
    plotter.setDisplayOptions({ displayMode: 'time' });
    plotter.draw();
    assert.equal(plotter._drawState.visibleCnt, 70000);
    assert.equal(summary.min, 4464);
    assert.equal(frames.length, 70000);
});

test('backend waveform statistics follow the refresh interval while the live sample window slides', async () => {
    let time = 0, requests = 0;
    const context = vm.createContext({ SerialPlotter: {}, performance: { now: () => time } });
    vm.runInContext(fs.readFileSync(require.resolve('../plotter'), 'utf8'), context);
    const plotter = Object.create(context.SerialPlotter.Plotter.prototype);
    Object.assign(plotter, { frames: { version: 1 }, _fftGeneration: 1, _markViewDirty() {} });
    const backend = { state: 'bound', async runAnalysis() { requests++; return { max: requests }; } };
    const series = { channelIndex: 0, rawValues: Float64Array.of(1, 2) };
    assert.equal(plotter._requestVisibleStatistics(backend, series, { start: 0, end: 2 }), null);
    await new Promise(resolve => setImmediate(resolve));
    time = 20;
    plotter.frames.version++;
    assert.equal(plotter._requestVisibleStatistics(backend, series, { start: 1, end: 3 }).max, 1);
    assert.equal(requests, 1);
    time = 100;
    plotter._requestVisibleStatistics(backend, series, { start: 5, end: 7 });
    assert.equal(requests, 2);
});

test('plotter uses the full sample window for CSV and bounds draw work to pixels', () => {
    let lineToCount = 0;
    const markerCalls = [];
    const ctx = new Proxy({}, { get: (state, key) => key === 'measureText'
        ? () => ({ width: 50 })
        : key === 'lineTo' ? (x, y) => {
            assert.ok(Number.isFinite(x) && Number.isFinite(y)); lineToCount++;
        } : key === 'fillRect' ? (x, y, w, h) => {
            assert.ok([x, y, w, h].every(Number.isFinite));
            markerCalls.push(['fillRect', x, y, w, h]);
        } : key === 'arc' ? (...args) => markerCalls.push(['arc', ...args, state.lineWidth]) : () => {} });
    const element = () => ({ style: {}, offsetHeight: 12, clientWidth: 800,
        addEventListener() {}, getBoundingClientRect: () => ({ width: 800, height: 400 }) });
    const elements = new Map();
    const canvas = { ...element(), parentElement: element(), getContext: () => ctx };
    elements.set('waveform-canvas', canvas);
    const document = { getElementById: id => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
    }, addEventListener() {} };
    const context = vm.createContext({
        document, window: { addEventListener() {} }, performance, requestAnimationFrame() {}, console
    });
    for (const file of ['projectLimits.js', 'frameBuffer.js', 'plotMath.js', 'channelTransform.js',
        'spectrum.js', 'csvExport.js', 'plotViewport.js', 'plotter.js']) {
        vm.runInContext(fs.readFileSync(require.resolve(`../${file}`), 'utf8'), context, { filename: file });
    }
    const { Plotter, FrameBuffer, exportFrameCsv } = context.SerialPlotter;
    const frames = new FrameBuffer(1, 1000);
    const plotter = new Plotter('waveform-canvas', frames);
    assert.equal(plotter.frames, frames, 'the application-owned buffer is shared with the view');
    plotter.setChannelCount(2);
    let batchDraws = 0;
    const drawBeforeBatch = plotter.draw.bind(plotter);
    plotter.draw = () => { batchDraws++; };
    plotter.setChannelSettings([
        { name: 'first', color: '#112233', visible: true },
        { name: 'CH00002', color: '#445566', visible: false }
    ]);
    assert.equal(batchDraws, 1);
    assert.equal(plotter.getChannelMeta().map(ch => ch.name).join(','), 'first,CH00002');
    plotter.draw = drawBeforeBatch;
    plotter.setChannelVisible(0, true);
    plotter.setChannelVisible(1, true);
    plotter.setChannelName(0, 'a,b');
    plotter.setMaxPoints(5000);
    for (let i = 0; i < 6000; i++) plotter.addFrame([i, -i], Uint8Array.of(i & 255), 't');
    plotter.draw();
    assert.equal(plotter.frames.length, 5000);
    assert.equal(plotter.frames.getValue(0, 0), 1000);
    assert.ok(exportFrameCsv(frames, plotter.getChannelMeta()).startsWith('Index,"a,b",CH00002\r\n0,1000,-1000\r\n'));
    assert.ok(lineToCount < 10000, `draw called lineTo ${lineToCount} times`);
    plotter.setDisplayOptions({ displayMode: 'frequency', freqXScale: 'linear' });
    const start = performance.now();
    plotter.draw();
    assert.equal(plotter._drawState.startIdx, 0);
    assert.equal(plotter._drawState.visibleCnt, 513,
        'the live spectrum uses the latest 1000 samples and includes DC through Nyquist');
    console.log(`two-channel FFT draw in ${(performance.now() - start).toFixed(1)} ms`);
    assert.equal(elements.get('plot-scrollbar-thumb').style.width, '100%');
    plotter.setChannelCount(23);
    plotter.setAllChannelsVisible(true);
    for (let i = 0; i < 5000; i++) plotter.addFrame(Array.from({ length: 23 }, (_, c) => i + c));
    const allStart = performance.now();
    plotter.draw();
    console.log(`23-channel FFT draw in ${(performance.now() - allStart).toFixed(1)} ms`);
    const cachedStart = performance.now();
    const linesBeforeCachedDraw = lineToCount;
    plotter.draw();
    console.log(`23-channel cached draw in ${(performance.now() - cachedStart).toFixed(1)} ms`);
    assert.ok(lineToCount - linesBeforeCachedDraw < 40000,
        `frequency drawing used ${lineToCount - linesBeforeCachedDraw} line segments`);
    plotter.clear();
    assert.equal(plotter._scrollTotal(), 0);
    plotter.setDisplayOptions({ displayMode: 'time' });
    plotter.addFrame(new Array(23).fill(NaN));
    plotter.addFrame(new Array(23).fill(1));
    plotter.draw();
    let summary;
    plotter.onStatsUpdate = value => { summary = value; };
    plotter.setAllChannelsVisible(false);
    plotter.setChannelVisible(0, true);
    plotter.draw();
    assert.equal(summary.mean, 1);

    const trace = { points: [{ x: 5, y: 5, synthetic: true }, { x: 15, y: 10 },
        { x: 25, y: 20, recovered: true }, { x: 35, y: 30 }], color: '#112233', dots: true };
    markerCalls.length = 0;
    plotter._drawTrace2D(trace);
    assert.deepEqual(markerCalls, [['fillRect', 13.5, 8.5, 3, 3], ['fillRect', 33.5, 28.5, 3, 3]]);
    plotter._drawRecoveredMarkers([trace], 100, 80);
    const recoveredMarker = markerCalls.at(-1);
    assert.deepEqual(recoveredMarker.slice(0, 3), ['arc', 25, 20]);
    assert.equal(2 * recoveredMarker[3] + recoveredMarker.at(-1), 6);
    assert.equal(markerCalls.length, 3, 'the recovered sample is stroked without a filled center');

    const density = plotter._traceDensity;
    plotter._traceDensity = .39;
    plotter._drawRecoveredMarkers([trace], 100, 80);
    const smallMarker = markerCalls.at(-1);
    assert.deepEqual(smallMarker.slice(0, 3), ['arc', 25, 20]);
    assert.ok((2 * smallMarker[3] + smallMarker.at(-1)) * .39 >= 4);
    assert.ok(smallMarker.at(-1) * .39 >= .75);
    plotter._traceDensity = density;

    const drawsBefore = plotter.completedDraws;
    plotter.draw();
    assert.equal(plotter.completedDraws, drawsBefore + 1);
    plotter.setChannelSettings([{ name: 'scaled', color: '#112233', visible: true,
        gainEnabled: true, gain: -2, offsetEnabled: true, offset: 4 }]);
    plotter.draw();
    assert.equal(summary.mean, 2);
    assert.equal(plotter._collectWindowSeries(0, 2, null)[0].rawValues[1], 2);
    const transformedSlice = plotter._transformedChannelSlice(0, 0, 2);
    assert.equal(ArrayBuffer.isView(transformedSlice), true,
        'plot and FFT input should use a compact numeric buffer instead of a boxed-number array');
    assert.deepEqual([...transformedSlice], [NaN, 2]);
    assert.equal(frames.getValue(0, 1), 1);
    assert.ok(exportFrameCsv(frames, plotter.getChannelMeta()).includes('1,2,'));

    plotter.clear();
    plotter.setChannelCount(1);
    plotter.setChannelVisible(0, true);
    for (let i = 0; i < 64; i++) plotter.addFrame([Math.sin(2 * Math.PI * 4 * i / 64)]);
    plotter.setDisplayOptions({ displayMode: 'frequency', fftWindow: 'rectangular',
        removeDcForFft: true });
    const rectangleSpectrum = plotter._frequencyForChannel(0);
    plotter.setDisplayOptions({ fftWindow: 'flatTop' });
    const flatSpectrum = plotter._frequencyForChannel(0);
    assert.notEqual(flatSpectrum, rectangleSpectrum, 'changing the window invalidates the FFT cache');
    assert.ok(Math.abs(flatSpectrum.mags[4] - 2) < 0.02,
        'the enabled gain is applied before FFT and the window preserves amplitude');
    plotter.setChannelSettings([{ visible: true, gainEnabled: true, gain: 0,
        offsetEnabled: true, offset: 3 }]);
    plotter.setDisplayOptions({ removeDcForFft: false });
    const offsetSpectrum = plotter._frequencyForChannel(0);
    assert.ok(Math.abs(offsetSpectrum.mags[0] - 3) < 1e-10);
    assert.equal(frames.getValue(0, 0), 0);
    const visibleSpectra = plotter.completedSpectrumDraws;
    plotter.addFrame([1]);
    assert.notEqual(plotter._frequencyForChannel(0), offsetSpectrum);
    plotter.draw();
    assert.equal(plotter.completedSpectrumDraws, visibleSpectra + 1,
        'a spectrum computed for inspection counts when it is first presented');
    plotter.draw();
    assert.equal(plotter.completedSpectrumDraws, visibleSpectra + 1,
        'repainting unchanged data does not compute or count another spectrum');
    plotter.setChannelSettings([{ name: 'legacy', visible: true }]);
    const legacy = plotter.getChannelMeta()[0];
    assert.deepEqual([legacy.gainEnabled, legacy.gain, legacy.offsetEnabled, legacy.offset],
        [false, 1, false, 0]);

    // New input can refresh on the next animation tick without a fixed waiting interval.
    let clockMs = 1000;
    context.performance = { now: () => clockMs };
    plotter._fftVersion = -1;
    plotter._lastDraw = 0;
    plotter.addFrame([1]);
    const firstDraw = plotter.completedDraws;
    const firstSpectrum = plotter.completedSpectrumDraws;
    plotter.renderLoop();
    assert.equal(plotter.completedSpectrumDraws, firstSpectrum + 1);
    assert.equal(plotter.completedDraws, firstDraw + 1);

    clockMs += 40;
    plotter.addFrame([2]);
    plotter.renderLoop();
    assert.equal(plotter.completedDraws, firstDraw + 2);
    assert.equal(plotter.completedSpectrumDraws, firstSpectrum + 2,
        'new samples refresh the spectrum immediately, even within 100 ms');

    clockMs += 65;
    plotter.renderLoop();
    assert.equal(plotter.completedSpectrumDraws, firstSpectrum + 2,
        'elapsed time without new samples does not refresh a cached spectrum');
    assert.equal(plotter.completedDraws, firstDraw + 2);

    clockMs += 40;
    plotter.addFrame([3]);
    plotter.setChannelName(0, 'renamed');
    plotter.renderLoop();
    assert.equal(plotter.completedDraws, firstDraw + 3,
        'a display change redraws promptly while the frequency cache is fresh');
    assert.equal(plotter.completedSpectrumDraws, firstSpectrum + 3);
});

test('a 39% waveform budgets vertices and backing pixels for its displayed size', () => {
    let zoom = 1;
    const rect = () => ({ width: 800 * zoom, height: 400 * zoom, top: 0, left: 0 });
    const widths = [];
    const ctx = new Proxy({}, { get: (state, key) => {
        if (key === 'measureText') return () => ({ width: 20 });
        if (key === 'stroke') return () => {
            if (state.strokeStyle === '#ff0000') widths.push(state.lineWidth);
        };
        return () => {};
    } });
    const document = { defaultView: { devicePixelRatio: 2 } };
    const canvas = { ownerDocument: document, parentElement: { getBoundingClientRect: rect },
        getContext: () => ctx, getBoundingClientRect: rect,
        closest: () => ({ dataset: { workspaceZoom: String(zoom) } }) };
    const gpu = { available: true, resize(...size) { this.size = size; },
        render(traces) { this.trace = traces[0]; return true; } };
    const context = vm.createContext({ document, window: document.defaultView, performance,
        requestAnimationFrame() {}, console });
    for (const file of ['projectLimits.js', 'frameBuffer.js', 'plotMath.js', 'channelTransform.js',
        'spectrum.js', 'plotViewport.js', 'plotter.js']) {
        vm.runInContext(fs.readFileSync(require.resolve(`../${file}`), 'utf8'), context, { filename: file });
    }
    const { Plotter, FrameBuffer } = context.SerialPlotter;
    const frames = new FrameBuffer(1, 5000);
    const plotter = new Plotter(canvas, frames, { gpuRenderer: gpu });
    plotter.setChannelCount(1);
    plotter.setChannelVisible(0, true);
    plotter.setMaxPoints(5000);
    plotter.setPlotWindowPoints(5000);
    for (let i = 0; i < 5000; i++) plotter.addFrame([i === 1000 ? 100 : i === 1001 ? -100
        : i === 2500 ? NaN : i % 2 ? i % 29 : -(i % 31)]);

    plotter.draw();
    const largeTraceSize = gpu.trace.points.length;
    assert.ok(largeTraceSize > 1000);
    zoom = .39;
    plotter.resize();
    plotter.draw();
    assert.equal(plotter._drawState.visibleCnt, 5000);
    assert.equal(frames.length, 5000);
    assert.equal(frames.getValue(0, 1), 1);
    assert.ok(gpu.trace.points.length <= 560, `sent ${gpu.trace.points.length} vertices for a 277 px plot`);
    assert.ok(gpu.trace.points.length < largeTraceSize / 2);
    assert.equal(gpu.trace.points[0].index, 0);
    assert.equal(gpu.trace.points.at(-1).index, 4999);
    for (const [index, value] of [[1000, 100], [1001, -100]]) {
        assert.equal(gpu.trace.points.find(point => point.index === index)?.value, value);
    }
    assert.equal(gpu.trace.points.find(point => point.index === 2501)?.break, true);
    assert.deepEqual(gpu.size, [800, 388, 312, 151]);
    assert.equal(canvas.width, 624, 'the axes retain screen device-pixel density');

    const interior = first => Array.from(gpu.trace.points, point => point.index + first)
        .filter(index => index >= 100 && index < 4900);
    const beforeScroll = interior(0);
    plotter.addFrame([42]);
    plotter.draw();
    assert.equal(frames.frameOrdinalAt(0), 1);
    assert.deepEqual(interior(1), beforeScroll, 'the interior shape survives live ring-buffer eviction');

    gpu.available = false;
    plotter.draw();
    assert.ok(Math.abs(widths.at(-1) * zoom - 1) < 1e-9,
        'the Canvas fallback renders a one-CSS-pixel stroke at this zoom');

    document.defaultView.devicePixelRatio = .8;
    plotter.resize();
    plotter.draw();
    assert.ok(widths.at(-1) * zoom * document.defaultView.devicePixelRatio >= 1 - 1e-9,
        'browser zoom also leaves at least one physical pixel for the fallback stroke');
});
