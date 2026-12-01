const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CaptureService } = fs.existsSync(require('node:path').join(__dirname, '../captureService.js'))
    ? require('../captureService') : {};
const numericFormat = { captureMode: 'number', enableHeader: false, enableFooter: false,
    dataType: 'uint8', channelsCount: 1, isLittleEndian: true };
function service(options = {}) {
    assert.equal(typeof CaptureService, 'function', 'shared acquisition service must be available');
    return new CaptureService({ numericFormat, now: () => 0,
        setTimeout: () => 0, clearTimeout: () => {}, ...options });
}
const bytes = source => Array.from({ length: source.frames.length }, (_, i) => [...source.frames.rawBytesAt(i)]);

test('a receive batch publishes one complete update per changed source after all frames are retained', t => {
    const notices = [];
    const s = service({ onChange: (source, options) => notices.push([source, source.frames.length, options]) });
    t.after(() => s.dispose());
    s.receive(Uint8Array.of(11, 12, 13, 14, 15));
    assert.deepEqual(notices.filter(([source]) => source === s.numericSource)
        .map(([, count, options]) => [count, options]), [[5, undefined]]);
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [11, 12, 13, 14, 15]);
});

test('a byte budget evicts oldest data across sources and keeps receiving with aligned raw samples', t => {
    const limit = 4 * 1048576, notices = [];
    const s = service({ capacity: 100000, memoryLimitBytes: limit, maxRawFrameBytes: 96,
        numericFormat: { ...numericFormat, dataType: 'float32', channelsCount: 23 },
        onMemoryPressure: state => notices.push(state) });
    t.after(() => s.dispose());
    const frame = new Uint8Array(92), view = new DataView(frame.buffer);
    for (let i = 0; i < 20000; i++) {
        view.setFloat32(0, i, true);
        s.receive(frame, { arrival: i, timestamp: i });
    }
    s.endStream();
    const frames = s.numericSource.frames;
    assert.equal(s.paused, false);
    assert.equal(frames.getValue(0, frames.length - 1), 19999);
    assert.ok(frames.length < 20000 && frames.length > 0);
    assert.ok(notices.length > 0);
    assert.ok(s.memoryUsage().usedBytes <= limit);
    for (let i = 0; i < frames.length; i++) {
        const raw = frames.rawBytesAt(i);
        assert.equal(new DataView(raw.buffer, raw.byteOffset, raw.length).getFloat32(0, true), frames.getValue(0, i));
    }
    assert.equal(s.capacity, 100000, 'the frame limit remains independent from the byte budget');
    s.clear();
    assert.equal(s.history.byteLength, 0);
    assert.equal(s.memoryUsage().evictedFrames, 0);
});

test('an old valid numeric frame cannot pin unlimited invalid receive history under a byte budget', t => {
    const limit = 3 * 1048576;
    const s = service({ capacity: 100000, memoryLimitBytes: limit, maxRawFrameBytes: 1024,
        numericFormat: { ...numericFormat, enableHeader: true, headerHex: 'AB' } });
    t.after(() => s.dispose());
    s.receive(Uint8Array.of(0xab, 1));
    const invalid = new Uint8Array(1024);
    for (let i = 0; i < 6000; i++) s.receive(invalid, { arrival: i, timestamp: i });
    s.endStream();
    assert.ok(s.history.startByte > 0);
    assert.ok(s.memoryUsage().usedBytes <= limit);
    assert.equal(s.paused, false);
    s.receive(Uint8Array.of(0xab, 2)); s.endStream();
    assert.equal(s.numericSource.frames.getValue(0, s.numericSource.frames.length - 1), 2);
});

test('lowering the byte budget reclaims TX records too and clear drops the shared FFT cache', t => {
    const s = service({ capacity: 10000 }); t.after(() => s.dispose());
    for (let i = 0; i < 2000; i++) s.appendTx(new Uint8Array(4096).fill(i % 256), i);
    s.setMemoryLimit(2 * 1048576);
    assert.ok(s.txFrames.length < 2000);
    assert.equal(s.txFrames.timestampAt(s.txFrames.length - 1), 1999);
    assert.ok(s.memoryUsage().usedBytes <= 2 * 1048576);
    let clears = 0;
    s.workerPool.clearFftCache = () => { clears++; };
    s.clear();
    assert.ok(clears > 0);
    assert.equal(s.txFrames.estimatedMemoryBytes, 0);
});

