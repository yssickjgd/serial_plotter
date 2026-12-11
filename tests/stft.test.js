const test = require('node:test');
const assert = require('node:assert/strict');
const { createStftProcessor, resolveStftGrid, stftPhaseAt } = require('../stft');

test('saved STFT pixel limits migrate once from dB to raw magnitudes', () => {
    const { AnalysisSettings } = require('../analysisSettings');
    const settings = AnalysisSettings.normalize('wavelet', {
        stftPixelScaleMode: 'manual', stftMagnitudeScale: 'db20', stftPixelMin: -80, stftPixelMax: 20
    });
    assert.equal(settings.stftPixelMin, 0.0001);
    assert.equal(settings.stftPixelMax, 10);
    assert.equal(Object.hasOwn(settings, 'stftMagnitudeScale'), false);
    assert.deepEqual(AnalysisSettings.normalize('wavelet', settings), settings);
});

test('STFT phase colors have brightness proportional to raw amplitude', () => {
    const { waveletPalette, heatmapCellColors, packedPalette } = require('../waveletPlot');
    const snapshot = { result: { stft: true, columns: 3, frequencies: [10],
        magnitude: Float32Array.of(0, .25, 1), phase: Float32Array.of(0, 0, 0), peak: 1 } };
    const palette = waveletPalette('#ff0000', 'phase', true), packed = packedPalette(palette);
    assert.equal(palette.length, 64 * 64);
    assert.deepEqual([...heatmapCellColors(snapshot, 'phase', palette, { min: 0, max: 1 })],
        [packed[0], packed[64 * 16], packed[64 * 63]]);
});

function analyse(overrides = {}) {
    const size = 16;
    const values = Float64Array.from({ length: 32 }, (_, i) => 3 + 2 * Math.cos(2 * Math.PI * i / 4 + 0.3));
    const processor = createStftProcessor({ first: 0, values, windowPoints: size, overlapPercent: 50,
        windowType: 'rectangular', removeDc: false, ...overrides });
    while (!processor.step(1)) { /* Simulate a bounded cooperative worker budget. */ }
    return processor.result();
}

test('STFT uses actual window size for hop and centres zero-padded FFT columns', () => {
    assert.deepEqual(resolveStftGrid(48000, 240000, 0, 75), { windowPoints: 65536, fftSize: 65536, hop: 16384 });
    assert.deepEqual(resolveStftGrid(48000, 240000, 15, 75), { windowPoints: 15, fftSize: 16, hop: 4 });
    const result = analyse({ windowPoints: 15, overlapPercent: 75 });
    assert.deepEqual(result.columns.map(column => column.first), [0, 4, 8, 12, 16]);
    assert.equal(result.nextFirst, 20);
});

test('STFT calibrates DC and amplitude and references phase without recomputing', () => {
    const { columns: [column] } = analyse();
    assert.ok(Math.abs(column.magnitude[0] - 3) < 1e-6);
    assert.ok(Math.abs(column.magnitude[4] - 2) < 1e-6);
    assert.ok(Math.abs(column.phase[4] - 0.3) < 1e-6);
    assert.ok(Number.isNaN(column.phase[1]));
    assert.ok(Math.abs(stftPhaseAt(column.phase[4], 4, 16, 16, 'center') - (0.3 - Math.PI / 4)) < 1e-6);
    assert.equal(stftPhaseAt(column.phase[4], 4, 16, 16, 'dominant', 4, column.phase[4]), 0);
});

test('STFT marks windows crossing gaps and preserves windows that start exactly at a cut', () => {
    const result = analyse({ cuts: [16] });
    assert.ok(Number.isFinite(result.columns[0].magnitude[4]));
    assert.ok(Number.isNaN(result.columns[1].magnitude[4]));
    assert.ok(Number.isFinite(result.columns[2].magnitude[4]));
    const values = new Float32Array(32).fill(1);
    values[31] = NaN;
    assert.ok(Number.isNaN(analyse({ values }).columns[2].magnitude[0]));
});

