"""Profile the Python CPU wavelet families with an identical input."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import time
from unittest.mock import patch

import numpy as np

from backend import wavelet_jobs
from backend.benchmark.capture import BLOCK, RATE, capture_blocks, summary
from backend.job_wire import encode_job


def input_window(points, recording):
    if recording is not None:
        blocks = capture_blocks(math.ceil(points / BLOCK), recording)
        audio = b"".join(pcm for _, _, pcm in blocks)
        return np.frombuffer(audio, dtype="<f4").reshape((-1, 2))[:points, 0].astype(np.float64)
    samples = np.arange(points, dtype=np.float64) / RATE
    return .8 * np.sin(2 * np.pi * 997 * samples) + .25 * np.sin(2 * np.pi * 1511 * samples)


def profile(values, repeats, band, rows, columns, gaps):
    cuts = [len(values) * i // (gaps + 1) for i in range(1, gaps + 1)]
    families = {}
    for basis in wavelet_jobs._FAMILIES:
        task = {"kind": "wavelet", "basis": basis, "rate": RATE, "values": values,
                "frequencyRows": rows, "timeColumns": columns, "cuts": cuts}
        if band is not None:
            task["frequencyBand"] = band
        wavelet_jobs.wavelet_job(task)
        measurements = defaultdict(list)
        lap = defaultdict(float)
        stage_names = ("filterWeights", "forwardFft", "inverseFft", "otherCompute", "encode", "totalCompute")

        def timed(name, original):
            def measure(*args, **kwargs):
                started = time.perf_counter()
                try:
                    return original(*args, **kwargs)
                finally:
                    lap[name] += (time.perf_counter() - started) * 1000
            return measure

        with (patch.object(wavelet_jobs, "_kernel", timed("filterWeights", wavelet_jobs._kernel)),
              patch.object(wavelet_jobs.fft, "rfft", timed("forwardFft", wavelet_jobs.fft.rfft)),
              patch.object(wavelet_jobs.fft, "ifft", timed("inverseFft", wavelet_jobs.fft.ifft))):
            for _ in range(repeats):
                lap.clear()
                result = timed("totalCompute", wavelet_jobs.wavelet_job)(task)
                result_bytes = len(timed("encode", encode_job)(result))
                lap["otherCompute"] = lap["totalCompute"] - sum(lap[name] for name in stage_names[:3])
                for name in stage_names:
                    measurements[name].append(lap[name])
        frequencies = result["frequencies"]
        families[basis] = {
            "rows": len(frequencies), "columns": result["columns"],
            "finiteCoefficients": int(np.count_nonzero(np.isfinite(result["magnitude"]))),
            "frequencyExtentHz": frequencies[[0, -1]].tolist() if len(frequencies) else None,
            "resultBytes": result_bytes, "milliseconds": {name: summary(measurements[name]) for name in stage_names},
        }
    return families


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--points", type=int, default=1024)
    parser.add_argument("--rows", type=int, default=0)
    parser.add_argument("--columns", type=int, default=0)
    parser.add_argument("--band", type=float, nargs=2, metavar=("LOW", "HIGH"))
    parser.add_argument("--gaps", type=int, default=0, help="Number of intentional, evenly spaced data boundaries")
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--recording", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if not (16 <= args.points <= 600000 and 1 <= args.repeats <= 50 and 0 <= args.gaps < args.points):
        parser.error("Invalid window, repetition count, or gap count")
    result = {
        "engine": "python-cpu", "rateHz": RATE, "points": args.points, "frequencyBandHz": args.band,
        "requestedRows": args.rows, "requestedColumns": args.columns, "gaps": args.gaps,
        "input": "recorded" if args.recording else "synthetic",
        "families": profile(input_window(args.points, args.recording), args.repeats,
                            args.band, args.rows, args.columns, args.gaps),
    }
    encoded = json.dumps(result, indent=2) + "\n"
    if args.output:
        with args.output.open("x", encoding="utf-8") as output:
            output.write(encoded)
    print(encoded, end="")


if __name__ == "__main__":
    main()
