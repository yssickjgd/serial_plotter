const test = require('node:test');
const assert = require('node:assert/strict');
const { bootArrayApplication: bootApplication } = require('./helpers/widgetAppHarness');

function saveSerialConfig(f) { f.click('engine-apply'); }
function addSerial(f, fields = {}) {
    if (!f.get('serial-config-dialog').open) f.click('serial-manager-open');
    f.click('serial-source-add');
    for (const [id, value] of Object.entries(fields)) f.change(id, value);
}

function channelNumbers(view) {
    return Array.from(view.channels, channel => channel.number);
}

test('a microphone shows the negotiated channels instead of the inherited 25-channel catalog', async t => {
    const f = bootApplication({ version: 3, global: { channelsCount: '25' },
        dataEngine: { mode: 'Data_Array' }, widgets: [] });
    t.after(() => f.app.dispose());
    addSerial(f);
    f.selectConnection('serial-2', 'engine-communication');
    f.change('conn-type', 'microphone');
    const source = f.app.serialSources.get('serial-2');
    const view = f.app.engineView.channels;
    assert.deepEqual(channelNumbers(view), [1]);
    let channelCount = 2;
    source.adapter.connect = async function(_device, configure) {
        const info = { label: 'Test microphone', trackRate: 48000, sampleRate: 48000, channels: channelCount };
        await configure(info);
        this.info = info;
        this.statusCallback(true);
    };
    f.click('serial-2-connect');
    await f.tick(1);
    assert.equal(source.connected, true);
    assert.deepEqual(channelNumbers(view), [1, 2]);
    assert.equal(f.app.widgets.getChannelRegistry(source.capture).rawCount, 25);

    f.click('serial-manager-close');
    const widget = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'serial-2' } });
    const rows = f.get('channel-config-list').children.filter(row => row.dataset.channelNumber);
    assert.deepEqual(rows.map(row => Number(row.dataset.channelNumber)), [1, 2]);
    assert.equal(widget.settings.connectionSource, 'serial-2');

    const restored = bootApplication(f.app.getConfig());
    t.after(() => restored.app.dispose());
    restored.selectConnection('serial-2', 'engine-channels');
    assert.deepEqual(channelNumbers(restored.app.engineView.channels), [1, 2]);

    f.selectConnection('serial-2', 'engine-communication');
    f.click('serial-2-connect'); await f.tick(1);
    channelCount = 1;
    f.click('serial-2-connect'); await f.tick(1);
    assert.equal(source.connected, true);
    assert.deepEqual(channelNumbers(view), [1]);
});

test('custom protocol channels keep their sparse numbers and omit inactive mappings from global auto-map', async t => {
    const setup = bootApplication({ version: 3, global: { channelsCount: '25' },
        dataEngine: { mode: 'Data_Array' }, widgets: [] });
    t.after(() => setup.app.dispose());
    addSerial(setup);
    const config = setup.app.getConfig(), source = config.serialSources.entries[0];
    const protocol = id => ({ id, endian: 'little', framing: { header: [170], fixedLength: 4 },
        command: { offset: 1, type: 'uint8' }, payloadOffset: 2,
        messages: [{ id: 'data', name: 'Temperature', command: 1, fields: [{ name: 'temperature', type: 'int16' }] }] });
    source.channelCount = 28;
    source.channelNames = Array.from({ length: 26 }, (_, index) => index === 25 ? 'Mapped' : setup.S.formatChannelId(index));
    Object.assign(source.engine, { mode: 'Self_Defined_Frame', protocols: [protocol('active'), protocol('inactive')],
        protocolId: 'active',
        mappings: [25, 27, 24].map((channel, i) => ({
            protocolId: i === 2 ? 'inactive' : 'active', messageId: 'data', path: 'temperature', channel
        })) });
    const f = bootApplication(config);
    t.after(() => f.app.dispose());
    assert.ok(f.app.serialSources.has('serial-2'), f.alerts.join('\n'));
    f.selectConnection('serial-2', 'engine-channels');
    const view = f.app.engineView.channels;
    assert.deepEqual(channelNumbers(view), [26, 28]);
    assert.equal(view.channels[0].name, 'Mapped');
    assert.match(view.list.children[0].textContent, /CH00026/);
    f.click('serial-manager-close');
    f.applyCommunicationSettings();
    const mapped = f.app.workspaceChannels.mappings.filter(entry => entry.sourceId === 'serial-2');
    assert.deepEqual(Array.from(mapped, entry => entry.number), [26, 28]);
    const saved = f.app.getConfig().serialSources.entries[0];
    assert.deepEqual(Array.from(saved.engine.mappings, entry => entry.channel), [25, 27, 24]);

    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-protocol', 'inactive');
    const applying = f.app.engineView.apply();
    for (let i = 0; i < 10; i++) await f.tick(20);
    assert.equal(await applying, true);
    assert.deepEqual(channelNumbers(view), [25]);
});

test('single-source fixed-rate waves can choose samples and restore the selection without changing the source clock', t => {
    const setup = bootApplication(); t.after(() => setup.app.dispose());
    const legacy = setup.app.getConfig();
    legacy.workspaceChannels.timebases.primary = { mode: 'fixed', sampleRate: 1000 };
    legacy.widgets = [{ id: 'wave-legacy', type: 'wave', title: '旧波形', settings: { plotTimeXUnit: 'samples' } }];
    const f = bootApplication(legacy); t.after(() => f.app.dispose());
    f.app.widgets.activate('wave-legacy');
    const wave = f.app.widgets.active, axis = f.get('plot-time-x-unit');
    assert.equal(axis.value, 's', 'legacy fixed-rate waves keep seconds by default');
    assert.equal(axis.disabled, false);

    f.change('plot-time-x-unit', 'samples');
    assert.equal(wave.view.timeXUnit, 'samples');
    assert.equal(wave.view.sampleRateHz, 1000);
    assert.equal(f.app.getConfig().workspaceChannels.timebases.primary.mode, 'fixed');

    const restored = bootApplication(JSON.parse(JSON.stringify(f.app.getConfig())));
    t.after(() => restored.app.dispose());
    restored.app.widgets.activate(wave.id);
    assert.equal(restored.get('plot-time-x-unit').value, 'samples');
    assert.equal(restored.app.widgets.active.view.timeXUnit, 'samples');

    f.applyCommunicationSettings();
    f.change('widget-connection-source', 'workspace');
    assert.equal(axis.disabled, true);
    assert.equal(axis.value, 's');
    assert.equal(wave.view.timeXUnit, 's');
    f.change('widget-connection-source', 'primary');
    assert.equal(axis.disabled, false);
    assert.equal(axis.value, 'samples');
    f.change('plot-time-x-unit', 's');
    assert.equal(wave.view.timeXUnit, 's');
});

async function waitForConnectionButton(f, id) {
    const button = f.get(id);
    for (let attempt = 0; button.disabled && attempt < 10; attempt++) await f.tick(1);
    assert.equal(button.disabled, false, id + ' becomes available');
}

async function chooseSerial(f, prefix = 'serial-primary') {
    f.click(prefix + '-bind');
    await waitForConnectionButton(f, prefix + '-connect');
}

function makePort() {
    let read;
    const port = {
        opened: null, closed: 0, openCount: 0,
        open: async options => { port.opened = options; port.openCount++; },
        close: async () => { port.closed++; },
        readable: { getReader: () => ({
            read: () => new Promise(resolve => { read = resolve; }),
            cancel: async () => read?.({ done: true }),
            releaseLock() {}
        }) },
        receive: bytes => read({ value: Uint8Array.from(bytes) })
    };
    return port;
}

test('additional serial connections keep independent raw histories and can export the selected source', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const primary = makePort(), secondary = makePort(), ports = [primary, secondary];
    f.context.navigator.serial = { requestPort: async () => ports.shift() };
    f.click('serial-manager-open');
    f.selectConnection('primary'); f.change('serial-baud', '2000000'); saveSerialConfig(f);
    await chooseSerial(f);
    addSerial(f, { 'serial-config-name': '第二路', 'serial-baud': '460800' });
    await chooseSerial(f, 'serial-2');
    assert.equal(primary.opened.baudRate, 2000000);
    assert.equal(secondary.opened.baudRate, 460800);
    f.selectConnection('primary');
    assert.equal(f.get('serial-baud').disabled, true);
    assert.equal(f.get('serial-config-save'), null);
    assert.equal(f.get('serial-config-offset').disabled, true);
    assert.equal(f.get('serial-config-reset'), null);

    primary.receive([0xa1, 0xa2]);
    secondary.receive([0xb1, 0xb2]);
    await f.tick(1);
    await f.tick(55);
    f.click('serial-2-connect'); await f.tick(1); await f.tick(1);
    assert.equal(primary.closed, 0);
    assert.equal(secondary.closed, 1);
    assert.equal(f.app.service.history.endByte, 2);
    assert.equal(f.app.serialSources.get('serial-2').capture.history.endByte, 2);
    assert.match(f.get('serial-2-status').textContent, /已断开.*RX 2 B/);
    assert.deepEqual(f.get('export-source').options.slice(0, 2).map(option => [option.value, option.textContent]),
        [['base', '主串口 · 原始记录'], ['serial-2', '第二路 · 原始记录']]);

    f.change('export-source', 'serial-2');
    f.change('export-format', 'binary');
    assert.equal(await f.app.exportData(), true);
    assert.deepEqual([...new Uint8Array(await f.blobs.at(-1).arrayBuffer())], [0xb1, 0xb2]);
    f.change('export-source', 'base');
    assert.equal(await f.app.exportData(), true);
    assert.deepEqual([...new Uint8Array(await f.blobs.at(-1).arrayBuffer())], [0xa1, 0xa2]);

    const config = f.app.getConfig();
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    restored.selectConnection('serial-2');
    assert.equal(restored.get('serial-config-name').value, '第二路');
    assert.equal(restored.get('serial-baud').value, '460800');
    assert.equal(restored.app.serialSources.get('serial-2').capture.history.endByte, 0);
    f.click('btn-clear'); await f.tick(1);
    assert.equal(f.app.serialSources.get('serial-2').capture.history.endByte, 0);
});

test('serial source settings validate atomically and removing a disconnected source preserves the shared capture pool', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    const source = f.app.serialSources.get('serial-2');
    const primaryPool = f.app.service.workerPool;
    assert.equal(source.capture.workerPool, primaryPool);
    assert.equal(source.capture.memory.limitBytes + f.app.service.memory.limitBytes, 8192 * 1048576);
    assert.equal(source.capture.dataEngine.mode, 'Raw_Data');
    const config = f.app.getConfig();
    config.serialSources.entries.push({ ...config.serialSources.entries[0] });
    assert.throws(() => f.app.applyConfig(config), /接收来源编号重复/);
    assert.equal(f.app.serialSources.get('serial-2'), source);
    f.app.python.request = async () => ({ header: {} });
    f.app.python.setState('bound');
    f.selectConnection('primary'); f.change('conn-type', 'udp'); saveSerialConfig(f); await f.tick(0);
    assert.ok(f.get('serial-source-add').closest('#serial-config-dialog'));
    assert.equal(f.get('serial-primary-bind').hidden, true);
    assert.equal(f.get('serial-primary-connect').disabled, false);
    f.click('serial-2-remove'); f.click('widget-delete-confirm');
    assert.equal(f.app.serialSources.size, 0);
    assert.equal(source.capture.disposed, true);
    assert.equal(primaryPool.disposed, false);
    assert.equal(f.app.service.memory.limitBytes, 8192 * 1048576 / 2, 'the primary source shares its budget with the applied global mapping');
    f.selectConnection('primary'); f.change('conn-type', 'serial'); saveSerialConfig(f);
    addSerial(f);
    const next = f.app.serialSources.get('serial-3');
    assert.ok(next);
    next.capture.receive(Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127));
    assert.equal(next.capture.numericSource.frames.length, 0);
});

