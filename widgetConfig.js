/** Versioned workspace configuration. Runtime byte positions never enter saved settings. */
const widgetConfigUtils = typeof module !== 'undefined' ? require('./configValidation') : globalThis.SerialPlotter;
const widgetDisplayUtils = typeof module !== 'undefined' ? require('./monitorDisplay') : globalThis.SerialPlotter.MonitorDisplay;
const widgetChannelUtils = typeof module !== 'undefined' ? require('./channelOperations') : globalThis.SerialPlotter;
const widgetRegistryUtils = typeof module !== 'undefined' ? require('./channelRegistry') : globalThis.SerialPlotter;
const widgetViewportUtils = () => typeof module !== 'undefined' ? require('./widgetViewport') : globalThis.SerialPlotter.WidgetViewport;
const widgetWorkspaceUtils = () => typeof module !== 'undefined' ? require('./widgetWorkspace') : globalThis.SerialPlotter;
const widgetPoseUtils = () => typeof module !== 'undefined' ? require('./poseConfig').PoseConfig : globalThis.SerialPlotter.PoseConfig;
const widgetCommandUtils = () => typeof module !== 'undefined' ? require('./commandLibrary') : globalThis.SerialPlotter;
const widgetLimits = typeof module !== 'undefined' ? require('./projectLimits').PROJECT_LIMITS : globalThis.SerialPlotter.Limits;

const widgetSymbolUtils = () => typeof module !== 'undefined' ? require('./configSymbols') : globalThis.SerialPlotter;

const GLOBAL_DEFAULTS = {
    symbolVersion: 2,
    connType: 'serial', serialName: '主串口', serialBaud: '115200', serialData: '8', serialStop: '1', serialParity: 'none',
    microphoneDeviceId: '', microphoneChannels: '1', audioKind: 'input', audioDeviceId: '', pythonSerialPath: '', probeSettings: null,
    netHost: '127.0.0.1', netPort: '8081', netLocalPort: '', maxPoints: '60000', plotWindowSeconds: '5',
    maxRawFrameBytes: widgetLimits.defaultMaxRawFrameBytes, captureMemoryMiB: widgetLimits.maxCaptureMemoryMiB,
    captureVisibleOnly: false, rebuildHistory: true, channelsCount: '1', dataType: 'float32',
    endianness: 'little', enableHeader: false, headerHex: 'AB', enableFooter: true,
    footerHex: '00 00 80 7F', enableChecksum: false, channelNames: ['CH00001'], channelColors: [], channelDefinitions: [], channelRecords: []
};
const WAVE_DEFAULTS = {
    connectionSource: 'primary', engineSource: null, plotViewMode: 'time', plotTraceMode: 'both',
    computeWindowPoints: 0,
    plotTimeXUnit: 'samples', plotTimeXUnitExplicit: false, plotTimeFreezeXOnZoom: false, plotFreqXUnit: 'hz', xSignificantDigits: 0, ySignificantDigits: 0,
    plotFreqXScale: 'log', plotFreqYScale: 'linear', plotFftWindow: 'hann', plotFftRemoveDc: true,
    plotFftStepEnabled: false, plotFftOverlap: 50,
    plotContent: 'samples', plotMagnitudeUnit: 'db', plotDbFactor: '10', plotPhaseUnwrap: true, plotPhaseUnit: 'radians',
    plotResponseSampleRate: '1000', plotResponseTimePoints: '20', responseChannels: [], responseViewport: null,
    plotYScaleModePhase: 'auto', plotYMinPhase: String(-Math.PI), plotYMaxPhase: String(Math.PI),
    plotYScaleModeDb: 'auto', plotYMinDb: '-80', plotYMaxDb: '20',
    plotYScaleModeTime: 'auto', plotYScaleModeFreq: 'auto', plotYMinTime: '-1', plotYMaxTime: '1',
    plotYMinFreq: '0.001', plotYMaxFreq: '1', channels: [], viewport: null, exportSettings: null
};
const BYTE_DEFAULTS = {
    connectionSource: 'primary', engineSource: null, protocolFieldPaths: null, captureMode: 'hex', hexBoundary: 'idle', textEncoding: 'utf-8', textBoundary: 'idle', idleGapSeconds: '0.001', exportSettings: null
};
const LATENCY_COLUMN_WIDTHS = Object.freeze({ count: 8, min: 48, max: 65536 });
const UI_LAYOUT_DEFAULTS = { leftWidth: 268, rightWidth: 320, leftOpen: true, rightOpen: true,
    searchOpen: true, sendOpen: true, helpOpen: false, sendHeight: 200, leftSplitRatio: .5, latencyColumnWidths: null };
const copy = value => JSON.parse(JSON.stringify(value));
const isValidWidgetId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) && !['numeric', 'base'].includes(id);
const pick = (object, defaults) => Object.fromEntries(Object.keys(defaults)
    .map(key => [key, object[key] === undefined ? copy(defaults[key]) : copy(object[key])]));

function normalizeExportProfile(profile = {}) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('导出配置无效');
    const result = { direction: 'rx', encoding: 'utf-8', timestamps: false, markers: false,
        channelIndices: null, encodingEdited: false, outputEncoding: 'utf-8', textBoundary: 'records',
        textParsingEdited: false, numericFormat: null, ...profile };
    if (!['rx', 'tx', 'both'].includes(result.direction) || typeof result.encoding !== 'string' ||
        ['timestamps', 'markers', 'encodingEdited'].some(key => typeof result[key] !== 'boolean') ||
        result.channelIndices !== null && (!Array.isArray(result.channelIndices) ||
            result.channelIndices.some(index => !Number.isInteger(index) || index < 0 || index >= widgetChannelUtils.CHANNEL_LIMIT) ||
            new Set(result.channelIndices).size !== result.channelIndices.length)) throw new Error('导出配置无效');
    widgetConfigUtils.validateConfig({ textEncoding: result.encoding });
    widgetConfigUtils.validateConfig({ textEncoding: result.outputEncoding });
    if (typeof result.outputEncoding !== 'string' || typeof result.textParsingEdited !== 'boolean' ||
        !['records', 'idle', 'cr', 'lf', 'crlf', 'lfcr'].includes(result.textBoundary)) throw new Error('导出文本帧配置无效');
    if (result.numericFormat !== null) {
        if (!result.numericFormat || typeof result.numericFormat !== 'object' || Array.isArray(result.numericFormat)) throw new Error('导出数值帧配置无效');
        widgetConfigUtils.validateConfig(result.numericFormat);
        for (const key of ['dataType', 'endianness', 'channelsCount', 'headerHex', 'footerHex'])
            if (typeof result.numericFormat[key] !== 'string') throw new Error('导出数值帧参数必须完整');
        for (const key of ['enableHeader', 'enableFooter', 'enableChecksum'])
            if (typeof result.numericFormat[key] !== 'boolean') throw new Error('导出帧启用值无效');
    }
    return pick(result, { direction: 'rx', encoding: 'utf-8', timestamps: false, markers: false,
        channelIndices: null, encodingEdited: false, outputEncoding: 'utf-8', textBoundary: 'records',
        textParsingEdited: false, numericFormat: null });
}

