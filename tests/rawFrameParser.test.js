const test = require('node:test');
const assert = require('node:assert/strict');
const rawModule = require('node:fs').existsSync(require('node:path').join(__dirname, '../rawFrameParser.js'))
    ? require('../rawFrameParser') : {};

test('size segments retain every byte and recognize a delimiter across forced cuts', () => {
    const f = fixture({ boundary: 'crlf', maxFrameBytes: 2 });
    f.parser.appendData(Uint8Array.of(65, 13), { timestamp: 100 });
    f.parser.appendData(Uint8Array.of(10, 66, 67), { timestamp: 200 });
    f.parser.flushPending();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[65, 13], [10], [66, 67]]);
    assert.deepEqual(f.frames.map(frame => frame.endReason), ['limit', 'delimiter', 'limit']);
    assert.equal(f.frames[0].segmented, true);
    assert.equal(f.frames[0].streamEnded, false);
    assert.deepEqual(f.frames.map(frame => frame.timestamp), [100, 200, 200]);
    assert.ok(f.parser.length <= 2);
});

test('idle and UTF16 framing remain bounded at odd size limits', () => {
    const idle = fixture({ maxFrameBytes: 3 });
    idle.parser.appendData(Uint8Array.of(1, 2, 3, 4, 5, 6, 7));
    idle.parser.flushPending();
    assert.deepEqual(idle.frames.map(frame => frame.bytes), [[1, 2, 3], [4, 5, 6], [7]]);
    const text = fixture({ boundary: 'crlf', encoding: 'utf-16le', maxFrameBytes: 3 });
    text.parser.appendData(Uint8Array.of(65, 0, 13, 0, 10, 0, 66, 0));
    text.parser.flushPending();
    assert.deepEqual(text.frames.map(frame => frame.bytes), [[65, 0, 13], [0, 10, 0], [66, 0]]);
    assert.equal(text.frames[1].endReason, 'delimiter');
});

test('backend idle and limit cuts preserve offsets even if the webpage receives its second block late', () => {
    const f = fixture({ idleGapSeconds: .001, maxFrameBytes: 3 });
    f.parser.appendData(Uint8Array.of(1, 2), { timestamp: 100, arrival: 0 },
        { before: 0, ends: [], gapBefore: false, sequence: 0 });
    f.at(30);
    f.fire();
    assert.equal(f.frames.length, 0);
    f.parser.appendData(Uint8Array.of(3, 4), { timestamp: 101, arrival: 40 },
        { before: 2, ends: [1], gapBefore: false, sequence: 2 });
    f.parser.finishBackendRawIdle(3);
    assert.equal(f.frames.length, 1);
    f.parser.finishBackendRawIdle(4);
    assert.deepEqual(f.frames.map(({ bytes, endReason, timestamp, segmented }) =>
        ({ bytes, endReason, timestamp, segmented })), [
        { bytes: [1, 2, 3], endReason: 'limit', timestamp: 100, segmented: true },
        { bytes: [4], endReason: 'idle', timestamp: 101, segmented: true }
    ]);
});

function lineFlags(tail, marks, length) {
    const dense = length !== undefined;
    const bytes = new Uint8Array(dense ? length * 2 : marks.length * 4), view = new DataView(bytes.buffer);
    marks.forEach(([end, flags], index) => {
        if (dense) view.setUint16((end - 1) * 2, flags, true);
        else { view.setUint16(index * 4, end - 1, true); view.setUint16(index * 4 + 2, flags, true); }
    });
    return { lines: { tail, dense, bytes } };
}

