const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApplication } = require('./helpers/widgetAppHarness');

test('the per-widget calculation limit caps FFT input and leaves the waveform presentation window intact', t => {
    const f = bootApplication({ version: 3, global: { plotWindowSeconds: '.128' }, widgets: [],
        dataEngine: { mode: 'Data_Array' }, workspaceChannels: { timebases: { primary: { mode: 'fixed', sampleRate: 1000 } } } });
    t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'wave' });
    f.app.widgets.activate(widget.id);
    for (let i = 0; i < 128; i++) widget.source.frames.append([i], undefined, '', i + 1, i);
    assert.match(f.get('plot-window-label').textContent, /呈现窗口时长/);
    f.change('plot-compute-window-points', '32');
    assert.equal(widget.view.plotWindowPoints, 128);
    assert.deepEqual({ ...widget.view._frequencyInputRange() }, { start: 96, end: 128 });
    assert.equal(f.app.getConfig().widgets[0].settings.computeWindowPoints, 32);
    f.click('btn-pause');
    widget.view._timeViewportRange = () => ({ start: 16, end: 80 });
    assert.deepEqual({ ...widget.view._frequencyInputRange() }, { start: 48, end: 80 });
    f.change('plot-compute-window-points', '0');
    assert.deepEqual({ ...widget.view._frequencyInputRange() }, { start: 16, end: 80 });
});

test('analysis window inputs are independent and reducing the wavelet points clamps its saved and editable time columns', t => {
    const f = bootApplication({ version: 3, global: { plotWindowSeconds: '1.5' },
        widgets: [], dataEngine: { mode: 'Data_Array' } });
    t.after(() => f.app.dispose());
    const xy = f.app.widgets.create({ type: 'xy' });
    const wavelet = f.app.widgets.create({ type: 'wavelet', settings: { timeColumns: 300 } });
    f.app.widgets.activate(xy.id);
    f.change('xy-computeWindowPoints', '128');
    assert.equal(xy.settings.computeWindowPoints, 128);
    f.app.widgets.activate(wavelet.id);
    f.change('wavelet-computeWindowPoints', '96');
    assert.equal(wavelet.view.windowPoints, 1500);
    assert.equal(wavelet.settings.timeColumns, 96);
    assert.equal(f.get('wavelet-timeColumns').max, '96');
    assert.equal(f.get('wavelet-timeColumns-number').max, '96');
    f.change('wavelet-timeColumns-number', '97');
    assert.equal(wavelet.settings.timeColumns, 96);
    const config = f.app.getConfig();
    assert.equal(config.global.plotWindowSeconds, '1.5');
    const restored = bootApplication(config);
    t.after(() => restored.app.dispose());
    assert.equal(restored.app.widgets.widgets.get(xy.id).settings.computeWindowPoints, 128);
    assert.equal(restored.app.widgets.widgets.get(wavelet.id).settings.computeWindowPoints, 96);
});

test('shared window seconds follow each source clock and can exceed 65536 retained samples', async t => {
    const f = bootApplication({ version: 3, global: { maxPoints: '300000', plotWindowSeconds: '2.5' },
        widgets: [], dataEngine: { mode: 'Data_Array' },
        workspaceChannels: { timebases: { primary: { mode: 'fixed', sampleRate: 800 } } } });
    t.after(() => f.app.dispose());
    const fixed = f.app.widgets.create({ type: 'wave' });
    assert.equal(fixed.view.plotWindowPoints, 2000);
    f.click('serial-manager-open'); f.click('serial-source-add');
    f.change('conn-type', 'microphone');
    f.click('serial-manager-close');
    const mic = f.app.serialSources.get('serial-2').capture;
    mic.receiveAudio([new Float32Array(1024)], Date.now(), 48000);
    const audio = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'serial-2' } });
    assert.equal(audio.view.plotWindowPoints, 120000);
    const wavelet = f.app.widgets.create({ type: 'wavelet', settings: { connectionSource: 'serial-2' } });
    assert.equal(wavelet.view.windowPoints, 120000);
    f.app.widgets.activate(audio.id);
    assert.equal(f.get('plot-window-points').value, '2.5');
    f.change('plot-window-points', '8');
    assert.equal(audio.view.plotWindowPoints, 300000);
    assert.equal(fixed.view.plotWindowPoints, 6400);
    assert.equal(f.app.getConfig().global.plotWindowSeconds, '8');
    assert.equal(f.app.getConfig().global.maxPoints, '300000');
    assert.match(f.get('plot-window-status').textContent, /6\.25 s/);
    const restored = bootApplication(f.app.getConfig());
    t.after(() => restored.app.dispose());
    assert.equal(restored.app.widgets.widgets.get(audio.id).view.plotWindowPoints, 300000);
    assert.equal(restored.app.getConfig().global.plotWindowSeconds, '8');
});

