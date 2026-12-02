const test = require('node:test');
const assert = require('node:assert/strict');
const { runWorkspace } = require('../backend/workspace_kernel.cjs');
const { applyWorkspaceDelta, WorkspaceSyncClient } = require('../workspaceProjection');
const { WorkspaceChannelCapture } = require('../workspaceChannels');
const { FrameBuffer } = require('../frameBuffer');
const { CaptureHistory } = require('../captureHistory');
const { encodeAnalysisJob, decodeAnalysisJob } = require('../v3Backend');
const { ComputedFrames } = require('../computedFrames');
const { synchronizedCsvChunks, synchronizedCsvChunksInBackend } = require('../engineExport');
const { normalizeSourceTimebase } = require('../sourceTimebase');

const mapping = (sourceId, number) => ({ sourceId, number: 1, channelId: 'array:1',
    name: 'CH' + String(number).padStart(5, '0'), color: '#00ffee' });
const settings = {
    mappings: [mapping('primary', 1), mapping('serial-2', 2)],
    channelDefinitions: [{ number: 3, type: 'formula', expression: 'CH00001 + CH00002' },
        { number: 4, type: 'formula', expression: 'DIFF(CH00003)' }],
    sampleRate: 1000, holdMs: 8, waitMs: 8, methods: { primary: 'linear' }
};
function lane(id, first, samples, {epoch = 0, keepFrom = 0} = {}) {
    return { id, first, keepFrom, epoch, mode: 'Data_Array', generation: 0, columns: [0], markers: [],
        frames: Float64Array.from(samples.flatMap(([timestamp, value], index) =>
            [first + index + 1, timestamp, (first + index) * 4, (first + index + 1) * 4, 0, value])) };
}
function collect(context, supplied, {cutoff = 130, since, capacity = 16, revision = 0 } = {}) {
    return runWorkspace({ kind: 'workspace-sync', operation: 'collect', key: 'live', revision,
        settings, capacity, sources: supplied, cutoff, since }, context);
}

test('workspace backend publishes causal formula output across incremental weighted frame slices', async () => {
    const context = new Map(), browser = new WorkspaceChannelCapture(settings, 16);
    browser.numericSource.frames.advance = () => assert.fail('presentation must not evaluate the formula');
    const first = await collect(context, [
        lane('primary', 0, [[100, 2], [102, 6]]), lane('serial-2', 0, [[100, 3], [102, 5]])
    ]);
    applyWorkspaceDelta(browser, first.delta);
    const second = await collect(context, [
        lane('primary', 2, [[103, 8], [105, 10]]), lane('serial-2', 2, [[104, 7]])
    ], { since: first.delta.cursor });
    applyWorkspaceDelta(browser, second.delta);
    const frames = browser.numericSource.frames;
    assert.deepEqual(Array.from(frames.copyChannel(2)), [5, 7, 11, 13, 16, 17]);
    assert.deepEqual(Array.from(frames.copyChannel(3)), [NaN, 2, 4, 2, 3, 1]);
    assert.deepEqual(new Set(frames.provenanceAt(2, 4).origins.map(origin => origin.sourceId)), new Set(['primary', 'serial-2']));
    assert.equal(second.delta.reset, false);
});

test('retained workspace projection resets cleanly after the source capture generation changes', async () => {
    const context = new Map(), browser = new WorkspaceChannelCapture(settings, 4);
    const before = await collect(context, [
        lane('primary', 0, [[100, 2], [103, 4], [105, 6]]), lane('serial-2', 0, [[100, 3], [103, 4], [105, 5]])
    ], { capacity: 4 });
    applyWorkspaceDelta(browser, before.delta);
    assert.equal(browser.numericSource.frames.timestampAt(0), 102);
    const after = await collect(context, [
        lane('primary', 0, [[120, 11], [121, 12]], { epoch: 4 }),
        lane('serial-2', 0, [[120, 2], [121, 2]], { epoch: 4 })
    ], { capacity: 4, since: before.delta.cursor });
    applyWorkspaceDelta(browser, after.delta);
    assert.equal(after.delta.reset, true);
    assert.equal(browser.numericSource.frames.timestampAt(0), 120);
    assert.deepEqual(Array.from(browser.numericSource.frames.copyChannel(2)), [13, 14]);
});

