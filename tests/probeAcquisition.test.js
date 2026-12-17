const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { setImmediate: turn } = require('node:timers/promises');
const test = require('node:test');
const { NodeCapture } = require('../backend/node_capture.cjs');

const open = (...args) => require('../backend/probe/acquisition.cjs').openProbeAcquisition(...args);
const RAM = 0x20000000;
const SNAPSHOT = RAM + 0x1000;
const FRAME_BYTES = 108;
const HEAD_BYTES = 48;

function clock() {
    let now = 0;
    let next;
    return {
        options: {
            now: () => now,
            timeOrigin: 1000,
            sleep: (delay, signal) => new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                next = { delay, resolve };
            })
        },
        spend: ms => { now += ms; },
        get waitMs() { return next?.delay; },
        async wake(ms) {
            assert.ok(next, 'the acquisition loop is waiting');
            const { resolve, delay } = next;
            next = undefined;
            now += ms ?? delay;
            resolve();
            await turn();
        }
    };
}

async function acquire(t, settings, read, info, close = () => {}, options) {
    const scheduler = clock();
    const batches = [];
    const statuses = [];
    const handle = await open(settings, {
        onSamples: batch => batches.push(batch),
        onStatus: (event, message) => statuses.push([event, message])
    }, {
        ...scheduler.options,
        ...options,
        openProbe: async () => ({ read: (address, length) => read(address, length, scheduler), info, close })
    });
    t.after(() => handle.close());
    return { scheduler, handle, batches, statuses };
}

test('direct capture coalesces adjacent variables, honors read boundaries, and retains channel order', async t => {
    const memory = Buffer.alloc(0x420);
    Buffer.from([0, 0, 0xc0, 0x3f, 0x34, 0x12, 0xef]).copy(memory, 0x3fc);
    memory[0x410] = 0xfe;
    memory.writeDoubleLE(9.125, 0x411);
    const { scheduler, batches } = await acquire(t, {
        probeMode: 'direct', probeVariables: [
            { name: 'last', address: RAM + 0x410, type: 'int8' },
            { name: 'first', address: RAM + 0x3fc, type: 'float32' },
            { name: 'crosses', address: RAM + 0x3fe, type: 'uint32' },
            { name: 'middle', address: RAM + 0x400, type: 'int16' },
            { name: 'byte', address: RAM + 0x402, type: 'uint8' },
            { name: 'double', address: RAM + 0x411, type: 'float64' }
        ]
    }, (address, length, time) => {
        time.spend(0.125);
        return memory.subarray(address - RAM, address - RAM + length);
    }, { maxReadBytes: 6 });
    await scheduler.wake();
    const sample = batches[0];
    assert.deepEqual(Array.from(sample.values), [-2, 1.5, 0x12343fc0, 4660, 239, 9.125]);
    assert.deepEqual(sample.timing.blocks, [
        { address: RAM + 0x3fc, length: 4, startedAt: 1000, completedAt: 1000.125 },
        { address: RAM + 0x400, length: 3, startedAt: 1000.125, completedAt: 1000.25 },
        { address: RAM + 0x410, length: 6, startedAt: 1000.25, completedAt: 1000.375 },
        { address: RAM + 0x416, length: 3, startedAt: 1000.375, completedAt: 1000.5 }
    ]);
    assert.deepEqual(Array.from(sample.timestamps), [1000.25]);
    assert.equal(sample.clock, 'host-observation');
    assert.equal(sample.timing.consistency, 'unknown');
});

test('direct capture skips expired slots and omits entire failed groups', async t => {
    let calls = 0;
    const { scheduler, batches, handle } = await acquire(t, {
        probeMode: 'direct', probeEndian: 'big', probeVariables: [
            { address: RAM, type: 'int16' }, { address: RAM + 12, type: 'int16' }
        ]
    }, (address, length, time) => {
        if (++calls === 2) {
            time.spend(3.25);
            throw new Error('missed read');
        }
        return Buffer.from([0xff, 0x02]);
    });
    await scheduler.wake();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].first, 3);
    assert.equal(batches[0].discontinuity, true);
    assert.equal(batches[0].droppedFrames, 3);
    assert.deepEqual(Array.from(batches[0].values), [-254, -254]);
    assert.deepEqual(Array.from(batches[0].timestamps), [1003.25]);
    assert.equal(handle.captureDiagnostics().missedSlots, 2);
    assert.equal(handle.captureDiagnostics().readErrors, 1);
    await scheduler.wake();
    assert.equal(batches[1].first, 4);
    assert.equal(batches[1].discontinuity, false);
    assert.equal(batches[1].droppedFrames, 0);
});

