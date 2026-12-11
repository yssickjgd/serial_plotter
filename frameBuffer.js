/** Bounded, synchronized sample and raw-frame storage. Indices are oldest first. */
const frameLimits = typeof module !== 'undefined'
    ? require('./projectLimits').PROJECT_LIMITS : globalThis.SerialPlotter.Limits;
const FRAME_CHUNK_SIZE = 4096;

class FrameBuffer {
    constructor(channelCount = 1, capacity = 1000) {
        if (!Number.isSafeInteger(channelCount) || channelCount < frameLimits.minChannels ||
            channelCount > frameLimits.maxChannels)
            throw new RangeError(`通道数需为 ${frameLimits.minChannels}–${frameLimits.maxChannels}`);
        if (!Number.isSafeInteger(capacity) || capacity < frameLimits.minPoints ||
            capacity > frameLimits.maxPoints)
            throw new RangeError(`最大采样点数需为 ${frameLimits.minPoints}–${frameLimits.maxPoints}`);
        this.channelCount = channelCount;
        this.chunkSize = channelCount > 256 ? Math.max(1, 2 ** Math.floor(Math.log2(1048576 / (channelCount * 8)))) : FRAME_CHUNK_SIZE;
        this.capacity = capacity;
        this.storageCapacity = capacity;
        this.values = [];
        this.frames = [];
        this.head = 0;
        this.length = 0;
        this.version = 0;
        this.generation = 0;
        this.timestampsMonotonic = true;
        this.rawMode = false;
        this.appendedFrames = 0;
        this.rawBytesWritten = 0;
        this.retainedByteLength = 0;
    }

    /** Typed storage is exact; strings, object headers and array slots are conservative estimates. */
    get estimatedMemoryBytes() {
        let bytes = this.length * (this.rawMode ? 192 : 64);
        if (this.rawMode) bytes += this.retainedByteLength;
        for (const chunks of this.values) if (chunks) for (const chunk of chunks) if (chunk) bytes += chunk.byteLength;
        for (const chunk of this.frames) if (chunk) for (const value of Object.values(chunk)) {
            if (ArrayBuffer.isView(value)) bytes += value.byteLength;
            else if (Array.isArray(value)) bytes += value.length * 8;
        }
        return bytes;
    }

    estimateAppendMemory(count, byteLength, frameLength = 0, activeChannels = this.channelCount, probe = false) {
        count = Math.min(this.capacity, Math.max(1, Math.ceil(count)));
        let bytes = byteLength + count * (this.rawMode ? 192 : 64);
        const start = (this.head + this.length) % this.storageCapacity;
        for (let offset = 0; offset < count;) {
            const slot = (start + offset) % this.storageCapacity, index = Math.floor(slot / this.chunkSize);
            const chunk = this.frames[index];
            if (!chunk) bytes += this.chunkSize * (this.rawMode ? 67 : 44 + Math.min(this.channelCount, activeChannels) * 8);
            if (probe && !chunk?.probeClock) bytes += this.chunkSize * 49;
            if (!this.rawMode && frameLength > (chunk?.stride ?? 0))
                bytes += this.chunkSize * frameLength;
            offset += Math.min(count - offset, this.chunkSize - slot % this.chunkSize, this.storageCapacity - slot);
        }
        return bytes;
    }

    /** Release oldest records under memory pressure without changing the configured frame limit. */
    discardOldest(count) {
        count = Math.min(this.length, Math.max(0, Math.floor(count)));
        if (!count) return 0;
        const touched = new Set();
        for (let i = 0; i < count; i++) {
            const slot = (this.head + i) % this.storageCapacity, index = Math.floor(slot / this.chunkSize);
            const chunk = this.frames[index], offset = slot % this.chunkSize;
            this.retainedByteLength -= this.rawMode ? chunk.rawRecords[offset].length : chunk.lengths[offset];
            if (this.rawMode) this._releaseRawSlot(slot);
            else { chunk.times[offset] = undefined; chunk.lengths[offset] = 0; }
            touched.add(index);
        }
        this.head = (this.head + count) % this.storageCapacity;
        this.length -= count;
        const end = this.head + this.length;
        for (const index of touched) {
            const first = index * this.chunkSize, last = Math.min(first + this.chunkSize, this.storageCapacity);
            const live = this.length && (first < Math.min(end, this.storageCapacity) && last > this.head ||
                end > this.storageCapacity && first < end - this.storageCapacity);
            if (!live) {
                delete this.frames[index];
                for (const chunks of this.values) if (chunks) delete chunks[index];
            }
        }
        this.version++;
        return count;
    }

