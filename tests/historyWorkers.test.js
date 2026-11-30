const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker: NodeWorker } = require('node:worker_threads');
const { resolveObjectURL } = require('node:buffer');
const { pathToFileURL } = require('node:url');

function deferred() {
    let resolve;
    const promise = new Promise(complete => { resolve = complete; });
    return { promise, resolve };
}

function nodeWorkerFactory({ gate, onStart, crash = false } = {}) {
    return source => {
        const worker = new NodeWorker(`
            const { parentPort, workerData, threadId } = require('node:worker_threads');
            globalThis.self = globalThis;
            globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
            parentPort.on('message', data => {
                parentPort.postMessage({ started: true, id: data.id, threadId });
                if (workerData.gate) Atomics.wait(new Int32Array(workerData.gate), 0, 0);
                if (workerData.crash) throw new Error('Worker crashed during decode');
                globalThis.onmessage({ data });
            });
            ${source}
        `, { eval: true, workerData: { gate, crash } });
        let closing = false;
        const adapter = {
            onmessage: null, onerror: null, onmessageerror: null,
            postMessage(data, transfer) { worker.postMessage(data, transfer); },
            terminate() { closing = true; return worker.terminate(); }
        };
        worker.on('message', data => {
            if (data.started) onStart?.(data);
            else adapter.onmessage?.({ data });
        });
        worker.on('error', error => adapter.onerror?.(error));
        worker.on('messageerror', error => adapter.onmessageerror?.(error));
        worker.on('exit', code => {
            if (!closing) adapter.onerror?.(new Error(`Worker exited: ${code}`));
        });
        return adapter;
    };
}

function loadPool() {
    const file = path.resolve(__dirname, '../historyWorkers.js');
    const exports = fs.existsSync(file) ? require(file) : {};
    assert.equal(typeof exports.HistoryWorkerPool, 'function', 'history worker pool must be available');
    return exports;
}

test('wavelet jobs compute phase in a real worker and preserve the source samples', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 1024 }, (_, i) => Math.cos(Math.PI * i / 8 + .3));
    const result = await pool.runTask({ kind: 'wavelet', values, basis: 'morlet', rate: 1024 });
    assert.equal(pool.workerCount, 1);
    assert.equal(values.length, 1024);
    const row = result.frequencies.findIndex(frequency => Math.abs(frequency - 64) < 2);
    const center = row * result.columns + 512 / result.hop;
    assert.ok(row >= 0 && Math.abs(result.phase[center] - .3) < .01);
    assert.equal(result.frequencies.at(-1), 511);
    assert.ok(result.highBandStart > 0 && result.highBandStart < 512);
    const highTone = Float64Array.from({ length: 1024 }, (_, i) => Math.cos(2 * Math.PI * 480 * i / 1024 + .3));
    const high = await pool.runTask({ kind: 'wavelet', values: highTone, basis: 'morlet', rate: 1024, timeStride: 5 });
    const top = (high.frequencies.length - 1) * high.columns + 100;
    assert.equal(high.hop, 5);
    assert.ok(high.magnitude[top] > .5);
    const angleError = high.phase[top] - (2 * Math.PI * 480 * 500 / 1024 + .3);
    assert.ok(Math.abs(Math.atan2(Math.sin(angleError), Math.cos(angleError))) < .01);
    const sparse = await pool.runTask({ kind: 'wavelet', values: highTone, basis: 'morlet', rate: 1024,
        frequencyRows: 4, timeColumns: 10, first: 310, last: 370 });
    assert.deepEqual([...sparse.positions], [227, 341, 455]);
    assert.equal(sparse.fullColumns, 10);
    assert.ok(sparse.magnitude[3 * sparse.columns + 1] > .5);
    assert.equal(result.reference[(result.frequencies.length - 1) * result.columns], 1);
    assert.equal(result.reference[center], 0);
    const constant = new Float64Array(256).fill(12);
    constant[127] = NaN;
    const centered = await pool.runTask({ kind: 'wavelet', values: constant, basis: 'morlet', rate: 1024, removeDc: true });
    assert.equal(centered.peak, 0);
    assert.ok(centered.magnitude.some(value => value === 0));
    assert.ok(centered.phase.every(Number.isNaN));
    assert.equal(constant[0], 12);
});

test('dense wavelet jobs preserve the entire global grid across real worker shards', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    const workers = new Set();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4,
        workerFactory: nodeWorkerFactory({ onStart: ({ threadId }) => workers.add(threadId) }) });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 1450 }, (_, i) => 20 + Math.cos(i / 9) + 0.5 * Math.sin(i / 27));
    values[699] = NaN;
    const task = { kind: 'wavelet', values, rate: 1500, basis: 'morse', cuts: [1100], removeDc: true, edgeExtension: 'hold',
        visibleStart: 27, visibleLength: 1400, first: 9, last: 1390, timeColumns: 1313, frequencyRows: 820 };
    const serial = createWaveletProcessor(task);
    serial.step(Infinity);
    const result = await pool.runTask(task);
    assert.equal(workers.size, 2);
    assert.equal(result.blockWidth, 128);
    assert.deepEqual(result, serial.result());
    assert.equal(values.length, 1450);
    assert.ok(Number.isNaN(values[699]));
});

test('a GPU shard without a hardware adapter retries on CPU and preserves the complete window', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 512 }, (_, i) => 9 + Math.sin(i / 11));
    const task = { kind: 'wavelet', values, rate: 1000, basis: 'morlet', visibleLength: 512,
        timeColumns: 512, frequencyRows: 8, first: 0, last: 511 };
    const batches = [{ rowStart: 0, rowEnd: 4 }].values();
    const result = await pool._runParallelWavelet(task, 8, 1, batches, undefined, 4);
    const cpu = createWaveletProcessor(task);
    cpu.step(Infinity);
    assert.equal(pool.gpuUnavailable, true);
    assert.deepEqual(result, cpu.result());
});

test('early phase masks use the current peak, include the exact cutoff and reject incomplete classifications', () => {
    const { finishEarlyPhase, phaseCutoff } = require('../waveletGpuHeatmap');
    const float = new Float32Array(8), integers = new Uint32Array(float.buffer);
    integers[0] = 3;
    float[1] = 10000;
    integers.set([1,0,2,0,3,0],2);
    float[3] = .99; float[5] = 1; float[7] = 1.01;
    const packet = { lower:phaseCutoff(.98,1), upper:phaseCutoff(1.02,1), ranges:Float32Array.of(.99,10000),
        integers, values:float, mask:Uint32Array.of(1) };
    const result = { peak:5000, minMagnitude:0, columns:4, resident:{ cpuMagnitude:Float64Array.of(0,.5,1,5000) } };
    assert.equal(finishEarlyPhase(packet,result,1,1),true);
    assert.deepEqual(Array.from({length:8},(_,i) => result.resident.phaseVisible(i)),
        [false,false,true,true,true,false,true,true]);
    assert.deepEqual(result.resident.phaseScale,{min:1,max:10000});
    const changed = { ...result, peak:20000, resident:{} };
    assert.equal(finishEarlyPhase(packet,changed,1,1),false);
    integers[0] = 5000;
    assert.equal(finishEarlyPhase(packet,result,1,1),false);
    assert.equal(phaseCutoff(1+.000000001,1),phaseCutoff(1,1)+1);
});

test('resident heatmaps keep hover, missing cells and numerical exports available after release', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    const { waveletCell, waveletCsv } = require('../waveletPlot');
    require('../waveletGpuHeatmap');
    const pool = new HistoryWorkerPool({ hardwareConcurrency:4, workerFactory:nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const task = { kind:'wavelet', basis:'morlet', rate:1000, visibleLength:512,
        values:Float64Array.from({length:512}, (_, i) => Math.sin(i/8)), timeColumns:512, frequencyRows:8,
        first:0, last:511, residentColors:true };
    const cpu = createWaveletProcessor(task);
    cpu.step(Infinity);
    const expected = cpu.result();
    pool.gpuDisplayCompute = Object.assign(async processor => {
        const { output } = processor.denseInput();
        output.reference.set(expected.reference.subarray(4*512));
        for (const value of expected.magnitude.subarray(4*512)) if (Number.isFinite(value)) {
            output.minMagnitude = Math.min(output.minMagnitude, value);
            output.peak = Math.max(output.peak, value);
        }
        return Object.assign(output, { gpuRows:4, resident:{ active:true, release() { this.active = false; } } });
    }, { dispose() {} });
    const result = await pool._runParallelWavelet(task,8,1,[{rowStart:0,rowEnd:4}].values(),undefined,4);
    assert.ok(Object.getOwnPropertyDescriptor(result,'phase').get, 'full-grid access remains deferred');
    result.resident.release();
    const position = { t0:0, lastTime:.511, rate:1000 };
    const snapshot = { ...position, result }, reference = { ...position, result:expected };
    let hoverRequest;
    const frequency = result.frequencies[4];
    assert.deepEqual(waveletCell(snapshot,.256,frequency,(resident,row) => {
        hoverRequest = resident.requestRow(row);
    }), {pending:true});
    await hoverRequest;
    assert.deepEqual(waveletCell(snapshot,.256,frequency),waveletCell(reference,.256,frequency));
    for (const row of [0,4,7]) for (const time of [0,.256,.511]) {
        assert.deepEqual(waveletCell(snapshot,time,result.frequencies[row]),waveletCell(reference,time,result.frequencies[row]));
    }
    assert.ok(Object.getOwnPropertyDescriptor(result,'phase').get, 'hover only resolves the requested rows');
    assert.deepEqual([...waveletCsv(snapshot)], [...waveletCsv(reference)]);
    assert.deepEqual(result.magnitude,expected.magnitude);
    assert.deepEqual(result.phase,expected.phase);
});

test('real wavelet workers transfer and assemble signed coefficients from every frequency shard', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    const workers = new Set();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4,
        workerFactory: nodeWorkerFactory({ onStart: ({ threadId }) => workers.add(threadId) }) });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 3072 }, (_, i) => Math.sin(i / 5));
    const task = { kind: 'wavelet', values, rate: 1000, basis: 'gaus1', edgeExtension: 'zero', frequencyRows: 96, timeStride: 1 };
    const serial = createWaveletProcessor(task);
    serial.step(Infinity);
    const result = await pool.runTask(task);
    assert.equal(workers.size, 2);
    assert.ok(result.sign.includes(-1) && result.sign.includes(1));
    assert.deepEqual(result.sign, serial.result().sign);
    assert.deepEqual(result.magnitude, serial.result().magnitude);
});

