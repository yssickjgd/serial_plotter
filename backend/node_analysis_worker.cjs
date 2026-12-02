'use strict';

const { parentPort, workerData, isMarkedAsUntransferable } = require('node:worker_threads');
const { analysisError } = require('./node_analysis.cjs');
const { replayArray } = require('./node_capture_array.cjs');
const { runWorkspace } = require('./workspace_kernel.cjs');
const { runProtocolSync } = require('./protocol_sync_kernel.cjs');
const { runProtocol, createProtocolStreams } = require('./protocol_kernel.cjs');
const { runTextExport } = require('./text_kernel.cjs');
const { createRawReplay } = require('./raw_kernel.cjs');
const { createStftSubscriptions, readStftWorkspace } = require('./node_analysis_stft.cjs');
const { createWaveletJobs } = require('./node_analysis_wavelet.cjs');
const {
    historyJob, signalSummary, fftJob, spectrumJob, histogram, trajectory, systemResponse,
    synchronizeCsv, numericText, waveletCsv
} = require('./node_analysis_jobs.cjs');

const workspace = new Map();
const protocolStreams = createProtocolStreams(), raw = createRawReplay();

async function workspaceSamples(references, partial = false) {
    const { key, token, protocol = false, computed = false } = references[0] ?? {};
    if (typeof key !== 'string' || typeof token !== 'string' || typeof protocol !== 'boolean' || typeof computed !== 'boolean' ||
        protocol && computed) throw new TypeError('同步表输入引用无效');
    const task = { key, token, operation: computed ? 'computed-wavelet-samples' : 'wavelet-samples',
        ranges: references, allowPartialSampleRange: partial };
    try {
        const values = await (protocol ? runProtocolSync(task, workspace) : runWorkspace(task, workspace));
        if (!Array.isArray(values) || values.length !== references.length) throw new TypeError('同步表样点数量无效');
        return values;
    } catch (error) {
        if (error.code !== 'stale-workspace-window') throw error;
        if (partial) return references.map(() => null);
        throw analysisError(error.message, 'wavelet-input-stale');
    }
}

const stft = createStftSubscriptions();
const wavelet = createWaveletJobs(workerData.engine, workspaceSamples);

async function spectrumInput(task) {
    if (task.workspaceRead === undefined) return task;
    const { key, token, ranges } = task.workspaceRead;
    const { snapshots } = await runWorkspace({ key, token, ranges, operation: 'fft-snapshots' }, workspace);
    const pair = task.kind === 'pairSpectrum';
    if (snapshots.length !== (pair ? 2 : 1) || snapshots.some(snapshot => snapshot == null))
        throw analysisError('同步表频谱窗口已变化', 'stale-workspace-window');
    return pair ? { ...task, workspacePair: snapshots } : { ...task, workspaceSamples: snapshots[0] };
}

async function run(task) {
    switch (task.kind) {
        case 'get-engine': return wavelet.getEngine();
        case 'workspace-sync': return runWorkspace(task, workspace);
        case 'protocol-sync': return runProtocolSync(task, workspace);
        case 'protocol-stream-open':
        case 'protocol-stream-batch':
        case 'protocol-stream-close': return protocolStreams.run(task);
        case 'raw-replay-open':
        case 'raw-replay-batch':
        case 'raw-replay-close':
        case 'raw-replay-recover': return raw.run(task);
        case 'protocol-decode':
        case 'protocol-stream-check':
        case 'protocol-csv-export':
        case 'protocol-text-export':
        case 'protocol-encode':
        case 'text-prepare':
        case 'text-count': return runProtocol(task);
        case 'monitor-search': {
            const { search, orders } = task;
            if (search?.kind === 'number' && search.channelSettings?.includes(null))
                task = { ...task, search: { ...search, channelSettings: search.channelSettings.map(channel => channel ?? undefined) } };
            if (typeof orders?.[0] === 'bigint') task = { ...task, orders: Float64Array.from(orders, Number) };
            return runProtocol(task);
        }
        case 'text-export': return runTextExport(task);
        case 'array-frame-replay': return replayArray(task);
        case 'binary-export': return Buffer.concat(task.records.map(record => record.bytes));
        case 'hex-assemble': return historyJob({ bytes: new Uint8Array(), ...task });
        case 'hex-export':
        case 'csv-export':
        case 'time-scan': return historyJob(task);
        case 'synchronized-csv-export': return synchronizeCsv(task);
        case 'numeric-text-export': return numericText(task);
        case 'wavelet-csv-export': return waveletCsv(task);
        case 'fft': return fftJob(await spectrumInput(task));
        case 'pairSpectrum': return spectrumJob(await spectrumInput(task));
        case 'histogram': return histogram(task);
        case 'trajectory': return trajectory(task);
        case 'signal-summary': return signalSummary(task.values);
        case 'system-response': return systemResponse(task);
        case 'spectrogram-input': return readStftWorkspace(task, workspaceSamples);
        case 'spectrogram-open':
        case 'spectrogram-close':
        case 'spectrogram-read': return stft.run(task);
        case 'wavelet': return wavelet.direct(task);
        case 'wavelet-history': return wavelet.history(task.blocks);
        case 'legacy-wavelet': return wavelet.legacy(task);
        default: throw analysisError('分析任务类型无效', 'analysis-kind');
    }
}

function transferables(value, arrays = new Set(), visited = new Set()) {
    if (value == null || typeof value !== 'object' || visited.has(value)) return arrays;
    visited.add(value);
    if (ArrayBuffer.isView(value)) {
        if (value.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(value.buffer)) arrays.add(value.buffer);
    } else {
        for (const item of Object.values(value)) transferables(item, arrays, visited);
    }
    return arrays;
}

// Stateful jobs share this queue so stream cursors and workspace tokens advance in request order.
let queue = Promise.resolve();
parentPort.on('message', ({ id, task, transferable }) => {
    queue = queue.then(async () => {
        try {
            const value = await run(task);
            parentPort.postMessage({ id, value }, transferable ? Array.from(transferables(value)) : []);
        } catch (error) {
            parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
        }
    });
});
