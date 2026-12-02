const test = require('node:test');
const assert = require('node:assert/strict');
const { selectEngine } = require('../scripts/start-v3.cjs');

test('automatic startup selects CUDA when the GPU works and falls back to CPU otherwise', async () => {
    const notices = [];
    const report = message => notices.push(message);
    assert.equal(await selectEngine('auto', async () => true, report), 'cuda');
    assert.deepEqual(notices, []);
    assert.equal(await selectEngine('auto', async () => false, report), 'cpu');
    assert.match(notices[0], /使用 CPU/);
});

test('startup uses CPU when CUDA is missing or its native driver cannot initialize', async () => {
    const warnings = [];
    const report = message => warnings.push(message);
    assert.equal(await selectEngine('cpu', () => assert.fail('CPU startup does not probe NVIDIA libraries'), report), 'cpu');
    assert.equal(await selectEngine('cuda', async () => false, report), 'cpu');
    assert.equal(await selectEngine('cuda', async () => { throw new Error('missing cuFFT'); }, report), 'cpu');
    assert.equal(await selectEngine('cuda', async () => true, report), 'cuda');
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every(message => message.includes('使用 CPU')));
});
