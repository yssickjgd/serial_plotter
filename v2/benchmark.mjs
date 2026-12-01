import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const directory = fileURLToPath(new URL('../', import.meta.url));
const compareXY = process.argv.includes('--xy');
const profileWave = process.argv.includes('--wave-profile');
const compareWave = profileWave || process.argv.includes('--wave');
const compareHeatmap = process.argv.includes('--heatmap');
const compareTrajectoryWorker = process.argv.includes('--trajectory-worker');
const waveReferences = new Map();
if (compareWave) for (const file of ['plotter.js','plotViewport.js']) {
    waveReferences.set('/'+file,execFileSync('git',['show','5a0397c:'+file],{cwd:directory,encoding:'utf8'}));
}
const xyReference = compareXY ? execFileSync('git',['show','5a0397c:analysisPlot.js'],{cwd:directory,encoding:'utf8'})
    .split('    function trajectory(')[1].split('    function extent(')[0] : null;
const server = createServer((req,res) => {
    const { pathname, searchParams } = new URL(req.url,'http://localhost');
    const leaf = pathname === '/' ? '/index.html' : pathname;
    const file = path.resolve(directory,'.'+leaf), ext = path.extname(file);
    const types = { '.js':'text/javascript', '.mjs':'text/javascript', '.html':'text/html', '.css':'text/css' };
    if (!file.startsWith(path.resolve(directory)+path.sep) || !types[ext]) { res.writeHead(404).end(); return; }
    if (compareXY && leaf === '/analysisPlot.js') {
        const script = readFileSync(file,'utf8').replace('})(globalThis);',
            '    AnalysisPlot.benchmarkReferenceRead = readPairs;\n' +
            '    AnalysisPlot.benchmarkRead = readTrajectoryPairs;\n' +
            '    AnalysisPlot.benchmarkReference = function(' + xyReference + '})(globalThis);');
        res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(script);
        return;
    }
    if (compareWave && searchParams.has('wave-reference')) {
        if (pathname === '/') {
            const page = readFileSync(file,'utf8').replace(
                /src="(plotter|plotViewport)\.js"/g,'src="$1.js?wave-reference"');
            res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
            return;
        }
        if (waveReferences.has(leaf)) {
            res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(waveReferences.get(leaf));
            return;
        }
    }
    const stream = createReadStream(file);
    stream.on('open', () => { res.writeHead(200,{'Content-Type':types[ext]+'; charset=utf-8'}); stream.pipe(res); });
    stream.on('error', () => res.writeHead(404).end());
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin = 'http://127.0.0.1:'+server.address().port;
const browser = process.env.CHROME_PATH || (process.platform === 'win32'
    ? path.join(process.env.ProgramFiles,'Google','Chrome','Application','chrome.exe') : 'google-chrome');
const quick = process.argv.includes('--quick');
const removeDc = process.argv.includes('--remove-dc');
if (removeDc && !process.argv.includes('--workspace')) throw Error('--remove-dc requires --workspace');
const overview = compareTrajectoryWorker || compareXY || compareWave || process.argv.includes('--overview');
const order = compareTrajectoryWorker ? (quick ? ['workspace-trajectory-cpu','workspace-trajectory-worker'] :
    ['workspace-trajectory-cpu','workspace-trajectory-worker','workspace-trajectory-worker','workspace-trajectory-cpu']) :
    compareHeatmap ? (quick ? ['workspace-canvas','workspace-gpu'] :
    ['workspace-canvas','workspace-gpu','workspace-gpu','workspace-canvas']) :
    profileWave ? ['wave-reference'] : compareWave ?
    (quick ? ['wave-reference','wave-optimized'] : ['wave-reference','wave-optimized','wave-optimized','wave-reference']) :
    compareXY ?
    (quick ? ['xy-reference','xy-optimized'] : ['xy-reference','xy-optimized','xy-optimized','xy-reference']) :
    process.argv.includes('--workspace') ?
    (quick ? ['main','workspace-v2'] : ['main','workspace-v2','workspace-v2','main']) :
    process.argv.includes('--residual') ?
    (quick ? ['v2-previous','v2-stream'] : ['v2-previous','v2-stream','v2-stream','v2-previous']) :
    process.argv.includes('--stream') ?
    (quick ? ['v2-full','v2-stream'] : ['v2-full','v2-stream','v2-stream','v2-full']) :
    (quick ? ['main','v2'] : ['main','v2','v2','main']);

async function waitFor(check) {
    let last;
    for (let i=0;i<150;i++) {
        try { const found = await check(); if (found) return found; }
        catch (error) { last=error; }
        await delay(100);
    }
    throw Error('Chrome readiness timed out', {cause:last});
}

async function measure(variant, plotSize) {
    const profile = mkdtempSync(path.join(tmpdir(),'plotter-v2-bench-'));
    const child = spawn(browser,['--headless=new','--no-first-run','--disable-background-networking',
        '--window-size=1650,1100','--disable-background-timer-throttling','--remote-debugging-port=0',
        '--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
    child.on('error', error => console.error(error.message));
    let ws;
    try {
        const file = path.join(profile,'DevToolsActivePort');
        const number = await waitFor(() => existsSync(file) && readFileSync(file,'utf8').split(/\r?\n/)[0]);
        const [tab] = await (await fetch('http://127.0.0.1:'+number+'/json/list')).json();
        ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise((resolve,reject) => { ws.onopen=resolve; ws.onerror=reject; });
        const pending = new Map();
        let sequence = 0;
        ws.onmessage = ({data}) => {
            const reply = JSON.parse(data), request = pending.get(reply.id);
            if (!request) return;
            pending.delete(reply.id); clearTimeout(request.timer);
            if (reply.error) request.reject(new Error(reply.error.message));
            else request.resolve(reply.result);
        };
        const call = (method,params) => new Promise((resolve,reject) => {
            const id = ++sequence;
            const timer = setTimeout(() => { pending.delete(id); reject(Error(method+' timed out')); },50000);
            pending.set(id,{resolve,reject,timer});
            ws.send(JSON.stringify({id,method,params}));
        });
        const evalBrowser = async expression => {
            const response = await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
            if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
            return response.result.value;
        };
        const originalWorkspace = compareXY || compareWave || variant === 'main' || variant.startsWith('workspace-');
        const route = originalWorkspace ? '/' + (variant !== 'main' ? '?engine=v2' : '?engine=legacy') : '/v2/index.html?bench' +
            (variant === 'v2-full' ? '&fullWavelet' : '') + (variant === 'v2-previous' ? '&singleBandWorker' : '');
        const flags = variant === 'wave-reference' ? '&wave-reference' : variant === 'workspace-gpu' ? '&heatmap=webgpu' :
            variant.startsWith('xy-') || variant === 'workspace-trajectory-cpu' ? '&trajectory=cpu' : '';
        await call('Page.navigate',{url:origin+route+flags});
        await waitFor(() => evalBrowser(originalWorkspace ? 'Boolean(globalThis.SerialPlotter?.application)' : 'Boolean(globalThis.v2?.ready)'));
        return await evalBrowser(`import('/v2/benchProbe.mjs').then(probe=>probe.run(${JSON.stringify(variant)},${JSON.stringify(plotSize)},${overview},${removeDc}))`);
    } finally {
        if (ws?.readyState === WebSocket.OPEN && child.exitCode === null) {
            ws.send(JSON.stringify({id:100000,method:'Browser.close'}));
            await Promise.race([once(child,'exit').catch(()=>{}),delay(1800)]);
        }
        ws?.close();
        if (child.exitCode === null) child.kill();
        const parent = path.resolve(tmpdir()), target = path.resolve(profile);
        if (path.dirname(target) === parent && path.basename(target).startsWith('plotter-v2-bench-')) {
            try { rmSync(target,{recursive:true,force:true,maxRetries:4,retryDelay:120}); }
            catch { console.error('Chrome profile retained '+target); }
        }
    }
}

try {
    const results = [];
    for (const variant of order) {
        const plotSize = results[0]?.plotSize ?? (variant.startsWith('v2-') ? [731,308] : undefined);
        let result;
        for (let attempt=0; !result; attempt++) {
            try { result = await measure(variant,plotSize); }
            catch (error) {
                if (error.cause?.message !== 'bad port' || attempt >= 2) throw error;
                console.error('Chrome selected a blocked debugging port; retrying with a new profile');
            }
        }
        results.push(result);
        console.error(JSON.stringify(result));
    }
    if (compareWave) {
        const expected = JSON.stringify(results[0].waveVerification);
        if (results.some(result=>JSON.stringify(result.waveVerification) !== expected))
            throw Error('Waveform vertices or SVG export differ across layout versions');
    }
    console.log(JSON.stringify(results,null,2));
} finally { server.closeAllConnections(); server.close(); }
