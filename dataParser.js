/** Streaming binary-frame parser. Callbacks receive bytes, never preformatted Hex.
 * Footer errors report only bytes discarded during resynchronization, without
 * repeating bytes that might belong to a later valid frame. */
const parserByteUtils = typeof module !== 'undefined'
    ? require('./byteUtils').ByteUtils : globalThis.SerialPlotter.ByteUtils;
const parserLimits = typeof module !== 'undefined'
    ? require('./projectLimits').PROJECT_LIMITS : globalThis.SerialPlotter.Limits;
const parserNumericCodec = typeof module !== 'undefined'
    ? require('./numericCodec') : globalThis.SerialPlotter.NumericCodec;

class DataParser {
    constructor() {
        this.buffer = new Uint8Array(256);
        this.readOffset = 0;
        this.writeOffset = 0;
        this.enableHeader = true;
        this.headerBytes = Uint8Array.of(0xAB);
        this.enableFooter = false;
        this.footerBytes = Uint8Array.of(0x0D, 0x0A);
        this.dataType = 'float32';
        this.littleEndian = true;
        this.channelsCount = 1;
        this.enableChecksum = false;
        this.decodeValues = true;
        this.onFrameParsed = null;
        this.onRawData = null;
        this.onFrameError = null;
        this.onCallbackError = null;
        this.frameCount = 0;
        this.failCount = 0;
        this.nextByte = 0;
        this.bufferBaseByte = 0;
        this.sourceSpans = [];
        this.sourceSpanHead = 0;
        this.resetVersion = 0;
    }

    static hexToBytes(value) {
        return parserByteUtils.hexToBytes(value);
    }

    static matchesBytes(buffer, offset, pattern) {
        for (let index = 0; index < pattern.length; index++)
            if (buffer[offset + index] !== pattern[index]) return false;
        return true;
    }

    setFormat({ enableHeader, headerHex, enableFooter, footerHex,
        dataType, isLittleEndian, channelsCount, enableChecksum }) {
        const count = Number(channelsCount);
        if (!Number.isSafeInteger(count) || count < parserLimits.minChannels || count > parserLimits.maxChannels)
            throw new RangeError(`通道数需为 ${parserLimits.minChannels}–${parserLimits.maxChannels}`);
        const type = dataType || 'float32';
        if (!Object.hasOwn(DataParser.TYPE_LENGTH, type)) throw new Error('不支持的数据类型');
        const header = enableHeader !== false ? DataParser.hexToBytes(headerHex || '') : new Uint8Array(0);
        const footer = enableFooter === true ? DataParser.hexToBytes(footerHex || '') : new Uint8Array(0);
        if (enableHeader !== false && !header.length) throw new Error('启用帧头时必须填写帧头');
        if (enableFooter === true && !footer.length) throw new Error('启用帧尾时必须填写帧尾');
        this.enableHeader = enableHeader !== false;
        this.headerBytes = header;
        this.enableFooter = enableFooter === true;
        this.footerBytes = footer;
        this.enableChecksum = enableChecksum === true;
        this.dataType = type;
        this.littleEndian = isLittleEndian !== false;
        this.channelsCount = count;
        this.integer64Layout = type === 'int64' || type === 'uint64'
            ? { signed: type === 'int64', littleEndian: this.littleEndian, payloadOffset: header.length, channelsCount: count } : null;
        this.reset();
    }

    getTypeLength() { return DataParser.TYPE_LENGTH[this.dataType]; }
    _displayTime(timestamp) {
        if (timestamp !== this.displayTimestamp) {
            this.displayTimestamp = timestamp;
            this.displayTime = _fmtTime(new Date(timestamp));
        }
        return this.displayTime;
    }
    reset() {
        this.resetVersion++;
        this.readOffset = 0; this.writeOffset = 0;
        this.bufferBaseByte = this.nextByte;
        this.sourceSpans = []; this.sourceSpanHead = 0;
        this.remoteNextByte = undefined;
        this.remoteFraming = false;
    }

