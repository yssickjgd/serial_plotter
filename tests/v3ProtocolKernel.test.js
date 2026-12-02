const test = require('node:test');
const assert = require('node:assert/strict');
const { createProtocolStreams, runProtocol } = require('../backend/protocol_kernel.cjs');
const { structuredProtocolChunksInBackend } = require('../protocolRecords');

const schema = { id: 'variable-frame', schemaVersion: 3, messages: [{
    id: 'frame', byteLength: 0, lengthFrom: 'size + 2', fields: [
        { id: 'magic', name: 'magic', type: 'fixed', byteLength: 1, bytes: [170], framingRole: 'sync' },
        { id: 'size', name: 'size', type: 'uint8', byteLength: 1 },
        { id: 'data', name: 'data', type: 'bytes', byteLength: 0, lengthFrom: 'size' }
    ]
}] };

test('backend historical jobs decode dynamic boundaries and find matching structured fields', () => {
    const bytes = Uint8Array.of(170, 2, 254, 255);
    const [record] = runProtocol({ kind: 'protocol-decode', schema, records: [bytes] });
    assert.equal(record.valid, true);
    assert.deepEqual(record.fields.data, Uint8Array.of(254, 255));
    const task = { kind: 'monitor-search', schema, records: [{ bytes }], orders: Float64Array.of(31),
        search: { kind: 'integer64', value: 2n, paths: ['size'] }, start: 11, firstOwned: 0, maxFields: 4096 };
    assert.deepEqual(runProtocol(task), [{ startFrame: 11, endFrame: 11, startOrder: 31, endOrder: 31,
        startByte: 1, endByte: 2, path: 'size', fieldId: 'size' }]);
});

test('backend live framing keeps first-byte provenance and flushes partial frames on actual arrival time', () => {
    const { run } = createProtocolStreams();
    const stream = 'source-1';
    const send = (kind, values = {}) => run({ kind: 'protocol-stream-' + kind, stream, ...values });
    assert.deepEqual(send('open', { schema, idleTimeoutMs: 5 }), { events: [], pending: 0, deadline: null });
    assert.deepEqual(send('push', { bytes: Uint8Array.of(170, 2),
        stamp: { byteOffset: 8, order: 30, timestamp: 100, arrival: 2 } }), { events: [], pending: 2, deadline: 7 });
    assert.deepEqual(send('flush', { arrival: 6, idleOnly: true }), { events: [], pending: 2, deadline: 7 });
    const completed = send('push', { bytes: Uint8Array.of(10, 11, 170),
        stamp: { byteOffset: 10, order: 31, timestamp: 103, arrival: 5 } });
    assert.equal(completed.pending, 1);
    assert.equal(completed.deadline, 10);
    const [frame] = completed.events;
    assert.deepEqual(frame.record.fields.data, Uint8Array.of(10, 11));
    assert.deepEqual(frame.metadata, { byteOffset: 8, endByte: 12, timestamp: 100, arrival: 2, order: 30 });
    const timeout = send('flush', { arrival: 10, idleOnly: true });
    assert.deepEqual(timeout.events.map(event => ({ reason: event.reason, offset: event.metadata.byteOffset })),
        [{ reason: 'timeout', offset: 12 }]);
    assert.equal(timeout.pending, 0);
    send('close');
    assert.throws(() => send('flush'), /stream/i);
});

test('backend replay batches preserve pause boundaries between distinct wire frames', () => {
    const { run } = createProtocolStreams();
    const stream = 'rebuild:1';
    run({ kind: 'protocol-stream-open', stream, schema, idleTimeoutMs: 5, deferDecode: true });
    const bytes = Uint8Array.of(170, 1, 9);
    const result = run({ kind: 'protocol-stream-batch', stream, chunks: [
        { bytes: bytes.subarray(0, 2), stamp: { byteOffset: 1, timestamp: 100, arrival: 2 }, boundary: { arrival: 7, timestamp: 108 } },
        { bytes, stamp: { byteOffset: 3, timestamp: 110, arrival: 9 } }
    ] });
    assert.equal(result.pending, 0);
    assert.deepEqual(result.events.map(({ boundary, reason, record, metadata }) =>
        boundary ?? { reason, deferred: record?.deferred, offset: metadata.byteOffset }),
    [{ reason: 'timeout', deferred: undefined, offset: 1 }, { arrival: 7, timestamp: 108 },
        { reason: undefined, deferred: true, offset: 3 }]);
});

