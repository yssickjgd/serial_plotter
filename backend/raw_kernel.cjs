/** Reframe retained acquisition chunks with the same stream rules as the preview. */
const { RawFrameParser, rawFollowEndReasons } = require('../rawFrameParser');

function liveRawCuts(parser, { kind, bytes, metadata, arrival, idleOnly }) {
    const pushing = kind === 'raw-live-push';
    const before = parser.length, sequence = pushing ? metadata?.byteOffset : parser.nextByte;
    const streamEnded = !pushing && idleOnly === false;
    const ended = parser.idleGapSeconds > 0 &&
        (pushing ? metadata?.arrival : arrival) >= parser.deadline;
    const ends = [];
    let cursor = sequence - before;
    parser.onFrameParsed = (_bytes, _time, _timestamp, frame) => {
        const length = frame.endByte - frame.byteOffset, reason = rawFollowEndReasons.indexOf(frame.endReason);
        if (frame.byteOffset !== cursor || reason < 0 || length <= 0 || length >= (1 << 29))
            throw new RangeError('Raw live frame boundary is invalid');
        ends.push(length * 8 + reason);
        cursor = frame.endByte;
    };
    try {
        if (pushing) {
            if (!(bytes instanceof Uint8Array) || !Number.isFinite(metadata?.timestamp) ||
                !Number.isFinite(metadata?.arrival) || !Number.isSafeInteger(sequence))
                throw new TypeError('Raw live chunk metadata is invalid');
            parser.appendData(bytes, metadata);
        } else if (streamEnded) parser.flushPending();
        else if (ended && before) {
            parser._flushUnmatched();
            parser.deadline = NaN;
        }
    } finally { parser.onFrameParsed = null; }
    if (cursor !== sequence + (pushing ? bytes.length : 0) - parser.length)
        throw new RangeError('Raw live projection does not cover the completed bytes');
    return { before, after: parser.length, sequence, gapBefore: pushing && ended, streamEnded,
        ends: Uint32Array.from(ends),
        deadline: parser.length && parser.idleGapSeconds ? parser.deadline : null };
}

function createRawReplay() {
    const streams = new Map();
    function open(format, state) {
        const parser = new RawFrameParser();
        parser.setFormat(format);
        parser.suspendTimers = true;
        if (state) {
            parser.restoreReplayState(state);
            parser._restoreLocalFollowScan();
        }
        return parser;
    }

    function batch(parser, actions, snapshot, notifyInput = false) {
        if (!parser || !Array.isArray(actions)) throw new RangeError('Raw replay batch is invalid');
        const records = [];
        let input = 0;
        parser.onFrameParsed = (bytes, _time, _timestamp, metadata) => records.push({ bytes, metadata });
        if (notifyInput) parser.onRawData = () => records.push({ input });
        try {
            for (const action of actions) {
                if (action.reset) {
                    parser.reset();
                    parser.frameCount = parser.failCount = 0;
                } else if (Number.isSafeInteger(action.boundary)) {
                    parser.flushPending();
                    records.push({ boundary: action.boundary, checkpoint: action.checkpoint });
                } else if (Number.isFinite(action.idle)) {
                    if (parser.boundary === 'idle' && parser.idleGapSeconds && parser.length && action.idle >= parser.deadline) {
                        if (parser.arrayFraming || parser.protocolScanner) parser._flushUnmatched();
                        else parser._emit(false);
                        parser.deadline = NaN;
                    }
                } else {
                    if (!(action.bytes instanceof Uint8Array) || !Number.isFinite(action.metadata?.timestamp) ||
                        !Number.isFinite(action.metadata?.arrival) || !Number.isSafeInteger(action.metadata?.byteOffset))
                        throw new TypeError('Raw replay chunk metadata is invalid');
                    parser.appendData(action.bytes, action.metadata);
                }
                input++;
            }
            return { records, frameCount: parser.frameCount, ...(snapshot && { state: parser.replayState() }) };
        } finally {
            parser.onFrameParsed = null;
            parser.onRawData = null;
        }
    }

    function run(task) {
        const { kind, stream, format, state, actions, snapshot } = task;
        if (kind === 'raw-replay-recover') return batch(open(format, state), actions, true, task.notifyInput);
        if (typeof stream !== 'string' || !stream.length || stream.length > 128)
            throw new RangeError('Raw replay stream identifier is invalid');
        if (kind === 'raw-replay-open' || kind === 'raw-live-open') {
            streams.set(stream, open(format, state));
            return null;
        }
        if (kind === 'raw-replay-close' || kind === 'raw-live-close') return streams.delete(stream);
        const parser = streams.get(stream);
        if (parser && (kind === 'raw-live-push' || kind === 'raw-live-flush')) return liveRawCuts(parser, task);
        if (kind !== 'raw-replay-batch') throw new RangeError('Raw replay batch is invalid');
        return batch(parser, actions, snapshot);
    }
    return { run };
}

module.exports = { createRawReplay };
