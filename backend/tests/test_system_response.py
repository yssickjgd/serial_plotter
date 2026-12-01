import json
import subprocess
import unittest

import numpy as np

from backend.system_response import system_response


class SystemResponseTests(unittest.TestCase):
    def test_impulse_and_frequency_response_match_browser(self):
        reference = """
            const { prepareSystemResponse } = require('./systemResponse');
            const { ChannelOperations } = require('./channelOperations');
            const channels = new ChannelOperations(1, [
                {number:2,type:'constant',expression:'[0]=0.2,[1]=0.8,[2]=0.4'},
                {number:3,type:'system',expression:'0.25*X+0.3*X[-1]-0.2*Y[-1]',initial:'X[-1]=0,Y[-1]=0'},
                {number:4,type:'system',expression:'X*X+0.3*Y[-1]',initial:'Y[-1]=0'}
            ]);
            console.log(JSON.stringify([...channels.entries.values()].map(entry=>({
                kernel: entry.kernel, system: entry.system,
                output: prepareSystemResponse(entry,20,128)
            })), (_, value)=>ArrayBuffer.isView(value)?Array.from(value):value));
        """
        raw = subprocess.check_output(["node", "-e", reference])
        for item in json.loads(raw):
            with self.subTest(kernel=item.get("kernel"), system=item.get("system")):
                actual = system_response({**item, "count": 20, "gridSize": 128})
                expected = item["output"]
                self.assertEqual(actual["fftSize"], expected["fftSize"])
                self.assertEqual(actual["error"], expected["error"])
                self.assertEqual(actual.get("dominantBin"), expected.get("dominantBin"))
                for key in ("samples", "mags", "phases"):
                    np.testing.assert_allclose(actual[key], np.array(expected[key], dtype=float),
                                               rtol=1e-10, atol=1e-10, equal_nan=True)