test('strict raw recovery reframes a split UTF-16 delimiter in one backend request', async () => {
    const { run } = require('../backend/raw_kernel.cjs').createRawReplay();
    const format = { boundary: 'crlf', encoding: 'utf-16le', maxFrameBytes: 3 };
    const local = fixture(format), remote = fixture(format);
    remote.parser._endsWithDelimiter = () => assert.fail('The bound browser must not scan delimiters');
    let calls = 0, byteOffset = 11;
    const request = task => { calls++; return Promise.resolve(run(task)); };
    const parts = [[65, 0, 13], [0, 10], [0, 66, 0]].map((part, index) => {
        const bytes = Uint8Array.from(part);
        const stamp = { byteOffset, streamStartByte: 11, timestamp: 100 + index, arrival: index };
        byteOffset += bytes.length;
        local.parser.appendData(bytes, stamp);
        return { bytes, stamp, projection: index === 0 ? lineFlags([], []) : null };
    });
    await remote.parser.appendBackendBatch(parts, request);
    await remote.parser.finishBackendRawRecovery({ endStream: true }, request);
    local.parser.flushPending();
    assert.equal(calls, 2);
    assert.deepEqual(remote.frames, local.frames);
});

test('strict raw fallback restores an assisted pending candidate entirely in the backend', async () => {
    const { run } = require('../backend/raw_kernel.cjs').createRawReplay();
    const { decodeAnalysisJob, encodeAnalysisJob } = require('../v3Backend');
    const stream = 'strict-protocol-raw';
    const format = { maxFrameBytes: 3, idleGapSeconds: .01, protocolFraming: {
        id: 'strict-fixed', framing: { header: [170], fixedLength: 3 }, payloadOffset: 1,
        messages: [{ id: 'packet', fields: [{ name: 'value', type: 'uint16' }] }]
    } };
    const local = fixture(format), remote = fixture(format);
    remote.parser._appendFramed = () => assert.fail('The bound browser must not scan protocol frames');
    remote.parser._restoreLocalFollowScan = () => assert.fail('The bound browser must not rebuild framing');
    const roundTrip = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const request = task => Promise.resolve(roundTrip(run(roundTrip(task))));
    run({ kind: 'raw-live-open', stream, format });
    const first = Uint8Array.of(99, 170, 1), firstStamp = { byteOffset: 0, timestamp: 100, arrival: 0 };
    const next = Uint8Array.of(2, 55), nextStamp = { byteOffset: 3, timestamp: 101, arrival: 1 };
    const follow = run({ kind: 'raw-live-push', stream, bytes: first, metadata: firstStamp });
    assert.equal(remote.parser.appendBackendData(first, firstStamp, { follow }, request), undefined);
    await remote.parser.appendBackendData(next, nextStamp, undefined, request);
    remote.parser.resumeTimers();
    assert.equal(remote.timers.size, 0);
    await remote.parser.finishBackendRawRecovery({ arrival: 11 }, request);
    local.parser.appendData(first, firstStamp);
    local.parser.appendData(next, nextStamp);
    local.at(11); local.fire();
    assert.deepEqual(remote.frames, local.frames);
});

test('strict Data_Raw preserves physical idle gaps and byte order through recovery', async () => {
    const { run } = require('../backend/raw_kernel.cjs').createRawReplay();
    const format = { maxFrameBytes: 3, idleGapSeconds: .01 };
    const remote = fixture(format), events = [];
    remote.parser._emit = () => assert.fail('The bound browser must not find idle framing locally');
    remote.parser.onRawData = bytes => events.push(['bytes', [...bytes]]);
    remote.parser.onFrameParsed = (bytes, _time, _timestamp, frame) => events.push([frame.endReason, [...bytes]]);
    const request = task => Promise.resolve(run(task));
    await remote.parser.appendBackendBatch([
        { bytes: Uint8Array.of(1, 2), stamp: { arrival: 1, timestamp: 100, byteOffset: 0 } },
        { bytes: Uint8Array.of(3), stamp: { arrival: 16, timestamp: 101, byteOffset: 2 } },
        { bytes: Uint8Array.of(4), stamp: { arrival: 17, timestamp: 102, byteOffset: 3 } }
    ], request);
    await remote.parser.finishBackendRawRecovery({ arrival: 24 }, request);
    assert.equal(remote.parser.pendingIdleFrame().bytes.length, 2);
    await remote.parser.finishBackendRawRecovery({ arrival: 27 }, request);
    assert.deepEqual(events, [ ['bytes', [1, 2]], ['idle', [1, 2]], ['bytes', [3]], ['bytes', [4]], ['idle', [3, 4]] ]);
    assert.throws(() => remote.parser.appendData(Uint8Array.of(5)), /本地后端断帧/);
});

