"""Continuous wavelet jobs on the browser worker's sample and frequency grids."""

from collections import OrderedDict
from dataclasses import dataclass
from functools import lru_cache
import math
from threading import Lock

import numpy as np
from scipy import fft

from .wavelet_grid import MINIMUM_CYCLES as _MINIMUM_CYCLES, NO_FREQUENCY_BAND, frequency_grid


_MAX_POINTS = 3_600_000  # projectLimits.js
_MAX_TIME_STRIDE = 1 << ((_MAX_POINTS - 1).bit_length() - 1)
_MAX_GRID_BYTES = 384 * 1024**2
_CUTOFF = 1e-12
_FILTER_CACHE_LIMIT = 32 * 1024**2
_INVERSE_BATCH_LIMIT = 8 * 1024**2
_FILTER_CACHE = OrderedDict()
_FILTER_LOCK = Lock()
_filter_cache_bytes = 0
_HAAR_PEAK = 1.1655611852072113
_HAAR_GAIN = math.sin(_HAAR_PEAK)**2 / _HAAR_PEAK


@dataclass(frozen=True)
class _Family:
    support: float
    analytic: bool = False
    min_ratio: float = 0
    max_ratio: float = math.inf
    edge_ratio: float | None = None


_FAMILIES = {
    "morlet": _Family(1.8, True),
    "morse": _Family(2.2, True),
    "mexicanHat": _Family(.85),
    "db4": _Family(.69766266 * 3.5, edge_ratio=2.10670),
    "coif2": _Family(.69617462 * 5.5, edge_ratio=2.10110),
    "sym4": _Family(.69766266 * 3.5, edge_ratio=2.10670),
    "haar": _Family(_HAAR_PEAK / math.pi, edge_ratio=9.80089),
    "gaus1": _Family(5 / (2 * math.pi), max_ratio=8, edge_ratio=2.76376),
    "shannon": _Family(12, True, .5, 1.5, 1.5),
    "meyer": _Family(4, False, .5, 2, 1.75758),
}

# Synthesis low-pass masks with unit DC gain. Keep these in sync with waveletFamilies.js.
_ORTHOGONAL = {
    "db4": (.69766266, .933827796, np.asarray([
        .2303778133088965, .7148465705529157, .6308807679298589, -.027983769416859854,
        -.18703481171909308, .030841381835560764, .0328830116668852, -.010597401785069032,
    ]) * math.sqrt(.5)),
    "sym4": (.69766266, .933827796, np.asarray([
        .032223100604042702, -.012603967262037833, -.099219543576847216, .29785779560527736,
        .80373875180591614, .49761866763201545, -.02963552764599851, -.075765714789273325,
    ]) * math.sqrt(.5)),
    "coif2": (.69617462, .939326233, np.asarray([
        .011587596738716868, -.029320137983468564, -.04763959031100813, .2730210465347666,
        .5746823938568638, .2948671936956192, -.05408560709171143, -.04202648046077161,
        .016744410163279506, .003967883612962012, -.0012892033561406596, -.0005095053991076441,
    ])),
}
_DENSITY = 512
_TABLE_LIMIT = 8


def _base_response(basis, ratio):
    if basis == "morlet":
        return np.exp(-18 * (ratio - 1)**2) * -np.expm1(-36 * ratio) / -math.expm1(-36)
    if basis == "morse":
        return np.exp(20 * (np.log(ratio) + (1 - ratio**3) / 3))
    return ratio**2 * np.exp(1 - ratio**2)


@lru_cache(maxsize=9)
def _crossing(basis, target, rising, high_bound, iterations):
    low, high = (0., 1.) if rising else (1., high_bound)
    for _ in range(iterations):
        middle = (low + high) / 2
        if bool(_base_response(basis, middle) < target) == rising:
            low = middle
        else:
            high = middle
    return low if rising or target == .1 else high


def _interpolate(table, frequency, density=_DENSITY):
    point = frequency * density
    index = np.minimum(np.asarray(point, dtype=np.intp), len(table) - 2)
    weight = point - index
    return table[index] + weight * (table[index + 1] - table[index])


