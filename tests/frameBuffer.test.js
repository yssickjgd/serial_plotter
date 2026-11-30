const test = require('node:test');
const assert = require('node:assert/strict');

test('very wide frames use bounded adaptive chunks and sparse missing columns', () => {
    const wide = new FrameBuffer(65535, 10), samples = new Array(65535).fill(NaN);
    samples[0] = 1; samples[65534] = 7;
    wide.append(samples, new Uint8Array(524280), 't', 1, 1);
    assert.equal(wide.getValue(65534, 0), 7);
    assert.ok(Number.isNaN(wide.getValue(30000, 0)));
    assert.ok(wide.chunkSize <= 2);
    assert.ok(wide.estimatedMemoryBytes < 4 * 1048576);
    samples[0] = 2;
    wide.append(samples, Uint8Array.of(8), 't', 2, 2);
    assert.equal(wide.getValue(0, 1), 2);
    wide.resize(2);
    assert.equal(wide.getValue(65534, 1), 7);
    assert.equal(wide.rawBytesAt(0).length, 524280);
    wide.discardOldest(1);
    assert.equal(wide.getValue(0, 0), 2);
});

test('memory accounting includes allocated sample chunks raw payload and retained metadata', () => {
    const frames = new FrameBuffer(23, 10000);
    assert.equal(frames.estimatedMemoryBytes, 0);
    frames.append(Array(23).fill(1), new Uint8Array(96), '12:00:00.000');
    assert.ok(frames.estimatedMemoryBytes >= 4096 * (23 * 8 + 96 + 36));
    const first = frames.estimatedMemoryBytes;
    frames.append(Array(23).fill(2), new Uint8Array(96), '12:00:00.001');
    assert.ok(frames.estimatedMemoryBytes >= first);
    frames.clear();
    assert.equal(frames.estimatedMemoryBytes, 0);
    frames.appendRaw(new Uint8Array(1024));
    const raw = frames.estimatedMemoryBytes;
    frames.appendRaw(new Uint8Array(1024));
    assert.ok(frames.estimatedMemoryBytes >= raw + 1024);
    frames.clear();
    assert.equal(frames.estimatedMemoryBytes, 0);
});

test('memory eviction releases whole chunks and preserves remaining absolute records across ring wrap', () => {
    for (const raw of [false, true]) {
        const frames = new FrameBuffer(1, 10000);
        for (let i = 0; i < 14000; i++) {
            const args = [Uint8Array.of(i % 256), 't', i, i, { byteOffset: i }];
            if (raw) frames.appendRaw(...args); else frames.append([i], ...args);
        }
        const before = frames.estimatedMemoryBytes;
        assert.equal(frames.discardOldest(7000), 7000);
        assert.equal(frames.length, 3000);
        assert.equal(frames.rawByteOffsetAt(0), 11000);
        assert.equal(frames.orderAt(0), 11000);
        assert.deepEqual([...frames.rawBytesAt(2999)], [13999 % 256]);
        assert.ok(frames.estimatedMemoryBytes < before);
        const args = [Uint8Array.of(3), 't', 14000, 14000, { byteOffset: 14000 }];
        if (raw) frames.appendRaw(...args); else frames.append([14000], ...args);
        assert.equal(frames.orderAt(frames.length - 1), 14000);
        frames.discardOldest(Infinity);
        assert.equal(frames.estimatedMemoryBytes, 0);
        assert.equal(frames.capacity, 10000);
    }
});
const { FrameBuffer } = require('../frameBuffer');

test('64-bit array timing channels preserve device ticks across storage resize', () => {
    const { DataParser } = require('../dataParser');
    const parser = new DataParser(), frames = new FrameBuffer(1, 2);
    parser.setFormat({ enableHeader: true, headerHex: 'aa 55', dataType: 'uint64',
        isLittleEndian: false, channelsCount: 1 });
    parser.onFrameParsed = (values, time, bytes, timestamp, metadata) => {
        frames.append(values, bytes, time, 1, timestamp, metadata);
    };
    const firstTick = 1700000000000000001n;
    for (const tick of [firstTick, firstTick + 1n]) {
        const bytes = Uint8Array.of(0xaa, 0x55, 0, 0, 0, 0, 0, 0, 0, 0);
        new DataView(bytes.buffer).setBigUint64(2, tick);
        parser.appendData(bytes, { timestamp: 1 });
    }
    assert.equal(frames.length, 2);
    assert.equal(frames.getValue(0, 0), frames.getValue(0, 1));
    assert.equal(frames.getTimingValue(0, 0), firstTick);
    assert.equal(frames.getTimingValue(0, 1), firstTick + 1n);
    frames.resize(4);
    assert.equal(frames.getTimingValue(0, 1), firstTick + 1n);
});