test('serial data engines and widget input bindings isolate parsing and export per connection', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const engine = f.get('data-engine');
    assert.ok(f.get('connection-engine-content').contains(engine));
    assert.equal(f.get('sidebar').contains(engine), false);
    assert.equal(f.get('engine-splitter'), null);
    assert.equal(f.get('engine-connection-source'), null);
    f.click('serial-manager-open'); f.selectConnection('primary', 'engine-parsing');
    f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8');
    await f.app.engineView.apply();
    f.click('connection-engine-back');
    addSerial(f);
    const secondary = f.app.serialSources.get('serial-2');
    f.selectConnection('serial-2', 'engine-parsing');
    assert.ok(f.app.engineView.engine === secondary.capture.dataEngine);
    engine.querySelector('[data-tab="engine-raw-records"]').click();
    f.change('engine-raw-idle-timeout', '75');
    await f.app.engineView.apply();
    assert.equal(Number(secondary.capture.dataEngine.config.rawIdleTimeouts.Raw_Data), 75);
    assert.equal(Number(f.app.dataEngine.config.rawIdleTimeouts.Raw_Data), 50);
    f.click('connection-engine-back');
    assert.ok(f.get('connection-engine-content').contains(engine));
    assert.equal(f.get('connection-engine-panel').hidden, false);
    assert.equal(f.get('engine-communication').hidden, false);
    assert.equal(f.get('serial-manager-panel').hidden, false);
    assert.equal(f.document.activeElement.id, 'engine-tab-communication');
    f.selectConnection('serial-2', 'engine-parsing');
    assert.equal(f.get('engine-applied-mode').textContent, 'Raw_Data');
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false);
    f.change('data-type', 'uint16'); f.change('channels-count', '2');
    await f.app.engineView.apply();
    assert.equal(f.app.dataEngine.config.array.dataType, 'uint8');
    assert.equal(secondary.capture.dataEngine.config.array.dataType, 'uint16');
    f.click('connection-engine-back'); f.click('serial-manager-close');
    const mainWave = f.app.widgets.create({ type: 'wave' });
    const secondWave = f.app.widgets.create({ type: 'wave' });
    f.change('widget-connection-source', 'serial-2');
    f.app.widgets.setChannelVisible(1, true);
    const byte = f.app.widgets.create({ type: 'byte' });
    f.change('widget-connection-source', 'serial-2');
    f.change('capture-mode', 'engine');

    f.app.service.receive(Uint8Array.of(33));
    secondary.capture.receive(Uint8Array.of(0x34, 0x12, 0x78, 0x56));
    await f.settle();
    assert.equal(mainWave.source.frames.getValue(0, 0), 33);
    assert.equal(secondWave.source.frames.getValue(0, 0), 0x1234);
    assert.equal(secondWave.source.frames.getValue(1, 0), 0x5678);
    assert.equal(byte.source, secondWave.source);

    f.app.widgets.activate(secondWave.id);
    f.change('widget-export-format', 'csv');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /22136/);

    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    const restoredWave = restored.app.widgets.widgets.get(secondWave.id);
    assert.equal(restoredWave.settings.connectionSource, 'serial-2');
    assert.equal(restored.app.serialSources.get('serial-2').capture.dataEngine.config.array.channelsCount, '2');
});

test('secondary channel management edits and remaps its own catalog and persists definitions', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    const capture = f.app.serialSources.get('serial-2').capture;
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8');
    await f.app.engineView.apply();
    const engine = f.get('data-engine'), channelPanel = f.get('engine-channel-panel');
    engine.querySelector('[data-tab="engine-channels"]').click();
    assert.equal(channelPanel.hidden, false);
    const row = number => f.app.engineView.channels.list.children.find(item => item.dataset.channelNumber === String(number));
    const input = (number, role) => row(number).querySelector(`[data-role="${role}"]`);
    input(1, 'channel-name').value = 'temperature';
    input(1, 'channel-name').dispatchEvent({ type: 'change' });
    input(1, 'channel-color').value = '#123456';
    input(1, 'channel-color').dispatchEvent({ type: 'input' });
    saveSerialConfig(f);
    assert.equal(f.app.dataEngine.globals.channelNames[0], 'CH00001');
    assert.equal(capture.dataEngine.globals.channelNames[0], 'temperature');
    assert.equal(capture.dataEngine.globals.channelColors[0], '#123456');

    assert.equal(channelPanel.querySelector('[data-role="engine-channel-add"]').hidden, true);
    f.app.widgets.addChannel('formula', capture);
    await f.app.widgets.updateChannelDefinition({ ...capture.dataEngine.globals.channelDefinitions[0], expression: 'temperature * 2' }, {}, capture);
    await f.tick(10);
    capture.receive(Uint8Array.of(7));
    assert.equal(capture.numericSource.frames.getValue(1, 0), 14);
    const id = capture.dataEngine.globals.channelDefinitions[0].id;
    f.click('connection-engine-back'); f.click('serial-manager-close');
    const wave = f.app.widgets.create({ type: 'wave' });
    f.change('widget-connection-source', 'serial-2');
    f.app.widgets.setChannelVisible(1, true);

    f.click('serial-manager-open'); f.selectConnection('serial-2', 'engine-parsing');
    f.change('channels-count', '2'); await f.app.engineView.apply();
    assert.equal(capture.numericSource.frames.getValue(2, 0), 14);
    assert.equal(wave.view.getChannelMeta()[2].visible, true);
    capture.receive(Uint8Array.of(9, 4));
    assert.equal(capture.numericSource.frames.getValue(2, 1), 18);
    const config = f.app.getConfig();
    assert.equal(config.global.channelDefinitions.length, 0);
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    const copy = restored.app.serialSources.get('serial-2').capture;
    assert.equal(copy.dataEngine.globals.channelDefinitions[0].id, id);
    assert.equal(copy.dataEngine.globals.channelDefinitions[0].number, 3);
    assert.equal(copy.dataEngine.globals.channelColors[0], '#123456');
    copy.receive(Uint8Array.of(5, 2));
    assert.equal(copy.numericSource.frames.getValue(2, 0), 10);
});

test('dragged source order refreshes every source picker and drives global remapping on apply', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array');
    assert.equal(await f.app.engineView.apply(), true);
    addSerial(f, { 'conn-type': 'microphone' });
    f.click('serial-manager-close');
    f.applyCommunicationSettings();
    await f.tick(0);

    const workspace = f.app.workspaceChannels, controller = f.app.widgets;
    const originalOrder = ['primary', 'serial-2', 'serial-3'];
    const mappings = () => Array.from(workspace.mappings, entry => entry.sourceId);
    assert.deepEqual(mappings(), originalOrder);
    controller.addChannel('formula', workspace);
    await controller.updateChannelDefinition({ ...workspace.dataEngine.globals.channelDefinitions[0],
        expression: 'CH1 - CH2' }, {}, workspace);
    const wave = controller.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    controller.setChannelVisible(0, true);
    controller.setChannelColor(0, '#113355', workspace);
    controller.setChannelColor(1, '#224466', workspace);
    f.change('export-source', 'serial-3');
    f.change('send-connection-source', 'serial-2');
    f.change('sidebar-alignment-source', 'serial-2');
    f.change('sidebar-sampling-source', 'serial-3');

    f.click('serial-manager-open');
    const nav = f.get('serial-source-nav');
    const primary = nav.children[0], transfer = { setData() {} };
    for (const source of [...nav.children].slice(1)) {
        source.querySelector('.serial-source-choice').dispatchEvent({ type: 'dragstart', dataTransfer: transfer });
        primary.dispatchEvent({ type: 'dragover', clientY: 1, dataTransfer: transfer });
        primary.dispatchEvent({ type: 'drop', dataTransfer: transfer });
    }
    const order = ['serial-2', 'serial-3', 'primary'];
    assert.deepEqual(nav.children.map(row => row.dataset.sourceId), order);
    const checkOrder = view => {
        const options = id => view.get(id).options.map(option => option.value);
        assert.deepEqual(options('sidebar-alignment-source'), order);
        assert.deepEqual(options('sidebar-sampling-source'), order);
        assert.deepEqual(options('widget-connection-source').slice(0, 3), order);
        assert.deepEqual(options('send-connection-source'), ['serial-2', 'primary']);
        assert.deepEqual(options('export-source'), ['serial-2', 'serial-3', 'base']);
    };
    checkOrder(f);
    for (const [id, value] of Object.entries({ 'widget-connection-source': 'workspace',
        'export-source': 'serial-3', 'send-connection-source': 'serial-2',
        'sidebar-alignment-source': 'serial-2', 'sidebar-sampling-source': 'serial-3' }))
        assert.equal(f.get(id).value, value);
    const ranges = () => f.get('workspace-channel-ranges').children.map(row => row.textContent.split(' · '));
    const [first, second, third] = ranges();
    assert.deepEqual([first[1], second[1], third[1]], ['CH00002', 'CH00003', 'CH00001']);
    assert.deepEqual(mappings(), originalOrder, 'dragging must not change assigned channels');
    assert.equal(workspace.dataEngine.globals.channelDefinitions[0].expression, 'CH00001 - CH00002');

    f.selectConnection('primary', 'engine-channels');
    const stagedColor = f.get('engine-channel-panel').querySelector('[data-role="channel-color"]');
    stagedColor.value = '#7799bb'; stagedColor.dispatchEvent({ type: 'input', bubbles: true });
    f.click('engine-apply');
    await f.tick(0);
    assert.deepEqual(mappings(), order, f.get('engine-status').textContent);
    f.click('serial-manager-close');
    assert.deepEqual(ranges(), [[first[0], 'CH00001'], [second[0], 'CH00002'], [third[0], 'CH00003']]);
    const definition = workspace.dataEngine.globals.channelDefinitions[0];
    assert.equal(definition.number, 4);
    assert.equal(definition.expression, 'CH00003 - CH00001');
    assert.equal(wave.view.getChannelMeta()[2].visible, true);
    assert.equal(wave.view.getChannelMeta()[2].color, '#7799bb');
    assert.equal(wave.view.getChannelMeta()[0].color, '#224466');

    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.app.widgets.activate(wave.id);
    checkOrder(restored);
});

