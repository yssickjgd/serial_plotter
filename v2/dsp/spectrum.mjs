import { fftSizeFor, RealFFT } from './fft.mjs';

export class SpectrumTransform {
    calculate(samples, { removeDc = false } = {}) {
        if (samples.length < 2) return { size: 0, amplitude: new Float64Array(), dominantBin: 0 };
        const size = fftSizeFor(samples.length);
        if (this.plan?.size !== size) this.plan = new RealFFT(size);
        let sum = 0, observed = 0;
        if (removeDc) for (const value of samples) {
            if (!Number.isFinite(value)) continue;
            sum += value;
            observed++;
        }
        const mean = observed ? sum / observed : 0;
        if (this.taper?.length !== samples.length) {
            const last = samples.length - 1;
            this.taper = Float64Array.from({ length: samples.length }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / last));
            this.gain = this.taper.reduce((a, b) => a + b, 0);
            this.input = new Float64Array(samples.length);
        }
        for (let i = 0; i < samples.length; i++)
            this.input[i] = Number.isFinite(samples[i]) ? (samples[i] - mean) * this.taper[i] : 0;
        const { real, imag } = this.plan.forward(this.input);
        const amplitude = new Float64Array(real.length);
        let dominantBin = 0, peak = -Infinity;
        for (let i = 0; i < real.length; i++) {
            const value = Math.hypot(real[i], imag[i]) * (i === 0 || i === size / 2 ? 1 : 2) / (this.gain || 1);
            amplitude[i] = value;
            if (i && value > peak) { peak = value; dominantBin = i; }
        }
        return { size, amplitude, dominantBin };
    }
}

export const spectrum = (samples, options) => new SpectrumTransform().calculate(samples, options);
