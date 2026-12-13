/** Own view instances and bind the one property inspector to the selected widget. */
const overviewPresentationInterval = 1000 / 12;
const overviewFrameBudget = 5;
const prioritizedPresentationInterval = 1000 / 24;

class WidgetController {
    constructor({ document, service, globals, workspace, actionConfirmation, onChange = () => {}, onRulesChange = () => {}, onActivate = () => {},
        onBeforeChannelRenumber = () => {}, onChannelMetadataChange = () => {}, getInactiveWidgets = () => [],
        getConnections = () => [{ id: 'primary', name: '主连接', capture: service }],
        getWorkspaceCapture = () => null, getLinkedChannel = () => null, getSourcePlotTimeline = () => null,
        onTextPreparation = null, projectReceiveTime = null, latencySource = null, onLatencySample = null }) {
        this.document = document;
        this.service = service;
        this.getConnections = getConnections;
        this.getInactiveWidgets = getInactiveWidgets;
        this.getWorkspaceCapture = getWorkspaceCapture;
        this.getLinkedChannel = getLinkedChannel;
        this.getSourcePlotTimeline = getSourcePlotTimeline;
        this.projectReceiveTime = projectReceiveTime;
        this.captureHidden = false;
        this.globals = globals;
        this.workspace = workspace;
        this.actionConfirmation = actionConfirmation;
        this.onChange = onChange;
        this.onTextPreparation = onTextPreparation;
        this.onRulesChange = onRulesChange;
        this.onBeforeChannelRenumber = onBeforeChannelRenumber;
        this.onChannelMetadataChange = onChannelMetadataChange;
        this.channelSearchText = '';
        this.onActivate = onActivate;
        this.widgets = new Map();
        this.activeId = null;
        this.presentationJobs = new Map();
        this.presentationFrame = this.presentationTimer = null;
        this.presentationLatency = new SerialPlotter.PresentationLatency();
        this.presentationFrameIntervals = [];
        this.latencySource = latencySource;
        this.onLatencySample = onLatencySample;
        this._startLatencySampling();
        this.nextNumber = 1;
        this.decodeCache = new WeakMap();
        this.registry = new Map();
        this.cleanups = [];
        this.register('wave', { template: 'wave-widget-template', title: '波形' });
        this.register('byte', { template: 'byte-widget-template', title: '字节流' });
        this.register('pose', { template: 'pose-widget-template', title: '位姿' });
        this.register('xy', { template: 'analysis-widget-template', title: 'Lissajous 图' });
        this.register('histogram', { template: 'analysis-widget-template', title: '频度直方图' });
        this.register('wavelet', { template: 'analysis-widget-template', title: '小波与谱图' });
        this.fieldIds = {
            plotViewMode: 'plot-view-mode', plotTraceMode: 'plot-trace-mode', plotTimeXUnit: 'plot-time-x-unit',
            plotTimeFreezeXOnZoom: 'plot-time-freeze-x-on-zoom',
            plotFreqXScale: 'plot-freq-x-scale', plotFreqYScale: 'plot-freq-y-scale',
            xPrecisionMode: 'plot-x-precision-mode', yPrecisionMode: 'plot-y-precision-mode',
            xSignificantDigits: 'plot-x-significant-digits', ySignificantDigits: 'plot-y-significant-digits',
            xDecimalPlaces: 'plot-x-decimal-places', yDecimalPlaces: 'plot-y-decimal-places',
            xNumberNotation: 'plot-x-number-notation', yNumberNotation: 'plot-y-number-notation',
            plotFftStepEnabled: 'plot-fft-step-enabled', plotFftOverlap: 'plot-fft-overlap',
            plotFftWindow: 'plot-fft-window', plotFftRemoveDc: 'plot-fft-remove-dc',
            plotContent: 'plot-content',
            plotPhaseUnwrap: 'plot-phase-unwrap', plotPhaseUnit: 'plot-phase-unit', plotResponseSampleRate: 'plot-response-sample-rate',
            captureMode: 'capture-mode', hexBoundary: 'hex-boundary', textEncoding: 'text-encoding', textBoundary: 'text-boundary'
        };
        this.globalIds = { channelsCount: 'channels-count', dataType: 'data-type', endianness: 'endianness',
            enableHeader: 'chk-header', headerHex: 'frame-header', enableFooter: 'chk-footer', footerHex: 'frame-footer',
            enableChecksum: 'chk-checksum' };
        this.channelView = new SerialPlotter.ChannelConfigView(document, this);
        this.displayView = new SerialPlotter.MonitorDisplayView(document, { onChange: options => {
            const widget = this.active;
            if (widget?.type !== 'byte' || this.binding) return;
            widget.settings.monitorDisplay = options;
            widget.view.setDisplayOptions(options);
            this.onChange();
        }, onChannelNameChange: (index, name) => this.setChannelName(index, name, this.active?.capture) });
        this.displayView.channelRenderer = list => {
            if (this.active?.type === 'byte') this.channelView.render(list, this.active);
        };
        this._bindInspector();
        this.poseConfigView = new SerialPlotter.PoseConfigView(document, this);
        this.activate(null);
    }

    get active() { return this.widgets.get(this.activeId); }
    element(id) { return this.document.getElementById(id); }
    _listen(element, event, callback, cleanups = this.cleanups) {
        if (!element) return;
        element.addEventListener(event, callback);
        cleanups.push(() => element.removeEventListener(event, callback));
    }
    register(type, definition) { this.registry.set(type, definition); }

    _foregroundPresentation() {
        const active = this.active;
        if (!active) return null;
        const selected = this.widgets.get(this.presentationFocus) ?? active;
        return selected.view && selected.intersecting !== false ? selected : null;
    }
    _queuePresentation(widget, callback) {
        const previous = this.presentationJobs.get(widget);
        const job = { callback, since: previous?.since ?? performance.now() };
        this.presentationJobs.set(widget, job);
        this._schedulePresentation();
        return () => {
            if (this.presentationJobs.get(widget) !== job) return;
            this.presentationJobs.delete(widget);
            if (!this.presentationJobs.size) this._cancelPresentation();
        };
    }
    _startLatencySampling() {
        if (this.latencyTimer != null) return;
        this.latencyTimer = setInterval(() => this.samplePresentationLatency(), SerialPlotter.latencyInterval);
    }
    setLatencyMode(mode) {
        this.presentationLatency.setMode(mode);
        if (this.presentationLatency.mode === 'off') {
            clearInterval(this.latencyTimer);
            this.latencyTimer = null;
            return;
        }
        this._startLatencySampling();
        this.samplePresentationLatency();
    }
    _latencySample(widget, job, now) {
        const view = widget.view;
        const hidden = this.captureHidden || this.document.hidden || widget.intersecting === false;
        const paused = widget.capture?.paused || view?.isPaused;
        const source = view?.frames;
        const transport = this.latencySource?.(widget);
        const offline = transport?.connected === false;
        let progress = hidden || paused || offline ? null : view?.latencyProgress?.();
        if (progress?.live && transport?.workspaceInput)
            progress = widget.capture.presentationInputs(widget, progress, transport.workspaceInput);
        return { source, epoch: [widget.capture?.epoch, widget.source?.generation, source?.generation, progress?.revision].join('|'),
            binding: widget.settings, mode: progress?.mode ?? widget.settings?.viewMode ?? view?.displayMode ?? widget.type,
            active: Boolean(progress?.live), status: hidden ? 'hidden' : paused ? 'paused' : offline ? 'source-idle'
                : !progress?.live ? 'history' : progress.status,
            queued: Boolean(job), queuedAt: job?.since, tracks: progress?.tracks ?? [], waitingSources: progress?.waitingSources,
            sourceReadyAt: transport?.sourceReadyAt, deliveredThrough: transport?.deliveredThrough,
            wallNow: transport?.clockAligned === false ? undefined : (performance.timeOrigin ?? Date.now() - now) + now };
    }
    samplePresentationLatency() {
        if (this.disposed || this.presentationLatency.mode === 'off') return;
        const now = performance.now();
        for (const widget of this.widgets.values()) {
            this.presentationLatency.observe(widget, this._latencySample(widget, this.presentationJobs.get(widget), now), now);
        }
        this.latencySampleMs = performance.now() - now;
        this.onLatencySample?.();
        if (this.presentationLatency.mode === 'auto') this._schedulePresentation();
    }
    _presentationDue(widget) {
        const normal = widget.presentationDue ?? 0;
        return this._hasPresentationPriority(widget)
            ? Math.min(normal, (widget.presentationLast ?? -Infinity) + prioritizedPresentationInterval)
            : normal;
    }
    _hasPresentationPriority(widget) {
        return !this.captureHidden && !this.document.hidden && widget.intersecting !== false &&
            !widget.capture?.paused && !widget.view?.isPaused &&
            this.presentationLatency.isPromoted(widget);
    }
    _recordPresentation(widget, started, queuedAt) {
        if (this.presentationLatency.mode === 'off') return;
        const now = performance.now();
        const sample = this._latencySample(widget, this.presentationJobs.get(widget), now);
        this.presentationLatency.painted(widget, sample, now, now - started, queuedAt);
    }
    _borrowPresentationBudget(now, widget) {
        const intervals = this.presentationFrameIntervals;
        if (now - (this.lastPresentationFrame ?? -Infinity) > 500 || !this.presentationLatency.canBorrow(widget) ||
            intervals.length < 8) return 0;
        const periods = intervals.slice().sort((a, b) => a - b);
        const typical = periods[Math.floor(periods.length / 2)];
        if (typical > 34 || intervals.slice(-8).some(period => period > typical * 1.5)) return 0;
        return Math.min(2, Math.max(0, typical / 2 - overviewFrameBudget));
    }
    _cancelPresentation() {
        if (this.presentationFrame !== null) cancelAnimationFrame(this.presentationFrame);
        clearTimeout(this.presentationTimer);
        this.presentationFrame = this.presentationTimer = null;
    }
    _schedulePresentation() {
        if (this.disposed || this.presentationFrame !== null || !this.presentationJobs.size) return;
        const now = performance.now(), foreground = this._foregroundPresentation();
        let due = now;
        if (foreground && !this.presentationJobs.has(foreground)) {
            due = Infinity;
            for (const widget of this.presentationJobs.keys()) due = Math.min(due, this._presentationDue(widget));
        }
        if (this.presentationTimer !== null && this.presentationTimerDue <= due) return;
        clearTimeout(this.presentationTimer);
        this.presentationTimer = null;
        if (due > now) {
            this.presentationTimerDue = due;
            this.presentationTimer = setTimeout(() => {
                this.presentationTimer = null;
                this._schedulePresentation();
            }, due - now);
        } else {
            this.presentationFrame = requestAnimationFrame(frameAt => this._presentWidgets(frameAt));
        }
    }
    _presentWidgets(frameAt = performance.now()) {
        const foreground = this._foregroundPresentation();
        const focusPaint = foreground && this.focusPaintPending === foreground.id && this.presentationJobs.has(foreground);
        const draw = widget => {
            const job = this.presentationJobs.get(widget);
            this.presentationJobs.delete(widget);
            const started = performance.now();
            if (widget.presentationResize) {
                widget.presentationResize = false;
                widget.view.resize?.();
            }
            job.callback();
            widget.presentationLast = started;
            this._recordPresentation(widget, started, job.since);
        };
        const started = performance.now();
        if (!foreground || this.presentationLatency.mode === 'auto') {
            const interval = frameAt - this.lastPresentationFrame;
            if (interval > 0) {
                this.presentationFrameIntervals.push(interval);
                if (this.presentationFrameIntervals.length > 32) this.presentationFrameIntervals.shift();
            }
            this.lastPresentationFrame = frameAt;
        }
        const jobs = [...this.presentationJobs.keys()];
        try {
            if (focusPaint) this.focusPaintPending = null;
            if (this.presentationJobs.has(foreground)) draw(foreground);
            let presentedBackground = false;
            if (focusPaint) return;
            const ordinary = jobs.filter(widget => widget !== foreground && this.presentationJobs.has(widget) &&
                (!foreground || (widget.presentationDue ?? 0) <= started));
            const oldest = ordinary.find(widget => !this._hasPresentationPriority(widget) &&
                started - this.presentationJobs.get(widget).since >= 250);
            let priority = null, budget = overviewFrameBudget;
            if (!foreground) {
                // Missed refreshes must not inflate the budget. Leave half a frame for the rest of the page.
                const frameInterval = Math.min(1000 / 60, ...this.presentationFrameIntervals);
                budget = frameInterval / 2 - Math.max(0, started - frameAt);
            }
            if (!oldest && !(ordinary.length && this.boostedWithoutOrdinary) && this.presentationLatency.mode === 'auto') {
                priority = jobs.filter(widget => widget !== foreground && this.presentationJobs.has(widget) &&
                    this._hasPresentationPriority(widget) && (!foreground || this._presentationDue(widget) <= started))
                    .sort((a, b) => this.presentationLatency.waitFor(b, started) - this.presentationLatency.waitFor(a, started))[0];
                if (priority) {
                    if (foreground) budget += this._borrowPresentationBudget(started, priority);
                    priority.presentationDue = started + overviewPresentationInterval;
                    draw(priority);
                    presentedBackground = true;
                }
            }
            let servedOrdinary = false;
            for (const widget of oldest ? [oldest, ...ordinary.filter(item => item !== oldest)] : ordinary) {
                if (widget === priority || !this.presentationJobs.has(widget)) continue;
                if (presentedBackground && performance.now() - started >= budget) break;
                widget.presentationDue = started + overviewPresentationInterval;
                draw(widget);
                presentedBackground = true;
                servedOrdinary = true;
            }
            this.boostedWithoutOrdinary = Boolean(priority && !servedOrdinary);
        } finally {
            this.presentationFrame = null;
            this._schedulePresentation();
        }
    }
    setPresentationFocus(id) {
        this.presentationFocus = this.focusPaintPending = id;
        const widget = this.widgets.get(id);
        if (widget?.view?.prioritizePresentation) widget.view.prioritizePresentation();
        else widget?.view?.invalidateData();
        this._schedulePresentation();
    }

