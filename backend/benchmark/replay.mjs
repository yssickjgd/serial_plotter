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
import { runInBrowser } from './measure.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = parseArgs({ options: {
    engine: { type: 'string', default: 'cpu' }, python: { type: 'string' }, chrome: { type: 'string' },
    seconds: { type: 'string', default: '45' }, warmup: { type: 'string', default: '14' },
    output: { type: 'string' }, config: { type: 'string' }, recording: { type: 'string' }, 'cpu-profile': { type: 'string' },
    'check-fixture': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
} }).values;
if (cli.help) {
    console.log('Usage: node backend/benchmark/replay.mjs --engine cpu|cuda --python PATH [--chrome PATH] ' +
        '[--warmup 14] [--seconds 45] [--config FILE] [--recording FILE] [--output FILE] [--cpu-profile FILE]\n' +
        'Use --check-fixture to validate the shared replay fixture without starting Python or Chrome.');
    process.exit(0);
}

const { engine } = cli;
const warmup = Number(cli.warmup), seconds = Number(cli.seconds);
if (!['cpu', 'cuda'].includes(engine)) throw new Error('--engine must be cpu or cuda');
if (!Number.isFinite(warmup) || warmup < 6 || warmup > 120) throw new Error('--warmup must be 6–120 seconds');
if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120) throw new Error('--seconds must be 1–120 seconds');
const sourceBlocks = Math.floor((warmup + seconds) * pcmRate / pcmBlock);
const rawWorkspace = cli.config ? JSON.parse(readFileSync(path.resolve(cli.config), 'utf8').replace(/^\uFEFF/, '')) : makeWorkspace();
if (cli.config) {
    rawWorkspace.widgets = rawWorkspace.widgets.filter(widget => widget.id !== 'wave-33');
    delete rawWorkspace.workspace.rects['wave-33'];
    rawWorkspace.global.plotWindowSeconds = '5';
    const wavelet = rawWorkspace.widgets.find(widget => widget.id === waveletId);
    if (wavelet?.settings.connectionSource !== pcmSource ||
        !rawWorkspace.serialSources.entries.some(source => source.id === secondSerial))
        throw new Error('The imported configuration does not match the replay source bindings');
    Object.assign(wavelet.settings, { frequencyRows: 96, timeColumns: 0, timeStride: 0 });
}
const workspace = WidgetConfig.validateWorkspaceConfig(rawWorkspace);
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
    synchronizedCapacity: Number(workspace.global.maxPoints), synchronizationRate: workspace.workspaceChannels.sampleRate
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

    const pending = new Map();
    let sequence = 0, lastPageError;
    ws.onmessage = ({ data }) => {
        const response = JSON.parse(data), entry = pending.get(response.id);
        if (response.method === 'Runtime.exceptionThrown')
            lastPageError = response.params.exceptionDetails.exception?.description ?? response.params.exceptionDetails.text;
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
    const call = (method, params, maxWait = 5000) => new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(method + ' timed out'));
        }, maxWait);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression, maxWait = 5000) => {
        const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, maxWait);
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
        return response.result.value;
    };
    return { ws, call, evaluate, timeout, get lastPageError() { return lastPageError; } };
}

const backend = start(python, ['-m', 'backend.service', '--engine', engine, '--port', '0'], {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'inherit']
});
let log = '', chromeProcess, profile, tmpRoot, devtools;
backend.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
try {
    const { origin, accessCode } = await until(() => {
        assertRunning(backend, 'Python backend');
        const address = log.match(/SerialPlotter V3: (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
        const code = log.match(/访问码: ([a-zA-Z0-9_-]+)\r?\n/)?.[1];
        return address && code ? { origin: address, accessCode: code } : null;
    }, 'Python backend did not publish its loopback endpoint');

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
    if (recording) {
        await devtools.evaluate('globalThis.v3Recording=new Uint8Array(' + recording.length + ');undefined');
        for (let first = 0; first < recording.length; first += 192 * 1024) {
            const chunk = recording.subarray(first, first + 192 * 1024).toString('base64');
            await devtools.evaluate('v3Recording.set(Uint8Array.fromBase64(' + JSON.stringify(chunk) + '),' + first + ')');
        }
    }

    if (cli['cpu-profile']) {
        await devtools.call('Profiler.enable');
        await devtools.call('Profiler.start');
    }
    const result = await devtools.evaluate('(' + runInBrowser.toString() + ')(' + JSON.stringify({
        workspace, accessCode, engine, pcmSource, secondSerial, waveletId, pcmRate, pcmBlock,
        workerCode, sourceBlocks, warmup, seconds
    }) + ')', devtools.timeout);
    if (cli['cpu-profile']) {
        const { profile: sample } = await devtools.call('Profiler.stop');
        writeFileSync(path.resolve(cli['cpu-profile']), JSON.stringify(sample), { flag: 'wx' });
    }
    const output = JSON.stringify({ fixture, result }, null, 2) + '\n';
    if (cli.output) writeFileSync(path.resolve(cli.output), output, { flag: 'wx' });
    process.stdout.write(output);
} finally {
    if (devtools?.ws.readyState === WebSocket.OPEN) {
        await devtools.call('Browser.close', {}, 1000).catch(() => {});
        devtools.ws.close();
    }
    await Promise.all([stop(chromeProcess), stop(backend)]);
    if (profile && path.dirname(realpathSync(profile)) === tmpRoot &&
        path.basename(profile).startsWith('v3-replay-chrome-'))
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