test('the classic Worker transfers historical STFT columns and an exact off-grid live column', async () => {
    const vm = require('node:vm');
    const { buildHistoryWorkerSource } = require('../historyWorkers');
    const messages = [];
    const self = { postMessage: (message, transfers) => messages.push({ message, transfers }) };
    vm.runInNewContext(buildHistoryWorkerSource(), { self });
    const task = { kind: 'spectrogram', first: 0, windowPoints: 8, overlapPercent: 50,
        windowType: 'rectangular', values: Float32Array.from({ length: 16 }, (_, i) => Math.cos(2 * Math.PI * i / 4)) };
    await self.onmessage({ data: { id: 1, task } });
    const [{ message, transfers }] = messages;
    assert.equal(message.result.columns.length, 3);
    assert.ok(Math.abs(message.result.columns[1].magnitude[2] - 1) < 1e-6);
    assert.equal(transfers.length, 6);
    await self.onmessage({ data: { id: 2, task: { ...task, latestFirst: 5 } } });
    const { result } = messages[1].message;
    assert.deepEqual(Array.from(result.columns, column => column.first), [5]);
    assert.ok(Math.abs(result.columns[0].magnitude[2] - 1) < 1e-6);
    assert.ok(Math.abs(result.columns[0].phase[2] - Math.PI / 2) < 1e-6);
    assert.equal(messages[1].transfers.length, 2);
});

test('live STFT coalesces arrivals and exports the exact newest column while retaining a 0% history grid', async t => {
    const { StftStreamView, spectrogramCsv } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const { waveletCell } = require('../waveletPlot');
    const frames = new FrameBuffer(1, 128);
    const append = end => {
        for (let i = frames.length; i < end; i++) frames.append([Math.cos(Math.PI * i / 2)], undefined, '', i, i);
    };
    const jobs = [];
    const pool = { runTask(task) {
        return new Promise(resolve => jobs.push({ task, finish() {
            const processor = createStftProcessor(task);
            processor.step(Infinity);
            resolve(processor.result());
        } }));
    } };
    const plot = new StftStreamView(pool, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'phaseSpectrogram', stftWindowPoints: 8, stftStepEnabled: false,
        stftWindow: 'rectangular', stftOverlap: 75, stftFrequencyScale: 'linear', stftPhaseReference: 'start' };
    const draw = (paused = false) => plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }),
        settings, null, null, 32, 4, paused);
    const finish = async () => {
        jobs.shift().finish();
        await new Promise(resolve => setImmediate(resolve));
    };
    append(8); draw();
    append(26); draw();
    assert.equal(jobs.length, 1);
    await finish(); draw();
    assert.equal(plot.snapshot.lastColumnEnd, 8);
    assert.equal(jobs[0].task.first, 18);
    assert.equal(jobs[0].task.values.length, 8);
    await finish(); draw();
    assert.equal(plot.snapshot.lastColumnEnd, 26);
    assert.equal(plot.snapshot.lastColumnCenter, 21.5);
    assert.equal(plot.snapshot.presentation[1], 25.5 / 8);
    const rows = [];
    for await (const chunk of spectrogramCsv(plot.snapshot, [2, 4, 2, 2], 'degrees')) rows.push(chunk);
    const fields = rows.join('').trim().split('\n').at(-1).split(',');
    assert.equal(Number(fields[0]), 21.5 / 8);
    assert.ok(Math.abs(Math.abs(Number(fields[3])) - 180) < 1e-5);
    await finish(); draw();
    const cell = waveletCell(plot.snapshot, 20.75 / 8, 2);
    assert.ok(Math.abs(Math.abs(cell.phase) - Math.PI) < 1e-6);
    draw(true);
    assert.equal(plot.snapshot.lastColumnEnd, 24);
    assert.deepEqual(plot.snapshot.samples.map(column => column.first), [0, 8, 16]);
});

