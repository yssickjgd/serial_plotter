const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApplication } = require('./helpers/widgetAppHarness');
async function applyEngine(f) { const ready = f.app.engineView.apply(); await f.settle(); await ready; }
const pageTab = (f, id) => f.get('workspace-tab-' + id);
const pageAction = (f, action, id = f.app.getConfig().activePageId ?? 'page-1') =>
    pageTab(f, id).parentElement.parentElement.querySelector('[data-page-action="' + action + '"]');

test('workspace pages require confirmation to copy, close or reset, and restore on reload', async t => {
    const initial = require('../widgetConfig').migrateWorkspaceConfig({});
    initial.workspace.rects = {
        'wave-1': { x: 80, y: 60, width: 640, height: 300 },
        'byte-1': { x: 800, y: 60, width: 640, height: 300 }
    };
    const f = boot(t, initial);
    const names = () => f.get('workspace-page-tabs').querySelectorAll('[data-page-id]').map(tab => tab.textContent);
    const activePage = () => f.app.getConfig().pages.find(page => page.id === f.app.getConfig().activePageId);
    const confirm = f.get('widget-delete-confirm');
    const capture = f.app.service;
    pageTab(f, 'page-1').dispatchEvent({ type: 'dblclick' });
    const name = f.get('workspace-page-name');
    name.value = '串口波形';
    name.dispatchEvent({ type: 'keydown', key: 'Enter' });
    pageAction(f, 'copy').click();
    assert.equal(confirm.textContent, '确认复制');
    assert.equal(confirm.classList.contains('btn-primary'), true);
    assert.match(f.get('widget-delete-message').textContent, /串口波形/);
    assert.deepEqual(names(), ['串口波形']);
    f.get('widget-delete-dialog').dispatchEvent({ type: 'cancel' });
    assert.deepEqual(names(), ['串口波形']);
    pageAction(f, 'copy').click();
    confirm.click();
    assert.deepEqual(names(), ['串口波形', '串口波形 副本']);
    const copied = activePage();
    assert.notEqual(copied.widgets[0].id, 'wave-1');
    assert.deepEqual(JSON.parse(JSON.stringify(copied.workspace.rects[copied.widgets[0].id])), initial.workspace.rects['wave-1']);
    assert.equal(f.app.service, capture);
    f.click('workspace-reset');
    assert.equal(confirm.textContent, '确认恢复');
    assert.match(f.get('widget-delete-message').textContent, /串口波形 副本/);
    f.click('widget-delete-cancel');
    assert.equal(activePage().workspace.rects[copied.widgets[0].id].x, 80);
    f.click('workspace-reset');
    f.click('widget-delete-confirm');
    assert.equal(activePage().workspace.rects[copied.widgets[0].id].x, 0);
    assert.equal(f.app.getConfig().pages[0].workspace.rects['wave-1'].x, 80);
    pageAction(f, 'close').click();
    assert.equal(confirm.textContent, '确认关闭');
    f.click('widget-delete-cancel');
    assert.equal(names().length, 2);
    await f.app.flushConfig();
    const saved = JSON.parse(f.storage.get('serialplot_v3_config'));
    const restored = boot(t, saved);
    assert.equal(restored.app.getConfig().activePageId, copied.id);
    assert.equal(restored.app.widgets.widgets.get(copied.widgets[0].id).title, copied.widgets[0].title);
    pageAction(restored, 'close').click();
    restored.click('widget-delete-confirm');
    assert.equal(restored.app.widgets.widgets.has('wave-1'), true);
    pageAction(restored, 'close').click();
    restored.click('widget-delete-confirm');
    assert.equal(restored.app.widgets.widgets.size, 0);
    assert.equal(restored.app.getConfig().pages.length, 1);
});

test('switching pages keeps the shared raw parser, export choice and subsequent captured bytes', async t => {
    const f = boot(t);
    const { service, widgets } = f.app;
    service.rebuildHistory = false;
    const monitor = widgets.create({ type: 'byte', settings: { captureMode: 'hex', hexBoundary: 'idle-basic' } });
    const record = monitor.source;
    await record.ready;
    const firstEnd = service.history.endByte;
    service.receive(Uint8Array.of(0x31, 0x32));
    assert.equal(service.history.endByte, firstEnd + 2);
    const target = f.get('export-source');
    target.value = monitor.id;
    target.dispatchEvent({ type: 'change' });
    f.click('workspace-page-add');
    assert.equal(widgets.widgets.size, 0);
    assert.equal(target.value, monitor.id);
    assert.ok(service.sources.has(record));
    service.receive(Uint8Array.of(0x33, 0x34));
    assert.equal(service.history.endByte, firstEnd + 4);
    f.get('workspace-page-tabs').querySelector('[data-page-id="page-1"]').click();
    assert.equal(widgets.widgets.get(monitor.id).source, record);
    assert.equal(record.refs, 1);
    pageAction(f, 'close').click();
    f.click('widget-delete-confirm');
    assert.equal(service.sources.has(record), false);
    assert.equal(service.history.endByte, firstEnd + 4);
});

test('compact tabs target their own pages and append new pages next to the add icon', t => {
    const config = require('../widgetConfig').migrateWorkspaceConfig({});
    Object.assign(config.widgets.find(widget => widget.id === 'byte-1').settings, { captureMode: 'hex', hexBoundary: 'idle-basic' });
    const f = boot(t, config), rawSource = f.app.widgets.widgets.get('byte-1').source;
    const tabs = f.get('workspace-page-tabs'), add = f.get('workspace-page-add');
    assert.equal(tabs.parentElement.children[1], add);
    const chooser = f.get('workspace-page-jump-wrap');
    assert.equal(tabs.parentElement.children[2], chooser);
    tabs.parentElement.clientWidth = 280;
    Object.defineProperty(add, 'offsetWidth', { value: 36 });
    tabs.clientWidth = 200;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(chooser.hidden, true);
    tabs.clientWidth = 360;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(chooser.hidden, false);
    add.click();
    const active = f.app.getConfig().activePageId;
    assert.equal(active, 'page-2');
    assert.equal(f.app.widgets.widgets.size, 0);
    assert.deepEqual(pageTab(f, 'page-1').parentElement.parentElement.children.slice(1).map(button => button.dataset.pageAction),
        ['copy', 'close']);
    pageAction(f, 'copy', 'page-1').click();
    assert.equal(f.app.getConfig().activePageId, 'page-2');
    f.click('widget-delete-confirm');
    let cfg = f.app.getConfig();
    assert.deepEqual(Array.from(cfg.pages, page => page.id), ['page-1', 'page-3', 'page-2']);
    assert.equal(cfg.activePageId, 'page-3');
    assert.equal(f.app.widgets.widgets.size, 2);
    assert.equal([...f.app.widgets.widgets.values()].find(widget => widget.type === 'byte').source, rawSource);
    pageAction(f, 'close', 'page-1').click();
    assert.match(f.get('widget-delete-message').textContent, /页面 1.*2 个控件/);
    f.click('widget-delete-confirm');
    cfg = f.app.getConfig();
    assert.deepEqual(Array.from(cfg.pages, page => page.id), ['page-3', 'page-2']);
    assert.equal(rawSource.refs, 1);
    assert.equal(cfg.activePageId, 'page-3');
    add.click();
    assert.deepEqual(Array.from(f.app.getConfig().pages, page => page.id), ['page-3', 'page-2', 'page-4']);
});

test('dragging workspace tabs reorders and saves pages without remounting the active widgets', async t => {
    const f = boot(t);
    f.click('workspace-page-add');
    f.click('workspace-page-add');
    pageTab(f, 'page-1').click();
    const widget = f.app.widgets.widgets.get('wave-1');
    const tabs = f.get('workspace-page-tabs');
    const group = id => f.get('workspace-page-entry-' + id);
    const order = () => Array.from(f.app.getConfig().pages, page => page.id);
    const dataTransfer = { setData() {} };
    const drag = (type, target, clientX = 0, relatedTarget = null) =>
        target.dispatchEvent({ type, target, bubbles: true, dataTransfer, clientX, relatedTarget });
    group('page-1').getBoundingClientRect = () => ({ left: 10, right: 120 });
    const last = pageTab(f, 'page-3');

    assert.equal(last.getAttribute('draggable'), 'true');
    drag('dragstart', last);
    drag('dragover', pageTab(f, 'page-1'), 30);
    assert.equal(group('page-1').classList.contains('is-reorder-before'), true);
    drag('dragleave', pageTab(f, 'page-1'), 30, f.get('workspace-viewport'));
    assert.equal(group('page-1').classList.contains('is-reorder-before'), false);
    drag('dragend', last);
    assert.deepEqual(order(), ['page-1', 'page-2', 'page-3']);

    drag('dragstart', last);
    drag('drop', pageTab(f, 'page-1'), 30);
    assert.deepEqual(order(), ['page-3', 'page-1', 'page-2']);
    drag('dragstart', pageTab(f, 'page-1'));
    drag('dragover', f.get('workspace-page-add'));
    assert.equal(group('page-2').classList.contains('is-reorder-after'), true);
    drag('drop', f.get('workspace-page-add'));
    assert.equal(group('page-2').classList.contains('is-reorder-after'), false);
    assert.deepEqual(order(), ['page-3', 'page-2', 'page-1']);
    assert.deepEqual(Array.from(tabs.children, entry => entry.dataset.workspacePage), order());
    assert.equal(f.app.getConfig().activePageId, 'page-1');
    assert.equal(f.app.widgets.widgets.get('wave-1'), widget);

    await f.app.flushConfig();
    const restored = boot(t, JSON.parse(f.storage.get('serialplot_v3_config')));
    assert.deepEqual(Array.from(restored.app.getConfig().pages, page => page.id), order());
    assert.equal(restored.app.getConfig().activePageId, 'page-1');
});

test('the widget header copies its own widget in place with independent settings and a shared source', async t => {
    const f = boot(t);
    f.click('workspace-page-add');
    const { widgets, workspace } = f.app;
    const original = widgets.create({ type: 'byte', title: '串口记录',
        settings: { captureMode: 'hex', hexBoundary: 'idle-basic' }, rect: { x: 80, y: 60, width: 410, height: 230 } });
    const { id, source } = original;
    const rect = workspace.getRect(id);
    const other = widgets.create({ type: 'wave' });
    assert.equal(widgets.active, other);
    const action = original.handle.querySelector('.widget-copy');
    assert.deepEqual(Array.from(action.parentElement.children, button => button.className), ['widget-copy', 'widget-close']);
    action.click();
    const confirm = f.get('widget-delete-confirm');
    assert.equal(confirm.textContent, '确认复制');
    assert.equal(confirm.classList.contains('btn-primary'), true);
    assert.match(f.get('widget-delete-message').textContent, /串口记录/);
    assert.equal(widgets.widgets.size, 2);
    f.click('widget-delete-cancel');
    assert.equal(widgets.widgets.size, 2);
    assert.equal(source.refs, 1);
    action.click();
    confirm.click();

    const copy = widgets.active;
    assert.notEqual(copy.id, id);
    assert.equal(copy.title, '串口记录 副本');
    assert.equal(copy.type, 'byte');
    assert.equal(copy.source, source);
    assert.equal(source.refs, 2);
    assert.deepEqual(copy.settings, original.settings);
    assert.notEqual(copy.settings.monitorDisplay, original.settings.monitorDisplay);
    assert.deepEqual(workspace.getRect(id), rect);
    const placed = workspace.getRect(copy.id);
    assert.deepEqual([placed.width, placed.height], [rect.width, rect.height]);
    assert.ok(placed.x + placed.width <= rect.x || rect.x + rect.width <= placed.x ||
        placed.y + placed.height <= rect.y || rect.y + rect.height <= placed.y);

    await f.app.flushConfig();
    const restored = boot(t, JSON.parse(f.storage.get('serialplot_v3_config')));
    assert.equal(restored.app.getConfig().activePageId, 'page-2');
    assert.equal(restored.app.widgets.widgets.get(copy.id).title, copy.title);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.app.workspace.getRect(copy.id))), JSON.parse(JSON.stringify(placed)));
    copy.handle.querySelector('.widget-close').click();
    assert.equal(confirm.classList.contains('btn-danger'), true);
    confirm.click();
    assert.equal(widgets.widgets.has(copy.id), false);
    assert.equal(widgets.widgets.get(id).source, source);
    assert.equal(source.refs, 1);
});