test('global channel mapping packs two transports and exposes the same synchronized wave and CSV source', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const updatePrimary = async () => {
        f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8'); await f.app.engineView.apply();
    };
    await updatePrimary();
    f.applyCommunicationSettings();
    const workspace = f.app.workspaceChannels, controller = f.app.widgets;
    assert.deepEqual(Array.from(workspace.mappings, entry => entry.sourceId), ['primary']);
    const derived = controller.addChannel('formula', workspace);
    await controller.updateChannelDefinition({ ...workspace.dataEngine.globals.channelDefinitions[0], expression: 'CH1 * 2' }, {}, workspace);
    assert.equal(derived, 2);
    const wave = controller.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    controller.setChannelVisible(1, true);

    addSerial(f, { 'conn-type': 'udp', 'net-port': '9051' });
    const secondary = f.app.serialSources.get('serial-2').capture;
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8');
    await f.app.engineView.apply();
    f.click('connection-engine-back'); f.click('serial-manager-close');
    f.applyCommunicationSettings();
    assert.deepEqual(Array.from(workspace.mappings, entry => entry.sourceId), ['primary', 'serial-2']);
    assert.equal(workspace.dataEngine.globals.channelDefinitions[0].number, 3);
    assert.equal(wave.view.getChannelMeta()[2].visible, true);
    f.change('max-points', '1000');
    controller.setPlotWindowSeconds('5');
    assert.equal(workspace.capacity, 1000);
    assert.equal(secondary.capacity, 1000);
    assert.equal(wave.view.plotWindowPoints, 1000);
    controller.setChannelVisible(0, true); controller.setChannelVisible(1, true);
    await controller.updateChannelDefinition({ ...workspace.dataEngine.globals.channelDefinitions[0], expression: 'CH1 - CH2' }, {}, workspace);
    f.app.service.receive(Uint8Array.of(23), { timestamp: 1000 });
    secondary.receive(Uint8Array.of(9), { timestamp: 1000 });
    await f.tick(10);
    const frames = wave.source.frames;
    assert.equal(frames.getValue(0, 0), 23);
    assert.equal(frames.getValue(1, 0), 9);
    assert.equal(frames.getValue(2, 0), 14);
    f.change('widget-export-format', 'csv');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /23,9,14/);
    const rawHistory = [f.app.service, secondary].map(capture => [capture.history.endByte, capture.epoch]);
    f.click('serial-manager-open'); f.selectConnection('serial-2');
    f.change('serial-config-offset', '-2'); saveSerialConfig(f);
    assert.equal(wave.source.frames.getValue(2, 0), 14, 'previous synchronized data remains visible while recalculating');
    assert.deepEqual([f.app.service, secondary].map(capture => [capture.history.endByte, capture.epoch]), rawHistory);
    await f.tick(100);
    assert.equal(wave.source.frames.timestampAt(0), 998);
    assert.equal(wave.source.frames.getValue(2, 2), 14);
    f.click('serial-manager-close'); f.click('btn-pause');
    f.click('serial-manager-open'); f.selectConnection('serial-2');
    f.change('serial-config-offset', '2'); saveSerialConfig(f);
    assert.equal(wave.source.frames.getValue(2, 2), 14, 'the communications dialog also preserves the displayed history');
    await f.tick(100);
    assert.equal(wave.source.frames.timestampAt(0), 1000);
    assert.equal(wave.source.frames.getValue(2, 2), 14);
    assert.equal(f.app.service.paused, true);
    assert.equal(secondary.paused, true);
    assert.deepEqual([f.app.service, secondary].map(capture => [capture.history.endByte, capture.epoch]), rawHistory);
    const titleRow = wave.refs['waveform-drag-handle'];
    assert.equal(titleRow.querySelector('.widget-alignment-status')?.textContent, '全局通道 · 近似对齐');
    assert.equal(wave.engineNotice.hidden, true);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    assert.equal(restored.app.widgets.widgets.get(wave.id).settings.connectionSource, 'workspace');
    assert.equal(restored.app.workspaceChannels.dataEngine.globals.channelDefinitions[0].number, 3);
});

test('applying changed mappings clears every source and starts with fresh samples', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8');
    await f.app.engineView.apply();
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); await f.app.engineView.apply();
    f.click('serial-manager-close'); f.applyCommunicationSettings();
    const { service, workspaceChannels, serialSources, widgets } = f.app;
    const secondary = serialSources.get('serial-2').capture;
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true); widgets.setChannelVisible(1, true);
    service.receive(Uint8Array.of(23), { timestamp: 1000 });
    secondary.receive(Uint8Array.of(9), { timestamp: 1000 });
    await f.tick(20);
    assert.equal(wave.source.frames.getValue(0, 0), 23);
    assert.equal(wave.source.frames.getValue(1, 0), 9);

    f.applyCommunicationSettings();
    assert.deepEqual([service.history.endByte, secondary.history.endByte, wave.source.frames.length], [1, 1, 1],
        'applying without a mapping change keeps the buffer');
    f.click('serial-manager-open');
    const nav = f.get('serial-source-nav');
    const [first, second] = nav.children;
    const dataTransfer = { setData() {} };
    second.querySelector('.serial-source-choice').dispatchEvent({ type: 'dragstart', dataTransfer });
    first.dispatchEvent({ type: 'dragover', clientY: 1, dataTransfer });
    first.dispatchEvent({ type: 'drop', dataTransfer });
    f.click('engine-validate');
    assert.deepEqual(Array.from(workspaceChannels.mappings, entry => entry.sourceId), ['primary', 'serial-2']);
    assert.equal(service.history.endByte, 1);
    f.click('engine-apply');
    f.click('serial-manager-close');
    assert.deepEqual([service.history.endByte, secondary.history.endByte, wave.source.frames.length], [0, 0, 0]);
    assert.deepEqual(Array.from(workspaceChannels.mappings, entry => entry.sourceId), ['serial-2', 'primary']);
    await f.tick(20);
    assert.equal(wave.source.frames.length, 0, 'pending synchronization must not replay the cleared samples');

    service.receive(Uint8Array.of(42), { timestamp: 2000 });
    secondary.receive(Uint8Array.of(17), { timestamp: 2000 });
    await f.tick(20);
    assert.equal(wave.source.frames.timestampAt(0), 2000);
    assert.equal(wave.source.frames.getValue(0, 0), 17);
    assert.equal(wave.source.frames.getValue(1, 0), 42);
});

test('applying communication settings maps selected probe variables without a placeholder channel', async t => {
    const f = bootApplication({ version: 3, global: {}, dataEngine: { mode: 'Data_Array' }, widgets: [],
        serialSources: { nextNumber: 4, entries: [
            { id: 'serial-2', name: 'Empty probe', mode: 'probe' },
            { id: 'serial-3', name: 'Ready probe', mode: 'probe', probeVariables: [
                { id: 'x', name: 'X', address: 0x20000000, type: 'float32' },
                { id: 'y', name: 'Y', address: 0x20000004, type: 'float32' }
            ] }
        ] } });
    t.after(() => f.app.dispose());
    assert.equal(f.get('workspace-channel-auto-map'), null);
    f.applyCommunicationSettings(); await f.tick(0);
    const probeMappings = Array.from(f.app.workspaceChannels.mappings).filter(mapping => mapping.sourceId !== 'primary');
    assert.deepEqual(probeMappings.map(({ sourceId, number }) => [sourceId, number]), [['serial-3', 1], ['serial-3', 2]]);
});

test('global waveforms receive aligned batches while painting is deferred and another widget is active', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array');
    await f.app.engineView.apply();
    f.click('serial-manager-close');
    f.applyCommunicationSettings();
    const workspace = f.app.workspaceChannels, widgets = f.app.widgets;
    assert.deepEqual(Array.from(workspace.mappings, entry => entry.sourceId), ['primary', 'serial-2']);
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true); widgets.setChannelVisible(1, true);
    const other = widgets.create({ type: 'byte' });
    await f.tick(10);
    assert.equal(widgets.active, other);

    // Hold repaint callbacks while letting the ordinary capture and timer callbacks run.
    const deferred = new Map(f.rafs);
    f.rafs.clear();
    const requestFrame = f.context.requestAnimationFrame, cancelFrame = f.context.cancelAnimationFrame;
    f.context.requestAnimationFrame = callback => {
        const id = requestFrame(callback);
        f.rafs.delete(id);
        deferred.set(id, callback);
        return id;
    };
    f.context.cancelAnimationFrame = id => { deferred.delete(id); cancelFrame(id); };
    const wire = value => {
        const bytes = Uint8Array.of(0, 0, 0, 0, 0, 0, 128, 127);
        new DataView(bytes.buffer).setFloat32(0, value, true);
        return bytes;
    };
    const now = Date.now() - 30, incoming = [f.app.service, f.app.serialSources.get('serial-2').capture];
    const before = wave.view.completedDraws;
    try {
        for (const [i, value] of [1, 10].entries()) {
            incoming[i].receive(wire(value), { timestamp: now - 5 });
            incoming[i].receive(wire(value * 2), { timestamp: now });
        }
        await f.tick(10);
        assert.equal(wave.view.completedDraws, before);
        assert.equal(workspace.numericSource.frames.liveTimeBounds(1000)?.last, now,
            'capture alignment must run before the next paint');
        assert.deepEqual([0, 1].map(channel =>
            workspace.numericSource.frames.rawTraceAt(channel, 0, 1, { first: now, last: now }).values.at(-1)), [2, 20]);
    } finally {
        f.context.requestAnimationFrame = requestFrame;
        f.context.cancelAnimationFrame = cancelFrame;
        for (const [id, callback] of deferred) f.rafs.set(id, callback);
    }
    await f.tick(10);
    assert.equal(wave.view.completedDraws, before, 'a background chart waits for its next presentation slot');
    const remaining = Math.ceil(wave.presentationDue - f.context.performance.now());
    assert.ok(remaining > 0);
    await f.tick(remaining);
    assert.ok(wave.view.completedDraws > before);
    assert.equal(widgets.active, other);
});

test('showing a global waveform lane backfills retained input and paused search can include it again', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const configureUnsignedByte = async () => {
        f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
        f.change('data-type', 'uint8'); await f.app.engineView.apply();
    };
    await configureUnsignedByte();
    addSerial(f); f.selectConnection('serial-2', 'engine-parsing');
    await configureUnsignedByte();
    f.click('serial-manager-close'); f.applyCommunicationSettings();
    const { service, serialSources, widgets, workspaceChannels: workspace } = f.app;
    let now = 1000;
    service.wallNow = () => now;
    const secondary = serialSources.get('serial-2').capture;
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true);
    widgets.create({ type: 'wave', settings: { connectionSource: 'serial-2' } });
    widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(23), { timestamp: 1000 });
    secondary.receive(Uint8Array.of(9), { timestamp: 1000 });
    await f.tick(20);
    const prior = wave.source.frames;
    assert.deepEqual([...workspace.cursors.keys()], ['primary']);
    assert.equal(prior.getValue(0, 0), 23);
    assert.equal(secondary.numericSource.frames.getValue(0, 0), 9);

    now = 1001;
    widgets.activate(wave.id); widgets.setChannelVisible(1, true);
    service.receive(Uint8Array.of(24), { timestamp: 1002 });
    secondary.receive(Uint8Array.of(11), { timestamp: 1002 });
    await f.tick(20);
    const frames = wave.source.frames;
    assert.deepEqual(Array.from(frames.copyChannel(0)), [23, 23, 24]);
    assert.deepEqual(Array.from(frames.copyChannel(1)), [9, 9, 11]);
    assert.equal(frames.provenanceAt(1, 2).sourceId, 'serial-2');
    f.change('widget-export-format', 'csv');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /24,11/);
    assert.match(await f.blobs.at(-1).text(), /23,9/);

    now = 1003;
    widgets.setChannelVisible(1, false);
    service.receive(Uint8Array.of(26), { timestamp: 1003 });
    secondary.receive(Uint8Array.of(17), { timestamp: 1003 });
    await f.tick(20);
    assert.equal(workspace.cursors.get('serial-2').readFrame, 1, 'unbinding the lane stops synchronization');
    f.click('btn-pause'); await f.tick(20);
    f.app.tools.syncSources({ referenceId: wave.id });
    f.get('monitor-search-query').value = '17';
    f.app.tools.selectedChannels = new Set([1]);
    const cancelled = f.app.tools.requestSearch();
    f.click('btn-pause');
    assert.equal(await cancelled, false, 'resume cancels a search waiting on aligned history');
    await f.tick(20);
    f.click('btn-pause'); await f.tick(20);
    f.app.tools.syncSources({ referenceId: wave.id });
    f.app.tools.selectedChannels = new Set([1]);
    const search = f.app.tools.requestSearch();
    await f.tick(20);
    assert.equal(await search, true);
    assert.equal(wave.source.frames.getValue(1, 3), 17);
    f.click('btn-pause'); await f.tick(20);
    f.click('btn-pause'); await f.tick(20);
    f.app.tools.syncSources({ referenceId: wave.id });
    f.app.tools.selectedChannels = new Set([1]);
    const closing = f.app.tools.requestSearch();
    await f.app.dispose();
    assert.equal(await closing, false, 'closing the page resolves pending history preparation');
});

