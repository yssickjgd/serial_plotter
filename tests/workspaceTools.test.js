const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameBuffer } = require('../frameBuffer');
const { SynchronizedFrames } = require('../engineFrames');
const { WorkspaceTools } = require('../workspaceTools');

function element(tag = 'div') {
    const listeners = new Map();
    const attributes = new Map();
    return { tagName: tag.toUpperCase(), style: {}, value: '', checked: true, hidden: false, disabled: false, children: [],
        get textContent() { return (this.text ?? '') + this.children.map(child => child.textContent).join(''); },
        set textContent(value) { this.text = value; this.children = []; },
        classList: { add() {}, remove() {} },
        append(...nodes) { nodes.forEach(node => this.appendChild(node)); }, appendChild(node) { this.children.push(node); node.parentElement = this; },
        replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
        contains(target) { return target === this || this.children.some(child => child.contains(target)); },
        setAttribute(name, value) { attributes.set(name, value); }, getAttribute(name) { return attributes.get(name); }, querySelector() { return null; },
        getBoundingClientRect() { return {}; }, focus() {},
        addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
        removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
        dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event); },
        fire(name) { this.dispatchEvent({ type: name, target: this }); }
    };
}
function widget(id, values, { type = 'wave', offset = 0, settings = {}, timestamps } = {}) {
    const frames = new FrameBuffer(1, Math.max(5, values.length));
    values.forEach((value, index) => frames.append([value], Uint8Array.of(value), '', index + 1,
        timestamps?.[index] ?? 10000 + index * 1000, { byteOffset: offset + index, endByte: offset + index + 1 }));
    const view = { reference: offset, jumps: [], navigationMarkers: { timeOrder: null },
        getReferenceByteOffset() { return this.reference; }, jumpToByteOffset(value) { this.jumps.push(value); return true; },
        setSearchResults(matches, current) { this.matches = matches; this.current = current; },
        setNavigationMarkers(markers) { this.navigationMarkers = markers; },
        setNavigationColors(colors) { this.colors = colors; },
        setDisplayOptions(options) { this.displayOptions = { ...this.displayOptions, ...options }; } };
    return { id, type, title: id, source: { frames, generation: 0 }, view,
        settings: { captureMode: 'number', channels: [], ...settings } };
}
function fixture(widgets, options = {}) {
    const elements = new Map();
    const document = { ...element(), createElement: element, getElementById(id) {
        if (!elements.has(id)) elements.set(id, element()); return elements.get(id);
    } };
    const origin = document.getElementById('monitor-search-origin');
    origin.tagName = 'SELECT'; origin.id = 'monitor-search-origin';
    element().append(origin);
    document.getElementById('monitor-search-channel').append(document.getElementById('monitor-search-channel-toggle'),
        document.getElementById('monitor-search-channel-options'));
    document.getElementById('nav-jump-mode').value = 'relative';
    document.getElementById('nav-jump-relative').value = '0';
    const service = { paused: true, epoch: 0 }, map = new Map(widgets.map(w => [w.id, w]));
    let activeId = null;
    const tools = new WorkspaceTools({ document, service, getWidgets: () => map, getActiveWidget: () => map.get(activeId), ...options });
    const activate = id => { activeId = id; tools.syncSources(); };
    const select = (sourceId, referenceId = sourceId) => {
        activeId = sourceId; tools.syncSources({ referenceId });
    };
    return { tools, document, service, map, select, activate, el: id => document.getElementById(id) };
}

test('search and time navigation explain what is preventing use and clear the hint when ready', () => {
    const wave = widget('wave', [1]);
    let ready = true;
    const f = fixture([wave], { canNavigate: () => ready });
    const hint = f.el('nav-tools-availability'), query = f.el('monitor-search-query');
    assert.match(hint.textContent, /选择.*控件/);
    f.select('wave');
    assert.equal(hint.textContent, '');
    f.service.paused = false; f.tools.syncPaused();
    assert.equal(query.disabled, true);
    assert.match(hint.textContent, /暂停捕获/);
    f.service.paused = true; ready = false; f.tools.syncPaused();
    assert.match(hint.textContent, /处理暂停前收到/);
    ready = true; wave.source.rebuilding = true; f.tools.syncPaused();
    assert.match(hint.textContent, /重建/);
    wave.source.rebuilding = false; f.tools.syncPaused();
    assert.equal(hint.textContent, '');
    assert.equal(query.disabled, false);
    f.tools.dispose();
});

