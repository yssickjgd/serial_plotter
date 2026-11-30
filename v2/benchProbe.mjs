const rate = 48000, count = rate*5, history = 300000, packet = 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const point = i => .7*Math.sin(i*.052)+.22*Math.cos(i*.447)+.05*Math.sin(i*2.1)+(i%41017===0?.6:0);
const tape = (first, length) => Float32Array.from({length},(_,i)=>point(first+i));
const quantile = (values,p) => {
    const ordered = [...values].sort((a,b)=>a-b);
    return ordered[Math.max(0,Math.ceil(ordered.length*p)-1)] ?? null;
};

function mainView() {
    const app = SerialPlotter.application;
    const el = id => document.getElementById(id);
    const set = (id,value) => {
        el(id).value = value;
        el(id).dispatchEvent(new Event('change',{bubbles:true}));
    };
    set('max-points','300000');
    el('serial-manager-open').click(); el('serial-source-add').click();
    set('conn-type','microphone'); el('serial-manager-close').click();
    const source = app.serialSources.get('serial-2').capture;
    const widget = app.widgets.create({type:'wavelet',settings:{connectionSource:'serial-2',channel:0},
        rect:{x:0,y:0,width:850,height:410}});
    set('wavelet-window','5');
    const view = widget.view;
    const paint = view.renderNow;
    const listeners = { onPaint:null };
    view.renderNow = function(...args) {
        const before = this.completedDraws;
        const value = paint.apply(this,args);
        if (this.completedDraws !== before) listeners.onPaint?.(performance.now());
        return value;
    };
    return {
        ingest(first, samples) { source.receiveAudio([samples],first*1000/rate,rate); },
        get result() { return view.waveletDrawSnapshot?.result; },
        get end() { return (view.waveletDrawSnapshot?.viewOrdinal ?? -1)+1; },
        get ready() { return view.waveletDrawSnapshot?.windowCount===count; },
        get warm() { return view.waveletDrawSnapshot?.result.incremental?.rows >= 41; },
        get canvasSize() { return [view.width,view.height]; },
        get plotSize() { return [Math.round(view.area.width), Math.round(view.area.height)]; },
        get element() { return view.svg; },
        set onPaint(fn) { listeners.onPaint = fn; },
        backend:'main Canvas 2D'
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

export async function run(variant, plotSize) {
    const view = variant === 'main' ? mainView() : await v2View(plotSize);
    if (variant !== 'main' && (view.backend !== 'WebGPU' || view.gpu.fallback)) throw Error('Hardware WebGPU unavailable');
    let next = history, acknowledged = history, failed;
    await view.ingest(0,tape(0,history));
    const start = performance.now();
    const timer = setInterval(() => {
        try {
            const target = start + (next-history)*1000/rate;
            if (performance.now()+1 < target) return;
            const first = next;
            next += packet;
            Promise.resolve(view.ingest(first,tape(first,packet)))
                .then(() => { acknowledged = Math.max(acknowledged,first+packet); }, error => { failed = error; });
        } catch (error) { failed = error; }
    }, 5);
    try {
        const warmUntil = performance.now()+8000;
        while (!view.ready || !view.warm || performance.now()<warmUntil) {
            if (failed) throw failed;
            if (performance.now()>warmUntil+18000)
                throw Error('Analysis warm up timed out. ' + (document.getElementById('status')?.textContent ?? ''));
            await sleep(100);
        }
        let latest = view.end, advances = 0;
        const lags = [], cellLags = [], interval = [], analysisTime = [];
        view.onAnalysis = elapsed => analysisTime.push(elapsed);
        let lastResult;
        const liveStart = performance.now();
        const sampleResult = setInterval(() => {
            if (view.end > latest) {
                latest = view.end; advances++;
                if (lastResult !== undefined) interval.push(performance.now()-lastResult);
                lastResult = performance.now();
            }
            if (latest > 0) {
                lags.push(1000*Math.max(0,acknowledged-latest)/rate);
                if (variant !== 'main') {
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
            analysisMedian:quantile(analysisTime,.5), analysisP95:quantile(analysisTime,.95) };
        const rows = view.result.frequencies.length, columns = view.result.columns;
        if (rows !== 96 || columns !== 469) throw Error('The steady-state grid differs');
        output.rows = rows; output.columns = columns;
        if (view.result.streaming) output.streaming = view.result.streaming;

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
        if (failed) throw failed;
        view.check?.();
        if (latency.length < 25) throw Error('Too few interaction frames');
        if (variant === 'v2-stream' || variant === 'v2-previous') {
            clearInterval(timer);
            const actual = view.result;
            const { MorletTransform } = await import('./dsp/morlet.mjs');
            const reference = new MorletTransform().calculate({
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
        return { ...output, interactionFrames:frames.length+1, interactionFrameMedian:quantile(frames,.5),
            interactionFrameP95:quantile(frames,.95), eventToDrawP95:quantile(latency,.95) };
    } finally { clearInterval(timer); }
}
