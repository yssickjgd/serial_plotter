/** Optional module Worker for the original workspace's live wavelet view. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const { waveletContextSamples, waveletHighBandStart, waveletResolutionGrid } =
        typeof module !== 'undefined' ? require('./wavelet') : S;

    class WorkspaceWaveletBackend {
        constructor(createWorker) {
            this.createWorker = createWorker;
            this.available = true;
            this.nextId = 0;
        }

        run(task, { signal } = {}) {
            if (!this.available || this.job || signal?.aborted) return Promise.resolve(null);
            const grid = waveletResolutionGrid(task);
            const { first: inputFirst, key, samples } = task.liveBlocks;
            const end = inputFirst + (samples?.length ?? task.values.length);
            const stream = [key, task.rate, task.visibleLength, Boolean(task.removeDc), grid.frequencyScale, grid.rows,
                task.frequencyRows, task.frequencyBand].join('/');
            const retained = this.previous?.stream === stream ? this.previous.end : 0;
            const payloadFirst = retained > inputFirst && retained < end ? retained : inputFirst;
            // Only transfer the delta. The original task is still used for exact CSV export.
            const offset = payloadFirst - inputFirst;
            const values = samples ? samples.read(offset) : task.values.slice(offset);
            const window = { values, inputFirst, payloadFirst, first: inputFirst + task.visibleStart,
                end, rate: task.rate, visibleStart: task.visibleStart, visibleLength: task.visibleLength,
                cuts: task.cuts, edgeExtension: task.edgeExtension, removeDc: Boolean(task.removeDc),
                frequencyScale: grid.frequencyScale, frequencyRows: grid.rows, epoch: 0,
                ...(grid.frequencyBand !== undefined && {
                    frequencyCenters: Float64Array.from({ length: grid.rows }, (_, i) => grid.frequencyAt(i))
                }),
                capacity: task.visibleLength + waveletContextSamples(task.visibleLength) };
            return new Promise(resolve => {
                const id = ++this.nextId;
                this.job = { id, resolve, signal, stream, end, grid };
                this.job.abort = () => this._close();
                signal?.addEventListener('abort', this.job.abort, { once: true });
                try {
                    const worker = this.worker ?? this._start();
                    worker.postMessage({ id, type: 'wavelet', window, streamRevision: stream, splitBands: true }, [values.buffer]);
                } catch {
                    this._fail();
                }
            });
        }

        releaseStream(owner) {
            if (!this.job && this.previous?.stream.startsWith(owner + '/')) this._close();
        }

        _start() {
            const worker = this.worker = this.createWorker();
            worker.onerror = worker.onmessageerror = () => { if (this.worker === worker) this._fail(); };
            worker.onmessage = ({ data }) => {
                const job = this.job;
                if (this.worker !== worker || !job || data.id !== job.id) return;
                const result = data.result, { grid } = job;
                if (!data.ok || !result?.streaming || result.hop !== grid.hop || result.columns !== grid.columns ||
                    result.frequencies?.length !== grid.rows || result.magnitude?.length !== grid.rows * grid.columns) {
                    this._fail();
                    return;
                }
                const { rows, reused, computed } = result.streaming;
                let minMagnitude = Infinity;
                for (const value of result.magnitude) if (Number.isFinite(value) && value < minMagnitude) minMagnitude = value;
                this.previous = { stream: job.stream, end: job.end };
                this._finish({ ...result, engine: 'v2', first: grid.first, fullRows: grid.rows,
                    fullColumns: grid.fullColumns, rowStart: 0, positions: grid.positions,
                    frequencyScale: grid.frequencyScale, highBandStart: waveletHighBandStart('morlet', grid.nyquist),
                    ...(grid.frequencyBand !== undefined && { frequencyBand: grid.frequencyBand }),
                    minMagnitude, incremental: { rows, reused, calculated: computed } });
            };
            return worker;
        }

        _finish(result) {
            const job = this.job;
            this.job = null;
            job?.signal?.removeEventListener('abort', job.abort);
            job?.resolve(result);
        }

        _close() {
            this.worker?.terminate();
            this.worker = this.previous = null;
            this._finish(null);
        }

        _fail() {
            this.available = false;
            this._close();
        }
    }

    if (typeof module !== 'undefined') module.exports = { WorkspaceWaveletBackend };
    else if (['http:', 'https:'].includes(root.location?.protocol) && typeof root.Worker === 'function' &&
        new URLSearchParams(root.location.search).get('engine') !== 'legacy') {
        const url = new URL('v2/dspWorker.mjs', root.document.baseURI);
        S.workspaceWaveletBackend = new WorkspaceWaveletBackend(() => new Worker(url, { type: 'module' }));
        S.workspaceFftModule = new URL('v2/dsp/fft.mjs', root.document.baseURI).href;
        S.workspaceHistoryModule = new URL('v2/historyWorker.mjs', root.document.baseURI).href;
        if (typeof root.OffscreenCanvas === 'function')
            S.workspacePoseModule = new URL('v2/poseWorker.mjs', root.document.baseURI).href;
        S.workspaceTrajectoryEnabled = new URLSearchParams(root.location.search).get('trajectory') !== 'cpu';
        if (root.navigator?.gpu && new URLSearchParams(root.location.search).get('heatmap') === 'webgpu')
            S.workspaceHeatmapModule = new URL('v2/workspaceHeatmap.mjs', root.document.baseURI).href;
    }
})(globalThis);
