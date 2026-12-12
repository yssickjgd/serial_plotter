const test = require('node:test');
const assert = require('node:assert/strict');
const { AnalysisSettings } = require('../analysisSettings');
const { histogramBins, HistogramWindow, readPairs, trajectory, equalRanges, AnalysisPlot, runWorkspacePairSpectrum } = require('../analysisPlot');
const { FrameBuffer } = require('../frameBuffer');
const { SynchronizedFrames } = require('../engineFrames');
const { WorkspaceChannelCapture, workspaceFftFrames } = require('../workspaceChannels');
const { createHistoryTaskProcessor } = require('../historyWorkers');
const { bootArrayApplication } = require('./helpers/widgetAppHarness');

const histogram = input => new HistogramWindow(AnalysisSettings.normalize('histogram', input));

test('an explicit calculation window caps a paired spectrum while the XY trajectory shows the whole presentation window', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 128 }, (_, i) => [Math.sin(i), Math.cos(i)]));
    const settings = { viewMode: 'phase', computeWindowPoints: 32 };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 128, () => ({ rate: 1000 }));
    t.after(() => view.dispose());
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 32);
    assert.equal(view.fftSize, 16);
    view.setSettings({ ...settings, viewMode: 'trajectory' });
    view.renderNow(true);
    assert.equal(view.traces[0].samples.length, 128);
});

test('only the pointer that started an SVG box zoom can finish it, and pointer cancellation discards it', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const view = new AnalysisPlot(svg, 'xy', framesWith([[0, 1], [1, 2], [2, 1]]));
    t.after(() => view.dispose()); view.renderNow();
    const send = (type, pointerId, clientX, clientY) =>
        svg.dispatchEvent({ type, button: 0, pointerId, clientX, clientY });
    send('pointerdown', 1, 250, 175);
    send('pointerdown', 2, 300, 200); send('pointerup', 2, 400, 275);
    assert.ok(view.drag, 'the first pointer still owns its selection');
    assert.ok(!view.zoom);
    send('pointercancel', 1, 400, 275); send('pointerup', 1, 400, 275);
    assert.ok(!view.drag);
    assert.ok(!view.zoom);
});

test('XY spectrum modes plot paired gain, phase and coherence at a shared frequency and export the active mode', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => {
        const angle = 2 * Math.PI * i / 8;
        return [Math.cos(angle), .5 * Math.cos(angle + Math.PI / 2)];
    }));
    const settings = { viewMode: 'phase', fftWindow: 'rectangular' };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 64, () => ({ rate: 800 }));
    t.after(() => view.dispose());
    view.renderNow();
    const axisTitles = />\s*(?:X|Y|幅度比（Y \/ X）|增益（dB）|相位差（[^）]*）|相干度|频率（[^）]*）)\s*<\/text>/u;
    assert.match(svg.textContent, / rad/);
    assert.match(svg.textContent, / Hz/);
    assert.doesNotMatch(view.exportSvg(), axisTitles);
    assert.ok(Math.abs(view.spectra[0].values[4] - Math.PI / 2) < 1e-9);
    assert.equal(view.frequencyAtBin(4), 100);
    assert.equal(view.spectra[0].blocks, 3);
    view.setSettings({ ...settings, viewMode: 'gain' }); view.renderNow();
    assert.ok(Math.abs(view.spectra[0].values[4] - .5) < 1e-9);
    assert.equal(view.frequencyAtBin(4), 100);
    svg.dispatchEvent({ type: 'pointermove', clientX: view.px(view.binToAxis(4)) + .5, clientY: view.py(.5) });
    assert.ok(view.overlay.querySelectorAll('text').some(node => node.textContent.endsWith(': 0.5')));
    assert.doesNotMatch(view.exportSvg(), axisTitles);
    view.setSettings({ ...settings, viewMode: 'gain', gainUnit: 'db', gainDbYAuto: false, gainDbYMin: -30, gainDbYMax: 0 });
    view.renderNow();
    assert.ok(Math.abs(view.spectra[0].values[4] + 6.020599913279624) < 1e-9);
    assert.deepEqual(view.range.slice(2), [-30, 0]);
    assert.doesNotMatch(view.exportSvg(), axisTitles);
    view.setSettings({ ...view.settings, gainUnit: 'db10' }); view.renderNow();
    assert.ok(Math.abs(view.spectra[0].values[4] + 3.010299956639812) < 1e-9);
    assert.deepEqual(view.range.slice(2), [-30, 0]);
    view.setSettings(settings, 32); view.renderNow();
    assert.equal(view.fftSize, 16);
    assert.equal(view.frequencyAtBin(2), 100);
    view.setSettings({ ...settings, viewMode: 'coherence', freqXScale: 'bins-log' });
    view.renderNow();
    assert.ok(Math.abs(view.spectra[0].values[2] - 1) < 1e-9);
    assert.deepEqual(view.range.slice(2), [0, 1]);
    assert.doesNotMatch(view.exportSvg(), axisTitles);
    view.setSettings(settings, 128); view.renderNow();
    assert.equal(view.spectra[0].fftSize, 32);
    assert.ok(Math.abs(view.spectra[0].values[4] - Math.PI / 2) < 1e-9);
    view.setFrames(framesWith([[1, -1]], 2)); view.renderNow();
    assert.match(svg.textContent, /至少需要 2 段/);
    view.setFrames(frames);
    view.setSettings({ viewMode: 'trajectory' }); view.renderNow();
    assert.ok(view.hitPoints.length > 0);
    assert.doesNotMatch(view.exportSvg(), axisTitles);
});

test('wheel zoom eases in logarithmic space and reuses the spectrum until the target is reached', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => [Math.cos(i), Math.sin(i)]));
    const view = new AnalysisPlot(svg, 'xy', frames,
        { viewMode: 'gain', gainUnit: 'ratio-log', gainYAuto: false, gainYMin: .01, gainYMax: 100 }, 64, () => ({ rate: 800 }));
    t.after(() => view.dispose()); view.renderNow();
    let now = 0, id = 0, updates = 0;
    const queued = new Map();
    Object.assign(env.window, {
        performance: { now: () => now },
        requestAnimationFrame: callback => { queued.set(++id, callback); return id; },
        cancelAnimationFrame: id => queued.delete(id)
    });
    const advance = time => {
        now = time;
        const callbacks = [...queued.values()];
        queued.clear();
        callbacks.forEach(callback => callback(time));
        view.renderNow();
    };
    const update = view.updateSpectra.bind(view);
    view.updateSpectra = (...args) => { updates++; return update(...args); };
    const { right, top, bottom } = view.area;
    svg.dispatchEvent({ type: 'wheel', clientX: right + 5, clientY: (top + bottom) / 2, deltaY: -100 });
    assert.equal(view.zoom, undefined);
    advance(30);
    const [low, high] = view.range.slice(2);
    assert.ok(low > .01 && high < 100 && high > Math.pow(100, .8));
    assert.ok(Math.abs(low * high - 1) < 1e-12);
    assert.equal(updates, 0);
    advance(112);
    assert.equal(updates, 0);
    advance(200);
    assert.ok(Math.abs(view.range[3] - Math.pow(100, .8)) < 1e-9);
    assert.equal(updates, 1);
});

test('analysis view resets through intermediate bounds on right click, double click, and Home or Escape', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => [Math.cos(i), Math.sin(i)]));
    const view = new AnalysisPlot(svg, 'xy', frames,
        { viewMode: 'gain', gainUnit: 'ratio-log', gainYAuto: false, gainYMin: .01, gainYMax: 100 }, 64, () => ({ rate: 800 }));
    t.after(() => view.dispose()); view.renderNow();
    let now = 0, next = 0, updates = 0;
    const callbacks = new Map();
    Object.assign(env.window, { performance: { now: () => now },
        requestAnimationFrame(fn) { callbacks.set(++next, fn); return next; },
        cancelAnimationFrame(id) { callbacks.delete(id); } });
    const advance = ms => {
        now += ms;
        const pending = [...callbacks.values()];
        callbacks.clear();
        for (const fn of pending) fn(now);
        view.renderNow();
    };
    const update = view.updateSpectra.bind(view);
    view.updateSpectra = (...args) => { updates++; return update(...args); };
    const full = [...view.range];
    for (const trigger of [{ type: 'contextmenu' }, { type: 'dblclick' }, { type: 'keydown', key: 'Home' },
        { type: 'keydown', key: 'Escape' }]) {
        view.setZoom([full[1] / 4, full[1] / 2], [.1, 10]); view.renderNow();
        updates = 0;
        svg.dispatchEvent(trigger);
        advance(70);
        assert.ok(view.range[1] > full[1] / 2 && view.range[1] < full[1]);
        assert.ok(view.range[3] > 10 && view.range[3] < 100);
        assert.equal(updates, 0);
        advance(130);
        assert.equal(view.zoom, null);
        assert.deepEqual(view.range, full);
        assert.equal(updates, 1);
    }
});

test('Shift wheel in a logarithmic spectral Y axis preserves the ratio between its bounds', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => [Math.cos(i), Math.sin(i)]));
    const settings = { viewMode: 'gain', gainUnit: 'ratio-log', gainYAuto: false, gainYMin: .01, gainYMax: 100 };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 64, () => ({ rate: 800 }));
    t.after(() => view.dispose());
    view.renderNow();
    view.applyZoom([...view.range.slice(0, 2), .1, 10]); view.renderNow();
    const originalX = view.range.slice(0, 2), { right, top, bottom } = view.area;
    svg.dispatchEvent({ type: 'wheel', clientX: right + 5, clientY: (top + bottom) / 2,
        shiftKey: true, deltaY: -1, deltaMode: 2 });
    view.renderNow();
    assert.deepEqual(view.range.slice(0, 2), originalX);
    assert.equal(view.range[3], 100);
    assert.ok(Math.abs(view.range[3] / view.range[2] - 100) < 1e-9);
});