test('stepped STFT uses the actual window hop and submits the newest window after overshoot', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    const plot = new StftStreamView(null, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 15, stftStepEnabled: true,
        stftWindow: 'rectangular', stftOverlap: 75, stftFrequencyScale: 'linear' };
    const draw = (paused = false) => plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }),
        settings, null, null, 48, 6, paused);
    const append = end => {
        for (let i = frames.length; i < end; i++) frames.append([Math.cos(Math.PI * i / 2)], undefined, '', i, i);
    };
    const update = async (length, paused) => {
        append(length); draw(paused);
        await new Promise(resolve => setImmediate(resolve));
        draw(paused);
        return plot.snapshot.lastColumnEnd;
    };
    assert.equal(await update(15), 15);
    assert.equal(await update(18), 15);
    assert.equal(await update(19), 19);
    assert.equal(await update(25), 25);
    assert.equal(await update(27), 25);
    assert.equal(await update(27, true), 27);
    assert.equal(await update(28), 28);
});

test('a rolling sample buffer evicts history without clearing the completed live STFT cell', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 8);
    const plot = new StftStreamView(null, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 8, stftStepEnabled: true,
        stftWindow: 'rectangular', stftOverlap: 75, stftFrequencyScale: 'linear' };
    const draw = () => plot.update(frames, frames.length, i => ({ rate: 8, time: frames.frameOrdinalAt(i) / 8 }),
        settings, null, null, 8, 1, false);
    const append = end => {
        for (let i = frames.appendedFrames; i < end; i++) frames.append([Math.cos(Math.PI * i / 2)], undefined, '', i, i);
    };
    const update = async length => {
        append(length); draw();
        await new Promise(resolve => setImmediate(resolve));
        draw();
        return plot.snapshot?.lastColumnEnd;
    };
    assert.equal(await update(8), 8);
    assert.equal(await update(9), 8);
    assert.equal(await update(10), 10);
});

test('pending live STFT updates leave the fixed history grid available for backfill', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    const jobs = [];
    const plot = new StftStreamView({ runTask(task) {
        return new Promise(resolve => jobs.push({ task, finish() {
            const processor = createStftProcessor(task);
            processor.step(Infinity);
            resolve(processor.result());
        } }));
    } }, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 8, stftStepEnabled: false,
        stftWindow: 'rectangular', stftFrequencyScale: 'linear' };
    const draw = end => {
        for (let i = frames.length; i < end; i++) frames.append([Math.cos(Math.PI * i / 2)], undefined, '', i + 1, i);
        plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }), settings, null, null, 32, 4, false);
    };
    const settle = () => new Promise(resolve => setImmediate(resolve));
    draw(19); jobs.shift().finish(); await settle();
    draw(30);
    assert.equal(jobs[0].task.latestFirst, 22);
    assert.equal(jobs[1]?.task.requestFirst, 0);
    draw(31);
    assert.equal(jobs.length, 2);
    jobs.pop().finish(); await settle(); draw(31);
    assert.equal(plot.snapshot.lastColumnEnd, 19);
    assert.deepEqual(plot.snapshot.samples.map(column => column.first), [0, 8, 11]);
});

test('a focused STFT paints the ready live edge and submits the latest request before backfilling', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    const requests = [];
    const view = new StftStreamView({ runTask(task) {
        requests.push(task);
        const processor = createStftProcessor(task);
        processor.step(Infinity);
        return Promise.resolve(processor.result());
    } }, () => {});
    t.after(() => view.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 8, stftStepEnabled: false,
        stftWindow: 'rectangular', stftFrequencyScale: 'linear' };
    const draw = (end, currentOnly) => {
        for (let i = frames.length; i < end; i++) frames.append([Math.cos(i)], undefined, '', i + 1, i);
        view.update(frames, end, i => ({ rate: 8, time: i / 8 }), settings, null, null, 32, 4, false, true, currentOnly);
    };
    draw(19);
    await new Promise(resolve => setImmediate(resolve));
    draw(30, true);
    assert.equal(view.snapshot.lastColumnEnd, 19);
    assert.deepEqual(requests.map(task => task.latestFirst), [11, 22]);
    draw(30);
    assert.equal(requests.at(-1).requestFirst, 0);
});

