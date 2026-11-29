/* Loaded only by benchmarkWorkspace.js, before the ordinary application starts. */
(() => {
    const scenario = new URLSearchParams(location.search).get('scene');
    const stall = scenario === 'overview-phase-stall-profile';
    const trace = [], gaps = [], actions = [];
    const traceEvent = (kind, from, to, details = {}) => {
        if (stall && measured(from)) trace.push({kind,from,to,...details});
    };
    const format = { channelsCount: '25', dataType: 'float32', endianness: 'little',
        enableHeader: false, headerHex: 'AB', enableFooter: true, footerHex: '00 00 80 7F', enableChecksum: false };
    const engine = { mode: 'Data_Array', array: format };
    const fixed = { mode: 'fixed', sampleRate: 1000 };
    const config = { version: 3,
        global: { ...format, plotWindowPoints: '5000', maxPoints: '60000' }, dataEngine: engine,
        workspaceChannels: { timebases: { primary: fixed, 'serial-2': fixed } },
        serialSources: { nextNumber: 3, entries: [{ id: 'serial-2', name: 'Replay B', channelCount: 25, engine }] },
        widgets: [], workspace: { step: 10, rects: {} } };
    const metrics = {}, now = () => performance.now();
    let start = Infinity, end = Infinity;
    const record = (name, value) => { if (Number.isFinite(value)) (metrics[name] ??= []).push(value); };
    const measured = time => time >= start && time < end;
    window.replayProbe = {
        syncRows(start, rows) { traceEvent('syncRows',start,now(),{rows}); },
        gpuMetric(name, value, start) {
            if (measured(start)) record(name,value);
            if (name === 'gpuKernels' || name === 'gpuSubmitToTimestampMap')
                traceEvent(name,start,now(),{ms:value});
        },
        queued(pool, job) { job.replayQueued = now(); },
        dispatch(pool, job) { job.replayDispatched = now(); },
        returned(pool, job, data) {
            if (!measured(job.replayQueued) || !Number.isFinite(data.workMs)) return;
            const kind = job.task.gpuInverse ? 'gpuWorker' : job.task.kind;
            record(kind + 'Queue', job.replayDispatched - job.replayQueued);
            record(kind + 'Compute', data.workMs);
            record(kind + 'TransferAndDelivery', now() - job.replayDispatched - data.workMs);
            if (Number.isFinite(data.posted)) record(kind + 'ResultDelivery', Math.max(0,performance.timeOrigin+now()-data.posted));
            if (kind === 'wavelet' || kind === 'fft')
                traceEvent(kind+'Worker',job.replayDispatched,now(),
                    {posted:data.posted-performance.timeOrigin,compute:data.workMs,rows:job.task.waveletRows?.rowStart});
        }
    };
    function tape(source, points) {
        const bytes = new Uint8Array(points * 104), dv = new DataView(bytes.buffer);
        for (let k = 0; k < points; k++) {
            for (let ch = 0; ch < 25; ch++)
                dv.setFloat32(k*104 + ch*4, ch === 22 ? k/1000 :
                    Math.sin(k * (ch + 1) / 85 + source) + .25 * Math.cos(k/7 + source), true);
            dv.setUint32(k*104 + 100, 0x7f800000, true);
        }
        return bytes;
    }
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    function checkCoefficients(task, result) {
        const cpu = SerialPlotter.createWaveletProcessor(task);
        cpu.step(Infinity);
        const reference = cpu.result();
        let magnitudeError = 0, phaseError = 0, checkedPhases = 0;
        for (let i = 0; i < reference.magnitude.length; i++) {
            const a = reference.magnitude[i], b = result.magnitude[i];
            if (Number.isFinite(a) !== Number.isFinite(b) || reference.reference[i] !== result.reference[i])
                throw Error('Validity or edge marker mismatch at coefficient ' + i);
            if (!Number.isFinite(a)) continue;
            magnitudeError = Math.max(magnitudeError, Math.abs(a-b) / reference.peak);
            if (a > reference.peak * 1e-4) {
                const d = reference.phase[i] - result.phase[i];
                phaseError = Math.max(phaseError, Math.abs(Math.atan2(Math.sin(d), Math.cos(d))));
                checkedPhases++;
            }
        }
        if (!(magnitudeError < 1e-4 && phaseError < .01 && checkedPhases > 0)) throw Error(
            'Coefficient comparison failed ' + JSON.stringify({ magnitudeError, phaseError, checkedPhases }));
        return { cells: reference.magnitude.length, magnitudeError, phaseError, checkedPhases };
    }
    async function run() {
        await SerialPlotter.applicationReady;
        const { application: app } = SerialPlotter;
        app.applyConfig(config);
        await Promise.all([...app.service.sources].map(source => source.ready));
        if (app.widgets.widgets.size !== 0) throw Error('A previous layout was retained');
        const sources = [app.service, app.serialSources.get('serial-2')?.capture];
        if (!sources[1]) throw Error('Configuration failed to install both sources');
        const full = scenario.startsWith('full-');
        const overviewPhase = scenario.startsWith('overview-phase');
        const longTasks = [];
        const observer = overviewPhase && PerformanceObserver.supportedEntryTypes.includes('longtask') ?
            new PerformanceObserver(list => longTasks.push(...list.getEntries())) : null;
        observer?.observe({type:'longtask'});
        const fullSize = { x: 0, y: 0, width: Math.floor((app.workspace.viewport.clientWidth-20)/10)*10,
            height: Math.floor((app.workspace.viewport.clientHeight-20)/10)*10 };
        const adapter = (full || overviewPhase) && await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
        const layout = full ? ['cwt'] : scenario === 'single' ? ['A'] : ['A','B','A','B','fft','fftB'];
        if (scenario === 'full-cpu' && SerialPlotter.WaveletGpu) SerialPlotter.WaveletGpu.rowCount = () => 0;
        if (scenario === 'wavelet' || overviewPhase) layout.push('cwt');
        if (stall) {
            const wavelet = SerialPlotter.WaveletPlot;
            const colorScale = wavelet.heatmapColorScale;
            wavelet.heatmapColorScale = (...args) => {
                const from = now(), result = colorScale(...args);
                if (now()-from >= 4) traceEvent('colorScale',from,now());
                return result;
            };
        }
        let comparison, currentView, lastTask;
        const widgetIds = [];
        const widgets = layout.map((name, i) => {
            const cwt = name === 'cwt', fft = name.startsWith('fft');
            const source = name.endsWith('B') ? 1 : 0, type = cwt ? 'wavelet' : 'wave';
            const settings = cwt ? { frequencyRows: 192, timeColumns: 5000,
                viewMode: scenario.includes('-phase') ? 'phase' : 'magnitude' } : {
                channels: Array.from({ length: 25 }, (_, j) => ({ visible: j === i || (!fft && j === i+1) })),
                plotViewMode: fft ? 'frequency' : 'time' };
            settings.connectionSource = source ? 'serial-2' : 'primary';
            const widget = app.widgets.create({ type, settings, rect: full ? fullSize : {
                x: (i % 3)*390, y: Math.floor(i/3)*200, width: 380, height: 190 } });
            const { view } = widget, method = cwt ? 'renderNow' : 'draw', draw = view[method];
            widgetIds.push(widget.id);
            currentView = view;
            if (full || overviewPhase && cwt) {
                const pool = view.wavelet.pool, submit = pool.runTask;
                const queue = pool._queueTask;
                pool._queueTask = function(task, options) {
                    const queued = queue.call(this, task, options);
                    if (task.gpuInverse) queued.catch(error => { this.replayGpuError = error.message; });
                    return queued;
                };
                pool.runTask = function(task, options) {
                    const t = now();
                    if (task.kind === 'wavelet') {
                        task.replayProfile = overviewPhase && scenario.endsWith('profile');
                        task.profileGpu = !overviewPhase && scenario.endsWith('profile');
                        task.residentColors = overviewPhase || scenario.startsWith('full-resident');
                        if (scenario.endsWith('-serial')) task.previousPhasePeak = undefined;
                    }
                    return submit.call(this, task, options).then(result => {
                        if (result.resident) lastTask = { task, result };
                        if (task.kind === 'wavelet' && measured(t)) {
                            traceEvent('window',t,now(),{gpuRows:result.gpuRows || 0,columns:result.columns,viewportMagnitudes:task.needMagnitudes,
                                phaseWait:result.resident?.phaseWaitMs,bytes:result.gpuReadBytes});
                            if (result.resident && task.profileGpu) result.resident.onPaintTiming = ms => record('gpuShade',ms);
                            record(result.gpuRows ? 'gpuWindow' : 'cpuWindow', now()-t);
                            if (result.gpuRows && !comparison) comparison = { task, result };
                            if (result.gpuReadBytes) record('readBytes', result.gpuReadBytes);
                            if (result.resident?.phaseVisible) {
                                record('phaseEarlyHit', Number(!!result.resident.phaseEarlyHit));
                                if (result.resident.phaseWaitMs !== undefined) record('phaseWait', result.resident.phaseWaitMs);
                            }
                            for (const [key, ms] of Object.entries(result.gpuTimings ?? {})) record(key, ms);
                        }
                        return result;
                    });
                };
            }
            if (cwt && overviewPhase) {
                for (const name of ['drawWavelet','drawWaveletReference','axes','updateScrollbars']) {
                    const original = view[name];
                    view[name] = function(...args) {
                        const start = now(), value = original.apply(this,args);
                        if (measured(start)) record(name,now()-start);
                        return value;
                    };
                }
            }
            const state = { source, kind: cwt ? 'cwt' : fft ? 'fft' : 'time', last: null, updates: 0 };
            let lastUpdate;
            view[method] = function(...args) {
                const before = now(), count = this.completedDraws;
                const result = draw.apply(this, args);
                if (count !== this.completedDraws) {
                    const d = this._drawState;
                    const last = cwt ? this.waveletDrawSnapshot?.viewOrdinal :
                        fft ? (this._fftCache.size && this._fftInputRange ? this._fftInputRange.end - 1 : null) :
                        d ? this.frames.frameOrdinalAt(Math.min(this.frames.length-1, d.startIdx+d.visibleCnt-1)) : null;
                    if (measured(before)) {
                        record(state.kind + 'Draw', now()-before);
                        if (last !== state.last && Number.isFinite(last)) {
                            state.updates++;
                            if (measured(lastUpdate)) {
                                const gap = before-lastUpdate;
                                record(state.kind+'Gap',gap);
                                if (stall && gap >= (cwt ? 75 : 50))
                                    gaps.push({widget:i,kind:state.kind,from:lastUpdate,to:before,ms:gap});
                            }
                            if (stall && cwt) traceEvent('draw',before,now(),{ordinal:last,pointer:!!this.pointer});
                            lastUpdate = before;
                        }
                    }
                    if (Number.isFinite(last)) state.last = last;
                }
                return result;
            };
            return state;
        });
        app.workspace.setZoom(full ? 1 : .6, { x: 0, y: 0 });
        app.workspace.viewport.scrollTo(0, 0);
        await wait(200);
        const area = app.workspace.viewport.getBoundingClientRect();
        for (const entry of app.workspace.entries.values()) {
            const box = entry.element.getBoundingClientRect();
            if (box.left < area.left-2 || box.top < area.top-2 || box.right > area.right+2 || box.bottom > area.bottom+2)
                throw Error('Control outside viewport ' + JSON.stringify([entry.id, box, area, innerWidth, innerHeight]));
        }
        const warm = 2500, prefill = 5000, batch = 10, tapePoints = 14500;
        const points = tapePoints * replayLoops, duration = points - prefill - warm;
        const tapes = replayCaptured ? await Promise.all([0,1].map(async source => {
            const response = await fetch(replayReportPath+'/'+source);
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (!response.ok || bytes.length !== tapePoints*104) throw Error('Captured tape unavailable');
            return bytes;
        })) : [tape(0,tapePoints),tape(1,tapePoints)];
        const sha256 = await Promise.all(tapes.map(async a => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),
            b => b.toString(16).padStart(2,'0')).join('')));
        const epoch = Date.now()-prefill;
        const receive = (i, n, k) => {
            const offset = k % tapePoints;
            return sources[i].receive(tapes[i].subarray(104*offset,104*(offset+n)),
                { timestamp: epoch+k+n, arrival: k+n });
        };
        const clearAt = 20000;
        const activate = () => {
            app.workspace.activate(widgetIds.at(-1));
            const view = currentView, rect = view.svg.getBoundingClientRect();
            view.svg.dispatchEvent(new PointerEvent('pointermove',{
                clientX:rect.left+rect.width*(view.area.left + view.area.width*.5)/view.width,
                clientY:rect.top+rect.height*(view.area.top + view.area.height*.2)/view.height, bubbles:true
            }));
        };
        const gestures = new Map([[clearAt,['clear',() => document.getElementById('btn-clear').click()]]]);
        for (const sample of [40000, 78000, 96000]) {
            gestures.set(sample,['history',() => currentView.panScrollbar('x',.45)]);
            gestures.set(sample+3000,['latest',() => currentView.panScrollbar('x',1)]);
            gestures.set(sample+4500,['activate-other',() => {
                currentView.svg.dispatchEvent(new PointerEvent('pointerleave'));
                app.workspace.activate(widgetIds[0]);
            }]);
            gestures.set(sample+6000,['activate-wavelet',activate]);
            gestures.set(sample+8000,['reset-zoom',() => currentView.resetZoom()]);
        }
        for (const capture of sources) {
            const parser = capture.numericSource.parser, append = parser.appendData;
            parser.appendData = function(...args) {
                const t = now(); const result = append.apply(this,args);
                if (measured(t)) record('parse',now()-t);
                return result;
            };
        }
        for (let k=0; k<prefill; k+=batch) for (let i=0;i<2;i++) receive(i,batch,k);
        const origin = now(); start = origin+warm; end = start+duration;
        for (let k=prefill; k<points; k+=batch) {
            const due = origin+k-prefill;
            const remaining = due-now();
            if (remaining>0) await wait(remaining);
            if (stall && gestures.has(k)) {
                const [kind, action] = gestures.get(k), from = now();
                action();
                actions.push({kind,from,to:now(),sample:k});
                if (kind === 'clear') for (const state of widgets) state.last = null;
            }
            if (measured(due)) {
                record('replayLate',Math.max(0,now()-due));
                for (const state of widgets) if (state.last !== null) {
                    const frames = sources[state.source].numericSource.frames;
                    const latest = stall ? frames.frameOrdinalAt?.(frames.length-1) : k-1;
                    record(state.kind+'Lag',latest-state.last);
                }
            }
            for (let i=0;i<2;i++) receive(i,batch,k);
        }
        await wait(500);
        observer?.disconnect();
        for (const entry of longTasks) if (measured(entry.startTime)) {
            record('mainLongTask',entry.duration);
            traceEvent('longtask',entry.startTime,entry.startTime+entry.duration);
        }
        const traceRanges = gaps.filter(gap => gap.kind === 'cwt' || gap.ms >= 100).concat(
            actions.map(action => ({from:action.from,to:action.to+(action.kind === 'clear' ? 5500 : 300)})));
        const stallTrace = stall && {actions,gaps,trace:trace.filter(event =>
            traceRanges.some(range => event.to >= range.from-50 && event.from <= range.to+50))};
        const counts = sources.map(c => c.numericSource.frames.length);
        const parseErrors = sources.map(c => c.numericSource.parser.failCount);
        if ((scenario === 'full-auto' && !metrics.gpuWindow?.length) ||
            (scenario === 'full-profile' && !metrics.gpuCompute?.length) ||
            (overviewPhase && scenario.endsWith('-profile') && !metrics.gpuKernels?.length))
            throw Error('GPU did not execute: ' + app.service.workerPool.replayGpuError);
        const expectedCount = stall ? Math.min(60000,points-clearAt) : points;
        if (counts.some(n => n !== expectedCount) || parseErrors.some(Boolean) || widgets.some(w => !w.updates) ||
            (!full && scenario !== 'single' && !metrics.fftCompute?.length) || (scenario === 'wavelet' && !metrics.waveletCompute?.length))
            throw Error('Incomplete replay ' + JSON.stringify({ counts, parseErrors, widgets, metrics:Object.keys(metrics) }));
        let pixels, phaseCheck;
        if (scenario.startsWith('full-resident') || overviewPhase) {
            const snapshot = currentView.waveletDrawSnapshot;
            if (!lastTask || snapshot?.result !== lastTask.result ||
                currentView.waveletLayer?.canvas !== currentView.waveletGpuCanvas)
                throw Error('Resident GPU canvas unavailable: ' + app.service.workerPool.gpuDisplayError);
            const processor = SerialPlotter.createWaveletProcessor(lastTask.task);
            processor.step(Infinity);
            const cpu = { ...snapshot, result: processor.result(), gridKey:null, scaleKey:null, hatchingKey:null };
            // The old path uses the same Float32 high rows and the Canvas 2D palette.
            // Repeat this frozen window explicitly after timing to compare like with like.
            const referenceRows = scenario.endsWith('-phase-overlap') ?
                Math.min(Math.floor(cpu.result.fullRows/2), Math.floor(1600000/cpu.result.columns)) : snapshot.result.gpuRows;
            const legacyResult = await app.service.workerPool._runParallelWavelet(
                { ...lastTask.task, residentColors:false, profileGpu:false },cpu.result.fullRows,1,
                [{rowStart:0,rowEnd:cpu.result.fullRows-referenceRows}].values(),undefined,referenceRows);
            if (!legacyResult.gpuRows || legacyResult.resident) throw Error('Legacy GPU reference unavailable');
            const legacy = { ...cpu, result:legacyResult };
            const W = SerialPlotter.WaveletPlot;
            if (scenario.startsWith('full-resident-phase') || overviewPhase) {
                const visible = snapshot.result.resident.phaseVisible;
                if (!visible) throw Error('Phase mask unavailable');
                let blanks = 0;
                for (let i = 0; i < legacyResult.magnitude.length; i++) {
                    const expected = Number.isFinite(legacyResult.phase[i]) && legacyResult.magnitude[i] >= legacyResult.peak*1e-4;
                    if (visible(i) !== expected) throw Error('Phase mask differs at cell ' + i);
                    if (!expected) blanks++;
                }
                phaseCheck = { cells:legacyResult.magnitude.length, blanks, early:!!snapshot.result.resident.phaseEarlyHit };
            }
            const comparePixels = (mode, reference = cpu) => {
                const phase = mode === 'phase';
                const palette = W.waveletPalette('#ff0000',mode), canvas = document.createElement('canvas');
                const scale = W.heatmapColorScale(currentView,reference,phase);
                W.paintHeatmap(currentView,reference,mode,palette,canvas,scale);
                const ctx = canvas.getContext('2d');
                const ref = ctx.getImageData(0,0,canvas.width,canvas.height).data;
                const gpuCanvas = currentView.waveletGpuCanvas;
                const actualScale = W.heatmapColorScale(currentView,snapshot,phase);
                if (!snapshot.result.resident.paint(gpuCanvas,W.heatmapPixelGrid(currentView,snapshot),
                    W.packedPalette(palette),actualScale,snapshot.result,phase)) throw Error('GPU paint failed');
                ctx.clearRect(0,0,canvas.width,canvas.height);
                ctx.drawImage(gpuCanvas,0,0);
                const actual = ctx.getImageData(0,0,canvas.width,canvas.height).data;
                let different = 0, worst = 0, alphaDifferences = 0, firstDifference;
                for(let i=0;i<ref.length;i+=4) {
                    const delta=Math.max(...[0,1,2].map(j=>Math.abs(ref[i+j]-actual[i+j])));
                    different+=Number(delta!==0); worst=Math.max(worst,delta);
                    if (delta && !firstDifference) {
                        const x = (i/4)%canvas.width, y = Math.floor(i/4/canvas.width);
                        const grid = W.heatmapPixelGrid(currentView,reference);
                        firstDifference = { row:grid.rows[y],column:grid.columns[x],
                            expected:[...ref.slice(i,i+3)],actual:[...actual.slice(i,i+3)] };
                    }
                    alphaDifferences+=Number(ref[i+3]!==actual[i+3]);
                }
                if(alphaDifferences || different > ref.length/4*.001 || worst>26)
                    throw Error('Pixel mismatch ' + JSON.stringify({mode,different,worst,alphaDifferences}));
                return { count:ref.length/4,different,worst,alphaDifferences,firstDifference };
            };
            pixels = { magnitude:comparePixels('magnitude'), phase:comparePixels('phase'),
                legacyMagnitude:comparePixels('magnitude',legacy), legacyPhase:comparePixels('phase',legacy) };
            if (pixels.legacyMagnitude.different || pixels.legacyPhase.different)
                throw Error('Heatmap differs from legacy renderer: ' + JSON.stringify(pixels));
            for (const phase of [false,true]) {
                const actual = W.heatmapReferenceAreas(currentView,snapshot,phase);
                const reference = W.heatmapReferenceAreas(currentView,legacy,phase);
                if (JSON.stringify(actual) !== JSON.stringify(reference)) throw Error('Reference hatching differs');
            }
            pixels.hatchingMatches = true;
            const row = Math.floor(cpu.result.fullRows*.75), time = (cpu.t0 + cpu.lastTime)/2;
            const cell = W.waveletCell(snapshot,time,cpu.result.frequencies[row]);
            const expected = W.waveletCell(cpu,time,cpu.result.frequencies[row]);
            if (cell.reference !== expected.reference || Math.abs(cell.magnitude-expected.magnitude)>cpu.result.peak*1e-5)
                throw Error('Hover differs from CPU reference');
            snapshot.result.resident.release();
            currentView.paintKey = null;
            currentView.renderNow(false,true);
            if (currentView.waveletLayer.canvas !== currentView.waveletCanvas) throw Error('CPU canvas fallback failed');
            pixels.hoverAndFallback = true;
            if (scenario.endsWith('-phase-overlap')) {
                // Force a stale peak outside the candidate band on this exact
                // window. The definitive classification must still match the baseline.
                const gpuCount = snapshot.result.gpuRows, rows = cpu.result.fullRows;
                const retried = await app.service.workerPool._runParallelWavelet(
                    { ...lastTask.task, previousPhasePeak:snapshot.result.peak*8, profileGpu:false },
                    rows,1,[{rowStart:0,rowEnd:rows-gpuCount}].values(),undefined,gpuCount);
                if (!retried.resident?.phaseVisible || retried.resident.phaseEarlyHit !== false)
                    throw Error('Out-of-band phase threshold did not use exact classification');
                const sameScale = retried.resident.phaseScale;
                if (sameScale.min !== snapshot.result.resident.phaseScale.min || sameScale.max !== snapshot.result.resident.phaseScale.max)
                    throw Error('Color scale changed after exact phase retry');
                for (let i=0; i<legacyResult.magnitude.length; i++) {
                    if (retried.resident.phaseVisible(i) !== snapshot.result.resident.phaseVisible(i))
                        throw Error('Phase retry changed visibility at cell ' + i);
                }
                retried.resident.release();
                phaseCheck.peakJumpMatches = true;
            }
        }
        const accuracy = comparison && checkCoefficients(comparison.task, comparison.result);
        return { scenario, counts, parseErrors, sha256: sha256.join('/'), widgets, browser:navigator.userAgent, accuracy, pixels, phaseCheck,
            ...(stall && {measuredSeconds:duration/1000,inputFrames:points,captured:replayCaptured,stallTrace}),
            cores:navigator.hardwareConcurrency, size:[innerWidth,innerHeight], ...(full && {fullSize}), ...((full || overviewPhase) && {
                gpu: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description,
                    fallback: adapter.info.isFallbackAdapter, features:[...adapter.features] } : null}), metrics };
    }
    addEventListener('load', async () => {
        let data;
        try { data = await run(); } catch (error) { data = { error: String(error.stack || error) }; }
        const json = new Blob([JSON.stringify(data)], {type:'application/json'});
        const body = stall ? await new Response(json.stream().pipeThrough(new CompressionStream('gzip'))).blob() : json;
        const response = await fetch(replayReportPath, { method:'POST', body,
            ...(stall && {headers:{'Content-Encoding':'gzip'}}) });
        if (response.ok) { const { next } = await response.json(); if (next) location.replace('/?scene='+next+'&run='+Date.now()); }
    });
})();
