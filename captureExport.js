/** Export retained RX/TX records in chronological order without display wrapping. */
const captureExportBytes = typeof module !== 'undefined'
    ? require('./byteUtils').ByteUtils : globalThis.SerialPlotter.ByteUtils;
const captureExportCodec = typeof module !== 'undefined'
    ? require('./textCodec') : globalThis.SerialPlotter.TextCodec;

function* captureRecords(rx, tx, direction, onProgress) {
    const sources = [
        { frames: rx, kind: 'rx', count: direction === 'tx' ? 0 : rx.length, position: 0 },
        { frames: tx, kind: 'tx', count: direction === 'rx' ? 0 : tx.length, position: 0 }
    ];
    for (const source of sources) source.firstOrder = source.frames.orderAt(0);
    const total = sources[0].count + sources[1].count;
    onProgress?.(0, total);
    while (sources.some(source => source.position < source.count)) {
        for (const source of sources)
            if (source.count && source.frames.orderAt(0) !== source.firstOrder)
                throw new Error('导出期间记录已被覆盖或变化，请暂停采集后重试');
        const [left, right] = sources;
        const source = left.position >= left.count ? right : right.position >= right.count ? left
            : left.frames.orderAt(left.position) <= right.frames.orderAt(right.position) ? left : right;
        const frame = source.frames.frameAt(source.position++);
        yield { ...frame, kind: source.kind };
        if (onProgress) {
            const done = left.position + right.position;
            if (done % 256 === 0 || done === total) onProgress(done, total);
        }
    }
}

function recordPrefix(record, options) {
    return `${options.timestamps ? `[${record.time}] ` : ''}${options.markers ? `${record.kind.toUpperCase()} ` : ''}`;
}

function formatHexExportRecord(bytes, prefix) {
    return prefix + captureExportBytes.bytesToHex(bytes) + '\r\n';
}

async function* captureHexChunksInWorkers(rx, tx, pool, options, rowsPerBatch = 1024) {
    const { direction, check, onProgress } = options;
    const total = (direction === 'tx' ? 0 : rx.length) + (direction === 'rx' ? 0 : tx.length);
    function* tasks() {
        let batch = [], size = 0;
        for (const record of captureRecords(rx, tx, direction)) {
            batch.push({ bytes: record.bytes, prefix: recordPrefix(record, options) });
            size += record.bytes.length;
            if (batch.length === rowsPerBatch || size >= 262144) {
                yield { kind: 'hex-export', records: batch };
                batch = []; size = 0;
            }
        }
        if (batch.length) yield { kind: 'hex-export', records: batch };
    }
    let processed = 0;
    onProgress?.(0, total);
    for await (const { task, result } of pool.runOrderedTasks(tasks(), { check })) {
        yield result;
        onProgress?.(processed += task.records.length, total);
    }
}

async function* wireChunksInBackend(records, backend, { format, check }) {
    const kind = format === 'binary' ? 'binary-export' : 'hex-export';
    let batch = [], size = 0;
    const submit = async () => {
        check?.();
        const result = await backend.runAnalysis({ kind, records: batch });
        check?.();
        batch = [];
        size = 0;
        return result;
    };
    for await (const record of records) {
        batch.push(record);
        size += record.bytes.length;
        if (batch.length === 1024 || size >= 262144) yield await submit();
    }
    if (batch.length) yield await submit();
}

function captureBinaryChunksInBackend(rx, tx, backend, options) {
    function* records() {
        for (const { bytes } of captureRecords(rx, tx, options.direction, options.onProgress)) yield { bytes };
    }
    return wireChunksInBackend(records(), backend, { ...options, format: 'binary' });
}

async function* captureTextChunksInBackend(rx, tx, backend, options) {
    const { encoding, markers, timestamps, direction, onProgress, check } = options;
    const offsets = Object.fromEntries([['rx', rx], ['tx', tx]].map(([kind, frames]) =>
        [kind, (frames.rawByteOffsetAt(0) ?? 0) - (frames.streamStartByteAt?.(0) ?? 0)]));
    const total = (direction === 'tx' ? 0 : rx.length) + (direction === 'rx' ? 0 : tx.length);
    let batch = [], size = 0, done = 0, state;
    const submit = async final => {
        check?.();
        const result = await backend.runAnalysis({ kind: 'text-export', encoding, markers, timestamps, offsets,
            records: batch, state, final });
        check?.();
        state = result.state;
        done += batch.length;
        batch = [];
        size = 0;
        onProgress?.(done, total);
        return result.text;
    };
    onProgress?.(0, total);
    for (const record of captureRecords(rx, tx, direction)) {
        batch.push({ bytes: record.bytes, kind: record.kind, streamEnded: record.streamEnded,
            prefix: recordPrefix(record, options) });
        size += record.bytes.length;
        if (batch.length >= 1024 || size >= 262144) yield await submit(false);
    }
    yield await submit(true);
}

