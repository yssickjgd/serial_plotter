const test = require('node:test');
const assert = require('node:assert/strict');
const { bootArrayApplication: bootApplication } = require('./helpers/widgetAppHarness');
const { ProtocolModel } = require('../protocolModel');
const { Protocol } = require('../protocolEngine');
const { RoboMasterProtocol } = require('../robomasterProtocol');

function fixture(t) { const f = bootApplication(); t.after(() => f.app.dispose()); return f; }
function protocol() {
    return { id: 'position', endian: 'little', framing: { header: [170], fixedLength: 4 },
        command: { offset: 1, type: 'uint8' }, payloadOffset: 2,
        messages: [{ id: 'x', name: '位置', command: 1, fields: [{ name: 'value', type: 'int16' }] },
            { id: 'y', name: '温度', command: 2, fields: [{ name: 'value', type: 'int16' }] }] };
}

test('raw idle interval and parser timeout are separate drafts with independent live effects', async t => {
    const f=fixture(t);
    assert.ok(f.get('engine-idle-timeout'));
    assert.equal(f.get('engine-idle-timeout').value,'50');
    f.change('engine-idle-timeout','5');
    assert.equal(f.app.dataEngine.config.idleTimeouts.Data_Array,50);
    f.change('engine-raw-idle-timeout','15');
    f.change('engine-mode','Raw_Data');assert.equal(f.get('engine-residual-timeout-settings').hidden,true);
    f.change('engine-raw-idle-timeout','0');
    f.change('engine-mode','Self_Defined_Frame');assert.equal(f.get('engine-idle-timeout').value,'50');
    f.change('engine-idle-timeout','20');
    f.change('engine-mode','Data_Array');assert.equal(f.get('engine-idle-timeout').value,'5');
    assert.equal(f.get('engine-raw-idle-timeout').value,'15');
    assert.ok(f.get('max-raw-frame-bytes').closest('#engine-raw-records'));
    await f.app.engineView.apply();
    assert.equal(f.app.dataEngine.config.idleTimeouts.Data_Array,5);
    assert.equal(f.app.service.baseSource.parser.idleGapSeconds,.015);
    assert.equal(f.app.getConfig().dataEngine.rawIdleTimeouts.Raw_Data,0);
    const numeric = f.app.service.numericSource, raw = f.app.service.baseSource;
    f.app.serialAdapter.onDataCallback(Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127));
    const numericGeneration = numeric.generation;
    f.change('rebuild-history', false);
    f.change('engine-raw-idle-timeout','25'); await f.app.engineView.apply();
    assert.equal(numeric.generation, numericGeneration);
    assert.equal(numeric.frames.length, 1);
    const rawGeneration = raw.generation;
    f.change('engine-idle-timeout','8'); await f.app.engineView.apply();
    assert.equal(raw.generation, rawGeneration);
    assert.equal(raw.parser.idleGapSeconds,.025);
    const saved=f.app.getConfig(), restored=bootApplication(saved);t.after(()=>restored.app.dispose());
    assert.equal(restored.get('engine-idle-timeout').value,'8');
    restored.change('engine-mode','Raw_Data');assert.equal(restored.get('engine-raw-idle-timeout').value,'0');
    f.change('engine-idle-timeout','-1');await assert.rejects(f.app.engineView.apply(),/残帧/);
    assert.equal(f.app.dataEngine.config.idleTimeouts.Data_Array,8);
});

test('source footer lists all outstanding fields and removes edits which were reverted or applied', async t => {
    const f = fixture(t), footer = f.get('engine-status');
    f.selectConnection('primary');
    f.change('data-type', 'int16');
    f.change('max-raw-frame-bytes', '2048');
    f.change('channel-timebase-mode', 'fixed');
    assert.match(footer.textContent, /数据类型/);
    assert.match(footer.textContent, /原始帧分段上限/);
    assert.match(footer.textContent, /时间基准/);
    assert.doesNotMatch(f.get('channel-alignment-status').textContent, /待应用/);
    f.change('data-type', 'float32');
    assert.doesNotMatch(footer.textContent, /数据类型/);
    f.selectConnection('primary', 'engine-channels');
    const name = f.get('engine-channel-panel').querySelector('[data-role="channel-name"]');
    name.value = 'pressure'; name.dispatchEvent({ type: 'input', bubbles: true });
    assert.match(footer.textContent, /CH00001 名称/);
    f.click('serial-source-add');
    assert.doesNotMatch(footer.textContent, /CH00001 名称|时间基准/);
    assert.match(footer.textContent, /原始帧分段上限/);
    f.selectConnection('primary');
    assert.match(footer.textContent, /CH00001 名称/);
    assert.match(footer.textContent, /时间基准/);
    f.click('engine-validate');
    assert.match(footer.textContent, /校验通过/);
    assert.match(footer.textContent, /原始帧分段上限/);
    f.click('engine-apply'); await f.settle();
    assert.doesNotMatch(footer.textContent, /待应用/);
    assert.match(footer.textContent, /已应用/);
});

test('empty workspaces configure explicit parsing drafts and applying is the only live rule change', async t => {
    const f = fixture(t);
    assert.equal(f.app.widgets.widgets.size, 0);
    f.get('data-engine').querySelector('[data-tab="engine-channels"]').click();
    assert.equal(f.get('engine-channels').hidden, false); assert.equal(f.get('engine-parsing').hidden, true);
    f.get('data-engine').querySelector('[data-tab="engine-parsing"]').click();
    assert.ok(f.get('data-type').closest('#data-engine'));
    assert.equal(f.get('tab-waveform-frame'), null);
    f.change('data-type', 'int16');
    assert.equal(f.app.service.numericSource.format.dataType, 'float32');
    assert.match(f.get('engine-status').textContent, /草稿/);
    await f.app.engineView.apply();
    f.app.service.receive(Uint8Array.of(0x34, 0x12, 0, 0, 128, 127));
    assert.equal(f.app.service.numericSource.frames.getValue(0, 0), 0x1234);
    const wave = f.app.widgets.create({ type: 'wave' });
    assert.equal(wave.view.maxDrawFps, null);
    assert.equal(wave.source.frames.getValue(0, 0), 0x1234);
    assert.equal(f.app.getConfig().dataEngine.array.dataType, 'int16');
});

