/** Run the real workspace in an isolated Chromium profile, on loopback only. */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const root = path.resolve(__dirname, '..');
const token = randomUUID();
const browser = process.env.CHROME_PATH || (process.platform === 'win32' ?
    path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : 'google-chrome');
const scenarios = process.argv.includes('--overview-stall') ? ['overview-phase-stall-profile']
    : process.argv.includes('--overview-stages') ? ['overview-phase-kernel-base','overview-phase-kernel-new',
    'overview-phase-kernel-base-profile','overview-phase-kernel-new-profile']
    : process.argv.includes('--overview-phase') ? ['overview-phase-base','overview-phase-packed']
    : process.argv.includes('--phase-wait') ? ['full-resident-phase-serial', 'full-resident-phase-overlap']
    : process.argv.includes('--gpu-color-phase') ? ['full-resident-phase', 'full-legacy-phase',
    'full-legacy-phase-profile', 'full-resident-phase-profile']
    : process.argv.includes('--gpu-color') ? ['full-resident','full-legacy','full-legacy-profile','full-resident-profile']
    : process.argv.includes('--full-wavelet') ? ['full-cpu', 'full-auto', 'full-profile'] : ['single', 'overview', 'wavelet'];
if (process.argv.includes('--cpu-only')) scenarios.splice(1);
const stall = scenarios.includes('overview-phase-stall-profile');
const capturedPaths = process.env.BENCH_CAPTURED_TAPES?.split(path.delimiter);
if (capturedPaths && (!stall || capturedPaths.length !== 2))
    throw Error('BENCH_CAPTURED_TAPES needs two paths with --overview-stall');
function readCapturedTape(file) {
    const input = fs.readFileSync(file), bytes = 14500*104;
    const footer = 0x7f800000;
    const start = Array.from({length:104},(_,i) => i).find(offset => {
        if (input.length < offset+bytes) return false;
        for (let end=offset+100; end<offset+bytes; end+=104) if (input.readUInt32LE(end) !== footer) return false;
        return true;
    });
    if (start === undefined) throw Error('Need 14,500 contiguous Float32 × 25 frames in ' + file);
    return input.subarray(start,start+bytes);
}
const captured = capturedPaths?.map(readCapturedTape);
const loops = stall ? Number(process.env.BENCH_STALL_LOOPS || 9) : 1;
if (!Number.isSafeInteger(loops) || stall && (loops < 4 || loops > 60)) throw Error('BENCH_STALL_LOOPS must be between 4 and 60');
const runs = Number(process.env.BENCH_RUNS || (stall ? 1 : 2));
if (!Number.isSafeInteger(runs) || runs < 1) throw Error('BENCH_RUNS must be a positive integer');
const order = Array.from({ length: runs }, (_, i) => i % 2 ? [...scenarios].reverse() : scenarios).flat();
const results = [];
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const allowed = new Set(Array.from(html.matchAll(/(?:src|href)="([\w./-]+)"/g), match => '/' + match[1]));
// Serve the published implementation to baseline pages and this checkout to candidate pages.
const baselineHeatmap = scenarios.includes('overview-phase-base')
    ? execFileSync('git', ['show', '0e78188:waveletGpuHeatmap.js'], { cwd:root }) : null;
const baselineKernel = scenarios.includes('overview-phase-kernel-base')
    ? execFileSync('git', ['show', '0e78188:waveletGpu.js'], { cwd:root }) : null;
