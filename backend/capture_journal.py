"""Session capture retention for transport callbacks on the backend event loop."""

from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass
from heapq import heappop, heappush


@dataclass(frozen=True, slots=True)
class CaptureEvent:
    source: str
    event_id: int
    order: int
    packet: bytes
    frames: int = 0


@dataclass(frozen=True, slots=True)
class CaptureBatch:
    events: tuple[CaptureEvent, ...]
    floor: int
    head: int
    gap: bool
    next_after: int


@dataclass(frozen=True, slots=True)
class MergedCaptureBatch:
    events: tuple[CaptureEvent, ...]
    floors: dict[str, int]
    heads: dict[str, int]
    gaps: frozenset[str]
    next_after: dict[str, int]
    pending: dict[str, int]


@dataclass(slots=True)
class _StreamCursor:
    floor: int = 1
    head: int = 0
    frames: int = 0
    evicted_events: int = 0
    evicted_frames: int = 0
    oversized_events: int = 0
    oversized_frames: int = 0


class CaptureJournal:
    """Keep a contiguous retained suffix per stream under a shared budget.

    A stream's cursor starts at zero. Each appended packet advances its cursor,
    even when the packet is too large to retain. The floor is the first retained
    event ID, or one past the head when eviction removes the entire suffix.
    """

    def __init__(self, max_bytes: int = 64 * 1024 * 1024, max_events: int = 65_536):
        if max_bytes <= 0 or max_events <= 0:
            raise ValueError("Capture journal budgets must be positive")
        self._max_bytes = max_bytes
        self._max_events = max_events
        self._max_frames = None
        self._used_bytes = 0
        self._order = 0
        self._events: OrderedDict[tuple[str, int], CaptureEvent] = OrderedDict()
        self._streams: dict[str, _StreamCursor] = {}

    def next_id(self, source: str) -> int:
        """Get the ID to encode in a packet immediately before appending it."""
        position = self._streams.get(source)
        return position.head + 1 if position is not None else 1

    def event_at(self, source: str, event_id: int) -> CaptureEvent | None:
        """Read one retained event without changing either stream cursor."""
        return self._events.get((source, event_id))

    def bounds(self, source: str) -> tuple[int, int]:
        """Return the first retained cursor and latest appended cursor."""
        position = self._streams.get(source)
        return (position.floor, position.head) if position is not None else (1, 0)

    def append(self, source: str, packet: bytes, *, frames: int = 0) -> int:
        packet = bytes(packet)
        position = self._streams.get(source)
        if position is None:
            position = self._streams[source] = _StreamCursor()
        event_id = position.head + 1
        self._order += 1
        if len(packet) > self._max_bytes:
            while position.floor <= position.head:
                self._evict(self._events.pop((source, position.floor)), position)
            position.oversized_events += 1
            position.oversized_frames += frames
            position.floor = event_id + 1
        else:
            while (self._used_bytes + len(packet) > self._max_bytes or len(self._events) >= self._max_events):
                self._evict_first()
            self._events[source, event_id] = CaptureEvent(source, event_id, self._order, packet, frames)
            self._used_bytes += len(packet)
            position.frames += frames
        position.head = event_id
        self._trim_stream(source, position)
        return event_id

    def configure(self, *, max_bytes: int, max_events: int, max_frames: int) -> None:
        if min(max_bytes, max_events, max_frames) < 1:
            raise ValueError("Capture journal budgets must be positive")
        self._max_bytes, self._max_events, self._max_frames = max_bytes, max_events, max_frames
        while self._used_bytes > max_bytes or len(self._events) > max_events:
            self._evict_first()
        for source, position in self._streams.items():
            self._trim_stream(source, position)

    def clear(self) -> None:
        """Drop the archive while preserving each live stream's sequence."""
        self._events.clear()
        self._used_bytes = 0
        for position in self._streams.values():
            position.floor = position.head + 1
            position.frames = 0

    def _evict(self, event, position):
        self._used_bytes -= len(event.packet)
        position.frames -= event.frames
        position.floor = event.event_id + 1
        position.evicted_events += 1
        position.evicted_frames += event.frames

    def diagnostics(self):
        return {
            "retainedBytes": self._used_bytes,
            "retainedEvents": len(self._events),
            "streams": {
                source: {
                    "floor": position.floor, "head": position.head, "retainedFrames": position.frames,
                    "evictedEvents": position.evicted_events, "evictedFrames": position.evicted_frames,
                    "oversizedEvents": position.oversized_events, "oversizedFrames": position.oversized_frames,
                }
                for source, position in self._streams.items()
            },
        }

    def _evict_first(self):
        (source, _), event = self._events.popitem(last=False)
        self._evict(event, self._streams[source])

    def _trim_stream(self, source, position):
        if self._max_frames is None:
            return
        # Keep a packet indivisible. Its trailing samples may still be needed
        # even when the packet carries more samples than the configured window.
        while position.frames > self._max_frames and position.floor < position.head:
            key = source, position.floor
            event = self._events[key]
            if event.frames and position.frames - event.frames < self._max_frames:
                break
            self._evict(self._events.pop(key), position)

    def clear_source(self, source: str) -> None:
        """Retire a stream token and reclaim its packets and cursor state."""
        position = self._streams.pop(source, None)
        if position is not None:
            self._discard_events(source, position)

    def _discard_events(self, source: str, position: _StreamCursor) -> None:
        for event_id in range(position.floor, position.head + 1):
            self._used_bytes -= len(self._events.pop((source, event_id)).packet)
        position.frames = 0

    def read(self, source: str, after: int, *, max_events: int = 256,
             max_bytes: int = 2 * 1024 * 1024) -> CaptureBatch:
        batch = self.read_merged({source: after}, max_events=max_events, max_bytes=max_bytes)
        return CaptureBatch(batch.events, batch.floors[source], batch.heads[source],
                            source in batch.gaps, batch.next_after[source])

    def read_merged(self, cursors: Mapping[str, int], *, max_events: int = 256,
                    max_bytes: int = 2 * 1024 * 1024) -> MergedCaptureBatch:
        """Read after each supplied cursor, preserving append order across streams.

        A gap advances the effective cursor to just before the retained floor.
        A first event larger than the read budget is returned alone so a reader
        can always advance. Reads do not consume retained packets.
        """
        if max_events <= 0 or max_bytes <= 0:
            raise ValueError("Capture batch budgets must be positive")
        floors, heads, next_after = {}, {}, {}
        gaps = set()
        candidates = []
        for source, after in cursors.items():
            position = self._streams.get(source)
            floor, head = (position.floor, position.head) if position is not None else (1, 0)
            floors[source], heads[source] = floor, head
            if after < floor - 1:
                gaps.add(source)
            next_after[source] = after = max(after, floor - 1)
            if after < head:
                event = self._events[source, after + 1]
                heappush(candidates, (event.order, event))

        events = []
        size = 0
        while candidates and len(events) < max_events:
            _, event = heappop(candidates)
            size += len(event.packet)
            if events and size > max_bytes:
                break
            events.append(event)
            source, event_id = event.source, event.event_id
            next_after[source] = event_id
            if event_id < heads[source]:
                following = self._events[source, event_id + 1]
                heappush(candidates, (following.order, following))

        pending = {source: max(0, head - next_after[source]) for source, head in heads.items()}
        return MergedCaptureBatch(tuple(events), floors, heads, frozenset(gaps), next_after, pending)
