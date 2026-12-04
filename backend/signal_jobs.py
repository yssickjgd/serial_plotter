"""Numerical history jobs used by backend-bound plots."""

from collections import OrderedDict
from functools import lru_cache
from hashlib import blake2b
import math
from threading import Lock

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


SIGNAL_JOB_KINDS = frozenset(('fft', 'pairSpectrum', 'trajectory', 'histogram', 'signal-summary'))
FFT_WINDOWS = ('rectangular', 'hann', 'hamming', 'blackman', 'flatTop')
POWER_FLOOR = 1e-12


@lru_cache(maxsize=16)
def _window(kind, length):
    if kind not in FFT_WINDOWS:
        raise ValueError('FFT 窗函数无效')
    if kind == 'rectangular' or length <= 2:
        return np.ones(length)
    angle = 2 * math.pi * np.arange(length) / (length - 1)
    cosine = np.cos(angle)
    if kind == 'hann':
        return .5 - .5 * cosine
    if kind == 'hamming':
        return .54 - .46 * cosine
    if kind == 'blackman':
        return .42 - .5 * cosine + .08 * np.cos(2 * angle)
    return (.21557895 - .41663158 * cosine + .277263158 * np.cos(2 * angle)
            - .083578947 * np.cos(3 * angle) + .006947368 * np.cos(4 * angle))


@lru_cache(maxsize=6)
def _reference_fft_plan(size):
    reverse = np.zeros(size, dtype=np.intp)
    width = 1
    while width < size:
        reverse[:width] *= 2
        reverse[width:2 * width] = reverse[:width] + 1
        width *= 2
    stages = []
    width = 2
    while width <= size:
        half = width // 2
        angle = -2 * math.pi / width
        step_real, step_imag = math.cos(angle), math.sin(angle)
        twiddle_real, twiddle_imag = np.empty(half), np.empty(half)
        wr, wi = 1., 0.
        for index in range(half):
            twiddle_real[index], twiddle_imag[index] = wr, wi
            wr, wi = wr * step_real - wi * step_imag, wr * step_imag + wi * step_real
        stages.append((twiddle_real, twiddle_imag))
        width *= 2
    return reverse, stages


