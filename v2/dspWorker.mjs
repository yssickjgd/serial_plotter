import { MorletTransform } from './dsp/morlet.mjs';
import { StreamingMorletTransform } from './dsp/streamingMorlet.mjs';
import { ParallelRealFFT } from './dsp/parallelFFT.mjs';

const morlet = new MorletTransform(), streaming = new StreamingMorletTransform();
const parallel = navigator.hardwareConcurrency >= 4 ? new ParallelRealFFT() : null;
self.addEventListener('message', async ({ data }) => {
    const { id, window, streamRevision, splitBands } = data;
    try {
        let result;
        if (streamRevision === undefined) result = morlet.calculate(window);
        else if (parallel) result = await streaming.calculateAsync(window, streamRevision, parallel, splitBands);
        else result = streaming.calculate(window, streamRevision);
        const transfer = ['frequencies', 'magnitude', 'phase', 'reference'].map(key => result[key].buffer);
        const { first, end, rate, version, epoch, visibleLength } = window;
        self.postMessage({ id, ok: true, result: { ...result, first, end, rate, version, epoch, visibleLength } }, transfer);
    } catch (error) { self.postMessage({ id, ok: false, error: error.message }); }
});
