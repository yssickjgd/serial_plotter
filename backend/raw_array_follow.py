"""Native live RawFrameParser boundaries for an applied Data_Array format."""

import math

import numpy as np


IDLE, LIMIT, UNMATCHED, ARRAY, _, STREAM = range(6)


class ArrayRawFollow:
    """Retain only the unmatched suffix and tag cuts using rawFollowEndReasons."""

    def __init__(self, format):
        self.open(format)

    def open(self, format, state=None):
        array = format["arrayFraming"]
        self.header, self.footer = bytes(array["header"]), bytes(array["footer"])
        self.footer_offset, self.frame_length = array["footerOffset"], array["frameLength"]
        self.limit = format.get("maxFrameBytes", 1024)
        self.gap_ms = float(format.get("idleGapSeconds", .001)) * 1000
        if (format.get("boundary", "idle") != "idle" or format.get("protocolFraming") is not None or
                type(self.limit) is not int or self.limit < 1 or type(self.frame_length) is not int or
                self.frame_length < 1 or type(self.footer_offset) is not int or
                not len(self.header) <= self.footer_offset <= self.frame_length - len(self.footer) or
                not math.isfinite(self.gap_ms) or self.gap_ms < 0):
            raise ValueError("数组断帧规则无效")
        self.format = format
        state = state or {}
        self.pending = bytearray(state.get("bytes", b""))
        self.next_byte, self.scan = state.get("nextByte", 0), state.get("arrayScan", 0)
        self.deadline = state.get("deadline", math.nan)
        if self.deadline is None:
            self.deadline = math.nan
        self.opened = True

    def _cuts(self, output, start, end, reason=None):
        # Preserve the reason of the last exact-size record on idle/stream end.
        limit_end = end - 1 if reason in (IDLE, STREAM) else end
        sections = max(0, (limit_end - start) // self.limit)
        if sections:
            output.extend([self.limit * 8 + LIMIT] * sections)
            start += sections * self.limit
        if reason is not None and end > start:
            output.append((end - start) * 8 + reason)
            return end
        return start

    def _flush(self, output, reason):
        self._cuts(output, 0, len(self.pending), reason)
        self.pending.clear()
        self.scan = 0

    def _scan(self, output):
        buffer, header, footer = self.pending, self.header, self.footer
        scan = self.scan
        start = 0
        length, width, offset = len(buffer), self.frame_length, self.footer_offset
        if not header and not footer:
            # All complete frames match when both literals are disabled.
            count = (length - scan) // width
            if count:
                start = self._cuts(output, start, scan, UNMATCHED)
                output.extend([width * 8 + ARRAY] * count)
                start = scan + count * width
                scan = start
        elif header:
            while scan + len(header) <= length:
                match = buffer.find(header, scan)
                if match < 0:
                    scan = length - len(header) + 1
                    break
                scan = match
                end = scan + width
                if end > length:
                    break
                if buffer.startswith(footer, scan + offset):
                    self._cuts(output, start, scan, UNMATCHED)
                    output.append(width * 8 + ARRAY)
                    start = scan = end
                else:
                    scan += 1
        else:
            # Footer-only mode cannot inspect candidates until a full frame fits.
            last = length - width
            while scan <= last:
                match = buffer.find(footer, scan + offset, last + offset + len(footer))
                if match < 0:
                    scan = last + 1
                    break
                scan = match - offset
                self._cuts(output, start, scan, UNMATCHED)
                output.append(width * 8 + ARRAY)
                start = scan = scan + width
        start = self._cuts(output, start, scan)
        if start:
            del buffer[:start]
        self.scan = scan - start if buffer else 0

    def run(self, task):
        kind = task["kind"]
        if kind == "raw-live-open":
            self.open(task.get("format", self.format), task.get("state"))
            return None
        if kind == "raw-live-close":
            was_open = self.opened
            self.opened = False
            self.pending.clear()
            return was_open
        if not self.opened or kind not in ("raw-live-push", "raw-live-flush"):
            raise ValueError("Raw live operation is invalid")
        pushing = kind == "raw-live-push"
        before = len(self.pending)
        stream_ended = not pushing and task.get("idleOnly") is False
        output = []
        if pushing:
            payload = task["bytes"]
            metadata = task["metadata"]
            sequence, arrival = metadata["byteOffset"], metadata["arrival"]
            if (type(sequence) is not int or abs(sequence) >= 1 << 53 or
                    not math.isfinite(arrival) or not math.isfinite(metadata["timestamp"])):
                raise ValueError("Raw live chunk metadata is invalid")
            gap_before = self.gap_ms > 0 and arrival >= self.deadline
            if len(payload):
                if before and self.next_byte != sequence:
                    raise ValueError("Raw live frame boundary is invalid")
                if gap_before:
                    self._flush(output, IDLE)
                self.next_byte = sequence + len(payload)
                self.pending.extend(payload)
                self._scan(output)
                self.deadline = arrival + self.gap_ms
        else:
            sequence = self.next_byte
            gap_before = False
            if stream_ended:
                self._flush(output, STREAM)
            elif self.gap_ms > 0 and task.get("arrival", math.nan) >= self.deadline and before:
                self._flush(output, IDLE)
                self.deadline = math.nan
        after = len(self.pending)
        return {"before": before, "after": after, "sequence": sequence,
                "gapBefore": gap_before, "streamEnded": stream_ended,
                "ends": np.asarray(output, dtype=np.uint32),
                "deadline": self.deadline if after and self.gap_ms else None}
