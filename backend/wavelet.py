"""Double precision Morlet coefficients on the SerialPlotter V2 sample grid."""

from bisect import bisect_left, bisect_right
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import math
from operator import index
from threading import Lock

import numpy as np
from scipy import fft

from .wavelet_grid import NO_FREQUENCY_BAND, frequency_grid


_SUPPORT = 1.8
_CUTOFF = 1e-12
_CORRECTION = -math.expm1(-36)
_BANK_LIMIT = 96 * 1024**2
_RESULT_LIMIT = 384 * 1024**2


def _weight(ratio):
    return np.exp(-18 * (ratio - 1) ** 2) * -np.expm1(-36 * ratio) / _CORRECTION


def _cutoff_ratio(rising):
    low, high = (0.0, 1.0) if rising else (1.0, 6.0)
    for _ in range(54):
        mid = (low + high) / 2
        if bool(_weight(mid) < _CUTOFF) == rising:
            low = mid
        else:
            high = mid
    return low if rising else high


_FIRST_RATIO = _cutoff_ratio(True)
_LAST_RATIO = _cutoff_ratio(False)


def _fft_size(count):
    return 1 << (max(1, math.ceil(count)) - 1).bit_length()


def _runs(finite, cuts):
    boundaries = np.flatnonzero(np.diff(finite, prepend=False, append=False)).reshape(-1, 2)
    for start, stop in boundaries[boundaries[:, 1] - boundaries[:, 0] >= 2]:
        start, stop = int(start), int(stop)
        left, right = bisect_right(cuts, start), bisect_left(cuts, stop)
        for boundary in (*cuts[left:right], stop):
            if boundary - start >= 2:
                yield start, boundary
            start = boundary


