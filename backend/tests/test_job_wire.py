import math
import struct
import unittest

import numpy as np

from backend.job_wire import decode_job, encode_job, ExactInteger


class JobWireTests(unittest.TestCase):
    def test_array_binary_data_and_tagged_values_round_trip(self):
        data = {
            "raw": np.array([255, 0], dtype=np.uint8),
            "values": np.array([-0.0, 9.5, math.nan], dtype=np.float64),
            "limits": [math.inf, -math.inf, math.nan, ExactInteger(2**63 + 5)],
            "literal": {"$v3": "nan"},
        }
        restored = decode_job(encode_job(data))
        np.testing.assert_array_equal(restored["raw"], data["raw"])
        np.testing.assert_array_equal(restored["values"], data["values"])
        self.assertTrue(np.signbit(restored["values"][0]))
        self.assertTrue(math.isnan(restored["limits"][2]))
        self.assertIsInstance(restored["limits"][3], ExactInteger)
        self.assertEqual(restored["limits"][3], 2**63 + 5)
        self.assertEqual(restored["literal"], {"$v3": "nan"})

    def test_buffer_descriptor_cannot_read_the_header_or_beyond_the_payload(self):
        body = b'{"$v3":"array","type":"f8","offset":0,"length":1}'
        padding = b" " * (-(4 + len(body)) % 8)
        with self.assertRaises(ValueError):
            decode_job(struct.pack("<I", len(body) + len(padding)) + body + padding)
