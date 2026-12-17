'use strict';

const { createServer } = require('node:http');
const { createReadStream } = require('node:fs');
const { realpath, stat } = require('node:fs/promises');
const { randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { relative, resolve, sep, extname } = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');
const { decodeV3Packet, encodeV3Packet, decodeAnalysisJob, encodeAnalysisJob } = require('../v3Backend.js');
const { createAnalysis, analysisWorkerCount } = require('./node_analysis.cjs');
const deviceReconnectDelays = require('./device_reconnect_delays.cjs');

const analysisLimit = 96 * 1048576;
const liveAnalysisRequestLimit = 64 * 1024;
const liveAnalysisReplyLimit = 256 * 1024;
const workspaceCaptureBudget = 32 * 1048576;
const messageLimit = 24 * 1048576;
const queuePacketLimit = 256;
const queueByteLimit = 2 * 1048576;
const captureBatchDelayMs = 8;
const captureIdleWaitMs = 200;
const connectionEventLimit = 256;
const serialModes = new Set(['serial', 'bridge-serial']);
const audioInvalidation = new Set([0x88890004, 0x88890010, 0x88890026]);
const probeRecoveryLabels = new Map([
    ['probe-reconnecting', '正在自动重连'], ['probe-reconnect-error', '自动重连失败'], ['probe-reconnected', '已自动重连']
]);
const mimeTypes = new Map([
    ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
    ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
    ['.png', 'image/png'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.woff', 'font/woff'], ['.woff2', 'font/woff2']
]);
const workspaceRoot = resolve(__dirname, '..');
const sourceId = /^[A-Za-z0-9_-]{1,64}$/;
const sourceFields = ['stream', 'sequence', 'visible', 'arrayRevision', 'arrayFormat', 'rawRevision', 'rawFormat',
    'protocolRevision', 'protocolFormat', 'rawFollowRevision', 'rawFollowFormat'];
const parallelCommands = new Set(['wavelet', 'decode-array-batch', 'capture-next', 'workspace-collect', 'spectrogram-read']);
const error = (message, code = 'request') => Object.assign(new Error(message), { code });
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const token = bytes => randomBytes(bytes).toString('base64url');
const accessCodeAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const generateAccessCode = () => Array.from({ length: 23 }, () => accessCodeAlphabet[randomInt(accessCodeAlphabet.length)]).join('');

function probeCounters(source, offset = {}) {
    return {
        receivedBytes: (source.handle?.captureDiagnostics?.()?.receivedBytes ?? 0) + (offset.receivedBytes ?? 0),
        frames: (source.captureCounts?.probeFrames ?? 0) + (offset.frames ?? 0)
    };
}

function prepareWorkspaceCapture(task, capture) {
    if (task.kind !== 'workspace-sync' || task.operation !== 'collect' || !Array.isArray(task.sources)) return task;
    let remaining = workspaceCaptureBudget, prepared = false;
    const sources = task.sources.map(batch => {
        if (!record(batch) || Object.hasOwn(batch, 'captureSlices')) throw error('同步来源批次无效');
        if (!Object.hasOwn(batch, 'captureRead')) return batch;
        const source = capture.readWorkspaceBatch?.(batch, remaining);
        if (!source) throw error('工作区采集样点已移出后端保留范围', 'workspace-capture-stale');
        for (const slice of source.captureSlices) remaining -= slice.bytes.byteLength;
        prepared = true;
        return source;
    });
    return prepared ? { ...task, sources } : task;
}

function matchesSecret(value, expected) {
    if (typeof value !== 'string' || typeof expected !== 'string' || value.length > 256) return false;
    const candidate = Buffer.from(value), current = Buffer.from(expected);
    return candidate.length === current.length && timingSafeEqual(candidate, current);
}

function authorizedOrigin(request) {
    const { host, origin } = request.headers;
    return typeof host === 'string' && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(host) &&
        (origin === undefined || origin === 'http://' + host);
}

function bearer(request) {
    const token = request.headers.authorization;
    return token?.startsWith('Bearer ') ? token.slice(7) : '';
}

function json(response, status, value) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value));
}

async function bodyBuffer(request) {
    const length = Number(request.headers['content-length']);
    if (length > analysisLimit) throw error('分析任务数据过大', 'analysis-size');
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > analysisLimit) throw error('分析任务数据过大', 'analysis-size');
        chunks.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes.buffer;
}

async function serveFile(request, response, url, root) {
    const pathname = decodeURIComponent(url.pathname);
    const homepage = pathname === '/' || pathname === '/index.html';
    if (homepage && !url.searchParams.has('engine')) {
        response.writeHead(302, { Location: '/?engine=v3' }).end();
        return;
    }
    const filename = homepage ? 'index.html' : pathname.slice(1);
    if (filename.includes('\\') || filename.split('/').some(part => !part || part.startsWith('.')) ||
        !homepage && (filename.includes('/') && !/^(assets|v2)\//.test(filename) || extname(filename) === '.html')) {
        response.writeHead(404).end();
        return;
    }
    const type = mimeTypes.get(extname(filename));
    const target = type && await realpath(resolve(root, filename)).catch(() => null);
    const path = target && relative(root, target);
    const info = target && path && path !== '..' && !path.startsWith('..' + sep) &&
        (homepage ? path === 'index.html' : extname(path) === extname(filename) &&
            (!path.includes(sep) || ['assets', 'v2'].includes(path.split(sep)[0]))) &&
        (await stat(target).catch(() => null));
    if (!info?.isFile()) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size, 'X-Content-Type-Options': 'nosniff' });
    if (request.method === 'HEAD') response.end();
    else createReadStream(target).on('error', reason => response.destroy(reason)).pipe(response);
}

