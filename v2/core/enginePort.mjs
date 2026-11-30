import { SampleStore } from './sampleStore.mjs';
import { viewportTrace } from './viewportTrace.mjs';
import { JustFloatDecoder } from './justFloat.mjs';

function analysisWindow(store, rate, { channel, count, context = 0, until = store.end, previous, hop = 1 }) {
    if (![count, context, until, channel, hop].every(Number.isSafeInteger) || count < 1 || count > 3600000 ||
        context < 0 || context > count || until < 0 || channel < 0 || hop < 1 || hop > count)
        throw new RangeError('Invalid analysis window');
    let end = Math.max(store.first, Math.min(until, store.end));
    const continuous = store.epoch === previous?.epoch && previous.end <= end;
    if (continuous && previous.visibleLength === count) {
        const aligned = end - (end - previous.end) % hop;
        if (aligned - count >= store.first) end = aligned;
    }
    const first = Math.max(store.first, end - count), begin = Math.max(store.first, first - context);
    const payloadFirst = continuous && previous.end >= begin ? previous.end : begin;
    const snapshot = store.snapshot(payloadFirst, end);
    if (channel >= snapshot.channelCount) throw new RangeError('Invalid analysis channel');
    const values = new Float64Array(end - payloadFirst);
    if (snapshot.sampleCount !== values.length) values.fill(NaN);
    for (const block of snapshot.blocks) values.set(block.channels[channel], block.first - payloadFirst);
    return { values, rate, first, end, visibleStart: first - begin, visibleLength: end - first,
        version: snapshot.version, epoch: snapshot.epoch, inputFirst: begin, payloadFirst, capacity: count + context };
}

/** Attach the acquisition and display commands to a dedicated Worker or MessagePort. */
export function attachEnginePort(port) {
    const sources = new Map();
    port.addEventListener('message', ({ data }) => {
        const { id, type, source } = data ?? {};
        try {
            if (typeof source !== 'string' || !source.trim()) throw new TypeError('A source identifier is required');
            const entry = sources.get(source);
            const store = entry?.store;
            if (type === 'open') {
                if (store) throw new Error('The source is already open');
                if (data.rate !== undefined && !(Number.isFinite(data.rate) && data.rate > 0))
                    throw new RangeError('Invalid source sample rate');
                sources.set(source, { store: new SampleStore(data), rate: data.rate ?? 1000,
                    decoder: data.serial ? new JustFloatDecoder(data.channels) : null });
                port.postMessage({ id, ok: true });
                return;
            }
            if (!store) throw new Error('Unknown source');
            if (type === 'trace') {
                const snapshot = store.snapshot(data.from, data.until);
                const result = viewportTrace(snapshot, data.channel, data.width);
                port.postMessage({ id, ok: true, result: { ...result, first: snapshot.first, end: snapshot.end, rate: entry.rate } },
                    [result.ordinals.buffer, result.values.buffer, result.breakBefore.buffer]);
                return;
            }
            if (type === 'analysis') {
                const result = analysisWindow(store, entry.rate, data);
                port.postMessage({ id, ok: true, result }, [result.values.buffer]);
                return;
            }
            if (type === 'bytes') {
                if (!entry.decoder) throw new Error('The source does not accept serial bytes');
                for (const { first, planes } of entry.decoder.push(data.bytes)) store.append(first, planes);
                port.postMessage({ id, ok: true, version: store.version, end: store.end,
                    frames: entry.decoder.frames, droppedBytes: entry.decoder.droppedBytes });
                return;
            }
            let version;
            switch (type) {
                case 'append':
                    version = store.append(data.first, data.planes);
                    break;
                case 'reset':
                    version = store.reset();
                    entry.decoder?.reset();
                    break;
                case 'close':
                    sources.delete(source);
                    break;
                default: throw new Error('Unknown engine command');
            }
            port.postMessage({ id, ok: true, version, end: store.end });
        } catch (error) {
            port.postMessage({ id, ok: false, error: error.message });
        }
    });
    port.start?.();
}
