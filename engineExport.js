const engineExportUtils = typeof module !== 'undefined'
    ? { ...require('./channelTransform'), ...require('./poseConfig'), ...require('./protocolRecords'), ...require('./byteUtils'),
        ...require('./captureExport') }
    : globalThis.SerialPlotter;

/** Resolve the data and channels actually used by the active widget. */
function widgetExportSelection(widget, channelNames = [], engineMode) {
    if (!widget || engineMode === 'Raw_Data') return null;
    const { source, settings, type } = widget;
    if (type === 'byte' && settings.captureMode !== 'engine' ||
        type === 'wave' && settings.plotContent === 'response') return null;
    if (type === 'byte' && source.kind === 'protocol' && typeof source.decodeRecord === 'function')
        return { widget, source, fieldPaths: settings.protocolFieldPaths ?? null };
    if (!['wave', 'pose', 'byte', 'xy', 'histogram', 'wavelet'].includes(type) || source.kind !== 'numeric') return null;
    const { frames } = source;
    const visible = type === 'wave' ? new Set(settings.channels.flatMap((item, index) => item?.visible ? [index] : []))
        : type === 'pose' ? new Set(engineExportUtils.PoseConfig.boundChannels(settings))
        : type === 'xy' ? new Set(settings.pairs.filter(pair => pair.visible).flatMap(pair => [pair.x, pair.y]))
        : type === 'histogram' || type === 'wavelet' ? new Set([settings.channel]) : null;
    const hidden = type === 'byte' ? new Set(settings.monitorDisplay.numericHiddenChannels) : null;
    const channels = Array.from({ length: frames.channelCount }, (_, index) => ({
        name: channelNames[index] || engineExportUtils.formatChannelId(index),
        signal: frames.isSignal(index)
    }));
    const channelIndices = channels.flatMap((channel, index) =>
        channel.signal && (visible ? visible.has(index) : !hidden.has(index)) ? [index] : []);
    return { widget, source, channels, channelIndices };
}

/** Format parsed samples and protocol fields, retaining their original values. */
function* parsedTextChunks(selection, options = {}) {
    const { source, channelIndices, fieldPaths } = selection;
    const { frames } = source, count = frames.length;
    const { onProgress } = options;
    onProgress?.(0, count);
    for (let index = 0; index < count; index++) {
        if (onProgress && index && index % 256 === 0) {
            onProgress(index, count);
            yield '';
        }
        options.check?.();
        const timestamp = options.timestamps ? frames.timestampAt(index) : null;
        const time = !options.timestamps ? '' : Number.isFinite(timestamp) ? new Date(timestamp).toISOString() :
            frames.frameAt(index, { copyBytes: false })?.time;
        const prefix = (time ? `[${time}] ` : '') + (options.markers ? 'RX ' : '');
        if (source.kind === 'protocol') {
            const decoded = source.decodeRecord(index);
            if (!engineExportUtils.protocolRecordIsSuccessful(decoded)) continue;
            const record = engineExportUtils.unwrapProtocolRecord(decoded);
            const lines = engineExportUtils.protocolVisibleFields(record, { fieldPaths })
                .map(field => `${field.path}=${engineExportUtils.protocolValueText(field.value, field)}`);
            yield [prefix + engineExportUtils.protocolRecordSummary(record), ...lines].join('\r\n') + '\r\n';
        } else {
            const values = channelIndices.map(channel => {
                const value = frames.getValue(channel, index);
                return `${engineExportUtils.formatChannelId(channel)}=${Number.isFinite(value) ? value : ''}`;
            });
            yield prefix + values.join('  ') + '\r\n';
        }
    }
    onProgress?.(count, count);
}

