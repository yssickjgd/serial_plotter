const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { decodeAnalysisJob, decodeV3Packet } = require('../v3Backend.js');

function setup(t) {
    const { NodeCapture } = require('../backend/node_capture.cjs');
    const events = [];
    const capture = new NodeCapture({ publish: (header, payload) => events.push({ header, payload }) });
    t.after(() => capture.dispose());
    function open(key, settings = {}, sequence = 0) {
        const source = { key, stream: key + '-stream', settings, sequence, state: 'connected', visible: true };
        capture.open(source);
        return source;
    }
    return { capture, events, open };
}

function packets(result) {
    let offset = 0;
    return result.header.lengths.map(length => {
        const packet = decodeV3Packet(result.payload.subarray(offset, offset + length));
        offset += Math.ceil(length / 8) * 8;
        return packet;
    });
}

const arrayRules = { header: [170, 187], footer: [238], checksum: true,
    channels: 1, type: 'int16', littleEndian: true, idleTimeoutMs: 50 };

test('array capture recovers literal frames across reads and indexes only successful samples', t => {
    const { capture, events, open } = setup(t);
    capture.lineProjection = true;
    const source = open('array', { arrayFormat: { revision: 2, format: arrayRules } });
    capture.receive(source, Buffer.from([0, 170]));
    capture.receive(source, Buffer.from([187, 0, 255, 238, 255, 170, 187, 5, 0, 0, 0, 170, 187, 8, 0, 238, 0]));

    const { header, payload } = events[1];
    const array = header.array;
    assert.equal(header.sequence, 2);
    assert.deepEqual([array.base, array.consumed, array.failures, array.rows], [-2, 17, 2, 3]);
    const entries = [];
    for (let offset = 24; offset < 60; offset += 12)
        entries.push([payload.readInt32LE(offset), payload.readInt32LE(offset + 4), payload.readUInt32LE(offset + 8)]);
    assert.deepEqual(entries, [[-1, 6, 0], [5, 6, 1], [11, 6, 2]]);
    assert.deepEqual([...capture.read({ ...array.waveletInput, end: 1, channel: 0 }).values], [-256]);
    assert.equal(header.rawLineCuts.start, array.valuesStart + 8);
});

test('shared replay order advances over frame eviction and clears without reusing cursors', t => {
    const { capture, open } = setup(t);
    const first = open('first'), second = open('second');
    capture.configure(1024 * 1024, 2);
    const audio = Float32Array.from([1, 2, 3]);
    capture.receivePcm(first, 10, 48000, 1, audio, { timestamp: 3 });
    capture.record(second, { event: 'tx', timestamp: 4 }, Buffer.from([9]));
    capture.receivePcm(first, 13, 48000, 1, audio, { timestamp: 5 });
    audio.fill(0);
    const replay = capture.replay({ [first.stream]: 0, [second.stream]: 0 }, [first, second]);
    assert.equal(replay.header.live, true);
    assert.deepEqual(replay.header.gaps, [first.stream]);
    assert.deepEqual(packets(replay).map(({ header }) => [header.stream, header.cursor]), [[second.stream, 1], [first.stream, 2]]);
    const pcm = capture.read({ stream: first.stream, epoch: 1, channel: 0, first: 12, end: 17 }, { partial: true });
    assert.deepEqual([...pcm.values], [NaN, 1, 2, 3, NaN]);
    capture.clear();
    capture.receive(first, Buffer.from([7]));
    const clearedWhileBehind = capture.replay({ [first.stream]: 0, [second.stream]: 0 }, [first, second]);
    assert.deepEqual(clearedWhileBehind.header.gaps, []);
    assert.deepEqual(clearedWhileBehind.header.cleared, { [first.stream]: 2, [second.stream]: 1 });
    assert.deepEqual(packets(clearedWhileBehind).map(({ header }) => [header.stream, header.cursor]), [[first.stream, 3]]);
    const afterClear = capture.replay(replay.header.cursors, [first, second]);
    assert.deepEqual(packets(afterClear).map(({ header }) => header.cursor), [3]);
});

test('fair capture replay rotates streams across byte-limited responses', t => {
    const { capture, open } = setup(t);
    const serial = open('serial'), audio = open('audio');
    const retained = [serial, audio];
    const pcm = new Float32Array(150_000);
    const bytes = Buffer.alloc(600_000);
    capture.configure(4 * 1024 * 1024, 1_000_000);
    for (let i = 0; i < 3; i++) capture.record(serial, { event: 'tx' }, bytes);
    for (let i = 0; i < 2; i++) capture.receivePcm(audio, i * pcm.length, 48000, 1, pcm);
    let cursors = { [serial.stream]: 0, [audio.stream]: 0 }, nextStream;
    const legacy = capture.replay(cursors, retained);
    assert.deepEqual(packets(legacy).map(({ header }) => header.stream), [serial.stream]);
    assert.equal(legacy.header.live, false);

    const replayed = [];
    for (let i = 0; i < 5; i++) {
        const batch = capture.replay(cursors, retained, { fairSources: true, nextStream });
        assert.equal(batch.header.live, i === 4);
        assert.deepEqual(batch.header.gaps, []);
        assert.equal(batch.header.lengths.length, 1);
        assert.ok(batch.payload.length <= 1024 * 1024);
        replayed.push(...packets(batch).map(({ header }) => [header.stream, header.cursor]));
        cursors = batch.header.cursors;
        nextStream = batch.nextStream;
    }
    assert.deepEqual(replayed, [[serial.stream, 1], [audio.stream, 1], [serial.stream, 2],
        [audio.stream, 2], [serial.stream, 3]]);
});