test('direct capture validates the whole scalar against the configured RAM ranges before reading', async () => {
    let reading = false;
    await assert.rejects(open({
        probeMode: 'direct', probeRamRanges: [{ start: RAM, end: RAM + 4 }],
        probeVariables: [{ address: RAM + 2, type: 'float32' }]
    }, {}, { openProbe: async () => ({ read: () => { reading = true; }, close() {} }) }), /RAM/i);
    assert.equal(reading, false);
});

test('a terminal probe read error closes the transport and reports disconnect', async t => {
    let closed = 0;
    const { scheduler, batches, handle, statuses } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'int16' }]
    }, () => { throw Object.assign(new Error('lost adapter'), { code: 'PROBE_DISCONNECTED' }); }, {}, () => { closed++; });
    await scheduler.wake();
    await handle.close();
    assert.equal(closed, 1);
    assert.deepEqual(batches, []);
    assert.deepEqual(statuses, [['connected', null], ['error', 'lost adapter'], ['disconnected', null]]);
});

test('direct capture drops rejected groups, recovers on success, and disconnects after sustained rejections', async t => {
    const rejected = Object.assign(new Error('memory read rejected'), { code: 'PROBE_READ_REJECTED' });
    let rejectRead = true;
    const { scheduler, batches, handle, statuses } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }]
    }, () => {
        if (rejectRead) throw rejected;
        return Buffer.of(12);
    });
    for (let group = 0; group < 7; group++) await scheduler.wake();
    assert.deepEqual(batches, []);
    rejectRead = false;
    await scheduler.wake();
    assert.equal(batches[0].first, 7);
    assert.equal(batches[0].droppedFrames, 7);
    assert.equal(batches[0].discontinuity, true);
    assert.deepEqual(statuses, [['connected', null]]);

    rejectRead = true;
    for (let group = 0; group < 7; group++) await scheduler.wake();
    assert.deepEqual(statuses, [['connected', null]]);
    await scheduler.wake();
    assert.equal(batches.length, 1);
    assert.equal(handle.captureDiagnostics().readErrors, 15);
    assert.deepEqual(statuses, [
        ['connected', null], ['error', '8 consecutive OpenOCD sample groups rejected: memory read rejected'],
        ['disconnected', null]
    ]);
});

async function recoveringStLink(t, { attached = true, beforeReopen } = {}) {
    const scheduler = clock(), batches = [], events = [], opens = [], closes = [];
    const device = { adapter: 'st-link', serial: 'same-STLink' };
    let lists = 0, reads = 0;
    const handle = await open({
        probeMode: 'direct', probeAdapter: 'st-link', probeVariables: [{ address: RAM, type: 'uint8' }]
    }, {
        onSamples: batch => batches.push(batch),
        onStatus: event => events.push(event)
    }, {
        ...scheduler.options,
        listProbeDevices: async () => {
            const attempt = ++lists;
            return attempt === 1 || (typeof attached === 'function' ? attached(attempt) : attached)
                ? [device] : [{ ...device, serial: 'other-STLink' }];
        },
        openProbe: async settings => {
            const order = opens.push(settings.probeSerial);
            if (order > 1) await beforeReopen?.();
            return {
                info: { serial: settings.probeSerial },
                read() {
                    if (order === 1 && ++reads === 2)
                        throw Object.assign(new Error('OpenOCD memory read timed out.'), { code: 'PROBE_TIMEOUT' });
                    return Buffer.of(order);
                },
                close() { closes.push(order); }
            };
        }
    });
    t.after(() => handle.close());
    await scheduler.wake();
    await scheduler.wake();
    return { scheduler, handle, batches, events, opens, closes };
}