    _frameChunk(chunkIndex, byteLength) {
        let chunk = this.frames[chunkIndex];
        if (!chunk) {
            chunk = {
                stride: 0,
                raw: new Uint8Array(0),
                lengths: new Uint32Array(this.chunkSize),
                times: new Array(this.chunkSize),
                orders: new Float64Array(this.chunkSize),
                timestamps: new Float64Array(this.chunkSize),
                byteOffsets: new Float64Array(this.chunkSize),
                endBytes: new Float64Array(this.chunkSize)
            };
            this.frames[chunkIndex] = chunk;
        }
        if (byteLength > chunk.stride) {
            const stride = Math.max(byteLength, Math.ceil(chunk.stride * 1.5));
            const raw = new Uint8Array(this.chunkSize * stride);
            for (let i = 0; i < this.chunkSize; i++) {
                const length = chunk.lengths[i];
                if (length) raw.set(chunk.raw.subarray(i * chunk.stride, i * chunk.stride + length), i * stride);
            }
            chunk.stride = stride;
            chunk.raw = raw;
        }
        return chunk;
    }

    append(samples, bytes = new Uint8Array(0), time = '', order = 0, timestamp = NaN, metadata = {}) {
        if (samples.length !== this.channelCount) throw new RangeError('通道数与帧数据不匹配');
        this.setRawMode(false);
        this.retainedByteLength += bytes.length - (this.length === this.capacity ? this.rawBytesAt(0).length : 0);
        if (this.length) {
            const lastTimestamp = this.timestampAt(this.length - 1);
            if (!Number.isFinite(timestamp) || !Number.isFinite(lastTimestamp) ||
                timestamp < lastTimestamp) this.timestampsMonotonic = false;
        }
        const slot = (this.head + this.length) % this.storageCapacity;
        const chunkIndex = Math.floor(slot / this.chunkSize);
        const offset = slot % this.chunkSize;
        for (let c = 0; c < this.channelCount; c++) {
            let chunks = this.values[c];
            if (!chunks && Number.isNaN(samples[c])) continue;
            chunks ??= this.values[c] = [];
            if (!chunks[chunkIndex] && Number.isNaN(samples[c])) continue;
            if (!chunks[chunkIndex]) chunks[chunkIndex] = new Float64Array(this.chunkSize).fill(NaN);
            chunks[chunkIndex][offset] = samples[c];
        }
        const chunk = this._frameChunk(chunkIndex, bytes.length);
        chunk.raw.set(bytes, offset * chunk.stride);
        chunk.lengths[offset] = bytes.length;
        chunk.times[offset] = time;
        chunk.orders[offset] = order;
        chunk.timestamps[offset] = timestamp;
        chunk.byteOffsets[offset] = metadata.byteOffset ?? this.rawBytesWritten;
        chunk.endBytes[offset] = metadata.endByte ?? chunk.byteOffsets[offset] + bytes.length;
        if (metadata.probeMetadata || chunk.probeClock) this._storeProbeMetadata(chunk, offset, metadata.probeMetadata);
        if (metadata.integer64Layout || chunk.integer64Layouts) {
            chunk.integer64Layouts ??= new Array(this.chunkSize);
            chunk.integer64Layouts[offset] = metadata.integer64Layout;
        }
        this.rawBytesWritten = chunk.endBytes[offset];
        this.appendedFrames++;
        if (this.length === this.capacity) this.head = (this.head + 1) % this.storageCapacity;
        else this.length++;
        this.version++;
    }

