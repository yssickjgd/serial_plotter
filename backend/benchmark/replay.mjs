import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import WidgetConfig from '../../widgetConfig.js';
import { makeWorkspace, pcmRate, serialRate, pcmBlock, pcmSource, secondSerial, waveletId, replayWorker } from './fixture.mjs';
import { runInBrowser, verifyLiveSerialGap } from './measure.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = parseArgs({ options: {
    engine: { type: 'string', default: 'cpu' }, python: { type: 'string' }, chrome: { type: 'string' },
    seconds: { type: 'string', default: '45' }, warmup: { type: 'string', default: '14' },
    output: { type: 'string' }, config: { type: 'string' }, recording: { type: 'string' }, 'cpu-profile': { type: 'string' },
    'backend-capture': { type: 'boolean' }, 'node-backend': { type: 'boolean' }, 'live-capture': { type: 'boolean' },
    'wavelet-band': { type: 'string' }, 'wavelet-points': { type: 'string' },
    'web-trial': { type: 'boolean' }, 'stft-window': { type: 'string', default: '2048' },
    'stft-view': { type: 'string', default: 'phaseSpectrogram' },
    'stft-transport': { type: 'string', default: 'auto' },
    'expect-compute-engine': { type: 'string' }, 'workspace-relay': { type: 'boolean' },
    'worker-profile': { type: 'boolean' }, 'workspace-omit-source': { type: 'string' }, 'verify-history': { type: 'boolean' },
    'latency-mode': { type: 'string' }, 'latency-stall-widget': { type: 'string' }, 'report-clear-check': { type: 'boolean' },
    'verify-live-serial-gap': { type: 'boolean' },
    'verify-live-interactions': { type: 'boolean' },
    'live-probe-source': { type: 'string' }, 'live-probe-channel': { type: 'string' },
    'check-fixture': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
} }).values;
if (cli.help) {
    console.log('Usage: node backend/benchmark/replay.mjs --engine cpu|cuda --python PATH [--chrome PATH] ' +
        '[--warmup 14] [--seconds 45] [--config FILE] [--recording FILE] [--output FILE] [--cpu-profile FILE] [--backend-capture]\n' +
        'Use --stft-view spectrogram|phaseSpectrogram and --stft-window 0|2–65536.\n' +
        'Use --stft-transport http|websocket to compare live column delivery with the same input.\n' +
        'Use --web-trial with browser injection to replay without pairing, or --node-backend to invoke Node V3.\n' +
        'Use --node-backend --live-capture --config FILE to open the configured devices and check pause, history and clear. Live capture supports up to 1800 seconds.\n' +
        'Use --report-clear-check to retain live measurements when the subsequent clear recovery check fails.\n' +
        'Use --verify-live-serial-gap to close and reopen only the second live serial port after measurement. Add --verify-history to also run pause, history and clear checks.\n' +
        'Use --verify-live-interactions with --worker-profile and --latency-mode observe|auto to exercise focus, pause and history during live capture.\n' +
        'Add --live-probe-source ID --live-probe-channel NUMBER to verify a visible global waveform channel backed by a live probe.\n' +
        'Use --wavelet-band LOW,HIGH and --wavelet-points N for the paused transform.\n' +
        'Use --workspace-relay with Node back-end capture to compare browser sample uploads with capture references.\n' +
        'Use --worker-profile with Node back-end capture to measure worker timing and workspace stages.\n' +
        'Use --workspace-omit-source SOURCE with --worker-profile to isolate its alignment cost without stopping device replay.\n' +
        'Use --verify-history to check paused waveform, search and CSV after a bound replay.\n' +
        'Use --latency-mode off|observe|auto to collect presentation timing. Add --latency-stall-widget ID to defer its normal draws.\n' +
        'Use --check-fixture to validate the shared replay fixture without starting Python or Chrome.');
    process.exit(0);
}

