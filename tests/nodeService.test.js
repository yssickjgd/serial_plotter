const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, writeFile, unlink, rmdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { request: httpRequest } = require('node:http');
const { WebSocket } = require('ws');
const { encodeAnalysisJob, decodeAnalysisJob, decodeV3Packet, encodeV3Packet, PythonBackendClient, PythonSource } = require('../v3Backend.js');
const { createBackendServer } = require('../backend/node_service.cjs');

test('new backend instances generate 23-letter access codes with case-sensitive pairing', async t => {
    const options = {
        captureFactory: () => ({ clear: async () => {} }),
        analysisFactory: () => ({ analysisKinds: [], dispose: async () => {} })
    };
    const first = createBackendServer(options), second = createBackendServer(options);
    t.after(() => Promise.all([first.close(), second.close()]));
    assert.ok(/^[A-Za-z]{23}$/.test(first.accessCode) && /^[A-Za-z]{23}$/.test(second.accessCode),
        'default access codes contain exactly 23 letters');
    assert.ok(first.accessCode !== second.accessCode, 'each backend generates a separate code');
    const head = first.accessCode[0], changed = head === head.toUpperCase() ? head.toLowerCase() : head.toUpperCase();
    const peer = { open: true };
    await assert.rejects(first.backend.pair(peer, { code: changed + first.accessCode.slice(1) }), { code: 'access-code' });
    const result = await first.backend.pair(peer, { code: first.accessCode });
    assert.ok(/^[A-Za-z0-9_-]{32}$/.test(result.session), 'session tokens keep their existing format');
});

async function fixture(t, options = {}) {
    const service = createBackendServer({
        accessCode: 'test-owner-code',
        captureFactory: () => ({ sources: () => [], close: async () => {}, clear: async () => {} }),
        analysisFactory: () => ({ analysisKinds: ['echo'], run: async task => task.result, dispose: async () => {} }),
        ...options
    });
    t.after(() => service.close());
    return { service, origin: await service.listen({ port: 0 }) };
}

async function connection(t, origin) {
    const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/api/v3/session', { origin });
    t.after(() => ws.terminate());
    await once(ws, 'open');
    let id = 0;
    const request = async (fields, bytes) => {
        const next = ++id;
        const result = new Promise(resolve => {
            const read = (data, binary) => {
                const { header: message, payload } = binary ? decodeV3Packet(data) : { header: JSON.parse(data) };
                if (message.id !== next) return;
                ws.off('message', read);
                resolve(payload === undefined ? message : { ...message, payload });
            };
            ws.on('message', read);
        });
        const header = { ...fields, id: next };
        ws.send(bytes ? encodeV3Packet(header, bytes, { align: true }) : JSON.stringify(header));
        return result;
    };
    const nextPacket = () => new Promise(resolve => {
        const read = (data, binary) => {
            if (!binary) return;
            const packet = decodeV3Packet(Uint8Array.from(data));
            if (Number.isInteger(packet.header.id)) return;
            ws.off('message', read);
            resolve(packet);
        };
        ws.on('message', read);
    });
    return { ws, request, nextPacket };
}

test('ELF import reads a path on the paired backend and shares the upload parser', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'plotter-elf-path-'));
    const path = join(folder, 'test firmware.elf');
    t.after(async () => { await unlink(path); await rmdir(folder); });
    const elf = Buffer.alloc(84);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(40, 18);
    elf.writeUInt32LE(1, 20);
    elf.writeUInt32LE(52, 28);
    elf.writeUInt16LE(52, 40);
    elf.writeUInt16LE(32, 42);
    elf.writeUInt16LE(1, 44);
    elf.writeUInt32LE(1, 52);
    elf.writeUInt32LE(0x20000000, 60);
    elf.writeUInt32LE(4, 72);
    elf.writeUInt32LE(2, 76);
    await writeFile(path, elf);
    const { origin } = await fixture(t);
    const client = await connection(t, origin);
    assert.equal((await client.request({ cmd: 'probe-inspect', path })).code, 'pair-required');
    assert.equal((await client.request({ cmd: 'pair', code: 'test-owner-code' })).ok, true);
    const local = await client.request({ cmd: 'probe-inspect', path });
    const upload = await client.request({ cmd: 'probe-inspect' }, elf);
    assert.equal(local.ok, true, local.error);
    assert.equal(upload.ok, true, upload.error);
    assert.deepEqual(local.payload, upload.payload);
    const info = JSON.parse(new TextDecoder().decode(local.payload));
    assert.deepEqual(info.ramRanges, [{ start: 0x20000000, end: 0x20000004 }]);
    assert.equal(info.variables, undefined);
    assert.equal((await client.request({ cmd: 'probe-variables', fingerprint: 'missing' })).code, 'probe-catalog-expired');
    const page = await client.request({ cmd: 'probe-variables', fingerprint: info.fingerprint });
    assert.equal(page.ok, true, page.error);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(page.payload)).entries, []);
    assert.equal((await client.request({ cmd: 'probe-variables', fingerprint: info.fingerprint, path: [-1] })).ok, false);
    assert.equal((await client.request({ cmd: 'probe-inspect', path: 'test firmware.elf' })).ok, false);
    assert.equal((await client.request({ cmd: 'probe-inspect', path: folder })).ok, false);
    assert.equal((await client.request({ cmd: 'probe-inspect', path }, elf)).ok, false);
});