test('gain and phase mark the X and Y channel peaks at measured curve points', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => {
        const a = Math.PI * i / 4, b = Math.PI * i / 8;
        return [Math.cos(a) + .25 * Math.cos(b), .5 * Math.cos(a) + Math.cos(b + .3)];
    }));
    const settings = { viewMode: 'gain', fftWindow: 'rectangular', freqXScale: 'bins-log', traceMode: 'line' };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 64, () => ({ rate: 800 }), null,
        i => ['#ff0099', '#0088ee'][i]);
    t.after(() => view.dispose());
    const markers = () => svg.querySelectorAll('circle').filter(node => node.getAttribute('data-spectrum-peak'));
    for (const viewMode of ['gain', 'phase']) {
        view.setSettings({ ...settings, viewMode }); view.renderNow();
        const found = markers();
        assert.deepEqual(found.map(node => node.getAttribute('stroke')), ['#ff0099', '#0088ee']);
        for (const [i, bin] of [4, 2].entries()) {
            assert.equal(found[i].getAttribute('fill'), 'none');
            assert.ok(Math.abs(Number(found[i].getAttribute('cx')) - view.px(view.binToAxis(bin))) < 1e-9);
            assert.ok(Math.abs(Number(found[i].getAttribute('cy')) - view.py(view.spectra[0].values[bin])) < 1e-9);
        }
        assert.match(view.exportSvg(), /data-spectrum-peak="x"/);
    }
    view.applyZoom([view.binToAxis(3), view.binToAxis(6)]); view.renderNow();
    assert.deepEqual(markers().map(node => node.getAttribute('data-spectrum-peak')), ['x']);
    view.resetZoom();
    view.setFrames(framesWith(Array.from({ length: 64 }, (_, i) => [Math.cos(Math.PI * i / 4), Math.cos(Math.PI * i / 8)])));
    view.renderNow();
    assert.equal(markers().length, 2);
    assert.ok(markers().every(node => node.getAttribute('stroke-dasharray') && /暂无有效谱值/.test(node.textContent)));
});

test('switching phase units preserves the current X and Y zoom', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 32 }, (_, i) => [Math.cos(i), Math.sin(i)]));
    const settings = { viewMode: 'phase', phaseYAuto: false };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 64);
    t.after(() => view.dispose());
    view.renderNow();
    const x = [Math.log10(2), Math.log10(6)];
    view.applyZoom([...x, -1, 1]); view.renderNow();
    assert.deepEqual(view.range, [...x, -1, 1]);
    view.setSettings({ ...settings, phaseUnit: 'degrees' }); view.renderNow();
    assert.deepEqual(view.range, [...x, -180 / Math.PI, 180 / Math.PI]);
    svg.dispatchEvent({ type: 'contextmenu' }); view.renderNow();
    assert.deepEqual(view.range.slice(2), [-180, 180]);
});

test('gain log Y uses original ratio ticks, geometric hover and the same zoom as waveform', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const settings = { viewMode: 'gain', gainUnit: 'ratio-log', gainYAuto: false, gainYMin: .01, gainYMax: 100,
        freqXScale: 'bins-linear' };
    const view = new AnalysisPlot(svg, 'xy', framesWith([[0, 0], [1, 1]]), settings, 32);
    t.after(() => view.dispose());
    view.updateSpectra = () => {};
    function publish(values) {
        view.publishSpectra([{ pair: view.settings.pairs[0], fftSize: 16, blocks: 2, gain: Float64Array.from(values) }], 'fixture', 800);
        view.renderNow();
    }
    publish([NaN, .01, 100, NaN, NaN, NaN, NaN, NaN, .01]);
    const { left, right, top, height, bottom } = view.area;
    const center = top + height / 2, x = view.px(1.5);
    assert.equal(view.yScale, 'log');
    assert.ok(Math.abs(view.py(1) - center) < 1e-9);
    svg.dispatchEvent({ type: 'pointermove', clientX: x, clientY: center });
    assert.ok(view.overlay.querySelectorAll('text').some(node => node.textContent.endsWith(': 1')));
    svg.dispatchEvent({ type: 'wheel', deltaY: -1, clientX: right + 10, clientY: center });
    view.renderNow();
    assert.ok(Math.abs(view.coords(left, center)[1] - 1) < 1e-9);
    assert.ok(Math.abs(view.range[2] * view.range[3] - 1) < 1e-9);
    assert.deepEqual(view.range.slice(0, 2), [0, 8]);
    svg.dispatchEvent({ type: 'contextmenu' }); view.renderNow();
    assert.deepEqual(view.range.slice(2), [.01, 100]);

    view.setSettings({ ...settings, gainYMin: 0 });
    publish([NaN, 0, .1, NaN, 100, NaN, NaN, NaN, .01]);
    assert.deepEqual(view.yScale, { type: 'log-linear', linearThreshold: 1 });
    assert.equal(view.py(0), bottom);
    view.applyZoom([0, 3, 0, 50]); view.renderNow();
    assert.deepEqual(view.yScale, { type: 'log-linear', linearThreshold: 1 });
    assert.equal(view.py(0), bottom);
    view.setSettings({ ...settings, gainYAuto: true });
    publish([NaN, 0, .01, NaN, 100, NaN, NaN, NaN, .01]);
    assert.equal(view.yScale, 'log');
    assert.ok(view.range[2] > 0 && view.range[2] < .01 && view.range[3] > 100);
    assert.equal(view.py(0), bottom);
});

test('gapped pairs fall back independently and plot their peaks on the same frequency axis', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => {
        const t = 2 * Math.PI * i / 8;
        const x = Math.cos(t), y = Math.cos(t + Math.PI / 2);
        return [x, y, i < 12 || i >= 52 ? y : NaN];
    }));
    const settings = { viewMode: 'phase', fftWindow: 'rectangular', pairs: [{ x: 0, y: 1 }, { x: 0, y: 2 }] };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 64, () => ({ rate: 800 }));
    t.after(() => view.dispose());
    view.renderNow();
    assert.deepEqual(view.spectra.map(spectrum => [spectrum.fftSize, spectrum.blocks]), [[32, 3], [8, 4]]);
    assert.ok(view.spectra.every(spectrum => Math.abs(spectrum.values[spectrum.fftSize / 8] - Math.PI / 2) < 1e-9));
    assert.match(svg.textContent, /8 点\/段/);
    assert.equal(view.spectrumBin(1, view.spectra[1]), 4);
    view.setSettings({ ...settings, viewMode: 'coherence', freqXScale: 'bins-log' });
    view.renderNow();
    assert.ok(view.spectra.every(spectrum => Math.abs(spectrum.values[spectrum.fftSize / 8] - 1) < 1e-9));
    assert.doesNotMatch(view.exportSvg(), />频率（参考 Bin）<\/text>/);
    svg.dispatchEvent({ type: 'pointermove', clientX: view.px(view.binToAxis(4)), clientY: view.py(.5) });
    assert.match(view.overlay.textContent, /X 4 参考 Bin/);
});

test('phase difference unwraps to the nearest cycle across undefined bins without drawing across the gap', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith([[0, 0], [1, 1]]);
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'phase' }, 32);
    t.after(() => view.dispose());
    view.updateSpectra = () => {};
    const wrapped = [NaN, -170, 170, 10, -150, NaN, NaN, 160, 140];
    const unwrapped = [NaN, -170, -190, -350, -510, NaN, NaN, -560, -580];
    for (const [phaseUnit, phaseUnwrap] of [['radians', true], ['degrees', true], ['degrees', false]]) {
        view.setSettings({ viewMode: 'phase', phaseUnit, phaseUnwrap });
        view.publishSpectra([{
            pair: view.settings.pairs[0], fftSize: 16, blocks: 2, recovered: 0, samples: 32,
            phase: Float64Array.from(wrapped, degrees => degrees * Math.PI / 180)
        }], 'fixture', 800);
        view.renderNow();
        const actual = Array.from(view.spectra[0].values,
            value => Math.round(phaseUnit === 'degrees' ? value : value * 180 / Math.PI));
        assert.deepEqual(actual, phaseUnwrap ? unwrapped : wrapped);
        const trace = svg.querySelectorAll('path').find(path => path.getAttribute('stroke') === view.settings.pairs[0].color);
        const line = trace.getAttribute('d');
        assert.equal((line.match(/M/g) ?? []).length, phaseUnwrap ? 2 : 3);
    }
});

test('coherence auto range keeps roundoff in identical-channel spectra from filling the plot', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    let state = 34567;
    const frames = framesWith(Array.from({ length: 2048 }, () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const value = state / 2 ** 32 - .5;
        return [value, value];
    }));
    const view = new AnalysisPlot(svg, 'xy', frames, {
        viewMode: 'coherence', freqXScale: 'hz-linear', coherenceYAuto: true, computeWindowPoints: 2048
    }, 2048, () => ({ rate: 48000 }));
    t.after(() => view.dispose());
    view.renderNow(true);

    const values = Array.from(view.spectra[0].values).filter(Number.isFinite);
    const lower = Math.min(...values), upper = Math.max(...values);
    assert.ok(lower < upper && upper - lower <= 1e-14, 'the fixture includes roundoff around unit coherence');
    assert.ok(view.range[2] <= .95);
    assert.equal(view.range[3], 1);
    assert.ok(Math.abs(view.py(lower) - view.py(upper)) < .1);
    const yLabels = svg.querySelectorAll('text').filter(label => Number(label.getAttribute('x')) > view.area.right);
    assert.ok(new Set(yLabels.map(label => label.textContent)).size > 1);
});

