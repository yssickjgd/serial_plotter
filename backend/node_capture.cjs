'use strict';

const { ArrayStream, bytesView, decodeArrayBatch, replayArray } = require('./node_capture_array.cjs');
const { align, CaptureJournal, packCapture, SampleIndex } = require('./node_capture_journal.cjs');
const { LineScanner, LiveProjection, RawStream } = require('./node_capture_projection.cjs');

const { sourceFields } = require('../workspaceProjection');
const { PROJECT_LIMITS } = require('../projectLimits');

const EMPTY = Buffer.alloc(0);
const WORKSPACE_CAPTURE_BYTES = 32 * 1048576;
const validWorkspaceColumns = columns => Array.isArray(columns) && columns.length <= PROJECT_LIMITS.maxChannels &&
    new Set(columns).size === columns.length &&
    columns.every(channel => Number.isSafeInteger(channel) && channel >= 0 && channel < PROJECT_LIMITS.maxChannels);
const revisionError = '帧解析配置无效';

function specification(spec, message = revisionError) {
    if (spec == null) return null;
    if (!Number.isSafeInteger(spec.revision) || spec.revision < 0 ||
        !spec.format || typeof spec.format !== 'object' || Array.isArray(spec.format))
        throw new RangeError(message);
    return spec;
}

function setSourceFormat(source, name, spec) {
    source[name + 'Revision'] = spec?.revision ?? null;
    source[name + 'Format'] = spec?.format ?? null;
}

function currentFormat(source, name) {
    return source[name + 'Format'] ? { revision: source[name + 'Revision'], format: source[name + 'Format'] } : null;
}

function schedule(state, key, deadline, callback) {
    clearTimeout(state[key]);
    state[key] = null;
    if (!Number.isFinite(deadline)) return;
    const run = () => {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
            state[key] = setTimeout(run, Math.min(Math.ceil(remaining), 2147483647));
            state[key].unref();
            return;
        }
        state[key] = null;
        callback();
    };
    state[key] = setTimeout(run, Math.max(1, Math.min(Math.ceil(deadline - performance.now()), 2147483647)));
    state[key].unref();
}

function countFrames(source, header, payload) {
    const counts = source.captureCounts;
    function add(key, count) { counts[key] = (counts[key] ?? 0) + count; }
    add('archivedEvents', 1);
    if (header.protocol?.error) add('protocolErrorEvents', 1);
    if (header.event === 'pcm') {
        if (header.encoding === 'probe-f64') {
            add('probeFrames', header.count);
            add('probeMissedFrames', header.droppedFrames ?? 0);
            return header.count;
        }
        const frames = payload.length / (4 * header.channels);
        add('audioFrames', frames);
        add('audioDroppedFrames', header.droppedFrames ?? 0);
        return frames;
    }
    if (header.recordCount !== undefined) {
        add('protocolRecords', header.recordCount);
        return header.recordCount;
    }
    if (header.array) {
        add('arrayRecords', header.array.rows);
        add('arrayRejected', header.array.failures);
        return header.array.rows;
    }
    if (header.raw) {
        const { ends, gapBefore, before } = header.raw;
        return ends.length + Number(gapBefore && before > 0);
    }
    return Number(header.event === 'bytes' || header.event === 'raw-idle');
}

class NodeCapture {
    constructor({ publish, onFault } = {}) {
        this.publish = publish;
        this.onFault = onFault;
        this.active = new Map();
        this.journal = new CaptureJournal();
        this.samples = new SampleIndex(this.journal);
        this.lineProjection = false;
        this.resetReplayDiagnostics();
    }

    open(source) {
        if (this.active.has(source.stream)) throw new RangeError('采集来源重名');
        source.sequence ??= 0;
        source.visible ??= true;
        source.captureCounts = {};
        const { arrayFormat, rawFormat, protocolFormat, rawFollowFormat } = source.settings;
        const state = { source, lines: new LineScanner(), arrayTimer: null, rawTimer: null, projectionTimer: null };
        this.active.set(source.stream, state);
        try {
            this.setFormats(source, { specification: arrayFormat, rawSpecification: rawFormat,
                protocolSpecification: protocolFormat, rawFollowSpecification: rawFollowFormat });
        } catch (error) {
            this.active.delete(source.stream);
            throw error;
        }
    }

    activeState(source) {
        const state = this.active.get(source.stream);
        return state?.source === source ? state : null;
    }