test('a title drag must hover for one continuous second before previewing another page, and commits only on drop', async t => {
    const f = boot(t);
    const { workspace, widgets, service } = f.app;
    const widget = widgets.create({ type: 'byte', title: '移动的控件',
        settings: { captureMode: 'hex', hexBoundary: 'idle-basic' }, rect: { x: 80, y: 60, width: 320, height: 200 } });
    const { id, source } = widget;
    const original = () => JSON.parse(JSON.stringify(workspace.getRect(id)));
    const before = original();
    workspace.viewport.getBoundingClientRect = () => ({ left: 0, top: 100, right: 800, bottom: 700 });
    f.click('workspace-page-add');
    pageTab(f, 'page-1').click();
    const over = (target, type = 'pointermove', clientX = 125, clientY = 55) =>
        f.document.dispatchEvent({ type, pointerId: 5, clientX, clientY, target, button: 0 });
    const start = () => widgets.widgets.get(id).handle.dispatchEvent({
        type: 'pointerdown', button: 0, pointerId: 5, clientX: 100, clientY: 168
    });
    const selected = id => pageTab(f, id).getAttribute('aria-selected') === 'true';
    start();
    over(pageTab(f, 'page-2'));
    await f.tick(500);
    over(pageTab(f, 'page-2'), 'pointerup');
    await f.tick(500);
    assert.equal(selected('page-1'), true);
    assert.deepEqual(original(), before);

    start();
    over(pageTab(f, 'page-2'));
    await f.tick(600);
    over(workspace.viewport, 'pointermove', 130, 170);
    over(pageTab(f, 'page-2'));
    await f.tick(999);
    assert.equal(selected('page-1'), true);
    await f.tick(1);
    assert.equal(selected('page-2'), true);
    assert.equal(f.app.getConfig().activePageId, 'page-1');
    assert.equal(f.app.getConfig().pages[0].widgets[0].id, id);
    f.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(selected('page-1'), true);
    assert.deepEqual(original(), before);
    assert.equal(widgets.widgets.get(id).source, source);

    start();
    over(pageTab(f, 'page-2'));
    await f.tick(1000);
    over(workspace.viewport, 'pointermove', 350, 375);
    assert.equal(workspace.surface.querySelectorAll('.workspace-transfer-preview').length, 1);
    over(workspace.viewport, 'pointerup', 350, 375);
    assert.equal(selected('page-2'), true);
    assert.equal(workspace.surface.querySelectorAll('.workspace-transfer-preview').length, 0);
    assert.equal(widgets.widgets.get(id).source, source);
    assert.equal(f.app.service, service);
    const config = f.app.getConfig();
    assert.deepEqual(Array.from(config.pages, page => page.widgets.length), [0, 1]);
    assert.equal(config.pages[1].workspace.rects[id].x, 330);
    await f.app.flushConfig();
    const restored = boot(t, JSON.parse(f.storage.get('serialplot_v3_config')));
    assert.equal(restored.app.getConfig().activePageId, 'page-2');
    assert.equal(restored.app.widgets.widgets.get(id).title, '移动的控件');
});

test('cross-page group moves preserve every widget and use the target page grid', async t => {
    const f = boot(t);
    const { workspace, widgets } = f.app;
    const { id: first } = widgets.create({ type: 'wave', rect: { x: 80, y: 60, width: 320, height: 220 } });
    const { id: second } = widgets.create({ type: 'wave', rect: { x: 480, y: 60, width: 320, height: 220 } });
    f.click('workspace-page-add');
    f.change('workspace-step', '20');
    const { id: existing } = widgets.create({ type: 'wave', rect: { x: 20, y: 20, width: 300, height: 200 } });
    const targetRect = JSON.parse(JSON.stringify(workspace.getRect(existing)));
    pageTab(f, 'page-1').click();
    workspace.viewport.getBoundingClientRect = () => ({ left: 0, top: 100, right: 900, bottom: 700 });
    workspace.selectWidgets([first, second], first);
    widgets.widgets.get(first).handle.dispatchEvent({
        type: 'pointerdown', button: 0, pointerId: 8, clientX: 100, clientY: 168
    });
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 8, clientX: 125, clientY: 55, target: pageTab(f, 'page-2') });
    await f.tick(1000);
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 8, clientX: 345, clientY: 450, target: workspace.viewport });
    assert.equal(workspace.surface.querySelectorAll('.workspace-transfer-preview').length, 2);
    f.document.dispatchEvent({ type: 'pointerup', pointerId: 8, clientX: 345, clientY: 450, target: workspace.viewport });
    const config = f.app.getConfig();
    assert.equal(config.activePageId, 'page-2');
    assert.equal(config.pages[0].widgets.length, 0);
    assert.deepEqual([...widgets.widgets.keys()], [existing, first, second]);
    assert.deepEqual(JSON.parse(JSON.stringify(workspace.getRect(existing))), targetRect);
    assert.equal(workspace.getRect(first).x, 320);
    assert.equal(workspace.getRect(second).x - workspace.getRect(first).x, 400);
});

test('global clear and resume reset inactive sampled viewports but preserve response settings', t => {
    const config = require('../widgetConfig').migrateWorkspaceConfig({});
    const axis = { displayCount: 10, autoFollow: false, startFraction: .25, yZoom: null };
    config.widgets[0].settings.viewport = { time: axis, frequency: axis };
    config.widgets[0].settings.responseViewport = { time: axis, frequency: axis };
    const f = boot(t, config);
    f.click('workspace-page-add');
    const inactiveWave = () => f.app.getConfig().pages[0].widgets[0].settings;
    assert.equal(inactiveWave().viewport.time.autoFollow, false);
    f.click('btn-clear');
    assert.equal(inactiveWave().viewport, null);
    assert.equal(inactiveWave().responseViewport.time.autoFollow, false);
    f.app.applyConfig(config);
    f.click('workspace-page-add');
    f.click('btn-pause');
    assert.equal(inactiveWave().viewport.time.autoFollow, false);
    f.click('btn-pause');
    assert.equal(inactiveWave().viewport, null);
    assert.equal(inactiveWave().responseViewport.time.autoFollow, false);
});

test('panel dimensions and explicit collapse preferences survive save reload and JSON import', async t => {
    const f = boot(t);
    f.get('main-display').clientHeight = 1000;
    f.get('navigation-panel').clientHeight = 70;
    for (const [handleId, panelId, width, dx] of [
        ['h-resizer', 'sidebar', 268, 87], ['right-resizer', 'channel-sidebar', 320, -90]
    ]) {
        f.get(panelId).clientWidth = width;
        f.get(handleId).dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, clientX: 500 });
        f.document.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 500 + dx });
        f.document.dispatchEvent({ type: 'pointerup', pointerId: 7 });
    }
    f.click('workspace-toggle-left');
    f.get('global-send').clientHeight = 200;
    f.get('send-resizer').dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    const expected = { leftWidth: 355, rightWidth: 410, leftOpen: false, rightOpen: true, searchOpen: true, sendOpen: true,
        helpOpen: true, sendHeight: 220, leftSplitRatio: .5, latencyColumnWidths: null };
    assert.deepEqual(JSON.parse(JSON.stringify(f.app.getConfig().uiLayout)), expected);
    await f.tick(200);
    assert.deepEqual(JSON.parse(f.storage.get('serialplot_v3_config')).uiLayout, expected);
    const restored = boot(t, JSON.parse(f.storage.get('serialplot_v3_config')));
    assert.equal(restored.get('sidebar').style['--sidebar-w'], '355px');
    assert.equal(restored.get('channel-sidebar').style['--channel-sidebar-w'], '410px');
    assert.equal(restored.get('app-container').classList.contains('left-collapsed'), true);
    assert.equal(restored.get('workspace-toggle-right').getAttribute('aria-expanded'), 'true');
    restored.get('main-display').clientHeight = 1000;
    restored.get('navigation-panel').clientHeight = 70;
    restored.window.dispatchEvent({ type: 'resize' });
    assert.equal(restored.get('global-send').style.height, '220px');
    f.app.applyConfig({ ...f.app.getConfig(), uiLayout: { ...expected, leftOpen: true, rightOpen: false, sendHeight: 310 } });
    assert.equal(f.get('global-send').style.height, '310px');
    assert.equal(f.get('app-container').classList.contains('left-collapsed'), false);
    assert.equal(f.get('app-container').classList.contains('right-collapsed'), true);
    const before = JSON.stringify(f.app.getConfig());
    assert.throws(() => f.app.applyConfig({ ...f.app.getConfig(), uiLayout: { leftWidth: -1 } }), /界面布局/);
    assert.equal(JSON.stringify(f.app.getConfig()), before);
});

test('workspace toolbar panels toggle independently and restore saved visibility', async t => {
    const f = boot(t);
    const search = f.get('navigation-panel'), sender = f.get('global-send');
    const searchToggle = f.get('workspace-toggle-search'), sendToggle = f.get('workspace-toggle-send');
    const upper = f.get('workspace-send-resizer'), lower = f.get('send-resizer');
    const tools = f.get('workspace-lower-tools');
    assert.deepEqual(Array.from(tools.children, node => node.id), [upper.id, search.id, sender.id]);
    assert.deepEqual(searchToggle?.parentElement.children.map(node => node.textContent.trim()),
        ['搜索框', '发送界面', '延迟诊断']);
    assert.equal(f.get('workspace-toggle-left').parentElement, f.get('workspace-toggle-right').parentElement);
    assert.equal(searchToggle.getAttribute('aria-controls'), search.id);
    assert.equal(sendToggle.getAttribute('aria-controls'), sender.id);
    assert.equal(searchToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(sendToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(upper.hidden, false);
    assert.equal(lower.hidden, false);

    f.click('workspace-toggle-search');
    assert.equal(search.hidden, true);
    assert.equal(searchToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(sender.hidden, false);
    assert.equal(upper.hidden, true);
    assert.equal(lower.hidden, false);

    f.click('workspace-toggle-send');
    assert.equal(sender.hidden, true);
    assert.equal(sendToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(lower.hidden, true);
    await f.tick(200);
    const saved = JSON.parse(f.storage.get('serialplot_v3_config'));
    assert.equal(saved.uiLayout.searchOpen, false);
    assert.equal(saved.uiLayout.sendOpen, false);

    const restored = boot(t, saved);
    assert.equal(restored.get('navigation-panel').hidden, true);
    assert.equal(restored.get('global-send').hidden, true);
    restored.click('workspace-toggle-search');
    assert.equal(restored.get('navigation-panel').hidden, false);
    assert.equal(restored.get('global-send').hidden, true);
    assert.equal(restored.get('workspace-send-resizer').hidden, true);
    assert.equal(restored.get('send-resizer').hidden, true);
    restored.click('workspace-toggle-send');
    assert.equal(restored.get('workspace-send-resizer').hidden, false);
    assert.equal(restored.get('send-resizer').hidden, false);
});

test('workspace separator and sender separator adjust one height without resizing search', t => {
    const f = boot(t);
    const search = f.get('navigation-panel'), sender = f.get('global-send');
    const upper = f.get('workspace-send-resizer'), lower = f.get('send-resizer');
    f.get('main-display').clientHeight = 620;
    f.get('workspace-toolbar').offsetHeight = 28;
    search.clientHeight = 70;
    sender.getBoundingClientRect = () => ({ height: parseFloat(sender.style.height) });
    assert.ok(upper, 'the workspace needs a separator above search');
    upper.clientHeight = 7;
    const press = (handle, key) => handle.dispatchEvent({ type: 'keydown', key });
    const move = clientY => f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY });

    f.window.dispatchEvent({ type: 'resize' });
    upper.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9, clientY: 400 });
    move(320);
    assert.equal(sender.style.height, '280px');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 200);
    move(-1000);
    assert.equal(sender.style.height, '353px', 'reserve space for the workspace with its page bar, search, and upper handle');
    f.document.dispatchEvent({ type: 'pointerup', pointerId: 9 });
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 353);
    assert.equal(search.style.height, undefined);

    press(lower, 'ArrowDown');
    assert.equal(sender.style.height, '333px');
    press(upper, 'Home');
    assert.equal(sender.style.height, '160px');
    press(lower, 'ArrowUp');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 180);

    upper.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9, clientY: 400 });
    move(300);
    f.click('workspace-toggle-search');
    move(200);
    f.document.dispatchEvent({ type: 'pointerup', pointerId: 9 });
    press(upper, 'ArrowUp');
    assert.equal(sender.style.height, '180px', 'hiding search cancels a drag and disables the upper handle');
    press(lower, 'ArrowUp');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 200);
    f.click('workspace-toggle-send');
    press(lower, 'ArrowUp');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 200, 'hiding the sender disables keyboard resize');
    f.click('workspace-toggle-send');
    assert.equal(sender.style.height, '200px');
});

