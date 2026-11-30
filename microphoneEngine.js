/** Browser PCM capture. All connected inputs share one audio graph and sample clock. */
(function(root) {
    const { microphoneSampleRate } = typeof module !== 'undefined'
        ? require('./projectLimits').PROJECT_LIMITS : root.SerialPlotter.Limits;
    const BLOCK_SIZE = 1024;
    const processor = `
class MicrophoneBlocks extends AudioWorkletProcessor {
    constructor() {
        super();
        this.size = ${BLOCK_SIZE};
        this.used = 0;
        this.planes = [];
    }

    process(inputs) {
        const channels = inputs[0];
        if (!channels.length) {
            this.used = 0;
            return true;
        }
        if (this.planes.length !== channels.length || (this.used && this.start + this.used !== currentFrame)) {
            this.planes = channels.map(() => new Float32Array(this.size));
            this.used = 0;
        }
        const length = channels[0].length;
        for (let offset = 0; offset < length;) {
            if (!this.used) this.start = currentFrame + offset;
            const count = Math.min(length - offset, this.size - this.used);
            for (let c = 0; c < channels.length; c++)
                this.planes[c].set(channels[c].subarray(offset, offset + count), this.used);
            this.used += count;
            offset += count;
            if (this.used === this.size) {
                this.port.postMessage({ firstFrame: this.start, channels: this.planes },
                    this.planes.map(plane => plane.buffer));
                this.planes = channels.map(() => new Float32Array(this.size));
                this.used = 0;
            }
        }
        return true;
    }
}
registerProcessor('serialplot-microphone', MicrophoneBlocks);
`;

    function audioOptions(deviceId) {
        return { ...(deviceId && { deviceId: { exact: deviceId } }),
            echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    }

    class MicrophoneHub {
        constructor({ mediaDevices = root.navigator?.mediaDevices,
            createContext = () => new root.AudioContext({ sampleRate: microphoneSampleRate }),
            createWorklet = (context, options) => new root.AudioWorkletNode(context, 'serialplot-microphone', options),
            wallNow = () => Date.now() } = {}) {
            Object.assign(this, { mediaDevices, createContext, createWorklet, wallNow });
        }

        async devices(authorize = false) {
            if (!this.mediaDevices?.getUserMedia) throw new Error('当前页面不支持浏览器麦克风采集');
            const list = async () => (await this.mediaDevices.enumerateDevices())
                .filter(device => device.kind === 'audioinput' && !['', 'default', 'communications'].includes(device.deviceId));
            const known = await list();
            if (!authorize || known.some(device => device.label)) return known;
            const stream = await this.mediaDevices.getUserMedia({ audio: audioOptions('') });
            try { return await list(); }
            finally { for (const track of stream.getTracks()) track.stop(); }
        }

        acquire() {
            if (!this.graph) {
                const context = this.createContext();
                const graph = this.graph = { context, refs: 0, origin: NaN };
                const module = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(processor);
                graph.ready = Promise.resolve().then(async () => {
                    await context.audioWorklet.addModule(module);
                    return graph;
                });
                graph.ready.catch(() => {});
            }
            this.graph.refs++;
            return this.graph;
        }

        resume(graph) {
            const { context } = graph;
            return context.resume().then(() => {
                if (!Number.isFinite(graph.origin)) graph.origin = this.wallNow() - context.currentTime * 1000;
            });
        }

        release(graph) {
            if (--graph.refs > 0) return;
            if (this.graph === graph) this.graph = null;
            return graph.context.close().catch(() => {});
        }
    }

    class MicrophoneEngine {
        constructor(hub) { this.hub = hub; this.visible = true; }
        onAudio(callback) { this.audioCallback = callback; }
        onStatusChange(callback) { this.statusCallback = callback; }
        setCaptureVisible(visible) {
            this.visible = visible;
            if (visible && this.connection?.node) {
                const { context } = this.connection.graph;
                this.connection.firstAllowedFrame = Math.ceil(context.currentTime * context.sampleRate);
            }
        }

        async connect(deviceId, configure = () => {}) {
            if (this.connection) return this.info;
            if (!this.hub.mediaDevices?.getUserMedia) throw new Error('当前页面不支持浏览器麦克风采集');
            const graph = this.hub.acquire(), connection = this.connection = { graph };
            const { context } = graph;
            try {
                const resuming = this.hub.resume(graph);
                resuming.catch(() => {});
                const stream = await this.hub.mediaDevices.getUserMedia({ audio: audioOptions(deviceId) });
                if (this.connection !== connection) {
                    for (const track of stream.getTracks()) track.stop();
                    return;
                }
                connection.stream = stream;
                const [track] = stream.getAudioTracks(), settings = track.getSettings();
                const info = { label: track.label, trackRate: settings.sampleRate, sampleSize: settings.sampleSize,
                    sampleRate: context.sampleRate, channels: settings.channelCount || 1 };
                await Promise.all([graph.ready, resuming]);
                if (this.connection !== connection) return;
                const source = connection.source = context.createMediaStreamSource(stream);
                const node = connection.node = this.hub.createWorklet(context,
                    { channelCount: info.channels, channelCountMode: 'explicit' });
                await configure(info);
                if (this.connection !== connection) return;
                this.info = info;
                const end = error => { if (this.connection === connection) void this.disconnect(error); };
                track.addEventListener('ended', () => end(new Error('麦克风已停止或拔出')), { once: true });
                if (track.readyState === 'ended') throw new Error('麦克风已停止或拔出');
                node.onprocessorerror = () => end(new Error('麦克风采样处理失败'));
                node.port.onmessage = ({ data }) => {
                    if (this.connection !== connection || !this.visible || data.firstFrame < connection.firstAllowedFrame) return;
                    this.audioCallback?.(data.channels, graph.origin + data.firstFrame * 1000 / info.sampleRate, info.sampleRate);
                };
                source.connect(node);
                // The Worklet produces silence, so it can run without microphone playback.
                node.connect(context.destination);
                this.statusCallback?.(true);
                return info;
            } catch (error) {
                if (this.connection === connection) await this.disconnect(error);
                throw error;
            }
        }

        async disconnect(error) {
            const connection = this.connection;
            if (!connection) return;
            this.connection = null;
            connection.node?.port.close();
            connection.node?.disconnect();
            connection.source?.disconnect();
            for (const track of connection.stream?.getTracks() ?? []) track.stop();
            await this.hub.release(connection.graph);
            this.statusCallback?.(false, error);
        }

        dispose() { return this.disconnect(); }
    }

    const exports = { MicrophoneHub, MicrophoneEngine };
    root.SerialPlotter ??= {}; Object.assign(root.SerialPlotter, exports);
    if (typeof module !== 'undefined') module.exports = exports;
})(globalThis);