test('spectrum wheels use the right Y scale and preserve fixed bounds when zooming X', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const frames = framesWith([[0, 0], [1, 1]]);
    for (const [mode, scale, fixed, lower, upper] of [
        ['phase', 'hz-linear', [-3, 3], -.6, .6],
        ['coherence', 'hz-log', [0, 1], .2, .6]
    ]) {
        const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const settings = {
            viewMode: mode, freqXScale: scale, traceMode: 'points',
            phaseUnwrap: false, phaseYAuto: true, phaseYMin: -3, phaseYMax: 3, coherenceYAuto: true
        };
        const view = new AnalysisPlot(svg, 'xy', frames, settings, 32, () => ({ rate: 800 }));
        t.after(() => view.dispose());
        view.updateSpectra = () => {};
        const pair = view.settings.pairs[0];
        const makeSpectrum = (fftSize, values) => ({
            pair, fftSize, blocks: 2, phase: Float64Array.from(values), coherence: Float64Array.from(values)
        });
        const values = mode === 'phase'
            ? [2.5, -.2, -.3, -.4, 0, .25, .3, .4, -2.5]
            : [.9, .9, .3, .35, .4, .45, .5, .8, .95];
        const sparse = mode === 'phase' ? [2.8, -.5, .5, .35, -2.8] : [.88, .25, .55, .5, .99];
        const publish = () => view.publishSpectra([makeSpectrum(16, values), makeSpectrum(8, sparse)], 'fixture', 800);
        const wheelIn = (y = .25) => svg.dispatchEvent({ type: 'wheel', deltaY: -1,
            clientX: view.area.left + view.area.width / 2, clientY: view.area.top + view.area.height * y });
        publish();
        view.renderNow();
        const full = view.range.slice();
        wheelIn(); view.renderNow();
        const zoomed = view.range.slice();
        assert.ok(zoomed[0] > full[0] && zoomed[1] < full[1], mode);
        assert.ok(zoomed[2] > lower && zoomed[3] < upper, mode);
        const known = mode === 'phase' ? [-.5, .5] : [.25, .55];
        assert.ok(zoomed[2] <= known[0] && zoomed[3] >= known[1], mode);
        view.resetZoom(); view.renderNow();
        wheelIn(.8); view.renderNow();
        assert.deepEqual(view.range, zoomed, 'automatic Y follows the frequency band and ignores the cursor height');

        view.setSettings({ ...settings, [mode + 'YAuto']: false });
        publish(); view.renderNow();
        assert.deepEqual(view.range.slice(2), fixed);
        wheelIn(); view.renderNow();
        assert.deepEqual(view.range.slice(2), fixed);
        const frequency = view.range.slice(0, 2);
        assert.ok(svg.querySelectorAll('text').some(label => label.getAttribute('text-anchor') === 'start' &&
            Number(label.getAttribute('x')) > view.area.right && Number(label.getAttribute('y')) > view.area.top));
        const verticalAnchor = view.area.top + view.area.height * .25;
        svg.dispatchEvent({ type: 'wheel', deltaY: -1, clientX: view.area.right + 12, clientY: verticalAnchor });
        view.renderNow();
        assert.deepEqual(view.range.slice(0, 2), frequency);
        assert.ok(view.range[2] > fixed[0] && view.range[3] < fixed[1]);
        const [, value] = view.coords(view.area.left, verticalAnchor);
        assert.ok(Math.abs(value - (fixed[0] * .25 + fixed[1] * .75)) < 1e-12);

        view.setSettings({ ...settings, traceMode: 'line' });
        publish(); view.renderNow();
        view.applyZoom([view.binToAxis(3.25), view.binToAxis(3.75)]); view.renderNow();
        const [min, max] = mode === 'phase' ? [-.4, .5] : [.3, .6];
        assert.ok(view.range[2] > min && view.range[3] < max, 'auto Y fits the clipped lines between bins');
    }
});

test('spectrum hover shows cursor coordinates and each curve value at its plotted position', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const frames = framesWith([[0, 0, 0], [1, 1, 1]]);
    frames.channelNames = ['采样', 'yaw', '参考'];
    for (const [viewMode, freqXScale, mouseY, values, markers, expectedTip] of [
        ['phase', 'hz-log', 0, [[1, 2], [-1, -2]], ['采样 / yaw: 1.5 rad', '采样 / 参考: -1.5 rad'], ['X 122.474 Hz', 'Y 0 rad']],
        ['coherence', 'bins-linear', .9, [[.3, .5], [.5, .7]], ['采样 / 参考: 0.6', '采样 / yaw: 0.4'], ['X 2.5 Bin', 'Y 0.9']]
    ]) {
        const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const settings = { viewMode, freqXScale, pairs: [{ x: 0, y: 1 }, { x: 0, y: 2 }] };
        const view = new AnalysisPlot(svg, 'xy', frames, settings, 32);
        t.after(() => view.dispose());
        view.updateSpectra = () => {};
        const publish = pairs => {
            view.publishSpectra(pairs.map(([left, right], i) => {
                const data = Float64Array.from([0, NaN, left, right, NaN, NaN, NaN, NaN, 0]);
                return { pair: view.settings.pairs[i], fftSize: 16, blocks: 2, phase: data, coherence: data };
            }), 'fixture', 800);
            view.renderNow();
        };
        publish(values);
        const axis = (view.binToAxis(2) + view.binToAxis(3)) / 2;
        const move = binAxis => svg.dispatchEvent({ type: 'pointermove', clientX: view.px(binAxis), clientY: view.py(mouseY) });
        move(axis);
        const labels = () => view.overlay.querySelectorAll('text').map(node => node.textContent);
        assert.deepEqual(labels(), [...markers, ...expectedTip]);
        assert.equal(view.overlay.querySelectorAll('line').length, 2);
        const circles = view.overlay.querySelectorAll('circle');
        assert.equal(circles.length, 2);
        for (const [i, [left, right]] of values.entries()) {
            const marker = circles.find(node => node.getAttribute('fill') === view.settings.pairs[i].color);
            assert.ok(marker);
            assert.ok(Math.abs(Number(marker.getAttribute('cx')) - view.px(axis)) < 1e-8);
            assert.ok(Math.abs(Number(marker.getAttribute('cy')) - view.py((left + right) / 2)) < 1e-8);
        }
        move(view.binToAxis(4));
        assert.equal(view.overlay.querySelectorAll('circle').length, 0);
        assert.equal(labels().length, 2, 'cursor coordinates remain visible over a gap');

        view.setSettings({ ...settings, traceMode: 'points' });
        publish(values);
        const first = view.binToAxis(2);
        move((first + axis) / 2);
        assert.ok(view.overlay.querySelectorAll('circle').every(marker => Number(marker.getAttribute('cx')) === view.px(first)));
        assert.equal(view.overlay.querySelectorAll('circle').length, 2);

        if (viewMode === 'phase') {
            view.setSettings({ ...settings, phaseUnwrap: false });
            publish([[2.9, -2.9]]);
            move(axis);
            assert.deepEqual(labels(), expectedTip, 'wrapped phase jumps have no interpolated hover values');
        }
    }
});

test('after clear the log axis starts at the first bin of the available FFT, including a one-point spectrum', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 48 }, (_, i) => [Math.cos(i), Math.sin(i)]), 64);
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'phase', freqXScale: 'hz-log' }, 5000, () => ({ rate: 1024 }));
    t.after(() => view.dispose());
    view.renderNow();
    view.applyZoom([.2, .5, -1, 1]);
    frames.clear();
    view.clear();
    for (const value of [1, -1, 1]) frames.append([value, -value]);
    view.renderNow();
    assert.equal(view.axisFftSize, 2);
    assert.equal(view.frequencyAtBin(1), 512);
    assert.equal(view.px(view.binToAxis(view.spectrumBin(1, view.spectra[0]))), view.area.left);
    assert.equal(view.zoom, null);
    assert.doesNotMatch(view.exportSvg(), /NaN|Infinity/);
    for (let i = 0; i < 100; i++) frames.append([Math.cos(i), Math.sin(i)]);
    view.renderNow();
    assert.equal(view.axisFftSize, 32);
    assert.equal(view.frequencyAtBin(1), 32);
    assert.equal(view.px(view.binToAxis(view.spectrumBin(1, view.spectra[0]))), view.area.left);
});

test('XY spectrum keeps historical grid rates and never joins FFT blocks across a segment boundary', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = new SynchronizedFrames(2, 128, { sampleRate: 1000 });
    const append = (count, start, step) => {
        for (let i = 0; i < count; i++) {
            const angle = 2 * Math.PI * i / 8;
            frames.ingest(start + step * i, [[0, Math.cos(angle)], [1, Math.sin(angle)]], { order: start + i });
        }
    };
    append(64, 0, 1);
    frames.stop();
    append(16, 64, 1);
    frames.stop();
    frames.updateSynchronization({ sampleRate: 500 });
    append(48, 100, 2);
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence' }, 64);
    t.after(() => view.dispose());
    view.renderNow();
    assert.equal(view.frequencyRate, 500);
    assert.equal(view.spectra[0].blocks, 2);
    view.setPaused(true);
    view.jumpToFrame(79); view.renderNow();
    assert.equal(view.frequencyRate, 1000);
    assert.equal(view.spectra[0].blocks, 2, 'the sixteen samples after restart cannot bridge the previous run');
});