test('V3 serves the existing page, negotiates its authenticated protocol and preserves numerical data', async t => {
    const { origin } = await fixture(t);
    const health = await (await fetch(origin + '/api/v3/health')).json();
    assert.equal(health.protocol, 3);
    assert.equal(health.engine, 'cpu');
    const page = await fetch(origin);
    assert.match(page.url, /engine=v3/);
    const markup = await page.text();
    assert.match(markup, /Scientific Plotter/);
    assert.equal(await (await fetch(origin + '/?engine=legacy')).text(), markup);
    assert.equal((await fetch(origin + '/bridge.html')).status, 404);
    assert.equal((await fetch(origin + '/v2/index.html')).status, 404);
    assert.equal((await fetch(origin + '/v2/dspWorker.mjs')).status, 200);
    assert.equal((await fetch(origin + '/backend/node_service.cjs')).status, 404);
    const client = await connection(t, origin);
    assert.equal((await client.request({ cmd: 'list' })).code, 'pair-required');
    assert.equal((await client.request({ cmd: 'pair', code: 'incorrect' })).code, 'access-code');
    const paired = await client.request({ cmd: 'pair', code: 'test-owner-code', captureReplay: true });
    assert.equal(paired.ok, true);
    assert.deepEqual(paired.analysisKinds, ['echo']);
    const headers = { Authorization: 'Bearer ' + paired.session, 'Content-Type': 'application/octet-stream', Origin: origin };
    const body = encodeAnalysisJob({ kind: 'echo', result: { values: Float64Array.of(1, NaN, Infinity), exact: 2n ** 60n } });
    const response = await fetch(origin + '/api/v3/analysis', { method: 'POST', headers, body });
    assert.equal(response.status, 200);
    assert.deepEqual(decodeAnalysisJob(await response.arrayBuffer()), { values: Float64Array.of(1, NaN, Infinity), exact: 2n ** 60n });
    assert.equal((await fetch(origin + '/api/v3/analysis', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body })).status, 403);
});

test('V3 delivers a bounded live STFT spectrum over the session with HTTP parity and fallback', async t => {
    const { createStftSubscriptions } = require('../backend/node_analysis_stft.cjs');
    const { origin } = await fixture(t, {
        analysisFactory: () => ({
            analysisKinds: ['spectrogram-open', 'spectrogram-read', 'spectrogram-close'],
            ...createStftSubscriptions(), dispose: async () => {}
        })
    });
    const client = await connection(t, origin);
    const paired = await client.request({ cmd: 'pair', code: 'test-owner-code' });
    assert.equal(paired.stftReadSocket, true);
    const headers = { Authorization: 'Bearer ' + paired.session, 'Content-Type': 'application/octet-stream', Origin: origin };
    const post = async task => decodeAnalysisJob(await (await fetch(origin + '/api/v3/analysis', {
        method: 'POST', headers, body: encodeAnalysisJob(task)
    })).arrayBuffer());
    const { subscriptionId } = await post({ kind: 'spectrogram-open', sourceKey: 'test-audio', sampleRate: 48000,
        windowPoints: 256, overlapPercent: 75 });
    const task = { kind: 'spectrogram-read', subscriptionId, first: 0, latestFirst: 0,
        values: Float32Array.from({ length: 256 }, (_, index) => Math.sin(2 * Math.PI * index / 16)) };
    const socketRead = input => client.request({ cmd: 'spectrogram-read' }, new Uint8Array(encodeAnalysisJob(input)));
    const expected = await post(task);
    const actual = await socketRead(task);
    assert.equal(actual.ok, true);
    assert.deepEqual(decodeAnalysisJob(actual.payload), expected);
    const cut = { ...task, first: 256, latestFirst: 256, cuts: [44] };
    const cutResult = await socketRead(cut);
    assert.equal(cutResult.ok, true, cutResult.error);
    assert.deepEqual(decodeAnalysisJob(cutResult.payload), await post(cut));
    assert.equal((await socketRead({ ...task, latestFirst: undefined, requestFirst: 0, requestEnd: 256 })).code, 'spectrogram-read-http');
    assert.equal((await socketRead({ ...task, values: new Float32Array(65536) })).code, 'spectrogram-read-http');
    await post({ kind: 'spectrogram-close', subscriptionId });
    assert.equal((await socketRead(task)).code, 'spectrogram-subscription-stale');
});

test('V3 releases an STFT subscription when its HTTP response is abandoned', { timeout: 5000 }, async t => {
    const started = Promise.withResolvers(), finish = Promise.withResolvers(), closed = Promise.withResolvers();
    t.after(() => finish.resolve());
    const { origin } = await fixture(t, {
        analysisFactory: () => ({
            analysisKinds: ['spectrogram-open', 'spectrogram-close'],
            async run(task) {
                if (task.kind === 'spectrogram-close') { closed.resolve(task.subscriptionId); return {}; }
                started.resolve();
                await finish.promise;
                return { subscriptionId: 'abandoned' };
            },
            dispose: async () => {}
        })
    });
    const client = await connection(t, origin);
    const paired = await client.request({ cmd: 'pair', code: 'test-owner-code' });
    const req = httpRequest(origin + '/api/v3/analysis', { method: 'POST', headers: {
        Authorization: 'Bearer ' + paired.session, 'Content-Type': 'application/octet-stream', Origin: origin
    } });
    req.on('error', () => {});
    t.after(() => req.destroy());
    req.end(Buffer.from(encodeAnalysisJob({ kind: 'spectrogram-open' })));
    await started.promise;
    const disconnected = new Promise(resolve => req.once('close', resolve));
    req.destroy();
    await disconnected;
    await new Promise(resolve => setImmediate(resolve));
    finish.resolve();
    assert.equal(await closed.promise, 'abandoned');
});

