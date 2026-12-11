(function (root) {
    'use strict';
    const S = root.SerialPlotter ??= {};
    const { createStftProcessor, resolveStftGrid, stftPhaseAt } = typeof module !== 'undefined' ? require('./stft') : S.Stft;
    const { captureReference, workspaceReference, nativeWaveletInput, selectedTimeRange } = typeof module !== 'undefined' ?
        require('./waveletPlot') : S.WaveletPlot;
    const { nativeChannelEvents } = typeof module !== 'undefined' ? require('./analysisSamples') : S.AnalysisSamples;
    const { effectiveStftOverlap } = typeof module !== 'undefined' ?
        require('./analysisSettings').AnalysisSettings : S.AnalysisSettings;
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
        const firstEvent = events?.at(0);
        const retainedFirst = firstEvent ? firstEvent.sampleOrdinal - Number(Boolean(firstEvent.origin)) : ordinal;
        const retained = [live?.firstTime ?? timeAt(from), live?.time ?? timeAt(until - 1)];
        const liveTime = live?.time ?? (finite(liveClock.time) ? liveClock.time : retained[1]);
        return { ordinal, events, native, rate, from, until, anchor, timeAt, indexAt, retained, retainedFirst, liveTime,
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
        get request() { return this.stream?.liveRequest ?? (!this.following ? this.stream?.historyRequest : null); }
        get error() {
            return this.stream?.backend?.state === 'offline' ? '后端连接中断，等待恢复' : this.stream?.error;
        }
        get resolutionKey() { return this.stream?.key; }
        get liveProgress() {
            const state = this.stream, live = state?.liveColumn;
            return this.following && live && finite(live.magnitude[0])
                ? { position: live.first + state.windowPoints, at: live.readyAt } : null;
        }
        releaseStream() {
            const state = this.stream;
            this.stream = null;
            if (!state) return;
            state.views.delete(this);
            if (state.views.size) return;
            state.owner.delete(state.key);
            this.cancelRequests(state);
            const close = id => state.backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId: id }).catch(() => {});
            if (state.subscriptionId && state.backend.session === state.session) close(state.subscriptionId);
        }
        clear() { this.releaseStream(); this.resetLive(); this.snapshot = this.requestedWindow = null; }
        cancelRequests(state) { state.liveRequest?.abort.abort(); state.historyRequest?.abort.abort(); }
        resetLive() { this.following = this.rebaseLive = false; }
        resumeFullWindow() { this.snapshot = null; }
        displaySnapshot() { return this.snapshot; }

        useStream(frames, range, grid, channel, settings, overlapPercent, stepEnabled, backend) {
            const session = backend?.session;
            const source = range.events ?? frames;
            let streams = sources.get(source);
            if (!streams) sources.set(source, streams = new Map());
            const key = [frames.generation, frames.revision, channel, range.native?.sectionStart, range.rate,
                grid.windowPoints, overlapPercent, stepEnabled,
                settings.stftWindow, settings.stftRemoveDc, session ?? 'web'].join('/');
            if (this.stream?.owner === streams && this.stream.key === key && this.stream.backend === backend) return this.stream;
            this.clear();
            let stream = streams.get(key);
            if (!stream || stream.backend !== backend) {
                const capacity = Math.max(2, Math.floor(maximumBytes / ((grid.fftSize / 2 + 1) * 8)));
                stream = { ...grid, key, owner: streams, backend, session, channel, capacity, version: 0,
                    socket: backend?.socket, backendState: backend?.state,
                    sourceKey: 'frontend-stft-' + ++sourceSequence,
                    columns: new Map(), views: new Set(), parameters: { windowPoints: grid.windowPoints,
                        overlapPercent, windowType: settings.stftWindow, removeDc: settings.stftRemoveDc } };
                streams.set(key, stream);
            }
            stream.views.add(this); this.stream = stream;
            return stream;
        }

        update(frames, end, clock, settings, zoom, followFrom, presentationPoints, presentationSeconds, paused,
            live = end === frames.length, currentOnly = false) {
            const channel = settings.channel;
            this.message = channel == null ? '请选择一个输入通道' : '等待足够的连续采样点';
            if (!end || channel == null || channel >= frames.channelCount || frames.isSignal?.(channel) === false) {
                this.clear(); return;
            }
            const follow = live && !paused && (!zoom || finite(followFrom));
            const range = clockRange(frames, channel, clock, end, presentationPoints, follow ? null : zoom);
            if (!range) { this.message = '等待来源采样率'; return; }
            const { rate, from, until, timeAt, indexAt, retained, liveTime, viewEnd } = range;
            const displayPoints = presentationSeconds > 0 ? Math.max(2, Math.round(presentationSeconds * rate)) : presentationPoints;
            const backend = this.pool?.backend?.session ? this.pool.backend : null;
            const overlap = effectiveStftOverlap(settings);
            const stepEnabled = settings.stftStepEnabled ?? overlap > 0;
            const grid = resolveStftGrid(rate, displayPoints, settings.stftWindowPoints, overlap);
            const state = this.useStream(frames, range, grid, channel, settings, overlap, stepEnabled, backend);
            if (follow && !this.following) this.rebaseLive = true;
            if (!follow) this.rebaseLive = false;
            this.following = follow;
            if (backend && (state.socket !== backend.socket || state.backendState !== backend.state)) {
                // Rebinding can keep the session and its columns. A failed request only belongs to the old connection.
                state.socket = backend.socket;
                state.backendState = backend.state;
                this.cancelRequests(state);
                state.liveEnd = null;
                state.liveFailed = state.historyFailed = null;
                state.error = '';
            }
            const { windowPoints, hop, fftSize, capacity } = state, half = (windowPoints - 1) / 2;
            const latestFirst = follow && viewEnd - windowPoints >= from ? viewEnd - windowPoints : null;
            if (state.retainedFirst !== range.retainedFirst) {
                state.retainedFirst = range.retainedFirst;
                for (const sample of state.columns.keys()) if (sample < state.retainedFirst) state.columns.delete(sample);
            }
            if (follow && state.liveColumn?.first + half + hop / 2 <= from) state.liveColumn = null;
            if (latestFirst === state.liveColumn?.first) this.rebaseLive = false;
            const wantLive = latestFirst != null && latestFirst !== state.liveColumn?.first &&
                (this.rebaseLive || state.liveEnd == null || viewEnd - state.liveEnd >= (stepEnabled ? hop : 1));
            if (wantLive && !state.liveRequest && state.columns.has(latestFirst)) {
                state.liveEnd = viewEnd;
                state.liveColumn = state.columns.get(latestFirst);
                state.version = ++revision;
                this.rebaseLive = false;
            }
            const latest = follow ? state.liveColumn : null;
            const first = Math.ceil(from / hop) * hop;
            const last = Math.floor(Math.min(until - windowPoints, latest?.first ?? Infinity) / hop) * hop;
            const columnRight = sample => timeAt(sample + half + hop / 2);
            const readyEdge = latest ? columnRight(latest.first) : null;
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
            const visible = selection ?? presentation;
            const [displayFirst, displayEnd] = columnRange(visible);
            const showLatest = latest && columnRight(latest.first) >= visible[0] &&
                timeAt(latest.first + half - hop / 2) <= visible[1];
            const log = settings.stftFrequencyScale !== 'linear';
            const frequencyRange = [log ? rate / Math.max(4, fftSize) : 0, rate / 2];
            this.requestedWindow = { rate, t0: presentation[0], lastTime: presentation[1], retained: axisRetained, liveTime: axisTime,
                presentation, selection, presentationSelection: selection, zoom, followFrom, frequencyRange,
                eligibleColumnEnd: latestFirst == null ? null : wantLive ? latestFirst + windowPoints : state.liveEnd };
            const shownEnd = selection ? Math.min(until, Math.floor(indexAt(selection[1]) + 1e-7) + 1) :
                latest ? latest.first + windowPoints : viewEnd;
            this.present(state, settings, log, range, displayFirst, displayEnd, shownEnd, showLatest ? latest : null);
            if (backend && backend.state !== 'bound') return;
            if (backend && !backend.supportsAnalysis?.({ kind: 'spectrogram-open' })) {
                this.message = '请重启支持 STFT 的 本地后端'; return;
            }
            const history = state.historyRequest;
            const pendingOnGrid = history && latestFirst % hop === 0 && latestFirst >= history.first && latestFirst < history.end;
            if (wantLive && latestFirst !== latest?.first && !state.liveRequest && !pendingOnGrid && state.liveFailed !== viewEnd &&
                (!backend || state.subscriptionId || !history)) {
                state.liveEnd = viewEnd;
                for (const view of state.views) if (view.following) view.rebaseLive = false;
                this.runRequest(state, frames, range, clock, { first: latestFirst, inputEnd: viewEnd, live: true, ticket: viewEnd });
            }
            const present = first => state.columns.has(first) || state.liveRequest?.first === first;
            if (currentOnly) {
                const sample = displayEnd - hop;
                if (follow || sample < displayFirst || present(sample) || state.historyFailed === sample) return;
                if (history && (sample < history.first || sample >= history.end) && state.views.size === 1 &&
                    (!backend || state.subscriptionId)) {
                    history.abort.abort();
                    state.historyRequest = null;
                }
                if (!state.historyRequest) this.runRequest(state, frames, range, clock,
                    { first: sample, end: sample + hop, inputEnd: sample + windowPoints, live: false, ticket: sample });
                return;
            }
            // Use the completed live edge to backfill history without blocking a newer live request.
            if (history || follow && !latest || backend && !state.subscriptionId && state.liveRequest) return;
            let begin = displayFirst;
            while (begin < displayEnd && present(begin)) begin += hop;
            if (begin >= displayEnd) return;
            const columnCost = (fftSize / 2 + 1) * 8;
            const count = Math.min(64, Math.max(1, Math.floor(512 * 1024 / columnCost)));
            let stop = Math.min(displayEnd, begin + count * hop);
            for (let sample = begin + hop; sample < stop; sample += hop)
                if (present(sample)) { stop = sample; break; }
            const ticket = [begin, stop, until].join('/');
            if (state.historyFailed !== ticket) this.runRequest(state, frames, range, clock,
                { first: begin, end: stop, inputEnd: stop - hop + windowPoints, live: false, ticket });
        }

        runRequest(state, frames, range, clock, { first: begin, end, inputEnd, live, ticket }) {
            const { backend, capacity, channel, hop } = state;
            const { rate } = range;
            const field = live ? 'liveRequest' : 'historyRequest';
            const failed = live ? 'liveFailed' : 'historyFailed';
            const request = state[field] = { first: begin, end, abort: new AbortController() };
            const bounds = live ? { latestFirst: begin } : { requestFirst: begin, requestEnd: end };
            const base = { first: begin, ...bounds, ...state.parameters };
            const options = { signal: request.abort.signal };
            const generation = frames.generation, frameRevision = frames.revision;
            const socket = backend?.socket;
            const current = () => !request.abort.signal.aborted && generation === frames.generation &&
                frameRevision === frames.revision && (!backend || backend.session === state.session && backend.socket === socket);
            const execute = async () => {
                if (!backend) {
                    const task = { kind: 'spectrogram', ...base, ...readSamples(frames, channel, range, clock, begin, inputEnd) };
                    if (this.pool) return this.pool.runTask(task, options);
                    const processor = createStftProcessor(task); processor.step(Infinity); return processor.result();
                }
                const capture = !range.native && captureReference(frames, channel, begin, inputEnd, begin, inputEnd);
                const workspace = !capture && workspaceReference(frames, !!range.native, channel, begin, inputEnd, begin, inputEnd);
                const input = capture ? { ...capture, cuts: sectionCuts(frames, range, clock, begin, inputEnd) } : workspace ?
                    { workspaceRead: workspace } : readSamples(frames, channel, range, clock, begin, inputEnd);
                if (!state.subscriptionId) {
                    // Keep the open reply so a view released before it arrives can close the new subscription.
                    const { subscriptionId } = await backend.runAnalysis({ kind: 'spectrogram-open', ...state.parameters,
                        sampleRate: rate, sourceKey: state.sourceKey, retainColumns: capacity });
                    if (!current() || !state.views.size) {
                        if (backend.session === state.session) await backend.runAnalysis({ kind: 'spectrogram-close', subscriptionId });
                        return { columns: [] };
                    }
                    state.subscriptionId = subscriptionId;
                }
                const read = samples => backend.runAnalysis({ kind: 'spectrogram-read',
                    subscriptionId: state.subscriptionId, ...base, ...samples }, options);
                if (!capture && !workspace) return read(input);
                try { return await read(input); }
                catch (error) {
                    if (error.code !== 'spectrogram-input-stale' || !current()) throw error;
                    const ordinal = frames.frameOrdinalAt?.(0) ?? frames.head ?? 0;
                    const first = range.native
                        ? range.events.at(0)?.sampleOrdinal - Number(Boolean(range.events.at(0)?.origin)) : ordinal;
                    if (!(begin >= first) || !range.native && inputEnd > ordinal + frames.length) throw error;
                    return read(readSamples(frames, channel, { ...range, ordinal }, clock, begin, inputEnd));
                }
            };
            execute().then(result => {
                if (!current()) return;
                const columns = live ? (result.columns ?? []).filter(column => column.first === begin) : result.columns ?? [];
                const readyAt = performance.now();
                for (const column of columns) {
                    column.readyAt = readyAt;
                    if (live) state.liveColumn = column;
                    if (column.first >= state.retainedFirst && column.first % hop === 0) state.columns.set(column.first, column);
                }
                while (state.columns.size > capacity) state.columns.delete(state.columns.keys().next().value);
                state.version = ++revision;
                state.error = '';
                state[failed] = columns.length ? null : ticket;
            }, error => {
                if (!current()) return;
                if (error?.code === 'spectrogram-subscription-stale' && state[failed] !== ticket) {
                    state.subscriptionId = null;
                    if (live) state.liveEnd = null;
                } else { state[failed] = ticket; state.error = error.message; }
            }).finally(() => {
                if (state[field] === request) state[field] = null;
                for (const view of state.views) view.redraw();
            });
        }

        present(state, settings, log, range, first, end, viewEnd, latest) {
            const { columns, hop, fftSize, windowPoints } = state;
            const phaseView = settings.viewMode === 'phase' || settings.viewMode === 'phaseSpectrogram';
            const reference = settings.stftPhaseReference ?? 'center';
            const { timeAt, rate, native } = range;
            const { retained, liveTime, presentation, selection, zoom, followFrom, frequencyRange } = this.requestedWindow;
            let start = first, last = end - hop;
            if (!latest) {
                while (start <= last && !columns.has(start)) start += hop;
                while (last >= start && !columns.has(last)) last -= hop;
            }
            const historyCount = Math.max(0, (last - start) / hop + 1);
            const tail = latest?.first ?? last;
            const appended = Boolean(latest && (!historyCount || tail !== last));
            const size = historyCount + Number(appended);
            if (!size) { this.snapshot = null; return; }
            if (!historyCount) start = tail;
            const center = (windowPoints - 1) / 2, t0 = timeAt(start + center - hop / 2);
            const span = tail - start + hop;
            const endTime = timeAt(tail + center + hop / 2);
            const key = [state.version, start, tail, phaseView, log, phaseView && reference, range.anchor, selection ?? presentation].join('|');
            if (this.snapshot?.key === key) {
                Object.assign(this.snapshot, { retained, liveTime, zoom, followFrom, presentation });
                return;
            }
            const binStart = Number(log), rows = fftSize / 2 + 1 - binStart;
            const positions = appended && historyCount ? Float64Array.from({ length: size }, (_, i) =>
                (i === historyCount ? tail - start : i * hop) + hop / 2) : undefined;
            const frequencies = Float64Array.from({ length: rows }, (_, i) => (i + binStart) * rate / fftSize);
            const magnitude = new Float32Array(size * rows).fill(NaN);
            const phase = phaseView ? new Float32Array(magnitude.length).fill(NaN) : null;
            const samples = [];
            let minMagnitude = Infinity, peak = -Infinity, hasSamples = false, lastValid = null;
            for (let col = 0; col < size; col++) {
                const data = latest && col === size - 1 ? latest : columns.get(start + col * hop);
                samples.push(data);
                if (!data) continue;
                const display = displayColumn(data, binStart, phaseView ? reference : '', fftSize, windowPoints);
                minMagnitude = Math.min(minMagnitude, display.min); peak = Math.max(peak, display.max);
                if (finite(data.magnitude[0])) { hasSamples = true; lastValid = data; }
                for (let row = 0; row < rows; row++) {
                    const index = row * size + col;
                    magnitude[index] = display.magnitude[row];
                    if (phase) phase[index] = display.phase[row];
                }
            }
            const result = { engine: 'stft', stft: true, hasSamples, magnitude, phase, frequencies, binStart, peak, minMagnitude, columns: size,
                highBandStart: Infinity, frequencyScale: log ? 'log' : 'linear', reference: new Uint8Array(0),
                first: hop / 2, hop, positions, fftSize, fullRows: rows, fullColumns: size,
                runs: [{ start: 0, end: span + .5, from: 0, until: size }] };
            this.snapshot = { key, result, samples, t0, lastTime: endTime, coverage: [t0, endTime], rate,
                retained, liveTime, presentation, selection, presentationSelection: selection, zoom, followFrom,
                resolutionKey: state.key, frequencyRange,
                lastColumnEnd: tail + windowPoints, lastColumnCenter: tail + center,
                validColumnEnd: lastValid == null ? undefined : lastValid.first + windowPoints,
                validColumnTime: lastValid == null ? undefined : native?.timestampAt(lastValid.first + windowPoints - 1),
                readyAt: lastValid?.readyAt,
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
                const position = result.positions?.[col] ?? result.first + col * result.hop;
                const time = t0 + position / rate;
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