    setFormats(source, fields) {
        const state = this.activeState(source);
        if (!state) throw new RangeError('来源未连接');
        const array = specification(fields.specification, 'Data_Array 规则版本无效');
        const nextArray = array ? new ArrayStream(array.format) : null;
        const applyRaw = Object.hasOwn(fields, 'rawSpecification');
        const raw = applyRaw ? specification(fields.rawSpecification, 'Raw_Data 分段规则无效') : null;
        const nextRaw = raw ? new RawStream(raw.format) : null;
        const applyProjection = Object.hasOwn(fields, 'protocolSpecification') || Object.hasOwn(fields, 'rawFollowSpecification');
        const protocol = applyProjection ? specification(fields.protocolSpecification) : null;
        const rawFollow = applyProjection ? specification(fields.rawFollowSpecification) : null;
        const projection = protocol || rawFollow ? new LiveProjection(source.stream, protocol, rawFollow) : null;

        clearTimeout(state.arrayTimer);
        state.arrayTimer = null;
        state.array = nextArray;
        setSourceFormat(source, 'array', array);
        if (applyRaw) {
            clearTimeout(state.rawTimer);
            state.rawTimer = null;
            state.raw = nextRaw;
            setSourceFormat(source, 'raw', raw);
        }
        if (applyProjection) {
            this.flushProjection(source, state);
            state.projection = projection;
            setSourceFormat(source, 'protocol', protocol);
            setSourceFormat(source, 'rawFollow', rawFollow);
        }
    }

    receive(source, input, { timestamp = Date.now(), arrival = performance.now() } = {}) {
        const state = this.activeState(source);
        if (!state || !source.visible || !input.length) return;
        const data = bytesView(input);
        const size = state.projection ? 4096 : 65536;
        for (let start = 0; start < data.length && source.visible; start += size) {
            const bytes = data.subarray(start, start + size), sequence = source.sequence;
            source.sequence += bytes.length;
            const header = { event: 'bytes', sequence, timestamp };
            if (state.raw) header.raw = { revision: source.rawRevision, ...state.raw.append(bytes.length, arrival) };
            let payload = bytes, sample;
            if (state.array) {
                const { rows, values, base, consumed, failures, timeout } = state.array.append(bytes, sequence, arrival);
                const rowStart = align(bytes.length), valuesStart = align(rowStart + rows.length);
                header.array = { revision: source.arrayRevision, bytes: bytes.length, rows: rows.length / 12,
                    valuesStart, base, consumed, failures, timeout };
                payload = Buffer.alloc(valuesStart + values.byteLength);
                bytes.copy(payload);
                payload.set(rows, rowStart);
                payload.set(new Uint8Array(values.buffer), valuesStart);
                sample = { frames: values.length / state.array.channels, channels: state.array.channels, offset: valuesStart, width: 8 };
            }
            if (state.projection) {
                try {
                    ({ payload } = state.projection.push(header, payload, bytes, arrival));
                } catch (error) {
                    if (source.protocolRevision !== null) header.protocol = { revision: source.protocolRevision,
                        bytes: bytes.length, error: error.message };
                    this.fault(source, state, error);
                }
            }
            this.record(source, header, payload, sample);
        }
        if (source.visible) this.scheduleBoundaries(source, state);
    }

    receivePcm(source, first, rate, channels, input, metadata = {}) {
        if (!this.activeState(source) || !source.visible) return false;
        const { timestamp, discontinuity, droppedFrames } = metadata ?? {};
        if (!(input instanceof Uint8Array || input instanceof Float32Array) ||
            !Number.isSafeInteger(first) || first < 0 || !Number.isFinite(rate) || rate <= 0 ||
            !Number.isInteger(channels) || channels < 1 || !input.byteLength || input.byteLength % (4 * channels))
            throw new RangeError('PCM 样点格式无效');
        const payload = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
        const frames = payload.length / (4 * channels);
        const stamp = Number.isFinite(timestamp) ? timestamp : Date.now() - (frames - 1) * 1000 / rate;
        if (stamp < source.captureAfter) return false;
        source.sequence = first + frames;
        this.record(source, { event: 'pcm', first, rate, channels, timestamp: stamp,
            discontinuity: Boolean(discontinuity), droppedFrames: droppedFrames ?? 0 }, payload,
            { first, frames, channels, discontinuity: Boolean(discontinuity) });
        return true;
    }

