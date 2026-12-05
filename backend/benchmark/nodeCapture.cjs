'use strict';

const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { createBackendServer } = require('../node_service.cjs');
const { analysisWorkerCount, createAnalysis } = require('../node_analysis.cjs');
const { selectEngine } = require('../../scripts/start-v3.cjs');

const rate = 48000, blockSize = 1024, pcmLength = blockSize * 8;
const serialIds = ['primary', 'serial-12'], audioId = 'serial-10';

function summarize(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    const at = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
    return { samples: sorted.length, p50: at(.5), p95: at(.95), max: sorted.at(-1) ?? null };
}

function workerProfile(entries, first, end) {
    function timings(jobs) {
        const complete = jobs.filter(job => job.finished >= first && job.finished < end);
        const measure = get => summarize(complete.map(get));
        return { jobs: complete.length, failed: complete.filter(job => job.failed).length,
            busyPercent: 100 * jobs.reduce((total, job) =>
                total + Math.max(0, Math.min(end, job.finished) - Math.max(first, job.started)), 0) / (end - first),
            dispatchToWorkerMs: measure(job => job.received - job.dispatched),
            workerQueueMs: measure(job => job.started - job.received),
            executionMs: measure(job => job.finished - job.started),
            returnToMainMs: measure(job => job.delivered - job.finished),
            pendingAtDispatch: measure(job => job.pending), cpuMs: measure(job => job.cpuMs) };
    }
    const slots = Map.groupBy(entries, entry => entry.slot);
    return Array.from({ length: analysisWorkerCount() }, (_, slot) => {
        const jobs = slots.get(slot) ?? [];
        return { slot, launched: slots.has(slot), ...timings(jobs),
            operations: Object.fromEntries([...Map.groupBy(jobs, job => job.job)].map(([kind, entries]) => [kind, timings(entries)])) };
    });
}

function recordingBlocks(file, maxBlocks) {
    const bytes = readFileSync(file);
    if (bytes.length < 12 || bytes.toString('ascii', 0, 8) !== 'SPV3DATA' || bytes.readUInt32LE(8) < maxBlocks)
        throw new Error('回放录制数据不完整');
    const blocks = [];
    let offset = 12;
    for (let index = 0; index < maxBlocks; index++) {
        const a = bytes.readUInt32LE(offset), b = bytes.readUInt32LE(offset + 4);
        const pcm = offset + 8, startA = pcm + pcmLength, startB = startA + a;
        offset = startB + b;
        if (offset > bytes.length) throw new Error('回放录制截断在采集批次内');
        blocks.push({ pcm: bytes.subarray(pcm, startA), serial: [bytes.subarray(startA, startB), bytes.subarray(startB, offset)] });
    }
    return blocks;
}

async function run(argv) {
    const { values } = parseArgs({ args: argv, options: {
        recording: { type: 'string' }, engine: { type: 'string', default: 'cpu' },
        seconds: { type: 'string', default: '17' }, 'profile-warmup': { type: 'string' }
    } });
    if (!values.recording) throw new Error('Node 回放需要指定 --recording');
    const blocks = recordingBlocks(values.recording, Math.floor(Number(values.seconds) * rate / blockSize));
    const driver = new Map(), diagnostics = {};
    const openTransport = async (settings, callbacks) => {
        const audio = settings.mode === 'microphone', id = audio ? audioId : settings.path;
        if (!audio && !serialIds.includes(id)) throw new Error('回放来源不存在');
        driver.set(id, callbacks);
        diagnostics[id] = audio ? { capturedFrames: 0, deliveredFrames: 0 } : { receivedBytes: 0, receivedChunks: 0 };
        callbacks.onStatus('connected');
        return {
            ...(audio && { info: { name: 'Replay audio', deviceSampleRate: rate, sampleRate: rate, channelCount: 2 } }),
            close: async () => driver.delete(id),
            captureDiagnostics: () => diagnostics[id]
        };
    };
    const engine = await selectEngine(values.engine, async () => {
        const cuda = await require('../node_cuda.cjs').createCuda();
        await cuda?.dispose?.();
        return !!cuda;
    });
    const workerTimings = [];
    const analysisFactory = values['profile-warmup'] === undefined ? undefined : options =>
        createAnalysis({ ...options, onWorkerTiming: entry => workerTimings.push(entry) });
    let running, started, complete = false;
    const stops = new AbortController();
    const service = createBackendServer({ engine, openTransport, analysisFactory, benchmarkRoute: async ({ pathname, method, payload, backend }) => {
        if (pathname === '/api/benchmark/start' && method === 'POST') {
            if (running || driver.size !== 3 || !(payload.epochMs >= Date.now() && payload.epochMs <= Date.now() + 5000))
                throw new Error('回放来源或开始时间无效');
            started = payload.epochMs - performance.timeOrigin;
            running = (async () => {
                for (let i = 0; i < blocks.length; i++) {
                    const due = started + (i + 1) * blockSize * 1000 / rate;
                    await sleep(Math.max(0, due - performance.now()), undefined, { signal: stops.signal });
                    const { pcm, serial } = blocks[i];
                    for (const [index, id] of serialIds.entries()) if (serial[index].length && driver.has(id)) {
                        driver.get(id).onBytes(serial[index]);
                        diagnostics[id].receivedBytes += serial[index].length;
                        diagnostics[id].receivedChunks++;
                    }
                    if (driver.has(audioId)) {
                        const first = i * blockSize;
                        driver.get(audioId).onAudio(first, rate, pcm, 2, { timestamp: payload.epochMs + first * 1000 / rate });
                        diagnostics[audioId].capturedFrames += blockSize;
                        diagnostics[audioId].deliveredFrames += blockSize;
                    }
                }
                complete = true;
            })();
            running.catch(error => { if (!stops.signal.aborted) console.error(error.message); });
            return { scheduledPcmSamples: blocks.length * blockSize,
                scheduledSerialBytes: serialIds.map((_, index) => blocks.reduce((sum, block) => sum + block.serial[index].length, 0)) };
        }
        if (pathname === '/api/benchmark/diagnostics' && method === 'GET') return {
            completed: complete, outboxPeakMessages: backend.highWater, outboxFull: backend.overflows,
            feed: backend.feed, replay: backend.capture.replayDiagnostics(), drivers: diagnostics,
            ...(analysisFactory && started !== undefined && { workers: workerProfile(workerTimings,
                started + Number(values['profile-warmup']) * 1000, started + Number(values.seconds) * 1000) })
        };
        throw new Error('回放接口无效');
    } });
    const shutdown = () => { stops.abort(); void service.close(); };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    const address = await service.listen();
    console.log('SerialPlotter V3: ' + address + '/');
    console.log('访问码: ' + service.accessCode);
}

void run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