    _isAnalysis(type) { return type === 'xy' || type === 'histogram' || type === 'wavelet'; }
    _refreshWidgetVisibility(widget) {
        const deferred = this._isAnalysis(widget.type) && widget.settings.connectionSource === 'workspace' &&
            this.workspacePresentationDeferred;
        widget.view.setVisible(widget.intersecting !== false && (widget.type === 'wave' || !this.captureHidden && !deferred));
    }
    _supportsWorkspace(type) { return type === 'wave' || this._isAnalysis(type); }

    captureFor(id = 'primary') {
        if (id === 'primary') return this.service;
        if (id === 'workspace') return this.getWorkspaceCapture();
        return this.getConnections().find(source => source.id === id)?.capture;
    }

    globalsFor(capture = this.service) {
        return capture === this.service ? this.globals : { ...capture.dataEngine.globals,
            maxPoints: this.globals.maxPoints,
            textEncoding: this.globals.textEncoding, textBoundary: this.globals.textBoundary };
    }

    samplingWindow(widget) {
        const { referenceSampleRate, microphoneSampleRate, minPoints, maxPlotWindowPoints } = SerialPlotter.Limits;
        const { capture, source, settings } = widget, engine = capture.dataEngine;
        const probe = source === engine?.pcmSource && engine.numericInputKind === 'probe';
        const response = widget.type === 'wave' && settings.plotContent === 'response';
        const timing = this.getWorkspaceCapture()?.timebases?.[settings.connectionSource ?? 'primary'];
        // The configured workspace rate may already have changed while the old frame table is still displayed.
        const rate = response ? Number(settings.plotResponseSampleRate) :
            settings.connectionSource === 'workspace' ? source.frames.sampleRate :
                source === engine?.pcmSource ? source.sampleRate.rate || (probe ? referenceSampleRate : microphoneSampleRate) :
                    source === engine?.syncSource ? source.sampleRate.rate :
                        timing?.mode === 'fixed' ? timing.sampleRate : source.sampleRate?.rate;
        const label = response ? '系统响应采样率' : settings.connectionSource === 'workspace' || source === engine?.syncSource
            ? '同步采样率' : probe ? '探针标称采样率' :
                source === engine?.pcmSource ? '麦克风采样率' : timing?.mode === 'fixed' ? '设定帧率' : '估算帧率';
        const calculationRate = rate > 0 ? rate : referenceSampleRate;
        const requested = Math.max(minPoints, Math.round(Number(this.globals.plotWindowSeconds) * calculationRate));
        const capacity = Number(this.globals.maxPoints);
        const limit = response ? Math.min(capacity, maxPlotWindowPoints) : capacity;
        const points = Math.min(requested, limit);
        const text = (rate > 0 ? label : response ? '未设置响应采样率，暂按' : '待估算，暂按') + ' ' + calculationRate.toLocaleString() + ' Hz · ' +
            points.toLocaleString() + ' 点' + (requested > limit ? ' · ' +
                (limit < capacity ? '响应频谱计算上限' : '缓冲上限') +
                '约 ' + Number((limit / calculationRate).toPrecision(4)) + ' s' : '');
        return { rate, points, text };
    }

    refreshSamplingWindow(widget, { frameTableChanged = false } = {}) {
        const response = widget.type === 'wave' && widget.settings.plotContent === 'response';
        if (!this._supportsWorkspace(widget.type) || response || widget.capture.paused && !frameTableChanged) return;
        const { rate, points, text } = this.samplingWindow(widget);
        if (widget.type === 'wave') {
            if (rate > 0) widget.view.setSampleRateHz(rate);
            widget.view.setPlotWindowPoints(points, { preserveViewport: true });
            if (this.active === widget) this._setWindowStatus(text);
        } else {
            if (widget.view.windowPoints !== points) widget.view.setSettings(widget.settings, points, { preserveViewport: true });
            if (this.active === widget) SerialPlotter.AnalysisInspector.refreshSampling(
                this.element('tab-analysis-display'), widget, points, text);
        }
    }

    _setWindowStatus(text) {
        const status = this.element('plot-window-status');
        status.hidden = !text;
        if (status.textContent !== text) status.textContent = text;
    }

    _acquire(capture, type, settings) {
        return capture.acquireSource(type === 'byte' ? settings : { captureMode: 'number', engineSource: settings.engineSource });
    }

    _bindCapture(widget, capture) {
        const previous = widget.source, owner = widget.capture;
        widget.source = this._acquire(capture, widget.type, widget.settings);
        widget.capture = capture;
        owner.releaseSource(previous);
        if (widget.type === 'byte') widget.view.txFrames = capture.txFrames;
        if (widget.type !== 'wave' || widget.settings.plotContent !== 'response') widget.view.setFrames(widget.source.frames);
    }

