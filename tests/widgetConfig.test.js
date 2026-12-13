const test = require('node:test');
const assert = require('node:assert/strict');
const { migrateWorkspaceConfig, normalizeBufferExportSettings, validateWorkspaceConfig } = require('../widgetConfig');

test('waveform frequency scale migration preserves explicit units and spacing and defaults missing fields', () => {
    const axes = (config) => {
        const wave = config.widgets.find(widget => widget.type === 'wave').settings;
        return [wave.plotFreqXUnit, wave.plotFreqXScale];
    };
    assert.deepEqual(axes(migrateWorkspaceConfig({})), ['hz', 'log']);
    const flat = migrateWorkspaceConfig({ plotFreqXUnit: 'bins', plotFreqXScale: 'linear' });
    assert.deepEqual(axes(flat), ['bins', 'linear']);
    assert.deepEqual(axes(validateWorkspaceConfig(JSON.parse(JSON.stringify(flat)))), ['bins', 'linear']);
    delete flat.widgets.find(widget => widget.type === 'wave').settings.plotFreqXScale;
    assert.deepEqual(axes(validateWorkspaceConfig(flat)), ['bins', 'log']);
});

test('old sampled waveforms keep their freeze-on-zoom behavior on import', () => {
    const legacy = migrateWorkspaceConfig({});
    assert.equal(legacy.widgets[0].settings.plotTimeFreezeXOnZoom, true);
    const settings = legacy.widgets[0].settings;
    delete settings.plotTimeFreezeXOnZoom;
    assert.equal(validateWorkspaceConfig(legacy).widgets[0].settings.plotTimeFreezeXOnZoom, true);
    settings.plotTimeFreezeXOnZoom = false;
    assert.equal(validateWorkspaceConfig(legacy).widgets[0].settings.plotTimeFreezeXOnZoom, false);
    settings.plotTimeFreezeXOnZoom = 'false';
    assert.throws(() => validateWorkspaceConfig(legacy));
});

test('interface layout defaults migrate and custom panel preferences roundtrip with strict validation', () => {
    const config = migrateWorkspaceConfig(null);
    assert.deepEqual(config.uiLayout, { leftWidth: 268, rightWidth: 320, leftOpen: true, rightOpen: true,
        searchOpen: true, sendOpen: true, helpOpen: true, sendHeight: 200, leftSplitRatio: .5, latencyColumnWidths: null });
    const legacyLayout = { leftWidth: 355, rightWidth: 410, leftOpen: false, rightOpen: true, sendHeight: 300, leftSplitRatio: .5 };
    assert.deepEqual(validateWorkspaceConfig({ ...config, uiLayout: legacyLayout }).uiLayout,
        { ...legacyLayout, searchOpen: true, sendOpen: true, helpOpen: false, latencyColumnWidths: null });
    config.uiLayout = { ...legacyLayout, searchOpen: false, sendOpen: false, helpOpen: false,
        latencyColumnWidths: [100, 176.5, 84, 100, 92, 104, 84, 64] };
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(config))).uiLayout, config.uiLayout);
    assert.deepEqual(migrateWorkspaceConfig({}).uiLayout, migrateWorkspaceConfig(null).uiLayout);
    assert.equal(migrateWorkspaceConfig({ serialBaud: '115200' }).uiLayout.helpOpen, false);
    for (const input of [null, [], 'bad', { leftWidth: 239 }, { rightWidth: 701 }, { sendHeight: 159 },
        { sendHeight: Infinity }, { leftOpen: 'false' }, { rightOpen: 0 }, { searchOpen: 0 }, { sendOpen: null }, { helpOpen: 0 },
        { latencyColumnWidths: [] }, { latencyColumnWidths: [100, 47, 84, 100, 92, 104, 84, 64] }]) {
        assert.throws(() => validateWorkspaceConfig({ ...config, uiLayout: input }), /界面布局/);
    }
});

