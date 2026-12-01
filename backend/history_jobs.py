"""Process bounded history batches using the same results as the browser worker."""

from bisect import bisect_right
from collections import deque
from datetime import date, timedelta
from itertools import accumulate
import math
import unicodedata

import numpy as np


TEXT_HISTORY_ENCODINGS = ("utf-8", "ascii", "utf-16le", "utf-16be", "windows-1252")
_WINDOWS_1252_CONTROLS = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ"


class _MappedTextDecoder:
    """Decode the same units as the browser while retaining raw byte locations."""

    def __init__(self, encoding, byte_offset=0):
        self.encoding = encoding
        self.utf16 = encoding.startswith("utf-16")
        self.byte_order = "little" if encoding == "utf-16le" else "big"
        self.orphan_byte = self.utf16 and byte_offset % 2 != 0
        self.pending = []

    def _unit(self, data, position, final):
        first = data[position]
        remaining = len(data) - position
        if self.encoding == "ascii":
            return 1, first if first < 128 else None
        if self.encoding == "windows-1252":
            return 1, ord(_WINDOWS_1252_CONTROLS[first - 128]) if 128 <= first <= 159 else first
        if self.utf16:
            if remaining < 2:
                return (1, None) if final else (0, None)
            size = 2
            first_word = int.from_bytes(data[position:position + 2], self.byte_order)
            if 0xd800 <= first_word <= 0xdbff:
                size = 4
                if remaining < size:
                    return (2, None) if final else (0, None)
        else:
            if first < 128:
                return 1, first
            size = 2 if 0xc2 <= first <= 0xdf else 3 if 0xe0 <= first <= 0xef else 4 if 0xf0 <= first <= 0xf4 else 1
            if any(byte & 0xc0 != 0x80 for byte in data[position + 1:position + size]):
                return 1, None
            if remaining < size:
                return (1, None) if final else (0, None)
        try:
            return size, ord(data[position:position + size].decode(self.encoding))
        except UnicodeDecodeError:
            return (2 if self.utf16 else 1), None

    def write(self, raw, frame, start=0):
        if raw:
            if self.orphan_byte:
                yield from self._process(raw[:1], frame, start, final=True)
                self.orphan_byte = False
                raw, start = raw[1:], start + 1
            yield from self._process(raw, frame, start)

    def flush(self):
        yield from self._process(b"", 0, 0, final=True)

    def _process(self, raw, frame, start, final=False):
        pending = self.pending
        size = len(pending)
        data = bytes(entry["value"] for entry in pending) + raw

        def location(index):
            if index < size:
                return pending[index]["frame"], pending[index]["byte"]
            return frame, start + index - size

        position = 0
        while position < len(data):
            length, code = self._unit(data, position, final)
            if length == 0:
                break
            start_frame, start_byte = location(position)
            end_frame, end_byte = location(position + length - 1)
            yield code, data[position:position + length], start_frame, start_byte, end_frame, end_byte + 1
            position += length
        self.pending = pending[position:] + [{"value": raw[index], "frame": frame, "byte": start + index}
                                             for index in range(max(0, position - size), len(raw))]


def _failed_character(code):
    return code is None or (code not in (9, 10, 13) and (code < 32 or 127 <= code <= 159 or code == 0xfeff))


def _count_text(task):
    encoding = task.get("encoding", "utf-8")
    decoder = _MappedTextDecoder(encoding, task.get("byteOffset", 0))
    decoder.pending = list(task.get("pending") or ())
    if isinstance(task.get("orphanByte"), bool):
        decoder.orphan_byte = task["orphanByte"]
    data = bytes(task["bytes"])
    if not decoder.utf16 and not decoder.pending and not decoder.orphan_byte and (encoding == "ascii" or data.isascii()):
        byte_values = np.frombuffer(data, dtype=np.uint8)
        failed = ((byte_values < 32) & ~np.isin(byte_values, (9, 10, 13))) | (byte_values >= 127)
        return {"total": len(data), "failed": int(failed.sum()), "pending": [], "orphanByte": False}
    total = failed = 0
    for code, *_ in decoder.write(data, 0):
        total += 1
        failed += _failed_character(code)
    if task.get("flush"):
        for code, *_ in decoder.flush():
            total += 1
            failed += _failed_character(code)
    return {"total": total, "failed": failed, "pending": decoder.pending, "orphanByte": decoder.orphan_byte}


