"""Incremental idle and size framing for Raw_Data streams."""

from math import isfinite
from typing import NamedTuple


class RawFrameCuts(NamedTuple):
    """Describe the idle boundary before a packet and the size cuts within it.

    Cut offsets are exclusive. A gap only flushes a frame when bytes are pending.
    """

    flush_before: bool
    cut_offsets: list[int]
    pending_length: int
    gap_before: bool


class RawStreamFramer:
    """Track boundaries from packet lengths and monotonic arrivals in milliseconds."""

    def __init__(self, max_frame_bytes: int, idle_timeout_ms: float):
        if type(max_frame_bytes) is not int or max_frame_bytes < 1:
            raise ValueError("Raw frame byte limit must be a positive integer")
        if not isfinite(idle_timeout_ms) or idle_timeout_ms < 0:
            raise ValueError("Raw frame idle timeout must be finite and nonnegative")
        self._max_frame_bytes = max_frame_bytes
        self._idle_timeout_ms = idle_timeout_ms
        self.reset()

    @property
    def pending_length(self) -> int:
        return self._pending_length

    @property
    def segmented(self) -> bool:
        """The current idle group already emitted a frame at the size limit."""
        return self._segmented

    @property
    def idle_deadline_ms(self) -> float | None:
        """The time at which a pending frame becomes eligible for an idle flush."""
        if self._pending_length:
            return self._deadline_ms
        return None

    def append(self, length: int, arrival_ms: float) -> RawFrameCuts:
        if type(length) is not int or length < 0:
            raise ValueError("Raw packet length must be a nonnegative integer")
        if not length:
            return RawFrameCuts(False, [], self._pending_length, False)
        if not isfinite(arrival_ms):
            raise ValueError("Raw packet arrival must be finite")

        # A packet ending at the size limit leaves no tail, but its next
        # packet still needs the deadline to decide whether it continues the group.
        gap_before = self._deadline_ms is not None and arrival_ms >= self._deadline_ms
        flush_before = gap_before and self._pending_length > 0
        if gap_before:
            self.reset()
        first_cut = self._max_frame_bytes - self._pending_length
        cut_offsets = list(range(first_cut, length + 1, self._max_frame_bytes))
        self._pending_length = (self._pending_length + length) % self._max_frame_bytes
        self._segmented = self._segmented or bool(cut_offsets)
        if self._idle_timeout_ms:
            self._deadline_ms = arrival_ms + self._idle_timeout_ms
        return RawFrameCuts(flush_before, cut_offsets, self._pending_length, gap_before)

    def flush_idle(self, now_ms: float) -> int:
        """Finish a pending frame when the deadline is reached."""
        deadline = self.idle_deadline_ms
        return self.flush() if deadline is not None and now_ms >= deadline else 0

    def flush(self) -> int:
        """Finish the current group and return the byte length of its tail."""
        length = self._pending_length
        self.reset()
        return length

    def reset(self) -> None:
        self._pending_length = 0
        self._deadline_ms: float | None = None
        self._segmented = False