@lru_cache(maxsize=len(_ORTHOGONAL))
def _mother_tables(basis):
    _, gain, low = _ORTHOGONAL[basis]
    taps = np.arange(len(low))
    high = low[::-1] * (-1.)**taps
    centered_taps = taps - (len(low) - 1) / 2
    angles = math.pi * np.arange(4 * _DENSITY + 1) / _DENSITY
    mask = np.exp(1j * angles[:, None] * centered_taps)
    low_mask = np.sum(mask * low, axis=1)
    high_mask = np.sum(mask * high, axis=1)
    scaling = np.zeros(_TABLE_LIMIT * _DENSITY + 1, dtype=np.complex128)
    mother = np.zeros_like(scaling)
    scaling[0] = 1
    indices = np.arange(1, _DENSITY + 1)
    seed = np.ones(len(indices), dtype=np.complex128)
    frequency = indices / (4 * _DENSITY)
    while frequency[-1] > 1e-12:
        active = frequency > 1e-12
        angles = 2 * math.pi * frequency[active, None] * centered_taps
        seed[active] *= np.sum(np.exp(1j * angles) * low, axis=1)
        frequency *= .5
    scaling[indices] = low_mask[indices] * seed
    mother[indices] = high_mask[indices] * seed / gain
    for i in range(_DENSITY + 1, len(scaling)):
        index = i // 2
        tail = (scaling[index] + scaling[index + 1]) / 2 if i % 2 else scaling[index]
        mask_index = i % (4 * _DENSITY)
        scaling[i] = low_mask[mask_index] * tail
        mother[i] = high_mask[mask_index] * tail / gain
    return mother, scaling, low_mask, high_mask


def _orthogonal_response(basis, ratio):
    center, gain, _ = _ORTHOGONAL[basis]
    mother, scaling, low_mask, high_mask = _mother_tables(basis)
    frequency = ratio * center
    near = frequency <= _TABLE_LIMIT
    weights = np.empty(len(ratio), dtype=np.complex128)
    weights[near] = _interpolate(mother, frequency[near])
    far_frequency = frequency[~near] / 2
    far_weights = _interpolate(high_mask, far_frequency % 2, 2 * _DENSITY)
    while np.any(active := far_frequency > _TABLE_LIMIT):
        far_frequency[active] *= .5
        far_weights[active] *= _interpolate(low_mask, far_frequency[active] % 2, 2 * _DENSITY)
    weights[~near] = far_weights * _interpolate(scaling, far_frequency) / gain
    return weights


def _response(basis, ratio):
    if basis in _ORTHOGONAL:
        return _orthogonal_response(basis, ratio)
    if basis == "haar":
        x = _HAAR_PEAK * ratio
        return -1j * np.sin(x)**2 / (x * _HAAR_GAIN)
    if basis == "gaus1":
        return -1j * ratio * np.exp((1 - ratio**2) / 2)
    if basis == "shannon":
        return ((ratio > .5) & (ratio < 1.5)) + .5 * ((ratio == .5) | (ratio == 1.5))
    if basis == "meyer":
        rising = ratio <= 1
        x = np.where(rising, 2 * ratio - 1, ratio - 1)
        angle = math.pi / 2 * x**4 * (35 + x * (-84 + x * (70 - 20 * x)))
        return np.where((ratio > .5) & (ratio < 2), np.where(rising, np.sin(angle), np.cos(angle)), 0)
    return _base_response(basis, ratio)


def _kernel(basis, profile, size, center):
    global _filter_cache_bytes
    key = (basis, size, center)
    with _FILTER_LOCK:
        cached = _FILTER_CACHE.get(key)
        if cached is not None:
            _FILTER_CACHE.move_to_end(key)
            return cached
    if profile.edge_ratio is None:
        low = _crossing(basis, _CUTOFF, True, 6, 54)
        high = _crossing(basis, _CUTOFF, False, 6, 54)
    else:
        low, high = profile.min_ratio, profile.max_ratio
    first = max(1, math.floor(center * low) - 1)
    last = size // 2 if math.isinf(high) else min(size // 2, math.ceil(center * high) + 1)
    if profile.edge_ratio is None:
        last = min(last, math.ceil(center * 6))
    weights = _response(basis, np.arange(first, last + 1) / center)
    if profile.edge_ratio is None:
        weights[weights < _CUTOFF] = 0
    result = first, last, weights
    cost = weights.nbytes + 256
    if cost <= _FILTER_CACHE_LIMIT:
        weights.setflags(write=False)
        with _FILTER_LOCK:
            if key not in _FILTER_CACHE:
                while _filter_cache_bytes + cost > _FILTER_CACHE_LIMIT:
                    _, evicted = _FILTER_CACHE.popitem(last=False)
                    _filter_cache_bytes -= evicted[2].nbytes + 256
                _FILTER_CACHE[key] = result
                _filter_cache_bytes += cost
    return result


def _pow2(value):
    return 1 << (max(1, math.ceil(value)) - 1).bit_length()