def _reference_fft(values, size):
    """Preserve the browser's radix-2 tie order for ambiguous peaks."""
    reverse, stages = _reference_fft_plan(size)
    padded = np.zeros((*values.shape[:-1], size))
    padded[..., :values.shape[-1]] = values
    real, imag = np.ascontiguousarray(padded[..., reverse]), np.zeros_like(padded)
    for wr, wi in stages:
        half = len(wr)
        r, i = real.reshape(-1, 2 * half), imag.reshape(-1, 2 * half)
        ar, ai = r[:, :half].copy(), i[:, :half].copy()
        br, bi = r[:, half:] * wr - i[:, half:] * wi, r[:, half:] * wi + i[:, half:] * wr
        r[:, :half], r[:, half:] = ar + br, ar - br
        i[:, :half], i[:, half:] = ai + bi, ai - bi
    return real[..., :size // 2 + 1], imag[..., :size // 2 + 1]


def _tied_peaks(values):
    strongest = np.partition(values, -2)[-2:]
    return strongest[1] > 0 and strongest[1] - strongest[0] <= strongest[1] * 1e-12


def _unwrap_degrees(phases):
    result = phases.copy()
    if not len(phases):
        return result
    finite = np.isfinite(phases)
    adjacent = finite[1:] & finite[:-1]
    corrections = np.zeros(len(phases))
    corrections[1:][adjacent] = np.floor((phases[1:][adjacent] - phases[:-1][adjacent]) / 360 + .5) * 360
    offset = np.cumsum(corrections)
    last_missing = np.maximum.accumulate(np.where(finite, 0, np.arange(len(phases))))
    result[finite] -= (offset - offset[last_missing])[finite]
    return result


def _signal_summary(values):
    values = np.asarray(values, dtype=np.float64)
    values = values[np.isfinite(values)]
    if not len(values):
        return None
    with np.errstate(over='ignore', invalid='ignore'):
        low, high = float(values.min()), float(values.max())
        mean = float(np.add.accumulate(values)[-1] / len(values))
        variance = float(np.add.accumulate(values * values)[-1] / len(values) - mean * mean)
        return dict(min=low, max=high, pp=high - low, mean=mean, stdDev=float(np.sqrt(np.maximum(0, variance))))


def _fft(task, interpolation_cache=None):
    snapshot = task.get('workspaceSamples')
    values = (_workspace_values_for_job(snapshot, _workspace_times(snapshot), interpolation_cache)[0]
              if snapshot is not None else np.asarray(task['values'], dtype=np.float64))
    if snapshot is not None and task.get('transform'):
        with np.errstate(over='ignore', invalid='ignore'):
            values = values * task['gain'] + task['offset']
    window = _window(task.get('windowType', 'hann'), len(values))
    finite = np.isfinite(values)
    summary = {'statistics': _signal_summary(values)} if task.get('includeSummary') else {}
    if len(values) < 2 or not np.any(finite):
        return dict(mags=np.empty(0), phases=np.empty(0), logMags=np.empty(0), unwrappedPhases=np.empty(0),
                    dominantBin=0, fftSize=0, **summary)
    mean = 0.
    if task.get('removeDc') is True:
        # Preserve the running mean used by the browser. Constant input must
        # cancel exactly and a large common offset must not erase small changes.
        for count, value in enumerate(values[finite].tolist(), 1):
            mean += (value - mean) / count
    size = 1 << (len(values) - 1).bit_length()
    signal = np.zeros(len(values))
    with np.errstate(over='ignore', invalid='ignore', divide='ignore'):
        signal[finite] = (values[finite] - mean) * window[finite]
        coefficients = np.fft.rfft(signal, size)
        real, imag = coefficients.real, coefficients.imag
        raw = np.hypot(real, imag)
        if not np.all(np.isfinite(raw)) or _tied_peaks(raw):
            real, imag = _reference_fft(signal, size)
            raw = np.hypot(real, imag)
        dominant = int(np.argmax(np.where(np.isnan(raw), -np.inf, raw)))
        if task.get('summaryOnly'):
            return dict(mags=[], dominantBin=dominant, fftSize=size, **summary)
        mags = raw.copy()
        mags[1:-1] *= 2
        mags /= window.sum()
        if task.get('spectrumView') == 'frequency':
            return dict(mags=mags, dominantBin=dominant, fftSize=size, **summary)
        phases = np.arctan2(imag, real) * (180 / math.pi)
        phases[(raw <= 0) | ~(mags > mags[dominant] * 1e-12)] = np.nan
        unwrapped = _unwrap_degrees(phases)
        if task.get('spectrumView') == 'phase':
            return dict(mags=mags, phases=phases, unwrappedPhases=unwrapped, dominantBin=dominant, fftSize=size, **summary)
        log_mags = np.full(len(mags), np.nan)
        np.log10(mags, out=log_mags, where=np.isfinite(mags) & (mags > 0))
    return dict(mags=mags, phases=phases, logMags=log_mags, unwrappedPhases=unwrapped,
                dominantBin=dominant, fftSize=size, **summary)


def _workspace_grid(snapshot):
    if 'grid' in snapshot:
        return np.asarray(snapshot['grid'], dtype=np.float64).reshape(-1, 3).T
    return np.asarray([(s['first'], s['time'], s['step']) for s in snapshot['segments']],
                      dtype=np.float64).reshape(-1, 3).T


def _workspace_times(snapshot):
    head, length = snapshot['head'], snapshot['length']
    times = np.full(length, np.nan)
    starts, bases, steps = _workspace_grid(snapshot)
    if len(starts):
        ordinals = np.arange(head, head + length)
        section = np.searchsorted(starts, ordinals, side='right') - 1
        has_section = section >= 0
        safe = section[has_section]
        times[has_section] = bases[safe] + (ordinals[has_section] - starts[safe]) * steps[safe]
    return times


def _workspace_events(snapshot):
    events = snapshot['events']
    if isinstance(events, np.ndarray):
        data = events.reshape(-1, 6)
    else:
        data = np.asarray([[event['timestamp'], event['timestamp'] if event.get('traceTime') is None else event['traceTime'], event['value'],
                            event.get('sealedThrough', -np.inf), (event.get('origin') or {}).get('captureTime', np.nan),
                            (2 if event['origin'].get('breakBefore') else 1) if event.get('origin') is not None else 0]
                           for event in events], dtype=np.float64).reshape(-1, 6)
    return data[:, 1:].T


class WorkspaceInterpolationCache:
    """Reuse grid blocks if their timestamps, support and expiry rules are identical."""

    block_size = 8192

    def __init__(self, max_blocks=256):
        self.max_blocks = max_blocks
        self.blocks = OrderedDict()
        self.lock = Lock()

    def get(self, key):
        with self.lock:
            block = self.blocks.get(key)
            if block is not None:
                self.blocks.move_to_end(key)
            return block

    def put(self, key, block):
        with self.lock:
            self.blocks[key] = block.copy()
            self.blocks.move_to_end(key)
            while len(self.blocks) > self.max_blocks:
                self.blocks.popitem(last=False)


def _workspace_values_for_job(snapshot, times, cache, wait_ms=None):
    events = snapshot['events']
    if (cache is None or len(times) < cache.block_size * 2 or
            not isinstance(events, np.ndarray) or not events.flags.c_contiguous or not times.flags.c_contiguous):
        return _workspace_values(snapshot, times, wait_ms)
    events = events.reshape(-1, 6)
    stamps, values, sealed, _, flags = _workspace_events(snapshot)
    if (not len(stamps) or not np.all(np.isfinite(times)) or not np.all(np.isfinite(stamps)) or
            np.any(np.isnan(sealed)) or np.any(stamps[1:] < stamps[:-1]) or np.any(sealed[1:] < sealed[:-1]) or
            np.any(times[1:] < times[:-1])):
        return _workspace_values(snapshot, times, wait_ms)
    block_size = cache.block_size
    first = -snapshot['head'] % block_size
    full = (len(times) - first) // block_size
    distinct = np.flatnonzero(np.r_[True, stamps[1:] != stamps[:-1]])
    starts = first + np.arange(full) * block_size
    earliest, latest = times[starts], times[starts + block_size - 1]
    low = np.minimum(np.searchsorted(stamps, earliest, side='right'), np.searchsorted(sealed, earliest))
    high = np.maximum(np.searchsorted(stamps, latest, side='right'), np.searchsorted(sealed, latest))
    # The estimator only walks up to two additional distinct neighbors on either
    # side of its primary bracket. Keep whole duplicate runs and both the timestamp
    # and published/late brackets so expiry and intervening breaks are included.
    left = np.maximum(0, np.searchsorted(distinct, low, side='right') - 5)
    right = np.minimum(len(distinct), np.searchsorted(distinct, high, side='right') + 4)
    edges = np.r_[distinct, len(stamps)]
    effective_wait = snapshot.get('waitMs', np.nan) if wait_ms is None else wait_ms
    mode = (snapshot.get('method', 'hold'), snapshot.get('expiry', 0), str(effective_wait))
    missing = []
    result = np.empty(len(times))
    for offset, low_event, high_event in zip(starts, edges[left], edges[right]):
        span = slice(offset, offset + block_size)
        digest = blake2b(digest_size=24)
        digest.update(memoryview(times[span]).cast('B'))
        digest.update(memoryview(events[low_event:high_event]).cast('B'))
        key = mode, digest.digest()
        block = cache.get(key)
        if block is None:
            missing.append((key, span))
        else:
            result[span] = block
    if not full or len(missing) * 2 >= full:
        result = _workspace_values(snapshot, times, wait_ms)[0]
        for key, span in missing:
            cache.put(key, result[span])
        return result, stamps, values, flags
    for key, span in missing:
        result[span] = _workspace_values(snapshot, times[span], wait_ms)[0]
        cache.put(key, result[span])
    tail = first + full * block_size
    for span in (slice(0, first), slice(tail, len(times))):
        if span.start < span.stop:
            result[span] = _workspace_values(snapshot, times[span], wait_ms)[0]
    return result, stamps, values, flags


def _workspace_values(snapshot, times, wait_ms=None):
    stamps, values, sealed, arrival, flags = _workspace_events(snapshot)
    if not len(stamps):
        return np.full(len(times), np.nan), stamps, values, flags
    count = len(stamps)
    ttl = snapshot.get('expiry', 0) * 1000
    method = snapshot.get('method', 'hold')
    wait_ms = snapshot.get('waitMs', np.nan) if wait_ms is None else wait_ms
    boundary = np.searchsorted(stamps, times, side='right')
    if method in ('quadratic', 'spline'):
        indices = np.arange(count)
        missing = ~np.isfinite(values)
        left_distinct = np.searchsorted(stamps, stamps, side='left') - 1
        right_distinct = np.searchsorted(stamps, stamps, side='right')
        left_barrier = np.maximum.accumulate(np.where(missing, indices + 1, np.where(flags == 2, indices, -1)))
        right_barrier = np.minimum.accumulate(np.where(missing | (flags == 2), indices, count)[::-1])[::-1]

    def estimate(grid, upper, limits, late=False):
        low = np.minimum(upper, limits)

        def usable(index):
            safe = np.clip(index, 0, count - 1)
            valid = (index >= 0) & (index < limits) & np.isfinite(values[safe])
            if ttl and not np.isnan(ttl):
                valid &= np.abs(stamps[safe] - grid) < ttl
            if late:
                valid &= ~(sealed[safe] >= grid) | ((flags[safe] != 0) & (arrival[safe] <= grid + wait_ms))
            return safe, valid

        def neighbor(index, step):
            # Traverse duplicates without skipping a break or an invalid sample.
            if step < 0:
                candidate, valid = usable(left_distinct[index])
                valid &= candidate >= left_barrier[index]
            else:
                candidate, valid = usable(right_distinct[index])
                valid &= candidate < right_barrier[np.minimum(index + 1, count - 1)]
            if late:
                rows = np.flatnonzero(valid & (np.abs(candidate - index) > 1))
                for row in rows:
                    start, end = sorted((candidate[row], index[row]))
                    between = slice(start + 1, end)
                    blocked = (sealed[between] >= grid[row]) & (
                        (flags[between] == 0) | ~(arrival[between] <= grid[row] + wait_ms))
                    if np.any(blocked):
                        valid[row] = False
            return candidate, valid

        left, has_left = usable(low - 1)
        left_value = np.where(has_left, values[left], np.nan)
        if method == 'hold':
            return left_value
        right, has_right = usable(low)
        has_right &= flags[right] != 2
        exact = has_left & (stamps[left] == grid)
        if method == 'nearest':
            choose_right = ~exact & has_right & (~has_left | (grid - stamps[left] >= stamps[right] - grid))
            return np.where(choose_right, values[right], left_value)
        use = has_left & has_right & ~exact & (stamps[right] > stamps[left])
        result = np.where(exact, left_value, np.nan)
        width = stamps[right] - stamps[left]
        with np.errstate(divide='ignore', invalid='ignore', over='ignore'):
            x = (grid - stamps[left]) / width
            linear = (1 - x) * values[left] + x * values[right]
            result[use] = linear[use]
            if method in ('quadratic', 'spline') and np.any(use):
                before, has_before = neighbor(left, -1)
                after, has_after = neighbor(right, 1)
                extra = np.where(has_before, before, after)
                u = (stamps[extra] - stamps[left]) / width
                quadratic = linear + x * (x - 1) * (values[extra] - values[left] - u * (values[right] - values[left])) / (u * (u - 1))
                replace = use & (has_before | has_after) & np.isfinite(quadratic)
                result[replace] = quadratic[replace]
                if method == 'spline':
                    earlier, has_earlier = neighbor(before, -1)
                    later, has_later = neighbor(after, 1)
                    intervals = ((0, (left, right, after, later), use & ~has_before & has_after & has_later),
                                 (1, (before, left, right, after), use & has_before & has_after),
                                 (2, (earlier, before, left, right), use & has_before & ~has_after & has_earlier))
                    for interval, support, selected in intervals:
                        if np.any(selected):
                            cubic = _spline(stamps, values, [p[selected] for p in support], interval, x[selected], linear[selected])
                            positions = np.flatnonzero(selected)
                            valid = np.isfinite(cubic)
                            result[positions[valid]] = cubic[valid]
        return np.where(np.isfinite(result), result, np.nan)

    available = np.searchsorted(sealed, times)
    result = estimate(times, boundary, available)
    late = ~np.isfinite(result) & (sealed[-1] >= times)
    if np.any(late):
        result[late] = estimate(times[late], boundary[late], np.full(np.count_nonzero(late), count), late=True)
    return result, stamps, values, flags


def _spline(stamps, values, support, interval, x, linear):
    # Oversampled grid rows often share all four support points. Solve each
    # group once and reuse its second derivatives for those rows.
    changed = np.r_[True, np.logical_or.reduce([lane[1:] != lane[:-1] for lane in support])]
    groups = np.cumsum(changed) - 1
    indices = np.asarray([lane[changed] for lane in support])
    times, v = stamps[indices], values[indices]
    h0, h1, h2 = np.diff(times, axis=0)
    slope = (v[2] - v[1]) / h1
    r1, r2 = 6 * (slope - (v[1] - v[0]) / h0), 6 * ((v[3] - v[2]) / h2 - slope)
    a, b = 2 * (h0 + h1), 2 * (h1 + h2)
    determinant = a * b - h1 * h1
    zero = np.zeros_like(r1)
    second = (zero, (b * r1 - h1 * r2) / determinant, (a * r2 - h1 * r1) / determinant, zero)
    span = (h0, h1, h2)[interval]
    left = 1 - x
    scale = span * span / 6
    return linear + scale[groups] * ((left ** 3 - left) * second[interval][groups] +
                                     (x ** 3 - x) * second[interval + 1][groups])


def _workspace_segments(snapshots, interpolation_cache=None):
    snapshot = snapshots[0]
    times = _workspace_times(snapshot)
    recovered = np.zeros(len(times), dtype=bool)
    breaks = np.zeros(len(times), dtype=bool)
    if len(times):
        breaks[0] = True
    indices = _workspace_grid(snapshot)[0].astype(np.int64) - snapshot['head']
    breaks[indices[(indices >= 0) & (indices < len(times))]] = True
    lanes = []
    for lane in snapshots:
        values, stamps, raw, flags = _workspace_values_for_job(
            lane, times, interpolation_cache, snapshot.get('waitMs', np.nan))
        lanes.append(values)
        if not len(stamps) or not len(times):
            recovered[:] = True
            continue
        first = np.searchsorted(stamps, times[0])
        previous = np.searchsorted(stamps, times, side='right') - 1
        safe = np.maximum(previous, 0)
        recovered |= (previous < first) | (flags[safe] == 0) | (np.abs(stamps[safe] - times) > 1e-8)
        discontinuities = np.flatnonzero((flags == 2) | ~np.isfinite(raw))
        positions = np.searchsorted(times, stamps[discontinuities[discontinuities >= first]])
        breaks[positions[positions < len(times)]] = True
    x, y = lanes
    valid = np.isfinite(x) & np.isfinite(y)
    if not len(valid):
        return [], 0, 0
    starts = np.flatnonzero(valid & (breaks | ~np.r_[False, valid[:-1]]))
    ends = np.flatnonzero(valid & (np.r_[breaks[1:], True] | ~np.r_[valid[1:], False])) + 1
    segments = [(x[start:end], y[start:end]) for start, end in zip(starts, ends) if end - start >= 2]
    return segments, int(np.count_nonzero(valid)), int(np.count_nonzero(valid & recovered))


def _welch_options(options):
    size = options['fftSize']
    overlap = options.get('fftOverlap', 50)
    kind = options.get('fftWindow', 'hann')
    gain = options.get('gainUnit')
    if not isinstance(size, int) or isinstance(size, bool) or not 2 <= size < 2**30 or size & (size - 1):
        raise ValueError('FFT 长度必须是 2 的幂')
    if not isinstance(overlap, int) or isinstance(overlap, bool) or not 0 <= overlap <= 75:
        raise ValueError('FFT 重叠比例必须是 0 至 75 的整数')
    if kind not in FFT_WINDOWS:
        raise ValueError('FFT 窗函数无效')
    if gain not in (None, 'ratio', 'db10', 'db'):
        raise ValueError('幅度比单位无效')
    return size, overlap, kind, options.get('fftRemoveDc', False), gain


def _blocks(segments, size, hop):
    # Bound staging memory when overlap causes many large overlapping blocks.
    batch = max(1, 262144 // size)
    for x, y in segments:
        if len(x) < size:
            continue
        start = (len(x) - size) % hop
        xs, ys = sliding_window_view(x, size)[start::hop], sliding_window_view(y, size)[start::hop]
        for index in range(0, len(xs), batch):
            yield xs[index:index + batch], ys[index:index + batch]


def _block_scale(values, remove_dc):
    if not remove_dc:
        return np.max(np.abs(values))
    reference = values[:, :1]
    difference = np.abs(values - reference)
    return np.max(np.where(np.isfinite(difference), difference, np.maximum(np.abs(values), np.abs(reference))))


def _prepare_blocks(values, scale, remove_dc, window, reference_mean=False):
    scale = scale or 1.
    if remove_dc:
        reference = values[:, :1]
        difference = values - reference
        normalized = np.where(np.isfinite(difference), difference / scale, values / scale - reference / scale)
        mean = (np.add.accumulate(normalized, axis=1)[:, -1:] / normalized.shape[1]
                if reference_mean else normalized.mean(axis=1, keepdims=True))
        normalized -= mean
    else:
        normalized = values / scale
    return normalized * window


def _dominant_welch(segments, size, hop, power, lane, scale, remove_dc, window):
    possible = np.where(np.isfinite(power), power, 0.)
    if _tied_peaks(possible):
        # Main spectra use the native FFT. Markers on mathematically tied peaks
        # follow the established browser reduction and twiddle order.
        reference = np.zeros(len(power))
        for pair in _blocks(segments, size, hop):
            values = _prepare_blocks(pair[lane], scale, remove_dc, window, reference_mean=True)
            real, imag = _reference_fft(values, size)
            energy = real * real + imag * imag
            reference = np.add.accumulate(np.vstack((reference, energy)), axis=0)[-1]
        possible = reference
    index = int(np.argmax(possible))
    return index if possible[index] > 0 else None


def _welch(segments, size, hop, blocks, kind, remove_dc, gain_unit, view=None):
    bins = size // 2 + 1
    phase = np.full(bins, np.nan) if view is None or view == 'phase' else None
    coherence = np.full(bins, np.nan) if view is None or view == 'coherence' else None
    result = dict(blocks=blocks, xDominantBin=None, yDominantBin=None)
    if phase is not None:
        result['phase'] = phase
    if coherence is not None:
        result['coherence'] = coherence
    gain = None if gain_unit is None else np.full(bins, np.nan)
    if gain is not None:
        result['gain'] = gain
    if blocks < 2:
        return result
    with np.errstate(over='ignore', invalid='ignore', divide='ignore'):
        x_scale, y_scale = 0., 0.
        for x, y in _blocks(segments, size, hop):
            x_scale = np.maximum(x_scale, _block_scale(x, remove_dc))
            y_scale = np.maximum(y_scale, _block_scale(y, remove_dc))
        if not x_scale and not y_scale:
            return result
        window = _window(kind, size)
        x_power, y_power, cross_real, cross_imag = (np.zeros(bins) for _ in range(4))
        for x, y in _blocks(segments, size, hop):
            xf = np.fft.rfft(_prepare_blocks(x, x_scale, remove_dc, window), axis=1)
            yf = np.fft.rfft(_prepare_blocks(y, y_scale, remove_dc, window), axis=1)
            x_power += (xf.real ** 2 + xf.imag ** 2).sum(axis=0)
            y_power += (yf.real ** 2 + yf.imag ** 2).sum(axis=0)
            # Compute products separately so identical and inverted inputs
            # cancel to exactly zero imaginary part, as in the browser.
            cross_real += (xf.real * yf.real + xf.imag * yf.imag).sum(axis=0)
            cross_imag += (xf.real * yf.imag - xf.imag * yf.real).sum(axis=0)
        x_peak, y_peak = x_power.max(), y_power.max()
        result['xDominantBin'] = _dominant_welch(segments, size, hop, x_power, 0, x_scale, remove_dc, window)
        result['yDominantBin'] = _dominant_welch(segments, size, hop, y_power, 1, y_scale, remove_dc, window)
        x_present, y_present = x_power > x_peak * POWER_FLOOR, y_power > y_peak * POWER_FLOOR
        present = x_present & y_present
        magnitude = np.hypot(cross_real, cross_imag)
        if coherence is not None:
            coherence[present] = np.minimum(1., (magnitude[present] / np.sqrt(x_power[present]) / np.sqrt(y_power[present])) ** 2)
        if phase is not None:
            phase_valid = present & (magnitude > 0)
            phase[phase_valid] = np.arctan2(cross_imag[phase_valid], cross_real[phase_valid])
        if gain is not None:
            positive = x_present & (magnitude > 0)
            relative = magnitude[positive] / x_power[positive]
            log_ratio = np.log10(relative) + (np.log10(y_scale) - np.log10(x_scale))
            if gain_unit == 'ratio':
                gain[x_present & (magnitude == 0)] = 0
                direct = relative * (y_scale / x_scale)
                ratio = np.where((direct > 0) & np.isfinite(direct), direct, 10 ** log_ratio)
                gain[positive] = np.where(np.isfinite(ratio), ratio, np.nan)
            else:
                gain[positive] = (10 if gain_unit == 'db10' else 20) * log_ratio
    return result


def _pair_spectrum(task, interpolation_cache=None):
    size, overlap, kind, remove_dc, gain = _welch_options(task['options'])
    snapshot = task.get('workspacePair')
    info = {}
    if snapshot is None:
        segments = [(np.asarray(lane['x'], dtype=np.float64), np.asarray(lane['y'], dtype=np.float64)) for lane in task['segments']]
    else:
        segments, samples, recovered = _workspace_segments(snapshot, interpolation_cache)
        info = dict(samples=samples, recovered=recovered, rate=task['rate'])
    while True:
        hop = size - size * overlap // 100
        blocks = sum(1 + (len(x) - size) // hop for x, _ in segments if len(x) >= size)
        if snapshot is None or blocks >= 2 or size <= 2:
            break
        size //= 2
    if snapshot is not None:
        info['fftSize'] = size
    return {**info, **_welch(segments, size, hop, blocks, kind, remove_dc, gain, task.get('view'))}


def _extent(lo, hi):
    if lo > hi:
        return -1., 1.
    pad = max(abs(lo) * .05, 1.) if lo == hi else hi * .04 - lo * .04
    return lo - pad if math.isfinite(lo - pad) else lo, hi + pad if math.isfinite(hi + pad) else hi


def _screen(values, lo, hi, pixels, aspect=1):
    with np.errstate(over='ignore', invalid='ignore', divide='ignore'):
        span = hi - lo
        fraction = (values - lo) / span if math.isfinite(span) else (values / 2 - lo / 2) / (hi / 2 - lo / 2)
        return np.clip(fraction * pixels * aspect, -1e8, 1e8)


def _trajectory_pair(pair, columns, times, budget, viewport, aspect, packed, paired=None):
    if paired is None:
        x, y = columns.get(pair['x']), columns.get(pair['y'])
        valid = () if x is None or y is None else np.flatnonzero(np.isfinite(x) & np.isfinite(y))
        x, y, times = (x[valid], y[valid], times[valid]) if len(valid) else ((), (), ())
        gaps = np.r_[True, np.diff(valid) != 1]
        recovered = None
    else:
        x, y, times, gaps, recovered = np.asarray(paired, dtype=np.float64).reshape(-1, 5).T
    if not len(x):
        empty = np.empty(0) if packed else []
        result = dict(pair=pair, points=empty, samples=empty, limits=[math.inf, -math.inf, math.inf, -math.inf])
        if packed:
            result['stride'] = 5
        return result
    segments = np.cumsum(gaps, dtype=np.int64)
    starts_segment = np.asarray(gaps, dtype=bool)
    starts_segment[0] = True
    has_recovered = recovered is not None
    if has_recovered and not packed:
        raise ValueError("Explicit paired trajectory requires a packed response")
    limits = [float(x.min()), float(x.max()), float(y.min()), float(y.max())]

    if len(x) <= budget:
        if packed:
            fields = (x, y, times, segments, np.arange(len(x)))
            points = np.column_stack((*fields, recovered) if has_recovered else fields).ravel()
            return dict(pair=pair, points=points, samples=points, limits=limits, stride=6 if has_recovered else 5)
        points = [dict(x=a, y=b, time=t, recovered=False, segment=group, seq=i)
                  for i, (a, b, t, group) in enumerate(zip(x.tolist(), y.tolist(), times.tolist(), segments.tolist()))]
        return dict(pair=pair, points=points, samples=points, limits=limits)
    xr = viewport[:2] if viewport and viewport[0] is not None and math.isfinite(viewport[0]) else _extent(*limits[:2])
    yr = viewport[2:] if viewport and viewport[2] is not None and math.isfinite(viewport[2]) else _extent(*limits[2:])
    pixels = max(64, budget / 3)
    sx, sy = _screen(x, *xr, pixels), _screen(y, *yr, pixels, aspect)
    cell_x = np.floor(sx + .5).astype(np.int64)
    cell_y = np.floor(sy + .5).astype(np.int64)
    cells = ((cell_x + 100_000_000) << 28) + (cell_y + 100_000_000)
    visible = (sx >= -3) & (sx <= pixels + 3) & (sy >= -3) & (sy <= pixels * aspect + 3)
    visible_indices = np.flatnonzero(visible)
    _, first_visible = np.unique(cells[visible_indices], return_index=True)
    sample_indices = visible_indices[np.sort(first_visible)]
    starts = np.flatnonzero(starts_segment)
    selected = _simplify_trajectory(sx, sy, starts)
    point_indices, move_indices = _trajectory_edges(selected, cells, starts)
    moves = np.zeros(len(x), dtype=bool)
    moves[move_indices] = True

    if packed:
        def pack(indices):
            fields = (x[indices], y[indices], times[indices], segments[indices], indices)
            if has_recovered:
                fields = (*fields, recovered[indices])
            return np.column_stack((*fields, sx[indices], sy[indices], moves[indices])).ravel()

        return dict(pair=pair, points=pack(point_indices), samples=pack(sample_indices), limits=limits,
                    stride=9 if has_recovered else 8)

    segments = segments.tolist()

    def display_points(indices):
        arrays = (indices, x[indices], y[indices], times[indices], sx[indices], sy[indices], cell_x[indices], cell_y[indices], moves[indices])
        result = []
        for index, a, b, time, px, py, cx, cy, move in zip(*(array.tolist() for array in arrays)):
            display = dict(x=a, y=b, time=time, recovered=False, segment=segments[index], seq=index,
                           sx=px, sy=py, key=f'{cx},{cy}')
            if move:
                display['move'] = True
            result.append(display)
        return result

    return dict(pair=pair, points=display_points(point_indices), samples=display_points(sample_indices), limits=limits)


def _simplify_trajectory(x, y, starts):
    """Apply the browser's half-pixel error rule to bounded 96-point blocks."""
    blocks = []
    for first, end in zip(starts.tolist(), [*starts[1:].tolist(), len(x)]):
        blocks.extend((index, min(index + 95, end - 1)) for index in range(first, end, 96))
    blocks = np.asarray(blocks, dtype=np.intp)
    chosen = np.zeros(len(x), dtype=bool)
    chosen[blocks.flatten()] = True
    for offset in range(0, len(blocks), 512):
        first, last = blocks[offset:offset + 512].T
        while len(first):
            count = last - first - 1
            valid = count > 0
            first, last, count = first[valid], last[valid], count[valid]
            if not len(first):
                break
            # Flatten independent intervals of unequal lengths rather than
            # padding every interval to the longest one on noisy signals.
            ends = count.cumsum()
            offsets = np.r_[0, ends[:-1]]
            row = np.repeat(np.arange(len(first)), count)
            candidates = np.arange(ends[-1]) + (first + 1 - offsets)[row]
            dx, dy = (x[last] - x[first])[row], (y[last] - y[first])[row]
            vx, vy = x[candidates] - x[first[row]], y[candidates] - y[first[row]]
            width = dx * dx + dy * dy
            ratio = np.clip(np.divide(vx * dx + vy * dy, width, out=np.zeros_like(vx), where=width != 0), 0, 1)
            errors = (vx - ratio * dx) ** 2 + (vy - ratio * dy) ** 2
            maximum = np.maximum.reduceat(errors, offsets)
            winners = np.where(errors == maximum[row], candidates, len(x))
            farthest = np.minimum.reduceat(winners, offsets)
            split = maximum > .25
            middle = farthest[split]
            chosen[middle] = True
            first, last = np.r_[first[split], middle], np.r_[middle, last[split]]
    return np.flatnonzero(chosen)


def _trajectory_edges(selected, cells, starts):
    begins = np.isin(selected, starts)
    rest = np.flatnonzero(~begins)
    from_cell, to_cell = cells[selected[rest - 1]], cells[selected[rest]]
    order = np.lexsort((np.maximum(from_cell, to_cell), np.minimum(from_cell, to_cell)))
    small, large = np.minimum(from_cell, to_cell)[order], np.maximum(from_cell, to_cell)[order]
    # Stable ordering puts each undirected pixel edge's first occurrence
    # first. Exactly as in the browser, cap the tracked edge set at 65536.
    distinct = np.r_[True, (small[1:] != small[:-1]) | (large[1:] != large[:-1])] if len(rest) else np.empty(0, bool)
    earliest = order[np.maximum.accumulate(np.where(distinct, np.arange(len(rest)), 0))]
    unique_count = np.count_nonzero(distinct)
    threshold = np.partition(order[distinct], 65535)[65535] if unique_count > 65536 else len(rest)
    repeated = np.empty(len(rest), dtype=bool)
    repeated[order] = (earliest != order) & (earliest <= threshold)
    draw = begins.copy()
    draw[rest] = ~repeated
    moves = begins.copy()
    continuations = rest[~repeated] - 1
    moves[continuations] |= ~draw[continuations]
    moves[-1] |= ~draw[-1]
    return selected[draw | moves], selected[moves]


def _trajectory(task):
    if 'paired' in task:
        return [_trajectory_pair(pair, None, None, task['budget'], task.get('viewport'), task.get('aspect', .6),
                                 True, values) for pair, values in task['paired']]
    times = np.asarray(task['times'], dtype=np.float64)
    columns = {index: np.asarray(values, dtype=np.float64) for index, values in task['columns']}
    return [_trajectory_pair(pair, columns, times, task['budget'], task.get('viewport'), task.get('aspect', .6),
                             task.get('packTrajectory') is True)
            for pair in task['pairs']]


def _histogram(task):
    values = np.asarray(task['values'], dtype=np.float64)
    if task.get('ignored') is not None:
        values = values[np.asarray(task['ignored']) == 0]
    finite = np.isfinite(values)
    invalid = len(values) - int(np.count_nonzero(finite))
    values = values[finite]
    bins = task['bins']
    if bins.get('values') is not None:
        defined = np.asarray(bins['values'], dtype=np.float64)
        count = len(defined)
        if not count:
            return dict(counts=np.zeros(0, dtype=np.uint32), matched=0, missed=len(values), invalid=invalid)
        lookup = np.argsort(defined, kind='stable')
        ordered = defined[lookup]
        right = np.searchsorted(ordered, values)
        upper = np.minimum(right, count - 1)
        if bins.get('match') == 'exact':
            exact = (right < count) & (values == ordered[upper])
            indices = lookup[upper[exact]]
        else:
            lower = np.maximum(right - 1, 0)
            with np.errstate(over='ignore'):
                left_distance, right_distance = values - ordered[lower], ordered[upper] - values
            if bins.get('tieBreak') == 'higher':
                choose_left = left_distance < right_distance
            else:
                choose_left = left_distance <= right_distance
            indices = lookup[np.where(choose_left, lower, upper)]
    else:
        edges = np.asarray(bins['edges'], dtype=np.float64)
        intervals = len(edges) - 1
        low = int(bins.get('underflow', False) and np.isfinite(edges[0]))
        high = int(bins.get('overflow', False) and np.isfinite(edges[-1]))
        count = intervals + low + high
        side = 'right' if bins.get('closure') == 'leftClosed' else 'left'
        indices = np.searchsorted(edges, values, side=side) - 1 + low
        indices = indices[(indices >= 0) & (indices < count)]
    counts = np.bincount(indices, minlength=count).astype(np.uint32)
    return dict(counts=counts, matched=len(indices), missed=len(values) - len(indices), invalid=invalid)


def signal_job(task, interpolation_cache=None):
    if task['kind'] == 'signal-summary':
        return _signal_summary(task['values'])
    """Execute one browser DSP task on NumPy arrays."""
    kind = task.get('kind')
    if kind == 'fft':
        return _fft(task, interpolation_cache)
    if kind == 'pairSpectrum':
        return _pair_spectrum(task, interpolation_cache)
    if kind == 'trajectory':
        return _trajectory(task)
    if kind == 'histogram':
        return _histogram(task)
    raise ValueError(f'Unknown signal job: {kind}')
