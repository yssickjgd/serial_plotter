const test = require('node:test');
const assert = require('node:assert/strict');
const { createWaveletProcessor } = require('../wavelet');
const { planWaveletTiles, assembleWaveletTiles } = require('../waveletHistory');

const options = { basis: 'morlet', rate: 48000, visibleLength: 1024, frequencyBand: [500, 2000] };

test('wavelet history anchors bounded overlapping tiles to absolute output sample ordinals', () => {
    const live = planWaveletTiles(options, 240000, 192000, 432000);
    const shifted = planWaveletTiles(options, 240000, 192250, 432250);
    assert.equal(live.hop, 512);
    assert.ok(live.columns >= 468 && live.columns <= 469);
    assert.ok(live.tiles.length < 500);
    const [tile] = live.tiles;
    assert.deepEqual(shifted.tiles.find(other => other.index === tile.index + 1), live.tiles[1]);
    for (const planned of live.tiles) {
        assert.equal(planned.inputEnd - planned.inputFirst, options.visibleLength);
        assert.equal(planned.first % live.hop, 0);
        assert.ok(planned.first - planned.inputFirst >= live.grid.supportSamples);
        assert.ok(planned.inputEnd - planned.last - 1 >= live.grid.supportSamples);
    }
    const manual = planWaveletTiles({ ...options, timeColumns: 3 }, 240000, 1, 240000);
    assert.equal(manual.hop, 80000);
    assert.ok(manual.columns <= 3);
    assert.ok(manual.tiles.every(other => other.task.timeColumns === 1));
    const first = planWaveletTiles(options, 2048, 0, 2048);
    assert.ok(first.tiles[0].inputFirst < 0);
    const zoom = planWaveletTiles(options, 240000, 261, 390, [0, 2048]);
    assert.equal(zoom.columns, 1);
    assert.equal(zoom.columnFirst, 512, 'a subcell zoom reuses a center outside the viewport');
    const disjoint = planWaveletTiles({ ...options, frequencyBand: [1, 2] }, 2048, 0, 2048);
    assert.equal(disjoint.tiles.length, 0);
    assert.throws(() => planWaveletTiles({ ...options, frequencyRows: 32769, visibleLength: 65536, timeColumns: 65536 },
        3600000, 0, 3600000), /384 MiB/);
});

test('wavelet history assembles ready tiles on their presentation positions and leaves unavailable tiles blank', () => {
    const settings = { ...options, frequencyRows: 4, timeStride: 128 };
    const plan = planWaveletTiles(settings, 4096, 880, 4976);
    const stored = new Map();
    for (const [index, tile] of plan.tiles.entries()) {
        if (index === 1) continue;
        const values = Float64Array.from({ length: settings.visibleLength }, (_, i) => Math.sin((tile.inputFirst + i) / 9));
        const cut = 2800 - tile.inputFirst;
        const task = { ...settings, ...tile.task, values, cuts: cut > 0 && cut < values.length ? [cut] : [] };
        const processor = createWaveletProcessor(task);
        processor.step(Infinity);
        stored.set(tile.index, { result: processor.result(), tile });
    }
    assert.equal(assembleWaveletTiles(plan, new Map()), null);
    const result = assembleWaveletTiles(plan, stored);
    assert.equal(result.first + plan.first, plan.columnFirst);
    assert.equal(result.hop, 128);
    assert.equal(result.columns, plan.columns);
    const middle = plan.tiles[1];
    const omitted = (middle.first - plan.columnFirst) / plan.hop;
    for (let row = 0; row < plan.grid.rows; row++)
        assert.ok(Number.isNaN(result.magnitude[row * result.columns + omitted]));
    assert.ok(result.phase.some(Number.isFinite));
    assert.ok(result.runs.every(run => run.until <= omitted || run.from > omitted));
    assert.ok(result.runs.some(run => run.start + plan.first < 2800 && run.end + plan.first > 2700 &&
        run.end + plan.first <= 2800));
    assert.ok(result.runs.some(run => run.start + plan.first === 2800 && run.end + plan.first > 2800));
    assert.ok(result.runs.every(run => run.end + plan.first <= 2800 || run.start + plan.first >= 2800));
    assert.equal(result.runs[0].start, 0, 'nearby center colors the left viewport boundary');
});

test('sparse manual history covers a verified continuous interval and leaves real gaps blank', () => {
    const { waveletCell } = require('../waveletPlot');
    for (const basis of ['morlet', 'mexicanHat']) {
        const settings = { ...options, basis, frequencyRows: 4, timeColumns: 48 };
        const plan = planWaveletTiles(settings, 240000, 10000, 16000);
        assert.equal(plan.hop, 5000);
        assert.equal(plan.tiles.length, 2);
        const [left, right] = plan.tiles;
        const calculate = (tile, missingStart = false) => {
            const values = Float64Array.from({ length: settings.visibleLength }, (_, i) => Math.sin((tile.inputFirst + i) / 9));
            if (missingStart) values[0] = NaN;
            const processor = createWaveletProcessor({ ...settings, ...tile.task, values });
            processor.step(Infinity);
            return { tile, result: processor.result() };
        };
        const records = new Map([[left.index, calculate(left)], [right.index, calculate(right)]]);
        const readGap = result => waveletCell({ t0: 0, lastTime: (plan.end - plan.first - 1) / settings.rate,
            rate: settings.rate, result }, 2500 / settings.rate, result.frequencies[0]);
        const unverified = assembleWaveletTiles(plan, records);
        assert.equal(readGap(unverified), null);

        const verified = { ...right, bridgeBefore: true };
        records.set(right.index, { ...records.get(right.index), tile: verified });
        const continuous = assembleWaveletTiles(plan, records);
        assert.equal(continuous.runs.length, 1);
        assert.ok(Number.isFinite(readGap(continuous).magnitude));
        for (const key of ['magnitude', 'phase', 'sign', 'reference'])
            assert.deepEqual(continuous[key], unverified[key]);

        records.set(right.index, calculate(verified, true));
        assert.equal(readGap(assembleWaveletTiles(plan, records)), null);
    }
});
