const rate = 48000, count = rate*5, history = 300000, packet = 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const point = i => .7*Math.sin(i*.052)+.22*Math.cos(i*.447)+.05*Math.sin(i*2.1)+(i%41017===0?.6:0);
const tape = (first, length) => Float32Array.from({length},(_,i)=>point(first+i));
function workerPacedInput(first, deliver) {
    const source = `
        const point = ${point.toString()};
        const first = ${first}, rate = ${rate}, packet = ${packet};
        let next = first;
        const start = performance.now();
        setInterval(() => {
            const until = first + (performance.now() - start) * rate / 1000;
            while (next <= until) {
                const ordinal = next;
                const samples = Float32Array.from({length:packet}, (_, i) => point(ordinal + i));
                next += packet;
                postMessage({ordinal, samples}, [samples.buffer]);
            }
        }, 4);
    `;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = ({ data }) => deliver(data.ordinal, data.samples);
    return () => worker.terminate();
}
const quantile = (values,p) => {
    const ordered = [...values].sort((a,b)=>a-b);
    return ordered[Math.max(0,Math.ceil(ordered.length*p)-1)] ?? null;
};

// Count synchronous work done by each stage of actual workspace paints.
function workspacePaintProfile(view) {
    const paints = [];
    let current;
    function watch(object, method, stage, accepts = () => true) {
        const original = object[method];
        object[method] = function(...args) {
            if (!current || !accepts(this)) return original.apply(this,args);
            const started = performance.now();
            try { return original.apply(this,args); }
            finally { current[stage] += performance.now()-started; }
        };
    }
    watch(SerialPlotter.WaveletPlot, 'paintHeatmap', 'canvas');
    watch(CanvasRenderingContext2D.prototype, 'putImageData', 'submit', ctx => ctx.canvas === view.waveletCanvas);
    watch(view, 'axes', 'axes');
    watch(view, 'drawWaveletReference', 'reference');
    watch(view, 'drawWaveletNyquistBand', 'reference');
    return {
        begin() { current = { canvas:0, submit:0, axes:0, reference:0 }; },
        end(elapsed, drew) {
            if (drew && current) {
                const { canvas, submit, axes, reference } = current;
                paints.push({ render:elapsed, pixels:Math.max(0,canvas-submit), submit, axes, reference });
            }
            current = null;
        },
        read() {
            const samples = paints.splice(0);
            const stage = (key,p) => quantile(samples.map(sample => sample[key]),p);
            return { paints:samples.length, ...Object.fromEntries(['render','pixels','submit','axes','reference']
                .map(key => [key,{ median:stage(key,.5), p95:stage(key,.95) }])) };
        }
    };
}

