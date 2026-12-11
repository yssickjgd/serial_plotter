const test = require('node:test');
const assert = require('node:assert/strict');
const { runWorkspace } = require('../backend/workspace_kernel.cjs');
const { applyWorkspaceDelta, sourceFields, WorkspaceSyncClient } = require('../workspaceProjection');
const { WorkspaceChannelCapture } = require('../workspaceChannels');
const { FrameBuffer } = require('../frameBuffer');
const { CaptureHistory } = require('../captureHistory');
const { CaptureService } = require('../captureService');
const { DataEngine } = require('../dataEngine');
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

test('differently batched copies of a serial signal share a clock in backend plots and formulas', async t => {
    let monotonicTime = 0;
    // Force the formula grid to yield deterministically, independent of test runner load.
    t.mock.method(performance, 'now', () => {
        monotonicTime += 0.55;
        return monotonicTime;
    });
    const context = new Map(), capacity = 640;
    const timing = { mode: 'fixed', sampleRate: 1000 };
    const config = { ...settings, timebases: { primary: timing, 'serial-2': timing } };
    const workspace = new WorkspaceChannelCapture(config, capacity);
    const frameCount = 540;
    const signal = Array.from({ length: frameCount }, (_, i) => (i * 17) % 113);
    const task = { kind: 'workspace-sync', operation: 'collect', key: 'serial-timing', revision: 0,
        settings: config, capacity, cutoff: 2000, limit: 4096 };
    const sources = [
        lane('primary', 0, signal.map((value, i) => [1000 + i, value])),
        lane('serial-2', 0, signal.map((value, i) => [1000 + Math.max(499, i), value]))
    ];
    let result = await runWorkspace({ ...task, sources }, context);
    applyWorkspaceDelta(workspace, result.delta);
    const frames = workspace.numericSource.frames;
    assert.ok(result.due <= task.cutoff && frames.length < frameCount, 'the first response leaves formula work pending');
    const emptyBatches = sources.map(({ id }) => lane(id, frameCount, []));
    while (result.due <= task.cutoff) {
        const previousLength = frames.length;
        result = await runWorkspace({ ...task, sources: emptyBatches, since: result.delta.cursor }, context);
        assert.equal(result.delta.reset, false);
        applyWorkspaceDelta(workspace, result.delta);
        assert.ok(frames.length > previousLength, 'each continuation advances the formula grid');
    }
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

test('a probe gap inside a closed pause leaves the synchronized clock continuous in Web and Node', async t => {
    const config = { mappings: [mapping('primary', 1), mapping('serial-2', 2)], sampleRate: 1000, waitMs: 5,
        channelDefinitions: [{ number: 3, type: 'formula', expression: 'CH1 + CH2' }] };
    for (const remote of [false, true]) {
        const workspace = new WorkspaceChannelCapture(config, 128, { sourceBacked: true });
        const primary = connected('primary');
        const probe = new CaptureService({ capacity: 128 });
        t.after(() => probe.dispose());
        const engine = new DataEngine(probe, { mode: 'Raw_Data' }, { channelsCount: '1', channelNames: ['probe'] });
        engine.setAudioInput(true, 1, 'probe');
        const inputs = [primary.connection, { settings: { id: 'serial-2' }, capture: probe }];
        const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
        const sync = remote && new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
            runAnalysis: async task => wire(await runWorkspace(wire(task), context)) });
        const collect = cutoff => sync ? sync.collect(workspace, inputs, cutoff) : workspace.collect(inputs, cutoff);
        let sequence = 0;
        function appendProbe(timestamp, value, discontinuity = false) {
            probe.receiveAudio([Float64Array.of(value)], timestamp, 1000, { encoding: 'probe-f64', clock: 'host-observation',
                first: sequence++, timestamps: Float64Array.of(timestamp), discontinuity, droppedFrames: 0 });
        }

        primary.append(1000, 10); appendProbe(1000, 1);
        primary.append(1001, 11); appendProbe(1001, 2);
        await collect(1020);
        workspace.setPaused(true, 1002);
        workspace.setPaused(false, 3002);
        primary.append(3010, 20); appendProbe(3010, 3, true);
        await collect(3030);

        workspace.setPaused(true, 3011);
        workspace.setPaused(false, 10011);
        primary.append(10011, 30); appendProbe(10011.25, 4, true);
        primary.append(10012, 31); appendProbe(10012.25, 5);
        primary.append(10013, 32); appendProbe(10013.25, 6);
        assert.equal(engine.pcmSource.frames.timestampAt(4), 10010.25, 'the source keeps the gap just inside the manual pause');
        assert.equal(engine.pcmSource.frames.getValue(0, 4), NaN);
        await collect(10025);

        const { frames } = workspace.numericSource, path = remote ? 'Node' : 'Web';
        assert.equal(frames.liveTimeBounds(1000, [0, 1]).last, 1013.25, path);
        assert.deepEqual(Array.from(frames.rawEvents(1), event => event.value), [1, 2, 3, 4, 5, 6], path);

        workspace.setPaused(true, 10030);
        await collect(Infinity);
        workspace.setPaused(false, 11030);
        primary.append(11031, 40); appendProbe(11030.25, 7, true);
        appendProbe(11031.25, 8);
        await collect(11045);
        assert.equal(frames.lastTimestamp, 1031, path);
        assert.equal(frames.getValue(2, frames.length - 1), 47, path);
        assert.equal(frames.rawEvents(1).at(-1).value, 8, path);
    }
});

