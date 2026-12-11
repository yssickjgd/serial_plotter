const { randomUUID } = require('node:crypto');
const { WorkspaceChannelCapture } = require('../workspaceChannels');
const { sourceFields, packWorkspaceDelta, workspaceCursorToken } = require('../workspaceProjection');
const { normalizeSourceTimebase } = require('../sourceTimebase');
const { FrameBuffer } = require('../frameBuffer');
const { ComputedFrames } = require('../computedFrames');
const { synchronizedCsvRow } = require('../engineExport');
const { Protocol } = require('../protocolEngine');
const { protocolFieldProjection } = require('../dataEngine');
const { nativeChannelEvents, readNativeWaveletSamples } = require('../analysisSamples');

class InputFrames {
    constructor() {
        this.blocks = [];
        this.end = 0;
        this.first = 0;
    }
    get length() { return this.end - this.first; }
    frameOrdinalAt(index) { return index >= 0 && index < this.length ? this.first + index : NaN; }
    find(ordinal) {
        let lo = 0, hi = this.blocks.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.blocks[mid].first <= ordinal) lo = mid + 1;
            else hi = mid;
        }
        return this.blocks[lo - 1];
    }
    blockAt(index) {
        const ordinal = this.frameOrdinalAt(index);
        if (!(this.cached?.first <= ordinal && ordinal < this.cached.end)) this.cached = this.find(ordinal);
        return this.cached;
    }
    offset(index, field) {
        const block = this.blockAt(index);
        return block?.frames[(this.first + index - block.first) * block.stride + field];
    }
    orderAt(index) { return this.offset(index, sourceFields.order); }
    timestampAt(index) { return this.offset(index, sourceFields.timestamp); }
    rawByteOffsetAt(index) { return this.offset(index, sourceFields.byteOffset); }
    rawEndByteAt(index) { return this.offset(index, sourceFields.endByte); }
    streamByteAt(index) { return this.offset(index, sourceFields.streamStart); }
    getValue(channel, index) {
        const block = this.blockAt(index), field = block?.values.get(channel);
        if (field === undefined) return NaN;
        if (!block.numeric) return this.offset(index, field);
        const { view, width, channels } = block.numeric;
        const byte = ((this.first + index - block.first) * channels + field) * width;
        return width === 4 ? view.getFloat32(byte, true) : view.getFloat64(byte, true);
    }
    getTimingValue(channel, index) {
        const block = this.blockAt(index);
        const field = block?.timings.get(channel);
        if (field === undefined) return this.getValue(channel, index);
        const flat = (this.first + index - block.first) * block.stride + field;
        return block.exacts.get(flat) ?? block.frames[flat];
    }
    protocolAt(index) {
        const block = this.blockAt(index);
        if (!block?.rawPackets) return null;
        const relative = this.first + index - block.first;
        if (block.projector !== this.projector) {
            block.projector = this.projector;
            block.projected = new Map();
        }
        if (!block.projected.has(relative)) {
            const { compiled, mappings, maxFields } = this.projector;
            let projection = null;
            try {
                const record = Protocol.decode(block.rawPackets[relative], compiled, { maxFields });
                if (record.valid !== false && record.known !== false) projection = protocolFieldProjection(record, compiled, mappings);
            } catch (error) {
                // A newer protocol revision may read retained bytes accepted
                // under its predecessor. They still remain in the raw archive.
                if (!(error instanceof Protocol.ProtocolError)) throw error;
            }
            block.projected.set(relative, projection);
        }
        return block.projected.get(relative);
    }
    streamStartAt(byteOffset) {
        // A frame's byte offset is monotonic, including its successively parsed
        // PCM blocks. This fallback also handles the first retained frame after a cut.
        let lo = 0, hi = this.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.rawByteOffsetAt(mid) <= byteOffset) lo = mid + 1;
            else hi = mid;
        }
        return lo ? this.streamByteAt(lo - 1) : 0;
    }
    append(batch, capacity) {
        const { columns, markers, frames, first, keepFrom, rawPackets, schema, mappingKey, maxFields, exact,
            captureRead, captureSlices } = batch;
        const valueFields = captureRead ? 0 : columns.length;
        const stride = sourceFields.length + valueFields + markers.length, rows = frames.length / stride, end = first + rows;
        if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(first) || !Number.isSafeInteger(keepFrom) ||
            first < 0 || keepFrom < 0 || !Number.isSafeInteger(end) || !(frames instanceof Float64Array) ||
            rawPackets && (!Array.isArray(rawPackets) || rawPackets.length !== rows ||
                rawPackets.some(packet => !(packet instanceof Uint8Array))))
            throw new RangeError('同步来源帧位置或列布局无效');
        let numeric;
        if (captureRead || captureSlices) {
            const slice = captureSlices?.[0];
            const width = batch.mode === 'PCM_Audio' && [4, 8].includes(slice?.width) ? slice.width :
                batch.mode === 'Data_Array' ? 8 : 0;
            if (!captureRead || captureSlices?.length !== 1 || rawPackets || !width || captureRead.end - captureRead.first !== rows ||
                slice?.first !== 0 || slice.end !== rows || slice.channels !== columns.length || slice.width !== width ||
                !(slice.bytes instanceof Uint8Array) || slice.bytes.byteLength !== rows * columns.length * width)
                throw new RangeError('同步来源采集数值布局无效');
            const { bytes, channels } = slice;
            numeric = { width, channels, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
        }
        if (rawPackets) {
            const schemaKey = JSON.stringify(schema);
            if (this.projector?.schemaKey !== schemaKey || this.projector.mappingKey !== mappingKey ||
                this.projector.maxFields !== maxFields)
                this.projector = { schemaKey, mappingKey, maxFields, compiled: Protocol.compile(schema), mappings: new Map(JSON.parse(mappingKey)) };
        }
        if (rows && !this.blocks.length) this.first = this.end = first;
        if (rows && end > this.end) {
            if (first > this.end) this.blocks = [];
            const valueOffset = numeric ? 0 : sourceFields.length;
            const values = new Map(columns.map((channel, index) => [channel, valueOffset + index]));
            const timings = new Map(markers.map((channel, index) => [channel, sourceFields.length + valueFields + index]));
            this.blocks.push({ first, end, stride, frames, numeric, values, timings, rawPackets, exacts: new Map(exact) });
            this.end = end;
        }
        this.first = Math.min(this.end, Math.max(this.first, keepFrom, this.blocks[0]?.first ?? 0, this.end - capacity));
        let remove = 0;
        while (this.blocks[remove]?.end <= this.first) remove++;
        if (remove) this.blocks.splice(0, remove);
        this.cached = null;
    }
}

