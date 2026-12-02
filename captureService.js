/** Acquisition owns the archive and shared interpretations independently of views. */
const captureServiceDependencies = typeof module !== 'undefined'
    ? { ...require('./captureHistory'), ...require('./rawFrameParser'), ...require('./dataParser'),
        ...require('./frameBuffer'), ...require('./historyWorkers'), ...require('./textHistory'),
        ...require('./computedFrames'), ...require('./channelOperations'), ...require('./sampleRate'), ...require('./frameIdleTimeout'),
        ...require('./captureMemory'), Limits: require('./projectLimits').PROJECT_LIMITS,
        TextCodec: require('./textCodec') } : globalThis.SerialPlotter;

function recordWaveletCapture(frames, first, count, address, kind, rate) {
    const reads = frames.waveletCaptureReads ??= [];
    if (!Number.isSafeInteger(address?.epoch) || !Number.isSafeInteger(address.first)) return;
    const { stream, epoch } = address, offset = address.first - first, previous = reads.at(-1);
    if (previous?.stream === stream && previous.epoch === epoch && previous.kind === kind &&
        previous.offset === offset && previous.rate === rate) previous.end = first + count;
    else reads.push({ stream, epoch, kind, offset, first, end: first + count, rate });
    const retained = frames.frameOrdinalAt(0);
    while (reads.length > 64 || reads.length > 1 && reads[0].end <= retained) reads.shift();
}

class CaptureService {
    constructor(options = {}) {
        const { CaptureHistory, HistoryWorkerPool } = captureServiceDependencies;
        this.capacity = options.capacity ?? 1000;
        this.maxRawFrameBytes = options.maxRawFrameBytes ?? captureServiceDependencies.Limits.defaultMaxRawFrameBytes;
        this._validateLimit(this.maxRawFrameBytes);
        this.rebuildHistory = options.rebuildHistory !== false;
        this.now = options.now ?? (() => performance.now());
        this.wallNow = options.wallNow ?? (() => Date.now());
        this.parserOptions = { now: this.now, wallNow: this.wallNow };
        if (options.setTimeout) this.parserOptions.setTimeout = options.setTimeout;
        if (options.clearTimeout) this.parserOptions.clearTimeout = options.clearTimeout;
        this.yieldControl = options.yieldControl;
        this.numericBatchDecoder = options.numericBatchDecoder;
        this.channelDefinitions = options.channelDefinitions ?? [];
        this.channelNames = options.channelNames ?? options.numericFormat?.channelNames ?? [];
        this.onChange = options.onChange ?? (() => {});
        this.onProgress = options.onProgress ?? (() => {});
        this.onError = options.onError ?? (() => {});
        this.onMemoryPressure = options.onMemoryPressure ?? (() => {});
        this.history = new CaptureHistory();
        this.workerPool = options.workerPool ?? new HistoryWorkerPool(options.workerOptions);
        this.ownsWorkerPool = options.ownsWorkerPool !== false;
        this.sources = new Set();
        this.backendLanes = new Map();
        this.sourceKeys = new Map();
        this.textStats = new Map();
        this.txFrames = new captureServiceDependencies.FrameBuffer(1, this.capacity);
        this.txFrames.setRawMode(true);
        this.stats = { rxBytes: 0, txBytes: 0 };
        this.epoch = 0;
        this.nextSource = 1;
        this.nextOrder = 1;
        this.paused = false;
        this.disposed = false;
        this.receiving = false;
        const numeric = { captureMode: 'number', channelsCount: 1, enableHeader: true,
            headerHex: 'AB', dataType: 'float32', ...options.numericFormat };
        numeric.isLittleEndian ??= numeric.endianness !== 'big';
        this.catalogCount = Math.max(Number(numeric.channelsCount), Number(options.catalogCount ?? numeric.catalogCount ?? numeric.channelsCount));
        numeric.catalogCount = this.catalogCount;
        this.numericSource = this._createSource(numeric, true, 'numeric', 0);
        const baseFormat = this._rawFormat({ captureMode: 'hex' });
        const baseKey = this._sourceKey(baseFormat, true);
        this.baseSource = this._createSource(baseFormat, true, baseKey, 0);
        this.memory = new captureServiceDependencies.CaptureMemoryBudget(this, options.memoryLimitBytes);
    }

    _validateLimit(bytes) {
        if (!Number.isSafeInteger(bytes) || bytes < 1)
            throw new RangeError('Raw frame byte limit must be a positive integer');
    }

    _rawFormat(format) {
        const requested = (format.captureMode === 'hex' ? format.hexBoundary : format.textBoundary ?? format.boundary) ?? 'idle';
        const basicIdle = requested === 'idle-basic';
        // The saved 'idle' value follows the data engine for compatibility.
        const boundary = basicIdle ? 'idle' : requested;
        const followEngine = boundary === 'idle' && !basicIdle;
        const encoding = format.textEncoding ?? format.encoding ?? 'utf-8';
        return { captureMode: boundary === 'idle' ? 'hex' : 'text', textBoundary: boundary, basicIdle,
            idleGapSeconds: this.rawIdleGapSeconds ?? Number(format.idleGapSeconds ?? 0.001),
            textEncoding: boundary === 'idle' || !encoding.startsWith('utf-16') ? 'utf-8' : encoding,
            arrayFraming: followEngine ? this.rawArrayFraming : null,
            protocolFraming: followEngine ? this.rawProtocolFraming : null,
            maxRawFrameBytes: this.maxRawFrameBytes };
    }

    _sourceKey(format, rebuild, startByte = this.history.endByte) {
        const boundary = format.textBoundary;
        return `${this.epoch}:${rebuild ? 'history' : startByte}:` +
            `${boundary}:${boundary === 'idle' ? format.idleGapSeconds : format.textEncoding}:${this.maxRawFrameBytes}` +
            (format.basicIdle ? ':basic' : '');
    }

    _newParser(format, startByte) {
        const { DataParser, RawFrameParser } = captureServiceDependencies;
        const numeric = format.captureMode === 'number';
        const parser = numeric ? new DataParser() : new RawFrameParser(this.parserOptions);
        parser.nextByte = startByte;
        parser.setFormat(numeric ? format : { boundary: format.textBoundary,
            idleGapSeconds: format.idleGapSeconds, encoding: format.textEncoding,
            maxFrameBytes: this.maxRawFrameBytes, arrayFraming: format.arrayFraming, protocolFraming: format.protocolFraming });
        if (numeric) captureServiceDependencies.configureFrameIdleTimeout(parser,
            { ...this.parserOptions, timeoutMs: format.idleTimeoutMs ?? 0 });
        parser.setBackendFramingRequired?.(Boolean(this.captureBackend));
        return parser;
    }

