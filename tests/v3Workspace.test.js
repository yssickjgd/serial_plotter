const test = require('node:test');
const assert = require('node:assert/strict');
const { bootArrayApplication } = require('./helpers/widgetAppHarness');
const { decodeV3Packet, encodeV3Packet } = require('../v3Backend');

test('workspace and probe choices use the shared searchable menu', t => {
    const f = bootArrayApplication();
    t.after(() => f.app.dispose());
    for (const id of ['monitor-search-query', 'monitor-search-protocol-path', 'monitor-search-channel-filter',
        'channel-search-wave', 'channel-search-byte', 'probe-target-search', 'probe-serial-search',
        'probe-search', 'monitor-search-origin-filter'])
        assert.equal(f.get(id)?.type, 'search', id);
    for (const id of ['monitor-search-channel', 'monitor-search-origin', 'probe-target', 'probe-serial', 'probe-variable']) {
        assert.ok(f.get(id + '-toggle')?.classList.contains('channel-binding-toggle'), id);
        assert.ok(f.get(id + '-options')?.classList.contains('binding-channel-options'), id);
    }
    assert.equal(f.get('monitor-search-channel').querySelector('label').textContent, '搜索范围');
    assert.equal(f.get('monitor-search-tolerance').type, 'number');
});

test('probe connection choices stay in communications and acquisition settings apply from frame parsing', async t => {
    const saved = { session: 'valid-session-token', instance: 'valid-backend-instance' };
    let detections = 0;
    const paths = [], pages = [], opened = [];
    let expiredOnce = false;
    const variables = [
        { id: 'across-fields', name: 'motor', declarationFile: 'ratio.c' },
        { id: 'different-case', name: 'MotorRatio' },
        { id: 'same-case', name: 'motorratio' }
    ].map((variable, i) => ({ ...variable, readable: true, type: 'float32', address: 0x20000000 + 4 * i }));
    const members = ['x', 'y'].map((name, i) => ({
        id: 'member-' + name, name: 'control', qualifiedName: 'control.' + name, fieldPath: '.' + name,
        readable: true, type: 'float32', address: 0x20000100 + 4 * i, declarationFile: 'control.cpp'
    }));
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd, path, query, settings } = typeof data === 'string' ? JSON.parse(data) : decodeV3Packet(data).header;
            let reply = { id, ok: true };
            const respond = result => this.onmessage({ data: encodeV3Packet(reply, new TextEncoder().encode(JSON.stringify(result))) });
            if (cmd === 'probe-inspect') {
                if (path) paths.push(path);
                respond({ endian: 'little', ramRanges: [{ start: 0x20000000, end: 0x20000200 }],
                    fingerprint: 'test-elf', rootCount: 4 });
                return;
            }
            if (cmd === 'probe-variables') {
                pages.push({ path, query });
                if (query && !expiredOnce) {
                    expiredOnce = true;
                    this.onmessage({ data: JSON.stringify({ id, ok: false, code: 'probe-catalog-expired' }) });
                } else {
                    const items = path.length ? members.map(variable => ({ name: variable.fieldPath.slice(1), variable })) :
                        [...variables.slice().reverse().map(variable => ({ name: variable.name, variable })),
                            { name: 'control', key: 3, path: [3], folder: true }];
                    const entries = items.filter(item => item.name.toLowerCase().includes(query.toLowerCase()));
                    respond({ entries, names: path.length ? ['control'] : [], total: entries.length,
                        aggregate: path.length && !query ? { qualifiedName: 'control', objectKind: 'class' } : null });
                }
                return;
            }
            if (cmd === 'probe-members') {
                respond({ variables: members });
                return;
            }
            if (cmd === 'pair') reply = { ...reply, ...saved };
            if (cmd === 'open') { opened.push(settings); reply.stream = 'test-probe-stream'; }
            if (cmd === 'probe-list') {
                detections++;
                reply = { ...reply, targets: ['stm32f4x', 'stm32h7x'], devices: [
                    { adapter: 'st-link', serial: 'ABC123', label: 'ST-Link V3' },
                    { adapter: 'st-link', serial: '', label: 'ST-Link V2' },
                    { adapter: 'jlink', serial: '12345678', label: 'J-Link EDU' }
                ] };
            }
            this.onmessage({ data: JSON.stringify(reply) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const viewport = new EventTarget();
    viewport.matches = false;
    const f = bootArrayApplication({ version: 3, global: { connType: 'probe', probeSettings: {
        probeMode: 'snapshot', probeSnapshotAddress: '0x20000000', probeLayoutId: 11
    } }, widgets: [] }, {
        location: new URL('http://127.0.0.1:7820/'), WebSocket: Socket,
        matchMedia: query => query.includes('min-width') ? viewport : { matches: false },
        sessionStorage: new Map([['serialplot_python_v3_session', JSON.stringify(saved)]]),
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: saved.instance }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    f.selectConnection();
    await f.tick(10);
    const panel = f.get('probe-parameters');
    const communication = f.get('engine-communication'), parsing = f.get('engine-parsing');
    assert.ok(communication.querySelector('.engine-pane-body').contains(panel));
    for (const id of ['probe-adapter', 'probe-target', 'probe-serial', 'probe-speed'])
        assert.ok(f.get(id).closest('.input-group').parentNode === panel, id + ' uses a full row');
    assert.ok(panel.contains(f.get('probe-refresh')));
    for (const id of ['probe-rate', 'probe-elf-path', 'probe-elf-browse', 'probe-elf-import', 'probe-elf-status',
        'probe-variable-toggle', 'probe-target-channel-toggle', 'probe-add-variable', 'probe-manual-address', 'probe-channels',
        'probe-identity', 'probe-status'])
        assert.ok(parsing.querySelector('.engine-pane-body').contains(f.get(id)), id + ' belongs in frame parsing');
    assert.ok(f.get('probe-elf-path').closest('.input-group').contains(f.get('probe-identity')));
    assert.equal(f.get('probe-elf-path').getAttribute('aria-describedby'), 'probe-identity');
    assert.match(f.get('probe-identity').textContent, /包含 DWARF 调试信息/);
    assert.equal(parsing.hidden, true);
    const choices = id => f.get(id + '-options').querySelectorAll('input').filter(input => input.type === 'radio');
    const readChoices = id => {
        f.click(id + '-toggle');
        const values = choices(id).map(input => input.value);
        f.click(id + '-toggle');
        return values;
    };
    const choose = (id, query, value) => {
        f.click(id + '-toggle');
        const input = f.get(id + '-search');
        input.value = query;
        input.dispatchEvent({ type: 'input' });
        assert.deepEqual(choices(id).map(input => input.value).filter(Boolean), [value]);
        choices(id).find(input => input.value === value).click();
        assert.equal(f.get(id + '-options').hidden, true);
    };
    assert.deepEqual(readChoices('probe-target'), ['', 'stm32f4x', 'stm32h7x']);
    assert.deepEqual(readChoices('probe-serial'), ['', 'ABC123']);
    assert.match(f.get('probe-serial-status').textContent, /ST-Link V2.*未读到可选序列号/);
    choose('probe-serial', 'aC3', 'ABC123');
    assert.equal(f.app.getConfig().global.probeSettings.probeSerial, 'ABC123');
    assert.equal(detections, 1);
    f.change('probe-adapter', 'jlink');
    assert.deepEqual(readChoices('probe-serial'), ['', '12345678']);
    assert.equal(f.get('probe-serial-status').hidden, true);
    assert.equal(detections, 1);
    choose('probe-target', 'h7X', 'stm32h7x');
    choose('probe-serial', '12345678', '12345678');
    assert.equal(f.app.getConfig().global.probeSettings.probeTarget, 'stm32h7x');
    assert.equal(f.app.getConfig().global.probeSettings.probeSerial, '12345678');
    choose('probe-target', 'custom.cfg', 'custom.cfg');
    assert.equal(f.get('probe-target-toggle').textContent, 'custom.cfg');
    assert.equal(f.app.getConfig().global.probeSettings.probeTarget, 'custom.cfg');
    f.click('probe-refresh');
    await f.tick(10);
    assert.equal(detections, 2);
    const detection = [...panel.querySelectorAll('p[role="status"]')].find(node => node.textContent.includes('J-Link EDU'));
    assert.ok(detection);
    f.change('probe-speed', '0');
    assert.match(detection.textContent, /SWD/);
    f.change('probe-speed', '4200');
    assert.equal(f.app.getConfig().global.probeSettings.probeSpeed, 4200);
    f.click('engine-tab-0');
    assert.equal(parsing.hidden, false);
    assert.equal(communication.hidden, true);
    assert.equal(f.get('engine-byte-parsing').hidden, true);
    f.change('probe-rate', '275');
    assert.equal(f.app.getConfig().global.probeSettings.probeRate, 275);
    assert.equal(f.get('probe-rate-wrap').hidden, false);
    assert.equal(f.get('probe-direct-fields').hidden, false);
    for (const id of ['probe-mode', 'probe-snapshot-fields', 'probe-snapshot-address', 'probe-layout-id'])
        assert.equal(f.get(id), null, id + ' is absent even for an imported snapshot configuration');
    for (const key of ['probeMode', 'probeSnapshotAddress', 'probeLayoutId'])
        assert.equal(Object.hasOwn(f.app.getConfig().global.probeSettings, key), false, key);
    const elf = f.get('probe-elf');
    elf.dispatchEvent({ type: 'cancel', bubbles: true });
    assert.equal(f.get('serial-config-dialog').open, true);
    assert.equal(parsing.hidden, false);
    elf.files = [new Blob([Uint8Array.of(1)])];
    elf.dispatchEvent({ type: 'change' });
    await f.tick(10);
    f.click('probe-variable-toggle');
    const variableSearch = f.get('probe-search');
    variableSearch.value = 'motorratio';
    variableSearch.dispatchEvent({ type: 'input' });
    await f.tick(150);
    assert.deepEqual(choices('probe-variable').map(input => input.value), ['same-case', 'different-case']);
    assert.equal(pages.filter(page => page.query === 'motorratio').length, 2);
    f.click('probe-variable-toggle');
    const filePath = 'C:\\firmware\\control project.elf';
    f.get('probe-elf-path').value = '"' + filePath + '"';
    f.click('probe-elf-import');
    await f.tick(10);
    assert.deepEqual(paths, [filePath]);
    assert.equal(f.app.getConfig().global.probeSettings.probeElfPath, filePath);
    f.click('probe-variable-toggle');
    variableSearch.value = 'CONTROL';
    variableSearch.dispatchEvent({ type: 'input' });
    await f.tick(150);
    const folders = f.get('probe-variable-options');
    const controlFolder = folders.querySelector('[data-choice-folder="control"]');
    assert.ok(controlFolder, 'aggregate has a browsable folder at the root');
    assert.ok(!choices('probe-variable').some(input => input.value === 'member-x'));
    controlFolder.click();
    await f.tick(10);
    assert.match(folders.querySelector('[data-choice-directory]').textContent, /control/);
    assert.ok(choices('probe-variable').some(input => input.parentElement.textContent.includes('x ·')));
    assert.equal(variableSearch.value, '');
    variableSearch.value = 'X';
    variableSearch.dispatchEvent({ type: 'input' });
    await f.tick(150);
    const directory = folders.querySelector('[data-choice-directory]');
    assert.equal(directory.hidden, false);
    assert.deepEqual(pages.at(-1), { path: [3], query: 'X' });
    assert.deepEqual(choices('probe-variable').map(input => input.value), ['member-x']);
    directory.querySelector('button').click();
    await f.tick(10);
    assert.equal(variableSearch.value, '');
    assert.deepEqual(pages.at(-1), { path: [], query: '' });
    assert.ok(!choices('probe-variable').some(input => input.value === 'member-x'));
    folders.querySelector('[data-choice-folder="control"]').click();
    await f.tick(10);
    const group = choices('probe-variable').find(input => input.parentElement.textContent.includes('整个对象'));
    assert.ok(group);
    group.click();
    assert.deepEqual(readChoices('probe-target-channel'), ['']);
    f.click('probe-add-variable');
    await f.tick(10);
    assert.deepEqual([...f.app.getConfig().global.probeSettings.probeVariables].map(item => item.name),
        ['control.x', 'control.y']);
    assert.deepEqual(Array.from(f.app.engineView.channels.channels, channel => channel.name), ['control_x', 'control_y']);
    assert.deepEqual(readChoices('probe-target-channel'), ['', '0', '1']);
    f.change('probe-variable-source', 'address');
    f.change('probe-manual-name', 'known');
    f.change('probe-manual-address', '0x20000110');
    f.click('probe-add-variable');
    assert.deepEqual([...f.app.getConfig().global.probeSettings.probeVariables].map(item => item.name),
        ['control.x', 'control.y', 'known']);
    assert.equal(f.app.engineView.channels.channels[2].name, 'known');
    choose('probe-target-channel', 'known', '2');
    f.change('probe-manual-name', 'replacement');
    f.change('probe-manual-address', '0x20000114');
    f.click('probe-add-variable');
    assert.deepEqual([...f.app.getConfig().global.probeSettings.probeVariables].map(item => item.name),
        ['control.x', 'control.y', 'replacement']);
    assert.equal(f.app.engineView.channels.channels[2].name, 'known');

    const settings = f.get('probe-acquisition');
    f.click('serial-source-add');
    f.selectConnection('serial-2', 'engine-parsing');
    assert.equal(panel.hidden, true);
    assert.equal(settings.hidden, true);
    assert.equal(f.get('engine-byte-parsing').hidden, false);
    f.selectConnection('primary', 'engine-parsing');
    assert.equal(panel.hidden, false);
    assert.equal(settings.hidden, false);
    assert.equal(Number(f.get('probe-rate').value), 275);
    assert.equal(f.get('probe-channels').children.length, 3);

    viewport.matches = true;
    viewport.dispatchEvent(new Event('change'));
    assert.equal(communication.hidden, false);
    assert.equal(parsing.hidden, false);
    assert.equal(f.get('engine-channels').hidden, false);
    assert.equal(f.get('engine-channels').getAttribute('role'), 'region');
    f.get('probe-rate').focus();
    viewport.matches = false;
    viewport.dispatchEvent(new Event('change'));
    assert.equal(communication.hidden, true);
    assert.equal(parsing.hidden, false);
    assert.equal(f.document.activeElement, f.get('probe-rate'));
    assert.equal(f.get('engine-channels').hidden, true);
    f.click('serial-primary-nav-connect');
    await f.tick(10);
    assert.equal(f.get('serial-primary-nav-connect').textContent, '断开');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].probeRate, 275);
    assert.deepEqual(opened[0].probeVariables.map(variable => variable.name), ['control.x', 'control.y', 'replacement']);
    for (const key of ['probeMode', 'probeSnapshotAddress', 'probeLayoutId'])
        assert.equal(Object.hasOwn(opened[0], key), false, key);
    for (const id of ['probe-adapter', 'probe-refresh', 'probe-rate', 'probe-elf-browse', 'probe-elf-import',
        'probe-variable-toggle', 'probe-variable-source', 'probe-target-channel-toggle', 'probe-add-variable'])
        assert.equal(f.get(id).disabled, true, id + ' stays locked during a connection');
    assert.equal(f.get('probe-channels').querySelector('button').disabled, true);
    f.change('probe-rate', '400');
    assert.equal(f.app.getConfig().global.probeSettings.probeRate, 275);
});

