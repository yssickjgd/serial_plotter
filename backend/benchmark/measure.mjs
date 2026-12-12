export async function verifyLiveSerialGap(sourceId) {
    const app = globalThis.SerialPlotter.application;
    const source = app.serialSources.get(sourceId);
    const view = [...app.widgets.widgets.values()].find(widget => widget.view.spectral)?.view;
    const pair = view?.settings.pairs.find(({ x, y, visible }) => {
        const a = view.frames.rawMappings?.[x]?.sourceId, b = view.frames.rawMappings?.[y]?.sourceId;
        return visible && a && b && a !== b && [a, b].includes(sourceId);
    });
    if (!source?.connected || !pair) throw new Error('A connected second port and visible cross-source raw pair are required');
    const channel = view.frames.rawMappings[pair.x].sourceId === sourceId ? pair.x : pair.y;
    const other = channel === pair.x ? pair.y : pair.x;
    const trackId = pair.id ?? `${pair.x}/${pair.y}`;
    const painted = () => view.latencyPaint?.find(track => track.id === trackId)?.wall;
    const rawTail = () => view.frames.latestRawTraceTime(channel);
    const pause = time => new Promise(resolve => setTimeout(resolve, time));
    const until = async (read, label) => {
        const deadline = performance.now() + 10000;
        let value;
        while (!(value = read()) && performance.now() < deadline) await pause(20);
        if (!value) throw new Error(label);
        return value;
    };
    const runAnalysis = app.python.runAnalysis;
    app.python.runAnalysis = async function(task, ...args) {
        const result = await runAnalysis.call(this, task, ...args);
        if (task.kind === 'pairSpectrum' && task.segments) result.serialGapRuns = task.segments.map(segment => segment.x.length);
        return result;
    };
    const { adapter, settings } = source;
    try {
        await until(() => view.spectrumProgress.get(pair)?.liveGrid?.count >= 4000 && Number.isFinite(painted()),
            'The full raw live spectrum did not become available');
        const stream = adapter.stream;
        const closedAt = performance.now();
        await adapter.disconnect();
        await pause(400);
        const frozen = rawTail(), frozenPaint = painted(), otherStart = view.frames.latestRawTraceTime(other);
        if (!Number.isFinite(frozen) || !Number.isFinite(frozenPaint)) throw new Error('Lost the previously observed raw pair on close');
        const widget = [...app.widgets.widgets.values()].find(widget => widget.view === view);
        const waiting = await until(() => {
            const row = app.widgets.presentationLatency.summary(performance.now()).find(row => row.id === widget.id);
            return row?.status === 'source-wait' && row.tracks.some(track => track.sources?.some(input => input.id === sourceId &&
                input.waiting && input.connected === false)) && row.waitingSources;
        }, 'Latency diagnostics did not identify the closed source');
        const started = performance.now();
        let newestDuringGap = frozenPaint;
        while (performance.now() - started < 2000) {
            await pause(40);
            if (Number.isFinite(painted())) newestDuringGap = Math.max(newestDuringGap, painted());
        }
        const disconnectedMs = performance.now() - closedAt;
        const otherAdvancedMs = view.frames.latestRawTraceTime(other) - otherStart;
        if (source.connected || rawTail() !== frozen || newestDuringGap > frozen || !(otherAdvancedMs >= 1500))
            throw new Error('The closed lane or its spectrum advanced, or the other lane did not continue');

        const reconnect = performance.now();
        await adapter.connect({ ...settings, path: settings.pythonSerialPath });
        const recovered = await until(() => Number.isFinite(painted()) && painted() > frozen && painted(),
            'No new paired spectrum was painted after reopening the second port');
        const firstPaintMs = performance.now() - reconnect;
        const gapProbeOffsetMs = 500;
        const split = await until(() => {
            const window = view.spectrumProgress.get(pair), spectrum = view.spectra.find(plot => plot.pair === pair);
            if (!window?.liveGrid || !(window.bounds.first < frozen && painted() > frozen + 1000) ||
                !(spectrum?.serialGapRuns?.length >= 2)) return null;
            const { time, step, first, count } = window.liveGrid;
            const index = Math.round((frozen + gapProbeOffsetMs - time) / step) - first;
            if (index < 0 || index >= count) return null;
            const lost = view.frames.readLiveSpectrumChannel(channel, window.liveGrid).values[index];
            const present = view.frames.readLiveSpectrumChannel(other, window.liveGrid).values[index];
            return Number.isNaN(lost) && Number.isFinite(present) && spectrum.serialGapRuns;
        }, 'The reopened port did not leave a missing interval between two Welch runs');
        if (!source.connected || !adapter.connected) throw new Error('The serial port did not reconnect');
        return { passed: true, disconnectedMs, otherAdvancedMs, paintedAdvanceWhileDownMs: newestDuringGap - frozenPaint,
            paintedPastClosedTailMs: newestDuringGap - frozen, firstPaintMs,
            firstPaintAdvanceMs: recovered - frozen, continuousRunLengths: split, gapProbeOffsetMs, gapProbeMissing: true,
            archiveStreamReused: adapter.stream === stream, waitingSources: waiting };
    } finally {
        app.python.runAnalysis = runAnalysis;
        if (!source.connected) await adapter.connect({ ...settings, path: settings.pythonSerialPath });
    }
}

