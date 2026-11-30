import { morletContext, morletHop } from './dsp/morlet.mjs';
import { startMicrophone, demoSerialTapes, playSerial } from './inputs.mjs';
import { createRenderer } from './renderer.mjs';

class WorkerClient {
    next = 0;
    pending = new Map();
    constructor(script) {
        this.worker = new Worker(new URL(script, import.meta.url), { type: 'module' });
        this.worker.onmessage = ({ data }) => {
            const job = this.pending.get(data.id);
            if (!job) return;
            this.pending.delete(data.id);
            if (data.ok) job.resolve(data);
            else job.reject(new Error(data.error));
        };
        this.worker.onerror = event => {
            const error = new Error(event.message || 'Worker 加载失败');
            this.failure = error;
            for (const job of this.pending.values()) job.reject(error);
            this.pending.clear();
        };
    }
    request(type, fields, transfer = []) {
        if (this.failure) return Promise.reject(this.failure);
        const id = ++this.next;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try { this.worker.postMessage({ id, type, ...fields }, transfer); }
            catch (error) { this.pending.delete(id); reject(error); }
        });
    }
    close() { this.worker.terminate(); }
}

function plotSeries(trace, first, end, min, max) {
    if (!trace?.values.length) return null;
    for (const value of trace.values) { min = Math.min(min, value); max = Math.max(max, value); }
    if (!(max > min)) { min -= .5; max += .5; }
    return { trace, first, end, min, max };
}

const byId = id => document.getElementById(id);
const canvas = byId('graphics'), scope = byId('scope'), sourceField = byId('source'), channelField = byId('channel');
const status = byId('status'), legend = [...scope.querySelectorAll('[data-legend]')];
const plotElements = [...scope.querySelectorAll('.plot')];
const options = new URLSearchParams(location.search);
const solo = options.has('bench');
const fullWavelet = solo && options.has('fullWavelet');
const splitWaveletBands = !solo || !options.has('singleBandWorker');
if (solo) document.body.classList.add('benchmark');
const capture = new WorkerClient('./engineWorker.mjs');
const workers = { spectrum: new WorkerClient('./dspWorker.mjs'), wavelet: new WorkerClient('./dspWorker.mjs') };
const sources = new Map(), analysis = {};
const zoom = [[0,1], [0,1], [0,1]];
let renderer, selected = 'serial-a', channel = 0, revision = 0, wavelet, frequency, traces = [], frame = 0, panels = [];
let pointer = null, stopReplay, stopMicrophone, traceRequest = false, traceKey = '', lastDraw;
const report = error => { status.textContent = error instanceof Error ? error.message : String(error); };

