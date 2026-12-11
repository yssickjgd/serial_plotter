/** Incremental transport for a synchronized workspace owned by the paired backend. */
(function(root) {
    const deps = typeof module !== 'undefined' ? require('./engineFrames') : root.SerialPlotter;
    const sourceFields = { order: 0, timestamp: 1, byteOffset: 2, endByte: 3, streamStart: 4, length: 5 };
    const empty = new Float64Array(0);
    const originFields = ['epoch', 'generation', 'order', 'timestamp', 'captureTime', 'alignedTime', 'missingBefore', 'period',
        'sampleRate', 'fixedSampleRate', 'breakBefore', 'byteOffset', 'endByte', 'arrival', 'probeRate'];
    const originStride = originFields.length + 1, eventStride = 7;
    // Leave room for settings and wire metadata under the 96 MiB analysis request limit.
    const sourceUploadBytes = 32 * 1048576;
    const packedRecordBytes = record => Math.ceil(record.byteLength / 8) * 8 + 80;
    const workspaceCursorToken = (workspace, id) => [id, workspace.epoch, workspace.numericSource.frames.generation].join('/');

    function packWorkspaceDelta(workspace, id, since) {
        const { frames } = workspace.numericSource;
        const token = workspaceCursorToken(workspace, id);
        const reset = since?.token !== token;
        const sourceIds = [], knownSources = new Map(), origins = [], lookup = new Map(), sections = [], sectionIds = new Map();
        const packOrigin = origin => {
            if (!origin) return -1;
            const index = lookup.get(origin);
            if (index !== undefined) return index;
            if (!knownSources.has(origin.sourceId)) {
                knownSources.set(origin.sourceId, sourceIds.length);
                sourceIds.push(origin.sourceId ?? '');
            }
            const id = lookup.size;
            lookup.set(origin, id);
            origins.push(knownSources.get(origin.sourceId));
            for (const field of originFields)
                origins.push(origin[field] === undefined ? NaN : Number(origin[field]));
            return id;
        };
        const packSection = section => {
            if (!section) return -1;
            if (!sectionIds.has(section)) {
                sectionIds.set(section, sectionIds.size);
                sections.push(section.first, section.time, section.fixedRate ?? NaN);
            }
            return sectionIds.get(section);
        };
        const limits = (history, cursor) => {
            const { firstOrdinal: floor, nextOrdinal: end } = history;
            return [floor, Math.min(end, Math.max(floor, !reset && Number.isSafeInteger(cursor) ? cursor : floor)), end];
        };
        const events = [], positions = [];
        const previousPositions = new Map(reset ? [] : since.events);
        for (const [channel, history] of frames.events) {
            const [floor, first, end] = limits(history, previousPositions.get(channel));
            const values = new Float64Array((end - first) * eventStride);
            for (let index = first, offset = 0; index < end; index++) {
                const event = history.at(index - floor);
                values[offset++] = event.timestamp;
                values[offset++] = event.traceTime ?? event.timestamp;
                values[offset++] = event.value;
                values[offset++] = event.sealedThrough ?? -Infinity;
                values[offset++] = packOrigin(event.origin);
                values[offset++] = event.sampleOrdinal;
                values[offset++] = packSection(event.sampleSection);
            }
            events.push({ channel, floor, first, values });
            positions.push([channel, end]);
        }
        const sourceHistories = [], sourcePositions = [];
        const previousSources = new Map(reset ? [] : since.sourceHistories);
        for (const [id, history] of frames.sourceHistories ?? []) {
            const [floor, first, end] = limits(history, previousSources.get(id));
            const values = new Float64Array((end - first) * eventStride);
            for (let index = first, offset = 0; index < end; index++) {
                const event = history.at(index - floor);
                values[offset++] = event.timestamp;
                values[offset++] = event.traceTime;
                values[offset++] = event.frameIndex;
                values[offset++] = event.sealedThrough;
                values[offset++] = packOrigin(event.origin);
                values[offset++] = event.sampleOrdinal;
                values[offset++] = packSection(event.sampleSection);
            }
            sourceHistories.push({ id, floor, first, values });
            sourcePositions.push([id, end]);
        }
        const [sourceFloor, sourceStart, sourceEnd] = limits(frames.origins, since?.origin);
        const sourceValues = new Float64Array(2 * (sourceEnd - sourceStart));
        for (let index = sourceStart, offset = 0; index < sourceEnd; index++) {
            const entry = frames.origins.at(index - sourceFloor);
            sourceValues[offset++] = entry.timestamp;
            sourceValues[offset++] = packOrigin(entry.origin);
        }
        const from = Math.min(frames.next, Math.max(frames.head, reset ? frames.head : since.next));
        const formulas = [...frames.columns.keys()].map(channel => {
            const start = from - frames.head, values = frames.copyChannel(channel, start);
            let recovered;
            for (const index of frames._formulaRecoveryOffsets(channel, start, frames.length)) {
                recovered ??= new Uint8Array(Math.ceil(values.length / 8));
                recovered[index >>> 3] |= 1 << (index & 7);
            }
            return { channel, first: from, values, ...(recovered && { recovered }) };
        });
        const state = {
            head: frames.head, next: frames.next, length: frames.length, segments: frames.segments,
            running: Boolean(frames.active), earliestTrace: frames.earliestTrace, latestTrace: frames.latestTrace,
            latestNativeTime: frames.latestNativeTime, firstTimestamp: frames.firstTimestamp, lastTimestamp: frames.lastTimestamp,
            channelPacketGroups: frames.channelPacketGroups,
            ...(!workspace.protocolTable && { sampleRate: frames.sampleRate, waitMs: frames.waitMs,
                gridRule: frames.gridRule, samplingRules: frames.samplingRules }),
            ...(workspace.protocolTable && { sampleRate: frames.sampleRate, expiry: frames.expiry, expiryRules: frames.expiryRules,
                baseChannelCount: frames.baseChannelCount })
        };
        const lanes = [...workspace.cursors].map(([id, lane]) => [id, {
            generation: lane.generation, epoch: lane.epoch, readFrame: lane.readFrame, lastResync: lane.lastResync,
            invalidLatest: lane.invalidLatest, evictedUnread: lane.evictedUnread, timebaseChanged: lane.timebaseChanged
        }]);
        return { reset, state, events, sourceHistories, formulas, sourceIds, origins: Float64Array.from(origins),
            sections: Float64Array.from(sections), sourceValues, sourceFloor, sourceStart, lanes,
            pendingGrid: workspace.pendingGrid, appliedTimebases: workspace.appliedTimebases,
            cursor: { token, next: frames.next, origin: sourceEnd, events: positions, sourceHistories: sourcePositions, version: frames.version },
            ...(reset && { provenanceEpochs: [...frames.provenanceEpochs], definitions: frames.definitions, names: frames.names }) };
    }

    function appendWorkspaceHistory(history, floor, first, count, read, create = () => new deps.EventHistory()) {
        if (!history || history.nextOrdinal < first) {
            history = create();
            history.firstOrdinal = history.nextOrdinal = first;
        }
        history.discardFirst(Math.max(0, floor - history.firstOrdinal));
        for (let i = Math.max(0, history.nextOrdinal - first); i < count; i++) history.push(read(i));
        return history;
    }

    function applyWorkspaceDelta(workspace, delta, inputs = new Map()) {
        // Reset only the view state. Formula definitions in the mirror are used
        // for channel identity and provenance, and never produce sample values.
        const { frames } = workspace.numericSource;
        if (delta.reset) {
            frames.definitions = delta.definitions;
            frames.names = delta.names;
            if (delta.state.baseChannelCount !== undefined) frames.baseChannelCount = delta.state.baseChannelCount;
            frames.clear();
            frames.provenanceEpochs = new Map(delta.provenanceEpochs ?? []);
        }
        const { state, origins, sourceIds, sections } = delta;
        const originObjects = new Array(origins.length / originStride);
        const decodedOrigin = ref => {
            if (ref < 0) return null;
            if (!originObjects[ref]) {
                const offset = ref * originStride, origin = { sourceId: sourceIds[origins[offset]] || undefined };
                for (const [index, field] of originFields.entries()) {
                    const value = origins[offset + index + 1];
                    if (!Number.isNaN(value)) origin[field] = field === 'breakBefore' ? Boolean(value) : value;
                }
                originObjects[ref] = origin;
            }
            return originObjects[ref];
        };
        const sectionObjects = new Array(sections.length / 3);
        const decodedSection = ref => {
            if (ref < 0) return undefined;
            const at = ref * 3, fixedRate = sections[at + 2];
            return sectionObjects[ref] ??= { first: sections[at], time: sections[at + 1],
                fixedRate: Number.isNaN(fixedRate) ? undefined : fixedRate };
        };
        frames.origins = appendWorkspaceHistory(frames.origins, delta.sourceFloor, delta.sourceStart,
            delta.sourceValues.length / 2, index => ({
                timestamp: delta.sourceValues[index * 2], origin: decodedOrigin(delta.sourceValues[index * 2 + 1])
            }));
        for (const { channel, floor, first, values } of delta.events) {
            const history = appendWorkspaceHistory(frames.events.get(channel), floor, first, values.length / eventStride, index => {
                const offset = index * eventStride;
                return { timestamp: values[offset], traceTime: values[offset + 1], value: values[offset + 2],
                    sealedThrough: values[offset + 3], origin: decodedOrigin(values[offset + 4]),
                    sampleOrdinal: values[offset + 5], sampleSection: decodedSection(values[offset + 6]) };
            });
            frames.events.set(channel, history);
        }
        for (const { id, floor, first, values } of delta.sourceHistories ?? []) {
            const source = inputs.get(id) ?? frames.sourceHistories.get(id)?.source;
            if (!source) continue; // A definition-only update may arrive without source buffers.
            const history = frames.sourceHistory(id, source);
            const next = appendWorkspaceHistory(history, floor, first, values.length / eventStride, index => {
                const offset = index * eventStride;
                return { timestamp: values[offset], traceTime: values[offset + 1], frameIndex: values[offset + 2],
                    sealedThrough: values[offset + 3], origin: decodedOrigin(values[offset + 4]),
                    sampleOrdinal: values[offset + 5], sampleSection: decodedSection(values[offset + 6]) };
            }, () => new history.constructor(source));
            frames.sourceHistories.set(id, next);
            next.trim();
        }
        for (const { channel, first, values, recovered } of delta.formulas) {
            for (let index = 0; index < values.length; index++) {
                frames._write(frames.columns, channel, first + index, values[index]);
                if (recovered?.[index >>> 3] & (1 << (index & 7))) frames._markFormulaRecovery(frames.formulaRecovery, channel, first + index);
            }
        }
        frames._discardFormulaColumns(state.head);
        const { running, ...shape } = state;
        Object.assign(frames, shape);
        frames.active = running ? frames.segments.at(-1) : null;
        workspace.pendingGrid = delta.pendingGrid;
        workspace.appliedTimebases = delta.appliedTimebases;
        for (const [id, cursor] of delta.lanes) workspace.cursors.set(id, { ...cursor,
            source: inputs.get(id), pending: [], timebaseChanges: [] });
        for (const id of workspace.cursors.keys())
            if (!delta.lanes.some(([lane]) => lane === id)) workspace.cursors.delete(id);
        if (frames.backendCursor?.token !== delta.cursor.token || frames.backendCursor?.version !== delta.cursor.version) {
            frames.backendCursor = delta.cursor;
            frames.version++;
            workspace.onChange();
        }
    }

    function sourceInput(workspace, connections, firsts, limit, boundaries, legacyMarkers, useCaptureReads) {
        const result = [], lanes = [], inputs = new Map(), mapped = new Map(), next = new Map();
        for (const [channel, { sourceId, number }] of workspace.mappings.entries()) {
            if (!mapped.has(sourceId)) mapped.set(sourceId, new Map());
            mapped.get(sourceId).set(number - 1, channel);
        }
        for (const { settings, capture, workspaceColumns } of connections) {
            const { id } = settings, local = mapped.get(id), engine = capture.dataEngine, mode = engine.mode;
            if (!local || mode === 'Raw_Data') continue;
            const protocol = mode === 'Self_Defined_Frame';
            const source = protocol ? engine.recordsSource : engine.pcmSource ?? engine.arraySource;
            if (!source || source.rebuilding) continue;
            inputs.set(id, source);
            const { frames, generation } = source, { epoch } = capture;
            const boundary = boundaries?.get(id);
            const selected = [...(workspaceColumns ?? local.keys())];
            const columns = protocol ? [] : selected, channelRecords = engine.globals.channelRecords ?? [];
            const timing = workspace.timebases[id];
            const clockCuts = workspace.clockCuts.get(id);
            const clocks = clockCuts && clockCuts.epoch === epoch && clockCuts.generation === generation ? clockCuts : null;
            const clockTimings = clocks ? [clocks.timing, ...clocks.changes.map(change => change.timing)] : [];
            const activeMarkerIds = new Set([timing, ...clockTimings].map(value =>
                value?.mode === 'fixed' ? value.sequenceChannelId : value?.timestampChannelId));
            for (const marker of legacyMarkers.get(id) ?? []) activeMarkerIds.add(marker);
            const activeRecords = channelRecords.filter(record => record.type === 'raw' && activeMarkerIds.has(record.id));
            const markers = protocol ? [] : activeRecords.map(item => item.number - 1);
            const available = frames.length ? frames.frameOrdinalAt(0) : 0;
            const end = frames.length ? available + frames.length : 0;
            const previous = firsts.get(id);
            const keepFrom = Math.max(0, available, end - workspace.capacity);
            const sameSource = previous?.source === source && previous.generation === generation && previous.epoch === epoch;
            const from = workspace.liveSourceStart(selected.map(channel => local.get(channel)));
            const firstLive = available + workspace.firstLiveRow(frames, from);
            const start = Math.max(keepFrom, firstLive, sameSource ? previous.next : 0);
            const stride = sourceFields.length + columns.length + markers.length;
            const rate = source.sampleRate?.rate;
            // Catch up with high-rate PCM even when an analysis round trip spans several audio blocks.
            const audioRows = engine.audioInput && Number.isFinite(rate)
                ? Math.min(Math.ceil(rate / 2), Math.floor(4 * 1048576 / (stride * Float64Array.BYTES_PER_ELEMENT))) : 0;
            const requested = Math.max(0, Math.min(Math.max(limit, audioRows), end - start, (boundary?.last ?? Infinity) - start + 1));
            // An exact 64-bit marker may require a JSON entry alongside the numeric placeholder.
            const rowBytes = stride * Float64Array.BYTES_PER_ELEMENT + markers.length * 64;
            const firstRecord = requested && protocol ? frames.rawBytesAt(start - available) : null;
            const firstRowBytes = requested ? rowBytes + (firstRecord ? packedRecordBytes(firstRecord) : 0) : 0;
            lanes.push({ id, settings, capture, engine, source, epoch, generation, mode, protocol, columns, workspaceColumns, markers, activeRecords,
                clocks: sameSource ? null : clocks,
                frames, available, end, keepFrom, start, stride, rate, boundary, requested, rowBytes, firstRecord, firstRowBytes });
        }
        const active = lanes.filter(lane => lane.requested);
        let spare = sourceUploadBytes - active.reduce((total, lane) => total + lane.firstRowBytes, 0);
        let remaining = active.length, pending = false;
        // A legal protocol record can exceed the normal request budget. Send one such row alone.
        const exclusive = spare < 0 && active.reduce((oldest, lane) =>
            !oldest || lane.frames.timestampAt(lane.start - lane.available) < oldest.frames.timestampAt(oldest.start - oldest.available)
                ? lane : oldest, null);
        for (const lane of lanes) {
            const { id, settings, capture, engine, source, epoch, generation, mode, protocol, columns, workspaceColumns, markers, activeRecords, clocks,
                frames, available, end, keepFrom, start, stride, rate, boundary, requested, rowBytes, firstRecord, firstRowBytes } = lane;
            const allowance = !requested ? 0 : exclusive ? (lane === exclusive ? firstRowBytes : 0)
                : firstRowBytes + Math.floor(spare / remaining);
            let count = Math.min(requested, Math.floor(allowance / rowBytes));
            let used = count * rowBytes;
            const rawPackets = protocol ? [] : undefined;
            if (rawPackets) {
                let bytes = 0;
                used = 0;
                while (rawPackets.length < count) {
                    const record = rawPackets.length ? frames.rawBytesAt(start - available + rawPackets.length) : firstRecord;
                    const cost = rowBytes + packedRecordBytes(record);
                    if (used + cost > allowance || rawPackets.length && bytes + record.length > 2 * 1048576) break;
                    rawPackets.push(record); bytes += record.length; used += cost;
                }
                count = rawPackets.length;
            }
            if (requested) {
                remaining--;
                spare += firstRowBytes - used;
            }
            if (start + count < end && (!boundaries || boundary?.last >= start + count)) pending = true;
            const span = useCaptureReads && !protocol && count > 0 && columns.length > 0 &&
                columns.every(channel => channel < (frames.rawSignalCount ?? frames.rawChannelCount ?? frames.channelCount)) &&
                frames.waveletCaptureReads?.findLast(span => span.first <= start && span.end >= start + count &&
                    span.kind === (mode === 'PCM_Audio' ? 'pcm' : 'array'));
            const captureRead = span ? { stream: span.stream, epoch: span.epoch,
                first: start + span.offset, end: start + count + span.offset } : null;
            const columnCount = captureRead ? 0 : columns.length, packedStride = stride - columns.length + columnCount;
            const data = count ? new Float64Array(count * packedStride) : empty;
            const exact = [];
            for (let row = 0; row < count; row++) {
                const index = start + row - available, offset = row * packedStride;
                const byteOffset = frames.rawByteOffsetAt(index);
                data[offset] = frames.orderAt(index);
                data[offset + 1] = frames.timestampAt(index);
                data[offset + 2] = byteOffset;
                data[offset + 3] = frames.rawEndByteAt(index);
                data[offset + 4] = capture.history?.streamStartAt?.(byteOffset) ?? 0;
                if (!captureRead) for (const [slot, channel] of columns.entries())
                    data[offset + sourceFields.length + slot] = frames.getValue(channel, index);
                for (const [slot, channel] of markers.entries()) {
                    const value = frames.getTimingValue(channel, index);
                    const field = offset + sourceFields.length + columnCount + slot;
                    if (typeof value === 'bigint') { exact.push([field, value]); data[field] = NaN; }
                    else data[field] = value;
                }
            }
            result.push({ id, first: start, keepFrom, epoch, generation, mode, columns, markers, frames: data, exact,
                ...(workspaceColumns && { workspaceColumns: protocol ? [...workspaceColumns] : columns }),
                ...(clocks && { clocks }),
                ...(captureRead && { captureRead }),
                ...(protocol && { rawPackets, schema: engine.compiled.schema, mappingKey: engine.protocolMappingKey,
                    maxFields: engine.recordsSource.parser?.maxDecodedFields }),
                channelRecords: activeRecords,
                packetGroups: protocol ? engine.syncSource?.frames.channelPacketGroups : null,
                offset: settings.timeOffsetMs ?? 0, audio: Boolean(engine.audioInput), rate,
                ...(engine.numericInputKind === 'probe' && { numericInputKind: 'probe' }) });
            next.set(id, { source, generation, epoch, next: start + count });
        }
        return { sources: result, inputs, next, pending };
    }

    class WorkspaceSyncClient {
        constructor(backend) {
            this.backend = backend;
            this.owner = root.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
            this.workspaces = new WeakMap();
            this.replayClockSources = new WeakMap();
            this.sequence = 0;
        }
        get available() {
            return this.backend.state === 'bound' && this.backend.supportsAnalysis({ kind: 'workspace-sync' });
        }
        attach(workspace) { workspace.backendSync = this; }
        inheritReplayClocks(original, replay) {
            const source = this.workspaces.get(original);
            if (source?.cursor?.token && source.session === this.backend.session)
                this.replayClockSources.set(replay, { key: source.key, token: source.cursor.token, session: source.session });
        }
        stateFor(workspace) {
            const { session } = this.backend;
            let state = this.workspaces.get(workspace);
            if (!state || state.session !== session) {
                state = { key: 'workspace-' + ++this.sequence, revision: 0, firsts: new Map(), session, epoch: workspace.epoch,
                    nextControl: 0, controls: [], legacyMarkers: new Map(), inputs: new Map() };
                this.workspaces.set(workspace, state);
            }
            return state;
        }
        queue(state, operation) {
            const run = (state.pending ?? Promise.resolve()).then(operation, operation);
            state.pending = run;
            return run;
        }
        collect(workspace, connections, cutoff, options = {}) {
            const state = this.stateFor(workspace);
            return this.queue(state, () => this.exchange(workspace, state, connections, cutoff, options));
        }
        // Allow several input blocks to be aligned in one round trip when the sources include multichannel PCM.
        async exchange(workspace, state, connections, cutoff, {
            limit = workspace.sourceBacked ? 16384 : 1024, boundaries = null, replay = false
        } = {}) {
            const { backend } = this, { session } = state;
            if (backend.session !== session || workspace.disposed || this.workspaces.get(workspace) !== state) return Infinity;
            if (workspace.epoch !== state.epoch) {
                state.firsts.clear(); state.legacyMarkers.clear(); state.inputs.clear(); state.cursor = null;
                state.epoch = workspace.epoch; state.revision++;
            }
            const settings = workspace.settings;
            const clockSource = this.replayClockSources.get(workspace);
            let deliveredThrough = cutoff;
            // Replay uses a common cutoff from the already applied sample prefixes.
            if (!replay && Number.isFinite(cutoff) && backend.captureDeliveryThrough) {
                const formulaInputs = workspace.requiredColumns([]);
                for (const { settings: { id }, adapter } of connections ?? []) {
                    if (formulaInputs.get(id)?.size && adapter?.connected && adapter.visible && adapter.stream)
                        deliveredThrough = Math.min(deliveredThrough, backend.captureDeliveryThrough.get(adapter.stream) ?? -Number.MAX_VALUE);
                }
            }
            const inputBatch = useCaptureReads => connections && sourceInput(workspace, connections, state.firsts,
                Math.max(4096, limit), boundaries, state.legacyMarkers, useCaptureReads);
            let data = inputBatch(backend.workspaceCaptureReads === true), result;
            const run = () => backend.runAnalysis({ kind: 'workspace-sync', operation: 'collect', key: state.key, revision: state.revision,
                owner: this.owner,
                capacity: workspace.capacity, memoryLimit: workspace.memoryLimit(), settings, sources: data?.sources, cutoff, limit,
                deliveredThrough,
                sourceBacked: workspace.sourceBacked, liveStarts: [...workspace.numericSource.frames.liveStarts],
                clockSource: !state.cursor && clockSource && clockSource.session === session
                    ? { key: clockSource.key, token: clockSource.token } : undefined,
                inputPending: data?.pending, pauses: workspace.pauses, pauseStarted: workspace.pauseStarted,
                since: state.cursor, controls: [...state.controls],
                boundaries: boundaries && [...boundaries].map(([id, { generation, epoch, last }]) => [id, { generation, epoch, last }])
            });
            try {
                try { result = await run(); }
                catch (error) {
                    if (error.code !== 'workspace-capture-stale' || !data?.sources.some(source => source.captureRead)) throw error;
                    if (backend.session !== session || workspace.disposed || workspace.epoch !== state.epoch ||
                        this.workspaces.get(workspace) !== state) return -Number.MAX_VALUE;
                    data = inputBatch(false);
                    result = await run();
                }
            } catch (error) {
                if (error.code !== 'backend-kernel-reset') throw error;
                state.firsts.clear();
                state.cursor = null;
                state.revision++;
                if (connections) return -Number.MAX_VALUE;
                throw error;
            }
            if (backend.session !== session || workspace.disposed || workspace.epoch !== state.epoch ||
                this.workspaces.get(workspace) !== state)
                return -Number.MAX_VALUE;
            if (data) {
                for (const [id, first] of data.next) state.firsts.set(id, first);
                for (const [id, source] of data.inputs) state.inputs.set(id, source);
            }
            workspace.numericSource.frames.backendWorkspaceKey = state.key;
            applyWorkspaceDelta(workspace, result.delta, state.inputs);
            state.cursor = result.delta.cursor;
            state.controls = state.controls.filter(({ sequence }) => sequence > result.lastControl);
            return result.due;
        }
        async updateDefinitions(workspace, definitions, options) {
            const state = this.stateFor(workspace), sequence = ++state.nextControl;
            state.controls.push({ sequence, type: 'definitions', definitions,
                options: { ...options, numberMap: options?.numberMap && [...options.numberMap] } });
            try { await this.queue(state, () => this.exchange(workspace, state)); }
            catch (error) {
                state.controls = state.controls.filter(control => control.sequence !== sequence);
                throw error;
            }
        }
        changeTimebase(workspace, control) {
            const state = this.stateFor(workspace);
            state.controls.push({ ...control, sequence: ++state.nextControl, type: 'timebase' });
            const previous = control.previousTiming;
            const marker = previous?.mode === 'fixed' ? previous.sequenceChannelId : previous?.timestampChannelId;
            if (marker) {
                if (!state.legacyMarkers.has(control.id)) state.legacyMarkers.set(control.id, new Set());
                state.legacyMarkers.get(control.id).add(marker);
            }
        }
        adopt(from, to) {
            const state = this.workspaces.get(from);
            if (!state) return;
            void this.dispose(to).catch(() => {});
            this.workspaces.delete(from);
            state.epoch = to.epoch;
            this.workspaces.set(to, state);
            to.backendSync = this;
        }
        leave(workspace) {
            const detached = this.workspaces.has(workspace) || workspace.numericSource.frames.backendWorkspaceKey != null;
            delete workspace.numericSource.frames.backendWorkspaceKey;
            if (detached) void this.dispose(workspace).catch(() => {});
            return detached;
        }
        async dispose(workspace) {
            const state = this.workspaces.get(workspace);
            if (!state) return;
            this.workspaces.delete(workspace);
            if (state.session !== this.backend.session || this.backend.state !== 'bound') return;
            await this.queue(state, () => this.backend.runAnalysis({ kind: 'workspace-sync', operation: 'dispose',
                key: state.key, owner: this.owner }));
        }
    }

    let nextProtocolTable = 0;

    class ProtocolTableClient {
        constructor(source, service) {
            this.source = source;
            this.service = service;
            this.key = 'protocol-source-' + ++nextProtocolTable;
            this.revision = 0;
            this.workspace = { epoch: this.revision, numericSource: source, cursors: new Map(), protocolTable: true,
                onChange: () => {
                    source.parser.frameCount = source.frames.next;
                    service.notifySourceChange(source);
                } };
            this.operations = [];
            this.nextOperation = this.acknowledged = 0;
        }
        get backend() { return this.service.workerPool.backend; }
        get enabled() { return Boolean(this.backend?.session && this.backend.supportsAnalysis({ kind: 'protocol-sync' })); }
        leave() {
            if (!this.session && !this.cursor) return;
            this.reset();
            const { frames } = this.source;
            // Start the next acquisition segment with a valid local evaluator
            // while retaining values already projected by the backend.
            void frames.updateDefinitions(frames.definitions, { all: true, rebuild: false });
        }
        reset() {
            this.revision++;
            this.workspace.epoch = this.revision;
            this.cursor = null;
            this.session = null;
            this.operations = [];
            this.nextOperation = this.acknowledged = 0;
            this.source.frames.backendCursor = null;
            delete this.source.frames.backendProtocolKey;
        }
        dispose() {
            const backend = this.backend;
            const active = this.session && this.session === backend?.session && backend.state === 'bound';
            const send = () => active ? backend.runAnalysis({ kind: 'protocol-sync', operation: 'dispose', key: this.key }) : null;
            this.reset();
            void Promise.resolve(this.running).then(send, send).catch(() => {});
        }
        enqueue(operation) {
            if (!this.enabled) { this.leave(); return false; }
            const previous = this.operations.at(-1);
            if (previous?.type === 'advance' && operation.type === 'advance') previous.timestamp = Math.max(previous.timestamp, operation.timestamp);
            else this.operations.push({ ...operation, sequence: ++this.nextOperation });
            return true;
        }
        flush() {
            if (!this.enabled || this.backend.state !== 'bound') return Promise.resolve();
            if (this.running) return this.running.then(() => this.operations.length ? this.flush() : undefined);
            this.running = this.drain().finally(() => { this.running = null; });
            return this.running;
        }
        async drain() {
            const { backend, revision, source: { frames } } = this;
            const { session } = backend;
            if (session !== this.session) { this.session = session; this.cursor = null; }
            while (this.operations.length && this.revision === revision && backend.session === session) {
                const operations = this.operations.splice(0, 2048);
                const options = { channelCount: frames.baseChannelCount, capacity: frames.capacity, sampleRate: frames.sampleRate,
                    expiry: frames.expiry, definitions: frames.definitions, names: frames.names, symbolVersion: frames.symbolVersion,
                    channelPacketGroups: frames.channelPacketGroups };
                let delta;
                try {
                    const initial = !this.cursor && (frames.length || frames.events.size) ? {
                        ...packWorkspaceDelta(this.workspace, this.key), evaluator: frames.engine.checkpoint()
                    } : undefined;
                    delta = await backend.runAnalysis({ kind: 'protocol-sync', operation: 'collect', key: this.key,
                        revision, options, operations, since: this.cursor, acknowledged: this.acknowledged,
                        retainedFirst: frames.head, initial });
                } catch (error) {
                    if (this.revision === revision) this.operations.unshift(...operations);
                    if (error.code === 'backend-kernel-reset') this.cursor = null;
                    if (backend.state === 'offline') return;
                    throw error;
                }
                if (this.revision !== revision || backend.session !== session) return;
                const keepFrom = frames.head;
                frames.backendProtocolKey = this.key;
                applyWorkspaceDelta(this.workspace, delta);
                if (keepFrom > frames.head) frames.discardOldest(keepFrom - frames.head);
                this.cursor = delta.cursor;
                this.acknowledged = delta.lastOperation;
            }
        }
    }

    const api = { WorkspaceSyncClient, ProtocolTableClient, sourceFields, applyWorkspaceDelta, packWorkspaceDelta, workspaceCursorToken };
    root.SerialPlotter ??= {};
    Object.assign(root.SerialPlotter, api);
    if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