/** Reuse retained wire bytes, resolving provenance when the widget consumes derived records. */
async function* parsedWireRecords(selection, protocolSource, options) {
    const { source, channelIndices } = selection, { frames } = source, count = frames.length;
    const yieldControl = options.yieldControl ?? (() => new Promise(resolve => setTimeout(resolve, 0)));
    const output = (buffer, index) => {
        const bytes = buffer.rawBytesAt(index);
        if (options.format === 'binary') return { bytes };
        const time = options.timestamps ? buffer.frameAt(index, { copyBytes: false }).time : '';
        return { bytes, prefix: (time ? `[${time}] ` : '') + (options.markers ? 'RX ' : '') };
    };
    const { onProgress } = options;
    const successful = (source, index) => source.frames.protocolSuccessAt?.(index) ??
        engineExportUtils.protocolRecordIsSuccessful(source.decodeRecord(index));
    if (!protocolSource || source.kind === 'protocol') {
        onProgress?.(0, count);
        for (let index = 0; index < count; index++) {
            options.check?.();
            if (source.kind !== 'protocol' || successful(source, index))
                yield output(frames, index);
            if (index % 256 === 255 || index + 1 === count) onProgress?.(index + 1, count);
            if (index % 256 === 255) await yieldControl();
        }
        return;
    }
    const original = protocolSource.frames, originalCount = original.length, total = count + originalCount;
    onProgress?.(0, total);
    const marked = new Uint8Array(originalCount);
    const mark = order => {
        const index = original.indexAtOrAfterOrder(order);
        if (index >= 0 && index < originalCount && original.orderAt(index) === order) marked[index] = 1;
    };
    let work = 0;
    for (let index = 0; index < count; index++) {
        options.check?.();
        if (typeof frames.provenanceAt !== 'function') mark(frames.orderAt(index));
        else for (const channel of channelIndices) {
            if (Number.isFinite(frames.getValue(channel, index))) {
                const origin = frames.provenanceAt(channel, index, { allOrigins: true });
                if (origin?.truncated) throw new Error('所选通道的原帧追溯超出计算上限');
                for (const contribution of origin?.origins ?? (origin ? [origin] : [])) mark(contribution.order);
            }
            if (++work % 4096 === 0) { await yieldControl(); options.check?.(); }
        }
        if (index % 256 === 255 || index + 1 === count) onProgress?.(index + 1, total);
        if (index % 256 === 255) await yieldControl();
    }
    for (let index = 0; index < originalCount; index++) {
        options.check?.();
        if (marked[index] && successful(protocolSource, index)) yield output(original, index);
        if (index % 256 === 255 || index + 1 === originalCount) onProgress?.(count + index + 1, total);
        if (index % 256 === 255) await yieldControl();
    }
}

async function* parsedByteChunks(selection, protocolSource, options = {}) {
    for await (const { bytes, prefix } of parsedWireRecords(selection, protocolSource, options))
        yield options.format === 'binary' ? bytes : engineExportUtils.formatHexExportRecord(bytes, prefix);
}

function parsedByteChunksInBackend(selection, protocolSource, backend, options) {
    return engineExportUtils.wireChunksInBackend(parsedWireRecords(selection, protocolSource, options), backend, options);
}