test('a receive-clock waveform updates its window when parser observations establish a rate', async t => {
    const f = bootApplication({ version: 3, global: { plotWindowSeconds: '3',
        dataType: 'uint8', enableHeader: false, enableFooter: false }, widgets: [], dataEngine: { mode: 'Data_Array' } });
    t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'wave' });
    assert.equal(widget.view.plotWindowPoints, 3000);
    widget.view.vp.time.displayCount = 200;
    for (let i = 0; i < 6; i++) {
        f.app.service.receive(new Uint8Array(100));
        await f.tick(500);
    }
    assert.equal(widget.source.sampleRate.rate, 200);
    assert.equal(widget.view.plotWindowPoints, 600);
    assert.equal(widget.view.vp.time.displayCount, 200);
    assert.match(f.get('plot-window-status').textContent, /估算.*200/);
});

test('workspace wave and analysis windows use the synchronization grid rate', t => {
    const f = bootApplication({ version: 3, global: { plotWindowSeconds: '2.5' },
        widgets: [], dataEngine: { mode: 'Data_Array' }, workspaceChannels: { sampleRate: 1200 } });
    t.after(() => f.app.dispose());
    f.applyCommunicationSettings();
    const wave = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    const xy = f.app.widgets.create({ type: 'xy', settings: { connectionSource: 'workspace' } });
    assert.equal(wave.view.plotWindowPoints, 3000);
    assert.equal(xy.view.windowPoints, 3000);
    f.change('xy-window', '4');
    assert.equal(wave.view.plotWindowPoints, 4800);
    assert.equal(xy.view.windowPoints, 4800);
    assert.equal(f.app.getConfig().global.plotWindowSeconds, '4');
});

test('an individual protocol message times its window from its own successful frames', async t => {
    const protocol = { id: 'window-clock', endian: 'little', framing: { header: [170], fixedLength: 4 },
        command: { offset: 1, type: 'uint8' }, payloadOffset: 2,
        messages: [
            { id: 'slow', name: 'Slow', command: 1, fields: [{ name: 'temperature', type: 'int16' }] },
            { id: 'fast', name: 'Fast', command: 2, fields: [{ name: 'reading', type: 'int16' }] }
        ] };
    const f = bootApplication({ version: 3, global: { plotWindowSeconds: '2' }, widgets: [],
        dataEngine: { mode: 'Self_Defined_Frame', protocols: [protocol], protocolId: protocol.id,
            mappings: [{ protocolId: protocol.id, messageId: 'slow', path: 'temperature', channel: 0 }] } });
    t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { engineSource: 'message:slow' } });
    assert.equal(wave.view.plotWindowPoints, 2000);
    for (let batch = 0; batch < 6; batch++) {
        f.app.service.receive(Uint8Array.of(170, 1, 0, 0, 170, 2, 0, 0, 170, 2, 0, 0));
        await f.tick(500);
    }
    assert.equal(wave.source.sampleRate?.rate, 2);
    assert.equal(wave.view.plotWindowPoints, 4);
});