test('an unexpected ST-Link timeout reopens the same device and marks the retained stream discontinuity', async t => {
    const { scheduler, handle, batches, events, opens, closes } = await recoveringStLink(t);
    assert.deepEqual(opens, ['same-STLink']);
    assert.deepEqual(closes, [1]);
    await scheduler.wake();
    assert.deepEqual(opens, ['same-STLink', 'same-STLink']);
    assert.deepEqual(events, ['connected', 'probe-reconnecting', 'probe-reconnected']);
    assert.equal(batches.length, 2);
    assert.equal(batches[1].values[0], 2);
    assert.equal(batches[1].discontinuity, true);
    assert.ok(batches[1].first > batches[0].first && batches[1].droppedFrames > 0);
    assert.equal(handle.captureDiagnostics().readErrors, 1);
    await handle.close();
    assert.deepEqual(closes, [1, 2]);
});

test('ST-Link waits for the same probe after a temporarily empty enumeration', async t => {
    const { scheduler, events, opens, batches } = await recoveringStLink(t, { attached: attempt => attempt >= 3 });
    await scheduler.wake();
    assert.deepEqual(opens, ['same-STLink']);
    await scheduler.wake();
    assert.deepEqual(opens, ['same-STLink', 'same-STLink']);
    assert.deepEqual(events, ['connected', 'probe-reconnecting', 'probe-reconnect-error', 'probe-reconnected']);
    assert.equal(batches.at(-1).discontinuity, true);
});

test('ST-Link recovery will not open a different adapter or continue after a manual close', async t => {
    await t.test('older probe is absent', async sub => {
        const { scheduler, events, opens, closes } = await recoveringStLink(sub, { attached: false });
        for (let attempt = 0; attempt < 5; attempt++) await scheduler.wake();
        assert.deepEqual(opens, ['same-STLink']);
        assert.deepEqual(closes, [1]);
        assert.deepEqual(events, ['connected', 'probe-reconnecting', ...Array(5).fill('probe-reconnect-error'), 'error', 'disconnected']);
    });
    await t.test('user cancels during retry delay', async sub => {
        const { handle, opens, closes, events } = await recoveringStLink(sub);
        await handle.close();
        assert.deepEqual(opens, ['same-STLink']);
        assert.deepEqual(closes, [1]);
        assert.deepEqual(events, ['connected', 'probe-reconnecting', 'disconnected']);
    });
    await t.test('user cancels during an OpenOCD attach', async sub => {
        const attach = Promise.withResolvers();
        const { scheduler, handle, opens, closes, events } = await recoveringStLink(sub,
            { beforeReopen: () => attach.promise });
        await scheduler.wake();
        assert.equal(opens.length, 2);
        const closed = handle.close();
        attach.resolve();
        await closed;
        assert.deepEqual(closes, [1, 2]);
        assert.deepEqual(events, ['connected', 'probe-reconnecting', 'disconnected']);
    });
});

test('ST-Link waits one more second each time and stops after five failed recovery attempts', async t => {
    const { scheduler, events, opens, closes } = await recoveringStLink(t, {
        beforeReopen() { throw new Error('reattach failed'); }
    });
    for (const wait of [1000, 2000, 3000, 4000, 5000]) {
        assert.equal(scheduler.waitMs, wait);
        await scheduler.wake();
    }
    assert.deepEqual(opens, Array(6).fill('same-STLink'));
    assert.deepEqual(closes, [1]);
    assert.deepEqual(events, ['connected', 'probe-reconnecting', ...Array(5).fill('probe-reconnect-error'), 'error', 'disconnected']);
});

