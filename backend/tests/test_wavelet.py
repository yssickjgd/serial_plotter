import json
from pathlib import Path
import shutil
import subprocess
import unittest

from backend.wavelet import MorletTransform
from backend.wavelet_jobs import wavelet_job
import numpy as np


ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
REFERENCE_SCRIPT = """
import { readFileSync } from 'node:fs';
import { MorletTransform } from './v2/dsp/morlet.mjs';
const values = new Float64Array(Uint8Array.from(readFileSync(0)).buffer);
const options = JSON.parse(process.argv[1]);
const result = new MorletTransform().calculate({ values, ...options });
console.log(JSON.stringify(Object.fromEntries(Object.entries(result).map(([key, value]) =>
    [key, ArrayBuffer.isView(value) ? Array.from(value) : value]))));
"""


def reference(values, **options):
    process = subprocess.run(
        [NODE, "--input-type=module", "-e", REFERENCE_SCRIPT, json.dumps(options)],
        input=np.asarray(values, dtype="<f8").tobytes(),
        capture_output=True,
        cwd=ROOT,
        check=True,
    )
    return json.loads(process.stdout)


def signal(length):
    sample = np.arange(length)
    return (
        0.8 * np.sin(0.053 * sample) + 0.3 * np.cos(0.829 * sample)
        + 0.06 * np.sin(3.07 * sample) + 1.1 * (sample % 5731 == 0)
    )


class MorletTest(unittest.TestCase):
    def assert_equivalent(self, actual, expected):
        for key in ("columns", "hop", "runs"):
            self.assertEqual(actual[key], expected[key])
        for key in ("frequencies", "magnitude", "phase"):
            self.assertEqual(actual[key].dtype, np.float64)
        self.assertEqual(actual["reference"].dtype, np.uint8)
        np.testing.assert_allclose(actual["frequencies"], expected["frequencies"], rtol=2e-14)
        np.testing.assert_array_equal(actual["reference"], expected["reference"])
        expected_magnitude = np.asarray(expected["magnitude"], dtype=np.float64)
        expected_phase = np.asarray(expected["phase"], dtype=np.float64)
        valid = np.isfinite(expected_magnitude)
        np.testing.assert_array_equal(np.isfinite(actual["magnitude"]), valid)
        self.assertTrue(np.isnan(actual["phase"][~valid]).all())
        peak = expected["peak"]
        self.assertLess(abs(actual["peak"] - peak) / peak, 1e-8)
        self.assertLess(np.max(np.abs(actual["magnitude"][valid] - expected_magnitude[valid])) / peak, 1e-8)
        strong = expected_magnitude > peak * 1e-4
        delta = actual["phase"][strong] - expected_phase[strong]
        error = np.abs(np.arctan2(np.sin(delta), np.cos(delta)))
        self.assertLess(np.max(error), 1e-5)
        self.assertLess(np.max(error * expected_magnitude[strong] / peak), 1e-8)

    @unittest.skipUnless(NODE, "V2 reference comparison requires Node.js")
    def test_48000_hz_visible_240000_samples_matches_v2(self):
        values = signal(300000)
        actual = MorletTransform(workers=2).calculate(values, 48000, visible_start=60000, remove_dc=True)
        self.assertEqual((actual["frequencies"].size, actual["columns"], actual["hop"]), (96, 469, 512))
        expected = reference(values, rate=48000, visibleStart=60000, removeDc=True)
        self.assert_equivalent(actual, expected)

    @unittest.skipUnless(NODE, "V2 reference comparison requires Node.js")
    def test_gap_cut_and_extension_match_v2_with_large_dc(self):
        values = 1e10 + signal(18400)
        values[7400:7568] = np.nan
        values[11000] = np.inf
        transform = MorletTransform()
        cuts = [9500, 15002]
        for extension in ("mirror", "hold", "zero"):
            with self.subTest(extension=extension):
                expected = reference(values, rate=32000, visibleStart=900, visibleLength=16384, cuts=cuts,
                                     edgeExtension=extension, removeDc=True, frequencyScale="linear", frequencyRows=31)
                actual = transform.calculate(values, 32000, visible_start=900, visible_length=16384, cuts=cuts,
                                             edge_extension=extension, remove_dc=True,
                                             frequency_scale="linear", frequency_rows=31)
                self.assertTrue(np.any(actual["reference"]))
                self.assertTrue(np.any(np.isnan(actual["magnitude"])))
                self.assert_equivalent(actual, expected)

    def test_dc_removed_constant_has_no_phase(self):
        result = MorletTransform().calculate(np.full(1024, 1e10), 1000, remove_dc=True)
        self.assertEqual(result["peak"], 0)
        self.assertTrue(np.isfinite(result["magnitude"]).any())
        self.assertTrue(np.isnan(result["phase"]).all())

    def test_magnitude_only_omits_phase_without_changing_grid_or_reference(self):
        values = np.sin(np.arange(16384) * .13)
        values[1000:1005] = np.nan
        transform = MorletTransform(engine="cpu")
        full = transform.calculate(values, 48000, frequency_rows=32)
        compact = transform.calculate(values, 48000, frequency_rows=32, include_phase=False)
        self.assertEqual(compact["phase"].size, 0)
        for key in ("frequencies", "magnitude", "reference"):
            np.testing.assert_array_equal(compact[key], full[key])
        self.assertEqual(compact["runs"], full["runs"])

    def test_small_and_invalid_windows(self):
        transform = MorletTransform()
        result = transform.calculate(np.arange(8), 48)
        self.assertEqual(result["columns"], 8)
        self.assertEqual(result["magnitude"].size, 0)
        with self.assertRaises(ValueError):
            transform.calculate(np.arange(8), 0)
        with self.assertRaises(ValueError):
            transform.calculate(np.arange(8), 48, visible_start=5, visible_length=4)

    def test_cuda_request_matches_cpu_with_or_without_device(self):
        transform = MorletTransform(engine="cuda")
        values = signal(349091)
        values[181123:181347] = np.nan
        options = {"visible_start": 109091, "cuts": [290237], "edge_extension": "hold", "remove_dc": True}
        actual = transform.calculate(values, 48000, **options)
        expected = MorletTransform().calculate(values, 48000, **options)
        self.assert_equivalent(actual, expected)
        if transform.engine == "cpu":
            self.assertTrue(transform.fallback_reason)

    def test_optimized_band_matches_generic_cpu_and_handles_disjoint_request(self):
        values = signal(4096)
        values[1500:1530] = np.nan
        options = dict(frequency_band=[500, 2000], frequency_rows=17, cuts=[2950])
        expected = wavelet_job(dict(values=values, rate=48000, basis="morlet", cuts=[2950],
                                    frequencyBand=[500, 2000], frequencyRows=17))
        for engine in ("cpu", "cuda"):
            with self.subTest(engine=engine):
                result = MorletTransform(engine=engine).calculate(values, 48000, **options)
                self.assertEqual(result["frequencyBand"], [500, 2000])
                self.assert_equivalent(result, expected)
        empty = MorletTransform().calculate(values, 48000, frequency_band=[30000, 40000])
        self.assertEqual(empty["frequencies"].size, 0)
        self.assertIsNone(empty["frequencyBand"])


if __name__ == "__main__":
    unittest.main()
