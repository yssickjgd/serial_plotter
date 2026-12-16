/** Paused navigation and search across receive sources. */
(function(root) {
    'use strict';
    const dependencies = typeof module !== 'undefined' && module.exports
        ? { MonitorSearch: require('./monitorSearch'), FrameNavigation: require('./frameNavigation'),
            ...require('./channelTransform'), ...require('./channelPages'), ...require('./protocolRecords'),
            MonitorDisplay: require('./monitorDisplay'), PoseConfig: require('./poseConfig').PoseConfig } : root.SerialPlotter;
    const { MonitorSearch, FrameNavigation, transformChannelValue, ChannelPages, MonitorDisplay, PoseConfig,
        parseProtocolFieldPaths, appendProtocolFieldPath, bindProtocolFieldPathPicker } = dependencies;
    const framesOf = widget => widget?.source?.frames ?? widget?.source;
    const timeScanBatch = 4096;
    const timeIndex = (frames, time) => {
        if (!frames?.length || !Number.isFinite(time)) return -1;
        let a = frames.timestampAt(0), b = frames.timestampAt(frames.length - 1);
        if (frames.timestampsMonotonic === false) for (let index = 1; index < frames.length; index++) {
            const value = frames.timestampAt(index);
            if (Number.isFinite(value)) { a = Number.isFinite(a) ? Math.min(a, value) : value; b = Number.isFinite(b) ? Math.max(b, value) : value; }
        }
        return time >= a && time <= b ? frames.nearestTimestampIndex(time) : -1;
    };
    const isWave = widget => widget?.type === 'wave' || widget?.type === 'waveform';
    const hasMarkers = widget => isWave(widget) || ['pose', 'xy', 'histogram', 'wavelet'].includes(widget?.type);
    const endAt = (frames, index) => frames.rawEndByteAt?.(index) ?? frames.rawByteOffsetAt(index) + frames.rawBytesAt(index).length;
    const indexAt = (frames, offset) => {
        if (!frames?.length || !Number.isFinite(offset)) return -1;
        const index = FrameNavigation.frameIndexAtByteOffset(frames, offset);
        return index >= 0 && offset >= frames.rawByteOffsetAt(index) && offset < endAt(frames, index) ? index : -1;
    };
    const coversSpan = (frames, first, last) => {
        for (let index = first; index < last; index++)
            if (endAt(frames, index) < frames.rawByteOffsetAt(index + 1)) return false;
        return true;
    };
    const localDate = timestamp => {
        if (!Number.isFinite(timestamp)) return '';
        const date = new Date(timestamp), pad = (n, width = 2) => String(n).padStart(width, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
            `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
    };

    class WorkspaceTools {
        constructor({ document = root.document, service, getWidgets, getActiveWidget = () => null, onStateChange = () => {},
            onMessage = () => {}, onSearchProgress = () => {}, onTimeProgress = () => {}, getChannelNames = () => service.channelNames ?? service.numericSource?.format?.channelNames ?? [],
            getTimeOffset = () => 0, getAlignedIndex = null, toCaptureTime = time => time, toWallTime = time => time,
            canNavigate = () => true, prepareNavigation = () => null }) {
            Object.assign(this, { document, service, getWidgets, getActiveWidget, onStateChange, onMessage, onSearchProgress, onTimeProgress,
                getChannelNames, getTimeOffset, getAlignedIndex, toCaptureTime, toWallTime, canNavigate, prepareNavigation });
            this.sourceId = this.referenceId = null;
            this.matches = [];
            this.currentMatch = -1;
            this.generation = 0;
            this.cleanups = [];
            this.channelCleanups = [];
            this.channelInputs = [];
            this.selectedChannels = null;
            this.disposed = false;
            this.lastPaused = false;
            const el = id => this._el(id);
            const origin = el('monitor-search-origin');
            this.originPicker = new ChannelPages.Choice(document, origin, {
                filterId: 'monitor-search-origin-filter', filterLabel: '筛选参考控件', placeholder: '控件名称'
            });
            this._listen(origin, 'change', () => this.syncSources({ referenceId: origin.value }));
            this.channelPicker = new ChannelPages.Menu(document, null, {
                trigger: el('monitor-search-channel-toggle'), popup: el('monitor-search-channel-options'),
                filterId: 'monitor-search-channel-filter', filterLabel: '筛选搜索通道'
            });
            this.channelPicker.render = () => this._renderChannelPage();
            this.channelPicker.onFilter = () => this._filterChannels();
            for (const id of ['monitor-search-query', 'monitor-search-tolerance'])
                this._listen(el(id), 'input', () => this.invalidate());
            this._listen(el('monitor-search-case-sensitive'), 'change', () => this.invalidate());
            for (const action of ['nearest', 'prev', 'next'])
                this._listen(el(`monitor-search-${action}`), 'click', () => { void this.requestSearch(action); });
            this._listen(el('nav-jump-mode'), 'change', () => { this._cancelTimeJump(); this._syncTimeMode(); });
            for (const id of ['nav-jump-absolute', 'nav-jump-relative'])
                this._listen(el(id), 'input', () => this._cancelTimeJump());
            this._listen(el('nav-jump-button'), 'click', () => { void this.jumpToTime(); });
            this._buildProtocolControls();
            this.syncSources();
            this._syncTimeMode();
        }

        _el(id) { return this.document.getElementById(id); }
        _listen(target, name, fn, list = this.cleanups) {
            target?.addEventListener(name, fn); list.push(() => target?.removeEventListener(name, fn));
        }
        _source() { return this.getWidgets().get(this.sourceId); }
        _capture(widget) { return widget?.capture ?? this.service; }
        _matchingTimeIndex(target, origin, timestamp, byteOffset, originIndex) {
            const alignedIndex = this.getAlignedIndex?.({ target, origin, timestamp, byteOffset, originIndex });
            if (Number.isInteger(alignedIndex)) return alignedIndex;
            const ownTime = timestamp + this.getTimeOffset(origin) - this.getTimeOffset(target);
            return timeIndex(framesOf(target), ownTime);
        }
        _navigationBlock() {
            if (!this.service.paused) return '暂停捕获后可使用时间定位和搜索。';
            if (!this.canNavigate()) return '正在处理暂停前收到的数据。';
            const widget = this._source();
            if (!widget) return '请选择要定位或搜索的控件。';
            if (widget.view?.frames?.responseMode) return '系统响应图无法按采集时间定位或搜索。';
            if (widget.source?.rebuilding || framesOf(widget)?.rebuilding) return '正在重建当前来源的历史数据。';
            return '';
        }

        _enabled() { return !this.disposed && !this._navigationBlock(); }
        _status(id, text) { const element = this._el(id); if (element && element.textContent !== text) element.textContent = text; }
        _searchStatus(text) { this._status('monitor-search-status', text); }
        serialize() { return { referenceId: this.referenceId }; }

        _buildProtocolControls() {
            const host = this.document.createElement('div'); host.className = 'protocol-search-fields'; host.id = 'monitor-search-protocol';
            const kind = this.document.createElement('select'); kind.id = 'monitor-search-protocol-kind';
            kind.setAttribute?.('aria-label', '协议字段搜索类型');
            for (const [value, title] of [['number', '字段数值'], ['text', '字段文本'], ['integer64', '精确 64 位整数']]) {
                const option = this.document.createElement('option'); option.value = value; option.textContent = title; kind.append(option);
            }
            kind.value = 'number';
            const path = this.document.createElement('input'); path.type = 'search'; path.id = 'monitor-search-protocol-path';
            path.placeholder = '字段路径（留空搜索全部，可用逗号分隔）'; path.setAttribute?.('aria-label', '搜索字段路径');
            const pickerHost = this.document.createElement('div'), choice = this.document.createElement('input');
            choice.type = 'hidden'; choice.id = 'monitor-search-protocol-picker'; pickerHost.append(choice);
            const picker = new ChannelPages.PathChoice(this.document, choice, { filterId: 'monitor-search-protocol-picker-filter',
                filterLabel: '筛选搜索字段路径', placeholder: '字段路径', empty: '最近记录暂无匹配字段',
                pathFor: ([value]) => ChannelPages.fieldPathParts(value) });
            picker.trigger.setAttribute('aria-label', '添加搜索字段路径');
            picker.popup.setAttribute('aria-label', '选择搜索字段路径');
            const currentSource = () => this._enabled() && this._kind() === 'protocol' ? this._source().source : null;
            const binding = bindProtocolFieldPathPicker(picker, currentSource, value => {
                const next = appendProtocolFieldPath(path.value, value, ', ');
                if (next === path.value) return;
                path.value = next; this.invalidate();
            });
            host.append(kind, path, pickerHost); this._el('nav-search-tools')?.append(host);
            this.protocolControls = { host, kind, path, picker, binding };
            this.cleanups.push(binding.dispose);
            this._listen(kind, 'change', () => { this.invalidate(); this._syncSearchFields(); this.syncPaused(); });
            this._listen(path, 'input', () => this.invalidate());
        }

        syncSources(selection = {}) {
            if (this.disposed) return;
            const widgets = this.getWidgets(), previous = this.sourceId;
            const oldReference = this.referenceId;
            const active = this.getActiveWidget();
            this.sourceId = active && widgets.get(active.id) === active ? active.id : null;
            const eligible = id => widgets.has(id) && !widgets.get(id).view?.frames?.responseMode;
            const explicitReference = Object.hasOwn(selection, 'referenceId');
            const followsActive = !explicitReference && previous !== this.sourceId;
            const desired = explicitReference ? selection.referenceId : followsActive ? this.sourceId : this.referenceId;
            this.referenceId = !this.sourceId ? null : eligible(desired) ? desired : eligible(this.sourceId) ? this.sourceId : null;
            const references = [...widgets.values()].filter(widget => !widget.view?.frames?.responseMode);
            this.originPicker.update(references.map(widget => [widget.id, widget.title]), this.referenceId ?? '',
                { placeholder: '请选择参考控件' });
            if (previous !== this.sourceId) {
                this.selectedChannels = null; this.invalidate(); this._status('nav-jump-status', '');
            } else if (oldReference && !eligible(oldReference)) this.invalidate();
            if (this.sourceId && !this.referenceId && !this._navigationBlock()) this._searchStatus('请选择参考控件');
            this._syncSearchFields();
            this.syncPaused();
            if (previous !== this.sourceId) this._defaultAbsoluteTime();
            if (oldReference !== this.referenceId) this.onStateChange(this.serialize(), { followsActive });
        }

        _syncTimeMode() {
            const relative = this._el('nav-jump-mode')?.value === 'relative';
            for (const id of ['nav-jump-relative', 'nav-jump-relative-unit']) if (this._el(id)) this._el(id).hidden = !relative;
            if (this._el('nav-jump-absolute')) this._el('nav-jump-absolute').hidden = relative;
        }

        _defaultAbsoluteTime() {
            const frames = framesOf(this._source());
            const input = this._el('nav-jump-absolute');
            if (!input) return;
            const time = frames?.length ? frames.timestampAt(frames.length - 1) : NaN;
            input.value = Number.isFinite(time) ? localDate(frames.multipleSources ? this.toWallTime(time) : time) : '';
        }

        syncPaused() {
            const block = this._navigationBlock(), enabled = !this.disposed && !block;
            this._status('nav-tools-availability', block);
            this.originPicker.setDisabled(!enabled);
            this.channelPicker.setDisabled(!enabled);
            for (const id of ['nav-jump-mode', 'nav-jump-absolute', 'nav-jump-relative', 'nav-jump-button',
                'monitor-search-query', 'monitor-search-tolerance',
                'monitor-search-case-sensitive', 'monitor-search-nearest', 'monitor-search-prev', 'monitor-search-next']) {
                if (this._el(id)) this._el(id).disabled = !enabled;
            }
            for (const id of ['nav-time-tools', 'nav-search-tools']) this._el(id)?.classList[enabled ? 'remove' : 'add']('tools-disabled');
            for (const { input } of this.channelInputs) input.disabled = !enabled;
            if (this.protocolControls) {
                const { kind, path, picker, binding, host } = this.protocolControls;
                kind.disabled = path.disabled = !enabled;
                if (kind.disabled || host.hidden) binding.close();
                picker.setDisabled(kind.disabled || host.hidden);
            }
            this.channelPicker.updateToolbar(this.filteredChannels.length, this.channelPicker.page, !enabled);
            if (!enabled) {
                this._cancelTimeJump();
                if (this.pending) this.invalidate();
            }
            if (enabled && !this.lastPaused) this._defaultAbsoluteTime();
            this.lastPaused = enabled;
        }

        _kind() {
            const widget = this._source();
            if (widget?.settings?.captureMode === 'engine' && this._capture(widget).dataEngine?.mode === 'Raw_Data') return 'hex';
            if (widget?.source?.kind === 'protocol') return 'protocol';
            if (widget?.source?.kind === 'numeric') return 'number';
            return hasMarkers(widget) ? 'number' : widget?.settings?.captureMode === 'engine' ? 'hex' : widget?.settings?.captureMode ?? 'hex';
        }
        _boundChannels() {
            const widget = this._source(), frames = framesOf(widget);
            let indices;
            if (widget?.type === 'pose') indices = PoseConfig.boundChannels(widget.settings);
            else if (widget?.type === 'xy') indices = widget.settings.pairs.filter(pair => pair.visible).flatMap(pair => [pair.x, pair.y]);
            else if (widget?.type === 'histogram' || widget?.type === 'wavelet') indices = [widget.settings.channel];
            else return null;
            return [...new Set(indices)].filter(index => Number.isInteger(index) && index < frames.channelCount && (!frames.isSignal || frames.isSignal(index)));
        }
        _syncSearchFields() {
            const kind = this._kind(), structured = kind === 'protocol', type = structured ? this.protocolControls.kind.value : kind;
            if (this.protocolControls) {
                const source = structured ? this._source()?.source : null;
                if (this.protocolControls.source !== source) this.protocolControls.binding.close();
                this.protocolControls.source = source;
                this.protocolControls.host.hidden = !structured;
            }
            if (this._el('monitor-search-tolerance')) this._el('monitor-search-tolerance').hidden = type !== 'number';
            if (this._el('monitor-search-channel')) this._el('monitor-search-channel').hidden = kind !== 'number';
            if (this._el('monitor-search-case-wrap')) this._el('monitor-search-case-wrap').hidden = type !== 'text';
            if (this._el('monitor-search-query')) this._el('monitor-search-query').placeholder = type === 'number' ? '目标数值'
                : type === 'integer64' ? '精确十进制整数' : type === 'text' ? '文本搜索' : '十六进制字节';
            this.channelPicker.close(); this._populateChannels();
        }

        _populateChannels() {
            const frames = framesOf(this._source()), count = frames?.channelCount ?? 0, allowed = this._boundChannels();
            this.eligibleChannels = [];
            for (let channel = 0; channel < count; channel++) {
                if (allowed && !allowed.includes(channel) || frames?.isSignal && !frames.isSignal(channel)) continue;
                this.eligibleChannels.push(channel);
            }
            if (this.selectedChannels) {
                const eligible = new Set(this.eligibleChannels);
                this.selectedChannels = new Set([...this.selectedChannels].filter(channel => eligible.has(channel)));
                if (!this.selectedChannels.size) this.selectedChannels = null;
            }
            this._filterChannels();
        }

        _channelName(channel, names) {
            return names[channel] ?? this._source()?.view?.channels?.[channel]?.name;
        }

        _channelLabel(channel, names = this.getChannelNames()) {
            if (channel < 0) return this._boundChannels() !== null ? '全部绑定通道' : '全部通道';
            return ChannelPages.channelName(channel, this._channelName(channel, names));
        }

        _filterChannels() {
            const names = this.getChannelNames();
            this.filteredChannels = ChannelPages.searchChannels(this.eligibleChannels, this.channelPicker.filter.value,
                channel => channel, channel => this._channelName(channel, names));
            this._renderChannelPage();
        }

        _renderChannelPage() {
            for (const cleanup of this.channelCleanups) cleanup();
            this.channelCleanups = []; this.channelInputs = [];
            const picker = this.channelPicker, container = picker.rows;
            container.replaceChildren();
            const names = this.getChannelNames(), total = this.filteredChannels.length;
            picker.page = ChannelPages.clamp(picker.page, Math.ceil(total / ChannelPages.size));
            const start = picker.page * ChannelPages.size;
            const visible = this.filteredChannels.slice(start, start + ChannelPages.size);
            for (const channel of [-1, ...visible]) {
                const label = this.document.createElement('label'), input = this.document.createElement('input');
                const text = this.document.createElement('span');
                text.textContent = this._channelLabel(channel, names);
                text.className = 'search-channel-name'; input.type = 'checkbox'; input.value = String(channel);
                label.append(input, text); label.title = text.textContent; container.appendChild(label);
                this.channelInputs.push({ channel, input });
                this._listen(input, 'change', () => {
                    if (channel < 0) this.selectedChannels = null;
                    else {
                        this.selectedChannels ??= new Set();
                        if (input.checked) this.selectedChannels.add(channel); else this.selectedChannels.delete(channel);
                        if (!this.selectedChannels.size) this.selectedChannels = null;
                    }
                    this._channelLabels(); this.invalidate();
                }, this.channelCleanups);
            }
            picker.updateToolbar(total, picker.page, !this._enabled());
            container.scrollTop = 0;
            this._channelLabels();
            if (!picker.popup.hidden) picker.position();
        }

        _channelLabels() {
            for (const { channel, input } of this.channelInputs) {
                input.checked = channel < 0 ? this.selectedChannels === null : !!this.selectedChannels?.has(channel);
            }
            const selected = this.selectedChannels ? [...this.selectedChannels] : [], names = selected.slice(0, 2).map(channel => this._channelLabel(channel));
            this.channelPicker.setCaption(!selected.length ? this._channelLabel(-1) :
                selected.length > 2 ? `已选 ${selected.length} 通道` : names.join('、'));
        }

        invalidate() {
            this._cancelTimeJump();
            this.generation++;
            if (this.timer) clearTimeout(this.timer);
            this.timer = null;
            if (this.pending) {
                this.pending.abort?.abort();
                this.pending.resolve(false); this.pending = null; this.onSearchProgress(null);
            }
            const hadMatches = this.matches.length > 0;
            this.matches = []; this.currentMatch = -1; this.searchKey = null;
            // Clearing an empty search must not dirty unrelated plots or redraw paused views.
            if (hadMatches) this._publish();
            this._searchStatus('');
        }

        resetNavigation() {
            this.invalidate();
            this._status('nav-jump-status', '');
            for (const widget of this.getWidgets().values()) {
                widget.view.setNavigationMarkers?.({ timeOrder: null, matches: [], currentMatch: -1 });
            }
        }

        _publish() {
            const origin = this._source();
            const display = !isWave(origin) ? origin?.settings?.monitorDisplay : null;
            const colors = { match: display?.searchMatchColor ?? MonitorDisplay.DEFAULTS.searchMatchColor,
                current: display?.searchCurrentColor ?? MonitorDisplay.DEFAULTS.searchCurrentColor };
            for (const widget of this.getWidgets().values()) {
                const frames = framesOf(widget), mapped = [];
                if (widget.view?.frames?.responseMode) continue;
                let current = -1;
                const crossSource = this._capture(widget) !== this._capture(origin);
                for (let index = 0; index < this.matches.length; index++) {
                    const match = this.matches[index];
                    if (match.unretained) continue;
                    const sample = frames === framesOf(origin) && Number.isInteger(match.sampleFrame);
                    const first = crossSource ? this._matchingTimeIndex(widget, origin, match.timestamp, match.startByte,
                        match.sampleFrame ?? match.startFrame)
                        : sample ? match.sampleFrame : indexAt(frames, match.startByte);
                    const last = sample || crossSource ? first : indexAt(frames, match.endByte - 1);
                    if (first < 0 || last < 0 || !coversSpan(frames, first, last)) continue;
                    const local = { ...match, startFrame: first, endFrame: last,
                        startOrder: frames.orderAt(first), endOrder: frames.orderAt(last),
                        startByte: sample || crossSource ? 0 : match.startByte - frames.rawByteOffsetAt(first),
                        endByte: sample || crossSource ? frames.rawBytesAt(last)?.length ?? 0 : match.endByte - frames.rawByteOffsetAt(last),
                        absoluteStartByte: crossSource ? frames.rawByteOffsetAt(first) : match.startByte,
                        absoluteEndByte: crossSource ? endAt(frames, last) : match.endByte };
                    if (frames !== framesOf(origin)) delete local.channel;
                    if (index === this.currentMatch) current = mapped.length;
                    mapped.push(local);
                }
                if (hasMarkers(widget)) {
                    widget.view.setNavigationColors?.(colors);
                    widget.view.setNavigationMarkers?.({ timeOrder: widget.view.navigationMarkers?.timeOrder ?? null,
                        matches: mapped, currentMatch: current });
                } else {
                    widget.view.setDisplayOptions?.({ searchMatchColor: colors.match, searchCurrentColor: colors.current }, { deferRender: true });
                    widget.view.setSearchResults?.(mapped, current);
                }
            }
        }

        _jumpAll(offset, timeMarker = false, preferred = null, timestamp = NaN, originIndex = preferred?.index) {
            const skipped = [], origin = this._source();
            for (const widget of this.getWidgets().values()) {
                if (widget.view?.frames?.responseMode) continue;
                const frames = framesOf(widget), sample = preferred && frames === preferred.frames;
                const crossSource = this._capture(widget) !== this._capture(origin);
                const index = crossSource ? this._matchingTimeIndex(widget, origin, timestamp, offset, originIndex)
                    : sample ? preferred.index : indexAt(frames, offset);
                if (index < 0) {
                    if (timeMarker && hasMarkers(widget)) widget.view.setNavigationMarkers?.({ ...widget.view.navigationMarkers, timeOrder: null });
                    skipped.push(widget.title); continue;
                }
                const moved = (sample || crossSource) && widget.view.jumpToFrame ? widget.view.jumpToFrame(index)
                    : widget.view.jumpToByteOffset ? widget.view.jumpToByteOffset(crossSource ? frames.rawByteOffsetAt(index) : offset)
                    : widget.view.jumpToFrame?.(index);
                if (moved === false) { skipped.push(widget.title); continue; }
                if (timeMarker && hasMarkers(widget)) widget.view.setNavigationMarkers?.({
                    ...widget.view.navigationMarkers, timeOrder: frames.orderAt(index) });
                if (!hasMarkers(widget)) widget.view.cursorOrder = frames.orderAt(index);
            }
            return skipped;
        }

        _mapSearchMatch(match, frames, widget, epoch) {
            const mapped = { ...match,
                startByte: frames.rawByteOffsetAt(match.startFrame) + (match.startByte ?? 0),
                endByte: match.endByte === undefined ? endAt(frames, match.endFrame)
                    : frames.rawByteOffsetAt(match.endFrame) + match.endByte,
                sourceId: widget.id, sessionEpoch: epoch, timestamp: frames.timestampAt?.(match.startFrame) };
            if (typeof frames.provenanceAt !== 'function' || match.channel === undefined) return mapped;
            const origin = frames.provenanceAt(match.channel, match.startFrame);
            const provenance = frames.provenanceInfoAt?.(match.channel, match.startFrame);
            const records = this._capture(widget).dataEngine?.recordsSource?.frames;
            let record = null;
            if (origin && records?.length) {
                const index = records.indexAtOrAfterOrder(origin.order);
                if (index >= 0 && records.orderAt(index) === origin.order) record = records.frameAt(index);
            } else if (origin && frames.resolveFrame) record = frames.resolveFrame(origin);
            mapped.sampleFrame = match.startFrame; mapped.provenance = origin;
            mapped.startByte = origin?.byteOffset ?? record?.byteOffset ?? mapped.startByte;
            mapped.endByte = origin?.endByte ?? record?.endByte ?? mapped.startByte + (record?.bytes?.length ?? 1);
            mapped.unretained = !record;
            mapped.noSource = provenance?.hasInputs === false;
            return mapped;
        }

        _cancelTimeJump() {
            if (!this.pendingJump) return;
            this.pendingJump.abort?.abort();
            this.pendingJump = null; this.onTimeProgress(null);
        }

        jumpToTime(prepared = false) {
            this._cancelTimeJump();
            if (!this._enabled()) return false;
            const widget = this._source(), frames = framesOf(widget);
            const preparation = !prepared && this.prepareNavigation(widget);
            if (preparation) return preparation.then(ready => ready && widget === this._source() && this.jumpToTime(true));
            if (!frames?.length) { this._status('nav-jump-status', '当前控件没有保留数据'); return false; }
            const relative = this._el('nav-jump-mode').value === 'relative';
            const text = this._el(relative ? 'nav-jump-relative' : 'nav-jump-absolute').value;
            const seconds = Number(text);
            const absolute = relative ? NaN : new Date(text).getTime();
            const target = relative ? text.trim() !== '' && Number.isFinite(seconds) && seconds >= 0
                ? frames.timestampAt(0) + seconds * 1000 : NaN : frames.multipleSources ? this.toCaptureTime(absolute) : absolute;
            if (!Number.isFinite(target)) { this._status('nav-jump-status', '请输入有效时间'); return false; }
            if (frames.timestampsMonotonic === true)
                return this._finishTimeJump(frames, target, timeIndex(frames, target));
            if (frames.length > timeScanBatch)
                return this._scanTimeJump(widget, frames, target);
            const scan = this._scanTimeRange(frames, target, 0, frames.length,
                { minimum: Infinity, maximum: -Infinity, distance: Infinity, nearest: -1 });
            const index = target >= scan.minimum && target <= scan.maximum ? scan.nearest : -1;
            return this._finishTimeJump(frames, target, index);
        }

        _scanTimeRange(frames, target, start, end, scan) {
            return MonitorSearch.scanTimestampRange(index => frames.timestampAt(index), target, start, end, scan);
        }

        async _scanTimeJump(widget, frames, target) {
            const capture = this._capture(widget), epoch = capture.epoch, version = frames.version, total = frames.length;
            const job = {};
            this.pendingJump = job;
            this._status('nav-jump-status', '');
            this.onTimeProgress({ done: 0, total });
            const scan = { minimum: Infinity, maximum: -Infinity, distance: Infinity, nearest: -1 };
            try {
                const current = () => this.pendingJump === job && this._enabled() && this._source() === widget &&
                    capture.epoch === epoch && framesOf(widget) === frames && frames.version === version;
                const pool = this.service.workerPool;
                if (pool?.available && total >= 32768) {
                    job.abort = new AbortController();
                    const size = 16384, concurrency = pool.workerLimit ?? pool.maxWorkers;
                    let next = 0, done = 0;
                    const scanBatches = async () => {
                        while (current() && next < total) {
                            const start = next, count = Math.min(size, total - start);
                            next += count;
                            const values = Float64Array.from({ length: count }, (_, index) => frames.timestampAt(start + index));
                            const partial = await pool.runTask({ kind: 'time-scan', values, target, start }, { signal: job.abort.signal });
                            if (!current()) return;
                            scan.minimum = Math.min(scan.minimum, partial.minimum);
                            scan.maximum = Math.max(scan.maximum, partial.maximum);
                            if (partial.distance < scan.distance || partial.distance === scan.distance && partial.nearest < scan.nearest) {
                                scan.distance = partial.distance; scan.nearest = partial.nearest;
                            }
                            done += count;
                            this.onTimeProgress({ done, total });
                        }
                    };
                    await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(total / size)) }, scanBatches));
                    if (!current()) return false;
                } else for (let start = 0; start < total; start += timeScanBatch) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                    if (!current()) return false;
                    const end = Math.min(start + timeScanBatch, total);
                    this._scanTimeRange(frames, target, start, end, scan);
                    this.onTimeProgress({ done: end, total });
                }
                return this._finishTimeJump(frames, target,
                    target >= scan.minimum && target <= scan.maximum ? scan.nearest : -1);
            } catch (error) {
                if (this.pendingJump === job) this._status('nav-jump-status', error.message);
                return false;
            } finally {
                if (this.pendingJump === job) this._cancelTimeJump();
            }
        }

        _finishTimeJump(frames, target, index) {
            if (index < 0) {
                this._status('nav-jump-status', '时间超出来源控件的保留范围'); return false;
            }
            const skipped = this._jumpAll(frames.rawByteOffsetAt(index), true, { frames, index }, target);
            const textStatus = `已定位第 ${index + 1} 帧` + (skipped.length ? `；${skipped.join('、')} 超出保留范围` : '');
            this._status('nav-jump-status', textStatus); this.onMessage(textStatus);
            return true;
        }

        requestSearch(action = 'nearest', prepared = false) {
            if (!this._enabled()) return Promise.resolve(false);
            const widget = this._source(), reference = this.getWidgets().get(this.referenceId), frames = framesOf(widget);
            if (!widget || !reference) { this._searchStatus(!widget ? '请激活一个控件' : '请选择参考控件'); return Promise.resolve(false); }
            const channels = this.selectedChannels ? [...this.selectedChannels].sort((a, b) => a - b) : this._boundChannels() ?? -1;
            const preparation = !prepared && this.prepareNavigation(widget, channels);
            if (preparation) return preparation.then(ready => ready && widget === this._source() && this.getWidgets().get(this.referenceId) === reference &&
                this.requestSearch(action, true));
            if (!frames?.length) { this._searchStatus('当前控件没有保留数据'); return Promise.resolve(false); }
            try {
                const capture = this._capture(widget), refFrames = framesOf(reference);
                const crossSource = capture !== this._capture(reference), byFrame = frames.multipleSources;
                const byteOffset = reference.view.getReferenceByteOffset?.();
                let position = byteOffset;
                if (crossSource || byFrame) {
                    const visibleIndex = refFrames?.multipleSources ? reference.view.currentFrameIndex?.() : undefined;
                    const refIndex = Number.isFinite(visibleIndex) ? Math.round(visibleIndex) : indexAt(refFrames, byteOffset);
                    const mapped = crossSource ? this._matchingTimeIndex(widget, reference, refFrames?.timestampAt?.(refIndex), byteOffset, refIndex)
                        : refIndex;
                    position = mapped >= 0 ? byFrame ? mapped : frames.rawByteOffsetAt(mapped) : NaN;
                }
                if (!Number.isFinite(position)) { this._searchStatus('参考控件没有可用的时间位置'); return Promise.resolve(false); }
                const positionField = byFrame ? 'startFrame' : 'startByte';
                const query = this._el('monitor-search-query').value, tolerance = this._el('monitor-search-tolerance').value;
                if (Array.isArray(channels) && !channels.length) throw new Error(widget.type === 'pose' ? '请先绑定姿态来源通道' : '请先为当前控件绑定有效的数值通道');
                const kind = this._kind(), encoding = widget.settings.textEncoding ?? 'utf-8';
                const caseSensitive = this._el('monitor-search-case-sensitive').checked;
                const structured = kind === 'protocol', fieldKind = this.protocolControls.kind.value;
                const paths = parseProtocolFieldPaths(this.protocolControls.path.value);
                const options = structured ? { ...MonitorSearch.parseProtocolFieldSearch(fieldKind, query, tolerance, paths.length ? paths : null, caseSensitive), query,
                    decodeRecord: index => {
                        const decoder = widget.source.decodeRecord ?? widget.view.protocolDecoder;
                        if (typeof decoder !== 'function') throw new Error('当前协议来源没有可用的字段解码器');
                        return decoder.call(widget.source, index);
                    } } : MonitorSearch.parseMonitorSearch(kind, query, tolerance, channels, encoding, caseSensitive);
                if (!structured && isWave(widget)) {
                    options.channelSettings = widget.settings.channels;
                    options.valueTransform = (value, channel) => transformChannelValue(value, options.channelSettings?.[channel]);
                }
                const key = JSON.stringify([widget.id, frames.version, capture.epoch, widget.source.generation,
                    kind, structured ? fieldKind : null, structured ? paths : null, query, tolerance, channels, encoding, caseSensitive, isWave(widget) ? widget.settings.channels : null]);
                const request = { action, position, positionField };
                if (key === this.searchKey) {
                    if (this.pending) { this.pending.request = request; return this.pending.promise; }
                    return Promise.resolve(this._navigate(request));
                }
                this.invalidate(); this.searchKey = key;
                const session = structured ? new MonitorSearch.ProtocolFieldSearchSession(frames, options) : new MonitorSearch.MonitorSearchSession(frames, options);
                const generation = this.generation, epoch = capture.epoch, sourceGeneration = widget.source.generation;
                const version = frames.version;
                let resolve;
                const promise = new Promise(done => { resolve = done; });
                this.pending = { promise, resolve, request };
                const isCurrent = () => {
                    if (generation !== this.generation) return false;
                    if (this._enabled() && capture.epoch === epoch && widget.source.generation === sourceGeneration &&
                        framesOf(this._source()) === frames && frames.version === version) return true;
                    this.invalidate();
                    return false;
                };
                const progress = (done, total) => this.onSearchProgress({ title: widget.title, fraction: done / total, done, total });
                const finish = matches => {
                    this.matches = matches.map(match => this._mapSearchMatch(match, frames, widget, epoch))
                        .sort((a, b) => a[positionField] - b[positionField] || a.startFrame - b.startFrame);
                    const pending = this.pending;
                    const success = this._navigate(pending.request);
                    this.pending = null; this.onSearchProgress(null); pending.resolve(success);
                };
                const fail = error => { if (isCurrent()) { this.invalidate(); this._searchStatus(error.message); } };
                const scan = () => {
                    this.timer = null;
                    if (!isCurrent()) return;
                    try {
                        if (session.step(256)) finish(session.matches);
                        else {
                            progress(session.position, session.length);
                            this.timer = setTimeout(scan, 0);
                        }
                    } catch (error) { fail(error); }
                };
                const engine = capture.dataEngine;
                const schema = structured && widget.source === engine?.recordsSource ? engine.compiled?.schema : null;
                const numeric = !structured && options.kind === 'number';
                const bytes = +frames.retainedByteLength || 0;
                const large = structured && schema ? frames.length >= 128
                    : numeric ? frames.length * session.numericChannels.length >= 32768
                        : frames.length >= 4096 || bytes >= 262144;
                const pool = this.service.workerPool;
                const backend = pool?.backend;
                const remote = backend?.session && backend.supportsAnalysis({ kind: 'monitor-search', schema, search: options });
                if ((remote || pool?.available && large) && (!structured || schema)) {
                    const abort = new AbortController();
                    this.pending.abort = abort;
                    progress(0, frames.length);
                    const maxFields = Math.max(1, Math.min(32768, Math.floor((capture.memory?.limitBytes ?? Infinity) / 2048)));
                    MonitorSearch.searchHistoryInWorkers(pool, frames, { ...options, schema, maxFields },
                        { isCurrent, signal: abort.signal, onProgress: progress }).then(matches => {
                        if (!isCurrent()) return;
                        if (matches) finish(matches);
                        else { abort.abort(); progress(0, frames.length); scan(); }
                    }).catch(fail);
                } else scan();
                return promise;
            } catch (error) { this._searchStatus(error.message); return Promise.resolve(false); }
        }

        _navigate({ action, position, positionField }) {
            if (!this.getWidgets().has(this.referenceId)) {
                this._searchStatus('请选择参考控件'); return false;
            }
            if (!this.matches.length) { this._searchStatus('无匹配结果'); return false; }
            let selected = this.currentMatch;
            if (action !== 'nearest' && selected >= 0) selected += action === 'next' ? 1 : -1;
            else {
                const at = index => this.matches[index][positionField];
                let low = 0, high = this.matches.length;
                while (low < high) { const mid = Math.floor((low + high) / 2); if (at(mid) < position) low = mid + 1; else high = mid; }
                selected = low >= this.matches.length ? this.matches.length - 1 : low > 0 &&
                    position - at(low - 1) <= at(low) - position ? low - 1 : low;
                while (selected > 0 && at(selected - 1) === at(selected)) selected--;
                selected += action === 'prev' ? 1 : action === 'next' ? -1 : 0;
            }
            this.currentMatch = (selected + this.matches.length) % this.matches.length;
            const match = this.matches[this.currentMatch];
            if (match.unretained) {
                this._publish(); this._searchStatus(`${this.currentMatch + 1} / ${this.matches.length}；` +
                    (match.noSource ? '该运算值没有关联源消息' : '值仍匹配，源消息已超出保留范围')); return false;
            }
            const skipped = this._jumpAll(match.startByte, false, Number.isInteger(match.sampleFrame)
                ? { frames: framesOf(this._source()), index: match.sampleFrame } : null, match.timestamp, match.sampleFrame ?? match.startFrame);
            this._publish();
            this._searchStatus(`${this.currentMatch + 1} / ${this.matches.length}` + (skipped.length ? `；${skipped.join('、')} 超出保留范围` : ''));
            return true;
        }

        dispose() {
            if (this.disposed) return;
            this.invalidate(); this.disposed = true;
            this.originPicker.dispose(); this.channelPicker.dispose();
            for (const cleanup of [...this.cleanups, ...this.channelCleanups]) cleanup();
        }
    }
    root.SerialPlotter ??= {};
    root.SerialPlotter.WorkspaceTools = WorkspaceTools;
    if (typeof module !== 'undefined' && module.exports) module.exports = { WorkspaceTools };
})(typeof globalThis !== 'undefined' ? globalThis : this);