test('page configuration validates shared sources and each page layout before import', () => {
    const single = migrateWorkspaceConfig({});
    const first = { id: 'page-1', name: '串口', widgets: [single.widgets[0]], workspace: {
        ...single.workspace, rects: { 'wave-1': { x: 0, y: 0, width: 640, height: 300 } }
    }, referenceId: 'wave-1' };
    const second = { id: 'page-2', name: '音频', widgets: [single.widgets[1]], workspace: {
        ...single.workspace, zoom: 1.5, rects: { 'byte-1': { x: 0, y: 0, width: 640, height: 300 } }
    }, referenceId: null };
    const { widgets, workspace, ...shared } = single;
    const input = { ...shared, version: 4, activePageId: second.id, pages: [first, second] };
    const saved = migrateWorkspaceConfig(input);
    assert.deepEqual(migrateWorkspaceConfig(JSON.parse(JSON.stringify(saved))), saved);
    assert.equal(saved.activePageId, second.id);
    assert.deepEqual(saved.pages.map(page => [page.name, page.widgets[0].id, page.workspace.zoom]), [
        ['串口', 'wave-1', 1], ['音频', 'byte-1', 1.5]
    ]);
    assert.deepEqual(saved.global, single.global);
    assert.throws(() => validateWorkspaceConfig({ ...input, activePageId: 'page-3' }), /当前页面/);
    assert.throws(() => validateWorkspaceConfig({ ...input, pages: [first, { ...second, widgets: first.widgets }] }), /控件编号/);
    assert.throws(() => validateWorkspaceConfig({ ...input, pages: [first, { ...second, workspace: first.workspace }] }), /控件位置/);
});

test('command sending defaults migrate and nested commands roundtrip without weakening import validation', () => {
    const config = migrateWorkspaceConfig(null);
    assert.deepEqual(config.send.commands, []);
    assert.equal(config.send.tab, 'regular');
    config.send.tab = 'commands';
    config.send.commands = [{ id: 'g', type: 'group', name: '初始化', children: [
        { id: 'a', type: 'command', name: '启动', mode: 'hex', content: 'AA', repeat: 2, interval: .1 }
    ] }];
    const saved = validateWorkspaceConfig(config);
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(saved))), saved);
    assert.equal(saved.send.commands[0].children[0].repeat, 2);
    config.send.commands.push({ ...config.send.commands[0] });
    assert.throws(() => validateWorkspaceConfig(config), /指令/);
    config.send.commands = []; config.send.tab = 'bad';
    assert.throws(() => validateWorkspaceConfig(config), /发送/);
});

test('legacy separate response counts migrate to the shared duration', () => {
    for (const [plotContent, expected] of [['samples', '64'], ['response', '128']]) {
        const config = migrateWorkspaceConfig(null);
        delete config.global.plotWindowSeconds;
        config.widgets = [{ id: 'wave-1', type: 'wave', title: 'wave', settings: {
            plotContent, plotWindowPoints: '64', plotResponsePoints: '128'
        } }];
        const normalized = validateWorkspaceConfig(config);
        assert.equal(normalized.global.plotWindowSeconds, String(Number(expected) / 1000));
        assert.equal(Object.hasOwn(normalized.widgets[0].settings, 'plotWindowPoints'), false);
        assert.equal(Object.hasOwn(normalized.widgets[0].settings, 'plotResponsePoints'), false);
        assert.deepEqual(validateWorkspaceConfig(normalized), normalized);
        config.widgets[0].settings.plotResponsePoints = '65537';
        assert.throws(() => validateWorkspaceConfig(config), /采样点数/);
    }
    const flat = migrateWorkspaceConfig({ plotContent: 'response', plotWindowPoints: '64', plotResponsePoints: '128' });
    assert.equal(flat.global.plotWindowSeconds, '0.128');
});

test('global window count takes priority while older multi-wave configurations migrate the first waveform', () => {
    const config = migrateWorkspaceConfig(null);
    delete config.global.plotWindowSeconds;
    config.widgets = [
        { id: 'wave-1', type: 'wave', title: 'first', settings: { plotWindowPoints: '64' } },
        { id: 'wave-2', type: 'wave', title: 'second', settings: { plotWindowPoints: '128' } }
    ];
    assert.equal(validateWorkspaceConfig(config).global.plotWindowSeconds, '0.064');
    config.global.plotWindowPoints = '256';
    const result = validateWorkspaceConfig(config);
    assert.equal(result.global.plotWindowSeconds, '0.256');
    assert.ok(result.widgets.every(widget => !Object.hasOwn(widget.settings, 'plotWindowPoints')));
    config.global.plotWindowPoints = '0';
    assert.throws(() => validateWorkspaceConfig(config), /采样点数/);
});