test('sender pointer resize saves only the completed drag and cancellation preserves the saved height', async t => {
    const f = boot(t), sender = f.get('global-send'), handle = f.get('send-resizer');
    f.get('main-display').clientHeight = 1000;
    f.get('navigation-panel').clientHeight = 70;
    sender.clientHeight = 200;
    const dragTo = end => {
        handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9, clientY: 500 });
        f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: 400 });
        f.document.dispatchEvent({ type: end, pointerId: 9 });
    };
    dragTo('pointercancel');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 200);
    dragTo('pointerup');
    assert.equal(f.app.getConfig().uiLayout.sendHeight, 300);
    await f.tick(200);
    assert.equal(JSON.parse(f.storage.get('serialplot_v3_config')).uiLayout.sendHeight, 300);
});

test('the diagnostic separator keeps room for the mode controls and the plot', t => {
    const f = boot(t), panel = f.get('workspace-latency'), handle = f.get('workspace-latency-resizer');
    const area = f.get('monitor-workspace');
    area.clientHeight = 500;
    f.get('workspace-toolbar').offsetHeight = 28;
    handle.offsetHeight = 7;
    panel.getBoundingClientRect = () => ({ height: parseFloat(panel.style.height) });
    assert.equal(handle.hidden, true);
    f.click('workspace-latency-toggle');
    assert.equal(handle.hidden, false);
    assert.equal(f.get('workspace-latency-mode').value, 'observe');
    assert.equal(panel.style.height, '210px');

    const move = clientY => f.document.dispatchEvent({ type: 'pointermove', pointerId: 4, clientY });
    handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 4, clientY: 200 });
    move(0);
    assert.equal(panel.style.height, '116px');
    move(1000);
    assert.equal(panel.style.height, '303px');
    f.document.dispatchEvent({ type: 'pointercancel', pointerId: 4 });
    assert.equal(panel.style.height, '210px');
    handle.dispatchEvent({ type: 'keydown', key: 'Home' });
    assert.equal(handle.getAttribute('aria-valuenow'), '116');
    f.click('workspace-latency-toggle');
    assert.equal(handle.hidden, true);
    f.click('workspace-latency-toggle');
    assert.equal(panel.style.height, '116px');
    handle.dispatchEvent({ type: 'keydown', key: 'End' });
    assert.equal(panel.style.height, '303px');
    area.clientHeight = 180;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(area.style.minHeight, '313px');
    assert.equal(panel.style.height, '116px');
});

test('diagnostic column drags preserve neighboring widths and save only on release', async t => {
    const f = boot(t), panel = f.get('workspace-latency');
    const widths = [104, 176, 84, 92, 92, 104, 84, 64];
    const cols = panel.querySelectorAll('col');
    const headers = panel.querySelectorAll('th');
    const handles = panel.querySelectorAll('.latency-column-resizer');
    assert.equal(headers.length, widths.length);
    assert.equal(handles.length, widths.length);
    headers.forEach((header, index) => { header.clientWidth = widths[index]; });
    f.click('workspace-latency-toggle');

    const start = handle => handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, clientX: 500 });
    const move = x => f.document.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: x });
    const end = () => f.document.dispatchEvent({ type: 'pointerup', pointerId: 7 });
    const stored = () => JSON.parse(JSON.stringify(f.app.getConfig().uiLayout.latencyColumnWidths));
    const colStyles = () => cols.map(col => col.style.width);
    start(handles[1]);
    move(560);
    const adjusted = [104, 236, 84, 92, 92, 104, 84, 64];
    assert.deepEqual(colStyles(), adjusted.map(width => width + 'px'));
    assert.equal(stored(), null);
    f.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.deepEqual(colStyles(), widths.map(() => ''));
    assert.equal(stored(), null);

    start(handles[1]);
    move(560);
    end();
    assert.deepEqual(stored(), adjusted);
    assert.equal(panel.querySelector('[aria-sort]').querySelector('button').dataset.sortKey, 'waitingMs');
    start(handles[3]);
    move(0);
    assert.equal(cols[3].style.width, '48px');
    f.document.dispatchEvent({ type: 'pointercancel', pointerId: 7 });
    assert.deepEqual(colStyles(), adjusted.map(width => width + 'px'));
    handles[7].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    adjusted[7] += 12;

    await f.tick(200);
    const saved = JSON.parse(f.storage.get('serialplot_v3_config'));
    assert.deepEqual(saved.uiLayout.latencyColumnWidths, adjusted);
    const restored = boot(t, saved);
    assert.deepEqual(restored.get('workspace-latency').querySelectorAll('col').map(col => col.style.width),
        adjusted.map(width => width + 'px'));
    f.app.applyConfig({ ...saved, uiLayout: { ...saved.uiLayout, latencyColumnWidths: widths } });
    assert.deepEqual(colStyles(), widths.map(width => width + 'px'));
});

test('all latency columns sort in both directions and put missing measurements last', t => {
    const f = boot(t), panel = f.get('workspace-latency');
    const data = [
        { title: '控件 2', status: 'current', waitingMs: 8, drawDelayMs: null, endToEndMs: 20, effectiveRate: 50, maxWaitMs: 80, promoted: false },
        { title: '控件 10', status: 'paused', waitingMs: 50, drawDelayMs: 100, endToEndMs: 8, effectiveRate: 2, maxWaitMs: 110, promoted: true },
        { title: '控件 1', status: 'paint-queued', waitingMs: 12, drawDelayMs: 8, endToEndMs: 5, effectiveRate: 9, maxWaitMs: 20, promoted: false }
    ];
    f.app.widgets.presentationLatency.summary = () => data.slice();
    const titles = () => f.get('workspace-latency-rows').children.map(row => Number(row.children[0].textContent.split(' ').at(-1)));
    f.click('workspace-latency-toggle');
    assert.deepEqual(titles(), [10, 1, 2]);
    const checks = [
        ['title', [1, 2, 10], [10, 2, 1]],
        ['status', [1, 2, 10], [10, 2, 1]],
        ['waitingMs', [10, 1, 2], [2, 1, 10]],
        ['drawDelayMs', [10, 1, 2], [1, 10, 2]],
        ['endToEndMs', [2, 10, 1], [1, 10, 2]],
        ['effectiveRate', [2, 1, 10], [10, 1, 2]],
        ['maxWaitMs', [10, 2, 1], [1, 2, 10]],
        ['promoted', [10, 2, 1], [2, 1, 10]]
    ];
    for (const [column, first, second] of checks) {
        const button = panel.querySelector(`[data-sort-key="${column}"]`);
        button.click();
        assert.deepEqual(titles(), first, column);
        const direction = button.parentElement.getAttribute('aria-sort');
        assert.equal(panel.querySelectorAll('[aria-sort]').length, 1);
        button.click();
        assert.deepEqual(titles(), second, column);
        assert.notEqual(button.parentElement.getAttribute('aria-sort'), direction);
    }
});

test('temporary compact layout and sender clamping preserve imported layout preferences', t => {
    const f = boot(t);
    const preferred = { leftWidth: 350, rightWidth: 400, leftOpen: true, rightOpen: false, searchOpen: true, sendOpen: true,
        helpOpen: true, sendHeight: 350, leftSplitRatio: .5, latencyColumnWidths: null };
    f.window.innerWidth = 900;
    f.get('main-display').clientHeight = 380;
    f.get('navigation-panel').clientHeight = 70;
    f.app.applyConfig({ ...f.app.getConfig(), uiLayout: preferred });
    assert.equal(f.get('app-container').classList.contains('left-collapsed'), true);
    assert.equal(f.get('global-send').style.height, '160px');
    assert.deepEqual(JSON.parse(JSON.stringify(f.app.getConfig().uiLayout)), preferred);
    f.window.innerWidth = 1800;
    f.get('main-display').clientHeight = 1000;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(f.get('global-send').style.height, '350px');
    assert.equal(f.get('app-container').classList.contains('left-collapsed'), false);
    assert.equal(f.get('app-container').classList.contains('right-collapsed'), true);
});

test('buffer memory budget defaults to 8192 MiB validates input and survives config import', async t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    assert.equal(f.get('capture-memory-mib').value, '8192');
    assert.equal(f.get('capture-memory-mib').max, '8192');
    assert.equal(f.app.service.memoryUsage().limitBytes, 8192 * 1048576);
    f.get('capture-memory-mib').value = '64';
    f.get('capture-memory-mib').dispatchEvent({ type: 'change' });
    assert.equal(f.app.service.memoryUsage().limitBytes, 64 * 1048576);
    assert.equal(f.app.getConfig().global.captureMemoryMiB, 64);
    f.get('capture-memory-mib').value = '-1';
    f.get('capture-memory-mib').dispatchEvent({ type: 'change' });
    assert.equal(f.app.service.memoryUsage().limitBytes, 64 * 1048576);
    const next = f.app.getConfig(); next.global.captureMemoryMiB = 128;
    f.app.applyConfig(next);
    assert.equal(f.app.service.memoryUsage().limitBytes, 128 * 1048576);
    await f.tick(1000);
    assert.match(f.get('capture-memory-status').textContent, /128 MiB/);
});

test('P toggles global capture once per press and follows the same pause state as the button', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'wave' });
    const press = (key, extra = {}) => f.document.dispatchEvent({ type: 'keydown', key, target: widget.element, ...extra });
    press('p');
    assert.equal(f.app.service.paused, true);
    assert.equal(widget.view.isPaused, true);
    assert.equal(f.get('btn-pause').textContent, '恢复捕获');
    press('p', { repeat: true });
    assert.equal(f.app.service.paused, true, 'holding P must not toggle repeatedly');
    press('P');
    assert.equal(f.app.service.paused, false);
    assert.equal(widget.view.isPaused, false);
    f.click('btn-pause');
    press('p');
    assert.equal(f.app.service.paused, false);
});

test('C clears the capture buffer once per press and preserves the paused state', t => {
    const f = bootApplication(); t.after(() => f.app.dispose());
    const widget = f.app.widgets.create({ type: 'byte' });
    const service = f.app.service;
    const press = (key, extra = {}) => f.document.dispatchEvent({ type: 'keydown', key, target: widget.element, ...extra });
    service.receive(Uint8Array.of(1, 2));
    service.appendTx(Uint8Array.of(3));
    f.click('btn-pause');
    assert.equal(service.baseSource.frames.length, 1);
    assert.equal(service.txFrames.length, 1);

    press('c');
    assert.equal(service.baseSource.frames.length, 0);
    assert.equal(service.txFrames.length, 0);
    assert.equal(service.paused, true);
    const epoch = service.epoch;
    press('c', { repeat: true });
    assert.equal(service.epoch, epoch);
    press('C');
    assert.equal(service.epoch, epoch + 1);
});

test('capture shortcuts ignore editing composition browser shortcuts and detach on disposal', () => {
    const f = bootApplication();
    const editable = f.document.createElement('div'); editable.isContentEditable = true;
    let epoch = f.app.service.epoch;
    const targets = [f.get('send-input'), f.get('widget-title'), f.get('plot-window-points'), f.get('plot-view-mode'), editable];
    const modifiers = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { defaultPrevented: true }];
    const press = (key, target, extra) => {
        f.document.dispatchEvent({ type: 'keydown', key, target, ...extra });
        assert.equal(f.app.service.paused, false);
        assert.equal(f.app.service.epoch, epoch);
    };
    for (const key of ['p', 'c']) {
        for (const target of targets) press(key, target);
        for (const extra of modifiers) press(key, f.document.body, extra);
    }
    f.app.dispose();
    epoch = f.app.service.epoch;
    for (const key of ['p', 'c']) press(key, f.document.body);
});
const { GLOBAL_DEFAULTS } = require('../widgetConfig');
const config = widgets => ({ version: 2, global: { ...GLOBAL_DEFAULTS, dataType: 'uint8', enableHeader: false, enableFooter: false },
    widgets, workspace: { step: 10, rects: {} }, nextNumber: 10 });