def _text_display(code, raw, options):
    if _failed_character(code):
        if options.get("textInvalid") != "escape":
            return "\ufffd"
        if code is None:
            return "".join(f"\\x{byte:02X}" for byte in raw)
        return f"\\x{code:02X}" if code < 32 or code == 127 else f"\\u{code:04X}"
    if code == 9:
        return {"spaces-4": " " * 4, "spaces-8": " " * 8}.get(options.get("textTab"), "\\t")
    if code in (10, 13) and options.get("textNewline") != "line-break":
        return "\\r" if code == 13 else "\\n"
    return chr(code)


def _text_cells(char):
    code = ord(char)
    if code < 128:
        return 1
    if code in (0x200d, 0xfe0f) or unicodedata.category(char).startswith("M"):
        return 0
    wide = (0x1100 <= code <= 0x115f or 0x2e80 <= code <= 0xa4cf or 0xac00 <= code <= 0xd7a3 or
            0xf900 <= code <= 0xfaff or 0xfe10 <= code <= 0xfe6f or 0xff01 <= code <= 0xff60 or code >= 0x1f300)
    return 2 if wide else 1


def _append_text_chunk(result, tokens, frame, lines):
    characters, offsets, cells, starts, ends, crosses, failed, breaks = [], [0], [], [], [], [], [], []
    base, columns, width = result["length"], result["columns"], result["width"]
    options = result.get("displayOptions") or {}
    for code, raw, start_frame, start_byte, end_frame, end_byte in tokens:
        if start_frame != frame:
            continue
        for char in _text_display(code, raw, options):
            line_break = char in ("\r", "\n")
            previous = result.get("previousBreak", "")
            if line_break and previous and previous != char:
                result["previousBreak"] = ""
                continue
            result["previousBreak"] = char if line_break else ""
            char_width = 0 if line_break else _text_cells(char)
            if line_break:
                char = "\n"
                lines.append(base + len(characters) + 1)
                width = 0
            elif width and width + char_width > columns:
                lines.append(base + len(characters))
                width = 0
            width += char_width
            characters.append(char)
            offsets.append(offsets[-1] + (2 if ord(char) > 0xffff else 1))
            cells.append(char_width)
            starts.append(start_byte)
            ends.append(end_byte)
            crosses.append(end_frame > start_frame)
            failed.append(_failed_character(code))
            breaks.append(line_break)
    if characters:
        result["chunks"].append({"base": base, "text": "".join(characters), "offsets": np.array(offsets, dtype="<u4"),
                                 "starts": np.array(starts, dtype="<u4"), "ends": np.array(ends, dtype="<u4"),
                                 "cells": np.array(cells, dtype=np.uint8), "crosses": np.array(crosses, dtype=np.uint8),
                                 "failed": np.array(failed, dtype=np.uint8), "breaks": np.array(breaks, dtype=np.uint8)})
        result["length"] += len(characters)
        result["width"] = width