test('two fixed 48 kHz STFT channels recover from 80 same-session disconnects without leaving subscriptions',
    { timeout: 30000 }, async t => {
        const { StftStreamView } = require('../spectrogramPlot');
        const { FrameBuffer } = require('../frameBuffer');
        const { createStftSubscriptions } = require('../backend/node_analysis_stft.cjs');
        const subscriptions = new Set(), reasons = new Map();
        let opens = 0, closes = 0, peak = 0;
        let allClosed;
        const { origin } = await fixture(t, {
            analysisFactory: () => {
                const kernel = createStftSubscriptions();
                return { analysisKinds: ['spectrogram-open', 'spectrogram-read', 'spectrogram-close'],
                    async run(task) {
                        const result = kernel.run(task);
                        if (task.kind === 'spectrogram-open') {
                            subscriptions.add(result.subscriptionId);
                            opens++;
                            peak = Math.max(peak, subscriptions.size);
                        } else if (task.kind === 'spectrogram-close' && subscriptions.delete(task.subscriptionId)) {
                            closes++;
                            if (!subscriptions.size) allClosed?.resolve();
                        }
                        return result;
                    },
                    dispose: async () => subscriptions.clear() };
            }
        });
        const backend = new PythonBackendClient({ WebSocketClass: WebSocket,
            // End each HTTP exchange with the fixture instead of leaving keep-alive timers in Node's shared fetch pool.
            fetchRequest: (url, options) => fetch(url, {
                ...options, headers: { ...options?.headers, Connection: 'close' }
            }) });
        t.after(() => backend.socket?.terminate());
        await backend.bind(origin, 'test-owner-code');
        const { session } = backend;
        const sampleRate = 48000, tones = [1500, 3000];
        const frames = new FrameBuffer(2, 2048), redraw = [];
        const views = tones.map((_, channel) => new StftStreamView({ backend }, () => redraw[channel]?.()));
        const settings = tones.map((_, channel) => ({ channel, viewMode: 'spectrogram', stftWindowPoints: 512,
            stftWindow: 'hann', stftRemoveDc: true }));
        let position = 0;
        function append(count) {
            const channels = tones.map(tone => Float32Array.from({ length: count }, (_, i) =>
                Math.sin(2 * Math.PI * tone * (position + i) / sampleRate)));
            frames.appendAudio(channels, position * 1000 / sampleRate, 1000 / sampleRate, position);
            position += count;
        }
        function draw(channel) {
            const done = Promise.withResolvers();
            redraw[channel] = done.resolve;
            views[channel].update(frames, frames.length, index => ({ rate: sampleRate,
                time: frames.frameOrdinalAt(index) / sampleRate }), settings[channel], null, null, 2048, 0, false);
            return views[channel].request ? done.promise : Promise.resolve();
        }
        async function disconnect() {
            const ended = once(backend.socket, 'close');
            backend.socket.close();
            await ended;
            assert.equal(backend.state, 'offline');
        }
        async function drawAndCheck() {
            await Promise.all(views.map(async (view, channel) => {
                for (let attempt = 0; attempt < 8; attempt++) {
                    await draw(channel);
                    if (view.error || view.stream.liveColumn?.first + view.stream.windowPoints === frames.appendedFrames) break;
                }
            }));
            for (const [channel, view] of views.entries()) {
                assert.equal(view.error, '', `channel ${channel}`);
                assert.ok(view.stream.liveColumn, `channel ${channel} received an STFT column`);
                const { magnitude } = view.stream.liveColumn;
                const bin = Math.round(tones[channel] * view.stream.fftSize / sampleRate);
                assert.ok(magnitude[bin] > .9, `channel ${channel} retained its tone`);
                assert.equal(view.stream.liveColumn.first + view.stream.windowPoints, frames.appendedFrames);
            }
        }

        append(1024);
        await drawAndCheck();
        const scenarios = ['windowPoints', 'windowType', 'bufferGeneration', 'reconnectOnly'];
        for (let cycle = 0; cycle < 80; cycle++) {
            const previous = views.map(view => view.stream.subscriptionId);
            await disconnect();
            const reason = scenarios[cycle % scenarios.length];
            let changed;
            switch (reason) {
                case 'windowPoints':
                    settings[0].stftWindowPoints = settings[0].stftWindowPoints === 512 ? 256 : 512;
                    changed = [0]; break;
                case 'windowType':
                    settings[1].stftWindow = settings[1].stftWindow === 'hann' ? 'rectangular' : 'hann';
                    changed = [1]; break;
                case 'bufferGeneration':
                    frames.clear(); append(1024);
                    changed = [0, 1]; break;
                default:
                    append(128);
                    changed = [];
            }
            reasons.set(reason, (reasons.get(reason) ?? 0) + changed.length);
            await Promise.all(views.map((_, channel) => draw(channel)));
            assert.equal(subscriptions.size, 2, `cycle ${cycle} retained both server subscriptions while offline`);
            await backend.bind(origin);
            assert.equal(backend.session, session);
            await drawAndCheck();
            assert.equal(subscriptions.size, 2, `cycle ${cycle} retained only the two active subscriptions`);
            for (const [channel, view] of views.entries()) {
                const active = view.stream.subscriptionId;
                assert.equal(active !== previous[channel], changed.includes(channel), `cycle ${cycle}, channel ${channel}`);
                assert.ok(subscriptions.has(active));
            }
        }
        assert.deepEqual([...reasons.values()], [20, 20, 40, 0]);
        assert.deepEqual({ opens, closes, peak }, { opens: 82, closes: 80, peak: 2 });

        allClosed = Promise.withResolvers();
        await disconnect();
        views.forEach(view => view.clear());
        await backend.bind(origin);
        await allClosed.promise;
        await backend.flushStftClosures();
        assert.equal(subscriptions.size, 0);
        assert.equal(closes, 82);
        assert.equal(backend.stftClosures.ids.size, 0);
    });

test('STFT close retries when the socket changes before acknowledgement and stays scoped to its session', async () => {
    const firstClose = Promise.withResolvers(), calls = [];
    const reply = result => new Response(encodeAnalysisJob(result));
    const backend = new PythonBackendClient({ async fetchRequest(_url, { headers, body }) {
        calls.push({ session: headers.Authorization, ...decodeAnalysisJob(body) });
        return calls.length === 1 ? firstClose.promise : reply({});
    } });
    Object.assign(backend, { base: 'http://127.0.0.1:7820', session: 'first-session', socket: {} });
    backend.setState('bound');
    const close = backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId: 'retry' });
    backend.socket = null;
    backend.setState('offline');
    backend.socket = {};
    backend.setState('bound');
    await backend.runAnalysis({ kind: 'spectrogram-open' });
    firstClose.resolve(reply({}));
    await close;
    assert.deepEqual(calls.map(task => task.kind), ['spectrogram-close', 'spectrogram-close', 'spectrogram-open']);
    assert.equal(calls[1].subscriptionId, 'retry');

    backend.socket = null;
    backend.setState('offline');
    await backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId: 'old-session' });
    backend.session = 'new-session';
    backend.socket = {};
    backend.setState('bound');
    await backend.runAnalysis({ kind: 'spectrogram-open' });
    assert.deepEqual(calls.slice(3), [{ session: 'Bearer new-session', kind: 'spectrogram-open' }]);
});

