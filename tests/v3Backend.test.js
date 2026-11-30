const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeV3Packet, decodeV3Packet, PythonBackendClient } = require('../v3Backend');

test('V3 binary messages preserve subarray bytes and reject truncated headers', () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const packed = encodeV3Packet({ event: 'bytes', source: 'primary' }, data.subarray(1, 3));
    const { header, payload } = decodeV3Packet(packed);
    assert.deepEqual(header, { event: 'bytes', source: 'primary' });
    assert.deepEqual([...payload], [2, 3]);
    assert.equal(payload.buffer, packed);
    assert.throws(() => decodeV3Packet(packed.slice(0, 8)), /消息头/);
});

test('pairing, connection loss and explicit fallback keep the session bound as requested', async () => {
    const states = [];
    class Socket {
        constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd } = JSON.parse(data);
            if (cmd === 'pair') this.onmessage({ data: JSON.stringify({ id, ok: true, session: 'abc', instance: 'i' }) });
            else this.onmessage({ data: JSON.stringify({ id, ok: true }) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const client = new PythonBackendClient({ WebSocketClass: Socket, onState: state => states.push(state) });
    await client.bind('http://127.0.0.1:8081', 'access');
    assert.equal(client.state, 'bound');
    client.socket.close();
    assert.equal(client.state, 'offline');
    assert.equal(client.session, 'abc');
    await client.bind('http://127.0.0.1:8081');
    assert.equal(client.state, 'bound');
    await client.fallback();
    assert.equal(client.session, null);
    assert.deepEqual(states, ['bound', 'offline', 'bound', 'browser']);
});
