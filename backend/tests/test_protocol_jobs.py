import base64
import binascii
import copy
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import unittest

import numpy as np

from backend.job_wire import ExactInteger, decode_job, encode_job
from backend.protocol_jobs import protocol_job, supports_protocol_schema


ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
ORACLE = """
const { readFileSync } = require('node:fs');
const { createHistoryTaskProcessor } = require('./historyWorkers');
const { Protocol } = require('./protocolEngine');
const { decodeAnalysisJob, encodeAnalysisJob } = require('./v3Backend');
const input = readFileSync(0);
const task = decodeAnalysisJob(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
try {
    let result;
    if (task.canonicalOnly) {
        result = Protocol.compile(task.schema).schema;
    } else {
        const worker = createHistoryTaskProcessor(task, { Protocol });
        while (!worker.step(Infinity)) {}
        result = worker.result();
    }
    process.stdout.write(JSON.stringify({ bytes: Buffer.from(encodeAnalysisJob(result)).toString('base64') }));
} catch (error) {
    process.stdout.write(JSON.stringify({ code: error.code }));
}
"""


def field(name, kind, width, **options):
    return {"id": name, "name": name, "type": kind, "byteLength": width, **options}


def task(fields, *records, **root):
    schema = {"id": "telemetry", "schemaVersion": 3, "symbolVersion": 3, "endian": "little",
              "framing": {"maxLength": 1024}, "messages": [{"id": "frame", "name": "整帧",
                                                           "byteLength": 0, "fields": fields, **root}]}
    return {"kind": "protocol-decode", "schema": schema, "records": [{"bytes": record} for record in records]}


def telemetry():
    fields = [
        field("sync", "fixed", 2, bytes=[170, 85], framingRole="sync"),
        field("serial", "uint64", 8, endian="big", displayBase="hex"),
        field("delta", "int64", 8),
        field("sample", "struct", 12, fields=[
            field("voltage", "float32", 4, count=2),
            field("ready", "bool", 1),
            field("reserved", "reserved", 3),
        ]),
        field("crc", "checksum", 2, endian="big", checksum={"type": "crc16", "polynomial": 4129,
              "init": 65535, "end": {"fieldId": "crc", "edge": "start"}}),
        field("tail", "fixed", 1, bytes=[13], framingRole="end"),
    ]
    prefix = b"\xaa\x55" + struct.pack(">Q", 2**64 - 1) + struct.pack("<qffB", -7, -0.0, math.nan, 3) + b"\x04\x05\x06"
    raw = prefix + binascii.crc_hqx(prefix, 65535).to_bytes(2, "big") + b"\x0d"
    return fields, raw


def browser_result(request):
    process = subprocess.run([NODE, "-e", ORACLE], cwd=ROOT, input=encode_job(request), capture_output=True,
                             check=True, timeout=15)
    response = json.loads(process.stdout)
    return decode_job(base64.b64decode(response["bytes"])) if "bytes" in response else response["code"]