    create({ id, type, title, settings = {}, rect } = {}, { restoringPage = false, retainedSource = null } = {}) {
        const definition = this.registry.get(type);
        if (!definition) throw new Error('控件类型未注册');
        let number = this.nextNumber;
        if (id === undefined) {
            const reserved = new Set([...this.getInactiveWidgets()].map(widget => widget.id));
            while (this.widgets.has(`${type}-${number}`) || reserved.has(`${type}-${number}`) ||
                this.getConnections().some(connection => connection.id === `${type}-${number}`)) number++;
            id = `${type}-${number}`;
        }
        if (!SerialPlotter.WidgetConfig.isValidWidgetId(id)) throw new Error('控件编号无效');
        if (this.widgets.has(id)) throw new Error('控件编号重复');
        if (title === undefined) title = `${definition.title} ${number}`;
        if (typeof title !== 'string' || !title.trim()) throw new Error('控件标题无效');
        const capture = this.captureFor(settings.connectionSource);
        if (!capture || settings.connectionSource === 'workspace' && !this._supportsWorkspace(type)) throw new Error('控件引用了不存在的接收来源');
        const local = this.globalsFor(capture);
        if (restoringPage && type === 'byte') settings = { ...settings, textEncoding: this.globals.textEncoding,
            textBoundary: this.globals.textBoundary };
        const textRules = !restoringPage && type === 'byte' && (settings.textEncoding !== undefined || settings.textBoundary !== undefined)
            ? { textEncoding: settings.textEncoding ?? this.globals.textEncoding,
                textBoundary: settings.textBoundary ?? this.globals.textBoundary } : null;
        settings = SerialPlotter.WidgetConfig.normalizeWidgetSettings(type, settings,
            textRules ? { ...local, ...textRules } : local);
        if (textRules) this.updateTextRules(textRules);
        if (!restoringPage) this.nextNumber = number + 1;
        const element = this.element(definition.template).content.firstElementChild.cloneNode(true);
        const refs = Object.fromEntries([...element.querySelectorAll('[data-role]')]
            .map(node => [node.dataset.role, node]));
        refs[element.dataset.role] = element;
        for (const [role, node] of Object.entries(refs)) node.id = `${id}-${role}`;
        const handle = refs['waveform-drag-handle'] ?? refs['pose-header'] ?? refs['analysis-header'] ?? refs['monitor-header'];
        const heading = handle.querySelector('span');
        heading.title = heading.textContent = title;
        const actions = this.document.createElement('div');
        actions.className = 'widget-header-actions';
        const copy = this.document.createElement('button'), remove = this.document.createElement('button');
        copy.className = 'widget-copy'; copy.type = 'button'; copy.title = '复制控件';
        copy.setAttribute('aria-label', '复制控件');
        remove.className = 'widget-close'; remove.type = 'button'; remove.textContent = '×';
        remove.setAttribute('aria-label', `删除${title}`);
        actions.append(copy, remove);
        handle.append(actions);
        const source = retainedSource ?? this._acquire(capture, type, settings);
        const widget = { id, type, title, settings, element, handle, refs, capture, source, lastTab: null, disposed: false };
        widget.engineNotice = this.document.createElement('div'); widget.engineNotice.className = 'widget-engine-notice';
        widget.engineNotice.setAttribute('role', 'status'); widget.engineNotice.hidden = true;
        element.append(widget.engineNotice);
        if (type === 'wave') widget.pendingViewport = settings[settings.plotContent === 'response' ? 'responseViewport' : 'viewport'];
        this.widgets.set(id, widget);
        this.workspace.add({ id, type, title, element, handle, rect, minWidth: 280, minHeight: 180 });
        // Canvas drag handlers prevent the browser's default pointer focus.
        const canvas = refs['waveform-canvas'] ?? refs['pose-canvas'];
        if (canvas) this._listen(canvas, 'pointerdown', event => {
            if (event.button === 0 && !event.ctrlKey && !event.metaKey) canvas.focus({ preventScroll: true });
        }, widget.cleanups ??= []);
        const presentation = { request: callback => this._queuePresentation(widget, callback),
            commit: started => this._recordPresentation(widget, started),
            isBackground: () => widget !== this._foregroundPresentation() };
        if (type === 'wave') {
            widget.responseFrames = new SerialPlotter.SystemResponseFrames({ backend: this.service.workerPool.backend,
                onChange: () => widget.view?._markViewDirty() });
            widget.view = new SerialPlotter.Plotter(refs['waveform-canvas'], source.frames, {
                viewOnly: true, presentation, fftWorkerPool: this.service.workerPool.available || this.service.workerPool.backend
                    ? this.service.workerPool : null,
                elements: {
                scrollWrap: refs['plot-scrollbar-wrap'], scrollThumb: refs['plot-scrollbar-thumb'],
                yScrollWrap: refs['plot-y-scrollbar-wrap'], yScrollThumb: refs['plot-y-scrollbar-thumb'],
                header: refs['plot-header'], infoRow: refs['plot-info-row']
            } });
            widget.view.onStatsUpdate = data => this._renderWaveStats(widget, data);
            widget.view.onStatusUpdate = message => {
                widget.responseStatus = message;
                if (this.activeId === widget.id) {
                    this.element('plot-response-status').textContent = message;
                    this.element('plot-response-status').hidden = !message;
                }
            };
            widget.view.onViewportChange = () => {
                if (widget.disposed) return;
                widget.pendingViewport = null;
                this._cancelViewportRestore(widget);
                this.onChange();
            };
        } else if (type === 'pose') widget.view = new SerialPlotter.PoseView(refs['pose-canvas'], source.frames, {
            settings, presentation, statusElement: refs['pose-status'], getRebuilding: () => widget.source.rebuilding || widget.source.frames.rebuilding,
            getGeneration: () => `${widget.settings.connectionSource}:${widget.capture.epoch}:${widget.source.generation}`,
            onCameraChange: camera => {
                if (widget.disposed) return;
                widget.settings.camera = camera;
                if (this.activeId === id) this.poseConfigView.render(widget);
                this.onChange();
            }
        });
        else if (this._isAnalysis(type)) {
            refs['analysis-svg'].setAttribute('aria-label', definition.title);
            widget.view = new SerialPlotter.AnalysisPlot(refs['analysis-svg'], type, source.frames, settings, this.samplingWindow(widget).points, index => {
                const timing = this.getWorkspaceCapture()?.timebases?.[widget.settings.connectionSource];
                const timeline = this.getSourcePlotTimeline(widget.source), frames = widget.source.frames;
                const ordinal = index >= 0 ? frames.frameOrdinalAt?.(index) : null;
                if (widget.capture.dataEngine?.pcmSource === widget.source) {
                    const rate = widget.source.sampleRate.rate;
                    if (widget.capture.dataEngine.numericInputKind === 'probe') {
                        const first = frames.frameOrdinalAt(0), origin = frames.timestampAt(0), timestamp = frames.timestampAt(index);
                        return { rate, time: first / rate + (timestamp - origin) / 1000, pcm: true };
                    }
                    return { rate, time: ordinal != null && rate > 0 ? ordinal / rate : NaN, pcm: true };
                }
                const sectionIndex = timeline?.valid && ordinal != null ? timeline.sections.findLastIndex(entry => entry.from <= ordinal) : -1;
                const section = sectionIndex >= 0 ? timeline.sections[sectionIndex] : null;
                const estimate = widget.source.sampleRate?.rate ?? 0;
                if (section) {
                    const first = frames.frameOrdinalAt(0);
                    const rate = section.rate || estimate;
                    const time = type === 'wavelet' && rate > 0 ? section.start / 1000 + (ordinal - section.from) / rate
                        : timeline.timestampAt(index) / 1000;
                    return { rate, from: section.from - first,
                        until: (timeline.sections[sectionIndex + 1]?.from ?? Infinity) - first, time };
                }
                const origin = frames.originTimestamp ?? frames.timestampAt?.(0);
                const project = this.projectReceiveTime;
                const timestamp = frames.timestampAt?.(index);
                const elapsed = (project ? project(timestamp) - project(origin) : timestamp - origin) / 1000;
                const fixed = timing?.mode === 'fixed';
                const rate = fixed ? timing.sampleRate : estimate;
                return { rate, time: ordinal != null && rate > 0 && (fixed || type === 'wavelet') ? ordinal / rate : elapsed };
            }, ['wavelet', 'histogram'].includes(type) || type === 'xy' &&
                (this.service.workerPool.available || this.service.workerPool.backend) ? this.service.workerPool : null,
            index => this.channelColor(index, this.globalsFor(widget.capture).channelColors), { presentation,
                scrollWrap: refs['plot-scrollbar-wrap'], scrollThumb: refs['plot-scrollbar-thumb'],
                yScrollWrap: refs['plot-y-scrollbar-wrap'], yScrollThumb: refs['plot-y-scrollbar-thumb']
            });
            if (type === 'wavelet') widget.view.onWaveletResolutionInfo = () => {
                if (this.active === widget) SerialPlotter.AnalysisInspector.refreshWaveletResolution(
                    this.element('tab-analysis-display'), widget);
            };
        } else widget.view = new SerialPlotter.MonitorView(refs['data-log'], source.frames, { presentation,
            decodeCache: this.decodeCache, txFrames: capture.txFrames, getSourceErrors: () => widget.source.errors,
            getPendingFrame: () => widget.source.rebuilding ? null : widget.source.parser.pendingIdleFrame?.(),
            onTextPreparation: this.onTextPreparation && ((fraction, done, total) => this.onTextPreparation(widget, fraction, done, total))
        });
        if (type === 'byte') {
            this._measureByteChrome(widget);
            if (typeof ResizeObserver === 'function') {
                widget.chromeObserver = new ResizeObserver(() => this._measureByteChrome(widget, true));
                widget.chromeObserver.observe(refs['monitor-header']);
                widget.chromeObserver.observe(refs['monitor-stats']);
            }
        }
        this._listen(copy, 'click', event => {
            event.stopPropagation();
            this.actionConfirmation.request(widget, '复制控件', `确定复制控件“${widget.title}”吗？`,
                () => this.duplicate(id), '确认复制', { destructive: false });
        }, widget.cleanups ??= []);
        this._listen(remove, 'click', event => { event.stopPropagation(); this.requestRemove(id); }, widget.cleanups);
        this.applySettings(widget);
        widget.intersecting = true;
        this._refreshWidgetVisibility(widget);
        if (typeof IntersectionObserver === 'function') {
            widget.visibility = new IntersectionObserver(entries => {
                const entering = !widget.intersecting && entries.at(-1).isIntersecting;
                widget.intersecting = entries.at(-1).isIntersecting;
                if (entering) widget.view.prioritizePresentation?.();
                this._refreshWidgetVisibility(widget);
                this._schedulePresentation();
            }, { root: this.element('workspace-viewport') });
            widget.visibility.observe(element);
        }
        this._whenReady(widget);
        this.element('workspace-empty').hidden = true;
        this.workspace.activate(id);
        this.onChange();
        return widget;
    }

    _whenReady(widget) {
        this._cancelViewportRestore(widget);
        const source = widget.source, ready = source.ready;
        widget.readyPromise = ready;
        widget.readySource = null;
        ready.then(() => {
            if (widget.disposed || widget.source !== source || widget.readyPromise !== ready) return;
            if (source.ready !== ready) { this._whenReady(widget); return; }
            if (widget.type !== 'wave' || widget.settings.plotContent !== 'response') widget.view.setFrames(source.frames);
            this.applySettings(widget);
            widget.readySource = source;
            this._restoreViewport(widget);
            widget.view.invalidateData();
        });
    }

    applySettings(widget) {
        const { settings, view } = widget;
        const { capture } = widget, local = this.globalsFor(capture);
        const raw = capture.dataEngine?.mode === 'Raw_Data';
        widget.engineNotice.hidden = !raw || widget.type === 'wave' && settings.plotContent === 'response' || widget.type === 'byte' && settings.captureMode !== 'engine';
        widget.engineNotice.textContent = raw ? widget.type === 'byte' ? 'Raw_Data：当前展示原始记录，暂无数值字段。'
            : 'Raw_Data：暂无数值输入。可在「通讯 → 配置」中打开该来源的数据引擎；系统响应仍可查看。' : '';
        if (widget.type === 'wave') {
            const response = settings.plotContent === 'response';
            const combined = settings.connectionSource === 'workspace';
            view.setPresentationDeferred(this.captureHidden || Boolean(this.workspacePresentationDeferred && combined && !response));
            view.projectReceiveTime = !combined && !response ? this.projectReceiveTime : null;
            const alignment = widget.refs['plot-alignment-status'];
            alignment.hidden = !combined || response;
            alignment.textContent = settings.plotViewMode === 'time' ? capture.alignmentLabel ?? '全局通道 · 近似对齐' : '全局通道 · 同步采样频谱';
            alignment.title = alignment.textContent;
            const timing = this.getWorkspaceCapture()?.timebases?.[settings.connectionSource ?? 'primary'];
            const numeric = capture.dataEngine?.pcmSource === widget.source;
            const probe = numeric && capture.dataEngine.numericInputKind === 'probe';
            const audio = numeric && !probe;
            const timeline = !combined && !response && !numeric ? this.getSourcePlotTimeline(widget.source) : null;
            view.timeProjection = timeline?.valid ? timeline : null;
            view.receiveTimeAxis = !combined && !response && (probe || !audio && timing?.mode !== 'fixed');
            view.fixedTimeRate = response || combined ? 0 : audio ? widget.source.sampleRate.rate :
                !probe && timing?.mode === 'fixed' && widget.source !== capture.dataEngine?.syncSource ? timing.sampleRate : 0;
            if (!response && !combined) view.setSampleRateHz(view.fixedTimeRate || widget.source.sampleRate?.rate || 0);
            const { points, rate } = this.samplingWindow(widget);
            if (combined && !response) view.setSampleRateHz(rate);
            widget.responseFrames.configure(widget.source.kind === 'numeric' ? widget.source.frames : capture.numericSource.frames,
                Number(settings.plotResponseTimePoints),
                Math.min(points, settings.computeWindowPoints || points, SerialPlotter.Limits.maxPlotWindowPoints));
            const target = response ? widget.responseFrames : widget.source.frames;
            const switching = view.frames !== target;
            if (switching) {
                const previousResponse = view.frames.responseMode;
                if (widget.appliedContent !== undefined) {
                    settings[previousResponse ? 'responseChannels' : 'channels'] = view.getChannelMeta();
                    settings[previousResponse ? 'responseViewport' : 'viewport'] = SerialPlotter.WidgetViewport.captureWidgetViewport(view);
                }
                view.setFrames(target);
                widget.pendingViewport = null; this._cancelViewportRestore(widget);
            }
            view.setChannelCount(target.channelCount);
            const channelKey = this._channelSettingsKey(widget);
            const channels = view.getChannelMeta().map((channel, index) => ({ ...channel, ...settings[channelKey][index],
                name: local.channelNames[index] || SerialPlotter.formatChannelId(index),
                color: this.channelColor(index, local.channelColors),
                visible: target.isSignal(index) && (settings[channelKey][index]?.visible ?? false) }));
            view.setChannelSettings(channels);
            settings[channelKey] = view.getChannelMeta();
            view.maxPoints = response ? 65536 : Number(this.globals.maxPoints);
            // Plotter's window is the time viewport. Static spectra use responseFrames.gridSize separately.
            view.setPlotWindowPoints(response ? Number(settings.plotResponseTimePoints) : points);
            view.setComputeWindowPoints(settings.computeWindowPoints);
            const db = this._magnitudeUnit(settings) === 'db';
            // A fixed-rate source defaults to seconds until the user chooses a unit.
            const useSeconds = !response && (combined || ((numeric || view.fixedTimeRate || view.timeProjection) && !settings.plotTimeXUnitExplicit));
            view.setDisplayOptions({ displayMode: settings.plotViewMode, traceMode: settings.plotTraceMode,
                timeXUnit: useSeconds ? 's' : settings.plotTimeXUnit,
                timeFreezeXOnZoom: settings.plotTimeFreezeXOnZoom,
                ...SerialPlotter.normalizeAxisNumberSettings(settings),
                freqXUnit: settings.plotFreqXUnit, freqXScale: settings.plotFreqXScale, freqYScale: settings.plotFreqYScale,
                magnitudeUnit: this._magnitudeUnit(settings), dbFactor: settings.plotDbFactor,
                phaseUnwrap: settings.plotPhaseUnwrap, phaseUnit: settings.plotPhaseUnit, responseSampleRate: settings.plotResponseSampleRate,
                yScaleModePhase: settings.plotYScaleModePhase, yMinPhase: settings.plotYMinPhase, yMaxPhase: settings.plotYMaxPhase,
                fftWindow: settings.plotFftWindow, removeDcForFft: settings.plotFftRemoveDc,
                fftOverlap: !response && settings.plotFftStepEnabled ? settings.plotFftOverlap : null,
                yScaleModeTime: settings.plotYScaleModeTime, yScaleModeFreq: settings[db ? 'plotYScaleModeDb' : 'plotYScaleModeFreq'],
                yMinTime: settings.plotYMinTime, yMaxTime: settings.plotYMaxTime,
                yMinFreq: settings[db ? 'plotYMinDb' : 'plotYMinFreq'], yMaxFreq: settings[db ? 'plotYMaxDb' : 'plotYMaxFreq'] });
            if (switching) {
                const saved = settings[response ? 'responseViewport' : 'viewport'];
                if (saved) {
                    if (!SerialPlotter.WidgetViewport.restoreWidgetViewport(view, saved)) {
                        widget.pendingViewport = saved;
                        for (const mode of ['time', 'frequency', 'phase']) if (saved[mode]) view.vp[mode].displayCount = saved[mode].displayCount;
                    }
                } else for (const mode of ['time', 'frequency', 'phase']) Object.assign(view.vp[mode],
                    { displayCount: view.plotWindowPoints, autoFollow: true, scrollOffset: Math.max(0, view.frames.length - view.plotWindowPoints) });
            }
            widget.appliedContent = settings.plotContent;
            if (view.isPaused !== capture.paused) view.togglePause();
            view.resize();
        } else if (this._isAnalysis(widget.type)) {
            this._refreshWidgetVisibility(widget);
            view.setSettings(settings, this.samplingWindow(widget).points, {
                presentationSeconds: Number(this.globals.plotWindowSeconds)
            });
            view.setPaused(capture.paused);
        } else if (widget.type === 'pose') {
            view.setFrames(widget.source.frames); view.setSettings(settings); view.setPaused(capture.paused); view.resize();
        } else {
            const mode = settings.captureMode === 'engine' ? widget.source.kind === 'protocol' ? 'protocol' : widget.source.kind === 'numeric' ? 'number' : 'hex' : settings.captureMode;
            if (view.setProtocolDecoder) view.setProtocolDecoder(widget.source.requestDecodeRecord ?? widget.source.decodeRecord ?? null,
                { deferRender: true });
            if (view.setProtocolOptions) view.setProtocolOptions({ fieldPaths: settings.protocolFieldPaths,
                mappings: capture.dataEngine?.config.mappings ?? [] });
            view.setMode(mode);
            view.setEncoding(settings.textEncoding);
            view.setDisplayOptions(settings.monitorDisplay);
            view.channelColors = Array.from({ length: capture.numericSource.frames.channelCount }, (_, index) => this.channelColor(index, local.channelColors));
        }
    }