test('the Node sync grid waits for archived probe support to be delivered before sealing formula rows', async t => {
    const config = { ...settings, waitMs: 5, holdMs: 20, methods: { 'serial-2': 'spline' },
        channelDefinitions: [{ number: 3, type: 'formula', expression: 'CH2 * 2' }] };
    const workspace = new WorkspaceChannelCapture(config, 128, { sourceBacked: true });
    const serial = connected('primary');
    const probe = new CaptureService({ capacity: 128 });
    t.after(() => probe.dispose());
    new DataEngine(probe, { mode: 'Raw_Data' }, { channelsCount: '1', channelNames: ['probe'] })
        .setAudioInput(true, 1, 'probe');
    const context = new Map(), wire = message => decodeAnalysisJob(encodeAnalysisJob(message));
    const captureDeliveryThrough = new Map([['serial-stream', 1060], ['probe-stream', 1005]]);
    const backend = { session: 'delayed-delivery', captureDeliveryThrough, state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); } };
    const sync = new WorkspaceSyncClient(backend);
    const adapter = stream => ({ stream, connected: true, visible: true });
    const inputs = [{ ...serial.connection, adapter: adapter('serial-stream') },
        { settings: { id: 'serial-2' }, capture: probe, adapter: adapter('probe-stream') }];
    const pushProbe = (timestamp, value, first) =>
        probe.receiveAudio([Float64Array.of(value)], timestamp, 1000,
            { encoding: 'probe-f64', clock: 'host-observation', first, timestamps: Float64Array.of(timestamp) });
    for (let i = 0; i <= 40; i++) serial.append(1000 + i, 1);
    pushProbe(1000, 0, 0);
    await sync.collect(workspace, inputs, 1060);
    const { frames } = workspace.numericSource;
    assert.equal(frames.lastTimestamp, 1000);
    assert.equal(frames.sourceTimeBounds([0]).last, 1040, 'raw serial display can advance independently');

    for (let i = 1; i <= 20; i++) pushProbe(1000 + i * 2, i * 2, i);
    captureDeliveryThrough.set('serial-stream', 1010);
    captureDeliveryThrough.set('probe-stream', 1060);
    await sync.collect(workspace, inputs, 1060);
    assert.deepEqual([...frames.copyChannel(2)], Array.from({ length: 41 }, (_, i) => i * 2));
    assert.equal(frames.formulaRecoveryIndices(2, 0, frames.length).size, 20);

    probe.clear();
    for (let i = 0; i <= 20; i++) serial.append(1100 + i, 1);
    pushProbe(1100, 2, 0);
    captureDeliveryThrough.set('probe-stream', 1105);
    await sync.collect(workspace, inputs, 1130);
    assert.equal(frames.lastTimestamp, 1100, 'a replaced capture keeps the current delivery cutoff');
    assert.equal(frames.sourceTimeBounds([0]).last, 1120);
});