test('23-to-25 array cutover shifts the same channels and keeps both wire widths in history', async t => {
    const f = fixture(t), { service, dataEngine, widgets, engineView } = f.app;
    f.change('chk-header', true); f.change('chk-footer', false);
    const frame = (count, first) => {
        const bytes = new Uint8Array(count * 4 + 1), view = new DataView(bytes.buffer);
        bytes[0] = 0xab;
        for (let i = 0; i < count; i++) view.setFloat32(1 + 4 * i, first + i, true);
        return bytes;
    };
    f.change('channels-count', '23');
    await engineView.apply();
    await widgets.updateChannelDefinition({ id: 'total', number: 24, type: 'formula', expression: 'CH1+CH2' });
    await widgets.updateChannelDefinition({ id: 'calibrated', number: 25, type: 'formula', expression: 'CH24+CH3' });
    widgets.setChannelName(23, 'Sum');
    widgets.setChannelColor(23, '#654321');
    const wave = widgets.create({ type: 'wave' });
    widgets.setChannelVisible(23, true);
    const pose = widgets.create({ type: 'pose', settings: { bindings: { euler: [23, 24, 1] } } });
    const xy = widgets.create({ type: 'xy', settings: { pairs: [{ x: 1, y: 23, color: '#aabbcc' }] } });
    const histogram = widgets.create({ type: 'histogram', settings: { channel: 24 } });
    const byte = widgets.create({ type: 'byte', settings: { captureMode: 'hex' } });
    const old = frame(23, 1), otherOld = frame(23, 51), next = frame(25, 101);
    service.receive(old); service.receive(otherOld);
    const tail = Uint8Array.of(0xab, 0x12);
    service.receive(tail);
    engineView.channels.drafts.set('calibrated', { ...widgets.globals.channelDefinitions[1], expression: 'CH24+' });
    const numeric = service.numericSource, history = numeric.frames;
    assert.equal(history.length, 2);
    assert.equal(history.getValue(23, 0), 3);

    f.change('channels-count', '25');
    const originalNewParser = service._newParser;
    service._newParser = function(format, offset) {
        if (format.captureMode === 'number' && Number(format.channelsCount) === 25)
            throw new Error('模拟解析器初始化失败');
        return originalNewParser.call(this, format, offset);
    };
    try {
        await assert.rejects(engineView.apply(), /模拟解析器初始化失败/);
    } finally { service._newParser = originalNewParser; }
    assert.equal(widgets.globals.channelsCount, '23');
    assert.equal(dataEngine.config.array.channelsCount, '23');
    assert.equal(numeric.parser.channelsCount, 23);
    assert.equal(numeric.parser.writeOffset - numeric.parser.readOffset, tail.length);
    assert.equal(history.length, 2);
    assert.equal(widgets.getChannelRegistry().get('total').number, 24);
    assert.equal(pose.settings.bindings.euler[0], 23);
    assert.equal(xy.settings.pairs[0].y, 23);
    assert.equal(histogram.settings.channel, 24);

    const applying = engineView.apply();
    await f.settle();
    await applying;
    assert.equal(numeric.parser.channelsCount, 25);
    assert.equal(dataEngine.config.array.channelsCount, '25');
    assert.equal(widgets.getChannelRegistry().get('total').number, 26);
    assert.equal(widgets.getChannelRegistry().get('calibrated').number, 27);
    assert.equal(widgets.getChannelRegistry().get(24).name, 'CH00024');
    assert.equal(widgets.getChannelRegistry().get('total').name, 'Sum');
    assert.equal(widgets.globals.channelColors[25], '#654321');
    assert.equal(wave.view.getChannelMeta()[25].visible, true);
    assert.deepEqual([...pose.settings.bindings.euler], [25, 26, 1]);
    assert.equal(widgets.globals.channelDefinitions[1].expression, 'CH00026+CH00003');
    assert.equal(engineView.channels.drafts.get('calibrated').expression, 'CH00026+');
    assert.equal(xy.settings.pairs[0].x, 1);
    assert.equal(xy.settings.pairs[0].y, 25);
    assert.equal(histogram.settings.channel, 26);
    assert.equal(numeric.errors.at(-1).type, 'incomplete');
    assert.deepEqual([...numeric.errors.at(-1).bytes], [...tail]);
    assert.equal(numeric.frames, history);
    assert.equal(history.length, 2);
    assert.ok(Number.isNaN(history.getValue(23, 0)));
    assert.ok(Number.isNaN(history.getValue(24, 0)));
    assert.equal(history.getValue(25, 0), 3);
    assert.equal(history.getValue(26, 0), 6);

    service.receive(next.subarray(0, 37));
    service.receive(next.subarray(37));
    assert.deepEqual(Array.from({ length: history.length }, (_, i) => history.rawBytesAt(i).length), [93, 93, 101]);
    const rawLengths = source => Array.from({ length: source.frames.length }, (_, i) => source.frames.rawBytesAt(i).length);
    assert.deepEqual(rawLengths(byte.source), [93, 93, 2, 101]);
    assert.equal(history.getValue(23, 2), 124);
    assert.equal(history.getValue(24, 2), 125);
    assert.equal(history.getValue(26, 2), 306);
    f.change('engine-idle-timeout', '75');
    f.change('engine-raw-idle-timeout', '80');
    await engineView.apply();
    await service.setMaxRawFrameBytes(2048);
    const text = widgets.create({ type: 'byte', settings: { captureMode: 'text' } });
    assert.equal(text.source, byte.source);
    assert.deepEqual(rawLengths(text.source), [93, 93, 2, 101]);
    assert.deepEqual(rawLengths(numeric), [93, 93, 101]);
    const saved = JSON.parse(JSON.stringify(f.app.getConfig()));
    const validated = f.S.WidgetConfig.validateWorkspaceConfig(saved);
    assert.equal(validated.dataEngine.array.channelsCount, '25');
    assert.deepEqual(validated.widgets.find(item => item.id === xy.id).settings.pairs[0], xy.settings.pairs[0]);
    assert.equal(validated.widgets.find(item => item.id === histogram.id).settings.channel, 26);
});