test('STFT closes resume after a busy reconnect without any new plot work', async t => {
    const calls = [];
    const backend = new PythonBackendClient({ async fetchRequest(_url, { body }) {
        calls.push(decodeAnalysisJob(body));
        if (calls.length === 1) return Response.json({ code: 'busy', error: '后台任务过多' }, { status: 429 });
        return new Response(encodeAnalysisJob({}));
    } });
    t.after(() => backend.setState('offline'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    Object.assign(backend, { base: 'http://127.0.0.1:7820', session: 'same-session' });
    backend.setState('offline');
    const close = { kind: 'spectrogram-close', subscriptionId: 'released-view' };
    await backend.runAnalysis(close);
    backend.socket = {};
    backend.setState('bound');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [close]);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [close, close]);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
});

test('an STFT open reply delivered after disconnect can still release its subscription on reconnect', async () => {
    const response = Promise.withResolvers(), closed = Promise.withResolvers();
    const backend = new PythonBackendClient({ async fetchRequest(_url, { body }) {
        const task = decodeAnalysisJob(body);
        if (task.kind === 'spectrogram-open') return response.promise;
        closed.resolve(task.subscriptionId);
        return new Response(encodeAnalysisJob({}));
    } });
    Object.assign(backend, { base: 'http://127.0.0.1:7820', session: 'same-session', socket: {} });
    backend.setState('bound');
    const opening = backend.runAnalysis({ kind: 'spectrogram-open' });
    backend.socket = null;
    backend.setState('offline');
    response.resolve(new Response(encodeAnalysisJob({ subscriptionId: 'late-reply' })));
    const { subscriptionId } = await opening;
    await backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId });
    backend.socket = {};
    backend.setState('bound');
    assert.equal(await closed.promise, 'late-reply');
});

test('V3 prepares workspace sample references from authenticated capture before dispatch', async t => {
    const calls = [], reads = [], samples = Float32Array.of(.125, -.25);
    const { origin } = await fixture(t, {
        captureFactory: () => ({
            readWorkspaceBatch(batch, budget) {
                reads.push({ reference: batch.captureRead, budget });
                if (batch.captureRead.epoch !== 4) return null;
                return { ...batch, captureSlices: [{ first: 0, end: 2, width: 4, channels: 1,
                    bytes: new Uint8Array(samples.buffer) }] };
            },
            close: async () => {}, clear: async () => {}
        }),
        analysisFactory: () => ({
            analysisKinds: ['workspace-sync'],
            run: async task => { calls.push(task); return { samples: task.sources[0].captureSlices[0].bytes }; },
            dispose: async () => {}
        })
    });
    const client = await connection(t, origin);
    const paired = await client.request({ cmd: 'pair', code: 'test-owner-code' });
    assert.equal(paired.workspaceCaptureReads, true);
    const headers = { Authorization: 'Bearer ' + paired.session, 'Content-Type': 'application/octet-stream', Origin: origin };
    const batch = { id: 'primary', frames: new Float64Array(10),
        captureRead: { stream: 'stream', epoch: 4, first: 0, end: 2 } };
    const post = source => fetch(origin + '/api/v3/analysis', { method: 'POST', headers,
        body: encodeAnalysisJob({ kind: 'workspace-sync', operation: 'collect', sources: [source] }) });
    const response = await post(batch);
    assert.equal(response.status, 200);
    assert.deepEqual(decodeAnalysisJob(await response.arrayBuffer()).samples, new Uint8Array(samples.buffer));
    assert.equal(reads[0].budget, 32 * 1048576);
    const browserSlice = { ...batch, captureSlices: [] };
    assert.equal((await post(browserSlice)).status, 400);
    const stale = await post({ ...batch, captureRead: { ...batch.captureRead, epoch: 5 } });
    assert.equal(stale.status, 400);
    assert.equal((await stale.json()).code, 'workspace-capture-stale');
    assert.equal(calls.length, 1);
    assert.equal(paired.workspaceCollectSocket, true);
    const reply = await client.request({ cmd: 'workspace-collect' }, new Uint8Array(encodeAnalysisJob({
        kind: 'workspace-sync', operation: 'collect', sources: [batch], cutoff: 1000, since: { token: 'live' }
    })));
    assert.equal(reply.ok, true, reply.error);
    assert.deepEqual(decodeAnalysisJob(reply.payload).samples, new Uint8Array(samples.buffer));
    assert.equal(calls.length, 2);
    assert.equal((await client.request({ cmd: 'workspace-collect' }, new Uint8Array(encodeAnalysisJob({ kind: 'echo' })))).ok, false);
});