for (const { name, resolution, columns, workerCount } of [
    { name: 'irregular wavelet columns parallelize the full inverse FFT workload',
        resolution: { timeColumns: 1200 }, columns: 1200, workerCount: 2 },
    { name: 'a comparable wavelet grid with a foldable stride uses one worker',
        resolution: { timeStride: 4 }, columns: 1024, workerCount: 1 }
]) {
    test(name, async t => {
        const { HistoryWorkerPool } = loadPool();
        const dispatched = [];
        const pool = new HistoryWorkerPool({ hardwareConcurrency: 4,
            workerFactory: nodeWorkerFactory({ onStart: ({ threadId }) => dispatched.push(threadId) }) });
        t.after(() => pool.dispose());
        const values = Float64Array.from({ length: 4096 }, (_, i) => Math.cos(i / 9));
        const result = await pool.runTask({ kind: 'wavelet', values, rate: 1024, basis: 'morlet',
            frequencyRows: 96, ...resolution });
        assert.equal(result.frequencies.length, 96);
        assert.equal(result.columns, columns);
        assert.equal(dispatched.length, workerCount);
        assert.equal(new Set(dispatched).size, workerCount);
        assert.equal(pool.workerCount, workerCount);
    });
}

for (const frequencyScale of ['log', 'linear']) {
    test('folded ' + frequencyScale + ' wavelets give fewer rows to the wider high-frequency filters', async t => {
        const { HistoryWorkerPool } = loadPool();
        const ranges = [];
        const pool = new HistoryWorkerPool({ hardwareConcurrency: 6, workerFactory: () => ({
            postMessage({ task }) { ranges.push(task.waveletRows); },
            terminate() {}
        }) });
        t.after(() => pool.dispose());
        const controller = new AbortController();
        const pending = pool.runTask({ kind: 'wavelet', values: new Float64Array(32768), rate: 1024,
            basis: 'morlet', frequencyRows: 192, timeStride: 64, frequencyScale }, { signal: controller.signal });
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.equal(ranges.length, 4);
        assert.deepEqual(ranges.map(range => range.rowStart), [0, ...ranges.slice(0, -1).map(range => range.rowEnd)]);
        assert.equal(ranges.at(-1).rowEnd, 192);
        assert.ok(ranges[0].rowEnd > ranges.at(-1).rowEnd - ranges.at(-1).rowStart);
    });
}

test('a low-row audio wavelet distributes expensive irregular inverse transforms across workers', async t => {
    const { HistoryWorkerPool } = loadPool();
    const ranges = [];
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 6, workerFactory: () => ({
        postMessage({ task }) { ranges.push(task.waveletRows); }, terminate() {}
    }) });
    t.after(() => pool.dispose());
    const controller = new AbortController();
    const pending = pool.runTask({ kind: 'wavelet', values: new Float64Array(60000), rate: 48000,
        basis: 'morlet', frequencyRows: 48, timeColumns: 256 }, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(ranges.length > 1);
    assert.equal(ranges[0].rowStart, 0);
    assert.equal(ranges.at(-1).rowEnd, 48);
});

for (const [frequencyRows, withContext, workerCount] of [[384, false, 6], [384, true, 6], [96, true, 4]]) {
    const contextLabel = withContext ? 'with context' : 'without context';
    test('Morse wavelets schedule ' + workerCount + ' workers for ' + frequencyRows + ' rows ' + contextLabel, async t => {
        const { HistoryWorkerPool } = loadPool();
        const { waveletContextSamples } = require('../wavelet');
        const ranges = [];
        const pool = new HistoryWorkerPool({ hardwareConcurrency: 11, workerFactory: () => ({
            postMessage({ task }) { ranges.push(task.waveletRows); },
            terminate() {}
        }) });
        t.after(() => pool.dispose());
        const controller = new AbortController(), visibleLength = 5000;
        const context = withContext ? waveletContextSamples(visibleLength) : 0;
        const task = { kind: 'wavelet', values: new Float64Array(visibleLength + 2 * context),
            visibleStart: context, visibleLength, rate: 1000, basis: 'morse', frequencyRows, timeColumns: 1200 };
        const pending = pool.runTask(task, { signal: controller.signal });
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.equal(ranges.length, workerCount);
        assert.deepEqual(ranges.map(range => range.rowStart), [0, ...ranges.slice(0, -1).map(range => range.rowEnd)]);
        assert.equal(ranges.at(-1).rowEnd, frequencyRows);
    });
}

for (const { name, visibleLength, frequencyRows, timeColumns, withContext, lanes } of [
    { name: 'a wide dense wavelet spreads work across available workers while reserving one for FFT',
        visibleLength: 8192, frequencyRows: 4096, timeColumns: 5000, withContext: false, lanes: 8 },
    { name: 'a long dense wavelet limits workers when each transform needs more FFT scratch memory',
        visibleLength: 65536, frequencyRows: 256, timeColumns: 65536, withContext: true, lanes: 2 }
]) test(name, async t => {
    const { HistoryWorkerPool } = loadPool();
    const { waveletResolutionGrid, waveletContextSamples } = require('../wavelet');
    const workers = [];
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 11, workerFactory: () => {
        const worker = { postMessage(message) { this.message = message; }, terminate() { this.terminated = true; } };
        workers.push(worker);
        return worker;
    } });
    t.after(() => pool.dispose());
    const controller = new AbortController();
    const context = withContext ? waveletContextSamples(visibleLength) : 0;
    const task = { kind: 'wavelet', values: new Float64Array(visibleLength + 2 * context), basis: 'morlet', rate: 1024,
        visibleStart: context, visibleLength, frequencyRows, timeColumns };
    const grid = waveletResolutionGrid(task);
    const pending = pool.runTask(task, { signal: controller.signal });
    const cwtWorkers = workers.slice();
    const fft = pool.runTask({ kind: 'fft', values: Float64Array.of(1, 0, -1, 0) });
    const fftWorker = workers.at(-1);
    fftWorker.onmessage({ data: { id: fftWorker.message.id, result: 'fft' } });
    assert.equal(await fft, 'fft');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cwtWorkers.length, lanes);
    const dispatched = cwtWorkers.map(({ message }) => message.task.waveletRows);
    assert.deepEqual(dispatched.map(range => range.rowStart), [0, ...dispatched.slice(0, -1).map(range => range.rowEnd)]);
    const bytesPerRow = (grid.bytes - grid.positions.byteLength) / grid.rows + Float64Array.BYTES_PER_ELEMENT;
    assert.ok(dispatched.at(-1).rowEnd * bytesPerRow <= 32 * 1048576);
    assert.ok(cwtWorkers.every(worker => worker.terminated));
    assert.equal(pool.workerCount, 1);
});

test('dense wavelets use one worker when the other slot is busy', async t => {
    const { HistoryWorkerPool } = loadPool();
    const workers = [];
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: () => {
        const worker = { postMessage(message) { this.message = message; }, terminate() {} };
        workers.push(worker);
        return worker;
    } });
    t.after(() => pool.dispose());
    const fft = pool.runTask({ kind: 'fft', values: Float64Array.of(1, 0, -1, 0) });
    const wavelet = pool.runTask({ kind: 'wavelet', values: new Float64Array(2048), basis: 'morlet', rate: 1024,
        frequencyRows: 1024, timeColumns: 1024 });
    const [activeFft, activeWavelet] = workers;
    const range = activeWavelet.message.task.waveletRows;
    activeFft.onmessage({ data: { id: activeFft.message.id, result: 'fft' } });
    activeWavelet.onmessage({ data: { id: activeWavelet.message.id, result: 'wavelet' } });
    assert.deepEqual(await Promise.all([fft, wavelet]), ['fft', 'wavelet']);
    assert.equal(range, undefined);
});

test('a worker crash falls back to sliced computation for all wavelet rows', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    let slices = 0;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory({ crash: true }),
        schedule: callback => { slices++; return setImmediate(callback); }, cancelSchedule: clearImmediate });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 4096 }, (_, i) => Math.sin(i / 10));
    const task = { kind: 'wavelet', values, rate: 1024, basis: 'mexicanHat', timeStride: 1, frequencyRows: 64 };
    const serial = createWaveletProcessor(task);
    serial.step(Infinity);
    const result = await pool.runTask(task);
    assert.equal(pool.workerCount, 0);
    assert.ok(slices > 1);
    assert.deepEqual(result, serial.result());
    assert.equal(values.length, 4096);
});

test('wavelet fallback can compute several rows in one scheduled slice', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { createWaveletProcessor } = require('../wavelet');
    let slices = 0;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2,
        schedule: callback => { slices++; return setImmediate(callback); }, cancelSchedule: clearImmediate });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 2048 }, (_, i) => Math.cos(i / 20));
    const task = { kind: 'wavelet', values, rate: 1024, basis: 'morlet', frequencyRows: 128, timeColumns: 512 };
    const serial = createWaveletProcessor(task);
    serial.step(Infinity);
    let tick = 0;
    t.mock.method(performance, 'now', () => tick++);
    const pending = pool.runTask(task);
    assert.equal(slices, 1);
    const result = await pending;
    assert.ok(slices > 1 && slices < task.frequencyRows);
    assert.deepEqual(result, serial.result());
});