function normalizeWidgetExportSettings(type, input) {
    if (input === null || input === undefined) return null;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('导出配置无效');
    const allowed = type === 'wave' ? ['binary', 'hex-text', 'text', 'csv'] : ['binary', 'hex-text', 'text'];
    if (!allowed.includes(input.format) || !input.formats || typeof input.formats !== 'object' || Array.isArray(input.formats) ||
        Object.keys(input.formats).some(format => !allowed.includes(format))) throw new Error('导出格式配置无效');
    return { format: input.format, formats: Object.fromEntries(allowed.map(format => {
        const profile = normalizeExportProfile(input.formats[format]);
        if (type === 'wave') profile.direction = 'rx';
        return [format, profile];
    })) };
}

function normalizeBufferExportSettings(input, defaultFormat = 'hex-text') {
    input ??= { format: defaultFormat, formats: {} };
    const allowed = ['binary', 'hex-text', 'text', 'csv'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || !allowed.includes(input.format) ||
        !input.formats || typeof input.formats !== 'object' || Array.isArray(input.formats) ||
        Object.keys(input.formats).some(format => !allowed.includes(format))) throw new Error('缓冲区导出配置无效');
    return { format: input.format, formats: Object.fromEntries(allowed.map(format => {
        const profile = normalizeExportProfile(input.formats[format]);
        if (format === 'hex-text' && input.formats[format]?.direction === undefined) profile.direction = 'both';
        if (format === 'csv') profile.direction = 'rx';
        return [format, profile];
    })) };
}

function normalizeWidgetExportPreferences(input, legacyFormat, legacyProfiles = {}) {
    const formats = ['binary', 'hex-text', 'text', 'engine-text', 'csv', 'svg', 'wavelet-csv', 'spectrogram-csv'];
    if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input) ||
        !formats.includes(input.format) || !input.formats || typeof input.formats !== 'object' ||
        Array.isArray(input.formats) || Object.keys(input.formats).some(key => !formats.includes(key))))
        throw new Error('控件导出配置无效');
    const format = input?.format ?? (legacyFormat === 'text' ? 'text' : 'csv');
    return { format, formats: Object.fromEntries(formats.map(key => {
        const options = input?.formats[key] ?? legacyProfiles[key === 'engine-text' ? 'text' : key] ?? {};
        if (options.syncStates !== undefined && typeof options.syncStates !== 'boolean') throw new Error('导出采样状态配置无效');
        const { timestamps, markers, outputEncoding } = normalizeExportProfile(options);
        return [key, { timestamps, markers, outputEncoding, syncStates: options.syncStates ?? false }];
    })) };
}

function legacyWindowPoints(settings = {}) {
    if (!settings || typeof settings !== 'object') return undefined;
    widgetConfigUtils.validateConfig({ plotWindowPoints: settings.plotWindowPoints, plotResponsePoints: settings.plotResponsePoints });
    return settings.plotContent === 'response' && settings.plotResponsePoints !== undefined
        ? settings.plotResponsePoints : settings.plotWindowPoints ?? settings.plotResponsePoints;
}

function normalizeWidgetSettings(type, settings = {}, globals = GLOBAL_DEFAULTS, restoring = false) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('控件设置无效');
    const connectionSource = settings.connectionSource ?? 'primary';
    if (typeof connectionSource !== 'string' || !(connectionSource === 'workspace' && ['wave', 'xy', 'histogram', 'wavelet'].includes(type)) &&
        !/^(?:primary|serial-[1-9]\d*)$/.test(connectionSource))
        throw new Error('控件接收来源无效');
    if (settings.engineSource !== undefined && settings.engineSource !== null &&
        (typeof settings.engineSource !== 'string' || settings.engineSource.length > 512)) throw new Error('控件数据源无效');
    if (['xy', 'histogram', 'wavelet'].includes(type)) {
        const analysis = typeof module !== 'undefined' ? require('./analysisSettings').AnalysisSettings : globalThis.SerialPlotter.AnalysisSettings;
        const input = type === 'wavelet' && !restoring && settings.viewMode === undefined
            ? { ...settings, viewMode: 'spectrogram' } : settings;
        return { ...analysis.normalize(type, input, { clamp: restoring }), engineSource: settings.engineSource ?? null, connectionSource };
    }
    if (type === 'pose') {
        const originalCount = Number(globals.channelsCount);
        const engine = new widgetChannelUtils.ChannelOperations(originalCount, globals.channelDefinitions ?? [], { names: globals.channelNames, symbolVersion: globals.symbolVersion });
        return { ...widgetPoseUtils().normalize(settings, { channelCount: engine.channelCount,
            isSignal: index => index < originalCount || engine.entries.get(index + 1)?.definition.type === 'formula' }), engineSource: settings.engineSource ?? null, connectionSource };
    }
    if (type === 'wave') {
        const result = pick(settings, WAVE_DEFAULTS);
        result.computeWindowPoints = widgetConfigUtils.parseComputeWindowPoints(result.computeWindowPoints, { clamp: restoring });
        result.plotFftOverlap = widgetConfigUtils.parseIntInRange(result.plotFftOverlap, 0, widgetLimits.maxFftOverlap, '分段重叠率');
        if (restoring && settings.plotTimeFreezeXOnZoom === undefined) result.plotTimeFreezeXOnZoom = true;
        const { normalizeAxisNumberSettings } = typeof module !== 'undefined' ? require('./plotMath') : globalThis.SerialPlotter;
        Object.assign(result, normalizeAxisNumberSettings(settings));
        result.plotResponseTimePoints = settings.plotResponseTimePoints ?? settings.plotResponsePoints ?? WAVE_DEFAULTS.plotResponseTimePoints;
        widgetConfigUtils.parseIntInRange(result.plotResponseTimePoints, 2, 65536, '系统响应时域采样点数');
        result.plotResponseTimePoints = String(result.plotResponseTimePoints);
        result.plotYMinPhase = settings.plotYMinPhase ?? (result.plotPhaseUnit === 'radians' ? String(-Math.PI) : '-180');
        result.plotYMaxPhase = settings.plotYMaxPhase ?? (result.plotPhaseUnit === 'radians' ? String(Math.PI) : '180');
        // Validate legacy per-widget counts; current settings store the count globally.
        legacyWindowPoints(settings);
        result.exportSettings = normalizeWidgetExportSettings(type, result.exportSettings);
        widgetConfigUtils.validateConfig({ channels: result.responseChannels });
        if (result.responseViewport !== null)
            result.responseViewport = widgetViewportUtils().normalizeWidgetViewport(result.responseViewport);
        Object.assign(result, widgetConfigUtils.normalizeYConfig(settings));
        if (result.viewport !== null) {
            result.viewport = widgetViewportUtils().normalizeWidgetViewport(result.viewport);
            result.viewport.time.displayCount = Math.min(result.viewport.time.displayCount, Number(globals.maxPoints));
        }
        widgetConfigUtils.validateConfig({ ...globals, ...result });
        return result;
    }
    if (type !== 'byte') throw new Error('控件类型无效');
    const result = pick(settings, BYTE_DEFAULTS);
    if (result.captureMode === 'number') result.captureMode = 'engine';
    if (result.protocolFieldPaths !== null && (!Array.isArray(result.protocolFieldPaths) ||
        result.protocolFieldPaths.some(path => typeof path !== 'string' || !path.trim()) || result.protocolFieldPaths.length > 65535))
        throw new Error('结构化字段显示配置无效');
    result.exportSettings = normalizeWidgetExportSettings(type, result.exportSettings);
    result.monitorDisplay = widgetDisplayUtils.normalizeDisplayOptions(settings.monitorDisplay ?? {});
    widgetConfigUtils.validateConfig({ ...globals, ...result });
    result.textEncoding = globals.textEncoding ?? result.textEncoding;
    result.textBoundary = globals.textBoundary ?? result.textBoundary;
    // Retain the legacy field for configuration compatibility; idle timing comes from the data engine.
    result.idleGapSeconds = BYTE_DEFAULTS.idleGapSeconds;
    return result;
}