test('large unordered time jumps report scanned records and cancel without moving the view', async () => {
    const length = 9000, timestamps = Array.from({ length }, (_, index) => 10000 + index);
    [timestamps[30], timestamps[8000]] = [timestamps[8000], timestamps[30]];
    const source = widget('wave', new Array(length).fill(1), { timestamps });
    const progress = [], f = fixture([source], { onTimeProgress: value => progress.push(value) });
    f.select('wave'); f.el('nav-jump-relative').value = '8';
    const cancelled = f.tools.jumpToTime();
    assert.equal(progress[0]?.total, length);
    f.tools.invalidate();
    assert.equal(await cancelled, false);
    assert.equal(progress.at(-1), null);
    assert.deepEqual(source.view.jumps, []);
    assert.equal(await f.tools.jumpToTime(), true);
    assert.deepEqual(source.view.jumps, [30]);
    assert.ok(progress.some(value => value?.done > 0 && value.done < length));
    assert.equal(progress.at(-1), null);
    f.tools.dispose();
});

test('large ordered time jumps find a sample without scanning the retained history', () => {
    const source = widget('wave', new Array(9000).fill(1));
    const frames = source.source.frames, read = frames.timestampAt.bind(frames);
    let reads = 0; frames.timestampAt = index => { reads++; return read(index); };
    const f = fixture([source]); f.select('wave'); f.el('nav-jump-relative').value = '1000';
    assert.equal(f.tools.jumpToTime(), true);
    assert.deepEqual(source.view.jumps, [1000]);
    assert.ok(reads < 30);
    f.tools.dispose();
});

test('numeric parser gaps cannot create search markers or jumps', async () => {
    const byte = widget('byte', [0, 0, 0, 0, 0, 7, 0, 0, 0, 0, 0], { type: 'byte', settings: { captureMode: 'hex' } });
    const wave = widget('wave', [1]);
    wave.source.frames.append([2], Uint8Array.of(2), '', 2, 11000, { byteOffset: 10, endByte: 11 });
    const f = fixture([byte, wave]); f.select('byte'); f.el('monitor-search-query').value = '07';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(wave.view.navigationMarkers.matches, []);
    assert.deepEqual(wave.view.jumps, []);
    assert.match(f.el('monitor-search-status').textContent, /wave/);
    f.tools.matches = [{ startByte: 0, endByte: 11 }]; f.tools._publish();
    assert.deepEqual(wave.view.navigationMarkers.matches, [], 'a spanning hit cannot bridge an uncovered gap');
});

test('view navigation rejection is reported without publishing a time marker', () => {
    const source = widget('source', [1]), rejecting = widget('rejecting', [1]);
    rejecting.view.jumpToByteOffset = () => false;
    const f = fixture([source, rejecting]); f.select('source');
    assert.equal(f.tools.jumpToTime(), true);
    assert.equal(rejecting.view.navigationMarkers.timeOrder, null);
    assert.match(f.el('nav-jump-status').textContent, /rejecting/);
});

test('nonmonotonic timestamps keep the first sample origin and allow every retained absolute time', () => {
    const source = widget('source', [1, 2, 3], { timestamps: [10000, 5000, 11000] });
    const f = fixture([source]); f.select('source');
    assert.equal(f.tools.jumpToTime(), true); assert.deepEqual(source.view.jumps, [0]);
    f.el('nav-jump-mode').value = 'absolute';
    f.el('nav-jump-absolute').value = new Date(5000).toISOString();
    assert.equal(f.tools.jumpToTime(), true); assert.deepEqual(source.view.jumps, [0, 1]);
    f.el('nav-jump-absolute').value = new Date(12000).toISOString();
    assert.equal(f.tools.jumpToTime(), false);
});

test('source and default nearest reference follow activation and no active widget disables navigation', () => {
    const f = fixture([widget('a', [1]), widget('b', [2])]);
    assert.deepEqual(f.tools.serialize(), { referenceId: null });
    f.select('a', 'b');
    f.activate('b');
    assert.equal(f.tools.sourceId, 'b');
    f.activate('a');
    f.map.delete('a'); f.tools.syncSources();
    assert.deepEqual(f.tools.serialize(), { referenceId: null });
    assert.equal(f.tools.sourceId, null);
    assert.equal(f.el('nav-jump-button').disabled, true);
    assert.match(f.el('nav-tools-availability').textContent, /选择.*控件/);
    f.map.set('c', widget('c', [3])); f.tools.syncSources();
    assert.equal(f.tools.sourceId, null);
});

test('activation only repaints search markers when clearing existing matches', async () => {
    const a = widget('a', [7, 0]), b = widget('b', [7, 0]), byte = widget('byte', [7, 0], { type: 'byte' });
    const f = fixture([a, b, byte]);
    const navigationUpdates = [];
    for (const entry of [a, b, byte]) {
        const method = entry === byte ? 'setSearchResults' : 'setNavigationMarkers';
        const apply = entry.view[method].bind(entry.view);
        entry.view[method] = (...args) => { navigationUpdates.push(entry.id); apply(...args); };
    }
    f.activate('a'); f.activate('b');
    assert.deepEqual(navigationUpdates, [], 'switching controls with no matches leaves the views alone');
    assert.equal(f.tools.jumpToTime(), true);
    const timeOrder = a.view.navigationMarkers.timeOrder;
    assert.ok(Number.isFinite(timeOrder));
    f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.equal(a.view.navigationMarkers.matches.length, 1);
    assert.equal(byte.view.matches.length, 1);

    navigationUpdates.length = 0;
    f.activate('a'); f.activate('b');
    assert.deepEqual(navigationUpdates, ['a', 'b', 'byte'], 'actual markers are cleared once');
    assert.equal(a.view.navigationMarkers.timeOrder, timeOrder);
    assert.deepEqual(a.view.navigationMarkers.matches, []);
    assert.deepEqual(byte.view.matches, []);
    f.tools.dispose();
});

