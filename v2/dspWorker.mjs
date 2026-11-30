import { MorletTransform } from './dsp/morlet.mjs';
import { SpectrumTransform } from './dsp/spectrum.mjs';
import { viewportTrace } from './core/viewportTrace.mjs';

const morlet = new MorletTransform(), spectrum = new SpectrumTransform();
self.addEventListener('message', ({ data }) => {
    const { id, type, window, width } = data;
    try {
        let result, transfer;
        if (type === 'wavelet') {
            result = morlet.calculate(window);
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
