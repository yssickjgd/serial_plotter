'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { access, copyFile, mkdir, mkdtemp, rename, rm, unlink } = require('node:fs/promises');
const { basename, dirname, join, resolve } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const cache = resolve(__dirname, '..', '.runtime-v3');
const release = '12.3.2';
const runtimeDirectory = join(cache, 'cuda-' + release + '-' + process.platform + '-' + process.arch);
const baseUrl = 'https://developer.download.nvidia.com/compute/cuda/redist/';

// SHA-256 and byte counts from NVIDIA's immutable redistrib_12.3.2.json release manifest.
const archives = {
    win32: [
        { path: 'cuda_cudart/windows-x86_64/cuda_cudart-windows-x86_64-12.3.101-archive.zip',
            sha256: '310a71bc9c92d6e61eeddf3489cc195519665fbfaca16c618b03da0ac5ea9f7d', size: 2463054,
            library: 'bin/cudart64_12.dll' },
        { path: 'libcufft/windows-x86_64/libcufft-windows-x86_64-11.0.12.1-archive.zip',
            sha256: 'c961016efe08da23f481f76efd8be0c2767496aaa7afead51789460ebac81cee', size: 96311678,
            library: 'bin/cufft64_11.dll' }
    ],
    linux: [
        { path: 'cuda_cudart/linux-x86_64/cuda_cudart-linux-x86_64-12.3.101-archive.tar.xz',
            sha256: 'e37d478d1e7a10490d55fb87a5ef379a18c648f3010e1d3687c4298ddc3e9e19', size: 1088388,
            library: 'lib/libcudart.so.12' },
        { path: 'libcufft/linux-x86_64/libcufft-linux-x86_64-11.0.12.1-archive.tar.xz',
            sha256: 'db057e20e123124fa43e71c97276a8bb02bb14dcdd467e901f542217ca603a48', size: 172057020,
            library: 'lib/libcufft.so.11' }
    ]
};

function hasDriver() {
    let driver;
    try {
        driver = require('koffi').load(process.platform === 'win32' ? 'nvcuda.dll' : 'libcuda.so.1');
        const init = driver.func('int cuInit(unsigned int)');
        const getVersion = driver.func('int cuDriverGetVersion(_Out_ int *)');
        const getCount = driver.func('int cuDeviceGetCount(_Out_ int *)');
        const version = [0], count = [0];
        return init(0) === 0 && getVersion(version) === 0 && version[0] >= 12030 &&
            getCount(count) === 0 && count[0] > 0;
    } catch { return false; }
    finally { driver?.unload(); }
}

async function download(component, filename) {
    const signal = AbortSignal.timeout(300000);
    const response = await fetch(new URL(component.path, baseUrl), { signal });
    if (!response.ok || !response.body) throw new Error('NVIDIA CUDA 运行库下载失败（HTTP ' + response.status + '）');
    const sha256 = createHash('sha256');
    let size = 0;
    const digest = new Transform({
        transform(chunk, encoding, callback) {
            size += chunk.length;
            if (size > component.size) return callback(new Error('NVIDIA CUDA 运行库大小与发布清单不符'));
            sha256.update(chunk);
            callback(null, chunk);
        }
    });
    await pipeline(Readable.fromWeb(response.body), digest, createWriteStream(filename, { flags: 'wx' }), { signal });
    if (size !== component.size || sha256.digest('hex') !== component.sha256)
        throw new Error('NVIDIA CUDA 运行库与发布清单校验不符');
}

async function install(component, staging, ready) {
    const archive = join(staging, basename(component.path));
    await download(component, archive);
    await run('tar', ['-xf', archive, '-C', staging], { windowsHide: true, timeout: 120000 });
    const extracted = join(staging, basename(component.path).replace(/\.(zip|tar\.xz)$/, ''));
    const destination = join(ready, component.library);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(extracted, component.library), destination);
    const license = join(ready, component.path.split('/')[0] + '-LICENSE');
    try { await copyFile(join(extracted, 'LICENSE'), license); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await copyFile(join(extracted, 'LICENSE.txt'), license);
    }
    await unlink(archive);
    await rm(extracted, { recursive: true, force: true });
}

async function ready(components) {
    return (await Promise.all(components.map(component => access(join(runtimeDirectory, component.library))
        .then(() => true, () => false)))).every(Boolean);
}

async function prepareCuda(report = console.log) {
    const components = process.arch === 'x64' && archives[process.platform];
    if (!components || !hasDriver()) return false;
    if (await ready(components)) return true;
    await mkdir(cache, { recursive: true });
    const staging = await mkdtemp(join(cache, 'cuda-download-'));
    const destination = join(staging, 'runtime');
    try {
        report('正在下载 NVIDIA CUDA 运行库和 cuFFT…');
        for (const component of components) await install(component, staging, destination);
        try { await rename(destination, runtimeDirectory); }
        catch (error) { if (!await ready(components)) throw error; }
        return true;
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

module.exports = { prepareCuda, runtimeDirectory };