test('saved snapshot sources keep direct variables and bindings and ignore obsolete snapshot fields', () => {
    const { validateWorkspaceConfig, probeChannelCount } = require('../widgetConfig');
    const settings = { probeMode: 'snapshot', probeLayoutId: 'obsolete', probeSnapshotAddress: 'obsolete',
        probeBatchSize: 16, probeRate: 250, probeVariables: [{ id: 'speed', name: '速度', type: 'float32', address: 0x20000010 }] };
    const config = validateWorkspaceConfig({ version: 3, global: { connType: 'probe', probeSettings: settings },
        serialSources: { nextNumber: 3, entries: [{ id: 'serial-2', mode: 'probe', name: 'ST-Link', ...settings }] },
        widgets: [{ id: 'wave-1', type: 'wave', title: 'Probe', settings: { connectionSource: 'serial-2' } }] });
    const secondary = config.serialSources.entries[0];
    assert.equal(config.widgets[0].settings.connectionSource, 'serial-2');
    assert.equal(probeChannelCount(secondary), 1);
    for (const actual of [config.global.probeSettings, secondary]) {
        assert.deepEqual(actual.probeVariables, settings.probeVariables);
        assert.equal(actual.probeRate, 250);
        for (const key of ['probeMode', 'probeSnapshotAddress', 'probeLayoutId', 'probeBatchSize'])
            assert.equal(Object.hasOwn(actual, key), false, key);
    }
    const dormant = validateWorkspaceConfig({ version: 3, global: { connType: 'serial', probeSettings: settings }, widgets: [] });
    assert.deepEqual(dormant.global.probeSettings.probeVariables, settings.probeVariables);
    assert.equal(Object.hasOwn(dormant.global.probeSettings, 'probeMode'), false);
});

