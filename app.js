/** Assemble persistent acquisition and independently configured workspace views. */
document.addEventListener('DOMContentLoaded', () => {
    globalThis.SerialPlotter.applicationReady = startSerialPlotterApplication();
});

async function startSerialPlotterApplication() {
    'use strict';
    const S = globalThis.SerialPlotter, el = id => document.getElementById(id);
    const CONFIG_KEY = 'serialplot_v3_config', WORKSPACE_KEY = 'serialplot_v3_workspace';
    const WORKSPACE_RELOAD_KEY = WORKSPACE_KEY + '_reload';
    const cleanups = [], progressRows = new Map(), captureProgressSources = new Set(), rates = new Map(), draws = new Map();
    const taskProgress = el('history-rebuild-progress'), workspaceTaskSlot = el('workspace-task-slot');
    let disposed = false, restoring = true, saveTimer = null, selectionPendingSave = false, exporting = false, importRevision = 0;
    let boundExportSourceId = null, boundExportFormat = null, bindingExport = false;
    let widgets = null, tools = null, exportView = null, uiFrame = null, engineView = null, workspaceChannels, python = null;
    const connectionSources = new Map();
    let nextConnectionSourceNumber = 2;
    const captureQuota = (global, count) => Math.floor(Number(global.captureMemoryMiB) * 1048576 / (count + 1));
    let previousStats = { time: performance.now(), rx: 0, tx: 0, epoch: 0 };
    const probeStats = new Map();
    let probeStatsSession = null, probeStatsRequest = null;
    const listen = (target, name, fn, options) => {
        target?.addEventListener(name, fn, options);
        cleanups.push(() => target?.removeEventListener(name, fn, options));
    };
    const status = (id, message) => { const node = el(id); if (node) { node.textContent = message; node.hidden = !message; } };
    const report = error => status('cfg-save-status', error.message ?? String(error));
    const bytesLabel = n => n < 1024 ? Math.round(n) + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
    let storageBlocked = false, storageLoadError = null, storageWarnings = 0, configRevision = 0;
    function paintProgress() {
        if (document.hidden || typeof window.requestAnimationFrame !== 'function') return;
        return new Promise(resolve => {
            const fallback = setTimeout(resolve, 80);
            window.requestAnimationFrame(() => setTimeout(() => {
                clearTimeout(fallback); resolve();
            }, 0));
        });
    }
    const itemsProcessed = (done, total, unit) => done.toLocaleString() + ' / ' + total.toLocaleString() + ' ' + unit;
    const configProgress = (key, label, done) => setTaskProgress(key, label, done / 3, itemsProcessed(done, 3, '步'));
    const validateStoredConfig = (candidate, layout) => {
        const config = S.WidgetConfig.migrateWorkspaceConfig(candidate, layout);
        preflightWorkspaceEngines(config);
        return config;
    };
    function preflightWorkspaceEngines(config) {
        const mapped = config.workspaceChannels.mappings.length;
        const memoryLimitBytes = captureQuota(config.global, config.serialSources.entries.length + Number(mapped > 0));
        if (mapped) {
            const operations = new S.ChannelOperations(mapped, config.workspaceChannels.channelDefinitions,
                { names: config.workspaceChannels.channelNames, symbolVersion: 2 });
            if (operations.requiredMemoryBytes > memoryLimitBytes) throw new Error('全局通道状态超过内存预算');
        }
        S.preflightDataEngine(config.dataEngine, config.global, { memoryLimitBytes });
        for (const source of config.serialSources.entries)
            S.preflightDataEngine(source.engine, S.WidgetConfig.serialSourceGlobals(config.global, source), { memoryLimitBytes });
    }
    const workspaceStorage = new S.WorkspaceStorage({ indexedDB: globalThis.indexedDB, localStorage: globalThis.localStorage,
        configKey: CONFIG_KEY, workspaceKey: WORKSPACE_KEY,
        validate(candidate, layout) {
            if (restoring) configProgress('config-restore', '正在校验启动配置', 1);
            return validateStoredConfig(candidate, layout);
        },
        onError(error) { storageWarnings++; report(error); } });
    let initial;
    try {
        if (workspaceStorage.hasIndexedDB) {
            configProgress('config-restore', '正在读取启动配置', 0);
            initial = await workspaceStorage.load() ?? S.WidgetConfig.migrateWorkspaceConfig(null);
            configProgress('config-restore', '正在恢复工作区', 2);
            await paintProgress();
        } else {
            // Legacy-only environments initialize synchronously, including the browser test harness.
            const raw = localStorage.getItem(CONFIG_KEY), layout = localStorage.getItem(WORKSPACE_KEY);
            let candidate = raw ? JSON.parse(raw) : null;
            if (candidate?.storage === 'indexedDB') {
                const backup = localStorage.getItem(workspaceStorage.backupKey);
                if (!backup) throw new Error('IndexedDB 工作区不可用，且没有旧配置备份');
                candidate = JSON.parse(backup);
                if (candidate?.storage === 'indexedDB') throw new Error('旧配置备份无效');
                report(new Error('IndexedDB 工作区不可用，已加载旧配置备份'));
            }
            if (raw && (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))) throw new Error('保存的工作区配置无效');
            initial = validateStoredConfig(candidate, layout ? JSON.parse(layout) : null);
        }
    } catch (error) {
        storageBlocked = true; storageLoadError = error;
        initial = S.WidgetConfig.migrateWorkspaceConfig(null);
        report(new Error('配置读取失败，自动保存已停止；导入有效配置后可重新保存：' + (error.message ?? String(error))));
    }
    let pageState = workspacePageState(initial), switchingPage = false, nextPageNumber = 2;
    let widgetPageMove = null, widgetPageHover = null;
    const inactiveByteRecords = new Map(), pageSelections = new Map();
    const globals = { ...initial.global, channelNames: [...initial.global.channelNames] };
    const uiLayout = { ...initial.uiLayout };
    const visibilityGraceMs = 5000, visibilityPauses = [];
    let visibilityStarted = null, visibilityCutoff = null, visibilityTimer = null, manuallyPaused = false;
    const bufferFormat = value => value === 'binary' ? 'binary' : 'hex-text';
    const bufferSourceId = value => value === 'numeric' || value?.startsWith('engine:') ? 'base' : value;
    let exportProfiles = initial.tools.exportProfiles, exportFormat = bufferFormat(initial.tools.exportFormat);
    let exportRecordSourceId = bufferSourceId(initial.tools.exportRecordSourceId), exportRecordSource = null;
    let widgetExport = initial.tools.widgetExport, widgetExportSelection = null;
    async function saveNow() {
        if (disposed || restoring || storageBlocked) return null;
        if (saveTimer !== null) clearTimeout(saveTimer);
        saveTimer = null;
        selectionPendingSave = false;
        const revision = ++configRevision, warnings = storageWarnings;
        try {
            const config = S.WidgetConfig.validateWorkspaceConfig(getConfig());
            status('cfg-save-status', '正在保存配置…');
            const saved = await workspaceStorage.save(config);
            if (!disposed && revision === configRevision && warnings === storageWarnings) status('cfg-save-status', '配置已保存');
            return saved;
        } catch (error) { if (!disposed && revision === configRevision) report(error); return null; }
    }
    function saveSoon() {
        if (disposed || restoring || switchingPage || storageBlocked) return;
        configRevision++;
        if (saveTimer !== null) clearTimeout(saveTimer);
        saveTimer = setTimeout(saveNow, 150);
    }
    async function flushConfig() {
        if (storageBlocked) throw storageLoadError ?? new Error('自动保存已停止');
        if (saveTimer !== null || selectionPendingSave) await saveNow();
        return workspaceStorage.flush();
    }
    function setTaskProgress(key, label, fraction, counter = '') {
        if (disposed) return;
        let item = progressRows.get(key);
        if (!label) {
            if (!item) return;
            item.row.remove(); progressRows.delete(key);
        } else {
            if (!item) {
                const row = document.createElement('div'), title = document.createElement('span');
                const detail = document.createElement('span'), meter = document.createElement('progress');
                const amount = document.createElement('span');
                row.className = 'task-progress-row'; detail.className = 'task-progress-detail';
                meter.max = 100; meter.setAttribute('aria-hidden', 'true');
                detail.append(meter, amount); row.append(title, detail);
                item = { row, title, detail, meter, amount };
                progressRows.set(key, item); taskProgress.append(row);
            }
            if (item.title.textContent !== label) item.title.textContent = label;
            const percent = Number.isFinite(fraction) ? Math.round(Math.max(0, Math.min(1, fraction)) * 100) : null;
            const amount = [percent === null ? '' : percent + '%', counter].filter(Boolean).join(' · ');
            item.detail.hidden = !amount;
            item.meter.hidden = percent === null;
            if (percent !== null && item.meter.value !== percent) item.meter.value = percent;
            if (item.amount.textContent !== amount) item.amount.textContent = amount;
        }
        syncTaskProgressVisibility();
    }
    function syncTaskProgressVisibility() {
        const hidden = progressRows.size === 0;
        const hideWorkspace = hidden || taskProgress.parentElement !== workspaceTaskSlot;
        if (taskProgress.hidden !== hidden) taskProgress.hidden = hidden;
        if (workspaceTaskSlot.hidden !== hideWorkspace) workspaceTaskSlot.hidden = hideWorkspace;
    }
    function resetTaskProgress() {
        captureProgressSources.clear(); progressRows.clear();
        taskProgress.replaceChildren(); syncTaskProgressVisibility();
    }
    function showProgress(source, progress) {
        if (disposed) return;
        // The protocol records, message sequences and synchronized table share one replay.
        const sharedOutput = source?.engineManaged && source.rebuilding && source.kind !== 'protocol';
        if (source && !sharedOutput && (source.rebuilding || source.frames.rebuilding)) {
            captureProgressSources.add(source);
            const owner = allConnections().find(connection => connection.capture.sources.has(source));
            const title = source.kind === 'protocol' ? '正在重新解析协议历史'
                : source.kind === 'raw' ? '正在重建字节流历史'
                    : source.rebuilding ? '正在重建数值历史' : '正在重算运算通道';
            progress ??= source.rebuilding ? source.progress : source.frames.progress;
            const fraction = typeof progress === 'number' ? progress : progress?.fraction ?? progress?.progress ??
                (progress?.totalBytes ? progress.processedBytes / progress.totalBytes : null);
            const counter = progress?.totalBytes
                ? bytesLabel(progress.processedBytes ?? 0) + ' / ' + bytesLabel(progress.totalBytes) : '';
            setTaskProgress(source, owner ? title + ' · ' + owner.settings.name : title, fraction, counter);
        }
        for (const item of captureProgressSources) {
            if (hasCaptureSource(item) && (item.rebuilding || item.frames.rebuilding)) continue;
            captureProgressSources.delete(item); setTaskProgress(item);
        }
    }
    function scheduleSourceUi() {
        if (visibilityCutoff) return;
        if (workspaceChannels?.mappings.length) scheduleWorkspaceChannelPump();
        scheduleSourceIndicators();
    }
    function scheduleSourceIndicators() {
        if (disposed || uiFrame !== null) return;
        uiFrame = requestAnimationFrame(() => {
            uiFrame = null;
            if (disposed) return;
            showProgress(null, null); tools?.syncPaused(); syncExportAvailability(); renderAlignmentTimebaseStatus();
        });
    }
    const service = new S.CaptureService({ capacity: Number(globals.maxPoints), maxRawFrameBytes: globals.maxRawFrameBytes,
        memoryLimitBytes: captureQuota(globals, initial.serialSources.entries.length + Number(initial.workspaceChannels.mappings.length > 0)),
        rebuildHistory: globals.rebuildHistory, numericFormat: { ...globals, ...initial.dataEngine.array }, channelNames: globals.channelNames, channelDefinitions: globals.channelDefinitions,
        onChange(source, { pendingRaw = false } = {}) {
            if (disposed) return;
            widgets?.syncData(source, { pendingRaw });
            if (pendingRaw) return;
            if (captureProgressSources.has(source)) showProgress(source);
            scheduleSourceUi();
        },
        onProgress: showProgress,
        onMemoryPressure(state) {
            tools?.invalidate();
            if (state.blocked) setPaused(true);
            updateMemoryStatus(); scheduleSourceUi();
        },
        onError(error, source) {
            if (error.bytes) widgets?.appendExtra(error, source);
            else if (error.code !== 'analysis-session-inactive')
                status('format-apply-status', error.message ?? error.reason);
            scheduleSourceUi();
        }
    });
    const dataEngine = new S.DataEngine(service, initial.dataEngine, globals, { onProgress: showProgress });
    workspaceChannels = new S.WorkspaceChannelCapture(initial.workspaceChannels, Number(globals.maxPoints), {
        memoryLimit: () => captureQuota(globals, connectionSources.size + 1),
        sourceBacked: true,
        resolveFrame(origin) {
            const capture = origin.sourceId === 'primary' ? service : connectionSources.get(origin.sourceId)?.capture;
            if (!capture || capture.epoch !== origin.epoch) return null;
            const engine = capture.dataEngine, source = engine.mode === 'Self_Defined_Frame' ? engine.recordsSource : engine.pcmSource ?? engine.arraySource;
            if (!source || source.generation !== origin.generation) return null;
            const frames = source.frames, index = frames.indexAtOrAfterOrder(origin.order);
            return index >= 0 && frames.orderAt(index) === origin.order ? frames.frameAt(index, { copyBytes: false }) : null;
        }
    });
    let workspaceChannelTimer = null, workspaceChannelDue = Infinity;
    let workspaceChannelView = null, replayWorkspace = false, alignmentReplay = null, pauseDrain = null;
    let batchingWorkspace = false, workspaceChanged = false;
    let workspaceSyncPending = null, workspaceSyncRequested = false;
    let workspaceScope = null, workspaceScopeDirty = false, historyScopeWaiter = null;
    const workspaceKnownColumns = new Map();
    const historySources = new Set(), historyChannels = new Set();
    const pendingVisibilityHistory = new Set();
    function publishWorkspaceChange() {
        if (!workspaceChanged || disposed) return;
        workspaceChanged = false;
        if (!pauseDrain) widgets?.syncData(workspaceChannels.numericSource, {}, workspaceChannels);
        scheduleSourceIndicators();
    }
    workspaceChannels.onChange = () => {
        workspaceChanged = true;
        if (!batchingWorkspace) publishWorkspaceChange();
    };
    function cancelWorkspacePump() {
        if (workspaceChannelTimer !== null) clearTimeout(workspaceChannelTimer);
        workspaceChannelTimer = null;
        workspaceChannelDue = Infinity;
    }
    function wakeWorkspacePump() {
        if (document.hidden || !workspaceChannels.mappings.length) return;
        cancelWorkspacePump();
        scheduleSourceUi();
    }
    listen(document, 'visibilitychange', () => { syncCaptureVisibility(); wakeWorkspacePump(); });
    listen(window, 'focus', wakeWorkspacePump);
    function scheduleWorkspaceChannelPump(delay = 0) {
        if (disposed || visibilityCutoff || python?.replaying && (!python.replayPendingStreams || pauseDrain) ||
            service.paused && !pauseDrain && !replayWorkspace && !alignmentReplay && !workspaceScopeDirty) return;
        if (delay === 0 && workspaceSyncPending) {
            workspaceSyncRequested = true;
            return;
        }
        const due = performance.now() + delay;
        if (workspaceChannelTimer !== null) {
            if (workspaceChannelDue <= due) return;
            clearTimeout(workspaceChannelTimer);
        }
        workspaceChannelDue = due;
        // Parse and align received batches independently of the browser paint cycle.
        workspaceChannelTimer = setTimeout(() => {
            workspaceChannelTimer = null;
            pumpWorkspaceChannels();
        }, delay);
    }
    function scheduleWorkspaceReplay() { replayWorkspace = true; scheduleSourceUi(); }
    function workspaceAlignmentScope() {
        return workspaceChannels.requiredColumns(workspaceAlignmentWidgets(), historySources, historyChannels);
    }
    function* workspaceAlignmentWidgets() {
        if (!widgets) return;
        yield* widgets.widgets.values();
        for (const widget of inactiveWidgets()) if (widget.settings.connectionSource === 'workspace')
            yield { type: widget.type, settings: widget.settings, capture: workspaceChannels };
    }
    function workspaceAlignmentInputs(scope = workspaceAlignmentScope()) {
        return allConnections().flatMap(connection => {
            const workspaceColumns = scope.get(connection.settings.id);
            return workspaceColumns ? [{ ...connection, workspaceColumns }] : [];
        });
    }
    function workspaceAlignmentSource({ dataEngine: engine }) {
        if (engine.mode === 'Raw_Data') return null;
        return engine.mode === 'Self_Defined_Frame' ? engine.recordsSource : engine.pcmSource ?? engine.arraySource;
    }
    function workspaceReplayCutoff(inputs, cutoff) {
        const pendingStreams = python.replayPendingStreams;
        if (!pendingStreams) return -Infinity;
        for (const { adapter, capture } of inputs) {
            const source = workspaceAlignmentSource(capture);
            if (!source) continue;
            if (source.rebuilding) return -Infinity;
            if (!pendingStreams.has(adapter?.stream) && !capture.hasPendingBackendProjection(source)) continue;
            const { frames } = source;
            if (!frames.length || frames.timestampsMonotonic === false) return -Infinity;
            // Keep the newest millisecond unsealed until the rest of its capture batch can be replayed.
            const through = frames.timestampAt(frames.length - 1) - 1;
            if (!Number.isFinite(through)) return -Infinity;
            cutoff = Math.min(cutoff, through);
        }
        return cutoff;
    }
    function expandsWorkspaceScope(scope, previous) {
        for (const [id, columns] of scope) {
            const priorColumns = previous?.get(id);
            if (!priorColumns || [...columns].some(channel => !priorColumns.has(channel))) return true;
        }
        return false;
    }
    function rememberWorkspaceScope(scope) {
        workspaceScope = scope;
        for (const [id, columns] of scope) {
            if (!workspaceKnownColumns.has(id)) workspaceKnownColumns.set(id, new Set());
            const known = workspaceKnownColumns.get(id);
            for (const column of columns) known.add(column);
        }
    }
    function startWorkspaceWidgetBindings() {
        if (restoring || !workspaceScope) return;
        const history = workspaceChannels.requiredColumns([], historySources,
            [...historyChannels, ...pendingVisibilityHistory, ...(alignmentReplay?.visibilityHistory ?? [])]);
        const added = new Map();
        for (const [id, columns] of workspaceAlignmentScope()) {
            const known = workspaceKnownColumns.get(id), historical = history.get(id);
            const fresh = [...columns].filter(column => !known?.has(column) && !historical?.has(column));
            if (fresh.length) added.set(id, new Set(fresh));
        }
        if (!added.size) return;
        const time = service.wallNow();
        workspaceChannels.startLiveColumns(added, time);
        alignmentReplay?.capture.startLiveColumns(added, time);
    }
    function scheduleWorkspaceScopeCheck() {
        if (!workspaceChannels.mappings.length) return;
        workspaceScopeDirty = true;
        scheduleWorkspaceChannelPump();
    }
    function resolveHistoryScope(success) {
        historyScopeWaiter?.resolve(success);
        historyScopeWaiter = null;
    }
    function cancelAlignmentReplay() {
        if (alignmentReplay) void workspaceSync?.dispose(alignmentReplay.capture).catch(report);
        alignmentReplay?.capture.dispose();
        alignmentReplay = null;
        setTaskProgress('alignment');
        resolveHistoryScope(false);
    }
    function restartAlignmentReplay(settings, scoped = false, visibilityHistory = alignmentReplay?.visibilityHistory ?? new Set()) {
        const capture = workspaceChannels.createAlignmentReplay(settings, scoped);
        for (const channel of visibilityHistory) capture.numericSource.frames.liveStarts.delete(channel);
        if (alignmentReplay) void workspaceSync?.dispose(alignmentReplay.capture).catch(report);
        alignmentReplay?.capture.dispose();
        const label = !scoped ? '正在按新时基重新对齐保留历史' : visibilityHistory.size
            ? '正在补齐显示通道的历史' : '正在对齐新绑定来源的历史';
        alignmentReplay = { epoch: workspaceChannels.epoch, definitions: workspaceChannels.settings.channelDefinitions,
            capture, scoped, visibilityHistory, label };
        setTaskProgress('alignment', label);
    }
    function workspaceVisibilityHistory(scope, previous, inputs) {
        if (!pendingVisibilityHistory.size) return [];
        const capture = alignmentReplay?.capture ?? workspaceChannels;
        const retained = new Set(alignmentScanTargets(inputs, capture).map(({ id }) => id));
        const { liveStarts } = capture.numericSource.frames;
        const requests = [...pendingVisibilityHistory].filter(channel => {
            const { sourceId, number } = workspaceChannels.mappings[channel];
            return scope.get(sourceId)?.has(number - 1) &&
                (liveStarts.has(channel) || retained.has(sourceId) && !previous?.get(sourceId)?.has(number - 1));
        });
        pendingVisibilityHistory.clear();
        return requests;
    }
    function workspaceScopeWithRetainedColumns(scope) {
        // The replay replaces the table, including traces that other widgets have since hidden.
        const retained = new Map(scope);
        for (const [id, columns] of workspaceKnownColumns)
            retained.set(id, new Set([...(scope.get(id) ?? []), ...columns]));
        return retained;
    }
    function alignmentScanTargets(inputs, replay) {
        const mappedSources = new Set(replay.mappings.map(entry => entry.sourceId));
        return inputs.flatMap(({ settings, capture }) => {
            if (!mappedSources.has(settings.id)) return [];
            const source = workspaceAlignmentSource(capture);
            if (!source || source.rebuilding || !source.frames.length) return [];
            const frames = source.frames;
            return [{ id: settings.id, source, first: frames.frameOrdinalAt(Math.max(0, frames.length - replay.capacity)),
                last: frames.frameOrdinalAt(frames.length - 1) }];
        });
    }
    function reportAlignmentReplay(replay, caughtUp) {
        let done = 0, total = 0;
        for (const target of alignmentReplay.targets) {
            const { first, last, source } = target;
            const frames = source.frames, remainingFirst = frames.frameOrdinalAt(0);
            const cursor = replay.cursors.get(target.id);
            const scanned = cursor?.source === source ? cursor.readFrame : null;
            const count = last - first + 1;
            done += Math.max(0, Math.min(count, (scanned ?? first - 1) - first + 1));
            // Evicted frames are no longer part of the replay target.
            const retainedStart = Number.isFinite(remainingFirst) ? remainingFirst : last + 1;
            const skipped = Math.max(0, Math.min(last + 1, retainedStart) - Math.max(first, (scanned ?? first - 1) + 1));
            total += count - skipped;
        }
        const label = caughtUp ? '时基重新对齐等待有效样点' : done && done === total
            ? '正在生成对齐结果' : alignmentReplay.label;
        setTaskProgress('alignment', label, total ? done / total : null, total ? itemsProcessed(done, total, '帧') : '');
    }
    function realignWorkspaceChannels(sourceId) {
        if (!workspaceAlignmentScope().has(sourceId)) return;
        restartAlignmentReplay();
        scheduleSourceUi();
    }
    function finishPauseDrain() {
        if (!pauseDrain) return;
        pauseDrain = null;
        workspaceChanged = false;
        setTaskProgress('pause-alignment');
        widgets.syncData(workspaceChannels.numericSource, {}, workspaceChannels);
        widgets.setWorkspacePresentationDeferred(false);
        tools?.syncPaused();
        scheduleSourceIndicators();
    }
    function reportPauseDrain(capture) {
        let done = 0, total = 0;
        for (const [id, target] of pauseDrain.targets) {
            const count = Math.max(0, target.last - target.start + 1);
            const cursor = capture.cursors.get(id);
            const scanned = cursor?.source === target.source ? cursor.readFrame : null;
            total += count;
            done += Math.max(0, Math.min(count, (scanned ?? target.start - 1) - target.start + 1));
        }
        const scanning = done < total;
        setTaskProgress('pause-alignment', scanning ? '正在整理暂停前的数据' : '正在整理暂停前的数据 · 完成同步采样',
            scanning ? done / total : null, scanning ? itemsProcessed(done, total, '帧') : '');
    }
    async function pumpWorkspaceChannels(firstPauseBatch = false) {
        if (disposed || visibilityCutoff || python?.replaying && (!python.replayPendingStreams || pauseDrain) ||
            pauseDrain && !pauseDrain.targets) return;
        const remote = workspaceSync && python.session && python.supportsAnalysis({ kind: 'workspace-sync' });
        if (remote && (python.state !== 'bound' || workspaceSyncPending)) {
            if (workspaceSyncPending && firstPauseBatch) workspaceSyncRequested = true;
            return;
        }
        if (alignmentReplay && alignmentReplay.epoch !== workspaceChannels.epoch) cancelAlignmentReplay();
        if (pauseDrain && (!workspaceChannels.mappings.length || pauseDrain.epoch !== workspaceChannels.epoch)) finishPauseDrain();
        if (!workspaceChannels.mappings.length) return;
        let scope = workspaceAlignmentScope(), inputs = workspaceAlignmentInputs(scope);
        const drain = pauseDrain;
        let next;
        const pendingRequest = remote ? {} : null;
        if (pendingRequest) workspaceSyncPending = pendingRequest;
        else batchingWorkspace = true;
        try {
            if (alignmentReplay && alignmentReplay.definitions !== workspaceChannels.settings.channelDefinitions)
                restartAlignmentReplay(undefined, alignmentReplay.scoped);
            const previous = alignmentReplay?.scope ?? workspaceScope;
            const visibility = workspaceVisibilityHistory(scope, previous, inputs);
            const expanding = previous && expandsWorkspaceScope(scope, previous);
            const needsHistory = expanding && !alignmentReplay && (service.paused || workspaceChannels.numericSource.frames.active) &&
                expandsWorkspaceScope(workspaceChannels.requiredColumns([], historySources, historyChannels), previous);
            if (visibility.length || expanding && (alignmentReplay?.scope || needsHistory))
                restartAlignmentReplay(alignmentReplay?.capture.settings, alignmentReplay?.scoped ?? true,
                    new Set([...(alignmentReplay?.visibilityHistory ?? []), ...visibility]));
            if (alignmentReplay?.visibilityHistory.size) {
                scope = workspaceScopeWithRetainedColumns(scope);
                inputs = workspaceAlignmentInputs(scope);
            }
            const restoringCapture = python?.replaying;
            const now = service.paused ? Infinity : Date.now();
            const cutoff = restoringCapture ? workspaceReplayCutoff(inputs, now) : now;
            if (cutoff === -Infinity) return;
            workspaceScopeDirty = false;
            if (service.paused && !drain && !replayWorkspace && !alignmentReplay) {
                rememberWorkspaceScope(scope);
                return;
            }
            if (!inputs.length && !alignmentReplay) {
                rememberWorkspaceScope(scope);
                replayWorkspace = false;
                finishPauseDrain();
                resolveHistoryScope(true);
                return;
            }
            const replay = alignmentReplay?.capture, capture = replay ?? workspaceChannels;
            if (replay) {
                if (replay.capacity !== workspaceChannels.capacity) replay.resize(workspaceChannels.capacity);
                const scopeChanged = !alignmentReplay.scope || expanding || expandsWorkspaceScope(alignmentReplay.scope, scope);
                if (scopeChanged) alignmentReplay.targets = null;
                alignmentReplay.scope = scope;
                alignmentReplay.targets ??= alignmentScanTargets(inputs, replay);
                if (drain && scopeChanged) drain.targets = capture.alignmentTargets(inputs);
            } else {
                rememberWorkspaceScope(scope);
            }
            if (remote) {
                workspaceSync.attach?.(capture);
                next = await workspaceSync.collect(capture, inputs, cutoff, { boundaries: drain?.targets, replay: restoringCapture });
                if (disposed || python.state !== 'bound' || replay && alignmentReplay?.capture !== replay) return;
            } else {
                // Drain more than one bounded batch when there is backlog, then yield to receive and paint.
                const deadline = performance.now() + 6;
                let batches = 0;
                do {
                    next = capture.collect(inputs, cutoff, undefined, drain?.targets);
                } while (Number.isFinite(next) && next <= cutoff &&
                    ++batches < (firstPauseBatch ? 1 : 8) && performance.now() < deadline);
            }
            const pending = Number.isFinite(next);
            const caughtUp = (!pending || next > cutoff) && !restoringCapture;
            if (replay) {
                if (caughtUp && (alignmentReplay.scoped || replay.numericSource.frames.length || !workspaceChannels.numericSource.frames.length)) {
                    workspaceChannels.finishAlignmentReplay(replay);
                    if (remote) workspaceSync.adopt?.(replay, workspaceChannels);
                    rememberWorkspaceScope(scope);
                    alignmentReplay = null; setTaskProgress('alignment');
                    tools?.invalidate();
                    resolveHistoryScope(true);
                } else reportAlignmentReplay(replay, caughtUp);
            }
            if (drain && pauseDrain === drain) {
                if (pending) reportPauseDrain(capture);
                else finishPauseDrain();
            }
            replayWorkspace = replayWorkspace && pending;
            if (pending && (!restoringCapture || next <= cutoff))
                scheduleWorkspaceChannelPump(Math.max(0, Math.min(1000, next - cutoff)));
        } catch (error) {
            if (remote && python.state !== 'bound') return;
            cancelAlignmentReplay();
            finishPauseDrain();
            report(error); replayWorkspace = false;
        } finally {
            if (pendingRequest === workspaceSyncPending && pendingRequest) {
                workspaceSyncPending = null;
                if (workspaceSyncRequested) {
                    workspaceSyncRequested = false;
                    scheduleWorkspaceChannelPump();
                }
            }
            if (!remote) batchingWorkspace = false;
            publishWorkspaceChange();
        }
    }
    const serialAdapter = new S.SerialEngine();
    const portBindings = new S.SerialPortBindings(initial.serialSources.bindings);
    const { isSerialConnectionMode } = S.WidgetConfig;
    const microphoneHub = new S.MicrophoneHub();
    python = new S.PythonBackendClient({ onState: pythonStatusChanged });
    python.onCaptureDelivery = () => {
        const { frames } = (alignmentReplay?.capture ?? workspaceChannels).numericSource;
        if (frames.active && frames.definitions.some(item => item.type === 'formula')) scheduleWorkspaceChannelPump();
    };
    const workspaceSync = python && S.WorkspaceSyncClient ? new S.WorkspaceSyncClient(python) : null;
    workspaceSync?.attach(workspaceChannels);
    if (python) python.onCaptureReplay = progress => {
        if (disposed) return;
        const total = progress && progress.processed + progress.pending;
        setTaskProgress('backend-replay', progress && (progress.freshCapture ? '正在接收新采样' : '正在恢复后端采集历史'),
            total ? progress.processed / total : null, progress ? itemsProcessed(progress.processed, total, '批') : '');
        if (!progress) {
            configureBackendHistory();
            scheduleSourceUi();
        } else scheduleWorkspaceChannelPump();
    };
    service.numericBatchDecoder = python;
    service.workerPool.backend = python;
    const pythonWavelet = python ? new S.PythonWaveletBackend(python) : null;
    if (python) S.pythonWaveletBackend = pythonWavelet;
    const pythonSessionKey = 'serialplot_python_v3_session';
    let pythonAvailable = false, pythonBindingSource = null, pythonSessionBusy = false;
    let startupBackendProbe = null;
    const unavailableTransport = { onStatusChange() {}, async disconnect() {} };
    const primaryFields = { mode: 'connType', name: 'serialName', baudRate: 'serialBaud', dataBits: 'serialData',
        stopBits: 'serialStop', parity: 'serialParity', host: 'netHost', port: 'netPort', localPort: 'netLocalPort' };
    const numericTransport = settings => settings?.mode === 'microphone' || settings?.mode === 'probe';
    function setNumericTransport(engine, settings, channels = settings.probeVariables?.length ?? settings.microphoneChannels) {
        engine.setAudioInput(numericTransport(settings), channels, settings.mode);
    }
    function currentConnectionSettings(settings, legacyPaths) {
        if (!isSerialConnectionMode(settings.mode)) return settings;
        return { ...settings, mode: 'serial',
            pythonSerialPath: settings.pythonSerialPath || legacyPaths?.get(settings.id) || '' };
    }
    function primaryConnectionSettings(legacyPaths) {
        const settings = Object.fromEntries(Object.entries(primaryFields).map(([key, globalKey]) => [key, globals[globalKey]]));
        // Older configurations could keep a separate local port in TCP server mode.
        if (settings.mode === 'tcp-server' && settings.localPort) settings.port = settings.localPort;
        return currentConnectionSettings({ id: 'primary', ...settings, ...(isSerialConnectionMode(settings.mode) && {
            pythonSerialPath: globals.pythonSerialPath
        }), ...(settings.mode === 'microphone' && {
            microphoneDeviceId: globals.microphoneDeviceId, microphoneChannels: Number(globals.microphoneChannels),
            audioKind: globals.audioKind, audioDeviceId: globals.audioDeviceId
        }), ...(settings.mode === 'probe' && S.WidgetConfig.normalizeProbeSettings(globals.probeSettings ?? {})) }, legacyPaths);
    }
    const primarySource = { adapter: createTransport(globals.connType, true), capture: service,
        connected: false, pending: false, error: '', bindingMessage: '', settings: primaryConnectionSettings() };
    setNumericTransport(dataEngine, primarySource.settings);
    let connectionBusy = false;
    function orderedConnections() {
        const { order } = connectionView.navigationSettings();
        return order.map(id => id === 'primary' ? primarySource : connectionSources.get(id));
    }
    function connectionChoices() {
        return orderedConnections().map(({ settings: { id, name }, capture }) => ({ id, name, capture }));
    }
    function hasCaptureSource(source) {
        return service.sources.has(source) || [...connectionSources.values()].some(item => item.capture.sources.has(source));
    }
    const timebaseControls = (prefix, offset) => ({
        offset: el(offset), mode: el(prefix + '-timebase-mode'),
        rate: el(prefix + '-timebase-rate'), fixed: el(prefix + '-timebase-fixed')
    });
    const samplingControls = prefix => ({
        method: el(prefix + '-grid-method'), statusId: prefix + '-timebase-state',
        fixed: el(prefix + '-resync-fixed'), resync: el(prefix + '-resync-enabled'),
        delay: el(prefix + '-resync-delay'), batches: el(prefix + '-resync-batches'),
        confirmation: el(prefix + '-resync-confirmation')
    });
    const dialogAlignment = {
        container: el('serial-config-alignment'), source: () => connectionView.selectedSource,
        timebase: timebaseControls('channel', 'serial-config-offset'), sampling: samplingControls('channel'),
        feedbackId: 'channel-alignment-status', drafts: new Map()
    };
    function sidebarTimingPanel(group, controls) {
        const picker = el('sidebar-' + group + '-source');
        return { ...controls, picker, feedbackId: 'sidebar-' + group + '-status',
            container: el(group === 'alignment' ? 'sidebar-time-alignment-group' : 'sidebar-sampling-group'),
            source: () => picker.value === 'primary' ? primarySource : connectionSources.get(picker.value) };
    }
    const sidebarPanels = [
        sidebarTimingPanel('alignment', { timebase: timebaseControls('sidebar', 'sidebar-config-offset') }),
        sidebarTimingPanel('sampling', { sampling: samplingControls('sidebar') })
    ];
    const alignmentPanels = [dialogAlignment, ...sidebarPanels];

    function showTimebaseFields(panel, source = panel.source()) {
        const { timebase, sampling } = panel;
        const mode = timebase?.mode.value ?? workspaceChannels.timebases[source?.settings.id]?.mode;
        const audio = numericTransport(source?.settings);
        if (timebase) {
            timebase.mode.disabled = audio;
            timebase.fixed.hidden = audio || mode !== 'fixed';
        }
        if (sampling) {
            sampling.fixed.hidden = audio || mode !== 'fixed';
            sampling.delay.disabled = sampling.batches.disabled = sampling.confirmation.disabled = !sampling.resync.checked;
        }
    }
    function renderAlignmentTimebaseStatus() {
        for (const { source: selectedSource, sampling } of alignmentPanels) {
            if (!sampling) continue;
            const { statusId } = sampling, source = selectedSource();
            const id = source?.settings.id;
            const mapped = id && workspaceChannels.mappings.some(entry => entry.sourceId === id);
            const live = workspaceChannels.cursors.get(id);
            const fixed = workspaceChannels.timebases[id]?.mode === 'fixed';
            const messages = [];
            if (id && !mapped && fixed) messages.push('此来源尚未映射到全局通道。');
            if (mapped) {
                const capture = alignmentReplay?.capture ?? workspaceChannels;
                const evicted = capture.cursors.get(id)?.evictedUnread;
                if (evicted) messages.push('对齐前已淘汰 ' + evicted.toLocaleString() + ' 帧');
                if (fixed && !alignmentReplay) {
                    if (workspaceScope && !workspaceScope.has(id)) messages.push('当前没有控件或公式使用此来源进行同步。');
                    else if (!live) messages.push('等待可解析的帧。');
                    else if (live.invalidLatest) messages.push('最近的帧缺少有效的时基值，已保留原始记录。');
                    else if (live.lastResync) messages.push('最近一次自动重同步估算跳过 ' + live.lastResync.toLocaleString() + ' 帧。');
                }
            }
            const message = messages.join(' · ');
            if (el(statusId).textContent !== message) status(statusId, message);
        }
    }
    function setTimingFeedback(panel, message = '', error = false) {
        el(panel.feedbackId).classList.toggle('is-error', error);
        status(panel.feedbackId, message);
    }
    function pendingSourceSettings(engine) {
        const items = [], source = dialogAlignment.currentSource;
        if (source?.capture.dataEngine === engine) {
            const draft = dialogAlignment.drafts.get(source.settings.id);
            const labels = { 'serial-config-offset': '对齐偏移', 'channel-timebase-mode': '时间基准',
                'channel-timebase-rate': '来源帧率', 'channel-grid-method': '欠采样恢复策略',
                'channel-resync-enabled': '自动重新同步', 'channel-resync-delay': '延迟阈值',
                'channel-resync-batches': '连续批次数', 'channel-resync-confirmation': '确认时间' };
            for (const id of Object.keys(draft ?? {})) if (labels[id]) items.push(labels[id]);
        }
        if (Number(el('max-raw-frame-bytes').value) !== globals.maxRawFrameBytes) items.push('原始帧分段上限');
        return items;
    }
    function renderAlignmentTimebase(panel, source = panel.source(), changed = panel) {
        panel.currentSource = source;
        const { timebase, sampling } = panel;
        const timing = S.normalizeSourceTimebase(source && workspaceChannels.timebases[source.settings.id]);
        if (timebase && changed.timebase) {
            timebase.offset.disabled = !source || source === primarySource;
            timebase.offset.value = String(source?.settings.timeOffsetMs ?? 0);
            timebase.mode.value = source?.settings.mode === 'probe' ? 'probe' : source?.settings.mode === 'microphone' ? 'audio' : timing.mode;
            timebase.rate.value = String(timing.sampleRate);
        }
        if (sampling && changed.sampling) {
            sampling.resync.checked = timing.resyncEnabled;
            sampling.delay.value = String(timing.resyncDelayMs);
            sampling.batches.value = String(timing.resyncBatches);
            sampling.confirmation.value = String(timing.resyncConfirmationMs);
            sampling.method.value = workspaceChannels.methods[source?.settings.id] ?? 'hold';
        }
        if (timebase && changed.timebase || sampling && changed.sampling) setTimingFeedback(panel);
        if (panel.drafts) {
            panel.appliedValues ??= new Map();
            const remember = field => panel.appliedValues.set(field.id, field.type === 'checkbox' ? field.checked : field.value);
            if (changed.timebase) [timebase.offset, timebase.mode, timebase.rate].forEach(remember);
            if (changed.sampling) [sampling.resync, sampling.delay, sampling.batches, sampling.confirmation, sampling.method].forEach(remember);
        }
        const draft = panel.drafts?.get(source?.settings.id);
        for (const [id, { property, value }] of Object.entries(draft ?? {}))
            el(id)[property] = value;
        showTimebaseFields(panel, source); renderAlignmentTimebaseStatus();
    }
    const sourcePlotTimelines = new WeakMap();
    function updateSourcePlotTimelines(capture, previous, timing) {
        if (previous.mode === timing.mode && (timing.mode !== 'fixed' || previous.sampleRate === timing.sampleRate)) return;
        for (const source of capture.sources) {
            if (source.kind !== 'numeric' || source === capture.dataEngine.syncSource) continue;
            if (!source.frames?.length || !source.frames.frameOrdinalAt || source.rebuilding) continue;
            const saved = sourcePlotTimelines.get(source);
            const timeline = saved?.valid ? saved : new S.SourcePlotTimeline(source, previous, projectVisibleReceiveTime);
            timeline.change(timing);
            sourcePlotTimelines.set(source, timeline);
        }
    }
    function prepareAlignment(panel, source) {
        const id = source.settings.id, saved = workspaceChannels.timebases[id];
        const previous = S.normalizeSourceTimebase(saved);
        const { timebase, sampling } = panel;
        const audio = numericTransport(source.settings);
        const mode = audio ? previous.mode : timebase?.mode.value ?? previous.mode, fixed = !audio && mode === 'fixed';
        const resyncEnabled = fixed && sampling ? sampling.resync.checked : previous.resyncEnabled;
        const resyncActive = fixed && resyncEnabled && sampling;
        const timing = S.normalizeSourceTimebase({ ...previous, mode, resyncEnabled,
            sampleRate: fixed && timebase ? Number(timebase.rate.value) : previous.sampleRate,
            resyncDelayMs: resyncActive ? Number(sampling.delay.value.trim() || NaN) : previous.resyncDelayMs,
            resyncBatches: resyncActive ? Number(sampling.batches.value) : previous.resyncBatches,
            resyncConfirmationMs: resyncActive ? Number(sampling.confirmation.value.trim() || NaN) : previous.resyncConfirmationMs });
        const originalSettings = source.settings;
        const nextSettings = !timebase || source === primarySource ? originalSettings : S.WidgetConfig.normalizeConnectionSource({
            ...originalSettings, timeOffsetMs: timebase.offset.value
        });
        const oldMethod = workspaceChannels.methods[id];
        const method = sampling?.method.value ?? oldMethod ?? 'hold';
        return { id, saved, previous, timing, originalSettings, nextSettings, oldMethod, method };
    }
    function commitAlignment(panel, source = panel.source(), prepared) {
        if (!source) return true;
        try {
            const { id, saved, previous, timing, originalSettings, nextSettings, oldMethod, method } =
                prepared ?? prepareAlignment(panel, source);
            const timingChanged = JSON.stringify(previous) !== JSON.stringify(timing);
            const offsetChanged = originalSettings.timeOffsetMs !== nextSettings.timeOffsetMs;
            if (!timingChanged && !offsetChanged && method === (oldMethod ?? 'hold')) {
                if (el(panel.feedbackId).classList.contains('is-error')) setTimingFeedback(panel);
                return true;
            }
            source.settings = nextSettings;
            workspaceChannels.methods[id] = method;
            workspaceChannels.timebases[id] = timing;
            try {
                if (!timingChanged && source.capture.rebuildHistory) realignWorkspaceChannels(id);
                else {
                    if (timingChanged || offsetChanged) {
                        const staged = alignmentReplay?.capture;
                        if (staged) {
                            const prior = S.normalizeSourceTimebase(staged.timebases[id]);
                            staged.timebases[id] = timing;
                            staged.changeTimebaseForFuture(source, prior, originalSettings.timeOffsetMs ?? 0);
                        }
                        workspaceChannels.changeTimebaseForFuture(source, previous, originalSettings.timeOffsetMs ?? 0);
                    }
                    for (const active of [workspaceChannels, alignmentReplay?.capture]) if (active) {
                        active.methods[id] = method;
                        active.mappings.forEach((entry, index) => {
                            if (entry.sourceId === id) active.numericSource.frames.sampleMethods[index] = method;
                        });
                    }
                    scheduleSourceUi();
                }
            } catch (error) {
                source.settings = originalSettings;
                if (oldMethod === undefined) delete workspaceChannels.methods[id];
                else workspaceChannels.methods[id] = oldMethod;
                if (saved) workspaceChannels.timebases[id] = saved;
                else delete workspaceChannels.timebases[id];
                throw error;
            }
            updateSourcePlotTimelines(source.capture, previous, timing);
            for (const widget of widgets.widgets.values()) {
                if (widget.capture === source.capture && ['wave', 'xy', 'histogram', 'wavelet'].includes(widget.type))
                    widgets.applySettings(widget);
            }
            if (widgets.active?.capture === source.capture) widgets.activate(widgets.active.id);
            const dialogDraft = dialogAlignment.drafts.get(id);
            if (dialogDraft) {
                if (panel.timebase) for (const input of Object.values(dialogAlignment.timebase)) delete dialogDraft[input.id];
                if (panel.sampling) for (const input of Object.values(dialogAlignment.sampling)) delete dialogDraft[input?.id];
            }
            for (const view of alignmentPanels) {
                if (view.source() === source) renderAlignmentTimebase(view, source, panel);
            }
            connectionView.refresh(source); tools?.invalidate(); saveSoon();
            if (panel.picker) {
                setTimingFeedback(panel, '设置已应用');
                if (engineView?.engine === source.capture.dataEngine) engineView.status();
            }
            return true;
        } catch (error) { setTimingFeedback(panel, error.message, true); return false; }
    }
    for (const panel of alignmentPanels) {
        if (panel.timebase) listen(panel.timebase.mode, 'change', () => showTimebaseFields(panel));
        if (panel.sampling) listen(panel.sampling.resync, 'change', () => showTimebaseFields(panel));
    }
    for (const event of ['input', 'change']) listen(dialogAlignment.container, event, ({ target }) => {
        const id = dialogAlignment.currentSource?.settings.id;
        if (!id || !['INPUT', 'SELECT'].includes(target.tagName)) return;
        const property = target.type === 'checkbox' ? 'checked' : 'value';
        const draft = dialogAlignment.drafts.get(id) ?? {};
        if (dialogAlignment.appliedValues?.get(target.id) === target[property]) delete draft[target.id];
        else draft[target.id] = { property, value: target[property] };
        dialogAlignment.drafts.set(id, draft);
        setTimingFeedback(dialogAlignment);
        engineView.status();
    });
    for (const panel of sidebarPanels) {
        const { timebase, sampling } = panel;
        const fields = timebase ? [timebase.offset, timebase.mode, timebase.rate]
            : [sampling.method, sampling.resync, sampling.delay, sampling.batches, sampling.confirmation];
        for (const field of fields) {
            listen(field, 'input', () => setTimingFeedback(panel));
            S.bindSettingField(field, () => commitAlignment(panel, panel.currentSource), listen);
        }
        listen(panel.picker, 'change', () => {
            const previous = panel.currentSource;
            if (previous && !commitAlignment(panel, previous)) {
                panel.picker.value = previous.settings.id;
                return;
            }
            renderAlignmentTimebase(panel);
        });
    }
    function refreshAlignmentSources(renderPanels = true) {
        const sources = orderedConnections();
        for (const { picker } of sidebarPanels) {
            const saved = picker.value;
            picker.replaceChildren(...sources.map(({ settings }) => {
                const option = document.createElement('option');
                option.value = settings.id; option.textContent = settings.name;
                return option;
            }));
            picker.value = connectionSources.has(saved) ? saved : 'primary';
        }
        if (renderPanels) for (const panel of alignmentPanels) renderAlignmentTimebase(panel);
    }
    function refreshConnectionChoices() {
        renderSendConnections(); renderWorkspaceChannels(); renderEngineScope(); refreshAlignmentSources();
        if (widgets?.active) widgets.activate(widgets.active.id);
        else syncExportSources();
    }
    function renderEngineScope() {
        const multiple = connectionSources.size > 0;
        for (const id of ['engine-parsing', 'engine-raw-records']) for (const badge of el(id).querySelectorAll('.scope-badge'))
            badge.textContent = multiple && badge.getAttribute('data-global-scope') === null ? '来源共用' : '全局共用';
    }
    const actionConfirmation = setupActionConfirmation();
    function setupActionConfirmation() {
        const dialog = el('widget-delete-dialog'), heading = el('widget-delete-heading'), message = el('widget-delete-message');
        const confirmButton = el('widget-delete-confirm');
        let pending = null;
        function cancel(target) {
            if (target && pending?.target !== target) return;
            pending = null;
            if (dialog.open) dialog.close();
        }
        listen(el('widget-delete-cancel'), 'click', () => cancel());
        listen(dialog, 'cancel', event => { event.preventDefault(); cancel(); });
        listen(dialog, 'close', () => { if (!dialog.open) pending = null; });
        listen(confirmButton, 'click', () => {
            if (!dialog.open) return;
            const onConfirm = pending?.onConfirm;
            cancel();
            onConfirm?.();
        });
        return {
            request(target, title, text, onConfirm, confirmLabel = '确认删除', { destructive = true } = {}) {
                if (disposed || dialog.open) return false;
                pending = { target, onConfirm };
                heading.textContent = title; message.textContent = text;
                confirmButton.textContent = confirmLabel;
                confirmButton.classList.toggle('btn-danger', destructive);
                confirmButton.classList.toggle('btn-primary', !destructive);
                dialog.showModal();
                return true;
            },
            cancel
        };
    }
    function canRemoveConnectionSource(source) {
        if (connectionSources.get(source.settings.id) !== source || source.connected || source.pending || connectionBusy) return false;
        if ([...widgets.widgets.values(), ...inactiveWidgets()].some(widget =>
            (widget.capture ?? widgets.captureFor(widget.settings.connectionSource)) === source.capture)) {
            source.error = '仍有控件使用该来源，请先更改控件的接收来源。';
            connectionView.refresh(source);
            return false;
        }
        return true;
    }
    function removeConnectionSource(source) {
        if (!canRemoveConnectionSource(source)) return;
        try {
            const mappings = workspaceChannels.mappings.filter(entry => entry.sourceId !== source.settings.id);
            if (mappings.length !== workspaceChannels.mappings.length) {
                applyWorkspaceMappings(prepareWorkspaceMappings(mappings));
                scheduleWorkspaceReplay();
            }
        } catch (error) { source.error = error.message; connectionView.refresh(source); return; }
        delete workspaceChannels.methods[source.settings.id];
        dialogAlignment.drafts.delete(source.settings.id);
        dropConnectionSource(source); applyCaptureQuotas(); refreshConnectionChoices(); syncConnection(); saveSoon();
    }
    const connectionView = new S.SerialSourceView(el('serial-source-list'), {
        dialog: el('serial-config-dialog'),
        onNavigationChange(change) {
            if (change === 'order') {
                refreshAlignmentSources(false);
                renderWorkspaceChannelRanges();
                widgets.refreshConnectionChoices();
                renderSendConnections();
                syncExportSources();
            }
            saveSoon();
        },
        onDialogChange(open) {
            if (open && engineView && connectionView.selectedSource) engineView.setEngine(connectionView.selectedSource.capture.dataEngine);
            if (open && connectionView.selectedSource?.settings.mode === 'microphone') void refreshMicrophones(false);
            if (open && connectionView.selectedSource?.settings.mode === 'probe') probeView.sync(true);
            const slot = open ? el('dialog-task-slot') : workspaceTaskSlot;
            if (taskProgress.parentElement !== slot) slot.append(taskProgress);
            syncTaskProgressVisibility();
        },
        onConnect: source => { void changeConnections([source], !source.connected); },
        onBind: source => { void bindSerialPort(source); },
        onEngine(source, tab, focus = true) {
            connectionView.showEngine(source, () => {
                if (disposed) return;
                if (engineView.engine === dataEngine) engineView.editor.close();
                else engineView.setEngine(dataEngine);
            });
            renderEngineScope();
            engineView.setEngine(source.capture.dataEngine);
            engineView.channels.allowDerived = false; engineView.channels.refresh();
            connectionView.restoreEnginePosition(connectionView.enginePositions.get(source.settings.id), focus, tab);
        },
        onRemove(source) {
            if (!canRemoveConnectionSource(source)) return;
            actionConfirmation.request(source, '删除通讯来源',
                `确定删除通讯来源“${source.settings.name}”吗？该来源的接收记录将一并删除。`,
                () => removeConnectionSource(source));
        },
        onSelect(source) {
            renderAlignmentTimebase(dialogAlignment, source);
            if (connectionView.dialog.open) engineView?.setEngine(source.capture.dataEngine);
            renderPythonControls();
            if (source.settings.mode === 'microphone') void refreshMicrophones(false);
        },
        onConnectionField: applyConnectionField
    });
    function saveConnectionSettings(source, settings) {
        const previous = source.settings;
        if (source === primarySource) {
            for (const [key, globalKey] of Object.entries(primaryFields)) globals[globalKey] = String(settings[key]);
            if (settings.mode === 'microphone') {
                globals.microphoneDeviceId = settings.microphoneDeviceId;
                globals.microphoneChannels = String(settings.microphoneChannels);
                globals.audioKind = settings.audioKind; globals.audioDeviceId = settings.audioDeviceId;
            }
            if (isSerialConnectionMode(settings.mode)) globals.pythonSerialPath = settings.pythonSerialPath ?? '';
            if (settings.mode === 'probe') globals.probeSettings = S.WidgetConfig.normalizeProbeSettings(settings);
            if (settings.mode === 'tcp-server') globals.netLocalPort = '';
            replaceConnectionSettings(source, primaryConnectionSettings());
        } else {
            replaceConnectionSettings(source, { ...settings, timeOffsetMs: previous.timeOffsetMs });
        }
        source.error = '';
        if (previous.name !== source.settings.name) refreshConnectionChoices();
        syncConnection();
    }
    let microphoneListRevision = 0;
    async function refreshMicrophones(authorize) {
        const source = connectionView.selectedSource;
        if (!source || source.settings.mode !== 'microphone') return;
        const revision = ++microphoneListRevision, select = el('microphone-device');
        const usePython = python?.state === 'bound', kind = source.settings.audioKind ?? 'input';
        if (python && !usePython && (python.state === 'offline' || kind === 'output')) {
            select.disabled = el('microphone-devices-refresh').disabled = true;
            status('microphone-device-status', python.state === 'offline' ? '请恢复后端连接或退出后切换采集模式。' : '设备输出需要登录 本地后端。');
            return;
        }
        const hint = usePython ? '可为每个来源选择不同的音频设备。' : '可添加多个来源，并为每个来源选择不同的麦克风。';
        const show = devices => {
            const selected = usePython ? source.settings.audioDeviceId : source.settings.microphoneDeviceId;
            const add = (value, name) => {
                const option = document.createElement('option'); option.value = value; option.textContent = name;
                select.append(option);
            };
            select.replaceChildren();
            add('', usePython && kind === 'output' ? '系统默认输出' : '系统默认麦克风');
            for (const [index, device] of devices.entries()) add(device.id ?? device.deviceId,
                device.name || device.label || '音频设备 ' + (index + 1));
            if (selected && !devices.some(device => (device.id ?? device.deviceId) === selected))
                add(selected, source.adapter.info?.label || '已保存的音频设备（尚未列出）');
            select.value = selected;
        };
        show([]);
        const button = el('microphone-devices-refresh');
        button.disabled = true;
        status('microphone-device-status', hint);
        try {
            const devices = usePython ? await python.list(kind) : await microphoneHub.devices(authorize);
            if (revision !== microphoneListRevision || connectionView.selectedSource !== source || source.settings.mode !== 'microphone') return;
            show(devices);
            if (!devices.length && !usePython) status('microphone-device-status', '授权后可查看可用设备，也可直接连接系统默认麦克风。');
        } catch (error) {
            if (revision === microphoneListRevision && connectionView.selectedSource === source)
                status('microphone-device-status', error.message);
        } finally {
            if (revision === microphoneListRevision) button.disabled = false;
        }
    }
    listen(el('microphone-devices-refresh'), 'click', () => { void refreshMicrophones(true); });
    listen(microphoneHub.mediaDevices, 'devicechange', () => {
        if (connectionView.dialog.open) void refreshMicrophones(false);
    });
    listen(el('audio-kind'), 'change', () => {
        const source = connectionView.selectedSource;
        if (!python || !source || source.settings.mode !== 'microphone' || source.connected || source.pending) return;
        const audioKind = el('audio-kind').value;
        if (audioKind === 'output' && python.state !== 'bound') return;
        saveConnectionSettings(source, { ...source.settings, audioKind, audioDeviceId: '' });
        void refreshMicrophones(false); saveSoon();
    });
    listen(el('microphone-device'), 'change', () => {
        const source = connectionView.selectedSource;
        if (!source || source.settings.mode !== 'microphone' || source.connected || source.pending) return;
        const key = python?.state === 'bound' ? 'audioDeviceId' : 'microphoneDeviceId';
        saveConnectionSettings(source, { ...source.settings, [key]: el('microphone-device').value });
        source.adapter.info = null;
        connectionView.syncDialog();
        saveSoon();
    });
    function normalizeSourceConnection(source, settings) {
        const normalize = source === primarySource ? S.WidgetConfig.normalizeConnectionSettings : S.WidgetConfig.normalizeConnectionSource;
        return normalize(settings);
    }
    const probeView = new S.ProbeSourceView({ el, listen, selected: () => connectionView.selectedSource, backend: () => python,
        getChannels(source) {
            return (widgets?.channelMeta(null, source.capture) ?? []).filter(channel => !channel.definition).map(channel => ({
                ...channel, name: engineView?.channels.capture === source.capture
                    ? engineView.channels.displayChannelName(channel) : channel.name
            }));
        },
        save(source, settings) {
            const next = normalizeSourceConnection(source, settings), previousCount = source.settings.probeVariables.length;
            const added = next.probeVariables.slice(previousCount);
            if (added.length) void widgets.ensureRawChannels(next.probeVariables.length, source.capture);
            saveConnectionSettings(source, next);
            widgets.nameNewMappedChannels(source.capture, added.map(({ name }, index) => [previousCount + index, name]),
                engineView?.channels.pendingNames(source.capture));
            saveSoon();
        } });
    function connectionPortOrDefault(value, fallback) {
        try { S.parsePort(value); return value; }
        catch { return fallback; }
    }
    function applyConnectionField(source, key, value) {
        if (key === 'mode') { applyConnectionMode(); return; }
        try {
            const settings = normalizeSourceConnection(source, { ...source.settings, [key]: value });
            if (source.settings[key] !== settings[key]) {
                saveConnectionSettings(source, settings);
                saveSoon();
            }
            connectionView.loadForm();
        } catch (error) {
            connectionView.loadForm();
            connectionView.showConnectionError(error.message);
        }
    }
    function applyConnectionMode() {
        const source = connectionView.selectedSource, select = el('conn-type');
        if (!source || select.value === source.settings.mode) return;
        if (source.connected || source.pending || applyingSourceSettings ||
            (python && python.state !== 'bound' && !browserTransportSupported({ mode: select.value }))) {
            select.value = source.settings.mode;
            connectionView.syncDialog();
            return;
        }
        const mode = select.value, settings = { ...source.settings, mode };
        const { netHost, netPort, netLocalPort } = S.WidgetConfig.GLOBAL_DEFAULTS;
        if (mode === 'microphone' && source === primarySource) {
            settings.microphoneDeviceId = globals.microphoneDeviceId;
            settings.microphoneChannels = Number(globals.microphoneChannels);
            settings.audioKind = globals.audioKind; settings.audioDeviceId = globals.audioDeviceId;
        }
        if (!numericTransport(settings) && !isSerialConnectionMode(mode)) {
            settings.port = connectionPortOrDefault(settings.port, netPort);
            if (mode !== 'tcp-server') settings.host = settings.host?.trim() || netHost;
            if (mode === 'udp') settings.localPort = connectionPortOrDefault(settings.localPort, netLocalPort);
        }
        try {
            saveConnectionSettings(source, normalizeSourceConnection(source, settings));
            if (mode === 'microphone') void refreshMicrophones(false);
            saveSoon();
        } catch (error) {
            select.value = source.settings.mode;
            connectionView.syncDialog();
            connectionView.showConnectionError(error.message);
        }
    }
    let applyingSourceSettings = false;
    async function applySourceSettings(validateOnly) {
        const source = connectionView.selectedSource, revision = importRevision;
        if (!source || !connectionView.dialog.open || applyingSourceSettings) return;
        const id = source.settings.id, engine = source.capture.dataEngine;
        try {
            let timing;
            try { timing = prepareAlignment(dialogAlignment, source); }
            catch (error) { setTimingFeedback(dialogAlignment, error.message, true); throw error; }
            const rawLimit = Number(el('max-raw-frame-bytes').value);
            const invalidLimit = !Number.isSafeInteger(rawLimit) || rawLimit < 64 || rawLimit > 64 * 1024 * 1024;
            const limitError = invalidLimit ? '原始帧分段上限必须为 64 至 67108864 B 的整数' : '';
            status('engine-raw-limit-status', limitError);
            if (invalidLimit) throw new Error(limitError);
            const rebuild = engineView.rebuildHistoryDraft();
            const metadata = engineView.channels.prepareMetadata();
            const parsingChanged = !engine.audioInput && Boolean(engine.config.draft);
            if (validateOnly) {
                if (parsingChanged) engineView.validate();
                else prepareAutomaticWorkspaceMappings(source.capture, metadata);
                engineView.status('草稿校验通过；点击「应用设置」生效');
                return;
            }
            applyingSourceSettings = true;
            el('engine-validate').disabled = el('engine-apply').disabled = true;
            if (parsingChanged && !await engineView.apply()) return;
            if (!isCurrentConnection(source, revision)) return;
            const mappings = prepareAutomaticWorkspaceMappings(source.capture, metadata);
            engineView.commitRebuildHistory(engine, rebuild);
            if (!commitAlignment(dialogAlignment, source, timing))
                throw new Error(el(dialogAlignment.feedbackId).textContent);
            dialogAlignment.drafts.delete(id);
            if (connectionView.selectedSource === source) renderAlignmentTimebase(dialogAlignment, source);
            engineView.channels.commitMetadata(source.capture, metadata);
            if (rawLimit !== globals.maxRawFrameBytes) applyRawFrameLimit(rawLimit);
            const mappingChanged = updateAutomaticWorkspaceMappings(mappings);
            if (mappingChanged) await mappingChanged;
            if (!isCurrentConnection(source, revision)) return;
            tools?.invalidate();
            saveSoon();
            if (connectionView.selectedSource === source) engineView.status('设置已应用');
        } catch (error) {
            if (isCurrentConnection(source, revision) && connectionView.selectedSource === source) engineView.status(error.message, true);
        } finally {
            if (!validateOnly) {
                applyingSourceSettings = false;
                el('engine-validate').disabled = el('engine-apply').disabled = false;
            }
        }
    }
    connectionView.add(primarySource);
    listen(el('serial-manager-open'), 'click', () => { syncConnection(); connectionView.showManager(); });
    function applyCaptureQuotas() {
        const limit = captureQuota(globals, connectionSources.size + Number(workspaceChannels.mappings.length > 0));
        workspaceChannels.trim();
        if (service.memory.limitBytes !== limit) service.setMemoryLimit(limit);
        for (const { capture } of connectionSources.values()) if (capture.memory.limitBytes !== limit) capture.setMemoryLimit(limit);
    }
    function createTransport(mode, isPrimary = false, id = 'primary') {
        if (python?.state === 'bound') return new S.PythonSource(python, id);
        if (mode === 'microphone') return new S.MicrophoneEngine(microphoneHub);
        if (isSerialConnectionMode(mode)) return isPrimary ? serialAdapter : new S.SerialEngine();
        return unavailableTransport;
    }
    function createConnectionSource(settings, limit) {
        const adapter = createTransport(settings.mode, false, settings.id);
        const local = S.WidgetConfig.serialSourceGlobals(globals, settings);
        local.rebuildHistory = settings.rebuildHistory ?? globals.rebuildHistory;
        const capture = new S.CaptureService({
            workerPool: service.workerPool, ownsWorkerPool: false,
            numericBatchDecoder: python,
            numericFormat: { ...local, ...settings.engine.array }, catalogCount: Number(local.channelsCount),
            channelNames: local.channelNames, channelDefinitions: local.channelDefinitions,
            capacity: Number(globals.maxPoints), maxRawFrameBytes: globals.maxRawFrameBytes, memoryLimitBytes: limit,
            rebuildHistory: local.rebuildHistory,
            onChange(output, options) { widgets?.syncData(output, options, capture); scheduleSourceUi(); },
            onProgress: showProgress,
            onError(error, output) { widgets?.appendExtra(error, output, capture); scheduleSourceUi(); },
            onMemoryPressure(state) {
                if (state.blocked) source.error = state.blockedReason;
                connectionView.refresh(source); scheduleSourceUi();
            }
        });
        const source = { settings, adapter, capture, connected: false, pending: false, error: '', bindingMessage: '' };
        connectionSources.set(settings.id, source);
        const engine = new S.DataEngine(capture, settings.engine, local, { onProgress: showProgress });
        setNumericTransport(engine, settings);
        capture.pause(service.paused);
        watchTransport(source, adapter);
        connectionView.add(source);
        return source;
    }
    function allConnections() { return [primarySource, ...connectionSources.values()]; }

    function linkedRawChannel(capture, channel) {
        if (channel.type !== 'raw') return null;
        if (capture === workspaceChannels) {
            const mapping = workspaceChannels.mappings[channel.number - 1];
            if (!mapping) return null;
            const source = mapping.sourceId === 'primary' ? primarySource : connectionSources.get(mapping.sourceId);
            return source ? { capture: source.capture, key: mapping.channelId } : null;
        }
        const source = allConnections().find(entry => entry.capture === capture);
        if (!source) return null;
        const index = workspaceChannels.mappings.findIndex(mapping =>
            mapping.sourceId === source.settings.id && mapping.channelId === channel.id);
        return index >= 0 ? { capture: workspaceChannels, key: index + 1 } : null;
    }

    function renderWorkspaceChannelRanges() {
        const ranges = new Map();
        for (const [index, entry] of workspaceChannels.mappings.entries()) {
            if (!ranges.has(entry.sourceId)) ranges.set(entry.sourceId, [index, index]);
            else ranges.get(entry.sourceId)[1] = index;
        }
        el('workspace-channel-ranges').replaceChildren(...orderedConnections().flatMap(({ settings: { id, name } }) => {
            const range = ranges.get(id);
            if (!range) return [];
            const [first, last] = range;
            const row = document.createElement('p');
            row.textContent = name + ' · ' + S.formatChannelId(first) + (last === first ? '' : '–' + S.formatChannelId(last));
            return [row];
        }));
    }

    function renderWorkspaceChannels() {
        if (!workspaceChannelView) return;
        renderWorkspaceChannelRanges();
        el('workspace-sample-rate').value = String(workspaceChannels.sampleRate);
        el('workspace-wait-ms').value = String(workspaceChannels.waitMs);
        el('workspace-hold-ms').value = String(workspaceChannels.holdMs);
        el('workspace-rebuild-sync-history').checked = workspaceChannels.rebuildSyncHistory;
        el('workspace-channel-panel').hidden = !workspaceChannels.mappings.length;
        status('workspace-channel-status', '已映射 ' + workspaceChannels.mappings.length + ' 路原始通道');
        workspaceChannelView.refresh();
    }

    function prepareWorkspaceMappings(mappings, legacy = []) {
        if (!mappings.length && [...widgets.widgets.values(), ...inactiveWidgets()].some(widget =>
            widget.settings.connectionSource === 'workspace'))
            throw new Error('仍有控件使用全局通道，请先更改其接收来源');
        const plan = S.planWorkspaceChannels(workspaceChannels.settings, mappings, legacy);
        const names = new Set();
        for (const name of plan.globals.channelNames) {
            const normalized = S.normalizeChannelName(name);
            if (names.has(normalized)) throw Object.assign(new Error(`全局通道名称「${name}」重复，请先修改重名通道`),
                { duplicateChannelName: normalized });
            names.add(normalized);
        }
        return plan;
    }

    function applyWorkspaceMappings(plan) {
        const local = workspaceChannels.dataEngine.globals;
        const { mappings, channelNames, channelColors, channelDefinitions } = plan.globals;
        workspaceScope = null;
        workspaceKnownColumns.clear();
        pendingVisibilityHistory.clear();
        workspaceChannels.configure(plan.globals, () => widgets.commitChannelRemap({
            globals: { channelsCount: String(Math.max(1, mappings.length)), channelNames, channelColors, channelDefinitions, channelRecords: [] },
            numberMap: plan.numberMap, previous: local.channelDefinitions, previousRawCount: local.channelsCount, capture: workspaceChannels
        }));
        applyCaptureQuotas(); renderWorkspaceChannels(); widgets.rebindEngineSources(workspaceChannels);
        if (widgets.active?.capture === workspaceChannels) widgets.activate(widgets.active.id);
        saveSoon();
    }

    function prepareAutomaticWorkspaceMappings(editedCapture, edits) {
        const current = workspaceChannels.mappings;
        const drafts = new Map(edits);
        const mappings = [], legacy = [];
        for (const { settings, capture } of orderedConnections()) {
            const engine = capture.dataEngine, globals = engine.globals;
            if (engine.mode === 'Raw_Data' || settings.mode === 'probe' && !settings.probeVariables?.length) continue;
            const entries = widgets.getChannelRegistry(capture).getChannels();
            for (const entry of entries) if (entry.type === 'raw' &&
                engine.isMappedRawChannel(entry.number - 1)) {
                const draft = capture === editedCapture ? drafts.get(entry.id) : undefined;
                mappings.push({ sourceId: settings.id, channelId: entry.id, number: entry.number,
                    name: draft?.name === undefined ? entry.name : S.normalizeChannelName(draft.name),
                    color: draft?.color ?? widgets.channelColor(entry.number - 1, globals.channelColors) });
            }
            if (!current.length) {
                const names = [...globals.channelNames], colors = [...globals.channelColors];
                if (capture === editedCapture) for (const entry of entries) {
                    const draft = drafts.get(entry.id);
                    if (draft?.name !== undefined) names[entry.number - 1] = S.normalizeChannelName(draft.name);
                    if (draft?.color !== undefined) colors[entry.number - 1] = draft.color;
                }
                legacy.push({ id: settings.id, definitions: globals.channelDefinitions, names, colors });
            }
        }
        if (mappings.length === current.length && mappings.every((entry, index) => {
            const old = current[index];
            return entry.sourceId === old.sourceId && entry.channelId === old.channelId && entry.number === old.number;
        })) return null;
        return prepareWorkspaceMappings(mappings, legacy);
    }

    function checkDraftMappingNames(capture, edits) {
        const registry = widgets.getChannelRegistry(capture);
        if (!edits.some(([key, { name }]) => {
            const channel = registry.get(key);
            return name !== channel.name && channel.type === 'raw' && !linkedRawChannel(capture, channel);
        })) return new Map();
        try { prepareAutomaticWorkspaceMappings(capture, edits); }
        catch (error) {
            if (error.duplicateChannelName !== undefined) return new Map(edits.filter(([, { name }]) =>
                S.normalizeChannelName(name) === error.duplicateChannelName).map(([key]) => [key, error.message]));
        }
        return new Map();
    }

    function updateAutomaticWorkspaceMappings(plan) {
        const revision = importRevision, feedback = el('workspace-channel-status');
        if (!plan) {
            if (feedback.classList.contains('is-error')) {
                feedback.classList.remove('is-error');
                status('workspace-channel-status', '已映射 ' + workspaceChannels.mappings.length + ' 路原始通道');
            }
            return;
        }
        try {
            applyWorkspaceMappings(plan);
            feedback.classList.remove('is-error');
            const mapped = '已映射 ' + plan.globals.mappings.length + ' 路原始通道';
            status('workspace-channel-status', mapped + '，正在清空采集缓冲');
            return clearCaptureBuffers().then(cleared => {
                if (!disposed && importRevision === revision) status('workspace-channel-status', mapped + '，' + cleared);
            }, reportMappingError);
        } catch (error) {
            reportMappingError(error);
        }

        function reportMappingError(error) {
            if (!disposed && importRevision === revision) {
                feedback.classList.add('is-error');
                status('workspace-channel-status', error.message);
            }
            throw error;
        }
    }
    function applyWorkspaceGrid(id, key) {
        const input = el(id), feedback = el('workspace-grid-state');
        const value = input.type === 'checkbox' ? input.checked : input.value.trim() ? Number(input.value) : NaN;
        try {
            const { sampleRate, holdMs, waitMs, rebuildSyncHistory } = S.normalizeWorkspaceChannels({
                ...workspaceChannels.settings, [key]: value
            });
            const gridChanged = sampleRate !== workspaceChannels.sampleRate || holdMs !== workspaceChannels.holdMs ||
                waitMs !== workspaceChannels.waitMs;
            if (!gridChanged && rebuildSyncHistory === workspaceChannels.rebuildSyncHistory) {
                if (feedback.classList.contains('is-error')) status('workspace-grid-state', '');
                feedback.classList.remove('is-error');
                return;
            }
            const grid = { sampleRate, holdMs, waitMs, rebuildSyncHistory };
            if (gridChanged && rebuildSyncHistory && workspaceChannels.mappings.length) {
                restartAlignmentReplay({ ...workspaceChannels.settings, ...grid });
                Object.assign(workspaceChannels, grid);
            } else if (gridChanged) {
                cancelAlignmentReplay();
                workspaceChannels.changeGridForFuture(grid);
            } else workspaceChannels.rebuildSyncHistory = rebuildSyncHistory;
            scheduleSourceUi();
            status('workspace-grid-state', '同步表设置已应用'); feedback.classList.remove('is-error'); saveSoon();
        } catch (error) {
            feedback.classList.add('is-error'); status('workspace-grid-state', error.message);
        }
    }
    for (const [id, key] of [['workspace-sample-rate', 'sampleRate'], ['workspace-hold-ms', 'holdMs'],
        ['workspace-wait-ms', 'waitMs'], ['workspace-rebuild-sync-history', 'rebuildSyncHistory']])
        S.bindSettingField(el(id), () => applyWorkspaceGrid(id, key), listen);
    function endConnectionStream(source) {
        source.connected = false;
        source.capture.endStream();
        if (sendConnectionId === source.settings.id) { sendController.stop(); commandRunner.stop(); }
    }
    function watchTransport(source, adapter) {
        const current = () => !disposed && source.adapter === adapter &&
            (source === primarySource || connectionSources.get(source.settings.id) === source);
        adapter.setCaptureVisible?.(!manuallyPaused && !visibilityCutoff);
        source.capture.setBackendProjection(
            adapter instanceof S.PythonSource && python.strictCaptureProjection ? python : null);
        adapter.onProjectionDrain?.(() => source.capture.waitForBackendProjections());
        adapter.setArrayFormatProvider?.(() => source.capture.backendArrayFormat(), () => source.capture.backendRawFormat(),
            () => numericTransport(source.settings) ? null : source.capture.dataEngine?.backendProtocolFormat(),
            () => numericTransport(source.settings) ? null : source.capture.backendRawFollowFormat());
        adapter.onRestoreAudio?.(info => configureSourceAudio(source, info, importRevision));
        source.capture.onStreamBoundary = () => {
            if (current()) void adapter.refreshArrayFormat?.().catch(report);
        };
        if (visibilityStarted && !visibilityCutoff) adapter.setCaptureGrace?.(Math.max(0, Math.ceil(visibilityGraceMs - visibilityElapsed())));
        const canReceive = timestamp => {
            if (!current() || visibilityCutoff || source.capture.paused) return false;
            // A transport callback can run before an overdue visibility timer after a freeze.
            if (visibilityStarted && visibilityElapsed() >= visibilityGraceMs) { syncCaptureVisibility(); return false; }
            if (Number.isFinite(timestamp)) {
                // A queued backend batch can arrive after the page resumes.
                const section = workspaceChannels.pauseSection(timestamp);
                if (timestamp >= (workspaceChannels.pauses[section]?.start ?? Infinity)) return false;
            }
            return true;
        };
        const boundary = (stamp, action) => {
            if (canReceive(stamp?.timestamp) && !source.capture.deferForHistoryHandoff(action)) action();
        };
        adapter.onData?.((bytes, stamp) => {
            if (canReceive(stamp?.timestamp)) source.capture.receive(bytes, stamp);
        });
        adapter.onTx?.((bytes, timestamp) => {
            if (current()) appendTxRecord(source.capture, bytes, timestamp);
        });
        adapter.onArrayIdle?.((sequence, stamp, compatible) => boundary(stamp, () =>
            source.capture.finishBackendArrayIdle(sequence, stamp, compatible)));
        adapter.onRawIdle?.((sequence, stamp, compatible) => boundary(stamp, () =>
            source.capture.finishBackendRawIdle(sequence, stamp, compatible)));
        adapter.onProtocolIdle?.((packet, stamp) => boundary(stamp, () => source.capture.finishBackendProtocolIdle(packet, stamp)));
        adapter.onRawFollowIdle?.((follow, stamp) => boundary(stamp, () => source.capture.finishBackendRawFollow(follow, stamp)));
        adapter.onAudio?.((channels, timestamp, rate, timing) => {
            const arrival = timing?.encoding === 'probe-f64' && timing.clock === 'mcu' ? timing.timing?.arrivedAt : timestamp;
            if (canReceive(arrival)) source.capture.receiveAudio(channels, timestamp, rate, timing);
        });
        adapter.onStatusChange((connected, error, info) => {
            if (!current()) return;
            source.reconnecting = Boolean(info?.reconnecting);
            if (connected) {
                if (info?.gap) {
                    const timestamp = info.timestamp;
                    const boundary = Number.isFinite(timestamp) ? { timestamp, arrival: timestamp - performance.timeOrigin } : undefined;
                    source.capture.endStream(boundary, { notifyBackend: !source.reconnecting });
                    source.bindingMessage = adapter instanceof S.PythonSource ? '后端 · 上一段数据有缺口' :
                        '上一段数据有缺口';
                }
                if (source.reconnecting && sendConnectionId === source.settings.id) {
                    sendController.stop();
                    commandRunner.stop();
                }
                source.connected = true;
            } else if (info?.detached) {
                source.connected = false;
                source.bindingMessage = adapter instanceof S.PythonSource ? '后端 · 会话掉线' :
                    '网页订阅中断';
            } else endConnectionStream(source);
            source.error = error?.message ?? '';
            syncConnection(); scheduleSourceUi();
        });
    }
    function releaseTransport(adapter) {
        adapter.onData?.(null); adapter.onTx?.(null); adapter.onArrayIdle?.(null);
        adapter.onRawIdle?.(null); adapter.onAudio?.(null); adapter.onRestoreAudio?.(null);
        adapter.onProtocolIdle?.(null);
        adapter.onRawFollowIdle?.(null);
        adapter.onProjectionDrain?.(null);
        adapter.onStatusChange(null);
        void (adapter.dispose ? adapter.dispose() : adapter.disconnect());
    }
    function replaceConnectionSettings(source, settings) {
        const previous = source.settings, adapter = source.adapter;
        const serial = isSerialConnectionMode(settings.mode);
        const numericChanged = settings.mode !== previous.mode && (numericTransport(settings) || numericTransport(previous));
        const variablesChanged = settings.mode === 'probe' && previous.mode === 'probe' &&
            ['probeFingerprint', 'probeTarget', 'probeVariables']
                .some(key => JSON.stringify(settings[key]) !== JSON.stringify(previous[key]));
        source.settings = settings;
        if (settings.mode !== previous.mode && (serial || isSerialConnectionMode(previous.mode) || numericChanged)) {
            const wasConnected = source.connected;
            if (wasConnected) endConnectionStream(source);
            source.bindingMessage = '';
            source.adapter = createTransport(settings.mode, source === primarySource, settings.id);
            watchTransport(source, source.adapter);
            if (adapter === serialAdapter) void adapter.disconnect();
            else releaseTransport(adapter);
        } else {
            const keys = settings.mode === 'microphone' ? ['microphoneDeviceId', 'audioKind', 'audioDeviceId'] : serial ? ['baudRate', 'dataBits', 'stopBits', 'parity']
                : ['mode', 'host', 'port', 'localPort'];
            if (source.connected && keys.some(key => previous[key] !== settings[key])) void adapter.disconnect('settings-change');
        }
        if (variablesChanged) {
            source.capture.clear();
            void source.adapter.forgetCapture?.().catch(report);
        }
        if (numericChanged || variablesChanged) {
            const engine = source.capture.dataEngine;
            setNumericTransport(engine, settings);
            if (engineView?.engine === engine) {
                engineView.syncInputKind();
                engineView.channels.refresh();
            }
            widgets?.rebindEngineSources(source.capture);
            if (workspaceChannels.mappings.some(entry => entry.sourceId === settings.id)) scheduleWorkspaceReplay();
            renderAlignmentTimebase(dialogAlignment, source);
            for (const panel of sidebarPanels) if (panel.source() === source) renderAlignmentTimebase(panel);
        }
    }
    async function authorizedPorts() {
        const serial = navigator.serial;
        if (!serial) throw new Error('当前浏览器不支持 Web Serial API');
        return typeof serial.getPorts === 'function' ? await serial.getPorts() : null;
    }
    function isCurrentConnection(source, revision) {
        return !disposed && revision === importRevision &&
            (source === primarySource || connectionSources.get(source.settings.id) === source);
    }
    function openBoundSerialPort(adapter, { baudRate, dataBits, stopBits, parity }, port) {
        return adapter.connect({ baudRate: Number(baudRate), dataBits: Number(dataBits), stopBits: Number(stopBits), parity }, port);
    }
    async function bindSerialPort(source) {
        if (connectionBusy || !isSerialConnectionMode(source.settings.mode) || source.connected || source.pending ||
            source.connectionUnavailable || disposed) return;
        if (source.adapter instanceof S.PythonSource) { await showPythonSerialBinding(source); return; }
        const revision = importRevision, id = source.settings.id;
        let bound = false;
        connectionBusy = source.pending = true;
        source.error = ''; syncConnection();
        try {
            if (!navigator.serial?.requestPort) throw new Error('当前浏览器不支持 Web Serial API');
            const port = await navigator.serial.requestPort();
            const grants = await authorizedPorts().catch(() => null);
            if (!isCurrentConnection(source, revision)) return;
            portBindings.bind(id, port, grants);
            source.bindingMessage = '已绑定端口';
            bound = true;
            saveSoon();
            await openBoundSerialPort(source.adapter, source.settings, port);
        } catch (error) {
            if (isCurrentConnection(source, revision) && error.name !== 'AbortError' && (bound || error.name !== 'NotFoundError'))
                source.error = (bound ? '连接失败：' : '绑定失败：') + error.message;
        } finally {
            connectionBusy = source.pending = false;
            if (!disposed) { syncConnection(); scheduleSourceUi(); }
        }
    }
    function networkOptions({ mode, host, port, localPort }) {
        const remote = S.parsePort(port);
        if (mode === 'tcp-server') return { mode, port: remote, localPort: remote };
        const address = typeof host === 'string' ? host.trim() : '';
        if (!address) throw new Error('请输入远端地址');
        const local = String(localPort ?? '').trim();
        return mode === 'udp' ? { mode, host: address, port: remote, localPort: local ? S.parsePort(local) : remote }
            : { mode, host: address, port: remote };
    }
    async function configureSourceAudio(source, info, revision) {
        if (!isCurrentConnection(source, revision)) throw new DOMException('来源已变化', 'AbortError');
        const engine = source.capture.dataEngine;
        const expanded = widgets.prepareRawChannelExpansion(info.channels, source.capture);
        if (expanded) {
            widgets.commitChannelRemap(expanded);
            await engine.updateChannelDefinitions(engine.globals.channelDefinitions, {
                rebuild: false, numberMap: expanded.numberMap
            });
        }
        setNumericTransport(engine, source.settings, info.channels);
        engine.pcmSource.sampleRate.rate = info.sampleRate;
        if (source.settings.mode === 'microphone')
            saveConnectionSettings(source, { ...source.settings, microphoneChannels: info.channels });
        widgets.rebindEngineSources(source.capture);
        if (engineView.engine === engine) engineView.channels.refresh();
        saveSoon();
    }
    async function changeConnections(sources, connect) {
        if (connectionBusy || disposed) return;
        const revision = importRevision, selected = sources.filter(source => source.connected !== connect && !source.pending &&
            (!connect || !source.connectionUnavailable));
        if (!selected.length) return;
        const savedHints = JSON.stringify(portBindings.snapshot());
        connectionBusy = true;
        for (const source of selected) { source.pending = true; source.error = ''; }
        syncConnection();
        try {
            const hasWebSerial = connect && selected.some(source => isSerialConnectionMode(source.settings.mode) &&
                !(source.adapter instanceof S.PythonSource));
            const grants = hasWebSerial ? authorizedPorts().then(ports => ({ ports }), error => ({ error })) : null;
            await Promise.all(selected.map(async source => {
                if (!isCurrentConnection(source, revision)) return;
                const { adapter, settings } = source;
                try {
                    if (!connect) {
                        await adapter.disconnect();
                        if (isCurrentConnection(source, revision) && source.connected) endConnectionStream(source);
                        return;
                    }
                    if (python?.state === 'offline') throw new Error('本地后端已掉线，请恢复绑定或确认切到浏览器');
                    if (python.state !== 'bound' && !browserTransportSupported(settings))
                        throw new Error('此来源需要已绑定的 本地后端');
                    const configureAudio = info => configureSourceAudio(source, info, revision);
                    if (adapter instanceof S.PythonSource) {
                        let options = settings;
                        if (isSerialConnectionMode(settings.mode)) {
                            const path = settings.pythonSerialPath;
                            if (!path) throw new Error('请在通讯配置中绑定系统串口');
                            options = { ...settings, path };
                        } else if (!numericTransport(settings)) options = networkOptions(settings);
                        await adapter.connect(options, numericTransport(settings) ? configureAudio : undefined);
                        return;
                    }
                    if (settings.mode === 'microphone') {
                        await adapter.connect(settings.microphoneDeviceId, configureAudio);
                        return;
                    }
                    const { id } = settings;
                    const { ports, error } = await grants;
                    if (!isCurrentConnection(source, revision)) return;
                    if (error) throw error;
                    const match = portBindings.resolve(id, ports);
                    source.bindingMessage = match.issue ?? '已绑定端口';
                    if (!match.port) return;
                    await openBoundSerialPort(adapter, settings, match.port);
                    if (isCurrentConnection(source, revision)) portBindings.ports.set(id, match.port);
                } catch (error) {
                    if (error.name !== 'AbortError' && source.adapter === adapter && isCurrentConnection(source, revision))
                        source.error = (connect ? '连接失败：' : '断开失败：') + error.message;
                }
            }));
            if (connect && revision === importRevision && savedHints !== JSON.stringify(portBindings.snapshot())) saveSoon();
        } finally {
            connectionBusy = false;
            for (const source of selected) source.pending = false;
            if (!disposed) { syncConnection(); scheduleSourceUi(); }
        }
    }
    function dropConnectionSource(source) {
        actionConfirmation.cancel(source);
        const { id } = source.settings;
        connectionSources.delete(id); portBindings.remove(id); connectionView.remove(id);
        delete workspaceChannels.timebases[id];
        void source.adapter.forgetCapture?.().catch(report);
        source.capture.dispose(); releaseTransport(source.adapter);
    }
    function installConnectionSources(config) {
        const legacyPaths = new Map((config.bridgeBindings ?? []).map(({ id, path }) => [id, path]));
        const primary = primaryConnectionSettings(legacyPaths);
        if (isSerialConnectionMode(globals.connType)) {
            globals.connType = primary.mode;
            globals.pythonSerialPath = primary.pythonSerialPath;
        }
        replaceConnectionSettings(primarySource, primary);
        nextConnectionSourceNumber = config.nextNumber;
        const ids = new Set(config.entries.map(entry => entry.id));
        const limit = captureQuota(globals, ids.size);
        for (const source of connectionSources.values()) if (!ids.has(source.settings.id)) dropConnectionSource(source);
        for (const entry of config.entries) {
            const settings = currentConnectionSettings(entry, legacyPaths);
            const source = connectionSources.get(settings.id);
            if (!source) createConnectionSource(settings, limit);
            else {
                replaceConnectionSettings(source, settings);
                connectionView.refresh(source);
                const { capture } = source;
                capture.rebuildHistory = settings.rebuildHistory;
                capture.setCapacity(Number(globals.maxPoints));
                void capture.setMaxRawFrameBytes(globals.maxRawFrameBytes);
                const engine = capture.dataEngine, next = S.WidgetConfig.serialSourceGlobals(globals, settings);
                const changed = engine.globals.channelsCount !== next.channelsCount ||
                    JSON.stringify(engine.globals.channelDefinitions) !== JSON.stringify(next.channelDefinitions) ||
                    JSON.stringify(engine.serialize()) !== JSON.stringify(settings.engine);
                Object.assign(engine.globals, next, { rebuildHistory: settings.rebuildHistory });
                capture.channelNames = next.channelNames;
                if (changed) void engine.apply(settings.engine, { force: true }).catch(report);
                else for (const output of capture.sources) if (output.kind === 'numeric') {
                    output.frames.channelNames = next.channelNames; output.frames.names = next.channelNames;
                }
            }
        }
        portBindings.load(config.bindings);
        for (const source of allConnections()) source.bindingMessage = '';
        connectionView.restoreNavigation(config);
        applyCaptureQuotas();
    }
    listen(el('serial-source-add'), 'click', () => {
        let number = nextConnectionSourceNumber;
        while (Number.isSafeInteger(number + 1) && widgets.widgets.has('serial-' + number)) number++;
        status('serial-source-add-status', '');
        try {
            if (!Number.isSafeInteger(number + 1)) throw new Error('接收来源编号已达上限');
            const { netHost, netPort, netLocalPort } = S.WidgetConfig.GLOBAL_DEFAULTS;
            const settings = S.WidgetConfig.normalizeConnectionSource({ ...primaryConnectionSettings(), id: 'serial-' + number,
                mode: 'serial', name: '来源 ' + number, host: netHost, port: netPort, localPort: netLocalPort, timeOffsetMs: 0 });
            const limit = captureQuota(globals, connectionSources.size + 1);
            const engine = { ...dataEngine.serialize(), mode: 'Raw_Data', draft: null };
            S.preflightDataEngine(engine, globals, { memoryLimitBytes: limit });
            createConnectionSource({ ...settings, channelCount: Number(globals.channelsCount), engine }, limit);
            nextConnectionSourceNumber = number + 1;
            applyCaptureQuotas(); refreshConnectionChoices(); syncConnection(); saveSoon();
            connectionView.revealSource(settings.id);
        } catch (error) { status('serial-source-add-status', error.message); }
    });
    listen(el('monitor-workspace'), 'contextmenu', event => event.preventDefault());
    const workspace = new S.WidgetWorkspace({ document, window, viewport: el('workspace-viewport'), surface: el('workspace-surface'),
        step: currentWorkspacePage().workspace.step, zoom: currentWorkspacePage().workspace.zoom,
        onZoomChange: zoom => {
            el('workspace-zoom-percent').value = String(Math.round(zoom * 100));
            for (const widget of widgets?.widgets.values() ?? []) {
                if (widgets.presentationFocus && widget.id !== widgets.presentationFocus) {
                    if (widget.type === 'byte') widget.view.deferZoomRender();
                    else {
                        widget.presentationResize = true;
                        widget.view.invalidateData();
                    }
                    continue;
                }
                // Synchronize the log offset before the browser reports zoom-induced scrolling.
                if (widget.type === 'byte') widget.view.render();
                else widget.view.resize();
            }
        },
        onFocusChange: id => widgets?.setPresentationFocus(id),
        onActivate: id => widgets?.activate(id), onResize: id => widgets?.resize(id),
        onDelete: id => widgets?.requestRemove(id), onDrop: ({ type, rect }) => widgets?.create({ type, rect }),
        cancelWidgetDrop(event) {
            if (widgetPageHover?.event.pointerId !== event.pointerId) return false;
            clearWidgetPageHover();
            return true;
        },
        onLayoutChange: saveSoon, onScrollChange: saveSoon });
    function widgetConnection(widget) {
        const id = widget.settings.connectionSource;
        return !id || id === 'primary' ? primarySource : connectionSources.get(id);
    }
    widgets = new S.WidgetController({ document, service, globals, workspace, actionConfirmation, getConnections: connectionChoices,
        getInputConnection: widgetConnection,
        getLinkedChannel: linkedRawChannel, getInactiveWidgets: inactiveWidgets,
        getWorkspaceCapture: () => workspaceChannels, projectReceiveTime: projectVisibleReceiveTime, getSourcePlotTimeline: source => sourcePlotTimelines.get(source),
        latencySource(widget) {
            const id = widget.settings.connectionSource;
            if (id === 'workspace') return { clockAligned: !workspaceChannels.pauses.length && !visibilityPauses.length,
                workspaceInput(sourceId) {
                    const slot = sourceId === 'primary' ? primarySource : connectionSources.get(sourceId);
                    return { name: slot?.settings.name, connected: Boolean(slot?.connected) };
                } };
            const slot = widgetConnection(widget), frames = widget.source?.frames;
            return slot && { connected: slot.connected, clockAligned: !visibilityPauses.length,
                sourceReadyAt: frames?.timestampAt?.(frames.length - 1),
                deliveredThrough: python.captureDeliveryThrough?.get(slot.adapter?.stream) };
        },
        onLatencySample: () => renderLatencyPanel(),
        onTextPreparation: (widget, fraction, done, total) => setTaskProgress(widget,
            fraction === null || !total ? null : '正在准备字节流文本 · ' + widget.title, fraction,
            total ? bytesLabel(done) + ' / ' + bytesLabel(total) : ''),
        onChange({ widget, shownChannels = [] } = {}) {
            if (!widgets || disposed || switchingPage) return;
            tools?.syncSources(); syncExportSources(); showProgress(null, null); saveSoon();
            if (!restoring && widget?.capture === workspaceChannels && widget.settings.plotContent !== 'response') {
                for (const channel of shownChannels) {
                    if (workspaceChannels.mappings[channel]) pendingVisibilityHistory.add(channel);
                }
            }
            startWorkspaceWidgetBindings();
            scheduleWorkspaceScopeCheck();
        },
        onRulesChange() {
            if (switchingPage || restoring) return;
            refreshInactiveByteRecords();
            tools?.invalidate(); rates.clear(); syncExportSources();
        },
        onChannelMetadataChange(index, patch, capture) {
            engineView?.channels.updateMetadata(index, patch, capture);
            if (capture === workspaceChannels) {
                const mapping = workspaceChannels.mappings[index];
                if (mapping) Object.assign(mapping, patch);
                workspaceChannelView?.updateMetadata(index, patch);
            }
        },
        onBeforeChannelRenumber(numberMap, capture) {
            if (capture === workspaceChannels) workspaceChannelView?.remapDrafts(numberMap, capture);
            else engineView?.channels.remapDrafts(numberMap, capture);
            if (capture === service) {
                saveExportProfile(); boundExportSourceId = null;
                for (const settings of Object.values(exportProfiles)) for (const profile of Object.values(settings.formats))
                    if (profile.channelIndices !== null) profile.channelIndices = profile.channelIndices
                        .filter(index => numberMap.has(index + 1)).map(index => numberMap.get(index + 1) - 1);
            }
            if (tools?.selectedChannels && widgets.active?.capture === capture) tools.selectedChannels = new Set([...tools.selectedChannels]
                .filter(index => numberMap.has(index + 1)).map(index => numberMap.get(index + 1) - 1));
        },
        onActivate() {
            if (switchingPage) return;
            tools?.syncSources();
            updateWidgetExportSelection();
            syncWidgetExportAvailability();
        }
    });
    engineView = new S.DataEngineView({ document, engine: dataEngine, controller: widgets, onChange: saveSoon,
        getPendingSourceSettings: pendingSourceSettings, checkDraftNames: checkDraftMappingNames,
        onTabChange: tab => connectionView.handleTab(tab),
        onSettingsAction: validateOnly => { void applySourceSettings(validateOnly); },
        getSourceName: () => allConnections().find(source => source.capture.dataEngine === engineView.engine)?.settings.name,
        onProtocolOpen() {
            const opener = el('engine-protocol-edit');
            if (!connectionView.enginePage) {
                const source = allConnections().find(source => source.capture.dataEngine === engineView.engine) ?? primarySource;
                connectionView.showEngine(source, () => engineView.editor.close());
            }
            connectionView.showProtocol(opener, () => engineView.editor.close());
        },
        onProtocolClose: () => connectionView.returnFromProtocol(),
        onSampleProgress: progress => setTaskProgress('protocol-samples',
            progress && '协议样例 · ' + progress.label, progress?.fraction, progress?.counter),
        async onSaveProtocolDraft() {
            if (!await saveNow()) throw new Error('未能写入配置存储');
        },
        getProtocolReferences(id) {
            const references = [], visit = nodes => {
                for (const node of nodes) {
                    if (node.mode === 'protocol' && node.protocol?.protocolId === id) references.push({ kind: 'command', id: node.id, label: `一键发送 · ${node.name}` });
                    if (node.children) visit(node.children);
                }
            };
            visit(commandLibrary.nodes);
            if (el('send-mode').value === 'protocol' && regularProtocolView.getDraft().protocolId === id)
                references.push({ kind: 'regular-send', id: 'regular', label: '常规发送 · 协议消息' });
            return references;
        },
        async onApply(engine) {
            const source = allConnections().find(source => source.capture === engine.service);
            await source?.adapter.refreshArrayFormat?.();
            if (workspaceChannels.mappings.length) { workspaceChannels.clear(); scheduleWorkspaceReplay(); }
            tools?.invalidate(); rates.clear(); syncExportSources();
            if (engine === sendingEngine()) { regularProtocolView.refresh(); commandView.render(); }
        } });
    workspaceChannelView = new S.EngineChannelView({ document, root: el('workspace-channel-panel'), controller: widgets,
        capture: workspaceChannels, onChange: saveSoon });
    function projectsNavigationTime(id) {
        const source = id === 'primary' ? primarySource : connectionSources.get(id);
        const applied = workspaceChannels.appliedTimebases[id]?.mode;
        const configured = workspaceChannels.mappings.some(entry => entry.sourceId === id) && workspaceChannels.timebases[id]?.mode;
        return Boolean(applied && applied !== 'receive' || configured && configured !== 'receive' ||
            workspaceChannels.cursors.get(id)?.timebaseChanged || source && workspaceChannels.hasRetainedClockChanges(source));
    }
    function resolveAlignedIndex({ target, origin, timestamp, byteOffset, originIndex }) {
        const sourceId = widget => widget?.settings.connectionSource ?? 'primary';
        const from = sourceId(origin), to = sourceId(target), shared = workspaceChannels.numericSource.frames;
        const merged = from === 'workspace' || to === 'workspace';
        const projectFrom = projectsNavigationTime(from), projectTo = projectsNavigationTime(to);
        if (!projectFrom && !projectTo && !merged) return undefined;
        const originalFrames = origin?.source.frames;
        const sourceOffset = Number.isFinite(byteOffset) ? byteOffset : originalFrames?.rawByteOffsetAt?.(originIndex);
        const time = from === 'workspace' ? timestamp : projectFrom ? shared.locateOrigin(from, sourceOffset, true)?.origin.alignedTime
            : workspaceChannels.plotTime(timestamp) + (connectionSources.get(from)?.settings.timeOffsetMs ?? 0);
        const targetFrames = target?.source.frames;
        if (!targetFrames?.length || !Number.isFinite(time)) return -1;
        if (projectTo) {
            const match = shared.locateOrigin(to, time);
            if (!match) return -1;
            const offset = match.origin.byteOffset;
            const index = S.FrameNavigation.frameIndexAtByteOffset(targetFrames, offset);
            const frame = targetFrames.frameAt(index, { copyBytes: false });
            return frame && frame.byteOffset <= offset && offset < frame.endByte ? index : -1;
        }
        const targetTime = to === 'workspace' ? time : workspaceChannels.receiveTime(time - (connectionSources.get(to)?.settings.timeOffsetMs ?? 0));
        if (targetTime < targetFrames.timestampAt(0) || targetTime > targetFrames.timestampAt(targetFrames.length - 1)) return -1;
        return targetFrames.nearestTimestampIndex(targetTime);
    }
    function prepareWorkspaceNavigation(widget, channels) {
        const searchChannels = widget.capture !== workspaceChannels || channels == null ? [] : channels === -1
            ? workspaceChannels.mappings.map((_, index) => index) : channels;
        const navigationSources = new Set();
        // A jump is applied to all charts. Standalone charts need a synchronized
        // history only if their clock differs from the ordinary receive clock.
        const mapped = new Set(workspaceChannels.mappings.map(entry => entry.sourceId));
        for (const { settings } of widgets.widgets.values()) {
            const id = settings.connectionSource ?? 'primary';
            if (mapped.has(id) && projectsNavigationTime(id)) navigationSources.add(id);
        }
        return prepareWorkspaceHistory(navigationSources, searchChannels);
    }
    function prepareWorkspaceHistory(sources, channels) {
        const required = workspaceChannels.requiredColumns(widgets.widgets.values(),
            [...historySources, ...sources], [...historyChannels, ...channels]);
        if (!expandsWorkspaceScope(required, workspaceScope)) return null;
        for (const id of sources) historySources.add(id);
        for (const channel of channels) historyChannels.add(channel);
        if (!alignmentReplay) restartAlignmentReplay(undefined, true);
        if (!historyScopeWaiter) {
            let resolve;
            const promise = new Promise(done => { resolve = done; });
            historyScopeWaiter = { resolve, promise };
        }
        scheduleWorkspaceScopeCheck();
        return historyScopeWaiter.promise;
    }
    tools = new S.WorkspaceTools({ document, service, getWidgets: () => widgets.widgets, getAlignedIndex: resolveAlignedIndex,
        toCaptureTime: time => workspaceChannels.plotTime(time), toWallTime: time => workspaceChannels.receiveTime(time),
        getActiveWidget: () => widgets.active,
        prepareNavigation: prepareWorkspaceNavigation,
        canNavigate: () => !pauseDrain,
        getChannelNames: () => widgets.active?.capture.dataEngine.globals.channelNames ?? globals.channelNames,
        getTimeOffset: widget => connectionSources.get(widget?.settings.connectionSource)?.settings.timeOffsetMs ?? 0,
        onSearchProgress: progress => setTaskProgress('search', progress && '搜索中 · ' + progress.title, progress?.fraction,
            progress ? itemsProcessed(progress.done, progress.total, '条') : ''),
        onTimeProgress: progress => setTaskProgress('time-jump', progress && '正在定位时间',
            progress ? progress.done / progress.total : null,
            progress ? itemsProcessed(progress.done, progress.total, '条') : ''),
        onStateChange(_state, { followsActive }) {
            if (disposed || restoring || switchingPage || storageBlocked) return;
            // Selecting a widget is view state. Include it in the next config save or flush.
            if (followsActive) selectionPendingSave = true;
            else saveSoon();
        } });
    exportView = new S.ExportSettingsView(document, { onChange: exportSettingsChanged });
    const widgetExportView = new S.ExportSettingsView(document, { widget: true, onChange(key) {
        saveWidgetExportProfile();
        if (key === 'format') {
            widgetExport.format = el('widget-export-format').value;
            restoreWidgetExportProfile();
        }
        syncExportAvailability(); saveSoon();
    } });

    function exportSources() {
        const items = orderedConnections().map(({ settings, capture }) => {
            const id = settings.id === 'primary' ? 'base' : settings.id;
            return { id, title: settings.name + ' · 原始记录', source: capture.baseSource, capture, aliases: [id], associated: [] };
        });
        for (const page of pageState.pages) {
            const records = page.id === pageState.activePageId ? widgets.widgets.values() :
                page.widgets.map(widget => inactiveByteRecords.get(widget.id)).filter(Boolean);
            for (const { id, title, source, capture } of records) {
                if (source.kind !== 'raw') continue;
                const label = pageState.version === 4 ? page.name + ' / ' + title : title;
                let item = items.find(entry => entry.source === source);
                if (!item) {
                    item = { id, title: '指定字节流的记录 · ' + label, source, aliases: [], associated: [], capture };
                    items.push(item);
                }
                item.aliases.push(id); item.associated.push(label);
            }
        }
        return items;
    }
    function rawExportCapture() { return exportRecordSource?.capture ?? service; }
    function rawExportSource() {
        if (el('export-direction').value === 'tx') return rawExportCapture().baseSource;
        return exportRecordSource?.source ?? null;
    }
    function saveExportProfile() {
        if (!exportView || bindingExport || !boundExportSourceId) return;
        Object.assign(exportProfiles[boundExportSourceId].formats[boundExportFormat], exportView.readProfile());
    }
    function saveWidgetExportProfile() {
        Object.assign(widgetExport.formats[widgetExport.format], widgetExportView.readProfile());
    }
    function restoreWidgetExportProfile() {
        el('widget-export-format').value = widgetExport.format;
        widgetExportView.applyProfile(widgetExport.formats[widgetExport.format]);
    }
    function exportSettingsChanged(key) {
        if (bindingExport || exporting) return;
        saveExportProfile();
        if (key === 'format') { exportFormat = el('export-format').value; boundExportSourceId = null; syncExportSources(); }
        else syncExportAvailability();
        saveSoon();
    }
    function syncExportSources() {
        if (!exportView || !widgets) return;
        saveExportProfile();
        bindingExport = true;
        try {
            const items = exportSources();
            const selected = items.find(item => item.aliases.includes(exportRecordSourceId)) ??
                items.find(item => item.source === exportRecordSource?.source);
            if (selected && selected.id !== exportRecordSourceId) {
                if (exportProfiles[exportRecordSourceId]) exportProfiles[selected.id] = exportProfiles[exportRecordSourceId];
                exportRecordSourceId = selected.id;
            }
            exportRecordSource = selected ?? null;
            const option = item => {
                const node = document.createElement('option'); node.value = item.id; node.textContent = item.title; return node;
            };
            el('export-source').replaceChildren(...items.map(option));
            el('export-source').value = selected?.id ?? '';
            boundExportSourceId = selected?.id ?? (Object.hasOwn(exportProfiles, exportRecordSourceId) ? exportRecordSourceId : 'base');
            boundExportFormat = exportFormat;
            exportProfiles[boundExportSourceId] ??= S.WidgetConfig.normalizeBufferExportSettings(null);
            const settings = exportProfiles[boundExportSourceId];
            settings.format = exportFormat; el('export-format').value = exportFormat;
            exportView.applyProfile(settings.formats[exportFormat]);
            updateWidgetExportSelection();
            syncExportAvailability();
        } finally { bindingExport = false; }
    }
    function updateWidgetExportSelection() {
        const active = widgets?.active, engine = active?.capture.dataEngine;
        widgetExportSelection = S.widgetExportSelection(active, engine?.globals.channelNames, engine?.mode);
    }
    function widgetSelectionForFormat(format, refresh = false) {
        const widget = widgets.active;
        if (format === 'svg') {
            return typeof widget?.view?.exportSvg === 'function' ? { widget } : null;
        }
        if (format === 'wavelet-csv' || format === 'spectrogram-csv')
            return widget?.type === 'wavelet' && (format === 'spectrogram-csv') === widget.view.showingStft ? { widget } : null;
        if (format !== 'text') {
            if (!refresh) return widgetExportSelection;
            const engine = widget?.capture.dataEngine;
            return S.widgetExportSelection(widget, engine?.globals.channelNames, engine?.mode);
        }
        return widget?.type === 'byte' && widget.settings.captureMode === 'text' && widget.source.kind === 'raw'
            ? { widget, source: widget.source, encoding: widget.settings.textEncoding } : null;
    }
    function widgetExportIssue(format, selected) {
        if (format === 'svg') return selected ? '' : '请选择可导出 SVG 的绘图控件。';
        if (format === 'wavelet-csv') return selected ? '' : '请选择小波模式并暂停捕获。';
        if (format === 'spectrogram-csv') return selected ? '' : '请切换到频谱图或相谱图。';
        if (!selected) return format === 'text' ? '请选择显示「文本」的字节流控件。'
            : '请选择有解析数据的绘图、位姿或显示「数据引擎」的字节流控件。';
        if (selected.widget.capture === workspaceChannels && (format === 'binary' || format === 'hex-text'))
            return '请在左侧「导出数据」中按通讯来源导出原始字节。此处可导出全局通道的 TXT 或 CSV。';
        if (pauseDrain && selected.widget.capture === workspaceChannels) return '正在整理暂停前的数据。';
        if (selected.source.rebuilding || selected.source.frames.rebuilding) return '当前控件正在重建历史。';
        if (!selected.source.frames.length) return '当前控件没有可导出的记录。';
        if ((format === 'csv' || format === 'engine-text' || selected.source.frames.provenanceAt) &&
            selected.source.kind === 'numeric' && !selected.channelIndices.length)
            return '请在当前控件中选择至少一个可导出的通道。';
        return '';
    }
    function exportTimeRange(buffers) {
        const times = buffers.filter(buffer => buffer.length).flatMap(buffer =>
            [buffer.timestampAt(0), buffer.timestampAt(buffer.length - 1)]).filter(Number.isFinite);
        const format = value => {
            const date = new Date(value), pad = (n, width = 2) => String(n).padStart(width, '0');
            return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
                pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) + '.' + pad(date.getMilliseconds(), 3);
        };
        return times.length ? '时间范围：' + format(Math.min(...times)) + ' ～ ' + format(Math.max(...times)) : '';
    }
    function syncExportAvailability() {
        if (!exportView || !widgets || disposed) return;
        const source = rawExportSource(), direction = el('export-direction').value, tx = rawExportCapture().txFrames;
        const rxCount = direction !== 'tx' ? source?.frames.length ?? 0 : 0, txCount = direction !== 'rx' ? tx.length : 0;
        const rawIssue = !source ? '请重新选择记录范围。' : direction !== 'tx' && source.rebuilding ? '所选来源正在准备历史。'
            : !rxCount && !txCount ? '所选缓冲区没有可导出的记录。' : '';
        exportView.sync({ busy: exporting, available: !rawIssue });
        el('export-source').disabled = exporting;
        el('wrap-export-source').hidden = direction === 'tx' && !connectionSources.size;
        const buffers = source ? [direction !== 'tx' && source.frames, direction !== 'rx' && tx].filter(Boolean) : [];
        const byteCount = buffers.reduce((sum, buffer) => sum + buffer.retainedByteLength, 0);
        el('export-range-summary').textContent = source ? 'RX ' + rxCount + '，TX ' + txCount + ' 帧，原始字节 ' + byteCount.toLocaleString() + ' B。\n' +
            exportTimeRange(buffers) : '';
        const associated = exportRecordSource?.associated ?? [];
        el('export-scope-hint').textContent = direction === 'tx' ? '导出成功发送的 TX 记录。'
            : '导出保留的原始记录，包含未成功解析的字节。' +
                (associated.length ? ' 关联控件（共用缓冲区）：' + associated.join('、') + '。' : '');
        status('export-source-status', rawIssue);
        syncWidgetExportAvailability();
    }
    function syncWidgetExportAvailability() {
        if (!exportView || !widgets || disposed) return;
        const format = widgetExport.format, selected = widgetSelectionForFormat(format), issue = widgetExportIssue(format, selected);
        widgetExportView.sync({ busy: exporting, available: !issue, syncAvailable: Boolean(selected?.source?.frames.provenanceAt) });
        const title = widgets.active?.title;
        el('widget-export-scope-hint').textContent = title ? '当前控件：' + title : '';
        const hint = format === 'binary' || format === 'hex-text' ? '导出成功解析的原始帧。'
            : format === 'text' ? '按控件的字符集和记录边界导出。' : '导出该控件采用的通道或字段。';
        el('widget-export-range-summary').textContent = !selected ? '' : format === 'svg'
            ? '保存点击导出时的图形、刻度和坐标范围。'
            : format === 'wavelet-csv' ? '导出时间、频率、幅度及系数状态。实值小波附带有符号系数，复小波附带相位。缺失系数留空。'
            : format === 'spectrogram-csv' ? '导出当前视口的 STFT 时间、频率、幅度及有效状态。相谱图按当前相位参考和数值单位导出。'
            : hint + '\n' + exportTimeRange([selected.source.frames]);
        status('widget-export-source-status', issue);
    }
    listen(el('export-source'), 'change', () => {
        if (exporting) return;
        saveExportProfile();
        exportRecordSourceId = el('export-source').value || null; exportRecordSource = null;
        boundExportSourceId = null;
        syncExportSources(); saveSoon();
    });

    function download(parts, filename, type) {
        const blob = new Blob(parts, { type }), anchor = document.createElement('a');
        anchor.href = URL.createObjectURL(blob); anchor.download = filename; anchor.click(); URL.revokeObjectURL(anchor.href);
    }
    async function writeExport(view, options, buffers, check, makeChunks, metadataSize = 0) {
        const csv = ['csv', 'wavelet-csv', 'spectrogram-csv'].includes(options.format), binary = options.format === 'binary';
        const text = options.format === 'text' || options.format === 'engine-text';
        const svg = options.format === 'svg';
        const extension = svg ? 'svg' : csv ? 'csv' : binary ? 'bin' : text ? 'txt' : 'hex';
        const filename = 'Scientific_Plot_Export_' + Date.now() + '.' + extension;
        const large = buffers.reduce((sum, buffer) => sum + buffer.length, 0) > 50000 ||
            buffers.reduce((sum, buffer) => sum + buffer.retainedByteLength, metadataSize) > 32 * 1024 * 1024;
        const statusId = view.prefix + '-source-status';
        exporting = true; syncExportAvailability();
        const key = 'export';
        let writable, failure = '', writtenBytes = 0, processed = 0, total = 0;
        const updateProgress = (label = '正在导出数据') => setTaskProgress(key, label, total ? processed / total : null,
            [total ? itemsProcessed(processed, total, '条') : '', writtenBytes ? '已输出 ' + bytesLabel(writtenBytes) : '']
                .filter(Boolean).join(' · '));
        const onProgress = (done, count) => { processed = done; total = count; updateProgress(); };
        updateProgress('正在准备导出');
        try {
            if (large) {
                if (typeof window.showSaveFilePicker !== 'function') throw new Error('大容量导出需要支持文件系统保存的 Chrome 或 Edge');
                updateProgress('等待选择导出位置');
                const handle = await window.showSaveFilePicker({ suggestedName: filename }); check();
                updateProgress('正在准备导出');
                writable = await handle.createWritable(); check();
            }
            const encoder = binary ? null : await S.createExportTextEncoder(text ? options.outputEncoding : 'utf-8');
            check();
            const parts = [];
            const writeBytes = async bytes => {
                check();
                if (writable) { await writable.write(bytes); check(); } else parts.push(bytes);
                writtenBytes += bytes.length;
            };
            if (csv) await writeBytes(encoder.encode('\uFEFF'));
            let written = false, work = 0, nextYield = performance.now() + 12;
            const yieldExport = async () => {
                updateProgress();
                await new Promise(resolve => setTimeout(resolve, 0)); check();
                work = 0; nextYield = performance.now() + 12;
            };
            for await (const chunk of makeChunks(onProgress)) {
                if (typeof chunk !== 'string') {
                    if (chunk.length) { written = true; await writeBytes(chunk); work += chunk.length; }
                } else for (let start = 0; start < chunk.length;) {
                    let end = Math.min(chunk.length, start + 16384);
                    if (end < chunk.length && (chunk.charCodeAt(end - 1) >= 0xd800 && chunk.charCodeAt(end - 1) <= 0xdbff ||
                        /[\u0304\u030c]/.test(chunk[end]) && /[\u00ca\u00ea]/.test(chunk[end - 1]))) end++;
                    const bytes = encoder.encode(chunk.slice(start, end));
                    written = true; await writeBytes(bytes); work += bytes.length; start = end;
                    if (work >= 262144 || performance.now() >= nextYield) await yieldExport();
                }
                if (work >= 262144 || performance.now() >= nextYield) await yieldExport();
            }
            if (!written) throw new Error('暂无符合条件的记录');
            check();
            if (writable) {
                updateProgress('正在完成文件保存');
                await writable.close(); writable = null;
            }
            else download(parts, filename, svg ? 'image/svg+xml;charset=utf-8' : binary ? 'application/octet-stream' : csv ? 'text/csv;charset=utf-8' :
                'text/plain;charset=' + (text ? options.outputEncoding : 'utf-8'));
            return true;
        } catch (error) {
            if (writable) try { await writable.abort(); } catch { /* Preserve the original failure. */ }
            if (error.name !== 'AbortError') failure = '导出失败：' + error.message;
            return false;
        } finally {
            setTaskProgress(key); exporting = false; syncExportSources();
            if (failure) status(statusId, failure);
        }
    }
    function exportCheck(buffers, valid, capture = service) {
        const epoch = capture.epoch, orders = buffers.map(buffer => buffer.orderAt(0));
        return () => {
            if (disposed || capture.disposed || capture.epoch !== epoch || !valid() ||
                buffers.some((buffer, index) => buffer.orderAt(0) !== orders[index]))
                throw new Error('导出期间来源或保留窗口已变化，请重新导出');
        };
    }
    async function exportData() {
        if (exporting || disposed) return false;
        const options = exportView.read(), capture = rawExportCapture(), source = rawExportSource(), tx = capture.txFrames;
        if (!source || options.direction !== 'tx' && source.rebuilding) return false;
        const sources = [options.direction !== 'tx' && source.frames, options.direction !== 'rx' && tx].filter(Boolean);
        if (!sources.some(buffer => buffer.length)) return false;
        const generation = source.generation;
        const check = exportCheck(sources, () => exportFormat === options.format && rawExportCapture() === capture && (options.direction === 'tx' ||
            rawExportSource() === source && source.generation === generation && capture.sources.has(source)), capture);
        const pool = service.workerPool;
        const backendBinary = options.format === 'binary' && python?.session && python.supportsAnalysis({ kind: 'binary-export' });
        const parallel = options.format === 'hex-text' && (pool.backend?.session &&
            pool.backend.supportsAnalysis({ kind: 'hex-export' }) || pool.available &&
            sources.reduce((total, frames) => total + frames.retainedByteLength, 0) >= 262144);
        return writeExport(exportView, options, sources, check, onProgress => {
            const settings = { ...options, onProgress, check };
            if (backendBinary) return S.captureBinaryChunksInBackend(source.frames, tx, python, settings);
            if (parallel) return S.captureHexChunksInWorkers(source.frames, tx, pool, settings);
            return S.captureExportChunks(source.frames, tx, settings);
        });
    }
    async function exportWidgetData() {
        if (exporting || disposed) return false;
        const options = widgetExportView.read(), format = options.format;
        const active = widgets.active, engine = active?.capture.dataEngine;
        let selected = widgetSelectionForFormat(format, true);
        if ((format === 'csv' || format === 'engine-text') && active?.capture === workspaceChannels && selected?.channelIndices?.length) {
            const preparation = prepareWorkspaceHistory([], selected.channelIndices);
            if (preparation) {
                if (!await preparation || active !== widgets.active || exporting || disposed) return false;
                selected = widgetSelectionForFormat(format, true);
            }
        }
        if (widgetExportIssue(format, selected)) return false;
        if (format === 'svg') {
            let svg;
            try { svg = active.view.exportSvg(active.title, { displayedOnly: Boolean(python?.session) }); }
            catch (error) { status('widget-export-source-status', '导出失败：' + error.message); return false; }
            // The image is immutable before the first await, even if live acquisition wraps the source buffer.
            return writeExport(widgetExportView, options, [], () => {
                if (disposed) throw new Error('当前工作区已关闭');
            }, () => [svg], svg.length * 2);
        }
        if (format === 'spectrogram-csv') {
            const { view } = active;
            // A completed STFT update may arrive before the scheduled paint.
            if (view.heatmap.snapshot !== view.waveletDrawSnapshot) {
                view.renderNow(false, true);
                view.invalidateData(false);
            }
            const snapshot = view.waveletDrawSnapshot;
            if (snapshot?.result.engine !== 'stft' || view.heatmap.snapshot !== snapshot ||
                !S.WaveletPlot.hasWaveletCoefficients(snapshot.result)) {
                status('widget-export-source-status', '当前没有可导出的 STFT 系数。');
                return false;
            }
            const bounds = view.range.slice(), unit = view.settings.phaseUnit;
            return writeExport(widgetExportView, options, [], () => {
                if (disposed) throw new Error('当前工作区已关闭');
            }, onProgress => S.SpectrogramPlot.spectrogramCsv(snapshot, bounds, unit, onProgress), snapshot.result.magnitude.length * 64);
        }
        if (format === 'wavelet-csv') {
            const view = active.view;
            const snapshot = view.wavelet.displaySnapshot(view.zoom?.x ? view.range.slice(0, 2) : null);
            if (view.wavelet.request || view.wavelet.backfilling || !S.WaveletPlot.hasWaveletCoefficients(snapshot?.result)) {
                status('widget-export-source-status', '当前没有可导出的小波系数。');
                return false;
            }
            return writeExport(widgetExportView, options, [], () => {
                if (disposed) throw new Error('当前工作区已关闭');
            }, async function* (onProgress) {
                const current = await view.wavelet.snapshotForExport(snapshot);
                if (python?.session && python.supportsAnalysis({ kind: 'wavelet-csv-export' }))
                    yield* S.WaveletPlot.waveletCsvInBackend(current, python, onProgress);
                else yield* S.WaveletPlot.waveletCsv(current, onProgress);
            }, snapshot.result.magnitude.length * 64);
        }
        const { widget, source, channels, channelIndices, fieldPaths } = selected, { frames } = source;
        const wire = format === 'binary' || format === 'hex-text';
        const protocolSource = wire && source.kind === 'numeric' && engine.mode === 'Self_Defined_Frame'
            ? engine.recordsSource : null;
        const buffers = protocolSource ? [frames, protocolSource.frames] : [frames];
        const generation = source.generation, frameGeneration = frames.generation, protocolGeneration = protocolSource?.generation;
        const check = exportCheck(buffers, () => widgets.widgets.get(widget.id) === widget && widget.source === source &&
            source.generation === generation && frames.generation === frameGeneration &&
            (!protocolSource || engine.recordsSource === protocolSource && protocolSource.generation === protocolGeneration), widget.capture);
        const makeChunks = onProgress => {
            const settings = { ...options, check, onProgress, fieldPaths, channelIndices, successfulOnly: true };
            const supported = kind => python?.session && python.supportsAnalysis({ kind });
            if (wire) {
                if (supported(format === 'binary' ? 'binary-export' : 'hex-export'))
                    return S.parsedByteChunksInBackend(selected, protocolSource, python, settings);
                return S.parsedByteChunks(selected, protocolSource, settings);
            }
            if (format === 'text') {
                const textSettings = { ...settings, encoding: selected.encoding };
                if (python?.session && python.supportsAnalysis({ kind: 'text-export', encoding: textSettings.encoding }))
                    return S.captureTextChunksInBackend(frames, widget.capture.txFrames, python, textSettings);
                return S.captureExportChunks(frames, widget.capture.txFrames, textSettings);
            }
            if (source.kind === 'protocol' && supported(format === 'engine-text' ? 'protocol-text-export' : 'protocol-csv-export'))
                return S.structuredProtocolChunksInBackend(frames, engine.compiled.schema, python, { ...settings, format });
            if (format === 'engine-text') {
                if (source.kind === 'numeric' && supported('numeric-text-export'))
                    return S.parsedNumericTextChunksInBackend(selected, python, settings);
                return S.parsedTextChunks(selected, settings);
            }
            if (source.kind === 'protocol') return S.structuredCsvChunksAsync(frames, source.decodeRecord, settings);
            if (typeof frames.provenanceAt === 'function') {
                if (supported('synchronized-csv-export')) return S.synchronizedCsvChunksInBackend(frames, channels, python, settings);
                return S.synchronizedCsvChunks(frames, channels, settings);
            }
            const pool = service.workerPool;
            if (engine?.numericInputKind === 'probe' && source === engine.pcmSource && frames === source.frames)
                settings.probeSource = (allConnections().find(connection => connection.capture === widget.capture)?.settings.name ??
                    widget.settings.connectionSource) || '调试探针';
            if (pool.backend?.session && pool.backend.supportsAnalysis({ kind: 'csv-export' }) ||
                pool.available && frames.length * (channelIndices?.length ?? 0) >= 32768)
                return S.frameCsvChunksInWorkers(frames, channels, service.workerPool, settings);
            return S.frameCsvChunks(frames, channels, 1024, settings);
        };
        return writeExport(widgetExportView, options, buffers, check, makeChunks, !wire ? frames.length * (channelIndices?.length ?? 0) * 16 : 0);
    }
    listen(el('btn-export'), 'click', () => { void exportData(); });
    listen(el('btn-widget-export'), 'click', () => { void exportWidgetData(); });
    function syncConnection() {
        const sources = allConnections(), reconnecting = sources.filter(source => source.reconnecting).length;
        const connected = sources.filter(source => source.connected && !source.reconnecting).length;
        el('connection-indicator').classList.toggle('connected', connected > 0);
        const canConnect = source => python.state === 'bound' ||
            python.state === 'browser' && browserTransportSupported(source.settings);
        el('btn-connect').disabled = connectionBusy || !sources.some(source => !source.connected && canConnect(source));
        el('serial-disconnect-all').disabled = connectionBusy || connected + reconnecting === 0;
        el('serial-source-add').disabled = connectionBusy;
        for (const source of sources) {
            const { id, mode } = source.settings;
            source.controlsLocked = connectionBusy;
            source.connectionUnavailable = !canConnect(source);
            source.v3Transport = source.adapter instanceof S.PythonSource ? '本地后端' :
                canConnect(source) ? '浏览器' : '需要本地后端';
            source.hasBinding = source.adapter instanceof S.PythonSource ? Boolean(source.settings.pythonSerialPath) :
                isSerialConnectionMode(mode) && (portBindings.ports.has(id) || portBindings.hints.has(id));
            source.needsConfirmation = !(source.adapter instanceof S.PythonSource) &&
                isSerialConnectionMode(mode) && !portBindings.ports.has(id) && portBindings.hints.get(id)?.ambiguous;
            connectionView.refresh(source);
        }
        const serialOffline = sources.filter(source => !source.connected && isSerialConnectionMode(source.settings.mode));
        const needsBinding = serialOffline.some(source => !source.hasBinding || source.needsConfirmation || source.bindingMessage.includes('重新确认'));
        const failed = sources.find(source => !source.connected && source.error);
        const offline = serialOffline.some(source => source.bindingMessage.includes('不在线'));
        const detail = connectionBusy ? ' · 正在处理…'
            : failed ? ' · ' + failed.settings.name + '：' + failed.error
            : needsBinding ? ' · 请在配置中绑定端口' : offline ? ' · 请在配置中查看端口状态' : '';
        status('connection-status', '已连接 ' + connected + ' / ' + sources.length +
            (reconnecting ? ' · ' + reconnecting + ' 路正在自动重连' : '') + detail);
        connectionView.syncDialog();
        renderPythonControls();
        renderSendConnections();
    }
    function browserTransportSupported(settings) {
        return isSerialConnectionMode(settings.mode) || settings.mode === 'microphone' && settings.audioKind !== 'output';
    }
    function renderPythonControls() {
        if (!python) return;
        const online = python.state === 'bound', browser = python.state === 'browser';
        const session = el('backend-session'), action = el('backend-session-action');
        session.hidden = false;
        session.dataset.state = python.state;
        action.disabled = pythonSessionBusy || browser && connectionBusy;
        const actionLabel = browser ? '登录' : '退出';
        if (action.textContent !== actionLabel) action.textContent = actionLabel;
        action.title = python.state === 'offline' ? '后端已掉线。可退出并切到 Web 采集。' : '';
        if (browser) action.setAttribute('aria-haspopup', 'dialog');
        else action.removeAttribute('aria-haspopup');
        status('backend-session-status', browser ? 'Web 试用版' : online ? '已绑定后端' : '后端已掉线');
        el('python-backend-status').hidden = !connectionView.selectedSource;
        const banner = online ? '通讯由 本地后端处理。' :
            browser ? 'Web 试用版支持原生串口和麦克风输入。TCP、UDP、设备输出和调试探针需登录后端。' :
                '后端已掉线。恢复后端连接，或从标题行退出后使用 Web 采集。';
        status('python-backend-status', banner);
        for (const option of el('conn-type').options)
            option.disabled = !online && !browserTransportSupported({ mode: option.value });
        const source = connectionView.selectedSource, kind = el('audio-kind');
        el('audio-kind-wrap').hidden = source?.settings.mode !== 'microphone';
        kind.value = source?.settings.audioKind ?? 'input';
        kind.disabled = !source || source.connected || source.pending || connectionBusy;
        for (const option of kind.options) if (option.value === 'output') option.disabled = !online;
        if (source?.settings.mode === 'microphone' && !online && (python.state === 'offline' || kind.value === 'output'))
            el('microphone-device').disabled = el('microphone-devices-refresh').disabled = true;
        probeView.sync();
    }
    async function probePythonBackend({ startup = false } = {}) {
        const { protocol, hostname } = globalThis.location;
        if (disposed || python.state === 'bound' || protocol !== 'http:' ||
            !['127.0.0.1', '[::1]', 'localhost'].includes(hostname)) return;
        try {
            const response = await fetch('/api/v3/health', { cache: 'no-store', signal: AbortSignal.timeout(1800) });
            const health = response.ok ? await response.json() : null;
            pythonAvailable = health?.protocol === 3;
            if (!disposed && !pythonSessionBusy && pythonAvailable && python.state === 'offline' && !python.socket) {
                let expired = startup && typeof health.instance === 'string' && health.instance !== python.instance;
                if (health.instance === python.instance) {
                    try { await python.bind(globalThis.location.origin); }
                    catch (error) { expired = startup && error.code === 'access-code'; }
                }
                if (expired && !disposed && python.state === 'offline') {
                    Object.assign(python, { session: null, instance: null, clearedAt: undefined });
                    python.setState('browser');
                }
            }
        } catch { pythonAvailable = false; }
        if (!disposed) renderPythonControls();
    }
    function rememberPythonSession() {
        try {
            if (python.session) globalThis.sessionStorage?.setItem(pythonSessionKey,
                JSON.stringify({ session: python.session, instance: python.instance, clearedAt: python.clearedAt }));
            else globalThis.sessionStorage?.removeItem(pythonSessionKey);
        } catch { /* The workspace also works without browser session storage. */ }
    }
    function configureBackendHistory() {
        if (python?.state !== 'bound' || python.replaying) return;
        void python.configureCaptureRetention(Number(globals.captureMemoryMiB) * 1048576, Number(globals.maxPoints)).catch(report);
    }
    function pythonStatusChanged(state, { freshCapture } = {}) {
        if (disposed || !widgets) return;
        if (freshCapture) clearLocalCaptureBuffers();
        rememberPythonSession();
        pythonWavelet.reset();
        service.workerPool.clearFftCache();
        if (state === 'browser' && workspaceSync?.leave?.(workspaceChannels) && workspaceChannels.mappings.length)
            restartAlignmentReplay();
        if (state !== 'offline') {
            for (const source of allConnections()) {
                const needsPython = state === 'bound', old = source.adapter;
                if ((old instanceof S.PythonSource) === needsPython) {
                    if (needsPython) {
                        source.capture.setBackendProjection(python.strictCaptureProjection ? python : null);
                        source.capture.resumeBackendProjections();
                    }
                    continue;
                }
                if (!needsPython) source.capture.setBackendProjection(null);
                if (source.connected) endConnectionStream(source);
                releaseTransport(old);
                source.adapter = createTransport(source.settings.mode, source === primarySource, source.settings.id);
                source.bindingMessage = '';
                watchTransport(source, source.adapter);
            }
        }
        for (const widget of widgets.widgets.values()) {
            widget.view.wavelet?.cancel();
            if (state !== 'offline') {
                widget.responseFrames?.invalidate();
                widget.view._invalidateFft?.();
                widget.view.resetSpectrum?.();
                widget.view.cancelTrajectory?.();
                widget.view.dataKey = null;
                widget.view.trajectoryResultKey = null;
                if (widget.view.histogram) widget.view.histogram.resultKey = null;
            }
            widget.view.invalidateData?.();
        }
        syncConnection();
        if (state === 'bound') configureBackendHistory();
        if (state !== 'offline') scheduleSourceUi();
        if (connectionView.dialog.open) void refreshMicrophones(false);
    }
    function showPythonLogin() {
        const dialog = el('backend-login-dialog');
        if (dialog.open || disposed || python.state !== 'browser') return;
        const input = el('python-access-code'), address = el('backend-login-address');
        el('backend-login-code-group').hidden = input.disabled = !pythonAvailable;
        el('backend-login-address-group').hidden = address.disabled = pythonAvailable;
        input.required = pythonAvailable; address.required = !pythonAvailable;
        el('backend-login-submit').textContent = pythonAvailable ? '登录' : '打开后端页面';
        status('backend-login-hint', pythonAvailable ? '输入启动终端显示的访问码。' :
            '启动 start-v3.bat，然后填入终端显示的本机地址。打开后端页面后可输入访问码。');
        el('backend-login-error').hidden = true;
        dialog.showModal();
        (pythonAvailable ? input : address).focus();
    }
    async function submitPythonLogin(event) {
        event.preventDefault();
        if (pythonSessionBusy || connectionBusy || !el('backend-login-dialog').open) return;
        const input = el('python-access-code'), errorNote = el('backend-login-error');
        const submit = el('backend-login-submit'), cancel = el('backend-login-cancel');
        if (!input.disabled && !input.value.trim()) {
            errorNote.hidden = false;
            status('backend-login-error', '请输入访问码。');
            input.focus();
            return;
        }
        pythonSessionBusy = submit.disabled = cancel.disabled = true;
        errorNote.hidden = true;
        renderPythonControls();
        try {
            if (input.disabled) {
                const address = S.pythonWorkspaceAddress(el('backend-login-address').value.trim());
                if (allConnections().some(source => source.connected) &&
                    !window.confirm('打开后端页面会断开当前的 Web 连接。是否继续？')) return;
                globalThis.location.assign(address.href);
                return;
            }
            const beforeActivate = async () => {
                const sources = allConnections().filter(source => source.connected);
                if (!sources.length) return;
                if (!window.confirm('切换到 本地后端前会断开当前的 Web 连接。是否继续？'))
                    throw new Error('已取消切换采集方式。');
                await changeConnections(sources, false);
                if (sources.some(source => source.connected)) throw new Error('请先断开当前的 Web 连接。');
            };
            const bind = takeover => python.bind(globalThis.location.origin, input.value.trim(), { beforeActivate, takeover });
            try { await bind(false); }
            catch (error) {
                if (error.code !== 'workspace-reserved' ||
                    !window.confirm('服务器仍保留一个已断开的会话。是否关闭其通讯来源并登录？')) throw error;
                await bind(true);
            }
            el('backend-login-dialog').close();
        } catch (error) {
            errorNote.hidden = false;
            status('backend-login-error', error.message);
            if (!input.disabled) { input.value = ''; input.focus(); }
        } finally {
            pythonSessionBusy = submit.disabled = cancel.disabled = false;
            renderPythonControls();
        }
    }
    listen(el('backend-login-form'), 'submit', submitPythonLogin);
    listen(el('backend-login-cancel'), 'click', () => el('backend-login-dialog').close());
    listen(el('backend-login-dialog'), 'cancel', event => { if (pythonSessionBusy) event.preventDefault(); });
    listen(el('backend-login-dialog'), 'close', () => {
        el('python-access-code').value = '';
        el('backend-session-action').focus();
    });
    listen(el('backend-session-action'), 'click', async () => {
        if (!python || pythonSessionBusy) return;
        if (python.state === 'browser') {
            if (startupBackendProbe) await startupBackendProbe;
            if (!connectionBusy) showPythonLogin();
            return;
        }
        if (!window.confirm('退出后会断开 本地后端的通讯来源，并切到 Web 试用版。是否退出？')) return;
        pythonSessionBusy = true;
        renderPythonControls();
        try { await python.fallback(); }
        catch (error) { report(error); }
        finally { pythonSessionBusy = false; renderPythonControls(); }
    });
    async function showPythonSerialBinding(source) {
        const dialog = el('python-serial-dialog'), select = el('python-serial-port');
        pythonBindingSource = source;
        status('python-serial-status', '');
        el('python-serial-use').disabled = true;
        dialog.showModal();
        try {
            const devices = await python.list('serial');
            if (pythonBindingSource !== source || !dialog.open) return;
            select.replaceChildren(...devices.map(device => {
                const option = document.createElement('option'); option.value = device.id;
                option.textContent = device.id + ' · ' + device.name; return option;
            }));
            if (devices.some(device => device.id === source.settings.pythonSerialPath)) select.value = source.settings.pythonSerialPath;
            el('python-serial-use').disabled = !devices.length;
            if (!devices.length) status('python-serial-status', '系统未列出可用串口');
        } catch (error) { status('python-serial-status', error.message); }
    }
    listen(el('python-serial-use'), 'click', () => {
        const source = pythonBindingSource, path = el('python-serial-port').value;
        if (!source || !path || python?.state !== 'bound') return;
        saveConnectionSettings(source, { ...source.settings, pythonSerialPath: path });
        saveSoon(); el('python-serial-dialog').close(); pythonBindingSource = null;
        void changeConnections([source], true);
    });
    function applyGlobalFields() {
        el('max-points').value = globals.maxPoints; el('max-raw-frame-bytes').value = String(globals.maxRawFrameBytes);
        status('engine-raw-limit-status', '');
        el('capture-memory-mib').value = String(globals.captureMemoryMiB);
        el('max-points-label').textContent = '每个来源最大帧数';
        el('capture-visible-only').checked = globals.captureVisibleOnly;
        syncCaptureVisibility();
        updateMemoryStatus();
        widgets.syncGlobals(); syncConnection();
    }
    function applyRawFrameLimit(bytes) {
        globals.maxRawFrameBytes = bytes;
        el('max-raw-frame-bytes').value = String(bytes);
        for (const { capture, adapter } of allConnections()) {
            void (async () => {
                const release = capture.captureBackend && capture.beginHistoryHandoff();
                try {
                    if (release) await capture.waitForBackendProjections();
                    await capture.setMaxRawFrameBytes(bytes);
                    await adapter.refreshArrayFormat?.();
                } finally { release?.(); }
            })().catch(report);
        }
        widgets.syncByteRecordRule();
    }
    for (const event of ['input', 'change']) listen(el('max-raw-frame-bytes'), event, () => {
        status('engine-raw-limit-status', '');
        engineView.status();
    });
    function applyBufferSetting(key, id) {
        const value = key === 'maxPoints' ? el(id).value : Number(el(id).value);
        if (String(globals[key]) === String(value)) return;
        const candidate = getConfig(); candidate.global[key] = value;
        try {
            const validated = S.WidgetConfig.validateWorkspaceConfig(candidate);
            if (key === 'captureMemoryMiB') preflightWorkspaceEngines(validated);
            Object.assign(globals, validated.global);
            if (key === 'maxPoints') {
                service.setCapacity(Number(globals.maxPoints)); workspaceChannels.resize(Number(globals.maxPoints));
                for (const { capture } of connectionSources.values()) capture.setCapacity(Number(globals.maxPoints));
                widgets.setCapacity();
            } else applyCaptureQuotas();
            configureBackendHistory();
            updateMemoryStatus();
            tools.invalidate(); saveSoon(); status('cfg-save-status', '');
        } catch (error) { report(error); }
    }
    const bufferFields = [['maxPoints', 'max-points'], ['captureMemoryMiB', 'capture-memory-mib']];
    for (const [key, id] of bufferFields) S.bindSettingField(el(id), () => applyBufferSetting(key, id), listen);
    let sendConnectionId = initial.send.connectionSource;
    const sendingEngine = () => sendConnectionId === 'primary' ? dataEngine : connectionSources.get(sendConnectionId)?.capture.dataEngine;
    const protocolSession = new S.ProtocolSendSession({ getProtocols: () => sendingEngine()?.config.protocols ?? [],
        getProtocol: id => sendingEngine()?.config.protocols.find(schema => schema.id === id),
        encodeTask: task => python?.session && python.supportsAnalysis(task) ? python.runAnalysis(task) : null });
    const regularProtocolView = new S.ProtocolSendView({ root: el('protocol-send-panel'), session: protocolSession,
        value: initial.send.protocol ?? {}, onChange: saveSoon });
    const commandLibrary = new S.CommandLibrary(initial.send.commands);
    commandLibrary.setProtocolResolver(id => protocolSession.getProtocol(id));
    let commandView = null, sendTab = 'regular';
    function renderSendConnections() {
        const select = el('send-connection-source');
        const items = orderedConnections().filter(source => !numericTransport(source.settings)).map(source => ({
            id: source.settings.id, name: source.settings.name, connected: source.connected,
            unavailable: source.connectionUnavailable
        }));
        if (!items.some(item => item.id === sendConnectionId)) sendConnectionId = items[0]?.id ?? 'primary';
        el('send-connection-target').hidden = items.length < 2;
        select.replaceChildren(...items.map(({ id, name, connected, unavailable }) => {
            const option = document.createElement('option'); option.value = id;
            option.disabled = unavailable;
            option.textContent = name + (unavailable ? '（不可用）' : connected ? '' : '（未连接）');
            return option;
        }));
        select.value = sendConnectionId;
    }
    function getSendEngine() {
        if (disposed) return null;
        const target = sendConnectionId === 'primary' ? primarySource : connectionSources.get(sendConnectionId);
        return target?.connected && !numericTransport(target.settings) ? target.adapter : null;
    }
    function captureForTransport(transport = primarySource.adapter) {
        if (transport === primarySource.adapter || transport === serialAdapter) return service;
        return [...connectionSources.values()].find(source => source.adapter === transport)?.capture;
    }
    function appendTxRecord(capture, bytes, timestamp) {
        const record = capture.appendTx(bytes, timestamp);
        widgets.appendExtra(record, undefined, capture);
        syncExportAvailability();
    }
    listen(el('send-connection-source'), 'change', () => {
        const select = el('send-connection-source'), id = select.value;
        const target = id === 'primary' ? primarySource : connectionSources.get(id);
        if (!target || target.connectionUnavailable) { select.value = sendConnectionId; return; }
        if (id === sendConnectionId) return;
        sendController.stop(); commandRunner.stop();
        sendConnectionId = id;
        regularProtocolView.refresh(); commandView?.render(); saveSoon();
    });
    const commandRunner = new S.CommandRunner({ library: commandLibrary, protocolSession,
        getEngine: getSendEngine,
        send: (bytes, isCurrent) => sendController.sendBytes(bytes, isCurrent),
        beforeStart: () => sendController.stop(),
        onState: state => commandView?.setState(state),
        onError: error => commandView?.showError(error) });
    const sendController = new S.SendController({ protocolSession, getProtocolCommand: () => regularProtocolView.getCommand(), mode: el('send-mode'), input: el('send-input'), fileInput: el('send-file-input'),
        interval: el('send-interval'), intervalUnit: el('send-interval-unit'), button: el('btn-send'), loadButton: el('btn-load-file'),
        getEngine: getSendEngine,
        onStart: () => commandRunner.stop(),
        onSent(bytes, transport) {
            if (transport instanceof S.PythonSource && transport.client.captureArchive) return;
            const capture = captureForTransport(transport);
            if (capture) appendTxRecord(capture, bytes);
        },
        onInputError: report,
        onSendError(error, bytes, transport) {
            const capture = captureForTransport(transport), timestamp = Date.now();
            if (capture) widgets.appendExtra({ kind: 'tx-error', bytes, reason: error.message, order: capture.nextOrder++, timestamp,
                time: S.RawFrameParser.formatTime(timestamp) }, undefined, capture);
            const slot = allConnections().find(source => source.adapter === transport);
            if (slot) { slot.error = error.message; connectionView.refresh(slot); }
            else status('connection-status', error.message);
        }
    });
    commandView = new S.CommandSendView({ protocolSession, library: commandLibrary, runner: commandRunner, tree: el('command-tree'),
        addButton: el('command-add'), groupButton: el('command-add-group'), stopButton: el('command-stop'),
        status: el('command-status'), error: el('command-error'), onChange: saveSoon });
    function setSendTab(tab, save = true) {
        sendTab = tab;
        el('send-panel').hidden = tab !== 'regular'; el('command-panel').hidden = tab !== 'commands';
        for (const name of ['regular', 'commands']) {
            const button = el(`send-tab-${name}`), active = name === tab;
            button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1;
        }
        workspace.refresh();
        for (const id of widgets.widgets.keys()) widgets.resize(id);
        if (save) saveSoon();
    }
    for (const name of ['regular', 'commands']) {
        const button = el(`send-tab-${name}`);
        listen(button, 'click', () => setSendTab(name));
        listen(button, 'keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 'regular' : event.key === 'End' ? 'commands'
                : name === 'regular' ? 'commands' : 'regular';
            setSendTab(next); el(`send-tab-${next}`).focus?.();
        });
    }
    function syncProtocolSend() {
        const protocol = el('send-mode').value === 'protocol';
        el('protocol-send-panel').hidden = !protocol; el('send-input').hidden = protocol; el('btn-load-file').disabled = protocol;
        if (protocol) regularProtocolView.refresh();
    }
    listen(el('send-mode'), 'change', syncProtocolSend);
    for (const id of ['send-mode', 'send-interval', 'send-interval-unit']) S.bindSettingField(el(id), saveSoon, listen);
    watchTransport(primarySource, primarySource.adapter);
    listen(el('serial-disconnect-all'), 'click', () => { void changeConnections(allConnections(), false); });
    listen(el('btn-connect'), 'click', () => { void changeConnections(allConnections(), true); });
    function visibilityElapsed() {
        return Math.max(performance.now() - visibilityStarted.arrival, service.wallNow() - visibilityStarted.timestamp);
    }
    function projectVisibleReceiveTime(time) {
        if (!visibilityPauses.length) return time;
        const section = workspaceChannels.pauseSection(time, visibilityPauses);
        return time - (visibilityPauses[section - 1]?.total ?? 0);
    }
    function syncCaptureVisibility() {
        const hidden = globals.captureVisibleOnly && document.hidden;
        if (visibilityStarted && !visibilityCutoff && visibilityElapsed() >= visibilityGraceMs) {
            // Preserve the original deadline even if Chrome suspended all page tasks.
            visibilityCutoff = {
                timestamp: Math.min(service.wallNow(), visibilityStarted.timestamp + visibilityGraceMs),
                arrival: Math.min(performance.now(), visibilityStarted.arrival + visibilityGraceMs)
            };
            cancelWorkspacePump();
            widgets.setCaptureHidden(true);
            for (const { adapter } of allConnections()) adapter.setCaptureVisible?.(false);
            applyCapturePause(visibilityCutoff);
        }
        if (hidden) {
            if (!visibilityStarted) {
                visibilityStarted = { timestamp: service.wallNow(), arrival: performance.now() };
                for (const { adapter } of allConnections()) adapter.setCaptureGrace?.(visibilityGraceMs);
            }
            if (!visibilityCutoff && visibilityTimer === null) {
                visibilityTimer = setTimeout(() => {
                    visibilityTimer = null;
                    syncCaptureVisibility();
                }, Math.max(0, visibilityGraceMs - visibilityElapsed()));
            }
            return;
        }
        if (!visibilityStarted) return;
        clearTimeout(visibilityTimer);
        visibilityTimer = null;
        visibilityStarted = null;
        if (!visibilityCutoff) {
            for (const { adapter } of allConnections()) adapter.setCaptureGrace?.(null);
            return;
        }
        const end = Math.max(visibilityCutoff.timestamp, service.wallNow());
        visibilityPauses.push({ end, total: (visibilityPauses.at(-1)?.total ?? 0) + end - visibilityCutoff.timestamp });
        visibilityCutoff = null;
        // Only a deliberate resume may release a memory-pressure stop.
        if (service.memory.blockedReason) manuallyPaused = true;
        applyCapturePause(undefined, true);
        for (const { adapter } of allConnections()) {
            adapter.setCaptureVisible?.(!manuallyPaused);
            adapter.setCaptureGrace?.(null);
        }
        widgets.setCaptureHidden(false);
        scheduleSourceUi();
    }
    listen(el('capture-visible-only'), 'change', () => {
        globals.captureVisibleOnly = el('capture-visible-only').checked;
        syncCaptureVisibility();
        saveSoon();
    });
    function setPaused(paused) {
        manuallyPaused = paused;
        for (const { adapter } of allConnections()) adapter.setCaptureVisible?.(!paused && !visibilityCutoff);
        applyCapturePause();
    }
    function applyCapturePause(boundary, automaticResume = false) {
        const paused = manuallyPaused || Boolean(visibilityCutoff);
        if (workspaceChannels.paused === paused && service.paused === paused) return;
        workspaceChannels.setPaused(paused, boundary?.timestamp ?? service.wallNow());
        // Hold the last presented frame while parsers close and alignment catches up.
        if (paused && !visibilityCutoff && workspaceChannels.mappings.length) {
            pauseDrain = { epoch: workspaceChannels.epoch, targets: null };
            widgets.setWorkspacePresentationDeferred(true);
        }
        service.pause(paused, boundary);
        for (const { capture } of connectionSources.values()) {
            if (!automaticResume || paused || !capture.memory.blockedReason) capture.pause(paused, boundary);
        }
        if (pauseDrain && paused) {
            const drain = pauseDrain, inputs = workspaceAlignmentInputs();
            const projected = inputs.map(({ capture }) => capture.waitForBackendProjections()).filter(Boolean);
            const setTargets = () => {
                if (pauseDrain !== drain || !service.paused) return;
                drain.targets = (alignmentReplay?.capture ?? workspaceChannels).alignmentTargets(inputs);
                cancelWorkspacePump();
                void pumpWorkspaceChannels(true);
            };
            if (projected.length) void Promise.all(projected).then(setTargets, error => {
                report(error);
                setTargets();
            });
            else drain.targets = (alignmentReplay?.capture ?? workspaceChannels).alignmentTargets(inputs);
        }
        if (paused) tools.invalidate(); else tools.resetNavigation();
        widgets.setPaused(paused);
        syncExportAvailability();
        if (!paused) {
            resetInactiveCaptureViews();
            historySources.clear();
            historyChannels.clear();
            if (historyScopeWaiter && alignmentReplay?.scoped && !alignmentReplay.visibilityHistory.size) cancelAlignmentReplay();
            else resolveHistoryScope(false);
            finishPauseDrain(); scheduleSourceUi();
        }
        tools.syncPaused();
        if (!visibilityCutoff) for (const widget of widgets.widgets.values()) { widget.view.draw?.(); widget.view.render?.(); }
        if (pauseDrain && paused) {
            cancelWorkspacePump();
            pumpWorkspaceChannels(true);
        }
        el('btn-pause').textContent = paused ? '恢复捕获' : '暂停捕获';
        el('btn-pause').className = paused ? 'btn btn-success' : 'btn btn-secondary';
    }
    listen(el('btn-pause'), 'click', () => setPaused(!service.paused));
    listen(document, 'keydown', event => {
        const key = event.key?.toLowerCase();
        if ((key !== 'p' && key !== 'c') || event.repeat || event.isComposing || event.defaultPrevented ||
            event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.target?.isContentEditable || event.target?.closest?.('input, textarea, select')) return;
        event.preventDefault();
        if (key === 'p') setPaused(!service.paused);
        else el('btn-clear').click();
    });
    function clearLocalCaptureBuffers() {
        replayWorkspace = false;
        service.clear();
        for (const { capture } of connectionSources.values()) capture.clear();
        workspaceChannels.clear();
        historySources.clear();
        historyChannels.clear();
        pendingVisibilityHistory.clear();
        finishPauseDrain();
        workspaceChannels.pauses.length = 0;
        visibilityPauses.length = 0;
        if (workspaceChannels.paused) workspaceChannels.pauseStarted = service.wallNow();
        tools.invalidate(); rates.clear(); draws.clear();
        probeStats.clear();
        probeStatsRequest = null;
        widgets.clearCaptureViews();
        resetInactiveCaptureViews();
        previousStats = { time: performance.now(), rx: 0, tx: 0, epoch: service.epoch };
        cancelAlignmentReplay(); showProgress();
        setTaskProgress('export');
        tools.syncPaused(); updateStats(); syncExportAvailability();
    }
    async function clearCaptureBuffers() {
        const backendOffline = python?.state === 'offline';
        let backendClear;
        if (python?.session) {
            python.clearedAt = service.wallNow();
            rememberPythonSession();
            backendClear = python.clearCaptureHistory();
        }
        clearLocalCaptureBuffers();
        await backendClear;
        return backendOffline ? '已清空本页采集缓冲，后端已掉线' : '已清空采集缓冲';
    }
    listen(el('btn-clear'), 'click', () => { void clearCaptureBuffers().catch(report); });
    function updateMemoryStatus() {
        const state = service.memoryUsage();
        for (const { capture } of connectionSources.values()) {
            const other = capture.memoryUsage();
            state.usedBytes += other.usedBytes; state.evictedFrames += other.evictedFrames;
            state.blockedReason ||= other.blockedReason;
        }
        if (workspaceChannels.mappings.length) state.usedBytes += workspaceChannels.numericSource.frames.estimatedMemoryBytes;
        const used = (state.usedBytes / 1048576).toFixed(1), limit = Number(globals.captureMemoryMiB);
        let message = `采集估算：${used} / ${limit} MiB`;
        if (state.evictedFrames) message += `；已按预算淘汰 ${state.evictedFrames.toLocaleString()} 条来源记录`;
        if (state.blockedReason) message += '；' + state.blockedReason;
        status('capture-memory-status', message);
    }
    function probeSourceForStats(widget) {
        const source = widget.capture === service ? primarySource : connectionSources.get(widget.settings.connectionSource);
        return source?.settings.mode === 'probe' ? source : null;
    }
    function renderProbeStats(widget, source) {
        const { refs } = widget, sample = probeStats.get(source.settings.id);
        const live = python?.state === 'bound' && probeStatsSession === python.session && sample?.reading != null;
        refs['stat-rx-label'].textContent = '读回:';
        refs['stat-fps-label'].textContent = '采样帧率:';
        refs['stat-rx-value'].textContent = sample
            ? `${live ? bytesLabel(sample.reading) + '/s' : '—'} (${bytesLabel(sample.receivedBytes)})` : '—';
        refs['stat-rx-value'].title = sample ? `成功读回内存 · 累计 ${sample.receivedBytes.toLocaleString()} B` : '成功读回的内存字节数';
        refs['stat-fps-value'].textContent = live ? Math.round(sample.fps) + ' f/s' : '—';
        refs['stat-fps-value'].title = '每秒录入后端的有效采样整组数';
        refs['stat-tx-value'].textContent = '不适用';
    }
    function refreshProbeStats() {
        if (probeStatsRequest || python?.state !== 'bound') return;
        const request = python.request({ cmd: 'probe-stats' }, undefined, { timeout: 3000 });
        probeStatsRequest = request;
        const current = () => !disposed && probeStatsRequest === request && python.state === 'bound' &&
            probeStatsSession === python.session;
        const render = () => {
            if (visibilityCutoff) return;
            for (const widget of widgets.widgets.values()) {
                if (widget.type !== 'byte') continue;
                const source = probeSourceForStats(widget);
                if (source) renderProbeStats(widget, source);
            }
        };
        void request.then(({ header: { observedAt, sources } }) => {
            if (!current() || !Number.isFinite(observedAt) || !sources) return;
            for (const id of probeStats.keys()) if (!Object.hasOwn(sources, id)) probeStats.delete(id);
            for (const [id, counters] of Object.entries(sources)) {
                const previous = probeStats.get(id);
                const elapsed = previous?.revision === counters.revision && previous.active && counters.active
                    ? (observedAt - previous.observedAt) / 1000 : 0;
                probeStats.set(id, { ...counters, observedAt,
                    reading: elapsed > 0 ? Math.max(0, counters.receivedBytes - previous.receivedBytes) / elapsed : 0,
                    fps: elapsed > 0 ? Math.max(0, counters.frames - previous.frames) / elapsed : 0 });
            }
            render();
        }).catch(() => {
            if (!current()) return;
            for (const sample of probeStats.values()) {
                sample.reading = null;
                sample.fps = null;
                sample.active = false;
            }
            render();
        }).finally(() => {
            if (probeStatsRequest === request) probeStatsRequest = null;
        });
    }
    function updateStats() {
        if (disposed || visibilityCutoff) return;
        if (probeStatsSession !== python?.session) {
            probeStatsSession = python?.session;
            probeStats.clear();
            probeStatsRequest = null;
        }
        let hasProbeWidgets = false;
        service.memory.enforce();
        for (const source of connectionSources.values()) { source.capture.memory.enforce(); connectionView.refresh(source); }
        updateMemoryStatus();
        const now = performance.now(), elapsed = Math.max(0.001, (now - previousStats.time) / 1000);
        const sameEpoch = previousStats.epoch === service.epoch;
        const rxRate = sameEpoch ? Math.max(0, service.stats.rxBytes - previousStats.rx) / elapsed : 0;
        const txRate = sameEpoch ? Math.max(0, service.stats.txBytes - previousStats.tx) / elapsed : 0;
        const sourceRates = new Map(), captures = [service];
        for (const slot of connectionSources.values()) {
            const { capture } = slot, previous = slot.previousStats, interval = Math.max(.001, (now - (previous?.time ?? now)) / 1000);
            const same = previous?.epoch === capture.epoch;
            slot.rates = { rxRate: same ? (capture.stats.rxBytes - previous.rx) / interval : 0,
                txRate: same ? (capture.stats.txBytes - previous.tx) / interval : 0 };
            slot.previousStats = { time: now, epoch: capture.epoch, rx: capture.stats.rxBytes, tx: capture.stats.txBytes };
            captures.push(capture);
        }
        for (const capture of captures) for (const source of capture.sources) {
            if (source.rebuilding) { rates.delete(source); sourceRates.set(source, 0); continue; }
            const previous = rates.get(source), count = source.parser.frameCount;
            const same = previous && previous.epoch === capture.epoch && previous.generation === source.generation;
            sourceRates.set(source, same ? Math.max(0, count - previous.count) / elapsed : 0);
            rates.set(source, { count, epoch: capture.epoch, generation: source.generation });
        }
        for (const widget of widgets.widgets.values()) {
            widgets.updateInputNotice(widget);
            if (widget.type !== 'byte') {
                const count = widget.type === 'wave' && widget.view.displayMode !== 'time' ? widget.view.completedSpectrumDraws : widget.view.completedDraws;
                const previous = draws.get(widget.id), mode = widget.type === 'wave' ? widget.view.displayMode : widget.type;
                const fps = previous?.mode === mode ? Math.max(0, count - previous.count) / elapsed : 0;
                draws.set(widget.id, { count, mode });
                widget.refs['stat-plot-fps'].textContent = '绘图帧率: ' + Math.round(fps) + ' FPS';
                if (widget.type === 'wave') {
                    const gpu = widget.view.gpuRenderer;
                    widget.refs['stat-plot-fps'].title = gpu?.available
                        ? `实际 WebGL 渲染器：${gpu.rendererName || '浏览器未提供设备名称'}。\n已请求高性能显卡，实际选择由浏览器和系统决定。`
                        : '波形曲线使用 Canvas 2D；显卡不可用时自动回退。';
                }
                widgets.refreshSamplingWindow(widget);
            } else {
                const capture = widget.capture;
                const local = capture === service ? { rxRate, txRate } : connectionSources.get(widget.settings.connectionSource)?.rates ?? { rxRate: 0, txRate: 0 };
                const probe = probeSourceForStats(widget);
                if (probe) {
                    hasProbeWidgets = true;
                    renderProbeStats(widget, probe);
                } else {
                    const { refs } = widget;
                    refs['stat-rx-label'].textContent = 'RX:';
                    refs['stat-fps-label'].textContent = '帧率:';
                    refs['stat-rx-value'].textContent = bytesLabel(local.rxRate) + '/s (' + bytesLabel(capture.stats.rxBytes) + ')';
                    refs['stat-tx-value'].textContent = bytesLabel(local.txRate) + '/s (' + bytesLabel(capture.stats.txBytes) + ')';
                    refs['stat-fps-value'].textContent = Math.round(sourceRates.get(widget.source) ?? 0) + ' f/s';
                    refs['stat-rx-value'].title = refs['stat-fps-value'].title = '';
                }
                const text = widget.settings.captureMode === 'text';
                const counts = text ? capture.getTextStats(widget.source, widget.settings.textEncoding) : null;
                widget.refs['stat-fail-label'].textContent = text ? '失败字符 / 总字符:' : '校验失败:';
                const total = text ? counts.total : widget.source.parser.frameCount + widget.source.parser.failCount;
                const failed = text ? counts.failed : widget.source.parser.failCount;
                const ratio = (total ? (failed / total * 100).toFixed(1) : '0') + '%';
                widget.refs['stat-fail-value'].textContent = text ? `${failed} / ${total} (${ratio})` : ratio;
            }
        }
        if (hasProbeWidgets) refreshProbeStats();
        else probeStats.clear();
        for (const source of rates.keys()) if (!hasCaptureSource(source)) rates.delete(source);
        for (const id of draws.keys()) if (!widgets.widgets.has(id)) draws.delete(id);
        previousStats = { time: now, rx: service.stats.rxBytes, tx: service.stats.txBytes, epoch: service.epoch }; syncExportAvailability();
    }
    function workspacePageState(config) {
        if (config.version === 4) return {
            version: 4, activePageId: config.activePageId, pages: config.pages
        };
        const { widgets, workspace, tools } = config;
        // Keep exporting the single-page format until the first page edit.
        return { version: 3, activePageId: 'page-1', pages: [{
            id: 'page-1', name: '页面 1', widgets, workspace, referenceId: tools.referenceId ?? null
        }] };
    }

    function currentWorkspacePage() {
        return pageState.pages.find(page => page.id === pageState.activePageId);
    }

    function* inactiveWidgets() {
        for (const page of pageState.pages) if (page.id !== pageState.activePageId) yield* page.widgets;
    }

    function resetInactiveCaptureViews() {
        let changed = false;
        for (const { type, settings } of inactiveWidgets()) if (type === 'wave' && settings.viewport) {
            settings.viewport = null;
            changed = true;
        }
        if (changed) saveSoon();
    }

    function rawRecordSettings(settings) {
        return { ...settings, textEncoding: globals.textEncoding, textBoundary: globals.textBoundary };
    }

    function releaseInactiveByteRecord(id) {
        const record = inactiveByteRecords.get(id);
        if (!record) return;
        inactiveByteRecords.delete(id);
        record.capture.releaseSource(record.source);
    }

    function refreshInactiveByteRecords() {
        for (const definition of inactiveWidgets()) {
            if (definition.type !== 'byte') continue;
            const { id, title } = definition, settings = definition.settings = rawRecordSettings(definition.settings);
            if (!['hex', 'text'].includes(settings.captureMode)) continue;
            const capture = widgets.captureFor(settings.connectionSource);
            if (!capture) continue;
            const current = inactiveByteRecords.get(id);
            const textRules = settings.captureMode === 'text' ? [settings.textEncoding, settings.textBoundary].join(':') : '';
            if (current?.capture === capture && current.textRules === textRules) continue;
            const source = capture.acquireSource(settings);
            releaseInactiveByteRecord(id);
            inactiveByteRecords.set(id, { id, title, capture, source, textRules });
        }
    }

    function retainByteRecord(widget, id = widget.id) {
        const { capture, source, title, settings } = widget;
        if (widget.type !== 'byte' || source.kind !== 'raw' || !capture.retainSource(source)) return;
        const textRules = settings.captureMode === 'text' ? [globals.textEncoding, globals.textBoundary].join(':') : '';
        inactiveByteRecords.set(id, { id, title, capture, source, textRules });
    }

    function snapshotWorkspacePage() {
        const page = currentWorkspacePage();
        return { ...page, widgets: widgets.serialize(), workspace: workspace.serialize({ committed: true }), referenceId: tools.referenceId };
    }

    function getConfig() {
        saveExportProfile(); saveWidgetExportProfile();
        const active = snapshotWorkspacePage();
        const content = pageState.version === 4 ? {
            version: 4, activePageId: widgetPageMove?.originId ?? active.id,
            pages: pageState.pages.map(page => page.id === active.id ? active : JSON.parse(JSON.stringify(page)))
        } : { version: 3, widgets: active.widgets, workspace: active.workspace };
        return { ...content, global: { ...globals, channelNames: [...globals.channelNames], channelRecords: widgets.getChannelRegistry().toJSON() },
            nextNumber: widgets.nextNumber,
            uiLayout: { ...uiLayout, latencyColumnWidths: uiLayout.latencyColumnWidths?.slice() ?? null },
            dataEngine: dataEngine.serialize(), workspaceChannels: workspaceChannels.settings, serialSources: { nextNumber: nextConnectionSourceNumber, bindings: portBindings.snapshot(),
                ...connectionView.navigationSettings(),
                entries: [...connectionSources.values()].map(({ settings, capture }) => {
                    const engine = capture.dataEngine;
                    const { channelsCount, channelNames, channelColors, channelDefinitions, rebuildHistory } = engine.globals;
                    return { ...settings, channelCount: Number(channelsCount), channelNames: [...channelNames], channelColors: [...channelColors],
                        channelDefinitions: channelDefinitions.map(definition => ({ ...definition })),
                        channelRecords: widgets.getChannelRegistry(capture).toJSON(), rebuildHistory, engine: engine.serialize() };
                }) },
            tools: { ...(pageState.version === 3 ? tools.serialize() : {}), exportSourceId: exportRecordSourceId, exportRecordSourceId, exportFormat, widgetExport,
                exportProfiles: JSON.parse(JSON.stringify(exportProfiles)) },
            send: { mode: el('send-mode').value, interval: el('send-interval').value, unit: el('send-interval-unit').value,
                tab: sendTab, connectionSource: sendConnectionId, protocol: regularProtocolView.getDraft(), commands: commandLibrary.serialize() } };
    }
    function mountWorkspacePage(page) {
        const { workspace: layout } = page;
        workspace.setZoom(layout.zoom);
        workspace.setStep(layout.step);
        for (const definition of page.widgets) {
            const retained = inactiveByteRecords.get(definition.id);
            widgets.create({ ...definition, rect: Object.hasOwn(layout.rects, definition.id) ? layout.rects[definition.id] : undefined },
                { restoringPage: pageState.version === 4, retainedSource: retained?.source });
            inactiveByteRecords.delete(definition.id);
        }
        const rects = Object.fromEntries(page.widgets.map(({ id }) => [id, workspace.getRect(id)]));
        workspace.restore({ ...layout, rects });
        el('workspace-step').value = String(layout.step);
        const selected = pageSelections.has(page.id) ? pageSelections.get(page.id) : page.referenceId;
        const id = pageState.version === 4 && widgets.widgets.has(selected) ? selected : null;
        workspace.activate(id); widgets.activate(id);
    }

    function switchWorkspacePage(target, { closeCurrent = false, preview = false } = {}) {
        const current = currentWorkspacePage();
        if (current.id === target.id) return;
        actionConfirmation.cancel();
        finishPageRename(false);
        workspace.settleView();
        tools.invalidate();
        saveExportProfile(); saveWidgetExportProfile();
        switchingPage = true;
        try {
            const index = pageState.pages.indexOf(current);
            if (closeCurrent) {
                pageState.pages.splice(index, 1);
                pageSelections.delete(current.id);
            } else {
                pageSelections.set(current.id, widgets.activeId);
                pageState.pages[index] = snapshotWorkspacePage();
                for (const widget of widgets.widgets.values()) retainByteRecord(widget);
            }
            for (const id of [...widgets.widgets.keys()]) widgets.remove(id);
            pageState.activePageId = target.id;
            mountWorkspacePage(target);
        } finally { switchingPage = false; }
        tools.syncSources({ referenceId: target.referenceId });
        syncExportSources();
        scheduleWorkspaceScopeCheck();
        renderLatencyPanel();
        renderWorkspacePages({ focus: !preview, scroll: !preview });
        if (!preview) void saveNow();
    }

    function newWorkspacePage() {
        while (pageState.pages.some(page => page.id === 'page-' + nextPageNumber)) nextPageNumber++;
        const number = nextPageNumber++;
        return { id: 'page-' + number, name: '页面 ' + number, widgets: [],
            workspace: { step: 10, zoom: 1, rects: {} }, referenceId: null };
    }

    function addWorkspacePage(source = null) {
        const page = newWorkspacePage();
        if (source) {
            const current = source === currentWorkspacePage();
            if (current) workspace.settleView();
            const snapshot = current ? snapshotWorkspacePage() : JSON.parse(JSON.stringify(source));
            const ids = new Map(), occupied = new Set([
                ...widgets.widgets.keys(), ...[...inactiveWidgets()].map(widget => widget.id), ...connectionSources.keys()
            ]);
            const copyName = source.name + ' 副本';
            page.name = copyName;
            for (let count = 2; pageState.pages.some(entry => entry.name === page.name); count++)
                page.name = copyName + ' ' + count;
            page.widgets = snapshot.widgets.map(widget => {
                let id;
                do { id = widget.type + '-' + widgets.nextNumber++; } while (occupied.has(id));
                ids.set(widget.id, id);
                return { ...widget, id };
            });
            page.workspace = { ...snapshot.workspace,
                rects: Object.fromEntries(Object.entries(snapshot.workspace.rects).map(([id, rect]) => [ids.get(id), rect])) };
            page.referenceId = ids.get(snapshot.referenceId) ?? null;
            const selected = current ? widgets.activeId : pageSelections.get(source.id);
            if (ids.has(selected)) pageSelections.set(page.id, ids.get(selected));
            for (const [id, newId] of ids) {
                const widget = widgets.widgets.get(id), record = inactiveByteRecords.get(id);
                if (widget) retainByteRecord(widget, newId);
                else if (record?.capture.retainSource(record.source)) inactiveByteRecords.set(newId, { ...record, id: newId });
            }
        }
        pageState.version = 4;
        if (source) pageState.pages.splice(pageState.pages.indexOf(source) + 1, 0, page);
        else pageState.pages.push(page);
        switchWorkspacePage(page);
    }

    function closeWorkspacePage(page) {
        const index = pageState.pages.indexOf(page);
        if (index < 0) return;
        if (page !== currentWorkspacePage()) {
            pageState.pages.splice(index, 1);
            pageSelections.delete(page.id);
            for (const { id } of page.widgets) releaseInactiveByteRecord(id);
            syncExportSources();
            scheduleWorkspaceScopeCheck();
            renderWorkspacePages({ focus: true });
            void saveNow();
            return;
        }
        let target = pageState.pages[index + 1] ?? pageState.pages[index - 1];
        if (!target) {
            target = { ...newWorkspacePage(), name: '页面 1' };
            pageState.pages.push(target);
        }
        pageState.version = 4;
        switchWorkspacePage(target, { closeCurrent: true });
    }

    function installWidgets(config) {
        installConnectionSources(config.serialSources);
        scheduleWorkspaceReplay();
        sendConnectionId = config.send.connectionSource;
        renderSendConnections(); renderWorkspaceChannels(); refreshAlignmentSources();
        exportProfiles = config.tools.exportProfiles; boundExportSourceId = null;
        exportFormat = bufferFormat(config.tools.exportFormat);
        exportRecordSourceId = bufferSourceId(config.tools.exportRecordSourceId); exportRecordSource = null;
        widgetExport = config.tools.widgetExport; restoreWidgetExportProfile();
        applyUiLayout(config.uiLayout);
        refreshInactiveByteRecords();
        mountWorkspacePage(currentWorkspacePage());
        tools.syncSources({ referenceId: currentWorkspacePage().referenceId });
        widgets.nextNumber = Math.max(config.nextNumber, widgets.nextNumber);
        el('send-mode').value = config.send.mode; sendController.previousMode = config.send.mode;
        regularProtocolView.setValue(config.send.protocol ?? {}); syncProtocolSend();
        el('send-interval').value = config.send.interval; el('send-interval-unit').value = config.send.unit;
        commandLibrary.replace(config.send.commands); commandView.selectedId = null; commandView.render();
        commandView.error.hidden = true; commandView.status.textContent = '拖动排序，名称直接修改';
        setSendTab(config.send.tab, false);
        applyGlobalFields();
        renderWorkspacePages(); syncExportSources();
    }
    function applyConfig(input) {
        return applyValidatedConfig(validateStoredConfig(input));
    }
    function applyValidatedConfig(config) {
        finishWidgetPageMove(null, false);
        actionConfirmation.cancel();
        connectionView.close(false);
        dialogAlignment.drafts.clear();
        engineView.rebuildDrafts = new WeakMap();
        engineView.channels.metadataDrafts = new WeakMap();
        connectionView.loadForm();
        finishPauseDrain();
        cancelAlignmentReplay();
        historySources.clear();
        historyChannels.clear();
        pendingVisibilityHistory.clear();
        const wasRestoring = restoring, revision = ++importRevision; restoring = true;
        try {
            for (const source of allConnections()) if (source.pending && !source.connected)
                void source.adapter.disconnect();
            tools.invalidate();
            sendController.stop(); commandRunner.stop();
            for (const id of inactiveByteRecords.keys()) releaseInactiveByteRecord(id);
            for (const id of [...widgets.widgets.keys()]) widgets.remove(id);
            pageSelections.clear();
            finishPageRename(false);
            pageState = workspacePageState(config);
            Object.assign(globals, config.global); service.rebuildHistory = globals.rebuildHistory;
            workspaceScope = null;
            workspaceKnownColumns.clear();
            workspaceChannels.resize(Number(globals.maxPoints)); workspaceChannels.configure(config.workspaceChannels);
            service.setMemoryLimit(captureQuota(globals, config.serialSources.entries.length + Number(config.workspaceChannels.mappings.length > 0)));
            // Install validated definitions against the incoming raw count atomically.
            service.channelDefinitions = globals.channelDefinitions; service.channelNames = globals.channelNames;
            service.setCapacity(Number(globals.maxPoints)); void service.setMaxRawFrameBytes(globals.maxRawFrameBytes);
            configureBackendHistory();
            const ready = dataEngine.apply(config.dataEngine, { rebuild: globals.rebuildHistory, force: true });
            installWidgets(config); rates.clear(); draws.clear();
            engineView.draft = JSON.parse(JSON.stringify(engineView.engine.config.draft ?? engineView.engine.config)); engineView.render(); engineView.channels.refresh();
            ready.then(() => { if (!disposed && revision === importRevision) widgets.rebindEngineSources(); })
                .catch(error => { if (!disposed && revision === importRevision) report(error); });
        } finally { restoring = wasRestoring; }
        storageBlocked = false; storageLoadError = null;
        saveSoon(); return config;
    }
    listen(el('btn-export-cfg'), 'click', () => download([JSON.stringify(getConfig(), null, 2)], 'serialplot-config.json', 'application/json'));
    listen(el('btn-import-cfg'), 'click', () => el('cfg-file-input').click());
    let fileImportRevision = 0;
    function readConfigFile(file, onProgress) {
        if (typeof FileReader !== 'function') return file.text();
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onprogress = event => {
                if (event.lengthComputable && event.total) onProgress(event.loaded, event.total);
            };
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.onabort = () => reject(new Error('配置文件读取已取消'));
            reader.readAsText(file);
        });
    }
    listen(el('cfg-file-input'), 'change', async event => {
        const file = event.target.files?.[0]; if (!file) return;
        event.target.value = '';
        const revision = ++fileImportRevision, key = 'config-import';
        const current = () => !disposed && revision === fileImportRevision;
        const canPaint = file.size >= 512 * 1024;
        configProgress(key, '正在读取配置文件', 0);
        try {
            const raw = await readConfigFile(file, (done, total) => {
                if (current()) setTaskProgress(key, '正在读取配置文件', done / total / 3,
                    bytesLabel(done) + ' / ' + bytesLabel(total));
            });
            if (!current()) return;
            configProgress(key, '正在校验导入配置', 1);
            if (canPaint) await paintProgress();
            if (!current()) return;
            const config = validateStoredConfig(JSON.parse(raw));
            configProgress(key, '正在应用导入配置', 2);
            if (canPaint) await paintProgress();
            if (!current()) return;
            applyValidatedConfig(config);
            status('cfg-save-status', '配置已导入');
        } catch (error) { if (current()) report(error); }
        finally { if (current()) setTaskProgress(key); }
    });
    for (const button of el('sidebar-top').querySelectorAll('.tab-btn')) listen(button, 'click', () => {
        for (const tab of el('sidebar-top').querySelectorAll('.tab-btn')) {
            const active = tab === button; tab.classList.toggle('active', active);
            el(tab.dataset.tab).classList.toggle('active', active); el(tab.dataset.tab).hidden = !active;
        }
    });
    for (const button of document.querySelectorAll('[data-add-widget]')) listen(button, 'click', () => widgets.create({ type: button.dataset.addWidget }));
    for (const item of document.querySelectorAll('[data-widget-type]')) listen(item, 'pointerdown', event => {
        if (!event.target.closest('button')) workspace.beginLibraryDrag(item.dataset.widgetType, event);
    });
    const shell = el('app-container');
    const sidebars = { left: 'workspace-toggle-left', right: 'workspace-toggle-right' };
    const preferredSidebarOpen = { left: true, right: true };
    let compactSidebarLayout = false;
    function setSidebarOpen(side, open, remember = true) {
        if (remember) {
            preferredSidebarOpen[side] = open;
            uiLayout[`${side}Open`] = open; saveSoon();
        }
        if (side === 'right' && !open) widgets.setInspectorOpen(false);
        shell.classList.toggle(`${side}-collapsed`, !open);
        if (side === 'right' && open) widgets.setInspectorOpen(true);
        el(sidebars[side]).setAttribute('aria-expanded', String(open));
        resizeViews();
    }
    function syncSidebarLayout(force = false) {
        const panelWidth = (id, variable, fallback) => {
            const style = el(id).style;
            return parseFloat(style.getPropertyValue?.(variable) || style[variable]) || fallback;
        };
        const requiredWidth = panelWidth('sidebar', '--sidebar-w', 268) +
            panelWidth('channel-sidebar', '--channel-sidebar-w', 320) + 480 + 26;
        const compact = Number(window.innerWidth) > 0 && window.innerWidth < Math.max(1100, requiredWidth);
        if (!force && compact === compactSidebarLayout) return;
        compactSidebarLayout = compact;
        shell.classList.toggle('compact-layout', compact);
        for (const side of ['left', 'right']) setSidebarOpen(side, compact ? false : preferredSidebarOpen[side], false);
    }
    for (const side of ['left', 'right']) listen(el(sidebars[side]), 'click', () => {
        const open = shell.classList.contains(`${side}-collapsed`);
        if (compactSidebarLayout && open) setSidebarOpen(side === 'left' ? 'right' : 'left', false, false);
        setSidebarOpen(side, open);
    });
    for (const side of ['left', 'right']) listen(el(`sidebar-close-${side}`), 'click', () => setSidebarOpen(side, false));
    const pageTabs = el('workspace-page-tabs'), pageAdd = el('workspace-page-add');
    const pageBar = pageTabs.parentElement;
    const pageJump = el('workspace-page-jump'), pageJumpWrap = el('workspace-page-jump-wrap');
    const pagePicker = new S.ChannelPages.Choice(document, pageJump, {
        filterId: 'workspace-page-jump-search', filterLabel: '搜索页面', placeholder: '搜索页面名称'
    });
    cleanups.push(() => pagePicker.dispose());
    listen(pageJump, 'change', () => {
        const page = pageState.pages.find(({ id }) => id === pageJump.value);
        if (page && page !== currentWorkspacePage()) switchWorkspacePage(page);
        else {
            pageJump.value = '';
            pagePicker.render();
        }
    });
    listen(el('workspace-empty-add'), 'click', () => {
        if (compactSidebarLayout) setSidebarOpen('right', false, false);
        setSidebarOpen('left', true);
        const libraryTab = el('sidebar').querySelector('[data-tab="tab-widget-library"]');
        libraryTab?.click();
        libraryTab?.focus();
    });

    function syncPageOverflow() {
        const available = pageBar.clientWidth - pageAdd.offsetWidth;
        pageJumpWrap.hidden = available <= 0 || pageTabs.scrollWidth <= available;
        if (pageJumpWrap.hidden && !pagePicker.popup.hidden) pagePicker.close();
    }

    const pageResizeObserver = window.ResizeObserver && new window.ResizeObserver(syncPageOverflow);
    pageResizeObserver?.observe(pageBar);
    if (pageResizeObserver) cleanups.push(() => pageResizeObserver.disconnect());

    let pageRename = null, draggedPage = null, pageDrop = null;

    function clearPageDrop() {
        pageDrop?.group.classList.remove('is-reorder-before', 'is-reorder-after');
        pageDrop = null;
    }

    function finishPageDrag() {
        clearPageDrop();
        draggedPage = null;
    }

    function pageDropTarget(event) {
        const tabGroup = event.target.closest('[data-workspace-page]');
        const group = tabGroup ?? pageTabs.children[pageTabs.children.length - 1];
        if (!group || group.dataset.workspacePage === draggedPage.id) return null;
        const { left, right } = group.getBoundingClientRect();
        const after = !tabGroup || event.clientX >= (left + right) / 2;
        return { group, after };
    }

    function createWorkspacePageTab(id) {
        const group = document.createElement('div'), name = document.createElement('span'), tab = document.createElement('button');
        const findPage = () => pageState.pages.find(page => page.id === id);
        group.id = 'workspace-page-entry-' + id;
        group.className = 'workspace-page-tab';
        group.setAttribute('role', 'presentation');
        group.setAttribute('data-workspace-page', id);
        name.className = 'workspace-page-label';
        tab.type = 'button';
        tab.id = 'workspace-tab-' + id;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-controls', 'workspace-viewport');
        tab.setAttribute('aria-keyshortcuts', 'F2');
        tab.setAttribute('data-page-id', id);
        tab.addEventListener('dragstart', event => {
            const page = findPage();
            if (!page || pageState.pages.length < 2 || pageRename || widgetPageMove || widgetPageHover) {
                event.preventDefault();
                return;
            }
            finishPageDrag();
            draggedPage = page;
            event.dataTransfer.setData('application/x-serial-plotter-page', id);
            event.dataTransfer.effectAllowed = 'move';
        });
        tab.addEventListener('dragend', finishPageDrag);
        tab.addEventListener('click', () => {
            if (widgetPageMove) return;
            finishPageRename(true);
            const page = findPage();
            if (page) switchWorkspacePage(page);
        });
        tab.addEventListener('dblclick', () => {
            if (widgetPageMove) return;
            const page = findPage();
            if (page) startPageRename(page);
        });
        name.append(tab);
        group.append(name);

        for (const [action, label] of [['copy', '复制页面'], ['close', '关闭页面']]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'workspace-page-icon';
            button.setAttribute('data-page-action', action);
            button.title = label;
            if (action === 'close') button.textContent = '×';
            button.addEventListener('click', () => {
                if (widgetPageMove) return;
                finishPageRename(true);
                const page = findPage();
                if (!page) return;
                if (action === 'copy') {
                    actionConfirmation.request(page, label, `确定复制页面“${page.name}”吗？`,
                        () => addWorkspacePage(page), '确认复制', { destructive: false });
                } else {
                    const count = page === currentWorkspacePage() ? widgets.widgets.size : page.widgets.length;
                    actionConfirmation.request(page, label,
                        '确定关闭页面“' + page.name + '”吗？该页的 ' + count + ' 个控件将一并关闭。',
                        () => closeWorkspacePage(page), '确认关闭');
                }
            });
            group.append(button);
        }
        return group;
    }

    function updateWorkspacePageTab(page, group) {
        const tab = group.firstElementChild.firstElementChild;
        if (tab.textContent !== page.name) {
            tab.textContent = page.name;
            tab.title = page.name + '（双击或 F2 重命名）';
        }
        group.children[1].setAttribute('aria-label', '复制页面「' + page.name + '」');
        group.children[2].setAttribute('aria-label', '关闭页面「' + page.name + '」');
        return tab;
    }

    function renderWorkspacePages({ focus = false, scroll = true } = {}) {
        const current = currentWorkspacePage();
        const groups = pageState.pages.map(({ id }) => el('workspace-page-entry-' + id) ?? createWorkspacePageTab(id));
        // Keep existing tab buttons in the DOM when switching so that both clicks in a double-click reach the same button.
        if (groups.length !== pageTabs.children.length || groups.some((group, index) => group !== pageTabs.children[index]))
            pageTabs.replaceChildren(...groups);
        let activeTab;
        pageState.pages.forEach((page, index) => {
            const group = groups[index], selected = page === current;
            const tab = updateWorkspacePageTab(page, group);
            group.classList.toggle('is-active', selected);
            tab.setAttribute('aria-selected', String(selected));
            tab.setAttribute('tabindex', selected ? '0' : '-1');
            tab.setAttribute('draggable', String(groups.length > 1));
            if (selected) activeTab = tab;
        });
        el('workspace-viewport').setAttribute('aria-labelledby', activeTab.id);
        const activeGroup = activeTab.parentElement.parentElement;
        pagePicker.update(pageState.pages.map(({ id, name }) => [id, name]), '', { placeholder: '页面列表' });
        syncPageOverflow();
        if (scroll) {
            const rail = pageTabs.getBoundingClientRect(), item = activeGroup.getBoundingClientRect();
            if (item.left < rail.left) pageTabs.scrollLeft += item.left - rail.left;
            else if (item.right > rail.right) pageTabs.scrollLeft += item.right - rail.right;
        }
        if (focus) activeTab.focus({ preventScroll: true });
    }

    function startPageRename(page) {
        if (pageRename?.page === page) return;
        finishPageRename(true);
        if (page !== currentWorkspacePage()) switchWorkspacePage(page);
        const tab = el('workspace-tab-' + page.id), input = document.createElement('input');
        input.id = 'workspace-page-name';
        input.type = 'text';
        input.setAttribute('aria-label', '页面名称');
        input.setAttribute('autocomplete', 'off');
        input.value = page.name;
        pageRename = { page, tab, input };
        input.addEventListener('blur', () => finishPageRename(true));
        input.addEventListener('keydown', event => {
            if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
            event.preventDefault();
            finishPageRename(event.key === 'Enter', true);
        });
        tab.parentElement.append(input);
        input.focus(); input.select?.();
    }

    function finishPageRename(save, focus = false) {
        if (!pageRename) return;
        const { page, tab, input } = pageRename, value = input.value.trim();
        pageRename = null;
        input.remove();
        if (save && page === currentWorkspacePage() && value && value !== page.name) {
            page.name = value;
            pageState.version = 4;
            updateWorkspacePageTab(page, tab.parentElement.parentElement);
            syncExportSources();
            void saveNow();
        }
        if (focus) tab.focus({ preventScroll: true });
    }

    listen(pageAdd, 'click', () => {
        if (widgetPageMove) return;
        finishPageRename(true);
        addWorkspacePage();
    });
    listen(pageBar, 'pointerdown', event => {
        if (pageRename && event.button === 0 && event.target?.closest?.('button')) event.preventDefault();
    }, { capture: true });
    function updatePageDrop(event) {
        if (!draggedPage) return;
        const target = pageDropTarget(event);
        if (target) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            if (target.group === pageDrop?.group && target.after === pageDrop.after) return;
        }
        clearPageDrop();
        if (!target) return;
        pageDrop = target;
        target.group.classList.add(target.after ? 'is-reorder-after' : 'is-reorder-before');
    }
    listen(pageBar, 'dragenter', updatePageDrop);
    listen(pageBar, 'dragover', updatePageDrop);
    listen(pageBar, 'dragleave', event => {
        if (!pageBar.contains(event.relatedTarget)) clearPageDrop();
    });
    listen(pageBar, 'drop', event => {
        if (!draggedPage) return;
        const { pages } = pageState, from = pages.indexOf(draggedPage);
        const target = pageDropTarget(event);
        finishPageDrag();
        if (!target || from < 0) return;
        event.preventDefault();
        const targetIndex = pages.findIndex(page => page.id === target.group.dataset.workspacePage);
        if (targetIndex < 0) return;
        const boundary = targetIndex + Number(target.after);
        const to = boundary - Number(from < boundary);
        if (to === from) return;
        const focused = document.activeElement;
        const [page] = pages.splice(from, 1);
        pages.splice(to, 0, page);
        renderWorkspacePages({ scroll: false });
        if (pageTabs.contains(focused)) focused.focus({ preventScroll: true });
        syncExportSources();
        void saveNow();
    });
    listen(pageTabs, 'keydown', event => {
        if (widgetPageMove) return;
        const tabs = [...pageTabs.querySelectorAll('[role="tab"]')], index = tabs.indexOf(event.target);
        if (index < 0) return;
        if (event.key === 'F2') {
            event.preventDefault();
            startPageRename(pageState.pages[index]);
        } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
                (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
            tabs[target].focus();
        }
    });
    const widgetPageHoverMs = 1000;
    function pageUnderPointer(event) {
        const target = document.elementFromPoint?.(event.clientX, event.clientY) ?? event.target;
        return target?.closest?.('[data-workspace-page]');
    }

    function clearWidgetPageHover() {
        if (!widgetPageHover) return;
        clearTimeout(widgetPageHover.timer);
        widgetPageHover.tab.classList.remove('is-drop-target');
        widgetPageHover = null;
    }

    function previewWidgetPageMove(event) {
        const move = widgetPageMove;
        move.lastPointer = event;
        const positions = workspace.widgetTransferRects(move.drag, event);
        if (!positions.length) for (const preview of move.previews.values()) preview.hidden = true;
        for (const { id, rect } of positions) {
            const preview = move.previews.get(id);
            preview.hidden = false;
            Object.assign(preview.style, { left: rect.x + 'px', top: rect.y + 'px',
                width: rect.width + 'px', height: rect.height + 'px' });
        }
    }

    function enterWidgetPageTarget(hover) {
        if (widgetPageHover !== hover) return;
        clearWidgetPageHover();
        if (pageUnderPointer(hover.event) !== hover.tab) return;
        const target = pageState.pages.find(page => page.id === hover.tab.dataset.workspacePage);
        if (!target || target === currentWorkspacePage()) return;
        if (!widgetPageMove) {
            const drag = workspace.draggedWidgets(hover.event.pointerId);
            if (!drag) return;
            workspace.settleView();
            const { cursor, userSelect } = document.body.style;
            const previews = new Map(drag.items.map(({ id, title }) => {
                const preview = document.createElement('div');
                preview.className = 'widget-drop-preview workspace-transfer-preview';
                preview.setAttribute('aria-hidden', 'true');
                preview.textContent = title;
                return [id, preview];
            }));
            widgetPageMove = { originId: currentWorkspacePage().id, pointerId: hover.event.pointerId,
                drag, cursor, userSelect, previews };
            Object.assign(document.body.style, { cursor: 'grabbing', userSelect: 'none' });
            try { workspace.viewport.setPointerCapture?.(widgetPageMove.pointerId); }
            catch { /* Document listeners still handle the pointer. */ }
        }
        switchWorkspacePage(target, { preview: true });
        for (const preview of widgetPageMove.previews.values()) workspace.surface.appendChild(preview);
        previewWidgetPageMove(hover.event);
    }

    function moveWidgetPagePointer(event) {
        if (widgetPageMove ? widgetPageMove.pointerId !== event.pointerId : !workspace.draggedWidgets(event.pointerId)) return;
        if (widgetPageMove) previewWidgetPageMove(event);
        const tab = pageUnderPointer(event);
        if (!tab || tab.dataset.workspacePage === pageState.activePageId) {
            clearWidgetPageHover();
            return;
        }
        if (widgetPageHover?.tab === tab) {
            widgetPageHover.event = event;
            return;
        }
        clearWidgetPageHover();
        const hover = { tab, event, timer: setTimeout(() => enterWidgetPageTarget(hover), widgetPageHoverMs) };
        widgetPageHover = hover;
        tab.classList.add('is-drop-target');
    }

    function commitWidgetPageMove(move, positions) {
        const origin = pageState.pages.find(page => page.id === move.originId);
        const ids = new Set(positions.map(({ id }) => id));
        if (origin === currentWorkspacePage()) {
            const layout = workspace.serialize();
            for (const { id, rect } of positions) layout.rects[id] = rect;
            if (!workspace.restore(layout)) return;
        } else {
            switchingPage = true;
            try {
                for (const { id, rect } of positions) {
                    const definition = origin.widgets.find(widget => widget.id === id);
                    const record = inactiveByteRecords.get(id);
                    const retainedSource = record?.capture.retainSource(record.source) ? record.source : null;
                    try { widgets.create({ ...definition, rect }, { restoringPage: true, retainedSource }); }
                    catch (error) {
                        if (retainedSource && !widgets.widgets.has(id)) record.capture.releaseSource(retainedSource);
                        throw error;
                    }
                }
            } catch (error) {
                for (const { id } of positions) if (widgets.widgets.has(id)) widgets.remove(id);
                throw error;
            } finally { switchingPage = false; }
            for (const id of ids) {
                delete origin.workspace.rects[id];
                releaseInactiveByteRecord(id);
            }
            origin.widgets = origin.widgets.filter(widget => !ids.has(widget.id));
            if (ids.has(origin.referenceId)) origin.referenceId = null;
            if (ids.has(pageSelections.get(origin.id))) pageSelections.delete(origin.id);
        }
        workspace.selectWidgets(ids, move.drag.activeId);
        tools.syncSources();
        syncExportSources();
        scheduleWorkspaceScopeCheck();
        renderLatencyPanel();
        renderWorkspacePages();
        void saveNow();
    }

    function finishWidgetPageMove(event, returnToOrigin = true) {
        clearWidgetPageHover();
        const move = widgetPageMove;
        if (!move) return;
        const positions = event ? workspace.widgetTransferRects(move.drag, event) : [];
        widgetPageMove = null;
        for (const preview of move.previews.values()) preview.remove();
        Object.assign(document.body.style, { cursor: move.cursor, userSelect: move.userSelect });
        try { workspace.viewport.releasePointerCapture?.(move.pointerId); }
        catch { /* The pointer capture may already have ended. */ }
        if (positions.length) {
            try { commitWidgetPageMove(move, positions); return; }
            catch (error) { report(error); }
        }
        if (returnToOrigin) {
            const origin = pageState.pages.find(page => page.id === move.originId);
            if (origin && origin !== currentWorkspacePage()) switchWorkspacePage(origin, { preview: true });
            if (origin) workspace.selectWidgets(move.drag.items.map(({ id }) => id), move.drag.activeId);
        }
    }

    listen(document, 'pointermove', moveWidgetPagePointer);
    listen(workspace.viewport, 'scroll', () => {
        if (widgetPageMove?.lastPointer) previewWidgetPageMove(widgetPageMove.lastPointer);
    }, { passive: true });
    listen(document, 'pointerup', event => {
        if (widgetPageMove?.pointerId === event.pointerId) finishWidgetPageMove(event);
    });
    const cancelWidgetMovePointer = event => {
        if (widgetPageMove?.pointerId === event.pointerId) finishWidgetPageMove();
        else if (widgetPageHover?.event.pointerId === event.pointerId) clearWidgetPageHover();
    };
    listen(document, 'pointercancel', cancelWidgetMovePointer);
    listen(workspace.viewport, 'lostpointercapture', event => {
        if (event.target === workspace.viewport) cancelWidgetMovePointer(event);
    });
    listen(document, 'keydown', event => {
        if (event.key === 'Escape' && (widgetPageMove || widgetPageHover)) {
            event.preventDefault();
            finishWidgetPageMove();
        }
    });
    listen(window, 'blur', () => finishWidgetPageMove());
    const help = el('workspace-help'), helpToggle = el('workspace-help-toggle');
    const latencyPanel = el('workspace-latency'), latencyToggle = el('workspace-latency-toggle');
    const latencyResizer = el('workspace-latency-resizer'), workspaceArea = el('monitor-workspace');
    const latencyTable = latencyPanel.querySelector('table');
    const latencyColumns = [...latencyTable.querySelectorAll('col')];
    const latencyHeaders = [...latencyTable.querySelectorAll('[data-sort-key]')];
    const { min: latencyColumnMin, max: latencyColumnMax } = S.WidgetConfig.LATENCY_COLUMN_WIDTHS;
    const latencyColumnHandles = latencyHeaders.map(button => {
        const handle = document.createElement('div');
        handle.className = 'latency-column-resizer';
        handle.setAttribute('tabindex', '0');
        handle.setAttribute('role', 'separator');
        handle.setAttribute('aria-orientation', 'vertical');
        handle.setAttribute('aria-label', '调整「' + button.getAttribute('title') + '」列宽');
        handle.setAttribute('aria-valuemin', String(latencyColumnMin));
        handle.setAttribute('aria-valuemax', String(latencyColumnMax));
        button.parentElement.appendChild(handle);
        return handle;
    });
    function getLatencyColumnWidths() {
        return uiLayout.latencyColumnWidths?.slice() ??
            latencyHeaders.map(button => button.parentElement.getBoundingClientRect().width);
    }
    function syncLatencyColumnValues(widths) {
        latencyColumnHandles.forEach((handle, index) =>
            handle.setAttribute('aria-valuenow', String(Math.round(widths[index]))));
    }
    function applyLatencyColumnWidths(widths) {
        latencyColumns.forEach((column, index) => { column.style.width = widths ? widths[index] + 'px' : ''; });
        latencyTable.style.width = widths ? widths.reduce((total, width) => total + width, 0) + 'px' : '';
        latencyTable.style.minWidth = widths ? '0' : '';
        if (widths || !latencyPanel.hidden) syncLatencyColumnValues(widths ?? getLatencyColumnWidths());
    }
    function resizeLatencyColumn(widths, index, requested) {
        const width = Math.max(latencyColumnMin, Math.min(latencyColumnMax, requested));
        if (width === widths[index]) return false;
        widths[index] = width;
        applyLatencyColumnWidths(widths);
        return true;
    }
    const latencyCollator = new Intl.Collator('zh-CN', { numeric: true });
    let latencySort = latencyHeaders.find(button => button.dataset.sortKey === 'waitingMs'), latencyDescending = true;
    let latencyHeight = 210;
    const latencyStatuses = { 'paint-queued': '等待绘制', current: '实时', analysis: '等待计算', window: '等待完整窗口',
        'no-input': '等待输入', 'no-result': '暂无有效结果', 'log-prep': '等待字节流整理', 'source-idle': '来源未连接',
        'source-wait': '等待来源', 'sync-wait': '等待同步或公式',
        paused: '暂停捕获', hidden: '不可见', history: '回看或交互中' };
    function latencyStatus(row) {
        const state = latencyStatuses[row.status] ?? '暂无计量';
        return row.status === 'source-wait' && row.waitingSources?.length ? state + ' · ' + row.waitingSources.join('、') : state;
    }
    function renderLatencyPanel() {
        if (!widgets || latencyPanel.hidden) return;
        const { sortKey } = latencySort.dataset;
        const sortValue = sortKey === 'status' ? latencyStatus :
            sortKey === 'promoted' ? row => Number(row.promoted) : row => row[sortKey];
        const direction = latencyDescending ? -1 : 1;
        const sorted = widgets.presentationLatency.summary(performance.now()).sort((a, b) => {
            const left = sortValue(a), right = sortValue(b);
            if (typeof left === 'string') return direction * latencyCollator.compare(left, right);
            if (!Number.isFinite(left) || !Number.isFinite(right)) return Number.isFinite(right) - Number.isFinite(left);
            return direction * (left - right);
        });
        const rows = sorted.map(row => {
            const tr = document.createElement('tr');
            const ms = value => Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
            for (const value of [row.title, latencyStatus(row), ms(row.waitingMs),
                ms(row.drawDelayMs), ms(row.endToEndMs), row.effectiveRate.toFixed(1), ms(row.maxWaitMs),
                row.promoted ? '已提权' : '常规']) {
                const td = document.createElement('td');
                td.textContent = value;
                td.title = value;
                tr.appendChild(td);
            }
            return tr;
        });
        el('workspace-latency-rows').replaceChildren(...rows);
    }
    for (const button of latencyHeaders) listen(button, 'click', () => {
        latencyDescending = button === latencySort ? !latencyDescending : !['title', 'status'].includes(button.dataset.sortKey);
        latencySort.parentElement.removeAttribute('aria-sort');
        latencySort = button;
        button.parentElement.setAttribute('aria-sort', latencyDescending ? 'descending' : 'ascending');
        renderLatencyPanel();
    });
    listen(latencyToggle, 'click', () => {
        if (panelDrag?.panel === latencyPanel) endPanelResize(null, true);
        latencyPanel.hidden = latencyResizer.hidden = !latencyPanel.hidden;
        latencyToggle.setAttribute('aria-expanded', String(!latencyPanel.hidden));
        renderLatencyPanel();
        syncSendHeight();
    });
    listen(el('workspace-latency-mode'), 'change', event => {
        widgets.setLatencyMode(event.target.value);
        renderLatencyPanel();
    });
    listen(el('workspace-latency-export'), 'click', async () => {
        const { presentationLatency: diagnostic, latencySampleMs } = widgets;
        const now = performance.now();
        const exportedAt = Date.now();
        const connections = { state: python.state, captureVisibleOnly: globals.captureVisibleOnly,
            manualPause: manuallyPaused, visibilityPause: Boolean(visibilityCutoff),
            configured: allConnections().map(({ settings, connected, error }) => ({
                id: settings.id, name: settings.name, mode: settings.mode, connected, error
            })), backend: null };
        const report = { exportedAt, timeOrigin: performance.timeOrigin ?? exportedAt - now, connections,
            mode: diagnostic.mode, latencySampleMs, widgets: diagnostic.summary(now), events: diagnostic.events() };
        if (connections.state === 'bound') {
            try {
                const { header } = await python.request({ cmd: 'capture-diagnostics' }, undefined, { timeout: 1500 });
                connections.backend = { events: header.connectionEvents ?? null, queue: header.queue,
                    sources: Object.fromEntries(Object.entries(header.sources ?? {}).map(([id, { state, visible, driver, capture }]) =>
                        [id, { state, visible, driver, capture }])) };
            } catch (error) { connections.backendError = error.message; }
        }
        download([JSON.stringify(report, null, 2)], 'serialplot-latency.json', 'application/json');
    });
    function syncWorkspaceHelp() {
        help.hidden = !uiLayout.helpOpen;
        helpToggle.setAttribute('aria-expanded', String(uiLayout.helpOpen));
    }
    function setWorkspaceHelp(open) {
        uiLayout.helpOpen = open;
        syncWorkspaceHelp();
        syncSendHeight();
        saveSoon();
    }
    listen(helpToggle, 'click', () => setWorkspaceHelp(help.hidden));
    listen(el('workspace-help-dismiss'), 'click', () => setWorkspaceHelp(false));
    listen(el('workspace-step'), 'change', () => { workspace.setStep(Number(el('workspace-step').value)); saveSoon(); });
    listen(el('workspace-reset'), 'click', () => {
        const page = currentWorkspacePage();
        actionConfirmation.request(page, '恢复布局',
            '确定恢复页面“' + page.name + '”的布局吗？这会重新排列控件并重设其大小。',
            () => { if (currentWorkspacePage() === page) workspace.reset(); }, '确认恢复');
    });
    listen(el('workspace-zoom-reset'), 'click', () => workspace.animateZoom(1));
    S.bindSettingField(el('workspace-zoom-percent'), () => {
        const value = Number(el('workspace-zoom-percent').value);
        if (Number.isInteger(value) && value >= 25 && value <= 500) workspace.animateZoom(value / 100);
        el('workspace-zoom-percent').value = String(Math.round(workspace.zoom * 100));
    }, listen);
    let panelDrag = null;
    const latencyMinimum = () => parseFloat(window.getComputedStyle?.(latencyPanel)?.minHeight) || 116;
    const workspaceChromeHeight = () => el('workspace-toolbar').offsetHeight + pageBar.offsetHeight +
        (help.hidden ? 0 : help.offsetHeight);
    const minimumPlotHeight = () => parseFloat(window.getComputedStyle?.(el('workspace-viewport'))?.minHeight) || 122;
    const minimumWorkspaceHeight = () => Math.max(150, workspaceChromeHeight() + minimumPlotHeight() +
        (latencyPanel.hidden ? 0 : latencyMinimum() + latencyResizer.offsetHeight));
    function resizeViews(preferredLatencyHeight = latencyHeight) {
        workspaceArea.style.minHeight = minimumWorkspaceHeight() + 'px';
        if (!latencyPanel.hidden) {
            const minimum = latencyMinimum();
            const maximum = Math.max(minimum, workspaceArea.clientHeight - workspaceChromeHeight() -
                latencyResizer.offsetHeight - minimumPlotHeight());
            const height = Math.max(minimum, Math.min(maximum, preferredLatencyHeight));
            latencyPanel.style.height = height + 'px';
            latencyResizer.setAttribute('aria-valuemin', String(minimum));
            latencyResizer.setAttribute('aria-valuemax', String(maximum));
            latencyResizer.setAttribute('aria-valuenow', String(height));
            if (!uiLayout.latencyColumnWidths && !panelDrag?.widths) syncLatencyColumnValues(getLatencyColumnWidths());
        }
        workspace.refresh();
        for (const id of widgets.widgets.keys()) widgets.resize(id);
    }
    syncSidebarLayout();
    const sender = el('global-send'), lowerTools = el('workspace-lower-tools');
    const sendResizer = el('send-resizer'), workspaceSendResizer = el('workspace-send-resizer');
    const sendResizers = [workspaceSendResizer, sendResizer];
    const lowerPanels = [
        ['searchOpen', el('workspace-toggle-search'), el('navigation-panel')],
        ['sendOpen', el('workspace-toggle-send'), sender]
    ];
    const sendMinimum = () => parseFloat(window.getComputedStyle?.(sender)?.minHeight) || 160;
    function setPanelSize(drag, size) {
        if (drag.widths) {
            resizeLatencyColumn(drag.widths, drag.columnIndex, size);
            return;
        }
        if (drag.panel === latencyPanel) {
            resizeViews(size);
            return;
        }
        if (drag.variable) drag.panel.style.setProperty(drag.variable, Math.min(700, Math.max(240, size)) + 'px');
        else {
            const main = el('main-display');
            const css = window.getComputedStyle?.(main);
            const padding = (parseFloat(css?.paddingTop) || 0) + (parseFloat(css?.paddingBottom) || 0);
            const verticalMargin = node => {
                const style = window.getComputedStyle?.(node);
                return (parseFloat(style?.marginTop) || 0) + (parseFloat(style?.marginBottom) || 0);
            };
            const outerHeight = node => {
                if (node.hidden) return 0;
                return node.getBoundingClientRect().height + verticalMargin(node);
            };
            const otherTools = [...main.children].filter(node => node !== workspaceArea && node !== lowerTools)
                .concat([...lowerTools.children].filter(node => node !== sender));
            const fixedHeight = otherTools.reduce((height, node) => height + outerHeight(node), 0);
            const max = Math.max(drag.minimum, main.clientHeight - padding - fixedHeight - verticalMargin(sender) - minimumWorkspaceHeight());
            const height = Math.max(drag.minimum, Math.min(max, size));
            sender.style.height = height + 'px';
            for (const handle of sendResizers) {
                handle.setAttribute('aria-valuemin', String(drag.minimum));
                handle.setAttribute('aria-valuemax', String(max));
                handle.setAttribute('aria-valuenow', String(height));
            }
        }
        resizeViews();
    }
    function syncSendHeight() {
        if (sender.hidden) resizeViews();
        else setPanelSize({ minimum: sendMinimum() }, uiLayout.sendHeight);
    }
    function syncLowerPanels() {
        for (const [key, button, panel] of lowerPanels) {
            panel.hidden = !uiLayout[key];
            button.setAttribute('aria-pressed', String(uiLayout[key]));
        }
        lowerTools.hidden = !uiLayout.searchOpen && !uiLayout.sendOpen;
        workspaceSendResizer.hidden = !uiLayout.searchOpen || !uiLayout.sendOpen;
        sendResizer.hidden = !uiLayout.sendOpen;
        syncSendHeight();
    }
    for (const [key, button, panel] of lowerPanels) listen(button, 'click', () => {
        if (panelDrag && !panelDrag.variable) endPanelResize(null, true);
        uiLayout[key] = !uiLayout[key];
        syncLowerPanels();
        if (uiLayout[key] && lowerTools.scrollHeight > lowerTools.clientHeight) {
            lowerTools.scrollTop += panel.getBoundingClientRect().top - lowerTools.getBoundingClientRect().top;
        }
        saveSoon();
    });
    function applyUiLayout(layout) {
        endPanelResize(null, true);
        Object.assign(uiLayout, layout);
        applyLatencyColumnWidths(uiLayout.latencyColumnWidths);
        preferredSidebarOpen.left = layout.leftOpen; preferredSidebarOpen.right = layout.rightOpen;
        el('sidebar').style.setProperty('--sidebar-w', layout.leftWidth + 'px');
        el('channel-sidebar').style.setProperty('--channel-sidebar-w', layout.rightWidth + 'px');
        syncWorkspaceHelp();
        syncSidebarLayout(true);
        syncLowerPanels();
    }
    function endPanelResize(event, cancelled = false) {
        const drag = panelDrag;
        if (!drag || event?.pointerId !== undefined && drag.pointerId !== event.pointerId) return;
        panelDrag = null;
        if (cancelled && !drag.widths) setPanelSize(drag, drag.size);
        Object.assign(document.body.style, { cursor: drag.cursor, userSelect: drag.userSelect });
        try { drag.handle.releasePointerCapture?.(drag.pointerId); } catch { /* Capture may already be released. */ }
        drag.handle.classList.remove('is-resizing');
        if (drag.widths) {
            if (!cancelled && drag.widths[drag.columnIndex] !== drag.size) {
                uiLayout.latencyColumnWidths = drag.widths;
                saveNow();
            } else applyLatencyColumnWidths(uiLayout.latencyColumnWidths);
            return;
        }
        if (drag.variable) syncSidebarLayout();
        if (!cancelled) {
            if (drag.panel === latencyPanel) {
                latencyHeight = parseFloat(latencyPanel.style.height);
                return;
            }
            if (drag.variable) uiLayout[drag.variable === '--sidebar-w' ? 'leftWidth' : 'rightWidth'] =
                parseFloat(drag.panel.style.getPropertyValue?.(drag.variable) || drag.panel.style[drag.variable]);
            else uiLayout.sendHeight = parseFloat(sender.style.height);
            saveSoon();
        }
    }
    for (const [handle, panel, sign, variable, columnIndex] of [
        [el('h-resizer'), el('sidebar'), 1, '--sidebar-w'],
        [el('right-resizer'), el('channel-sidebar'), -1, '--channel-sidebar-w'],
        [latencyResizer, latencyPanel, 1, null],
        ...sendResizers.map(handle => [handle, sender, -1, null]),
        ...latencyColumnHandles.map((handle, index) => [handle, latencyPanel, 1, null, index])
    ]) {
        listen(handle, 'pointerdown', event => {
            if (event.button !== 0 || panelDrag || handle.hidden || panel.hidden) return;
            event.preventDefault();
            const widths = columnIndex === undefined ? null : getLatencyColumnWidths();
            const horizontal = Boolean(variable || widths);
            panelDrag = { handle, panel, sign, variable, columnIndex, widths, horizontal, pointerId: event.pointerId,
                start: horizontal ? event.clientX : event.clientY,
                size: widths ? widths[columnIndex] : panel.getBoundingClientRect()[horizontal ? 'width' : 'height'],
                minimum: variable ? 240 : panel === latencyPanel ? latencyMinimum() : sendMinimum(),
                cursor: document.body.style.cursor, userSelect: document.body.style.userSelect };
            handle.classList.add('is-resizing');
            Object.assign(document.body.style, { cursor: horizontal ? 'ew-resize' : 'ns-resize', userSelect: 'none' });
            try { handle.setPointerCapture?.(event.pointerId); } catch { /* Document listeners still finish the drag. */ }
        });
        listen(handle, 'lostpointercapture', event => endPanelResize(event, true));
    }
    latencyColumnHandles.forEach((handle, index) => listen(handle, 'keydown', event => {
        if (panelDrag || latencyPanel.hidden || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const widths = getLatencyColumnWidths();
        const delta = event.key === 'ArrowLeft' ? -12 : 12;
        if (resizeLatencyColumn(widths, index, widths[index] + delta)) {
            uiLayout.latencyColumnWidths = widths;
            saveSoon();
        }
    }));
    listen(document, 'pointermove', event => {
        if (!panelDrag || panelDrag.pointerId !== event.pointerId) return;
        const position = panelDrag.horizontal ? event.clientX : event.clientY;
        setPanelSize(panelDrag, panelDrag.size + panelDrag.sign * (position - panelDrag.start));
    });
    listen(document, 'pointerup', event => endPanelResize(event));
    listen(document, 'pointercancel', event => endPanelResize(event, true));
    listen(document, 'keydown', event => {
        if (event.key === 'Escape' && panelDrag) { event.preventDefault(); endPanelResize(null, true); }
    });
    listen(latencyResizer, 'keydown', event => {
        if (panelDrag || latencyResizer.hidden || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const height = parseFloat(latencyPanel.style.height);
        const requested = event.key === 'Home' ? latencyMinimum() : event.key === 'End' ? Infinity :
            height + (event.key === 'ArrowDown' ? 20 : -20);
        resizeViews(requested);
        latencyHeight = parseFloat(latencyPanel.style.height);
    });
    for (const handle of sendResizers) listen(handle, 'keydown', event => {
        if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key) || panelDrag || handle.hidden) return;
        event.preventDefault();
        const minimum = sendMinimum();
        setPanelSize({ minimum }, event.key === 'Home' ? minimum : sender.getBoundingClientRect().height +
            (event.key === 'ArrowUp' ? 20 : -20));
        uiLayout.sendHeight = parseFloat(sender.style.height); saveSoon();
    });
    listen(window, 'blur', () => endPanelResize(null, true));
    listen(window, 'resize', () => {
        syncSidebarLayout();
        syncPageOverflow();
        syncSendHeight();
    });
    // Cancel native number stepping and move the enclosing scrollable area without disturbing focus.
    listen(document, 'wheel', event => {
        if (event.ctrlKey || event.cancelable === false || (!event.deltaX && !event.deltaY) ||
            event.target?.tagName !== 'INPUT' || event.target.type !== 'number') return;
        event.preventDefault();
        const scrollAxis = (delta, axis) => {
            if (!delta) return;
            const position = axis === 'Y' ? 'scrollTop' : 'scrollLeft';
            const scrollSize = axis === 'Y' ? 'scrollHeight' : 'scrollWidth';
            const clientSize = axis === 'Y' ? 'clientHeight' : 'clientWidth';
            for (let pane = event.target.parentElement; pane; pane = pane.parentElement) {
                const style = window.getComputedStyle?.(pane);
                if (!['auto', 'scroll', 'overlay'].includes(style?.['overflow' + axis])) continue;
                const max = pane[scrollSize] - pane[clientSize], before = pane[position];
                if (max <= 0) continue;
                const unit = event.deltaMode === 2 ? pane[clientSize] :
                    event.deltaMode === 1 ? parseFloat(style.lineHeight) || 16 : 1;
                const next = Math.max(0, Math.min(max, before + delta * unit));
                pane[position] = next;
                delta -= (pane[position] - before) / unit;
                if (Math.abs(delta) < 0.01 || ['contain', 'none'].includes(style['overscrollBehavior' + axis])) return;
            }
        };
        scrollAxis(event.deltaX, 'X');
        scrollAxis(event.deltaY, 'Y');
    }, { capture: true, passive: false });

    // Leave wheel scrolling to the containing pane; a focused native select can otherwise change its value.
    const scrollPastSelect = event => {
        if (event.ctrlKey || !event.deltaY) return;
        const select = event.target?.closest?.('select');
        if (select && document.activeElement === select) select.blur();
    };
    listen(document, 'wheel', scrollPastSelect, { capture: true, passive: true });
    function dispose() {
        if (disposed) return;
        endPanelResize(null, Boolean(panelDrag?.widths));
        if (saveTimer !== null || selectionPendingSave) saveNow();
        finishWidgetPageMove(null, false);
        disposed = true; if (saveTimer !== null) clearTimeout(saveTimer);
        actionConfirmation.cancel();
        clearTimeout(visibilityTimer);
        if (uiFrame !== null) cancelAnimationFrame(uiFrame);
        if (workspaceChannelTimer !== null) clearTimeout(workspaceChannelTimer);
        alignmentReplay?.capture.dispose(); resolveHistoryScope(false); resetTaskProgress();
        workspaceChannelView.dispose(); workspaceChannels.dispose();
        clearInterval(statsTimer); regularProtocolView.dispose(); commandRunner.dispose(); commandView.dispose(); sendController.stop(); sendController.dispose?.(); exportView.dispose(); widgetExportView.dispose();
        engineView.dispose(); tools.dispose(); widgets.dispose(); workspace.dispose(); probeView.closeChoices();
        python?.socket?.close();
        connectionView.dispose();
        for (const source of connectionSources.values()) dropConnectionSource(source);
        for (const id of inactiveByteRecords.keys()) releaseInactiveByteRecord(id);
        service.dispose();
        for (const cleanup of cleanups.splice(0)) cleanup();
        for (const adapter of new Set([serialAdapter, primarySource.adapter])) releaseTransport(adapter);
        return workspaceStorage.dispose();
    }
    function recoverWorkspaceView(page) {
        const layout = page.workspace;
        // A reload can finish before the debounced IndexedDB transaction commits.
        let saved;
        try {
            const raw = globalThis.sessionStorage?.getItem(WORKSPACE_RELOAD_KEY);
            if (!raw) return false;
            globalThis.sessionStorage.removeItem(WORKSPACE_RELOAD_KEY);
            saved = JSON.parse(raw);
            if (saved.pageId !== undefined && saved.pageId !== page.id || saved.pageId === undefined && pageState.version === 4)
                return false;
        } catch { return false; }
        const pending = saved.layout ?? saved;
        if (storageBlocked || !pending?.rects || pending.step !== layout.step ||
            !Number.isFinite(pending.zoom) || pending.zoom < 0.25 || pending.zoom > 5 ||
            pending.view !== undefined && !S.validWorkspaceView(pending.view)) return false;
        const ids = Object.keys(layout.rects);
        if (ids.length !== Object.keys(pending.rects).length || ids.some(id => {
            const rect = pending.rects[id];
            return !rect || ['x', 'y', 'width', 'height'].some(key => rect[key] !== layout.rects[id][key]);
        })) return false;
        if (pageState.version === 4 && [saved.activeWidgetId, saved.referenceId].every(id => id === null || ids.includes(id))) {
            pageSelections.set(page.id, saved.activeWidgetId);
            page.referenceId = saved.referenceId;
        }
        if (pending.zoom === layout.zoom && JSON.stringify(pending.view) === JSON.stringify(layout.view)) return false;
        layout.zoom = pending.zoom;
        if (pending.view === undefined) delete layout.view;
        else layout.view = pending.view;
        return true;
    }
    const recoveredView = recoverWorkspaceView(currentWorkspacePage());
    installWidgets(initial); restoring = false; setTaskProgress('config-restore'); updateStats();
    if (recoveredView) saveSoon();
    const statsTimer = setInterval(updateStats, 1000);
    S.application = { service, widgets, workspace, tools, serialAdapter, serialSources: connectionSources, sendController,
        protocolSession, regularProtocolView, commandLibrary, commandRunner, commandView, getConfig, applyConfig, dispose, exportData, exportWidgetData, updateStats, python,
        dataEngine, engineView, workspaceChannels, workspaceStorage, saveNow, saveSoon, flushConfig };
    listen(window, 'pagehide', () => {
        if (!disposed && !restoring && !storageBlocked && !widgetPageMove) {
            try {
                globalThis.sessionStorage?.setItem(WORKSPACE_RELOAD_KEY,
                    JSON.stringify({ pageId: pageState.activePageId, layout: workspace.serialize({ committed: true }),
                        activeWidgetId: widgets.activeId, referenceId: tools.referenceId }));
            }
            catch { /* Normal configuration autosave remains available. */ }
        }
        return dispose();
    });
    if (python) {
        try {
            const saved = JSON.parse(globalThis.sessionStorage?.getItem(pythonSessionKey) ?? 'null');
            if (saved && /^[\w-]{16,128}$/.test(saved.session) && /^[\w-]{16,128}$/.test(saved.instance)) {
                Object.assign(python, { session: saved.session, instance: saved.instance, base: globalThis.location.origin,
                    clearCaptureOnResume: true,
                    clearedAt: Number.isFinite(saved.clearedAt) ? saved.clearedAt : undefined });
                python.setState('offline');
            }
        } catch { /* A missing session leaves the page in Web mode. */ }
        startupBackendProbe = probePythonBackend({ startup: true }).then(() => {
            startupBackendProbe = null;
            showPythonLogin();
        });
        const timer = setInterval(probePythonBackend, 3000);
        cleanups.push(() => clearInterval(timer));
    }
    return S.application;
}
