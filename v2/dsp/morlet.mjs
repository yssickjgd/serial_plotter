import { fftSizeFor, ComplexFFT, RealFFT } from './fft.mjs';

const support = 1.8, minimumCycles = 2.2, cutoff = 1e-12;
const correction = -Math.expm1(-36);
const weight = ratio => Math.exp(-18 * (ratio - 1) ** 2) * -Math.expm1(-36 * ratio) / correction;

function cutoffRatio(rising) {
    let low = rising ? 0 : 1, high = rising ? 1 : 6;
    for (let i = 0; i < 54; i++) {
        const mid = (low + high) / 2;
        if ((weight(mid) < cutoff) === rising) low = mid;
        else high = mid;
    }
    return rising ? low : high;
}
const startRatio = cutoffRatio(true), endRatio = cutoffRatio(false);
export const morletContext = count => Math.ceil(count / minimumCycles);
export const morletHop = count => fftSizeFor(Math.max(1, count / 768));

function bandWeights(size, { first, last, center }) {
    return Float64Array.from({ length: last - first + 1 }, (_, i) =>
        weight((first + i) / center) * (first + i === size / 2 ? 1 : 2));
}

function foldBand(input, size, band, real, imag) {
    const { first, last, center, weights } = band, mask = real.length - 1;
    const sourceReal = input.real, sourceImag = input.imag;
    if (weights) {
        for (let bin = first, i = 0; bin <= last; bin++, i++) {
            const target = bin & mask, gain = weights[i];
            real[target] += sourceReal[bin] * gain;
            imag[target] += sourceImag[bin] * gain;
        }
    } else {
        for (let bin = first; bin <= last; bin++) {
            const target = bin & mask, gain = weight(bin / center) * (bin === size / 2 ? 1 : 2);
            real[target] += sourceReal[bin] * gain;
            imag[target] += sourceImag[bin] * gain;
        }
    }
}

/** Worker-local weight cache for the widest exact bands. */
export class MorletBandBatch {
    run({ size, folded, bands, real, imag, output }) {
        const key = [size, ...bands.flatMap(({ first, last, center }) => [first, last, center])].join('/');
        if (key !== this.key) {
            this.bands = bands.map(band => ({ ...band, weights: bandWeights(size, band) }));
            this.key = key;
        }
        const coefficients = output ?? new Float64Array(bands.length * 2 * folded);
        coefficients.fill(0);
        const input = { real, imag };
        this.bands.forEach((band, i) => {
            const offset = i * 2 * folded;
            foldBand(input, size, band, coefficients.subarray(offset, offset + folded),
                coefficients.subarray(offset + folded, offset + 2 * folded));
        });
        return { coefficients, real, imag };
    }
}

function prepareBank(size, frequencies, rate) {
    return Array.from(frequencies, frequency => {
        const center = frequency * size / rate;
        let first = Math.max(1, Math.floor(center * startRatio) - 1);
        let last = Math.min(size / 2, Math.ceil(center * endRatio) + 1);
        while (first <= last && weight(first / center) < cutoff) first++;
        while (last >= first && weight(last / center) < cutoff) last--;
        return { first, last, center };
    });
}

function runsOf(values, cuts) {
    const cutsAt = new Set(cuts);
    const runs = [];
    let start = 0;
    for (let end = 0; end <= values.length; end++) {
        const finite = end < values.length && Number.isFinite(values[end]);
        if (finite && !cutsAt.has(end)) continue;
        if (end - start >= 2) runs.push({ start, end });
        start = end + Number(!finite);
    }
    return runs;
}

/** Each positive band is folded before its inverse transform. This keeps the
 * exact requested sample centers and uses a short IFFT when the grid is coarse. */
export class MorletTransform {
    banks = new Map();
    bankBytes = 0;
    maxBankBytes = 96 * 1024 * 1024;

    bank(size, hop, rate, frequencies, frequencyScale, frequencyCenters) {
        const key = [size, hop, rate, frequencyScale, frequencies.length, frequencies[0], frequencies.at(-1), frequencyCenters].join('/');
        if (this.banks.has(key)) {
            const cached = this.banks.get(key);
            this.banks.delete(key);
            this.banks.set(key, cached);
            return cached;
        }
        const filters = prepareBank(size, frequencies, rate);
        const weightBytes = filters.reduce((total, band) => total + Math.max(0, band.last - band.first + 1) * 8, 0);
        const workspaceBytes = size * 26 + size / hop * 32 + 16;
        const cacheLeft = Math.min(weightBytes, Math.max(0, this.maxBankBytes - workspaceBytes));
        const bytes = workspaceBytes + cacheLeft;
        while (this.banks.size && (this.bankBytes + bytes > this.maxBankBytes || this.banks.size >= 3)) {
            const oldest = this.banks.keys().next().value;
            this.bankBytes -= this.banks.get(oldest).bytes;
            this.banks.delete(oldest);
        }
        const folded = size / hop;
        const bank = { bytes, padded: new Float64Array(size), forward: new RealFFT(size),
            inverse: folded > 1 ? new ComplexFFT(folded) : null,
            real: new Float64Array(folded), imag: new Float64Array(folded), filters, cacheLeft };
        if (bytes <= this.maxBankBytes) {
            this.banks.set(key, bank);
            this.bankBytes += bytes;
        }
        return bank;
    }

