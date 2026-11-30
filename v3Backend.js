/** Versioned local Python session and transport adapters. */
(function(root) {
    const HEADER_LIMIT = 65536;
    let textEncoder, textDecoder;

    function encodeV3Packet(header, bytes) {
        const fields = (textEncoder ??= new TextEncoder()).encode(JSON.stringify(header));
        if (fields.length > HEADER_LIMIT) throw new RangeError('消息头大小无效');
        const input = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const buffer = new ArrayBuffer(4 + fields.length + input.length);
        new DataView(buffer).setUint32(0, fields.length, true);
        const packet = new Uint8Array(buffer);
        packet.set(fields, 4);
        packet.set(input, 4 + fields.length);
        return buffer;
    }

    function decodeV3Packet(buffer) {
        if (buffer.byteLength < 6) throw new RangeError('消息头大小无效');
        const size = new DataView(buffer).getUint32(0, true);
        if (size < 2 || size > HEADER_LIMIT || size > buffer.byteLength - 4) throw new RangeError('消息头大小无效');
        const header = JSON.parse((textDecoder ??= new TextDecoder()).decode(new Uint8Array(buffer, 4, size)));
        if (!header || typeof header !== 'object' || Array.isArray(header)) throw new TypeError('消息头无效');
        return { header, payload: new Uint8Array(buffer, 4 + size) };
    }

    class PythonBackendClient {
        constructor({ WebSocketClass = root.WebSocket, onState = () => {} } = {}) {
            Object.assign(this, { WebSocketClass, onState, state: 'browser', session: null, socket: null });
            this.pending = new Map();
            this.sources = new Map();
            this.nextId = 0;
        }

        setState(state) {
            if (state === this.state) return;
            this.state = state;
            this.onState(state);
        }

        async bind(base, code) {
            if (this.socket) throw new Error('Python 后端连接正在使用');
            const address = new URL('/api/v3/session', base);
            if (!['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname))
                throw new Error('Python 后端地址必须指向本机');
            const ws = this.socket = new this.WebSocketClass(address.href.replace(/^http/, 'ws'));
            ws.binaryType = 'arraybuffer';
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { ws.close(); reject(new Error('Python 后端连接超时')); }, 4000);
                ws.onopen = () => { clearTimeout(timer); resolve(); };
                ws.onmessage = ({ data }) => this.receive(ws, data);
                ws.onclose = () => {
                    clearTimeout(timer);
                    this.closeSocket(ws);
                    reject(new Error('Python 后端连接断开'));
                };
            });
            try {
                const { header: reply } = await this.request({ cmd: 'pair', code, resume: this.session });
                this.session = reply.session;
                this.instance = reply.instance;
                this.base = base;
                for (const item of reply.sources ?? []) this.sources.get(item.id)?.restore(item);
                this.setState('bound');
                return reply;
            } catch (error) {
                ws.close();
                throw error;
            }
        }

        request(header, bytes, { timeout = 10000, signal } = {}) {
            if (signal?.aborted) return Promise.reject(signal.reason);
            const ws = this.socket;
            if (ws?.readyState !== 1) return Promise.reject(new Error('Python 后端未在线'));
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
                const timer = setTimeout(() => finish(false, new Error('Python 后端响应超时')), timeout);
                this.pending.set(id, finish);
                signal?.addEventListener('abort', abort, { once: true });
                try {
                    const packet = { ...header, id };
                    ws.send(bytes ? encodeV3Packet(packet, bytes) : JSON.stringify(packet));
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
            for (const pending of this.pending.values()) pending(false, new Error('Python 后端连接断开'));
            if (this.session) {
                for (const source of this.sources.values()) source.detached();
                this.setState('offline');
            }
        }

        async fallback() {
            if (this.state === 'bound') await this.request({ cmd: 'release' });
            else if (this.session && this.base && typeof root.fetch === 'function') {
                // If only the WebSocket was lost, give the still-running instance a chance to release its ports.
                await root.fetch(new URL('/api/v3/release', this.base), {
                    method: 'POST', headers: { Authorization: 'Bearer ' + this.session },
                    signal: AbortSignal.timeout(1800)
                }).catch(() => {});
            }
            this.session = null;
            this.socket?.close();
            this.setState('browser');
        }

        async list(kind) {
            const { header } = await this.request({ cmd: 'list', kind });
            return header.devices;
        }

        async decodeArrayBatch({ bytes, frameLength, headerLength, channels, type, littleEndian }) {
            const { header, payload } = await this.request({
                cmd: 'decode-array-batch', frameLength, headerLength, channels, type, littleEndian
            }, bytes);
            const samples = bytes.length / frameLength * channels;
            if (header.samples !== samples || !payload || payload.byteLength !== samples * 8)
                throw new Error('Python 返回的数值数组长度与原始帧不一致');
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
            client.sources.set(id, this);
        }
        onData(callback) { this.bytesCallback = callback; }
        onAudio(callback) { this.audioCallback = callback; }
        onStatusChange(callback) { this.statusCallback = callback; }

        async connect(settings, configureAudio) {
            this.opening = true;
            this.early = [];
            try {
                const { header } = await this.client.request({ cmd: 'open', source: this.id, settings });
                this.stream = header.stream;
                this.info = header.info;
                if (this.info && configureAudio) await configureAudio(this.info);
                this.connected = true;
                if (!this.visible) await this.client.request({ cmd: 'visibility', source: this.id, visible: false });
                this.statusCallback?.(true);
                this.opening = false;
                for (const [meta, data] of this.early) this.receive(meta, data);
            } catch (error) {
                if (this.client.state === 'bound') await this.client.request({ cmd: 'close', source: this.id }).catch(() => {});
                this.statusCallback?.(false, error);
                throw error;
            } finally { this.opening = false; this.early = null; }
        }

        receive(header, payload) {
            if (header.event === 'source') {
                if (!this.opening && ['error', 'disconnected'].includes(header.state)) {
                    this.connected = false;
                    this.statusCallback?.(false, header.error ? new Error(header.error) : undefined);
                }
                return;
            }
            if (this.opening) {
                if (this.early.length < 64) this.early.push([header, payload]);
                return;
            }
            if (!this.connected || !this.visible || header.stream !== this.stream) return;
            if (header.event === 'bytes') {
                this.bytesCallback?.(payload, { timestamp: header.timestamp });
            } else if (header.event === 'pcm') {
                const pcm = payload.byteOffset % 4 ? payload.slice() : payload;
                const values = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
                const count = values.length / header.channels;
                if (!Number.isInteger(count) || !count) return;
                const channels = Array.from({ length: header.channels }, () => new Float32Array(count));
                for (let i = 0; i < count; i++) for (let ch = 0; ch < channels.length; ch++)
                    channels[ch][i] = values[i * channels.length + ch];
                this.audioCallback?.(channels, header.timestamp, header.rate, header);
            }
        }

        restore(item) {
            this.stream = item.stream;
            this.info = item.info;
            this.connected = !['disconnected', 'error', 'opening'].includes(item.state);
            this.statusCallback?.(this.connected, undefined, { gap: item.gap });
        }

        detached() {
            if (!this.connected) return;
            this.connected = false;
            this.statusCallback?.(false, undefined, { detached: true });
        }

        async disconnect() {
            if (this.client.state === 'bound') await this.client.request({ cmd: 'close', source: this.id });
            this.connected = false;
            this.statusCallback?.(false);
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
            const end = first + (samples?.length ?? task.values.length);
            const previous = key && this.previous?.key === key ? this.previous.end : first;
            const payloadFirst = previous > first && previous < end ? previous : first;
            const send = async begin => {
                const values = samples?.read(begin - first) ?? task.values.subarray(Number.isFinite(first) ? begin - first : 0);
                return this.client.request({
                    cmd: 'wavelet', rate: task.rate, visibleStart: task.visibleStart, visibleLength: task.visibleLength,
                    cuts: task.cuts, edgeExtension: task.edgeExtension, removeDc: task.removeDc,
                    frequencyScale: grid.frequencyScale, frequencyRows: grid.rows,
                    ...(key && { windowStream: key, inputFirst: first, inputEnd: end, payloadFirst: begin })
                }, values, options);
            };
            const { header, payload } = await send(payloadFirst).catch(error => {
                if (error.code === 'wavelet-resync' && first < payloadFirst) return send(first);
                throw error;
            });
            if (key) this.previous = { key, end };
            const { lengths, columns, hop } = header;
            const cells = grid.rows * grid.columns;
            const expected = [grid.rows * 8, cells * 8, cells * 8, cells];
            if (!payload || lengths?.length !== expected.length || !expected.every((length, i) => lengths[i] === length) ||
                payload.byteLength !== expected.reduce((a, b) => a + b) || columns !== grid.columns || hop !== grid.hop)
                throw new Error('Python 小波网格与当前窗口不一致');
            const aligned = payload.byteOffset % 8 ? payload.slice() : payload;
            const { buffer, byteOffset } = aligned, begin = byteOffset + expected[0];
            const frequencies = new Float64Array(buffer, byteOffset, grid.rows);
            const magnitude = new Float64Array(buffer, begin, cells);
            const phase = new Float64Array(buffer, begin + cells * 8, cells);
            const reference = new Uint8Array(buffer, begin + cells * 16, cells);
            let minMagnitude = Infinity;
            for (const value of magnitude) if (Number.isFinite(value) && value < minMagnitude) minMagnitude = value;
            return { frequencies, magnitude, phase, reference, columns, hop,
                peak: header.peak, runs: header.runs, engine: 'v3', computeEngine: header.engine, computeMs: header.computeMs,
                first: grid.first, fullColumns: grid.fullColumns, fullRows: grid.rows, positions: grid.positions, rowStart: 0,
                frequencyScale: grid.frequencyScale, highBandStart: waveletHighBandStart(task.basis, grid.nyquist), minMagnitude };
        }
    }

    const exports = { PythonBackendClient, PythonSource, PythonWaveletBackend, decodeV3Packet, encodeV3Packet };
    Object.assign(root.SerialPlotter ??= {}, exports);
    if (typeof module !== 'undefined') module.exports = exports;
})(globalThis);