function normalizeConnectionName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > 80) throw new Error('来源名称需为 1–80 个字符');
    return name;
}

function isSerialConnectionMode(mode) {
    return mode === 'serial' || mode === 'bridge-serial';
}

const probeVariableLimit = 128;
const probeScalarSizes = { int8: 1, uint8: 1, int16: 2, uint16: 2, int32: 4, uint32: 4, float32: 4, float64: 8 };

function normalizeProbeSettings(input = {}) {
    const { probeAdapter = 'st-link', probeSpeed = 4000, probeRate = 1000,
        probeTarget = '', probeSerial = '', probeVariables = [], probeEndian = 'little',
        probeFingerprint = '', probeRamRanges = [], probeElfPath = '' } = input;
    if (!['st-link', 'cmsis-dap', 'jlink'].includes(probeAdapter) || !['little', 'big'].includes(probeEndian) ||
        ![probeTarget, probeSerial, probeFingerprint].every(value => typeof value === 'string' && value.length <= 1024))
        throw new Error('探针连接参数无效');
    if (typeof probeElfPath !== 'string' || probeElfPath.length > 4096 || /[\x00-\x1f]/.test(probeElfPath))
        throw new Error('ELF 文件路径无效');
    const integer = (value, min, max, label) => widgetConfigUtils.parseIntInRange(value, min, max, label);
    const address = value => {
        if (typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value.trim())) value = Number(value);
        return integer(value, 0, 0xffffffff, '探针地址');
    };
    const ranges = (Array.isArray(probeRamRanges) && probeRamRanges.length <= 64) ? probeRamRanges.map(({ start, end }) => ({
        start: address(start), end: integer(end, 1, 0x100000000, 'RAM 区间终点')
    })) : null;
    if (!ranges || ranges.some(({ start, end }) => start >= end ||
        !((start >= 0x20000000 && end <= 0x40000000) || end <= 0x10000)))
        throw new Error('ELF 中的 RAM 区间无效');
    if (!Array.isArray(probeVariables) || probeVariables.length > probeVariableLimit) throw new Error('探针变量数超出范围');
    const variables = probeVariables.map(({ id, name, type, address: value, compilationUnit, fieldPath }) => {
        if (typeof id !== 'string' || id.length > 1024 || typeof name !== 'string' || !name.length || name.length > 1024 ||
            !Object.hasOwn(probeScalarSizes, type)) throw new Error('探针变量类型或名称无效');
        return { id, name, address: address(value), type,
            ...(typeof compilationUnit === 'string' && { compilationUnit: compilationUnit.slice(0, 1024) }),
            ...(typeof fieldPath === 'string' && { fieldPath: fieldPath.slice(0, 1024) }) };
    });
    if (new Set(variables.map(value => value.id)).size !== variables.length) throw new Error('探针变量重复');
    return { probeAdapter, probeSpeed: integer(probeSpeed, 1, 50000, 'SWD 速率'),
        probeRate: integer(probeRate, 1, 10000, '目标采样率'), probeTarget: probeTarget.trim(), probeSerial: probeSerial.trim(),
        probeVariables: variables, probeEndian, probeFingerprint, probeElfPath: probeElfPath.trim(), probeRamRanges: ranges };
}