test('bulk channel snapshots preserve chunk boundaries, circular order, invalid values and resizing', () => {
    const frames = new FrameBuffer(2, 5003);
    for (let i = 0; i < 12000; i++) frames.append([i, i % 101 === 0 ? NaN : -i]);
    for (const channel of [0, 1]) {
        const snapshot = frames.copyChannel(channel, 37, 4987);
        assert.ok(snapshot instanceof Float64Array);
        assert.deepEqual([...snapshot], frames.channelSlice(channel, 37, 4987));
        snapshot.fill(999);
        assert.notEqual(frames.getValue(channel, 37), 999, 'a snapshot cannot mutate retained samples');
    }
    frames.resize(10001);
    frames.append([12000, -12000]);
    assert.deepEqual([...frames.copyChannel(0)], frames.channelSlice(0));
    frames.resize(7);
    assert.deepEqual([...frames.copyChannel(1, -2, 100)], frames.channelSlice(1));
    assert.equal(frames.copyChannel(0, 5, 2).length, 0);
    frames.clear();
    frames.appendRaw(Uint8Array.of(1));
    assert.ok([...frames.copyChannel(0)].every(Number.isNaN));
});

test('retained byte count follows overwrite shrink rebuild and clear in both storage modes', () => {
    for (const raw of [false, true]) {
        const frames = new FrameBuffer(1, 4);
        const append = size => raw ? frames.appendRaw(new Uint8Array(size)) : frames.append([1], new Uint8Array(size));
        for (const size of [1, 2, 3, 4, 5]) append(size);
        assert.equal(frames.retainedByteLength, 14);
        frames.resize(3);
        assert.equal(frames.retainedByteLength, 12);
        append(6);
        assert.equal(frames.retainedByteLength, 15);
        frames.resize(10);
        assert.equal(frames.retainedByteLength, 15);
        const destination = new FrameBuffer(1, 2);
        destination.replaceFrom(frames);
        assert.equal(destination.retainedByteLength, 15);
        assert.equal(frames.retainedByteLength, 0);
        destination.clear();
        assert.equal(destination.retainedByteLength, 0);
    }
});

test('atomic replacement transfers complete replay state while preserving the consumer identity', () => {
    const destination = new FrameBuffer(1, 3);
    destination.append([99]);
    const previousVersion = destination.version;
    const replacement = new FrameBuffer(2, 4);
    replacement.appendRaw(Uint8Array.of(1, 2), 'old', 5, 1000, { byteOffset: 50, incomplete: true });
    replacement.appendRaw(Uint8Array.of(3), 'new', 6, 900, { byteOffset: 52 });
    const storage = replacement.frames;
    destination.replaceFrom(replacement);
    assert.equal(destination.channelCount, 2);
    assert.equal(destination.capacity, 4);
    assert.equal(destination.rawMode, true);
    assert.equal(destination.timestampsMonotonic, false);
    assert.equal(destination.frames, storage);
    assert.equal(destination.version, previousVersion + 1);
    assert.equal(destination.frameAt(0).byteOffset, 50);
    assert.equal(destination.frameAt(0).incomplete, true);
    assert.equal(replacement.length, 0);
    replacement.appendRaw(Uint8Array.of(9));
    assert.equal(destination.length, 2);
    assert.deepEqual([...destination.frameAt(1).bytes], [3]);
});

test('numeric source byte offsets survive buffer wrap and resizing', () => {
    const frames = new FrameBuffer(1, 2);
    for (let i = 0; i < 4; i++) frames.append([i], Uint8Array.of(i), '', i, 1000 + i,
        { byteOffset: 10 + i * 2, endByte: 11 + i * 2 });
    assert.equal(frames.frameAt(0).byteOffset, 14);
    assert.equal(frames.frameAt(1).endByte, 17);
    frames.resize(20);
    assert.equal(frames.frameAt(0).byteOffset, 14);
    assert.equal(frames.rawByteOffsetAt(1), 16);
});