test('nearest search immediately uses the active widget without choosing a placeholder', async () => {
    const a = widget('a', [7, 0, 7]), b = widget('b', [7, 0, 7]);
    b.view.reference = 2;
    const f = fixture([a, b]); f.activate('a'); f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.equal(f.tools.matches[f.tools.currentMatch].startByte, 0);
    assert.equal(f.el('monitor-search-origin').value, 'a');
    assert.ok(f.el('monitor-search-origin').children.every(option => option.value));
    f.select('a', 'b'); await f.tools.requestSearch('nearest');
    assert.equal(f.tools.matches[f.tools.currentMatch].startByte, 2, 'another reference may still be chosen manually');
    f.activate('b'); assert.equal(f.tools.referenceId, 'b');
    f.activate('a'); assert.equal(f.el('monitor-search-origin').value, 'a');
    await f.tools.requestSearch('nearest');
    assert.equal(f.tools.matches[f.tools.currentMatch].startByte, 0);
    f.tools.dispose();
});

test('changing active source cancels old asynchronous search and updates search type and latest time', async () => {
    const wave = widget('wave', Array(600).fill(7));
    const byte = widget('byte', [65], { type: 'byte', settings: { captureMode: 'text' }, timestamps: [1234567890123] });
    const f = fixture([wave, byte]); f.select('wave'); f.el('monitor-search-query').value = '7';
    const pending = f.tools.requestSearch('nearest');
    f.activate('byte');
    assert.equal(await pending, false);
    assert.equal(f.tools.sourceId, 'byte');
    assert.equal(f.tools.referenceId, 'byte');
    assert.equal(f.tools.matches.length, 0);
    assert.equal(f.el('monitor-search-tolerance').hidden, true);
    assert.equal(f.el('monitor-search-case-wrap').hidden, false);
    assert.equal(new Date(f.el('nav-jump-absolute').value).getTime(), 1234567890123);
    assert.deepEqual(wave.view.jumps, []);
    f.activate(null);
    assert.equal(await f.tools.requestSearch('nearest'), false);
    assert.equal(f.el('monitor-search-nearest').disabled, true);
});

test('wave search applies instance calibration while a numeric byte source uses raw values', async () => {
    const wave = widget('wave', [2, 5], { settings: { channels: [{ gainEnabled: true, gain: 2, offsetEnabled: true, offset: 1 }] } });
    const byte = { ...widget('byte', []), type: 'byte', source: wave.source };
    const f = fixture([wave, byte]);
    f.select('wave'); f.el('monitor-search-query').value = '5';
    await f.tools.requestSearch('nearest');
    assert.equal(f.tools.matches.length, 1);
    assert.equal(f.tools.matches[0].startByte, 0);
    assert.deepEqual(wave.view.jumps, [0]);
    f.select('byte'); await f.tools.requestSearch('nearest');
    assert.equal(f.tools.matches[0].startByte, 1);
    assert.equal(byte.view.matches[0].channel, 0);
});

test('first direction skips nearest in the requested special direction then cycles normally', async () => {
    const a = widget('a', [7, 0, 7, 0, 7]); a.view.reference = 2;
    const f = fixture([a]); f.select('a'); f.el('monitor-search-query').value = '7';
    await f.tools.requestSearch('prev'); assert.equal(f.tools.currentMatch, 2);
    await f.tools.requestSearch('prev'); assert.equal(f.tools.currentMatch, 1);
    f.tools.invalidate(); await f.tools.requestSearch('next'); assert.equal(f.tools.currentMatch, 0);
    await f.tools.requestSearch('prev'); assert.equal(f.tools.currentMatch, 2);
    a.view.reference = 1; await f.tools.requestSearch('nearest'); assert.equal(f.tools.currentMatch, 0);
});

test('time relative zero is the earliest retained timestamp and targets outside another retained view are skipped', () => {
    const a = widget('a', [1, 2], { offset: 100 }), b = widget('b', [3, 4], { offset: 200 });
    const f = fixture([a, b]); f.select('a');
    assert.equal(f.tools.jumpToTime(), true);
    assert.deepEqual(a.view.jumps, [100]); assert.deepEqual(b.view.jumps, []);
    assert.match(f.el('nav-jump-status').textContent, /保留/);
    f.el('nav-jump-relative').value = '100';
    assert.equal(f.tools.jumpToTime(), false); assert.deepEqual(a.view.jumps, [100]);
});

