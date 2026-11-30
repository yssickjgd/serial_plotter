// Load the same protocol, monitor, and export implementations as the workspace.
import '../projectLimits.js';
import '../byteUtils.js';
import '../frameNavigation.js';
import '../plotMath.js';
import '../plotViewport.js';
import '../channelTransform.js';
import '../reservedNames.js';
import '../channelSymbols.js';
import '../channelRegistry.js';
import '../csvExport.js';
import '../spectrum.js';
import '../waveletFamilies.js';
import '../wavelet.js';
import '../waveletGpu.js';
import '../pairSpectrum.js';
import '../textCodec.js';
import '../protocolSymbols.js';
import '../protocolEngine.js';
import '../protocolRecords.js';
import '../captureExport.js';
import '../numberMonitor.js';
import '../monitorDisplay.js';
import '../monitorView.js';
import '../monitorSearch.js';
import '../numericCodec.js';
import '../dataParser.js';
import '../analysisSettings.js';
import '../analysisSamples.js';
import '../waveletPlot.js';
import '../analysisPlot.js';
import '../channelOperations.js';
import '../engineFrames.js';
import '../systemResponse.js';
import '../workspaceChannels.js';
import '../historyWorkers.js';

self.onmessage = globalThis.SerialPlotter.startHistoryWorker(
    new URL('./dsp/fft.mjs', import.meta.url).href, (...args) => self.postMessage(...args));