test('raw mode preserves receive history without sampled values or widget parsing editors', async t => {
    const f = fixture(t), wave = f.app.widgets.create({ type: 'wave' });
    f.change('engine-mode', 'Raw_Data'); await f.app.engineView.apply();
    f.app.service.receive(Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127)); f.app.service.endStream();
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'engine' } });
    assert.equal(wave.source.frames.length, 0);
    assert.equal(byte.source, f.app.service.baseSource);
    assert.equal(byte.view.mode, 'hex');
    assert.equal(f.app.service.history.byteLength, 8);
    assert.equal(byte.source.frames.rawBytesAt(0).length, 8);
});

test('custom engine exposes structured records, separate message sequences and synchronized numeric output', async t => {
    const f = fixture(t); f.app.widgets.ensureRawChannels(2);
    const settings = f.app.dataEngine.serialize();
    Object.assign(settings, { mode: 'Self_Defined_Frame', protocols: [protocol()], protocolId: 'position',
        mappings: [{ channel: 0, messageId: 'x', path: 'value' }, { channel: 1, messageId: 'y', path: 'value' }] });
    await f.app.dataEngine.apply(settings, { rebuild: false }); f.app.widgets.rebindEngineSources();
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'engine' } });
    const x = f.app.widgets.create({ type: 'wave', settings: { engineSource: 'message:x' } });
    const y = f.app.widgets.create({ type: 'wave', settings: { engineSource: 'message:y' } });
    f.app.service.receive(Uint8Array.of(170, 1, 7, 0), { timestamp: 10000, arrival: 1000 });
    f.app.service.receive(Uint8Array.of(170, 2, 8, 0), { timestamp: 10002, arrival: 1002 });
    assert.equal(byte.view.mode, 'protocol');
    assert.equal(byte.source.frames.length, 2);
    assert.equal(x.source.frames.length, 1); assert.equal(y.source.frames.length, 1);
    assert.equal(x.source.frames.getValue(0, 0), 7); assert.equal(y.source.frames.getValue(1, 0), 8);
    assert.equal(f.app.dataEngine.syncSource.frames.getValue(0, 0), 7);
    assert.equal(f.app.dataEngine.syncSource.frames.getValue(1, 2), 8);
    assert.ok(f.get('widget-engine-source').options.length >= 3);
    const pose = f.app.widgets.create({ type: 'pose', settings: { engineSource: 'message:x', bindings: { euler: [0, 0, 0] } } });
    f.change('pose-cubeVisible', false);
    assert.equal(pose.settings.engineSource, 'message:x'); assert.equal(pose.source, x.source);
    const restored = f.app.getConfig();
    assert.equal(restored.dataEngine.protocolId, 'position');
    assert.equal(restored.widgets.find(w => w.id === x.id).settings.engineSource, 'message:x');
});

test('protocol mode previews Hex and idle text, prioritizes complete frames and replays unmatched bytes', async t => {
    const f = fixture(t);
    const engine = f.app.dataEngine;
    const schema = protocol();
    schema.framing.header = [65];
    schema.messages[0].command = 66;
    schema.messages[1].command = 67;
    const settings = { ...engine.serialize(), mode: 'Self_Defined_Frame', protocols: [schema], protocolId: schema.id };
    await engine.apply(settings, { rebuild: false });
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'engine' } });
    f.change('capture-mode', 'hex');
    const text = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'text', textBoundary: 'idle' } });
    await f.settle();
    assert.equal(byte.source, text.source);
    const frames = byte.source.frames;
    const rows = () => Array.from({ length: frames.length }, (_, index) => [...frames.rawBytesAt(index)]);
    const first = [65, 66, 88, 89], second = [65, 67, 90, 87], noise = [33, 34], tail = [65, 66, 35];
    const show = async widget => { f.app.workspace.activate(widget.id); await f.tick(1); };
    f.app.serialAdapter.onDataCallback(Uint8Array.of(...noise, ...first.slice(0, 2)));
    await show(byte);
    assert.equal(frames.length, 0);
    assert.match(byte.view.spacer.textContent, /21 22 41 42/);
    await show(text);
    assert.match(text.view.spacer.textContent, /!"AB/);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(...first.slice(2), ...second, ...tail));
    await show(byte);
    assert.equal(engine.recordsSource.frames.length, 2);
    assert.deepEqual(rows(), [noise, first, second]);
    assert.match(byte.view.spacer.textContent, /41 42 23/);
    await show(text);
    assert.match(text.view.spacer.textContent, /AB#/);
    await f.tick(50);
    assert.deepEqual(rows(), [noise, first, second, tail]);
    await show(byte);
    assert.equal(byte.view.lastRows.length, 4, 'the committed record replaces the preview');
    assert.equal(text.view.lastRows.length, 4);
    f.app.service.endStream();
    const rematch = engine.apply({ ...settings, protocols: [{ ...schema, framing: { ...schema.framing, header: [68] } }] });
    await f.settle(); await rematch;
    assert.deepEqual(rows(), [[...noise, ...first, ...second, ...tail]]);
    const restored = engine.apply(settings);
    await f.settle(); await restored;
    assert.deepEqual(rows(), [noise, first, second, tail]);
});