test('cross-source time jumps honor mapped indexes and keep the receive-time fallback', () => {
    const source = widget('source', [1, 2], { offset: 100 });
    const aligned = widget('aligned', [3, 4], { offset: 200 });
    const missing = widget('missing', [5, 6], { offset: 300 });
    const receive = widget('receive', [7, 8], { offset: 400, timestamps: [10100, 11100] });
    for (const widget of [aligned, missing, receive]) widget.capture = {};
    const f = fixture([source, aligned, missing, receive], {
        getTimeOffset: widget => widget === receive ? -100 : 0,
        getAlignedIndex: ({ target, origin, timestamp, byteOffset, originIndex }) => {
            if (origin !== source || timestamp !== 10000 || byteOffset !== 100 || originIndex !== 0) return;
            if (target === aligned) return 1;
            if (target === missing) return -1;
        }
    });
    f.select('source');

    assert.equal(f.tools.jumpToTime(), true);
    assert.deepEqual(source.view.jumps, [100]);
    assert.deepEqual(aligned.view.jumps, [201]);
    assert.equal(aligned.view.navigationMarkers.timeOrder, 2);
    assert.deepEqual(missing.view.jumps, []);
    assert.deepEqual(receive.view.jumps, [400]);
});

test('search jumps and highlights use the matched origin frame for cross-source alignment', async () => {
    const source = widget('source', [0, 7], { offset: 100 });
    const aligned = widget('aligned', [1, 2], { offset: 200 });
    aligned.capture = {};
    const f = fixture([source, aligned], {
        getAlignedIndex: ({ target, origin, timestamp, byteOffset, originIndex }) => {
            if (target === aligned && origin === source && timestamp === 11000 && byteOffset === 101 && originIndex === 1) return 0;
        }
    });
    f.select('source');
    f.el('monitor-search-query').value = '7';

    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(aligned.view.jumps, [200]);
    assert.equal(aligned.view.navigationMarkers.matches[0].absoluteStartByte, 200);
});

test('cross-source nearest search uses the visible frame of a combined reference with repeated byte offsets', async () => {
    const source = widget('source', [7, 0, 7], { offset: 100 });
    const reference = widget('reference', [1]);
    const refFrames = reference.source.frames;
    refFrames.append([2], Uint8Array.of(2), '', 2, 12000, { byteOffset: 0, endByte: 1 });
    refFrames.multipleSources = true;
    reference.capture = {};
    reference.view.currentFrameIndex = () => 0;
    const f = fixture([source, reference], {
        getAlignedIndex: ({ target, origin, timestamp, byteOffset, originIndex }) => {
            if (target === source && origin === reference && timestamp === 10000 && byteOffset === 0 && originIndex === 0) return 2;
            if (target === source) return -1;
        }
    });
    f.select('source', 'reference');
    f.el('monitor-search-query').value = '7';

    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(source.view.jumps, [102]);
});

test('combined search ranks overlapping byte offsets by aligned sample position', async () => {
    const combined = widget('combined', []);
    combined.capture = {};
    const frames = combined.source.frames;
    frames.multipleSources = true;
    [7, 0, 7, 0, 7].forEach((value, index) => frames.append([value], Uint8Array.of(value), '', index + 1,
        10000 + index * 1000, { byteOffset: 0, endByte: 1 }));
    frames.provenanceAt = (channel, index) => ({ order: index + 1, byteOffset: 0, endByte: 1 });
    frames.resolveFrame = origin => frames.frameAt(origin.order - 1);
    combined.view.jumpToFrame = index => { combined.view.jumps.push(index); return true; };
    const reference = widget('reference', [1], { offset: 100 });
    const f = fixture([combined, reference], {
        getAlignedIndex: ({ target, origin, originIndex }) => {
            if (target === combined && origin === reference && originIndex === 0) return 2;
        }
    });
    f.select('combined', 'reference');
    f.el('monitor-search-query').value = '7';

    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.equal(await f.tools.requestSearch('next'), true);
    assert.equal(await f.tools.requestSearch('prev'), true);
    f.tools.invalidate();
    assert.equal(await f.tools.requestSearch('prev'), true);
    f.tools.invalidate();
    assert.equal(await f.tools.requestSearch('next'), true);
    assert.deepEqual(combined.view.jumps, [2, 4, 2, 4, 0]);
});

