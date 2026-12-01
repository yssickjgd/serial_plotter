"""Incremental Data_Array framing using the same byte recovery rules as DataParser."""
import struct

import numpy as np

from .array_decode import TYPES


class ArrayStream:
    def __init__(self, settings):
        self.header = self._pattern(settings.get("header"))
        self.footer = self._pattern(settings.get("footer"))
        self.channels = settings.get("channels")
        self.checksum = settings.get("checksum") is True
        kind = settings.get("type")
        if kind not in TYPES or type(self.channels) is not int or not 1 <= self.channels <= 65535:
            raise ValueError("Data_Array 通道格式无效")
        self.dtype = np.dtype((">" if settings.get("littleEndian") is False else "<") + TYPES[kind])
        self.payload_end = len(self.header) + self.channels * self.dtype.itemsize
        self.footer_end = self.payload_end + len(self.footer)
        self.width = self.footer_end + self.checksum
        self.pending = b""
        self.next_byte = None
        self.arrival = None
        self.timeout = float(settings.get("idleTimeoutMs", 0))
        if not 0 <= self.timeout <= 2147483647:
            raise ValueError("Data_Array 超时无效")

    @staticmethod
    def _pattern(values):
        if not isinstance(values, list):
            raise ValueError("Data_Array 帧头或帧尾无效")
        return bytes(values)

    def append(self, data, first, arrival):
        timed_out = (self.timeout and self.arrival is not None and
                     arrival - self.arrival >= self.timeout)
        if self.next_byte != first or timed_out:
            self.pending = b""
        self.next_byte = first + len(data)
        self.arrival = arrival
        initial = first - len(self.pending)
        block = self.pending + data
        cursor = 0
        rejected = None
        failures = 0
        rows = []
        entries = []

        def add(start, end, kind):
            entries.append((initial + start - first, end - start, kind))

        while len(block) - cursor >= self.width:
            if self.header and not block.startswith(self.header, cursor):
                next_header = block.find(self.header, cursor + 1, len(block) - self.width + len(self.header))
                cursor = len(block) - self.width + 1 if next_header < 0 else next_header
                continue
            if not block.startswith(self.footer, cursor + self.payload_end):
                failures += 1
                if rejected is None:
                    rejected = cursor
                cursor += 1
                continue
            if rejected is not None:
                add(rejected, cursor, 1)
                rejected = None
            start, end = cursor, cursor + self.width
            cursor = end
            data_start = start + len(self.header)
            if self.checksum and (sum(block[data_start:start + self.payload_end]) & 255) != block[end - 1]:
                failures += 1
                add(start, end, 2)
                continue
            rows.append(data_start)
            add(start, end, 0)
        if rejected is not None:
            add(rejected, cursor, 1)
        self.pending = block[cursor:]
        if rows:
            # A strided view avoids unpacking each field when frames arrived in order.
            row_range = range(rows[0], rows[0] + len(rows) * self.width, self.width)
            if all(offset == expected for offset, expected in zip(rows, row_range)):
                values = np.ndarray((len(rows), self.channels), dtype=self.dtype, buffer=block,
                                    offset=rows[0], strides=(self.width, self.dtype.itemsize))
            else:
                values = np.stack([np.frombuffer(block, dtype=self.dtype, count=self.channels, offset=offset)
                                   for offset in rows])
            packed = values.astype("<f8", order="C", copy=False).tobytes()
        else:
            packed = b""
        return entries, packed, initial - first, initial + cursor - first, failures, bool(timed_out)


def pack_entries(entries):
    positions = bytearray(12 * len(entries))
    for index, entry in enumerate(entries):
        struct.pack_into("<iiI", positions, index * 12, *entry)
    return positions


def replay_array(task):
    """Scan a bounded history batch with its unconsumed tail from the previous batch."""
    scanner = ArrayStream(task["format"])
    parts = task["parts"]
    pending = bytes(task["pending"])
    if not isinstance(parts, list) or len(parts) > 16384 or len(pending) >= scanner.width:
        raise ValueError("Data_Array 历史批次无效")
    if not parts:
        return []
    scanner.pending = pending
    scanner.next_byte = parts[0]["first"]
    scanner.arrival = task.get("arrival")
    results = []
    for part in parts:
        first = part["first"]
        rows, values, base, consumed, failures, timed_out = scanner.append(bytes(part["bytes"]), first, part["arrival"])
        results.append({"sequence": first, "rows": pack_entries(rows), "values": np.frombuffer(values, dtype="<f8"),
                        "base": base, "consumed": consumed, "failures": failures, "timeout": timed_out})
    return results
