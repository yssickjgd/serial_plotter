const test = require('node:test');
const assert = require('node:assert/strict');
const { bootArrayApplication } = require('./helpers/widgetAppHarness');

test('V3 title login switches all connections to Python and consolidates the saved Bridge serial mode', async t => {
    let socket, releaseRequests = 0;
    class Socket {
        constructor() { socket = this; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { cmd, id } = JSON.parse(data);
            let reply = { id, ok: true };
            if (cmd === 'pair') reply = { ...reply, session: 'test', instance: 'local' };
            if (cmd === 'list') reply.devices = [];
            if (cmd === 'open') reply.stream = 'bytes';
            assert.notEqual(cmd, 'release', 'Logout bypasses the streaming connection');
            this.onmessage({ data: JSON.stringify(reply) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const f = bootArrayApplication({ version: 3, global: { connType: 'bridge-serial' }, widgets: [],
        serialSources: { nextNumber: 4, bridgeBindings: [{ id: 'primary', path: 'COM3', identity: '0'.repeat(64) },
            { id: 'serial-3', path: 'COM518', identity: '0'.repeat(64) }],
            entries: [{ id: 'serial-2', name: '网络', mode: 'tcp-client', host: '127.0.0.1', port: '7000' },
                { id: 'serial-3', name: '附加串口', mode: 'serial' }] } },
    { location: new URL('http://127.0.0.1:40001/'), WebSocket: Socket,
        fetch: async url => {
            if (String(url).endsWith('/api/v3/release')) {
                releaseRequests++;
                socket.close();
                return { ok: true, status: 204 };
            }
            return { ok: true, async json() { return { protocol: 3, instance: 'local' }; } };
        } });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(f.get('backend-session-action').textContent, '登录');
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
    f.selectConnection();
    const modes = f.get('conn-type');
    assert.equal(modes.value, 'serial');
    assert.deepEqual(modes.options.map(option => option.value), ['serial', 'tcp-client', 'tcp-server', 'udp', 'microphone']);
    assert.equal(modes.options.find(option => option.value === 'tcp-client').disabled, true);
    const audioOutput = f.get('audio-kind').options.find(option => option.value === 'output');
    assert.equal(audioOutput.disabled, true);
    assert.equal(f.app.getConfig().global.pythonSerialPath, 'COM3');
    assert.equal(f.app.serialSources.get('serial-3').settings.pythonSerialPath, 'COM518');
    assert.equal(f.get('serial-2-connect').disabled, true);
    assert.equal(typeof f.app.serialSources.get('serial-2').adapter.connect, 'undefined');
    assert.equal(f.get('send-connection-source').options.find(option => option.value === 'serial-2').disabled, true);
    f.change('conn-type', 'tcp-client');
    assert.equal(modes.value, 'serial');
    f.click('serial-manager-close');
    f.click('backend-session-action');
    assert.equal(f.get('backend-login-dialog').open, true);
    f.get('python-access-code').value = '123';
    f.get('backend-login-form').dispatchEvent({ type: 'submit' });
    await f.tick(10);
    assert.equal(f.get('backend-session-action').textContent, '退出');
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    assert.ok(f.app.serialSources.get('serial-2').adapter instanceof f.S.PythonSource);
    assert.equal(audioOutput.disabled, false);
    assert.equal(f.get('send-connection-source').options.find(option => option.value === 'serial-2').disabled, false);
    f.click('btn-connect');
    await f.tick(10);
    assert.equal(f.app.serialSources.get('serial-2').connected, true);
    const oldSocket = socket;
    oldSocket.close();
    assert.equal(f.get('backend-session-status').textContent, '后端已掉线');
    await f.app.python.bind('http://127.0.0.1:40001');
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    f.app.service.onError(Object.assign(new Error('Session detached'), { code: 'analysis-session-inactive' }));
    assert.equal(f.get('format-apply-status').hidden, true);
    let confirmations = 0;
    f.window.confirm = () => { confirmations++; return true; };
    f.click('backend-session-action');
    await f.tick(10);
    assert.equal(releaseRequests, 1);
    assert.equal(confirmations, 1);
    assert.equal(f.app.serialSources.get('serial-2').connected, false);
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
    assert.equal(f.get('serial-2-connect').disabled, true);
    assert.equal(audioOutput.disabled, true);
});