test('raw-only Lissajous selects the slower delivered source and keeps formula and paused windows on the published grid', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const capture = new WorkspaceChannelCapture({ mappings: [
        { sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'x', color: '#ff0000' },
        { sourceId: 'serial-2', channelId: 'raw:1', number: 1, name: 'y', color: '#00ff00' }
    ], channelDefinitions: [{ type: 'formula', number: 3, expression: 'CH1 * 2' }],
    methods: { primary: 'nearest', 'serial-2': 'spline' }, holdMs: 500, waitMs: 500 }, 96);
    t.after(() => capture.dispose());
    const packets = Array.from({ length: 88 }, (_, i) => {
        const angle = Math.PI * i / 4;
        const values = [[0, Math.cos(angle)]];
        if (i < 80) values.push([1, Math.cos(angle + .5)]);
        return event(i, i, values);
    });
    capture.ingest(packets, true, -1);
    const frames = capture.numericSource.frames;
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'phase', fftWindow: 'rectangular',
        pairs: [{ x: 0, y: 1 }, { x: 0, y: 2 }] }, 32);
    t.after(() => view.dispose());
    view.renderNow();
    const [raw, calculated] = view.settings.pairs;
    assert.equal(frames.length, 0);
    assert.equal(view.spectrumProgress.get(raw).bounds.last, 79);
    assert.equal(view.spectra[0].samples, 32);
    assert.ok(Math.abs(view.spectra[0].values[2] - .5) < 1e-12);
    assert.equal(view.spectrumProgress.get(calculated).count, 0);

    capture.ingest([], true, 31);
    view.renderNow();
    assert.equal(view.spectrumProgress.get(raw).bounds.last, 79);
    assert.equal(view.spectrumProgress.get(calculated).bounds.last, 31);
    assert.equal(frames.getValue(2, 31), frames.getValue(0, 31) * 2);
    view.setPaused(true);
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 32);
    assert.ok(Math.abs(view.spectra[0].values[2] - .5) < 1e-12);
    assert.equal(frames.length, 32, 'the live raw spectrum never adds synchronized rows');
    view.setPaused(false);
    view.renderNow(true);
    assert.equal(view.spectrumProgress.get(raw).bounds.last, 79);
});

test('live raw-only Welch uses the configured interpolation and preserves an explicit gap with hold recovery', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const capture = new WorkspaceChannelCapture({ mappings: [
        { sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'x', color: '#ff0000' },
        { sourceId: 'serial-2', channelId: 'raw:1', number: 1, name: 'y', color: '#00ff00' }
    ], methods: { primary: 'linear', 'serial-2': 'hold' }, holdMs: 500, waitMs: 500 }, 64);
    t.after(() => capture.dispose());
    const input = [];
    for (let i = 0; i < 48; i++) {
        if (i % 2 === 0) input.push(event(i, i, [[0, i]]));
        if (i < 24 || i >= 32) input.push(event(i, i, [[1, i * 2]], { sourceId: 'serial-2', breakBefore: i === 32 || i === 47 }));
    }
    input.push(event(48, 48, [[0, 48]]));
    capture.ingest(input, true, 10);
    const frames = capture.numericSource.frames, jobs = [];
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'gain', fftOverlap: 0 }, 48, () => ({ rate: 1000 }), {
        runTask(task) { jobs.push(task); return new Promise(() => {}); }
    });
    t.after(() => view.dispose());
    view.renderNow();
    assert.equal(jobs.length, 1);
    const actual = jobs[0].segments.map(({ x, y }) => [[...x], [...y]]);
    const run = (first, length) => {
        const values = Array.from({ length }, (_, i) => first + i);
        return [values, values.map(value => value * 2)];
    };
    assert.deepEqual(actual, [run(0, 24), run(32, 15)]);
    view.renderNow(true);
    assert.equal(view.spectrumProgress.get(view.settings.pairs[0]).bounds.last, 47);
    assert.equal(view.spectra[0].lastPairedTime, 46, 'the last isolated sample has no FFT block');
});

test('worker synchronization snapshots recreate the same spectrum, gaps and recovery counts', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const capture = new WorkspaceChannelCapture({ mappings: [
        { sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'x', color: '#ff0000' },
        { sourceId: 'serial-2', channelId: 'raw:1', number: 1, name: 'y', color: '#00ff00' }
    ], sampleRate: 48000, methods: { primary: 'nearest', 'serial-2': 'spline' }, holdMs: 10, waitMs: 5 }, 24000);
    t.after(() => capture.dispose());
    capture.ingest(Array.from({ length: 601 }, (_, i) => ({
        time: i,
        values: [[0, Math.sin(i / 20)], [1, Math.cos(i / 20)]],
        origin: i === 270 ? { breakBefore: true } : {}
    })).filter(({ time }) => time < 260 || time >= 270));
    const frames = capture.numericSource.frames, settings = { viewMode: 'coherence', pairs: [{ x: 0, y: 1 }] };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, frames.length, () => ({ rate: 48000 }));
    t.after(() => view.dispose());
    view.setPaused(true);
    view.renderNow(true);
    const reference = view.spectra[0];
    assert.ok(reference.blocks >= 2 && reference.recovered > 0 && reference.samples < frames.length);
    let submitted;
    view.spectrumPool = { historyModule: 'historyWorker', runTask(task) {
        submitted = structuredClone(task);
        const processor = createHistoryTaskProcessor(submitted, { runWorkspacePairSpectrum, workspaceFftFrames });
        processor.step(Infinity);
        return Promise.resolve(processor.result());
    } };
    view.resetSpectrum();
    view.renderNow();
    await new Promise(setImmediate);
    assert.equal(submitted.workspacePair.length, 2);
    assert.deepEqual(view.spectra[0], reference);
});

test('live XY spectra keep one job in flight and skip superseded input windows', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 32 }, (_, i) => [i, -i]), 64);
    const jobs = [];
    const pool = { runTask(task) { return new Promise(resolve => jobs.push({ task, resolve })); } };
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence' }, 32, () => ({ rate: 800 }), pool);
    t.after(() => view.dispose());
    view.renderNow();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].task.segments[0].x.length, 32, 'single-source data uses the received samples directly');
    assert.match(svg.textContent, /正在计算/);
    frames.append([32, -32]); view.renderNow();
    frames.append([33, -33]); view.renderNow();
    assert.equal(jobs.length, 1);
    const result = value => ({ blocks: 3, phase: new Float64Array(9), coherence: new Float64Array(9).fill(value) });
    jobs[0].resolve(result(.25));
    await new Promise(setImmediate);
    view.renderNow();
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].task.segments[0].x.at(-1), 33);
    assert.equal(view.spectra[0].values[1], .25);
    assert.equal(view.spectra[0].recovered, 0);
    view.setSettings({ viewMode: 'phase' });
    jobs[1].resolve(result(.5));
    await new Promise(setImmediate);
    assert.equal(view.spectra.length, 0, 'a stale result cannot overwrite a new mode');
    assert.match(view.exportSvg(), / rad<\/text>/);
    assert.ok(view.spectra[0].blocks >= 2);
});

test('stepped Lissajous spectra advance from the submitted 5000-point window to the latest eligible pair', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 5000 }, (_, i) => [i, -i]), 5000);
    const jobs = [];
    const pool = { runTask(task) { return new Promise(resolve => jobs.push({ task, resolve })); } };
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence', fftOverlap: 0,
        fftUpdateStepEnabled: true, fftUpdateOverlap: 75 }, 5000, () => ({ rate: 1000 }), pool);
    t.after(() => view.dispose());
    const append = (first, end) => {
        for (let i = first; i < end; i++) frames.append([i, -i], new Uint8Array(0), '', i, i);
        view.renderNow();
    };
    view.renderNow();
    assert.equal(jobs[0].task.options.fftOverlap, 0, 'the legacy overlap still belongs to Welch');
    jobs[0].resolve({ blocks: 2, coherence: Float64Array.of(.25) });
    await new Promise(setImmediate);
    append(5000, 6249);
    assert.equal(jobs.length, 1);
    assert.equal(view.spectra[0].values[0], .25);
    append(6249, 6250);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].task.segments[0].x.at(-1), 6249);
    append(6250, 7780);
    assert.equal(jobs.length, 2);
    jobs[1].resolve({ blocks: 2, coherence: Float64Array.of(.5) });
    await new Promise(setImmediate);
    view.renderNow();
    assert.equal(jobs.length, 3);
    assert.equal(jobs[2].task.segments[0].x.at(-1), 7779);
    assert.equal(jobs[2].task.segments[0].x.length, 5000);
});

test('live Lissajous pairs step independently using native or mutually available grid points', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const capture = new WorkspaceChannelCapture({ mappings: [
        { sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'x', color: '#ff0000' },
        { sourceId: 'primary', channelId: 'raw:2', number: 2, name: 'y', color: '#00ff00' },
        { sourceId: 'serial-2', channelId: 'raw:1', number: 1, name: 'z', color: '#0000ff' }
    ], sampleRate: 1000, methods: { primary: 'nearest', 'serial-2': 'nearest' }, holdMs: 500, waitMs: 0 }, 128);
    t.after(() => capture.dispose());
    const packet = (i, slow) => ({
        time: slow ? i : i / 2, values: slow ? [[2, i * 10]] : [[0, i], [1, -i]],
        origin: { epoch: 1, generation: 0, order: i, fixedSampleRate: slow ? 1000 : 2000 }
    });
    const initial = [];
    for (let i = 0; i < 32; i++) {
        initial.push(packet(2 * i, false), packet(i, true));
        if (i < 31) initial.push(packet(2 * i + 1, false));
    }
    capture.ingest(initial);
    const jobs = [];
    const pool = { runTask(task) { return new Promise(resolve => jobs.push({ task, resolve })); } };
    const view = new AnalysisPlot(svg, 'xy', capture.numericSource.frames, { viewMode: 'coherence',
        pairs: [{ x: 0, y: 1 }, { x: 0, y: 2 }], fftUpdateStepEnabled: true, fftUpdateOverlap: 75 },
        32, () => ({ rate: 1000 }), pool);
    t.after(() => view.dispose());
    const result = value => ({ blocks: 3, coherence: Float64Array.of(value) });
    view.renderNow();
    assert.equal(jobs.length, 2);
    jobs[0].resolve(result(.25)); jobs[1].resolve(result(.75));
    await new Promise(setImmediate);
    capture.ingest(Array.from({ length: 8 }, (_, i) => packet(i + 63, false)));
    view.renderNow();
    assert.equal(jobs.length, 3, 'held values and fast native samples cannot advance the slower pair');
    assert.equal(jobs[2].task.segments.at(-1).y.at(-1), -70, 'eight native samples reach the hop in four grid ticks');
    jobs[2].resolve(result(.5));
    await new Promise(setImmediate);
    assert.deepEqual(view.spectra.map(spectrum => spectrum.values[0]), [.5, .75]);
    capture.ingest([packet(80, false), packet(40, true)]);
    view.renderNow();
    assert.equal(jobs.length, 4, 'the slower pair advances when both lanes have reached the corresponding grid point');
    assert.equal(jobs[3].task.segments.at(-1).y.at(-1), 400);
});