test('time zoom freeze is per widget and visible only in sampled time mode', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const first = f.app.widgets.create({ type: 'wave' });
    const option = f.get('plot-time-freeze-x-on-zoom'), section = f.get('wrap-plot-time-axis');
    assert.equal(option.checked, true);
    assert.equal(first.view.timeFreezeXOnZoom, true);
    assert.equal(section.style.display, '');
    f.change(option.id, false);
    assert.equal(first.settings.plotTimeFreezeXOnZoom, false);
    for (const mode of ['frequency', 'phase']) {
        f.change('plot-view-mode', mode);
        assert.equal(section.style.display, 'none');
    }
    f.change('plot-view-mode', 'time');
    f.change('plot-content', 'response');
    assert.equal(section.style.display, 'none');
    f.change('plot-content', 'samples');
    assert.equal(section.style.display, '');
    f.change('engine-mode', 'Data_Array');
    await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const second = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    assert.equal(option.checked, true);
    assert.equal(second.view.timeFreezeXOnZoom, true);
    assert.equal(section.style.display, '');
    assert.equal(option.disabled, false);
    const saved = f.app.getConfig();
    const restored = bootApplication(saved); t.after(() => restored.app.dispose());
    for (const [id, expected] of [[first.id, false], [second.id, true]]) {
        restored.app.widgets.activate(id);
        assert.equal(restored.get(option.id).checked, expected);
        assert.equal(restored.app.widgets.widgets.get(id).settings.plotTimeFreezeXOnZoom, expected);
    }
});

test('phase units sit above unwrapping and remain independent per waveform through reload', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'phase' } });
    const unit = f.get('plot-phase-unit'), unwrap = f.get('plot-phase-unwrap');
    assert.ok(unit, 'phase unit selector exists');
    assert.equal(unit.value, 'radians');
    assert.equal(f.get('wrap-phase-unit').hidden, false);
    const vertical = f.get('plot-vertical-settings');
    assert.ok(vertical.children.indexOf(f.get('wrap-phase-unit')) < vertical.children.indexOf(f.get('wrap-phase-options')));
    assert.ok(!unwrap.parentElement.textContent.includes('°'));
    f.change('plot-phase-unit', 'radians');
    assert.equal(wave.view.phaseUnit, 'radians');
    const other = f.app.widgets.create({ type: 'wave' });
    assert.equal(other.settings.plotPhaseUnit, 'radians');
    assert.equal(f.get('wrap-phase-unit').hidden, true);
    f.app.widgets.activate(wave.id);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    assert.equal(restored.app.widgets.widgets.get(wave.id).view.phaseUnit, 'radians');
    assert.throws(() => f.app.widgets.create({ type: 'wave', settings: { plotPhaseUnit: 'invalid' } }), /相位/);
});

test('phase unit changes convert manual bounds and both live and inactive response zooms', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'phase', plotPhaseUnit: 'degrees' } });
    wave.source.frames.append([1], Uint8Array.of(1), 't', 1);
    f.change('plot-y-scale-mode', 'manual');
    f.change('plot-y-min', '-90');
    f.change('plot-y-max', '270');
    wave.view._boxZoomY.phase = { min: -45, max: 90 };
    wave.view._zoomBaseY.phase = { min: -90, max: 270, yScale: 'linear' };
    wave.settings.responseViewport = JSON.parse(JSON.stringify(f.app.getConfig().widgets[0].settings.viewport));
    f.change('plot-phase-unit', 'radians');
    const close = (actual, expected) => assert.ok(Math.abs(Number(actual) - expected) < 1e-12, `${actual} versus ${expected}`);
    close(f.get('plot-y-min').value, -Math.PI / 2);
    close(f.get('plot-y-max').value, 3 * Math.PI / 2);
    close(wave.view._boxZoomY.phase.min, -Math.PI / 4);
    close(wave.view._zoomBaseY.phase.max, 3 * Math.PI / 2);
    close(wave.settings.responseViewport.phase.yZoom.max, Math.PI / 2);
    f.change('plot-content', 'response');
    close(wave.view._boxZoomY.phase.max, Math.PI / 2);
    f.change('plot-content', 'samples');
    close(wave.view._boxZoomY.phase.min, -Math.PI / 4);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    close(restored.app.widgets.widgets.get(wave.id).settings.viewport.phase.yZoom.min, -Math.PI / 4);
    f.change('plot-phase-unit', 'degrees');
    close(wave.view._boxZoomY.phase.max, 90);
    close(wave.settings.plotYMinPhase, -90);
});