test('memory eviction during independent history rebuilding cannot resurrect expired bytes or stop live capture', async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const s = service({ capacity: 100000, memoryLimitBytes: 4 * 1048576,
        maxRawFrameBytes: 1024, yieldControl: () => gate });
    t.after(() => { release(); s.dispose(); });
    s.receive(new Uint8Array(20000).fill(65));
    const line = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    assert.equal(line.rebuilding, true);
    for (let i = 0; i < 200; i++) s.receive(new Uint8Array(4096).fill(66));
    const retainedStart = s.history.startByte;
    assert.ok(retainedStart > 0);
    release(); await line.ready;
    s.endStream();
    assert.equal(s.paused, false);
    assert.ok(s.memoryUsage().usedBytes <= 4 * 1048576);
    assert.ok(line.frames.rawByteOffsetAt(0) >= s.history.startByte);
    assert.equal(line.frames.rawByteOffsetAt(line.frames.length - 1) + line.frames.rawBytesAt(line.frames.length - 1).length, s.history.endByte);
    s.receive(Uint8Array.of(67, 10));
    assert.deepEqual([...line.frames.rawBytesAt(line.frames.length - 1)], [67, 10]);
});

test('large formula lookbacks reserve their memory before sampling and reject edits that exceed the budget', t => {
    const definitions = Array.from({ length: 8 }, (_, i) =>
        ({ number: i + 2, type: 'formula', expression: `CH${i + 1}[-65536]` }));
    const s = service({ memoryLimitBytes: 2 * 1048576 }); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1));
    assert.throws(() => s.updateChannelDefinitions(definitions), /内存预算/);
    assert.equal(s.numericSource.frames.getValue(0, 0), 1);
    assert.deepEqual(s.channelDefinitions, []);
});

test('invalid lowercase edits are rejected before memory reservation can evict retained samples', t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1, 2, 3));
    s.memory.setLimit(s.memory.measure().usedBytes + 65536 * 8 - 1, false);
    const firstByte = s.history.startByte;
    assert.throws(() => s.updateChannelDefinitions([{ number: 2, type: 'formula', expression: 'diff(CH01[-65536])' }],
        { rebuild: false }), /DIFF/);
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [1, 2, 3]);
    assert.equal(s.history.startByte, firstByte);
    assert.deepEqual(s.channelDefinitions, []);
});

test('an unstoreable TX record reports pressure without allocating or deleting the retained history', t => {
    const notices = [];
    const s = service({ memoryLimitBytes: 2 * 1048576, onMemoryPressure: state => notices.push(state) });
    t.after(() => s.dispose());
    s.appendTx(Uint8Array.of(1), 100);
    const input = new Uint8Array(4 * 1048576).fill(123);
    const result = s.appendTx(input, 1234);
    assert.equal(s.stats.txBytes, input.length + 1);
    assert.ok(s.memoryUsage().usedBytes <= 2 * 1048576);
    assert.deepEqual([...s.txFrames.rawBytesAt(0)], [1]);
    assert.equal(s.txFrames.length, 1);
    assert.equal(result.stored, false);
    assert.equal(notices.at(-1).blocked, true);
    assert.equal(s.paused, true);
});

test('large numeric batches shrink their processing slices to fit a small budget with many formulas', t => {
    const s = service({ capacity: 100000, memoryLimitBytes: 4 * 1048576, maxRawFrameBytes: 1024,
        channelDefinitions: Array.from({ length: 20 }, (_, i) =>
            ({ number: i + 2, type: 'formula', expression: `CH01+${i}` })) });
    t.after(() => s.dispose());
    s.receive(new Uint8Array(65536).fill(3)); s.endStream();
    assert.equal(s.paused, false);
    assert.equal(s.numericSource.parser.frameCount, 65536);
    const frames = s.numericSource.frames;
    assert.equal(frames.getValue(20, frames.length - 1), 22);
    assert.ok(s.memoryUsage().usedBytes <= 4 * 1048576);
});

