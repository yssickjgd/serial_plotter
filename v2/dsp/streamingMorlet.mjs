import { MorletTransform } from './morlet.mjs';

const maxRadius = 4096;
const tailTolerance = 7e-9;

// A doubled finite ring gives the exact solver a contiguous view without
// copying the settled input on every update. Input offsets count samples,
// including any NaN placeholders for missing samples.
export class WaveletInput {
    read(window, revision) {
        const { inputFirst, payloadFirst, end, values, epoch } = window;
        const length = end - inputFirst, delta = payloadFirst !== inputFirst;
        const reset = !delta || revision !== this.revision || epoch !== this.epoch;
        if (delta && (reset || this.end !== payloadFirst || inputFirst < this.first ||
            length > this.capacity)) throw new RangeError('Wavelet blocks are not contiguous');
        if (payloadFirst < inputFirst || values.length !== end - payloadFirst)
            throw new RangeError('Invalid wavelet block');
        if (reset) {
            if (!this.buffer || length > this.capacity || window.capacity > this.capacity) {
                this.capacity = 2 ** Math.ceil(Math.log2(Math.max(1024, length, window.capacity ?? 0)));
                this.buffer = new Float64Array(2 * this.capacity);
            }
            this.revision = revision;
            this.epoch = epoch;
        }
        const slot = payloadFirst % this.capacity;
        const initial = values.subarray(0, this.capacity - slot), wrapped = values.subarray(initial.length);
        this.buffer.set(initial, slot);
        this.buffer.set(initial, slot + this.capacity);
        this.buffer.set(wrapped, 0);
        this.buffer.set(wrapped, this.capacity);
        this.first = inputFirst;
        this.end = end;
        const begin = inputFirst % this.capacity;
        return this.buffer.subarray(begin, begin + length);
    }
}

// The exact response is real in frequency, but analytic (nonnegative bins
// only). The FFT of this response supplies both quadratures of the impulse
// response. Its L1 tail bounds the omitted contribution for bounded input.
function compactKernel(bank, rate, frequency, band) {
    const size = bank.padded.length, half = size / 2;
    const radius = Math.min(maxRadius, Math.ceil(24 * rate / frequency));
    if (radius >= half || band.last === half) return null;
    const response = bank.padded.subarray(0, half);
    response.fill(0);
    const correction = -Math.expm1(-36);
    for (let bin = band.first; bin <= band.last; bin++) {
        const ratio = bin / band.center;
        response[bin] = 2 * Math.exp(-18 * (ratio - 1) ** 2) * -Math.expm1(-36 * ratio) / correction;
    }
    const { real, imag } = bank.forward.forward(response);
    let tail = Math.abs(real[half]) / size;
    for (let i = radius + 1; i < half && tail <= tailTolerance; i++)
        tail += 2 * Math.sqrt(real[i] ** 2 + imag[i] ** 2) / size;
    if (tail > tailTolerance) return null;
    const re = new Float64Array(2 * radius + 1), im = new Float64Array(re.length);
    let dcReal = 0, dcImag = 0;
    for (let i = -radius; i <= radius; i++) {
        dcReal += re[i + radius] = real[Math.abs(i)] / size;
        dcImag += im[i + radius] = Math.sign(i) * imag[Math.abs(i)] / size;
    }
    return { radius, re, im, dcReal, dcImag };
}

export class StreamingMorletTransform {
    exact = new MorletTransform();
    input = new WaveletInput();
    kernels = new WeakMap();
    tiles = new WeakMap();

    beginWindow(window, revision) {
        const { inputFirst, payloadFirst, first, epoch, removeDc = false } = window;
        const values = this.input.read(window, revision);
        if (this.revision !== revision || this.epoch !== epoch || this.removeDc !== removeDc || inputFirst === payloadFirst)
            this.tiles = new WeakMap();
        this.revision = revision;
        this.epoch = epoch;
        this.removeDc = removeDc;
        this.inputFirst = inputFirst;
        this.first = first;
        this.stats = { reused: 0, computed: 0, boundary: 0, exact: 0, rows: 0, parallelBands: 0 };
        this.warmed = false;
        return { ...window, values };
    }

    calculate(window, revision) {
        const result = this.exact.calculate(this.beginWindow(window, revision), this);
        return { ...result, streaming: this.stats };
    }