test('a legacy window uses the saved primary frame rate when converting points to seconds', () => {
    const config = migrateWorkspaceConfig(null);
    delete config.global.plotWindowSeconds;
    config.global.plotWindowPoints = '8000';
    config.workspaceChannels.timebases.primary = { mode: 'fixed', sampleRate: 2000 };
    assert.equal(validateWorkspaceConfig(config).global.plotWindowSeconds, '4');
    config.global.connType = 'microphone';
    config.global.plotWindowPoints = '12000';
    assert.equal(validateWorkspaceConfig(config).global.plotWindowSeconds, '0.25');
});

test('fresh workspace is empty; legacy configuration migrates both monitors with independent settings', () => {
    assert.equal(migrateWorkspaceConfig(null).widgets.length, 0);
    const config = migrateWorkspaceConfig({ maxPoints: '5000', channelsCount: '2', channels: [{ name: '轴 X' }],
        captureMode: 'text', plotViewMode: 'frequency', monitorDisplay: { textInvalid: 'escape' } });
    assert.deepEqual(config.widgets.map(widget => widget.type), ['wave', 'byte']);
    assert.equal(config.global.channelNames[0], '轴 X');
    assert.equal(config.widgets[0].settings.plotViewMode, 'frequency');
    assert.equal(config.widgets[1].settings.captureMode, 'text');
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(config))), config);
});

test('legacy widget colors only supply the primary catalog from a waveform bound to the primary source', () => {
    const config = migrateWorkspaceConfig({});
    config.global.channelColors = [];
    config.serialSources = { nextNumber: 3, entries: [{ id: 'serial-2', name: '第二路',
        mode: 'serial', channelCount: 1 }] };
    const wave = config.widgets.find(widget => widget.type === 'wave');
    wave.settings.connectionSource = 'serial-2';
    wave.settings.channels = [{ index: 0, visible: true, color: '#224466' }];
    assert.deepEqual(validateWorkspaceConfig(config).global.channelColors, []);
    config.widgets.push({ id: 'wave-10', type: 'wave', title: '主来源',
        settings: { channels: [{ index: 0, visible: true, color: '#556677' }] } });
    assert.deepEqual(validateWorkspaceConfig(config).global.channelColors, ['#556677']);
});

test('global derived channels and colors roundtrip and reject conflicting or invalid definitions', () => {
    const config = migrateWorkspaceConfig(null);
    config.global.channelDefinitions = [{ number: 2, type: 'constant', expression: '[0]=1,[1]=2' },
        { number: 3, type: 'formula', expression: 'FILTER(CH01,CH02)' }];
    config.global.channelColors = ['#ff0000', '#00ff00', '#0000ff'];
    const result = validateWorkspaceConfig(config);
    assert.deepEqual(result.global.channelDefinitions, [config.global.channelDefinitions[0], { ...config.global.channelDefinitions[1], expression: 'FILTER(CH00001,CH00002)' }]);
    assert.deepEqual(result.global.channelColors, config.global.channelColors);
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(result))), result);
    assert.throws(() => validateWorkspaceConfig({ ...config, global: { ...config.global, channelsCount: '2' } }), /冲突/);
    assert.throws(() => validateWorkspaceConfig({ ...config, global: { ...config.global, channelColors: ['red'] } }), /颜色/);
    assert.throws(() => validateWorkspaceConfig({ ...config, global: { ...config.global,
        channelDefinitions: [{ number: 2, type: 'system', expression: 'X[0]+Y[-1]', initial: '' }] } }), /初始状态/);
});

