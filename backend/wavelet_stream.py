"""Compute bounded CWT tiles and retain stable coefficients for one V3 session."""

from collections import OrderedDict
from hashlib import blake2b
import math
from threading import Lock

import numpy as np

from .job_wire import BODY_LIMIT, encode_job
from .wavelet import MorletTransform
from .wavelet_grid import NO_FREQUENCY_BAND, frequency_grid
from .wavelet_jobs import _FAMILIES, _MAX_POINTS, _crossing, _time_grid, wavelet_job


WAVELET_HISTORY_BATCH_SIZE = 16
_CACHE_BYTES = 64 * 1024**2
_SHORT_MORLET_POINTS = 1024


class WaveletHistory:
    def __init__(self):
        self._cache = OrderedDict()
        self._bytes = self._peak_bytes = 0
        self._cache_hits = self._computed_tiles = self._unstable_tiles = 0
        self._lock = Lock()
        self._version = 0
        self._transforms = {}

    def clear(self):
        with self._lock:
            self._version += 1
            self._cache.clear()
            self._bytes = 0

    def diagnostics(self):
        with self._lock:
            return {"cacheHits": self._cache_hits, "computedTiles": self._computed_tiles,
                    "unstableTiles": self._unstable_tiles, "retainedTiles": len(self._cache),
                    "cacheBytes": self._bytes, "peakCacheBytes": self._peak_bytes}

    def run(self, blocks, read_pcm, engine):
        """Return ordered tile results. The caller serializes runs on the analysis executor."""
        if not isinstance(blocks, list) or not 1 <= len(blocks) <= WAVELET_HISTORY_BATCH_SIZE or engine not in ("cpu", "cuda"):
            raise ValueError("小波历史块批次无效")
        with self._lock:
            version = self._version
        results, result_bytes = [], 0
        for block in blocks:
            tile, stable, task = self._prepare(block, read_pcm)
            key = (engine, blake2b(encode_job(task), digest_size=32).digest()) if stable else None
            with self._lock:
                cached = self._cache.get(key) if version == self._version else None
                if cached:
                    self._cache.move_to_end(key)
                    self._cache_hits += 1
                else:
                    self._computed_tiles += 1
                    self._unstable_tiles += not stable
            if cached:
                result, size = cached
            else:
                self._check_budget(task, BODY_LIMIT - result_bytes)
                result = self._calculate(task, engine)
                size = sum(value.nbytes for value in result.values() if isinstance(value, np.ndarray))
                size += len(result["runs"]) * 128 + 512
                if stable and size <= _CACHE_BYTES:
                    with self._lock:
                        if version == self._version:
                            if key in self._cache:
                                self._bytes -= self._cache.pop(key)[1]
                            while self._bytes + size > _CACHE_BYTES:
                                self._bytes -= self._cache.popitem(last=False)[1][1]
                            self._cache[key] = result, size
                            self._bytes += size
                            self._peak_bytes = max(self._peak_bytes, self._bytes)
            result_bytes += size
            if result_bytes > BODY_LIMIT:
                raise ValueError("小波历史块结果超过传输上限")
            results.append({"tile": tile, "result": result})
        return results

    @staticmethod
    def _prepare(block, read_pcm):
        if not isinstance(block, dict) or not isinstance(block.get("task"), dict):
            raise ValueError("小波历史块无效")
        tile, stable = block.get("tile"), block.get("stable", False)
        if not isinstance(tile, str) or not 1 <= len(tile) <= 512 or type(stable) is not bool:
            raise ValueError("小波历史块标识无效")
        task = dict(block["task"])
        length = task.get("visibleLength", 0)
        if type(length) is not int or not 16 <= length <= _MAX_POINTS or task.get("visibleStart", 0) != 0:
            raise ValueError("小波历史块窗口无效")
        if block.get("pcmRead") is not None:
            if read_pcm is None or "values" in task:
                raise ValueError("小波历史块样点引用无效")
            pcm = read_pcm(block["pcmRead"])
            task["values"], task["cuts"] = pcm["values"], pcm.get("cuts", [])
        samples = np.asarray(task.get("values"), dtype=np.float64)
        if samples.ndim != 1 or samples.size != length:
            raise ValueError("小波历史块样点超出计算窗口或缺少样点")
        if "dcOffset" in task:
            offset = task["dcOffset"]
            if type(offset) not in (int, float) or not math.isfinite(offset):
                raise ValueError("小波直流基准无效")
            if offset:
                samples = samples - offset
            task["removeDc"] = False
        task["values"] = samples
        return tile, stable, task

    @staticmethod
    def _check_budget(task, remaining):
        length, rate, basis = task["visibleLength"], task.get("rate"), task.get("basis")
        scale, rows = task.get("frequencyScale", "log"), task.get("frequencyRows", 0)
        if (basis not in _FAMILIES or type(rate) not in (int, float) or not 0 < rate < math.inf
                or scale not in ("linear", "log") or type(rows) is not int or rows < 0 or rows == 1):
            raise ValueError("小波历史块分析参数无效")
        frequencies, _ = frequency_grid(length, rate, _FAMILIES[basis].support, scale, rows,
                                        task.get("frequencyBand", NO_FREQUENCY_BAND))
        _, _, columns, _, positions = _time_grid(task, length)
        size = len(frequencies) * (columns * (17 if _FAMILIES[basis].analytic else 10) + 8)
        if size + (positions.nbytes if positions is not None else 0) > remaining:
            raise ValueError("小波历史块结果超过传输上限")

    def _calculate(self, task, engine):
        stride = task.get("timeStride", 0)
        if (task["basis"] != "morlet" or task.get("timeColumns") or task.get("waveletRows")
                or type(stride) is not int or stride < 0 or stride & (stride - 1)):
            return wavelet_job(task, engine=engine)

        # For these sizes, transfers and kernel launch time outweigh CUDA's FFT gain.
        selected_engine = "cpu" if task["visibleLength"] <= _SHORT_MORLET_POINTS else engine
        transform = self._transforms.get(selected_engine)
        if transform is None:
            transform = self._transforms[selected_engine] = MorletTransform(engine=selected_engine)
        scale = task.get("frequencyScale", "log")
        result = transform.calculate(task["values"], task["rate"], visible_length=task["visibleLength"],
                                     cuts=task.get("cuts", ()), edge_extension=task.get("edgeExtension", "mirror"),
                                     remove_dc=task.get("removeDc", False), frequency_scale=scale,
                                     frequency_rows=task.get("frequencyRows", 0), time_stride=stride,
                                     frequency_band=task.get("frequencyBand", NO_FREQUENCY_BAND),
                                     first=task.get("first", 0), last=task.get("last"),
                                     minimum_hop=task.get("minimumHop", 1), column_limit=task.get("columnLimit", 768))
        magnitude = result["magnitude"]
        return {**result, "positions": None, "rowStart": 0, "fullRows": len(result["frequencies"]),
                "frequencyScale": scale, "highBandStart": task["rate"] / 2 / _crossing("morlet", .1, False, 4, 30),
                "sign": None, "minMagnitude": float(np.min(magnitude, where=np.isfinite(magnitude), initial=math.inf)),
                "blockWidth": 0, "blockMin": None, "blockMax": None, "computeEngine": transform.engine}