test('real workers migrate legacy protocol words lexically and execute strict uppercase schemas', async t => {
    const { HistoryWorkerPool } = loadPool();
    const old = { id: 'worker.symbols', framing: { fixedLength: 3 }, messages: [{ id: 'm', fields: [
        { name: 'frameLength', type: 'uint8' }, { name: 'data', type: 'bytes', length: 'min(frameLength, remaining)', condition: 'true' }
    ] }] };
    const current = structuredClone(old); current.symbolVersion = 2;
    current.messages[0].fields[1].length = 'MIN(frameLength, REMAINING)'; current.messages[0].fields[1].condition = 'TRUE && FRAME_LENGTH == 3';
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory }); t.after(() => pool.dispose());
        for (const schema of [old, current]) {
            const [record] = await pool.runTask({ kind: 'protocol-decode', schema, records: [Uint8Array.of(2, 41, 42)] });
            assert.equal(record.valid, true); assert.equal(record.fields.frameLength, 2);
            assert.deepEqual([...record.fields.data], [41, 42]); assert.equal(record.frameLength, 3);
        }
    }
});

test('whole-frame fields and migrated command aliases agree in real workers and fallback', async t => {
    const { Protocol } = require('../protocolEngine'), { ProtocolModel } = require('../protocolModel');
    const { RoboMasterProtocol } = require('../robomasterProtocol'), { HistoryWorkerPool } = loadPool();
    const schema = ProtocolModel.toUnified(RoboMasterProtocol.schema);
    const bytes = Protocol.encode(schema, 'rm2026.0002', { winner: 2 }, { sequence: 18 });
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 4 : 2, workerFactory }); t.after(() => pool.dispose());
        const [record] = await pool.runTask({ kind: 'protocol-decode', schema, records: [bytes] });
        assert.equal(record.messageId, 'rm2026.0002'); assert.equal(record.header.seq, 18); assert.equal(record.valid, true);
        assert.equal(record.fields.winner, 2);
        const result = await pool.runTask({ kind: 'protocol-stream-check', schema, bytes: Uint8Array.from([...bytes, ...bytes]), chunkSize: 1 });
        assert.equal(result.frames, 2); assert.equal(result.invalidFrames, 0); assert.equal(result.errors, 0);
    }
});

test('bit group workers preserve wide exact values and reserved-bit spans in worker and fallback', async t => {
    const { Protocol } = require('../protocolEngine'), { HistoryWorkerPool } = loadPool();
    const schema = { id: 'wide.bits', framing: { fixedLength: 12 }, messages: [{ id: 'status', fields: [
        { name: 'flags', type: 'bitfield', byteLength: 12, bits: [
            { name: 'count', offset: 0, length: 80, type: 'uint' }, { name: 'padding', offset: 80, length: 16, type: 'reserved' }
        ] }
    ] }] };
    const counter = (1n << 79n) + 37n, bytes = Protocol.encode(schema, 'status', { flags: { _raw: (65535n << 80n).toString(), count: counter.toString() } });
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 3 : 2, workerFactory });
        t.after(() => pool.dispose());
        const [record] = await pool.runTask({ kind: 'protocol-decode', schema, records: [bytes] });
        assert.equal(record.values['flags.count'], counter); assert.equal(record.valid, true);
        const padding = record.flatFields.find(field => field.path === 'flags.padding');
        assert.equal(padding.numeric, null); assert.equal(padding.byteOffset, 10); assert.equal(padding.endByte, 12);
    }
});

test('protocol stream checks share the worker budget, retain source bytes and report invalid and incomplete frames', async t => {
    const schema = { id: 'stream.samples', framing: { header: [170], fixedLength: 4 }, payloadOffset: 1,
        messages: [{ id: 'sample', fields: [{ name: 'items', type: 'tlv', until: 'end',
            headerFields: [{ name: 'tag', type: 'uint8' }, { name: 'length', type: 'uint8' }],
            selector: 'tag', lengthField: 'length', branches: [] }] }] };
    const bytes = Uint8Array.of(170, 1, 1, 7, 170, 1, 8, 9, 170, 1), original = [...bytes];
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const { HistoryWorkerPool } = loadPool();
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 4 : 2, workerFactory, sliceBytes: 2 });
        t.after(() => pool.dispose());
        const result = await pool.runTask({ kind: 'protocol-stream-check', schema, bytes, chunkSize: 1 });
        assert.deepEqual(result, { frames: 2, errors: 1, invalidFrames: 1, pending: 2 });
        assert.deepEqual([...bytes], original);
        if (workerFactory) assert.ok(pool.workerCount > 0 && pool.workerCount <= 2);
        await assert.rejects(pool.runTask({ kind: 'protocol-stream-check', schema, bytes, chunkSize: 0 }), /chunk size/);
    }
});

test('protocol stream checks report completed byte chunks in the worker and fallback', async t => {
    const { HistoryWorkerPool } = loadPool();
    const schema = { id: 'stream.progress', framing: { fixedLength: 20 }, messages: [
        { id: 'sample', fields: [{ name: 'payload', type: 'bytes', length: 20 }] }
    ] };
    const task = { kind: 'protocol-stream-check', schema, bytes: new Uint8Array(36001), chunkSize: 16384 };
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 3 : 2, workerFactory });
        t.after(() => pool.dispose());
        const progress = [];
        const result = await pool.runTask(task, { onProgress: processedBytes => progress.push(processedBytes) });
        assert.deepEqual(progress, [16384, 32768]);
        assert.deepEqual(result, { frames: 1800, errors: 0, invalidFrames: 0, pending: 1 });
        if (workerFactory) assert.equal(pool.workerCount, 1);
    }
});

test('parallel searches preserve numerical channel order and matches crossing byte batches', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { searchHistoryInWorkers, parseMonitorSearch } = require('../monitorSearch');
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const rows = Array.from({ length: 130 }, (_, index) => Uint8Array.of(index % 2 ? 0x42 : 0x41));
    const frames = { channelCount: 2, length: rows.length,
        orderAt: index => 1000 + index, getValue: (channel, index) => channel ? -index : index,
        rawBytesAt: index => rows[index] };
    const progress = [];
    const hex = await searchHistoryInWorkers(pool, frames, parseMonitorSearch('hex', '41 42 41'),
        { batchFrames: 5, onProgress: position => progress.push(position) });
    assert.equal(hex.length, 64);
    assert.deepEqual(hex.slice(2, 3), [{ startFrame: 4, startByte: 0, endFrame: 6, endByte: 1,
        startOrder: 1004, endOrder: 1006 }]);
    assert.equal(progress.at(-1), rows.length);
    assert.equal(pool.peakWorkers, 2);
    const numeric = await searchHistoryInWorkers(pool, frames, { ...parseMonitorSearch('number', '25', '0', [0, 1]),
        channelSettings: [{ gainEnabled: true, gain: .5 }, { gainEnabled: true, gain: -1 }] }, { batchFrames: 17 });
    assert.deepEqual(numeric.map(({ startFrame, channel }) => [startFrame, channel]), [[25, 1], [50, 0]]);
});

test('parallel text and protocol searches match the serial sessions at chunk boundaries', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { searchHistoryInWorkers, parseMonitorSearch, MonitorSearchSession, ProtocolFieldSearchSession } = require('../monitorSearch');
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 5, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const rows = [...new TextEncoder().encode('z😀a😀a\nz😀a')].map(byte => Uint8Array.of(byte));
    const frames = { length: rows.length, orderAt: index => index + 1,
        rawBytesAt: index => rows[index], rawByteOffsetAt: index => index, streamStartByteAt: () => 0 };
    const options = parseMonitorSearch('text', '😀A', '0', -1, 'utf-8', false);
    const serial = new MonitorSearchSession(frames, options);
    serial.step(frames.length);
    assert.equal(serial.matches.length, 3);
    assert.deepEqual(await searchHistoryInWorkers(pool, frames, options, { batchFrames: 3 }), serial.matches);
    const longRecord = new Uint8Array(16400);
    longRecord.set(new TextEncoder().encode('😀a'), 16383);
    const longFrames = { ...frames, length: 1, rawBytesAt: () => longRecord };
    const [inside] = await searchHistoryInWorkers(pool, longFrames, options);
    assert.deepEqual([inside.startByte, inside.endByte], [16383, 16388]);

    const legacy = [0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x20, 0xc4, 0xe3, 0xba, 0xc3].map(byte => Uint8Array.of(byte));
    const legacyFrames = { ...frames, length: legacy.length, rawBytesAt: index => legacy[index] };
    const legacyOptions = parseMonitorSearch('text', '你好', '0', -1, 'gbk');
    const legacySession = new MonitorSearchSession(legacyFrames, legacyOptions);
    legacySession.step(legacyFrames.length);
    assert.equal(legacySession.matches.length, 2);
    assert.deepEqual(await searchHistoryInWorkers(pool, legacyFrames, legacyOptions, { batchFrames: 2 }), legacySession.matches);

    const { Protocol } = require('../protocolEngine');
    const schema = { id: 'worker.search', framing: { fixedLength: 8 },
        messages: [{ id: 'values', fields: [{ id: 'counter', name: 'counter', type: 'uint64', offset: 0 }] }] };
    const exact = 9007199254740993n;
    const records = [2n, exact, 3n, exact].map(counter => Protocol.encode(schema, 'values', { counter: counter.toString() }));
    const source = { ...frames, length: records.length, rawBytesAt: index => records[index] };
    const fields = { kind: 'integer64', query: exact.toString(), path: 'counter' };
    const session = new ProtocolFieldSearchSession(source, { ...fields, decodeRecord: index => Protocol.decode(records[index], schema) });
    session.step(source.length);
    assert.equal(session.matches.length, 2);
    assert.deepEqual(await searchHistoryInWorkers(pool, source, { ...fields, schema, maxFields: 32768 }, { batchFrames: 1 }),
        session.matches);
});

test('worker time location ignores invalid timestamps and keeps the earliest equally near frame', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const values = Float64Array.of(NaN, 1010, 1002, 1008, 1002);
    assert.deepEqual(await pool.runTask({ kind: 'time-scan', values, target: 1005, start: 20 }),
        { minimum: 1002, maximum: 1010, distance: 3, nearest: 22 });
});