test('invalid instance or overlapping layout is rejected before replacing state', () => {
    const config = migrateWorkspaceConfig({});
    config.widgets[1].id = config.widgets[0].id;
    assert.throws(() => validateWorkspaceConfig(config), /重复/);
    const good = migrateWorkspaceConfig({});
    good.workspace.rects = { 'wave-1': { x: 0, y: 0, width: 640, height: 300 },
        'byte-1': { x: 0, y: 200, width: 640, height: 300 } };
    assert.throws(() => validateWorkspaceConfig(good), /重叠/);
});

test('capacity clamps the global wave window while other settings remain independent', () => {
    const config = migrateWorkspaceConfig({ maxPoints: '100' });
    config.widgets.push({ ...config.widgets[0], id: 'wave-2', settings: { plotWindowPoints: '500', plotFftWindow: 'blackman' } });
    const result = validateWorkspaceConfig(config);
    assert.equal(result.global.plotWindowSeconds, '0.1');
    assert.equal(Object.hasOwn(result.widgets[2].settings, 'plotWindowPoints'), false);
    assert.equal(result.widgets[0].settings.plotFftWindow, 'hann');
});

test('import rejects coerced widget identities and malformed send settings before changing input', () => {
    for (const id of [123, null, undefined, '', {}, ['wave-1']]) {
        const config = migrateWorkspaceConfig({}); config.widgets[0].id = id;
        assert.throws(() => validateWorkspaceConfig(config), /编号/);
    }
    for (const title of [123, null, undefined, '', '   ']) {
        const config = migrateWorkspaceConfig({}); config.widgets[0].title = title;
        assert.throws(() => validateWorkspaceConfig(config), /标题/);
    }
    for (const send of [[], 'bad', { mode: 'number' }, { unit: 'ms' }, { interval: '-1' },
        { interval: 'Infinity' }, { interval: '' }, { interval: null }, { interval: true }]) {
        const config = { ...migrateWorkspaceConfig(null), send };
        const before = structuredClone(config);
        assert.throws(() => validateWorkspaceConfig(config), /发送/);
        assert.deepEqual(config, before);
    }
    for (const send of [{ interval: '0', unit: 'hz', mode: 'hex' }, { interval: '0.5', unit: 's', mode: 'text' }])
        assert.deepEqual(validateWorkspaceConfig({ ...migrateWorkspaceConfig(null), send }).send,
            { ...send, tab: 'regular', connectionSource: 'primary', commands: [] });
});

test('unknown config versions and coordinates outside workspace bounds are rejected', () => {
    assert.throws(() => migrateWorkspaceConfig({ version: 3 }), /版本/);
    const config = migrateWorkspaceConfig({});
    config.workspace.rects = { 'wave-1': { x: 0, y: 10000001, width: 640, height: 300 } };
    assert.throws(() => validateWorkspaceConfig(config), /位置/);
});

test('workspace zoom is backward compatible and invalid zoom imports are rejected', () => {
    const config = migrateWorkspaceConfig(null);
    assert.equal(config.workspace.zoom, 1);
    config.workspace.zoom = 1.5;
    assert.equal(validateWorkspaceConfig(config).workspace.zoom, 1.5);
    config.workspace.zoom = 5;
    assert.equal(validateWorkspaceConfig(config).workspace.zoom, 5);
    for (const zoom of [0, -1, 5.1, '1', null, NaN, Infinity]) {
        const bad = { ...config, workspace: { ...config.workspace, zoom } };
        assert.throws(() => validateWorkspaceConfig(bad), /缩放/);
    }
});

test('workspace view placement survives JSON and malformed positions are rejected', () => {
    const config = migrateWorkspaceConfig(null);
    assert.equal(config.workspace.view, undefined);
    const view = { scrollLeft: 321.5, scrollTop: 120, origin: { x: 10, y: 20 },
        centerPoint: { x: 430, y: 600 }, fitted: true };
    config.workspace.view = view;
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(config))).workspace.view, view);
    for (const invalid of [null, [], { ...view, scrollLeft: '321' }, { ...view, scrollTop: -1 },
        { ...view, origin: { x: 10, y: null } }, { ...view, fitted: 'true' }]) {
        assert.throws(() => validateWorkspaceConfig({ ...config, workspace: { ...config.workspace, view: invalid } }), /视图位置/);
    }
});

