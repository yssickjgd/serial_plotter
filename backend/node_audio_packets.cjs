const PCM_READERS = {
    pcm8: (buffer, offset) => (buffer.readUInt8(offset) - 128) / 128,
    pcm16: (buffer, offset) => buffer.readInt16LE(offset) / 32768,
    pcm24: (buffer, offset) => buffer.readIntLE(offset, 3) / 8388608,
    pcm32: (buffer, offset) => buffer.readInt32LE(offset) / 2147483648,
    float32: (buffer, offset) => buffer.readFloatLE(offset),
    float64: (buffer, offset) => buffer.readDoubleLE(offset)
};

function decodePcm(data, frames, channels, format) {
    const values = new Float32Array(frames * channels);
    if (!data) return values;
    if (format === 'float32' && data.byteOffset % 4 === 0) {
        values.set(new Float32Array(data.buffer, data.byteOffset, values.length));
        return values;
    }
    const read = PCM_READERS[format];
    const stride = data.length / values.length;
    for (let i = 0; i < values.length; i++) values[i] = read(data, i * stride);
    return values;
}

class PacketClock {
    constructor(rate, epoch, now) {
        this.rate = rate;
        this.epoch = epoch;
        this.now = now;
        this.nextFrame = null;
        this.nextTime = null;
        this.firstFrame = null;
        this.nextDeliveredFrame = null;
        this.capturedFrames = 0;
        this.deliveredFrames = 0;
        this.deviceMissingFrames = 0;
        this.deviceDiscontinuities = 0;
    }

    capture({ position, qpcTime, frames, discontinuity }) {
        const firstFrame = Math.max(this.nextFrame ?? 0, position ?? 0);
        const duration = frames / this.rate;
        const monotonicTime = qpcTime == null
            ? this.nextTime ?? (this.now() - duration)
            : Math.max(qpcTime, this.nextTime ?? qpcTime);
        if (this.nextFrame !== null) this.deviceMissingFrames += firstFrame - this.nextFrame;
        this.deviceDiscontinuities += Number(discontinuity);
        this.capturedFrames += frames;
        this.firstFrame ??= firstFrame;
        this.nextFrame = firstFrame + frames;
        this.nextTime = monotonicTime + duration;
        return {
            firstFrame, devicePosition: position, monotonicTime,
            timestamp: this.epoch + monotonicTime * 1000, timestampEstimated: qpcTime == null, frames, discontinuity
        };
    }

    deliver(packet) {
        const droppedFrames = packet.firstFrame - (this.nextDeliveredFrame ?? this.firstFrame);
        this.nextDeliveredFrame = packet.firstFrame + packet.frames;
        this.deliveredFrames += packet.frames;
        return { ...packet, discontinuity: packet.discontinuity || droppedFrames > 0, droppedFrames };
    }
}

module.exports = { decodePcm, PacketClock };
