/** The workspace catalog maps capture-local channels to a contiguous shared channel space. */
(function(root) {
    const S = typeof module !== 'undefined'
        ? { ...require('./channelOperations'), ...require('./engineFrames'), ...require('./plotMath'), ...require('./sourceTimebase'),
            Limits: require('./projectLimits').PROJECT_LIMITS }
        : root.SerialPlotter;
    const MAX = 65535;
    const sampleMethods = ['hold', 'nearest', 'linear', 'quadratic', 'spline'];
    const sampleTime = event => event.traceTime ?? event.timestamp;
    function alignmentInput(capture) {
        const engine = capture.dataEngine;
        if (engine.mode === 'Raw_Data') return null;
        const source = engine.mode === 'Self_Defined_Frame' ? engine.recordsSource : engine.pcmSource ?? engine.arraySource;
        return source?.rebuilding ? null : source;
    }
    // Bulk reads start with binary searches and carry both cursors through
    // adjacent grid rows. A dense batch can still be skipped by binary search.
    function eventBoundary(events, time, high, aligned, previous) {
        let low = previous ?? 0;
        if (previous !== undefined) {
            const end = Math.min(high, low + 16);
            while (low < end) {
                const event = events.at(low);
                if (!(aligned ? sampleTime(event) <= time : event.sealedThrough < time)) return low;
                low++;
            }
        }
        while (low < high) {
            const mid = (low + high) >>> 1, event = events.at(mid);
            if (aligned ? sampleTime(event) <= time : event.sealedThrough < time) low = mid + 1;
            else high = mid;
        }
        return low;
    }

    // The four-point natural spline can cover an edge interval when both extra
    // samples are on the same side of the bracket.
    function splineCoefficients(p0, p1, p2, p3, interval) {
        const h0 = sampleTime(p1) - sampleTime(p0), h1 = sampleTime(p2) - sampleTime(p1), h2 = sampleTime(p3) - sampleTime(p2);
        const slope = (p2.value - p1.value) / h1;
        const r1 = 6 * (slope - (p1.value - p0.value) / h0), r2 = 6 * ((p3.value - p2.value) / h2 - slope);
        const a = 2 * (h0 + h1), b = 2 * (h1 + h2), det = a * b - h1 * h1;
        const second = [0, (b * r1 - h1 * r2) / det, (a * r2 - h1 * r1) / det, 0];
        const span = [h0, h1, h2][interval];
        return { p0, p1, p2, p3, interval, scale: span * span / 6, leftSecond: second[interval], rightSecond: second[interval + 1] };
    }

    function cubicCorrection(p0, p1, p2, p3, interval, x, cursor) {
        let spline = cursor?.spline;
        // Use the support that passed this row's availability, expiry and boundary checks.
        if (!spline || spline.interval !== interval || spline.p0 !== p0 || spline.p1 !== p1 || spline.p2 !== p2 || spline.p3 !== p3) {
            spline = splineCoefficients(p0, p1, p2, p3, interval);
            if (cursor) cursor.spline = spline;
        }
        const left = 1 - x;
        return spline.scale * ((left ** 3 - left) * spline.leftSecond + (x ** 3 - x) * spline.rightSecond);
    }

    const sourceIdPattern = /^(?:primary|serial-[1-9]\d*)$/;
    const idFor = entry => entry.sourceId + '/' + entry.channelId;
    const palette = S.Limits.defaultChannelColors;
    const defaultColor = index => palette[index % palette.length];

    function normalizeWorkspaceChannels(input = {}) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('全局通道配置无效');
        const { mappings = [], channelDefinitions = [], channelNames = [], channelColors = [], sampleRate = 1000,
            holdMs = 50, waitMs = 20, rebuildSyncHistory = false, methods = {}, timebases = {} } = input;
        if (!Array.isArray(mappings) || !Array.isArray(channelDefinitions) || mappings.length + channelDefinitions.length > MAX ||
            (!mappings.length && channelDefinitions.length) || !Array.isArray(channelNames) || !Array.isArray(channelColors))
            throw new Error('全局通道目录无效或超过 65535 路');
        if (typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate < .001 || sampleRate > 1000000)
            throw new Error('全局同步采样率需在 0.001–1000000 Hz 之间');
        if (!Number.isSafeInteger(holdMs) || holdMs < 0 || holdMs > 86400000)
            throw new Error('样点有效期需为 0–86400000 毫秒的整数');
        if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 60000) throw new Error('等待后点需为 0–60000 毫秒的整数');
        if (typeof rebuildSyncHistory !== 'boolean') throw new Error('同步表重建历史设置无效');
        if (!methods || typeof methods !== 'object' || Array.isArray(methods) ||
            Object.entries(methods).some(([id, method]) => !sourceIdPattern.test(id) || !sampleMethods.includes(method)))
            throw new Error('同步取值方式无效');
        const seen = new Set();
        const entries = mappings.map(entry => {
            if (!entry || typeof entry.sourceId !== 'string' || !sourceIdPattern.test(entry.sourceId) ||
                typeof entry.channelId !== 'string' || !entry.channelId || entry.channelId.length > 240 ||
                !Number.isInteger(entry.number) || entry.number < 1 || entry.number > MAX ||
                typeof entry.name !== 'string' || !/^#[0-9a-f]{6}$/i.test(entry.color) || seen.has(idFor(entry)))
                throw new Error('全局通道映射无效或重复');
            seen.add(idFor(entry));
            return { sourceId: entry.sourceId, channelId: entry.channelId, number: entry.number, name: entry.name, color: entry.color };
        });
        if (channelNames.some(name => typeof name !== 'string') || channelColors.some(color => !/^#[0-9a-f]{6}$/i.test(color)))
            throw new Error('全局通道名称或颜色无效');
        const names = entries.map((entry, index) => channelNames[index] ?? entry.name);
        const colors = entries.map((entry, index) => channelColors[index] ?? entry.color);
        const rawCount = Math.max(1, entries.length);
        const engine = new S.ChannelOperations(rawCount, channelDefinitions, { names: channelNames.length ? channelNames : names, symbolVersion: 2 });
        for (let i = entries.length; i < engine.channelCount; i++) {
            names[i] = channelNames[i] ?? S.formatChannelId(i);
            colors[i] = channelColors[i] ?? defaultColor(i);
        }
        if (!timebases || typeof timebases !== 'object' || Array.isArray(timebases)) throw new Error('来源时间基准配置无效');
        const clocks = Object.fromEntries(Object.entries(timebases).map(([id, settings]) => {
            if (!sourceIdPattern.test(id)) throw new Error('来源时间基准编号无效');
            return [id, S.normalizeSourceTimebase(settings)];
        }));
        return { mappings: entries, channelDefinitions: engine.definitions, channelNames: names, channelColors: colors,
            sampleRate, holdMs, waitMs, rebuildSyncHistory, methods: { ...methods }, timebases: clocks };
    }

    function planWorkspaceChannels(previous, mappings, legacy = []) {
        const newIndices = new Map(mappings.map((entry, index) => [idFor(entry), index + 1]));
        const numberMap = new Map();
        const oldMappings = previous.mappings ?? [];
        for (const [index, entry] of oldMappings.entries()) {
            const target = newIndices.get(idFor(entry));
            if (target) numberMap.set(index + 1, target);
        }
        const derived = [...(previous.channelDefinitions ?? [])].sort((a, b) => a.number - b.number);
        const names = mappings.map((entry, index) => /^CH\d+$/.test(entry.name) ? S.formatChannelId(index) : entry.name);
        const colors = mappings.map(entry => entry.color);
        for (const [index, definition] of derived.entries()) numberMap.set(definition.number, mappings.length + index + 1);
        const remap = (expression, mapping) => {
            const refs = String(expression).match(/\bCH[0-9]+\b/g) ?? [];
            if (refs.some(ref => !mapping.has(Number(ref.slice(2))))) throw new Error('重排将移除仍被公式引用的通道，请先调整公式');
            return S.renumberChannelExpression(expression, mapping);
        };
        const definitions = derived.map(definition => {
            const number = numberMap.get(definition.number), name = previous.channelNames?.[definition.number - 1];
            names[number - 1] = name && !/^CH\d+$/.test(name) ? name : S.formatChannelId(number - 1);
            colors[number - 1] = previous.channelColors?.[definition.number - 1] ?? defaultColor(number - 1);
            return { ...definition, number, expression: definition.type === 'formula' ? remap(definition.expression, numberMap) : definition.expression };
        });
        for (const source of legacy) {
            if (!source.definitions.length) continue;
            const local = new Map();
            for (const [index, entry] of mappings.entries()) if (entry.sourceId === source.id) local.set(entry.number, index + 1);
            if (!local.size) continue;
            for (const [index, definition] of source.definitions.entries()) local.set(definition.number, mappings.length + definitions.length + index + 1);
            for (const definition of source.definitions) {
                const number = local.get(definition.number), name = source.names[definition.number - 1];
                definitions.push({ ...definition, id: source.id + '/' + (definition.id ?? definition.number), number,
                    expression: definition.type === 'formula' ? remap(definition.expression, local) : definition.expression });
                names[number - 1] = name && !/^CH\d+$/.test(name) ? name : S.formatChannelId(number - 1);
                colors[number - 1] = source.colors[definition.number - 1] ?? defaultColor(number - 1);
            }
        }
        const globals = normalizeWorkspaceChannels({ ...previous, mappings, channelDefinitions: definitions, channelNames: names, channelColors: colors });
        return { globals, numberMap };
    }

    class SourceChannelEvents {
        constructor(lane, channel, start) {
            this.lane = lane;
            this.channel = channel;
            this.start = start;
            this.next = lane.firstOrdinal;
            this.skipped = [];
            this.skippedFirst = 0;
            this.discardedInvalid = 0;
        }

        get startOrdinal() {
            const { lane, start } = this;
            if (!start) return lane.firstOrdinal;
            if (this.liveOrdinal !== undefined) return Math.max(this.liveOrdinal, lane.firstOrdinal);
            let low = 0, high = lane.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (sampleTime(lane.at(mid)) < start.time) low = mid + 1; else high = mid;
            }
            const first = lane.firstOrdinal + low;
            if (low < lane.length) this.liveOrdinal = first;
            return first;
        }

        prune() {
            const { skipped } = this;
            const first = this.startOrdinal;
            while (this.skippedFirst < skipped.length && skipped[this.skippedFirst] < first) this.skippedFirst++;
            if (this.skippedFirst >= 1024 && this.skippedFirst * 2 >= skipped.length) {
                skipped.splice(0, this.skippedFirst);
                this.discardedInvalid += this.skippedFirst;
                this.skippedFirst = 0;
            }
        }

        get firstOrdinal() {
            this.prune();
            return this.startOrdinal - this.discardedInvalid - this.skippedFirst;
        }

        get denseSampleOrdinals() { return true; }

        get length() {
            this.prune();
            const { lane, skipped } = this;
            const first = this.startOrdinal, end = lane.nextOrdinal;
            for (let ordinal = Math.max(first, this.next); ordinal < end; ordinal++) {
                const event = lane.at(ordinal - lane.firstOrdinal);
                const beforeBinding = this.start && (sampleTime(event) < this.start.time ||
                    event.origin?.timestamp < this.start.receivedAt);
                if (beforeBinding || event.origin && !event.origin.breakBefore && !Number.isFinite(lane.valueAt(this.channel, event)))
                    skipped.push(ordinal);
            }
            this.next = end;
            return end - first - (skipped.length - this.skippedFirst);
        }

        at(offset) {
            const count = this.length;
            if (offset < 0) offset += count;
            if (!(offset >= 0 && offset < count)) return undefined;
            return this.readAt(offset);
        }

        readAt(offset) {
            const { lane } = this;
            const skippedIndex = this.skippedAt(offset);
            const event = lane.at(this.startOrdinal - lane.firstOrdinal + offset + skippedIndex - this.skippedFirst);
            return { ...event, value: lane.valueAt(this.channel, event) };
        }

        readView() {
            const length = this.length, cache = new Array(64);
            const last = length ? this.readAt(length - 1) : undefined;
            // A bulk interpolation revisits the same few observations and the lane tail.
            // The view only lives during one synchronous read, before the source ring can change.
            return { length, at: index => {
                if (index < 0) index += length;
                if (!(index >= 0 && index < length)) return undefined;
                if (index === length - 1) return last;
                const slot = index % cache.length;
                let entry = cache[slot];
                if (entry?.index !== index) cache[slot] = entry = { index, event: this.readAt(index) };
                return entry.event;
            } };
        }

        skippedAt(offset) {
            const { skipped, skippedFirst } = this;
            const target = this.startOrdinal + offset;
            let low = skippedFirst, high = skipped.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (skipped[mid] - (mid - skippedFirst) <= target) low = mid + 1; else high = mid;
            }
            return low;
        }

        *range(start, end) {
            if (start >= end) return;
            const { lane, skipped, skippedFirst, channel } = this;
            const first = lane.firstOrdinal;
            let nextSkip = this.skippedAt(start);
            const startOrdinal = this.startOrdinal;
            let ordinal = startOrdinal + start + nextSkip - skippedFirst;
            const { frames } = lane;
            const from = lane.at(ordinal - first).frameIndex;
            const last = lane.at(startOrdinal - first + end - 1 + this.skippedAt(end - 1) - skippedFirst).frameIndex;
            const base = frames.frameOrdinalAt(0);
            // Preserve sparse reads without copying the unrelated samples between them.
            const column = lane.generation === lane.source.generation && frames === lane.source.frames &&
                from >= base && last >= from && last < base + frames.length && last - from + 1 <= 2 * (end - start)
                ? frames.copyChannel?.(channel, from - base, last - base + 1) : null;
            for (let index = start; index < end; index++, ordinal++) {
                while (skipped[nextSkip] === ordinal) { nextSkip++; ordinal++; }
                const event = lane.at(ordinal - first);
                const value = event.origin ? column?.[event.frameIndex - from] ?? lane.valueAt(channel, event) : NaN;
                yield { ...event, value };
            }
        }

        *[Symbol.iterator]() {
            const end = this.length;
            for (let index = 0; index < end; index++) yield this.at(index);
        }
    }

    class WorkspaceSourceHistory extends S.EventHistory {
        constructor(source) {
            super();
            this.source = source;
            this.generation = source.generation;
            this.frames = source.frames;
            this.channels = new Map();
        }

        get estimatedMemoryBytes() {
            let bytes = this.length * 128;
            for (const channel of this.channels.values()) bytes += channel.skipped.length * 8;
            return bytes;
        }

        push(event) {
            const before = this.at(-1)?.sampleSection, after = event.sampleSection;
            if (before && after && before.first === after.first && before.time === after.time && before.fixedRate === after.fixedRate)
                event.sampleSection = before;
            super.push(event);
        }

        trim(budget = Infinity) {
            const { frames } = this;
            const first = frames.frameOrdinalAt(0);
            if (this.generation !== this.source.generation || frames !== this.source.frames || !Number.isFinite(first)) {
                this.discardFirst(this.length);
                this.channels.clear();
                return;
            }
            let low = 0, high = this.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (this.at(mid).frameIndex < first) low = mid + 1; else high = mid;
            }
            if (this.discardFirst(Math.max(low, this.length - Math.max(1, Math.floor(budget / 128)))))
                for (const events of this.channels.values()) events.prune();
            if (budget !== Infinity) while (this.length > 1 && this.estimatedMemoryBytes > budget) {
                this.discardFirst(Math.ceil(this.length / 4));
                for (const events of this.channels.values()) events.prune();
            }
        }

        valueAt(channel, event) {
            if (!event.origin || this.generation !== this.source.generation || this.frames !== this.source.frames) return NaN;
            const frames = this.frames;
            const index = event.frameIndex - frames.frameOrdinalAt(0);
            return Number.isSafeInteger(index) && index >= 0 && index < frames.length ? frames.getValue(channel, index) : NaN;
        }

        channelEvents(channel, start) {
            let events = this.channels.get(channel);
            if (!events || events.start !== start) {
                events = new SourceChannelEvents(this, channel, start);
                this.channels.set(channel, events);
            }
            return events;
        }
    }

    class WorkspaceSynchronizedFrames extends S.SynchronizedFrames {
        get retainedByteLength() { return 0; }
        get multipleSources() { return true; }

        get estimatedMemoryBytes() {
            return super.estimatedMemoryBytes + this.sourceHistoryBytes;
        }

        // Dense channels keep their values in the original source ring. Only
        // clocks and stream boundaries are indexed in the synchronized view.
        get sourceHistoryBytes() {
            let bytes = 0;
            for (const history of this.sourceHistories.values()) bytes += history.estimatedMemoryBytes;
            return bytes;
        }

        sourceHistory(id, source) {
            let history = this.sourceHistories.get(id);
            if (history?.source !== source || history.generation !== source.generation || history.frames !== source.frames) {
                history = new WorkspaceSourceHistory(source);
                this.sourceHistories.set(id, history);
            }
            return history;
        }

        rawEvents(channel) {
            const mapping = this.rawMappings?.[channel];
            return this.sourceHistories.get(mapping?.sourceId)?.channelEvents(mapping.number - 1, this.liveStarts.get(channel)) ?? this.events.get(channel);
        }

        latestRawTraceTime(channel) {
            const mapping = this.rawMappings?.[channel];
            const lane = this.sourceHistories.get(mapping?.sourceId);
            const event = lane ? lane.at(-1) : this.events.get(channel)?.at(-1);
            if (!event || event.origin?.breakBefore) return undefined;
            const time = sampleTime(event), start = this.liveStarts.get(channel);
            if (start && (time < start.time || event.origin?.timestamp < start.receivedAt)) return undefined;
            const value = lane ? lane.valueAt(mapping.number - 1, event) : event.value;
            return Number.isFinite(value) ? time : undefined;
        }

        recordSource(time, ref, origin, traceTime) {
            this.earliestTrace = Math.min(this.earliestTrace, traceTime);
            this.latestTrace = Math.max(this.latestTrace, traceTime);
            this.latestNativeTime = Math.max(this.latestNativeTime, traceTime);
            const lane = this.sourceHistory(ref.id, ref.source);
            const previous = lane.at(-1);
            let sampleSection = previous?.sampleSection;
            const sampleOrdinal = origin ? ref.frameIndex + 1 : previous?.sampleOrdinal ?? ref.frameIndex;
            if (origin && (!sampleSection || sampleSection.fixedRate !== origin.fixedSampleRate)) {
                const first = sampleOrdinal - 1;
                const rate = sampleSection?.fixedRate || previous?.origin?.sampleRate || origin.sampleRate;
                sampleSection = { first, time: sampleSection && rate > 0 ? sampleSection.time + (first - sampleSection.first) / rate : 0,
                    fixedRate: origin.fixedSampleRate };
            }
            lane.push({ frameIndex: ref.frameIndex, timestamp: time, traceTime, sealedThrough: this.lastTimestamp,
                origin, sampleOrdinal, sampleSection });
        }

        get hasPendingTrace() { return !this.length && this.active != null && Number.isFinite(this.earliestTrace); }

        timeBounds(start, end, extend = true) {
            if (this.hasPendingTrace) return { first: this.earliestTrace, last: this.latestTrace };
            const first = start === 0 && !this.head ? Math.min(this.earliestTrace ?? Infinity, this.timestampAt(start)) : this.timestampAt(start), tick = this.timestampAt(end - 1);
            const last = extend && end === this.length ? Math.max(tick, this.latestNativeTime) : tick;
            return { first, last };
        }

        liveTimeBounds(count, channels) {
            const selected = this.sourceTimeBounds(channels);
            const last = selected?.last ?? this.latestTrace;
            if (!Number.isFinite(last)) return null;
            const earliest = selected?.first ?? (this.head ? this.timestampAt(0) : this.earliestTrace);
            const duration = (Math.max(2, count) - 1) * 1000 / this.sampleRate;
            return { first: Math.max(earliest, last - duration), last };
        }

        sourceTimeBounds(channels) {
            if (!channels?.length || !this.sourceHistories.size) return null;
            let first = Infinity, last = -Infinity;
            for (const channel of channels) {
                const source = this.rawMappings[channel]?.sourceId;
                const events = this.liveStarts.has(channel) ? this.rawEvents(channel) : this.sourceHistories.get(source) ?? this.events.get(channel);
                if (events?.length) {
                    first = Math.min(first, sampleTime(events.at(0)));
                    last = Math.max(last, sampleTime(events.at(-1)));
                } else if (channel >= this.rawChannelCount && this.columns.has(channel) && this.length) {
                    first = Math.min(first, this.timestampAt(0));
                    last = Math.max(last, this.timestampAt(this.length - 1));
                }
            }
            return Number.isFinite(last) ? { first, last } : null;
        }

        indexAtTimeBoundary(time, includeEqual = false) {
            let low = 0, high = this.length;
            while (low < high) {
                const mid = Math.floor((low + high) / 2), timestamp = this.timestampAt(mid);
                if (timestamp < time || includeEqual && timestamp === time) low = mid + 1;
                else high = mid;
            }
            return low;
        }

        orderAt(index) { return index >= 0 && index < this.length ? this.head + index + 1 : NaN; }
        indexAtOrAfterOrder(order) { return Math.min(this.length - 1, Math.max(0, Math.ceil(order - this.head - 1))); }

        _origin(index) {
            const time = this.timestampAt(index);
            let nearest = super._origin(index), nearestTime = nearest.alignedTime ?? nearest.timestamp ?? -Infinity;
            for (const history of this.sourceHistories.values()) {
                let offset = eventBoundary(history, time, history.length, true) - 1;
                while (offset >= 0 && !history.at(offset).origin) offset--;
                const event = history.at(offset);
                if (!event?.origin || sampleTime(event) < nearestTime) continue;
                nearest = event.origin; nearestTime = sampleTime(event);
            }
            return nearest;
        }

        originIndex(sourceId) {
            if (this.originIndexes?.version !== this.version) {
                const sources = new Map();
                for (const [index, entry] of this.origins.entries()) {
                    const origin = entry.origin;
                    if (!origin?.sourceId || !Number.isFinite(origin.byteOffset)) continue;
                    let lane = sources.get(origin.sourceId);
                    if (!lane) { lane = { size: 0, checkpoints: [], first: entry }; sources.set(origin.sourceId, lane); }
                    if (lane.size++ % 128 === 0) lane.checkpoints.push(index);
                    lane.last = entry;
                }
                this.originIndexes = { version: this.version, sources };
            }
            return this.originIndexes.sources.get(sourceId);
        }

        locateOrigin(sourceId, value, byByte = false) {
            const history = this.sourceHistories.get(sourceId);
            if (history && Number.isFinite(value)) {
                const frames = history.frames, first = frames.frameOrdinalAt(0);
                const key = entry => byByte ? entry.origin?.byteOffset ?? frames.rawByteOffsetAt(entry.frameIndex - first)
                    : sampleTime(entry);
                let low = 0, high = history.length;
                while (low < high) {
                    const mid = (low + high) >>> 1;
                    const stamp = key(history.at(mid));
                    if (stamp < value || byByte && stamp === value) low = mid + 1; else high = mid;
                }
                let previous = low - 1, next = low;
                while (previous >= 0 && !history.at(previous).origin) previous--;
                while (next < history.length && !history.at(next).origin) next++;
                const left = previous < 0 ? null : history.at(previous), right = history.at(next);
                if (byByte) return left && key(left) <= value && value < left.origin.endByte ? left : null;
                if (!right) return left && key(left) === value ? left : null;
                if (!left) return key(right) === value ? right : null;
                return key(right) - value < value - key(left) ? right : left;
            }
            const lane = this.originIndex(sourceId);
            if (!lane || !Number.isFinite(value)) return null;
            const key = entry => byByte ? entry.origin.byteOffset : (entry.origin.alignedTime ?? entry.timestamp);
            if (value < key(lane.first) || (byByte ? value >= lane.last.origin.endByte : value > key(lane.last))) return null;
            const points = lane.checkpoints;
            let low = 0, high = points.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (key(this.origins.at(points[mid])) <= value) low = mid + 1; else high = mid;
            }
            let previous = null;
            for (let i = points[Math.max(0, low - 1)]; i < this.origins.length; i++) {
                const entry = this.origins.at(i);
                if (entry.origin?.sourceId !== sourceId) continue;
                const current = key(entry);
                if (byByte) {
                    if (current > value) return null;
                    if (value < entry.origin.endByte) return entry;
                } else if (current >= value) {
                    return !previous || current - value < value - key(previous) ? entry : previous;
                }
                previous = entry;
            }
            return null;
        }

        // A late observation can appear on its original curve without revising published grid values.
        _estimate(channel, time, includeLate = false, cursor, deadline = Infinity,
            list = cursor?.events ?? this.rawEvents?.(channel) ?? this.events.get(channel)) {
            if (time < (this.liveStarts?.get(channel)?.time ?? -Infinity) || !list?.length) return null;
            const available = includeLate || list.at(-1).sealedThrough < time ? list.length
                : eventBoundary(list, time, list.length, false, cursor?.available);
            const low = eventBoundary(list, time, available, true, cursor?.index);
            if (cursor) { cursor.available = available; cursor.index = low; }
            const ttl = this._samplingRule(time)?.holdMs ?? this.expiry[channel] * 1000;
            const usable = i => {
                if (i < 0 || i >= available) return null;
                const point = list.at(i), delta = sampleTime(point) - time;
                if (deadline !== Infinity && point.sealedThrough >= time && !(point.origin?.captureTime <= deadline)) return null;
                return Number.isFinite(point.value) && (!ttl || Math.abs(delta) < ttl) ? point : null;
            };
            const left = usable(low - 1), precedingTime = left ? sampleTime(left) : NaN;
            const method = this.sampleMethods?.[channel] ?? 'hold';
            if (method === 'hold' || precedingTime === time) return left;
            const right = usable(low);
            if (method === 'nearest') {
                if (right?.origin?.breakBefore) return left;
                if (!left || !right) return left ?? right;
                return time - sampleTime(left) < sampleTime(right) - time ? left : right;
            }
            if (!left || !right || right.origin?.breakBefore) return null;
            const leftTime = sampleTime(left), h = sampleTime(right) - leftTime, x = (time - leftTime) / h;
            if (!(h > 0)) return null;
            const estimate = value => ({ value, timestamp: time, origin: x < .5 ? left.origin : right.origin, recovered: true });
            const linear = (1 - x) * left.value + x * right.value;
            if (method === 'quadratic' || method === 'spline') {
                const neighbor = (index, step) => {
                    const stamp = sampleTime(list.at(index));
                    for (let next = index + step; ; next += step) {
                        const point = usable(next);
                        if (!point || list.at(step < 0 ? next + 1 : next).origin?.breakBefore) return null;
                        if (sampleTime(point) !== stamp) return { point, index: next };
                    }
                };
                const before = neighbor(low - 1, -1), after = neighbor(low, 1);
                if (method === 'spline') {
                    let cubic = NaN;
                    if (before && after) cubic = cubicCorrection(before.point, left, right, after.point, 1, x, cursor);
                    else if (before) {
                        const earlier = neighbor(before.index, -1);
                        if (earlier) cubic = cubicCorrection(earlier.point, before.point, left, right, 2, x, cursor);
                    } else if (after) {
                        const later = neighbor(after.index, 1);
                        if (later) cubic = cubicCorrection(left, right, after.point, later.point, 0, x, cursor);
                    }
                    if (Number.isFinite(linear + cubic)) return estimate(linear + cubic);
                }
                const extra = (before ?? after)?.point;
                if (extra) {
                    const u = (sampleTime(extra) - leftTime) / h;
                    const quadratic = linear + x * (x - 1) * (extra.value - left.value - u * (right.value - left.value)) / (u * (u - 1));
                    if (Number.isFinite(quadratic)) return estimate(quadratic);
                }
            }
            return Number.isFinite(linear) ? estimate(linear) : null;
        }
        _eventValue(channel, time, cursor) {
            const event = this._estimate(channel, time, false, cursor);
            if (cursor?.trackRecovery) cursor.recovered = event && (event.recovered || Math.abs(sampleTime(event) - time) > 1e-8);
            return event?.value ?? NaN;
        }
        _event(channel, time, readHistory = false) {
            return readHistory ? this._historyEvent(channel, time) : this._estimate(channel, time);
        }

        _historyEvent(channel, time, cursor) {
            const committed = this._estimate(channel, time, false, cursor);
            if (committed) return committed;
            const list = cursor?.events ?? this.rawEvents?.(channel) ?? this.events.get(channel);
            if (!(list?.at(-1)?.sealedThrough >= time)) return committed;
            // An RX batch can be timestamped on time but reach the page late.
            // Repair missing historical raw samples while retaining committed formula inputs.
            const waitMs = this._samplingRule(time)?.waitMs ?? this.waitMs;
            return this._estimate(channel, time, true, undefined, time + waitMs, list);
        }

        getValue(channel, index) {
            if (channel < 0 || channel >= this.rawChannelCount) return super.getValue(channel, index);
            const time = this.timestampAt(index);
            return Number.isFinite(time) ? this._historyEvent(channel, time)?.value ?? NaN : NaN;
        }

        copyChannel(channel, start = 0, end = this.length) {
            if (channel < 0 || channel >= this.rawChannelCount) return super.copyChannel(channel, start, end);
            const first = Math.max(0, start), last = Math.min(this.length, end);
            const values = new Float64Array(Math.max(0, last - first));
            if (!values.length) return values;
            const cursor = { events: this.rawEvents?.(channel)?.readView?.() };
            for (let offset = 0; offset < values.length; offset++)
                values[offset] = this._historyEvent(channel, this.timestampAt(first + offset), cursor)?.value ?? NaN;
            return values;
        }

        readLiveSpectrumChannel(channel, { time: anchor, step, first, count }) {
            const list = this.rawEvents(channel);
            const events = list.readView?.() ?? list;
            const cursor = { events };
            const values = new Float64Array(count).fill(NaN), cuts = new Uint8Array(count), recovered = new Uint8Array(count);
            for (let offset = 0; offset < count; offset++) {
                const time = anchor + (first + offset) * step;
                const previous = cursor.index;
                const sample = this._estimate(channel, time, true, cursor);
                if (cursor.index === undefined) continue;
                for (let i = previous ?? cursor.index; i < cursor.index; i++) {
                    const point = events.at(i);
                    if (!point.origin || point.origin.breakBefore || !Number.isFinite(point.value)) cuts[offset] = 1;
                }
                const left = cursor.index > 0 ? events.at(cursor.index - 1) : null;
                const right = events.at(cursor.index);
                if (!left?.origin || !Number.isFinite(left.value) ||
                    right?.origin?.breakBefore && sampleTime(left) < time) continue;
                if (sample) {
                    values[offset] = sample.value;
                    recovered[offset] = Number(Math.abs(sampleTime(left) - time) > 1e-8);
                }
            }
            return { values, cuts, recovered };
        }

        fftSnapshot(channel, start, end, packed = false) {
            const events = this.rawEvents(channel) ?? [];
            const first = Math.max(0, start), length = Math.max(0, Math.min(end, this.length) - first);
            // A sparse source is cheaper to send as events than as expanded synchronized samples.
            if (channel < 0 || channel >= this.rawChannelCount || length < 16384 ||
                events.length > Math.min(32768, length / 8)) return null;
            return { length, head: this.head + first, segments: this.segments.map(({ first, time, step }) => ({ first, time, step })),
                samplingRules: this.samplingRules, liveStart: this.liveStarts.get(channel),
                method: this.sampleMethods?.[channel], expiry: this.expiry[channel], waitMs: this.waitMs,
                events: packed ? packFftEvents(events) : Array.from(events, ({ timestamp, traceTime, value, sealedThrough, origin }) => ({
                    timestamp, traceTime, value, sealedThrough,
                    origin: origin && { breakBefore: origin.breakBefore, captureTime: origin.captureTime }
                })) };
        }

        backendFrequencyRead(channels, start, end) {
            const length = Math.max(0, Math.min(end, this.length) - start);
            if (!this.backendWorkspaceKey || !this.backendCursor?.token || start < 0 || length < 16384 ||
                channels.some(channel => channel < 0 || channel >= this.rawChannelCount ||
                    (this.rawEvents(channel)?.length ?? 0) > Math.min(32768, length / 8))) return null;
            return { key: this.backendWorkspaceKey, token: this.backendCursor.token,
                ranges: channels.map(channel => ({ channel, start: this.head + start,
                    end: this.head + start + length })) };
        }

        clear() {
            super.clear();
            this.earliestTrace = Infinity; this.latestTrace = -Infinity;
            this.rawTraceSnapshots = null;
            this.sourceHistories = new Map();
            this.liveStarts ??= new Map();
            this.samplingRules = this.gridRule ? [{ time: -Infinity, ...this.gridRule }] : [];
        }

        _samplingRule(time) {
            const rules = this.samplingRules;
            const latest = rules?.at(-1);
            if (!latest || time >= latest.time) return latest;
            let low = 0, high = rules.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (rules[mid].time <= time) low = mid + 1;
                else high = mid;
            }
            return rules[low - 1];
        }

        updateGrid(sampleRate, holdMs, waitMs) {
            const { active, lastTimestamp, samplingRules } = this;
            if (sampleRate !== this.sampleRate) {
                if (active?.count === 0) this.segments.pop();
                this.stop();
                this.sampleRate = sampleRate;
                if (active) this.start(Math.max(active.time, lastTimestamp + 1000 / sampleRate));
            }
            const cutover = this.active ? this.active.time + this.active.count * this.active.step
                : lastTimestamp + .001;
            while (samplingRules.length && samplingRules.at(-1).time > lastTimestamp) samplingRules.pop();
            this.gridRule = { holdMs, waitMs };
            this.waitMs = waitMs;
            this.samplingRules.push({ time: Number.isFinite(lastTimestamp) ? cutover : -Infinity, ...this.gridRule });
            this.version++;
        }

        discardOldest(count) {
            super.discardOldest(count);
            const first = this.timestampAt(0);
            const rules = this.samplingRules;
            if (!rules?.length || !Number.isFinite(first)) return;
            let drop = 0;
            while (drop + 1 < rules.length && rules[drop + 1].time <= first) drop++;
            if (drop) rules.splice(0, drop);
        }

        recordValues(time, values, origin, traceTime = time) {
            this.earliestTrace = Math.min(this.earliestTrace, traceTime);
            this.latestTrace = Math.max(this.latestTrace, traceTime);
            // An invalid observation carries no value. Only stream boundaries
            // should prevent interpolation between the surrounding valid samples.
            const invalid = origin && !origin.breakBefore && values.some(([, value]) => !Number.isFinite(value));
            let samples = invalid ? values.filter(([, value]) => Number.isFinite(value)) : values;
            if (this.liveStarts.size) samples = samples.filter(([channel]) => {
                const start = this.liveStarts.get(channel);
                return !start || traceTime >= start.time && !(origin?.timestamp < start.receivedAt);
            });
            super.recordValues(time, samples, origin, traceTime);
            for (const [channel] of samples) {
                const event = this.events.get(channel).at(-1);
                event.sealedThrough = this.lastTimestamp;
            }
        }

        rawTraceAt(channel, start, end, bounds) {
            if (channel >= this.rawChannelCount) return null;
            const { first, last } = bounds ?? this.timeBounds(start, end);
            if (this.rawTraceSnapshots?.version !== this.version)
                this.rawTraceSnapshots = { version: this.version, traces: new Map() };
            const { traces } = this.rawTraceSnapshots;
            const key = [channel, first, last, this.sampleMethods?.[channel], this.expiry[channel]].join(':');
            if (traces.has(key)) return traces.get(key);
            const events = this.rawEvents(channel) ?? [];
            const latest = events.at(-1)?.origin ?? events.at(-2)?.origin;
            const trace = latest?.probeRate > 0 ? this._readProbeTrace(channel, first, last, events)
                : this._readRawTrace(channel, first, last, events);
            // The views also hold these snapshots, so share a bounded number of them.
            if (trace.times.length <= 131072) {
                if (traces.size === 8) traces.delete(traces.keys().next().value);
                traces.set(key, trace);
            }
            return trace;
        }

        _readProbeTrace(channel, first, last, events) {
            const times = [], values = [], recoveredIndices = new Set();
            const entries = events.readView?.() ?? events;
            first = Math.max(first, sampleTime(entries.at(0)), this.liveStarts.get(channel)?.time ?? -Infinity);
            const start = Math.max(0, eventBoundary(entries, first, entries.length, true) - 1);
            const cursor = { events: entries };
            // Anchor every rate to the shared time axis. Using a nearby whole
            // second keeps fractional sampling intervals precise at epoch times.
            const anchor = Math.floor(first / 1000) * 1000;
            let left = entries.at(start), gap = false;
            for (let index = start; left && sampleTime(left) <= last; index++) {
                const right = entries.at(index + 1);
                const time = sampleTime(left), next = right ? sampleTime(right) : Infinity;
                const expiry = this._samplingRule(time)?.holdMs ?? this.expiry[channel] * 1000;
                const connected = right && Number.isFinite(right.value) && !right.origin?.breakBefore &&
                    (!expiry || next - time < expiry);
                const rate = left.origin?.probeRate;
                if (rate > 0 && Number.isFinite(left.value)) {
                    const step = 1000 / rate, from = Math.max(first, time);
                    let tick = Math.floor((from - anchor) / step);
                    if (anchor + tick * step < from) tick++;
                    for (let stamp = anchor + tick * step; stamp <= last && stamp < next && (stamp === time || connected);
                        stamp = anchor + ++tick * step) {
                        const value = stamp === time ? left.value : this._estimate(channel, stamp, true, cursor)?.value;
                        if (!Number.isFinite(value)) { gap = true; continue; }
                        if (gap && times.length) { times.push(stamp); values.push(NaN); }
                        gap = false;
                        if (stamp !== time) recoveredIndices.add(times.length);
                        times.push(stamp); values.push(value);
                    }
                }
                if (!connected || !Number.isFinite(left.value)) gap = true;
                left = right;
            }
            return { times, values, recoveredIndices };
        }

        _readRawTrace(channel, first, last, entries = this.rawEvents(channel) ?? []) {
            first = Math.max(first, this.liveStarts.get(channel)?.time ?? -Infinity);
            let low = 0, high = entries.length;
            while (low < high) { const mid = (low + high) >>> 1; if (sampleTime(entries.at(mid)) < first) low = mid + 1; else high = mid; }
            const start = low, end = eventBoundary(entries, last, entries.length, true, start);
            const times = new Array(end - start), values = new Array(end - start);
            let recoveredIndices, syntheticStart = false, length = 0;
            const append = (time, value) => {
                times[length] = time; values[length++] = value;
            };
            const appendRecovered = time => {
                const value = this._estimate(channel, time, true)?.value ?? NaN;
                if (Number.isFinite(value)) (recoveredIndices ??= new Set()).add(length);
                append(time, value);
            };
            const breaks = (left, right, time) => {
                const expiry = this._samplingRule(time)?.holdMs ?? this.expiry[channel] * 1000;
                return right.origin?.breakBefore || expiry > 0 && sampleTime(right) - sampleTime(left) >= expiry;
            };
            const boundary = (left, right, time) => {
                if (!left || !right || time <= sampleTime(left) || time >= sampleTime(right) ||
                    right.origin?.breakBefore || !Number.isFinite(left.value) || !Number.isFinite(right.value)) return false;
                let value;
                if (right.origin?.missingBefore) value = this._estimate(channel, time, true)?.value;
                else if (!breaks(left, right, time)) value = left.value + (right.value - left.value) *
                    (time - sampleTime(left)) / (sampleTime(right) - sampleTime(left));
                if (!Number.isFinite(value)) return false;
                append(time, value);
                return true;
            };
            const fillMissing = (left, right) => {
                const { missingBefore: count, period } = right?.origin ?? {};
                if (!left || !Number.isSafeInteger(count) || count <= 0 || !(period > 0) || right.origin?.breakBefore) return false;
                const leftTime = sampleTime(left), rightTime = sampleTime(right), startTime = rightTime - count * period;
                const timeAt = slot => startTime + slot * period;
                // Compare the timestamps we will plot to avoid dropping a slot on
                // a viewport edge when a fractional period is rounded.
                const lowerBound = accepts => {
                    let low = 0, high = count;
                    while (low < high) {
                        const mid = Math.floor((low + high) / 2);
                        if (accepts(timeAt(mid))) high = mid; else low = mid + 1;
                    }
                    return low;
                };
                const from = lowerBound(time => time >= first && time > leftTime);
                const end = lowerBound(time => time > last || time >= rightTime);
                if (!length && (from >= end || timeAt(from) !== first)) syntheticStart = boundary(left, right, first);
                // Large outages need only a bounded number of display points.
                const stride = Math.max(1, Math.ceil((end - from) / 256));
                for (let slot = from; slot < end; slot += stride) appendRecovered(timeAt(slot));
                if (end > from + 1 && (end - 1 - from) % stride) appendRecovered(timeAt(end - 1));
                return true;
            };
            let previous = start ? entries.at(start - 1) : undefined;
            if (!entries.at(start)?.origin?.missingBefore) syntheticStart = boundary(previous, entries.at(start), first);
            const sequential = entries.range?.(start, end);
            for (let i = start; i < end; i++) {
                const entry = sequential ? sequential.next().value : entries.at(i);
                const time = sampleTime(entry), origin = entry.origin;
                const repaired = origin?.missingBefore && fillMissing(previous, entry);
                if (!repaired && length && breaks(previous, entry, time)) append(time, NaN);
                append(time, entry.value);
                previous = entry;
            }
            fillMissing(previous, entries.at(end));
            const syntheticEnd = last !== first && times[length - 1] !== last && boundary(previous, entries.at(end), last);
            times.length = values.length = length;
            return { times, values, recoveredIndices, syntheticStart, syntheticEnd };
        }
    }

    class WorkspaceChannelCapture {
        constructor(settings, capacity, options = {}) {
            this.onChange = options.onChange ?? (() => {});
            this.resolveFrame = options.resolveFrame ?? (() => null);
            this.memoryLimit = options.memoryLimit ?? (() => Infinity);
            this.sourceBacked = options.sourceBacked === true;
            this.capacity = capacity; this.epoch = 0; this.paused = false; this.pauses = []; this.disposed = false;
            this.numericSource = { id: 'workspace-channels', kind: 'numeric', sampleRate: {}, generation: 0 };
            this.numericSource.ready = Promise.resolve(this.numericSource);
            this.dataEngine = { mode: 'Data_Array', choices: () => [], globals: {}, config: { mappings: [] } };
            this.configure(settings);
        }

        get settings() {
            const { channelDefinitions, channelNames, channelColors } = this.dataEngine.globals;
            return { mappings: this.mappings, sampleRate: this.sampleRate, holdMs: this.holdMs, waitMs: this.waitMs,
                rebuildSyncHistory: this.rebuildSyncHistory, methods: this.methods,
                channelDefinitions, channelNames, channelColors, timebases: this.timebases };
        }
        get alignmentLabel() {
            const labels = new Set(this.mappings.map(({ sourceId }) => {
                const settings = this.appliedTimebases[sourceId];
                if (settings?.mode === 'fixed') return settings.sequenceChannelId ? '固定率 · 设备帧序号' : '固定率估算';
                if (settings?.mode === 'device') return settings.deviceClock === 'shared' ? '共用设备时钟' : '设备时间 · 首帧锚定';
                return '近似对齐';
            }));
            return '全局通道 · ' + (labels.size > 1 ? '混合时基' : labels.values().next().value ?? '近似对齐');
        }
        acquireSource() { return this.numericSource; }
        releaseSource() {}

        requiredSources(widgets, requestedSources = []) {
            return new Set(this.requiredColumns(widgets, requestedSources).keys());
        }

        presentationInputs(widget, progress, readInput) {
            const { frames } = this.numericSource, { type, settings } = widget;
            let groups;
            if (type === 'xy') groups = settings.pairs.filter(pair => pair.visible)
                .map(pair => [pair.id ?? `${pair.x}/${pair.y}`, [pair.x, pair.y]]);
            else if (type === 'wave' && settings.plotContent !== 'response') {
                const visible = settings.channels.flatMap((channel, index) => channel?.visible ? [index] : []);
                groups = progress.mode === 'time' ? visible.map(index => [index, [index]]) : [['fft', visible]];
            } else if (type === 'wavelet' || type === 'histogram')
                groups = [[type === 'wavelet' ? 'stft' : 'histogram', [settings.channel]]];
            else return progress;

            const inputByChannel = new Map(), byId = new Map(progress.tracks.map(track => [track.id, track]));
            const waitingSources = new Map();
            const tracks = groups.map(([id, channels]) => {
                const remaining = [...channels], seen = new Set(), inputs = new Map();
                let formula = false;
                while (remaining.length) {
                    const channel = remaining.pop();
                    if (!Number.isInteger(channel) || channel < 0 || seen.has(channel)) continue;
                    seen.add(channel);
                    const mapping = this.mappings[channel];
                    if (!mapping) {
                        const entry = frames.engine.entries.get(channel + 1);
                        if (entry?.definition.type !== 'formula') continue;
                        formula = true;
                        for (const number of entry.dependencies) remaining.push(number - 1);
                        continue;
                    }
                    if (!inputByChannel.has(channel)) {
                        const source = readInput(mapping.sourceId);
                        const latest = frames.latestRawTraceTime(channel);
                        inputByChannel.set(channel, { id: mapping.sourceId, name: source?.name ?? mapping.sourceId,
                            connected: source?.connected ?? null, latest: latest ?? null,
                            waiting: source?.connected === false || !Number.isFinite(latest) });
                    }
                    const input = inputByChannel.get(channel), previous = inputs.get(input.id);
                    if (!previous || input.waiting && !previous.waiting || input.latest < previous.latest) inputs.set(input.id, input);
                    if (input.waiting) waitingSources.set(input.id, input.name);
                }
                const sources = [...inputs.values()], through = frames.timestampAt(frames.length - 1);
                const aligned = formula || type === 'xy' && new Set(channels.map(index => this.mappings[index]?.sourceId)).size > 1 &&
                    progress.mode === 'trajectory';
                const synchronizationPending = aligned && sources.length > 0 &&
                    Math.min(...sources.map(input => input.latest ?? -Infinity)) > (Number.isFinite(through) ? through : -Infinity);
                const track = byId.get(id) ?? { id };
                const status = sources.some(input => input.waiting) ? 'source-wait' :
                    synchronizationPending ? 'sync-wait' : progress.status === 'no-input' && Number.isFinite(track.ready)
                        ? 'current' : progress.status;
                return { ...track, status, sources, ...(aligned && { synchronizedThrough: Number.isFinite(through) ? through : null }) };
            });
            const status = waitingSources.size ? 'source-wait' : tracks.some(track => track.status === 'sync-wait') ? 'sync-wait' :
                tracks.some(track => track.status === 'current') ? 'current' : progress.status;
            return { ...progress, status, tracks, waitingSources: [...waitingSources.values()] };
        }

        requiredColumns(widgets, requestedSources = [], requestedChannels = []) {
            const { frames } = this.numericSource;
            const required = new Map(Array.from(requestedSources, id => [id, new Set()]));
            const include = index => {
                const mapping = this.mappings[index];
                if (!mapping) return;
                if (!required.has(mapping.sourceId)) required.set(mapping.sourceId, new Set());
                required.get(mapping.sourceId).add(mapping.number - 1);
            };
            for (const channel of frames._formulaInputs(frames.engine)) include(channel);
            for (const channel of requestedChannels) include(channel);
            let needsClock = frames.definitions.some(definition => definition.type === 'formula');
            for (const { capture, type, settings } of widgets) {
                if (capture !== this) continue;
                if (type === 'wave' && settings.plotContent !== 'response') {
                    for (const [index, channel] of settings.channels.entries()) if (channel?.visible) {
                        include(index);
                        needsClock = true;
                    }
                } else if (type === 'xy') {
                    for (const pair of settings.pairs) if (pair.visible) {
                        include(pair.x);
                        include(pair.y);
                        needsClock = true;
                    }
                } else if (type === 'wavelet' || type === 'histogram') {
                    include(settings.channel);
                    needsClock ||= frames.isSignal(settings.channel);
                }
            }
            // Any mapped source can drive a grid with no direct sample dependency.
            if (!required.size && needsClock) for (const { sourceId } of this.mappings) required.set(sourceId, new Set());
            return required;
        }

        configure(input, beforeCommit = () => {}) {
            const config = normalizeWorkspaceChannels(input);
            const { mappings, sampleRate, holdMs, channelDefinitions, channelNames, channelColors, timebases } = config;
            const count = Math.max(1, mappings.length), expiry = {};
            for (let i = 0; i < count; i++) expiry[i] = holdMs / 1000;
            const frames = new WorkspaceSynchronizedFrames(count, this.capacity, { sampleRate, expiry, definitions: channelDefinitions,
                names: channelNames, symbolVersion: 2, resolveFrame: this.resolveFrame, onChange: () => this.onChange() });
            frames.retainedPredecessors = 3;
            frames.updateGrid(sampleRate, holdMs, config.waitMs);
            frames.channelSourceIds = mappings.map(entry => entry.sourceId);
            frames.rawMappings = mappings;
            frames.channelPacketGroups = [];
            frames.useFormulaInputsOnly = true;
            frames.sampleMethods = mappings.map(entry => config.methods[entry.sourceId] ?? 'hold');
            if (frames.estimatedMemoryBytes > this.memoryLimit()) throw new Error('全局通道状态超过内存预算');
            beforeCommit();
            this.numericSource.frames?.dispose();
            Object.assign(this, { mappings, sampleRate, holdMs, waitMs: config.waitMs, rebuildSyncHistory: config.rebuildSyncHistory,
                methods: config.methods, timebases, appliedTimebases: { ...timebases } });
            this.mappedSourceCount = new Set(mappings.map(entry => entry.sourceId)).size;
            const records = mappings.map((entry, index) => ({ number: index + 1, id: idFor(entry), name: channelNames[index] }));
            Object.assign(this.dataEngine.globals, { channelsCount: String(count), channelNames, channelColors, channelDefinitions,
                channelRecords: records, rebuildHistory: true, symbolVersion: 2 });
            Object.assign(this.numericSource, { frames, sampleRate: { rate: sampleRate } });
            this.numericSource.generation++; this.epoch++;
            this.cursors = new Map();
            this.clockAnchors = new Map();
            this.clockCuts = new Map();
            this.sharedAnchor = {};
            this.latestReceipt = -Infinity; this.pendingGrid = false;
            this.lastEventTime = -Infinity;
            this.onChange();
        }

        changeGridForFuture({ sampleRate = this.sampleRate, holdMs = this.holdMs, waitMs = this.waitMs,
            rebuildSyncHistory = this.rebuildSyncHistory }) {
            const frames = this.numericSource.frames;
            if (!this.backendSync?.available && (frames.sampleRate !== sampleRate ||
                frames.gridRule.holdMs !== holdMs || frames.gridRule.waitMs !== waitMs))
                frames.updateGrid(sampleRate, holdMs, waitMs);
            this.numericSource.sampleRate.rate = sampleRate;
            Object.assign(this, { sampleRate, holdMs, waitMs, rebuildSyncHistory });
        }

        setPaused(paused, now) {
            if (this.paused === paused) return;
            this.paused = paused;
            if (paused) this.pauseStarted = now;
            else {
                const duration = Math.max(0, now - this.pauseStarted);
                if (duration) this.pauses.push({ start: this.pauseStarted, end: now,
                    total: (this.pauses.at(-1)?.total ?? 0) + duration });
                this.pauseStarted = null;
            }
        }

        pauseSection(timestamp, pauses = this.pauses) {
            let lo = 0, hi = pauses.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (pauses[mid].end <= timestamp) lo = mid + 1; else hi = mid;
            }
            return lo;
        }

        plotTime(timestamp, section = this.pauseSection(timestamp)) {
            return timestamp - (this.pauses[section - 1]?.total ?? 0);
        }

        receiveTime(time) {
            let lo = 0, hi = this.pauses.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1, { end, total } = this.pauses[mid];
                if (end - total <= time) lo = mid + 1; else hi = mid;
            }
            return time + (this.pauses[lo - 1]?.total ?? 0);
        }

        startLiveColumns(added, receivedAt) {
            const { frames } = this.numericSource;
            const start = { receivedAt, time: this.plotTime(Math.min(receivedAt, this.pauseStarted ?? Infinity)) };
            for (const [index, { sourceId, number }] of this.mappings.entries()) {
                if (added.get(sourceId)?.has(number - 1) && !frames.liveStarts.has(index)) {
                    frames.liveStarts.set(index, start);
                    frames.version++;
                }
            }
        }

        liveSourceStart(channels) {
            const { liveStarts } = this.numericSource.frames;
            if (!liveStarts.size || !channels.length) return -Infinity;
            let earliest = Infinity;
            for (const channel of channels) {
                const start = liveStarts.get(channel);
                if (!start) return -Infinity;
                earliest = Math.min(earliest, start.receivedAt);
            }
            return earliest;
        }

        firstLiveRow(frames, receivedAt) {
            if (!Number.isFinite(receivedAt)) return 0;
            let low = 0, high = frames.length;
            if ((frames.timestampsMonotonic ?? frames.raw?.timestampsMonotonic) === false) {
                while (low < high && frames.timestampAt(low) < receivedAt) low++;
                return low;
            }
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (frames.timestampAt(middle) < receivedAt) low = middle + 1; else high = middle;
            }
            return low;
        }

        createAlignmentReplay(settings = this.settings, preserveClockCuts = false) {
            const replay = new WorkspaceChannelCapture(settings, this.capacity, {
                resolveFrame: this.resolveFrame, memoryLimit: this.memoryLimit, sourceBacked: this.sourceBacked
            });
            replay.pauses = this.pauses;
            replay.numericSource.frames.liveStarts = new Map(this.numericSource.frames.liveStarts);
            if (preserveClockCuts) {
                for (const [id, state] of this.clockCuts)
                    replay.clockCuts.set(id, { ...state, changes: state.changes.slice() });
                this.backendSync?.inheritReplayClocks?.(this, replay);
            }
            this.copyClockAnchorsTo(replay, preserveClockCuts);
            return replay;
        }

        copyClockAnchorsTo(replay, preserveClockCuts) {
            for (const [id, segments] of this.clockAnchors) {
                const current = segments.get(this.cursors.get(id)?.clockFrom ?? -1);
                const retained = preserveClockCuts ? segments : current?.policy === JSON.stringify(this.timebases[id])
                    ? [[-1, current]] : [];
                const copy = new Map(Array.from(retained, ([from, { policy, anchors }]) =>
                    [from, { policy, anchors: S.cloneSourceTimebaseAnchors(anchors) }]));
                if (copy.size) replay.clockAnchors.set(id, copy);
            }
            if (replay.clockAnchors.has(this.sharedAnchor.sourceId)) replay.sharedAnchor = { ...this.sharedAnchor };
        }

        finishAlignmentReplay(replay) {
            const previous = this.numericSource.frames;
            const updated = replay.numericSource.frames;
            updated.onChange = () => this.onChange();
            Object.assign(this.numericSource, { frames: updated, generation: this.numericSource.generation + 1 });
            Object.assign(this, { cursors: replay.cursors, clockAnchors: replay.clockAnchors, clockCuts: replay.clockCuts, sharedAnchor: replay.sharedAnchor,
                latestReceipt: replay.latestReceipt, pendingGrid: replay.pendingGrid, lastEventTime: replay.lastEventTime,
                appliedTimebases: { ...replay.timebases } });
            this.epoch++;
            this.numericSource.sampleRate.rate = replay.sampleRate;
            previous.dispose();
            this.onChange();
        }

        clear() {
            this.numericSource.frames.clear();
            this.numericSource.generation++; this.epoch++;
            this.cursors.clear();
            this.clockAnchors.clear(); this.clockCuts.clear(); this.sharedAnchor = {};
            this.latestReceipt = this.lastEventTime = -Infinity; this.pendingGrid = false;
            this.onChange();
        }
        resize(capacity) { this.capacity = capacity; this.numericSource.frames.resize(capacity); this.trim(); }
        trim() {
            const frames = this.numericSource.frames, totalBudget = this.memoryLimit();
            const sourceBudget = totalBudget / Math.max(1, 2 * this.mappedSourceCount);
            for (const history of frames.sourceHistories.values()) history.trim(sourceBudget);
            const sourceBytes = frames.sourceHistoryBytes, budget = totalBudget - Math.min(totalBudget / 2, sourceBytes);
            while (frames.length > 1 && frames.estimatedMemoryBytes - sourceBytes > budget)
                frames.discardOldest(Math.min(frames.length - 1, Math.max(1, Math.ceil(frames.length / 4))));
            if (frames.estimatedMemoryBytes - sourceBytes > budget) {
                // A read batch can contain many real samples with the same timestamp.
                const eventLimit = Math.max(1, Math.floor(budget / Math.max(1, frames.events.size) / 256));
                const limit = Math.max(1, Math.floor(budget / 512));
                let dropped = frames.origins.discardFirst(frames.origins.length - limit);
                for (const events of frames.events.values()) dropped += events.discardFirst(events.length - eventLimit);
                if (dropped) frames.version++;
            }
        }
        updateChannelDefinitions(definitions, options) {
            const frames = this.numericSource.frames;
            const engine = new S.ChannelOperations(frames.rawChannelCount, definitions, { names: this.dataEngine.globals.channelNames, symbolVersion: 2 });
            if (engine.requiredMemoryBytes * 2 + frames.estimateAppendMemory() > this.memoryLimit())
                throw new Error('全局运算通道状态超过内存预算');
            if (this.backendSync?.available) return this.backendSync.updateDefinitions(this, definitions, options);
            frames.names = this.dataEngine.globals.channelNames;
            return frames.updateDefinitions(definitions, options);
        }

        ingest(events, finish = true, until = Infinity) {
            if (!events.length) {
                const added = finish ? this.advanceGrid(Math.min(until, this.lastEventTime)) : 0;
                if (added) { this.trim(); this.onChange(); }
                return added;
            }
            const frames = this.numericSource.frames, capacity = frames.capacity, version = frames.version;
            let added;
            // Reclaim once after the batch instead of checking retention for each event.
            frames.capacity += Math.min(1024, events.length);
            try {
                for (const { time, values, origin, ref } of events) {
                    if (!Number.isFinite(time)) continue;
                    const normalized = Math.max(time, this.lastEventTime);
                    if (normalized - this.lastEventTime > capacity * 1000 / this.sampleRate && frames.active) {
                        frames.advance(this.lastEventTime);
                        frames.stop();
                    }
                    frames.start(normalized);
                    if (ref) frames.recordSource(normalized, ref, origin, time);
                    else frames.recordValues(normalized, values, origin, time);
                    this.lastEventTime = normalized;
                }
                added = Number.isFinite(this.lastEventTime) ? this.advanceGrid(Math.min(until, this.lastEventTime), finish) : 0;
            } finally {
                frames.capacity = capacity;
                if (frames.length > capacity) frames.discardOldest(frames.length - capacity);
            }
            if (frames.version === version) frames.version++;
            this.trim(); this.onChange();
            return added;
        }

        advanceGrid(target, inclusive = true) {
            const frames = this.numericSource.frames;
            if (!frames.active || !Number.isFinite(target)) return 0;
            const limit = 2048;
            const next = frames.active.time + frames.active.count * frames.active.step;
            const end = frames.definitions.some(d => d.type === 'formula') ? Math.min(target, next + limit * frames.active.step) : target;
            const added = frames.advance(end, end < target || inclusive, 6);
            const nextTick = frames.active.time + frames.active.count * frames.active.step;
            this.pendingGrid = inclusive ? nextTick <= target : nextTick < target;
            return added;
        }

        hasRetainedClockChanges({ settings, capture }) {
            const source = alignmentInput(capture), clocks = this.clockCuts.get(settings.id);
            return Boolean(source?.frames.length && clocks && clocks.epoch === capture.epoch &&
                clocks.generation === source.generation);
        }

        changeTimebaseForFuture({ settings, capture }, previousTiming, previousOffset) {
            const id = settings.id, timing = this.timebases[id];
            this.appliedTimebases[id] = timing;
            const engine = capture.dataEngine;
            if (engine.mode === 'Raw_Data' || !this.mappings.some(entry => entry.sourceId === id)) return;
            const source = alignmentInput(capture);
            if (!source || source.rebuilding) return;
            const frames = source.frames;
            const last = frames.frameOrdinalAt(frames.length - 1);
            const existing = this.cursors.get(id);
            if (!existing && !Number.isFinite(last)) return;
            const from = Number.isFinite(last) ? last + 1 : (existing?.readFrame ?? -1) + 1;
            const initialTiming = engine.audioInput ? S.normalizeSourceTimebase() : previousTiming;
            const change = { from, timing: engine.audioInput ? S.normalizeSourceTimebase() : timing, offset: settings.timeOffsetMs ?? 0 };
            let clocks = this.clockCuts.get(id);
            if (!clocks || clocks.epoch !== capture.epoch || clocks.generation !== source.generation) {
                clocks = { epoch: capture.epoch, generation: source.generation, from: existing?.clockFrom ?? -1,
                    timing: initialTiming, offset: previousOffset, changes: [] };
                this.clockCuts.set(id, clocks);
            }
            if (clocks.changes.at(-1)?.from === from) clocks.changes.pop();
            clocks.changes.push(change);
            const first = frames.frameOrdinalAt(0);
            while (clocks.changes[0]?.from <= first) {
                const oldest = clocks.changes.shift();
                Object.assign(clocks, oldest);
            }
            if (this.backendSync?.available) {
                this.backendSync.changeTimebase(this, { id, from, timing, previousTiming, previousOffset,
                    offset: settings.timeOffsetMs ?? 0, audio: Boolean(engine.audioInput) });
                return;
            }
            const cursor = existing ?? this.createCursor(id, source, capture.epoch, initialTiming, previousOffset);
            this.cursors.set(id, cursor);
            if (cursor.timebaseChanges.at(-1)?.from === from) cursor.timebaseChanges.pop();
            cursor.timebaseChanges.push(change);
            cursor.timebaseChanged = true;
        }

        setCursorClock(id, cursor, timing, offset, from) {
            const policy = JSON.stringify(timing);
            const segments = this.clockAnchors.get(id) ?? new Map();
            this.clockAnchors.set(id, segments);
            let state = segments.get(from);
            if (!state || state.policy !== policy) {
                const previous = segments.get(cursor.clockFrom);
                state = { policy, anchors: previous?.policy === policy ? previous.anchors : new Map() };
                segments.set(from, state);
            }
            cursor.clock = new S.SourceTimebase(timing, { offsetMs: offset, sharedAnchor: this.sharedAnchor,
                anchors: state.anchors, estimateLoss: true });
            if (Number.isFinite(cursor.lastTime)) cursor.clock.lastTime = cursor.lastTime - offset;
            Object.assign(cursor, { timing, clockFrom: from, batchStamp: null, prunedOrder: null });
        }

        createCursor(id, source, epoch, timing = S.normalizeSourceTimebase(this.timebases[id]), offset = 0) {
            const cursor = { source, generation: source.generation, epoch, readFrame: null, pending: [], timebaseChanges: [] };
            const clocks = this.clockCuts.get(id);
            let from = -1;
            if (clocks && clocks.epoch === epoch && clocks.generation === source.generation) {
                const first = source.frames.frameOrdinalAt(0);
                const previous = clocks.changes.findLastIndex(change => change.from <= first);
                const initial = clocks.changes[previous] ?? clocks;
                ({ timing, offset } = initial);
                from = initial.from ?? -1;
                cursor.timebaseChanges = clocks.changes.slice(previous + 1);
                cursor.timebaseChanged = true;
            }
            this.setCursorClock(id, cursor, timing, offset, from);
            return cursor;
        }

        markerIndex(timing, engine) {
            const id = timing.mode === 'fixed' ? timing.sequenceChannelId : timing.mode === 'device' ? timing.timestampChannelId : null;
            const channel = id && engine.globals.channelRecords?.find(entry => entry.type === 'raw' && entry.id === id);
            return channel ? channel.number - 1 : -1;
        }

        alignmentTargets(connections) {
            const mapped = new Set(this.mappings.map(entry => entry.sourceId));
            const targets = new Map();
            for (const { settings: { id }, capture } of connections) {
                if (!mapped.has(id)) continue;
                const source = alignmentInput(capture), frames = source?.frames;
                if (!frames?.length) continue;
                const first = frames.frameOrdinalAt(0), last = frames.frameOrdinalAt(frames.length - 1);
                const cursor = this.cursors.get(id);
                const valid = cursor?.source === source && cursor.generation === source.generation && cursor.epoch === capture.epoch;
                const read = valid ? cursor.readFrame : null;
                const start = Math.max(first, read === null ? last + 1 - this.capacity : read + 1);
                targets.set(id, { source, generation: source.generation, epoch: capture.epoch, start, last });
            }
            return targets;
        }

        collect(connections, cutoff = Infinity, limit = 1024, boundaries = null, deliveredThrough = cutoff) {
            const inputs = new Map();
            for (const [index, entry] of this.mappings.entries()) {
                const columns = inputs.get(entry.sourceId) ?? [];
                columns.push([index, entry.number - 1]); inputs.set(entry.sourceId, columns);
            }
            const lanes = [];
            let maxValuesPerEvent = 1;
            for (const { settings, capture, workspaceColumns } of connections) {
                const mapped = inputs.get(settings.id), engine = capture.dataEngine;
                if (!mapped) continue;
                const columns = workspaceColumns ? mapped.filter(([, local]) => workspaceColumns.has(local)) : mapped;
                const protocol = engine.mode === 'Self_Defined_Frame', source = alignmentInput(capture);
                if (!source) continue;
                const boundary = boundaries?.get(settings.id);
                if (boundaries && (boundary?.source !== source || boundary.generation !== source.generation ||
                    boundary.epoch !== capture.epoch)) continue;
                const frames = source.frames;
                const previous = this.cursors.get(settings.id);
                if (previous && (source !== previous.source || source.generation !== previous.generation || capture.epoch !== previous.epoch)) {
                    this.clear();
                    return this.collect(connections, cutoff, limit, boundaries, deliveredThrough);
                }
                const cursor = previous ?? this.createCursor(settings.id, source, capture.epoch,
                    engine.audioInput ? S.normalizeSourceTimebase() : this.timebases[settings.id], settings.timeOffsetMs ?? 0);
                const groups = protocol ? engine.syncSource?.frames.channelPacketGroups : null;
                if (cursor.packetGroups !== groups) {
                    for (const [global, local] of columns)
                        this.numericSource.frames.channelPacketGroups[global] = groups?.[local] ?? null;
                    cursor.packetGroups = groups;
                }
                this.cursors.set(settings.id, cursor);
                const { timing } = cursor;
                if (timing.mode !== 'receive' && frames.length) {
                    const firstOrder = frames.orderAt(0);
                    if (cursor.prunedOrder !== firstOrder) {
                        cursor.prunedOrder = firstOrder;
                        const stream = capture.history?.streamStartAt?.(frames.rawByteOffsetAt(0)) ?? 0;
                        const prefix = cursor.epoch + ':' + cursor.generation + ':';
                        cursor.clock.pruneBefore(prefix + stream, firstOrder);
                        const segments = this.clockAnchors.get(settings.id);
                        const { anchors } = segments.get(cursor.clockFrom);
                        for (const key of anchors.keys()) {
                            if (!key.startsWith(prefix) || Number(key.slice(prefix.length)) < stream) anchors.delete(key);
                        }
                        const firstOrdinal = frames.frameOrdinalAt(0);
                        let keepFrom = -1;
                        for (const from of segments.keys()) if (from <= firstOrdinal) keepFrom = Math.max(keepFrom, from);
                        for (const from of segments.keys()) if (from < keepFrom) segments.delete(from);
                    }
                }
                const first = frames.frameOrdinalAt(0);
                if (cursor.readFrame !== null && first > cursor.readFrame + 1) {
                    cursor.evictedUnread = (cursor.evictedUnread ?? 0) + first - cursor.readFrame - 1;
                    cursor.readFrame = first - 1;
                    cursor.retentionGap = true;
                }
                const receivedAt = this.liveSourceStart(columns.map(([global]) => global));
                const index = Math.max(this.firstLiveRow(frames, receivedAt), cursor.readFrame === null
                    ? frames.length - this.capacity : cursor.readFrame + 1 - first, 0);
                const end = boundary ? Math.min(frames.length, boundary.last + 1 - first) : frames.length;
                const sourceBacked = this.sourceBacked && !protocol;
                if (!sourceBacked) maxValuesPerEvent = Math.max(maxValuesPerEvent, columns.length);
                lanes.push({ cursor, columns, frames, protocol, engine, capture, index, end, sourceBacked, receivedAt,
                    markerIndex: this.markerIndex(timing, engine), id: settings.id });
            }
            const events = [];
            // One event comes from one lane. Source-backed events store a single frame reference.
            limit = Math.min(limit, Math.floor(131072 / maxValuesPerEvent));
            let work = limit + lanes.length, scanLimited = false, futureReceipt = Infinity;
            const peek = lane => {
                const { cursor, frames } = lane;
                while (!cursor.pending.length && lane.index < lane.end) {
                    if (work-- <= 0) { scanLimited = true; break; }
                    const index = lane.index, timestamp = frames.timestampAt(index);
                    if (timestamp > cutoff) { futureReceipt = Math.min(futureReceipt, timestamp); break; }
                    const order = frames.orderAt(index);
                    lane.index++;
                    const byteOffset = frames.rawByteOffsetAt(index);
                    const frameIndex = frames.frameOrdinalAt(index);
                    cursor.readFrame = frameIndex;
                    if (!Number.isFinite(timestamp) || timestamp < lane.receivedAt) continue;
                    const section = this.pauseSection(timestamp);
                    // A gap marker inserted at resume may fall inside the closed pause.
                    if (timestamp >= (this.pauses[section]?.start ?? Infinity)) continue;
                    let nextTimebase;
                    while (cursor.timebaseChanges[0]?.from <= frameIndex) nextTimebase = cursor.timebaseChanges.shift();
                    if (nextTimebase) {
                        this.setCursorClock(lane.id, cursor, nextTimebase.timing, nextTimebase.offset, nextTimebase.from);
                        lane.markerIndex = this.markerIndex(nextTimebase.timing, lane.engine);
                    }
                    let projected, marker;
                    if (lane.protocol) {
                        const record = lane.engine.decode(index)?.record;
                        if (!record || record.valid === false || record.known === false) continue;
                        projected = lane.engine.projectRecord(record, lane.markerIndex);
                        marker = projected.marker;
                    } else if (lane.markerIndex >= 0) marker = frames.getTimingValue(lane.markerIndex, index);
                    const stream = lane.capture.history?.streamStartAt?.(byteOffset) ?? 0;
                    const streamKey = cursor.epoch + ':' + cursor.generation + ':' + stream;
                    const joinPause = cursor.pauseSection !== undefined && cursor.pauseSection !== section;
                    cursor.pauseSection = section;
                    if (cursor.timing.mode === 'fixed' && !cursor.timing.sequenceChannelId && cursor.batchStamp !== timestamp) {
                        cursor.batchStamp = timestamp;
                        const nextCutover = cursor.timebaseChanges[0]?.from ?? Infinity;
                        let lo = index + 1, hi = Math.min(lane.end, nextCutover - frames.frameOrdinalAt(0));
                        while (lo < hi) {
                            const mid = (lo + hi) >>> 1;
                            if (frames.timestampAt(mid) === timestamp) lo = mid + 1; else hi = mid;
                        }
                        cursor.batchTail = frames.frameOrdinalAt(lo - 1);
                    }
                    const captureTime = this.plotTime(timestamp, section);
                    const sample = cursor.clock.sample({ receiveTime: captureTime,
                        order, frameIndex, batchTail: cursor.batchTail, marker, streamKey, joinPause });
                    cursor.invalidLatest = !sample;
                    if (!sample) continue;
                    if (sample.missingBefore) cursor.lastResync = sample.missingBefore;
                    const time = cursor.timing.mode === 'receive' ? Math.max(sample.time, cursor.lastTime ?? -Infinity) : sample.time;
                    cursor.lastTime = time;
                    if (cursor.timing.mode === 'device' && cursor.timing.deviceClock === 'shared') this.sharedAnchor.sourceId ??= lane.id;
                    const ref = lane.sourceBacked ? { id: lane.id, source: cursor.source, frameIndex } : null;
                    const values = [];
                    if (!ref) for (const [target, local] of lane.columns) {
                        if (!projected || projected.values.has(local))
                            values.push([target, projected ? projected.values.get(local) : frames.getValue(local, index)]);
                    }
                    if (lane.columns.length && !values.length && !ref) continue;
                    if (Number.isFinite(sample.gapStart) && sample.gapStart < sample.time) {
                        cursor.pending.push({ time: sample.gapStart, receivedAt: timestamp, values: ref ? values : lane.columns.map(([target]) => [target, NaN]),
                            origin: null, ref });
                    }
                    cursor.pending.push({ time, receivedAt: timestamp, values, ref, origin: {
                        sourceId: lane.id, epoch: cursor.epoch, generation: cursor.generation, order, timestamp,
                        captureTime, alignedTime: time, missingBefore: sample.missingBefore, period: sample.period,
                        sampleRate: lane.protocol ? undefined : cursor.timing.mode === 'fixed'
                            ? cursor.timing.sampleRate : cursor.source.sampleRate?.rate,
                        fixedSampleRate: !lane.protocol && cursor.timing.mode === 'fixed' ? cursor.timing.sampleRate : undefined,
                        probeRate: lane.engine.numericInputKind === 'probe' && Number.isSafeInteger(cursor.source.sampleRate?.rate) &&
                            cursor.source.sampleRate.rate >= 1 && cursor.source.sampleRate.rate <= 10000
                            ? cursor.source.sampleRate.rate : undefined,
                        breakBefore: cursor.retentionGap || sample.breakBefore || time !== sample.time, byteOffset,
                        endByte: frames.rawEndByteAt(index)
                    } });
                    cursor.retentionGap = false;
                }
                return cursor.pending[0];
            };
            let nextTime = Infinity, due = Infinity, newestReceipt = -Infinity;
            for (let read = 0; read <= limit; read++) {
                let lane = null;
                nextTime = Infinity;
                for (const candidate of lanes) {
                    const pending = peek(candidate);
                    if (pending && pending.time < nextTime) { nextTime = pending.time; lane = candidate; }
                }
                due = lane ? lane.cursor.pending[0].receivedAt : Infinity;
                if (scanLimited || !lane || due > cutoff || read === limit) break;
                const sample = lane.cursor.pending.shift();
                events.push(sample);
                newestReceipt = Math.max(newestReceipt, sample.receivedAt);
            }
            const newest = events.at(-1);
            if (newest) this.latestReceipt = Math.max(this.latestReceipt ?? -Infinity, newestReceipt);
            const latestTime = Math.max(this.lastEventTime, newest?.time ?? -Infinity);
            const more = scanLimited || Number.isFinite(nextTime) && due <= cutoff;
            const remaining = more ? this.waitMs : Math.min(this.waitMs, Math.max(0, (this.latestReceipt ?? cutoff) + this.waitMs - cutoff));
            // A projected sample may be ahead of the capture clock (offset or
            // fixed-rate batch). Give the other sources their actual wait time.
            // Read raw lanes independently of when the transport has delivered enough data to close formula rows.
            const watermark = Math.min(latestTime - remaining, this.plotTime(Math.min(cutoff, deliveredThrough)) - this.waitMs);
            this.ingest(events, !more || nextTime > latestTime, watermark);
            if (scanLimited || this.pendingGrid) return -Number.MAX_VALUE;
            due = Math.min(due, futureReceipt);
            if (!more && watermark < latestTime) {
                const finishAt = Math.max(this.latestReceipt + this.waitMs, this.receiveTime(latestTime + this.waitMs));
                if (deliveredThrough < cutoff && deliveredThrough < finishAt) return due;
                return Math.min(due, Math.max(cutoff + 1, finishAt));
            }
            return due;
        }

        dispose() { this.disposed = true; this.clear(); }
    }

    function packFftEvents(events) {
        const data = new Float64Array(events.length * 6);
        let index = 0;
        for (const { timestamp, traceTime, value, sealedThrough, origin } of events) {
            data[index++] = timestamp;
            data[index++] = traceTime ?? timestamp;
            data[index++] = value;
            data[index++] = sealedThrough ?? -Infinity;
            data[index++] = origin?.captureTime ?? NaN;
            data[index++] = origin ? origin.breakBefore ? 2 : 1 : 0;
        }
        return data;
    }

    function fftEvents(data) {
        if (!(data instanceof Float64Array)) return data;
        const events = new Array(data.length / 6);
        for (let index = 0, offset = 0; index < events.length; index++, offset += 6) {
            const flags = data[offset + 5];
            events[index] = { timestamp: data[offset], traceTime: data[offset + 1],
                value: data[offset + 2], sealedThrough: data[offset + 3],
                origin: flags ? { captureTime: data[offset + 4], breakBefore: flags === 2 } : null };
        }
        return events;
    }

    function workspaceFftFrames(snapshots) {
        const { head, length, segments, samplingRules, waitMs } = snapshots[0];
        return { ...workspaceSamplingMethods, head, length, segments, samplingRules, waitMs,
            channelCount: snapshots.length, rawChannelCount: snapshots.length,
            events: new Map(snapshots.map((snapshot, index) => [index, fftEvents(snapshot.events)])),
            liveStarts: new Map(snapshots.flatMap((snapshot, index) => snapshot.liveStart ? [[index, snapshot.liveStart]] : [])),
            expiry: snapshots.map(snapshot => snapshot.expiry), sampleMethods: snapshots.map(snapshot => snapshot.method) };
    }

    function expandWorkspaceFftSamples(snapshot) {
        return workspaceFftFrames([snapshot]).copyChannel(0);
    }

    const workspaceSamplingMethods = {
        timestampAt: S.SynchronizedFrames.prototype.timestampAt,
        _samplingRule: WorkspaceSynchronizedFrames.prototype._samplingRule,
        _estimate: WorkspaceSynchronizedFrames.prototype._estimate,
        _historyEvent: WorkspaceSynchronizedFrames.prototype._historyEvent,
        copyChannel: WorkspaceSynchronizedFrames.prototype.copyChannel
    };
    function createWorkspaceFftSampleSource() {
        const methods = Object.values(workspaceSamplingMethods).map(method => method.toString()).join(',\n');
        return `(() => {
            const sampleTime = ${sampleTime.toString()};
            ${[eventBoundary, splineCoefficients, cubicCorrection].map(method => method.toString()).join('\n')}
            const workspaceSamplingMethods = { ${methods} };
            ${fftEvents}
            ${workspaceFftFrames}
            return ${expandWorkspaceFftSamples.toString()};
        })()`;
    }

    const api = { normalizeWorkspaceChannels, planWorkspaceChannels, WorkspaceChannelCapture,
        expandWorkspaceFftSamples, createWorkspaceFftSampleSource, workspaceFftFrames };
    root.SerialPlotter ??= {}; Object.assign(root.SerialPlotter, api);
    if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