test('strict raw replay discards a late recovery result after a reset', async () => {
    const { run } = require('../backend/raw_kernel.cjs').createRawReplay();
    const remote = fixture({ maxFrameBytes: 1 });
    let resolve;
    const request = task => new Promise(done => { resolve = () => done(run(task)); });
    const pending = remote.parser.appendBackendData(Uint8Array.of(65), { timestamp: 10, arrival: 0 }, null, request);
    remote.parser.reset();
    resolve();
    await pending;
    assert.equal(remote.frames.length, 0);
    assert.equal(remote.parser.nextByte, 0);
});

test('strict raw batch marks projected items so a retry cannot duplicate them', async () => {
    const { run } = require('../backend/raw_kernel.cjs').createRawReplay();
    const remote = fixture({ maxFrameBytes: 2 });
    const parts = [
        { bytes: Uint8Array.of(1, 2), stamp: { timestamp: 100, arrival: 0 },
            projection: { before: 0, ends: [2], gapBefore: false, sequence: 0 } },
        { bytes: Uint8Array.of(3, 4), stamp: { timestamp: 101, arrival: 1 } }
    ];
    await assert.rejects(remote.parser.appendBackendBatch(parts, () => Promise.reject(new Error('backend unavailable'))),
        /backend unavailable/);
    assert.deepEqual(parts.map(part => Boolean(part.projectionApplied)), [true, false]);
    await remote.parser.appendBackendBatch(parts.filter(part => !part.projectionApplied), task => run(task));
    assert.ok(parts.every(part => part.projectionApplied));
    assert.deepEqual(remote.frames.map(frame => frame.bytes), [[1, 2], [3, 4]]);
});

test('leaving backend framing restores the Web preview timer for a pending frame', () => {
    const remote = fixture({ idleGapSeconds: .01 });
    const bytes = Uint8Array.of(1, 2);
    remote.parser.appendBackendData(bytes, { timestamp: 100, arrival: 0 },
        { before: 0, ends: [], gapBefore: false, sequence: 0 }, () => assert.fail('Compatible projection'));
    assert.equal(remote.timers.size, 0);
    remote.parser.setBackendFramingRequired(false);
    assert.equal(remote.timers.size, 1);
    remote.at(10); remote.fire();
    assert.deepEqual(remote.frames.map(frame => frame.bytes), [[1, 2]]);
});

test('backend line flags preserve UTF-16 parity, split CRLF and limit cuts without rescanning payload bytes', () => {
    for (const [encoding, first, next, tail, flag] of [
        ['utf-16be', [0, 65, 0, 13, 0], [10, 0, 66, 0, 13, 0, 10], [0, 13, 0], 1024],
        ['utf-16le', [65, 0, 13, 0, 10], [0, 66, 0, 13, 0, 10, 0], [13, 0, 10], 64]
    ]) {
        const format = { boundary: 'crlf', encoding, maxFrameBytes: 3 };
        const local = fixture(format), remote = fixture(format);
        remote.parser._endsWithDelimiter = () => assert.fail('Backend matches must prevent bytewise rescanning');
        const firstStamp = { byteOffset: 11, streamStartByte: 11, timestamp: 100 };
        const nextStamp = { byteOffset: 16, streamStartByte: 11, timestamp: 200 };
        local.parser.appendData(Uint8Array.from(first), firstStamp);
        local.parser.appendData(Uint8Array.from(next), nextStamp);
        remote.parser.appendData(Uint8Array.from(first), firstStamp, lineFlags([], []));
        remote.parser.appendData(Uint8Array.from(next), nextStamp, lineFlags(tail, [[1, flag], [7, flag]], next.length));
        assert.deepEqual(remote.frames, local.frames);
        assert.equal(remote.frames.filter(frame => frame.endReason === 'delimiter').length, 2);
    }
});

