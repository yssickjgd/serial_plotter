const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { createDirectWait } = require('./direct_wait.cjs');
const { openSnapshotReader } = require('./snapshot.cjs');
const { listUsbProbes } = require('./openocd-usb.cjs');

const sleepFor = (ms, signal) => delay(ms, undefined, { signal });

const SRAM = [{ start: 0x20000000, end: 0x40000000 }];
const MEM_AP_BOUNDARY = 1024;
const TERMINAL_READ_ERRORS = new Set(['PROBE_TIMEOUT', 'PROBE_DISCONNECTED', 'PROBE_READ_FAILED']);
const RECONNECTABLE_READ_ERRORS = new Set(['PROBE_TIMEOUT', 'PROBE_DISCONNECTED']);
const NON_RECONNECTABLE_OPEN_ERRORS = new Set(['PROBE_CONFIG', 'OPENOCD_CONFIG', 'PROBE_ATTACH_FAILED']);
const RECONNECT_DELAYS = [250, 750, 1500];
const MAX_CONSECUTIVE_READ_REJECTIONS = 8;
const SCALARS = new Map([
    ['int8', [1, 'readInt8', 'readInt8']], ['uint8', [1, 'readUInt8', 'readUInt8']],
    ['int16', [2, 'readInt16LE', 'readInt16BE']], ['uint16', [2, 'readUInt16LE', 'readUInt16BE']],
    ['int32', [4, 'readInt32LE', 'readInt32BE']], ['uint32', [4, 'readUInt32LE', 'readUInt32BE']],
    ['float32', [4, 'readFloatLE', 'readFloatBE']], ['float64', [8, 'readDoubleLE', 'readDoubleBE']]
]);

function integer(value, name, min, max) {
    const number = typeof value === 'string' && /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(value.trim()) ? Number(value) : value;
    if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`Invalid ${name}`);
    return number;
}

function ramValidator(ranges) {
    if (!Array.isArray(ranges) || !ranges.length) throw new Error('Probe RAM ranges are required');
    const limits = ranges.map(range => {
        const start = integer(range?.start, 'RAM range start', 0, 0xffffffff);
        return { start, end: integer(range?.end, 'RAM range end', start + 1, 0x100000000) };
    });
    return (address, length) => {
        if (!limits.some(({ start, end }) => address >= start && address + length <= end)) {
            throw new Error(`Probe read outside target RAM at 0x${address.toString(16)}`);
        }
    };
}

function readBlocks(address, length, maxBytes) {
    const blocks = [];
    const end = address + length;
    while (address < end) {
        const size = Math.min(end - address, maxBytes, MEM_AP_BOUNDARY - address % MEM_AP_BOUNDARY);
        blocks.push({ address, length: size });
        address += size;
    }
    return blocks;
}

function variablesFor(settings, validateRam) {
    const endian = settings.probeEndian ?? 'little';
    if (endian !== 'little' && endian !== 'big') throw new Error('Invalid probe byte order');
    if (!Array.isArray(settings.probeVariables) || !settings.probeVariables.length || settings.probeVariables.length > 65535) {
        throw new Error('Select at least one probe variable within the supported channel count');
    }
    return settings.probeVariables.map((variable, channel) => {
        const scalar = SCALARS.get(variable?.type);
        if (!scalar) throw new Error(`Unsupported probe variable type at channel ${channel + 1}`);
        const address = integer(variable.address, 'probe variable address', 0, 0xffffffff);
        const [length, readLE, readBE] = scalar;
        validateRam(address, length);
        return { channel, address, length, decode: endian === 'little' ? readLE : readBE };
    });
}

function directPlan(variables, maxBytes, validateRam) {
    const spans = [];
    let span;
    for (const variable of variables.toSorted((left, right) => left.address - right.address)) {
        const end = variable.address + variable.length;
        if (span && variable.address <= span.end) {
            try { validateRam(span.address, Math.max(span.end, end) - span.address); }
            catch { span = null; }
        } else {
            span = null;
        }
        if (span) {
            span.end = Math.max(span.end, end);
        } else {
            span = { address: variable.address, end, variables: [] };
            spans.push(span);
        }
        span.variables.push(variable);
    }
    return spans.map(({ address, end, variables }) => ({
        address, length: end - address, variables, blocks: readBlocks(address, end - address, maxBytes)
    }));
}