    _createSource(format, persistent, key, startByte) {
        const parser = this._newParser(format, startByte);
        const numeric = format.captureMode === 'number';
        let frames = new captureServiceDependencies.FrameBuffer(numeric ? Number(format.catalogCount ?? format.channelsCount) : 1, this.capacity);
        if (numeric) frames = new captureServiceDependencies.ComputedFrames(frames, this.channelDefinitions,
            { yieldControl: this.yieldControl, names: this.channelNames, backend: () => this.workerPool.backend });
        if (!numeric) frames.setRawMode(true);
        const source = { id: `source-${this.nextSource++}`, kind: numeric ? 'numeric' : 'raw',
            frames, parser, format: { ...format }, refs: 0, persistent, key, startByte,
            generation: 0, rebuilding: false, progress: null, errors: [], errorBytes: 0, ready: null, pin: null };
        if (numeric) source.sampleRate = new captureServiceDependencies.SampleRateEstimator();
        source.ready = Promise.resolve(source);
        if (numeric) {
            frames.onChange = () => this._safeNotify(this.onChange, source);
            frames.onProgress = () => { this.memory?.enforce(); this._safeNotify(this.onProgress, source); };
            frames.onBackendError = error => this._error(source, error);
        }
        this.sources.add(source);
        this.sourceKeys.set(key, source);
        this._attach(source);
        return source;
    }

    _safeNotify(callback, ...args) {
        try { callback(...args); } catch { /* View callbacks cannot break acquisition. */ }
    }

    notifySourceChange(source, options) {
        if (!this.batchChanges) {
            this._safeNotify(this.onChange, source, options);
            return;
        }
        if (!options?.pendingRaw || !this.batchChanges.has(source)) this.batchChanges.set(source, options);
    }

    _error(source, error) {
        error.reason ??= error.type ?? error.message ?? 'error';
        error.kind ??= 'error';
        error.timestamp ??= this.wallNow();
        error.order ??= this.nextOrder++;
        source.errors.push(error);
        source.errorBytes += error.bytes?.length ?? 0;
        while (source.errors.length > this.capacity) source.errorBytes -= source.errors.shift().bytes?.length ?? 0;
        this._safeNotify(this.onError, error, source);
    }

    _attach(source) {
        const parser = source.parser;
        parser.onFrameError = (type, time, bytes, metadata) =>
            this._error(source, { type, time, bytes, ...metadata, kind: 'error' });
        parser.onCallbackError = error => this._error(source, error);
        const changed = () => {
            this.notifySourceChange(source);
            if (!this.receiving) { this._prune(); this.memory?.check(); }
        };
        if (source.kind === 'numeric') parser.onFrameParsed = (values, time, bytes, timestamp, metadata) => {
            const count = source.frames.rawChannelCount;
            if (values.length !== count) {
                const padded = new Array(count).fill(NaN);
                for (let channel = 0; channel < Math.min(count, values.length); channel++) padded[channel] = values[channel];
                values = padded;
            }
            const frames = source.frames, first = frames.appendedFrames;
            if (!frames.length) frames.waveletCaptureReads = [];
            frames.append(values, bytes, time, metadata.order, timestamp, metadata);
            if (metadata.waveletInput) recordWaveletCapture(frames, first, 1, metadata.waveletInput, 'array');
            changed();
        };
        else parser.onFrameParsed = (bytes, time, timestamp, metadata) => {
            source.frames.appendRaw(bytes, time, metadata.order, timestamp, metadata);
            changed();
        };
    }

    receiveAudio(channels, timestamp, sampleRate, timing) {
        const source = this.dataEngine?.pcmSource, count = channels[0]?.length;
        if (this.disposed || !source || !count) return;
        if (this.paused) {
            const pending = this.pausedAudio;
            if (pending?.source !== source) return;
            const cost = count * channels.length * Float32Array.BYTES_PER_ELEMENT + 96 + channels.length * 64;
            const available = this.memory.limitBytes - (this.memory.measure().usedBytes - pending.bytes);
            while (pending.blocks.length &&
                (pending.count + count > source.frames.capacity || pending.bytes + cost > available)) {
                const removed = pending.blocks.shift();
                pending.count -= removed.count;
                pending.bytes -= removed.cost;
                pending.gap = true;
            }
            if (count > source.frames.capacity || cost > available) { pending.gap = true; return; }
            pending.blocks.push({ channels, timestamp, sampleRate, timing, count, cost });
            pending.count += count;
            pending.bytes += cost;
            return;
        }
        this._appendAudio(source, channels, timestamp, sampleRate, timing);
    }

    _appendAudio(source, channels, timestamp, sampleRate, timing, notify = true) {
        const count = channels[0].length;
        const frames = source.frames, bytes = count * channels.length * Float32Array.BYTES_PER_ELEMENT;
        const gap = timing?.discontinuity
            ? Math.min(frames.capacity, Math.max(Number(frames.length > 0), Number(timing.droppedFrames) || 0)) : 0;
        if (!this.memory.enforce(frames.estimateAppendMemory(count + gap, 0, 0, channels.length))) {
            this.memory.blockedReason = '预算无法容纳麦克风样本块，已安全暂停';
            this.pause(true);
            this._safeNotify(this.onMemoryPressure, { ...this.memoryUsage(), blocked: true });
            return;
        }
        const hasPosition = Number.isSafeInteger(timing?.first);
        const previous = this.lastAudioPosition;
        if (!gap && hasPosition && previous?.source === source &&
            (previous.end !== timing.first || previous.stream !== timing.stream || previous.epoch !== timing.pcmEpoch ||
                previous.rate !== sampleRate)) this.markStftBoundary(frames);
        this.lastAudioPosition = hasPosition ? { source, stream: timing.stream, epoch: timing.pcmEpoch,
            rate: sampleRate, end: timing.first + count } : null;
        source.sampleRate.rate = sampleRate;
        frames.rawSignalCount = channels.length;
        if (!frames.length) frames.waveletCaptureReads = [];
        if (gap) {
            const missing = new Float32Array(gap).fill(NaN);
            frames.appendAudio(channels.map(() => missing), timestamp - gap * 1000 / sampleRate, 1000 / sampleRate, this.nextOrder);
            this.nextOrder += gap;
        }
        const first = frames.appendedFrames;
        frames.appendAudio(channels, timestamp, 1000 / sampleRate, this.nextOrder);
        if (Number.isSafeInteger(timing?.pcmEpoch)) recordWaveletCapture(frames, first, count,
            { ...timing, epoch: timing.pcmEpoch }, 'pcm', sampleRate);
        this.nextOrder += count;
        this.stats.rxBytes += bytes;
        source.parser.frameCount += count;
        if (notify) this._safeNotify(this.onChange, source);
        return true;
    }

