import json
import math
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

import numpy as np

from backend.wavelet_jobs import wavelet_job
from backend import wavelet_jobs


ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
REFERENCE_SCRIPT = """
const fs = require('node:fs');
const { createWaveletProcessor } = require('./wavelet');
const task = JSON.parse(fs.readFileSync(0, 'utf8'));
task.values = Float64Array.from(task.values, value => value === null ? NaN : value);
const job = createWaveletProcessor(task, task.waveletRows);
job.step(Infinity);
console.log(JSON.stringify(job.result(), (_, value) => {
    if (ArrayBuffer.isView(value)) return Array.from(value);
    if (value === Infinity) return '+Infinity';
    if (value === -Infinity) return '-Infinity';
    return value;
}));
"""


def reference(task):
    serializable = {
        **task,
        "values": [float(value) if np.isfinite(value) else None for value in task["values"]],
    }
    process = subprocess.run(
        [NODE, "-e", REFERENCE_SCRIPT], cwd=ROOT, text=True, encoding="utf-8",
        input=json.dumps(serializable), check=True, capture_output=True,
    )
    return json.loads(process.stdout)


def signal(count):
    sample = np.arange(count)
    return 0.6 * np.sin(sample * .167) + .36 * np.cos(sample * .619) + .1 * (sample % 43 == 2)