test('array mode gives Hex the configured wire boundaries and replays unmatched bytes by idle', async t => {
    const f = fixture(t), engine = f.app.dataEngine;
    assert.equal(f.app.service.maxRawFrameBytes, 1024);
    const array = { ...engine.config.array, dataType: 'uint16', enableHeader: true, headerHex: 'AA 55',
        enableFooter: true, footerHex: '0D' };
    const settings = { ...engine.serialize(), array };
    await engine.apply(settings, { rebuild: false });
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'hex' } });
    const service = f.app.service, frames = byte.source.frames;
    const rows = () => Array.from({ length: frames.length }, (_, index) => [...frames.rawBytesAt(index)]);
    const first = [0xAA, 0x55, 0x0D, 0x11, 0x0D], second = [0xAA, 0x55, 2, 3, 0x0D];
    const noise = [0xAA, 0x55, 9, 9, 9], tail = [0xAA, 0x55, 4];
    f.app.serialAdapter.onDataCallback(Uint8Array.of(...noise, first[0]));
    await f.tick(1);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(...first.slice(1), ...second, ...tail));
    await f.tick(1);
    assert.deepEqual(rows(), [noise, first, second]);
    assert.equal(service.numericSource.frames.length, 2);
    assert.ok(frames.timestampAt(1) < frames.timestampAt(2), 'a split frame keeps its first byte timestamp');
    await f.tick(50);
    assert.deepEqual(rows(), [noise, first, second, tail]);
    service.endStream();
    const rebuilt = engine.apply({ ...settings, array: { ...array, footerHex: '0E' } }, { rebuild: true });
    await f.settle(); await rebuilt;
    assert.deepEqual(rows(), [[...noise, ...first, ...second, ...tail]]);
    const restored = engine.apply(settings, { rebuild: true });
    await f.settle(); await restored;
    assert.deepEqual(rows(), [noise, first, second, tail]);
});

test('Hex has an independent boundary setting and text still shares its viewing rules', async t => {
    const f = fixture(t), controller = f.app.widgets, service = f.app.service;
    const hex = controller.create({ type: 'byte', settings: { captureMode: 'hex' } });
    const text = controller.create({ type: 'byte', settings: { captureMode: 'text', textBoundary: 'idle' } });
    assert.equal(f.get('text-boundary').options[0].textContent, '仅基本空闲断帧');
    assert.equal(f.get('text-boundary').options[1].textContent, '跟随数据引擎');
    assert.equal(text.source, hex.source);
    const hexSource = hex.source;
    f.change('text-boundary', 'idle-basic');
    await f.settle();
    assert.notEqual(text.source, hexSource);
    assert.equal(hex.source, hexSource);
    const basicHex = controller.create({ type: 'byte', settings: { captureMode: 'hex' } });
    assert.equal(f.get('hex-boundary').value, 'idle');
    assert.match(f.get('monitor-record-rule').textContent, /数组帧优先.*50 ms.*1024 B/);
    f.change('hex-boundary', 'idle-basic');
    assert.equal(basicHex.source, text.source);
    assert.match(f.get('monitor-record-rule').textContent, /仅基本空闲断帧.*50 ms.*1024 B/);
    f.selectConnection('primary', 'engine-raw-records');
    f.change('max-raw-frame-bytes', '2048'); f.click('engine-apply');
    assert.match(f.get('monitor-record-rule').textContent, /2048 B/);
    f.change('max-raw-frame-bytes', '63'); f.click('engine-apply');
    assert.match(f.get('engine-status').textContent, /原始帧分段上限/);
    assert.match(f.get('monitor-record-rule').textContent, /2048 B/);
    assert.equal(f.app.getConfig().global.textBoundary, 'idle-basic');
    const payload = Uint8Array.of(65, 66, 67, 68, 0, 0, 128, 127, 69, 70, 71, 72, 0, 0, 128, 127);
    f.app.serialAdapter.onDataCallback(payload);
    await f.tick(1);
    assert.equal(hexSource.frames.length, 2);
    assert.equal(text.source.frames.length, 0);
    assert.match(text.view.spacer.textContent, /ABCD.*EFGH/s);
    await f.tick(50);
    assert.equal(text.source.frames.length, 1);
    assert.deepEqual([...text.source.frames.rawBytesAt(0)], [...payload]);
    f.app.widgets.activate(text.id); f.change('widget-export-format', 'text');
    assert.equal(f.get('btn-widget-export').disabled, false);
    const saved = f.app.getConfig();
    assert.equal(saved.global.textBoundary, 'idle-basic');
    const loaded = bootApplication(saved);
    t.after(() => loaded.app.dispose());
    assert.notEqual(loaded.app.widgets.widgets.get(text.id).source, loaded.app.service.baseSource);
    assert.equal(loaded.app.widgets.widgets.get(basicHex.id).source, loaded.app.widgets.widgets.get(text.id).source);
    service.endStream();
    controller.activate(text.id);
    f.change('text-boundary', 'idle');
    await f.settle();
    assert.equal(text.source, hexSource);
    assert.equal(text.source.frames.length, 2);
});

test('channel names and formulas are global while widget selectors only change visibility', async t => {
    const f = fixture(t), controller = f.app.widgets;
    controller.setChannelName(0, '温度');
    const number = controller.addChannel('formula');
    await controller.updateChannelDefinition({ number, type: 'formula', expression: '温度+CH1' });
    assert.equal(controller.globals.channelDefinitions[0].expression, 'CH00001+CH00001');
    const id = controller.getChannelRegistry().get(number).id;
    controller.setChannelName(0, '温度C');
    assert.equal(controller.globals.channelDefinitions[0].expression, 'CH00001+CH00001');
    assert.equal(controller.getChannelRegistry().get(number).id, id);
    const a = controller.create({ type: 'wave' }), b = controller.create({ type: 'wave' });
    controller.setChannelVisible(0, true);
    assert.equal(b.view.channels[0].visible, true); assert.equal(a.view.channels[0].visible, false);
    assert.ok(f.get('channel-config-list').querySelector('[data-role="channel-name"]'));
    assert.equal(f.get('channel-config-list').querySelector('[data-role="channel-expression"]'), null);
    f.app.engineView.channels.refresh(); assert.match(f.get('engine-channel-panel').textContent, /CH00001/);
});