class Peer {
    constructor(socket) {
        this.socket = socket;
        this.queue = [];
        this.queuedBytes = 0;
        this.control = Promise.resolve();
        this.commands = 0;
        this.pong = true;
    }
    get open() { return this.socket.readyState === WebSocket.OPEN; }
    get depth() { return this.queue.length + Number(Boolean(this.sending)); }
    waitForCapture() {
        return new Promise(resolve => {
            let batch;
            const finish = () => {
                clearTimeout(idle);
                clearTimeout(batch);
                this.wakeCapture = null;
                resolve();
            };
            const idle = setTimeout(finish, captureIdleWaitMs);
            this.wakeCapture = (immediate = false) => {
                if (immediate) finish();
                else batch ??= setTimeout(finish, captureBatchDelayMs);
            };
        });
    }
    canQueue(bytes = 0) {
        return this.depth < queuePacketLimit && (!this.depth || this.queuedBytes + bytes <= queueByteLimit);
    }
    send(header, payload = null, encoded = null, capture = false) {
        if (!this.open) return false;
        const packet = payload == null ? JSON.stringify(header) :
            encoded ?? Buffer.from(encodeV3Packet(header, payload, { align: true }));
        const bytes = typeof packet === 'string' ? Buffer.byteLength(packet) : packet.byteLength;
        if (capture && !this.canQueue(bytes)) return false;
        this.queue.push({ packet, bytes });
        this.queuedBytes += bytes;
        this.flush();
        return true;
    }
    flush() {
        if (!this.open || this.sending || !this.queue.length) return;
        this.sending = true;
        const { packet, bytes } = this.queue.shift();
        this.socket.send(packet, cause => {
            this.queuedBytes -= bytes;
            this.sending = false;
            if (cause) this.socket.terminate();
            else this.flush();
        });
    }
}

