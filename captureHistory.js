/** Original receive chunks, kept independently of their current frame interpretation. */
const historyDependencies = typeof module !== 'undefined'
    ? { ...require('./dataParser'), ...require('./rawFrameParser'), ...require('./frameBuffer'), ...require('./frameIdleTimeout') }
    : globalThis.SerialPlotter;
const captureHistoryStates = new WeakMap();
const captureHistoryErrorCallbacks = new WeakSet();
let rawHistorySequence = 0;
const rawReplayBatchBytes = 65536;

class CaptureHistory {
    constructor({ maxBytes = Infinity } = {}) {
        if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))
            throw new RangeError('Capture byte limit must be a positive integer');
        this.maxBytes = maxBytes;
        captureHistoryStates.set(this, { chunks: [], head: 0, boundaries: [], boundaryHead: 0,
            storageBytes: 0, startByte: 0, endByte: 0, streamStartByte: 0, currentStreamStartByte: 0, revision: 0, generation: 0 });
    }

    get byteLength() { const state = captureHistoryStates.get(this); return state.endByte - state.startByte; }
    get startByte() { return captureHistoryStates.get(this).startByte; }
    get endByte() { return captureHistoryStates.get(this).endByte; }
    get revision() { return captureHistoryStates.get(this).revision; }
    get streamStartByte() { return captureHistoryStates.get(this).streamStartByte; }
    streamStartAt(byteOffset) {
        const state = captureHistoryStates.get(this);
        let low = state.boundaryHead, high = state.boundaries.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (state.boundaries[mid].byteOffset <= byteOffset) low = mid + 1;
            else high = mid;
        }
        return low > state.boundaryHead ? state.boundaries[low - 1].byteOffset : state.streamStartByte;
    }
    get estimatedMemoryBytes() {
        const state = captureHistoryStates.get(this);
        return state.storageBytes + (state.chunks.length - state.head) * 256 +
            (state.boundaries.length - state.boundaryHead) * 32;
    }

    append(bytes, { timestamp = Date.now(), arrival = performance.now(), order = 0 } = {}) {
        if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
        const state = captureHistoryStates.get(this);
        const startByte = state.endByte, endByte = startByte + bytes.length;
        const metadata = { timestamp, arrival, order, startByte, byteOffset: startByte, endByte,
            streamStartByte: state.currentStreamStartByte,
            sourceStartByte: startByte, sourceEndByte: endByte };
        if (!bytes.length) return metadata;
        state.chunks.push({ ...metadata, bytes: bytes.slice() });
        state.storageBytes += bytes.length;
        state.endByte = endByte;
        state.revision++;
        if (this.byteLength > this.maxBytes) this.pruneBefore(endByte - this.maxBytes);
        return metadata;
    }

    /** Pause and disconnect terminate the current stream segment without dropping its bytes. */
    markBoundary(metadata = {}) {
        const state = captureHistoryStates.get(this);
        const checkpoint = state.boundaries.at(-1);
        if (checkpoint?.byteOffset === state.endByte) return { ...checkpoint };
        const next = { ...metadata, byteOffset: state.endByte };
        state.currentStreamStartByte = state.endByte;
        if (state.startByte === state.endByte) state.streamStartByte = state.endByte;
        state.boundaries.push(next); state.revision++;
        return { ...next };
    }

    pruneBefore(byteOffset) {
        const state = captureHistoryStates.get(this);
        const target = Math.min(state.endByte, Math.max(state.startByte, Math.floor(byteOffset)));
        if (!Number.isFinite(target) || target === state.startByte) return;
        while (state.head < state.chunks.length && state.chunks[state.head].endByte <= target) {
            state.storageBytes -= state.chunks[state.head].bytes.buffer.byteLength;
            state.chunks[state.head++] = null;
        }
        if (state.head < state.chunks.length) {
            const first = state.chunks[state.head];
            if (first.startByte < target) {
                let suffix = first.bytes.subarray(target - first.startByte);
                // Compact only after halving storage; repeated single-byte eviction remains linear.
                if (suffix.length <= suffix.buffer.byteLength / 2) suffix = suffix.slice();
                state.storageBytes += suffix.buffer.byteLength - first.bytes.buffer.byteLength;
                state.chunks[state.head] = { ...first, startByte: target, byteOffset: target, bytes: suffix };
            }
        }
        state.startByte = target;
        while (state.boundaryHead < state.boundaries.length &&
            state.boundaries[state.boundaryHead].byteOffset < target)
            state.streamStartByte = state.boundaries[state.boundaryHead++].byteOffset;
        if (state.boundaries[state.boundaryHead]?.byteOffset === target) state.streamStartByte = target;
        if (state.boundaryHead > 1024 || state.boundaryHead === state.boundaries.length) {
            state.boundaries = state.boundaries.slice(state.boundaryHead); state.boundaryHead = 0;
        }
        state.revision++;
        if (state.head > 1024 || state.head === state.chunks.length) {
            state.chunks = state.chunks.slice(state.head); state.head = 0;
        }
    }

    snapshot() {
        const state = captureHistoryStates.get(this);
        return state.chunks.slice(state.head).map(chunk => ({ ...chunk, bytes: chunk.bytes.slice() }));
    }

    /** Read-only views of a fixed range, without cloning the entire archive. */
    *readRange(startByte = this.startByte, endByte = this.endByte, { maxSliceBytes = 65536 } = {}) {
        if (!Number.isSafeInteger(maxSliceBytes) || maxSliceBytes < 1)
            throw new RangeError('History slice size must be a positive integer');
        const state = captureHistoryStates.get(this), generation = state.generation;
        const stop = Math.min(endByte, state.endByte);
        if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(stop) || startByte < state.startByte || startByte > stop)
            throw new RangeError('History range is no longer available');
        const boundaries = state.boundaries.slice(state.boundaryHead)
            .filter(checkpoint => checkpoint.byteOffset >= startByte && checkpoint.byteOffset <= stop);
        let cursor = startByte, index = state.head, boundary = 0;
        while (cursor <= stop) {
            if (generation !== state.generation || cursor < state.startByte)
                throw new Error('History changed while reading');
            if (boundaries[boundary]?.byteOffset === cursor) {
                yield { ...boundaries[boundary], bytes: new Uint8Array(0), byteOffset: cursor, endByte: cursor,
                    streamStartByte: cursor, streamEnded: true };
                boundary++;
            }
            if (cursor === stop) break;
            // Pruning can compact the archive while an async consumer is yielded.
            let low = state.head, high = state.chunks.length;
            while (low < high) { const mid = (low + high) >>> 1; if (state.chunks[mid].endByte <= cursor) low = mid + 1; else high = mid; }
            index = low;
            const chunk = state.chunks[index];
            const next = Math.min(stop, chunk.endByte, cursor + maxSliceBytes,
                boundaries[boundary]?.byteOffset ?? Infinity);
            const streamEnded = next === boundaries[boundary]?.byteOffset;
            yield { ...chunk, bytes: chunk.bytes.subarray(cursor - chunk.startByte, next - chunk.startByte),
                ...(streamEnded ? { boundaryTimestamp: boundaries[boundary].timestamp, boundaryArrival: boundaries[boundary].arrival } : {}),
                byteOffset: cursor, endByte: next, streamStartByte: chunk.streamStartByte, streamEnded };
            cursor = next;
            if (streamEnded) boundary++;
        }
    }

    *[Symbol.iterator]() { yield* this.snapshot(); }

    clear() {
        const state = captureHistoryStates.get(this);
        state.chunks = []; state.head = 0; state.startByte = 0; state.endByte = 0;
        state.storageBytes = 0;
        state.boundaries = []; state.boundaryHead = 0;
        state.streamStartByte = 0; state.currentStreamStartByte = 0;
        state.revision++; state.generation++;
    }
}

