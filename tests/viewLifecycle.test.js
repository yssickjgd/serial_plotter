const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { FrameBuffer } = require('../frameBuffer');
const { MonitorView } = require('../monitorView');

function target() {
    const listeners = new Map();
    return { listeners, style: {}, children: [], clientWidth: 800, clientHeight: 100,
        offsetHeight: 12, offsetWidth: 40, scrollTop: 0,
        addEventListener(name, fn) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(fn);
        },
        removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
        dispatch(name, event = {}) { for (const fn of listeners.get(name) ?? []) fn(event); },
        append(...children) { this.children.push(...children); },
        appendChild(child) { this.children.push(child); },
        replaceChildren(...children) { this.children = children.flatMap(child => child.fragment ? child.children : [child]); },
        contains(node) { return this === node || this.children.some(child => child.contains?.(node)); },
        getBoundingClientRect: () => ({ width: 800, height: 400, top: 0, left: 0 }),
        get scrollHeight() { return Math.max(this.clientHeight, parseInt(this.children[0]?.style.height || '0', 10)); }
    };
}

function fixture() {
    const pending = new Map(), observers = [];
    let id = 0, now = 1000;
    const document = { ...target(), defaultView: target(), createElement: () => target(),
        createDocumentFragment: () => ({ ...target(), fragment: true }),
        getElementById: () => { throw new Error('instance views must not query global IDs'); } };
    const context = vm.createContext({ document, window: document.defaultView,
        performance: { now: () => now }, console,
        requestAnimationFrame: fn => { pending.set(++id, fn); return id; },
        cancelAnimationFrame: key => pending.delete(key),
        ResizeObserver: class { constructor(fn) { this.fn = fn; observers.push(this); }
            observe(target) { this.target = target; (this.targets ??= []).push(target); } disconnect() { this.disconnected = true; } },
        IntersectionObserver: class { constructor(fn) { this.fn = fn; observers.push(this); }
            observe(target) { this.target = target; } disconnect() { this.disconnected = true; } }
    });
    for (const file of ['projectLimits', 'frameBuffer', 'plotMath', 'channelTransform', 'spectrum', 'plotViewport', 'plotter'])
        vm.runInContext(fs.readFileSync(require.resolve(`../${file}`), 'utf8'), context);
    const canvas = () => ({ ...target(), ownerDocument: document, parentElement: target(),
        getContext: () => new Proxy({}, { get: (_, key) => key === 'measureText'
            ? () => ({ width: 50 }) : () => {} }) });
    const plot = (frames, options = {}) => new context.SerialPlotter.Plotter(canvas(), frames, { viewOnly: true, ...options,
        elements: { scrollWrap: target(), scrollThumb: target(), yScrollWrap: target(), yScrollThumb: target(), ...options.elements } });
    return { document, context, pending, observers, plot,
        flush(interval = 120) { now += interval; const callbacks = [...pending.values()]; pending.clear(); callbacks.forEach(fn => fn(now)); } };
}

test('header-only layout changes redraw visible plots and keep offscreen bitmaps released', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), header = target();
    header.offsetHeight = 32;
    frames.append([1]);
    const plot = f.plot(frames, { elements: { header } });
    plot.setChannelCount(1); plot.setAllChannelsVisible(true); f.flush();
    const resize = f.observers.find(observer => observer instanceof f.context.ResizeObserver);
    assert.ok(resize.targets.includes(header));
    assert.ok(resize.targets.includes(plot.canvas.parentElement));
    const before = plot.completedDraws;
    header.offsetHeight = 96;
    resize.fn([{ target: header }]); f.flush();
    assert.equal(plot.height, 292);
    assert.equal(plot.canvas.height, 292);
    assert.equal(plot.completedDraws, before + 1);
    f.flush(); assert.equal(f.pending.size, 0, 'a header observation cannot create an idle redraw loop');
    const intersection = f.observers.find(observer => observer instanceof f.context.IntersectionObserver);
    intersection.fn([{ isIntersecting: false }]);
    header.offsetHeight = 128; resize.fn([{ target: header }]);
    assert.equal(plot.canvas.width * plot.canvas.height, 1);
    assert.equal(f.pending.size, 0);
    plot.dispose(); assert.equal(resize.disconnected, true);
});