function requestDraw() {
    if (!frame) frame = requestAnimationFrame(paint);
}
function paint(now) {
    frame = 0;
    if (!renderer || !renderer.draw({ panels, traces, spectrum: frequency, wavelet, zoom })) return;
    if (wavelet) {
        const frequencyRange = `${wavelet.frequencies[0]?.toPrecision(3) ?? '–'} Hz – ${wavelet.rate / 2} Hz`;
        if (legend[2].textContent !== frequencyRange) legend[2].textContent = frequencyRange;
        lastDraw = { end: wavelet.end, first: wavelet.first, now, epoch: wavelet.epoch };
    }
    drawCursor();
    window.v2?.onPaint?.(now, lastDraw);
}
function resize() {
    const dpr = window.devicePixelRatio || 1;
    const bounds = scope.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(canvas.clientWidth*dpr)); canvas.height = Math.max(1, Math.round(canvas.clientHeight*dpr));
    panels = plotElements.map(el => {
        if (!el.offsetWidth) return null;
        const r = el.getBoundingClientRect();
        const x = Math.max(0, Math.round((r.left-bounds.left-scope.clientLeft)*dpr));
        const y = Math.max(0, Math.round((r.top-bounds.top-scope.clientTop)*dpr));
        return { x, y, width: Math.min(canvas.width-x, Math.round(r.width*dpr)), height: Math.min(canvas.height-y, Math.round(r.height*dpr)) };
    });
    requestDraw(); requestTraces();
}
function drawCursor() {
    const cross = byId('cross'), out = byId('cursor');
    cross.hidden = out.hidden = !pointer;
    if (!pointer) return;
    cross.style.left = pointer.left + 'px';
    if (pointer.plot === 2 && wavelet?.columns && wavelet.frequencies.length) {
        const fraction = zoom[2][0] + (zoom[2][1]-zoom[2][0])*pointer.x;
        const col = Math.min(wavelet.columns-1, Math.floor(fraction*wavelet.columns));
        const row = Math.min(wavelet.frequencies.length-1, Math.floor((1-pointer.y)*wavelet.frequencies.length));
        const at = row*wavelet.columns+col, value = wavelet.magnitude[at];
        out.textContent = `${((wavelet.first+col*wavelet.hop)/wavelet.rate).toFixed(4)} s · ${wavelet.frequencies[row].toPrecision(4)} Hz · ` +
            (Number.isFinite(value) ? value.toPrecision(6) + (wavelet.reference[at] ? ' · 边缘参考' : '') : '无样点');
    } else out.textContent = pointer.plot === 1 && frequency
        ? `${((zoom[1][0]+(zoom[1][1]-zoom[1][0])*pointer.x)*frequency.rate/2).toFixed(2)} Hz`
        : `${((zoom[0][0]+(zoom[0][1]-zoom[0][0])*pointer.x)*5).toFixed(3)} s`;
}
function setZoom(index, start, end) {
    const span = Math.min(1, Math.max(.025, end-start));
    const first = Math.max(0, Math.min(1-span, start));
    zoom[index] = [first, first+span];
    requestDraw();
}
plotElements.forEach((el, index) => {
    let drag;
    const position = e => {
        const r = el.getBoundingClientRect();
        return Math.max(0, Math.min(1, (e.clientX-r.left)/r.width));
    };
    el.addEventListener('wheel', e => {
        e.preventDefault();
        const x = position(e), [start,end] = zoom[index], span = (end-start)*Math.exp(Math.sign(e.deltaY)*.19);
        setZoom(index, start+(end-start-span)*x, start+(end-start-span)*x+span);
    }, { passive: false });
    el.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        el.setPointerCapture(e.pointerId);
        drag = { x: position(e), bounds: zoom[index] };
    });
    el.addEventListener('pointermove', e => {
        const r = el.getBoundingClientRect(), x = position(e);
        if (drag) {
            const [start,end] = drag.bounds, delta = (drag.x-x)*(end-start);
            setZoom(index,start+delta,end+delta);
        }
        pointer = { plot:index,x,y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height)),
            left:e.clientX-scope.getBoundingClientRect().left };
        requestDraw();
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture'])
        el.addEventListener(event, () => { drag = null; });
    el.addEventListener('pointerleave', () => { pointer = null; requestDraw(); });
    el.addEventListener('dblclick', () => setZoom(index,0,1));
    el.addEventListener('keydown', e => { if (e.key === 'Home' || e.key === 'Escape') setZoom(index,0,1); });
});

function configureChannels() {
    const total = sources.get(selected)?.channels ?? (selected === 'pcm' ? 1 : 25);
    channel = Math.min(channel,total-1); channelField.replaceChildren();
    for (let i = 0; i < total; i++) channelField.add(new Option('CH' + String(i+1).padStart(5,'0'), String(i)));
    channelField.value = String(channel);
}
function select(source, activeChannel = 0) {
    selected = source; channel = activeChannel; revision++; traceKey = ''; configureChannels();
    sourceField.value = source; wavelet = frequency = null; traces = []; lastDraw = null;
    for (let i = 0; i < 3; i++) setZoom(i,0,1);
    requestTraces(); requestAnalysis('spectrum'); requestAnalysis('wavelet');
}
sourceField.onchange = () => select(sourceField.value);
channelField.onchange = () => select(selected, Number(channelField.value));

