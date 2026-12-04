'use strict';

const { randomBytes } = require('node:crypto');
const { FFT_WINDOWS } = require('../spectrum');
const { createStftProcessor, resolveStftGrid } = require('../stft');
const { analysisError, maxInputPoints, referenceRange, sampleOrdinal } = require('./node_analysis.cjs');

function stftInput(first, values, cuts) {
    if (first == null) throw new TypeError('STFT 输入缺少样点序号');
    if (!(Array.isArray(values) || ArrayBuffer.isView(values)) || !Number.isSafeInteger(values.length) ||
        values.length > maxInputPoints || values.length && typeof values[0] !== 'number')
        throw new TypeError('STFT 输入必须为单通道数值数组');
    const end = sampleOrdinal(first + values.length);
    const positions = Array.from(cuts ?? [], position => {
        if (!Number.isSafeInteger(position) || position < 0 || position >= values.length)
            throw new RangeError('STFT 断点位置无效');
        return position;
    });
    return { end, cuts: positions.sort((a, b) => a - b) };
}

class StftSource {
    constructor(task) {
        const { sampleRate, windowPoints, overlapPercent = 75, windowType = 'hann', removeDc = true } = task;
        if (!Number.isInteger(windowPoints) || windowPoints < 2 || windowPoints > 65536 ||
            !Number.isInteger(overlapPercent) || overlapPercent < 0 || overlapPercent > 75 ||
            !Number.isFinite(sampleRate) || sampleRate <= 0 || !FFT_WINDOWS.includes(windowType) || typeof removeDc !== 'boolean')
            throw new RangeError('STFT 设置无效');
        const { fftSize, hop } = resolveStftGrid(sampleRate, windowPoints, windowPoints, overlapPercent);
        this.hop = hop;
        this.fftSize = fftSize;
        this.options = { windowPoints, overlapPercent, windowType, removeDc };
        this.key = JSON.stringify([task.sourceKey, sampleRate, windowPoints, hop, windowType, removeDc]);
        this.subscriptions = new Map();
        const bins = fftSize / 2 + 1;
        this.maxRetention = Math.min(32768, Math.floor(8 * 1024 ** 2 / (bins * 8)));
        this.missing = new Float32Array(bins).fill(NaN);
        this.columns = new Map();
        this.tail = new Float64Array();
        this.cuts = [];
        this.end = 0;
        this.first = null;
    }

    prepare(first, values, cuts) {
        const input = stftInput(first, values, cuts);
        const { end } = input;
        cuts = input.cuts.map(position => first + position);
        const tailFirst = this.end - this.tail.length;
        if (tailFirst < first && first <= this.end && end > this.end) {
            const prefix = first - tailFirst;
            const merged = new Float64Array(prefix + values.length);
            merged.set(this.tail.subarray(0, prefix));
            merged.set(values, prefix);
            values = merged;
            cuts = [...this.cuts.filter(position => position < first), ...cuts];
            first = tailFirst;
        }
        cuts.sort((a, b) => a - b);
        if (values.length) {
            this.first = this.first === null ? first : Math.min(first, this.first);
            if (end > this.end) {
                const tail = values.slice(-(this.options.windowPoints - 1));
                this.tail = tail instanceof Float64Array ? tail : Float64Array.from(tail);
                this.cuts = cuts.filter(position => position >= end - tail.length);
                this.end = end;
            }
        }
        return { first, end, values, cuts };
    }

    read(task, subscription) {
        const { first, values, cuts, unavailableEnd, requestEnd } = task;
        if (first != null) sampleOrdinal(first);
        if (task.latestFirst != null) return this.readLatest(task);
        const explicit = task.requestFirst != null || requestEnd != null;
        const requestFirst = task.requestFirst ?? (explicit ? null : subscription.cursor);
        if (requestFirst != null) sampleOrdinal(requestFirst);
        if (requestEnd != null && sampleOrdinal(requestEnd) < (requestFirst ?? 0)) throw new RangeError('STFT 列范围无效');
        let input;
        if (values != null) input = this.prepare(first, values, cuts);
        else if (unavailableEnd != null) {
            this.first = this.first === null ? first : Math.min(first, this.first);
            if (unavailableEnd > this.end) {
                this.tail = new Float64Array();
                this.cuts = [];
                this.end = unavailableEnd;
            }
        }
        const ceil = position => Math.ceil(position / this.hop) * this.hop;
        let right = ceil(Math.max(0, this.end - this.options.windowPoints + 1));
        if (requestEnd != null) right = Math.min(right, ceil(requestEnd));
        const left = Math.max(ceil(requestFirst ?? first ?? this.first ?? 0), right - subscription.retention * this.hop);
        if (input && left < right) this.compute(input, left, right);
        const columns = [];
        for (let start = left; start < right; start += this.hop) {
            const cached = this.columns.get(start);
            if (cached) {
                this.columns.delete(start);
                this.columns.set(start, cached);
            }
            columns.push(cached ?? { first: start, magnitude: this.missing, phase: this.missing });
        }
        this.prune();
        const nextFirst = Math.max(left, right);
        if (!explicit) subscription.cursor = nextFirst;
        return { columns, nextFirst };
    }