test('a focused historical STFT requests its selected right edge before obsolete backfill', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    for (let i = 0; i < 64; i++) frames.append([Math.cos(i)], undefined, '', i + 1, i);
    const jobs = [];
    const view = new StftStreamView({ runTask(task, { signal }) {
        return new Promise(resolve => jobs.push({ task, signal, finish() {
            const processor = createStftProcessor(task);
            processor.step(Infinity);
            resolve(processor.result());
        } }));
    } }, () => {});
    t.after(() => view.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 8, stftStepEnabled: false,
        stftWindow: 'rectangular', stftFrequencyScale: 'linear' };
    const draw = (end, currentOnly) =>
        view.update(frames, end, i => ({ rate: 8, time: i / 8 }), settings, null, null, 32, 4, true, false, currentOnly);
    draw(24);
    assert.equal(jobs[0].task.requestFirst, 0);
    draw(48, true);
    assert.equal(jobs[0].signal.aborted, true);
    assert.equal(jobs[1].task.requestFirst, 40);
    assert.equal(jobs[1].task.requestEnd, 48);
    jobs[0].finish();
    await new Promise(resolve => setImmediate(resolve));
    draw(48, true);
    assert.equal(jobs.length, 2, 'completion of the obsolete read leaves the current read pending');
    jobs[1].finish();
    await new Promise(resolve => setImmediate(resolve));
    draw(48);
    assert.ok(view.snapshot.samples.some(column => column.first === 40));
    assert.ok(jobs[2].task.requestFirst < 40, 'remaining history can fill after the selected edge');
});

test('two STFT views share finished and pending columns and export the visible coefficient grid', async t => {
    const { StftStreamView, spectrogramCsv } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    for (let i = 0; i < 40; i++) frames.append([1 + Math.cos(2 * Math.PI * i / 4)], undefined, '', i, i);
    let submitted = 0;
    const pool = { async runTask(task) {
        submitted++;
        const job = createStftProcessor(task); job.step(Infinity); return job.result();
    } };
    const plots = [new StftStreamView(pool, () => {}), new StftStreamView(pool, () => {})];
    t.after(() => plots.forEach(plot => plot.clear()));
    const settings = { channel: 0, viewMode: 'phaseSpectrogram', stftWindowPoints: 8,
        stftWindow: 'rectangular', stftOverlap: 50, stftFrequencyScale: 'linear', stftPhaseReference: 'start' };
    const draw = (plot, options = {}) => plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }),
        { ...settings, ...options }, null, null, 40, 5, false);
    plots.forEach(plot => draw(plot));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(submitted, 1);
    plots.forEach(plot => draw(plot));
    await new Promise(resolve => setImmediate(resolve));
    plots.forEach(plot => draw(plot, { stftPhaseReference: 'end' }));
    assert.equal(submitted, 2, 'the second shared job only backfills the historical grid');
    assert.equal(plots[0].stream, plots[1].stream);
    assert.equal(plots[0].snapshot.lastColumnEnd, 40);
    const lines = [];
    for await (const line of spectrogramCsv(plots[0].snapshot, [0, 1, 2, 2], 'degrees')) lines.push(line);
    assert.match(lines.join(''), /^time_s,frequency_hz,amplitude,phase_deg,status\n/);
    assert.deepEqual(lines.join('').trim().split('\n').slice(1).map(line => line.split(',').slice(0, 2)),
        [['0.4375', '2'], ['0.9375', '2']]);
    draw(plots[1], { stftStepEnabled: false });
    assert.equal(plots[0].stream.hop, 4);
    assert.equal(plots[1].stream.hop, 8);
    assert.equal(plots[1].stream.parameters.overlapPercent, 0);
    frames.clear();
    draw(plots[0]);
    assert.equal(plots[0].snapshot, null);
});

