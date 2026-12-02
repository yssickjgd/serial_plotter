const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const koffi = require('koffi');
const { decodePcm } = require('./node_audio_packets.cjs');

const ole32 = koffi.load('ole32.dll');
const kernel32 = koffi.load('kernel32.dll');
const initializeCom = ole32.func('int32_t __stdcall CoInitializeEx(void *, uint32_t)');
const uninitializeCom = ole32.func('void __stdcall CoUninitialize()');
const createInstance = ole32.func('int32_t __stdcall CoCreateInstance(void *, void *, uint32_t, void *, _Out_ void **)');
const freeComMemory = ole32.func('void __stdcall CoTaskMemFree(void *)');
const clearProperty = ole32.func('int32_t __stdcall PropVariantClear(void *)');
const createMutex = kernel32.func('void * __stdcall CreateMutexW(void *, int32_t, str16)');
const waitForObject = kernel32.func('uint32_t __stdcall WaitForSingleObject(void *, uint32_t)');
const releaseMutex = kernel32.func('int32_t __stdcall ReleaseMutex(void *)');
const closeHandle = kernel32.func('int32_t __stdcall CloseHandle(void *)');
const queryCounter = kernel32.func('int32_t __stdcall QueryPerformanceCounter(_Out_ int64_t *)');
const queryFrequency = kernel32.func('int32_t __stdcall QueryPerformanceFrequency(_Out_ int64_t *)');

const pointerSize = koffi.sizeof('void *');
const outPointer = koffi.out('void **');
const outUnsigned = koffi.out('uint32_t *');
const outSigned = koffi.out('int32_t *');
const outPosition = koffi.out('uint64_t *');
const outTime = koffi.out('int64_t *');
const flow = { output: 0, input: 1 };
const activeDevice = 1;
const multimediaRole = 1;
const clsctxAll = 23;
const endpointNotFound = 0x80070490;
const wasapiErrors = {
    0x80070005: 'access denied',
    0x80070490: 'endpoint is unavailable',
    0x88890003: 'wrong endpoint type',
    0x88890004: 'device disconnected or reconfigured',
    0x88890008: 'unsupported stream format',
    0x8889000a: 'device is in use',
    0x88890010: 'Windows Audio service is not running',
    0x88890026: 'audio stream resources were invalidated'
};

function guid(value) {
    const id = Buffer.from(value.replaceAll('-', ''), 'hex');
    // GUID stores its first three integer fields in native byte order.
    id.subarray(0, 4).reverse();
    id.subarray(4, 6).reverse();
    id.subarray(6, 8).reverse();
    return id;
}

function propertyKey(value, key) {
    const buffer = Buffer.alloc(20);
    guid(value).copy(buffer);
    buffer.writeUInt32LE(key, 16);
    return buffer;
}

const classEnumerator = guid('BCDE0395-E52F-467C-8E3D-C4579291692E');
const iidEnumerator = guid('A95664D2-9614-4F35-A746-DE8DB63617E6');
const iidEndpoint = guid('1BE09788-6894-4089-8586-9A2A6C265AC5');
const iidAudioClient = guid('1CB9AD4C-DBFA-4C32-B178-C2F568A703B2');
const iidCaptureClient = guid('C8ADBD64-E71E-48A0-A4DE-185C395CD317');
const pcmSubtype = guid('00000001-0000-0010-8000-00AA00389B71');
const floatSubtype = guid('00000003-0000-0010-8000-00AA00389B71');
const friendlyName = propertyKey('A45C254E-DF1C-4EFD-8020-67D146A850E0', 14);
const deviceFormat = propertyKey('F19F064D-082C-4E27-BC73-6882A1BB8E4C', 0);

const prototypes = new Map();

function method(owner, slot, name, argTypes, result = 'int32_t') {
    if (!prototypes.has(name))
        prototypes.set(name, koffi.proto('__stdcall', null, result, ['void *', ...argTypes]));
    const table = koffi.decode(owner, 'void *');
    const pointer = koffi.decode(table, slot * pointerSize, 'void *');
    const invoke = koffi.decode(pointer, prototypes.get(name));
    return (...args) => check(name, invoke(owner, ...args));
}

function check(name, status) {
    if (status >= 0) return;
    const hresult = status >>> 0;
    const detail = wasapiErrors[hresult];
    const error = new Error(`${name} (0x${hresult.toString(16).padStart(8, '0')})${detail ? ': ' + detail : ''}`);
    error.hresult = hresult;
    throw error;
}

class Resources {
    constructor() {
        this.releases = [];
    }

    add(release) {
        this.releases.push(release);
    }

    own(pointer) {
        this.add(method(pointer, 2, 'IUnknown::Release', [], 'uint32_t'));
        return pointer;
    }

    io(owner, slot, name, types, ...args) {
        const result = [null];
        method(owner, slot, name, [...types, outPointer])(...args, result);
        return this.own(result[0]);
    }

