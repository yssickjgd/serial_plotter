'use strict';

const { Worker } = require('node:worker_threads');
const { availableParallelism } = require('node:os');
const { join } = require('node:path');

const analysisKinds = Object.freeze([
    'array-frame-replay', 'binary-export', 'csv-export', 'fft', 'hex-assemble', 'hex-export', 'histogram',
    'monitor-search', 'numeric-text-export', 'pairSpectrum', 'protocol-csv-export', 'protocol-decode', 'protocol-encode',
    'protocol-stream-batch', 'protocol-stream-check', 'protocol-stream-close', 'protocol-stream-open', 'protocol-sync',
    'protocol-text-export', 'raw-replay-batch', 'raw-replay-close', 'raw-replay-open', 'raw-replay-recover', 'signal-summary',
    'spectrogram-close', 'spectrogram-open', 'spectrogram-read', 'synchronized-csv-export', 'system-response',
    'text-count', 'text-export', 'text-prepare', 'time-scan', 'trajectory', 'wavelet', 'wavelet-csv-export',
    'wavelet-history', 'workspace-sync'
]);
const parallelJobs = new Set([
    'array-frame-replay', 'binary-export', 'csv-export', 'fft', 'hex-assemble', 'hex-export', 'histogram', 'monitor-search',
    'numeric-text-export', 'pairSpectrum', 'protocol-csv-export', 'protocol-decode', 'protocol-encode', 'protocol-stream-check',
    'protocol-text-export', 'signal-summary', 'synchronized-csv-export', 'system-response',
    'text-count', 'text-export', 'text-prepare', 'time-scan', 'trajectory', 'wavelet-csv-export'
]);
const stftJobs = new Set(['spectrogram-open', 'spectrogram-read', 'spectrogram-close']);

function analysisError(message, code) {
    return Object.assign(new Error(message), { code });
}

function sampleOrdinal(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('STFT 样点序号无效');
    return value;
}

const maxInputPoints = 2500000;

function referenceRange(reference) {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)) throw new TypeError('STFT 输入引用无效');
    const { first, end } = reference;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || end <= first || end - first > maxInputPoints)
        throw new RangeError('STFT 输入引用区间无效');
    return end - first;
}

function analysisWorkerCount(workers = availableParallelism() - 2) {
    return Math.max(1, Math.floor(workers));
}

