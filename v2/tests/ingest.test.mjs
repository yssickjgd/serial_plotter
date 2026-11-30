import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { encodeJustFloat, JustFloatDecoder } from '../core/justFloat.mjs';
import { attachEnginePort } from '../core/enginePort.mjs';

test('JustFloat binds split frames to independent absolute ordinals and reports undecodable bytes', () => {
    const bytes = encodeJustFloat([[1, -2], [3, -4], [5, -6]], 2);
    const corrupted = new Uint8Array(bytes);
    corrupted.fill(0xff, 12, 24);
    const chunks = [], decoder = new JustFloatDecoder(2);
    for (let i = 0; i < corrupted.length; i += 5)
        chunks.push(...decoder.push(corrupted.subarray(i, i + 5)));
    assert.deepEqual(chunks.map(group => [group.first, [...group.planes[0]], [...group.planes[1]]]),
        [[0, [1], [-2]], [2, [5], [-6]]]);
    assert.equal(decoder.droppedBytes, 12);
    assert.equal(decoder.frames, 2);
});

test('a worker prepares context and preserves serial or PCM gaps for analysis', async t => {
    const { port1, port2 } = new MessageChannel();
    t.after(() => { port1.close(); port2.close(); });
    attachEnginePort(port1);
    let id = 0;
    async function send(type, fields) {
        const reply = once(port2, 'message');
        port2.postMessage({ id: ++id, type, source: 'serial', ...fields });
        const [message] = await reply;
        assert.equal(message.ok, true, message.error);
        return message.result;
    }
    await send('open', { channels: 1, capacity: 20, rate: 48000, serial: true });
    const bytes = encodeJustFloat([[1], [2]], 1);
    await send('bytes', { bytes: bytes.subarray(0, 6) });
    await send('bytes', { bytes: bytes.subarray(6) });
    await send('append', { first: 4, planes: [Float32Array.of(5, 6)] });
    const window = await send('analysis', { channel: 0, count: 4, context: 2 });
    assert.deepEqual([window.first, window.end, window.visibleStart, window.visibleLength, window.rate], [2, 6, 2, 4, 48000]);
    assert.deepEqual([...window.values], [1, 2, NaN, NaN, 5, 6]);
    await send('append', { first: 7, planes: [Float32Array.of(8, 9, 10, 11)] });
    const previous = { end: window.end, epoch: window.epoch, visibleLength: window.visibleLength };
    const delta = await send('analysis', { channel: 0, count: 4, context: 2, previous, hop: 2 });
    assert.deepEqual([delta.first, delta.end, delta.inputFirst, delta.payloadFirst], [6, 10, 4, 6]);
    assert.deepEqual([...delta.values], [NaN, 8, 9, 10]);
    await send('reset', {});
    await send('append', { first: 9, planes: [Float32Array.of(19, 20, 21)] });
    const reset = await send('analysis', { channel: 0, count: 4, context: 2, previous, hop: 2 });
    assert.deepEqual([reset.inputFirst, reset.payloadFirst], [9, 9]);
    assert.deepEqual([...reset.values], [19, 20, 21]);
});