    receive(bytes, metadata = {}) {
        if (this.disposed) return;
        if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
        if (!this.paused && bytes.length && this.historyHandoff) {
            const arrival = metadata.arrival ?? this.now(), timestamp = metadata.timestamp ?? this.wallNow();
            const numerical = metadata.numeric;
            const cost = bytes.length + (numerical ? numerical.rows.byteLength + numerical.values.byteLength : 0);
            if (this.deferForHistoryHandoff(() => this.receive(bytes, { ...metadata, arrival, timestamp }), cost)) return;
        }
        this.stats.rxBytes += bytes.length;
        if (this.paused || !bytes.length) return;
        // Bound transient parser/archive allocations even if the transport delivers a huge block.
        const timestamp = metadata.timestamp ?? this.wallNow(), arrival = metadata.arrival ?? this.now();
        for (let offset = 0; offset < bytes.length;) {
            let length = Math.min(bytes.length - offset, 65536);
            let fits = this.memory.beforeReceive(length);
            while (!fits && length > 1 && !metadata.protocol) {
                length = Math.max(1, Math.floor(length / 2));
                fits = this.memory.beforeReceive(length);
            }
            if (!fits) {
                this.memory.blockedReason = '预算无法容纳下一数据块，已安全暂停，请提高预算或减少数据源';
                this.pause(true);
                this._safeNotify(this.onMemoryPressure, { ...this.memoryUsage(), blocked: true });
                break;
            }
            const transportSequence = Number.isSafeInteger(metadata.transportSequence)
                ? metadata.transportSequence + offset : undefined;
            this._receivePart(bytes.subarray(offset, offset + length), { timestamp, arrival, transportSequence },
                length === bytes.length ? metadata : { backendCapture: metadata.backendCapture });
            offset += length;
        }
    }

    beginHistoryHandoff() {
        const handoff = this.historyHandoff ??= { users: 0, bytes: 0, actions: [] };
        handoff.users++;
        return () => {
            if (--handoff.users === 0 && this.historyHandoff === handoff) this.finishHistoryHandoff();
        };
    }

    deferForHistoryHandoff(action, bytes = 0) {
        const handoff = this.historyHandoff;
        if (!handoff) return false;
        if (handoff.bytes + bytes > 2 * 1048576 || handoff.actions.length >= 8192) {
            this.finishHistoryHandoff();
            return false;
        }
        handoff.bytes += bytes;
        handoff.actions.push(action);
        return true;
    }

    finishHistoryHandoff() {
        const handoff = this.historyHandoff;
        this.historyHandoff = null;
        for (const action of handoff?.actions ?? []) action();
    }

    setBackendProjection(backend) {
        if (backend === this.captureBackend) return;
        this.backendLanes.clear();
        this.captureBackend = backend;
        for (const { parser } of this.sources) parser.setBackendFramingRequired?.(Boolean(backend));
    }

    _backendLane(source) {
        const previous = this.backendLanes.get(source);
        if (previous?.isCurrent()) return previous;
        const parser = source.parser, generation = source.generation, epoch = this.epoch, backend = this.captureBackend;
        const engineGeneration = this.dataEngine?.generation;
        const lane = { source, parser, backend, next: 0, items: [],
            isCurrent: () => !this.disposed && this.epoch === epoch && this.captureBackend === backend &&
                this.sources.has(source) && !source.rebuilding && source.parser === parser &&
                source.generation === generation && (source.kind !== 'protocol' || this.dataEngine.generation === engineGeneration) };
        this.backendLanes.set(source, lane);
        return lane;
    }

    _queueBackend(source, item) {
        const lane = this._backendLane(source);
        lane.items.push(item);
        this._drainBackend(lane);
    }

    _drainBackend(lane) {
        if (lane.pending || lane.error || !lane.isCurrent()) return;
        const { source, parser, backend, isCurrent, items } = lane;
        const request = task => backend.runAnalysis(task);
        while (lane.next < items.length) {
            const start = lane.next;
            let end = start + 1, work;
            const first = items[start];
            try {
                if (first.control) work = first.control(parser, request, isCurrent);
                else {
                    let bytes = first.bytes.length;
                    while (end < items.length && end - start < 512 && !items[end].control &&
                        bytes + items[end].bytes.length <= 131072) bytes += items[end++].bytes.length;
                    const parts = items.slice(start, end).filter(part => !part.projectionApplied);
                    if (parts.length) work = source.kind === 'protocol' ?
                        this.dataEngine.receiveBackendBatch(parts, request, isCurrent) : parser.appendBackendBatch(parts, request, isCurrent);
                }
            } catch (error) { work = Promise.reject(error); }
            const finish = () => {
                if (!isCurrent()) return;
                const arrival = items[end - 1].stamp.arrival;
                lane.next = end;
                if (lane.next === items.length) { items.length = 0; lane.next = 0; }
                else if (lane.next >= 512) { items.splice(0, lane.next); lane.next = 0; }
                source.sampleRate?.observe(parser.frameCount, arrival);
                if (source.refs && source.kind === 'raw' && parser.boundary === 'idle' && parser.length)
                    this.notifySourceChange(source, { pendingRaw: true });
            };
            if (!work?.then) { finish(); continue; }
            lane.pending = work.then(finish, error => {
                if (isCurrent()) { lane.error = error; this._error(source, error); }
            }).finally(() => {
                lane.pending = null;
                this._drainBackend(lane);
                if (!this.disposed) this._prune();
            });
            return;
        }
    }

    resumeBackendProjections() {
        for (const lane of this.backendLanes.values()) {
            lane.error = null;
            this._drainBackend(lane);
        }
    }

    waitForBackendProjections() {
        const lanes = [...this.backendLanes.values()].filter(lane => lane.isCurrent() && lane.next < lane.items.length);
        const failed = lanes.find(lane => lane.error);
        if (failed) return Promise.reject(failed.error);
        const promises = [];
        for (const lane of lanes) {
            const stamp = lane.items.at(-1).stamp;
            promises.push(new Promise((resolve, reject) => {
                lane.items.push({ stamp, control: () => resolve() });
                const watch = () => {
                    if (lane.error) reject(lane.error);
                    else if (lane.isCurrent() && lane.pending) void lane.pending.then(watch);
                    else resolve();
                };
                this._drainBackend(lane);
                watch();
            }));
        }
        return promises.length ? Promise.all(promises) : null;
    }