    /** Finish a stopped stream without losing bytes that could not form a complete frame. */
    flushPending(reason = 'incomplete') {
        const pending = this.buffer.slice(this.readOffset, this.writeOffset);
        const metadata = this._sourceMetadata(this.readOffset, pending.length);
        this.reset();
        if (pending.length && this.onFrameError)
            this._notify(this.onFrameError, reason, this._displayTime(metadata.timestamp), pending, metadata);
    }

    appendData(data, metadata = {}, remote) {
        if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
        if (!data.length) return;
        if (remote?.timeout && this.readOffset < this.writeOffset) this.flushPending('timeout');
        const dataStart = this._appendRaw(data, metadata);
        const sequenceMatches = !remote || this.readOffset === dataStart || this.remoteNextByte === remote.sequence;
        const remoteFraming = Boolean(remote && sequenceMatches && this.processRemoteBuffer(remote, dataStart));
        if (!remoteFraming) this.processBuffer();
        this.remoteFraming = remoteFraming;
        this.remoteNextByte = remote ? remote.sequence + data.length : undefined;
    }

    _appendRaw(data, metadata) {
        const timestamp = Number.isFinite(metadata.timestamp) ? metadata.timestamp : Date.now();
        const byteOffset = Number.isSafeInteger(metadata.byteOffset) ? metadata.byteOffset : this.nextByte;
        const source = { ...metadata, timestamp, byteOffset, endByte: byteOffset + data.length,
            sourceStartByte: metadata.sourceStartByte ?? byteOffset,
            sourceEndByte: metadata.sourceEndByte ?? byteOffset + data.length };
        if (this.readOffset === this.writeOffset) this.bufferBaseByte = byteOffset;
        this.nextByte = source.endByte;
        this.sourceSpans.push(source);
        if (this.onRawData) this._notify(this.onRawData, data, this._displayTime(timestamp), source);
        this._reserve(data.length);
        const dataStart = this.writeOffset;
        this.buffer.set(data, dataStart);
        this.writeOffset += data.length;
        return dataStart;
    }

    /** A bound source may only commit frames projected by the backend. */
    acceptBackendData(data, metadata, projection, sequence = metadata.transportSequence ?? projection?.sequence) {
        if (!projection || !Number.isSafeInteger(sequence) || projection.sequence !== sequence) return false;
        const gap = this._backendGap(metadata, sequence, this.nextByte, this.remoteNextByte);
        const pending = gap || projection.timeout ? 0 : this.writeOffset - this.readOffset;
        if (!this._projectionFits(projection, pending, data.length)) return false;
        this._applyBackendData(data, metadata, projection, sequence, gap);
        return true;
    }

    appendBackendData(bytes, stamp = {}, projection, request, isCurrent) {
        if (!bytes.length || this.acceptBackendData(bytes, stamp, projection)) return;
        return this._replayBackendParts([{ bytes, stamp, projection }], 0, request, isCurrent);
    }

    appendBackendBatch(parts, request, isCurrent) {
        const firstUnprojected = parts.findIndex(part => {
            const { bytes, stamp, projection } = part;
            if (part.projectionApplied) return false;
            if (bytes.length && !this.acceptBackendData(bytes, stamp, projection)) return true;
            part.projectionApplied = true;
            return false;
        });
        if (firstUnprojected >= 0) return this._replayBackendParts(parts, firstUnprojected, request, isCurrent);
    }

    _backendGap(stamp, sequence, nextByte, nextSequence) {
        return (Number.isSafeInteger(stamp.byteOffset) && stamp.byteOffset !== nextByte) ||
            (Number.isSafeInteger(sequence) && Number.isSafeInteger(nextSequence) && sequence !== nextSequence);
    }

