"""Line marks preserve wire cuts independently of parser size limits and UTF-16 parity."""
from base64 import b64encode
import json
from pathlib import Path
from random import Random
import shutil
import struct
import subprocess
import unittest

from backend.raw_line_scanner import RawLineScanner


def unpack(data, scanner):
    state, payload = scanner.scan(data)
    if state["dense"]:
        pairs = [(offset, flags) for offset, (flags,) in enumerate(struct.iter_unpack("<H", payload)) if flags]
    else:
        pairs = list(struct.iter_unpack("<HH", payload))
    return state, {offset + 1: flags for offset, flags in pairs}


class RawLineScannerTest(unittest.TestCase):
    def test_split_matches_include_both_utf16_orders_and_plain_crlf(self):
        scanner = RawLineScanner()
        initial, first = unpack(b"A\0\r\0", scanner)
        tail, second = unpack(b"\n\0\r\n", scanner)
        self.assertEqual(initial["tail"], [])
        self.assertEqual(tail["tail"], [0, 13, 0])
        self.assertEqual(first, {3: 1 | 256, 4: 16})
        self.assertEqual(second, {1: 2 | 512 | 1024, 2: 32 | 64, 3: 1 | 256 | 2048, 4: 2 | 4})
        scanner.reset()
        reset, marks = unpack(b"\n\0", scanner)
        self.assertEqual(reset["tail"], [])
        self.assertEqual(marks, {1: 2, 2: 32})

    def test_dense_repeated_delimiters_keep_last_offset_of_64_kib(self):
        data = b"\n" * 65536
        state, payload = RawLineScanner().scan(data)
        self.assertTrue(state["dense"])
        self.assertEqual(payload, b"\x02\0" * 65536)

    @unittest.skipUnless(shutil.which("node"), "Node required for line parser parity")
    def test_wire_line_flags_match_browser_across_boundaries_and_mixed_cut_modes(self):
        rng = Random(34231)
        scanner = RawLineScanner()
        blocks = []
        for _ in range(500):
            raw = rng.choices((0, 10, 13, 65, 170), k=rng.randrange(1, 18))
            boundary = rng.randrange(7) == 0
            if boundary and rng.randrange(2):
                scanner.reset()
            state, payload = scanner.scan(bytes(raw))
            blocks.append([raw, boundary, {**state, "flags": b64encode(payload).decode("ascii")}])
        checked = subprocess.run(["node", "-e", """
const { RawFrameParser } = require('./rawFrameParser');
const assert = require('node:assert/strict');
const blocks = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
for (const encoding of ['utf-8', 'utf-16le', 'utf-16be'])
    for (const boundary of ['cr', 'lf', 'crlf', 'lfcr']) {
        const local = new RawFrameParser(), remote = new RawFrameParser(), expected = [], actual = [];
        local.setFormat({ encoding, boundary, maxFrameBytes: 7 });
        remote.setFormat({ encoding, boundary, maxFrameBytes: 7 });
        local.onFrameParsed = (...frame) => expected.push(frame);
        remote.onFrameParsed = (...frame) => actual.push(frame);
        let byteOffset = 7, streamStartByte = byteOffset;
        blocks.forEach(([raw, flush, { tail, dense, flags }], index) => {
            if (flush) {
                local.flushPending();
                remote.flushPending();
                streamStartByte = byteOffset;
            }
            const stamp = { byteOffset, streamStartByte, timestamp: 100 + index, order: index, arrival: index };
            const data = Uint8Array.from(raw), bytes = Uint8Array.from(Buffer.from(flags, 'base64'));
            local.appendData(data, stamp);
            remote.appendData(data, stamp, { lines: { tail, dense, bytes } });
            byteOffset += raw.length;
        });
        local.flushPending();
        remote.flushPending();
        assert.deepEqual(actual, expected, encoding + '/' + boundary);
    }
"""], cwd=Path(__file__).resolve().parents[2], input=json.dumps(blocks),
            text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