    _receivePart(bytes, metadata, { numeric, framing, protocol, backendCapture } = {}) {
        const stamp = this.history.append(bytes, { timestamp: metadata.timestamp ?? this.wallNow(),
            arrival: metadata.arrival ?? this.now(), order: this.nextOrder++ });
        stamp.transportSequence = metadata.transportSequence;
        const useBackend = backendCapture && this.captureBackend;
        this.receiving = true;
        const changes = this.batchChanges = new Map();
        try {
            for (const source of this.sources) {
                if (source.rebuilding || this.dataEngine && !this.dataEngine.shouldFeed(source)) continue;
                try {
                    if (useBackend) {
                        this._queueBackend(source, { bytes, stamp, projection: source.kind === 'numeric' ? numeric : framing });
                        continue;
                    }
                    source.parser.appendData(bytes, stamp, source.kind === 'numeric' ? numeric : framing);
                    source.sampleRate?.observe(source.parser.frameCount, stamp.arrival);
                    if (source.refs && source.kind === 'raw' && source.parser.boundary === 'idle' && source.parser.length)
                        this.notifySourceChange(source, { pendingRaw: true });
                }
                catch (error) { this._error(source, error); }
            }
            if (useBackend) {
                const engine = this.dataEngine;
                if (engine?.mode === 'Self_Defined_Frame' && !engine.rebuilding)
                    this._queueBackend(engine.recordsSource, { bytes, stamp, projection: protocol?.error ? null : protocol });
            } else if (protocol?.error) this._error(this.dataEngine?.recordsSource, new Error(protocol.error));
            else this.dataEngine?.receive(bytes, stamp, protocol);
            for (const entry of this.textStats.values()) {
                if (!entry.rebuilding && entry.counter) {
                    const live = this._backendTextCounter(entry);
                    if (live) live.advance();
                    else {
                        entry.counter.write(bytes);
                        entry.endByte = stamp.endByte;
                        this._publishStats(entry);
                    }
                }
            }
        } finally {
            this.receiving = false;
            this.batchChanges = null;
            for (const [source, options] of changes) this._safeNotify(this.onChange, source, options);
        }
        this._prune();
    }

    backendArrayFormat() {
        if (this.dataEngine?.mode !== 'Data_Array') return null;
        const { parser, format } = this.dataEngine.arraySource;
        return { header: [...parser.headerBytes], footer: [...parser.footerBytes], checksum: parser.enableChecksum,
            type: parser.dataType, littleEndian: parser.littleEndian, channels: parser.channelsCount,
            idleTimeoutMs: format.idleTimeoutMs ?? 0 };
    }

    backendRawFormat() {
        if (!this.dataEngine || this.dataEngine.audioInput) return null;
        return { maxFrameBytes: this.maxRawFrameBytes, idleTimeoutMs: (this.rawIdleGapSeconds ?? .001) * 1000 };
    }

    backendRawFollowFormat() {
        const { rawArrayFraming, rawProtocolFraming } = this;
        if (!rawArrayFraming && !rawProtocolFraming) return null;
        return { boundary: 'idle', encoding: 'utf-8', maxFrameBytes: this.maxRawFrameBytes,
            idleGapSeconds: this.rawIdleGapSeconds ?? .001,
            arrayFraming: rawArrayFraming ? { ...rawArrayFraming,
                header: [...rawArrayFraming.header], footer: [...rawArrayFraming.footer] } : null,
            protocolFraming: rawProtocolFraming?.schema ?? rawProtocolFraming ?? null };
    }

    finishBackendArrayIdle(sequence, stamp, compatible = true) {
        const source = this.dataEngine?.arraySource;
        if (this.dataEngine?.mode !== 'Data_Array' || source.rebuilding) return;
        if (!this.captureBackend) {
            if (compatible) source.parser.finishRemoteIdle?.(sequence);
            return;
        }
        this._queueBackend(source, { stamp, control: parser => {
            if (compatible) parser.finishRemoteIdle?.(sequence);
            else if (parser.remoteNextByte === sequence) parser.idleTimeout?.expireAt(stamp.arrival);
        } });
    }

    finishBackendRawIdle(sequence, stamp, compatible = true) {
        for (const source of this.sources) {
            const { parser, format } = source;
            if (source.kind !== 'raw' || source.rebuilding || format.textBoundary !== 'idle' ||
                format.arrayFraming || format.protocolFraming) continue;
            if (!this.captureBackend) { if (compatible) parser.finishBackendRawIdle(sequence); continue; }
            this._queueBackend(source, { stamp, control: (parser, request, isCurrent) => {
                if (compatible && parser.backendFramed && parser.backendNextByte === sequence)
                    parser.finishBackendRawIdle(sequence);
                else return parser.finishBackendRawRecovery(stamp, request, isCurrent);
            } });
        }
    }

    finishBackendProtocolIdle(projection, stamp) {
        const engine = this.dataEngine;
        if (engine?.mode !== 'Self_Defined_Frame' || engine.rebuilding) return;
        if (this.captureBackend) this._queueBackend(engine.recordsSource, { stamp,
            control: (_parser, request, isCurrent) =>
                engine.receiveBackendBatch([{ bytes: null, stamp, projection }], request, isCurrent) });
        else engine.consumeRemoteProtocol(projection);
    }

    finishBackendRawFollow(follow, stamp) {
        for (const source of this.sources) {
            if (source.kind !== 'raw' || source.rebuilding || !(source.format.arrayFraming || source.format.protocolFraming)) continue;
            const finish = (parser, request, isCurrent) => {
                if (!follow || !parser.finishBackendRawFollow(follow))
                    return request && parser.finishBackendRawRecovery({ ...stamp, endStream: follow?.streamEnded }, request, isCurrent);
                if (follow.streamEnded && source.frames.length) source.frames.markStreamEnded(source.frames.length - 1);
            };
            if (this.captureBackend) this._queueBackend(source, { stamp, control: finish });
            else finish(source.parser);
        }
    }

    acquireSource(format = {}, { rebuild = this.rebuildHistory } = {}) {
        if (this.disposed) throw new Error('Capture service disposed');
        if (['number', 'engine'].includes(format.captureMode ?? 'number')) {
            const source = this.dataEngine?.output(format.engineSource, format.enginePresentation === true || format.captureMode === 'engine') ?? this.numericSource;
            source.refs++;
            return source;
        }
        const normalized = this._rawFormat(format), key = this._sourceKey(normalized, rebuild);
        let source = this.sourceKeys.get(key);
        if (!source) {
            const start = rebuild ? this.history.startByte : this.history.endByte;
            source = this._createSource(normalized, false, key, start);
            if (rebuild && this.history.endByte > start) this._rebuild(source, start);
        }
        source.refs++;
        return source;
    }