test('response time count stays independent through object switches capacity changes and reload', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave' });
    assert.equal(f.get('plot-window-points').value, '5');
    f.app.widgets.addChannel('constant');
    f.change('plot-window-points', '0.128');
    f.change('plot-content', 'response');
    assert.equal(f.get('plot-window-control').hidden, false);
    assert.equal(f.get('plot-window-points').value, '20');
    assert.equal(f.get('plot-response-sample-rate').value, '1000');
    assert.equal(wave.responseFrames.length, 20);
    assert.equal(wave.view.plotWindowPoints, 20);
    f.change('plot-window-points', '64');
    f.change('plot-content', 'samples');
    assert.equal(wave.view.plotWindowPoints, 128);
    assert.equal(f.get('plot-window-points').value, '0.128');
    f.change('plot-content', 'response');
    f.change('max-points', '32');
    assert.equal(wave.responseFrames.length, 64);
    assert.equal(f.get('plot-window-points').value, '64');
    assert.match(f.get('plot-window-label').textContent, /当前控件/);
    assert.equal(Object.hasOwn(wave.settings, 'plotResponsePoints'), false);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    const saved = restored.app.widgets.widgets.get(wave.id);
    assert.equal(restored.app.getConfig().global.plotWindowSeconds, '0.128');
    assert.equal(Object.hasOwn(saved.settings, 'plotWindowPoints'), false);
    assert.equal(saved.responseFrames.length, 64);
    assert.equal(saved.settings.plotResponseTimePoints, '64');
    assert.equal(Object.hasOwn(saved.settings, 'plotResponsePoints'), false);
});

test('switching response spectral modes or changing their grid preserves the independent time zoom', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotContent: 'response', plotResponseTimePoints: '128' } });
    f.app.widgets.addChannel('constant');
    wave.view.vp.time.displayCount = 32;
    f.change('plot-view-mode', 'frequency');
    assert.equal(wave.view.vp.time.displayCount, 32);
    f.change('plot-window-points', '0.064');
    assert.equal(wave.responseFrames.gridSize, 64);
    assert.equal(wave.view.vp.time.displayCount, 32);
    f.change('plot-view-mode', 'time');
    assert.equal(f.get('plot-window-points').value, '128');
    assert.equal(wave.view.vp.time.displayCount, 32);
});

test('sampled and response spectra share duration while response time remains per widget', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const first = f.app.widgets.create({ type: 'wave' });
    f.app.widgets.addChannel('constant');
    const second = f.app.widgets.create({ type: 'wave', settings: { plotContent: 'response', plotViewMode: 'frequency' } });
    f.change('plot-window-points', '0.128');
    assert.equal(first.view.plotWindowPoints, 128);
    assert.equal(second.view.plotWindowPoints, 20);
    assert.equal(second.responseFrames.gridSize, 128);
    assert.equal(second.responseFrames.count, 20);
    f.app.widgets.activate(first.id);
    assert.equal(f.get('plot-window-points').value, '0.128');
    f.change('plot-window-points', '0.064');
    assert.equal(second.responseFrames.gridSize, 64);
    const third = f.app.widgets.create({ type: 'wave' });
    assert.equal(third.view.plotWindowPoints, 64);
    f.change('max-points', '32');
    for (const widget of [first, third]) assert.equal(widget.view.plotWindowPoints, 32);
    assert.equal(second.responseFrames.gridSize, 32);
    const config = f.app.getConfig();
    assert.equal(config.global.plotWindowSeconds, '0.064');
    assert.ok(config.widgets.every(widget => !Object.hasOwn(widget.settings, 'plotWindowPoints')));
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    for (const widget of restored.app.widgets.widgets.values())
        assert.equal(widget.view.plotWindowPoints, widget.id === second.id ? 20 : 32);
    restored.app.widgets.activate(second.id);
    restored.change('plot-view-mode', 'time');
    restored.change('plot-window-points', '256');
    assert.equal(restored.app.getConfig().global.plotWindowSeconds, '0.064');
    assert.equal(restored.app.widgets.widgets.get(second.id).responseFrames.count, 256);
    restored.change('plot-view-mode', 'phase');
    assert.equal(restored.get('plot-window-points').value, '0.064');
    assert.equal(restored.app.widgets.widgets.get(second.id).responseFrames.frequencyForChannel(1).fftSize, 32);
});

