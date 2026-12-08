'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, open, readFile, stat, unlink, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const root = resolve(__dirname, '..');
const runtime = join(root, '.runtime-v3');
const defaultPort = 7820;

async function withDependencyLock(callback) {
    await mkdir(runtime, { recursive: true });
    const filename = join(runtime, 'install.lock');
    const deadline = Date.now() + 120000;
    let lock;
    for (;;) {
        try { lock = await open(filename, 'wx'); break; }
        catch (cause) {
            if (cause.code !== 'EEXIST') throw cause;
            const owner = Number(await readFile(filename, 'utf8').catch(() => 0));
            if (Number.isSafeInteger(owner) && owner > 0) {
                try { process.kill(owner, 0); }
                catch (cause) {
                    if (cause.code === 'ESRCH') await unlink(filename).catch(() => {});
                }
            } else if (Date.now() - await stat(filename).then(file => file.mtimeMs, () => Date.now()) > 30000)
                await unlink(filename).catch(() => {});
            if (Date.now() > deadline) throw new Error('等待其它实例安装 Node.js 依赖超时');
            await delay(250);
        }
    }
    try {
        await lock.writeFile(String(process.pid));
        return await callback();
    } finally {
        await lock.close();
        await unlink(filename).catch(() => {});
    }
}

async function installed() {
    const body = await readFile(join(root, 'package-lock.json'));
    const lock = JSON.parse(body);
    const requirements = { ...lock.packages[''].dependencies, ...lock.packages[''].optionalDependencies };
    // A supported platform can immediately reuse an existing installation.
    let complete = true;
    for (const name of Object.keys(requirements)) {
        const manifest = join(root, 'node_modules', name, 'package.json');
        const version = await readFile(manifest, 'utf8').then(text => JSON.parse(text).version, () => null);
        if (version !== lock.packages['node_modules/' + name]?.version) { complete = false; break; }
    }
    return { complete, signature: createHash('sha256').update(body).update(process.platform + '/' + process.arch).digest('hex') };
}

async function setupDependencies() {
    const stamp = join(runtime, 'dependencies');
    const ready = async () => {
        const { complete, signature } = await installed();
        if (complete) return true;
        if ((await readFile(stamp, 'utf8').catch(() => null)) !== signature) return false;
        try { require.resolve('ws'); return true; }
        catch { return false; }
    };
    if (await ready()) return;
    return withDependencyLock(async () => {
        if (await ready()) return;
        console.log('正在安装 Node.js 后端依赖…');
        const npm = process.platform === 'win32'
            ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
            : join(dirname(process.execPath), 'npm');
        const run = process.platform === 'win32' ? [process.execPath, [npm]] : [npm, []];
        const child = spawn(run[0], [...run[1], 'ci', '--omit=dev', '--no-fund', '--no-audit'],
            { cwd: root, stdio: 'inherit', windowsHide: true });
        const [code] = await once(child, 'exit');
        if (code !== 0) throw new Error('Node.js 后端依赖安装失败');
        await writeFile(stamp, (await installed()).signature);
    });
}

async function selectEngine(requested, probe, report = console.warn) {
    if (requested === 'cpu') return 'cpu';
    try { if (await probe()) return 'cuda'; }
    catch (cause) { report('CUDA 初始化失败，使用 CPU。' + cause.message); return 'cpu'; }
    report('CUDA 不可用，使用 CPU。');
    return 'cpu';
}

async function probeCuda() {
    const { createCuda, prepareCuda } = require('../backend/node_cuda.cjs');
    const device = await createCuda() ?? (typeof prepareCuda === 'function' && await prepareCuda() ? await createCuda() : null);
    if (!device) return false;
    await device.dispose?.();
    return true;
}

function openBrowser(address) {
    const commands = {
        win32: ['rundll32.exe', ['url.dll,FileProtocolHandler', address]],
        darwin: ['open', [address]],
        linux: ['xdg-open', [address]]
    };
    const launch = commands[process.platform];
    if (!launch) return;
    const proc = spawn(...launch, { stdio: 'ignore', detached: true, windowsHide: true });
    proc.on('error', cause => console.warn('请在浏览器打开 ' + address + '（' + cause.message + '）'));
    proc.unref();
}

async function listenForWorkspace(service, port, report = console.warn) {
    if (port !== undefined) return service.listen({ port: Number(port) });
    try { return await service.listen({ port: defaultPort }); }
    catch (cause) {
        if (cause.code !== 'EADDRINUSE') throw cause;
        report('默认端口 ' + defaultPort + ' 已被占用，本次使用临时端口和独立的浏览器配置。');
        return service.listen({ port: 0 });
    }
}

async function main(argv = process.argv.slice(2)) {
    const { values } = parseArgs({ args: argv, options: {
        port: { type: 'string' }, engine: { type: 'string', default: 'auto' },
        'no-open': { type: 'boolean' }, open: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    } });
    if (values.help) {
        console.log('start-v3 [--port PORT] [--engine auto|cpu|cuda] [--no-open]');
        console.log('默认端口为 ' + defaultPort + '，占用时使用临时端口。--port 0 始终使用临时端口。');
        return;
    }
    if (values.port !== undefined && (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535))
        throw new Error('端口需为 0–65535 的整数');
    if (!['auto', 'cpu', 'cuda'].includes(values.engine)) throw new Error('计算引擎需为 auto、cpu 或 cuda');
    await setupDependencies();
    const engine = await selectEngine(values.engine, probeCuda);
    const { createBackendServer } = require('../backend/node_service.cjs');
    const service = createBackendServer({ engine, log: message => {
        const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        console.log(`[${time} 通讯] ${message}`);
    } });
    const closing = () => service.close().catch(cause => { console.error(cause.message); process.exitCode = 1; });
    process.once('SIGINT', closing);
    process.once('SIGTERM', closing);
    try {
        const address = await listenForWorkspace(service, values.port);
        console.log('SerialPlotter V3: ' + address + '/');
        console.log('访问码: ' + service.accessCode);
        console.log('分析引擎: ' + engine);
        if (!values['no-open']) openBrowser(address + '/');
    } catch (cause) {
        await service.close();
        throw cause;
    }
}

if (require.main === module) void main().catch(cause => { console.error(cause.message); process.exitCode = 1; });
module.exports = { selectEngine, listenForWorkspace };
