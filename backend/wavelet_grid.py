"""Frequency centers shared by the general and optimized Python CWT paths."""

import math
from numbers import Real

import numpy as np


MINIMUM_CYCLES = 2.2
NO_FREQUENCY_BAND = object()
_BOUND_TOLERANCE = 4 * np.finfo(np.float64).eps


def _centers(low, high, rows, scale):
    positions = np.arange(rows) / (rows - 1)
    if scale == "linear":
        frequencies = low + positions * (high - low)
    else:
        frequencies = low * np.exp2(positions * math.log2(high / low))
    frequencies[0], frequencies[-1] = low, high
    return frequencies


def frequency_grid(length, rate, support, frequency_scale, frequency_rows=0, frequency_band=NO_FREQUENCY_BAND):
    """Return the selected row centers and the requested band clipped to valid frequencies."""
    requested = frequency_band is not NO_FREQUENCY_BAND
    if requested and (
        not isinstance(frequency_band, (list, tuple))
        or len(frequency_band) != 2
        or any(isinstance(value, bool) or not isinstance(value, Real) or not math.isfinite(value)
               for value in frequency_band)
        or not 0 <= frequency_band[0] < frequency_band[1]
    ):
        raise ValueError("小波频带无效")

    if length < 16:
        return np.empty(0, dtype=np.float64), None
    low = MINIMUM_CYCLES * support * rate / length
    high = rate / 2 - rate / length
    if not 0 < low < high:
        return np.empty(0, dtype=np.float64), None
    maximum_rows = (1 << (length - 1).bit_length()) // 2 + 1
    automatic_rows = min(96, max(2, math.ceil(math.log2(high / low) * (7 + math.log2(length) / 2))))
    rows = min(maximum_rows, frequency_rows or automatic_rows)
    if not requested:
        return _centers(low, high, rows, frequency_scale), None

    first = max(low, float(frequency_band[0]))
    last = min(high, float(frequency_band[1]))
    if last <= first:
        return np.empty(0, dtype=np.float64), None
    effective_band = [first, last]
    if frequency_rows:
        return _centers(first, last, rows, frequency_scale), effective_band

    centers = _centers(low, high, rows, frequency_scale)
    # The browser and NumPy can differ by a few ulps at an inclusive boundary.
    centers = centers[(centers >= first * (1 - _BOUND_TOLERANCE)) & (centers <= last * (1 + _BOUND_TOLERANCE))]
    if centers.size < 2:
        return np.asarray(effective_band), effective_band
    return np.clip(centers, first, last), effective_band