test('steady draws use observed plot layout without synchronous header or scrollbar measurements', () => {
    const f = fixture(), frames = new FrameBuffer(1, 3000), header = target();
    for (let i = 0; i < 2200; i++) frames.append([i]);
    let headerReads = 0, trackReads = 0, geometryReads = 0, height = 32;
    Object.defineProperty(header, 'offsetHeight', { get() { headerReads++; return height; } });
    const scrollWrap = target(), scrollThumb = target();
    Object.defineProperty(scrollWrap, 'clientWidth', { get() { trackReads++; return 800; } });
    const plot = f.plot(frames, { elements: { header, scrollWrap, scrollThumb } });
    const geometry = plot.canvas.getBoundingClientRect;
    plot.canvas.getBoundingClientRect = () => { geometryReads++; return geometry(); };
    plot.setChannelCount(1); plot.setAllChannelsVisible(true); f.flush();
    plot.onStatsUpdate = stats => { if (stats) height = 80; };
    headerReads = trackReads = geometryReads = 0;
    frames.append([2200]); plot.onDataChanged(); f.flush();
    assert.deepEqual([headerReads, trackReads, geometryReads], [0, 0, 0]);
    assert.equal(plot.height, 356, 'current paint uses the last observed size');
    const resize = f.observers.find(observer => observer.targets?.includes(header));
    resize.fn([{ target: header }]); f.flush();
    assert.equal(plot.height, 308, 'observer updates the backing store when statistics wrap');
    assert.equal(plot.canvas.height, 308);
    assert.ok(parseFloat(scrollThumb.style.width) < 800, 'the horizontal thumb still uses the measured width');
    plot.dispose();
});

test('offscreen plots release backing bitmaps and restore sharp rendering without touching samples', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100);
    frames.append([7]);
    const sizes = [], gpu = { available: true, render: () => true, dispose() {},
        resize: (...size) => sizes.push(size) };
    f.document.defaultView.devicePixelRatio = 2;
    const plot = f.plot(frames, { gpuRenderer: gpu });
    const width = plot.canvas.width, height = plot.canvas.height;
    const observer = f.observers.find(item => item.target === plot.canvas);
    observer.fn([{ isIntersecting: false }]);
    assert.equal(plot.canvas.width * plot.canvas.height, 1);
    assert.deepEqual(sizes.at(-1).slice(2), [1, 1]);
    plot.resize();
    assert.equal(plot.canvas.width * plot.canvas.height, 1, 'offscreen resize must not allocate a full bitmap');
    observer.fn([{ isIntersecting: true }]);
    assert.equal(plot.canvas.width, width);
    assert.equal(plot.canvas.height, height);
    assert.deepEqual(sizes.at(-1).slice(2), [width, height]);
    assert.equal(frames.getValue(0, 0), 7);
    plot.setVisible(false);
    assert.equal(plot.canvas.width * plot.canvas.height, 1);
    plot.setVisible(true);
    assert.equal(plot.canvas.width, width);
    plot.dispose();
    assert.equal(plot.canvas.width * plot.canvas.height, 1);
});

test('GPU and Canvas time plots follow each 144 Hz animation tick without a default rate cap', () => {
    const f = fixture(), frames = new FrameBuffer(2, 100);
    const gpu = { available: true, render: () => true, resize() {}, dispose() {} };
    const accelerated = f.plot(frames, { gpuRenderer: gpu }), fallback = f.plot(frames);
    for (const plot of [accelerated, fallback]) { plot.setChannelCount(2); plot.setAllChannelsVisible(true); }
    f.flush();
    const firstGpu = accelerated.completedDraws, firstCpu = fallback.completedDraws;
    for (let i = 0; i < 24; i++) {
        frames.append([i, -i]);
        accelerated.onDataChanged(); fallback.onDataChanged();
        f.flush(1000 / 144);
    }
    assert.equal(accelerated.completedDraws - firstGpu, 24, 'GPU rendering must not skip frames at the former 30 FPS ceiling');
    assert.equal(fallback.completedDraws - firstCpu, 24);
    f.flush();
    assert.equal(f.pending.size, 0, 'removing the rate limit must not create an idle animation loop');
    accelerated.dispose(); fallback.dispose();
});

test('synchronous spectra refresh on each new animation-frame snapshot without a fixed FFT wait', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), plot = f.plot(frames);
    for (let i = 0; i < 16; i++) frames.append([i % 2]);
    plot.setChannelCount(1); plot.setDisplayOptions({ displayMode: 'frequency' });
    plot.setAllChannelsVisible(true); f.flush();
    const before = plot.completedSpectrumDraws;
    for (let i = 0; i < 12; i++) {
        frames.append([i]); plot.onDataChanged(); f.flush(1000 / 144);
    }
    assert.equal(plot.completedSpectrumDraws - before, 12);
    f.flush(); assert.equal(f.pending.size, 0);
    plot.dispose();
});

