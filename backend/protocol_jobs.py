"""Decode already-framed records for a bounded subset of whole-frame protocols."""

from dataclasses import dataclass
import math
import re
import struct

import numpy as np

from .job_wire import ExactInteger, SAFE_INTEGER


SCHEMA_KEYS = {"id", "name", "schemaVersion", "symbolVersion", "endian", "framing", "messages", "rules", "structures"}
MESSAGE_KEYS = {"id", "name", "byteLength", "fields"}
FIELD_KEYS = {"id", "name", "label", "type", "byteLength", "endian", "count", "offset", "offsetBase", "displayBase"}
CHECKSUM_KEYS = {"type", "start", "end", "polynomial", "init", "xorOut", "reflectIn", "reflectOut", "reflected", "invertResult"}
ORDERS = {"little": "<", "le": "<", "big": ">", "be": ">"}
SCALARS = {
    "uint8": "B", "int8": "b", "uint16": "H", "int16": "h", "uint32": "I", "int32": "i",
    "uint64": "Q", "int64": "q", "float32": "f", "float64": "d", "bool": "B",
}
RAW_TYPES = {"bytes", "reserved", "fixed"}
FIELD_TYPES = set(SCALARS) | RAW_TYPES | {"checksum", "struct"}
RESERVED = set("DIFF INT FILTER X Y N FRAME_LENGTH PAYLOAD_LENGTH REMAINING PARENT_REMAINING "
               "CURRENT PARENT HEADER INDEX SEQ TRUE FALSE MIN MAX ABS LEN _raw _unknownTail _segmentTails "
               "_inferLength rawPayload __proto__ prototype constructor".split())
MAX_FRAME = 1 << 20
MAX_RECORD_FIELDS = 32768


class ProtocolJobError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Field:
    id: str
    name: str
    kind: str
    width: int
    order: str
    count: int | None
    offset: int | None
    display_base: str | None
    bounded: bool
    children: tuple
    pattern: bytes | None
    leftover: str
    padding_byte: int


@dataclass(frozen=True)
class Layout:
    protocol_id: str
    message_id: str
    message_name: str
    width: int
    max_length: int
    fields: tuple
    sync: tuple | None
    footer: bytes | None
    checksum: tuple | None


def integer(value, lower, upper):
    return type(value) is int and lower <= value <= upper


def require(supported):
    if not supported:
        raise ProtocolJobError("protocol-schema-unsupported", "Python 后端尚未支持此自定义协议结构")


def checked_checksum(config, field, offset, frame_width, spans):
    require(isinstance(config, dict) and config.keys() <= CHECKSUM_KEYS)
    algorithm = config.get("type", "sum")
    bits = field.width * 8
    require(isinstance(algorithm, str) and algorithm in ("sum", "xor", "crc", f"crc{bits}"))
    require(not algorithm.startswith("crc") or "polynomial" in config)
    for key in ("polynomial", "init", "xorOut"):
        require(key not in config or integer(config[key], 0, (1 << bits) - 1))
    for key in ("reflectIn", "reflectOut", "reflected", "invertResult"):
        require(key not in config or type(config[key]) is bool)

    def resolve(key, default):
        value = config.get(key, default)
        if isinstance(value, dict):
            edge = value.get("edge", "start")
            require(value.keys() <= {"fieldId", "edge"} and isinstance(value.get("fieldId"), str)
                    and value["fieldId"] in spans and isinstance(edge, str) and edge in ("start", "end")
                    and (value["fieldId"] != field.id or key == "end" and edge == "start"))
            return spans[value["fieldId"]][int(edge == "end")]
        require(integer(value, -frame_width, frame_width))
        return value + frame_width if value < 0 else value

    start, end = resolve("start", 0), resolve("end", offset)
    require(start <= end and (end <= offset or start >= offset + field.width))
    return config, field, offset, start, end


