'use strict';

const { encodeV3Packet } = require('../v3Backend.js');

const align = size => Math.ceil(size / 8) * 8;
const EMPTY = Buffer.alloc(0);
const firstAtLeast = (list, target, key, low = 0) => {
    let high = list.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (list[middle][key] < target) low = middle + 1;
        else high = middle;
    }
    return low;
};

function packCapture(header, payload) {
    return Buffer.from(encodeV3Packet(header, payload ?? EMPTY, { align: true }));
}

class CaptureJournal {
    constructor() {
        this.maxBytes = 64 * 1024 * 1024;
        this.maxEvents = 32768;
        this.maxFrames = Infinity;
        this.bytes = 0;
        this.order = 0;
        this.events = new Map();
        this.streams = new Map();
    }

    configure(maxBytes, maxFrames) {
        this.maxBytes = maxBytes;
        this.maxEvents = Math.max(128, Math.floor(maxBytes / 512));
        this.maxFrames = maxFrames;
        while (this.bytes > this.maxBytes || this.events.size > this.maxEvents)
            this.evict(this.events.values().next().value);
        for (const state of this.streams.values()) this.trimFrames(state);
    }

    head(stream) { return this.streams.get(stream)?.head ?? 0; }
    floor(stream) { return this.streams.get(stream)?.floor ?? 1; }
    packetAt(stream, cursor) { return this.streams.get(stream)?.events.get(cursor)?.packet; }

    append(stream, packet, frames) {
        let state = this.streams.get(stream);
        if (!state) {
            state = { floor: 1, head: 0, clearedThrough: 0, retainedFrames: 0, evictedEvents: 0,
                evictedFrames: 0, oversizedEvents: 0, oversizedFrames: 0, events: new Map() };
            this.streams.set(stream, state);
        }
        const cursor = ++state.head, order = ++this.order;
        if (packet.length > this.maxBytes) {
            for (const event of state.events.values()) this.evict(event);
            state.oversizedEvents++;
            state.oversizedFrames += frames;
            state.floor = cursor + 1;
            return;
        }
        while (this.bytes + packet.length > this.maxBytes || this.events.size >= this.maxEvents)
            this.evict(this.events.values().next().value);
        const event = { stream, cursor, order, packet, frames, archivedAt: Date.now() };
        this.events.set(order, event);
        state.events.set(cursor, event);
        this.bytes += packet.length;
        state.retainedFrames += frames;
        this.trimFrames(state);
    }

    evict(event) {
        const state = this.streams.get(event.stream);
        this.events.delete(event.order);
        state.events.delete(event.cursor);
        this.bytes -= event.packet.length;
        state.retainedFrames -= event.frames;
        state.floor = event.cursor + 1;
        state.evictedEvents++;
        state.evictedFrames += event.frames;
    }

    trimFrames(state) {
        // Preserve packets intact, including a leading packet overlapping the frame limit.
        while (state.retainedFrames > this.maxFrames && state.floor < state.head) {
            const event = state.events.get(state.floor);
            if (event.frames && state.retainedFrames - event.frames < this.maxFrames) break;
            this.evict(event);
        }
    }

    clear() {
        this.events.clear();
        this.bytes = 0;
        for (const state of this.streams.values()) {
            state.events.clear();
            state.floor = state.head + 1;
            state.clearedThrough = state.head;
            state.retainedFrames = 0;
        }
    }

    forget(stream) {
        const state = this.streams.get(stream);
        if (!state) return;
        for (const event of state.events.values()) {
            this.events.delete(event.order);
            this.bytes -= event.packet.length;
        }
        this.streams.delete(stream);
    }

