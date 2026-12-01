/** Read-only, per-widget system view. No received samples, byte positions or timestamps are invented. */
const responseFrameApi = typeof module !== 'undefined' ? require('./systemResponse') : globalThis.SerialPlotter;
class SystemResponseFrames {
    constructor({ backend, onChange } = {}) {
        this.responseMode = true; this.rawMode = false; this.version = 0; this.channelCount = 0;
        this.length = 0; this.capacity = 0; this.count = 1000; this.entries = new Map(); this.cache = new Map();
        this.backend = backend;
        this.onChange = onChange;
    }
    configure(source, count, frequencyCount = count) {
        const entries = new Map([...source.engine.entries].filter(([, entry]) => entry.kernel || entry.system));
        const key = JSON.stringify([count, frequencyCount, source.channelCount, [...entries].map(([number, entry]) =>
            [number, entry.definition.type, entry.definition.expression])]);
        if (key === this.key) return;
        this.key = key; this.version++; this.count = count; this.channelCount = source.channelCount; this.entries = entries;
        this.gridSize = Math.max(frequencyCount, ...[...entries.values()].map(entry => entry.kernel?.length ??
            Math.max(entry.system.inputSize + 1, entry.system.outputSize + 1)));
        this.length = entries.size ? Math.max(count, ...[...entries.values()].map(entry => entry.kernel?.length ?? count)) : 0;
        this.capacity = this.length;
        for (const [number, cached] of this.cache) {
            if (!entries.has(number) || cached.key !== this._key(entries.get(number))) this.cache.delete(number);
        }
    }
    _key(entry) { return JSON.stringify([entry.definition.type, entry.definition.expression, this.count, this.gridSize]); }
    frequencyForChannel(channel) {
        const number = channel + 1, entry = this.entries.get(number);
        if (!entry) return { samples: [], mags: [], phases: [], fftSize: 0, error: '' };
        let cached = this.cache.get(number);
        if (!cached) {
            const backend = this.backend;
            const remote = backend?.session && backend.supportsAnalysis({ kind: 'system-response' });
            if (!remote) {
                cached = { key: this._key(entry), response: responseFrameApi.prepareSystemResponse(entry, this.count, this.gridSize) };
                this.cache.set(number, cached);
                return cached.response;
            }
            const task = { kind: 'system-response', count: this.count, gridSize: this.gridSize,
                kernel: entry.kernel, system: entry.system && {
                    ast: entry.system.ast, inputSize: entry.system.inputSize, outputSize: entry.system.outputSize
                } };
            cached = { key: this._key(entry), response: { samples: [], mags: [], phases: [], fftSize: 0, error: '' } };
            this.cache.set(number, cached);
            if (backend.state === 'bound') {
                const publish = response => {
                    if (this.cache.get(number) !== cached) return;
                    cached.response = response;
                    this.version++;
                    this.onChange?.();
                };
                backend.runAnalysis(task).then(publish, error => publish({ ...cached.response, error: error.message }));
            }
        }
        return cached.response;
    }
    invalidate() { this.cache.clear(); this.version++; }
    channelSlice(channel, start = 0, end = this.length) {
        const samples = this.frequencyForChannel(channel).samples;
        if (!samples.length) return [];
        const missing = this.entries.get(channel + 1)?.kernel ? 0 : NaN;
        return Array.from({ length: Math.max(0, end - start) }, (_, index) => samples[index] ?? missing);
    }
    getValue(channel, index) {
        const missing = this.entries.get(channel + 1)?.kernel ? 0 : NaN;
        return index >= 0 && index < this.length ? this.frequencyForChannel(channel).samples[index] ?? missing : NaN;
    }
    isSignal(channel) { return this.entries.has(channel + 1); }
    orderAt(index) { return index >= 0 && index < this.length ? index : NaN; }
    indexAtOrAfterOrder(order) { return Math.max(0, Math.min(this.length, Math.ceil(order))); }
    timestampAt() { return NaN; }
    rawByteOffsetAt() { return undefined; }
    rawBytesAt() { return new Uint8Array(); }
    dispose() { this.cache.clear(); this.entries.clear(); }
}
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.SystemResponseFrames = SystemResponseFrames;
if (typeof module !== 'undefined') module.exports = { SystemResponseFrames };