test('parallel export preserves CSV calibration and the chronological RX/TX Hex output', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { FrameBuffer } = require('../frameBuffer');
    const { frameCsvChunks, frameCsvChunksInWorkers } = require('../csvExport');
    const { captureExportChunks, captureHexChunksInWorkers } = require('../captureExport');
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const rx = new FrameBuffer(1, 16), tx = new FrameBuffer(1, 16);
    for (let index = 0; index < 10; index++) {
        rx.append([index], Uint8Array.of(index), 'rx' + index, 2 * index + 1, 1000 + index);
        tx.append([index], Uint8Array.of(20), 'tx' + index, 2 * index + 2, 1000 + index);
    }
    const collect = async chunks => { let text = ''; for await (const chunk of chunks) text += chunk; return text; };
    const channels = [{ name: 'a,"b"', gainEnabled: true, gain: .5 }];
    assert.equal(await collect(frameCsvChunksInWorkers(rx, channels, pool, { timestamps: true }, 3)),
        [...frameCsvChunks(rx, channels, 3, { timestamps: true })].join(''));
    const options = { format: 'hex-text', direction: 'both', timestamps: true, markers: true };
    assert.equal(await collect(captureHexChunksInWorkers(rx, tx, pool, options, 3)),
        [...captureExportChunks(rx, tx, options)].join(''));
    assert.equal(pool.peakWorkers, 2);
});

test('cancelling a manual-resolution wavelet releases its worker for the next viewport', async t => {
    const { HistoryWorkerPool } = loadPool();
    const workers = [];
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, workerFactory: () => {
        const worker = { postMessage(message) { this.message = message; }, terminate() { this.terminated = true; } };
        workers.push(worker);
        return worker;
    } });
    t.after(() => pool.dispose());
    const task = { kind: 'wavelet', values: new Float64Array(128), rate: 1000, basis: 'morse',
        timeColumns: 80 };
    const abort = new AbortController();
    const old = pool.runTask(task, { signal: abort.signal });
    const next = pool.runTask({ ...task, timeColumns: 37 });
    assert.equal(workers.length, 1);
    abort.abort();
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(workers[0].terminated, true);
    assert.equal(workers[1].message.task.timeColumns, 37);
    workers[1].onmessage({ data: { id: workers[1].message.id, result: 'completed' } });
    assert.equal(await next, 'completed');
});

test('idle history workers retire individually and clearing FFT cache permits a fresh snapshot', async t => {
    const { HistoryWorkerPool } = loadPool();
    const timers = new Map(), workers = [];
    let next = 0, reads = 0;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4,
        setTimeout: fn => { timers.set(++next, fn); return next; }, clearTimeout: id => timers.delete(id),
        workerFactory: () => {
            const worker = { postMessage(message) { this.message = message; }, terminate() { this.terminated = true; } };
            workers.push(worker); return worker;
        } });
    t.after(() => pool.dispose());
    const source = { version: 1, channelCount: 1 }, options = { channel: 0, start: 0, end: 4 };
    const read = () => { reads++; return new Float64Array(4); };
    const first = pool.requestFft(source, options, read);
    workers[0].onmessage({ data: { id: workers[0].message.id, result: { mags: new Float64Array(3) } } });
    await first;
    await pool.requestFft(source, options, read);
    assert.equal(reads, 1);
    pool.clearFftCache();
    const second = pool.requestFft(source, options, read);
    assert.equal(reads, 2);
    assert.equal(timers.size, 0, 'reusing a worker cancels its idle retirement');
    workers[0].onmessage({ data: { id: workers[0].message.id, result: {} } }); await second;
    assert.equal(timers.size, 1);
    for (const fn of [...timers.values()]) fn(); timers.clear();
    assert.equal(pool.workerCount, 0);
    assert.equal(workers[0].terminated, true);
    assert.equal(pool.available, true, 'later work may lazily create a new worker');
});

test('completed shared FFT caches obey a byte limit and release obsolete source versions', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2 }); t.after(() => pool.dispose());
    pool.setFftCacheLimit(512);
    pool.runTask = async () => ({ mags: new Float64Array(8), phases: new Float64Array(8),
        logMags: new Float64Array(8), unwrappedPhases: new Float64Array(8) });
    const source = { version: 1, channelCount: 1 };
    for (let i = 0; i < 4; i++) {
        await pool.requestFft(source, { channel: 0, start: i, end: i + 8 }, () => new Float64Array(8));
        assert.ok(pool.fftCacheBytes <= 512);
    }
    source.version++;
    await pool.requestFft(source, { channel: 0, start: 0, end: 8 }, () => new Float64Array(8));
    assert.equal(pool.fftCacheBytes, 256);
    pool.clearFftCache();
    assert.equal(pool.fftCacheBytes, 0);
});

test('live FFT jobs share the worker core budget and keep phase and amplitude correct', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const signal = Float64Array.from([0, Math.SQRT1_2, 1, Math.SQRT1_2,
        0, -Math.SQRT1_2, -1, -Math.SQRT1_2]);
    const jobs = Array.from({ length: 4 }, () => pool.runTask({ kind: 'fft',
        values: signal, removeDc: false, windowType: 'rectangular' }));
    const results = await Promise.all(jobs);
    assert.ok(pool.peakWorkers <= 2, 'FFT must respect the existing two-core reserve');
    assert.deepEqual([...signal], [0, Math.SQRT1_2, 1, Math.SQRT1_2,
        0, -Math.SQRT1_2, -1, -Math.SQRT1_2]);
    for (const result of results) {
        assert.equal(result.fftSize, 8);
        assert.equal(result.dominantBin, 1);
        assert.ok(Math.abs(result.mags[1] - 1) < 1e-12);
        assert.ok(Math.abs(result.phases[1] + 90) < 1e-10);
    }
});

test('FFT worker fallback remains asynchronous on systems without spare worker cores', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2 });
    t.after(() => pool.dispose());
    let settled = false;
    const result = pool.runTask({ kind: 'fft', values: Float64Array.from([1, 1, 1, 1]),
        removeDc: true, windowType: 'rectangular' }).then(value => { settled = true; return value; });
    assert.equal(settled, false);
    assert.equal((await result).mags[0], 0);
    assert.equal(pool.workerCount, 0);
});

test('trajectory worker preserves paired vertices, marker identity, timestamps and hard gaps', async t => {
    const { FrameBuffer } = require('../frameBuffer');
    const { trajectory } = require('../analysisPlot');
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const x = Float64Array.from({ length: 1024 }, (_, i) => i % 137 ? Math.sin(i / 7) : NaN);
    const y = Float64Array.from(x, (value, i) => value * Math.cos(i / 7));
    const frames = new FrameBuffer(2, 1050);
    frames.appendAudio([x, y], 123, 1 / 48, 0);
    const pairs = [{ x: 0, y: 1, color: '#ff0000' }, { x: 0, y: 0, color: '#00ff00' }];
    const first = 2, last = 1022, budget = 200, viewport = [-1, 1, -1, 1], aspect = .3;
    const expected = pairs.map(pair => trajectory(frames, pair, first, last, null, budget, viewport, aspect));
    const actual = await pool.runTask({ kind: 'trajectory', pairs, budget, viewport, aspect,
        columns: [[0, x.subarray(first, last)], [1, y.subarray(first, last)]],
        times: Float64Array.from({ length: last - first }, (_, i) => frames.timestampAt(first + i)) });
    assert.deepEqual(actual, expected);
});

test('pair spectrum jobs preserve shared sample views and compute signed phase across separate runs', async t => {
    const { HistoryWorkerPool } = loadPool();
    const x = Float64Array.from({ length: 25 }, (_, i) => [101, 100, 99, 100][i % 4]);
    const y = Float64Array.from({ length: 25 }, (_, i) => [20, 19.5, 20, 20.5][i % 4]);
    const segments = [{ x: x.subarray(0, 12), y: y.subarray(0, 12) },
        { x: x.subarray(13), y: y.subarray(13) }];
    const task = { kind: 'pairSpectrum', segments,
        options: { fftSize: 8, fftWindow: 'rectangular', fftRemoveDc: true, fftOverlap: 50, gainUnit: 'ratio' } };
    const before = [x.slice(), y.slice()];
    for (const [hardwareConcurrency, crash] of [[2, false], [3, false], [3, true]]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency, workerFactory: nodeWorkerFactory({ crash }) });
        t.after(() => pool.dispose());
        const result = await pool.runTask(task);
        assert.equal(pool.peakWorkers, hardwareConcurrency - 2);
        assert.equal(pool.workerCount, crash ? 0 : hardwareConcurrency - 2);
        assert.equal(result.blocks, 4);
        assert.deepEqual([result.xDominantBin, result.yDominantBin], [2, 2]);
        assert.ok(result.phase instanceof Float64Array && result.coherence instanceof Float64Array);
        assert.ok(Math.abs(result.phase[2] - Math.PI / 2) < 1e-12);
        assert.ok(result.coherence[2] > 1 - 1e-12 && result.coherence[2] <= 1);
        assert.ok(Number.isNaN(result.coherence[0]));
        assert.ok(result.gain instanceof Float64Array && Math.abs(result.gain[2] - .5) < 1e-12);
        const db10 = await pool.runTask({ ...task, options: { ...task.options, gainUnit: 'db10' } });
        assert.ok(Math.abs(db10.gain[2] + 3.010299956639812) < 1e-12);
        assert.deepEqual([x, y], before);
    }
});

