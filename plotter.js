/* ═══════════════════════════════════════════════════════════════
 *  plotter.js — 波形绘图引擎
 *
 *  职责：Canvas 绘制、通道管理、视口缩放/平移、频谱展示、
 *        十字光标交互、滚动条与统计信息汇总。
 *
 *  代码结构：
 *    1. 构造函数（画布初始化、事件绑定、滚动条初始化）
 *    2. Resize（画布尺寸自适应）
 *    3. 通道管理（增删、颜色、可见性、名称）
 *    4. 数据与视口（addFrame、clear、pause、maxPoints）
 *    5. 频谱缓存与统计分析（FFT 实现在 spectrum.js）
 *    6. 交互事件（滚轮缩放、矩形框选、十字光标、滚动条拖拽）
 *    7. 渲染（renderLoop、draw、_drawCrosshair）
 * ═══════════════════════════════════════════════════════════════ */

const plotterLimits = typeof module !== 'undefined'
    ? require('./projectLimits').PROJECT_LIMITS : globalThis.SerialPlotter.Limits;
const PlotWaveGpuRenderer = typeof module !== 'undefined'
    ? require('./waveGpuRenderer').WaveGpuRenderer : globalThis.SerialPlotter.WaveGpuRenderer;
const WavePlotViewport = typeof module !== 'undefined' ? require('./plotViewport') : globalThis.SerialPlotter;
const plotSampleMarkerSize = 3;
const timeSummarySpectrumIntervalMs = 100;
// Copying a short trace to the Worker costs another delivery even when the
// current animation frame could finish it on the page.
const minWorkerTracePoints = 8192;
const waveformPointWorkers = new WeakMap();

function recoveredMarkerGeometry(density) {
    const diameter = Math.max(2 * plotSampleMarkerSize, 4 / density);
    const strokeWidth = Math.max(1, .75 / density);
    return { radius: (diameter - strokeWidth) / 2, strokeWidth };
}

function waveformClock() {
    return performance.timeOrigin + performance.now();
}

function waveformPointWorker(window) {
    if (!window.Worker) return null;
    if (waveformPointWorkers.has(window)) return waveformPointWorkers.get(window);
    let worker;
    try { worker = new window.Worker('waveformPointsWorker.js'); }
    catch { waveformPointWorkers.set(window, null); return null; }
    const jobs = new Map();
    let nextId = 0;
    const finish = ({ id, points, started, finished }) => {
        const job = jobs.get(id);
        if (!job) return;
        jobs.delete(id);
        if (job.profile) job.profile({ worker: 'waveform-points', operation: job.operation,
            sent: job.sent, received: started, started, finished, delivered: waveformClock(),
            pending: job.pending, failed: !points });
        job.complete(points);
    };
    worker.onmessage = ({ data }) => finish(data);
    worker.onerror = worker.onmessageerror = () => {
        worker.terminate();
        waveformPointWorkers.set(window, null);
        for (const id of jobs.keys()) finish({ id });
    };
    const points = { post(series, pixels, firstIndex, timeSpan, operation, complete) {
        const id = ++nextId, profile = globalThis.SerialPlotter.onBrowserWorkerTiming;
        const traces = series.map(({ rawValues, times }) => ({
            values: Float64Array.from(rawValues), times: times ? Float64Array.from(times) : null
        }));
        const transfer = traces.flatMap(({ values, times }) => times ? [values.buffer, times.buffer] : [values.buffer]);
        jobs.set(id, { profile, sent: profile ? waveformClock() : undefined, pending: jobs.size, complete, operation });
        try { worker.postMessage({ id, traces, pixels, firstIndex, timeSpan, profile: Boolean(profile) }, transfer); }
        catch { worker.onerror(); }
    } };
    waveformPointWorkers.set(window, points);
    return points;
}

function activeTimeProjection(plot) {
    const projection = plot.timeProjection;
    return projection?.valid && projection.frames === plot.frames ? projection : null;
}

function plotTimeAt(plot, index) {
    const timeline = activeTimeProjection(plot);
    if (timeline) return timeline.timestampAt(index);
    const timestamp = plot.frames.timestampAt?.(index);
    return plot.projectReceiveTime ? plot.projectReceiveTime(timestamp) : timestamp;
}

function plotTimeOrigin(plot) {
    if (activeTimeProjection(plot)) return 0;
    const origin = plot.frames.originTimestamp;
    return plot.projectReceiveTime ? plot.projectReceiveTime(origin) : origin;
}

function sampleTimeBounds(plot, start, end, follow) {
    if (follow === undefined) {
        const zoom = plot._selection?.timeBounds ?? plot._timeZoomBounds?.();
        if (zoom) return zoom;
        follow = plot.vp?.time.autoFollow;
    }
    if (plot.frames.liveTimeBounds && follow)
        return plot.frames.liveTimeBounds(plot.vp.time.displayCount, plot._workspaceTimeChannels());
    if (plot.frames.timeBounds) return plot.frames.timeBounds(start, end, false);
    if ((!plot.receiveTimeAxis && !activeTimeProjection(plot)) || plot.timeXUnit !== 's' ||
        plot.frames.responseMode || end <= start || plot.frames.timestampsMonotonic === false) return null;
    const first = plotTimeAt(plot, start), last = plotTimeAt(plot, end - 1);
    return Number.isFinite(first) && Number.isFinite(last) && last >= first ? { first, last } : null;
}

function sameFftWindow(a, b) {
    return a?.sourceGeneration === b.sourceGeneration && a?.first === b.first && a?.last === b.last;
}

function summarizePlotSamples(values) {
    if (!values?.length) return null;
    let min = Infinity, max = -Infinity, sum = 0, sumSq = 0, count = 0;
    for (const value of values) {
        if (!Number.isFinite(value)) continue;
        min = Math.min(min, value);
        max = Math.max(max, value);
        sum += value;
        sumSq += value * value;
        count++;
    }
    if (!count) return null;
    const mean = sum / count;
    return { max, min, pp: max - min, mean, stdDev: Math.sqrt(Math.max(0, sumSq / count - mean * mean)) };
}

