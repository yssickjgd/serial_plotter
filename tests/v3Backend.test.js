const test = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { encodeV3Packet, decodeV3Packet, encodeAnalysisJob, decodeAnalysisJob, PythonBackendClient, PythonSource } = require('../v3Backend');
const { HistoryWorkerPool } = require('../historyWorkers');
const { DataParser } = require('../dataParser');
const { Protocol } = require('../protocolEngine');

function browserDecoders(t) {
    const workers = new Map();
    const wrapper = `
        const { parentPort, workerData } = require('node:worker_threads');
        globalThis.importScripts = () => require(workerData.backend);
        globalThis.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);
        parentPort.on('message', data => globalThis.onmessage({ data }));
        require(workerData.worker);
    `;
    return { workers, createDecoderWorker(name) {
        const worker = new Worker(wrapper, { eval: true, workerData: {
            backend: require.resolve('../v3Backend'), worker: require.resolve('../v3DecodeWorker')
        } });
        t.after(() => worker.terminate());
        const jobs = [], facade = {
            postMessage(message, transfer) {
                worker.postMessage(message, transfer);
                jobs.push(message.operation);
                facade.afterDispatch?.();
            },
            terminate() { return worker.terminate(); }
        };
        const ready = new Promise((resolve, reject) => {
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        worker.on('message', data => facade.onmessage?.({ data }));
        worker.on('error', error => facade.onerror?.(error));
        workers.set(name, { ready, jobs, facade });
        return facade;
    } };
}

test('workspace analysis uses the browser decoder and discards the result of a replaced socket', async t => {
    const { createDecoderWorker, workers } = browserDecoders(t);
    let result = { values: Float64Array.of(NaN, 5), index: 2n ** 61n, bulk: new Uint8Array(64 * 1024) };
    let buffer;
    const client = new PythonBackendClient({ createDecoderWorker, fetchRequest: async () => ({
        ok: true, headers: new Headers(), arrayBuffer: async () => buffer = encodeAnalysisJob(result)
    }) });
    Object.assign(client, { state: 'bound', session: 'session', socket: {}, base: 'http://127.0.0.1:7820' });
    const task = { kind: 'workspace-sync', operation: 'collect' };
    assert.deepEqual(await client.runAnalysis(task), result);
    const worker = workers.get('backend-analysis-decode');
    await worker.ready;
    assert.deepEqual(await client.runAnalysis(task), result);
    assert.deepEqual(worker.jobs, ['workspace-sync/collect']);
    assert.equal(buffer.byteLength, 0);
    result = { index: 4 };
    assert.deepEqual(await client.runAnalysis(task), result);
    assert.equal(worker.jobs.length, 1);
    assert.notEqual(buffer.byteLength, 0);
    result.bulk = new Uint8Array(64 * 1024);
    worker.facade.afterDispatch = () => { client.socket = {}; };
    await assert.rejects(client.runAnalysis(task), /会话已更换/);
});

test('browser capture decoder preserves cursor order, raw bytes and deinterleaved PCM', async t => {
    const { createDecoderWorker, workers } = browserDecoders(t);
    const client = new PythonBackendClient({ createDecoderWorker });
    const socket = client.socket = {};
    const received = [];
    client.captureDeliveryThrough = new Map();
    client.onCaptureDelivery = () => assert.equal(received.length, client.captureDeliveryThrough.get('stream') - 100);
    const source = new PythonSource(client, 'a');
    Object.assign(source, { connected: true, stream: 'stream', protocolRevision: 7 });
    const decodedSnapshots = [];
    const receive = source.receive.bind(source);
    source.receive = (...packet) => { decodedSnapshots.push(packet[3]); receive(...packet); };
    source.onData((raw, { protocol }) => received.push([[...raw], protocol?.values?.[0]]));
    source.onAudio(channels => received.push(channels.map(channel => [...channel])));
    const active = new Map([['stream', [source]]]);
    function batch(first, bulk = false) {
        const meta = { stream: 'stream', timestamp: first + 100 };
        const projection = new Uint8Array(encodeAnalysisJob({
            values: BigInt64Array.of(2n ** 60n), ...(bulk && { data: new Uint8Array(64 * 1024) })
        }));
        const raw = new Uint8Array(8 + projection.length);
        raw[0] = 255;
        raw.set(projection, 8);
        const packets = [
            encodeV3Packet({ ...meta, event: 'bytes', cursor: first,
                protocol: { revision: 7, bytes: 1, resultStart: 8 } }, raw, { align: true }),
            encodeV3Packet({ ...meta, event: 'pcm', cursor: first + 1, channels: 2 },
                new Uint8Array(Float32Array.of(1, 2, 3, 4).buffer), { align: true })
        ];
        const lengths = packets.map(packet => packet.byteLength);
        const padded = lengths.map(length => Math.ceil(length / 8) * 8);
        const payload = new Uint8Array(padded[0] + padded[1]);
        payload.set(new Uint8Array(packets[0]));
        payload.set(new Uint8Array(packets[1]), padded[0]);
        return { header: { lengths, gaps: [], deliveredThrough: { stream: first + 101 } }, payload };
    }
    const first = batch(1, true);
    await client.applyCaptureBatch(socket, first.header, first.payload, active, true);
    const worker = workers.get('backend-capture-decode');
    await worker.ready;
    const second = batch(3, true);
    await client.applyCaptureBatch(socket, second.header, second.payload, active, true);
    assert.deepEqual(worker.jobs, ['capture-batch']);
    assert.equal(second.payload.byteLength, 0);
    assert.deepEqual(received, [[[255], 2n ** 60n], [[1, 3], [2, 4]], [[255], 2n ** 60n], [[1, 3], [2, 4]]]);
    assert.deepEqual(decodedSnapshots[2].projection?.values, BigInt64Array.of(2n ** 60n));
    const small = batch(5);
    await client.applyCaptureBatch(socket, small.header, small.payload, active, true);
    assert.equal(worker.jobs.length, 1);
    assert.notEqual(small.payload.byteLength, 0);
    const stale = batch(7, true);
    worker.facade.afterDispatch = () => { client.socket = {}; };
    await assert.rejects(client.applyCaptureBatch(socket, stale.header, stale.payload, active, true), /已掉线/);
    assert.equal(source.lastCursor, 6);
    assert.equal(client.captureDeliveryThrough.get('stream'), 106);
});

test('V3 analysis preserves typed snapshots, non-finite samples and exact integers', () => {
    const task = { bytes: Uint8Array.of(255, 0).subarray(0, 1), values: Float64Array.of(-0, 3, NaN),
        limits: [Infinity, -Infinity, -0, NaN, 2n ** 63n + 5n], literal: { $v3: 'nan' } };
    assert.deepEqual(decodeAnalysisJob(encodeAnalysisJob(task)), task);
    assert.throws(() => decodeAnalysisJob(encodeAnalysisJob(task).slice(0, -1)), /任务数组/);
});

test('native protocol tasks are gated to fixed layouts and an unsupported schema still decodes locally', async () => {
    const client = new PythonBackendClient();
    client.session = 'active';
    client.analysisKinds = new Set(['protocol-decode']);
    const schema = Protocol.compile({ id: 'simple', schemaVersion: 3, messages: [{ id: 'record', name: 'frame',
        fields: [{ id: 'data', name: 'value', type: 'uint64', byteLength: 8 }] }] }).schema;
    assert.equal(client.supportsAnalysis({ kind: 'protocol-decode', schema }), true);
    assert.equal(client.supportsAnalysis({ kind: 'protocol-decode', schema: { ...schema, rules: [{ id: 'x' }] } }), false);
    let requests = 0;
    client.runAnalysis = async () => { requests++; throw Object.assign(new Error('Unsupported'), { code: 'protocol-schema-unsupported' }); };
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 0 });
    pool.backend = client;
    try {
        const [record] = await pool.runTask({ kind: 'protocol-decode', schema,
            records: [Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 64)] });
        assert.equal(record.fields.value, 2n ** 62n + 3n);
        assert.equal(requests, 1);
    } finally { pool.dispose(); }
});