def _filters(size, folded, rate, frequencies):
    """Describe each positive-band support and align its first bin to the fold."""
    for freq in frequencies:
        center = freq * size / rate
        first = max(1, math.floor(center * _FIRST_RATIO) - 1)
        last = min(size // 2, math.ceil(center * _LAST_RATIO) + 1)
        while first <= last and _weight(first / center) < _CUTOFF:
            first += 1
        while last >= first and _weight(last / center) < _CUTOFF:
            last -= 1
        aligned = first // folded * folded
        count = ((last - aligned) // folded + 1) * folded if last >= first else 0
        yield int(aligned), int(count), int(first), int(last), center


def _packed_weights(size, bands):
    gains = np.zeros(sum(band[1] for band in bands), dtype=np.float64)
    layout = np.empty((len(bands), 3), dtype=np.int32)
    begin = 0
    for row, (aligned, count, first, last, center) in enumerate(bands):
        end = begin + count
        layout[row] = aligned, begin, end
        if count:
            weights = gains[begin + first - aligned:begin + last - aligned + 1]
            weights[:] = _weight(np.arange(first, last + 1) / center) * 2
            if last == size // 2:
                weights[-1] *= 0.5
        begin = end
    return gains, layout


def _fold_cpu(spectrum, weights, layout, coefficients):
    folded = coefficients.shape[1]
    for out, (origin, begin, end) in zip(coefficients, layout):
        gain = weights[begin:end].reshape(-1, folded)
        inputs = spectrum[origin:origin + end - begin].reshape(-1, folded)
        np.einsum("ij,ij->j", gain, inputs.real, out=out.real)
        np.einsum("ij,ij->j", gain, inputs.imag, out=out.imag)


_CUDA_FOLD = r"""
extern "C" __global__ void fold(const double* spectrum, const double* weights,
                               const int* layout, double* output, const int folded,
                               const int count) {
    int cell = blockIdx.x * blockDim.x + threadIdx.x;
    if (cell >= count) return;
    int row = cell / folded, residue = cell % folded;
    int sample = layout[3 * row] + residue;
    int begin = layout[3 * row + 1] + residue, end = layout[3 * row + 2];
    double real = 0, imag = 0;
    for (int i = begin; i < end; i += folded, sample += folded) {
        double gain = weights[i];
        real += spectrum[2 * sample] * gain;
        imag += spectrum[2 * sample + 1] * gain;
    }
    output[2 * cell] = real;
    output[2 * cell + 1] = imag;
}
"""


class MorletTransform:
    """Evaluate a visible window plus optional context and hard sample cuts.

    The returned matrices are flat, row-major, and have one row per frequency.
    Unavailable coefficients have NaN magnitude and phase. A nonzero reference
    mark indicates that the coefficient used edge extension.
    """

    def __init__(self, engine="cpu", workers=1):
        if engine not in ("cpu", "cuda") or index(workers) < 1:
            raise ValueError("Invalid Morlet engine or FFT worker count")
        self.engine = "cpu"
        self.fallback_reason = None
        self.workers = index(workers)
        self._banks = OrderedDict()
        self._bank_bytes = 0
        self._lock = Lock()
        self._fold_threads = ThreadPoolExecutor(self.workers - 1) if self.workers > 1 else None
        if engine == "cuda":
            try:
                import cupy as cp

                if cp.cuda.runtime.getDeviceCount() < 1:
                    raise RuntimeError("CUDA device unavailable")
                cp.asnumpy(cp.fft.rfft(cp.zeros(16, dtype=cp.float64)))
                self._cupy = cp
                self._cuda_fold = cp.RawKernel(_CUDA_FOLD, "fold")
                self.engine = "cuda"
            except Exception as error:
                self.fallback_reason = str(error)

    def calculate(self, values, rate, *, visible_start=0, visible_length=None, cuts=(),
                  edge_extension="mirror", remove_dc=False, frequency_scale="log", frequency_rows=0,
                  frequency_band=NO_FREQUENCY_BAND, include_phase=True, first=0, last=None,
                  time_stride=0, minimum_hop=1, column_limit=768):
        values = np.asarray(values, dtype=np.float64)
        rate = float(rate)
        visible_start = index(visible_start)
        visible_length = len(values) - visible_start if visible_length is None else index(visible_length)
        frequency_rows = index(frequency_rows)
        time_stride = index(time_stride)
        if (values.ndim != 1 or rate <= 0 or not math.isfinite(rate)
                or visible_start < 0 or visible_length < 0 or visible_start + visible_length > values.size
                or edge_extension not in ("mirror", "zero", "hold") or frequency_scale not in ("linear", "log")
                or frequency_rows < 0 or frequency_rows == 1
                or time_stride < 0 or time_stride & (time_stride - 1)):
            raise ValueError("Invalid wavelet window")

        frequencies, effective_band = frequency_grid(
            visible_length, rate, _SUPPORT, frequency_scale, frequency_rows, frequency_band)
        first = max(0, min(visible_length - 1, math.floor(first)))
        last = visible_length - 1 if last is None else max(first, min(visible_length - 1, math.ceil(last)))
        largest_stride = 1 << max(0, (visible_length - 1).bit_length() - 1)
        hop = (min(time_stride, largest_stride) if time_stride else
               _fft_size(max(minimum_hop, (last - first + 1) / max(32, min(1024, column_limit)))))
        first = first // hop * hop
        columns = (last - first) // hop + 1 if visible_length else 0
        full_columns = (visible_length + hop - 1) // hop
        shape = (len(frequencies), columns)
        if shape[0] * columns * (17 if include_phase else 9) > _RESULT_LIMIT:
            raise ValueError("小波系数网格超过 384 MiB，请缩小时间范围或降低分辨率")
        magnitude = np.full(shape, np.nan)
        phase = np.full(shape, np.nan) if include_phase else np.empty(0)
        reference = np.zeros(shape, dtype=np.uint8)
        runs = []
        peak = 0.0
        if frequencies.size:
            finite = np.isfinite(values)
            cuts = sorted(set(index(cut) for cut in cuts))
            dc = None
            if remove_dc:
                visible = slice(visible_start, visible_start + visible_length)
                observed = values[visible][finite[visible]]
                if observed.size:
                    anchor = observed[0]
                    dc = anchor, np.mean(observed - anchor)
            radius = np.ceil(_SUPPORT * rate / frequencies).astype(np.int64)[:, None]
            samples = visible_start + first + np.arange(columns) * hop
            for start, end in _runs(finite, cuts):
                begin = int(np.searchsorted(samples, start))
                stop = int(np.searchsorted(samples, end))
                if begin == stop:
                    continue
                runs.append({"start": max(0, start - visible_start), "end": min(visible_length, end - visible_start),
                             "from": begin, "until": stop})
                left = min(end - start - 1, max(0, int(radius[0, 0]) - (samples[begin] - start)))
                right = min(end - start - 1, max(0, int(radius[0, 0]) - (end - 1 - samples[stop - 1])))
                centers = samples[None, begin:stop]
                valid = (centers - radius >= start - left) & (centers + radius < end + right)
                if not valid.any():
                    continue
                offset = (start - visible_start - left) % hop + left
                tail = offset + end - start
                size = _fft_size(max(hop, 2 * (tail + right)))
                if size > 2**24:
                    raise ValueError("Invalid FFT length")
                padded = np.zeros(tail + right)
                padded[offset:tail] = values[start:end] if dc is None else values[start:end] - dc[0] - dc[1]
                if edge_extension == "mirror":
                    padded[offset - left:offset] = padded[offset + 1:offset + left + 1][::-1]
                    padded[tail:tail + right] = padded[tail - right - 1:tail - 1][::-1]
                elif edge_extension == "hold":
                    padded[offset - left:offset] = padded[offset]
                    padded[tail:tail + right] = padded[tail - 1]
                base = (offset + samples[begin] - start) // hop
                coefficients = self._coefficients(padded, size, hop, rate, frequencies, base, stop - begin)
                amp = np.abs(coefficients)
                usable = valid & np.isfinite(amp)
                magnitude[:, begin:stop] = np.where(usable, amp, np.nan)
                if include_phase:
                    phase[:, begin:stop] = np.where(usable & (amp > 0), np.angle(coefficients), np.nan)
                reference[:, begin:stop] = usable & ((centers - radius < start) | (centers + radius >= end))
                peak = max(peak, float(np.max(amp, where=usable, initial=0)))
        return {"first": first, "columns": columns, "fullColumns": full_columns, "hop": hop, "frequencies": frequencies,
                "magnitude": magnitude.ravel(), "phase": phase.ravel(), "reference": reference.ravel(),
                "runs": runs, "peak": peak,
                **({"frequencyBand": effective_band} if frequency_band is not NO_FREQUENCY_BAND else {})}

    def _bank(self, size, folded, rate, frequencies, xp):
        key = (xp, size, folded, rate, frequencies.tobytes())
        with self._lock:
            if key in self._banks:
                self._banks.move_to_end(key)
                return self._banks[key][0]

            bands = list(_filters(size, folded, rate, frequencies))
            groups = []
            begin = batch_bytes = 0
            for row, band in enumerate(bands):
                band_bytes = 8 * band[1] + 12
                if batch_bytes + band_bytes > _BANK_LIMIT and row > begin:
                    groups.append((begin, row))
                    begin, batch_bytes = row, 0
                batch_bytes += band_bytes
            groups.append((begin, len(bands)))

            def packed(start, end):
                items = _packed_weights(size, bands[start:end])
                return items if xp is np else tuple(xp.asarray(item, blocking=True) for item in items)

            # Oversized banks are streamed in bounded row batches and skipped by the cache.
            if len(groups) > 1 or batch_bytes > _BANK_LIMIT:
                return (packed(start, end) for start, end in groups)

            bank = (packed(0, len(bands)),)
            while self._banks and (len(self._banks) >= 3 or self._bank_bytes + batch_bytes > _BANK_LIMIT):
                _, (_, old_bytes) = self._banks.popitem(last=False)
                self._bank_bytes -= old_bytes
            self._banks[key] = bank, batch_bytes
            self._bank_bytes += batch_bytes
            return bank

    def _coefficients(self, padded, size, hop, rate, frequencies, base, columns):
        if self.engine == "cuda":
            try:
                return self._evaluate_fft(padded, size, hop, rate, frequencies, base, columns, self._cupy)
            except Exception as error:
                self.fallback_reason = str(error)
                self.engine = "cpu"
                with self._lock:
                    self._banks.clear()
                    self._bank_bytes = 0
        return self._evaluate_fft(padded, size, hop, rate, frequencies, base, columns, np)

    def _evaluate_fft(self, padded, size, hop, rate, frequencies, base, columns, xp):
        folded = size // hop
        if xp is np:
            # NumPy's forward plan is faster for the large power-of-two window.
            # SciPy parallelizes the batch of smaller inverse transforms below.
            spectrum = np.fft.rfft(padded, n=size)
        else:
            spectrum = xp.fft.rfft(xp.asarray(padded), n=size)
        # One guard block supplies the Nyquist bin (and zero-valued alignment bins).
        aligned = xp.zeros((size // 2 // folded + 1) * folded, dtype=xp.complex128)
        aligned[:spectrum.size] = spectrum
        coefficients = xp.empty((len(frequencies), folded), dtype=xp.complex128)
        row = 0
        for weights, layout in self._bank(size, folded, rate, frequencies, xp):
            group = coefficients[row:row + len(layout)]
            if xp is np:
                self._fold_on_cpu(aligned, weights, layout, group)
            else:
                threads = 128
                self._cuda_fold(((group.size + threads - 1) // threads,), (threads,),
                                (aligned, weights, layout, group, np.int32(folded), np.int32(group.size)))
            row += len(group)
        if xp is np:
            inverse = fft.ifft(coefficients, axis=1, workers=self.workers, overwrite_x=True)
        else:
            inverse = xp.fft.ifft(coefficients, axis=1)
        result = inverse[:, base:base + columns] / hop
        return result if xp is np else xp.asnumpy(result)

    def _fold_on_cpu(self, spectrum, weights, layout, coefficients):
        if self._fold_threads is None or len(weights) < 262144 or len(layout) < 2:
            _fold_cpu(spectrum, weights, layout, coefficients)
            return
        # Each row's work is proportional to its number of stored gains.
        split = np.searchsorted(layout[:, 2], np.arange(1, self.workers) * (len(weights) / self.workers))
        bounds = np.unique([0, *split, len(layout)])
        pending = [self._fold_threads.submit(_fold_cpu, spectrum, weights, layout[begin:end], coefficients[begin:end])
                   for begin, end in zip(bounds[1:], bounds[2:])]
        _fold_cpu(spectrum, weights, layout[:bounds[1]], coefficients[:bounds[1]])
        for job in pending:
            job.result()