test('structured backend export discovers the stable columns and preserves global source indices', async () => {
    const packets = Array.from({ length: 300 }, (_, index) => Uint8Array.of(170, 2, index & 255, 255));
    const frames = { length: packets.length, orderAt: index => 20 + index, rawBytesAt: index => packets[index],
        timestampAt: index => 1000 + index };
    const operations = [];
    const backend = { async runAnalysis(task) { operations.push([task.kind, task.start]); return runProtocol(task); } };
    const collected = [];
    for await (const chunk of structuredProtocolChunksInBackend(frames, schema, backend,
        { timestamps: true, fieldPaths: ['size', 'data'], successfulOnly: true })) collected.push(chunk);
    const lines = collected.join('').trimEnd().split('\r\n');
    assert.equal(lines[0], 'Index,Timestamp,MessageId,Message,Command,Status,Warnings,size,data');
    assert.equal(lines[1], '0,1970-01-01T00:00:01.000Z,frame,frame,,ok,,2,"[0,255]"');
    assert.equal(lines[300], '299,1970-01-01T00:00:01.299Z,frame,frame,,ok,,2,"[43,255]"');
    assert.deepEqual(operations, [['protocol-csv-export', 0], ['protocol-csv-export', 256],
        ['protocol-csv-export', 0], ['protocol-csv-export', 256]]);
});

