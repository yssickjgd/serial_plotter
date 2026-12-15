/** Native XY trajectories, sliding histogram counts and their interactive SVG view. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const config = typeof module !== 'undefined' ? require('./analysisSettings').AnalysisSettings : S.AnalysisSettings;
    const waveletExtensionLabels = new Map(config.waveletEdgeExtensions);
    const navigation = typeof module !== 'undefined' ? require('./frameNavigation') : S.FrameNavigation;
    const { pairSpectrum, countSpectrumBlocks } = typeof module !== 'undefined' ? require('./pairSpectrum') : S;
    const wavelet = typeof module !== 'undefined' ? require('./waveletPlot') : S.WaveletPlot;
    const { StftStreamView } = typeof module !== 'undefined' ? require('./spectrogramPlot') : S.SpectrogramPlot;
    const { PlotViewport, PlotScrollbar, panPlotAxis } = typeof module !== 'undefined' ? require('./plotViewport') : S;
    const { nativeChannelEvents, rewindNativeEvents, nativeEventRate, nativeSampleDiscontinuity, frameSampleCuts } =
        typeof module !== 'undefined' ? require('./analysisSamples') : S.AnalysisSamples;
    const NS = 'http://www.w3.org/2000/svg';
    const background = '#131b24', foreground = '#e4edf7', accent = '#92c7ff';
    let nextClip = 0;
    const finite = Number.isFinite;
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
    const eventTime = event => event.traceTime ?? event.timestamp;
    const validChannel = (frames, index) => Number.isInteger(index) && index >= 0 && index < frames.channelCount &&
        (frames.isSignal?.(index) ?? true);
    function boundary(length, before) {
        let lo = 0, hi = length;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (before(mid)) lo = mid + 1; else hi = mid;
        }
        return lo;
    }
    const eventBound = (events, time, inclusive = false) => boundary(events.length,
        i => inclusive ? eventTime(events.at(i)) <= time : eventTime(events.at(i)) < time);
    const { formatDisplayNumber: numberLabel, maxAxisSignificantDigits, readAxisNumberFormat, axisNumberFieldNames,
        formatAxisValue, customAxisNumberFormat, plotSelectionFractions, positiveLogBounds, adaptiveLogScale,
        axisFraction, axisValueAtFraction, layoutAxisTickLabels, layoutTimeAxisTicks, formatPlotAxisCoordinate } =
        typeof module !== 'undefined' ? require('./plotMath') : S;
    const boundLabel = (value, format, digits) => value === Infinity ? '+∞' : value === -Infinity ? '−∞' : formatAxisValue(value, format, digits);
    const labelWidth = text => Array.from(text).reduce((width, c) => width + (c.charCodeAt(0) > 127 ? 12 : 7), 0);

    function tickLabels(values, format, digits = 6) {
        let count = digits, labels = values.map(value => formatAxisValue(value, format, count));
        while (format.mode === 'significant' && !format.significantDigits && count < maxAxisSignificantDigits &&
            new Set(labels).size < values.length) {
            count++;
            labels = values.map(value => formatAxisValue(value, format, count));
        }
        return labels;
    }
    const channelLabel = (frames, index) => index == null ? '未绑定' :
        (frames.names?.[index] || frames.channelNames?.[index] || 'CH' + String(index + 1).padStart(5, '0'));
    const native = (frames, channel) => frames.events instanceof Map && channel < frames.rawChannelCount;
    const sameNativePacket = (frames, pair) => native(frames, pair.x) && native(frames, pair.y) &&
        frames.channelSourceIds?.[pair.x] === frames.channelSourceIds?.[pair.y] &&
        frames.channelPacketGroups?.[pair.x] === frames.channelPacketGroups?.[pair.y];
    function timeBounds(frames, start, end, liveCount) {
        const live = liveCount && frames.liveTimeBounds?.(liveCount);
        if (live) return live;
        if (liveCount && finite(frames.latestNativeTime) && frames.length && frames.sampleRate > 0) {
            const last = Math.max(frames.latestNativeTime, frames.timestampAt(end - 1));
            return { first: Math.max(frames.timestampAt(0), last - (liveCount - 1) * 1000 / frames.sampleRate), last };
        }
        return frames.timeBounds?.(start, end, false) ??
            { first: frames.timestampAt?.(start), last: frames.timestampAt?.(end - 1) };
    }
    function gridRange(frames, start, end, bounds) {
        if (frames.events instanceof Map && finite(bounds.first) && finite(bounds.last)) {
            const indexAt = (time, inclusive) => frames.indexAtTimeBoundary ? frames.indexAtTimeBoundary(time, inclusive) :
                boundary(frames.length, i => inclusive ? frames.timestampAt(i) <= time : frames.timestampAt(i) < time);
            start = Math.max(start, indexAt(bounds.first, false));
            end = Math.min(end, indexAt(bounds.last, true));
        }
        return [Math.min(start, end), end];
    }

    // Within a source, two channels must refer to the very same packet. A batch can
    // have many different packets with one timestamp, and protocol fields may be sparse.
    function compareEvents(x, y) {
        if (x.origin && x.origin === y.origin) return 0;
        if (!x.origin || !y.origin) return eventTime(x) - eventTime(y) || Number(Boolean(x.origin)) - Number(Boolean(y.origin));
        return (x.origin.epoch ?? 0) - (y.origin.epoch ?? 0) ||
            (x.origin.generation ?? 0) - (y.origin.generation ?? 0) ||
            (x.origin.order ?? 0) - (y.origin.order ?? 0) ||
            (x.origin.byteOffset ?? 0) - (y.origin.byteOffset ?? 0) || eventTime(x) - eventTime(y);
    }
    function nativePairs(frames, pair, bounds, emit, limit = Infinity) {
        const xs = nativeChannelEvents(frames, pair.x), ys = nativeChannelEvents(frames, pair.y);
        const endX = bounds.nativeEnds?.[0] ?? eventBound(xs, bounds.last ?? Infinity, true);
        const endY = bounds.nativeEnds?.[1] ?? eventBound(ys, bounds.last ?? Infinity, true);
        let i = eventBound(xs, bounds.first ?? -Infinity), j = eventBound(ys, bounds.first ?? -Infinity);
        if (finite(limit)) {
            i = Math.max(i, rewindNativeEvents(xs, endX, limit));
            j = Math.max(j, rewindNativeEvents(ys, endY, limit));
        }
        const sections = frames.channelSourceIds ? [] : frames.segments ?? [];
        let section = boundary(sections.length, index => sections[index].time <= eventTime(xs.at(i) ?? { timestamp: -Infinity }));
        let previous = null, firstPacket = null, lastPacket = null, count = 0, gap = true;
        while (i < endX && j < endY) {
            const x = xs.at(i), y = ys.at(j), order = compareEvents(x, y);
            if (order) {
                if (order < 0) i++; else j++;
                previous = null; gap = true; continue;
            }
            i++; j++;
            const time = eventTime(x), origin = x.origin;
            while (section < sections.length && sections[section].time <= time) { section++; gap = true; }
            if (!origin || !finite(x.value) || !finite(y.value)) { gap = true; previous = null; continue; }
            if (nativeSampleDiscontinuity(previous?.origin, origin) ||
                previous && xs.denseSampleOrdinals && x.sampleOrdinal !== previous.sampleOrdinal + 1) gap = true;
            emit(x.value, y.value, time, gap, false);
            if (gap) { firstPacket = x; count = 0; }
            firstPacket ??= x; lastPacket = x; count++;
            gap = false; previous = x;
        }
        return nativeEventRate(firstPacket, lastPacket, count);
    }
    function readPairs(frames, pair, start, end, bounds, emit, gridOnly = false, nativeLimit = Infinity) {
        if (![pair.x, pair.y].every(c => validChannel(frames, c))) return;
        if (sameNativePacket(frames, pair)) return nativePairs(frames, pair, bounds, emit, nativeLimit);
        [start, end] = gridRange(frames, start, end, bounds);
        const xs = frames.copyChannel?.(pair.x, start, end), ys = pair.y === pair.x ? xs : frames.copyChannel?.(pair.y, start, end);
        const events = [...new Set([pair.x, pair.y])].filter(c => native(frames, c)).map(channel => {
            const list = nativeChannelEvents(frames, channel);
            const cursor = eventBound(list, frames.timestampAt(start));
            return { list, cursor, previous: cursor ? list.at(cursor - 1) : null, next: list.at(cursor) };
        });
        const sections = gridOnly ? frames.segments : null;
        const cuts = frameSampleCuts(frames, start, end);
        let cut = 0;
        let section = sections ? boundary(sections.length, i => sections[i].first <= frames.head + start) : 0;
        let gap = true, previousTime = NaN;
        for (let index = start; index < end; index++) {
            const x = xs ? xs[index - start] : frames.getValue(pair.x, index);
            const y = ys ? ys[index - start] : frames.getValue(pair.y, index);
            const time = frames.timestampAt?.(index) ?? index;
            if (cuts[cut] === index - start) { cut++; gap = true; }
            let recovered = false;
            for (const lane of events) {
                while (lane.next) {
                    const event = lane.next;
                    if (eventTime(event) > time) break;
                    if (event.origin?.breakBefore || !finite(event.value)) gap = true;
                    lane.previous = event;
                    lane.next = lane.list.at(++lane.cursor);
                }
                const prev = lane.previous;
                if (!prev?.origin || Math.abs(eventTime(prev) - time) > 1e-8) recovered = true;
            }
            if (frames.segments) {
                const step = 1000 / frames.sampleRate;
                if (sections?.[section]?.first === frames.head + index) { section++; gap = true; }
                if (!gridOnly && time - previousTime > 1.5 * step) gap = true;
            }
            if (finite(x) && finite(y)) { emit(x, y, time, gap, recovered); gap = false; }
            else gap = true;
            previousTime = time;
        }
    }

    function rawSpectrumWindow(frames, pair, limit) {
        const grid = frames.active;
        if (!grid || !frames.readLiveSpectrumChannel || !native(frames, pair.x) || !native(frames, pair.y)) return null;
        const clock = [grid.first, grid.time, grid.step].join('|');
        let firstTime = grid.time, lastTime = Infinity;
        for (const channel of [pair.x, pair.y]) {
            const events = nativeChannelEvents(frames, channel);
            firstTime = Math.max(firstTime, eventTime(events.at(0) ?? { timestamp: Infinity }));
            let last = events.length - 1;
            while (last >= 0 && (!events.at(last).origin || !finite(events.at(last).value))) last--;
            lastTime = Math.min(lastTime, last >= 0 ? eventTime(events.at(last)) : -Infinity);
        }
        const empty = { pair, bounds: {}, count: 0, ordinal: -Infinity, clock, rate: 1000 / grid.step };
        if (firstTime > lastTime) return empty;
        const tickTime = tick => grid.time + tick * grid.step;
        let end = Math.round((lastTime - grid.time) / grid.step),
            first = Math.round((firstTime - grid.time) / grid.step);
        if (tickTime(end) > lastTime) end--;
        if (tickTime(first) < firstTime) first++;
        first = Math.max(first, end - limit + 1);
        if (first > end) return empty;
        const count = end - first + 1;
        return { ...empty, count, ordinal: grid.first + end, bounds: { first: tickTime(first), last: tickTime(end) },
            liveGrid: { time: grid.time, step: grid.step, first, count } };
    }

    function readLiveSpectrumPairs(frames, pair, grid, emit) {
        const x = frames.readLiveSpectrumChannel(pair.x, grid), y = frames.readLiveSpectrumChannel(pair.y, grid);
        let gap = true;
        for (let i = 0; i < grid.count; i++) {
            if (!finite(x.values[i]) || !finite(y.values[i])) { gap = true; continue; }
            emit(x.values[i], y.values[i], grid.time + (grid.first + i) * grid.step,
                gap || x.cuts[i] || y.cuts[i], x.recovered[i] || y.recovered[i]);
            gap = false;
        }
    }

    function readSpectrumInput(frames, pair, start, end, bounds, preferredSize, overlap, windowPoints, gridRate, liveGrid) {
        const nativePair = sameNativePacket(frames, pair);
        const size = liveGrid?.count ?? (nativePair ? windowPoints : end - start);
        const xValues = new Float64Array(size), yValues = new Float64Array(size), segments = [];
        const segmentEnds = liveGrid ? [] : null;
        let first = 0, recovered = 0, samples = 0, lastPairedTime;
        const finish = () => {
            if (samples - first >= 2) {
                segments.push({ x: xValues.subarray(first, samples), y: yValues.subarray(first, samples) });
                segmentEnds?.push(lastPairedTime);
            }
            first = samples;
        };
        const emit = (x, y, time, gap, filled) => {
            if (gap) finish();
            xValues[samples] = x; yValues[samples++] = y;
            if (filled) recovered++;
            lastPairedTime = time;
        };
        const sourceRate = liveGrid ? readLiveSpectrumPairs(frames, pair, liveGrid, emit) :
            readPairs(frames, pair, start, end, bounds, emit, true, size);
        finish();
        let fftSize = preferredSize, blocks = countSpectrumBlocks(segments, fftSize, overlap);
        while (blocks < 2 && fftSize > 2) {
            fftSize /= 2;
            blocks = countSpectrumBlocks(segments, fftSize, overlap);
        }
        return { segments, pair, recovered, samples, fftSize, blocks, rate: nativePair ? sourceRate ?? 0 : gridRate,
            ...(liveGrid && { lastPairedTime: segmentEnds[segments.findLastIndex(({ x }) => x.length >= fftSize)] }) };
    }

    function latestNativePair(frames, pair, limit, searches) {
        const xs = nativeChannelEvents(frames, pair.x), ys = nativeChannelEvents(frames, pair.y);
        let i = xs.length - 1, j = ys.length - 1;
        const firstX = xs.firstOrdinal ?? 0, firstY = ys.firstOrdinal ?? 0;
        const tailX = firstX + i, tailY = firstY + j;
        const cached = searches.get(pair);
        const previous = cached?.xs === xs && cached.ys === ys ? cached : null;
        const atOrBefore = (events, index, target) => {
            const before = index - 1;
            return before < 0 || compareEvents(events.at(before), target) <= 0 ? before :
                boundary(before, offset => compareEvents(events.at(offset), target) <= 0) - 1;
        };
        while (i >= 0 && j >= 0) {
            // The shared retained prefix was already inspected on the previous scan.
            if (previous && firstX + i <= previous.tailX && firstY + j <= previous.tailY) {
                i = previous.matchX - firstX; j = previous.matchY - firstY;
                break;
            }
            const x = xs.at(i), y = ys.at(j);
            const order = compareEvents(x, y);
            if (order > 0) i = atOrBefore(xs, i, y);
            else if (order < 0) j = atOrBefore(ys, j, x);
            else if (x.origin && finite(x.value) && finite(y.value)) break;
            else { i--; j--; }
        }
        const matched = i >= 0 && j >= 0;
        searches.set(pair, { xs, ys, tailX, tailY, matchX: matched ? firstX + i : -Infinity,
            matchY: matched ? firstY + j : -Infinity });
        if (!matched) return { ordinal: -Infinity, count: 0, clock: '', bounds: { nativeEnds: [0, 0] } };
        const x = xs.at(i), y = ys.at(j);
        const count = Math.min(limit, x.sampleOrdinal - xs.at(0).sampleOrdinal + 1,
            y.sampleOrdinal - ys.at(0).sampleOrdinal + 1);
        const { epoch, generation, sampleRate, fixedSampleRate } = x.origin;
        return { ordinal: x.sampleOrdinal, count, clock: [epoch, generation, fixedSampleRate ?? sampleRate].join('|'),
            bounds: { nativeEnds: [i + 1, j + 1] } };
    }

    function commonGridEnd(frames, pair, end) {
        // Held values do not advance a lane whose source has not reached this grid point.
        if (!(frames.events instanceof Map)) return end;
        let last = Infinity;
        for (const channel of [pair.x, pair.y]) {
            if (!native(frames, channel)) continue;
            const events = nativeChannelEvents(frames, channel);
            let index = events.length - 1;
            while (index >= 0 && (!events.at(index).origin || !finite(events.at(index).value))) index--;
            if (index < 0) return 0;
            last = Math.min(last, eventTime(events.at(index)));
        }
        return boundary(end, i => frames.timestampAt(i) <= last + 1e-8);
    }

    function runWorkspacePairSpectrum({ workspacePair, rate, options, profileSpectrum }, workspaceFftFrames) {
        const started = profileSpectrum === true ? performance.now() : null;
        const frames = workspaceFftFrames(workspacePair);
        // This path is reserved for pairs that do not come from the same packet.
        frames.channelSourceIds = [0, 1];
        const { segments, pair, ...info } = readSpectrumInput(frames, { x: 0, y: 1 }, 0, frames.length,
            {}, options.fftSize, options.fftOverlap, frames.length, rate);
        const fftStarted = started === null ? null : performance.now();
        const result = { ...info, ...pairSpectrum(segments, { ...options, fftSize: info.fftSize }) };
        if (fftStarted !== null) {
            const finished = performance.now();
            result.spectrumTiming = { pairingMs: fftStarted - started, fftMs: finished - fftStarted,
                fftFinishedAtMs: performance.timeOrigin + finished };
        }
        return result;
    }

    function histogramDigits(length, valueAt) {
        let digits = 6;
        for (let i = 1, previous = valueAt(0); i < length; i++) {
            const value = valueAt(i), step = value - previous;
            if (step > 0 && finite(step)) {
                const magnitude = Math.max(Math.abs(previous), Math.abs(value));
                digits = Math.max(digits, Math.floor(Math.log10(magnitude)) - Math.floor(Math.log10(step)) + 1);
            }
            previous = value;
        }
        return Math.min(digits, maxAxisSignificantDigits);
    }

    function visibleHistogramBins(length, [first, last]) {
        return [Math.max(0, Math.floor(first)), Math.min(length, Math.ceil(last))];
    }

    function histogramBins(settings) {
        if (settings.mode === 'fixed') {
            const order = settings.values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
            const autoDigits = histogramDigits(order.length, i => order[i].value);
            return { length: order.length, label: i => formatAxisValue(settings.values[i], readAxisNumberFormat(settings, 'x'), autoDigits), classify(value) {
                const pos = boundary(order.length, i => order[i].value < value);
                if (order[pos]?.value === value) return order[pos].index;
                if (settings.match === 'exact') return -1;
                if (!pos) return order[0].index;
                if (pos === order.length) return order[pos - 1].index;
                const lower = order[pos - 1], higher = order[pos];
                const leftDistance = value - lower.value, rightDistance = higher.value - value;
                if (leftDistance === rightDistance) return settings.tieBreak === 'higher' ? higher.index : lower.index;
                return leftDistance < rightDistance ? lower.index : higher.index;
            } };
        }
        const equal = settings.mode === 'equal';
        const edges = equal ? config.equalEdges(settings.min, settings.max, settings.count) : settings.edges.map(Number);
        const leftClosed = settings.closure === 'leftClosed';
        const under = Number(settings.underflow && finite(edges[0])), over = Number(settings.overflow && finite(edges.at(-1)));
        const intervals = edges.length - 1, autoDigits = histogramDigits(edges.length, i => edges[i]);
        return { length: intervals + under + over, classify(value) {
            const i = boundary(edges.length, k => edges[k] < value || edges[k] === value && leftClosed) - 1;
            if (i < 0 && !under || i === intervals && !over) return -1;
            return i + under;
        }, label(bin) {
            const i = bin - under;
            const format = readAxisNumberFormat(settings, 'x');
            if (i < 0) return '(−∞, ' + boundLabel(edges[0], format, autoDigits) + (!leftClosed ? ']' : ')');
            if (i === intervals) return (leftClosed ? '[' : '(') + boundLabel(edges[i], format, autoDigits) + ', +∞)';
            return (finite(edges[i]) && leftClosed ? '[' : '(') + boundLabel(edges[i], format, autoDigits) + ', ' +
                boundLabel(edges[i + 1], format, autoDigits) + (finite(edges[i + 1]) && !leftClosed ? ']' : ')');
        } };
    }

    // Keep the previous window's bin assignments. Expired samples can be
    // subtracted even after the capture ring has overwritten their values.
    class HistogramWindow {
        constructor(settings) {
            this.settings = settings; this.bins = histogramBins(settings);
            this.reset();
        }
        reset() {
            this.counts = new Uint32Array(this.bins.length);
            this.queue = []; this.offset = 0; this.matched = 0; this.missed = 0; this.invalid = 0;
            this.source = null; this.first = 0; this.end = 0;
        }
        adjust(bin, delta) {
            if (bin === -2) this.invalid += delta;
            else if (bin === -1) this.missed += delta;
            else if (bin >= 0) { this.matched += delta; this.counts[bin] += delta; }
        }
        input(frames, start, end, bounds) {
            const channel = this.settings.channel;
            if (!validChannel(frames, channel)) return null;
            let source, value, base = 0, generation;
            if (native(frames, channel)) {
                source = nativeChannelEvents(frames, channel);
                if (!source) return null;
                start = eventBound(source, bounds.first); end = eventBound(source, bounds.last, true);
                base = source.firstOrdinal;
                value = i => {
                    const event = source.at(i);
                    return event.origin ? event.value : null;
                };
            } else {
                [start, end] = gridRange(frames, start, end, bounds);
                source = frames.columns?.get(channel) && frames.events instanceof Map ?
                    frames.columns.get(channel) : frames.values ?? frames;
                base = frames.frameOrdinalAt?.(0) ?? frames.head ?? 0;
                if (!finite(base)) base = 0;
                generation = frames.generation ?? frames.revision;
                value = i => frames.getValue(channel, i);
            }
            return { source, generation, start, end, base, value };
        }
        update(frames, start, end, bounds) {
            const input = this.input(frames, start, end, bounds);
            if (!input) { this.reset(); return; }
            const { source, generation, base, value } = input;
            ({ start, end } = input);
            const first = start + base, last = end + base;
            if (source !== this.source || generation !== this.generation || first < this.first || last < this.end ||
                first > this.end || !native(frames, this.settings.channel) &&
                this.version !== frames.version && last === this.end && first === this.first)
                this.reset();
            if (!this.source) { this.first = first; this.end = first; }
            while (this.first < first) { this.adjust(this.queue[this.offset++], -1); this.first++; }
            if (this.offset > 2048 && this.offset * 2 >= this.queue.length) {
                this.queue = this.queue.slice(this.offset); this.offset = 0;
            }
            for (let i = this.end; i < last; i++) {
                const v = value(i - base);
                const bin = v === null ? -3 : finite(v) ? this.bins.classify(v) : -2;
                this.adjust(bin, 1); this.queue.push(bin);
            }
            this.source = source; this.generation = generation; this.version = frames.version; this.end = last;
        }
        backendTask(frames, start, end, bounds) {
            const input = this.input(frames, start, end, bounds);
            if (!input) return null;
            const { mode, values: allowed, min, max, count, edges, closure, underflow, overflow, match, tieBreak } = this.settings;
            const bins = mode === 'fixed' ? { values: allowed, match, tieBreak } : {
                edges: mode === 'equal' ? config.equalEdges(min, max, count) : edges.map(Number),
                closure, underflow, overflow
            };
            const values = new Float64Array(input.end - input.start);
            const ignored = new Uint8Array(values.length);
            for (let i = 0; i < values.length; i++) {
                const value = input.value(input.start + i);
                ignored[i] = Number(value === null);
                values[i] = value ?? NaN;
            }
            return { kind: 'histogram', values, ignored, bins };
        }
        percent(i) { return this.matched ? this.counts[i] * 100 / (this.matched + this.missed) : 0; }
    }

    function readTrajectoryPairs(frames, pair, start, end, bounds, emit, nativeLimit) {
        if (frames.forEachFinitePair && !frames.segments && !(frames.events instanceof Map)) {
            if (!validChannel(frames, pair.x) || !validChannel(frames, pair.y)) return;
            let from = start;
            for (const cut of frameSampleCuts(frames, start, end)) {
                frames.forEachFinitePair(pair.x, pair.y, from, start + cut, emit);
                from = start + cut;
            }
            frames.forEachFinitePair(pair.x, pair.y, from, end, emit);
        } else readPairs(frames, pair, start, end, bounds, emit, false, nativeLimit);
    }

    // Two signed 13-bit pixel coordinates form a cell. Two cells form an exact
    // integer edge key. Off-screen coordinates beyond that range keep string keys.
    const trajectoryCellSide = 8192, trajectoryCellCount = trajectoryCellSide ** 2;
    function trajectoryCell(x, y) {
        const half = trajectoryCellSide / 2;
        if (x >= -half && x < half && y >= -half && y < half)
            return (x + half) * trajectoryCellSide + y + half;
        return x + ',' + y;
    }
    function trajectoryEdge(a, b) {
        if (typeof a === 'number' && typeof b === 'number')
            return a < b ? a * trajectoryCellCount + b : b * trajectoryCellCount + a;
        const x = String(a), y = String(b);
        return x < y ? x + '|' + y : y + '|' + x;
    }

    // Simplify in two-dimensional display space. Time buckets can connect opposite
    // sides of a fast closed orbit with a chord that the source never traversed.
    function trajectory(frames, pair, start, end, bounds, budget, viewport, aspect = .6, nativeLimit = Infinity) {
        const read = emit => readTrajectoryPairs(frames, pair, start, end, bounds, emit, nativeLimit);
        return assembleTrajectory(pair, budget, viewport, aspect, read);
    }
    function assembleTrajectory(pair, budget, viewport, aspect, read) {
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        let small = [], segment = 0, seq = 0;
        read((x, y, time, gap, recovered) => {
            if (gap) segment++;
            if (small && small.length === budget) small = null;
            if (small) small.push({ x, y, time, recovered, segment, seq });
            seq++;
            xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
            yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
        });
        const limits = [xMin, xMax, yMin, yMax];
        if (small) return { pair, points: small, samples: small, limits };
        const [xLo, xHi] = finite(viewport?.[0]) ? viewport.slice(0, 2) : extent(xMin, xMax);
        const [yLo, yHi] = finite(viewport?.[2]) ? viewport.slice(2, 4) : extent(yMin, yMax);
        const points = [], seen = new Set(), samples = [], occupied = new Set(), block = [], pixels = Math.max(64, budget / 3);
        const blockSize = 96, keep = new Uint8Array(blockSize), stack = [];
        let prior = null, lastDrawn = null;
        function add(p) {
            // A repeated edge already has visible geometry. The next new edge must
            // start at its own origin, even after several complete overlapping turns.
            if (prior && prior.segment === p.segment && prior.seq !== p.seq) {
                const edge = trajectoryEdge(prior.key, p.key);
                if (!seen.has(edge)) {
                    if (lastDrawn !== prior) { prior.move = true; points.push(prior); }
                    points.push(p); lastDrawn = p;
                    if (seen.size < 65536) seen.add(edge);
                }
            } else if (!prior || prior.segment !== p.segment) {
                p.move = true; points.push(p); lastDrawn = p;
            }
            prior = p;
        }
        function flush() {
            const n = block.length;
            if (!n) return;
            keep.fill(0, 0, n);
            keep[0] = keep[n - 1] = 1;
            stack.push(0, n - 1);
            // Split at actual vertices with more than half a pixel of deviation.
            // Short blocks bound work on noisy signals and bound temporary storage.
            while (stack.length) {
                const end = stack.pop(), start = stack.pop(), a = block[start], b = block[end];
                const dx = b.sx - a.sx, dy = b.sy - a.sy, length = dx * dx + dy * dy;
                let farthest = -1, maxError = .25;
                for (let i = start + 1; i < end; i++) {
                    const v = block[i], vx = v.sx - a.sx, vy = v.sy - a.sy;
                    const t = length ? clamp((vx * dx + vy * dy) / length, 0, 1) : 0;
                    const error = (vx - t * dx) ** 2 + (vy - t * dy) ** 2;
                    if (error > maxError) { farthest = i; maxError = error; }
                }
                if (farthest >= 0) { keep[farthest] = 1; stack.push(start, farthest, farthest, end); }
            }
            for (let i = 0; i < n; i++) if (keep[i]) add(block[i]);
            block.length = 0;
        }
        seq = 0; segment = 0;
        read((x, y, time, gap, recovered) => {
            if (gap || block.length && block.at(-1).recovered !== recovered) flush();
            if (gap) segment++;
            const sx = clamp(fraction(x, xLo, xHi) * pixels, -1e8, 1e8);
            const sy = clamp(fraction(y, yLo, yHi) * pixels * aspect, -1e8, 1e8);
            const key = trajectoryCell(Math.round(sx), Math.round(sy));
            const sample = { x, y, time, recovered, segment, seq: seq++, sx, sy, key };
            if (sx >= -3 && sx <= pixels + 3 && sy >= -3 && sy <= pixels * aspect + 3) {
                const marker = typeof key === 'number' ? key * 2 + Number(recovered) : key + (recovered ? 'r' : '');
                if (!occupied.has(marker)) { occupied.add(marker); samples.push(sample); }
            }
            block.push(sample);
            if (block.length === blockSize) flush();
        });
        flush();
        if (prior && lastDrawn !== prior) { prior.move = true; points.push(prior); }
        for (const group of [points, samples]) for (const p of group)
            if (typeof p.key === 'number') p.key = Math.round(p.sx) + ',' + Math.round(p.sy);
        return { pair, points, samples, limits };
    }
    function runTrajectoryTask({ pairs, columns, times, cuts = [], budget, viewport, aspect }) {
        const byChannel = new Map(columns);
        return pairs.map(pair => {
            const x = byChannel.get(pair.x), y = byChannel.get(pair.y);
            return assembleTrajectory(pair, budget, viewport, aspect, emit => {
                if (!x || !y) return;
                let gap = true, cut = 0;
                for (let i = 0; i < times.length; i++) {
                    if (cuts[cut] === i) { cut++; gap = true; }
                    if (finite(x[i]) && finite(y[i])) {
                        emit(x[i], y[i], times[i], gap, false);
                        gap = false;
                    } else gap = true;
                }
            });
        });
    }
    function createTrajectoryTaskSource() {
        return `(() => {
            const finite = Number.isFinite;
            const clamp = ${clamp.toString()};
            const trajectoryCellSide = ${trajectoryCellSide}, trajectoryCellCount = ${trajectoryCellCount};
            ${[trajectoryCell, trajectoryEdge, assembleTrajectory, extent, fraction, runTrajectoryTask].join('\n')}
            return runTrajectoryTask;
        })()`;
    }
    function extent(lo, hi) {
        if (lo > hi) return [-1, 1];
        const pad = lo === hi ? Math.max(Math.abs(lo) * .05, 1) : hi * .04 - lo * .04;
        return [finite(lo - pad) ? lo - pad : lo, finite(hi + pad) ? hi + pad : hi];
    }
    function fraction(value, lo, hi) {
        const span = hi - lo;
        return finite(span) ? (value - lo) / span : (value / 2 - lo / 2) / (hi / 2 - lo / 2);
    }
    const mix = (a, b, t) => (1 - t) * a + t * b;
    function equalRanges(range, width, height) {
        const [x0, x1, y0, y1] = range, xScale = (x1 - x0) / width, yScale = (y1 - y0) / height;
        if (!finite(xScale) || !finite(yScale)) return range;
        const dx = Math.max(0, (yScale - xScale) * width / 2), dy = Math.max(0, (xScale - yScale) * height / 2);
        const result = [x0 - dx, x1 + dx, y0 - dy, y1 + dy];
        return result.every(finite) ? result : range;
    }
    function node(parent, tag, attrs = {}, content) {
        const el = parent.ownerDocument.createElementNS(NS, tag);
        for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
        if (content != null) el.textContent = content;
        parent.appendChild(el);
        return el;
    }
    const pixel = n => Math.round(clamp(n, -1e8, 1e8) * 10) / 10;
    const tilePath = ([x, y, right, bottom]) => 'M' + pixel(x) + ' ' + pixel(y) +
        'H' + pixel(right) + 'V' + pixel(bottom) + 'H' + pixel(x) + 'Z';
    const dot = (x, y, r) => 'M' + pixel(x - r) + ' ' + pixel(y) + 'a' + r + ' ' + r + ' 0 1 0 ' +
        (2 * r) + ' 0a' + r + ' ' + r + ' 0 1 0 ' + (-2 * r) + ' 0';
    function path(parent, d, attrs) { if (d.length) node(parent, 'path', { d: d.join(''), ...attrs }); }
    function label(parent, x, y, value, attrs = {}) {
        return node(parent, 'text', { x, y, fill: foreground, 'font-size': 11, ...attrs }, value);
    }

    class AnalysisPlot {
        constructor(svg, type, frames, settings = {}, windowPoints = 5000, getSpectrumClock = () => ({ rate: 0 }), spectrumPool = null,
            getChannelColor = () => null, scrollElements = {}) {
            this.svg = svg; this.type = type; this.frames = frames; this.win = svg.ownerDocument.defaultView ?? root;
            this.presentation = scrollElements.presentation;
            this.visible = true; this.completedDraws = 0; this.cleanups = []; this.historyOrdinal = null;
            this.clipId = 'analysis-clip-' + ++nextClip;
            this.settings = config.normalize(type, settings); this.windowPoints = windowPoints;
            this.getSpectrumClock = getSpectrumClock;
            this.getChannelColor = getChannelColor;
            this.spectrumPool = spectrumPool; this.spectra = [];
            const listen = (element, event, callback) => {
                element.addEventListener(event, callback);
                this.cleanups.push(() => element.removeEventListener?.(event, callback));
            };
            const bars = { document: svg.ownerDocument, listen, displayScale: () => this.displayScale(),
                enabled: () => this.visible && !this.disposed };
            this.xScrollBar = new PlotScrollbar({ ...bars, track: scrollElements.scrollWrap, thumb: scrollElements.scrollThumb,
                viewport: () => ({ base: this.horizontalZoomLimits(), view: this.scrollbarXView() }),
                onPan: (fraction, animate) => this.panScrollbar('x', fraction, animate) });
            this.yScrollBar = new PlotScrollbar({ ...bars, reverse: true, track: scrollElements.yScrollWrap, thumb: scrollElements.yScrollThumb,
                viewport: () => ({ base: this.yZoomBase, view: this.zoom?.y, scale: this.yZoomScale }),
                onPan: (fraction, animate) => this.panScrollbar('y', fraction, animate) });
            if (type === 'wavelet') {
                this.wavelet = new wavelet.WaveletWindow(spectrumPool,
                    () => this.invalidateData(), info => this.onWaveletResolutionInfo?.(info));
                this.spectrogram = new StftStreamView(spectrumPool, () => this.invalidateData());
            }
            svg.setAttribute('role', 'img'); svg.setAttribute('tabindex', '0');
            svg.setAttribute('aria-label', type === 'xy' ? 'XY 轨迹图' : type === 'wavelet' ? '小波与谱图' : '直方图');
            svg.setAttribute('font-family', 'Consolas, monospace');
            this.viewport = new PlotViewport(svg, {
                listen: (...args) => this.listen(...args),
                layout: () => ({ width: this.width, height: this.height, area: this.area }),
                enabled: () => this.visible && !this.disposed,
                getAxis: axis => this.interactionAxis(axis),
                onZoom: (axis, bounds, full, animated) => axis === 'x' ? this.setZoom(bounds, this.zoom?.y, undefined, animated)
                    : this.setZoom(this.zoom?.x, full ? null : bounds, undefined, animated),
                onWheelZoomStart: () => this.cancelWaveletAnalysis(),
                onWheelZoomEnd: () => this.invalidateData(),
                onPan: (axis, distance) => (axis === 'x' ? this.xScrollBar : this.yScrollBar).panBy(distance),
                onStart: (event, point) => this.down(event, point), onMove: event => this.move(event),
                onEnd: event => this.up(event), onCancel: () => {
                    this.drag = null; this.drawOverlay(); if (this.wavelet) this.invalidateData();
                },
                onLeave: () => { if (!this.drag) { this.pointer = null; this.drawOverlay(); } },
                onReset: () => this.resetZoom(true)
            });
            this.listen('dblclick', () => this.resetZoom(true));
            this.listen('keydown', e => {
                if (e.key === 'Home' || e.key === 'Escape') { e.preventDefault?.(); this.viewport.cancel(); this.resetZoom(true); }
                else if (this.isPaused && ['ArrowLeft', 'ArrowRight', 'End'].includes(e.key)) {
                    if (e.key === 'End') this.followLatest();
                    else this.stepHistory(e.key === 'ArrowLeft' ? -1 : 1);
                } else return;
                e.preventDefault();
            });
            const Observer = this.win.ResizeObserver ?? root.ResizeObserver;
            if (Observer) {
                this.observer = new Observer(() => this.resize()); this.observer.observe(svg);
            }
            this.resize();
        }
        listen(type, listener, options) {
            this.svg.addEventListener(type, listener, options);
            this.cleanups.push(() => this.svg.removeEventListener(type, listener, options));
        }
        displayScale() { return Number(this.svg.closest?.('.workspace-surface')?.dataset.workspaceZoom) || 1; }
        get showingStft() {
            return this.type === 'wavelet' && (!this.isPaused || ['spectrogram', 'phaseSpectrogram'].includes(this.settings.viewMode));
        }
        get heatmap() { return this.showingStft ? this.spectrogram : this.wavelet; }
        get heatmapMode() { return this.showingStft ? ['phase', 'phaseSpectrogram'].includes(this.settings.viewMode) ? 'phase' : 'magnitude' : this.settings.viewMode; }
        scrollbarXView() { return this.wavelet ? this.range?.slice(0, 2) : this.zoom?.x; }
        panScrollbar(axis, fraction, animate = false) {
            this.viewport.cancelWheelZoom();
            if (axis === 'x') {
                const bounds = panPlotAxis(this.horizontalZoomLimits(), this.scrollbarXView(), fraction);
                if (bounds) {
                    const snapshot = this.heatmap?.snapshot ?? this.heatmap?.fullSnapshot;
                    const rate = snapshot?.rate, presentation = snapshot?.presentation;
                    const count = Math.min(this.windowPoints,wavelet.maxWaveletWindowPoints);
                    const fullSpan = presentation ? presentation[1] - presentation[0] : (count - 1) / rate;
                    const fullWindow = rate > 0 && Math.abs(bounds[1] - bounds[0] - fullSpan) * rate < 1e-3;
                    const commit = () => this.setZoom(fraction === 1 && fullWindow ? null : bounds, this.zoom?.y,
                        fraction === 1 ? 'follow' : 'history');
                    if (animate && this.range) this.animateView([...bounds, ...this.range.slice(2)], commit);
                    else commit();
                }
            } else {
                const bounds = panPlotAxis(this.yZoomBase, this.zoom?.y, fraction, this.yZoomScale, true);
                if (!bounds) return;
                const commit = () => this.setZoom(this.zoom?.x, bounds);
                if (animate && this.range) this.animateView([...this.range.slice(0, 2), ...bounds], commit);
                else commit();
            }
        }
        updateScrollbars() {
            this.xScrollBar.update();
            if (!this.yScrollBar.track || !this.zoom?.y) { this.yScrollBar.update(); return; }
            this.yScrollBar.update(this.viewport.verticalTrack(this.displayScale()));
        }
        resize() {
            const rect = this.svg.getBoundingClientRect();
            this.width = Math.max(1, Math.round(this.svg.clientWidth || rect.width || 480));
            this.height = Math.max(1, Math.round(this.svg.clientHeight || rect.height || 260));
            this.invalidateData();
        }
        setSettings(settings, windowPoints = this.windowPoints, { preserveViewport = false, presentationSeconds = this.presentationSeconds } = {}) {
            const next = config.normalize(this.type, settings);
            if (this.viewport.wheelZoom && (windowPoints !== this.windowPoints || JSON.stringify(next) !== JSON.stringify(this.settings)))
                this.viewport.cancelWheelZoom(false);
            if (this.wavelet) {
                const old = this.settings;
                const previousStft = this.showingStft;
                const durationChanged = presentationSeconds !== this.presentationSeconds;
                this.presentationSeconds = presentationSeconds;
                if (old.channel !== next.channel || old.basis !== next.basis || windowPoints !== this.windowPoints) {
                    this.wavelet.clear();
                    if (!preserveViewport) {
                        this.zoom = null; this.waveletTimeBounds = null; this.yZoomBase = null;
                        this.waveletFollowFrom = null;
                    }
                } else if (old.frequencyScale !== next.frequencyScale || old.yAuto !== next.yAuto ||
                    old.yMin !== next.yMin || old.yMax !== next.yMax) {
                    if (this.zoom) this.zoom.y = null;
                    this.yZoomBase = null;
                }
                if (old.removeDc !== next.removeDc || old.edgeExtension !== next.edgeExtension) {
                    this.wavelet.clear();
                    this.waveletDrawSnapshot = null;
                }
                if (old.viewMode !== next.viewMode && next.viewMode === 'phase' &&
                    (this.wavelet.snapshot?.exactTask || this.wavelet.request?.task?.liveBlocks)) {
                    this.wavelet.clear();
                    this.waveletDrawSnapshot = null;
                }
                this.wavelet.setResolution(next);
                if (old.frequencyScale !== next.frequencyScale) this.waveletDrawSnapshot = null;
                if (old.freezeXOnZoom !== next.freezeXOnZoom && this.zoom && this.waveletDrawSnapshot) {
                    this.zoom.x = this.range.slice(0, 2);
                    this.waveletFollowFrom = next.freezeXOnZoom ? null : this.waveletAxisLiveTime;
                    this.wavelet.cancel();
                }
                if (JSON.stringify(old) !== JSON.stringify(next) || windowPoints !== this.windowPoints || durationChanged) this.paintKey = null;
                this.settings = next; this.windowPoints = windowPoints;
                if (previousStft !== this.showingStft) this.resetHeatmapAlgorithm();
                const prefix = this.showingStft ? 'stftY' : 'y';
                if (this.showingStft && (old.stftFrequencyScale !== next.stftFrequencyScale ||
                    ['Auto', 'Min', 'Max'].some(key => old[prefix + key] !== next[prefix + key]))) this.resetHeatmapY();
                if (old.channel !== next.channel) this.spectrogram.clear();
                this.invalidateData();
                return;
            }
            for (const axis of ['x', 'y']) for (const name of axisNumberFieldNames) {
                const key = axis + name;
                if (this.settings[key] !== next[key]) {
                    this.settings[key] = next[key];
                    this.paintKey = null;
                }
            }
            if (this.type === 'histogram' && this.settings.color !== next.color) {
                this.settings.color = next.color;
                this.paintKey = null;
            }
            if (JSON.stringify(next) !== JSON.stringify(this.settings) || this.spectral && windowPoints !== this.windowPoints) {
                const samePhaseView = this.phaseSpectrum && next.viewMode === 'phase' && windowPoints === this.windowPoints &&
                    next.freqXScale === this.settings.freqXScale && next.phaseUnit !== this.settings.phaseUnit;
                const axisSize = this.spectrumAxisSize;
                if (samePhaseView && this.zoom) {
                    const factor = next.phaseUnit === 'degrees' ? 180 / Math.PI : Math.PI / 180;
                    if (this.zoom.y) this.zoom.y = this.zoom.y.map(value => value * factor);
                    if (this.yZoomBase) this.yZoomBase = this.yZoomBase.map(value => value * factor);
                } else if (!preserveViewport) { this.zoom = null; this.xZoomBase = null; this.yZoomBase = null; }
                this.settings = next; this.histogram = null; this.dataKey = this.paintKey = null;
                this.cancelTrajectory(); this.trajectoryResultKey = this.trajectoryBackend = null; this.traces = null;
                this.resetSpectrum();
                if ((samePhaseView || preserveViewport) && this.zoom?.x) this.spectrumAxisSize = axisSize;
                this.cancelRender();
            }
            this.windowPoints = windowPoints; this.invalidateData();
        }
        setFrames(frames) {
            if (this.frames === frames) return;
            this.frames = frames; this.clear();
        }
        clear() {
            this.latencyPaint = null;
            this.viewport.cancelWheelZoom(false);
            this.wavelet?.clear(); this.waveletDrawSnapshot = null; this.waveletTimeBounds = null;
            this.spectrogram?.clear();
            this.cancelTrajectory(); this.trajectoryResultKey = this.trajectoryBackend = null; this.traces = null;
            this.histogram = null; this.dataKey = this.paintKey = null; this.resetSpectrum();
            this.zoom = null; this.xZoomBase = null; this.yZoomBase = null; this.drag = null; this.pointer = null; this.followLatest();
        }
        invalidateLabels() { this.paintKey = null; this.invalidateData(); }
        resetHeatmapY() {
            if (this.zoom) this.zoom.y = null;
            this.yZoomBase = null;
        }
        resetHeatmapAlgorithm() {
            this.resetHeatmapY(); this.paintKey = null;
            if (this.showingStft) this.wavelet.cancel();
            else if (this.zoom) {
                this.zoom.x = this.range?.slice(0, 2) ?? this.zoom.x;
                this.waveletFollowFrom = null;
            }
        }
        setPaused(paused) {
            const previousStft = this.showingStft;
            if (this.isPaused !== paused) {
                this.viewport.cancelWheelZoom(false);
                if (this.spectral) this.resetSpectrum();
                this.wavelet?.cancel(); this.cancelTrajectory(); this.spectrogram?.resetLive();
                if (this.type === 'xy' && !this.spectral) this.dataKey = null;
            }
            this.isPaused = paused;
            if (previousStft !== this.showingStft) this.resetHeatmapAlgorithm();
            if (paused && this.zoom?.x && finite(this.waveletFollowFrom)) {
                this.zoom.x = this.range?.slice(0, 2) ?? this.zoom.x;
                this.waveletFollowFrom = null;
            }
            this.invalidateData();
        }
        setVisible(visible) {
            this.visible = visible;
            if (visible) this.invalidateData();
            else {
                this.viewport.cancelWheelZoom(false);
                this.cancelRender(); this.cancelWaveletAnalysis(); this.cancelSpectrumRequest();
                this.cancelTrajectory(); this.wavelet?.cancel();
            }
        }
        cancelRender() {
            if (this.pending == null) return;
            if (typeof this.pending === 'function') this.pending();
            else if (this.win.cancelAnimationFrame) this.win.cancelAnimationFrame(this.pending);
            else if (root.cancelAnimationFrame) root.cancelAnimationFrame(this.pending);
            else clearTimeout(this.pending);
            this.pending = null;
        }
        prioritizePresentation() {
            if (this.showingStft) {
                this.focusedSpectrumPaint = 'current';
                this.cancelWaveletAnalysis();
            }
            this.invalidateData();
        }
        invalidateData(analyse = true) {
            if (this.wavelet && analyse) this.waveletAnalysisDirty = true;
            if (!this.visible || this.disposed) return;
            if (analyse && (this.showingStft ? !this.spectrogram.request : this.wavelet && !this.wavelet.request))
                this.scheduleWaveletAnalysis();
            if (this.pending != null) return;
            const render = () => {
                this.pending = null;
                if (!this.wavelet) { this.renderNow(); return; }
                const current = this.focusedSpectrumPaint === 'current' && !this.drag;
                const background = this.presentation?.isBackground();
                if (current || background) this.analyseWavelet(current);
                if (!this.drag) this.renderNow(false, true);
                if (this.overlayDirty) this.drawOverlay();
                if (current) {
                    this.focusedSpectrumPaint = 'history';
                    this.invalidateData();
                } else {
                    if (this.focusedSpectrumPaint === 'history') this.focusedSpectrumPaint = null;
                    this.scheduleWaveletAnalysis();
                }
            };
            this.pending = this.presentation ? this.presentation.request(render) :
                this.win.requestAnimationFrame ? this.win.requestAnimationFrame(render) :
                    root.requestAnimationFrame ? root.requestAnimationFrame(render) : setTimeout(render, 16);
        }
        cancelWaveletAnalysis() {
            if (typeof this.waveletAnalysisTimer !== 'symbol') clearTimeout(this.waveletAnalysisTimer);
            this.waveletAnalysisTimer = null;
        }
        analyseWavelet(currentOnly = false) {
            if (!this.waveletAnalysisDirty || this.disposed || !this.visible || this.drag || this.viewport.wheelZoom) return false;
            this.waveletAnalysisDirty = false;
            const end = this.analysisEndIndex() + 1;
            this.updateWavelet(Math.max(0, end - this.windowPoints), end, currentOnly);
            return true;
        }
        scheduleWaveletAnalysis() {
            if (!this.waveletAnalysisDirty || this.waveletAnalysisTimer != null || this.drag ||
                this.viewport.wheelZoom || this.focusedSpectrumPaint || this.presentation?.isBackground()) return;
            const analyse = () => {
                this.waveletAnalysisTimer = null;
                if (this.presentation?.isBackground()) { this.invalidateData(); return; }
                if (this.analyseWavelet()) this.invalidateData(false);
            };
            if (this.showingStft && !this.spectrogram.request) {
                const ticket = this.waveletAnalysisTimer = Symbol();
                queueMicrotask(() => { if (this.waveletAnalysisTimer === ticket) analyse(); });
            } else this.waveletAnalysisTimer = setTimeout(analyse, 0);
        }
        updateWavelet(start, end, currentOnly = false) {
            if (this.showingStft) {
                this.spectrogram.update(this.frames, end, this.getSpectrumClock, this.settings, this.zoom?.x,
                    this.waveletFollowFrom, this.windowPoints, this.presentationSeconds, this.isPaused, this.historyOrdinal == null, currentOnly);
                return;
            }
            this.wavelet.update(this.frames, start, end, this.getSpectrumClock, this.settings, this.zoom?.x,
                this.isPaused || this.historyOrdinal != null, { followFrom: this.waveletFollowFrom,
                    windowPoints: this.windowPoints, presentationSeconds: this.presentationSeconds,
                    historical: this.historyOrdinal != null, croppedY: !!this.zoom?.y, maxComputePoints: 65536 });
        }
        oldestOrdinal() {
            const ordinal = this.frames.frameOrdinalAt?.(0);
            return finite(ordinal) ? ordinal : this.frames.head ?? 0;
        }
        analysisEndIndex() {
            if (!this.frames.length) return -1;
            const ordinal = this.historyOrdinal;
            return ordinal == null ? this.frames.length - 1 :
                clamp(ordinal - this.oldestOrdinal(), 0, this.frames.length - 1);
        }
        currentFrameIndex() {
            const frames = this.frames, snapshot = this.waveletDrawSnapshot;
            if (!this.zoom?.x || !snapshot || !frames.length) return this.analysisEndIndex();
            if (finite(snapshot.viewNativeTime)) {
                const index = boundary(frames.length, i => frames.timestampAt(i) <= snapshot.viewNativeTime) - 1;
                return Math.max(0, index);
            }
            return finite(snapshot.viewOrdinal) ? clamp(snapshot.viewOrdinal - this.oldestOrdinal(), 0, frames.length - 1)
                : this.analysisEndIndex();
        }
        getVisibleFrameIndex() { return this.currentFrameIndex(); }
        getReferenceByteOffset() {
            const index = this.currentFrameIndex();
            return index < 0 ? null : this.frames.rawByteOffsetAt?.(index) ?? null;
        }
        jumpToByteOffset(offset) {
            if (!finite(offset) || !this.frames.length) return false;
            const index = navigation.frameIndexAtByteOffset(this.frames, offset);
            if (!Number.isInteger(index) || index < 0) return false;
            const first = this.frames.rawByteOffsetAt(index);
            const end = this.frames.rawEndByteAt?.(index) ?? this.frames.frameAt(index, { copyBytes: false })?.endByte;
            return offset >= first && offset < end && this.jumpToFrame(index);
        }
        jumpToFrame(index) {
            if (!Number.isInteger(index) || index < 0 || index >= this.frames.length) return false;
            this.viewport.cancelWheelZoom(false);
            const ordinal = this.oldestOrdinal() + index;
            if (ordinal !== this.historyOrdinal) {
                if (this.spectral) this.resetSpectrum();
                if (this.wavelet) { this.wavelet.discardPending(); this.zoom = null; this.waveletFollowFrom = null; }
            }
            this.historyOrdinal = ordinal; this.invalidateData(); return true;
        }
        stepHistory(delta) {
            if (this.frames.length) this.jumpToFrame(clamp(this.currentFrameIndex() + delta, 0, this.frames.length - 1));
        }
        followLatest() {
            this.viewport.cancelWheelZoom(false);
            if (this.spectral && this.historyOrdinal != null) this.resetSpectrum();
            if (this.wavelet && (this.historyOrdinal != null || this.zoom?.x)) {
                this.heatmap.resumeFullWindow(); this.waveletDrawSnapshot = null;
                this.zoom = null; this.waveletFollowFrom = null;
            }
            this.historyOrdinal = null; this.setNavigationMarkers({});
        }
        setNavigationMarkers(markers) {
            this.navigationMarkers = { timeOrder: null, matches: [], currentMatch: -1, ...markers };
            this.paintKey = null; this.invalidateData();
        }
        resetZoom(animate = false) {
            if (animate && this.range && (this.zoom || this.wavelet && this.historyOrdinal != null)) {
                this.drag = null; this.drawOverlay();
                const snapshot = this.heatmap?.fullSnapshot ?? this.heatmap?.snapshot;
                const x = this.wavelet ? snapshot?.presentation : this.horizontalZoomLimits();
                this.animateView([...(x ?? this.range.slice(0, 2)), ...(this.yZoomBase ?? this.range.slice(2))],
                    () => this.resetZoom());
                return;
            }
            this.viewport.cancelWheelZoom(false);
            if (this.wavelet) this.followLatest();
            this.zoom = null; this.xZoomBase = null; this.yZoomBase = null; this.drag = null; this.drawOverlay(); this.invalidateData();
        }

        animateView(bounds, commit) {
            this.viewport.animateBounds(this.range, bounds, ['linear', 'linear', this.yScale, this.yScale],
                () => this.invalidateData(false), commit);
        }
        extentForXY() {
            let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
            for (const { limits } of this.traces ?? []) {
                xMin = Math.min(xMin, limits[0]); xMax = Math.max(xMax, limits[1]);
                yMin = Math.min(yMin, limits[2]); yMax = Math.max(yMax, limits[3]);
            }
            const s = this.settings;
            return [...(s.xAuto ? extent(xMin, xMax) : [s.xMin, s.xMax]), ...(s.yAuto ? extent(yMin, yMax) : [s.yMin, s.yMax])];
        }
        get spectral() { return this.type === 'xy' && this.settings.viewMode !== 'trajectory'; }
        get spectrumWindowPoints() { return Math.min(this.windowPoints, this.settings.computeWindowPoints || this.windowPoints, 65536); }
        get fftSize() { return config.spectrumSegmentSize(this.spectrumWindowPoints, this.settings.fftOverlap); }
        get axisFftSize() { return this.spectrumAxisSize ?? this.fftSize; }
        get logFrequency() { return this.settings.freqXScale?.endsWith('-log'); }
        get phaseSpectrum() { return this.settings.viewMode === 'phase'; }
        get gainSpectrum() { return this.settings.viewMode === 'gain'; }
        get gainInDb() { return this.gainSpectrum && this.settings.gainUnit.startsWith('db'); }
        get logGain() { return this.gainSpectrum && this.settings.gainUnit === 'ratio-log'; }
        get phaseSuffix() { return this.phaseSpectrum ? (this.settings.phaseUnit === 'degrees' ? '°' : ' rad') : ''; }
        get maxSpectrumPhaseStep() {
            if (!this.phaseSpectrum || this.settings.phaseUnwrap) return Infinity;
            return this.settings.phaseUnit === 'degrees' ? 180 : Math.PI;
        }
        get frequencyUnit() { return this.settings.freqXScale?.startsWith('hz-') && this.frequencyRate > 0 ? 'Hz' : 'Bin'; }
        frequencyAtBin(bin) { return this.frequencyUnit === 'Hz' ? bin * this.frequencyRate / this.axisFftSize : bin; }
        // Use the finest grid among the displayed spectra. Coarser FFTs are
        // drawn at the same physical frequencies on that grid.
        spectrumBin(bin, spectrum) {
            const ratio = this.frequencyUnit === 'Hz' && spectrum.rate > 0 ? spectrum.rate / this.frequencyRate : 1;
            return bin * ratio * this.axisFftSize / spectrum.fftSize;
        }
        binToAxis(bin) { return this.logFrequency ? Math.log10(bin) : bin; }
        axisToBin(x) { return this.logFrequency ? 10 ** x : x; }
        spectrumWindow(start, end) {
            const { frames } = this;
            if (!frames.segments?.length || end <= start) {
                const { rate, from = 0 } = this.getSpectrumClock(end - 1);
                return { start: Math.max(start, from), rate };
            }
            const segments = frames.segments;
            const index = boundary(segments.length, i => segments[i].first < frames.head + end) - 1;
            const step = segments[index].step;
            let first = index;
            while (first > 0 && segments[first - 1].step === step) first--;
            return { start: Math.max(start, segments[first].first - frames.head), rate: 1000 / step };
        }
        cancelSpectrumRequest() {
            const request = this.spectrumRequest;
            this.spectrumRequest = null;
            request?.abort?.abort();
        }
        resetSpectrum() {
            this.cancelSpectrumRequest();
            this.spectrumProgress = new Map(); this.spectrumCheckedKey = null;
            this.spectrumNativeSearches = new Map();
            this.spectrumKey = null; this.dataKey = null; this.spectra = []; this.spectrumAxisSize = null;
            this.referenceBins = false;
        }
        publishSpectra(results, key, rate, merge = false) {
            const s = this.settings;
            const previousSize = this.axisFftSize, previousRate = this.frequencyRate;
            const spectra = results.map(data => {
                const values = data[s.viewMode];
                if (this.phaseSpectrum) {
                    let previous = NaN, offset = 0;
                    const scale = s.phaseUnit === 'degrees' ? 180 / Math.PI : 1;
                    for (let i = 0; i < values.length; i++) {
                        const phase = values[i];
                        // Leave invalid bins as gaps, but unwrap against the last valid phase.
                        if (!finite(phase)) continue;
                        if (s.phaseUnwrap && finite(previous)) {
                            if (phase - previous > Math.PI) offset -= 2 * Math.PI;
                            if (phase - previous < -Math.PI) offset += 2 * Math.PI;
                        }
                        previous = phase;
                        values[i] = (phase + offset) * scale;
                    }
                }
                return { ...data, values };
            });
            if (merge) {
                const byPair = new Map(this.spectra.map(data => [data.pair, data]));
                for (const spectrum of spectra) byPair.set(spectrum.pair, spectrum);
                this.spectra = s.pairs.map(pair => byPair.get(pair)).filter(Boolean);
            } else this.spectra = spectra;
            this.spectrumAxisSize = this.spectra.reduce((size, { fftSize, values }) =>
                fftSize > size && values.some((value, bin) => (!this.logFrequency || bin > 0) && finite(value)) ? fftSize : size, 0) || null;
            const rates = this.spectra.filter(({ blocks }) => blocks >= 2).map(data => data.rate ?? rate);
            this.frequencyRate = this.spectrumRate = rates.length ? rates.every(value => value > 0) ? Math.max(...rates) : 0 : rate;
            this.mixedSpectrumRates = this.frequencyUnit === 'Hz' && rates.some(value => value !== this.frequencyRate);
            this.referenceBins = this.spectra.some(({ fftSize, values }) =>
                fftSize !== this.axisFftSize && values.some((value, bin) => (!this.logFrequency || bin > 0) && finite(value)));
            if (this.zoom?.x && (previousSize !== this.axisFftSize || previousRate !== this.frequencyRate)) {
                const ratio = this.axisFftSize / previousSize *
                    (this.frequencyUnit === 'Hz' && previousRate > 0 ? previousRate / this.frequencyRate : 1);
                const [lower, upper] = this.zoom.x;
                const [min, max] = this.spectrumXBounds();
                const first = Math.max(min, this.binToAxis(this.axisToBin(lower) * ratio));
                const last = Math.min(max, this.binToAxis(this.axisToBin(upper) * ratio));
                this.zoom.x = first < last ? [first, last] : null;
                if (!this.zoom.x && !this.zoom.y) this.zoom = null;
            }
            this.spectrumKey = key;
            this.dataKey = null;
            this.latencySpectrumReadyAt = performance.now();
        }
        liveSpectrumWindow(pair) {
            const { frames, spectrumWindowPoints: limit } = this;
            if (![pair.x, pair.y].every(channel => validChannel(frames, channel)))
                return { pair, start: 0, end: 0, bounds: {}, ordinal: -Infinity, count: 0, clock: '' };
            if (sameNativePacket(frames, pair))
                return { pair, start: 0, end: frames.length, ...latestNativePair(frames, pair, limit, this.spectrumNativeSearches) };
            const raw = rawSpectrumWindow(frames, pair, limit);
            if (raw) return raw;

            let end = commonGridEnd(frames, pair, frames.length);
            const first = this.spectrumWindow(Math.max(0, end - limit), end).start;
            while (end > first && (!finite(frames.getValue(pair.x, end - 1)) || !finite(frames.getValue(pair.y, end - 1))))
                end--;
            const { start, rate } = this.spectrumWindow(Math.max(0, end - limit), end);
            const count = end > first ? end - start : 0;
            return { pair, start: count ? start : end, end, bounds: timeBounds(frames, count ? start : end, end),
                ordinal: count ? this.oldestOrdinal() + end - 1 : -Infinity, count, rate, clock: [frames.sampleRate, rate].join('|') };
        }
        updateSpectra(start, end, bounds, rate, synchronous) {
            if (this.spectrumPool?.backend?.state === 'offline') return;
            const frames = this.frames, generation = frames.generation ?? frames.raw?.generation;
            if (!this.spectrumProgress || this.spectrumFrameGeneration !== generation) {
                this.resetSpectrum();
                this.spectrumFrameGeneration = generation;
            }
            const version = frames.version, live = !this.isPaused && this.historyOrdinal == null;
            const key = [version, start, end, bounds.first, bounds.last, rate].join('|');
            if (this.spectrumCheckedKey === key) return;
            if (this.spectrumRequest && !synchronous) return;
            this.cancelSpectrumRequest();
            const { fftWindow, fftRemoveDc, pairs, fftOverlap, fftUpdateStepEnabled, fftUpdateOverlap } = this.settings;
            const preferredSize = this.fftSize;
            const allowSnapshots = !synchronous && this.spectrumPool?.historyModule;
            const useBackendRead = !synchronous && this.spectrumPool?.backend?.session &&
                this.spectrumPool.backend.supportsAnalysis({ kind: 'workspace-sync' });
            const windows = pairs.filter(pair => pair.visible).map(pair => live ? this.liveSpectrumWindow(pair) : {
                pair, start, end, rate, bounds: sameNativePacket(frames, pair) ? { last: bounds.last } : bounds
            }).filter(window => {
                if (!live) return true;
                const previous = this.spectrumProgress.get(window.pair);
                if (!previous || previous.clock !== window.clock) return true;
                if (!window.count) return previous.count > 0;
                const hop = fftUpdateStepEnabled ? previous.count - Math.floor(previous.count * fftUpdateOverlap / 100) : 1;
                return window.ordinal > previous.ordinal && window.ordinal - previous.ordinal >= hop;
            });
            if (!windows.length) {
                this.spectrumCheckedKey = key;
                if (!this.spectrumKey) this.publishSpectra([], key, rate);
                return;
            }
            const inputs = windows.map(({ pair, start, end, bounds, rate, liveGrid, count }) => {
                if (count === 0) return { pair, samples: 0, recovered: 0, fftSize: preferredSize, rate, blocks: 0 };
                if (!liveGrid && (allowSnapshots || useBackendRead) && !sameNativePacket(frames, pair)) {
                    const [first, last] = gridRange(frames, start, end, bounds);
                    const workspaceRead = useBackendRead && frames.backendFrequencyRead?.([pair.x, pair.y], first, last);
                    if (workspaceRead) return { pair, workspaceRead, fftSize: preferredSize, rate };
                    const x = allowSnapshots && frames.fftSnapshot?.(pair.x, first, last, true),
                        y = allowSnapshots && frames.fftSnapshot?.(pair.y, first, last, true);
                    if (x && y) return { pair, workspacePair: [x, y], fftSize: preferredSize, rate };
                }
                return readSpectrumInput(frames, pair, start, end, bounds,
                    preferredSize, fftOverlap, this.spectrumWindowPoints, rate, liveGrid);
            });
            const gainUnit = this.gainSpectrum ? (this.gainInDb ? this.settings.gainUnit : 'ratio') : null;
            const parameters = fftSize => ({ fftSize, fftWindow, fftOverlap, fftRemoveDc, gainUnit });
            const empty = info => ({ ...info, [this.settings.viewMode]: [] });
            const publish = (results, validateClock = false) => {
                this.spectrumCheckedKey = key;
                if (live) {
                    const current = results.filter((result, i) => {
                        const window = windows[i];
                        if (validateClock && this.liveSpectrumWindow(window.pair).clock !== window.clock) return false;
                        this.spectrumProgress.set(window.pair, window);
                        return true;
                    });
                    if (current.length) this.publishSpectra(current, key, rate, true);
                } else this.publishSpectra(results, key, rate);
            };
            if (!this.spectrumPool || synchronous || !inputs.some(input => input.workspacePair || input.workspaceRead || input.blocks >= 2)) {
                const results = inputs.map(({ segments, ...info }) => info.blocks < 2 ? empty(info) :
                    { ...info, ...pairSpectrum(segments, parameters(info.fftSize)) });
                publish(results);
                return;
            }
            // While this batch runs, the next animation frame will read the newest window.
            const abort = typeof AbortController === 'function' ? new AbortController() : null;
            const request = { abort };
            this.spectrumRequest = request;
            const jobs = inputs.map(({ segments, workspacePair, workspaceRead, ...info }) => {
                if (!workspacePair && !workspaceRead && info.blocks < 2) return empty(info);
                try {
                    return this.spectrumPool.runTask({ kind: 'pairSpectrum', segments, workspacePair, workspaceRead, rate: info.rate,
                        view: this.settings.viewMode, options: parameters(info.fftSize) }, { signal: abort?.signal })
                        .then(result => ({ ...info, ...result }));
                } catch (error) { return Promise.reject(error); }
            });
            Promise.all(jobs).then(results => {
                if (this.spectrumRequest !== request) return;
                this.spectrumRequest = null;
                if ((frames.generation ?? frames.raw?.generation) === generation) publish(results, true);
                this.invalidateData();
            }, () => {
                if (this.spectrumRequest !== request) return;
                this.cancelSpectrumRequest();
                if (this.spectrumPool?.backend?.session) this.spectrumCheckedKey = key;
                else this.spectrumPool = null;
                this.invalidateData();
            });
        }
        spectrumXBounds() {
            const min = this.spectra.reduce((lowest, spectrum) => spectrum.blocks >= 2
                ? Math.min(lowest, this.spectrumBin(1, spectrum)) : lowest, 1);
            return [this.binToAxis(this.logFrequency ? min : 0), this.binToAxis(this.axisFftSize / 2)];
        }
        spectrumRange() {
            const s = this.settings, key = config.spectrumYRangeKey(s);
            const fixed = [s[key + 'Min'], s[key + 'Max']];
            const [xMin, xMax] = this.zoom?.x ?? this.spectrumXBounds();
            const log = this.logGain, auto = s[key + 'Auto'];
            this.yScale = log ? 'log' : 'linear';
            if (this.zoom?.y) {
                this.yScale = this.yZoomScale;
                return [xMin, xMax, ...this.zoom.y];
            }
            if (!auto && (!log || fixed[0] > 0)) return [xMin, xMax, ...fixed];

            const firstRef = this.axisToBin(xMin), lastRef = this.axisToBin(xMax);
            const wrapThreshold = this.maxSpectrumPhaseStep;
            let min = Infinity, max = -Infinity;
            const include = value => { min = Math.min(min, value); max = Math.max(max, value); };
            for (const spectrum of this.spectra) {
                const { values } = spectrum, stride = this.spectrumBin(1, spectrum);
                const first = Math.max(this.logFrequency ? 1 : 0, Math.floor(firstRef / stride));
                const last = Math.min(values.length - 1, Math.ceil(lastRef / stride));
                for (let bin = first; bin <= last; bin++) {
                    const value = values[bin];
                    if (!finite(value) || log && value <= 0) continue;
                    if (bin > first && bin < last) { include(value); continue; }
                    const x = this.binToAxis(bin * stride);
                    if (x >= xMin && x <= xMax) include(value);
                }
                if (s.traceMode === 'points') continue;
                for (const [edge, bin] of [[xMin, first], [xMax, last - 1]]) {
                    if (bin < first || bin >= last) continue;
                    const left = values[bin], right = values[bin + 1];
                    if (!finite(left) || !finite(right) || Math.abs(right - left) > wrapThreshold || log && (left <= 0 || right <= 0)) continue;
                    const lo = this.binToAxis(bin * stride), hi = this.binToAxis((bin + 1) * stride);
                    // Include the clipped part of a line, even when zoomed between two bins.
                    if (lo < edge && edge < hi) {
                        const weight = fraction(edge, lo, hi);
                        include(log ? Math.exp(mix(Math.log(left), Math.log(right), weight)) : mix(left, right, weight));
                    }
                }
            }
            if (log) {
                if (auto) return [xMin, xMax, ...positiveLogBounds(min, max)];
                this.yScale = adaptiveLogScale(Math.max(0, max), fixed[1]);
                return [xMin, xMax, ...fixed];
            }
            if (!finite(min)) return [xMin, xMax, ...fixed];
            if (this.phaseSpectrum) return [xMin, xMax, ...extent(min, max)];
            if (this.gainSpectrum) {
                const [lo, hi] = extent(min, max);
                return [xMin, xMax, this.gainInDb ? lo : Math.max(0, lo), hi];
            }
            // Coherence can differ by a few rounding bits even for identical channels.
            const nearlyConstant = max - min <= 64 * Number.EPSILON;
            const [lo, hi] = nearlyConstant ? [min - .05, max + .05] : extent(min, max);
            return [xMin, xMax, Math.max(0, lo), Math.min(1, hi)];
        }
        histogramRange() {
            const { histogram: h, settings: s } = this;
            const x = this.zoom?.x ?? [0, h.bins.length];
            if (this.zoom?.y) return [...x, ...this.zoom.y];
            if (s.yRange === 'manual') return [...x, ...config.histogramYBounds(s, this.windowPoints)];

            const [first, end] = visibleHistogramBins(h.bins.length, x);
            let peak = 0;
            for (let bin = first; bin < end; bin++) peak = Math.max(peak, h.counts[bin]);
            const finiteCount = h.matched + h.missed;
            const yMax = s.scale === 'percent' && finiteCount ? peak * 100 / finiteCount : peak;
            return [...x, 0, Math.max(1, yMax * 1.08)];
        }
        waveletRange() {
            const { settings: s, zoom } = this;
            const snapshot = this.heatmap.snapshot ?? this.heatmap.requestedWindow;
            const bounds = snapshot ? snapshot.presentation ?? [snapshot.t0, snapshot.lastTime] : [0, 1];
            const frequencies = snapshot?.result?.frequencies;
            const auto = this.showingStft ? s.stftYAuto !== false : s.yAuto;
            const available = this.showingStft ? snapshot?.frequencyRange : frequencies?.length ? [frequencies[0], snapshot.rate / 2] :
                snapshot?.frequencyRange;
            let y = auto ? available ?? [1, 10] : this.showingStft ? [s.stftYMin, s.stftYMax] : [s.yMin, s.yMax];
            this.yScale = this.showingStft ? snapshot?.result?.frequencyScale ?? s.stftFrequencyScale : s.frequencyScale;
            if (this.yScale === 'log' && !(y[0] > 0)) y = [Math.min(frequencies?.[0] || 1, y[1] / 10), y[1]];
            this.waveletTimeBounds = snapshot?.retained ?? bounds;
            this.waveletAxisLiveTime = snapshot?.liveTime;
            let x = zoom?.x;
            if (x && snapshot) {
                // Until the worker publishes a complete image, keep the axis and the image on the same clock.
                const delta = finite(this.waveletFollowFrom) ? snapshot.liveTime - this.waveletFollowFrom : 0;
                x = wavelet.selectedTimeRange(x, snapshot.retained, delta, snapshot.rate);
                if (snapshot.zoom === this.zoom.x && snapshot.followFrom === this.waveletFollowFrom)
                    x = snapshot.presentationSelection ?? snapshot.selection;
            }
            return [...(x ?? bounds), ...(zoom?.y ?? y)];
        }
        buildTrajectory(...args) { return trajectory(...args); }
        cancelTrajectory() {
            const request = this.trajectoryRequest;
            this.trajectoryRequest = null;
            if (request) { this.dataKey = null; request.abort.abort(); }
        }
        updateHistogram(frames, start, end, bounds, key, synchronous) {
            const pool = this.spectrumPool, backend = pool?.backend;
            const histogram = this.histogram ??= new HistogramWindow(this.settings);
            if (!backend?.session || !backend.supportsAnalysis({ kind: 'histogram' })) {
                if (histogram.remoteValues) histogram.reset();
                histogram.remoteValues = false;
                histogram.update(frames, start, end, bounds);
                histogram.latencyInput = { order: frames.orderAt?.(end - 1), time: frames.timestampAt?.(end - 1),
                    at: performance.now() };
                return;
            }
            if (backend.state !== 'bound' || histogram.pending || histogram.resultKey === key || synchronous) return;
            const task = histogram.backendTask(frames, start, end, bounds);
            if (!task) { histogram.reset(); return; }
            const session = backend.session;
            const order = frames.orderAt?.(end - 1), time = frames.timestampAt?.(end - 1);
            histogram.pending = true;
            pool.runTask(task).then(result => {
                if (this.histogram !== histogram || backend.session !== session || this.disposed) return;
                const { counts, matched, missed, invalid } = result;
                Object.assign(histogram, { counts, matched, missed, invalid, remoteValues: true });
                histogram.latencyInput = { order, time, at: performance.now() };
                this.paintKey = null;
                this.invalidateData();
            }).catch(() => {}).finally(() => {
                histogram.pending = false;
                histogram.resultKey = key;
                if (this.histogram === histogram && this.dataKey !== key) {
                    this.dataKey = null;
                    this.invalidateData();
                }
            });
        }
        requestTrajectory(frames, pairs, start, end, viewport, key, bounds = null) {
            const shape = [this.width, this.height, viewport, frames.generation, frames.storageRevision].join('|');
            if (this.trajectoryRequest && (this.trajectoryRequest.shape !== shape || this.trajectoryRequest.frames !== frames))
                this.cancelTrajectory();
            if (this.trajectoryRequest || this.trajectoryResultKey === key) return;
            const abort = new AbortController(), request = { shape, frames, abort };
            this.trajectoryRequest = request;
            const budget = Math.max(128, this.width * 3), backend = this.spectrumPool.backend;
            const task = { kind: 'trajectory', pairs, viewport, budget, aspect: this.height / this.width };
            const cuts = frameSampleCuts(frames, start, end);
            if (bounds && (frames.segments || frames.events instanceof Map || !frames.forEachFinitePair || cuts.length)) {
                task.paired = pairs.map(pair => {
                    let values = new Float64Array(5 * Math.max(64, Math.min(end - start, 65536))), offset = 0;
                    const range = sameNativePacket(frames, pair)
                        ? { last: this.historyOrdinal == null ? Infinity : bounds.last } : bounds;
                    readTrajectoryPairs(frames, pair, start, end, range, (x, y, time, gap, recovered) => {
                        if (offset === values.length) {
                            const expanded = new Float64Array(values.length * 2);
                            expanded.set(values);
                            values = expanded;
                        }
                        values[offset++] = x; values[offset++] = y; values[offset++] = time;
                        values[offset++] = Number(Boolean(gap)); values[offset++] = Number(Boolean(recovered));
                    }, this.windowPoints);
                    return [pair, values.subarray(0, offset)];
                });
            } else {
                const channels = new Set(pairs.flatMap(pair => [pair.x, pair.y]).filter(channel => validChannel(frames, channel)));
                task.columns = [...channels].map(channel => [channel, frames.copyChannel(channel, start, end)]);
                task.times = frames.copyTimestamps(start, end);
                if (cuts.length) task.cuts = cuts;
            }
            this.spectrumPool.runTask(task, { signal: abort.signal }).then(traces => {
                if (this.trajectoryRequest !== request) return;
                this.trajectoryRequest = null;
                this.trajectoryResultKey = key;
                this.trajectoryBackend = backend?.session ? 'python' : this.spectrumPool.available ? 'worker' : 'cpu';
                this.traces = traces;
                this.dataKey = this.paintKey = null;
                this.invalidateData();
            }).catch(() => {
                if (this.trajectoryRequest !== request) return;
                this.trajectoryRequest = null;
                if (backend?.session) this.trajectoryResultKey = key;
                else this.trajectoryUnavailable = true;
                this.dataKey = null;
                this.invalidateData();
            });
        }
        renderNow(synchronousSpectrum = false, freezeWavelet = false) {
            if (this.disposed) return;
            this.cancelRender();
            if (this.wavelet && this.drag && !freezeWavelet) return;
            const { frames, settings: s, width, height, svg } = this;
            const end = this.analysisEndIndex() + 1;
            const xy = this.type === 'xy', spectral = this.spectral, cwt = this.heatmap;
            const preview = !synchronousSpectrum && Boolean(this.viewport.wheelZoom);
            const animatedBounds = preview && this.viewport.boundsPreview?.current;
            let start = Math.max(0, end - (spectral ? this.spectrumWindowPoints : this.windowPoints));
            let rate = 0;
            if (spectral) {
                const window = this.spectrumWindow(start, end);
                start = window.start; rate = window.rate;
            }
            const bounds = cwt ? null : timeBounds(frames, start, end, !spectral && this.historyOrdinal == null && this.windowPoints);
            if (spectral) {
                if (!preview) this.updateSpectra(start, end, bounds, rate, synchronousSpectrum);
                this.frequencyRate = this.spectrumKey ? this.spectrumRate : rate;
            }
            if (cwt && !freezeWavelet && !preview) this.updateWavelet(start, end);
            // Replacing a running job does not change an already displayed heatmap.
            const waveletStatus = cwt && !wavelet.hasWaveletCoefficients(cwt.snapshot?.result)
                ? cwt.request ? 'pending' : cwt.message : '';
            const input = cwt ? [cwt.snapshot?.key, waveletStatus, cwt.error] :
                spectral ? [this.spectrumKey, this.frequencyRate, !!this.spectrumRequest] :
                [frames.version, start, end, bounds.first, bounds.last];
            const { x: xZoom, y: yZoom } = this.zoom ?? {};
            const key = [...input, width, height, xy && xZoom, xy && yZoom].join('|');
            if (!preview && (this.dataKey !== key || synchronousSpectrum && xy && !spectral && this.trajectoryResultKey !== key)) {
                let repaint = true;
                if (xy && !spectral) {
                    const viewport = [...(xZoom ?? [s.xAuto ? null : s.xMin, s.xMax]),
                        ...(yZoom ?? [s.yAuto ? null : s.yMin, s.yMax])];
                    const pairs = s.pairs.filter(p => p.visible);
                    const backend = this.spectrumPool?.backend;
                    if (!synchronousSpectrum && pairs.length && backend?.session && backend.supportsAnalysis({ kind: 'trajectory' })) {
                        if (backend.state === 'bound') this.requestTrajectory(frames, pairs, start, end, viewport, key, bounds);
                        repaint = false;
                    } else if (S.workspaceTrajectoryEnabled && this.spectrumPool?.available && !this.trajectoryUnavailable &&
                        !synchronousSpectrum && !this.isPaused && this.historyOrdinal == null && pairs.length &&
                        end - start >= 32768 && (end - start) * (1 + 2 * pairs.length) * 8 <= 32 * 1048576 &&
                        frames.copyTimestamps && frames.forEachFinitePair && !frames.segments) {
                        this.requestTrajectory(frames, pairs, start, end, viewport, key);
                        repaint = false;
                    } else {
                        this.cancelTrajectory();
                        this.traces = pairs.map(p => this.buildTrajectory(frames, p, start, end, sameNativePacket(frames, p)
                            ? { last: this.historyOrdinal == null ? Infinity : bounds.last } : bounds,
                        Math.max(128, width * 3), viewport, height / width, this.windowPoints));
                        this.trajectoryResultKey = key;
                        this.trajectoryBackend = 'cpu';
                    }
                }
                else if (!xy && !cwt) {
                    this.updateHistogram(frames, start, end, bounds, key, synchronousSpectrum);
                }
                this.dataKey = key;
                if (repaint) this.paintKey = null;
            }
            const paintKey = [width, height, this.windowPoints, this.historyOrdinal, xZoom, yZoom, animatedBounds || null].join('|');
            if (this.paintKey === paintKey) {
                if (cwt?.snapshot) {
                    this.waveletAxisLiveTime = cwt.snapshot.liveTime;
                    const retained = cwt.snapshot.retained;
                    if (this.waveletTimeBounds?.[0] !== retained[0] || this.waveletTimeBounds?.[1] !== retained[1]) {
                        this.waveletTimeBounds = retained;
                        this.xScrollBar.update();
                    }
                }
                return;
            }
            this.paintKey = paintKey;
            const yFormat = readAxisNumberFormat(s, 'y');
            const digits = yFormat.mode === 'decimal' ? yFormat.decimalPlaces : yFormat.significantDigits;
            const customY = customAxisNumberFormat(yFormat);
            const axisMargin = customY ? Math.max(61, (digits + 7) * 6 + 5) : 61;
            const yGutter = Math.min(axisMargin + labelWidth(cwt ? ' Hz' : this.phaseSuffix), width * (customY ? .4 : .25));
            let top = Math.min(29, height * .15), left = Math.min(25, width * .12);
            const footerHeight = this.historyOrdinal == null ? 22 : 36;
            let right = Math.max(left + 1, width - yGutter), bottom = Math.max(top + 1, height - footerHeight);
            svg.setAttribute('viewBox', [0, 0, width, height].join(' '));
            svg.replaceChildren();
            node(svg, 'rect', { width, height, fill: background });
            let range;
            this.yScale = 'linear';
            if (spectral) range = this.spectrumRange();
            else if (xy) range = this.extentForXY();
            else range = cwt ? this.waveletRange() : this.histogramRange();
            if (xy && !spectral && s.equalAspect) {
                const expanded = equalRanges(range, right - left, bottom - top);
                // Fit the unzoomed ranges. Fixed axes keep their configured bounds.
                for (const [axis, auto] of [[0, s.xAuto], [2, s.yAuto]]) {
                    if (auto || expanded[axis] === range[axis]) continue;
                    const span = fraction(range[axis + 1], expanded[axis], expanded[axis + 1]) -
                        fraction(range[axis], expanded[axis], expanded[axis + 1]);
                    if (axis === 0) { const margin = (right - left) * (1 - span) / 2; left += margin; right -= margin; }
                    else { const margin = (bottom - top) * (1 - span) / 2; top += margin; bottom -= margin; }
                    expanded[axis] = range[axis]; expanded[axis + 1] = range[axis + 1];
                }
                range = expanded;
            }
            // Apply the viewport after layout so zooming cannot resize the panel's
            // plot area or move the mouse between the horizontal and vertical bands.
            if (xy && !spectral && this.zoom)
                range = [...(xZoom ?? range.slice(0, 2)), ...(yZoom ?? range.slice(2))];
            if (animatedBounds) {
                range = animatedBounds;
                this.yScale = this.viewport.boundsPreview.scales[2];
            }
            this.range = range;
            this.area = { top, left, right, bottom, width: right - left, height: bottom - top };
            const defs = node(svg, 'defs'), clip = node(defs, 'clipPath', { id: this.clipId });
            node(clip, 'rect', { x: left, y: top, width: right - left, height: bottom - top });
            if (!cwt) this.axes();
            const group = node(svg, 'g', { 'clip-path': 'url(#' + this.clipId + ')', ...(cwt && { 'data-wavelet-heatmap': '' }) });
            if (cwt) {
                this.waveletDrawSnapshot = cwt.displaySnapshot(this.zoom?.x || animatedBounds ? range.slice(0, 2) : null, true);
                this.drawWavelet(group);
                if (!this.showingStft && s.showEdgeHatching) {
                    this.drawWaveletReference(defs);
                    this.drawWaveletNyquistBand();
                }
                this.axes();
                if (this.waveletDrawSnapshot && (cwt.error || this.waveletDrawSnapshot.resolutionKey !== cwt.resolutionKey)) {
                    const message = cwt.error || '正在按新分辨率计算…';
                    const notice = label(svg, left + 4, top + 14, '显示上次结果 · ' + message,
                        { 'font-size': 10, fill: '#ffd783', stroke: background, 'stroke-width': 3, 'paint-order': 'stroke' });
                    node(notice, 'title', {}, message);
                } else if (this.waveletDrawSnapshot?.tiled && cwt.backfilling) {
                    label(svg, left + 4, top + 14, '正在回填小波历史…',
                        { 'font-size': 10, fill: '#ffd783', stroke: background, 'stroke-width': 3, 'paint-order': 'stroke' });
                }
            }
            else if (spectral) this.drawSpectrum(group);
            else if (xy) this.drawXY(group);
            else this.drawHistogram(group);
            if (this.historyOrdinal != null) {
                const order = frames.orderAt?.(end - 1), markers = this.navigationMarkers;
                const current = markers?.matches?.[markers.currentMatch];
                const stamp = current && order >= current.startOrder && order <= current.endOrder ? ' · 当前搜索命中' :
                    markers?.timeOrder != null && markers.timeOrder === order ? ' · 时间定位' : '';
                label(svg, left, bottom + 30, '历史样点 ' + end + ' / ' + frames.length + stamp);
            }
            this.overlay = node(svg, 'g', { 'pointer-events': 'none', 'data-overlay': '' });
            this.drawOverlay();
            this.updateScrollbars();
            this.completedDraws++;
            if (!preview) this.latencyPaint = this.latencyReady(true);
        }
        latencyReady(painted = false) {
            if (this.wavelet) {
                const snapshot = painted ? this.waveletDrawSnapshot : this.spectrogram.snapshot;
                const cached = !painted && this.spectrogram.liveProgress;
                if (cached && !(snapshot?.validColumnEnd >= cached.position)) return [{ id: 'stft', ...cached }];
                return [{ id: 'stft', position: snapshot?.validColumnEnd, wall: snapshot?.validColumnTime, at: snapshot?.readyAt }];
            }
            if (this.spectral) return this.spectra.map(spectrum => {
                const window = this.spectrumProgress?.get(spectrum.pair);
                return { id: spectrum.pair.id ?? `${spectrum.pair.x}/${spectrum.pair.y}`,
                    position: spectrum.blocks > 0 ? window?.ordinal : undefined,
                    wall: spectrum.lastPairedTime ?? window?.bounds.last, at: this.latencySpectrumReadyAt };
            });
            if (this.histogram) {
                const input = this.histogram.latencyInput;
                return [{ id: 'histogram', position: this.histogram.matched + this.histogram.missed > 0 ? input?.order : undefined,
                    wall: input?.time, at: input?.at }];
            }
            return (this.traces ?? []).map(({ pair, points }) => {
                const time = points.at(-1)?.time;
                return { id: pair.id ?? `${pair.x}/${pair.y}`, position: time, wall: time };
            });
        }
        latencyProgress() {
            const mode = this.type === 'wavelet' || this.type === 'xy' ? this.settings.viewMode : this.type;
            const live = this.visible && !this.disposed && !this.isPaused && this.historyOrdinal == null && !this.drag &&
                !this.viewport.wheelZoom &&
                (!this.wavelet || this.showingStft && (!this.zoom?.x || Number.isFinite(this.waveletFollowFrom)));
            if (!live) return { mode, live, tracks: [] };
            const painted = new Map((this.latencyPaint ?? []).map(point => [point.id, point]));
            const tracks = this.latencyReady().map(point => ({ id: point.id, ready: point.position, readyAt: point.at,
                painted: painted.get(point.id)?.position, paintedAt: painted.get(point.id)?.wall,
                paintedReadyAt: painted.get(point.id)?.at }));
            const eligible = this.spectrogram?.requestedWindow?.eligibleColumnEnd;
            if (this.wavelet) tracks[0].eligible = eligible;
            const pending = this.spectrumRequest || this.trajectoryRequest || this.histogram?.pending ||
                this.spectrogram?.request || this.wavelet && Number.isFinite(eligible) && !(tracks[0].ready >= eligible);
            const status = !this.frames.length ? 'no-input' : this.wavelet && !Number.isFinite(eligible) ? 'window'
                : pending ? 'analysis' : tracks.some(track => Number.isFinite(track.ready)) ? 'current' : 'no-result';
            return { mode, revision: this.spectrogram?.resolutionKey, live, status, tracks };
        }
        px(x) {
            if (this.range[0] === this.range[1]) return this.area.left;
            return this.area.left + axisFraction(x, this.range[0], this.range[1]) * this.area.width;
        }
        xAt(ratio) {
            const [min, max] = this.range;
            return min === max ? min : axisValueAtFraction(ratio, min, max);
        }
        yAt(ratio) {
            const [, , min, max] = this.range;
            return axisValueAtFraction(ratio, min, max, this.yScale);
        }
        py(y) {
            const [, , min, max] = this.range;
            const ratio = axisFraction(this.yScale === 'linear' ? y : Math.max(min, y), min, max, this.yScale);
            return this.area.bottom - ratio * this.area.height;
        }
        coords(x, y) {
            const a = this.area;
            return [this.xAt((x - a.left) / a.width), this.yAt((a.bottom - y) / a.height)];
        }
        axes() {
            const { range: r, area: a, svg, settings: s } = this;
            const xFormat = readAxisNumberFormat(s, 'x'), yFormat = readAxisNumberFormat(s, 'y');
            const digits = xFormat.mode === 'decimal' ? xFormat.decimalPlaces : xFormat.significantDigits;
            const labelSpacing = customAxisNumberFormat(xFormat)
                ? Math.max(90, (digits + 7) * (this.type === 'histogram' && s.mode !== 'fixed' ? 14 : 7)) : 90;
            const nx = clamp(Math.floor(a.width / labelSpacing), 1, 12), ny = clamp(Math.floor(a.height / 42), 1, 8);
            const grid = { stroke: '#34383b', 'stroke-width': 1, ...(this.wavelet && { 'stroke-opacity': .5 }) };
            const xy = this.type === 'xy', yLabelX = a.right + 6, xTicks = [];
            const marks = ['M' + a.left + ' ' + a.bottom + 'H' + a.right + 'V' + a.top];
            const ySuffix = this.wavelet ? ' Hz' : this.phaseSuffix || (!xy && s.scale === 'percent' ? '%' : '');
            const yLabels = tickLabels(Array.from({ length: ny + 1 }, (_, i) => this.yAt(i / ny)), yFormat, this.logGain ? 3 : 6);
            for (let i = 0; i <= ny; i++) {
                const y = a.bottom - a.height * i / ny;
                node(svg, 'line', { x1: a.left, x2: a.right, y1: y, y2: y, ...grid });
                if (yLabels[i] === yLabels[i - 1]) continue;
                marks.push('M' + a.right + ' ' + y + 'h-4');
                label(svg, yLabelX, y, yLabels[i] + ySuffix,
                    { 'text-anchor': 'start', 'dominant-baseline': 'central', fill: '#aaaaaa', 'font-size': 10 });
            }
            const timeAxis = this.wavelet ? layoutTimeAxisTicks(r[0], r[1], a.width, labelWidth,
                { numberFormat: xFormat, previous: this.timeTickScale }) : null;
            if (timeAxis) {
                this.timeTickScale = timeAxis.scale;
                node(svg, 'line', { x1: a.left, x2: a.left, y1: a.top, y2: a.bottom, ...grid });
                for (const { x } of timeAxis.ticks) {
                    if (x == null) continue;
                    node(svg, 'line', { x1: a.left + x, x2: a.left + x, y1: a.top, y2: a.bottom, ...grid });
                }
            } else if (xy || this.wavelet) {
                const divisions = this.spectral ? Math.min(5, nx) : nx;
                const last = r[0] === r[1] ? 0 : divisions;
                const positions = Array.from({ length: last + 1 }, (_, i) => {
                    const value = this.xAt(i / divisions);
                    return this.spectral && !this.mixedSpectrumRates ? this.binToAxis(Math.round(this.axisToBin(value))) : value;
                }).filter((value, i, values) => value >= r[0] && value <= r[1] && value !== values[i - 1]);
                const values = positions.map(value => {
                    if (!this.spectral) return value;
                    const bin = this.axisToBin(value);
                    return this.frequencyAtBin(this.mixedSpectrumRates ? bin : Math.round(bin));
                });
                const hz = this.spectral && this.frequencyUnit === 'Hz', bins = this.spectral && !hz;
                const xLabels = hz ? values.map(value => formatPlotAxisCoordinate(value, xFormat))
                    : bins ? values.map(String) : tickLabels(values, xFormat);
                for (const [i, value] of positions.entries()) {
                    const x = this.px(value), text = xLabels[i] + (hz ? ' Hz' : this.wavelet ? ' s' : '');
                    node(svg, 'line', { x1: x, x2: x, y1: a.top, y2: a.bottom, ...grid });
                    xTicks.push({ x: x - a.left, pixels: labelWidth(text), text });
                }
            } else {
                const [first, end] = visibleHistogramBins(this.histogram.bins.length, r);
                const step = Math.max(1, Math.ceil((end - first) / nx));
                const maxChars = Math.max(1, Math.floor((a.width / Math.ceil((end - first) / step) - 6) / 7));
                for (let i = first; i < end; i += step) {
                    const center = (Math.max(i, r[0]) + Math.min(i + 1, r[1])) / 2;
                    const x = this.px(center), value = this.histogram.bins.label(i);
                    node(svg, 'line', { x1: x, x2: x, y1: a.top, y2: a.bottom, ...grid });
                    const text = value.length <= maxChars ? value : value.slice(0, maxChars - 1) + '…';
                    xTicks.push({ x: x - a.left, pixels: labelWidth(text), text });
                }
            }
            for (const { left, text } of timeAxis?.ticks ?? layoutAxisTickLabels(xTicks, a.width))
                label(svg, a.left + left, a.bottom + 3, text,
                    { 'dominant-baseline': 'text-before-edge', fill: '#aaaaaa', 'font-size': 10 });
            path(svg, marks, { fill: 'none', stroke: '#888' });
        }
        drawWavelet(group) {
            const job = this.heatmap, snapshot = this.waveletDrawSnapshot, { settings: s, frames, svg } = this;
            const mode = this.heatmapMode, phase = mode === 'phase', signed = mode === 'signed';
            const name = channelLabel(frames, s.channel);
            const sourceColor = this.getChannelColor(s.channel) || '#ffffff';
            const header = (this.showingStft ? phase ? '相谱图' : '频谱图' : phase ? '小波相位图' : signed ? '有符号系数图' : '小波幅度图') + ' · ' + name;
            const maxChars = Math.max(6, Math.floor((this.area.width - (this.area.width > 300 ? 120 : 0)) / 12));
            const heading = label(svg, this.area.left, 14, header.length > maxChars ? header.slice(0, maxChars - 1) + '…' : header,
                { fill: '#d1d5db', 'font-size': 11 });
            node(heading, 'title', {}, header);
            if (!snapshot || !wavelet.hasWaveletCoefficients(snapshot.result)) {
                this.empty(job.error ? '计算失败 · ' + job.error : job.request || (!snapshot && job.snapshot) ?
                    this.showingStft ? '正在计算 STFT…' : '正在计算小波变换…' : job.message,
                job.error ? {} : { 'data-heatmap-idle': '' });
                return;
            }
            const linearPhase = phase && this.showingStft;
            if (!this.waveletColors || this.waveletColors.sourceColor !== sourceColor || this.waveletColors.mode !== mode ||
                this.waveletColors.linearPhase !== linearPhase)
                this.waveletColors = { sourceColor, mode, linearPhase, palette: wavelet.waveletPalette(sourceColor, mode, linearPhase) };
            const { palette } = this.waveletColors;
            const scale = wavelet.heatmapColorScale(this, snapshot, phase);
            const { left, top, width, height, right } = this.area;
            const legendWidth = Math.min(100, width * .2);
            const lower = signed && !scale.manual ? -scale.max : scale.min;
            if (width > 300 && (phase || (signed ? scale.max > lower : scale.max > 0))) {
                const legend = node(svg, 'g', { 'aria-label': phase ? '从负半周到正半周' : signed ? '有符号系数色标' : '幅度色标' });
                const ramp = this.waveletRamp;
                const rangeKey = signed && scale.manual ? lower + '/' + scale.max : '';
                if (ramp?.palette === palette && ramp.width === legendWidth && ramp.right === right && ramp.rangeKey === rangeKey)
                    legend.appendChild(ramp.group);
                else {
                    const group = node(legend, 'g');
                    for (let i = 0, steps = signed ? 33 : 32; i < steps; i++) {
                        const fraction = i / (steps - 1);
                        const index = phase ? palette.length - 64 + (32 + Math.round(fraction * 64)) % 64 :
                            signed ? wavelet.signedColorIndex(lower + fraction * (scale.max - lower), scale) :
                                Math.round(fraction * (palette.length - 1));
                        const color = palette[index];
                        node(group, 'rect', { x: right - legendWidth + i * legendWidth / steps, y: 7,
                            width: legendWidth / steps + .15, height: 6, fill: 'rgb(' + color.join(',') + ')' });
                    }
                    this.waveletRamp = { palette, width: legendWidth, right, group, rangeKey };
                }
                const unit = s.phaseUnit === 'degrees' ? '180°' : 'π';
                label(legend, right - legendWidth - 4, 14, phase ? '−' + unit : formatAxisValue(lower),
                    { 'text-anchor': 'end', 'font-size': 10 });
                label(legend, right + 4, 14, phase ? '+' + unit : formatAxisValue(scale.max), { 'font-size': 10 });
                if (phase && scale.manual && top >= 26)
                    label(svg, right, 25, '亮度幅度 ' + formatAxisValue(lower) + '–' + formatAxisValue(scale.max),
                        { 'text-anchor': 'end', 'font-size': 9, 'data-wavelet-brightness-scale': '' });
            }
            let canvas, painted = false;
            const resident = snapshot.result.resident;
            if (resident?.active) {
                canvas = this.waveletGpuCanvas ??= svg.ownerDocument.createElement('canvas');
                try {
                    painted = resident.paint(canvas, wavelet.heatmapPixelGrid(this, snapshot),
                        wavelet.packedPalette(palette), scale, snapshot.result, phase, this.waveletGpuLost ??= () => {
                            if (!this.disposed) { this.paintKey = null; this.invalidateData(); }
                        });
                } catch { resident.release(); }
                if (!painted) {
                    try { job.cpuDisplayOnly = !canvas.getContext('webgpu'); }
                    catch { job.cpuDisplayOnly = true; }
                }
            }
            if (!painted && snapshot.result.engine === 'v2') {
                canvas = this.paintV2Heatmap(snapshot, mode, palette, scale);
                painted = Boolean(canvas);
            }
            if (!painted) canvas = this.waveletCanvas ??= svg.ownerDocument.createElement('canvas');
            if (painted || wavelet.paintHeatmap(this, snapshot, mode, palette, canvas, scale)) {
                const bounds = [left, top, width, height].join('|');
                if (this.waveletLayer?.bounds === bounds && this.waveletLayer.canvas === canvas) group.appendChild(this.waveletLayer.element);
                else {
                    const element = node(group, 'foreignObject', { x: left, y: top, width, height,
                        'pointer-events': 'none', 'data-wavelet-canvas': '' });
                    canvas.style.cssText = 'display:block;width:100%;height:100%;image-rendering:pixelated';
                    element.appendChild(canvas);
                    this.waveletLayer = { bounds, canvas, element };
                }
                return;
            }
            this.drawWaveletTiles(group, snapshot, mode, palette, scale);
        }
        paintV2Heatmap(snapshot, mode, palette, scale) {
            if (!S.workspaceHeatmapModule || this.area.width * Math.min(512, this.area.height) <
                Math.max(131072, 2 * snapshot.result.magnitude.length)) return null;
            const fallback = () => {
                this.waveletV2Gpu?.dispose();
                this.waveletV2Gpu = null;
                if (!this.disposed) { this.paintKey = null; this.invalidateData(false); }
            };
            if (this.waveletV2Gpu === undefined) {
                this.waveletV2Gpu = null;
                const canvas = this.svg.ownerDocument.createElement('canvas');
                import(S.workspaceHeatmapModule).then(module => module.createWorkspaceHeatmap(canvas, fallback)).then(renderer => {
                    if (this.disposed) renderer?.dispose();
                    else if (renderer) {
                        this.waveletV2Gpu = renderer;
                        this.paintKey = null;
                        this.invalidateData(false);
                    }
                }).catch(fallback);
            }
            const gpu = this.waveletV2Gpu;
            if (!gpu) return null;
            try {
                if (gpu.paint(wavelet.heatmapPixelGrid(this, snapshot),
                    wavelet.heatmapCellColors(snapshot, mode, palette, scale), snapshot.result.columns)) return gpu.canvas;
            } catch { fallback(); }
            return null;
        }
        drawWaveletTiles(group, snapshot, mode, palette, scale) {
            const tiles = node(group, 'g', { 'data-wavelet-tiles': '', 'shape-rendering': 'crispEdges' });
            for (const [color, paths] of wavelet.heatmapPaths(this, snapshot, mode, palette, scale))
                path(tiles, paths.map(tilePath), { fill: 'rgb(' + color.join(',') + ')' });
        }
        drawWaveletReference(defs) {
            const snapshot = this.waveletDrawSnapshot;
            const areas = snapshot && wavelet.heatmapReferenceAreas(this, snapshot, this.settings.viewMode === 'phase');
            if (!areas?.length) return;
            const id = this.clipId + '-wavelet-reference';
            const pattern = node(defs, 'pattern', { id, width: 6, height: 6, patternUnits: 'userSpaceOnUse' });
            node(pattern, 'path', { d: 'M-1 1L1 -1M0 6L6 0M5 7L7 5', stroke: '#d4e8fa', 'stroke-opacity': .32 });
            const reference = node(this.svg, 'path', { d: areas.map(tilePath).join(''), fill: 'url(#' + id + ')',
                'clip-path': 'url(#' + this.clipId + ')', 'pointer-events': 'none', 'data-wavelet-reference': '' });
            node(reference, 'title', {}, '时域延拓策略：' + waveletExtensionLabels.get(this.settings.edgeExtension) + '，斜纹区域的系数仅供参考');
        }
        drawWaveletNyquistBand() {
            const snapshot = this.waveletDrawSnapshot;
            if (!snapshot?.result.frequencies.length) return;
            const start = Math.max(this.range[2], snapshot.result.highBandStart);
            const end = Math.min(this.range[3], snapshot.result.frequencies.at(-1));
            if (!(end > start)) return;
            const top = this.py(end), bottom = this.py(start);
            const left = snapshot.presentation ? this.px(Math.max(this.range[0], snapshot.coverage[0])) : this.area.left;
            const right = snapshot.presentation ? this.px(Math.min(this.range[1], snapshot.coverage[1])) : this.area.right;
            if (!(right > left)) return;
            const band = node(this.svg, 'rect', { x: left, y: top, width: right - left, height: bottom - top,
                fill: '#b6d4eb', 'fill-opacity': .12, 'pointer-events': 'none', 'data-wavelet-nyquist-band': '' });
            node(band, 'title', {}, '浅色区域接近 Nyquist 频率，小波的高频侧响应受限');
        }
        drawSpectrum(group) {
            const s = this.settings, { left, right } = this.area;
            const firstRef = this.axisToBin(this.range[0]), lastRef = this.axisToBin(this.range[1]);
            const preferredSize = this.fftSize;
            const wrapThreshold = this.maxSpectrumPhaseStep;
            const peaks = [], showPeaks = this.gainSpectrum || this.phaseSpectrum;
            let legendX = left, found = false, complete = false;
            for (const spectrum of this.spectra) {
                const { pair, values, blocks, recovered, samples, fftSize, xDominantBin, yDominantBin } = spectrum;
                const name = channelLabel(this.frames, pair.x) + ' / ' + channelLabel(this.frames, pair.y);
                const segment = fftSize + ' 点/段';
                if (legendX < right - 36) {
                    node(node(this.svg, 'line', { x1: legendX, y1: 12, x2: legendX + 12, y2: 12,
                        stroke: pair.color, 'stroke-width': 2 }), 'title', {},
                    name + ' · ' + segment + ' · ' + blocks + ' 段 · 补点 ' + recovered + '/' + samples);
                    const caption = blocks >= 2 && fftSize !== preferredSize ? name + ' · ' + segment : name;
                    label(this.svg, legendX + 16, 16, caption);
                    legendX += 28 + caption.length * 7;
                }
                complete ||= blocks >= 2;
                const stride = this.spectrumBin(1, spectrum);
                const first = Math.max(this.logFrequency ? 1 : 0, Math.floor(firstRef / stride));
                const end = Math.min(values.length - 1, Math.ceil(lastRef / stride));
                const line = [], dots = [];
                let last = NaN;
                for (let bin = first; bin <= end; bin++) {
                    const value = values[bin];
                    if (!finite(value)) { last = NaN; continue; }
                    found = true;
                    const x = pixel(this.px(this.binToAxis(bin * stride))), y = pixel(this.py(value));
                    const wraps = Math.abs(value - last) > wrapThreshold;
                    if (s.traceMode !== 'points') line.push((finite(last) && !wraps ? 'L' : 'M') + x + ' ' + y);
                    if (s.traceMode !== 'line' || !finite(last) && !finite(values[bin + 1])) dots.push(dot(x, y, 1.7));
                    last = value;
                }
                path(group, line, { fill: 'none', stroke: pair.color, 'stroke-width': 1.4 });
                path(group, dots, { fill: pair.color });
                if (showPeaks) {
                    for (const [axis, bin] of [['x', xDominantBin], ['y', yDominantBin]]) {
                        if (bin == null || this.logFrequency && bin === 0) continue;
                        const refBin = bin * stride, position = this.binToAxis(refBin);
                        if (position < this.range[0] || position > this.range[1]) continue;
                        const radius = axis === 'y' && xDominantBin === yDominantBin ? 6.5 : 4;
                        const valid = finite(values[bin]);
                        const y = valid ? this.py(values[bin]) : this.area.bottom - 8;
                        if (y < this.area.top || y > this.area.bottom) continue;
                        peaks.push({ axis, radius, channel: pair[axis], color: this.getChannelColor(pair[axis]) ?? pair.color,
                            x: this.px(position), y, frequency: this.frequencyAtBin(refBin), value: values[bin], valid });
                    }
                }
            }
            if (peaks.length) {
                const { frequencyUnit } = this, yFormat = readAxisNumberFormat(s, 'y'), xFormat = readAxisNumberFormat(s, 'x');
                const unit = this.phaseSuffix || (this.gainInDb ? ' dB' : '');
                for (const { axis, radius, channel, color, x, y, frequency, value, valid } of peaks) {
                    const marker = node(group, 'circle', { cx: x, cy: y, r: radius, fill: 'none',
                        stroke: color, 'stroke-width': 1.7, 'data-spectrum-peak': axis });
                    if (!valid) marker.setAttribute('stroke-dasharray', '2 2');
                    node(marker, 'title', {}, axis.toUpperCase() + ' 主频 · ' + channelLabel(this.frames, channel) + ' · ' +
                        formatAxisValue(frequency, xFormat) + ' ' + frequencyUnit + ' · ' +
                        (valid ? formatAxisValue(value, yFormat) + unit : '该频点暂无有效谱值'));
                }
            }
            if (!found) {
                const message = !this.spectrumKey && this.spectrumRequest ? '正在计算频谱…' :
                    complete ? '当前频段没有有效谱值' : '至少需要 2 段完整的配对样本';
                this.empty(message);
            }
        }
        drawXY(group) {
            const { area: a, settings: s, svg } = this;
            this.hitPoints = [];
            let legendX = a.left, available = 0;
            for (const { pair, points, samples } of this.traces ?? []) {
                const line = [], solid = [], hollow = [];
                const name = channelLabel(this.frames, pair.x) + ' / ' + channelLabel(this.frames, pair.y);
                if (legendX < a.right - 36) {
                    const marker = node(svg, 'line', { x1: legendX, y1: 12, x2: legendX + 12, y2: 12, stroke: pair.color, 'stroke-width': 2 });
                    node(marker, 'title', {}, name);
                    label(svg, legendX + 16, 16, name);
                    legendX += 28 + name.length * 7;
                }
                let previous;
                if (s.traceMode !== 'points') for (const p of points) {
                    const begin = p.move || !previous || previous.segment !== p.segment;
                    line.push((begin ? 'M' : 'L') + pixel(this.px(p.x)) + ' ' + pixel(this.py(p.y)));
                    previous = p;
                }
                previous = null;
                const occupied = new Set();
                for (let i = 0; i < samples.length; i++) {
                    const p = samples[i], x = pixel(this.px(p.x)), y = pixel(this.py(p.y));
                    const begin = !previous || previous.segment !== p.segment;
                    if (x >= a.left - 3 && x <= a.right + 3 && y >= a.top - 3 && y <= a.bottom + 3) {
                        const isolated = begin && samples[i + 1]?.segment !== p.segment;
                        let marker = s.traceMode !== 'line' || isolated;
                        if (p.recovered && !marker) {
                            const neighbor = !begin ? previous : samples[i + 1];
                            const separation = neighbor && Math.hypot(x - this.px(neighbor.x), y - this.py(neighbor.y)) /
                                Math.max(1, Math.abs(p.seq - neighbor.seq));
                            const cell = Math.floor(x / 7) + ',' + Math.floor(y / 7);
                            if (separation >= 6 && !occupied.has(cell)) { marker = true; occupied.add(cell); }
                        }
                        if (marker) (p.recovered ? hollow : solid).push(dot(x, y, p.recovered ? 1.9 : 2.5));
                        this.hitPoints.push({ x, y, p, name, color: pair.color });
                    }
                    previous = p;
                }
                path(group, line, { fill: 'none', stroke: pair.color, 'stroke-width': 1.4, 'stroke-linejoin': 'round' });
                path(group, solid, { fill: pair.color });
                path(group, hollow, { fill: background, stroke: pair.color, 'stroke-width': 1.25 });
                available += points.length;
            }
            if (!available) this.empty('当前窗口没有可配对的有效样本');
        }
        drawHistogram(group) {
            const { histogram: h, area: a, settings: s, svg, range } = this;
            const [first, end] = visibleHistogramBins(h.counts.length, range);
            const bars = [], width = this.px(1) - this.px(0), gap = Math.min(5, width * .08);
            for (let i = first; i < end; i++) {
                if (!h.counts[i]) continue;
                const y = pixel(this.py(s.scale === 'percent' ? h.percent(i) : h.counts[i]));
                const x = pixel(this.px(i) + gap / 2), right = pixel(this.px(i + 1) - gap / 2);
                bars.push('M' + x + ' ' + pixel(this.py(0)) + 'V' + y + 'H' + right + 'V' + pixel(this.py(0)) + 'Z');
            }
            path(group, bars, { fill: s.color });
            label(svg, a.left, 16, '已归类 ' + h.matched + '  ·  未匹配 ' + h.missed + '  ·  无效 ' + h.invalid);
            if (!(h.matched || h.missed || h.invalid)) this.empty('当前窗口没有样本');
        }
        empty(message, attributes = {}) {
            label(this.svg, (this.area.left + this.area.right) / 2, (this.area.top + this.area.bottom) / 2,
                message, { 'text-anchor': 'middle', fill: '#9ca3af', ...attributes });
        }
        interactionAxis(axis) {
            if (!this.range) return null;
            if (axis === 'x') return { view: this.range.slice(0, 2), base: this.horizontalZoomLimits() };
            const view = this.range.slice(2);
            return { view, base: this.yZoomBase ?? view, scale: this.yScale };
        }
        horizontalZoomLimits() {
            if (this.spectral) return this.spectrumXBounds();
            if (this.wavelet) return this.waveletTimeBounds;
            if (this.histogram) return [0, this.histogram.bins.length];
            return this.xZoomBase ?? this.range?.slice(0, 2);
        }
        applyZoom(bounds) {
            this.setZoom(bounds.slice(0, 2), bounds.length === 4 ? bounds.slice(2) : null);
        }
        setZoom(x = null, y = null, navigationMode, animated = false) {
            if (!animated) this.viewport.cancelWheelZoom(false);
            const preview = Boolean(this.viewport.wheelZoom);
            const keepX = Boolean(this.wavelet && this.zoom?.x && x === this.zoom.x && !navigationMode);
            if (keepX) x = this.range.slice(0, 2);
            if (this.wavelet && !x && y && this.settings.freezeXOnZoom && !this.zoom?.x) x = this.range.slice(0, 2);
            const limits = x && this.horizontalZoomLimits();
            if (limits) x = [Math.max(x[0], limits[0]), Math.min(x[1], limits[1])];
            if ([x, y].some(range => range && (!range.every(finite) || !(range[0] < range[1])))) return;
            if (x && !this.wavelet && limits && x[0] === limits[0] && x[1] === limits[1]) x = null;
            if (this.wavelet && !keepX) {
                const snapshot = this.waveletDrawSnapshot ?? this.heatmap.snapshot;
                const follow = navigationMode ? navigationMode === 'follow' :
                    !this.isPaused && !this.settings.freezeXOnZoom && this.historyOrdinal == null && (!this.zoom?.x || finite(this.waveletFollowFrom));
                this.waveletFollowFrom = follow && x ? this.waveletAxisLiveTime : null;
                if (snapshot && x) {
                    const span = (wavelet.maxWaveletWindowPoints - 1) / snapshot.rate;
                    if (x[1] - x[0] > span) x = [x[1] - span, x[1]];
                }
                if (navigationMode) this.historyOrdinal = null;
                if (!preview && x && !this.showingStft) this.wavelet.discardPending();
                else if (!preview && !x && this.zoom?.x) { this.heatmap.resumeFullWindow(); this.waveletDrawSnapshot = null; }
            }
            this.xZoomBase = x ? this.xZoomBase ?? limits : null;
            this.yZoomBase = y ? this.yZoomBase ?? this.range.slice(2) : null;
            this.yZoomScale = y ? this.yScale : null;
            this.zoom = x || y ? { x: keepX ? this.zoom.x : x, y } : null;
            this.invalidateData(!preview);
        }
        down(e, p) {
            this.drag = { ...p, pan: Boolean(e.shiftKey && this.wavelet && this.zoom?.x) };
            this.pointer = p; this.svg.focus?.({ preventScroll: true });
        }
        move(e) {
            this.pointer = this.viewport.point(e);
            if (this.wavelet) { this.overlayDirty = true; this.invalidateData(false); }
            else this.drawOverlay();
        }
        drawOverlay() {
            this.overlayDirty = false;
            const p = this.pointer;
            if (!this.overlay) return;
            this.overlay.replaceChildren();
            if (!p) return;
            if (this.drag && !this.drag.pan) {
                node(this.overlay, 'rect', { x: Math.min(p.x, this.drag.x), y: Math.min(p.y, this.drag.y),
                    width: Math.abs(p.x - this.drag.x), height: Math.abs(p.y - this.drag.y),
                    fill: accent, 'fill-opacity': .16, stroke: accent, 'stroke-dasharray': '4 3' });
            } else if (p.inside) this.hover(p);
        }
        up(e) {
            const p = this.viewport.point(e), start = this.drag;
            if (!start) return;
            this.drag = null; this.pointer = p; this.drawOverlay();
            if (start.pan && p && this.zoom?.x && this.waveletTimeBounds) {
                const [first, last] = this.range, span = last - first;
                const [min, max] = this.waveletTimeBounds;
                const next = clamp(first - (p.rawX - start.rawX) * span / this.area.width, min, Math.max(min, max - span));
                const bounds = [next, next + span, ...this.range.slice(2)];
                this.animateView(bounds, () => this.setZoom(bounds.slice(0, 2), this.zoom?.y,
                    bounds[1] >= max ? 'follow' : 'history'));
                return;
            }
            const rect = p && plotSelectionFractions(start.x, start.y, p.x, p.y, this.area);
            if (rect) {
                const bounds = [this.xAt(rect[0]), this.xAt(rect[1]), this.yAt(rect[2]), this.yAt(rect[3])];
                this.animateView(bounds, () => this.applyZoom(bounds));
            }
            else if (this.wavelet) this.invalidateData();
        }
        hoverSpectrum(p) {
            const { left, right, top, bottom } = this.area;
            const [axis, cursorY] = this.coords(p.x, p.y);
            const xFormat = readAxisNumberFormat(this.settings, 'x'), yFormat = readAxisNumberFormat(this.settings, 'y');
            const reference = this.axisToBin(axis), minBin = this.logFrequency ? 1 : 0;
            const unit = this.phaseSuffix || (this.gainInDb ? ' dB' : '');
            const yDigits = this.logGain ? 4 : 6;
            const onRight = p.x <= (left + right) / 2;
            const guide = { stroke: 'rgba(255,255,255,0.45)', 'stroke-dasharray': '4 4' };
            node(this.overlay, 'line', { x1: p.x, x2: p.x, y1: top, y2: bottom, ...guide });
            node(this.overlay, 'line', { x1: left, x2: right, y1: p.y, y2: p.y, ...guide });
            const points = [], maxStep = this.maxSpectrumPhaseStep;
            for (const spectrum of this.spectra) {
                const { pair, values } = spectrum, stride = this.spectrumBin(1, spectrum);
                const bin = reference / stride, nearest = Math.round(bin);
                const exact = Math.abs(bin - nearest) <= 8 * Number.EPSILON * Math.max(1, bin);
                let lo = exact ? nearest : Math.floor(bin), hi = exact ? nearest : Math.ceil(bin);
                if (this.settings.traceMode === 'points') {
                    const lowX = this.binToAxis(lo * stride), highX = this.binToAxis(hi * stride);
                    lo = hi = lo < minBin || axis - lowX > highX - axis ? hi : lo;
                }
                if (lo < minBin || !finite(values[lo]) || !finite(values[hi]) || Math.abs(values[hi] - values[lo]) > maxStep) {
                    // A valid point next to a gap still needs a small hit area.
                    // Read the point itself without interpolating across the gap.
                    let index = -1, distance = 3;
                    for (const candidate of [lo, hi]) {
                        if (candidate < minBin || !finite(values[candidate])) continue;
                        const offset = Math.abs(this.px(this.binToAxis(candidate * stride)) - p.x);
                        if (offset < distance) { index = candidate; distance = offset; }
                    }
                    if (index === -1) continue;
                    lo = hi = index;
                }
                const a = values[lo], b = values[hi];
                const first = this.binToAxis(lo * stride), last = this.binToAxis(hi * stride);
                const sampleAxis = lo === hi ? first : axis;
                if (sampleAxis < this.range[0] || sampleAxis > this.range[1]) continue;
                const weight = lo === hi ? 0 : fraction(axis, first, last);
                const x = this.px(sampleAxis), y = lo === hi ? this.py(a) : mix(this.py(a), this.py(b), weight);
                const value = lo === hi || a === b ? a : this.logGain ? this.yAt((bottom - y) / this.area.height) : mix(a, b, weight);
                if (!finite(y) || y < top || y > bottom) continue;
                const name = channelLabel(this.frames, pair.x) + ' / ' + channelLabel(this.frames, pair.y);
                points.push({ x, y, color: pair.color, text: name + ': ' + formatAxisValue(value, yFormat, yDigits) + unit });
            }
            points.sort((a, b) => a.y - b.y);
            const height = 16, spacing = Math.min(height, (bottom - top) / Math.max(1, points.length));
            let nextY = top;
            points.forEach(({ x, y, color, text }, i) => {
                const width = labelWidth(text) + 10;
                const lx = clamp(onRight ? x + 8 : x - width - 8, 0, Math.max(0, this.width - width));
                const ly = clamp(y - height / 2, nextY, bottom - height - (points.length - 1 - i) * spacing);
                nextY = ly + spacing;
                node(this.overlay, 'circle', { cx: x, cy: y, r: 4, fill: color, stroke: background });
                node(this.overlay, 'rect', { x: lx, y: ly, width, height, fill: background, 'fill-opacity': .85, stroke: color });
                label(this.overlay, lx + 5, ly + height / 2, text, { fill: color, 'dominant-baseline': 'central' });
            });
            const xUnit = this.frequencyUnit === 'Bin' && this.referenceBins ? '参考 Bin' : this.frequencyUnit;
            return ['X ' + formatAxisValue(this.frequencyAtBin(reference), xFormat) + ' ' + xUnit,
                'Y ' + formatAxisValue(cursorY, yFormat, yDigits) + unit];
        }
        hover(p) {
            const xFormat = readAxisNumberFormat(this.settings, 'x'), yFormat = readAxisNumberFormat(this.settings, 'y');
            let lines;
            if (this.wavelet) {
                const [time, frequency] = this.coords(p.x, p.y), snapshot = this.waveletDrawSnapshot;
                node(this.overlay, 'path', { d: 'M' + this.area.left + ' ' + p.y + 'H' + this.area.right +
                    'M' + p.x + ' ' + this.area.top + 'V' + this.area.bottom, stroke: '#888', 'stroke-dasharray': '4 3' });
                const cell = snapshot && wavelet.waveletCell(snapshot, time, frequency, (resident, row) => {
                    if (this.waveletHoverPending) return;
                    const pending = this.waveletHoverPending = resident.requestRow(row);
                    pending.then(() => {
                        this.waveletHoverPending = null;
                        if (this.visible && !this.disposed && this.pointer?.inside) this.drawOverlay();
                    }, () => { this.waveletHoverPending = null; });
                });
                const qualifier = cell?.reference ? '参考' : '';
                let value = cell?.pending ? '正在读取系数…' : '该位置暂无有效系数';
                if (this.heatmapMode === 'phase' && finite(cell?.phase)) {
                    const degrees = this.settings.phaseUnit === 'degrees';
                    value = qualifier + '相位 ' + numberLabel(degrees ? cell.phase * 180 / Math.PI : cell.phase, 6) + (degrees ? ' °' : ' rad');
                } else if (this.heatmapMode === 'signed' && finite(cell?.signed)) {
                    value = qualifier + '系数 ' + numberLabel(cell.signed, 6);
                } else if (this.heatmapMode === 'magnitude' && finite(cell?.magnitude)) {
                    value = qualifier + '幅度 ' + numberLabel(cell.magnitude, 6);
                } else if (!this.showingStft && frequency > snapshot?.result.frequencies.at(-1)) {
                    value = '高于最高小波中心频率，暂无系数';
                }
                lines = [channelLabel(this.frames, this.settings.channel) + ' · ' + value,
                    formatAxisValue(time, xFormat) + ' s   ' + formatAxisValue(frequency, yFormat) + ' Hz'];
                if (cell?.reference) lines.push('时域延拓策略：' + waveletExtensionLabels.get(this.settings.edgeExtension) + ' · 仅供参考');
                if (cell?.frequency >= snapshot?.result.highBandStart) lines.push('高频侧响应受 Nyquist 边界限制');
            } else if (this.spectral) lines = this.hoverSpectrum(p);
            else if (this.type === 'xy') {
                let nearest, distance = Infinity;
                for (const hit of this.hitPoints ?? []) {
                    const d = (p.x - hit.x) ** 2 + (p.y - hit.y) ** 2;
                    if (d < distance) { distance = d; nearest = hit; }
                }
                if (!nearest) return;
                const sample = nearest.p;
                node(this.overlay, 'circle', { cx: nearest.x, cy: nearest.y, r: 4, fill: 'none', stroke: nearest.color });
                lines = [nearest.name + (sample.recovered ? ' · 补点' : ''),
                    'X ' + formatAxisValue(sample.x, xFormat) + '   Y ' + formatAxisValue(sample.y, yFormat),
                    't ' + numberLabel(sample.time, 15) + ' ms'];
            } else {
                const h = this.histogram, index = Math.floor(this.coords(p.x, p.y)[0]);
                if (index < 0 || index >= h.counts.length) return;
                lines = [channelLabel(this.frames, this.settings.channel) + ' · ' + h.bins.label(index),
                    '频数 ' + h.counts[index] + '  ·  ' + formatAxisValue(h.percent(index), yFormat) + '%'];
            }
            const width = Math.min(this.width, Math.max(...lines.map(labelWidth)) + 14);
            const height = lines.length * 16 + 7;
            const oppositeCurveLabels = this.spectral && p.x <= (this.area.left + this.area.right) / 2;
            const x = clamp(oppositeCurveLabels ? p.x - width - 12 : p.x + 12, 0, Math.max(0, this.width - width));
            const y = clamp(p.y + 10, 0, Math.max(0, this.height - height));
            node(this.overlay, 'rect', { x, y, width, height, rx: 3, fill: '#1b2026', stroke: '#59636e' });
            lines.forEach((line, i) => label(this.overlay, x + 6, y + 15 + i * 16, line));
        }
        exportSvg(title = this.type === 'xy' ? 'Lissajous 图' : this.wavelet ? '小波与谱图' : '频度直方图',
            { displayedOnly = false } = {}) {
            this.renderNow(!displayedOnly, Boolean(this.heatmap?.snapshot));
            if (displayedOnly && !this.wavelet && (this.spectral ? !this.spectrumKey :
                this.type === 'xy' ? !this.traces : !this.histogram?.remoteValues))
                throw new Error('请等待图表生成可导出的结果');
            if (this.wavelet && (!this.waveletDrawSnapshot || this.waveletDrawSnapshot !==
                this.heatmap.displaySnapshot(this.zoom?.x ? this.range.slice(0, 2) : null) ||
                !wavelet.hasWaveletCoefficients(this.waveletDrawSnapshot.result)))
                throw new Error(this.heatmap.error || '当前范围没有可导出的系数');
            if (this.wavelet && !this.showingStft && (this.wavelet.request || this.wavelet.backfilling))
                throw new Error('请等待当前范围的小波系数计算完成');
            const output = this.svg.ownerDocument.createElementNS(NS, 'svg'), band = 26;
            output.setAttribute('width', this.width); output.setAttribute('height', this.height + band);
            output.setAttribute('viewBox', [0, 0, this.width, this.height + band].join(' '));
            output.setAttribute('font-family', 'Consolas, monospace');
            node(output, 'title', {}, title);
            node(output, 'rect', { width: this.width, height: band, fill: background });
            label(output, 8, 18, title, { 'font-size': 14 });
            const chart = node(output, 'g', { transform: 'translate(0 ' + band + ')' });
            for (const child of this.svg.children) if (child !== this.overlay) {
                if (!this.wavelet || child.getAttribute('data-wavelet-heatmap') === null || !child.querySelector('[data-wavelet-canvas]')) {
                    chart.appendChild(child.cloneNode(true));
                } else {
                    const group = chart.appendChild(child.cloneNode(false));
                    const mode = this.heatmapMode, color = this.getChannelColor(this.settings.channel) || '#ffffff';
                    this.drawWaveletTiles(group, this.waveletDrawSnapshot, mode, wavelet.waveletPalette(color, mode, this.showingStft));
                }
            }
            const Serializer = this.win.XMLSerializer ?? root.XMLSerializer;
            if (this.wavelet && this.visible) this.invalidateData();
            return new Serializer().serializeToString(output);
        }
        dispose() {
            this.viewport.cancel();
            this.wavelet?.clear(); this.spectrogram?.clear(); this.waveletDrawSnapshot = null; this.waveletCanvas = null;
            this.waveletV2Gpu?.dispose(); this.waveletV2Gpu = null;
            try { this.waveletGpuCanvas?.getContext('webgpu')?.unconfigure(); }
            catch { /* A browser that rejected context creation has nothing to unconfigure. */ }
            this.waveletGpuCanvas = null;
            this.waveletLayer = null; this.waveletRamp = null;
            this.disposed = true; this.cancelRender(); this.cancelWaveletAnalysis();
            this.cancelTrajectory();
            this.cancelSpectrumRequest(); this.observer?.disconnect();
            this.cleanups.splice(0).forEach(f => f()); this.traces = null; this.histogram = null; this.hitPoints = null; this.spectra = null;
        }
    }
    Object.assign(S, { AnalysisPlot, runTrajectoryTask, createTrajectoryTaskSource, runWorkspacePairSpectrum });
    if (typeof module !== 'undefined') module.exports = { AnalysisPlot, HistogramWindow, histogramBins, readPairs, trajectory,
        equalRanges, assembleTrajectory, runTrajectoryTask, createTrajectoryTaskSource, runWorkspacePairSpectrum };
})(globalThis);