const wave = id => ({ id, type: 'wave', title: id, settings: {} });
const bytes = (id, settings = {}) => ({ id, type: 'byte', title: id, settings: { captureMode: 'hex', ...settings } });
function boot(t, state) {
    const f = bootApplication(state);
    f.get('workspace-send-resizer').clientHeight = 7;
    t.after(() => f.app?.dispose()); return f;
}

test('one-click commands persist nested editing and tab state while ordinary sending remains independent', async t => {
    const f = boot(t), view = f.app.commandView;
    assert.ok(view, 'global command view is installed');
    f.click('send-tab-commands');
    assert.equal(f.get('send-panel').hidden, true);
    assert.equal(f.get('command-panel').hidden, false);
    f.click('command-add-group');
    const groupId = view.selectedId;
    view.add('command', groupId);
    const commandId = view.selectedId;
    const content = f.get('command-tree').querySelector('[data-field="content"]');
    content.value = '00 FF'; content.dispatchEvent({ type: 'input' });
    const saved = f.app.getConfig();
    assert.equal(saved.send.tab, 'commands');
    assert.equal(saved.send.commands[0].children[0].content, '00 FF');
    const transport = [];
    const adapter = f.app.serialAdapter;
    adapter.send = async bytes => transport.push([...bytes]);
    adapter.onConnectStatusChange(true);
    assert.equal(await f.app.commandRunner.start(groupId), true);
    assert.deepEqual(transport, [[0, 255]]);
    assert.equal(f.app.service.stats.txBytes, 2);
    f.click('send-tab-regular');
    f.get('send-input').value = 'CC'; await f.app.sendController.handleClick();
    assert.deepEqual(transport, [[0, 255], [204]]);
    assert.equal(f.app.commandLibrary.find(commandId).content, '00 FF');
    f.app.applyConfig(saved);
    assert.equal(f.get('command-panel').hidden, false);
    assert.equal(f.app.commandLibrary.find(commandId).content, '00 FF');
});

test('one-click send stops on disconnect and import rejection preserves the active command tree', async t => {
    const f = boot(t), adapter = f.app.serialAdapter;
    const id = f.app.commandLibrary.add('command');
    f.app.commandLibrary.update(id, { content: 'AA', repeat: 3, interval: 1 });
    const sent = [];
    adapter.send = async bytes => sent.push([...bytes]); adapter.onConnectStatusChange(true);
    const run = f.app.commandRunner.start(id);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    adapter.onConnectStatusChange(false);
    assert.equal(await run, false);
    await f.tick(2000); assert.equal(sent.length, 1);
    const saved = f.app.getConfig(), invalid = JSON.parse(JSON.stringify(saved));
    invalid.send.commands.push(invalid.send.commands[0]);
    assert.throws(() => f.app.applyConfig(invalid), /指令/);
    assert.equal(f.app.commandLibrary.find(id).content, 'AA');
});

test('one-click editor renders names and text safely and regular send cancels a waiting sequence', async t => {
    const f = boot(t), adapter = f.app.serialAdapter, view = f.app.commandView;
    const id = view.add('command');
    f.app.commandLibrary.update(id, { name: '<script>test</script>', content: 'AA', repeat: 3, interval: 1 });
    view.render();
    assert.equal(f.get('command-tree').querySelector('script'), null);
    assert.equal(f.get('command-tree').querySelector('.command-name').value, '<script>test</script>');
    const sent = [];
    adapter.send = async bytes => sent.push([...bytes]); adapter.onConnectStatusChange(true);
    const run = f.app.commandRunner.start(id);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    f.get('send-input').value = 'CC';
    await f.app.sendController.handleClick();
    assert.equal(await run, false);
    assert.deepEqual(sent, [[170], [204]]);
    const listeners = f.get('command-add').listeners.get('click').size;
    assert.ok(listeners > 0); f.app.dispose();
    assert.equal(f.get('command-add').listeners.get('click').size, 0);
});

test('command tree editor supports regrouping sorting folding inline errors and busy state', async t => {
    const f = boot(t), view = f.app.commandView, library = f.app.commandLibrary;
    const groupId = view.add('group'), a = view.add('command', groupId), b = view.add('command', groupId);
    library.update(a, { content: 'AA' }); library.update(b, { content: 'BB' }); view.render();
    const tree = f.get('command-tree');
    const row = () => tree.querySelector(`[data-command-id="${b}"]`).querySelector('.command-row');
    const field = name => name === 'parent' || name === 'name' ? row().querySelector(`[data-field="${name}"]`)
        : tree.querySelector('.command-editor').querySelector(`[data-field="${name}"]`);
    field('repeat').value = '0'; field('repeat').dispatchEvent({ type: 'change' });
    assert.equal(f.get('command-error').hidden, false);
    assert.equal(library.find(b).repeat, 1);
    field('repeat').value = '2'; field('repeat').dispatchEvent({ type: 'change' });
    assert.equal(library.find(b).repeat, 2);
    const action = text => row().querySelector('.command-row-actions').querySelectorAll('button').find(button => (button.getAttribute('aria-label') ?? button.textContent) === text);
    action('上移').click();
    assert.equal(library.find(groupId).children[0].id, b);
    field('parent').value = ''; field('parent').dispatchEvent({ type: 'change' });
    assert.equal(library.location(b).parent, null);
    assert.equal(library.find(groupId).children.length, 1);
    view.selectedId = groupId; view.render();
    const fold = tree.querySelector(`[data-command-id="${groupId}"]`).querySelector('.command-disclosure');
    fold.click(); assert.equal(library.find(groupId).collapsed, true);
    assert.equal(tree.querySelector(`[data-command-id="${a}"]`), null);
    view.setState({ running: true, currentId: b, message: '发送中' });
    assert.equal(f.get('command-add').disabled, true);
    assert.equal(field('name').disabled, true);
    assert.equal(f.get('command-stop').disabled, false);
    view.setState({ running: false, message: '完成' });
    assert.equal(f.get('command-add').disabled, false);
});

test('command rows expose identity and group run options inline while command payloads still expand', t => {
    const f = boot(t), view = f.app.commandView, tree = f.get('command-tree');
    const groupId = view.add('group'), id = view.add('command', groupId);
    const row = nodeId => tree.querySelector(`[data-command-id="${nodeId}"]`).querySelector('.command-row');
    const name = row(groupId).querySelector('.command-name');
    assert.equal(name.tagName, 'INPUT');
    name.value = '初始化'; name.dispatchEvent({ type: 'change' });
    assert.equal(f.app.commandLibrary.find(groupId).name, '初始化');
    assert.equal(row(id).querySelector('[data-field="parent"]').options.find(option => option.value === groupId).textContent, '初始化');
    assert.ok(row(groupId).querySelector('[data-field="parent"]'));
    assert.ok(row(groupId).querySelector('[data-field="repeat"]'));
    assert.ok(row(groupId).querySelector('[data-field="interval"]'));
    row(groupId).querySelector('.command-disclosure').click();
    assert.equal(f.app.commandLibrary.find(groupId).collapsed, true);
    assert.equal(tree.querySelector(`[data-command-id="${id}"]`), null);
    assert.equal(row(groupId).querySelector('.command-edit'), null);
    assert.equal(tree.querySelector('.command-editor'), null);
    row(groupId).querySelector('.command-disclosure').click();
    assert.equal(view.selectedId, id);
    const editor = tree.querySelector('.command-editor');
    assert.equal(editor.id, `command-editor-${id}`);
    assert.ok(row(id).querySelector('[data-field="name"]'));
    assert.ok(row(id).querySelector('[data-field="parent"]'));
    assert.equal(editor.querySelector('[data-field="name"]'), null);
    assert.equal(editor.querySelector('[data-field="parent"]'), null);
    assert.ok(editor.querySelector('.command-content-heading').querySelector('[data-field="mode"]'));
    assert.equal(editor.querySelector('[data-field="content"]').rows, 2);
    assert.ok(editor.querySelector('.command-send-options').querySelector('[data-field="repeat"]'));
    assert.ok(editor.querySelector('.command-send-options').querySelector('[data-field="interval"]'));
    row(id).querySelector('.command-disclosure').click();
    assert.equal(view.selectedId, null);
    assert.equal(row(id).querySelector('.command-disclosure').getAttribute('aria-expanded'), 'false');
});

test('command sorting keeps keyboard focus on the reordered item and uses its title at a list boundary', t => {
    const f = boot(t), tree = f.get('command-tree'), view = f.app.commandView;
    Object.getPrototypeOf(tree).focus = function () { if (!this.disabled) f.document.activeElement = this; };
    view.add('command'); view.add('command');
    const id = view.add('command');
    const up = tree.querySelector(`[data-command-id="${id}"]`).querySelector('[data-command-action="move-up"]');
    up.focus(); up.click();
    assert.ok(tree.contains(f.document.activeElement), 'rebuilding the editor must not leave focus on its detached old button');
    assert.equal(f.document.activeElement.dataset.commandAction, 'move-up');
    f.document.activeElement.click();
    assert.equal(f.app.commandLibrary.location(id).index, 0);
    assert.ok(tree.contains(f.document.activeElement));
    assert.equal(f.document.activeElement.dataset.commandAction, 'name');
});

test('native command dragging previews insertion and moves across groups or back to the root', t => {
    const f = boot(t), view = f.app.commandView, library = f.app.commandLibrary, tree = f.get('command-tree');
    const g = view.add('group'), a = view.add('command', g), b = view.add('command'), c = view.add('command');
    const row = id => tree.querySelector(`[data-command-id="${id}"]`).querySelector('.command-row');
    const transfer = { setData(type, id) { this.type = type; this.id = id; } };
    const drag = id => row(id).querySelector('.command-drag-handle').dispatchEvent({ type: 'dragstart', dataTransfer: transfer });
    drag(b);
    row(c).dispatchEvent({ type: 'dragover', clientY: 599, dataTransfer: transfer });
    assert.equal(row(c).classList.contains('command-drop-after'), true);
    row(c).dispatchEvent({ type: 'drop', dataTransfer: transfer });
    assert.deepEqual(Array.from(library.nodes, node => node.id), [g, c, b]);
    drag(b);
    row(g).dispatchEvent({ type: 'dragover', clientY: 300, dataTransfer: transfer });
    assert.equal(row(g).classList.contains('command-drop-inside'), true);
    row(g).dispatchEvent({ type: 'drop', dataTransfer: transfer });
    assert.equal(library.location(b).parent.id, g);
    assert.deepEqual(Array.from(library.find(g).children, node => node.id), [a, b]);
    drag(b);
    const root = tree.querySelector('.command-root-drop');
    assert.equal(root.hidden, false);
    root.dispatchEvent({ type: 'dragover', bubbles: true, dataTransfer: transfer });
    root.dispatchEvent({ type: 'drop', bubbles: true, dataTransfer: transfer });
    assert.equal(library.location(b).parent, null);
    assert.equal(tree.querySelector('.command-root-drop').hidden, true);
    drag(g);
    const saved = JSON.stringify(library.serialize());
    row(a).dispatchEvent({ type: 'dragover', clientY: 0, dataTransfer: transfer });
    assert.equal(transfer.dropEffect, 'none');
    row(a).dispatchEvent({ type: 'drop', dataTransfer: transfer });
    assert.equal(JSON.stringify(library.serialize()), saved);
    drag(c); f.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(view.dragId, null);
    assert.equal(tree.querySelector('.command-root-drop').hidden, true);
    assert.deepEqual(Array.from(f.app.getConfig().send.commands, node => node.id), [g, c, b]);
});