function lissajousProfile(view, reference) {
    const { benchmarkRead, benchmarkReferenceRead, benchmarkReference } = SerialPlotter.AnalysisPlot;
    const read = reference ?
        (frames,pair,start,end,bounds,emit,limit) => benchmarkReferenceRead(frames,pair,start,end,bounds,emit,false,limit) :
        benchmarkRead;
    const compute = reference ? benchmarkReference : view.buildTrajectory;
    let input, end = 0, advances = 0;
    const geometry = [], paint = [];
    const drawXY = view.drawXY;
    view.buildTrajectory = function(...args) {
        const started = performance.now(), trace = compute.apply(this,args);
        geometry.push(performance.now()-started);
        input = args;
        return trace;
    };
    view.drawXY = function(...args) {
        const started = performance.now(), value = drawXY.apply(this,args);
        paint.push(performance.now()-started);
        const latest = input?.[0].frameOrdinalAt(input[3]-1)+1;
        if (latest > end) { end = latest; advances++; }
        return value;
    };
    const stats = values => ({ median:quantile(values,.5), p95:quantile(values,.95) });
    return {
        get end() { return end; },
        get advances() { return advances; },
        reset() { geometry.length = paint.length = advances = 0; },
        read() { return { geometry:geometry.slice(), paint:stats(paint), builds:geometry.length, paints:paint.length }; },
        calibrate(steady) {
            const [frames,pair,start,last,bounds,budget,, ,nativeLimit] = input;
            if (last-start !== count || last > frames.length) throw Error('Lissajous input did not contain the same 5 s window');
            const times = [];
            let checksum = 0;
            for (let i=0;i<50;i++) {
                const started = performance.now();
                for (let pass=0;pass<2;pass++) {
                    read(frames,pair,start,last,bounds,(x,y,time,gap) => { checksum += x+y+time+Number(gap); },nativeLimit);
                }
                if (i>=10) times.push(performance.now()-started);
            }
            if (!Number.isFinite(checksum) || !steady.builds) throw Error('Lissajous profile did not receive real inputs');
            const pairing = stats(times), { geometry, ...result } = steady;
            return { ...result, windowPoints:last-start, pairing, geometry:stats(geometry),
                simplifyEstimate:stats(geometry.map(ms=>Math.max(0,ms-pairing.median))) };
        },
        verify() {
            const [frames,pair,start,last,bounds,budget,viewport,aspect,nativeLimit] = input;
            const optimized = SerialPlotter.AnalysisPlot.prototype.buildTrajectory;
            function compare(args) {
                const expected = benchmarkReference(...args), actual = optimized(...args);
                if (JSON.stringify(actual) !== JSON.stringify(expected))
                    throw Error('Lissajous vertices, markers or break commands differ');
                return { vertices:actual.points.length, markers:actual.samples.length,
                    segments:new Set(actual.points.map(p=>p.segment)).size };
            }
            const x = frames.copyChannel(pair.x,start,last), y = Float64Array.from(x, (value,i) =>
                i%17987===2 || i%17987===3 ? NaN : .81*point(i-37)+.2*value);
            const withGaps = new SerialPlotter.ComputedFrames(new SerialPlotter.FrameBuffer(2,x.length));
            withGaps.appendAudio([x,y],frames.timestampAt(start),1000/rate,0);
            const compared = { live:compare(input), gaps:compare([withGaps,{ x:0,y:1 },0,x.length,{},budget,viewport,aspect,nativeLimit]),
                zoomed:compare([withGaps,{ x:0,y:1 },0,x.length,{},budget,[-.3,.2,-.1,.4],aspect,nativeLimit]) };
            withGaps.dispose();
            return compared;
        }
    };
}

function workspaceOverviewProfile(app, waveletWidget) {
    const timings = new Map();
    for (const widget of app.widgets.widgets.values()) {
        if (widget === waveletWidget) continue;
        const method = widget.type === 'wave' ? '_renderFrame' : widget.type === 'byte' ? 'render' : 'renderNow';
        const key = widget.type === 'wave' ? 'wave/' + widget.settings.plotViewMode : widget.type;
        const samples = [];
        timings.set(key,samples);
        const original = widget.view[method];
        widget.view[method] = function(...args) {
            const started = performance.now();
            try { return original.apply(this,args); }
            finally { samples.push(performance.now()-started); }
        };
    }
    const capture = [];
    timings.set('capture',capture);
    return {
        capture,
        read() {
            return Object.fromEntries([...timings].map(([key, samples]) => {
                const values = samples.splice(0);
                return [key,{ calls:values.length, median:quantile(values,.5), p95:quantile(values,.95),
                    total:values.reduce((sum,value)=>sum+value,0) }];
            }));
        }
    };
}

