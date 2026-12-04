const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NodeCapture } = require('../backend/node_capture.cjs');
const { transferableBuffers } = require('../backend/node_analysis.cjs');
const { runWorkspace } = require('../backend/workspace_kernel.cjs');
const { applyWorkspaceDelta } = require('../workspaceProjection');
const { WorkspaceChannelCapture } = require('../workspaceChannels');

function openCapture(t, settings = {}) {
    let header;
    const capture = new NodeCapture({ publish(value) { header = value; } });
    const source = { key: 'primary', stream: 'primary-stream', settings };
    capture.open(source);
    t.after(() => capture.dispose());
    return { capture, source, latest: () => header };
}

function lane(mode, captureRead, columns, rows) {
    const first = 10;
    return { id: 'primary', first, keepFrom: first, epoch: 7, mode, generation: 0,
        audio: mode === 'PCM_Audio', columns, markers: [], exact: [], captureRead,
        frames: Float64Array.from(Array.from({ length: rows }, (_, i) =>
            [i + 100, i + 1000, i * 4, (i + 1) * 4, 0]).flat()) };
}

async function collect(batch, settings) {
    const { delta } = await runWorkspace({ kind: 'workspace-sync', operation: 'collect',
        key: 'live', revision: 0, settings, capacity: 32, cutoff: 1010, sources: [batch] }, new Map());
    const workspace = new WorkspaceChannelCapture(settings, 32);
    applyWorkspaceDelta(workspace, delta);
    const frames = workspace.numericSource.frames;
    return { samples: [...frames.copyChannel(0)], rawEvents: [...frames.rawEvents(0)] };
}

const mapping = number => ({ sourceId: 'primary', number, channelId: 'array:' + number,
    name: 'CH00001', color: '#00ffee' });

test('Data_Array capture reads clipped packet spans with the same values and exact markers as inline input', async t => {
    const { capture, source, latest } = openCapture(t, { arrayFormat: { revision: 3, format: {
        header: [], footer: [], channels: 2, type: 'uint64', littleEndian: true
    } } });
    const start = 2n ** 53n;
    function send(offset) {
        const bytes = Buffer.alloc(32);
        for (let i = 0; i < 2; i++) {
            bytes.writeBigUInt64LE(start + BigInt(offset + i), i * 16);
            bytes.writeBigUInt64LE(BigInt(20 + offset + i), i * 16 + 8);
        }
        capture.receive(source, bytes);
    }
    send(0);
    const address = latest().array.waveletInput;
    send(2);
    const batch = lane('Data_Array', { ...address, first: 1, end: 4 }, [1, 0, 3], 3);
    batch.channelRecords = [{ id: 'array:1', number: 1, type: 'raw' }];
    batch.markers = [0];
    const metadata = [[100, 1000, 0, 16, 0], [101, 1000, 16, 32, 0], [102, 1000, 32, 48, 0]];
    batch.frames = Float64Array.from(metadata.flatMap(fields => [...fields, NaN]));
    batch.exact = metadata.map((_, i) => [i * 6 + 5, start + BigInt(i + 1)]);
    const prepared = capture.readWorkspaceBatch(batch, 3 * 3 * 8);
    assert.ok(prepared);
    assert.equal(prepared.captureSlices.reduce((total, slice) => total + slice.bytes.byteLength, 0), 72);
    const transferred = structuredClone(prepared, { transfer: transferableBuffers(prepared) });
    assert.deepEqual([...capture.read({ ...address, end: 4, channel: 1 }).values], [20, 21, 22, 23]);

    const { captureRead, ...inline } = batch;
    inline.frames = Float64Array.from(metadata.flatMap((fields, i) =>
        [...fields, 21 + i, Number(start + BigInt(i + 1)), NaN, NaN]));
    inline.exact = metadata.map((_, i) => [i * 9 + 8, start + BigInt(i + 1)]);
    const settings = { mappings: [mapping(2)], sampleRate: 1000, waitMs: 0,
        timebases: { primary: { mode: 'fixed', sampleRate: 1000, sequenceChannelId: 'array:1' } } };
    const result = await collect(transferred, settings);
    assert.deepEqual(result.samples, [21, 22, 23]);
    assert.deepEqual(result, await collect(inline, settings));
});

test('PCM capture reads preserve native width and an interior sample gap', async t => {
    const { capture, source, latest } = openCapture(t);
    capture.receivePcm(source, 31, 48000, 2, Float32Array.of(4, 8, 2, 3));
    const epoch = latest().pcmEpoch;
    capture.receivePcm(source, 34, 48000, 2, Float32Array.of(5, 7, 6, 9), { discontinuity: true });
    const reference = { stream: source.stream, epoch, first: 32, end: 36 };
    const batch = lane('PCM_Audio', reference, [1], 4);
    const prepared = capture.readWorkspaceBatch(batch, 16);
    assert.ok(prepared);
    assert.ok(prepared.captureSlices.every(slice => slice.width === 4));
    const bytes = prepared.captureSlices[0].bytes;
    const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.deepEqual([0, 4, 8, 12].map(offset => samples.getFloat32(offset, true)), [3, NaN, 7, 9]);

    const { captureRead, ...inline } = batch;
    inline.frames = Float64Array.from([3, NaN, 7, 9].flatMap((value, i) =>
        [...batch.frames.subarray(i * 5, i * 5 + 5), value]));
    const settings = { mappings: [mapping(2)], sampleRate: 1000, waitMs: 0 };
    const result = await collect(prepared, settings);
    assert.deepEqual(result, await collect(inline, settings));
});

test('workspace capture rejects clipped, stale, over-budget and malformed reads', t => {
    const { capture, source, latest } = openCapture(t);
    capture.configure(1048576, 2);
    capture.receivePcm(source, 10, 48000, 1, Float32Array.of(1, 2));
    const epoch = latest().pcmEpoch;
    capture.receivePcm(source, 12, 48000, 1, Float32Array.of(3, 4));
    const reference = { stream: source.stream, epoch, first: 12, end: 14 };
    const batch = lane('PCM_Audio', reference, [0], 2);
    assert.ok(capture.readWorkspaceBatch(batch, 8));
    assert.equal(capture.readWorkspaceBatch(batch, 7), null);
    for (const fields of [
        { captureRead: { ...reference, first: 12n } },
        { first: 10n },
        { id: 'serial-2' },
        { captureRead: { ...reference, first: 11, end: 13 } },
        { captureRead: { ...reference, first: 13, end: 15 } },
        { captureRead: { ...reference, epoch: epoch + 1 } },
        { captureRead: { ...reference, clipFirst: 13 } },
        { captureRead: { ...reference, stream: 'another-stream' } },
        { frames: batch.frames.subarray(1) },
        { columns: [0, 0] },
        { exact: [[0, 1n]] },
        { mode: 'Data_Array' }
    ]) {
        assert.equal(capture.readWorkspaceBatch({ ...batch, ...fields }), null);
    }
    capture.clear();
    assert.equal(capture.readWorkspaceBatch(batch), null);
});
