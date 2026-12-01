"""Differential checks against the browser's DSP and plot workers."""

import json
import math
from pathlib import Path
import subprocess
import unittest

import numpy as np

from backend.signal_jobs import WorkspaceInterpolationCache, _workspace_values, _workspace_values_for_job, signal_job


REFERENCE = r"""
const fs = require('node:fs');
require('./engineFrames');
const { prepareFrequencySeries } = require('./spectrum');
const { unwrapPhaseDegrees } = require('./systemResponse');
const { pairSpectrum } = require('./pairSpectrum');
const { HistogramWindow, runTrajectoryTask, runWorkspacePairSpectrum } = require('./analysisPlot');
const { workspaceFftFrames, expandWorkspaceFftSamples } = require('./workspaceChannels');
const tasks = JSON.parse(fs.readFileSync(0, 'utf8'), (key, value) =>
    value === '#NaN' ? NaN : value === '#Infinity' ? Infinity : value === '#-Infinity' ? -Infinity : value);
const run = task => {
    if (task.kind === 'histogram') {
        const settings = { channel: 0, mode: task.bins.values ? 'fixed' : 'edges', ...task.bins };
        const model = new HistogramWindow(settings);
        model.update({ channelCount: 1, getValue: (_, i) => task.ignored?.[i] ? null : task.values[i] }, 0, task.values.length, {});
        const { counts, matched, missed, invalid } = model;
        return { counts, matched, missed, invalid };
    }
    if (task.kind === 'trajectory') return runTrajectoryTask(task);
    if (task.kind === 'pairSpectrum') return task.workspacePair ?
        runWorkspacePairSpectrum(task, workspaceFftFrames) : pairSpectrum(task.segments, task.options);
    let values = task.workspaceSamples ? expandWorkspaceFftSamples(task.workspaceSamples) : task.values;
    if (task.workspaceSamples && task.transform) values = values.map(value => {
        value = value * task.gain + task.offset;
        return Number.isFinite(value) ? value : NaN;
    });
    const { mags, phases = [], ...rest } = prepareFrequencySeries(values, task.removeDc, task.windowType);
    return { ...rest, mags, phases, logMags: mags.map(v => v > 0 && Number.isFinite(v) ? Math.log10(v) : NaN),
        unwrappedPhases: unwrapPhaseDegrees(phases) };
};
process.stdout.write(JSON.stringify(tasks.map(run), (key, value) => ArrayBuffer.isView(value) ? Array.from(value) :
    Number.isNaN(value) ? '#NaN' : value === Infinity ? '#Infinity' : value === -Infinity ? '#-Infinity' : value));
"""


def json_numbers(value, encode):
    if isinstance(value, dict):
        return {k: json_numbers(v, encode) for k, v in value.items()}
    if isinstance(value, np.ndarray):
        return json_numbers(value.tolist(), encode)
    if isinstance(value, (list, tuple)):
        return [json_numbers(v, encode) for v in value]
    if encode and isinstance(value, float) and not math.isfinite(value):
        return '#NaN' if math.isnan(value) else '#Infinity' if value > 0 else '#-Infinity'
    if not encode and isinstance(value, str) and value in ('#NaN', '#Infinity', '#-Infinity'):
        return float(value[1:])
    return value


def snapshots():
    events = [
        {'timestamp': t + 1000, 'traceTime': t, 'value': math.sin(t / 8) + t / 100,
         'sealedThrough': -math.inf if i < 10 else t - 4,
         'origin': {'captureTime': t + (1 if i % 2 else 5), 'breakBefore': i == 14}}
        for i, t in enumerate(range(0, 96, 3))
    ]
    events.insert(12, {**events[11], 'value': -1.3})
    events[19]['value'] = math.nan
    return [dict(head=4, length=77, segments=[dict(first=0, time=0, step=1), dict(first=46, time=48, step=1)],
                 waitMs=6, expiry=.010, events=events, method=method)
            for method in ['hold', 'nearest', 'linear', 'quadratic', 'spline']]