test('public tools stay inactive while receiving and default absolute time comes from the chosen source', async () => {
    const f = fixture([widget('a', [1, 2], { timestamps: [1234567890000, 1234567890123] })]);
    f.select('a');
    assert.equal(new Date(f.el('nav-jump-absolute').value).getTime(), 1234567890123);
    f.service.paused = false; f.tools.syncPaused();
    assert.equal(f.el('monitor-search-nearest').disabled, true);
    assert.equal(await f.tools.requestSearch('nearest'), false);
    assert.equal(f.tools.jumpToTime(), false);
});

test('incremental search captures click reference and cancels on epoch changes', async () => {
    const values = Array.from({ length: 600 }, (_, i) => i % 100 === 0 ? 7 : 0);
    const a = widget('a', values); a.view.reference = 200;
    const f = fixture([a]); f.select('a'); f.el('monitor-search-query').value = '7';
    const pending = f.tools.requestSearch('nearest'); a.view.reference = 500;
    await pending; assert.equal(f.tools.matches[f.tools.currentMatch].startByte, 200);
    f.tools.invalidate(); const stale = f.tools.requestSearch('nearest'); f.service.epoch++;
    assert.equal(await stale, false); assert.equal(f.tools.matches.length, 0);
});

test('reference changes reuse search results and removed source cancels pending work', async () => {
    const a = widget('a', [7, 0, 7]), b = widget('b', [7, 0, 7]); b.view.reference = 2;
    const f = fixture([a, b]); f.select('a'); f.el('monitor-search-query').value = '7';
    await f.tools.requestSearch('nearest'); const matches = f.tools.matches;
    f.select('a', 'b'); assert.equal(f.tools.matches, matches);
    await f.tools.requestSearch('nearest'); assert.equal(f.tools.currentMatch, 1);
    f.tools.dispose(); f.el('monitor-search-query').fire('input');
    assert.equal(await f.tools.requestSearch('nearest'), false);
});

test('text byte search maps cross-frame Unicode spans and source colors to each retained view', async () => {
    const byte = widget('byte', [], { type: 'byte', settings: { captureMode: 'text', textEncoding: 'utf-8',
        monitorDisplay: { searchCurrentColor: '#123456', searchMatchColor: '#654321' } } });
    byte.source.frames.appendRaw(Uint8Array.of(0x61, 0xe4, 0xb8), '', 1, 10000, { byteOffset: 100 });
    byte.source.frames.appendRaw(Uint8Array.of(0xad, 0x42), '', 2, 10001, { byteOffset: 103 });
    const wave = widget('wave', [1, 2, 3, 4, 5], { offset: 100 });
    const missing = widget('missing', [1, 2], { offset: 200 });
    byte.view.reference = 100;
    const f = fixture([byte, wave, missing]); f.select('byte');
    f.el('monitor-search-query').value = '中b'; f.el('monitor-search-case-sensitive').checked = false;
    await f.tools.requestSearch('nearest');
    assert.deepEqual(f.tools.matches.map(match => [match.startByte, match.endByte]), [[101, 105]]);
    assert.deepEqual(byte.view.matches.map(match => [match.startByte, match.endByte, match.startOrder, match.endOrder]), [[1, 2, 1, 2]]);
    assert.equal(wave.view.navigationMarkers.matches[0].startOrder, 2);
    assert.equal(wave.view.navigationMarkers.currentMatch, 0);
    assert.deepEqual(wave.view.colors, { current: '#123456', match: '#654321' });
    assert.deepEqual(missing.view.jumps, []);
    assert.deepEqual(missing.view.navigationMarkers.matches, []);
    assert.equal(f.el('monitor-search-channel').hidden, true);
    assert.equal(f.el('monitor-search-case-wrap').hidden, false);
});

test('deleting a pending reference cancels the old request and defaults back to the active widget', async () => {
    const a = widget('a', Array(600).fill(7)), b = widget('b', [7]);
    const f = fixture([a, b]); f.select('a', 'b'); f.el('monitor-search-query').value = '7';
    const pending = f.tools.requestSearch('nearest'); f.map.delete('b'); f.tools.syncSources();
    assert.equal(await pending, false);
    assert.deepEqual(a.view.jumps, []);
    assert.equal(f.tools.serialize().referenceId, 'a');
    assert.equal(await f.tools.requestSearch('nearest'), true);
});

test('a view render failure settles asynchronous search without leaking a pending request', async () => {
    const a = widget('a', Array(600).fill(7));
    const f = fixture([a]); f.select('a'); f.el('monitor-search-query').value = '7';
    const pending = f.tools.requestSearch('nearest');
    const setter = a.view.setNavigationMarkers;
    a.view.setNavigationMarkers = function(markers) {
        if (markers.matches.length) throw new Error('render failed');
        setter.call(this, markers);
    };
    const outcome = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('unsettled'), 50))]);
    assert.equal(outcome, false);
    assert.match(f.el('monitor-search-status').textContent, /render failed/);
});

