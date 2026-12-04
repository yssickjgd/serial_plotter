/** Settings shared by the analysis inspectors, workspace files and plot views. */
(function (root) {
    const S = root.SerialPlotter ??= {};
    const limits = typeof module !== 'undefined' ? require('./projectLimits').PROJECT_LIMITS : S.Limits;
    const fftWindows = typeof module !== 'undefined' ? require('./spectrum').FFT_WINDOWS : S.FFT_WINDOWS;
    const { normalizeAxisNumberSettings } = typeof module !== 'undefined' ? require('./plotMath') : S;
    const { parseComputeWindowPoints } = typeof module !== 'undefined' ? require('./configValidation') : S;
    const { waveletSupportsPhase, waveletMaxFrequencyRows, waveletTimeStrides } = typeof module !== 'undefined' ? require('./wavelet') : S;
    const maxBins = limits.maxPlotWindowPoints;
    const [maxWaveletTimeStride] = waveletTimeStrides(limits.maxPoints);
    const colors = limits.defaultChannelColors;
    const { maxFftOverlap } = limits;
    const defaultFftOverlap = 50, defaultManualStftOverlap = 75;
    const effectiveStftOverlap = ({ stftOverlap = defaultManualStftOverlap,
        stftStepEnabled = stftOverlap !== defaultManualStftOverlap }) => stftStepEnabled ? stftOverlap : 0;
    function spectrumSegmentSize(windowPoints, overlap) {
        let size = 8;
        for (let next = 2 * size; next <= windowPoints; next *= 2) {
            const hop = next - Math.floor(next * overlap / 100);
            if (next + hop > windowPoints) break;
            size = next;
        }
        return size;
    }
    function spectrumYRangeKey(settings) {
        return settings.viewMode === 'gain' && settings.gainUnit.startsWith('db') ? 'gainDbY' : settings.viewMode + 'Y';
    }

    function requireValue(ok, message) {
        if (!ok) throw new Error(message);
    }
    function object(value) {
        requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), '分析设置必须为对象');
    }
    function choice(value, choices, label) {
        requireValue(choices.includes(value), label + '无效');
        return value;
    }
    function flag(value) {
        requireValue(typeof value === 'boolean', '开关值必须为 Boolean 值');
        return value;
    }
    function channel(value) {
        requireValue(value === null || Number.isInteger(value) && value >= 0 && value < limits.maxTotalChannels, '通道编号超出范围');
        return value;
    }
    function range(min, max, label) {
        requireValue(Number.isFinite(min) && Number.isFinite(max) && min < max, label + '需要两个递增的有限数值');
    }
    function equalEdges(min, max, count) {
        range(min, max, '等宽区间');
        requireValue(Number.isInteger(count) && count >= 1 && count <= maxBins, '区间数必须是 1 至 ' + maxBins + ' 的整数');
        const span = max - min, result = [min];
        const exactStep = Number.isSafeInteger(min) && Number.isSafeInteger(max) && Number.isSafeInteger(span) && span % count === 0
            ? span / count : 0;
        for (let i = 1; i < count; i++) {
            const t = i / count;
            const edge = exactStep ? min + exactStep * i :
                Number.isFinite(span) ? min + span * t : min * (1 - t) + max * t;
            requireValue(edge > result[i - 1] && edge < max, '相邻区间边界重合，请减少区间数或扩大范围');
            result.push(edge);
        }
        result.push(max);
        return result;
    }
    function legacyClosure(sides, length, edges) {
        if (sides === undefined) return undefined;
        requireValue(Array.isArray(sides) && sides.length === length, '旧区间边界归属配置无效');
        let finiteCount = 0, allLeft = true;
        for (let i = 0; i < length; i++) {
            choice(sides[i], ['left', 'right'], '边界归属');
            if (edges && !Number.isFinite(Number(edges[i]))) continue;
            finiteCount++;
            if (sides[i] !== 'left') allLeft = false;
        }
        return finiteCount && allLeft ? 'rightClosed' : 'leftClosed';
    }
    function normalizeXY({ pairs = [{}], viewMode = 'trajectory', traceMode = 'both', equalAspect = true,
        xAuto = true, yAuto = true, xMin = -1, xMax = 1, yMin = -1, yMax = 1,
        gainUnit = 'ratio', gainYAuto = true, gainYMin = 0, gainYMax = 2,
        gainDbYAuto = true, gainDbYMin = -40, gainDbYMax = 20,
        freqXScale = 'hz-log', phaseUnit = 'radians', phaseUnwrap = true, phaseYAuto = true,
        phaseYMin = phaseUnit === 'radians' ? -Math.PI : -180, phaseYMax = phaseUnit === 'radians' ? Math.PI : 180,
        coherenceYAuto = false, coherenceYMin = 0, coherenceYMax = 1,
        fftOverlap = defaultFftOverlap, fftStepEnabled = true,
        fftUpdateOverlap = 50, fftUpdateStepEnabled = false,
        fftWindow = 'hann', fftRemoveDc = true, ...settings }, windowOptions) {
        requireValue(Array.isArray(pairs) && pairs.length >= 1 && pairs.length <= limits.maxTotalChannels, 'XY 通道组数量无效');
        const groups = Array.from(pairs, (item, i) => {
            object(item);
            const { x = 0, y = 1, visible = true, color = colors[i % colors.length] } = item;
            requireValue(typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color), '轨迹颜色需要六位十六进制色值');
            return { x: channel(x), y: channel(y), color, visible: flag(visible) };
        });
        range(xMin, xMax, '横轴范围'); range(yMin, yMax, '纵轴范围');
        range(gainYMin, gainYMax, '幅度比纵轴范围');
        requireValue(gainUnit !== 'ratio-log' || gainYAuto || gainYMin >= 0, '对数纵轴的自定义最小值不能小于 0');
        range(gainDbYMin, gainDbYMax, 'dB 增益纵轴范围');
        range(phaseYMin, phaseYMax, '相位差纵轴范围');
        range(coherenceYMin, coherenceYMax, '相干度纵轴范围');
        requireValue(Number.isInteger(fftOverlap) && fftOverlap >= 0 && fftOverlap <= maxFftOverlap,
            '分段重叠率必须是 0 至 ' + maxFftOverlap + ' 的整数');
        requireValue(Number.isInteger(fftUpdateOverlap) && fftUpdateOverlap >= 0 && fftUpdateOverlap <= maxFftOverlap,
            '更新窗口重叠率必须是 0 至 ' + maxFftOverlap + ' 的整数');
        return { pairs: groups, viewMode: choice(viewMode, ['trajectory', 'gain', 'phase', 'coherence'], '绘图模式'),
            traceMode: choice(traceMode, ['line', 'points', 'both'], '轨迹样式'),
            equalAspect: flag(equalAspect), xAuto: flag(xAuto), yAuto: flag(yAuto), xMin, xMax, yMin, yMax,
            ...normalizeAxisNumberSettings(settings),
            gainUnit: choice(gainUnit, ['ratio', 'ratio-log', 'db10', 'db'], '幅度比纵轴刻度'),
            gainYAuto: flag(gainYAuto), gainYMin, gainYMax,
            gainDbYAuto: flag(gainDbYAuto), gainDbYMin, gainDbYMax,
            freqXScale: choice(freqXScale, ['hz-linear', 'hz-log', 'bins-linear', 'bins-log'], '频率坐标'),
            phaseUnit: choice(phaseUnit, ['degrees', 'radians'], '相位单位'), phaseUnwrap: flag(phaseUnwrap),
            phaseYAuto: flag(phaseYAuto), phaseYMin, phaseYMax,
            coherenceYAuto: flag(coherenceYAuto), coherenceYMin, coherenceYMax,
            fftOverlap: flag(fftStepEnabled) ? fftOverlap : defaultFftOverlap,
            fftUpdateOverlap, fftUpdateStepEnabled: flag(fftUpdateStepEnabled),
            computeWindowPoints: parseComputeWindowPoints(settings.computeWindowPoints ?? 0, windowOptions),
            fftWindow: choice(fftWindow, fftWindows, 'FFT 窗函数'), fftRemoveDc: flag(fftRemoveDc) };
    }
    function normalizeHistogram({ channel: index = 0, color = '#ffffff', mode = 'fixed', scale = 'count', match = 'exact', tieBreak = 'lower', values = [0, 1],
        min = 0, max = 1, count = 10, edges = [0, 1], closure, yRange = 'auto',
        yPercentMin = 0, yPercentMax = 100, yCountMin = null, yCountMax = null,
        equalSides, edgeSides, underflow = false, overflow = false, ...settings }) {
        equalEdges(min, max, count);
        requireValue(typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color), '柱形颜色需要六位十六进制色值');
        requireValue(Array.isArray(values) && values.length >= 1 && values.length <= maxBins &&
            Array.from(values).every(Number.isFinite) && new Set(values).size === values.length, '固定值应为互不重复的有限数值，最多 ' + maxBins + ' 项');
        requireValue(Array.isArray(edges) && edges.length >= 2 && edges.length <= maxBins + 1, '边界列表需要 2 至 ' + (maxBins + 1) + ' 项');
        const bounds = Array.from(edges, (edge, i) => {
            if (i === 0 && (edge === -Infinity || edge === '-Infinity')) return '-Infinity';
            if (i === edges.length - 1 && (edge === Infinity || edge === 'Infinity')) return 'Infinity';
            requireValue(Number.isFinite(edge), '仅首末边界可以使用相应的负无穷或正无穷');
            return edge;
        });
        requireValue(bounds.every((edge, i) => i === 0 || Number(edge) > Number(bounds[i - 1])), '区间边界必须严格递增');
        const oldEqual = legacyClosure(equalSides, count + 1);
        const oldEdges = legacyClosure(edgeSides, bounds.length, bounds);
        const legacy = mode === 'edges' ? oldEdges ?? oldEqual : oldEqual ?? oldEdges;
        range(yPercentMin, yPercentMax, '百分比 纵轴范围');
        if (yCountMin !== null || yCountMax !== null) range(yCountMin, yCountMax, '频数 纵轴范围');
        return { channel: channel(index), color, mode: choice(mode, ['fixed', 'equal', 'edges'], '分组方式'),
            scale: choice(scale, ['count', 'percent'], '纵轴单位'), values: [...values],
            match: choice(match, ['exact', 'nearest'], '匹配方式'), tieBreak: choice(tieBreak, ['lower', 'higher'], '等距时取值'),
            min, max, count, edges: bounds,
            closure: choice(closure === undefined ? legacy ?? 'leftClosed' : closure, ['leftClosed', 'rightClosed'], '区间开闭'),
            yRange: choice(yRange === 'fixed' ? 'manual' : yRange, ['auto', 'manual'], '纵轴策略'),
            yPercentMin, yPercentMax, yCountMin, yCountMax,
            ...normalizeAxisNumberSettings(settings),
            underflow: flag(underflow), overflow: flag(overflow) };
    }
    function histogramYBounds(settings, windowPoints) {
        return settings.scale === 'percent' ? [settings.yPercentMin, settings.yPercentMax] :
            [settings.yCountMin ?? 0, settings.yCountMax ?? windowPoints];
    }
    const waveletBases = [
        ['morlet', '复 Morlet'], ['morse', '解析 Morse'], ['shannon', '复 Shannon'],
        ['haar', 'Haar'], ['gaus1', 'Gaussian 一阶导数'], ['mexicanHat', 'Mexican Hat'],
        ['db4', 'Daubechies'], ['sym4', 'Symlet'], ['coif2', 'Coiflet'], ['meyer', 'Meyer']
    ];
    const waveletViews = [['spectrogram', '频谱图'], ['phaseSpectrogram', '相谱图'], ['magnitude', '小波幅度图'], ['signed', '有符号系数图'], ['phase', '小波相位图']];
    const isStftMode = mode => mode === 'spectrogram' || mode === 'phaseSpectrogram';
    const isPhaseHeatmap = mode => mode === 'phase' || mode === 'phaseSpectrogram';
    const waveletCoefficientMode = basis => waveletSupportsPhase(basis) ? 'phase' : 'signed';

    const waveletEdgeExtensions = [['mirror', '镜像'], ['zero', '0 填充'], ['hold', '端点保持']];

    const stftPhaseReferences = [['center', '窗口中心'], ['start', '窗口最旧样点'],
        ['end', '窗口最新样点'], ['dominant', '相对主频相位']];
    function normalizeWavelet({ channel: index = 0, basis = 'morlet', viewMode = 'magnitude', phaseUnit = 'radians', edgeExtension = 'mirror',
        freezeXOnZoom = false, showEdgeHatching = true, removeDc = false, frequencyRows = 0, timeColumns = 0, timeStride = 0,
        pixelScaleMode = 'auto', pixelMin = 0, pixelMax = 1, pixelSignedMin = -1, pixelSignedMax = 1,
        yAuto = true, yMin = 1, yMax = 500, frequencyScale = !yAuto && yMin === 0 ? 'linear' : 'log',
        stftOverlap = defaultManualStftOverlap, stftStepEnabled = stftOverlap !== defaultManualStftOverlap,
        stftWindow = 'hann', stftRemoveDc = true, stftPhaseReference = 'center',
        stftYAuto = true, stftYMin = 1, stftYMax = 500, stftFrequencyScale = 'log',
        stftPixelScaleMode = 'auto', stftPixelMin, stftPixelMax, stftMagnitudeScale, ...settings }, windowOptions) {
        choice(basis, waveletBases.map(([value]) => value), '小波基');
        choice(viewMode, waveletViews.map(([value]) => value), '绘图模式');
        if (!isStftMode(viewMode) && viewMode !== waveletCoefficientMode(basis)) viewMode = 'magnitude';
        requireValue(frequencyRows === 0 || (Number.isInteger(frequencyRows) && frequencyRows >= 2 &&
            frequencyRows <= waveletMaxFrequencyRows(limits.maxPoints)), '小波频率行数超出范围');
        requireValue(Number.isInteger(timeColumns) && timeColumns >= 0 && timeColumns <= limits.maxPoints,
            '小波时间列数须为 0 至 ' + limits.maxPoints + ' 的整数');
        requireValue(Number.isInteger(timeStride) && timeStride >= 0 && timeStride <= maxWaveletTimeStride,
            '小波时间步长须为 0 至 ' + maxWaveletTimeStride + ' 的整数');
        range(yMin, yMax, '纵轴范围');
        requireValue(yMin >= 0 && (frequencyScale !== 'log' || yMin > 0 || yAuto), '纵轴频率范围不能为负，对数最小值须大于 0');
        range(pixelMin, pixelMax, '像素轴幅度范围');
        range(pixelSignedMin, pixelSignedMax, '像素轴系数范围');
        requireValue(pixelMin >= 0, '像素轴幅度最小值不能小于 0');
        range(stftYMin, stftYMax, 'STFT 纵轴范围');
        requireValue(stftYMin >= 0 && (stftFrequencyScale !== 'log' || stftYMin > 0 || stftYAuto),
            'STFT 纵轴范围不能为负，对数最小值须大于 0');
        const legacyDb = stftMagnitudeScale === 'db10' ? 10 : stftMagnitudeScale === 'db20' ? 20 : 0;
        if (stftPixelMin === undefined) stftPixelMin = legacyDb ? -80 : 0;
        if (stftPixelMax === undefined) stftPixelMax = legacyDb ? 20 : 1;
        range(stftPixelMin, stftPixelMax, 'STFT 像素轴范围');
        if (legacyDb) {
            stftPixelMin = 10 ** (stftPixelMin / legacyDb);
            stftPixelMax = Math.min(Number.MAX_VALUE, 10 ** (stftPixelMax / legacyDb));
            if (!(stftPixelMin < stftPixelMax)) { stftPixelMin = 0; stftPixelMax ||= 1; }
        }
        requireValue(Number.isInteger(stftOverlap) && stftOverlap >= 0 && stftOverlap <= maxFftOverlap,
            '分段重叠率必须是 0 至 ' + maxFftOverlap + ' 的整数');
        const computeWindowPoints = parseComputeWindowPoints(settings.computeWindowPoints ?? 0,
            { ...windowOptions, label: '小波窗口采样点数' });
        const stftWindowPoints = parseComputeWindowPoints(settings.stftWindowPoints ?? 0,
            { ...windowOptions, label: 'STFT 窗口采样点数' });
        if (computeWindowPoints) timeColumns = Math.min(timeColumns, computeWindowPoints);
        return { channel: channel(index), basis, viewMode,
            phaseUnit: choice(phaseUnit, ['degrees', 'radians'], '数值单位'),
            edgeExtension: choice(edgeExtension, waveletEdgeExtensions.map(([key]) => key), '时域延拓策略'),
            freezeXOnZoom: flag(freezeXOnZoom), showEdgeHatching: flag(showEdgeHatching), removeDc: flag(removeDc),
            computeWindowPoints, frequencyRows, timeColumns, timeStride: timeColumns ? 0 : timeStride,
            pixelScaleMode: choice(pixelScaleMode, ['auto', 'manual'], '像素轴策略'), pixelMin, pixelMax, pixelSignedMin, pixelSignedMax,
            frequencyScale: choice(frequencyScale, ['linear', 'log'], '纵轴刻度'), yAuto: flag(yAuto), yMin, yMax,
            stftWindowPoints, stftOverlap, stftStepEnabled: flag(stftStepEnabled),
            stftWindow: choice(stftWindow, fftWindows, 'FFT 窗函数'), stftRemoveDc: flag(stftRemoveDc),
            stftPhaseReference: choice(stftPhaseReference, stftPhaseReferences.map(([key]) => key), '相位参考'),
            stftFrequencyScale: choice(stftFrequencyScale, ['linear', 'log'], 'STFT 纵轴刻度'),
            stftYAuto: flag(stftYAuto), stftYMin, stftYMax,
            stftPixelScaleMode: choice(stftPixelScaleMode, ['auto', 'manual'], 'STFT 像素轴策略'), stftPixelMin, stftPixelMax,
            ...normalizeAxisNumberSettings(settings) };
    }
    function normalize(type, settings = {}, windowOptions) {
        object(settings);
        if (type === 'xy') return normalizeXY(settings, windowOptions);
        if (type === 'histogram') return normalizeHistogram(settings);
        if (type === 'wavelet') return normalizeWavelet(settings, windowOptions);
        throw new Error('未知的分析控件类型');
    }
    S.AnalysisSettings = { normalize, equalEdges, spectrumSegmentSize, spectrumYRangeKey, maxFftOverlap, histogramYBounds,
        waveletBases, waveletViews, waveletCoefficientMode, waveletEdgeExtensions, isStftMode, isPhaseHeatmap,
        stftPhaseReferences, effectiveStftOverlap };
    if (typeof module !== 'undefined') module.exports = { AnalysisSettings: S.AnalysisSettings };
})(globalThis);