    _applyBackendData(bytes, stamp, projection, sequence, gap) {
        if (!this.remoteFraming) this.idleTimeout?.cancel();
        if ((gap || projection.timeout) && this.readOffset < this.writeOffset)
            this.flushPending(gap ? 'incomplete' : 'timeout');
        this._applyRemoteBuffer(projection, this._appendRaw(bytes, stamp));
        this.remoteFraming = true;
        this.remoteNextByte = Number.isSafeInteger(sequence) ? sequence + bytes.length : undefined;
        this.idleTimeout?.markArrival(stamp.arrival);
    }

    async _replayBackendParts(parts, start, request, isCurrent = () => true) {
        const version = this.resetVersion, byte = this.nextByte;
        const stillCurrent = () => this.resetVersion === version && this.nextByte === byte && isCurrent();
        let nextByte = byte, nextSequence = this.remoteNextByte, replayByte = 0;
        const replay = [];
        for (let index = start; index < parts.length; index++) {
            const item = parts[index], { bytes, stamp, projection } = item;
            if (item.projectionApplied || !bytes.length) continue;
            const sequence = stamp.transportSequence ?? projection?.sequence;
            const gap = this._backendGap(stamp, sequence, nextByte, nextSequence);
            if (gap && replay.length) replayByte++;
            const first = replayByte;
            const arrival = Number.isFinite(stamp.arrival) ? stamp.arrival : this.idleTimeout?.now() ?? performance.now();
            replay.push({ item, bytes, stamp: { ...stamp, arrival }, sequence, gap, first });
            nextByte = (Number.isSafeInteger(stamp.byteOffset) ? stamp.byteOffset : nextByte) + bytes.length;
            nextSequence = Number.isSafeInteger(sequence) ? sequence + bytes.length : undefined;
            replayByte += bytes.length;
        }
        const pending = replay[0].gap ? new Uint8Array(0) : this.buffer.slice(this.readOffset, this.writeOffset);
        const arrival = replay[0].gap ? undefined : this.sourceSpans.at(-1)?.arrival;
        this.idleTimeout?.cancel();
        let result;
        try {
            result = await request({ kind: 'array-frame-replay',
                format: { header: [...this.headerBytes], footer: [...this.footerBytes], channels: this.channelsCount,
                    type: this.dataType, littleEndian: this.littleEndian, checksum: this.enableChecksum,
                    idleTimeoutMs: this.idleTimeout?.timeoutMs ?? 0 },
                pending, arrival, parts: replay.map(({ bytes, first, stamp }) => ({ bytes, first, arrival: stamp.arrival })) });
        } catch (error) {
            if (stillCurrent()) throw error;
            return;
        }
        if (!stillCurrent()) return;
        if (!Array.isArray(result) || result.length !== replay.length) throw new Error('后端补解析返回数量无效');
        let tail = pending.length;
        for (let index = 0; index < replay.length; index++) {
            const part = replay[index], packet = result[index], rows = packet?.rows;
            const projection = rows instanceof Uint8Array
                ? { ...packet, rows: new DataView(rows.buffer, rows.byteOffset, rows.byteLength) } : packet;
            if (projection?.sequence !== part.first ||
                    !this._projectionFits(projection, part.gap || projection.timeout ? 0 : tail, part.bytes.length))
                throw new Error('后端补解析结果无法与接收字节对应');
            part.projection = projection;
            tail = part.bytes.length - projection.consumed;
        }
        for (const { item, bytes, stamp, sequence, gap, projection } of replay) {
            this._applyBackendData(bytes, stamp, projection, sequence, gap);
            item.projectionApplied = true;
        }
    }

    finishRemoteIdle(sequence) {
        if (this.remoteFraming && this.remoteNextByte === sequence && this.readOffset !== this.writeOffset)
            this.flushPending('timeout');
    }

    processRemoteBuffer(remote, dataStart) {
        if (!this._projectionFits(remote, dataStart - this.readOffset, this.writeOffset - dataStart)) return false;
        this._applyRemoteBuffer(remote, dataStart);
        return true;
    }