test('workspace choice menus rank case, prefix, continuous and skipped matches', () => {
    const names = ['a_b_c', 'xABC', 'ABC start', 'middle abc', 'abc zebra', 'abc apple', 'CH'];
    const widgets = names.map((title, index) => Object.assign(widget('plot-' + index, [1]), { title }));
    const source = widgets[0];
    source.source.frames.channelCount = names.length;
    const f = fixture(widgets, { getChannelNames: () => names });
    f.select(source.id);
    const search = (picker, query) => {
        picker.trigger.fire('click');
        picker.filter.value = query;
        picker.filter.fire('input');
    };
    search(f.tools.originPicker, 'abc');
    assert.deepEqual(f.tools.originPicker.rows.children.map(row => row.textContent),
        ['abc apple', 'abc zebra', 'middle abc', 'ABC start', 'xABC', 'a_b_c']);
    f.tools.originPicker.close();
    search(f.tools.channelPicker, 'abc');
    assert.deepEqual(f.tools.channelInputs.map(row => row.channel), [-1, 5, 4, 3, 2, 1, 0]);
    f.tools.channelPicker.filter.value = 'CH1a_b';
    f.tools.channelPicker.filter.fire('input');
    assert.deepEqual(f.tools.channelInputs.map(row => row.channel), [-1, 0]);
    f.tools.channelPicker.filter.value = '7CH';
    f.tools.channelPicker.filter.fire('input');
    assert.deepEqual(f.tools.channelInputs.map(row => row.channel), [-1, 6]);
    f.tools.dispose();
});

test('reference search sorts the full result set before slicing each page', () => {
    const titles = Array.from({ length: 45 }, (_, i) => 'match ' + String(45 - i).padStart(2, '0'));
    const widgets = titles.map(title => widget(title, [1]));
    const f = fixture(widgets);
    f.activate(widgets[0].id);
    const picker = f.tools.originPicker;
    picker.trigger.fire('click');
    picker.filter.value = 'match'; picker.filter.fire('input');
    assert.equal(picker.rows.children[0].textContent, 'match 01');
    assert.equal(picker.rows.children.at(-1).textContent, 'match 40');
    picker.next.fire('click');
    assert.equal(picker.rows.children[0].textContent, 'match 41');
    assert.equal(picker.rows.children.at(-1).textContent, 'match 45');
    f.tools.dispose();
});

test('search channel buttons page through 65535 channels and preserve checks across filtering and paging', () => {
    const source = widget('large', [1]); source.source.frames.channelCount = 65535;
    const f = fixture([source]);
    f.service.channelNames = Array.from({ length: 65535 }, (_, index) => index === 65534 ? '末通道' : 'CH' + (index + 1));
    f.select('large');
    const picker = f.tools.channelPicker;
    picker.trigger.fire('click');
    assert.equal(picker.popup.hidden, false);
    assert.equal(f.tools.channelInputs.length, 41);
    assert.equal(picker.previous.disabled, true);
    assert.equal(picker.next.disabled, false);
    assert.deepEqual(picker.summary.textContent.match(/\d+/g), ['1', '40', '65535']);
    picker.filter.value = 'ch000'; picker.filter.fire('input');
    assert.equal(f.tools.channelInputs[1]?.channel, 0);
    picker.filter.value = '末通道'; picker.filter.fire('input');
    const target = f.tools.channelInputs.find(row => row.channel === 65534);
    assert.equal(picker.rows.children[1].textContent, 'CH65535 · 末通道');
    target.input.checked = true; target.input.fire('change');
    assert.equal(picker.previous.disabled, true);
    assert.equal(picker.next.disabled, true);
    picker.filter.value = ''; picker.filter.fire('input');
    picker.next.fire('click');
    assert.deepEqual(picker.summary.textContent.match(/\d+/g), ['41', '80', '65535']);
    assert.deepEqual([...f.tools.selectedChannels], [65534]);
    assert.match(f.el('monitor-search-channel-toggle').textContent, /CH65535/);
    const secondPage = f.tools.channelInputs.find(row => row.channel === 40);
    secondPage.input.checked = true; secondPage.input.fire('change');
    picker.previous.fire('click');
    assert.equal(f.tools.channelInputs[1].channel, 0);
    picker.next.fire('click');
    assert.equal(f.tools.channelInputs[1].input.checked, true);
    picker.filter.value = 'CH65535'; picker.filter.fire('input');
    assert.equal(f.tools.channelInputs[1].input.checked, true);
    assert.deepEqual([...f.tools.selectedChannels], [65534, 40]);
    assert.equal(picker.popup.hidden, false, 'selecting a channel leaves the multiple-choice menu open');
    picker.filter.value = ''; picker.filter.fire('input');
    f.service.paused = false; f.tools.syncPaused();
    assert.equal(picker.popup.hidden, true);
    assert.equal(picker.filter.disabled, true);
    assert.equal(picker.next.disabled, true);
    f.service.paused = true; f.tools.syncPaused();
    assert.equal(picker.filter.disabled, false);
    assert.equal(picker.next.disabled, false);
    f.tools.dispose();
    picker.next.fire('click');
    assert.equal(f.tools.channelInputs[1].channel, 0);
});