function replaceOnce(source, needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Worker instrumentation no longer matches ' + needle);
    return source.replace(needle, replacement);
}
function instrument(source) {
    source = source.replaceAll('\r\n','\n');
    for (const [needle, replacement] of [
        ['this.jobs.add(job);', 'this.jobs.add(job); globalThis.replayProbe.queued(this, job);'],
        ['slot.worker.postMessage({ id: job.id', 'globalThis.replayProbe.dispatch(this, job); slot.worker.postMessage({ id: job.id'],
        ['self.onmessage = async ({ data }) => {', 'self.onmessage = async ({ data }) => { const workStart = performance.now();'],
        ['self.postMessage({ id: data.id, result }, transfer);',
            'self.postMessage({ id: data.id, result, workMs: performance.now() - workStart, posted: performance.timeOrigin + performance.now() }, transfer);'],
        ['if (!job || data?.id !== job.id) return;', 'if (!job || data?.id !== job.id) return; globalThis.replayProbe.returned(this, job, data);']
    ]) source = replaceOnce(source, needle, replacement);
    if (stall) source = replaceOnce(source,
        'processor.step(Infinity);\n                    storeRows(processor.result(),rowStart,rowEnd);',
        `const copyStart=performance.now();
                    processor.step(Infinity);
                    globalThis.replayProbe.syncRows(copyStart,rowEnd-rowStart);
                    storeRows(processor.result(),rowStart,rowEnd);`);
    return source;
}
function instrumentGpu(source) {
    source = replaceOnce(source, "const input = processor.denseInput();", `const input = processor.denseInput();
            if (capture && viewOptions?.replayProfile)
                globalThis.replayProbe.gpuMetric('gpuForwardAndInput',performance.now()-started,started);`);
    source = replaceOnce(source, "let timer;", `let timer;
                const gpuProbe = capture && viewOptions?.replayProfile && device.features.has('timestamp-query') ?
                    api.replayTiming ??= {
                        queries:device.createQuerySet({type:'timestamp',count:4}),
                        resolved:device.createBuffer({size:32,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC})
                    } : null;
                if (gpuProbe) globalThis.replayProbe.gpuMetric('gpuHostPrepare',performance.now()-started,started);`);
    source = replaceOnce(source, "} } : {};\n                    const pass", `} } : {};
                    if (gpuProbe) {
                        const index = pipeline === first ? 0 : 2;
                        descriptor.timestampWrites = {querySet:gpuProbe.queries,beginningOfPassWriteIndex:index,endOfPassWriteIndex:index+1};
                    }
                    const pass`);
    return replaceOnce(source, "                device.queue.submit([encoder.finish()]);", `                let gpuTicks;
                if (gpuProbe) {
                    gpuTicks = device.createBuffer({size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
                    encoder.resolveQuerySet(gpuProbe.queries,0,4,gpuProbe.resolved,0);
                    encoder.copyBufferToBuffer(gpuProbe.resolved,0,gpuTicks,0,32);
                }
                device.queue.submit([encoder.finish()]);
                if (gpuTicks) {
                    const submitted = performance.now();
                    gpuTicks.mapAsync(GPUMapMode.READ).then(() => {
                        const ticks = new BigUint64Array(gpuTicks.getMappedRange());
                        const report = (key,ms) => globalThis.replayProbe.gpuMetric(key,ms,started);
                        const firstMs=Number(ticks[1]-ticks[0])/1e6, secondMs=Number(ticks[3]-ticks[2])/1e6;
                        report('gpuFirstPass',firstMs); report('gpuSecondPass',secondMs);
                        report('gpuKernels',firstMs+secondMs);
                        const elapsed=performance.now()-submitted;
                        report('gpuSubmitToTimestampMap',elapsed);
                        report('gpuQueueAndTimestampDelivery',Math.max(0,elapsed-firstMs-secondMs));
                    }).catch(() => {}).finally(() => gpuTicks.destroy());
                }`);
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
            metrics[key] = { n: data.length, median: q(.5), p95: q(.95),
                ...(key.endsWith('Draw') && {totalMsPerSecond:+(data.reduce((sum, ms) => sum+ms,0)/
                    group.reduce((sum, r) => sum+(r.measuredSeconds ?? 7),0)).toFixed(2)}),
                ...(key.endsWith('Gap') && {p99:q(.99), max:data.at(-1), over100ms:data.filter(ms => ms >= 100).length}) };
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
        if (captured && req.method === 'GET' && url.pathname.startsWith('/'+token+'/')) {
            const tape = captured[url.pathname.slice(token.length+2)];
            if (Buffer.isBuffer(tape)) { res.end(tape); return; }
        }
        if (url.pathname === '/' + token && req.method === 'POST') {
            const parts = [];
            let size = 0;
            for await (const part of req) {
                size += part.length;
                if (size > 4000000) throw Error('Oversized report');
                parts.push(part);
            }
            const body = Buffer.concat(parts);
            const data = JSON.parse(req.headers['content-encoding'] === 'gzip' ?
                gunzipSync(body,{maxOutputLength:64*1024*1024}) : body);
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
            res.end('const replayReportPath = "/' + token + '";\nconst replayLoops = ' + loops + ';\n' +
                'const replayCaptured = ' + Boolean(captured) + ';\n' +
                fs.readFileSync(path.join(__dirname,'workspaceReplay.browser.js'),'utf8')); return;
        }
        if (!allowed.has(url.pathname)) { res.writeHead(404); res.end(); return; }
        const file = path.join(root, url.pathname.slice(1));
        res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript' : url.pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream');
        const scenario = order[results.length];
        const baseline = scenario === 'overview-phase-base' && url.pathname === '/waveletGpuHeatmap.js' ? baselineHeatmap
            : scenario?.startsWith('overview-phase-kernel-base') && url.pathname === '/waveletGpu.js' ? baselineKernel : null;
        const bytes = baseline ?? fs.readFileSync(file);
        res.end(url.pathname === '/historyWorkers.js' ? instrument(bytes.toString())
            : url.pathname === '/waveletGpu.js' && scenario?.endsWith('-profile') && (stall || scenario.includes('-kernel-')) ?
                instrumentGpu(bytes.toString()) : bytes);
    } catch (error) { res.writeHead(500); res.end(); stop(error); }
});
server.listen(0, '127.0.0.1', () => {
    child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-background-networking', '--window-size=1920,1080',
        '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port + '/?scene=' + order[0]],
    { windowsHide: true, stdio: 'ignore' });
    child.on('error', stop);
    child.on('exit', () => { if (!stopped) stop(Error('Chrome exited early')); });
    timer = setTimeout(() => stop(Error('Replay timed out')), (180000 + (loops-1)*14500) * runs);
});
process.on('exit', () => {
    if (path.dirname(profile) !== path.resolve(os.tmpdir()) || !path.basename(profile).startsWith('plotter-replay-')) return;
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); }
    catch { console.error('Temporary profile retained:', profile); }
});
