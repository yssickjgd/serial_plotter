import unittest

import numpy as np

from backend.array_stream import ArrayStream, replay_array


class ArrayStreamTests(unittest.TestCase):
    def setUp(self):
        self.rules = {"header": [170, 187], "footer": [238], "checksum": True,
                      "channels": 1, "type": "int16", "littleEndian": True, "idleTimeoutMs": 50}

    def test_split_frames_resynchronize_and_preserve_invalid_bytes(self):
        stream = ArrayStream(self.rules)
        first = b"\x00\xaa"
        entries, values, base, end, errors, timeout = stream.append(first, 0, 0)
        self.assertEqual((entries, values, base, end, errors, timeout), ([], b"", 0, 0, 0, False))
        packet = b"\xbb\x00\xff\xee\xff\xaa\xbb\x05\x00\x00\x00\xaa\xbb\x08\x00\xee\0"
        entries, values, base, end, errors, timeout = stream.append(packet, len(first), 10)
        self.assertEqual(entries, [(-1, 6, 0), (5, 6, 1), (11, 6, 2)])
        self.assertEqual(np.frombuffer(values, dtype="<f8").tolist(), [-256.0])
        self.assertEqual((base, end, errors, timeout), (-2, 17, 2, False))

    def test_expiry_and_transport_gaps_do_not_stitch_partial_records(self):
        stream = ArrayStream(self.rules)
        stream.append(b"\xaa\xbb\x08", 0, 0)
        result = stream.append(b"\0\xee\x08", 3, 50)
        self.assertEqual((result[0], result[2], result[-1]), ([], 0, True))
        result = stream.append(b"\xaa\xbb\x08\0\xee\x08", 21, 51)
        self.assertEqual(result[0], [(0, 6, 0)])
        self.assertEqual(np.frombuffer(result[1], dtype="<f8").tolist(), [8.0])

    def test_replay_chunks_join_carried_bytes_and_preserve_timeout_coordinates(self):
        packets = replay_array({"format": self.rules, "pending": b"\xaa\xbb\x08", "arrival": 0,
                                "parts": [{"bytes": b"\0\xee\x08\xaa", "first": 3, "arrival": 33},
                                          {"bytes": b"\xbb\x09\0\xee\x09", "first": 7, "arrival": 90}]})
        self.assertEqual((packets[0]["base"], packets[0]["consumed"]), (-3, 3))
        self.assertEqual(packets[0]["values"].tolist(), [8.])
        self.assertTrue(packets[1]["timeout"])
        self.assertEqual(packets[1]["values"].tolist(), [])