test('engine numeric sources use scalar search while Raw_Data selects Hex search for every widget', async () => {
    const source = widget('engine', [7], { type: 'byte', settings: { captureMode: 'engine' } }); source.source.kind = 'numeric';
    const f = fixture([source]); f.service.dataEngine = { mode: 'Data_Array' }; f.select('engine');
    assert.equal(f.tools._kind(), 'number'); f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    f.service.dataEngine.mode = 'Raw_Data'; f.tools.syncSources();
    assert.equal(f.tools._kind(), 'hex');
    assert.equal(f.el('monitor-search-channel').hidden, true);
    f.tools.dispose();
});

test('protocol field searches preserve exact64 and text paths and map source byte spans to other widgets', async () => {
    const { Protocol } = require('../protocolEngine');
    const compiled = Protocol.compile({ id: 'search', framing: { fixedLength: 12 }, payloadOffset: 0,
        messages: [{ id: 'state', command: 1, fields: [{ name: 'clock', type: 'uint64' }, { name: 'label', type: 'string', length: 4 }] }] });
    const source = widget('protocol', [], { type: 'byte', settings: { captureMode: 'engine' } }); source.source.kind = 'protocol';
    source.source.frames.appendRaw(Protocol.encode(compiled, 'state', { clock: 9007199254740993n, label: '温' }), '', 1, 1000, { byteOffset: 100 });
    source.source.decodeRecord = index => Protocol.decode(source.source.frames.rawBytesAt(index), compiled);
    source.view.reference = 100;
    const raw = widget('raw', Array(12).fill(0), { type: 'byte', offset: 100, settings: { captureMode: 'hex' } });
    const f = fixture([source, raw]); f.select('protocol');
    const controls = f.tools.protocolControls;
    assert.equal(controls.host.hidden, false);
    controls.kind.value = 'integer64'; controls.kind.fire('change'); controls.path.value = 'clock'; controls.path.fire('input');
    f.el('monitor-search-query').value = '9007199254740993';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(f.tools.matches.map(match => [match.path, match.startByte, match.endByte]), [['clock', 100, 108]]);
    assert.equal(raw.view.matches[0].absoluteStartByte, 100);
    assert.equal(raw.view.matches[0].absoluteEndByte, 108);
    controls.kind.value = 'text'; controls.kind.fire('change'); controls.path.value = 'label'; controls.path.fire('input');
    f.el('monitor-search-query').value = '温';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(f.tools.matches.map(match => [match.path, match.startByte, match.endByte]), [['label', 108, 112]]);
    f.tools.dispose();
});

test('workspace search adds decoded structure paths to manual filters and ignores an old async source', async t => {
    const { Protocol } = require('../protocolEngine');
    const compile = name => Protocol.compile({ id: name, framing: { fixedLength: 1 }, messages: [{ id: 'sample', fields: [
        { name, type: 'struct', fields: [{ name: 'value', type: 'uint8' }] }
    ] }] });
    const withField = (name, count = 1) => {
        const source = widget(name, Array(count).fill(7), { type: 'byte', settings: { captureMode: 'engine' } });
        const compiled = compile(name);
        source.source.kind = 'protocol';
        source.source.decodeRecord = index => Protocol.decode(source.source.frames.rawBytesAt(index), compiled);
        return source;
    };
    const old = withField('old', 20), current = withField('current');
    let resolveOld;
    const pending = new Promise(resolve => { resolveOld = resolve; }), oldRequests = [];
    old.source.requestDecodeRecord = index => { oldRequests.push(index); return pending; };
    const f = fixture([old, current]); t.after(() => f.tools.dispose());
    f.select('old');
    const { picker, path } = f.tools.protocolControls;
    assert.ok(picker, 'search has a separate picker beside the editable path filter');
    assert.deepEqual(oldRequests, []);
    picker.trigger.fire('click');
    assert.deepEqual(oldRequests, [19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    f.select('current');
    picker.trigger.fire('click');
    resolveOld(old.source.decodeRecord(0));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(picker.rows.children.map(row => row.getAttribute('data-choice-folder')), ['current']);
    picker.rows.children[0].fire('click');
    path.value = 'manual.path'; path.fire('input');
    picker.rows.children.find(row => row.children[0].value === 'current').children[0].fire('click');
    assert.equal(path.value, 'manual.path, current');
    f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.deepEqual(f.tools.matches.map(match => match.path), ['current.value']);
});

test('synchronized held-value matches locate each channel origin instead of the most recent unrelated packet', async () => {
    const source = widget('sync', [7, 7], { offset: 200 });
    source.source.frames.provenanceAt = (channel, index) => ({ order: 10, byteOffset: 100, endByte: 104 });
    source.view.jumpToFrame = index => { source.view.sampleJump = index; return true; };
    const raw = widget('raw', [0, 0, 0, 0], { type: 'byte', offset: 100, settings: { captureMode: 'hex' } });
    raw.source.frames.orderAt = index => index + 10;
    const f = fixture([source, raw]); f.service.dataEngine = { recordsSource: raw.source };
    f.select('sync'); f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.equal(f.tools.matches[0].startByte, 100);
    assert.equal(source.view.sampleJump, 0);
    assert.deepEqual(raw.view.jumps, [100]);
    assert.equal(source.view.navigationMarkers.matches[0].startOrder, source.source.frames.orderAt(0));
    f.tools.dispose();
});

test('synchronized value matches report evicted source packets without jumping to unrelated retained bytes', async () => {
    const source = widget('sync', [7], { offset: 200 });
    source.source.frames.provenanceAt = () => ({ order: 10, byteOffset: 100, endByte: 104 });
    const raw = widget('raw', [0], { type: 'byte', offset: 200, settings: { captureMode: 'hex' } });
    raw.source.frames.orderAt = () => 20;
    const f = fixture([source, raw]); f.service.dataEngine = { recordsSource: raw.source };
    f.select('sync'); f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), false);
    assert.equal(f.tools.matches.length, 1, 'the held value remains a match even after its packet is evicted');
    assert.match(f.el('monitor-search-status').textContent, /源消息.*保留/);
    assert.deepEqual(raw.view.jumps, []);
    f.tools.dispose();
});