function normalizeConnectionSettings(input) {
    const { mode = 'serial', baudRate = GLOBAL_DEFAULTS.serialBaud, dataBits = GLOBAL_DEFAULTS.serialData,
        stopBits = GLOBAL_DEFAULTS.serialStop, parity = GLOBAL_DEFAULTS.serialParity, host = GLOBAL_DEFAULTS.netHost,
        port = GLOBAL_DEFAULTS.netPort, localPort = GLOBAL_DEFAULTS.netLocalPort, timeOffsetMs = 0 } = input;
    const name = normalizeConnectionName(input.name);
    widgetConfigUtils.validateConfig({ connType: mode, serialBaud: baudRate, serialData: String(dataBits),
        serialStop: String(stopBits), serialParity: parity });
    if (!['string', 'number'].includes(typeof timeOffsetMs) || String(timeOffsetMs).trim() === '' ||
        !Number.isSafeInteger(Number(timeOffsetMs))) throw new Error('对齐偏移必须为整数毫秒');
    const result = { name, mode, baudRate: Number(baudRate), dataBits: Number(dataBits), stopBits: Number(stopBits),
        parity, host: typeof host === 'string' ? host.trim() : '', port: String(port).trim(),
        localPort: String(localPort).trim(), timeOffsetMs: Number(timeOffsetMs) };
    if (mode === 'microphone') {
        const { microphoneDeviceId = '', microphoneChannels = 1, audioKind = 'input', audioDeviceId = '' } = input;
        if (!['input', 'output'].includes(audioKind) || typeof audioDeviceId !== 'string' || audioDeviceId.length > 512)
            throw new Error('音频采集类型或设备标识无效');
        result.audioKind = audioKind; result.audioDeviceId = audioDeviceId;
        if (typeof microphoneDeviceId !== 'string' || microphoneDeviceId.length > 512)
            throw new Error('麦克风设备标识无效');
        result.microphoneDeviceId = microphoneDeviceId;
        result.microphoneChannels = widgetConfigUtils.parseIntInRange(microphoneChannels, 1, 32, '麦克风声道数');
    } else if (mode === 'probe') Object.assign(result, normalizeProbeSettings(input));
    else if (isSerialConnectionMode(mode)) {
        if (input.pythonSerialPath !== undefined) {
            if (typeof input.pythonSerialPath !== 'string' || input.pythonSerialPath.length > 512)
                throw new Error('系统串口标识无效');
            result.pythonSerialPath = input.pythonSerialPath;
        }
    } else widgetConfigUtils.parsePort(result.port);
    if ((mode === 'tcp-client' || mode === 'udp') && !result.host) throw new Error('请输入远端地址');
    if (mode === 'udp' && result.localPort) widgetConfigUtils.parsePort(result.localPort);
    return result;
}

function normalizeConnectionSource(input) {
    // Preserve stored IDs so changing the transport keeps widget, send and export bindings.
    if (!input || typeof input.id !== 'string' || !/^serial-(?:[2-9]|[1-9]\d+)$/.test(input.id))
        throw new Error('接收来源编号无效');
    return { id: input.id, ...normalizeConnectionSettings(input) };
}

function serialSourceGlobals(globals, entry) {
    return { ...globals, channelsCount: String(entry.channelCount),
        channelNames: [...(entry.channelNames ?? [])], channelColors: [...(entry.channelColors ?? [])],
        channelDefinitions: [...(entry.channelDefinitions ?? [])], channelRecords: [...(entry.channelRecords ?? [])] };
}

function reconcileMappedChannelMetadata(workspace, sources) {
    const normalize = widgetRegistryUtils.normalizeChannelName;
    const counts = names => {
        const result = new Map();
        for (const name of names) {
            const key = normalize(name);
            result.set(key, (result.get(key) ?? 0) + 1);
        }
        return result;
    };
    const replace = (used, before, after) => {
        const key = normalize(before);
        used.set(key, used.get(key) - 1);
        used.set(after, (used.get(after) ?? 0) + 1);
    };
    const globalNames = counts(workspace.channelNames);
    const catalogs = new Map([...sources].map(([id, source]) => [id, {
        source,
        records: new Map(source.channelRecords.map(record => [record.id, record])),
        names: counts(source.channelRecords.map(record => record.name))
    }]));
    for (const [index, mapping] of workspace.mappings.entries()) {
        const catalog = catalogs.get(mapping.sourceId), record = catalog.records.get(mapping.channelId);
        const local = record.name, global = workspace.channelNames[index];
        if (local !== global) {
            // Recover saved source edits, keeping a global-only alias when the
            // source still uses its generated channel label.
            const name = [local, global].map(normalize).find(candidate => !widgetRegistryUtils.channelNameError(candidate) &&
                (globalNames.get(candidate) ?? 0) <= Number(candidate === normalize(global)) &&
                (catalog.names.get(candidate) ?? 0) <= Number(candidate === normalize(local)));
            if (name !== undefined) {
                replace(globalNames, global, name);
                replace(catalog.names, local, name);
                workspace.channelNames[index] = name;
                record.name = catalog.source.channelNames[record.number - 1] = name;
            }
        }
        mapping.name = workspace.channelNames[index];
        const colors = catalog.source.channelColors, localIndex = record.number - 1;
        const globalColor = workspace.channelColors[index];
        // The original mapping color identifies a saved edit in either catalog.
        const globalEdited = globalColor.toLowerCase() !== mapping.color.toLowerCase();
        const color = (globalEdited ? globalColor : colors[localIndex] ?? globalColor).toLowerCase();
        while (colors.length < localIndex) colors.push(widgetLimits.defaultChannelColors[colors.length % widgetLimits.defaultChannelColors.length]);
        colors[localIndex] = workspace.channelColors[index] = mapping.color = color;
    }
}

