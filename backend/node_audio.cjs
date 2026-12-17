const path = require('node:path');
const { Worker } = require('node:worker_threads');

function audioWorker(workerData) {
    return new Worker(path.join(__dirname, 'node_audio_worker.cjs'), { workerData });
}

function validateKind(kind) {
    if (kind !== 'input' && kind !== 'output') throw new Error(`Unknown audio capture type: ${String(kind)}`);
}

async function listAudioDevices(kind) {
    validateKind(kind);
    if (process.platform !== 'win32') return [];
    const worker = audioWorker({ operation: 'list', kind });
    let devices, failure;
    worker.on('message', message => {
        if (message.type === 'devices') devices = message.devices;
        if (message.type === 'failure') failure = new Error(message.message);
    });
    worker.on('error', error => { failure = error; });
    await new Promise(resolve => worker.once('exit', resolve));
    if (!devices) throw new Error(`Unable to enumerate WASAPI ${kind} endpoints: ${failure?.message ?? 'worker exited'}`);
    return devices;
}

class AudioHandle {
    constructor(kind, identifier, callbacks) {
        this.callbacks = callbacks;
        this.stopping = false;
        this.info = null;
        this.failure = null;
        this.diagnostics = {
            capturedFrames: 0, deliveredFrames: 0, deviceMissingFrames: 0, deviceDiscontinuities: 0,
            queueEvictedFrames: 0, queuePendingPackets: 0, queuePeakPackets: 0
        };
        this.resource = `WASAPI ${kind} capture (${identifier || 'system default'})`;
        this.worker = audioWorker({ operation: 'capture', kind, identifier });
        this.ready = new Promise((resolve, reject) => {
            this.worker.on('message', message => {
                if (message.type === 'failure') this.fail(message.message, message.hresult);
                if (message.type === 'packet' && !this.stopping && !this.failure) this.deliver(message);
                if (message.type === 'ready') {
                    this.info = message.info;
                    this.status('connected');
                    resolve();
                }
            });
            this.worker.once('error', error => this.fail(error.message));
            this.worker.once('exit', code => {
                if (!this.info) reject(this.failure ?? new Error(`${this.resource}: worker exited during startup`));
                else if (this.stopping) this.status('disconnected');
                else this.fail(`worker exited with code ${code}`);
            });
        });
        this.finished = new Promise(resolve => this.worker.once('exit', resolve));
    }

    status(event, error = null) {
        try { this.callbacks.onStatus?.(event, error); }
        catch (cause) { process.emitWarning(cause); }
    }

    fail(message, hresult) {
        if (this.failure) return;
        this.failure = new Error(`${this.resource}: ${message}`);
        if (Number.isInteger(hresult)) this.failure.hresult = hresult;
        if (this.info && !this.stopping) this.status('error', this.failure);
    }

    deliver({ values, metadata, diagnostics }) {
        this.diagnostics = diagnostics;
        try {
            this.callbacks.onMetadata?.(metadata);
            this.callbacks.onAudio?.(metadata.firstFrame, this.info.sampleRate, values, this.info.channelCount, metadata);
            if (!this.stopping) this.worker.postMessage('ack');
        } catch (error) {
            this.fail(error.message);
            this.close();
        }
    }

    captureDiagnostics() {
        return { ...this.diagnostics };
    }

    async send() {
        throw new Error('Audio source does not support sending');
    }

    close() {
        if (!this.stopping) {
            this.stopping = true;
            this.worker.postMessage('stop');
        }
        return this.finished;
    }
}

async function openAudio(settings, callbacks) {
    const kind = settings.audioKind ?? 'input';
    validateKind(kind);
    if (process.platform !== 'win32') throw new Error('WASAPI audio capture requires Windows');
    const identifier = settings.audioDeviceId || '';
    if (typeof identifier !== 'string') throw new Error('Invalid WASAPI device ID');
    const handle = new AudioHandle(kind, identifier, callbacks);
    await handle.ready;
    return handle;
}

module.exports = { listAudioDevices, openAudio };
