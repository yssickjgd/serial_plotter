import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import { attachEnginePort } from '../core/enginePort.mjs';

test('engine owns independent source windows and transfers derived traces without detaching source storage', async t => {
    const { port1, port2 } = new MessageChannel();
    t.after(() => { port1.close(); port2.close(); });
    attachEnginePort(port1);
    let id = 0;
    const send = async (type, fields, transfer = []) => {
        const reply = once(port2, 'message');
        port2.postMessage({ id: ++id, type, ...fields }, transfer);
        const [message] = await reply;
        assert.equal(message.id, id);
        return message;
    };
    for (const source of ['audio', 'serial'])
        assert.equal((await send('open', { source, channels: 1, capacity: 16 })).ok, true);
    const packet = Float32Array.of(1, 5, -2, 3);
    assert.equal((await send('append', { source: 'audio', first: 100, planes: [packet] }, [packet.buffer])).ok, true);
    assert.equal(packet.byteLength, 0);
    await send('append', { source: 'serial', first: 7, planes: [Float32Array.of(11, 12)] });
    const options = { source: 'audio', channel: 0, width: 10 };
    const { result: trace } = await send('trace', options);
    assert.deepEqual([...trace.ordinals], [100, 101, 102, 103]);
    assert.deepEqual([...trace.values], [1, 5, -2, 3]);
    const { result: repeated } = await send('trace', options);
    assert.deepEqual(repeated, trace);
    await send('reset', { source: 'audio' });
    const { result: empty } = await send('trace', options);
    assert.equal(empty.values.length, 0);
    assert.equal(empty.epoch, trace.epoch + 1);
    const { result: serial } = await send('trace', { ...options, source: 'serial' });
    assert.deepEqual([...serial.values], [11, 12]);
    assert.equal((await send('open', { source: 'audio', channels: 1, capacity: 16 })).ok, false);
});