test('all-on backfills a paused global waveform when no channels were active', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); f.change('channels-count', '2'); await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const { service, widgets } = f.app;
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    f.click('btn-channels-all-off');
    service.receive(Uint8Array.of(2, 9), { timestamp: 1000 });
    service.receive(Uint8Array.of(3, 10), { timestamp: 1001 });
    await f.tick(20);
    assert.equal(wave.source.frames.length, 0);
    const source = service.numericSource.frames;
    f.click('btn-pause'); await f.tick(20);
    f.click('btn-channels-all-on'); await f.tick(20);
    assert.equal(service.paused, true);
    assert.equal(service.numericSource.frames, source);
    assert.deepEqual(Array.from(wave.view.frames.copyChannel(0)), [2, 3]);
    assert.deepEqual(Array.from(wave.view.frames.copyChannel(1)), [9, 10]);
});

test('a new global XY binding starts live and showing its trace later restores retained history', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); f.change('channels-count', '2'); await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const { service, widgets } = f.app;
    let now = 1000;
    service.wallNow = () => now;
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(2, 9), { timestamp: 1000 });
    await f.tick(20);

    now = 1001;
    const xy = widgets.create({ type: 'xy', settings: { connectionSource: 'workspace', pairs: [{ x: 0, y: 1, visible: true }] } });
    service.receive(Uint8Array.of(3, 10), { timestamp: 1001 });
    await f.tick(20);
    assert.deepEqual(Array.from(xy.source.frames.copyChannel(1)), [NaN, 10]);
    f.change('xy-0-visible', false);
    service.receive(Uint8Array.of(4, 11), { timestamp: 1002 });
    await f.tick(20);
    f.change('xy-0-visible', true);
    await f.tick(20);
    assert.deepEqual(Array.from(xy.source.frames.copyChannel(1)), [9, 10, 11]);
    assert.deepEqual(Array.from(wave.view.frames.copyChannel(0)), [2, 3, 4]);
});

test('paused search backfills a hidden channel on the same source and CSV uses the selected history', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); f.change('channels-count', '3'); await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const { service, tools, widgets, workspaceChannels } = f.app;
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(2, 9, 20), { timestamp: 1000 });
    service.receive(Uint8Array.of(3, 10, 30), { timestamp: 1001 });
    await f.tick(20);
    f.click('btn-pause'); await f.tick(20);
    const previous = workspaceChannels.numericSource.frames;
    tools.syncSources({ referenceId: wave.id });
    tools.selectedChannels = new Set([1]);
    f.get('monitor-search-query').value = '9';
    const search = tools.requestSearch();
    await f.tick(20);
    assert.equal(await search, true);
    assert.notEqual(workspaceChannels.numericSource.frames, previous);
    assert.deepEqual(Array.from(wave.source.frames.copyChannel(1)), [9, 10]);
    widgets.setChannelVisible(1, true);
    f.change('widget-export-format', 'csv');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /2,9/);
});

test('paused navigation rebuilds an omitted source with retained clock changes after it returns to receive time', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const configureSource = async () => {
        f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false);
        f.change('data-type', 'uint8'); await f.app.engineView.apply();
    };
    await configureSource();
    addSerial(f); f.selectConnection('serial-2', 'engine-parsing');
    await configureSource();
    f.click('serial-manager-close'); f.applyCommunicationSettings();
    const { service, serialSources, tools, widgets, workspaceChannels: workspace } = f.app;
    const secondary = serialSources.get('serial-2');
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true);
    const standalone = widgets.create({ type: 'wave', settings: { connectionSource: 'serial-2' } });
    widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(23), { timestamp: 1000 });
    secondary.capture.receive(Uint8Array.of(9), { timestamp: 1000 });
    await f.tick(20);

    // A bound backend cannot apply clock changes to a lane it has not received.
    const backendSync = workspace.backendSync;
    workspace.backendSync = { available: true, changeTimebase() {} };
    const receive = f.S.normalizeSourceTimebase(), fixed = f.S.normalizeSourceTimebase({ mode: 'fixed', sampleRate: 1000 });
    workspace.timebases['serial-2'] = fixed;
    workspace.changeTimebaseForFuture(secondary, receive, 0);
    secondary.capture.receive(Uint8Array.of(17, 18), { timestamp: 1010 });
    workspace.timebases['serial-2'] = receive;
    workspace.changeTimebaseForFuture(secondary, fixed, 0);
    workspace.backendSync = backendSync;
    service.receive(Uint8Array.of(24), { timestamp: 1020 });
    await f.tick(20);
    assert.deepEqual([...workspace.cursors.keys()], ['primary']);
    assert.equal(workspace.appliedTimebases['serial-2'].mode, 'receive');

    f.click('btn-pause'); await f.tick(20);
    const prepared = tools.prepareNavigation(wave);
    assert.ok(prepared, 'the omitted source must be added even though its current clock is receive time');
    await f.tick(20);
    assert.equal(await prepared, true);
    const offset = standalone.source.frames.rawByteOffsetAt(1);
    const sample = wave.source.frames.locateOrigin('serial-2', offset, true);
    assert.ok(sample);
    assert.equal(tools.getAlignedIndex({ origin: wave, target: standalone, timestamp: sample.origin.alignedTime }), 1);
});

test('zoomed live workspace follows both native traces while the synchronous grid is waiting', async t => {
    const f = bootApplication();
    t.after(() => f.app.dispose());
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array');
    await f.app.engineView.apply();
    f.click('serial-manager-close');
    f.applyCommunicationSettings();
    const widgets = f.app.widgets, workspace = f.app.workspaceChannels;
    const { view } = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true);
    widgets.setChannelVisible(1, true);
    widgets.setPlotWindowSeconds(0.064);
    const events = (start, count) => Array.from({ length: count }, (_, i) => ({
        time: 1000 + start + i, values: [[0, start + i], [1, -(start + i)]], origin: {}
    }));
    workspace.ingest(events(0, 200));
    view.draw();
    view.canvas.dispatchEvent({ type: 'wheel', clientX: 220, clientY: 120, deltaY: -120 });
    view.draw();
    const zoomed = { ...view._drawState.aligned };
    assert.ok(zoomed.last - zoomed.first < 63, 'wheel narrows the 64-sample window');
    assert.ok(zoomed.last < 1199, 'zoom around the pointer leaves an offset from latest');
    const gridCount = workspace.numericSource.frames.length;
    workspace.ingest(events(200, 12), true, 1199);
    assert.equal(workspace.numericSource.frames.length, gridCount);
    view.draw();
    assert.equal(view._drawState.aligned.first, zoomed.first + 12);
    assert.equal(view._drawState.aligned.last, zoomed.last + 12);
    const series = view._timeSeriesCache.series;
    assert.equal(series.length, 2);
    const time = Math.floor(zoomed.last + 12);
    for (const { channelIndex, times, rawValues } of series) {
        const index = times.indexOf(time);
        assert.ok(index >= 0, 'the newly visible native sample is in the drawn trace');
        assert.equal(rawValues[index], channelIndex === 0 ? time - 1000 : 1000 - time);
    }
});

test('source timebase edits retain history with parser rebuilding enabled and survive configuration reload', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); f.change('channels-count', '2');
    await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const service = f.app.service, combined = f.app.workspaceChannels;
    const wave = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    f.app.widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(10, 50, 11, 51, 13, 53), { timestamp: 1000 });
    await f.tick(100);
    const previous = wave.source.frames;
    assert.deepEqual(Array.from(previous.rawTraceAt(0, 0, previous.length).times), [1000, 1000, 1000]);
    const raw = [service.history.endByte, service.epoch, service.numericSource.frames.length];
    f.click('serial-manager-open'); f.selectConnection('primary');
    assert.equal(f.get('rebuild-history').checked, true);
    f.change('channel-timebase-mode', 'fixed');
    f.change('channel-timebase-rate', '1000');
    const single = f.app.widgets.create({ type: 'wave' });
    saveSerialConfig(f);
    assert.equal(wave.source.frames, previous);
    await f.tick(100);
    const frames = wave.source.frames;
    assert.equal(frames, previous);
    const trace = frames.rawTraceAt(0, 0, frames.length);
    assert.deepEqual(Array.from(trace.times), [1000, 1000, 1000]);
    assert.equal(frames.getValue(0, 0), 13);
    assert.equal(single.view.timeXUnit, 's');
    assert.equal(single.view.sampleRateHz, 1000);
    assert.deepEqual([service.history.endByte, service.epoch, service.numericSource.frames.length], raw);
    const config = f.app.getConfig(), restored = bootApplication(config);
    t.after(() => restored.app.dispose());
    assert.equal(restored.get('channel-timebase-mode').value, 'fixed');
    assert.equal(restored.app.getConfig().workspaceChannels.timebases.primary.sampleRate, 1000);
    f.change('channel-timebase-rate', '0');
    saveSerialConfig(f);
    assert.match(f.get('channel-alignment-status').textContent, /采样率/);
    assert.equal(combined.timebases.primary.sampleRate, 1000);
});

test('changing a timebase without rebuilding preserves the time of already received frames', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('chk-header', false); f.change('chk-footer', false);
    f.change('data-type', 'uint8'); f.change('channels-count', '1');
    await f.app.engineView.apply();
    f.applyCommunicationSettings();
    const { service, workspaceChannels } = f.app;
    f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    f.app.widgets.setChannelVisible(0, true);
    service.receive(Uint8Array.of(10, 11), { timestamp: 1000 });
    await f.tick(100);
    const history = workspaceChannels.numericSource.frames;
    const single = f.app.widgets.create({ type: 'wave', settings: { plotTimeXUnit: 's', plotTimeXUnitExplicit: true } });
    assert.equal(single.view.timeXUnit, 's');
    const trace = () => Array.from(history.rawTraceAt(0, 0, history.length).times);
    assert.deepEqual(trace(), [1000, 1000]);
    f.selectConnection();
    f.change('rebuild-history', false); saveSerialConfig(f);
    f.click('serial-manager-close');
    service.receive(Uint8Array.of(12, 13), { timestamp: 1005 });
    f.change('sidebar-timebase-mode', 'fixed');
    service.receive(Uint8Array.of(14, 15), { timestamp: 1010 });
    await f.tick(100);
    assert.equal(workspaceChannels.numericSource.frames, history);
    assert.deepEqual(trace(), [1000, 1000, 1005, 1005, 1009, 1010]);
    assert.deepEqual(Array.from({ length: 6 }, (_, index) => single.view.timeProjection.timestampAt(index)),
        [0, 0, 5, 5, 6, 7]);
    assert.equal(single.view.sampleRateHz, 1000);
});

