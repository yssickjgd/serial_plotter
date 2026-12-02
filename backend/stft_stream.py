"""Incremental mono STFT on an absolute, fixed-hop sample grid."""

from collections import OrderedDict
import math

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from .job_wire import SAFE_INTEGER
from .signal_jobs import FFT_WINDOWS, _window


STFT_JOB_KINDS = frozenset(("spectrogram-open", "spectrogram-read", "spectrogram-close"))
MAX_INPUT_POINTS = 2_500_000
MAX_RETAINED_COLUMNS = 32768
_CACHE_BYTES = 8 * 1024**2
_FFT_BATCH_POINTS = 1024**2


def sample_ordinal(value):
    if type(value) is not int or not 0 <= value <= SAFE_INTEGER:
        raise ValueError("STFT 样点序号无效")
    return value


class StftStream:
    def __init__(self, window_points, *, sample_rate=1, overlap_percent=75, window_type="hann",
                 remove_dc=True, retain_columns=1024):
        if (type(window_points) is not int or not 2 <= window_points <= 65536 or
                type(overlap_percent) is not int or not 0 <= overlap_percent <= 75 or
                type(sample_rate) not in (int, float) or not math.isfinite(sample_rate) or sample_rate <= 0 or
                window_type not in FFT_WINDOWS or type(remove_dc) is not bool or
                type(retain_columns) is not int or retain_columns < 1):
            raise ValueError("STFT 设置无效")
        self.window_points = window_points
        self.fft_size = 1 << (window_points - 1).bit_length()
        self.hop = window_points - window_points * overlap_percent // 100
        self.key = (sample_rate, window_points, self.hop, window_type, remove_dc)
        self.bins = self.fft_size // 2 + 1
        self._retain_limit = min(MAX_RETAINED_COLUMNS, _CACHE_BYTES // (self.bins * 8))
        self.set_retention(retain_columns)
        self._weights = _window(window_type, window_points)
        self._weight_sum = self._weights.sum()
        self._remove_dc = remove_dc
        self._missing = np.full(self.bins, np.nan, dtype=np.float32)
        self._missing.flags.writeable = False
        self._columns = OrderedDict()
        self._tail = np.empty(0, dtype=np.float64)
        self._cuts = np.empty(0, dtype=np.int64)
        self._end = 0
        self._first = None
        self._append_cursor = None

    def set_retention(self, count):
        self.retain_columns = min(count, self._retain_limit)
        return self.retain_columns

    def _ceil_grid(self, first):
        return -(-first // self.hop) * self.hop

    def append(self, first, values, cuts=()):
        cursor = self._append_cursor if self._append_cursor is not None else first
        result = self.read(first, values, cuts, request_first=cursor)
        self._append_cursor = result["nextFirst"]
        return result["columns"]

    def read(self, first=None, values=None, cuts=(), *, request_first=None, request_end=None, unavailable_end=None,
             limit=None):
        """Read completed column starts in the half-open range, optionally supplying input."""
        if first is not None:
            sample_ordinal(first)
        if request_first is not None:
            sample_ordinal(request_first)
        if request_end is not None:
            sample_ordinal(request_end)
            if request_first is not None and request_end < request_first:
                raise ValueError("STFT 列范围无效")
        input_first, input_end = first, self._end
        if values is not None:
            if first is None:
                raise ValueError("STFT 输入缺少样点序号")
            input_first, values, cuts = self._input(first, values, cuts)
            input_end = input_first + len(values)
            self._remember(input_first, input_end, values, cuts)
        elif unavailable_end is not None:
            input_end = sample_ordinal(unavailable_end)
            self._first = first if self._first is None else min(first, self._first)
            if input_end > self._end:
                self._tail = self._tail[:0]
                self._cuts = self._cuts[:0]
                self._end = input_end

        start = request_first if request_first is not None else first if first is not None else self._first
        left = self._ceil_grid(start if start is not None else 0)
        right = self._ceil_grid(max(0, self._end - self.window_points + 1))
        if request_end is not None:
            right = min(right, self._ceil_grid(request_end))
        count = self.retain_columns if limit is None else min(limit, self.retain_columns)
        left = max(left, right - count * self.hop)
        starts = range(left, right, self.hop)
        if values is not None and len(starts):
            self._compute_missing(starts, input_first, input_end, values, cuts)
        columns = []
        for column_first in starts:
            spectra = self._columns.get(column_first)
            if spectra is None:
                spectra = self._missing, self._missing
            else:
                self._columns.move_to_end(column_first)
            magnitude, phase = spectra
            columns.append({"first": column_first, "magnitude": magnitude, "phase": phase})
        while len(self._columns) > self.retain_columns:
            self._columns.popitem(last=False)
        return {"columns": columns, "nextFirst": max(left, right)}

    def _input(self, first, values, positions):
        values = np.asarray(values)
        sample_ordinal(first + len(values) if values.ndim else first)
        if values.ndim != 1 or values.dtype.kind not in "fiu" or len(values) > MAX_INPUT_POINTS:
            raise ValueError("STFT 输入必须为单通道数值数组")
        positions = np.asarray(positions)
        if (positions.ndim != 1 or (positions.size and (positions.dtype.kind not in "iu" or
                np.any(positions < 0) or np.any(positions >= len(values))))):
            raise ValueError("STFT 断点位置无效")
        cuts = positions.astype(np.int64, copy=False) + first
        tail_first = self._end - len(self._tail)
        if tail_first < first <= self._end and first + len(values) > self._end:
            values = np.concatenate((self._tail[:first - tail_first], values))
            cuts = np.concatenate((self._cuts[self._cuts < first], cuts))
            first = tail_first
        return first, values, np.unique(cuts)

    def _remember(self, first, end, values, cuts):
        if not len(values):
            return
        self._first = first if self._first is None else min(self._first, first)
        if end > self._end:
            tail_count = self.window_points - 1
            self._tail = np.array(values[-tail_count:], dtype=np.float64, copy=True)
            self._cuts = cuts[cuts >= end - len(self._tail)]
            self._end = end

    def _compute_missing(self, starts, first, end, values, cuts):
        width = self.window_points
        pending = np.array([start for start in starts if first <= start <= end - width and start not in self._columns],
                           dtype=np.int64)
        if not len(pending):
            return
        if len(cuts):
            next_cut = np.searchsorted(cuts, pending, side="right")
            pending = pending[np.append(cuts, np.iinfo(np.int64).max)[next_cut] >= pending + width]
        if not len(pending):
            return
        windows = sliding_window_view(values, width)
        batch = max(1, _FFT_BATCH_POINTS // self.fft_size)
        for offset in range(0, len(pending), batch):
            indexes = pending[offset:offset + batch]
            samples = windows[indexes - first].astype(np.float64, copy=False)
            valid = np.all(np.isfinite(samples), axis=1)
            if not np.any(valid):
                continue
            if not np.all(valid):
                indexes, samples = indexes[valid], samples[valid]
            magnitude, phase = self._spectrum(samples)
            for column_first, mag, angle in zip(indexes.tolist(), magnitude, phase):
                mag, angle = mag.copy(), angle.copy()
                mag.flags.writeable = angle.flags.writeable = False
                self._columns[column_first] = mag, angle

    def _spectrum(self, samples):
        with np.errstate(over="ignore", invalid="ignore"):
            if self._remove_dc:
                samples -= samples[:, :1].copy()
                samples -= samples.mean(axis=1, keepdims=True)
            coefficients = np.fft.rfft(samples * self._weights, self.fft_size, axis=1)
            magnitude = np.abs(coefficients) / self._weight_sum
            magnitude[:, 1:-1] *= 2
            phase = np.angle(coefficients)
            phase[(magnitude <= 0) | (magnitude < magnitude.max(axis=1, keepdims=True) * 1e-4)] = np.nan
            return magnitude.astype(np.float32), phase.astype(np.float32)