test('V3 protects active sessions, resumes disconnected owners and releases over HTTP', async t => {
    const logs = [];
    let closedSources = 0;
    const { origin } = await fixture(t, { captureFactory: undefined, log: message => logs.push(message),
        openTransport: async (_settings, { onStatus }) => {
            onStatus('connected');
            return { close: async () => { closedSources++; } };
        } });
    const owner = await connection(t, origin);
    const paired = await owner.request({ cmd: 'pair', code: 'test-owner-code' });
    const opened = await owner.request({ cmd: 'open', source: 'serial-a', settings: { mode: 'serial', path: 'COM3',
        name: '测试串口', baudRate: 115200 } });
    assert.equal(opened.ok, true);
    assert.equal(logs.filter(line => line.includes('COM3') && line.includes('已连接')).length, 1);
    const second = await connection(t, origin);
    assert.equal((await second.request({ cmd: 'pair', code: 'test-owner-code', takeover: true })).code, 'workspace-busy');
    const closed = once(owner.ws, 'close');
    owner.ws.close();
    await closed;
    assert.equal((await second.request({ cmd: 'pair', code: 'test-owner-code' })).code, 'workspace-reserved');
    assert.equal(closedSources, 0);
    assert.ok(logs.some(line => line.includes('浏览器连接已断开') && line.includes('保留会话')));
    const resumed = await second.request({ cmd: 'pair', resume: paired.session, captureReplay: true });
    assert.equal(resumed.session, paired.session);
    assert.ok(logs.some(line => line.includes('会话已恢复')));
    const done = once(second.ws, 'close');
    assert.equal((await fetch(origin + '/api/v3/release', { method: 'POST',
        headers: { Authorization: 'Bearer ' + paired.session, Origin: origin } })).status, 204);
    await done;
    assert.equal(closedSources, 1);
    assert.ok(logs.some(line => line.includes('COM3') && line.includes('已断开')));
    assert.ok(logs.some(line => line.includes('退出登录') && line.includes('会话已释放')));
    assert.ok(logs.every(line => !line.includes(paired.session) && !line.includes('test-owner-code')));
    const next = await connection(t, origin);
    const fresh = await next.request({ cmd: 'pair', code: 'test-owner-code' });
    assert.ok(fresh.session);
    assert.notEqual(fresh.session, paired.session);
});

test('audio endpoint invalidation reopens the source and keeps sample positions and the gap', async t => {
    const drivers = [], released = [];
    const { service, origin } = await fixture(t, { captureFactory: undefined, openTransport: async (settings, callbacks) => {
        const id = drivers.push(callbacks);
        assert.equal(settings.audioDeviceId, '');
        return { info: { name: 'Default endpoint ' + id, sampleRate: 48000, channelCount: 1 },
            close: async () => { released.push(id); } };
    } });
    const owner = await connection(t, origin);
    assert.equal((await owner.request({ cmd: 'pair', code: 'test-owner-code' })).ok, true);
    const { backend } = service;
    const { stream } = await backend.open('microphone', { mode: 'microphone', audioDeviceId: '' });
    const source = backend.sources.get('microphone'), pcm = new Float32Array([1, 2]);
    drivers[0].onAudio(0, 48000, pcm, 1);
    drivers[0].onStatus('error', Object.assign(new Error('GetBuffer (0x88890004)'), { hresult: 0x88890004 }));
    assert.equal(source.state, 'reconnecting');
    await source.recovery;
    assert.equal(drivers.length, 2);
    assert.deepEqual(released, [1]);
    assert.equal(source.stream, stream);
    assert.equal(source.state, 'connected');
    assert.equal(source.detail.label, 'Default endpoint 2');
    drivers[0].onAudio(2, 48000, pcm, 1);
    await backend.command({ cmd: 'visibility', source: 'microphone', visible: false });
    drivers[1].onAudio(0, 48000, pcm, 1);
    await backend.command({ cmd: 'visibility', source: 'microphone', visible: true });
    const cutoff = source.captureAfter;
    drivers[1].onAudio(0, 48000, pcm, 1, { timestamp: cutoff - 1 });
    drivers[1].onAudio(0, 48000, pcm, 1, { timestamp: cutoff });
    const journal = backend.capture.journal;
    const { header: last } = decodeV3Packet(journal.packetAt(stream, journal.head(stream)));
    assert.equal(last.first, 2);
    assert.equal(last.discontinuity, true);
    assert.equal(source.sequence, 4);
    assert.equal(source.captureCounts.audioFrames, 4);
    assert.ok(backend.connectionEvents.some(event => event.type === 'source-reconnecting' && /88890004/.test(event.detail)));
    assert.ok(backend.connectionEvents.some(event => event.type === 'source-reconnected'));
});

test('serial recovery retries the configured port and manual close cancels another recovery', async t => {
    const drivers = [], released = [], paths = [];
    const { service } = await fixture(t, { captureFactory: undefined, openTransport: async ({ path }, callbacks) => {
        const id = paths.push(path);
        if (id === 2) throw new Error('Port temporarily absent');
        drivers.push(callbacks);
        return { close: async () => { released.push(id); } };
    } });
    const { backend } = service;
    const { stream } = await backend.open('serial', { mode: 'serial', path: 'COM518',
        arrayFormat: { revision: 1, format: { header: [0xAB], footer: [], channels: 1, type: 'uint16', littleEndian: true } } });
    const source = backend.sources.get('serial');
    drivers[0].onBytes(Buffer.from([0xAB, 2]));
    drivers[0].onStatus('disconnected');
    assert.equal(source.state, 'reconnecting');
    await source.recovery;
    drivers[1].onBytes(Buffer.from([3]));
    assert.equal(source.captureCounts.arrayRecords ?? 0, 0, 'a partial frame must not bridge a reconnect');
    drivers[1].onBytes(Buffer.from([0xAB, 4, 5]));
    assert.equal(source.stream, stream);
    assert.equal(source.sequence, 6);
    assert.equal(source.captureCounts.arrayRecords, 1);
    assert.deepEqual(paths, ['COM518', 'COM518', 'COM518']);
    assert.deepEqual(released, [1]);
    assert.equal(source.state, 'connected');
    drivers[1].onStatus('disconnected');
    await backend.closeSource('serial', true);
    assert.deepEqual(released, [1, 3]);
    assert.equal(paths.length, 3);
    assert.equal(backend.retired.get('serial').state, 'disconnected');
});

