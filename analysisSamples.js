/** Read native packet sequences alongside synchronized analysis tables. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const eventTime = event => event.traceTime ?? event.timestamp;
    function nativeChannelEvents(frames, channel) {
        return frames.events instanceof Map && channel < frames.rawChannelCount
            ? frames.rawEvents?.(channel) ?? frames.events.get(channel) ?? [] : null;
    }
    function nativeEventEnd(events, time) {
        let lo = 0, hi = events.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (eventTime(events.at(mid)) <= time) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
    function rewindNativeEvents(events, end, count) {
        let i = end;
        while (i > 0 && count > 0) if (events.at(--i).origin) count--;
        return i;
    }
    function nativeEventRate(first, last, count) {
        if (last?.origin?.sampleRate > 0) return last.origin.sampleRate;
        if (!first || !last) return 0;
        const span = (last.origin?.captureTime ?? eventTime(last)) - (first.origin?.captureTime ?? eventTime(first));
        return span > 0 && count > 1 ? (count - 1) * 1000 / span : 0;
    }
    function nativeSampleDiscontinuity(previous, origin) {
        // missingBefore is a receive-time estimate used to correct the shared clock.
        return origin.breakBefore || previous && (origin.epoch !== previous.epoch ||
            origin.generation !== previous.generation || origin.fixedSampleRate !== previous.fixedSampleRate);
    }
    function frameSampleCuts(frames, start, end) {
        const cuts = (frames.raw ?? frames).stftCuts;
        if (!cuts?.length || end <= start) return [];
        const first = frames.frameOrdinalAt(start), stop = first + end - start;
        return cuts.filter(cut => cut > first && cut < stop).map(cut => cut - first);
    }
    function readNativeWaveletSamples(events, first, end) {
        const values = new Float64Array(end - first).fill(NaN), cuts = [];
        let lo = 0, hi = events.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (events.at(mid).sampleOrdinal <= first) lo = mid + 1;
            else hi = mid;
        }
        let previous = null, gap = false;
        for (let i = lo; i < events.length; i++) {
            const { origin, value, sampleOrdinal } = events.at(i);
            if (sampleOrdinal > end) break;
            if (!origin) { gap = true; continue; }
            const index = sampleOrdinal - first - 1;
            if (previous && (gap || nativeSampleDiscontinuity(previous, origin))) cuts.push(index);
            values[index] = value;
            previous = origin;
            gap = false;
        }
        return { values, cuts };
    }
    const methods = { nativeChannelEvents, nativeEventEnd, rewindNativeEvents, nativeEventRate, nativeSampleDiscontinuity, frameSampleCuts,
        readNativeWaveletSamples };
    S.AnalysisSamples = methods;
    if (typeof module !== 'undefined') module.exports = methods;
})(globalThis);