    close() {
        while (this.releases.length) this.releases.pop()();
    }
}

function withResources(use) {
    const resources = new Resources();
    try { return use(resources); }
    finally { resources.close(); }
}

function enumerator(resources) {
    const status = initializeCom(null, 0);
    if ((status >>> 0) !== 0x80010106) {
        check('CoInitializeEx', status);
        resources.add(uninitializeCom);
    }
    const result = [null];
    check('CoCreateInstance(MMDeviceEnumerator)', createInstance(classEnumerator, null, clsctxAll, iidEnumerator, result));
    return resources.own(result[0]);
}

function deviceId(device) {
    const result = [null];
    method(device, 5, 'IMMDevice::GetId', [outPointer])(result);
    try { return koffi.decode.string16(result[0]); }
    finally { freeComMemory(result[0]); }
}

function readProperty(store, key, read) {
    // PROPVARIANT has an 8-byte header followed by a union sized for a native BLOB.
    const property = Buffer.alloc(8 + 2 * pointerSize);
    try {
        method(store, 5, 'IPropertyStore::GetValue', ['void *', 'void *'])(key, property);
        return read(property, property.readUInt16LE(0));
    } finally {
        clearProperty(property);
    }
}

function describeDevice(device, id, kind, isDefault) {
    return withResources(resources => {
        const store = resources.io(device, 4, 'IMMDevice::OpenPropertyStore', ['uint32_t'], 0);
        const name = readProperty(store, friendlyName, (property, type) => {
            const data = type === 31 && koffi.decode(property, 8, 'void *');
            return data ? koffi.decode.string16(data) : id;
        });
        const info = { id, name, kind, isDefault };
        const rate = readProperty(store, deviceFormat, (property, type) => {
            if (type !== 65 || property.readUInt32LE(8) < 18) return null;
            const data = koffi.decode(property, 8 + pointerSize, 'void *');
            return data ? koffi.decode(data, 4, 'uint32_t') : null;
        });
        if (rate) info.deviceSampleRate = rate;
        return info;
    });
}

function defaultEndpoint(resources, owner, kind) {
    return resources.io(owner, 4, 'IMMDeviceEnumerator::GetDefaultAudioEndpoint', ['int32_t', 'int32_t'],
        flow[kind], multimediaRole);
}

function defaultId(owner, kind) {
    try { return withResources(resources => deviceId(defaultEndpoint(resources, owner, kind))); }
    catch (error) {
        if (error.hresult !== endpointNotFound) throw error;
        return null;
    }
}

function listEndpoints(kind) {
    return withResources(resources => {
        const owner = enumerator(resources);
        const defaultIdentifier = defaultId(owner, kind);
        const collection = resources.io(owner, 3, 'IMMDeviceEnumerator::EnumAudioEndpoints',
            ['int32_t', 'uint32_t'], flow[kind], activeDevice);
        const count = [0];
        method(collection, 3, 'IMMDeviceCollection::GetCount', [outUnsigned])(count);
        return Array.from({ length: count[0] }, (_, index) => withResources(item => {
            const device = item.io(collection, 4, 'IMMDeviceCollection::Item', ['uint32_t'], index);
            const id = deviceId(device);
            return describeDevice(device, id, kind, id === defaultIdentifier);
        }));
    });
}

function captureEndpoint(resources, owner, kind, identifier) {
    if (!identifier) return defaultEndpoint(resources, owner, kind);
    const device = resources.io(owner, 5, 'IMMDeviceEnumerator::GetDevice', ['str16'], identifier);
    const endpoint = resources.io(device, 0, 'IMMDevice::QueryInterface', ['void *'], iidEndpoint);
    const deviceFlow = [0], state = [0];
    method(endpoint, 3, 'IMMEndpoint::GetDataFlow', [outSigned])(deviceFlow);
    method(device, 6, 'IMMDevice::GetState', [outUnsigned])(state);
    if (deviceFlow[0] !== flow[kind] || state[0] !== activeDevice)
        throw new Error(`Endpoint is not an active ${kind} device: ${identifier}`);
    return device;
}

function claimEndpoint(resources, endpoint) {
    const { id, kind, name } = endpoint;
    const key = createHash('sha256').update(id.toLowerCase(), 'utf8').digest('hex');
    const mutex = createMutex(null, 0, 'Local\\SerialPlotterV3.WASAPI.' + kind + '.' + key);
    if (!mutex) throw new Error('Could not create the WASAPI endpoint mutex');
    resources.add(() => closeHandle(mutex));
    const status = waitForObject(mutex, 0);
    if (status === 0x102) throw new Error(`WASAPI ${kind} endpoint is already in use: ${name} (${id})`);
    if (status !== 0 && status !== 0x80) throw new Error('Could not acquire the WASAPI endpoint mutex');
    resources.add(() => releaseMutex(mutex));
}