test('backend line flags cannot splice a delimiter across a local stream end', () => {
    const f = fixture({ boundary: 'crlf' });
    f.parser.appendData(Uint8Array.of(65, 13), { byteOffset: 0 }, lineFlags([], []));
    f.parser.flushPending();
    f.parser.appendData(Uint8Array.of(10, 66, 13, 10), { byteOffset: 2 }, lineFlags([65, 13], [[1, 4], [4, 4]]));
    assert.deepEqual(f.frames.map(frame => [frame.endReason, frame.bytes]), [
        ['stream', [65, 13]], ['delimiter', [10, 66, 13, 10]]
    ]);
});

test('backend assisted raw framing keeps checksum-independent array boundaries and server idle time', () => {
    const { createRawReplay } = require('../backend/raw_kernel.cjs');
    const format = { maxFrameBytes: 3, idleGapSeconds: .01, arrayFraming: {
        header: Uint8Array.of(170), footer: Uint8Array.of(13, 10), footerOffset: 3, frameLength: 6
    } };
    const local = fixture(format), remote = fixture(format), { run } = createRawReplay();
    const stream = 'array-raw';
    run({ kind: 'raw-live-open', stream, format });
    remote.parser._scanArray = () => assert.fail('Projection runs the array framing in the backend');
    let offset = 0;
    for (const [body, arrival] of [[[99, 170, 1], 1], [[2, 13, 10, 255, 5, 6], 2]]) {
        const bytes = Uint8Array.from(body), stamp = { byteOffset: offset, timestamp: 100 + arrival, arrival };
        const follow = run({ kind: 'raw-live-push', stream, bytes, metadata: stamp });
        local.parser.appendData(bytes, stamp);
        remote.parser.appendData(bytes, { ...stamp, arrival: arrival * 100 }, { follow });
        offset += bytes.length;
    }
    const flush = run({ kind: 'raw-live-flush', stream, arrival: 12 });
    remote.parser.finishBackendRawFollow(flush);
    local.at(12); local.fire();
    const project = f => f.frames.map(({ bytes, byteOffset, timestamp, endReason, segmented }) =>
        ({ bytes, byteOffset, timestamp, endReason, segmented }));
    assert.deepEqual(project(remote), project(local));
    assert.deepEqual(remote.frames.map(({ endReason }) => endReason), ['unmatched', 'array', 'idle']);
});

test('assisted raw projection keeps pending protocol bytes through metadata loss and rejoins on the next frame', () => {
    const { createRawReplay } = require('../backend/raw_kernel.cjs');
    const format = { maxFrameBytes: 3, idleGapSeconds: .01, protocolFraming: {
        id: 'raw-fixed', framing: { header: [170], fixedLength: 3 }, payloadOffset: 1,
        messages: [{ id: 'packet', fields: [{ name: 'value', type: 'uint16' }] }]
    } };
    const local = fixture(format), remote = fixture(format), { run } = createRawReplay();
    const stream = 'protocol-raw';
    run({ kind: 'raw-live-open', stream, format });
    let offset = 0;
    for (const [index, body] of [[99, 170, 1], [2], [170, 3], [4]].entries()) {
        const bytes = Uint8Array.from(body), stamp = { byteOffset: offset, timestamp: 100 + index, arrival: index };
        const follow = run({ kind: 'raw-live-push', stream, bytes, metadata: stamp });
        local.parser.appendData(bytes, stamp);
        remote.parser.appendData(bytes, stamp, index === 1 ? undefined : { follow });
        offset += bytes.length;
    }
    assert.equal(remote.parser.backendFollowFramed, true);
    assert.deepEqual(remote.frames, local.frames);
    assert.deepEqual(remote.frames.map(({ bytes, endReason }) => [bytes, endReason]), [
        [[99], 'unmatched'], [[170, 1, 2], 'protocol'], [[170, 3, 4], 'protocol']
    ]);
});

