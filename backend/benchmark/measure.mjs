export async function runInBrowser(options) {
    const S = globalThis.SerialPlotter, app = S.application;
    const { workspace, accessCode, engine, pcmSource, secondSerial, waveletId, pcmRate, pcmBlock,
        workerCode, sourceBlocks, warmup, seconds, backendCapture, frequencyBand, computePoints, expectedComputeEngine,
        webTrial, stftWindow, nodeBackend, workspaceRelay, workerProfile, workspaceOmitSource } = options;
    const paired = webTrial ? null : await app.python.bind(location.origin, accessCode);
    if (!webTrial && paired.engine !== engine) throw new Error('Paired backend selected ' + paired.engine);
    if (workspaceRelay) app.python.workspaceCaptureReads = false;
    app.applyConfig(workspace);
    const pcm = app.serialSources.get(pcmSource).capture;
    const serialB = app.serialSources.get(secondSerial).capture;
    const benchmarkRequest = async (route, body) => {
        const headers = { Authorization: 'Bearer ' + paired.session };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetch('/api/benchmark/' + route, body === undefined ? { headers }
            : { method: 'POST', headers, body: JSON.stringify(body) });
        if (!response.ok) throw new Error('Backend fixture request failed: ' + response.status);
        return response.json();
    };
    if (backendCapture) {
        document.getElementById('btn-connect').click();
        const sourceIds = ['primary', secondSerial, pcmSource];
        const deadline = performance.now() + 5000;
        while (!sourceIds.every(id => app.python.sources.get(id)?.connected)) {
            if (performance.now() > deadline) throw new Error('Replay sources failed to connect');
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    } else {
        pcm.dataEngine.setAudioInput(true, 2);
        pcm.dataEngine.pcmSource.sampleRate.rate = pcmRate;
        app.widgets.rebindEngineSources(pcm);
    }
    await Promise.all([app.service, serialB, pcm].flatMap(capture =>
        [...capture.sources].map(source => source.ready)));
    for (const model of workspace.widgets) {
        if (model.type !== 'wave') continue;
        const widget = app.widgets.widgets.get(model.id);
        widget.settings.channels = structuredClone(model.settings.channels);
        app.widgets.applySettings(widget);
    }
    app.workspace.fitAll();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const watch = app.widgets.widgets.get(waveletId).view;
    const fftView = app.widgets.widgets.get('wave-26').view;
    const mixedViews = workspace.widgets.filter(widget =>
        widget.type === 'wave' && widget.settings.connectionSource === 'workspace').map(({ id }) =>
        ({ id, view: app.widgets.widgets.get(id)?.view })).filter(({ view }) => view?.displayMode === 'time');
    const mixedLags = mixedViews.map(({ id, view }) => ({ id, view, draw: view.draw,
        collectSeries: view._collectWindowSeries, prepareLiveFrame: view._prepareLiveTimeFrame,
        synchronizedMs: [], paintedMs: [], sampleLagMs: [], renderMs: [], collectSeriesMs: [], prepareLiveFrameMs: [],
        lastSample: NaN, updates: 0 }));
    const widgetNames = [...app.widgets.widgets.keys()];
    const visible = () => [...app.widgets.widgets.values()]
        .filter(widget => widget.intersecting && widget.element.getBoundingClientRect().width > 0).length;
    if (visible() !== widgetNames.length)
        throw new Error('Expected all ' + widgetNames.length + ' controls in the viewport, found ' + visible());

    const sources = [
        ['JustFloat A', app.service, app.service.dataEngine.arraySource],
        ['JustFloat B', serialB, serialB.dataEngine.arraySource],
        ['Stereo PCM', pcm, pcm.dataEngine.pcmSource]
    ];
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
        const active = time => time >= measureStarts && time < measureEnds;
        const analysisJobs = new Map();
        const workspaceExchanges = [], currentExchanges = new Map(), serialReadyLagMs = [[], []];
        const browserWorkerEntries = [], workspaceSourceCounts = new Map();
        let fetchProfile, resourceNumber = 0;
        if (workerProfile) {
            S.onBrowserWorkerTiming = entry => browserWorkerEntries.push(entry);
            performance.setResourceTimingBufferSize(32768);
            app.python.fetchRequest = function(url, ...args) {
                if (!fetchProfile) return fetchRequest.call(this, url, ...args);
                const tagged = new URL(url);
                tagged.searchParams.set('benchmarkWorkspace', String(++resourceNumber));
                fetchProfile.resource = tagged.href;
                return fetchRequest.call(this, tagged, ...args);
            };
            S.WorkspaceSyncClient.prototype.exchange = async function(capture, state, connections, ...args) {
                const profile = { started: performance.now(), requests: 0, inputPending: 0 };
                currentExchanges.set(state.key, profile);
                const inputs = workspaceOmitSource ? connections?.filter(({ settings }) => settings.id !== workspaceOmitSource) : connections;
                try { return await exchange.call(this, capture, state, inputs, ...args); }
                finally {
                    profile.finished = performance.now();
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
                item.view._collectWindowSeries = timeViewCall(item.collectSeries, item.collectSeriesMs);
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
            if (profile) {
                profile.submitted ??= performance.now();
                profile.requests++;
                profile.inputPending += Number(Boolean(task.inputPending));
                if (active(profile.submitted)) for (const source of task.sources ?? []) {
                    const count = workspaceSourceCounts.get(source.id) ?? { requests: 0, referencedFrames: 0 };
                    count.requests++;
                    if (source.captureRead) count.referencedFrames += source.captureRead.end - source.captureRead.first;
                    workspaceSourceCounts.set(source.id, count);
                }
            }
            const direct = active(performance.now()) && collect
                ? task.sources?.reduce((count, source) => count +
                    (source.captureRead ? source.captureRead.end - source.captureRead.first : 0), 0) : 0;
            try {
                fetchProfile = profile;
                const work = runAnalysis.call(this, task, ...args);
                fetchProfile = null;
                const reply = await work;
                referencedFrames += direct || 0;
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
        const newestOrdinal = time => Math.min(sourceBlocks,
            Math.max(0, Math.floor((time - inputStarts) / period))) * pcmBlock - 1;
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
        const requestTransitMs = [], replyTransitMs = [], serverHandlingMs = [], requestBytes = [];
        const plottedBackends = new Set(), badGrids = new Set(), waveletErrors = new Set();
        app.python.request = async function(header, ...args) {
            const start = performance.now();
            const profile = header.cmd === 'wavelet' && active(start);
            if (profile) header = { ...header, clientSentMs: performance.timeOrigin + start };
            try {
                const reply = await request.call(this, header, ...args);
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
            for (const entry of list.getEntries()) if (active(entry.startTime)) longTasks.push(entry.duration);
        });
        observer.observe({ type: 'longtask' });
        function probe(now) {
            if (backendCapture) {
                deliveredPcm = pcm.dataEngine.pcmSource.parser.frameCount;
                if (deliveredPcm === sourceBlocks * pcmBlock) completeInput();
            }
            // Count time spent displaying a stale cell, including transport and page backlog.
            if (active(now)) {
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
                const newestTime = inputEpoch + 1000 * newestOrdinal(now) / pcmRate;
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
                    if (Number.isFinite(last)) synchronizedMs.push(Math.max(0, newestTime - last));
                    const painted = view._drawState?.aligned?.last;
                    if (Number.isFinite(painted)) paintedMs.push(Math.max(0, newestTime - painted));
                    if (Number.isFinite(lastSample)) sampleLagMs.push(Math.max(0, newestTime - lastSample));
                }
                fftDraws = fftView.completedSpectrumDraws - initialFftDraws;
            }
            frameHandle = requestAnimationFrame(probe);
        }
        frameHandle = requestAnimationFrame(probe);
        let scheduledSerialBytes;
        if (worker) worker.postMessage({ start: inputEpoch });
        else ({ scheduledSerialBytes } = await benchmarkRequest('start', { epochMs: inputEpoch }));
        await new Promise(resolve => setTimeout(resolve, measureEnds - performance.now()));
        await Promise.race([inputComplete, new Promise(resolve => setTimeout(resolve, 1000))]);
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
        if (deliveredPcm !== sourceBlocks * pcmBlock) throw new Error('The replay did not deliver its complete input');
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
        if (!probeColumn) throw new Error('The end-of-input STFT probe did not arrive');

        const summary = values => {
            const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
            const quantile = q => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
            return { samples: sorted.length, p50: quantile(.5), p95: quantile(.95), max: sorted.at(-1) ?? null };
        };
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
                    missingCells: computed.magnitude.reduce((sum, value) => sum + Number(!Number.isFinite(value)), 0) };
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
        return {
            requestedEngine: engine, plottedEngine: expected, updates, steadySeconds: seconds,
            effectiveUpdatesPerSecond: updates / seconds, lastCellLagMs: summary(lags), windowTailLagMs: summary(tailLags),
            publishedColumnsPerSecond: publishedColumns / seconds,
            coefficientProbe: { first: probeStart, magnitudes: Array.from(probeColumn.magnitude), phases: Array.from(probeColumn.phase) },
            pausedWavelet,
            wavelet: { ...latest, maxColumnCoverage, firstNearFullWindowMs, steadyColumnCoverage,
                interiorMissingColumns: summary(interiorMissingColumns), unavailableRightColumns: summary(unavailableRightColumns),
                computeMs: summary(computeMs), roundTripMs: summary(roundTripMs),
                inputLagMs: summary(inputLagMs), newPaintCellLagMs: summary(paintCellLagMs),
                requestBytes: summary(requestBytes), requestTransitMs: summary(requestTransitMs),
                serverHandlingMs: summary(serverHandlingMs), replyTransitMs: summary(replyTransitMs), paintMs: summary(paintMs) },
            animationIntervalMs: summary(frameGaps), longTaskMs: summary(longTasks), fftDraws,
            workspaceSync: { captureReadsEnabled: app.python.workspaceCaptureReads === true, referencedFrames, staleReferences,
                plots: mixedLags.map(item => ({
                    id: item.id,
                    synchronizedMs: summary(item.synchronizedMs), paintedMs: summary(item.paintedMs),
                    ...(workerProfile && { sampleLagMs: summary(item.sampleLagMs), renderMs: summary(item.renderMs),
                        collectSeriesMs: summary(item.collectSeriesMs), prepareLiveFrameMs: summary(item.prepareLiveFrameMs),
                        effectiveUpdatesPerSecond: item.updates / seconds,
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
            visibleWidgets: visible(), widgetNames, workspaceZoom: app.workspace.zoom,
            synchronizedRows: app.workspaceChannels.numericSource.frames.length,
            sources: counters().map((value, index) => ({
                ...value, steadyFrames: value.frames - initial[index].frames,
                steadyErrors: value.errors - initial[index].errors
            })),
            scheduledPcmSamples: sourceBlocks * pcmBlock, deliveredPcmSamples: deliveredPcm,
            viewport: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio },
            waveletErrors: [...waveletErrors],
            ...(backendCapture && { backendCapture: await benchmarkRequest('diagnostics') })
        };
    } finally {
        worker?.terminate();
        if (frameHandle !== undefined) cancelAnimationFrame(frameHandle);
        observer?.disconnect();
        watch.renderNow = render;
        app.python.request = request;
        app.python.onAnalysisTiming = analysisTiming;
        app.python.runAnalysis = runAnalysis;
        app.python.fetchRequest = fetchRequest;
        S.onBrowserWorkerTiming = browserWorkerTiming;
        if (workerProfile) {
            S.WorkspaceSyncClient.prototype.exchange = exchange;
            for (const item of mixedLags) {
                item.view.draw = item.draw;
                item.view._collectWindowSeries = item.collectSeries;
                if (item.prepareLiveFrame) item.view._prepareLiveTimeFrame = item.prepareLiveFrame;
            }
        }
    }
}