test('formula markers keep the recovery applied at the original grid row in Web and Node', async t => {
    const config = { mappings: [mapping('primary', 1), mapping('serial-2', 2)], sampleRate: 1000, waitMs: 0,
        holdMs: 4, methods: { 'serial-2': 'linear' }, channelDefinitions: [
            { number: 3, type: 'formula', expression: 'CH2*10' },
            { number: 4, type: 'formula', expression: 'CH3+CH1' },
            { number: 5, type: 'formula', expression: 'CH1*2' }
        ] };
    for (const remote of [false, true]) {
        const workspace = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
        t.after(() => workspace.dispose());
        const primary = connected('primary'), other = connected('serial-2');
        const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
        const sync = remote && new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
            runAnalysis: async task => wire(await runWorkspace(wire(task), context)) });
        if (sync) sync.attach(workspace);
        const input = [primary.connection, other.connection];
        const collect = time => sync ? sync.collect(workspace, input, time) : workspace.collect(input, time);
        for (let time = 100; time <= 107; time++) primary.append(time, 1);
        other.append(100, 2); other.append(102, 6); other.append(107, 12);
        await collect(110);
        const { frames } = workspace.numericSource;
        assert.deepEqual([...frames.copyChannel(2)], [20, 40, 60, NaN, 84, 96, NaN, 120]);
        assert.deepEqual([...frames.formulaRecoveryIndices(2, 0, frames.length)], [1, 4, 5]);
        assert.deepEqual([...frames.formulaRecoveryIndices(3, 1, 6)], [0, 3, 4], 'formula chains and viewport-relative indices');
        assert.equal(frames.formulaRecoveryIndices(4, 0, frames.length)?.size ?? 0, 0, 'unaffected formulas remain solid');

        const definitions = frames.definitions.map(definition => definition.number === 3
            ? { ...definition, expression: 'CH1*10' } : definition);
        await workspace.updateChannelDefinitions(definitions, { rebuild: true });
        assert.equal(frames.formulaRecoveryIndices(2, 0, frames.length)?.size ?? 0, 0);
        assert.equal(frames.formulaRecoveryIndices(3, 0, frames.length)?.size ?? 0, 0);
    }
});

test('global probe traces interpolate to the probe target rate in Web and Node', async t => {
    for (const [targetRate, remote] of [[1000, false], [1000, true], [500, false], [500, true]]) {
        const config = { mappings: [mapping('primary', 1), mapping('serial-2', 2)], sampleRate: 250,
            holdMs: 5, waitMs: 0, methods: { 'serial-2': 'linear' } };
        const workspace = new WorkspaceChannelCapture(config, 64, { sourceBacked: true });
        const primary = connected('primary');
        const probe = new CaptureService({ capacity: 64 });
        t.after(() => probe.dispose());
        const engine = new DataEngine(probe, { mode: 'Raw_Data' }, { channelsCount: '1', channelNames: ['probe'] });
        engine.setAudioInput(true, 1, 'probe');
        const input = [primary.connection, { settings: { id: 'serial-2' }, capture: probe }];
        const start = 1700000000000;
        primary.append(start + .25, 40);
        primary.append(start + 20.25, 41);
        const observed = [.25, 1.75, 4.25, 5.75, 13.25, 16.25];
        probe.receiveAudio([Float64Array.from(observed, time => 2 * time)], start + observed[0], targetRate, {
            encoding: 'probe-f64', clock: 'host-observation', first: 0,
            timestamps: Float64Array.from(observed, time => start + time)
        });
        if (remote) {
            const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
            const sync = new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
                runAnalysis: async task => wire(await runWorkspace(wire(task), context)) });
            await sync.collect(workspace, input, start + 30);
        } else workspace.collect(input, start + 30);

        const { frames } = workspace.numericSource;
        const bounds = { first: start, last: start + 20.25 };
        const trace = frames.rawTraceAt(1, 0, frames.length, bounds);
        const valid = trace.times.filter((_, index) => Number.isFinite(trace.values[index])).map(time => time - start);
        assert.deepEqual(valid, targetRate === 1000 ? [1, 2, 3, 4, 5, 14, 15, 16] : [2, 4, 14, 16]);
        assert.deepEqual(trace.values.filter(Number.isFinite), valid.map(time => 2 * time));
        assert.ok(trace.values.some(Number.isNaN), 'the long gap still breaks the plotted trace');
        assert.deepEqual(Array.from(frames.rawEvents(1), event => event.origin.timestamp - start), observed);
        assert.deepEqual(observed.map((_, index) => engine.pcmSource.frames.timestampAt(index) - start), observed);
        assert.deepEqual(frames.rawTraceAt(0, 0, frames.length, bounds).times.filter((_, index, times) =>
            index === 0 || times[index] !== times[index - 1]), [start + .25, start + 20.25]);
        assert.equal(frames.sampleRate, 250);
    }
});