    /** Append planar PCM without allocating one sample object per audio frame. */
    appendAudio(channels, timestamp, stepMs, order, timestamps, probe) {
        if (channels.length > this.channelCount || !channels[0]?.length)
            throw new RangeError('麦克风声道数与样本块不匹配');
        this.setRawMode(false);
        if (this.length && timestamp < this.timestampAt(this.length - 1)) this.timestampsMonotonic = false;
        const count = channels[0].length;
        const excess = Math.max(0, this.length + count - this.capacity);
        const start = (this.head + this.length) % this.storageCapacity;
        for (let i = Math.max(0, count - this.capacity); i < count;) {
            const slot = (start + i) % this.storageCapacity;
            const index = Math.floor(slot / this.chunkSize), offset = slot % this.chunkSize;
            const size = Math.min(count - i, this.chunkSize - offset, this.storageCapacity - slot);
            for (let c = 0; c < channels.length; c++) {
                const chunks = this.values[c] ??= [];
                const values = chunks[index] ??= new Float64Array(this.chunkSize).fill(NaN);
                values.set(channels[c].subarray(i, i + size), offset);
            }
            for (let c = channels.length; c < this.values.length; c++)
                this.values[c]?.[index]?.fill(NaN, offset, offset + size);
            const chunk = this._frameChunk(index, 0);
            for (let j = 0; j < size; j++) {
                const time = timestamps?.[i + j] ?? timestamp + (i + j) * stepMs;
                if (timestamps && i + j > 0 && time < timestamps[i + j - 1]) this.timestampsMonotonic = false;
                chunk.timestamps[offset + j] = time;
                chunk.orders[offset + j] = order + i + j;
                if (probe || chunk.probeClock) this._storeProbeMetadata(chunk, offset + j, probe, i + j);
            }
            i += size;
        }
        this.head = (this.head + excess) % this.storageCapacity;
        this.length = Math.min(this.capacity, this.length + count);
        this.appendedFrames += count;
        this.version++;
    }

    _storeProbeMetadata(chunk, offset, probe, row = 0) {
        if (!chunk.probeClock) {
            chunk.probeSequence = new Float64Array(this.chunkSize);
            chunk.probeDeviceSequence = new Float64Array(this.chunkSize);
            chunk.probeTicks = new Float64Array(this.chunkSize);
            chunk.probeTickHz = new Float64Array(this.chunkSize);
            chunk.probeEpoch = new Float64Array(this.chunkSize);
            chunk.probeArrival = new Float64Array(this.chunkSize);
            chunk.probeClock = new Uint8Array(this.chunkSize);
        }
        chunk.probeClock[offset] = !probe ? 0 : probe.gap ? 3 : probe.clock === 'mcu' ? 2 : 1;
        if (!probe || probe.gap) return;
        chunk.probeSequence[offset] = probe.first + row;
        chunk.probeDeviceSequence[offset] = (probe.timing?.deviceFirst ?? NaN) + row;
        chunk.probeTicks[offset] = probe.deviceTicks?.[row] ?? NaN;
        chunk.probeTickHz[offset] = probe.timing?.tickHz ?? NaN;
        chunk.probeEpoch[offset] = probe.timing?.epoch ?? NaN;
        chunk.probeArrival[offset] = probe.timing?.arrivedAt ?? NaN;
    }

    probeMetadataAt(index) {
        if (index < 0 || index >= this.length) return null;
        const slot = (this.head + index) % this.storageCapacity, offset = slot % this.chunkSize;
        const chunk = this.frames[Math.floor(slot / this.chunkSize)], clock = chunk?.probeClock?.[offset];
        if (!clock) return null;
        if (clock === 3) return { gap: true };
        return { first: chunk.probeSequence[offset], clock: clock === 2 ? 'mcu' : 'host-observation',
            deviceTicks: [chunk.probeTicks[offset]], timing: { deviceFirst: chunk.probeDeviceSequence[offset],
                tickHz: chunk.probeTickHz[offset], epoch: chunk.probeEpoch[offset], arrivedAt: chunk.probeArrival[offset] } };
    }

    /** Mode changes require an empty window; channelCount remains numeric-format metadata. */
    setRawMode(rawMode) {
        const next = rawMode === true;
        if (this.rawMode === next) return;
        if (this.length) throw new Error('不能在同一缓冲区混合原始和通道数值模式');
        this.rawMode = next;
        this.frames = [];
        this.values = [];
        this.generation++;
        this.version++;
    }