test('connection diagnostics survive a page reconnect and distinguish driver faults from requested closes', async t => {
    const drivers = new Map();
    const { origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async (settings, callbacks) => {
            drivers.set(settings.name, callbacks);
            return { close: async () => {} };
        } });
    const owner = await connection(t, origin);
    const { session } = await owner.request({ cmd: 'pair', code: 'test-owner-code' });
    for (const [source, name] of [['input', '麦克风'], ['output', '扬声器']]) {
        const opened = await owner.request({ cmd: 'open', source, settings: { mode: 'microphone', name } });
        assert.equal(opened.ok, true, opened.error);
    }
    drivers.get('麦克风').onStatus('error', 'WASAPI read error');
    drivers.get('麦克风').onStatus('disconnected');
    await owner.request({ cmd: 'close', source: 'output', reason: 'settings-change' });
    const closed = once(owner.ws, 'close');
    owner.ws.close(1001);
    await closed;
    const next = await connection(t, origin);
    assert.equal((await next.request({ cmd: 'pair', resume: session })).ok, true);
    const { connectionEvents: events, processMemory } = await next.request({ cmd: 'capture-diagnostics' });
    assert.equal(processMemory, undefined);
    const profiled = await next.request({ cmd: 'capture-diagnostics', memory: true });
    for (const key of ['rss', 'heapUsed', 'external', 'arrayBuffers']) assert.ok(profiled.processMemory?.[key] > 0);
    assert.ok(events.some(e => e.type === 'source-error' && e.source === 'input' && e.detail === 'WASAPI read error'));
    assert.ok(events.some(e => e.type === 'source-close-request' && e.source === 'output' && e.detail === 'settings-change'));
    assert.ok(events.some(e => e.type === 'session-detached' && e.closeCode === 1001));
    assert.equal(events.at(-1).type, 'session-resumed');
    assert.ok(events.every(e => Number.isSafeInteger(e.timestamp)));
    assert.ok(!JSON.stringify(events).includes(session));
});

test('V3 captures aligned array values and replays retained data before live events', async t => {
    const drivers = [];
    const { origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async (settings, callbacks) => {
            drivers.push(callbacks);
            return { send: async () => {}, close: async () => {} };
        } });
    const first = await connection(t, origin);
    const paired = await first.request({ cmd: 'pair', code: 'test-owner-code', captureReplay: true });
    const opened = await first.request({ cmd: 'open', source: 'serial-a', settings: { mode: 'serial',
        arrayFormat: { revision: 2, format: {
            header: [171], footer: [], channels: 1, type: 'uint16', littleEndian: true
        } } } });
    assert.equal(opened.ok, true, opened.error);
    const packet = first.nextPacket();
    drivers[0].onBytes(Buffer.of(171, 21, 2));
    const { header, payload } = await packet;
    assert.equal(header.array.revision, 2);
    assert.equal((payload.byteOffset + header.array.valuesStart) % 8, 0);
    assert.equal(new DataView(payload.buffer, payload.byteOffset).getFloat64(header.array.valuesStart, true), 533);
    first.ws.close();
    await once(first.ws, 'close');
    drivers[0].onBytes(Buffer.of(171, 22, 2));
    const owner = await connection(t, origin);
    const reply = await owner.request({ cmd: 'pair', resume: paired.session, captureReplay: true });
    assert.equal(reply.captureReplay.pending, true);
    const recovered = await owner.request({ cmd: 'capture-replay', cursors: { [opened.stream]: header.cursor } });
    assert.equal(recovered.live, true, recovered.error);
    const prior = decodeV3Packet(recovered.payload.subarray(0, recovered.lengths[0]));
    assert.deepEqual(Array.from(prior.payload.subarray(0, 3)), [171, 22, 2]);
    const latest = owner.nextPacket();
    drivers[0].onBytes(Buffer.of(171, 23, 2));
    assert.equal((await latest).header.cursor, recovered.cursors[opened.stream] + 1);
});

test('V3 resumes a short audio history in the first batch alongside a larger serial backlog', async t => {
    const drivers = new Map();
    const { origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async ({ mode }, callbacks) => {
            drivers.set(mode, callbacks);
            return { close: async () => {} };
        } });
    const client = new PythonBackendClient({ WebSocketClass: class extends WebSocket {
        constructor(url) { super(url, { origin }); }
    } });
    t.after(() => client.socket?.terminate());
    const serial = new PythonSource(client, 'serial'), audio = new PythonSource(client, 'audio');
    const bytes = [], samples = [], progress = [];
    serial.onData(data => bytes.push(...data));
    audio.onAudio((channels, timestamp, rate, { first }) => samples.push([first, ...channels[0]]));
    client.onCaptureReplay = state => {
        if (state) progress.push({ ...state, samples: samples.length });
    };
    await client.bind(origin, 'test-owner-code');
    await serial.connect({ mode: 'serial' });
    await audio.connect({ mode: 'audio' });
    for (let i = 0; (!serial.lastCursor || !audio.lastCursor) && i < 20; i++)
        await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(serial.lastCursor && audio.lastCursor);
    const socket = client.socket;
    socket.close();
    await once(socket, 'close');

    for (let i = 0; i < 200; i++) drivers.get('serial').onBytes(Buffer.of(i));
    drivers.get('audio').onAudio(0, 48000, Float32Array.of(0.25), 1);
    drivers.get('audio').onAudio(1, 48000, Float32Array.of(0.5), 1);

    await client.bind(origin);
    assert.deepEqual(progress, [{ processed: 128, pending: 74, samples: 2 }]);
    assert.deepEqual(bytes, Array.from({ length: 200 }, (_, i) => i));
    assert.deepEqual(samples, [[0, 0.25], [1, 0.5]]);
});

test('short bursts of small capture messages can queue while the transport remains bounded', async t => {
    const { origin, service } = await fixture(t);
    const client = await connection(t, origin);
    await client.request({ cmd: 'pair', code: 'test-owner-code', captureReplay: true });
    const peer = service.backend.owner, closing = once(client.ws, 'close');
    peer.socket.send = () => {}; // Hold the send callback to model a temporarily busy transport.
    for (let i = 0; i < 64; i++) service.backend.publish({ event: 'test' });
    assert.equal(peer.depth, 64);
    assert.equal(service.backend.overflows, 0);
    for (let i = 64; i <= 256; i++) service.backend.publish({ event: 'test' });
    assert.equal(service.backend.overflows, 1);
    const [code] = await closing;
    assert.equal(code, 1013);
});