def _prepare_text(task):
    decoder = _MappedTextDecoder(task.get("encoding", "utf-8"), task.get("byteOffset", 0))
    before = task.get("before") or []
    following = [] if task.get("streamEnded") else task.get("following") or []
    frame, columns = task["frame"], task["columns"]
    current = {"frame": frame, "bytes": task["bytes"], "start": 0}
    result = {"chunks": [], "length": 0, "width": 0, "columns": columns, "byteLength": len(task["bytes"]),
              "nextOrders": list(task.get("nextOrders") or []), "streamEnded": task.get("streamEnded") is True}
    for output, source in (("byteOffset", "rawByteOffset"), ("displayOptions", "displayOptions")):
        if source in task:
            result[output] = task[source]
    lines = [0]
    for part in [*before, current, *following]:
        data = bytes(part["bytes"])
        if part is current and data:
            result["initialPending"] = list(decoder.pending)
        for offset in range(0, len(data), 2048):
            tokens = decoder.write(data[offset:offset + 2048], part["frame"], part["start"] + offset)
            _append_text_chunk(result, tokens, frame, lines)
        if part is current:
            result["needsFollowing"] = any(entry["frame"] == frame for entry in decoder.pending)
    _append_text_chunk(result, decoder.flush(), frame, lines)
    result["layouts"] = [[columns, np.array(lines, dtype="<u4")]]
    return result


def _scan_time(task):
    values = np.asarray(task["values"], dtype=np.float64)
    valid_indices = np.flatnonzero(np.isfinite(values))
    if not valid_indices.size:
        return {"minimum": math.inf, "maximum": -math.inf, "distance": math.inf, "nearest": -1}
    valid = values[valid_indices]
    with np.errstate(over="ignore", invalid="ignore"):
        distances = np.abs(task["target"] - valid)
    nearest = int(np.argmin(distances))
    distance = float(distances[nearest])
    minimum, maximum = float(valid.min()), float(valid.max())
    if minimum == 0 and np.any(np.signbit(valid) & (valid == 0)):
        minimum = -0.0
    if maximum == 0 and np.any(~np.signbit(valid) & (valid == 0)):
        maximum = 0.0
    return {"minimum": minimum, "maximum": maximum,
            "distance": distance if math.isfinite(distance) else math.inf,
            "nearest": task["start"] + int(valid_indices[nearest]) if math.isfinite(distance) else -1}


def _calibration_number(value):
    if value is None:
        return 0.0
    if isinstance(value, str):
        value = value.strip()
        if not value:
            return 0.0
    try:
        return float(value)
    except (TypeError, ValueError, OverflowError):
        return math.nan


def _calibrated_values(values, settings):
    if not settings:
        return values
    gains, offsets = [], []
    for channel in settings:
        channel = channel or {}
        gains.append(_calibration_number(channel.get("gain", math.nan)) if channel.get("gainEnabled") else 1)
        offsets.append(_calibration_number(channel.get("offset", math.nan)) if channel.get("offsetEnabled") else 0)
    with np.errstate(over="ignore", invalid="ignore"):
        return values * gains + offsets


def _search_numbers(task):
    search = task["search"]
    orders, channels = task["orders"], task["channels"]
    values = np.asarray(task["values"], dtype=np.float64).reshape(len(orders), len(channels))
    first = task["firstOwned"]
    transformed = _calibrated_values(values[first:], search.get("channelSettings"))
    with np.errstate(over="ignore", invalid="ignore"):
        within = np.isfinite(transformed) & (np.abs(transformed - search["value"]) <= search["tolerance"])
    matches = []
    for row, column in zip(*np.nonzero(within)):
        local_frame = first + int(row)
        frame = task["start"] + local_frame
        order = float(orders[local_frame])
        matches.append({"startOrder": order, "endOrder": order, "startFrame": frame, "endFrame": frame,
                        "channel": int(channels[column])})
    return matches