test('worker pool routes supported jobs to a paired backend and honors explicit browser fallback', async () => {
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 0 });
    const task = { kind: 'time-scan', values: Float64Array.of(1, 2, 3), target: 2, start: 0 };
    let online = true;
    const backend = pool.backend = { session: 'session', supportsAnalysis: ({ kind }) => kind === 'time-scan',
        async runAnalysis(input) {
            assert.equal(input, task);
            if (!online) throw new Error('Python 后端未在线');
            return { index: 1, backend: true };
        } };
    try {
        assert.deepEqual(await pool.runTask(task), { index: 1, backend: true });
        online = false;
        await assert.rejects(pool.runTask(task), /未在线/);
        backend.session = null;
        assert.equal((await pool.runTask(task)).nearest, 1);
    } finally { pool.dispose(); }
});

test('V3 binary messages preserve subarray bytes and reject truncated headers', () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const packed = encodeV3Packet({ event: 'bytes', source: 'primary' }, data.subarray(1, 3));
    const { header, payload } = decodeV3Packet(packed);
    assert.deepEqual(header, { event: 'bytes', source: 'primary' });
    assert.deepEqual([...payload], [2, 3]);
    assert.equal(payload.buffer, packed);
    assert.throws(() => decodeV3Packet(packed.slice(0, 8)), /消息头/);
});

