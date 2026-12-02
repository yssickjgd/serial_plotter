import unittest
from unittest.mock import patch

import numpy as np

from backend.wavelet_jobs import wavelet_job
from backend.wavelet import MorletTransform
from backend.wavelet_stream import WAVELET_HISTORY_BATCH_SIZE, WaveletHistory


def block(basis="morse", values=None, **kwargs):
    samples = np.sin(np.arange(1024) * .28) if values is None else values
    task = dict(basis=basis, rate=48000, visibleStart=0, visibleLength=1024, values=samples,
                first=117, last=900, timeStride=8, frequencyBand=[500, 2000], frequencyRows=4)
    return dict(tile="test/0", stable=True, task=task, **kwargs)


class WaveletHistoryTest(unittest.TestCase):
    def test_short_morlet_tile_uses_cpu_even_for_cuda_session(self):
        request = block("morlet")
        with patch("backend.wavelet_stream.MorletTransform", wraps=MorletTransform) as transform:
            actual = WaveletHistory().run([request], None, "cuda")[0]["result"]
        transform.assert_called_once_with(engine="cpu")
        self.assertEqual(actual["computeEngine"], "cpu")

    def test_source_dc_reference_supersedes_block_mean_without_mutating_input(self):
        values = 1e9 + np.sin(np.arange(1024) * .28)
        request = block(values=values)
        request["task"].update(dcOffset=1e9, removeDc=True, edgeExtension="zero")
        actual = WaveletHistory().run([request], None, "cpu")[0]["result"]
        expected = wavelet_job({**request["task"], "values": values - 1e9, "removeDc": False})
        np.testing.assert_array_equal(actual["magnitude"], expected["magnitude"])
        self.assertGreater(values[0], 1e8)
        request["task"]["dcOffset"] = np.inf
        with self.assertRaises(ValueError):
            WaveletHistory().run([request], None, "cpu")

    def test_stable_cache_uses_samples_and_settings_and_can_clear(self):
        history = WaveletHistory()
        request = block()
        with patch("backend.wavelet_stream.wavelet_job", wraps=wavelet_job) as compute:
            original = history.run([request], None, "cpu")[0]["result"]
            repeated = history.run([request], None, "cpu")[0]["result"]
            self.assertIs(original, repeated)
            self.assertEqual(compute.call_count, 1)
            changed = block(values=request["task"]["values"] * 2)
            bigger = history.run([changed], None, "cpu")[0]["result"]
            np.testing.assert_allclose(bigger["magnitude"], original["magnitude"] * 2)
            changed["task"]["frequencyRows"] = 5
            self.assertEqual(history.run([changed], None, "cpu")[0]["result"]["fullRows"], 5)
            self.assertEqual(compute.call_count, 3)
            stats = history.diagnostics()
            self.assertEqual((stats["cacheHits"], stats["computedTiles"], stats["retainedTiles"]), (1, 3, 3))
            self.assertGreater(stats["cacheBytes"], 0)
            history.clear()
            self.assertEqual(history.diagnostics()["cacheBytes"], 0)
            self.assertEqual(history.diagnostics()["peakCacheBytes"], stats["cacheBytes"])
            history.run([request], None, "cpu")
            self.assertEqual(compute.call_count, 4)

    def test_pcm_reads_preserve_gap_and_bound_input_samples(self):
        history = WaveletHistory()
        ref = {"stream": "pcm", "channel": 0, "first": 11, "end": 1035}
        request = block(pcmRead=ref)
        samples = request["task"].pop("values")
        cuts = [500]

        def read(reference):
            self.assertEqual(reference, ref)
            return {"values": samples, "cuts": cuts}

        result = history.run([request], read, "cpu")[0]["result"]
        expected = wavelet_job({**request["task"], "values": samples, "cuts": cuts})
        self.assertEqual(result["runs"], expected["runs"])
        np.testing.assert_array_equal(result["reference"], expected["reference"])
        with self.assertRaises(ValueError):
            history.run([request], lambda _: {"values": np.zeros(1025)}, "cpu")
        with self.assertRaises(ValueError):
            history.run([request] * (WAVELET_HISTORY_BATCH_SIZE + 1), read, "cpu")
        request["task"]["values"] = samples
        with self.assertRaises(ValueError):
            history.run([request], read, "cpu")

    def test_morlet_fast_band_cropped_regular_times_match_general_fft(self):
        request = block("morlet")
        request["task"]["values"][425:437] = np.nan
        expected = wavelet_job(request["task"])
        with patch("backend.wavelet_stream.wavelet_job", side_effect=AssertionError("unexpected generic CPU fallback")):
            wrapped = WaveletHistory().run([request], None, "cpu")[0]
        self.assertEqual(wrapped["tile"], request["tile"])
        actual = wrapped["result"]
        self.assertEqual(actual["computeEngine"], "cpu")
        for key in ("first", "hop", "columns", "fullColumns", "fullRows", "runs"):
            self.assertEqual(actual[key], expected[key], key)
        np.testing.assert_array_equal(actual["reference"], expected["reference"])
        np.testing.assert_allclose(actual["magnitude"], expected["magnitude"], atol=2e-12)
        strong = expected["magnitude"] > 1e-8
        phase = np.exp(1j * (actual["phase"][strong] - expected["phase"][strong]))
        np.testing.assert_allclose(phase, 1, atol=1e-6)