test('one-kilohertz numeric input retains every raw byte with per-source frame capacity', t => {
    const s = service({ capacity: 1000, numericFormat: { ...numericFormat, dataType: 'float32', channelsCount: 23 } });
    t.after(() => s.dispose());
    const hex = s.acquireSource({ captureMode: 'hex' }), text = s.acquireSource({ captureMode: 'text', textBoundary: 'idle' });
    assert.equal(hex, text);
    const data = new Uint8Array(23 * 4), view = new DataView(data.buffer);
    for (let c = 0; c < 23; c++) view.setFloat32(c * 4, c / 2, true);
    for (let i = 0; i < 1500; i++) s.receive(data, { arrival: i, timestamp: 1700000000000 + i });
    s.endStream();
    assert.equal(hex.frames.length, 1000); assert.equal(s.numericSource.frames.length, 1000);
    assert.equal(hex.frames.rawByteOffsetAt(0), 500 * 92);
    assert.equal(hex.frames.retainedByteLength, 1000 * 92);
    for (let i = 0; i < 1000; i++) assert.deepEqual(hex.frames.rawBytesAt(i), data);
    s.clear();
    for (let i = 0; i < 300; i++) s.receive(data, { arrival: i * .5, timestamp: 1700000000000 + i });
    assert.equal(hex.frames.length, Math.floor(300 * 92 / 1024), 'continuous input is split at the default raw record limit');
    assert.equal(hex.parser.length, 300 * 92 % 1024);
    s.endStream();
    assert.equal(hex.frames.length, Math.ceil(300 * 92 / 1024));
    assert.equal(hex.frames.retainedByteLength, 300 * 92);
});

test('large-capacity idle history preserves batched 23-channel frames and 1024-byte segments', t => {
    const s = service({ capacity: 3600000, maxRawFrameBytes: 1024,
        numericFormat: { ...numericFormat, dataType: 'float32', channelsCount: 23,
            enableFooter: true, footerHex: '00 00 80 7F' } });
    t.after(() => s.dispose());
    const hex = s.acquireSource({ captureMode: 'hex' });
    const text = s.acquireSource({ captureMode: 'text', textEncoding: 'ascii', textBoundary: 'idle' });
    assert.equal(hex, text);
    const frame = new Uint8Array(96), data = new DataView(frame.buffer);
    for (let c = 0; c < 23; c++) data.setFloat32(c * 4, c / 2, true);
    frame.set([0, 0, 128, 127], 92);
    const block = new Uint8Array(288);
    for (let i = 0; i < 3; i++) block.set(frame, i * frame.length);
    for (const interval of [3, .5]) {
        s.clear();
        for (let i = 0; i < 3000; i++) s.receive(block, { arrival: i * interval, timestamp: 1700000000000 + i });
        s.endStream();
        assert.equal(s.numericSource.frames.length, 9000);
        assert.equal(hex.frames.length, interval === 3 ? 3000 : Math.ceil(864000 / 1024));
        assert.equal(hex.frames.retainedByteLength, 864000);
        let offset = 0;
        for (let i = 0; i < hex.frames.length; i++) {
            const bytes = hex.frames.rawBytesAt(i);
            assert.ok(bytes.length <= 1024);
            assert.equal(hex.frames.rawByteOffsetAt(i), offset);
            for (const byte of bytes) assert.equal(byte, frame[offset++ % frame.length]);
        }
        assert.equal(offset, 864000);
    }
});

test('numeric widgets share derived samples once and parser replay rebuilds computation', async t => {
    const s = service({ channelDefinitions: [{ number: 2, type: 'formula', expression: 'int(CH01)' }] });
    t.after(() => s.dispose());
    const a = s.acquireSource(numericFormat), b = s.acquireSource(numericFormat);
    s.receive(Uint8Array.of(1, 2, 3));
    assert.equal(a.frames, b.frames);
    assert.deepEqual(a.frames.channelSlice(1), [1, 3, 6]);
    await s.updateChannelDefinitions([{ number: 2, type: 'formula', expression: 'INT(CH01*2)' }], { rebuild: false });
    s.receive(Uint8Array.of(4));
    assert.deepEqual(a.frames.channelSlice(1), [1, 3, 6, 8]);
    await s.updateNumericFormat(numericFormat);
    assert.deepEqual(a.frames.channelSlice(1), [2, 6, 12, 20]);
    assert.deepEqual(a.frames.channelSlice(0), [1, 2, 3, 4]);
    assert.deepEqual(bytes(a), [[1], [2], [3], [4]]);
});