class NodeBackend {
    constructor({ accessCode, engine, openTransport, listDevices, captureFactory, analysisFactory, decodeArrayBatch, log }) {
        Object.assign(this, { accessCode, engine, openTransport, listDevices, analysisFactory, decodeArrayBatch, log });
        this.instance = randomBytes(12).toString('hex');
        this.sources = new Map();
        this.probeCatalogs = new Map();
        this.probeStatsRevision = 0;
        this.retired = new Map();
        this.closing = new Set();
        this.captureLive = true;
        this.highWater = this.overflows = 0;
        this.feed = { batches: 0, events: 0, pendingPeak: 0 };
        this.connectionEvents = [];
        this.capture = captureFactory({ publish: (header, payload, packet) => this.publish(header, payload, packet),
            onFault: (source, cause) => this.sourceState(source, 'error', cause) });
    }
    publish(header, payload, packet) {
        if (!this.captureLive || !this.owner?.open || header.event === 'tx' && !this.captureClient) return;
        if (this.owner.captureFeed) { this.owner.wakeCapture?.(); return; }
        if (!this.owner.send(header, payload, packet, true)) {
            this.overflows++;
            this.captureLive = false;
            for (const source of this.sources.values()) source.traceGap = true;
            this.owner.socket.close(1013, 'Subscriber behind');
            return;
        }
        this.highWater = Math.max(this.highWater, this.owner.depth);
    }
    retainedSources() { return [...this.sources.values(), ...this.retired.values()]; }
    async pair(peer, { code, resume, takeover, captureReplay, captureFeed, rawLineProjection }) {
        if (this.owner?.open) throw error('该后端已绑定其它网页', 'workspace-busy');
        if (this.pairing) throw error('该后端正在绑定其它网页', 'workspace-busy');
        this.pairing = true;
        try {
            await this.releasing;
            const resumes = matchesSecret(resume, this.session);
            if (!resumes && !matchesSecret(code, this.accessCode)) throw error('本地后端访问码无效', 'access-code');
            if (this.session && !resumes) {
                if (takeover !== true) throw error('原会话仍持有设备，请使用原网页恢复', 'workspace-reserved');
                await this.release('接管会话');
            }
            if (!peer.open || this.stopping) throw error('打开会话的请求已取消', 'workspace-releasing');
            if (!this.session) {
                this.highWater = this.overflows = 0;
                this.feed = { batches: 0, events: 0, pendingPeak: 0 };
                this.connectionEvents.length = 0;
                this.capture.resetReplayDiagnostics?.();
                const analysis = await this.analysisFactory({ engine: this.engine,
                    readCapture: (reference, options) => this.capture.read(reference, options) });
                if (!peer.open || this.stopping) {
                    await analysis.dispose();
                    throw error('打开会话的请求已取消', 'workspace-releasing');
                }
                this.analysis = analysis;
                this.session = token(24);
            }
            if (!peer.open || this.stopping) throw error('打开会话的请求已取消', 'workspace-releasing');
            this.owner = peer;
            const retained = this.retainedSources();
            this.captureClient = captureReplay === true;
            peer.captureFeed = this.captureClient && captureFeed === true;
            this.capture.lineProjection = rawLineProjection === true;
            this.captureLive = !(resumes && this.captureClient && retained.length);
            this.recordConnection(resumes ? 'session-resumed' : 'session-bound');
            this.log?.(resumes ? '浏览器已重连，会话已恢复' : '浏览器已登录，后端会话已绑定');
            return { instance: this.instance, session: this.session, engine: this.engine,
                analysisKinds: this.analysis.analysisKinds, protocolKernel: true, rawFollowKernel: true,
                strictCaptureProjection: true, workspaceCaptureReads: typeof this.capture.readWorkspaceBatch === 'function' &&
                    this.analysis.analysisKinds.includes('workspace-sync'),
                workspaceCollectSocket: this.analysis.analysisKinds.includes('workspace-sync'),
                stftReadSocket: this.analysis.analysisKinds.includes('spectrogram-read'),
                captureReplay: { pending: !this.captureLive, retention: true, fairSources: true,
                    feed: peer.captureFeed, deliveryCutoff: peer.captureFeed },
                sources: retained.map(source => ({ id: source.key, state: source.state, info: source.detail,
                    ...Object.fromEntries(sourceFields.map(field => [field, source[field] ?? null])),
                    gap: Boolean(source.traceGap && !this.captureClient) })) };
        } finally { this.pairing = false; }
    }
    detach(peer, closeCode) {
        if (peer !== this.owner) return;
        this.owner = null;
        for (const source of this.sources.values()) source.traceGap = true;
        if (this.session && !this.releasing && !this.stopping) {
            this.recordConnection('session-detached', { closeCode, detail: peer.disconnectReason });
            this.log?.('浏览器连接已断开，保留会话和现有设备连接，等待重连');
        }
    }
    recordConnection(type, { source, detail, closeCode, elapsedMs } = {}) {
        this.connectionEvents.push({ type, timestamp: Date.now(),
            ...(source && { source: source.key, name: source.settings.name, mode: source.settings.mode }),
            ...(detail && { detail: String(detail.message ?? detail).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 1200) }),
            ...(Number.isInteger(closeCode) && { closeCode }),
            ...(Number.isFinite(elapsedMs) && { elapsedMs }) });
        if (this.connectionEvents.length > connectionEventLimit) this.connectionEvents.shift();
    }
    logSource(source, status, cause) {
        if (!this.log) return;
        const { mode, name, path, pythonSerialPath, audioKind } = source.settings;
        const label = typeof name === 'string' && name.trim() ? `${name} (${source.key})` : source.key;
        let endpoint;
        if (mode === 'serial' || mode === 'bridge-serial') endpoint = `串口 ${path || pythonSerialPath || '未选择端口'}`;
        else if (mode === 'microphone') {
            const { label, sampleRate, channels } = source.detail ?? {};
            endpoint = [audioKind === 'output' ? '音频输出' : '音频输入', label,
                sampleRate && `${sampleRate} Hz`, channels && `${channels} 声道`].filter(Boolean).join(' · ');
        } else if (mode === 'probe') endpoint = ['调试探针', source.settings.probeAdapter, source.settings.probeTarget].filter(Boolean).join(' · ');
        else if (source.handle?.localAddress && (mode === 'tcp-server' || mode === 'udp')) {
            const [address, port] = source.handle.localAddress;
            endpoint = `${mode === 'udp' ? 'UDP' : 'TCP 服务端'} ${address.includes(':') ? `[${address}]` : address}:${port}`;
        } else endpoint = source.handle?.resource || mode || '通讯来源';
        const message = [label, endpoint, status, cause && (cause.message || cause)].filter(Boolean).join(' · ');
        this.log(message.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
    }
    sourceState(source, event, cause, details = {}) {
        if (this.sources.get(source.key) !== source) return;
        const recoveryLabel = probeRecoveryLabels.get(event);
        const previous = source.state;
        if (event !== 'probe-reconnect-error') {
            if (event === 'probe-reconnecting') source.state = 'reconnecting';
            else if (event === 'probe-reconnected') source.state = 'connected';
            else if (event !== 'peer-disconnected') source.state = event;
            const retainedError = event === 'disconnected' && previous === 'error' ? source.lastError : null;
            source.lastError = cause ? String(cause.message || cause) : retainedError;
            this.capture.record(source, { event: 'source', state: recoveryLabel ? source.state : event, timestamp: Date.now(),
                error: source.lastError, ...(event === 'probe-reconnected' && { recovered: true, info: source.detail }), ...details });
        }
        if (recoveryLabel) {
            this.recordConnection('source-' + event, { source, detail: cause });
            this.logSource(source, recoveryLabel, cause);
            return;
        }
        this.recordConnection('source-' + (details.recovered ? 'reconnected' : event), { source, detail: cause });
        if (event === 'reconnecting') this.logSource(source, '正在自动重连', cause);
        else if (details.recovered) this.logSource(source, '已自动重连');
        if (event === 'error') this.logSource(source, source.handle ? '连接错误' : '连接失败', cause);
        else if (event === 'disconnected' && previous !== event) this.logSource(source, '已断开');
        else if (event === 'peer-connected') this.logSource(source, '对端已连接');
        else if (event === 'peer-disconnected') this.logSource(source, '对端已断开');
    }
    async open(key, settings) {
        const previous = this.sources.get(key);
        if (previous && !['error', 'disconnected'].includes(previous.state)) {
            await previous.opening;
            return { info: previous.detail, state: previous.state, stream: previous.stream };
        }
        if (previous) await this.closeSource(key, true);
        if (this.releasing) throw error('会话正在退出', 'workspace-releasing');
        if (this.sources.size >= 32) throw error('此实例已达到来源上限', 'source-limit');
        if (!record(settings)) throw error('来源配置无效');
        if (settings.mode === 'probe') {
            const { normalizeProbeSettings } = require('../widgetConfig.js');
            const { probeMode, probeSnapshotAddress, probeLayoutId, probeBatchSize, ...direct } = settings;
            settings = { ...direct, ...normalizeProbeSettings(direct) };
        }
        const session = this.session, old = this.retired.get(key);
        const identical = old && ['mode', 'audioDeviceId', 'audioKind'].every(field => settings[field] === old.settings[field]) &&
            (settings.mode !== 'probe' || ['probeAdapter', 'probeSerial', 'probeTarget', 'probeFingerprint',
                'probeEndian', 'probeVariables', 'probeRate'].every(field =>
                JSON.stringify(settings[field]) === JSON.stringify(old.settings[field])));
        const source = { key, settings, stream: identical ? old.stream : token(16), sequence: identical ? old.sequence : 0,
            visible: settings.visible !== false, state: 'opening', detail: null,
            previousProbePosition: identical && settings.mode === 'probe' ? old.probePosition ?? old.previousProbePosition : null };
        if (settings.mode === 'probe' || settings.mode === 'microphone' || serialModes.has(settings.mode))
            source.openAbort = new AbortController();
        if (settings.mode === 'probe') {
            source.probeStatsRevision = ++this.probeStatsRevision;
            if (identical) source.probeStatsOffset = probeCounters(old, old.probeStatsOffset);
        }
        this.logSource(source, '正在连接');
        try { await this.capture.open(source); }
        catch (cause) {
            this.recordConnection('source-error', { source, detail: cause });
            this.logSource(source, '连接失败', cause);
            throw cause;
        }
        if (this.releasing || session !== this.session) {
            await this.capture.close(source);
            throw error('会话正在退出', 'workspace-releasing');
        }
        if (old && !identical) this.capture.forget(old.stream);
        this.retired.delete(key);
        this.sources.set(key, source);
        source.opening = this.attachTransport(source);
        try {
            await source.opening;
            if (this.sources.get(key) !== source) throw error('打开来源的请求已取消', 'source-closed');
            if (source.state === 'listening') this.logSource(source, '正在监听');
            else if (source.state === 'connected' || source.state === 'peer-connected') this.logSource(source, '已连接');
            return { info: source.detail, state: source.state, stream: source.stream };
        } catch (cause) {
            if (this.sources.get(key) === source) {
                if (source.state !== 'error') {
                    this.recordConnection('source-error', { source, detail: cause });
                    this.logSource(source, '连接失败', cause);
                }
                await this.closeSource(key, Boolean(identical));
            }
            throw cause;
        } finally { source.opening = null; }
    }
    async attachTransport(source, recovered = false) {
        const attempt = {}, mode = source.settings.mode;
        source.transportAttempt = attempt;
        const current = () => this.sources.get(source.key) === source && source.transportAttempt === attempt;
        const incoming = () => current() && (!recovered || attempt.ready) && source.visible;
        const offset = recovered ? source.sequence : 0;
        let firstAudio = recovered, audioMetadata, initialStatus;
        const callbacks = {
            onBytes: bytes => { if (incoming() && bytes.length) this.capture.receive(source, bytes); },
            onMetadata: metadata => { audioMetadata = metadata; },
            onAudio: (first, rate, values, channels, metadata) => {
                if (!incoming()) return;
                const timing = metadata ?? audioMetadata;
                const accepted = this.capture.receivePcm(source, first + offset, rate, channels, values,
                    firstAudio ? { ...timing, discontinuity: true } : timing);
                if (accepted) firstAudio = false;
            },
            onSamples: batch => { if (incoming()) this.capture.receiveProbe(source, batch); },
            onStatus: (event, cause) => {
                if (!current()) return;
                if (!attempt.ready) { initialStatus = { event, cause }; return; }
                const serialFault = serialModes.has(mode) && (event === 'error' || event === 'disconnected');
                const audioFault = mode === 'microphone' && event === 'error' && audioInvalidation.has(cause?.hresult);
                if (source.state === 'connected' && (serialFault || audioFault))
                    this.beginTransportRecovery(source, cause);
                else this.sourceState(source, event, cause);
            }
        };
        const handle = await this.openTransport(source.settings, callbacks, { signal: source.openAbort?.signal });
        try {
            if (!current()) throw error('打开来源的请求已取消', 'source-closed');
            if (['disconnected', 'error'].includes(initialStatus?.event))
                throw error(initialStatus.cause?.message ?? initialStatus.cause ?? '设备在连接期间中断', 'source-closed');
            const info = handle.info;
            if (recovered && mode === 'microphone' && source.detail?.channels !== info?.channelCount)
                throw error('音频通道数已变化，请手动重新连接以更新通道配置', 'audio-layout-changed');
            if (info) source.detail = { ...info, label: info.name ?? info.adapter, trackRate: info.deviceSampleRate,
                channels: info.channelCount ?? handle.channelCount,
                ...(mode === 'probe' && { kind: 'probe', sampleRate: handle.rate ?? info.sampleRate }) };
            handle.setPaused?.(!source.visible);
            source.handle = handle;
            attempt.ready = true;
            this.sourceState(source, initialStatus?.event ?? 'connected', initialStatus?.cause,
                recovered ? { recovered: true, info: source.detail } : {});
        } catch (cause) {
            if (current()) source.transportAttempt = null;
            await handle.close();
            throw cause;
        }
    }
    beginTransportRecovery(source, cause) {
        const previous = source.handle;
        source.transportAttempt = null;
        source.handle = null;
        this.capture.reset?.(source);
        this.sourceState(source, 'reconnecting', cause ?? '设备连接中断');
        const signal = source.openAbort.signal;
        if (!source.recoveredAt || performance.now() - source.recoveredAt >= 5000) source.reopenAttempts = 0;
        source.recovery = (async () => {
            let failure = cause;
            try {
                await previous.close();
                while (source.reopenAttempts < deviceReconnectDelays.length) {
                    await delay(deviceReconnectDelays[source.reopenAttempts++], undefined, { signal });
                    try {
                        await this.attachTransport(source, true);
                        source.recoveredAt = performance.now();
                        return;
                    } catch (error) {
                        if (signal.aborted) return;
                        failure = error;
                        this.recordConnection('source-reconnect-error', { source, detail: error });
                        this.logSource(source, '自动重连未成功', error);
                        if (error.code === 'audio-layout-changed') break;
                    }
                }
            } catch (error) {
                if (signal.aborted) return;
                failure = error;
            }
            this.sourceState(source, 'error', '自动重连已停止 · ' + (failure?.message ?? failure ?? '设备连接中断'));
        })().finally(() => { source.recovery = null; });
    }
    closeSource(key, retain = false) {
        const source = this.sources.get(key);
        if (!source) {
            if (!retain && this.retired.has(key)) {
                this.capture.forget(this.retired.get(key).stream);
                this.retired.delete(key);
            }
            return Promise.resolve();
        }
        this.sources.delete(key);
        source.openAbort?.abort();
        const closing = (async () => {
            await source.opening?.catch(() => {});
            await source.recovery;
            const wasDisconnected = source.state === 'disconnected';
            const hadTransport = source.handle || source.state === 'reconnecting';
            try {
                await this.capture.close(source, { retain });
                if (retain) {
                    if (source.state !== 'disconnected') this.capture.record(source, { event: 'source', state: 'disconnected' });
                    source.state = 'disconnected';
                    this.retired.set(key, source);
                }
            } finally {
                try { await source.handle?.close(); }
                catch (cause) {
                    this.recordConnection('source-close-error', { source, detail: cause });
                    this.logSource(source, '断开失败', cause);
                    throw cause;
                }
                if (hadTransport && !wasDisconnected) {
                    this.recordConnection('source-disconnected', { source });
                    this.logSource(source, '已断开');
                }
            }
        })();
        this.closing.add(closing);
        closing.finally(() => this.closing.delete(closing)).catch(() => {});
        return closing;
    }
    release(reason = '退出登录') {
        if (this.releasing) return this.releasing;
        const hadSession = Boolean(this.session);
        this.releasing = (async () => {
            await Promise.allSettled([...this.sources.keys()].map(key => this.closeSource(key)));
            await Promise.allSettled(this.closing);
            for (const source of this.retired.values()) this.capture.forget(source.stream);
            this.retired.clear();
            await Promise.allSettled([this.analysis?.dispose(), this.capture.clear()]);
            this.analysis = null;
            this.probeCatalogs.clear();
            this.session = null;
            if (hadSession) this.log?.(`${reason} · 会话已释放`);
        })().finally(() => { this.releasing = null; });
        return this.releasing;
    }
    replay(peer, header) {
        if (this.captureLive) throw error('当前连接未等待恢复采集', 'capture-live');
        const { header: result, payload, nextStream } = this.capture.replay(header.cursors, this.retainedSources(), {
            canGoLive: peer.canQueue(), fairSources: header.fairSources === true, nextStream: peer.replayNextStream,
            respectClear: peer.captureFeed
        });
        peer.send({ id: header.id, ok: true, ...result }, payload);
        peer.replayNextStream = nextStream;
        this.captureLive = result.live;
    }
    async nextCapture(peer, cursors) {
        if (!peer.captureFeed || !this.captureLive || this.releasing) throw error('当前会话未启用实时采集订阅', 'capture-inactive');
        if (peer.readingCapture) throw error('前一批采集数据仍在交付', 'capture-busy');
        peer.readingCapture = true;
        try {
            const read = () => {
                const retained = record(cursors) ? this.retainedSources().filter(source => Object.hasOwn(cursors, source.stream)) : [];
                return this.capture.replay(cursors, retained, { fairSources: true, nextStream: peer.replayNextStream, feed: true });
            };
            let batch = read();
            if (!batch.header.lengths.length && !batch.header.gaps.length && !batch.header.cleared) {
                await peer.waitForCapture();
                if (!peer.open || this.owner !== peer) return {};
                batch = read();
            }
            peer.replayNextStream = batch.nextStream;
            const { header, payload } = batch;
            if (header.lengths.length) {
                this.feed.batches++;
                this.feed.events += header.lengths.length;
            }
            const pending = Object.entries(header.heads).reduce((count, [stream, head]) => count + head - header.cursors[stream], 0);
            this.feed.pendingPeak = Math.max(this.feed.pendingPeak, pending);
            return { ...header, payload };
        } finally { peer.readingCapture = false; }
    }
    async command(header, payload) {
        const { cmd, source: key } = header;
        if (cmd === 'release') { await this.release(); return {}; }
        if (!this.session || this.releasing) throw error('会话正在退出', 'workspace-releasing');
        if (cmd === 'list') return { devices: await this.listDevices(header.kind) };
        if (cmd === 'probe-list') {
            const { normalizeProbeSettings } = require('../widgetConfig.js');
            return require('./probe/openocd.cjs').listProbes(normalizeProbeSettings(header.settings));
        }
        if (cmd === 'probe-inspect') {
            const { createElfCatalog, readElfPath } = require('./probe/elf.cjs');
            if (header.path !== undefined && payload.length) throw error('请通过路径或浏览选择一种导入方式');
            if (header.path === undefined && (!payload.length || payload.length > 16 * 1048576))
                throw error('浏览导入的 ELF 文件须非空且不超过 16 MiB');
            const session = this.session;
            const bytes = header.path === undefined ? payload : await readElfPath(header.path);
            if (this.releasing || session !== this.session) throw error('会话正在退出', 'workspace-releasing');
            const catalog = createElfCatalog(bytes);
            this.probeCatalogs.delete(catalog.info.fingerprint);
            this.probeCatalogs.set(catalog.info.fingerprint, catalog);
            if (this.probeCatalogs.size > 4) this.probeCatalogs.delete(this.probeCatalogs.keys().next().value);
            return { payload: Buffer.from(JSON.stringify(catalog.info)) };
        }
        if (cmd === 'probe-variables' || cmd === 'probe-members') {
            const { probeVariableLimit } = require('../widgetConfig.js');
            const { fingerprint, path = [], offset = 0, query = '', after = null, exclude = [], limit = 0 } = header;
            const catalog = this.probeCatalogs.get(fingerprint);
            if (!catalog) throw error('ELF 目录已失效，请重新导入。', 'probe-catalog-expired');
            if (!Array.isArray(path) || !path.every(index => Number.isSafeInteger(index) && index >= 0) ||
                !Array.isArray(exclude) || exclude.length > probeVariableLimit ||
                !exclude.every(id => typeof id === 'string' && id.length <= 512) ||
                !Number.isSafeInteger(offset) || offset < 0 || typeof query !== 'string' || query.length > 4096 ||
                after !== null && (!record(after) || !Number.isSafeInteger(after.rank) || after.rank < 0 || after.rank > 6 ||
                    typeof after.name !== 'string' || !Number.isSafeInteger(after.order) || after.order < 0) ||
                !Number.isSafeInteger(limit) || limit < 0 || limit > probeVariableLimit)
                throw error('ELF 变量查询参数无效');
            this.probeCatalogs.delete(fingerprint);
            this.probeCatalogs.set(fingerprint, catalog);
            const result = cmd === 'probe-members' ? catalog.members(path, exclude, limit) :
                catalog.page({ path, offset, query: query.trim(), after, exclude });
            return { payload: Buffer.from(JSON.stringify(result)) };
        }
        if (cmd === 'capture-retention') {
            const { maxBytes, maxFrames } = header;
            if (!Number.isSafeInteger(maxBytes) || maxBytes < 1048576 || maxBytes > 8192 * 1048576 ||
                !Number.isSafeInteger(maxFrames) || maxFrames < 2 || maxFrames > 10000000) throw error('后端历史保留数量无效');
            this.capture.configure(maxBytes, maxFrames);
            return {};
        }
        if (cmd === 'probe-stats') return { observedAt: performance.now(),
            sources: Object.fromEntries(this.retainedSources().filter(source => source.settings.mode === 'probe')
                .map(source => [source.key, { ...probeCounters(source, source.probeStatsOffset),
                    revision: source.probeStatsRevision, active: source.state === 'connected' && source.visible }])) };
        if (cmd === 'capture-diagnostics') return { capture: this.capture.diagnostics(),
            ...(header.memory === true && { processMemory: process.memoryUsage() }),
            sources: Object.fromEntries(this.retainedSources().map(source => [source.key, { stream: source.stream, sequence: source.sequence,
                state: source.state, visible: source.visible, driver: source.handle?.captureDiagnostics?.() ?? null,
                capture: source.captureCounts }])),
            connectionEvents: this.connectionEvents,
            queue: { size: this.owner?.depth ?? 0, highWater: this.highWater, overflows: this.overflows, feed: { ...this.feed } },
            replay: this.capture.replayDiagnostics?.(), waveletHistory: this.analysis.diagnostics?.() };
        if (cmd === 'capture-clear') {
            const cutoff = Date.now(), started = performance.now();
            const reason = ['reload', 'manual'].includes(header.reason) ? header.reason : 'unspecified';
            this.recordConnection('capture-clear-start', { detail: reason });
            for (const source of this.sources.values()) {
                source.captureAfter = cutoff;
                source.handle?.discardPending?.(cutoff);
            }
            for (const source of this.retainedSources()) {
                if (source.settings.mode !== 'probe') continue;
                const { receivedBytes, frames } = probeCounters(source);
                source.probeStatsOffset = { receivedBytes: -receivedBytes, frames: -frames };
                source.probeStatsRevision = ++this.probeStatsRevision;
            }
            await this.capture.clear();
            await this.analysis.clear?.();
            this.recordConnection('capture-clear-complete', { detail: reason, elapsedMs: performance.now() - started });
            return {};
        }
        if (cmd === 'decode-array-batch') return this.decodeArrayBatch(header, payload);
        if (cmd === 'workspace-collect') {
            const peer = this.owner;
            if (payload.length > liveAnalysisRequestLimit) throw error('同步请求需要使用 HTTP', 'workspace-collect-http');
            if (peer.collectingWorkspace) throw error('后台任务过多', 'busy');
            const task = decodeAnalysisJob(payload);
            if (task?.kind !== 'workspace-sync' || task.operation !== 'collect' || !task.since ||
                !Number.isFinite(task.cutoff) || task.boundaries || task.inputPending)
                throw error('实时同步消息无效');
            peer.collectingWorkspace = true;
            try {
                const started = performance.now();
                const body = encodeAnalysisJob(await this.analysis.run(prepareWorkspaceCapture(task, this.capture)));
                if (body.byteLength > liveAnalysisReplyLimit) throw error('同步回复需要使用 HTTP', 'workspace-collect-http');
                return { payload: new Uint8Array(body), computeMs: performance.now() - started };
            } finally { peer.collectingWorkspace = false; }
        }
        if (cmd === 'spectrogram-read') {
            const peer = this.owner;
            const http = () => error('该 STFT 请求需要使用 HTTP', 'spectrogram-read-http');
            if (payload.length > liveAnalysisRequestLimit || peer.readingStft || !peer.canQueue(liveAnalysisReplyLimit))
                throw http();
            const task = decodeAnalysisJob(payload);
            if (task?.kind !== cmd || !Number.isSafeInteger(task.latestFirst) || task.latestFirst < 0 ||
                task.requestFirst != null || task.requestEnd != null) throw http();
            peer.readingStft = true;
            try {
                const started = performance.now();
                const body = encodeAnalysisJob(await this.analysis.run(task));
                if (body.byteLength > liveAnalysisReplyLimit || !peer.canQueue(body.byteLength)) throw http();
                return { payload: new Uint8Array(body), computeMs: performance.now() - started };
            } finally { peer.readingStft = false; }
        }
        if (cmd === 'wavelet') {
            const { meta, payload: data } = await this.analysis.runWavelet(header, payload);
            return { ...meta, payload: data };
        }
        if (typeof key !== 'string' || !sourceId.test(key)) throw error('来源标识无效');
        if (cmd === 'open') return this.open(key, header.settings);
        if (cmd === 'close' || cmd === 'forget-capture') {
            const source = this.sources.get(key);
            if (source) this.recordConnection('source-close-request', { source,
                detail: cmd === 'forget-capture' ? cmd : header.reason === 'settings-change' ? header.reason : 'client-request' });
            await this.closeSource(key, cmd === 'close');
            return {};
        }
        const source = this.sources.get(key);
        if (!source || !source.handle && source.state !== 'reconnecting') throw error('来源未连接', 'source-closed');
        if (cmd === 'send') {
            if (!source.handle) throw error('来源正在自动重连', 'source-reconnecting');
            if (!source.handle.send) throw error('该来源不支持发送');
            await source.handle.send(payload);
            if (this.sources.get(key) === source) this.capture.record(source, { event: 'tx', timestamp: Date.now() }, payload);
        } else if (cmd === 'visibility') {
            if (!source.visible && header.visible !== false) source.captureAfter = Date.now();
            const changed = source.visible !== (header.visible !== false);
            source.visible = header.visible !== false;
            if (changed) {
                if (source.handle?.setPaused) source.handle.setPaused(!source.visible);
                else source.handle?.discardPending?.();
            }
            await this.capture.reset(source);
        } else if (cmd === 'array-format') await this.capture.setFormats(source, header);
        else throw error('未知命令');
        return {};
    }
}