test('source recovery keeps the disconnect control available and delivers samples after the gap', () => {
    const source = new PythonSource({ sources: new Map() }, 'a');
    source.connected = true;
    source.stream = 'stream';
    const events = [];
    source.onStatusChange((connected, error, info) =>
        events.push({ connected, gap: info?.gap, reconnecting: info?.reconnecting, message: error?.message }));
    source.onData(bytes => events.push([...bytes]));
    source.receive({ event: 'source', stream: 'stream', cursor: 1, state: 'reconnecting', error: 'device invalidated' });
    assert.equal(source.connected, true);
    assert.equal(source.reconnecting, true);
    source.receive({ event: 'source', stream: 'stream', cursor: 1, state: 'reconnecting' });
    source.receive({ event: 'source', stream: 'stream', cursor: 2, state: 'connected', recovered: true, info: { label: 'Device' } });
    source.receive({ event: 'bytes', stream: 'stream', cursor: 3, sequence: 0, timestamp: 100 }, Uint8Array.of(7));
    assert.equal(source.info.label, 'Device');
    assert.equal(source.reconnecting, false);
    assert.deepEqual(events, [
        { connected: true, gap: true, reconnecting: true, message: 'device invalidated' },
        { connected: true, gap: undefined, reconnecting: undefined, message: undefined },
        [7]
    ]);
});

test('live Data_Array packets preserve archive bytes and join remote frames across reads', () => {
    const parser = new DataParser(), timeline = [], source = new PythonSource({ sources: new Map() }, 'a');
    source.connected = true;
    source.stream = 'stream';
    source.arrayRevision = 1;
    parser.setFormat({ enableHeader: true, headerHex: 'AB', dataType: 'int16', channelsCount: 1 });
    parser.processBuffer = () => assert.fail('matching backend frames should bypass the local parser');
    parser.onFrameParsed = (values, time, bytes, stamp, { byteOffset }) =>
        timeline.push({ values: [...values], bytes: [...bytes], stamp, byteOffset });
    source.onData((bytes, { timestamp, numeric }) => parser.appendData(bytes, { timestamp }, numeric));
    source.receive({ event: 'bytes', stream: 'stream', sequence: 0, timestamp: 100,
        array: { revision: 1, bytes: 2, rows: 0, valuesStart: 8, base: 0, consumed: 0, failures: 0 } },
    Uint8Array.of(0xAB, 0xFE, 0, 0, 0, 0, 0, 0));
    const final = new Uint8Array(32), positions = new DataView(final.buffer);
    final[0] = 0xFF;
    positions.setInt32(8, -2, true);
    positions.setInt32(12, 3, true);
    positions.setFloat64(24, -2, true);
    source.receive({ event: 'bytes', stream: 'stream', sequence: 2, timestamp: 110,
        array: { revision: 1, bytes: 1, rows: 1, valuesStart: 24, base: -2, consumed: 1, failures: 0 } }, final);
    assert.deepEqual(timeline, [{ values: [-2], bytes: [0xAB, 0xFE, 0xFF], stamp: 100, byteOffset: 0 }]);
    assert.equal(parser.frameCount, 1);
});

