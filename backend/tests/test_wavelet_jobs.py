import json
from pathlib import Path
import shutil
import subprocess
import unittest

import numpy as np

from backend.wavelet_jobs import wavelet_job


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
