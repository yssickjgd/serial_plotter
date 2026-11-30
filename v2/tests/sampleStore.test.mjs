import test from 'node:test';
import assert from 'node:assert/strict';
import { SampleStore } from '../core/sampleStore.mjs';
import { viewportTrace } from '../core/viewportTrace.mjs';

const f32 = values => Float32Array.from(values);
const valuesOf = (snapshot, channel) => snapshot.blocks.flatMap(block => [...block.channels[channel]]);

test('columnar blocks preserve source ordinals, cut history to capacity, and retain open snapshots', () => {
    const store = new SampleStore({ channels: 2, capacity: 8, blockSize: 4, storage: 'float32' });
    store.append(20, [f32([1, 2, 3, 4, 5]), f32([10, 20, 30, 40, 50])]);
    const before = store.snapshot();
    store.append(25, [f32([6, 7, 8]), f32([60, 70, 80])]);
    store.append(31, [f32([9, 10, 11]), f32([90, 100, 110])]);
    const result = store.snapshot();
    assert.deepEqual([result.first, result.end, result.sampleCount, result.version], [23, 34, 8, 3]);
    assert.deepEqual(result.blocks.map(block => [block.first, block.end]), [[23, 24], [24, 28], [31, 34]]);
    assert.deepEqual(valuesOf(result, 0), [4, 5, 6, 7, 8, 9, 10, 11]);
    assert.deepEqual(valuesOf(result, 1), [40, 50, 60, 70, 80, 90, 100, 110]);
    assert.deepEqual(valuesOf(before, 0), [1, 2, 3, 4, 5]);
    const clipped = store.snapshot(26, 33);
    assert.deepEqual(valuesOf(clipped, 0), [7, 8, 9, 10]);
    assert.throws(() => store.append(32, [f32([1]), f32([2])]), /ordinal/);
    const malformed = [f32([20])];
    malformed.length = 2;
    assert.throws(() => store.append(34, malformed), /plane/);
    assert.equal(store.snapshot(50).sampleCount, 0);
    assert.deepEqual(valuesOf(store.snapshot(), 0), valuesOf(result, 0));
    store.reset();
    assert.equal(store.snapshot().epoch, before.epoch + 1);
    assert.equal(store.snapshot().sampleCount, 0);
    assert.deepEqual(valuesOf(before, 0), [1, 2, 3, 4, 5]);
});

test('oversized blocks retain only the tail and reject a malformed plane before modifying the store', () => {
    const store = new SampleStore({ channels: 1, capacity: 3, blockSize: 5 });
    const signal = Float64Array.of(3, 5, 1 + 2 ** -36, 6, 8);
    store.append(1000000000, [signal]);
    assert.deepEqual([store.snapshot().first, store.snapshot().end], [1000000002, 1000000005]);
    assert.deepEqual(valuesOf(store.snapshot(), 0), [1 + 2 ** -36, 6, 8]);
    assert.throws(() => store.append(1000000005, [[9, 10]]), /plane/);
    assert.equal(store.snapshot().version, 1);
});

test('a one-pixel trace keeps peaks and restarts after missing values and ordinal gaps', () => {
    const store = new SampleStore({ channels: 1, capacity: 32, blockSize: 4 });
    store.append(0, [f32([1, -4, 9, 2, NaN, 8, 2, -8, 3])]);
    store.append(11, [f32([1, 9, 2])]);
    const result = viewportTrace(store.snapshot(), 0, 1);
    assert.deepEqual([...result.ordinals], [0, 1, 2, 3, 5, 7, 8, 11, 12, 13]);
    assert.deepEqual([...result.values], [1, -4, 9, 2, 8, -8, 3, 1, 9, 2]);
    assert.deepEqual([...result.breakBefore], [1, 0, 0, 0, 1, 0, 0, 1, 0, 0]);
});