const { engine } = cli;
const expectedComputeEngine = cli['expect-compute-engine'] ?? engine;
const liveCapture = cli['live-capture'] === true;
const backendCapture = liveCapture || cli['backend-capture'] === true;
const nodeBackend = cli['node-backend'] === true;
const webTrial = cli['web-trial'] === true;
const workspaceRelay = cli['workspace-relay'] === true;
const workerProfile = cli['worker-profile'] === true;
const workspaceOmitSource = cli['workspace-omit-source'];
const latencyMode = cli['latency-mode'], latencyStallWidget = cli['latency-stall-widget'];
const reportClearCheck = cli['report-clear-check'] === true;
const liveSerialGap = cli['verify-live-serial-gap'] === true;
const liveInteractions = cli['verify-live-interactions'] === true;
const liveProbeSource = cli['live-probe-source'];
const liveProbeChannel = cli['live-probe-channel'] === undefined ? undefined : Number(cli['live-probe-channel']) - 1;
const verifyHistory = cli['verify-history'] === true || liveCapture && (!liveSerialGap || Boolean(liveProbeSource));
if (reportClearCheck && !liveCapture) throw new Error('--report-clear-check requires --live-capture');
if (liveSerialGap && (!liveCapture || !workerProfile))
    throw new Error('--verify-live-serial-gap requires --live-capture and --worker-profile');
if (liveInteractions && (!liveCapture || !workerProfile || !['observe', 'auto'].includes(latencyMode)))
    throw new Error('--verify-live-interactions requires --live-capture, --worker-profile and --latency-mode observe|auto');
if ((liveProbeSource !== undefined || liveProbeChannel !== undefined) &&
    (!liveInteractions || !liveProbeSource || !Number.isSafeInteger(liveProbeChannel) || liveProbeChannel < 0))
    throw new Error('Specify both --live-probe-source and --live-probe-channel with --verify-live-interactions');
if (latencyMode && !['off', 'observe', 'auto'].includes(latencyMode)) throw new Error('Invalid latency diagnostic mode');
if (latencyStallWidget && !['observe', 'auto'].includes(latencyMode))
    throw new Error('--latency-stall-widget requires --latency-mode observe|auto');
if (liveCapture && (!nodeBackend || !cli.config || cli.recording || cli['backend-capture']))
    throw new Error('--live-capture requires Node and a device configuration, without a replay recording');
if (workspaceRelay && (!nodeBackend || !backendCapture)) throw new Error('--workspace-relay requires Node back-end capture');
if (workerProfile && (!nodeBackend || !backendCapture)) throw new Error('--worker-profile requires Node back-end capture');
if (workspaceOmitSource && !workerProfile) throw new Error('--workspace-omit-source requires --worker-profile');
const stftWindow = Number(cli['stft-window']), stftView = cli['stft-view'];
const stftTransport = cli['stft-transport'];
if (!['auto', 'http', 'websocket'].includes(stftTransport) || stftTransport === 'websocket' && (!nodeBackend || webTrial))
    throw new Error('Invalid STFT transport');
if (webTrial && backendCapture) throw new Error('Web trial uses browser injection');
if (!['spectrogram', 'phaseSpectrogram'].includes(stftView) || !Number.isSafeInteger(stftWindow) ||
    stftWindow < 0 || stftWindow === 1 || stftWindow > 65536) throw new Error('Invalid STFT mode or window');
const frequencyBand = cli['wavelet-band']?.split(',').map(Number) ?? null;
const computePoints = Number(cli['wavelet-points'] ?? 0);
if (frequencyBand && (frequencyBand.length !== 2 || !frequencyBand.every(Number.isFinite) ||
    frequencyBand[0] <= 0 || frequencyBand[1] <= frequencyBand[0] || frequencyBand[1] > pcmRate / 2))
    throw new Error('--wavelet-band must be two positive increasing frequencies at or below Nyquist');