def compile_layout(schema):
    require(isinstance(schema, dict) and schema.keys() <= SCHEMA_KEYS and integer(schema.get("schemaVersion"), 3, 3)
            and integer(schema.get("symbolVersion"), 3, 3))
    rules, structures = schema.get("rules", []), schema.get("structures", {})
    require(isinstance(rules, list) and not rules and isinstance(structures, dict) and not structures)
    protocol_id = schema.get("id")
    require(isinstance(protocol_id, str) and bool(protocol_id.strip()))
    framing = schema.get("framing", {})
    require(isinstance(framing, dict) and framing.keys() <= {"maxLength"})
    max_length = framing.get("maxLength", MAX_FRAME)
    require(integer(max_length, 1, MAX_FRAME))
    endian = schema.get("endian", "little")
    require(isinstance(endian, str) and endian in ORDERS)
    messages = schema.get("messages")
    require(isinstance(messages, list) and len(messages) == 1 and isinstance(messages[0], dict))
    message = messages[0]
    require(message.keys() <= MESSAGE_KEYS and isinstance(message.get("name", ""), str))
    ids = set()

    def stable_id(value):
        require(isinstance(value, str) and 0 < len(value) <= 512 and value not in ids)
        ids.add(value)
        return value

    message_id = stable_id(message.get("id"))
    roles, spans = {}, {}
    checksum = None

    def fields_at(sources, inherited_order, depth):
        nonlocal checksum
        require(isinstance(sources, list) and depth <= 16)
        names = set()
        fields, cursor, visits = [], 0, 0
        known_cursor = True
        for source in sources:
            require(isinstance(source, dict))
            kind, name = source.get("type"), source.get("name")
            require(isinstance(kind, str) and kind in FIELD_TYPES and isinstance(name, str)
                    and re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", name) and name not in RESERVED
                    and not re.fullmatch(r"CH[0-9]+", name) and name not in names)
            names.add(name)
            field_id = stable_id(source.get("id"))
            require(len(ids) <= 8193)
            extra = {"struct": {"fields", "lengthFrom", "leftover", "paddingByte"},
                     "fixed": {"bytes", "framingRole"}, "checksum": {"checksum"}}.get(kind, set())
            require(source.keys() <= FIELD_KEYS | extra)
            if "offset" in source:
                require(integer(source["offset"], cursor, cursor))
                known_cursor = True
            require(source.get("offsetBase", "segment") == "segment")
            display_base = source.get("displayBase", "hex" if kind in RAW_TYPES else None)
            require("displayBase" not in source or display_base in ("dec", "hex"))
            order = source.get("endian", inherited_order)
            require(isinstance(order, str) and order in ORDERS)
            width = source.get("byteLength")
            require(integer(width, int(kind != "struct"), max_length))
            count = source.get("count", 1)
            require(integer(count, 1, 4096))
            size, bounded = width, width > 0
            children, child_visits, pattern = (), 0, None
            leftover, padding_byte = "preserve", 0
            if kind == "struct":
                children, occupied, child_visits = fields_at(source.get("fields"), order, depth + 1)
                require(occupied > 0)
                if bounded:
                    require(width == occupied and "lengthFrom" not in source)
                else:
                    require(source.get("lengthFrom") == "contents")
                    known_cursor = False
                leftover, padding_byte = source.get("leftover", "preserve"), source.get("paddingByte", 0)
                require(leftover in ("preserve", "exact", "padding") and integer(padding_byte, 0, 255))
                size = occupied
            elif kind in SCALARS:
                require(width == struct.calcsize("=" + SCALARS[kind]))
            elif kind == "fixed":
                data = source.get("bytes")
                require(isinstance(data, list) and len(data) == width and all(integer(byte, 0, 255) for byte in data))
                pattern = bytes(data)
                if "framingRole" in source:
                    role = source["framingRole"]
                    require(depth == 0 and "count" not in source and isinstance(role, str)
                            and role in ("sync", "end") and role not in roles and (role != "sync" or known_cursor)
                            and (role != "end" or source is sources[-1]))
                    roles[role] = (cursor, pattern)
            field = Field(field_id, name, kind, size, ORDERS[order], source.get("count"), source.get("offset"),
                          display_base, bounded, children, pattern, leftover, padding_byte)
            if kind == "checksum":
                require(depth == 0 and checksum is None and width in (1, 2, 4) and "count" not in source)
                checksum = (source.get("checksum", {}), field, cursor)
            fields.append(field)
            if depth == 0 and "count" not in source:
                spans[field_id] = (cursor, cursor + size)
            visits += 1 + count * (1 + child_visits)
            cursor += size * count
            require(cursor <= max_length and visits <= MAX_RECORD_FIELDS)
        return tuple(fields), cursor, visits

    fields, width, _ = fields_at(message.get("fields"), endian, 0)
    declared_width = message.get("byteLength", 0)
    require(width > 0 and integer(declared_width, 0, width) and declared_width in (0, width))
    if checksum is not None:
        checksum = checked_checksum(*checksum, width, spans)
    return Layout(protocol_id, message_id, message.get("name") or message_id, width, max_length, fields,
                  roles.get("sync"), roles.get("end", (None, None))[1], checksum)