class WaveletBandTest(unittest.TestCase):
    def test_automatic_band_keeps_original_centers_and_bounds_output(self):
        task = dict(values=signal(4096), basis="morse", rate=48000)
        full = wavelet_job(task)
        band = [1000, 4000]
        actual = wavelet_job({**task, "frequencyBand": band})
        centers = full["frequencies"]
        expected = centers[(centers >= band[0]) & (centers <= band[1])]
        np.testing.assert_array_equal(actual["frequencies"], expected)
        self.assertEqual(actual["frequencyBand"], band)
        self.assertEqual(actual["fullRows"], len(expected))
        self.assertEqual(actual["phase"].size, len(expected) * actual["columns"])

    def test_explicit_narrow_partial_and_disjoint_bands(self):
        task = dict(values=signal(1024), basis="mexicanHat", rate=48000)
        full = wavelet_job(task)
        automatic = wavelet_job({**task, "frequencyBand": [999, 1001]})
        np.testing.assert_array_equal(automatic["frequencies"], [999, 1001])
        for scale, spaced in (("linear", np.linspace), ("log", np.geomspace)):
            with self.subTest(scale=scale):
                actual = wavelet_job({**task, "frequencyBand": [0, 3000], "frequencyRows": 5,
                                      "frequencyScale": scale})
                low = float(full["frequencies"][0])
                self.assertEqual(actual["frequencyBand"], [low, 3000])
                np.testing.assert_allclose(actual["frequencies"], spaced(low, 3000, 5), rtol=2e-14)
                self.assertEqual(actual["sign"].size, 5 * actual["columns"])
        empty = wavelet_job({**task, "frequencyBand": [28000, 29000]})
        self.assertIsNone(empty["frequencyBand"])
        self.assertEqual(empty["fullRows"], 0)
        self.assertEqual(empty["magnitude"].size, 0)
        for invalid in ([math.nan, 2], [2, 2], [-1, 2], [0, math.inf], None, [0, True]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                wavelet_job({**task, "frequencyBand": invalid})

    def test_frequency_blocks_preserve_gap_edge_and_phase_numerics(self):
        values = signal(3200)
        values[1500:1510] = np.nan
        task = dict(values=values, basis="shannon", rate=48000, frequencyRows=9,
                    frequencyBand=[1200, 5000], cuts=[2200], timeColumns=500)
        full = wavelet_job(task)
        partial = wavelet_job({**task, "waveletRows": {"rowStart": 3, "rowEnd": 6}})
        columns = full["columns"]
        self.assertEqual(partial["fullRows"], 9)
        np.testing.assert_array_equal(partial["frequencies"], full["frequencies"][3:6])
        for key in ("magnitude", "phase", "reference"):
            np.testing.assert_array_equal(partial[key], full[key][3 * columns:6 * columns])

    def test_same_grid_reuses_filter_weights_and_batches_independent_rows(self):
        task = dict(values=signal(2021), basis="gaus1", rate=27001, frequencyRows=11,
                    frequencyBand=[223, 1711], timeStride=2)
        with (patch("backend.wavelet_jobs._response", wraps=wavelet_jobs._response) as weights,
              patch("backend.wavelet_jobs.fft.ifft", wraps=wavelet_jobs.fft.ifft) as inverse):
            first = wavelet_job(task)
            generated = weights.call_count
            self.assertGreaterEqual(generated, 11)
            self.assertEqual(inverse.call_count, 1)
            second = wavelet_job({**task, "values": -task["values"]})
            self.assertEqual(weights.call_count, generated)
            self.assertEqual(inverse.call_count, 2)
        np.testing.assert_array_equal(first["magnitude"], second["magnitude"])
        np.testing.assert_array_equal(first["sign"], -second["sign"])

    def test_engine_selection_reports_actual_cpu_for_short_window(self):
        task = dict(values=signal(1024), basis="gaus1", rate=48000, frequencyRows=8,
                    frequencyBand=[500, 2000])
        baseline = wavelet_job(task)
        for engine in ("cpu", "cuda"):
            with self.subTest(engine=engine):
                actual = wavelet_job(task, engine=engine)
                self.assertEqual(actual.pop("computeEngine"), "cpu")
                np.testing.assert_array_equal(actual["magnitude"], baseline["magnitude"])

    def test_generic_cuda_preserves_complex_phase_real_sign_and_gap_references(self):
        try:
            import cupy
            if cupy.cuda.runtime.getDeviceCount() < 1:
                self.skipTest("requires a CUDA device")
        except ImportError:
            self.skipTest("requires CuPy")

        values = signal(22123)
        values[14000:14071] = np.nan
        for basis, edge in (("morse", "mirror"), ("haar", "zero"), ("db4", "hold")):
            with self.subTest(basis=basis, edge=edge):
                task = dict(values=values, basis=basis, rate=48000, frequencyScale="linear",
                            frequencyBand=[1400, 4800], frequencyRows=13, cuts=[19900],
                            timeColumns=461, edgeExtension=edge)
                cpu = wavelet_job(task, engine="cpu")
                with patch("backend.wavelet_jobs._cuda_worthwhile", return_value=True):
                    gpu = wavelet_job(task, engine="cuda")
                self.assertEqual(gpu["computeEngine"], "cuda")
                for key in ("first", "hop", "columns", "runs", "frequencyBand"):
                    self.assertEqual(gpu[key], cpu[key])
                for key in ("reference", "frequencies", "positions"):
                    np.testing.assert_array_equal(gpu[key], cpu[key])
                np.testing.assert_allclose(gpu["magnitude"], cpu["magnitude"], rtol=1e-11, atol=2e-13)
                strong = cpu["magnitude"] > 1e-8
                if cpu["phase"] is not None:
                    np.testing.assert_allclose(np.exp(1j * (gpu["phase"][strong] - cpu["phase"][strong])), 1, atol=1e-7)
                else:
                    np.testing.assert_array_equal(gpu["sign"][strong], cpu["sign"][strong])
        task = dict(values=signal(32768), basis="morse", rate=48000, frequencyRows=24,
                    frequencyBand=[500, 2000], timeColumns=469)
        self.assertEqual(wavelet_job(task, engine="cuda")["computeEngine"], "cuda")
        task["timeColumns"] = 0
        self.assertEqual(wavelet_job(task, engine="cuda")["computeEngine"], "cpu")


@unittest.skipUnless(NODE, "requires Node.js to run the browser reference")
class WaveletJobParityTest(unittest.TestCase):
    def assert_equivalent(self, task):
        actual = wavelet_job(task)
        expected = reference(task)
        self.assertEqual(actual.keys(), expected.keys())
        np.testing.assert_allclose(actual["frequencies"], expected["frequencies"], rtol=2e-14)
        for key in ("first", "columns", "fullColumns", "rowStart", "fullRows", "frequencyScale", "runs", "blockWidth"):
            self.assertEqual(actual[key], expected[key], key)
        for key in ("hop", "highBandStart", "peak", "minMagnitude"):
            np.testing.assert_allclose(actual[key], float(expected[key]), atol=2e-12, rtol=2e-12)
        self.assertEqual(actual["reference"].dtype, np.uint8)
        self.assertEqual(actual["magnitude"].dtype, np.float64)
        for key in ("positions", "sign", "phase", "blockMin", "blockMax"):
            self.assertEqual(actual[key] is None, expected[key] is None, key)
        for key in ("reference", "positions"):
            if actual[key] is not None:
                np.testing.assert_array_equal(actual[key], expected[key])
        expected_magnitude = np.asarray(expected["magnitude"], dtype=np.float64)
        np.testing.assert_allclose(actual["magnitude"], expected_magnitude, rtol=3e-11, atol=2e-12)
        for key in ("blockMin", "blockMax"):
            if actual[key] is not None:
                np.testing.assert_allclose(actual[key], np.asarray(expected[key], dtype=np.float64), atol=2e-12)
        significant = expected_magnitude > 1e-8
        if actual["sign"] is not None:
            self.assertEqual(actual["sign"].dtype, np.int8)
            np.testing.assert_array_equal(actual["sign"][significant], np.asarray(expected["sign"])[significant])
            np.testing.assert_array_equal(actual["sign"][~np.isfinite(expected_magnitude)], 0)
        if actual["phase"] is not None:
            expected_phase = np.asarray(expected["phase"], dtype=np.float64)
            phase_diff = actual["phase"][significant] - expected_phase[significant]
            np.testing.assert_allclose(np.exp(1j * phase_diff), 1, atol=2e-7)

    def test_all_families_include_support_edges_and_gaps(self):
        values = signal(472)
        values[207:210] = np.nan
        for basis in ("morlet", "morse", "mexicanHat", "db4", "coif2", "sym4", "haar", "gaus1", "shannon", "meyer"):
            with self.subTest(basis=basis):
                self.assert_equivalent(dict(
                    values=values, cuts=[260], basis=basis, rate=1000, frequencyRows=11,
                    visibleStart=18, visibleLength=426, first=10, last=410, timeStride=6,
                ))

    def test_irregular_crop_partial_rows_and_edge_extensions(self):
        values = signal(391) + 1e9
        values[291] = np.nan
        for edge in ("mirror", "hold", "zero"):
            with self.subTest(edge=edge):
                self.assert_equivalent(dict(
                    values=values, basis="shannon", rate=48000, frequencyRows=17, frequencyScale="linear",
                    visibleStart=28, visibleLength=350, first=78.5, last=335.2, timeColumns=77,
                    waveletRows={"rowStart": 4, "rowEnd": 13}, removeDc=True, edgeExtension=edge,
                ))

    def test_large_packed_forward_transform_and_folded_irregular_grid(self):
        self.assert_equivalent(dict(
            values=signal(65_538), basis="morlet", rate=48_000, frequencyRows=5,
            visibleStart=200, visibleLength=65_001, first=200, last=64_700, timeColumns=126,
        ))

    def test_block_ranges_and_empty_inputs(self):
        self.assert_equivalent(dict(
            values=signal(4096), basis="mexicanHat", rate=1000, frequencyRows=550, timeStride=2,
        ))
        self.assert_equivalent(dict(values=[], basis="morlet", rate=1000, timeColumns=2))
        self.assert_equivalent(dict(values=np.full(96, np.nan), basis="morse", rate=1000))