    calculate(options, streaming) {
        const work = this.evaluate(options, streaming);
        let next = work.next();
        while (!next.done) {
            const { forward, samples } = next.value;
            next = work.next(forward.forward(samples));
        }
        return next.value;
    }

    async calculateAsync(options, streaming, transform, splitBands) {
        const work = this.evaluate(options, streaming);
        let next = work.next();
        while (!next.done) {
            const { forward, samples, filters, folded, completed } = next.value;
            if (completed) next = work.next(await completed);
            else {
                const input = await transform.forward(forward, samples);
                const remote = splitBands ? transform.scheduleFolds(input, forward.size, folded, filters) : null;
                next = work.next({ ...input, remote });
            }
        }
        return next.value;
    }

    *evaluate({ values, rate, visibleStart = 0, visibleLength = values.length - visibleStart,
        cuts = [], edgeExtension = 'mirror', removeDc = false, frequencyScale = 'log', frequencyRows = 0,
        frequencyCenters } = {}, streaming) {
        if (!(rate > 0 && Number.isFinite(rate)) || !Number.isSafeInteger(visibleStart) ||
            !Number.isSafeInteger(visibleLength) || visibleStart < 0 || visibleLength < 0 ||
            visibleStart + visibleLength > values.length || !['mirror', 'zero', 'hold'].includes(edgeExtension) ||
            !['linear', 'log'].includes(frequencyScale) || !Number.isSafeInteger(frequencyRows) || frequencyRows < 0 || frequencyRows === 1)
            throw new RangeError('Invalid wavelet window');
        const nyquist = rate / 2, low = minimumCycles * support * rate / visibleLength;
        const high = nyquist - rate / visibleLength, octaves = Math.log2(high / low);
        const automaticRows = Math.min(96, Math.max(2, Math.ceil(octaves * (7 + Math.log2(visibleLength) / 2))));
        const maximumRows = visibleLength >= 16 && octaves > 0 ? fftSizeFor(visibleLength) / 2 + 1 : 0;
        if (frequencyCenters !== undefined && (!(frequencyCenters instanceof Float64Array) ||
            frequencyCenters.length === 1 || frequencyCenters.length > maximumRows ||
            frequencyCenters.some((f, i) => !Number.isFinite(f) || f < low || f > high || (i && f <= frequencyCenters[i - 1]))))
            throw new RangeError('Invalid wavelet frequency centers');
        const defaultRows = Math.min(frequencyRows || automaticRows, maximumRows);
        const frequencies = frequencyCenters ?? Float64Array.from({ length: defaultRows }, (_, i) => {
            if (i === defaultRows - 1) return high;
            const ratio = i / (defaultRows - 1);
            return frequencyScale === 'linear' ? low + ratio * (high - low) : low * 2 ** (ratio * octaves);
        });
        const rows = frequencies.length, hop = morletHop(visibleLength);
        const columns = Math.ceil(visibleLength / hop), cells = rows * columns;
        const magnitude = new Float64Array(cells).fill(NaN), phase = new Float64Array(cells).fill(NaN);
        const reference = new Uint8Array(cells), runs = [];
        const result = { columns, hop, frequencies, magnitude, phase, reference, runs, peak: 0 };
        if (!rows) return result;
        const columnAt = index => Math.max(0, Math.min(columns, Math.ceil((index - visibleStart) / hop)));
        const padding = Math.ceil(support * rate / frequencies[0]);
        let dcReference = 0, dcDelta = 0, dcCount = 0;
        if (removeDc) for (let i = visibleStart; i < visibleStart + visibleLength; i++) {
            if (!Number.isFinite(values[i])) continue;
            if (!dcCount) dcReference = values[i];
            dcDelta += (values[i] - dcReference - dcDelta) / ++dcCount;
        }
        const dc = removeDc ? { values, reference: dcReference, delta: dcDelta } : null;
        for (const { start, end } of runsOf(values, cuts)) {
            const from = columnAt(start), until = columnAt(end);
            if (from >= until) continue;
            runs.push({ start: Math.max(0, start - visibleStart), end: Math.min(visibleLength, end - visibleStart), from, until });
            const length = end - start;
            const left = Math.min(length - 1, Math.max(0, padding - (visibleStart + from * hop - start)));
            const right = Math.min(length - 1, Math.max(0, padding - (end - 1 - visibleStart - (until - 1) * hop)));
            const alignment = ((start - visibleStart - left) % hop + hop) % hop;
            const offset = alignment + left, stop = offset + length;
            const size = fftSizeFor(Math.max(hop, 2 * (stop + right)));
            const bank = this.bank(size, hop, rate, frequencies, frequencyScale, frequencyCenters);
            const { padded, forward, real, imag, filters } = bank;
            const tiles = (!dc || Number.isFinite(dcDelta)) ? streaming?.prepare(bank, hop, rate, frequencies, columns) : null;
            padded.set(values.subarray(start, end), offset);
            if (removeDc) for (let i = offset; i < stop; i++) padded[i] = padded[i] - dcReference - dcDelta;
            if (edgeExtension === 'mirror') {
                for (let i = 1; i <= left; i++) padded[offset - i] = padded[offset + i];
                for (let i = 1; i <= right; i++) padded[stop - 1 + i] = padded[stop - 1 - i];
            } else if (edgeExtension === 'hold') {
                padded.fill(padded[offset], offset - left, offset);
                padded.fill(padded[stop - 1], stop, stop + right);
            } else {
                padded.fill(0, offset - left, offset);
                padded.fill(0, stop, stop + right);
            }
            padded.fill(0, 0, offset - left);
            let input;
            const base = (offset + visibleStart - start) / hop;
            const exactRanges = [];
            for (let row = 0; row < rows; row++) {
                const radius = Math.ceil(support * rate / frequencies[row]);
                const firstColumn = Math.max(from, columnAt(start - left + radius));
                const lastColumn = Math.min(until, columnAt(end + right - radius));
                if (firstColumn >= lastColumn) continue;
                const tile = tiles?.[row];
                if (tile) {
                    streaming.write(tile, { padded, paddedStart: offset - left, paddedEnd: stop + right,
                        start, end, offset, hop, visibleStart, firstColumn, lastColumn, row, radius, result, dc });
                    continue;
                }
                if (!input) {
                    const exactFilters = filters.flatMap((band, row) => !tiles?.[row] ? [{ row, band }] : []);
                    input = yield { forward, samples: padded.subarray(0, stop + right), filters: exactFilters, folded: real.length };
                }
                if (streaming) streaming.stats.exact += lastColumn - firstColumn;
                if (input.remote?.rows.has(row)) exactRanges.push({ row, firstColumn, lastColumn, radius });
                else this.writeExactBand({ bank, input, base, size, row, firstColumn, lastColumn, radius,
                    columns, hop, start, end, visibleStart, result });
            }
            if (input?.remote) {
                const folded = yield { completed: input.remote.pending };
                if (streaming && folded) streaming.stats.parallelBands += input.remote.rows.size;
                for (const { row, firstColumn, lastColumn, radius } of exactRanges) {
                    const offset = input.remote.rows.get(row);
                    if (folded) {
                        real.set(folded.coefficients.subarray(offset, offset + real.length));
                        imag.set(folded.coefficients.subarray(offset + real.length, offset + 2 * real.length));
                    }
                    this.writeExactBand({ bank, input:folded ? null : input, base, size, row, firstColumn, lastColumn, radius,
                        columns, hop, start, end, visibleStart, result });
                }
            }
        }
        return result;
    }