function normalizeConnectionSources(input = { nextNumber: 2, entries: [] }, globals, engineApi) {
    if (!input || !Array.isArray(input.entries) || !Number.isSafeInteger(input.nextNumber) || input.nextNumber < 2)
        throw new Error('接收来源配置无效');
    const entries = input.entries.map(entry => {
        const settings = normalizeConnectionSource(entry);
        const channelCount = Math.max(settings.microphoneChannels ?? probeChannelCount(settings) ?? 1,
            widgetConfigUtils.parseIntInRange(entry.channelCount ?? globals.channelsCount, 1, 65535, '来源通道数'));
        const local = { ...globals, channelsCount: String(channelCount),
            channelNames: entry.channelNames ?? [], channelColors: entry.channelColors ?? [],
            channelDefinitions: entry.channelDefinitions ?? [], channelRecords: entry.channelRecords ?? [] };
        normalizeChannelConfiguration(local, 2);
        const engine = engineApi.normalizeDataEngine(entry.engine === undefined ? { mode: 'Raw_Data' } : entry.engine, local);
        if (Number(engine.array.channelsCount) > channelCount) throw new Error('数组通道数超出来源的通道目录');
        const rebuildHistory = entry.rebuildHistory ?? globals.rebuildHistory;
        if (typeof rebuildHistory !== 'boolean') throw new Error('来源重建历史开关无效');
        return { ...settings, channelCount, channelNames: local.channelNames, channelColors: local.channelColors,
            channelDefinitions: local.channelDefinitions, channelRecords: local.channelRecords, rebuildHistory, engine };
    });
    const ids = new Set(entries.map(entry => entry.id));
    if (ids.size !== entries.length || entries.some(entry => Number(entry.id.slice(7)) >= input.nextNumber))
        throw new Error('接收来源编号重复或超出分配范围');
    const bindings = input.bindings ?? [];
    if (!Array.isArray(bindings)) throw new Error('串口端口绑定无效');
    const bound = new Set();
    const normalizedBindings = bindings.map(binding => {
        if (!binding || binding.id !== 'primary' && !ids.has(binding.id) || bound.has(binding.id) ||
            ![binding.usbVendorId, binding.usbProductId].every(value => Number.isInteger(value) && value >= 0 && value <= 65535) ||
            binding.ambiguous !== undefined && typeof binding.ambiguous !== 'boolean') throw new Error('串口端口绑定无效');
        bound.add(binding.id);
        return { id: binding.id, usbVendorId: binding.usbVendorId, usbProductId: binding.usbProductId, ambiguous: binding.ambiguous === true };
    });
    const bridgeBindings = input.bridgeBindings ?? [];
    if (!Array.isArray(bridgeBindings)) throw new Error('Bridge 串口绑定无效');
    const bridgeIds = new Set(), bridgePaths = new Set();
    const normalizedBridgeBindings = bridgeBindings.map(binding => {
        if (!binding || (binding.id !== 'primary' && !ids.has(binding.id)) || bridgeIds.has(binding.id) ||
            typeof binding.path !== 'string' || !binding.path || binding.path.length > 512 || bridgePaths.has(binding.path) ||
            typeof binding.identity !== 'string' || !/^[0-9a-f]{64}$/.test(binding.identity))
            throw new Error('Bridge 串口绑定无效或端口重复');
        bridgeIds.add(binding.id); bridgePaths.add(binding.path);
        return { id: binding.id, path: binding.path, identity: binding.identity };
    });
    const sourceIds = ['primary', ...ids], available = new Set(sourceIds);
    if (input.order !== undefined && (!Array.isArray(input.order) || input.order.some(id => typeof id !== 'string')))
        throw new Error('通讯来源排序无效');
    const order = [...new Set([...(input.order ?? []).filter(id => available.has(id)), ...sourceIds])];
    const sidebarWidth = input.sidebarWidth ?? widgetLimits.defaultSourceSidebarWidth;
    if (!Number.isInteger(sidebarWidth) || sidebarWidth < widgetLimits.minSourceSidebarWidth || sidebarWidth > widgetLimits.maxSourceSidebarWidth)
        throw new Error('通讯来源栏宽无效');
    return { nextNumber: input.nextNumber, entries, bindings: normalizedBindings, bridgeBindings: normalizedBridgeBindings,
        order, sidebarWidth };
}

function normalizeChannelConfiguration(globals, symbolVersion) {
    if (!Array.isArray(globals.channelNames) || globals.channelNames.some(name => typeof name !== 'string'))
        throw new Error('通道名称无效');
    if (!Array.isArray(globals.channelColors) || globals.channelColors.some(color =>
        typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) throw new Error('通道颜色无效');
    globals.channelColors = [...globals.channelColors];
    if (!Array.isArray(globals.channelDefinitions)) throw new Error('通道运算配置无效');
    if (!Array.isArray(globals.channelRecords) || globals.channelRecords.length > 65535) throw new Error('通道身份记录无效');
    const stableIds = new Set(), stableNumbers = new Set();
    for (const entry of globals.channelRecords) {
        if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 240 ||
            !Number.isInteger(entry.number) || entry.number < 1 || entry.number > 65535 ||
            stableIds.has(entry.id) || stableNumbers.has(entry.number)) throw new Error('通道稳定身份或编号重复、无效');
        stableIds.add(entry.id); stableNumbers.add(entry.number);
    }
    const operations = new widgetChannelUtils.ChannelOperations(Number(globals.channelsCount), globals.channelDefinitions, { names: globals.channelNames, symbolVersion });
    globals.channelDefinitions = operations.definitions;
    const registry = new widgetRegistryUtils.ChannelRegistry({ rawCount: Number(globals.channelsCount), definitions: globals.channelDefinitions, names: globals.channelNames, channels: globals.channelRecords });
    globals.channelRecords = registry.toJSON();
    globals.channelNames = globals.channelNames.map((name, index) => /^CH0*\d+$/.test(name) && Number(name.slice(2)) === index + 1 ? `CH${String(index + 1).padStart(5, '0')}` : name);
}

function normalizeWorkspaceLayout(input, ids) {
    const workspace = copy(input ?? { step: 10, rects: {} });
    if (workspace.zoom === undefined) workspace.zoom = 1;
    if (!Number.isFinite(workspace.zoom) || workspace.zoom < 0.25 || workspace.zoom > 5)
        throw new Error('工作区缩放比例需在 25%–500% 之间');
    workspace.zoom = Math.round(workspace.zoom * 100) / 100;
    if (workspace.view !== undefined && !widgetWorkspaceUtils().validWorkspaceView(workspace.view))
        throw new Error('工作区视图位置无效');
    if (![10, 20, 40].includes(workspace.step) || !workspace.rects || typeof workspace.rects !== 'object' || Array.isArray(workspace.rects))
        throw new Error('工作区布局无效');
    const rects = [];
    for (const [id, rect] of Object.entries(workspace.rects)) {
        if (!ids.has(id) || !rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]) && rect[key] <= 1e7) ||
            rect.x < 0 || rect.y < 0 || rect.width < 100 || rect.height < 100) throw new Error('控件位置或尺寸无效');
        if (rects.some(other => rect.x < other.x + other.width && rect.x + rect.width > other.x &&
            rect.y < other.y + other.height && rect.y + rect.height > other.y)) throw new Error('控件布局不能重叠');
        rects.push(rect);
    }
    return workspace;
}

