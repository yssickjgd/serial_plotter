const test = require('node:test');
const assert = require('node:assert/strict');
const { PresentationLatency } = require('../presentationLatency');

const widget = { id: 'euler', title: 'euler' };
const progress = (ready, painted, options = {}) => ({
    active: true, queued: true, epoch: 1, ...options,
    tracks: [{ id: 'yaw', ready, painted }]
});

test('only a newer ready result waiting for two observations qualifies for promotion', () => {
    const monitor = new PresentationLatency();
    monitor.setMode('auto');
    monitor.observe(widget, progress(12, 10), 0);
    monitor.observe(widget, progress(20, 10), 250);
    assert.equal(monitor.isPromoted(widget), false);
    monitor.observe(widget, progress(30, 10), 500);
    assert.equal(monitor.isPromoted(widget), true);
    assert.equal(monitor.summary(500)[0].waitingMs, 500);
    monitor.observe(widget, progress(30, 30), 750);
    assert.equal(monitor.isPromoted(widget), false, 'do not promote a caught-up drawing');
    monitor.observe(widget, progress(30, 30), 1000);
    monitor.observe(widget, progress(30, 30), 1250);
    assert.deepEqual(monitor.events().filter(event => event.kind.startsWith('priority')).map(event => event.kind),
        ['priority-up', 'priority-down']);
});

test('pausing and a new capture generation discard the old pending result and sample window', () => {
    const monitor = new PresentationLatency();
    monitor.setMode('auto');
    for (const now of [0, 250, 500]) monitor.observe(widget, progress(12, 10), now);
    monitor.observe(widget, progress(12, 10, { active: false, status: 'paused' }), 750);
    assert.equal(monitor.isPromoted(widget), false);
    monitor.observe(widget, progress(2, 1, { epoch: 2 }), 1000);
    assert.equal(monitor.summary(1000)[0].waitingMs, 0);
    monitor.observe(widget, progress(2, 1, { epoch: 2 }), 1250);
    assert.equal(monitor.isPromoted(widget), false);
});

test('monitor-only mode tracks stalls and repeated paints count a single effective update', () => {
    const monitor = new PresentationLatency();
    monitor.observe(widget, progress(1, 0), 0);
    monitor.observe(widget, progress(2, 0), 250);
    monitor.observe(widget, progress(3, 0), 500);
    monitor.painted(widget, progress(3, 3), 700);
    monitor.painted(widget, progress(3, 3), 750);
    const [row] = monitor.summary(1000);
    assert.equal(monitor.isPromoted(widget), false);
    assert.equal(row.maxWaitMs, 700);
    assert.equal(row.updates, 1);
    assert.equal(row.drawDelayMs, 700);
});

test('work without a ready result cannot qualify and unaligned clocks are omitted', () => {
    const monitor = new PresentationLatency();
    monitor.setMode('auto');
    for (const now of [0, 250, 500, 750, 1000]) {
        monitor.observe(widget, progress(undefined, 1, { status: 'analysis' }), now);
    }
    assert.equal(monitor.summary(1000)[0].status, 'analysis');
    assert.equal(monitor.isPromoted(widget), false);
    const sample = progress(2, 2, { wallNow: 1_800_000_000_000 });
    sample.tracks[0].paintedAt = 132;
    monitor.painted(widget, sample, 1250, 3, 1200);
    const [row] = monitor.summary(1250);
    assert.equal(row.queueDelayMs, 47);
    assert.equal(row.drawDelayMs, 50);
    assert.equal(row.endToEndMs, null);
});

test('the event log retains only the newest stage changes in chronological order', () => {
    const monitor = new PresentationLatency();
    for (let now = 0; now < 2050; now++)
        monitor.observe(widget, progress(1, 1, { status: now % 2 ? 'paused' : 'current' }), now);
    const events = monitor.events();
    assert.equal(events.length, 2048);
    assert.equal(events[0].at, 2);
    assert.equal(events.at(-1).at, 2049);
});