test('shared numeric endianness applies to initial parsing and format changes', async t => {
    const s = service({ numericFormat: { captureMode: 'number', enableHeader: false,
        dataType: 'uint16', channelsCount: 1, endianness: 'big' } });
    t.after(() => s.dispose());
    s.receive(Uint8Array.of(1, 2));
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [258]);
    await s.updateNumericFormat({ endianness: 'little' });
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [513]);
    await s.updateNumericFormat({ endianness: 'big' });
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [258]);
    await s.updateNumericFormat({ isLittleEndian: true });
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [513]);
});

test('capture runs with zero widgets and shared sources count each received byte once', async t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1, 2, 3)); s.endStream();
    assert.equal(s.stats.rxBytes, 3);
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [1, 2, 3]);
    assert.deepEqual(bytes(s.baseSource), [[1, 2, 3]]);
    const a = s.acquireSource({ captureMode: 'text', textBoundary: 'idle', textEncoding: 'ascii' });
    const b = s.acquireSource({ captureMode: 'hex', idleGapSeconds: 0.001 });
    assert.equal(a, b);
    assert.equal(s.acquireSource(numericFormat), s.numericSource);
    s.appendTx(Uint8Array.of(9), 500);
    assert.equal(s.stats.txBytes, 1);
    assert.equal(s.txFrames.frameAt(0).kind, 'tx');
});

test('independent replay catches arriving bytes exactly once while other sources remain live', async t => {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const s = service({ yieldControl: () => gate }); t.after(() => s.dispose());
    s.receive(Uint8Array.of(65, 10));
    const source = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    assert.equal(source.rebuilding, true);
    s.receive(Uint8Array.of(66, 10));
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [65, 10, 66, 10]);
    release(); await source.ready;
    assert.deepEqual(bytes(source), [[65, 10], [66, 10]]);
    s.receive(Uint8Array.of(67, 10));
    assert.deepEqual(bytes(source), [[65, 10], [66, 10], [67, 10]]);
    assert.ok(source.frames.orderAt(0) < source.frames.orderAt(1));
});

test('numeric changes preserve raw sources and stable frame buffer identity', async t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1, 2, 3, 4)); s.endStream();
    const frames = s.numericSource.frames;
    const rawVersion = s.baseSource.frames.version;
    await s.updateNumericFormat({ ...numericFormat, dataType: 'uint16' });
    assert.equal(s.numericSource.frames, frames);
    assert.deepEqual(frames.channelSlice(0), [513, 1027]);
    assert.equal(s.baseSource.frames.version, rawVersion);
    await s.updateNumericFormat(numericFormat, { rebuild: false });
    assert.equal(frames.length, 0);
    assert.deepEqual(bytes(s.baseSource), [[1, 2, 3, 4]]);
});

test('future-only sources share a start position and never consume earlier partial frames', async t => {
    const s = service({ rebuildHistory: false }); t.after(() => s.dispose());
    s.receive(Uint8Array.of(65));
    const a = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    const b = s.acquireSource({ captureMode: 'text', textBoundary: 'lf', textEncoding: 'ascii' });
    assert.equal(a, b);
    s.receive(Uint8Array.of(66, 10));
    assert.deepEqual(bytes(a), [[66, 10]]);
    s.releaseSource(a); s.releaseSource(b);
    assert.equal(s.sources.has(a), false);
});