test('byte range end is available for sample and raw frames without constructing frame objects', () => {
    const frames = new FrameBuffer(1, 2);
    frames.append([1], Uint8Array.of(1, 2), '', 1, 0, { byteOffset: 10, endByte: 12 });
    assert.equal(frames.rawEndByteAt(0), 12);
    frames.clear();
    frames.setRawMode(true);
    frames.appendRaw(Uint8Array.of(7, 8, 9), '', 2, 1, { byteOffset: 40 });
    assert.equal(frames.rawEndByteAt(0), 43);
    assert.equal(frames.rawEndByteAt(1), undefined);
});

test('raw stream boundary metadata survives wrap, resizing and atomic adoption without copying bytes to inspect it', () => {
    const frames = new FrameBuffer(1, 2);
    frames.appendRaw(Uint8Array.of(255), '', 1, 1000, { byteOffset: 0, streamStartByte: 0, streamEnded: true });
    frames.appendRaw(Uint8Array.of(65, 0), '', 2, 1010, { byteOffset: 1, streamStartByte: 1 });
    frames.appendRaw(Uint8Array.of(66, 0), '', 3, 1020, { byteOffset: 3, streamStartByte: 1, streamEnded: true });
    assert.equal(typeof frames.streamEndedAt, 'function');
    assert.equal(frames.streamEndedAt(0), false);
    assert.equal(frames.streamEndedAt(1), true);
    assert.equal(frames.streamStartByteAt(0), 1);
    frames.resize(20);
    assert.equal(frames.frameAt(1).streamEnded, true);
    assert.equal(frames.frameAt(1).streamStartByte, 1);
    const destination = new FrameBuffer(1, 10);
    destination.replaceFrom(frames);
    assert.equal(destination.streamEndedAt(1), true);
    assert.equal(destination.streamStartByteAt(0), 1);
});

test('marking an already emitted raw frame ends its stream without duplicating bytes', () => {
    const frames = new FrameBuffer(1, 10);
    frames.appendRaw(Uint8Array.of(0xE4));
    const before = frames.version;
    assert.equal(typeof frames.markStreamEnded, 'function');
    assert.equal(frames.markStreamEnded(), true);
    assert.equal(frames.streamEndedAt(0), true);
    assert.equal(frames.version, before + 1);
    assert.equal(frames.markStreamEnded(), false);
    assert.equal(frames.version, before + 1);
    assert.equal(frames.length, 1);
});

test('constructor enforces the same channel and capacity limits as resizing', () => {
    assert.throws(() => new FrameBuffer(65536, 1000), /通道数/);
    assert.throws(() => new FrameBuffer(1, 3600001), /最大采样点数/);
    const large = new FrameBuffer(50, 3600000);
    assert.equal(large.capacity, 3600000);
    assert.equal(large.length, 0);
});

test('large capacity stores samples lazily and packs variable-length raw records', () => {
    const before = process.memoryUsage().arrayBuffers;
    const buffer = new FrameBuffer(50, 3600000);
    assert.ok(process.memoryUsage().arrayBuffers - before < 5_000_000,
        'setting a one-hour limit must not immediately allocate gigabytes');
    for (let i = 0; i < 5000; i++) buffer.append(
        Array.from({ length: 50 }, (_, c) => i + c),
        i === 4500 ? Uint8Array.of(1, 2, 3, 4) : Uint8Array.of(i & 255), `t${i}`, i);
    assert.equal(buffer.getValue(49, 4999), 5048);
    assert.deepEqual(buffer.frameAt(4500).bytes, Uint8Array.of(1, 2, 3, 4));
    assert.equal(buffer.frameAt(4999).time, 't4999');
    buffer.resize(100);
    assert.equal(buffer.length, 100);
    assert.equal(buffer.getValue(0, 0), 4900);
    assert.deepEqual(buffer.frameAt(0).bytes, Uint8Array.of(4900 & 255));
});

test('retains each sample and raw frame in the same bounded window', () => {
    const buffer = new FrameBuffer(2, 3);
    for (let i = 0; i < 5; i++) buffer.append([i, i + 10], Uint8Array.of(i), `t${i}`);
    assert.equal(buffer.length, 3);
    assert.deepEqual(buffer.channelSlice(0, 0, 3), [2, 3, 4]);
    assert.deepEqual(buffer.channelSlice(1, 0, 3), [12, 13, 14]);
    assert.deepEqual([...buffer.frameAt(0).bytes], [2]);
    assert.equal(buffer.frameAt(2).time, 't4');
});