def _search_bytes(task):
    pattern = bytes(task["search"]["bytes"])
    if not pattern:
        raise ValueError("Byte search pattern must be nonempty")
    records = [bytes(record["bytes"]) for record in task["records"]]
    ends = list(accumulate(map(len, records)))
    data = b"".join(records)
    orders, start, first, skip = task["orders"], task["start"], task["firstOwned"], task.get("firstSkip", 0)
    matches = []
    pos = data.find(pattern)
    while pos >= 0:
        end = pos + len(pattern) - 1
        last = bisect_right(ends, end)
        if last >= first:
            initial = bisect_right(ends, pos)
            matches.append({"startOrder": float(orders[initial]), "endOrder": float(orders[last]),
                            "startFrame": start + initial, "endFrame": start + last,
                            "startByte": pos - ends[initial - 1] if initial else pos + skip,
                            "endByte": end + 1 - ends[last - 1] if last else end + 1 + skip})
        pos = data.find(pattern, pos + 1)
    return matches


def _search_text(task):
    search, records = task["search"], task["records"]
    if not records:
        return []
    insensitive = search.get("caseSensitive") is False
    pattern = [ord(char.lower() if insensitive else char) for char in search["pattern"]]
    if not pattern:
        raise ValueError("Text search pattern must be nonempty")
    prefix = [0] * len(pattern)
    matched = 0
    for index in range(1, len(pattern)):
        while matched and pattern[index] != pattern[matched]:
            matched = prefix[matched - 1]
        if pattern[index] == pattern[matched]:
            matched += 1
        prefix[index] = matched

    recent = deque(maxlen=len(pattern))
    matches = []
    matched = 0
    orders, start, first, skip = task["orders"], task["start"], task["firstOwned"], task.get("firstSkip", 0)

    def consume(tokens):
        nonlocal matched
        for code, _, start_frame, start_byte, end_frame, end_byte in tokens:
            if code is None:
                matched = 0
                continue
            if insensitive and 65 <= code <= 90:
                code += 32
            recent.append((start_frame, start_byte))
            while matched and code != pattern[matched]:
                matched = prefix[matched - 1]
            if code == pattern[matched]:
                matched += 1
            if matched == len(pattern):
                if end_frame >= first:
                    initial, byte = recent[0]
                    matches.append({"startOrder": float(orders[initial]), "endOrder": float(orders[end_frame]),
                                    "startFrame": start + initial, "endFrame": start + end_frame,
                                    "startByte": byte if initial else byte + skip,
                                    "endByte": end_byte if end_frame else end_byte + skip})
                matched = prefix[matched - 1]

    encoding = search.get("encoding", "utf-8")
    offset = (records[0].get("byteOffset") or 0) - (records[0].get("streamStart") or 0)
    decoder = _MappedTextDecoder(encoding, offset)
    for frame, record in enumerate(records):
        consume(decoder.write(bytes(record["bytes"]), frame))
        if record.get("ended"):
            consume(decoder.flush())
            decoder = _MappedTextDecoder(encoding)
            matched = 0
    consume(decoder.flush())
    return matches


def _search(task):
    kind = task["search"]["kind"]
    if kind == "number":
        return _search_numbers(task)
    if kind == "text":
        return _search_text(task)
    return _search_bytes(task)


def _csv_number(value):
    value = float(value)
    if not math.isfinite(value):
        return ""
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    magnitude = abs(value)
    mantissa, separator, exponent_text = repr(magnitude).partition("e")
    if not separator:
        return sign + mantissa.removesuffix(".0")
    exponent = int(exponent_text)
    if not 1e-6 <= magnitude < 1e21:
        return f"{sign}{mantissa}e{exponent:+d}"
    whole, _, fractional = mantissa.partition(".")
    digits = whole + fractional
    point = len(whole) + exponent
    if point <= 0:
        return sign + "0." + "0" * -point + digits
    if point >= len(digits):
        return sign + digits + "0" * (point - len(digits))
    return sign + digits[:point] + "." + digits[point:]