function setupLane(batch, previous, capacity) {
    const { id, epoch, generation, mode, offset, audio, rate, channelRecords, packetGroups, numericInputKind } = batch;
    const workspaceColumns = batch.workspaceColumns == null ? undefined : new Set(batch.workspaceColumns);
    const protocol = mode === 'Self_Defined_Frame';
    const identity = [id, epoch, generation, mode, numericInputKind].join(':');
    if (previous?.identity === identity) {
        previous.workspaceColumns = workspaceColumns;
        previous.settings.timeOffsetMs = offset;
        previous.capture.dataEngine.globals.channelRecords = channelRecords;
        previous.capture.dataEngine.syncSource.frames.channelPacketGroups = packetGroups;
        previous.source.sampleRate.rate = rate;
        previous.source.frames.append(batch, capacity);
        return previous;
    }
    const frames = new InputFrames();
    frames.append(batch, capacity);
    const source = { frames, generation, sampleRate: { rate } };
    const engine = {
        mode, audioInput: audio, numericInputKind, globals: { channelRecords },
        arraySource: protocol ? null : source,
        recordsSource: protocol ? source : null,
        syncSource: { frames: { channelPacketGroups: packetGroups } },
        decode: index => {
            const record = frames.protocolAt(index);
            return record ? { record } : null;
        },
        projectRecord: ({ values, markers }, marker) => ({ values, marker: markers.get(marker) })
    };
    return { identity, source, workspaceColumns, settings: { id, timeOffsetMs: offset },
        capture: { epoch, dataEngine: engine, history: { streamStartAt: offset => frames.streamStartAt(offset) } } };
}