test('new widget columns leave earlier source-backed grid rows blank in Web and Node', async () => {
    const config = { mappings: [mapping('primary', 1), { ...mapping('primary', 2), number: 2, channelId: 'array:2' },
        mapping('serial-2', 3)], sampleRate: 1000, waitMs: 0, methods: { primary: 'nearest', 'serial-2': 'nearest' } };
    for (const remote of [false, true]) {
        const workspace = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
        const { connection } = connected('primary'), secondary = connected('serial-2');
        const raw = connection.capture.dataEngine.arraySource.frames = new FrameBuffer(2, 32);
        const append = (timestamp, first, second) => raw.append([first, second], new Uint8Array(), '', raw.length + 1, timestamp);
        const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
        const sync = remote && new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
            async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); } });
        if (sync) sync.attach(workspace);
        const collect = (inputs, capture = workspace) => sync ? sync.collect(capture, inputs, 2000) : capture.collect(inputs, 2000);
        const first = { ...connection, workspaceColumns: new Set([0]) };
        const both = { ...connection, workspaceColumns: new Set([0, 1]) };
        const additional = { ...secondary.connection, workspaceColumns: new Set([0]) };
        append(1000, 2, 90); secondary.append(1000, 40);
        append(1001, 3, 91); secondary.append(1001, 41);
        await collect([first]);
        workspace.startLiveColumns(new Map([['primary', new Set([1])], ['serial-2', new Set([0])]]), 1002);
        append(1002, 4, 92); secondary.append(1002, 42);
        await collect([both, additional]);
        const { frames } = workspace.numericSource;
        assert.deepEqual([...frames.copyChannel(0)], [2, 3, 4]);
        assert.deepEqual([...frames.copyChannel(1)], [NaN, NaN, 92]);
        assert.deepEqual([...frames.copyChannel(2)], [NaN, NaN, 42]);
        assert.deepEqual(frames.rawTraceAt(1, 0, frames.length).values, [92]);
        assert.deepEqual(frames.rawTraceAt(2, 0, frames.length).values, [42]);

        await collect([both]);
        append(1003, 5, 93); secondary.append(1003, 43);
        await collect([both, additional]);
        assert.equal(workspace.numericSource.frames, frames);
        assert.deepEqual([...frames.copyChannel(2)], [NaN, NaN, 42, 43]);

        const replay = workspace.createAlignmentReplay();
        await collect([both, additional], replay);
        assert.deepEqual([...replay.numericSource.frames.copyChannel(1)], [NaN, NaN, 92, 93]);
        assert.deepEqual([...replay.numericSource.frames.copyChannel(2)], [NaN, NaN, 42, 43]);
    }
});

test('newly needed lanes rebuild without retiming the earlier segment of an existing source', async () => {
    const config = { mappings: [mapping('primary', 1), mapping('serial-2', 2)], waitMs: 0 };
    for (const remote of [false, true]) {
        const browser = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
        const primary = connected('primary'), secondary = connected('serial-2');
        const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
        const sync = remote && new WorkspaceSyncClient({
            session: 'test', state: 'bound', supportsAnalysis: () => true,
            async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); }
        });
        const collect = async (workspace, inputs) => {
            if (!sync) return workspace.collect(inputs, 2000);
            sync.attach(workspace);
            return sync.collect(workspace, inputs, 2000);
        };
        const trace = (workspace, channel) => {
            const { frames } = workspace.numericSource;
            return frames.rawTraceAt(channel, 0, frames.length);
        };
        primary.append(1000, 10); primary.append(1000, 11);
        await collect(browser, [primary.connection]);
        browser.timebases.primary = normalizeSourceTimebase({ mode: 'fixed', sampleRate: 1000 });
        browser.changeTimebaseForFuture(primary.connection, normalizeSourceTimebase(), 0);
        primary.append(1009, 12); primary.append(1009, 13);
        await collect(browser, [primary.connection]);
        const old = trace(browser, 0);
        assert.deepEqual(old.times, [1000, 1000, 1008, 1009]);
        assert.equal(browser.numericSource.frames.rawEvents(1), undefined);
        secondary.append(1000, 20); secondary.append(1009, 21);
        const replay = browser.createAlignmentReplay(browser.settings, true);
        await collect(replay, [primary.connection, secondary.connection]);
        assert.deepEqual(trace(replay, 0).times, old.times);
        assert.deepEqual(trace(replay, 0).values, old.values);
        assert.deepEqual(trace(replay, 1).values, [20, 21]);
    }
});

