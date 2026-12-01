import json
import random
import shutil
import subprocess
import unittest
from pathlib import Path

import numpy as np

from backend.raw_array_follow import ArrayRawFollow


NODE_REFERENCE = r"""
const fs = require('node:fs');
const { createRawReplay } = require('./backend/raw_kernel.cjs');
const scenarios = JSON.parse(fs.readFileSync(0, 'utf8'));
const result = scenarios.map(({ format, tasks }) => {
    const { run } = createRawReplay();
    const array = format.arrayFraming;
    array.header = Uint8Array.from(array.header);
    array.footer = Uint8Array.from(array.footer);
    return tasks.map(task => {
        if (task.kind === 'raw-live-open') task.format = format;
        if (task.bytes) task.bytes = Uint8Array.from(task.bytes);
        const reply = run(task);
        return reply && typeof reply === 'object' ? { ...reply, ends: Array.from(reply.ends) } : reply;
    });
});
console.log(JSON.stringify(result));
"""


@unittest.skipUnless(shutil.which("node"), "Node is required for RawFrameParser parity")
class ArrayRawFollowTest(unittest.TestCase):
    def test_matches_live_raw_projection_for_partial_patterns_gaps_and_cuts(self):
        rng = random.Random(319085)
        fixtures = []
        for header in ([], [3], [3, 3, 4]):
            for footer in ([], [2], [0, 1, 0]):
                for idle_gap in (0, 0.005, 0.05):
                    array = {"header": header, "footer": footer, "frameLength": len(header) + len(footer) + 3,
                             "footerOffset": len(header) + 2, "enableChecksum": True}
                    format_ = {"arrayFraming": array, "maxFrameBytes": rng.randrange(1, 16),
                               "idleGapSeconds": idle_gap}
                    tasks = [{"kind": "raw-live-open", "stream": "rx"}]
                    data = []
                    for _ in range(72):
                        data.extend(rng.choices(range(5), k=rng.randrange(22)))
                        # The byte after the footer deliberately fails additive checksum.
                        data.extend(header + rng.choices(range(5), k=2) + footer + [255])
                    offset, arrival = 431, 0
                    while data:
                        count = rng.randrange(1, 91)
                        chunk, data = data[:count], data[count:]
                        arrival += rng.choice((0, 1, 4, 5, 10, 60))
                        tasks.append({"kind": "raw-live-push", "stream": "rx", "bytes": chunk,
                                      "metadata": {"timestamp": 1700000000000 + arrival, "byteOffset": offset,
                                                   "arrival": arrival}})
                        offset += len(chunk)
                        if rng.random() < 0.12:
                            tasks.append({"kind": "raw-live-flush", "stream": "rx", "arrival": arrival,
                                          "idleOnly": False})
                        if rng.random() < 0.19:
                            arrival += rng.choice((1, 3, 5, 100))
                            tasks.append({"kind": "raw-live-flush", "stream": "rx", "arrival": arrival,
                                          "idleOnly": True})
                    tasks.extend([{"kind": "raw-live-flush", "stream": "rx", "idleOnly": False},
                                  {"kind": "raw-live-close", "stream": "rx"},
                                  {"kind": "raw-live-close", "stream": "rx"}])
                    fixtures.append({"format": format_, "tasks": tasks})

        run = subprocess.run(["node", "-e", NODE_REFERENCE], cwd=Path(__file__).resolve().parents[2],
                             input=json.dumps(fixtures), capture_output=True, text=True, check=True)
        expected = json.loads(run.stdout)
        for scenario, reference in zip(fixtures, expected, strict=True):
            parser = ArrayRawFollow(scenario["format"])
            actual = []
            for task in scenario["tasks"]:
                task = {**task}
                if "bytes" in task:
                    task["bytes"] = bytes(task["bytes"])
                reply = parser.run(task)
                if isinstance(reply, dict):
                    self.assertEqual(reply["ends"].dtype, np.dtype("uint32"))
                    reply = {**reply, "ends": reply["ends"].tolist()}
                actual.append(reply)
            with self.subTest(format=scenario["format"]):
                self.assertEqual(actual, reference)


if __name__ == "__main__":
    unittest.main()
