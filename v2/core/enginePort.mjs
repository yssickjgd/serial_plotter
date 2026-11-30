import { SampleStore } from './sampleStore.mjs';
import { viewportTrace } from './viewportTrace.mjs';

/** Attach the acquisition and display commands to a dedicated Worker or MessagePort. */
export function attachEnginePort(port) {
    const sources = new Map();
    port.addEventListener('message', ({ data }) => {
        const { id, type, source } = data ?? {};
        try {
            if (typeof source !== 'string' || !source.trim()) throw new TypeError('A source identifier is required');
            const store = sources.get(source);
            if (type === 'open') {
                if (store) throw new Error('The source is already open');
                sources.set(source, new SampleStore(data));
                port.postMessage({ id, ok: true });
                return;
            }
            if (!store) throw new Error('Unknown source');
            if (type === 'trace') {
                const snapshot = store.snapshot(data.from, data.until);
                const result = viewportTrace(snapshot, data.channel, data.width);
                port.postMessage({ id, ok: true, result },
                    [result.ordinals.buffer, result.values.buffer, result.breakBefore.buffer]);
                return;
            }
            let version;
            switch (type) {
                case 'append':
                    version = store.append(data.first, data.planes);
                    break;
                case 'reset':
                    version = store.reset();
                    break;
                case 'close':
                    sources.delete(source);
                    break;
                default: throw new Error('Unknown engine command');
            }
            port.postMessage({ id, ok: true, version });
        } catch (error) {
            port.postMessage({ id, ok: false, error: error.message });
        }
    });
    port.start?.();
}