test('cross-connection time navigation uses timestamps and applies a signed millisecond offset', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8'); await f.app.engineView.apply();
    addSerial(f);
    const second = f.app.serialSources.get('serial-2');
    f.selectConnection('serial-2', 'engine-parsing');
    f.change('engine-mode', 'Data_Array'); f.change('chk-header', false); f.change('chk-footer', false); f.change('data-type', 'uint8');
    await f.app.engineView.apply();
    f.applyCommunicationSettings();
    await f.tick(0);
    f.click('connection-engine-back'); f.click('serial-manager-close');
    const a = f.app.widgets.create({ type: 'wave' }), b = f.app.widgets.create({ type: 'wave' });
    f.change('widget-connection-source', 'serial-2');
    f.app.service.receive(Uint8Array.of(1), { timestamp: 1000 });
    f.app.service.receive(Uint8Array.of(2), { timestamp: 1004 });
    second.capture.receive(Uint8Array.of(4), { timestamp: 2000 });
    second.capture.receive(Uint8Array.of(5), { timestamp: 2004 });
    await f.settle();
    f.app.widgets.activate(a.id); f.click('btn-pause');
    f.change('nav-jump-mode', 'relative'); f.change('nav-jump-relative', '.004');
    assert.equal(f.app.tools.jumpToTime(), true);
    assert.equal(b.view.navigationMarkers.timeOrder, null);
    assert.match(f.get('nav-jump-status').textContent, /超出保留范围/);
    f.click('serial-manager-open'); f.selectConnection('primary');
    assert.equal(f.get('serial-config-offset').disabled, true);
    f.selectConnection('serial-2');
    assert.equal(f.get('serial-config-offset').disabled, false);
    f.change('serial-config-offset', '-1000.5'); saveSerialConfig(f);
    assert.match(f.get('channel-alignment-status').textContent, /整数/);
    assert.equal(second.settings.timeOffsetMs, 0);
    f.change('serial-config-offset', '-1000'); saveSerialConfig(f);
    f.click('serial-manager-close');
    assert.equal(f.app.tools.jumpToTime(), true);
    assert.equal(b.view.navigationMarkers.timeOrder, b.source.frames.orderAt(1));
    assert.equal(f.app.getConfig().serialSources.entries[0].timeOffsetMs, -1000);
    f.click('serial-manager-open'); f.selectConnection('serial-2');
    assert.equal(f.get('serial-config-offset').value, '-1000');
    f.change('serial-config-offset', '-999'); saveSerialConfig(f);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.click('serial-manager-open'); restored.selectConnection('serial-2');
    assert.equal(restored.get('serial-config-offset').value, '-999');
});

test('global waves publish aligned history while backend capture replay still has pending sources', async t => {
    const setup = bootApplication();
    t.after(() => setup.app.dispose());
    setup.change('chk-header', false);
    setup.change('chk-footer', false);
    setup.change('data-type', 'uint8');
    await setup.app.engineView.apply();
    addSerial(setup);
    setup.selectConnection('serial-2', 'engine-parsing');
    setup.change('engine-mode', 'Data_Array');
    setup.change('chk-header', false);
    setup.change('chk-footer', false);
    setup.change('data-type', 'uint8');
    await setup.app.engineView.apply();
    addSerial(setup);
    setup.applyCommunicationSettings();
    const config = setup.app.getConfig();
    config.workspaceChannels.waitMs = 0;
    config.workspaceChannels.channelDefinitions = [{ number: 3, type: 'formula', expression: 'CH1 + CH2' }];
    config.widgets = [{ id: 'euler', type: 'wave', title: 'euler', settings: { connectionSource: 'workspace',
        channels: [{ visible: true }, { visible: true }, { visible: true }] } }];
    const f = bootApplication(config);
    t.after(() => f.app.dispose());
    const { runWorkspace } = require('../backend/workspace_kernel.cjs');
    const { encodeAnalysisJob, decodeAnalysisJob } = require('../v3Backend');
    const { python, service, serialSources, workspaceChannels, widgets } = f.app;
    const engineState = new Map(), pending = [];
    const socket = { close() {} };
    Object.assign(python, { socket, session: 'reload-test', replaying: true, captureDeliveryThrough: new Map(),
        analysisKinds: new Set(['workspace-sync']) });
    python.runAnalysis = async task => f.S.decodeAnalysisJob(encodeAnalysisJob(
        await runWorkspace(decodeAnalysisJob(f.S.encodeAnalysisJob(task)), engineState)));
    python.request = async ({ cmd }) => {
        assert.equal(cmd, 'capture-replay');
        return new Promise(resolve => pending.push(resolve));
    };
    python.setState('bound');
    const sources = ['primary', 'serial-2', 'serial-3'].map(id => ({ id, stream: id, state: 'connected', visible: true }));
    python.applyCaptureBatch = async (_socket, _header, frames) => {
        for (const [source, time, value] of frames) {
            const capture = source === 'primary' ? service : serialSources.get(source).capture;
            capture.receive(Uint8Array.of(value), { timestamp: time });
        }
    };
    const replay = python.replayCapture(socket, sources);
    const giveBatch = async (payload, recorded, live = false) => {
        assert.equal(pending.length, 1);
        pending.shift()({ header: { lengths: payload.map(() => 1), live,
            cursors: Object.fromEntries(sources.map(({ id }, index) => [id, recorded[index]])),
            heads: { primary: 3, 'serial-2': 3, 'serial-3': 10 } }, payload });
        for (let i = 0; i < 3; i++) await f.tick(10);
    };
    const frames = workspaceChannels.numericSource.frames;
    await f.tick(1);
    await giveBatch([['primary', 1000, 3], ['primary', 1001, 4], ['primary', 1002, 5]], [3, 0, 0]);
    assert.equal(service.numericSource.frames.length, 3);
    assert.equal(frames.length, 0, 'the other required lane has not published a usable prefix');
    await giveBatch([['serial-2', 1000, 9], ['serial-2', 1001, 11]], [3, 2, 0]);
    assert.equal(python.replaying, true);
    assert.equal(widgets.widgets.get('euler').view.frames, frames);
    assert.deepEqual(Array.from(frames.copyChannel(2)), [12], 'only publish rows behind both replayed lanes');
    await giveBatch([['serial-2', 1002, 13]], [3, 3, 0]);
    assert.deepEqual(Array.from(frames.copyChannel(2)), [12, 15, 18],
        'an unrelated source still restoring history must not hold the global wave');
    await giveBatch([], [3, 3, 10], true);
    await replay;
});

test('one backend session isolates serial and network receive and send', async t => {
    const f = bootApplication({ version: 3, global: { pythonSerialPath: 'COM3' }, widgets: [] });
    t.after(() => f.app.dispose());
    const requests = [];
    const { python } = f.app;
    let fail = false;
    const receive = (source, event, bytes) => python.sources.get(source)
        .receive({ stream: source, event, timestamp: Date.now() }, Uint8Array.from(bytes));
    python.request = async (request, bytes) => {
        requests.push(request);
        if (request.cmd === 'open' && fail && request.source !== 'serial-3') throw new Error('offline');
        if (request.cmd === 'send') receive(request.source, 'tx', bytes);
        return { header: { stream: request.source } };
    };
    python.setState('bound');

    f.click('serial-manager-open');
    f.click('serial-source-add');
    f.change('serial-config-name', 'TCP source');
    f.change('conn-type', 'tcp-client');
    f.change('net-host', '127.0.0.2');
    f.change('net-port', '9001');
    f.click('serial-source-add');
    f.change('serial-config-name', 'UDP source');
    f.change('conn-type', 'udp');
    f.change('net-port', '9002');
    f.change('net-local', '9003');
    assert.equal(f.get('serial-2-bind').hidden, true);
    assert.equal(f.get('serial-3-bind').hidden, true);
    f.click('serial-manager-close');

    f.click('btn-connect'); await f.tick(1);
    const opened = requests.filter(({ cmd }) => cmd === 'open');
    assert.deepEqual(opened.map(({ source, settings }) => [source, settings.mode, settings.path ?? settings.port]), [
        ['primary', 'serial', 'COM3'], ['serial-2', 'tcp-client', 9001], ['serial-3', 'udp', 9002]
    ]);
    assert.equal(opened[1].settings.host, '127.0.0.2');
    assert.equal(opened[2].settings.localPort, 9003);
    assert.match(f.get('connection-status').textContent, /3\s*\/\s*3/);
    receive('primary', 'bytes', [11]);
    receive('serial-2', 'bytes', [22, 23]);
    receive('serial-3', 'bytes', [33, 34, 35]);
    await f.tick(1);
    const tcp = f.app.serialSources.get('serial-2'), udp = f.app.serialSources.get('serial-3');
    assert.equal(f.app.service.history.endByte, 1);
    assert.equal(tcp.capture.history.endByte, 2);
    assert.equal(udp.capture.history.endByte, 3);

    f.change('send-connection-source', 'serial-3'); f.change('send-input', 'AB');
    f.click('btn-send'); await f.tick(1);
    assert.deepEqual(requests.filter(({ cmd }) => cmd === 'send').map(({ source }) => source), ['serial-3']);
    assert.equal(tcp.capture.txFrames.length, 0);
    assert.deepEqual([...udp.capture.txFrames.rawBytesAt(0)], [0xab]);

    f.click('serial-manager-open'); f.click('serial-3-connect'); await f.tick(1);
    assert.equal(udp.connected, false);
    assert.equal(tcp.connected, true);
    assert.equal(requests.some(({ cmd, source }) => cmd === 'close' && source === 'primary'), false);
    const config = f.app.getConfig();
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    assert.equal(restored.app.serialSources.get('serial-2').settings.mode, 'tcp-client');
    restored.click('serial-manager-open'); restored.selectConnection('serial-3');
    assert.equal(restored.get('conn-type').value, 'udp');
    assert.equal(restored.get('net-local').value, '9003');
    const byte = f.app.widgets.create({ type: 'byte' });
    f.change('widget-connection-source', 'serial-3');
    f.selectConnection('serial-3'); f.change('conn-type', 'tcp-server');
    assert.equal(f.get('wrap-net-host').hidden, true);
    assert.equal(f.get('wrap-local-port').hidden, true);
    f.change('net-port', '0');
    assert.match(f.get('serial-config-error').textContent, /端口/);
    assert.equal(udp.settings.mode, 'tcp-server');
    assert.equal(udp.settings.port, '9002');
    f.change('net-port', '9004');
    assert.equal(udp.settings.port, '9004');
    assert.equal(udp.settings.mode, 'tcp-server');
    assert.ok(byte.capture === udp.capture);
    assert.equal(udp.capture.history.endByte, 3);
    f.click('serial-manager-close'); f.click('serial-disconnect-all'); await f.tick(1);
    assert.match(f.get('connection-status').textContent, /0\s*\/\s*3/);

    await f.tick(1);
    assert.equal(f.get('btn-connect').disabled, false);
    fail = true;
    f.click('btn-connect'); await f.tick(1);
    const retry = requests.find(({ cmd, settings }) => cmd === 'open' && settings.mode === 'tcp-server');
    assert.equal(retry.settings.port, 9004);
    assert.equal(retry.settings.localPort, 9004);
    assert.match(f.get('connection-status').textContent, /1\s*\/\s*3/);
    assert.match(f.get('serial-2-status').textContent, /offline/);
    assert.equal(udp.connected, true);
});

test('regular sends target the selected physical connection and retain its own TX bytes', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const primary = makePort(), secondary = makePort(), ports = [primary, secondary], sent = [[], []];
    ports.forEach((port, index) => {
        port.writable = { getWriter: () => ({ write: async bytes => sent[index].push([...bytes]), releaseLock() {} }) };
    });
    f.context.navigator.serial = { requestPort: async () => ports.shift() };
    f.click('serial-manager-open');
    await chooseSerial(f);
    addSerial(f); await chooseSerial(f, 'serial-2');
    f.change('send-connection-source', 'serial-2'); f.change('send-input', 'AB CD');
    f.change('send-interval', '1');
    f.click('btn-send'); await f.tick(1);
    assert.deepEqual(sent, [[], [[0xab, 0xcd]]]);
    assert.equal(f.app.service.txFrames.length, 0);
    const target = f.app.serialSources.get('serial-2').capture;
    assert.deepEqual([...target.txFrames.rawBytesAt(0)], [0xab, 0xcd]);
    f.change('send-connection-source', 'primary'); await f.tick(2000);
    assert.deepEqual(sent, [[], [[0xab, 0xcd]]]);
    f.change('send-interval', '0'); f.click('btn-send'); await f.tick(1);
    assert.deepEqual(sent, [[[0xab, 0xcd]], [[0xab, 0xcd]]]);

    f.change('export-source', 'serial-2'); f.change('export-format', 'binary');
    f.change('export-direction', 'tx');
    assert.equal(await f.app.exportData(), true);
    assert.deepEqual([...new Uint8Array(await f.blobs.at(-1).arrayBuffer())], [0xab, 0xcd]);
});