test('resizing preserves newest frames and channel changes reset incompatible samples', () => {
    const buffer = new FrameBuffer(1, 4);
    for (let i = 0; i < 4; i++) buffer.append([i], Uint8Array.of(i), 't');
    buffer.resize(2);
    assert.deepEqual(buffer.channelSlice(0, 0, 2), [2, 3]);
    buffer.resize(5);
    buffer.append([4], Uint8Array.of(4), 't');
    assert.deepEqual(buffer.channelSlice(0, 0, 3), [2, 3, 4]);
    buffer.setChannelCount(2);
    assert.equal(buffer.length, 0);
});

test('absolute timestamps and relative origin follow the oldest retained sample', () => {
    const buffer = new FrameBuffer(1, 3);
    for (let i = 0; i < 5; i++)
        buffer.append([i], Uint8Array.of(i), `t${i}`, i, 1000 + i * 100);
    assert.equal(buffer.originTimestamp, 1200);
    assert.equal(buffer.timestampAt(0), 1200);
    assert.equal(buffer.nearestTimestampIndex(1340), 1);
    assert.equal(buffer.nearestTimestampIndex(1390), 2);
    assert.deepEqual(buffer.rawBytesAt(2), Uint8Array.of(4));
    buffer.resize(2);
    assert.equal(buffer.originTimestamp, 1300);
    assert.equal(buffer.timestampAt(0), 1300);
    buffer.clear();
    assert.ok(Number.isNaN(buffer.originTimestamp));
});

test('chunk boundaries remain aligned when a large ring wraps', () => {
    const buffer = new FrameBuffer(50, 8193);
    for (let i = 0; i < 10240; i++) buffer.append(
        Array.from({ length: 50 }, (_, channel) => i * 100 + channel),
        Uint8Array.of(i & 255, (i >>> 8) & 255), `t${i}`, i, 1000 + i);
    assert.equal(buffer.length, 8193);
    assert.equal(buffer.getValue(49, 0), 2047 * 100 + 49);
    assert.equal(buffer.getValue(0, 8192), 10239 * 100);
    assert.deepEqual(buffer.frameAt(0).bytes, Uint8Array.of(2047 & 255, 2047 >>> 8));
    assert.equal(buffer.originTimestamp, 3047);
    assert.equal(buffer.nearestTimestampIndex(11239), 8192);
});

test('absolute-time jump still finds the nearest sample after a system clock adjustment', () => {
    const frames = new FrameBuffer(1, 5);
    [1000, 1100, 900, 950].forEach((time, i) =>
        frames.append([i], Uint8Array.of(i), '', i, time));
    assert.equal(frames.timestampsMonotonic, false);
    assert.equal(frames.nearestTimestampIndex(925), 2);
});

test('near-capacity resize reuses allocated chunks while preserving the ring order', () => {
    const frames = new FrameBuffer(1, 8);
    for (let i = 0; i < 8; i++) frames.append([i], Uint8Array.of(i), '', i, i);
    const oldChunks = frames.values[0];
    frames.resize(6);
    assert.equal(frames.values[0], oldChunks);
    for (let i = 8; i < 12; i++) frames.append([i], Uint8Array.of(i), '', i, i);
    assert.deepEqual(frames.channelSlice(0), [6, 7, 8, 9, 10, 11]);
    assert.deepEqual(frames.frameAt(0).bytes, Uint8Array.of(6));
    frames.resize(8);
    assert.equal(frames.values[0], oldChunks);
    frames.append([12], Uint8Array.of(12), '', 12, 12);
    assert.deepEqual(frames.channelSlice(0), [6, 7, 8, 9, 10, 11, 12]);
});

test('raw frames keep variable lengths without allocating numerical channels or fixed strides', () => {
    const frames = new FrameBuffer(50, 100);
    assert.equal(typeof frames.appendRaw, 'function');
    const before = process.memoryUsage().arrayBuffers;
    frames.appendRaw(new Uint8Array(100000), 'first', 1, 1000, { incomplete: true });
    for (let i = 0; i < 99; i++) frames.appendRaw(Uint8Array.of(i), '', i + 2, 1001 + i);
    assert.ok(process.memoryUsage().arrayBuffers - before < 1_000_000);
    assert.ok(frames.values.every(chunks => chunks.length === 0));
    assert.equal(frames.getValue(0, 0), undefined);
    assert.equal(frames.frameAt(0).incomplete, true);
    assert.equal(frames.rawBytesAt(0).length, 100000);
    assert.equal(frames.channelCount, 50);
    assert.throws(() => frames.append(Array(50).fill(0)), /混合|模式/);
});