function ring(capacity, { epoch = 1, layout = 7 } = {}) {
    const memory = Buffer.alloc(HEAD_BYTES + FRAME_BYTES * capacity);
    memory.write('SPRB');
    memory.writeUInt16LE(1, 4);
    memory.writeUInt16LE(HEAD_BYTES, 6);
    memory.writeUInt16LE(FRAME_BYTES, 8);
    memory.writeUInt16LE(25, 10);
    memory.writeUInt32LE(1000000, 12);
    memory.writeUInt32LE(1000, 16);
    memory.writeUInt32LE(capacity, 20);
    memory.writeUInt32LE(epoch, 24);
    memory.writeUInt32LE(layout, 40);
    return {
        ready: value => memory.writeUInt32LE(value ? 0x42525053 : 0, 0),
        epoch: value => memory.writeUInt32LE(value, 24),
        publish(end, reserved = end) {
            memory.writeUInt32LE(reserved >>> 0, 28);
            memory.writeUInt32LE(end >>> 0, 32);
        },
        record(seq, ticks, value = seq, recordSeq = seq) {
            const offset = HEAD_BYTES + (seq >>> 0) % capacity * FRAME_BYTES;
            memory.writeUInt32LE(recordSeq >>> 0, offset);
            memory.writeUInt32LE(ticks >>> 0, offset + 4);
            for (let channel = 0; channel < 25; channel++) memory.writeFloatLE(value + channel, offset + 8 + 4 * channel);
        },
        read(address, length) {
            assert.ok(address >= SNAPSHOT && address + length <= SNAPSHOT + memory.length);
            return Buffer.from(memory.subarray(address - SNAPSHOT, address - SNAPSHOT + length));
        }
    };
}

test('the application probe transport always opens direct variable reads', async t => {
    const acquisition = require('../backend/probe/acquisition.cjs');
    const { openTransport } = require('../backend/node_transport.cjs');
    const variable = { id: 'tick', name: 'uwTick', address: RAM, type: 'uint32' };
    const opened = t.mock.method(acquisition, 'openProbeAcquisition', async settings => settings);
    const settings = { mode: 'probe', probeMode: 'snapshot', probeSnapshotAddress: SNAPSHOT, probeLayoutId: 7 };
    const result = await openTransport({ ...settings, probeVariables: [variable] });
    assert.equal(result.probeMode, 'direct');
    assert.deepEqual(result.probeVariables, [variable]);
    assert.equal(Object.hasOwn(result, 'probeSnapshotAddress'), false);
    await assert.rejects(openTransport(settings), /至少一个变量/);
    assert.equal(opened.mock.callCount(), 1, 'a migrated snapshot with no variables cannot start a probe');
});

const snapshotSettings = { probeMode: 'snapshot', probeSnapshotAddress: SNAPSHOT, probeLayoutId: 7 };

test('snapshot capture reads eight records in two blocks at the physical wrap and uses MCU timing', async t => {
    const memory = ring(8);
    for (let seq = 6; seq < 14; seq++) memory.record(seq, 50000 + (seq - 6) * 800);
    memory.publish(14);
    const reads = [];
    const { scheduler, batches } = await acquire(t, snapshotSettings, (address, length) => {
        if (address !== SNAPSHOT) reads.push([address, length]);
        return memory.read(address, length);
    });
    await scheduler.wake();
    const batch = batches[0];
    assert.deepEqual(reads, [[SNAPSHOT + 696, 216], [SNAPSHOT + 48, 648]]);
    assert.equal(batch.clock, 'mcu');
    assert.equal(batch.first, 6);
    assert.equal(batch.count, 8);
    assert.equal(batch.channelCount, 25);
    assert.equal(batch.values[0], 6);
    assert.equal(batch.values[24], 30);
    assert.equal(batch.values[199], 37);
    assert.deepEqual(Array.from(batch.deviceTicks), [50000, 50800, 51600, 52400, 53200, 54000, 54800, 55600]);
    assert.equal(batch.timestamps[0], 994.4);
    assert.equal(batch.timestamps[7], 1000);
});

test('snapshot capture anchors a full prefilled ring to its newest sample across timer wrap', async t => {
    const memory = ring(256);
    for (let seq = 0; seq < 256; seq++) memory.record(seq, 0xffffe0c0 + seq * 1000);
    memory.publish(256);
    const { scheduler, batches } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    assert.equal(batches.length, 32);
    const timestamps = batches.flatMap(batch => [...batch.timestamps]);
    assert.deepEqual(timestamps, Array.from({ length: 256 }, (_, index) => 745 + index));
    assert.equal(batches.at(-1).deviceTicks.at(-1), 0x100000000 + 247000);
});