    readLatest({ first, values, cuts, latestFirst }) {
        const start = sampleOrdinal(latestFirst);
        const input = values == null ? null : stftInput(first, values, cuts);
        const cached = this.columns.get(start);
        if (cached) return { columns: [cached], nextFirst: start + 1 };
        const end = sampleOrdinal(start + this.options.windowPoints);
        if (!input || first > start || input.end < end)
            return { columns: [], nextFirst: start };
        // Exact live reads do not advance a subscription's historical cursor or its input tail.
        const processor = createStftProcessor({ ...this.options, first, values, cuts: input.cuts, latestFirst: start });
        processor.step(Infinity);
        const result = processor.result();
        const column = result.columns[0];
        if (start % this.hop === 0 && Number.isFinite(column.magnitude[0])) {
            this.columns.set(start, column);
            this.prune();
        }
        return result;
    }

    prune() {
        const retention = Math.max(...this.subscriptions.values());
        while (this.columns.size > retention) this.columns.delete(this.columns.keys().next().value);
    }

    compute({ first, end, values, cuts }, left, right) {
        const options = { ...this.options, first, values, cuts: cuts.map(position => position - first) };
        const width = this.options.windowPoints;
        const begin = Math.max(left, Math.ceil(first / this.hop) * this.hop);
        const stop = Math.min(right, end - width + 1);
        let run = null;
        const flush = until => {
            if (run === null) return;
            const processor = createStftProcessor({ ...options, requestFirst: run, requestEnd: until });
            processor.step(Infinity);
            for (const column of processor.result().columns) {
                if (column.magnitude.some(Number.isFinite)) this.columns.set(column.first, column);
            }
            run = null;
        };
        for (let start = begin; start < stop; start += this.hop) {
            if (this.columns.has(start)) flush(start);
            else if (run === null) run = start;
        }
        flush(stop);
    }
}

async function readStftWorkspace(task, workspaceSamples) {
    const { ranges, range, ...reference } = task.workspaceRead ?? {};
    if (ranges !== undefined && (!Array.isArray(ranges) || ranges.length !== 1 || !ranges[0] ||
        typeof ranges[0] !== 'object' || Array.isArray(ranges[0])) ||
        range !== undefined && (!range || typeof range !== 'object' || Array.isArray(range)))
        throw new TypeError('STFT 同步表输入引用无效');
    Object.assign(reference, ranges?.[0], range);
    const unavailableEnd = sampleOrdinal(sampleOrdinal(task.first) + referenceRange(reference));
    const live = task.latestFirst != null;
    const { first, end, clipFirst = first, clipEnd = end } = reference;
    const input = { ...reference, clipFirst: live ? first : clipFirst, clipEnd: live ? end : clipEnd };
    const [samples] = await workspaceSamples([input], !live, 'spectrogram-input-stale');
    return { unavailableEnd, values: samples?.values, cuts: [...(task.cuts ?? []), ...(samples?.cuts ?? [])] };
}

function createStftSubscriptions() {
    const subscriptions = new Map(), sources = new Map();

    function open(task) {
        const { sourceKey, retainColumns = 1024 } = task;
        if (typeof sourceKey !== 'string' || sourceKey.length < 1 || sourceKey.length > 1024)
            throw new TypeError('STFT 来源标识无效');
        if (!Number.isSafeInteger(retainColumns) || retainColumns < 1) throw new RangeError('STFT 保留列数无效');
        if (subscriptions.size >= 256) throw analysisError('STFT 订阅数量超过限制', 'spectrogram-limit');
        const candidate = new StftSource(task);
        const source = sources.get(candidate.key) ?? candidate;
        if (source === candidate) {
            if (sources.size >= 64) throw analysisError('STFT 来源数量超过限制', 'spectrogram-limit');
            sources.set(source.key, source);
        }
        const id = randomBytes(18).toString('base64url');
        const retention = Math.min(retainColumns, source.maxRetention);
        subscriptions.set(id, { source, retention, cursor: null });
        source.subscriptions.set(id, retention);
        return { subscriptionId: id, windowPoints: source.options.windowPoints, fftSize: source.fftSize,
            hop: source.hop, retainColumns: retention };
    }

    function run(task) {
        if (task.kind === 'spectrogram-open') return open(task);
        const id = task.subscriptionId;
        if (typeof id !== 'string') throw new TypeError('STFT 订阅标识无效');
        const subscription = subscriptions.get(id);
        if (task.kind === 'spectrogram-close') {
            if (subscription) {
                const { source } = subscription;
                subscriptions.delete(id);
                source.subscriptions.delete(id);
                if (!source.subscriptions.size) sources.delete(source.key);
            }
            return {};
        }
        if (!subscription) throw analysisError('STFT 订阅已失效', 'spectrogram-subscription-stale');
        return subscription.source.read(task, subscription);
    }

    return { run };
}

module.exports = { createStftSubscriptions, readStftWorkspace };