test('a secondary custom protocol decodes and exports its own fields without changing primary rules', async t => {
    const original = bootApplication(); t.after(() => original.app.dispose());
    addSerial(original);
    const config = original.app.getConfig(), source = config.serialSources.entries[0];
    const schema = { id: 'secondary-protocol', endian: 'little',
        framing: { header: [170], fixedLength: 4 }, command: { offset: 1, type: 'uint8' }, payloadOffset: 2,
        messages: [{ id: 'data', name: '温度', command: 1, fields: [{ name: 'temperature', type: 'int16' }] }] };
    Object.assign(source.engine, { mode: 'Self_Defined_Frame', protocols: [schema], protocolId: schema.id,
        mappings: [{ protocolId: schema.id, messageId: 'data', path: 'temperature', channel: 0 }] });
    const f = bootApplication(config); t.after(() => f.app.dispose());
    const secondary = f.app.serialSources.get('serial-2').capture;
    const byte = f.app.widgets.create({ type: 'byte', settings: { captureMode: 'engine', connectionSource: 'serial-2' } });
    secondary.receive(Uint8Array.of(170, 1, 0x4c, 0x04));
    await f.tick(20);
    assert.equal(byte.source.kind, 'protocol');
    assert.equal(byte.source.frames.length, 1);
    assert.equal(f.app.service.numericSource.frames.length, 0);
    f.change('widget-export-format', 'engine-text');
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs.at(-1).text(), /temperature=1100/);
    f.applyCommunicationSettings();
    const capture = f.app.workspaceChannels;
    const index = capture.mappings.findIndex(entry => entry.sourceId === 'serial-2');
    assert.ok(index >= 0);
    f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    f.app.widgets.setChannelVisible(index, true);
    secondary.receive(Uint8Array.of(170, 1, 0xb0, 0x04), { timestamp: 2000 });
    await f.tick(30);
    const frames = capture.numericSource.frames;
    assert.equal(frames.getValue(index, 0), 1200);
    assert.equal(frames.provenanceAt(index, 0).sourceId, 'serial-2');
    f.change('send-connection-source', 'serial-2');
    assert.equal(f.app.protocolSession.getProtocol(schema.id)?.id, schema.id);
    f.change('send-connection-source', 'primary');
    assert.equal(f.app.protocolSession.getProtocol(schema.id), undefined);
});

test('adding a source immediately shows its parameters in the communication tab', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.click('serial-manager-open');
    f.click('serial-source-add');
    const source = f.app.serialSources.get('serial-2');
    assert.ok(source);
    assert.equal(source.connected, false);
    assert.equal(f.get('serial-config-form').closest('#engine-communication'), f.get('engine-communication'));
    assert.equal(f.get('serial-config-form').hidden, false);
    assert.equal(f.get('serial-2-engine'), null);
    assert.equal(f.get('serial-config-name').value, '来源 2');
    assert.equal(f.get('serial-source-nav').querySelector('[aria-current="true"]').getAttribute('aria-controls'), 'serial-2-details');
});

test('Web trial connection fields apply immediately and survive mode changes', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.click('serial-manager-open');
    for (const id of ['primary', 'serial-2']) {
        if (id !== 'primary') f.click('serial-source-add');
        const savedMode = () => id === 'primary' ? f.app.getConfig().global.connType : f.app.serialSources.get(id).settings.mode;
        const prefix = id === 'primary' ? 'serial-primary' : id;
        f.change('serial-baud', '1250000');
        f.get('conn-type').options.filter(option => ['tcp-client', 'tcp-server', 'udp'].includes(option.value))
            .forEach(option => assert.equal(option.disabled, true));
        for (const mode of ['microphone', 'serial']) {
            f.change('conn-type', mode);
            assert.equal(savedMode(), mode);
            assert.equal(f.get(prefix + '-connect').disabled, false);
            assert.equal(f.get(prefix + '-bind').hidden, mode !== 'serial');
        }
        assert.equal(f.get('serial-baud').value, '1250000');
        assert.equal(id === 'primary' ? Number(f.app.getConfig().global.serialBaud) : f.app.serialSources.get(id).settings.baudRate, 1250000);
    }
    f.change('conn-type', 'microphone');
    await f.app.flushConfig();
    const saved = JSON.parse(f.storage.get('serialplot_v3_config'));
    assert.equal(saved.serialSources.entries[0].mode, 'microphone');
    assert.equal(saved.serialSources.entries[0].baudRate, 1250000);
});

test('serial settings apply without the apply button and connected ports keep their link settings', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const port = makePort();
    let selections = 0;
    f.context.navigator.serial = { requestPort() { selections++; return Promise.resolve(port); } };
    const dialog = () => f.get('serial-config-dialog');

    f.click('serial-manager-open'); f.click('serial-source-add');
    assert.equal(dialog().open, true);
    assert.equal(f.app.serialSources.size, 1);
    assert.equal(f.app.getConfig().serialSources.nextNumber, 3);
    assert.equal(f.get('serial-baud').value, '115200');
    f.change('serial-baud', '460800');
    f.selectConnection('primary');
    assert.equal(f.get('serial-baud').value, '115200');
    f.selectConnection('serial-2');
    assert.equal(f.get('serial-baud').value, '460800');
    assert.equal(f.app.serialSources.get('serial-2').settings.baudRate, 460800);
    f.change('serial-baud', '0');
    assert.equal(dialog().open, true);
    assert.match(f.get('serial-config-error').textContent, /Baud rate/);
    assert.equal(f.app.serialSources.get('serial-2').settings.baudRate, 460800);
    f.change('serial-baud', '1250000');
    f.change('serial-config-name', '第二路');
    f.change('serial-data', '7');
    f.change('serial-stop', '2');
    f.change('serial-parity', 'even');
    assert.equal(dialog().open, true);
    assert.equal(f.get('serial-config-form').hidden, false);
    assert.equal(f.app.serialSources.size, 1);
    assert.match(f.get('python-backend-status').textContent, /Web 试用版/);
    assert.equal(selections, 0);
    assert.match(f.get('serial-2-summary').textContent, /1,250,000.*7E2/);

    await chooseSerial(f, 'serial-2');
    assert.equal(port.opened.baudRate, 1250000);
    assert.equal(port.opened.dataBits, 7);
    assert.equal(port.opened.stopBits, 2);
    assert.equal(port.opened.parity, 'even');
    f.selectConnection('serial-2');
    assert.equal(f.get('serial-baud').disabled, true);
    assert.equal(f.get('serial-config-name').disabled, false);
    f.change('serial-baud', '1');
    f.change('serial-config-name', '采样串口');
    f.change('serial-config-offset', '-4'); saveSerialConfig(f);
    const source = f.app.serialSources.get('serial-2');
    assert.equal(source.settings.name, '采样串口');
    assert.equal(source.settings.timeOffsetMs, -4);
    assert.equal(source.settings.baudRate, 1250000);
    assert.equal(source.connected, true);
    assert.equal(port.closed, 0);

    f.selectConnection('serial-2');
    const name = f.get('serial-config-name');
    name.value = '按回车保存';
    name.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
    f.click('serial-manager-close');
    assert.equal(source.settings.name, '按回车保存');
});

test('bulk connect opens bound serial ports without showing a picker and can disconnect all', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const ports = [makePort(), makePort()], grants = [], requests = ports.slice();
    ports[0].getInfo = () => ({ usbVendorId: 0x0483, usbProductId: 0x5740 });
    ports[1].getInfo = () => ({ usbVendorId: 0x1a86, usbProductId: 0x55da });
    let selections = 0;
    f.context.navigator.serial = {
        requestPort() { selections++; const port = requests.shift(); grants.push(port); return Promise.resolve(port); },
        getPorts: async () => grants.slice()
    };
    f.click('btn-connect'); await f.tick(1);
    assert.equal(selections, 0);
    assert.equal(ports[0].opened, null);
    assert.match(f.get('connection-status').textContent, /绑定/);

    f.click('serial-manager-open');
    assert.equal(f.get('serial-config-dialog').open, true);
    assert.ok(f.get('serial-source-add').closest('#serial-config-dialog'));
    addSerial(f, { 'serial-baud': '1250000' });
    assert.equal(f.get('serial-config-dialog').open, true);
    assert.equal(f.get('serial-config-form').hidden, false);
    await chooseSerial(f);
    assert.equal(f.app.serialAdapter.port, ports[0]);
    assert.equal(ports[1].opened, null);
    await chooseSerial(f, 'serial-2');
    assert.equal(f.app.serialSources.get('serial-2').adapter.port, ports[1]);
    assert.equal(selections, 2);
    assert.deepEqual(ports.map(port => port.openCount), [1, 1]);
    assert.equal(ports[0].opened.baudRate, 115200);
    assert.equal(ports[1].opened.baudRate, 1250000);
    assert.match(f.get('connection-status').textContent, /2\s*\/\s*2/);

    f.click('serial-manager-close');
    f.click('serial-disconnect-all'); await waitForConnectionButton(f, 'btn-connect');
    assert.deepEqual(ports.map(port => port.closed), [1, 1]);
    f.click('btn-connect'); await waitForConnectionButton(f, 'serial-disconnect-all');
    assert.equal(selections, 2);
    assert.deepEqual(ports.map(port => port.openCount), [2, 2]);
    const config = f.app.getConfig();
    const restored = bootApplication(config); t.after(() => restored.app.dispose());
    restored.context.navigator.serial = { getPorts: async () => ports, requestPort() { throw new Error('unexpected picker'); } };
    await f.app.dispose();
    restored.click('btn-connect'); await restored.tick(1);
    assert.equal(restored.app.serialAdapter.port, ports[0]);
    assert.equal(restored.app.serialSources.get('serial-2').adapter.port, ports[1]);
});

test('cancelling the chooser or failing to open leaves the source ready for another attempt', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const port = makePort(), open = port.open;
    port.getInfo = () => ({ usbVendorId: 1, usbProductId: 2 });
    let selections = 0, granted = false, opens = 0;
    f.context.navigator.serial = {
        async requestPort() {
            if (++selections === 1) throw Object.assign(new Error('picker cancelled'), { name: 'NotFoundError' });
            return port;
        },
        getPorts: async () => granted ? [port] : []
    };
    port.open = async options => {
        if (++opens === 1) throw Object.assign(new Error('端口已拔出'), { name: 'NotFoundError' });
        await open(options);
    };

    f.click('serial-manager-open');
    await chooseSerial(f);
    assert.equal(opens, 0);
    assert.deepEqual(Array.from(f.app.getConfig().serialSources.bindings), []);
    assert.doesNotMatch(f.get('serial-primary-status').textContent, /失败/);
    assert.equal(f.get('serial-primary-bind').disabled, false);

    await chooseSerial(f);
    assert.equal(opens, 1, 'connect uses the handle returned by the picker even before the grant list catches up');
    assert.equal(f.app.serialAdapter.port, null);
    assert.match(f.get('serial-primary-status').textContent, /连接失败.*端口已拔出/);
    assert.equal(f.app.getConfig().serialSources.bindings[0].usbProductId, 2);
    assert.equal(f.get('serial-primary-connect').disabled, false);
    granted = true;
    f.click('serial-primary-connect'); await f.tick(1);
    assert.equal(f.app.serialAdapter.port, port);
    assert.equal(opens, 2);
    assert.equal(selections, 2);
});