test('raising the shared duration retains explicit capacity and takes effect when capacity grows', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('max-points', '1000');
    const first = f.app.widgets.create({ type: 'wave' });
    const raw = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'hex' } });
    const response = f.app.widgets.create({ type: 'wave', settings: { plotContent: 'response', plotViewMode: 'frequency' } });
    f.app.service.receive(Uint8Array.of(1, 2, 3));
    f.app.service.endStream();
    const retained = raw.source.frames.length;
    assert.equal(f.app.service.capacity, 1000);
    assert.equal(f.get('plot-window-points').max, '');
    f.change('plot-window-points', '5.5');
    assert.equal(first.view.plotWindowPoints, 1000);
    assert.equal(f.app.service.capacity, 1000);
    f.change('max-points', '6000');
    const config = f.app.getConfig();
    assert.equal(config.global.maxPoints, '6000');
    assert.equal(config.global.plotWindowSeconds, '5.5');
    assert.equal(f.get('max-points').value, '6000');
    assert.equal(f.app.service.capacity, 6000);
    for (const source of f.app.service.sources) assert.equal(source.frames.capacity, 6000);
    assert.equal(f.app.service.txFrames.capacity, 6000);
    assert.equal(raw.source.frames.length, retained);
    assert.equal(first.view.plotWindowPoints, 5500);
    assert.equal(response.responseFrames.gridSize, 5500);
    assert.equal(response.responseFrames.count, 20);
    f.app.widgets.activate(first.id);
    assert.equal(f.get('plot-window-points').value, '5.5');
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    restored.app.widgets.activate(first.id);
    assert.equal(restored.get('plot-window-points').value, '5.5');
    assert.equal(restored.get('max-points').value, '6000');
    assert.equal(restored.app.service.capacity, 6000);
    f.change('plot-window-points', '0.128');
    assert.equal(f.app.service.capacity, 6000);
    assert.equal(f.get('max-points').value, '6000');
});

test('independent response time counts and invalid shared counts never expand capture storage', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('max-points', '1000');
    const response = f.app.widgets.create({ type: 'wave', settings: { plotContent: 'response' } });
    f.change('plot-window-points', '5000');
    assert.equal(response.settings.plotResponseTimePoints, '5000');
    assert.equal(f.app.service.capacity, 1000);
    assert.equal(f.get('max-points').value, '1000');
    assert.equal(f.app.getConfig().global.plotWindowSeconds, '5');
    f.change('plot-view-mode', 'phase');
    for (const invalid of ['Infinity', '-1', 'not a duration', '0']) {
        assert.throws(() => f.app.widgets.setPlotWindowSeconds(invalid), /时长/);
        assert.equal(f.app.service.capacity, 1000);
        assert.equal(f.app.getConfig().global.plotWindowSeconds, '5');
        assert.equal(f.get('max-points').value, '1000');
    }
});

test('phase checkbox defaults to unwrapped and keeps each waveform choice through reload', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'phase' } });
    assert.equal(f.get('plot-phase-unwrap').type, 'checkbox');
    assert.equal(f.get('plot-phase-unwrap').checked, true);
    assert.equal(wave.view.phaseUnwrap, true);
    f.change('plot-phase-unwrap', false);
    assert.equal(wave.view.phaseUnwrap, false);
    assert.equal(wave.settings.plotPhaseUnwrap, false);
    const other = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'phase', plotPhaseUnwrap: true } });
    f.app.widgets.activate(wave.id);
    assert.equal(f.get('plot-phase-unwrap').checked, false);
    f.app.widgets.activate(other.id);
    assert.equal(f.get('plot-phase-unwrap').checked, true);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.app.widgets.activate(wave.id);
    assert.equal(restored.get('plot-phase-unwrap').checked, false);
});

