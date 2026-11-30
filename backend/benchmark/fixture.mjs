export const pcmRate = 48000;
export const serialRate = 1000;
export const pcmBlock = 1024;
export const pcmSource = 'serial-10';
export const secondSerial = 'serial-12';
export const waveletId = 'wavelet-32';

const colors = ['#ff4343', '#43ff79', '#43ddff', '#ffe963'];
const channelName = index => 'CH' + String(index + 1).padStart(5, '0');

function channel(index, visible) {
    return { index, name: channelName(index), color: colors[index % colors.length], visible, signal: true };
}

function wave(number, connectionSource, indices, plotViewMode = 'time') {
    return {
        id: 'wave-' + number, type: 'wave', title: 'Wave ' + number,
        settings: { connectionSource, plotViewMode, channels: Array.from({ length: Math.max(...indices) + 1 },
            (_, index) => channel(index, indices.includes(index))) }
    };
}

export function makeWorkspace() {
    const justFloat = {
        dataType: 'float32', endianness: 'little', channelsCount: '25',
        enableHeader: false, headerHex: 'AB', enableFooter: true, footerHex: '00 00 80 7F', enableChecksum: false
    };
    const serialEngine = { mode: 'Data_Array', array: justFloat };
    const byteMonitor = (number, connectionSource, captureMode) => ({
        id: 'byte-' + number, type: 'byte', title: 'Monitor ' + number,
        settings: { connectionSource, captureMode, idleGapSeconds: '0.002' }
    });
    const widgets = [
        wave(1, 'primary', [0, 1, 2]), wave(2, 'primary', [3, 4, 5]),
        wave(3, 'primary', [6, 7, 8]), wave(4, 'primary', [9, 10, 11]),
        wave(5, secondSerial, [2]), wave(6, 'workspace', [0, 25]),
        wave(7, secondSerial, [5]), wave(8, secondSerial, [11]),
        wave(9, secondSerial, [12, 13, 14, 15]), byteMonitor(10, 'primary', 'hex'),
        byteMonitor(21, secondSerial, 'engine'), wave(22, 'primary', [22]),
        {
            id: 'pose-23', type: 'pose', title: 'Pose',
            settings: { connectionSource: 'primary', representation: 'quaternion',
                bindings: { quaternion: [6, 7, 8, 9] } }
        },
        wave(25, pcmSource, [0, 1]), wave(26, pcmSource, [0, 1], 'frequency'),
        {
            id: 'xy-30', type: 'xy', title: 'XY trajectory',
            settings: { connectionSource: secondSerial, pairs: [{ x: 0, y: 1 }], viewMode: 'trajectory' }
        },
        {
            id: waveletId, type: 'wavelet', title: 'Morlet wavelet',
            settings: { connectionSource: pcmSource, channel: 0, basis: 'morlet', removeDc: true,
                frequencyRows: 96, frequencyScale: 'log', edgeExtension: 'mirror' }
        }
    ];
    const rects = Object.fromEntries(widgets.map((widget, index) => [
        widget.id, { x: (index % 4) * 640, y: Math.floor(index / 4) * 320,
            width: widget.id === waveletId ? 1280 : 640, height: 320 }
    ]));
    const mappings = [['primary', 25], [secondSerial, 25], [pcmSource, 2]].flatMap(
        ([sourceId, count]) => Array.from({ length: count }, (_, index) => ({
            sourceId, channelId: 'raw:' + (index + 1), number: index + 1,
            name: channelName(index), color: colors[index % colors.length]
        }))
    );
    return {
        version: 3,
        global: { ...justFloat, serialName: 'JustFloat A', serialBaud: '1250000',
            maxPoints: '600000', plotWindowSeconds: '5', channelNames: Array.from({ length: 25 }, (_, index) => channelName(index)) },
        dataEngine: serialEngine,
        serialSources: { nextNumber: 13, order: ['primary', secondSerial, pcmSource], entries: [
            { id: secondSerial, name: 'JustFloat B', mode: 'serial', baudRate: 1250000,
                channelCount: 25, engine: serialEngine },
            { id: pcmSource, name: 'Stereo PCM', mode: 'microphone', microphoneChannels: 2,
                channelCount: 2, engine: { mode: 'Raw_Data', array: { ...justFloat, channelsCount: '2' } } }
        ] },
        workspaceChannels: { mappings, sampleRate: pcmRate, holdMs: 50, waitMs: 5,
            channelNames: mappings.map((_, index) => channelName(index)),
            timebases: { primary: { mode: 'fixed', sampleRate: serialRate, resyncEnabled: false },
                [secondSerial]: { mode: 'fixed', sampleRate: serialRate, resyncEnabled: false } } },
        widgets, workspace: { step: 10, rects }, nextNumber: 33,
        uiLayout: { leftOpen: false, rightOpen: false }
    };
}