function normalizeWorkspacePages(config) {
    if (!Array.isArray(config.pages) || !config.pages.length) throw new Error('页面列表无效');
    const pageIds = new Set();
    for (const page of config.pages) {
        if (!page || !isValidWidgetId(page.id) || pageIds.has(page.id) ||
            typeof page.name !== 'string' || !page.name.trim() || !Array.isArray(page.widgets))
            throw new Error('页面编号、名称或控件列表无效');
        pageIds.add(page.id);
    }
    const { version, activePageId, pages, ...shared } = config;
    if (!pageIds.has(activePageId)) throw new Error('当前页面无效');
    const { workspace, widgets, ...normalized } = validateWorkspaceConfig({
        ...shared, version: 3, widgets: pages.flatMap(page => page.widgets)
    });
    let start = 0;
    const normalizedPages = pages.map(page => {
        const items = widgets.slice(start, start + page.widgets.length);
        start += items.length;
        const ids = new Set(items.map(widget => widget.id)), referenceId = page.referenceId ?? null;
        if (referenceId !== null && !ids.has(referenceId)) throw new Error('页面搜索引用了其他页面的控件');
        return { id: page.id, name: page.name.trim(), widgets: items,
            workspace: normalizeWorkspaceLayout(page.workspace, ids), referenceId };
    });
    return { ...normalized, version, activePageId, pages: normalizedPages };
}