test('matching plots share FFT snapshots while input, range, transforms and windows stay independent', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const source = { version: 1, channelCount: 1 };
    const options = { channel: 0, start: 0, end: 8, removeDc: false, windowType: 'rectangular', gain: 1, offset: 0 };
    let reads = 0;
    const read = () => { reads++; return Float64Array.from([1, 0, -1, 0, 1, 0, -1, 0]); };
    const first = pool.requestFft(source, options, read);
    assert.equal(pool.requestFft(source, { ...options }, read), first, 'amplitude and phase views subscribe to one computation');
    const result = await first;
    assert.equal(result.dominantBin, 2);
    assert.equal(pool.requestFft(source, options, read), first, 'unchanged hover redraws reuse the completed spectrum');
    assert.equal(reads, 1, 'sharing must happen before copying the input samples');
    const variants = [
        { ...options, start: 1 }, { ...options, end: 7 }, { ...options, removeDc: true },
        { ...options, windowType: 'hann' }, { ...options, gain: -1 }, { ...options, offset: 2 }
    ];
    const other = pool.requestFft({ version: 1, channelCount: 1 }, options, read);
    source.version++;
    const next = pool.requestFft(source, options, read);
    assert.notEqual(next, first, 'new samples cannot reuse a previous snapshot');
    const jobs = variants.map(value => pool.requestFft(source, value, read));
    assert.ok(jobs.every(job => job !== next));
    await Promise.all([other, next, ...jobs]);
    assert.equal(reads, 9);
    const invalid = { ...options, windowType: 'invalid' };
    const failed = pool.requestFft(source, invalid, read);
    await assert.rejects(failed, /窗函数/);
    const retried = pool.requestFft(source, invalid, read);
    assert.notEqual(retried, failed, 'a failed shared task cannot poison later requests');
    await assert.rejects(retried, /窗函数/);
});

test('FFT workers prepare shared logarithmic magnitudes and unwrapped phase with identical fallback values', async t => {
    const { HistoryWorkerPool } = loadPool();
    const { unwrapPhaseDegrees } = require('../systemResponse');
    for (const hardwareConcurrency of [2, 4]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency, workerFactory: nodeWorkerFactory() });
        t.after(() => pool.dispose());
        for (const values of [new Float64Array(32),
            Float64Array.from({ length: 32 }, (_, i) => Math.sin(i * 0.73) + Math.cos(i * 1.2))]) {
            const result = await pool.runTask({ kind: 'fft', values, windowType: 'hann', removeDc: true });
            assert.ok(result.logMags instanceof Float64Array);
            assert.ok(result.unwrappedPhases instanceof Float64Array);
            assert.deepEqual([...result.logMags], [...result.mags].map(value => value > 0 ? Math.log10(value) : NaN));
            assert.deepEqual([...result.unwrappedPhases], unwrapPhaseDegrees(result.phases));
        }
    }
});

test('workspace V2 FFT keeps the source snapshot, windows, gap values and phase conventions', async t => {
    const { HistoryWorkerPool } = loadPool();
    const fftModule = pathToFileURL(path.resolve(__dirname, '../v2/dsp/fft.mjs')).href;
    const workspace = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory(), fftModule });
    const legacy = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => { workspace.dispose(); legacy.dispose(); });
    const values = Float64Array.from({ length: 5187 }, (_, i) =>
        i % 131 === 0 ? NaN : 11 + Math.sin(i * .173) - .8 * Math.cos(i * .41) + .03 * Math.sin(i*i*.1));
    const source = { channelCount: 1, version: 1 };
    for (const windowType of ['rectangular', 'hann', 'hamming', 'blackman', 'flatTop']) {
        for (const removeDc of [false, true]) {
            const options = { channel: 0, start: 0, end: values.length, windowType, removeDc };
            const latest = workspace.requestFft(source, options, () => values);
            assert.equal(workspace.requestFft(source, options, () => assert.fail('the same controls must share a snapshot')), latest);
            const expected = await legacy.requestFft(source, options, () => values);
            const actual = await latest;
            assert.equal(actual.fftBackend, 'v2');
            assert.deepEqual([actual.dominantBin, actual.fftSize], [expected.dominantBin, expected.fftSize]);
            for (let i = 0; i < actual.mags.length; i++) {
                assert.ok(Math.abs(actual.mags[i] - expected.mags[i]) < 1e-10);
                assert.equal(Number.isFinite(actual.phases[i]), Number.isFinite(expected.phases[i]));
                if (Number.isFinite(expected.phases[i]))
                    assert.ok(Math.abs(actual.unwrappedPhases[i] - expected.unwrappedPhases[i]) < 1e-5);
            }
        }
    }
    assert.equal(values.length, 5187);
    assert.ok(Number.isNaN(values[131]));
    const impulse = new Float64Array(4096);
    impulse[3] = 1;
    const task = { kind: 'fft', values: impulse, windowType: 'rectangular' };
    const expected = await legacy.runTask(task);
    const actual = await workspace.runTask(task);
    assert.equal(actual.dominantBin, expected.dominantBin, 'a tied spectrum keeps the existing dominant-bin choice');
});

test('workspace V2 expands sparse synchronized FFT samples in the worker with the same gaps and calibration', async t => {
    const { WorkspaceChannelCapture, expandWorkspaceFftSamples } = require('../workspaceChannels');
    const { HistoryWorkerPool } = loadPool();
    const fftModule = pathToFileURL(path.resolve(__dirname, '../v2/dsp/fft.mjs')).href;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory(), fftModule });
    t.after(() => pool.dispose());
    const capture = new WorkspaceChannelCapture({ sampleRate: 48000, holdMs: 2, waitMs: 1, methods: { primary: 'spline' },
        mappings: [{ sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'Signal', color: '#123456' }] }, 20000);
    capture.ingest(Array.from({ length: 500 }, (_, i) => {
        const time = i + +(i >= 280) * 18;
        return { time, values: [[0, Math.sin(i / 10)]], origin: { breakBefore: i === 280 } };
    }));
    const frames = capture.numericSource.frames, start = 100, end = frames.length - 2;
    const expected = frames.copyChannel(0, start, end);
    const snapshot = frames.fftSnapshot(0, start, end);
    assert.ok(snapshot);
    assert.ok(expected.some(Number.isFinite) && expected.some(Number.isNaN));
    assert.deepEqual(expandWorkspaceFftSamples(snapshot), expected);
    const gain = -1.5, offset = 0.25;
    const windowType = 'hann', removeDc = true;
    const spectrum = await pool.runTask({ kind: 'fft', values: expected.map(value => value * gain + offset), windowType, removeDc });
    const sparseSpectrum = await pool.requestFft(frames, { channel: 0, start, end, gain, offset, transform: true, windowType, removeDc },
        () => assert.fail('sparse FFT input should be expanded off the main thread'));
    assert.equal(sparseSpectrum.fftBackend, 'v2');
    assert.deepEqual(sparseSpectrum, spectrum);
});

test('workspace FFT falls back when its module cannot load', async t => {
    const { HistoryWorkerPool } = loadPool();
    const fftModule = pathToFileURL(path.resolve(__dirname, '../v2/dsp/missing-fft.mjs')).href;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory(), fftModule });
    t.after(() => pool.dispose());
    const values = Float64Array.from({ length: 4096 }, (_, i) => Math.sin(i*Math.PI/8));
    const result = await pool.runTask({ kind: 'fft', values, windowType: 'hann' });
    assert.equal(result.fftBackend, undefined);
    assert.equal(result.dominantBin, 256);
    assert.ok(Math.abs(result.mags[256] - 1) < 1e-6);
});

test('Hex assembly uses the worker budget and preserves every original input byte', async t => {
    const { HistoryWorkerPool } = loadPool();
    const gate = new SharedArrayBuffer(4), started = deferred(), threads = new Set();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 5,
        workerFactory: nodeWorkerFactory({ gate, onStart({ threadId }) {
            threads.add(threadId);
            if (threads.size === 3) started.resolve();
        } }) });
    t.after(() => { Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0); pool.dispose(); });
    const parts = [Uint8Array.of(0, 255), Uint8Array.of(65), new Uint8Array(0), Uint8Array.of(10, 13)];
    const tasks = Promise.all(Array.from({ length: 5 }, () => pool.runTask({ kind: 'hex-assemble',
        bytes: new Uint8Array(0), parts })));
    tasks.catch(() => {});
    await started.promise;
    assert.equal(pool.workerCount, 3);
    Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0);
    const results = await tasks;
    assert.ok(results.every(bytes => bytes instanceof Uint8Array));
    assert.deepEqual(results.map(bytes => [...bytes]), Array.from({ length: 5 }, () => [0, 255, 65, 10, 13]));
    assert.deepEqual(parts.map(bytes => [...bytes]), [[0, 255], [65], [], [10, 13]]);
});

test('parallel Hex replay preserves idle boundaries, capacity, timestamps and live pending bytes', async t => {
    const { CaptureHistory, replayCaptureHistory } = require('../captureHistory');
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 5, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const capture = new CaptureHistory();
    for (let i = 0; i < 12; i++) {
        capture.append(Uint8Array.of(i, 255), { arrival: i * 20, timestamp: 1000 + i, order: i * 2 + 1 });
        capture.append(Uint8Array.of(65), { arrival: i * 20 + 2, timestamp: 2000 + i, order: i * 2 + 2 });
        if (i === 5) capture.markBoundary();
    }
    let dispatched = 0;
    const result = await replayCaptureHistory(capture, { captureMode: 'hex', idleGapSeconds: 0.01 }, 5, {
        maxDecodeFrames: 1, maxPendingDecodes: 3, flushPending: false,
        assembleRawBatch(records) {
            dispatched++;
            return pool.runTask({ kind: 'hex-assemble', bytes: new Uint8Array(0), parts: records.flatMap(record => record.parts) });
        }
    });
    assert.ok(dispatched >= 11, 'closed Hex frames must actually be processed in workers');
    assert.equal(pool.peakWorkers, 3);
    assert.equal(result.frameCount, 11);
    assert.equal(result.pendingBytes, 3);
    assert.equal(result.frames.length, 5);
    for (let i = 0; i < 5; i++) {
        assert.deepEqual([...result.frames.rawBytesAt(i)], [i + 6, 255, 65]);
        assert.equal(result.frames.timestampAt(i), 1006 + i);
        assert.equal(result.frames.orderAt(i), (i + 6) * 2 + 1);
        assert.equal(result.frames.rawByteOffsetAt(i), (i + 6) * 3);
    }
    assert.equal(result.parser.onFrameParts, null, 'the live parser must not retain historical batch callbacks');
    result.parser.appendData(Uint8Array.of(66), { arrival: 225, timestamp: 4000, byteOffset: 36, order: 30 });
    result.parser.flushPending();
    assert.deepEqual([...result.frames.rawBytesAt(4)], [11, 255, 65, 66]);
    assert.equal(result.frames.timestampAt(4), 1011);
    assert.equal(capture.byteLength, 36);
});