async function readDirectGroup(plan, memory, channelCount, wallNow, isCurrent) {
    const blocks = [];
    const values = new Float64Array(channelCount);
    for (const span of plan) {
        const bytes = span.blocks.length === 1 ? null : Buffer.allocUnsafe(span.length);
        let contents;
        for (const block of span.blocks) {
            const startedAt = wallNow();
            contents = await memory.block(block.address, block.length);
            if (!isCurrent()) return null;
            const completedAt = wallNow();
            blocks.push({ ...block, startedAt, completedAt });
            if (bytes) contents.copy(bytes, block.address - span.address);
        }
        contents = bytes ?? contents;
        for (const { channel, address, decode } of span.variables) values[channel] = contents[decode](address - span.address);
    }
    const startedAt = blocks[0].startedAt;
    const completedAt = blocks.at(-1).completedAt;
    const spanMs = completedAt - startedAt;
    return { values, timestamps: Float64Array.of(startedAt + spanMs / 2),
        timing: { startedAt, completedAt, arrivedAt: completedAt, spanMs, blocks, consistency: 'unknown' } };
}

async function runDirect({ plan, channelCount, rate, memory, now, wallNow, sleep, signal, stats,
    generation, pauseWait, pauseGeneration, publish, recoverRead }) {
    let start = now();
    let firstSlot = 0;
    let clockGeneration = pauseGeneration();
    const period = 1000 / rate;
    let next = 0;
    let publishedEnd = 0;
    let discontinuity = false;
    let observedGeneration = generation();
    let consecutiveReadRejections = 0;
    while (!signal.aborted) {
        const paused = pauseWait();
        if (paused) {
            await paused;
            continue;
        }
        if (clockGeneration !== pauseGeneration()) {
            // Resume the logical slot sequence at the current host time.
            start = now();
            firstSlot = next;
            clockGeneration = pauseGeneration();
            discontinuity = true;
            consecutiveReadRejections = 0;
        }
        const until = start + (next - firstSlot) * period - now();
        if (until > 0) {
            await sleep(until, signal);
            continue;
        }
        const first = firstSlot + Math.floor((now() - start) / period);
        if (first < next) continue;
        stats.missedSlots += first - next;
        const revision = generation();
        discontinuity ||= first !== next || observedGeneration !== revision;
        next = first + 1;
        observedGeneration = revision;
        let result;
        try { result = await readDirectGroup(plan, memory, channelCount, wallNow, () => revision === generation()); }
        catch (error) {
            if (signal.aborted) throw error;
            if (TERMINAL_READ_ERRORS.has(error.code)) {
                if (!await recoverRead(error)) throw error;
                stats.readErrors++;
                consecutiveReadRejections = 0;
                discontinuity = true;
                continue;
            }
            if (clockGeneration === pauseGeneration()) {
                consecutiveReadRejections = error.code === 'PROBE_READ_REJECTED' ? consecutiveReadRejections + 1 : 0;
                if (consecutiveReadRejections >= MAX_CONSECUTIVE_READ_REJECTIONS) {
                    throw new Error(`${consecutiveReadRejections} consecutive OpenOCD sample groups rejected: ${error.message}`,
                        { cause: error });
                }
                stats.readErrors++;
            }
        }
        if (!result || revision !== generation()) {
            if (clockGeneration !== pauseGeneration()) next = first;
            discontinuity = true;
            continue;
        }
        consecutiveReadRejections = 0;
        publish({ first, count: 1, rate, channelCount, discontinuity, droppedFrames: first - publishedEnd,
            clock: 'host-observation', ...result });
        publishedEnd = next;
        discontinuity = false;
    }
}

function memoryReader(read, maxBytes, stats, signal) {
    const block = async (address, length) => {
        signal.throwIfAborted();
        const bytes = await read(address, length);
        signal.throwIfAborted();
        if (!Buffer.isBuffer(bytes) || bytes.length !== length) throw new Error('Incomplete probe read');
        stats.receivedBytes += bytes.length;
        stats.receivedChunks++;
        return bytes;
    };
    return {
        block,
        async read(address, length) {
            const blocks = readBlocks(address, length, maxBytes);
            if (blocks.length === 1) return block(address, length);
            const bytes = Buffer.allocUnsafe(length);
            for (const part of blocks) {
                const contents = await block(part.address, part.length);
                contents.copy(bytes, part.address - address);
            }
            return bytes;
        }
    };
}

