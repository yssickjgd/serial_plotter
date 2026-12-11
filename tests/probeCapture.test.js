const test = require('node:test');
const assert = require('node:assert/strict');
const { NodeCapture } = require('../backend/node_capture.cjs');
const { decodeProbeChannels, PythonSource } = require('../v3Backend.js');
const { FrameBuffer } = require('../frameBuffer.js');
const { exportFrameCsv, frameCsvChunksInWorkers, formatCsvExportRow } = require('../csvExport.js');
const { createHistoryTaskProcessor } = require('../historyWorkers.js');

test('capture delivery reports separate cutoffs for drained and queued sources', t => {
    let wall = 1000;
    t.mock.method(Date, 'now', () => wall);
    const capture = new NodeCapture();
    const serial = { stream: 'serial', key: 'serial', settings: { mode: 'serial' } };
    const probe = { stream: 'probe', key: 'probe', settings: { mode: 'probe' } };
    for (const source of [serial, probe]) capture.open(source);
    for (let i = 0; i < 140; i++) {
        wall = 1000 + i;
        capture.record(probe, { event: 'source', state: 'connected' });
        if (i < 2) capture.record(serial, { event: 'source', state: 'connected' });
    }
    wall = 1200;
    const replay = cursors => capture.replay(cursors, [serial, probe], { fairSources: true, feed: true }).header;
    const first = replay({ serial: 0, probe: 0 });
    assert.deepEqual(first.cursors, { serial: 2, probe: 126 });
    assert.deepEqual(first.deliveredThrough, { serial: 1200, probe: 1125 });
    assert.deepEqual(replay(first.cursors).deliveredThrough, { serial: 1200, probe: 1200 });
});

test('probe archive preserves precision, channel order and the acquisition clock', () => {
    let event;
    const capture = new NodeCapture({ publish: (header, payload) => { event = { header, payload }; } });
    const source = { stream: 'probe', key: 'primary', settings: { mode: 'probe' } };
    capture.open(source);
    capture.receiveProbe(source, {
        first: 10, count: 2, rate: 1000, channelCount: 2, clock: 'mcu',
        values: Float64Array.of(4294967295, 1.000000000003, 4294967294, 0.000000000004),
        timestamps: Float64Array.of(100.25, 101.251),
        deviceTicks: Float64Array.of(900, 1001)
    });
    const { header, payload } = event;
    assert.equal(header.clock, 'mcu');
    assert.equal(header.first, 10);
    const decoded = decodeProbeChannels(payload, header);
    assert.deepEqual([...decoded.deviceTicks], [900, 1001]);
    assert.deepEqual([...decoded.timestamps], [100.25, 101.251]);
    const frames = new FrameBuffer(2, 8);
    frames.appendAudio(decoded.channels, header.timestamp, 1, 0, decoded.timestamps);
    assert.equal(frames.timestampAt(1), 101.251);
    assert.deepEqual([...decoded.channels[0]], [4294967295, 4294967294]);
    const read = capture.read({ stream: 'probe', epoch: header.pcmEpoch, first: 10, end: 12, channel: 1 });
    assert.deepEqual([...read.values], [1.000000000003, 0.000000000004]);
});

test('snapshot reconnect discards duplicate MCU rows and keeps the previous history readable', () => {
    const events = [];
    const capture = new NodeCapture({ publish: header => events.push(header) });
    const source = { stream: 'probe', key: 'primary', settings: { mode: 'probe' } };
    const submit = (target, first, deviceFirst, values) => capture.receiveProbe(target, {
        first, count: values.length, rate: 1000, channelCount: 1, clock: 'mcu',
        values: Float64Array.from(values), timestamps: Float64Array.from(values),
        timing: { epoch: 1, deviceFirst, arrivedAt: 300 }
    });
    capture.open(source);
    submit(source, 0, 100, [100, 101]);
    const original = events.at(-1);
    capture.close(source, { retain: true });
    const reopened = { stream: source.stream, key: source.key, settings: source.settings,
        sequence: source.sequence, previousProbePosition: source.probePosition };
    capture.open(reopened);
    submit(reopened, 0, 100, [100, 101]);
    assert.equal(events.length, 1);
    submit(reopened, 2, 101, [101, 102, 103]);
    const resumed = events.at(-1);
    assert.equal(resumed.first, 2);
    assert.equal(resumed.count, 2);
    assert.equal(resumed.timing.deviceFirst, 102);
    assert.equal(resumed.discontinuity, true);
    assert.equal(resumed.pcmEpoch, original.pcmEpoch);
    assert.deepEqual([...capture.read({ stream: 'probe', epoch: original.pcmEpoch, first: 0, end: 4, channel: 0 }).values],
        [100, 101, 102, 103]);
});

test('probe CSV preserves hardware clock data and gap rows across resize and Worker export', async () => {
    const frames = new FrameBuffer(1, 8), channels = [{ name: 'imu' }];
    frames.appendAudio([Float64Array.of(10, 11)], 100, 1, 0, Float64Array.of(100, 101.125), {
        first: 8, clock: 'mcu', deviceTicks: Float64Array.of(1, 1126),
        timing: { deviceFirst: 14, tickHz: 1000000, arrivedAt: 104, epoch: 1 }
    });
    frames.appendAudio([Float64Array.of(NaN)], 102, 1, 2, undefined, { gap: true });
    frames.resize(50);
    const options = { probeSource: 'ST-Link' };
    const csv = exportFrameCsv(frames, channels, options);
    assert.equal(csv, 'Index,Source,ProbeSequence,DeviceSequence,Clock,SampleTimeMs,ArrivalTimeMs,DeviceTicks,TickHz,DeviceEpoch,Missing,imu\r\n' +
        '0,ST-Link,8,14,mcu,100,104,1,1000000,1,0,10\r\n' +
        '1,ST-Link,9,15,mcu,101.125,104,1126,1000000,1,0,11\r\n' +
        '2,ST-Link,,,,102,,,,,1,\r\n');
    const pool = { async *runOrderedTasks(tasks) {
        for (const task of tasks) {
            const processor = createHistoryTaskProcessor(task, { formatCsvExportRow });
            processor.step(Infinity);
            yield { task, result: processor.result() };
        }
    } };
    let text = '';
    for await (const chunk of frameCsvChunksInWorkers(frames, channels, pool, options)) text += chunk;
    assert.equal(text, csv);
});

test('forgetting old probe capture invalidates in-flight packets before backend acknowledgment', async () => {
    const source = new PythonSource({ sources: new Map(), state: 'bound', captureRetention: true, request: async () => {} }, 'probe');
    source.stream = 'old';
    source.connected = true;
    source.onAudio(() => assert.fail('received retired source'));
    const forgetting = source.forgetCapture();
    source.receive({ source: 'probe', stream: 'old', cursor: 3, event: 'source', state: 'connected' }, new Uint8Array(), true);
    source.receive({ source: 'probe', stream: 'old', cursor: 4, event: 'pcm', encoding: 'probe-f64' }, new Uint8Array(), true);
    await forgetting;
    assert.equal(source.connected, false);
    assert.equal(source.lastCursor, 0);
});