def canonical(value):
    if isinstance(value, (np.ndarray, bytes)):
        return ("bytes", bytes(value))
    if isinstance(value, ExactInteger):
        return ("exact", int(value))
    if isinstance(value, float) and math.isnan(value):
        return "NaN"
    if isinstance(value, float) and value == 0:
        return ("zero", math.copysign(1, value))
    if isinstance(value, dict):
        return {key: canonical(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [canonical(item) for item in value]
    return value


class ProtocolJobTests(unittest.TestCase):
    def test_supported_layout_retains_exact_numbers_and_byte_ranges(self):
        fields, raw = telemetry()
        request = task(fields, raw, raw)
        self.assertTrue(supports_protocol_schema(request["schema"]))
        record, _ = protocol_job(decode_job(encode_job(request)))
        self.assertIsInstance(record["fields"]["serial"], ExactInteger)
        self.assertEqual(record["fields"]["serial"], 2**64 - 1)
        self.assertIsInstance(record["fields"]["delta"], ExactInteger)
        self.assertIsNone(record["flatFields"][1]["numeric"])
        self.assertEqual((record["flatFields"][3]["path"], record["flatFields"][3]["byteOffset"]), ("sample.voltage[0]", 18))
        self.assertEqual(record["rawPayload"], raw)

    @unittest.skipUnless(NODE, "Node is used only as the development parity oracle")
    def test_history_worker_parity_for_crc_arrays_and_exact_numbers(self):
        fields, raw = telemetry()
        request = task(fields, raw, raw)
        del request["schema"]["symbolVersion"]
        request["schema"] = browser_result({**request, "canonicalOnly": True})
        self.assertTrue(supports_protocol_schema(request["schema"]))
        self.assertEqual(canonical(protocol_job(request)), canonical(browser_result(request)))

    @unittest.skipUnless(NODE, "Node is used only as the development parity oracle")
    def test_history_worker_parity_for_sum_xor_and_reflected_crc(self):
        raw = b"123456789"
        variants = [(1, {"type": "sum", "invertResult": True}, 255 - sum(raw) % 256),
                    (1, {"type": "xor", "init": 4}, 0x35),
                    (4, {"type": "crc32", "polynomial": 0x04C11DB7, "reflectIn": True,
                         "init": 0xFFFFFFFF, "xorOut": 0xFFFFFFFF}, binascii.crc32(raw))]
        for width, config, expected in variants:
            fields = [field("body", "bytes", 9), field("check", "checksum", width, checksum={**config, "end": -width})]
            request = task(fields, raw + expected.to_bytes(width, "little"))
            with self.subTest(algorithm=config["type"]):
                self.assertEqual(canonical(protocol_job(request)), canonical(browser_result(request)))

    @unittest.skipUnless(NODE, "Node is used only as the development parity oracle")
    def test_history_worker_parity_for_valid_and_invalid_content_defined_struct_arrays(self):
        fields = [field("seq", "uint16", 2), field("items", "struct", 0, count=2, lengthFrom="contents", fields=[
            field("tag", "fixed", 1, bytes=[9]), field("data", "bytes", 2),
        ])]
        request = task(fields, b"\x05\x00\x09ab\x09cd", b"\x06\x00\x09ef\x08gh")
        expected = browser_result(request)
        self.assertEqual(canonical(protocol_job(request)), canonical(expected))
        self.assertFalse(expected[1]["valid"])

    @unittest.skipUnless(NODE, "Node is used only as the development parity oracle")
    def test_history_worker_parity_for_bounded_struct_tails_and_repositioning(self):
        children = [field("tag", "fixed", 1, bytes=[9]), field("child", "uint8", 1)]
        for policy in ("preserve", "exact", "padding"):
            fields = [field("part", "struct", 2, fields=children, leftover=policy, paddingByte=8),
                      field("value", "uint8", 1, offset=2)]
            request = task(fields, b"\x08\x08\x05", b"\x08\x07\x06")
            with self.subTest(leftover=policy):
                self.assertEqual(canonical(protocol_job(request)), canonical(browser_result(request)))
        fields = [field("part", "struct", 0, fields=children, lengthFrom="contents"),
                  field("value", "uint8", 1, offset=2)]
        request = task(fields, b"\x08\x07\x06")
        self.assertEqual(canonical(protocol_job(request)), canonical(browser_result(request)))

    @unittest.skipUnless(NODE, "Node is used only as the development parity oracle")
    def test_history_worker_parity_for_framing_checksum_and_field_budgets(self):
        fields, raw = telemetry()
        cases = [
            (task(fields, b"\x00" + raw[1:]), "header"),
            (task(fields, raw[:-1]), "length"),
            (task(fields, raw[:-1] + b"\x00"), "footer"),
            (task(fields, raw[:5] + b"\x00" + raw[6:]), "checksum"),
            ({**task(fields, raw), "maxDecodedFields": 1}, "protocol-record-limit"),
            ({**task(fields, raw, raw), "maxDecodedFields": 9}, "protocol-batch-limit"),
        ]
        for request, error in cases:
            with self.subTest(error=error):
                self.assertEqual(browser_result(request), error)
                with self.assertRaises(ValueError) as failure:
                    protocol_job(request)
                self.assertEqual(failure.exception.code, error)

    def test_unsupported_schemas_are_rejected_before_decoding(self):
        schema = task(telemetry()[0])["schema"]
        variants = [
            {**schema, "schemaVersion": 2},
            {**schema, "rules": [{"type": "checksum"}]},
            {**schema, "structures": {"nested": []}},
        ]
        for key, value in (("condition", "TRUE"), ("count", "2"), ("type", "choice"), ("type", "string"),
                           ("expectedBytes", [0]), ("offset", 999), ("legacyOverlay", True)):
            variant = copy.deepcopy(schema)
            variant["messages"][0]["fields"][1][key] = value
            variants.append(variant)
        for variant in variants:
            self.assertFalse(supports_protocol_schema(variant))
            with self.assertRaises(ValueError) as failure:
                protocol_job({"schema": variant, "records": []})
            self.assertEqual(failure.exception.code, "protocol-schema-unsupported")
