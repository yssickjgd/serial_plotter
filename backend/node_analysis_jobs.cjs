'use strict';

const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
const { createHistoryTaskProcessor } = require('../historyWorkers');
const { runTrajectoryTask, assembleTrajectory, histogramBins, runWorkspacePairSpectrum } = require('../analysisPlot');
const { prepareFrequencySeries } = require('../spectrum');
const { prepareSystemResponse, unwrapPhaseDegrees } = require('../systemResponse');
const { workspaceFftFrames, expandWorkspaceFftSamples } = require('../workspaceChannels');
const { pairSpectrum } = require('../pairSpectrum');
const { formatCsvExportRow } = require('../csvExport');
const { formatHexExportRecord } = require('../captureExport');
const { scanTimestampRange } = require('../monitorSearch');
const { csvField } = require('../plotMath');

const dependencies = { runTrajectoryTask, formatCsvExportRow, formatHexExportRecord, scanTimestampRange };
let packedModule;

function historyJob(task) {
    if (task.kind === 'csv-export' && task.channelSettings?.includes(null))
        task = { ...task, channelSettings: task.channelSettings.map(channel => channel ?? undefined) };
    const processor = createHistoryTaskProcessor(task, dependencies);
    while (!processor.step(Infinity)) {}
    return processor.result();
}

function signalSummary(values) {
    let count = 0, min = Infinity, max = -Infinity, sum = 0, squares = 0;
    for (const value of values) {
        if (!Number.isFinite(value)) continue;
        min = Math.min(min, value);
        max = Math.max(max, value);
        sum += value;
        squares += value * value;
        count++;
    }
    if (count === 0) return null;
    const mean = sum / count;
    return { min, max, pp: max - min, mean, stdDev: Math.sqrt(Math.max(0, squares / count - mean * mean)) };
}

async function fftJob(task) {
    const values = task.workspaceSamples ? expandWorkspaceFftSamples(task.workspaceSamples) : task.values;
    if (!values || !(Array.isArray(values) || ArrayBuffer.isView(values))) throw new TypeError('FFT 样点无效');
    if (task.workspaceSamples && task.transform)
        for (let i = 0; i < values.length; i++) values[i] = values[i] * task.gain + task.offset;
    let forward;
    if (values.length >= 4096 && values.length <= 2097152) {
        packedModule ??= import(pathToFileURL(join(__dirname, '../v2/dsp/fft.mjs')).href)
            .then(module => module.createPackedFftForward()).catch(() => null);
        forward = await packedModule;
    }
    const spectrum = prepareFrequencySeries(values, task.removeDc === true, task.windowType, forward);
    const { fftSize, dominantBin } = spectrum;
    const result = { fftSize, dominantBin };
    if (task.includeSummary) result.statistics = signalSummary(values);
    if (fftSize && task.summaryOnly) return { ...result, mags: [] };
    result.mags = Float64Array.from(spectrum.mags);
    if (fftSize && task.spectrumView === 'frequency') return result;
    result.phases = Float64Array.from(spectrum.phases ?? []);
    result.unwrappedPhases = unwrapPhaseDegrees(result.phases, new Float64Array(result.phases.length));
    if (!fftSize || task.spectrumView !== 'phase')
        result.logMags = Float64Array.from(result.mags, value => value > 0 && Number.isFinite(value) ? Math.log10(value) : NaN);
    return result;
}

function spectrumJob(task) {
    const size = task.options?.fftSize;
    if (!Number.isInteger(size) || size < 2 || size >= 2 ** 30 || (size & (size - 1)) !== 0)
        throw new RangeError('FFT 长度必须是 2 的幂');
    const fftStarted = !task.workspacePair && task.profileSpectrum === true ? performance.now() : null;
    const result = task.workspacePair ? runWorkspacePairSpectrum(task, workspaceFftFrames) : pairSpectrum(task.segments, task.options);
    if (fftStarted !== null) {
        const finished = performance.now();
        result.spectrumTiming = { fftMs: finished - fftStarted, fftFinishedAtMs: performance.timeOrigin + finished };
    }
    if (task.view != null) {
        if (task.view !== 'phase') delete result.phase;
        if (task.view !== 'coherence') delete result.coherence;
    }
    return result;
}

function histogram(task) {
    const definition = task.bins;
    const settings = definition.values != null ? { ...definition, values: Array.from(definition.values), mode: 'fixed' }
        : { ...definition, edges: Array.from(definition.edges), mode: 'edges', underflow: !!definition.underflow, overflow: !!definition.overflow };
    const bins = histogramBins(settings), counts = new Uint32Array(bins.length);
    let matched = 0, missed = 0, invalid = 0;
    for (let i = 0; i < task.values.length; i++) {
        if (task.ignored?.[i]) continue;
        const value = task.values[i];
        if (!Number.isFinite(value)) { invalid++; continue; }
        const index = counts.length ? bins.classify(value) : -1;
        if (index >= 0) { counts[index]++; matched++; }
        else missed++;
    }
    return { counts, matched, missed, invalid };
}