    refreshConnectionChoices() {
        const widget = this.active;
        const connections = [...this.getConnections()];
        if (this._supportsWorkspace(widget?.type) && this.getWorkspaceCapture()?.mappings.length)
            connections.push({ id: 'workspace', name: '全局通道（多来源）' });
        const connection = this.element('widget-connection-source');
        this.element('widget-connection-source-wrap').hidden = !widget || connections.length === 1;
        connection.replaceChildren(...connections.map(choice => {
            const option = this.document.createElement('option'); option.value = choice.id; option.textContent = choice.name; return option;
        }));
        if (widget) connection.value = widget.settings.connectionSource;
    }

    activate(id) {
        const nextId = this.widgets.has(id) ? id : null;
        if (nextId !== this.activeId) this._commitTitle();
        this._saveInspectorScroll();
        this.inspectorTab = null;
        const changed = this.activeId !== nextId;
        this.activeId = nextId;
        const widget = this.active;
        if (changed && !this.presentationFocus && widget?.intersecting !== false)
            widget?.view?.prioritizePresentation?.();
        this._schedulePresentation();
        if (!this._isAnalysis(widget?.type)) SerialPlotter.AnalysisInspector.clear(this.element('tab-analysis-display'));
        if (widget?.type !== 'pose') this.poseConfigView.clear();
        this.element('widget-selection-prompt').hidden = Boolean(widget);
        this.element('widget-title-tools').hidden = !widget;
        this.element('monitor-settings-tabs').hidden = !widget;
        const sourceWrap = this.element('widget-engine-source-wrap'), sourceSelect = this.element('widget-engine-source');
        this.refreshConnectionChoices();
        const choices = widget?.capture.dataEngine?.choices() ?? [];
        sourceWrap.hidden = !widget || widget.type === 'byte' || !choices.length;
        sourceSelect.replaceChildren(...choices.map(choice => {
            const option = this.document.createElement('option'); option.value = choice.id; option.textContent = choice.name; return option;
        }));
        if (widget?.settings.engineSource && choices.length && !choices.some(choice => choice.id === widget.settings.engineSource)) {
            const option = this.document.createElement('option'); option.value = widget.settings.engineSource;
            option.textContent = `来源不可用：${widget.settings.engineSource}`; sourceSelect.append(option);
        }
        if (widget) sourceSelect.value = widget.settings.engineSource ?? 'synchronized';
        this.element('active-monitor-caption').textContent = widget?.title ?? '控件属性';
        const typeLabel = this.element('active-widget-type');
        typeLabel.hidden = !widget;
        typeLabel.textContent = widget ? this.registry.get(widget.type).title + '控件' : '';
        if (!widget) {
            this._clearProtocolFields();
            for (const id of ['channel-config-list', 'monitor-channel-list']) this.channelView.clear(this.element(id));
            this.onActivate(null); return;
        }
        this.binding = true;
        this.element('widget-title').value = widget.title;
        for (const [key, id] of Object.entries(this.fieldIds)) {
            const field = this.element(id);
            if (widget.settings[key] === undefined) continue;
            if (field.type === 'checkbox') field.checked = widget.settings[key]; else field.value = widget.settings[key];
        }
        const timeAxis = this.element('plot-time-x-unit');
        timeAxis.disabled = widget.type === 'wave' && widget.settings.connectionSource === 'workspace';
        if (widget.type === 'wave') timeAxis.value = widget.view.timeXUnit;
        this.syncGlobals();
        if (widget.type === 'wave') this._bindYBounds(widget);
        else if (widget.type === 'byte') { this.displayView.apply(widget.settings.monitorDisplay); this.displayView.setMode(widget.view.mode); }
        else if (widget.type === 'pose') this.poseConfigView.render(widget);
        if (!this._isAnalysis(widget.type)) this.displayView.setChannels(this.channelMeta());
        this._renderChannels(widget);
        this._syncSections(widget);
        this.binding = false;
        this.onActivate(widget);
        this.selectTab(widget.lastTab);
    }

    channelGlobals(capture = this.service) {
        return capture === this.service ? this.globals : capture.dataEngine.globals;
    }

    getChannelRegistry(capture = this.service) {
        this.channelRegistries ??= new WeakMap();
        const local = this.channelGlobals(capture);
        const { channelsCount, channelDefinitions, channelNames, channelRecords } = local;
        const cached = this.channelRegistries.get(capture);
        if (cached && cached.rawCount === channelsCount && cached.definitions === channelDefinitions &&
            cached.names === channelNames && cached.records === channelRecords) return cached.registry;
        const registry = new SerialPlotter.ChannelRegistry({
            rawCount: Number(channelsCount), definitions: channelDefinitions, names: channelNames, channels: channelRecords });
        local.channelRecords = registry.toJSON();
        this.channelRegistries.set(capture, { rawCount: channelsCount, definitions: channelDefinitions,
            names: channelNames, records: local.channelRecords, registry });
        return registry;
    }

    channelMeta(widget = this.active, capture = widget?.capture ?? this.service, {
        rawChannelVisible = index => capture.dataEngine?.isMappedRawChannel?.(index) !== false
    } = {}) {
        const frames = capture.numericSource.frames, { channelColors } = this.channelGlobals(capture);
        const response = widget?.type === 'wave' && widget.settings.plotContent === 'response';
        return this.getChannelRegistry(capture).getChannels()
            .filter(entry => entry.type !== 'raw' || rawChannelVisible(entry.number - 1))
            .map(entry => ({ index: entry.number - 1, number: entry.number,
                definition: entry.definition, color: this.channelColor(entry.number - 1, channelColors), name: entry.name,
                signal: response ? ['constant', 'system'].includes(entry.type) : frames.isSignal(entry.number - 1) }));
    }

    ensureRawChannels(count) {
        const plan = this.prepareRawChannelExpansion(count);
        if (plan) return this._applyChannelRemap(plan);
    }

    prepareRawChannelExpansion(count, capture = this.service) {
        const local = this.channelGlobals(capture), old = Number(local.channelsCount);
        if (count <= old) return null;
        if (!Number.isInteger(count) || count + local.channelDefinitions.length > 65535) throw new Error('通道总数不能超过 65535');
        const registry = this.getChannelRegistry(capture), delta = count - old;
        const numberMap = new Map(registry.getChannels().map(entry => [entry.number, entry.number > old ? entry.number + delta : entry.number]));
        return this._prepareChannelRemap(local.channelDefinitions, numberMap, count, capture);
    }

    addMappedChannel() {
        this.ensureRawChannels(Number(this.globals.channelsCount) + 1);
        return this.getChannelRegistry().get(Number(this.globals.channelsCount));
    }

    rebindEngineSources(capture = this.service) {
        for (const widget of this.widgets.values()) if (widget.capture === capture) {
            // The capture service updates existing raw sources in place when their framing changes.
            if (widget.type !== 'byte' || widget.settings.captureMode === 'engine') {
                this._bindCapture(widget, capture);
            }
            if (widget.type !== 'wave' || widget.settings.plotContent !== 'response') widget.view.setFrames(widget.source.frames);
            this.applySettings(widget); this._whenReady(widget);
        }
        if (this.active?.capture === capture) this.activate(this.activeId);
        this.onRulesChange(); this.onChange();
    }

    channelColor(index, colors = this.globals.channelColors) {
        const palette = SerialPlotter.Limits.defaultChannelColors;
        return colors[index] ?? palette[index % palette.length];
    }

    channelVisible(widget, index) {
        if (widget.type !== 'wave' && widget.type !== 'byte') return false;
        if (!(widget.type === 'wave' ? widget.view.frames : widget.capture.numericSource.frames).isSignal(index)) return false;
        return widget.type === 'wave' ? widget.view.getChannelMeta()[index]?.visible === true
            : !widget.settings.monitorDisplay.numericHiddenChannels.includes(index);
    }

    setChannelVisible(index, visible) {
        const widget = this.active;
        if (widget?.type !== 'wave' && widget?.type !== 'byte') return;
        if (!widget || !(widget.type === 'wave' ? widget.view.frames : widget.capture.numericSource.frames).isSignal(index)) return;
        const shownChannels = visible && !this.channelVisible(widget, index) ? [index] : [];
        if (widget.type === 'wave') {
            widget.view.setChannelVisible(index, visible); widget.settings[this._channelSettingsKey(widget)] = widget.view.getChannelMeta();
        } else {
            const hidden = new Set(widget.settings.monitorDisplay.numericHiddenChannels);
            if (visible) hidden.delete(index); else hidden.add(index);
            widget.settings.monitorDisplay.numericHiddenChannels = [...hidden].sort((a, b) => a - b);
            this.displayView.elements.numericHiddenChannels.value = JSON.stringify([...hidden]);
            widget.view.setDisplayOptions(widget.settings.monitorDisplay);
        }
        this.onChange({ widget, shownChannels });
    }

    setChannelColor(index, color, capture = this.service) {
        const channel = this.getChannelRegistry(capture).get(index + 1);
        const linked = channel && this.getLinkedChannel(capture, channel);
        const counterpart = linked && this.getChannelRegistry(linked.capture).get(linked.key);
        this.applyChannelColor(index, color, capture);
        if (counterpart) this.applyChannelColor(counterpart.number - 1, color, linked.capture);
        this.onChange();
    }

    applyChannelColor(index, color, capture) {
        const { channelColors } = this.globalsFor(capture);
        channelColors[index] = color;
        // Keep colors at intervening indices valid for imported/saved arrays.
        for (let i = 0; i < channelColors.length; i++) channelColors[i] ??= this.channelColor(i, channelColors);
        for (const widget of this.widgets.values()) if (widget.capture === capture) {
            if (widget.type === 'wave') {
                widget.view.setChannelColor(index, color); widget.settings[this._channelSettingsKey(widget)] = widget.view.getChannelMeta();
            } else if (widget.type === 'byte') {
                widget.view.channelColors = Array.from({ length: capture.numericSource.frames.channelCount }, (_, i) => this.channelColor(i, channelColors));
                widget.view.invalidateData();
            } else if (widget.type === 'xy' || widget.type === 'wavelet') widget.view.invalidateLabels();
        }
        if (this.active?.capture === capture) this.channelView.setChannelColor(index, color);
        this.onChannelMetadataChange(index, { color }, capture);
    }