function sampleFormat(pointer) {
    const wave = Buffer.from(koffi.view(pointer, 18));
    let tag = wave.readUInt16LE(0);
    const channels = wave.readUInt16LE(2);
    const rate = wave.readUInt32LE(4);
    const align = wave.readUInt16LE(12);
    const bits = wave.readUInt16LE(14);
    if (tag === 0xfffe && wave.readUInt16LE(16) >= 22) {
        const subtype = Buffer.from(koffi.view(pointer, 40)).subarray(24);
        if (subtype.equals(pcmSubtype)) tag = 1;
        if (subtype.equals(floatSubtype)) tag = 3;
    }
    const pcm = tag === 1 && [8, 16, 24, 32].includes(bits);
    const floating = tag === 3 && [32, 64].includes(bits);
    if ((!pcm && !floating) || !channels || !rate || align !== channels * bits / 8)
        throw new Error(`Unsupported WASAPI mix format (tag 0x${tag.toString(16)}, ${bits} bits)`);
    return { channels, rate, align, format: (pcm ? 'pcm' : 'float') + bits };
}

function qpcClock() {
    const frequency = [0], counter = [0];
    if (!queryFrequency(frequency)) throw new Error('QueryPerformanceFrequency failed');
    const now = () => {
        if (!queryCounter(counter)) throw new Error('QueryPerformanceCounter failed');
        return Number(counter[0]) / Number(frequency[0]);
    };
    const before = performance.now();
    const currentQpc = now();
    const epoch = performance.timeOrigin + (before + performance.now()) / 2 - currentQpc * 1000;
    return { epoch, now };
}

function packetReader(client, { align, channels, format }) {
    const getBuffer = method(client, 3, 'IAudioCaptureClient::GetBuffer',
        [outPointer, outUnsigned, outUnsigned, outPosition, outPosition]);
    const releaseBuffer = method(client, 4, 'IAudioCaptureClient::ReleaseBuffer', ['uint32_t']);
    const data = [null], frames = [0], flags = [0], position = [0], qpcTime = [0];
    return () => {
        getBuffer(data, frames, flags, position, qpcTime);
        const count = frames[0];
        if (!count) return null;
        try {
            const silent = Boolean(flags[0] & 2);
            const timestampError = Boolean(flags[0] & 4);
            if (!silent && !data[0]) throw new Error('WASAPI returned an empty pointer for a non-silent packet');
            const buffer = silent ? null : Buffer.from(koffi.view(data[0], count * align));
            return {
                values: decodePcm(buffer, count, channels, format), frames: count,
                position: timestampError ? null : Number(position[0]),
                qpcTime: timestampError ? null : Number(qpcTime[0]) / 10_000_000,
                discontinuity: Boolean(flags[0] & 1)
            };
        } finally {
            releaseBuffer(count);
        }
    };
}

function openCapture(kind, identifier) {
    const resources = new Resources();
    try {
        const owner = enumerator(resources);
        const device = captureEndpoint(resources, owner, kind, identifier);
        const id = deviceId(device);
        const info = describeDevice(device, id, kind, !identifier || id === defaultId(owner, kind));
        claimEndpoint(resources, info);
        const client = resources.io(device, 3, 'IMMDevice::Activate(IAudioClient)',
            ['void *', 'uint32_t', 'void *'], iidAudioClient, clsctxAll, null);
        const mix = [null], period = [0];
        method(client, 8, 'IAudioClient::GetMixFormat', [outPointer])(mix);
        resources.add(() => freeComMemory(mix[0]));
        const format = sampleFormat(mix[0]);
        method(client, 9, 'IAudioClient::GetDevicePeriod', [outTime, outTime])(period, null);
        const loopback = kind === 'output' ? 0x00020000 : 0;
        method(client, 3, 'IAudioClient::Initialize', ['int32_t', 'uint32_t', 'int64_t', 'int64_t', 'void *', 'void *'])(
            0, loopback, 1_000_000, 0, mix[0], null);
        const capture = resources.io(client, 14, 'IAudioClient::GetService(IAudioCaptureClient)', ['void *'], iidCaptureClient);
        const read = packetReader(capture, format);
        const clock = qpcClock();
        const stop = method(client, 11, 'IAudioClient::Stop', []);
        method(client, 10, 'IAudioClient::Start', [])();
        resources.add(() => {
            try { stop(); }
            catch { /* Invalidated devices can already be stopped. */ }
        });
        return {
            info: { ...info, sampleRate: format.rate, deviceSampleRate: info.deviceSampleRate ?? format.rate,
                channelCount: format.channels },
            intervalMs: Math.max(1, Math.floor(Number(period[0]) / 10_000)),
            read, clock, close: () => resources.close()
        };
    } catch (error) {
        resources.close();
        throw error;
    }
}

module.exports = { listEndpoints, openCapture };