function createAnalysis({ readCapture = () => null, engine = 'cpu', workers } = {}) {
    const slots = new Array(analysisWorkerCount(workers)).fill(null);
    const stftSlot = Math.min(1, slots.length - 1);
    const parallelStart = Math.min(stftSlot + 1, slots.length - 1);
    const stftDispatches = new Map();
    let nextId = 0, generation = 0, disposed = false, waveletPending = null;

    function stop(index, error) {
        const slot = slots[index];
        if (!slot) return;
        slots[index] = null;
        for (const { reject } of slot.pending.values()) reject(error);
        slot.pending.clear();
        return slot.worker.terminate();
    }

    function selectSlot(task) {
        if (stftJobs.has(task.kind)) return stftSlot;
        if (task.workspaceRead !== undefined || !parallelJobs.has(task.kind)) return 0;
        let best = parallelStart;
        for (let i = parallelStart; i < slots.length; i++) {
            if (slots[i]?.pending.size === 0) return i;
            if ((slots[i]?.pending.size ?? 0) < (slots[best]?.pending.size ?? 0)) best = i;
        }
        return best;
    }

    function send(task, expectedGeneration = generation) {
        if (disposed || expectedGeneration !== generation)
            return Promise.reject(analysisError('后端分析会话已重置', 'backend-kernel-reset'));
        const index = selectSlot(task);
        if (!slots[index]) {
            const worker = new Worker(join(__dirname, 'node_analysis_worker.cjs'), { workerData: { engine } });
            const slot = slots[index] = { worker, pending: new Map() };
            const failed = () => {
                if (slots[index] !== slot) return;
                if (index === 0) void clear();
                else void stop(index, analysisError('后端分析工作线程已重置', 'backend-kernel-reset'));
            };
            worker.on('error', failed);
            worker.on('exit', failed);
            worker.on('message', ({ id, value, error }) => {
                if (slots[index] !== slot) return;
                const request = slot.pending.get(id);
                if (!request) return;
                slot.pending.delete(id);
                if (error) request.reject(analysisError(error.message, error.code));
                else request.resolve(value);
            });
        }
        const { worker, pending } = slots[index];
        const id = ++nextId;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            // STFT columns remain owned by the worker's shared cache.
            const transferable = (index !== 0 && !stftJobs.has(task.kind)) || task.kind === 'legacy-wavelet';
            try { worker.postMessage({ id, task, transferable }); }
            catch (error) { pending.delete(id); reject(error); }
        });
    }

    async function prepareStftInput(task, current) {
        if (task.kind !== 'spectrogram-read') return task;
        const { first, workspaceRead, pcmRead, arrayRead, cuts } = task;
        const references = [pcmRead, arrayRead, workspaceRead].filter(reference => reference !== undefined);
        if (references.length > 1 || references.length && task.values != null) throw new TypeError('STFT 只能从一个输入读取样点');
        if (!references.length) return task;
        if (workspaceRead !== undefined) {
            const input = await send({ kind: 'spectrogram-input', first, workspaceRead, cuts }, current);
            return { ...task, ...input };
        }
        const [reference] = references;
        sampleOrdinal(sampleOrdinal(first) + referenceRange(reference));
        // Keep cuts at the first sample because the STFT source can join this block with its prior tail.
        const samples = await readCapture(reference, { partial: true, requireRetainedRange: true });
        if (!samples) throw analysisError('采集样点已移出后端保留范围', 'spectrogram-input-stale');
        return { ...task, values: samples.values, cuts: [...(cuts ?? []), ...(samples.cuts ?? [])] };
    }

    function runStft(task, current) {
        if (task.kind === 'spectrogram-open') return send(task, current);
        // Resolve workspace snapshots in workspace request order, then dispatch each subscription's reads and close in order.
        const id = task.subscriptionId;
        const input = prepareStftInput(task, current).then(task => ({ task }), error => ({ error }));
        const previous = stftDispatches.get(id);
        const ready = previous ? previous.then(() => input) : input;
        stftDispatches.set(id, ready);
        return ready.then(prepared => {
            if (stftDispatches.get(id) === ready) stftDispatches.delete(id);
            if ('error' in prepared) throw prepared.error;
            return send(prepared.task, current);
        });
    }

    async function captureWavelet(container, task) {
        const reference = container.pcmRead ?? container.arrayRead;
        if (reference == null) return task;
        if (container.workspaceRead || Object.hasOwn(task, 'values')) throw new TypeError('小波样点引用无效');
        const samples = await readCapture(reference, { partial: false });
        if (!samples) throw analysisError('采集样点已移出后端保留范围', 'wavelet-input-stale');
        return { ...task, ...samples };
    }

    async function run(task) {
        const current = generation;
        if (!task || !analysisKinds.includes(task.kind)) throw analysisError('分析任务类型无效', 'analysis-kind');
        if (stftJobs.has(task.kind)) return runStft(task, current);
        if (task.kind === 'wavelet') task = await captureWavelet(task, task);
        if (task.kind === 'wavelet-history') {
            if (!Array.isArray(task.blocks) || !task.blocks.length || task.blocks.length > 16)
                throw new RangeError('小波历史块批次无效');
            const blocks = [];
            for (const block of task.blocks) {
                if (!block?.task || typeof block.task !== 'object') throw new TypeError('小波历史块无效');
                blocks.push({ tile: block.tile, stable: block.stable, workspaceRead: block.workspaceRead,
                    task: await captureWavelet(block, block.task) });
            }
            task = { ...task, blocks };
        }
        return send(task, current);
    }

    async function runWavelet(header, payload = new Uint8Array()) {
        if (waveletPending) throw analysisError('已有小波任务正在计算', 'busy');
        const token = waveletPending = {};
        const current = generation;
        try {
            let samples;
            if (Object.hasOwn(header, 'pcmRead')) {
                if (payload.byteLength || header.windowStream !== undefined) throw new TypeError('小波 PCM 输入不能同时上传样点');
                samples = await readCapture(header.pcmRead, { partial: false });
                if (!samples) throw analysisError('PCM 样点已移出后端保留范围', 'wavelet-input-stale');
            }
            const result = await send({ kind: 'legacy-wavelet', header, payload, samples }, current);
            return { meta: result.meta, payload: Buffer.from(result.payload.buffer, result.payload.byteOffset, result.payload.byteLength) };
        } finally {
            if (waveletPending === token) waveletPending = null;
        }
    }

    function clear() {
        generation++;
        waveletPending = null;
        stftDispatches.clear();
        const error = analysisError('后端分析会话已重置', 'backend-kernel-reset');
        return Promise.all(slots.map((_slot, index) => stop(index, error)));
    }

    return { run, runWavelet, clear, analysisKinds, getEngine: () => send({ kind: 'get-engine' }),
        dispose() { disposed = true; return clear(); } };
}

module.exports = { createAnalysis, analysisWorkerCount, analysisKinds, analysisError, maxInputPoints, referenceRange, sampleOrdinal };