def _integer(value, label, minimum, maximum):
    if (not isinstance(value, (int, float)) or isinstance(value, bool)
            or not minimum <= value <= maximum or int(value) != value):
        raise ValueError(f"小波{label}无效")
    return int(value)


def _time_grid(task, length):
    first = max(0, min(length - 1, math.floor(task.get("first", 0))))
    last = max(first, min(length - 1, math.ceil(task.get("last", length - 1))))
    stride = _integer(task.get("timeStride", 0), "时间步长", 0, _MAX_TIME_STRIDE)
    requested = _integer(task.get("timeColumns", 0), "时间列数", 0, _MAX_POINTS)
    if requested:
        full_columns = min(length, requested)
        if full_columns < 2:
            middle = max(0, length // 2)
            positions = np.asarray([middle] if full_columns else [], dtype=np.int32)
            return middle, max(1, length), full_columns, full_columns, positions
        intervals, span = full_columns - 1, length - 1
        start = first * intervals // span
        end = -(-last * intervals // span)

        def sample(column):
            return (2 * column * span + intervals) // (2 * intervals)

        if start < intervals and sample(start + 1) <= first:
            start += 1
        if end > 0 and sample(end - 1) >= last:
            end -= 1
        positions = sample(np.arange(start, end + 1, dtype=np.int64)).astype(np.int32)
        return int(positions[0]), span / intervals, len(positions), full_columns, positions
    max_stride = 1 << max(0, (length - 1).bit_length() - 1)
    column_limit = max(32, min(1024, task.get("columnLimit", 768)))
    hop = min(stride, max_stride) if stride else _pow2(max(task.get("minimumHop", 1), (last - first + 1) / column_limit))
    start = first // hop * hop
    columns = (last - start) // hop + 1 if length else 0
    return start, hop, columns, (length + hop - 1) // hop, None


def _finite_runs(values, cuts):
    valid = np.isfinite(values)
    start = valid & ~np.r_[False, valid[:-1]]
    end = valid & ~np.r_[valid[1:], False]
    for cut in cuts:
        if isinstance(cut, (int, float)) and not isinstance(cut, bool) and 0 < cut < len(values) and int(cut) == cut:
            cut = int(cut)
            start[cut] = valid[cut]
            end[cut - 1] = valid[cut - 1]
    return zip(np.flatnonzero(start), np.flatnonzero(end) + 1)


def _prepare_run(values, start, end, first, last, window_radius, fold_hop, first_center, dc, edge):
    length = end - start
    left = min(length - 1, max(0, window_radius - (first - start)))
    right = min(length - 1, max(0, window_radius - (end - 1 - last)))
    offset = ((start - first_center - left) % fold_hop) + left
    size = _pow2(max(fold_hop, 2 * (offset + length + right)))
    data = np.zeros(size, dtype=np.float64)
    samples = data[offset:offset + length]
    samples[:] = values[start:end]
    if dc is not None:
        reference, mean_delta = dc
        samples -= reference
        samples -= mean_delta
    if edge == "mirror":
        data[offset - left:offset] = samples[1:left + 1][::-1]
        data[offset + length:offset + length + right] = samples[length - 1 - right:length - 1][::-1]
    elif edge == "hold":
        data[offset - left:offset] = samples[0]
        data[offset + length:offset + length + right] = samples[-1]
    return fft.rfft(data), size, offset, left, right


def _fold_row(folded, spectrum, size, first, last, weights, analytic):
    out_size = folded.size
    folded.fill(0)
    if not weights.size:
        return
    weighted = 2 * spectrum[first:last + 1] * weights
    if last == size // 2:
        weighted[-1] *= .5
        if not analytic:
            weighted[-1] = weighted[-1].real
    # Fold only the nonzero positive-frequency bins. Taking the real part of
    # this inverse is equivalent to adding the conjugate mirrors to the spectrum.
    span = out_size - first % out_size
    folded[first % out_size:first % out_size + min(span, len(weighted))] = weighted[:span]
    remainder = weighted[span:]
    complete = len(remainder) // out_size
    if complete:
        folded += remainder[:complete * out_size].reshape(complete, out_size).sum(axis=0)
    tail = remainder[complete * out_size:]
    folded[:len(tail)] += tail


def _cuda_worthwhile(width, rows, columns):
    # A long inverse transform with relatively few output columns amortizes both transfers.
    # Keep the enabled sizes within the interval measured with the V3 replay's audio rate.
    return 131072 <= width <= 524288 and rows >= 24 and columns <= 4096


@lru_cache(maxsize=1)
def _cupy_runtime():
    try:
        import cupy

        return cupy if cupy.cuda.runtime.getDeviceCount() else None
    except (ImportError, OSError, RuntimeError):
        return None


def _frequency_batches(basis, profile, centers, frequencies, radii, spectrum, size, fold_hop, rate,
                       start, end, left, right, begin, stop, offset, requested_cuda):
    width = size // fold_hop
    rows = len(frequencies)
    batch_rows = min(rows, 32, max(1, _INVERSE_BATCH_LIMIT // (16 * width)))
    candidates = np.empty((batch_rows, width), dtype=np.complex128)
    cupy = _cupy_runtime() if requested_cuda and _cuda_worthwhile(width, rows, stop - begin) else None
    for base in range(0, rows, batch_rows):
        selections = []
        for row in range(base, min(rows, base + batch_rows)):
            radius = radii[row]
            lower, upper = np.searchsorted(centers, [start - left + radius, end + right - radius])
            lower, upper = max(begin, lower), min(stop, upper)
            if lower >= upper:
                continue
            first_bin, last_bin, weights = _kernel(basis, profile, size, frequencies[row] * size / rate)
            _fold_row(candidates[len(selections)], spectrum, size, first_bin, last_bin, weights, profile.analytic)
            selections.append((row, radius, lower, upper))
        if not selections:
            continue
        if cupy is not None:
            first_column = min(lower for _, _, lower, _ in selections)
            last_column = max(upper for _, _, _, upper in selections)
            indices = (offset + centers[first_column:last_column] - start) // fold_hop
            try:
                inverse = cupy.fft.ifft(cupy.asarray(candidates[:len(selections)]), axis=1)
                selected = cupy.asnumpy(inverse[:, cupy.asarray(indices)])
            except (cupy.cuda.runtime.CUDARuntimeError, cupy.cuda.memory.OutOfMemoryError, RuntimeError):
                cupy = None
            else:
                for (row, radius, lower, upper), data in zip(selections, selected):
                    yield row, radius, lower, data[lower - first_column:upper - first_column] / fold_hop, "cuda"
                continue
        inverse = fft.ifft(candidates[:len(selections)], axis=1, overwrite_x=True)
        for (row, radius, lower, upper), data in zip(selections, inverse):
            indices = (offset + centers[lower:upper] - start) // fold_hop
            yield row, radius, lower, data[indices] / fold_hop, "cpu"


def wavelet_job(task, *, engine=None):
    """Run a CWT worker task and optionally report the requested execution path."""
    if engine not in (None, "cpu", "cuda"):
        raise ValueError("小波执行方式无效")
    basis = task.get("basis")
    rate = task.get("rate", 0)
    scale = task.get("frequencyScale", "log")
    edge = task.get("edgeExtension", "mirror")
    values = np.asarray(task["values"], dtype=np.float64)
    if (basis not in _FAMILIES or not isinstance(rate, (float, int)) or isinstance(rate, bool) or not math.isfinite(rate)
            or rate <= 0 or values.ndim != 1 or len(values) > _MAX_POINTS + 2 * math.ceil(_MAX_POINTS / _MINIMUM_CYCLES)):
        raise ValueError("小波分析参数无效")
    if scale not in ("linear", "log"):
        raise ValueError("小波纵轴刻度无效")
    if edge not in ("mirror", "hold", "zero"):
        raise ValueError("小波时域延拓策略无效")
    profile = _FAMILIES[basis]
    visible_start = _integer(task.get("visibleStart", 0), "可见起点", 0, len(values))
    visible_length = _integer(task.get("visibleLength", len(values)), "可见长度", 0, min(_MAX_POINTS, len(values) - visible_start))
    frequency_rows = _integer(task.get("frequencyRows", 0), "频率行数", 0, _pow2(_MAX_POINTS) // 2 + 1)
    if frequency_rows == 1:
        raise ValueError("小波频率行数无效")
    first, hop, columns, full_columns, positions = _time_grid(task, visible_length)

    frequency_band = task.get("frequencyBand", NO_FREQUENCY_BAND)
    full_frequencies, effective_band = frequency_grid(
        visible_length, rate, profile.support, scale, frequency_rows, frequency_band)
    full_rows = full_frequencies.size
    limits = task.get("waveletRows") or {}
    row_start = _integer(limits.get("rowStart", 0), "频率行起点", 0, full_rows)
    row_end = _integer(limits.get("rowEnd", full_rows), "频率行终点", row_start, full_rows)
    rows = row_end - row_start
    block_width = 128 if full_rows * columns > 1024**2 else 0
    blocks_per_row = math.ceil(columns / block_width) if block_width else 0
    bytes_needed = full_rows * (columns * (17 if profile.analytic else 10) + blocks_per_row * 16)
    if bytes_needed + (positions.nbytes if positions is not None else 0) > _MAX_GRID_BYTES:
        raise ValueError("小波系数网格超过 384 MiB，请缩小时间范围或降低分辨率")

    frequencies = full_frequencies[row_start:row_end]
    edge_ratio = profile.edge_ratio or _crossing(basis, .1, False, 4, 30)
    high_band_start = rate / 2 / edge_ratio
    magnitude = np.full((rows, columns), np.nan)
    phase = np.full_like(magnitude, np.nan) if profile.analytic else None
    sign = None if profile.analytic else np.zeros((rows, columns), dtype=np.int8)
    reference = np.zeros((rows, columns), dtype=np.uint8)
    runs = []
    engines_used = set()
    dc = None
    if rows and task.get("removeDc"):
        dc_reference = mean_delta = 0.
        count = 0
        for sample in values[visible_start:visible_start + visible_length]:
            if not np.isfinite(sample):
                continue
            if count == 0:
                dc_reference = sample
            count += 1
            mean_delta += (sample - dc_reference - mean_delta) / count
        dc = dc_reference, mean_delta

    if rows and columns:
        centers = visible_start + (positions if positions is not None else first + np.arange(columns) * hop)
        fold_hop = int(hop) & -int(hop) if hop % 1 == 0 and full_columns > 1 else 1
        window_radius = math.ceil(profile.support * rate / full_frequencies[0])
        radii = np.ceil(profile.support * rate / frequencies).astype(int)
        for start, end in _finite_runs(values, task.get("cuts", ())):
            begin, stop = map(int, np.searchsorted(centers, [start, end]))
            if stop <= begin or end - start < 2:
                continue
            runs.append({"start": max(0, int(start) - visible_start),
                         "end": min(visible_length, int(end) - visible_start), "from": begin, "until": stop})
            run_first = int(centers[begin]) if positions is None else max(start, visible_start)
            run_last = int(centers[stop - 1]) if positions is None else min(end - 1, visible_start + visible_length - 1)
            spectrum, size, offset, left, right = _prepare_run(
                values, int(start), int(end), int(run_first), int(run_last), window_radius,
                fold_hop, visible_start + first, dc, edge,
            )
            for row, radius, lower, coeffs, actual_engine in _frequency_batches(
                    basis, profile, centers, frequencies, radii, spectrum, size, fold_hop, rate,
                    start, end, left, right, begin, stop, offset, engine == "cuda"):
                engines_used.add(actual_engine)
                modulus = np.abs(coeffs if profile.analytic else coeffs.real)
                valid = np.isfinite(modulus)
                selected = np.flatnonzero(valid) + lower
                magnitude[row, selected] = modulus[valid]
                reference[row, selected] = (centers[selected] < start + radius) | (centers[selected] >= end - radius)
                if profile.analytic:
                    nonzero = valid & (modulus > 0)
                    phase[row, np.flatnonzero(nonzero) + lower] = np.angle(coeffs[nonzero])
                else:
                    sign[row, selected] = np.sign(coeffs.real[valid])

    peak = float(np.max(magnitude, where=np.isfinite(magnitude), initial=0))
    minimum = float(np.min(magnitude, where=np.isfinite(magnitude), initial=math.inf))
    block_min = block_max = None
    if block_width:
        if magnitude.size:
            block_starts = np.arange(0, columns, block_width)
            block_min = np.minimum.reduceat(np.where(np.isnan(magnitude), np.inf, magnitude), block_starts, axis=1).ravel()
            block_max = np.maximum.reduceat(np.where(np.isnan(magnitude), -np.inf, magnitude), block_starts, axis=1).ravel()
        else:
            block_min = np.empty(0)
            block_max = np.empty(0)
    return {
        "first": first, "hop": hop, "columns": columns, "fullColumns": full_columns,
        "positions": positions, "rowStart": row_start, "fullRows": full_rows,
        "frequencies": frequencies, "frequencyScale": scale, "highBandStart": high_band_start,
        **({"frequencyBand": effective_band} if frequency_band is not NO_FREQUENCY_BAND else {}),
        "runs": runs, "magnitude": magnitude.ravel(),
        "phase": phase.ravel() if phase is not None else None,
        "sign": sign.ravel() if sign is not None else None,
        "reference": reference.ravel(), "peak": peak, "minMagnitude": minimum,
        "blockWidth": block_width, "blockMin": block_min, "blockMax": block_max,
        **({"computeEngine": "mixed" if len(engines_used) > 1 else next(iter(engines_used), "cpu")} if engine else {}),
    }
