"""Fixed-grid STFT columns across incremental capture and history reads."""

import unittest

import numpy as np


class StftStreamTests(unittest.TestCase):
    def stream(self, points, **options):
        from backend.stft_stream import StftStream

        return StftStream(points, window_type="rectangular", remove_dc=False, **options)

    def test_odd_window_uses_the_actual_hop_and_pads_only_the_fft(self):
        stream = self.stream(5, overlap_percent=50)
        columns = stream.append(0, [2, 0, 0, 0, 0, 2, 0, 0])
        self.assertEqual([column["first"] for column in columns], [0, 3])
        self.assertEqual(stream.fft_size, 8)
        np.testing.assert_allclose(columns[0]["magnitude"], [.4, .8, .8, .8, .4])
        np.testing.assert_allclose(columns[0]["phase"], np.zeros(5))
        np.testing.assert_allclose(np.exp(1j * columns[1]["phase"]), [1, -1j, -1, 1j, 1], atol=2e-7)

    def test_reuses_tail_tracks_missing_ordinals_and_preserves_grid(self):
        stream = self.stream(4, overlap_percent=50)
        self.assertEqual(stream.append(0, [0, 1, 0]), [])
        columns = stream.append(3, [-1, 0, 1])
        self.assertEqual([column["first"] for column in columns], [0, 2])
        np.testing.assert_allclose(columns[0]["magnitude"], [0, 1, 0])
        self.assertAlmostEqual(float(columns[0]["phase"][1]), -np.pi / 2)
        self.assertAlmostEqual(float(columns[1]["phase"][1]), np.pi / 2)
        columns = stream.append(8, [2, -2, 2, -2])
        self.assertEqual([column["first"] for column in columns], [4, 6, 8])
        self.assertTrue(all(np.isnan(column["magnitude"]).all() for column in columns[:2]))
        np.testing.assert_allclose(columns[2]["magnitude"], [0, 0, 2])

    def test_pause_seam_invalidates_only_windows_that_cross_it(self):
        stream = self.stream(4, overlap_percent=50)
        stream.append(0, [5, 5])
        columns = stream.append(2, [5, 5, 5, 5], cuts=[0])
        self.assertEqual([column["first"] for column in columns], [0, 2])
        self.assertTrue(np.isnan(columns[0]["phase"]).all())
        self.assertTrue(np.isnan(columns[0]["magnitude"]).all())
        np.testing.assert_allclose(columns[1]["magnitude"], [5, 0, 0])
        self.assertEqual(float(columns[1]["phase"][0]), 0)
        self.assertTrue(np.isnan(columns[1]["phase"][1:]).all())

    def test_largest_hann_window_removes_dc_and_keeps_single_tone_phase(self):
        from backend.stft_stream import StftStream

        size, frequency = 65536, 512
        stream = StftStream(size)
        time = np.arange(size) * (2 * np.pi * frequency / size)
        column, = stream.append(0, 42 + 2 * np.cos(time + .25))
        self.assertEqual(len(column["magnitude"]), 32769)
        self.assertAlmostEqual(float(column["magnitude"][frequency]), 2, places=6)
        self.assertAlmostEqual(float(column["phase"][frequency]), .25, places=6)
        self.assertLess(float(column["magnitude"][0]), 1e-7)
        self.assertTrue(np.isnan(column["phase"][0]))

    def test_two_tones_keep_independent_single_sided_magnitudes_and_angles(self):
        width = 32
        stream = self.stream(width)
        t = np.arange(width) * (2 * np.pi / width)
        samples = .5 * np.cos(3 * t + .75) + 2.5 * np.cos(7 * t - 1)
        column, = stream.append(0, samples)
        np.testing.assert_allclose(column["magnitude"][[3, 7]], [.5, 2.5])
        np.testing.assert_allclose(column["phase"][[3, 7]], [.75, -1])
        self.assertTrue(np.isnan(np.delete(column["phase"], [3, 7])).all())

    def test_sweep_tracks_newer_peaks_and_the_following_silence(self):
        width = 128
        stream = self.stream(width, overlap_percent=50)
        samples = np.arange(512)
        sweep = np.cos(2 * np.pi * (4 * samples / width + 18 * samples**2 / (2 * width * len(samples))))
        columns = stream.append(0, np.concatenate((sweep, np.zeros(width))))
        peaks = [int(np.argmax(column["magnitude"])) for column in columns[:7]]
        self.assertEqual(peaks, sorted(set(peaks)))
        self.assertLess(peaks[0], 8)
        self.assertGreater(peaks[-1], 17)
        np.testing.assert_array_equal(columns[-1]["magnitude"], np.zeros(width // 2 + 1))
        self.assertTrue(np.isnan(columns[-1]["phase"]).all())

    def test_bounded_history_keeps_latest_columns_and_backfills_explicit_ranges(self):
        stream = self.stream(2, overlap_percent=0, retain_columns=2)
        stream.append(0, [1, 1, 2, 2, 3, 3, 4, 4])
        self.assertEqual([column["first"] for column in stream.read(request_first=4)["columns"]], [4, 6])
        historical = stream.read(0, [1, 1, 2, 2], request_first=0, request_end=4)
        self.assertEqual([float(column["magnitude"][0]) for column in historical["columns"]], [1, 2])
        self.assertEqual(historical["nextFirst"], 4)

    def test_parameter_and_input_validation(self):
        for size in (0, 1, 65537, 2.5):
            with self.subTest(size=size), self.assertRaises(ValueError):
                self.stream(size)
        stream = self.stream(2)
        with self.assertRaises(ValueError):
            stream.append(0, [[1, 1], [2, 2]])
        with self.assertRaises(ValueError):
            stream.append(0, [1, 1], cuts=[2])


if __name__ == "__main__":
    unittest.main()
