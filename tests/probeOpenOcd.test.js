const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const settings = { probeAdapter: 'st-link', probeTarget: 'stm32f4x', probeSpeed: 8000 };
const runtime = { path: 'openocd', scriptsPath: __dirname, source: 'path', version: '0.12.0' };

function backend() {
    return require('../backend/probe/openocd.cjs');
}

function emulator(startup = 'ready', onRead = '') {
    return (_file, args, options) => {
        assert.ok(args.includes('gdb_port disabled'));
        assert.ok(args.includes('tcl_port disabled'));
        assert.ok(args.includes('telnet_port disabled'));
        assert.ok(args.includes('transport select swd'));
        assert.ok(args.includes('reset_config none'));
        assert.ok(args.includes('adapter speed 8000'));
        return spawn(process.execPath, ['-e', `
            const lines = require('node:readline').createInterface({ input: process.stdin });
            console.log(${JSON.stringify('PLOTTER ' + startup)});
            lines.on('line', line => {
                if (line === 'quit') return lines.close();
                if (!/^read 0x[0-9a-f]+ (8|32) [0-9]+$/.test(line)) process.exit(1);
                ${onRead}
                const [, address, width, count] = line.split(' ');
                if (address === '0x20000000' && width === '32' && count === '2') {
                    console.log('PLOTTER data 0x78563412 0xfedcba98');
                } else if (address === '0x20000001' && width === '8' && count === '3') {
                    console.log('PLOTTER data 0x1 0xff 0x20');
                } else {
                    console.log('PLOTTER error bad read');
                }
            });
            lines.on('close', () => process.exit(0));
        `], options);
    };
}

test('OpenOCD selects only a running target and reads aligned words and unaligned bytes', async t => {
    const { openProbe } = backend();
    const probe = await openProbe(settings, { findRuntime: async () => runtime, spawn: emulator() });
    t.after(() => probe.close());
    const [words, bytes] = await Promise.all([probe.read(0x20000000, 8), probe.read(0x20000001, 3)]);
    assert.deepEqual(words, Buffer.from([0x12, 0x34, 0x56, 0x78, 0x98, 0xba, 0xdc, 0xfe]));
    assert.deepEqual(bytes, Buffer.from([1, 255, 32]));
    await Promise.all([probe.close(), probe.close()]);
    await assert.rejects(probe.read(0x20000000, 8), { code: 'PROBE_DISCONNECTED' });
});

test('OpenOCD reports a halted target without requesting resume', async () => {
    const { openProbe } = backend();
    await assert.rejects(openProbe(settings, {
        findRuntime: async () => runtime, spawn: emulator('error target state is halted')
    }), /target state is halted/);
});

test('one OpenOCD memory rejection leaves the pipe usable for the next group', async t => {
    const { openProbe } = backend();
    const probe = await openProbe(settings, {
        findRuntime: async () => runtime,
        spawn: emulator('ready', `
            if (!globalThis.failedOnce) {
                globalThis.failedOnce = true;
                console.log('PLOTTER error injected read rejection');
                return;
            }
        `)
    });
    t.after(() => probe.close());
    await assert.rejects(probe.read(0x20000000, 8), {
        code: 'PROBE_READ_REJECTED', message: 'injected read rejection'
    });
    assert.deepEqual(await probe.read(0x20000000, 8), Buffer.from([0x12, 0x34, 0x56, 0x78, 0x98, 0xba, 0xdc, 0xfe]));
});

test('OpenOCD rejects invalid Tcl parameters before runtime selection', async () => {
    const { openProbe } = backend();
    const findRuntime = () => { throw new Error('must validate before starting OpenOCD'); };
    const attempts = [
        { probeTarget: '../stm32f4x.cfg' },
        { probeAdapter: 'jlink; shutdown' },
        { probeSpeed: 0 },
        { probeSpeed: '1000; shutdown' },
        { probeSerial: '[shutdown]' }
    ];
    for (const invalid of attempts) {
        await assert.rejects(openProbe({ ...settings, ...invalid }, { findRuntime }), { code: 'PROBE_CONFIG' });
    }
});

test('OpenOCD abort closes pending reads and releases the child', async () => {
    const { openProbe } = backend();
    const controller = new AbortController();
    const probe = await openProbe(settings, {
        findRuntime: async () => runtime, spawn: emulator('ready', 'return;'), signal: controller.signal
    });
    const read = probe.read(0x20000000, 8);
    controller.abort();
    await assert.rejects(read, { name: 'AbortError' });
    await probe.close();
});