test('differently batched copies of a serial signal share a clock in backend plots and formulas', async () => {
    const context = new Map(), capacity = 640;
    const timing = { mode: 'fixed', sampleRate: 1000 };
    const config = { ...settings, timebases: { primary: timing, 'serial-2': timing } };
    const workspace = new WorkspaceChannelCapture(config, capacity);
    const frameCount = 540;
    const signal = Array.from({ length: frameCount }, (_, i) => (i * 17) % 113);
    const { delta } = await runWorkspace({ kind: 'workspace-sync', operation: 'collect', key: 'serial-timing', revision: 0,
        settings: config, capacity, cutoff: 2000, limit: 4096, sources: [
            lane('primary', 0, signal.map((value, i) => [1000 + i, value])),
            lane('serial-2', 0, signal.map((value, i) => [1000 + Math.max(499, i), value]))
        ] }, context);
    applyWorkspaceDelta(workspace, delta);
    const frames = workspace.numericSource.frames;
    const first = frames.rawTraceAt(0, 0, frames.length), second = frames.rawTraceAt(1, 0, frames.length);
    assert.equal(first.times.length, frameCount);
    assert.deepEqual(second.times, first.times);
    assert.deepEqual(second.values, first.values);
    assert.deepEqual([...frames.copyChannel(2)], signal.map(value => value * 2));
});

function connected(id, settings = {}) {
    const frames = new FrameBuffer(1, 32), history = new CaptureHistory(), arraySource = { frames, generation: 1 };
    const connection = { settings: { id, ...settings }, capture: { history, epoch: 1, dataEngine: {
        mode: 'Data_Array', arraySource, globals: { channelRecords: [] }
    } } };
    return { connection, append(timestamp, value, cut = false) {
        if (cut) history.markBoundary({ timestamp });
        const bytes = Uint8Array.of(value), byteOffset = history.endByte;
        history.append(bytes, { timestamp });
        frames.append([value], bytes, '', byteOffset + 1, timestamp, { byteOffset, endByte: byteOffset + 1 });
    } };
}

test('the paired projection does not resend input and keeps causal formula history when editing future rows', async () => {
    const context = new Map(), recorded = [], copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const adapter = new WorkspaceSyncClient({
        session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) {
            recorded.push(task.sources?.map(source => [source.first, source.frames.length]));
            return copy(await runWorkspace(copy(task), context));
        }
    });
    const browser = new WorkspaceChannelCapture(settings, 16);
    adapter.attach(browser);
    const first = connected('primary'), second = connected('serial-2');
    first.append(100, 2); second.append(100, 3);
    first.append(101, 3); second.append(101, 5);
    const inputs = [first.connection, second.connection];
    await adapter.collect(browser, inputs, 130);
    assert.deepEqual([...browser.numericSource.frames.copyChannel(2)], [5, 8]);
    const updated = [{ number: 3, type: 'formula', expression: 'CH00001 - CH00002' }, settings.channelDefinitions[1]];
    browser.numericSource.frames.updateDefinitions = () => assert.fail('the source must evaluate modified formulas');
    const edited = browser.updateChannelDefinitions(updated, { rebuild: false });
    browser.dataEngine.globals.channelDefinitions = updated;
    await edited;
    first.append(102, 12); second.append(102, 4);
    await adapter.collect(browser, inputs, 131);
    assert.deepEqual([...browser.numericSource.frames.copyChannel(2)], [5, 8, 8]);
    assert.deepEqual([...browser.numericSource.frames.copyChannel(3)], [NaN, 3, NaN], 'changed formula state is restarted for subsequent rows');
    assert.deepEqual(recorded, [[[0, 12], [0, 12]], undefined, [[2, 6], [2, 6]]]);
});

test('the paired workspace reaches the latest batch when 48 kHz PCM adds several source slices', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const sampleRate = 48000, capacity = 12000, samples = 1024;
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } });
    const workspace = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], sampleRate, waitMs: 0,
        channelDefinitions: [{ type: 'formula', number: 2, expression: 'CH00001 + 1' }] }, capacity);
    const frames = new FrameBuffer(1, capacity), pcmSource = { frames, sampleRate: { rate: sampleRate }, generation: 1 };
    const inputs = [{ settings: { id: 'primary' }, capture: { epoch: 1,
        dataEngine: { mode: 'PCM_Audio', audioInput: true, pcmSource, globals: {} } } }];
    const step = 1000 / sampleRate;
    for (let block = 0; block < 24; block++) {
        const first = block * samples;
        const values = Float32Array.from({ length: samples }, (_, index) => (index + first) % 250);
        frames.appendAudio([values], 1000 + first * step, step, first + 1);
        if (block % 6 !== 5) continue;
        const cutoff = frames.timestampAt(frames.length - 1) + 1;
        const previousTrace = workspace.numericSource.frames.latestTrace ?? -Infinity;
        let due = await adapter.collect(workspace, inputs, cutoff), runs = 0;
        assert.ok(workspace.numericSource.frames.latestTrace > previousTrace,
            'one relay batch must publish samples despite 6144 PCM frames arriving since the previous request');
        while (due <= cutoff && ++runs < 20) {
            due = await adapter.collect(workspace, inputs, cutoff);
        }
        const mirrored = workspace.numericSource.frames;
        assert.equal(due, Infinity);
        assert.equal(mirrored.latestTrace, frames.timestampAt(frames.length - 1));
        assert.ok(mirrored.timestampAt(mirrored.length - 1) >= mirrored.latestTrace - step * 1.01);
        assert.equal(mirrored.getValue(1, mirrored.length - 1), mirrored.getValue(0, mirrored.length - 1) + 1);
    }
});