// The worker precomputes every deterministic block before starting the source clock.
export function replayWorker(rate, size, framesPerSecond) {
    const periodMs = 1000 * size / rate;
    let blocks = [];
    self.onmessage = ({ data }) => {
        if (data.prepare) {
            let sent = 0;
            let position = 12;
            const recording = data.recording && new DataView(data.recording);
            blocks = Array.from({ length: data.prepare }, (_, block) => {
                const i0 = block * size, x = new Float32Array(size), y = new Float32Array(size);
                if (recording) {
                    const bytesA = recording.getUint32(position, true), bytesB = recording.getUint32(position + 4, true);
                    position += 8;
                    for (let j = 0; j < size; j++, position += 8) {
                        x[j] = recording.getFloat32(position, true);
                        y[j] = recording.getFloat32(position + 4, true);
                    }
                    const a = new Uint8Array(recording.buffer, position, bytesA).slice();
                    position += bytesA;
                    const b = new Uint8Array(recording.buffer, position, bytesB).slice();
                    position += bytesB;
                    return { i0, iEnd: Math.floor((i0 + size) * 1000 / rate), x, y, a, b };
                }
                for (let j = 0; j < size; j++) {
                    const i = i0 + j;
                    x[j] = Math.sin(i * .012) + Math.sin(i * .093) * .43 + Math.cos(i * .264) * .13 + 9.8;
                    y[j] = Math.sin(i * .013) + Math.sin(i * .095) * .35 - 9.8;
                }
                const iEnd = Math.floor((i0 + size) * framesPerSecond / rate), length = iEnd - sent;
                const a = new Uint8Array(length * 104), b = new Uint8Array(length * 104);
                for (const [lane, target] of [a, b].entries()) {
                    const view = new DataView(target.buffer);
                    for (let i = 0; i < length; i++) {
                        const n = sent + i, angle = Math.sin(n / 1800 + lane / 5);
                        for (let ch = 0; ch < 25; ch++) {
                            let value = Math.sin(n * (ch + 1) / 460 + lane / 5) + .07 * ch;
                            if (ch === 6) value = Math.cos(angle / 2);
                            if (ch === 7 || ch === 8) value = 0;
                            if (ch === 9) value = Math.sin(angle / 2);
                            if (ch === 22) value = n / 1000;
                            view.setFloat32(i * 104 + ch * 4, value, true);
                        }
                        view.setUint32(i * 104 + 100, 0x7f800000, true);
                    }
                }
                sent = iEnd;
                return { i0, iEnd, x, y, a, b };
            });
            postMessage({ ready: true });
        } else if (Number.isFinite(data.start)) {
            let index = 0;
            const emit = () => {
                const elapsed = performance.timeOrigin + performance.now() - data.start;
                const due = Math.min(blocks.length, Math.floor(elapsed / periodMs));
                while (index < due) {
                    const payload = blocks[index++];
                    const { x, y, a, b } = payload;
                    postMessage(payload, [x.buffer, y.buffer, a.buffer, b.buffer]);
                }
                if (index < blocks.length) setTimeout(emit, Math.max(1, (index + 1) * periodMs - elapsed));
            };
            emit();
        }
    };
}