test('display setting groups hide inapplicable axes and FFT controls for each plotting object', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.app.widgets.create({ type: 'wave' });
    assert.ok(f.get('plot-time-x-unit').closest('#plot-horizontal-settings'));
    assert.ok(f.get('plot-freq-y-scale').closest('#plot-vertical-settings'));
    assert.ok(f.get('plot-y-min').closest('#plot-vertical-settings'));
    assert.ok(f.get('plot-fft-window').closest('#plot-spectrum-settings'));
    assert.ok(f.get('plot-fft-remove-dc').closest('#plot-spectrum-settings'));
    assert.equal(f.get('plot-spectrum-settings').hidden, true);
    f.change('plot-view-mode', 'phase');
    assert.equal(f.get('plot-spectrum-settings').hidden, false);
    assert.equal(f.get('wrap-phase-options').hidden, false);
    f.change('plot-content', 'response');
    assert.equal(f.get('plot-spectrum-settings').hidden, true);
    assert.equal(f.get('plot-horizontal-settings').hidden, false);
    f.change('plot-view-mode', 'time');
    assert.equal(f.get('plot-horizontal-settings').hidden, true);
    f.change('plot-content', 'samples');
    assert.equal(f.get('plot-horizontal-settings').hidden, false);
});

test('one vertical scale choice drives magnitude conversion and amplitude spacing', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: {
        plotViewMode: 'frequency', plotMagnitudeUnit: 'amplitude', plotFreqYScale: 'log', channels: [{ visible: true }]
    } });
    assert.equal(f.get('plot-freq-y-scale').value, 'amplitude-log');
    assert.equal(f.get('plot-freq-y-scale').disabled, false);
    wave.source.frames.append([0.1], Uint8Array.of(1), 't', 1);
    for (const [unit, factor, expected] of [['db10', 10, -10], ['db20', 20, -20]]) {
        f.change('plot-freq-y-scale', unit);
        assert.equal(wave.view.magnitudeUnit, 'db');
        assert.equal(wave.view.dbFactor, factor);
        assert.equal(f.get('wrap-magnitude-scale').hidden, false);
        assert.equal(f.get('plot-freq-y-scale').value, unit);
        assert.equal(f.get('plot-freq-y-scale').disabled, false);
        assert.equal(wave.view._logY, false);
        const series = wave.view._collectWindowSeries(0, 1, new Map([[0, { mags: [0.1], phases: [0] }]]));
        assert.equal(series[0].mags[0], expected);
        assert.equal(wave.settings.plotFreqYScale, 'log');
    }
    f.change('plot-freq-y-scale', 'amplitude-linear');
    assert.equal(wave.view.magnitudeUnit, 'amplitude');
    assert.equal(f.get('plot-freq-y-scale').value, 'amplitude-linear');
    assert.equal(f.get('plot-freq-y-scale').disabled, false);
    assert.equal(wave.view._logY, false);
    f.change('plot-freq-y-scale', 'amplitude-log');
    assert.equal(wave.view._logY, true);
});

test('one horizontal scale choice updates unit and spacing together for amplitude and phase plots', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: {
        plotViewMode: 'frequency', plotFreqXUnit: 'bins', plotFreqXScale: 'log'
    } });
    assert.equal(f.get('plot-freq-x-scale').value, 'bins-log');
    for (const [choice, unit, scale] of [['bins-linear', 'bins', 'linear'], ['bins-log', 'bins', 'log'],
        ['hz-linear', 'hz', 'linear'], ['hz-log', 'hz', 'log']]) {
        f.change('plot-freq-x-scale', choice);
        assert.equal(wave.view.freqXUnit, unit);
        assert.equal(wave.view.freqXScale, scale);
        assert.equal(wave.settings.plotFreqXUnit, unit);
        assert.equal(wave.settings.plotFreqXScale, scale);
    }
    f.change('plot-view-mode', 'phase');
    assert.equal(f.get('plot-freq-x-scale').value, 'hz-log');
    f.change('plot-freq-x-scale', 'bins-linear');
    f.change('plot-view-mode', 'frequency');
    assert.equal(f.get('plot-freq-x-scale').value, 'bins-linear');
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.app.widgets.activate(wave.id);
    assert.equal(restored.get('plot-freq-x-scale').value, 'bins-linear');
});