test('after reload a same-model serial binding never matches another source by list order', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const ports = [makePort(), makePort()], requests = ports.slice();
    for (const port of ports) port.getInfo = () => ({ usbVendorId: 0x1a86, usbProductId: 0x55da });
    f.context.navigator.serial = { getPorts: async () => ports, requestPort: async () => requests.shift() };
    f.click('serial-manager-open'); addSerial(f);
    await chooseSerial(f);
    await chooseSerial(f, 'serial-2');
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    restored.context.navigator.serial = { getPorts: async () => [ports[1]], requestPort() { throw new Error('unexpected picker'); } };
    restored.click('btn-connect'); await restored.tick(1);
    assert.equal(restored.app.serialAdapter.port, null);
    assert.equal(restored.app.serialSources.get('serial-2').adapter.port, null);
    assert.equal(ports[1].openCount, 1, 'reload must leave the same-model port at its original open count');
    restored.click('serial-manager-open');
    assert.match(restored.get('serial-2-binding').textContent, /确认/);
});

test('bulk connection opens available sources even if another port is offline', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    const config = f.app.getConfig();
    config.serialSources.bindings = [
        { id: 'primary', usbVendorId: 10, usbProductId: 11 },
        { id: 'serial-2', usbVendorId: 20, usbProductId: 21 }
    ];
    f.app.applyConfig(config);
    const primary = makePort(), secondary = makePort();
    primary.getInfo = () => ({ usbVendorId: 10, usbProductId: 11 });
    secondary.getInfo = () => ({ usbVendorId: 20, usbProductId: 21 });
    const grants = [primary];
    f.context.navigator.serial = { getPorts: async () => grants.slice(), requestPort() { throw new Error('unexpected picker'); } };
    f.click('serial-manager-close');
    f.click('btn-connect'); await f.tick(1);
    assert.equal(f.app.serialAdapter.port, primary);
    assert.equal(secondary.opened, null);
    assert.match(f.get('connection-status').textContent, /1\s*\/\s*2/);
    assert.match(f.get('serial-2-binding').textContent, /不在线/);
    grants.push(secondary);
    f.click('btn-connect'); await f.tick(1);
    assert.equal(f.app.serialSources.get('serial-2').adapter.port, secondary);
    assert.equal(primary.closed, 0);
    assert.match(f.get('connection-status').textContent, /2\s*\/\s*2/);
});

test('renaming the primary serial port updates the bound source labels and survives reload', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    const port = makePort();
    f.context.navigator.serial = { requestPort: async () => port, getPorts: async () => [port] };
    await chooseSerial(f);
    f.selectConnection('primary');
    assert.equal(f.get('serial-config-name').value, '主串口');
    assert.equal(f.get('serial-config-name').disabled, false);
    assert.equal(f.get('serial-baud').disabled, true);

    f.change('serial-config-name', '   '); saveSerialConfig(f);
    assert.match(f.get('serial-config-error').textContent, /名称/);
    assert.equal(f.get('serial-primary-label').textContent, '主串口');
    f.change('serial-config-name', ' 主采样 '); saveSerialConfig(f);
    f.click('serial-manager-close');
    const widget = f.app.widgets.create({ type: 'wave' });
    assert.equal(widget.settings.connectionSource, 'primary');
    assert.equal(f.get('serial-primary-label').textContent, '主采样');
    for (const id of ['widget-connection-source', 'send-connection-source', 'export-source'])
        assert.match(f.get(id).options[0].textContent, /主采样/);
    f.click('serial-manager-open'); f.selectConnection('primary', 'engine-parsing');
    assert.match(f.get('serial-config-title').textContent, /主采样.*数据引擎/);
    assert.equal(f.app.serialAdapter.port, port);
    assert.equal(port.closed, 0);

    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    assert.equal(restored.get('serial-primary-label').textContent, '主采样');
    assert.equal(restored.app.getConfig().global.serialBaud, '115200');
});

async function backloggedWorkspace(t) {
    const f = bootApplication();
    t.after(() => f.app.dispose());
    const useUint8 = async () => {
        f.change('engine-mode', 'Data_Array'); f.change('chk-header', false);
        f.change('chk-footer', false); f.change('data-type', 'uint8');
        await f.app.engineView.apply();
    };
    await useUint8();
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    await useUint8();
    f.click('serial-manager-close');
    f.change('max-points', '12000');
    f.applyCommunicationSettings();
    const wave = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    f.app.widgets.setChannelVisible(0, true);
    f.app.widgets.setChannelVisible(1, true);
    const captures = [f.app.service, f.app.serialSources.get('serial-2').capture];
    const start = Date.now() - 20000;
    const feed = (batches, size, first) => {
        for (let n = 0; n < batches; n++) {
            const bytes = new Uint8Array(size).fill(n + 1);
            for (const capture of captures) capture.receive(bytes, { timestamp: start + first + 100 * n });
        }
    };
    feed(2, 25, 0);
    await f.tick(100);
    return { ...f, wave, captures, start, feed,
        pressP() { f.document.dispatchEvent({ type: 'keydown', key: 'p', target: f.document.body }); } };
}

test('pausing under alignment backlog holds the waveform until one automatic final draw', async t => {
    const f = await backloggedWorkspace(t);
    const view = f.wave.view;
    f.feed(60, 50, 200);
    const previous = view._drawState.aligned.last, before = view.completedDraws;
    f.pressP();
    assert.ok(f.captures.every(capture => capture.paused));
    assert.match(f.get('history-rebuild-progress').textContent, /整理暂停前/);
    assert.equal(f.get('nav-jump-button').disabled, true);
    assert.equal(view._drawState.aligned.last, previous);
    view.canvas.dispatchEvent({ type: 'pointermove', clientX: 70, clientY: 60, buttons: 0 });
    assert.equal(view.completedDraws, before);
    const retained = f.captures.map(capture => capture.history.endByte);
    f.feed(1, 5, 6300);
    await f.tick(100);
    assert.deepEqual(f.captures.map(capture => capture.history.endByte), retained);
    assert.equal(view._drawState.aligned.last, f.start + 6100);
    assert.equal(view.completedDraws, before + 1);
    assert.doesNotMatch(f.get('history-rebuild-progress').textContent, /整理暂停前/);
    assert.equal(f.get('nav-jump-button').disabled, false);
    view.canvas.dispatchEvent({ type: 'pointermove', clientX: 120, clientY: 60, buttons: 0 });
    assert.equal(view._drawState.aligned.last, f.start + 6100);
});

test('pause catch-up preserves a historical viewport and can be interrupted by resume', async t => {
    const f = await backloggedWorkspace(t);
    const view = f.wave.view;
    view.setPlotWindowPoints(80);
    assert.equal(view.jumpToFrame(20), true);
    view.draw();
    const anchor = { ...view._drawState.aligned };
    f.feed(40, 50, 200);
    f.pressP();
    await f.tick(100);
    assert.deepEqual({ ...view._drawState.aligned }, anchor);
    assert.equal(view.vp.time.autoFollow, false);

    f.pressP();
    f.feed(25, 50, 4200);
    f.pressP();
    assert.match(f.get('history-rebuild-progress').textContent, /整理暂停前/);
    f.pressP();
    assert.ok(f.captures.every(capture => !capture.paused));
    assert.doesNotMatch(f.get('history-rebuild-progress').textContent, /整理暂停前/);
    f.feed(1, 50, 6800);
    await f.tick(100);
    assert.equal(view.vp.time.autoFollow, true);
    assert.equal(view._drawState.aligned.last, f.start + 6800);
});

test('pausing serial and microphone capture keeps the resumed global waveform on the newest retained samples', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const configureArray = async () => {
        f.change('engine-mode', 'Data_Array'); f.change('chk-header', false);
        f.change('chk-footer', false); f.change('data-type', 'uint8');
        await f.app.engineView.apply();
    };
    await configureArray();
    addSerial(f);
    f.selectConnection('serial-2', 'engine-parsing');
    await configureArray();
    addSerial(f, { 'conn-type': 'microphone' });
    const audio = f.app.serialSources.get('serial-3');
    audio.adapter.connect = async function(_device, configure) {
        this.info = { label: 'Test microphone', trackRate: 48000, sampleRate: 48000, channels: 1 };
        await configure(this.info);
        this.statusCallback(true);
    };
    f.click('serial-3-connect'); await f.tick(10);
    assert.equal(audio.connected, true);
    f.click('serial-manager-close');
    f.applyCommunicationSettings();
    const workspace = f.app.workspaceChannels, widgets = f.app.widgets;
    assert.deepEqual(Array.from(workspace.mappings, entry => entry.sourceId), ['primary', 'serial-2', 'serial-3']);
    const wave = widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    widgets.setChannelVisible(0, true); widgets.setChannelVisible(1, true);
    const captures = [f.app.service, f.app.serialSources.get('serial-2').capture];
    const start = Date.now() - 12000;
    let wall = start;
    f.app.service.wallNow = () => wall;
    const send = (time, a, b) => {
        for (const [i, capture] of captures.entries()) capture.receive(Uint8Array.of(i ? b : a), { timestamp: start + time });
    };
    send(0, 20, 40); send(1, 21, 41);
    audio.capture.receiveAudio([Float32Array.of(1)], start, 48000);
    await f.tick(30);
    assert.ok(wave.view._drawState.traces.length >= 2);
    wall = start + 20;
    f.click('btn-pause');
    assert.equal(audio.adapter.visible, false);
    await f.tick(30);
    send(1000, 100, 101);
    audio.capture.receiveAudio([Float32Array.of(99)], start + 7000, 48000);
    wall = start + 9000;
    f.click('btn-pause');
    assert.equal(audio.adapter.visible, true);
    audio.adapter.audioCallback([Float32Array.of(98)], start + 8000, 48000);
    send(9001, 22, 42); send(9002, 23, 43);
    audio.capture.receiveAudio([Float32Array.of(2)], start + 9001, 48000);
    await f.tick(30);
    assert.equal(wave.view.vp.time.autoFollow, true);
    assert.equal(wave.view._drawState?.aligned.last, start + 22,
        'discarded microphone frames must not push both selected serial traces outside the live window');
    const frames = workspace.numericSource.frames;
    assert.deepEqual(Array.from(frames.rawEvents(0), event => event.value), [20, 21, 22, 23]);
    assert.deepEqual(Array.from(frames.rawEvents(1), event => event.value), [40, 41, 42, 43]);
    assert.deepEqual(Array.from(audio.capture.dataEngine.pcmSource.frames.copyChannel(0)), [1, 2]);
});

test('foreground return wakes a deferred alignment timer without mouse input', async t => {
    const f = await backloggedWorkspace(t);
    f.feed(40, 50, 200);
    const deferred = [...f.timers.values()].find(timer => timer.fn.toString().includes('pumpWorkspaceChannels()'));
    assert.ok(deferred);
    deferred.due += 10000;
    f.document.hidden = false;
    f.document.dispatchEvent({ type: 'visibilitychange' });
    await f.tick(100);
    assert.equal(f.wave.view._drawState.aligned.last, f.start + 4100);
});

test('the global wave keeps its five-second window while a new synchronization rate rebuilds history', t => {
    const f = bootApplication({ version: 3, global: { maxPoints: '300000', plotWindowSeconds: '5' },
        dataEngine: { mode: 'Data_Array' }, widgets: [], workspace: { step: 10, rects: {} }, nextNumber: 1 });
    t.after(() => f.app.dispose());
    const workspace = f.app.workspaceChannels;
    workspace.configure({ sampleRate: 48000, mappings: [
        { sourceId: 'primary', channelId: 'array:1', number: 1, name: 'COM3', color: '#ff0000' },
        { sourceId: 'serial-2', channelId: 'array:1', number: 1, name: 'COM518', color: '#00ff00' }
    ] });
    const widget = f.app.widgets.create({ type: 'wave', settings: { connectionSource: 'workspace' } });
    for (const channel of [0, 1]) f.app.widgets.setChannelVisible(channel, true);
    const events = Array.from({ length: 5500 }, (_, time) => ({
        time, values: [[0, time % 7], [1, time % 11]], origin: {}
    }));
    workspace.ingest(events);
    const { view } = widget;
    const assertFullWindow = rate => {
        view.draw();
        const { first, last } = view._drawState.aligned;
        assert.ok(last - first > 4998, 'actual horizontal span in ms: ' + (last - first));
        assert.equal(view.plotWindowPoints, rate * 5);
        assert.equal(view.sampleRateHz, rate);
        assert.equal(view._drawState.traces.length, 2);
        for (const { points } of view._drawState.traces)
            assert.ok(points.at(-1).x - points[0].x >= view._drawState.plotW * .99);
    };
    assertFullWindow(48000);

    f.change('workspace-rebuild-sync-history', true);
    assert.equal(f.get('history-rebuild-progress').hidden, true, 'switching the preference alone does not replay data');
    f.change('workspace-sample-rate', '1000');
    assert.equal(workspace.sampleRate, 1000);
    assert.equal(view.frames.sampleRate, 48000);
    f.app.widgets.refreshSamplingWindow(widget);
    assertFullWindow(48000);

    const rebuilt = workspace.createAlignmentReplay();
    rebuilt.ingest(events);
    workspace.finishAlignmentReplay(rebuilt);
    assert.equal(view.frames.sampleRate, 1000);
    assertFullWindow(1000);
});

