'use strict';

const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createWaveletProcessor, waveletResolutionGrid, maxWaveletWindowPoints } = require('../wavelet');
const { encodeAnalysisJob } = require('../v3Backend');
const { analysisError, maxInputPoints } = require('./node_analysis.cjs');

const cacheLimit = 64 * 1024 ** 2;
const wireLimit = 448 * 1024 ** 2;

function waveletInput(task) {
    const { values, cuts, waveletRows } = task;
    if (!(Array.isArray(values) || ArrayBuffer.isView(values)) || !Number.isSafeInteger(values.length))
        throw new TypeError('小波分析参数无效');
    if (waveletRows?.residentOnly) throw new TypeError('小波频率行范围无效');
    if (task.frequencyBand === null) throw new RangeError('小波频率范围无效');
    return { ...task, values: values instanceof Float64Array ? values : Float64Array.from(values), cuts: cuts ?? [] };
}

function createWaveletJobs(defaultEngine, workspaceSamples) {
    let cacheBytes = 0, window, cuda;
    const cache = new Map();

    function getCuda() {
        cuda ??= Promise.resolve().then(() => require('./node_cuda.cjs').createCuda()).catch(() => null);
        return cuda;
    }

    async function calculate(task, engine) {
        let processor = createWaveletProcessor(task, task.waveletRows ?? undefined);
        const gpu = engine === 'cuda' ? await getCuda() : null;
        if (gpu) {
            try {
                const result = await gpu.calculate(task, processor);
                if (result) return { ...result, computeEngine: result.computeEngine ?? 'cuda' };
            } catch {
                // Rebuild the CPU processor if a native call stopped after preparing the transform.
                processor = createWaveletProcessor(task, task.waveletRows ?? undefined);
            }
        }
        while (!processor.step(Infinity)) {}
        return { ...processor.result(), computeEngine: 'cpu' };
    }

    async function direct(task) {
        if (task.workspaceRead != null) {
            if (task.values !== undefined) throw new TypeError('小波同步表输入引用无效');
            const [samples] = await workspaceSamples([task.workspaceRead]);
            task = { ...task, ...samples };
        }
        return calculate(waveletInput(task), defaultEngine);
    }

    async function history(blocks) {
        const groups = new Map(), inputs = new Map();
        for (const block of blocks) {
            const reference = block.workspaceRead;
            if (reference == null) continue;
            const key = JSON.stringify([reference.key, reference.token, reference.protocol ?? false, reference.computed ?? false]);
            const group = groups.get(key) ?? [];
            group.push(block);
            groups.set(key, group);
        }
        for (const group of groups.values()) {
            const samples = await workspaceSamples(group.map(block => block.workspaceRead));
            for (let index = 0; index < group.length; index++) inputs.set(group[index], samples[index]);
        }
        let resultBytes = 0;
        const results = [];
        for (const block of blocks) {
            const { tile, stable = false } = block;
            if (typeof tile !== 'string' || !tile.length || tile.length > 512 || typeof stable !== 'boolean')
                throw new TypeError('小波历史块标识无效');
            let task = waveletInput({ ...block.task, ...inputs.get(block) });
            const { visibleLength: length, visibleStart = 0, values, dcOffset } = task;
            if (!Number.isInteger(length) || length < 16 || length > maxWaveletWindowPoints || visibleStart !== 0 || values.length !== length)
                throw new RangeError('小波历史块窗口无效');
            if (dcOffset !== undefined) {
                if (!Number.isFinite(dcOffset)) throw new TypeError('小波直流基准无效');
                task = { ...task, values: dcOffset ? values.map(value => value - dcOffset) : values, removeDc: false };
            }
            const key = stable ? createHash('sha256').update(Buffer.from(encodeAnalysisJob(task))).digest('hex') : null;
            let cached = cache.get(key);
            if (cached) {
                cache.delete(key);
                cache.set(key, cached);
            } else {
                const grid = waveletResolutionGrid(task);
                if (grid.bytes + resultBytes > wireLimit) throw new RangeError('小波历史块结果超过传输上限');
                const result = await calculate(task, defaultEngine);
                const size = Object.values(result).reduce((sum, value) => sum + (value?.byteLength ?? 0),
                    512 + 128 * result.runs.length);
                cached = { result, size };
                if (key && size <= cacheLimit) {
                    while (cacheBytes + size > cacheLimit) {
                        const oldest = cache.keys().next().value;
                        cacheBytes -= cache.get(oldest).size;
                        cache.delete(oldest);
                    }
                    cache.set(key, cached);
                    cacheBytes += size;
                }
            }
            resultBytes += cached.size;
            if (resultBytes > wireLimit) throw new RangeError('小波历史块结果超过传输上限');
            results.push({ tile, result: cached.result });
        }
        return results;
    }

    async function legacy({ header, payload, samples }) {
        let values = samples?.values, cuts = samples?.cuts ?? header.cuts ?? [];
        if (!values) {
            if (!payload.byteLength || payload.byteLength % 8 || payload.byteLength / 8 > maxInputPoints)
                throw new RangeError('小波输入样本长度无效');
            const aligned = payload.byteOffset % 8 === 0 ? payload : Uint8Array.from(payload);
            values = new Float64Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 8);
        }
        const { windowStream: stream, inputFirst: first, inputEnd: end, payloadFirst, workspaceSession, engine = defaultEngine } = header;
        if (engine !== 'cpu' && engine !== 'cuda') throw new RangeError('小波执行方式无效');
        if (stream !== undefined) {
            if (typeof stream !== 'string' || stream.length > 256 || ![first, end, payloadFirst].every(Number.isSafeInteger) ||
                first < 0 || first > payloadFirst || payloadFirst >= end || end - first > maxInputPoints || values.length !== end - payloadFirst)
                throw new RangeError('小波增量块范围无效');
            if (payloadFirst !== first) {
                if (!window || window.stream !== stream || window.workspaceSession !== workspaceSession || window.end !== payloadFirst ||
                    window.first > first)
                    throw analysisError('小波窗口历史已经更新，请重新提交整窗', 'wavelet-resync');
                const combined = new Float64Array(end - first);
                combined.set(window.values.subarray(first - window.first));
                combined.set(values, payloadFirst - first);
                values = combined;
            }
            window = { stream, workspaceSession, first, end, values };
        }
        const { rate, visibleStart = 0, visibleLength = values.length - visibleStart, removeDc,
            edgeExtension, frequencyScale, frequencyRows, frequencyBand } = header;
        const task = waveletInput({ basis: 'morlet', values, cuts, rate, visibleStart, visibleLength, removeDc,
            edgeExtension, frequencyScale, frequencyRows, frequencyBand });
        const started = performance.now();
        const result = await calculate(task, engine);
        const { frequencies, magnitude, phase, reference, computeEngine, minMagnitude } = result;
        const arrays = [frequencies, magnitude, header.magnitudeOnly === true ? new Float64Array() : phase, reference];
        const lengths = arrays.map(array => array.byteLength);
        const output = new Uint8Array(lengths.reduce((total, length) => total + length, 0));
        let offset = 0;
        for (const array of arrays) {
            output.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
            offset += array.byteLength;
        }
        const { first: gridFirst, hop, columns, runs, peak } = result;
        return { meta: { first: gridFirst, hop, columns, runs, peak, lengths, engine: computeEngine,
            ...(result.frequencyBand !== undefined && { frequencyBand: result.frequencyBand }),
            fallback: engine === 'cuda' && computeEngine === 'cpu' ? 'CUDA unavailable for this wavelet window' : null,
            minMagnitude: Number.isFinite(minMagnitude) ? minMagnitude : null, computeMs: performance.now() - started }, payload: output };
    }

    return { direct, history, legacy, async getEngine() { return defaultEngine === 'cuda' && await getCuda() ? 'cuda' : 'cpu'; } };
}

module.exports = { createWaveletJobs };