test('the primary source dialog exposes parsing, raw records and channel management without widgets', t => {
    const f = fixture(t);
    f.click('serial-manager-open'); f.selectConnection('primary', 'engine-parsing');
    const panel = f.get('connection-engine-panel'), engine = f.get('data-engine');
    assert.equal(panel.hidden, false);
    assert.ok(panel.contains(engine));
    assert.equal(f.get('engine-parsing').hidden, false);
    engine.querySelector('[data-tab="engine-channels"]').click();
    assert.equal(f.get('engine-channel-panel').hidden, false);
    assert.equal(f.get('engine-edit-actions').hidden, false);
    engine.querySelector('[data-tab="engine-raw-records"]').click();
    assert.equal(f.get('engine-raw-records').hidden, false);
    assert.equal(f.get('engine-edit-actions').hidden, false);
    f.get('serial-config-dialog').dispatchEvent({ type: 'cancel' });
    assert.equal(panel.hidden, false);
    assert.equal(f.get('engine-communication').hidden, false);
    assert.ok(panel.contains(engine));
    assert.equal(f.document.activeElement.id, 'engine-tab-communication');
});

test('causal synchronization lives in parsing and preserves its draft when irrelevant modes hide it', t => {
    const f = fixture(t), panel = f.get('engine-synchronization');
    assert.ok(panel.closest('#engine-parsing'), 'synchronization settings belong to the parsing panel');
    assert.equal(f.get('data-engine').querySelector('[data-tab="engine-synchronization"]'), null);
    assert.equal(panel.hidden, true);
    f.change('engine-mode', 'Self_Defined_Frame');
    assert.equal(panel.hidden, false);
    f.change('engine-sync-rate', '500');
    assert.equal(f.app.dataEngine.config.synchronization.sampleRate, 1000);
    assert.equal(f.app.getConfig().dataEngine.draft.synchronization.sampleRate, 500);
    f.change('engine-mode', 'Data_Array');
    assert.equal(panel.hidden, true);
    f.change('engine-mode', 'Self_Defined_Frame');
    assert.equal(panel.hidden, false); assert.equal(f.get('engine-sync-rate').value, '500');
});

test('new-field mapping stays a draft and applies after validating its future channel catalog', async t => {
    const f = fixture(t), view = f.app.engineView;
    view.draft.protocols = [protocol()]; view.draft.protocolId = 'position'; view.draft.mode = 'Self_Defined_Frame'; view.render();
    assert.ok(!f.get('engine-mapping-message'));
    for (const id of ['engine-mapping-path', 'engine-mapping-channel']) {
        assert.ok(f.get(id + '-toggle')?.classList.contains('channel-binding-toggle'));
        assert.ok(f.get(id + '-options')?.classList.contains('binding-channel-options'));
    }
    f.click('engine-mapping-path-toggle');
    const filter = f.get('engine-mapping-path-search');
    filter.value = '位置'; filter.dispatchEvent({ type: 'input' });
    f.get('engine-mapping-path-options').querySelectorAll('input').find(input => input.parentNode.textContent.includes('位置')).click();
    assert.equal(f.get('engine-mapping-create'), null);
    f.click('engine-mapping-add');
    assert.equal(f.app.getConfig().global.channelsCount, '1', 'draft mapping cannot clear or extend the live source');
    assert.equal(view.draft.mappings[0].channel, 0);
    await f.settle();
    assert.match(f.get('engine-status').textContent, /映射.*待应用/);
    const ready = view.apply(); await f.settle(); await ready; f.app.service.receive(Uint8Array.of(170, 1, 12, 0));
    assert.equal(f.app.getConfig().global.channelsCount, '1');
    assert.equal(f.app.getConfig().global.channelNames[0], 'payload_位置_value');
    assert.equal(f.app.dataEngine.outputs.get('message:x').frames.getValue(0, 0), 12);
});

function mapPositionField(f, field, channel = null) {
    f.click('engine-mapping-path-toggle');
    const search = f.get('engine-mapping-path-search');
    search.value = `payload.位置.${field}`; search.dispatchEvent({ type: 'input' });
    f.get('engine-mapping-path-options').querySelectorAll('input').find(input => input.type === 'radio').click();
    if (channel !== null) {
        f.click('engine-mapping-channel-toggle');
        f.get('engine-mapping-channel-options').querySelectorAll('input').find(input => input.value === String(channel)).click();
    }
    f.click('engine-mapping-add');
}

test('changing mappings applies to each next frame while other parsing settings stay staged', async t => {
    const f = fixture(t), { engineView: view, dataEngine: engine, service } = f.app;
    const schema = protocol();
    schema.messages[0].fields = [{ name: 'first', type: 'uint8' }, { name: 'second', type: 'uint8' }];
    view.draft.protocols = [schema]; view.draft.protocolId = schema.id;
    view.draft.mode = 'Self_Defined_Frame'; view.render();
    f.change('rebuild-history', false);
    await view.apply();
    const records = engine.recordsSource.frames, frames = engine.outputs.get('message:x').frames;
    const synchronized = engine.syncSource.frames;
    const put = (first, second) => service.receive(Uint8Array.of(170, 1, first, second));
    f.change('rebuild-history', true);
    f.change('engine-sync-rate', '0');
    f.change('engine-idle-timeout', '-1');

    mapPositionField(f, 'first'); await f.settle();
    put(12, 32);
    assert.equal(frames.getValue(0, 0), 12);
    assert.equal(synchronized.getValue(0, 0), 12);
    assert.equal(engine.config.synchronization.sampleRate, 1000);
    assert.equal(engine.config.idleTimeouts.Self_Defined_Frame, 50);
    assert.equal(engine.config.draft.synchronization.sampleRate, 0);
    assert.equal(engine.config.draft.idleTimeouts.Self_Defined_Frame, '-1');
    assert.equal(engine.globals.rebuildHistory, false);
    assert.equal(view.rebuildHistoryDraft(), true);

    mapPositionField(f, 'second', 0); await f.settle();
    put(15, 37);
    assert.equal(frames.getValue(0, 0), 12);
    assert.equal(frames.getValue(0, 1), 37);
    assert.equal(engine.config.mappings.length, 1);
    assert.equal(engine.config.mappings[0].fieldId, engine.compiled.messageById.get('x').fields[1].id);

    view.el('engine-mappings').querySelector('.engine-mapping-row').querySelector('button').click();
    await f.settle();
    put(18, 40);
    await f.tick(10);
    assert.equal(engine.isMappedRawChannel(0), false);
    assert.ok(Number.isNaN(frames.getValue(0, 2)));
    assert.equal(frames.getValue(0, 1), 37);
    assert.equal(synchronized.getValue(0, 0), 12);
    assert.ok(Number.isNaN(synchronized.getValue(0, synchronized.length - 1)));
    assert.equal(records.length, 3);
});

