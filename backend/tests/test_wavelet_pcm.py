import unittest

import numpy as np

from backend.capture_journal import CaptureJournal
from backend.service import pack
from backend.wavelet_pcm import WaveletPcmIndex


class WaveletPcmTests(unittest.TestCase):
    def test_reads_selected_channel_and_preserves_gaps_after_eviction(self):
        journal = CaptureJournal(max_bytes=4096, max_events=2)
        pcm = WaveletPcmIndex()

        def append(first, left, gap=False):
            header = {"event": "pcm", "stream": "audio", "cursor": journal.next_id("audio"),
                      "first": first, "channels": 2, "discontinuity": gap}
            values = np.array([left, -np.asarray(left)]).T.astype("<f4")
            pcm.append(header, len(values), journal.bounds("audio")[0])
            journal.append("audio", pack(header, values.tobytes()), frames=len(values))
            return header["pcmEpoch"]

        epoch = append(10, [1, 2])
        self.assertEqual(append(12, [3, 4], True), epoch)
        self.assertEqual(append(16, [5, 6]), epoch)
        reference = {"stream": "audio", "epoch": epoch, "channel": 1, "first": 11, "end": 19}
        self.assertIsNone(pcm.snapshot(journal, reference))
        partial = pcm.snapshot(journal, reference, partial=True).read()
        np.testing.assert_equal(partial["values"], [np.nan, -3, -4, np.nan, np.nan, -5, -6, np.nan])
        self.assertEqual(partial["cuts"], [1])
        new_block = pcm.snapshot(journal, {**reference, "first": 12, "end": 14}, partial=True).read()
        self.assertEqual(new_block["cuts"], [0])
        samples = pcm.snapshot(journal, {**reference, "clipFirst": 12, "clipEnd": 18}).read()
        np.testing.assert_equal(samples["values"], [np.nan, -3, -4, np.nan, np.nan, -5, -6, np.nan])
        self.assertEqual(samples["cuts"], [1])

        replacement = append(0, [7, 8])
        self.assertNotEqual(epoch, replacement)
        self.assertIsNone(pcm.snapshot(journal, reference))
        current = pcm.snapshot(journal, {**reference, "epoch": replacement, "first": -1, "end": 3,
                                         "clipFirst": 0, "clipEnd": 2}).read()
        np.testing.assert_equal(current["values"], [np.nan, -7, -8, np.nan])
