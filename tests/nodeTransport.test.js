const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { once } = require('node:events');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { openTransport } = require('../backend/node_transport.cjs');
const { decodePcm, PacketClock } = require('../backend/node_audio_packets.cjs');

const host = '127.0.0.1';
const networkTimeout = { timeout: 3500 };

async function until(predicate) {
    const deadline = Date.now() + 2500;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'timed out waiting for transport');
        await delay(5);
    }
}

function closeServer(server) {
    return new Promise(resolve => server.close(resolve));
}

test('TCP client receives and sends binary bytes, then detects peer disconnect', networkTimeout, async t => {
    const server = net.createServer();
    server.listen(0, host);
    await once(server, 'listening');
    let peer;
    t.after(() => {
        peer?.destroy();
        return closeServer(server);
    });
    const accepting = once(server, 'connection');
    const incoming = [], statuses = [];
    const handle = await openTransport({ mode: 'tcp-client', host, port: String(server.address().port) }, {
        onBytes: bytes => incoming.push(bytes),
        onStatus: (event, error) => statuses.push([event, error])
    });
    t.after(() => handle.close());
    [peer] = await accepting;
    peer.write(Buffer.from([0, 17, 255]));
    await until(() => Buffer.concat(incoming).length >= 3);
    assert.deepEqual(Buffer.concat(incoming), Buffer.from([0, 17, 255]));
    assert.equal(handle.captureDiagnostics().receivedBytes, 3);
    const reply = once(peer, 'data');
    await handle.send(Buffer.from([254, 0]));
    assert.deepEqual((await reply)[0], Buffer.from([254, 0]));
    peer.end();
    await until(() => statuses.length === 2);
    await assert.rejects(handle.send(Buffer.from([1])), /no connected peer/);
    await Promise.all([handle.close(), handle.close()]);
    assert.deepEqual(statuses, [['connected', null], ['disconnected', null]]);
});

test('TCP server replaces its peer and holds its port until closed', networkTimeout, async t => {
    const settings = { mode: 'tcp-server', localHost: host, port: 0, localPort: 1 };
    const statuses = [];
    const handle = await openTransport(settings, { onStatus: event => statuses.push(event) });
    t.after(() => handle.close());
    const port = handle.localAddress[1];
    assert.ok(port > 1);
    await assert.rejects(handle.send(Buffer.from('x')), /no connected peer/);
    await assert.rejects(openTransport({ ...settings, port }), new RegExp(host + ':' + port));

    const first = net.connect(port, host);
    t.after(() => first.destroy());
    await once(first, 'connect');
    const firstClosed = new Promise(resolve => first.once('close', resolve));
    first.on('error', () => {});
    const second = net.connect(port, host);
    t.after(() => second.destroy());
    await once(second, 'connect');
    await firstClosed;
    const received = once(second, 'data');
    await handle.send(Buffer.from('latest'));
    assert.equal((await received)[0].toString(), 'latest');
    second.end();
    await until(() => statuses.includes('peer-disconnected'));
    await handle.close();
    assert.deepEqual(statuses, ['listening', 'peer-connected', 'peer-connected', 'peer-disconnected', 'disconnected']);

    const reopened = await openTransport({ ...settings, port });
    t.after(() => reopened.close());
    assert.deepEqual(reopened.localAddress, [host, port]);
});

test('UDP preserves boundaries and accepts datagrams from other senders', networkTimeout, async t => {
    const remote = dgram.createSocket('udp4'), other = dgram.createSocket('udp4');
    remote.bind(0, host);
    other.bind(0, host);
    await Promise.all([once(remote, 'listening'), once(other, 'listening')]);
    t.after(() => { remote.close(); other.close(); });
    const settings = { mode: 'udp', host: 'localhost', port: remote.address().port, localHost: host, localPort: '0' };
    const incoming = [];
    const handle = await openTransport(settings, { onBytes: data => incoming.push(data.toString('hex')) });
    t.after(() => handle.close());
    const localPort = handle.localAddress[1];
    await assert.rejects(openTransport({ ...settings, localPort }), new RegExp(host + ':' + localPort));
    await new Promise((resolve, reject) => remote.send(Buffer.from([0, 255]), localPort, host,
        error => error ? reject(error) : resolve()));
    await until(() => incoming.length === 1);
    await new Promise((resolve, reject) => other.send(Buffer.alloc(0), localPort, host,
        error => error ? reject(error) : resolve()));
    await until(() => incoming.length === 2);
    assert.deepEqual(incoming, ['00ff', '']);

    const received = once(remote, 'message');
    await handle.send(Buffer.from([17]));
    const [data, peer] = await received;
    assert.deepEqual(data, Buffer.from([17]));
    assert.deepEqual([peer.address, peer.port], handle.localAddress);
    await handle.close();
    await assert.rejects(handle.send(Buffer.alloc(0)), /socket closed/);
    const reopened = await openTransport({ ...settings, localPort });
    t.after(() => reopened.close());
    assert.deepEqual(reopened.localAddress, [host, localPort]);
});

test('PCM keeps left and right channels interleaved and copies native samples', () => {
    const encoded = Buffer.alloc(16);
    [0.625, -0.25, -1, 0.5].forEach((sample, index) => encoded.writeFloatLE(sample, index * 4));
    const values = decodePcm(encoded, 2, 2, 'float32');
    encoded.fill(0);
    assert.deepEqual(values, Float32Array.of(0.625, -0.25, -1, 0.5));
    assert.deepEqual(decodePcm(null, 2, 2, 'float32'), new Float32Array(4));
    assert.deepEqual(decodePcm(Buffer.from([0, 0, 128, 0, 0, 64]), 1, 2, 'pcm24'), Float32Array.of(-1, 0.5));
});

test('WASAPI packet clock preserves position gaps and estimates invalid timestamps', () => {
    const clock = new PacketClock(1000, 100000, () => 80);
    const first = clock.capture({ position: 500, qpcTime: 77, frames: 10, discontinuity: false });
    const second = clock.capture({ position: 520, qpcTime: 77.02, frames: 10, discontinuity: true });
    const third = clock.capture({ position: null, qpcTime: null, frames: 5, discontinuity: false });
    assert.deepEqual(clock.deliver(first), {
        firstFrame: 500, devicePosition: 500, monotonicTime: 77, timestamp: 177000,
        timestampEstimated: false, frames: 10, discontinuity: false, droppedFrames: 0
    });
    assert.deepEqual(clock.deliver(third), {
        firstFrame: 530, devicePosition: null, monotonicTime: 77.03, timestamp: 177030,
        timestampEstimated: true, frames: 5, discontinuity: true, droppedFrames: 20
    });
    assert.equal(second.firstFrame, 520);
    assert.equal(clock.deviceMissingFrames, 10);
    assert.equal(clock.deviceDiscontinuities, 1);
});
