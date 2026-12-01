"""Typed numerical job transport shared with the browser."""
import json
import math
import struct

import numpy as np


TYPES = {kind: np.dtype("<" + kind) for kind in
         ("u1", "i1", "u2", "i2", "u4", "i4", "u8", "i8", "f4", "f8")}
SAFE_INTEGER = (1 << 53) - 1
METADATA_LIMIT = 32 * 1024 * 1024
BODY_LIMIT = 448 * 1024 * 1024


class ExactInteger(int):
    """A scalar explicitly tagged as a JavaScript BigInt."""


def encode_job(value):
    chunks = []
    offset = 0

    def visit(item):
        nonlocal offset
        if isinstance(item, (bytes, bytearray, memoryview)):
            item = np.frombuffer(item, dtype=np.uint8)
        if isinstance(item, np.ndarray):
            name = item.dtype.kind + str(item.itemsize)
            if name not in TYPES or item.ndim != 1:
                raise ValueError("任务数组类型无效")
            data = np.ascontiguousarray(item, dtype=TYPES[name])
            pad = -offset % data.itemsize
            offset += pad
            start = offset
            offset += data.nbytes
            if offset > BODY_LIMIT:
                raise ValueError("任务数据过大")
            if pad:
                chunks.append(b" " * pad)
            chunks.append(memoryview(data).cast("B"))
            return {"$v3": "array", "type": name, "offset": start, "length": data.size}
        if isinstance(item, np.generic):
            item = item.item()
        if isinstance(item, ExactInteger) or type(item) is int and abs(item) > SAFE_INTEGER:
            return {"$v3": "integer", "value": str(item)}
        if isinstance(item, float):
            if not math.isfinite(item):
                return {"$v3": "nan" if math.isnan(item) else "inf" if item > 0 else "-inf"}
            if item == 0 and math.copysign(1, item) < 0:
                return {"$v3": "-zero"}
        if isinstance(item, dict):
            fields = {key: visit(data) for key, data in item.items()}
            if "$v3" in fields:
                return {"$v3": "object", "value": list(fields.items())}
            return fields
        if isinstance(item, (list, tuple)):
            return [visit(data) for data in item]
        return item

    metadata = json.dumps(visit(value), allow_nan=False, separators=(",", ":")).encode()
    metadata += b" " * (-(4 + len(metadata)) % 8)
    if len(metadata) > METADATA_LIMIT or offset + len(metadata) + 4 > BODY_LIMIT:
        raise ValueError("任务数据过大")
    return b"".join((struct.pack("<I", len(metadata)), metadata, *chunks))


def decode_job(body):
    if not 8 <= len(body) <= BODY_LIMIT:
        raise ValueError("任务数据大小无效")
    size, = struct.unpack_from("<I", body)
    start = 4 + size
    if not 2 <= size <= min(len(body) - 4, METADATA_LIMIT) or start % 8:
        raise ValueError("任务元数据大小无效")
    payload = memoryview(body)[start:]

    def visit(item):
        if isinstance(item, list):
            return [visit(value) for value in item]
        if not isinstance(item, dict):
            return item
        if "$v3" not in item:
            return {key: visit(value) for key, value in item.items()}
        tag = item["$v3"]
        if tag == "array":
            dtype = TYPES.get(item.get("type"))
            offset, count = item.get("offset"), item.get("length")
            if (dtype is None or type(offset) is not int or type(count) is not int or
                    offset < 0 or count < 0 or offset % dtype.itemsize or
                    offset + count * dtype.itemsize > len(payload)):
                raise ValueError("任务数组位置或类型无效")
            return np.frombuffer(payload, dtype=dtype, count=count, offset=offset)
        if tag == "object":
            return {key: visit(value) for key, value in item["value"]}
        if tag == "integer":
            return ExactInteger(item["value"])
        if tag == "nan":
            return math.nan
        if tag == "inf":
            return math.inf
        if tag == "-inf":
            return -math.inf
        if tag == "-zero":
            return -0.0
        raise ValueError("任务值类型无效")

    def invalid_constant(name):
        raise ValueError(f"任务数值无效: {name}")

    return visit(json.loads(body[4:start], parse_constant=invalid_constant))