test('snapshot capture anchors to the newest valid record when the latest sequence is wrong', async t => {
    const memory = ring(16);
    for (let seq = 0; seq < 15; seq++) memory.record(seq, seq * 1000);
    memory.record(15, 800000, -1, 99);
    memory.publish(16);
    const { scheduler, batches } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    const timestamps = batches.flatMap(batch => [...batch.timestamps]);
    assert.deepEqual(timestamps, Array.from({ length: 15 }, (_, index) => 986 + index));
});

test('snapshot capture drops only records a reservation could have overwritten during the copy', async t => {
    const memory = ring(4);
    for (let seq = 2; seq < 6; seq++) memory.record(seq, seq * 1000);
    memory.publish(6);
    let overlap = true;
    const { scheduler, batches, handle } = await acquire(t, snapshotSettings, (address, length) => {
        const bytes = memory.read(address, length);
        if (address !== SNAPSHOT && overlap) {
            overlap = false;
            memory.publish(6, 7);
            memory.record(6, 6000, -99);
        }
        return bytes;
    });
    await scheduler.wake();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].first, 3);
    assert.equal(batches[0].count, 3);
    assert.equal(batches[0].discontinuity, true);
    assert.equal(handle.captureDiagnostics().overrunGroups, 1);
    memory.record(6, 6000, 6);
    memory.publish(7);
    await scheduler.wake(8);
    assert.equal(batches[1].first, 6);
    assert.equal(batches[1].values[0], 6);
});

test('snapshot capture expands 32-bit sequence and timer wrap across batches', async t => {
    const memory = ring(4);
    for (let index = 0; index < 4; index++) memory.record(0xfffffffb + index, 0xffffec78 + index * 1000, index);
    memory.publish(0xffffffff);
    const { scheduler, batches } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    memory.record(0xffffffff, 0xfffffc18, 18);
    memory.record(0, 0, 19);
    memory.record(1, 1000, 20);
    memory.publish(2);
    await scheduler.wake(8);
    assert.deepEqual(batches.map(batch => [batch.first, batch.count]), [[0xfffffffb, 4], [0xffffffff, 3]]);
    assert.deepEqual(Array.from(batches[1].deviceTicks), [0xfffffc18, 0x100000000, 0x1000003e8]);
    assert.equal(batches[1].timestamps[2] - batches[1].timestamps[1], 1);
    assert.equal(batches[1].discontinuity, false);
});

test('snapshot capture rejects copied data if the capture epoch changes before the second header', async t => {
    const memory = ring(4);
    for (let seq = 0; seq < 4; seq++) memory.record(seq, seq * 1000);
    memory.publish(4);
    let reboot = true;
    const { scheduler, batches, handle } = await acquire(t, snapshotSettings, (address, length) => {
        const bytes = memory.read(address, length);
        if (address !== SNAPSHOT && reboot) {
            reboot = false;
            memory.epoch(2);
            memory.record(0, 50, 99);
            memory.publish(1);
        }
        return bytes;
    });
    await scheduler.wake();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].timing.epoch, 2);
    assert.equal(batches[0].values[0], 99);
    assert.equal(batches[0].discontinuity, true);
    assert.equal(handle.captureDiagnostics().epochResets, 1);
});

test('snapshot capture identifies a bad record sequence and does not publish the corrupted row', async t => {
    const memory = ring(4);
    memory.record(0, 0, 0);
    memory.record(1, 1000, -99, 9);
    memory.record(2, 2000, 2);
    memory.publish(3);
    const { scheduler, batches, handle } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    assert.deepEqual(batches.map(batch => [batch.first, batch.count, batch.values[0], batch.discontinuity]), [
        [0, 1, 0, false], [2, 1, 2, true]
    ]);
    assert.equal(batches[1].timestamps[0] - batches[0].timestamps[0], 2);
    assert.equal(handle.captureDiagnostics().invalidRecords, 1);
});

test('snapshot validates firmware layout before scheduling and releases the probe on error', async () => {
    const memory = ring(4, { layout: 99 });
    let closed = 0;
    await assert.rejects(open(snapshotSettings, {}, {
        openProbe: async () => ({ read: memory.read, close() { closed++; } })
    }), /layout/i);
    assert.equal(closed, 1);
});

