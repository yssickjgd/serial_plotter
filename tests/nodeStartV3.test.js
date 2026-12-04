const test = require('node:test');
const assert = require('node:assert/strict');
const { selectEngine, listenForWorkspace } = require('../scripts/start-v3.cjs');

test('startup reuses the default browser address and falls back only when that port is occupied', async () => {
    const calls = [], notices = [];
    const report = message => notices.push(message);
    let failure;
    const service = { async listen({ port }) {
        calls.push(port);
        if (port && failure) throw Object.assign(new Error(failure), { code: failure });
        return 'http://127.0.0.1:' + (port || 29131);
    } };
    assert.equal(await listenForWorkspace(service, undefined, report), 'http://127.0.0.1:7820');
    failure = 'EADDRINUSE';
    assert.equal(await listenForWorkspace(service, undefined, report), 'http://127.0.0.1:29131');
    await assert.rejects(listenForWorkspace(service, '7900', report), { code: 'EADDRINUSE' });
    assert.equal(await listenForWorkspace(service, '0', report), 'http://127.0.0.1:29131');
    failure = 'EACCES';
    await assert.rejects(listenForWorkspace(service, undefined, report), { code: 'EACCES' });
    assert.deepEqual(calls, [7820, 7820, 0, 7900, 0, 7820]);
    assert.equal(notices.length, 1);
});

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