test('inline group settings and recursive copies persist independently and block dragging while sending', t => {
    const f = boot(t), view = f.app.commandView, library = f.app.commandLibrary, tree = f.get('command-tree');
    const g = view.add('group'), a = view.add('command', g);
    library.update(a, { content: 'AA' }); view.render();
    const row = id => tree.querySelector(`[data-command-id="${id}"]`).querySelector('.command-row');
    for (const [field, value] of [['repeat', '3'], ['interval', '.25']]) {
        const input = row(g).querySelector(`[data-field="${field}"]`); input.value = value; input.dispatchEvent({ type: 'change' });
    }
    row(g).querySelectorAll('button').find(button => button.textContent === '复制').click();
    const copyId = view.selectedId;
    assert.notEqual(copyId, g);
    assert.equal(library.find(copyId).repeat, 3); assert.equal(library.find(copyId).interval, .25);
    const copyName = row(copyId).querySelector('.command-name');
    copyName.value = '副本测试'; copyName.dispatchEvent({ type: 'change' });
    assert.notEqual(library.find(g).name, '副本测试');
    assert.equal(library.find(copyId).children[0].content, 'AA');
    const saved = f.app.getConfig(); f.app.applyConfig(saved);
    assert.equal(library.find(copyId).name, '副本测试'); assert.equal(library.find(copyId).repeat, 3);
    assert.equal(row(copyId).querySelector('.command-edit'), null);
    const parent = row(a).querySelector('[data-field="parent"]');
    parent.dispatchEvent({ type: 'focus' });
    assert.ok(parent.options.some(option => option.value === copyId));
    view.setState({ running: true, currentId: a, message: '发送中' });
    const handle = row(g).querySelector('.command-drag-handle');
    assert.equal(handle.draggable, false);
    handle.dispatchEvent({ type: 'dragstart', dataTransfer: { setData() {} } });
    assert.equal(view.dragId, null);
    assert.equal(row(g).querySelector('.command-name').disabled, true);
});

test('a send button rejects an invalid inline draft instead of sending with the last valid group count', async t => {
    const f = boot(t), view = f.app.commandView, library = f.app.commandLibrary, tree = f.get('command-tree');
    const g = view.add('group'), a = view.add('command', g);
    library.update(a, { content: 'AA' }); view.render();
    const writes = []; f.app.serialAdapter.send = async bytes => writes.push([...bytes]);
    f.app.serialAdapter.onConnectStatusChange(true);
    const item = tree.querySelector(`[data-command-id="${g}"]`), repeat = item.querySelector('[data-field="repeat"]');
    repeat.value = '0'; repeat.dispatchEvent({ type: 'change' });
    item.querySelector('.command-send').click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(writes.length, 0);
    assert.equal(f.get('command-error').hidden, false);
    repeat.value = '2'; repeat.dispatchEvent({ type: 'change' });
    item.querySelector('.command-send').click();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.deepEqual(writes, [[170], [170]]);
});

test('command tabs share one sender height and keep the separator fixed after a resize and mode switch', t => {
    const f = boot(t), handle = f.get('send-resizer'), input = f.get('send-input'), tree = f.get('command-tree'), sender = f.get('global-send');
    f.get('send-tab-regular').dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(f.get('send-panel').hidden, true);
    assert.equal(f.get('send-tab-commands').getAttribute('aria-selected'), 'true');
    f.get('main-display').clientHeight = 700;
    f.get('navigation-panel').clientHeight = 70;
    sender.clientHeight = 200;
    handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9, clientY: 600 });
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: 550 });
    assert.equal(sender.style.height, '250px');
    assert.equal(input.style.height, undefined);
    assert.equal(tree.style.height, undefined);
    f.document.dispatchEvent({ type: 'pointerup', pointerId: 9 });
    f.get('send-tab-commands').dispatchEvent({ type: 'keydown', key: 'Home' });
    assert.equal(f.get('send-panel').hidden, false);
    assert.equal(f.get('command-panel').hidden, true);
    assert.equal(sender.style.height, '250px');
    f.click('send-tab-commands');
    assert.equal(sender.style.height, '250px');
});

test('parent selections expose their complete path on hover and refresh after a group rename', t => {
    const f = boot(t), view = f.app.commandView, tree = f.get('command-tree');
    const g = view.add('group'), nested = view.add('group', g), id = view.add('command', nested);
    f.app.commandLibrary.update(g, { name: '完整的上级指令组名称' });
    f.app.commandLibrary.update(nested, { name: '完整的下级指令组名称' }); view.render();
    const row = nodeId => tree.querySelector(`[data-command-id="${nodeId}"]`).querySelector('.command-row');
    const select = row(id).querySelector('[data-field="parent"]');
    assert.equal(select.title, '完整的上级指令组名称 / 完整的下级指令组名称');
    select.dispatchEvent({ type: 'focus' });
    const option = select.options.find(item => item.value === nested);
    assert.equal(option.title, select.title);
    const name = row(g).querySelector('.command-name'); name.value = '新组名'; name.dispatchEvent({ type: 'change' });
    assert.equal(select.title, '新组名 / 完整的下级指令组名称');
    assert.equal(option.title, select.title);
});

test('deleting a nonempty command requires a second click while an empty command can be removed directly', t => {
    const f = boot(t), view = f.app.commandView, library = f.app.commandLibrary, tree = f.get('command-tree');
    const id = view.add('command'); library.update(id, { content: 'AA' }); view.render();
    const remove = nodeId => tree.querySelector(`[data-command-id="${nodeId}"]`).querySelector('.command-delete');
    remove(id).click();
    assert.ok(library.find(id)); assert.match(remove(id).textContent, /确认删除/);
    remove(id).click(); assert.equal(library.find(id), null);
    const empty = view.add('command'); remove(empty).click(); assert.equal(library.find(empty), null);
    const whitespace = view.add('command'); library.update(whitespace, { content: ' ' }); view.render();
    remove(whitespace).click(); assert.ok(library.find(whitespace));
    remove(whitespace).click(); assert.equal(library.find(whitespace), null);
});

test('starting a group cancels ordinary repeats while serializing behind an already submitted write', async t => {
    const f = boot(t), adapter = f.app.serialAdapter;
    let finish;
    const sent = [];
    adapter.send = bytes => { sent.push([...bytes]); return sent.length === 1
        ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(); };
    adapter.onConnectStatusChange(true);
    f.get('send-input').value = 'AA'; f.change('send-interval', '1');
    const ordinary = f.app.sendController.handleClick();
    const id = f.app.commandLibrary.add('command');
    f.app.commandLibrary.update(id, { content: 'BB' });
    const groupRun = f.app.commandRunner.start(id);
    assert.equal(sent.length, 1);
    finish(); await Promise.all([ordinary, groupRun]);
    assert.equal(f.app.sendController.timer, null);
    assert.deepEqual(sent, [[170], [187]]);
    assert.equal(f.app.service.stats.txBytes, 2);
});

test('wave axes use shared arrival-based sampling rate instead of a jittering statistics timer', async t => {
    const f = boot(t, config([wave('w1'), wave('w2'), bytes('b1', { captureMode: 'number' })]));
    const s = f.app.service, first = f.app.widgets.widgets.get('w1').view;
    for (let i = 0; i <= 200; i++) s.receive(new Uint8Array(10), { arrival: i * 10 });
    await f.tick(2100);
    assert.equal(first.sampleRateHz, 1000);
    for (let i = 201; i <= 300; i++) s.receive(new Uint8Array(10), { arrival: i * 10 });
    await f.tick(980);
    assert.equal(first.sampleRateHz, 1000);
    assert.equal(f.app.widgets.widgets.get('w2').view.sampleRateHz, 1000);
    assert.equal(f.app.widgets.widgets.get('b1').refs['stat-fps-value'].textContent, '1020 f/s',
        'the receive-rate statistic retains its live one-second meaning');
    f.click('btn-pause'); await f.tick(10000);
    assert.equal(first.sampleRateHz, 1000);
});

test('a fresh page records raw bytes and only decodes after applying array mode', async t => {
    const f = boot(t, null);
    assert.equal(f.app.widgets.widgets.size, 0);
    assert.equal(f.get('workspace-empty').hidden, false);
    assert.equal(f.app.service.capacity, 60000);
    assert.equal(f.get('max-points').value, '60000');
    assert.equal(f.get('chk-header').checked, false);
    assert.equal(f.get('frame-header').value, 'AB');
    assert.equal(f.get('chk-footer').checked, true);
    assert.equal(f.get('frame-footer').value, '00 00 80 7F');
    assert.deepEqual([0, 1, 2, 3].map(index => f.app.widgets.channelColor(index)),
        ['#ff0000', '#00ff00', '#00ffff', '#ff0000']);
    assert.equal(f.app.dataEngine.mode, 'Raw_Data');
    const frame = Uint8Array.of(0, 0, 128, 63, 0, 0, 128, 127);
    f.app.serialAdapter.onDataCallback(frame);
    await f.tick();
    assert.equal(f.app.service.numericSource.frames.length, 0);
    assert.equal(f.app.service.baseSource.frames.length, 1);
    assert.equal(f.app.service.stats.rxBytes, 8);
    assert.equal(f.writes, 0, 'bootstrap must not overwrite missing or existing stored settings');
    f.change('engine-mode', 'Data_Array');
    assert.equal(f.app.dataEngine.mode, 'Raw_Data', 'selecting the mode only changes the draft');
    f.change('rebuild-history', false);
    await f.app.engineView.apply();
    assert.equal(f.app.service.numericSource.frames.length, 0);
    f.app.serialAdapter.onDataCallback(frame);
    assert.equal(f.app.service.numericSource.frames.length, 1);
    assert.equal(f.app.service.numericSource.frames.getValue(0, 0), 1);
});

test('disposing during serial selection prevents a late connection and retains detached callbacks', async t => {
    const f = boot(t);
    let release, opened = 0;
    f.context.navigator.serial = { requestPort: () => new Promise(resolve => { release = resolve; }) };
    f.click('serial-manager-open'); f.click('serial-primary-bind');
    f.app.dispose();
    release({ open: async () => { opened++; }, close: async () => {} });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.equal(opened, 0);
    assert.equal(f.app.serialAdapter.port, null);
    assert.equal(f.app.serialAdapter.onConnectStatusChange, null);
    assert.equal(f.app.serialAdapter._connected, false);
});

test('legacy settings migrate to two independent views without losing channel transforms', t => {
    const f = boot(t, { dataType: 'uint8', enableHeader: false, channelsCount: '1',
        captureMode: 'hex', channels: [{ name: 'Voltage', visible: true, gainEnabled: true, gain: 2 }] });
    assert.equal(f.app.widgets.widgets.size, 2);
    assert.equal(f.app.getConfig().version, 3);
    assert.equal(f.app.widgets.widgets.get('wave-1').view.getChannelMeta()[0].gain, 2);
    assert.equal(f.app.getConfig().global.channelNames[0], 'Voltage');
    assert.equal(f.writes, 0);
});

test('multiple waves and byte monitors share parsers without multiplying physical RX', async t => {
    const f = boot(t, config([wave('w1'), wave('w2'), bytes('b1'), bytes('b2')]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(10, 20, 30));
    await f.tick();
    const widgets = f.app.widgets.widgets;
    assert.equal(widgets.get('w1').view.frames, widgets.get('w2').view.frames);
    assert.equal(widgets.get('b1').source, widgets.get('b2').source);
    assert.equal(widgets.get('w1').view.frames.length, 3);
    assert.equal(widgets.get('b1').view.frames.length, 1);
    assert.equal(f.app.service.stats.rxBytes, 3);
    f.app.widgets.remove('w1'); f.app.widgets.remove('w2');
    f.app.serialAdapter.onDataCallback(Uint8Array.of(40));
    assert.equal(f.app.service.numericSource.frames.length, 4);
});

test('global pause and clear update every view and preserve pause state', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1')]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(1, 2));
    f.click('btn-pause');
    assert.equal(f.app.service.paused, true);
    assert.equal(f.app.widgets.widgets.get('w1').view.isPaused, true);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(3));
    assert.equal(f.app.service.numericSource.frames.length, 2);
    assert.equal(f.app.service.stats.rxBytes, 2);
    assert.equal(f.app.service.history.endByte, 2);
    f.click('btn-clear');
    assert.equal(f.app.service.paused, true);
    assert.equal(f.app.service.numericSource.frames.length, 0);
    assert.equal(f.app.service.baseSource.frames.length, 0);
    assert.equal(f.app.service.stats.rxBytes, 0);
    f.click('btn-pause');
    f.app.serialAdapter.onDataCallback(Uint8Array.of(4));
    assert.equal(f.app.service.numericSource.frames.length, 1);
    assert.equal(f.app.service.stats.rxBytes, 1);
});