    _projectionFits(remote, pending, bytes) {
        const { rows, values, base, consumed, failures } = remote;
        const frameWidth = this.headerBytes.length + this.getTypeLength() * this.channelsCount +
            this.footerBytes.length + Number(this.enableChecksum);
        if (!(rows instanceof DataView) || rows.byteLength % 12 || !(values instanceof Float64Array) ||
            !Number.isSafeInteger(failures) || failures < 0 || base !== -pending ||
            !Number.isSafeInteger(consumed) || consumed < base || consumed > bytes || bytes - consumed >= frameWidth) return false;
        let previous = base, samples = 0;
        for (let offset = 0; offset < rows.byteLength; offset += 12) {
            const start = rows.getInt32(offset, true), length = rows.getInt32(offset + 4, true);
            const kind = rows.getUint32(offset + 8, true);
            if (start < previous || length < 1 || start + length > consumed || kind > 2 ||
                (kind !== 1 && length !== frameWidth)) return false;
            if (!kind) samples += this.channelsCount;
            previous = start + length;
        }
        return values.length === samples;
    }

    _applyRemoteBuffer(remote, dataStart) {
        const end = dataStart + remote.consumed;
        let valuesOffset = 0;
        this.failCount += remote.failures;
        for (let offset = 0; offset < remote.rows.byteLength; offset += 12) {
            const start = dataStart + remote.rows.getInt32(offset, true), length = remote.rows.getInt32(offset + 4, true);
            const kind = remote.rows.getUint32(offset + 8, true);
            const metadata = this._sourceMetadata(start, length), time = this._displayTime(metadata.timestamp);
            const bytes = this.buffer.slice(start, start + length);
            if (kind) {
                if (this.onFrameError) this._notify(this.onFrameError, kind === 1 ? 'footer' : 'checksum', time, bytes, metadata);
            } else {
                if (remote.waveletInput) metadata.waveletInput = { ...remote.waveletInput,
                    first: remote.waveletInput.first + valuesOffset / this.channelsCount };
                const values = remote.values.subarray(valuesOffset, valuesOffset + this.channelsCount);
                valuesOffset += this.channelsCount;
                if (this.integer64Layout) metadata.integer64Layout = this.integer64Layout;
                this.frameCount++;
                if (this.onFrameParsed)
                    this._notify(this.onFrameParsed, values, time, bytes, metadata.timestamp, metadata);
            }
        }
        this.readOffset = end;
        this.trimBuffer();
    }

    _sourceMetadata(start, length) {
        const byteOffset = this.bufferBaseByte + start;
        while (this.sourceSpanHead < this.sourceSpans.length - 1 &&
            this.sourceSpans[this.sourceSpanHead].endByte <= byteOffset) this.sourceSpanHead++;
        const source = this.sourceSpans[this.sourceSpanHead] || {};
        const width = source.sourceEndByte - source.sourceStartByte;
        return { byteOffset, endByte: byteOffset + length,
            timestamp: source.timestamp ?? Date.now(), arrival: source.arrival,
            order: (source.order || 0) + (width > 0 ? (byteOffset - source.sourceStartByte) / width : 0) };
    }

    _reserve(extra) {
        if (this.buffer.length - this.writeOffset >= extra) return;
        const pending = this.writeOffset - this.readOffset;
        if (this.buffer.length - pending >= extra) {
            this.buffer.copyWithin(0, this.readOffset, this.writeOffset);
        } else {
            const next = new Uint8Array(Math.max(this.buffer.length * 2, pending + extra));
            next.set(this.buffer.subarray(this.readOffset, this.writeOffset));
            this.buffer = next;
        }
        this.bufferBaseByte += this.readOffset;
        this.readOffset = 0;
        this.writeOffset = pending;
    }

    _notify(callback, ...args) {
        try {
            callback(...args);
        } catch (error) {
            if (this.onCallbackError) this.onCallbackError(error);
            else console.error('解析器回调异常:', error);
            throw error;
        }
    }