function workspaceWaveProfile(app) {
    const profiles = Object.fromEntries([...app.widgets.widgets.values()].filter(w=>w.type==='wave').map(widget => {
        const view = widget.view, mode = widget.settings.plotViewMode;
        const stats = values => ({ median:quantile(values,.5), p95:quantile(values,.95) });
        const samples = [], lags = [], versions = new Map();
        let current, end = 0, advances = 0, ordinalVersion;
        const render = view._renderFrame;
        function watch(object, stage, method, before) {
            const run = object?.[method];
            if (!run) return;
            object[method] = function(...args) {
                before?.();
                if (!current) return run.apply(this,args);
                const started = performance.now();
                try { return run.apply(this,args); }
                finally { current[stage] = (current[stage] ?? 0) + performance.now()-started; }
            };
        }
        for (const [stage, method] of Object.entries({ copy:'_collectWindowSeries', displayValues:'_spectrumValues',
            summary:'_buildSummary', simplify:'_prepareTracePoints', canvas:'_drawTrace2D', layout:'_startCanvasFrame',
            axis:'_drawXAxisLabels', statsDom:'_emitStats' })) watch(view,stage,method);
        watch(view,'fftDispatch','_computeFftForVisibleChannels',() => {
            const version = view.frames.version;
            if (version === ordinalVersion) return;
            ordinalVersion = version;
            versions.set(version,view.frames.frameOrdinalAt(view._frequencyInputRange().end-1)+1);
        });
        watch(view.gpuRenderer,'gpu','render');
        watch(view.gpuRenderer?.gl,'gpuUpload','bufferData');
        watch(view.gpuRenderer?.gl,'gpuDraw','drawArrays');
        watch(view.gpuRenderer?.gl,'gpuClear','clear');
        watch(view.gpuRenderer?.gl,'gpuContext','isContextLost');
        view._renderFrame = function(...args) {
            current = {};
            const started = performance.now();
            try { return render.apply(this,args); }
            finally {
                const elapsed = performance.now()-started, state = this._drawState;
                if (state?.traces.length) {
                    const ordinal = mode === 'time' ? this.frames.frameOrdinalAt(state.startIdx+state.visibleCnt-1)+1 :
                        versions.get(this._fftVersion);
                    if (ordinal > end) { end = ordinal; advances++; }
                    const copy = Math.max(0,(current.copy ?? 0)-(current.displayValues ?? 0));
                    const summary = Math.max(0,(current.summary ?? 0)-(mode === 'time' ? current.fftDispatch ?? 0 : 0));
                    samples.push({ ...current, render:elapsed, copy, summary });
                }
                current = null;
            }
        };
        return [mode,{
            reset() { samples.length = lags.length = advances = 0; },
            sample(ack) { if (end) lags.push(1000*Math.max(0,ack-end)/rate); },
            read(elapsed) {
                const stages = Object.fromEntries(['render','copy','displayValues','summary','fftDispatch','simplify','canvas','layout','axis','statsDom','gpu','gpuUpload','gpuDraw','gpuClear','gpuContext']
                    .map(key=>[key,stats(samples.map(s=>s[key] ?? 0))]));
                return { draws:samples.length, advances, fps:1000*advances/elapsed, lagP95:quantile(lags,.95), stages };
            }
        }];
    }));
    return {
        reset() { for (const p of Object.values(profiles)) p.reset(); },
        sample(ack) { for (const p of Object.values(profiles)) p.sample(ack); },
        read(elapsed) { return Object.fromEntries(Object.entries(profiles).map(([mode,p])=>[mode,p.read(elapsed)])); }
    };
}

async function verifyWorkspaceWaveLayouts(app) {
    const plots = [...app.widgets.widgets.values()].filter(w=>w.type==='wave');
    const time = plots.find(w=>w.settings.plotViewMode==='time').view;
    const header = time.plotHeader, spacer = document.createElement('div');
    spacer.style.cssText = 'height:32px;flex:none';
    const publishStats = time.onStatsUpdate;
    time.onStatsUpdate = null;
    const waitLayout = async accepts => {
        const deadline = performance.now()+2600;
        while (true) {
            const height = header.offsetHeight;
            if (accepts(height) && time._layoutHeaderHeight === height) return height;
            if (performance.now()>deadline) throw Error('Waveform header was not measured: ' +
                JSON.stringify({ measured:time._layoutHeaderHeight, height }));
            await sleep(15);
        }
    };
    const originalHeight = await waitLayout(() => true);
    header.append(spacer);
    const taller = await waitLayout(height=>height >= originalHeight+16);
    spacer.remove();
    await waitLayout(height=>height <= taller-16);
    time.onStatsUpdate = publishStats;

    const frames = new SerialPlotter.FrameBuffer(1,8192), values = tape(0,8192);
    values[2500] = 8; values[2501] = NaN; values[5800] = -6;
    frames.appendAudio([values],0,1000/rate,0);
    const results = {};
    for (const { view, settings } of plots) {
        view.fftWorkerPool = null;
        view.setFrames(frames);
        view.setPlotWindowPoints(8192);
        view.followLatest();
        view.draw();
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        view.draw();
        const { traces } = view._drawState;
        const points = traces[0]?.points;
        if (!points?.length) throw Error('Missing waveform verification data');
        const mode = settings.plotViewMode;
        if (mode==='time' && (!points.some(p=>p.break) || !points.some(p=>p.value===8) || !points.some(p=>p.value===-6)))
            throw Error('Waveform drawing lost a gap or an extremum');
        const svg = view.exportSvg('Wave verification');
        const data = new TextEncoder().encode(JSON.stringify([traces,svg]));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',data));
        results[mode] = { points:points.length, breaks:points.filter(p=>p.break).length,
            hash:Array.from(digest,byte=>byte.toString(16).padStart(2,'0')).join('') };
    }
    return { headerResize:true, results };
}