test('probe open and reconnect normalize legacy snapshot settings before dispatch', async t => {
    const opened = [];
    const service = createBackendServer({
        accessCode: 'test-owner-code',
        openTransport: async settings => { opened.push(settings); return { close: async () => {} }; }
    });
    t.after(() => service.close());
    const backend = service.backend;
    await backend.pair({ open: true, send: () => true }, { code: 'test-owner-code' });
    const settings = { mode: 'probe', probeTarget: 'stm32h7x', probeRate: 1000,
        probeVariables: [{ id: 'tick', name: 'uwTick', address: 0x20000000, type: 'uint32' }] };
    const legacy = { ...settings, probeMode: 'snapshot', probeSnapshotAddress: 0x20001000, probeLayoutId: 7, probeBatchSize: 8 };
    const first = await backend.open('primary', legacy);
    await backend.closeSource('primary', true);
    const second = await backend.open('primary', settings);
    assert.equal(first.stream, second.stream, 'dropping obsolete fields preserves the direct acquisition stream');
    assert.equal(opened.length, 2);
    assert.deepEqual(opened[0], opened[1]);
    assert.deepEqual(opened[0].probeVariables, settings.probeVariables);
    for (const key of ['probeMode', 'probeSnapshotAddress', 'probeLayoutId', 'probeBatchSize'])
        assert.equal(Object.hasOwn(opened[0], key), false, key);
});

test('probe stats report driver bytes and accepted frames independently of replay and rendering', async t => {
    const drivers = new Map();
    const { origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async (settings, callbacks) => {
            const driver = { callbacks, bytes: 0 };
            drivers.set(settings.mode, driver);
            return { close: async () => {}, captureDiagnostics: () => ({ receivedBytes: driver.bytes }) };
        } });
    const client = await connection(t, origin);
    assert.equal((await client.request({ cmd: 'probe-stats' })).code, 'pair-required');
    await client.request({ cmd: 'pair', code: 'test-owner-code' });
    const openProbe = () => client.request({ cmd: 'open', source: 'imu', settings: { mode: 'probe' } });
    await openProbe();
    await client.request({ cmd: 'open', source: 'serial', settings: { mode: 'serial' } });
    const push = (driver, bytes, first, count) => {
        driver.bytes += bytes;
        driver.callbacks.onSamples({ first, count, rate: 1000, channelCount: 1, clock: 'host-observation',
            timestamps: Float64Array.from({ length: count }, () => Date.now()), values: new Float64Array(count),
            droppedFrames: 10 });
    };
    const read = async () => {
        const result = await client.request({ cmd: 'probe-stats' });
        assert.equal(result.ok, true, result.error);
        assert.ok(Number.isFinite(result.observedAt));
        assert.deepEqual(Object.keys(result.sources), ['imu']);
        return result.sources.imu;
    };
    push(drivers.get('probe'), 256, 10, 2);
    const first = await read();
    assert.deepEqual([first.receivedBytes, first.frames, first.active], [256, 2, true]);

    await client.request({ cmd: 'visibility', source: 'imu', visible: false });
    assert.deepEqual(await read(), { ...first, active: false });
    await client.request({ cmd: 'close', source: 'imu' });
    assert.deepEqual(await read(), { ...first, active: false });

    await openProbe();
    push(drivers.get('probe'), 128, 0, 1);
    const resumed = await read();
    assert.deepEqual([resumed.receivedBytes, resumed.frames, resumed.active], [384, 3, true]);
    assert.notEqual(resumed.revision, first.revision);
    await client.request({ cmd: 'capture-clear' });
    const cleared = await read();
    assert.deepEqual([cleared.receivedBytes, cleared.frames], [0, 0]);
    assert.notEqual(cleared.revision, resumed.revision);
    push(drivers.get('probe'), 96, 1, 1);
    const afterClear = await read();
    assert.deepEqual([afterClear.receivedBytes, afterClear.frames], [96, 1]);
});

test('closing the capture gate omits paused serial and PCM from backend history', async t => {
    const drivers = new Map();
    const { service, origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async ({ mode }, callbacks) => {
            drivers.set(mode, callbacks);
            return { close: async () => {} };
        } });
    const client = new PythonBackendClient({ WebSocketClass: class extends WebSocket {
        constructor(url) { super(url, { origin }); }
    } });
    t.after(() => client.socket?.terminate());
    const serial = new PythonSource(client, 'serial'), audio = new PythonSource(client, 'audio');
    await client.bind(origin, 'test-owner-code');
    await serial.connect({ mode: 'serial' });
    audio.setCaptureVisible(false);
    await audio.connect({ mode: 'audio' });
    assert.equal(service.backend.sources.get('audio').visible, false);
    const counts = async id => (await client.request({ cmd: 'capture-diagnostics' })).header.sources[id].capture;
    const presentAudio = (i, timestamp) => drivers.get('audio').onAudio(i, 48000, Float32Array.of(i), 1, { timestamp });
    drivers.get('serial').onBytes(Buffer.of(1));
    serial.setCaptureVisible(false);
    assert.equal((await counts('serial')).archivedEvents, 2);
    const timestamp = Date.now();
    drivers.get('serial').onBytes(Buffer.of(2));
    presentAudio(4, timestamp);
    serial.setCaptureVisible(true);
    audio.setCaptureVisible(true);
    assert.equal((await counts('serial')).archivedEvents, 2);
    drivers.get('serial').onBytes(Buffer.of(3));
    presentAudio(5, timestamp - 1);
    presentAudio(6, Date.now());
    const { streams } = service.backend.capture.diagnostics();
    assert.equal(streams[serial.stream].retainedFrames, 2);
    assert.equal(streams[audio.stream].retainedFrames, 1);
    const retained = service.backend.capture.replay({ [audio.stream]: 0 }, service.backend.retainedSources());
    const last = retained.header.lengths.at(-1);
    const offset = retained.payload.byteLength - Math.ceil(last / 8) * 8;
    assert.equal(decodeV3Packet(retained.payload.subarray(offset, offset + last)).header.first, 6);
});