test('protocol cutover archives the old incomplete frame before the next revision consumes bytes', t => {
    const { capture, events, open } = setup(t);
    const schema = { id: 'cutover', schemaVersion: 3, messages: [
        { id: 'frame', byteLength: 0, lengthFrom: 'size + 2', fields: [
            { id: 'sync', name: 'sync', type: 'fixed', byteLength: 1, bytes: [170], framingRole: 'sync' },
            { id: 'size', name: 'size', type: 'uint8', byteLength: 1 },
            { id: 'data', name: 'data', type: 'bytes', byteLength: 0, lengthFrom: 'size' }
        ] }
    ] };
    const format = { schema, idleTimeoutMs: 0 };
    const source = open('protocol', { protocolFormat: { revision: 1, format } });
    capture.receive(source, Buffer.from([170, 2]));
    capture.setFormats(source, { specification: null, protocolSpecification: { revision: 2, format } });
    capture.receive(source, Buffer.from([170, 1, 42]));
    assert.deepEqual(events.map(({ header }) => [header.cursor, header.event, header.sequence, header.protocol.revision]),
        [[1, 'bytes', 0, 1], [2, 'protocol-idle', 2, 1], [3, 'bytes', 2, 2]]);
    const { header, payload } = events[2];
    const result = decodeAnalysisJob(Uint8Array.from(payload.subarray(header.protocol.resultStart)).buffer);
    assert.deepEqual([...result.events[0].record.fields.data], [42]);
    assert.equal(result.events[0].metadata.byteOffset, 2);
});

test('raw size and idle cuts retain a complete cursor order', async t => {
    const { capture, events, open } = setup(t);
    const source = open('raw', { rawFormat: { revision: 4, format: { maxFrameBytes: 64, idleTimeoutMs: 5 } } });
    capture.receive(source, Buffer.alloc(130, 88));
    assert.deepEqual(events[0].header.raw.ends, [64, 128]);
    await delay(35);
    assert.deepEqual(events.map(({ header }) => [header.event, header.cursor, header.sequence]),
        [['bytes', 1, 0], ['raw-idle', 2, 130]]);
});

test('raw array follow identifies binary frames whose numeric checksum failed', t => {
    const { capture, events, open } = setup(t);
    const source = open('follow', {
        arrayFormat: { revision: 1, format: { ...arrayRules, header: [171], footer: [] } },
        rawFollowFormat: { revision: 3, format: { maxFrameBytes: 1024, arrayFraming: {
            header: [171], footer: [], footerOffset: 3, frameLength: 4
        } } }
    });
    capture.receive(source, Buffer.from([171, 1, 0, 0]));
    const { header, payload } = events[0];
    assert.equal(header.array.failures, 1);
    const { raw } = decodeAnalysisJob(Uint8Array.from(payload.subarray(header.rawFollow.resultStart)).buffer);
    assert.deepEqual([raw.before, raw.after, ...raw.ends], [0, 0, 35]);
});

test('array history replay carries a partial row and decode batch handles big endian float payloads', () => {
    const { decodeArrayBatch, replayArray } = require('../backend/node_capture.cjs');
    const packets = replayArray({ format: arrayRules, pending: Uint8Array.of(170, 187, 8), arrival: 0, parts: [
        { bytes: Uint8Array.of(0, 238, 8, 170), first: 3, arrival: 33 },
        { bytes: Uint8Array.of(187, 9, 0, 238, 9), first: 7, arrival: 90 }
    ] });
    assert.deepEqual([packets[0].base, packets[0].consumed, ...packets[0].values], [-3, 3, 8]);
    assert.equal(packets[1].timeout, true);
    assert.equal(packets[1].values.length, 0);

    const { header, payload } = decodeArrayBatch({ type: 'float32', frameLength: 6, headerLength: 2,
        channels: 1, littleEndian: false }, Buffer.from('aa0080000000aa007f800000', 'hex'));
    assert.equal(header.samples, 2);
    assert.ok(Object.is(payload.readDoubleLE(0), -0));
    assert.equal(payload.readDoubleLE(8), Infinity);
});