if (computePoints && (!Number.isSafeInteger(computePoints) || computePoints < 2 || computePoints > 65536))
    throw new Error('--wavelet-points must be 0 or 2–65536');
if (cli['wavelet-points'] !== undefined && !Number.isFinite(computePoints))
    throw new Error('--wavelet-points is invalid');
const warmup = Number(cli.warmup), seconds = Number(cli.seconds);
if (!['cpu', 'cuda'].includes(engine)) throw new Error('--engine must be cpu or cuda');
if (!['cpu', 'cuda'].includes(expectedComputeEngine))
    throw new Error('--expect-compute-engine must be cpu or cuda');
if (!Number.isFinite(warmup) || warmup < 6 || warmup > 120) throw new Error('--warmup must be 6–120 seconds');
const durationLimit = liveCapture ? 1800 : 120;
if (!Number.isFinite(seconds) || seconds < 1 || seconds > durationLimit)
    throw new Error(`--seconds must be 1–${durationLimit} seconds`);
const sourceBlocks = Math.floor((warmup + seconds) * pcmRate / pcmBlock);
let rawWorkspace = cli.config ? JSON.parse(readFileSync(path.resolve(cli.config), 'utf8').replace(/^\uFEFF/, '')) : makeWorkspace();
if (rawWorkspace?.version === 4) {
    const { pages, activePageId, ...shared } = WidgetConfig.validateWorkspaceConfig(rawWorkspace);
    const page = pages.find(({ id }) => id === activePageId);
    rawWorkspace = { ...shared, version: 3, widgets: page.widgets, workspace: page.workspace,
        tools: { ...shared.tools, referenceId: page.referenceId } };
}
if (cli.config) {
    rawWorkspace.global.plotWindowSeconds = '5';
    const wavelet = rawWorkspace.widgets.find(widget => widget.id === waveletId);
    if (wavelet?.settings.connectionSource !== pcmSource ||
        !rawWorkspace.serialSources.entries.some(source => source.id === secondSerial))
        throw new Error('The imported configuration does not match the replay source bindings');
    Object.assign(wavelet.settings, { frequencyRows: 96, timeColumns: 0, timeStride: 0 });
}
if (backendCapture && !liveCapture) {
    rawWorkspace.global.pythonSerialPath = 'primary';
    rawWorkspace.serialSources.entries.find(source => source.id === secondSerial).pythonSerialPath = secondSerial;
}
const comparisonWavelet = rawWorkspace.widgets.find(widget => widget.id === waveletId);
Object.assign(comparisonWavelet.settings, { computeWindowPoints: computePoints, viewMode: stftView,
    stftWindowPoints: stftWindow, stftStepEnabled: true, stftOverlap: 75 });
if (frequencyBand) Object.assign(comparisonWavelet.settings, { yAuto: false, frequencyRows: 0,
    yMin: frequencyBand[0], yMax: frequencyBand[1] });
const workspace = WidgetConfig.validateWorkspaceConfig(rawWorkspace);
if (liveProbeSource && (!workspace.serialSources.entries.some(source => source.id === liveProbeSource && source.mode === 'probe') ||
    !workspace.widgets.some(widget => widget.type === 'wave' && widget.settings.connectionSource === 'workspace' &&
        widget.settings.channels[liveProbeChannel]?.visible)))
    throw new Error('The imported configuration must contain the probe and show its channel in a global waveform');
const workerCode = '(' + replayWorker.toString() + ')(' + [pcmRate, pcmBlock, serialRate].join(',') + ')';
const recording = cli.recording ? readFileSync(path.resolve(cli.recording)) : null;
if (recording && (recording.subarray(0, 8).toString('ascii') !== 'SPV3DATA' ||
    recording.length < 12 || recording.readUInt32LE(8) < sourceBlocks))
    throw new Error('Recording is incomplete or shorter than the requested replay');