test('Hex replay handles pause boundaries, asynchronous fallback and pause during queued assembly', async t => {
    const { CaptureHistory, replayCaptureHistory } = require('../captureHistory');
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2, sliceBytes: 1 });
    t.after(() => pool.dispose());
    const capture = new CaptureHistory();
    capture.append(Uint8Array.of(1, 2), { arrival: 0, timestamp: 1000, order: 1 });
    capture.markBoundary();
    capture.append(Uint8Array.of(3, 4), { arrival: 1, timestamp: 1001, order: 2 });
    capture.append(Uint8Array.of(5), { arrival: 21, timestamp: 1002, order: 3 });
    let paused = false, jobs = 0;
    const result = await replayCaptureHistory(capture, { captureMode: 'hex', idleGapSeconds: 0.01 }, 10, {
        maxDecodeFrames: 1, flushPending: () => paused,
        async assembleRawBatch(records) {
            jobs++;
            const bytes = await pool.runTask({ kind: 'hex-assemble', bytes: new Uint8Array(0), parts: records.flatMap(record => record.parts) });
            paused = true;
            return bytes;
        }
    });
    assert.equal(jobs, 3);
    assert.deepEqual(Array.from({ length: result.frames.length }, (_, i) => [...result.frames.rawBytesAt(i)]), [[1, 2], [3, 4], [5]]);
    assert.equal(result.frames.streamEndedAt(0), true);
    assert.equal(result.frames.streamEndedAt(1), false);
    assert.equal(result.frames.streamEndedAt(2), true);
    assert.equal(result.pendingBytes, 0);
});

test('Hex worker failure falls back asynchronously without losing a long frame or detached source views', async t => {
    const { CaptureHistory, replayCaptureHistory } = require('../captureHistory');
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4, sliceBytes: 4096,
        workerFactory: nodeWorkerFactory({ crash: true }) });
    t.after(() => pool.dispose());
    const capture = new CaptureHistory();
    const bytes = Uint8Array.from({ length: 150000 }, (_, i) => i % 251);
    capture.append(bytes, { arrival: 0, timestamp: 1000, order: 1 });
    const result = await replayCaptureHistory(capture, { captureMode: 'hex', idleGapSeconds: 0.01,
        maxRawFrameBytes: bytes.length + 1 }, 5, {
        assembleRawBatch: records => pool.runTask({ kind: 'hex-assemble', bytes: new Uint8Array(0),
            parts: records.flatMap(record => record.parts) })
    });
    assert.equal(result.frameCount, 1);
    assert.deepEqual(result.frames.rawBytesAt(0), bytes);
    assert.deepEqual(capture.snapshot()[0].bytes, bytes);
    assert.equal(result.frames.streamEndedAt(0), true);
    assert.equal(pool.available, false);
    assert.equal(result.parser.onFrameParts, null);
});

test('cancellation during Hex assembly never commits queued bytes or leaves a deferred live parser', async t => {
    const { CaptureHistory, replayCaptureHistory } = require('../captureHistory');
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2, sliceBytes: 1 });
    t.after(() => pool.dispose());
    const capture = new CaptureHistory();
    capture.append(Uint8Array.of(1, 2), { arrival: 0 });
    capture.append(Uint8Array.of(3), { arrival: 20 });
    let cancelled = false;
    const result = await replayCaptureHistory(capture, { captureMode: 'hex', idleGapSeconds: 0.01 }, 5, {
        maxDecodeFrames: 1, isCancelled: () => cancelled,
        async assembleRawBatch(records) {
            const bytes = await pool.runTask({ kind: 'hex-assemble', bytes: new Uint8Array(0),
                parts: records.flatMap(record => record.parts) });
            cancelled = true;
            return bytes;
        }
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.frames.length, 0);
    assert.equal(result.parser.onFrameParts, null);
    assert.equal(capture.byteLength, 3);
});

test('history worker budget reserves two logical cores and creates workers only when needed', () => {
    const { HistoryWorkerPool } = loadPool();
    for (const [hardwareConcurrency, expected] of [
        [0, 0], [1, 0], [2, 0], [3, 1], [8, 6], [32, 30], [2.9, 0],
        [undefined, 0], [NaN, 0], [Infinity, 0], [-1, 0]
    ]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency,
            workerFactory() { throw new Error('workers must stay lazy'); } });
        assert.equal(pool.maxWorkers, expected);
        assert.equal(pool.available, expected > 0);
        assert.equal(pool.workerCount, 0);
        pool.dispose();
    }
    const unavailable = new HistoryWorkerPool({ hardwareConcurrency: 8, WorkerClass: null });
    assert.equal(unavailable.available, false);
    unavailable.dispose();
});

test('local text tasks count every encoding and preserve partial character state', async () => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2 });
    try {
        const fixtures = [
            ['utf-8', [0xf0, 0x9f, 0x98, 0x80, 0, 0xff, 13, 10, 9], 6, 2],
            ['ascii', [65, 255, 9], 3, 1], ['gbk', [0xd6, 0xd0], 1, 0],
            ['gb18030', [0x94, 0x39, 0xfc, 0x36], 1, 0], ['big5', [0xa4, 0xa4], 1, 0],
            ['utf-16le', [0x3d, 0xd8, 0, 0xde], 1, 0],
            ['utf-16be', [0xd8, 0x3d, 0xde, 0], 1, 0], ['shift_jis', [0x82, 0xa0], 1, 0],
            ['windows-1252', [0x80, 0x81, 0x7f], 3, 2]
        ];
        for (const [encoding, bytes, total, failed] of fixtures) {
            const result = await pool.runTask({ kind: 'text-count', bytes: Uint8Array.from(bytes),
                encoding, byteOffset: 0, pending: null, flush: true });
            assert.deepEqual(result, { total, failed, pending: [], orphanByte: false }, encoding);
        }
        const first = await pool.runTask({ kind: 'text-count', bytes: Uint8Array.of(0xe4, 0xb8),
            encoding: 'utf-8', byteOffset: 0, pending: null, flush: false });
        assert.deepEqual(first, { total: 0, failed: 0,
            pending: [{ value: 0xe4, frame: 0, byte: 0 }, { value: 0xb8, frame: 0, byte: 1 }],
            orphanByte: false });
        const second = await pool.runTask({ kind: 'text-count', bytes: Uint8Array.of(0xad, 0xe4),
            encoding: 'utf-8', byteOffset: 2, pending: first.pending, flush: true });
        assert.deepEqual(second, { total: 2, failed: 1, pending: [], orphanByte: false });
        assert.equal(first.pending.length, 2, 'restoring state must not consume caller-owned pending entries');
        const orphan = await pool.runTask({ kind: 'text-count', bytes: new Uint8Array(),
            encoding: 'utf-16le', byteOffset: 1, pending: null, flush: false });
        assert.equal(orphan.orphanByte, true);
        const aligned = await pool.runTask({ kind: 'text-count', bytes: Uint8Array.of(0, 1, 0, 66, 0),
            encoding: 'utf-16le', byteOffset: 1, pending: orphan.pending,
            orphanByte: orphan.orphanByte, flush: true });
        assert.deepEqual(aligned, { total: 3, failed: 2, pending: [], orphanByte: false });
    } finally { pool.dispose(); }
});

test('fallback yields between small slices and cancellation rejects active and queued jobs', async () => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 1, sliceBytes: 64 });
    let timerRan = false;
    const timer = setTimeout(() => { timerRan = true; }, 0);
    const result = await pool.runTask({ kind: 'text-count', encoding: 'ascii',
        bytes: new Uint8Array(1024).fill(65), flush: true });
    clearTimeout(timer);
    assert.equal(timerRan, true, 'fallback must yield to UI events before finishing a large job');
    assert.equal(result.total, 1024);
    pool.dispose();

    const scheduled = [];
    const cancelled = new HistoryWorkerPool({ hardwareConcurrency: 1,
        schedule(callback) { scheduled.push(callback); return callback; },
        cancelSchedule(callback) { scheduled.splice(scheduled.indexOf(callback), 1); } });
    const task = { kind: 'text-count', encoding: 'ascii', bytes: Uint8Array.of(65), flush: true };
    const active = cancelled.runTask(task);
    const queued = cancelled.runTask(task);
    const errors = Promise.all([assert.rejects(active, { name: 'AbortError' }),
        assert.rejects(queued, { name: 'AbortError' })]);
    assert.equal(scheduled.length, 1, 'only one fallback job should run at a time');
    cancelled.dispose();
    assert.equal(scheduled.length, 0, 'disposing the pool must release scheduled fallback work');
    for (const callback of scheduled) callback();
    await errors;
    await assert.rejects(cancelled.runTask(task), { name: 'AbortError' });
});

test('real workers run on separate threads within the core budget and return results in caller order', { timeout: 10000 }, async t => {
    const { HistoryWorkerPool } = loadPool();
    const gate = new SharedArrayBuffer(4);
    const started = deferred();
    const threadIds = new Set();
    let starts = 0;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 5,
        workerFactory: nodeWorkerFactory({ gate, onStart({ threadId }) {
            threadIds.add(threadId);
            if (++starts === 3) started.resolve();
        } }) });
    t.after(() => {
        Atomics.store(new Int32Array(gate), 0, 1);
        Atomics.notify(new Int32Array(gate), 0);
        pool.dispose();
    });
    const jobs = Array.from({ length: 7 }, (_, index) => pool.runTask({ kind: 'text-count',
        bytes: new Uint8Array(index + 1).fill(65), encoding: 'ascii', flush: true }));
    const completed = Promise.all(jobs);
    completed.catch(() => {});
    assert.equal(pool.workerCount, 3, 'jobs must be assigned to real workers, up to N minus two');
    await started.promise;
    assert.equal(threadIds.size, 3, 'three independent workers must execute concurrently');
    assert.equal(starts, 3, 'queued jobs must wait for a free worker');
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    const results = await completed;
    assert.deepEqual(results.map(result => result.total), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(pool.peakWorkers, 3);
    assert.equal(threadIds.size, 3);
});

