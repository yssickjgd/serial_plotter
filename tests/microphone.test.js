const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameBuffer } = require('../frameBuffer');
const { CaptureService } = require('../captureService');
const { DataEngine } = require('../dataEngine');
const { normalizeConnectionSettings } = require('../widgetConfig');

test('audio samples retain indexed timestamps and channel values across ring wrap', () => {
    const frames = new FrameBuffer(3, 10);
    const a = Float32Array.from({ length: 7 }, (_, i) => i);
    const b = Float32Array.from({ length: 7 }, (_, i) => i + 7);
    frames.appendAudio([a, a], 1000, 0.125, 1);
    frames.appendAudio([b, b], 1000.875, 0.125, 8);
    assert.equal(frames.length, 10);
    assert.equal(frames.frameOrdinalAt(0), 4);
    assert.deepEqual([...frames.copyChannel(0)], [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    assert.equal(frames.timestampAt(9), 1001.625);
    assert.equal(frames.orderAt(9), 14);
    assert.ok(Number.isNaN(frames.getValue(2, 9)));
    assert.equal(frames.rawBytesAt(9).length, 0);
});

test('microphone capture bypasses byte parsing, pauses and keeps the original parser configuration', async () => {
    const capture = new CaptureService({ capacity: 100 });
    try {
        const engine = new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '2' });
        engine.setAudioInput(true);
        assert.equal(engine.mode, 'PCM_Audio');
        assert.equal(engine.serialize().mode, 'Raw_Data');
        const source = capture.acquireSource({ captureMode: 'number' });
        assert.equal(source, engine.pcmSource);
        capture.receiveAudio([Float32Array.of(0.25, 0.5)], 4000, 48000);
        assert.equal(source.sampleRate.rate, 48000);
        assert.equal(source.frames.getValue(0, 1), 0.5);
        assert.equal(source.frames.timestampAt(1), 4000 + 1000 / 48000);
        assert.ok(!source.frames.isSignal(1));
        assert.equal(capture.history.endByte, 0);
        capture.pause(true);
        capture.receiveAudio([Float32Array.of(1)], 5000, 48000);
        assert.equal(source.frames.length, 2);
        capture.clear();
        assert.equal(source.frames.length, 0);
        assert.equal(source.sampleRate.rate, 48000);
        engine.setAudioInput(false);
        assert.equal(engine.mode, 'Raw_Data');
        assert.notEqual(engine.output(), source);
    } finally { capture.dispose(); }
});

test('microphone device choice is normalized independently of unused network parameters', () => {
    const settings = normalizeConnectionSettings({ mode: 'microphone', microphoneDeviceId: 'opaque-id',
        microphoneChannels: '2', port: '', name: 'Microphone' });
    assert.equal(settings.microphoneDeviceId, 'opaque-id');
    assert.equal(settings.microphoneChannels, 2);
    assert.throws(() => normalizeConnectionSettings({ mode: 'microphone', microphoneChannels: '0' }));
});

test('PCM and probe blocks reuse the capture budget check and obey a reduced limit', t => {
    for (const kind of ['microphone', 'probe']) {
        let now = 0;
        const capture = new CaptureService({ capacity: 10000, now: () => now });
        t.after(() => capture.dispose());
        const engine = new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '1' });
        engine.setAudioInput(true, 1, kind);
        const source = engine.pcmSource, probe = kind === 'probe';
        const samples = probe ? Float64Array.of(0.25, 0.5) : Float32Array.of(0.25, 0.5);
        capture.memory.reset();
        const meter = t.mock.method(capture.memory, 'measure');
        const send = first => capture.receiveAudio([samples], 1000 + first, 1000, probe
            ? { encoding: 'probe-f64', first, clock: 'host-observation' } : undefined);

        for (let first = 0; first < 20; first += samples.length) send(first);
        assert.equal(source.parser.frameCount, 20);
        assert.equal(source.frames.getValue(0, 19), 0.5);
        assert.equal(meter.mock.callCount(), 1);
        now = 251;
        send(20);
        assert.equal(meter.mock.callCount(), 2);
        capture.setMemoryLimit(1);
        send(22);
        assert.equal(source.parser.frameCount, 22);
        assert.equal(capture.paused, true);
        assert.ok(capture.memory.blockedReason);
    }
});