function sourceClockCuts({ clocks, epoch, generation }) {
    if (clocks.epoch !== epoch || clocks.generation !== generation || !Number.isFinite(clocks.offset) || !Array.isArray(clocks.changes))
        throw new RangeError('同步来源的历史时基无效');
    const first = clocks.from ?? -1;
    if (!Number.isSafeInteger(first) || first < -1) throw new RangeError('同步来源的历史时基起点无效');
    let previous = first;
    const changes = clocks.changes.map(({ from, timing, offset }) => {
        if (!Number.isSafeInteger(from) || from <= previous || !Number.isFinite(offset))
            throw new RangeError('同步来源的历史时基变化无效');
        previous = from;
        return { from, timing: normalizeSourceTimebase(timing), offset };
    });
    return { epoch, generation, from: first, timing: normalizeSourceTimebase(clocks.timing), offset: clocks.offset, changes };
}

async function runComputed(task, context) {
    const states = context.get('computed-frames') ?? new Map();
    context.set('computed-frames', states);
    const { key, revision, first, capacity, rawChannels, names, definitions, columns, operation } = task;
    if (operation === 'computed-dispose') { states.delete(key); return null; }
    let state = states.get(key);
    if (operation === 'computed-wavelet-samples') {
        if (!state || task.token !== String(state.revision)) throw staleWorkspace();
        return queryWaveletSamples(task, state.frames, state.next - state.frames.length, state.next);
    }
    if (operation === 'computed-read' && (!state || state.revision !== revision || first > state.next))
        throw Object.assign(new Error('运算通道历史已变化，请重新应用设置'), { code: 'stale-workspace-window' });
    if (!state && task.knownState)
        throw Object.assign(new Error('后端运算通道历史需要从保留数据重建'), { code: 'backend-kernel-reset' });
    if (!state || state.revision !== revision || first > state.next) {
        if (states.size >= 512 && !states.has(key)) throw new RangeError('运算通道来源数超过限制');
        const frames = new ComputedFrames(new FrameBuffer(rawChannels, capacity), definitions, { names, symbolVersion: 2 });
        state = { revision, next: first, frames };
        states.set(key, state);
    }
    const { frames } = state;
    if (frames.capacity !== capacity) frames.resize(capacity);
    let resultFirst = first;
    if (operation === 'computed-definitions') {
        const { options } = task;
        frames.channelNames = names;
        await frames.updateDefinitions(task.nextDefinitions, { ...options, rawChannelCount: task.nextRawChannels,
            numberMap: options.numberMap && new Map(options.numberMap) });
        resultFirst = state.next - frames.length;
    } else if (columns?.length) {
        const samples = new Float64Array(rawChannels), count = columns[0].length, empty = new Uint8Array();
        if (columns.length !== rawChannels || columns.some(values => !(values instanceof Float64Array) || values.length !== count))
            throw new RangeError('运算通道输入列布局无效');
        for (let row = Math.max(0, state.next - first); row < count; row++) {
            for (let channel = 0; channel < rawChannels; channel++) samples[channel] = columns[channel][row];
            frames.append(samples, empty, '', state.next + 1, state.next);
            state.next++;
        }
    }
    const keepFrom = task.keepFrom ?? 0;
    frames.discardOldest(Math.max(0, keepFrom - (state.next - frames.length)));
    const retained = state.next - frames.length, start = Math.max(0, resultFirst - retained);
    const formulas = frames.definitions.filter(definition => definition.type === 'formula');
    const batch = Math.max(1, Math.floor(131072 / Math.max(1, formulas.length)));
    const end = formulas.length ? Math.min(frames.length, start + batch) : frames.length;
    return { next: state.next, first: retained + start, through: retained + end,
        columns: formulas.map(({ number }) => [number, frames.copyChannel(number - 1, start, end)]) };
}

const staleWorkspace = () => Object.assign(new Error('同步表保留范围已变化，请重试'), { code: 'stale-workspace-window' });

