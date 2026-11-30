class PCMBlocks extends AudioWorkletProcessor {
    size = 1024;
    used = 0;
    first = 0;
    planes = [];

    process(inputs) {
        const channels = inputs[0];
        if (!channels.length) { this.used = 0; return true; }
        if (this.planes.length !== channels.length || this.used && this.first + this.used !== currentFrame) {
            this.planes = channels.map(() => new Float32Array(this.size));
            this.used = 0;
        }
        for (let offset = 0; offset < channels[0].length;) {
            if (!this.used) this.first = currentFrame + offset;
            const count = Math.min(this.size - this.used, channels[0].length - offset);
            for (let i = 0; i < channels.length; i++) this.planes[i].set(channels[i].subarray(offset, offset + count), this.used);
            this.used += count; offset += count;
            if (this.used < this.size) continue;
            this.port.postMessage({ first: this.first, planes: this.planes }, this.planes.map(plane => plane.buffer));
            this.planes = channels.map(() => new Float32Array(this.size));
            this.used = 0;
        }
        return true;
    }
}
registerProcessor('v2-pcm-blocks', PCMBlocks);