def supports_protocol_schema(schema):
    try:
        compile_layout(schema)
    except ProtocolJobError:
        return False
    return True


def reflect(value, width):
    result = 0
    for _ in range(width):
        result = (result << 1) | (value & 1)
        value >>= 1
    return result


def checksum_value(data, config, bits):
    mask = (1 << bits) - 1
    value = config.get("init", 0)
    algorithm = config.get("type", "sum")
    if algorithm == "sum":
        value += sum(data)
    elif algorithm == "xor":
        for byte in data:
            value ^= byte
    else:
        reflected = config.get("reflectIn", False) or config.get("reflected", False)
        polynomial = config["polynomial"]
        if reflected:
            polynomial = reflect(polynomial, bits)
        top = 1 << (bits - 1)
        for byte in data:
            if reflected:
                value ^= byte
                for _ in range(8):
                    value = (value >> 1) ^ (polynomial if value & 1 else 0)
            else:
                value ^= byte << (bits - 8)
                for _ in range(8):
                    value = (value << 1) ^ (polynomial if value & top else 0)
            value &= mask
        if config.get("reflectOut", reflected) != reflected:
            value = reflect(value, bits)
    invert = mask if config.get("invertResult", False) else 0
    return (value ^ invert ^ config.get("xorOut", 0)) & mask


