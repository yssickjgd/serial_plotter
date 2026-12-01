'use strict';

const { decodeAnalysisJob, encodeAnalysisJob } = require('../v3Backend.js');

const lane = process.argv[2];
const bufferLimit = 448 * 1048576;
const historyKinds = new Set([
    'protocol-decode', 'protocol-stream-check', 'monitor-search', 'text-count', 'text-prepare',
    'protocol-csv-export', 'protocol-text-export', 'protocol-encode'
]);
const workspaceContext = new Map();
let protocolStreams;
let historyStreams;
let rawReplay;
let rawCapture;

async function run(task) {
    if (task?.kind === 'ping') return { pid: process.pid };
    if (lane === 'workspace' && task?.kind === 'workspace-sync')
        return require('./workspace_kernel.cjs').runWorkspace(task, workspaceContext);
    if (lane === 'workspace' && task?.kind === 'protocol-sync')
        return require('./protocol_sync_kernel.cjs').runProtocolSync(task, workspaceContext);
    if (lane === 'capture' && task?.kind === 'capture-projection') {
        let protocol;
        if (task.protocol) {
            protocolStreams ??= require('./protocol_kernel.cjs').createProtocolStreams();
            protocol = protocolStreams.run(task.protocol);
        }
        rawCapture ??= require('./raw_kernel.cjs').createRawReplay();
        return { protocol, raw: rawCapture.run(task.raw) };
    }
    if (lane === 'analysis' && historyKinds.has(task?.kind))
        return require('./protocol_kernel.cjs').runProtocol(task);
    if (lane === 'analysis' && task?.kind === 'text-export')
        return require('./text_kernel.cjs').runTextExport(task);
    if (lane === 'analysis' && ['raw-replay-open', 'raw-replay-batch', 'raw-replay-close', 'raw-replay-recover'].includes(task?.kind)) {
        rawReplay ??= require('./raw_kernel.cjs').createRawReplay();
        return rawReplay.run(task);
    }
    if (lane === 'analysis' && ['protocol-stream-open', 'protocol-stream-batch', 'protocol-stream-close'].includes(task?.kind)) {
        historyStreams ??= require('./protocol_kernel.cjs').createProtocolStreams();
        return historyStreams.run(task);
    }
    if (lane === 'capture' && ['protocol-stream-open', 'protocol-stream-push', 'protocol-stream-flush',
        'protocol-stream-close'].includes(task?.kind)) {
        protocolStreams ??= require('./protocol_kernel.cjs').createProtocolStreams();
        return protocolStreams.run(task);
    }
    throw new TypeError('后端计算任务类型无效');
}

async function reply(body) {
    let result, ok = 1;
    try {
        const task = decodeAnalysisJob(body);
        const value = await run(task);
        try { result = encodeAnalysisJob(value); }
        catch (error) {
            if (task.kind === 'protocol-decode' && error instanceof RangeError)
                error.code = task.records.length === 1 ? 'protocol-wire-limit' : 'protocol-batch-limit';
            throw error;
        }
    } catch (error) {
        ok = 0;
        result = encodeAnalysisJob({ message: error.message ?? String(error), code: error.code });
    }
    const head = Buffer.alloc(5);
    head.writeUInt32LE(result.byteLength);
    head[4] = ok;
    await new Promise((resolve, reject) => {
        process.stdout.write(head);
        process.stdout.write(Buffer.from(result), error => error ? reject(error) : resolve());
    });
}

async function main() {
    const head = Buffer.alloc(4);
    let offset = 0, body;
    for await (const chunk of process.stdin) {
        let start = 0;
        while (start < chunk.length) {
            const destination = body ? new Uint8Array(body) : head;
            const length = Math.min(destination.length - offset, chunk.length - start);
            destination.set(chunk.subarray(start, start + length), offset);
            offset += length;
            start += length;
            if (offset !== destination.length) continue;
            offset = 0;
            if (body) {
                await reply(body);
                body = undefined;
            } else {
                const size = head.readUInt32LE();
                if (size < 8 || size > bufferLimit) throw new RangeError('任务数据大小无效');
                body = new ArrayBuffer(size);
            }
        }
    }
}

process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0);
    console.error(error.message);
    process.exit(1);
});
main().catch(error => {
    if (error.code !== 'EPIPE') {
        console.error(error.message);
        process.exitCode = 1;
    }
});