test('manual audio pause omits the paused PCM and separates the STFT windows', t => {
    const capture = new CaptureService({ capacity: 32 });
    t.after(() => capture.dispose());
    const engine = new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '2' });
    engine.setAudioInput(true);
    const { frames } = engine.pcmSource;
    const send = (first, values, missing = 0) => capture.receiveAudio([Float32Array.from(values)], 1000 + first,
        1000, { pcmEpoch: 1, stream: 'pcm', first, discontinuity: missing > 0, droppedFrames: missing });
    send(0, [1, 2, 3, 4]);
    capture.pause(true);
    send(4, [5, 6, 7, 8]);
    assert.deepEqual([...frames.copyChannel(0)], [1, 2, 3, 4]);
    capture.pause(false);
    assert.deepEqual([...frames.copyChannel(0)], [1, 2, 3, 4]);
    assert.deepEqual(frames.stftCuts, [4]);
    send(8, [9, 10]);
    assert.deepEqual([...frames.copyChannel(0)], [1, 2, 3, 4, 9, 10]);
    assert.deepEqual(frames.stftCuts, [4]);
    send(12, [13, 14], 2);
    assert.deepEqual([...frames.copyChannel(0)].slice(-4), [NaN, NaN, 13, 14]);
});

test('a jump in backend PCM sample positions leaves a break even without a device gap flag', t => {
    const capture = new CaptureService({ capacity: 32 });
    t.after(() => capture.dispose());
    const engine = new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '2' });
    engine.setAudioInput(true);
    const send = (first, ...values) => capture.receiveAudio([Float32Array.of(...values)], first, 1000,
        { pcmEpoch: 1, stream: 'pcm', first });
    send(10, 1, 2);
    send(16, 3, 4);
    assert.deepEqual(engine.pcmSource.frames.stftCuts, [2]);
});

test('an initial audio boundary without missing samples keeps the first STFT window usable', t => {
    const capture = new CaptureService({ capacity: 32 });
    t.after(() => capture.dispose());
    const engine = new DataEngine(capture, { mode: 'Raw_Data' }, { channelsCount: '2' });
    engine.setAudioInput(true);
    capture.receiveAudio([Float32Array.of(1, 2, 3)], 1000, 48000,
        { pcmEpoch: 1, stream: 'pcm', first: 0, discontinuity: true, droppedFrames: 0 });
    assert.deepEqual([...engine.pcmSource.frames.copyChannel(0)], [1, 2, 3]);
});

test('selected microphone endpoints share a clock and release their tracks independently', async () => {
    const { MicrophoneHub, MicrophoneEngine } = require('../microphoneEngine');
    const requests = [], tracks = [], processors = [];
    let graphs = 0, closed = 0;
    const hub = new MicrophoneHub({
        mediaDevices: {
            async getUserMedia({ audio }) {
                requests.push(audio);
                const track = { label: audio.deviceId.exact, stopped: false,
                    getSettings: () => ({ sampleRate: 16000, channelCount: 1, sampleSize: 16 }),
                    stop() { this.stopped = true; }, addEventListener() {} };
                tracks.push(track);
                return { getAudioTracks: () => [track], getTracks: () => [track] };
            }
        },
        createContext() {
            graphs++;
            return { sampleRate: 48000, currentTime: 0, destination: {},
                resume: async () => {}, close: async () => { closed++; },
                audioWorklet: { addModule: async () => {} },
                createMediaStreamSource: () => ({ connect() {}, disconnect() {} }) };
        },
        createWorklet() {
            const node = { port: { close() {} }, connect() {}, disconnect() {} };
            processors.push(node); return node;
        },
        wallNow: () => 1000
    });
    const first = new MicrophoneEngine(hub), second = new MicrophoneEngine(hub);
    const received = [];
    first.onAudio((channels, timestamp, rate) => received.push([channels[0][0], timestamp, rate]));
    const info = await Promise.all([first.connect('first'), second.connect('second')]);
    assert.deepEqual(requests.map(item => item.deviceId.exact), ['first', 'second']);
    assert.equal(graphs, 1);
    assert.deepEqual(info.map(item => [item.trackRate, item.sampleRate, item.channels]), [[16000, 48000, 1], [16000, 48000, 1]]);
    processors[0].port.onmessage({ data: { firstFrame: 480, channels: [Float32Array.of(0.25)] } });
    assert.deepEqual(received, [[0.25, 1010, 48000]]);
    await first.disconnect();
    assert.equal(tracks[0].stopped, true);
    assert.equal(tracks[1].stopped, false);
    assert.equal(closed, 0);
    await second.disconnect();
    assert.equal(tracks[1].stopped, true);
    assert.equal(closed, 1);
});