test('widget identities cannot shadow shared export source identities', () => {
    for (const id of ['numeric', 'base']) {
        const config = migrateWorkspaceConfig({});
        config.widgets[0].id = id;
        assert.throws(() => validateWorkspaceConfig(config), /编号/);
    }
});

test('response time count validates independently at the minimum shared sampling capacity', () => {
    const config = migrateWorkspaceConfig({ maxPoints: '2', plotWindowPoints: '2' });
    assert.equal(config.widgets[0].settings.plotResponseTimePoints, '2');
    config.widgets[0].settings.plotResponseTimePoints = '65536';
    assert.equal(validateWorkspaceConfig(config).widgets[0].settings.plotResponseTimePoints, '65536');
    for (const count of ['0', '1', '65537', '3.5', Infinity]) {
        config.widgets[0].settings.plotResponseTimePoints = count;
        assert.throws(() => validateWorkspaceConfig(config), /系统响应/);
    }
});

test('invalid global/tool containers and export settings are rejected before import', () => {
    for (const global of ['bad', [], 12]) assert.throws(() => validateWorkspaceConfig({ ...migrateWorkspaceConfig(null), global }));
    for (const tools of ['bad', [], 12]) assert.throws(() => validateWorkspaceConfig({ ...migrateWorkspaceConfig(null), tools }));
    const good = { format: 'csv', direction: 'rx', encoding: 'utf-8', timestamps: true, markers: false, channelIndices: [0] };
    for (const change of [{ format: 'bad' }, { encoding: 'bad' }, { timestamps: 'true' }, { channelIndices: [0, 0] }])
        assert.throws(() => validateWorkspaceConfig({ ...migrateWorkspaceConfig(null), tools: { exportSettings: { ...good, ...change } } }));
    assert.deepEqual(validateWorkspaceConfig({ ...migrateWorkspaceConfig(null), tools: { exportSettings: good } }).tools.exportSettings, good);
});

test('buffer export settings roundtrip independently and malformed profiles are rejected', () => {
    const config = migrateWorkspaceConfig(null);
    config.tools.exportSourceId = 'base';
    config.tools.exportProfiles.base.format = 'binary';
    config.tools.exportProfiles.numeric.formats.csv.timestamps = true;
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(config))), config);
    for (const profile of [null, [], { format: 'pdf', formats: {} },
        { format: 'text', formats: { text: { encoding: 'bad' } } },
        { format: 'csv', formats: { csv: { channelIndices: [0, 0] } } }]) {
        assert.throws(() => validateWorkspaceConfig({ ...config, tools: { ...config.tools,
            exportProfiles: { ...config.tools.exportProfiles, numeric: profile } } }));
    }
});

test('Hex text includes RX and TX by default and preserves saved direction choices', () => {
    const { formats } = normalizeBufferExportSettings(null);
    assert.equal(formats['hex-text'].direction, 'both');
    assert.equal(formats.binary.direction, 'rx');
    assert.equal(formats.text.direction, 'rx');
    assert.equal(formats.csv.direction, 'rx');
    for (const direction of ['rx', 'tx'])
        assert.equal(normalizeBufferExportSettings({
            format: 'hex-text', formats: { 'hex-text': { direction } }
        }).formats['hex-text'].direction, direction);
});


test('legacy channel symbols migrate once and new explicit versions stay case sensitive', () => {
    const config = migrateWorkspaceConfig(null);
    delete config.global.symbolVersion;
    config.global.channelDefinitions = [{ number: 2, type: 'formula', expression: 'int(CH01)' }];
    const result = validateWorkspaceConfig(config);
    assert.equal(result.global.symbolVersion, 2);
    assert.equal(result.global.channelDefinitions[0].expression, 'INT(CH00001)');
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(result))), result);
    result.global.channelDefinitions[0].expression = 'int(CH01)';
    assert.throws(() => validateWorkspaceConfig(result), /大写/);
});

