const test = require('node:test');
const assert = require('node:assert/strict');
const { DataParser } = require('../dataParser');
const { configureFrameIdleTimeout } = require('../frameIdleTimeout');

function backendProjection(sequence, { base = 0, consumed = 0, entries = [], values = [], timeout = false,
    binary = false } = {}) {
    const rows = new DataView(new ArrayBuffer(entries.length * 12));
    entries.forEach(([start, length, kind], index) => {
        rows.setInt32(index * 12, start, true);
        rows.setInt32(index * 12 + 4, length, true);
        rows.setUint32(index * 12 + 8, kind, true);
    });
    return { sequence, base, consumed, rows: binary ? new Uint8Array(rows.buffer) : rows,
        values: Float64Array.from(values), failures: 0, timeout };
}

test('bound array fallback replays a malformed projection and queued bytes together on the backend', async () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: true, headerHex: 'AB', dataType: 'int16', channelsCount: 1 });
    const frames = [];
    parser.onFrameParsed = (values, time, bytes, stamp, { byteOffset }) => frames.push([values[0], stamp, byteOffset]);
    parser.processBuffer = () => assert.fail('bound array parsing must not run in the browser');
    const partial = { timestamp: 1000, arrival: 1, byteOffset: 300, transportSequence: 20 };
    assert.equal(parser.appendBackendData(Uint8Array.of(0xab, 0xfe), partial, backendProjection(20),
        () => assert.fail('usable projections should be applied synchronously')), undefined);
    const first = { bytes: Uint8Array.of(0xff), stamp: { timestamp: 1001, arrival: 2, byteOffset: 302, transportSequence: 22 },
        projection: backendProjection(999, { base: 0, consumed: 1, timeout: true }) };
    const second = { bytes: Uint8Array.of(0xab, 2, 0), stamp: { timestamp: 1002, arrival: 3, byteOffset: 303, transportSequence: 23 } };
    let requests = 0;
    await parser.appendBackendBatch([first, second], async task => {
        requests++;
        assert.equal(task.kind, 'array-frame-replay');
        assert.deepEqual(task.pending, Uint8Array.of(0xab, 0xfe));
        assert.equal(task.arrival, 1);
        assert.deepEqual(task.parts.map(part => [part.arrival, ...part.bytes]), [[2, 0xff], [3, 0xab, 2, 0]]);
        return [backendProjection(task.parts[0].first,
            { base: -2, consumed: 1, entries: [[-2, 3, 0]], values: [-2], binary: true }),
            backendProjection(task.parts[1].first, { consumed: 3, entries: [[0, 3, 0]], values: [2], binary: true })];
    });
    assert.equal(requests, 1);
    assert.deepEqual(frames, [[-2, 1000, 300], [2, 1002, 303]]);
    assert.equal(first.projectionApplied, true);
    assert.equal(second.projectionApplied, true);
    assert.equal(parser.remoteNextByte, 26);
});

test('retrying an interrupted bound array batch does not duplicate its already-applied prefix', async () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, dataType: 'uint8', channelsCount: 1 });
    const output = [];
    parser.onFrameParsed = values => output.push(values[0]);
    const parts = [0, 1].map(first => ({
        bytes: Uint8Array.of(first), stamp: { byteOffset: first, arrival: first, transportSequence: first }
    }));
    parts[0].projection = backendProjection(0, { consumed: 1, entries: [[0, 1, 0]], values: [0] });
    await assert.rejects(parser.appendBackendBatch(parts, async () => { throw new Error('offline'); }), /offline/);
    assert.deepEqual(output, [0]);
    assert.equal(parts[0].projectionApplied, true);
    assert.equal(parts[1].projectionApplied, undefined);
    await parser.appendBackendBatch(parts, async task => {
        assert.equal(task.parts.length, 1);
        return [backendProjection(task.parts[0].first, { consumed: 1, entries: [[0, 1, 0]], values: [1] })];
    });
    assert.deepEqual(output, [0, 1]);
});

test('bound array repair is atomic on a malformed reply and drops replies after parser reset', async () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, dataType: 'uint16', channelsCount: 1 });
    parser.processBuffer = () => assert.fail('bound array parsing must not run in the browser');
    const parts = [0, 2].map(first => ({ bytes: Uint8Array.of(first, 0), stamp: { byteOffset: first, arrival: first } }));
    await assert.rejects(parser.appendBackendBatch(parts, async task => [
        backendProjection(task.parts[0].first, { consumed: 2, entries: [[0, 2, 0]], values: [0] }),
        backendProjection(task.parts[1].first, { consumed: 2, entries: [[0, 2, 0]], values: [] })]), /后端/);
    assert.equal(parser.frameCount, 0);
    let respond;
    const pending = parser.appendBackendData(parts[0].bytes, parts[0].stamp, null, task => new Promise(resolve => {
        respond = () => resolve([backendProjection(task.parts[0].first, { consumed: 2, entries: [[0, 2, 0]], values: [0] })]);
    }));
    parser.reset();
    respond();
    await pending;
    assert.equal(parser.frameCount, 0);
});