export async function runInBrowser(options) {
    const S = globalThis.SerialPlotter, app = S.application;
    const { workspace, accessCode, engine, pcmSource, secondSerial, waveletId, pcmRate, pcmBlock,
        workerCode, sourceBlocks, warmup, seconds, backendCapture, frequencyBand, computePoints, expectedComputeEngine,
        webTrial, stftWindow, nodeBackend, workspaceRelay, workerProfile, workspaceOmitSource, verifyHistory, profileOriginUs,
        liveCapture, stftTransport, latencyMode, latencyStallWidget, reportClearCheck, liveInteractions,
        liveProbeSource, liveProbeChannel } = options;
    const paired = webTrial ? null : await app.python.bind(location.origin, accessCode);
    if (!webTrial && paired.engine !== engine) throw new Error('Paired backend selected ' + paired.engine);
    if (stftTransport === 'http') app.python.stftReadSocket = false;
    if (stftTransport === 'websocket' && !app.python.stftReadSocket) throw new Error('Backend did not advertise STFT over WebSocket');
    if (workspaceRelay) app.python.workspaceCaptureReads = false;
    app.applyConfig(workspace);
    const pcm = app.serialSources.get(pcmSource).capture;
    const serialB = app.serialSources.get(secondSerial).capture;
    const probeSlot = liveProbeSource ? app.serialSources.get(liveProbeSource) : null;
    const benchmarkRequest = async (route, body) => {
        const headers = { Authorization: 'Bearer ' + paired.session };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetch('/api/benchmark/' + route, body === undefined ? { headers }
            : { method: 'POST', headers, body: JSON.stringify(body) });
        if (!response.ok) throw new Error('Backend fixture request failed: ' + response.status);
        return response.json();
    };
    if (backendCapture) {
        const sourceIds = ['primary', secondSerial, pcmSource];
        // Saved layouts can contain devices outside this replay or live test.
        if (probeSlot) sourceIds.push(liveProbeSource);
        for (const [id, source] of app.serialSources)
            if (!sourceIds.includes(id)) source.connectionUnavailable = true;
        document.getElementById('btn-connect').click();
        const deadline = performance.now() + (probeSlot ? 15000 : 5000);
        while (!sourceIds.every(id => app.python.sources.get(id)?.connected)) {
            if (performance.now() > deadline) {
                const unavailable = sourceIds.filter(id => !app.python.sources.get(id)?.connected);
                throw new Error('Replay sources failed to connect: ' +
                    unavailable.map(id => app.serialSources.get(id)?.error || id).join(', '));
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    } else {
        pcm.dataEngine.setAudioInput(true, 2);
        pcm.dataEngine.pcmSource.sampleRate.rate = pcmRate;
        app.widgets.rebindEngineSources(pcm);
    }
    const captures = [app.service, serialB, pcm];
    if (probeSlot) captures.push(probeSlot.capture);
    await Promise.all(captures.flatMap(capture =>
        [...capture.sources].map(source => source.ready)));
    for (const model of workspace.widgets) {
        if (model.type !== 'wave') continue;
        const widget = app.widgets.widgets.get(model.id);
        widget.settings.channels = structuredClone(model.settings.channels);
        app.widgets.applySettings(widget);
    }
    app.workspace.fitAll();
    const controller = app.widgets, latency = controller.presentationLatency;
    const visible = () => [...controller.widgets.values()]
        .filter(widget => widget.intersecting && widget.element.getBoundingClientRect().width > 0).length;
    const layoutDeadline = performance.now() + 3000;
    while (visible() !== controller.widgets.size && performance.now() < layoutDeadline)
        await new Promise(resolve => requestAnimationFrame(resolve));
    if (visible() !== controller.widgets.size)
        throw new Error('Expected all ' + controller.widgets.size + ' controls in the viewport, found ' + visible());
    const target = controller.widgets.get(latencyStallWidget);
    if (latencyStallWidget && (!target?.intersecting || target === controller._foregroundPresentation()))
        throw new Error('Expected a visible background widget for latency fault injection: ' + latencyStallWidget);
    if (latencyMode) controller.setLatencyMode(latencyMode);
    const { painted, observe, event } = latency;
    const samplePresentation = controller.onLatencySample;

    const watch = app.widgets.widgets.get(waveletId).view;
    const fftView = app.widgets.widgets.get('wave-26').view;
    const xy = workerProfile && [...app.widgets.widgets.values()].find(widget => widget.view.spectral)?.view;
    const xyUpdate = xy?.updateSpectra, xyRender = xy?.renderNow;
    const waveformStages = workerProfile ? [...app.widgets.widgets.values()].filter(widget => widget.type === 'wave')
        .map(widget => ({ id: widget.id, view: widget.view, restore: [], timings: {} })) : [];
    const mixedViews = workspace.widgets.filter(widget =>
        widget.type === 'wave' && widget.settings.connectionSource === 'workspace').map(({ id }) =>
        ({ id, view: app.widgets.widgets.get(id)?.view })).filter(({ view }) => view?.displayMode === 'time');
    const interactionView = probeSlot ? mixedViews.find(({ id }) =>
        app.widgets.widgets.get(id).settings.channels[liveProbeChannel]?.visible) : mixedViews[0];
    if (probeSlot && !interactionView) throw new Error('The probe check requires a visible time-domain waveform');
    const mixedLags = mixedViews.map(({ id, view }) => ({ id, view, draw: view.draw,
        collectSeries: view._collectWindowSeries, prepareLiveFrame: view._prepareLiveTimeFrame,
        synchronizedMs: [], paintedMs: [], sampleLagMs: [], renderMs: [], collectSeriesMs: [], prepareLiveFrameMs: [],
        publishToDrawMs: [], replyToDrawMs: [], stalePreparedDraws: 0,
        lastSample: NaN, updates: 0 }));
    const widgetNames = [...app.widgets.widgets.keys()];

    const sources = [
        ['JustFloat A', app.service, app.service.dataEngine.arraySource],
        ['JustFloat B', serialB, serialB.dataEngine.arraySource],
        ['Stereo PCM', pcm, pcm.dataEngine.pcmSource]
    ];
    if (probeSlot) sources.push([probeSlot.settings.name, probeSlot.capture, probeSlot.capture.numericSource]);
    const probePaintedTime = () => interactionView.view.latencyTimePaint?.find(point => point.id === liveProbeChannel)?.wall;
    // Replay parser idle boundaries against the same input clock. A page that
    // processes two queued blocks late must not invent a different serial gap.
    for (const [, , source] of backendCapture ? [] : sources.slice(0, 2)) {
        source.parser.idleTimeout.cancel();
        source.parser.suspendTimers = true;
    }
    const counters = () => sources.map(([name, capture, source]) => ({
        name, bytes: capture.stats.rxBytes, frames: source.parser.frameCount,
        errors: source.parser.failCount ?? 0, retained: source.frames.length
    }));
    const diagnostics = async (memory = false) => {
        const { header } = await app.python.request({ cmd: 'capture-diagnostics', memory });
        const { queue, capture, sources, processMemory } = header;
        return { queue, capture, processMemory, sources: Object.fromEntries(Object.entries(sources)
            .map(([id, { state, driver, capture }]) => [id, { state, driver, capture }])) };
    };
    const waitFor = async (condition, message, timeout = 10000) => {
        const deadline = performance.now() + timeout;
        while (!condition() && performance.now() < deadline) await new Promise(resolve => requestAnimationFrame(resolve));
        if (!condition()) throw new Error(message);
    };
    const period = 1000 * pcmBlock / pcmRate;
    let worker;
    if (!backendCapture) {
        const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
        worker = new Worker(workerUrl);
        URL.revokeObjectURL(workerUrl);
    }
    let workerError;
    let frameHandle, observer;
    const render = watch.renderNow, request = app.python.request;
    const analysisTiming = app.python.onAnalysisTiming, runAnalysis = app.python.runAnalysis, fetchRequest = app.python.fetchRequest;
    const browserWorkerTiming = S.onBrowserWorkerTiming;
    const exchange = S.WorkspaceSyncClient?.prototype.exchange;
    try {
        if (worker) await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => { if (data.ready) resolve(); };
            worker.onerror = reject;
            const recording = globalThis.v3Recording?.buffer;
            delete globalThis.v3Recording;
            worker.postMessage({ prepare: sourceBlocks, recording }, recording ? [recording] : []);
        });
        if (worker) worker.onerror = event => { workerError = event.message; };

        const inputStarts = performance.now() + (backendCapture ? 500 : 150);
        const measureStarts = inputStarts + warmup * 1000;
        const measureEnds = measureStarts + seconds * 1000;
        const inputEpoch = performance.timeOrigin + inputStarts;
        const interactions = [];
        const measured = time => time >= measureStarts && time < measureEnds;
        const active = time => measured(time) && !interactions.some(range => time >= range.started && time < (range.finished ?? Infinity));
        const memoryBreakdown = [];
        let nextMemorySample = measureStarts, pendingMemorySample;
        const sampleMemory = async (phase, now) => {
            const frames = app.workspaceChannels.numericSource.frames;
            const sample = { phase, seconds: (now - measureStarts) / 1000,
                browserHeapBytes: performance.memory?.usedJSHeapSize,
                ...(liveInteractions && { canvasBackingEstimateBytes: [...document.querySelectorAll('canvas')]
                    .reduce((bytes, canvas) => bytes + canvas.width * canvas.height * 4, 0) }),
                browserSources: sources.map(([name, capture, source]) => ({
                    name, retained: source.frames.length, captureBytes: capture.memoryUsage().usedBytes,
                    frameBytes: source.frames.estimatedMemoryBytes, archiveBytes: capture.history.estimatedMemoryBytes
                })),
                workspace: { retained: frames.length, bytes: frames.estimatedMemoryBytes,
                    sourceIndexBytes: frames.sourceHistoryBytes } };
            try {
                const { capture, processMemory, sources: sourceDiagnostics } = await diagnostics(true);
                sample.backend = { capture, processMemory, ...(liveInteractions && { sources: sourceDiagnostics }) };
            } catch (error) {
                sample.backendError = error.message;
            }
            memoryBreakdown.push(sample);
        };
        const presentationSamples = new Map(), presentationCounts = new Map(), sampleCosts = [], panelCosts = [], injections = [];
        const slowPaints = [], longTaskSpans = [], sourceTimeline = [];
        let nextSourceProbe = measureStarts;
        const heapSamples = [];
        let nextHeapSample = measureStarts;
        if (latencyMode && latencyMode !== 'off') {
            latency.event = function(row, kind, now, value) {
                event.call(this, row, kind, now, value);
                if (!active(now) || !['long-stall', 'priority-up', 'priority-down'].includes(kind)) return;
                const id = row.widget.id;
                if (!presentationCounts.has(id)) presentationCounts.set(id, { 'long-stall': 0, 'priority-up': 0, 'priority-down': 0 });
                presentationCounts.get(id)[kind]++;
            };
            latency.painted = function(widget, sample, now, ...args) {
                const previous = this.records.get(widget);
                const count = previous?.updates;
                painted.call(this, widget, sample, now, ...args);
                const row = this.records.get(widget);
                if (!active(now) || (previous === row ? count === row.updates : !row.updates)) return;
                if (!presentationSamples.has(widget.id)) presentationSamples.set(widget.id, []);
                presentationSamples.get(widget.id).push({ queue: row.queueDelayMs, paint: row.drawDelayMs,
                    lag: row.endToEndMs, draw: row.lastDrawMs });
                if (liveInteractions && (row.drawDelayMs >= 160 || row.lastDrawMs >= 50))
                    slowPaints.push({ id: widget.id, at: now, readyToPaintMs: row.drawDelayMs,
                        queueMs: row.queueDelayMs, drawMs: row.lastDrawMs });
                const injection = widget === target && injections.at(-1);
                if (injection && injection.recovered == null) injection.recovered = now;
            };
            controller.onLatencySample = function() {
                const started = performance.now();
                samplePresentation?.();
                const now = performance.now();
                if (liveInteractions && measured(now) && !document.getElementById('workspace-latency').hidden)
                    panelCosts.push(now - started);
                if (!active(now)) return;
                sampleCosts.push(this.latencySampleMs);
                if (now >= nextHeapSample) {
                    nextHeapSample = now + 5000;
                    const bytes = performance.memory?.usedJSHeapSize;
                    if (Number.isFinite(bytes)) heapSamples.push({ seconds: (now - measureStarts) / 1000, bytes });
                }
            };
            // The fault only delays the regular due time. Input, result generation
            // and the priority path are identical to an uninjected run.
            if (target) latency.observe = function(widget, sample, now) {
                if (widget === target && active(now) && sample.active && sample.queued &&
                    now >= measureStarts + (4 + injections.length * 6) * 1000 && now + 1600 < measureEnds &&
                    sample.tracks.some(track => Number.isFinite(track.ready) && track.ready > track.painted)) {
                    target.presentationDue = now + 1250;
                    injections.push({ started: now });
                }
                observe.call(this, widget, sample, now);
            };
        }
        const analysisJobs = new Map();
        const workspaceExchanges = [], currentExchanges = new Map(), serialReadyLagMs = [[], []];
        const browserWorkerEntries = [], workspaceSourceCounts = new Map();
        const xyPrepareMs = [], xyLagMs = [], stftReads = [], stftReplies = new Map(), stftReadyToPaintMs = [];
        const xyStageSamples = [], xyMeasured = new WeakSet();
        const stftSocket = { turnaround: [], replyToBrowser: [], server: [], fallback: 0 };
        let xyPainted = NaN, xyUpdates = 0, xySelection, xyExactInput, fetchProfile, resourceNumber = 0;
        for (const { view, restore, timings } of waveformStages) {
            for (const [method, label] of Object.entries({ _renderFrame: 'frame', _collectWindowSeries: 'read',
                _prepareTracePoints: 'simplify', _drawTrace2D: 'trace2d', _drawGrid2D: 'grid2d', _drawXAxisLabels: 'xLabels',
                _drawAxisText: 'tickText', _buildSummary: 'summary' })) {
                const original = view[method], times = timings[label] = [];
                view[method] = function(...args) {
                    const start = performance.now(), result = original.apply(this, args);
                    if (active(start)) times.push(performance.now() - start);
                    return result;
                };
                restore.push(() => { view[method] = original; });
            }
            if (view.gpuRenderer) {
                const { gpuRenderer } = view, render = gpuRenderer.render, times = timings.gpu = [];
                gpuRenderer.render = function(...args) {
                    const start = performance.now(), result = render.apply(this, args);
                    if (active(start) && result) times.push(performance.now() - start);
                    return result;
                };
                restore.push(() => { gpuRenderer.render = render; });
            }
        }
        if (workerProfile) {
            S.onBrowserWorkerTiming = entry => browserWorkerEntries.push(entry);
            performance.setResourceTimingBufferSize(32768);
            app.python.fetchRequest = function(url, ...args) {
                if (!fetchProfile) return fetchRequest.call(this, url, ...args);
                const profile = fetchProfile;
                const tagged = new URL(url);
                tagged.searchParams.set('benchmarkRequest', String(++resourceNumber));
                profile.resource = tagged.href;
                const pending = fetchRequest.call(this, tagged, ...args);
                if (profile.live === undefined) return pending;
                return pending.then(response => {
                    profile.headersDelivered = performance.now();
                    const read = response.arrayBuffer.bind(response);
                    response.arrayBuffer = async () => {
                        const buffer = await read();
                        profile.bodyDelivered = performance.now();
                        return buffer;
                    };
                    return response;
                });
            };
            if (xy) {
                xy.updateSpectra = function(...args) {
                    const before = this.spectrumRequest, started = performance.now();
                    if (!active(started)) return xyUpdate.apply(this, args);
                    xySelection = { started };
                    try {
                        return xyUpdate.apply(this, args);
                    } finally {
                        xySelection = null;
                        if (this.spectrumRequest && this.spectrumRequest !== before) xyPrepareMs.push(performance.now() - started);
                    }
                };
                xy.renderNow = function(...args) {
                    const before = this.completedDraws, result = xyRender.apply(this, args);
                    const paintedAt = performance.now();
                    if (this.completedDraws !== before && active(paintedAt)) {
                        const times = this.spectra.filter(spectrum => spectrum.blocks >= 2).map(spectrum => {
                            const window = this.spectrumProgress.get(spectrum.pair);
                            if (!window) return NaN;
                            const timing = spectrum.benchmarkTiming;
                            if (timing && !xyMeasured.has(timing) && Number.isFinite(window.bounds.last)) {
                                xyMeasured.add(timing);
                                const { selectedAt, requestedAt, receivedAt, rawEnds, gridEnd, path, worker, runs, exactInput } = timing;
                                const windowEnd = window.bounds.last, rawEnd = rawEnds.get(spectrum.pair);
                                const plotClock = time => this.frames === app.workspaceChannels.numericSource.frames
                                    ? app.workspaceChannels.plotTime(time) : time;
                                const wallRequested = plotClock(performance.timeOrigin + requestedAt);
                                if (exactInput) xyExactInput = exactInput;
                                xyStageSamples.push({ path,
                                    inputAgeAtSelectionMs: plotClock(performance.timeOrigin + selectedAt) - windowEnd,
                                    rawPairAgeAtRequestMs: wallRequested - rawEnd,
                                    rawPairAheadOfWindowMs: rawEnd - windowEnd,
                                    rawPairAheadOfGridMs: rawEnd - gridEnd,
                                    gridAheadOfWindowMs: gridEnd - windowEnd,
                                    selectionToRequestMs: requestedAt - selectedAt,
                                    workspaceSnapshotMs: worker.workspaceSnapshotMs,
                                    workerPairingMs: worker.pairingMs, workerFftMs: worker.fftMs,
                                    requestToReceiveMs: receivedAt - requestedAt,
                                    fftFinishedToReceiveMs: performance.timeOrigin + receivedAt - worker.fftFinishedAtMs,
                                    receiveToPaintMs: paintedAt - receivedAt,
                                    windowEndToPaintMs: plotClock(performance.timeOrigin + paintedAt) - windowEnd,
                                    unpairedPoints: window.count - spectrum.samples, continuousRuns: runs });
                            }
                            const nativeEnd = window.bounds.nativeEnds?.[0];
                            if (nativeEnd === undefined) return spectrum.lastPairedTime ?? window.bounds.last;
                            const event = S.AnalysisSamples.nativeChannelEvents(this.frames, window.pair.x)?.at(nativeEnd - 1);
                            return event?.traceTime ?? event?.timestamp;
                        }).filter(Number.isFinite);
                        const latest = times.length ? Math.min(...times) : NaN;
                        if (Number.isFinite(latest) && (!Number.isFinite(xyPainted) || latest > xyPainted)) {
                            xyPainted = latest;
                            xyUpdates++;
                        }
                    }
                    return result;
                };
            }
            S.WorkspaceSyncClient.prototype.exchange = async function(capture, state, connections, ...args) {
                const frames = capture.numericSource.frames, version = frames.version;
                const profile = { started: performance.now(), requests: 0, inputPending: 0 };
                currentExchanges.set(state.key, profile);
                const inputs = workspaceOmitSource ? connections?.filter(({ settings }) => settings.id !== workspaceOmitSource) : connections;
                try { return await exchange.call(this, capture, state, inputs, ...args); }
                finally {
                    profile.finished = performance.now();
                    if (frames.version !== version) for (const item of mixedLags) {
                        if (item.view.frames === frames) item.published = { version: frames.version, at: profile.finished,
                            reply: profile.replied };
                    }
                    currentExchanges.delete(state.key);
                    if (profile.requests && active(profile.started)) workspaceExchanges.push(profile);
                }
            };
            const timeViewCall = (callback, times) => function(...args) {
                const started = performance.now();
                const result = callback.apply(this, args);
                if (active(started)) times.push(performance.now() - started);
                return result;
            };
            for (const item of mixedLags) {
                item.view._collectWindowSeries = timeViewCall(item.view._collectWindowSeries, item.collectSeriesMs);
                if (item.prepareLiveFrame)
                    item.view._prepareLiveTimeFrame = timeViewCall(item.prepareLiveFrame, item.prepareLiveFrameMs);
                item.view.draw = function(...args) {
                    const before = this.completedDraws, started = performance.now();
                    const returned = item.draw.apply(this, args);
                    if (this.completedDraws === before) return returned;
                    const state = this._drawState, axis = state?.aligned;
                    if (!axis || !state.plotW) return returned;
                    const lastX = Math.max(-Infinity, ...state.traces.map(trace => trace.points.at(-1)?.x ?? -Infinity));
                    if (!Number.isFinite(lastX)) return returned;
                    const last = axis.first + lastX * (axis.last - axis.first) / state.plotW;
                    if (active(started)) {
                        item.renderMs.push(performance.now() - started);
                        const version = args[0]?.version ?? this.frames.version;
                        if (version !== this.frames.version) item.stalePreparedDraws++;
                        if (item.published?.version === version) {
                            item.publishToDrawMs.push(performance.now() - item.published.at);
                            if (Number.isFinite(item.published.reply)) item.replyToDrawMs.push(performance.now() - item.published.reply);
                            item.published = null;
                        }
                        if (!Number.isFinite(item.lastSample) || last > item.lastSample) item.updates++;
                    }
                    item.lastSample = last;
                    return returned;
                };
            }
        }
        let referencedFrames = 0, staleReferences = 0;
        app.python.runAnalysis = async function(task, ...args) {
            const collect = task.kind === 'workspace-sync' && task.operation === 'collect';
            const profile = collect && currentExchanges.get(task.key);
            const started = performance.now();
            const selection = task.kind === 'pairSpectrum' ? xySelection : null;
            if (selection && !selection.rawEnds) {
                const frames = xy.frames;
                selection.rawEnds = new Map(xy.settings.pairs.filter(pair => pair.visible).map(pair => [pair,
                    Math.min(frames.latestRawTraceTime?.(pair.x), frames.latestRawTraceTime?.(pair.y))]));
                selection.gridEnd = frames.timestampAt(frames.length - 1);
            }
            const requestedAt = selection ? performance.now() : null;
            const inputPath = selection && (task.workspaceRead ? 'backend-workspace-read' :
                task.workspacePair ? 'browser-workspace-snapshot' : 'browser-paired-segments');
            const stft = workerProfile && task.kind === 'spectrogram-read' && active(started)
                ? { started, live: Number.isFinite(task.latestFirst) } : null;
            if (profile) {
                profile.submitted ??= performance.now();
                profile.requests++;
                profile.inputPending += Number(Boolean(task.inputPending));
                if (active(profile.submitted)) for (const source of task.sources ?? []) {
                    const count = workspaceSourceCounts.get(source.id) ?? { requests: 0, referencedFrames: 0, maxColumns: 0 };
                    count.requests++;
                    count.maxColumns = Math.max(count.maxColumns, (source.workspaceColumns ?? source.columns)?.length ?? 0);
                    if (source.captureRead) count.referencedFrames += source.captureRead.end - source.captureRead.first;
                    workspaceSourceCounts.set(source.id, count);
                }
            }
            const direct = active(performance.now()) && collect
                ? task.sources?.reduce((count, source) => count +
                    (source.captureRead ? source.captureRead.end - source.captureRead.first : 0), 0) : 0;
            try {
                fetchProfile = stft || profile;
                const work = runAnalysis.call(this, selection ? { ...task, profileSpectrum: true } : task, ...args);
                fetchProfile = null;
                const reply = await work;
                if (stft) {
                    stft.replied = performance.now();
                    stftReads.push(stft);
                    if (stft.live && reply.columns?.some(column => column.first === task.latestFirst))
                        stftReplies.set(task.latestFirst, stft.replied);
                }
                referencedFrames += direct || 0;
                if (selection && reply.spectrumTiming) {
                    reply.benchmarkTiming = { selectedAt: selection.started, requestedAt, receivedAt: performance.now(),
                        rawEnds: selection.rawEnds, gridEnd: selection.gridEnd, path: inputPath, worker: reply.spectrumTiming,
                        runs: task.segments?.length,
                        ...(task.segments && requestedAt >= measureEnds - 2000 &&
                            { exactInput: { task, values: reply[task.view].slice(), blocks: reply.blocks } }) };
                }
                return reply;
            } catch (error) {
                if (direct && error.code === 'workspace-capture-stale') staleReferences++;
                throw error;
            } finally {
                if (profile) profile.replied = performance.now();
            }
        };
        app.python.onAnalysisTiming = entry => {
            if (!active(entry.started)) return;
            if (!analysisJobs.has(entry.kind)) analysisJobs.set(entry.kind, []);
            analysisJobs.get(entry.kind).push(entry);
        };
        const newestOrdinal = time => {
            if (!liveCapture) return Math.min(sourceBlocks, Math.max(0, Math.floor((time - inputStarts) / period))) * pcmBlock - 1;
            const { frames } = pcm.dataEngine.pcmSource, last = frames.length - 1;
            const age = Math.max(0, performance.timeOrigin + time - frames.timestampAt(last));
            return frames.frameOrdinalAt(last) + age * pcmRate / 1000;
        };
        let deliveredPcm = 0;
        let completeInput;
        const inputComplete = new Promise(resolve => { completeInput = resolve; });
        if (worker) worker.onmessage = ({ data: { i0, iEnd, x, y, a, b } }) => {
            pcm.receiveAudio([x, y], inputEpoch + 1000 * i0 / pcmRate, pcmRate);
            const stamp = { timestamp: inputEpoch + iEnd, arrival: inputStarts + 1000 * (i0 + pcmBlock) / pcmRate };
            app.service.receive(a, stamp);
            serialB.receive(b, stamp);
            deliveredPcm += x.length;
            if (deliveredPcm === sourceBlocks * pcmBlock) completeInput();
        };

        let lastCell = -1, lastWindowTail = -1, updates = 0, publishedColumns = 0, previousFrame, initial, latest, fftDraws = 0, initialFftDraws;
        let maxColumnCoverage = 0, firstNearFullWindowMs = null, currentFullWindow;
        const coverages = [], interiorMissingColumns = [], unavailableRightColumns = [];
        const lags = [], tailLags = [], inputLagMs = [], paintCellLagMs = [], frameGaps = [], paintMs = [], computeMs = [], roundTripMs = [], longTasks = [];
        const profiledLongTasks = [];
        const requestTransitMs = [], replyTransitMs = [], serverHandlingMs = [], requestBytes = [];
        const plottedBackends = new Set(), badGrids = new Set(), waveletErrors = new Set();
        app.python.request = async function(header, ...args) {
            const start = performance.now();
            const profile = header.cmd === 'wavelet' && active(start);
            const socketStft = workerProfile && header.cmd === 'spectrogram-read' && active(start);
            if (profile || socketStft) header = { ...header, clientSentMs: performance.timeOrigin + start };
            try {
                const reply = await request.call(this, header, ...args);
                if (socketStft) {
                    const finish = performance.now();
                    stftSocket.turnaround.push(finish - start);
                    stftSocket.replyToBrowser.push(performance.timeOrigin + finish - reply.header.serverReplyMs);
                    stftSocket.server.push(reply.header.computeMs);
                }
                if (profile) {
                    const finish = performance.now(), meta = reply.header;
                    roundTripMs.push(finish - start);
                    requestBytes.push(args[0]?.byteLength ?? 0);
                    requestTransitMs.push(meta.serverReceivedMs - header.clientSentMs);
                    serverHandlingMs.push(meta.serverReplyMs - meta.serverReceivedMs);
                    replyTransitMs.push(performance.timeOrigin + finish - meta.serverReplyMs);
                }
                return reply;
            } catch (error) {
                if (socketStft && error.code === 'spectrogram-read-http') stftSocket.fallback++;
                if (header.cmd === 'wavelet' && active(start)) waveletErrors.add(String(error));
                throw error;
            }
        };
        watch.renderNow = function(...args) {
            const before = this.completedDraws, start = performance.now();
            let returned;
            try { returned = render.apply(this, args); }
            catch (error) { waveletErrors.add(error.stack ?? String(error)); throw error; }
            const snapshot = this.waveletDrawSnapshot, result = snapshot?.result;
            if (this.completedDraws === before || !result?.columns ||
                !this.svg.querySelector('[data-wavelet-canvas], [data-wavelet-tiles] path')) return returned;
            const cell = snapshot.lastColumnCenter;
            const retained = snapshot.samples.filter(column => column?.magnitude.some(Number.isFinite)).length;
            const columnCoverage = retained / result.columns;
            if (snapshot.presentation[1] - snapshot.presentation[0] >= 4.99) {
                currentFullWindow = { columnCoverage, missing: result.columns - retained,
                    right: Math.max(0, Math.floor((snapshot.presentation[1] - snapshot.lastTime) * snapshot.rate / result.hop)) };
                maxColumnCoverage = Math.max(maxColumnCoverage, columnCoverage);
                if (firstNearFullWindowMs === null && columnCoverage >= .99)
                    firstNearFullWindowMs = start - inputStarts;
            }
            if (cell >= pcm.dataEngine.pcmSource.parser.frameCount)
                badGrids.add('coefficient lies ahead of received PCM: ' + cell);
            if (!Number.isFinite(cell) || cell <= lastCell) return returned;
            const advanced = lastCell >= 0 ? (cell - lastCell) / result.hop : 0;
            lastCell = cell;
            lastWindowTail = snapshot.lastColumnEnd - 1;
            if (active(start)) {
                const first = snapshot.lastColumnEnd - this.spectrogram.stream.windowPoints;
                if (stftReplies.has(first)) {
                    stftReadyToPaintMs.push(performance.now() - stftReplies.get(first));
                    for (const key of stftReplies.keys()) if (key <= first) stftReplies.delete(key);
                }
                updates++;
                publishedColumns += advanced;
                paintCellLagMs.push(1000 * (newestOrdinal(start) - cell) / pcmRate);
                paintMs.push(performance.now() - start);
                if (Number.isFinite(result.computeMs)) computeMs.push(result.computeMs);
                plottedBackends.add(this.spectrogram.stream.backend ? nodeBackend ? 'node/stft' : 'python/stft' : 'worker/stft');
                const window = stftWindow || 65536;
                if (!result.stft || result.hop !== window - Math.floor(window * .75))
                    badGrids.add([window, result.frequencies.length, result.columns, result.hop].join('/'));
                latest = { rate: snapshot.rate, rows: result.frequencies.length, columns: result.columns,
                    hop: result.hop, window, lastCell: cell,
                    frequencies: [result.frequencies[0], result.frequencies.at(-1)], columnCoverage,
                    edgeExtension: this.settings.edgeExtension, removeDc: this.settings.removeDc };
            }
            return returned;
        };
        observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                if (liveInteractions && measured(entry.startTime)) longTaskSpans.push({ start: entry.startTime, duration: entry.duration });
                if (active(entry.startTime)) {
                    longTasks.push(entry.duration);
                    if (Number.isFinite(profileOriginUs)) profiledLongTasks.push({
                        startUs: profileOriginUs + entry.startTime * 1000, durationUs: entry.duration * 1000
                    });
                }
            }
        });
        observer.observe({ type: 'longtask' });
        function probe(now) {
            if (backendCapture) {
                deliveredPcm = pcm.dataEngine.pcmSource.parser.frameCount;
                if (deliveredPcm === sourceBlocks * pcmBlock) completeInput();
            }
            if (liveInteractions && measured(now) && now >= nextSourceProbe) {
                sourceTimeline.push({ seconds: (now - measureStarts) / 1000, paused: app.service.paused,
                    sources: counters().map(({ frames, errors }) => ({ frames, errors })) });
                nextSourceProbe = now + 5000;
            }
            // Count time spent displaying a stale cell, including transport and page backlog.
            if (active(now)) {
                if (workerProfile && now >= nextMemorySample && !pendingMemorySample) {
                    nextMemorySample = now + 60000;
                    pendingMemorySample = sampleMemory('steady', now).finally(() => { pendingMemorySample = null; });
                }
                if (!initial) {
                    initial = counters();
                    initialFftDraws = fftView.completedSpectrumDraws;
                }
                if (previousFrame !== undefined) frameGaps.push(now - previousFrame);
                previousFrame = now;
                if (lastCell >= 0) lags.push(1000 * (newestOrdinal(now) - lastCell) / pcmRate);
                if (lastWindowTail >= 0) tailLags.push(1000 * (newestOrdinal(now) - lastWindowTail) / pcmRate);
                if (currentFullWindow) {
                    coverages.push(currentFullWindow.columnCoverage);
                    if (Number.isFinite(currentFullWindow.missing)) interiorMissingColumns.push(currentFullWindow.missing);
                    if (Number.isFinite(currentFullWindow.right)) unavailableRightColumns.push(currentFullWindow.right);
                }
                inputLagMs.push(1000 * (newestOrdinal(now) - deliveredPcm + 1) / pcmRate);
                const newestTime = liveCapture ? performance.timeOrigin + now :
                    inputEpoch + 1000 * newestOrdinal(now) / pcmRate;
                const workspaceTime = app.workspaceChannels.plotTime(newestTime);
                const xyTime = xy?.frames === app.workspaceChannels.numericSource.frames ? workspaceTime : newestTime;
                if (Number.isFinite(xyPainted)) xyLagMs.push(Math.max(0, xyTime - xyPainted));
                if (workerProfile) serialReadyLagMs.forEach((values, i) => {
                    const { frames } = sources[i][2];
                    const received = frames.timestampAt(frames.length - 1);
                    if (Number.isFinite(received)) values.push(Math.max(0, newestTime - received));
                });
                for (const item of mixedLags) {
                    const { view, synchronizedMs, paintedMs, sampleLagMs, lastSample } = item;
                    if (workerProfile) {
                        const paints = view.waveformWorkerPaints ?? 0;
                        const fallbacks = view.waveformWorkerFallbacks ?? 0;
                        item.firstWorkerPaints ??= paints;
                        item.firstWorkerFallbacks ??= fallbacks;
                        item.workerPaints = paints - item.firstWorkerPaints;
                        item.workerFallbacks = fallbacks - item.firstWorkerFallbacks;
                    }
                    const last = view.frames.sourceTimeBounds?.(view._workspaceTimeChannels())?.last;
                    if (Number.isFinite(last)) synchronizedMs.push(Math.max(0, workspaceTime - last));
                    const painted = view._drawState?.aligned?.last;
                    if (Number.isFinite(painted)) paintedMs.push(Math.max(0, workspaceTime - painted));
                    if (Number.isFinite(lastSample)) sampleLagMs.push(Math.max(0, workspaceTime - lastSample));
                }
                fftDraws = fftView.completedSpectrumDraws - initialFftDraws;
            }
            frameHandle = requestAnimationFrame(probe);
        }
        frameHandle = requestAnimationFrame(probe);
        async function exerciseWorkspace() {
            const widget = controller.widgets.get(interactionView.id), view = widget.view;
            const panel = document.getElementById('workspace-latency');
            const toggle = document.getElementById('workspace-latency-toggle');
            const paintTime = () => view._drawState?.aligned?.last ?? -Infinity;
            const bounds = () => sources.map(([, , source]) => {
                const frames = source.frames;
                return { rows: frames.length, first: frames.timestampAt(0), last: frames.timestampAt(frames.length - 1) };
            });
            const fractions = seconds >= 180 ? [1 / 6, 1 / 2, 5 / 6] : [.4];
            for (const fraction of fractions) {
                await new Promise(resolve => setTimeout(resolve, Math.max(0, measureStarts + seconds * fraction * 1000 - performance.now())));
                const check = { started: performance.now(), before: bounds() };
                interactions.push(check);
                const panelWasHidden = panel.hidden;
                const activeWidget = app.workspace.activeId, selected = [...app.workspace.selectedIds];
                const pausedTotal = () => app.workspaceChannels.pauses.at(-1)?.total ?? 0;
                const pausedBefore = pausedTotal();
                try {
                    if (panelWasHidden) toggle.click();
                    const beforeFocus = paintTime(), focus = performance.now();
                    if (!app.workspace.fitWidget(widget.id, true)) throw new Error('Could not focus the active multi-source waveform');
                    await waitFor(() => paintTime() > beforeFocus, 'No new waveform appeared while focused');
                    check.focusToPaintMs = performance.now() - focus;
                    await new Promise(resolve => setTimeout(resolve, 800));
                    if (!app.workspace.fitWidget(widget.id, true)) throw new Error('Could not return to the workspace overview');
                    await waitFor(() => visible() === widgetNames.length, 'The overview did not restore all controls');
                    const beforePause = paintTime();
                    const probeBeforePause = probeSlot ? probePaintedTime() ?? -Infinity : -Infinity;
                    document.getElementById('btn-pause').click();
                    await new Promise(resolve => setTimeout(resolve, 300));
                    const pausedCounts = counters().map(source => source.frames);
                    await new Promise(resolve => setTimeout(resolve, 650));
                    if (counters().some((source, index) => source.frames !== pausedCounts[index]))
                        throw new Error('Retained sample counts changed during the interaction pause');
                    const past = Math.floor(view.frames.length / 2);
                    if (!view.jumpToFrame(past) || !(paintTime() < beforePause))
                        throw new Error('Could not paint retained waveform history during capture');
                    const resumed = performance.now();
                    document.getElementById('btn-pause').click();
                    await waitFor(() => view.vp.time.autoFollow && paintTime() > beforePause &&
                        (!probeSlot || probePaintedTime() > probeBeforePause) &&
                        counters().every((source, index) => source.frames > pausedCounts[index]), 'The live inputs or waveform did not advance after resuming');
                    check.resumeToPaintMs = performance.now() - resumed;
                    check.passed = true;
                } catch (error) {
                    check.passed = false;
                    check.error = error.message;
                } finally {
                    if (app.workspace.focusState?.id === widget.id) app.workspace.fitWidget(widget.id);
                    app.workspace._select(selected);
                    app.workspace.activate(activeWidget);
                    if (app.service.paused) document.getElementById('btn-pause').click();
                    if (panelWasHidden && !panel.hidden) toggle.click();
                    if (!view.vp.time.autoFollow) view.followLatest();
                    await new Promise(resolve => setTimeout(resolve, 250));
                    check.after = bounds();
                    check.removedFromPlotClockMs = pausedTotal() - pausedBefore;
                    check.finished = performance.now();
                    previousFrame = undefined;
                }
            }
        }
        const interactionWork = liveInteractions && exerciseWorkspace();
        let scheduledSerialBytes;
        if (worker) worker.postMessage({ start: inputEpoch });
        else if (!liveCapture) ({ scheduledSerialBytes } = await benchmarkRequest('start', { epochMs: inputEpoch }));
        await new Promise(resolve => setTimeout(resolve, measureEnds - performance.now()));
        await interactionWork;
        const steadySeconds = seconds - interactions.reduce((total, range) =>
            total + Math.max(0, Math.min(range.finished, measureEnds) - range.started) / 1000, 0);
        if (!liveCapture) await Promise.race([inputComplete, new Promise(resolve => setTimeout(resolve, 1000))]);
        if (scheduledSerialBytes) {
            const receivedAllSerial = () => counters().slice(0, 2)
                .every(({ bytes }, index) => bytes >= scheduledSerialBytes[index]);
            const deadline = performance.now() + 1500;
            while (!receivedAllSerial() && performance.now() < deadline)
                await new Promise(resolve => setTimeout(resolve, 10));
            if (counters().slice(0, 2).some(({ bytes }, index) => bytes !== scheduledSerialBytes[index]))
                throw new Error('The replay did not deliver its exact serial byte count');
        }
        if (workerError) throw new Error(workerError);
        if (stftTransport === 'websocket' && !stftSocket.turnaround.length && workerProfile)
            throw new Error('No live STFT replies were received over WebSocket during the measured interval');
        if (!liveCapture && deliveredPcm !== sourceBlocks * pcmBlock) throw new Error('The replay did not deliver its complete input');
        if (!webTrial && app.python.state !== 'bound') throw new Error('Backend disconnected during replay');
        const expected = webTrial ? 'worker/stft' : nodeBackend ? 'node/stft' : 'python/stft';
        if (plottedBackends.size !== 1 || !plottedBackends.has(expected))
            throw new Error('Expected advancing ' + expected + ' heatmaps. Observed ' +
                ([...plottedBackends].join(', ') || 'none') + '. ' + (watch.spectrogram.error || watch.spectrogram.message));
        if (badGrids.size) throw new Error('Unexpected window/rows/columns/hop ' + [...badGrids].join(', '));
        if (visible() !== widgetNames.length) throw new Error('Widget visibility changed during replay');
        const stream = watch.spectrogram.stream;
        const probeStart = Math.floor((deliveredPcm - stream.windowPoints - stream.hop) / stream.hop) * stream.hop;
        const ready = performance.now() + 2000;
        while (!stream.columns.has(probeStart) && performance.now() < ready)
            await new Promise(resolve => requestAnimationFrame(resolve));
        const probeColumn = stream.columns.get(probeStart);
        if (!probeColumn && !liveInteractions) throw new Error('The end-of-input STFT probe did not arrive');
        const finalCounters = counters(), finalPcm = deliveredPcm;
        if (workerProfile) {
            await pendingMemorySample;
            await sampleMemory('end-of-measurement', performance.now());
        }
        const hardware = liveCapture ? await diagnostics() : null;

        const summary = values => {
            const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
            const quantile = q => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
            return { samples: sorted.length, p50: quantile(.5), p95: quantile(.95), max: sorted.at(-1) ?? null };
        };
        if (target && !injections.length) throw new Error('Latency injection never found a newer ready result');
        const currentPresentation = latency.summary(performance.now());
        const presentationEvents = latency.events().filter(event => active(event.at));
        const presentation = latencyMode && { mode: latencyMode, target: latencyStallWidget, injections: injections.length,
            recoveryMs: summary(injections.map(event => event.recovered - event.started)),
            monitorMs: summary(sampleCosts), panelMs: summary(panelCosts), heapSamples,
            widgets: widgetNames.map(id => {
                const samples = presentationSamples.get(id) ?? [];
                const row = currentPresentation.find(widget => widget.id === id);
                const counts = presentationCounts.get(id);
                return { id, title: row?.title, effectiveRate: samples.length / steadySeconds,
                    queueMs: summary(samples.map(point => point.queue)), readyToPaintMs: summary(samples.map(point => point.paint)),
                    endToEndMs: summary(samples.map(point => point.lag)), drawMs: summary(samples.map(point => point.draw)),
                    maxWaitMs: row?.maxWaitMs, status: row?.status, tracks: row?.tracks,
                    longStalls: counts?.['long-stall'] ?? 0,
                    promotions: counts?.['priority-up'] ?? 0, demotions: counts?.['priority-down'] ?? 0 };
            }), events: presentationEvents };
        const profileStart = performance.timeOrigin + measureStarts;
        const profileEnd = performance.timeOrigin + measureEnds;
        const browserMetrics = jobs => {
            const complete = jobs.filter(job => job.finished >= profileStart && job.finished < profileEnd);
            const measure = get => summary(complete.map(get));
            return { jobs: complete.length, failed: complete.filter(job => job.failed).length,
                busyPercent: 100 * jobs.reduce((total, job) =>
                    total + Math.max(0, Math.min(profileEnd, job.finished) - Math.max(profileStart, job.started)),
                    0) / (profileEnd - profileStart),
                dispatchToWorkerMs: measure(job => job.received - job.sent),
                workerQueueMs: measure(job => job.started - job.received),
                executionMs: measure(job => job.finished - job.started),
                returnToMainMs: measure(job => job.delivered - job.finished),
                pendingAtDispatch: measure(job => job.pending) };
        };
        const browserWorkers = browserWorkerEntries.filter(job => Number.isFinite(job.started) && Number.isFinite(job.finished));
        const resourceEntries = workerProfile ? performance.getEntriesByType('resource')
            .filter(entry => entry.name.startsWith(location.origin + '/api/v3/analysis') && active(entry.startTime) &&
                entry.requestStart > 0 && entry.responseEnd > 0) : [];
        const resourceByUrl = new Map(resourceEntries.map(entry => [entry.name, entry]));
        const stftStages = reads => {
            const stage = get => summary(reads.map(read => get(read, resourceByUrl.get(read.resource))));
            return { totalMs: stage(read => read.replied - read.started),
                beforeRequestMs: stage((read, resource) => resource?.requestStart - read.started),
                requestToHeadersMs: stage((read, resource) => resource?.responseStart - resource?.requestStart),
                serverMs: stage((read, resource) => resource?.serverTiming.find(timing => timing.name === 'analysis')?.duration),
                bodyMs: stage((read, resource) => resource?.responseEnd - resource?.responseStart),
                responseToResultMs: stage((read, resource) => read.replied - resource?.responseEnd),
                headersToCallbackMs: stage((read, resource) => read.headersDelivered - resource?.responseStart),
                responseToBodyCallbackMs: stage((read, resource) => read.bodyDelivered - resource?.responseEnd),
                decodeToResultMs: stage(read => read.replied - read.bodyDelivered) };
        };
        let xyProbe, xyVerification;
        if (xyExactInput) {
            const { task, values, blocks } = xyExactInput;
            const expected = S.pairSpectrum(task.segments, task.options);
            const bins = expected[task.view];
            if (expected.blocks !== blocks || bins.length !== values.length)
                throw new Error('Lissajous Worker and direct calculation returned different spectrum sizes or block counts');
            let maxError = 0, verifiedBins = 0;
            for (let i = 0; i < bins.length; i++) {
                const predicted = bins[i], observed = values[i];
                if (Number.isNaN(predicted) && Number.isNaN(observed)) continue;
                const difference = Math.abs(predicted - observed);
                const error = task.view === 'phase' ? Math.min(difference, Math.abs(difference - 2 * Math.PI)) : difference;
                if (!Number.isFinite(error) || error > 1e-9 * Math.max(1, Math.abs(predicted)))
                    throw new Error(`Lissajous ${task.view} bin ${i} differs between Worker and direct FFT: ${observed} / ${predicted}`);
                maxError = Math.max(maxError, error);
                verifiedBins++;
            }
            xyVerification = { bins: bins.length, verifiedBins, maxError, blocks, runLengths: task.segments.map(({ x }) => x.length) };
        }
        if (xy) {
            const sample = () => {
                xy.resetSpectrum();
                xy.renderNow(true);
                return xy.spectra.map(({ pair, samples, recovered, fftSize, blocks, rate, values }) =>
                    ({ x: pair.x, y: pair.y, samples, recovered, fftSize, blocks, rate, values: Array.from(values) }));
            };
            xyProbe = sample();
            const frames = xy.frames, originalCopy = frames.copyChannel;
            if (frames.sourceHistories?.size && originalCopy && !Object.hasOwn(frames, 'copyChannel')) {
                const wasPaused = xy.isPaused;
                xy.setPaused(true);
                try {
                    const historical = sample();
                    frames.copyChannel = (channel, start, end) => Float64Array.from({ length: end - start },
                        (_, index) => frames.getValue(channel, start + index));
                    const scalar = sample();
                    if (!historical.some(result => result.blocks >= 2) || JSON.stringify(scalar) !== JSON.stringify(historical))
                        throw new Error('Lissajous bulk and scalar spectrum values differ on the same retained window');
                    xyVerification = { ...xyVerification, historicalScalarExact: true };
                } finally {
                    delete frames.copyChannel;
                    xy.setPaused(wasPaused);
                }
            }
        }
        coverages.sort((a, b) => a - b);
        const steadyColumnCoverage = {
            samples: coverages.length, p05: coverages[Math.ceil(.05 * coverages.length) - 1] ?? null,
            p50: coverages[Math.ceil(.5 * coverages.length) - 1] ?? null
        };
        let pausedWavelet;
        if (frequencyBand) {
            const original = watch.settings;
            const settings = { ...original, viewMode: 'phase', computeWindowPoints: computePoints };
            app.widgets.widgets.get(waveletId).settings = settings;
            watch.setSettings(settings);
            const start = performance.now();
            document.getElementById('btn-pause').click();
            while (performance.now() - start < 15000 && (!watch.waveletDrawSnapshot || watch.waveletDrawSnapshot.result.stft))
                await new Promise(resolve => requestAnimationFrame(resolve));
            const readPaused = timestamp => {
                const paused = watch.waveletDrawSnapshot;
                const computed = paused?.result;
                if (!computed || computed.stft || !computed.frequencies.length) throw new Error(watch.wavelet.error || watch.wavelet.message);
                if (computed.frequencies[0] < frequencyBand[0] - 1e-8 || computed.frequencies.at(-1) > frequencyBand[1] + 1e-8)
                    throw new Error('Paused wavelet coefficients use the wrong frequency range');
                if (computed.computeEngine && computed.computeEngine !== expectedComputeEngine)
                    throw new Error('Unexpected paused compute engine ' + computed.computeEngine);
                return { firstPaintMs: performance.now() - timestamp, engine: computed.computeEngine ?? computed.engine ?? 'worker',
                    range: paused.coverage, rows: computed.frequencies.length, columns: computed.columns,
                    referenceCells: computed.reference.reduce((sum, value) => sum + value, 0),
                    missingCells: computed.magnitude.reduce((sum, value) => sum + Number(!Number.isFinite(value)), 0),
                    coefficientProbe: {
                        frequencies: Array.from(computed.frequencies), positions: Array.from(computed.positions ?? []),
                        magnitude: Array.from(computed.magnitude), phase: Array.from(computed.phase ?? []),
                        reference: Array.from(computed.reference), runs: computed.runs
                    } };
            };
            pausedWavelet = readPaused(start);
            const before = watch.waveletDrawSnapshot;
            const stop = watch.range[0] + Math.min(1, (watch.range[1] - watch.range[0]) * .9);
            const jumped = performance.now();
            const selected = [watch.range[0], stop];
            watch.setZoom(selected, null, 'history');
            const moved = () => watch.waveletDrawSnapshot !== before && watch.waveletDrawSnapshot?.selection &&
                watch.waveletDrawSnapshot.selection.every((value, index) => Math.abs(value - selected[index]) < 1 / pcmRate + 1e-9);
            while (performance.now() - jumped < 5000 && !moved())
                await new Promise(resolve => requestAnimationFrame(resolve));
            if (!moved()) throw new Error('Paused history did not paint the requested range. ' + watch.wavelet.error);
            pausedWavelet.history = readPaused(jumped);
        }
        let history;
        const hardwareChecks = liveCapture ? { diagnostics: hardware } : undefined;
        const liveColumnBeforeHistory = watch.waveletDrawSnapshot?.lastColumnEnd ?? -Infinity;
        const verifyRetainedCapture = async () => {
            if (verifyHistory) {
                if (webTrial || !mixedViews.length) throw new Error('History check requires a bound multi-source waveform');
                const { id, view } = interactionView;
                app.widgets.activate(id);
                if (!app.service.paused) document.getElementById('btn-pause').click();
                const timeout = performance.now() + 10000;
                while (!app.tools.canNavigate() && performance.now() < timeout)
                    await new Promise(resolve => requestAnimationFrame(resolve));
                const widget = app.widgets.widgets.get(id), frames = widget.source.frames;
                const channel = probeSlot ? liveProbeChannel : widget.settings.channels.findIndex(item => item?.visible);
                let index = Math.floor(frames.length / 2), value;
                while (index < frames.length && !Number.isFinite(value = frames.getValue(channel, index))) index++;
                const time = frames.timestampAt(index);
                if (!app.tools.canNavigate() || !Number.isFinite(time) || !view.jumpToFrame(index))
                    throw new Error('Could not open retained waveform history');
                if (!(view._drawState?.aligned?.first <= time && time <= view._drawState?.aligned?.last))
                    throw new Error('Paused waveform did not paint the requested time');
                app.tools.syncSources({ referenceId: id });
                app.tools.selectedChannels = new Set([channel]);
                document.getElementById('monitor-search-query').value = String(S.transformChannelValue(value, widget.settings.channels[channel]));
                document.getElementById('monitor-search-tolerance').value = '0';
                if (!await app.tools.requestSearch()) throw new Error('Paused waveform search did not find a retained sample');
                const retained = widget.source.frames, position = retained.indexAtTimeBoundary(time);
                const options = { timestamps: true, syncStates: true };
                const row = S.synchronizedCsvRow(retained, [channel], position, options);
                const csv = await app.python.runAnalysis({ kind: 'workspace-sync', operation: 'workspace-csv',
                    key: retained.backendWorkspaceKey, token: retained.backendCursor.token, head: retained.head,
                    start: position, end: position + 1, indices: [channel], ...options });
                if (csv !== row || retained.getValue(channel, position) !== value)
                    throw new Error('Retained value and backend CSV disagree');
                history = { waveform: id, retainedRows: retained.length, searchedChannel: channel + 1,
                    historicalViewport: true, searchMatch: true, csvExact: true };
            }
            if (liveCapture) {
                if (pcm.dataEngine.pcmSource.sampleRate.rate !== pcmRate ||
                    finalCounters.some(({ frames }, index) => frames <= initial[index].frames))
                    throw new Error('Expected each connected source to advance, including negotiated 48 kHz PCM');
            }
            if (liveCapture && verifyHistory) {
                const beforePause = counters().map(source => source.frames);
                await new Promise(resolve => setTimeout(resolve, 650));
                if (counters().some((source, index) => source.frames !== beforePause[index]))
                    throw new Error('Samples entered the retained buffers during manual pause');
                const mix = interactionView.view;
                const beforeColumn = liveColumnBeforeHistory;
                const beforeTime = mix._drawState?.aligned?.last ?? -Infinity;
                const stftHistoryOrdinal = watch.historyOrdinal;
                const resume = performance.now();
                document.getElementById('btn-pause').click();
                // Searching can move the spectrogram to a retained time. Capture resumes
                // independently of that view, so return it to live before timing new columns.
                if (stftHistoryOrdinal != null) watch.followLatest();
                try {
                    await waitFor(() => counters().every((source, index) => source.frames > beforePause[index]) &&
                        watch.waveletDrawSnapshot?.result?.stft && watch.waveletDrawSnapshot.lastColumnEnd > beforeColumn &&
                        mix._drawState?.aligned?.last > beforeTime,
                    'Sources or plots did not resume after pausing');
                } catch (error) {
                    const stft = watch.spectrogram;
                    throw new Error(error.message + ': ' + JSON.stringify({ beforePause,
                        frames: counters().map(source => source.frames), beforeColumn,
                        column: watch.waveletDrawSnapshot?.lastColumnEnd, beforeTime, time: mix._drawState?.aligned?.last,
                        stft: { paused: watch.isPaused, showing: watch.showingStft, rawSamples: watch.frames.length,
                            error: stft.error, message: stft.message, pending: Boolean(stft.request),
                            requested: stft.requestedWindow?.eligibleColumnEnd, ready: stft.liveProgress?.position,
                            columns: stft.stream?.columns.size } }));
                }
                const resumedMs = performance.now() - resume;
                const liveDraws = mix.completedDraws, last = mix._drawState.aligned.last;
                if (!mix.jumpToFrame(Math.floor(mix.frames.length / 2))) throw new Error('Could not move the live waveform into history');
                await waitFor(() => !mix.vp.time.autoFollow && mix.completedDraws > liveDraws && mix._drawState?.aligned?.last < last,
                    'Could not paint the live waveform history');
                const live = performance.now();
                const previous = mix.completedDraws;
                mix.followLatest();
                await waitFor(() => mix.vp.time.autoFollow && mix.completedDraws > previous &&
                    mix._drawState?.traces?.some(trace => trace.points.length), 'The live waveform did not redraw after returning to the latest point');
                const followLatestMs = performance.now() - live;
                Object.assign(hardwareChecks, { pausePreservedCounters: true, resumedMs, followLatestMs,
                    stftFollowedLatestAfterHistory: stftHistoryOrdinal != null });
                if (probeSlot) {
                    const probeFrames = () => probeSlot.capture.numericSource.parser.frameCount;
                    const frames = mix.frames, probeStream = probeSlot.adapter.stream;
                    await waitFor(() => Number.isFinite(probePaintedTime()), 'No live probe trace was painted');
                    const disconnect = performance.now(), beforeClose = probePaintedTime();
                    const closedAt = app.workspaceChannels.plotTime(performance.timeOrigin + disconnect);
                    const gapTime = closedAt + app.workspaceChannels.holdMs + 250;
                    await probeSlot.adapter.disconnect();
                    const stoppedFrames = probeFrames();
                    const beforeGap = counters().slice(0, 2).map(source => source.frames);
                    await new Promise(resolve => setTimeout(resolve, app.workspaceChannels.holdMs + app.workspaceChannels.waitMs + 750));
                    if (probeFrames() !== stoppedFrames || counters().slice(0, 2).some((source, index) => source.frames <= beforeGap[index]))
                        throw new Error('Closing the probe did not isolate its capture from the two live serial inputs');
                    const reopen = performance.now();
                    await probeSlot.adapter.connect(probeSlot.settings);
                    await waitFor(() => probeFrames() > stoppedFrames && probePaintedTime() > gapTime &&
                        frames.timestampAt(frames.length - 1) > gapTime, 'No new global probe points appeared after reconnecting');
                    const gapIndex = frames.indexAtTimeBoundary(gapTime);
                    const time = frames.timestampAt(gapIndex), gapValue = frames.getValue(liveProbeChannel, gapIndex);
                    hardwareChecks.probeReconnect = { channel: liveProbeChannel + 1, beforeClose,
                        downMs: reopen - disconnect, reconnectToPaintMs: performance.now() - reopen,
                        paintedThrough: probePaintedTime(), gapTime: time, gapMissing: !Number.isFinite(gapValue),
                        archiveStreamReused: probeSlot.adapter.stream === probeStream };
                    if (!Number.isFinite(time) || Number.isFinite(gapValue)) throw new Error('The global probe trace filled the unplugged interval');
                }
                if (workerProfile) await sampleMemory('before-clear', performance.now());
                const oldEpoch = app.service.epoch, clear = performance.now();
                document.getElementById('btn-clear').click();
                try {
                    await waitFor(() => app.service.epoch !== oldEpoch && counters().every(source => source.frames > 0) &&
                        watch.waveletDrawSnapshot?.result?.stft && mix._drawState?.traces?.some(trace => trace.points.length),
                    'Plots did not recover after clearing capture buffers');
                    hardwareChecks.clearToPaintMs = performance.now() - clear;
                } catch (error) {
                    if (!reportClearCheck) throw error;
                    hardwareChecks.clearCheckError = error.message;
                    hardwareChecks.afterClear = { epochAdvanced: app.service.epoch !== oldEpoch, counters: counters(),
                        stftReady: Boolean(watch.waveletDrawSnapshot?.result?.stft),
                        waveformReady: Boolean(mix._drawState?.traces?.some(trace => trace.points.length)),
                        spectrogramStatus: watch.spectrogram.error || watch.spectrogram.message || null };
                }
                if (workerProfile) await sampleMemory('after-clear', performance.now());
            }
        };
        try {
            await verifyRetainedCapture();
        } catch (error) {
            if (!liveInteractions) throw error;
            hardwareChecks.historyOrResumeError = error.message;
            hardwareChecks.afterHistory = await diagnostics().catch(probeError => ({ error: probeError.message }));
            if (app.service.paused) document.getElementById('btn-pause').click();
        }
        return {
            requestedEngine: engine, plottedEngine: expected, updates, steadySeconds,
            effectiveUpdatesPerSecond: updates / steadySeconds, lastCellLagMs: summary(lags), windowTailLagMs: summary(tailLags),
            publishedColumnsPerSecond: publishedColumns / steadySeconds,
            coefficientProbe: probeColumn ? { first: probeStart, magnitudes: Array.from(probeColumn.magnitude),
                phases: Array.from(probeColumn.phase) } : null,
            pausedWavelet, history,
            wavelet: { ...latest, maxColumnCoverage, firstNearFullWindowMs, steadyColumnCoverage,
                interiorMissingColumns: summary(interiorMissingColumns), unavailableRightColumns: summary(unavailableRightColumns),
                computeMs: summary(computeMs), roundTripMs: summary(roundTripMs),
                inputLagMs: summary(inputLagMs), newPaintCellLagMs: summary(paintCellLagMs),
                requestBytes: summary(requestBytes), requestTransitMs: summary(requestTransitMs),
                serverHandlingMs: summary(serverHandlingMs), replyTransitMs: summary(replyTransitMs), paintMs: summary(paintMs) },
            animationIntervalMs: summary(frameGaps), longTaskMs: summary(longTasks), fftDraws,
            ...(xy && { lissajous: { prepareMs: summary(xyPrepareMs), sampleLagMs: summary(xyLagMs),
                effectiveUpdatesPerSecond: xyUpdates / steadySeconds, probe: xyProbe, verification: xyVerification,
                stages: Object.fromEntries([...new Set(xyStageSamples.map(({ path }) => path))].map(path => {
                    const matching = xyStageSamples.filter(sample => sample.path === path);
                    return [path, Object.fromEntries(Object.keys(matching[0]).filter(key => key !== 'path')
                        .map(key => [key, summary(matching.map(sample => sample[key]))]))];
                })) } }),
            ...(workerProfile && { memoryBreakdown }),
            ...(liveInteractions && { sourceTimeline, interactions: interactions.map(({ started, finished, ...check }) =>
                ({ seconds: (started - measureStarts) / 1000, durationMs: finished - started, ...check })),
                slowPaints: slowPaints.sort((a, b) => b.readyToPaintMs - a.readyToPaintMs).slice(0, 15).map(paint => ({
                    ...paint, at: paint.at - measureStarts,
                    longTasks: longTaskSpans.filter(task => task.start <= paint.at && task.start + task.duration >= paint.at - paint.readyToPaintMs)
                        .map(task => ({ start: task.start - measureStarts, duration: task.duration })),
                    workspaceExchanges: workspaceExchanges.filter(exchange => exchange.started <= paint.at &&
                        exchange.finished >= paint.at - paint.readyToPaintMs)
                        .map(exchange => ({ start: exchange.started - measureStarts, duration: exchange.finished - exchange.started }))
                })) }),
            ...(workerProfile && { waveformStages: Object.fromEntries(waveformStages.map(({ id, timings }) =>
                [id, Object.fromEntries(Object.entries(timings).map(([stage, values]) => [stage,
                    { ...summary(values), total: values.reduce((sum, value) => sum + value, 0) }]))])) }),
            ...(workerProfile && { stftDelivery: { live: stftStages(stftReads.filter(read => read.live)),
                history: stftStages(stftReads.filter(read => !read.live)), readyToPaintMs: summary(stftReadyToPaintMs),
                socket: { turnaroundMs: summary(stftSocket.turnaround), replyToBrowserMs: summary(stftSocket.replyToBrowser),
                    serverMs: summary(stftSocket.server), fallback: stftSocket.fallback } } }),
            ...(Number.isFinite(profileOriginUs) && { profiledLongTasks }),
            workspaceSync: { captureReadsEnabled: app.python.workspaceCaptureReads === true, referencedFrames, staleReferences,
                plots: mixedLags.map(item => ({
                    id: item.id,
                    synchronizedMs: summary(item.synchronizedMs), paintedMs: summary(item.paintedMs),
                    ...(workerProfile && { sampleLagMs: summary(item.sampleLagMs), renderMs: summary(item.renderMs),
                        collectSeriesMs: summary(item.collectSeriesMs), prepareLiveFrameMs: summary(item.prepareLiveFrameMs),
                        publishToDrawMs: summary(item.publishToDrawMs), replyToDrawMs: summary(item.replyToDrawMs),
                        stalePreparedDraws: item.stalePreparedDraws,
                        effectiveUpdatesPerSecond: item.updates / steadySeconds,
                        workerPaints: item.workerPaints, workerFallbacks: item.workerFallbacks })
                })),
                ...(workerProfile && { exchanges: workspaceExchanges.length,
                    sources: Object.fromEntries(workspaceSourceCounts),
                    inputPendingRequests: workspaceExchanges.reduce((total, item) => total + item.inputPending, 0),
                    serialReadyLagMs: serialReadyLagMs.map(summary),
                    packMs: summary(workspaceExchanges.map(item => item.submitted - item.started)),
                    transportMs: summary(workspaceExchanges.map(item => item.replied - item.submitted)),
                    networkMs: summary(workspaceExchanges.map(item => resourceByUrl.get(item.resource)?.duration)),
                    responseToPageMs: summary(workspaceExchanges.map(item => item.replied - resourceByUrl.get(item.resource)?.responseEnd)),
                    applyMs: summary(workspaceExchanges.map(item => item.finished - item.replied)) }) },
            ...(workerProfile && { browser: { historyWorkerPeak: app.service.workerPool.peakWorkers,
                workers: Object.entries(Object.groupBy(browserWorkers, job => job.worker)).map(([worker, jobs]) => ({
                    worker, ...browserMetrics(jobs),
                    operations: Object.fromEntries(Object.entries(Object.groupBy(jobs, job => job.operation))
                        .map(([operation, entries]) => [operation, browserMetrics(entries)]))
                })),
                analysisResources: { beforeRequestMs: summary(resourceEntries.map(entry => entry.requestStart - entry.startTime)),
                    requestToHeadersMs: summary(resourceEntries.map(entry => entry.responseStart - entry.requestStart)),
                    responseBodyMs: summary(resourceEntries.map(entry => entry.responseEnd - entry.responseStart)) } } }),
            analysisJobs: Object.fromEntries([...analysisJobs].map(([kind, entries]) => [kind,
                Object.fromEntries(['encodeMs', 'totalMs', 'computeMs', 'inputBytes', 'outputBytes']
                    .map(field => [field, summary(entries.map(entry => entry[field]))]))])),
            ...(presentation && { presentation }),
            visibleWidgets: visible(), widgetNames, workspaceZoom: app.workspace.zoom,
            synchronizedRows: app.workspaceChannels.numericSource.frames.length,
            sources: finalCounters.map((value, index) => ({
                ...value, steadyFrames: value.frames - initial[index].frames,
                steadyErrors: value.errors - initial[index].errors
            })),
            scheduledPcmSamples: liveCapture ? null : sourceBlocks * pcmBlock, deliveredPcmSamples: finalPcm,
            viewport: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio },
            waveletErrors: [...waveletErrors],
            ...(liveCapture ? { liveCapture: hardwareChecks } :
                backendCapture && { backendCapture: await benchmarkRequest('diagnostics') })
        };
    } finally {
        latency.painted = painted;
        latency.observe = observe;
        latency.event = event;
        controller.onLatencySample = samplePresentation;
        worker?.terminate();
        if (frameHandle !== undefined) cancelAnimationFrame(frameHandle);
        observer?.disconnect();
        watch.renderNow = render;
        app.python.request = request;
        app.python.onAnalysisTiming = analysisTiming;
        app.python.runAnalysis = runAnalysis;
        app.python.fetchRequest = fetchRequest;
        S.onBrowserWorkerTiming = browserWorkerTiming;
        if (xy) {
            xy.updateSpectra = xyUpdate;
            xy.renderNow = xyRender;
        }
        if (workerProfile) {
            S.WorkspaceSyncClient.prototype.exchange = exchange;
            for (const item of mixedLags) {
                item.view.draw = item.draw;
                item.view._collectWindowSeries = item.collectSeries;
                if (item.prepareLiveFrame) item.view._prepareLiveTimeFrame = item.prepareLiveFrame;
            }
        }
        for (const { restore } of waveformStages) for (const action of restore) action();
    }
}
