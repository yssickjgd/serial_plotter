import { RealFFT } from './dsp/fft.mjs';
import { MorletBandBatch } from './dsp/morlet.mjs';

let fft;
const morlet = new MorletBandBatch();
self.onmessage = ({ data }) => {
    try {
        if (data.type === 'fold') {
            const result = morlet.run(data);
            self.postMessage(result, [result.real.buffer, result.imag.buffer, result.coefficients.buffer]);
            return;
        }
        const { size, samples, output } = data;
        if (fft?.size !== size) fft = new RealFFT(size);
        const spectrum = fft.forward(samples);
        const real = output.length ? new Float64Array(output[0]) : new Float64Array(spectrum.real.length);
        const imag = output.length ? new Float64Array(output[1]) : new Float64Array(spectrum.imag.length);
        real.set(spectrum.real);
        imag.set(spectrum.imag);
        self.postMessage({ real, imag, buffer: samples.buffer }, [real.buffer, imag.buffer, samples.buffer]);
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
