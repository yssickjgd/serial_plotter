const dgram = require('node:dgram');
const { lookup } = require('node:dns/promises');
const { once } = require('node:events');
const net = require('node:net');

const TCP_CONNECT_TIMEOUT_MS = 10_000;

function serialDriver() {
    try { return require('serialport').SerialPort; }
    catch { return null; }
}

function integer(value, name, min, max) {
    const parsed = typeof value === 'number' || (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim()))
        ? Number(value) : NaN;
    if (!Number.isInteger(parsed) || parsed < min || parsed > max)
        throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return parsed;
}

function address(value, name) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
    return value.trim();
}

function endpoint(host, port) {
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function socketAddress(socket) {
    const binding = socket.address();
    return [binding.address, binding.port];
}

function callbackResult(invoke) {
    return new Promise((resolve, reject) => invoke(error => error ? reject(error) : resolve()));
}

function notify(callback, event, error = null) {
    try { callback?.(event, error); }
    catch (cause) { process.emitWarning(cause); }
}

class ByteTransport {
    constructor(resource, callbacks) {
        this.resource = resource;
        this.callbacks = callbacks;
        this.localAddress = null;
        this.receivedBytes = 0;
        this.receivedChunks = 0;
        this.readErrors = 0;
        this.deliveryErrors = 0;
        this.disconnected = false;
        this.closing = null;
    }

    status(event, error) {
        notify(this.callbacks.onStatus, event, error);
    }

    disconnect() {
        if (this.disconnected) return;
        this.disconnected = true;
        this.status('disconnected');
    }

    receive(data) {
        if (this.closing) return;
        this.receivedBytes += data.length;
        this.receivedChunks += 1;
        try { this.callbacks.onBytes?.(data); }
        catch (error) {
            this.deliveryErrors += 1;
            process.emitWarning(error);
        }
    }

    readError(error) {
        if (this.closing) return;
        this.readErrors += 1;
        this.status('error', `${this.resource}: ${error.message}`);
    }

    captureDiagnostics() {
        const { receivedBytes, receivedChunks, readErrors, deliveryErrors } = this;
        return { receivedBytes, receivedChunks, readErrors, deliveryErrors };
    }

    close() {
        this.closing ??= Promise.resolve().then(() => this.release()).finally(() => this.disconnect());
        return this.closing;
    }
}

class TcpTransport extends ByteTransport {
    constructor(resource, callbacks) {
        super(resource, callbacks);
        this.sockets = new Map();
        this.peer = null;
        this.server = null;
    }

    attach(socket) {
        if (this.closing) {
            socket.destroy();
            return;
        }
        this.peer?.destroy();
        this.peer = socket;
        this.sockets.set(socket, new Promise(resolve => socket.once('close', resolve)));
        socket.on('data', data => {
            if (socket === this.peer) this.receive(data);
        });
        socket.on('error', error => {
            if (socket === this.peer) this.readError(error);
        });
        socket.once('close', () => {
            this.sockets.delete(socket);
            if (socket !== this.peer) return;
            this.peer = null;
            if (this.closing) return;
            if (this.server) this.status('peer-disconnected');
            else this.disconnect();
        });
        this.status(this.server ? 'peer-connected' : 'connected');
    }

    async connect(host, port) {
        const socket = new net.Socket();
        let timer;
        try {
            await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('connection timed out')), TCP_CONNECT_TIMEOUT_MS);
                socket.once('error', reject);
                socket.once('connect', () => {
                    socket.removeListener('error', reject);
                    this.localAddress = socketAddress(socket);
                    this.attach(socket);
                    resolve();
                });
                socket.connect({ host, port });
            });
        } catch (error) {
            socket.destroy();
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    async listen(host, port) {
        const { address: resolvedHost } = await lookup(host, { family: host.includes(':') ? 6 : 4 });
        this.server = net.createServer(socket => this.attach(socket));
        const listening = once(this.server, 'listening');
        this.server.listen({ host: resolvedHost, port, exclusive: true, ipv6Only: resolvedHost.includes(':') });
        await listening;
        this.server.on('error', error => this.readError(error));
        this.localAddress = socketAddress(this.server);
        this.status('listening');
    }

    async send(data) {
        const socket = this.peer;
        if (this.closing || !socket?.writable) throw new Error(`${this.resource}: no connected peer`);
        await callbackResult(done => socket.write(data, done));
    }

    async release() {
        const serverClosed = this.server && callbackResult(done => this.server.close(done));
        const socketsClosed = [...this.sockets.values()];
        for (const socket of this.sockets.keys()) socket.destroy();
        await Promise.all([serverClosed, ...socketsClosed]);
    }
}

class UdpTransport extends ByteTransport {
    async listen(host, port, localHost, localPort) {
        const [remote, local] = await Promise.all([lookup(host, { family: 4 }), lookup(localHost, { family: 4 })]);
        this.remote = { host: remote.address, port };
        this.socket = dgram.createSocket('udp4');
        const listening = once(this.socket, 'listening');
        try {
            this.socket.bind({ address: local.address, port: localPort, exclusive: true });
            await listening;
        } catch (error) {
            this.socket.close();
            throw error;
        }
        this.socket.on('message', data => this.receive(data));
        this.socket.on('error', error => {
            this.readError(error);
            if (error.code !== 'ECONNRESET' && error.code !== 'ECONNREFUSED')
                this.close().catch(cause => this.readError(cause));
        });
        this.localAddress = socketAddress(this.socket);
        this.status('listening');
    }