class SignalJobsTest(unittest.TestCase):
    def compare_browser(self, tasks):
        fixture = json.dumps(json_numbers(tasks, True), allow_nan=False)
        output = subprocess.run(['node', '-e', REFERENCE], cwd=Path(__file__).resolve().parents[2],
                                input=fixture, text=True, capture_output=True, check=True)
        expected = json_numbers(json.loads(output.stdout), False)
        for task, reference in zip(tasks, expected, strict=True):
            with self.subTest(kind=task['kind']):
                self.compare_result(signal_job(task), reference)

    def compare_result(self, actual, expected):
        if isinstance(actual, dict):
            self.assertEqual(actual.keys(), expected.keys())
            for key in actual:
                self.compare_result(actual[key], expected[key])
        elif isinstance(actual, list):
            self.assertEqual(len(actual), len(expected))
            for item, reference in zip(actual, expected, strict=True):
                self.compare_result(item, reference)
        elif isinstance(actual, np.ndarray):
            # Packed and native FFT evaluate in a different order.
            np.testing.assert_allclose(actual, expected, rtol=1e-8, atol=2e-9, equal_nan=True)
        elif isinstance(actual, float) and not math.isnan(actual):
            np.testing.assert_allclose(actual, expected, rtol=1e-9, atol=1e-9)
        else:
            self.assertEqual(actual, expected)

    def test_fft_windows_missing_and_scaling(self):
        values = [5.3 + math.sin(.23 * i) + .31 * math.sin(2.1 * i + .31) for i in range(91)]
        values[0], values[46] = math.nan, math.inf
        tasks = [dict(kind='fft', values=np.array(values), windowType=window, removeDc=dc)
                 for window in ['rectangular', 'hann', 'hamming', 'blackman', 'flatTop'] for dc in (False, True)]
        tasks.extend(dict(kind='fft', values=np.array(x)) for x in [[], [3], [math.nan, math.inf], [0, 0], [3, -3]])
        self.compare_browser(tasks)

    def test_native_summary_and_fft_report_the_same_finite_input_statistics(self):
        values = np.array([1., 3., 5., np.nan, np.inf])
        expected = dict(min=1., max=5., pp=4., mean=3., stdDev=math.sqrt(8 / 3))
        self.compare_result(signal_job(dict(kind='signal-summary', values=values)), expected)
        self.compare_result(signal_job(dict(kind='fft', values=values, includeSummary=True))['statistics'], expected)

    def test_pair_welch_gain_and_missing_segments(self):
        x = np.array([2.1 + math.sin(.22 * i) + .32 * math.cos(i * .17) for i in range(325)])
        y = np.array([1.3 + 2 * math.sin(.22 * i + .5) + .12 * math.cos(i * .17) for i in range(325)])
        segments = [dict(x=x[:112], y=y[:112]), dict(x=x[119:], y=y[119:])]
        opts = dict(fftSize=64, fftWindow='blackman', fftRemoveDc=True)
        tasks = [dict(kind='pairSpectrum', segments=segments, options=dict(opts, fftOverlap=overlap, gainUnit=gain))
                 for overlap in (0, 50, 75) for gain in (None, 'ratio', 'db10', 'db')]
        tasks.extend(dict(kind='pairSpectrum', segments=segments, options=dict(opts, fftSize=size)) for size in (256, 1024))
        tasks.extend(dict(kind='pairSpectrum', segments=[dict(x=x, y=lane)], options=dict(opts, gainUnit='ratio'))
                     for lane in (x, -x, np.zeros_like(x), x * 1e150))
        impulse = np.zeros(128)
        impulse[1] = impulse[65] = 1
        tasks.append(dict(kind='pairSpectrum', segments=[dict(x=impulse, y=impulse)],
                          options=dict(opts, fftWindow='rectangular', fftOverlap=0)))
        self.compare_browser(tasks)

    def test_synchronized_late_expiry_breaks_and_interpolation(self):
        snaps = snapshots()
        tasks = [dict(kind='fft', workspaceSamples=snapshot, transform=True, gain=.6, offset=1.3, windowType='hamming')
                 for snapshot in snaps]
        for snapshot in snaps:
            tasks.append(dict(kind='pairSpectrum', workspacePair=[snaps[0], snapshot], rate=1000,
                              options=dict(fftSize=64, fftWindow='hann', fftOverlap=50)))
        self.compare_browser(tasks)
        packed = dict(snaps[-1], events=np.array([
            float(value) for event in snaps[-1]['events'] for value in
            (event['timestamp'], event['traceTime'], event['value'], event['sealedThrough'],
             event['origin']['captureTime'], 2 if event['origin']['breakBefore'] else 1)
        ]))
        self.compare_result(signal_job(dict(tasks[4], workspaceSamples=packed)), signal_job(tasks[4]))
        packed['grid'] = np.asarray([[s['first'], s['time'], s['step']] for s in packed.pop('segments')]).ravel()
        self.compare_result(signal_job(dict(tasks[4], workspaceSamples=packed)), signal_job(tasks[4]))
        task = tasks[-1]
        other = {key: value for key, value in task['workspacePair'][1].items() if key != 'segments'}
        compact = dict(task['workspacePair'][0])
        compact['grid'] = np.asarray([[s['first'], s['time'], s['step']] for s in compact.pop('segments')]).ravel()
        reference = signal_job(task)
        reference.pop('coherence')
        self.compare_result(signal_job(dict(task, workspacePair=[compact, other], view='phase')), reference)

    def test_sync_cache_reuses_sliding_blocks_without_hiding_late_samples_or_gaps(self):
        class ObservedCache(WorkspaceInterpolationCache):
            block_size = 64
            hits = 0

            def get(self, key):
                block = super().get(key)
                self.hits += block is not None
                return block

        rng = np.random.default_rng(3815)
        times = np.arange(640.) + 1000
        stamps = 1000 + np.cumsum(rng.integers(0, 9, 210)).astype(float)
        values = rng.normal(size=len(stamps))
        values[::31] = np.nan
        sealed = np.maximum.accumulate(stamps - rng.integers(0, 12, len(stamps)))
        sealed[:10] = -np.inf
        arrival = stamps + rng.integers(0, 10, len(stamps))
        flags = np.where(np.arange(len(stamps)) % 43 == 0, 2, 1)
        events = np.column_stack([stamps, stamps, values, sealed, arrival, flags])

        cache = ObservedCache()
        for shift in (0, 1, 11, 44, 98, 99, 111, 346):
            first = max(0, np.searchsorted(stamps, times[shift]) - 6)
            last = np.searchsorted(stamps, times[shift + 286]) + 3
            visible = times[shift:shift + 288]
            for method in ('hold', 'nearest', 'linear', 'quadratic', 'spline'):
                for expiry in (0, .005, .050):
                    state = dict(events=events[first:last], head=3790 + shift, method=method, expiry=expiry, waitMs=6)
                    with self.subTest(shift=shift, method=method, expiry=expiry):
                        actual = _workspace_values_for_job(state, visible, cache)[0]
                        np.testing.assert_array_equal(actual, _workspace_values(state, visible)[0])
        self.assertGreater(cache.hits, 0)

    def test_trajectory_simplification_and_gap_preservation(self):
        phase = np.linspace(0, 8 * math.pi, 720)
        x, y = np.cos(phase), np.sin(phase)
        x[359] = np.nan
        task = dict(kind='trajectory', pairs=[dict(x=2, y=5, color='#ff0000'), dict(x=5, y=1)],
                    columns=[[2, x], [5, y]], times=np.arange(len(x), dtype=float) / 48, aspect=.53)
        self.compare_browser([dict(task, budget=budget, viewport=viewport) for budget, viewport in
                              [(1200, None), (100, None), (75, [-.8, .7, -.8, .6])]])

        for budget in (1200, 80):
            [unpacked] = signal_job(dict(task, pairs=task['pairs'][:1], budget=budget))
            [packed] = signal_job(dict(task, pairs=task['pairs'][:1], budget=budget, packTrajectory=True))
            stride = packed['stride']
            for collection in ('points', 'samples'):
                decoded = []
                for x, y, time, segment, seq, *extra in packed[collection].reshape(-1, stride):
                    point = dict(x=x, y=y, time=time, segment=int(segment), seq=int(seq), recovered=False)
                    if extra:
                        sx, sy, move = extra
                        point.update(sx=sx, sy=sy, key=f'{math.floor(sx + .5)},{math.floor(sy + .5)}')
                        if move:
                            point['move'] = True
                    decoded.append(point)
                self.compare_result(decoded, unpacked[collection])

    def test_histogram_bin_edge_and_fixed_ties(self):
        data = np.array([-2, -1, -0.5, 0, .5, 1, 1, 2, 3, np.nan, np.nan, np.inf, -np.inf])
        ignore = np.array([0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0], dtype=np.uint8)
        options = [dict(edges=edges, closure=closure, underflow=low, overflow=high)
                   for closure in ('leftClosed', 'rightClosed') for edges in ([-1, 0, 1, 2], [-math.inf, 0, 1, math.inf])
                   for low, high in ((True, True), (True, False), (False, True), (False, False))]
        options.extend(dict(values=[2, -1, 0], match=match, tieBreak=tie)
                       for match in ('exact', 'nearest') for tie in ('higher', 'lower'))
        self.compare_browser([dict(kind='histogram', values=data, ignored=ignore, bins=bins) for bins in options])


if __name__ == '__main__':
    unittest.main()
