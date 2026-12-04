const test = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { createAnalysis } = require('../backend/node_analysis.cjs');

function createBackend(t, workers) {
    const analysis = createAnalysis({ workers });
    t.after(() => analysis.dispose());
    return analysis;
}

function workspaceCollect(points, interval = 1) {
    const laneIds = ['primary', 'serial-2'];
    const settings = {
        mappings: laneIds.map(sourceId => ({ sourceId, number: 1, channelId: 'array:1', name: sourceId, color: '#00ffee' })),
        sampleRate: 1000, holdMs: interval, waitMs: 0
    };
    const sources = laneIds.map((id, channel) => ({ id, first: 0, keepFrom: 0, epoch: 0,
        mode: 'Data_Array', generation: 0, columns: [0], markers: [],
        frames: Float64Array.from(Array.from({ length: points / interval + 1 }, (_, index) => [
            index + 1, 10000 + index * interval, index * 4, (index + 1) * 4, 0, (channel + 1) * (index % 2 ? -1 : 1)
        ]).flat()) }));
    return { kind: 'workspace-sync', operation: 'collect', key: 'live', revision: 1, settings, sources,
        capacity: points + 1, limit: points * 3 + 3, cutoff: 10000 + points };
}

test('two Node workers allow workspace collect to bypass queued wavelet analysis', async t => {
    const { run, getEngine } = createBackend(t, 2);
    const request = workspaceCollect(16);
    const [{ delta }] = await Promise.all([run(request), getEngine()]);
    const values = Float64Array.from({ length: 16384 }, (_, index) => Math.sin(index / 10));
    const wavelet = run({ kind: 'wavelet', basis: 'morlet', rate: 16384, values, frequencyRows: 256 });
    await Promise.resolve();
    const collect = run({ ...request, since: delta.cursor });
    const [first] = await Promise.all([Promise.race([wavelet.then(() => 'wavelet'), collect.then(() => 'collect')]), wavelet]);
    assert.equal(first, 'collect');
    assert.equal((await collect).delta.reset, false);
});

test('workspace FFT and Welch keep a snapshot after disposal and compute it outside the collect queue', async t => {
    const { run } = createBackend(t, 2);
    const workerIds = new Map(), postMessage = Worker.prototype.postMessage;
    t.mock.method(Worker.prototype, 'postMessage', function(message, ...rest) {
        const { kind, operation } = message.task;
        workerIds.set(operation ?? kind, this.threadId);
        return postMessage.call(this, message, ...rest);
    });
    const request = workspaceCollect(16384, 16);
    const { delta } = await run(request);
    const ranges = [0, 1].map(channel => ({ channel, start: 0, end: 16384 }));
    const workspaceRead = { key: request.key, token: delta.cursor.token, ranges };
    const fft = { kind: 'fft', windowType: 'rectangular', workspaceRead: { ...workspaceRead, ranges: ranges.slice(0, 1) } };
    const welch = { kind: 'pairSpectrum', workspaceRead, rate: 1000, options: { fftSize: 2048, fftOverlap: 50 } };
    const [spectrum, pair] = await Promise.all([run(fft), run(welch),
        run({ kind: 'workspace-sync', operation: 'dispose', key: request.key })]);
    assert.equal(spectrum.dominantBin, 512);
    assert.equal(pair.blocks, 15);
    assert.notEqual(workerIds.get('fft'), workerIds.get('collect'));
    assert.notEqual(workerIds.get('pairSpectrum'), workerIds.get('collect'));
    await assert.rejects(run(fft), { code: 'stale-workspace-window' });
});