test('remote scope expansion reuses the original clock anchors after early frames have been evicted', async () => {
    const nativeTrace = workspace => {
        const { frames } = workspace.numericSource;
        return frames.rawTraceAt(0, 0, frames.length);
    };
    const receive = normalizeSourceTimebase(), fixed = normalizeSourceTimebase({ mode: 'fixed', sampleRate: 1000 });
    for (const transition of ['none', 'enter-fixed', 'leave-fixed']) {
        const config = { mappings: [mapping('primary', 1), mapping('serial-2', 2)], waitMs: 0,
            timebases: { primary: transition === 'enter-fixed' ? receive : fixed } };
        const browser = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
        const primary = connected('primary'), secondary = connected('serial-2');
        const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
        const sync = new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
            async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); } });
        sync.attach(browser);
        const collect = () => sync.collect(browser, [primary.connection], 2000);
        primary.append(1000, 0);
        await collect();
        if (transition === 'enter-fixed') {
            browser.timebases.primary = fixed;
            browser.changeTimebaseForFuture(primary.connection, receive, 0);
        }
        for (let i = 1; i < 8; i++) primary.append(1000 + i, i);
        await collect();
        for (let i = 8; i < 40; i++) primary.append(1010 + i, i);
        await collect();
        if (transition === 'leave-fixed') {
            browser.timebases.primary = receive;
            browser.changeTimebaseForFuture(primary.connection, fixed, 0);
            primary.append(1050, 40);
            await collect();
        }
        const before = nativeTrace(browser);
        assert.ok(before.times.includes(1038), transition);
        secondary.append(before.times.at(-1), 60);
        const replay = browser.createAlignmentReplay(browser.settings, true);
        await sync.collect(replay, [primary.connection, secondary.connection], 2000);
        assert.deepEqual(nativeTrace(replay).times, before.times, transition);
        assert.deepEqual(nativeTrace(replay).values, before.values, transition);
    }
});

test('source-backed workspace shares retained raw values and transports no duplicate channel events', async () => {
    const mappings = [mapping('primary', 1), mapping('serial-2', 2), mapping('serial-3', 3)];
    const config = { mappings, sampleRate: 1000, holdMs: 8, waitMs: 0,
        channelDefinitions: [{ type: 'formula', number: 4, expression: 'CH1 + CH2' }] };
    const browser = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
    const primary = connected('primary'), secondary = connected('serial-2'), audio = connected('serial-3');
    for (let i = 0; i < 25; i++) {
        primary.append(1000 + i, i);
        secondary.append(1000 + i, 50 + i);
    }
    for (let i = 0; i < 640; i++) audio.append(1000 + i / 24, 100);
    audio.connection.capture.dataEngine.audioInput = true;
    const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
    const calls = [];
    const sync = new WorkspaceSyncClient({
        session: 'test', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) {
            const result = await runWorkspace(wire(task), context);
            calls.push(result);
            return wire(result);
        }
    });
    await sync.collect(browser, [primary.connection, secondary.connection, audio.connection], 2000);
    const frames = browser.numericSource.frames;
    assert.equal(calls[0].delta.events.length, 0);
    assert.equal(frames.events.size, 0);
    assert.deepEqual(frames.liveTimeBounds(Infinity, [0, 1]), { first: 1000, last: 1024 });
    assert.deepEqual(frames.rawTraceAt(1, 0, frames.length, { first: 1000, last: 1002 }).values, [50, 51, 52]);
    assert.equal(frames.locateOrigin('primary', 1001).origin.byteOffset, 1);
    assert.equal(frames.locateOrigin('primary', 1, true).origin.alignedTime, 1001);
    assert.equal(frames.getValue(3, 1), 52);
    assert.equal(frames.sourceHistories.get('serial-3').channels.size, 0, 'the unused audio channel is indexed only on demand');
    const columns = [{ name: 'Primary' }, { name: 'Secondary' }, { name: 'Audio' }, { name: 'Sum' }];
    const options = { timestamps: true, syncStates: true };
    const expected = [...synchronizedCsvChunks(frames, columns, options)].join('');
    let returned = '';
    for await (const chunk of synchronizedCsvChunksInBackend(frames, columns, sync.backend, options)) returned += chunk;
    assert.equal(returned, expected);
    assert.ok(frames.rawEvents(2).length <= audio.connection.capture.dataEngine.arraySource.frames.length);

    primary.append(1025, NaN);
    primary.append(1026, 29, true);
    await sync.collect(browser, [primary.connection, secondary.connection, audio.connection], 2001);
    assert.equal(calls.at(-1).delta.reset, false);
    assert.deepEqual(Array.from(frames.rawEvents(0)).slice(-2).map(event => event.value), [24, 29]);
    assert.equal(frames.rawEvents(0).at(-1).origin.breakBefore, true);
    assert.equal(frames.rawEvents(0).at(-1).sampleSection, frames.rawEvents(0).at(-2).sampleSection);
    const raw = primary.connection.capture.dataEngine.arraySource.frames;
    const copy = raw.copyChannel, copied = [];
    raw.copyChannel = function(channel, start, end) {
        copied.push([channel, start, end]);
        return copy.call(this, channel, start, end);
    };
    const trace = frames._readRawTrace(0, 1000, 1026);
    const events = frames.rawEvents(0);
    events.range = undefined;
    assert.deepEqual(trace, frames._readRawTrace(0, 1000, 1026));
    assert.ok(trace.values.includes(NaN), 'the explicit discontinuity remains visible');
    assert.deepEqual(copied, [[0, 0, 27]], 'the visible source span uses one bounded column copy');
});

