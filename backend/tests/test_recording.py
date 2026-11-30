import struct
import unittest

import numpy as np

from backend.benchmark.record import PcmRecording


class RecordingTests(unittest.TestCase):
    def test_preserves_audio_gap_without_shifting_received_samples(self):
        recording = PcmRecording(5)
        recording.append(100, np.array([[1, -1], [2, -2]], dtype=np.float32))
        recording.append(104, np.array([[3, -3], [4, -4]], dtype=np.float32))
        samples = np.frombuffer(recording.data, dtype="<f4").reshape(-1, 2)
        np.testing.assert_array_equal(samples, [[1, -1], [2, -2], [np.nan, np.nan], [np.nan, np.nan], [3, -3]])
        self.assertEqual(recording.missing, 2)
        self.assertEqual(len(recording.data), 5 * struct.calcsize("<ff"))