    replay(requested, retained, canGoLive, { fairSources = false, nextStream, respectClear = true, feed = false } = {}) {
        if (!requested || typeof requested !== 'object' || Array.isArray(requested) ||
            Object.keys(requested).length > 32 ||
            Object.values(requested).some(cursor => !Number.isSafeInteger(cursor) || cursor < 0))
            throw new RangeError('恢复位置无效');
        const observedAt = feed ? Date.now() : 0;
        const floors = {}, heads = {}, cursors = {}, cleared = {}, gaps = [], candidates = [];
        let missing = 0;
        for (const { stream } of retained) {
            const [floor, head] = [this.floor(stream), this.head(stream)];
            let after = Object.hasOwn(requested, stream) ? requested[stream] : head;
            if (after > head) throw new RangeError('恢复位置超出保留记录');
            const clearedThrough = this.streams.get(stream)?.clearedThrough;
            if (respectClear && after < clearedThrough) after = cleared[stream] = clearedThrough;
            floors[stream] = floor;
            heads[stream] = head;
            if (after < floor - 1) {
                gaps.push(stream);
                missing += floor - 1 - after;
            }
            cursors[stream] = Math.max(after, floor - 1);
            const event = this.streams.get(stream)?.events.get(cursors[stream] + 1);
            if (event) candidates.push(event);
        }
        if (fairSources && nextStream) {
            // Resume the rotation with the first stream left pending by the previous response.
            const start = candidates.findIndex(({ stream }) => stream === nextStream);
            if (start > 0) candidates.push(...candidates.splice(0, start));
        }
        const packets = [], lengths = [];
        let bytes = 0, paddedBytes = 0;
        while (candidates.length && packets.length < 128) {
            let selected = 0;
            if (!fairSources) {
                for (let i = 1; i < candidates.length; i++)
                    if (candidates[i].order < candidates[selected].order) selected = i;
            }
            const { stream, cursor, packet } = candidates[selected];
            if (packets.length && bytes + packet.length > 1024 * 1024) break;
            packets.push(packet);
            lengths.push(packet.length);
            bytes += packet.length;
            paddedBytes += align(packet.length);
            cursors[stream] = cursor;
            const next = this.streams.get(stream).events.get(cursor + 1);
            if (next && !fairSources) candidates[selected] = next;
            else {
                candidates.splice(selected, 1);
                if (next) candidates.push(next);
            }
        }
        const live = canGoLive && !candidates.length;
        const header = { lengths, floors, heads, gaps, cursors, live };
        if (feed) header.deliveredThrough = Object.fromEntries(retained.map(({ stream }) => {
            const unread = this.streams.get(stream)?.events.get(cursors[stream] + 1);
            // An unread event can share its millisecond with the previous event.
            return [stream, unread ? Math.min(observedAt, unread.archivedAt - 1) : observedAt];
        }));
        if (Object.keys(cleared).length) header.cleared = cleared;
        if (live) header.states = Object.fromEntries(retained.map(({ stream, state }) => [stream, state]));
        const payload = Buffer.alloc(paddedBytes);
        let start = 0;
        for (const packet of packets) {
            packet.copy(payload, start);
            start += align(packet.length);
        }
        return { header, payload, missing, ...(fairSources && { nextStream: candidates[0]?.stream }) };
    }

    diagnostics() {
        return { retainedBytes: this.bytes, retainedEvents: this.events.size,
            streams: Object.fromEntries([...this.streams].map(([stream, { events, ...state }]) => [stream, state])) };
    }
}

class SampleIndex {
    constructor(journal) {
        this.journal = journal;
        this.tracks = new Map();
    }

    width(stream, epoch) {
        const track = this.tracks.get(stream);
        return track?.epoch === epoch ? track.spans.at(-1)?.width : undefined;
    }

    append(header, { first, frames, channels, discontinuity = false, offset = 0, width = 4 }) {
        if (!frames) return;
        const { stream, cursor, array } = header;
        const revision = array?.revision ?? null;
        let track = this.tracks.get(stream);
        if (!track || track.revision !== revision || (!array && first < track.end)) {
            track = { epoch: cursor, end: 0, revision, source: header.source, spans: [] };
            this.tracks.set(stream, track);
        }
        const { spans } = track, floor = this.journal.floor(stream);
        const cut = firstAtLeast(spans, floor, 'cursor');
        if (cut >= 128) spans.splice(0, cut);
        if (array) {
            first = track.end;
            array.waveletInput = { stream, epoch: track.epoch, first };
        } else header.pcmEpoch = track.epoch;
        track.end = first + frames;
        spans.push({ first, end: track.end, channels, cursor, discontinuity, offset, width });
    }

