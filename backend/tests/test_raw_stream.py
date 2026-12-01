import unittest

from backend.raw_stream import RawStreamFramer


class RawStreamFramerTests(unittest.TestCase):
    def test_packet_cuts_include_prior_pending_bytes(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=10)

        self.assertEqual(framer.append(2, 100), (False, [], 2, False))
        self.assertEqual(framer.append(9, 105), (False, [2, 6], 3, False))
        self.assertTrue(framer.segmented)
        self.assertEqual(framer.append(1, 106), (False, [1], 0, False))
        self.assertIsNone(framer.idle_deadline_ms)

    def test_next_packet_flushes_pending_at_exact_idle_deadline(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=10)

        framer.append(2, 100)
        self.assertEqual(framer.append(1, 109), (False, [], 3, False))
        self.assertEqual(framer.append(5, 119), (True, [4], 1, True))

    def test_explicit_idle_flush_uses_latest_nonempty_packet_deadline(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=2.5)

        framer.append(1, 100)
        framer.append(2, 102)
        self.assertEqual(framer.idle_deadline_ms, 104.5)
        self.assertEqual(framer.append(0, 105), (False, [], 3, False))
        self.assertEqual(framer.flush_idle(104.49), 0)
        self.assertEqual(framer.flush_idle(104.5), 3)
        self.assertEqual(framer.flush_idle(105), 0)
        self.assertIsNone(framer.idle_deadline_ms)

    def test_idle_gap_after_exact_limit_clears_segmentation_without_empty_frame(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=10)

        self.assertEqual(framer.append(4, 100), (False, [4], 0, False))
        self.assertTrue(framer.segmented)
        self.assertEqual(framer.append(1, 110), (False, [], 1, True))
        self.assertFalse(framer.segmented)

    def test_zero_timeout_preserves_segmented_tail_until_stream_flush(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=0)

        framer.append(4, 100)
        self.assertEqual(framer.append(1, 900), (False, [], 1, False))
        self.assertTrue(framer.segmented)
        self.assertIsNone(framer.idle_deadline_ms)
        self.assertEqual(framer.flush_idle(1000), 0)
        self.assertEqual(framer.flush(), 1)
        self.assertEqual(framer.flush(), 0)
        self.assertFalse(framer.segmented)

    def test_reset_discards_pending_length_deadline_and_segmentation(self):
        framer = RawStreamFramer(max_frame_bytes=4, idle_timeout_ms=10)

        framer.append(5, 100)
        framer.reset()
        self.assertEqual(framer.pending_length, 0)
        self.assertIsNone(framer.idle_deadline_ms)
        self.assertFalse(framer.segmented)
        self.assertEqual(framer.append(3, 105), (False, [], 3, False))