test('legacy sequence paths migrate for mappings, visible fields and both sending modes', () => {
    const config = migrateWorkspaceConfig(null);
    const old = { id: 'old', framing: { fixedLength: 2 }, headerFields: [{ id: 'seq-id', name: 'seq', type: 'uint8', offset: 0 }],
        payloadOffset: 1, messages: [{ id: 'm', fields: [{ id: 'v', name: 'value', type: 'uint8' }] }] };
    config.dataEngine.protocols = [old];
    config.dataEngine.mappings = [{ protocolId: 'old', messageId: 'm', path: 'header.seq', fieldId: 'seq-id', channel: 0 }];
    config.send.protocol = { protocolId: 'old', messageId: 'm', fields: { header: { seq: 5 }, value: 9 }, fieldsText: '{"header":{"seq":5},"value":9}' };
    config.send.commands = [{ id: 'send1', type: 'command', name: 'old', mode: 'protocol', content: '', protocol: config.send.protocol }];
    config.widgets.push({ id: 'byte-1', type: 'byte', title: 'Byte', settings: { protocolFieldPaths: ['header.seq'] } });
    const result = validateWorkspaceConfig(config);
    assert.equal(result.dataEngine.protocols[0].headerFields[0].name, 'seq');
    assert.equal(result.dataEngine.protocols[0].headerFields[0].id, 'seq-id');
    assert.equal(result.dataEngine.mappings[0].path, 'header.seq');
    assert.equal(result.widgets[0].settings.protocolFieldPaths[0], 'header.seq');
    assert.equal(result.send.protocol.fields.header.seq, 5);
    assert.equal(JSON.parse(result.send.protocol.fieldsText).header.seq, 5);
    assert.equal(result.send.commands[0].protocol.fields.header.seq, 5);
    assert.deepEqual(validateWorkspaceConfig(JSON.parse(JSON.stringify(result))), result);
});


test('stored sample values migrate field keys without changing their independently saved wire bytes', () => {
    const config = migrateWorkspaceConfig(null);
    config.dataEngine.protocols = [{ id: 'old-sample', framing: { fixedLength: 1 }, messages: [{ id: 'm', fields: [{ id: 'x-id', name: 'X', type: 'uint8' }] }] }];
    config.dataEngine.editorState.samples = { 'old-sample': [{ id: 's1', messageId: 'm', values: '{"X":5}', hex: '05' }, { id: 's2', values: '{broken' }] };
    const result = validateWorkspaceConfig(config), sample = result.dataEngine.editorState.samples['old-sample'][0];
    assert.equal(JSON.parse(sample.values).field_X, 5);
    assert.equal(sample.hex, '05');
    const { Protocol } = require('../protocolEngine');
    assert.deepEqual([...Protocol.encode(result.dataEngine.protocols[0], 'm', JSON.parse(sample.values))], [5]);
    assert.equal(result.dataEngine.editorState.samples['old-sample'][1].values, '{broken');
    assert.deepEqual(validateWorkspaceConfig(result), result);
});


test('legacy names newly reserved by the common catalog keep their channel identity in saved formulas', () => {
    const config = migrateWorkspaceConfig(null); delete config.global.symbolVersion;
    config.global.channelNames = ['MIN'];
    config.global.channelDefinitions = [{ number: 2, type: 'formula', expression: 'MIN+1' }];
    const saved = validateWorkspaceConfig(config);
    assert.equal(saved.global.channelNames[0], 'MIN');
    assert.equal(saved.global.channelDefinitions[0].expression, 'CH00001+1');
    assert.deepEqual(validateWorkspaceConfig(saved), saved);
});
test('import clamps old calculation limits and keeps saved wavelet mode and title', () => {
    const config = { version: 3, global: {}, widgets: [
        { id: 'wave', type: 'wave', title: '波形', settings: { computeWindowPoints: 65537 } },
        { id: 'xy', type: 'xy', title: 'Lissajous 图', settings: { computeWindowPoints: 65537 } },
        { id: 'cwt', type: 'wavelet', title: '我的图', settings: { computeWindowPoints: 65537, viewMode: 'phase' } }
    ] };
    const restored = validateWorkspaceConfig(config).widgets;
    assert.deepEqual(restored.map(widget => widget.settings.computeWindowPoints), [65536, 65536, 65536]);
    assert.equal(restored[2].settings.viewMode, 'phase');
    assert.equal(restored[2].title, '我的图');
});