test('rapid creation of mappings persists distinct raw channels without leaving a pending rules draft', async t => {
    const f = fixture(t), { engineView: view, dataEngine: engine, service } = f.app;
    const schema = protocol();
    schema.messages[0].fields = [{ name: 'first', type: 'uint8' }, { name: 'second', type: 'uint8' }];
    view.draft.protocols = [schema]; view.draft.protocolId = schema.id;
    view.draft.mode = 'Self_Defined_Frame'; view.render();
    f.change('rebuild-history', false);
    await view.apply();
    mapPositionField(f, 'first', null);
    mapPositionField(f, 'second', null);
    await f.tick(200); await f.tick(200);
    service.receive(Uint8Array.of(170, 1, 13, 47));
    const frames = engine.outputs.get('message:x').frames;
    assert.equal(f.app.getConfig().global.channelsCount, '2');
    assert.equal(frames.getValue(0, 0), 13);
    assert.equal(frames.getValue(1, 0), 47);
    assert.equal(engine.config.draft, null);
    assert.deepEqual(Array.from(view.channels.channels, channel => channel.number), [1, 2]);
    await f.app.flushConfig();
    assert.deepEqual(JSON.parse(f.storage.get('serialplot_v3_config')).dataEngine.mappings.map(({ channel }) => channel), [0, 1]);
});

test('automatic removal cuts over a bound projection after in-flight capture drains', async t => {
    const f = fixture(t), { engineView: view, dataEngine: engine, service } = f.app;
    const schema = protocol();
    schema.messages[0].fields = [{ name: 'first', type: 'uint8' }, { name: 'second', type: 'uint8' }];
    view.draft.protocols = [schema]; view.draft.protocolId = schema.id;
    view.draft.mode = 'Self_Defined_Frame'; view.render();
    f.change('rebuild-history', false);
    await view.apply();
    mapPositionField(f, 'first');
    await f.settle();

    const raw = require('../backend/raw_kernel.cjs').createRawReplay();
    const streams = require('../backend/protocol_kernel.cjs').createProtocolStreams();
    const { runProtocolSync } = require('../backend/protocol_sync_kernel.cjs');
    const context = new Map();
    let release, recovering = 0;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(release);
    const backend = {
        state: 'bound', session: 'mapping-cutover',
        supportsAnalysis: task => task.kind === 'protocol-sync',
        async runAnalysis(task) {
            if (task.kind === 'protocol-sync') return runProtocolSync(task, context);
            if (task.kind.startsWith('raw-')) return raw.run(task);
            assert.equal(task.kind, 'protocol-stream-batch');
            if (++recovering === 1) await gate;
            return streams.run(task);
        }
    };
    service.workerPool.backend = backend;
    service.setBackendProjection(backend);
    const receive = (offset, arrival, first) => service.receive(Uint8Array.of(170, 1, first, 0),
        { backendCapture: true, transportSequence: offset, arrival, timestamp: 1000 + arrival });
    receive(0, 10, 32);
    view.el('engine-mappings').querySelector('.engine-mapping-row').querySelector('button').click();
    await f.tick(10);
    receive(4, 20, 48);
    assert.equal(engine.isMappedRawChannel(0), true);
    assert.equal(service.history.endByte, 4);
    release();
    await f.settle();
    await service.waitForBackendProjections();
    await f.tick(10);
    await engine.flushProtocolTable();
    assert.equal(service.history.endByte, 8);
    const frames = engine.outputs.get('message:x').frames, synchronized = engine.syncSource.frames;
    assert.equal(frames.length, 2);
    assert.equal(frames.getValue(0, 0), 32);
    assert.ok(Number.isNaN(frames.getValue(0, 1)));
    assert.equal(synchronized.getValue(0, 0), 32);
    assert.ok(Number.isNaN(synchronized.getValue(0, synchronized.length - 1)));
});

test('custom-frame mapping disambiguates indexed paths without a separate message chooser', async t => {
    const f = fixture(t), view = f.app.engineView;
    const schema = protocol();
    schema.framing.fixedLength = 6;
    for (const message of schema.messages) message.fields = [{ name: '样点', type: 'int16', count: 2 }];
    view.draft.protocols = [ProtocolModel.toUnified(schema)]; view.draft.protocolId = schema.id;
    view.draft.mode = 'Self_Defined_Frame'; view.render();
    const pickers = ['path', 'channel'];
    const search = (field, query) => {
        f.click('engine-mapping-' + field + '-toggle');
        const filter = f.get('engine-mapping-' + field + '-search');
        filter.value = query; filter.dispatchEvent({ type: 'input' });
        return f.get('engine-mapping-' + field + '-options').querySelectorAll('input').filter(input => input.type === 'radio');
    };
    assert.ok(pickers.every(field => f.get('engine-mapping-' + field + '-search')?.type === 'search'));
    assert.ok(!f.get('engine-mapping-message'));
    const fields = search('path', '样点[1]');
    assert.equal(fields.length, 2);
    fields.find(input => input.parentNode.textContent.includes('温度')).click();
    f.click('engine-mapping-path-toggle');
    assert.equal(f.get('engine-mapping-path-toggle').textContent, 'payload.温度.样点[1]');
    f.click('engine-mapping-path-toggle');
    assert.deepEqual(search('channel', 'CH1').map(input => input.value), ['']);
    f.click('engine-mapping-channel-toggle');
    f.click('engine-mapping-add');
    const mapping = view.draft.mappings[0];
    assert.equal(mapping.messageId, 'y');
    assert.equal(mapping.path, '样点[1]');
    assert.equal(mapping.channel, 0);
    const ready = view.apply(); await f.settle(); await ready;
    f.app.service.receive(Uint8Array.of(170, 2, 12, 0, 34, 0));
    assert.equal(f.app.dataEngine.outputs.get('message:y').frames.getValue(0, 0), 34);
});