function queryWaveletSamples(task, frames, head, next) {
    const validChannel = channel => Number.isSafeInteger(channel) && channel >= 0 && channel < frames.channelCount;
    const { ranges } = task;
    if (!Array.isArray(ranges) || ranges.length > 16) throw new RangeError('小波同步表区间无效');
    return ranges.map(({ channel, first, end, clipFirst, clipEnd, native }) => {
        if (!validChannel(channel) || ![first, end, clipFirst, clipEnd].every(Number.isSafeInteger) ||
            first > clipFirst || clipFirst >= clipEnd || clipEnd > end || end - first > 2500000)
            throw new RangeError('小波同步表区间无效');
        const events = native ? nativeChannelEvents(frames, channel) : null;
        const firstRetained = events?.at(0);
        if (native && !firstRetained) throw staleWorkspace();
        const retainedFirst = native ? firstRetained.sampleOrdinal - Number(Boolean(firstRetained.origin)) : head;
        const retainedEnd = native ? events.at(-1).sampleOrdinal : next;
        const start = Math.max(clipFirst, retainedFirst), stop = Math.min(clipEnd, retainedEnd);
        if ((start !== clipFirst || stop !== clipEnd) && task.allowPartialSampleRange !== true) throw staleWorkspace();
        if (start >= stop) return { values: new Float64Array(end - first).fill(NaN), cuts: [] };
        const series = native ? readNativeWaveletSamples(events, start, stop) :
            { values: frames.copyChannel(channel, start - head, stop - head), cuts: [] };
        if (first === start && end === stop) return series;
        const values = new Float64Array(end - first).fill(NaN), offset = start - first;
        values.set(series.values, offset);
        return { values, cuts: series.cuts.map(cut => cut + offset) };
    });
}

function queryWorkspace(task, state) {
    const frames = state?.workspace.numericSource.frames;
    const token = frames && [state.id, state.workspace.epoch, frames.generation].join('/');
    if (task.token !== token || !frames) throw staleWorkspace();
    const validRange = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= frames.head && start <= end && end <= frames.next;
    const validChannel = channel => Number.isSafeInteger(channel) && channel >= 0 && channel < frames.channelCount;
    if (task.operation === 'wavelet-samples') return queryWaveletSamples(task, frames, frames.head, frames.next);
    if (task.operation === 'workspace-csv') {
        const { head, start, end, indices } = task;
        if (head !== frames.head || !validRange(head + start, head + end)) throw staleWorkspace();
        if (!Array.isArray(indices) || !indices.every(validChannel) || end - start > 1024 ||
            (end - start) * indices.length > Math.max(16384, indices.length))
            throw new RangeError('同步表导出范围无效');
        const rows = [];
        for (let row = start; row < end; row++) rows.push(synchronizedCsvRow(frames, indices, row, task));
        return rows.join('');
    }
    const { ranges } = task;
    if (!Array.isArray(ranges) || ranges.length > 32 ||
        ranges.some(({ channel }) => !validChannel(channel))) throw new RangeError('同步表频谱通道无效');
    if (ranges.some(({ start, end }) => !validRange(start, end))) throw staleWorkspace();
    const snapshots = [], columns = [];
    for (const { channel, start, end } of ranges) {
        const snapshot = frames.fftSnapshot(channel, start - frames.head, end - frames.head, true);
        snapshots.push(snapshot);
        columns.push(snapshot ? null : frames.copyChannel(channel, start - frames.head, end - frames.head));
    }
    return { snapshots, columns };
}