test('sync grid parameter edits preserve published rows by default and save their rebuild preference', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    f.change('channels-count', '2');
    await f.app.engineView.apply();
    const { workspaceChannels: workspace } = f.app;
    workspace.configure({ mappings: [
        { sourceId: 'primary', channelId: 'raw:1', number: 1, name: 'A', color: '#ff0000' },
        { sourceId: 'primary', channelId: 'raw:2', number: 2, name: 'B', color: '#00ff00' }
    ], channelDefinitions: [{ number: 3, type: 'formula', expression: 'CH00001 + CH00002' }] });
    workspace.ingest([{ time: 100, values: [[0, 1], [1, 2]], origin: {} },
        { time: 102, values: [[0, 5]], origin: {} }]);
    const frames = workspace.numericSource.frames, before = Array.from(frames.copyChannel(2));
    assert.deepEqual(before, [3, 3, 7]);
    assert.equal(f.get('workspace-rebuild-sync-history').checked, false);
    f.change('workspace-sample-rate', '500');
    f.change('workspace-hold-ms', '1');
    assert.equal(workspace.numericSource.frames, frames);
    assert.equal(f.get('history-rebuild-progress').hidden, true);
    workspace.ingest([{ time: 106, values: [[0, 9], [1, 3]], origin: {} }]);
    assert.deepEqual(Array.from({ length: frames.length }, (_, index) => frames.timestampAt(index)), [100, 101, 102, 104, 106]);
    assert.deepEqual(Array.from(frames.copyChannel(1)), [2, 2, 2, NaN, 3]);
    assert.deepEqual(Array.from(frames.copyChannel(2)).slice(0, before.length), before);

    f.change('workspace-rebuild-sync-history', true);
    assert.equal(f.app.getConfig().workspaceChannels.rebuildSyncHistory, true);
    const restored = bootApplication(f.app.getConfig()); t.after(() => restored.app.dispose());
    assert.equal(restored.get('workspace-rebuild-sync-history').checked, true);
});

function changeVisibility(f, hidden) {
    f.document.hidden = hidden;
    f.document.dispatchEvent({ type: 'visibilitychange' });
}

test('visible-only capture belongs to the communication channel group and restores from configuration', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const option = f.get('capture-visible-only');
    assert.ok(option, 'the communication panel offers a visible-only capture checkbox');
    assert.equal(option.closest('.control-group'), f.get('btn-connect').closest('.control-group'));
    assert.equal(option.checked, false);
    changeVisibility(f, true);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(1));
    assert.equal(f.app.service.history.endByte, 1, 'background capture is the default');
    changeVisibility(f, false);
    f.change('capture-visible-only', true);
    const saved = JSON.parse(JSON.stringify(f.app.getConfig()));
    assert.equal(saved.global.captureVisibleOnly, true);

    const restored = bootApplication(saved, { hidden: true }); t.after(() => restored.app.dispose());
    assert.equal(restored.get('capture-visible-only').checked, true);
    restored.app.serialAdapter.onDataCallback(Uint8Array.of(2));
    assert.equal(restored.app.service.history.endByte, 1, 'the startup grace period permits brief background capture');
    await restored.tick(5000);
    restored.app.serialAdapter.onDataCallback(Uint8Array.of(9));
    assert.equal(restored.app.service.history.endByte, 1, 'an initially hidden page applies its saved option after the grace period');
    changeVisibility(restored, false);
    restored.app.serialAdapter.onDataCallback(Uint8Array.of(3));
    assert.equal(restored.app.service.history.endByte, 2);

    const legacy = JSON.parse(JSON.stringify(saved));
    delete legacy.global.captureVisibleOnly;
    restored.app.applyConfig(legacy);
    assert.equal(restored.get('capture-visible-only').checked, false);
    changeVisibility(restored, true);
    await restored.tick(5100);
    restored.app.serialAdapter.onDataCallback(Uint8Array.of(4));
    assert.equal(restored.app.service.history.snapshot().at(-1).bytes[0], 4);
});

test('visible-only capture skips hidden data for both sources and resumes with fresh complete frames', async t => {
    const f = await backloggedWorkspace(t);
    const secondary = f.app.serialSources.get('serial-2');
    const adapters = [f.app.serialAdapter, secondary.adapter];
    const previousBytes = f.captures.map(capture => capture.history.endByte);
    let now = f.start + 200;
    for (const capture of f.captures) capture.wallNow = () => now;
    f.change('capture-visible-only', true);
    f.window.dispatchEvent({ type: 'blur' });
    adapters.forEach(adapter => adapter.onDataCallback(Uint8Array.of(123)));
    assert.deepEqual(f.captures.map(capture => capture.history.endByte), previousBytes.map(length => length + 1),
        'a visible page continues to acquire even when another window has focus');

    changeVisibility(f, true);
    now += 4999;
    await f.tick(4999);
    adapters.forEach(adapter => adapter.onDataCallback(Uint8Array.of(124)));
    assert.deepEqual(f.captures.map(capture => capture.history.endByte), previousBytes.map(length => length + 2));
    now += 1;
    await f.tick(1);
    const initialFrames = f.captures.map(capture => capture.numericSource.frames.length);
    for (const adapter of adapters) adapter.onDataCallback(new Uint8Array(2500).fill(222));
    now += 1500;
    await f.tick(1500);
    assert.deepEqual(f.captures.map(capture => capture.numericSource.frames.length), initialFrames);
    assert.deepEqual(f.captures.map(capture => capture.history.endByte), previousBytes.map(length => length + 2));
    changeVisibility(f, false);
    now += 1;
    adapters.forEach((adapter, index) => adapter.onDataCallback(Uint8Array.of(130 + index)));
    await f.tick(100);
    for (const [index, capture] of f.captures.entries()) {
        const frames = capture.numericSource.frames;
        assert.equal(frames.length, initialFrames[index] + 1);
        assert.equal(frames.getValue(0, frames.length - 1), 130 + index);
        const events = f.wave.source.frames.rawEvents(index);
        assert.equal(events.at(-1).value, 130 + index, 'the global waveform resumes at the new sample');
        assert.equal(events.at(-1).origin.alignedTime, now - 1500, 'only the interval after the grace period is folded');
        assert.equal(Array.from(events).some(entry => entry.value === 222), false);
    }

    f.pressP();
    changeVisibility(f, true);
    now += 5100;
    await f.tick(5100);
    changeVisibility(f, false);
    adapters.forEach(adapter => adapter.onDataCallback(Uint8Array.of(200)));
    assert.ok(f.captures.every(capture => capture.paused));
    assert.deepEqual(f.captures.map(capture => capture.history.endByte), previousBytes.map(length => length + 3));
    f.pressP();
    assert.ok(f.captures.every(capture => !capture.paused));
});

test('visible-only capture leaves short switches untouched and cuts stale queues after throttled hidden timers', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f, { 'conn-type': 'udp' });
    const adapters = [f.app.serialAdapter, f.app.serialSources.get('serial-2').adapter];
    f.change('capture-visible-only', true);
    const observations = adapters.map(transport => {
        const grace = [], gates = [];
        let receiving = true;
        transport.setCaptureGrace = milliseconds => grace.push(milliseconds);
        transport.setCaptureVisible = visible => {
            if (receiving !== visible) gates.push(visible);
            receiving = visible;
        };
        return { grace, gates };
    });
    changeVisibility(f, true);
    for (const { grace } of observations) assert.deepEqual(grace, [5000], 'arm both transports as soon as the page hides');
    await f.tick(3000);
    changeVisibility(f, false);
    await f.tick(2500);
    for (const { grace, gates } of observations) {
        assert.deepEqual(grace, [5000, null], 'returning early cancels the transport grace period');
        assert.deepEqual(gates, [], 'a short absence leaves the original receive stream intact');
    }
    changeVisibility(f, true);
    f.advanceClockWithoutTasks(10000);
    for (const { gates } of observations) assert.deepEqual(gates, [], 'the simulated browser did not run the hidden timer');
    changeVisibility(f, false);
    for (const { grace, gates } of observations) {
        assert.deepEqual(gates, [false, true], 'foreground recovery resynchronizes the stream even when the timer never ran');
        assert.deepEqual(grace, [5000, null, 5000, null], 'both transports are ready for the next background transition');
    }
});

test('visible-only capture preserves an independent memory-pressure pause when the other source resumes', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    addSerial(f);
    const secondary = f.app.serialSources.get('serial-2');
    const check = secondary.capture.memory.beforeReceive;
    secondary.capture.memory.beforeReceive = () => false;
    secondary.adapter.onDataCallback(Uint8Array.of(1));
    secondary.capture.memory.beforeReceive = check;
    const reason = secondary.capture.memory.blockedReason;
    assert.ok(reason);
    assert.equal(secondary.capture.paused, true);
    assert.equal(f.app.service.paused, false);

    f.change('capture-visible-only', true);
    changeVisibility(f, true);
    await f.tick(5000);
    changeVisibility(f, false);
    assert.equal(secondary.capture.paused, true, 'automatic foreground recovery must preserve the memory-pressure pause');
    assert.equal(secondary.capture.memory.blockedReason, reason);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(2));
    secondary.adapter.onDataCallback(Uint8Array.of(3));
    assert.equal(f.app.service.history.endByte, 1);
    assert.equal(secondary.capture.history.endByte, 0);
});

test('neither settings view shows the rapidly changing alignment backlog count', async t => {
    const f = await backloggedWorkspace(t);
    f.selectConnection('serial-2', 'engine-communication');
    f.feed(12, 50, 200);
    f.change('sidebar-sampling-source', 'serial-2');
    assert.doesNotMatch(f.get('sidebar-timebase-state').textContent, /待对齐/);
    assert.doesNotMatch(f.get('channel-timebase-state').textContent, /待对齐/);
});

test('source alignment reports unread frames evicted before the cursor caught up', async t => {
    const f = await backloggedWorkspace(t);
    f.change('max-points', '1000');
    f.feed(26, 100, 200);
    await f.tick(100);
    const workspace = f.app.workspaceChannels;
    assert.equal(workspace.cursors.get('primary').evictedUnread, 1600);
    assert.equal(workspace.cursors.get('serial-2').evictedUnread, 1600);
    for (const channel of [0, 1]) {
        const list = workspace.numericSource.frames.rawEvents(channel);
        assert.ok(Array.from(list).some(event => event.origin?.breakBefore), 'the retained suffix starts a new trace segment');
    }
    assert.match(f.get('sidebar-timebase-state').textContent, /1[,， ]?600/);
    assert.match(f.get('channel-timebase-state').textContent, /1[,， ]?600/);
    assert.equal(workspace.numericSource.frames.liveTimeBounds(1000).last, f.start + 2700);
});