function validateWorkspaceConfig(config) {
    if (config?.version === 4) return normalizeWorkspacePages(config);
    if (!config || ![2, 3].includes(config.version) || !config.global || typeof config.global !== 'object' ||
        Array.isArray(config.global) || !Array.isArray(config.widgets))
        throw new Error('工作区配置版本或结构无效');
    if (config.global.symbolVersion !== undefined && config.global.symbolVersion !== 2) throw new Error('通道符号版本无效');
    const globals = pick(config.global, GLOBAL_DEFAULTS);
    globals.serialName = normalizeConnectionName(globals.serialName);
    const legacyText = config.widgets.find(widget => widget?.type === 'byte' && widget.settings?.captureMode === 'text') ??
        config.widgets.find(widget => widget?.type === 'byte');
    globals.textEncoding = config.global.textEncoding ?? legacyText?.settings?.textEncoding ?? 'utf-8';
    globals.textBoundary = config.global.textBoundary ?? legacyText?.settings?.textBoundary ?? 'idle';
    const windowPoints = config.global.plotWindowSeconds === undefined ? config.global.plotWindowPoints ??
        legacyWindowPoints(config.widgets.find(widget => widget?.type === 'wave')?.settings) : undefined;
    widgetConfigUtils.validateConfig({ plotWindowPoints: windowPoints });
    globals.plotWindowSeconds = String(widgetConfigUtils.parsePlotWindowSeconds(globals.plotWindowSeconds));
    widgetConfigUtils.validateConfig(globals);
    if (globals.probeSettings != null || globals.connType === 'probe')
        globals.probeSettings = normalizeProbeSettings(globals.probeSettings ?? {});
    if (globals.connType === 'microphone') {
        const microphone = normalizeConnectionSettings({ mode: 'microphone', name: globals.serialName,
            microphoneDeviceId: globals.microphoneDeviceId, microphoneChannels: globals.microphoneChannels,
            audioKind: globals.audioKind, audioDeviceId: globals.audioDeviceId });
        globals.channelsCount = String(Math.max(Number(globals.channelsCount), microphone.microphoneChannels));
    } else if (globals.connType === 'probe') {
        globals.channelsCount = String(Math.max(Number(globals.channelsCount), probeChannelCount({ mode: 'probe', ...globals.probeSettings })));
    }
    if (!Number.isSafeInteger(globals.maxRawFrameBytes) || globals.maxRawFrameBytes < 64 || globals.maxRawFrameBytes > 64 * 1024 * 1024)
        throw new Error('原始帧分段上限需为 64–67108864 字节的整数');
    normalizeChannelConfiguration(globals, config.global.symbolVersion);
    const engineApi = typeof module !== 'undefined' ? require('./dataEngine') : globalThis.SerialPlotter;
    const serialSources = normalizeConnectionSources(config.serialSources, globals, engineApi);
    const connectionById = new Map(serialSources.entries.map(entry => [entry.id, entry]));
    const workspaceApi = typeof module !== 'undefined' ? require('./workspaceChannels') : globalThis.SerialPlotter;
    const workspaceChannels = workspaceApi.normalizeWorkspaceChannels(config.workspaceChannels);
    const sourceRecords = new Map([['primary', globals.channelRecords], ...serialSources.entries.map(entry => [entry.id, entry.channelRecords])]);
    const sourceChannels = new Map([...sourceRecords].map(([id, records]) =>
        [id, new Map(records.filter(record => record.type === 'raw').map(record => [record.id, record.number]))]));
    for (const [id, timing] of Object.entries(workspaceChannels.timebases)) {
        if (!sourceChannels.has(id)) throw new Error('来源时间基准引用了不存在的来源');
        workspaceChannels.timebases[id] = {
            ...timing, mode: timing.mode === 'fixed' ? 'fixed' : 'receive',
            sequenceChannelId: null, timestampChannelId: null, sequenceWrap: null, timestampWrap: null
        };
    }
    for (const mapping of workspaceChannels.mappings) {
        if (sourceChannels.get(mapping.sourceId)?.get(mapping.channelId) !== mapping.number)
            throw new Error('全局通道引用了不存在的来源通道');
    }
    if (workspaceChannels.mappings.length) reconcileMappedChannelMetadata(workspaceChannels,
        new Map([['primary', globals], ...connectionById]));
    const ids = new Set();
    const widgets = config.widgets.map(widget => {
        if (!widget || !isValidWidgetId(widget.id) || ids.has(widget.id)) throw new Error('控件编号无效或重复');
        if (!['wave', 'byte', 'pose', 'xy', 'histogram', 'wavelet'].includes(widget.type) || typeof widget.title !== 'string' || !widget.title.trim())
            throw new Error('控件类型或标题无效');
        ids.add(widget.id);
        if (widget.settings?.engineSource !== undefined && widget.settings.engineSource !== null &&
            (typeof widget.settings.engineSource !== 'string' || widget.settings.engineSource.length > 512)) throw new Error('控件数据源无效');
        const sourceId = widget.settings?.connectionSource ?? 'primary', entry = connectionById.get(sourceId);
        if (sourceId === 'workspace' ? !workspaceChannels.mappings.length || ['byte', 'pose'].includes(widget.type) :
            sourceId !== 'primary' && !entry)
            throw new Error('控件引用了不存在的接收来源');
        return { id: widget.id, type: widget.type, title: widget.title,
            settings: normalizeWidgetSettings(widget.type, widget.settings, entry ? serialSourceGlobals(globals, entry) : globals, true) };
    });
    const workspace = normalizeWorkspaceLayout(config.workspace, ids);
    if (config.tools !== undefined && (!config.tools || typeof config.tools !== 'object' || Array.isArray(config.tools)))
        throw new Error('工具设置无效');
    const tools = copy(config.tools ?? {});
    for (const key of ['sourceId', 'referenceId', 'exportSourceId', 'exportRecordSourceId', 'exportCsvSourceId'])
        if (tools[key] !== undefined && tools[key] !== null && typeof tools[key] !== 'string') throw new Error('工具数据来源无效');
    const exported = tools.exportSettings;
    if (exported !== undefined) {
        if (!exported || typeof exported !== 'object' || Array.isArray(exported) ||
            !['binary', 'hex-text', 'text', 'csv'].includes(exported.format) || !['rx', 'tx', 'both'].includes(exported.direction) ||
            !Array.isArray(exported.channelIndices) || exported.channelIndices.some(index => !Number.isInteger(index) || index < 0 || index >= widgetChannelUtils.CHANNEL_LIMIT) ||
            new Set(exported.channelIndices).size !== exported.channelIndices.length ||
            ['timestamps', 'markers'].some(key => typeof exported[key] !== 'boolean') ||
            (exported.encodingEdited !== undefined && typeof exported.encodingEdited !== 'boolean')) throw new Error('导出设置无效');
        widgetConfigUtils.validateConfig({ textEncoding: exported.encoding });
        if (typeof exported.encoding !== 'string') throw new Error('导出字符集无效');
        const target = widgets.find(widget => widget.id === tools.exportSourceId) ??
            widgets.find(widget => tools.exportSourceId === 'numeric' ? widget.type === 'wave' :
                tools.exportSourceId === 'base' && widget.type === 'byte');
        if (target && target.settings.exportSettings === null && (target.type === 'wave' || exported.format !== 'csv')) {
            const { format, ...profile } = exported;
            target.settings.exportSettings = normalizeWidgetExportSettings(target.type, { format, formats: { [format]: profile } });
        }
    }
    const legacyId = tools.exportSourceId ?? tools.sourceId;
    const legacyWidget = widgets.find(widget => widget.id === legacyId);
    if (tools.exportProfiles !== undefined && (!tools.exportProfiles || typeof tools.exportProfiles !== 'object' || Array.isArray(tools.exportProfiles)))
        throw new Error('缓冲区导出配置无效');
    const profiles = tools.exportProfiles ?? {};
    for (const [id, profile] of Object.entries(profiles)) {
        if (!['numeric', 'base'].includes(id) && !isValidWidgetId(id) && !/^engine:[^\u0000-\u001f\u007f]{1,512}$/u.test(id)) throw new Error('导出数据来源无效');
        if (profile === null) throw new Error('缓冲区导出配置无效');
        profiles[id] = normalizeBufferExportSettings(profile);
    }
    const numericLegacy = legacyWidget?.type === 'wave' ? legacyWidget : widgets.find(widget => widget.type === 'wave');
    if (!Object.hasOwn(profiles, 'numeric')) profiles.numeric = normalizeBufferExportSettings(numericLegacy?.settings.exportSettings, 'csv');
    if (!Object.hasOwn(profiles, 'base')) profiles.base = normalizeBufferExportSettings(null);
    for (const widget of widgets) if (widget.type === 'byte' && !Object.hasOwn(profiles, widget.id))
        Object.defineProperty(profiles, widget.id, { enumerable: true, configurable: true, writable: true,
            value: normalizeBufferExportSettings(widget.settings.exportSettings, widget.settings.captureMode === 'number' ? 'csv' :
                widget.settings.captureMode === 'text' ? 'text' : 'hex-text') });
    tools.exportSourceId = tools.exportSourceId === null ? null : legacyWidget?.type === 'wave' ? 'numeric' : legacyId ?? 'numeric';
    if (exported && !tools.exportProfiles && ['numeric', 'base'].includes(tools.exportSourceId)) {
        const { format, ...profile } = exported;
        profiles[tools.exportSourceId] = normalizeBufferExportSettings({ format, formats: { [format]: profile } });
    }
    tools.exportProfiles = profiles;
    tools.exportFormat ??= profiles[tools.exportSourceId]?.format ?? 'hex-text';
    if (!['binary', 'hex-text', 'text', 'csv'].includes(tools.exportFormat)) throw new Error('导出格式无效');
    if (tools.exportRecordSourceId === undefined)
        tools.exportRecordSourceId = tools.exportFormat === 'csv' ? 'base' : tools.exportSourceId;
    tools.exportCsvSourceId ??= 'numeric';
    tools.widgetExport = normalizeWidgetExportPreferences(tools.widgetExport, tools.exportFormat,
        profiles[tools.exportFormat === 'csv' ? tools.exportCsvSourceId : tools.exportRecordSourceId]?.formats);
    const nextNumber = config.nextNumber ?? widgets.length + 1;
    if (!Number.isSafeInteger(nextNumber) || nextNumber < 1) throw new Error('控件序号无效');
    if (config.send !== undefined && (!config.send || typeof config.send !== 'object' || Array.isArray(config.send)))
        throw new Error('发送设置无效');
    const send = { interval: '0', unit: 's', mode: 'hex', tab: 'regular', connectionSource: 'primary', ...config.send };
    if (!['hex', 'text', 'protocol'].includes(send.mode) || !['s', 'hz'].includes(send.unit) ||
        !['string', 'number'].includes(typeof send.interval) || String(send.interval).trim() === '' ||
        !Number.isFinite(Number(send.interval)) || Number(send.interval) < 0 || !['regular', 'commands'].includes(send.tab))
        throw new Error('发送模式、间隔或单位无效');
    if (send.connectionSource !== 'primary' && !connectionById.has(send.connectionSource)) throw new Error('发送目标连接无效');
    send.commands = widgetCommandUtils().normalizeCommands(send.commands);
    if (send.protocol !== undefined) send.protocol = (typeof module !== 'undefined' ? require('./protocolSendView') : globalThis.SerialPlotter).normalizeProtocolCommand(send.protocol);
    if (!globals.channelColors.length) {
        const colors = widgets.find(widget => widget.type === 'wave' &&
            widget.settings.connectionSource === 'primary')?.settings.channels ?? [];
        globals.channelColors = colors.map(channel => channel.color ?? '#ff0000');
    }
    if (config.uiLayout !== undefined && (!config.uiLayout || typeof config.uiLayout !== 'object' || Array.isArray(config.uiLayout)))
        throw new Error('界面布局配置无效');
    const uiLayout = pick(config.uiLayout ?? {}, UI_LAYOUT_DEFAULTS);
    if (['leftWidth', 'rightWidth'].some(key => !Number.isFinite(uiLayout[key]) || uiLayout[key] < 240 || uiLayout[key] > 700) ||
        ['leftOpen', 'rightOpen', 'searchOpen', 'sendOpen', 'helpOpen'].some(key => typeof uiLayout[key] !== 'boolean') ||
        !Number.isFinite(uiLayout.leftSplitRatio) || uiLayout.leftSplitRatio <= 0 || uiLayout.leftSplitRatio >= 1 ||
        !Number.isFinite(uiLayout.sendHeight) || uiLayout.sendHeight < 160 || uiLayout.sendHeight > 1e7)
        throw new Error('界面布局尺寸或收起状态无效');
    const widths = uiLayout.latencyColumnWidths;
    if (widths !== null && (!Array.isArray(widths) || widths.length !== LATENCY_COLUMN_WIDTHS.count ||
        widths.some(width => !Number.isFinite(width) || width < LATENCY_COLUMN_WIDTHS.min || width > LATENCY_COLUMN_WIDTHS.max)))
        throw new Error('界面布局的延迟诊断列宽无效');
    const migration = widgetSymbolUtils().migrateEngineSymbols(config.dataEngine);
    const dataEngine = engineApi.normalizeDataEngine(migration.settings, globals);
    if (windowPoints !== undefined) {
        const timing = workspaceChannels.timebases.primary;
        const rate = globals.connType === 'microphone' ? widgetLimits.microphoneSampleRate :
            dataEngine.mode === 'Self_Defined_Frame' ? dataEngine.synchronization.sampleRate :
                timing?.mode === 'fixed' ? timing.sampleRate : widgetLimits.referenceSampleRate;
        globals.plotWindowSeconds = String(Math.min(Number(windowPoints), Number(globals.maxPoints)) / rate);
    }
    if (send.protocol) send.protocol = widgetSymbolUtils().migrateCommandSymbols(send.protocol, migration.renamesByProtocol);
    const migrateCommands = nodes => nodes.forEach(node => {
        if (node.protocol) node.protocol = widgetSymbolUtils().migrateCommandSymbols(node.protocol, migration.renamesByProtocol);
        if (node.children) migrateCommands(node.children);
    });
    migrateCommands(send.commands);
    for (const widget of widgets) if (widget.settings.protocolFieldPaths) {
        const renames = [...migration.renamesByProtocol.values()].flat();
        widget.settings.protocolFieldPaths = widget.settings.protocolFieldPaths.map(path => widgetSymbolUtils().migrateSymbolPath(path, renames));
    }
    if (serialSources.entries.some(entry => ids.has(entry.id))) throw new Error('接收来源与控件编号重复');
    return { version: 3, global: globals, widgets, workspace, nextNumber, tools, send, uiLayout, dataEngine, serialSources, workspaceChannels };
}

