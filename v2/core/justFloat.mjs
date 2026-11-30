const footer = 0x7f800000;

export function encodeJustFloat(frames, channels) {
    const length = (channels + 1) * 4;
    const bytes = new Uint8Array(frames.length * length), view = new DataView(bytes.buffer);
    for (let i = 0; i < frames.length; i++) {
        if (frames[i].length !== channels) throw new RangeError('Invalid JustFloat channel count');
        for (let c = 0; c < channels; c++) view.setFloat32(i * length + 4 * c, frames[i][c], true);
        view.setUint32((i + 1) * length - 4, footer, true);
    }
    return bytes;
}

/** Streaming fixed-width JustFloat decoder. Absolute ordinals include estimated
 * missing frame slots when a bad footer requires resynchronization. */
export class JustFloatDecoder {
    constructor(channels) {
        if (!Number.isSafeInteger(channels) || channels < 1 || channels > 65535)
            throw new RangeError('Invalid JustFloat channel count');
        this.channels = channels;
        this.frameBytes = (channels + 1) * 4;
        this.reset();
    }

    reset() {
        this.pending = new Uint8Array();
        this.ordinal = this.frames = this.droppedBytes = this.skipped = 0;
    }

    push(chunk) {
        if (!(chunk instanceof Uint8Array)) throw new TypeError('JustFloat expects bytes');
        let bytes = chunk;
        if (this.pending.length) {
            bytes = new Uint8Array(this.pending.length + chunk.length);
            bytes.set(this.pending);
            bytes.set(chunk, this.pending.length);
        }
        const { frameBytes, channels } = this, view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const groups = [];
        let start = null, count = 0, planes, offset = 0;
        const flush = () => {
            if (count) groups.push({ first: start, planes: planes.map(plane => plane.subarray(0, count)) });
            start = null; count = 0;
        };
        while (offset + frameBytes <= bytes.length) {
            if (view.getUint32(offset + frameBytes - 4, true) !== footer) {
                this.skipped++; this.droppedBytes++; offset++;
                continue;
            }
            if (this.skipped) {
                flush();
                if (this.frames) this.ordinal += Math.max(1, Math.round(this.skipped / frameBytes));
                this.skipped = 0;
            }
            if (start === null) {
                start = this.ordinal;
                const available = Math.min(4096, Math.floor((bytes.length - offset) / frameBytes));
                planes = Array.from({ length: channels }, () => new Float32Array(available));
            }
            for (let c = 0; c < channels; c++) planes[c][count] = view.getFloat32(offset + c * 4, true);
            this.frames++; this.ordinal++; count++; offset += frameBytes;
            if (count === planes[0].length) flush();
        }
        flush();
        this.pending = bytes.slice(offset);
        return groups;
    }
}