test('an active backend searches structured fields when the browser has no workers available', async () => {
    const { searchHistoryInWorkers } = require('../monitorSearch');
    const bytes = Uint8Array.of(170, 2, 254, 255);
    const frames = { length: 1, orderAt: () => 17, rawBytesAt: () => bytes };
    const pool = { maxWorkers: 0, runTask: async task => runProtocol(task) };
    let timer;
    try {
        const matches = await Promise.race([
            searchHistoryInWorkers(pool, frames, { kind: 'integer64', query: '2', path: 'size', schema }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Backend search did not dispatch')), 150); })
        ]);
        assert.deepEqual(matches.map(({ startByte, endByte, path }) => [startByte, endByte, path]), [[1, 2, 'size']]);
    } finally { clearTimeout(timer); }
});

test('protocol synchronization sends incremental held samples and stateful formulas across separate jobs', async () => {
    const { runProtocolSync } = require('../backend/protocol_sync_kernel.cjs');
    const { SynchronizedFrames } = require('../engineFrames');
    const { applyWorkspaceDelta } = require('../workspaceProjection');
    const context = new Map(), frames = new SynchronizedFrames(1, 16);
    const workspace = { numericSource: { frames }, cursors: new Map(), onChange() {} };
    const submit = (operations, since) => runProtocolSync({ kind: 'protocol-sync', operation: 'collect', key: 'source', revision: 1,
        options: { channelCount: 1, capacity: 16, sampleRate: 1000, definitions: [{ number: 2, type: 'formula', expression: 'INT(CH00001)' }] },
        operations, since }, context);
    const first = await submit([{ type: 'ingest', timestamp: 1000, values: [[0, 3]], origin: { order: 5, timestamp: 1000, arrival: 12 } },
        { type: 'advance', timestamp: 1002 }]);
    applyWorkspaceDelta(workspace, first);
    assert.deepEqual([...frames.copyChannel(1)], [3, 6, 9]);
    assert.equal(frames.provenanceAt(0, 1).arrival, 12);
    const last = await submit([{ type: 'ingest', timestamp: 1003, values: [[0, 2]], origin: { order: 7 } },
        { type: 'advance', timestamp: 1005 }, { type: 'stop' }], first.cursor);
    assert.equal(last.reset, false);
    assert.deepEqual([...last.formulas[0].values], [11, 13, 15]);
    applyWorkspaceDelta(workspace, last);
    assert.deepEqual([...frames.copyChannel(1)], [3, 6, 9, 11, 13, 15]);
    assert.equal(frames.streamEndedAt(5), true);
    const [slice, native] = await runProtocolSync({ kind: 'protocol-sync', operation: 'wavelet-samples', key: 'source',
        token: last.cursor.token, ranges: [{ channel: 1, first: 0, end: 6, clipFirst: 0, clipEnd: 6 },
            { channel: 0, first: 0, end: 2, clipFirst: 0, clipEnd: 2, native: true }] }, context);
    assert.deepEqual([...slice.values], [3, 6, 9, 11, 13, 15]);
    assert.deepEqual([...native.values], [3, 2]);
});

test('a retried protocol batch cannot repeat an ingest after a lost reply', async () => {
    const { runProtocolSync } = require('../backend/protocol_sync_kernel.cjs');
    const context = new Map();
    const request = { kind: 'protocol-sync', operation: 'collect', key: 'source', revision: 1,
        options: { channelCount: 1, capacity: 16, sampleRate: 1000 },
        operations: [{ sequence: 1, type: 'ingest', timestamp: 1000, values: [[0, 3]], origin: { order: 5 } }] };
    await runProtocolSync(request, context);
    const replay = await runProtocolSync(request, context);
    assert.equal(replay.sourceValues.length, 2);
    assert.equal(replay.lastOperation, 1);
});

test('binding the protocol table preserves running formula state already computed in Web mode', async () => {
    const { runProtocolSync } = require('../backend/protocol_sync_kernel.cjs');
    const { SynchronizedFrames } = require('../engineFrames');
    const { ProtocolTableClient } = require('../workspaceProjection');
    const frames = new SynchronizedFrames(1, 16, { definitions: [{ number: 2, type: 'formula', expression: 'INT(CH1)' }] });
    frames.ingest(1000, [[0, 2]], { order: 1 });
    frames.advance(1002);
    const context = new Map(), backend = { state: 'bound', session: 'paired', supportsAnalysis: () => true,
        runAnalysis: task => runProtocolSync(task, context) };
    const source = { frames, parser: {} };
    const client = new ProtocolTableClient(source, { workerPool: { backend }, notifySourceChange() {} });
    client.enqueue({ type: 'ingest', timestamp: 1003, values: [[0, 3]], origin: { order: 2 } });
    await client.flush();
    assert.deepEqual([...frames.copyChannel(1)], [2, 4, 6, 9]);
});

test('global synchronization decodes and maps custom wire records only on the backend', async () => {
    const { Protocol } = require('../protocolEngine');
    const { runWorkspace } = require('../backend/workspace_kernel.cjs');
    const { WorkspaceSyncClient } = require('../workspaceProjection');
    const { WorkspaceChannelCapture } = require('../workspaceChannels');
    const { FrameBuffer } = require('../frameBuffer');
    const context = new Map(), frames = new FrameBuffer(1, 16);
    frames.setRawMode(true);
    frames.appendRaw(Uint8Array.of(170, 2, 9, 8), '', 1, 1000, { byteOffset: 0, endByte: 4 });
    frames.appendRaw(Uint8Array.of(170, 3, 7, 6, 5), '', 2, 1001, { byteOffset: 4, endByte: 9 });
    const engine = { mode: 'Self_Defined_Frame', recordsSource: { frames, generation: 1 }, globals: {},
        compiled: Protocol.compile(schema), syncSource: { frames: {} },
        protocolMappingKey: JSON.stringify([['frame', [{ messageId: 'frame', path: 'size', channel: 0 }]]]),
        decode: () => assert.fail('browser should not decode backend input') };
    const remote = new WorkspaceSyncClient({ state: 'bound', session: 'paired', supportsAnalysis: () => true,
        runAnalysis: task => runWorkspace(task, context) });
    const workspace = new WorkspaceChannelCapture({ sampleRate: 1000, waitMs: 0,
        mappings: [{ sourceId: 'primary', number: 1, channelId: 'protocol:size', name: 'Sample size', color: '#00ffee' }] }, 16);
    await remote.collect(workspace, [{ settings: { id: 'primary' }, capture: { epoch: 1, dataEngine: engine } }], 1005);
    assert.deepEqual([...workspace.numericSource.frames.copyChannel(0)], [2, 3]);
    assert.equal(workspace.numericSource.frames.provenanceAt(0, 1).byteOffset, 4);
});