async function openSource(id, rate, channels, serial = false) {
    if (sources.has(id)) await capture.request('close', { source: id });
    await capture.request('open', { source: id, rate, channels, capacity: Math.ceil(rate*6.25), storage:'float32', serial });
    const state = { id, rate, channels, end: 0, version: 0, frames: 0, errors: 0 };
    sources.set(id,state);
    if (id === selected) select(id);
    return state;
}
async function push(id, type, payload, transfer) {
    const state = sources.get(id);
    if (!state) throw new Error('数据来源尚未打开');
    const ack = await capture.request(type, { source: id, ...payload }, transfer);
    if (sources.get(id) !== state) return ack;
    state.end = ack.end; state.version = ack.version;
    state.frames = ack.frames ?? state.frames; state.errors = ack.droppedBytes ?? state.errors;
    if (!solo && type === 'bytes') {
        const a = sources.get('serial-a'), b = sources.get('serial-b');
        status.textContent = `A ${a?.frames ?? 0} 帧 · B ${b?.frames ?? 0} 帧 · 已跳过 ${(a?.errors ?? 0)+(b?.errors ?? 0)} B`;
    }
    requestTraces(); requestAnalysis('spectrum'); requestAnalysis('wavelet');
    return ack;
}
function requestTraces() {
    if (solo || traceRequest || !panels[0]) return;
    const ids = selected === 'pcm' ? ['pcm'] : ['serial-a','serial-b'];
    const width = panels[0].width, current = revision;
    const key = [current,width,...ids.map(id => sources.get(id)?.version)].join('/');
    if (key === traceKey) return;
    traceKey = key; traceRequest = true;
    const states = ids.map(id => sources.get(id)).filter(Boolean);
    Promise.all(states.map(state => capture.request('trace',{ source:state.id, width, channel: Math.min(channel,state.channels-1),
        from: Math.max(0,state.end-Math.round(state.rate*5)), until:state.end }))).then(answers => {
        if (current !== revision) return;
        let min = Infinity, max = -Infinity;
        for (const { result } of answers) for (const value of result.values) { min = Math.min(min,value); max = Math.max(max,value); }
        traces = answers.map(({ result }) => plotSeries(result,result.first,result.end,min,max));
        requestDraw();
    }).catch(report).finally(() => { traceRequest = false; requestTraces(); });
}
function requestAnalysis(type) {
    if (solo && type === 'spectrum') return;
    const source = sources.get(selected), current = revision;
    if (!source?.end || analysis[type]?.busy) return;
    const key = [current,source.version].join('/');
    if (analysis[type]?.key === key) return;
    const streaming = type === 'wavelet' && !fullWavelet;
    const previous = streaming && analysis[type]?.revision === current ? analysis[type].previous : undefined;
    const job = analysis[type] = { key, busy:true, revision:current, previous };
    const count = Math.round(source.rate*5), context = type === 'wavelet' ? morletContext(count) : 0;
    const hop = streaming ? morletHop(count) : 1;
    const started = performance.now();
    capture.request('analysis',{ source:source.id, count, context, channel, until:source.end, previous, hop }).then(({ result: input }) => {
        if (current !== revision) return null;
        if (input.end === previous?.end && input.epoch === previous.epoch) return null;
        job.previous = undefined;
        return workers[type].request(type,{ window:input, width:panels[1]?.width ?? 850,
            streamRevision:streaming ? current : undefined, splitBands:splitWaveletBands },[input.values.buffer]);
    }).then(reply => {
        if (!reply || current !== revision) return;
        const { result } = reply;
        if (type === 'wavelet') {
            wavelet = result;
            job.previous = { end:result.end, epoch:result.epoch, visibleLength:result.visibleLength };
        }
        else {
            frequency = plotSeries(result,0,result.size/2+1,0,0);
            if (frequency) frequency.rate = result.rate;
            legend[1].textContent = result.size ? `${(result.dominantBin*result.rate/result.size).toFixed(2)} Hz` : '';
        }
        window.v2?.onAnalysis?.(type, performance.now()-started, result);
        requestDraw();
    }).catch(report).finally(() => { job.busy = false; requestAnalysis(type); });
}

async function replay(tapes) {
    stopReplay?.();
    await Promise.all(['serial-a','serial-b'].map(id => openSource(id,1000,25,true)));
    select('serial-a');
    stopReplay = playSerial(tapes,(i,bytes) => {
        const id = i ? 'serial-b' : 'serial-a';
        void push(id,'bytes',{ bytes },[bytes.buffer]).catch(report);
    });
}
let busy = false;
async function action(work) {
    if (busy) return;
    busy = true;
    try { await work(); } catch (error) { report(error); }
    finally { busy = false; }
}
byId('mic').onclick = () => void action(async () => {
    if (stopMicrophone) {
        await stopMicrophone(); stopMicrophone = null; byId('mic').textContent = '开始麦克风'; return;
    }
    stopMicrophone = await startMicrophone(async (rate, channels) => {
        await openSource('pcm',rate,channels);
        select('pcm');
        status.textContent = `麦克风 · ${rate} Hz · ${channels} 声道`;
    }, (first, planes) => void push('pcm','append',{ first,planes },planes.map(p => p.buffer)).catch(report));
    byId('mic').textContent = '停止麦克风';
});
byId('demo').onclick = () => void action(() => replay(demoSerialTapes()));
byId('tapes').onchange = event => void action(async () => {
    const files = [...event.target.files]; event.target.value = '';
    if (files.length !== 2) throw new Error('请选择两份 25 路 JustFloat 原始字节文件');
    await replay(await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer()))));
});
window.v2 = { ready:false, sources, openSource, push, select, replay, setZoom, get wavelet() { return wavelet; },
    get frequency() { return frequency; }, get traces() { return traces; }, get lastDraw() { return lastDraw; } };
try {
    renderer = await createRenderer(canvas);
    window.v2.gpu = renderer.status; byId('backend').textContent = renderer.status.backend;
    configureChannels(); resize(); new ResizeObserver(resize).observe(scope);
    window.v2.ready = true;
} catch (error) { report(error); }
window.addEventListener('pagehide', () => {
    stopReplay?.(); void stopMicrophone?.(); capture.close();
    Object.values(workers).forEach(worker => worker.close());
    renderer?.close();
}, { once:true });
