/** Run the real workspace in an isolated Chromium profile, on loopback only. */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const token = randomUUID();
const browser = process.env.CHROME_PATH || (process.platform === 'win32' ?
    path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : 'google-chrome');
const scenarios = process.argv.includes('--phase-wait') ? ['full-resident-phase-serial', 'full-resident-phase-overlap']
    : process.argv.includes('--gpu-color-phase') ? ['full-resident-phase', 'full-legacy-phase',
    'full-legacy-phase-profile', 'full-resident-phase-profile']
    : process.argv.includes('--gpu-color') ? ['full-resident','full-legacy','full-legacy-profile','full-resident-profile']
    : process.argv.includes('--full-wavelet') ? ['full-cpu', 'full-auto', 'full-profile'] : ['single', 'overview', 'wavelet'];
if (process.argv.includes('--cpu-only')) scenarios.splice(1);
const runs = Number(process.env.BENCH_RUNS || 2);
if (!Number.isSafeInteger(runs) || runs < 1) throw Error('BENCH_RUNS must be a positive integer');
const order = Array.from({ length: runs }, (_, i) => i % 2 ? [...scenarios].reverse() : scenarios).flat();
const results = [];
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const allowed = new Set(Array.from(html.matchAll(/(?:src|href)="([\w./-]+)"/g), match => '/' + match[1]));
function replaceOnce(source, needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Worker instrumentation no longer matches ' + needle);
    return source.replace(needle, replacement);
}
function instrument(source) {
    for (const [needle, replacement] of [
        ['this.jobs.add(job);', 'this.jobs.add(job); globalThis.replayProbe.queued(this, job);'],
        ['slot.worker.postMessage({ id: job.id', 'globalThis.replayProbe.dispatch(this, job); slot.worker.postMessage({ id: job.id'],
        ['self.onmessage = async ({ data }) => {', 'self.onmessage = async ({ data }) => { const workStart = performance.now();'],
        ['self.postMessage({ id: data.id, result }, transfer);', 'self.postMessage({ id: data.id, result, workMs: performance.now() - workStart }, transfer);'],
        ['if (!job || data?.id !== job.id) return;', 'if (!job || data?.id !== job.id) return; globalThis.replayProbe.returned(this, job, data);']
    ]) source = replaceOnce(source, needle, replacement);
    return source;
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'plotter-replay-'));
let child, timer, stopped = false;
function stop(error) {
    if (stopped) return;
    stopped = true; clearTimeout(timer);
    if (error) { console.error(error); process.exitCode = 1; }
    child?.kill(); server.closeAllConnections(); server.close();
}
function format(results) {
    const report = {};
    for (const scenario of scenarios) {
        const group = results.filter(r => r.scenario === scenario), metrics = {};
        for (const key of new Set(group.flatMap(r => Object.keys(r.metrics)))) {
            const data = group.flatMap(r => r.metrics[key] || []).sort((a,b) => a-b);
            const q = p => +data[Math.ceil(p*data.length)-1].toFixed(3);
            metrics[key] = { n: data.length, median: q(.5), p95: q(.95) };
            if (key === 'phaseEarlyHit') metrics[key].hits = data.filter(Boolean).length;
        }
        report[scenario] = { metrics, runs: group.map(({ metrics: _, ...details }) => details) };
    }
    return report;
}
const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://localhost');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        if (url.pathname === '/' + token && req.method === 'POST') {
            let body = '';
            for await (const part of req) { body += part; if (body.length > 4000000) throw Error('Oversized report'); }
            const data = JSON.parse(body);
            if (data.error) throw Error(data.error);
            if (data.scenario !== order[results.length]) throw Error('Unexpected scenario');
            results.push(data); console.error('Finished', results.length, data.scenario, data.counts);
            res.end(JSON.stringify({ next: results.length < order.length ? order[results.length] : null }));
            if (results.length === order.length) {
                if (new Set(results.map(r => r.sha256)).size !== 1) throw Error('Input hashes differ');
                console.log(JSON.stringify(format(results), null, 2)); setTimeout(() => stop(), 250);
            }
            return;
        }
        if (url.pathname === '/') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html.replace('<head>', '<head><script src="/replay.js"></script>')); return;
        }
        if (url.pathname === '/replay.js') {
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
            res.end('const replayReportPath = "/' + token + '";\n' + fs.readFileSync(path.join(__dirname,'workspaceReplay.browser.js'),'utf8')); return;
        }
        if (!allowed.has(url.pathname)) { res.writeHead(404); res.end(); return; }
        const file = path.join(root, url.pathname.slice(1));
        res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript' : url.pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream');
        const bytes = fs.readFileSync(file);
        res.end(url.pathname === '/historyWorkers.js' ? instrument(bytes.toString()) : bytes);
    } catch (error) { res.writeHead(500); res.end(); stop(error); }
});
server.listen(0, '127.0.0.1', () => {
    child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-background-networking', '--window-size=1920,1080',
        '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port + '/?scene=' + order[0]],
    { windowsHide: true, stdio: 'ignore' });
    child.on('error', stop);
    child.on('exit', () => { if (!stopped) stop(Error('Chrome exited early')); });
    timer = setTimeout(() => stop(Error('Replay timed out')), 180000 * runs);
});
process.on('exit', () => {
    if (path.dirname(profile) !== path.resolve(os.tmpdir()) || !path.basename(profile).startsWith('plotter-replay-')) return;
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); }
    catch { console.error('Temporary profile retained:', profile); }
});
