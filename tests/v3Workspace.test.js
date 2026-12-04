const test = require('node:test');
const assert = require('node:assert/strict');
const { bootArrayApplication } = require('./helpers/widgetAppHarness');

test('opening the file prompts for login and can continue directly to the Web trial', async t => {
    const f = bootArrayApplication();
    t.after(() => f.app.dispose());
    await f.tick(10);
    const dialog = f.get('backend-login-dialog');
    assert.equal(dialog.open, true);
    assert.equal(f.get('backend-login-address-group').hidden, false);
    assert.equal(f.get('backend-login-code-group').hidden, true);
    assert.match(dialog.textContent, /无需登录.*串口.*麦克风.*TCP.*UDP.*音频/);
    assert.equal(f.get('backend-login-cancel').textContent, '继续使用 Web 试用版');
    f.click('backend-login-cancel');
    await f.tick(10);
    assert.equal(dialog.open, false);
    assert.equal(f.get('backend-session-status').textContent, 'Web 试用版');
});

test('a restarted backend on the same address prompts for login again', async t => {
    const sessionStorage = new Map([['serialplot_python_v3_session', JSON.stringify({
        session: 'old-session-token', instance: 'old-backend-instance'
    })]]);
    const f = bootArrayApplication(null, {
        location: new URL('http://127.0.0.1:7820/'), sessionStorage,
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: 'new-backend-instance' }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(f.get('backend-login-dialog').open, true);
    assert.equal(f.get('backend-login-code-group').hidden, false);
    assert.equal(sessionStorage.has('serialplot_python_v3_session'), false);
});

test('reloading with a valid session resumes the backend without opening the login dialog', async t => {
    const saved = { session: 'valid-session-token', instance: 'valid-backend-instance' };
    const sessionStorage = new Map([['serialplot_python_v3_session', JSON.stringify(saved)]]);
    let resumed;
    class Socket {
        constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { id, cmd, resume } = JSON.parse(data);
            assert.equal(cmd, 'pair');
            resumed = resume;
            this.onmessage({ data: JSON.stringify({ id, ok: true, ...saved }) });
        }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    const f = bootArrayApplication(null, {
        location: new URL('http://127.0.0.1:7820/'), sessionStorage, WebSocket: Socket,
        fetch: async () => ({ ok: true, json: async () => ({ protocol: 3, instance: saved.instance }) })
    });
    t.after(() => f.app.dispose());
    await f.tick(10);
    assert.equal(resumed, saved.session);
    assert.equal(f.get('backend-session-status').textContent, '已绑定后端');
    assert.equal(Boolean(f.get('backend-login-dialog').open), false);
});

test('V3 title login switches all connections to Python and consolidates the saved Bridge serial mode', async t => {
    let socket, releaseRequests = 0;
    let captureClears = 0, acknowledgeClear;
    class Socket {
        constructor() { socket = this; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
        send(data) {
            const { cmd, id } = JSON.parse(data);
            let reply = { id, ok: true };
            if (cmd === 'pair') reply = { ...reply, session: 'test', instance: 'local', captureReplay: { pending: false, retention: true } };
            if (cmd === 'capture-clear') {
                captureClears++;
                acknowledgeClear = () => this.onmessage({ data: JSON.stringify(reply) });
                return;
            }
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
    { location: new URL('http://127.0.0.1:40001/?engine=legacy'), WebSocket: Socket,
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
    assert.equal(f.get('backend-login-dialog').open, true);
    assert.equal(f.get('backend-login-code-group').hidden, false);
    assert.equal(f.get('backend-login-address-group').hidden, true);
    f.click('backend-login-cancel');
    f.selectConnection();
    const modes = f.get('conn-type');
    assert.equal(modes.value, 'serial');
    assert.deepEqual(modes.options.map(option => option.value), ['serial', 'tcp-client', 'tcp-server', 'udp', 'microphone']);
    assert.equal(modes.options.find(option => option.value === 'tcp-client').disabled, true);
    const audioOutput = f.get('audio-kind').options.find(option => option.value === 'output');
    assert.equal(audioOutput.disabled, true);
    assert.equal(f.app.getConfig().global.pythonSerialPath, 'COM3');
    assert.equal(f.app.getConfig().serialSources.bridgeBindings, undefined);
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
    assert.equal(f.get('backend-login-dialog').open, false);
    assert.ok(f.app.serialSources.get('serial-2').adapter instanceof f.S.PythonSource);
    assert.equal(audioOutput.disabled, false);
    assert.equal(f.get('send-connection-source').options.find(option => option.value === 'serial-2').disabled, false);
    f.click('workspace-channel-auto-map');
    assert.equal(captureClears, 1);
    assert.match(f.get('workspace-channel-status').textContent, /正在清空/);
    acknowledgeClear();
    await f.tick(10);
    assert.match(f.get('workspace-channel-status').textContent, /已清空采集缓冲/);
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
    assert.equal(f.get('backend-login-dialog').open, false);
    assert.equal(f.get('serial-2-connect').disabled, true);
    assert.equal(audioOutput.disabled, true);
});