    appendRaw(bytes, time = '', order = 0, timestamp = NaN,
        { incomplete = false, byteOffset, endByte, streamEnded = false, streamStartByte = 0,
            segmented = false, endReason, kind = 'rx', protocolSuccess } = {}) {
        this.setRawMode(true);
        if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
        this.retainedByteLength += bytes.length - (this.length === this.capacity ? this.rawBytesAt(0).length : 0);
        if (this.length) {
            const lastTimestamp = this.timestampAt(this.length - 1);
            if (!Number.isFinite(timestamp) || !Number.isFinite(lastTimestamp) || timestamp < lastTimestamp)
                this.timestampsMonotonic = false;
        }
        const slot = (this.head + this.length) % this.storageCapacity;
        const chunkIndex = Math.floor(slot / this.chunkSize);
        const offset = slot % this.chunkSize;
        let chunk = this.frames[chunkIndex];
        if (!chunk) {
            chunk = { rawRecords: new Array(this.chunkSize), times: new Array(this.chunkSize),
                orders: new Float64Array(this.chunkSize), timestamps: new Float64Array(this.chunkSize),
                incomplete: new Uint8Array(this.chunkSize), byteOffsets: new Float64Array(this.chunkSize),
                segmented: new Uint8Array(this.chunkSize), endReasons: new Array(this.chunkSize),
                kinds: new Array(this.chunkSize),
                streamEnded: new Uint8Array(this.chunkSize), streamStartBytes: new Float64Array(this.chunkSize) };
            this.frames[chunkIndex] = chunk;
        }
        if (this.length === this.capacity) this._releaseRawSlot(this.head);
        chunk.rawRecords[offset] = bytes.slice();
        chunk.times[offset] = time;
        chunk.orders[offset] = order;
        chunk.timestamps[offset] = timestamp;
        chunk.incomplete[offset] = incomplete === true ? 1 : 0;
        chunk.segmented[offset] = segmented === true ? 1 : 0;
        chunk.endReasons[offset] = endReason;
        chunk.kinds[offset] = kind;
        chunk.streamEnded[offset] = streamEnded === true ? 1 : 0;
        chunk.streamStartBytes[offset] = streamStartByte;
        if (protocolSuccess !== undefined || chunk.protocolSuccess) {
            chunk.protocolSuccess ??= new Uint8Array(this.chunkSize);
            chunk.protocolSuccess[offset] = protocolSuccess === undefined ? 0 : protocolSuccess ? 1 : 2;
        }
        chunk.byteOffsets[offset] = byteOffset ?? this.rawBytesWritten;
        this.rawBytesWritten = endByte ?? chunk.byteOffsets[offset] + bytes.length;
        this.appendedFrames++;
        if (this.length === this.capacity) this.head = (this.head + 1) % this.storageCapacity;
        else this.length++;
        this.version++;
    }

    _releaseRawSlot(slot) {
        const chunk = this.frames[Math.floor(slot / this.chunkSize)];
        const offset = slot % this.chunkSize;
        chunk.rawRecords[offset] = undefined;
        chunk.times[offset] = undefined;
    }

    getValue(channel, index) {
        if (index < 0 || index >= this.length || channel < 0 || channel >= this.channelCount) return undefined;
        if (this.rawMode) return undefined;
        const slot = (this.head + index) % this.storageCapacity;
        return this.values[channel]?.[Math.floor(slot / this.chunkSize)]?.[slot % this.chunkSize] ?? NaN;
    }

    getTimingValue(channel, index) {
        const numeric = this.getValue(channel, index);
        if (!Number.isFinite(numeric) || Number.isSafeInteger(numeric)) return numeric;
        const slot = (this.head + index) % this.storageCapacity, within = slot % this.chunkSize;
        const chunk = this.frames[Math.floor(slot / this.chunkSize)];
        const layout = chunk?.integer64Layouts?.[within];
        if (!layout || channel >= layout.channelsCount) return numeric;
        const offset = layout.payloadOffset + channel * 8;
        if (offset + 8 > chunk.lengths[within]) return numeric;
        const view = new DataView(chunk.raw.buffer, chunk.raw.byteOffset + within * chunk.stride + offset, 8);
        return layout.signed ? view.getBigInt64(0, layout.littleEndian) : view.getBigUint64(0, layout.littleEndian);
    }