test('synchronized formula searches navigate the referenced input packet and report its actual eviction', async () => {
    const source = widget('sync', []), raw = widget('raw', [], { type: 'byte', settings: { captureMode: 'hex' } });
    const records = new FrameBuffer(1, 5);
    records.appendRaw(Uint8Array.of(1, 2, 3, 4), '', 10, 1000, { byteOffset: 100, endByte: 104 });
    records.appendRaw(Uint8Array.of(5, 6, 7, 8), '', 20, 1000.3, { byteOffset: 200, endByte: 204 });
    raw.source.frames = records;
    const sync = new SynchronizedFrames(2, 10, { definitions: [{ number: 3, type: 'formula', expression: 'CH1*2' },
        { number: 4, type: 'formula', expression: 'CH3+CH2' }], resolveFrame: origin => {
        const index = records.indexAtOrAfterOrder(origin.order);
        return index >= 0 && records.orderAt(index) === origin.order ? records.frameAt(index) : null;
    } });
    sync.ingest(1000, new Map([[0, 2]]), { order: 10, byteOffset: 100, endByte: 104 });
    sync.ingest(1000.3, new Map([[1, 3]]), { order: 20, byteOffset: 200, endByte: 204 }); sync.advance(1001);
    source.source.frames = sync; source.view.jumpToFrame = index => { source.view.sampleJump = index; return true; };
    const f = fixture([source, raw]); f.service.dataEngine = { recordsSource: raw.source };
    f.select('sync'); f.tools.selectedChannels = new Set([2]); f.el('monitor-search-query').value = '4';
    assert.equal(await f.tools.requestSearch('nearest'), true);
    assert.equal(f.tools.matches[0].provenance.byteOffset, 100); assert.deepEqual(raw.view.jumps, [100]);
    records.discardOldest(1); f.tools.invalidate();
    assert.equal(await f.tools.requestSearch('nearest'), false); assert.equal(f.tools.matches[0].unretained, true);
    assert.deepEqual(raw.view.jumps, [100]); assert.match(f.el('monitor-search-status').textContent, /源消息.*保留/);
    f.tools.selectedChannels = new Set([3]); f.el('monitor-search-query').value = '7';
    assert.equal(await f.tools.requestSearch('nearest'), true); assert.equal(f.tools.matches[0].startByte, 200);
    f.tools.dispose();
});

test('a constant-only formula search never invents a source packet from the sampling boundary', async () => {
    const source = widget('sync', []), raw = widget('raw', [1], { type: 'byte', offset: 100, settings: { captureMode: 'hex' } });
    const sync = new SynchronizedFrames(1, 10, { definitions: [{ number: 2, type: 'formula', expression: '5' }] });
    sync.ingest(0, new Map([[0, 1]]), { order: 1, byteOffset: 100, endByte: 101 }); source.source.frames = sync;
    const f = fixture([source, raw]); f.service.dataEngine = { recordsSource: raw.source };
    f.select('sync'); f.tools.selectedChannels = new Set([1]); f.el('monitor-search-query').value = '5';
    assert.equal(await f.tools.requestSearch('nearest'), false); assert.deepEqual(raw.view.jumps, []);
    assert.match(f.el('monitor-search-status').textContent, /没有关联源消息/); f.tools.dispose();
});