test('RoboMaster field picker shows the payload hierarchy and maps shared header fields', async t => {
    const f = fixture(t), view = f.app.engineView, schema = RoboMasterProtocol.createSchema();
    view.draft.protocols = [schema]; view.draft.protocolId = schema.id;
    view.draft.mode = 'Self_Defined_Frame'; view.render();
    const map = (query, title) => {
        f.click('engine-mapping-path-toggle');
        const filter = f.get('engine-mapping-path-search');
        filter.value = query; filter.dispatchEvent({ type: 'input' });
        const fields = f.get('engine-mapping-path-options').querySelectorAll('input');
        fields.find(input => input.parentNode.textContent.startsWith(title)).click();
        f.click('engine-mapping-add');
    };
    map('payload.比赛状态数据.game_type_progress.game_progress', 'payload.比赛状态数据.game_type_progress.game_progress');
    map('header.cmd_id', 'header.cmd_id');
    assert.match(view.el('engine-mappings').textContent, /CH00001 ← payload\.比赛状态数据\.game_type_progress\.game_progress/);
    assert.equal(view.draft.mappings[0].messageId, 'rm2026.0001');
    assert.equal(view.draft.mappings[0].path, 'game_type_progress.game_progress');
    assert.equal(view.draft.mappings[1].messageId, schema.messages[0].id);
    const ready = view.apply(); await f.settle(); await ready;
    const game = Protocol.encode(schema, 'rm2026.0001', {
        game_type_progress: { game_type: 1, game_progress: 4 }, stage_remain_time: 300, SyncTimeStamp: 123n
    });
    const result = Protocol.encode(schema, 'rm2026.0002', { winner: 1 });
    f.app.service.receive(game);
    f.app.service.receive(result);
    const engine = f.app.dataEngine;
    const frames = engine.outputs.get('message:rm2026.0001').frames;
    assert.equal(frames.getValue(0, 0), 4);
    assert.equal(frames.getValue(1, 0), 1);
    assert.equal(engine.outputs.get('message:rm2026.0002').frames.getValue(1, 0), 2);

    const backend = require('../backend/protocol_kernel.cjs').createProtocolStreams();
    const { events } = backend.run({ kind: 'protocol-stream-batch', stream: 'robomaster-mapping',
        format: engine.backendProtocolFormat(), chunks: [
            { bytes: game, stamp: { byteOffset: 0, arrival: 1000 } },
            { bytes: result, stamp: { byteOffset: game.length, arrival: 1001 } }
        ] });
    assert.deepEqual(events.map(event => event.projection.values.sort()), [[[0, 4], [1, 1]], [[1, 2]]]);
});

test('custom-frame channel management lists only mappings for the draft protocol', async t => {
    const f = fixture(t), view = f.app.engineView, { channels } = view, schema = protocol();
    f.change('channels-count', '25');
    await view.apply();
    assert.equal(channels.status.textContent, '25 个通道');
    view.draft.protocols = [schema]; view.draft.protocolId = schema.id; view.render();
    f.change('engine-mode', 'Self_Defined_Frame');
    assert.equal(channels.status.textContent, '0 个通道');
    assert.equal(f.app.dataEngine.config.mode, 'Data_Array');
    f.click('engine-mapping-path-toggle');
    const filter = f.get('engine-mapping-path-search');
    filter.value = '位置'; filter.dispatchEvent({ type: 'input' });
    f.get('engine-mapping-path-options').querySelectorAll('input')
        .find(input => input.parentNode.textContent.includes('位置')).click();
    f.click('engine-mapping-channel-toggle');
    const choices = () => f.get('engine-mapping-channel-options').querySelectorAll('input').filter(input => input.type === 'radio');
    assert.deepEqual(choices().map(input => input.parentElement.textContent), ['新增通道']);
    choices()[0].click();
    f.click('engine-mapping-add');
    assert.deepEqual(Array.from(channels.channels, channel => channel.number), [1]);
    const ready = view.apply(); await f.settle(); await ready;
    assert.deepEqual(Array.from(channels.channels, channel => channel.name), ['payload_位置_value']);
    f.click('engine-mapping-channel-toggle');
    assert.deepEqual(choices().map(input => input.parentElement.textContent), ['新增通道', 'CH00001 · payload_位置_value']);
    choices()[0].click();
    f.click('engine-mapping-path-toggle');
    const repeated = f.get('engine-mapping-path-search');
    repeated.value = 'payload.位置.value'; repeated.dispatchEvent({ type: 'input' });
    f.get('engine-mapping-path-options').querySelectorAll('input').find(input => input.type === 'radio').click();
    f.click('engine-mapping-add');
    await f.settle();
    assert.deepEqual(Array.from(channels.channels, channel => channel.name), ['payload_位置_value', 'CH00002']);
    view.el('engine-mappings').querySelector('.engine-mapping-row').querySelector('button').click();
    view.el('engine-mappings').querySelector('.engine-mapping-row').querySelector('button').click();
    assert.equal(channels.status.textContent, '0 个通道');
    for (let i = 0; i < 10 && view.applications.has(f.app.dataEngine); i++) await f.tick(50);
    assert.equal(view.applications.has(f.app.dataEngine), false);
    assert.equal(f.app.dataEngine.isMappedRawChannel(0), false);
    assert.equal(f.app.dataEngine.isMappedRawChannel(1), false);
    assert.equal(f.app.getConfig().global.channelsCount, '25');
});

