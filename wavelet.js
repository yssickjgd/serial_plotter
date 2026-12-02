/** Frequency-domain continuous wavelet analysis with unit response at the center frequency. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const { fftInPlace, nextPow2 } = typeof module !== 'undefined' ? require('./spectrum') : S;
    const { createAdditionalWaveletFamilies } = typeof module !== 'undefined' ? require('./waveletFamilies') : S;
    const { maxPoints } = typeof module !== 'undefined' ? require('./projectLimits').PROJECT_LIMITS : S.Limits;

    function createWaveletFactory(fft, pow2, additionalFamilies, maxWindowPoints) {
        // Approximate effective support in cycles.
        const bases = {
            morlet: { support: 1.8, complex: true },
            morse: { support: 2.2, complex: true },
            mexicanHat: { support: .85, complex: false }
        };
        function response(basis, ratio) {
            if (basis === 'morse') {
                // Generalized Morse, beta = 20, gamma = 3.
                return Math.exp(20 * (Math.log(ratio) + (1 - ratio ** 3) / 3));
            }
            if (basis === 'morlet') {
                // Center angular frequency 6, with a zero-mean correction.
                return Math.exp(-18 * (ratio - 1) ** 2) * -Math.expm1(-36 * ratio) / -Math.expm1(-36);
            }
            // Negative second derivative of a Gaussian.
            return ratio * ratio * Math.exp(1 - ratio * ratio);
        }
        function highBandStart(basis, nyquist) {
            // Shade centers whose filter retains at least 10% of its peak
            // magnitude at the Nyquist boundary.
            if (bases[basis].weight) return nyquist / bases[basis].edgeRatio;
            let low = 1, high = 4;
            for (let i = 0; i < 30; i++) {
                const ratio = (low + high) / 2;
                if (response(basis, ratio) >= .1) low = ratio;
                else high = ratio;
            }
            return nyquist / low;
        }
        const minimumCycles = 2.2;
        const maxWaveletTemporaryFftSize = 262144;
        const packedWaveletMinimumFftSize = 131072;
        const maxWaveletGridBytes = 384 * 1024 * 1024;
        const waveletContextSamples = count => Math.ceil(count / minimumCycles);
        const waveletSupportSamples = (basis, frequency, rate) => Math.ceil(bases[basis].support * rate / frequency);
        // Share a 96 MiB cache allowance among the main context and the pool's possible workers.
        const contexts = Math.max(1, (globalThis.navigator?.hardwareConcurrency || 4) - 1);
        const cacheBudget = Math.floor(Math.min(16 * 1048576, 96 * 1048576 / contexts));
        const planBudget = Math.floor(cacheBudget / 2);
        const plans = new Map(), banks = new Map();
        const liveBanks = new Map();
        const liveTileColumns = 32;
        const maxKernelTail = 1e-8;
        let planBytes = 0, weightBytes = 0;

        function fftPlan(size, temporary = false) {
            const bytes = size * 20 + 128;
            if (bytes > planBudget) return temporary ? buildFftPlan(size, bytes) : null;
            const cached = plans.get(size);
            if (cached) {
                plans.delete(size); plans.set(size, cached);
                return cached;
            }
            while (planBytes + bytes > planBudget) {
                const oldest = plans.keys().next().value;
                planBytes -= plans.get(oldest).bytes;
                plans.delete(oldest);
            }
            // Unused FFT-plan capacity can hold filter weights. Reclaim it only when
            // a new transform length actually needs a plan.
            while (weightBytes + planBytes + bytes > cacheBudget) {
                const bank = banks.values().next().value;
                if (banks.size > 1) discardOldestBank();
                else {
                    const key = bank.entries.keys().next().value;
                    const removed = bank.entries.get(key).weights.byteLength + 192;
                    bank.entries.delete(key); bank.bytes -= removed; weightBytes -= removed;
                }
            }
            const plan = buildFftPlan(size, bytes);
            plans.set(size, plan); planBytes += bytes;
            return plan;
        }

        function buildFftPlan(size, bytes) {
            const reverse = new Uint32Array(size), twiddles = new Float64Array(2 * size);
            for (let i = 1, j = 0; i < size; i++) {
                let bit = size >> 1;
                for (; j & bit; bit >>= 1) j ^= bit;
                j ^= bit;
                reverse[i] = j;
            }
            // Use the same stage recurrence as fftInPlace so planned and ordinary FFTs agree.
            for (let half = 1; half < size; half *= 2) {
                const stepRe = Math.cos(-Math.PI / half), stepIm = Math.sin(-Math.PI / half);
                let re = 1, im = 0;
                for (let j = 0; j < half; j++) {
                    const offset = 2 * (half + j);
                    twiddles[offset] = re; twiddles[offset + 1] = im;
                    const next = re * stepRe - im * stepIm;
                    im = re * stepIm + im * stepRe; re = next;
                }
            }
            return { reverse, twiddles, bytes };
        }

        function positiveSpectrum(signal) {
            // Pack the even and odd samples into a half-length complex FFT.
            // Only the nonnegative bins of the original real signal are used.
            const half = signal.length / 2, quarter = half / 2;
            const real = new Float64Array(half + 1), imag = new Float64Array(half + 1);
            for (let i = 0; i < half; i++) {
                real[i] = signal[2 * i];
                imag[i] = signal[2 * i + 1];
            }
            fft(real.subarray(0, half), imag.subarray(0, half), fftPlan(half));
            real[half] = real[0] - imag[0];
            real[0] += imag[0];
            imag[0] = 0;
            imag[quarter] = -imag[quarter];
            const angleStep = Math.PI / half, stepCos = Math.cos(angleStep), stepSin = Math.sin(angleStep);
            for (let first = 1; first < quarter; first += 64) {
                let cos = Math.cos(first * angleStep), sin = Math.sin(first * angleStep);
                const end = Math.min(first + 64, quarter);
                for (let i = first; i < end; i++) {
                    const other = half - i;
                    const evenReal = .5 * real[i] + .5 * real[other];
                    const evenImag = .5 * imag[i] - .5 * imag[other];
                    const oddReal = .5 * imag[i] + .5 * imag[other];
                    const oddImag = .5 * real[other] - .5 * real[i];
                    const rotatedReal = cos * oddReal + sin * oddImag;
                    const rotatedImag = cos * oddImag - sin * oddReal;
                    real[i] = evenReal + rotatedReal;
                    imag[i] = evenImag + rotatedImag;
                    real[other] = evenReal - rotatedReal;
                    imag[other] = rotatedImag - evenImag;
                    const next = cos * stepCos - sin * stepSin;
                    sin = sin * stepCos + cos * stepSin;
                    cos = next;
                }
            }
            return { signalRe: real, signalIm: imag };
        }

        function fillMorletWeights(weights, first, count, centerBin) {
            // The logarithm of the Gaussian envelope is quadratic in the bin
            // index. Its adjacent-bin ratio therefore changes geometrically.
            const step = 1 / centerBin, ratioStep = Math.exp(-36 * step * step);
            const correctionStep = Math.exp(-36 * step), norm = -Math.expm1(-36);
            for (let start = 0; start < count; start += 64) {
                const ratio = (first + start) / centerBin, delta = ratio - 1;
                let envelope = Math.exp(-18 * delta * delta);
                let adjacent = Math.exp(-18 * step * (2 * delta + step));
                let correction = Math.exp(-36 * ratio);
                const end = Math.min(start + 64, count);
                // Refresh each recurrence from the closed form to bound accumulated error.
                for (let i = start; i < end; i++) {
                    weights[i] = envelope * (1 - correction) / norm;
                    envelope *= adjacent;
                    adjacent *= ratioStep;
                    correction *= correctionStep;
                }
            }
        }

        function liveBank(key) {
            const bank = liveBanks.get(key) ?? new Map();
            liveBanks.delete(key);
            liveBanks.set(key, bank);
            while (liveBanks.size > 2) liveBanks.delete(liveBanks.keys().next().value);
            return bank;
        }

        function buildLiveKernel(size, centerBin, radius) {
            // Use the same discrete transfer function as the full-window FFT.
            // Its real spectrum gives conjugate-symmetric time coefficients.
            const responseGrid = new Float64Array(size);
            const profile = bases.morlet;
            const first = Math.max(1, Math.floor(centerBin * profile.lowRatio) - 1);
            let last = Math.min(size / 2, Math.ceil(centerBin * profile.highRatio) + 1);
            let start = first;
            while (start <= last && response('morlet', start / centerBin) < cutoff) start++;
            while (last >= start && response('morlet', last / centerBin) < cutoff) last--;
            const count = last - start + 1;
            const values = responseGrid.subarray(start, last + 1);
            if (count >= 16384) fillMorletWeights(values, start, count, centerBin);
            else for (let i = 0; i < count; i++) values[i] = response('morlet', (start + i) / centerBin);
            for (let i = start; i <= last && i < size / 2; i++) responseGrid[i] *= 2;
            const { signalRe, signalIm } = positiveSpectrum(responseGrid);
            const half = size / 2;
            // The L1 norm of all dropped taps bounds the complex error per
            // cell, multiplied by the maximum absolute input sample.
            let tail = Math.abs(signalRe[half]) / size;
            for (let i = radius + 1; i < half; i++) {
                tail += 2 * Math.hypot(signalRe[i], signalIm[i]) / size;
                if (tail > maxKernelTail) return null;
            }
            const real = new Float64Array(2 * radius + 1), imag = new Float64Array(real.length);
            for (let i = 0; i < real.length; i++) {
                const lag = radius - i, index = Math.abs(lag);
                real[i] = signalRe[index] / size;
                imag[i] = -Math.sign(lag) * signalIm[index] / size;
            }
            return { real, imag, radius, tail, tiles: new Map() };
        }

        function liveTile(kernel, sample, hop, columns) {
            const position = Math.floor(sample / hop), index = position % liveTileColumns;
            const key = sample - index * hop;
            let tile = kernel.tiles.get(key);
            if (!tile) {
                tile = { known: new Uint8Array(liveTileColumns),
                    real: new Float64Array(liveTileColumns), imag: new Float64Array(liveTileColumns) };
            } else kernel.tiles.delete(key);
            kernel.tiles.set(key, tile);
            const limit = 2 * Math.ceil(columns / liveTileColumns) + 4;
            for (; kernel.tiles.size > limit;) kernel.tiles.delete(kernel.tiles.keys().next().value);
            return { tile, index };
        }

        // All three responses cross the existing cutoff once on each side of their peak.
        // Pad the inferred bin bounds and test the two endpoints with the original formula.
        const cutoff = 1e-12;
        for (const [basis, profile] of Object.entries(bases)) {
            for (const rising of [true, false]) {
                let low = rising ? 0 : 1, high = rising ? 1 : 6;
                for (let k = 0; k < 54; k++) {
                    const mid = (low + high) / 2;
                    if ((response(basis, mid) < cutoff) === rising) low = mid;
                    else high = mid;
                }
                if (rising) profile.lowRatio = low;
                else profile.highRatio = high;
            }
        }
        Object.assign(bases, additionalFamilies());

        function discardOldestBank() {
            const oldest = banks.keys().next().value;
            weightBytes -= banks.get(oldest).bytes;
            banks.delete(oldest);
        }

        function filterWeights(run, basis, profile, centerBin) {
            const key = run.bankKey;
            let bank = banks.get(key);
            if (!bank) {
                if (banks.size >= 8) discardOldestBank();
                bank = { entries: new Map(), bytes: 0 };
            } else banks.delete(key);
            banks.set(key, bank);
            const cached = bank.entries.get(centerBin);
            if (cached) return cached;
            // An asymmetric or odd real mother can have a complex Fourier response.
            // Its interior zeros do not bound the filter: higher side lobes may still contribute.
            const components = profile.weight ? 2 : 1;
            let first = Math.max(1, Math.floor(centerBin * (profile.minRatio ?? profile.lowRatio)) - 1);
            let last = Math.min(run.size / 2, Math.ceil(centerBin * (profile.maxRatio ?? profile.highRatio)) + 1);
            if (!profile.weight) {
                last = Math.min(last, Math.ceil(centerBin * 6));
                while (first <= last && response(basis, first / centerBin) < cutoff) first++;
                while (last >= first && response(basis, last / centerBin) < cutoff) last--;
            }
            const count = Math.max(0, last - first + 1), length = count * components, bytes = length * 8 + 192;
            const weightBudget = cacheBudget - planBytes;
            // If a single grid exceeds the allowance, keep its resident kernels through the
            // next pass; allocating and evicting every scale would provide no reuse.
            while (banks.size > 1 && bank.bytes + bytes <= weightBudget && weightBytes + bytes > weightBudget)
                discardOldestBank();
            const retain = weightBytes + bytes <= weightBudget;
            if (!retain && (!run.scratch || run.scratch.length < length)) run.scratch = new Float64Array(pow2(length));
            const weights = retain ? new Float64Array(length) : run.scratch;
            if (profile.weight) {
                const pair = new Float64Array(2);
                for (let i = 0; i < count; i++) {
                    profile.weight((first + i) / centerBin, pair);
                    weights[2 * i] = pair[0];
                    weights[2 * i + 1] = pair[1];
                }
            } else if (basis === 'morlet' && count >= 16384) {
                fillMorletWeights(weights, first, count, centerBin);
            } else {
                for (let i = 0; i < count; i++) weights[i] = response(basis, (first + i) / centerBin);
            }
            const kernel = { first, last, weights };
            if (retain) {
                bank.entries.set(centerBin, kernel); bank.bytes += bytes; weightBytes += bytes;
            }
            return kernel;
        }

        function waveletMaxFrequencyRows(count) {
            return Number.isSafeInteger(count) && count >= 2 ? pow2(Math.min(maxWindowPoints, count)) / 2 + 1 : 0;
        }
        function largestTimeStride(count) {
            return 2 ** Math.floor(Math.log2(Math.max(1, Math.min(count, maxWindowPoints) - 1)));
        }
        function waveletTimeStrides(count) {
            const strides = [];
            for (let stride = largestTimeStride(count); stride >= 1; stride /= 2) strides.push(stride);
            return strides;
        }

        function waveletColumnSample(result, column) {
            return result.positions ? result.positions[column] : result.first + column * result.hop;
        }

        function inverseOutputStages(size, centers) {
            // In a radix-2 stage of width 2h, output i needs the butterfly at (i mod h).
            // All earlier blocks need the same set of residues. Once dense, they stay dense.
            let needed = centers, stages = null;
            const seen = new Uint8Array(size / 2);
            for (let half = size / 2; half >= 8; half /= 2) {
                seen.fill(0, 0, half);
                let count = 0;
                for (const center of needed) {
                    const j = center & (half - 1);
                    if (!seen[j]) { seen[j] = 1; count++; }
                }
                if (count * 2 >= half) break;
                needed = new Uint32Array(count);
                for (let j = 0, k = 0; j < half; j++) if (seen[j]) needed[k++] = j;
                stages ??= [];
                stages[Math.log2(half)] = needed;
            }
            return stages;
        }

        function countTimeGrid(length, requested, first, last) {
            const fullColumns = Math.min(length, requested);
            if (fullColumns < 2) {
                const center = Math.max(0, Math.round((length - 1) / 2));
                return { first: center, columns: fullColumns, fullColumns, hop: Math.max(1, length),
                    positions: fullColumns ? Int32Array.of(center) : new Int32Array(0) };
            }
            const intervals = fullColumns - 1, span = length - 1;
            const sample = column => Math.round(column * span / intervals);
            // Include the nearest center outside each edge when the requested range cuts between columns.
            let start = Math.floor(first * intervals / span), end = Math.ceil(last * intervals / span);
            if (start < intervals && sample(start + 1) <= first) start++;
            if (end > 0 && sample(end - 1) >= last) end--;
            const columns = end - start + 1;
            const positions = new Int32Array(columns);
            for (let i = 0; i < columns; i++) positions[i] = sample(start + i);
            return { first: positions[0], columns, fullColumns, hop: span / intervals, positions };
        }

        function frequencyCenters(rows, low, high, scale) {
            const octaves = Math.log2(high / low);
            return row => {
                if (row === 0) return low;
                if (row === rows - 1) return high;
                const fraction = row / (rows - 1);
                return scale === 'linear' ? low + fraction * (high - low) : low * 2 ** (fraction * octaves);
            };
        }

        function waveletResolutionGrid({ rate, basis, visibleLength, first = 0, last = visibleLength - 1,
            frequencyRows = 0, frequencyScale = 'log', frequencyBand, timeColumns = 0, timeStride = 0,
            minimumHop = 1, columnLimit = 768 }) {
            const profile = bases[basis];
            if (!profile || !Number.isFinite(rate) || rate <= 0 || !Number.isSafeInteger(visibleLength) ||
                visibleLength < 0 || visibleLength > maxWindowPoints) throw new RangeError('小波分析参数无效');
            if (!Number.isInteger(frequencyRows) || frequencyRows === 1 || frequencyRows < 0 ||
                frequencyRows > waveletMaxFrequencyRows(maxWindowPoints)) throw new RangeError('小波频率行数无效');
            if (frequencyScale !== 'linear' && frequencyScale !== 'log') throw new RangeError('小波纵轴刻度无效');
            if (frequencyBand != null && (!Array.isArray(frequencyBand) || frequencyBand.length !== 2 ||
                !Number.isFinite(frequencyBand[0]) || !Number.isFinite(frequencyBand[1]) ||
                frequencyBand[0] < 0 || frequencyBand[1] <= frequencyBand[0]))
                throw new RangeError('小波频率范围无效');
            if (!Number.isInteger(timeStride) || timeStride < 0 || timeStride > largestTimeStride(maxWindowPoints)) {
                throw new RangeError('小波时间步长无效');
            }
            if (!Number.isInteger(timeColumns) || timeColumns < 0 || timeColumns > maxWindowPoints) {
                throw new RangeError('小波时间列数无效');
            }
            const nyquist = rate / 2, lowerLimit = minimumCycles * profile.support * rate / visibleLength;
            const upperLimit = nyquist - rate / visibleLength;
            const octaves = Math.log2(upperLimit / lowerLimit);
            let rows = 0;
            if (visibleLength >= 16 && octaves > 0) {
                const automaticScales = Math.min(96, Math.max(2, Math.ceil(octaves * (7 + Math.log2(visibleLength) / 2))));
                rows = Math.min(waveletMaxFrequencyRows(visibleLength), frequencyRows || automaticScales);
            }
            let frequencyAt = frequencyCenters(rows, lowerLimit, upperLimit, frequencyScale);
            let effectiveBand = null;
            if (frequencyBand != null && rows) {
                const low = Math.max(lowerLimit, frequencyBand[0]), high = Math.min(upperLimit, frequencyBand[1]);
                if (high <= low) rows = 0;
                else {
                    effectiveBand = [low, high];
                    if (frequencyRows) frequencyAt = frequencyCenters(rows, low, high, frequencyScale);
                    else if (low > lowerLimit || high < upperLimit) {
                        const original = frequencyAt;
                        // Include a grid center used as a boundary despite last-bit differences between engines.
                        const lowTolerance = 4 * Number.EPSILON * low, highTolerance = 4 * Number.EPSILON * high;
                        let begin = 0, end = rows;
                        while (begin < end && original(begin) < low - lowTolerance) begin++;
                        while (end > begin && original(end - 1) > high + highTolerance) end--;
                        rows = Math.max(2, end - begin);
                        frequencyAt = end - begin < 2
                            ? frequencyCenters(rows, low, high, frequencyScale)
                            : row => Math.max(low, Math.min(high, original(row + begin)));
                    }
                }
            }
            const minHz = rows ? frequencyAt(0) : lowerLimit;
            const maxHz = rows ? frequencyAt(rows - 1) : upperLimit;
            const supportSamples = rows ? waveletSupportSamples(basis, minHz, rate) : 0;
            first = Math.max(0, Math.min(visibleLength - 1, Math.floor(first)));
            last = Math.max(first, Math.min(visibleLength - 1, Math.ceil(last)));
            const hop = timeStride ? Math.min(timeStride, largestTimeStride(visibleLength))
                : pow2(Math.max(minimumHop, (last - first + 1) / Math.max(32, Math.min(1024, columnLimit))));
            const start = Math.floor(first / hop) * hop;
            const time = timeColumns ? countTimeGrid(visibleLength, timeColumns, first, last) : {
                first: start, hop, columns: visibleLength ? Math.floor((last - start) / hop) + 1 : 0,
                fullColumns: Math.ceil(visibleLength / hop), positions: null
            };
            const columns = time.columns;
            const blockWidth = rows * columns > 1024 * 1024 ? 128 : 0;
            const blocksPerRow = blockWidth ? Math.ceil(columns / blockWidth) : 0;
            const bytes = rows * (columns * (profile.complex ? 17 : 10) + blocksPerRow * 16) + (time.positions?.byteLength ?? 0);
            return { ...time, rows, bytes, blockWidth, blocksPerRow, frequencyScale, nyquist, minHz, maxHz, octaves: Math.log2(maxHz / minHz),
                frequencyAt, supportSamples, ...(frequencyBand != null && { frequencyBand: effectiveBand }) };
        }

        function finiteWaveletRuns(values, cuts) {
            const boundaries = new Set(cuts), runs = [];
            let start = 0;
            for (let i = 0; i <= values.length; i++) {
                const valid = i < values.length && Number.isFinite(values[i]);
                if (valid && !boundaries.has(i)) continue;
                if (i > start) runs.push({ start, end: i });
                start = i + Number(!valid);
            }
            return runs;
        }

        function createWaveletProcessor({ values, rate, basis, cuts = [], removeDc = false, edgeExtension = 'mirror', liveBlocks,
            visibleStart = 0, visibleLength = values.length, ...resolution }, range = {}, initialInverse) {
            const profile = bases[basis];
            if (!['mirror', 'zero', 'hold'].includes(edgeExtension)) throw new RangeError('小波时域延拓策略无效');
            if (!(values instanceof Float64Array) || values.length > maxWindowPoints + 2 * waveletContextSamples(maxWindowPoints) ||
                !Number.isSafeInteger(visibleStart) || !Number.isSafeInteger(visibleLength) || visibleStart < 0 ||
                visibleStart + visibleLength > values.length) throw new RangeError('小波分析参数无效');
            const grid = waveletResolutionGrid({ ...resolution, rate, basis, visibleLength });
            const { first, columns, fullColumns, hop, positions, rows: fullRows, bytes, blockWidth, blocksPerRow,
                nyquist, frequencyAt, supportSamples: windowRadius } = grid;
            if (bytes > maxWaveletGridBytes) throw new RangeError('小波系数网格超过 384 MiB，请缩小时间范围或降低分辨率');
            const { rowStart = 0, rowEnd = fullRows } = range;
            if (!Number.isInteger(rowStart) || !Number.isInteger(rowEnd) || rowStart < 0 || rowEnd > fullRows ||
                rowEnd < rowStart) throw new RangeError('小波频率行范围无效');
            const rows = rowEnd - rowStart;
            const frequencies = Float64Array.from({ length: rows }, (_, i) => frequencyAt(rowStart + i));
            const radii = Array.from(frequencies, hz => waveletSupportSamples(basis, hz, rate));
            const firstCenter = visibleStart + first;
            // A radix-2 FFT can fold only by the power of two that divides the requested stride.
            // Every requested output center also belongs to this finer folded grid.
            const foldHop = Number.isInteger(hop) && fullColumns > 1 ? hop & -hop : 1;
            const centerAt = column => visibleStart + waveletColumnSample(grid, column);
            function columnAtOrAfter(sample) {
                if (!positions) return Math.max(0, Math.min(columns, Math.ceil((sample - firstCenter) / hop)));
                let lo = 0, hi = columns;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (centerAt(mid) < sample) lo = mid + 1;
                    else hi = mid;
                }
                return lo;
            }
            const runs = rows ? finiteWaveletRuns(values, cuts).flatMap(({ start, end }) => {
                const from = columnAtOrAfter(start), until = columnAtOrAfter(end);
                if (from >= until || end - start < 2) return [];
                return [{ start, end, from, until }];
            }) : [];
            const visibleRuns = runs.map(({ start, end, from, until }) => ({
                start: Math.max(0, start - visibleStart), end: Math.min(visibleLength, end - visibleStart), from, until
            }));
            const output = { first, hop, columns, fullColumns, positions, rowStart, fullRows, frequencies, frequencyScale: grid.frequencyScale,
                ...(grid.frequencyBand !== undefined && { frequencyBand: grid.frequencyBand }),
                highBandStart: highBandStart(basis, nyquist), runs: visibleRuns,
                magnitude: range.residentOnly ? null : new Float64Array(rows * columns).fill(NaN),
                phase: profile.complex && !range.residentOnly ? new Float64Array(rows * columns).fill(NaN) : null,
                sign: profile.complex ? null : new Int8Array(rows * columns),
                reference: new Uint8Array(rows * columns), peak: 0, minMagnitude: Infinity, blockWidth,
                blockMin: blockWidth ? new Float64Array(rows * blocksPerRow).fill(Infinity) : null,
                blockMax: blockWidth ? new Float64Array(rows * blocksPerRow).fill(-Infinity) : null };
            let bank, warmRow = -1;
            const live = liveBlocks && basis === 'morlet' && !removeDc && !positions && !cuts.length &&
                !rowStart && rows === fullRows && rows <= 128 && foldHop >= 64 && columns <= 1024 &&
                runs.length === 1 && runs[0].start === 0 && runs[0].end === values.length &&
                Number.isSafeInteger(liveBlocks.first) && liveBlocks.first >= 0;
            const kernelRadius = row => Math.ceil(10 * rate / frequencies[row]);
            const eligible = row => frequencies[row] <= rate * .22 &&
                kernelRadius(row) <= Math.min(4096, 8 * hop);
            // Estimate DC from the analysis window only. Keeping the mean relative to its
            // first finite sample preserves small variations on a large sensor offset.
            let dcReference = 0, meanDelta = 0;
            if (removeDc) {
                let count = 0;
                for (let i = visibleStart; i < visibleStart + visibleLength; i++) {
                    const value = values[i];
                    if (!Number.isFinite(value)) continue;
                    if (!count) dcReference = value;
                    count++;
                    meanDelta += (value - dcReference - meanDelta) / count;
                }
            }
            let index = 0, row = 0, active = null, inverse = initialInverse;
            function prepareRun(run, forwardOnly = false) {
                const { start, end, from, until } = run;
                const length = end - start, radius = windowRadius;
                // Extend only the support missing after consuming real context. Each
                // side uses at most one run length minus one, including at hard cuts.
                // Manual column counts select from one full-window transform, including after a crop.
                const firstSample = positions ? Math.max(start, visibleStart) : centerAt(from);
                const lastSample = positions ? Math.min(end - 1, visibleStart + visibleLength - 1) : centerAt(until - 1);
                const left = Math.min(length - 1, Math.max(0, radius - (firstSample - start)));
                const right = Math.min(length - 1, Math.max(0, radius - (end - 1 - lastSample)));
                const alignment = ((start - firstCenter - left) % foldHop + foldHop) % foldHop;
                const offset = alignment + left, size = pow2(Math.max(foldHop, 2 * (offset + length + right)));
                let signalRe = new Float64Array(size), signalIm;
                signalRe.set(values.subarray(start, end), offset);
                if (removeDc) {
                    for (let i = offset; i < offset + length; i++) signalRe[i] = signalRe[i] - dcReference - meanDelta;
                }
                if (edgeExtension === 'mirror') {
                    for (let i = 1; i <= left; i++) signalRe[offset - i] = signalRe[offset + i];
                    for (let i = 1; i <= right; i++) signalRe[offset + length - 1 + i] = signalRe[offset + length - 1 - i];
                } else if (edgeExtension === 'hold') {
                    const stop = offset + length;
                    signalRe.fill(signalRe[offset], offset - left, offset);
                    signalRe.fill(signalRe[stop - 1], stop, stop + right);
                }
                const outSize = size / foldHop;
                // A long irregular grid cannot fold, but its few selected centers
                // still benefit from pruning. Reuse one bounded, uncached plan for this run.
                const temporary = !forwardOnly && positions && foldHop === 1 && size <= maxWaveletTemporaryFftSize &&
                    until - from <= size / 16;
                let forwardPlan;
                if (foldHop > 1 && size >= packedWaveletMinimumFftSize) {
                    ({ signalRe, signalIm } = positiveSpectrum(signalRe));
                } else {
                    signalIm = new Float64Array(size);
                    forwardPlan = fftPlan(size, temporary);
                    fft(signalRe, signalIm, forwardPlan);
                }
                if (forwardOnly) return { ...run, offset, left, right, size, signalRe, signalIm };
                if (live && size >= packedWaveletMinimumFftSize) {
                    bank = liveBank([liveBlocks.key, size, visibleLength, rate, rows, hop, grid.frequencyScale,
                        resolution.frequencyRows, resolution.frequencyBand].join('/'));
                    for (let i = rows - 1; i >= 0; i--) {
                        if (eligible(i) && !bank.has(i)) { warmRow = i; break; }
                    }
                    output.incremental = { reused: 0, calculated: 0, rows: 0, maxKernelTail: 0 };
                }
                const inversePlan = inverse ? null : outSize === size ? forwardPlan : fftPlan(outSize);
                const centers = new Uint32Array(until - from);
                for (let col = from; col < until; col++) centers[col - from] = (offset + centerAt(col) - start) / foldHop;
                return { ...run, offset, left, right, size, signalRe, signalIm,
                    bankKey: [basis, grid.frequencyScale, visibleLength, fullRows, size].join('/'), inversePlan,
                    reorderedPlan: inversePlan ? { ...inversePlan, reordered: true } : null,
                    centers, stages: inversePlan ? inverseOutputStages(outSize, centers) : null,
                    rowRe: new Float64Array(outSize), rowIm: new Float64Array(outSize) };
            }
            function fillLiveRow(run, kernel, from, until) {
                const { start, end, left, right, rowRe, rowIm, centers } = run;
                const { real, imag, radius } = kernel;
                const stats = output.incremental;
                stats.rows++;
                stats.maxKernelTail = Math.max(stats.maxKernelTail, kernel.tail);
                for (let col = from; col < until; col++) {
                    const center = centerAt(col), target = centers[col - run.from];
                    const begin = center - radius;
                    const observed = begin >= start && center + radius < end;
                    const cached = observed ? liveTile(kernel, liveBlocks.first + center, hop, fullColumns) : null;
                    if (cached?.tile.known[cached.index]) {
                        rowRe[target] = cached.tile.real[cached.index];
                        rowIm[target] = cached.tile.imag[cached.index];
                        stats.reused++;
                        continue;
                    }
                    let re = 0, im = 0;
                    if (observed) {
                        for (let j = 0; j < real.length; j++) {
                            const value = values[begin + j];
                            re += value * real[j]; im += value * imag[j];
                        }
                        cached.tile.known[cached.index] = 1;
                        cached.tile.real[cached.index] = re;
                        cached.tile.imag[cached.index] = -im;
                    } else {
                        for (let j = 0; j < real.length; j++) {
                            let source = begin + j;
                            if (source < start || source >= end) {
                                if (edgeExtension === 'zero' || source < start - left || source >= end + right) continue;
                                source = edgeExtension === 'mirror'
                                    ? source < start ? 2 * start - source : 2 * (end - 1) - source
                                    : Math.max(start, Math.min(end - 1, source));
                            }
                            const value = values[source];
                            re += value * real[j]; im += value * imag[j];
                        }
                    }
                    rowRe[target] = re;
                    rowIm[target] = -im;
                    stats.calculated++;
                }
            }

            function computeRow(run) {
                const { start, end, offset, left, right, size, rowRe, rowIm } = run;
                const radius = radii[row], hz = frequencies[row];
                const from = Math.max(run.from, columnAtOrAfter(start - left + radius));
                const until = Math.min(run.until, columnAtOrAfter(end + right - radius));
                if (from >= until) return 1;
                const complex = profile.complex;
                const centerBin = hz * size / rate;
                if (row === warmRow) bank.set(row, buildLiveKernel(size, centerBin, kernelRadius(row)));
                const kernel = bank?.get(row);
                if (kernel) fillLiveRow(run, kernel, from, until);
                else fillFourierRow(run, centerBin);
                const width = blockWidth || columns, gain = kernel ? 1 : 1 / size;
                const firstInterior = (offset + radius) / foldHop, lastInterior = (offset + end - start - 1 - radius) / foldHop;
                for (let column = from; column < until;) {
                    const block = Math.floor(column / width), limit = Math.min(until, (block + 1) * width);
                    let low = Infinity, high = -Infinity;
                    for (; column < limit; column++) {
                        const i = run.centers[column - run.from], index = row * columns + column;
                        const re = rowRe[i], im = -rowIm[i];
                        // Squaring ordinary sensor values stays in the normal Float64
                        // range. Use scaled hypot for extreme exponents to retain accuracy.
                        let modulus = Math.abs(re);
                        if (complex) {
                            const square = re * re + im * im;
                            modulus = square >= 2.2250738585072014e-308 && square < Infinity
                                ? Math.sqrt(square) : Math.hypot(re, im);
                        }
                        const magnitude = modulus * gain;
                        if (!Number.isFinite(magnitude)) continue;
                        output.magnitude[index] = magnitude;
                        if (!complex) output.sign[index] = Math.sign(re);
                        output.reference[index] = Number(i < firstInterior || i > lastInterior);
                        if (magnitude > high) high = magnitude;
                        if (magnitude < low) low = magnitude;
                        if (complex && magnitude > 0) output.phase[index] = Math.atan2(im, re);
                    }
                    if (high > output.peak) output.peak = high;
                    if (low < output.minMagnitude) output.minMagnitude = low;
                    if (blockWidth) {
                        const index = row * blocksPerRow + block;
                        if (low < output.blockMin[index]) output.blockMin[index] = low;
                        if (high > output.blockMax[index]) output.blockMax[index] = high;
                    }
                }
                return size;
            }

            function fillFourierRow(run, centerBin) {
                const { size, signalRe, signalIm, rowRe, rowIm } = run;
                const outSize = rowRe.length, complex = profile.complex;
                const { first, last, weights } = filterWeights(run, basis, profile, centerBin);
                const mask = outSize - 1, endBin = Math.min(last, size / 2 - 1);
                // Sparse analytic filters can place their bins directly in FFT order,
                // avoiding a permutation of the much larger zero-padded row.
                const repeat = complex && last > 0 && last < outSize / 2 ? outSize / pow2(last + 1) : 1;
                const reordered = !inverse && repeat > 1 && run.reorderedPlan;
                if (reordered) {
                    // All other slots are overwritten when each seed is expanded in the FFT.
                    for (let i = 0; i < outSize; i += repeat) rowRe[i] = rowIm[i] = 0;
                } else {
                    rowRe.fill(0); rowIm.fill(0);
                }
                if (profile.weight) {
                    // Multiply the positive spectrum by the conjugated mother, then build the
                    // conjugated spectrum used by the forward-FFT implementation of the inverse.
                    const reverse = reordered?.reverse;
                    for (let bin = first; bin <= endBin; bin++) {
                        const j = 2 * (bin - first), wr = weights[j], wi = weights[j + 1];
                        const real = signalRe[bin] * wr - signalIm[bin] * wi;
                        const imag = signalRe[bin] * wi + signalIm[bin] * wr;
                        const index = reverse ? reverse[bin] : bin & mask;
                        if (complex) {
                            rowRe[index] += 2 * real; rowIm[index] -= 2 * imag;
                        } else {
                            const opposite = -bin & mask;
                            rowRe[index] += real; rowRe[opposite] += real;
                            rowIm[index] -= imag; rowIm[opposite] += imag;
                        }
                    }
                } else if (reordered) {
                    const reverse = reordered.reverse;
                    for (let bin = first; bin <= endBin; bin++) {
                        const weight = weights[bin - first], index = reverse[bin];
                        rowRe[index] += 2 * weight * signalRe[bin];
                        rowIm[index] -= 2 * weight * signalIm[bin];
                    }
                } else if (complex) {
                    for (let bin = first; bin <= endBin; bin++) {
                        const weight = weights[bin - first], index = bin & mask;
                        rowRe[index] += 2 * weight * signalRe[bin];
                        rowIm[index] -= 2 * weight * signalIm[bin];
                    }
                } else {
                    for (let bin = first; bin <= endBin; bin++) {
                        const weight = weights[bin - first], index = bin & mask, opposite = -bin & mask;
                        const real = weight * signalRe[bin], imag = weight * signalIm[bin];
                        rowRe[index] += real; rowRe[opposite] += real;
                        rowIm[index] -= imag; rowIm[opposite] += imag;
                    }
                }
                // The Nyquist input bin is its own conjugate and contributes once.
                if (last === size / 2 && first <= last) {
                    const j = (last - first) * (profile.weight ? 2 : 1);
                    rowRe[last & mask] += weights[j] * signalRe[last];
                    if (profile.weight && complex) rowIm[last & mask] -= weights[j + 1] * signalRe[last];
                }
                // A positive-frequency prefix leaves only the first input in each
                // initial bit-reversed group. Its early butterflies simply repeat it.
                if (inverse) {
                    if (inverse(rowRe, rowIm, run.centers) === false) {
                        run.inversePlan ??= fftPlan(outSize);
                        fft(rowRe, rowIm, run.inversePlan);
                    }
                } else fft(rowRe, rowIm, reordered || run.inversePlan, run.stages, reordered ? repeat : 1);
            }
            return {
                // The dense GPU inverse shares the CPU window, padding, input FFT
                // and row validity rules. Unsupported windows keep the CPU path.
                denseInput() {
                    if (runs.length !== 1 || runs[0].start !== 0 || runs[0].end !== values.length ||
                        hop !== 1 || columns !== visibleLength || basis !== 'morlet') return null;
                    const run = prepareRun(runs[0], true);
                    return { run, radii, visibleStart, rate, output };
                },
                step(budget, transform = inverse) {
                    inverse = transform;
                    let remaining = Math.max(1, budget);
                    while (index < runs.length && remaining > 0) {
                        active ??= prepareRun(runs[index]);
                        remaining -= computeRow(active);
                        if (++row === rows) { row = 0; index++; active = null; }
                    }
                    return index === runs.length;
                },
                result() { return output; }
            };
        }
        return { createWaveletProcessor, waveletContextSamples, waveletSupportSamples, maxWaveletWindowPoints: maxWindowPoints,
            waveletResolutionGrid, waveletColumnSample, waveletMaxFrequencyRows, waveletTimeStrides, waveletHighBandStart: highBandStart,
            maxWaveletGridBytes, maxWaveletTemporaryFftSize,
            waveletSupportsPhase: basis => bases[basis]?.complex === true };
    }

    const api = { ...createWaveletFactory(fftInPlace, nextPow2, createAdditionalWaveletFamilies, maxPoints),
        createWaveletSource: () => '(' + createWaveletFactory.toString() + ')(fftInPlace, nextPow2, ' +
            createAdditionalWaveletFamilies.toString() + ', ' + maxPoints + ').createWaveletProcessor' };
    Object.assign(S, api);
    if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