test('the backend only receives demanded columns and can export a newly requested column from retained samples', async () => {
    const config = { mappings: [1, 2, 3].map(number => ({ ...mapping('primary', number), number,
        channelId: 'array:' + number })), sampleRate: 1000, waitMs: 0,
        channelDefinitions: [{ type: 'formula', number: 4, expression: 'CH1 + CH3' }] };
    const browser = new WorkspaceChannelCapture(config, 32, { sourceBacked: true });
    const { connection } = connected('primary');
    const raw = connection.capture.dataEngine.arraySource.frames = new FrameBuffer(3, 32);
    for (const [index, values] of [[2, 9, 20], [3, 10, 30], [4, 11, 40]].entries())
        raw.append(values, Uint8Array.from(values), '', index + 1, 1000 + index);
    const context = new Map(), sent = [];
    const sync = new WorkspaceSyncClient({ session: 'test', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) {
            if (task.sources) sent.push(task.sources[0].columns);
            return runWorkspace(decodeAnalysisJob(encodeAnalysisJob(task)), context);
        } });
    sync.attach(browser);
    await sync.collect(browser, [{ ...connection, workspaceColumns: new Set([0, 2]) }], 2000);
    assert.deepEqual(sent, [[0, 2]]);
    const before = browser.numericSource.frames;
    assert.deepEqual(Array.from(before.copyChannel(3)), [22, 33, 44]);

    const replay = browser.createAlignmentReplay(browser.settings, true);
    await sync.collect(replay, [{ ...connection, workspaceColumns: new Set([0, 1, 2]) }], 2000);
    browser.finishAlignmentReplay(replay);
    sync.adopt(replay, browser);
    assert.deepEqual(sent, [[0, 2], [0, 1, 2]]);
    const frames = browser.numericSource.frames;
    assert.deepEqual(frames.rawTraceAt(1, 0, frames.length).values, [9, 10, 11]);
    assert.deepEqual(Array.from(frames.copyChannel(3)), [22, 33, 44]);
    const columns = ['A', 'B', 'C', 'Sum'].map(name => ({ name }));
    const options = { timestamps: true, syncStates: true, channelIndices: [1, 3] };
    const expected = [...synchronizedCsvChunks(frames, columns, options)].join('');
    let exported = '';
    for await (const chunk of synchronizedCsvChunksInBackend(frames, columns, sync.backend, options)) exported += chunk;
    assert.match(exported, /,9,new,0,primary,22,new,0,primary/);
    assert.equal(exported, expected);
});

test('workspace requests capture columns by reference and retries retained samples after a stale read', async () => {
    const browser = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], waitMs: 0 }, 16, { sourceBacked: true });
    const input = connected('primary'), source = input.connection.capture.dataEngine.arraySource;
    for (let index = 0; index < 3; index++) input.append(1000 + index, 10 + index);
    source.frames.waveletCaptureReads = [{ kind: 'array', stream: 'retained-array', epoch: 8, first: 0, end: 3, offset: 20 }];
    const calls = [], context = new Map();
    const sync = new WorkspaceSyncClient({
        session: 'test', state: 'bound', workspaceCaptureReads: true, supportsAnalysis: () => true,
        async runAnalysis(task) {
            calls.push(task.sources[0]);
            if (calls.length === 1)
                throw Object.assign(new Error('stale capture'), { code: 'workspace-capture-stale' });
            return runWorkspace(task, context);
        }
    });
    await sync.collect(browser, [input.connection], 2000);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].captureRead, { stream: 'retained-array', epoch: 8, first: 20, end: 23 });
    assert.equal(calls[0].frames.length, 3 * 5, 'only sample metadata travels from the frontend');
    assert.equal(calls[1].captureRead, undefined);
    assert.deepEqual([...calls[1].frames].filter((_, index) => index % 6 === 5), [10, 11, 12]);
    assert.deepEqual([...browser.numericSource.frames.copyChannel(0)], [10, 11, 12]);
});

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