test('probe byte widgets use one backend statistics snapshot in every display mode', async t => {
    const saved = { session: 'probe-stats-session', instance: 'probe-stats-instance' };
    let calls = 0, observedAt = 0, receivedBytes = 0, frames = 0, active = true, revision = 1, failed = false;
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd } = JSON.parse(data);
            const reply = { id, ok: true };
            if (cmd === 'pair') Object.assign(reply, saved, { sources: [
                { id: 'serial-2', state: 'connected', stream: 'probe-stream', visible: true,
                    info: { kind: 'probe', channels: 1, sampleRate: 1000 } }
            ] });
            if (cmd === 'probe-stats') {
                calls++;
                if (failed) Object.assign(reply, { ok: false, error: '暂时无法获取探针统计' });
                else Object.assign(reply, { observedAt, sources: { 'serial-2': { receivedBytes, frames, active, revision } } });
            }
            this.onmessage({ data: JSON.stringify(reply) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const f = bootArrayApplication({ version: 3, global: { connType: 'serial' }, widgets: [],
        serialSources: { nextNumber: 3, entries: [{ id: 'serial-2', name: 'ST-Link', mode: 'probe' }] } }, {
        location: new URL('http://127.0.0.1:7820/'), WebSocket: Socket,
        sessionStorage: new Map([['serialplot_python_v3_session', JSON.stringify(saved)]]),
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: saved.instance }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    const widgets = ['hex', 'text', 'engine'].map(captureMode =>
        f.app.widgets.create({ type: 'byte', settings: { connectionSource: 'serial-2', captureMode } }));
    const serialWidget = f.app.widgets.create({ type: 'byte', settings: { connectionSource: 'primary', captureMode: 'hex' } });
    receivedBytes = 4096;
    frames = 40;
    await f.tick(1000);
    const firstCalls = calls;
    assert.equal(firstCalls, 1);
    observedAt = 1000;
    receivedBytes = 12288;
    frames = 108;
    await f.tick(1000);
    assert.equal(calls, firstCalls + 1);
    for (const widget of widgets) {
        assert.equal(widget.refs['stat-rx-value'].textContent, '8.0 KB/s (12.0 KB)');
        assert.equal(widget.refs['stat-tx-value'].textContent, '不适用');
        assert.equal(widget.refs['stat-fps-value'].textContent, '68 f/s');
    }
    assert.equal(serialWidget.refs['stat-tx-value'].textContent, '0 B/s (0 B)');
    assert.equal(serialWidget.refs['stat-rx-label'].textContent, 'RX:');
    active = false;
    observedAt = 2000;
    await f.tick(1000);
    assert.equal(widgets[0].refs['stat-rx-value'].textContent, '0 B/s (12.0 KB)');
    assert.equal(widgets[0].refs['stat-fps-value'].textContent, '0 f/s');
    revision++;
    observedAt = 3000;
    receivedBytes = 24;
    frames = 1;
    active = true;
    await f.tick(1000);
    assert.equal(widgets[1].refs['stat-rx-value'].textContent, '0 B/s (24 B)');
    assert.equal(widgets[1].refs['stat-fps-value'].textContent, '0 f/s');
    failed = true;
    await f.tick(1000);
    assert.equal(widgets[2].refs['stat-rx-value'].textContent, '— (24 B)');
    assert.equal(widgets[2].refs['stat-fps-value'].textContent, '—');
});

test('opening the file prompts for login and can continue directly to the Web trial', async t => {
    const f = bootArrayApplication();
    t.after(() => f.app.dispose());
    await f.tick(10);
    const dialog = f.get('backend-login-dialog');
    assert.equal(dialog.open, true);
    assert.equal(f.get('backend-login-address-group').hidden, false);
    assert.equal(f.get('backend-login-code-group').hidden, true);
    assert.match(dialog.textContent, /无需登录.*串口.*麦克风.*TCP.*UDP.*音频/);
    assert.equal(f.get('backend-login-cancel').textContent, '继续使用 Web 试用版');
    f.click('backend-login-cancel');
    await f.tick(10);
    assert.equal(dialog.open, false);
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
});

test('a restarted backend on the same address prompts for login again', async t => {
    const sessionStorage = new Map([['serialplot_python_v3_session', JSON.stringify({
        session: 'old-session-token', instance: 'old-backend-instance'
    })]]);
    const f = bootArrayApplication(null, {
        location: new URL('http://127.0.0.1:7820/'), sessionStorage,
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: 'new-backend-instance' }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(f.get('backend-login-dialog').open, true);
    assert.equal(f.get('backend-login-code-group').hidden, false);
    assert.equal(sessionStorage.has('serialplot_python_v3_session'), false);
});

test('reloading with a valid session resumes the backend without opening the login dialog', async t => {
    const saved = { session: 'valid-session-token', instance: 'valid-backend-instance' };
    const sessionStorage = new Map([['serialplot_python_v3_session', JSON.stringify(saved)]]);
    let resumed;
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd, resume } = JSON.parse(data);
            assert.equal(cmd, 'pair');
            resumed = resume;
            this.onmessage({ data: JSON.stringify({ id, ok: true, ...saved }) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const f = bootArrayApplication(null, {
        location: new URL('http://127.0.0.1:7820/'), sessionStorage, WebSocket: Socket,
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: saved.instance }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(resumed, saved.session);
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    assert.equal(Boolean(f.get('backend-login-dialog').open), false);
});

for (const navigationType of ['reload', 'navigate', undefined]) {
    test(`a new document (${navigationType ?? 'no navigation timing'}) clears capture once, before attaching sources`,
        t => checkStartupCaptureClear(t, navigationType));
}

async function checkStartupCaptureClear(t, navigationType) {
    const saved = { session: 'valid-session-token', instance: 'valid-backend-instance' };
    const commands = [];
    let acknowledgeClear;
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd, cursors, resume, reason } = JSON.parse(data);
            commands.push(cmd);
            const reply = extra => this.onmessage({ data: JSON.stringify({ id, ok: true, ...extra }) });
            if (cmd === 'pair') {
                assert.equal(resume, saved.session);
                reply({ ...saved, captureReplay: { pending: true, ...(navigationType && { retention: true }), feed: true },
                    sources: [{ id: 'primary', stream: 'serial', state: 'connected', visible: true, arrayFormat: null }] });
            } else if (cmd === 'capture-clear') {
                assert.equal(reason, 'reload');
                acknowledgeClear = () => reply({});
            } else if (cmd === 'capture-replay') {
                const cursor = cursors.serial;
                const header = { id, ok: true, lengths: [], gaps: [], floors: { serial: 42 }, heads: { serial: 41 },
                    cursors: { serial: 41 }, states: { serial: 'connected' }, live: true };
                if (cursor < 41) header.cleared = { serial: 41 };
                this.onmessage({ data: encodeV3Packet(header, new Uint8Array(0)) });
            } else if (cmd !== 'capture-next') reply({});
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const savedView = { displayCount: 100, autoFollow: false, startFraction: 0.5, yZoom: null };
    const f = bootArrayApplication({ version: 3, global: {}, dataEngine: { mode: 'Data_Array' }, widgets: [
        { id: 'wave-1', type: 'wave', title: 'Saved wave', settings: { viewport: { time: savedView, frequency: savedView } } }
    ] }, {
        navigationType, location: new URL('http://127.0.0.1:7820/'), WebSocket: Socket,
        sessionStorage: new Map([['serialplot_python_v3_session', JSON.stringify(saved)]]),
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: saved.instance }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.deepEqual(commands, ['pair', 'capture-clear']);
    assert.equal(f.app.python.state, 'offline');
    f.app.service.receive(Uint8Array.of(99), { timestamp: Date.now() - 1000 });
    assert.equal(f.app.service.history.endByte, 1);
    acknowledgeClear();
    await f.tick(10);
    const { python, service } = f.app;
    assert.equal(python.state, 'bound');
    assert.equal(python.sources.get('primary').lastCursor, 41);
    assert.equal(service.history.endByte, 0);
    const widget = f.app.widgets.widgets.get('wave-1');
    assert.equal(widget.pendingViewport, null);
    assert.equal(widget.view.vp.time.autoFollow, true);
    service.receive(Uint8Array.of(7), { timestamp: Date.now() });
    python.socket.close();
    await python.bind(f.context.location.origin);
    assert.equal(commands.filter(cmd => cmd === 'capture-clear').length, 1);
    assert.equal(commands.filter(cmd => cmd === 'capture-replay').length, 2);
    assert.equal(service.history.endByte, 1);
}

test('V3 title login switches all connections to Python and consolidates the saved Bridge serial mode', async t => {
    let socket, releaseRequests = 0;
    let captureClears = 0, acknowledgeClear;
    class Socket {
        constructor() { socket = this; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { cmd, id } = JSON.parse(data);
            let reply = { id, ok: true };
            if (cmd === 'pair') reply = { ...reply, session: 'test', instance: 'local', captureReplay: { pending: false, retention: true } };
            if (cmd === 'capture-clear') {
                captureClears++;
                acknowledgeClear = () => this.onmessage({ data: JSON.stringify(reply) });
                return;
            }
            if (cmd === 'list') reply.devices = [];
            if (cmd === 'open') reply.stream = 'bytes';
            assert.notEqual(cmd, 'release', 'Logout bypasses the streaming connection');
            this.onmessage({ data: JSON.stringify(reply) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const f = bootArrayApplication({ version: 3, global: { connType: 'bridge-serial' }, widgets: [],
        serialSources: { nextNumber: 4, bridgeBindings: [{ id: 'primary', path: 'COM3', identity: '0'.repeat(64) },
            { id: 'serial-3', path: 'COM518', identity: '0'.repeat(64) }],
            entries: [{ id: 'serial-2', name: '网络', mode: 'tcp-client', host: '127.0.0.1', port: '7000' },
                { id: 'serial-3', name: '附加串口', mode: 'serial' }] } },
    { location: new URL('http://127.0.0.1:40001/?engine=legacy'), WebSocket: Socket,
        fetch: async url => {
            if (String(url).endsWith('/api/v3/release')) {
                releaseRequests++;
                socket.close();
                return { ok: true, status: 204 };
            }
            return { ok: true, async json() { return { protocol: 3, instance: 'local' }; } };
        } });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(f.get('backend-session-action').textContent, '登录');
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
    assert.equal(f.get('backend-login-dialog').open, true);
    assert.equal(f.get('backend-login-code-group').hidden, false);
    assert.equal(f.get('backend-login-address-group').hidden, true);
    f.click('backend-login-cancel');
    f.selectConnection();
    const modes = f.get('conn-type');
    assert.equal(modes.value, 'serial');
    assert.deepEqual(modes.options.map(option => option.value), ['serial', 'tcp-client', 'tcp-server', 'udp', 'microphone', 'probe']);
    assert.equal(modes.options.find(option => option.value === 'tcp-client').disabled, true);
    assert.equal(modes.options.find(option => option.value === 'probe').disabled, true);
    const audioOutput = f.get('audio-kind').options.find(option => option.value === 'output');
    assert.equal(audioOutput.disabled, true);
    assert.equal(f.app.getConfig().global.pythonSerialPath, 'COM3');
    assert.equal(f.app.getConfig().serialSources.bridgeBindings, undefined);
    assert.equal(f.app.serialSources.get('serial-3').settings.pythonSerialPath, 'COM518');
    assert.equal(f.get('serial-2-connect').disabled, true);
    assert.equal(typeof f.app.serialSources.get('serial-2').adapter.connect, 'undefined');
    assert.equal(f.get('send-connection-source').options.find(option => option.value === 'serial-2').disabled, true);
    f.change('conn-type', 'tcp-client');
    assert.equal(modes.value, 'serial');
    f.click('serial-manager-close');
    f.click('backend-session-action');
    assert.equal(f.get('backend-login-dialog').open, true);
    f.get('python-access-code').value = '123';
    f.get('backend-login-form').dispatchEvent({ type: 'submit' });
    await f.tick(10);
    assert.equal(f.get('backend-session-action').textContent, '退出');
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    assert.equal(f.get('backend-login-dialog').open, false);
    assert.ok(f.app.serialSources.get('serial-2').adapter instanceof f.S.PythonSource);
    assert.equal(modes.options.find(option => option.value === 'probe').disabled, false);
    assert.equal(audioOutput.disabled, false);
    assert.equal(f.get('send-connection-source').options.find(option => option.value === 'serial-2').disabled, false);
    f.applyCommunicationSettings();
    assert.equal(captureClears, 1);
    assert.match(f.get('workspace-channel-status').textContent, /正在清空/);
    acknowledgeClear();
    await f.tick(10);
    assert.match(f.get('workspace-channel-status').textContent, /已清空采集缓冲/);
    f.click('btn-connect');
    await f.tick(10);
    assert.equal(f.app.serialSources.get('serial-2').connected, true);
    const oldSocket = socket;
    oldSocket.close();
    assert.equal(f.get('backend-session-status').textContent, '后端已掉线');
    await f.app.python.bind('http://127.0.0.1:40001');
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    f.app.service.onError(Object.assign(new Error('Session detached'), { code: 'analysis-session-inactive' }));
    assert.equal(f.get('format-apply-status').hidden, true);
    let confirmations = 0;
    f.window.confirm = () => { confirmations++; return true; };
    f.click('backend-session-action');
    await f.tick(10);
    assert.equal(releaseRequests, 1);
    assert.equal(confirmations, 1);
    assert.equal(f.app.serialSources.get('serial-2').connected, false);
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
    assert.equal(f.get('backend-login-dialog').open, false);
    assert.equal(f.get('serial-2-connect').disabled, true);
    assert.equal(audioOutput.disabled, true);
});