test('pairing, connection loss and explicit fallback keep the session bound as requested', async () => {
    const states = [];
    class Socket {
        constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd } = JSON.parse(data);
            if (cmd === 'pair') this.onmessage({ data: JSON.stringify({ id, ok: true, session: 'abc', instance: 'i' }) });
            else this.onmessage({ data: JSON.stringify({ id, ok: true }) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const client = new PythonBackendClient({ WebSocketClass: Socket, fetchRequest: null, onState: state => states.push(state) });
    await client.bind('http://127.0.0.1:8081', 'access');
    assert.equal(client.state, 'bound');
    client.socket.close();
    assert.equal(client.state, 'offline');
    assert.equal(client.session, 'abc');
    await client.bind('http://127.0.0.1:8081');
    assert.equal(client.state, 'bound');
    await client.fallback();
    assert.equal(client.session, null);
    assert.deepEqual(states, ['bound', 'offline', 'bound', 'browser']);
});

test('one explicit logout releases the session even when acquisition closes its WebSocket first', async () => {
    const states = [], releases = [];
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd } = JSON.parse(data);
            assert.equal(cmd, 'pair');
            this.onmessage({ data: JSON.stringify({ id, ok: true, session: 'session', instance: 'local' }) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const client = new PythonBackendClient({ WebSocketClass: Socket, onState: state => states.push(state),
        async fetchRequest(url, options) {
            releases.push([url.pathname, options.headers.Authorization]);
            client.socket.close();
            return { status: 204, ok: true };
        } });
    await client.bind('http://127.0.0.1:8765', 'code');
    await client.fallback();
    assert.deepEqual(releases, [['/api/v3/release', 'Bearer session']]);
    assert.deepEqual(states, ['bound', 'browser']);
    assert.equal(client.session, null);
});

test('analysis detects a detached Python session before the WebSocket close event and can resume it', async () => {
    const states = [];
    let status = 403, reason = 'analysis-origin';
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id } = JSON.parse(data);
            this.onmessage({ data: JSON.stringify({ id, ok: true, session: 'resume', instance: 'local' }) });
        }
        close() { this.readyState = 2; }
    }
    const client = new PythonBackendClient({ WebSocketClass: Socket, onState: state => states.push(state),
        fetchRequest: async () => status === 403
            ? { ok: false, status, json: async () => ({ code: reason, error: reason }) }
            : { ok: true, headers: new Headers(), arrayBuffer: async () => encodeAnalysisJob({ index: 1 }) } });
    const base = 'http://127.0.0.1:7820', task = { kind: 'time-scan' };
    await client.bind(base, 'code');
    await assert.rejects(client.runAnalysis(task), { code: 'analysis-origin' });
    const socket = client.socket;
    assert.equal(client.state, 'bound');
    reason = 'analysis-session-inactive';
    await assert.rejects(client.runAnalysis(task), { code: reason });
    assert.equal(client.state, 'offline');
    assert.equal(client.socket, null);
    assert.equal(client.session, 'resume');
    await client.bind(base);
    socket.onclose();
    status = 200;
    assert.deepEqual(await client.runAnalysis(task), { index: 1 });
    assert.deepEqual(states, ['bound', 'offline', 'bound']);
});

test('a resumed Python source delivers only missing records and reports an evicted prefix', async () => {
    const received = [], gaps = [], startingCursors = [], replayStates = [];
    let reconnect = false, step = 0;
    const record = (cursor, character) => [
        { event: 'bytes', source: 'a', stream: 'stream', cursor, timestamp: 200 + cursor },
        Uint8Array.of(character.charCodeAt(0))
    ];
    const live = (socket, cursor, character) => socket.onmessage({ data: encodeV3Packet(...record(cursor, character)) });
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd, cursors } = JSON.parse(data);
            const reply = extra => this.onmessage({ data: JSON.stringify({ id, ok: true, ...extra }) });
            if (cmd === 'pair') {
                reply({ session: 'resume', instance: 'instance', captureReplay: { pending: reconnect },
                    ...(reconnect && { sources: [{ id: 'a', stream: 'stream', state: 'opening', visible: true,
                        arrayFormat: null, arrayRevision: null }] }) });
            } else if (cmd === 'open') reply({ stream: 'stream' });
            else if (cmd === 'capture-replay') {
                startingCursors.push(cursors.stream);
                const isLast = step++ > 0;
                const packets = (isLast ? [record(5, 'E')] : [record(3, 'C'), record(4, 'D')])
                    .map(args => new Uint8Array(encodeV3Packet(...args)));
                const sizes = packets.map(packet => Math.ceil(packet.length / 8) * 8);
                const payload = new Uint8Array(sizes.reduce((total, size) => total + size));
                let offset = 0;
                packets.forEach((packet, index) => { payload.set(packet, offset); offset += sizes[index]; });
                this.onmessage({ data: encodeV3Packet({ id, ok: true, lengths: packets.map(packet => packet.length),
                    gaps: isLast ? [] : ['stream'], floors: { stream: 3 }, heads: { stream: 5 },
                    cursors: { stream: isLast ? 5 : 4 }, live: isLast,
                    ...(isLast && { states: { stream: 'connected' } }) }, payload) });
            } else assert.fail(cmd);
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const client = new PythonBackendClient({ WebSocketClass: Socket, fetchRequest: null });
    client.onCaptureReplay = progress => replayStates.push(progress);
    const source = new PythonSource(client, 'a');
    source.onData(bytes => received.push(String.fromCharCode(...bytes)));
    source.onStatusChange((_, error, info) => { if (info?.gap) gaps.push(received.length); });
    await client.bind('http://127.0.0.1:8765', 'code');
    await source.connect({ mode: 'serial' });
    live(client.socket, 1, 'A');
    client.socket.close();
    reconnect = true;
    await client.bind('http://127.0.0.1:8765');
    live(client.socket, 5, 'E');
    live(client.socket, 6, 'F');
    assert.deepEqual(received, ['A', 'C', 'D', 'E', 'F']);
    assert.deepEqual(gaps, [1]);
    assert.deepEqual(startingCursors, [1, 4]);
    assert.deepEqual(replayStates, [{ processed: 2, pending: 1 }, null]);
    assert.equal(client.replaying, false);
    client.socket.close();
});
