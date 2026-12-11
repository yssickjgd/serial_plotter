const fs = require('node:fs/promises');
const path = require('node:path');
const { exec } = require('./openocd-runtime.cjs');
const { readWindowsSerial: readWinUsbSerial } = require('./winusb-serial.cjs');

function identifyProbe(vendor, product, label) {
    if (vendor === '0483' && /^(?:374[48bdef]|375[2-57])$/.test(product) || /\bST-?LINK\b/i.test(label)) return 'st-link';
    if (vendor === '1366' || /\bJ-?Link\b/i.test(label)) return 'jlink';
    if (/CMSIS[- ]DAP|DAPLink/i.test(label) || vendor === '0d28' && product === '0204') return 'cmsis-dap';
    return null;
}

function device(vendor, product, label, serial) {
    const adapter = identifyProbe(vendor, product, label);
    if (!adapter) return null;
    const labels = { 'st-link': 'ST-Link', 'cmsis-dap': 'CMSIS-DAP', jlink: 'J-Link' };
    return {
        adapter,
        label: label || labels[adapter],
        serial: /^[\w.:-]{1,128}$/.test(serial) ? serial : '',
        vendorId: vendor,
        productId: product
    };
}

async function windowsProbes(run, signal, readWindowsSerial) {
    const args = ['/enum-devices', '/connected'];
    const options = { windowsHide: true, signal, timeout: 8000, maxBuffer: 2 * 1024 * 1024 };
    const utility = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'pnputil.exe') : 'pnputil.exe';
    const { stdout } = await run(utility, [...args, '/bus', 'USB', '/interfaces'], options).catch(() => {
        signal?.throwIfAborted();
        return run(utility, [...args, '/bus', 'USB'], options).catch(() => {
            signal?.throwIfAborted();
            return run(utility, args, options);
        });
    });
    const matches = [];
    for (const block of stdout.split(/\r?\n\s*\r?\n/)) {
        const lines = block.trim().split(/\r?\n/);
        // PnPUtil localizes field names. A device record starts with its instance ID and description.
        const id = /USB\\VID_([0-9a-f]{4})&PID_([0-9a-f]{4})(&MI_[0-9a-f]{2})?\\(.+)$/i.exec(lines[0]);
        if (id) {
            const label = lines[1]?.split(/:\s+/, 2)[1] || '';
            const prefix = id[0].replaceAll('\\', '#').toUpperCase() + '#';
            const interfaces = block.match(/\\\\\?\\USB#[^\s]+/ig)?.filter(value => value.slice(4).toUpperCase().startsWith(prefix)) ?? [];
            matches.push({ id, label, interfaces });
        }
    }
    const parents = new Map();
    for (const { id, label, interfaces } of matches) {
        if (id[3]) continue;
        const [vendor, product] = id.slice(1, 3).map(value => value.toLowerCase());
        const probe = device(vendor, product, label, id[4]);
        if (!probe) continue;
        if (probe.adapter === 'st-link' && !probe.serial && interfaces.length) {
            const serial = await readWindowsSerial(interfaces, signal).catch(() => '');
            signal?.throwIfAborted();
            if (/^[\w.:-]{1,128}$/.test(serial)) probe.serial = serial;
        }
        parents.set(id[0], probe);
    }
    for (const { id, label } of matches) {
        if (!id[3]) continue;
        const [vendor, product] = id.slice(1, 3).map(value => value.toLowerCase());
        if ([...parents.values()].some(parent => parent.vendorId === vendor && parent.productId === product)) continue;
        const probe = device(vendor, product, label, '');
        if (probe) parents.set(id[0], probe);
    }
    return [...parents.values()];
}

async function linuxProbes() {
    const root = '/sys/bus/usb/devices';
    const entries = await fs.readdir(root);
    return Promise.all(entries.map(async entry => {
        const read = name => fs.readFile(path.join(root, entry, name), 'utf8').then(value => value.trim()).catch(() => '');
        const [vendor, product, productName, manufacturer, serial] = await Promise.all(
            ['idVendor', 'idProduct', 'product', 'manufacturer', 'serial'].map(read)
        );
        return device(vendor, product, productName || manufacturer, serial);
    }));
}

async function macProbes(run, signal) {
    const { stdout } = await run('system_profiler', ['SPUSBDataType', '-json'], {
        timeout: 8000, signal, maxBuffer: 1024 * 1024
    });
    const pending = [...(JSON.parse(stdout).SPUSBDataType || [])];
    const devices = [];
    while (pending.length) {
        const row = pending.pop();
        pending.push(...(row._items || []));
        const vendor = /0x([a-f0-9]{4})/i.exec(row.vendor_id)?.[1].toLowerCase() || '';
        const product = /0x([a-f0-9]{4})/i.exec(row.product_id)?.[1].toLowerCase() || '';
        devices.push(device(vendor, product, row._name || '', row.serial_num || ''));
    }
    return devices;
}

async function listUsbProbes({ signal, run = exec, platform = process.platform, readWindowsSerial = readWinUsbSerial } = {}) {
    signal?.throwIfAborted();
    let devices = [];
    try {
        if (platform === 'win32') devices = await windowsProbes(run, signal, readWindowsSerial);
        if (platform === 'linux') devices = await linuxProbes();
        if (platform === 'darwin') devices = await macProbes(run, signal);
    } catch {
        signal?.throwIfAborted();
    }
    return devices.filter(Boolean);
}

module.exports = { listUsbProbes };