test('OpenOCD read timeout closes the response stream and retains timing and error output', async t => {
    const { openProbe } = backend();
    const probe = await openProbe(settings, {
        findRuntime: async () => runtime, readTimeoutMs: 100,
        spawn: emulator('ready', `
            if (globalThis.receivedFirstRead) {
                console.error('Warn : probe test stopped replying');
                return;
            }
            globalThis.receivedFirstRead = true;
        `)
    });
    t.after(() => probe.close());
    await probe.read(0x20000000, 8);
    assert.equal(probe.readTimeoutDiagnostics(), null);
    await assert.rejects(probe.read(0x20000000, 8), { code: 'PROBE_TIMEOUT' });
    await assert.rejects(probe.read(0x20000000, 8), { code: 'PROBE_DISCONNECTED' });
    await probe.close();
    const report = probe.readTimeoutDiagnostics();
    assert.equal(report.byteLength, 8);
    assert.equal(report.timeoutMs, 100);
    assert.ok(report.lastReadReplyAt <= report.requestedAt && report.requestedAt < report.timedOutAt);
    assert.ok(report.elapsedMs >= 95);
    assert.match(report.stderr, /probe test stopped replying/);
    assert.equal(report.exitCode, 0);
});

test('OpenOCD rejects an incompatible configured executable', async t => {
    const { findOpenOcd } = backend();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'scientific-plotter-probe-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(path.join(directory, 'bin'));
    await mkdir(path.join(directory, 'scripts', 'target'), { recursive: true });
    await writeFile(path.join(directory, 'scripts', 'target', 'stm32f4x.cfg'), '');
    const executable = path.join(directory, 'bin', process.platform === 'win32' ? 'openocd.exe' : 'openocd');
    await writeFile(executable, '', { mode: 0o700 });
    await assert.rejects(findOpenOcd({ openocdPath: executable }, {
        exec: async () => ({ stderr: 'Open On-Chip Debugger 0.11.0' })
    }), { code: 'OPENOCD_CONFIG' });
});

test('OpenOCD uses a compatible PATH runtime before installing', async t => {
    const { findOpenOcd } = backend();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'scientific-plotter-probe-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const bin = path.join(directory, 'bin');
    const scripts = path.join(directory, 'scripts');
    await mkdir(bin);
    await mkdir(path.join(scripts, 'target'), { recursive: true });
    await mkdir(path.join(scripts, 'interface'));
    await writeFile(path.join(scripts, 'target', 'stm32f4x.cfg'), '');
    await writeFile(path.join(scripts, 'interface', 'stlink.cfg'), '');
    await writeFile(path.join(bin, process.platform === 'win32' ? 'openocd.exe' : 'openocd'), '', { mode: 0o700 });
    const result = await findOpenOcd(settings, {
        env: { PATH: bin }, install: true, cacheDirectory: path.join(directory, 'cache'),
        exec: async (_binary, args) => ({
            stderr: args.includes('--version') ? 'Open On-Chip Debugger 0.12.0' : '1: st-link'
        }),
        fetch: () => { throw new Error('installed OpenOCD must be reused'); }
    });
    assert.equal(result.source, 'path');
    assert.equal(result.version, '0.12.0');
    const xpack = await findOpenOcd(settings, {
        env: { PATH: bin }, cacheDirectory: path.join(directory, 'cache'),
        exec: async (_binary, args) => ({
            stderr: args.includes('--version') ? 'xPack Open On-Chip Debugger 0.12.0+dev-02228-ge5888bda3-dirty' :
                'cmsis-dap      { jtag swd }\r\nst-link        { jtag swd swim }\r\nshutdown command invoked'
        })
    });
    assert.equal(xpack?.version, '0.12.0');
});

test('OpenOCD rejects an unverified portable download without promoting it', async t => {
    const { findOpenOcd } = backend();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'scientific-plotter-probe-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(path.join(directory, 'cache'));
    const { readdir } = require('node:fs/promises');
    await assert.rejects(findOpenOcd({}, {
        install: true, env: {}, cacheDirectory: path.join(directory, 'cache'),
        exec: async (...args) => { throw new Error('unexpected execution ' + args[0]); },
        fetch: async () => new Response('not an approved archive')
    }), { code: 'OPENOCD_INSTALL', message: /SHA-256/ });
    assert.deepEqual(await readdir(path.join(directory, 'cache')), []);
});