test('forced backend assisted raw flush publishes a stream boundary before the idle deadline', () => {
    const { createRawReplay } = require('../backend/raw_kernel.cjs');
    const format = { maxFrameBytes: 1024, idleGapSeconds: 1, arrayFraming: {
        header: Uint8Array.of(170), footer: Uint8Array.of(10), footerOffset: 2, frameLength: 3
    } };
    const remote = fixture(format), { run } = createRawReplay(), stream = 'forced-raw-end';
    run({ kind: 'raw-live-open', stream, format });
    const bytes = Uint8Array.of(170, 7), metadata = { byteOffset: 20, timestamp: 203, arrival: 1 };
    const follow = run({ kind: 'raw-live-push', stream, bytes, metadata });
    remote.parser.appendData(bytes, metadata, { follow });
    assert.equal(follow.deadline, 1001);
    const end = run({ kind: 'raw-live-flush', stream, arrival: 2, idleOnly: false });
    assert.equal(end.streamEnded, true);
    assert.equal(remote.parser.finishBackendRawFollow(end), true);
    assert.deepEqual(remote.frames.map(({ bytes, endReason, streamEnded }) => [bytes, endReason, streamEnded]),
        [[[170, 7], 'stream', true]]);
    assert.equal(remote.parser.backendFollowFramed, false);
});

test('array boundaries take priority over raw size cuts, with footer-only resynchronization and idle fallback', () => {
    const footer = Uint8Array.of(13, 10);
    const f = fixture({ idleGapSeconds: 0.001, maxFrameBytes: 3, arrayFraming: {
        header: new Uint8Array(0), footer, footerOffset: 4, frameLength: 6
    } });
    f.parser.appendData(Uint8Array.of(99, 1, 2, 3), { timestamp: 100 });
    f.at(.5);
    f.parser.appendData(Uint8Array.of(4, 13, 10, 20, 21, 22, 23), { timestamp: 101 });
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[99], [1, 2, 3, 4, 13, 10]]);
    assert.deepEqual(f.frames.map(frame => frame.timestamp), [100, 100]);
    f.at(2); f.fire();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[99], [1, 2, 3, 4, 13, 10], [20, 21, 22], [23]]);
    assert.deepEqual(f.frames.map(frame => frame.endReason), ['unmatched', 'array', 'limit', 'idle']);
});

test('an idle gap after an exact size limit starts a fresh unsegmented frame', () => {
    const f = fixture({ maxFrameBytes: 2 });
    f.parser.appendData(Uint8Array.of(1, 2));
    f.at(20); f.parser.appendData(Uint8Array.of(3));
    f.at(30); f.fire();
    assert.equal(f.frames[1].segmented, false);
});

function fixture(format = {}) {
    assert.equal(typeof rawModule.RawFrameParser, 'function', 'raw framing must be available');
    let now = 0, wallNow = 1700000000000, timerId = 0;
    const timers = new Map(), frames = [], received = [];
    const parser = new rawModule.RawFrameParser({ now: () => now, wallNow: () => wallNow,
        setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
        clearTimeout: id => timers.delete(id) });
    parser.setFormat({ boundary: 'idle', idleGapSeconds: 0.01, encoding: 'utf-8', ...format });
    parser.onFrameParsed = (bytes, time, timestamp, metadata) => frames.push({ bytes: [...bytes], time, timestamp, ...metadata });
    parser.onRawData = (bytes, time) => received.push({ bytes: [...bytes], time });
    return { parser, frames, received, timers, at: (ms, wall = 1700000000000 + ms) => { now = ms; wallNow = wall; },
        fire: () => { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(timer => timer.callback()); } };
}

