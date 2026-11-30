import { MorletTransform } from './dsp/morlet.mjs';
import { StreamingMorletTransform } from './dsp/streamingMorlet.mjs';
import { ParallelRealFFT } from './dsp/parallelFFT.mjs';
import { SpectrumTransform } from './dsp/spectrum.mjs';
import { viewportTrace } from './core/viewportTrace.mjs';

const morlet = new MorletTransform(), streaming = new StreamingMorletTransform(), spectrum = new SpectrumTransform();
const parallel = navigator.hardwareConcurrency >= 4 ? new ParallelRealFFT() : null;
self.addEventListener('message', async ({ data }) => {
    const { id, type, window, width, streamRevision, splitBands } = data;
    try {
        let result, transfer;
        if (type === 'wavelet') {
            if (streamRevision === undefined) result = morlet.calculate(window);
            else if (parallel) result = await streaming.calculateAsync(window, streamRevision, parallel, splitBands);
            else result = streaming.calculate(window, streamRevision);
            transfer = ['frequencies', 'magnitude', 'phase', 'reference'].map(key => result[key].buffer);
        } else {
            const samples = window.values.subarray(window.visibleStart);
            const { amplitude, size, dominantBin } = spectrum.calculate(samples, { removeDc: true });
            const trace = viewportTrace({ channelCount: 1, first: 0, end: amplitude.length,
                blocks: [{ first: 0, channels: [amplitude] }] }, 0, Math.max(1, width));
            result = { ...trace, size, dominantBin };
            transfer = [trace.ordinals.buffer, trace.values.buffer, trace.breakBefore.buffer];
        }
        const { first, end, rate, version, epoch, visibleLength } = window;
        self.postMessage({ id, ok: true, result: { ...result, first, end, rate, version, epoch, visibleLength } }, transfer);
    } catch (error) { self.postMessage({ id, ok: false, error: error.message }); }
});