test('configuration import validates atomically and saves a complete versioned workspace', async t => {
    const f = boot(t, config([wave('w1')]));
    const before = JSON.stringify(f.app.getConfig());
    const bad = f.app.getConfig(); bad.global.maxPoints = '-1';
    assert.throws(() => f.app.applyConfig(bad));
    assert.equal(JSON.stringify(f.app.getConfig()), before);
    f.app.widgets.create({ type: 'byte', title: 'extra' });
    await f.tick(200);
    const stored = JSON.parse(f.storage.get('serialplot_v3_config'));
    assert.equal(stored.version, 3);
    assert.equal(stored.widgets.length, 2);
    assert.equal(Object.keys(stored.workspace.rects).length, 2);
});

test('raw export keeps its own source while parsed exports follow activation', async t => {
    const f = boot(t, config([wave('w1'), wave('w2'), bytes('b1', { captureMode: 'text', textBoundary: 'lf' })]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(4)); f.app.service.pause(true); await f.tick();
    assert.equal(f.get('btn-widget-export').disabled, true);
    f.app.widgets.activate('w1');
    f.app.widgets.setChannelVisible(0, true);
    assert.equal(f.get('btn-widget-export').disabled, false);
    const rawOptions = Array.from(f.get('export-source').children);
    f.app.widgets.activate('b1');
    assert.ok(rawOptions.length > 0);
    assert.ok(f.get('export-source').children[0] === rawOptions[0], 'activation preserves the global raw export options');
    assert.equal(f.get('btn-widget-export').disabled, true);
    assert.match(f.get('widget-export-source-status').textContent, /请选择/);
    f.change('export-format', 'binary'); f.change('export-source', 'b1'); f.app.widgets.remove('b1');
    assert.equal(f.get('export-source').value, '');
    assert.equal(f.get('btn-export').disabled, true);
    f.app.widgets.activate('w2');
    assert.equal(f.get('btn-export').disabled, true);
    f.change('export-source', 'base');
    assert.equal(f.get('btn-export').disabled, false);
});

test('widget CSV exports original values from the visible channels and includes UTF8 BOM', async t => {
    const initial = config([wave('w1'), wave('w2')]); initial.global.channelsCount = '2';
    const f = boot(t, initial);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(4, 8));
    f.app.widgets.activate('w1');
    f.app.widgets.setChannelVisible(0, true); f.app.widgets.setChannelVisible(1, false);
    assert.equal(await f.app.exportWidgetData(), true);
    f.app.widgets.activate('w2');
    f.app.widgets.setChannelVisible(0, false); f.app.widgets.setChannelVisible(1, true);
    assert.equal(await f.app.exportWidgetData(), true);
    assert.match(await f.blobs[0].text(), /CH00001\r\n0,4/);
    assert.match(await f.blobs[1].text(), /CH00002\r\n0,8/);
    assert.deepEqual([...new Uint8Array(await f.blobs[0].arrayBuffer()).subarray(0, 3)], [239, 187, 191]);
});

test('source and per-view draw rate statistics return to zero when idle', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1')]));
    await f.tick();
    f.app.serialAdapter.onDataCallback(Uint8Array.of(1, 2)); await f.tick();
    const widget = f.app.widgets.widgets.get('w1');
    assert.match(widget.refs['stat-plot-fps'].textContent, /[1-9].*FPS/);
    assert.equal(widget.view.sampleRateHz, 0, 'a single received packet cannot establish the sample clock');
    await f.tick(); await f.tick();
    assert.match(widget.refs['stat-plot-fps'].textContent, /0 FPS/);
    assert.equal(f.app.widgets.widgets.get('b1').refs['stat-fps-value'].textContent, '0 f/s');
});

test('wave FPS tooltip distinguishes the actual GPU from the requested performance preference', async t => {
    const f = boot(t, config([wave('w1')]));
    const widget = f.app.widgets.widgets.get('w1');
    const renderer = { available: true, rendererName: 'ANGLE (Intel, Intel(R) UHD Graphics, D3D11)',
        render: () => true, resize() {}, dispose() {} };
    widget.view.gpuRenderer = renderer;
    await f.tick();
    assert.match(widget.refs['stat-plot-fps'].title, /Intel\(R\) UHD Graphics/);
    renderer.rendererName = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU, D3D11)';
    await f.tick();
    assert.match(widget.refs['stat-plot-fps'].title, /NVIDIA GeForce RTX 4060/);
    assert.doesNotMatch(widget.refs['stat-plot-fps'].title, /Intel/);
    renderer.rendererName = '';
    await f.tick();
    assert.match(widget.refs['stat-plot-fps'].title, /未提供/);
    renderer.available = false;
    await f.tick();
    assert.match(widget.refs['stat-plot-fps'].title, /Canvas 2D/);
});

test('application disposal stops timers and removes views without saving an empty layout', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1')]));
    await f.tick();
    const before = f.storage.get('serialplot_v3_config');
    f.app.dispose(); f.app.dispose();
    assert.equal(f.app.service.disposed, true);
    assert.equal(f.app.widgets.widgets.size, 0);
    assert.equal(f.intervals.size, 0);
    assert.equal(f.rafs.size, 0);
    assert.equal(f.storage.get('serialplot_v3_config'), before);
});

test('the global sender writes once and shares successful and failed TX records across byte widgets', async t => {
    const f = boot(t, config([bytes('b1'), bytes('b2')]));
    const sent = [];
    f.app.serialAdapter.send = async value => { sent.push([...value]); };
    f.app.serialAdapter.onConnectStatusChange(true);
    f.get('send-input').value = '41 42';
    assert.equal(await f.app.sendController.sendOnce(), true);
    assert.deepEqual(sent, [[65, 66]]);
    assert.equal(f.app.service.stats.txBytes, 2);
    assert.equal(f.app.service.txFrames.length, 1);
    for (const widget of f.app.widgets.widgets.values()) {
        widget.view.render();
        assert.equal(widget.view.lastRows.filter(row => row.kind === 'tx').length, 1);
        assert.equal(widget.view.extras.length, 0);
    }
    f.app.serialAdapter.send = async () => { throw new Error('device unavailable'); };
    assert.equal(await f.app.sendController.sendOnce(), false);
    for (const widget of f.app.widgets.widgets.values()) assert.equal(widget.view.extras.at(-1).kind, 'tx-error');
    assert.equal(f.app.service.stats.txBytes, 2);
    assert.equal(f.app.service.txFrames.length, 1);
});

test('byte buffer export combines chronological RX and shared TX without changing bytes', async t => {
    const f = boot(t, config([bytes('b1')]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(65, 66)); await f.tick();
    f.app.sendController.onSent(Uint8Array.of(67));
    f.change('export-format', 'binary'); f.change('export-source', 'base'); f.change('export-direction', 'both');
    assert.equal(await f.app.exportData(), true);
    assert.deepEqual([...new Uint8Array(await f.blobs[0].arrayBuffer())], [65, 66, 67]);
    f.change('export-format', 'hex-text');
    assert.equal(f.get('export-direction').value, 'both');
    assert.equal(await f.app.exportData(), true);
    assert.match(await f.blobs[1].text(), /41 42\r\n43\r\n/);
});

test('changing one byte parser rebuilds that source while other views continue receiving', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1'), bytes('b2')]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(65, 10, 66, 10)); await f.tick();
    const before = f.app.widgets.widgets.get('b2').source;
    f.app.widgets.activate('b1'); f.change('capture-mode', 'text'); f.change('text-boundary', 'lf');
    await f.settle();
    const changed = f.app.widgets.widgets.get('b1').source;
    assert.notEqual(changed, before);
    assert.equal(f.app.widgets.widgets.get('b2').source, before);
    assert.equal(changed.frames.length, 2);
    f.app.serialAdapter.onDataCallback(Uint8Array.of(67, 10)); await f.tick();
    assert.equal(changed.frames.length, 3);
    assert.equal(f.app.service.numericSource.frames.length, 6);
    assert.equal(f.app.service.stats.rxBytes, 6);
});

test('shared numeric rule changes preserve raw bytes and do not report replay as a new sample rate', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1')]));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(1, 2, 3, 4)); await f.tick();
    f.app.widgets.activate('w1'); f.change('data-type', 'uint16'); await applyEngine(f);
    assert.deepEqual(Array.from(f.app.service.numericSource.frames.channelSlice(0)), [513, 1027]);
    assert.deepEqual(Array.from(f.app.service.baseSource.frames.rawBytesAt(0)), [1, 2, 3, 4]);
    assert.equal(f.app.service.stats.rxBytes, 4);
    assert.equal(f.get('history-rebuild-progress').hidden, true);
});

test('long searches show progress at the top while completed results stay with the search controls', async t => {
    const f = boot(t, config([wave('w1')]));
    f.app.service.receive(new Uint8Array(900).fill(42));
    await f.tick();
    f.app.widgets.activate('w1');
    f.click('btn-pause');
    f.get('monitor-search-query').value = '42';
    const panel = f.get('history-rebuild-progress');
    const pending = f.app.tools.requestSearch('nearest');
    assert.equal(panel.hidden, false);
    assert.equal(panel.parentElement, f.get('workspace-task-slot'));
    assert.match(panel.textContent, /搜索中/);
    assert.equal(f.get('monitor-search-status').textContent, '');
    f.click('serial-manager-open');
    assert.equal(panel.parentElement, f.get('dialog-task-slot'));
    assert.equal(f.get('workspace-task-slot').hidden, true);
    f.click('serial-manager-close');
    assert.equal(panel.parentElement, f.get('workspace-task-slot'));
    await f.tick();
    assert.equal(await pending, true);
    assert.equal(panel.hidden, true);
    assert.equal(f.get('monitor-search-status').textContent, '900 / 900');
    assert.equal(f.get('workspace-task-slot').hidden, true);

    f.change('monitor-search-query', '21');
    const cancelled = f.app.tools.requestSearch('nearest');
    assert.equal(panel.hidden, false);
    f.click('btn-clear');
    assert.equal(await cancelled, false);
    assert.equal(panel.hidden, true);
});

test('the top progress reports byte replay and opted-in sync history rebuilds, then clears cancelled replay', async t => {
    const f = boot(t, config([wave('w1'), bytes('b1')]));
    f.app.service.receive(new Uint8Array(1024).fill(65));
    await f.tick();
    const panel = f.get('history-rebuild-progress');
    f.app.widgets.activate('b1');
    f.change('capture-mode', 'text'); f.change('text-boundary', 'lf');
    assert.equal(panel.hidden, false);
    assert.match(panel.textContent, /正在重建.*字节流/);
    await f.settle();
    await f.tick();
    assert.equal(panel.hidden, true);

    f.applyCommunicationSettings();
    f.app.service.receive(new Uint8Array(1024).fill(66));
    await f.tick();
    f.change('sidebar-timebase-mode', 'fixed');
    assert.equal(panel.hidden, true);
    f.change('workspace-rebuild-sync-history', true);
    f.change('workspace-hold-ms', '100');
    assert.equal(panel.hidden, false);
    assert.match(panel.textContent, /重新对齐保留历史/);
    assert.doesNotMatch(f.get('sidebar-timebase-state').textContent, /重新对齐保留历史/);
    f.click('btn-clear');
    assert.equal(panel.hidden, true);
    await f.tick();
    assert.equal(panel.hidden, true);
});