test('capacity applies to all windows and archive keeps the oldest pending source', async t => {
    const s = service({ capacity: 4, maxRawFrameBytes: 3 }); t.after(() => s.dispose());
    const line = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' }); await line.ready;
    s.receive(Uint8Array.of(1, 2, 3, 4, 5, 6, 7));
    for (let i = 0; i < 4; i++) s.appendTx(Uint8Array.of(i));
    s.setCapacity(2); s.endStream();
    assert.deepEqual(bytes(line), [[4, 5, 6], [7]]);
    assert.equal(line.frames.frameAt(0).endReason, 'limit');
    assert.equal(s.numericSource.frames.length, 2);
    assert.equal(s.txFrames.length, 2);
    assert.equal(s.history.startByte, 3);
});

test('text counters are shared, incremental and preserve multibyte characters across forced segments', async t => {
    const s = service({ maxRawFrameBytes: 2 }); t.after(() => s.dispose());
    s.receive(Uint8Array.of(0xe4, 0xb8));
    const counts = s.getTextStats(s.baseSource, 'utf-8'); await counts.ready;
    assert.equal(counts.total, 0);
    s.receive(Uint8Array.of(0xad, 65)); s.endStream();
    assert.equal(s.getTextStats(s.baseSource, 'utf-8'), counts);
    assert.deepEqual([counts.total, counts.failed], [2, 0]);
    s.receive(Uint8Array.of(0xe4)); s.pause(true);
    assert.deepEqual([counts.total, counts.failed], [3, 1]);
});

test('clear invalidates replay and callback failures cannot stop other capture pipelines', async t => {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const s = service({ yieldControl: () => gate, onChange: () => { throw new Error('view'); } });
    t.after(() => s.dispose());
    s.receive(Uint8Array.of(65, 10));
    const source = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    const old = source.ready;
    s.clear(); release(); await old;
    s.receive(Uint8Array.of(66, 10));
    assert.deepEqual(bytes(source), [[66, 10]]);
    assert.equal(s.stats.rxBytes, 2);
    assert.equal(s.workerPool.disposed, false);
});

test('pause ignores received history but counts transport bytes and retains TX frames', t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1)); s.pause(true);
    s.receive(Uint8Array.of(2, 3)); s.appendTx(Uint8Array.of(4));
    assert.equal(s.stats.rxBytes, 3);
    assert.equal(s.history.endByte, 1);
    assert.deepEqual([...s.txFrames.rawBytesAt(0)], [4]);
    s.pause(false); s.receive(Uint8Array.of(5));
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [1, 5]);
});

test('raw limit changes preserve numeric frames and expose segmentation metadata after replay', async t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(1, 2, 3, 4, 5)); s.endStream();
    const numericVersion = s.numericSource.frames.version;
    await s.setMaxRawFrameBytes(2);
    assert.deepEqual(bytes(s.baseSource), [[1, 2], [3, 4], [5]]);
    assert.equal(s.baseSource.frames.frameAt(0).endReason, 'limit');
    assert.equal(s.baseSource.frames.frameAt(0).segmented, true);
    assert.equal(s.numericSource.frames.version, numericVersion);
});

test('releasing one replay leaves another source and the global worker pool usable', async t => {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const s = service({ yieldControl: () => gate }); t.after(() => s.dispose());
    s.receive(Uint8Array.of(65, 10, 66, 13));
    const a = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    const b = s.acquireSource({ captureMode: 'text', textBoundary: 'cr' });
    s.releaseSource(a); release(); await Promise.all([a.ready, b.ready]);
    assert.equal(s.workerPool.disposed, false);
    assert.deepEqual(bytes(b), [[65, 10, 66, 13]]);
    s.receive(Uint8Array.of(67, 13));
    assert.deepEqual(bytes(b), [[65, 10, 66, 13], [67, 13]]);
});

test('each frame in one receive block has a unique monotonic order through replay', async t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(65, 10, 66, 10, 67, 10)); s.endStream();
    const a = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' }); await a.ready;
    assert.deepEqual(Array.from({ length: a.frames.length }, (_, i) => a.frames.orderAt(i)), [1, 1 + 2 / 6, 1 + 4 / 6]);
    s.appendTx(Uint8Array.of(9)); s.receive(Uint8Array.of(68, 10));
    assert.ok(a.frames.orderAt(3) > s.txFrames.orderAt(0));
});