async function openProbeAcquisition(settings, callbacks = {}, options = {}) {
    const {
        openProbe = (...args) => require('./openocd.cjs').openProbe(...args),
        listProbeDevices = listUsbProbes, now = () => performance.now(), timeOrigin,
        sleep = sleepFor, signal: parentSignal
    } = options;
    const mode = settings.probeMode ?? 'direct';
    if (mode !== 'direct' && mode !== 'snapshot') throw new Error('Invalid probe acquisition mode');
    const validateRam = ramValidator(settings.probeRamRanges ?? SRAM);
    const variables = mode === 'direct' ? variablesFor(settings, validateRam) : null;
    const directRate = mode === 'direct' ? integer(settings.probeRate ?? 1000, 'probe sample rate', 1, 10000) : null;
    const snapshotAddress = mode === 'snapshot' ? integer(settings.probeSnapshotAddress, 'probe snapshot address', 0, 0xffffffff) : null;
    const batchSize = mode === 'snapshot' ? integer(settings.probeBatchSize ?? 8, 'probe batch size', 1, 256) : null;
    const layout = settings.probeLayoutId == null ? null : integer(settings.probeLayoutId, 'probe snapshot layout', 0, 0xffffffff);
    if (mode === 'snapshot' && snapshotAddress % 4 !== 0) throw new Error('Probe snapshot address must be 4-byte aligned');
    const controller = new AbortController();
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const canReconnect = mode === 'direct' && settings.probeAdapter === 'st-link';
    const listStLinks = async () => (await listProbeDevices({ signal })).filter(device => device.adapter === 'st-link');
    let serial = canReconnect ? settings.probeSerial?.trim() : '';
    if (canReconnect && !serial) {
        const devices = await listStLinks();
        if (devices.length === 1) serial = devices[0].serial;
    }
    const probeSettings = serial ? { ...settings, probeSerial: serial } : settings;
    let probe = await openProbe(probeSettings, { signal });
    let observationOrigin = timeOrigin ?? Date.now() - now();
    const wallNow = () => observationOrigin + now();
    const syncObservationClock = (cutoff = Date.now()) => {
        // Capture cutoffs follow the wall clock. Keep observations monotonic across clock corrections.
        if (timeOrigin === undefined) observationOrigin = Math.max(observationOrigin, cutoff - now());
    };
    const stats = { receivedBytes: 0, receivedChunks: 0, readErrors: 0, deliveryErrors: 0,
        publishedGroups: 0, missedSlots: 0, overrunGroups: 0, invalidRecords: 0, epochResets: 0, firmwareMissedTriggers: 0 };
    let revision = 0;
    let pauseRevision = 0;
    let closing, closingProbe, recovery;
    let paused;
    let resume;
    function notify(event, message = null) {
        try { callbacks.onStatus?.(event, message); }
        catch (error) { process.emitWarning(error); }
    }
    function closeProbe() {
        return closingProbe ??= Promise.resolve().then(() => probe.close());
    }
    function close() {
        closing ??= Promise.resolve().then(async () => {
            await recovery?.catch(() => {});
            await closeProbe();
        }).finally(() => notify('disconnected'));
        controller.abort();
        resume?.();
        return closing;
    }
    function closeAfterAbort() {
        if (!closing) close().catch(error => process.emitWarning(error));
    }
    function publish(batch) {
        if (signal.aborted) return;
        stats.publishedGroups += batch.count;
        try { callbacks.onSamples?.(batch); }
        catch (error) {
            stats.deliveryErrors++;
            process.emitWarning(error);
        }
    }
    function setPaused(value) {
        const pause = Boolean(value);
        if (signal.aborted || pause === Boolean(paused)) return;
        revision++;
        if (pause) {
            pauseRevision++;
            paused = new Promise(resolve => { resume = resolve; });
        } else {
            syncObservationClock();
            paused = undefined;
            resume();
            resume = undefined;
        }
    }
    let run, rate, channelCount, snapshotInfo, directWait, lastReadTimeout;
    let recoveryAttempts = 0, recoveryAt = 0;
    function rememberReadTimeout(error) {
        if (error.code !== 'PROBE_TIMEOUT') return;
        const timeout = probe.readTimeoutDiagnostics?.();
        if (timeout) lastReadTimeout = { timeout,
            scheduler: mode === 'direct' ? directWait?.mode ?? 'node-timer' : undefined };
    }
    async function reconnectProbe(error) {
        rememberReadTimeout(error);
        if (!serial || !RECONNECTABLE_READ_ERRORS.has(error.code)) return false;
        if (stats.publishedGroups - recoveryAt >= directRate) recoveryAttempts = 0;
        if (recoveryAttempts >= RECONNECT_DELAYS.length) return false;
        notify('probe-reconnecting', error.message);
        await closeProbe();
        const runtime = probe.info?.runtime;
        while (recoveryAttempts < RECONNECT_DELAYS.length) {
            await sleep(RECONNECT_DELAYS[recoveryAttempts], signal);
            signal.throwIfAborted();
            const devices = await listStLinks();
            signal.throwIfAborted();
            if (!devices.some(device => device.serial?.toLowerCase() === serial.toLowerCase())) {
                notify('probe-reconnect-error', '原 ST-Link 已不可用');
                return false;
            }
            recoveryAttempts++;
            try {
                const next = await openProbe(probeSettings, { signal, ...(runtime && { findRuntime: async () => runtime }) });
                if (signal.aborted) {
                    await next.close();
                    signal.throwIfAborted();
                }
                probe = next;
                closingProbe = null;
                recoveryAt = stats.publishedGroups;
                syncObservationClock();
                notify('probe-reconnected');
                return true;
            } catch (cause) {
                signal.throwIfAborted();
                notify('probe-reconnect-error', cause.message);
                if (NON_RECONNECTABLE_OPEN_ERRORS.has(cause.code)) return false;
            }
        }
        return false;
    }
    function recoverRead(error) {
        recovery = reconnectProbe(error);
        return recovery.finally(() => { recovery = null; });
    }
    try {
        signal.throwIfAborted();
        const maxBytes = integer(probe.info?.maxReadBytes ?? MEM_AP_BOUNDARY, 'probe block length', 1, 0xffffffff);
        const memory = memoryReader((address, length) => probe.read(address, length), maxBytes, stats, signal);
        const context = { memory, now, wallNow, sleep, signal, stats, generation: () => revision,
            pauseWait: () => paused, pauseGeneration: () => pauseRevision, publish, recoverRead };
        if (mode === 'direct') {
            channelCount = variables.length;
            rate = directRate;
            const plan = directPlan(variables, maxBytes, validateRam);
            if (sleep === sleepFor && !options.now) directWait = createDirectWait(directRate);
            run = () => runDirect({ ...context, plan, channelCount, rate, sleep: directWait?.sleep ?? sleep });
        } else {
            const snapshot = await openSnapshotReader({ ...context, address: snapshotAddress, batchSize, layout, validateRam });
            ({ channelCount, rate, info: snapshotInfo, run } = snapshot);
        }
        signal.throwIfAborted();
    } catch (error) {
        directWait?.close();
        await Promise.resolve().then(() => probe.close()).catch(() => {});
        throw error;
    }
    signal.addEventListener('abort', closeAfterAbort, { once: true });
    const info = { ...probe.info, ...snapshotInfo, probeMode: mode, deviceSampleRate: rate, channelCount,
        name: `${probe.info?.adapter ?? 'SWD'} ${mode}`, clock: mode === 'direct' ? 'host-observation' : 'mcu' };
    notify('connected');
    (async () => {
        try {
            await sleep(0, signal);
            signal.throwIfAborted();
            await run();
        } catch (error) {
            if (signal.aborted) return;
            rememberReadTimeout(error);
            stats.readErrors++;
            notify('error', error.message);
            await close();
        } finally {
            directWait?.close();
        }
    })().catch(error => process.emitWarning(error));
    return { close, setPaused,
        captureDiagnostics() {
            return { ...stats, ...(mode === 'direct' && { scheduler: directWait?.mode ?? 'node-timer' }),
                ...(lastReadTimeout && { readTimeout: { ...lastReadTimeout.timeout, scheduler: lastReadTimeout.scheduler } }) };
        },
        discardPending(cutoff) {
            revision++;
            syncObservationClock(cutoff);
        },
        info, channelCount, rate, resource: `probe:${probe.info?.adapter ?? 'swd'}:${probe.info?.serial ?? ''}` };
}

module.exports = { openProbeAcquisition };