const fixture = {
    sha256: createHash('sha256').update(JSON.stringify(workspace)).update(workerCode).digest('hex'),
    recordingSha256: recording && createHash('sha256').update(recording).digest('hex'),
    layout: cli.config ? 'imported' : 'built-in', widgets: workspace.widgets.length, serialChannelsPerSource: 25, serialRate, pcmRate,
    pcmChannels: 2, pcmBlock, sourceBlocks, warmup, seconds,
    synchronizedCapacity: Number(workspace.global.maxPoints), synchronizationRate: workspace.workspaceChannels.sampleRate,
    inputPath: liveCapture ? 'node-live-devices' :
        backendCapture ? nodeBackend ? 'node-capture-drivers' : 'python-capture-drivers' : 'browser-injection',
    frequencyBand, computePoints, stftView, stftWindow, stftTransport, webTrial, workspaceRelay, workerProfile, workspaceOmitSource,
    verifyHistory, latencyMode, latencyStallWidget,
    ...(reportClearCheck && { reportClearCheck }), ...(liveSerialGap && { liveSerialGap }), ...(liveInteractions && { liveInteractions }),
    ...(liveProbeSource && { liveProbeSource, liveProbeChannel: liveProbeChannel + 1 })
};
if (cli['check-fixture']) {
    console.log(JSON.stringify(fixture, null, 2));
    process.exit(0);
}

const python = cli.python ? path.resolve(cli.python) : 'python';
const chrome = cli.chrome ?? process.env.CHROME_PATH ?? (process.platform === 'win32'
    ? path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')
    : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

function start(command, args, options) {
    const child = spawn(command, args, { cwd: root, windowsHide: true, ...options });
    child.on('error', error => { child.startupError = error; });
    return child;
}

function assertRunning(child, label) {
    if (child.startupError) throw child.startupError;
    if (child.exitCode !== null || child.signalCode) throw new Error(label + ' exited with ' + (child.exitCode ?? child.signalCode));
}

async function until(read, message, timeout = 15000) {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
        const value = await read();
        if (value) return value;
        await delay(100);
    }
    throw new Error(message);
}

async function stop(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit').catch(() => {});
    child.kill();
    await Promise.race([exited, delay(3000)]);
}

async function connectDevTools(url, timeout) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DevTools WebSocket timed out')), 5000);
        ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('DevTools WebSocket failed')); }, { once: true });
    }).catch(error => { ws.close(); throw error; });

    const pending = new Map(), workers = new Set();
    let sequence = 0, lastPageError;
    ws.onmessage = ({ data }) => {
        const response = JSON.parse(data), entry = pending.get(response.id);
        if (response.method === 'Runtime.exceptionThrown')
            lastPageError = response.params.exceptionDetails.exception?.description ?? response.params.exceptionDetails.text;
        if (response.method === 'Target.attachedToTarget' &&
            ['worker', 'shared_worker'].includes(response.params.targetInfo.type)) workers.add(response.params.sessionId);
        if (response.method === 'Target.detachedFromTarget') workers.delete(response.params.sessionId);
        if (!entry) return;
        pending.delete(response.id);
        clearTimeout(entry.timer);
        if (response.error) entry.reject(new Error(response.error.message));
        else entry.resolve(response.result);
    };
    ws.onclose = () => {
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('DevTools disconnected'));
        }
        pending.clear();
    };
    const call = (method, params, maxWait = 5000, sessionId) => new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(method + ' timed out'));
        }, maxWait);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const evaluate = async (expression, maxWait = 5000) => {
        const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, maxWait);
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
        return response.result.value;
    };
    return { ws, call, evaluate, timeout, workers, get lastPageError() { return lastPageError; } };
}

async function sampleRuntimeMemory(devtools) {
    const started = Date.now();
    const page = await devtools.call('Runtime.getHeapUsage');
    const workers = await Promise.all(Array.from(devtools.workers, sessionId =>
        devtools.call('Runtime.getHeapUsage', {}, 2500, sessionId).catch(error => ({ error: error.message }))));
    return { started, page, workers };
}