    async send(data) {
        if (this.closing) throw new Error(`${this.resource}: socket closed`);
        await callbackResult(done => this.socket.send(data, this.remote.port, this.remote.host, done));
    }

    release() {
        return new Promise(resolve => this.socket.close(resolve));
    }
}

class SerialTransport extends ByteTransport {
    async connect(settings) {
        const Driver = serialDriver();
        if (!Driver) throw new Error('Serial sources require the serialport package');
        this.port = new Driver({ ...settings, autoOpen: false, lock: true });
        this.pendingWrite = Promise.resolve();
        this.port.on('data', data => this.receive(data));
        this.port.on('error', error => {
            this.readError(error);
            this.close().catch(cause => this.status('error', cause.message));
        });
        this.port.on('close', error => {
            if (error) this.readError(error);
            if (!this.closing) this.disconnect();
        });
        await callbackResult(done => this.port.open(done));
        this.status('connected');
    }

    send(data) {
        const write = this.pendingWrite.then(() => {
            if (this.closing || !this.port.isOpen) throw new Error(`${this.resource}: port closed`);
            return callbackResult(done => this.port.write(data, done));
        });
        this.pendingWrite = write.catch(() => {});
        return write;
    }

    async release() {
        await this.pendingWrite;
        if (this.port.isOpen) await callbackResult(done => this.port.close(done));
    }
}

async function openTransport(settings, callbacks = {}, { signal } = {}) {
    const { mode } = settings;
    let resource = mode;
    try {
        if (mode === 'microphone') return await require('./node_audio.cjs').openAudio(settings, callbacks);
        if (mode === 'probe') {
            const { normalizeProbeSettings } = require('../widgetConfig.js');
            const probe = normalizeProbeSettings(settings);
            if (!probe.probeVariables.length) throw new Error('请先在探针采集参数中添加至少一个变量');
            if (!probe.probeRamRanges.length) delete probe.probeRamRanges;
            return await require('./probe/acquisition.cjs').openProbeAcquisition({ ...probe, probeMode: 'direct' }, callbacks, { signal });
        }
        if (mode === 'serial' || mode === 'bridge-serial') {
            const path = address(settings.path ?? settings.pythonSerialPath, 'serial path');
            const baudRate = integer(settings.baudRate ?? 115200, 'baudRate', 1, 2147483647);
            const dataBits = integer(settings.dataBits ?? 8, 'dataBits', 5, 8);
            const stopBits = integer(settings.stopBits ?? 1, 'stopBits', 1, 2);
            const parity = settings.parity ?? 'none';
            if (!['none', 'even', 'odd'].includes(parity)) throw new Error('parity must be none, even or odd');
            resource = `Serial ${path}`;
            const handle = new SerialTransport(resource, callbacks);
            await handle.connect({ path, baudRate, dataBits, stopBits, parity });
            return handle;
        }
        if (mode === 'tcp-client') {
            const host = address(settings.host, 'host');
            const port = integer(settings.port, 'port', 1, 65535);
            resource = `TCP client ${endpoint(host, port)}`;
            const handle = new TcpTransport(resource, callbacks);
            await handle.connect(host, port);
            return handle;
        }
        if (mode === 'tcp-server') {
            const host = address(settings.localHost ?? '0.0.0.0', 'localHost');
            const port = integer(settings.port ?? settings.localPort, 'port', 0, 65535);
            resource = `TCP listener ${endpoint(host, port)}`;
            const handle = new TcpTransport(resource, callbacks);
            await handle.listen(host, port);
            return handle;
        }
        if (mode === 'udp') {
            const host = address(settings.host, 'host');
            const port = integer(settings.port, 'port', 1, 65535);
            const localHost = address(settings.localHost ?? '0.0.0.0', 'localHost');
            const localPort = settings.localPort == null || String(settings.localPort).trim() === ''
                ? port : integer(settings.localPort, 'localPort', 0, 65535);
            resource = `UDP listener ${endpoint(localHost, localPort)} to ${endpoint(host, port)}`;
            const handle = new UdpTransport(resource, callbacks);
            await handle.listen(host, port, localHost, localPort);
            return handle;
        }
        throw new Error(`Unsupported source transport: ${String(mode)}`);
    } catch (error) {
        const failure = error.code && resource ? new Error(`${resource}: ${error.message}`, { cause: error }) : error;
        notify(callbacks.onStatus, 'error', failure.message);
        throw failure;
    }
}

function usbId(id) {
    return typeof id === 'string' && /^[a-f\d]+$/i.test(id) ? Number.parseInt(id, 16) : null;
}

async function listDevices(kind) {
    if (kind === 'input' || kind === 'output') return require('./node_audio.cjs').listAudioDevices(kind);
    if (kind !== 'serial') throw new Error('设备类型无效');
    const Driver = serialDriver();
    if (!Driver) throw new Error('Serial sources require the serialport package');
    const ports = await Driver.list();
    return ports.sort((left, right) => left.path < right.path ? -1 : Number(left.path !== right.path)).map(port => ({
        id: port.path, name: port.friendlyName || port.manufacturer || port.path, serialNumber: port.serialNumber ?? null,
        vendorId: usbId(port.vendorId), productId: usbId(port.productId)
    }));
}

module.exports = { openTransport, listDevices };