test('protocol history uses one top-level progress entry for all of its outputs', async t => {
    const f = boot(t, config([]));
    const schema = { id: 'progress-protocol', endian: 'little',
        framing: { header: [170], fixedLength: 4 }, command: { offset: 1, type: 'uint8' }, payloadOffset: 2,
        messages: [{ id: 'value', command: 1, fields: [{ name: 'temperature', type: 'int16' }] }] };
    f.app.service.receive(Uint8Array.of(170, 1, 42, 0));
    await f.tick();
    f.click('serial-manager-open');
    const panel = f.get('history-rebuild-progress');
    const ready = f.app.dataEngine.apply({ ...f.app.dataEngine.serialize(), mode: 'Self_Defined_Frame',
        protocols: [schema], protocolId: schema.id });
    assert.equal(panel.hidden, false);
    assert.equal(panel.parentElement, f.get('dialog-task-slot'));
    const rows = panel.children.map(row => row.textContent);
    assert.equal(rows.filter(text => text.includes('正在重新解析协议历史')).length, 1);
    assert.equal(rows.some(text => text.includes('正在重建数值历史')), false);
    await f.settle();
    await ready;
    await f.tick();
    assert.equal(panel.hidden, true);
});

test('widget selection survives reload without validating the full configuration on every click', async t => {
    const sessionStorage = new Map(), initial = { ...config([]), version: 4, activePageId: 'page-1', pages: [{
        id: 'page-1', name: '数据', widgets: [wave('w1'), wave('w2')], workspace: { step: 10, rects: {} }, referenceId: 'w1'
    }] };
    const f = bootApplication(initial, { sessionStorage });
    t.after(() => f.app.dispose());
    await f.app.saveNow();
    const previous = f.storage.get('serialplot_v3_config'), writes = f.writes;
    f.app.workspace.activate('w2');
    await f.tick(350);
    assert.equal(f.app.tools.referenceId, 'w2');
    assert.equal(f.writes, writes);

    f.window.dispatchEvent({ type: 'pagehide' });
    const restored = bootApplication(previous, { sessionStorage });
    t.after(() => restored.app.dispose());
    assert.equal(restored.app.widgets.activeId, 'w2');
    assert.equal(restored.app.tools.referenceId, 'w2');
    restored.change('monitor-search-origin', 'w1');
    await restored.tick(350);
    assert.equal(JSON.parse(restored.storage.get('serialplot_v3_config')).pages[0].referenceId, 'w1');
    restored.app.workspace.activate('w1');
    restored.app.workspace.activate('w2');
    await restored.app.flushConfig();
    assert.equal(JSON.parse(restored.storage.get('serialplot_v3_config')).pages[0].referenceId, 'w2');
});

test('search and default nearest reference follow the active widget without a placeholder option', async t => {
    const initial = config([wave('w1'), bytes('b1')]); initial.tools = { sourceId: 'b1', referenceId: 'w1' };
    const f = boot(t, initial);
    f.app.widgets.activate('b1');
    assert.equal(f.get('monitor-search-origin').value, 'b1');
    assert.ok(f.get('monitor-search-origin').options.every(option => option.value));
    f.app.serialAdapter.onDataCallback(Uint8Array.of(65, 66, 65)); await f.tick();
    assert.equal(f.get('monitor-search-nearest').disabled, true);
    f.click('btn-pause');
    f.get('monitor-search-query').value = '41';
    const pending = f.app.tools.requestSearch('nearest');
    await f.tick(); assert.equal(await pending, true);
    assert.equal(f.app.tools.matches.length, 2);
    assert.equal(f.app.widgets.widgets.get('b1').view.followTail, false);
    assert.equal(f.app.tools.sourceId, 'b1');
    f.app.widgets.activate('w1');
    assert.equal(f.app.tools.sourceId, 'w1');
    assert.equal(f.app.tools.matches.length, 0);
    assert.equal(f.app.tools.referenceId, 'w1');
    assert.equal(f.get('monitor-search-tolerance').hidden, false);
    f.app.widgets.remove('b1');
    assert.equal(f.app.tools.sourceId, 'w1');
    f.app.widgets.activate(null);
    assert.equal(f.app.tools.sourceId, null);
    assert.equal(f.get('monitor-search-nearest').disabled, true);
});

test('large streaming export aborts when the selected source changes while writing', async t => {
    const initial = config([wave('w1')]); initial.global.maxPoints = '60000';
    const f = boot(t, initial);
    f.app.serialAdapter.onDataCallback(new Uint8Array(50001).fill(7));
    f.app.widgets.activate('w1');
    f.app.widgets.setChannelVisible(0, true);
    let writes = 0, aborts = 0, closes = 0;
    f.window.showSaveFilePicker = async () => ({ async createWritable() { return {
        async write() { writes++; f.app.service.clear(); }, async abort() { aborts++; }, async close() { closes++; }
    }; } });
    assert.equal(await f.app.exportWidgetData(), false);
    assert.equal(writes, 1); assert.equal(aborts, 1); assert.equal(closes, 0);
    assert.match(f.get('widget-export-source-status').textContent, /导出失败/);
});

test('invalid saved settings show an error without overwriting storage or creating partial widgets', async t => {
    const invalid = { ...config([wave('w1')]), widgets: [{ id: 'bad', type: 'unknown', title: 'bad' }] };
    const f = boot(t, invalid);
    assert.equal(f.app.widgets.widgets.size, 0);
    assert.equal(f.get('cfg-save-status').hidden, false);
    await f.tick(); assert.equal(f.writes, 0);
    assert.equal(f.storage.get('serialplot_v3_config'), JSON.stringify(invalid));
});

test('capacity changes clamp every wave window and text widgets show decoding failures', async t => {
    const f = boot(t, config([wave('w1'), wave('w2'), bytes('b1', { captureMode: 'text', textEncoding: 'ascii' })]));
    f.change('max-points', '50');
    for (const widget of f.app.widgets.widgets.values()) if (widget.type === 'wave') {
        assert.equal(widget.view.plotWindowPoints, 50); assert.equal(f.app.getConfig().global.plotWindowSeconds, '5');
    }
    f.app.serialAdapter.onDataCallback(Uint8Array.of(65, 255)); f.app.service.endStream();
    await f.tick(); await f.tick();
    const widget = f.app.widgets.widgets.get('b1');
    assert.match(widget.refs['stat-fps-value'].textContent, /^\d+ f\/s$/);
    assert.equal(widget.refs['stat-fail-label'].textContent, '失败字符 / 总字符:');
    assert.equal(widget.refs['stat-fail-value'].textContent, '1 / 2 (50.0%)');
    assert.match(widget.refs['stat-rx-value'].textContent, /\(2 B\)/);
});

test('wave sampling frequency survives idle periods, pause, and rebuilding baselines', async t => {
    const f = boot(t, config([wave('w1')])), widget = f.app.widgets.widgets.get('w1');
    for (let i = 0; i <= 2; i++) f.app.service.receive(Uint8Array.of(1, 2, 3), { arrival: i * 1000 });
    await f.tick(2100);
    const rate = widget.view.sampleRateHz;
    assert.ok(rate > 0);
    await f.tick(); assert.equal(widget.view.sampleRateHz, rate);
    f.click('btn-pause'); await f.tick(); assert.equal(widget.view.sampleRateHz, rate);
    widget.source.generation++; await f.tick(); assert.equal(widget.view.sampleRateHz, rate);
    f.click('btn-clear'); assert.equal(widget.view.sampleRateHz, 0);
});

test('widget file encoding and metadata survive a configuration reload independently of raw exports', t => {
    const f = boot(t, config([bytes('b1'), wave('w1')]));
    f.change('export-format', 'binary'); f.change('export-direction', 'tx');
    f.change('widget-export-format', 'engine-text');
    f.change('widget-export-output-encoding', 'gb18030');
    f.change('widget-export-markers', true);
    const restored = boot(t, f.app.getConfig());
    assert.equal(restored.get('export-format').value, 'binary');
    assert.equal(restored.get('export-direction').value, 'tx');
    assert.equal(restored.get('widget-export-format').value, 'engine-text');
    assert.equal(restored.get('widget-export-output-encoding').value, 'gb18030');
    assert.equal(restored.get('widget-export-markers').checked, true);
});

test('primary network mode is configured in the dialog and connects with the requested ports', async t => {
    const f = boot(t, config([]));
    let received;
    f.app.python.request = async ({ cmd, settings }) => {
        if (cmd === 'open') { received = settings; return { header: { stream: 'udp-test' } }; }
        return { header: {} };
    };
    f.app.python.setState('bound');
    assert.ok(f.get('conn-type').closest('#serial-config-dialog'));
    f.click('serial-manager-open'); f.selectConnection('primary');
    f.change('conn-type', 'udp');
    assert.equal(f.get('connection-network-parameters').hidden, false);
    assert.equal(f.get('wrap-local-port').hidden, false);
    f.change('net-port', '9001'); f.change('net-local', '9002');
    f.click('engine-apply');
    f.click('serial-manager-close'); f.click('btn-connect'); await f.tick();
    assert.equal(received.mode, 'udp'); assert.equal(received.port, 9001); assert.equal(received.localPort, 9002);
    f.click('serial-manager-open'); f.selectConnection('primary');
    assert.equal(f.get('conn-type').disabled, true);
    f.click('serial-manager-close');
    f.click('serial-disconnect-all'); await f.tick();
    f.click('serial-manager-open'); f.selectConnection('primary');
    assert.equal(f.get('conn-type').disabled, false);
});

test('connection failures reenable controls and send repetition stops after disconnection', async t => {
    const f = boot(t, config([]));
    f.context.navigator.serial = { requestPort: async () => ({}) };
    f.app.serialAdapter.connect = async () => { throw new Error('permission denied'); };
    f.click('serial-manager-open'); f.click('serial-primary-bind'); await f.tick();
    f.click('serial-manager-close');
    assert.match(f.get('connection-status').textContent, /permission denied/);
    assert.equal(f.get('btn-connect').disabled, false);
    f.app.serialAdapter.send = async () => {};
    f.app.serialAdapter.onConnectStatusChange(true);
    f.get('send-input').value = '41'; f.change('send-interval', '1');
    await f.app.sendController.handleClick();
    assert.notEqual(f.app.sendController.timer, null);
    f.app.serialAdapter.onConnectStatusChange(false);
    assert.equal(f.app.sendController.timer, null);
});

test('library add and drop create real views and saved grid steps apply on import', async t => {
    const f = boot(t, config([]));
    f.document.querySelector('[data-add-widget="wave"]').click();
    f.app.workspace.onDrop({ type: 'byte', rect: { x: 0, y: 320, width: 640, height: 300 } });
    assert.equal(f.app.widgets.widgets.size, 2);
    assert.equal(f.get('workspace-empty').hidden, true);
    const next = config([wave('restored')]); next.workspace.step = 40;
    f.app.applyConfig(next); await f.settle();
    assert.equal(f.app.workspace.step, 40);
    assert.equal(f.get('workspace-step').value, '40');
});

test('workspace zoom saves and imports before placing widgets without explicit rectangles', async t => {
    const f = boot(t, config([wave('w1')]));
    f.app.workspace.setZoom(2);
    await f.tick(200);
    assert.equal(JSON.parse(f.storage.get('serialplot_v3_config')).workspace.zoom, 2);
    const next = config([wave('w2')]); next.workspace.zoom = 0.5;
    f.app.applyConfig(next); await f.settle();
    assert.equal(f.app.workspace.zoom, 0.5);
    assert.equal(f.get('workspace-zoom-percent').value, '50');
    f.change('workspace-zoom-percent', '155');
    assert.equal(f.app.workspace.zoom, 1.55);
    f.change('workspace-zoom-percent', '501');
    assert.equal(f.app.workspace.zoom, 1.55);
    assert.equal(f.get('workspace-zoom-percent').value, '155');
    const before = JSON.stringify(f.app.getConfig());
    const bad = f.app.getConfig(); bad.workspace.zoom = 0;
    assert.throws(() => f.app.applyConfig(bad));
    assert.equal(JSON.stringify(f.app.getConfig()), before);
    f.click('workspace-zoom-reset');
    assert.equal(f.app.workspace.zoom, 1);
});

