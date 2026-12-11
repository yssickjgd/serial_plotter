const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const release = '0.12.0-7';
// https://xpack-dev-tools.github.io/openocd-xpack/blog/2025/10/05/openocd-v0-12-0-7-released/#checksums
const checksums = {
    'win32-x64': '6bfd3c97135aafef8affc9af1acf34fd0e2b9ca26044506f6abd7f95b7630052',
    'linux-x64': '94b3790983beaf8ed57e646c0620dd66d705fddae03d290823a6ed3b439468d6',
    'linux-arm64': 'db73a3ab91c556ecec2405a7e02d404b11139df6aba1031cad94a7e6766d06cc',
    'darwin-x64': '668ad25350103a4357e11629ec833eae5982e973889ce25bad0c2963e37fa8bf',
    'darwin-arm64': '667342c086984f3e5a55b4e0d5f711add13fb04de040fca493303000e6c19327'
};
const executableName = process.platform === 'win32' ? 'openocd.exe' : 'openocd';
const maxArchiveBytes = 24 * 1024 * 1024;
const adapterInterfaces = { 'st-link': 'stlink', 'cmsis-dap': 'cmsis-dap', jlink: 'jlink' };

function probeError(code, message, cause) {
    return Object.assign(new Error(message, { cause }), { code });
}

async function isFile(file) {
    return fs.stat(file).then(stat => stat.isFile()).catch(() => false);
}

function openOcdEnv() {
    const env = { ...process.env };
    delete env.OPENOCD_SCRIPTS;
    return env;
}

async function describe(binary, source, { signal, run, env, adapter, target }) {
    signal?.throwIfAborted();
    if (!await isFile(binary)) return null;
    const executable = await fs.realpath(binary).catch(() => null);
    if (!executable) return null;
    const prefix = path.resolve(path.dirname(executable), '..');
    const scriptDirectories = [
        env.OPENOCD_SCRIPTS,
        path.join(prefix, 'share', 'openocd', 'scripts'),
        path.join(prefix, 'openocd', 'scripts'),
        path.join(prefix, 'scripts')
    ];
    let scriptsPath;
    for (const directory of scriptDirectories.filter(value => typeof value === 'string' && path.isAbsolute(value))) {
        const config = target ? `target/${target}.cfg` : 'target/stm32f4x.cfg';
        if (!await isFile(path.join(directory, config))) continue;
        if (adapter && !await isFile(path.join(directory, 'interface', adapterInterfaces[adapter] + '.cfg'))) continue;
        scriptsPath = directory;
        break;
    }
    if (!scriptsPath) return null;
    const options = { timeout: 3000, windowsHide: true, signal, cwd: scriptsPath, env: openOcdEnv() };
    try {
        const versionOutput = await run(executable, ['--version'], options);
        const match = /Open On-Chip Debugger (\d+)\.(\d+)\.(\d+)/.exec(`${versionOutput.stdout ?? ''}\n${versionOutput.stderr ?? ''}`);
        if (!match || Number(match[1]) === 0 && Number(match[2]) < 12) return null;
        if (adapter) {
            const adapters = await run(executable, ['-c', 'noinit', '-c', 'adapter list', '-c', 'shutdown'], options);
            const lines = `${adapters.stdout ?? ''}\n${adapters.stderr ?? ''}`.split(/\r?\n/);
            // OpenOCD releases print numbered names, while newer builds append supported transports.
            const driverName = /^(?:\d+\s*:\s*)?([\w-]+)(?:\s+\{[^}]*\})?$/;
            if (!lines.some(line => driverName.exec(line.trim())?.[1] === adapter)) return null;
        }
        return { path: executable, scriptsPath, source, version: match.slice(1).join('.') };
    } catch (error) {
        signal?.throwIfAborted();
        return null;
    }
}

const runtimeCache = path.resolve(__dirname, '../../.runtime-v3/openocd');

async function installedCandidates(env) {
    const pathEntries = (env.PATH || env.Path || '').split(path.delimiter);
    const candidates = pathEntries.map(entry => entry.replace(/^"|"$/g, '')).filter(entry => path.isAbsolute(entry))
        .map(directory => [path.join(directory, executableName), 'path']);
    if (process.platform === 'win32' && env.SystemDrive) {
        const directory = path.join(env.SystemDrive + path.sep, 'clion_stm32_toolchains');
        const entries = await fs.readdir(directory).catch(() => []);
        for (const entry of entries.filter(name => /^openocd-/i.test(name)).sort().reverse()) {
            candidates.push([path.join(directory, entry, 'bin', executableName), 'installed']);
        }
    }
    return candidates;
}

async function readArchiveResponse(response, limit) {
    if (!response.ok || !response.body) throw new Error(`OpenOCD download returned HTTP ${response.status}`);
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) throw new Error('OpenOCD archive exceeds the download size limit');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
}

