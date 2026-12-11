const SNAPSHOT_MAGIC = 0x42525053; // SPRB in the little-endian header.
const HEADER_BYTES = 48;
const RECORD_BYTES = 108;
const RECORD_PREFIX_BYTES = 8;
const CHANNELS = 25;
const HALF_U32 = 0x80000000;
const RESTART_WAIT_MS = 250;

const distance = (end, start) => (end - start) >>> 0;

function parseHeader(bytes, expectedLayout) {
    if (bytes.readUInt32LE(0) !== SNAPSHOT_MAGIC || bytes.readUInt16LE(4) !== 1 ||
        bytes.readUInt16LE(6) !== HEADER_BYTES || bytes.readUInt16LE(8) !== RECORD_BYTES ||
        bytes.readUInt16LE(10) !== CHANNELS) throw new Error('Unsupported probe snapshot format');
    const tickHz = bytes.readUInt32LE(12);
    const rate = bytes.readUInt32LE(16);
    const capacity = bytes.readUInt32LE(20);
    if (!rate || rate > tickHz || !capacity || (capacity & (capacity - 1))) {
        throw new Error('Invalid probe snapshot clock or ring capacity');
    }
    const epoch = bytes.readUInt32LE(24);
    const reserved = bytes.readUInt32LE(28);
    const published = bytes.readUInt32LE(32);
    const missedTriggers = bytes.readUInt32LE(36);
    const layoutId = bytes.readUInt32LE(40);
    if (expectedLayout !== null && layoutId !== expectedLayout) throw new Error('Probe snapshot layout does not match firmware');
    const pending = distance(reserved, published);
    if (pending > 1 && pending < HALF_U32) throw new Error('Invalid probe snapshot publication cursor');
    // The two words may be sampled on either side of a firmware publication.
    const reservedAhead = pending === 1 ? 1 : 0;
    return { tickHz, rate, capacity, epoch, published, reservedAhead, missedTriggers, layoutId };
}

class SnapshotReader {
    constructor(options, header) {
        Object.assign(this, options);
        this.header = header;
        this.batchSize = Math.min(this.batchSize, header.capacity);
        this.pollPeriod = this.batchSize * 1000 / header.rate;
        this.revision = this.generation();
        this.pauseRevision = this.pauseGeneration();
        this.discontinuity = false;
    }

    async readHeader(revision) {
        let bytes = await this.memory.read(this.address, HEADER_BYTES);
        const retryUntil = this.now() + RESTART_WAIT_MS;
        // Firmware clears the magic while reinitializing the header after a restart.
        while (revision === this.generation() && !bytes.readUInt32LE(0) && this.now() < retryUntil) {
            await this.sleep(Math.min(this.pollPeriod, retryUntil - this.now()), this.signal);
            if (revision !== this.generation()) return;
            bytes = await this.memory.read(this.address, HEADER_BYTES);
        }
        if (revision !== this.generation()) return;
        const header = parseHeader(bytes, this.header.layoutId);
        if (header.capacity !== this.header.capacity || header.rate !== this.header.rate || header.tickHz !== this.header.tickHz) {
            throw new Error('Probe snapshot clock or ring capacity changed');
        }
        return header;
    }

    observe(header) {
        const previous = this.cursor;
        const changed = previous?.epoch !== header.epoch;
        let publishedEnd = header.published;
        if (previous && !changed) {
            const step = distance(header.published, previous.published);
            if (step >= HALF_U32) throw new Error('Probe snapshot publication cursor moved backwards');
            publishedEnd = previous.publishedEnd + step;
            this.stats.firmwareMissedTriggers += distance(header.missedTriggers, previous.missedTriggers);
        } else {
            this.stats.firmwareMissedTriggers += header.missedTriggers;
        }
        const oldest = Math.max(0, publishedEnd + header.reservedAhead - header.capacity);
        if (changed) {
            if (previous) {
                this.stats.epochResets++;
                this.discontinuity = true;
            }
            this.next = oldest;
            this.sequenceOffset = this.logicalEnd === undefined ? 0 : this.logicalEnd - oldest;
            this.epochFirst = oldest + this.sequenceOffset;
            this.ticks = undefined;
            this.anchor = undefined;
        }
        return this.cursor = { ...header, publishedEnd, oldest };
    }

    skipOverrun(oldest) {
        if (this.next >= oldest) return;
        this.stats.overrunGroups += oldest - this.next;
        this.next = oldest;
        this.discontinuity = true;
    }

    async copyClockReference(first, end, revision) {
        const recordsAddress = this.address + HEADER_BYTES;
        for (let sequence = end - 1; sequence >= first && revision === this.generation(); sequence--) {
            const slot = (sequence >>> 0) % this.header.capacity;
            const bytes = await this.memory.read(recordsAddress + slot * RECORD_BYTES, RECORD_PREFIX_BYTES);
            if (bytes.readUInt32LE(0) === (sequence >>> 0)) {
                return { sequence, rawTicks: bytes.readUInt32LE(4), time: this.wallNow() };
            }
        }
    }

    async copyRecords(first, count) {
        const slot = (first >>> 0) % this.header.capacity;
        const recordsAddress = this.address + HEADER_BYTES;
        const leading = Math.min(count, this.header.capacity - slot);
        const bytes = await this.memory.read(recordsAddress + slot * RECORD_BYTES, leading * RECORD_BYTES);
        if (leading === count) return bytes;
        const tail = await this.memory.read(recordsAddress, (count - leading) * RECORD_BYTES);
        return Buffer.concat([bytes, tail], count * RECORD_BYTES);
    }