test('workspace toolbar animates exact percentages and restores 100 percent about the viewport center', async t => {
    const initial = config([wave('w1')]);
    initial.workspace.rects.w1 = { x: 0, y: 0, width: 1800, height: 1200 };
    const f = boot(t, initial);
    Object.assign(f.window, { requestAnimationFrame: f.context.requestAnimationFrame,
        cancelAnimationFrame: f.context.cancelAnimationFrame, performance: f.context.performance });
    const viewport = f.get('workspace-viewport'), surface = f.get('workspace-surface');
    viewport.clientWidth = 800; viewport.clientHeight = 600;
    f.app.workspace.refresh();
    viewport.scrollLeft = 200; viewport.scrollTop = 100;

    f.change('workspace-zoom-percent', '153');
    await f.tick(50);
    assert.ok(surface.parentNode.style.transform);
    assert.equal(f.app.workspace.zoom, 1);
    await f.tick(150);
    assert.equal(f.app.workspace.zoom, 1.53);
    assert.equal(f.get('workspace-zoom-percent').value, '153');
    assert.ok(Math.abs(viewport.scrollLeft - 518) < 1e-9);
    assert.ok(Math.abs(viewport.scrollTop - 312) < 1e-9);

    f.click('workspace-zoom-reset');
    await f.tick(50);
    assert.ok(surface.parentNode.style.transform);
    assert.equal(f.app.workspace.zoom, 1.53);
    await f.tick(150);
    assert.equal(f.app.workspace.zoom, 1);
    assert.equal(f.get('workspace-zoom-percent').value, '100');
    assert.ok(Math.abs(viewport.scrollLeft - 200) < 1e-9);
    assert.ok(Math.abs(viewport.scrollTop - 100) < 1e-9);
});

test('zooming a paused workspace redraws its waveform at the new pixel density', t => {
    const f = boot(t, config([wave('w1')])), plotter = f.app.widgets.widgets.get('w1').view;
    plotter.canvas.parentElement.getBoundingClientRect = () => ({ width: 800 * f.app.workspace.zoom,
        height: 400 * f.app.workspace.zoom, left: 0, top: 0 });
    plotter.resize(); f.click('btn-pause');
    const width = plotter.canvas.width, draws = plotter.completedDraws;
    f.app.workspace.setZoom(2);
    assert.equal(plotter.canvas.width, width * 2);
    assert.ok(plotter.completedDraws > draws);
    assert.equal(plotter.width, width);
});

test('both sidebar resizers update their CSS width constraint and stop on pointer release', t => {
    const f = boot(t);
    for (const [handleId, panelId, variable, width, dx, expected] of [
        ['h-resizer', 'sidebar', '--sidebar-w', 268, 100, '368px'],
        ['right-resizer', 'channel-sidebar', '--channel-sidebar-w', 320, -100, '420px']
    ]) {
        f.get(panelId).clientWidth = width;
        f.get(handleId).dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, clientX: 500 });
        f.document.dispatchEvent({ type: 'pointermove', pointerId: 8, clientX: 0 });
        assert.equal(f.get(panelId).style[variable], width + 'px');
        f.document.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 500 + dx });
        assert.equal(f.get(panelId).style[variable], expected);
        f.document.dispatchEvent({ type: 'pointerup', pointerId: 7 });
        f.document.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 900 });
        assert.equal(f.get(panelId).style[variable], expected);
    }
});

test('sidebar controls preserve panel width and scroll position while giving the workspace room', t => {
    const f = boot(t);
    const left = f.get('sidebar'), right = f.get('channel-sidebar');
    left.scrollTop = 42; right.scrollTop = 27;
    left.style.setProperty('--sidebar-w', '355px');
    f.click('workspace-toggle-left');
    assert.equal(f.get('workspace-toggle-left').getAttribute('aria-expanded'), 'false');
    assert.equal(f.get('app-container').classList.contains('left-collapsed'), true);
    f.click('workspace-toggle-right');
    assert.equal(f.get('app-container').classList.contains('right-collapsed'), true);
    f.click('workspace-toggle-left'); f.click('workspace-toggle-right');
    assert.equal(f.get('workspace-toggle-left').getAttribute('aria-expanded'), 'true');
    assert.equal(f.get('workspace-toggle-right').getAttribute('aria-expanded'), 'true');
    assert.equal(left.style['--sidebar-w'], '355px');
    assert.equal(left.scrollTop, 42);
    assert.equal(right.scrollTop, 27);
});

test('workspace help defaults to visible and remembers dismissing across reload and import', async t => {
    const f = boot(t);
    assert.equal(f.get('workspace-help').hidden, false);
    f.click('workspace-help-dismiss');
    assert.equal(f.get('workspace-help').hidden, true);
    assert.equal(f.get('workspace-help-toggle').getAttribute('aria-expanded'), 'false');
    await f.tick(200);
    const saved = JSON.parse(f.storage.get('serialplot_v3_config'));
    assert.equal(saved.uiLayout.helpOpen, false);
    const restored = boot(t, saved);
    assert.equal(restored.get('workspace-help').hidden, true);
    assert.equal(restored.get('workspace-help-toggle').getAttribute('aria-expanded'), 'false');
    restored.click('workspace-help-toggle');
    assert.equal(restored.get('workspace-help').hidden, false);
    restored.app.applyConfig(saved);
    assert.equal(restored.get('workspace-help').hidden, true);
});

test('narrow layout collapses both panels and reopening one keeps the other closed', t => {
    const f = boot(t);
    f.window.innerWidth = 900;
    f.window.dispatchEvent({ type: 'resize' });
    const shell = f.get('app-container');
    assert.equal(shell.classList.contains('compact-layout'), true);
    assert.equal(shell.classList.contains('left-collapsed'), true);
    assert.equal(shell.classList.contains('right-collapsed'), true);
    f.click('workspace-toggle-left');
    assert.equal(shell.classList.contains('left-collapsed'), false);
    f.click('sidebar-close-left');
    assert.equal(shell.classList.contains('left-collapsed'), true);
    f.click('workspace-toggle-left');
    f.click('workspace-toggle-right');
    assert.equal(shell.classList.contains('left-collapsed'), true);
    assert.equal(shell.classList.contains('right-collapsed'), false);
    f.click('sidebar-close-right');
    assert.equal(shell.classList.contains('right-collapsed'), true);
    f.window.innerWidth = 1600;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(shell.classList.contains('compact-layout'), false);
    assert.equal(shell.classList.contains('left-collapsed'), false);
    assert.equal(shell.classList.contains('right-collapsed'), true, 'an explicitly closed panel stays closed');
});

test('widened sidebars trigger compact layout before the workspace becomes unreadable', t => {
    const f = boot(t);
    f.window.innerWidth = 1360;
    f.get('sidebar').style.setProperty('--sidebar-w', '600px');
    f.get('channel-sidebar').style.setProperty('--channel-sidebar-w', '600px');
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(f.get('app-container').classList.contains('compact-layout'), true);
});

test('the shared global sender resizes upward while reserving workspace space and supports cancellation', t => {
    const f = boot(t), sender = f.get('global-send'), handle = f.get('send-resizer');
    assert.ok(handle, 'the global sender needs its own separator');
    f.get('main-display').clientHeight = 620;
    f.get('navigation-panel').clientHeight = 70;
    f.get('workspace-send-resizer').clientHeight = 7;
    sender.clientHeight = 200;
    f.get('monitor-workspace').clientHeight = 400;
    f.get('workspace-toolbar').offsetHeight = 28;
    handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 9, clientY: 600 });
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: 500 });
    assert.equal(sender.style.height, '300px');
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: -1000 });
    assert.equal(sender.style.height, '353px', 'reserve space for the workspace toolbar, page bar, visible help, and upper handle');
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: 1000 });
    assert.equal(sender.style.height, '160px', 'retain room for the four-line input and panel controls');
    f.document.dispatchEvent({ type: 'pointermove', pointerId: 9, clientY: 400 });
    f.document.dispatchEvent({ type: 'pointerup', pointerId: 8 });
    f.document.dispatchEvent({ type: 'pointercancel', pointerId: 9 });
    assert.equal(sender.style.height, '200px');
    assert.equal(f.document.body.style.userSelect, undefined);
    sender.clientHeight = 350; sender.style.height = '350px';
    f.get('main-display').clientHeight = 400;
    f.window.dispatchEvent({ type: 'resize' });
    assert.equal(sender.style.height, '160px', 'a smaller window must reserve the toolbar and visible help');
});

test('importing malformed JSON or overlapping rectangles never destroys the current view', async t => {
    const f = boot(t, config([wave('w1')]));
    const file = f.get('cfg-file-input');
    file.files = [{ text: async () => '{bad' }]; file.dispatchEvent({ type: 'change' }); await f.tick();
    assert.equal(f.app.widgets.widgets.size, 1);
    const bad = config([wave('x'), bytes('y')]);
    bad.workspace.rects = { x: { x: 0, y: 0, width: 300, height: 200 }, y: { x: 0, y: 0, width: 300, height: 200 } };
    file.files = [{ text: async () => JSON.stringify(bad) }]; file.dispatchEvent({ type: 'change' }); await f.tick();
    assert.equal(f.app.widgets.widgets.has('w1'), true);
    assert.equal(f.get('cfg-save-status').hidden, false);
});

test('time navigation uses selected source timestamps and rejects times outside its retained range', async t => {
    const initial = config([wave('w1'), bytes('b1')]); initial.tools = { sourceId: 'w1', referenceId: 'b1' };
    const f = boot(t, initial);
    f.app.widgets.activate('w1');
    f.app.service.receive(Uint8Array.of(1), { timestamp: 1000, arrival: 1 });
    f.app.service.receive(Uint8Array.of(2), { timestamp: 2000, arrival: 2 });
    f.click('btn-pause');
    f.change('nav-jump-mode', 'relative'); f.get('nav-jump-relative').value = '1';
    assert.equal(f.app.tools.jumpToTime(), true);
    assert.equal(f.app.widgets.widgets.get('w1').view.currentFrameIndex(), 1);
    f.get('nav-jump-relative').value = '20';
    assert.equal(f.app.tools.jumpToTime(), false);
    assert.equal(f.app.widgets.widgets.get('w1').view.currentFrameIndex(), 1);
});

test('a large export cancelled by source deletion at the file picker never opens a writable stream', async t => {
    const initial = config([bytes('b1', { captureMode: 'text', textBoundary: 'lf' })]); initial.global.maxPoints = '60000';
    const f = boot(t, initial);
    f.app.serialAdapter.onDataCallback(new Uint8Array(50001).fill(10));
    f.change('export-format', 'binary');
    f.change('export-source', 'b1');
    let opened = false;
    f.window.showSaveFilePicker = async () => {
        f.app.widgets.remove('b1');
        return { createWritable() { opened = true; } };
    };
    assert.equal(await f.app.exportData(), false);
    assert.equal(opened, false);
    assert.equal(f.get('export-source').value, '');
});

test('activating another wave does not cancel a snapshot export from the first widget', async t => {
    const initial = config([wave('w1'), wave('w2')]); initial.global.maxPoints = '60000';
    const f = boot(t, initial);
    f.app.serialAdapter.onDataCallback(new Uint8Array(50001).fill(7));
    f.app.widgets.activate('w2'); f.app.widgets.setChannelVisible(0, true);
    f.app.widgets.activate('w1');
    f.app.widgets.setChannelVisible(0, true);
    let writes = 0, aborts = 0, closes = 0;
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    f.window.showSaveFilePicker = async () => ({ async createWritable() { return {
        async write() { if (++writes === 3) await hold; f.app.widgets.activate('w2'); },
        async abort() { aborts++; }, async close() { closes++; }
    }; } });
    const pending = f.app.exportWidgetData();
    for (let i = 0; i < 100 && writes < 3; i++) await f.tick(1);
    const progress = f.get('history-rebuild-progress');
    try {
        assert.equal(progress.hidden, false);
        assert.ok(progress.querySelector('progress').value >= 0);
        assert.match(progress.children[0].children[1].children[1].textContent, /50[,.]?001 条/);
    } finally { release(); }
    for (let i = 0; i < 100 && !closes; i++) await f.tick(1);
    assert.equal(await pending, true);
    assert.ok(writes > 1); assert.equal(aborts, 0); assert.equal(closes, 1);
    assert.equal(progress.hidden, true);
    assert.equal(f.get('widget-export-format').value, 'csv');
    assert.equal(f.get('btn-widget-export').disabled, false);
    assert.equal(f.app.getConfig().tools.widgetExport.format, 'csv');
});
