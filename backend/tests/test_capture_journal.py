import unittest
from dataclasses import FrozenInstanceError

from backend.capture_journal import CaptureJournal


def event_ids(batch):
    return [(event.source, event.event_id) for event in batch.events]


class CaptureJournalTests(unittest.TestCase):
    def test_resize_trims_older_source_frames_and_clear_keeps_monotonic_cursors(self):
        journal = CaptureJournal(max_bytes=1024, max_events=32)
        journal.append("serial", b"a", frames=1)
        journal.append("audio", b"b", frames=4)
        journal.append("serial", b"c", frames=1)
        journal.append("audio", b"d", frames=4)
        journal.configure(max_bytes=1024, max_events=32, max_frames=4)
        retained = journal.read_merged({"serial": 0, "audio": 0})
        self.assertEqual(event_ids(retained), [("serial", 1), ("serial", 2), ("audio", 2)])
        self.assertEqual(retained.gaps, {"audio"})
        journal.clear()
        self.assertEqual(journal.read("serial", 0).next_after, 2)
        self.assertEqual(journal.append("serial", b"e", frames=1), 3)
        self.assertEqual(journal.read("serial", 2).events[0].packet, b"e")

    def test_records_keep_their_immutable_wire_packets(self):
        journal = CaptureJournal()
        original = bytearray(b"\x00\xff")
        self.assertEqual(journal.next_id("serial"), 1)
        self.assertEqual(journal.append("serial", original), 1)
        original[:] = b"ab"
        self.assertEqual(journal.next_id("serial"), 2)
        journal.append("serial", b'{"event":"array-idle"}')
        journal.append("serial", b"\xfe")

        batch = journal.read("serial", 0)

        self.assertEqual(event_ids(batch), [("serial", 1), ("serial", 2), ("serial", 3)])
        self.assertEqual([event.packet for event in batch.events], [b"\x00\xff", b'{"event":"array-idle"}', b"\xfe"])
        self.assertIs(type(batch.events[0].packet), bytes)
        with self.assertRaises(FrozenInstanceError):
            batch.events[0].event_id = 2

    def test_shared_byte_budget_evicts_in_global_insertion_order(self):
        journal = CaptureJournal(max_bytes=6)
        journal.append("quiet", b"12")
        journal.append("busy", b"34")
        journal.append("busy", b"56")
        journal.append("busy", b"78")

        quiet = journal.read("quiet", 0)
        busy = journal.read("busy", 0)

        self.assertTrue(quiet.gap)
        self.assertEqual((quiet.floor, quiet.head, quiet.next_after), (2, 1, 1))
        self.assertEqual(quiet.events, ())
        self.assertFalse(busy.gap)
        self.assertEqual(event_ids(busy), [("busy", 1), ("busy", 2), ("busy", 3)])
        self.assertEqual(journal.append("quiet", b"9"), 2)
        self.assertEqual(journal.read("quiet", 1).events[0].packet, b"9")
        self.assertFalse(journal.read("quiet", 1).gap)
        self.assertTrue(journal.read("busy", 0).gap)
        self.assertFalse(journal.read("busy", 1).gap)

    def test_event_budget_also_bounds_tiny_control_packets(self):
        journal = CaptureJournal(max_events=2)
        journal.append("serial", b"a")
        journal.append("serial", b"b")
        journal.append("serial", b"c")

        batch = journal.read("serial", 0)

        self.assertTrue(batch.gap)
        self.assertEqual((batch.floor, batch.head, batch.next_after), (2, 3, 3))
        self.assertEqual([event.packet for event in batch.events], [b"b", b"c"])

    def test_diagnostics_count_budget_eviction_separately_from_explicit_clear(self):
        journal = CaptureJournal(max_bytes=4)
        journal.append("serial", b"aa", frames=2)
        journal.append("pcm", b"bbbb", frames=1)
        journal.append("pcm", b"too long", frames=3)
        stats = journal.diagnostics()
        self.assertEqual(stats["retainedBytes"], 0)
        self.assertEqual(stats["streams"]["serial"]["evictedFrames"], 2)
        self.assertEqual(stats["streams"]["pcm"]["evictedFrames"], 1)
        self.assertEqual(stats["streams"]["pcm"]["oversizedFrames"], 3)
        journal.append("serial", b"x", frames=1)
        journal.clear()
        stats = journal.diagnostics()
        self.assertEqual(stats["streams"]["serial"]["evictedFrames"], 2)
        self.assertEqual((stats["streams"]["serial"]["floor"], stats["streams"]["serial"]["head"]), (3, 2))

    def test_exact_event_access_does_not_advance_or_restore_evicted_cursors(self):
        journal = CaptureJournal(max_events=2)
        self.assertEqual(journal.bounds("serial"), (1, 0))
        for data in (b"a", b"b", b"c"):
            journal.append("serial", data)
        self.assertEqual(journal.bounds("serial"), (2, 3))
        self.assertIsNone(journal.event_at("serial", 1))
        self.assertEqual(journal.event_at("serial", 2).packet, b"b")
        self.assertEqual(journal.bounds("serial"), (2, 3))

    def test_oversized_packet_records_gap_without_evicting_other_streams(self):
        journal = CaptureJournal(max_bytes=3)
        journal.append("serial", b"a")
        journal.append("tcp", b"b")
        self.assertEqual(journal.append("serial", b"xxxx"), 2)
        journal.append("serial", b"c")

        batch = journal.read("serial", 0)

        self.assertTrue(batch.gap)
        self.assertEqual((batch.floor, batch.head, batch.next_after), (3, 3, 3))
        self.assertEqual(event_ids(batch), [("serial", 3)])
        self.assertEqual(journal.read("tcp", 0).events[0].packet, b"b")

    def test_merge_keeps_global_order_with_distinct_stream_cursors(self):
        journal = CaptureJournal()
        journal.append("serial", b"1")
        journal.append("tcp", b"23")
        journal.append("serial", b"4")
        journal.append("tcp", b"56")

        first = journal.read_merged({"serial": 1, "tcp": 0, "missing": 0}, max_events=2)
        second = journal.read_merged(first.next_after)

        self.assertEqual(event_ids(first), [("tcp", 1), ("serial", 2)])
        self.assertEqual([event.order for event in first.events], [2, 3])
        self.assertEqual(first.floors, {"serial": 1, "tcp": 1, "missing": 1})
        self.assertEqual(first.heads, {"serial": 2, "tcp": 2, "missing": 0})
        self.assertEqual(first.next_after, {"serial": 2, "tcp": 1, "missing": 0})
        self.assertEqual(first.pending, {"serial": 0, "tcp": 1, "missing": 0})
        self.assertEqual(first.gaps, frozenset())
        self.assertEqual(event_ids(second), [("tcp", 2)])
        self.assertEqual(second.pending, {"serial": 0, "tcp": 0, "missing": 0})

    def test_merge_never_skips_earlier_events_to_fit_the_read_budget(self):
        journal = CaptureJournal()
        journal.append("tcp", b"ab")
        journal.append("serial", b"cde")
        journal.append("tcp", b"f")

        first = journal.read_merged({"serial": 0, "tcp": 0}, max_bytes=3)
        second = journal.read_merged(first.next_after, max_bytes=2)
        third = journal.read_merged(second.next_after, max_bytes=2)

        self.assertEqual(event_ids(first), [("tcp", 1)])
        self.assertEqual(event_ids(second), [("serial", 1)])
        self.assertEqual(event_ids(third), [("tcp", 2)])

    def test_merge_reports_eviction_for_each_affected_stream(self):
        journal = CaptureJournal(max_events=2)
        journal.append("evicted", b"1")
        journal.append("serial", b"2")
        journal.append("serial", b"3")
        journal.append("tcp", b"4")

        batch = journal.read_merged({"evicted": 0, "serial": 0, "tcp": 0}, max_events=1)

        self.assertEqual(batch.gaps, frozenset({"evicted", "serial"}))
        self.assertEqual(batch.floors, {"evicted": 2, "serial": 2, "tcp": 1})
        self.assertEqual(batch.next_after, {"evicted": 1, "serial": 2, "tcp": 0})
        self.assertEqual(batch.pending, {"evicted": 0, "serial": 0, "tcp": 1})
        self.assertEqual(event_ids(batch), [("serial", 2)])

    def test_retiring_stream_releases_its_budget_and_metadata(self):
        journal = CaptureJournal(max_bytes=4)
        journal.append("old", b"12")
        journal.append("tcp", b"34")
        journal.clear_source("old")
        journal.clear_source("old")
        journal.append("new", b"56")

        batch = journal.read_merged({"old": 0, "tcp": 0, "new": 0})

        self.assertEqual(batch.heads, {"old": 0, "tcp": 1, "new": 1})
        self.assertEqual(event_ids(batch), [("tcp", 1), ("new", 1)])
        self.assertEqual([event.order for event in batch.events], [2, 3])
        self.assertEqual(journal.next_id("old"), 1)


if __name__ == "__main__":
    unittest.main()