    writeExactBand({ bank, input, base, size, row, firstColumn, lastColumn, radius,
        columns, hop, start, end, visibleStart, result }) {
        const { inverse, real, imag, filters } = bank;
        const { magnitude, phase, reference } = result;
        if (input) {
            real.fill(0); imag.fill(0);
            const band = filters[row], bytes = (band.last - band.first + 1) * 8;
            if (!band.weights && bytes >= 0 && bytes <= bank.cacheLeft) {
                band.weights = bandWeights(size, band);
                bank.cacheLeft -= bytes;
            }
            foldBand(input, size, band, real, imag);
        }
        inverse?.transform(real, imag, true);
        for (let col = firstColumn; col < lastColumn; col++) {
            const cell = row * columns + col, sample = visibleStart + col * hop, index = base + col;
            const re = real[index], im = imag[index], square = re*re+im*im;
            const value = (square >= 2.2250738585072014e-308 && square < Infinity
                ? Math.sqrt(square) : Math.hypot(re,im)) / size;
            if (!Number.isFinite(value)) continue;
            magnitude[cell] = value;
            if (value > 0) phase[cell] = Math.atan2(im, re);
            reference[cell] = Number(sample - radius < start || sample + radius >= end);
            result.peak = Math.max(result.peak, value);
        }
    }
}