function mainView(useV2, overview, xyVariant, waveVariant, removeDc) {
    const app = SerialPlotter.application;
    const el = id => document.getElementById(id);
    const set = (id,value) => {
        el(id).value = value;
        el(id).dispatchEvent(new Event('change',{bubbles:true}));
    };
    set('max-points','300000');
    el('serial-manager-open').click(); el('serial-source-add').click();
    set('conn-type','microphone'); el('serial-manager-close').click();
    let widget = app.widgets.create({type:'wavelet',settings:{connectionSource:'serial-2',channel:0,removeDc},
        rect:{x:0,y:0,width:850,height:410}});
    set('wavelet-window','5');
    if (overview) {
        const companions = [
            ['wave',{plotViewMode:'time'}], ['wave',{plotViewMode:'frequency'}], ['wave',{plotViewMode:'phase'}],
            ['xy',{pairs:[{x:0,y:0,visible:true}]}], ['histogram',{channel:0}], ['byte',{captureMode:'engine'}]
        ];
        companions.forEach(([type, settings], i) => app.widgets.create({
            type, settings:{connectionSource:'serial-2', ...(type === 'wave' && { channels:[{ visible:true }] }), ...settings},
            rect:{x:(i%3)*290,y:420+Math.floor(i/3)*170,width:280,height:160}
        }));
        app.workspace.fitAll();
    }
    if (useV2) {
        const saved = JSON.parse(JSON.stringify(app.getConfig())), id = widget.id;
        app.applyConfig(saved);
        widget = app.widgets.widgets.get(id);
        if (widget?.settings.connectionSource !== 'serial-2' || widget.settings.channel !== 0)
            throw Error('The original workspace configuration lost its wavelet binding');
    }
    const source = app.serialSources.get('serial-2').capture;
    const view = widget.view;
    const paint = view.renderNow;
    const listeners = { onPaint:null };
    const profile = workspacePaintProfile(view);
    const companions = overview ? workspaceOverviewProfile(app, widget) : null;
    const waveProfile = waveVariant ? workspaceWaveProfile(app) : null;
    const lissajous = xyVariant ? lissajousProfile([...app.widgets.widgets.values()].find(w=>w.type==='xy').view,
        xyVariant.endsWith('-reference')) : null;
    view.renderNow = function(...args) {
        const before = this.completedDraws;
        const started = performance.now();
        profile.begin();
        const value = paint.apply(this,args);
        const now = performance.now(), drew = this.completedDraws !== before;
        profile.end(now-started,drew);
        if (drew) listeners.onPaint?.(now);
        return value;
    };
    return {
        ingest(first, samples) {
            const started = performance.now();
            source.receiveAudio([samples],first*1000/rate,rate);
            companions?.capture.push(performance.now()-started);
        },
        get result() { return view.waveletDrawSnapshot?.result; },
        get end() { return (view.waveletDrawSnapshot?.viewOrdinal ?? -1)+1; },
        get ready() { return view.waveletDrawSnapshot?.windowCount===count; },
        get warm() {
            const result = this.result;
            if (removeDc && !useV2) return Boolean(result?.columns);
            return result?.incremental?.rows >= 41 && (!useV2 || result.engine === 'v2');
        },
        get canvasSize() { return [view.width,view.height]; },
        get plotSize() { return [Math.round(view.area.width), Math.round(view.area.height)]; },
        get element() { return view.svg; },
        getPaintProfile() { return profile.read(); },
        getOverviewProfile() { return companions?.read(); },
        lissajous, waveProfile,
        verifyWaveLayout:() => verifyWorkspaceWaveLayouts(app),
        set onPaint(fn) { listeners.onPaint = fn; },
        get exactTask() { return view.waveletDrawSnapshot?.exactTask; },
        get trajectoryResult() {
            const xy = [...app.widgets.widgets.values()].find(w => w.type === 'xy')?.view;
            return { vertices: xy?.traces?.[0]?.points.length ?? 0, backend: xy?.trajectoryBackend };
        },
        get heatmapBackend() {
            return view.waveletLayer?.canvas && view.waveletLayer.canvas === view.waveletV2Gpu?.canvas ? 'WebGPU' : 'Canvas 2D';
        },
        async verifyHeatmap() {
            const snapshot = view.waveletDrawSnapshot;
            const { createWorkspaceHeatmap } = await import('./workspaceHeatmap.mjs');
            const canvas = document.createElement('canvas'), reference = document.createElement('canvas');
            const copy = document.createElement('canvas'), context = copy.getContext('2d', { willReadFrequently: true });
            const renderer = await createWorkspaceHeatmap(canvas, () => {});
            if (!renderer) throw Error('WebGPU is unavailable for comparison');
            const wavelet = SerialPlotter.WaveletPlot;
            const grid = wavelet.heatmapPixelGrid(view, snapshot);
            let tested = 0;
            try {
                for (const mode of ['magnitude', 'phase']) {
                    const palette = wavelet.waveletPalette('#00ffff', mode), scale = wavelet.heatmapColorScale(view, snapshot, mode === 'phase');
                    wavelet.paintHeatmap(view, snapshot, mode, palette, reference, scale);
                    const expected = reference.getContext('2d').getImageData(0, 0, grid.width, grid.height).data;
                    const values = wavelet.heatmapCellColors(snapshot, mode, palette, scale);
                    if (!renderer.paint(grid, values, snapshot.result.columns)) throw Error('WebGPU draw failed');
                    const image = await createImageBitmap(canvas);
                    copy.width = grid.width; copy.height = grid.height;
                    context.drawImage(image, 0, 0);
                    image.close();
                    const actual = context.getImageData(0, 0, grid.width, grid.height).data;
                    if (actual.some((byte, index) => byte !== expected[index])) throw Error('WebGPU displayed pixels differ from Canvas');
                    tested += grid.width * grid.height;
                }
            } finally { renderer.dispose(); }
            return { tested };
        },
        async verifyLifecycle() {
            const before = source.nextOrder;
            el('btn-pause').click();
            source.receiveAudio([tape(before, packet)],before*1000/rate,rate);
            if (!source.paused || source.nextOrder !== before) throw Error('Pause allowed input through');
            el('btn-clear').click();
            if (view.wavelet.snapshot || view.frames.length) throw Error('Clear retained previous samples or coefficients');
            el('btn-pause').click();
            source.receiveAudio([tape(0,history)],0,rate);
            const deadline = performance.now()+4000;
            while (this.result?.engine !== 'v2' || !this.ready) {
                if (performance.now()>deadline) throw Error('Missing V2 result after resume');
                await sleep(30);
            }
            return { configRoundTrip:true, pause:true, clear:true, resume:true };
        },
        async verifyFft() {
            const arrays = app.dataEngine.serialize();
            await app.dataEngine.apply({ ...arrays, mode:'Data_Array', array:{ ...arrays.array, channelsCount:'1',
                dataType:'float32', endianness:'little', enableHeader:false, enableFooter:false, enableChecksum:false } },
                { rebuild:false });
            const numeric = app.dataEngine.arraySource.frames;
            const expected = tape(0,8192), bytes = new Uint8Array(expected.length*4), wire = new DataView(bytes.buffer);
            expected.forEach((value,i) => wire.setFloat32(i*4,value,true));
            app.service.receive(bytes);
            if (numeric.length !== expected.length) throw Error('Array capture did not deliver all FFT samples');
            const pool = app.service.workerPool, pcm = source.dataEngine.pcmSource.frames;
            const verify = async (frames, windowType) => {
                const end = frames.length, start = Math.max(0,end-8192), values = frames.copyChannel(0,start,end);
                const request = pool.requestFft(frames,{ channel:0,start,end,windowType,removeDc:true },() => values);
                const compared = SerialPlotter.prepareFrequencySeries(values,true,windowType), result = await request;
                if (result.fftBackend !== 'v2' || result.fftSize !== compared.fftSize || result.dominantBin !== compared.dominantBin)
                    throw Error('Workspace FFT did not use the compatible packed plan');
                let error = 0;
                for (let i=0;i<result.mags.length;i++) error = Math.max(error,Math.abs(result.mags[i]-compared.mags[i]));
                if (error>=1e-9 || values.length!==end-start) throw Error('FFT values differ from the original path');
                return { samples:values.length,bins:result.mags.length,maxAmplitudeError:error };
            };
            return { array:await verify(numeric,'blackman'), pcm:await verify(pcm,'hann') };
        },
        get widgetCount() { return app.widgets.widgets.size; },
        get visibleWidgets() { return [...app.widgets.widgets.values()].filter(w => w.view.visible !== false).length; },
        get spectrumWidgets() {
            return [...app.widgets.widgets.values()].filter(w => w.type === 'wave' && w.settings.plotViewMode !== 'time')
                .map(w => ({ mode:w.settings.plotViewMode,
                    backend:w.view._fftCache.values().next().value?.fftBackend ?? 'legacy',
                    bins:w.view._fftCache.values().next().value?.mags.length ?? 0 }));
        },
        get backend() { return useV2 ? 'V2 compute / workspace ' + this.heatmapBackend : 'main Canvas 2D'; }
    };
}

