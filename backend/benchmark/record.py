"""Record two JustFloat byte streams and a stereo 48 kHz input for local A/B replay."""
import argparse
import asyncio
import math
import struct
import time
from pathlib import Path

from backend.audio import open_audio
from backend.transport import open_transport


RATE = 48000
BLOCK = 1024
HEADER = struct.Struct("<8sI")
SIZES = struct.Struct("<II")
PCM_FRAME = struct.Struct("<ff")
MISSING_FRAME = PCM_FRAME.pack(math.nan, math.nan)


class PcmRecording:
    def __init__(self, frames):
        self.data = bytearray()
        self.limit = frames * PCM_FRAME.size
        self.next_frame = None
        self.missing = 0

    def append(self, first, samples):
        remaining = self.limit - len(self.data)
        if self.next_frame is not None and first > self.next_frame:
            missing = min(first - self.next_frame, remaining // PCM_FRAME.size)
            self.data.extend(MISSING_FRAME * missing)
            self.missing += missing
            remaining -= missing * PCM_FRAME.size
        self.data.extend(samples.astype("<f4", copy=False).tobytes()[:remaining])
        self.next_frame = first + len(samples)


async def record(first_port, second_port, device, duration):
    blocks = math.floor(duration * RATE / BLOCK)
    serial = [[bytearray() for _ in range(blocks)] for _ in range(2)]
    pcm = PcmRecording(blocks * BLOCK)
    handles = []
    start = None
    failures = []
    flags = 0

    def receive_serial(lane, data):
        if start is None:
            return
        index = int((time.perf_counter() - start) * RATE / BLOCK)
        if index < blocks:
            serial[lane][index].extend(data)

    def receive_audio(first, rate, data):
        if start is None or len(pcm.data) >= pcm.limit:
            return
        if rate != RATE or data.shape[1] != 2:
            failures.append("录音设备必须提供 48 kHz 双声道 PCM")
            return
        pcm.append(first, data)

    def audio_metadata(meta):
        nonlocal flags
        if start is not None and pcm.data and len(pcm.data) < pcm.limit and meta.discontinuity:
            flags += 1

    async def serial_input(lane, name):
        def state(event, error=None):
            if start is not None and event in ("error", "disconnected"):
                failures.append(f"{name} 采集中断 {error or ''}")
        handles.append(await open_transport(
            {"mode": "serial", "path": name, "baudRate": 1250000, "dataBits": 8, "stopBits": 1, "parity": "none"},
            lambda data: receive_serial(lane, data), on_status=state))

    async def audio_input():
        handles.append(await open_audio({"audioKind": "input", "audioDeviceId": device}, receive_audio,
                                        on_error=lambda error: failures.append(str(error)), on_metadata=audio_metadata))

    try:
        results = await asyncio.gather(serial_input(0, first_port), serial_input(1, second_port), audio_input(),
                                       return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException):
                raise result
        # WASAPI can flag a gap while the driver starts its capture clock.
        await asyncio.sleep(.5)
        start = time.perf_counter()
        async with asyncio.timeout(duration + 5):
            while not failures and (len(pcm.data) < pcm.limit or time.perf_counter() - start < blocks * BLOCK / RATE):
                await asyncio.sleep(.02)
        if failures:
            raise RuntimeError(failures[0])
        if not all(any(lane) for lane in serial):
            raise RuntimeError("两个串口都需要在采集期间持续输入")
        return pcm, serial, flags
    finally:
        await asyncio.gather(*(handle.close() for handle in handles), return_exceptions=True)


def save(path, pcm, serial):
    first, second = serial
    with path.open("xb") as output:
        output.write(HEADER.pack(b"SPV3DATA", len(first)))
        samples = memoryview(pcm)
        for index, (a, b) in enumerate(zip(first, second, strict=True)):
            output.write(SIZES.pack(len(a), len(b)))
            output.write(samples[index * BLOCK * 8:(index + 1) * BLOCK * 8])
            output.write(a)
            output.write(b)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port-a", default="COM3")
    parser.add_argument("--port-b", default="COM518")
    parser.add_argument("--audio-device", default="")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not 5 <= args.seconds <= 245 or args.output.exists():
        parser.error("时长需为 5 至 245 秒，输出文件须不存在")
    pcm, serial, flags = asyncio.run(record(args.port_a, args.port_b, args.audio_device, args.seconds))
    save(args.output, pcm.data, serial)
    print(f"已保存 {len(pcm.data) // PCM_FRAME.size:,} 个双声道样本位置，两路串口字节数 "
          f"{sum(map(len, serial[0])):,}、{sum(map(len, serial[1])):,}。"
          f"WASAPI 断点标志 {flags:,} 次，缺失样本位置 {pcm.missing:,} 个。")


if __name__ == "__main__":
    main()