const backendArgs = nodeBackend ? backendCapture && !liveCapture
    ? ['backend/benchmark/nodeCapture.cjs', '--engine', engine, '--seconds', String(warmup + seconds),
        ...(workerProfile ? ['--profile-warmup', String(warmup)] : []),
        ...(cli.recording ? ['--recording', path.resolve(cli.recording)] : [])]
    : ['scripts/start-v3.cjs', '--engine', engine, '--no-open', '--port', '0']
    : backendCapture
    ? ['-m', 'backend.benchmark.capture', '--serve', '--engine', engine, '--seconds', String(warmup + seconds),
        ...(cli.recording ? ['--recording', path.resolve(cli.recording)] : [])]
    : ['-m', 'backend.service', '--engine', engine, '--port', '0'];
const backend = start(nodeBackend ? process.execPath : python, backendArgs, {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'inherit']
});
let log = '', chromeProcess, profile, tmpRoot, devtools, firstMemoryTimer, memoryTimer, pendingMemory;
backend.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
try {
    const { origin, accessCode } = await until(() => {
        assertRunning(backend, 'V3 backend');
        const address = log.match(/SerialPlotter V3: (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
        const code = log.match(/访问码: ([a-zA-Z0-9_-]+)\r?\n/)?.[1];
        return address && code ? { origin: address, accessCode: code } : null;
    }, 'V3 backend did not publish its loopback endpoint');

    mkdirSync(path.join(root, 'tmp'), { recursive: true });
    tmpRoot = realpathSync(path.join(root, 'tmp'));
    profile = mkdtempSync(path.join(tmpRoot, 'v3-replay-chrome-'));
    chromeProcess = start(chrome, [
        '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-background-timer-throttling',
        '--window-size=1920,1080', '--force-device-scale-factor=1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank'
    ], { stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    const debuggingPort = await until(() => {
        assertRunning(chromeProcess, 'Chrome');
        return existsSync(portFile) && readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
    }, 'Chrome did not publish its local DevTools port');
    const target = await until(async () => {
        const response = await fetch('http://127.0.0.1:' + debuggingPort + '/json/list', { signal: AbortSignal.timeout(2000) });
        return (await response.json()).find(tab => tab.type === 'page');
    }, 'Chrome did not create a page target');
    devtools = await connectDevTools(target.webSocketDebuggerUrl, 1000 * (warmup + seconds + 45));
    await devtools.call('Runtime.enable');
    await devtools.call('Page.navigate', { url: origin + '/?engine=v3' });
    await until(() => devtools.evaluate('Boolean(globalThis.SerialPlotter?.application?.python)').catch(() => false),
        'V3 workspace did not initialize in Chrome').catch(error => {
        throw new Error(devtools.lastPageError ?? error.message);
    });
    if (recording && !backendCapture) {
        await devtools.evaluate('globalThis.v3Recording=new Uint8Array(' + recording.length + ');undefined');
        for (let first = 0; first < recording.length; first += 192 * 1024) {
            const chunk = recording.subarray(first, first + 192 * 1024).toString('base64');
            await devtools.evaluate('v3Recording.set(Uint8Array.fromBase64(' + JSON.stringify(chunk) + '),' + first + ')');
        }
    }

    let profileOriginUs;
    if (cli['cpu-profile']) {
        await devtools.call('Performance.enable');
        const { metrics } = await devtools.call('Performance.getMetrics');
        const origin = metrics.find(metric => metric.name === 'NavigationStart')?.value;
        if (Number.isFinite(origin) && origin > 0) profileOriginUs = origin * 1_000_000;
        await devtools.call('Profiler.enable');
        await devtools.call('Profiler.start');
    }
    const runtimeMemory = [];
    if (liveInteractions)
        await devtools.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const benchmark = devtools.evaluate('(' + runInBrowser.toString() + ')(' + JSON.stringify({
        workspace, accessCode, engine, pcmSource, secondSerial, waveletId, pcmRate, pcmBlock,
        workerCode, sourceBlocks, warmup, seconds, backendCapture, frequencyBand, computePoints, expectedComputeEngine,
        webTrial, stftWindow, stftView, nodeBackend, workspaceRelay, workerProfile, workspaceOmitSource,
        verifyHistory, profileOriginUs, liveCapture, stftTransport,
        latencyMode, latencyStallWidget, reportClearCheck, liveInteractions, liveProbeSource, liveProbeChannel
    }) + ')', devtools.timeout);
    if (liveInteractions) {
        const sample = () => {
            if (pendingMemory) return;
            pendingMemory = sampleRuntimeMemory(devtools)
                .catch(error => ({ started: Date.now(), error: error.message }))
                .then(entry => runtimeMemory.push(entry)).finally(() => { pendingMemory = null; });
        };
        sample();
        firstMemoryTimer = setTimeout(sample, 10000);
        memoryTimer = setInterval(sample, 60000);
    }
    const result = await benchmark;
    clearTimeout(firstMemoryTimer);
    clearInterval(memoryTimer);
    await pendingMemory;
    if (liveInteractions) result.browserRuntimeMemory = runtimeMemory;
    if (liveCapture) {
        if (liveSerialGap) {
            try {
                result.liveCapture.serialGap = await devtools.evaluate(
                    '(' + verifyLiveSerialGap.toString() + ')(' + JSON.stringify(secondSerial) + ')', 45000);
            } catch (error) {
                result.liveCapture.serialGap = { passed: false, error: error.message };
            }
        }
        const targetId = (await devtools.call('Target.getTargetInfo')).targetInfo.targetId;
        const { targetId: backgroundTestTab } = await devtools.call('Target.createTarget', { url: 'about:blank' });
        try {
            await devtools.call('Target.activateTarget', { targetId: backgroundTestTab });
            await until(() => devtools.evaluate('document.hidden'), 'Chrome did not put the capture page in the background', 3000);
            await delay(6500);
            const paused = await devtools.evaluate('SerialPlotter.application.service.paused');
            if (!paused) throw new Error('Capture did not pause after the background grace period');
            await devtools.call('Target.activateTarget', { targetId });
            await until(() => devtools.evaluate('!document.hidden && !SerialPlotter.application.service.paused'),
                'Capture did not resume in the foreground', 5000);
            result.liveCapture.backgroundPauseAndResume = true;
        } catch (error) {
            result.liveCapture.backgroundPauseAndResume = false;
            result.liveCapture.backgroundCheckError = error.message;
        } finally {
            await devtools.call('Target.closeTarget', { targetId: backgroundTestTab });
        }
        await devtools.evaluate('SerialPlotter.application.python.fallback()', 15000);
        result.liveCapture.released = await devtools.evaluate('SerialPlotter.application.python.state === "browser"');
    }
    if (cli['cpu-profile']) {
        const { profile: sample } = await devtools.call('Profiler.stop');
        writeFileSync(path.resolve(cli['cpu-profile']), JSON.stringify(sample), { flag: 'wx' });
    }
    const output = JSON.stringify({ fixture, result }, null, 2) + '\n';
    if (cli.output) writeFileSync(path.resolve(cli.output), output, { flag: 'wx' });
    process.stdout.write(output);
} finally {
    clearTimeout(firstMemoryTimer);
    clearInterval(memoryTimer);
    if (devtools?.ws.readyState === WebSocket.OPEN) {
        await devtools.call('Browser.close', {}, 1000).catch(() => {});
        devtools.ws.close();
    }
    await Promise.all([stop(chromeProcess), stop(backend)]);
    if (profile && path.dirname(realpathSync(profile)) === tmpRoot &&
        path.basename(profile).startsWith('v3-replay-chrome-'))
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
