import { RealFFT } from './fft.mjs';

// For the remaining large exact bands, run the odd half in a second Worker
// and combine it with the even half via one Cooley–Tukey butterfly per bin.
export class ParallelRealFFT {
    request(message, transfer) {
        return new Promise((resolve, reject) => {
            this.worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
            this.worker.onerror = this.worker.onmessageerror = () => reject(new Error('FFT Worker failed'));
            this.worker.postMessage(message, transfer);
        });
    }

    scheduleFolds(input, size, folded, filters) {
        if (this.failed || !this.worker || size < 524288 || size > 2097152) return null;
        const wide = filters.filter(({ band }) => band.last - band.first + 1 >= size / 4);
        if (wide.length < 4) return null;
        const selected = wide.slice(Math.ceil(wide.length / 2));
        const bands = selected.map(({ band: { first, last, center } }) => ({ first, last, center }));
        const rows = new Map(selected.map(({ row }, i) => [row, i * 2 * folded]));
        const count = size / 2 + 1, cells = 2 * folded * rows.size;
        const real = this.foldOutput?.real.length === count ? this.foldOutput.real : new Float64Array(count);
        const imag = this.foldOutput?.imag.length === count ? this.foldOutput.imag : new Float64Array(count);
        const output = this.foldOutput?.coefficients.length === cells ? this.foldOutput.coefficients : new Float64Array(cells);
        real.set(input.real);
        imag.set(input.imag);
        const pending = this.request({ type:'fold', size, folded, bands, real, imag, output },
            [real.buffer, imag.buffer, output.buffer]).then(result => this.foldOutput = result).catch(() => {
            this.failed = true;
            this.worker.terminate();
            return null;
        });
        return { rows, pending };
    }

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
            const samples = this.oddInput.subarray(0, oddCount);
            const output = this.oddSpectrum?.real.length === quarter + 1
                ? [this.oddSpectrum.real.buffer, this.oddSpectrum.imag.buffer] : [];
            const oddJob = this.request({ size:half, samples, output }, [samples.buffer, ...output]);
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