async function runWorkspace(task, context) {
    const { key, capacity, memoryLimit, settings, revision, operation, owner } = task;
    if (typeof key !== 'string' || key.length > 64) throw new RangeError('同步工作区编号无效');
    if (['computed', 'computed-definitions', 'computed-read', 'computed-dispose', 'computed-wavelet-samples'].includes(operation))
        return runComputed(task, context);
    const states = context.get('workspaces') ?? new Map();
    context.set('workspaces', states);
    if (operation === 'workspace-csv' || operation === 'fft-snapshots' || operation === 'wavelet-samples')
        return queryWorkspace(task, states.get(key));
    const currentOwner = context.get('workspace-owner');
    if (operation === 'dispose') {
        if (owner !== currentOwner) return null;
        states.get(key)?.workspace.dispose();
        states.delete(key);
        return null;
    }
    if (operation !== 'collect') throw new RangeError('同步工作区操作无效');
    if (owner !== undefined && (typeof owner !== 'string' || owner.length < 1 || owner.length > 64))
        throw new RangeError('同步工作区页面编号无效');
    if (owner !== currentOwner && !task.since) {
        // A fresh browser replays retained captures with new local frame ordinals.
        for (const { workspace } of states.values()) workspace.dispose();
        states.clear();
        context.set('workspace-owner', owner);
    }
    let state = states.get(key);
    if ((!state || owner !== currentOwner) && task.since)
        throw Object.assign(new Error('后端同步表需要从保留数据重建'), { code: 'backend-kernel-reset' });
    if (state?.revision !== revision || !state) {
        state?.workspace.dispose();
        if (states.size >= 4 && !states.has(key)) throw new RangeError('同步工作区数量超出限制');
        const budget = Number.isFinite(memoryLimit) && memoryLimit > 0 ? memoryLimit : Number.POSITIVE_INFINITY;
        state = { revision, id: randomUUID(), lanes: new Map(), budget, lastControl: 0 };
        state.workspace = new WorkspaceChannelCapture(settings, capacity, {
            memoryLimit: () => state.budget, sourceBacked: task.sourceBacked === true
        });
        const clocks = states.get(task.clockSource?.key);
        if (clocks && task.clockSource.token === workspaceCursorToken(clocks.workspace, clocks.id))
            clocks.workspace.copyClockAnchorsTo(state.workspace, true);
        states.set(key, state);
    }
    const { workspace, lanes } = state;
    if (Number.isFinite(memoryLimit) && memoryLimit > 0) state.budget = memoryLimit;
    if (workspace.capacity !== capacity) workspace.resize(capacity);
    workspace.changeGridForFuture(settings);
    if (Array.isArray(task.pauses)) workspace.pauses = task.pauses;
    if (task.pauseStarted != null) workspace.pauseStarted = task.pauseStarted;
    const inputs = task.sources?.map(batch => {
        const source = setupLane(batch, lanes.get(batch.id), capacity);
        if (batch.clocks) workspace.clockCuts.set(batch.id, sourceClockCuts(batch));
        lanes.set(batch.id, source);
        return source;
    });
    const globals = workspace.dataEngine.globals;
    globals.channelNames = settings.channelNames ?? globals.channelNames;
    globals.channelColors = settings.channelColors ?? globals.channelColors;
    workspace.timebases = settings.timebases ?? {};
    workspace.methods = settings.methods ?? {};
    const frames = workspace.numericSource.frames;
    frames.sampleMethods = workspace.mappings.map(entry => workspace.methods[entry.sourceId] ?? 'hold');
    for (const [channel, start] of task.liveStarts ?? []) {
        if (!Number.isSafeInteger(channel) || channel < 0 || channel >= frames.rawChannelCount ||
            !Number.isFinite(start?.receivedAt) || !Number.isFinite(start?.time))
            throw new RangeError('新增同步通道的起始时间无效');
        const previous = frames.liveStarts.get(channel);
        if (previous?.time !== start.time || previous?.receivedAt !== start.receivedAt) {
            frames.liveStarts.set(channel, start);
            frames.version++;
        }
    }
    for (const { sequence, ...control } of task.controls ?? []) {
        if (sequence <= state.lastControl) continue;
        if (control.type === 'definitions') {
            const options = { ...control.options, numberMap: control.options?.numberMap && new Map(control.options.numberMap) };
            await workspace.updateChannelDefinitions(control.definitions, options);
            globals.channelDefinitions = frames.definitions;
        } else if (control.type === 'timebase') {
            const lane = lanes.get(control.id), { timing, audio, from, offset } = control;
            if (lane) {
                let cursor = workspace.cursors.get(control.id);
                if (!cursor) {
                    cursor = workspace.createCursor(control.id, lane.source, lane.capture.epoch,
                        audio ? normalizeSourceTimebase() : control.previousTiming, control.previousOffset);
                    workspace.cursors.set(control.id, cursor);
                }
                const change = { from, timing: audio ? normalizeSourceTimebase() : timing, offset };
                const at = cursor.timebaseChanges.findIndex(item => item.from >= from);
                if (at < 0) cursor.timebaseChanges.push(change);
                else cursor.timebaseChanges.splice(at, Number(cursor.timebaseChanges[at].from === from), change);
                cursor.timebaseChanged = true;
                workspace.appliedTimebases[control.id] = timing;
            }
        }
        state.lastControl = sequence;
    }
    const boundaries = task.boundaries && new Map(task.boundaries.flatMap(([id, boundary]) => {
        const lane = lanes.get(id);
        return lane && lane.capture.epoch === boundary.epoch && lane.source.generation === boundary.generation
            ? [[id, { ...boundary, source: lane.source }]] : [];
    }));
    const due = task.inputPending ? -Number.MAX_VALUE : !inputs ? Infinity
        : workspace.collect(inputs, task.cutoff, task.limit, boundaries, task.deliveredThrough);
    const delta = packWorkspaceDelta(workspace, state.id, task.since);
    return { due, delta, lastControl: state.lastControl };
}

module.exports = { runWorkspace, queryWorkspace };