test('discardPending prevents an in-flight snapshot and its unread backlog from reappearing', async t => {
    const memory = ring(4);
    for (let seq = 0; seq < 4; seq++) memory.record(seq, seq * 1000);
    memory.publish(4);
    let handle;
    let clear = true;
    const result = await acquire(t, snapshotSettings, (address, length) => {
        if (address !== SNAPSHOT && clear) {
            clear = false;
            handle.discardPending();
        }
        return memory.read(address, length);
    });
    ({ handle } = result);
    await result.scheduler.wake();
    assert.equal(result.batches.length, 0);
    memory.record(4, 4000);
    memory.publish(5);
    await result.scheduler.wake(8);
    assert.deepEqual(result.batches.map(batch => [batch.first, batch.count, batch.discontinuity]), [[4, 1, true]]);
});

test('snapshot catch-up preserves a 100 ms backlog and identifies records lost after 350 ms', async t => {
    const memory = ring(256);
    memory.record(0, 0);
    memory.publish(1);
    const { scheduler, batches, handle } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    for (let seq = 1; seq <= 100; seq++) memory.record(seq, seq * 1000);
    memory.publish(101);
    await scheduler.wake(100);
    await scheduler.wake(8);
    assert.equal(batches.at(-1).first + batches.at(-1).count, 101);
    assert.equal(batches.reduce((total, batch) => total + batch.count, 0), 101);
    assert.ok(batches.every(batch => !batch.discontinuity));
    assert.equal(handle.captureDiagnostics().overrunGroups, 0);

    const nextBatch = batches.length;
    for (let seq = 101; seq <= 450; seq++) memory.record(seq, seq * 1000);
    memory.publish(451);
    await scheduler.wake(350);
    assert.equal(batches[nextBatch].first, 195);
    assert.equal(batches[nextBatch].discontinuity, true);
    assert.equal(batches[nextBatch].droppedFrames, 94);
    assert.equal(batches.at(-1).first + batches.at(-1).count, 451);
    assert.equal(handle.captureDiagnostics().overrunGroups, 94);
});

test('restarting the MCU makes a new snapshot time segment while retaining chronological order', async t => {
    const memory = ring(4);
    memory.record(0, 999000);
    memory.publish(1);
    const { scheduler, batches } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    memory.epoch(2);
    memory.record(0, 0, 99);
    memory.record(1, 1000, 100);
    memory.publish(2);
    await scheduler.wake(2);
    assert.equal(batches[1].first, 1);
    assert.equal(batches[1].timing.deviceFirst, 0);
    assert.equal(batches[1].discontinuity, true);
    assert.equal(batches[1].timing.epoch, 2);
    assert.deepEqual(Array.from(batches[1].deviceTicks), [0, 1000]);
    assert.deepEqual(Array.from(batches[1].timestamps), [1001, 1002]);
});

test('a rebooted MCU anchors all retained samples to its new epoch observation', async t => {
    const memory = ring(256);
    memory.record(0, 10000);
    memory.publish(1);
    const { scheduler, batches } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    memory.epoch(2);
    for (let seq = 0; seq < 256; seq++) memory.record(seq, seq * 1000);
    memory.publish(256);
    await scheduler.wake(300);
    assert.equal(batches[1].first, 1);
    assert.equal(batches[1].discontinuity, true);
    assert.ok(batches.slice(1).every(batch => batch.timing.epoch === 2));
    assert.deepEqual(batches.slice(1).flatMap(batch => [...batch.timestamps]),
        Array.from({ length: 256 }, (_, index) => 1045 + index));
});

test('resuming snapshot capture refreshes the host anchor and retains device tick rollover', async t => {
    const memory = ring(4);
    memory.record(0, 0xfffffc18);
    memory.publish(1);
    const { scheduler, batches, handle } = await acquire(t, snapshotSettings, memory.read);
    await scheduler.wake();
    handle.discardPending();
    memory.record(1, 0);
    memory.publish(2);
    await scheduler.wake(1000);
    memory.record(2, 1000);
    memory.publish(3);
    await scheduler.wake(4);
    assert.equal(batches.length, 2);
    assert.equal(batches[1].first, 2);
    assert.equal(batches[1].discontinuity, true);
    assert.deepEqual(Array.from(batches[1].deviceTicks), [0x100000000 + 1000]);
    assert.deepEqual(Array.from(batches[1].timestamps), [2004]);
});