function* captureExportChunks(rx, tx, options = {}) {
    const { format = 'hex-text', direction = 'rx', encoding = 'utf-8' } = options;
    if (!['binary', 'hex-text', 'text'].includes(format)) throw new Error('导出格式无效');
    if (!['rx', 'tx', 'both'].includes(direction)) throw new Error('导出范围无效');
    const records = captureRecords(rx, tx, direction, options.onProgress);
    if (format !== 'text') {
        for (const record of records) yield format === 'binary' ? record.bytes
            : formatHexExportRecord(record.bytes, recordPrefix(record, options));
        return;
    }
    const offsets = Object.fromEntries([['rx', rx], ['tx', tx]].map(([kind, frames]) =>
        [kind, (frames.rawByteOffsetAt(0) ?? 0) - (frames.streamStartByteAt?.(0) ?? 0)]));
    const processor = createTextExportProcessor({ ...options, encoding, offsets });
    for (const record of records) yield* processor.write({ ...record, prefix: recordPrefix(record, options) });
    yield* processor.finish();
}

function createTextExportProcessor({ encoding, timestamps, markers, offsets = {}, state }) {
    const decoders = Object.fromEntries(['rx', 'tx'].map(kind => {
        const decoder = new captureExportCodec.MappedTextDecoder(encoding, { byteOffset: offsets[kind] ?? 0 });
        const previous = state?.decoders?.[kind];
        if (previous) {
            decoder.pending = previous.pending.map(entry => ({ ...entry }));
            decoder.orphanByte = previous.orphanByte;
        }
        return [kind, decoder];
    }));
    const queue = state?.records?.map(record => ({ ...record, parts: [...record.parts] })) ?? [];
    const owners = new Map(queue.map(record => [record.index, record]));
    let position = state?.index ?? 0, queueStart = 0;
    const consume = tokens => {
        for (const token of tokens) owners.get(token.startFrame).parts.push(token.invalid ? token.exportDisplay : token.text);
    };
    function* readyRows(final = false) {
        const pendingStart = final ? Infinity : Math.min(...Object.values(decoders)
            .map(decoder => decoder.pending[0]?.frame ?? Infinity));
        while (queueStart < queue.length && queue[queueStart].index < pendingStart) {
            const record = queue[queueStart++];
            const text = record.parts.join('');
            yield timestamps || markers
                ? record.prefix + text + (/[\r\n]$/.test(text) ? '' : '\r\n') : text;
            owners.delete(record.index);
        }
        if (queueStart >= 1024) { queue.splice(0, queueStart); queueStart = 0; }
    }
    function write({ bytes, prefix, kind, streamEnded }) {
        const owner = { prefix, index: position++, parts: [] };
        owners.set(owner.index, owner);
        queue.push(owner);
        consume(decoders[kind].write(bytes, owner.index));
        if (streamEnded) {
            consume(decoders[kind].flush());
            decoders[kind] = new captureExportCodec.MappedTextDecoder(encoding);
        }
        return readyRows();
    }
    function finish() {
        for (const decoder of Object.values(decoders)) consume(decoder.flush());
        return readyRows(true);
    }
    function snapshot() {
        return { index: position, records: queue.slice(queueStart).map(record => ({ ...record, parts: [record.parts.join('')] })),
            decoders: Object.fromEntries(Object.entries(decoders).map(([kind, decoder]) => [kind,
                { pending: decoder.pending.map(entry => ({ ...entry })), orphanByte: decoder.orphanByte }])) };
    }
    return { write, finish, snapshot };
}

async function writeCaptureExport(rx, tx, options, writable, onProgress = () => {}) {
    const encoder = new TextEncoder();
    let count = 0;
    for (const chunk of captureExportChunks(rx, tx, options)) {
        await writable.write(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
        if (++count % 256 === 0) {
            onProgress(count);
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }
    onProgress(count);
}

const captureExportApi = { captureExportChunks, writeCaptureExport, captureHexChunksInWorkers, captureBinaryChunksInBackend,
    captureTextChunksInBackend, createTextExportProcessor, formatHexExportRecord, wireChunksInBackend };
if (typeof module !== 'undefined') module.exports = captureExportApi;
globalThis.SerialPlotter ??= {};
Object.assign(globalThis.SerialPlotter, captureExportApi);