test('worker text state matches decoded Unicode, malformed bytes, and pending positions', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const result = await pool.runTask({ kind: 'text-count',
        encoding: 'utf-8', bytes: Uint8Array.of(0xad, 0, 0xff, 0xf0, 0x9f), byteOffset: 2,
        pending: [{ value: 0xe4, frame: 17, byte: 9 }, { value: 0xb8, frame: 17, byte: 10 }],
        flush: false });
    assert.deepEqual(result, { total: 3, failed: 2,
        pending: [{ value: 0xf0, frame: 0, byte: 3 }, { value: 0x9f, frame: 0, byte: 4 }],
        orphanByte: false });
    assert.equal(pool.workerCount, 1, 'text decode must execute in the worker');
});

test('worker crashes preserve original input and drain work through one asynchronous fallback', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 4,
        workerFactory: nodeWorkerFactory({ crash: true }) });
    t.after(() => pool.dispose());
    const bytes = Uint8Array.of(65, 0xff, 66);
    const results = await Promise.all(Array.from({ length: 4 }, () => pool.runTask({ kind: 'text-count',
        bytes, encoding: 'ascii', flush: true })));
    assert.deepEqual([...bytes], [65, 255, 66], 'worker transfers must preserve the retained source bytes');
    assert.ok(results.every(result => result.total === 3 && result.failed === 1));
    assert.equal(pool.available, false);
    assert.equal(pool.workerCount, 0);
});

const NUMERIC_FIXTURES = [
    ['int8', 'setInt8', 1, [-128, 127, 0, -1], [-128, 127, 0, -1]],
    ['uint8', 'setUint8', 1, [0, 255, 1, 127], [0, 255, 1, 127]],
    ['int16', 'setInt16', 2, [-32768, 32767, -1, 256], [-32768, 32767, -1, 256]],
    ['uint16', 'setUint16', 2, [0, 65535, 1, 512], [0, 65535, 1, 512]],
    ['int32', 'setInt32', 4, [-2147483648, 2147483647, -1, 65536], [-2147483648, 2147483647, -1, 65536]],
    ['uint32', 'setUint32', 4, [0, 4294967295, 1, 65536], [0, 4294967295, 1, 65536]],
    ['int64', 'setBigInt64', 8, [-9007199254740992n, 9007199254740991n, -1n, 65536n],
        [-9007199254740992, 9007199254740991, -1, 65536]],
    ['uint64', 'setBigUint64', 8, [0n, 18446744073709551615n, 1n, 65536n],
        [0, 18446744073709552000, 1, 65536]],
    ['float32', 'setFloat32', 4, [-1.5, Infinity, NaN, -0], [-1.5, Infinity, NaN, -0]],
    ['float64', 'setFloat64', 8, [-Math.PI, Number.MIN_VALUE, -Infinity, -0],
        [-Math.PI, Number.MIN_VALUE, -Infinity, -0]]
];

function numericTask(fixture, littleEndian) {
    const [type, setter, width, values] = fixture;
    const frameLength = 3 + width * 2 + 2;
    const storage = new Uint8Array(5 + frameLength * 2 + 7).fill(0xab);
    const bytes = storage.subarray(5, 5 + frameLength * 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let index = 0; index < values.length; index++) {
        view[setter](Math.floor(index / 2) * frameLength + 3 + index % 2 * width, values[index], littleEndian);
    }
    return { kind: 'numeric', bytes, frameLength, headerLength: 3, type, littleEndian, channels: 2 };
}

test('numeric worker and fallback results decode all datatypes and endian orders in frame order', async t => {
    const { HistoryWorkerPool } = loadPool();
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 4 : 2, workerFactory });
        t.after(() => pool.dispose());
        const jobs = [];
        for (const fixture of NUMERIC_FIXTURES) for (const littleEndian of [false, true]) {
            const task = numericTask(fixture, littleEndian);
            const originalBytes = [...task.bytes];
            jobs.push(pool.runTask(task).then(result => {
                assert.ok(result instanceof Float64Array);
                assert.deepEqual([...result], fixture[4], `${fixture[0]} ${littleEndian}`);
                assert.deepEqual([...task.bytes], originalBytes, 'numeric input must retain its original bytes');
            }));
        }
        await Promise.all(jobs);
        if (workerFactory) assert.equal(pool.workerCount, 2);
    }
});

test('bad tasks reject cleanly while workers remain usable for later tasks', async t => {
    const { HistoryWorkerPool } = loadPool();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    await assert.rejects(pool.runTask({ kind: 'text-count', bytes: [65], encoding: 'ascii', flush: true }),
        { name: 'TypeError' });
    await assert.rejects(pool.runTask({ ...textPrepareTask(),
        before: [{ frame: 6, start: 0, bytes: [0xe4, 0xb8] }] }), { name: 'TypeError' });
    await assert.rejects(pool.runTask({ kind: 'unknown', bytes: Uint8Array.of(65) }), { name: 'RangeError' });
    await assert.rejects(pool.runTask({ ...numericTask(NUMERIC_FIXTURES[0], true), frameLength: 0 }),
        { name: 'RangeError' });
    const result = await pool.runTask({ kind: 'text-count', bytes: Uint8Array.of(65), encoding: 'ascii', flush: true });
    assert.equal(result.total, 1);
    assert.equal(pool.available, true);
    assert.equal(pool.workerCount, 1);
});

test('disposing the pool terminates blocked workers and rejects queued jobs', { timeout: 10000 }, async t => {
    const { HistoryWorkerPool } = loadPool();
    const gate = new SharedArrayBuffer(4);
    const started = deferred();
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3,
        workerFactory: nodeWorkerFactory({ gate, onStart() { started.resolve(); } }) });
    t.after(() => pool.dispose());
    const task = { kind: 'text-count', bytes: Uint8Array.of(65), encoding: 'ascii', flush: true };
    const active = pool.runTask(task), queued = pool.runTask(task);
    const errors = Promise.all([assert.rejects(active, { name: 'AbortError' }),
        assert.rejects(queued, { name: 'AbortError' })]);
    await started.promise;
    pool.dispose();
    await errors;
    assert.equal(pool.workerCount, 0);
    assert.equal(pool.available, false);
});

test('blocked Blob worker creation releases its URL and completes through fallback', async t => {
    const { HistoryWorkerPool } = loadPool();
    let workerURL;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 8, WorkerClass: class {
        constructor(url) { workerURL = url; throw new Error('Blob worker creation blocked'); }
    } });
    t.after(() => pool.dispose());
    assert.equal(pool.available, true);
    const bytes = Uint8Array.of(0xe4, 0xb8, 0xad, 0);
    const result = await pool.runTask({ kind: 'text-count', bytes, encoding: 'utf-8', flush: true });
    assert.deepEqual(result, { total: 2, failed: 1, pending: [], orphanByte: false });
    assert.match(workerURL, /^blob:/);
    assert.equal(resolveObjectURL(workerURL), undefined, 'a failed worker must not retain its Blob URL');
    assert.deepEqual([...bytes], [0xe4, 0xb8, 0xad, 0]);
    assert.equal(pool.available, false);
    assert.equal(pool.workerCount, 0);
});

test('a failed history module retries the original task on the classic worker', async t => {
    const { HistoryWorkerPool } = loadPool();
    const attempts = [];
    const moduleURL = 'https://localhost/v2/historyWorker.mjs';
    const fallback = nodeWorkerFactory();
    let failedWorker;
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, historyModule: moduleURL, WorkerClass: class {
        constructor(url, options) {
            attempts.push({ url, options });
            if (url !== moduleURL) {
                const ready = resolveObjectURL(url).text().then(fallback);
                return {
                    postMessage(data, transfer) {
                        ready.then(worker => {
                            worker.onmessage = this.onmessage;
                            worker.onerror = this.onerror;
                            worker.postMessage(data, transfer);
                        });
                    },
                    terminate() { return ready.then(worker => worker.terminate()); }
                };
            }
            failedWorker = this;
        }
        postMessage(task, transfer) {
            structuredClone(task, { transfer });
            queueMicrotask(() => this.onerror(new Error('Module import failed')));
        }
        terminate() { this.closed = true; }
    } });
    t.after(() => pool.dispose());
    const bytes = Uint8Array.of(65, 255, 66);
    const result = await pool.runTask({ kind: 'text-count', bytes, encoding: 'utf-8', flush: true });
    assert.deepEqual([...bytes], [65, 255, 66]);
    assert.equal(result.total, 3);
    assert.equal(result.failed, 1);
    assert.equal(pool.available, true);
    assert.deepEqual(attempts[0], { url: moduleURL, options: { type: 'module' } });
    assert.match(attempts[1].url, /^blob:/);
    assert.equal(failedWorker.closed, true);
});

function textPrepareTask() {
    return { kind: 'text-prepare', encoding: 'utf-8', frame: 7,
        bytes: Uint8Array.of(0xad, 65, 0xf0, 0x9f, 0x98, 0x80, 0, 66, 0xe4, 0xb8),
        byteOffset: 0, before: [{ frame: 6, bytes: Uint8Array.of(0xe4, 0xb8), start: 100 }],
        following: [{ frame: 8, bytes: Uint8Array.of(0xad, 67), start: 0 }],
        columns: 4, rawByteOffset: 123, nextOrders: [8.1, 9.1, undefined, undefined], streamEnded: false };
}

function textLayoutDependencies() {
    return { ...require('../textCodec'), ...require('../numericCodec'),
        TYPE_LENGTH: require('../dataParser').DataParser.TYPE_LENGTH,
        ...require('../monitorView').MonitorTextLayout };
}