test('after a kernel reset the client resends retained input rather than appending orphan rows', async () => {
    let context = new Map(), reset = false;
    const firstRows = [];
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) {
            firstRows.push(task.sources[0].first);
            if (reset) {
                context = new Map(); reset = false;
                throw Object.assign(new Error('simulation of lost kernel state'), { code: 'backend-kernel-reset' });
            }
            return structuredClone(await runWorkspace(task, context));
        }
    });
    const lane = connected('primary'), inputs = [lane.connection];
    const workspace = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], waitMs: 0 }, 16);
    lane.append(20, 2);
    await adapter.collect(workspace, inputs, 30);
    lane.append(21, 3); reset = true;
    assert.equal(await adapter.collect(workspace, inputs, 30), -Number.MAX_VALUE);
    assert.deepEqual(Array.from(workspace.numericSource.frames.copyChannel(0)), [2]);
    await adapter.collect(workspace, inputs, 30);
    assert.deepEqual(firstRows, [0, 1, 0]);
    assert.deepEqual(Array.from(workspace.numericSource.frames.copyChannel(0)), [2, 3]);
});

test('retained workspace history recovers when a different operation interrupted the shared kernel', async () => {
    let context = new Map();
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return structuredClone(await runWorkspace(task, context)); } });
    const lane = connected('primary'), inputs = [lane.connection];
    const workspace = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], waitMs: 0 }, 16);
    lane.append(20, 2); await adapter.collect(workspace, inputs, 30);
    context = new Map();
    lane.append(21, 3);
    assert.equal(await adapter.collect(workspace, inputs, 30), -Number.MAX_VALUE);
    assert.deepEqual(Array.from(workspace.numericSource.frames.copyChannel(0)), [2]);
    await adapter.collect(workspace, inputs, 30);
    assert.deepEqual(Array.from(workspace.numericSource.frames.copyChannel(0)), [2, 3]);
});

test('a synchronized timing edit applies to later frames while preserving the earlier axis', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } });
    const lane = connected('primary'), inputs = [lane.connection];
    const workspace = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], waitMs: 0 }, 32);
    adapter.attach(workspace);
    lane.append(20, 2); lane.append(21, 3);
    await adapter.collect(workspace, inputs, 30);
    const prior = normalizeSourceTimebase(), frames = workspace.numericSource.frames;
    workspace.timebases.primary = prior;
    lane.connection.settings.timeOffsetMs = 5;
    workspace.changeTimebaseForFuture(lane.connection, prior, 0);
    lane.append(22, 4); lane.append(23, 5);
    await adapter.collect(workspace, inputs, 40);
    const raw = frames.rawTraceAt(0, 0, frames.length);
    assert.deepEqual(raw.times, [20, 21, 27, 28]);
    assert.deepEqual(raw.values, [2, 3, 4, 5]);
    assert.ok(workspace.cursors.get('primary').timebaseChanged);
});