    validateChannelDefinition(definition, capture = this.service) {
        const local = this.channelGlobals(capture);
        const definitions = local.channelDefinitions.filter(value => value.number !== definition.number).concat(definition);
        return new SerialPlotter.ChannelOperations(Number(local.channelsCount), definitions, { names: local.channelNames, symbolVersion: 2 });
    }

    updateChannelDefinition(definition, { reapply = false } = {}, capture = this.service) {
        const local = this.channelGlobals(capture);
        definition = this.validateChannelDefinition(definition, capture).definitions.find(entry => entry.number === definition.number);
        const definitions = local.channelDefinitions.filter(value => value.number !== definition.number).concat({ ...definition })
            .sort((a, b) => a.number - b.number);
        const ready = capture.updateChannelDefinitions(definitions, {
            rebuild: local.rebuildHistory, reapply: reapply ? [definition.number] : []
        });
        local.channelDefinitions = definitions;
        this._channelsChanged(capture);
        return ready;
    }

    addChannel(type, capture = this.service) {
        const local = this.channelGlobals(capture);
        let number = Number(local.channelsCount);
        for (const definition of local.channelDefinitions) number = Math.max(number, definition.number);
        number++;
        if (number > 65535) throw new Error('通道总数不能超过 65535');
        const definition = { id: `channel-${Date.now()}-${this.channelSequence = (this.channelSequence ?? 0) + 1}`, number, type, expression: type === 'constant' ? '[0]=1' : type === 'system' ? 'X[0]' : 'CH00001' };
        if (type === 'system') definition.initial = '';
        if (this.active?.capture === capture) this.channelView.expanded.add(number);
        this.updateChannelDefinition(definition, {}, capture).catch(error => this._showError(error.message));
        return number;
    }

    removeChannel(number, capture = this.service) {
        const local = this.channelGlobals(capture);
        if (!local.channelDefinitions.some(value => value.number === number)) return;
        const remaining = local.channelDefinitions.filter(value => value.number !== number);
        // Reject references to the deleted channel before shifted IDs can hide them.
        new SerialPlotter.ChannelOperations(Number(local.channelsCount), remaining, { names: local.channelNames, symbolVersion: 2 });
        const oldCount = capture.numericSource.frames.channelCount;
        const numberMap = new Map(Array.from({ length: oldCount }, (_, index) => index + 1)
            .filter(value => value !== number).map(value => [value, value > number ? value - 1 : value]));
        return this._remapChannels(remaining, numberMap, capture);
    }

    moveChannel(from, to, capture = this.service) {
        const local = this.channelGlobals(capture);
        const order = local.channelDefinitions.map(definition => definition.number).sort((a, b) => a - b);
        const first = order.indexOf(from), last = order.indexOf(to);
        if (first < 0 || last < 0) throw new Error('只能调整用户新增通道的顺序，原始数据通道固定');
        if (first === last) return Promise.resolve();
        const positions = [...order];
        order.splice(first, 1); order.splice(last, 0, from);
        const numberMap = new Map(Array.from({ length: capture.numericSource.frames.channelCount }, (_, index) => [index + 1, index + 1]));
        order.forEach((number, index) => numberMap.set(number, positions[index]));
        return this._remapChannels(local.channelDefinitions, numberMap, capture);
    }

    _remapChannels(previousDefinitions, numberMap, capture) {
        const rawCount = Number(this.channelGlobals(capture).channelsCount);
        return this._applyChannelRemap(this._prepareChannelRemap(previousDefinitions, numberMap, rawCount, capture));
    }

    _prepareChannelRemap(previousDefinitions, numberMap, rawCount, capture) {
        const local = this.channelGlobals(capture), oldRegistry = this.getChannelRegistry(capture);
        const definitions = previousDefinitions.map(definition => ({ ...definition, number: numberMap.get(definition.number),
            expression: SerialPlotter.renumberChannelExpression(definition.type === 'formula'
                ? oldRegistry.canonicalizeExpression(definition.expression) : definition.expression, numberMap)
        })).sort((a, b) => a.number - b.number);
        const count = definitions.reduce((max, definition) => Math.max(max, definition.number), rawCount);
        const noSavedColors = [];
        const channelNames = Array.from({ length: count }, (_, index) => SerialPlotter.formatChannelId(index));
        const channelColors = Array.from({ length: count }, (_, index) => this.channelColor(index, noSavedColors));
        const channelRecords = [];
        for (const entry of oldRegistry.toJSON()) {
            if (!numberMap.has(entry.number)) continue;
            const number = numberMap.get(entry.number);
            const name = SerialPlotter.parseChannelId(entry.name) === entry.number
                ? SerialPlotter.formatChannelId(number - 1) : entry.name;
            channelNames[number - 1] = name;
            channelColors[number - 1] = this.channelColor(entry.number - 1, local.channelColors);
            channelRecords.push({ ...entry, number, name });
        }
        const previous = local.channelDefinitions;
        const globals = { ...local, channelsCount: String(rawCount),
            channelDefinitions: definitions, channelNames, channelColors, channelRecords };
        new SerialPlotter.ChannelOperations(rawCount, definitions, { names: channelNames, symbolVersion: 2 });
        return { globals, numberMap, previous, previousRawCount: local.channelsCount, capture };
    }

    commitChannelRemap({ globals, numberMap, previous, previousRawCount, capture = this.service }) {
        const local = this.channelGlobals(capture);
        if (local.channelsCount !== previousRawCount || local.channelDefinitions !== previous)
            throw new Error('通道目录已变化，请重新应用设置');
        this.onBeforeChannelRenumber(numberMap, capture);
        const indices = values => values.filter(index => numberMap.has(index + 1)).map(index => numberMap.get(index + 1) - 1);
        const reorder = values => {
            const result = [];
            values.forEach((value, index) => {
                if (numberMap.has(index + 1)) result[numberMap.get(index + 1) - 1] = value;
            });
            return result;
        };
        const { channelNames, channelColors } = globals;
        Object.assign(local, { channelsCount: globals.channelsCount, channelDefinitions: globals.channelDefinitions,
            channelNames, channelColors, channelRecords: globals.channelRecords });
        for (const widget of [...this.widgets.values(), ...this.getInactiveWidgets()]) {
            if ((widget.capture ?? this.captureFor(widget.settings.connectionSource)) !== capture) continue;
            if (widget.type === 'wave') for (const key of ['channels', 'responseChannels'])
                widget.settings[key] = Array.from(reorder(widget.settings[key]), (channel, index) => ({ visible: false, ...channel,
                    index, name: channelNames[index], color: channelColors[index] }));
            else if (widget.type === 'pose') widget.settings = { ...SerialPlotter.PoseConfig.remapBindings(widget.settings, numberMap), engineSource: widget.settings.engineSource ?? null, connectionSource: widget.settings.connectionSource };
            else if (this._isAnalysis(widget.type)) {
                const remap = index => index !== null && numberMap.has(index + 1) ? numberMap.get(index + 1) - 1 : null;
                if (widget.type !== 'xy') widget.settings.channel = remap(widget.settings.channel);
                else widget.settings.pairs = widget.settings.pairs.map(pair => ({ ...pair, x: remap(pair.x), y: remap(pair.y) }));
            } else widget.settings.monitorDisplay.numericHiddenChannels = indices(widget.settings.monitorDisplay.numericHiddenChannels);
            for (const profile of Object.values(widget.settings.exportSettings?.formats ?? {}))
                if (profile.channelIndices !== null) profile.channelIndices = indices(profile.channelIndices);
        }
        if (this.active?.capture !== capture) return;
        this.channelView.expanded = new Set([...this.channelView.expanded].filter(value => numberMap.has(value)).map(value => numberMap.get(value)));
        this.channelView.drafts = new Map([...this.channelView.drafts].filter(([value]) => numberMap.has(value))
            .map(([value, draft]) => [numberMap.get(value), { ...draft, number: numberMap.get(value),
                expression: SerialPlotter.renumberChannelExpression(draft.expression, numberMap) }]));
    }

    _applyChannelRemap(plan) {
        this.commitChannelRemap(plan);
        const ready = plan.capture.updateChannelDefinitions(plan.globals.channelDefinitions, { rebuild: false, numberMap: plan.numberMap });
        this._channelsChanged(plan.capture);
        return ready.catch(error => this._showError(error.message));
    }

    _channelsChanged(capture) {
        // History replay may still expose the previous frame shape. Bind against the new rules.
        const local = this.channelGlobals(capture);
        capture.channelNames = local.channelNames;
        const originalCount = Number(local.channelsCount);
        const engine = new SerialPlotter.ChannelOperations(originalCount, local.channelDefinitions, { names: local.channelNames, symbolVersion: 2 });
        const isScalar = index => index < originalCount || engine.entries.get(index + 1)?.definition.type === 'formula';
        for (const widget of this.widgets.values()) if (widget.capture === capture) {
            if (widget.type === 'pose') {
                for (const group of [widget.settings.bindings, widget.settings.overlay.bindings]) for (const key of Object.keys(group))
                    group[key] = group[key].map(index => index !== null && !isScalar(index) ? null : index);
                this.applySettings(widget);
            } else if (this._supportsWorkspace(widget.type)) this.applySettings(widget);
            else {
                widget.view.channelColors = Array.from({ length: capture.numericSource.frames.channelCount }, (_, index) => this.channelColor(index, local.channelColors));
                widget.view.setDisplayOptions(widget.settings.monitorDisplay);
                widget.view.invalidateData();
            }
        }
        if (this.active?.capture === capture) this.activate(this.activeId);
        this.onRulesChange(); this.onChange();
    }

    setChannelName(index, name, capture = this.service) {
        this.setChannelNames(capture, [[index + 1, name]]);
    }

    _channelNameGroups(capture, edits) {
        const groups = new Map(), registry = this.getChannelRegistry(capture);
        const add = (target, targetKey, key, name) => {
            if (!groups.has(target)) groups.set(target, new Map());
            groups.get(target).set(targetKey, { key, name });
        };
        for (const [key, name] of edits) {
            const channel = registry.get(key);
            if (!channel) throw new Error('通道已变更，请重新编辑名称');
            if (channel.name === name) continue;
            add(capture, channel.id, key, name);
            const linked = this.getLinkedChannel(capture, channel);
            if (linked) add(linked.capture, linked.key, key, name);
        }
        return groups;
    }

    checkChannelNames(capture, edits) {
        const errors = new Map();
        for (const [target, changes] of this._channelNameGroups(capture, edits)) {
            const updates = [...changes].map(([key, { name }]) => [key, name]);
            const result = this.getChannelRegistry(target).checkNameUpdates(updates);
            const label = target === this.getWorkspaceCapture() ? '全局通道' : '来源通道';
            for (const [targetKey, message] of result.errors) {
                const { key } = changes.get(targetKey);
                if (!errors.has(key)) errors.set(key, label + ' · ' + message);
            }
        }
        return errors;
    }

    prepareChannelNames(capture, edits) {
        const groups = this._channelNameGroups(capture, edits);
        return [...groups].map(([target, updates]) => {
            const current = this.getChannelRegistry(target);
            const preview = new SerialPlotter.ChannelRegistry({ rawCount: current.rawCount,
                definitions: current.getDefinitions(), channels: current.toJSON() });
            try { return { capture: target, registry: preview, channels: preview.renameMany([...updates].map(([key, { name }]) => [key, name])) }; }
            catch (error) {
                const label = target === this.getWorkspaceCapture() ? '全局通道' : '来源通道';
                throw new Error(label + ' · ' + error.message);
            }
        });
    }

    setChannelNames(capture, edits) {
        const plans = this.prepareChannelNames(capture, edits);
        for (const { capture, registry } of plans) {
            const local = this.channelGlobals(capture);
            local.channelDefinitions = registry.getDefinitions();
            local.channelNames = registry.getNames(); local.channelRecords = registry.toJSON();
            for (let i = 0; i < local.channelNames.length; i++) local.channelNames[i] ??= SerialPlotter.formatChannelId(i);
            capture.channelNames = local.channelNames;
            capture.channelDefinitions = local.channelDefinitions;
            for (const source of capture.sources ?? [capture.numericSource]) if (source.kind === 'numeric') {
                source.frames.channelNames = local.channelNames; source.frames.names = local.channelNames;
            }
        }
        for (const { capture, channels } of plans)
            for (const { number, name } of channels) this.refreshChannelName(number - 1, name, capture);
        if (plans.length) this.onChange();
    }