test('snapshot capture waits for an initializing header during a firmware restart', async t => {
    const memory = ring(4);
    memory.record(0, 9000, 20);
    memory.publish(1);
    let initializing = false;
    const { scheduler, batches, statuses } = await acquire(t, snapshotSettings, (address, length) => {
        if (address !== SNAPSHOT && !initializing) {
            initializing = true;
            memory.ready(false);
        }
        return memory.read(address, length);
    });
    await scheduler.wake();
    assert.equal(batches.length, 0);
    memory.epoch(2);
    memory.record(0, 100, 21);
    memory.publish(1);
    memory.ready(true);
    await scheduler.wake();
    assert.deepEqual(statuses, [['connected', null]]);
    assert.equal(batches[0].timing.epoch, 2);
    assert.equal(batches[0].values[0], 21);
});

test('closing a probe suppresses a pending read even if the transport returns data late', async t => {
    let finishRead;
    let closed = 0;
    const { scheduler, batches, handle } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }]
    }, () => new Promise(resolve => { finishRead = resolve; }), {}, () => { closed++; });
    await scheduler.wake();
    await Promise.all([handle.close(), handle.close()]);
    finishRead(Buffer.from([24]));
    await turn();
    assert.equal(closed, 1);
    assert.equal(batches.length, 0);
});

test('pausing direct acquisition cancels the current read group and stops issuing reads', async t => {
    let reads = 0;
    let finishFirst;
    const { scheduler, handle, batches } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }, { address: RAM + 4, type: 'uint8' }]
    }, () => {
        if (++reads === 1) return new Promise(resolve => { finishFirst = resolve; });
        return Buffer.from([8]);
    });
    await scheduler.wake();
    handle.setPaused(true);
    finishFirst(Buffer.from([7]));
    await turn();
    assert.equal(reads, 1);
    assert.deepEqual(batches, []);

    scheduler.spend(10);
    handle.setPaused(false);
    await turn();
    assert.equal(batches[0].first, 0);
    assert.equal(batches[0].droppedFrames, 0);
    assert.deepEqual([...batches[0].timestamps], [1010]);
    assert.equal(batches[0].discontinuity, true);
    assert.equal(handle.captureDiagnostics().missedSlots, 0);
});

test('direct capture keeps real misses but rebases after a pause entirely between timer wakes', async t => {
    const { scheduler, handle, batches } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }]
    }, () => Buffer.from([8]));
    await scheduler.wake();
    await scheduler.wake(4);
    assert.deepEqual(batches.map(batch => [batch.first, batch.droppedFrames]), [[0, 0], [4, 3]]);

    handle.setPaused(true);
    scheduler.spend(2000);
    handle.setPaused(false);
    await scheduler.wake(0);
    assert.deepEqual(batches.map(batch => [batch.first, batch.droppedFrames]), [[0, 0], [4, 3], [5, 0]]);
    assert.equal(batches[2].discontinuity, true);
    assert.deepEqual([...batches[2].timestamps], [3004]);
    assert.equal(handle.captureDiagnostics().missedSlots, 3);

    await scheduler.wake(4);
    assert.deepEqual(batches.slice(-1).map(batch => [batch.first, batch.droppedFrames]), [[9, 3]]);
    assert.equal(handle.captureDiagnostics().missedSlots, 6);
});

test('clearing capture after a forward clock step accepts new direct probe samples', async t => {
    const scheduler = clock();
    let wall = Math.ceil(performance.timeOrigin);
    t.mock.method(Date, 'now', () => wall);
    const archived = [];
    const capture = new NodeCapture({ publish: header => archived.push(header) });
    const source = { key: 'imu', stream: 'probe', settings: { mode: 'probe' } };
    capture.open(source);
    const handle = await open({ probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }] }, {
        onSamples: batch => capture.receiveProbe(source, batch)
    }, { ...scheduler.options, timeOrigin: undefined, openProbe: async () => ({ read: () => Buffer.of(17), close() {} }) });
    t.after(() => handle.close());
    await scheduler.wake();
    assert.equal(archived.length, 1);

    wall += 2000;
    source.captureAfter = wall;
    handle.discardPending(wall);
    await capture.clear();
    await scheduler.wake();
    assert.equal(handle.captureDiagnostics().publishedGroups, 2);
    assert.equal(archived.length, 2);
    assert.ok(archived[1].timestamp >= wall);
});