test('releasing a view during STFT open closes the resulting backend subscription', async () => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const { createStftSubscriptions } = require('../backend/node_analysis_stft.cjs');
    const kernel = createStftSubscriptions();
    const frames = new FrameBuffer(2, 128);
    for (let i = 0; i < 32; i++) frames.append([Math.sin(i), Math.cos(i)], undefined, '', i, i);
    const settled = () => new Promise(resolve => setImmediate(resolve));
    const backend = { state: 'bound', session: 'session', supportsAnalysis: () => true,
        async runAnalysis(task, { signal } = {}) {
            const result = kernel.run(task);
            if (task.kind === 'spectrogram-open') {
                await settled();
                signal?.throwIfAborted();
            }
            return result;
        } };
    const view = new StftStreamView({ backend }, () => {});
    const draw = channel => view.update(frames, frames.length, i => ({ rate: 1000, time: i / 1000 }),
        { channel, viewMode: 'spectrogram', stftWindowPoints: 8, stftWindow: 'hann', stftRemoveDc: true },
        null, null, 32, 0, false);
    try {
        for (let i = 0; i < 64; i++) {
            draw(i % 2);
            view.clear();
            await settled();
        }
        draw(1);
        await settled();
        assert.ok(view.stream?.subscriptionId, view.error);
        assert.ok(view.stream?.liveColumn);
    } finally { view.clear(); }
});

test('STFT resumes a failed paused window after the same backend session reconnects', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    for (let i = 0; i < 40; i++) frames.append([Math.cos(i)], undefined, '', i, i);
    let reads = 0;
    const backend = {
        state: 'bound', session: 'same-session', socket: {}, supportsAnalysis: () => true,
        async runAnalysis(task) {
            if (task.kind === 'spectrogram-open') return { subscriptionId: 'subscription' };
            if (task.kind === 'spectrogram-close') return {};
            if (++reads === 2) {
                this.state = 'offline';
                this.socket = null;
                throw Object.assign(new Error('本地后端会话当前不可用'), { code: 'analysis-session-inactive' });
            }
            const job = createStftProcessor(task);
            job.step(Infinity);
            const result = job.result();
            if (reads === 1) result.columns.length = 1;
            return result;
        }
    };
    const plot = new StftStreamView({ backend }, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'phaseSpectrogram', stftWindowPoints: 8,
        stftWindow: 'rectangular', stftOverlap: 50, stftFrequencyScale: 'linear' };
    const draw = () => plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }),
        settings, null, null, 40, 5, true);
    const settled = () => new Promise(resolve => setImmediate(resolve));
    draw();
    await settled();
    draw();
    await settled();
    assert.equal(backend.state, 'offline');
    assert.equal(plot.snapshot.lastColumnEnd, 8);
    draw();
    backend.state = 'bound';
    backend.socket = {};
    draw();
    await settled();
    draw();
    assert.equal(reads, 3);
    assert.equal(plot.snapshot.lastColumnEnd, 40);
    assert.equal(plot.error, '');
});

test('STFT retries an evicted backend reference using the same locally retained sample window', async t => {
    const { StftStreamView } = require('../spectrogramPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const frames = new FrameBuffer(1, 128);
    for (let i = 0; i < 40; i++) frames.append([Math.sin(i)], undefined, '', i, i);
    frames.waveletCaptureReads = [{ first: 0, end: 40, stream: 'pcm', epoch: 1, offset: 0 }];
    const reads = [];
    const backend = { state: 'bound', session: 'session', supportsAnalysis: () => true, async runAnalysis(task) {
        if (task.kind === 'spectrogram-open') return { subscriptionId: '1' };
        if (task.kind === 'spectrogram-close') return {};
        reads.push(task);
        if (task.pcmRead) throw Object.assign(new Error('STFT 样点引用已过期'), { code: 'spectrogram-input-stale' });
        const job = createStftProcessor(task);
        job.step(Infinity);
        return job.result();
    } };
    const plot = new StftStreamView({ backend }, () => {});
    t.after(() => plot.clear());
    const settings = { channel: 0, viewMode: 'spectrogram', stftWindowPoints: 8,
        stftWindow: 'rectangular', stftOverlap: 50, stftFrequencyScale: 'linear' };
    const draw = () => plot.update(frames, frames.length, i => ({ rate: 8, time: i / 8 }),
        settings, null, null, 40, 5, false);
    draw();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 2);
    assert.ok(reads[0].pcmRead);
    assert.deepEqual(reads[1].values, frames.copyChannel(0, 32, 40));
    draw();
    assert.equal(plot.snapshot.lastColumnEnd, 40);
    assert.equal(plot.error, '');
});