/** Replay bounded slices; stopByte can freeze a snapshot while reception continues. */
async function replayCaptureHistory(history, format, capacity, options = {}) {
    const { frameRaw } = options;
    if (!frameRaw || (format.captureMode || 'number') === 'number')
        return replayCaptureSlices(history, format, capacity, options);
    const stream = `raw-history-${++rawHistorySequence}`;
    const rawRemote = { request: async task => frameRaw({ ...task, stream }), started: false };
    try {
        return await replayCaptureSlices(history, format, capacity, { ...options, rawRemote });
    } finally {
        if (rawRemote.started) await rawRemote.request({ kind: 'raw-replay-close' }).catch(() => {});
    }
}

async function replayCaptureSlices(history, format, capacity, {
    onProgress = () => {}, onBytes = () => {}, onBoundary = () => {}, onGap = () => {}, onStorage = () => {}, isCancelled = () => false,
    yieldControl = () => new Promise(resolve => globalThis.setTimeout(resolve, 0)),
    maxSliceBytes = 16384, flushPending = true, resumeTimers = false, previousResult = null,
    stopByte = Infinity, startByte = history.startByte, preserveCallbacks = false, decodeBatch = null, assembleRawBatch = null,
    frameArray = null, rawRemote = null,
    maxDecodeFrames = 2048, maxDecodeBytes = 131072, maxPendingDecodes = 1
} = {}) {
    if (!(history instanceof CaptureHistory)) throw new TypeError('Expected a CaptureHistory');
    if (!Number.isSafeInteger(maxSliceBytes) || maxSliceBytes < 1)
        throw new RangeError('Replay slice size must be a positive integer');
    for (const value of [maxDecodeFrames, maxDecodeBytes, maxPendingDecodes])
        if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Decode batch limits must be positive integers');
    const { DataParser, RawFrameParser, FrameBuffer } = historyDependencies;
    const numeric = (format.captureMode || 'number') === 'number';
    const wireChannels = Number(format.channelsCount || 1), catalogChannels = Math.max(wireChannels, Number(format.catalogCount || wireChannels));
    const padSamples = values => {
        if (values.length === catalogChannels) return values;
        const padded = new Array(catalogChannels).fill(NaN);
        for (let channel = 0; channel < Math.min(wireChannels, values.length); channel++) padded[channel] = values[channel];
        return padded;
    };
    const frames = previousResult?.frames || new FrameBuffer(numeric ? catalogChannels : wireChannels, capacity);
    const parser = previousResult?.parser || (numeric ? new DataParser() : new RawFrameParser());
    if (!previousResult && numeric) {
        parser.setFormat(format);
        historyDependencies.configureFrameIdleTimeout(parser, { timeoutMs: format.idleTimeoutMs ?? 0 });
    }
    else if (!previousResult) {
        frames.setRawMode(true);
        parser.setFormat({ boundary: format.captureMode === 'hex' ? 'idle' : (format.textBoundary || 'idle'),
            idleGapSeconds: Number(format.idleGapSeconds ?? 0.001), encoding: format.textEncoding || 'utf-8',
            maxFrameBytes: format.maxRawFrameBytes ?? format.maxFrameBytes,
            arrayFraming: format.arrayFraming, protocolFraming: format.protocolFraming });
        parser.suspendTimers = true;
    }
    parser.suspendTimers = true;
    if (numeric) parser.idleTimeout.cancel();
    else parser._cancelTimer();
    const errors = previousResult?.errors || [];
    let errorHead = 0;
    let errorBytes = errors.reduce((total, error) => total + (error?.bytes?.length ?? 0), 0);
    const discardErrorsThrough = order => {
        let removed = 0;
        while (errorHead < errors.length && errors[errorHead].order <= order) {
            errorBytes -= errors[errorHead].bytes?.length ?? 0;
            errors[errorHead++] = null; removed++;
        }
        if (errorHead > 1024) { errors.splice(0, errorHead); errorHead = 0; }
        return removed;
    };
    onStorage({ frames, discardErrorsThrough,
        get firstError() { return errors[errorHead]; },
        get errorCutoffOrder() { return errors[Math.min(errors.length - 1, errorHead + 4095)]?.order; },
        get errorMemoryBytes() { return errorBytes + (errors.length - errorHead) * 256; } });
    const recordError = (type, time, bytes, metadata) => {
        errors.push({ type, time, bytes, ...metadata, kind: 'error' });
        errorBytes += bytes.length;
        if (errors.length - errorHead > capacity) {
            errorBytes -= errors[errorHead].bytes?.length ?? 0;
            errors[errorHead++] = null;
        }
        if (errorHead > 1024) { errors.splice(0, errorHead); errorHead = 0; }
    };
    // Returned error lists are copies. Rebind our collector on catchup while preserving caller callbacks.
    if (!preserveCallbacks || captureHistoryErrorCallbacks.has(parser.onFrameError)) {
        parser.onFrameError = recordError;
        captureHistoryErrorCallbacks.add(recordError);
    }
    const batchedDecode = numeric && !!decodeBatch && !previousResult && !preserveCallbacks;
    const batchedRaw = !rawRemote && format.captureMode === 'hex' && !format.arrayFraming && !format.protocolFraming &&
        !!assembleRawBatch && !previousResult && !preserveCallbacks;
    const batchedFrames = batchedDecode || batchedRaw;
    let decodeRecords = [], decodeBytes = 0, pendingDecodes = [];
    const dispatchDecode = () => {
        if (!decodeRecords.length) return;
        const records = decodeRecords;
        const promise = Promise.resolve().then(() => (batchedRaw ? assembleRawBatch : decodeBatch)(records, format));
        promise.catch(() => {}); // Every queued result is consumed in order, including failures.
        pendingDecodes.push({ records, promise });
        decodeRecords = []; decodeBytes = 0;
    };
    if (!preserveCallbacks) {
        if (batchedDecode) {
            parser.decodeValues = false;
            parser.onFrameParsed = (_values, time, bytes, timestamp, metadata) => {
                decodeRecords.push({ time, bytes, timestamp, metadata }); decodeBytes += bytes.length;
                if (decodeRecords.length >= maxDecodeFrames || decodeBytes >= maxDecodeBytes) dispatchDecode();
            };
        } else if (numeric) parser.onFrameParsed = (values, time, bytes, timestamp, metadata) =>
            frames.append(padSamples(values), bytes, time, metadata.order, timestamp, metadata);
        else parser.onFrameParsed = (bytes, time, timestamp, metadata) =>
            frames.appendRaw(bytes, time, metadata.order, timestamp, metadata);
        if (batchedRaw) parser.setFramePartsCallback((parts, time, timestamp, metadata) => {
            decodeRecords.push({ parts, time, timestamp, metadata });
            decodeBytes += metadata.endByte - metadata.byteOffset;
            if (decodeRecords.length >= maxDecodeFrames || decodeBytes >= maxDecodeBytes) dispatchDecode();
        });
    }
    const state = captureHistoryStates.get(history), generation = state.generation;
    const consumeDecoded = async keep => {
        while (pendingDecodes.length > keep) {
            const { records, promise } = pendingDecodes.shift();
            const values = await promise;
            if (isCancelled() || state.generation !== generation) return false;
            const channels = Number(format.channelsCount);
            const expected = batchedRaw ? records.reduce((total, record) =>
                total + record.metadata.endByte - record.metadata.byteOffset, 0) : records.length * channels;
            if (!values || values.length !== expected || batchedRaw && !(values instanceof Uint8Array))
                throw new Error('Decoded sample count or raw byte count does not match frames');
            let started = performance.now();
            let byteOffset = 0;
            for (let i = 0; i < records.length; i++) {
                const record = records[i], start = i * channels;
                if (record.metadata.byteOffset < state.startByte) {
                    if (batchedRaw) byteOffset += record.metadata.endByte - record.metadata.byteOffset;
                    continue;
                }
                if (batchedRaw) {
                    const end = byteOffset + record.metadata.endByte - record.metadata.byteOffset;
                    frames.appendRaw(values.subarray(byteOffset, end), record.time, record.metadata.order,
                        record.timestamp, record.metadata);
                    byteOffset = end;
                } else {
                    const samples = values.subarray ? values.subarray(start, start + channels) : values.slice(start, start + channels);
                    frames.append(padSamples(samples), record.bytes, record.time, record.metadata.order, record.timestamp, record.metadata);
                }
                if (performance.now() - started >= 8) {
                    await yieldControl(); started = performance.now();
                    if (isCancelled() || state.generation !== generation) return false;
                }
            }
        }
        return true;
    };
    let cursor = previousResult?.endByte ?? Math.max(state.startByte, startByte),
        processedBytes = previousResult?.processedBytes || 0, cancelled = false;
    const targetEnd = () => Math.min(stopByte, state.endByte);
    const progress = () => onProgress({ processedBytes, totalBytes: processedBytes + targetEnd() - cursor,
        frameCount: parser.frameCount, byteOffset: cursor });
    let index = state.head;
    let batchBytes = 0, batchStarted = performance.now();
    let lastBoundaryByte = previousResult?.lastBoundaryByte ?? -Infinity;
    let arrayParts = [], lastArrayArrival = previousResult?.lastArrayArrival;
    const backendArray = numeric && frameArray;
    const arrayFormat = backendArray && { header: [...parser.headerBytes], footer: [...parser.footerBytes],
        channels: wireChannels, type: parser.dataType, littleEndian: parser.littleEndian,
        checksum: parser.enableChecksum, idleTimeoutMs: format.idleTimeoutMs ?? 0 };
    const consumeArray = async () => {
        if (!arrayParts.length) return;
        const parts = arrayParts;
        arrayParts = [];
        const result = await frameArray({ kind: 'array-frame-replay', format: arrayFormat,
            pending: parser.buffer.subarray(parser.readOffset, parser.writeOffset), arrival: lastArrayArrival,
            parts: parts.map(({ bytes, metadata }) => ({ bytes, first: metadata.byteOffset, arrival: metadata.arrival })) });
        if (isCancelled() || state.generation !== generation) return;
        if (result.length !== parts.length) throw new Error('后端历史分帧返回数量无效');
        for (let i = 0; i < result.length; i++) {
            const { bytes, metadata } = parts[i], packet = result[i], rows = packet.rows;
            if (packet.sequence !== metadata.byteOffset || rows.byteLength % 12)
                throw new Error('后端历史分帧返回位置无效');
            const projection = { ...packet, rows: new DataView(rows.buffer, rows.byteOffset, rows.byteLength) };
            if (!parser.acceptBackendData(bytes, metadata, projection, packet.sequence))
                throw new Error('后端历史分帧结果无法与保留字节对应');
        }
        lastArrayArrival = parts.at(-1).metadata.arrival;
    };
    const markRawStreamEnded = byteOffset => {
        const last = frames.length - 1;
        if (!numeric && last >= 0 && frames.rawByteOffsetAt(last) + frames.rawBytesAt(last).length <= byteOffset)
            frames.markStreamEnded(last);
    };
    let rawActions = [], rawBytes = 0;
    if (rawRemote) {
        rawRemote.started = true;
        await rawRemote.request({ kind: 'raw-replay-open', state: previousResult?.parser.replayState(), format: {
            boundary: parser.boundary, idleGapSeconds: parser.idleGapSeconds, encoding: parser.encoding,
            maxFrameBytes: parser.maxFrameBytes, arrayFraming: parser.arrayFraming,
            protocolFraming: parser.protocolScanner?.protocol.schema
        } });
    }
    const consumeRaw = async (snapshot = false) => {
        if (!rawActions.length && !snapshot) return;
        const actions = rawActions;
        rawActions = []; rawBytes = 0;
        const result = await rawRemote.request({ kind: 'raw-replay-batch', actions, snapshot });
        if (isCancelled() || state.generation !== generation) return;
        let started = performance.now();
        for (const record of result.records) {
            if (record.boundary !== undefined) {
                markRawStreamEnded(record.boundary);
                if (record.checkpoint) onBoundary(record.checkpoint);
            } else {
                const { bytes, metadata } = record;
                if (metadata.byteOffset >= state.startByte && parser.onFrameParsed)
                    parser._notify(parser.onFrameParsed, bytes, RawFrameParser.formatTime(metadata.timestamp),
                        metadata.timestamp, metadata);
            }
            if (performance.now() - started >= 8) {
                await yieldControl(); started = performance.now();
                if (isCancelled() || state.generation !== generation) return;
            }
        }
        parser.frameCount = result.frameCount;
        if (snapshot) parser.restoreReplayState(result.state);
    };
    const nextBoundary = () => {
        let low = state.boundaryHead, high = state.boundaries.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (state.boundaries[mid].byteOffset <= lastBoundaryByte) low = mid + 1;
            else high = mid;
        }
        return state.boundaries[low];
    };
    const flushStream = (byteOffset, stamp = {}, checkpoint = false) => {
        if (rawRemote) {
            rawActions.push({ boundary: byteOffset, ...(checkpoint && { checkpoint: { ...stamp } }) });
            return;
        }
        parser.idleTimeout?.expireAt(stamp.arrival);
        parser.flushPending();
        lastArrayArrival = undefined;
        const pendingFrame = batchedRaw && (decodeRecords.at(-1) || pendingDecodes.at(-1)?.records.at(-1));
        if (pendingFrame && pendingFrame.metadata.endByte <= byteOffset) {
            pendingFrame.metadata.streamEnded = true;
            return;
        }
        markRawStreamEnded(byteOffset);
    };
    while (true) {
        if (isCancelled() || state.generation !== generation ||
            (previousResult?.generation !== undefined && previousResult.generation !== generation)) { cancelled = true; break; }
        // Pruning is permitted while replay yields; seek from the retained archive when needed.
        if (cursor < state.startByte) {
            cursor = state.startByte;
            arrayParts = []; lastArrayArrival = undefined;
            rawActions = rawRemote ? [{ reset: true }] : []; rawBytes = 0;
            parser.reset(); parser.frameCount = 0; parser.failCount = 0;
            frames.clear(); errors.length = 0; errorHead = 0; errorBytes = 0;
            decodeRecords = []; decodeBytes = 0; pendingDecodes = [];
            index = state.head;
            batchBytes = 0; batchStarted = performance.now();
            onGap({ byteOffset: cursor });
        }
        let checkpoint = nextBoundary();
        while (checkpoint && checkpoint.byteOffset <= cursor) {
            if (backendArray) await consumeArray();
            flushStream(checkpoint.byteOffset, checkpoint, true);
            if (!rawRemote) onBoundary({ ...checkpoint });
            lastBoundaryByte = checkpoint.byteOffset;
            checkpoint = nextBoundary();
        }
        if (cursor >= targetEnd()) break;
        if (!state.chunks[index] || state.chunks[index].endByte <= cursor || state.chunks[index].startByte > cursor) {
            index = state.head;
            while (index < state.chunks.length && state.chunks[index].endByte <= cursor) index++;
        }
        const chunk = state.chunks[index];
        if (!chunk) break;
        const length = Math.min(maxSliceBytes - batchBytes, chunk.endByte - cursor, targetEnd() - cursor,
            rawRemote ? rawReplayBatchBytes - rawBytes : Infinity,
            checkpoint ? checkpoint.byteOffset - cursor : Infinity);
        const bytes = chunk.bytes.subarray(cursor - chunk.startByte, cursor - chunk.startByte + length);
        const metadata = { timestamp: chunk.timestamp, arrival: chunk.arrival, order: chunk.order,
            streamStartByte: chunk.streamStartByte,
            byteOffset: cursor, sourceStartByte: chunk.sourceStartByte, sourceEndByte: chunk.sourceEndByte };
        onBytes(bytes.slice(), metadata);
        if (backendArray) arrayParts.push({ bytes, metadata });
        else if (rawRemote) { rawActions.push({ bytes, metadata }); rawBytes += length; }
        else parser.appendData(bytes, metadata);
        cursor += length; processedBytes += length;
        batchBytes += length;
        if (cursor === chunk.endByte) index++;
        if (batchedFrames && pendingDecodes.length >= maxPendingDecodes &&
            !await consumeDecoded(maxPendingDecodes - 1)) { cancelled = true; break; }
        const atTarget = cursor === targetEnd();
        const timeBudgetReached = performance.now() - batchStarted >= 8;
        const rawBatchReady = rawBytes >= rawReplayBatchBytes || rawActions.length >= 512;
        if (batchBytes >= maxSliceBytes || arrayParts.length >= 1024 || timeBudgetReached || atTarget || rawBatchReady) {
            if (backendArray) await consumeArray();
            if (rawRemote && (rawBatchReady || atTarget)) await consumeRaw();
            if (!rawActions.length) progress();
            // Fill independent worker jobs until the time budget, keeping each input slice small.
            // Live catchup hands off in this turn rather than admitting another tail at the end.
            if (!(preserveCallbacks && atTarget) && (!batchedFrames || timeBudgetReached || atTarget)) {
                await yieldControl();
                batchStarted = performance.now();
            }
            batchBytes = 0;
        }
    }
    if (backendArray && !cancelled) await consumeArray();
    if (batchedFrames && !cancelled) {
        dispatchDecode();
        if (!await consumeDecoded(0)) cancelled = true;
    }
    if (batchedDecode) {
        parser.decodeValues = true;
        parser.onFrameParsed = (values, time, bytes, timestamp, metadata) =>
            frames.append(values, bytes, time, metadata.order, timestamp, metadata);
    }
    if (isCancelled() || state.generation !== generation) cancelled = true;
    // A paused snapshot can still have queued bytes before its real stream boundary.
    if (!cancelled && cursor >= state.endByte &&
        (typeof flushPending === 'function' ? flushPending() : flushPending)) flushStream(cursor);
    if (batchedRaw) {
        if (!cancelled) {
            dispatchDecode();
            if (!await consumeDecoded(0)) cancelled = true;
        }
        parser.setFramePartsCallback(null);
    }
    if (isCancelled() || state.generation !== generation) cancelled = true;
    // A pause/disconnect may arrive while the final worker job is outstanding. Apply its
    // boundary before acknowledging the current revision; later snapshot bytes stay for catchup.
    if (!cancelled) {
        let checkpoint = nextBoundary();
        while (checkpoint && checkpoint.byteOffset <= cursor) {
            flushStream(checkpoint.byteOffset, checkpoint, true);
            if (!rawRemote) onBoundary({ ...checkpoint });
            lastBoundaryByte = checkpoint.byteOffset;
            checkpoint = nextBoundary();
        }
    }
    const revision = state.revision;
    if (rawRemote && !cancelled) {
        await consumeRaw(true);
        cancelled = isCancelled() || state.generation !== generation;
    }
    if (!cancelled && resumeTimers) parser.resumeTimers();
    progress();
    return { frames, parser, errors: errors.slice(errorHead), frameCount: parser.frameCount,
        failCount: parser.failCount, pendingBytes: numeric ? parser.writeOffset - parser.readOffset : parser.length,
        processedBytes, endByte: cursor, cancelled, revision, generation, lastBoundaryByte, lastArrayArrival };
}

if (typeof module !== 'undefined') module.exports = { CaptureHistory, replayCaptureHistory };
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.CaptureHistory = CaptureHistory;
globalThis.SerialPlotter.replayCaptureHistory = replayCaptureHistory;