test('an explicitly capped subscriber retains its own limit without setting the default for other plots', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100);
    const plot = f.plot(frames, { maxDrawFps: 30 });
    plot.setChannelCount(1); plot.setAllChannelsVisible(true); f.flush();
    const before = plot.completedDraws;
    for (let i = 0; i < 24; i++) { frames.append([i]); plot.onDataChanged(); f.flush(1000 / 144); }
    assert.ok(plot.completedDraws - before <= 5);
    f.flush(); assert.equal(f.pending.size, 0); plot.dispose();
});

test('worker spectra accept the next snapshot immediately after completion while keeping one batch in flight', async () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), requests = [];
    const pool = { available: true, requestFft: () => new Promise(resolve => requests.push(resolve)) };
    const plot = f.plot(frames, { fftWorkerPool: pool });
    for (let i = 0; i < 16; i++) frames.append([i % 2]);
    plot.setChannelCount(1); plot.setDisplayOptions({ displayMode: 'frequency' });
    plot.setAllChannelsVisible(true); f.flush();
    assert.equal(requests.length, 1);
    for (let i = 0; i < 5; i++) { frames.append([i]); plot.onDataChanged(); f.flush(1000 / 144); }
    assert.equal(requests.length, 1, 'incoming samples must not build an unbounded FFT queue');
    requests[0](f.context.SerialPlotter.prepareFrequencySeries(Float64Array.of(0, 1, 0, 1), false, 'hann'));
    for (let i = 0; i < 8; i++) await Promise.resolve();
    f.flush(1000 / 144);
    assert.equal(requests.length, 2, 'completed FFT work may immediately yield to the next input snapshot');
    assert.equal(plot.completedSpectrumDraws, 1);
    // Settle the second transform before a data-only invalidation. Requesting
    // the next snapshot must leave the already-presented picture alone.
    requests[1](f.context.SerialPlotter.prepareFrequencySeries(Float64Array.of(0, 1, 0, 1), false, 'hann'));
    for (let i = 0; i < 8; i++) await Promise.resolve();
    f.flush(1000 / 144);
    const settledDraws = plot.completedDraws;
    frames.append([7]); plot.onDataChanged(); f.flush(1000 / 144);
    assert.equal(requests.length, 3);
    assert.equal(plot.completedDraws, settledDraws);
    plot.dispose();
    requests[2](f.context.SerialPlotter.prepareFrequencySeries(Float64Array.of(0, 1, 0, 1), false, 'hann'));
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(f.pending.size, 0, 'a late result cannot redraw a destroyed view');
});

test('multiple view-only plots never append, resize or clear their shared source', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100);
    frames.append([7], Uint8Array.of(7), 't', 1);
    const a = f.plot(frames), b = f.plot(frames), version = frames.version;
    a.setChannelCount(2);
    a.setMaxPoints(50);
    a.addFrame([8], Uint8Array.of(8));
    a.clear();
    assert.equal(frames.version, version);
    assert.equal(frames.length, 1);
    assert.equal(frames.channelCount, 1);
    assert.equal(frames.capacity, 100);
    assert.equal(a.channels.length, 2);
    assert.equal(b.frames.getValue(0, 0), 7);
    a.dispose(); b.dispose();
});

test('plot schedules only dirty visible work and removes its own listeners on disposal', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), a = f.plot(frames), b = f.plot(frames);
    a.setChannelCount(1); b.setChannelCount(1);
    f.flush();
    assert.equal(f.pending.size, 0, 'unchanged plots must not run endless RAF loops');
    a.setVisible(false);
    frames.append([1], Uint8Array.of(1), 't', 1);
    a.onDataChanged(); b.onDataChanged();
    assert.equal(f.pending.size, 1);
    const hiddenDraws = a.completedDraws;
    f.flush();
    assert.equal(a.completedDraws, hiddenDraws);
    a.setVisible(true);
    f.flush();
    assert.ok(a.completedDraws > hiddenDraws);
    a.onDataChanged(); b.onDataChanged();
    a.dispose(); a.dispose();
    assert.equal(f.pending.size, 1, 'disposing one plot preserves the other plot task');
    assert.equal([...a.canvas.listeners.values()].flatMap(set => [...set]).length, 0);
    const bDraws = b.completedDraws;
    f.flush();
    assert.ok(b.completedDraws > bDraws);
    b.dispose();
    assert.equal(f.pending.size, 0);
    assert.ok(f.observers.every(observer => observer.disconnected));
    assert.equal(frames.length, 1);
});

