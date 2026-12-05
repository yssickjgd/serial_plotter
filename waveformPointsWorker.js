'use strict';

importScripts('plotMath.js');

const waveformClock = () => performance.timeOrigin + performance.now();

self.onmessage = ({ data: { id, traces, pixels, firstIndex, timeSpan, profile } }) => {
    const started = profile ? waveformClock() : undefined;
    try {
        const points = traces.map(({ values, times }) => {
            const extrema = self.SerialPlotter.bucketTraceExtrema(values, pixels, { firstIndex, times, timeSpan });
            const packed = new Float64Array(extrema.length * 3);
            for (let i = 0; i < extrema.length; i++) {
                const point = extrema[i], offset = i * 3;
                packed[offset] = point.index;
                packed[offset + 1] = point.value;
                packed[offset + 2] = point.break ? 1 : 0;
            }
            return packed;
        });
        const finished = profile ? waveformClock() : undefined;
        self.postMessage({ id, points, started, finished }, points.map(values => values.buffer));
    } catch {
        self.postMessage({ id, started, finished: profile ? waveformClock() : undefined });
    }
};
