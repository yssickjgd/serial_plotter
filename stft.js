(function (root) {
    'use strict';
    const S = root.SerialPlotter ??= {};
    const spectrum = typeof module !== 'undefined' ? require('./spectrum') : S;

    function resolveStftGrid(rate, presentationPoints, requested, overlapPercent) {
        const points = Number(requested) || Number(presentationPoints) || Math.round(rate) || 2;
        const windowPoints = Math.max(2, Math.min(65536, Math.floor(points)));
        const overlap = Math.min(75, Math.max(0, Number(overlapPercent) || 0));
        return { windowPoints, fftSize: 2 ** Math.ceil(Math.log2(windowPoints)),
            hop: windowPoints - Math.floor(windowPoints * overlap / 100) };
    }

    function createStftProcessor(task, fft = spectrum.fftInPlace, coefficient = spectrum.windowCoefficient) {
        const { first, values, cuts = [], windowPoints, overlapPercent, windowType, removeDc, latestFirst } = task;
        const { fftSize, hop } = resolveStftGrid(0, windowPoints, windowPoints, overlapPercent);
        const bins = fftSize / 2 + 1;
        const window = Float64Array.from({ length: windowPoints }, (_, i) => coefficient(windowType, i, windowPoints));
        const weight = window.reduce((sum, value) => sum + value, 0) || 1;
        const real = new Float64Array(fftSize), imaginary = new Float64Array(fftSize);
        const columns = [];
        const step = latestFirst == null ? hop : 1;
        let start = latestFirst ?? Math.ceil(Math.max(first, task.requestFirst ?? first) / hop) * hop;
        const end = start < first ? start : Math.min(first + values.length - windowPoints + 1,
            latestFirst == null ? task.requestEnd ?? Infinity : latestFirst + 1);
        let cutIndex = 0;
        function appendColumn() {
            const magnitude = new Float32Array(bins).fill(NaN), phase = new Float32Array(bins).fill(NaN);
            const offset = start - first;
            while (cuts[cutIndex] <= offset) cutIndex++;
            columns.push({ first: start, magnitude, phase });
            if (cuts[cutIndex] < offset + windowPoints) return;
            const reference = removeDc ? values[offset] : 0;
            let mean = 0;
            for (let i = 0; i < windowPoints; i++) {
                const value = values[offset + i];
                if (!Number.isFinite(value)) return;
                mean += value - reference;
            }
            mean = removeDc ? mean / windowPoints : 0;
            real.fill(0); imaginary.fill(0);
            for (let i = 0; i < windowPoints; i++) real[i] = (values[offset + i] - reference - mean) * window[i];
            fft(real, imaginary);
            let peak = 0;
            for (let bin = 0; bin < bins; bin++) {
                const value = Math.hypot(real[bin], imaginary[bin]) * (bin === 0 || bin === bins - 1 ? 1 : 2) / weight;
                magnitude[bin] = value;
                peak = Math.max(peak, value);
            }
            const floor = peak * 1e-4;
            for (let bin = 0; bin < bins; bin++) if (magnitude[bin] > 0 && magnitude[bin] >= floor)
                phase[bin] = Math.atan2(imaginary[bin], real[bin]);
        }
        return {
            step(budget) {
                const count = Math.max(1, Math.floor(budget / (fftSize * 8)));
                for (let i = 0; i < count && start < end; i++, start += step) appendColumn();
                return !(start < end);
            },
            result: () => ({ columns, nextFirst: start })
        };
    }

    function stftPhaseAt(phase, bin, fftSize, points, reference, dominantBin = 0, dominantPhase = NaN) {
        if (!Number.isFinite(phase)) return NaN;
        const period = 2 * Math.PI;
        const center = (points - 1) / 2;
        const sample = reference === 'start' ? 0 : reference === 'end' ? points - 1 : center;
        let value = phase + period * bin * sample / fftSize;
        if (reference === 'dominant') {
            if (!Number.isFinite(dominantPhase)) return NaN;
            value -= dominantPhase + period * dominantBin * center / fftSize;
        }
        return value - period * Math.floor((value + Math.PI) / period);
    }

    S.Stft = { createStftProcessor, resolveStftGrid, stftPhaseAt };
    if (typeof module !== 'undefined') module.exports = S.Stft;
})(globalThis);