    releaseSource(source) {
        if (!this.sources.has(source)) return;
        source.refs = Math.max(0, source.refs - 1);
        if (!source.refs) this._dropTextStats(source);
        if (!source.refs && !source.persistent) {
            source.generation++;
            source.parser.reset();
            source.pin = null;
            source.frames.dispose?.(); source.frames.clear(); source.errors.length = 0; source.errorBytes = 0;
            source.replayStorage = null;
            this.sources.delete(source);
            if (this.sourceKeys.get(source.key) === source) this.sourceKeys.delete(source.key);
            this._prune();
        }
    }

    updateNumericFormat(format, { rebuild = this.rebuildHistory } = {}) {
        const source = this.dataEngine?.arraySource ?? this.numericSource;
        const next = { ...source.format, ...format, captureMode: 'number' };
        this.catalogCount = Math.max(this.catalogCount, Number(this.dataEngine?.globals.channelsCount ?? 0), Number(next.channelsCount));
        next.catalogCount = this.catalogCount;
        if (!Object.hasOwn(format, 'isLittleEndian') && Object.hasOwn(format, 'endianness'))
            next.isLittleEndian = format.endianness !== 'big';
        this._newParser(next, this.history.endByte); // Validate before changing a live source.
        new captureServiceDependencies.ChannelOperations(next.catalogCount, this.channelDefinitions, { names: this.channelNames });
        source.format = next;
        return this._restart(source, rebuild);
    }

    updateChannelDefinitions(definitions, { rebuild = this.rebuildHistory, reapply = [], numberMap = null } = {}) {
        if (this.dataEngine)
            return this.dataEngine.updateChannelDefinitions(definitions, { rebuild, reapply, numberMap });
        const engine = new captureServiceDependencies.ChannelOperations(this.numericSource.frames.rawChannelCount, definitions,
            { names: this.channelNames, symbolVersion: 2 });
        const reserve = engine.requiredMemoryBytes * (rebuild && this.numericSource.frames.length ? 2 : 1);
        if (reserve > this.memory.limitBytes)
            throw new RangeError('运算通道的历史状态超过内存预算，请缩短历史索引、提高预算或关闭历史重建');
        this.memory.enforce(reserve);
        const result = this.numericSource.frames.updateDefinitions(definitions, { rebuild, reapply, numberMap });
        this.channelDefinitions = this.numericSource.frames.definitions.map(value => ({ ...value }));
        return result;
    }

    _restart(source, rebuild) {
        this._dropTextStats(source);
        source.sampleRate?.reset();
        source.generation++;
        source.parser.reset();
        source.errors.length = 0;
        source.errorBytes = 0;
        source.replayStorage = null;
        const start = rebuild ? this.history.startByte : this.history.endByte;
        source.startByte = start;
        if (rebuild && this.history.endByte > start) return this._rebuild(source, start);
        if (source.kind === 'numeric') source.frames.resetFormat(Number(source.format.catalogCount ?? source.format.channelsCount), this.channelDefinitions);
        else source.frames.clear();
        source.parser = this._newParser(source.format, start);
        source.rebuilding = false; source.pin = null; source.progress = null;
        this._attach(source);
        source.ready = Promise.resolve(source);
        this._safeNotify(this.onChange, source);
        return source.ready;
    }

    _workerReplayOptions(source, length) {
        const pool = this.workerPool;
        if (this.captureBackend?.session) {
            const request = task => this.captureBackend.runAnalysis(task);
            if (source.kind === 'numeric') return { frameArray: request, maxSliceBytes: 131072 };
            if (source.kind === 'raw') return { frameRaw: request };
        }
        const remote = source.kind === 'numeric' && this.numericBatchDecoder?.state === 'bound' ? this.numericBatchDecoder : null;
        if (remote?.supportsAnalysis?.({ kind: 'array-frame-replay' }))
            return { frameArray: task => remote.runAnalysis(task), maxSliceBytes: 131072 };
        if (source.kind === 'raw' && pool.backend?.session && pool.backend.supportsAnalysis?.({ kind: 'raw-replay-batch' }))
            return { frameRaw: task => pool.backend.runAnalysis(task) };
        if (length < 524288 || (!remote && !pool.available)) return {};
        const options = { maxPendingDecodes: remote ? 1 : Math.max(1, pool.workerLimit ?? pool.maxWorkers) };
        if (source.kind === 'numeric') options.decodeBatch = records => {
            const format = source.format, frameLength = records[0].bytes.length;
            const bytes = new Uint8Array(records.length * frameLength);
            records.forEach((record, i) => bytes.set(record.bytes, i * frameLength));
            const headerLength = format.enableHeader !== false
                ? captureServiceDependencies.DataParser.hexToBytes(format.headerHex).length : 0;
            const task = { kind: 'numeric', bytes, frameLength, headerLength,
                channels: Number(format.channelsCount), type: format.dataType,
                littleEndian: format.isLittleEndian !== false };
            const decodeLocally = () => pool.runTask(task);
            return remote?.state === 'bound' ? remote.decodeArrayBatch(task).catch(decodeLocally) : decodeLocally();
        };
        else if (source.format.captureMode === 'hex' && !source.format.arrayFraming && !source.format.protocolFraming) options.assembleRawBatch = records =>
            pool.runTask({ kind: 'hex-assemble', bytes: new Uint8Array(0), parts: records.flatMap(record => record.parts) });
        return options;
    }

