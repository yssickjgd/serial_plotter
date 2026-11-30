export const fftSizeFor = count => 2 ** Math.ceil(Math.log2(Math.max(1, count)));

/** Adapt a cached packed real plan to the workspace's spectrum preparation. */
export function createPackedFftForward() {
    let plan;
    return (input, size) => {
        if (plan?.size !== size) plan = new RealFFT(size);
        return plan.forward(input);
    };
}

/** Reused radix-2 plan. The inverse is unnormalized. */
export class ComplexFFT {
    constructor(size) {
        if (!Number.isSafeInteger(size) || size < 2 || fftSizeFor(size) !== size || size > 2 ** 24)
            throw new RangeError('Invalid FFT length');
        this.size = size;
        this.reverse = new Uint32Array(size);
        for (let i = 1; i < size; i++) this.reverse[i] = this.reverse[i >> 1] >> 1 | (i & 1) * (size >> 1);
        this.cos = new Float64Array(size / 2);
        this.sin = new Float64Array(size / 2);
        for (let i = 0; i < size / 2; i++) {
            const angle = 2 * Math.PI * i / size;
            this.cos[i] = Math.cos(angle);
            this.sin[i] = -Math.sin(angle);
        }
    }

    transform(real, imag, inverse = false) {
        const { size, reverse, cos, sin } = this;
        for (let i = 1; i < size; i++) {
            const j = reverse[i];
            if (i >= j) continue;
            const a = real[i], b = imag[i];
            real[i] = real[j]; imag[i] = imag[j];
            real[j] = a; imag[j] = b;
        }
        this.butterflies(real, imag, inverse, 1);
    }

    butterflies(real, imag, inverse, firstHalf) {
        const { size, cos, sin } = this;
        const direction = inverse ? -1 : 1;
        let half = firstHalf;
        // Fuse each pair of stages so the intermediate values stay in registers.
        for (; half * 4 <= size; half *= 4) {
            const width = half * 4, step = size / width;
            for (let start = 0; start < size; start += width) {
                for (let a = start, root = 0; a < start + half; a++, root += step) {
                    const b = a + half, c = b + half, d = c + half;
                    const w = cos[root*2], v = sin[root*2] * direction;
                    const br = real[b]*w-imag[b]*v, bi = real[b]*v+imag[b]*w;
                    const dr = real[d]*w-imag[d]*v, di = real[d]*v+imag[d]*w;
                    const ar = real[a], ai = imag[a], cr = real[c], ci = imag[c];
                    const r = cos[root], i = sin[root] * direction;
                    const sumReal = cr+dr, sumImag = ci+di, diffReal = cr-dr, diffImag = ci-di;
                    const vr = sumReal*r-sumImag*i, vi = sumReal*i+sumImag*r;
                    const wr = direction*(diffReal*i+diffImag*r), wi = -direction*(diffReal*r-diffImag*i);
                    real[a] = ar+br+vr; imag[a] = ai+bi+vi;
                    real[b] = ar-br+wr; imag[b] = ai-bi+wi;
                    real[c] = ar+br-vr; imag[c] = ai+bi-vi;
                    real[d] = ar-br-wr; imag[d] = ai-bi-wi;
                }
            }
        }
        if (half < size) for (let j = 0; j < half; j++) {
            const k = j+half, w = cos[j], v = sin[j]*direction;
            const a = real[k]*w-imag[k]*v, b = real[k]*v+imag[k]*w;
            real[k] = real[j]-a; imag[k] = imag[j]-b;
            real[j] += a; imag[j] += b;
        }
    }
}

/** Packed real FFT. Views remain valid until the next forward call. */
export class RealFFT {
    constructor(size) {
        if (!Number.isSafeInteger(size) || size < 2 || fftSizeFor(size) !== size || size > 2 ** 24)
            throw new RangeError('Invalid real FFT length');
        this.size = size;
        const half = size / 2;
        this.plan = half > 1 ? new ComplexFFT(half) : null;
        this.real = new Float64Array(half + 1);
        this.imag = new Float64Array(half + 1);
        this.cos = new Float64Array(half / 2);
        this.sin = new Float64Array(half / 2);
        for (let i = 0; i < this.cos.length; i++) {
            const angle = Math.PI * i / half;
            this.cos[i] = Math.cos(angle);
            this.sin[i] = Math.sin(angle);
        }
    }

    forward(input) {
        const { size, real, imag, cos, sin } = this, half = size / 2;
        if (input.length > size) throw new RangeError('Too many input samples for the FFT plan');
        if (this.plan && input.length <= half) {
            // The upper half of the packed signal is zero. In bit-reversed
            // order the first butterfly just duplicates the nonzero partner.
            real.fill(0); imag.fill(0);
            const { reverse } = this.plan, packed = Math.ceil(input.length/2);
            for (let i = 0; i < packed; i++) {
                const slot = reverse[i];
                real[slot] = real[slot+1] = input[2*i];
                imag[slot] = imag[slot+1] = 2*i+1 < input.length ? input[2*i+1] : 0;
            }
            this.plan.butterflies(real,imag,false,2);
        } else {
            for (let i = 0; i < half; i++) {
                real[i] = 2 * i < input.length ? input[2 * i] : 0;
                imag[i] = 2 * i + 1 < input.length ? input[2 * i + 1] : 0;
            }
            this.plan?.transform(real, imag);
        }
        real[half] = real[0] - imag[0]; imag[half] = 0;
        real[0] += imag[0]; imag[0] = 0;
        if (half > 1) imag[half / 2] = -imag[half / 2];
        for (let i = 1; i < half / 2; i++) {
            const j = half - i, a = real[i], b = imag[i], c = real[j], d = imag[j];
            const evenReal = (a + c) * .5, evenImag = (b - d) * .5;
            const oddReal = (b + d) * .5, oddImag = (c - a) * .5;
            const crossReal = cos[i] * oddReal + sin[i] * oddImag;
            const crossImag = cos[i] * oddImag - sin[i] * oddReal;
            real[i] = evenReal + crossReal; imag[i] = evenImag + crossImag;
            real[j] = evenReal - crossReal; imag[j] = crossImag - evenImag;
        }
        return { real, imag };
    }
}