test('numeric errors have display metadata and remain bounded while raw capture continues', t => {
    const s = service({ capacity: 2, numericFormat: { ...numericFormat, enableHeader: true,
        headerHex: 'AB', enableFooter: true, footerHex: 'CD' } });
    t.after(() => s.dispose());
    for (let i = 0; i < 4; i++) s.receive(Uint8Array.of(0xab, 1, 0), { timestamp: 100 + i });
    s.endStream();
    assert.ok(s.numericSource.errors.length > 0 && s.numericSource.errors.length <= 2);
    for (const error of s.numericSource.errors) {
        assert.equal(typeof error.order, 'number');
        assert.equal(typeof error.timestamp, 'number');
        assert.equal(typeof error.reason, 'string');
        assert.equal(error.kind, 'error');
    }
    assert.equal(bytes(s.baseSource).flat().length, 12);
});

test('closing the last user of a text count cancels its scan and releases its archive pin', async t => {
    const s = service({ capacity: 2, maxRawFrameBytes: 1 }); t.after(() => s.dispose());
    const source = s.acquireSource({ captureMode: 'text', textBoundary: 'lf' });
    s.receive(Uint8Array.of(65, 10));
    const counts = s.getTextStats(source, 'ascii');
    s.releaseSource(source);
    await counts.ready;
    s.receive(Uint8Array.of(66, 67, 68, 69)); s.endStream();
    assert.equal(s.textStats.size, 0);
    assert.equal(s.history.startByte, 4);
});

test('last text view release drops decoding statistics while persistent base capture continues', async t => {
    const s = service(); t.after(() => s.dispose());
    const source = s.acquireSource({ captureMode: 'hex' });
    const counts = s.getTextStats(source, 'ascii'); await counts.ready;
    s.releaseSource(source);
    s.receive(Uint8Array.of(65)); s.endStream();
    assert.equal(s.textStats.size, 0);
    assert.deepEqual(bytes(s.baseSource), [[65]]);
});

test('character counting catches arrivals during the historical scan exactly once', async t => {
    const s = service(); t.after(() => s.dispose());
    s.receive(Uint8Array.of(0xe4));
    const counts = s.getTextStats(s.baseSource, 'utf-8');
    s.receive(Uint8Array.of(0xb8, 0xad, 65)); s.endStream();
    await counts.ready;
    assert.deepEqual([counts.total, counts.failed], [2, 0]);
    s.receive(Uint8Array.of(66)); s.endStream();
    assert.deepEqual([counts.total, counts.failed], [3, 0]);
});

test('bound text counts route small history and live stream boundaries to backend without committing after clear', async t => {
    const { createHistoryTaskProcessor } = require('../historyWorkers');
    const { TextCharacterCounter } = require('../textCodec');
    const s = service({ workerOptions: { hardwareConcurrency: 1 } });
    t.after(() => s.dispose());
    const calls = [];
    let hold, started;
    s.workerPool.backend = { session: 'text-session', state: 'bound', supportsAnalysis: task => task.kind === 'text-count',
        async runAnalysis(task) {
            calls.push(task);
            if (hold) await new Promise(resolve => { started = resolve; });
            const work = createHistoryTaskProcessor(task, { TextCharacterCounter });
            while (!work.step(Infinity)) {}
            return work.result();
        } };
    s.receive(Uint8Array.of(0xe4));
    const counts = s.getTextStats(s.baseSource, 'utf-8');
    s.receive(Uint8Array.of(0xb8, 0xad, 65)); s.endStream();
    await counts.ready;
    assert.ok(calls.some(task => task.bytes.length === 1 && task.bytes[0] === 0xe4));
    assert.deepEqual([counts.total, counts.failed], [2, 0]);
    s.receive(Uint8Array.of(0xe4)); s.pause(true); s.pause(false);
    s.receive(Uint8Array.of(0xb8, 0xad)); s.endStream();
    await counts.liveCounter.advance(true);
    assert.deepEqual([counts.total, counts.failed], [5, 3]);
    hold = true;
    s.receive(Uint8Array.of(66));
    const pending = counts.liveCounter.advance(true);
    assert.equal(typeof started, 'function');
    s.clear();
    started();
    await pending;
    assert.equal(s.textStats.size, 0);
    assert.deepEqual([counts.total, counts.failed], [5, 3]);
});