function synchronizedCsvField(value) {
    const text = String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function synchronizedCsvHeader(frames, channels, indices, options) {
    const columns = ['Index', ...(options.timestamps ? ['Timestamp'] : []), ...indices.flatMap(index =>
        options.syncStates ? [channels[index]?.name ?? `CH${String(index + 1).padStart(5, '0')}`, `Status:${index + 1}`, `SourceByte:${index + 1}`,
                ...(frames.multipleSources ? [`Source:${index + 1}`] : [])]
            : [channels[index]?.name ?? `CH${String(index + 1).padStart(5, '0')}`])];
    return columns.map(synchronizedCsvField).join(',') + '\r\n';
}

function synchronizedCsvOrigin(frames, channel, index) {
    const origin = frames.provenanceAt(channel, index);
    return [frames.statusAt(channel, index), origin?.byteOffset ?? '', ...(frames.multipleSources ? [origin?.sourceId ?? ''] : [])];
}

function synchronizedCsvRow(frames, indices, index, { timestamps, syncStates }) {
    const row = [index];
    if (timestamps) row.push(new Date(frames.timestampAt(index)).toISOString());
    for (const channel of indices) {
        const value = frames.getValue(channel, index); row.push(Number.isFinite(value) ? value : '');
        if (syncStates) row.push(...synchronizedCsvOrigin(frames, channel, index));
    }
    return row.map(synchronizedCsvField).join(',') + '\r\n';
}

/** Fixed-rate tables materialize only while exporting, retaining missing values and provenance. */
function* synchronizedCsvChunks(frames, channels, options = {}) {
    const indices = options.channelIndices ?? channels.map((_, index) => index), count = frames.length;
    const first = frames.timestampAt(0);
    const { onProgress } = options;
    onProgress?.(0, count);
    yield synchronizedCsvHeader(frames, channels, indices, options);
    let rows = [];
    for (let index = 0; index < count; index++) {
        options.check?.();
        if (frames.timestampAt(0) !== first) throw new Error('导出期间同步表已被覆盖，请暂停后重试');
        rows.push(synchronizedCsvRow(frames, indices, index, options));
        if (rows.length === 1024) {
            yield rows.join(''); rows = [];
            onProgress?.(index + 1, count);
        }
    }
    if (rows.length) {
        yield rows.join('');
        onProgress?.(count, count);
    }
}

function* numericExportBatches(frames, indices, count, { timestamps, check }) {
    const step = Math.max(1, Math.min(1024, Math.floor(16384 / Math.max(1, indices.length))));
    const packetNumber = value => Number.isFinite(value) ? value : NaN;
    for (let start = 0; start < count; start += step) {
        check?.();
        const rows = Math.min(step, count - start);
        const values = new Float64Array(rows * indices.length);
        const times = timestamps ? new Float64Array(rows) : null;
        for (let row = 0; row < rows; row++) {
            if (times) times[row] = packetNumber(frames.timestampAt(start + row));
            indices.forEach((channel, position) => {
                values[row * indices.length + position] = packetNumber(frames.getValue(channel, start + row));
            });
        }
        yield { start, rows, values, times };
    }
}

async function* synchronizedCsvChunksInBackend(frames, channels, backend, options = {}) {
    const { onProgress, syncStates } = options, count = frames.length;
    const indices = options.channelIndices ?? channels.map((_, index) => index), first = frames.timestampAt(0);
    const provenanceWidth = syncStates ? frames.multipleSources ? 3 : 2 : 0;
    const check = () => {
        options.check?.();
        if (frames.timestampAt(0) !== first) throw new Error('导出期间同步表已被覆盖，请暂停后重试');
    };
    onProgress?.(0, count);
    yield synchronizedCsvHeader(frames, channels, indices, options);
    if (frames.backendWorkspaceKey && backend.supportsAnalysis({ kind: 'workspace-sync' })) {
        const key = frames.backendWorkspaceKey, token = frames.backendCursor.token, head = frames.head;
        const step = Math.max(1, Math.min(1024, Math.floor(16384 / Math.max(1, indices.length))));
        for (let start = 0; start < count; start += step) {
            check();
            const end = Math.min(count, start + step);
            const text = await backend.runAnalysis({ kind: 'workspace-sync', operation: 'workspace-csv', key, token,
                head, start, end, indices, timestamps: options.timestamps, syncStates });
            check();
            yield text;
            onProgress?.(end, count);
        }
        return;
    }
    for (const batch of numericExportBatches(frames, indices, count, { timestamps: options.timestamps, check })) {
        const provenance = provenanceWidth ? [] : null;
        if (provenance) for (let row = 0; row < batch.rows; row++) for (const channel of indices)
            provenance.push(...synchronizedCsvOrigin(frames, channel, batch.start + row).map(String));
        const text = await backend.runAnalysis({ kind: 'synchronized-csv-export', ...batch,
            channels: indices.length, provenance, provenanceWidth });
        check();
        yield text;
        onProgress?.(batch.start + batch.rows, count);
    }
}

async function* parsedNumericTextChunksInBackend({ source: { frames }, channelIndices }, backend, options = {}) {
    const { check, onProgress, markers } = options, count = frames.length;
    onProgress?.(0, count);
    for (const batch of numericExportBatches(frames, channelIndices, count, options)) {
        const legacyTimes = {};
        batch.times?.forEach((time, row) => {
            if (!Number.isFinite(time)) {
                const legacy = frames.frameAt(batch.start + row, { copyBytes: false })?.time;
                if (legacy) legacyTimes[row] = String(legacy);
            }
        });
        const text = await backend.runAnalysis({ kind: 'numeric-text-export', ...batch, channels: channelIndices, markers, legacyTimes });
        check?.();
        yield text;
        onProgress?.(batch.start + batch.rows, count);
    }
}

const EngineExportApi = { synchronizedCsvChunks, synchronizedCsvChunksInBackend, synchronizedCsvRow, widgetExportSelection,
    parsedTextChunks, parsedNumericTextChunksInBackend, parsedByteChunks, parsedByteChunksInBackend };
globalThis.SerialPlotter ??= {}; Object.assign(globalThis.SerialPlotter, EngineExportApi);
if (typeof module !== 'undefined') module.exports = EngineExportApi;