test('bound array replay carries backend idle timing and never joins a device sequence gap', async () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, dataType: 'uint16', channelsCount: 1 });
    configureFrameIdleTimeout(parser, { timeoutMs: 50, setTimeout: () => assert.fail('backend owns idle scheduling') });
    const dropped = [];
    parser.onFrameError = (reason, time, bytes, { byteOffset }) => dropped.push([reason, [...bytes], byteOffset]);
    parser.processBuffer = () => assert.fail('bound array parsing must not run in the browser');
    const partial = { timestamp: 1000, arrival: 2, byteOffset: 30, transportSequence: 10 };
    parser.appendBackendData(Uint8Array.of(1), partial, backendProjection(10));
    const parts = [
        { bytes: Uint8Array.of(2), stamp: { arrival: 70, byteOffset: 31, transportSequence: 11 } },
        { bytes: Uint8Array.of(3), stamp: { arrival: 72, byteOffset: 32, transportSequence: 24 } },
    ];
    await parser.appendBackendBatch(parts, async task => {
        assert.equal(task.format.idleTimeoutMs, 50);
        assert.equal(task.arrival, 2);
        assert.deepEqual(task.pending, Uint8Array.of(1));
        assert.equal(task.parts[1].first, task.parts[0].first + 2);
        return [backendProjection(task.parts[0].first, { timeout: true }), backendProjection(task.parts[1].first)];
    });
    parser.finishRemoteIdle(25);
    assert.deepEqual(dropped, [['timeout', [1], 30], ['incomplete', [2], 31], ['timeout', [3], 32]]);
    assert.equal(parser.frameCount, 0);
});

test('source metadata follows first bytes across split frames, resync and compaction', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: true, headerHex: 'AA', enableFooter: false,
        dataType: 'uint16', channelsCount: 1 });
    const frames = [];
    parser.onFrameParsed = (values, time, bytes, timestamp, metadata) => frames.push({ values, timestamp, ...metadata });
    parser.appendData(Uint8Array.of(0, 0xAA, 1), { timestamp: 1000, byteOffset: 30, order: 7 });
    parser.appendData(Uint8Array.of(0, 0xAA, 2, 0), { timestamp: 900, byteOffset: 33, order: 8 });
    assert.deepEqual(frames.map(frame => [frame.values[0], frame.timestamp, frame.byteOffset, frame.endByte, frame.order]),
        [[1, 1000, 31, 34, 7 + 1 / 3], [2, 900, 34, 37, 8 + 1 / 4]]);
});

test('reports consumer callback failures through a dedicated error hook', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, enableFooter: false,
        dataType: 'uint8', channelsCount: 1 });
    const errors = [];
    parser.onFrameParsed = () => { throw new Error('view failed'); };
    parser.onCallbackError = error => errors.push(error.message);
    assert.throws(() => parser.appendData(Uint8Array.of(7)), /view failed/);
    assert.deepEqual(errors, ['view failed']);
});

test('parsed frames include a system timestamp alongside their display time', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, enableFooter: false,
        dataType: 'uint8', channelsCount: 1 });
    let received;
    parser.onFrameParsed = (values, time, bytes, timestamp) => {
        received = { values, time, bytes, timestamp };
    };
    const before = Date.now();
    parser.appendData(Uint8Array.of(7));
    const after = Date.now();
    assert.equal(received.values[0], 7);
    assert.match(received.time, /^\d\d:\d\d:\d\d\.\d\d\d$/);
    assert.ok(received.timestamp >= before && received.timestamp <= after);
});

test('reassembles split headers, rejects bad footer and checksum, and keeps raw bytes', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: true, headerHex: 'AA BB', enableFooter: true,
        footerHex: '0D', enableChecksum: true, dataType: 'uint16',
        isLittleEndian: true, channelsCount: 1 });
    const frames = [], errors = [];
    parser.onFrameParsed = (values, time, bytes) => frames.push({ values, bytes: [...bytes] });
    parser.onFrameError = (type) => errors.push(type);
    parser.appendData(Uint8Array.of(0, 0xAA));
    parser.appendData(Uint8Array.of(0xBB, 0x34, 0x12, 0x0D, 0x46));
    parser.appendData(Uint8Array.of(0xAA, 0xBB, 1, 0, 0x00, 1,
        0xAA, 0xBB, 2, 0, 0x0D, 9));
    assert.deepEqual(frames.map(f => f.values[0]), [0x1234]);
    assert.deepEqual(frames[0].bytes, [0xAA, 0xBB, 0x34, 0x12, 0x0D, 0x46]);
    assert.ok(errors.includes('footer'));
    assert.ok(errors.includes('checksum'));
});

