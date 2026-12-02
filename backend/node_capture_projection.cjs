'use strict';

const { encodeAnalysisJob } = require('../v3Backend.js');
const { createProtocolStreams } = require('./protocol_kernel.cjs');
const { createRawReplay } = require('./raw_kernel.cjs');
const { align } = require('./node_capture_journal.cjs');

const EMPTY = Buffer.alloc(0);
const linePatterns = [];
for (const [group, encoding] of ['ascii', 'utf16le', 'utf16be'].entries()) {
    for (const [index, text] of ['\r', '\n', '\r\n', '\n\r'].entries()) {
        const bytes = Buffer.from(text, encoding === 'ascii' ? 'ascii' : 'utf16le');
        if (encoding === 'utf16be') bytes.swap16();
        linePatterns.push([bytes, 1 << (group * 4 + index)]);
    }
}

class LineScanner {
    constructor() {
        this.tail = EMPTY;
    }

    scan(data) {
        const { tail } = this;
        const combined = tail.length ? Buffer.concat([tail, data]) : data;
        this.tail = Buffer.from(combined.subarray(-3));
        const flags = new Map();
        for (const [pattern, bit] of linePatterns) {
            let start = Math.max(0, tail.length - pattern.length + 1);
            for (let match; (match = combined.indexOf(pattern, start)) >= 0; start = match + 1) {
                const offset = match + pattern.length - tail.length - 1;
                flags.set(offset, (flags.get(offset) ?? 0) | bit);
            }
        }
        const dense = flags.size * 4 > data.length * 2;
        const payload = Buffer.alloc(dense ? data.length * 2 : flags.size * 4);
        if (dense) {
            for (const [offset, bits] of flags) payload.writeUInt16LE(bits, offset * 2);
        } else {
            const ordered = [...flags.keys()].sort((a, b) => a - b);
            ordered.forEach((offset, index) => {
                payload.writeUInt16LE(offset, index * 4);
                payload.writeUInt16LE(flags.get(offset), index * 4 + 2);
            });
        }
        return { tail: [...tail], dense, payload };
    }
}

class RawStream {
    constructor({ maxFrameBytes, idleTimeoutMs = 0 }) {
        if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 64 || maxFrameBytes > 67108864 ||
            !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0)
            throw new RangeError('Raw_Data 分段规则无效');
        this.maximum = maxFrameBytes;
        this.timeout = idleTimeoutMs;
        this.reset();
    }

    reset() {
        this.pending = 0;
        this.deadline = null;
    }

    append(length, arrival) {
        const before = this.pending;
        const gapBefore = this.deadline !== null && arrival >= this.deadline;
        if (gapBefore) this.reset();
        const ends = [];
        for (let end = this.maximum - this.pending; end <= length; end += this.maximum) ends.push(end);
        this.pending = (this.pending + length) % this.maximum;
        if (this.timeout) this.deadline = arrival + this.timeout;
        return { before, ends, gapBefore };
    }
}

function literal(value) {
    if (!Array.isArray(value) || value.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255))
        throw new RangeError('数组断帧规则无效');
    return Uint8Array.from(value);
}

class LiveProjection {
    constructor(stream, specification, rawFollow) {
        this.stream = stream;
        this.rawStream = stream + ':raw-follow';
        this.specification = specification;
        this.rawFollow = rawFollow;
        this.sequence = 0;
        this.streamStart = null;
        this.deadline = null;
        if (specification) {
            this.protocol = createProtocolStreams();
            this.protocol.run({ ...specification.format, kind: 'protocol-stream-open', stream });
        }
        if (rawFollow) {
            const { arrayFraming } = rawFollow.format;
            const format = { ...rawFollow.format };
            if (arrayFraming) format.arrayFraming = { ...arrayFraming,
                header: literal(arrayFraming.header), footer: literal(arrayFraming.footer) };
            this.raw = createRawReplay();
            this.raw.run({ kind: 'raw-live-open', stream: this.rawStream, format });
        }
    }

    push(header, payload, bytes, arrival) {
        this.sequence = header.sequence + bytes.length;
        this.streamStart ??= header.sequence;
        const stamp = { timestamp: header.timestamp, arrival, byteOffset: header.sequence,
            order: header.sequence, streamStartByte: this.streamStart };
        const protocol = this.protocol?.run({ kind: 'protocol-stream-push', stream: this.stream, bytes, stamp });
        const raw = this.raw?.run({ kind: 'raw-live-push', stream: this.rawStream, bytes, metadata: stamp });
        return this.packet(header, payload, bytes.length, protocol, raw);
    }

    flush(arrival, idleOnly) {
        const protocol = this.protocol?.run({ kind: 'protocol-stream-flush', stream: this.stream, arrival, idleOnly });
        const raw = this.raw?.run({ kind: 'raw-live-flush', stream: this.rawStream, arrival, idleOnly });
        const header = { event: 'protocol-idle', sequence: this.sequence, timestamp: Date.now() };
        return this.packet(header, EMPTY, 0, protocol, raw);
    }

    packet(header, payload, rawLength, protocol, raw) {
        this.deadline = Math.min(protocol?.deadline ?? Infinity, raw?.deadline ?? Infinity);
        if (header.event === 'protocol-idle' && !protocol?.events.length && !raw?.ends.length && !raw?.streamEnded)
            return null;
        const length = payload.length, resultStart = align(length);
        const result = Buffer.from(encodeAnalysisJob(raw ? { protocol, raw } : protocol));
        if (protocol) {
            header.protocol = { revision: this.specification.revision, bytes: length, resultStart, combined: !!raw };
            header.recordCount = protocol.events.length;
        }
        if (raw) header.rawFollow = { revision: this.rawFollow.revision, resultStart, bytes: rawLength };
        const output = Buffer.alloc(resultStart + result.length);
        payload.copy(output);
        result.copy(output, resultStart);
        return { header, payload: output };
    }
}

module.exports = { LineScanner, LiveProjection, RawStream };