class Plotter {
    /** 初始化画布、通道数组、视口状态、事件监听与滚动条 */
    constructor(canvasId, frames, options = {}) {
        this.canvas = typeof canvasId === 'string' ? document.getElementById(canvasId) : canvasId;
        this.document = this.canvas.ownerDocument ?? document;
        this.window = this.document.defaultView ?? window;
        this.viewOnly = options.viewOnly === true;
        this.presentation = options.presentation;
        this.maxDrawFps = Number.isFinite(options.maxDrawFps) && options.maxDrawFps > 0 ? options.maxDrawFps : null;
        this.fftWorkerPool = options.fftWorkerPool ?? null;
        this._listeners = [];
        this._raf = null;
        this._disposed = false;
        this._inViewport = true;
        this._sourceFirstOrder = frames.orderAt(0);
        this._timeWindowStartOrder = null;
        this.ctx    = this.canvas.getContext('2d');
        this.gpuRenderer = options.gpuRenderer ?? (PlotWaveGpuRenderer
            ? new PlotWaveGpuRenderer(this.canvas, () => this._markViewDirty()) : null);
        const canvasStyle = typeof getComputedStyle === 'function' ? getComputedStyle(this.canvas) : null;
        this.fontFamily = canvasStyle?.getPropertyValue?.('--data-font')?.trim() || 'Consolas, monospace';

        this.channels = []; // display metadata; samples live in FrameBuffer
        this.frames = frames;
        this.latencyTimePaint = this.latencyFrequencyPaint = this.latencyFrequencyTime = undefined;
        this._fftCache = new Map();
        this._fftStatistics = null;
        this._spectrumDisplayCache = new WeakMap();
        this._frequencyPositions = null;
        this._timeSeriesCache = null;
        this._waveformPending = null;
        this._waveformReady = null;
        this._waveformPrepareQueued = false;
        this._fftVersion = -1;
        this._fftInput = null;
        this._fftGrid = null;
        this._fftRevision = 0;
        this._fftGeneration = 0;
        this._fftPending = null;
        this._lastPresentedFftRevision = -1;
        this._fftAt = 0;
        this._lastDraw = 0;
        this._dirty = true;
        this._viewDirty = true;
        this.completedDraws = 0;
        this.completedSpectrumDraws = 0;
        this.waveformWorkerPaints = 0;
        this.waveformWorkerFallbacks = 0;
        this.defaultColors = plotterLimits.defaultChannelColors;

        this.isPaused     = false;
        this.isVisible    = true;
        this.maxPoints    = 1000;
        this.plotWindowPoints = 1000;
        this.computeWindowPoints = 0;
        this.pX           = 90;  // right margin for Y axis
        this.pY           = 22;  // bottom margin for X axis
        this.displayMode  = 'time';
        this.traceMode = 'both';
        this.sampleRateHz = 0;
        this.timeXUnit = 'samples';
        this.timeFreezeXOnZoom = true;
        this.freqXUnit = 'hz';
        this.freqXScale = 'log';
        this.freqYScale = 'linear';
        this.axisNumberFormats = { x: globalThis.SerialPlotter.readAxisNumberFormat({}, 'x'),
            y: globalThis.SerialPlotter.readAxisNumberFormat({}, 'y') };
        this.magnitudeUnit = 'amplitude'; this.dbFactor = 20; this.phaseUnwrap = false; this.responseSampleRate = 0;
        this.phaseUnit = 'degrees';
        this.yScaleModes = { time: 'auto', frequency: 'auto', phase: 'auto' };
        this.removeDcForFft = false;
        this.fftWindow = 'hann';
        this.fftOverlap = null;
        this.onStatsUpdate = null;
        this._drawState = null;
        this._selection = null;
        this._timeCenterOrder = null;
        this.navigationMarkers = { timeOrder: null, matches: [], currentMatch: -1 };
        this.navigationColors = { match: '#745a00', current: '#ff8c00' };
        this._scrollbarDirty = false;
        this._boxZoomY = { time: null, frequency: null, phase: null };
        this._zoomBaseY = { time: null, frequency: null, phase: null };

        // 视口状态（时域/频域独立，通过 _vp getter 访问当前模式）
        this.vp = {
            time:      { scrollOffset: 0, displayCount: 1000, autoFollow: true },
            frequency: { scrollOffset: 0, displayCount: 1000, autoFollow: true },
            phase: { scrollOffset: 0, displayCount: 1000, autoFollow: true }
        };

        // Y 轴范围（时域/频域独立，通过 _yBounds getter 访问当前模式）
        this.yBounds = {
            time:      { min: -1, max: 1 },
            frequency: { min: 0.001, max: 1 },
            phase: { min: -180, max: 180 }
        };

        // 频域模式下 FFT bins 总数（由 draw() 更新，供 _clampScroll 使用）
        this._cachedScrollTotal = 0;

        // Crosshair
        this.mousePos = null; // {x, y} in logical drawing coordinates

        // Scrollbar DOM
        const elements = options.elements ?? (typeof canvasId === 'string' ? null : {});
        const element = (name, id) => elements ? elements[name] ?? null : this.document.getElementById(id);
        this.scrollbarWrap = element('scrollWrap', 'plot-scrollbar-wrap');
        this.scrollbarThumb = element('scrollThumb', 'plot-scrollbar-thumb');
        this.yScrollbarWrap = element('yScrollWrap', 'plot-y-scrollbar-wrap');
        this.yScrollbarThumb = element('yScrollThumb', 'plot-y-scrollbar-thumb');
        this.plotHeader = element('header', 'plot-header');
        this.plotInfoRow = element('infoRow', 'plot-info-row');
        this._initPlotScrollbars();

        this.viewport = new WavePlotViewport.PlotViewport(this.canvas, {
            listen: (...args) => this._listen(this.canvas, ...args),
            layout: () => ({ width: this.width, height: this.height, area: { left: 0, top: 0,
                right: this.width - this.pX, bottom: this.height - this.pY } }),
            enabled: () => !this._presentationDeferred,
            getAxis: axis => this._interactionAxis(axis),
            onPan: (axis, distance) => (axis === 'x' ? this.xScrollBar : this.yScrollBar).panBy(distance),
            onZoom: (axis, bounds, full, animated) => {
                if (axis === 'y') this._setYZoom(bounds, full, animated);
                else if (bounds[1] - bounds[0] >= 1 - 1e-9) this._setXZoom(bounds[0], bounds[1] - bounds[0] + 1, null, animated);
            },
            onWheelZoomStart: () => { this.wheelZoomStart = this._viewportState(); },
            onWheelZoomEnd: animation => {
                if (animation.axis === null) this._markViewDirty();
                else this._notifyViewportChange(this.wheelZoomStart);
            },
            onStart: (event, point) => this._onPointerDown(event, point), onMove: event => this._onPointerMove(event),
            onEnd: event => this._onPointerUp(event), onCancel: event => this._onPointerCancel(event),
            onLeave: () => this._onMouseLeave(), onReset: () => this._restoreViewport()
        });

        this.resize();
        this._listen(this.window, 'resize', () => this.resize());
        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.resize());
            this.resizeObserver.observe(this.canvas.parentElement);
            if (this.plotHeader) this.resizeObserver.observe(this.plotHeader, { box: 'border-box' });
        }
        if (typeof IntersectionObserver !== 'undefined') {
            this.intersectionObserver = new IntersectionObserver(entries => {
                this._inViewport = entries.at(-1)?.isIntersecting !== false;
                if (this._inViewport && this.isVisible) this.resize();
                else this._releaseBackingStore();
            });
            this.intersectionObserver.observe(this.canvas);
        }
        this._scheduleRender();
    }

    /** 返回当前显示模式对应的视口状态对象 */
    get _vp() { return this.vp[this.displayMode]; }
    get _logY() { return this.displayMode === 'frequency' && this.magnitudeUnit !== 'db' && this.freqYScale === 'log'; }
    get _maxPhaseStep() {
        if (this.displayMode !== 'phase' || this.phaseUnwrap) return Infinity;
        return this.phaseUnit === 'radians' ? Math.PI : 180;
    }

    /** 返回当前显示模式对应的 Y 轴范围对象 */
    get _yBounds() { return this.yBounds[this.displayMode]; }
    get yScaleMode() { return this.yScaleModes[this.displayMode]; }
    set yScaleMode(value) { this.yScaleModes[this.displayMode] = value; }

    _clearYZoom(mode) {
        this._boxZoomY[mode] = null;
        this._zoomBaseY[mode] = null;
    }

    _listen(target, name, listener, options) {
        if (!target?.addEventListener) return;
        target.addEventListener(name, listener, options);
        this._listeners.push(() => target.removeEventListener?.(name, listener, options));
    }

    _cancelRender() {
        if (typeof this._raf === 'function') this._raf();
        else if (this._raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._raf);
        this._raf = null;
    }

    _scheduleRender() {
        if (this._disposed || this._presentationDeferred || !this.isVisible || !this._inViewport || this._raf !== null ||
            !(this._dirty || this._scrollbarDirty) || (this.isPaused && !this._viewDirty) ||
            (this.displayMode !== 'time' && this._fftPending && !this._viewDirty)) return;
        const render = () => {
            this._raf = null;
            this.renderLoop();
        };
        this._raf = this.presentation ? this.presentation.request(render) : requestAnimationFrame(render);
    }

    _markViewDirty() {
        this._dirty = true;
        this._viewDirty = true;
        this._scheduleRender();
    }

    _invalidateFft(resetGrid = false) {
        this._fftGeneration++;
        this._fftVersion = -1;
        this._fftInput = null;
        if (resetGrid) this._fftGrid = null;
        this._fftCache.clear();
        this._fftStatistics = null;
        this._timeSeriesCache = null;
        this._waveformReady = null;
    }

    setVisible(visible) {
        if (this._disposed) return;
        this.isVisible = !!visible;
        if (this.isVisible && this._inViewport) this.resize();
        else this._releaseBackingStore();
    }

    _releaseBackingStore() {
        this._cancelRender();
        // CSS keeps the logical size. Hidden high-DPI layers need no large bitmaps.
        this.canvas.width = this.canvas.height = 1;
        this.gpuRenderer?.resize(this.width, this.height, 1, 1);
        this.gpuRenderer?.releaseTransientData?.();
        this._invalidateFft();
        this._drawState = null;
        this._frequencyPositions = null;
        this._spectrumDisplayCache = new WeakMap();
    }

    setFrames(frames) {
        if (this._disposed || this.frames === frames) return;
        this.viewport?.cancelWheelZoom(false);
        this.frames = frames;
        this.latencyTimePaint = this.latencyFrequencyPaint = this.latencyFrequencyTime = undefined;
        this._timeTickScale = null;
        this._sourceFirstOrder = frames.orderAt(0);
        this._timeWindowStartOrder = null;
        this._clearTimeZoomAnchor();
        this._invalidateFft(true);
        this._drawState = null;
        this._timeCenterOrder = null;
        this._cachedScrollTotal = 0;
        this.setChannelCount(frames.channelCount);
        this.invalidateData();
    }

    invalidateData() {
        if (this._disposed || this._presentationDeferred) return;
        if (this._waveformPending &&
            this._waveformPending.generation !== this.frames.generation) this._markViewDirty();
        const view = this.vp.time;
        if (view.autoFollow) view.scrollOffset = this._liveTimeStart();
        else if (Number.isFinite(this._timeWindowStartOrder) &&
            this.frames.orderAt(0) !== this._sourceFirstOrder)
            view.scrollOffset = Math.max(0, this.frames.indexAtOrAfterOrder(this._timeWindowStartOrder));
        this._sourceFirstOrder = this.frames.orderAt(0);
        this._timeWindowStartOrder = this.frames.orderAt(Math.floor(view.scrollOffset));
        this._dirty = true;
        this._scrollbarDirty = true;
        this._scheduleWaveformPrepare();
        this._scheduleRender();
    }

    onDataChanged() { this.invalidateData(); }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._fftGeneration++;
        this._cancelRender();
        for (const remove of this._listeners.splice(0)) remove();
        this.resizeObserver?.disconnect();
        this.intersectionObserver?.disconnect();
        this.canvas.width = this.canvas.height = 1;
        this.gpuRenderer?.dispose();
        this.viewport.cancel();
        this._selection = null;
        this._timeSeriesCache = null;
        this._drawState = null;
        this._frequencyPositions = null;
        this._spectrumDisplayCache = new WeakMap();
        this._fftCache.clear();
        this.onStatsUpdate = null;
        this.onViewportChange = null;
        this.onStatusUpdate = null;
    }

    /** Retain shared time/search markers; only visible matches are drawn. */
    followLatest() {
        this.viewport.cancelWheelZoom();
        const previousViewport = this._viewportState();
        this._selection = null; this._timeCenterOrder = null;
        this._clearTimeZoomAnchor();
        this._markViewDirty();
        this._vp.displayCount = this.displayMode === 'time'
            ? this.plotWindowPoints : this.frames.responseMode ? this._scrollTotal() : this.maxPoints;
        this._vp.autoFollow = true;
        this._clampScroll();
        this.vp.time.displayCount = this.plotWindowPoints;
        this.vp.time.autoFollow = true;
        this.vp.time.scrollOffset = Math.max(0, this.frames.length - this.plotWindowPoints);
        this._timeWindowStartOrder = this.frames.orderAt(this.vp.time.scrollOffset);
        if (this.displayMode !== 'time') this._clearYZoom('time');
        this._clearYZoom(this.displayMode);
        if (this.isPaused) this.draw();
        this._notifyViewportChange(previousViewport);
    }

    setNavigationMarkers({ timeOrder = null, matches = [], currentMatch = -1 }, redraw = true) {
        this.navigationMarkers = { timeOrder, matches, currentMatch };
        this._markViewDirty();
        if (redraw && this.isPaused && this.isVisible) this.draw();
    }

    setNavigationColors(colors = {}) {
        const next = { match: '#745a00', current: '#ff8c00', ...this.navigationColors, ...colors };
        for (const key of ['match', 'current']) {
            if (typeof next[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(next[key]))
                throw new TypeError('搜索标记颜色必须为六位 Hex 颜色');
        }
        this.navigationColors = next;
        this._markViewDirty();
        if (this.isPaused && this.isVisible) this.draw();
    }

    /* ── Resize ── */
    _displayScale() { return Number(this.canvas.closest?.('.workspace-surface')?.dataset.workspaceZoom) || 1; }

    /** 根据父容器尺寸重置画布宽高，并刷新滚动条 */
    resize() {
        if (this._disposed || this._presentationDeferred) return;
        if (this._selection)
            this.vp[this._selection.mode].autoFollow = this._selection.autoFollow;
        this._selection = null;
        this._markViewDirty();
        this._syncCanvasSize();
        this._updateScrollbar();
        if (this.isPaused) this.draw();
    }

    /** Measure without drawing: statistics can change the flex layout during a draw. */
    _syncCanvasSize() {
        const rect = this.canvas.parentElement.getBoundingClientRect();
        const css = typeof getComputedStyle === 'function' ? getComputedStyle(this.canvas.parentElement) : null;
        const inset = names => names.reduce((sum, name) => sum + (parseFloat(css?.[name]) || 0), 0);
        const insetX = inset(['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']);
        const insetY = inset(['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']);
        const sbH  = this.scrollbarWrap ? this.scrollbarWrap.offsetHeight : 12;
        const headH = this.plotHeader ? this.plotHeader.offsetHeight : 0;
        const displayScale = this._displayScale();
        this.width = Math.max(100, Math.floor(rect.width / displayScale - insetX));
        this.height = Math.max(1, Math.floor(rect.height / displayScale - sbH - headH - insetY));
        this._layoutHeaderHeight = headH;
        this._scrollbarWidth = this.scrollbarWrap?.clientWidth;
        this._yTrackLayout = null;
        if (this._selection) {
            this.vp[this._selection.mode].autoFollow = this._selection.autoFollow;
            this._selection = null;
        }
        const deviceRatio = Number(this.window.devicePixelRatio);
        const density = displayScale * (Number.isFinite(deviceRatio) && deviceRatio > 0 ? deviceRatio : 1);
        // Use the coarser of CSS pixels and device pixels as the minimum stroke width.
        this._traceDensity = Math.min(1, displayScale, density);
        // The overlay follows device pixels while coordinates remain in logical units.
        const visible = this.isVisible && this._inViewport;
        const pixelWidth = visible ? Math.ceil(this.width * density) : 1;
        const pixelHeight = visible ? Math.ceil(this.height * density) : 1;
        if (this.canvas.width !== pixelWidth) this.canvas.width = pixelWidth;
        if (this.canvas.height !== pixelHeight) this.canvas.height = pixelHeight;
        // WebGL line strips are one backing pixel wide. Use a smaller bitmap at
        // reduced workspace zoom so the lines keep their minimum displayed width.
        const compact = visible && displayScale < 1;
        const gpuWidth = compact ? Math.max(1, Math.floor(this.width * this._traceDensity)) : pixelWidth;
        const gpuHeight = compact ? Math.max(1, Math.floor(this.height * this._traceDensity)) : pixelHeight;
        this.gpuRenderer?.resize(this.width, this.height, gpuWidth, gpuHeight);
        if (this.mousePos && this._pointerClient) this.mousePos = this._pointFromPointer(this._pointerClient);
    }

    /* ── 通道管理 ── */
    /** 调整通道数量，不足时按默认色板补全，超出时裁剪 */
    setChannelCount(count) {
        if (!this.viewOnly) this.frames.setChannelCount(count);
        if (this.channels.length !== count) this._invalidateFft();
        this._cachedScrollTotal = 0;
        while (this.channels.length < count) {
            const idx = this.channels.length;
            this.channels.push({
                color:   this.defaultColors[idx % this.defaultColors.length],
                visible: false,
                name:    globalThis.SerialPlotter.formatChannelId(idx),
                gainEnabled: false, gain: 1,
                offsetEnabled: false, offset: 0
            });
        }
        while (this.channels.length > count) this.channels.pop();
        this._clampScroll();
        this._markViewDirty();
        this._updateScrollbar();
        if (this.isPaused) this.draw();
    }

    /** Return channel display metadata and calibration settings for UI and CSV. */
    getChannelMeta() {
        return this.channels.map((ch, i) => ({
            index: i, name: ch.name, color: ch.color, visible: ch.visible,
            ...(this.frames.isSignal ? { signal: this.frames.isSignal(i) } : {}),
            gainEnabled: ch.gainEnabled, gain: ch.gain,
            offsetEnabled: ch.offsetEnabled, offset: ch.offset
        }));
    }

    /** 设置指定通道的绘制颜色 */
    setChannelColor(index, color)     { if (this.channels[index]) { this.channels[index].color = color; this._markViewDirty(); } }
    /** 设置指定通道的可见性，隐藏时跳过绘制 */
    setChannelVisible(index, visible) {
        if (this.channels[index]) {
            this.channels[index].visible = visible;
            this._invalidateFft();
            this._markViewDirty();
            this._clampScroll();
            this._updateScrollbar();
            this.draw();
        }
    }
    /** 设置指定通道的显示名称 */
    setChannelName(index, name) {
        if (!this.channels[index]) return;
        this.channels[index].name = !name || name === `CH${index + 1}`
            ? globalThis.SerialPlotter.formatChannelId(index) : name;
        this._markViewDirty();
    }
    /** Update one channel's linear calibration and invalidate dependent spectra. */
    setChannelTransform(index, settings) {
        const channel = this.channels[index];
        if (!channel) return;
        const gain = Number(settings.gain);
        const offset = Number(settings.offset);
        if (!Number.isFinite(gain) || !Number.isFinite(offset))
            throw new RangeError('通道变换参数必须为有限数值');
        Object.assign(channel, {
            gainEnabled: settings.gainEnabled === true, gain,
            offsetEnabled: settings.offsetEnabled === true, offset
        });
        this._invalidateFft();
        this._markViewDirty();
        if (this.isPaused) this.draw();
    }
    /** 批量设置所有通道的可见性 */
    setAllChannelsVisible(visible) {
        this.channels.forEach(ch => { ch.visible = visible; });
        this._invalidateFft();
        this._markViewDirty();
        this._clampScroll();
        this._updateScrollbar();
        this.draw();
    }

    /** Apply imported channel settings with one cache reset and one draw. */
    setChannelSettings(settings) {
        settings.forEach((setting, index) => {
            const channel = this.channels[index];
            if (!channel) return;
            if (setting.color !== undefined) channel.color = setting.color;
            channel.visible = setting.visible !== false;
            channel.name = !setting.name || setting.name === `CH${index + 1}`
                ? globalThis.SerialPlotter.formatChannelId(index) : setting.name;
            channel.gainEnabled = setting.gainEnabled === true;
            channel.gain = setting.gain === undefined ? 1 : Number(setting.gain);
            channel.offsetEnabled = setting.offsetEnabled === true;
            channel.offset = setting.offset === undefined ? 0 : Number(setting.offset);
        });
        this._invalidateFft();
        this._markViewDirty();
        this._clampScroll();
        this._updateScrollbar();
        this.draw();
    }
    /** 应用绘图显示选项（时域/频域、Y 轴策略、去直流、Y 轴范围等） */
    setDisplayOptions(opts = {}) {
        this.viewport?.cancelWheelZoom();
        const oldMode = this.displayMode;
        const oldDc = this.removeDcForFft;
        const oldWindow = this.fftWindow;
        const oldOverlap = this.fftOverlap;
        const oldUnit = this.magnitudeUnit, oldFactor = this.dbFactor, oldUnwrap = this.phaseUnwrap;
        const oldScales = { ...this.yScaleModes };
        const oldFreqYScale = this.freqYScale;
        const oldBounds = {
            time: { ...this.yBounds.time },
            frequency: { ...this.yBounds.frequency }, phase: { ...this.yBounds.phase }
        };
        if (opts.displayMode || opts.viewMode) this.displayMode = opts.displayMode || opts.viewMode;
        if (opts.traceMode) this.traceMode = opts.traceMode;
        if (opts.yScaleMode) this.yScaleMode = opts.yScaleMode;
        if (opts.yScaleModeTime) this.yScaleModes.time = opts.yScaleModeTime;
        if (opts.yScaleModeFreq) this.yScaleModes.frequency = opts.yScaleModeFreq;
        if (opts.timeXUnit && opts.timeXUnit !== this.timeXUnit) {
            const view = this.vp.time, range = this._timeViewportRange();
            this.timeXUnit = opts.timeXUnit;
            if (!this.frames.liveTimeBounds && (view.followLag != null || view.followTime)) {
                view.scrollOffset = range.start;
                view.displayCount = Math.max(2, range.end - range.start);
                if (view.followLag != null) view.followLag = Math.max(0, this.frames.length - range.end);
                const bounds = sampleTimeBounds(this, range.start, range.end, false);
                if (bounds) this._setTimeZoomBounds(bounds, this._timeExtent().last);
                else delete view.followTime;
            }
        }
        if (typeof opts.timeFreezeXOnZoom === 'boolean' && this.timeFreezeXOnZoom !== opts.timeFreezeXOnZoom) {
            const view = this.vp.time;
            if (view.followLag != null && !this.frames.responseMode) {
                const bounds = this._timeZoomBounds();
                view.autoFollow = !opts.timeFreezeXOnZoom;
                view.followLag = Math.max(0, this.frames.length - view.scrollOffset - view.displayCount);
                if (bounds) this._setTimeZoomBounds(bounds, this._timeExtent().last);
            }
            this.timeFreezeXOnZoom = opts.timeFreezeXOnZoom;
        }
        if (opts.freqXUnit) this.freqXUnit = opts.freqXUnit;
        if (opts.freqXScale) this.freqXScale = opts.freqXScale;
        if (opts.freqYScale) this.freqYScale = opts.freqYScale;
        for (const axis of ['x', 'y'])
            this.axisNumberFormats[axis] = globalThis.SerialPlotter.readAxisNumberFormat(opts, axis, this.axisNumberFormats[axis]);
        if (opts.magnitudeUnit) this.magnitudeUnit = opts.magnitudeUnit;
        if (opts.dbFactor !== undefined) this.dbFactor = Number(opts.dbFactor);
        if (opts.phaseUnwrap !== undefined) this.phaseUnwrap = opts.phaseUnwrap;
        if (opts.phaseUnit && opts.phaseUnit !== this.phaseUnit) {
            const factor = opts.phaseUnit === 'radians' ? Math.PI / 180 : 180 / Math.PI;
            this.phaseUnit = opts.phaseUnit;
            // Bounds and interactive zooms use display units; FFT caches always keep degrees.
            for (const bounds of [this.yBounds.phase, oldBounds.phase,
                this._boxZoomY.phase, this._zoomBaseY.phase]) {
                if (bounds) { bounds.min *= factor; bounds.max *= factor; }
            }
        }
        if (opts.responseSampleRate !== undefined) this.responseSampleRate = Number(opts.responseSampleRate);
        if (opts.yScaleModePhase) this.yScaleModes.phase = opts.yScaleModePhase;
        if (opts.yMinPhase !== undefined) this.yBounds.phase.min = Number(opts.yMinPhase);
        if (opts.yMaxPhase !== undefined) this.yBounds.phase.max = Number(opts.yMaxPhase);
        if (opts.removeDcForFft !== undefined) this.removeDcForFft = !!opts.removeDcForFft;
        if (opts.fftWindow) this.fftWindow = opts.fftWindow;
        if (opts.fftOverlap !== undefined)
            this.fftOverlap = Number.isInteger(opts.fftOverlap) && opts.fftOverlap >= 0 && opts.fftOverlap <= plotterLimits.maxFftOverlap
                ? opts.fftOverlap : null;
        if (opts.yMinTime !== undefined && opts.yMinTime !== '') this.yBounds.time.min = parseFloat(opts.yMinTime);
        if (opts.yMaxTime !== undefined && opts.yMaxTime !== '') this.yBounds.time.max = parseFloat(opts.yMaxTime);
        if (opts.yMinFreq !== undefined && opts.yMinFreq !== '') this.yBounds.frequency.min = parseFloat(opts.yMinFreq);
        if (opts.yMaxFreq !== undefined && opts.yMaxFreq !== '') this.yBounds.frequency.max = parseFloat(opts.yMaxFreq);
        if (oldMode !== this.displayMode && this._selection) {
            this.vp[this._selection.mode].autoFollow = this._selection.autoFollow;
            this._selection = null;
        }
        if (opts.resetYZoom) this._clearYZoom(this.displayMode);
        if (oldFreqYScale !== this.freqYScale) this._clearYZoom('frequency');
        if (oldUnit !== this.magnitudeUnit || oldFactor !== this.dbFactor) this._clearYZoom('frequency');
        if (oldUnwrap !== this.phaseUnwrap) this._clearYZoom('phase');
        for (const mode of ['time', 'frequency', 'phase']) {
            if (oldScales[mode] !== this.yScaleModes[mode] ||
                oldBounds[mode].min !== this.yBounds[mode].min ||
                oldBounds[mode].max !== this.yBounds[mode].max)
                this._clearYZoom(mode);
        }
        const fftSettingsChanged = oldDc !== this.removeDcForFft || oldWindow !== this.fftWindow || oldOverlap !== this.fftOverlap;
        if (oldMode !== this.displayMode || fftSettingsChanged) this._invalidateFft(fftSettingsChanged);
        this._markViewDirty();
        if (this.isPaused) this.draw();
    }

    /** 追加一帧数据到各通道缓冲区，超出 maxPoints 时自动丢弃最早数据 */
    addFrame(valuesArray, frameBytes, timeStr, order, timestamp, metadata) {
        if (this._disposed || this.viewOnly) return;
        if (this.isPaused && !metadata?.capturedBeforePause) return;
        const timeView = this.vp.time;
        const previousLength = this.frames.length;
        const previousOffset = timeView.scrollOffset;
        const evictsOldest = previousLength === this.frames.capacity;
        this.frames.append(valuesArray, frameBytes, timeStr, order, timestamp, metadata);
        if (timeView.autoFollow)
            timeView.scrollOffset = this._liveTimeStart();
        else {
            if (evictsOldest) timeView.scrollOffset = Math.max(0, previousOffset - 1);
            this._scrollbarDirty = true;
        }
        if (this.displayMode !== 'time' && this._vp.autoFollow)
            this._vp.scrollOffset = Math.max(0, this._scrollTotal() - this._vp.displayCount);
        if (this.displayMode !== 'time' || timeView.autoFollow ||
            previousLength < previousOffset + timeView.displayCount ||
            (evictsOldest && previousOffset === 0)) this._dirty = true;
        this._sourceFirstOrder = this.frames.orderAt(0);
        this._scheduleRender();
    }

    /** 清空所有通道数据，重置时域/频域视口到跟随模式 */
    clear() {
        this.latencyTimePaint = this.latencyFrequencyPaint = this.latencyFrequencyTime = undefined;
        this.viewport?.cancelWheelZoom(false);
        this._clearTimeZoomAnchor();
        this._selection = null;
        this._timeCenterOrder = null;
        this.navigationMarkers = { timeOrder: null, matches: [], currentMatch: -1 };
        this._clearYZoom('time');
        this._clearYZoom('frequency');
        if (!this.viewOnly) this.frames.clear();
        this._timeTickScale = null;
        this.sampleRateHz = 0;
        this._invalidateFft(true);
        this._cachedScrollTotal = 0;
        for (const mode of ['time', 'frequency', 'phase']) {
            this.vp[mode].scrollOffset = 0;
            this.vp[mode].autoFollow = true;
        }
        this._updateScrollbar(); this.draw();
    }

    setPresentationDeferred(deferred) {
        if (Boolean(this._presentationDeferred) === deferred) return;
        this._presentationDeferred = deferred;
        if (deferred) { this.viewport.cancelWheelZoom(); this._cancelRender(); }
        else {
            this.invalidateData();
            this.resize();
        }
    }

    /** 切换暂停状态，返回当前是否暂停 */
    togglePause() {
        this.isPaused = !this.isPaused;
        if (!this.isPaused && this.fftOverlap !== null) this._invalidateFft(true);
        this._markViewDirty();
        return this.isPaused;
    }

    /** 使用共享数据源的稳定采样率换算坐标，暂停时保留该值。 */
    setSampleRateHz(rate) {
        if (!Number.isFinite(rate) || rate <= 0) return;
        if (rate !== this.sampleRateHz) {
            this.sampleRateHz = rate;
            this._markViewDirty();
        }
    }

    get frequencySampleRate() { return this._fftInput?.sampleRate ?? this.sampleRateHz; }

    _formatFrequencyBin(bin, fftSize, unit = this.freqXUnit) {
        if (this.frames.responseMode && unit !== 'bins') {
            if (!(fftSize > 0)) return '-- cycles/sample';
            return this.responseSampleRate > 0 ? `${this._formatAxisNumber(bin * this.responseSampleRate / fftSize)} Hz`
                : `${this._formatAxisNumber(bin / fftSize)} cycles/sample`;
        }
        if (unit === 'bins') return String(Math.round(bin));
        const rate = this.frequencySampleRate;
        if (!(rate > 0) || !(fftSize > 0)) return '-- Hz';
        return `${this._formatAxisNumber(bin * rate / fftSize)} Hz`;
    }

    _formatAxisNumber(value) {
        return globalThis.SerialPlotter.formatPlotAxisCoordinate(value, this.axisNumberFormats.x);
    }

    _formatYValue(value, logarithmic) {
        const { customAxisNumberFormat, formatAxisValue } = globalThis.SerialPlotter;
        const format = this.axisNumberFormats.y;
        if (customAxisNumberFormat(format)) return formatAxisValue(value, format, logarithmic ? 4 : 6);
        return logarithmic ? Number(value.toPrecision(4)).toString() : value.toFixed(6);
    }

    _formatTimeIndex(index, unit = this.timeXUnit, samplePrecision = 0) {
        if (unit !== 's') return String(index);
        if (!(this.sampleRateHz > 0)) return '-- s';
        const first = this.fixedTimeRate ? this.frames.frameOrdinalAt?.(0) : 0;
        const seconds = ((Number.isFinite(first) ? first : 0) + index) / this.sampleRateHz;
        if (!samplePrecision || globalThis.SerialPlotter.customAxisNumberFormat(this.axisNumberFormats.x)) return `${this._formatAxisNumber(seconds)} s`;
        // Keep fractional samples visible even when a full sample is under a millisecond.
        const decimals = Math.max(3, Math.min(15, Math.ceil(Math.log10(this.sampleRateHz)) + samplePrecision));
        return `${Number(seconds.toFixed(decimals))} s`;
    }

    /** 设置每个通道的最大采样点数 */
    setMaxPoints(size) {
        const fullFrequencyView = this.vp.frequency.autoFollow &&
            this.vp.frequency.displayCount === this.maxPoints;
        if (!this.viewOnly) this.frames.resize(size);
        this._cachedScrollTotal = 0;
        this.maxPoints = size;
        const windowShrank = this.plotWindowPoints > size;
        this.plotWindowPoints = Math.min(this.plotWindowPoints, size);
        this.vp.time.displayCount = Math.min(this.vp.time.displayCount, this.plotWindowPoints);
        if (windowShrank) {
            this._fftGrid = null;
            this._clearTimeZoomAnchor();
            this.vp.time.displayCount = this.plotWindowPoints;
            this.vp.time.autoFollow = true;
            this.vp.time.scrollOffset = Math.max(0, this.frames.length - this.plotWindowPoints);
            this._clearYZoom('time');
        }
        this.vp.frequency.displayCount = fullFrequencyView ? size
            : Math.min(this.vp.frequency.displayCount, size);
        this._clampScroll();
        this._markViewDirty();
    }

    setPlotWindowPoints(size, { preserveViewport = false } = {}) {
        if (!Number.isSafeInteger(size) || size < plotterLimits.minPoints || size > this.maxPoints)
            throw new RangeError(`绘图窗口需为 ${plotterLimits.minPoints}–${this.maxPoints} 个采样点`);
        if (size === this.plotWindowPoints) return;
        const time = this.vp.time, previousSize = this.plotWindowPoints;
        this.plotWindowPoints = size;
        this._fftGrid = null;
        if (preserveViewport && (!time.autoFollow || time.followLag || time.followTime || time.displayCount !== previousSize)) {
            time.displayCount = Math.min(time.displayCount, size);
            this._markViewDirty();
            if (this.displayMode === 'time') this._updateScrollbar();
            return;
        }
        this._clearTimeZoomAnchor();
        this._timeCenterOrder = null;
        this.vp.time.displayCount = size;
        this.vp.time.scrollOffset = Math.max(0, this.frames.length - size);
        this.vp.time.autoFollow = true;
        this._clearYZoom('time');
        this._markViewDirty();
        if (this.displayMode === 'time') this._updateScrollbar();
        if (this.isPaused) this.draw();
    }

    setComputeWindowPoints(size) {
        size = Number.isInteger(size) && size >= 2 ? Math.min(size, plotterLimits.maxPlotWindowPoints) : 0;
        if (size === this.computeWindowPoints) return;
        this.computeWindowPoints = size;
        this._invalidateFft(true);
        this._markViewDirty();
    }

    jumpToFrame(index) {
        this.viewport.cancelWheelZoom();
        if (this.frames.responseMode) return false;
        if (!this.frames.length) return false;
        this._clearTimeZoomAnchor();
        const target = Math.max(0, Math.min(this.frames.length - 1, Math.round(index)));
        const view = this.vp.time;
        const count = Math.max(2, Math.min(this.plotWindowPoints, view.displayCount));
        view.displayCount = count;
        view.autoFollow = false;
        this._timeCenterOrder = this.frames.orderAt(target);
        view.scrollOffset = this._timeViewportRange().start;
        this._timeWindowStartOrder = this.frames.orderAt(view.scrollOffset);
        this._markViewDirty();
        if (this.displayMode === 'time') this._updateScrollbar();
        if (this.isPaused && this.isVisible) this.draw();
        return true;
    }

    /** Search reference index; an even-sized viewport can be centered between samples. */
    currentFrameIndex() { return this.currentTimeFrameIndex(); }

    getReferenceByteOffset() {
        if (this.frames.responseMode) return null;
        const index = Math.round(this.currentTimeFrameIndex());
        return index < 0 ? null : this.frames.rawByteOffsetAt(index) ?? null;
    }

    jumpToByteOffset(offset) {
        if (!Number.isFinite(offset) || !this.frames.length) return false;
        let low = 0, high = this.frames.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.frames.rawByteOffsetAt(mid) <= offset) low = mid + 1;
            else high = mid;
        }
        const index = low - 1;
        if (index < 0 || offset >= this.frames.rawByteOffsetAt(index) + this.frames.rawBytesAt(index).length)
            return false;
        return this.jumpToFrame(index);
    }

    currentTimeFrameIndex() {
        if (this.frames.responseMode) return -1;
        if (!this.frames.length) return -1;
        if (this.vp.time.autoFollow && !this.vp.time.followLag && !this.vp.time.followTime?.lag &&
            this._timeCenterOrder === null) return this.frames.length - 1;
        if (this._timeCenterOrder !== null) {
            const range = this._timeViewportRange();
            if (this._timeCenterOrder !== null)
                return range.start + Math.floor((range.end - range.start) / 2);
        }
        const range = this._timeViewportRange();
        const center = range.start + (range.end - range.start - 1) / 2;
        return Math.max(0, Math.min(this.frames.length - 1, center));
    }

    /* ── FFT & 统计分析 ── */

    /**
     * 汇总单通道的统计信息，多通道返回 null。
     * 基本统计在时域使用当前视口，在频域使用 FFT 输入范围；
     * 主频和主周期来自当前 FFT。
     */
    _buildSummary(visibleSeries, viewMode, viewport) {
        if (this.frames.responseMode) return null;
        if (visibleSeries.length !== 1) {
            return null;
        }
        const series = visibleSeries[0];
        const cached = this._fftCache.get(series.channelIndex);
        if (viewMode !== 'time') {
            const stats = cached?.statistics ?? this._fftStatistics;
            return stats ? this._summaryForDisplay(series, stats, cached) : null;
        }

        const visibleValues = series.rawValues;
        const limit = this._computeSampleLimit();
        const limited = visibleValues?.length > limit;
        const valuesInWindow = limited ? visibleValues.slice(-limit) : visibleValues;
        const backend = this.fftWorkerPool?.backend;
        const remote = backend?.session && backend.supportsAnalysis?.({ kind: 'signal-summary' });
        const spectrum = () => !this.isPaused && cached && performance.now() - this._fftAt < timeSummarySpectrumIntervalMs
            ? cached : this._frequencyForChannel(series.channelIndex);
        if (remote) {
            const freq = spectrum();
            const input = this._frequencyInputRange();
            const display = this._limitComputeRange(viewport ?? this._timeViewportRange());
            const sameRange = input.start === display.start && input.end === display.end &&
                !((this.computeWindowPoints || limited) && series.direct);
            const stats = sameRange ? freq.statistics : this._requestVisibleStatistics(backend, series, display, valuesInWindow);
            return stats ? this._summaryForDisplay(series, stats, freq) : null;
        }
        const stats = summarizePlotSamples(valuesInWindow);
        return stats ? this._summaryForDisplay(series, stats, spectrum()) : null;
    }

    _summaryForDisplay(series, statistics, freqSeries) {
        const freq = freqSeries.dominantBin && freqSeries.fftSize ? freqSeries.dominantBin / freqSeries.fftSize : 0;
        const period = freqSeries.dominantBin ? (freqSeries.fftSize / freqSeries.dominantBin) : 0;
        return {
            channelLabel: series.ch.name || globalThis.SerialPlotter.formatChannelId(series.channelIndex),
            ...statistics,
            freq,
            dominantBin: freqSeries.fftSize ? freqSeries.dominantBin : null,
            period: period || null
        };
    }

    _requestVisibleStatistics(backend, series, range, visibleValues = series.rawValues) {
        const source = this.frames, version = source.version, generation = this._fftGeneration, now = performance.now();
        const key = [generation, series.channelIndex, range.start, range.end].join(':');
        const cached = this._visibleStatistics;
        const sameChannel = cached?.source === source && cached.generation === generation &&
            cached.channel === series.channelIndex;
        const visible = sameChannel && (!this.isPaused || cached.key === key);
        const due = !visible || (cached.version !== version || cached.key !== key) &&
            now - cached.at >= timeSummarySpectrumIntervalMs;
        if (!this._statisticsPending && backend.state === 'bound' && due) {
            const pending = this._statisticsPending = {};
            const values = visibleValues ?? this._transformedChannelSlice(series.channelIndex, range.start, range.end);
            backend.runAnalysis({ kind: 'signal-summary', values }).then(stats => {
                if (this._disposed || this.frames !== source || this._fftGeneration !== generation) return;
                this._visibleStatistics = { source, generation, channel: series.channelIndex,
                    key, version, at: performance.now(), stats };
                this._markViewDirty();
            }, () => {}).finally(() => { if (this._statisticsPending === pending) this._statisticsPending = null; });
        }
        return visible ? cached.stats : null;
    }

    /** 通过 onStatsUpdate 回调向 app.js 推送统计信息 */
    _emitStats(stats) {
        if (this.onStatsUpdate) this.onStatsUpdate(stats || null);
    }

    _transformedChannelSlice(index, start = 0, end = this.frames.length) {
        const first = Math.max(0, start);
        const last = Math.min(end, this.frames.length);
        const bulk = typeof this.frames.copyChannel === 'function';
        const values = bulk ? this.frames.copyChannel(index, first, last) : new Float64Array(Math.max(0, last - first));
        const channel = this.channels[index];
        const transform = channel.gainEnabled || channel.offsetEnabled;
        if (bulk && !transform) return values;
        for (let i = first; i < last; i++) {
            const value = bulk ? values[i - first] : this.frames.getValue(index, i);
            values[i - first] = transform
                ? globalThis.SerialPlotter.transformChannelValue(value, channel) : value;
        }
        return values;
    }

    /** Center where possible, but never extend a time window past retained samples. */
    _timeViewportRange() {
        const total = this.frames.length;
        const bounds = this._selection?.timeBounds ?? this._timeZoomBounds();
        if (bounds) return { start: this._timeBoundaryIndex(bounds.first, false),
            end: this._timeBoundaryIndex(bounds.last, true) };
        const count = Math.min(total, Math.max(2, Math.floor(this.vp.time.displayCount)));
        let start = Math.floor(this.vp.time.scrollOffset);
        if (this._timeCenterOrder !== null) {
            const center = this.frames.indexAtOrAfterOrder(this._timeCenterOrder);
            if (this.frames.orderAt(center) === this._timeCenterOrder) start = center - Math.floor(count / 2);
            else this._timeCenterOrder = null;
        }
        start = Math.max(0, Math.min(start, total - count));
        return { start, end: start + count };
    }

    _clearTimeZoomAnchor() {
        delete this.vp.time.followLag;
        delete this.vp.time.followTime;
        this._frozenTimeEnd = null;
    }

    _liveTimeStart() {
        const view = this.vp.time;
        return Math.max(0, this.frames.length - view.displayCount - (view.followLag ?? 0));
    }

    _timeExtent() {
        if (this.frames.responseMode) return null;
        return this.frames.liveTimeBounds ? this.frames.liveTimeBounds(Infinity, this._workspaceTimeChannels())
            : sampleTimeBounds(this, 0, this.frames.length, false);
    }

    _workspaceTimeChannels() {
        if (!this.frames.sourceHistories?.size) return undefined;
        return this.channels.flatMap((channel, index) => channel.visible ? [index] : []);
    }

    _timeZoomBounds() {
        const view = this.vp.time;
        if (!view.followTime) return null;
        const extent = this._timeExtent();
        if (!extent) return null;
        // A restored historical viewport uses its retained sample offset as its anchor.
        if (!view.autoFollow && this._frozenTimeEnd == null)
            this._frozenTimeEnd = Math.min(extent.last, plotTimeAt(this, Math.min(this.frames.length - 1,
                Math.floor(view.scrollOffset))) + view.followTime.span);
        const end = view.autoFollow ? extent.last - view.followTime.lag : this._frozenTimeEnd;
        if (!Number.isFinite(end)) return null;
        const first = Math.max(extent.first, Math.min(extent.last - view.followTime.span, end - view.followTime.span));
        return { first, last: Math.min(extent.last, first + view.followTime.span) };
    }

    _setTimeZoomBounds(bounds, latest) {
        // Several frames can share one browser-read timestamp. Keep their sample viewport
        // until two distinct timestamps define a duration.
        if (!(bounds.last > bounds.first) || !Number.isFinite(latest)) {
            delete this.vp.time.followTime;
            this._frozenTimeEnd = null;
            return;
        }
        this.vp.time.followTime = { lag: Math.max(0, latest - bounds.last), span: bounds.last - bounds.first };
        this._frozenTimeEnd = this.vp.time.autoFollow ? null : bounds.last;
    }

    _frequencyViewport(total, preview) {
        const minimum = this._minimumXIndex(), maximum = total - 1;
        if (maximum <= minimum) return { first: minimum, last: maximum };
        const span = Math.min(maximum - minimum, Math.max(1, preview ? preview[1] - preview[0] : this._vp.displayCount - 1));
        const first = Math.min(maximum - span, Math.max(minimum, preview?.[0] ?? this._vp.scrollOffset));
        return { first, last: Math.min(maximum, first + span) };
    }

    _computeSampleLimit() {
        return Math.min(this.computeWindowPoints || Infinity, plotterLimits.maxPlotWindowPoints);
    }

    _limitComputeRange(range) {
        const limit = this._computeSampleLimit();
        return range.end - range.start > limit ? { start: range.end - limit, end: range.end } : range;
    }

    _fftFirstOrdinal() {
        const first = this.frames.frameOrdinalAt?.(0);
        return Number.isFinite(first) ? first : Number.isFinite(this.frames.next) ? this.frames.head : 0;
    }

    get _fftInputRange() {
        if (!this._fftInput || this._fftInput.sourceGeneration !== this.frames.generation) return null;
        const first = this._fftFirstOrdinal();
        return { start: this._fftInput.first - first, end: this._fftInput.last - first };
    }

    _frequencyInputRange(mode = this.displayMode) {
        return this._fftWindow(mode).range;
    }

    /** Advance the live FFT by samples received since its last submission. */
    _fftWindow(mode = this.displayMode) {
        const sourceGeneration = this.frames.generation;
        if (this.frames.responseMode) return { range: { start: 0, end: this.frames.count },
            first: 0, last: this.frames.count, sourceGeneration, grid: null };
        const total = this.frames.length;
        const head = this._fftFirstOrdinal();
        const overlap = this.fftOverlap !== null && mode !== 'time';
        const time = this.vp.time;
        const centeredHistory = this.displayMode !== 'time' && this._timeCenterOrder !== null;
        const historical = this.isPaused || mode !== 'time' && (centeredHistory ||
            overlap && (!time.autoFollow || time.followLag > 0 || time.followTime?.lag > 0));
        const range = this._limitComputeRange(historical ? this._timeViewportRange()
            : { start: Math.max(0, total - this.plotWindowPoints), end: total });
        const latest = head + range.end;
        const sections = this.frames.segments;
        let sampleRate, rateStart = head;
        if (sections?.length && range.end > range.start) {
            let index = sections.length - 1;
            while (index >= 0 && sections[index].first >= latest) index--;
            if (index >= 0) {
                const step = sections[index].step;
                sampleRate = 1000 / step;
                // Keep the preceding grid only while it uses the same sample period.
                const earliest = head + Math.max(0, range.start - (range.end - range.start) + 1);
                while (index > 0 && sections[index].first > earliest && sections[index - 1].step === step) index--;
                rateStart = Math.max(head, sections[index].first);
            }
        }
        const start = Math.max(range.start, rateStart - head);
        const count = range.end - start;
        if (!overlap || historical || count < 2)
            return { range: { start, end: range.end }, first: head + start, last: latest,
                sourceGeneration, sampleRate, grid: null, historical };

        let grid = this._fftGrid;
        const hop = count - Math.floor(count * this.fftOverlap / 100);
        if (grid?.sourceGeneration !== sourceGeneration || grid?.count !== count || grid?.sampleRate !== sampleRate)
            grid = { sourceGeneration, count, sampleRate, anchor: latest };
        let last = latest - grid.anchor >= hop ? latest : grid.anchor;
        const previous = this._fftPending?.input ?? this._fftInput;
        // A completed or in-flight window can survive input eviction until its next hop.
        if (last - count < rateStart && (previous?.grid !== grid || previous.last !== last)) last = latest;
        return { range: { start: last - count - head, end: last - head },
            first: last - count, last, sourceGeneration, sampleRate, grid };
    }

    _isFftCurrent(input) {
        return sameFftWindow(this._fftInput, input) &&
            (input.grid ? this._fftInput.grid === input.grid : this._fftVersion === this.frames.version);
    }

    /** 对所有可见通道的当前输入范围执行 FFT，结果缓存在 Map 中供 draw 复用。 */
    _computeFftForVisibleChannels() {
        if (this.frames.rawMode) { this._fftCache.clear(); return this._fftCache; }
        const now = performance.now();
        const input = this._fftWindow(), { range } = input;
        if (this._isFftCurrent(input)) return this._fftCache;
        if (this._fftPending) return this._fftCache;
        if (this.fftWorkerPool?.backend?.state === 'offline') return this._fftCache;
        if (input.grid) {
            this._fftGrid = input.grid;
            input.grid.anchor = input.last;
        }
        if (this.fftWorkerPool && !this.frames.responseMode) {
            const frames = this.frames, version = frames.version, generation = this._fftGeneration;
            const inputs = [];
            for (let idx = 0; idx < this.channels.length; idx++) {
                if (!this.channels[idx].visible || !frames.length) continue;
                const channel = this.channels[idx];
                inputs.push({ idx, options: { channel: idx, start: range.start, end: range.end,
                    removeDc: this.removeDcForFft, windowType: this.fftWindow,
                    summaryOnly: this.fftWorkerPool.backend?.state === 'bound' && this.displayMode === 'time',
                    spectrumView: this.fftWorkerPool.backend?.state === 'bound' ? this.displayMode : undefined,
                    transform: channel.gainEnabled || channel.offsetEnabled,
                    gain: channel.gainEnabled ? channel.gain : 1,
                    offset: channel.offsetEnabled ? channel.offset : 0 } });
            }
            if (inputs.length) {
                if (inputs.length === 1 && this.fftWorkerPool.backend?.session &&
                    this.fftWorkerPool.backend.supportsAnalysis?.({ kind: 'signal-summary' }))
                    inputs[0].options.includeSummary = true;
                const request = { input };
                const valid = () => {
                    if (this._disposed || this.frames !== frames || this._fftGeneration !== generation ||
                        frames.generation !== input.sourceGeneration) return false;
                    if (this.displayMode === 'time') return true;
                    const target = this._fftWindow();
                    if (input.grid) return target.grid === input.grid;
                    return !target.grid && (input.historical || target.historical
                        ? sameFftWindow(input, target) : true);
                };
                this._fftPending = request;
                this._fftAt = now;
                Promise.all(inputs.map(({ idx, options }) => {
                    const needsStats = inputs.length === 1 && this.displayMode !== 'time' && !options.includeSummary;
                    let statistics;
                    const readValues = () => {
                        const values = this._transformedChannelSlice(idx, range.start, range.end);
                        if (needsStats) statistics = summarizePlotSamples(values);
                        return values;
                    };
                    const task = this.fftWorkerPool.requestFft
                        ? this.fftWorkerPool.requestFft(frames, options, readValues)
                        : this.fftWorkerPool.runTask({ kind: 'fft', values: readValues(),
                            removeDc: options.removeDc, windowType: options.windowType });
                    if (needsStats && statistics === undefined) readValues();
                    return task.then(result => [idx, result, statistics]);
                })).then(entries => {
                    if (this._fftPending !== request) return;
                    this._fftPending = null;
                    if (!valid()) {
                        if (!this._disposed) this._markViewDirty();
                        return;
                    }
                    this._fftCache = new Map(entries);
                    this._fftStatistics = entries.length === 1 ? entries[0][2] : null;
                    this._fftVersion = version;
                    this._fftInput = input;
                    this._fftAt = performance.now();
                    this._fftRevision++;
                    this._markViewDirty();
                }).catch(() => {
                    if (this._fftPending !== request) return;
                    this._fftPending = null;
                    if (valid()) {
                        if (this.fftWorkerPool?.backend?.session) {
                            this._fftVersion = version;
                            this._fftInput = input;
                        } else this.fftWorkerPool = null;
                    }
                    if (!this._disposed) this._markViewDirty();
                });
                return this._fftCache;
            }
        }
        const results = new Map();
        const needsStats = this.displayMode !== 'time' && this.channels.filter(channel => channel.visible).length === 1;
        let statistics = null;
        for (let idx = 0; idx < this.channels.length; idx++) {
            const ch = this.channels[idx];
            if (!ch.visible || this.frames.length === 0) continue;
            if (this.frames.responseMode) results.set(idx, this.frames.frequencyForChannel(idx));
            else {
                const values = this._transformedChannelSlice(idx, range.start, range.end);
                const spectrum = globalThis.SerialPlotter.prepareFrequencySeries(values, this.removeDcForFft, this.fftWindow);
                if (needsStats) statistics = summarizePlotSamples(values);
                results.set(idx, spectrum);
            }
        }
        this._fftCache = results;
        this._fftStatistics = statistics;
        this._fftVersion = this.frames.version;
        this._fftInput = input;
        this._fftAt = now;
        if (results.size > 0) this._fftRevision++;
        return results;
    }

    _frequencyForChannel(index) {
        const results = this._computeFftForVisibleChannels();
        return results.get(index) || { mags: [], dominantBin: 0, fftSize: 0 };
    }

    _spectrumValues(freq, start, end) {
        const key = [this.displayMode, this.magnitudeUnit, this.dbFactor, this.phaseUnwrap,
            this.phaseUnit, start, end].join(':');
        const cached = this._spectrumDisplayCache.get(freq) ?? {};
        if (cached.key === key) return cached.values;
        let source = freq.mags, factor = 1;
        if (this.displayMode === 'phase') {
            if (this.phaseUnwrap) {
                cached.unwrapped ??= freq.unwrappedPhases ?? globalThis.SerialPlotter.unwrapPhaseDegrees(freq.phases ?? []);
                source = cached.unwrapped;
            } else source = freq.phases ?? [];
        } else if (this.magnitudeUnit === 'db' && freq.logMags) {
            source = freq.logMags;
            factor = this.dbFactor;
        }
        let values = source.subarray ? source.subarray(start, end) : source.slice(start, end);
        if (this.displayMode === 'phase' && this.phaseUnit === 'radians') {
            values = Float64Array.from(values, value => value * Math.PI / 180);
        } else if (this.displayMode !== 'phase' && this.magnitudeUnit === 'db') {
            values = freq.logMags ? Float64Array.from(values, value => value * factor)
                : Float64Array.from(values, value => globalThis.SerialPlotter.decibelMagnitude(value, this.dbFactor));
        }
        Object.assign(cached, { key, values });
        this._spectrumDisplayCache.set(freq, cached);
        return values;
    }

    _synchronizedTraceEdge(channel, next, time) {
        if (next <= 0 || next >= this.frames.length) return;
        const before = plotTimeAt(this, next - 1), after = plotTimeAt(this, next);
        if (!(before < time && time < after) ||
            this.frames.segments?.some(segment => segment.first === this.frames.head + next)) return;
        const [left, right] = this._transformedChannelSlice(channel, next - 1, next + 1);
        if (!Number.isFinite(left) || !Number.isFinite(right)) return;
        const fraction = (time - before) / (after - before);
        return (1 - fraction) * left + fraction * right;
    }

    /**
     * 收集可见通道的数据：
     *   - 时域模式：取视口范围 [startIdx, actualEnd) 内的数据
     *   - 频域模式：取预计算的 FFT 结果中 [startIdx, actualEnd) 范围的频谱 bins
     */
    _collectWindowSeries(startIdx, actualEnd, fftResults, aligned) {
        const cached = this._timeSeriesCache;
        const timeProjection = activeTimeProjection(this);
        const receiveSeconds = this.receiveTimeAxis && this.timeXUnit === 's';
        if (this.displayMode === 'time' && cached?.frames === this.frames && cached.version === this.frames.version &&
            cached.start === startIdx && cached.end === actualEnd && cached.receiveSeconds === receiveSeconds &&
            cached.first === aligned?.first && cached.last === aligned?.last &&
            cached.timeProjection === timeProjection && cached.projectReceiveTime === this.projectReceiveTime) return cached.series;
        const series = [];
        for (let idx = 0; idx < this.channels.length; idx++) {
            const ch = this.channels[idx];
            if (!ch.visible || (!this.frames.length && !this.frames.hasPendingTrace)) continue;
            if (this.displayMode !== 'time') {
                const freq = fftResults.get(idx);
                if (!freq || freq.mags.length === 0) continue;
                // 取视口范围内的频谱 bins
                const mags = this._spectrumValues(freq, startIdx, actualEnd);
                if (mags.length === 0) continue;
                series.push({
                    channelIndex: idx, ch,
                    mags,
                    dominantBin: freq.mags[freq.dominantBin] > 0 ? freq.dominantBin : null,
                    fftSize: freq.fftSize
                });
            } else {
                const direct = this.frames.rawTraceAt?.(idx, startIdx, actualEnd, aligned);
                const synchronized = aligned && this.frames.indexAtTimeBoundary && !direct;
                const start = synchronized ? this.frames.indexAtTimeBoundary(aligned.first) : startIdx;
                const end = synchronized ? this.frames.indexAtTimeBoundary(aligned.last, true) : actualEnd;
                const rawValues = !direct ? this._transformedChannelSlice(idx, start, end)
                    : ch.gainEnabled || ch.offsetEnabled ? direct.values.map(value => globalThis.SerialPlotter.transformChannelValue(value, ch)) : direct.values;
                const edges = synchronized && aligned.first < aligned.last
                    ? [this._synchronizedTraceEdge(idx, start, aligned.first), this._synchronizedTraceEdge(idx, end, aligned.last)] : null;
                if (rawValues.length === 0 && !edges?.some(Number.isFinite)) continue;
                const times = direct?.times ?? (aligned
                    ? Float64Array.from({ length: rawValues.length }, (_, i) => plotTimeAt(this, start + i)) : null);
                const recoveredIndices = direct?.recoveredIndices ?? this.frames.formulaRecoveryIndices?.(idx, start, end);
                series.push({ channelIndex: idx, ch, rawValues, mags: rawValues, times, sampleStart: start,
                    direct, recoveredIndices, edges, dominantBin: 0, fftSize: rawValues.length });
            }
        }
        if (this.displayMode === 'time') this._timeSeriesCache = {
            frames: this.frames, version: this.frames.version, start: startIdx, end: actualEnd,
            first: aligned?.first, last: aligned?.last,
            receiveSeconds, timeProjection, projectReceiveTime: this.projectReceiveTime, series
        };
        return series;
    }

    _prepareTracePoints(series, start, end, width, scale, pixels, aligned, frequency) {
        let positions;
        if (this.displayMode !== 'time') {
            const cached = this._frequencyPositions;
            const { first, last } = frequency;
            if (cached?.start === start && cached.end === end && cached.width === width &&
                cached.scale === scale && cached.first === first && cached.last === last) {
                positions = cached.values;
            } else {
                const { axisToDomain } = globalThis.SerialPlotter;
                positions = new Float64Array(Math.max(0, end - start));
                const domainStart = axisToDomain(first, scale), span = axisToDomain(last, scale) - domainStart;
                for (let i = 0; i < positions.length; i++) positions[i] = span > 0
                    ? (axisToDomain(start + i, scale) - domainStart) / span * width : 0;
                this._frequencyPositions = { start, end, width, scale, first, last, values: positions };
            }
        }
        const maxStep = this._maxPhaseStep;
        const firstIndex = this.displayMode === 'time' ? this._traceFirstIndex(start) : start;
        const { bucketTraceExtrema } = globalThis.SerialPlotter;
        for (const item of series) {
            if (this.displayMode === 'time') {
                if (item.points && item.pointWidth === width && item.pointPixels === pixels) continue;
                const timeSpan = aligned && aligned.last - aligned.first;
                const points = bucketTraceExtrema(item.rawValues, pixels, { firstIndex, times: item.times, timeSpan });
                this._setTimeTracePoints(item, points, end - start, width, pixels, aligned);
            } else {
                item.points = globalThis.SerialPlotter.bucketAxisExtrema(
                    item.mags, positions, maxStep, this._traceDensity);
                for (const point of item.points) point.x = positions[point.index];
                item.peakX = item.dominantBin == null ? undefined : positions[item.dominantBin - start];
            }
        }
    }

    _traceFirstIndex(start) {
        const ordinal = this.frames.frameOrdinalAt?.(start);
        return Number.isFinite(ordinal) ? ordinal : start;
    }

    _setTimeTracePoints(item, points, count, width, pixels, aligned) {
        if (item.times) {
            const { first, last } = aligned;
            const span = Math.max(Number.EPSILON, last - first);
            for (const point of points) {
                point.x = (item.times[point.index] - first) / span * width;
                point.synthetic = point.index === 0 && item.direct?.syntheticStart ||
                    point.index === item.rawValues.length - 1 && item.direct?.syntheticEnd;
            }
        } else {
            const step = width / Math.max(1, count - 1);
            for (const point of points) point.x = point.index * step;
        }
        if (item.recoveredIndices) for (const point of points)
            if (item.recoveredIndices.has(point.index)) point.recovered = true;
        if (item.edges) {
            // Only the line continues to a fractional edge. Existing samples retain their markers.
            const [left, right] = item.edges;
            if (Number.isFinite(left)) points.unshift({ x: 0, value: left, synthetic: true });
            if (Number.isFinite(right)) points.push({ x: width, value: right, synthetic: true });
        }
        item.points = points;
        item.pointWidth = width;
        item.pointPixels = pixels;
    }

    _canPrepareWaveform() {
        return this.window.Worker && waveformPointWorkers.get(this.window) !== null && !this._disposed &&
            this.isVisible && this._inViewport && !this.isPaused && !this._presentationDeferred && !this._viewDirty &&
            this.displayMode === 'time' && this.vp.time.autoFollow && !this._selection && !this.frames.responseMode &&
            !this.presentation?.isBackground();
    }

    _scheduleWaveformPrepare() {
        if (!this.window.queueMicrotask || this._waveformPrepareQueued || this._waveformPending || this._waveformReady ||
            !this._canPrepareWaveform() || this.frames.length < minWorkerTracePoints) return;
        this._waveformPrepareQueued = true;
        this.window.queueMicrotask(() => {
            this._waveformPrepareQueued = false;
            if (this._dirty && !this._waveformReady && !this._waveformPending) this._prepareLiveTimeFrame();
        });
    }

    _rebaseWaveformFrame(request) {
        const frames = this.frames;
        if (!request || request.frames !== frames || request.generation !== frames.generation ||
            request.viewGeneration !== this._fftGeneration || request.width !== this._plotWidth() ||
            request.density !== this._traceDensity) return undefined;
        if (request.sourceFirstOrder === frames.orderAt(0)) return request;
        // Eviction can shift retained indices while a live snapshot is in flight.
        const start = frames.indexAtOrAfterOrder(request.firstOrder);
        if (frames.orderAt(start) === request.firstOrder)
            return { ...request, start, end: start + request.end - request.start, total: this._total() };
        return undefined;
    }

    _prepareLiveTimeFrame() {
        if (!this._canPrepareWaveform()) return undefined;
        const frames = this.frames;
        const ready = this._waveformReady;
        this._waveformReady = null;
        if (ready) return this._rebaseWaveformFrame(ready);
        const pending = this._waveformPending;
        if (pending) {
            if (pending.invalidated) return undefined;
            // Use this paint opportunity even if the Worker reply is still queued.
            pending.invalidated = true;
            return this._rebaseWaveformFrame(pending);
        }
        const { start, end } = this._timeViewportRange();
        const width = this._plotWidth(), density = this._traceDensity;
        const pixels = Math.max(1, Math.floor(width * density));
        const threshold = Math.max(minWorkerTracePoints, 2 * pixels);
        if (end - start < threshold) return undefined;
        const aligned = sampleTimeBounds(this, start, end);
        const series = this._collectWindowSeries(start, end, null, aligned);
        if (!series.some(item => item.rawValues.length >= threshold)) return undefined;
        const worker = waveformPointWorker(this.window);
        if (!worker) return undefined;
        const request = { frames, version: frames.version, generation: frames.generation, viewGeneration: this._fftGeneration,
            sourceFirstOrder: frames.orderAt(0), firstOrder: frames.orderAt(start),
            start, end, width, density, pixels, aligned, series, total: this._total() };
        this._waveformPending = request;
        const timeSpan = aligned && aligned.last - aligned.first;
        const operation = frames.rawTraceAt ? 'workspace-points' : 'source-points';
        worker.post(series, pixels, this._traceFirstIndex(start), timeSpan, operation, points => {
            if (this._waveformPending !== request) return;
            this._waveformPending = null;
            if (this._disposed || this.displayMode !== 'time' || request.invalidated) return;
            if (points) this._waveformReady = { ...request, points };
            this._dirty = true;
            this._scheduleRender();
        });
        return null;
    }

    /* ── 交互事件 ── */

    _viewportState() {
        return this.onViewportChange ? JSON.stringify([this.vp, this._boxZoomY, this._zoomBaseY, this._timeCenterOrder]) : null;
    }

    _notifyViewportChange(previous) {
        if (!this._disposed && this.onViewportChange && previous !== this._viewportState()) this.onViewportChange();
    }

    _animateViewport(start, count, aligned, y, commit) {
        const state = this._drawState;
        if (!state) { commit(); return; }
        const timed = aligned?.last > aligned?.first && state.aligned?.last > state.aligned?.first;
        const fromX = timed ? [state.aligned.first, state.aligned.last] : [state.xFirst, state.xLast];
        const toX = timed ? [aligned.first, aligned.last] : [start, start + count - 1];
        this.viewport.animateBounds([...fromX, state.min, state.max], [...toX, ...y],
            [state.xScale, state.xScale, state.yScale, state.yScale], () => {
                this._markViewDirty();
                if (this.isPaused) this.draw();
            }, commit, timed);
    }

    _restoreViewport() {
        const state = this._drawState;
        this._selection = null;
        if (!state) { this.followLatest(); return; }
        const time = this.displayMode === 'time';
        const total = time ? this.frames.length : this._scrollTotal();
        const minimum = this._minimumXIndex();
        const count = Math.min(total - minimum, time ? this.plotWindowPoints : this.frames.responseMode ? total : this.maxPoints);
        const start = time ? total - count : Math.max(minimum, Math.min(this._vp.scrollOffset, total - count));
        const aligned = time && (this.frames.liveTimeBounds ? this.frames.liveTimeBounds(count, this._workspaceTimeChannels())
            : sampleTimeBounds(this, start, total, false));
        const base = this._zoomBaseY[this.displayMode] ?? state;
        this._animateViewport(start, count, aligned, [base.min, base.max], () => this.followLatest());
    }

    _interactionAxis(axis) {
        if (axis === 'x') {
            if (this._scrollTotal() < 2 && !(this.displayMode === 'time' &&
                this.frames.hasPendingTrace && this.frames.latestTrace > this.frames.earliestTrace)) return null;
            return this.displayMode === 'time' ? this._timeWheelViewport()
                : this._xScrollViewport();
        }
        const state = this._drawState;
        if (!state) return null;
        const view = [state.min, state.max], base = this._zoomBaseY[this.displayMode];
        return { view, base: base ? [base.min, base.max] : view, scale: state.yScale };
    }

    _timeWheelViewport() {
        const { start, end } = this._timeViewportRange();
        const bounds = sampleTimeBounds(this, start, end);
        const extent = bounds && this._timeExtent();
        const timed = extent && bounds.last > bounds.first;
        const gridRate = this.frames.liveTimeBounds && this.frames.sampleRate;
        const count = gridRate && bounds ? Math.max(2, Math.round((bounds.last - bounds.first) * gridRate / 1000) + 1)
            : this.vp.time.followTime ? this.vp.time.displayCount : end - start;
        const total = gridRate && extent ? Math.round((extent.last - extent.first) * gridRate / 1000) + 1 : this._scrollTotal();
        const limit = this.frames.responseMode ? total : this.plotWindowPoints;
        const follows = this.vp.time.autoFollow && !this.timeFreezeXOnZoom;
        const head = this.frames.frameOrdinalAt?.(0), tail = this.frames.frameOrdinalAt?.(this.frames.length - 1);
        const snapToSamples = timed && !gridRate && (this.timeFreezeXOnZoom || !this.vp.time.followTime);
        return {
            view: timed ? [bounds.first, count, bounds.last] : [start, count],
            zoomTarget: ([first, points, last], ratio, delta) => {
                const next = Math.round(Math.max(2, Math.min(limit, total, points * (delta < 0 ? .8 : 1.25))));
                if (next === points) return null;
                if (!timed) return [first + ratio * (points - next), next];
                const span = last - first, anchor = first + ratio * span;
                if (snapToSamples && !follows) {
                    const offset = this._timeZoomStart(anchor, ratio, next);
                    const range = sampleTimeBounds(this, offset, offset + next, false);
                    if (range.last > range.first) return [range.first, next, range.last];
                }
                const width = Math.min(extent.last - extent.first, span * (next - 1) / (points - 1));
                const left = Math.max(extent.first, Math.min(extent.last - width, anchor - ratio * width));
                return [left, next, left + width];
            },
            applyZoom: ([first, points, last], animated) => {
                const next = Math.round(points);
                if (!timed) {
                    const evicted = this.frames.frameOrdinalAt?.(0) - head;
                    const appended = follows ? this.frames.frameOrdinalAt?.(this.frames.length - 1) - tail : 0;
                    const shift = Number.isFinite(evicted + appended) ? appended - evicted : 0;
                    this._setXZoom(Math.round(first + shift), next, null, animated);
                    return;
                }
                const latest = this._timeExtent()?.last;
                const shift = follows && Number.isFinite(latest) ? latest - extent.last : 0;
                const range = { first: first + shift, last: last + shift };
                this._setXZoom(this._timeBoundaryIndex(range.first, false), next, range, animated);
            }
        };
    }

    _applyXZoom(nextStart, nextCount, bounds, followed, reference) {
        const view = this._vp, time = this.displayMode === 'time' && !this.frames.responseMode;
        const liveZoom = time && (followed || view.followLag != null);
        if (this.displayMode === 'time') this._timeCenterOrder = null;
        view.scrollOffset = nextStart;
        view.displayCount = nextCount;
        view.autoFollow = false;
        this._clampScroll();
        if (time) {
            // Explicit history navigation stays pinned even when zooming at its right edge.
            view.autoFollow = liveZoom && !this.timeFreezeXOnZoom;
            if (liveZoom) {
                view.followLag = reference?.lag ?? Math.max(0, this.frames.length - view.scrollOffset - view.displayCount);
                if (view.autoFollow) view.scrollOffset = this._liveTimeStart();
            }
            if (bounds) this._setTimeZoomBounds(bounds, reference?.latest ?? this._timeExtent().last);
            else delete view.followTime;
            this._timeWindowStartOrder = this.frames.orderAt(Math.floor(view.scrollOffset));
        }
    }

    _setXZoom(nextStart, nextCount, bounds, animated = false) {
        const previousViewport = animated ? null : this._viewportState();
        this._applyXZoom(nextStart, nextCount, bounds, this._vp.autoFollow);
        this._markViewDirty();
        this._updateScrollbar();
        if (this.isPaused) this.draw();
        if (!animated) this._notifyViewportChange(previousViewport);
    }

    _timeZoomStart(anchor, ratio, count) {
        const timeAt = start => {
            const bounds = sampleTimeBounds(this, start, start + count, false);
            return bounds ? bounds.first + ratio * (bounds.last - bounds.first) : plotTimeAt(this, start);
        };
        let low = 0, high = this.frames.length - count;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (timeAt(mid) < anchor) low = mid + 1; else high = mid;
        }
        return low > 0 && Math.abs(timeAt(low - 1) - anchor) < Math.abs(timeAt(low) - anchor) ? low - 1 : low;
    }

    _setYZoom(bounds, full, animated = false) {
        const previousViewport = animated ? null : this._viewportState();
        const state = this._drawState;
        const mode = this.displayMode;
        if (full) this._clearYZoom(mode);
        else {
            this._zoomBaseY[mode] ??= { min: state.min, max: state.max, yScale: state.yScale };
            this._boxZoomY[mode] = { min: bounds[0], max: bounds[1] };
        }
        this._markViewDirty();
        this._updateYScrollbar();
        if (this.isPaused) this.draw();
        if (!animated) this._notifyViewportChange(previousViewport);
    }

    _onMouseLeave() {
        this._markViewDirty();
        this.mousePos = null;
        this._pointerClient = null;
        if (this.isPaused) this.draw();
    }

    _pointFromPointer(event) {
        const point = this.viewport.point(event);
        return { x: point?.rawX ?? -1, y: point?.rawY ?? -1 };
    }

    _onPointerDown(event, point) {
        if (!this._drawState) return false;
        this._selection = {
            pointerId: event.pointerId, mode: this.displayMode,
            autoFollow: this._vp.autoFollow,
            timeBounds: this._drawState.aligned,
            reference: { length: this.frames.length, latest: this._drawState.aligned && this._timeExtent()?.last,
                firstOrdinal: this.frames.frameOrdinalAt?.(0), xFirst: this._drawState.xFirst, xLast: this._drawState.xLast },
            x0: point.x, y0: point.y, x1: point.x, y1: point.y
        };
        this._vp.autoFollow = false;
        this.mousePos = null;
        this._pointerClient = null;
        this._markViewDirty();
        if (this.isPaused) this.draw();
    }

    _onPointerMove(event) {
        if (this._presentationDeferred) {
            this._pointerClient = { clientX: event.clientX, clientY: event.clientY };
            this.mousePos = this._pointFromPointer(event);
            return;
        }
        const point = this._pointFromPointer(event);
        if (this._selection) {
            if (event.pointerId !== this._selection.pointerId) return;
            const { plotW, plotH } = this._drawState;
            this._selection.x1 = Math.max(0, Math.min(plotW, point.x));
            this._selection.y1 = Math.max(0, Math.min(plotH, point.y));
            this.mousePos = null;
        } else {
            this.mousePos = point;
            this._pointerClient = { clientX: event.clientX, clientY: event.clientY };
        }
        this._markViewDirty();
        if (this.isPaused) this.draw();
    }

    _onPointerUp(event) {
        const previousViewport = this._viewportState();
        const selection = this._selection;
        if (!selection || event.pointerId !== selection.pointerId) return;
        // Layout may have changed before ResizeObserver gets its next delivery.
        if (this.plotHeader && this.plotHeader.offsetHeight !== this._layoutHeaderHeight) {
            this._syncCanvasSize();
            this.draw();
        }
        if (this._selection === selection) this._onPointerMove(event);
        const selectionValid = this._selection === selection;
        this._selection = null;
        if (!selectionValid) return;
        const state = this._drawState;
        const bounds = selection.timeBounds;
        const gridRate = bounds && this.frames.liveTimeBounds && this.frames.sampleRate;
        const gridCount = gridRate ? Math.round((bounds.last - bounds.first) * gridRate / 1000) + 1 : 0;
        const sampleBox = selection.mode === 'time' && !bounds;
        const xRange = gridRate ? { xFirst: 0, xLast: gridCount - 1 } : sampleBox ? selection.reference : state;
        const zoom = state && selection.mode === this.displayMode
            ? globalThis.SerialPlotter.zoomRectToBounds({
                ...selection, plotWidth: state.plotW, plotHeight: state.plotH,
                startIndex: xRange.xFirst, visibleCount: xRange.xLast - xRange.xFirst + 1,
                min: state.min, max: state.max,
                xScale: state.xScale, yScale: state.yScale,
                indexAtFraction: !gridRate && state.aligned?.last > state.aligned?.first ? (ratio, right) => {
                    const { first, last } = state.aligned;
                    return this._timeBoundaryIndex(first + ratio * (last - first), right) - Number(right);
                } : undefined
            }) : null;
        if (zoom) {
            this._vp.autoFollow = selection.autoFollow;
            let selectedTime;
            if (bounds && bounds.last > bounds.first) {
                const at = x => bounds.first + x / state.plotW * (bounds.last - bounds.first);
                selectedTime = { first: at(Math.min(selection.x0, selection.x1)), last: at(Math.max(selection.x0, selection.x1)) };
            }
            if (sampleBox) {
                selection.reference.lag = Math.max(0, selection.reference.length - zoom.scrollOffset - zoom.displayCount);
            }
            const start = () => {
                if (gridRate) return this._timeBoundaryIndex(selectedTime.first, false);
                const evicted = sampleBox ? this.frames.frameOrdinalAt?.(0) - selection.reference.firstOrdinal : 0;
                return zoom.scrollOffset - (Number.isFinite(evicted) ? evicted : 0);
            };
            this._animateViewport(start(), zoom.displayCount, selectedTime, [zoom.yMin, zoom.yMax], () => {
                this._applyXZoom(start(), zoom.displayCount, selectedTime, selection.autoFollow, selection.reference);
                if (this.displayMode !== 'time' || this.frames.responseMode) this._vp.autoFollow = false;
                this._zoomBaseY[this.displayMode] ??= { min: state.min, max: state.max, yScale: state.yScale };
                this._boxZoomY[this.displayMode] = { min: zoom.yMin, max: zoom.yMax };
                this._markViewDirty(); this.draw(); this._notifyViewportChange(previousViewport);
            });
            return;
        } else if (selection.mode === this.displayMode) {
            this._vp.autoFollow = selection.autoFollow;
            if (this.displayMode === 'time' && selection.autoFollow) this._vp.scrollOffset = this._liveTimeStart();
        }
        this._markViewDirty();
        this.draw();
    }

    _timeBoundaryIndex(time, inclusive) {
        if (this.frames.indexAtTimeBoundary) return this.frames.indexAtTimeBoundary(time, inclusive);
        let low = 0, high = this.frames.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2), stamp = plotTimeAt(this, mid);
            if (stamp < time || (inclusive && stamp === time)) low = mid + 1; else high = mid;
        }
        return low;
    }

    _onPointerCancel(event) {
        if (!this._selection || event.pointerId !== this._selection.pointerId) return;
        if (this._selection.mode === this.displayMode)
            this._vp.autoFollow = this._selection.autoFollow;
        this._selection = null;
        this._markViewDirty();
        if (this.isPaused) this.draw();
    }

    /* ── 滚动条 ── */

    /** 返回所有通道中的最大数据长度 */
    _total() {
        if (this.frames.rawMode) return 0;
        // Raw samples can be drawn before the first formula tick is finalized.
        return this.frames.length || (this.displayMode === 'time' && this.frames.hasPendingTrace ? 1 : 0);
    }

    /** 返回当前模式下可滚动的总范围（频域含 Nyquist，时域为数据长度） */
    _scrollTotal() {
        if (this.frames.rawMode) return 0;
        if (this.displayMode !== 'time' && this._cachedScrollTotal > 0) return this._cachedScrollTotal;
        return this._total();
    }

    _minimumXIndex() { return this.displayMode !== 'time' && this.freqXScale === 'log' ? 1 : 0; }

    /** 约束当前模式的 scrollOffset 在合法范围内，到达末尾时自动切换为跟随模式 */
    _clampScroll() {
        const minimum = this._minimumXIndex(), maximum = Math.max(minimum, this._scrollTotal() - this._vp.displayCount);
        this._vp.scrollOffset = Math.max(minimum, Math.min(this._vp.scrollOffset, maximum));
        if (this._vp.scrollOffset >= maximum && !(this.displayMode === 'time' &&
            (this._vp.followLag != null || this._vp.followTime)))
            this._vp.autoFollow = true;
    }

    _initPlotScrollbars() {
        const options = {
            document: this.document, listen: (...args) => this._listen(...args),
            displayScale: () => this._displayScale(), enabled: () => !this._presentationDeferred
        };
        this.xScrollBar = new WavePlotViewport.PlotScrollbar({ ...options,
            track: this.scrollbarWrap, thumb: this.scrollbarThumb,
            viewport: () => this._xScrollViewport(), onPan: (fraction, animate) => this._panXToFraction(fraction, animate) });
        this.yScrollBar = new WavePlotViewport.PlotScrollbar({ ...options, reverse: true,
            track: this.yScrollbarWrap, thumb: this.yScrollbarThumb,
            viewport: () => this._yScrollViewport(), onPan: (fraction, animate) => this._panYToFraction(fraction, animate) });
    }

    _xScrollViewport() {
        if (this.displayMode !== 'time') {
            const total = this._scrollTotal(), { first, last } = this._frequencyViewport(total);
            return { base: [this._minimumXIndex(), total - 1], view: [first, last], scale: this.freqXScale };
        }
        const extent = (this._vp.followTime || this.frames.sourceHistories?.size) && this._timeExtent();
        if (extent) {
            const { start, end } = this._timeViewportRange();
            const bounds = sampleTimeBounds(this, start, end);
            if (bounds) return { base: [extent.first, extent.last], view: [bounds.first, bounds.last] };
        }
        const { scrollOffset, displayCount } = this._vp;
        return { base: [this._minimumXIndex(), this._scrollTotal()], view: [scrollOffset, scrollOffset + displayCount], discrete: true };
    }

    _yScrollViewport() {
        const base = this._zoomBaseY[this.displayMode], view = this._boxZoomY[this.displayMode];
        const state = this._drawState;
        return { base: state && base && [base.min, base.max], view: view && [view.min, view.max], scale: base?.yScale ?? state?.yScale };
    }

    _panXToFraction(fraction, animate = false) {
        this.viewport.cancelWheelZoom();
        if (!Number.isFinite(fraction)) return;
        const previous = this._viewportState();
        const { base, view, scale } = this._xScrollViewport();
        const next = WavePlotViewport.panPlotAxis(base, view, fraction, scale);
        if (!next) return;
        const timed = this.displayMode === 'time' && (this._vp.followTime || this.frames.sourceHistories?.size) && this._timeExtent();
        const state = this._drawState;
        if (animate && state) {
            this._animateViewport(next[0], next[1] - next[0] + Number(this.displayMode !== 'time'),
                timed && { first: next[0], last: next[1] }, [state.min, state.max], () => this._panXToFraction(fraction));
            return;
        }
        if (this.displayMode === 'time') {
            this._timeCenterOrder = null;
            this._clearTimeZoomAnchor();
            if (timed) {
                this._vp.scrollOffset = this._timeBoundaryIndex(next[0], false);
                this._vp.autoFollow = fraction >= 1;
                if (this._vp.autoFollow) this._vp.followLag = 0;
                this._setTimeZoomBounds({ first: next[0], last: next[1] }, timed.last);
            } else {
                this._vp.scrollOffset = Math.round(next[0]);
                this._vp.autoFollow = false;
                this._clampScroll();
            }
            this._timeWindowStartOrder = this.frames.orderAt(Math.floor(this._vp.scrollOffset));
        } else {
            this._vp.displayCount = Math.max(2, next[1] - next[0] + 1);
            this._vp.scrollOffset = next[0];
            this._vp.autoFollow = false;
            this._clampScroll();
        }
        this._markViewDirty(); this._updateScrollbar();
        if (this.isPaused) this.draw();
        this._notifyViewportChange(previous);
    }

    _panYToFraction(fraction, animate = false) {
        this.viewport.cancelWheelZoom();
        const { base, view, scale } = this._yScrollViewport();
        const next = WavePlotViewport.panPlotAxis(base, view, fraction, scale, true);
        if (!next) return;
        const state = this._drawState;
        if (animate && state) {
            this._animateViewport(state.xFirst, state.xLast - state.xFirst + 1, state.aligned, next,
                () => this._panYToFraction(fraction));
            return;
        }
        const previous = this._viewportState();
        this._boxZoomY[this.displayMode] = { min: next[0], max: next[1] };
        this._markViewDirty(); this._updateYScrollbar();
        if (this.isPaused) this.draw();
        this._notifyViewportChange(previous);
    }

    _updateScrollbar() {
        if (!this._presentationDeferred && this.scrollbarWrap)
            this.xScrollBar.update({ width: this._scrollbarWidth });
    }

    _updateYScrollbar() {
        if (!this.yScrollbarWrap) return;
        const mode = this.displayMode;
        if (!this._drawState || !this._zoomBaseY[mode] || !this._boxZoomY[mode]) {
            this.yScrollBar.update();
            return;
        }
        this._yTrackLayout ??= this.viewport.verticalTrack(this._displayScale());
        this.yScrollBar.update(this._yTrackLayout);
    }

    /* ── 渲染 ── */

    /** Workspace subscribers may cap drawing independently from receive throughput. */
    renderLoop() {
        if (this._disposed || !this.isVisible || !this._inViewport) return;
        const now = performance.now();
        if (this._scrollbarDirty) {
            this._updateScrollbar();
            this._scrollbarDirty = false;
        }
        const frequency = this.displayMode !== 'time';
        const spectrumDue = frequency && !this._fftPending && !this._isFftCurrent(this._fftWindow());
        if (frequency && !this._viewDirty && !this._fftPending && !spectrumDue) this._dirty = false;
        if ((!this.isPaused || this._viewDirty) && this._dirty &&
            (!this.maxDrawFps || now - this._lastDraw >= 1000 / this.maxDrawFps) &&
            (!frequency || this._viewDirty || spectrumDue)) {
            // A data-only update can start the next transform without painting the
            // previous spectrum again. Interaction and the first paint still draw immediately.
            if (!this.viewport.wheelZoom && this.displayMode !== 'time' && !this._viewDirty && this._fftCache.size &&
                this.fftWorkerPool && !this.frames.responseMode && this.frames.length) {
                this._computeFftForVisibleChannels();
                if (this._fftPending) return; // Completion or failure invalidates the view.
            }
            const prepared = !frequency && !this._viewDirty ? this._prepareLiveTimeFrame() : undefined;
            if (prepared === null) {
                this._scheduleRender();
                return;
            }
            this.draw(prepared);
        }
        this._scheduleRender();
    }

    /** Count only completed Canvas redraws, including explicit redraws while paused. */
    draw(prepared) {
        if (this._disposed || this._presentationDeferred || !this.isVisible || !this._inViewport) return;
        if (!prepared) {
            this._waveformReady = null;
            if (this._waveformPending) this._waveformPending.invalidated = true;
        }
        this._renderFrame(false, prepared);
        if (this._drawState?.traces.length) {
            if (this.displayMode === 'time') this.latencyTimePaint = this._drawState.latencyTails;
            else if (this._fftInput && this._fftCache.size) {
                this.latencyFrequencyPaint = this._fftInput.last - 1;
                this.latencyFrequencyTime = this.frames.timestampAt?.(this._fftInputRange?.end - 1);
            }
        }
        this._updateYScrollbar();
        this.completedDraws++;
        if (this.displayMode !== 'time' && this._fftCache.size > 0 &&
            this._fftRevision !== this._lastPresentedFftRevision) {
            this.completedSpectrumDraws++;
            this._lastPresentedFftRevision = this._fftRevision;
        }
        this._lastDraw = performance.now();
        this._sourceFirstOrder = this.frames.orderAt(0);
        this._timeWindowStartOrder = this.frames.orderAt(Math.floor(this.vp.time.scrollOffset));
        this._dirty = prepared ? this.frames.version !== prepared.version :
            this.displayMode !== 'time' && this.frames.length > 0 &&
            !this.frames.rawMode && !this._isFftCurrent(this._fftWindow());
        this._viewDirty = false;
        if (this._dirty) {
            this._scheduleWaveformPrepare();
            this._scheduleRender();
        }
        else this._cancelRender();
    }

    _plotWidth() {
        const W = this.width;
        const { mode, decimalPlaces, significantDigits } = this.axisNumberFormats.y;
        const digits = mode === 'decimal' ? decimalPlaces : significantDigits;
        const axisMargin = Math.max(90, (digits + 8) * 6 + 8);
        this.pX = Math.min(axisMargin, Math.max(90, W * .4));
        return Math.max(1, W - this.pX);
    }

    _startCanvasFrame(stats) {
        if (stats !== undefined) this._emitStats(stats);
        // Statistics can invalidate DOM layout. ResizeObserver supplies new dimensions
        // without synchronously flushing layout on every data frame.
        if (!this.resizeObserver && this.plotHeader && this.plotHeader.offsetHeight !== this._layoutHeaderHeight)
            this._syncCanvasSize();
        const W = this.width, H = this.height;
        this.ctx.setTransform(this.canvas.width / W, 0, 0, this.canvas.height / H, 0, 0);
        const plotW = this._plotWidth(), plotH = Math.max(1, H - this.pY);

        // —— 背景与网格 ——
        const gpuAvailable = this.gpuRenderer?.available;
        if (gpuAvailable) this.ctx.clearRect(0, 0, W, H);
        else {
            this.ctx.fillStyle = '#131b24'; this.ctx.fillRect(0, 0, W, H);
            this._drawGrid2D(plotW, plotH);
        }
        return { W, H, plotW, plotH, gpuAvailable };
    }

    exportSvg(title, { displayedOnly = false } = {}) {
        if (!this._drawState || this._viewDirty) this.draw();
        let state = this._drawState;
        if ((!state || this._viewDirty) && !this._disposed && (!displayedOnly || this.displayMode === 'time'))
            state = this._prepareExportFrame();
        if (!state) throw new Error('当前视图没有可导出的波形。');
        return globalThis.SerialPlotter.renderWaveSvg(state, { title,
            fontFamily: this.fontFamily, lineWidth: Math.max(1.2, 1 / this._traceDensity), markerSize: plotSampleMarkerSize,
            recoveredMarker: recoveredMarkerGeometry(this._traceDensity) });
    }

    /** Offscreen views release their render state. Prepare one snapshot without waking them or queuing a worker. */
    _prepareExportFrame() {
        const canvas = this.document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const snapshot = Object.assign(Object.create(this), {
            canvas, ctx: canvas.getContext('2d'), gpuRenderer: null, fftWorkerPool: null,
            _fftPending: null, _fftCache: new Map(this._fftCache), _spectrumDisplayCache: new WeakMap(),
            _timeSeriesCache: null, scrollbarWrap: null, yScrollbarWrap: null, plotHeader: null, _layoutHeaderHeight: 0,
            onStatsUpdate: null, onStatusUpdate: null
        });
        snapshot._renderFrame(true);
        return snapshot._drawState;
    }

    _drawAxisText(text, x, y, vertical = false, tickX = null) {
        this.ctx.fillText(text, x, y);
        this._drawState?.labels?.push({ text, x, y, vertical, tickX });
    }

    /** Prepare statistics and layout before drawing background, axes, traces and hover. */
    _renderFrame(exportOnly = false, prepared) {
        const transition = !exportOnly && this.viewport.boundsPreview;
        if (transition) prepared = undefined;
        if (this.onStatusUpdate) this.onStatusUpdate(this.frames.responseMode && this.displayMode !== 'time' ? this.channels
            .flatMap((channel, index) => {
                const error = channel.visible ? this.frames.frequencyForChannel(index).error : '';
                return error ? [`${globalThis.SerialPlotter.formatChannelId(index)}: ${error}`] : [];
            }).join('；') : '');
        this._drawState = null;
        this._updateScrollbar();

        const total = prepared?.total ?? this._total();
        if (total < 1) {
            const { W, H, plotW, plotH, gpuAvailable } = this._startCanvasFrame(null);
            if (gpuAvailable && !this.gpuRenderer.render([], W, H, plotW, plotH))
                this._drawGrid2D(plotW, plotH);
            return;
        }

        // 频域模式：预先计算全量 FFT，包含 Nyquist 频点
        const preview = !exportOnly && Boolean(this.viewport.wheelZoom);
        let fftResults = null;
        let scrollTotal = total;
        if (this.displayMode !== 'time') {
            fftResults = preview ? this._fftCache : this._computeFftForVisibleChannels();
            const maxFftBins = Array.from(fftResults.values())
                .reduce((m, r) => Math.max(m, r.mags.length), 0);
            if (maxFftBins > 1) scrollTotal = maxFftBins;
            this._cachedScrollTotal = scrollTotal;
            this._updateScrollbar();
        }

        const time = this.displayMode === 'time';
        const [first, last, low, high] = transition?.current ?? [];
        const frequency = time ? null : this._frequencyViewport(scrollTotal, transition?.current);
        const animatedTime = time && transition?.timed ? { first, last } : null;
        // Read the bins just outside a fractional viewport for interpolation, then clip drawing.
        const { start: startIdx, end: actualEnd } = time ? prepared ?? (transition ? {
            start: animatedTime ? this._timeBoundaryIndex(first, false) : Math.max(0, Math.min(total - 1, Math.round(first))),
            end: animatedTime ? this._timeBoundaryIndex(last, true) : Math.max(1, Math.min(total, Math.round(last) + 1))
        } : this._timeViewportRange())
            : { start: Math.floor(frequency.first), end: Math.ceil(frequency.last) + 1 };
        const visibleCnt = actualEnd - startIdx;
        const aligned = prepared ? prepared.aligned : time ? animatedTime ??
            sampleTimeBounds(this, startIdx, actualEnd, transition ? false : undefined) : null;
        const series = prepared?.series ?? this._collectWindowSeries(startIdx, actualEnd, fftResults, aligned);
        if (series.length === 0) {
            const { W, H, plotW, plotH, gpuAvailable } = this._startCanvasFrame(null);
            if (gpuAvailable && !this.gpuRenderer.render([], W, H, plotW, plotH))
                this._drawGrid2D(plotW, plotH);
            this._drawNavigationMarkers(plotW, plotH, startIdx, visibleCnt);
            return;
        }

        const summaryText = preview ? undefined : exportOnly ? null
            : this._buildSummary(series, this.displayMode, { start: startIdx, end: actualEnd });
        const { W, H, plotW, plotH, gpuAvailable } = this._startCanvasFrame(summaryText);
        const xScale = this.displayMode !== 'time' ? this.freqXScale : 'linear';
        const tracePixels = Math.max(1, Math.floor(plotW * this._traceDensity));
        if (prepared?.points && prepared.pixels === tracePixels) {
            this.waveformWorkerPaints++;
            for (let i = 0; i < series.length; i++) {
                const packed = prepared.points[i], points = new Array(packed.length / 3);
                for (let j = 0; j < packed.length; j += 3) {
                    const point = { index: packed[j], value: packed[j + 1] };
                    if (packed[j + 2]) point.break = true;
                    points[j / 3] = point;
                }
                this._setTimeTracePoints(series[i], points, visibleCnt, plotW, tracePixels, aligned);
            }
        } else if (prepared) this.waveformWorkerFallbacks++;
        this._prepareTracePoints(series, startIdx, actualEnd, plotW, xScale, tracePixels, aligned, frequency);

        let min, max;
        const logY = this._logY;
        const zoomY = transition ? { min: low, max: high } : this._boxZoomY[this.displayMode];
        if (zoomY) {
            min = zoomY.min;
            max = zoomY.max;
        } else if (this.yScaleMode === 'manual' && Number.isFinite(this._yBounds.min) &&
            Number.isFinite(this._yBounds.max) && this._yBounds.max !== this._yBounds.min &&
            (!logY || (this._yBounds.min >= 0 && this._yBounds.max > this._yBounds.min))) {
            min = Math.min(this._yBounds.min, this._yBounds.max);
            max = Math.max(this._yBounds.min, this._yBounds.max);
        } else if (logY) {
            let minPositive = Infinity, maxPositive = 0;
            for (const item of series) for (const value of item.mags) {
                if (value > 0 && Number.isFinite(value)) {
                    minPositive = Math.min(minPositive, value);
                    maxPositive = Math.max(maxPositive, value);
                }
            }
            [min, max] = globalThis.SerialPlotter.positiveLogBounds(minPositive, maxPositive, this.frames.responseMode ? Infinity : 1e6);
        } else {
            min = Infinity;
            max = -Infinity;
            for (const item of series) for (const { value } of item.points) {
                if (Number.isFinite(value)) { min = Math.min(min, value); max = Math.max(max, value); }
            }
            if (this.displayMode === 'phase' && !this.phaseUnwrap) {
                max = this.phaseUnit === 'radians' ? Math.PI : 180;
                min = -max;
            } else if (this.displayMode === 'frequency' && this.magnitudeUnit !== 'db') {
                if (Number.isFinite(min) && Number.isFinite(max) && max > 0) {
                    const pad = (max > min ? max - min : max) * 0.08;
                    min = Math.max(0, min - pad);
                    max = Math.min(Number.MAX_VALUE, max + pad);
                    if (!(max > min)) { min = 0; max = 1; }
                } else { min = 0; max = 1; }
            } else {
                if (!Number.isFinite(min) || !Number.isFinite(max)) { min = -1; max = 1; }
                if (max === min) { max += 1; min -= 1; }
                const pad = (max - min) * 0.08;
                min -= pad; max += pad;
            }
        }
        let yScale = logY ? 'log' : 'linear';
        if (transition) yScale = transition.scales[2];
        else if (zoomY && this._zoomBaseY[this.displayMode]?.yScale) {
            yScale = this._zoomBaseY[this.displayMode].yScale;
        } else if (logY && min === 0) {
            let peak = 0;
            for (const item of series) for (const { value } of item.points)
                if (Number.isFinite(value) && value > peak) peak = value;
            yScale = globalThis.SerialPlotter.adaptiveLogScale(peak, max);
        }
        this._drawState = { width: W, height: H, plotW, plotH, startIdx, visibleCnt, min, max, xScale, yScale, aligned,
            labels: [], navigation: [], traces: [], latencyTails: [],
            xFirst: frequency?.first ?? startIdx, xLast: frequency?.last ?? actualEnd - 1 };

        // —— Y 轴标签（刻度线向绘图区内绘制，避免与负号混淆）——
        this.ctx.fillStyle = '#aaaaaa'; this.ctx.font = `10px ${this.fontFamily}`;
        this.ctx.textAlign = 'left'; this.ctx.textBaseline = 'middle';
        const yTicks = Array.from({ length: 9 }, (_, i) =>
            globalThis.SerialPlotter.axisValueAtFraction(i / 8, min, max, yScale));
        const { customAxisNumberFormat, formatAxisValue } = globalThis.SerialPlotter;
        const yFormat = this.axisNumberFormats.y;
        const customY = customAxisNumberFormat(yFormat);
        let tickPrecision = yFormat.significantDigits;
        if (!tickPrecision && logY) tickPrecision = 3;
        else if (!tickPrecision && new Set(yTicks.map(value => value.toFixed(6))).size < yTicks.length) tickPrecision = 7;
        if (tickPrecision && !yFormat.significantDigits && yFormat.mode === 'significant') {
            while (tickPrecision < 15 && new Set(yTicks.map(value =>
                Number(value.toPrecision(tickPrecision)).toString())).size < yTicks.length) tickPrecision++;
        }
        let previousYLabel;
        for (let i = 0; i <= 8; i++) {
            const py = plotH - (i/8) * plotH;
            const v = yTicks[i];
            const label = customY ? formatAxisValue(v, yFormat, tickPrecision || 6)
                : tickPrecision ? Number(v.toPrecision(tickPrecision)).toString() : v.toFixed(6);
            if (label !== previousYLabel) this._drawAxisText(label + this._phaseSuffix(), plotW + 6, py, true);
            previousYLabel = label;
            // Tick: draw leftward into the plot area, not rightward into the label area
            this.ctx.beginPath(); this.ctx.moveTo(plotW, py); this.ctx.lineTo(plotW - 4, py);
            this.ctx.strokeStyle = '#888'; this.ctx.lineWidth = 1; this.ctx.stroke();
        }

        this._drawXAxisLabels(plotW, plotH, startIdx, visibleCnt, total, xScale, series[0], aligned);

        // 连线和标记使用同一组可见采样点，密集窗口保留像素极值。
        const traces = this._drawState.traces, recoveredTraces = [], peaks = [];
        const { axisFraction } = globalThis.SerialPlotter;
        for (const item of series) {
            if (time && !exportOnly) {
                const point = item.points.findLast(point => !point.synthetic && Number.isFinite(point.value) &&
                    point.x >= 0 && point.x <= plotW);
                if (point) {
                    const index = item.sampleStart + point.index;
                    const wall = item.direct ? item.times[point.index] : this.frames.timestampAt?.(index);
                    const position = item.direct ? wall : this.frames.orderAt?.(index);
                    this._drawState.latencyTails.push({ id: item.channelIndex, position, wall });
                }
            }
            for (const point of item.points) {
                const yRatio = axisFraction(
                    logY ? Math.max(point.value, min) : point.value, min, max, yScale);
                point.y = plotH - yRatio * plotH;
            }
            const trace = { points: item.points, color: item.ch.color, name: item.ch.name,
                lines: this.traceMode !== 'points', dots: this.traceMode !== 'line' };
            if (Number.isFinite(item.peakX) && item.peakX >= 0 && item.peakX <= plotW) {
                const value = item.mags[item.dominantBin - startIdx];
                const y = plotH - axisFraction(logY ? Math.max(value, min) : value, min, max, yScale) * plotH;
                if (Number.isFinite(value) && y >= 0 && y <= plotH) {
                    trace.peak = { x: item.peakX, y, radius: 4 };
                    peaks.push(trace);
                }
            }
            traces.push(trace);
            if (trace.dots && item.recoveredIndices?.size) recoveredTraces.push(trace);
        }
        if (exportOnly) {
            this._drawNavigationMarkers(plotW, plotH, startIdx, visibleCnt);
            return;
        }
        if (!gpuAvailable || !this.gpuRenderer.render(traces, W, H, plotW, plotH)) {
            if (gpuAvailable) this._drawGrid2D(plotW, plotH);
            this.ctx.save();
            this.ctx.beginPath();
            this.ctx.rect(0, 0, plotW, plotH);
            this.ctx.clip();
            for (const trace of traces) this._drawTrace2D(trace);
            this.ctx.restore();
        }
        if (recoveredTraces.length) this._drawRecoveredMarkers(recoveredTraces, plotW, plotH);
        if (peaks.length) this._drawSpectrumPeaks(peaks, plotW, plotH);

        // —— 十字光标 ——
        this._drawNavigationMarkers(plotW, plotH, startIdx, visibleCnt, prepared?.aligned);
        if (this._selection) {
            this._drawSelection(plotW, plotH);
        } else if (this.mousePos) {
            this._drawCrosshair(plotW, plotH, min, max, startIdx, total, series);
        }
    }

    latencyProgress() {
        const frames = this.frames;
        const live = this.isVisible && this._inViewport && !this.isPaused && !this._presentationDeferred &&
            !this._selection && !this.viewport.wheelZoom && !frames.responseMode && this.vp.time.autoFollow;
        const mode = this.displayMode;
        const last = frames.length - 1;
        if (!live) return { mode, live, tracks: [] };
        if (mode !== 'time') {
            const ready = this._fftCache.size && this._fftInput ? this._fftInput.last - 1 : undefined;
            return { mode, live, status: this._fftPending ? 'analysis' : last < 0 ? 'no-input' : 'current',
                tracks: [{ id: 'fft', ready, readyAt: this._fftAt, painted: this.latencyFrequencyPaint,
                    paintedAt: this.latencyFrequencyTime }] };
        }
        const painted = new Map((this.latencyTimePaint ?? []).map(point => [point.id, point]));
        const tracks = [];
        for (let channel = 0; channel < this.channels.length; channel++) {
            if (!this.channels[channel].visible) continue;
            const point = painted.get(channel);
            const isRawTrack = frames.rawChannelCount != null && channel < frames.rawChannelCount;
            let ready = isRawTrack ? frames.latestRawTraceTime?.(channel) : undefined;
            if (!isRawTrack) for (let index = last; index > Math.max(-1, last - 4); index--) {
                if (!Number.isFinite(frames.getValue(channel, index))) continue;
                ready = frames.orderAt(index);
                break;
            }
            tracks.push({ id: channel, eligible: ready, ready: this._waveformPending && !this._waveformReady
                ? undefined : ready, painted: point?.position, paintedAt: point?.wall });
        }
        return { mode, live, status: this._waveformPending ? 'analysis' :
            !frames.length && !tracks.some(track => Number.isFinite(track.ready)) ? 'no-input' :
                tracks.some(track => Number.isFinite(track.ready)) ? 'current' : 'no-result', tracks };
    }

    _drawGrid2D(plotW, plotH) {
        this.ctx.lineWidth = 1;
        for (const [step, color] of [[20, '#1e1e1e'], [100, '#2e2e2e']]) {
            this.ctx.strokeStyle = color;
            this.ctx.beginPath();
            for (let x = 0; x <= plotW; x += step) { this.ctx.moveTo(x, 0); this.ctx.lineTo(x, plotH); }
            for (let y = 0; y <= plotH; y += step) { this.ctx.moveTo(0, y); this.ctx.lineTo(plotW, y); }
            this.ctx.stroke();
        }
    }

    _drawTrace2D({ points, color, lines = true, dots }) {
        if (!points.length) return;
        if (lines) {
            this.ctx.strokeStyle = color;
            this.ctx.lineWidth = Math.max(1.2, 1 / this._traceDensity);
            this.ctx.beginPath();
            for (let i = 0; i < points.length; i++) {
                const { x, y } = points[i];
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                if (i === 0 || points[i].break) this.ctx.moveTo(x, y);
                else this.ctx.lineTo(x, y);
            }
            this.ctx.stroke();
        }
        if (dots) {
            this.ctx.fillStyle = color;
            const halfSize = plotSampleMarkerSize / 2;
            for (const { x, y, synthetic, recovered } of points) {
                if (!synthetic && !recovered && Number.isFinite(x) && Number.isFinite(y))
                    this.ctx.fillRect(x - halfSize, y - halfSize, plotSampleMarkerSize, plotSampleMarkerSize);
            }
        }
    }

    _drawSpectrumPeaks(traces, plotW, plotH) {
        const ctx = this.ctx;
        ctx.save();
        ctx.beginPath(); ctx.rect(0, 0, plotW, plotH); ctx.clip();
        ctx.lineWidth = 1.7;
        for (const { color, peak: { x, y, radius } } of traces) {
            ctx.strokeStyle = color;
            ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.restore();
    }

    _drawRecoveredMarkers(traces, plotW, plotH) {
        const ctx = this.ctx, { radius, strokeWidth } = recoveredMarkerGeometry(this._traceDensity);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, plotW, plotH);
        ctx.clip();
        ctx.lineWidth = strokeWidth;
        for (const { points, color } of traces) {
            ctx.beginPath();
            ctx.strokeStyle = color;
            for (const { x, y, recovered } of points) {
                if (!recovered || !Number.isFinite(x) || !Number.isFinite(y)) continue;
                ctx.moveTo(x + radius, y);
                ctx.arc(x, y, radius, 0, Math.PI * 2);
            }
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawTimeTicks(width, height, start, end, aligned) {
        const seconds = !!aligned || this.timeXUnit === 's';
        const ordinal = this.fixedTimeRate ? this.frames.frameOrdinalAt?.(0) : 0;
        const offset = Number.isFinite(ordinal) ? ordinal : 0;
        const first = aligned ? (aligned.first - plotTimeOrigin(this)) / 1000
            : seconds ? (start + offset) / this.sampleRateHz : start;
        const last = aligned ? (aligned.last - plotTimeOrigin(this)) / 1000
            : seconds ? (end - 1 + offset) / this.sampleRateHz : end - 1;
        const ctx = this.ctx;
        const unit = aligned ? 'timestamp' : seconds ? 'seconds' : 'samples';
        const layout = globalThis.SerialPlotter.layoutTimeAxisTicks(first, last, width, text => ctx.measureText(text).width,
            { unit, numberFormat: this.axisNumberFormats.x, previous: this._timeTickScale });
        if (!layout) return false;
        this._timeTickScale = layout.scale;

        ctx.textAlign = 'left';
        ctx.beginPath();
        for (const { text, left, x } of layout.ticks) {
            this._drawAxisText(text, left, height + 3, false, x);
            if (x != null) { ctx.moveTo(x, height); ctx.lineTo(x, height + 3); }
        }
        if (layout.ticks[0]?.x != null) {
            ctx.strokeStyle = '#888'; ctx.lineWidth = 1; ctx.stroke();
        }
        return true;
    }

    _drawXAxisLabels(width, height, start, count, total, scale, series, aligned) {
        const ctx = this.ctx;
        ctx.textBaseline = 'top';
        ctx.fillStyle = '#aaaaaa';
        const frequency = this.displayMode !== 'time';
        if (!frequency && !this.frames.responseMode && this._drawTimeTicks(width, height, start, start + count, aligned)) return;
        const divisions = frequency ? 5 : Math.min(10, Math.max(1, count - 1));
        const labels = [];
        for (let i = 0; i <= divisions; i++) {
            let fraction = i / divisions;
            let index = start + Math.round(fraction * Math.max(0, count - 1));
            if (frequency) {
                const { xFirst, xLast } = this._drawState;
                const { axisFraction, axisValueAtFraction } = globalThis.SerialPlotter;
                index = xLast > xFirst ? Math.round(axisValueAtFraction(fraction, xFirst, xLast, scale)) : xFirst;
                if (index < xFirst || index > xLast) continue;
                fraction = xLast > xFirst ? axisFraction(index, xFirst, xLast, scale) : 0;
            }
            const text = frequency ? this._formatFrequencyBin(index, series.fftSize)
                : this.frames.responseMode ? `[${Math.max(0, index - start)}]`
                    : aligned ? `${this._formatAxisNumber((aligned.first - plotTimeOrigin(this) + (aligned.last - aligned.first) * fraction) / 1000)} s`
                        : index >= 0 && index < total ? this._formatTimeIndex(index) : '';
            if (text) labels.push({ text, x: fraction * width, pixels: ctx.measureText(text).width });
        }
        ctx.textAlign = 'left';
        for (const label of globalThis.SerialPlotter.layoutAxisTickLabels(labels, width)) {
            this._drawAxisText(label.text, label.left, height + 3);
        }
    }

    _drawNavigationMarkers(plotW, plotH, startIdx, visibleCnt, viewport) {
        if (this.frames.responseMode) return;
        if (this.displayMode !== 'time' || visibleCnt < 2 || !this.frames.length) return;
        const first = Math.max(0, Math.ceil(startIdx));
        const last = Math.min(this.frames.length - 1, Math.floor(startIdx + visibleCnt - 1));
        if (first > last) return;
        const { timeOrder, matches, currentMatch } = this.navigationMarkers;
        const firstOrder = this.frames.orderAt(first);
        const lastOrder = this.frames.orderAt(last);
        const aligned = viewport === undefined ? sampleTimeBounds(this, first, last + 1) : viewport;
        const pixelAtOrder = order => {
            if (order == null || order < firstOrder || order > lastOrder) return null;
            const index = this.frames.indexAtOrAfterOrder(order);
            if (this.frames.orderAt(index) !== order) return null;
            const fraction = aligned ? (plotTimeAt(this, index) - aligned.first) / Math.max(Number.EPSILON, aligned.last - aligned.first)
                : (index - startIdx) / (visibleCnt - 1);
            if (fraction < 0 || fraction > 1) return null;
            return Math.max(0.5, Math.min(plotW - 0.5, Math.round(fraction * plotW) + 0.5));
        };
        const ctx = this.ctx;
        ctx.save();
        ctx.lineWidth = 1;
        ctx.strokeStyle = this.navigationColors?.match ?? '#745a00';
        ctx.beginPath();
        let low = 0, high = matches.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (matches[mid].startOrder < firstOrder) low = mid + 1;
            else high = mid;
        }
        let painted = 0;
        for (let i = low; i < matches.length && matches[i].startOrder <= lastOrder;) {
            const x = pixelAtOrder(matches[i].startOrder);
            if (x === null) { i++; continue; }
            if (i !== currentMatch) {
                ctx.moveTo(x, 0);
                ctx.lineTo(x, plotH);
                this._drawState?.navigation?.push({ x, color: this.navigationColors?.match ?? '#745a00', width: 1 });
                painted++;
            }
            // Search results can be much denser than pixels; skip the whole pixel bucket.
            let next = i + 1, end = matches.length;
            while (next < end) {
                const mid = Math.floor((next + end) / 2);
                const order = matches[mid].startOrder;
                if (order <= lastOrder && (pixelAtOrder(order) ?? Infinity) <= x) next = mid + 1;
                else end = mid;
            }
            i = next;
        }
        if (painted) ctx.stroke();
        const drawSingle = (order, color) => {
            const x = pixelAtOrder(order);
            if (x === null) return;
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            this._drawState?.navigation?.push({ x, color, width: 2 });
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, plotH);
            ctx.stroke();
        };
        drawSingle(timeOrder, '#5c90be');
        if (currentMatch >= 0 && currentMatch < matches.length)
            drawSingle(matches[currentMatch].startOrder, this.navigationColors?.current ?? '#ff8c00');
        ctx.restore();
    }

    _drawSelection(plotW, plotH) {
        const { x0, y0, x1, y1 } = this._selection;
        const left = Math.max(0, Math.min(plotW, Math.min(x0, x1)));
        const top = Math.max(0, Math.min(plotH, Math.min(y0, y1)));
        const width = Math.max(0, Math.min(plotW, Math.max(x0, x1)) - left);
        const height = Math.max(0, Math.min(plotH, Math.max(y0, y1)) - top);
        this.ctx.save();
        this.ctx.fillStyle = 'rgba(77, 163, 255, 0.18)';
        this.ctx.strokeStyle = '#8ac4ff';
        this.ctx.lineWidth = 1;
        this.ctx.setLineDash([5, 3]);
        this.ctx.fillRect(left, top, width, height);
        this.ctx.strokeRect(left, top, width, height);
        this.ctx.restore();
    }

    _phaseSuffix() {
        return this.displayMode === 'phase' ? (this.phaseUnit === 'radians' ? ' rad' : '°') : '';
    }

    _drawCrosshair(plotW, plotH, min, max, startIdx, total, series) {
        const mx = this.mousePos.x, my = this.mousePos.y;
        if (mx < 0 || mx > plotW || my < 0 || my > plotH) return;
        const ctx = this.ctx;

        // Crosshair lines
        ctx.save();
        ctx.setLineDash([4,4]);
        ctx.strokeStyle = 'rgba(255,255,255,0.45)';
        ctx.lineWidth   = 1;
        ctx.beginPath(); ctx.moveTo(mx, 0);     ctx.lineTo(mx, plotH); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0,  my);    ctx.lineTo(plotW, my); ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();

        // Data coordinates
        const xScale = this.displayMode !== 'time' ? this.freqXScale : 'linear';
        const yScale = this._drawState.yScale;
        const logY = this._logY;
        const { axisValueAtFraction, axisFraction } = globalThis.SerialPlotter;
        const { xFirst, xLast, aligned } = this._drawState;
        let cursorIndex = xLast > xFirst ? axisValueAtFraction(mx / Math.max(1, plotW), xFirst, xLast, xScale) : xFirst;
        const nearestIndex = Math.round(cursorIndex);
        // Undo floating-point drift at exact data points, including points next to gaps.
        if (Math.abs(cursorIndex - nearestIndex) <= 8 * Number.EPSILON * Math.max(1, cursorIndex))
            cursorIndex = nearestIndex;
        const yVal = axisValueAtFraction(1 - my / plotH, min, max, yScale);
        const unit = this._phaseSuffix() || (this.displayMode === 'frequency' && this.magnitudeUnit === 'db' ? ' dB' : '');

        const validSample = cursorIndex >= 0 && cursorIndex < total;
        const cursorTime = aligned ? aligned.first + (aligned.last - aligned.first) * mx / Math.max(1, plotW) : NaN;
        const formatIndex = index => Number.isInteger(index) ? String(index) : this._formatAxisNumber(index);
        const tipLines = this.displayMode !== 'time'
            ? [`Freq: ${this._formatFrequencyBin(cursorIndex, series[0].fftSize, 'hz')} (Bin ${formatIndex(cursorIndex)})`,
                `${this.displayMode === 'phase' ? 'Phase' : 'Mag'}: ${this._formatYValue(yVal, logY)}${unit}`]
            : [this.frames.responseMode ? `Sample: [${formatIndex(cursorIndex - startIdx)}]`
                : aligned ? `Time: ${this._formatAxisNumber((cursorTime - plotTimeOrigin(this)) / 1000)} s`
                    : `Time: ${validSample ? this._formatTimeIndex(cursorIndex, 's', 3) : '-- s'} (Sample ${validSample ? formatIndex(cursorIndex) : '--'})`,
                `Value: ${this._formatYValue(yVal, false)}`];
        ctx.font = `12px ${this.fontFamily}`;
        const lineH = 16, tipPad = 6;
        const tw = Math.max(120, ...tipLines.map(l => ctx.measureText(l).width + tipPad*2));
        const th = tipLines.length * lineH + tipPad;
        let tx = mx + 16, ty = my - th - 10;
        if (tx + tw > plotW) tx = mx - tw - 10;
        if (ty < 2)          ty = my + 10;
        if (ty + th > plotH) ty = plotH - th - 2;
        ctx.fillStyle = 'rgba(20,20,20,0.88)';
        ctx.fillRect(tx, ty, tw, th);
        ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 0.8;
        ctx.strokeRect(tx, ty, tw, th);
        ctx.fillStyle = '#e0e0e0'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        tipLines.forEach((line, i) => ctx.fillText(line, tx + tipPad, ty + tipPad/2 + i * lineH));

        // Interpolate along the visible segment in axis coordinates.
        const labels = [];
        const leftIndex = Math.floor(cursorIndex), rightIndex = Math.ceil(cursorIndex);
        const exact = leftIndex === rightIndex;
        const weight = exact ? 0 : axisFraction(cursorIndex, leftIndex, rightIndex, xScale);
        const maxStep = this._maxPhaseStep;
        const yRatioFor = value => axisFraction(logY ? Math.max(value, min) : value, min, max, yScale);
        for (const { ch, mags, times } of series) {
            let leftAt = leftIndex - startIdx, rightAt = rightIndex - startIdx, fraction = weight;
            if (times) {
                let lo = 0, hi = times.length;
                while (lo < hi) { const mid = (lo + hi) >>> 1; if (times[mid] <= cursorTime) lo = mid + 1; else hi = mid; }
                leftAt = lo - 1;
                rightAt = times[leftAt] === cursorTime ? leftAt : lo;
                fraction = leftAt === rightAt ? 0 : (cursorTime - times[leftAt]) / (times[rightAt] - times[leftAt]);
            }
            const left = mags[leftAt], right = mags[rightAt], onPoint = leftAt === rightAt;
            if (!Number.isFinite(left) || !Number.isFinite(right) ||
                (Number.isFinite(maxStep) && Math.abs(right - left) > maxStep)) continue;
            const leftRatio = yRatioFor(left);
            const ratio = onPoint ? leftRatio : leftRatio + (yRatioFor(right) - leftRatio) * fraction;
            const val = onPoint || left === right ? left
                : logY ? axisValueAtFraction(ratio, min, max, yScale) : left * (1 - fraction) + right * fraction;
            if (!Number.isFinite(val) || !Number.isFinite(ratio)) continue;
            const origY = plotH - ratio * plotH;
            labels.push({ ch, val, origY, labelY: origY });
        }

        // Sort by Y ascending, then push down overlapping labels (min 18px spacing)
        labels.sort((a, b) => a.labelY - b.labelY);
        const LBL_H = 18;
        for (let i = 1; i < labels.length; i++) {
            if (labels[i].labelY - labels[i-1].labelY < LBL_H)
                labels[i].labelY = labels[i-1].labelY + LBL_H;
        }
        // Clamp labels so they never fall below the plot bottom
        for (let i = labels.length - 1; i >= 0; i--) {
            const maxY = plotH - LBL_H * (labels.length - 1 - i) - 2;
            if (labels[i].labelY > maxY) labels[i].labelY = maxY;
        }
        // Also clamp top
        for (let i = 0; i < labels.length; i++) {
            const minY = LBL_H * i;
            if (labels[i].labelY < minY) labels[i].labelY = minY;
        }

        // Determine label column: right of crosshair, or left if near right edge
        ctx.font = `11px ${this.fontFamily}`;
        const sampleLbl = labels.length > 0 ? `${labels[0].ch.name}: ${this._formatYValue(labels[0].val, logY)}${unit}` : '';
        const LW = ctx.measureText(sampleLbl).width + 16;
        const labelX = (mx + 8 + LW < plotW) ? mx + 8 : mx - LW - 8;

        for (const item of labels) {
            // Dot on waveform at cursor X (at true origY, not the spaced labelY)
            ctx.fillStyle = item.ch.color;
            ctx.beginPath(); ctx.arc(mx, item.origY, 4, 0, Math.PI*2); ctx.fill();
            ctx.strokeStyle = '#111'; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.arc(mx, item.origY, 4, 0, Math.PI*2); ctx.stroke();

            // Value label box
            const lbl = `${item.ch.name}: ${this._formatYValue(item.val, logY)}${unit}`;
            ctx.font   = `11px ${this.fontFamily}`;
            const lw   = ctx.measureText(lbl).width + 10;
            const lh   = 16;
            const lx   = labelX;
            const ly   = item.labelY - lh / 2;
            ctx.fillStyle = 'rgba(15,15,15,0.85)';
            ctx.fillRect(lx, ly, lw, lh);
            ctx.strokeStyle = item.ch.color; ctx.lineWidth = 1;
            ctx.strokeRect(lx, ly, lw, lh);
            ctx.fillStyle = item.ch.color;
            ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
            ctx.fillText(lbl, lx + 5, ly + lh / 2);
        }
    }
}

globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.Plotter = Plotter;
