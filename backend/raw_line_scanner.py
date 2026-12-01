"""Find wire line endings once per received block, independent of text views."""
import struct


_BOUNDARIES = (b"\r", b"\n", b"\r\n", b"\n\r")
_PATTERNS = tuple((_pattern.decode("ascii").encode(encoding), 1 << (group * 4 + index))
                  for group, encoding in enumerate(("ascii", "utf-16le", "utf-16be"))
                  for index, _pattern in enumerate(_BOUNDARIES))
_FLAG = struct.Struct("<H")
_ENTRY = struct.Struct("<HH")


class RawLineScanner:
    """Keep only the preceding suffix needed to recognize split line endings."""

    def __init__(self):
        self.tail = b""

    def reset(self):
        self.tail = b""

    def scan(self, data):
        if len(data) > 65536:
            raise ValueError("Raw line scanning expects a block of at most 65536 bytes")
        tail = self.tail
        combined = tail + data
        self.tail = combined[-3:]
        flags = {}
        for pattern, bit in _PATTERNS:
            position = max(0, len(tail) - len(pattern) + 1)
            while (match := combined.find(pattern, position)) >= 0:
                position = match + 1
                offset = match + len(pattern) - len(tail) - 1
                flags[offset] = flags.get(offset, 0) | bit
        dense = len(flags) * _ENTRY.size > len(data) * _FLAG.size
        if dense:
            payload = bytearray(len(data) * _FLAG.size)
            for offset, bits in flags.items():
                _FLAG.pack_into(payload, offset * _FLAG.size, bits)
        else:
            payload = b"".join(_ENTRY.pack(offset, flags[offset]) for offset in sorted(flags))
        return {"tail": list(tail), "dense": dense}, payload