test('mixed source-backed plots keep up with batched 1 kHz serial and 48 kHz PCM input', async () => {
    const layout = [['primary', 25, 1000], ['serial-2', 25, 1000], ['serial-3', 2, 48000]];
    const capacity = 600000, start = 10000;
    const mappings = layout.flatMap(([id, channels], lane) => Array.from({ length: channels }, (_, index) => ({
        ...mapping(id, lane * 25 + index + 1), number: index + 1, channelId: 'array:' + (index + 1)
    })));
    const timebases = Object.fromEntries(layout.slice(0, 2).map(([id, , rate]) => [id, { mode: 'fixed', sampleRate: rate }]));
    const config = { mappings, timebases, sampleRate: 1000, waitMs: 500, holdMs: 1000,
        channelDefinitions: [{ type: 'formula', number: 53, expression: 'CH00001 + CH00026' }] };
    const inputs = layout.map(([id, columns, rate], index) => {
        const audio = index === 2;
        const source = { frames: new FrameBuffer(columns, capacity), generation: 1, sampleRate: { rate } };
        return { settings: { id }, capture: { epoch: 1, dataEngine: {
            mode: audio ? 'PCM_Audio' : 'Data_Array', audioInput: audio, globals: {},
            [audio ? 'pcmSource' : 'arraySource']: source
        } } };
    });
    const context = new Map(), wire = task => decodeAnalysisJob(encodeAnalysisJob(task));
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); } });
    const workspace = new WorkspaceChannelCapture(config, capacity, { sourceBacked: true });
    for (let batch = 0; batch < 8; batch++) {
        for (const [index, input] of inputs.entries()) {
            const [, columns, rate] = layout[index];
            const { dataEngine } = input.capture, source = dataEngine.pcmSource ?? dataEngine.arraySource;
            const count = rate / 10, first = batch * count, step = 1000 / rate;
            if (dataEngine.pcmSource) {
                const values = Array.from({ length: columns }, (_, channel) => new Float32Array(count).fill(channel + index + 1));
                source.frames.appendAudio(values, start + first * step, step, first + 1);
            } else {
                const values = Array.from({ length: columns }, (_, channel) => channel + index + 1);
                const receiveRows = index === 0 ? 1 : 10;
                for (let row = 0; row < count; row++) {
                    const receive = Math.floor(row / receiveRows) * receiveRows + receiveRows - 1;
                    source.frames.append(values, undefined, '', first + row + 1, start + first + receive);
                }
            }
        }
        const cutoff = start + (batch + 1) * 100;
        await adapter.collect(workspace, inputs, cutoff);
        const frames = workspace.numericSource.frames;
        for (const channel of [0, 25, 50]) {
            const bounds = frames.liveTimeBounds(5000, [channel]);
            assert.ok(bounds && cutoff - bounds.last <= 1,
                `channel ${channel + 1} ends ${cutoff - bounds?.last} ms before the current replay position`);
        }
    }
    const frames = workspace.numericSource.frames;
    assert.equal(frames.timestampAt(frames.length - 1), start + 300, 'formulas retain the configured 500 ms wait');
    assert.equal(frames.getValue(52, frames.length - 1), 3);
});

test('a paired upload splits wide lanes before exceeding the backend request size', async () => {
    const width = 1024, rows = 6500, start = 10000;
    const ids = ['primary', 'serial-2'];
    const mappings = ids.flatMap((id, lane) => Array.from({ length: width }, (_, index) => ({
        ...mapping(id, lane * width + index + 1), number: index + 1, channelId: 'array:' + (index + 1)
    })));
    const frames = { length: rows, frameOrdinalAt: index => index, orderAt: index => index + 1,
        timestampAt: index => start + index, rawByteOffsetAt: () => 0, rawEndByteAt: () => 0,
        getValue: (channel, index) => channel + index };
    const inputs = ids.map(id => ({ settings: { id }, capture: { epoch: 1, dataEngine: {
        mode: 'Data_Array', arraySource: { generation: 1, frames }, globals: {}
    } } }));
    const workspace = new WorkspaceChannelCapture({ mappings, holdMs: 0, waitMs: 0 }, rows, { sourceBacked: true });
    const context = new Map(), uploaded = new Map();
    let requests = 0;
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) {
            requests++;
            assert.ok(task.sources.reduce((bytes, source) => bytes + source.frames.byteLength, 0) < 96 * 1048576,
                'even when each lane fits, their combined input must fit the backend request budget');
            const packet = encodeAnalysisJob(task);
            assert.ok(packet.byteLength <= 96 * 1048576, 'the encoded request must fit the HTTP endpoint');
            for (const { id, first, columns, markers, frames } of task.sources) {
                assert.equal(first, uploaded.get(id) ?? 0);
                uploaded.set(id, first + frames.length / (sourceFields.length + columns.length + markers.length));
            }
            return runWorkspace(decodeAnalysisJob(packet), context);
        } });
    let due;
    do { due = await adapter.collect(workspace, inputs, start + rows); } while (due <= start + rows && requests < 10);
    assert.equal(due, Infinity);
    assert.ok(requests > 1);
    assert.deepEqual([...uploaded.values()], [rows, rows]);
    const projected = workspace.numericSource.frames;
    for (const channel of [width - 1, 2 * width - 1]) {
        assert.equal(projected.liveTimeBounds(Infinity, [channel]).last, start + rows - 1);
        assert.equal(projected.rawEvents(channel).at(-1).value, width - 1 + rows - 1);
    }
});