test('all custom-frame mappings and their expiry settings appear on one page', async t => {
    const schema = protocol();
    const channels = 32;
    const mappings = Array.from({ length: channels }, (_, channel) => ({
        protocolId: schema.id, messageId: 'x', path: 'value', channel
    }));
    mappings.push({ protocolId: schema.id, messageId: 'y', path: 'value', channel: channels - 1 });
    const f = bootApplication({ version: 3, global: { channelsCount: String(channels) }, widgets: [],
        dataEngine: { mode: 'Self_Defined_Frame', protocolId: schema.id, protocols: [schema], mappings } });
    t.after(() => f.app.dispose());
    const host = f.get('engine-mappings');
    const rows = () => host.querySelectorAll('.engine-mapping-row');
    const expiry = () => f.get('engine-expiry').querySelectorAll('input');
    assert.equal(rows().length, mappings.length);
    assert.equal(host.querySelector('.sidebar-pager'), null);
    assert.equal(Array.from(host.children).at(-1).textContent, '33 个映射');
    assert.equal(expiry().length, channels);
    const last = expiry().at(-1);
    last.value = '1.5'; last.dispatchEvent({ type: 'change' });
    assert.equal(f.app.getConfig().dataEngine.draft.synchronization.expiry[channels - 1], 1.5);
    rows().at(-1).querySelector('button').click();
    await f.settle();
    assert.equal(rows().length, channels);
    assert.equal(expiry().length, channels);
});

test('memory-incompatible imports fail before replacing widgets, global settings or histories', t => {
    const f = fixture(t); f.app.widgets.create({ type: 'wave' });
    f.app.service.receive(Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127));
    const before = JSON.stringify(f.app.getConfig()), config = f.app.getConfig();
    Object.assign(config.global, { captureMemoryMiB: 64, channelsCount: '130', channelNames: [], channelRecords: [],
        channelDefinitions: Array.from({ length: 130 }, (_, index) => ({ number: 131 + index, type: 'formula', expression: `CH${index + 1}[-65536]` })) });
    assert.throws(() => f.app.applyConfig(config), /内存预算/);
    assert.equal(JSON.stringify(f.app.getConfig()), before);
    assert.equal(f.app.service.numericSource.frames.getValue(0, 0), 1);
    const malformed = f.app.getConfig(); malformed.dataEngine.draft = {};
    assert.throws(() => f.app.applyConfig(malformed), /草稿/);
    assert.equal(JSON.stringify(f.app.getConfig()), before);
});

test('full configuration replacement reapplies definitions even when wire parsing rules match', async t => {
    const f = fixture(t), number = f.app.widgets.addChannel('formula'), config = f.app.getConfig();
    config.global.channelDefinitions[0].expression = 'CH1*3';
    f.app.applyConfig(config); await f.settle();
    f.app.service.receive(Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127));
    assert.equal(f.app.service.numericSource.frames.getValue(number - 1, 0), 3);
});

test('regular structured sends and grouped commands use the applied protocol and common TX records', async t => {
    const f = fixture(t), settings = f.app.dataEngine.serialize();
    settings.protocols = [protocol()]; settings.protocolId = 'position';
    await f.app.dataEngine.apply(settings);
    f.app.regularProtocolView.setValue({ protocolId: 'position', messageId: 'x', fields: { value: 258 } });
    f.change('send-mode', 'protocol');
    assert.equal(f.get('send-input').hidden, true); assert.equal(f.get('protocol-send-panel').hidden, false);
    const sent = []; f.app.serialAdapter.send = async bytes => { sent.push([...bytes]); return true; };
    f.app.serialAdapter.onConnectStatusChange(true);
    assert.equal(await f.app.sendController.sendOnce(), true);
    assert.deepEqual(sent[0], [170, 1, 2, 1]);
    const id = f.app.commandLibrary.add('command');
    f.app.commandLibrary.update(id, { mode: 'protocol', protocol: { protocolId: 'position', messageId: 'y', fields: { value: -2 } } });
    assert.equal(await f.app.commandRunner.start(id), true);
    assert.deepEqual(sent[1], [170, 2, 254, 255]);
    assert.equal(f.app.service.txFrames.length, 2);
    const saved = f.app.getConfig(); assert.equal(saved.send.mode, 'protocol'); assert.equal(saved.send.protocol.messageId, 'x');
});

test('structured widget exports follow field selection and skip invalid frames', async t => {
    const f = fixture(t), settings = f.app.dataEngine.serialize();
    Object.assign(settings, { mode: 'Self_Defined_Frame', protocols: [protocol()], protocolId: 'position',
        mappings: [{ channel: 0, messageId: 'x', path: 'value' }] });
    await f.app.dataEngine.apply(settings, { rebuild: false }); f.app.widgets.rebindEngineSources();
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'engine', protocolFieldPaths: ['value'] } });
    f.app.widgets.activate(byte.id);
    f.app.service.receive(Uint8Array.of(170, 1, 7, 0));
    f.change('widget-export-format', 'csv');
    const pending = f.app.exportWidgetData(); for (let index = 0; index < 30; index++) await f.tick(10);
    assert.equal(await pending, true);
    const csv = await f.blobs.at(-1).text(); assert.match(csv, /MessageId/); assert.match(csv, /位置/); assert.match(csv, /,7\r\n/);
    f.change('widget-export-format', 'engine-text');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /value=7/);
    assert.ok(!f.get('export-source').options.some(option => option.value === 'numeric'));
});