test('direct probe samples stay chronological after host clock changes during a pause', async t => {
    const scheduler = clock();
    let wall = Math.ceil(performance.timeOrigin);
    t.mock.method(Date, 'now', () => wall);
    const archived = [];
    const capture = new NodeCapture({ publish: header => archived.push(header) });
    const source = { key: 'imu', stream: 'probe', settings: { mode: 'probe' } };
    capture.open(source);
    const handle = await open({ probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }] }, {
        onSamples: batch => capture.receiveProbe(source, batch)
    }, { ...scheduler.options, timeOrigin: undefined, openProbe: async () => ({ read: () => Buffer.of(17), close() {} }) });
    t.after(() => handle.close());
    await scheduler.wake();

    async function resumeAfterClockChange(wallDelta) {
        source.visible = false;
        handle.setPaused(true);
        scheduler.spend(5000);
        wall += wallDelta;
        source.captureAfter = Date.now();
        source.visible = true;
        handle.setPaused(false);
        await scheduler.wake(0);
    }

    await resumeAfterClockChange(20000);
    assert.equal(archived.length, 2, 'a forward clock correction must not strand accepted samples behind the cutoff');
    assert.equal(archived[1].timestamp, wall);

    await resumeAfterClockChange(-10000);
    assert.equal(handle.captureDiagnostics().publishedGroups, 3);
    assert.equal(archived.length, 3);
    assert.equal(archived[2].timestamp, archived[1].timestamp + 5000);
    assert.deepEqual(archived.map(batch => batch.droppedFrames), [0, 0, 0]);
});

test('pausing snapshot acquisition stops polling and resumes after the paused backlog', async t => {
    const memory = ring(4);
    memory.record(0, 0);
    memory.publish(1);
    let reads = 0;
    const { scheduler, handle, batches } = await acquire(t, snapshotSettings, (address, length) => {
        reads++;
        return memory.read(address, length);
    });
    await scheduler.wake();
    const readsBeforePause = reads;
    handle.setPaused(true);
    memory.record(1, 1000);
    memory.record(2, 2000);
    memory.publish(3);
    await scheduler.wake(150);
    assert.equal(reads, readsBeforePause);
    assert.equal(batches.length, 1);

    handle.setPaused(false);
    await turn();
    memory.record(3, 3000);
    memory.publish(4);
    await scheduler.wake();
    assert.deepEqual(batches.map(batch => [batch.first, batch.count, batch.discontinuity]), [[0, 1, false], [3, 1, true]]);
    assert.deepEqual(Array.from(batches[1].timestamps), [1154]);
    assert.equal(batches[1].droppedFrames, 0);
    assert.equal(batches[1].timing.deviceFirst, 3);
});

test('pausing snapshot acquisition stops retries for an initializing header', async t => {
    const memory = ring(4);
    let reads = 0;
    const { scheduler, handle } = await acquire(t, snapshotSettings, (address, length) => {
        reads++;
        return memory.read(address, length);
    });
    memory.ready(false);
    await scheduler.wake();
    const readsBeforePause = reads;
    handle.setPaused(true);
    await scheduler.wake();
    assert.equal(reads, readsBeforePause);
});

test('the acquisition signal releases the probe while polling is paused', async t => {
    const control = new AbortController();
    let closes = 0;
    const { scheduler, handle, statuses } = await acquire(t, {
        probeMode: 'direct', probeVariables: [{ address: RAM, type: 'uint8' }]
    }, () => { throw new Error('unexpected read'); }, undefined, () => { closes++; }, { signal: control.signal });
    handle.setPaused(true);
    await scheduler.wake();
    control.abort();
    await turn();
    assert.equal(closes, 1);
    assert.deepEqual(statuses, [['connected', null], ['disconnected', null]]);
});
