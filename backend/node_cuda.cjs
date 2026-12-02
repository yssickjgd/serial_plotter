'use strict';

const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { prepareCuda, runtimeDirectory } = require('./node_cuda_runtime.cjs');

const doubleComplex = 0x69;
const forward = -1;
const hostToDevice = 1;
const deviceToHost = 2;
const complexBytes = 16;
const maxWorkSize = 64 * 1024 ** 2;

function directories() {
    const paths = [...(process.env.SERIALPLOTTER_CUDA_ROOT ? [process.env.SERIALPLOTTER_CUDA_ROOT] : []),
        ...(process.env.CUDA_PATH ? [process.env.CUDA_PATH] : [])];
    const root = process.platform === 'win32'
        ? join(process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA GPU Computing Toolkit', 'CUDA')
        : '/usr/local';
    try {
        const prefix = process.platform === 'win32' ? /^v\d/ : /^cuda(?:-\d|$)/;
        const installs = readdirSync(root, { withFileTypes: true })
            .filter(entry => prefix.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()))
            .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
        paths.push(...installs.map(name => join(root, name)));
    } catch { /* A system or managed install can be absent. */ }
    const subdirs = process.platform === 'win32' ? ['bin/x64', 'bin'] : ['lib', 'lib64', 'targets/x86_64-linux/lib'];
    paths.push(runtimeDirectory);
    const candidates = paths.flatMap(path => [...subdirs.map(dir => join(path, dir)), path]);
    return [...new Set([...candidates, ''])];
}

function check(status, operation) {
    if (status !== 0) throw new Error(operation + ' failed with status ' + status);
}

function bind(runtime, fft) {
    return {
        count: runtime.func('int cudaGetDeviceCount(_Out_ int *)'),
        malloc: runtime.func('int cudaMalloc(_Out_ void **, size_t)'),
        mallocHost: runtime.func('int cudaMallocHost(_Out_ void **, size_t)'),
        free: runtime.func('int cudaFree(void *)'),
        freeHost: runtime.func('int cudaFreeHost(void *)'),
        copy: runtime.func('int cudaMemcpy(void *, const void *, size_t, int)'),
        plan: fft.func('int cufftPlan1d(_Out_ int *, int, int, int)'),
        exec: fft.func('int cufftExecZ2Z(int, void *, void *, int)'),
        destroy: fft.func('int cufftDestroy(int)')
    };
}

function session(koffi, api) {
    let size, bytes, plan, device, host, interleaved;

    function release() {
        if (plan != null) api.destroy(plan);
        if (device != null) api.free(device);
        if (host != null) api.freeHost(host);
        size = bytes = plan = device = host = interleaved = null;
    }

    function prepare(length) {
        release();
        const planOut = [null], deviceOut = [null], hostOut = [null];
        bytes = length * complexBytes;
        check(api.plan(planOut, length, doubleComplex, 1), 'cufftPlan1d');
        plan = planOut[0];
        check(api.malloc(deviceOut, bytes), 'cudaMalloc');
        device = deviceOut[0];
        check(api.mallocHost(hostOut, bytes), 'cudaMallocHost');
        host = hostOut[0];
        interleaved = new Float64Array(koffi.view(host, bytes));
        size = length;
    }

    return {
        transform(real, imaginary, centers) {
            if (size !== real.length) prepare(real.length);
            for (let i = 0, index = 0; i < size; i++, index += 2) {
                interleaved[index] = real[i];
                interleaved[index + 1] = imaginary[i];
            }
            check(api.copy(device, host, bytes, hostToDevice), 'cudaMemcpy host to device');
            // Wavelet rows contain the conjugated frequency spectrum, as on the CPU path.
            check(api.exec(plan, device, device, forward), 'cufftExecZ2Z');
            check(api.copy(host, device, bytes, deviceToHost), 'cudaMemcpy device to host');
            for (const center of centers) {
                const index = center * 2;
                real[center] = interleaved[index];
                imaginary[center] = interleaved[index + 1];
            }
        },
        release
    };
}

async function createCuda() {
    if (!['win32', 'linux'].includes(process.platform) || process.arch !== 'x64') return null;
    let koffi;
    try { koffi = require('koffi'); } catch { return null; }
    const names = process.platform === 'win32'
        ? [['cudart64_13.dll', 'cufft64_12.dll'], ['cudart64_12.dll', 'cufft64_11.dll']]
        : [['libcudart.so.13', 'libcufft.so.12'], ['libcudart.so.12', 'libcufft.so.11']];
    for (const directory of directories()) {
        for (const [runtimeName, fftName] of names) {
            let runtime, fft;
            let api;
            try {
                runtime = koffi.load(join(directory, runtimeName), { global: true });
                fft = koffi.load(join(directory, fftName));
                api = bind(runtime, fft);
                const count = [0];
                if (api.count(count) !== 0 || !count[0]) throw new Error('CUDA device unavailable');
                const probe = session(koffi, api);
                try {
                    const real = new Float64Array(32);
                    real[0] = 1;
                    probe.transform(real, new Float64Array(32), [0]);
                    if (real[0] !== 1) throw new Error('CUDA FFT probe failed');
                } finally { probe.release(); }
            } catch {
                fft?.unload();
                runtime?.unload();
                continue;
            }
            return {
                calculate(_task, processor) {
                    let computed = false, unavailable = false;
                    const { transform, release } = session(koffi, api);
                    try {
                        while (!processor.step(Infinity, (real, imaginary, centers) => {
                            if (unavailable || real.length * complexBytes > maxWorkSize) return false;
                            try {
                                transform(real, imaginary, centers);
                                computed = true;
                                return true;
                            } catch {
                                unavailable = true;
                                return false;
                            }
                        })) {}
                        return computed ? { ...processor.result(), computeEngine: 'cuda' } : null;
                    } finally {
                        release();
                    }
                }
            };
        }
    }
    return null;
}

module.exports = { createCuda, prepareCuda };
