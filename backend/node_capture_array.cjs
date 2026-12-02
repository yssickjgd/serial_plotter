'use strict';

const EMPTY = Buffer.alloc(0);
const TYPES = new Map([
    ['int8', [1, 'Int8']], ['uint8', [1, 'UInt8']],
    ['int16', [2, 'Int16']], ['uint16', [2, 'UInt16']],
    ['int32', [4, 'Int32']], ['uint32', [4, 'UInt32']],
    ['int64', [8, 'BigInt64']], ['uint64', [8, 'BigUInt64']],
    ['float32', [4, 'Float']], ['float64', [8, 'Double']]
]);

function bytesView(value) {
    if (!(value instanceof Uint8Array)) throw new TypeError('字节数据无效');
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function pattern(value) {
    if (!Array.isArray(value) || value.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255))
        throw new RangeError('Data_Array 帧头或帧尾无效');
    return Buffer.from(value);
}

function reader(type, littleEndian) {
    const [size, name] = TYPES.get(type);
    const method = Buffer.prototype['read' + name + (size === 1 ? '' : littleEndian ? 'LE' : 'BE')];
    return { size, read: method };
}

function decodeValues(data, starts, channels, sample) {
    const values = new Float64Array(starts.length * channels);
    const { size, read } = sample;
    let index = 0;
    for (const start of starts) {
        for (let channel = 0, offset = start; channel < channels; channel++, offset += size)
            values[index++] = Number(read.call(data, offset));
    }
    return values;
}

function matches(data, pattern, start) {
    for (let i = 0; i < pattern.length; i++) if (data[start + i] !== pattern[i]) return false;
    return true;
}

function packEntries(entries) {
    const output = Buffer.allocUnsafe(entries.length * 12);
    for (let i = 0; i < entries.length; i++) {
        const [start, length, kind] = entries[i], offset = i * 12;
        output.writeInt32LE(start, offset);
        output.writeInt32LE(length, offset + 4);
        output.writeUInt32LE(kind, offset + 8);
    }
    return new Uint8Array(output.buffer, output.byteOffset, output.length);
}

class ArrayStream {
    constructor(settings) {
        this.header = pattern(settings.header);
        this.footer = pattern(settings.footer);
        this.channels = settings.channels;
        if (!TYPES.has(settings.type) || !Number.isInteger(this.channels) || this.channels < 1 || this.channels > 65535)
            throw new RangeError('Data_Array 通道格式无效');
        this.sample = reader(settings.type, settings.littleEndian !== false);
        this.timeout = Number(settings.idleTimeoutMs ?? 0);
        if (!Number.isFinite(this.timeout) || this.timeout < 0 || this.timeout > 2147483647)
            throw new RangeError('Data_Array 超时无效');
        this.checksum = settings.checksum === true;
        this.payloadEnd = this.header.length + this.channels * this.sample.size;
        this.width = this.payloadEnd + this.footer.length + Number(this.checksum);
        this.pending = EMPTY;
        this.arrival = null;
        this.nextByte = null;
    }

    append(data, first, arrival) {
        const timeout = this.timeout > 0 && this.arrival !== null && arrival - this.arrival >= this.timeout;
        if (this.nextByte !== first || timeout) this.pending = EMPTY;
        const base = this.pending.length ? -this.pending.length : 0;
        const block = this.pending.length ? Buffer.concat([this.pending, data]) : data;
        this.arrival = arrival;
        this.nextByte = first + data.length;
        const starts = [], entries = [];
        const last = block.length - this.width;
        const add = (start, end, kind) => entries.push([base + start, end - start, kind]);
        let cursor = 0, failures = 0, rejected = -1;
        while (cursor <= last) {
            if (!matches(block, this.header, cursor)) {
                const found = block.indexOf(this.header, cursor + 1);
                cursor = found < 0 || found > last ? last + 1 : found;
                continue;
            }
            if (!matches(block, this.footer, cursor + this.payloadEnd)) {
                failures++;
                if (rejected < 0) rejected = cursor;
                cursor++;
                continue;
            }
            if (rejected >= 0) {
                add(rejected, cursor, 1);
                rejected = -1;
            }
            const start = cursor, dataStart = start + this.header.length;
            cursor += this.width;
            if (this.checksum) {
                let sum = 0;
                for (let i = dataStart; i < start + this.payloadEnd; i++) sum += block[i];
                if ((sum & 255) !== block[cursor - 1]) {
                    failures++;
                    add(start, cursor, 2);
                    continue;
                }
            }
            starts.push(dataStart);
            add(start, cursor, 0);
        }
        if (rejected >= 0) add(rejected, cursor, 1);
        this.pending = cursor < block.length ? Buffer.from(block.subarray(cursor)) : EMPTY;
        const values = decodeValues(block, starts, this.channels, this.sample);
        return { sequence: first, rows: packEntries(entries), values, base, consumed: base + cursor, failures, timeout };
    }
}

function decodeArrayBatch(header, input) {
    const { type, frameLength: frame, headerLength: offset, channels, littleEndian } = header;
    const data = bytesView(input);
    if (!TYPES.has(type) || !Number.isSafeInteger(frame) || frame < 1 || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isInteger(channels) || channels < 1 || channels > 65535 || typeof littleEndian !== 'boolean' ||
        !data.length || data.length > 2 ** 20 || data.length % frame)
        throw new RangeError('数值数组批次的帧格式无效');
    const sample = reader(type, littleEndian), count = data.length / frame;
    if (offset + channels * sample.size > frame || count * channels > 2 ** 20)
        throw new RangeError('数值数组批次的通道布局超出范围');
    const starts = Array.from({ length: count }, (_, index) => index * frame + offset);
    const values = decodeValues(data, starts, channels, sample);
    return { header: { samples: values.length }, payload: Buffer.from(values.buffer) };
}

function replayArray(task) {
    const scanner = new ArrayStream(task.format);
    const pending = bytesView(task.pending), { parts } = task;
    if (!Array.isArray(parts) || parts.length > 16384 || pending.length >= scanner.width)
        throw new RangeError('Data_Array 历史批次无效');
    if (!parts.length) return [];
    scanner.pending = pending;
    scanner.nextByte = parts[0].first;
    scanner.arrival = task.arrival ?? null;
    return parts.map(part => scanner.append(bytesView(part.bytes), part.first, part.arrival));
}

module.exports = { ArrayStream, bytesView, decodeArrayBatch, replayArray };