test('a Lissajous result from before a frame-buffer clear cannot be published', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 32 }, (_, i) => [i, -i]));
    let complete;
    const pool = { runTask() { return new Promise(resolve => { complete = resolve; }); } };
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence',
        fftUpdateStepEnabled: true, fftUpdateOverlap: 75 }, 32, () => ({ rate: 1000 }), pool);
    t.after(() => view.dispose());
    view.renderNow();
    frames.clear();
    complete({ blocks: 3, coherence: Float64Array.of(1) });
    await new Promise(setImmediate);
    assert.equal(view.spectra.some(spectrum => spectrum.values[0] === 1), false);
});

test('Lissajous history uses the selected window and resumed live stepping starts at the latest pair', async t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith(Array.from({ length: 64 }, (_, i) => [i, -i]), 128);
    const jobs = [];
    const pool = { runTask(task) {
        jobs.push(task);
        return Promise.resolve({ blocks: 3, coherence: Float64Array.of(.5) });
    } };
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence',
        fftUpdateStepEnabled: true, fftUpdateOverlap: 75 }, 32, () => ({ rate: 1000 }), pool);
    t.after(() => view.dispose());
    view.renderNow();
    await new Promise(setImmediate);
    frames.append([64, -64]); view.renderNow();
    assert.equal(jobs.length, 1);
    view.setPaused(true);
    view.jumpToFrame(46); view.renderNow();
    await new Promise(setImmediate);
    view.followLatest();
    view.setPaused(false); view.renderNow();
    await new Promise(setImmediate);
    assert.deepEqual(jobs.map(task => task.segments.at(-1).x.at(-1)), [63, 46, 64]);
});

function points(frames, pair, start = 0, end = frames.length, bounds = { first: -Infinity, last: Infinity }) {
    const out = []; readPairs(frames, pair, start, end, bounds, (...row) => out.push(row)); return out;
}
function framesWith(rows, capacity = rows.length) {
    const frames = new FrameBuffer(rows[0].length, capacity);
    rows.forEach((row, i) => frames.append(row, new Uint8Array(0), '', i, i));
    return frames;
}
test('fixed histogram keeps configured order, resolves nearest ties and includes misses in the percentage denominator', () => {
    const frames = framesWith([[2], [4], [1], [1], [NaN], [Infinity]]);
    const hist = histogram({ values: [4, 1] });
    hist.update(frames, 0, 6, {});
    assert.deepEqual([...hist.counts], [1, 2]);
    assert.deepEqual([hist.matched, hist.missed, hist.invalid, hist.percent(1)], [3, 1, 2, 50]);
    const nearest = histogramBins(AnalysisSettings.normalize('histogram', { values: [8, 2, -6], match: 'nearest' }));
    assert.deepEqual([-100, -2, 5, 8, 100].map(n => nearest.classify(n)), [2, 2, 1, 0, 0]);
    const higher = histogramBins(AnalysisSettings.normalize('histogram', { values: [8, 2, -6], match: 'nearest', tieBreak: 'higher' }));
    assert.deepEqual([-100, -2, 4, 5, 8, 100].map(n => higher.classify(n)), [2, 1, 1, 0, 0, 0]);
});
test('interval equality has one owner including outer bounds, underflow/overflow and infinite endpoints', () => {
    for (const mode of ['edges', 'equal']) for (const closure of ['leftClosed', 'rightClosed']) {
        const options = { mode, closure, min: 0, max: 2, count: 2, edges: [0, 1, 2] };
        const bins = histogram({ ...options, underflow: true, overflow: true }).bins;
        const left = closure === 'leftClosed';
        assert.deepEqual([-1, 0, .5, 1, 1.5, 2, 4].map(n => bins.classify(n)), left ? [0, 1, 1, 2, 2, 3, 3] : [0, 0, 1, 1, 2, 2, 3]);
        assert.deepEqual([0, 1, 2, 3].map(i => bins.label(i)), left
            ? ['(−∞, 0)', '[0, 1)', '[1, 2)', '[2, +∞)'] : ['(−∞, 0]', '(0, 1]', '(1, 2]', '(2, +∞)']);
        const limited = histogram(options).bins;
        assert.deepEqual([0, 1, 2].map(n => limited.classify(n)), left ? [0, 1, -1] : [-1, 0, 1]);
        const open = histogram({ mode: 'edges', closure, edges: ['-Infinity', 0, 'Infinity'] }).bins;
        assert.equal(open.length, 2); assert.equal(open.classify(0), left ? 1 : 0);
    }
});
test('histogram rounds display labels without altering bin classification or percent calculations', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith([[50.5], [55.5], [149.5]]);
    const settings = { mode: 'equal', min: 0, max: 150, count: 150, yRange: 'fixed', scale: 'percent' };
    const view = new AnalysisPlot(svg, 'histogram', frames, settings, 32);
    t.after(() => view.dispose());
    view.renderNow();
    assert.equal(view.histogram.bins.label(50), '[50, 51)');
    assert.equal(view.histogram.bins.classify(51), 51, 'the integer boundary belongs to the next left-closed bin');
    const move = (bin, y) => svg.dispatchEvent({ type: 'pointermove', clientX: view.px(bin + .5), clientY: view.py(y) });
    move(50, 25);
    assert.ok(view.overlay.textContent.includes('[50, 51)'));
    const counts = view.histogram.counts, percentage = view.histogram.percent(50);
    view.setSettings({ ...settings, ySignificantDigits: 2 });
    view.renderNow();
    assert.equal(view.histogram.counts, counts);
    assert.equal(view.histogram.percent(50), percentage);
    assert.ok(view.overlay.textContent.includes('33%'));
    view.setSettings({ ...settings, xPrecisionMode: 'decimal', xDecimalPlaces: 2, xNumberNotation: 'plain',
        yPrecisionMode: 'decimal', yDecimalPlaces: 1, yNumberNotation: 'scientific' });
    view.renderNow();
    assert.equal(view.histogram.counts, counts);
    assert.ok(view.overlay.textContent.includes('[50.00, 51.00)'));
    assert.ok(view.overlay.textContent.includes('3.3e+1%'));
    assert.doesNotMatch(view.exportSvg(), /51\.0000000/);
    const rounded = histogramBins(AnalysisSettings.normalize('histogram', { mode: 'edges', edges: [50, 51.00000000000001] }));
    assert.equal(rounded.label(0), '[50, 51)');
    const close = histogramBins(AnalysisSettings.normalize('histogram', { mode: 'edges', edges: [1, 1.00000001, 1.00000002] }));
    assert.equal(close.label(0), '[1, 1.00000001)');
    const configured = histogramBins(AnalysisSettings.normalize('histogram', { values: [12.3456], xSignificantDigits: 3 }));
    assert.equal(configured.label(0), '12.3');
    assert.equal(configured.classify(12.3456), 0);
    assert.equal(configured.classify(12.3), -1);
});