    readWorkspaceSlice({ stream, epoch, first, end }, source, columns, width, byteLength) {
        const track = this.tracks.get(stream);
        if (!track || track.epoch !== epoch || track.source !== source || end > track.end) return null;
        const { spans } = track;
        const earliest = firstAtLeast(spans, this.journal.floor(stream), 'cursor');
        if (earliest === spans.length || first < spans[earliest].first || spans[earliest].width !== width) return null;

        const channels = columns.length, stride = channels * width, rows = end - first;
        // The Worker owns this buffer. The journal keeps each packet available for replay.
        const bytes = new Uint8Array(byteLength), values = new DataView(bytes.buffer);
        const write = width === 4 ? values.setFloat32 : values.setFloat64;
        const nativeOrder = columns.every((channel, index) => channel === index);
        const fillGap = (from, to) => {
            for (let byte = (from - first) * stride; byte < (to - first) * stride; byte += width)
                write.call(values, byte, NaN, true);
        };
        const start = firstAtLeast(spans, first + 1, 'end', earliest);
        let written = first;
        for (let i = start; i < spans.length && spans[i].first < end; i++) {
            const span = spans[i], packet = this.journal.packetAt(stream, span.cursor);
            if (!packet || span.width !== width) return null;
            const payload = 4 + packet.readUInt32LE(0) + span.offset;
            const left = Math.max(first, span.first), right = Math.min(end, span.end);
            const inputStride = span.channels * width;
            const inputFirst = payload + (left - span.first) * inputStride;
            const inputEnd = inputFirst + (right - left) * inputStride;
            fillGap(written, left);
            let output = (left - first) * stride;
            if (nativeOrder && channels === span.channels) {
                bytes.set(packet.subarray(inputFirst, inputEnd), output);
            } else {
                const read = width === 4 ? packet.readFloatLE : packet.readDoubleLE;
                for (let input = inputFirst; input < inputEnd; input += inputStride) {
                    for (const channel of columns) {
                        const value = channel < span.channels ? read.call(packet, input + channel * width) : NaN;
                        write.call(values, output, value, true);
                        output += width;
                    }
                }
            }
            written = right;
        }
        fillGap(written, end);
        return { first: 0, end: rows, width, channels, bytes };
    }

    read(reference, partial, requireRetainedRange = false) {
        const { stream, epoch, channel, first, end, clipFirst = first, clipEnd = end } = reference ?? {};
        if (typeof stream !== 'string' || ![epoch, channel, first, end].every(Number.isSafeInteger) ||
            channel < 0 || end <= first || end - first > 2_500_000)
            throw new RangeError('小波 PCM 输入引用无效');
        if (![clipFirst, clipEnd].every(Number.isSafeInteger) || clipFirst < first || clipEnd > end || clipEnd <= clipFirst)
            throw new RangeError('小波 PCM 输入裁切无效');
        const track = this.tracks.get(stream);
        if (!track || track.epoch !== epoch) return null;
        const { spans } = track;
        const earliest = firstAtLeast(spans, this.journal.floor(stream), 'cursor');
        if (earliest === spans.length) return null;
        const left = partial ? Math.max(clipFirst, spans[earliest].first) : clipFirst;
        const right = partial ? Math.min(clipEnd, track.end) : clipEnd;
        if (left >= right || left < spans[earliest].first || right > track.end) return null;
        if (requireRetainedRange && (left !== clipFirst || right !== clipEnd)) return null;
        const start = firstAtLeast(spans, left + 1, 'end', earliest);
        const stop = firstAtLeast(spans, right, 'first', start);
        const cuts = [];
        let values;
        for (let i = start; i < stop; i++) {
            const span = spans[i], { width, channels, offset, cursor } = span;
            if (channel >= channels) continue;
            const packet = this.journal.packetAt(stream, cursor);
            if (!packet) continue;
            values ??= new Float64Array(end - first).fill(NaN);
            const payload = 4 + packet.readUInt32LE(0) + offset;
            const read = width === 4 ? packet.readFloatLE : packet.readDoubleLE;
            for (let position = Math.max(left, span.first); position < Math.min(right, span.end); position++) {
                const sample = (position - span.first) * channels + channel;
                values[position - first] = read.call(packet, payload + sample * width);
            }
            if (span.discontinuity && (span.first > first || partial && span.first === first)) cuts.push(span.first - first);
        }
        if (values) return { values, cuts };
        // This clip falls between two retained spans, so its missing samples are a capture gap.
        if (requireRetainedRange && start === stop && channel < spans[start]?.channels)
            return { values: new Float64Array(end - first).fill(NaN), cuts };
        return null;
    }
}

module.exports = { align, CaptureJournal, packCapture, SampleIndex };
