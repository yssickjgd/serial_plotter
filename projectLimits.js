const PROJECT_LIMITS = Object.freeze({
    minChannels: 1,
    maxChannels: 65535,
    maxTotalChannels: 65535,
    minPoints: 2,
    maxPoints: 3600000,
    maxPlotWindowPoints: 65536,
    maxFftOverlap: 75,
    referenceSampleRate: 1000,
    microphoneSampleRate: 48000,
    defaultMaxRawFrameBytes: 1024,
    maxCaptureMemoryMiB: 8192,
    defaultSourceSidebarWidth: 260,
    minSourceSidebarWidth: 220,
    maxSourceSidebarWidth: 560,
    defaultChannelColors: Object.freeze(['#ff0000', '#00ff00', '#00ffff']),
    minPort: 1,
    maxPort: 65535
});

globalThis.SerialPlotter ??= {};
globalThis.SerialPlotter.Limits = PROJECT_LIMITS;
if (typeof module !== 'undefined') module.exports = { PROJECT_LIMITS };