test('capture and pause switch only the three wavelet modes between analyses', t => {
    const { AnalysisPlot } = require('../analysisPlot');
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const view = new AnalysisPlot(f.document.createElementNS('http://www.w3.org/2000/svg', 'svg'), 'wavelet',
        f.app.service.numericSource.frames, { channel: 0 });
    t.after(() => view.dispose());
    const modes = ['spectrogram', 'phaseSpectrogram', 'magnitude', 'signed', 'phase'];
    for (const [index, viewMode] of modes.entries()) {
        view.setSettings({ ...view.settings, viewMode, basis: viewMode === 'signed' ? 'mexicanHat' : 'morlet' });
        view.setPaused(false);
        assert.equal(view.showingStft, true);
        assert.equal(view.heatmapMode, index === 1 || index === 4 ? 'phase' : 'magnitude');
        view.setPaused(true);
        assert.equal(view.showingStft, index < 2);
    }
});

test('heatmap time labels slide left with their grid lines as the live window advances', async t => {
    const { AnalysisPlot } = require('../analysisPlot');
    const { FrameBuffer } = require('../frameBuffer');
    const { heatmapPixelGrid } = require('../waveletPlot');
    const { bootArrayApplication } = require('./helpers/widgetAppHarness');
    const f = bootArrayApplication(); t.after(() => f.app.dispose());
    const svg = f.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = new FrameBuffer(1, 128);
    const view = new AnalysisPlot(svg, 'wavelet', frames, {
        channel: 0, viewMode: 'magnitude', stftWindowPoints: 8, stftOverlap: 50, frequencyRows: 3
    }, 51, i => ({ time: i / 10, rate: 10 }));
    t.after(() => view.dispose());
    const append = end => {
        for (let i = frames.length; i < end; i++) frames.append([Math.sin(i)], undefined, '', i + 1, i * 100);
    };
    const draw = async () => {
        view.renderNow();
        await new Promise(resolve => setImmediate(resolve));
        view.renderNow();
    };
    const labelX = () => {
        const label = svg.querySelectorAll('text').find(node => node.textContent === '4 s');
        assert.ok(label, 'the same absolute time label remains visible');
        assert.ok(svg.querySelectorAll('line').some(node => node.getAttribute('x1') === node.getAttribute('x2') &&
            Math.abs(Number(node.getAttribute('x1')) - view.px(4)) < 1e-9), 'the grid line marks the time of its label');
        return Number(label.getAttribute('x'));
    };
    append(71);
    await draw();
    assert.ok(view.waveletDrawSnapshot?.result.stft);
    const before = labelX();
    const liveRight = view.range[1];
    assert.equal(liveRight, view.waveletDrawSnapshot.coverage[1]);
    assert.equal(heatmapPixelGrid(view, view.waveletDrawSnapshot).columns.at(-1), view.waveletDrawSnapshot.result.columns - 1);
    assert.ok(liveRight < 7, 'unprocessed samples may be ahead of the rendered edge');
    let finishBatch;
    view.spectrogram.pool = { runTask(task) {
        return new Promise(resolve => {
            finishBatch = () => {
                const processor = createStftProcessor(task);
                processor.step(Infinity);
                resolve(processor.result());
            };
        });
    } };
    append(75);
    view.renderNow();
    assert.ok(view.spectrogram.request);
    append(78);
    view.renderNow();
    assert.equal(view.range[1], liveRight, 'receiving samples alone must not open a blank strip on the right');
    finishBatch();
    await draw();
    assert.ok(Math.abs((before - labelX()) - view.area.width * .4 / 5) < 1e-9);
    assert.equal(view.range[1], view.waveletDrawSnapshot.coverage[1]);

    view.setPaused(true);
    await draw();
    assert.ok(view.waveletDrawSnapshot && !view.waveletDrawSnapshot.result.stft);
    assert.ok(Math.abs(view.range[0] - 2.7) < 1e-9);
    assert.equal(view.range[1], 7.7);
    const paused = labelX();
    await draw();
    assert.equal(labelX(), paused);
});
