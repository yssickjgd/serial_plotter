/** Recount archived text with bounded byte jobs and decoder-safe parallel partitions. */
const textHistoryCodec = typeof module !== 'undefined'
    ? require('./textCodec') : globalThis.SerialPlotter.TextCodec;

function supportsBackendTextCount(pool, encoding) {
    return Boolean(pool?.backend?.session && pool.backend.supportsAnalysis?.({ kind: 'text-count', encoding }));
}

// UTF-8 and legacy cuts precede a byte that cannot continue an earlier character.
// UTF-16 cuts follow a complete unit other than a leading surrogate.
function textHistorySafeCut(bytes, encoding, byteOffset, orphanAllowed) {
    if (encoding === 'ascii' || encoding === 'windows-1252') return bytes.length;
    let cut = 0;
    if (encoding.startsWith('utf-16')) {
        let index = byteOffset % 2 === 0 ? 0 : 1;
        if (index && bytes.length && orphanAllowed) cut = 1;
        for (; index + 1 < bytes.length; index += 2) {
            const word = encoding === 'utf-16le'
                ? bytes[index] | bytes[index + 1] << 8 : bytes[index] << 8 | bytes[index + 1];
            if (word < 0xd800 || word > 0xdbff) cut = index + 2;
        }
    } else {
        const controlLimit = encoding === 'gb18030' ? 0x30 : 0x40;
        for (let index = 1; index < bytes.length; index++) {
            const byte = bytes[index];
            if (encoding === 'utf-8' ? byte < 0x80 || byte > 0xbf
                : byte < controlLimit || byte === 0x7f) cut = index;
        }
    }
    return cut;
}

async function countCaptureText(history, format, pool, {
    startByte = history.startByte, endByte = history.endByte, isCancelled = () => false,
    onProgress = () => {}, flushPending = true, maxBatchBytes = 131072
} = {}) {
    if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 1)
        throw new RangeError('Text count batch size must be a positive integer');
    const { TextCharacterCounter, normalizeTextEncoding } = textHistoryCodec;
    const encoding = normalizeTextEncoding(typeof format === 'string' ? format : format.textEncoding || 'utf-8');
    const origin = history.streamStartByte ?? startByte;
    const counter = new TextCharacterCounter(encoding, { byteOffset: startByte - origin });
    const totalBytes = endByte - startByte;
    const yieldControl = () => new Promise(resolve => globalThis.setTimeout(resolve, 0));
    let processedBytes = 0, workBytes = 0, workStarted = performance.now();
    let yieldByteLimit = maxBatchBytes;
    const progress = () => onProgress({ processedBytes, totalBytes, byteOffset: startByte + processedBytes });
    const yieldIfNeeded = async () => {
        if (workBytes >= yieldByteLimit || performance.now() - workStarted >= 8) {
            await yieldControl();
            workBytes = 0; workStarted = performance.now();
        }
    };
    if (isCancelled()) return null;
    const spans = history.readRange(startByte, endByte, { maxSliceBytes: 65536 });

    if (!pool?.available && !supportsBackendTextCount(pool, encoding)) {
        let streamOrigin = origin;
        for (const span of spans) {
            if (isCancelled()) return null;
            if (span.streamStartByte !== streamOrigin) {
                counter.flush();
                counter.decoder = new TextCharacterCounter(encoding,
                    { byteOffset: span.byteOffset - span.streamStartByte }).decoder;
                streamOrigin = span.streamStartByte;
            }
            for (let offset = 0; offset < span.bytes.length; offset += 1024) {
                if (isCancelled()) return null;
                const bytes = span.bytes.subarray(offset, offset + 1024);
                counter.write(bytes);
                processedBytes += bytes.length; workBytes += bytes.length;
                await yieldIfNeeded();
            }
            if (span.streamEnded) {
                counter.flush();
                counter.decoder = new TextCharacterCounter(encoding).decoder;
                streamOrigin = span.endByte;
            }
            progress();
        }
        if (isCancelled()) return null;
        if (typeof flushPending === 'function' ? flushPending() : flushPending) counter.flush();
        progress();
        return counter;
    }

    const budget = Math.max(1, Math.floor(pool.workerLimit ?? pool.maxWorkers ?? 1));
    yieldByteLimit = Math.max(65536, maxBatchBytes * budget);
    const jobs = [];
    const buffer = new Uint8Array(maxBatchBytes);
    let length = 0, batchStart = startByte, streamOrigin = origin;
    let predecessor = null, finalState = null, finalOffset = startByte - origin;
    const reduceNext = async () => {
        const job = jobs.shift(), result = await job.promise;
        if (isCancelled() || !result) return false;
        counter.total += result.total; counter.failed += result.failed;
        processedBytes += job.byteLength;
        progress();
        return true;
    };
    const submit = async (count, flush) => {
        while (jobs.length >= budget) if (!await reduceNext()) return false;
        if (isCancelled()) return false;
        const bytes = buffer.slice(0, count), byteOffset = batchStart - streamOrigin;
        const previous = predecessor;
        const promise = (async () => {
            const state = previous ? await previous : null;
            if (isCancelled()) return null;
            const task = { kind: 'text-count', bytes, encoding, byteOffset,
                pending: state?.pending ?? null, flush };
            if (state) task.orphanByte = state.orphanByte;
            return pool.runTask(task);
        })();
        // A cancelled reconstruction may leave already running jobs behind.
        promise.catch(() => {});
        jobs.push({ promise, byteLength: count });
        predecessor = flush ? null : promise;
        finalState = promise; finalOffset = byteOffset + count;
        buffer.copyWithin(0, count, length);
        length -= count; batchStart += count;
        return true;
    };
    const finishStream = async () => {
        if ((length || predecessor) && !await submit(length, true)) return false;
        predecessor = null;
        finalState = null; finalOffset = 0;
        return true;
    };
    for (const span of spans) {
        if (isCancelled()) return null;
        if (span.streamStartByte !== streamOrigin) {
            if (!await finishStream()) return null;
            streamOrigin = span.streamStartByte;
            batchStart = span.byteOffset;
            finalOffset = span.byteOffset - streamOrigin;
        }
        for (let offset = 0; offset < span.bytes.length;) {
            if (isCancelled()) return null;
            if (!length) batchStart = span.byteOffset + offset;
            const count = Math.min(maxBatchBytes - length, span.bytes.length - offset);
            buffer.set(span.bytes.subarray(offset, offset + count), length);
            offset += count; length += count; workBytes += count;
            if (length === maxBatchBytes) {
                const cut = textHistorySafeCut(buffer, encoding, batchStart - streamOrigin, !predecessor);
                if (!await submit(cut || length, Boolean(cut))) return null;
            }
            await yieldIfNeeded();
        }
        if (span.streamEnded) {
            if (!await finishStream()) return null;
            streamOrigin = span.endByte; batchStart = span.endByte;
        }
    }
    if (isCancelled()) return null;
    // A live pause or resume can occur while the final job is running. Defer that
    // policy to handoff; only the at-most-three pending bytes need local decoding.
    const flush = typeof flushPending === 'function' ? false : flushPending;
    if (length || predecessor && flush) {
        if (!await submit(length, Boolean(flush))) return null;
    }
    while (jobs.length) if (!await reduceNext()) return null;
    if (isCancelled()) return null;
    counter.decoder = new TextCharacterCounter(encoding, { byteOffset: finalOffset }).decoder;
    if (finalState) {
        const state = await finalState;
        counter.decoder.pending = state.pending.map(entry => ({ ...entry }));
        counter.decoder.orphanByte = state.orphanByte;
    }
    if (typeof flushPending === 'function' && flushPending()) counter.flush();
    progress();
    return counter;
}

