/* global importScripts, postMessage */
importScripts('v3Backend.js');

const { capturePackets, decodeAnalysisJob, decodePcmChannels, decodeProbeChannels, projectionBody, compatibleProjection } = globalThis.SerialPlotter;
const timestamp = () => performance.timeOrigin + performance.now();

globalThis.onmessage = ({ data: { id, kind, buffer, options, profile } }) => {
    const received = profile ? timestamp() : undefined;
    const timing = () => profile ? { received, started: received, finished: timestamp() } : undefined;
    const transfer = [buffer];
    try {
        let result;
        if (kind === 'analysis') result = decodeAnalysisJob(buffer);
        else if (kind === 'capture') {
            const payload = new Uint8Array(buffer, options.byteOffset, options.byteLength);
            result = Array.from(capturePackets(payload, options.lengths), packet => {
                const { header } = packet;
                if (header.encoding === 'probe-f64' && header.event === 'pcm') {
                    packet.probe = decodeProbeChannels(packet.payload, header);
                    for (const channel of packet.probe.channels) transfer.push(channel.buffer);
                    transfer.push(packet.probe.timestamps.buffer);
                    if (packet.probe.deviceTicks) transfer.push(packet.probe.deviceTicks.buffer);
                } else if (header.event === 'pcm') {
                    packet.channels = decodePcmChannels(packet.payload, header.channels);
                    for (const channel of packet.channels ?? []) transfer.push(channel.buffer);
                } else if (!header.protocol?.error && (header.protocol || header.rawFollow)) {
                    const source = options.sources.get(header.stream);
                    if (source) {
                        const { hasProtocol, hasFollow } = compatibleProjection(header, source);
                        if (hasProtocol || hasFollow) {
                            try {
                                const body = projectionBody(header, packet.payload);
                                packet.projection = decodeAnalysisJob(body.buffer, body.byteOffset, body.byteLength);
                                if (body.buffer !== buffer) transfer.push(body.buffer);
                            } catch (error) {
                                packet.projectionError = { name: error.name, message: error.message };
                            }
                        }
                    }
                }
                return packet;
            });
        } else throw new Error('后端数据解码任务类型无效');
        postMessage({ id, result, timing: timing() }, transfer);
    } catch (error) {
        postMessage({ id, error: { name: error.name, message: error.message }, timing: timing() });
    }
};

postMessage({ ready: true });