test('deferred idle assembly preserves frame parts and restores the pending live tail', () => {
    const f = fixture();
    const batches = [];
    assert.equal(typeof f.parser.setFramePartsCallback, 'function');
    f.parser.setFramePartsCallback((parts, time, timestamp, metadata) =>
        batches.push({ parts: parts.map(bytes => [...bytes]), timestamp, ...metadata }));
    f.parser.appendData(Uint8Array.of(1, 2));
    f.at(8); f.parser.appendData(Uint8Array.of(3));
    f.at(18); f.parser.appendData(Uint8Array.of(4));
    assert.deepEqual(batches.map(frame => frame.parts), [[[1, 2], [3]]]);
    assert.equal(batches[0].byteOffset, 0);
    assert.equal(batches[0].endByte, 3);
    assert.equal(batches[0].timestamp, 1700000000000);
    assert.equal(f.frames.length, 0);
    f.parser.setFramePartsCallback(null);
    f.at(20); f.parser.appendData(Uint8Array.of(5));
    f.at(30); f.fire();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[4, 5]]);
    assert.equal(f.parser.frameCount, 2);
    const line = fixture({ boundary: 'lf' });
    assert.throws(() => line.parser.setFramePartsCallback(() => {}), /idle|空闲/);
});

test('idle parser groups bytes and keeps the first arrival timestamp', () => {
    const f = fixture();
    f.parser.appendData(Uint8Array.of(1, 2));
    f.at(8); f.parser.appendData(Uint8Array.of(3));
    f.at(18); f.fire();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[1, 2, 3]]);
    assert.equal(f.frames[0].timestamp, 1700000000000);
    assert.equal(f.frames[0].incomplete, false);
    assert.equal(f.parser.frameCount, 1);
    assert.equal(f.parser.failCount, 0);
    assert.equal(f.received.length, 2);
});

test('delayed and early idle timers cannot merge separated frames or finish too soon', () => {
    const f = fixture();
    f.parser.appendData(Uint8Array.of(1));
    f.at(5); f.fire();
    assert.equal(f.frames.length, 0);
    f.at(20, 1600000000000); f.parser.appendData(Uint8Array.of(2));
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[1]]);
    f.at(30); f.fire();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[1], [2]]);
    assert.equal(f.frames[1].timestamp, 1600000000000);
});

test('all line separators retain delimiters, split across chunks, and preserve empty lines', () => {
    for (const [boundary, delimiter] of [['cr', [13]], ['lf', [10]], ['crlf', [13, 10]], ['lfcr', [10, 13]]]) {
        const f = fixture({ boundary });
        f.parser.appendData(Uint8Array.of(65, ...delimiter.slice(0, 1)));
        f.at(2); f.parser.appendData(Uint8Array.of(...delimiter.slice(1), ...delimiter, 66));
        f.parser.flushPending();
        assert.deepEqual(f.frames.map(frame => frame.bytes), [[65, ...delimiter], delimiter, [66]], boundary);
        assert.deepEqual(f.frames.map(frame => frame.incomplete), [false, false, true]);
        assert.equal(f.timers.size, 0);
    }
});

test('UTF-16 line matching respects character alignment and fragmented code units', () => {
    for (const [encoding, bytes, expected] of [
        ['utf-16le', [13, 1, 65, 0, 13, 0, 10, 0, 66, 0], [[13, 1, 65, 0, 13, 0, 10, 0], [66, 0]]],
        ['utf-16be', [1, 13, 0, 65, 0, 13, 0, 10, 0, 66], [[1, 13, 0, 65, 0, 13, 0, 10], [0, 66]]]
    ]) {
        const f = fixture({ boundary: 'crlf', encoding });
        bytes.forEach(byte => f.parser.appendData(Uint8Array.of(byte)));
        f.parser.flushPending();
        assert.deepEqual(f.frames.map(frame => frame.bytes), expected);
    }
});

test('flush retains pending data, reset cancels it, and formats validate before resetting', () => {
    const f = fixture();
    f.parser.appendData(Uint8Array.of(1));
    assert.throws(() => f.parser.setFormat({ boundary: 'other' }));
    assert.throws(() => f.parser.setFormat({ boundary: 'idle', idleGapSeconds: -1 }));
    assert.throws(() => f.parser.setFormat({ encoding: 'invalid' }));
    f.parser.flushPending();
    assert.deepEqual(f.frames[0].bytes, [1]);
    assert.equal(f.frames[0].incomplete, false);
    assert.equal(f.timers.size, 0);
    f.parser.appendData(Uint8Array.of(2));
    f.parser.reset(); f.at(100); f.fire();
    assert.equal(f.frames.length, 1);
    f.parser.flushPending();
    assert.equal(f.frames.length, 1);
});