test('a partial OpenOCD download retries just the interrupted range before verification', async t => {
    const { findOpenOcd } = backend();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'scientific-plotter-probe-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const requests = [];
    await assert.rejects(findOpenOcd({}, {
        install: true, env: {}, cacheDirectory: directory,
        exec: () => assert.fail('Unverified archive must not be extracted'),
        fetch: async (_url, { headers }) => {
            const range = headers?.Range;
            requests.push(range);
            if (range === 'bytes=0-0')
                return new Response(Uint8Array.of(8), { status: 206, headers: { 'Content-Range': 'bytes 0-0/9' } });
            if (range === 'bytes=1-8' && requests.length === 2) throw new Error('interrupted');
            assert.equal(range, 'bytes=1-8');
            return new Response(new Uint8Array(8), { status: 206, headers: { 'Content-Range': 'bytes 1-8/9' } });
        }
    }), { code: 'OPENOCD_INSTALL', message: /SHA-256/ });
    assert.deepEqual(requests, ['bytes=0-0', 'bytes=1-8', 'bytes=1-8']);
});

test('Windows lists connected debug probes but skips serial interfaces and location identifiers', async () => {
    const { listUsbProbes } = require('../backend/probe/openocd-usb.cjs');
    const stdout = [
        'Microsoft PnP Utility',
        '',
        'Instance ID: USB\\VID_0483&PID_3748\\7&305640d1&0&2',
        'Device Description: STM32 STLink',
        'Status: Started',
        '',
        'Instance ID: USB\\VID_0483&PID_5740\\314339623532',
        'Device Description: STMicroelectronics Virtual COM Port (COM3)',
        '',
        'Instance ID: USB\\VID_1366&PID_0105\\123456789',
        'Device Description: J-Link',
        '',
        'Instance ID: USB\\VID_1366&PID_0105&MI_00\\9&3090cf8b&0&0000',
        'Device Description: J-Link'
    ].join('\r\n');
    const run = async () => ({ stdout });
    const probes = await listUsbProbes({ platform: 'win32', run });
    assert.deepEqual(probes.map(({ adapter, serial }) => [adapter, serial]), [
        ['st-link', ''], ['jlink', '123456789']
    ]);
});

test('ST-Link USB descriptors decode legacy binary and modern text serials', () => {
    const { decodeStLinkSerial } = require('../backend/probe/winusb-serial.cjs');
    const serial = '730037000E00004A4648594E';
    const legacy = Buffer.alloc(26);
    legacy.set([26, 3]);
    Buffer.from(serial, 'hex').forEach((byte, index) => { legacy[2 + index * 2] = byte; });
    assert.equal(decodeStLinkSerial(legacy), serial);
    assert.equal(decodeStLinkSerial(Buffer.concat([Buffer.from([50, 3]), Buffer.from(serial, 'utf16le')])), serial);
    assert.equal(decodeStLinkSerial(legacy.subarray(0, 25)), '');
});

test('Windows recovers a legacy ST-Link serial through its WinUSB interface', async () => {
    const { listUsbProbes } = require('../backend/probe/openocd-usb.cjs');
    const device = 'USB\\VID_0483&PID_3748\\7&305640d1&0&2';
    const usbInterface = '\\\\?\\' + device.replaceAll('\\', '#') + '#{dee824ef-729b-4a0e-9c14-b7117d33a817}';
    const stdout = [
        'Microsoft PnP Utility', '',
        'Instance ID: ' + device,
        'Device Description: STM32 STLink',
        '    Interface Path: ' + usbInterface,
        '',
        'Instance ID: USB\\VID_0483&PID_5740\\123456',
        'Device Description: Virtual COM Port'
    ].join('\r\n');
    const serial = '730037000E00004A4648594E';
    const probes = await listUsbProbes({
        platform: 'win32', run: async () => ({ stdout }),
        readWindowsSerial: async paths => {
            assert.deepEqual(paths, [usbInterface]);
            return serial;
        }
    });
    assert.deepEqual(probes.map(probe => probe.serial), [serial]);
});