async function downloadRange(fetchArchive, url, first, end, total, signal) {
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await fetchArchive(url, {
                headers: { Range: `bytes=${first}-${end - 1}` },
                signal: AbortSignal.any([signal, AbortSignal.timeout(45000)])
            });
            if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${first}-${end - 1}/${total}`) {
                await response.body?.cancel();
                throw new Error(`Invalid OpenOCD download range at byte ${first}`);
            }
            const bytes = await readArchiveResponse(response, end - first);
            if (bytes.length !== end - first) throw new Error(`Incomplete OpenOCD download range at byte ${first}`);
            return bytes;
        } catch (error) {
            signal.throwIfAborted();
            if (attempt >= 2) throw error;
        }
    }
}

async function downloadArchive(file, digest, fetchArchive, signal) {
    const url = `https://github.com/xpack-dev-tools/openocd-xpack/releases/download/v${release}/${file}`;
    const response = await fetchArchive(url, { signal, headers: { Range: 'bytes=0-0' } });
    let bytes;
    if (response.status === 206) {
        const total = Number(/^bytes 0-0\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')?.[1]);
        if (!Number.isInteger(total) || total < 1 || total > maxArchiveBytes) {
            await response.body?.cancel();
            throw new Error('Invalid OpenOCD archive size');
        }
        const first = await readArchiveResponse(response, 1);
        if (first.length !== 1) throw new Error('Incomplete OpenOCD download range at byte 0');
        bytes = Buffer.allocUnsafe(total);
        bytes[0] = first[0];
        const controller = new AbortController(), rangeSignal = AbortSignal.any([signal, controller.signal]);
        const chunkSize = 256 * 1024;
        // Bound concurrent requests and retry individual ranges when a slow download is interrupted.
        for (let offset = 1; offset < total; offset += 4 * chunkSize) {
            const tasks = [];
            for (let start = offset; start < Math.min(offset + 4 * chunkSize, total); start += chunkSize) {
                tasks.push(downloadRange(fetchArchive, url, start, Math.min(total, start + chunkSize), total, rangeSignal)
                    .then(chunk => chunk.copy(bytes, start)));
            }
            try { await Promise.all(tasks); }
            catch (error) { controller.abort(); throw error; }
        }
    } else {
        bytes = await readArchiveResponse(response, maxArchiveBytes);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('OpenOCD archive SHA-256 mismatch');
    return bytes;
}

async function installRuntime(directory, packageKey, destination, options) {
    const digest = checksums[packageKey];
    if (!digest) {
        throw probeError('OPENOCD_INSTALL', `No portable OpenOCD package for ${packageKey}. Set the local OpenOCD executable path.`);
    }
    const signal = AbortSignal.any([AbortSignal.timeout(300000), ...(options.signal ? [options.signal] : [])]);
    const name = `xpack-openocd-${release}`;
    const extension = process.platform === 'win32' ? 'zip' : 'tar.gz';
    const file = `${name}-${packageKey}.${extension}`;
    let staging;
    try {
        await fs.mkdir(directory, { mode: 0o700, recursive: true });
        staging = await fs.mkdtemp(path.join(directory, '.install-'));
        const archivePath = path.join(staging, file);
        await fs.writeFile(archivePath, await downloadArchive(file, digest, options.fetchArchive, signal), { flag: 'wx', mode: 0o600 });
        await options.run('tar', ['-xf', archivePath, '-C', staging], { signal, windowsHide: true });
        const unpacked = path.join(staging, name);
        const binary = path.join(unpacked, 'bin', executableName);
        const checked = await describe(binary, 'private', { ...options, signal });
        if (!checked) throw new Error('Extracted OpenOCD is incompatible with this system or target');
        signal.throwIfAborted();
        try {
            await fs.rename(unpacked, destination);
        } catch (error) {
            const installed = await describe(path.join(destination, 'bin', executableName), 'private', { ...options, signal });
            if (installed) return installed;
            throw error;
        }
        return {
            ...checked,
            path: path.join(destination, path.relative(unpacked, checked.path)),
            scriptsPath: path.join(destination, path.relative(unpacked, checked.scriptsPath))
        };
    } catch (error) {
        options.signal?.throwIfAborted();
        throw probeError('OPENOCD_INSTALL', `Could not install the portable OpenOCD runtime: ${error.message}. Set the local OpenOCD executable path to use a manual installation.`, error);
    } finally {
        if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
}

async function findOpenOcd(settings = {}, options = {}) {
    const env = options.env ?? process.env;
    const { signal } = options;
    const target = String(settings.probeTarget || '').match(/^(?:target\/)?(stm32[a-z0-9_]+?)(?:\.cfg)?$/)?.[1];
    const adapter = Object.hasOwn(adapterInterfaces, settings.probeAdapter) ? settings.probeAdapter : undefined;
    const inspect = { signal, env, target, adapter, run: options.exec ?? exec, fetchArchive: options.fetch ?? globalThis.fetch };
    const configured = settings.openocdPath || env.OPENOCD_PATH;
    if (configured) {
        if (typeof configured !== 'string' || !path.isAbsolute(configured) ||
            path.basename(configured).toLowerCase() !== executableName) {
            throw probeError('OPENOCD_CONFIG', `Specify an absolute path to ${executableName}.`);
        }
        const runtime = await describe(configured, 'configured', inspect);
        if (runtime) return runtime;
        throw probeError('OPENOCD_CONFIG', 'The configured OpenOCD is unavailable or incompatible. Select OpenOCD 0.12 or later with the required adapter and STM32 target scripts.');
    }
    const directory = options.cacheDirectory ?? runtimeCache;
    const packageKey = `${process.platform}-${process.arch}`;
    const destination = path.join(directory, `xpack-openocd-${release}-${packageKey}`);
    const portable = [path.join(destination, 'bin', executableName), 'private'];
    const candidates = [...await installedCandidates(env), portable];
    for (const [binary, source] of candidates) {
        const runtime = await describe(binary, source, source === 'private' ? { ...inspect, env: {} } : inspect);
        if (runtime) return runtime;
    }
    if (!options.install) return null;
    return installRuntime(directory, packageKey, destination, { ...inspect, env: {} });
}

module.exports = { adapterInterfaces, exec, findOpenOcd, openOcdEnv, probeError };
