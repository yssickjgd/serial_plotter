import { encodeJustFloat } from './core/justFloat.mjs';

export async function startMicrophone(ready, sampleBlock) {
    const context = new AudioContext({ sampleRate: 48000 });
    let stream, source, node;
    const stop = async () => {
        node?.port.close(); node?.disconnect(); source?.disconnect();
        stream?.getTracks().forEach(track => track.stop());
        if (context.state !== 'closed') await context.close();
    };
    try {
        // Resume while the click still carries user activation.
        const resumed = context.resume();
        stream = await navigator.mediaDevices.getUserMedia({ audio: {
            echoCancellation: false, noiseSuppression: false, autoGainControl: false
        } });
        await resumed;
        await context.audioWorklet.addModule(new URL('./pcmWorklet.mjs', import.meta.url));
        source = context.createMediaStreamSource(stream);
        const channels = Math.max(1, stream.getAudioTracks()[0].getSettings().channelCount ?? 1);
        node = new AudioWorkletNode(context, 'v2-pcm-blocks', { channelCount: channels, channelCountMode: 'explicit' });
        await ready(context.sampleRate, channels);
        let origin;
        node.port.onmessage = ({ data }) => {
            origin ??= data.first;
            sampleBlock(data.first - origin, data.planes);
        };
        source.connect(node);
        // This processor has no output samples.
        node.connect(context.destination);
        return stop;
    } catch (error) { await stop(); throw error; }
}

export function demoSerialTapes() {
    return [0, 1].map(source => encodeJustFloat(Array.from({ length: 15000 }, (_, i) =>
        Array.from({ length: 25 }, (_, c) => Math.sin(i * (.026 + c * .003) + source * .6) +
            Math.cos(i * .006) * .24)), 25));
}

/** Replay the original wire bytes using the nominal frame rate. */
export function playSerial(tapes, send, finish = () => {}) {
    const frameBytes = 104, bytesPerMillisecond = frameBytes;
    const offsets = tapes.map(() => 0), start = performance.now();
    const timer = setInterval(() => {
        const target = Math.floor((performance.now() - start) * bytesPerMillisecond / frameBytes) * frameBytes;
        tapes.forEach((bytes, i) => {
            const end = Math.min(target, bytes.length);
            if (end > offsets[i]) send(i, bytes.slice(offsets[i], end));
            offsets[i] = end;
        });
        if (tapes.every((bytes, i) => offsets[i] >= bytes.length)) { clearInterval(timer); finish(); }
    }, 10);
    return () => clearInterval(timer);
}