    _rebuild(source, startByte) {
        const generation = ++source.generation, epoch = this.epoch, snapshotEnd = this.history.endByte;
        source.rebuilding = true;
        source.pin = startByte;
        source.progress = { processedBytes: 0, totalBytes: snapshotEnd - startByte };
        this._safeNotify(this.onProgress, source);
        const cancelled = () => this.disposed || epoch !== this.epoch || generation !== source.generation || !this.sources.has(source);
        const options = { startByte, stopByte: snapshotEnd, flushPending: false, isCancelled: cancelled,
            onStorage: storage => {
                if (!cancelled()) { source.replayStorage = storage; source.replayGeneration = generation; }
            },
            onProgress: progress => {
                if (!cancelled()) {
                    this.memory.enforce();
                    source.progress = progress; this._safeNotify(this.onProgress, source);
                }
            }, ...this._workerReplayOptions(source, snapshotEnd - startByte) };
        if (this.yieldControl) options.yieldControl = this.yieldControl;
        source.ready = (async () => {
            let result, releaseHandoff;
            try {
                result = await captureServiceDependencies.replayCaptureHistory(this.history, source.format, this.capacity, options);
                if ((options.frameArray || options.frameRaw) && !cancelled() &&
                    (this.history.endByte > snapshotEnd || result.revision !== this.history.revision))
                    releaseHandoff = this.beginHistoryHandoff();
                while (!cancelled() && !result.cancelled &&
                    (result.endByte < this.history.endByte || result.revision !== this.history.revision)) {
                    result = await captureServiceDependencies.replayCaptureHistory(this.history, source.format, this.capacity,
                        { ...options, stopByte: this.history.endByte, previousResult: result,
                            preserveCallbacks: true, decodeBatch: null, assembleRawBatch: null });
                }
                if (cancelled() || result.cancelled) { result.parser.reset(); return source; }
                result.frames.resize(this.capacity);
                if (source.kind === 'numeric') source.frames.definitions = this.channelDefinitions;
                const computedReady = source.frames.replaceFrom(result.frames);
                source.parser = result.parser;
                if (options.frameArray) source.parser.remoteNextByte = undefined;
                source.parser.setBackendFramingRequired?.(Boolean(this.captureBackend));
                source.parser.idleTimeout?.setClock(this.parserOptions);
                if (source.kind === 'raw') {
                    // Replay uses inert timers; adopt the caller's clock/scheduler before live handoff.
                    Object.assign(source.parser, { now: this.now, wallNow: this.wallNow });
                    if (this.parserOptions.setTimeout) source.parser.schedule = this.parserOptions.setTimeout;
                    if (this.parserOptions.clearTimeout) source.parser.cancel = this.parserOptions.clearTimeout;
                }
                source.errors = result.errors.slice(-this.capacity).map(error =>
                    ({ ...error, reason: error.reason ?? error.type ?? 'error' }));
                source.errorBytes = source.errors.reduce((sum, error) => sum + (error.bytes?.length ?? 0), 0);
                source.pin = null; source.rebuilding = false;
                this._attach(source);
                if (!this.paused) source.parser.resumeTimers();
                if (computedReady) await computedReady;
                if (cancelled()) return source;
                this._safeNotify(this.onChange, source);
                this._prune();
            } catch (error) {
                result?.parser.reset();
                if (!cancelled()) {
                    this._error(source, error);
                    source.rebuilding = false; source.pin = null;
                    source.frames.clear();
                    if (source.kind === 'numeric') source.frames.setChannelCount(Number(source.format.catalogCount ?? source.format.channelsCount));
                    source.parser = this._newParser(source.format, this.history.endByte);
                    this._attach(source);
                }
            }
            finally {
                releaseHandoff?.();
                if (source.replayGeneration === generation) source.replayStorage = null;
            }
            return source;
        })();
        return source.ready;
    }

    setCapacity(capacity) {
        // FrameBuffer validates before any window is resized.
        new captureServiceDependencies.FrameBuffer(1, capacity);
        let reserve = 0;
        for (const frames of [...this.sources].map(source => source.frames).concat(this.txFrames))
            if (capacity > frames.storageCapacity || capacity < frames.storageCapacity / 4)
                reserve += frames.estimatedMemoryBytes * Math.min(1, capacity / Math.max(1, frames.length));
        this.memory.enforce(reserve);
        this.capacity = capacity;
        for (const source of this.sources) {
            source.frames.resize(capacity);
            if (source.errors.length > capacity) {
                for (const error of source.errors.splice(0, source.errors.length - capacity)) source.errorBytes -= error.bytes?.length ?? 0;
            }
        }
        this.txFrames.resize(capacity);
        this._prune();
        this.memory.enforce();
        this._safeNotify(this.onChange, null);
    }

    memoryUsage() { return this.memory.measure(); }
    setMemoryLimit(bytes) { this.memory.setLimit(bytes); }

    get hasRetainedArrayCutover() { return this.arrayCutoverByte > this.history.startByte; }

    async _switchParser(source, format, parser) {
        this._dropTextStats(source);
        if (this.captureBackend && source.kind === 'raw' && source.parser.length) {
            const backend = this.captureBackend, epoch = this.epoch, oldParser = source.parser;
            const current = () => !this.disposed && this.epoch === epoch &&
                this.captureBackend === backend && source.parser === oldParser;
            await oldParser.finishBackendRawRecovery({ endStream: true }, task => backend.runAnalysis(task), current);
            if (!current()) return source;
        } else source.parser.flushPending();
        source.parser.reset();
        source.sampleRate?.reset({ keepRate: true });
        source.generation++;
        source.format = format; source.parser = parser;
        source.ready = Promise.resolve(source);
        this._attach(source);
        this._safeNotify(this.onChange, source);
        return source.ready;
    }

    setRawIdleFraming(seconds, options) {
        return this.prepareRawIdleFraming(seconds, options)();
    }

    prepareRawIdleFraming(seconds, { arrayFormat, protocolFraming = null, protocolSignature = null,
        rebuild = this.rebuildHistory, preserveArrayHistory = false } = {}) {
        if (!Number.isFinite(seconds) || seconds < 0 || seconds * 1000 > 2147483647)
            throw new RangeError('空闲断帧时间无效');
        const previous = this.rawIdleGapSeconds ?? .001;
        let arrayFraming = null;
        if (arrayFormat && (arrayFormat.enableHeader || arrayFormat.enableFooter)) {
            const parser = new captureServiceDependencies.DataParser();
            parser.setFormat(arrayFormat);
            const header = parser.headerBytes, footer = parser.footerBytes;
            const footerOffset = header.length + parser.channelsCount * parser.getTypeLength();
            const frameLength = footerOffset + footer.length + Number(parser.enableChecksum);
            arrayFraming = { header, footer, footerOffset, frameLength };
        }
        const framingChanged = JSON.stringify(this.rawArrayFraming ?? null) !== JSON.stringify(arrayFraming) ||
            (this.rawProtocolSignature ?? null) !== protocolSignature;
        const changes = new Map();
        if (previous !== seconds || framingChanged) for (const source of this.sources) {
            if (source.kind !== 'raw' || source.format.textBoundary !== 'idle' ||
                (previous === seconds && source.format.basicIdle)) continue;
            const format = { ...source.format, idleGapSeconds: seconds,
                arrayFraming: source.format.basicIdle ? null : arrayFraming,
                protocolFraming: source.format.basicIdle ? null : protocolFraming };
            const keep = !source.format.basicIdle && arrayFormat && (preserveArrayHistory || this.hasRetainedArrayCutover);
            const parser = keep ? this._newParser(format, this.history.endByte) : null;
            changes.set(source, { format, parser });
        }
        return () => {
            this.rawIdleGapSeconds = seconds;
            this.rawArrayFraming = arrayFraming;
            this.rawProtocolFraming = protocolFraming;
            this.rawProtocolSignature = protocolSignature;
            if (!changes.size) return Promise.resolve();
            const pending = [];
            this.sourceKeys.clear();
            for (const source of this.sources) {
                const change = changes.get(source);
                if (change) {
                    if (change.parser) {
                        // The persistent source retains both array formats for new follow-engine views.
                        source.key = this._sourceKey(change.format, source === this.baseSource, source.startByte);
                        pending.push(this._switchParser(source, change.format, change.parser));
                    } else {
                        source.key = this._sourceKey(change.format, rebuild);
                        source.format = change.format;
                        pending.push(this._restart(source, rebuild));
                    }
                }
                this.sourceKeys.set(source.key, source);
            }
            return Promise.all(pending);
        };
    }