test('amplitude and dB bounds stay independent across unit changes and configuration reload', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'frequency', plotMagnitudeUnit: 'amplitude' } });
    f.change('plot-y-scale-mode', 'manual');
    f.change('plot-y-max', '3');
    f.change('plot-y-min', '0.2');
    f.change('plot-freq-y-scale', 'db10');
    f.change('plot-y-scale-mode', 'manual');
    f.change('plot-y-min', '-50');
    f.change('plot-y-max', '10');
    f.change('plot-freq-y-scale', 'amplitude-linear');
    assert.equal(f.get('plot-y-min').value, '0.2');
    assert.equal(f.get('plot-y-max').value, '3');
    f.change('plot-freq-y-scale', 'db20');
    assert.equal(f.get('plot-y-min').value, '-50');
    assert.equal(f.get('plot-y-max').value, '10');
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.app.workspace.activate(wave.id);
    assert.equal(restored.get('plot-freq-y-scale').value, 'db20');
    assert.equal(restored.get('plot-freq-y-scale').disabled, false);
    assert.equal(restored.get('plot-y-min').value, '-50');
});

test('legacy dB coefficients and automatic defaults map to combined choices without changing phase settings', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'frequency', plotMagnitudeUnit: 'db', plotDbFactor: '10' } });
    assert.equal(f.get('plot-freq-y-scale').value, 'db10');
    const automatic = f.app.widgets.create({ type: 'wave', settings: { plotViewMode: 'frequency', plotContent: 'response', plotMagnitudeUnit: 'auto', plotDbFactor: '20' } });
    assert.equal(f.get('plot-freq-y-scale').value, 'db20');
    f.change('plot-content', 'samples');
    assert.equal(f.get('plot-freq-y-scale').value, 'amplitude-linear');
    f.change('plot-view-mode', 'phase');
    assert.equal(f.get('wrap-magnitude-scale').hidden, true);
    assert.equal(automatic.view.displayMode, 'phase');
    f.app.workspace.activate(wave.id);
    assert.equal(f.get('plot-freq-y-scale').value, 'db10');
});
test('waveform FFT overlap is shared between sampled spectral modes', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const wave = f.app.widgets.create({ type: 'wave' });
    const enable = f.get('plot-fft-step-enabled'), overlap = f.get('plot-fft-overlap');
    const slider = f.get('plot-fft-overlap-slider'), group = f.get('plot-spectrum-settings');
    assert.equal(f.get('plot-compute-window-control').hidden, true);
    assert.equal(f.get('plot-view-mode').parentElement.querySelector('label').textContent, '绘图模式');
    f.change('plot-view-mode', 'frequency');
    assert.equal(f.get('plot-compute-window-control').hidden, false);
    assert.equal(group.hidden, false);
    assert.equal(enable.checked, false);
    f.change(enable.id, true);
    assert.equal(overlap.value, '50');
    assert.equal(slider.parentElement, overlap.parentElement);
    f.change(overlap.id, '0');
    assert.equal(wave.settings.plotFftOverlap, 0);
    assert.equal(slider.value, '0');
    f.change(overlap.id, '76');
    assert.equal(wave.settings.plotFftOverlap, 0);
    f.change('plot-view-mode', 'phase');
    assert.equal(overlap.value, '0');
    f.change(enable.id, false);
    f.change(enable.id, true);
    assert.equal(overlap.value, '0');
    f.change('plot-content', 'response');
    assert.equal(group.hidden, true);
    f.change('plot-view-mode', 'time');
    assert.equal(f.get('plot-compute-window-control').hidden, true);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    const saved = restored.app.widgets.widgets.get(wave.id).settings;
    assert.deepEqual([saved.plotFftStepEnabled, saved.plotFftOverlap], [true, 0]);
});
test('numeric wheel leaves the focused field unchanged and scrolls its pane', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.app.widgets.create({ type: 'wave' });
    const numeric = f.get('plot-window-points'), pane = f.get('tab-waveform-config');
    f.window.getComputedStyle = element => ({ overflowY: element === pane ? 'auto' : 'visible', overflowX: 'visible' });
    Object.defineProperty(pane, 'scrollHeight', { value: pane.clientHeight + 500 });
    numeric.focus();
    let prevented = false;
    f.document.dispatchEvent({ type: 'wheel', target: numeric, deltaY: 40, cancelable: true,
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(pane.scrollTop, 40);
    assert.equal(f.document.activeElement, numeric);
    assert.equal(numeric.value, '5');
});