test('large numeric raw and text replays use one worker budget and preserve results', async t => {
    const { Worker } = require('node:worker_threads');
    const workerOptions = { hardwareConcurrency: 4, workerFactory: source => {
        const worker = new Worker(`const { parentPort } = require('node:worker_threads');
            globalThis.self = globalThis;
            globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
            parentPort.on('message', data => globalThis.onmessage({ data }));\n${source}`, { eval: true });
        const adapter = { postMessage: (data, transfer) => worker.postMessage(data, transfer),
            terminate: () => worker.terminate() };
        worker.on('message', data => adapter.onmessage?.({ data }));
        worker.on('error', error => adapter.onerror?.(error));
        return adapter;
    } };
    const s = service({ workerOptions }); t.after(() => s.dispose());
    const input = new Uint8Array(524288).fill(65);
    s.receive(input); s.endStream();
    const raw = s.acquireSource({ captureMode: 'hex', idleGapSeconds: 0.01 });
    const counts = s.getTextStats(s.baseSource, 'ascii');
    await Promise.all([raw.ready, counts.ready,
        s.updateNumericFormat({ ...numericFormat, dataType: 'uint16' })]);
    assert.equal(raw.frames.length, input.length / 1024);
    for (let index = 0; index < raw.frames.length; index++)
        assert.deepEqual(raw.frames.rawBytesAt(index), input.subarray(index * 1024, (index + 1) * 1024));
    assert.equal(counts.total, 524288);
    assert.equal(counts.failed, 0);
    assert.equal(s.numericSource.frames.getValue(0, 999), 16705);
    assert.ok(s.workerPool.peakWorkers > 0 && s.workerPool.peakWorkers <= 2);
    assert.equal(s.workerPool.disposed, false);
});

test('bound Python rebuild preserves raw 64-bit values and falls back if a batch fails', async t => {
    const format = { ...numericFormat, enableHeader: true, headerHex: 'AB',
        enableFooter: true, footerHex: 'CD', dataType: 'uint64', isLittleEndian: false };
    const frame = Uint8Array.of(0xab, 0, 0x20, 0, 0, 0, 0, 0, 1, 0xcd);
    const input = new Uint8Array(524290);
    for (let position = 0; position < input.length; position += frame.length) input.set(frame, position);
    let calls = 0;
    const numericBatchDecoder = { state: 'bound', async decodeArrayBatch(task) {
        calls++;
        assert.equal(task.type, 'uint64');
        assert.equal(task.littleEndian, false);
        assert.equal(task.frameLength, frame.length);
        assert.equal(task.headerLength, 1);
        if (calls === 1) throw new Error('backend disconnected');
        return new Float64Array(task.bytes.length / task.frameLength).fill(9007199254740992);
    } };
    const s = service({ numericFormat: format, numericBatchDecoder, capacity: 1024 });
    t.after(() => s.dispose());
    s.receive(input, { timestamp: 123 });
    await s.updateNumericFormat(format, { rebuild: true });
    const source = s.numericSource, end = source.frames.length - 1;
    assert.ok(calls > 1);
    assert.equal(source.parser.frameCount, input.length / frame.length);
    assert.equal(source.frames.getValue(0, end), 9007199254740992);
    assert.equal(source.frames.getTimingValue(0, end), 9007199254740993n);
    assert.deepEqual(source.frames.rawBytesAt(end), frame);
    assert.equal(source.frames.timestampAt(end), 123);
});