def _csv_timestamp(value):
    if not math.isfinite(value):
        return ""
    if abs(value) > 8_640_000_000_000_000:
        raise ValueError("CSV timestamp is outside the supported Date range")
    days, milliseconds = divmod(math.trunc(value), 86_400_000)
    # The Gregorian calendar repeats every 400 years. Format the whole browser Date range using that cycle.
    cycles, day_in_cycle = divmod(days - 10_957, 146_097)
    day = date(2000, 1, 1) + timedelta(days=day_in_cycle)
    year = day.year + cycles * 400
    year_text = f"{year:04d}" if 0 <= year <= 9999 else f"{year:+07d}"
    seconds, milliseconds = divmod(milliseconds, 1000)
    hours, seconds = divmod(seconds, 3600)
    minutes, seconds = divmod(seconds, 60)
    return f"{year_text}-{day.month:02d}-{day.day:02d}T{hours:02d}:{minutes:02d}:{seconds:02d}.{milliseconds:03d}Z"


def _export_csv(task):
    rows = task["rows"]
    times, settings = task.get("times"), task["channelSettings"]
    values = np.asarray(task["values"], dtype=np.float64).reshape(rows, len(settings))
    calibrated = _calibrated_values(values, settings)
    lines = []
    for row, samples in enumerate(calibrated):
        fields = [str(task["start"] + row)]
        if times is not None:
            fields.append(_csv_timestamp(times[row]))
        fields.extend(map(_csv_number, samples))
        lines.append(",".join(fields) + "\r\n")
    return "".join(lines)


def _csv_field(text):
    return '"' + text.replace('"', '""') + '"' if any(char in text for char in ',"\r\n') else text


def _export_synchronized_csv(task):
    rows = task["rows"]
    values = np.asarray(task["values"], dtype=np.float64).reshape(rows, task["channels"])
    provenance = task.get("provenance")
    width = task.get("provenanceWidth", 0)
    times = task.get("times")
    lines = []
    for row, samples in enumerate(values):
        fields = [str(task["start"] + row)]
        if times is not None:
            fields.append(_csv_timestamp(times[row]))
        for channel, sample in enumerate(samples):
            fields.append(_csv_number(sample))
            if provenance is not None:
                start = (row * len(samples) + channel) * width
                fields.extend(map(_csv_field, provenance[start:start + width]))
        lines.append(",".join(fields) + "\r\n")
    return "".join(lines)


def _export_numeric_text(task):
    rows, channels = task["rows"], task["channels"]
    values = np.asarray(task["values"], dtype=np.float64).reshape(rows, len(channels))
    times, legacy_times = task.get("times"), task.get("legacyTimes", {})
    labels = [f"CH{channel + 1:05d}=" for channel in channels]
    marker = "RX " if task.get("markers") else ""
    lines = []
    for row, samples in enumerate(values):
        time = (_csv_timestamp(times[row]) or legacy_times.get(str(row))) if times is not None else None
        prefix = f"[{time}] " if time else ""
        fields = "  ".join(label + _csv_number(sample) for label, sample in zip(labels, samples))
        lines.append(prefix + marker + fields + "\r\n")
    return "".join(lines)


def _export_wavelet_csv(task):
    positions = task.get("positions")
    if positions is None:
        positions = np.arange(task["columns"]) * task["hop"] + task["first"]
    times = [_csv_number(task["time"] + position / task["rate"]) for position in positions]
    magnitudes, phases = task["magnitude"], task.get("phase")
    reference, signs = task["reference"], task.get("sign")
    lines = []
    index = 0
    for frequency in task["frequencies"]:
        label = _csv_number(frequency)
        for time in times:
            magnitude = magnitudes[index]
            fields = [time, label, _csv_number(magnitude), _csv_number(phases[index]) if phases is not None else "",
                      "reference" if math.isfinite(magnitude) and reference[index] else
                      "observed" if math.isfinite(magnitude) else "missing"]
            if signs is not None:
                fields.append(_csv_number(magnitude * signs[index]) if math.isfinite(magnitude) else "")
            lines.append(",".join(fields) + "\r\n")
            index += 1
    return "".join(lines)


def _export_binary(task):
    return np.frombuffer(b"".join(bytes(record["bytes"]) for record in task["records"]), dtype=np.uint8)


