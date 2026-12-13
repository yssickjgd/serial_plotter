const { spawn } = require('node:child_process');
const { readFile, readdir } = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { adapterInterfaces, findOpenOcd, openOcdEnv, probeError } = require('./openocd-runtime.cjs');
const { listUsbProbes } = require('./openocd-usb.cjs');

const maxReadBytes = 4096;
const shutdownTimeoutMs = 300;
const targetPattern = /^(?:target\/)?(stm32(?:c0x|f[0-47]x|g[04]x(?:_alt)?|h7x(?:_dual_bank)?|l0(?:_dual_bank)?|l1(?:_dual_bank)?|l4x|l5x|u5x|wbx|wlx|xl))(?:\.cfg)?$/;
const portableTargets = ['stm32c0x', 'stm32f0x', 'stm32f1x', 'stm32f2x', 'stm32f3x', 'stm32f4x', 'stm32f7x',
    'stm32g0x', 'stm32g0x_alt', 'stm32g4x', 'stm32g4x_alt', 'stm32h7x', 'stm32h7x_dual_bank', 'stm32l4x',
    'stm32l5x', 'stm32u5x', 'stm32wbx', 'stm32wlx', 'stm32xl'];
const bridgeFile = path.join(__dirname, 'openocd-bridge.tcl');

function normalizeSettings(settings) {
    const adapter = settings.probeAdapter;
    const target = targetPattern.exec(String(settings.probeTarget ?? '').trim())?.[1];
    const serial = String(settings.probeSerial ?? '').trim();
    const speed = settings.probeSpeed;
    const speedKhz = speed == null || speed === '' ? 1000 : Number(speed);
    if (!Object.hasOwn(adapterInterfaces, adapter)) throw probeError('PROBE_CONFIG', 'Select ST-Link, CMSIS-DAP or J-Link.');
    if (!target) throw probeError('PROBE_CONFIG', 'Select a supported STM32 Cortex-M OpenOCD target script.');
    if (!/^[\w.:-]{0,128}$/.test(serial)) throw probeError('PROBE_CONFIG', 'The probe serial has unsupported characters.');
    if (typeof speed === 'boolean' || !Number.isInteger(speedKhz) || speedKhz < 1 || speedKhz > 50000) {
        throw probeError('PROBE_CONFIG', 'The SWD clock must be between 1 and 50,000 kHz.');
    }
    return { adapter, target, serial, speedKhz };
}