test('clearing capture rejects delayed PCM from before the cut and retains fresh serial and PCM', async t => {
    const drivers = new Map();
    const { service, origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async ({ mode }, callbacks) => {
            drivers.set(mode, callbacks);
            return { close: async () => {} };
        } });
    const client = await connection(t, origin);
    await client.request({ cmd: 'pair', code: 'test-owner-code', captureReplay: true, captureFeed: true });
    const serial = await client.request({ cmd: 'open', source: 'serial', settings: { mode: 'serial' } });
    const audio = await client.request({ cmd: 'open', source: 'audio', settings: { mode: 'audio' } });
    const stamp = Date.now() - 100;
    const sendPcm = (first, timestamp) => drivers.get('audio').onAudio(first, 48000, Float32Array.of(first), 1, { timestamp });
    drivers.get('serial').onBytes(Buffer.of(1));
    sendPcm(0, stamp);

    assert.equal((await client.request({ cmd: 'capture-clear', reason: 'manual' })).ok, true);
    const { connectionEvents } = await client.request({ cmd: 'capture-diagnostics' });
    const [start, complete] = connectionEvents.slice(-2);
    assert.deepEqual([start.type, complete.type], ['capture-clear-start', 'capture-clear-complete']);
    assert.equal(start.detail, 'manual');
    assert.equal(complete.detail, 'manual');
    assert.ok(complete.timestamp >= start.timestamp && complete.elapsedMs >= 0);
    const capture = service.backend.capture;
    assert.equal(capture.diagnostics().streams[serial.stream].retainedFrames, 0);
    assert.equal(capture.diagnostics().streams[audio.stream].retainedFrames, 0);
    sendPcm(1, stamp + 1);
    drivers.get('serial').onBytes(Buffer.of(2));
    sendPcm(2, Date.now());
    const batch = capture.replay({ [serial.stream]: 0, [audio.stream]: 0 }, service.backend.retainedSources(),
        { respectClear: true });
    assert.deepEqual(batch.header.gaps, []);
    const packets = [];
    let offset = 0;
    for (const length of batch.header.lengths) {
        packets.push(decodeV3Packet(batch.payload.subarray(offset, offset + length)));
        offset += Math.ceil(length / 8) * 8;
    }
    assert.deepEqual(packets.map(({ header, payload }) => header.event === 'pcm' ? header.first :
        Array.from(payload.subarray(0, 1))), [[2], 2]);
});

test('a slow subscriber draws from both retained sources without disconnecting or losing capture cursors', { timeout: 8000 }, async t => {
    const drivers = new Map();
    const { service, origin } = await fixture(t, { captureFactory: undefined,
        openTransport: async ({ path }, callbacks) => {
            drivers.set(path, callbacks);
            return { close: async () => {} };
        } });
    const client = new PythonBackendClient({ WebSocketClass: class extends WebSocket {
        constructor(url) { super(url, { origin }); }
    } });
    t.after(() => client.socket?.terminate());
    const received = [[], []], restored = [], gaps = [];
    const sources = received.map((values, i) => {
        const source = new PythonSource(client, 'serial-' + i);
        source.onData(data => values.push(new DataView(data.buffer, data.byteOffset).getUint32(0, true)));
        source.onStatusChange((connected, error, info) => { if (info?.gap) gaps.push(i); });
        return source;
    });
    client.onCaptureReplay = progress => { if (progress) restored.push(progress); };
    await client.bind(origin, 'test-owner-code');
    for (const source of sources) await source.connect({ mode: 'serial', path: source.id });

    const peer = service.backend.owner, send = peer.socket.send.bind(peer.socket);
    let unblock;
    peer.socket.send = (...args) => { unblock = () => send(...args); };
    try {
        for (let batch = 0; batch < 300; batch++) {
            const bytes = Buffer.alloc(4);
            bytes.writeUInt32LE(batch);
            for (const source of sources) drivers.get(source.id).onBytes(bytes);
        }
        // Leave one response stalled on the wire, as when the receiving tab is busy.
        for (let i = 0; !unblock && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(peer.socket.readyState, WebSocket.OPEN);
        assert.ok(unblock);
        assert.ok(peer.depth <= 1);
    } finally {
        peer.socket.send = send;
        unblock?.();
    }
    for (let i = 0; received.some(values => values.length < 300) && i < 100; i++)
        await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(client.state, 'bound');
    assert.equal(service.backend.overflows, 0);
    assert.deepEqual(restored, []);
    assert.deepEqual(gaps, []);
    const expected = Array.from({ length: 300 }, (_, i) => i);
    assert.deepEqual(received, [expected, expected]);
});

test('large capture messages reach the transport byte cap before the packet cap', async t => {
    const { origin, service } = await fixture(t);
    const client = await connection(t, origin);
    await client.request({ cmd: 'pair', code: 'test-owner-code', captureReplay: true });
    const peer = service.backend.owner, closing = once(client.ws, 'close');
    peer.socket.send = () => {};
    const payload = Buffer.alloc(1048576);
    service.backend.publish({ event: 'test' }, payload);
    assert.equal(peer.depth, 1);
    service.backend.publish({ event: 'test' }, payload);
    assert.equal(service.backend.overflows, 1);
    assert.equal(peer.depth, 1);
    const [code] = await closing;
    assert.equal(code, 1013);
});

test('HTTP logout waits for an opening driver and releases it exactly once', async t => {
    let finish, began, closed = 0;
    const requested = new Promise(resolve => { began = resolve; });
    const { origin, service } = await fixture(t, { captureFactory: undefined,
        openTransport: () => new Promise(resolve => { finish = resolve; began(); }) });
    const client = await connection(t, origin);
    const paired = await client.request({ cmd: 'pair', code: 'test-owner-code' });
    void client.request({ cmd: 'open', source: 'serial-a', settings: { mode: 'serial' } });
    await requested;
    const logout = fetch(origin + '/api/v3/release', { method: 'POST',
        headers: { Authorization: 'Bearer ' + paired.session, Origin: origin } });
    while (!service.backend.releasing) await new Promise(resolve => setTimeout(resolve, 1));
    finish({ close: async () => { closed++; } });
    assert.equal((await logout).status, 204);
    assert.equal(closed, 1);
    assert.equal(service.backend.sources.size, 0);
});