test('histogram manual Y initializes legacy ranges and restores edited bounds after a zoom reset', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith([[0], [1], [1]]);
    const view = new AnalysisPlot(svg, 'histogram', frames, { yRange: 'fixed' }, 1000);
    t.after(() => view.dispose());
    view.setPaused(true); view.renderNow();
    assert.deepEqual(view.range.slice(2), [0, 1000]);
    view.applyZoom([.2, 1.6, 12, 18]); view.renderNow();
    assert.deepEqual(view.range, [.2, 1.6, 12, 18]);
    view.resetZoom();
    view.setSettings({ yRange: 'fixed' }, 5000); view.renderNow();
    assert.deepEqual(view.range.slice(2), [0, 5000]);
    view.setSettings({ yRange: 'fixed', scale: 'percent' }); view.renderNow();
    assert.deepEqual(view.range.slice(2), [0, 100]);
    view.setSettings({ yRange: 'manual', scale: 'percent', yPercentMin: 10, yPercentMax: 80 }); view.renderNow();
    assert.deepEqual(view.range.slice(2), [10, 80]);
    view.applyZoom([.2, 1.6, 25, 50]); view.renderNow();
    assert.deepEqual(view.range, [.2, 1.6, 25, 50]);
    svg.dispatchEvent({ type: 'contextmenu', clientX: 100, clientY: 100 }); view.renderNow();
    assert.deepEqual(view.range, [0, 2, 10, 80]);
    view.setSettings({ yRange: 'manual', yCountMin: 1, yCountMax: 7 }, 100); view.renderNow();
    assert.deepEqual(view.range.slice(2), [1, 7]);
    view.setSettings({ yRange: 'manual', yCountMin: 1, yCountMax: 7 }, 200); view.renderNow();
    assert.deepEqual(view.range.slice(2), [1, 7]);
    view.setSettings({ yRange: 'auto', scale: 'count' }); view.renderNow();
    assert.ok(view.range[3] >= 2 && view.range[3] < 3);
});
test('histogram draws right-side Y and shares independent X and Y wheel zoom', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith([[0], [0], [0], [4], [5], [9]]);
    const settings = { mode: 'equal', min: 0, max: 10, count: 10, yRange: 'fixed', scale: 'percent' };
    const view = new AnalysisPlot(svg, 'histogram', frames, settings, 32);
    t.after(() => view.dispose());
    view.renderNow();
    const fixed = [0, 100];
    const wheel = (clientX, clientY, deltaY = -1) => {
        svg.dispatchEvent({ type: 'wheel', clientX, clientY, deltaY });
        view.renderNow();
    };
    const { left, right, top, height, bottom } = view.area;
    const centerX = (left + right) / 2, centerY = top + height / 2;
    const yTicks = svg.querySelectorAll('text').filter(node => Number(node.getAttribute('x')) > right &&
        node.getAttribute('text-anchor') === 'start');
    assert.ok(yTicks.some(node => node.textContent === '100%'));
    const xTicks = svg.querySelectorAll('text').filter(node => Number(node.getAttribute('y')) > bottom);
    assert.ok(xTicks.length && xTicks.every(node => /^\[/.test(node.textContent)));

    wheel(centerX, centerY);
    assert.deepEqual(view.range, [1, 9, ...fixed]);
    wheel(centerX, bottom + 10);
    assert.deepEqual(view.range.slice(2), fixed);
    const horizontal = view.range.slice(0, 2);
    assert.ok(horizontal[0] > 1 && horizontal[1] < 9);
    wheel(right + 10, centerY);
    assert.deepEqual(view.range.slice(0, 2), horizontal);
    assert.deepEqual(view.range.slice(2), [10, 90]);
    wheel(right + 10, centerY, 1);
    assert.deepEqual(view.range, [...horizontal, ...fixed]);
    for (let i = 0; i < 6; i++) wheel(centerX, centerY, 1);
    assert.deepEqual(view.range, [0, 10, ...fixed]);
    assert.doesNotMatch(view.exportSvg(), /占比 \(%\)| · 分组/);

    view.setSettings({ ...settings, yRange: 'auto', scale: 'count' }); view.renderNow();
    assert.ok(view.range[3] > 3);
    view.applyZoom([4, 6]); view.renderNow();
    assert.ok(view.range[3] > 1 && view.range[3] < 2, 'auto Y only considers visible bars');
    assert.equal(view.histogram.matched, 6, 'the shared zoom does not change the data window');
});

for (const type of ['histogram', 'xy']) {
    test(type + ' Shift wheel translates the selected paused axis without stepping history', t => {
        const env = bootArrayApplication(); t.after(() => env.app.dispose());
        const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const frames = framesWith(Array.from({ length: 48 }, (_, i) => [i % 10, i % 10]));
        const settings = type === 'xy' ? { xAuto: false, xMin: 0, xMax: 10, yAuto: false, yMin: 0, yMax: 100 }
            : { mode: 'equal', min: 0, max: 10, count: 10, yRange: 'fixed', scale: 'percent' };
        const view = new AnalysisPlot(svg, type, frames, settings, 20);
        t.after(() => view.dispose());
        view.setPaused(true); view.renderNow();
        view.applyZoom([2, 6, 20, 60]); view.renderNow();
        const { left, right, top, bottom } = view.area;
        const wheel = (clientX, clientY, deltaY) => {
            svg.dispatchEvent({ type: 'wheel', shiftKey: true, clientX, clientY, deltaY, deltaMode: 2 });
            view.renderNow();
        };

        wheel((left + right) / 2, bottom + 5, -1);
        assert.deepEqual(view.range, [0, 4, 20, 60]);
        assert.equal(view.historyOrdinal, null);
        wheel(right + 5, (top + bottom) / 2, -1);
        assert.deepEqual(view.range, [0, 4, 60, 100]);
        assert.equal(view.historyOrdinal, null);
    });
}

test('sliding counts remove evicted samples and read only newly appended values, including after a ring wrap', () => {
    const frames = framesWith([[1], [2], [1], [NaN], [0]], 5), h = histogram({ values: [0, 1] });
    const get = frames.getValue.bind(frames); let reads = 0;
    frames.getValue = (c, i) => { reads++; return get(c, i); };
    h.update(frames, 1, 5, {});
    assert.equal(reads, 4);
    frames.append([0]); h.update(frames, 1, 5, {});
    assert.equal(reads, 5);
    assert.deepEqual([[...h.counts], h.missed, h.invalid], [[2, 1], 0, 1]);
    h.update(frames, 0, 2, {});
    assert.deepEqual([[...h.counts], h.missed, h.invalid], [[0, 1], 1, 0]);
    frames.clear(); frames.append([1]); h.update(frames, 0, 1, {});
    assert.deepEqual([...h.counts], [0, 1]);
});
function workspace(channelDefinitions = []) {
    const mappings = [0, 1, 2].map((c, i) => ({ sourceId: c === 2 ? 'serial-1' : 'primary',
        channelId: 'raw:' + i, number: i + 1, name: 'CH' + i, color: '#123abc' }));
    return new WorkspaceChannelCapture({ mappings, channelDefinitions, holdMs: 100, methods: { primary: 'linear' } }, 40);
}
function event(time, order, values, extra = {}) {
    return { time, values, origin: { sourceId: 'primary', epoch: 1, order, byteOffset: order, ...extra } };
}
test('same-source XY pairs native packet identities and keeps explicit discontinuities', () => {
    const ws = workspace();
    ws.ingest([event(0, 1, [[0, -1], [1, 0]]), event(0, 2, [[0, -1], [1, 2]]),
        event(1, 3, [[0, 1], [1, 3]]), event(3, 5, [[0, -1], [1, 1]], { missingBefore: 1, period: 1 }),
        event(4, 6, [[0, 0], [1, 0]], { breakBefore: true })]);
    const rows = points(ws.numericSource.frames, { x: 0, y: 1 });
    assert.deepEqual(rows, [[-1, 0, 0, true, false], [-1, 2, 0, false, false], [1, 3, 1, false, false],
        [-1, 1, 3, false, false], [0, 0, 4, true, false]]);
    const nativeHist = histogram({ values: [-1, 0, 1] });
    nativeHist.update(ws.numericSource.frames, 0, 5, { first: 0, last: 4 });
    assert.deepEqual([...nativeHist.counts], [3, 1, 1]);
});

function resynchronizedWorkspaceFrames(t) {
    const { CaptureHistory } = require('../captureHistory');
    const ws = new WorkspaceChannelCapture({
        mappings: [0, 1].map(index => ({ sourceId: 'primary', channelId: 'raw:' + index, number: index + 1,
            name: 'CH' + index, color: '#123abc' })),
        timebases: { primary: { mode: 'fixed', sampleRate: 1000, resyncBatches: 1, resyncConfirmationMs: 0 } }
    }, 64);
    t.after(() => ws.dispose());
    const frames = new FrameBuffer(2, 64);
    for (let i = 0; i < 32; i++) frames.append([i, -i], Uint8Array.of(i), '', i + 1,
        100 + i + (i >= 16 ? 10 : 0), { byteOffset: i, endByte: i + 1 });
    ws.collect([{ settings: { id: 'primary' }, capture: { epoch: 1, history: new CaptureHistory(),
        dataEngine: { mode: 'Data_Array', arraySource: { frames, generation: 1 }, globals: {} } } }], 200);
    const synchronized = ws.numericSource.frames;
    assert.equal(synchronized.events.get(0).at(16).origin.missingBefore, 10);
    return synchronized;
}

test('same-packet XY draws consecutive source samples across a receive-time resync', t => {
    const frames = resynchronizedWorkspaceFrames(t);
    const trace = trajectory(frames, { x: 0, y: 1 }, 0, frames.length, {}, 128, null, 1, 20);
    assert.deepEqual(trace.points.map(({ x, y, segment }) => [x, y, segment]),
        Array.from({ length: 20 }, (_, i) => [i + 12, -(i + 12), 1]));
});

test('same-packet spectra apply presentation and calculation limits to source samples', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const frames = resynchronizedWorkspaceFrames(t);
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const settings = { viewMode: 'phase', computeWindowPoints: 24 };
    const view = new AnalysisPlot(svg, 'xy', frames, settings, 20);
    t.after(() => view.dispose());
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 20);
    view.setSettings({ ...settings, computeWindowPoints: 12 });
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 12);
});

test('unpaired native packets leave the latest retained Lissajous spectrum available', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = new SynchronizedFrames(2, 128, { sampleRate: 1000 });
    for (let i = 0; i < 20; i++) {
        const values = i < 12 ? [[0, Math.sin(i)], [1, Math.cos(i)]] : [[0, Math.sin(i)]];
        frames.ingest(i, values, { order: i, sampleRate: 1000 });
    }
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence', computeWindowPoints: 8 },
        128, () => ({ rate: 1000 }));
    t.after(() => view.dispose());
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 8);
    const previous = view.spectra[0];
    for (let i = 20; i < 32; i++) frames.ingest(i, [[0, Math.sin(i)]], { order: i, sampleRate: 1000 });
    view.renderNow(true);
    assert.equal(view.spectra[0], previous);
    frames.ingest(32, [[0, Math.sin(32)], [1, Math.cos(32)]], { order: 32, sampleRate: 1000 });
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 1, 'a new matched packet advances to its own calculation window');
});