    refreshChannelName(index, name, capture) {
        for (const widget of this.widgets.values()) if (widget.capture === capture) {
            if (widget.type === 'wave') {
                widget.view.setChannelName(index, name);
                widget.settings[this._channelSettingsKey(widget)] = widget.view.getChannelMeta();
            } else if (this._isAnalysis(widget.type)) widget.view.invalidateLabels();
        }
        if (this.active?.capture === capture) {
            this.displayView.setChannels(this.channelMeta(), { render: false });
            this.channelView.setChannelName(index, name);
            if (this.active.type === 'pose' || this._isAnalysis(this.active.type)) this._renderChannels(this.active);
        }
        this.onChannelMetadataChange(index, { name }, capture);
    }

    syncGlobals() {
        this.element('plot-window-points').value = this.active?.type === 'wave' &&
            this.active.settings.plotContent === 'response' && this.active.settings.plotViewMode === 'time'
            ? this.active.settings.plotResponseTimePoints : this.globals.plotWindowSeconds;
        this.element('plot-compute-window-points').value = String(this.active?.settings.computeWindowPoints ?? 0);
        // Numeric controls are an explicit-apply global draft; selecting widgets cannot overwrite it.
    }

    syncByteRecordRule() {
        if (this.active?.type !== 'byte') return;
        const { kind, format } = this.active.source;
        let rule;
        if (kind === 'raw') {
            const limit = format.maxRawFrameBytes + ' B';
            const delimiter = { cr: '\\r', lf: '\\n', crlf: '\\r\\n', lfcr: '\\n\\r' }[format.textBoundary];
            if (delimiter) rule = '按 ' + delimiter + ' 分段 · 上限 ' + limit;
            else {
                const prefix = format.arrayFraming ? '数组帧优先' : format.protocolFraming ? '自定义帧优先'
                    : format.basicIdle ? '仅基本空闲断帧' : '原始记录';
                const timeout = Number((format.idleGapSeconds * 1000).toPrecision(12));
                const finish = timeout ? '空闲 ' + timeout + ' ms 或达到 ' + limit + ' 时收尾' : '达到 ' + limit + ' 时收尾（空闲计时已关闭）';
                const unmatched = format.arrayFraming || format.protocolFraming ? '未匹配字节在' : '在';
                rule = prefix + ' · ' + unmatched + finish;
            }
        } else rule = kind === 'protocol' ? '按当前协议显示解析结果' : '按当前数组规则显示解析结果';
        this.element('monitor-record-rule').textContent = rule;
    }

    updateTextRules(rules) {
        const candidate = { ...this.globals, ...rules };
        SerialPlotter.validateConfig(candidate);
        if (candidate.textEncoding === this.globals.textEncoding && candidate.textBoundary === this.globals.textBoundary) return;
        Object.assign(this.globals, rules);
        for (const widget of this.widgets.values()) if (widget.type === 'byte') {
            Object.assign(widget.settings, rules);
            if (widget.settings.captureMode === 'text') {
                this._bindCapture(widget, widget.capture);
                this._whenReady(widget);
            }
            this.applySettings(widget);
        }
        this.onRulesChange(); this.onChange();
    }

    _saveInspectorScroll() {
        const tab = this.inspectorTab;
        if (!tab || this.inspectorClosed || tab.panel.hidden || !this.widgets.has(tab.widget.id)) return;
        tab.widget.inspectorScroll ??= new Map();
        tab.widget.inspectorScroll.set(tab.panel.id, tab.panel.scrollTop);
    }

    _restoreInspectorScroll() {
        const tab = this.inspectorTab;
        if (!tab || this.inspectorClosed || tab.panel.hidden) return;
        tab.panel.scrollTop = tab.widget.inspectorScroll?.get(tab.panel.id) ?? 0;
    }

    _preserveInspectorScroll(draw) {
        this._saveInspectorScroll();
        draw();
        this._restoreInspectorScroll();
    }

    setInspectorOpen(open) {
        if (!open) this._saveInspectorScroll();
        this.inspectorClosed = !open;
        if (open) this._restoreInspectorScroll();
    }

    selectTab(tab) {
        const widget = this.active;
        if (!widget) return;
        const wave = widget.type === 'wave';
        const valid = new Set(this._isAnalysis(widget.type) ? ['tab-analysis-display', 'tab-analysis-channels']
            : widget.type === 'pose' ? ['tab-pose-display', 'tab-pose-channels'] : wave ? ['tab-waveform-config', 'tab-waveform-channels']
            : ['tab-monitor-config', ...(widget.settings.captureMode === 'engine' && ['numeric', 'protocol'].includes(widget.source.kind) ? ['tab-monitor-channels'] : [])]);
        valid.add('tab-widget-export');
        if (!valid.has(tab)) tab = valid.values().next().value;
        this._saveInspectorScroll();
        if (tab !== 'tab-pose-channels') this.poseConfigView.closePickers();
        if (tab !== 'tab-analysis-channels') SerialPlotter.AnalysisInspector.closePickers(this.element('tab-analysis-display'));
        widget.lastTab = tab;
        for (const button of this.element('monitor-settings-tabs').querySelectorAll('.tab-btn')) {
            const selected = button.dataset.tab === tab;
            button.hidden = !valid.has(button.dataset.tab);
            button.classList.toggle('active', selected);
            const panel = this.element(button.dataset.tab);
            panel.hidden = !selected;
            panel.classList.toggle('active', selected);
        }
        this.inspectorTab = { widget, panel: this.element(tab) };
        this._restoreInspectorScroll();
    }

    _bindYBounds(widget) {
        const suffix = this._ySuffix(widget.settings);
        for (const [key, id] of [['plotYScaleMode', 'plot-y-scale-mode'], ['plotYMin', 'plot-y-min'], ['plotYMax', 'plot-y-max']])
            this.element(id).value = widget.settings[key + suffix];
    }

    _syncSections(widget) {
        const s = widget.settings;
        if (widget.type !== 'wave' && widget.type !== 'byte') return;
        this.element('plot-response-status').textContent = widget.responseStatus ?? '';
        this.element('plot-response-status').hidden = !widget.responseStatus;
        const response = s.plotContent === 'response', phase = s.plotViewMode === 'phase', db = this._magnitudeUnit(s) === 'db';
        this.element('wrap-response-options').hidden = !response;
        const workspaceSamples = !response && s.connectionSource === 'workspace';
        this.element('plot-workspace-sampling-hint').hidden = !workspaceSamples;
        this.element('plot-recovered-markers-hint').hidden = !workspaceSamples || s.plotViewMode !== 'time' || s.plotTraceMode === 'line';
        this.element('wrap-fft-window').hidden = response;
        this.element('wrap-magnitude-scale').hidden = s.plotViewMode !== 'frequency';
        this.element('plot-freq-y-scale').value = db ? `db${s.plotDbFactor}` : `amplitude-${s.plotFreqYScale}`;
        this.element('plot-freq-x-scale').value = `${s.plotFreqXUnit}-${s.plotFreqXScale}`;
        this.element('plot-horizontal-settings').hidden = response && s.plotViewMode === 'time';
        for (const axis of ['x', 'y']) {
            const decimal = s[axis + 'PrecisionMode'] === 'decimal';
            this.element('plot-' + axis + '-significant-digits').parentElement.hidden = decimal;
            this.element('plot-' + axis + '-decimal-places').parentElement.hidden = !decimal;
        }
        this.element('plot-spectrum-settings').hidden = response || s.plotViewMode === 'time';
        this.element('wrap-plot-fft-overlap').hidden = response || s.plotViewMode === 'time' || !s.plotFftStepEnabled;
        if (widget.type === 'wave') this.element('plot-fft-overlap-slider').value = s.plotFftOverlap;
        this.element('wrap-phase-options').hidden = !phase;
        this.element('wrap-phase-unit').hidden = !phase;
        this.element('wrap-plot-time-axis').style.display = s.plotViewMode === 'time' && !response ? '' : 'none';
        this.element('wrap-plot-frequency-axis').style.display = s.plotViewMode !== 'time' ? '' : 'none';
        this.element('wrap-fft-remove-dc').style.display = s.plotViewMode !== 'time' && !response ? '' : 'none';
        this.element('wrap-plot-y-bounds').style.display = this.element('plot-y-scale-mode').value === 'manual' ? '' : 'none';
        this.element('frame-hex-settings').hidden = s.captureMode !== 'hex';
        this.element('frame-text-boundary-settings').hidden = s.captureMode !== 'text';
        this.element('frame-raw-settings').hidden = s.captureMode !== 'text';
        this.syncByteRecordRule();
        this.element('frame-text-settings').hidden = s.captureMode !== 'text';
        const independent = response && s.plotViewMode === 'time';
        const input = this.element('plot-window-points');
        input.min = independent ? '2' : '0';
        input.max = independent ? String(SerialPlotter.Limits.maxPlotWindowPoints) : '';
        input.step = independent ? '1' : 'any';
        const pointsLabel = this.element('plot-window-label');
        pointsLabel.textContent = independent ? '时域采样点数（当前控件）' : '呈现窗口时长（s） ';
        this.element('plot-compute-window-control').hidden = s.plotViewMode === 'time';
        this.element('plot-compute-window-hint').textContent = response
            ? '0 表示跟随呈现窗口。用于系统响应频谱。'
            : '0 表示跟随呈现窗口。用于 FFT 和统计。';
        if (!independent) {
            const scope = this.document.createElement('span'); scope.className = 'scope-badge'; scope.textContent = '全局共用';
            pointsLabel.append(scope);
        }
        this._setWindowStatus(independent || widget.type !== 'wave' ? '' : this.samplingWindow(widget).text);
    }

    _commitTitle() {
        const widget = this.active;
        if (!widget || this.binding) return;
        const field = this.element('widget-title'), title = field.value.trim();
        if (!title) { field.value = widget.title; return; }
        if (title === widget.title) return;
        widget.title = title;
        const heading = widget.handle.querySelector('span');
        heading.title = heading.textContent = title;
        this.element('active-monitor-caption').textContent = title;
        const entry = this.workspace.entries.get(widget.id);
        if (entry) { entry.title = title; entry.handle.setAttribute('aria-label', `${title}: arrow keys move, Shift + arrows resize, Delete removes`); }
        this.onChange();
    }