def _export_hex(task):
    return "".join(record["prefix"] + bytes(record["bytes"]).hex(" ").upper() + "\r\n"
                   for record in task["records"])


def _assemble_hex(task):
    return np.frombuffer(b"".join(map(bytes, task["parts"])), dtype=np.uint8)


def _export_text(task):
    encoding = task.get("encoding", "utf-8")
    previous = task.get("state") or {}
    decoders = {kind: _MappedTextDecoder(encoding, task.get("offsets", {}).get(kind, 0))
                for kind in ("rx", "tx")}
    for kind, state in previous.get("decoders", {}).items():
        decoders[kind].pending = state["pending"]
        decoders[kind].orphan_byte = state["orphanByte"]
    queue = deque(previous.get("records", ()))
    owners = {record["index"]: record for record in queue}
    index = previous.get("index", 0)
    rows = []

    def consume(tokens):
        for code, raw, start, *_ in tokens:
            owners[start]["parts"].append(chr(code) if code is not None else
                                          "".join(f"\\x{byte:02X}" for byte in raw))

    def ready():
        first_pending = min((decoder.pending[0]["frame"] for decoder in decoders.values() if decoder.pending),
                            default=math.inf)
        while queue and queue[0]["index"] < first_pending:
            record = queue.popleft()
            owners.pop(record["index"])
            text = "".join(record["parts"])
            if task.get("markers") or task.get("timestamps"):
                text = record["prefix"] + text + ("" if text.endswith(("\r", "\n")) else "\r\n")
            rows.append(text)

    for record in task.get("records", ()):
        owner = {"index": index, "prefix": record["prefix"], "parts": []}
        kind = record["kind"]
        decoder = decoders[kind]
        owners[index] = owner
        queue.append(owner)
        consume(decoder.write(bytes(record["bytes"]), index))
        if record.get("streamEnded"):
            consume(decoder.flush())
            decoders[kind] = _MappedTextDecoder(encoding)
        index += 1
        ready()
    if task.get("final"):
        for decoder in decoders.values():
            consume(decoder.flush())
        ready()
    for owner in queue:
        owner["parts"] = ["".join(owner["parts"])]
    state = {"index": index, "records": list(queue),
             "decoders": {kind: {"pending": decoder.pending, "orphanByte": decoder.orphan_byte}
                          for kind, decoder in decoders.items()}}
    return {"text": "".join(rows), "state": state}


_HANDLERS = {"time-scan": _scan_time, "monitor-search": _search, "csv-export": _export_csv,
             "synchronized-csv-export": _export_synchronized_csv, "numeric-text-export": _export_numeric_text,
             "wavelet-csv-export": _export_wavelet_csv, "binary-export": _export_binary,
             "hex-export": _export_hex, "hex-assemble": _assemble_hex,
             "text-count": _count_text, "text-prepare": _prepare_text, "text-export": _export_text}
HISTORY_JOB_KINDS = frozenset(_HANDLERS)


def supports_history_job(task):
    kind = task.get("kind")
    if kind in ("text-count", "text-prepare", "text-export"):
        return task.get("encoding", "utf-8") in TEXT_HISTORY_ENCODINGS
    if kind == "monitor-search":
        search = task.get("search")
        if task.get("schema") is not None or not isinstance(search, dict):
            return False
        if search.get("kind") == "text":
            encoding = search.get("encoding", "utf-8")
            return encoding in TEXT_HISTORY_ENCODINGS and (search.get("caseSensitive") is not False or
                   (encoding == "ascii" and all(char.isascii() for char in search.get("pattern", []))))
        return search.get("kind") in ("number", "hex", "ascii")
    return kind in HISTORY_JOB_KINDS


def history_job(task):
    if not supports_history_job(task):
        raise ValueError("Unsupported history task")
    return _HANDLERS[task["kind"]](task)