test('a reloaded page rebuilds the global serial and probe projection from retained inputs', async t => {
    const context = new Map(), wire = message => decodeAnalysisJob(encodeAnalysisJob(message));
    const backend = { session: 'same-session', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return wire(await runWorkspace(wire(task), context)); } };
    const config = { ...settings, methods: { primary: 'linear', 'serial-2': 'linear' }, waitMs: 0 };
    function mirror(first, count) {
        const serial = connected('primary');
        const capture = new CaptureService({ capacity: 32 });
        t.after(() => capture.dispose());
        new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '1', channelNames: ['probe'] })
            .setAudioInput(true, 1, 'probe');
        const append = (from, length) => {
            const indexes = Array.from({ length }, (_, i) => from + i);
            for (const i of indexes) serial.append(1000 + i, i);
            capture.receiveAudio([Float64Array.from(indexes, i => 2 * i)], 1000 + from, 1000,
                { encoding: 'probe-f64', clock: 'host-observation', first: from,
                    timestamps: Float64Array.from(indexes, i => 1000 + i) });
        };
        append(first, count);
        return { append, inputs: [serial.connection, { settings: { id: 'serial-2' }, capture }] };
    }
    const previousClient = new WorkspaceSyncClient(backend), previous = new WorkspaceChannelCapture(config, 32);
    const original = mirror(0, 16);
    await previousClient.collect(previous, original.inputs, 1020);

    const client = new WorkspaceSyncClient(backend), restored = new WorkspaceChannelCapture(config, 32);
    const replayed = mirror(12, 5);
    await client.collect(restored, replayed.inputs, 1020);
    const { frames } = restored.numericSource;
    assert.equal(frames.timestampAt(0), 1012);
    assert.deepEqual([...frames.copyChannel(2)], [36, 39, 42, 45, 48]);
    await previousClient.dispose(previous);
    replayed.append(17, 1);
    await client.collect(restored, replayed.inputs, 1020);
    assert.deepEqual([...frames.copyChannel(2)], [36, 39, 42, 45, 48, 51]);

    // Leave an auxiliary alignment workspace behind on each page, as a reload can interrupt its disposal.
    for (let i = 0; i < 5; i++) {
        const next = new WorkspaceSyncClient(backend);
        for (let j = 0; j < 2; j++) {
            const workspace = new WorkspaceChannelCapture(config, 32);
            await next.collect(workspace, replayed.inputs, 1020);
            assert.equal(workspace.numericSource.frames.timestampAt(0), 1012);
        }
    }
    assert.equal(context.get('workspaces').size, 2);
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

test('bound workspace keeps published timestamps, values and applied expiry after a prospective grid edit', async () => {
    const context = new Map(), copy = value => decodeAnalysisJob(encodeAnalysisJob(value));
    const adapter = new WorkspaceSyncClient({ session: 'owner', state: 'bound', supportsAnalysis: () => true,
        async runAnalysis(task) { return copy(await runWorkspace(copy(task), context)); } });
    const input = connected('primary'), inputs = [input.connection];
    const workspace = new WorkspaceChannelCapture({ mappings: [mapping('primary', 1)], waitMs: 0 }, 32);
    adapter.attach(workspace);
    input.append(20, 2); input.append(22, 3);
    await adapter.collect(workspace, inputs, 30);
    const frames = workspace.numericSource.frames, cursor = frames.backendCursor;
    workspace.changeGridForFuture({ ...workspace.settings, sampleRate: 500, holdMs: 1 });
    input.append(26, 4);
    await adapter.collect(workspace, inputs, 40);
    assert.equal(frames.backendCursor.token, cursor.token);
    assert.deepEqual(Array.from({ length: frames.length }, (_, index) => frames.timestampAt(index)), [20, 21, 22, 24, 26]);
    assert.deepEqual(Array.from(frames.copyChannel(0)), [2, 2, 3, NaN, 4]);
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
