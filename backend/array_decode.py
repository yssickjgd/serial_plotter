"""Decode the numeric payload of already framed, fixed-width Data_Array records."""
import numpy as np


TYPES = {
    "int8": "i1", "uint8": "u1", "int16": "i2", "uint16": "u2", "int32": "i4", "uint32": "u4",
    "int64": "i8", "uint64": "u8", "float32": "f4", "float64": "f8",
}


def decode_array_batch(header, payload):
    kind = header.get("type")
    frame = header.get("frameLength")
    offset = header.get("headerLength")
    channels = header.get("channels")
    little_endian = header.get("littleEndian")
    if (not isinstance(kind, str) or kind not in TYPES or type(frame) is not int or frame < 1
            or type(offset) is not int or offset < 0 or type(channels) is not int or not 1 <= channels <= 65535
            or type(little_endian) is not bool or not payload or len(payload) > 2**20 or len(payload) % frame):
        raise ValueError("数值数组批次的帧格式无效")
    dtype = np.dtype(("<" if little_endian else ">") + TYPES[kind])
    rows = len(payload) // frame
    if offset + channels * dtype.itemsize > frame or rows * channels > 2**20:
        raise ValueError("数值数组批次的通道布局超出范围")
    values = np.ndarray((rows, channels), dtype=dtype, buffer=payload, offset=offset,
                        strides=(frame, dtype.itemsize))
    return {"samples": values.size}, values.astype("<f8", order="C", copy=False).tobytes()