test('plot references the retained time viewport in both display modes after source replacement', () => {
    const f = fixture(), frames = new FrameBuffer(1, 10), plot = f.plot(frames);
    for (let i = 0; i < 10; i++) frames.append([i], Uint8Array.of(i, i), 't', i + 1);
    assert.equal(plot.getReferenceByteOffset(), 18);
    plot.vp.time.displayCount = 4;
    plot.jumpToFrame(3);
    plot.setDisplayOptions({ displayMode: 'frequency' });
    assert.equal(plot.getReferenceByteOffset(), 6);
    const replacement = new FrameBuffer(1, 10);
    replacement.append([50], Uint8Array.of(5), 't', 100, 10, { rawByteOffset: 400 });
    plot.setFrames(replacement);
    assert.equal(plot.frames, replacement);
    assert.equal(plot.getReferenceByteOffset(), replacement.rawByteOffsetAt(0));
    assert.equal(frames.length, 10);
    plot.dispose();
});

test('right-click in frequency mode restores the latest reference and clears historical time zoom', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), plot = f.plot(frames);
    for (let i = 0; i < 100; i++) frames.append([i], Uint8Array.of(i, i), 't', i + 1);
    plot.setPlotWindowPoints(50);
    plot.vp.time.displayCount = 20; plot.jumpToFrame(15);
    plot._boxZoomY.time = { min: 1, max: 2 };
    plot.setDisplayOptions({ displayMode: 'frequency' });
    plot._boxZoomY.frequency = { min: 0.1, max: 0.5 };
    assert.equal(plot.getReferenceByteOffset(), 30);
    plot.canvas.dispatch('contextmenu', { preventDefault() {} });
    assert.equal(plot.getReferenceByteOffset(), 198);
    assert.equal(plot.vp.time.displayCount, 50);
    assert.equal(plot.vp.time.scrollOffset, 50);
    assert.equal(plot.vp.time.autoFollow, true);
    assert.equal(plot._boxZoomY.time, null);
    assert.equal(plot._boxZoomY.frequency, null);
    plot.dispose();
});

test('monitor uses its owner document, cancels hidden work and tears down independently', () => {
    const f = fixture(), previous = global.document;
    global.document = { createElement() { throw new Error('wrong document'); } };
    try {
        const frames = new FrameBuffer(1, 20), containerA = target(), containerB = target();
        containerA.ownerDocument = containerB.ownerDocument = f.document;
        const a = new MonitorView(containerA, frames), b = new MonitorView(containerB, frames);
        a.setVisible(false);
        a.appendFrame();
        assert.equal(a.pending, null);
        b.appendFrame();
        assert.notEqual(b.pending, null);
        a.dispose(); a.dispose();
        assert.equal([...containerA.listeners.values()].flatMap(set => [...set]).length, 0);
        assert.equal(f.document.listeners.get('selectionchange').size, 1);
        b.dispose();
        assert.equal(b.pending, null);
        assert.equal(f.document.listeners.get('selectionchange').size, 0);
    } finally { global.document = previous; }
});

test('monitor source replacement cancels stale text preparation without clearing shared samples', async () => {
    const f = fixture(), container = target(); container.ownerDocument = f.document;
    const old = global.document; global.document = f.document;
    try {
        const frames = new FrameBuffer(1, 10), replacement = new FrameBuffer(1, 10);
        frames.append([0], new Uint8Array(70000).fill(65), 't', 1);
        replacement.append([0], Uint8Array.of(66), 't', 2);
        const view = new MonitorView(container, frames);
        let release;
        const work = view.prepareText(frames, 'utf-8', { yieldControl: () => new Promise(resolve => { release = resolve; }) });
        assert.equal(typeof release, 'function');
        view.setFrames(replacement);
        release();
        assert.equal(await work, null);
        assert.equal(view.frames, replacement);
        assert.equal(frames.length, 1);
        assert.equal(view.getReferenceByteOffset(), replacement.rawByteOffsetAt(0));
        view.dispose();
    } finally { global.document = old; }
});

test('byte navigation centers within a long Hex or text record and rejects missing bytes', () => {
    const f = fixture(), container = target(); container.ownerDocument = f.document;
    const frames = new FrameBuffer(1, 10);
    frames.append([0], new Uint8Array(1000).fill(65), 't', 1);
    const view = new MonitorView(container, frames);
    view.charWidth = 8;
    view.setDisplayOptions({ timestamp: 'none', showDirection: false, hexBytesPerLine: 8 });
    assert.equal(view.jumpToByteOffset(403), true);
    assert.equal(view.getReferenceByteOffset(), 400);
    assert.equal(view.followTail, false);
    assert.equal(view.cursorByteOffset, 403);
    const scroll = container.scrollTop;
    assert.equal(view.jumpToByteOffset(1000), false);
    assert.equal(view.jumpToByteOffset(-1), false);
    assert.equal(container.scrollTop, scroll);
    container.clientWidth = 100;
    view.setMode('text');
    assert.equal(view.jumpToByteOffset(403), true);
    assert.equal(view.getReferenceByteOffset(), 400);
    assert.ok(container.scrollTop > 700, 'the middle of the long record is visible');
    view.dispose();
});

