/** Per-source, columnar storage. Only the acquisition owner writes the planes. */
export class SampleStore {
    #blocks = [];
    #head = 0;
    #count = 0;
    #end = null;
    #version = 0;
    #epoch = 0;
    #capacity;
    #channels;
    #blockSize;
    #ArrayType;

    constructor({ channels, capacity, blockSize = 4096, storage = 'float64' }) {
        if (![channels, capacity, blockSize].every(value => Number.isSafeInteger(value) && value > 0))
            throw new RangeError('Invalid sample store dimensions');
        if (storage !== 'float32' && storage !== 'float64') throw new RangeError('Invalid sample storage type');
        this.#channels = channels;
        this.#capacity = capacity;
        this.#blockSize = Math.min(blockSize, capacity);
        this.#ArrayType = storage === 'float32' ? Float32Array : Float64Array;
    }

    append(first, planes) {
        const length = planes?.[0]?.length;
        if (!Array.isArray(planes) || planes.length !== this.#channels || !length)
            throw new TypeError('A sample packet requires one typed plane per channel');
        for (const plane of planes) if (!(plane instanceof Float32Array || plane instanceof Float64Array) || plane.length !== length)
            throw new TypeError('A sample packet requires equal-length typed planes');
        if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(first + length) ||
            this.#end !== null && first < this.#end)
            throw new RangeError('Invalid or overlapping sample ordinal');

        const retained = Math.min(length, this.#capacity);
        this.#trim(Math.max(0, this.#count + retained - this.#capacity));
        let block = this.#blocks.at(-1);
        for (let offset = length - retained; offset < length;) {
            const ordinal = first + offset;
            if (!block || block.first + block.used !== ordinal || block.used === this.#blockSize) {
                const channels = Array.from({ length: this.#channels }, () => new this.#ArrayType(this.#blockSize));
                block = { first: ordinal, channels, used: 0, trim: 0 };
                this.#blocks.push(block);
            }
            const take = Math.min(length - offset, this.#blockSize - block.used);
            for (let channel = 0; channel < this.#channels; channel++)
                block.channels[channel].set(planes[channel].subarray(offset, offset + take), block.used);
            block.used += take;
            offset += take;
        }
        this.#count += retained;
        this.#end = first + length;
        return ++this.#version;
    }

    #trim(count) {
        this.#count -= count;
        while (count > 0) {
            const block = this.#blocks[this.#head];
            const take = Math.min(count, block.used - block.trim);
            block.trim += take;
            count -= take;
            if (block.trim === block.used) this.#blocks[this.#head++] = null;
        }
        if (this.#head >= 64 && this.#head * 2 >= this.#blocks.length) {
            this.#blocks = this.#blocks.slice(this.#head);
            this.#head = 0;
        }
    }

    reset() {
        this.#blocks = [];
        this.#head = 0;
        this.#count = 0;
        this.#end = null;
        this.#epoch++;
        return ++this.#version;
    }

    get first() {
        const block = this.#blocks[this.#head];
        return block ? block.first + block.trim : this.end;
    }
    get end() { return this.#end ?? 0; }
    get version() { return this.#version; }
    get epoch() { return this.#epoch; }

    /** Snapshot planes are read-only views for consumers in the acquisition owner. */
    snapshot(from = 0, until = Math.max(from, this.#end ?? 0)) {
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until < from)
            throw new RangeError('Invalid sample snapshot range');
        const newest = this.end;
        const first = Math.min(newest, Math.max(from, this.first));
        const end = Math.max(first, Math.min(until, newest));
        const blocks = [];
        let sampleCount = 0, low = this.#head, high = this.#blocks.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            const block = this.#blocks[middle];
            if (block.first + block.used <= first) low = middle + 1;
            else high = middle;
        }
        for (let i = low; i < this.#blocks.length; i++) {
            const block = this.#blocks[i], start = Math.max(first, block.first + block.trim);
            if (start >= end) break;
            const stop = Math.min(end, block.first + block.used);
            if (start >= stop) continue;
            blocks.push({ first: start, end: stop, channels: block.channels.map(plane =>
                plane.subarray(start - block.first, stop - block.first)) });
            sampleCount += stop - start;
        }
        return { first, end, blocks, sampleCount, channelCount: this.#channels,
            version: this.#version, epoch: this.#epoch };
    }
}