    processBuffer() {
        const headerLen = this.headerBytes.length;
        const footerLen = this.footerBytes.length;
        const payloadLen = this.getTypeLength() * this.channelsCount;
        const frameLen = headerLen + payloadLen + footerLen + Number(this.enableChecksum);
        let rejectedStart = -1;
        const flushRejected = () => {
            if (rejectedStart < 0) return;
            const discarded = this.buffer.slice(rejectedStart, this.readOffset);
            const metadata = this._sourceMetadata(rejectedStart, discarded.length);
            rejectedStart = -1;
            if (this.onFrameError) this._notify(this.onFrameError,
                'footer', this._displayTime(metadata.timestamp), discarded, metadata);
        };
        while (this.writeOffset - this.readOffset >= frameLen) {
            const start = this.readOffset;
            if (!DataParser.matchesBytes(this.buffer, start, this.headerBytes)) { this.readOffset++; continue; }
            const payloadStart = start + headerLen;
            const footerStart = payloadStart + payloadLen;
            if (!DataParser.matchesBytes(this.buffer, footerStart, this.footerBytes)) {
                this.failCount++;
                if (rejectedStart < 0) rejectedStart = start;
                this.readOffset++;
                continue;
            }
            flushRejected();
            const frame = this.buffer.slice(start, start + frameLen);
            if (this.enableChecksum) {
                let sum = 0;
                for (let i = payloadStart; i < footerStart; i++) sum += this.buffer[i];
                if ((sum & 255) !== this.buffer[footerStart + footerLen]) {
                    this.failCount++;
                    if (this.onFrameError) {
                        const metadata = this._sourceMetadata(start, frameLen);
                        this._notify(this.onFrameError, 'checksum', this._displayTime(metadata.timestamp), frame, metadata);
                    }
                    this.readOffset += frameLen;
                    continue;
                }
            }
            const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + payloadStart, payloadLen);
            const values = this.decodeValues
                ? parserNumericCodec.decodeNumericPayload(view, this.dataType, this.littleEndian, this.channelsCount)
                : null;
            this.frameCount++;
            if (this.onFrameParsed) {
                const metadata = this._sourceMetadata(start, frameLen);
                if (this.integer64Layout) metadata.integer64Layout = this.integer64Layout;
                this._notify(this.onFrameParsed, values, this._displayTime(metadata.timestamp),
                    frame, metadata.timestamp, metadata);
            }
            this.readOffset += frameLen;
        }
        flushRejected();
        this.trimBuffer();
    }

    trimBuffer() {
        if (this.readOffset === this.writeOffset) {
            this.reset();
            if (this.buffer.length > 65536) this.buffer = new Uint8Array(256);
        } else if (this.readOffset > this.buffer.length / 2) {
            const pending = this.writeOffset - this.readOffset;
            if (this.buffer.length > 65536 && pending < 32768) {
                const next = new Uint8Array(65536);
                next.set(this.buffer.subarray(this.readOffset, this.writeOffset));
                this.buffer = next;
            } else {
                this.buffer.copyWithin(0, this.readOffset, this.writeOffset);
            }
            this.bufferBaseByte += this.readOffset;
            this.readOffset = 0;
            this.writeOffset = pending;
        }
        if (this.sourceSpans.length) {
            const pendingByte = this.bufferBaseByte + this.readOffset;
            while (this.sourceSpanHead < this.sourceSpans.length - 1 &&
                this.sourceSpans[this.sourceSpanHead].endByte <= pendingByte) this.sourceSpanHead++;
            if (this.sourceSpanHead > 1024) {
                this.sourceSpans = this.sourceSpans.slice(this.sourceSpanHead);
                this.sourceSpanHead = 0;
            }
        }
    }
}

DataParser.TYPE_LENGTH = Object.freeze({ int8: 1, uint8: 1, int16: 2, uint16: 2,
    int32: 4, uint32: 4, float32: 4, int64: 8, uint64: 8, float64: 8 });

function _fmtTime(d) {
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
        + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

if (typeof module !== 'undefined') module.exports = { DataParser };
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.DataParser = DataParser;