test('source-backed dense missing samples split native Welch runs', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const { CaptureHistory } = require('../captureHistory');
    const capture = new WorkspaceChannelCapture({ mappings: [1, 2].map(number => ({
        sourceId: 'primary', channelId: 'raw:' + number, number, name: 'CH' + number, color: '#123abc'
    })), timebases: { primary: { mode: 'fixed', sampleRate: 1000 } } }, 64, { sourceBacked: true });
    t.after(() => capture.dispose());
    const raw = framesWith(Array.from({ length: 7 }, (_, i) => i === 3 ? [NaN, NaN] : [Math.sin(i), Math.cos(i)]), 64);
    capture.collect([{ settings: { id: 'primary' }, capture: { epoch: 1, history: new CaptureHistory(),
        dataEngine: { mode: 'Data_Array', arraySource: { frames: raw, generation: 1 }, globals: {} } } }], 200);
    const frames = capture.numericSource.frames;
    assert.deepEqual([...frames.rawEvents(0)].map(event => event.sampleOrdinal), [1, 2, 3, 5, 6, 7]);
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'coherence', fftOverlap: 0 }, 8);
    t.after(() => view.dispose());
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 6);
    assert.equal(view.spectra[0].fftSize, 2, 'two three-point runs cannot supply a four-point segment');
    assert.equal(view.spectra[0].blocks, 2);
});

test('cross-source pairing reuses nearby source observations without changing recovered values and cuts', t => {
    const { CaptureHistory } = require('../captureHistory');
    const ids = ['primary', 'serial-1'];
    const capture = new WorkspaceChannelCapture({ mappings: ids.map((sourceId, index) => ({
        sourceId, channelId: 'raw:0', number: 1, name: 'CH' + index, color: '#123abc'
    })), methods: { primary: 'spline', 'serial-1': 'linear' }, holdMs: 10, waitMs: 0 }, 128, { sourceBacked: true });
    t.after(() => capture.dispose());
    let reads = 0;
    const sources = ids.map((id, index) => {
        const frames = new FrameBuffer(1, 128);
        for (let i = 0; i < 64; i++) frames.append([i === 24 ? NaN : Math.sin(i / 3 + index)],
            Uint8Array.of(i), '', i + 1, 1000 + 2 * i + index, { byteOffset: i, endByte: i + 1 });
        const getValue = frames.getValue;
        frames.getValue = function(...args) { reads++; return getValue.apply(this, args); };
        return { settings: { id }, capture: { epoch: 1, history: new CaptureHistory(),
            dataEngine: { mode: 'Data_Array', arraySource: { frames, generation: 1 }, globals: {} } } };
    });
    capture.collect(sources, 2000);
    const frames = capture.numericSource.frames, pair = { x: 0, y: 1 };
    frames.sourceHistories.get('primary').at(28).origin.breakBefore = true;
    for (const channel of [0, 1]) assert.equal(frames.rawEvents(channel).length, 63);
    reads = 0;
    const actual = points(frames, pair, 0, frames.length, {});
    const optimizedReads = reads;
    const copy = frames.copyChannel;
    frames.copyChannel = (channel, start, end) => Float64Array.from({ length: end - start },
        (_, i) => frames.getValue(channel, start + i));
    const reference = points(frames, pair, 0, frames.length, {});
    frames.copyChannel = copy;
    assert.deepEqual(actual, reference);
    assert.ok(actual.some(row => row[3] && row[2] > actual[0][2]), 'an explicit cut remains visible');
    assert.ok(actual.some(row => row[4]), 'recovered samples remain marked');
    assert.ok(optimizedReads < 4 * 128, `nearby observations were re-read ${optimizedReads} times`);
});

test('direct PCM trajectory retains matching sample pairs across an explicit discontinuity', () => {
    const frames = new FrameBuffer(2, 5);
    frames.appendAudio([Float32Array.of(1, 2, 3), Float32Array.of(11, 12, 13)], 100, 1, 1);
    frames.stftCuts = [3];
    frames.appendAudio([Float32Array.of(4, 5, 6), Float32Array.of(14, 15, 16)], 200, 1, 4);
    const trace = trajectory(frames, { x: 0, y: 1 }, 0, frames.length, {}, 128);
    assert.deepEqual(trace.points.map(({ x, y, segment }) => [x, y, segment]),
        [[2, 12, 1], [3, 13, 1], [4, 14, 2], [5, 15, 2], [6, 16, 2]]);
});

test('same-source paired spectra split at explicit PCM ordinal gaps', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const frames = framesWith(Array.from({ length: 32 }, (_, i) => [Math.sin(i), Math.cos(i)]));
    frames.stftCuts = [15];
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const view = new AnalysisPlot(svg, 'xy', frames, { viewMode: 'phase', fftOverlap: 0 }, 32, () => ({ rate: 1000 }));
    t.after(() => view.dispose());
    view.renderNow(true);
    assert.equal(view.spectra[0].samples, 32);
    assert.equal(view.spectra[0].fftSize, 8);
    assert.equal(view.spectra[0].blocks, 3);
});

test('native wavelet input keeps the selected sample window continuous across a receive-time resync', t => {
    const frames = resynchronizedWorkspaceFrames(t);
    const { nativeWaveletInput } = require('../waveletPlot');
    const input = nativeWaveletInput(frames.events.get(0), 20, Infinity);
    const { values, cuts } = input.read(input.start, input.end);
    assert.deepEqual([...values], Array.from({ length: 20 }, (_, i) => i + 12));
    assert.deepEqual(cuts, []);
    assert.equal(input.time, .031);
});

test('same-source spectra use packet samples and their rate even on the global channel table', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const ws = workspace(); t.after(() => ws.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const packets = Array.from({ length: 32 }, (_, i) => {
        const angle = Math.PI * i / 4;
        return event(10 * Math.floor(i / 8), i, [[0, Math.cos(angle)], [1, Math.sin(angle)]], { sampleRate: 800 });
    });
    ws.ingest(packets);
    const view = new AnalysisPlot(svg, 'xy', ws.numericSource.frames, { viewMode: 'phase', fftWindow: 'rectangular' }, 32);
    t.after(() => view.dispose());
    view.renderNow();
    assert.equal(view.spectra[0].samples, 32);
    assert.equal(view.spectra[0].recovered, 0);
    assert.equal(view.frequencyAtBin(view.spectrumBin(2, view.spectra[0])), 100);
});

test('the shared scrollbars pan zoomed XY ranges on both axes', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const widget = env.app.widgets.create({ type: 'xy', settings: { equalAspect: false, xAuto: false, yAuto: false } });
    const { view, refs } = widget, svg = view.svg;
    const x = refs['plot-scrollbar-wrap'], y = refs['plot-y-scrollbar-wrap'];
    view.renderNow();
    assert.equal(y.hidden, true);
    const { left, right, top, bottom } = view.area;
    for (const clientX of [(left + right) / 2, right + 8]) {
        svg.dispatchEvent({ type: 'wheel', clientX, clientY: (top + bottom) / 2, deltaY: -120 });
        view.renderNow();
    }
    assert.ok(parseFloat(refs['plot-scrollbar-thumb'].style.width) < x.clientWidth);
    assert.equal(y.hidden, false);
    const range = [...view.range];
    refs['plot-scrollbar-thumb'].dispatchEvent({ type: 'mousedown', clientX: 10 });
    env.document.dispatchEvent({ type: 'mousemove', clientX: 30, buttons: 1 });
    env.document.dispatchEvent({ type: 'mouseup' });
    refs['plot-y-scrollbar-thumb'].dispatchEvent({ type: 'mousedown', clientY: 10 });
    env.document.dispatchEvent({ type: 'mousemove', clientY: 30, buttons: 1 });
    env.document.dispatchEvent({ type: 'mouseup' });
    view.renderNow();
    assert.ok(view.range[0] > range[0]);
    assert.ok(view.range[2] < range[2]);
});
test('cross-source XY and separate protocol messages share grid time, and raw histograms skip held grid copies', () => {
    const ws = workspace();
    ws.ingest([event(0, 1, [[0, 1]]), event(1, 2, [[2, 4]], { sourceId: 'serial-1' }), event(3, 3, [[0, 5]])]);
    const frames = ws.numericSource.frames; frames.sampleMethods[0] = 'hold';
    const cross = points(frames, { x: 0, y: 2 }, 0, frames.length, { first: 0, last: 3 });
    assert.deepEqual(cross.map(p => p.slice(0, 3)), [[1, 4, 1], [1, 4, 2], [5, 4, 3]]);
    assert.ok(cross.every(p => p[4]), 'at least one held coordinate on each grid tick');
    ws.ingest([event(4, 4, [[0, 6]]), event(4, 5, [[2, 7]], { sourceId: 'serial-1' })]);
    assert.equal(points(frames, { x: 0, y: 2 }, 4, 5, { first: 4, last: 4 })[0][4], false);
    const sync = new SynchronizedFrames(2, 30);
    sync.channelPacketGroups = ['one', 'two'];
    sync.ingest(0, [[0, 5]], { order: 1 });
    sync.ingest(2, [[1, 7]], { order: 2 });
    sync.ingest(5, [[0, 8]], { order: 3 });
    const result = points(sync, { x: 0, y: 1 }, 0, 6, { first: 0, last: 5 });
    assert.deepEqual(result.map(p => p.slice(0, 3)), [[5, 7, 2], [5, 7, 3], [5, 7, 4], [8, 7, 5]]);
    const h = histogram({ values: [5, 8] }); h.update(sync, 0, 6, { first: 0, last: 5 });
    assert.deepEqual([...h.counts], [1, 1]);
});
test('native histogram uses packet identity across array eviction and identical timestamps', () => {
    const ws = workspace(), frames = ws.numericSource.frames, h = histogram({ values: [0, 1] });
    const samples = Array.from({ length: 8 }, (_, i) => event(Math.floor(i / 2), i, [[0, i % 2]]));
    ws.ingest(samples);
    h.update(frames, 0, frames.length, { first: 1, last: 3 });
    assert.deepEqual([...h.counts], [3, 3]);
    frames.events.get(0).discardFirst(3);
    ws.ingest([event(4, 8, [[0, 1]])]);
    h.update(frames, 1, frames.length, { first: 2, last: 4 });
    assert.deepEqual([...h.counts], [2, 3]);
});
test('live bounds exclude lagging synchronized grid values and retain native observations until formulas catch up', () => {
    const ws = workspace([{ number: 4, type: 'formula', expression: 'CH1*2' }]);
    const frames = ws.numericSource.frames;
    ws.ingest([event(0, 1, [[0, 1], [1, 1]]), event(0, 2, [[2, 5]], { sourceId: 'serial-1' }),
        event(10, 3, [[0, 3], [1, 3]])], true, 3);
    const bounds = frames.liveTimeBounds(2);
    assert.deepEqual(bounds, { first: 9, last: 10 });
    assert.equal(frames.timestampAt(frames.length - 1), 3);
    assert.equal(points(frames, { x: 0, y: 2 }, 2, 4, bounds).length, 0);
    assert.equal(points(frames, { x: 0, y: 1 }, 2, 4, bounds).length, 1);
    const grid = histogram({ channel: 3, values: [2, 6], match: 'nearest' });
    grid.update(frames, 2, 4, bounds); assert.equal(grid.matched, 0);
    ws.ingest([], true, 10);
    grid.update(frames, 9, 11, frames.liveTimeBounds(2)); assert.equal(grid.matched, 2);
    grid.update(frames, 2, 4, { first: 2, last: 3 }); assert.equal(grid.matched, 2);
});
test('XY simplification preserves both-axis excursions, ordering and disconnections through invalid values', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => [i % 2, 0]);
    rows[215] = [-45, 0]; rows[216] = [32, 0]; rows[651] = [1, NaN]; rows[654] = [1, 99];
    const frames = framesWith(rows);
    const { points: trace } = trajectory(frames, { x: 0, y: 1 }, 0, 1000, {}, 120);
    assert.ok(trace.length < 140); assert.equal(Math.max(...trace.map(p => p.y)), 99);
    assert.equal(Math.min(...trace.map(p => p.x)), -45); assert.equal(Math.max(...trace.map(p => p.x)), 32);
    assert.ok(trace.every((p, i) => !i || p.seq > trace[i - 1].seq));
    assert.equal(trace[0].segment + 1, trace.at(-1).segment);
    assert.deepEqual(equalRanges([-1, 1, -1, 1], 200, 100), [-2, 2, -1, 1]);
});
test('live trajectory requests coalesce data updates and ignore a cancelled view', async () => {
    const calls = [], frames = { isSignal: () => true, channelCount: 1, generation: 1,
        copyChannel: () => Float64Array.of(2, 5), copyTimestamps: () => Float64Array.of(0, 1) };
    const view = { width: 640, height: 360, invalidateData() {},
        cancelTrajectory: AnalysisPlot.prototype.cancelTrajectory,
        spectrumPool: { runTask: (task, { signal }) => new Promise(resolve => calls.push({ task, signal, resolve })) } };
    const pairs = [{ x: 0, y: 0, color: '#ff0000' }], request = key => {
        AnalysisPlot.prototype.requestTrajectory.call(view, frames, pairs, 0, 2, null, key);
    };
    request('old'); request('new');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].task.columns.length, 1);
    view.cancelTrajectory();
    assert.equal(calls[0].signal.aborted, true);
    request('current');
    calls[0].resolve(['old']);
    calls[1].resolve(['current']);
    await Promise.resolve();
    assert.deepEqual(view.traces, ['current']);
    assert.equal(view.trajectoryResultKey, 'current');
});

