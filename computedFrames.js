/** Shared numeric read view. Extra columns never duplicate original bytes or samples. */
const computedChannelApi = typeof module !== 'undefined' ? require('./channelOperations') : globalThis.SerialPlotter;
const COMPUTED_CHUNK_SIZE = 4096;
let computedBackendSequence = 0;

class ComputedFrames {
    constructor(raw, definitions = [], options = {}) {
        this.raw = raw; this.chunkSize = raw.chunkSize ?? COMPUTED_CHUNK_SIZE; this.definitions = definitions.map(value => ({ ...value }));
        this.channelNames = options.names ?? [];
        this.engine = new computedChannelApi.ChannelOperations(raw.channelCount, definitions,
            { names: this.channelNames, symbolVersion: options.symbolVersion });
        this.definitions = this.engine.definitions;
        this.columns = new Map(); this.revision = 0; this.serial = raw.length; this.generation = 0;
        this.rebuilding = false; this.progress = null; this.pendingAffected = new Set(); this.storageRevision = 0;
        this.yieldTimers = new Map();
        this.yieldControl = options.yieldControl ?? (() => new Promise(resolve => {
            const id = setTimeout(() => { this.yieldTimers.delete(id); resolve(); }, 0);
            this.yieldTimers.set(id, resolve);
        }));
        this.onProgress = options.onProgress ?? (() => {}); this.onChange = options.onChange ?? (() => {});
        this.backend = options.backend;
        this._values = raw.values;
        return new Proxy(this, {
            get: (target, key) => {
                if (key in target) { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
                const value = raw[key]; return typeof value === 'function' ? value.bind(raw) : value;
            }
        });
    }
    get channelCount() { return this.engine.channelCount; }
    get rawChannelCount() { return this.raw.channelCount; }
    get version() { return this.raw.version + this.revision; }
    get values() { return this._values; }
    get length() { return this.raw.length; }
    get capacity() { return this.raw.capacity; }
    get estimatedMemoryBytes() {
        let bytes = this.raw.estimatedMemoryBytes + this.engine.requiredMemoryBytes;
        if (this.replayEngine) bytes += this.replayEngine.requiredMemoryBytes;
        for (const columns of new Set([this.columns, this.replayColumns])) if (columns)
            for (const chunks of columns.values()) for (const chunk of chunks) if (chunk) bytes += chunk.byteLength;
        return bytes;
    }
    discardOldest(count) {
        const removed = this.raw.discardOldest(count);
        if (!removed) return 0;
        for (const chunks of this.columns.values()) for (let i = 0; i < chunks.length; i++)
            if (!this.raw.frames[i]) delete chunks[i];
        this._values = [...this.raw.values, this.columns];
        this.revision++;
        return removed;
    }
    estimateAppendMemory(count, byteLength, frameLength, activeChannels, probe) {
        let bytes = this.raw.estimateAppendMemory(count, byteLength, frameLength, activeChannels, probe);
        count = Math.min(this.capacity, Math.max(1, Math.ceil(count)));
        const start = (this.raw.head + this.length) % this.raw.storageCapacity;
        for (let offset = 0; offset < count;) {
            const slot = (start + offset) % this.raw.storageCapacity, chunk = Math.floor(slot / this.chunkSize);
            for (const definition of this.definitions) if (definition.type === 'formula' && !this.columns.get(definition.number)?.[chunk])
                bytes += this.chunkSize * 8;
            offset += Math.min(count - offset, this.chunkSize - slot % this.chunkSize, this.raw.storageCapacity - slot);
        }
        return bytes;
    }
    _cancelYields() {
        for (const [id, resolve] of this.yieldTimers) { clearTimeout(id); resolve(); }
        this.yieldTimers.clear();
    }
    _slot(index) { return (this.raw.head + index) % this.raw.storageCapacity; }
    _write(columns, number, slot, value) {
        let chunks = columns.get(number);
        if (!chunks) { chunks = []; columns.set(number, chunks); }
        const chunk = Math.floor(slot / this.chunkSize);
        chunks[chunk] ??= new Float64Array(this.chunkSize).fill(NaN);
        chunks[chunk][slot % this.chunkSize] = value;
    }
    getValue(channel, index) {
        if (index < 0 || index >= this.raw.length || channel < 0 || channel >= this.channelCount) return NaN;
        if (channel < this.raw.channelCount) return this.raw.getValue(channel, index);
        if (this.backendState && this.serial - this.length + index >= this.backendState.visibleNext) return NaN;
        const slot = this._slot(index);
        return this.columns.get(channel + 1)?.[Math.floor(slot / this.chunkSize)]?.[slot % this.chunkSize] ?? NaN;
    }
    copyChannel(channel, start = 0, end = this.length) {
        if (channel < this.raw.channelCount) return this.raw.copyChannel(channel, start, end);
        const first = Math.max(0, Math.min(this.length, Math.floor(start)));
        const last = Math.max(first, Math.min(this.length, Math.floor(end)));
        const result = new Float64Array(last - first).fill(NaN);
        const ready = this.backendState ? Math.min(last, this.backendState.visibleNext - (this.serial - this.length)) : last;
        const chunks = this.columns.get(channel + 1);
        for (let offset = 0; offset < ready - first;) {
            const slot = this._slot(first + offset), within = slot % this.chunkSize;
            const count = Math.min(ready - first - offset, this.chunkSize - within, this.raw.storageCapacity - slot);
            const chunk = chunks?.[Math.floor(slot / this.chunkSize)];
            if (chunk) result.set(chunk.subarray(within, within + count), offset);
            else result.fill(NaN, offset, offset + count);
            offset += count;
        }
        return result;
    }
    forEachFinitePair(xChannel, yChannel, start, end, emit) {
        const chunks = channel => channel < this.rawChannelCount ? this.raw.values[channel] : this.columns.get(channel + 1);
        const ready = this.backendState && Math.max(xChannel, yChannel) >= this.rawChannelCount
            ? Math.min(end, this.backendState.visibleNext - (this.serial - this.length)) : end;
        if (ready > start) this.raw.forEachFinitePairInColumns(chunks(xChannel), chunks(yChannel), start, ready, emit);
    }
    channelSlice(channel, start = 0, end = this.length) {
        const values = [];
        for (let i = Math.max(0, start); i < Math.min(end, this.length); i++) values.push(this.getValue(channel, i));
        return values;
    }
    isSignal(channel) { return channel < (this.rawSignalCount ?? this.raw.channelCount) || this.engine.entries.get(channel + 1)?.definition.type === 'formula'; }
    formulaBackend() {
        const backend = this.backend?.();
        return backend?.session && backend.supportsAnalysis({ kind: 'workspace-sync' }) ? backend : null;
    }
    waveletFormulaRange(channel) {
        const state = this.backendState;
        if (channel < this.rawChannelCount || !state || this.backendEdit || state.session !== state.backend.session) return null;
        const first = this.serial - this.length;
        return { key: state.key, token: String(state.revision), offset: first - this.raw.frameOrdinalAt(0),
            ready: Math.max(0, state.visibleNext - first) };
    }
    getBackendState(backend) {
        if (this.backendState?.session === backend.session) return this.backendState;
        return this.backendState = { key: 'computed-' + ++computedBackendSequence, session: backend.session,
            revision: 0, next: this.serial - this.length, visibleNext: this.serial, backend };
    }
    scheduleBackendFormulas(backend) {
        const state = this.getBackendState(backend);
        if (backend.state !== 'bound' || state.timer || state.pending || this.backendEdit) return;
        state.timer = setTimeout(() => {
            state.timer = null;
            void this.flushBackendFormulas().catch(error => {
                if (state.backend.state === 'bound') this.onBackendError?.(error);
            });
        }, 0);
    }
    flushBackendFormulas(through = this.serial) {
        const backend = this.formulaBackend();
        if (backend?.state !== 'bound') return Promise.resolve();
        const state = this.getBackendState(backend);
        if (state.timer) { clearTimeout(state.timer); state.timer = null; }
        if (state.pending) return state.pending.then(() =>
            this.backendState === state && state.next < through ? this.flushBackendFormulas(through) : undefined);
        const done = this._drainBackendFormulas(state, through);
        state.pending = done.finally(() => {
            state.pending = null;
            if (this.backendState === state && state.next < this.serial && !this.backendEdit && !state.failed)
                this.scheduleBackendFormulas(backend);
        });
        return state.pending;
    }
    async _drainBackendFormulas(state, through) {
        state.failed = false;
        let reset = false;
        while (this.backendState === state && (state.next < through || !state.initialized)) {
            const floor = this.serial - this.length, first = Math.max(floor, state.next);
            const size = Math.max(1, Math.floor(131072 / Math.max(1, this.rawChannelCount, this.definitions.length)));
            const end = Math.min(through, first + size);
            const columns = Array.from({ length: this.rawChannelCount }, (_, channel) =>
                this.raw.copyChannel(channel, first - floor, end - floor));
            let result;
            try { result = await state.backend.runAnalysis(this._backendTask(state, 'computed', first, { columns })); }
            catch (error) {
                if (error.code === 'backend-kernel-reset' && !reset) {
                    reset = true;
                    state.next = this.serial - this.length;
                    state.revision++;
                    state.initialized = false;
                    continue;
                }
                state.failed = true;
                throw error;
            }
            if (this.backendState !== state || state.session !== state.backend.session) return;
            this._applyBackendColumns(result);
            state.next = result.through;
            state.initialized = true;
        }
    }
    _backendTask(state, operation, first, fields = {}) {
        return { kind: 'workspace-sync', operation, key: state.key, revision: state.revision, first,
            capacity: this.capacity, keepFrom: this.serial - this.length, rawChannels: this.rawChannelCount,
            names: this.channelNames, definitions: this.definitions, knownState: state.initialized, ...fields };
    }
    _writeBackendColumns(result, columns) {
        const floor = this.serial - this.length;
        for (const [number, values] of result.columns) {
            for (let i = Math.max(0, floor - result.first); i < values.length && result.first + i < this.serial; i++)
                this._write(columns, number, this._slot(result.first + i - floor), values[i]);
        }
    }
    _applyBackendColumns(result) {
        this._writeBackendColumns(result, this.columns);
        this._announceBackendColumns(result.through);
    }
    _announceBackendColumns(through) {
        const state = this.backendState;
        state.visibleNext = Math.max(state.visibleNext, through);
        this._values = [...this.raw.values, this.columns]; this.revision++;
        this.onChange();
    }
    _forgetBackendFormulas() {
        const state = this.backendState;
        if (!state) return;
        this.backendState = null;
        if (state.timer) clearTimeout(state.timer);
        if (state.session === state.backend.session && state.backend.state === 'bound')
            void Promise.resolve(state.pending).catch(() => {}).then(() =>
                state.backend.runAnalysis(this._backendTask(state, 'computed-dispose', state.next))).catch(() => {});
    }
    _resumeLocalFormulas() {
        if (!this.backendState) return;
        this._forgetBackendFormulas();
        if (!this.definitions.some(definition => definition.type === 'formula')) return;
        this.engine = new computedChannelApi.ChannelOperations(this.rawChannelCount, this.definitions,
            { names: this.channelNames, symbolVersion: 2 });
        const values = new Float64Array(this.rawChannelCount);
        for (let row = 0; row < this.length; row++) {
            for (let channel = 0; channel < values.length; channel++) values[channel] = this.raw.getValue(channel, row);
            this.engine.push(values);
        }
    }
    _updateBackendDefinitions(backend, next, options) {
        if (backend.state !== 'bound') throw new Error('本地后端未在线，无法修改来源运算通道');
        const state = this.getBackendState(backend), through = this.serial;
        const generation = ++this.generation;
        this._cancelYields();
        this.rebuilding = Boolean(options.rebuild && this.length);
        this.progress = this.rebuilding ? { processedBytes: 0, totalBytes: this.length } : null;
        this.onProgress();
        const edit = (this.backendEdit ?? Promise.resolve()).catch(() => {}).then(async () => {
            await this.flushBackendFormulas(through);
            if (this.backendState !== state || generation !== this.generation) return;
            let result = await backend.runAnalysis(this._backendTask(state, 'computed-definitions', state.next, {
                nextDefinitions: next.definitions, nextRawChannels: options.rawChannelCount,
                options: { rebuild: options.rebuild, reapply: options.reapply, all: options.all,
                    numberMap: options.numberMap && [...options.numberMap], symbolVersion: options.symbolVersion }
            }));
            const columns = new Map();
            let storage = this.storageRevision;
            for (;;) {
                if (this.backendState !== state || generation !== this.generation) return;
                if (storage !== this.storageRevision) {
                    storage = this.storageRevision;
                    columns.clear();
                    result = await backend.runAnalysis(this._backendTask(state, 'computed-read', this.serial - this.length));
                    continue;
                }
                this._writeBackendColumns(result, columns);
                if (result.through >= result.next) break;
                result = await backend.runAnalysis(this._backendTask(state, 'computed-read', result.through));
            }
            this.raw.setChannelCount(options.rawChannelCount, { preserve: true });
            this.chunkSize = this.raw.chunkSize ?? COMPUTED_CHUNK_SIZE;
            this.engine = next;
            this.definitions = next.definitions;
            this.columns = columns;
            this.rebuilding = false;
            this.progress = null;
            this._announceBackendColumns(result.through);
            this.onProgress();
        });
        const pending = edit.finally(() => {
            if (this.backendEdit !== pending) return;
            this.backendEdit = null;
            if (generation === this.generation && this.rebuilding) {
                this.rebuilding = false; this.progress = null; this.onProgress();
            }
            if (this.backendState === state && state.next < this.serial) this.scheduleBackendFormulas(backend);
        });
        this.backendEdit = pending;
        return pending;
    }
    appendAudio(channels, timestamp, stepMs, order, timestamps, probe) {
        const count = channels[0].length;
        const backend = this.formulaBackend();
        if (backend && this.definitions.some(definition => definition.type === 'formula')) {
            this.getBackendState(backend);
            this.raw.appendAudio(channels, timestamp, stepMs, order, timestamps, probe);
            this.serial += count;
            this.scheduleBackendFormulas(backend);
            return;
        }
        if (!backend) this._resumeLocalFormulas();
        if (!this.definitions.some(definition => definition.type === 'formula')) {
            this.raw.appendAudio(channels, timestamp, stepMs, order, timestamps, probe);
            this.serial += count;
            return;
        }
        const samples = new Float64Array(this.rawChannelCount).fill(NaN), bytes = new Uint8Array(0);
        for (let i = 0; i < count; i++) {
            for (let c = 0; c < channels.length; c++) samples[c] = channels[c][i];
            const probeMetadata = probe?.gap ? probe : probe ? { ...probe, first: probe.first + i,
                deviceTicks: probe.deviceTicks?.subarray(i, i + 1),
                timing: { ...probe.timing, deviceFirst: (probe.timing?.deviceFirst ?? NaN) + i } } : undefined;
            this.append(samples, bytes, '', order + i, timestamps?.[i] ?? timestamp + i * stepMs, { probeMetadata });
        }
    }
    append(samples, ...metadata) {
        const backend = this.formulaBackend();
        if (!backend) this._resumeLocalFormulas();
        if (backend && this.definitions.some(definition => definition.type === 'formula')) this.getBackendState(backend);
        this.raw.append(samples, ...metadata); this.serial++;
        if (!this.definitions.some(definition => definition.type === 'formula')) return;
        if (backend) { this.scheduleBackendFormulas(backend); return; }
        const values = this.engine.push(samples), slot = this._slot(this.length - 1);
        for (const definition of this.definitions) if (definition.type === 'formula')
            this._write(this.columns, definition.number, slot, values[definition.number - 1]);
    }
    _affected(next) {
        const changed = new Set(), previous = new Map(this.definitions.map(value => [value.number, value]));
        for (const entry of next.definitions) {
            const old = previous.get(entry.number);
            if (!old || entry.type !== old.type || entry.expression !== old.expression || entry.initial !== old.initial)
                changed.add(entry.number);
        }
        for (const number of previous.keys()) if (!next.entries.has(number)) changed.add(number);
        return this._expandAffected(next, changed);
    }
    _expandAffected(next, affected) {
        const outgoing = new Map();
        for (const [number, entry] of next.entries) for (const dependency of entry.dependencies) {
            if (!outgoing.has(dependency)) outgoing.set(dependency, []);
            outgoing.get(dependency).push(number);
        }
        const queue = [...affected];
        for (let index = 0; index < queue.length; index++) for (const number of outgoing.get(queue[index]) ?? [])
            if (!affected.has(number)) { affected.add(number); queue.push(number); }
        return affected;
    }
    updateDefinitions(definitions, { rebuild = true, all = false, reapply = [], numberMap = null,
        rawChannelCount = this.raw.channelCount, symbolVersion = 2, preparedEngine = null } = {}) {
        this.chunkSize = this.raw.chunkSize ?? COMPUTED_CHUNK_SIZE;
        const next = preparedEngine ?? new computedChannelApi.ChannelOperations(rawChannelCount, definitions, { names: this.channelNames, symbolVersion });
        const backend = this.formulaBackend();
        if (backend && (next.definitions.some(value => value.type === 'formula') || this.definitions.some(value => value.type === 'formula')))
            return this._updateBackendDefinitions(backend, next, { rebuild, all, reapply, numberMap, rawChannelCount, symbolVersion });
        if (!backend) this._resumeLocalFormulas();
        definitions = next.definitions;
        this.raw.setChannelCount(rawChannelCount, { preserve: true });
        if (numberMap) {
            next.adoptRenumbered(this.engine, numberMap);
            this.columns = new Map([...this.columns].filter(([number]) => numberMap.has(number))
                .map(([number, column]) => [numberMap.get(number), column]));
            this.pendingAffected = new Set([...this.pendingAffected].filter(number => numberMap.has(number))
                .map(number => numberMap.get(number)));
            rebuild = this.rebuilding;
            reapply = [...this.pendingAffected];
            this.engine = next; this.definitions = next.definitions;
        }
        const affected = all ? new Set([...next.entries.keys()]) : this._affected(next);
        // Applying an unchanged expression can explicitly rebuild future-only edits in retained history.
        if (rebuild) for (const number of reapply) if (next.entries.has(number)) affected.add(number);
        if (rebuild && this.rebuilding) for (const number of this.pendingAffected) affected.add(number);
        this._expandAffected(next, affected);
        next.adoptUnchanged(this.engine, affected);
        // Explicit lookbacks refer to retained samples even when a new expression is introduced.
        for (const [number, history] of next.history) if (history !== this.engine.history.get(number)) {
            for (let index = Math.max(0, this.length - history.size); index < this.length; index++)
                history.push(this.getValue(number - 1, index));
        }
        this.engine = next; this.definitions = next.definitions;
        for (const number of this.columns.keys()) if (!next.entries.has(number)) this.columns.delete(number);
        const generation = ++this.generation;
        this._cancelYields();
        this.replayColumns = null;
        this.replayEngine = null;
        this.revision++; this._values = [...this.raw.values, this.columns];
        this.rebuilding = rebuild && affected.size > 0 && this.length > 0;
        this.pendingAffected = this.rebuilding ? affected : new Set();
        this.progress = this.rebuilding ? { processedBytes: 0, totalBytes: this.length } : null;
        this.onChange(); this.onProgress();
        if (!this.rebuilding) return Promise.resolve();
        const cancelled = () => generation !== this.generation;
        return (async () => {
            let worker = new computedChannelApi.ChannelOperations(this.raw.channelCount, definitions, { names: this.channelNames, symbolVersion: 2 });
            this.replayEngine = worker;
            let columns = new Map(), cursor = this.serial - this.length, storageRevision = this.storageRevision;
            this.replayColumns = columns;
            const unchanged = [...worker.entries].filter(([number, entry]) => entry.ast && !affected.has(number)).map(([number]) => number);
            const overrides = new Map();
            await this.yieldControl();
            while (!cancelled() && cursor < this.serial) {
                const first = this.serial - this.length;
                if (cursor < first || storageRevision !== this.storageRevision) {
                    worker = new computedChannelApi.ChannelOperations(this.raw.channelCount, definitions, { names: this.channelNames, symbolVersion: 2 });
                    this.replayEngine = worker;
                    columns = new Map(); cursor = first; storageRevision = this.storageRevision;
                    this.replayColumns = columns;
                }
                const stop = Math.min(this.serial, cursor + 512);
                const deadline = performance.now() + 8;
                for (; cursor < stop; cursor++) {
                    const index = cursor - (this.serial - this.length);
                    const samples = Array.from({ length: this.raw.channelCount }, (_, c) => this.raw.getValue(c, index));
                    for (const number of unchanged) overrides.set(number, this.getValue(number - 1, index));
                    const values = worker.push(samples, overrides), slot = this._slot(index);
                    for (const number of affected) if (worker.entries.get(number)?.ast)
                        this._write(columns, number, slot, values[number - 1]);
                    if (performance.now() >= deadline) { cursor++; break; }
                }
                this.progress = { processedBytes: Math.min(this.length, worker.sample), totalBytes: this.length };
                this.onProgress();
                if (cursor < this.serial) await this.yieldControl();
            }
            if (cancelled()) return;
            worker.adoptUnchanged(this.engine, affected);
            this.engine = worker;
            for (const number of affected) if (worker.entries.has(number)) {
                if (columns.has(number)) this.columns.set(number, columns.get(number));
                else this.columns.delete(number);
            }
            this.rebuilding = false; this.progress = null; this.pendingAffected.clear(); this.revision++;
            this.replayColumns = null;
            this.replayEngine = null;
            this._values = [...this.raw.values, this.columns]; this.onChange(); this.onProgress();
        })().catch(error => {
            if (!cancelled()) {
                this.replayColumns = null;
                this.replayEngine = null;
                this.rebuilding = false; this.progress = null; this.pendingAffected.clear();
                this.onChange(); this.onProgress();
            }
            throw error;
        });
    }
    resize(capacity) {
        if (capacity === this.raw.capacity) return;
        this.storageRevision++;
        if (capacity <= this.raw.storageCapacity && capacity >= this.raw.storageCapacity / 4) this.raw.resize(capacity);
        else {
            const count = Math.min(this.length, capacity), first = this.length - count, columns = new Map();
            for (const number of this.columns.keys()) for (let index = 0; index < count; index++)
                this._write(columns, number, index, this.getValue(number - 1, first + index));
            this.raw.resize(capacity); this.columns = columns;
        }
        this._values = [...this.raw.values, this.columns]; this.revision++;
        this.onProgress();
    }
    clear() {
        this._forgetBackendFormulas();
        this._cancelYields();
        this.generation++; this.rebuilding = false; this.progress = null; this.raw.clear(); this.columns.clear();
        this.replayColumns = null;
        this.replayEngine = null;
        this.engine = new computedChannelApi.ChannelOperations(this.raw.channelCount, this.definitions, { names: this.channelNames, symbolVersion: 2 });
        this.serial = 0; this._values = [...this.raw.values, this.columns]; this.revision++; this.onProgress();
    }
    setChannelCount(count) {
        // Validate global channel numbering before changing any stored raw data.
        new computedChannelApi.ChannelOperations(count, this.definitions, { names: this.channelNames, symbolVersion: 2 });
        this.raw.setChannelCount(count); this.clear();
    }
    resetFormat(count, definitions, { symbolVersion } = {}) {
        this._forgetBackendFormulas();
        const engine = new computedChannelApi.ChannelOperations(count, definitions, { names: this.channelNames, symbolVersion });
        this.generation++; this._cancelYields(); this.raw.clear(); this.raw.setChannelCount(count);
        this.chunkSize = this.raw.chunkSize ?? COMPUTED_CHUNK_SIZE;
        this.replayColumns = null;
        this.replayEngine = null;
        this.engine = engine; this.definitions = engine.definitions; this.columns.clear(); this.serial = 0;
        this.rebuilding = false; this.progress = null; this.revision++; this._values = [...this.raw.values, this.columns];
    }
    replaceFrom(other) {
        this._forgetBackendFormulas();
        this.generation++; this._cancelYields(); this.raw.replaceFrom(other.raw ?? other); this.serial = this.length; this.columns.clear();
        this.chunkSize = this.raw.chunkSize ?? COMPUTED_CHUNK_SIZE;
        this.replayColumns = null;
        this.replayEngine = null;
        this.engine = new computedChannelApi.ChannelOperations(this.raw.channelCount, this.definitions, { names: this.channelNames, symbolVersion: 2 });
        this._values = [...this.raw.values, this.columns]; this.revision++;
        return this.updateDefinitions(this.definitions, { rebuild: true, all: true });
    }
    dispose() {
        this._forgetBackendFormulas();
        this.generation++; this._cancelYields(); this.rebuilding = false; this.columns.clear();
        this.replayColumns = null; this.replayEngine = null; this.raw.clear(); this._values = this.raw.values;
    }
}

globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.ComputedFrames = ComputedFrames;
if (typeof module !== 'undefined') module.exports = { ComputedFrames };