test('wavelet history takes snapshots from workspace, computed and protocol owners in request order', async t => {
    const { run } = createBackend(t, 2);
    const request = workspaceCollect(16);
    const computed = { kind: 'workspace-sync', operation: 'computed', key: 'computed', revision: 1, first: 0,
        rawChannels: 1, capacity: 32, names: [], definitions: [],
        columns: [Float64Array.from({ length: 16 }, (_, index) => index % 2 ? -1 : 1)] };
    const protocol = { kind: 'protocol-sync', operation: 'collect', key: 'protocol', revision: 1,
        options: { channelCount: 1, capacity: 32, sampleRate: 1000 },
        operations: Array.from({ length: 16 }, (_, index) => ({ type: 'ingest', timestamp: 10000 + index,
            values: [[0, index % 2 ? -1 : 1]] })) };
    const [{ delta }, , protocolDelta] = await Promise.all([run(request), run(computed), run(protocol)]);
    const task = { basis: 'morlet', visibleLength: 16, rate: 16, frequencyRows: 3, timeStride: 2 };
    const blocks = [
        { key: request.key, token: delta.cursor.token },
        { key: computed.key, token: '1', computed: true },
        { key: protocol.key, token: protocolDelta.cursor.token, protocol: true }
    ].map(ref => ({ tile: ref.key, stable: true, task,
        workspaceRead: { ...ref, channel: 0, first: 0, end: 16, clipFirst: 0, clipEnd: 16 } }));
    const history = { kind: 'wavelet-history', blocks };
    const [tiles] = await Promise.all([run(history),
        run({ kind: 'workspace-sync', operation: 'dispose', key: request.key }),
        run({ kind: 'workspace-sync', operation: 'computed-dispose', key: computed.key }),
        run({ kind: 'protocol-sync', operation: 'dispose', key: protocol.key })]);
    assert.deepEqual(tiles.map(tile => tile.tile), ['live', 'computed', 'protocol']);
    assert.ok(tiles[0].result.magnitude.some(Number.isFinite));
    assert.deepEqual(tiles[0].result.magnitude, tiles[1].result.magnitude);
    assert.deepEqual(tiles[0].result.magnitude, tiles[2].result.magnitude);
    await assert.rejects(run(history), { code: 'wavelet-input-stale' });
});

test('a one-worker budget shares workspace reads and analysis on one thread', async t => {
    const { run } = createBackend(t, 1);
    const workerIds = new Set(), postMessage = Worker.prototype.postMessage;
    t.mock.method(Worker.prototype, 'postMessage', function(...args) {
        workerIds.add(this.threadId);
        return postMessage.apply(this, args);
    });
    const request = workspaceCollect(16);
    const { delta } = await run(request);
    const workspaceRead = { key: request.key, token: delta.cursor.token,
        channel: 0, first: 0, end: 16, clipFirst: 0, clipEnd: 16 };
    const wavelet = { kind: 'wavelet', basis: 'morlet', rate: 16, visibleLength: 16, frequencyRows: 3 };
    const [snapshot, direct] = await Promise.all([run({ ...wavelet, workspaceRead }),
        run({ ...wavelet, values: Float64Array.from({ length: 16 }, (_, index) => index % 2 ? -1 : 1) }),
        run({ kind: 'workspace-sync', operation: 'dispose', key: request.key })]);
    assert.deepEqual(snapshot.magnitude, direct.magnitude);
    assert.equal(workerIds.size, 1);
});

test('reset invalidates both halves of a pending workspace analysis', async t => {
    const { run, clear } = createBackend(t, 2);
    const request = workspaceCollect(16);
    const { delta } = await run(request);
    const pending = assert.rejects(run({ kind: 'wavelet', basis: 'morlet', rate: 16, frequencyRows: 3,
        workspaceRead: { key: request.key, token: delta.cursor.token, channel: 0, first: 0, end: 16, clipFirst: 0, clipEnd: 16 }
    }), { code: 'backend-kernel-reset' });
    await clear();
    await pending;
    await assert.rejects(run({ ...request, since: delta.cursor }), { code: 'backend-kernel-reset' });
    const rebuilt = await run(request);
    assert.equal(rebuilt.delta.cursor.next, delta.cursor.next);
    assert.notEqual(rebuilt.delta.cursor.token, delta.cursor.token);
});