    setMaxRawFrameBytes(bytes) {
        this._validateLimit(bytes);
        if (bytes === this.maxRawFrameBytes) return Promise.resolve();
        this.maxRawFrameBytes = bytes;
        const pending = [];
        this.sourceKeys.clear();
        for (const source of this.sources) {
            if (source.kind === 'raw') {
                const format = { ...source.format, maxRawFrameBytes: bytes };
                source.key = this._sourceKey(format, this.rebuildHistory);
                if (this.hasRetainedArrayCutover && this.dataEngine?.mode === 'Data_Array' &&
                    !format.basicIdle && format.textBoundary === 'idle' && !source.rebuilding) {
                    const parser = this._newParser(format, this.history.endByte);
                    source.key = this._sourceKey(format, source === this.baseSource, source.startByte);
                    pending.push(this._switchParser(source, format, parser));
                } else {
                    source.format = format;
                    pending.push(this._restart(source, this.rebuildHistory));
                }
            }
            this.sourceKeys.set(source.key, source);
        }
        return Promise.all(pending);
    }

    markStftBoundary(frames) {
        if (frames.rawMode || !frames.length) return;
        const first = frames.frameOrdinalAt?.(0);
        if (!Number.isSafeInteger(first)) return;
        const buffer = frames.raw ?? frames, end = first + frames.length;
        buffer.stftCuts = [...(buffer.stftCuts ?? []).filter(cut => cut > first && cut < end), end];
    }

    pause(paused = true, boundary, { retainAudio = false } = {}) {
        if (this.paused === Boolean(paused)) return;
        if (!paused) this.memory.blockedReason = '';
        this.endStream(boundary);
        const audio = this.dataEngine?.pcmSource;
        if (paused && retainAudio && audio) this.pausedAudio = { source: audio, blocks: [], count: 0, bytes: 0, gap: false };
        if (paused) for (const source of this.sources) {
            if (source !== this.pausedAudio?.source) this.markStftBoundary(source.frames);
        }
        this.paused = Boolean(paused);
        if (this.paused) return;
        for (const source of this.sources)
            if (!source.rebuilding) source.parser.resumeTimers?.();
        const pending = this.pausedAudio;
        this.pausedAudio = null;
        if (pending && pending.source === audio) {
            if (pending.gap) this.markStftBoundary(audio.frames);
            let changed = false;
            for (const { channels, timestamp, sampleRate, timing } of pending.blocks) {
                if (this.paused) break;
                if (this._appendAudio(audio, channels, timestamp, sampleRate, timing, false)) changed = true;
            }
            if (changed) this._safeNotify(this.onChange, audio);
        }
    }

    endStream(boundary = { timestamp: this.wallNow(), arrival: this.now() }) {
        if (this.disposed) return;
        this.finishHistoryHandoff();
        this.history.markBoundary(boundary);
        const stamp = { ...boundary, byteOffset: this.history.endByte };
        const engine = this.dataEngine;
        if (this.captureBackend && engine?.mode === 'Self_Defined_Frame' && !engine.rebuilding)
            this._queueBackend(engine.recordsSource, { stamp, control: (_parser, request, isCurrent) =>
                engine.endBackendStream(stamp, request, isCurrent) });
        else engine?.endStream(boundary);
        this.receiving = true;
        try {
            for (const source of this.sources) {
                if (source.rebuilding || source.engineManaged) continue;
                try {
                    if (this.captureBackend) {
                        this._queueBackend(source, { stamp, control: (parser, request, isCurrent) => {
                            source.sampleRate?.reset({ keepRate: true });
                            if (source.kind === 'raw') {
                                const mark = () => {
                                    if (isCurrent() && source.frames.length) source.frames.markStreamEnded(source.frames.length - 1);
                                };
                                const work = parser.length ?
                                    parser.finishBackendRawRecovery({ ...stamp, endStream: true }, request, isCurrent) : parser.flushPending();
                                if (work?.then) return work.then(mark);
                                mark();
                                return;
                            }
                            parser.flushPending();
                            parser.remoteFraming = false;
                            parser.remoteNextByte = undefined;
                        } });
                        continue;
                    }
                    source.parser.idleTimeout?.expireAt(boundary.arrival);
                    source.parser.flushPending();
                    source.sampleRate?.reset({ keepRate: true });
                    if (source.kind === 'raw' && source.frames.length) source.frames.markStreamEnded(source.frames.length - 1);
                } catch (error) { this._error(source, error); }
            }
            for (const entry of this.textStats.values()) if (!entry.rebuilding && entry.counter) {
                const live = this._backendTextCounter(entry);
                if (live) live.advance();
                else {
                    entry.counter.flush();
                    entry.counter.decoder = new captureServiceDependencies.TextCodec.TextCharacterCounter(entry.encoding).decoder;
                    this._publishStats(entry);
                }
            }
        } finally { this.receiving = false; }
        this.onStreamBoundary?.();
        this._prune();
        this._safeNotify(this.onChange, null);
    }

    appendTx(bytes, timestamp = this.wallNow()) {
        if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
        const frame = { bytes, timestamp, time: captureServiceDependencies.RawFrameParser.formatTime(timestamp),
            order: this.nextOrder++, kind: 'tx' };
        this.stats.txBytes += bytes.length;
        const reserve = this.txFrames.estimateAppendMemory(1, bytes.length);
        if (reserve > this.memory.limitBytes || !this.memory.enforce(reserve)) {
            this.memory.blockedReason = 'TX 已发送，但本条记录无法放入内存预算，未缓存本条记录；已安全暂停';
            this.pause(true);
            this._safeNotify(this.onMemoryPressure, { ...this.memoryUsage(), blocked: true });
            return { ...frame, stored: false };
        }
        this.txFrames.appendRaw(bytes, frame.time, frame.order, timestamp, { kind: 'tx' });
        this._safeNotify(this.onChange, null);
        this.memory.enforce();
        return frame;
    }