    _bindInspector() {
        const bindSetting = (id, apply) => SerialPlotter.bindSettingField(this.element(id), apply, this._listen.bind(this));
        this._listen(this.element('widget-connection-source'), 'change', () => {
            const widget = this.active;
            if (!widget || this.binding) return;
            const id = this.element('widget-connection-source').value, capture = this.captureFor(id);
            if (!capture || widget.capture === capture || id === 'workspace' && !this._supportsWorkspace(widget.type)) return;
            try {
                widget.settings = SerialPlotter.WidgetConfig.normalizeWidgetSettings(widget.type,
                    { ...widget.settings, connectionSource: id, engineSource: null }, this.globalsFor(capture));
                this._bindCapture(widget, capture); this.applySettings(widget); this._whenReady(widget);
                this.activate(widget.id); this.onRulesChange(); this.onChange(); this._showError('');
            } catch (error) { this._showError(error.message); }
        });
        this._listen(this.element('widget-engine-source'), 'change', () => {
            if (!this.active || this.binding) return;
            this.active.settings.engineSource = this.element('widget-engine-source').value;
            this.rebindEngineSources(this.active.capture);
        });
        bindSetting('plot-window-points', () => {
            try { this._applyWindowField(this.element('plot-window-points').value); this._showError(''); }
            catch (error) { this._showError(error.message); }
        });
        bindSetting('plot-compute-window-points', () => {
            const widget = this.active;
            if (widget?.type !== 'wave' || this.binding) return;
            const field = this.element('plot-compute-window-points');
            try {
                const count = SerialPlotter.parseComputeWindowPoints(field.value);
                if (count !== widget.settings.computeWindowPoints) {
                    widget.settings.computeWindowPoints = count;
                    this.applySettings(widget); this.onChange();
                }
                field.value = String(count);
                this._showError('');
            } catch (error) { this._showError(error.message); }
        });
        const overlapSlider = this.element('plot-fft-overlap-slider'), overlapInput = this.element('plot-fft-overlap');
        this._listen(overlapSlider, 'input', () => { overlapInput.value = overlapSlider.value; });
        this._listen(overlapSlider, 'change', () => {
            overlapInput.value = overlapSlider.value;
            overlapInput.dispatchEvent(new Event('change'));
        });
        this._listen(overlapInput, 'input', () => {
            const value = Number(overlapInput.value);
            if (overlapInput.value.trim() && Number.isInteger(value) && value >= 0 && value <= SerialPlotter.Limits.maxFftOverlap)
                overlapSlider.value = value;
        });
        for (const kind of ['wave', 'byte']) this._listen(this.element(`channel-category-${kind}`), 'change', () => {
            if (!this.active) return;
            this.active.channelCategory = this.element(`channel-category-${kind}`).value;
            this._renderChannels(this.active);
        });
        for (const kind of ['wave', 'byte']) {
            const input = this.element(`channel-search-${kind}`);
            let composing = false;
            const search = () => {
                if (this.channelSearchText === input.value) return;
                this.channelSearchText = input.value;
                if (this.active) this._renderChannels(this.active);
            };
            this._listen(input, 'compositionstart', () => { composing = true; });
            this._listen(input, 'compositionend', () => { composing = false; search(); });
            this._listen(input, 'input', event => { if (!composing && !event.isComposing) search(); });
            this._listen(input, 'change', () => { if (!composing) search(); });
            this._listen(input, 'keydown', event => {
                if (composing || event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
                event.preventDefault();
                this.channelView.locateFirst(this.element(kind === 'wave' ? 'channel-config-list' : 'monitor-channel-list'));
            });
        }
        for (const button of this.element('monitor-settings-tabs').querySelectorAll('.tab-btn'))
            this._listen(button, 'click', () => this.selectTab(button.dataset.tab));
        this._listen(this.element('widget-title'), 'change', () => this._commitTitle());
        this._listen(this.element('widget-title'), 'blur', () => this._commitTitle());
        SerialPlotter.bindAutoApply(this.element('widget-title'), () => this._commitTitle(), this._listen.bind(this));
        this._listen(this.element('widget-title-tools'), 'pointerleave', () => this._commitTitle());
        this._listen(this.element('widget-delete'), 'click', () => { if (this.active) this.requestRemove(this.activeId); });
        for (const [key, id] of Object.entries(this.fieldIds)) bindSetting(id, () => {
            const widget = this.active;
            if (!widget || !['byte', 'wave'].includes(widget.type) || this.binding) return;
            const field = this.element(id);
            if (key === 'plotTimeXUnit' && field.disabled) return;
            const candidate = { ...widget.settings, [key]: field.type === 'checkbox' ? field.checked : field.value };
            if (key === 'plotTimeXUnit') candidate.plotTimeXUnitExplicit = true;
            try {
                if (widget.type === 'byte' && ['textEncoding', 'textBoundary'].includes(key)) {
                    this.updateTextRules({ [key]: field.value });
                    this.activate(widget.id); this._showError(''); return;
                }
                // Combined axis choices map back to the existing configuration fields.
                if (key === 'plotFreqYScale') {
                    if (!['amplitude-linear', 'amplitude-log', 'db10', 'db20'].includes(field.value))
                        throw new Error('纵轴刻度无效');
                    const amplitude = field.value.startsWith('amplitude-');
                    candidate.plotMagnitudeUnit = amplitude ? 'amplitude' : 'db';
                    candidate.plotFreqYScale = amplitude ? field.value.slice(10) : widget.settings.plotFreqYScale;
                    if (!amplitude) candidate.plotDbFactor = field.value.slice(2);
                }
                if (key === 'plotFreqXScale') {
                    if (!['bins-linear', 'bins-log', 'hz-linear', 'hz-log'].includes(field.value))
                        throw new Error('横轴刻度无效');
                    [candidate.plotFreqXUnit, candidate.plotFreqXScale] = field.value.split('-');
                }
                if (key === 'plotPhaseUnit' && candidate.plotPhaseUnit !== widget.settings.plotPhaseUnit) {
                    const factor = candidate.plotPhaseUnit === 'radians' ? Math.PI / 180 : 180 / Math.PI;
                    candidate.plotYMinPhase = String(Number(candidate.plotYMinPhase) * factor);
                    candidate.plotYMaxPhase = String(Number(candidate.plotYMaxPhase) * factor);
                    for (const viewportKey of ['viewport', 'responseViewport']) {
                        const viewport = candidate[viewportKey], zoom = viewport?.phase?.yZoom;
                        if (!zoom) continue;
                        candidate[viewportKey] = { ...viewport, phase: { ...viewport.phase,
                            yZoom: { ...zoom, min: zoom.min * factor, max: zoom.max * factor,
                                ...(zoom.base ? { base: { ...zoom.base,
                                    min: zoom.base.min * factor, max: zoom.base.max * factor } } : {}) } } };
                    }
                }
                const next = SerialPlotter.WidgetConfig.normalizeWidgetSettings(widget.type, candidate, this.globalsFor(widget.capture));
                const ruleChanged = widget.type === 'byte' && (key === 'captureMode' || key === 'hexBoundary' && next.captureMode === 'hex');
                widget.settings = next;
                if (key === 'plotPhaseUnit' && widget.pendingViewport)
                    widget.pendingViewport = next[next.plotContent === 'response' ? 'responseViewport' : 'viewport'];
                if (ruleChanged) {
                    this._bindCapture(widget, widget.capture);
                    this._whenReady(widget);
                    this.onRulesChange(widget);
                }
                this.applySettings(widget);
                if (key === 'plotContent') this.onRulesChange(widget);
                this.activate(widget.id);
                this.onChange(); this._showError('');
            } catch (error) { this._showError(error.message); }
        });
        for (const id of ['plot-y-scale-mode', 'plot-y-min', 'plot-y-max']) bindSetting(id, () => {
            const widget = this.active;
            if (widget?.type !== 'wave') return;
            const suffix = this._ySuffix(widget.settings);
            const candidate = { ...widget.settings, [`plotYScaleMode${suffix}`]: this.element('plot-y-scale-mode').value,
                [`plotYMin${suffix}`]: this.element('plot-y-min').value, [`plotYMax${suffix}`]: this.element('plot-y-max').value };
            try {
                widget.settings = SerialPlotter.WidgetConfig.normalizeWidgetSettings('wave', candidate, this.globalsFor(widget.capture));
                this.applySettings(widget); this._syncSections(widget); this.onChange(); this._showError('');
            } catch (error) { this._showError(error.message); }
        });
        for (const [id, visible] of [['btn-channels-all-on', true], ['btn-channels-all-off', false]])
            this._listen(this.element(id), 'click', () => {
                const widget = this.active;
                if (widget?.type !== 'wave') return;
                const shownChannels = [];
                widget.view.setChannelSettings(widget.view.getChannelMeta().map((channel, index) => {
                    const show = visible && widget.view.frames.isSignal(index);
                    if (show && !channel.visible) shownChannels.push(index);
                    return { ...channel, visible: show };
                }));
                widget.settings[this._channelSettingsKey(widget)] = widget.view.getChannelMeta();
                this._renderChannels(widget); this.onChange({ widget, shownChannels });
            });
    }

    _renderChannels(widget) {
        this._clearProtocolFields();
        if (this._isAnalysis(widget.type)) {
            const channels = this.channelMeta(widget).filter(entry => entry.signal);
            const { points, text } = this.samplingWindow(widget);
            SerialPlotter.AnalysisInspector.render(this.document, widget, this.element('tab-analysis-display'),
                this.element('tab-analysis-channels'), channels, (next, shownChannels) => {
                    if (this.active !== widget) return;
                    widget.settings = { ...widget.settings, ...next };
                    this.applySettings(widget);
                    this.onChange({ widget, shownChannels });
                }, { windowPoints: points, windowSeconds: this.globals.plotWindowSeconds, windowStatus: text,
                    setWindowSeconds: value => this.setPlotWindowSeconds(value),
                    preserveScroll: draw => this._preserveInspectorScroll(draw) });
            return;
        }
        if (widget.type === 'pose') { this.poseConfigView.render(widget); return; }
        this.channelView.showError(widget, '');
        if (widget.type === 'byte') this.element('channel-filters-byte').hidden = widget.source.kind === 'protocol';
        if (widget.type === 'byte' && widget.source.kind === 'protocol') { this._renderProtocolFields(widget); return; }
        const category = widget.channelCategory ?? 'all', restricted = category !== 'all';
        for (const kind of ['wave', 'byte']) this.element(`channel-search-${kind}`).value = this.channelSearchText;
        this.element(`channel-category-${widget.type}`).value = category;
        if (widget.type === 'wave') this.channelView.render(this.element('channel-config-list'), widget);
        else if (widget.settings.captureMode === 'engine') this.channelView.render(this.element('monitor-channel-list'), widget);
    }

    _renderProtocolFields(widget) {
        const host = this.element('monitor-channel-list'); this.channelView.clear(host);
        const { ChannelPages, parseProtocolFieldPaths, appendProtocolFieldPath, bindProtocolFieldPathPicker } = SerialPlotter;
        const source = widget.source, cleanups = [];
        const label = this.document.createElement('label'); label.className = 'input-group';
        label.textContent = '显示字段路径（每行一个，空白表示全部；结构路径包含全部子字段，Shift+Enter 换行）';
        const row = this.document.createElement('div'); row.className = 'row';
        const entry = this.document.createElement('div'); entry.className = 'input-group';
        const input = this.document.createElement('textarea'); input.rows = 4; input.value = (widget.settings.protocolFieldPaths ?? []).join('\n');
        input.id = 'monitor-display-protocol-path'; label.setAttribute('for', input.id);
        input.setAttribute('aria-label', '显示结构化字段'); entry.append(input);
        const pickerHost = this.document.createElement('div'); pickerHost.style.alignSelf = 'flex-start';
        const choice = this.document.createElement('input'); choice.type = 'hidden'; choice.id = 'monitor-display-protocol-picker';
        pickerHost.append(choice);
        row.append(entry, pickerHost);
        const picker = new ChannelPages.PathChoice(this.document, choice, { filterId: 'monitor-display-protocol-picker-filter',
            filterLabel: '筛选显示字段路径', placeholder: '字段路径', empty: '最近记录暂无匹配字段',
            pathFor: ([path]) => ChannelPages.fieldPathParts(path) });
        picker.trigger.setAttribute('aria-label', '添加显示字段路径');
        picker.popup.setAttribute('aria-label', '选择显示字段路径');
        const hint = this.document.createElement('p'); hint.className = 'hint-text';
        hint.textContent = '收到消息后可从最近记录选择字段路径。未选择数值映射的字段仍可显示和导出。';
        const currentSource = () => this.active === widget && widget.source === source && !widget.disposed && !source.rebuilding ? source : null;
        const apply = () => {
            if (this.active !== widget || widget.source !== source) return;
            const paths = parseProtocolFieldPaths(input.value);
            const next = paths.length ? [...new Set(paths)] : null;
            if (JSON.stringify(next) === JSON.stringify(widget.settings.protocolFieldPaths ?? null)) return;
            widget.settings.protocolFieldPaths = next;
            widget.view.setProtocolOptions({ fieldPaths: widget.settings.protocolFieldPaths }); this.onChange();
        };
        SerialPlotter.bindAutoApply(entry, apply, (element, event, callback) => this._listen(element, event, callback, cleanups));
        const binding = bindProtocolFieldPathPicker(picker, currentSource, path => {
            input.value = appendProtocolFieldPath(input.value, path, '\n'); apply();
        });
        cleanups.push(binding.dispose);
        host.append(label, row, hint);
        cleanups.push(() => { label.remove(); row.remove(); hint.remove(); });
        this.protocolFieldCleanups = cleanups;
    }

    _clearProtocolFields() {
        for (const cleanup of this.protocolFieldCleanups ?? []) cleanup();
        this.protocolFieldCleanups = null;
    }

    _channelSettingsKey(widget) { return widget.settings.plotContent === 'response' ? 'responseChannels' : 'channels'; }
    _magnitudeUnit(settings) { return settings.plotMagnitudeUnit === 'auto'
        ? settings.plotContent === 'response' ? 'db' : 'amplitude' : settings.plotMagnitudeUnit; }
    _ySuffix(settings) { return settings.plotViewMode === 'time' ? 'Time' : settings.plotViewMode === 'phase' ? 'Phase'
        : this._magnitudeUnit(settings) === 'db' ? 'Db' : 'Freq'; }

    _showError(message) { const field = this.element('format-apply-status'); field.textContent = message; field.hidden = !message; }

    _renderWaveStats(widget, data) {
        const refs = widget.refs, view = widget.view;
        refs['plot-info-row'].hidden = !data;
        if (!data) return;
        const frequencyUnit = view.freqXUnit === 'bins' ? 'Bin' : 'Hz';
        const periodUnit = view.timeXUnit === 's' ? 's' : 'Sample';
        const rate = view.frequencySampleRate;
        const number = (value, axis = 'y') => {
            if (!Number.isFinite(value)) return '--';
            const format = view.axisNumberFormats[axis];
            return SerialPlotter.customAxisNumberFormat(format) ? SerialPlotter.formatAxisValue(value, format) : value.toPrecision(6);
        };
        const entries = [['通道:', data.channelLabel], ['最大值:', number(data.max)], ['最小值:', number(data.min)],
            ['峰峰值:', number(data.pp)], ['均值:', number(data.mean)], ['标准差:', number(data.stdDev)],
            ['主频:', `${number(frequencyUnit === 'Bin' ? data.dominantBin : rate > 0 ? data.freq * rate : NaN, 'x')} ${frequencyUnit}`],
            ['主周期:', `${number(periodUnit === 'Sample' ? data.period : rate > 0 ? data.period / rate : NaN, 'x')} ${periodUnit}`]];
        const target = refs['plot-channel-stats'];
        if (!target.children.length) target.replaceChildren(...entries.map(([label]) => {
            const cell = this.document.createElement('span'); cell.className = 'monitor-stat-item';
            const caption = this.document.createElement('span'); caption.className = 'monitor-stat-label'; caption.textContent = label;
            const value = this.document.createElement('span'); value.className = 'monitor-stat-value'; cell.append(caption, value); return cell;
        }));
        entries.forEach((entry, index) => {
            const field = target.children[index].children[1];
            if (field.textContent !== entry[1]) field.textContent = entry[1];
        });
    }

    syncData(source, { pendingRaw = false } = {}, capture = this.service) {
        for (const widget of this.widgets.values()) if (widget.capture === capture && (!source || widget.source === source)) {
            if (pendingRaw && (widget.type !== 'byte' || !['hex', 'text'].includes(widget.view?.mode))) continue;
            if (widget.type === 'wave' && widget.settings.plotContent === 'response') continue;
            if (widget.view && widget.view.frames !== widget.source.frames) {
                widget.view.setFrames(widget.source.frames);
                if (capture === this.getWorkspaceCapture()) this.refreshSamplingWindow(widget, { frameTableChanged: true });
                if (widget.type === 'wave' && widget.settings.connectionSource === 'workspace' && widget.settings.plotViewMode === 'time') {
                    const alignment = widget.refs['plot-alignment-status'];
                    alignment.textContent = capture.alignmentLabel; alignment.title = alignment.textContent;
                }
            }
            if (widget.view) this._restoreViewport(widget);
            widget.view?.invalidateData();
        }
    }

    _restoreViewport(widget) {
        if (widget.disposed || widget.type !== 'wave' || !widget.pendingViewport || !widget.view) return;
        const source = widget.source, ready = source.ready, frames = source.frames, generation = source.generation;
        if (widget.readyPromise !== ready) { this._whenReady(widget); return; }
        if (widget.readySource !== source || source.rebuilding || !frames.length || widget.viewportFrame != null) return;
        // Parser callbacks run once per sample. Restore against the completed receive block,
        // after the source-ready callback has applied its initial display settings.
        widget.viewportFrame = requestAnimationFrame(() => {
            widget.viewportFrame = null;
            if (widget.disposed || widget.source !== source || source.ready !== ready ||
                widget.readySource !== source || source.generation !== generation || source.rebuilding ||
                widget.view.frames !== frames || !widget.pendingViewport) return;
            if (SerialPlotter.WidgetViewport.restoreWidgetViewport(widget.view, widget.pendingViewport))
                widget.pendingViewport = null;
        });
    }

    _cancelViewportRestore(widget) {
        if (widget.viewportFrame != null) cancelAnimationFrame(widget.viewportFrame);
        widget.viewportFrame = null;
    }

    _measureByteChrome(widget, defer = false) {
        if (widget.disposed || widget.type !== 'byte') return;
        const entry = this.workspace.entries.get(widget.id);
        if (!entry) return;
        const minHeight = widget.refs['monitor-header'].offsetHeight + widget.refs['monitor-stats'].offsetHeight + 92 + 12;
        if (entry.minHeight === minHeight) return;
        entry.minHeight = minHeight;
        if (defer) this.workspace.scheduleRefresh();
        else this.workspace.refresh();
    }
    resize(id) {
        const widget = this.widgets.get(id);
        if (!widget) return;
        this._measureByteChrome(widget);
        widget.view?.resize?.(); widget.view?.schedule?.();
    }
    setCaptureHidden(hidden) {
        if (hidden === this.captureHidden) return;
        this.captureHidden = hidden;
        for (const widget of this.widgets.values()) {
            if (widget.type === 'wave') {
                const deferred = this.workspacePresentationDeferred && widget.capture === this.getWorkspaceCapture() &&
                    widget.settings.plotContent !== 'response';
                widget.view.setPresentationDeferred(hidden || Boolean(deferred));
            } else this._refreshWidgetVisibility(widget);
        }
    }
    setWorkspacePresentationDeferred(deferred) {
        this.workspacePresentationDeferred = deferred;
        for (const widget of this.widgets.values()) {
            if (widget.type === 'wave' && widget.capture === this.getWorkspaceCapture() && widget.settings.plotContent !== 'response')
                widget.view.setPresentationDeferred(this.captureHidden || deferred);
            else if (this._isAnalysis(widget.type)) this._refreshWidgetVisibility(widget);
        }
    }
    clearCaptureViews() {
        for (const widget of this.widgets.values()) {
            if (widget.type === 'wave') {
                delete widget.settings.viewport;
                if (widget.settings.plotContent !== 'response') {
                    widget.pendingViewport = null;
                    this._cancelViewportRestore(widget);
                }
            }
            widget.view.clear();
        }
    }
    setPaused(paused) {
        for (const widget of this.widgets.values()) {
            if (widget.type === 'wave' && widget.view.isPaused !== paused) widget.view.togglePause();
            if (widget.type === 'pose' || this._isAnalysis(widget.type)) widget.view.setPaused(paused);
            if (!paused) {
                this._cancelViewportRestore(widget); widget.pendingViewport = null;
                if (widget.type !== 'wavelet') widget.view.followLatest?.();
            }
            widget.view.invalidateData();
        }
        if (this.active?.type === 'wavelet') this._renderChannels(this.active);
    }
    appendExtra(record, source, capture = this.service) {
        for (const widget of this.widgets.values()) if (widget.type === 'byte' && widget.capture === capture && (!source || source === widget.source)) {
            if (record.kind === 'tx' || source) widget.view.invalidateData();
            else widget.view.appendExtra(record);
        }
    }
    _applyWindowField(value) {
        if (this.active?.type === 'wave' && this.active.settings.plotContent === 'response' && this.active.settings.plotViewMode === 'time') {
            SerialPlotter.parseIntInRange(value, 2, 65536, '系统响应时域采样点数');
            this.active.settings.plotResponseTimePoints = String(value);
            this.applySettings(this.active);
            this.activate(this.activeId); this.onChange(); return;
        }
        this.setPlotWindowSeconds(value);
    }
    setPlotWindowSeconds(value) {
        const seconds = String(SerialPlotter.parsePlotWindowSeconds(value));
        if (seconds === this.globals.plotWindowSeconds) return;
        this.globals.plotWindowSeconds = seconds;
        for (const widget of this.widgets.values()) if (this._supportsWorkspace(widget.type)) this.applySettings(widget);
        this.activate(this.activeId);
        this.onChange();
    }
    setCapacity() {
        for (const widget of this.widgets.values()) if (this._supportsWorkspace(widget.type)) {
            this.applySettings(widget);
        }
        this.activate(this.activeId);
    }
    duplicate(id) {
        const widget = this.widgets.get(id);
        if (this.disposed || !widget) return null;
        const { type, title, settings } = this._serializeWidget(widget);
        const baseTitle = title + ' 副本';
        const titles = new Set([...this.widgets.values()].map(entry => entry.title));
        let copyTitle = baseTitle;
        for (let number = 2; titles.has(copyTitle); number++) copyTitle = baseTitle + ' ' + number;
        if (this.workspace.focusState) this.workspace.fitWidget(this.workspace.focusState.id);
        const copy = this.create({ type, title: copyTitle, settings, rect: this.workspace.getRect(id) });
        this.workspace.selectWidgets([copy.id], copy.id);
        copy.handle.focus({ preventScroll: true });
        copy.handle.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        return copy;
    }

    requestRemove(id) {
        const widget = this.widgets.get(id);
        if (this.disposed || !widget) return false;
        return this.actionConfirmation.request(widget, '删除控件', `确定删除控件“${widget.title}”吗？`, () => this.remove(id));
    }
    remove(id) {
        const widget = this.widgets.get(id);
        if (!widget) return;
        this.actionConfirmation.cancel(widget);
        this._cancelViewportRestore(widget);
        for (const cleanup of widget.cleanups ?? []) cleanup();
        widget.disposed = true; widget.visibility?.disconnect(); widget.chromeObserver?.disconnect(); widget.view.dispose(); widget.responseFrames?.dispose();
        widget.capture.releaseSource(widget.source);
        delete widget.inspectorScroll;
        this.widgets.delete(id); this.presentationJobs.delete(id); this.workspace.remove(id);
        this.presentationLatency.remove(widget);
        if (this.activeId === id) this.activate(null);
        this.element('workspace-empty').hidden = this.widgets.size > 0;
        this.onRulesChange(widget); this.onChange();
    }
    _serializeWidget(widget) {
        const { id, type, title, settings } = widget;
        if (type === 'wave' && widget.view && widget.view.frames.length)
            settings[settings.plotContent === 'response' ? 'responseViewport' : 'viewport'] =
                widget.pendingViewport ?? SerialPlotter.WidgetViewport.captureWidgetViewport(widget.view);
        return { id, type, title, settings: JSON.parse(JSON.stringify(settings)) };
    }

    serialize() {
        return [...this.widgets.values()].map(widget => this._serializeWidget(widget));
    }
    dispose() {
        this.disposed = true;
        clearInterval(this.latencyTimer);
        this.presentationLatency.setMode('off');
        this._cancelPresentation();
        this._clearProtocolFields();
        this.channelView.dispose();
        this.poseConfigView.dispose();
        for (const cleanup of this.cleanups.splice(0)) cleanup();
        this.displayView.dispose();
        SerialPlotter.AnalysisInspector.clear(this.element('tab-analysis-display'));
        for (const widget of this.widgets.values()) {
            for (const cleanup of widget.cleanups ?? []) cleanup();
            this._cancelViewportRestore(widget);
            widget.disposed = true; widget.visibility?.disconnect(); widget.chromeObserver?.disconnect(); widget.view.dispose(); widget.responseFrames?.dispose(); widget.capture.releaseSource(widget.source);
        }
        this.widgets.clear();
        this.presentationJobs.clear();
    }
}
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.WidgetController = WidgetController;
if (typeof module !== 'undefined') module.exports = { WidgetController };