async function openProbe(settings, options = {}) {
    const { signal, readTimeoutMs = 1000 } = options;
    const config = normalizeSettings(settings);
    const findRuntime = options.findRuntime ?? findOpenOcd;
    const spawnProcess = options.spawn ?? spawn;
    signal?.throwIfAborted();
    const runtime = await findRuntime({ ...settings, probeTarget: config.target }, { signal, install: true });
    if (!runtime) throw probeError('OPENOCD_CONFIG', 'No compatible OpenOCD runtime is available.');
    const { adapter, serial, target, speedKhz } = config;
    const stLinkConfig = adapter === 'st-link'
        ? await readFile(path.join(runtime.scriptsPath, 'interface/stlink.cfg'), 'utf8').catch(() => '')
        : '';
    const hasLegacyStLinkScript = /^\s*adapter driver hla\s*$/m.test(stLinkConfig);
    const adapterFile = hasLegacyStLinkScript ? 'stlink-dap' : adapterInterfaces[adapter];
    const transport = hasLegacyStLinkScript ? 'dapdirect_swd' : 'swd';
    const script = `target/${target}.cfg`;
    const args = [
        '-s', runtime.scriptsPath,
        '-c', 'gdb_port disabled', '-c', 'tcl_port disabled', '-c', 'telnet_port disabled',
        '-f', `interface/${adapterFile}.cfg`,
        '-c', `transport select ${transport}`
    ];
    if (serial) args.push('-c', `adapter serial {${serial}}`);
    args.push(
        '-f', script,
        '-c', `adapter speed ${speedKhz}`,
        '-c', 'reset_config none',
        // Stock target scripts use examine hooks to configure debug peripherals,
        // including registers that affect deep sleep and watchdog behavior.
        '-c', 'foreach cpu [target names] { $cpu configure -event examine-start {}; $cpu configure -event examine-end {} }',
        '-c', 'if {[[target current] cget -type] ne "cortex_m"} {error "A Cortex-M target is required"}',
        '-c', 'init',
        '-f', bridgeFile.replace(/\\/g, '/')
    );
    signal?.throwIfAborted();
    const child = spawnProcess(runtime.path, args, {
        cwd: runtime.scriptsPath, env: openOcdEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    const pipe = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let pending;
    let closing = false;
    let stderr = '';
    let lastReadReplyAt = null;
    let lastReadTimeout = null;
    let forceClose;
    let sequence = Promise.resolve();
    let closePromise;
    const exited = new Promise(resolve => child.once('close', resolve));
    const info = { ...config, transport, runtime, maxReadBytes };

    function finish(error, data) {
        if (!pending) return;
        const request = pending;
        pending = undefined;
        clearTimeout(request.timeout);
        if (error) request.reject(error);
        else request.resolve(data);
    }

    function stop(error = probeError('PROBE_DISCONNECTED', 'OpenOCD probe disconnected.')) {
        if (closePromise) return closePromise;
        closing = true;
        finish(error);
        child.stdin.end('quit\n');
        forceClose = setTimeout(() => child.kill(), shutdownTimeoutMs);
        forceClose.unref();
        closePromise = exited.then(() => undefined);
        return closePromise;
    }

    const onAbort = () => { void stop(signal.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('error', error => { void stop(error); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.stdin.on('error', error => { void stop(probeError('PROBE_DISCONNECTED', 'OpenOCD input pipe closed.', error)); });
    child.on('error', error => {
        void stop(probeError('PROBE_DISCONNECTED', `Could not start OpenOCD: ${error.message}`, error));
    });
    child.once('close', (exitCode, exitSignal) => {
        closing = true;
        if (lastReadTimeout) Object.assign(lastReadTimeout, { exitCode, exitSignal });
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(forceClose);
        pipe.close();
        const detail = stderr.trim();
        finish(probeError('PROBE_DISCONNECTED', detail ? `OpenOCD disconnected. ${detail}` : 'OpenOCD disconnected.'));
    });
    pipe.on('line', line => {
        if (!pending || !line.startsWith('PLOTTER ')) return;
        const response = line.slice('PLOTTER '.length);
        if (!pending.ready) lastReadReplyAt = Date.now();
        if (response.startsWith('error ')) {
            const message = response.slice('error '.length);
            if (pending.ready) void stop(probeError('PROBE_ATTACH_FAILED', message));
            // The Tcl loop consumed this command and can accept the next one.
            else finish(probeError('PROBE_READ_REJECTED', message));
        } else {
            finish(null, response);
        }
    });

    function request(command, timeoutMs, byteLength) {
        if (closing) return Promise.reject(probeError('PROBE_DISCONNECTED', 'OpenOCD probe disconnected.'));
        const started = performance.now(), requestedAt = Date.now();
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                if (command) lastReadTimeout = {
                    requestedAt, timedOutAt: Date.now(), timeoutMs, elapsedMs: performance.now() - started,
                    lastReadReplyAt, byteLength, pendingWriteBytes: child.stdin.writableLength,
                    stderr: stderr.split(/\r?\n/).filter(line => /^(?:Error|Warn)\s*:/i.test(line.trim())).join('\n').slice(-1200)
                };
                void stop(probeError('PROBE_TIMEOUT', command ? 'OpenOCD memory read timed out.' : 'OpenOCD attach timed out.'));
            }, timeoutMs);
            pending = { resolve, reject, timeout, ready: !command };
            if (command) child.stdin.write(command + '\n');
        });
    }

    try {
        if (signal?.aborted) throw signal.reason;
        if (await request(null, 10000) !== 'ready') {
            throw probeError('PROBE_ATTACH_FAILED', 'OpenOCD did not report a running target.');
        }
    } catch (error) {
        await stop(error);
        throw error;
    }
    return {
        info,
        close: () => stop(),
        readTimeoutDiagnostics: () => lastReadTimeout,
        async read(address, byteLength) {
            if (!Number.isInteger(address) || address < 0 || !Number.isInteger(byteLength) ||
                byteLength < 1 || byteLength > maxReadBytes || address + byteLength > 0x100000000) {
                throw probeError('PROBE_CONFIG', 'OpenOCD memory read is outside the address or block limits.');
            }
            const size = address % 4 === 0 && byteLength % 4 === 0 ? 4 : 1;
            const command = `read 0x${address.toString(16)} ${size * 8} ${byteLength / size}`;
            const reading = sequence.then(async () => {
                signal?.throwIfAborted();
                const response = await request(command, readTimeoutMs, byteLength);
                const values = response.startsWith('data ') ? response.slice(5).trim().split(/\s+/) : [];
                const pattern = size === 4 ? /^0x[\da-f]{1,8}$/i : /^0x[\da-f]{1,2}$/i;
                if (values.length !== byteLength / size || !values.every(value => pattern.test(value))) {
                    const error = probeError('PROBE_READ_FAILED', 'Invalid OpenOCD memory response.');
                    void stop(error);
                    throw error;
                }
                const bytes = Buffer.allocUnsafe(byteLength);
                for (let index = 0; index < values.length; index++) {
                    bytes.writeUIntLE(Number(values[index]), index * size, size);
                }
                return bytes;
            });
            sequence = reading.catch(() => {});
            return reading;
        }
    };
}

async function listProbes(settings = {}, options = {}) {
    const [runtime, devices] = await Promise.all([
        findOpenOcd(settings, { signal: options.signal }),
        listUsbProbes(options)
    ]);
    const scripts = runtime ? await readdir(path.join(runtime.scriptsPath, 'target')).catch(() => []) : [];
    const targets = scripts.filter(file => file.endsWith('.cfg') && targetPattern.test(file)).map(file => file.slice(0, -4)).sort();
    return { runtime, devices, targets: targets.length ? targets : portableTargets };
}

module.exports = { findOpenOcd, listProbes, openProbe };
