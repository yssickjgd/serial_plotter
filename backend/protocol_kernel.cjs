/** Run the existing protocol grammar and history jobs inside the backend. */
const { Protocol } = require('../protocolEngine');
const { createHistoryTaskProcessor } = require('../historyWorkers');
const { createMonitorSearchProcessor } = require('../monitorSearch');
const { MappedTextDecoder, TextCharacterCounter } = require('../textCodec');
const { MonitorTextLayout: { appendCompactTokens } } = require('../monitorView');
const { protocolCsvFields, protocolRecordIsSuccessful, structuredCsvChunks } = require('../protocolRecords');
const { parsedTextChunks } = require('../engineExport');
const { protocolFieldProjection } = require('../dataEngine');

const historyKinds = new Set(['protocol-decode', 'protocol-stream-check', 'monitor-search', 'text-count', 'text-prepare']);
const dependencies = { Protocol, createMonitorSearchProcessor, MappedTextDecoder, TextCharacterCounter, appendCompactTokens };

function runProtocol(task) {
    if (task?.kind === 'protocol-csv-export' || task?.kind === 'protocol-text-export') return exportProtocolBatch(task);
    if (task?.kind === 'protocol-encode') {
        let ruleResults;
        const bytes = Protocol.encode(task.schema, task.messageId, task.fields, { sequence: task.sequence, layout: task.layout,
            onRuleResults: results => { ruleResults = results; } });
        return { bytes, ruleResults };
    }
    if (!historyKinds.has(task?.kind)) throw new RangeError('Unsupported protocol history task');
    if (task.kind === 'monitor-search' && task.orders?.length === 0) return [];
    const mappings = task.kind === 'protocol-decode' && task.mappingKey ? new Map(JSON.parse(task.mappingKey)) : null;
    if (mappings) task = { ...task, schema: Protocol.compile(task.schema) };
    const work = createHistoryTaskProcessor(task, dependencies);
    while (!work.step(Infinity)) {}
    const result = work.result();
    if (task.kind === 'text-prepare') result.layouts = [...result.layouts];
    if (mappings) return result.map(record => ({ record, projection: packProjection(record, task.schema, mappings) }));
    return result;
}

function packProjection(record, schema, mappings) {
    if (record.valid === false) return null;
    const { values, markers, messages } = protocolFieldProjection(record, schema, mappings);
    return { messages, values: [...values], markers: [...markers].filter(([, value]) => value !== undefined) };
}

function exportProtocolBatch(task) {
    const { start, times, labels, options = {}, columnPaths } = task;
    const records = runProtocol({ ...task, kind: 'protocol-decode' });
    if (task.kind === 'protocol-text-export') {
        const frames = { length: records.length, timestampAt: index => times?.[index], frameAt: index => ({ time: labels?.[index] }) };
        const source = { kind: 'protocol', frames, decodeRecord: index => records[index] };
        return [...parsedTextChunks({ source, fieldPaths: options.fieldPaths }, options)].join('');
    }
    if (!columnPaths) {
        const paths = new Set();
        let accepted = 0;
        for (const record of records) {
            if (options.successfulOnly && !protocolRecordIsSuccessful(record)) continue;
            accepted++;
            for (const field of protocolCsvFields(record, options)) paths.add(field.path);
        }
        return { columnPaths: [...paths], accepted };
    }
    const frames = { length: records.length, orderAt: index => start + index, timestampAt: index => times?.[index] };
    return [...structuredCsvChunks(frames, index => records[index], { ...options, columnPaths, indexOffset: start })].join('');
}

function createProtocolStreams() {
    const streams = new Map();
    function run(task, active = streams) {
        const { kind, stream } = task;
        if (typeof stream !== 'string' || !stream.length || stream.length > 128)
            throw new RangeError('Protocol stream identifier is invalid');
        if (kind === 'protocol-stream-batch' && task.format) {
            // Live recovery supplies its unfinished tail plus the new bytes. An
            // ephemeral stream keeps cancelled or failed requests from retaining state.
            const isolated = new Map();
            run({ ...task.format, kind: 'protocol-stream-open', stream }, isolated);
            return run({ kind, stream, chunks: task.chunks }, isolated);
        }
        if (kind === 'protocol-stream-open') {
            const { schema, deferDecode, maxFields, mappingKey, idleTimeoutMs = 0 } = task;
            if (!schema || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 2147483647)
                throw new RangeError('Protocol stream format is invalid');
            if (!active.has(stream) && active.size >= 64) throw new RangeError('Protocol stream limit exceeded');
            const parser = new Protocol.StreamParser(schema, { deferDecode, maxDecodedFields: maxFields });
            const mappings = mappingKey ? new Map(JSON.parse(mappingKey)) : null;
            const state = { parser, idleTimeoutMs, mappingKey, deadline: null, events: [] };
            parser.onFrameParsed = (record, time, bytes, timestamp, metadata) => {
                const event = { record, time, bytes, timestamp, metadata };
                if (mappings && !deferDecode) event.projection = packProjection(record, parser.protocol, mappings);
                state.events.push(event);
            };
            parser.onFrameError = (reason, time, bytes, metadata) =>
                state.events.push({ reason, time, bytes, timestamp: metadata.timestamp, metadata });
            active.set(stream, state);
            return { events: [], pending: 0, deadline: null };
        }
        if (kind === 'protocol-stream-close') return active.delete(stream);
        const state = active.get(stream);
        if (!state) throw new RangeError('Protocol stream is not open');
        const { parser, idleTimeoutMs } = state;
        const append = ({ bytes, stamp }) => {
            const arrival = stamp?.arrival;
            if (!(bytes instanceof Uint8Array)) throw new TypeError('Protocol stream bytes must be a Uint8Array');
            if (!Number.isFinite(arrival)) throw new RangeError('Protocol stream arrival is invalid');
            if (state.deadline !== null && arrival >= state.deadline) parser.flushPending('timeout');
            parser.appendData(bytes, stamp);
            state.deadline = parser.length && idleTimeoutMs ? arrival + idleTimeoutMs : null;
        };
        const flush = ({ arrival, idleOnly, reason }) => {
            if (state.deadline !== null && arrival >= state.deadline) {
                parser.flushPending('timeout');
                state.deadline = null;
            }
            if (!idleOnly) {
                parser.flushPending(reason);
                state.deadline = null;
            }
        };
        if (kind === 'protocol-stream-push') append(task);
        else if (kind === 'protocol-stream-flush') flush(task);
        else if (kind === 'protocol-stream-batch') {
            if (!Array.isArray(task.chunks) || task.chunks.length > 256) throw new RangeError('Protocol replay batch is invalid');
            for (const chunk of task.chunks) {
                if (chunk.bytes?.length) append(chunk);
                if (chunk.boundary) {
                    flush(chunk.boundary);
                    state.events.push({ boundary: chunk.boundary });
                }
            }
        } else throw new RangeError('Unsupported protocol stream task');
        const { events, deadline } = state;
        state.events = [];
        return { events, pending: parser.length, deadline, ...(state.mappingKey && { mappingKey: state.mappingKey }) };
    }
    return { run };
}

module.exports = { createProtocolStreams, runProtocol };