test('raw near-capacity resize and overwrite release evicted byte references', () => {
    const frames = new FrameBuffer(1, 8);
    for (let i = 0; i < 8; i++) frames.appendRaw(Uint8Array.of(i), `t${i}`, i, i, { incomplete: i === 7 });
    const rawChunks = frames.frames;
    frames.resize(6);
    assert.equal(frames.frames, rawChunks);
    assert.equal(frames.frames[0].rawRecords.filter(Boolean).length, 6);
    for (let i = 8; i < 12; i++) frames.appendRaw(Uint8Array.of(i), `t${i}`, i, i);
    assert.deepEqual(Array.from({ length: 6 }, (_, i) => frames.rawBytesAt(i)[0]), [6, 7, 8, 9, 10, 11]);
    assert.equal(frames.frames[0].rawRecords.filter(Boolean).length, 6);
    assert.equal(frames.frameAt(1).incomplete, true);
    frames.resize(2);
    assert.deepEqual(frames.frameAt(0).bytes, Uint8Array.of(10));
    assert.equal(frames.nearestTimestampIndex(11), 1);
    frames.clear();
    frames.append([12]);
    assert.equal(frames.getValue(0, 0), 12);
    assert.throws(() => frames.appendRaw(Uint8Array.of(13)), /混合|模式/);
});

test('raw absolute byte offsets preserve UTF-16 alignment after eviction and resizing', () => {
    const frames = new FrameBuffer(1, 4);
    frames.appendRaw(Uint8Array.of(65));
    frames.appendRaw(Uint8Array.of(0, 13, 0));
    frames.appendRaw(Uint8Array.of(66, 0));
    frames.appendRaw(Uint8Array.of(10, 0));
    frames.appendRaw(Uint8Array.of(67));
    assert.equal(typeof frames.rawByteOffsetAt, 'function');
    assert.deepEqual(Array.from({ length: 4 }, (_, i) => frames.rawByteOffsetAt(i)), [1, 4, 6, 8]);
    assert.equal(frames.frameAt(0).byteOffset, 1);
    assert.equal(frames.rawByteOffsetAt(-1), undefined);
    frames.resize(3);
    assert.equal(frames.rawByteOffsetAt(0), 4);
    frames.resize(8);
    frames.appendRaw(Uint8Array.of(0, 13, 0, 10, 0));
    assert.deepEqual(Array.from({ length: 4 }, (_, i) => frames.rawByteOffsetAt(i)), [4, 6, 8, 9]);
    frames.resize(2);
    assert.equal(frames.rawByteOffsetAt(0), 8);
    frames.appendRaw(Uint8Array.of(68, 0));
    assert.equal(frames.rawByteOffsetAt(0), 9);
    assert.equal(frames.rawByteOffsetAt(1), 14);
    frames.clear();
    frames.appendRaw(Uint8Array.of(69));
    assert.equal(frames.rawByteOffsetAt(0), 0);
});

test('paired visits preserve sample order and gaps across chunks, ring wrap and missing channels', () => {
    const frames = new FrameBuffer(3, 5003);
    const samples = new Float32Array(12000), right = new Float32Array(12000);
    for (let i = 0; i < samples.length; i++) {
        samples[i] = i;
        right[i] = i % 101 === 0 ? NaN : i % 103 === 0 ? Infinity : -i;
    }
    frames.appendAudio([samples, right], 9.5, 1000 / 48000, 0);
    for (const channel of [0, 1, 2]) {
        const start = 37, end = 4987, expected = [];
        let gap = true;
        for (let i = start; i < end; i++) {
            const x = frames.getValue(0, i), y = frames.getValue(channel, i);
            if (!Number.isFinite(x) || !Number.isFinite(y)) { gap = true; continue; }
            expected.push([x, y, frames.timestampAt(i), gap, false]);
            gap = false;
        }
        const actual = [];
        frames.forEachFinitePair(0, channel, start, end, (...pair) => actual.push(pair));
        assert.deepEqual(actual, expected);
    }
});
