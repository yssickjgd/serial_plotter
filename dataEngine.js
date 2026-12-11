/** One applied interpretation owns all numeric outputs; widgets only subscribe. */
(function(root) {
    const api = () => typeof module !== 'undefined' ? { ...require('./frameBuffer'), ...require('./computedFrames'),
        ...require('./channelOperations'), ...require('./engineFrames'), ...require('./configValidation'),
        ...require('./frameIdleTimeout'), ...require('./sampleRate'), ...require('./rawFrameParser'), ...require('./workspaceProjection'),
        protocolRecordIsSuccessful: require('./protocolRecords').protocolRecordIsSuccessful,
        Protocol: require('./protocolEngine').Protocol } : root.SerialPlotter;
    const ARRAY_FIELDS = ['dataType', 'endianness', 'channelsCount', 'enableHeader', 'headerHex', 'enableFooter', 'footerHex', 'enableChecksum'];
    const MODES = ['Raw_Data', 'Data_Array', 'Self_Defined_Frame'];
    let protocolReplaySequence = 0;
    const clone = value => JSON.parse(JSON.stringify(value));
    function protocolWireSignature(schema) {
        const normalize = (value, key = '', kind = '') => {
            if (Array.isArray(value)) {
                const items = value.map(item => normalize(item, '', key === 'messages' ? 'message' : ''));
                return ['messages', 'branches'].includes(key) ? items.sort((a, b) => String(a.id).localeCompare(String(b.id))) : items;
            }
            if (!value || typeof value !== 'object') return value;
            const result = {};
            for (const name of Object.keys(value).sort()) {
                if (['label', 'description', 'editorState', 'samples'].includes(name) || name === 'name' && (kind === 'message' || value === schema)) continue;
                result[name] = normalize(value[name], name);
            }
            return result;
        };
        return JSON.stringify(normalize(schema));
    }
    const escapePath = part => part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const mappingPathPattern = example => new RegExp('^' + escapePath(example).replaceAll('\\[0\\]', '\\[\\d+\\]') + '$');
    const displayPathPattern = example => new RegExp('^' + example.split(/(?<!\\)(\[0\])/)
        .map((part, index) => index % 2 ? '\\[\\d+\\]' : escapePath(part)).join('') + '$');
    function visitMappingFields(fields, emit, prefix, messageId, indexDepth = 0, display) {
        for (const field of fields) {
            const repeated = field.count !== undefined || field.until === 'end' || ['repeat', 'tlv'].includes(field.type);
            const part = field.name + (repeated ? '[0]' : '');
            const example = field.inline ? prefix.slice(0, -1) : prefix + part;
            const depth = indexDepth + Number(repeated);
            const childPath = field.inline ? prefix : example + '.';
            const displayParts = display && [...display.parts, display.model.displayFieldPart(field)];
            const displayChild = display && { ...display, parts: displayParts };
            const add = (leaf, bit) => {
                const parts = display && (bit ? [...displayParts, bit] : displayParts);
                emit({ field: leaf, example: bit ? example + '.' + bit : example,
                    displayPath: parts?.join('.'), displayParts: parts, depth, messageId });
            };
            if (['struct', 'repeat', 'tlv'].includes(field.type))
                visitMappingFields(field.fields ?? field.headerFields ?? [], emit, childPath, messageId, depth, displayChild);
            for (const branch of field.branches ?? []) {
                const displayBranch = display && { ...display, parts: [...displayParts, display.model.displayBranchPart(branch)] };
                visitMappingFields(branch.fields, emit, childPath, branch.legacyMessage ? branch.id : messageId, depth, displayBranch);
            }
            if (!['struct', 'repeat', 'tlv', 'choice'].includes(field.type)) add(field);
            for (const bit of field.bits ?? []) add(bit.type === undefined ? { ...bit, type: 'uint' } : bit, bit.name);
        }
    }
    function protocolMappingFields(compiled, messageId) {
        const message = compiled.messageById.get(messageId);
        if (!message) return [];
        const candidates = [], add = candidate => candidates.push({ ...candidate, path: mappingPathPattern(candidate.example) });
        const chain = [];
        for (let current = message.frameAlias ? compiled.rootMessages[0] : message; current; current = current.parent) chain.unshift(current);
        let prefix = '';
        for (const current of chain) {
            visitMappingFields(current.fields, add, prefix, current.id);
            if (current.dispatch) prefix += (current.dispatch.name || 'content') + '.';
        }
        visitMappingFields(compiled.headerFields, add, 'header.', message.id);
        return candidates;
    }
    function protocolMappingCatalog(compiled) {
        const { ProtocolModel: model } = typeof module !== 'undefined' ? require('./protocolModel') : root.SerialPlotter;
        const candidates = [], counts = new Map(), add = candidate => {
            if (!isProtocolMappingField(candidate.field)) return;
            const { displayPath, example } = candidate;
            counts.set(displayPath, (counts.get(displayPath) ?? 0) + 1);
            candidates.push({ ...candidate, path: mappingPathPattern(example), displayPattern: displayPathPattern(displayPath) });
        };
        const visit = (message, prefix = '', ownerPath = ['payload']) => {
            const parts = compiled.unified ? [] : [...ownerPath, model.displayBranchPart({ label: message.name, id: message.id })];
            visitMappingFields(message.fields, add, prefix, message.id, 0, { model, parts });
            if (!message.parent) visitMappingFields(compiled.headerFields, add, 'header.', message.id, 0, { model, parts: ['header'] });
            if (message.dispatch) {
                const content = message.dispatch.name || 'content';
                for (const child of message.dispatch.messages)
                    visit(child, prefix + content + '.', [...parts, content, 'subcommands']);
            }
        };
        for (const message of compiled.rootMessages) visit(message);
        return candidates.map(candidate => ({
            ...candidate, qualifier: counts.get(candidate.displayPath) > 1 ? candidate.field.id + ' · ' + candidate.messageId : ''
        }));
    }
    function isProtocolMappingField(field) {
        return Boolean(field && /^(?:u?int(?:8|16|32|64)?|float(?:32|64)|bool|enum|bitfield|checksum)$/.test(field.type));
    }
    function mappingField(compiled, mapping) {
        const mappedDepth = (mapping.path?.match(/\[\d+\]/g) ?? []).length;
        return protocolMappingFields(compiled, mapping.messageId)
            .find(({ field, path, depth }) => mapping.fieldId ? field.id === mapping.fieldId && depth === mappedDepth : path.test(mapping.path))?.field ?? null;
    }
    function changedMappingChannels(previous, next) {
        const key = mapping => JSON.stringify([mapping.messageId, mapping.channel]);
        const active = config => config.mappings.filter(mapping => mapping.protocolId === config.protocolId);
        const before = new Map(active(previous).map(mapping => [key(mapping), mapping]));
        const changed = new Set();
        for (const mapping of active(next)) {
            const id = key(mapping), old = before.get(id);
            if (!old || old.fieldId !== mapping.fieldId || old.path !== mapping.path) changed.add(mapping.channel);
            before.delete(id);
        }
        for (const mapping of before.values()) changed.add(mapping.channel);
        return [...changed];
    }
    function normalizeDataEngine(input, globals = {}) {
        const defaults = { dataType: 'float32', endianness: 'little', channelsCount: '1', enableHeader: false,
            headerHex: 'AB', enableFooter: true, footerHex: '00 00 80 7F', enableChecksum: false };
        if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new Error('数据引擎配置无效');
        input = (typeof module !== 'undefined' ? require('./configSymbols') : root.SerialPlotter).migrateEngineSymbols(input).settings;
        const s = { mode: 'Data_Array', array: Object.fromEntries(ARRAY_FIELDS.map(key => [key, globals[key] ?? defaults[key]])),
            protocols: [], protocolId: null, mappings: [], synchronization: { sampleRate: 1000, expiry: {} }, editorState: {}, draft: null, ...clone(input ?? {}) };
        const normalizeTimeouts = (values, fallback, label) => {
            if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values)))
                throw new Error(label + '配置无效');
            return Object.fromEntries(MODES.map(mode => {
                const value = values && Object.hasOwn(values, mode) ? values[mode] : fallback?.[mode] ?? 50;
                if (!['number', 'string'].includes(typeof value) || String(value).trim() === '' ||
                    !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 2147483647)
                    throw new RangeError(label + '必须为 0–2147483647 毫秒');
                return [mode, Number(value)];
            }));
        };
        s.idleTimeouts = normalizeTimeouts(s.idleTimeouts, null, '解析残帧超时');
        s.rawIdleTimeouts = normalizeTimeouts(s.rawIdleTimeouts, s.idleTimeouts, '原始记录空闲间隔');
        if (!s.editorState || typeof s.editorState !== 'object' || Array.isArray(s.editorState) || JSON.stringify(s.editorState).length > 8388608)
            throw new Error('协议编辑器状态或样例超出限制');
        if (s.draft !== null) {
            const draft = s.draft, object = value => value && typeof value === 'object' && !Array.isArray(value);
            if (!object(draft) || !MODES.includes(draft.mode) ||
                !object(draft.array) || !ARRAY_FIELDS.every(key => Object.hasOwn(draft.array, key)) ||
                !Array.isArray(draft.protocols) || draft.protocols.some(schema => !object(schema)) ||
                draft.protocolId !== null && typeof draft.protocolId !== 'string' || !Array.isArray(draft.mappings) ||
                draft.mappings.some(mapping => !object(mapping)) || !object(draft.synchronization) || !object(draft.synchronization.expiry))
                throw new Error('数据引擎草稿结构无效');
            draft.rawIdleTimeouts = { ...s.rawIdleTimeouts, ...(draft.rawIdleTimeouts ?? draft.idleTimeouts) };
            draft.idleTimeouts = { ...s.idleTimeouts, ...draft.idleTimeouts };
        }
        if (!MODES.includes(s.mode)) throw new Error('数据引擎模式无效');
        api().validateConfig(s.array);
        if (!ARRAY_FIELDS.every(key => Object.hasOwn(s.array, key))) throw new Error('数组解析参数不完整');
        if (!Array.isArray(s.protocols) || !Array.isArray(s.mappings)) throw new Error('协议库或字段映射无效');
        const ids = new Set(), compiledProtocols = [];
        for (const schema of s.protocols) {
            let compiled;
            try { compiled = api().Protocol.compile(schema); }
            catch (error) {
                const identity = schema?.name ? `“${schema.name}”（${schema.id ?? '未命名'}）` : `“${schema?.id ?? '未命名'}”`;
                const range = Number.isInteger(error.byteOffset) && Number.isInteger(error.endByte)
                    ? `字节 [${error.byteOffset}, ${error.endByte})：` : '';
                const reason = error.message === 'Automatic writers overlap' ? '自动写入字段重叠（Automatic writers overlap）' : error.message;
                error.message = `协议${identity}校验失败：${range}${reason}`;
                throw error;
            }
            if (ids.has(compiled.id)) throw new Error('协议编号重复');
            ids.add(compiled.id);
            // Persist the compiler's legacy identities before visual edits can assign
            // new ones. Derived framing remains runtime-only in the saved input.
            const pending = [[schema, compiled.schema]];
            while (pending.length) {
                const [source, canonical] = pending.pop();
                if (!canonical || typeof canonical !== 'object') continue;
                if (!source.id && canonical.id) source.id = canonical.id;
                for (const key of Object.keys(source)) if (source[key] && typeof source[key] === 'object') pending.push([source[key], canonical[key]]);
            }
            compiledProtocols.push(compiled);
        }
        if (s.protocolId !== null && !ids.has(s.protocolId)) throw new Error('当前协议不存在');
        if (s.mode === 'Self_Defined_Frame' && !ids.has(s.protocolId)) throw new Error('请先选择有效的自定义协议');
        const mapped = new Set();
        for (const mapping of s.mappings) {
            if (!mapping || !Number.isInteger(mapping.channel) || mapping.channel < 0 || mapping.channel >= 65535 ||
                typeof mapping.messageId !== 'string' || typeof mapping.path !== 'string' || !mapping.path) throw new Error('通道字段映射无效或重复');
            const owners = compiledProtocols.filter(compiled => compiled.messageById.has(mapping.messageId));
            if (mapping.protocolId === undefined) {
                if (owners.length !== 1) throw new Error('同名命令的字段映射必须明确协议编号');
                mapping.protocolId = owners[0].id;
            }
            if (typeof mapping.protocolId !== 'string' || !ids.has(mapping.protocolId) ||
                mapping.fieldId !== undefined && (typeof mapping.fieldId !== 'string' || !mapping.fieldId)) throw new Error('字段映射的协议或字段 ID 无效');
            const key = `${mapping.protocolId}:${mapping.messageId}:${mapping.channel}`;
            if (mapped.has(key)) throw new Error('通道字段映射无效或重复');
            mapped.add(key);
            const field = compiledProtocols.filter(compiled => compiled.id === mapping.protocolId).map(compiled => mappingField(compiled, mapping)).find(Boolean);
            if (!isProtocolMappingField(field))
                throw new Error('字段映射必须引用已声明的数值或位字段');
            if (Number.isInteger(Number(globals.channelsCount)) && mapping.channel >= Number(globals.channelsCount))
                throw new Error('字段映射超出全局原始通道目录');
        }
        const sync = s.synchronization;
        if (!sync || !Number.isFinite(Number(sync.sampleRate)) || Number(sync.sampleRate) <= 0 || Number(sync.sampleRate) > 1000000 ||
            !sync.expiry || typeof sync.expiry !== 'object' || Array.isArray(sync.expiry)) throw new Error('同步采样率或有效期无效');
        sync.sampleRate = Number(sync.sampleRate);
        for (const [key, value] of Object.entries(sync.expiry)) if (!/^\d+$/.test(key) || Number(key) >= 65535 ||
            !Number.isFinite(Number(value)) || Number(value) < 0) throw new Error('通道有效期必须为非负秒数');
        return s;
    }
    function inertParser() {
        return { boundary: 'idle', maxFrameBytes: 1048576, length: 0, frameCount: 0, failCount: 0,
            nextByte: 0, buffer: new Uint8Array(0), readOffset: 0, writeOffset: 0,
            appendData() {}, reset() {}, flushPending() {}, getTypeLength: () => 8 };
    }
    function protocolFieldProjection(record, compiled, mappingsByMessage) {
        const values = new Map(), markers = new Map();
        const fields = new Map(record.flatFields.map(field => [field.path, field]));
        const fieldIds = new Map();
        for (const field of record.flatFields) if (field.fieldId) {
            if (!fieldIds.has(field.fieldId)) fieldIds.set(field.fieldId, []);
            fieldIds.get(field.fieldId).push(field);
        }
        const messages = [];
        for (let message = compiled.messageById.get(record.messageId); message; message = message.parent) messages.unshift(message.id);
        if (!messages.length) messages.push(record.messageId);
        const frameId = compiled.rootMessages[0]?.id;
        if (compiled.unified && compiled.frameAliases.has(record.messageId) && mappingsByMessage.has(frameId)) messages.unshift(frameId);
        const indexed = path => (path.match(/\[\d+\]/g) ?? []).join('');
        for (const mapping of messages.flatMap(id => mappingsByMessage.get(id) ?? [])) {
            const item = mapping.fieldId ? fieldIds.get(mapping.fieldId)?.find(field => indexed(field.path) === indexed(mapping.path)) : fields.get(mapping.path);
            const value = item?.value;
            markers.set(mapping.channel, typeof value === 'bigint' || typeof value === 'number' ? value : item?.numeric);
            values.set(mapping.channel, typeof value === 'bigint'
                ? value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : NaN
                : typeof value === 'boolean' ? Number(value) : Number.isFinite(value) ? value : Number.isFinite(item?.numeric) ? item.numeric : NaN);
        }
        return { values, markers, messages };
    }
    function unpackProtocolProjection(projection) {
        return projection && { messages: projection.messages, values: new Map(projection.values), markers: new Map(projection.markers) };
    }
    function preflightDataEngine(settings, globals = {}, { memoryLimitBytes } = {}) {
        const normalized = normalizeDataEngine(settings, globals);
        const rawCount = normalized.mode === 'Data_Array' ? Math.max(Number(globals.channelsCount ?? 1), Number(normalized.array.channelsCount))
            : Number(globals.channelsCount ?? normalized.array.channelsCount);
        const engine = new (api().ChannelOperations)(rawCount, globals.channelDefinitions ?? [],
            { names: globals.channelNames ?? [], symbolVersion: globals.symbolVersion });
        const compiled = normalized.mode === 'Self_Defined_Frame' ? api().Protocol.compile(normalized.protocols.find(schema => schema.id === normalized.protocolId)) : null;
        const outputCount = compiled ? compiled.messages.length + 3 : normalized.mode === 'Raw_Data' ? 2 : 1;
        const requiredMemoryBytes = engine.requiredMemoryBytes * outputCount;
        if (memoryLimitBytes !== undefined && (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes < 1)) throw new RangeError('内存预算必须为正整数字节数');
        if (memoryLimitBytes !== undefined && requiredMemoryBytes > memoryLimitBytes) throw new RangeError('运算通道历史状态超过内存预算');
        return { normalized, config: normalized, requiredMemoryBytes, outputCount, rawCount, channelOperations: engine };
    }
    class DataEngine {
        constructor(service, settings, globals, { onChange = () => {}, onProgress = () => {} } = {}) {
            this.service = service; this.globals = globals; this.onChange = onChange; this.onProgress = onProgress;
            this.config = preflightDataEngine(settings, globals, { memoryLimitBytes: service.memory.limitBytes }).normalized; this.arraySource = service.numericSource;
            this.outputs = new Map(); this.managed = new Set(); this.generation = 0; this.cache = new Map();
            this.rebuilding = false; this.running = false; this.disposed = false;
            service.dataEngine = this;
            this.timer = setInterval(() => this.advance(), 16); this.timer.unref?.();
            this._configure();
        }
        get mode() { return this.audioInput ? 'PCM_Audio' : this.config.mode; }
        setAudioInput(enabled, channels = 1, kind = 'microphone') {
            const inputKind = enabled ? kind : null;
            if ((this.numericInputKind ?? null) !== inputKind) {
                this.audioInput = enabled;
                this.numericInputKind = inputKind;
                this.generation++;
                this._configure({ rebuild: false });
            }
            if (this.pcmSource) this.pcmSource.frames.rawSignalCount = channels;
        }
        get channelCount() { return Number(this.globals.channelsCount); }
        isMappedRawChannel(index) {
            if (this.pcmSource) return index < this.pcmSource.frames.rawSignalCount;
            if (this.mode === 'Self_Defined_Frame') return this.syncSource.frames.channelPacketGroups[index] != null;
            return true;
        }
        shouldFeed(source) { return !source.engineManaged && (source !== this.arraySource || this.mode === 'Data_Array'); }
        output(id = null, byte = false) {
            if (this.pcmSource) return this.pcmSource;
            if (this.mode === 'Data_Array') return this.arraySource;
            if (this.mode === 'Raw_Data') return byte ? this.service.baseSource : this.emptySource;
            if (id) return this.outputs.get(id) ?? this.emptySource;
            return byte ? this.recordsSource : this.syncSource;
        }
        choices() {
            if (this.mode !== 'Self_Defined_Frame') return [];
            return [{ id: 'synchronized', name: '全局同步采样表' }, ...this.compiled.messages.map(message =>
                ({ id: `message:${message.id}`, name: message.name ?? message.id }))];
        }
        _source(id, frames, kind = 'numeric', parser = inertParser()) {
            const source = { id: `engine:${id}`, kind, frames, parser, engineManaged: true, refs: 0, persistent: true,
                generation: this.generation, rebuilding: false, progress: null, errors: [], errorBytes: 0, pin: null,
                key: `engine:${id}`, startByte: this.service.history.startByte, ready: Promise.resolve(),
                format: { captureMode: kind === 'protocol' ? 'engine' : 'number', channelsCount: String(this.channelCount), dataType: 'float64' } };
            source.ready = Promise.resolve(source); this.service.sources.add(source); this.managed.add(source); this.outputs.set(id, source);
            if (kind === 'numeric') {
                frames.onChange = () => this.service._safeNotify(this.service.onChange, source);
                frames.onProgress = () => { this.service.memory?.enforce(); this.service._safeNotify(this.service.onProgress, source); };
                frames.onBackendError = error => this.service._error(source, error);
            }
            return source;
        }
        _numericFrames() {
            const a = api(), frames = new a.ComputedFrames(new a.FrameBuffer(this.channelCount, this.service.capacity),
                this.globals.channelDefinitions ?? [], { names: this.globals.channelNames,
                    symbolVersion: this.globals.symbolVersion, yieldControl: this.service.yieldControl,
                    backend: () => this.service.workerPool.backend });
            return frames;
        }
        _configureRaw(rebuild) {
            const mode = this.audioInput ? 'Raw_Data' : this.mode;
            const schema = this.mode === 'Self_Defined_Frame' ? this.config.protocols.find(p => p.id === this.config.protocolId) : null;
            this.rawReady = this.service.setRawIdleFraming(this.config.rawIdleTimeouts[mode] / 1000, {
                arrayFormat: this.mode === 'Data_Array' ? this.config.array : null, protocolFraming: schema ? this.compiled : null,
                protocolSignature: schema ? protocolWireSignature(schema) : null, rebuild
            });
            return this.rawReady;
        }
        _configure({ rebuild = this.service.rebuildHistory } = {}) {
            this.remoteProtocol = null;
            this.backendProtocolTail = null;
            this.syncBackend?.dispose();
            this.syncBackend = null;
            const a = api();
            this.protocolRecordIsSuccessful = a.protocolRecordIsSuccessful;
            const schema = this.mode === 'Self_Defined_Frame' ? this.config.protocols.find(p => p.id === this.config.protocolId) : null;
            this.compiled = schema ? a.Protocol.compile(schema) : null;
            for (const source of this.managed) { source.generation++; source.parser.reset(); source.frames.dispose?.(); this.service.sources.delete(source); }
            this._configureRaw(rebuild);
            this.outputs.clear(); this.managed.clear(); this.cache.clear(); this.anchor = null; this.running = false;
            this.pcmSource = null;
            this.preserveRecordsThroughByte = null; this.replayQueue = null; this.replayBatches = null;
            this.service.catalogCount = this.channelCount; this.arraySource.catalogCount = this.channelCount;
            this.arraySource.format.catalogCount = this.channelCount;
            if (this.mode === 'Data_Array') {
                this.service.numericSource = this.arraySource;
                Object.assign(this.arraySource.format, this.config.array, { captureMode: 'number', catalogCount: this.channelCount,
                    isLittleEndian: this.config.array.endianness !== 'big', idleTimeoutMs: this.config.idleTimeouts.Data_Array });
                this.service._restart(this.arraySource, false); return;
            }
            // An inactive interpretation must not pin an invisible old receive prefix.
            this.arraySource.generation++; this.arraySource.parser.reset(); this.arraySource.frames.clear();
            this.arraySource.errors.length = 0; this.arraySource.errorBytes = 0; this.arraySource.pin = null;
            this.arraySource.rebuilding = false; this.arraySource.progress = null; this.arraySource.replayStorage = null;
            this.arraySource.startByte = this.service.history.endByte; this.arraySource.ready = Promise.resolve(this.arraySource);
            if (this.audioInput) {
                const source = this.pcmSource = this._source(this.numericInputKind, this._numericFrames());
                source.sampleRate = { rate: 0 };
                source.format.dataType = this.numericInputKind === 'probe' ? 'float64' : 'float32';
                this.service.numericSource = source;
                return;
            }
            this.emptySource = this._source('empty', this._numericFrames());
            if (this.mode === 'Raw_Data') { this.service.numericSource = this.emptySource; return; }
            const parser = new a.Protocol.StreamParser(); parser.setFormat({ protocol: this.compiled });
            a.configureFrameIdleTimeout(parser, { ...this.service.parserOptions, timeoutMs: this.config.idleTimeouts.Self_Defined_Frame });
            parser.maxDecodedFields = Math.max(1, Math.min(32768, Math.floor(this.service.memory.limitBytes / 2048)));
            const records = new a.FrameBuffer(1, this.service.capacity); records.setRawMode(true);
            this.recordsSource = this._source('records', records, 'protocol', parser);
            parser.nextByte = this.service.history.endByte;
            this.recordsSource.decodeRecord = index => this.decode(index);
            this.recordsSource.requestDecodeRecord = index => this.requestDecodeRecord(index);
            parser.onFrameError = (type, time, bytes, metadata) => this.service._error(this.recordsSource,
                { type, reason: type, time, bytes, ...metadata, kind: 'error' });
            parser.onCallbackError = error => this.service._error(this.recordsSource, error);
            parser.onFrameParsed = (record, time, bytes, timestamp, metadata) => this._record(record, time, bytes, timestamp, metadata);
            const sync = new a.SynchronizedFrames(this.channelCount, this.service.capacity, {
                ...this.config.synchronization, definitions: this.globals.channelDefinitions ?? [], names: this.globals.channelNames,
                symbolVersion: this.globals.symbolVersion,
                resolveFrame: origin => this._resolveOrigin(origin), yieldControl: this.service.yieldControl,
                onProgress: () => { this.service.memory?.enforce(); if (this.syncSource) this.service._safeNotify(this.service.onProgress, this.syncSource); } });
            this.syncSource = this._source('synchronized', sync);
            this.syncBackend = new a.ProtocolTableClient(this.syncSource, this.service);
            this.syncSource.sampleRate = { rate: sync.sampleRate, observe() {}, reset() {} };
            for (const message of this.compiled.messages) {
                const source = this._source(`message:${message.id}`, this._numericFrames());
                source.sampleRate = new a.SampleRateEstimator();
            }
            this.service.numericSource = this.syncSource;
            this._indexMappings();
        }
        _indexMappings() {
            this.mappingsByMessage = new Map();
            this.protocolProjection = new WeakMap();
            this.protocolMappingKey = '';
            const byChannel = new Map();
            for (const mapping of this.config.mappings) {
                if (mapping.protocolId && mapping.protocolId !== this.config.protocolId) continue;
                if (!this.mappingsByMessage.has(mapping.messageId)) this.mappingsByMessage.set(mapping.messageId, []);
                this.mappingsByMessage.get(mapping.messageId).push(mapping);
                if (!byChannel.has(mapping.channel)) byChannel.set(mapping.channel, []);
                byChannel.get(mapping.channel).push(mapping.messageId);
            }
            this.syncSource.frames.channelPacketGroups = Array.from({ length: this.channelCount }, (_, channel) =>
                byChannel.has(channel) ? JSON.stringify(byChannel.get(channel).sort()) : null);
            this.protocolMappingKey = JSON.stringify([...this.mappingsByMessage]);
        }
        _resolveOrigin(origin) {
            const frames = this.recordsSource.frames, index = frames.indexAtOrAfterOrder(origin.order);
            return index >= 0 && frames.orderAt(index) === origin.order ? frames.frameAt(index) : null;
        }
        decode(index) {
            const frame = this.recordsSource.frames.frameAt(index); if (!frame) return null;
            let record = this.cache.get(frame.order);
            if (!record && this.service.captureBackend) throw new Error('绑定后端时请异步读取协议记录');
            if (!record) { record = api().Protocol.decode(frame.bytes, this.compiled,
                { maxFields: Math.max(1, Math.min(32768, Math.floor(this.service.memory.limitBytes / 2048))) }); this._rememberRecord(frame.order, record); }
            return { ...frame, record };
        }
        requestDecodeRecord(index) {
            const { frames } = this.recordsSource, frame = frames.frameAt(index, { copyBytes: false });
            if (!frame) return null;
            const record = this.cache.get(frame.order);
            if (record) return { ...frame, record };
            const backend = this.service.captureBackend ?? this.service.workerPool.backend;
            const schema = this.compiled.schema;
            if (!backend?.session || !backend.supportsAnalysis({ kind: 'protocol-decode', schema })) {
                if (this.service.captureBackend) return Promise.reject(new Error('后端协议解码不可用，请检查连接后重试'));
                return this.decode(index);
            }
            const generation = this.generation, compiled = this.compiled;
            let queue = this.displayDecodes;
            if (!queue || queue.generation !== generation || queue.compiled !== compiled || queue.session !== backend.session) {
                queue = { generation, compiled, session: backend.session, entries: new Map() };
                this.displayDecodes = queue;
            }
            if (queue.entries.has(frame.order)) return queue.entries.get(frame.order).promise;
            let resolve, reject;
            const promise = new Promise((success, failure) => { resolve = success; reject = failure; });
            queue.entries.set(frame.order, { frame, promise, resolve, reject });
            if (!queue.flushing) {
                queue.flushing = true;
                queueMicrotask(() => void this._drainDisplayDecodes(queue));
            }
            return promise;
        }
        async _drainDisplayDecodes(queue) {
            const pool = this.service.workerPool;
            const backend = () => this.service.captureBackend ?? pool.backend;
            const isCurrent = () => !this.disposed && this.displayDecodes === queue && this.compiled === queue.compiled &&
                this.generation === queue.generation && queue.session === backend()?.session;
            const submit = async entries => {
                try {
                    if (!isCurrent()) throw new Error('协议来源已变化');
                    const result = await backend().runAnalysis({ kind: 'protocol-decode', schema: queue.compiled.schema,
                        maxDecodedFields: this.recordsSource.parser.maxDecodedFields, records: entries.map(entry => entry.frame.bytes) });
                    if (!Array.isArray(result) || result.length !== entries.length) throw new Error('协议任务返回的记录数量不匹配');
                    const current = isCurrent();
                    for (const [index, entry] of entries.entries()) {
                        if (!current) { entry.reject(new Error('协议来源已变化')); continue; }
                        const record = result[index];
                        this._rememberRecord(entry.frame.order, record);
                        entry.resolve({ ...entry.frame, record });
                    }
                } catch (error) {
                    if (entries.length > 1 && ['protocol-batch-limit', 'protocol-wire-limit'].includes(error.code)) {
                        const half = entries.length >>> 1;
                        await submit(entries.slice(0, half)); await submit(entries.slice(half));
                    } else for (const entry of entries) entry.reject(error);
                } finally {
                    for (const { frame } of entries) queue.entries.delete(frame.order);
                }
            };
            while (queue.entries.size) {
                const entries = [];
                let bytes = 0;
                for (const entry of queue.entries.values()) {
                    if (entries.length >= 128 || entries.length && bytes + entry.frame.bytes.length > 524288) break;
                    entries.push(entry); bytes += entry.frame.bytes.length;
                }
                await submit(entries);
            }
            queue.flushing = false;
        }
        _recordMemory(record) {
            let bytes = 256 + (record.rawPayload?.byteLength ?? 0);
            for (const field of record.flatFields ?? []) bytes += 128 + field.path.length * 2 + (field.value?.byteLength ?? 0);
            for (const result of record.ruleResults ?? []) bytes += 256 + String(result.name ?? '').length * 2 + String(result.message ?? '').length * 2;
            for (const warning of record.warnings ?? []) bytes += 128 + String(warning.message ?? '').length * 2;
            return bytes;
        }
        _rememberRecord(order, record) {
            const limit = Math.min(16777216, this.service.memory.limitBytes / 16), bytes = this._recordMemory(record);
            while (this.cache.size && (this.cache.size >= 64 || this.estimatedMemoryBytes + bytes > limit)) this.cache.delete(this.cache.keys().next().value);
            if (bytes <= limit) this.cache.set(order, record);
        }
        get estimatedMemoryBytes() {
            let bytes = 0;
            for (const record of this.cache.values()) bytes += this._recordMemory(record);
            for (const entry of this.replayQueue ?? []) bytes += 256 + (entry.bytes?.length ?? 0);
            for (const job of this.replayBatches ?? []) for (const entry of job.batch ?? []) bytes += 256 + entry.bytes.length;
            return bytes;
        }
        clearDecodeCache() { this.cache.clear(); }
        estimateReceiveMemory(byteLength) {
            if (this.mode !== 'Self_Defined_Frame' || this.rebuilding) return 0;
            const framing = this.compiled.schema.framing, minimum = framing.fixedLength ?? Math.max(1, (framing.header?.length ?? 0) + 1);
            const tail = this.backendProtocolTail;
            const count = Math.ceil(((tail ? tail.end - tail.start : this.remoteProtocol?.pending ??
                this.recordsSource.parser.length) + byteLength) / minimum);
            let bytes = this.recordsSource.frames.estimateAppendMemory(count, byteLength) + byteLength * 4 + count * 512;
            let maximum = 0, messages = 0;
            for (const [id, source] of this.outputs) if (id.startsWith('message:')) {
                const mappings = this.mappingsByMessage.get(id.slice(8))?.length ?? 0;
                maximum = Math.max(maximum, source.frames.estimateAppendMemory(count, 0, 0, mappings)); messages++;
            }
            bytes += maximum * Math.min(messages, count) + this.syncSource.frames.estimateAppendMemory(count);
            return bytes;
        }
        _record(record, time, bytes, timestamp, metadata = {}, projection) {
            const frames = this.recordsSource.frames;
            if (this.preserveRecordsThroughByte === null || metadata.byteOffset >= this.preserveRecordsThroughByte)
                frames.appendRaw(bytes, time, metadata.order, timestamp,
                    { ...metadata, protocolSuccess: this.protocolRecordIsSuccessful(record) });
            this._rememberRecord(metadata.order, record);
            if (record.valid === false) {
                this.recordsSource.parser.failCount++;
                this.service.notifySourceChange(this.recordsSource);
                return;
            }
            if (projection) this.protocolProjection.set(record, projection);
            const { values, messages } = projection ?? this.projectRecord(record);
            const arrival = metadata.arrival ?? this.service.now();
            for (const id of messages) {
                const source = this.outputs.get(`message:${id}`); if (!source) continue;
                const samples = new Array(this.channelCount).fill(NaN); for (const [channel, value] of values) samples[channel] = value;
                source.frames.append(samples, new Uint8Array(0), time, metadata.order, timestamp, { ...metadata, endByte: metadata.endByte });
                source.parser.frameCount++;
                source.sampleRate.observe(source.parser.frameCount, arrival);
                this.service.notifySourceChange(source);
            }
            if (record.known !== false) {
                this.anchor ??= { arrival, timestamp }; this.running = true;
                const syncTime = this.anchor.timestamp + arrival - this.anchor.arrival;
                const origin = { ...metadata, timestamp };
                if (!this.syncBackend.enqueue({ type: 'ingest', timestamp: syncTime, values: [...values], origin })) {
                    this.syncSource.frames.ingest(syncTime, values, origin);
                    this.syncSource.parser.frameCount = this.syncSource.frames.next;
                    this.service.notifySourceChange(this.syncSource);
                }
            }
            this.service.notifySourceChange(this.recordsSource);
        }
        projectRecord(record, timingChannel = -1) {
            const { values, messages, markers } = this.protocolProjection.get(record) ??
                protocolFieldProjection(record, this.compiled, this.mappingsByMessage);
            return { values, messages, marker: markers.get(timingChannel) };
        }
        backendProtocolFormat() {
            if (this.mode !== 'Self_Defined_Frame') return null;
            return { schema: this.compiled.schema, maxFields: this.recordsSource.parser.maxDecodedFields,
                idleTimeoutMs: this.config.idleTimeouts.Self_Defined_Frame,
                mappingKey: this.protocolMappingKey };
        }
        _restoreRemoteProtocolTail() {
            const previous = this.remoteProtocol, tail = this.backendProtocolTail;
            if (!previous && !tail) return;
            this.remoteProtocol = null; this.backendProtocolTail = null; this.recordsSource.pin = null;
            const parser = this.recordsSource.parser, { history } = this.service;
            const end = tail?.end ?? previous.next + previous.offset;
            const start = Math.max(history.startByte, tail?.start ?? Math.max(previous.start + previous.offset, end - previous.pending));
            if (start >= end) return;
            const suspended = parser.suspendTimers;
            parser.suspendTimers = true;
            try {
                for (const span of history.readRange(start, end)) if (span.bytes.length)
                    parser.appendData(span.bytes, span);
            } finally {
                if (!suspended) parser.resumeTimers();
            }
        }
        _setBoundProtocolTail(start, end, arrival) {
            this.backendProtocolTail = { start, end };
            this.recordsSource.pin = start < end ? start : null;
            const timeout = this.config.idleTimeouts.Self_Defined_Frame;
            if (start === end || !timeout) return;
            if (!Number.isFinite(arrival)) {
                const history = this.service.history;
                if (end - 1 < history.startByte) return;
                for (const span of history.readRange(end - 1, end)) if (span.bytes.length) arrival = span.arrival;
            }
            this.backendProtocolTail.deadline = arrival + timeout;
        }
        _acceptBoundProtocol(result, start, end, offset, liveStamp) {
            const parser = this.recordsSource.parser;
            const { events, pending, mappingKey } = result ?? {};
            if (mappingKey !== this.protocolMappingKey || !Number.isSafeInteger(pending) || pending < 0 ||
                pending > Math.min(parser.maxFrameBytes, end - start) || !Array.isArray(events)) return false;
            let consumed = start;
            for (const event of events) {
                if (event.boundary) continue;
                const { byteOffset, endByte } = event.metadata ?? {};
                if (!Number.isSafeInteger(byteOffset) || !Number.isSafeInteger(endByte) || byteOffset + offset !== consumed ||
                    endByte <= byteOffset || endByte + offset > end || !(event.bytes instanceof Uint8Array) ||
                    event.bytes.length !== endByte - byteOffset || (Array.isArray(event.record?.flatFields)
                        ? event.record.valid !== false && !event.projection
                        : typeof event.reason !== 'string')) return false;
                consumed = endByte + offset;
            }
            if (consumed !== end - pending) return false;

            this._setBoundProtocolTail(consumed, end, liveStamp?.arrival);
            const history = this.service.history, formatTime = api().RawFrameParser.formatTime;
            let spans, origin;
            for (const event of events) {
                if (event.boundary) continue;
                const byteOffset = event.metadata.byteOffset + offset;
                if (byteOffset < history.startByte) continue;
                if (liveStamp && byteOffset >= liveStamp.byteOffset) origin = liveStamp;
                else {
                    spans ??= history.readRange(byteOffset, end);
                    while (!origin || origin.endByte <= byteOffset) {
                        origin = spans.next().value;
                        if (!origin) break;
                    }
                }
                if (!origin || origin.byteOffset > byteOffset) continue;
                const { timestamp, arrival, sourceStartByte, sourceEndByte, order } = origin;
                const metadata = { timestamp, arrival, byteOffset, endByte: event.metadata.endByte + offset,
                    order: order + (byteOffset - sourceStartByte) / (sourceEndByte - sourceStartByte) };
                const time = formatTime(timestamp);
                if (event.record) {
                    parser.frameCount++;
                    this._record(event.record, time, event.bytes, timestamp, metadata, unpackProtocolProjection(event.projection));
                } else {
                    parser.failCount++;
                    parser.onFrameError(event.reason, time, event.bytes, metadata);
                }
            }
            return true;
        }
        _consumeBoundProtocol(packet, bytes, stamp) {
            if (!packet || !Number.isSafeInteger(packet.sequence) || packet.sequence < 0) return false;
            const length = bytes?.length ?? 0, next = packet.sequence + length, tail = this.backendProtocolTail;
            const remote = this.remoteProtocol;
            const matching = remote && remote.revision === packet.revision && remote.next === packet.sequence;
            if (!Number.isSafeInteger(next) || (!length && !matching)) return false;
            const end = length ? stamp.endByte : tail.end;
            const begin = end - length, offset = begin - packet.sequence;
            const start = tail?.end === begin ? tail.start : begin;
            if (start < begin && (!matching || remote.offset !== offset)) {
                const first = packet.events?.[0];
                if (start < this.service.history.startByte || first?.metadata?.byteOffset + offset !== start ||
                    !(first.bytes instanceof Uint8Array) || first.bytes.length < begin - start) return false;
                for (const span of this.service.history.readRange(start, begin)) {
                    if (!span.bytes.every((byte, index) => byte === first.bytes[span.byteOffset - start + index])) return false;
                }
            }
            if (!this._acceptBoundProtocol(packet, start, end, offset, length ? stamp : null)) return false;
            this.remoteProtocol = { revision: packet.revision, next, pending: packet.pending, offset };
            return true;
        }
        async _recoverBoundProtocol(parts, request, isCurrent) {
            const first = parts[0], last = parts.at(-1);
            const begin = first.stamp.byteOffset ?? this.backendProtocolTail?.end ?? this.service.history.endByte;
            const end = last.stamp.endByte ?? last.stamp.byteOffset ?? begin;
            const tail = this.backendProtocolTail, history = this.service.history;
            const start = tail?.end === begin && tail.start >= history.startByte ? tail.start : begin;
            if (start === end && parts.every(part => !part.bytes?.length)) return;
            const chunks = [];
            if (start < begin) {
                // This tail already passed the parser. It can be restored as one
                // span using its last arrival without changing the idle deadline.
                const bytes = new Uint8Array(begin - start);
                let arrival, timestamp;
                for (const span of history.readRange(start, begin)) {
                    if (!span.bytes.length) continue;
                    bytes.set(span.bytes, span.byteOffset - start);
                    arrival = span.arrival; timestamp = span.timestamp;
                }
                chunks.push({ bytes, stamp: { byteOffset: start, arrival, timestamp } });
            }
            for (const { bytes, stamp, boundary } of parts) {
                if (bytes?.length) chunks.push({ bytes, stamp });
                else chunks.push({ boundary: { arrival: stamp.arrival ?? this.service.now(), idleOnly: !boundary } });
            }
            while (isCurrent()) {
                const format = this.backendProtocolFormat();
                const result = await request({ kind: 'protocol-stream-batch', stream: 'live-recovery', format, chunks });
                if (!isCurrent()) return;
                // A mapping-only edit preserves wire framing and history. Retry
                // with the replacement mapping without moving the archive cursor.
                if (format.mappingKey !== this.protocolMappingKey) continue;
                if (!this._acceptBoundProtocol(result, start, end, 0)) throw new Error('后端协议补解析返回的字节范围不匹配');
                this.remoteProtocol = null;
                return;
            }
        }
        async receiveBackendBatch(parts, request, isCurrent) {
            const generation = this.generation;
            const current = () => !this.disposed && !this.rebuilding && this.mode === 'Self_Defined_Frame' &&
                this.generation === generation && isCurrent();
            const framing = this.compiled?.schema.framing;
            const minimum = framing?.fixedLength ?? Math.max(1, (framing?.header?.length ?? 0) + 1);
            const limit = Math.min(8192, minimum * 256);
            let queued = [], length = 0;
            const drain = async () => {
                if (queued.length) {
                    await this._recoverBoundProtocol(queued, request, current);
                    if (current()) for (const part of queued) part.projectionApplied = true;
                }
                queued = []; length = 0;
            };
            for (const part of parts) {
                if (!current()) return;
                if (part.projectionApplied) continue;
                if (part.projection || !part.bytes?.length || length + part.bytes.length > limit || queued.length >= 64)
                    await drain();
                if (!current()) return;
                if (!part.projectionAppliedBytes && this._consumeBoundProtocol(part.projection, part.bytes, part.stamp)) {
                    part.projectionApplied = true;
                    continue;
                }
                // Keep a single request bounded even when the transport sent a large block at once.
                const bytes = part.bytes;
                if (bytes?.length > limit) {
                    for (let index = part.projectionAppliedBytes ?? 0; index < bytes.length && current(); index += limit) {
                        const slice = bytes.subarray(index, index + limit), byteOffset = part.stamp.byteOffset + index;
                        await this._recoverBoundProtocol([{ bytes: slice,
                            stamp: { ...part.stamp, byteOffset, endByte: byteOffset + slice.length } }], request, current);
                        if (current()) part.projectionAppliedBytes = index + slice.length;
                    }
                    if (current()) part.projectionApplied = true;
                } else {
                    queued.push(part); length += bytes?.length ?? 0;
                    if (!bytes?.length) {
                        await drain();
                        if (part.boundary && current()) {
                            this.remoteProtocol = null;
                            this.backendProtocolTail = null;
                            this.recordsSource.pin = null;
                            this._finishSampling(part.stamp);
                        }
                    }
                }
            }
            await drain();
        }
        endBackendStream(stamp, request, isCurrent) {
            return this.receiveBackendBatch([{ stamp, boundary: true }], request, isCurrent);
        }
        consumeRemoteProtocol(packet, bytes, stamp) {
            if (this.mode !== 'Self_Defined_Frame' || this.rebuilding || this.disposed || !packet) return false;
            const { sequence, revision, events, pending, mappingKey } = packet;
            const length = bytes?.length ?? 0, next = sequence + length, parser = this.recordsSource.parser;
            if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(next) ||
                !Number.isSafeInteger(pending) || pending < 0 || pending > parser.maxFrameBytes || !Array.isArray(events))
                return false;
            if (events.some(event => {
                const { byteOffset, endByte } = event?.metadata ?? {};
                return !Number.isSafeInteger(byteOffset) || !Number.isSafeInteger(endByte) || byteOffset < 0 ||
                    endByte > next || endByte <= byteOffset || !(event.bytes instanceof Uint8Array) ||
                    event.bytes.length !== endByte - byteOffset ||
                    (!Array.isArray(event.record?.flatFields) && typeof event.reason !== 'string');
            })) return false;
            let state = this.remoteProtocol;
            if (!state || state.revision !== revision || state.next !== sequence || length && state.offset !== stamp.byteOffset - sequence) {
                if (!length) return false;
                this._restoreRemoteProtocolTail();
                parser.idleTimeout.expireAt(stamp.arrival);
                const previous = parser.length, first = events[0];
                const spans = [];
                if (previous) {
                    // Resuming a rebuild can leave the same partial frame in
                    // both parsers. Keep its archived provenance at the cutover.
                    const joinsPrevious = first
                        ? first.metadata.byteOffset === sequence - previous &&
                            first.bytes.subarray(0, previous).every((value, index) => value === parser.pending[index])
                        : pending === previous + length;
                    if (!joinsPrevious) return false;
                    for (const span of this.service.history.readRange(stamp.byteOffset - previous, stamp.byteOffset))
                        if (span.bytes.length) spans.push(span);
                    parser.reset();
                }
                state = this.remoteProtocol = { revision, offset: stamp.byteOffset - sequence, start: sequence - previous, stamps: spans };
            }
            if (length) state.stamps.push(stamp);
            state.next = next;
            state.pending = pending;
            const formatTime = api().RawFrameParser.formatTime;
            let first = 0;
            for (const event of events) {
                const byteOffset = event.metadata.byteOffset + state.offset;
                if (event.metadata.byteOffset < state.start || byteOffset < this.service.history.startByte) continue;
                while (first < state.stamps.length && state.stamps[first].endByte <= byteOffset) first++;
                const origin = state.stamps[first];
                if (!origin || origin.byteOffset > byteOffset) continue;
                const { timestamp, arrival, order, sourceStartByte, sourceEndByte } = origin;
                const metadata = { timestamp, arrival, byteOffset, endByte: event.metadata.endByte + state.offset,
                    order: order + (byteOffset - sourceStartByte) / (sourceEndByte - sourceStartByte) };
                const time = formatTime(timestamp);
                if (event.record) {
                    parser.frameCount++;
                    const { projection } = event;
                    if (projection && mappingKey === this.protocolMappingKey) this._record(event.record, time, event.bytes,
                        timestamp, metadata, unpackProtocolProjection(projection));
                    else parser.onFrameParsed(event.record, time, event.bytes, timestamp, metadata);
                } else {
                    parser.failCount++;
                    parser.onFrameError(event.reason, time, event.bytes, metadata);
                }
            }
            const consumed = state.next + state.offset - pending;
            while (first < state.stamps.length && state.stamps[first].endByte <= consumed) first++;
            if (first) state.stamps = state.stamps.slice(first);
            return true;
        }
        receive(bytes, stamp, protocol) {
            if (this.mode !== 'Self_Defined_Frame' || this.rebuilding || this.disposed) return;
            try {
                const backend = this.service.workerPool.backend;
                if (backend?.session && backend.supportsAnalysis({ kind: 'protocol-stream-batch' })) {
                    if (this._consumeBoundProtocol(protocol, bytes, stamp)) return;
                    void this.receiveBackendBatch([{ bytes, stamp, projection: protocol }], task => backend.runAnalysis(task),
                        () => this.service.workerPool.backend === backend).catch(error => this.service._error(this.recordsSource, error));
                    return;
                }
                if (this.consumeRemoteProtocol(protocol, bytes, stamp)) return;
                this._restoreRemoteProtocolTail();
                this.recordsSource.parser.appendData(bytes, stamp);
            }
            catch (error) { this.service._error(this.recordsSource, error); }
        }
        advance() {
            if (this.rebuilding || this.service.paused || this.disposed) return;
            const tail = this.backendProtocolTail, now = this.service.now();
            if (this.service.captureBackend && tail?.end === this.service.history.endByte && now >= tail.deadline && !tail.idleQueued) {
                tail.idleQueued = true;
                this.service.finishBackendProtocolIdle(null, { arrival: now, byteOffset: tail.end });
            }
            if (!this.running || !this.anchor) return;
            const time = this.anchor.timestamp + now - this.anchor.arrival;
            const frames = this.syncSource.frames, ticks = Math.max(1, Math.ceil((time - frames.lastTimestamp) * frames.sampleRate / 1000));
            if (!this.service.memory.enforce(frames.estimateAppendMemory(ticks))) {
                this.running = false; this.anchor = null; frames.stop();
                this.service.memory.blockedReason = '同步采样的运算状态超过内存预算，已安全暂停'; this.service.pause(true); return;
            }
            if (this.syncBackend.enqueue({ type: 'advance', timestamp: time })) {
                this._reportProtocolTable();
                return;
            }
            if (this.syncSource.frames.advance(time)) {
                this.syncSource.parser.frameCount = this.syncSource.frames.next;
                this.service.memory.check(); this.service._safeNotify(this.service.onChange, this.syncSource);
            }
        }
        endStream(stamp = {}) {
            if (this.mode !== 'Self_Defined_Frame' || this.rebuilding && !stamp.replay) return;
            this._restoreRemoteProtocolTail();
            this.recordsSource.parser.idleTimeout.expireAt(stamp.arrival ?? this.service.now());
            this.recordsSource.parser.flushPending();
            this._finishSampling(stamp);
        }
        _finishSampling(stamp = {}) {
            const timestamp = this.anchor ? this.anchor.timestamp + (stamp.arrival ?? this.service.now()) - this.anchor.arrival : NaN;
            if (Number.isFinite(timestamp) && !this.syncBackend.enqueue({ type: 'advance', timestamp }))
                this.syncSource.frames.advance(timestamp);
            if (this.syncBackend.enqueue({ type: 'stop' })) this._reportProtocolTable();
            else this.syncSource.frames.stop();
            this.running = false; this.anchor = null;
        }
        flushProtocolTable() {
            return this.syncBackend?.flush() ?? Promise.resolve();
        }
        _reportProtocolTable() {
            const source = this.syncSource;
            void this.flushProtocolTable().catch(error => {
                if (!this.disposed && source === this.syncSource) this.service._error(source, error);
            });
        }
        async apply(settings, { rebuild = this.service.rebuildHistory, force = false, channelExpansion = null } = {}) {
            const globals = channelExpansion?.globals ?? this.globals;
            const { normalized: next, channelOperations } = preflightDataEngine(settings ?? this.config.draft ?? this.config, globals,
                { memoryLimitBytes: this.service.memory.limitBytes });
            next.draft = null;
            const catalogCount = Number(globals.channelsCount);
            if (Number(next.array.channelsCount) > catalogCount) throw new Error('请先扩展全局原始通道目录');
            if (this.audioInput) {
                channelExpansion?.commit();
                await this.updateChannelDefinitions(globals.channelDefinitions ?? [], {
                    rebuild, numberMap: channelExpansion?.numberMap
                });
                this.config = next;
                this.onChange(this.config);
                return this.config;
            }
            const previous = this.config;
            const sameIdle = previous.mode === next.mode && previous.idleTimeouts[previous.mode] === next.idleTimeouts[next.mode];
            const unchangedArray = sameIdle && previous.mode === 'Data_Array' && next.mode === 'Data_Array' && JSON.stringify(previous.array) === JSON.stringify(next.array);
            const selected = config => protocolWireSignature(config.protocols.find(schema => schema.id === config.protocolId));
            const unchangedProtocol = sameIdle && previous.mode === 'Self_Defined_Frame' && next.mode === previous.mode &&
                selected(previous) === selected(next);
            const arrayToArray = !force && previous.mode === 'Data_Array' && next.mode === 'Data_Array';
            const widthChanged = arrayToArray && Number(previous.array.channelsCount) !== Number(next.array.channelsCount);
            const preserveArrayHistory = widthChanged || (arrayToArray && this.service.hasRetainedArrayCutover);
            if (preserveArrayHistory) {
                const pending = [...this.service.sources].filter(source => source.rebuilding &&
                    (source === this.arraySource || source.kind === 'raw' && source.format.textBoundary === 'idle'));
                if (pending.length) {
                    await Promise.all(pending.map(source => source.ready));
                    if (this.service.disposed || this.config !== previous)
                        throw new Error('采集配置已变化，请重新应用设置');
                    return this.apply(next, { rebuild, force, channelExpansion });
                }
            }
            if (arrayToArray && (widthChanged || preserveArrayHistory && !unchangedArray || channelExpansion)) {
                const source = this.arraySource, service = this.service, position = service.history.endByte;
                const format = { ...next.array, captureMode: 'number', catalogCount,
                    isLittleEndian: next.array.endianness !== 'big', idleTimeoutMs: next.idleTimeouts.Data_Array };
                const parser = service._newParser(format, position);
                const commitRaw = service.prepareRawIdleFraming(next.rawIdleTimeouts.Data_Array / 1000,
                    { arrayFormat: next.array, rebuild, preserveArrayHistory: widthChanged });
                // All validation and parser setup finish before any live channel identity or format is changed.
                channelExpansion?.commit();
                this.config = next;
                service.catalogCount = source.catalogCount = catalogCount;
                if (widthChanged) service.arrayCutoverByte = position;
                if (channelExpansion) {
                    service.channelNames = source.frames.channelNames = this.globals.channelNames;
                    service.channelDefinitions = this.globals.channelDefinitions;
                    // Preserve raw columns, computed results and state as their channel numbers move.
                    source.frames.updateDefinitions(service.channelDefinitions, { rebuild: false,
                        numberMap: channelExpansion.numberMap, rawChannelCount: catalogCount, preparedEngine: channelOperations });
                }
                for (const key of ARRAY_FIELDS) if (key !== 'channelsCount') this.globals[key] = next.array[key];
                service._switchParser(source, format, parser);
                await commitRaw();
                this.onChange(this.config); return this.config;
            }
            channelExpansion?.commit();
            const catalogReady = channelExpansion && previous.mode === next.mode
                ? this.updateChannelDefinitions(globals.channelDefinitions, { rebuild: false, numberMap: channelExpansion.numberMap })
                : null;
            if (!force && (unchangedArray || previous.mode === 'Raw_Data' && next.mode === 'Raw_Data')) {
                this.config = next;
                await catalogReady;
                await this._configureRaw(rebuild);
                this.onChange(this.config); return this.config;
            }
            if (!force && unchangedProtocol) {
                const resetChannels = changedMappingChannels(previous, next);
                const rulesChanged = resetChannels.length > 0 ||
                    JSON.stringify(previous.synchronization) !== JSON.stringify(next.synchronization);
                this.config = next;
                this.compiled = api().Protocol.compile(next.protocols.find(schema => schema.id === next.protocolId));
                this.recordsSource.parser.protocol = this.compiled; this.clearDecodeCache(); this._indexMappings();
                const rawReady = this._configureRaw(rebuild);
                if (rulesChanged) {
                    this.syncSource.sampleRate.rate = next.synchronization.sampleRate;
                    if (rebuild) {
                        this.syncSource.frames.sampleRate = next.synchronization.sampleRate;
                        this.syncSource.frames.expiry = next.synchronization.expiry;
                        await this.rebuild({ preserveRecords: true });
                    } else {
                        const timestamp = this.anchor ? this.anchor.timestamp + this.service.now() - this.anchor.arrival : NaN;
                        if (this.syncBackend.enqueue({ type: 'synchronization', settings: next.synchronization, timestamp, resetChannels }))
                            await this.flushProtocolTable();
                        else this.syncSource.frames.updateSynchronization(next.synchronization, { timestamp, resetChannels });
                    }
                }
                await rawReady;
                await catalogReady;
                this.onChange(this.config); return this.config;
            }
            this.generation++; this.config = next; this.rebuilding = false;
            this.service.arrayCutoverByte = undefined;
            this.service.channelDefinitions = this.globals.channelDefinitions ?? [];
            this.service.channelNames = this.globals.channelNames ?? [];
            this.arraySource.frames.channelNames = this.service.channelNames;
            this._configure({ rebuild });
            if (next.mode === 'Data_Array') {
                for (const key of ARRAY_FIELDS) if (key !== 'channelsCount') this.globals[key] = next.array[key];
                await this.service.updateNumericFormat({ ...next.array, idleTimeoutMs: next.idleTimeouts.Data_Array }, { rebuild });
            } else if (next.mode === 'Self_Defined_Frame' && rebuild) await this.rebuild();
            await this.rawReady;
            this.service._safeNotify(this.service.onChange, null); this.onChange(this.config); return this.config;
        }
        updateChannelDefinitions(definitions, options = {}) {
            const a = api(), sources = [this.arraySource, ...this.managed].filter(source => source.kind === 'numeric');
            const validated = new a.ChannelOperations(this.channelCount, definitions, { names: this.globals.channelNames, symbolVersion: 2 });
            const reserve = validated.requiredMemoryBytes * sources.reduce((total, source) => total + (options.rebuild !== false && source.frames.length ? 2 : 1), 0);
            if (reserve > this.service.memory.limitBytes || !this.service.memory.enforce(reserve)) throw new RangeError('运算通道历史状态超过内存预算');
            this.service.channelNames = this.globals.channelNames; this.service.channelDefinitions = validated.definitions;
            this.globals.channelDefinitions = validated.definitions.map(definition => ({ ...definition }));
            const pending = [];
            for (const source of sources) {
                source.catalogCount = this.channelCount; source.format.catalogCount = this.channelCount;
                source.frames.channelNames = this.globals.channelNames; source.frames.names = this.globals.channelNames;
                const definitionsOptions = { ...options, rawChannelCount: this.channelCount };
                if (source === this.syncSource && this.syncBackend.enqueue({ type: 'definitions', definitions: validated.definitions,
                    names: this.globals.channelNames, options: { ...definitionsOptions, numberMap: options.numberMap && [...options.numberMap] } }))
                    pending.push(this.flushProtocolTable());
                else pending.push(source.frames.updateDefinitions(validated.definitions, definitionsOptions));
            }
            return Promise.all(pending);
        }
        rebuild({ preserveRecords = false } = {}) {
            if (this.mode !== 'Self_Defined_Frame') return Promise.resolve();
            const pool = this.service.workerPool, backend = this.service.captureBackend ?? pool.backend;
            const paired = this.service.captureBackend || backend?.session;
            const useRemoteFraming = paired && backend.supportsAnalysis({ kind: 'protocol-stream-batch' });
            if (paired && (!useRemoteFraming || backend.state !== 'bound'))
                return Promise.reject(new Error('后端无法重建协议历史，请恢复后端连接后重试'));
            this.remoteProtocol = null; this.backendProtocolTail = null;
            const generation = ++this.generation, history = this.service.history, epoch = this.service.epoch;
            const cancelled = () => this.disposed || generation !== this.generation || epoch !== this.service.epoch;
            let cursor = history.startByte, lastBoundaryByte = -Infinity;
            const records = this.recordsSource.frames;
            const parser = this.recordsSource.parser, queue = [], pending = [];
            parser.suspendTimers = true; parser.idleTimeout.cancel();
            this.replayQueue = queue; this.replayBatches = pending; parser.deferDecode = true;
            parser.onFrameParsed = (_deferred, time, bytes, timestamp, metadata) => queue.push({ time, bytes, timestamp, metadata });
            this.preserveRecordsThroughByte = preserveRecords && records.length
                ? records.rawByteOffsetAt(records.length - 1) + records.rawBytesAt(records.length - 1).length : null;
            const reset = () => {
                this.cache.clear(); this.anchor = null; this.running = false;
                this.syncBackend.reset();
                queue.length = 0; pending.length = 0;
                for (const source of this.managed) {
                    if (!preserveRecords || source.kind !== 'protocol') source.frames.clear();
                    source.parser.reset(); source.parser.nextByte = history.startByte; source.parser.frameCount = 0; source.parser.failCount = 0;
                    source.sampleRate?.reset?.({ keepRate: true });
                    source.errors.length = 0; source.errorBytes = 0; source.pin = history.startByte; source.startByte = history.startByte;
                }
                cursor = history.startByte; lastBoundaryByte = -Infinity;
            };
            this.rebuilding = true; reset();
            for (const source of this.managed) { source.rebuilding = true; source.progress = { processedBytes: 0, totalBytes: history.byteLength }; }
            this.onProgress(this.recordsSource, this.recordsSource.progress);
            const yieldControl = this.service.yieldControl ?? (() => new Promise(resolve => setTimeout(resolve, 0)));
            const work = (async () => {
                const stream = useRemoteFraming ? `rebuild:${++protocolReplaySequence}` : null;
                let remoteOpen = false, remotePending = 0;
                const remote = (kind, task = {}) => backend.runAnalysis({ kind: 'protocol-stream-' + kind, stream, ...task });
                const openRemote = async () => {
                    await remote('open', { ...this.backendProtocolFormat(), deferDecode: true });
                    remoteOpen = true; remotePending = 0;
                };
                const maxInFlight = Math.max(1, Math.min(pool.workerLimit ?? pool.maxWorkers ?? 1,
                    Math.floor(this.service.memory.limitBytes / 8388608)));
                const maxDecodedFields = Math.max(1, Math.min(65536, Math.floor(this.service.memory.limitBytes / (2048 * maxInFlight))));
                const dispatch = batch => {
                    const task = { kind: 'protocol-decode', schema: this.compiled.schema, maxDecodedFields,
                        ...(useRemoteFraming && { mappingKey: this.protocolMappingKey }),
                        records: batch.map(entry => ({ bytes: entry.bytes })) };
                    const promise = useRemoteFraming ? backend.runAnalysis(task) : pool.runTask(task);
                    promise.catch(() => {}); return promise;
                };
                const commitBatch = async (batch, promise) => {
                    let decoded;
                    try { decoded = await promise; }
                    catch (error) {
                        if (cancelled()) return;
                        if (error.code === 'protocol-batch-limit' && batch.length > 1) {
                            const middle = Math.floor(batch.length / 2), left = batch.slice(0, middle), right = batch.slice(middle);
                            await commitBatch(left, dispatch(left));
                            if (!cancelled()) await commitBatch(right, dispatch(right));
                            return;
                        }
                        if (error.code === 'protocol-record-limit') {
                            const failure = new RangeError('单条协议记录的结构字段超过内存预算，请减少字段展开或提高预算'); failure.code = error.code; throw failure;
                        }
                        throw error;
                    }
                    if (cancelled()) return;
                    if (!Array.isArray(decoded) || decoded.length !== batch.length) throw new Error('协议任务返回的记录数量不匹配');
                    for (let index = 0; index < batch.length; index++) {
                        const entry = batch[index];
                        if (entry.metadata.byteOffset < history.startByte) continue;
                        const value = decoded[index];
                        this._record(value.record ?? value, entry.time, entry.bytes, entry.timestamp,
                            entry.metadata, unpackProtocolProjection(value.projection));
                    }
                    await this.flushProtocolTable();
                };
                const commit = async () => {
                    const job = pending[0]; if (!job) return;
                    if (job.boundary) { if (!cancelled()) this._finishSampling(job.boundary); pending.shift(); return; }
                    await commitBatch(job.batch, job.promise);
                    if (cancelled()) return;
                    pending.shift();
                };
                const drain = async (flush = false) => {
                    while (queue.length && !cancelled()) {
                        if (queue[0].boundary) { pending.push(queue.shift()); continue; }
                        const batch = []; let bytes = 0;
                        while (queue.length && !queue[0].boundary && batch.length < 256 &&
                            (!batch.length || bytes + queue[0].bytes.length <= 4194304)) {
                            const entry = queue.shift(); batch.push(entry); bytes += entry.bytes.length;
                        }
                        pending.push({ batch, promise: dispatch(batch) });
                        while (pending.length >= maxInFlight && !cancelled()) await commit();
                    }
                    if (flush) while (pending.length && !cancelled()) await commit();
                };
                const feedRemote = async chunks => {
                    if (!chunks.length || cancelled()) return;
                    const reply = await remote('batch', { chunks });
                    if (cancelled() || cursor < history.startByte) return;
                    remotePending = reply.pending;
                    const formatTime = api().RawFrameParser.formatTime;
                    for (const event of reply.events) {
                        if (event.boundary) { queue.push({ boundary: event.boundary }); continue; }
                        const { reason, bytes, timestamp, metadata } = event;
                        if (metadata.byteOffset < history.startByte) continue;
                        const time = formatTime(timestamp);
                        if (reason !== undefined) {
                            parser.failCount++;
                            parser.onFrameError(reason, time, bytes, metadata);
                        } else {
                            parser.frameCount++;
                            queue.push({ time, bytes, timestamp, metadata });
                        }
                    }
                    await drain();
                };
                try {
                    await yieldControl();
                    if (useRemoteFraming && !cancelled()) await openRemote();
                    let revision = -1;
                    while (!cancelled() && (cursor < history.endByte || revision !== history.revision)) {
                        if (cursor < history.startByte) {
                            reset();
                            if (useRemoteFraming) await openRemote();
                        }
                        const stop = history.endByte; revision = history.revision;
                        let worked = 0, started = performance.now();
                        try {
                            const framing = this.compiled.schema.framing;
                            const minimum = framing.fixedLength ?? Math.max(1, (framing.header?.length ?? 0) + 1);
                            let batch = [], batchBytes = 0;
                            const flushRemote = async () => {
                                await feedRemote(batch);
                                batch = []; batchBytes = 0;
                            };
                            for (const chunk of history.readRange(cursor, stop, { maxSliceBytes: Math.min(useRemoteFraming ? 8192 : 16384, minimum * 256) })) {
                                if (cancelled()) return;
                                cursor = chunk.endByte;
                                const boundary = chunk.streamEnded && cursor !== lastBoundaryByte ? {
                                    arrival: chunk.boundaryArrival ?? chunk.arrival, timestamp: chunk.boundaryTimestamp ?? chunk.timestamp
                                } : null;
                                if (boundary) lastBoundaryByte = cursor;
                                if (useRemoteFraming) {
                                    const { bytes, byteOffset, sourceStartByte, sourceEndByte, order, arrival, timestamp } = chunk;
                                    batch.push({ bytes, stamp: { byteOffset, sourceStartByte, sourceEndByte, order, arrival, timestamp }, boundary });
                                    batchBytes += bytes.length;
                                    if (batch.length >= 256 || batchBytes >= 8192) await flushRemote();
                                } else {
                                    if (chunk.bytes.length) parser.appendData(chunk.bytes, chunk);
                                    if (boundary) {
                                        parser.idleTimeout.expireAt(boundary.arrival);
                                        parser.flushPending();
                                        queue.push({ boundary });
                                    }
                                    await drain();
                                }
                                if (cancelled()) return;
                                worked += chunk.bytes.length;
                                if (worked >= 65536 || performance.now() - started >= 8) {
                                    const progress = { processedBytes: cursor - history.startByte, totalBytes: history.byteLength };
                                    for (const source of this.managed) { source.progress = progress; this.onProgress(source, progress); }
                                    this.service.memory.enforce(); await yieldControl();
                                    if (cancelled()) return;
                                    if (cursor < history.startByte) break;
                                    worked = 0; started = performance.now();
                                }
                            }
                            if (useRemoteFraming) await flushRemote();
                            await drain(true);
                        } catch (error) {
                            if (cursor < history.startByte) {
                                reset();
                                if (useRemoteFraming) await openRemote();
                                continue;
                            }
                            throw error;
                        }
                    }
                    if (cancelled()) return;
                    if (useRemoteFraming) this._setBoundProtocolTail(Math.max(history.startByte, cursor - remotePending), cursor);
                    if (!this.service.paused && this.anchor) {
                        const time = this.anchor.timestamp + this.service.now() - this.anchor.arrival;
                        if (!this.syncBackend.enqueue({ type: 'advance', timestamp: time })) this.syncSource.frames.advance(time);
                    }
                } finally {
                    const closing = remoteOpen ? remote('close').catch(() => {}) : null;
                    if (!cancelled()) {
                        this.rebuilding = false;
                        this.replayQueue = null; this.replayBatches = null; parser.deferDecode = false;
                        parser.onFrameParsed = (record, time, bytes, timestamp, metadata) => this._record(record, time, bytes, timestamp, metadata);
                        this.preserveRecordsThroughByte = null;
                        for (const source of this.managed) {
                            source.rebuilding = false; source.pin = source === this.recordsSource && this.backendProtocolTail &&
                                this.backendProtocolTail.start < this.backendProtocolTail.end ? this.backendProtocolTail.start : null;
                            source.progress = null; this.onProgress(source, null);
                        }
                        if (useRemoteFraming) parser.suspendTimers = false;
                        else if (!this.service.paused) parser.resumeTimers();
                        this.service.memory.enforce(); this.service._prune();
                    }
                    if (closing) await closing;
                    if (!cancelled()) {
                        await this.flushProtocolTable();
                        await Promise.all([...this.managed].map(source => source.frames.flushBackendFormulas?.()));
                    }
                }
            })();
            for (const source of this.managed) { source.ready = work.then(() => source); source.ready.catch(() => {}); }
            return work;
        }
        clear() {
            this.generation++; this.anchor = null; this.running = false; this.rebuilding = false; this.cache.clear(); this.replayQueue = null; this.replayBatches = null;
            this.remoteProtocol = null; this.backendProtocolTail = null;
            this.syncBackend?.reset();
            for (const source of this.managed) {
                source.frames.clear(); source.parser.reset(); source.parser.frameCount = 0; source.parser.failCount = 0;
                source.sampleRate?.reset?.({ keepRate: true });
                source.errors.length = 0; source.errorBytes = 0; source.rebuilding = false; source.pin = null;
                if (source.kind === 'protocol') {
                    source.parser.deferDecode = false;
                    source.parser.suspendTimers = false;
                    source.parser.onFrameParsed = (record, time, bytes, timestamp, metadata) => this._record(record, time, bytes, timestamp, metadata);
                }
            }
        }
        serialize() { return clone(this.config); }
        dispose() {
            this.disposed = true; this.generation++; clearInterval(this.timer); this.cache.clear();
            this.remoteProtocol = null; this.backendProtocolTail = null;
            this.syncBackend?.dispose();
            for (const source of this.managed) source.parser.reset();
        }
    }
    const result = { DataEngine, normalizeDataEngine, preflightDataEngine, resolveProtocolMappingField: mappingField, protocolMappingFields, protocolMappingCatalog, isProtocolMappingField,
        protocolFieldProjection, ENGINE_ARRAY_FIELDS: ARRAY_FIELDS };
    root.SerialPlotter ??= {}; Object.assign(root.SerialPlotter, result);
    if (typeof module !== 'undefined') module.exports = result;
})(globalThis);