    decode(records, first, count, cursor, revision, { copiedAt, reference }) {
        const arrivedAt = this.wallNow();
        const runs = [];
        const ticks = new Float64Array(count);
        const values = new Float64Array(count * CHANNELS);
        let run;
        for (let row = this.next - first; row < count; row++) {
            const offset = row * RECORD_BYTES;
            if (records.readUInt32LE(offset) !== ((first + row) >>> 0)) {
                this.stats.invalidRecords++;
                this.discontinuity = true;
                run = null;
                continue;
            }
            if (!run) {
                run = { start: row, end: row, discontinuity: this.discontinuity };
                this.discontinuity = false;
                runs.push(run);
            }
            run.end = row + 1;
            const rawTicks = records.readUInt32LE(offset + 4);
            this.ticks = this.ticks === undefined ? rawTicks : this.ticks + distance(rawTicks, this.ticks >>> 0);
            ticks[row] = this.ticks;
            for (let channel = 0; channel < CHANNELS; channel++) {
                values[row * CHANNELS + channel] = records.readFloatLE(offset + 8 + 4 * channel);
            }
        }
        if (!runs.length) return;
        const msPerTick = 1000 / cursor.tickHz;
        if (!this.anchor) {
            // Anchor the retained interval to the latest validated pre-read group, even when the first batch is older.
            this.anchor = reference && reference.sequence >= cursor.oldest
                ? { tick: this.ticks + distance(reference.rawTicks, this.ticks >>> 0), time: reference.time }
                : { tick: this.ticks, time: copiedAt };
        }
        for (const { start, end, discontinuity } of runs) {
            if (revision !== this.generation() || this.signal.aborted) return;
            const deviceTicks = ticks.subarray(start, end);
            const timestamps = deviceTicks.map(tick => this.anchor.time + (tick - this.anchor.tick) * msPerTick);
            const deviceFirst = first + start;
            const sequence = deviceFirst + this.sequenceOffset;
            const droppedFrames = sequence - (this.logicalEnd ?? this.epochFirst);
            this.logicalEnd = sequence + end - start;
            const timing = { arrivedAt, epoch: cursor.epoch, tickHz: cursor.tickHz, layoutId: cursor.layoutId,
                missedTriggers: cursor.missedTriggers, deviceFirst };
            this.publish({ first: sequence, count: end - start, rate: cursor.rate,
                channelCount: CHANNELS, clock: 'mcu', discontinuity, droppedFrames, timing,
                deviceTicks, timestamps, values: values.subarray(start * CHANNELS, end * CHANNELS) });
        }
    }

    async run() {
        let cached;
        while (!this.signal.aborted) {
            const paused = this.pauseWait();
            if (paused) {
                await paused;
                cached = undefined;
                continue;
            }
            const revision = this.generation();
            const pollAt = this.now() + this.pollPeriod;
            const header = cached ?? await this.readHeader(revision);
            cached = undefined;
            if (revision !== this.generation()) continue;
            const before = this.observe(header);
            if (revision !== this.revision) {
                this.revision = revision;
                this.next = before.publishedEnd;
                if (this.pauseRevision !== this.pauseGeneration()) {
                    // Keep the MCU sequence for export, but exclude the intentionally skipped rows.
                    this.logicalEnd = this.next + this.sequenceOffset;
                    this.pauseRevision = this.pauseGeneration();
                }
                this.discontinuity = true;
                this.anchor = undefined;
            }
            this.skipOverrun(before.oldest);
            const first = this.next;
            const count = Math.min(this.batchSize, before.publishedEnd - first);
            if (count > 0) {
                const records = await this.copyRecords(first, count);
                if (revision !== this.generation()) continue;
                const copiedAt = this.wallNow();
                const reference = !this.anchor && first + count < before.publishedEnd
                    ? await this.copyClockReference(first + count, before.publishedEnd, revision) : undefined;
                if (revision !== this.generation()) continue;
                const afterHeader = await this.readHeader(revision);
                if (revision !== this.generation()) continue;
                const after = this.observe(afterHeader);
                if (before.epoch !== after.epoch) {
                    cached = afterHeader;
                    continue;
                }
                this.skipOverrun(after.oldest);
                this.decode(records, first, count, after, revision, { copiedAt, reference });
                this.next = Math.max(this.next, first + count);
                if (revision !== this.generation()) continue;
                if (after.publishedEnd - this.next >= this.batchSize) {
                    cached = afterHeader;
                    continue;
                }
            }
            await this.sleep(Math.max(0, pollAt - this.now()), this.signal);
        }
    }
}

async function openSnapshotReader(options) {
    const { memory, address, layout, validateRam } = options;
    validateRam(address, HEADER_BYTES);
    const header = parseHeader(await memory.read(address, HEADER_BYTES), layout);
    validateRam(address, HEADER_BYTES + header.capacity * RECORD_BYTES);
    const reader = new SnapshotReader(options, header);
    return { rate: header.rate, channelCount: CHANNELS, run: () => reader.run(),
        info: { capacity: header.capacity, tickHz: header.tickHz, layoutId: header.layoutId, epoch: header.epoch } };
}

module.exports = { openSnapshotReader };