    /** Copy a chronological column in contiguous chunks, without per-sample lookup. */
    copyChannel(channel, start = 0, end = this.length) {
        const first = Math.max(0, Math.min(this.length, Math.floor(start)));
        const last = Math.max(first, Math.min(this.length, Math.floor(end)));
        const result = new Float64Array(last - first);
        const chunks = !this.rawMode && this.values[channel];
        if (!chunks) { result.fill(NaN); return result; }
        for (let offset = 0; offset < result.length;) {
            const slot = (this.head + first + offset) % this.storageCapacity;
            const within = slot % this.chunkSize;
            const count = Math.min(result.length - offset, this.chunkSize - within, this.storageCapacity - slot);
            const chunk = chunks[Math.floor(slot / this.chunkSize)];
            if (chunk) result.set(chunk.subarray(within, within + count), offset);
            else result.fill(NaN, offset, offset + count);
            offset += count;
        }
        return result;
    }

    /** Copy the timestamp column in the same order as copyChannel. */
    copyTimestamps(start, end) {
        start = Math.max(0, Math.min(this.length, Math.floor(start)));
        end = Math.max(start, Math.min(this.length, Math.floor(end)));
        const result = new Float64Array(end - start);
        for (let offset = 0; offset < result.length;) {
            const slot = (this.head + start + offset) % this.storageCapacity;
            const within = slot % this.chunkSize;
            const count = Math.min(result.length - offset, this.chunkSize - within, this.storageCapacity - slot);
            const values = this.frames[Math.floor(slot / this.chunkSize)].timestamps;
            result.set(values.subarray(within, within + count), offset);
            offset += count;
        }
        return result;
    }

    /** Read two columns and their timestamps synchronously in chronological order. */
    forEachFinitePair(xChannel, yChannel, start, end, emit) {
        this.forEachFinitePairInColumns(this.values[xChannel], this.values[yChannel], start, end, emit);
    }

    /** Computed columns share the raw buffer's chunk layout and timestamps. */
    forEachFinitePairInColumns(xs, ys, start, end, emit) {
        if (this.rawMode || !xs || !ys) return;
        const first = Math.max(0, Math.min(this.length, Math.floor(start)));
        const last = Math.max(first, Math.min(this.length, Math.floor(end)));
        const { chunkSize, storageCapacity } = this;
        let gap = true;
        for (let index = first; index < last;) {
            const slot = (this.head + index) % storageCapacity;
            const chunkIndex = Math.floor(slot / chunkSize), offset = slot % chunkSize;
            const count = Math.min(last - index, chunkSize - offset, storageCapacity - slot);
            const xValues = xs[chunkIndex], yValues = ys[chunkIndex];
            if (xValues && yValues) {
                const timestamps = this.frames[chunkIndex].timestamps;
                for (let i = offset; i < offset + count; i++) {
                    const x = xValues[i], y = yValues[i];
                    if (Number.isFinite(x) && Number.isFinite(y)) {
                        emit(x, y, timestamps[i], gap, false);
                        gap = false;
                    } else gap = true;
                }
            } else gap = true;
            index += count;
        }
    }

    /** Pass copyBytes: false for synchronous readers that treat the bytes as read-only. */
    frameAt(index, { copyBytes = true } = {}) {
        if (index < 0 || index >= this.length) return null;
        const slot = (this.head + index) % this.storageCapacity;
        const chunk = this.frames[Math.floor(slot / this.chunkSize)];
        const offset = slot % this.chunkSize;
        if (this.rawMode) return {
            bytes: copyBytes ? chunk.rawRecords[offset].slice() : chunk.rawRecords[offset],
            time: chunk.times[offset], order: chunk.orders[offset],
            timestamp: chunk.timestamps[offset], kind: chunk.kinds[offset], incomplete: chunk.incomplete[offset] === 1,
            segmented: chunk.segmented[offset] === 1, endReason: chunk.endReasons[offset],
            byteOffset: chunk.byteOffsets[offset], endByte: chunk.byteOffsets[offset] + chunk.rawRecords[offset].length,
            streamEnded: chunk.streamEnded[offset] === 1, streamStartByte: chunk.streamStartBytes[offset],
            ...(chunk.protocolSuccess?.[offset] && { protocolSuccess: chunk.protocolSuccess[offset] === 1 })
        };
        const byteStart = offset * chunk.stride;
        return {
            bytes: copyBytes ? chunk.raw.slice(byteStart, byteStart + chunk.lengths[offset])
                : chunk.raw.subarray(byteStart, byteStart + chunk.lengths[offset]),
            time: chunk.times[offset],
            order: chunk.orders[offset],
            timestamp: chunk.timestamps[offset],
            kind: 'rx', byteOffset: chunk.byteOffsets[offset], endByte: chunk.endBytes[offset],
            ...(chunk.integer64Layouts?.[offset] ? { integer64Layout: chunk.integer64Layouts[offset] } : {}),
            ...(chunk.probeClock?.[offset] && { probeMetadata: this.probeMetadataAt(index) })
        };
    }