/** Retain a cursor in the acquisition log and submit bounded text jobs in stream order. */
function continueBackendTextCount(history, encoding, counter, startByte, pool, {
    isCancelled, onPin, onUpdate, onError
}) {
    const abort = new AbortController();
    const cancelled = () => abort.signal.aborted || isCancelled();
    let cursor = startByte, lastBoundary = -1, active = null, timer = null, dirty = false, failed = false;
    async function drain(target) {
        while (!cancelled()) {
            const bytes = new Uint8Array(Math.min(target - cursor, 65536));
            let length = 0, flush = false, byteOffset = 0;
            for (const span of history.readRange(cursor, cursor + bytes.length)) {
                if (!span.bytes.length && span.endByte === lastBoundary) continue;
                if (!length) byteOffset = span.byteOffset - span.streamStartByte;
                bytes.set(span.bytes, length);
                length += span.bytes.length;
                if (span.streamEnded) { flush = true; break; }
            }
            if (!length && !flush) return;
            const { pending, orphanByte } = counter.decoder;
            const result = await pool.runTask({ kind: 'text-count', bytes: bytes.subarray(0, length), encoding,
                pending, orphanByte, byteOffset, flush }, { signal: abort.signal });
            if (cancelled()) return;
            counter.total += result.total; counter.failed += result.failed;
            counter.decoder.pending = result.pending;
            counter.decoder.orphanByte = !flush && result.orphanByte;
            cursor += length;
            if (flush) lastBoundary = cursor;
            onUpdate(cursor);
        }
    }
    function run() {
        timer = null;
        dirty = false;
        if (cancelled()) return;
        active = drain(history.endByte).then(() => { failed = false; }).catch(error => {
            if (!failed && !cancelled()) onError(error);
            failed = true;
        }).finally(() => {
            active = null;
            if (cancelled()) return;
            if (dirty) advance();
            else if (!failed) onPin(null);
        });
        return active;
    }
    function advance(immediate = false) {
        if (cancelled()) return;
        dirty = true;
        onPin(cursor);
        if (active) return active;
        if (immediate) { clearTimeout(timer); return run(); }
        if (timer === null) timer = setTimeout(run, 16);
    }
    return { advance, dispose() { abort.abort(); clearTimeout(timer); } };
}

if (typeof module !== 'undefined') module.exports = { countCaptureText, supportsBackendTextCount, continueBackendTextCount };
globalThis.SerialPlotter ??= {};
Object.assign(globalThis.SerialPlotter, { countCaptureText, supportsBackendTextCount, continueBackendTextCount });