    _publishStats(entry) {
        entry.total = entry.counter.total;
        entry.failed = entry.counter.failed;
    }

    _backendTextCounter(entry) {
        if (!entry.liveCounter && captureServiceDependencies.supportsBackendTextCount(this.workerPool, entry.encoding)) {
            entry.liveCounter = captureServiceDependencies.continueBackendTextCount(this.history, entry.encoding, entry.counter,
                entry.endByte, this.workerPool, {
                    isCancelled: () => this.disposed || this.textStats.get(entry.key) !== entry,
                    onPin: pin => {
                        entry.pin = pin;
                        if (pin === null) this._prune();
                    },
                    onUpdate: endByte => {
                        entry.endByte = entry.pin = endByte;
                        this._publishStats(entry);
                        for (const source of entry.sources) this._safeNotify(this.onChange, source);
                    },
                    onError: error => this._error(entry.sources.values().next().value, error)
                });
        }
        return entry.liveCounter;
    }

    _dropTextStats(source) {
        for (const [key, entry] of this.textStats) {
            entry.sources.delete(source);
            if (!entry.sources.size) {
                entry.liveCounter?.dispose();
                this.textStats.delete(key);
            }
        }
    }

    getTextStats(source, encoding = 'utf-8') {
        const { TextCharacterCounter, normalizeTextEncoding } = captureServiceDependencies.TextCodec;
        encoding = normalizeTextEncoding(encoding);
        const start = Math.max(source.startByte, this.history.startByte);
        const key = `${this.epoch}:${source.startByte}:${encoding}`;
        if (this.textStats.has(key)) {
            const entry = this.textStats.get(key);
            entry.sources.add(source);
            return entry;
        }
        const epoch = this.epoch, end = this.history.endByte;
        const entry = { key, total: 0, failed: 0, rebuilding: true, encoding, endByte: end, pin: start,
            counter: null, ready: null, sources: new Set([source]) };
        this.textStats.set(key, entry);
        const cancelled = () => this.disposed || epoch !== this.epoch || this.textStats.get(key) !== entry;
        entry.ready = (async () => {
            try {
                const usesBackend = captureServiceDependencies.supportsBackendTextCount(this.workerPool, encoding);
                const pool = usesBackend || end - start >= 524288 ? this.workerPool : null;
                const counter = await captureServiceDependencies.countCaptureText(this.history, encoding, pool,
                    { startByte: start, endByte: end, flushPending: false, isCancelled: cancelled });
                if (!counter || cancelled()) return entry;
                entry.counter = counter;
                const live = this._backendTextCounter(entry);
                if (live) {
                    entry.rebuilding = false;
                    this._publishStats(entry);
                    await live.advance(true);
                    if (!cancelled()) this._safeNotify(this.onChange, source);
                    return entry;
                }
                for (const span of this.history.readRange(end, this.history.endByte)) {
                    counter.write(span.bytes);
                    if (span.streamEnded) { counter.flush(); counter.decoder = new TextCharacterCounter(encoding).decoder; }
                }
                entry.endByte = this.history.endByte;
                entry.pin = null; entry.rebuilding = false;
                this._publishStats(entry);
                this._prune();
                this._safeNotify(this.onChange, source);
            } catch (error) {
                if (!cancelled()) { entry.pin = null; entry.rebuilding = false; this._error(source, error); }
            }
            return entry;
        })();
        return entry;
    }

    _prune() {
        let earliest = this.history.endByte;
        for (const source of this.sources) {
            if (source.pin !== null) earliest = Math.min(earliest, source.pin);
            if (source.frames.length) earliest = Math.min(earliest, source.frames.rawByteOffsetAt(0));
            const parser = source.parser;
            if (source.kind === 'raw' && parser.length) earliest = Math.min(earliest, parser.frameMetadata.byteOffset);
            if (source.kind === 'numeric' && parser.writeOffset > parser.readOffset)
                earliest = Math.min(earliest, parser.bufferBaseByte + parser.readOffset);
            if (source.kind === 'protocol' && parser.length)
                earliest = Math.min(earliest, parser.nextByte - parser.length);
        }
        for (const entry of this.textStats.values()) if (entry.pin !== null) earliest = Math.min(earliest, entry.pin);
        for (const [source, lane] of this.backendLanes) {
            if (!lane.isCurrent()) { this.backendLanes.delete(source); continue; }
            const byteOffset = lane.items[lane.next]?.stamp?.byteOffset;
            if (Number.isSafeInteger(byteOffset)) earliest = Math.min(earliest, byteOffset);
        }
        this.history.pruneBefore(earliest);
    }

    clear() {
        this.epoch++;
        this.backendLanes.clear();
        this.pausedAudio = null;
        this.lastAudioPosition = null;
        this.historyHandoff = null;
        this.onStreamBoundary?.();
        this.arrayCutoverByte = undefined;
        this.history.clear();
        for (const entry of this.textStats.values()) entry.liveCounter?.dispose();
        this.textStats.clear();
        this.txFrames.clear();
        this.stats.rxBytes = 0; this.stats.txBytes = 0;
        this.sourceKeys.clear();
        if (this.ownsWorkerPool) this.workerPool.clearFftCache?.();
        this.memory.reset();
        this.dataEngine?.clear();
        for (const source of this.sources) {
            if (source.engineManaged) continue;
            source.key = source.kind === 'numeric' ? 'numeric' : this._sourceKey(source.format, true);
            this.sourceKeys.set(source.key, source);
            this._restart(source, false);
        }
        this._safeNotify(this.onChange, null);
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true; this.epoch++;
        this.backendLanes.clear();
        this.pausedAudio = null;
        this.lastAudioPosition = null;
        this.dataEngine?.dispose();
        for (const source of this.sources) {
            source.generation++; source.parser.reset(); source.frames.dispose?.(); source.frames.clear();
            source.replayStorage = null; source.errors.length = 0; source.errorBytes = 0;
        }
        this.history.clear(); this.txFrames.clear();
        for (const entry of this.textStats.values()) entry.liveCounter?.dispose();
        this.sources.clear(); this.sourceKeys.clear(); this.textStats.clear();
        if (this.ownsWorkerPool) this.workerPool.dispose();
    }
}

if (typeof module !== 'undefined') module.exports = { CaptureService };
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.CaptureService = CaptureService;