function migrateWorkspaceConfig(legacy, legacyLayout) {
    if ([2, 3, 4].includes(legacy?.version)) return validateWorkspaceConfig(legacy);
    if (legacy?.version !== undefined) throw new Error('工作区配置版本无效');
    if (legacy === null || legacy === undefined) return validateWorkspaceConfig({
        version: 2, global: GLOBAL_DEFAULTS, dataEngine: { mode: 'Raw_Data' },
        widgets: [], workspace: { step: 10, rects: {} }, nextNumber: 1, uiLayout: { helpOpen: true }
    });
    widgetConfigUtils.validateConfig(legacy);
    const legacyDefaults = { ...GLOBAL_DEFAULTS, maxPoints: '1000', captureMemoryMiB: 4096,
        enableHeader: true, enableFooter: false, footerHex: '0D 0A' };
    const globals = { ...pick(legacy, legacyDefaults), symbolVersion: legacy.symbolVersion,
        channelNames: legacy.channels?.map((channel, index) => channel.name ?? `CH${String(index + 1).padStart(5, '0')}`) ?? ['CH00001'] };
    const legacyPoints = Math.min(Number(legacyWindowPoints(legacy) ?? 1000), Number(globals.maxPoints));
    globals.plotWindowSeconds = String(legacy.plotWindowSeconds ?? legacyPoints / widgetLimits.referenceSampleRate);
    const waveSettings = {
        plotResponseTimePoints: legacy.plotResponseTimePoints ?? legacy.plotResponsePoints ?? String(legacyPoints),
        plotResponseSampleRate: '0', ...legacy
    };
    const widgets = [
        { id: 'wave-1', type: 'wave', title: '波形 1', settings: waveSettings },
        { id: 'byte-1', type: 'byte', title: '字节流 1', settings: { ...BYTE_DEFAULTS, ...pick(legacy, BYTE_DEFAULTS),
            captureMode: legacy.captureMode ?? 'number', monitorDisplay: legacy.monitorDisplay ?? {} } }
    ];
    const oldRects = legacyLayout?.layouts?.both?.rects;
    const rects = oldRects ? { 'wave-1': oldRects.wave, 'byte-1': oldRects.byte } : {};
    return validateWorkspaceConfig({ version: 2, global: globals, widgets,
        workspace: { step: legacyLayout?.step ?? 10, rects }, nextNumber: 2,
        uiLayout: { helpOpen: Object.keys(legacy).length === 0 },
        tools: { sourceId: 'byte-1', referenceId: 'byte-1', exportSourceId: 'numeric' } });
}

function probeChannelCount(settings) {
    return settings.mode === 'probe' ? settings.probeVariables?.length || 1 : null;
}

const WidgetConfig = { GLOBAL_DEFAULTS, WAVE_DEFAULTS, BYTE_DEFAULTS, LATENCY_COLUMN_WIDTHS, normalizeProbeSettings, probeChannelCount, probeScalarSizes, probeVariableLimit,
    isValidWidgetId, isSerialConnectionMode, normalizeConnectionSettings, normalizeConnectionSource, serialSourceGlobals, normalizeWidgetExportSettings, normalizeBufferExportSettings, normalizeWidgetSettings, validateWorkspaceConfig, migrateWorkspaceConfig };
globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.WidgetConfig = WidgetConfig;
if (typeof module !== 'undefined') module.exports = WidgetConfig;
