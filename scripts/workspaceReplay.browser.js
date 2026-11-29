/* Loaded only by benchmarkWorkspace.js, before the ordinary application starts. */
(() => {
    const scenario = new URLSearchParams(location.search).get('scene');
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
        queued(pool, job) { job.replayQueued = now(); },
        dispatch(pool, job) { job.replayDispatched = now(); },
        returned(pool, job, data) {
            if (!measured(job.replayQueued) || !Number.isFinite(data.workMs)) return;
            const kind = job.task.gpuInverse ? 'gpuWorker' : job.task.kind;
            record(kind + 'Queue', job.replayDispatched - job.replayQueued);
            record(kind + 'Compute', data.workMs);
            record(kind + 'TransferAndDelivery', now() - job.replayDispatched - data.workMs);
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
    async function run() {
        await SerialPlotter.applicationReady;
        const { application: app } = SerialPlotter;
        app.applyConfig(config);
        await Promise.all([...app.service.sources].map(source => source.ready));
        if (app.widgets.widgets.size !== 0) throw Error('A previous layout was retained');
        const sources = [app.service, app.serialSources.get('serial-2')?.capture];
        if (!sources[1]) throw Error('Configuration failed to install both sources');
        const layout = scenario === 'single' ? ['A'] : ['A','B','A','B','fft','fftB'];
        if (scenario === 'wavelet') layout.push('cwt');
        const widgets = layout.map((name, i) => {
            const cwt = name === 'cwt', fft = name.startsWith('fft');
            const source = name.endsWith('B') ? 1 : 0, type = cwt ? 'wavelet' : 'wave';
            const settings = cwt ? { frequencyRows: 192, timeColumns: 5000,
                viewMode: scenario.includes('-phase') ? 'phase' : 'magnitude' } : {
                channels: Array.from({ length: 25 }, (_, j) => ({ visible: j === i || (!fft && j === i+1) })),
                plotViewMode: fft ? 'frequency' : 'time' };
            settings.connectionSource = source ? 'serial-2' : 'primary';
            const widget = app.widgets.create({ type, settings, rect: {
                x: (i % 3)*390, y: Math.floor(i/3)*200, width: 380, height: 190 } });
            const { view } = widget, method = cwt ? 'renderNow' : 'draw', draw = view[method];
            const state = { source, kind: cwt ? 'cwt' : fft ? 'fft' : 'time', last: null, updates: 0 };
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
                        if (last !== state.last && Number.isFinite(last)) state.updates++;
                    }
                    if (Number.isFinite(last)) state.last = last;
                }
                return result;
            };
            return state;
        });
        app.workspace.setZoom(.6, { x: 0, y: 0 });
        app.workspace.viewport.scrollTo(0, 0);
        await wait(200);
        const area = app.workspace.viewport.getBoundingClientRect();
        for (const entry of app.workspace.entries.values()) {
            const box = entry.element.getBoundingClientRect();
            if (box.left < area.left-2 || box.top < area.top-2 || box.right > area.right+2 || box.bottom > area.bottom+2)
                throw Error('Control outside viewport ' + JSON.stringify([entry.id, box, area, innerWidth, innerHeight]));
        }
        const warm = 2500, duration = 7000, prefill = 5000, batch = 10, points = prefill + warm + duration;
        const tapes = [tape(0,points),tape(1,points)];
        const sha256 = await Promise.all(tapes.map(async a => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),
            b => b.toString(16).padStart(2,'0')).join('')));
        const epoch = Date.now()-prefill;
        const receive = (i, n, k) => sources[i].receive(tapes[i].subarray(104*k,104*(k+n)),
            { timestamp: epoch+k+n, arrival: k+n });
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
            if (measured(due)) {
                record('replayLate',Math.max(0,now()-due));
                for (const state of widgets) if (state.last !== null)
                    record(state.kind+'Lag',k-1-state.last);
            }
            for (let i=0;i<2;i++) receive(i,batch,k);
        }
        await wait(500);
        const counts = sources.map(c => c.numericSource.frames.length);
        const parseErrors = sources.map(c => c.numericSource.parser.failCount);
        if (counts.some(n => n !== points) || parseErrors.some(Boolean) || widgets.some(w => !w.updates) ||
            (scenario !== 'single' && !metrics.fftCompute?.length) || (scenario === 'wavelet' && !metrics.waveletCompute?.length))
            throw Error('Incomplete replay ' + JSON.stringify({ counts, parseErrors, widgets, metrics:Object.keys(metrics) }));
        return { scenario, counts, parseErrors, sha256:sha256.join('/'), widgets, browser:navigator.userAgent,
            cores:navigator.hardwareConcurrency, size:[innerWidth,innerHeight], metrics };
    }
    addEventListener('load', async () => {
        let data;
        try { data = await run(); } catch (error) { data = { error: String(error.stack || error) }; }
        const response = await fetch(replayReportPath, { method:'POST', body: JSON.stringify(data) });
        if (response.ok) { const { next } = await response.json(); if (next) location.replace('/?scene='+next+'&run='+Date.now()); }
    });
})();