    async calculateAsync(window, revision, transform, splitBands = true) {
        const result = await this.exact.calculateAsync(this.beginWindow(window, revision), this, transform, splitBands);
        return { ...result, streaming: { ...this.stats, parallel: !!transform.used && !transform.failed } };
    }

    prepare(bank, hop, rate, frequencies, columns) {
        if (!this.kernels.has(bank)) this.kernels.set(bank, new Array(frequencies.length));
        const kernels = this.kernels.get(bank);
        const phase = this.first % hop;
        let grid = this.tiles.get(bank);
        if (!grid || grid.phase !== phase || grid.columns !== columns) {
            grid = { phase, columns, rows: new Array(frequencies.length) };
            this.tiles.set(bank, grid);
        }
        if (!this.warmed) {
            const row = bank.filters.findLastIndex((band, i) => kernels[i] === undefined &&
                band.last < bank.padded.length / 2 && Math.ceil(8 * rate / frequencies[i]) <= maxRadius);
            if (row >= 0) {
                this.warmed = true;
                kernels[row] = compactKernel(bank, rate, frequencies[row], bank.filters[row]);
            }
        }
        for (let row = 0; row < kernels.length; row++) {
            if (!kernels[row] || grid.rows[row]) continue;
            const first = new Float64Array(columns), second = new Float64Array(columns);
            grid.rows[row] = { ...kernels[row], ordinals: new Float64Array(columns).fill(-1),
                ...(this.removeDc ? { real: first, imaginary: second } : { magnitudes: first, phases: second }) };
        }
        this.stats.rows = Math.max(this.stats.rows, grid.rows.filter(Boolean).length);
        return grid.rows;
    }

    write(tile, { padded, paddedStart, paddedEnd, start, end, offset, hop,
        visibleStart, firstColumn, lastColumn, row, radius, result, dc }) {
        const { re, im, ordinals, magnitudes, phases } = tile;
        const { columns, magnitude, phase, reference } = result;
        const kernelRadius = tile.radius, firstGridIndex = Math.floor(this.first / hop);
        for (let col = firstColumn; col < lastColumn; col++) {
            const sample = visibleStart + col * hop, ordinal = this.inputFirst + sample;
            const slot = (firstGridIndex + col) % columns;
            const stable = sample - kernelRadius >= start && sample + kernelRadius < end;
            const recenter = stable && dc;
            const cached = stable && ordinals[slot] === ordinal;
            let value, angle;
            if (cached && !recenter) {
                value = magnitudes[slot]; angle = phases[slot];
                this.stats.reused++;
            } else {
                // The center sample is a stable anchor. Using it keeps the small
                // variations of a large-DC signal in the cached complex coefficient.
                const anchor = recenter ? dc.values[sample] : 0;
                let real = 0, imag = 0;
                if (cached) {
                    real = tile.real[slot]; imag = tile.imaginary[slot];
                    this.stats.reused++;
                } else {
                    const base = offset + sample - start - kernelRadius;
                    const low = Math.max(0, paddedStart - base), high = Math.min(re.length, paddedEnd - base);
                    const input = recenter ? dc.values : padded, firstTap = recenter ? sample - kernelRadius : base;
                    for (let tap = low; tap < high; tap++) {
                        const point = input[firstTap + tap] - anchor;
                        real += point * re[tap];
                        imag += point * im[tap];
                    }
                    this.stats.computed++;
                    if (recenter) {
                        tile.real[slot] = real; tile.imaginary[slot] = imag;
                    } else if (!stable) this.stats.boundary++;
                }
                if (recenter) {
                    const shift = anchor - dc.reference - dc.delta;
                    real += shift * tile.dcReal;
                    imag += shift * tile.dcImag;
                }
                value = Math.hypot(real, imag);
                angle = value > 0 ? Math.atan2(imag, real) : NaN;
                if (stable && !cached) {
                    ordinals[slot] = ordinal;
                    if (!recenter) { magnitudes[slot] = value; phases[slot] = angle; }
                }
            }
            if (!Number.isFinite(value)) continue;
            const cell = row * columns + col;
            magnitude[cell] = value;
            phase[cell] = angle;
            reference[cell] = Number(sample - radius < start || sample + radius >= end);
            result.peak = Math.max(result.peak, value);
        }
    }
}
