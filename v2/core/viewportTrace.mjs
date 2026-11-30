/** Select first, last, and extrema per pixel in source order, retaining every break. */
export function viewportTrace(snapshot, channel, width) {
    if (!Number.isSafeInteger(channel) || channel < 0 || channel >= snapshot.channelCount ||
        !Number.isSafeInteger(width) || width < 1)
        throw new RangeError('Invalid viewport channel or width');

    const ordinals = [], values = [], breaks = [];
    const pixelsPerSample = width / Math.max(1, snapshot.end - snapshot.first);
    let pixel = -1, previous = NaN, firstOrdinal, lastOrdinal, lowOrdinal, highOrdinal;
    let firstValue, lastValue, lowValue, highValue, startsRun = true;
    const emit = (ordinal, value) => {
        ordinals.push(ordinal);
        values.push(value);
        breaks.push(Number(startsRun));
        startsRun = false;
    };
    const interior = (ordinal, value) => {
        if (ordinal > firstOrdinal && ordinal < lastOrdinal) emit(ordinal, value);
    };
    const flush = () => {
        if (pixel < 0) return;
        emit(firstOrdinal, firstValue);
        if (lowOrdinal <= highOrdinal) {
            interior(lowOrdinal, lowValue);
            if (highOrdinal !== lowOrdinal) interior(highOrdinal, highValue);
        } else {
            interior(highOrdinal, highValue);
            interior(lowOrdinal, lowValue);
        }
        if (lastOrdinal !== firstOrdinal) emit(lastOrdinal, lastValue);
        pixel = -1;
    };
    for (const block of snapshot.blocks) {
        const plane = block.channels[channel];
        for (let i = 0; i < plane.length; i++) {
            const ordinal = block.first + i, value = plane[i];
            const finite = Number.isFinite(value);
            if (!finite || ordinal !== previous + 1) { flush(); startsRun = true; }
            previous = ordinal;
            if (!finite) continue;
            const bucket = Math.min(width - 1, Math.floor((ordinal - snapshot.first) * pixelsPerSample));
            if (bucket !== pixel) {
                flush();
                pixel = bucket;
                firstOrdinal = lowOrdinal = highOrdinal = ordinal;
                firstValue = lowValue = highValue = value;
            }
            if (value < lowValue) { lowValue = value; lowOrdinal = ordinal; }
            if (value > highValue) { highValue = value; highOrdinal = ordinal; }
            lastOrdinal = ordinal;
            lastValue = value;
        }
    }
    flush();
    return { ordinals: Float64Array.from(ordinals), values: Float64Array.from(values),
        breakBefore: Uint8Array.from(breaks), epoch: snapshot.epoch, version: snapshot.version };
}
