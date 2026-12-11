/** Causal sampling for one custom protocol source. */
const { randomUUID } = require('node:crypto');
const { SynchronizedFrames } = require('../engineFrames');
const { applyWorkspaceDelta, packWorkspaceDelta } = require('../workspaceProjection');
const { queryWorkspace } = require('./workspace_kernel.cjs');

async function runProtocolSync(task, context) {
    const { key, revision, operation, options, operations = [], initial } = task;
    if (typeof key !== 'string' || key.length > 64) throw new RangeError('协议同步表编号无效');
    const tables = context.get('protocolTables') ?? new Map();
    context.set('protocolTables', tables);
    if (operation === 'dispose') {
        tables.delete(key);
        return null;
    }
    if (operation === 'wavelet-samples') return queryWorkspace(task, tables.get(key));
    if (operation !== 'collect' || !Array.isArray(operations) || operations.length > 65536)
        throw new RangeError('协议同步表操作无效');
    let table = tables.get(key);
    if (!table || table.revision !== revision) {
        if (!tables.has(key) && tables.size >= 64) throw new RangeError('协议同步表数量超出限制');
        const { channelCount, capacity, sampleRate, expiry, definitions, names, symbolVersion, channelPacketGroups } = options;
        const frames = new SynchronizedFrames(channelCount, capacity, { sampleRate, expiry, definitions, names, symbolVersion });
        frames.channelPacketGroups = channelPacketGroups;
        const workspace = { epoch: revision, numericSource: { frames }, cursors: new Map(), protocolTable: true, onChange() {} };
        if (initial) {
            applyWorkspaceDelta(workspace, initial);
            if (initial.evaluator) frames.engine.restoreCheckpoint(initial.evaluator);
        }
        table = { revision, id: randomUUID(), workspace, frames, lastOperation: task.acknowledged ?? 0 };
        tables.set(key, table);
    }
    const { frames } = table;
    if (options.channelPacketGroups) frames.channelPacketGroups = options.channelPacketGroups;
    if (options.capacity !== frames.capacity) frames.resize(options.capacity);
    if (task.retainedFirst > frames.head) frames.discardOldest(task.retainedFirst - frames.head);
    for (const entry of operations) {
        if (entry.sequence !== undefined && entry.sequence <= table.lastOperation) continue;
        if (entry.type === 'ingest') frames.ingest(entry.timestamp, entry.values, entry.origin);
        else if (entry.type === 'advance') frames.advance(entry.timestamp);
        else if (entry.type === 'stop') {
            if (frames.active) { frames.stop(); frames.version++; }
        }
        else if (entry.type === 'synchronization')
            frames.updateSynchronization(entry.settings, { timestamp: entry.timestamp, resetChannels: entry.resetChannels });
        else if (entry.type === 'definitions') {
            frames.names = entry.names;
            const settings = { ...entry.options, numberMap: entry.options?.numberMap && new Map(entry.options.numberMap) };
            await frames.updateDefinitions(entry.definitions, settings);
        } else throw new RangeError('协议同步表操作无效');
        if (entry.sequence !== undefined) table.lastOperation = entry.sequence;
    }
    return { ...packWorkspaceDelta(table.workspace, table.id, task.since), lastOperation: table.lastOperation };
}

module.exports = { runProtocolSync };