def decode_record(raw, layout, limit):
    if layout.sync and layout.sync[0] == 0 and not raw.startswith(layout.sync[1]):
        raise ProtocolJobError("header", "Invalid frame header")
    if not raw or len(raw) > layout.max_length:
        raise ProtocolJobError("length", "Frame length exceeds limit")
    if len(raw) != layout.width:
        raise ProtocolJobError("length", "Frame length does not match framing")
    if layout.footer and not raw.endswith(layout.footer):
        raise ProtocolJobError("footer", "Invalid frame footer")
    if layout.sync and not raw.startswith(layout.sync[1], layout.sync[0]):
        raise ProtocolJobError("fixed", "Invalid synchronization bytes")
    if layout.checksum is not None:
        config, field, offset, start, end = layout.checksum
        actual = int.from_bytes(raw[offset:offset + field.width], "little" if field.order == "<" else "big")
        if actual != checksum_value(raw[start:end], config, field.width * 8):
            raise ProtocolJobError("checksum", f"Invalid checksum: {field.id}")

    flat, values, warnings = [], {}, []
    valid = True

    def warn(code, message, **details):
        nonlocal valid
        if code != "extra-bytes":
            valid = False
        warnings.append({"severity": "warning" if valid else "error", "code": code, "message": message, **details})

    def add(field, path, value, cursor, stop):
        if len(flat) >= limit:
            raise ProtocolJobError("protocol-record-limit", "Protocol record exceeds its decoded field budget")
        numeric = value
        if isinstance(value, bool):
            numeric = int(value)
        elif isinstance(value, ExactInteger):
            numeric = int(value) if abs(value) <= SAFE_INTEGER else None
        elif isinstance(value, bytes) or isinstance(value, float) and not math.isfinite(value):
            numeric = None
        item = {"fieldId": field.id, "path": path, "name": field.name, "value": value, "numeric": numeric,
                "byteOffset": cursor, "endByte": stop, "type": field.kind}
        if field.display_base is not None:
            item["displayBase"] = field.display_base
        flat.append(item)
        values[path] = value

    def read_fields(fields, base, end, prefix):
        target = {}
        cursor = base
        for field in fields:
            path = f"{prefix}.{field.name}" if prefix else field.name
            if field.offset is not None:
                cursor = base + field.offset
            items = []
            for index in range(field.count if field.count is not None else 1):
                item_path = path if field.count is None else f"{path}[{index}]"
                stop = cursor + field.width
                if field.kind == "struct":
                    value, consumed = read_fields(field.children, cursor, stop if field.bounded else end, item_path)
                    if field.bounded and consumed < stop:
                        tail = value["_unknownTail"] = raw[consumed:stop]
                        if field.leftover == "exact":
                            warn("boundary", f"Segment {item_path} was not consumed exactly", path=path,
                                 nodeId=field.id, byteOffset=cursor, endByte=end)
                            return target, cursor
                        if field.leftover == "padding" and any(byte != field.padding_byte for byte in tail):
                            warn("padding", f"Invalid padding in {item_path}", path=path, nodeId=field.id,
                                 byteOffset=cursor, endByte=end)
                            return target, cursor
                        if field.leftover == "preserve":
                            warn("extra-bytes", f"{stop - consumed} unknown segment bytes retained", nodeId=field.id,
                                 path=item_path, byteOffset=consumed, endByte=stop)
                    cursor = stop if field.bounded else consumed
                else:
                    if stop > end:
                        label = item_path if field.kind == "fixed" else path
                        warn("truncated", f"Truncated {label}", path=path, nodeId=field.id, byteOffset=cursor, endByte=end)
                        return target, cursor
                    if field.kind in RAW_TYPES:
                        value = raw[cursor:stop]
                        if field.pattern is not None and value != field.pattern:
                            warn("fixed", f"Invalid fixed bytes: {item_path}", path=path, nodeId=field.id,
                                 byteOffset=cursor, endByte=end)
                            return target, cursor
                    elif field.kind == "checksum":
                        value = int.from_bytes(raw[cursor:stop], "little" if field.order == "<" else "big")
                    else:
                        value, = struct.unpack_from(field.order + SCALARS[field.kind], raw, cursor)
                        if field.kind in ("uint64", "int64"):
                            value = ExactInteger(value)
                        elif field.kind == "bool":
                            value = bool(value)
                    add(field, item_path, value, cursor, stop)
                    cursor = stop
                items.append(value)
            target[field.name] = items if field.count is not None else items[0]
        return target, cursor

    fields, consumed = read_fields(layout.fields, 0, len(raw), "")
    if consumed < len(raw):
        fields["_unknownTail"] = raw[consumed:]
        warn("extra-bytes", f"{len(raw) - consumed} unknown trailing bytes retained", byteOffset=consumed, endByte=len(raw))
    if not valid:
        for item in flat:
            item["numeric"] = None
    return {"protocolId": layout.protocol_id, "messageId": layout.message_id, "messageName": layout.message_name,
            "name": layout.message_name, "known": True, "fields": fields, "header": {}, "values": values,
            "flatFields": flat, "spans": flat, "warnings": warnings, "valid": valid, "rawPayload": raw,
            "payloadOffset": 0, "payloadLength": len(raw), "frameLength": len(raw)}


def protocol_job(task):
    layout = compile_layout(task.get("schema"))
    records, limit = task.get("records"), task.get("maxDecodedFields", 65536)
    if not isinstance(records, list) or len(records) > 256 or not integer(limit, 1, 65536):
        raise ProtocolJobError("protocol-batch", "协议解码批次或字段数上限无效")
    inputs, byte_count = [], 0
    for record in records:
        data = record.get("bytes") if isinstance(record, dict) else record
        if not (isinstance(data, bytes) or isinstance(data, np.ndarray) and data.ndim == 1 and data.dtype == np.uint8):
            raise ProtocolJobError("protocol-batch", "协议解码批次需要原始字节")
        byte_count += len(data)
        if byte_count > 4 * MAX_FRAME:
            raise ProtocolJobError("protocol-batch", "协议解码批次超过 4 MiB")
        inputs.append(data)
    results, decoded_fields = [], 0
    for data in inputs:
        result = decode_record(bytes(data), layout, min(limit, MAX_RECORD_FIELDS))
        decoded_fields += len(result["flatFields"])
        if decoded_fields > limit:
            raise ProtocolJobError("protocol-batch-limit", "Protocol batch exceeds its decoded field budget; split this batch")
        results.append(result)
    return results