    timestampAt(index) {
        if (index < 0 || index >= this.length) return NaN;
        const slot = (this.head + index) % this.storageCapacity;
        return this.frames[Math.floor(slot / this.chunkSize)].timestamps[slot % this.chunkSize];
    }

    get originTimestamp() { return this.timestampAt(0); }

    frameOrdinalAt(index) {
        return index >= 0 && index < this.length ? this.appendedFrames - this.length + index : NaN;
    }

    orderAt(index) {
        if (index < 0 || index >= this.length) return NaN;
        const slot = (this.head + index) % this.storageCapacity;
        return this.frames[Math.floor(slot / this.chunkSize)].orders[slot % this.chunkSize];
    }

    protocolSuccessAt(index) {
        if (!this.rawMode || index < 0 || index >= this.length) return undefined;
        const slot = (this.head + index) % this.storageCapacity;
        const status = this.frames[Math.floor(slot / this.chunkSize)].protocolSuccess?.[slot % this.chunkSize];
        return status ? status === 1 : undefined;
    }

    indexAtOrAfterOrder(order) {
        let low = 0, high = this.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.orderAt(mid) < order) low = mid + 1;
            else high = mid;
        }
        return Math.min(low, this.length - 1);
    }

    rawBytesAt(index) {
        if (index < 0 || index >= this.length) return null;
        const slot = (this.head + index) % this.storageCapacity;
        const chunk = this.frames[Math.floor(slot / this.chunkSize)];
        const offset = slot % this.chunkSize;
        if (this.rawMode) return chunk.rawRecords[offset];
        const start = offset * chunk.stride;
        return chunk.raw.subarray(start, start + chunk.lengths[offset]);
    }

    rawByteOffsetAt(index) {
        if (index < 0 || index >= this.length) return undefined;
        const slot = (this.head + index) % this.storageCapacity;
        return this.frames[Math.floor(slot / this.chunkSize)].byteOffsets[slot % this.chunkSize];
    }

    rawEndByteAt(index) {
        if (index < 0 || index >= this.length) return undefined;
        const slot = (this.head + index) % this.storageCapacity;
        const chunk = this.frames[Math.floor(slot / this.chunkSize)], offset = slot % this.chunkSize;
        return this.rawMode ? chunk.byteOffsets[offset] + chunk.rawRecords[offset].length : chunk.endBytes[offset];
    }

    streamEndedAt(index) {
        if (!this.rawMode || index < 0 || index >= this.length) return false;
        const slot = (this.head + index) % this.storageCapacity;
        return this.frames[Math.floor(slot / this.chunkSize)].streamEnded[slot % this.chunkSize] === 1;
    }

    markStreamEnded(index = this.length - 1) {
        if (!this.rawMode || index < 0 || index >= this.length || this.streamEndedAt(index)) return false;
        const slot = (this.head + index) % this.storageCapacity;
        this.frames[Math.floor(slot / this.chunkSize)].streamEnded[slot % this.chunkSize] = 1;
        this.version++;
        return true;
    }

    streamStartByteAt(index) {
        if (!this.rawMode || index < 0 || index >= this.length) return undefined;
        const slot = (this.head + index) % this.storageCapacity;
        return this.frames[Math.floor(slot / this.chunkSize)].streamStartBytes[slot % this.chunkSize];
    }

    nearestTimestampIndex(timestamp) {
        if (!this.length || !Number.isFinite(timestamp)) return -1;
        if (!this.timestampsMonotonic) {
            let best = -1, distance = Infinity;
            for (let i = 0; i < this.length; i++) {
                const difference = Math.abs(this.timestampAt(i) - timestamp);
                if (difference < distance) { best = i; distance = difference; }
            }
            return best;
        }
        let low = 0, high = this.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.timestampAt(mid) < timestamp) low = mid + 1;
            else high = mid;
        }
        if (low === 0) return 0;
        if (low === this.length) return this.length - 1;
        return timestamp - this.timestampAt(low - 1) <= this.timestampAt(low) - timestamp
            ? low - 1 : low;
    }

    channelSlice(channel, start = 0, end = this.length) {
        const out = [];
        for (let i = Math.max(0, start); i < Math.min(end, this.length); i++) out.push(this.getValue(channel, i));
        return out;
    }

    resize(capacity) {
        if (!Number.isSafeInteger(capacity) || capacity < frameLimits.minPoints || capacity > frameLimits.maxPoints)
            throw new RangeError(`最大采样点数需为 ${frameLimits.minPoints}–${frameLimits.maxPoints}`);
        if (capacity === this.capacity) return;
        if (capacity <= this.storageCapacity && capacity >= this.storageCapacity / 4) {
            if (this.length > capacity) {
                for (let i = 0; i < this.length - capacity; i++) this.retainedByteLength -= this.rawBytesAt(i).length;
                if (this.rawMode) for (let i = 0; i < this.length - capacity; i++)
                    this._releaseRawSlot((this.head + i) % this.storageCapacity);
                this.head = (this.head + this.length - capacity) % this.storageCapacity;
                this.length = capacity;
            }
            this.capacity = capacity;
            this.version++;
            return;
        }
        const count = Math.min(this.length, capacity);
        const first = this.length - count;
        const replacement = new FrameBuffer(this.channelCount, capacity);
        replacement.setRawMode(this.rawMode);
        for (let i = 0; i < count; i++) {
            const frame = this.frameAt(first + i);
            if (this.rawMode) {
                replacement.rawBytesWritten = frame.byteOffset;
                replacement.appendRaw(frame.bytes, frame.time, frame.order, frame.timestamp, frame);
            }
            else {
                const samples = Array.from({ length: this.channelCount }, (_, c) => this.getValue(c, first + i));
                replacement.append(samples, frame.bytes, frame.time, frame.order, frame.timestamp, frame);
            }
        }
        this.capacity = capacity;
        this.storageCapacity = replacement.storageCapacity;
        this.chunkSize = replacement.chunkSize;
        this.values = replacement.values;
        this.frames = replacement.frames;
        this.rawBytesWritten = replacement.rawBytesWritten;
        this.retainedByteLength = replacement.retainedByteLength;
        this.timestampsMonotonic = replacement.timestampsMonotonic;
        this.head = 0;
        this.length = count;
        this.version++;
    }

    setChannelCount(count, { preserve = false } = {}) {
        if (!Number.isSafeInteger(count) || count < frameLimits.minChannels || count > frameLimits.maxChannels)
            throw new RangeError(`通道数需为 ${frameLimits.minChannels}–${frameLimits.maxChannels}`);
        if (count === this.channelCount) return;
        if (preserve) {
            if (this.values.length > count) this.values.length = count;
            this.channelCount = count; this.version++;
            return;
        }
        this.channelCount = count;
        this.chunkSize = count > 256 ? Math.max(1, 2 ** Math.floor(Math.log2(1048576 / (count * 8)))) : FRAME_CHUNK_SIZE;
        this.clear();
    }

    /** Move a completed rebuild into the object held by all existing consumers. */
    replaceFrom(other) {
        if (!(other instanceof FrameBuffer)) throw new TypeError('Expected a FrameBuffer');
        if (other === this) return;
        const nextVersion = this.version + 1;
        for (const key of ['channelCount', 'capacity', 'storageCapacity', 'values', 'frames',
            'head', 'length', 'timestampsMonotonic', 'rawMode', 'rawBytesWritten', 'retainedByteLength', 'appendedFrames', 'stftCuts']) this[key] = other[key];
        this.generation++;
        this.version = nextVersion;
        other.clear();
    }

    clear() {
        this.stftCuts = null;
        this.appendedFrames = 0;
        this.rawBytesWritten = 0;
        this.retainedByteLength = 0;
        this.values = [];
        this.frames = [];
        this.timestampsMonotonic = true;
        this.head = 0;
        this.length = 0;
        this.generation++;
        this.version++;
    }
}

if (typeof module !== 'undefined') module.exports = { FrameBuffer };
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.FrameBuffer = FrameBuffer;