for (const boundary of ['endStream', 'pause']) test(`${boundary} during final worker decode flushes the numeric tail before live handoff`, async t => {
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const { createHistoryTaskProcessor } = require('../historyWorkers');
    const { decodeNumericPayload } = require('../numericCodec');
    const { DataParser } = require('../dataParser');
    const pool = { available: true, maxWorkers: 1, dispose() {}, async runTask(task) {
        if (task.bytes.length === 4) { entered(); await gate; }
        const processor = createHistoryTaskProcessor(task, { TYPE_LENGTH: DataParser.TYPE_LENGTH, decodeNumericPayload });
        processor.step(Infinity);
        return processor.result();
    } };
    const s = service({ workerPool: pool, yieldControl: async () => {} });
    t.after(() => { release(); s.dispose(); });
    s.receive(new Uint8Array(524295).fill(1));
    const ready = s.updateNumericFormat({ dataType: 'uint32' });
    await started;
    if (boundary === 'pause') s.pause(true);
    else s.endStream();
    release(); await ready;
    const source = s.numericSource;
    assert.equal(source.parser.writeOffset - source.parser.readOffset, 0);
    assert.deepEqual(source.errors.map(error => [...error.bytes]), [[1, 1, 1]]);
    assert.equal(source.errors[0].type, 'incomplete');
    if (boundary === 'pause') s.pause(false);
    s.receive(Uint8Array.of(2));
    assert.equal(source.frames.channelSlice(0).at(-1), 16843009);
    assert.equal(source.parser.writeOffset - source.parser.readOffset, 1);
});

test('numeric catchup retains malformed-frame errors and the stream-ending tail', async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const format = { ...numericFormat, enableHeader: true, headerHex: 'AB', enableFooter: true, footerHex: 'CD' };
    const s = service({ numericFormat: format, yieldControl: () => gate });
    t.after(() => { release(); s.dispose(); });
    s.receive(Uint8Array.of(0xab, 1, 0xcd));
    const ready = s.updateNumericFormat(format);
    s.receive(Uint8Array.of(0xab, 2, 0)); s.endStream();
    release(); await ready;
    assert.equal(s.numericSource.parser.failCount, 1);
    assert.ok(s.numericSource.errors.some(error => error.type === 'footer'));
    assert.deepEqual(s.numericSource.errors.flatMap(error => [...error.bytes]), [0xab, 2, 0]);
});

test('bound capture repairs stale projections in archive order before its pause boundary', async t => {
    const { createRawReplay } = require('../backend/raw_kernel.cjs');
    const rawKernel = createRawReplay();
    let unblock;
    const gate = new Promise(resolve => { unblock = resolve; });
    const batches = [];
    const backend = { session: 'bound', async runAnalysis(task) {
        if (task.kind.startsWith('raw-replay')) return rawKernel.run(task);
        assert.equal(task.kind, 'array-frame-replay');
        batches.push(task.parts.flatMap(({ bytes }) => [...bytes]));
        await gate;
        return task.parts.map(({ bytes, first }) => {
            const data = new Uint8Array(bytes.length * 12), rows = new DataView(data.buffer);
            for (let i = 0; i < bytes.length; i++) {
                rows.setInt32(i * 12, i, true);
                rows.setInt32(i * 12 + 4, 1, true);
            }
            return { sequence: first, rows: data, values: Float64Array.from(bytes),
                base: 0, consumed: bytes.length, failures: 0, timeout: false };
        });
    } };
    const s = service();
    t.after(() => { unblock(); s.dispose(); });
    s.setBackendProjection(backend);
    let localCalls = 0;
    s.numericSource.parser.processBuffer = () => { localCalls++; };
    for (const [offset, value] of [21, 22, 23].entries())
        s.receive(Uint8Array.of(value), { backendCapture: true, transportSequence: 50 + offset, arrival: offset / 10, timestamp: 100 + offset });
    s.pause(true, { timestamp: 105, arrival: 5 });
    s.receive(Uint8Array.of(255), { backendCapture: true, transportSequence: 53 });
    const drained = s.waitForBackendProjections();
    assert.deepEqual(s.numericSource.frames.channelSlice(0), []);
    unblock();
    await drained;
    assert.deepEqual(batches, [[21], [22, 23]]);
    assert.deepEqual(s.numericSource.frames.channelSlice(0), [21, 22, 23]);
    assert.deepEqual(bytes(s.baseSource), [[21, 22, 23]]);
    assert.equal(s.baseSource.frames.streamEndedAt(0), true);
    assert.equal(localCalls, 0);
    assert.equal(s.history.byteLength, 3);
});
