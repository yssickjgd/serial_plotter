import { RealFFT } from './fft.mjs';

// For the remaining large exact bands, run the odd half in a second Worker
// and combine it with the even half via one Cooley–Tukey butterfly per bin.
export class ParallelRealFFT {
    async forward(plan, input) {
        const { size, cos, sin } = plan;
        if (size < 524288 || this.failed) return plan.forward(input);
        try {
            if (!this.worker) this.worker = new Worker(new URL('../fftHalfWorker.mjs', import.meta.url), { type: 'module' });
            const half = size / 2, quarter = half / 2;
            if (this.even?.size !== half) {
                this.even = new RealFFT(half);
                this.real = new Float64Array(half + 1);
                this.imag = new Float64Array(half + 1);
            }
            const evenCount = Math.ceil(input.length / 2), oddCount = Math.floor(input.length / 2);
            if (!this.evenInput || this.evenInput.length < evenCount) this.evenInput = new Float64Array(evenCount);
            if (!this.oddInput || this.oddInput.length < oddCount) this.oddInput = new Float64Array(oddCount);
            for (let i = 0; i < oddCount; i++) {
                this.evenInput[i] = input[2 * i];
                this.oddInput[i] = input[2 * i + 1];
            }
            if (evenCount !== oddCount) this.evenInput[oddCount] = input[2 * oddCount];
            const oddJob = new Promise((resolve, reject) => {
                this.worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
                this.worker.onerror = this.worker.onmessageerror = () => reject(new Error('FFT Worker failed'));
                const samples = this.oddInput.subarray(0, oddCount);
                const output = this.oddSpectrum?.real.length === quarter + 1
                    ? [this.oddSpectrum.real.buffer, this.oddSpectrum.imag.buffer] : [];
                this.worker.postMessage({ size: half, samples, output }, [samples.buffer, ...output]);
            });
            const even = this.even.forward(this.evenInput.subarray(0, evenCount));
            const odd = await oddJob;
            this.oddInput = new Float64Array(odd.buffer);
            this.oddSpectrum = odd;
            const { real, imag } = this;
            for (let k = 0; k < quarter; k++) {
                const r = cos[k] * odd.real[k] + sin[k] * odd.imag[k];
                const i = cos[k] * odd.imag[k] - sin[k] * odd.real[k];
                real[k] = even.real[k] + r;
                imag[k] = even.imag[k] + i;
                real[half - k] = even.real[k] - r;
                imag[half - k] = i - even.imag[k];
            }
            real[quarter] = even.real[quarter];
            imag[quarter] = -odd.real[quarter];
            this.used = true;
            return { real, imag };
        } catch {
            this.failed = true;
            this.worker?.terminate();
            return plan.forward(input);
        }
    }
}
