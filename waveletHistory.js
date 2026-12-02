/** Fixed sample-grid tiles for rolling continuous-wavelet displays. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const { waveletResolutionGrid, waveletSupportsPhase, maxWaveletGridBytes } =
        typeof module !== 'undefined' ? require('./wavelet') : S;

    function planWaveletTiles(gridOptions, displayPoints, first, end, retained) {
        if (!Number.isSafeInteger(displayPoints) || displayPoints < 1 ||
            !Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(end) || end < first)
            throw new RangeError('小波历史样点范围无效');
        const { visibleLength, timeColumns = 0, timeStride = 0, basis } = gridOptions;
        const grid = waveletResolutionGrid({ ...gridOptions, first: 0, last: 0 });
        const analytic = waveletSupportsPhase(basis);
        const hop = timeColumns ? Math.ceil(displayPoints / Math.min(visibleLength || 1, timeColumns))
            : timeStride || 2 ** Math.ceil(Math.log2(Math.max(1, displayPoints / 768)));
        const half = (hop - 1) / 2;
        const firstCenter = retained ? Math.max(retained[0], first - half) : first;
        const endCenter = retained ? Math.min(retained[1], end + half) : end;
        const columnFirst = Math.ceil(firstCenter / hop) * hop;
        const columns = grid.rows && end > first ? Math.max(0, Math.ceil((endCenter - columnFirst) / hop)) : 0;
        if (!columns) return { grid, first, end, hop, columnFirst, columns, analytic, tiles: [], bytes: 0 };

        // The displayed reference radius is a cutoff, while the low-frequency tail extends further.
        const radius = Math.min(Math.floor((visibleLength - 1) / 2), Math.ceil(grid.supportSamples * 2.2));
        const alignedLeft = Math.ceil(radius / hop) * hop;
        const regularColumns = Math.max(0, Math.floor((visibleLength - radius - 1 - alignedLeft) / hop) + 1);
        // A stride larger than the input window still permits one centered coefficient.
        const left = regularColumns ? alignedLeft : Math.round((visibleLength - 1) / 2);
        const tileColumns = regularColumns || 1, tileWidth = hop * tileColumns;
        const begin = Math.floor(columnFirst / tileWidth);
        const last = Math.floor((columnFirst + (columns - 1) * hop) / tileWidth);
        const tileCount = last - begin + 1;
        const bytes = grid.rows * (8 + columns * (analytic ? 17 : 10)) + tileCount * 192;
        if (bytes > maxWaveletGridBytes)
            throw new RangeError('小波历史网格超过 384 MiB，请缩小时间范围或降低分辨率');
        const task = { first: left, last: left + (tileColumns - 1) * hop,
            timeStride: regularColumns ? hop : 0, timeColumns: regularColumns ? 0 : 1 };
        const tiles = Array.from({ length: tileCount }, (_, offset) => {
            const index = begin + offset, center = index * tileWidth, inputFirst = center - left;
            return { index, inputFirst, inputEnd: inputFirst + visibleLength,
                first: center, last: center + (tileColumns - 1) * hop, task };
        });
        return { grid, first, end, hop, columnFirst, columns, analytic, tiles, bytes };
    }

    function assembleWaveletTiles(plan, tiles) {
        const { grid, first, end, hop, columnFirst, columns, analytic } = plan;
        if (!tiles.size || !columns) return null;
        const locations = [];
        const frequencies = Float64Array.from({ length: grid.rows }, (_, i) => grid.frequencyAt(i));
        for (const planned of plan.tiles) {
            const stored = tiles.get(planned.index);
            if (!stored) continue;
            const tile = stored.tile ?? planned, part = stored.result ?? stored;
            if (!part.columns || part.frequencies?.length !== grid.rows ||
                part.magnitude?.length !== grid.rows * part.columns || (part.columns > 1 && part.hop !== hop) ||
                part.frequencies.some((hz, row) => !Number.isFinite(hz) ||
                    Math.abs(hz - frequencies[row]) > 8 * Number.EPSILON * frequencies[row])) continue;
            const center = tile.inputFirst + part.first;
            const offset = (center - columnFirst) / hop;
            if (!Number.isSafeInteger(offset)) continue;
            const from = Math.max(0, -offset, Math.ceil((tile.first - center) / hop));
            const until = Math.min(part.columns, columns - offset, Math.floor((tile.last - center) / hop) + 1);
            if (from < until) locations.push({ tile, part, offset, from, until });
        }
        if (!locations.length) return null;

        const cells = grid.rows * columns, runs = [];
        const magnitude = new Float64Array(cells).fill(NaN);
        const phase = analytic ? new Float64Array(cells).fill(NaN) : null;
        const sign = analytic ? null : new Int8Array(cells);
        const reference = new Uint8Array(cells);
        let peak = 0, minMagnitude = Infinity, previous;
        for (const { tile, part, offset, from, until } of locations) {
            for (let row = 0; row < grid.rows; row++) {
                const source = row * part.columns, destination = row * columns + offset + from;
                const amplitudes = part.magnitude.subarray(source + from, source + until);
                magnitude.set(amplitudes, destination);
                if (part.phase?.length && phase) phase.set(part.phase.subarray(source + from, source + until), destination);
                if (part.sign?.length && sign) sign.set(part.sign.subarray(source + from, source + until), destination);
                if (part.reference?.length) reference.set(part.reference.subarray(source + from, source + until), destination);
                for (const value of amplitudes) if (Number.isFinite(value)) {
                    peak = Math.max(peak, value);
                    minMagnitude = Math.min(minMagnitude, value);
                }
            }
            for (const run of part.runs ?? []) {
                const left = offset + Math.max(from, run.from), right = offset + Math.min(until, run.until);
                if (left >= right) continue;
                const observedStart = tile.inputFirst + run.start, observedEnd = tile.inputFirst + run.end;
                // Centers paint their half-step cells, clipped to the actual run and viewport.
                const start = Math.max(first, observedStart, columnFirst + (left - .5) * hop + .5);
                const stop = Math.min(end, observedEnd, columnFirst + (right - .5) * hop + .5);
                if (start >= stop) continue;
                const last = runs.at(-1);
                const adjacent = previous?.index === tile.index - 1 && last.until === left;
                const overlaps = adjacent && last.end === start - first && previous.observedEnd > start && observedStart < start;
                const bridged = adjacent && tile.bridgeBefore === true && previous.inputEnd <= tile.inputFirst &&
                    previous.observedEnd === previous.inputEnd && observedStart === tile.inputFirst;
                if (overlaps || bridged) {
                    // For sparse grids the verified raw interval lets the two cells meet halfway.
                    last.end = stop - first;
                    last.until = right;
                } else runs.push({ start: start - first, end: stop - first, from: left, until: right });
                previous = { index: tile.index, inputEnd: tile.inputEnd, observedEnd };
            }
        }
        const { engine, computeEngine, highBandStart } = locations[0].part;
        return { first: columnFirst - first, hop, columns, fullColumns: columns, rowStart: 0, fullRows: grid.rows,
            positions: null, frequencyScale: grid.frequencyScale, frequencyBand: grid.frequencyBand, frequencies,
            engine, computeEngine, highBandStart, runs, magnitude, phase, sign, reference, peak, minMagnitude };
    }

    const api = { planWaveletTiles, assembleWaveletTiles };
    Object.assign(S, api);
    if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