async function v2View(plotSize) {
    if (plotSize) {
        const scope = document.getElementById('scope');
        scope.style.width = plotSize[0]+'px';
        scope.style.height = (plotSize[1]+29)+'px';
        await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await v2.openSource('pcm',rate,1);
    v2.select('pcm');
    return {
        ingest(first, samples) { return v2.push('pcm','append',{first,planes:[samples]},[samples.buffer]); },
        get result() { return v2.wavelet; },
        get end() { return v2.lastDraw?.end ?? 0; },
        get ready() { return v2.wavelet?.visibleLength===count && !!v2.lastDraw; },
        get warm() { return this.ready; },
        get canvasSize() { const c=document.getElementById('graphics'); return [c.clientWidth,c.clientHeight]; },
        get plotSize() { const r=this.element.getBoundingClientRect(); return [Math.round(r.width),Math.round(r.height)]; },
        get element() { return document.querySelector('[data-plot="2"] .plot'); },
        set onPaint(fn) { v2.onPaint = fn ? () => fn(performance.now()) : null; },
        set onAnalysis(fn) { v2.onAnalysis = fn ? (type, elapsed) => { if (type === 'wavelet') fn(elapsed); } : null; },
        backend: v2.gpu.backend,
        gpu: {vendor:v2.gpu.adapter?.vendor, architecture:v2.gpu.adapter?.architecture, fallback:v2.gpu.adapter?.isFallbackAdapter},
        check() { if(v2.gpu.error || v2.gpu.lost) throw Error(v2.gpu.error || v2.gpu.lost); }
    };
}

export async function run(variant, plotSize, overview = false, removeDc = false) {
    const xyVariant = variant.startsWith('xy-') ? variant : null;
    const waveVariant = variant.startsWith('wave-');
    const heatmap = variant === 'workspace-gpu' || variant === 'workspace-canvas';
    const original = waveVariant || xyVariant || variant === 'main' || variant.startsWith('workspace-');
    const useWorkspaceV2 = original && variant !== 'main';
    const view = original ? mainView(useWorkspaceV2,overview,xyVariant,waveVariant,removeDc) : await v2View(plotSize);
    if (!original && (view.backend !== 'WebGPU' || view.gpu.fallback)) throw Error('Hardware WebGPU unavailable');
    let next = history, acknowledged = history, failed;
    await view.ingest(0,tape(0,history));
    const start = performance.now();
    const deliver = (first, samples) => {
        try {
            Promise.resolve(view.ingest(first,samples))
                .then(() => { acknowledged = Math.max(acknowledged,first+packet); }, error => { failed = error; });
        } catch (error) { failed = error; }
    };
    const trajectoryWorker = variant.startsWith('workspace-trajectory-');
    const timer = trajectoryWorker ? null : setInterval(() => {
        try {
            const target = start + (next-history)*1000/rate;
            if (performance.now()+1 < target) return;
            const first = next;
            next += packet;
            deliver(first,tape(first,packet));
        } catch (error) { failed = error; }
    }, 5);
    const stopFeed = timer === null ? workerPacedInput(history, deliver) : () => clearInterval(timer);
    try {
        const warmUntil = performance.now()+8000;
        while (!view.ready || !view.warm || performance.now()<warmUntil) {
            if (failed) throw failed;
            if (performance.now()>warmUntil+18000)
                throw Error('Analysis warm up timed out. ' + (document.getElementById('status')?.textContent ?? ''));
            await sleep(100);
        }
        let latest = view.end, advances = 0;
        view.getPaintProfile?.();
        view.getOverviewProfile?.();
        const firstAcknowledged = acknowledged;
        const lags = [], cellLags = [], xyLags = [], interval = [], analysisTime = [];
        view.lissajous?.reset();
        view.waveProfile?.reset();
        view.onAnalysis = elapsed => analysisTime.push(elapsed);
        let lastResult;
        const liveStart = performance.now();
        const sampleResult = setInterval(() => {
            if (view.end > latest) {
                latest = view.end; advances++;
                if (lastResult !== undefined) interval.push(performance.now()-lastResult);
                lastResult = performance.now();
            }
            view.waveProfile?.sample(acknowledged);
            if (view.lissajous?.end > 0) xyLags.push(1000*Math.max(0,acknowledged-view.lissajous.end)/rate);
            if (latest > 0) {
                lags.push(1000*Math.max(0,acknowledged-latest)/rate);
                if (view.result?.columns) {
                    const { columns, hop } = view.result;
                    const center = latest - count + (columns - 1) * hop;
                    cellLags.push(1000*Math.max(0,acknowledged - 1 - center)/rate);
                }
            }
        },10);
        await sleep(7000);
        clearInterval(sampleResult);
        view.onAnalysis = null;
        const elapsed = performance.now()-liveStart;
        const output = { variant, backend:view.backend, gpu:view.gpu, canvasSize:view.canvasSize, plotSize:view.plotSize,
            advances, elapsed, fps:1000*advances/elapsed, lagMedian:quantile(lags,.5),
            lagP95:quantile(lags,.95), lastCellLagP95:quantile(cellLags,.95), updateP95:quantile(interval,.95),
            analysisMedian:quantile(analysisTime,.5), analysisP95:quantile(analysisTime,.95),
            inputSamplesPerSecond:1000*(acknowledged-firstAcknowledged)/elapsed };
        if (view.waveProfile) output.wave = view.waveProfile.read(elapsed);
        const steadyXY = view.lissajous?.read();
        if (steadyXY) output.lissajous = { advances:view.lissajous.advances,
            fps:1000*view.lissajous.advances/elapsed, lagP95:quantile(xyLags,.95) };
        if (original) {
            output.steadyPaint = view.getPaintProfile();
            output.widgetCount = view.widgetCount;
            output.visibleWidgets = view.visibleWidgets;
            if (overview && (output.widgetCount !== 7 || output.visibleWidgets !== 7)) throw Error('Overview must show seven widgets');
            if (overview) {
                output.companionPaint = view.getOverviewProfile();
                output.spectrumWidgets = view.spectrumWidgets;
                if (output.spectrumWidgets.length !== 2 || output.spectrumWidgets.some(w => !w.bins ||
                    useWorkspaceV2 && w.backend !== 'v2'))
                    throw Error('Overview spectrum widgets did not publish: ' + JSON.stringify(output.spectrumWidgets));
            }
        }
        if (heatmap) {
            output.heatmap = view.heatmapBackend;
            if (output.heatmap !== (variant === 'workspace-gpu' ? 'WebGPU' : 'Canvas 2D'))
                throw Error('Unexpected workspace heatmap path: ' + output.heatmap);
        }
        if (trajectoryWorker) {
            output.trajectory = view.trajectoryResult;
            const expected = variant.endsWith('-worker') ? 'worker' : 'cpu';
            if (!output.trajectory.vertices || output.trajectory.backend !== expected)
                throw Error('The expected Lissajous backend did not publish a trajectory');
        }
        const rows = view.result.frequencies.length, columns = view.result.columns;
        if (rows !== 96 || columns !== 469) throw Error('The steady-state grid differs');
        output.rows = rows; output.columns = columns;
        if (view.result.streaming) output.streaming = view.result.streaming;
        const workspaceResult = useWorkspaceV2 ? { result: view.result, exactTask: view.exactTask } : null;

        // Keep capture running during the same modest wheel zoom and pointer motion.
        let step = 0, lastPaint, requested = 0;
        const frames = [], latency = [];
        view.onPaint = now => {
            if (lastPaint !== undefined) frames.push(now-lastPaint);
            lastPaint = now;
            if (requested) { latency.push(now-requested); requested = 0; }
        };
        const element = view.element, bounds = element.getBoundingClientRect();
        const gestures = setInterval(() => {
            const clientX = bounds.left+bounds.width*(.45+.09*Math.sin(step/8));
            const clientY = bounds.top+bounds.height*.5;
            requested ||= performance.now();
            element.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX,clientY}));
            element.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX,clientY,deltaY:step++%2?1:-1}));
        }, 17);
        await sleep(3000);
        clearInterval(gestures); view.onPaint = null;
        if (original) output.interactivePaint = view.getPaintProfile();
        if (failed) throw failed;
        view.check?.();
        if (!overview && latency.length < 25) throw Error('Too few interaction frames');
        if (steadyXY) {
            stopFeed();
            output.lissajous.stages = view.lissajous.calibrate(steadyXY);
            output.lissajous.verification = view.lissajous.verify();
        }
        if (variant === 'v2-stream' || variant === 'v2-previous' || useWorkspaceV2) {
            stopFeed();
            const actual = workspaceResult?.result ?? view.result;
            const { MorletTransform } = await import('./dsp/morlet.mjs');
            const reference = new MorletTransform().calculate(workspaceResult?.exactTask ?? {
                rate, values: tape(actual.end-history,history), visibleStart:history-count, visibleLength:count
            });
            let maxMagnitude = 0, maxPhase = 0;
            for (let i = 0; i < actual.magnitude.length; i++) {
                const expected = reference.magnitude[i], found = actual.magnitude[i];
                if (actual.reference[i] !== reference.reference[i] || Number.isFinite(found) !== Number.isFinite(expected))
                    throw Error('Streaming grid differs from the exact validity or edge mask');
                if (Number.isFinite(expected)) maxMagnitude = Math.max(maxMagnitude, Math.abs(found-expected)/reference.peak);
                if (expected > 1e-4*reference.peak) {
                    const delta = actual.phase[i]-reference.phase[i];
                    if (!Number.isFinite(delta)) throw Error('Missing phase at a valid grid point');
                    maxPhase = Math.max(maxPhase, Math.abs(Math.atan2(Math.sin(delta),Math.cos(delta))));
                }
            }
            if (maxMagnitude >= 1e-8 || maxPhase >= 1e-5)
                throw Error(`Streaming coefficient differs from exact reference (magnitude ${maxMagnitude}, phase ${maxPhase})`);
            output.coefficients = { cells:actual.magnitude.length, maxMagnitude, maxPhase };
        }
        if (waveVariant) output.waveVerification = await view.verifyWaveLayout();
        if (variant === 'workspace-gpu') output.pixelParity = await view.verifyHeatmap();
        if (variant === 'workspace-v2') {
            if (workspaceResult.result.engine !== 'v2') throw Error('The workspace did not paint a V2 result');
            output.lifecycle = await view.verifyLifecycle();
            output.fft = await view.verifyFft();
        }
        return { ...output, interactionFrames:frames.length ? frames.length+1 : latency.length,
            interactionSamples:latency.length, interactionFrameMedian:quantile(frames,.5),
            interactionFrameP95:quantile(frames,.95), eventToDrawP95:quantile(latency,.95) };
    } finally { stopFeed(); }
}
