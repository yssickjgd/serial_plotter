export async function runInBrowser(options) {
    const S = globalThis.SerialPlotter, app = S.application;
    const { workspace, accessCode, engine, pcmSource, secondSerial, waveletId, pcmRate, pcmBlock,
        workerCode, sourceBlocks, warmup, seconds } = options;
    const paired = await app.python.bind(location.origin, accessCode);
    if (paired.engine !== engine) throw new Error('Paired backend selected ' + paired.engine);
    app.applyConfig(workspace);
    const pcm = app.serialSources.get(pcmSource).capture;
    const serialB = app.serialSources.get(secondSerial).capture;
    pcm.dataEngine.setAudioInput(true, 2);
    pcm.dataEngine.pcmSource.sampleRate.rate = pcmRate;
    app.widgets.rebindEngineSources(pcm);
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
    const widgetNames = [...app.widgets.widgets.keys()];
    const visible = () => [...app.widgets.widgets.values()]
        .filter(widget => widget.intersecting && widget.element.getBoundingClientRect().width > 0).length;
    if (widgetNames.length !== 17 || visible() !== widgetNames.length)
        throw new Error('Expected all 17 controls in the viewport, found ' + visible());

    const sources = [
        ['JustFloat A', app.service, app.service.dataEngine.arraySource],
        ['JustFloat B', serialB, serialB.dataEngine.arraySource],
        ['Stereo PCM', pcm, pcm.dataEngine.pcmSource]
    ];
    // Replay parser idle boundaries against the same input clock. A page that
    // processes two queued blocks late must not invent a different serial gap.
    for (const [, , source] of sources.slice(0, 2)) {
        source.parser.idleTimeout.cancel();
        source.parser.suspendTimers = true;
    }
    const counters = () => sources.map(([name, capture, source]) => ({
        name, bytes: capture.stats.rxBytes, frames: source.parser.frameCount,
        errors: source.parser.failCount ?? 0, retained: source.frames.length
    }));
    const period = 1000 * pcmBlock / pcmRate;
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);
    URL.revokeObjectURL(workerUrl);
    let workerError;
    let frameHandle, observer;
    const render = watch.renderNow, request = app.python.request;
    const analysisTiming = app.python.onAnalysisTiming;
    try {
        await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => { if (data.ready) resolve(); };
            worker.onerror = reject;
            const recording = globalThis.v3Recording?.buffer;
            delete globalThis.v3Recording;
            worker.postMessage({ prepare: sourceBlocks, recording }, recording ? [recording] : []);
        });
        worker.onerror = event => { workerError = event.message; };

        const inputStarts = performance.now() + 150;
        const measureStarts = inputStarts + warmup * 1000;
        const measureEnds = measureStarts + seconds * 1000;
        const inputEpoch = performance.timeOrigin + inputStarts;
        const active = time => time >= measureStarts && time < measureEnds;
        const analysisJobs = new Map();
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
        worker.onmessage = ({ data: { i0, iEnd, x, y, a, b } }) => {
            pcm.receiveAudio([x, y], inputEpoch + 1000 * i0 / pcmRate, pcmRate);
            const stamp = { timestamp: inputEpoch + iEnd, arrival: inputStarts + 1000 * (i0 + pcmBlock) / pcmRate };
            app.service.receive(a, stamp);
            serialB.receive(b, stamp);
            deliveredPcm += x.length;
            if (deliveredPcm === sourceBlocks * pcmBlock) completeInput();
        };

        let lastCell = -1, updates = 0, previousFrame, initial, latest, fftDraws = 0, initialFftDraws;
        const lags = [], inputLagMs = [], paintCellLagMs = [], frameGaps = [], paintMs = [], computeMs = [], roundTripMs = [], longTasks = [];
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
            const returned = render.apply(this, args);
            const snapshot = this.waveletDrawSnapshot, result = snapshot?.result;
            if (this.completedDraws === before || !result?.columns ||
                !this.svg.querySelector('[data-wavelet-canvas], [data-wavelet-tiles] path')) return returned;
            const lastColumn = result.runs.findLast(run => run.until > run.from)?.until - 1;
            const cell = snapshot.windowOrdinal + S.waveletColumnSample(result, lastColumn);
            if (!Number.isSafeInteger(cell) || cell <= lastCell) return returned;
            lastCell = cell;
            if (active(start)) {
                updates++;
                paintCellLagMs.push(1000 * (newestOrdinal(start) - cell) / pcmRate);
                paintMs.push(performance.now() - start);
                if (Number.isFinite(result.computeMs)) computeMs.push(result.computeMs);
                plottedBackends.add(result.engine + '/' + (result.computeEngine ?? 'browser'));
                if (snapshot.windowCount !== 240000 || result.frequencies.length !== 96 || result.columns !== 469 || result.hop !== 512)
                    badGrids.add([snapshot.windowCount, result.frequencies.length, result.columns, result.hop].join('/'));
                latest = { rate: snapshot.rate, rows: result.frequencies.length, columns: result.columns,
                    hop: result.hop, window: snapshot.windowCount, lastCell: cell,
                    edgeExtension: this.settings.edgeExtension, removeDc: this.settings.removeDc };
            }
            return returned;
        };
        observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) if (active(entry.startTime)) longTasks.push(entry.duration);
        });
        observer.observe({ type: 'longtask' });
        function probe(now) {
            // Count time spent displaying a stale cell, including transport and page backlog.
            if (active(now)) {
                if (!initial) {
                    initial = counters();
                    initialFftDraws = fftView.completedSpectrumDraws;
                }
                if (previousFrame !== undefined) frameGaps.push(now - previousFrame);
                previousFrame = now;
                if (lastCell >= 0) lags.push(1000 * (newestOrdinal(now) - lastCell) / pcmRate);
                inputLagMs.push(1000 * (newestOrdinal(now) - deliveredPcm + 1) / pcmRate);
                fftDraws = fftView.completedSpectrumDraws - initialFftDraws;
            }
            frameHandle = requestAnimationFrame(probe);
        }
        frameHandle = requestAnimationFrame(probe);
        worker.postMessage({ start: inputEpoch });
        await new Promise(resolve => setTimeout(resolve, measureEnds - performance.now()));
        await Promise.race([inputComplete, new Promise(resolve => setTimeout(resolve, 1000))]);
        if (workerError) throw new Error(workerError);
        if (deliveredPcm !== sourceBlocks * pcmBlock) throw new Error('The replay did not deliver its complete input');
        if (app.python.state !== 'bound') throw new Error('Backend disconnected during replay');
        const expected = 'v3/' + engine;
        if (plottedBackends.size !== 1 || !plottedBackends.has(expected))
            throw new Error('Expected advancing ' + expected + ' heatmaps. Observed ' +
                ([...plottedBackends].join(', ') || 'none') + '. ' + [...waveletErrors].join('; '));
        if (badGrids.size) throw new Error('Unexpected window/rows/columns/hop ' + [...badGrids].join(', '));
        if (visible() !== widgetNames.length) throw new Error('Widget visibility changed during replay');

        const summary = values => {
            const sorted = values.slice().sort((a, b) => a - b);
            const quantile = q => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
            return { samples: sorted.length, p50: quantile(.5), p95: quantile(.95) };
        };
        return {
            requestedEngine: engine, plottedEngine: expected, updates, steadySeconds: seconds,
            effectiveUpdatesPerSecond: updates / seconds, lastCellLagMs: summary(lags),
            wavelet: { ...latest, computeMs: summary(computeMs), roundTripMs: summary(roundTripMs),
                inputLagMs: summary(inputLagMs), newPaintCellLagMs: summary(paintCellLagMs),
                requestBytes: summary(requestBytes), requestTransitMs: summary(requestTransitMs),
                serverHandlingMs: summary(serverHandlingMs), replyTransitMs: summary(replyTransitMs), paintMs: summary(paintMs) },
            animationIntervalMs: summary(frameGaps), longTaskMs: summary(longTasks), fftDraws,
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
            waveletErrors: [...waveletErrors]
        };
    } finally {
        worker.terminate();
        if (frameHandle !== undefined) cancelAnimationFrame(frameHandle);
        observer?.disconnect();
        watch.renderNow = render;
        app.python.request = request;
        app.python.onAnalysisTiming = analysisTiming;
    }
}