    receiveProbe(source, batch) {
        if (!this.activeState(source) || !source.visible) return;
        const { first, count, rate, channelCount: channels, timestamps, values, clock, deviceTicks, timing } = batch;
        if (!Number.isSafeInteger(first) || first < 0 || !Number.isInteger(count) || count < 1 || count > 4096 ||
            !Number.isFinite(rate) || rate <= 0 || !Number.isInteger(channels) || channels < 1 || channels > 128 ||
            !(timestamps instanceof Float64Array) || timestamps.length !== count ||
            !(values instanceof Float64Array) || values.length !== count * channels ||
            !['host-observation', 'mcu'].includes(clock)) throw new RangeError('探针采样块格式无效');
        if (clock === 'mcu' && timing?.arrivedAt < source.captureAfter) return;
        let trim = 0;
        if (clock === 'host-observation') while (trim < count && timestamps[trim] < source.captureAfter) trim++;
        const deviceFirst = timing?.deviceFirst;
        const previous = source.previousProbePosition;
        const sameDeviceEpoch = previous && clock === 'mcu' && timing?.epoch === previous.epoch && Number.isSafeInteger(deviceFirst);
        let epochDelta = 0;
        if (sameDeviceEpoch) {
            epochDelta = (deviceFirst - previous.deviceEnd) | 0;
            trim = Math.max(trim, -epochDelta);
        }
        if (trim >= count) return;
        const restarting = source.probeOffset === undefined && source.sequence > 0;
        if (source.probeOffset === undefined)
            source.probeOffset = restarting ? source.sequence + Math.max(0, epochDelta + trim) - (first + trim) : 0;
        source.previousProbePosition = null;
        if (Number.isSafeInteger(deviceFirst)) source.probePosition = { epoch: timing.epoch, deviceEnd: deviceFirst + count };
        const bytes = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength);
        const frames = count - trim, start = first + trim + source.probeOffset, timestamp = timestamps[trim];
        const hasTicks = deviceTicks?.length === count;
        const tickBytes = hasTicks ? Buffer.allocUnsafe(frames * 8) : null;
        if (tickBytes) for (let i = 0; i < frames; i++) tickBytes.writeDoubleLE(Number(deviceTicks[trim + i]), i * 8);
        const parts = [bytes(values.subarray(trim * channels)), bytes(timestamps.subarray(trim))];
        if (tickBytes) parts.push(tickBytes);
        const discontinuity = Boolean(batch.discontinuity || trim || restarting);
        source.sequence = start + frames;
        this.record(source, { event: 'pcm', encoding: 'probe-f64', first: start, count: frames, rate, channels,
            timestamp, clock, deviceTicks: hasTicks, discontinuity,
            timing: { ...timing, deviceFirst: (deviceFirst ?? first) + trim },
            droppedFrames: restarting ? Math.max(0, epochDelta + trim) : batch.droppedFrames ?? 0 }, Buffer.concat(parts),
        { first: start, frames, channels, discontinuity, width: 8 });
    }

    record(source, fields, payload = null, sample) {
        const stream = source.stream;
        const header = { ...fields, source: source.key, stream, cursor: this.journal.head(stream) + 1 };
        if (sample) this.samples.append(header, sample);
        if (this.lineProjection && header.event === 'bytes' && payload?.length) {
            const lines = this.activeState(source)?.lines;
            if (lines) {
                const rawLength = header.array?.bytes ?? header.protocol?.bytes ?? header.rawFollow?.bytes ?? payload.length;
                const { tail, dense, payload: flags } = lines.scan(payload.subarray(0, rawLength));
                header.rawLineCuts = { tail, dense, start: payload.length };
                if (flags.length) payload = Buffer.concat([payload, flags]);
            }
        }
        const packet = packCapture(header, payload);
        this.journal.append(stream, packet, countFrames(source, header, payload));
        this.publish?.(header, payload, packet);
    }

    scheduleBoundaries(source, state) {
        const { array, raw, projection } = state;
        const emit = (event, revision) => {
            if (this.activeState(source) === state && source.visible)
                this.record(source, { event, revision, sequence: source.sequence, timestamp: Date.now() });
        };
        schedule(state, 'arrayTimer', array?.pending.length && array.timeout ? array.arrival + array.timeout : null, () => {
            array.pending = EMPTY;
            emit('array-idle', source.arrayRevision);
        });
        schedule(state, 'rawTimer', raw?.pending ? raw.deadline : null, () => {
            raw.reset();
            emit('raw-idle', source.rawRevision);
        });
        schedule(state, 'projectionTimer', projection?.deadline, () => {
            this.flushProjection(source, state, true);
            if (source.visible) this.scheduleBoundaries(source, state);
        });
    }

    flushProjection(source, state, idleOnly = false) {
        clearTimeout(state.projectionTimer);
        state.projectionTimer = null;
        if (!state.projection) return;
        let event;
        try {
            event = state.projection.flush(performance.now(), idleOnly);
        } catch (error) {
            this.fault(source, state, error);
        }
        if (event) this.record(source, event.header, event.payload);
    }

    fault(source, state, error) {
        source.visible = false;
        source.state = 'error';
        state.projection = null;
        this.stopTimers(state);
        if (this.onFault) this.onFault(source, error);
        else this.record(source, { event: 'source', state: 'error', error: error.message });
    }

    stopTimers(state) {
        for (const name of ['arrayTimer', 'rawTimer', 'projectionTimer']) {
            clearTimeout(state[name]);
            state[name] = null;
        }
    }

    reset(source) {
        const state = this.activeState(source);
        if (!state) return;
        this.stopTimers(state);
        if (state.array) state.array.pending = EMPTY;
        state.raw?.reset();
        if (state.projection) {
            const protocol = currentFormat(source, 'protocol'), follow = currentFormat(source, 'rawFollow');
            const replacement = new LiveProjection(source.stream, protocol, follow);
            this.flushProjection(source, state);
            state.projection = replacement;
        }
        state.lines = new LineScanner();
    }

    close(source, { retain = false } = {}) {
        const state = this.activeState(source);
        if (!state) return;
        try {
            this.stopTimers(state);
            this.flushProjection(source, state);
        } finally {
            this.active.delete(source.stream);
            if (!retain) this.forget(source.stream);
        }
    }

    forget(stream) {
        this.journal.forget(stream);
        this.samples.tracks.delete(stream);
    }

    clear() {
        for (const { source } of this.active.values()) this.reset(source);
        this.journal.clear();
        this.samples.tracks.clear();
    }

    dispose() {
        for (const { source } of this.active.values()) this.close(source);
        for (const stream of this.journal.streams.keys()) this.forget(stream);
    }

    configure(maxBytes, maxFrames) { this.journal.configure(maxBytes, maxFrames); }
    diagnostics() { return this.journal.diagnostics(); }
    replayDiagnostics() { return { ...this.replayCounts }; }
    resetReplayDiagnostics() { this.replayCounts = { sentEvents: 0, reportedMissingEvents: 0 }; }
    read(reference, { partial = false, requireRetainedRange = false } = {}) {
        return this.samples.read(reference, partial, requireRetainedRange);
    }

    readWorkspaceBatch(batch, remainingBytes = WORKSPACE_CAPTURE_BYTES) {
        const { id, first: ordinal, keepFrom, mode, frames, columns, markers, exact, captureRead, rawPackets } = batch ?? {};
        const { stream, epoch, first, end } = captureRead ?? {};
        const width = mode === 'PCM_Audio' ? this.samples.width(stream, epoch) : mode === 'Data_Array' ? 8 : 0;
        if (!width || typeof id !== 'string' || typeof stream !== 'string' || Reflect.ownKeys(captureRead).length !== 4 ||
            ![epoch, first, end, ordinal, keepFrom, remainingBytes].every(Number.isSafeInteger) ||
            first < 0 || keepFrom < 0 || keepFrom > ordinal || remainingBytes < 0 ||
            !(frames instanceof Float64Array) || rawPackets !== undefined || batch.captureSlices !== undefined ||
            !validWorkspaceColumns(columns) || !columns.length || !validWorkspaceColumns(markers)) return null;
        const rows = end - first;
        if (rows < 1 || rows > 2_500_000 || !Number.isSafeInteger(ordinal + rows)) return null;
        const stride = sourceFields.length + markers.length, length = rows * stride;
        if (frames.length !== length || exact !== undefined && (!Array.isArray(exact) || exact.some(entry =>
            !Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0]) ||
            entry[0] < 0 || entry[0] >= length || entry[0] % stride < sourceFields.length || typeof entry[1] !== 'bigint')))
            return null;
        const byteLength = rows * columns.length * width;
        if (byteLength > Math.min(remainingBytes, WORKSPACE_CAPTURE_BYTES)) return null;
        const slice = this.samples.readWorkspaceSlice(captureRead, id, columns, width, byteLength);
        return slice && { ...batch, captureSlices: [slice] };
    }

    replay(requested, retained, { canGoLive = true, fairSources, nextStream, feed = false, respectClear } = {}) {
        const { missing, ...batch } = this.journal.replay(requested, retained, canGoLive, { fairSources, nextStream, respectClear, feed });
        if (!feed) this.replayCounts.sentEvents += batch.header.lengths.length;
        this.replayCounts.reportedMissingEvents += missing;
        return batch;
    }
}

module.exports = { NodeCapture, decodeArrayBatch, replayArray };