test('text layout workers preserve cross-frame Unicode, wrapping, and compact source mappings', async t => {
    const { HistoryWorkerPool, createHistoryTaskProcessor } = loadPool();
    const task = textPrepareTask();
    const processor = createHistoryTaskProcessor(task, textLayoutDependencies());
    assert.equal(processor.step(Infinity), true);
    const expected = processor.result();
    assert.equal(expected.chunks.map(chunk => chunk.text).join(''), 'A\u{1f600}\uFFFDB\u4e2d');
    assert.deepEqual([...expected.layouts.get(4)], [0, 3]);
    assert.equal(expected.length, 5);
    assert.equal(expected.width, 3);
    assert.equal(expected.needsFollowing, true);
    assert.deepEqual(expected.initialPending, [
        { value: 0xe4, frame: 6, byte: 100 }, { value: 0xb8, frame: 6, byte: 101 }
    ]);
    assert.deepEqual([...expected.chunks[0].starts], [1, 2, 6, 7]);
    assert.deepEqual([...expected.chunks[0].ends], [2, 6, 7, 8]);
    assert.deepEqual([...expected.chunks[0].failed], [0, 0, 1, 0]);
    assert.deepEqual([...expected.chunks[1].starts], [8]);
    assert.deepEqual([...expected.chunks[1].ends], [1]);
    assert.deepEqual([...expected.chunks[1].crosses], [1]);
    assert.equal(expected.byteLength, 10);
    assert.equal(expected.byteOffset, 123);
    assert.deepEqual(expected.nextOrders, [8.1, 9.1, undefined, undefined]);
    assert.equal(Object.hasOwn(expected, 'initialLines'), false);
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const originals = [task.bytes, ...task.before.map(part => part.bytes), ...task.following.map(part => part.bytes)]
        .map(bytes => [...bytes]);
    const result = await pool.runTask(task);
    assert.deepEqual(result, expected);
    assert.equal(pool.workerCount, 1);
    assert.deepEqual([task.bytes, ...task.before.map(part => part.bytes), ...task.following.map(part => part.bytes)]
        .map(bytes => [...bytes]), originals, 'layout transfers must preserve all current and context bytes');
});

test('text preparation fallback yields and flushes forced stream ends before following bytes', async t => {
    const { HistoryWorkerPool, createHistoryTaskProcessor } = loadPool();
    const task = { ...textPrepareTask(), bytes: Uint8Array.of(65, 0xe4, 0xb8), before: [], streamEnded: true };
    const processor = createHistoryTaskProcessor(task, textLayoutDependencies());
    let slices = 0;
    while (!processor.step(1)) slices++;
    assert.ok(slices >= 2, 'small budgets must not decode the whole row in one main thread slice');
    const expected = processor.result();
    assert.equal(expected.chunks.map(chunk => chunk.text).join(''), 'A\uFFFD\uFFFD');
    assert.equal(expected.needsFollowing, true);
    assert.ok(expected.chunks.every(chunk => [...chunk.crosses].every(value => value === 0)));
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2, sliceBytes: 1 });
    t.after(() => pool.dispose());
    assert.deepEqual(await pool.runTask(task), expected);
});

test('text preparation bounds decoder allocations even when a worker processes the whole job', async t => {
    const { HistoryWorkerPool, createHistoryTaskProcessor } = loadPool();
    const task = { ...textPrepareTask(), bytes: new Uint8Array(5000).fill(65),
        encoding: 'ascii', before: [], following: [], columns: 13 };
    const processor = createHistoryTaskProcessor(task, textLayoutDependencies());
    processor.step(Infinity);
    const expected = processor.result();
    assert.deepEqual(expected.chunks.map(chunk => chunk.cells.length), [2048, 2048, 904]);
    assert.equal(expected.length, 5000);
    assert.equal(expected.layouts.get(13).length, 385);
    assert.equal(expected.layouts.get(13).at(-1), 4992);
    for (const workerFactory of [undefined, nodeWorkerFactory()]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency: workerFactory ? 3 : 2, workerFactory });
        t.after(() => pool.dispose());
        assert.deepEqual(await pool.runTask(task), expected);
    }
});

test('text layout workers keep UTF16 alignment at odd retained origins and supplementary characters across records', async t => {
    const { HistoryWorkerPool } = loadPool();
    const task = { ...textPrepareTask(), encoding: 'utf-16be', byteOffset: 1, rawByteOffset: 41,
        bytes: Uint8Array.of(0x2d, 0, 65, 0xd8, 0x3d), before: [],
        following: [{ frame: 8, start: 0, bytes: Uint8Array.of(0xde, 0) }] };
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 3, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const result = await pool.runTask(task);
    assert.equal(result.chunks.map(chunk => chunk.text).join(''), '\uFFFDA\u{1f600}');
    assert.equal(result.length, 3);
    assert.equal(result.width, 4);
    assert.deepEqual(result.chunks.flatMap(chunk => [...chunk.starts]), [0, 1, 3]);
    assert.deepEqual(result.chunks.flatMap(chunk => [...chunk.ends]), [1, 3, 2]);
    assert.deepEqual(result.chunks.flatMap(chunk => [...chunk.crosses]), [0, 0, 1]);
    assert.deepEqual(result.chunks.flatMap(chunk => [...chunk.failed]), [1, 0, 0]);
    assert.equal(result.byteOffset, 41);
});

function protocolTask() {
    const { Protocol } = require('../protocolEngine');
    const { RoboMasterProtocol } = require('../robomasterProtocol');
    return { kind: 'protocol-decode', schema: RoboMasterProtocol.schema, records: [
        { bytes: Protocol.encode(RoboMasterProtocol.compiled, 'rm2026.0001', {
            game_type_progress: 0x41, stage_remain_time: 300, SyncTimeStamp: '9007199254740993' }) },
        Protocol.encode(RoboMasterProtocol.compiled, 'rm2026.0308', { sender_id: 1, receiver_id: 0x101, user_data: '测试中文' }),
        { bytes: Protocol.encode(RoboMasterProtocol.compiled, 'rm2026.0301.0101', { sender_id: 1, receiver_id: 0x101 }) }
    ] };
}

test('protocol batches preserve BigInt, bit spans, order and source bytes in worker and sliced fallback', async t => {
    const { HistoryWorkerPool } = loadPool(), { Protocol } = require('../protocolEngine');
    const task = protocolTask(), bytes = task.records.map(record => record.bytes || record);
    const expected = bytes.map(raw => Protocol.decode(raw, Protocol.compile(task.schema)));
    for (const hardwareConcurrency of [2, 4]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency, workerFactory: nodeWorkerFactory(), sliceBytes: 1 });
        t.after(() => pool.dispose());
        const result = await pool.runTask(task);
        assert.deepEqual(result, expected);
        assert.equal(result[0].fields.SyncTimeStamp, 9007199254740993n);
        assert.equal(result[1].fields.user_data, '测试中文');
        assert.equal(result[2].flatFields.find(field => field.path.endsWith('.config1.layer')).bitLength, 4);
        assert.deepEqual(task.records.map(record => [...(record.bytes || record)]), bytes.map(raw => [...raw]));
    }
});

test('protocol decode tasks share the existing reserved-core pool with FFT jobs', async t => {
    const { HistoryWorkerPool } = loadPool(), pool = new HistoryWorkerPool({ hardwareConcurrency: 4, workerFactory: nodeWorkerFactory() });
    t.after(() => pool.dispose());
    const jobs = Array.from({ length: 8 }, (_, index) => pool.runTask(index % 2 ? protocolTask()
        : { kind: 'fft', values: Float64Array.of(1, 0, -1, 0), windowType: 'rectangular' }));
    const results = await Promise.all(jobs);
    assert.ok(pool.peakWorkers <= 2);
    assert.equal(results.filter(Array.isArray).length, 4);
});

test('protocol processors yield between frames and reject oversized or malformed batches before dispatch', async t => {
    const { HistoryWorkerPool, createHistoryTaskProcessor } = loadPool(), { Protocol } = require('../protocolEngine');
    const task = protocolTask(), processor = createHistoryTaskProcessor(task, { Protocol });
    assert.equal(processor.step(1), false); assert.equal(processor.step(1), false); assert.equal(processor.step(1), true);
    const pool = new HistoryWorkerPool({ hardwareConcurrency: 2 }); t.after(() => pool.dispose());
    await assert.rejects(pool.runTask({ ...task, records: Array(257).fill(task.records[0]) }), /256|batch|批/i);
    await assert.rejects(pool.runTask({ ...task, records: [new Uint8Array(4194305)] }), /batch|large|limit|批/i);
    await assert.rejects(pool.runTask({ ...task, records: [[1, 2, 3]] }), /Uint8Array|bytes/i);
    await assert.rejects(pool.runTask({ ...task, schema: null }), /schema|协议/i);
});

test('generated classic workers embed trusted protocol code without imports or user expressions', () => {
    const { buildHistoryWorkerSource } = loadPool();
    const source = buildHistoryWorkerSource();
    assert.match(source, /createProtocolEngine/);
    assert.doesNotMatch(source, /importScripts\s*\(|\beval\s*\(|new Function\s*\(/);
    assert.doesNotMatch(source, /RoboMaster 2026|rm2026\.0001/);
});

test('protocol output budgets reject expanding batches and oversized records with recoverable error codes', async t => {
    const { HistoryWorkerPool } = loadPool();
    for (const hardwareConcurrency of [2, 4]) {
        const pool = new HistoryWorkerPool({ hardwareConcurrency, workerFactory: nodeWorkerFactory() });
        t.after(() => pool.dispose());
        await assert.rejects(pool.runTask({ ...protocolTask(), maxDecodedFields: 15 }), error => error.code === 'protocol-batch-limit');
        await assert.rejects(pool.runTask({ ...protocolTask(), maxDecodedFields: 5 }), error => error.code === 'protocol-record-limit');
        await assert.rejects(pool.runTask({ ...protocolTask(), maxDecodedFields: 0 }), /field|limit|budget/i);
        assert.equal((await pool.runTask(protocolTask())).length, 3);
    }
});