test('paired source formulas execute in ordered batches and project results without browser evaluation', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const backend = { session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } };
    const definitions = [{ type: 'formula', number: 2, expression: 'DIFF(CH1)' }];
    const frames = new ComputedFrames(new FrameBuffer(1, 12), definitions, { backend: () => backend });
    frames.engine.push = () => assert.fail('source view must not evaluate a backend formula');
    frames.appendAudio([Float32Array.of(2, 6, 7)], 100, 1, 1);
    await frames.flushBackendFormulas();
    assert.deepEqual([...frames.copyChannel(1)], [NaN, 4, 1]);
    frames.appendAudio([Float32Array.of(18, 20)], 103, 1, 4);
    const before = frames.waveletFormulaRange(1);
    assert.equal(before.ready, 3);
    await frames.flushBackendFormulas();
    assert.deepEqual([...frames.copyChannel(1)], [NaN, 4, 1, 11, 2]);
    const { key, token, ready, offset } = frames.waveletFormulaRange(1);
    assert.equal(ready, 5);
    assert.equal(offset + frames.frameOrdinalAt(0), 0);
    const request = { kind: 'workspace-sync', operation: 'computed-wavelet-samples', key, token,
        ranges: [{ channel: 1, first: -1, end: 6, clipFirst: 0, clipEnd: 5 }] };
    const [result] = await backend.runAnalysis(request);
    assert.deepEqual([...result.values], [NaN, ...frames.copyChannel(1), NaN]);
    await assert.rejects(backend.runAnalysis({ ...request, token: 'outdated' }), { code: 'stale-workspace-window' });
    frames.dispose();
});

test('source formula future edits and history reapply agree with standalone ComputedFrames across eviction', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const backend = { session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } };
    const initial = [{ type: 'formula', number: 2, expression: 'INT(CH1)' },
        { type: 'formula', number: 3, expression: 'CH2 + CH1' }];
    const remote = new ComputedFrames(new FrameBuffer(1, 8), initial, { backend: () => backend });
    const native = new ComputedFrames(new FrameBuffer(1, 8), initial);
    const add = (value, time) => {
        for (const frames of [native, remote]) frames.append([value], new Uint8Array(), '', time, time);
    };
    const equal = () => {
        for (const channel of [1, 2]) assert.deepEqual([...remote.copyChannel(channel)], [...native.copyChannel(channel)]);
    };
    for (let row = 0; row < 6; row++) add(row + 1, row);
    await remote.flushBackendFormulas();
    equal();
    const next = [initial[0], { type: 'formula', number: 3, expression: 'CH2 + CH1[-1]' }];
    await Promise.all([remote.updateDefinitions(next, { rebuild: false }), native.updateDefinitions(next, { rebuild: false })]);
    for (let row = 6; row < 10; row++) add(row + 1, row);
    await remote.flushBackendFormulas();
    equal();
    await Promise.all([remote.updateDefinitions(next, { rebuild: true, reapply: [3] }),
        native.updateDefinitions(next, { rebuild: true, reapply: [3] })]);
    equal();
    remote.dispose(); native.dispose();
});

test('workspace CSV and frequency snapshots read exact retained backend rows through one projection token', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const backend = { session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } };
    const connection = connected('primary'), browser = new WorkspaceChannelCapture({
        mappings: [mapping('primary', 1)], waitMs: 0,
        channelDefinitions: [{ type: 'formula', number: 2, expression: 'CH1 * 3' }]
    }, 16);
    const sync = new WorkspaceSyncClient(backend);
    for (let i = 0; i < 8; i++) connection.append(120 + i, i + 1);
    await sync.collect(browser, [connection.connection], 130);
    const frames = browser.numericSource.frames, channels = [{ name: 'Raw' }, { name: 'Calculated' }];
    const options = { timestamps: true, syncStates: true };
    const expected = [...synchronizedCsvChunks(frames, channels, options)].join('');
    const ordinary = frames.copyChannel(1);
    frames.getValue = () => assert.fail('backend CSV must not read the local synchronized projection');
    let actual = '';
    for await (const part of synchronizedCsvChunksInBackend(frames, channels, backend, options)) actual += part;
    assert.equal(actual, expected);
    const request = { kind: 'workspace-sync', operation: 'fft-snapshots', key: frames.backendWorkspaceKey,
        token: frames.backendCursor.token, ranges: [{ channel: 1, start: 0, end: 8 }] };
    const result = await backend.runAnalysis(request);
    assert.deepEqual(result.columns, [ordinary]);
    const read = { ...request, operation: 'wavelet-samples',
        ranges: [
            { channel: 0, native: true, first: -2, end: 10, clipFirst: 0, clipEnd: 8 },
            { channel: 1, native: false, first: 0, end: 8, clipFirst: 0, clipEnd: 8 }
        ] };
    const [native, grid] = await backend.runAnalysis(read);
    assert.deepEqual([...native.values], [NaN, NaN, 1, 2, 3, 4, 5, 6, 7, 8, NaN, NaN]);
    assert.deepEqual(grid.values, ordinary);
    await assert.rejects(backend.runAnalysis({ ...request, token: 'expired-capture' }),
        error => error.code === 'stale-workspace-window');
});