test('shared decoded tokens stay isolated by source and survive another monitor disposal', () => {
    const f = fixture(), source = new FrameBuffer(1, 10), other = new FrameBuffer(1, 10);
    source.append([0], Uint8Array.of(65), 't', 1);
    other.append([0], Uint8Array.of(66), 't', 1);
    const cache = new WeakMap();
    const make = frames => {
        const container = target(); container.ownerDocument = f.document;
        return new MonitorView(container, frames, { decodeCache: cache });
    };
    const a = make(source), b = make(source), c = make(other);
    const tokens = view => view._textTokens({ ...view.frames.frameAt(0), frameIndex: 0 });
    assert.equal(tokens(a), tokens(b));
    assert.equal(tokens(c)[0].text, 'B');
    const shared = tokens(b);
    a.dispose();
    assert.equal(tokens(b), shared);
    b.dispose(); c.dispose();
});

test('empty frequency plots stop scheduling and offscreen plots defer data draws', () => {
    const f = fixture(), frames = new FrameBuffer(1, 100), plot = f.plot(frames);
    plot.setChannelCount(1);
    plot.setDisplayOptions({ displayMode: 'frequency' });
    f.flush();
    assert.equal(f.pending.size, 0, 'an empty spectrum cannot produce a later FFT');
    const intersection = f.observers.find(observer => observer.target === plot.canvas);
    intersection.fn([{ isIntersecting: false }]);
    frames.append([1], Uint8Array.of(1), 't', 1);
    plot.onDataChanged();
    assert.equal(f.pending.size, 0);
    const draws = plot.completedDraws;
    plot.draw();
    assert.equal(plot.completedDraws, draws);
    intersection.fn([{ isIntersecting: true }]);
    f.flush();
    assert.ok(plot.completedDraws > draws);
    plot.dispose();
});

test('view-only plot eviction preserves the selected samples despite noncontiguous record orders', () => {
    const f = fixture(), frames = new FrameBuffer(1, 10), plot = f.plot(frames);
    for (let i = 0; i < 10; i++) frames.append([i], Uint8Array.of(i), 't', i * 10);
    plot.setChannelCount(1);
    plot.vp.time.displayCount = 2;
    plot.vp.time.scrollOffset = 5;
    plot.vp.time.autoFollow = false;
    plot.draw();
    frames.append([10], Uint8Array.of(10), 't', 100);
    plot.onDataChanged();
    assert.equal(plot.vp.time.scrollOffset, 4);
    assert.equal(plot.frames.orderAt(plot.vp.time.scrollOffset), 50);
    plot.dispose();
});

test('prepared multibyte text navigation maps visual lines to original byte positions', async () => {
    const f = fixture(), container = target(); container.ownerDocument = f.document;
    container.clientWidth = 100;
    const frames = new FrameBuffer(1, 10);
    frames.append([0], Buffer.from('\u{1f642}'.repeat(17000)), 't', 1);
    const view = new MonitorView(container, frames);
    view.charWidth = 8;
    view.setDisplayOptions({ timestamp: 'none', showDirection: false }, { deferRender: true });
    view.setMode('text', { deferRender: true });
    view.installPreparedText(await view.prepareText(frames, 'utf-8', { yieldControl: async () => {} }));
    assert.equal(view.jumpToByteOffset(40003), true);
    assert.equal(view.getReferenceByteOffset(), 40000);
    assert.ok(view.spacer.children.length < 10);
    view.dispose();
});

test('disposing a monitor cancels and settles pending local text preparation', async () => {
    const f = fixture(), container = target(); container.ownerDocument = f.document;
    const frames = new FrameBuffer(1, 10);
    frames.append([0], new Uint8Array(70000).fill(65), 't', 1);
    const view = new MonitorView(container, frames);
    const pending = view.prepareText(frames, 'utf-8');
    assert.equal(view._yieldTasks.size, 1);
    view.dispose();
    assert.equal(view._yieldTasks.size, 0);
    assert.equal(await pending, null);
    assert.equal(frames.length, 1);
});