test('callback exceptions are surfaced after preserving parser progress', () => {
    const f = fixture({ boundary: 'lf' });
    let error;
    f.parser.onCallbackError = value => { error = value; };
    f.parser.onFrameParsed = () => { throw new Error('callback failed'); };
    assert.throws(() => f.parser.appendData(Uint8Array.of(1, 10)), /callback failed/);
    assert.equal(error.message, 'callback failed');
    f.parser.onFrameParsed = () => {};
    f.parser.flushPending();
    assert.equal(f.parser.frameCount, 1);
});

test('default browser timers are invoked with their global receiver', () => {
    const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
    const timers = [];
    globalThis.setTimeout = function(callback) {
        assert.equal(this, globalThis, 'Window.setTimeout requires its Window receiver');
        timers.push(callback); return timers.length;
    };
    globalThis.clearTimeout = function() {
        assert.equal(this, globalThis, 'Window.clearTimeout requires its Window receiver');
    };
    try {
        const parser = new rawModule.RawFrameParser();
        parser.appendData(Uint8Array.of(65));
        parser.flushPending();
        assert.equal(parser.frameCount, 1);
        assert.equal(timers.length, 1);
    } finally { globalThis.setTimeout = schedule; globalThis.clearTimeout = cancel; }
});

test('replay metadata retains UTF-16 alignment at an odd retained absolute byte offset', () => {
    const f = fixture({ boundary: 'crlf', encoding: 'utf-16le' });
    f.parser.appendData(Uint8Array.of(0, 13, 0, 10, 0, 66, 0),
        { byteOffset: 1, timestamp: 1000, arrival: 0, order: 2 });
    f.parser.flushPending();
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[0, 13, 0, 10, 0], [66, 0]]);
    assert.deepEqual(f.frames.map(frame => [frame.byteOffset, frame.endByte]), [[1, 6], [6, 8]]);
});

test('suspended replay timers resume against the actual live monotonic clock', () => {
    const f = fixture();
    f.parser.suspendTimers = true;
    f.parser.appendData(Uint8Array.of(65), { timestamp: 1000, arrival: 0, byteOffset: 30, order: 4 });
    assert.equal(f.timers.size, 0);
    f.at(8);
    f.parser.resumeTimers();
    assert.equal(f.timers.size, 1);
    assert.equal([...f.timers.values()][0].delay, 2);
    f.at(10); f.fire();
    assert.equal(f.frames[0].timestamp, 1000);
    assert.equal(f.frames[0].byteOffset, 30);
    f.at(11);
    f.parser.appendData(Uint8Array.of(66));
    f.at(21); f.fire();
    assert.equal(f.frames[1].timestamp, 1700000000011);
});

test('forced flush marks a stream end while ordinary idle frames preserve their shared stream origin', () => {
    const f = fixture();
    f.parser.appendData(Uint8Array.of(0xE4));
    f.parser.flushPending();
    assert.equal(f.frames[0].streamEnded, true);
    assert.equal(f.frames[0].streamStartByte, 0);
    f.at(20); f.parser.appendData(Uint8Array.of(0xB8, 0xAD));
    f.at(30); f.fire();
    assert.equal(f.frames[1].streamEnded, false);
    assert.equal(f.frames[1].streamStartByte, 1);
});

test('UTF-16 delimiter alignment restarts after a forced odd-length stream ending', () => {
    const f = fixture({ boundary: 'crlf', encoding: 'utf-16le' });
    f.parser.appendData(Uint8Array.of(255)); f.parser.flushPending();
    f.parser.appendData(Uint8Array.of(65, 0, 13, 0, 10, 0));
    assert.deepEqual(f.frames.map(frame => frame.bytes), [[255], [65, 0, 13, 0, 10, 0]]);
    assert.equal(f.frames[1].streamStartByte, 1);
    assert.equal(f.frames[1].incomplete, false);
});
