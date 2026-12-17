const { parentPort, workerData } = require('node:worker_threads');
const { PacketClock } = require('./node_audio_packets.cjs');

const MAX_PENDING_PACKETS = 32;

function capture(openCapture, { kind, identifier }) {
    const stream = openCapture(kind, identifier);
    const clock = new PacketClock(stream.info.sampleRate, stream.clock.epoch, stream.clock.now);
    const packets = [];
    let inFlight = false;
    let queueEvictedFrames = 0;
    let queuePeakPackets = 0;
    let timer;

    const sendNext = () => {
        if (inFlight || packets.length === 0) return;
        const { values, metadata } = packets.shift();
        const packet = clock.deliver(metadata);
        inFlight = true;
        parentPort.postMessage({
            type: 'packet', values, metadata: packet,
            diagnostics: {
                capturedFrames: clock.capturedFrames,
                deliveredFrames: clock.deliveredFrames,
                deviceMissingFrames: clock.deviceMissingFrames,
                deviceDiscontinuities: clock.deviceDiscontinuities,
                queueEvictedFrames, queuePendingPackets: packets.length, queuePeakPackets
            }
        }, [values.buffer]);
    };

    const stop = () => {
        clearInterval(timer);
        try { stream.close(); }
        finally { parentPort.close(); }
    };

    const poll = () => {
        try {
            // Bound each poll so acknowledgement and stop messages get a turn.
            for (let i = 0; i < MAX_PENDING_PACKETS; i++) {
                const raw = stream.read();
                if (!raw) break;
                const metadata = clock.capture(raw);
                if (packets.length === MAX_PENDING_PACKETS) queueEvictedFrames += packets.shift().metadata.frames;
                packets.push({ values: raw.values, metadata });
                queuePeakPackets = Math.max(queuePeakPackets, packets.length);
                sendNext();
            }
        } catch (error) {
            parentPort.postMessage({ type: 'failure', message: error.message, hresult: error.hresult });
            stop();
        }
    };

    parentPort.on('message', message => {
        if (message === 'stop') stop();
        if (message === 'ack') {
            inFlight = false;
            sendNext();
        }
    });
    parentPort.postMessage({ type: 'ready', info: stream.info });
    timer = setInterval(poll, stream.intervalMs);
}

try {
    const wasapi = require('./node_audio_wasapi.cjs');
    if (workerData.operation === 'list') {
        parentPort.postMessage({ type: 'devices', devices: wasapi.listEndpoints(workerData.kind) });
        parentPort.close();
    } else {
        capture(wasapi.openCapture, workerData);
    }
} catch (error) {
    parentPort.postMessage({ type: 'failure', message: error.message, hresult: error.hresult });
    parentPort.close();
}
