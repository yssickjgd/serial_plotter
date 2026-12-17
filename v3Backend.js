/** Versioned local Python session and transport adapters. */
(function(root) {
    const HEADER_LIMIT = 65536;
    let textEncoder, textDecoder;

    function pythonWorkspaceAddress(value) {
        let address;
        try { address = new URL(value); } catch { /* Report the same local-address error below. */ }
        if (address?.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname) ||
            address.username || address.password)
            throw new Error('请输入终端显示的本地后端地址');
        return new URL('/?engine=v3', address.origin);
    }

    function encodeV3Packet(header, bytes, { align = false } = {}) {
        const fields = (textEncoder ??= new TextEncoder()).encode(JSON.stringify(header));
        const padding = align ? (8 - (4 + fields.length) % 8) % 8 : 0;
        const size = fields.length + padding;
        if (size > HEADER_LIMIT) throw new RangeError('消息头大小无效');
        const input = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const buffer = new ArrayBuffer(4 + size + input.length);
        new DataView(buffer).setUint32(0, size, true);
        const packet = new Uint8Array(buffer);
        packet.set(fields, 4);
        packet.fill(32, 4 + fields.length, 4 + size);
        packet.set(input, 4 + size);
        return buffer;
    }

    function decodeV3Packet(packet) {
        const bytes = ArrayBuffer.isView(packet) ? packet : new Uint8Array(packet);
        if (bytes.byteLength < 6) throw new RangeError('消息头大小无效');
        const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
        if (size < 2 || size > HEADER_LIMIT || size > bytes.byteLength - 4) throw new RangeError('消息头大小无效');
        const header = JSON.parse((textDecoder ??= new TextDecoder()).decode(bytes.subarray(4, 4 + size)));
        if (!header || typeof header !== 'object' || Array.isArray(header)) throw new TypeError('消息头无效');
        return { header, payload: bytes.subarray(4 + size) };
    }

    function* capturePackets(payload, lengths) {
        let offset = 0;
        for (const length of lengths) {
            if (!Number.isSafeInteger(length) || length < 6 || offset + length > payload.length)
                throw new Error('后端采集记录长度无效');
            yield decodeV3Packet(payload.subarray(offset, offset + length));
            offset += Math.ceil(length / 8) * 8;
        }
        if (offset !== payload.length) throw new Error('后端采集记录长度不一致');
    }

    function decodePcmChannels(payload, countChannels) {
        const pcm = payload.byteOffset % 4 ? payload.slice() : payload;
        const values = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
        const count = values.length / countChannels;
        if (!Number.isInteger(count) || !count) return null;
        const channels = Array.from({ length: countChannels }, () => new Float32Array(count));
        for (let i = 0; i < count; i++) for (let ch = 0; ch < channels.length; ch++)
            channels[ch][i] = values[i * channels.length + ch];
        return channels;
    }

    function decodeProbeChannels(payload, { channels: channelCount, count, deviceTicks }) {
        if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 128 ||
            !Number.isInteger(count) || count < 1 || count > 4096 ||
            payload.byteLength !== count * (channelCount + 1 + Number(Boolean(deviceTicks))) * 8)
            throw new RangeError('探针采样块长度无效');
        const aligned = payload.byteOffset % 8 ? payload.slice() : payload;
        const view = new Float64Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 8);
        const dataEnd = count * channelCount;
        const channels = Array.from({ length: channelCount }, () => new Float64Array(count));
        for (let i = 0; i < count; i++) for (let ch = 0; ch < channelCount; ch++)
            channels[ch][i] = view[i * channelCount + ch];
        return { channels, timestamps: view.slice(dataEnd, dataEnd + count),
            deviceTicks: deviceTicks ? view.slice(dataEnd + count) : null };
    }

    const analysisTypes = Object.fromEntries([
        ['u1', Uint8Array], ['i1', Int8Array], ['u2', Uint16Array], ['i2', Int16Array],
        ['u4', Uint32Array], ['i4', Int32Array], ['u8', BigUint64Array], ['i8', BigInt64Array],
        ['f4', Float32Array], ['f8', Float64Array]
    ]);
    const analysisCodes = new Map(Object.entries(analysisTypes).map(([type, constructor]) => [constructor, type]));
    analysisCodes.set(Uint8ClampedArray, 'u1');
    const analysisMetadataLimit = 32 * 1048576, analysisBodyLimit = 448 * 1048576;
    const remoteTextEncodings = new Set(['utf-8', 'ascii', 'utf-16le', 'utf-16be', 'windows-1252']);

    function encodeAnalysisJob(value) {
        const chunks = [];
        let length = 0;
        function visit(item) {
            if (ArrayBuffer.isView(item)) {
                const type = analysisCodes.get(item.constructor);
                if (!type) throw new TypeError('任务数组类型无效');
                const size = item.BYTES_PER_ELEMENT;
                const offset = Math.ceil(length / size) * size;
                length = offset + item.byteLength;
                if (length > analysisBodyLimit) throw new RangeError('任务数据过大');
                chunks.push([offset, new Uint8Array(item.buffer, item.byteOffset, item.byteLength)]);
                return { $v3: 'array', type, offset, length: item.length };
            }
            if (typeof item === 'bigint') return { $v3: 'integer', value: item.toString() };
            if (typeof item === 'number' && !Number.isFinite(item))
                return { $v3: Number.isNaN(item) ? 'nan' : item > 0 ? 'inf' : '-inf' };
            if (Object.is(item, -0)) return { $v3: '-zero' };
            if (Array.isArray(item)) return item.map(visit);
            if (item && typeof item === 'object') {
                const fields = Object.entries(item).filter(([, data]) => data !== undefined)
                    .map(([key, data]) => [key, visit(data)]);
                return Object.hasOwn(item, '$v3') ? { $v3: 'object', value: fields } : Object.fromEntries(fields);
            }
            return item;
        }
        const fields = (textEncoder ??= new TextEncoder()).encode(JSON.stringify(visit(value)));
        const start = Math.ceil((4 + fields.length) / 8) * 8;
        if (start - 4 > analysisMetadataLimit || start + length > analysisBodyLimit)
            throw new RangeError('任务数据过大');
        const packet = new Uint8Array(start + length);
        new DataView(packet.buffer).setUint32(0, start - 4, true);
        packet.set(fields, 4);
        packet.fill(32, 4 + fields.length, start);
        for (const [offset, bytes] of chunks) packet.set(bytes, start + offset);
        return packet.buffer;
    }

    function decodeAnalysisJob(buffer, byteOffset = 0, byteLength = buffer.byteLength) {
        if (ArrayBuffer.isView(buffer)) {
            const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset + byteOffset, byteLength);
            return bytes.byteOffset % 8 ? decodeAnalysisJob(bytes.slice().buffer) :
                decodeAnalysisJob(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
        if (byteLength < 8 || byteLength > analysisBodyLimit) throw new RangeError('任务数据大小无效');
        const size = new DataView(buffer, byteOffset, byteLength).getUint32(0, true), start = size + 4;
        if (size < 2 || size > analysisMetadataLimit || start > byteLength || (byteOffset + start) % 8)
            throw new RangeError('任务元数据大小无效');
        function visit(item) {
            if (Array.isArray(item)) return item.map(visit);
            if (item == null || typeof item !== 'object') return item;
            if (!Object.hasOwn(item, '$v3'))
                return Object.fromEntries(Object.entries(item).map(([key, data]) => [key, visit(data)]));
            switch (item.$v3) {
                case 'array': {
                    const { type, offset, length } = item;
                    const constructor = Object.hasOwn(analysisTypes, type) && analysisTypes[type];
                    const stride = constructor?.BYTES_PER_ELEMENT;
                    if (!stride || !Number.isSafeInteger(offset) || offset < 0 || offset % stride ||
                        !Number.isSafeInteger(length) || length < 0 || offset + length * stride > byteLength - start)
                        throw new RangeError('任务数组位置或类型无效');
                    return new constructor(buffer, byteOffset + start + offset, length);
                }
                case 'object': return Object.fromEntries(item.value.map(([key, data]) => [key, visit(data)]));
                case 'integer': return BigInt(item.value);
                case 'nan': return NaN;
                case 'inf': return Infinity;
                case '-inf': return -Infinity;
                case '-zero': return -0;
                default: throw new TypeError('任务值类型无效');
            }
        }
        return visit(JSON.parse((textDecoder ??= new TextDecoder()).decode(new Uint8Array(buffer, byteOffset + 4, size))));
    }

    function projectionBody(header, payload) {
        const bytes = payload.subarray(header.rawFollow?.resultStart ?? header.protocol.resultStart, header.rawLineCuts?.start);
        return bytes.byteOffset % 8 ? bytes.slice() : bytes;
    }

    function compatibleProjection(header, source) {
        const meta = header.protocol, follow = header.rawFollow;
        return { hasProtocol: meta && !source.restoreProtocolFormat && meta.revision === source.protocolRevision,
            hasFollow: follow && !source.restoreRawFollow && follow.revision === source.rawFollowRevision };
    }

    function compactAnalysisTask(task) {
        const pack = (snapshot, includeGrid) => {
            const { segments, ...events } = snapshot;
            if (!includeGrid) return events;
            const grid = new Float64Array(segments.length * 3);
            for (let i = 0; i < segments.length; i++) {
                const { first, time, step } = segments[i];
                grid[i * 3] = first; grid[i * 3 + 1] = time; grid[i * 3 + 2] = step;
            }
            return { ...events, grid };
        };
        if (task.workspacePair) return { ...task, workspacePair: task.workspacePair.map((snapshot, i) => pack(snapshot, i === 0)) };
        if (task.workspaceSamples) return { ...task, workspaceSamples: pack(task.workspaceSamples, true) };
        return task.kind === 'trajectory' ? { ...task, packTrajectory: true } : task;
    }

    const nativeProtocolScalars = new Set(['uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32',
        'uint64', 'int64', 'float32', 'float64', 'bool', 'bytes', 'reserved', 'fixed', 'checksum']);
    function mayDecodeProtocolOnBackend(schema) {
        if (schema?.schemaVersion !== 3 || schema.symbolVersion !== 3 || schema.messages?.length !== 1 ||
            schema.rules?.length || Object.keys(schema.structures ?? {}).length) return false;
        const message = schema.messages[0], fields = message?.fields;
        if (!Array.isArray(fields) || Object.keys(message).some(key => !['id', 'name', 'byteLength', 'fields'].includes(key)))
            return false;
        const pending = [...fields];
        while (pending.length) {
            const field = pending.pop();
            if (field?.type === 'struct' && Array.isArray(field.fields)) pending.push(...field.fields);
            else if (!nativeProtocolScalars.has(field?.type)) return false;
        }
        return true;
    }

    const scriptUrl = root.document?.currentScript?.src;
    const defaultDecoderWorker = scriptUrl && typeof root.Worker === 'function'
        ? name => new root.Worker(new URL('v3DecodeWorker.js', scriptUrl), { name }) : null;
    const timestamp = () => performance.timeOrigin + performance.now();
    const captureDecodeBytes = 64 * 1024, captureDecodeRecords = 64;
    const analysisDecodeBytes = 256 * 1024, analysisDecodeMetadata = 16 * 1024;
    const liveAnalysisRequestLimit = 64 * 1024;

    class BackendDecoder {
        constructor(name, createWorker) {
            this.name = name;
            this.createWorker = createWorker;
            this.pending = new Map();
            this.nextId = 0;
        }

        start() {
            if (!this.createWorker || this.worker) return;
            try {
                const worker = this.worker = this.createWorker(this.name);
                worker.onmessage = ({ data }) => {
                    if (this.worker !== worker) return;
                    if (data.ready) { this.ready = true; return; }
                    const job = this.pending.get(data.id);
                    if (!job) return;
                    this.pending.delete(data.id);
                    if (job.timing && data.timing) root.SerialPlotter.onBrowserWorkerTiming?.({
                        worker: this.name, ...job.timing, ...data.timing, delivered: timestamp(), failed: Boolean(data.error)
                    });
                    if (data.error) job.reject(Object.assign(new Error(data.error.message), data.error));
                    else job.resolve(data.result);
                };
                worker.onerror = worker.onmessageerror = () => {
                    if (this.worker === worker) this.stop();
                };
            } catch {
                this.stop();
            }
        }

        stop() {
            this.ready = false;
            this.createWorker = null;
            this.worker?.terminate();
            this.worker = null;
            for (const job of this.pending.values()) job.reject(new Error('后端数据解码线程已停止'));
            this.pending.clear();
        }

        post(kind, operation, buffer, options) {
            this.start();
            if (!this.ready) return null;
            const id = ++this.nextId;
            const timing = root.SerialPlotter?.onBrowserWorkerTiming
                ? { operation, sent: timestamp(), pending: this.pending.size } : null;
            const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, timing }));
            try {
                this.worker.postMessage({ id, kind, operation, buffer, options, profile: Boolean(timing) }, [buffer]);
            } catch {
                this.pending.delete(id);
                return null;
            }
            return result;
        }
    }

    class PythonBackendClient {
        constructor({ WebSocketClass = root.WebSocket, fetchRequest = root.fetch?.bind(root), onState = () => {},
            createDecoderWorker = defaultDecoderWorker } = {}) {
            Object.assign(this, { WebSocketClass, fetchRequest, onState, state: 'browser', session: null, socket: null });
            this.pending = new Map();
            this.sources = new Map();
            this.unsupportedProtocols = new WeakSet();
            this.stftClosures = null;
            this.nextId = 0;
            this.analysisDecoder = new BackendDecoder('backend-analysis-decode', createDecoderWorker);
            this.captureDecoder = new BackendDecoder('backend-capture-decode', createDecoderWorker);
        }

        setState(state, detail) {
            if (state === this.state) return;
            this.state = state;
            if (this.stftClosures?.retryTimer != null) {
                clearTimeout(this.stftClosures.retryTimer);
                this.stftClosures.retryTimer = null;
            }
            if (this.stftClosures?.session !== this.session || state === 'browser') this.stftClosures = null;
            if (state === 'bound') void this.flushStftClosures();
            this.onState(state, detail);
        }

        async bind(base, code, { beforeActivate, takeover = false } = {}) {
            if (this.socket) throw new Error('本地后端连接正在使用');
            const address = new URL('/api/v3/session', base);
            if (!['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname))
                throw new Error('本地后端地址必须指向本机');
            this.analysisDecoder.start();
            this.captureDecoder.start();
            const ws = this.socket = new this.WebSocketClass(address.href.replace(/^http/, 'ws'));
            ws.binaryType = 'arraybuffer';
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { ws.close(); reject(new Error('本地后端连接超时')); }, 4000);
                ws.onopen = () => { clearTimeout(timer); resolve(); };
                ws.onmessage = ({ data }) => this.receive(ws, data);
                ws.onclose = () => {
                    clearTimeout(timer);
                    this.closeSocket(ws);
                    reject(new Error('本地后端连接断开'));
                };
            });
            let paired = false;
            try {
                const { header: reply } = await this.request({ cmd: 'pair', code, resume: this.session, takeover,
                    captureReplay: true, captureFeed: true, rawLineProjection: true });
                paired = true;
                if (beforeActivate) await beforeActivate();
                if (ws !== this.socket || ws.readyState !== 1) throw new Error('本地后端连接断开');
                const resumed = Boolean(this.session && this.session === reply.session);
                const freshCapture = resumed && this.clearCaptureOnResume &&
                    (reply.captureReplay?.retention === true || reply.captureReplay?.pending === true);
                if (freshCapture) {
                    const cutoff = Date.now();
                    // Clear retained packets before a source can receive the first replay response.
                    await this.request({ cmd: 'capture-clear', reason: 'reload' });
                    this.clearedAt = cutoff;
                    this.clearCaptureOnResume = false;
                    if (ws !== this.socket || ws.readyState !== 1) throw new Error('本地后端连接断开');
                }
                if (!resumed) {
                    this.clearedAt = undefined;
                    this.clearCaptureOnResume = false;
                }
                this.session = reply.session;
                this.instance = reply.instance;
                this.base = base;
                this.analysisKinds = new Set(reply.analysisKinds);
                this.protocolKernel = reply.protocolKernel === true;
                this.rawFollowKernel = reply.rawFollowKernel === true;
                this.strictCaptureProjection = reply.strictCaptureProjection === true;
                this.workspaceCaptureReads = reply.workspaceCaptureReads === true;
                this.workspaceCollectSocket = reply.workspaceCollectSocket === true;
                this.stftReadSocket = reply.stftReadSocket === true;
                this.captureArchive = Boolean(reply.captureReplay);
                this.captureRetention = reply.captureReplay?.retention === true;
                this.captureFeed = reply.captureReplay?.feed === true;
                this.captureDeliveryThrough = reply.captureReplay?.deliveryCutoff === true ? new Map() : null;
                this.replaying = reply.captureReplay?.pending === true;
                this.replayPendingStreams = null;
                this.setState('bound', { freshCapture });
                if (this.replaying) await this.replayCapture(ws, reply.sources ?? [], reply.captureReplay.fairSources === true, freshCapture);
                else for (const item of reply.sources ?? []) this.sources.get(item.id)?.restore(item);
                return reply;
            } catch (error) {
                if (paired && !this.session && ws === this.socket)
                    await this.request({ cmd: 'release' }, undefined, { timeout: 1500 }).catch(() => {});
                ws.close();
                this.closeSocket(ws);
                throw error;
            } finally {
                if (this.replaying) {
                    this.replaying = false;
                    this.replayPendingStreams = null;
                    this.onCaptureReplay?.(null);
                    for (const source of this.sources.values()) source.completeReplayFormat();
                }
                if (ws === this.socket) this.startCaptureFeed();
            }
        }

        async replayCapture(socket, sources, fairSources = false, freshCapture = false) {
            let cursors = {};
            const active = new Map();
            for (const item of sources) {
                const source = this.sources.get(item.id);
                if (!source) continue;
                cursors[item.stream] = await source.prepareReplay(item);
                active.set(item.stream, [source, item]);
            }
            let processed = 0;
            for (;;) {
                const { header, payload } = await this.request({ cmd: 'capture-replay', cursors,
                    ...(fairSources && { fairSources }) });
                // Legacy servers push live events immediately after the final replay response.
                await this.applyCaptureBatch(socket, header, payload, active, !header.live || this.captureFeed);
                processed += header.lengths.length;
                cursors = header.cursors;
                this.replayPendingStreams = new Set([...active.keys()].filter(stream => header.heads?.[stream] > cursors[stream]));
                if (header.live) {
                    for (const [stream, [source, item]] of active) {
                        const state = header.states ? header.states[stream] ?? 'disconnected' : item.state;
                        source.finishReplay(state, cursors[stream]);
                    }
                    const pending = [...active.values()].map(([source]) => source.projectionDrain?.()).filter(Boolean);
                    if (pending.length) {
                        this.onCaptureReplay?.({ processed, pending: 0, ...(freshCapture && { freshCapture }) });
                        await Promise.all(pending);
                    }
                    return;
                }
                const pending = Object.entries(header.heads).reduce((count, [stream, head]) => count + head - cursors[stream], 0);
                this.onCaptureReplay?.({ processed, pending, ...(freshCapture && { freshCapture }) });
            }
        }

        async applyCaptureBatch(socket, header, payload, active, mayYield) {
            if (socket !== this.socket) throw new Error('交付采集数据时后端已掉线');
            // Legacy replay may receive pushed live messages immediately after this batch.
            let decode;
            if (mayYield && header.lengths.length && (this.replaying || payload.byteLength >= captureDecodeBytes ||
                header.lengths.length >= captureDecodeRecords)) {
                const sources = new Map([...active].map(([stream, [source]]) => [stream, {
                    protocolRevision: source.protocolRevision, restoreProtocolFormat: source.restoreProtocolFormat,
                    rawFollowRevision: source.rawFollowRevision, restoreRawFollow: source.restoreRawFollow
                }]));
                decode = this.captureDecoder.post('capture', 'capture-batch', payload.buffer, {
                    byteOffset: payload.byteOffset, byteLength: payload.byteLength, lengths: header.lengths, sources
                });
            }
            const packets = decode ? await decode : capturePackets(payload, header.lengths);
            if (socket !== this.socket) throw new Error('交付采集数据时后端已掉线');
            for (const [stream, cursor] of Object.entries(header.cleared ?? {})) {
                const source = active.get(stream)?.[0];
                if (source?.stream === stream) source.lastCursor = Math.max(cursor, source.lastCursor ?? 0);
            }
            for (const stream of header.gaps) {
                const source = active.get(stream)?.[0], cursor = header.floors[stream] - 1;
                if (source?.stream === stream && cursor > (source.lastCursor ?? 0)) source.replayGap(cursor);
            }
            let started = performance.now();
            for (const packet of packets) {
                active.get(packet.header.stream)?.[0].receive(packet.header, packet.payload, true, decode ? packet : undefined);
                if (mayYield && performance.now() - started >= 6) {
                    await new Promise(resolve => root.setTimeout(resolve, 0));
                    if (socket !== this.socket) throw new Error('交付采集数据时后端已掉线');
                    started = performance.now();
                }
            }
            if (this.captureDeliveryThrough && header.deliveredThrough) {
                this.captureDeliveryThrough = new Map(Object.entries(header.deliveredThrough));
                this.onCaptureDelivery?.();
            }
        }

        startCaptureFeed() {
            const socket = this.socket;
            if (!this.captureFeed || !socket || this.replaying || this.captureFeedSocket === socket) return;
            this.captureFeedSocket = socket;
            void this.readCaptureFeed(socket).catch(() => {
                if (socket === this.socket && !this.releasing) socket.close(4011, 'Capture feed interrupted');
            }).finally(() => {
                if (this.captureFeedSocket === socket) this.captureFeedSocket = null;
            });
        }

        async readCaptureFeed(socket) {
            while (socket === this.socket && !this.releasing) {
                const active = new Map();
                for (const source of this.sources.values()) {
                    if (source.stream && !source.opening) active.set(source.stream, [source]);
                }
                if (!active.size) return;
                const cursors = Object.fromEntries([...active].map(([stream, [source]]) => [stream, source.lastCursor ?? 0]));
                const { header, payload } = await this.request({ cmd: 'capture-next', cursors });
                await this.applyCaptureBatch(socket, header, payload, active, true);
            }
        }

        request(header, bytes, { timeout = 10000, signal } = {}) {
            if (signal?.aborted) return Promise.reject(signal.reason);
            const ws = this.socket;
            if (ws?.readyState !== 1) return Promise.reject(new Error('本地后端未在线'));
            const id = ++this.nextId;
            return new Promise((resolve, reject) => {
                const finish = (ok, value) => {
                    this.pending.delete(id);
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', abort);
                    if (ok) resolve(value);
                    else reject(value);
                };
                const abort = () => finish(false, signal.reason);
                const timer = setTimeout(() => finish(false, new Error('本地后端响应超时')), timeout);
                this.pending.set(id, finish);
                signal?.addEventListener('abort', abort, { once: true });
                try {
                    const packet = { ...header, id };
                    ws.send(bytes ? encodeV3Packet(packet, bytes, {
                        align: header.cmd === 'workspace-collect' || header.cmd === 'spectrogram-read'
                    }) : JSON.stringify(packet));
                } catch (error) { finish(false, error); }
            });
        }

        receive(ws, data) {
            if (ws !== this.socket) return;
            try {
                const packet = typeof data === 'string' ? { header: JSON.parse(data) } : decodeV3Packet(data);
                const { header, payload } = packet;
                if (Number.isSafeInteger(header.id)) {
                    const pending = this.pending.get(header.id);
                    if (!pending) return;
                    pending(header.ok === true, header.ok ? packet : Object.assign(new Error(header.error), { code: header.code }));
                } else if (header.source) this.sources.get(header.source)?.receive(header, payload);
            } catch {
                ws.close(1002, 'Invalid message');
            }
        }

        closeSocket(ws) {
            if (ws !== this.socket) return;
            this.socket = null;
            for (const pending of this.pending.values()) pending(false, new Error('本地后端连接断开'));
            if (this.session && !this.releasing) {
                for (const source of this.sources.values()) source.detached();
                this.setState('offline');
            }
        }

        async fallback() {
            const { session, base } = this;
            this.releasing = true;
            try {
                let response;
                if (session && base && this.fetchRequest) {
                    // Release control must still work when the acquisition WebSocket is congested or closing.
                    try {
                        response = await this.fetchRequest(new URL('/api/v3/release', base), {
                            method: 'POST', headers: { Authorization: 'Bearer ' + session },
                            signal: AbortSignal.timeout(this.socket ? 12000 : 1800), redirect: 'error'
                        });
                    } catch (error) {
                        if (this.socket?.readyState === 1) throw error;
                    }
                }
                if (this.socket?.readyState === 1 && !response?.ok && response?.status !== 403)
                    await this.request({ cmd: 'release' });
                else if (response && !response.ok && ![403, 404, 405].includes(response.status))
                    throw new Error('本地后端未能释放会话');
                this.session = null;
                this.socket?.close();
                this.setState('browser');
            } finally {
                this.releasing = false;
                if (this.session && !this.socket) {
                    for (const source of this.sources.values()) source.detached();
                    this.setState('offline');
                }
            }
        }

        async list(kind) {
            const { header } = await this.request({ cmd: 'list', kind });
            return header.devices;
        }

        configureCaptureRetention(maxBytes, maxFrames) {
            return this.captureRetention && this.state === 'bound'
                ? this.request({ cmd: 'capture-retention', maxBytes, maxFrames }) : Promise.resolve();
        }

        clearCaptureHistory() {
            return this.captureRetention && this.state === 'bound'
                ? this.request({ cmd: 'capture-clear', reason: 'manual' }) : Promise.resolve();
        }

        supportsAnalysis(task) {
            if (!this.analysisKinds?.has(task.kind)) return false;
            if (this.protocolKernel && ['protocol-decode', 'monitor-search', 'text-count',
                'text-prepare', 'text-export'].includes(task.kind)) return true;
            if (task.kind === 'protocol-decode')
                return !this.unsupportedProtocols.has(task.schema) && mayDecodeProtocolOnBackend(task.schema);
            if (['text-count', 'text-prepare', 'text-export'].includes(task.kind))
                return remoteTextEncodings.has(task.encoding ?? 'utf-8');
            if (task.kind !== 'monitor-search') return true;
            if (task.schema || !task.search) return false;
            const search = task.search ?? {}, encoding = search.encoding ?? 'utf-8';
            if (['number', 'hex', 'ascii'].includes(search.kind)) return true;
            return search.kind === 'text' && remoteTextEncodings.has(encoding) && (search.caseSensitive !== false ||
                encoding === 'ascii' && search.pattern?.every(char => /^[\x00-\x7f]$/.test(char)));
        }

        flushStftClosures() {
            const queue = this.stftClosures, { socket, session } = this;
            if (this.state !== 'bound' || !queue?.ids.size || queue.session !== session) return;
            if (queue.flight && queue.flight.socket === socket) return queue.flight.promise;
            clearTimeout(queue.retryTimer);
            queue.retryTimer = null;
            const flight = queue.flight = { socket };
            const connected = () => this.state === 'bound' && this.socket === socket && this.stftClosures === queue;
            flight.promise = (async () => {
                try {
                    for (const subscriptionId of queue.ids) {
                        if (!connected()) return;
                        try { await this.requestAnalysis({ kind: 'spectrogram-close', subscriptionId }); }
                        catch (error) {
                            if (connected() && (error?.code === 'busy' || error instanceof TypeError)) {
                                queue.retryTimer = setTimeout(() => {
                                    queue.retryTimer = null;
                                    void this.flushStftClosures();
                                }, 500);
                            }
                            return;
                        }
                        queue.ids.delete(subscriptionId);
                    }
                } finally {
                    if (queue.flight === flight) queue.flight = null;
                }
            })();
            return flight.promise;
        }

        async runAnalysis(task, { signal } = {}) {
            const { session, socket } = this;
            if (task.kind === 'spectrogram-close' && session && typeof task.subscriptionId === 'string') {
                if (this.stftClosures?.session !== session) this.stftClosures = { session, ids: new Set() };
                this.stftClosures.ids.add(task.subscriptionId);
                await this.flushStftClosures();
                return {};
            }
            if (task.kind === 'spectrogram-open' && this.stftClosures?.ids.size) {
                await this.flushStftClosures();
                if (socket !== this.socket || session !== this.session) throw new Error('本地后端会话已更换');
            }
            return this.requestAnalysis(task, signal);
        }

        async requestAnalysis(task, signal) {
            if (this.state !== 'bound') throw new Error('本地后端未在线');
            const { session, socket } = this;
            const started = performance.now();
            const body = encodeAnalysisJob(compactAnalysisTask(task));
            const encoded = performance.now();
            if (this.stftReadSocket && task.kind === 'spectrogram-read' && Number.isSafeInteger(task.latestFirst) &&
                task.requestFirst == null && task.requestEnd == null && body.byteLength <= liveAnalysisRequestLimit) {
                try {
                    const { header, payload } = await this.request({ cmd: 'spectrogram-read' }, new Uint8Array(body), { signal });
                    if (session !== this.session || socket !== this.socket) throw new Error('本地后端会话已更换');
                    const result = decodeAnalysisJob(payload);
                    this.onAnalysisTiming?.({ kind: task.kind, started, encodeMs: encoded - started,
                        totalMs: performance.now() - started, inputBytes: body.byteLength, outputBytes: payload.byteLength,
                        computeMs: header.computeMs });
                    return result;
                } catch (error) {
                    if (error.code !== 'spectrogram-read-http') throw error;
                }
            }
            if (this.workspaceCollectSocket && task.kind === 'workspace-sync' && task.operation === 'collect' &&
                task.since && Number.isFinite(task.cutoff) && !task.boundaries && !task.inputPending &&
                body.byteLength <= liveAnalysisRequestLimit) {
                try {
                    const { header, payload } = await this.request({ cmd: 'workspace-collect' }, new Uint8Array(body), { signal });
                    if (session !== this.session || socket !== this.socket) throw new Error('本地后端会话已更换');
                    const result = decodeAnalysisJob(payload);
                    this.onAnalysisTiming?.({ kind: task.kind, started, encodeMs: encoded - started,
                        totalMs: performance.now() - started, inputBytes: body.byteLength, outputBytes: payload.byteLength,
                        computeMs: header.computeMs });
                    return result;
                } catch (error) {
                    if (error.code !== 'workspace-collect-http') throw error;
                    // The cursor lets HTTP retrieve the same delta after a large reply.
                }
            }
            const response = await this.fetchRequest(new URL('/api/v3/analysis', this.base), {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + session, 'Content-Type': 'application/octet-stream' },
                body,
                signal
            });
            if (!response.ok) {
                const detail = await response.json().catch(() => ({}));
                if (response.status === 403 && detail.code === 'analysis-session-inactive' &&
                    socket && socket === this.socket && session === this.session && !this.releasing) {
                    // The HTTP rejection can arrive before the WebSocket close event.
                    socket.close();
                    this.closeSocket(socket);
                }
                if (detail.code === 'protocol-schema-unsupported' && task.kind === 'protocol-decode')
                    this.unsupportedProtocols.add(task.schema);
                throw Object.assign(new Error(detail.error || `后端分析请求失败 (${response.status})`),
                    { code: detail.code });
            }
            const buffer = await response.arrayBuffer();
            const outputBytes = buffer.byteLength;
            const current = () => session === this.session && (socket === this.socket || task.kind === 'spectrogram-open');
            // An STFT open reply from the same session still identifies a subscription to close after a reconnect.
            if (!current()) throw new Error('本地后端会话已更换');
            // Small responses are cheaper to decode here than to schedule another page callback.
            const metadata = outputBytes >= 4 ? new DataView(buffer).getUint32(0, true) : 0;
            const decode = (metadata >= analysisDecodeMetadata || outputBytes >= analysisDecodeBytes ||
                outputBytes >= captureDecodeBytes && task.kind === 'workspace-sync' && task.operation === 'collect') &&
                this.analysisDecoder.post('analysis', task.operation ? task.kind + '/' + task.operation : task.kind, buffer);
            const result = decode ? await decode : decodeAnalysisJob(buffer);
            if (!current()) throw new Error('本地后端会话已更换');
            this.onAnalysisTiming?.({ kind: task.kind, started, encodeMs: encoded - started,
                totalMs: performance.now() - started, inputBytes: body.byteLength, outputBytes,
                computeMs: Number(response.headers.get('Server-Timing')?.split('=')[1]) });
            if (task.kind === 'text-prepare') result.layouts = new Map(result.layouts);
            if (task.kind === 'trajectory') return result.map(({ pair, limits, stride, points, samples }) => {
                const origins = stride === 6 || stride === 9;
                const expand = values => Array.from({ length: values.length / stride }, (_, index) => {
                    const i = index * stride;
                    const point = { x: values[i], y: values[i + 1], time: values[i + 2],
                        segment: values[i + 3], seq: values[i + 4], recovered: origins && Boolean(values[i + 5]) };
                    if (stride >= 8) {
                        const p = i + 5 + Number(origins), sx = values[p], sy = values[p + 1];
                        Object.assign(point, { sx, sy, key: Math.round(sx) + ',' + Math.round(sy) });
                        if (values[p + 2]) point.move = true;
                    }
                    return point;
                });
                return { pair, limits, points: expand(points), samples: expand(samples) };
            });
            return result;
        }

        async decodeArrayBatch({ bytes, frameLength, headerLength, channels, type, littleEndian }) {
            const { header, payload } = await this.request({
                cmd: 'decode-array-batch', frameLength, headerLength, channels, type, littleEndian
            }, bytes);
            const samples = bytes.length / frameLength * channels;
            if (header.samples !== samples || !payload || payload.byteLength !== samples * 8)
                throw new Error('后端返回的数值数组长度与原始帧不一致');
            const aligned = payload.byteOffset % 8 ? payload.slice() : payload;
            return new Float64Array(aligned.buffer, aligned.byteOffset, samples);
        }
    }

    class PythonSource {
        constructor(client, id) {
            this.client = client;
            this.id = id;
            this.connected = false;
            this.visible = true;
            this.arrayRevision = 0;
            this.rawRevision = 0;
            this.protocolRevision = 0;
            this.rawFollowRevision = 0;
            client.sources.set(id, this);
        }
        onData(callback) { this.bytesCallback = callback; }
        onTx(callback) { this.txCallback = callback; }
        onArrayIdle(callback) { this.arrayIdleCallback = callback; }
        onRawIdle(callback) { this.rawIdleCallback = callback; }
        onProtocolIdle(callback) { this.protocolIdleCallback = callback; }
        onRawFollowIdle(callback) { this.rawFollowIdleCallback = callback; }
        onAudio(callback) { this.audioCallback = callback; }
        onStatusChange(callback) { this.statusCallback = callback; }
        setArrayFormatProvider(provider, rawProvider, protocolProvider, rawFollowProvider) {
            this.arrayFormatProvider = provider;
            this.rawFormatProvider = rawProvider;
            this.protocolFormatProvider = protocolProvider;
            this.rawFollowFormatProvider = rawFollowProvider;
        }
        onRestoreAudio(callback) { this.restoreAudio = callback; }
        onProjectionDrain(callback) { this.projectionDrain = callback; }

        arraySpecification() {
            const format = this.arrayFormatProvider?.();
            return format ? { revision: ++this.arrayRevision, format } : null;
        }

        rawSpecification() {
            const format = this.rawFormatProvider?.();
            return format ? { revision: ++this.rawRevision, format } : null;
        }

        protocolSpecification() {
            const format = this.client.protocolKernel && this.protocolFormatProvider?.();
            return format ? { revision: ++this.protocolRevision, format } : null;
        }

        rawFollowSpecification() {
            const format = this.client.rawFollowKernel && this.rawFollowFormatProvider?.();
            return format ? { revision: ++this.rawFollowRevision, format } : null;
        }

        refreshArrayFormat() {
            if (!this.connected || this.client.state !== 'bound' || this.client.replaying) return Promise.resolve();
            const specification = this.arraySpecification();
            const rawSpecification = this.rawSpecification();
            const protocolSpecification = this.protocolSpecification();
            const rawFollowSpecification = this.rawFollowSpecification();
            this.restoreFormat = this.restoreRawFormat = this.restoreProtocolFormat = this.restoreRawFollow = false;
            return this.client.request({ cmd: 'array-format', source: this.id,
                specification, rawSpecification, protocolSpecification, rawFollowSpecification });
        }

        async connect(settings, configureAudio) {
            this.opening = true;
            this.early = [];
            try {
                const visible = this.visible;
                const { header } = await this.client.request({ cmd: 'open', source: this.id,
                    settings: { ...settings, visible, arrayFormat: this.arraySpecification(), rawFormat: this.rawSpecification(),
                        protocolFormat: this.protocolSpecification(), rawFollowFormat: this.rawFollowSpecification() } }, undefined,
                { timeout: settings.mode === 'probe' ? 360000 : 10000 });
                if (this.stream !== header.stream) this.lastCursor = 0;
                this.stream = header.stream;
                this.info = header.info;
                if (this.info && configureAudio) await configureAudio(this.info);
                this.connected = true;
                this.reconnecting = false;
                if (this.visible !== visible) await this.client.request({ cmd: 'visibility', source: this.id, visible: this.visible });
                this.statusCallback?.(true);
                this.opening = false;
                for (const packet of this.early) this.receive(...packet);
            } catch (error) {
                if (this.client.state === 'bound') await this.client.request({ cmd: 'close', source: this.id }).catch(() => {});
                this.statusCallback?.(false, error);
                throw error;
            } finally {
                this.opening = false;
                this.early = null;
                this.client.startCaptureFeed?.();
            }
        }

        receive(header, payload, replay = false, decoded) {
            if (this.opening) {
                if (this.early.length < 64) this.early.push([header, payload, replay, decoded]);
                return;
            }
            if (header.stream !== this.stream) return;
            if (Number.isSafeInteger(header.cursor)) {
                if (header.cursor <= (this.lastCursor ?? 0)) return;
                if (replay && header.cursor > (this.lastCursor ?? 0) + 1) this.replayGap(header.cursor - 1);
                this.lastCursor = header.cursor;
            }
            if (header.event === 'source') {
                const cause = header.error ? new Error(header.error) : undefined;
                if (header.state === 'reconnecting') {
                    const gap = !this.reconnecting;
                    this.connected = this.reconnecting = true;
                    this.statusCallback?.(true, cause, { reconnecting: true, gap, timestamp: header.timestamp });
                } else if (header.recovered && header.state === 'connected') {
                    this.info = header.info ?? this.info;
                    this.connected = true;
                    this.reconnecting = false;
                    this.statusCallback?.(true, undefined, { recovered: true });
                } else if (['error', 'disconnected'].includes(header.state)) {
                    this.connected = this.reconnecting = false;
                    this.statusCallback?.(false, cause);
                } else if (replay && !this.connected && ['connected', 'listening'].includes(header.state)) {
                    this.connected = true;
                    this.statusCallback?.(true);
                }
                return;
            }
            const captureTime = header.encoding === 'probe-f64' && header.clock === 'mcu'
                ? header.timing?.arrivedAt : header.timestamp;
            if (captureTime < this.client.clearedAt) return;
            if (header.event === 'tx') {
                this.txCallback?.(payload, header.timestamp);
                return;
            }
            if (!this.connected || !this.visible) return;
            const strict = this.client.strictCaptureProjection;
            const timestamp = header.timestamp ?? Date.now();
            const stamp = { timestamp, arrival: timestamp - performance.timeOrigin,
                transportSequence: header.sequence };
            if (header.event === 'bytes') {
                const array = header.array;
                const rawLineCuts = header.rawLineCuts;
                const lines = rawLineCuts ? { ...rawLineCuts, bytes: payload.subarray(rawLineCuts.start) } : undefined;
                if (rawLineCuts) payload = payload.subarray(0, rawLineCuts.start);
                const rawSize = array?.bytes ?? header.protocol?.bytes ?? header.rawFollow?.bytes;
                const raw = rawSize == null ? payload : payload.subarray(0, rawSize);
                const { protocol, follow } = this.decodeProjection(header, payload, decoded);
                if (header.rawFollow) payload = payload.subarray(0, header.rawFollow.resultStart);
                let numeric;
                if (array && !this.restoreFormat && array.revision === this.arrayRevision) {
                    const rowStart = Math.ceil(array.bytes / 8) * 8, end = rowStart + array.rows * 12;
                    if (end <= array.valuesStart && array.valuesStart <= payload.length &&
                        (payload.length - array.valuesStart) % 8 === 0) {
                        numeric = { ...array, sequence: header.sequence,
                            rows: new DataView(payload.buffer, payload.byteOffset + rowStart, array.rows * 12),
                            values: new Float64Array(payload.buffer, payload.byteOffset + array.valuesStart,
                                (payload.length - array.valuesStart) / 8) };
                    }
                }
                const framing = header.raw && !this.restoreRawFormat && header.raw.revision === this.rawRevision
                    ? { ...header.raw, sequence: header.sequence } : undefined;
                this.bytesCallback?.(raw, { timestamp: header.timestamp, numeric,
                    framing: lines || follow ? { ...framing, lines, follow } : framing, protocol,
                    ...((replay || strict) && stamp), ...(strict && { backendCapture: true }) });
            } else if (header.event === 'array-idle') {
                const compatible = !this.restoreFormat && header.revision === this.arrayRevision;
                if (strict || compatible) this.arrayIdleCallback?.(header.sequence, stamp, compatible);
            } else if (header.event === 'raw-idle') {
                const compatible = !this.restoreRawFormat && header.revision === this.rawRevision;
                if (strict || compatible) this.rawIdleCallback?.(header.sequence, stamp, compatible);
            } else if (header.event === 'protocol-idle') {
                const { protocol, follow } = this.decodeProjection(header, payload, decoded);
                if (protocol || strict && header.protocol) this.protocolIdleCallback?.(protocol?.error ? null : protocol, stamp);
                if (follow || strict && header.rawFollow) this.rawFollowIdleCallback?.(follow, stamp);
            } else if (header.event === 'pcm') {
                if (header.encoding === 'probe-f64') {
                    const batch = decoded?.probe ?? decodeProbeChannels(payload, header);
                    this.audioCallback?.(batch.channels, header.timestamp, header.rate, { ...header,
                        timestamps: batch.timestamps, deviceTicks: batch.deviceTicks });
                    return;
                }
                const channels = decoded ? decoded.channels : decodePcmChannels(payload, header.channels);
                if (channels) this.audioCallback?.(channels, header.timestamp, header.rate, header);
            }
        }

        decodeProjection(header, payload, decoded) {
            const meta = header.protocol;
            const { hasProtocol, hasFollow } = compatibleProjection(header, this);
            if (!hasProtocol && !hasFollow) return {};
            if (meta?.error) return { protocol: { error: meta.error } };
            if (decoded?.projectionError) throw Object.assign(new Error(decoded.projectionError.message), decoded.projectionError);
            let result = decoded?.projection;
            if (result === undefined) {
                const body = projectionBody(header, payload);
                result = decodeAnalysisJob(body.buffer, body.byteOffset, body.byteLength);
            }
            return { protocol: hasProtocol ? { ...(meta.combined ? result.protocol : result),
                sequence: header.sequence, revision: meta.revision } : undefined, follow: hasFollow ? result.raw : undefined };
        }

        restore(item) {
            this.stream = item.stream;
            this.info = item.info;
            this.connected = !['disconnected', 'error', 'opening'].includes(item.state);
            this.reconnecting = item.state === 'reconnecting';
            this.statusCallback?.(this.connected, undefined, { gap: item.gap, reconnecting: this.reconnecting });
            void this.refreshArrayFormat().catch(() => {});
        }

        async prepareReplay(item) {
            const sameStream = item.stream === this.stream;
            const changedStream = Boolean(this.stream && !sameStream);
            if (!sameStream) this.lastCursor = 0;
            this.stream = item.stream;
            this.info = item.info;
            const sameFormat = JSON.stringify(item.arrayFormat) === JSON.stringify(this.arrayFormatProvider?.() ?? null);
            this.arrayRevision = item.arrayRevision ?? 0;
            this.restoreFormat = !sameFormat;
            this.rawRevision = item.rawRevision ?? 0;
            this.restoreRawFormat = JSON.stringify(item.rawFormat ?? null) !== JSON.stringify(this.rawFormatProvider?.() ?? null);
            this.protocolRevision = item.protocolRevision ?? 0;
            this.restoreProtocolFormat = JSON.stringify(item.protocolFormat ?? null) !== JSON.stringify(this.protocolFormatProvider?.() ?? null);
            this.rawFollowRevision = item.rawFollowRevision ?? 0;
            this.restoreRawFollow = JSON.stringify(item.rawFollowFormat ?? null) !== JSON.stringify(this.rawFollowFormatProvider?.() ?? null);
            if (item.info && !sameStream) await this.restoreAudio?.(item.info);
            this.connected = true;
            if (item.visible !== this.visible)
                await this.client.request({ cmd: 'visibility', source: this.id, visible: this.visible });
            this.statusCallback?.(true, undefined, { gap: changedStream });
            return this.lastCursor ?? 0;
        }

        replayGap(cursor) {
            this.lastCursor = cursor;
            if (this.visible && this.connected) this.statusCallback?.(true, undefined, { gap: true });
        }

        finishReplay(state, cursor) {
            this.lastCursor = cursor ?? this.lastCursor;
            if (this.connected && ['disconnected', 'error', 'opening'].includes(state)) {
                this.connected = this.reconnecting = false;
                this.statusCallback?.(false);
            } else if (this.connected && Boolean(this.reconnecting) !== (state === 'reconnecting')) {
                this.reconnecting = state === 'reconnecting';
                this.statusCallback?.(true, undefined, { reconnecting: this.reconnecting });
            }
        }

        completeReplayFormat() {
            if (this.restoreFormat || this.restoreRawFormat || this.restoreProtocolFormat || this.restoreRawFollow)
                void this.refreshArrayFormat().catch(() => {});
        }

        detached() {
            if (!this.connected) return;
            this.connected = this.reconnecting = false;
            this.statusCallback?.(false, undefined, { detached: true });
        }

        async disconnect(reason) {
            if (this.client.state === 'bound') await this.client.request({ cmd: 'close', source: this.id,
                ...(reason === 'settings-change' && { reason }) });
            this.connected = this.reconnecting = false;
            this.statusCallback?.(false);
        }

        forgetCapture() {
            this.stream = null;
            this.lastCursor = 0;
            this.info = null;
            this.connected = this.reconnecting = false;
            return this.client.captureRetention && this.client.state === 'bound'
                ? this.client.request({ cmd: 'forget-capture', source: this.id }) : Promise.resolve();
        }

        dispose() {
            if (this.client.sources.get(this.id) === this) this.client.sources.delete(this.id);
            if (!this.connected) return Promise.resolve();
            return this.disconnect().catch(() => {});
        }

        async send(data) {
            await this.client.request({ cmd: 'send', source: this.id }, data);
        }

        setCaptureVisible(visible) {
            if (this.visible === visible) return;
            this.visible = visible;
            if (this.connected && this.client.state === 'bound')
                void this.client.request({ cmd: 'visibility', source: this.id, visible }).catch(() => {});
        }
    }

    class PythonWaveletBackend {
        constructor(client) { this.client = client; }
        reset() { this.previous = null; }
        get available() { return this.client.state === 'bound'; }

        async run(task, options) {
            if (!this.available) return null;
            const { waveletResolutionGrid, waveletHighBandStart } = root.SerialPlotter;
            const grid = waveletResolutionGrid(task);
            const { key, first, samples } = task.liveBlocks ?? {};
            const magnitudeOnly = task.liveBlocks?.magnitude === true;
            const end = first + (task.pcmRead ? task.pcmRead.end - task.pcmRead.first : samples?.length ?? task.values.length);
            const previous = key && this.previous?.key === key ? this.previous.end : first;
            const payloadFirst = previous > first && previous < end ? previous : first;
            const send = async begin => {
                const values = task.pcmRead ? undefined :
                    samples?.read(begin - first) ?? task.values.subarray(Number.isFinite(first) ? begin - first : 0);
                return this.client.request({
                    cmd: 'wavelet', rate: task.rate, visibleStart: task.visibleStart, visibleLength: task.visibleLength,
                    cuts: task.cuts, edgeExtension: task.edgeExtension, removeDc: task.removeDc,
                    frequencyScale: grid.frequencyScale,
                    frequencyRows: task.frequencyBand ? task.frequencyRows ?? 0 : grid.rows,
                    ...(task.frequencyBand && { frequencyBand: task.frequencyBand }), magnitudeOnly,
                    ...(task.pcmRead ? { pcmRead: task.pcmRead } : key && {
                        windowStream: key, inputFirst: first, inputEnd: end, payloadFirst: begin
                    })
                }, values, options);
            };
            const { header, payload } = await send(payloadFirst).catch(error => {
                if (error.code === 'wavelet-resync' && first < payloadFirst) return send(first);
                throw error;
            });
            if (key && !task.pcmRead) this.previous = { key, end };
            const { lengths, columns, hop } = header;
            const cells = grid.rows * grid.columns;
            const phaseCells = magnitudeOnly && lengths?.[2] === 0 ? 0 : cells;
            const expected = [grid.rows * 8, cells * 8, phaseCells * 8, cells];
            if (!payload || lengths?.length !== expected.length || !expected.every((length, i) => lengths[i] === length) ||
                payload.byteLength !== expected.reduce((a, b) => a + b) || columns !== grid.columns || hop !== grid.hop)
                throw new Error('后端小波网格与当前窗口不一致');
            const aligned = payload.byteOffset % 8 ? payload.slice() : payload;
            const { buffer, byteOffset } = aligned, begin = byteOffset + expected[0];
            const frequencies = new Float64Array(buffer, byteOffset, grid.rows);
            const magnitude = new Float64Array(buffer, begin, cells);
            const phase = new Float64Array(buffer, begin + cells * 8, phaseCells);
            const reference = new Uint8Array(buffer, begin + (cells + phaseCells) * 8, cells);
            let minMagnitude = header.minMagnitude ?? Infinity;
            if (!Object.hasOwn(header, 'minMagnitude'))
                for (const value of magnitude) if (Number.isFinite(value) && value < minMagnitude) minMagnitude = value;
            return { frequencies, magnitude, phase, reference, columns, hop,
                peak: header.peak, runs: header.runs, engine: 'v3', computeEngine: header.engine, computeMs: header.computeMs,
                omittedPhase: Boolean(cells && !phaseCells),
                first: grid.first, fullColumns: grid.fullColumns, fullRows: grid.rows, positions: grid.positions, rowStart: 0,
                frequencyScale: grid.frequencyScale, highBandStart: waveletHighBandStart(task.basis, grid.nyquist), minMagnitude };
        }
    }

    const exports = { PythonBackendClient, PythonSource, PythonWaveletBackend, decodeV3Packet, encodeV3Packet,
        decodeAnalysisJob, encodeAnalysisJob, pythonWorkspaceAddress, capturePackets, decodePcmChannels, decodeProbeChannels,
        compatibleProjection, projectionBody };
    Object.assign(root.SerialPlotter ??= {}, exports);
    if (typeof module !== 'undefined') module.exports = exports;
})(globalThis);