test('dense overlapping XY orbits keep their original contour without introducing chords', () => {
    const circle = Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 4), Math.sin(i * Math.PI / 4)]);
    const frames = framesWith(Array.from({ length: 5000 }, (_, i) => circle[i % 8]));
    const trace = trajectory(frames, { x: 0, y: 1 }, 0, 5000, {}, 150).points;
    assert.ok(trace.length < 30);
    for (let i = 1; i < trace.length; i++) if (!trace[i].move) {
        const a = trace[i - 1], b = trace[i];
        assert.ok(Math.hypot((a.x + b.x) / 2, (a.y + b.y) / 2) > .91);
    }
});
test('XY trajectory wheels keep the equal-aspect base layout and only zoom the selected axis', t => {
    const env = bootArrayApplication(); t.after(() => env.app.dispose());
    const svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const view = new AnalysisPlot(svg, 'xy', framesWith([[0, 1], [1, 2], [2, 2]]),
        { xAuto: false, xMin: -5, xMax: 5, yAuto: false, yMin: 0, yMax: 4 }, 3);
    t.after(() => view.dispose());
    view.renderNow();
    const area = { ...view.area }, centerY = area.top + area.height / 2;
    assert.ok(Math.abs(area.width / area.height - 10 / 4) < 1e-9);
    const wheel = (clientX, clientY, deltaY = -1) => {
        svg.dispatchEvent({ type: 'wheel', clientX, clientY, deltaY });
        view.renderNow();
        assert.deepEqual(view.area, area, 'axis zoom must keep the plotted area at its original size');
    };
    const anchorX = area.right - area.width * .08, [anchor] = view.coords(anchorX, centerY);
    for (let i = 0; i < 8; i++) {
        const [left, right] = view.range;
        wheel(anchorX, centerY);
        assert.deepEqual(view.range.slice(2), [0, 4]);
        assert.ok(Math.abs((view.range[1] - view.range[0]) / (right - left) - .8) < 1e-9);
        assert.ok(Math.abs(view.px(anchor) - anchorX) < 1e-9);
    }
    const centerX = area.left + area.width / 2;
    const beforeTickWheel = view.range[1] - view.range[0];
    wheel(centerX, area.bottom + 8);
    assert.ok(view.range[1] - view.range[0] < beforeTickWheel);
    assert.deepEqual(view.range.slice(2), [0, 4]);
    const xRange = view.range.slice(0, 2);
    wheel(area.right + 10, centerY);
    assert.deepEqual(view.range.slice(0, 2), xRange);
    const [low, high] = view.range.slice(2);
    assert.ok(Math.abs(low - .4) < 1e-9 && Math.abs(high - 3.6) < 1e-9);
    wheel(area.right + 10, centerY, 1);
    assert.deepEqual(view.range, [...xRange, 0, 4]);
    view.resetZoom(); view.renderNow();
    assert.deepEqual(view.area, area);
    assert.deepEqual(view.range, [-5, 5, 0, 4]);
});

test('interactive SVG retains XY zoom, inspects a paused history window and clears stale ranges and counts', () => {
    const env = bootArrayApplication(), svg = env.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frames = framesWith([[0, 1], [1, 2], [3, 2], [4, 3]]);
    const view = new AnalysisPlot(svg, 'xy', frames, { traceMode: 'both' }, 2);
    view.renderNow();
    assert.equal(view.currentFrameIndex(), 3); assert.equal(view.hitPoints.length, 2);
    const initial = [...view.range], dispatch = (type, x, y, props = {}) => svg.dispatchEvent({
        type, clientX: x, clientY: y, pointerId: 1, button: 0, ...props });
    dispatch('wheel', 400, 300, { deltaY: -1 }); view.renderNow();
    assert.ok(view.range[1] - view.range[0] < initial[1] - initial[0]);
    dispatch('pointerdown', 200, 100); dispatch('pointermove', 500, 400); dispatch('pointerup', 500, 400); view.renderNow();
    assert.ok(view.range[1] - view.range[0] < (initial[1] - initial[0]) * .6);
    dispatch('contextmenu', 200, 200); view.renderNow(); assert.deepEqual(view.range, initial);
    dispatch('pointermove', 400, 200); assert.match(view.overlay.textContent, /X .*Y .*ms/);
    frames.append([3, 2]); view.renderNow(); assert.match(view.overlay.textContent, /X .*Y .*ms/);
    dispatch('pointerleave', 801, 601); frames.append([6, 5]); view.renderNow(); assert.equal(view.overlay.textContent, '');
    dispatch('pointerdown', 120, 120, { ctrlKey: true }); assert.ok(!view.drag);
    dispatch('pointerdown', 200, 110); dispatch('pointermove', 300, 150);
    frames.append([4, 3]); view.renderNow(); assert.equal(view.overlay.firstElementChild.getAttribute('width'), '100');
    dispatch('pointerup', 300, 150); dispatch('contextmenu', 200, 200);
    view.setSettings({ xAuto: false, xMin: -7, xMax: 7, yAuto: false, yMin: -2, yMax: 2, equalAspect: true });
    view.renderNow(); assert.deepEqual(view.range, [-7, 7, -2, 2]);
    assert.ok(Math.abs(view.area.width / view.area.height - 14 / 4) < 1e-8);
    view.setPaused(true); view.jumpToFrame(1); view.renderNow();
    assert.equal(view.getVisibleFrameIndex(), 1); assert.deepEqual(view.hitPoints.map(hit => hit.p.x), [3]);
    view.setVisible(false); view.invalidateData(); assert.equal(view.pending, null);
    view.clear(); view.setVisible(true); view.renderNow(); assert.equal(view.currentFrameIndex(), 3);
    view.dispose();
    const histogramView = new AnalysisPlot(svg, 'histogram', frames, { values: [0, 1, 3, 4] }, 3);
    histogramView.renderNow(); assert.deepEqual([...histogramView.histogram.counts], [0, 0, 1, 1]);
    histogramView.clear(); frames.clear(); histogramView.renderNow();
    assert.deepEqual([...histogramView.histogram.counts], [0, 0, 0, 0]);
    const protocol = new SynchronizedFrames(1, 30);
    protocol.ingest(0, [[0, 1]], { order: 1 });
    histogramView.setFrames(protocol); histogramView.renderNow();
    protocol.ingest(.25, [[0, 3]], { order: 2 });
    histogramView.renderNow();
    assert.equal(protocol.timestampAt(protocol.length - 1), 0);
    assert.deepEqual([...histogramView.histogram.counts], [0, 1, 1, 0]);
    histogramView.dispose();
});
