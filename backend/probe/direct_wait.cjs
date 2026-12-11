const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const HIGH_RESOLUTION = 0x2;
const TIMER_MODIFY_STATE = 0x2;
const SYNCHRONIZE = 0x100000;
const MAX_WAIT_MS = 20;
const WAIT_OBJECT_0 = 0;

let api;
function loadTimers() {
    const kernel = require('koffi').load('kernel32.dll');
    return {
        create: kernel.func('void * __stdcall CreateWaitableTimerExW(void *, void *, uint32_t, uint32_t)'),
        arm: kernel.func('int __stdcall SetWaitableTimer(void *, const int64_t *, int32_t, void *, void *, int)'),
        wait: promisify(kernel.func('uint32_t __stdcall WaitForSingleObject(void *, uint32_t)').async),
        close: kernel.func('int __stdcall CloseHandle(void *)')
    };
}

function createDirectWait(rate) {
    if (process.platform !== 'win32' || 1000 / rate > MAX_WAIT_MS) return null;
    let handle;
    try {
        api ??= loadTimers();
        handle = api.create(null, null, HIGH_RESOLUTION, TIMER_MODIFY_STATE | SYNCHRONIZE);
    } catch {
        return null;
    }
    if (!handle) return null;
    const dueTime = Buffer.alloc(8);
    function close() {
        if (handle) api.close(handle);
        handle = null;
    }
    return {
        sleep: async (ms, signal) => {
            signal.throwIfAborted();
            if (handle) {
                const deadline = performance.now() + ms;
                dueTime.writeBigInt64LE(-BigInt(Math.max(1, Math.ceil(ms * 10000))));
                try {
                    // The driver performs at most one wait at a time, off the Node event loop.
                    if (api.arm(handle, dueTime, 0, null, null, 0) &&
                        await api.wait(handle, Math.ceil(ms) + MAX_WAIT_MS) === WAIT_OBJECT_0) {
                        signal.throwIfAborted();
                        return;
                    }
                } catch (error) {
                    if (signal.aborted) throw error;
                }
                close();
                ms = deadline - performance.now();
            }
            if (ms > 0) await delay(ms, undefined, { signal });
        },
        close,
        get mode() { return handle ? 'windows-high-resolution' : 'node-timer'; }
    };
}

module.exports = { createDirectWait };