test('footer resync reports each discarded byte once without overlapping a valid frame', () => {
    for (const chunks of [
        [Uint8Array.of(0x10, 0x20, 0x30, 0xEE)],
        [Uint8Array.of(0x10, 0x20), Uint8Array.of(0x30, 0xEE)]
    ]) {
        const parser = new DataParser();
        parser.setFormat({ enableHeader: false, enableFooter: true, footerHex: 'EE',
            dataType: 'uint8', channelsCount: 1, enableChecksum: false });
        const reported = [];
        parser.onFrameError = (reason, time, bytes) => {
            assert.equal(reason, 'footer');
            reported.push({ kind: 'error', bytes: [...bytes] });
        };
        parser.onFrameParsed = (values, time, bytes) => {
            reported.push({ kind: 'frame', bytes: [...bytes] });
            assert.deepEqual(values, [0x30]);
        };
        for (const chunk of chunks) parser.appendData(chunk);
        assert.deepEqual(reported.flatMap(item => item.bytes), [0x10, 0x20, 0x30, 0xEE]);
        assert.deepEqual(reported.filter(item => item.kind === 'frame').map(item => item.bytes),
            [[0x30, 0xEE]]);
    }
});

test('header resync keeps rejected and accepted byte ranges separate', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: true, headerHex: 'AA', enableFooter: true,
        footerHex: 'EE', dataType: 'uint8', channelsCount: 1 });
    const reported = [];
    parser.onFrameError = (reason, time, bytes) => reported.push([reason, ...bytes]);
    parser.onFrameParsed = (values, time, bytes) => reported.push(['frame', ...bytes]);
    parser.appendData(Uint8Array.of(0xAA, 0xAA, 0, 0xEE));
    assert.deepEqual(reported, [
        ['footer', 0xAA],
        ['frame', 0xAA, 0, 0xEE]
    ]);
});

test('flushing an incomplete tail reports its bytes once and resets the parser', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, enableFooter: true, footerHex: 'EE',
        dataType: 'uint8', channelsCount: 1 });
    const reported = [];
    parser.onFrameError = (reason, time, bytes) => reported.push([reason, ...bytes]);
    parser.onFrameParsed = (values, time, bytes) => reported.push(['frame', ...bytes]);
    parser.appendData(Uint8Array.of(0x10, 0x20));
    parser.flushPending();
    assert.deepEqual(reported, [['footer', 0x10], ['incomplete', 0x20]]);
    assert.equal(parser.readOffset, 0);
    assert.equal(parser.writeOffset, 0);
    parser.appendData(Uint8Array.of(0x30, 0xEE));
    assert.deepEqual(reported.at(-1), ['frame', 0x30, 0xEE]);
});

test('decodes signed, unsigned, float and 64-bit payloads', () => {
    const cases = [
        ['int8', [0xFE], -2], ['uint8', [0xFE], 254],
        ['int16', [0xFE, 0xFF], -2], ['uint16', [0xFE, 0xFF], 65534],
        ['int32', [0xFE, 0xFF, 0xFF, 0xFF], -2],
        ['uint32', [0xFE, 0xFF, 0xFF, 0xFF], 4294967294],
        ['float32', [0, 0, 0x80, 0x3F], 1],
        ['float64', [0, 0, 0, 0, 0, 0, 0xF0, 0x3F], 1],
        ['int64', [0xFE, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF], -2],
        ['uint64', [2, 0, 0, 0, 0, 0, 0, 0], 2]
    ];
    for (const [dataType, bytes, expected] of cases) {
        const parser = new DataParser();
        parser.setFormat({ enableHeader: false, enableFooter: false,
            enableChecksum: false, dataType, isLittleEndian: true, channelsCount: 1 });
        let actual;
        parser.onFrameParsed = values => { actual = values[0]; };
        parser.appendData(Uint8Array.from(bytes));
        assert.equal(actual, expected, dataType);
    }
});

test('releases oversized temporary chunk storage after parsing', () => {
    const parser = new DataParser();
    parser.setFormat({ enableHeader: false, enableFooter: false, enableChecksum: false,
        dataType: 'float64', channelsCount: 1 });
    parser.appendData(new Uint8Array(1200000));
    assert.equal(parser.frameCount, 150000);
    assert.ok(parser.buffer.length <= 65536);
});
