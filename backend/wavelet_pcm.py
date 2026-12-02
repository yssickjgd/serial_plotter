"""Index immutable PCM packets for analysis without a browser round trip."""

from bisect import bisect_left, bisect_right
from dataclasses import dataclass, field
from struct import unpack_from


@dataclass(frozen=True, slots=True)
class _Span:
    first: int
    end: int
    cursor: int
    channels: int
    discontinuity: bool
    values_offset: int = 0
    dtype: str = "<f4"


@dataclass(slots=True)
class _Track:
    epoch: int
    spans: list[_Span] = field(default_factory=list)
    array_revision: int | None = None


@dataclass(frozen=True, slots=True)
class _PcmSnapshot:
    first: int
    end: int
    channel: int
    packets: tuple
    clip_first: int
    clip_end: int
    include_initial_cut: bool = False

    def read(self):
        import numpy as np

        series = np.full(self.end - self.first, np.nan, dtype=np.float64)
        cuts = []
        for span, packet in self.packets:
            offset = 4 + unpack_from("<I", packet)[0]
            values = np.frombuffer(packet, dtype=span.dtype, offset=offset + span.values_offset,
                                   count=(span.end - span.first) * span.channels).reshape(-1, span.channels)
            left, right = max(self.clip_first, span.first), min(self.clip_end, span.end)
            series[left - self.first:right - self.first] = values[left - span.first:right - span.first, self.channel]
            if span.discontinuity and (self.first < span.first < self.end or
                                       self.include_initial_cut and span.first == self.first):
                cuts.append(span.first - self.first)
        return {"values": series, "cuts": cuts}


class WaveletPcmIndex:
    def __init__(self):
        self._tracks = {}

    def discard(self, stream):
        self._tracks.pop(stream, None)

    def clear(self):
        self._tracks.clear()

    def append(self, header, count, retained_floor):
        stream, first, cursor = header["stream"], header["first"], header["cursor"]
        track = self._tracks.get(stream)
        if track is None or track.spans and first < track.spans[-1].end:
            track = self._tracks[stream] = _Track(cursor)
        self._prune(track, retained_floor)
        header["pcmEpoch"] = track.epoch
        track.spans.append(_Span(first, first + count, cursor, header["channels"], bool(header.get("discontinuity"))))

    @staticmethod
    def _prune(track, retained_floor):
        floor = bisect_left(track.spans, retained_floor, key=lambda span: span.cursor)
        if floor >= 128:
            del track.spans[:floor]

    def append_array(self, header, payload_size, channels, retained_floor):
        array, stream, cursor = header["array"], header["stream"], header["cursor"]
        size = payload_size - array["valuesStart"]
        if channels < 1 or size <= 0 or size % (channels * 8):
            return
        track = self._tracks.get(stream)
        revision = array["revision"]
        if track is None or track.array_revision != revision:
            track = self._tracks[stream] = _Track(cursor, array_revision=revision)
        first = track.spans[-1].end if track.spans else 0
        count = size // (channels * 8)
        self._prune(track, retained_floor)
        array["waveletInput"] = {"stream": stream, "epoch": track.epoch, "first": first}
        track.spans.append(_Span(first, first + count, cursor, channels, False, array["valuesStart"], "<f8"))

    def snapshot(self, journal, reference, *, partial=False):
        if not isinstance(reference, dict):
            raise ValueError("小波 PCM 输入引用无效")
        stream, epoch, channel, first, end = (reference.get(key) for key in ("stream", "epoch", "channel", "first", "end"))
        if (not isinstance(stream, str) or not all(type(value) is int for value in (epoch, channel, first, end)) or
                channel < 0 or not 0 < end - first <= 2_500_000):
            raise ValueError("小波 PCM 输入引用无效")
        clip_first, clip_end = reference.get("clipFirst", first), reference.get("clipEnd", end)
        if not all(type(value) is int for value in (clip_first, clip_end)) or not first <= clip_first < clip_end <= end:
            raise ValueError("小波 PCM 输入裁切无效")
        track = self._tracks.get(stream)
        if track is None or track.epoch != epoch:
            return None
        floor, _ = journal.bounds(stream)
        start = bisect_left(track.spans, floor, key=lambda span: span.cursor)
        if start == len(track.spans):
            return None
        if partial:
            clip_first = max(clip_first, track.spans[start].first)
            clip_end = min(clip_end, track.spans[-1].end)
        if clip_first >= clip_end or clip_first < track.spans[start].first or clip_end > track.spans[-1].end:
            return None
        start = bisect_right(track.spans, clip_first, lo=start, key=lambda span: span.end)
        stop = bisect_left(track.spans, clip_end, lo=start, key=lambda span: span.first)
        packets = []
        for span in track.spans[start:stop]:
            event = journal.event_at(stream, span.cursor)
            if event is not None and channel < span.channels:
                packets.append((span, event.packet))
        return _PcmSnapshot(first, end, channel, tuple(packets), clip_first, clip_end, partial) if packets else None