function createBackendServer({ accessCode = generateAccessCode(), engine = 'cpu', root = workspaceRoot, openTransport, listDevices,
    captureFactory, analysisFactory, decodeArrayBatch, benchmarkRoute, log } = {}) {
    if (!openTransport) openTransport = (...args) => require('./node_transport.cjs').openTransport(...args);
    if (!listDevices) listDevices = (...args) => require('./node_transport.cjs').listDevices(...args);
    if (!captureFactory) captureFactory = options => new (require('./node_capture.cjs').NodeCapture)(options);
    if (!analysisFactory) analysisFactory = createAnalysis;
    if (!decodeArrayBatch) decodeArrayBatch = (header, payload) => {
        const result = require('./node_capture.cjs').decodeArrayBatch(header, payload);
        return { ...result.header, payload: result.payload };
    };
    const backend = new NodeBackend({ accessCode, engine, openTransport, listDevices, captureFactory, analysisFactory, decodeArrayBatch, log });
    const clients = new Set();
    const wss = new WebSocketServer({ noServer: true, maxPayload: messageLimit, perMessageDeflate: false });
    const maxAnalysis = analysisWorkerCount();
    let analysisJobs = 0, closing;
    const server = createServer((request, response) => void handleHttp(request, response).catch(cause => {
        if (response.headersSent) { response.destroy(cause); return; }
        json(response, cause instanceof URIError ? 400 : 500, { code: cause.code ?? 'request', error: cause.message });
    }));
    async function handleHttp(request, response) {
        const url = new URL(request.url, 'http://127.0.0.1');
        const { pathname } = url, { method } = request;
        if (pathname === '/api/v3/health' && method === 'GET')
            return json(response, 200, { protocol: 3, instance: backend.instance, engine: backend.engine });
        if (pathname === '/api/v3/release' && method === 'POST') {
            if (!authorizedOrigin(request) || !matchesSecret(bearer(request), backend.session)) {
                response.writeHead(403).end(); return;
            }
            const owner = backend.owner;
            await backend.release();
            owner?.socket.close();
            response.writeHead(204).end();
            return;
        }
        if (pathname === '/api/v3/analysis' && method === 'POST') {
            if (!authorizedOrigin(request)) return json(response, 403,
                { code: 'analysis-origin', error: '请从本地后端提供的网页发起分析' });
            const peer = backend.owner, secret = bearer(request);
            const allowed = () => peer?.open && peer === backend.owner && !backend.releasing && matchesSecret(secret, backend.session);
            const reject = () => json(response, 403, { code: 'analysis-session-inactive', error: '本地后端会话当前不可用' });
            if (!allowed()) return reject();
            if (analysisJobs >= maxAnalysis * 8) return json(response, 429, { code: 'busy', error: '后台任务过多' });
            analysisJobs++;
            try {
                const input = await bodyBuffer(request);
                if (!allowed()) return reject();
                const task = decodeAnalysisJob(input);
                if (!record(task) || typeof task.kind !== 'string') throw error('分析任务类型无效');
                const started = performance.now();
                if (task.kind === 'spectrogram-open' && response.destroyed) return;
                const analysis = backend.analysis;
                const result = await analysis.run(prepareWorkspaceCapture(task, backend.capture));
                if (task.kind === 'spectrogram-open' && result?.subscriptionId) {
                    const close = () => analysis.run({ kind: 'spectrogram-close', subscriptionId: result.subscriptionId }).catch(() => {});
                    if (response.destroyed || !allowed()) await close();
                    else response.once('close', () => { if (!response.writableFinished) void close(); });
                }
                if (response.destroyed) return;
                if (!allowed()) return reject();
                const output = Buffer.from(encodeAnalysisJob(result));
                response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
                    'Server-Timing': 'analysis;dur=' + (performance.now() - started).toFixed(2) });
                response.end(output);
            } catch (cause) {
                if (!allowed()) return reject();
                json(response, cause.code === 'analysis-size' ? 413 : 400, { code: cause.code ?? 'analysis', error: cause.message });
            } finally { analysisJobs--; }
            return;
        }
        if (benchmarkRoute && pathname.startsWith('/api/benchmark/')) {
            if (!authorizedOrigin(request) || !backend.owner?.open || !matchesSecret(bearer(request), backend.session))
                return json(response, 403, { error: '需要当前本地后端会话' });
            const payload = method === 'POST' ? JSON.parse(Buffer.from(await bodyBuffer(request)).toString('utf8')) : null;
            return json(response, 200, await benchmarkRoute({ pathname, method, payload, backend }));
        }
        if (!['GET', 'HEAD'].includes(method)) { response.writeHead(404).end(); return; }
        return serveFile(request, response, url, root);
    }
    function handlePeer(socket) {
        const peer = new Peer(socket);
        clients.add(peer);
        socket.on('pong', () => { peer.pong = true; });
        socket.on('error', () => socket.terminate());
        socket.on('close', code => { peer.wakeCapture?.(true); clients.delete(peer); backend.detach(peer, code); });
        socket.on('message', (data, binary) => {
            let header, payload;
            try {
                if (binary) ({ header, payload } = decodeV3Packet(data));
                else { header = JSON.parse(data.toString()); payload = Buffer.alloc(0); }
                if (!record(header)) throw error('控制消息必须是对象');
                if (peer.commands >= 48) throw error('后台任务过多', 'busy');
            } catch (cause) { peer.send({ id: header?.id, ok: false, code: cause.code ?? 'request', error: cause.message }); return; }
            peer.commands++;
            const work = async () => {
                try {
                    if (!peer.open) return;
                    if (backend.owner !== peer) {
                        if (header.cmd !== 'pair') throw error('请先绑定本地后端', 'pair-required');
                        const paired = await backend.pair(peer, header);
                        peer.send({ id: header.id, ok: true, ...paired });
                    } else if (header.cmd === 'capture-replay') backend.replay(peer, header);
                    else {
                        const received = header.clientSentMs === undefined ? null : Date.now();
                        const { payload: replyBytes, ...reply } = await (header.cmd === 'capture-next'
                            ? backend.nextCapture(peer, header.cursors) : backend.command(header, payload));
                        peer.send({ id: header.id, ok: true, ...reply,
                            ...(received === null ? {} : { serverReceivedMs: received, serverReplyMs: Date.now() }) }, replyBytes);
                    }
                } catch (cause) { peer.send({ id: header.id, ok: false, code: cause.code ?? 'request', error: cause.message }); }
                finally { peer.commands--; }
            };
            if (parallelCommands.has(header.cmd) && backend.owner === peer) void work();
            else peer.control = peer.control.then(work);
        });
    }
    server.on('upgrade', (request, socket, head) => {
        if (backend.stopping || request.url !== '/api/v3/session' || !authorizedOrigin(request)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
        }
        wss.handleUpgrade(request, socket, head, handlePeer);
    });
    const heartbeat = setInterval(() => {
        for (const peer of clients) if (peer.open) {
            if (!peer.pong) {
                peer.disconnectReason = 'heartbeat-timeout';
                peer.socket.terminate();
            }
            else { peer.pong = false; peer.socket.ping(); }
        }
    }, 15000);
    heartbeat.unref();
    return {
        backend, accessCode,
        async listen({ port = 0 } = {}) {
            server.listen(port, '127.0.0.1');
            await once(server, 'listening');
            return 'http://127.0.0.1:' + server.address().port;
        },
        close() {
            if (closing) return closing;
            backend.stopping = true;
            clearInterval(heartbeat);
            for (const { socket } of clients) socket.terminate();
            wss.close();
            const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
            server.closeAllConnections();
            closing = Promise.all([stopped, backend.release('后端停止')]).then(() => backend.capture.dispose?.());
            return closing;
        }
    };
}

module.exports = { createBackendServer };
