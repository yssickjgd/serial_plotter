from base64 import b64decode
import json
import math
from pathlib import Path
import shutil
import subprocess
import unittest

import numpy as np

from backend.history_jobs import history_job, supports_history_job
from backend.job_wire import decode_job


class HistoryJobTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node required for export parity")
    def test_bound_export_batches_match_browser_formats(self):
        result = subprocess.run(["node", "-e", """
const { encodeAnalysisJob } = require('./v3Backend');
const { FrameBuffer } = require('./frameBuffer');
const { SynchronizedFrames } = require('./engineFrames');
const { synchronizedCsvChunks, synchronizedCsvChunksInBackend, parsedTextChunks,
    parsedNumericTextChunksInBackend, parsedByteChunks, parsedByteChunksInBackend } = require('./engineExport');
const { captureExportChunks, captureBinaryChunksInBackend } = require('./captureExport');
const { waveletCsv, waveletCsvInBackend } = require('./waveletPlot');

async function parts(iterator) {
    const output = [];
    for await (const part of iterator) output.push(part);
    return output;
}
async function compare(name, local, remote, binary = false) {
    const expected = await parts(local);
    const tasks = [];
    const backend = { async runAnalysis(job) {
        tasks.push(Buffer.from(encodeAnalysisJob(job)).toString('base64'));
        return binary ? new Uint8Array() : '';
    } };
    const actual = await parts(remote(backend));
    const header = actual[0] && !binary ? actual[0] : '';
    return { name, expected: binary ? Buffer.concat(expected.map(value => Buffer.from(value))).toString('base64')
        : expected.join(''), tasks, header, binary };
}
async function run() {
    const results = [];
    const frames = new SynchronizedFrames(2, 1200, { sampleRate: 1000, expiry: { 0: .002 } });
    frames.multipleSources = true;
    frames.ingest(1000, new Map([[0, 2], [1, 1e-7]]), { order: 1, byteOffset: 7, sourceId: 'a,"原始"' });
    frames.advance(2050);
    const channels = [{ name: '温度,"℃"' }, { name: '压力' }];
    for (const settings of [{ timestamps: true, syncStates: true }, { timestamps: false, channelIndices: [1] }])
        results.push(await compare('synchronized CSV', synchronizedCsvChunks(frames, channels, settings),
            backend => synchronizedCsvChunksInBackend(frames, channels, backend, settings)));

    const rx = new FrameBuffer(2, 10), tx = new FrameBuffer(1, 10);
    tx.setRawMode(true);
    rx.append([1.2e-7, -0], Uint8Array.of(65), 'legacy', 5);
    tx.appendRaw(Uint8Array.of(0, 255), 'transmit', 6, 1003);
    rx.append([Infinity, -2e21], Uint8Array.of(0, 255, 66), 'receive', 7, 1004);
    const selected = { source: { kind: 'numeric', frames: rx }, channelIndices: [1, 0] };
    const flags = { timestamps: true, markers: true };
    results.push(await compare('parsed numeric text', parsedTextChunks(selected, flags),
        backend => parsedNumericTextChunksInBackend(selected, backend, flags)));
    const binary = { direction: 'both', format: 'binary' };
    results.push(await compare('capture binary', captureExportChunks(rx, tx, binary),
        backend => captureBinaryChunksInBackend(rx, tx, backend, binary), true));
    const protocol = new FrameBuffer(1, 10);
    protocol.setRawMode(true);
    protocol.appendRaw(Uint8Array.of(0xaa, 5), 'p', 5, 1001);
    protocol.appendRaw(Uint8Array.of(0xaa, 7), 'p', 7, 1002);
    const protocolSource = { kind: 'protocol', frames: protocol, decodeRecord: i => ({ status: i ? 'error' : 'ok' }) };
    for (const format of ['binary', 'hex-text']) {
        const settings = { ...flags, format };
        results.push(await compare('parsed ' + format, parsedByteChunks(selected, protocolSource, settings),
            backend => parsedByteChunksInBackend(selected, protocolSource, backend, settings), format === 'binary'));
    }

    const snapshot = { t0: -12.32, rate: 44100, result: { columns: 3, positions: Int32Array.of(3, 6, 7),
        frequencies: Float64Array.of(20.13, 1e-7), magnitude: Float64Array.of(1e-7, 0, NaN, 1e20, 5, Infinity),
        phase: Float64Array.of(1, NaN, NaN, -0, Math.PI, NaN), reference: Uint8Array.of(1, 0, 1, 0, 0, 0),
        sign: Int8Array.of(-1, -1, 0, 1, 1, 0) } };
    results.push(await compare('wavelet signed CSV', waveletCsv(snapshot),
        backend => waveletCsvInBackend(snapshot, backend)));
    process.stdout.write(JSON.stringify(results));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
"""], cwd=Path(__file__).resolve().parents[2], capture_output=True, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)
        for case in json.loads(result.stdout):
            with self.subTest(case=case["name"]):
                self.assertGreaterEqual(len(case["tasks"]), 2 if case["name"] == "synchronized CSV" else 1)
                batches = [history_job(decode_job(b64decode(payload))) for payload in case["tasks"]]
                if case["binary"]:
                    self.assertEqual(b"".join(batch.tobytes() for batch in batches), b64decode(case["expected"]))
                else:
                    self.assertEqual(case["header"] + "".join(batches), case["expected"])

    def test_text_export_preserves_utf8_ownership_and_direction_across_batches(self):
        options = {"kind": "text-export", "encoding": "utf-8", "markers": True}
        first = history_job({**options, "records": [
            {"kind": "rx", "prefix": "RX ", "bytes": b"\xe4\xb8"},
            {"kind": "tx", "prefix": "TX ", "bytes": b"OK"},
        ]})
        self.assertEqual(first["text"], "")
        second = history_job({**options, "records": [
            {"kind": "rx", "prefix": "RX ", "bytes": b"\xad\n\xff"},
        ], "state": first["state"], "final": True})
        self.assertEqual(second["text"], "RX 中\r\nTX OK\r\nRX \n\\xFF\r\n")

    def test_time_scan_uses_first_nearest_stable_with_missing_samples(self):
        task = {"kind": "time-scan", "start": 20, "target": 1005,
                "values": np.array([np.nan, 1010, 1002, 1008, 1002, np.inf])}
        self.assertEqual(history_job(task), {"minimum": 1002, "maximum": 1010, "distance": 3, "nearest": 22})
        task["target"] = math.inf
        self.assertEqual(history_job(task), {"minimum": 1002, "maximum": 1010, "distance": math.inf, "nearest": -1})
        task["values"] = np.array([np.nan, -np.inf])
        self.assertEqual(history_job(task), {"minimum": math.inf, "maximum": -math.inf, "distance": math.inf, "nearest": -1})

    def test_numeric_search_applies_calibration_preserves_order_and_skips_overlap(self):
        task = {"kind": "monitor-search", "search": {"kind": "number", "value": 4, "tolerance": 0.5,
                "channelSettings": [None, {"gainEnabled": True, "gain": -2, "offsetEnabled": True, "offset": 2}]},
                "orders": np.array([99, 101, 105]), "start": 20, "firstOwned": 1, "channels": [52, 7],
                "values": np.array([4, -1, 4.5, -0.75, np.nan, -1.3])}
        self.assertEqual(history_job(task), [
            {"startOrder": 101, "endOrder": 101, "startFrame": 21, "endFrame": 21, "channel": 52},
            {"startOrder": 101, "endOrder": 101, "startFrame": 21, "endFrame": 21, "channel": 7},
        ])

    def test_byte_search_matches_across_records_and_preserves_byte_positions(self):
        task = {"kind": "monitor-search", "search": {"kind": "hex", "bytes": self.encoded(b"ABA")},
                "orders": np.array([60, 61, 63]), "start": 7, "firstOwned": 1, "firstSkip": 3,
                "records": [{"bytes": self.encoded(b"ABA"), "ended": True}, {"bytes": self.encoded(b"")},
                            {"bytes": self.encoded(b"BA")}], "channels": None}
        self.assertEqual(history_job(task), [{"startOrder": 60, "endOrder": 63, "startFrame": 7,
                                             "endFrame": 9, "startByte": 5, "endByte": 2}])

    def test_hex_assembly_and_export(self):
        parts = [self.encoded(b"\x00\xaf"), self.encoded(b""), self.encoded(b"\xff")]
        result = history_job({"kind": "hex-assemble", "parts": parts})
        self.assertEqual(result.dtype, np.uint8)
        np.testing.assert_array_equal(result, [0, 0xAF, 0xFF])
        self.assertEqual(history_job({"kind": "hex-export", "records": [
            {"prefix": "RX ", "bytes": parts[0]}, {"prefix": "", "bytes": parts[2]}]}), "RX 00 AF\r\nFF\r\n")

    @unittest.skipUnless(shutil.which("node"), "Node required for CSV parity fixture")
    def test_csv_is_byte_for_byte_equal_to_existing_browser_task(self):
        result = subprocess.run(["node", "-e", """
const {createHistoryTaskProcessor} = require('./historyWorkers');
const {formatCsvExportRow} = require('./csvExport');
const samples = [1e-6, 1e-7, 1e20, 1e21, 1000000000000000100, -0, Number.MIN_VALUE, NaN, Infinity, -2];
const times = [8640000000000000, -8640000000000000, -1.9, 0, NaN];
const settings = [{}, {offsetEnabled: true, offset: '0'}];
const task = {kind:'csv-export', start:7, rows:5, values:Float64Array.from(samples),
    times:Float64Array.from(times), channelSettings:settings};
const processor = createHistoryTaskProcessor(task, {formatCsvExportRow});
while (!processor.step(24)) {}
process.stdout.write(JSON.stringify(processor.result()));
"""], cwd=Path(__file__).resolve().parents[2], check=True, capture_output=True, text=True)
        samples = [1e-6, 1e-7, 1e20, 1e21, 1000000000000000100, -0.0, 5e-324, np.nan, np.inf, -2]
        times = [8640000000000000, -8640000000000000, -1.9, 0, np.nan]
        settings = [{}, {"offsetEnabled": True, "offset": "0"}]
        task = {"kind": "csv-export", "start": 7, "rows": 5, "values": np.array(samples), "times": np.array(times),
                "channelSettings": settings}
        self.assertEqual(history_job(task), json.loads(result.stdout))
        task["times"] = None
        self.assertEqual(history_job(task).splitlines()[0], "7,0.000001,1e-7")

    def test_rejects_unimplemented_structured_search(self):
        task = {"kind": "monitor-search", "schema": {}, "search": {"kind": "number"}}
        self.assertFalse(supports_history_job(task))
        with self.assertRaisesRegex(ValueError, "Unsupported history task"):
            history_job(task)

    @unittest.skipUnless(shutil.which("node"), "Node required for text parity fixture")
    def test_text_count_matches_worker_across_chunks_and_flush(self):
        result = subprocess.run(["node", "-e", """
const {createHistoryTaskProcessor} = require('./historyWorkers');
const {TextCharacterCounter} = require('./textCodec');
const fixtures = [
    ['utf-8', 0, [[0xef, 0xbb], [0xbf, 65, 0xe0, 0x80], [0xad, 0xe2, 0x80, 65, 0xf0, 0x9f], [0x98, 0x80, 255]]],
    ['utf-16le', 1, [[69], [65, 0, 0x3d, 0xd8], [0, 0xde, 66, 0, 0, 0xd8], [67, 0, 0]]],
    ['utf-16be', 0, [[], [0xfe, 0xff, 0, 9, 0xdc, 0, 0xd8], [0, 0, 65]]],
    ['windows-1252', 0, [[0x80, 0x81, 0x8d, 0x9f, 0xa0, 0xfe], [0, 9, 10, 127]]],
    ['ascii', 0, [[0, 9, 0x7e, 0x7f, 0x80, 0xff]]]
];
const results = fixtures.map(([encoding, byteOffset, chunks]) => {
    let previous = {};
    return [encoding, byteOffset, chunks.map((chunk, index) => {
        const task = {kind: 'text-count', encoding, byteOffset, bytes: Uint8Array.from(chunk),
            pending: previous.pending, orphanByte: previous.orphanByte, flush: index === chunks.length - 1};
        const processor = createHistoryTaskProcessor(task, {TextCharacterCounter});
        while (!processor.step(2)) {}
        previous = processor.result();
        return [chunk, previous];
    })];
});
process.stdout.write(JSON.stringify(results));
"""], cwd=Path(__file__).resolve().parents[2], check=True, capture_output=True, text=True)
        for encoding, offset, chunks in json.loads(result.stdout):
            previous = {}
            for index, (chunk, expected) in enumerate(chunks):
                task = {"kind": "text-count", "encoding": encoding, "byteOffset": offset,
                        "bytes": self.encoded(bytes(chunk)), "pending": previous.get("pending"),
                        "orphanByte": previous.get("orphanByte"), "flush": index == len(chunks) - 1}
                with self.subTest(encoding=encoding, index=index):
                    previous = history_job(task)
                    self.assertEqual(previous, expected)

    @unittest.skipUnless(shutil.which("node"), "Node required for text layout parity fixture")
    def test_text_layout_matches_worker_for_adjacent_frames_escapes_and_wraps(self):
        options = {"textInvalid": "escape", "textNewline": "line-break", "textTab": "spaces-4"}
        raw = b"\xadA\xcc\x85\r\n\t\x00\x80" + (b"abc" * 1000) + b"\xf0\x9f"
        task = {"kind": "text-prepare", "encoding": "utf-8", "frame": 8, "byteOffset": 60, "rawByteOffset": 66,
                "columns": 5, "displayOptions": options, "nextOrders": [53], "bytes": list(raw),
                "before": [{"frame": 7, "bytes": [0xe4, 0xb8], "start": 2}],
                "following": [{"frame": 9, "bytes": [0x98, 0x80, 65], "start": 0}]}
        result = subprocess.run(["node", "-e", """
const {createHistoryTaskProcessor} = require('./historyWorkers');
const {MappedTextDecoder} = require('./textCodec');
const {appendCompactTokens} = require('./monitorView');
const task = JSON.parse(require('fs').readFileSync(0, 'utf8'));
task.bytes = Uint8Array.from(task.bytes);
for (const part of [...task.before, ...task.following]) part.bytes = Uint8Array.from(part.bytes);
const processor = createHistoryTaskProcessor(task, {MappedTextDecoder, appendCompactTokens});
while (!processor.step(Infinity)) {}
process.stdout.write(JSON.stringify(processor.result(), (_, value) =>
    value instanceof Map || ArrayBuffer.isView(value) ? Array.from(value) : value));
"""], cwd=Path(__file__).resolve().parents[2], check=True, capture_output=True, encoding="utf-8", input=json.dumps(task))
        task["bytes"] = self.encoded(raw)
        for part in task["before"] + task["following"]:
            part["bytes"] = self.encoded(bytes(part["bytes"]))
        actual = json.loads(json.dumps(history_job(task), default=lambda value: value.tolist()))
        self.assertEqual(actual, json.loads(result.stdout))

    def test_text_search_crosses_frames_and_stops_at_stream_end(self):
        def record(body, ended=False):
            return {"bytes": self.encoded(body), "ended": ended}

        task = {"kind": "monitor-search", "search": {"kind": "text", "encoding": "utf-8",
                "caseSensitive": True, "pattern": ["A", "😀"]}, "orders": np.array([60, 62, 65, 66, 68, 71]),
                "start": 7, "firstOwned": 1, "firstSkip": 2, "channels": None,
                "records": [record(b"xA\xf0"), record(b"\x9f\x98"), record(b"\x80A", ended=True),
                            record(b"\xf0\x9f\x98\x80A\xf0\xff"), record(b"\x9f\x98"), record(b"\x80")]}
        self.assertEqual(history_job(task), [{"startOrder": 60, "endOrder": 65, "startFrame": 7,
                                             "endFrame": 9, "startByte": 3, "endByte": 1}])

    @staticmethod
    def encoded(value):
        return np.frombuffer(value, dtype=np.uint8)
