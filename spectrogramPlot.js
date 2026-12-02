(function (root) {
    'use strict';
    const S = root.SerialPlotter ??= {};
    const { createStftProcessor, resolveStftGrid, stftPhaseAt } = typeof module !== 'undefined' ? require('./stft') : S.Stft;
    const { captureReference, workspaceReference, nativeWaveletInput, selectedTimeRange } = typeof module !== 'undefined' ?
        require('./waveletPlot') : S.WaveletPlot;
    const { nativeChannelEvents } = typeof module !== 'undefined' ? require('./analysisSamples') : S.AnalysisSamples;
    const finite = Number.isFinite;
    const maximumBytes = 8 * 1024 * 1024;
    const sources = new WeakMap();
    const displayColumns = new WeakMap();
    let revision = 0, sourceSequence = 0;

    function displayColumn(data, binStart, reference, fftSize, windowPoints) {
        let cached = displayColumns.get(data);
        const key = [binStart, reference].join('/');
        if (cached?.key === key) return cached;
        const magnitude = data.magnitude.subarray(binStart);
        const phase = reference ? new Float32Array(magnitude.length) : null;
        let dominant = 1, min = Infinity, max = -Infinity;
        if (reference === 'dominant') for (let bin = 2; bin < data.magnitude.length; bin++)
            if (data.magnitude[bin] > data.magnitude[dominant]) dominant = bin;
        for (let row = 0; row < magnitude.length; row++) {
            const bin = row + binStart;
            if (phase) phase[row] = stftPhaseAt(data.phase[bin], bin, fftSize, windowPoints, reference, dominant, data.phase[dominant]);
            if (finite(magnitude[row]) && (!phase || finite(phase[row]))) {
                min = Math.min(min, magnitude[row]); max = Math.max(max, magnitude[row]);
            }
        }
        cached = { key, magnitude, phase, min, max };
        displayColumns.set(data, cached);
        return cached;
    }

    function clockRange(frames, channel, clock, end, windowPoints, zoom) {
        const ordinal = frames.frameOrdinalAt?.(0) ?? frames.head ?? 0;
        const events = nativeChannelEvents(frames, channel);
        const live = events && nativeWaveletInput(events, windowPoints, Infinity);
        if (events && !live) return null;
        const liveClock = clock(frames.length - 1);
        const section = clock(end - 1);
        const historicalTime = end < frames.length ? frames.timestampAt(end - 1) : Infinity;
        const native = live && (zoom || historicalTime < Infinity ? nativeWaveletInput(events, windowPoints, historicalTime, zoom?.[1]) : live);
        let rate = native?.rate || section.rate || liveClock.rate;
        if (!(rate > 0) && frames.length > 1) {
            const elapsed = frames.timestampAt(frames.length - 1) - frames.timestampAt(0);
            if (elapsed > 0) rate = (frames.length - 1) * 1000 / elapsed;
        }
        if (!(rate > 0) || !finite(rate)) return null;
        const from = native?.from ?? ordinal, until = native?.until ?? ordinal + frames.length;
        const anchor = native ? native.timeAt(0) : finite(section.time) ? section.time - (ordinal + end - 1) / rate : 0;
        const timeAt = sample => anchor + sample / rate;
        const indexAt = time => (time - anchor) * rate;
        const retained = [live?.firstTime ?? timeAt(from), live?.time ?? timeAt(until - 1)];
        const liveTime = live?.time ?? (finite(liveClock.time) ? liveClock.time : retained[1]);
        return { ordinal, events, native, rate, from, until, anchor, timeAt, indexAt, retained, liveTime,
            viewEnd: native?.end ?? ordinal + end };
    }

    function sectionCuts(frames, range, clock, start, end) {
        const cuts = new Set();
        for (const first of frames.stftCuts ?? []) if (first > start && first < end) cuts.add(first - start);
        const { ordinal } = range;
        const clockCuts = !range.native && !frames.segments;
        if (clockCuts) {
            for (let i = start - ordinal; i < end - ordinal;) {
                const next = clock(i).until;
                if (!Number.isFinite(next) || next <= i || next + ordinal >= end) break;
                cuts.add(next + ordinal - start); i = next;
            }
        }
        for (const segment of frames.segments ?? []) {
            if (range.native) break;
            if (segment.first > start && segment.first < end) cuts.add(segment.first - start);
        }
        return [...cuts].sort((a, b) => a - b);
    }

    function readSamples(frames, channel, range, clock, start, end) {
        if (range.native) return range.native.read(start, end);
        const first = start - range.ordinal, last = end - range.ordinal;
        const values = frames.copyChannel?.(channel, first, last) ??
            Float64Array.from({ length: last - first }, (_, i) => frames.getValue(channel, first + i));
        return { values, cuts: sectionCuts(frames, range, clock, start, end) };
    }

    class StftStreamView {
        constructor(pool, redraw) { this.pool = pool; this.redraw = redraw; }
        get request() { return this.stream?.request; }
        get error() {
            return this.stream?.backend?.state === 'offline' ? '后端连接中断，等待恢复' : this.stream?.error;
        }
        get resolutionKey() { return this.stream?.key; }
        releaseStream() {
            const state = this.stream;
            this.stream = null;
            if (!state) return;
            state.views.delete(this);
            if (state.views.size) return;
            state.owner.delete(state.key);
            state.request?.abort.abort();
            const close = id => state.backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId: id }).catch(() => {});
            if (state.subscriptionId && state.backend.session === state.session) close(state.subscriptionId);
        }
        clear() { this.releaseStream(); this.snapshot = this.requestedWindow = null; }
        resumeFullWindow() { this.snapshot = null; }
        displaySnapshot() { return this.snapshot; }

        useStream(frames, range, grid, channel, settings, backend) {
            const session = backend?.session;
            const source = range.events ?? frames;
            let streams = sources.get(source);
            if (!streams) sources.set(source, streams = new Map());
            const key = [frames.generation, frames.revision, channel, range.rate, grid.windowPoints, grid.hop,
                settings.stftWindow, settings.stftRemoveDc, session ?? 'web'].join('/');
            if (this.stream?.owner === streams && this.stream.key === key && this.stream.backend === backend) return this.stream;
            this.clear();
            let stream = streams.get(key);
            if (!stream || stream.backend !== backend) {
                const capacity = Math.max(2, Math.floor(maximumBytes / ((grid.fftSize / 2 + 1) * 8)));
                stream = { ...grid, key, owner: streams, backend, session, channel, capacity, version: 0,
                    socket: backend?.socket, backendState: backend?.state,
                    sourceKey: 'frontend-stft-' + ++sourceSequence,
                    columns: new Map(), latest: -Infinity, views: new Set(), parameters: { windowPoints: grid.windowPoints,
                        overlapPercent: settings.stftOverlap, windowType: settings.stftWindow, removeDc: settings.stftRemoveDc } };
                streams.set(key, stream);
            }
            stream.views.add(this); this.stream = stream;
            return stream;
        }

        update(frames, end, clock, settings, zoom, followFrom, presentationPoints, presentationSeconds, paused,
            live = end === frames.length) {
            const channel = settings.channel;
            this.message = channel == null ? '请选择一个输入通道' : '等待足够的连续采样点';
            if (!end || channel == null || channel >= frames.channelCount || frames.isSignal?.(channel) === false) {
                this.clear(); return;
            }
            const range = clockRange(frames, channel, clock, end, presentationPoints, zoom);
            if (!range) { this.message = '等待来源采样率'; return; }
            const { rate, from, until, timeAt, indexAt, retained, liveTime, viewEnd } = range;
            const displayPoints = presentationSeconds > 0 ? Math.max(2, Math.round(presentationSeconds * rate)) : presentationPoints;
            const backend = this.pool?.backend?.session ? this.pool.backend : null;
            const grid = resolveStftGrid(rate, displayPoints, settings.stftWindowPoints, settings.stftOverlap);
            const state = this.useStream(frames, range, grid, channel, settings, backend);
            if (backend && (state.socket !== backend.socket || state.backendState !== backend.state)) {
                // Rebinding can keep the session and its columns. A failed request only belongs to the old connection.
                state.socket = backend.socket;
                state.backendState = backend.state;
                state.request?.abort.abort();
                state.failed = null;
                state.error = '';
            }
            const { windowPoints, hop, fftSize, capacity } = state, half = (windowPoints - 1) / 2;
            const first = Math.ceil(from / hop) * hop, last = Math.floor((until - windowPoints) / hop) * hop;
            const follow = live && !paused && (!zoom || finite(followFrom));
            const columnRight = sample => timeAt(sample + half + hop / 2);
            const readyEdge = follow && state.latest >= first && state.latest <= last ? columnRight(state.latest) : null;
            const axisTime = readyEdge ?? liveTime;
            const axisRetained = readyEdge == null ? retained : [retained[0], readyEdge];
            const presentationAt = right => [Math.max(timeAt(from), right - (displayPoints - 1) / rate), right];
            const presentation = presentationAt(readyEdge ?? timeAt(viewEnd - 1));
            const selection = selectedTimeRange(zoom, axisRetained, finite(followFrom) ? axisTime - followFrom : 0, rate);
            const columnRange = ([left, right]) => {
                const end = Math.min(last + hop, (Math.floor((indexAt(right) - half + hop / 2) / hop + 1e-7) + 1) * hop);
                const start = Math.max(first, end - capacity * hop,
                    Math.ceil((indexAt(left) - half - hop / 2) / hop - 1e-7) * hop);
                return [start, end];
            };
            const [displayFirst, displayEnd] = columnRange(selection ?? presentation);
            // Keep asking for complete input windows at the capture head while painting at the completed head.
            const [wantedFirst, wantedEnd] = follow && last >= first
                ? columnRange(presentationAt(columnRight(last))) : [displayFirst, displayEnd];
            const log = settings.stftFrequencyScale !== 'linear';
            const frequencyRange = [log ? rate / Math.max(4, fftSize) : 0, rate / 2];
            this.requestedWindow = { rate, t0: presentation[0], lastTime: presentation[1], retained: axisRetained, liveTime: axisTime,
                presentation, selection, presentationSelection: selection, zoom, followFrom, frequencyRange };
            const shownEnd = selection ? Math.min(until, Math.floor(indexAt(selection[1]) + 1e-7) + 1) : viewEnd;
            this.present(state, settings, log, range, displayFirst, displayEnd, shownEnd, follow && !zoom);
            if (state.request || backend && backend.state !== 'bound') return;
            if (backend && !backend.supportsAnalysis?.({ kind: 'spectrogram-open' })) {
                this.message = '请重启支持 STFT 的 本地后端'; return;
            }
            const liveFirst = Math.max(first, last + hop - Math.min(capacity, Math.ceil(displayPoints / hop)) * hop);
            const search = (begin, stop) => {
                for (let sample = begin; sample < stop; sample += hop) if (!state.columns.has(sample)) return sample;
                return stop;
            };
            let begin = search(wantedFirst, wantedEnd), stop = wantedEnd;
            if (begin >= stop && follow && selection) {
                stop = displayEnd; begin = search(displayFirst, stop);
            }
            // A historical view can remain on screen while acquisition continues.
            if (begin >= stop && !paused && wantedEnd < last + hop && liveFirst >= wantedEnd) {
                stop = last + hop; begin = search(liveFirst, stop);
            }
            if (begin >= stop) return;
            const columnCost = (fftSize / 2 + 1) * 8;
            const count = Math.min(64, Math.max(1, Math.floor(512 * 1024 / columnCost)));
            stop = Math.min(stop, begin + count * hop);
            for (let sample = begin + hop; sample < stop; sample += hop)
                if (state.columns.has(sample)) { stop = sample; break; }
            const inputEnd = stop - hop + windowPoints;
            const ticket = [begin, stop, until].join('/');
            if (state.failed === ticket) return;
            const request = state.request = { abort: new AbortController() };
            const options = { signal: request.abort.signal };
            const base = { first: begin, requestFirst: begin, requestEnd: stop, ...state.parameters };
            const execute = async () => {
                if (!backend) {
                    const task = { kind: 'spectrogram', ...base, ...readSamples(frames, channel, range, clock, begin, inputEnd) };
                    if (this.pool) return this.pool.runTask(task, options);
                    const processor = createStftProcessor(task); processor.step(Infinity); return processor.result();
                }
                if (!state.subscriptionId) {
                    const { subscriptionId } = await backend.runAnalysis({ kind: 'spectrogram-open', ...state.parameters,
                        sampleRate: rate, sourceKey: state.sourceKey, retainColumns: capacity }, options);
                    if (request.abort.signal.aborted || !state.views.size) {
                        if (backend.session === state.session) await backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId });
                        return { columns: [] };
                    }
                    state.subscriptionId = subscriptionId;
                }
                const capture = !range.native && captureReference(frames, channel, begin, inputEnd, begin, inputEnd);
                const workspace = !capture && workspaceReference(frames, !!range.native, channel, begin, inputEnd, begin, inputEnd);
                const input = capture ? { ...capture, cuts: sectionCuts(frames, range, clock, begin, inputEnd) } : workspace ?
                    { workspaceRead: workspace } : readSamples(frames, channel, range, clock, begin, inputEnd);
                const read = samples => backend.runAnalysis({ kind: 'spectrogram-read',
                    subscriptionId: state.subscriptionId, ...base, ...samples }, options);
                if (!capture && !workspace) return read(input);
                const generation = frames.generation;
                try { return await read(input); }
                catch (error) {
                    if (error.code !== 'spectrogram-input-stale' || request.abort.signal.aborted || generation !== frames.generation)
                        throw error;
                    const ordinal = frames.frameOrdinalAt?.(0) ?? frames.head ?? 0;
                    const first = range.native
                        ? range.events.at(0)?.sampleOrdinal - Number(Boolean(range.events.at(0)?.origin)) : ordinal;
                    if (!(begin >= first) || !range.native && inputEnd > ordinal + frames.length) throw error;
                    return read(readSamples(frames, channel, { ...range, ordinal }, clock, begin, inputEnd));
                }
            };
            execute().then(result => {
                if (request.abort.signal.aborted) return;
                const columns = result.columns ?? [];
                for (const column of columns) {
                    state.columns.set(column.first, column);
                    state.latest = Math.max(state.latest, column.first);
                }
                for (const sample of state.columns.keys()) if (sample < from) state.columns.delete(sample);
                while (state.columns.size > capacity) state.columns.delete(state.columns.keys().next().value);
                if (!state.columns.has(state.latest)) {
                    state.latest = -Infinity;
                    for (const sample of state.columns.keys()) state.latest = Math.max(state.latest, sample);
                }
                state.version = ++revision;
                state.error = '';
                state.failed = columns.length ? null : ticket;
            }, error => {
                if (request.abort.signal.aborted) return;
                if (error?.code === 'spectrogram-subscription-stale' && state.failed !== ticket) state.subscriptionId = null;
                else { state.failed = ticket; state.error = error.message; }
            }).finally(() => {
                state.request = null;
                for (const view of state.views) view.redraw();
            });
        }

        present(state, settings, log, range, first, end, viewEnd, followLatest) {
            const { columns, hop, fftSize, windowPoints } = state;
            const phaseView = settings.viewMode === 'phase' || settings.viewMode === 'phaseSpectrogram';
            const reference = settings.stftPhaseReference ?? 'center';
            const { timeAt, rate, native } = range;
            let { presentation } = this.requestedWindow;
            const { retained, liveTime, selection, zoom, followFrom, frequencyRange } = this.requestedWindow;
            let start = first, last = end - hop;
            while (start <= last && !columns.has(start)) start += hop;
            while (last >= start && !columns.has(last)) last -= hop;
            if (last < start) { this.snapshot = null; return; }
            const center = (windowPoints - 1) / 2, t0 = timeAt(start + center - hop / 2);
            const endTime = timeAt(last + center + hop / 2);
            if (followLatest) presentation = [Math.max(t0, presentation[0]), endTime];
            const key = [state.version, start, last, phaseView, log, phaseView && reference, range.anchor, selection ?? presentation].join('|');
            if (this.snapshot?.key === key) {
                Object.assign(this.snapshot, { retained, liveTime, zoom, followFrom, presentation });
                return;
            }
            const size = (last - start) / hop + 1, binStart = Number(log), rows = fftSize / 2 + 1 - binStart;
            const frequencies = Float64Array.from({ length: rows }, (_, i) => (i + binStart) * rate / fftSize);
            const magnitude = new Float32Array(size * rows).fill(NaN);
            const phase = phaseView ? new Float32Array(magnitude.length).fill(NaN) : null;
            const samples = [];
            let minMagnitude = Infinity, peak = -Infinity, hasSamples = false;
            for (let col = 0; col < size; col++) {
                const ordinal = start + col * hop, data = columns.get(ordinal);
                samples.push(data);
                if (!data) continue;
                const display = displayColumn(data, binStart, phaseView ? reference : '', fftSize, windowPoints);
                minMagnitude = Math.min(minMagnitude, display.min); peak = Math.max(peak, display.max);
                hasSamples ||= finite(data.magnitude[0]);
                for (let row = 0; row < rows; row++) {
                    const index = row * size + col;
                    magnitude[index] = display.magnitude[row];
                    if (phase) phase[index] = display.phase[row];
                }
            }
            const result = { engine: 'stft', stft: true, hasSamples, magnitude, phase, frequencies, binStart, peak, minMagnitude, columns: size,
                highBandStart: Infinity, frequencyScale: log ? 'log' : 'linear', reference: new Uint8Array(0),
                first: hop / 2, hop, fftSize, fullRows: rows, fullColumns: size,
                runs: [{ start: 0, end: size * hop + .5, from: 0, until: size }] };
            this.snapshot = { key, result, samples, t0, lastTime: endTime, coverage: [t0, endTime], rate,
                retained, liveTime, presentation, selection, presentationSelection: selection, zoom, followFrom,
                resolutionKey: state.key, frequencyRange,
                lastColumnEnd: last + windowPoints, lastColumnCenter: last + center,
                viewNativeTime: native?.timestampAt(viewEnd - 1), viewOrdinal: viewEnd - 1 };
        }
    }

    async function* spectrogramCsv(snapshot, bounds, unit, onProgress) {
        const { result, samples, t0, rate } = snapshot;
        const degrees = unit === 'degrees', phase = Boolean(result.phase);
        const [left, right, low, high] = bounds;
        const phaseLabel = degrees ? 'phase_deg' : 'phase_rad';
        yield 'time_s,frequency_hz,amplitude' + (phase ? ',' + phaseLabel : '') + ',status\n';
        const format = value => finite(value) ? String(value) : '';
        const { columns, frequencies, binStart } = result;
        for (let row = 0; row < frequencies.length; row++) {
            if (frequencies[row] < low || frequencies[row] > high) continue;
            let lines = '';
            for (let col = 0; col < columns; col++) {
                const time = t0 + (result.first + col * result.hop) / rate;
                if (time < left || time > right) continue;
                const value = samples[col]?.magnitude[row + binStart], index = row * columns + col;
                const phi = phase ? result.phase[index] * (degrees ? 180 / Math.PI : 1) : NaN;
                lines += time + ',' + frequencies[row] + ',' + format(value) + (phase ? ',' + format(phi) : '') +
                    ',' + (!finite(value) ? 'gap' : phase && !finite(phi) ? 'weak' : 'valid') + '\n';
            }
            if (lines) yield lines;
            onProgress?.(row + 1, frequencies.length);
        }
    }

    S.SpectrogramPlot = { StftStreamView, spectrogramCsv };
    if (typeof module !== 'undefined') module.exports = S.SpectrogramPlot;
})(globalThis);