function packTrajectory(trace, recovered) {
    const { points, samples } = trace;
    const screen = points[0]?.sx !== undefined;
    const stride = 5 + Number(recovered && points.length > 0) + (screen ? 3 : 0);
    const pack = group => {
        const data = new Float64Array(group.length * stride);
        let at = 0;
        for (const p of group) {
            data[at++] = p.x; data[at++] = p.y; data[at++] = p.time;
            data[at++] = p.segment; data[at++] = p.seq;
            if (recovered) data[at++] = Number(p.recovered);
            if (screen) { data[at++] = p.sx; data[at++] = p.sy; data[at++] = Number(p.move === true); }
        }
        return data;
    };
    const packed = pack(points);
    return { ...trace, points: packed, samples: points === samples ? packed : pack(samples), stride };
}

function trajectory(task) {
    const { paired, budget, viewport, aspect = .6 } = task;
    if (paired) return paired.map(([pair, values]) => {
        if (values.length % 5) throw new RangeError('XY 轨迹样点布局无效');
        const trace = assembleTrajectory(pair, budget, viewport, aspect, emit => {
            for (let i = 0; i < values.length; i += 5)
                emit(values[i], values[i + 1], values[i + 2], Boolean(values[i + 3]), Boolean(values[i + 4]));
        });
        return packTrajectory(trace, true);
    });
    const result = runTrajectoryTask({ ...task, aspect });
    return task.packTrajectory ? result.map(trace => packTrajectory(trace, false)) : result;
}

function systemResponse(task) {
    const { gridSize, count } = task;
    if (!Number.isInteger(count) || count < 2 || count > 65536 || !Number.isInteger(gridSize) || gridSize < 1 || gridSize > 8388608)
        throw new RangeError('系统响应采样点数无效');
    const result = prepareSystemResponse(task, count, Math.max(2, gridSize));
    if (!result.error) {
        result.mags = Float64Array.from(result.mags);
        result.phases = Float64Array.from(result.phases);
        if (result.dominantBin !== null) {
            const peak = result.mags[result.dominantBin];
            result.dominantBin = result.mags.findIndex(value => value >= peak - 8 * Number.EPSILON * peak);
        }
    }
    return result;
}

function synchronizeCsv(task) {
    const { start, rows, channels, values, times, provenance, provenanceWidth: width = 0 } = task;
    const lines = [];
    for (let row = 0; row < rows; row++) {
        const fields = [start + row];
        if (times) fields.push(Number.isFinite(times[row]) ? new Date(times[row]).toISOString() : '');
        for (let channel = 0; channel < channels; channel++) {
            const position = row * channels + channel, value = values[position];
            fields.push(Number.isFinite(value) ? value : '');
            if (provenance) for (let i = position * width; i < (position + 1) * width; i++)
                fields.push(csvField(provenance[i]));
        }
        lines.push(fields.join(',') + '\r\n');
    }
    return lines.join('');
}

function numericText(task) {
    const { rows, channels, values, times, legacyTimes, markers } = task;
    const { parsedTextChunks } = require('../engineExport');
    // Export indices refer to the original channel numbering, even in a projected batch.
    const columns = new Map(channels.map((channel, column) => [channel, column]));
    const source = { kind: 'numeric', frames: { length: rows, timestampAt: row => times?.[row],
        frameAt: row => ({ time: legacyTimes?.[row] }), getValue: (channel, row) => values[row * channels.length + columns.get(channel)] } };
    return [...parsedTextChunks({ source, channelIndices: channels }, { timestamps: !!times, markers })].join('');
}

function waveletCsv(task) {
    const { time, rate, columns, first, hop, frequencies, positions, magnitude, phase, reference, sign } = task;
    const times = Array.from({ length: columns }, (_, column) => time + (positions?.[column] ?? (first + column * hop)) / rate);
    const lines = [];
    let index = 0;
    for (const frequency of frequencies) for (const t of times) {
        const value = magnitude[index], valid = Number.isFinite(value), angle = phase?.[index];
        const fields = [Number.isFinite(t) ? t : '', frequency, valid ? value : '', Number.isFinite(angle) ? angle : '',
            valid ? reference[index] ? 'reference' : 'observed' : 'missing'];
        if (sign) fields.push(valid ? value * sign[index] : '');
        lines.push(fields.join(',') + '\r\n');
        index++;
    }
    return lines.join('');
}

module.exports = { historyJob, signalSummary, fftJob, spectrumJob, histogram, trajectory, systemResponse,
    synchronizeCsv, numericText, waveletCsv };
