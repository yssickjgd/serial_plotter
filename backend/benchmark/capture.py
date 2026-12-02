"""Measure V3 capture and local WebSocket delivery without opening hardware."""

import argparse
import asyncio
from collections import Counter, deque
from contextlib import contextmanager
import hashlib
import hmac
import json
import math
from pathlib import Path
import statistics
import struct
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import ClientSession, WSMsgType, web
from aiohttp.test_utils import TestServer
import numpy as np

from backend.audio import open_audio
from backend.benchmark.record import BLOCK, HEADER, PCM_FRAME, RATE, SIZES, save
from backend.service import STATE, create_app, permitted_origin, unpack


SERIAL_SOURCES = ("primary", "serial-12")
MIC = "serial-10"
SOURCES = (*SERIAL_SOURCES, MIC)
SERIAL_RATE = 1000
ARRAY_FRAME = struct.Struct("<25fI")


def capture_blocks(count, recording=None):
    if recording is None:
        for i in range(count):
            first = i * BLOCK
            lo, hi = first * SERIAL_RATE // RATE, (first + BLOCK) * SERIAL_RATE // RATE
            lanes = [b"".join(ARRAY_FRAME.pack(ordinal, *values, 0x7f800000) for ordinal in range(lo, hi))
                     for values in (list(range(1, 25)), list(range(2, 26)))]
            sample = np.arange(first, first + BLOCK)[:, None]
            pcm = np.sin(sample * np.array([.012, .013])).astype("<f4").tobytes()
            yield (*lanes, pcm)
        return

    with recording.open("rb") as stream:
        magic, available = HEADER.unpack(stream.read(HEADER.size))
        if magic != b"SPV3DATA" or available < count:
            raise ValueError("Replay recording is invalid or shorter than the requested duration")
        for _ in range(count):
            size_a, size_b = SIZES.unpack(stream.read(SIZES.size))
            pcm, a, b = stream.read(BLOCK * PCM_FRAME.size), stream.read(size_a), stream.read(size_b)
            if len(pcm) != BLOCK * PCM_FRAME.size or len(a) != size_a or len(b) != size_b:
                raise ValueError("Replay recording ended inside a block")
            yield a, b, pcm


class ReplaySerial:
    def __init__(self, timeout):
        self.timeout = timeout
        self.ready = threading.Condition()
        self.chunks = deque()

    @property
    def in_waiting(self):
        with self.ready:
            return len(self.chunks[0]) if self.chunks else 0

    def read(self, count):
        with self.ready:
            if not self.ready.wait_for(lambda: self.chunks, self.timeout):
                return b""
            chunk = self.chunks.popleft()
            if len(chunk) > count:
                self.chunks.appendleft(chunk[count:])
            return chunk[:count]

    def feed(self, chunk):
        if chunk:
            with self.ready:
                self.chunks.append(chunk)
                self.ready.notify()

    def close(self):
        pass


class ReplayAudio:
    sample_rate = RATE
    channel_count = 2
    sample_format = "float32"
    poll_interval = .001
    endpoint = {"id": "replay", "name": "Replay audio", "deviceSampleRate": RATE}

    def __init__(self):
        self.packets = deque()

    @contextmanager
    def capture(self, _kind, _device_id):
        yield self

    def read(self):
        try:
            return self.packets.popleft()
        except IndexError:
            return None


class ReplayDrivers:
    def __init__(self):
        self.serial = {}
        self.audio = ReplayAudio()

    def open_serial(self, *, port, timeout, **_):
        if port not in SERIAL_SOURCES:
            raise ValueError("Unknown replay serial source")
        driver = self.serial[port] = ReplaySerial(timeout)
        return driver

    async def open_audio(self, settings, on_audio, **callbacks):
        return await open_audio(settings, on_audio, driver=self.audio, **callbacks)

    async def feed(self, blocks, start, speed=1.0):
        for index, (a, b, pcm) in enumerate(blocks):
            due = start + (index + 1) * BLOCK / (RATE * speed)
            await asyncio.sleep(max(0, due - time.perf_counter()))
            for source, data in zip(SERIAL_SOURCES, (a, b), strict=True):
                self.serial[source].feed(data)
            self.audio.packets.append(SimpleNamespace(position=index * BLOCK, timestamp=due - BLOCK / RATE,
                                            frames=BLOCK, data=pcm, discontinuity=False))


def summary(samples):
    ordered = sorted(samples)
    if not ordered:
        return {"count": 0}
    return {"count": len(ordered), "median": statistics.median(ordered),
            "p95": ordered[math.ceil(len(ordered) * .95) - 1], "max": ordered[-1]}


class OutboxMeasurements:
    def __init__(self, queue, *, track_receive=False):
        self.peak = 0
        self.full = 0
        self.queued_at = {}
        self.send_start = {}
        self.wait_ms = []
        original_put, original_get = queue.put_nowait, queue.get_nowait

        def put(message):
            try:
                original_put(message)
            except asyncio.QueueFull:
                self.full += 1
                raise
            self.peak = max(self.peak, queue.qsize())
            if isinstance(message, bytes):
                self.queued_at[id(message)] = time.perf_counter()

        def get():
            message = original_get()
            if isinstance(message, bytes):
                now = time.perf_counter()
                stamp = self.queued_at.pop(id(message), None)
                header_size, = struct.unpack_from("<I", message)
                header = json.loads(message[4:4 + header_size])
                if stamp is not None and "cursor" in header:
                    self.wait_ms.append((now - stamp) * 1000)
                    if track_receive:
                        self.send_start[header["source"], header["cursor"]] = now
            return message

        queue.put_nowait = put
        queue.get_nowait = get


async def rpc(peer, message):
    await peer.send_json(message)
    async with asyncio.timeout(5):
        while True:
            received = await peer.receive()
            if received.type == WSMsgType.BINARY:
                header, payload = unpack(received.data)
            elif received.type == WSMsgType.TEXT:
                header, payload = received.json(), None
            else:
                raise RuntimeError(f"WebSocket closed before command {message['cmd']}")
            if header.get("id") == message["id"]:
                if not header["ok"]:
                    raise RuntimeError(header)
                return header, payload


async def bare_socket():
    payload = b"x" * (405_984)
    messages = 256

    async def echo(request):
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        async for received in socket:
            if received.data == "throughput":
                for _ in range(messages):
                    await socket.send_bytes(payload)
            else:
                await socket.send_str(received.data)
        return socket

    app = web.Application()
    app.router.add_get("/bench", echo)
    async with TestServer(app) as server, ClientSession() as client:
        async with client.ws_connect(server.make_url("/bench")) as peer, asyncio.timeout(15):
            samples = []
            for _ in range(300):
                start = time.perf_counter()
                await peer.send_str("ping")
                if (await peer.receive()).data != "ping":
                    raise RuntimeError("Unexpected echo response")
                samples.append((time.perf_counter() - start) * 1000)
            start = time.perf_counter()
            await peer.send_str("throughput")
            for _ in range(messages):
                if (await peer.receive_bytes()) != payload:
                    raise RuntimeError("WebSocket payload changed")
            elapsed = time.perf_counter() - start
    return {"smallMessageRttMs": summary(samples), "payloadBytes": len(payload),
            "payloadMessages": messages, "oneWayMiBPerSecond": messages * len(payload) / elapsed / 2**20}


async def backpressure(server, client, peer, backend, session, cursors, wire_stats):
    source = backend.sources["primary"]
    stream = source.stream
    packet = ARRAY_FRAME.pack(*range(25), 0x7f800000)
    burst = backend.outbox.maxsize + 4
    # Deliver a single burst without yielding to the writer to force its ordinary overflow path.
    for _ in range(burst):
        source.handle._deliver(packet)
    async with asyncio.timeout(5):
        async for _ in peer:
            pass
    async with client.ws_connect(server.make_url("/api/v3/session"), max_msg_size=16 * 2**20) as resumed:
        paired, _ = await rpc(resumed, {"cmd": "pair", "id": 1, "resume": session, "captureReplay": True})
        if not paired["captureReplay"]["pending"]:
            raise RuntimeError("Expected pending replay after a slow subscriber reconnects")
        reply, data = await rpc(resumed, {"cmd": "capture-replay", "id": 2, "cursors": cursors})
        offset, observed = 0, []
        for length in reply["lengths"]:
            header, _ = unpack(data[offset:offset + length])
            if header["stream"] == stream:
                observed.append(header["cursor"])
            offset += length + -length % 8
        expected = list(range(cursors[stream] + 1, cursors[stream] + burst + 1))
        if observed != expected or reply["gaps"] or not wire_stats.full:
            raise RuntimeError("The retained burst was not replayed in cursor order")

        # Drive a second gap while restricting retention, then check the advertised floor.
        backend.capture_journal.configure(max_bytes=2**20, max_events=2, max_frames=600000)
        for _ in range(burst):
            source.handle._deliver(packet)
        async with asyncio.timeout(5):
            async for _ in resumed:
                pass
    async with client.ws_connect(server.make_url("/api/v3/session"), max_msg_size=16 * 2**20) as resumed:
        await rpc(resumed, {"cmd": "pair", "id": 1, "resume": session, "captureReplay": True})
        after = {**cursors, stream: expected[-1]}
        reply, _ = await rpc(resumed, {"cmd": "capture-replay", "id": 2, "cursors": after})
        if stream not in reply["gaps"] or reply["floors"][stream] <= expected[-1] + 1:
            raise RuntimeError("An evicted portion was not reported")
    return {"burstMessages": burst, "initialOutboxFull": wire_stats.full, "firstCloseCode": peer.close_code,
            "recoveredInOrder": len(observed), "retentionGapReported": True,
            "secondBurstEvictedEvents": reply["floors"][stream] - expected[-1] - 1}


async def run_capture(blocks, speed=1.0, check_ordinals=False, stress=False):
    drivers = ReplayDrivers()
    app = create_app(access_code="loopback-benchmark")
    backend = app[STATE]
    expected_bytes = [sum(map(len, source)) for source in zip(*blocks)]
    expected_hashes = [hashlib.sha256(b"".join(source)).hexdigest() for source in zip(*blocks)]
    bytes_in, frames, faults = Counter(), Counter(), Counter()
    digests = [hashlib.sha256() for _ in SOURCES]
    cursors, transit_ms, received_at = {}, [], []
    socket_bytes = 0

    with patch("serial.Serial", drivers.open_serial), patch("backend.audio.open_audio", drivers.open_audio):
        async with TestServer(app) as server, ClientSession() as client:
            async with client.ws_connect(server.make_url("/api/v3/session"), max_msg_size=16 * 2**20) as peer:
                pair, _ = await rpc(peer, {"cmd": "pair", "id": 1, "code": "loopback-benchmark", "captureReplay": True})
                for index, source in enumerate(SOURCES):
                    settings = {"mode": "microphone"} if source == MIC else {
                        "mode": "serial", "path": source, "baudRate": 1250000,
                        "arrayFormat": {"revision": 1, "format": {"header": [], "footer": [0, 0, 128, 127],
                                                "channels": 25, "type": "float32", "idleTimeoutMs": 0}},
                    }
                    opened, _ = await rpc(peer, {"cmd": "open", "id": index + 2, "source": source, "settings": settings})
                    stream = opened["stream"]
                    cursors[stream] = backend.capture_journal.next_id(stream) - 1

                wire = OutboxMeasurements(backend.outbox, track_receive=True)
                start = time.perf_counter()

                async def receive():
                    nonlocal socket_bytes
                    while any(bytes_in[source] < size for source, size in zip(SOURCES, expected_bytes, strict=True)):
                        message = await peer.receive()
                        now = time.perf_counter()
                        if message.type != WSMsgType.BINARY:
                            raise RuntimeError(f"Unexpected WebSocket message {message.type}")
                        header, payload = unpack(message.data)
                        source, stream, cursor = header["source"], header["stream"], header["cursor"]
                        if cursor != cursors[stream] + 1:
                            raise RuntimeError(f"Unexpected capture cursor for {source}")
                        cursors[stream] = cursor
                        sent_at = wire.send_start.pop((source, cursor), None)
                        if sent_at is not None:
                            transit_ms.append((now - sent_at) * 1000)
                        received_at.append(now)
                        socket_bytes += len(message.data)
                        if source == MIC:
                            if header["first"] != frames[source] or header.get("droppedFrames"):
                                raise RuntimeError("PCM sample ordinal gap")
                            frames[source] += len(payload) // PCM_FRAME.size
                        else:
                            meta = header["array"]
                            if header["sequence"] != bytes_in[source]:
                                raise RuntimeError(f"Raw byte offset gap for {source}")
                            if check_ordinals and meta["rows"]:
                                first_values = np.frombuffer(payload, dtype="<f8", offset=meta["valuesStart"])[::25]
                                expected = np.arange(frames[source], frames[source] + meta["rows"])
                                if not np.array_equal(first_values, expected):
                                    raise RuntimeError(f"Parsed serial frame ordinal gap for {source}")
                            frames[source] += meta["rows"]
                            faults[source] += meta["failures"]
                            payload = payload[:meta["bytes"]]
                        bytes_in[source] += len(payload)
                        digests[SOURCES.index(source)].update(payload)

                async with asyncio.timeout(len(blocks) * BLOCK / (RATE * speed) + 10):
                    async with asyncio.TaskGroup() as tasks:
                        tasks.create_task(drivers.feed(blocks, start, speed))
                        tasks.create_task(receive())
                if [digest.hexdigest() for digest in digests] != expected_hashes:
                    raise RuntimeError("Captured payload differs from the input")
                journal = backend.capture_journal.diagnostics()
                journal["streams"] = {name: journal["streams"][source.stream] for name, source in backend.sources.items()}
                report = {
                    "inputSeconds": len(blocks) * BLOCK / RATE, "offeredSpeed": speed,
                    "receivedFrames": dict(frames), "rawPayloadBytes": dict(bytes_in), "arrayParserRejects": dict(faults),
                    "binaryCaptureMessageBytes": socket_bytes, "deliveredMiBPerSecond": socket_bytes / (received_at[-1] - start) / 2**20,
                    "outboxPeakMessages": wire.peak, "outboxFull": wire.full, "outboxWaitMs": summary(wire.wait_ms),
                    "sendStartToPythonReceiveMs": summary(transit_ms),
                    "drivers": {name: source.handle.capture_diagnostics() for name, source in backend.sources.items()},
                    "journal": journal,
                    "byteExact": True, "serialInputHasTestOrdinals": check_ordinals,
                }
                if stress:
                    report["backpressure"] = await backpressure(server, client, peer, backend, pair["session"], cursors, wire)
                return report


async def serve_capture(blocks, engine):
    drivers = ReplayDrivers()
    serial_bytes = [sum(len(block[index]) for block in blocks) for index in range(len(SERIAL_SOURCES))]
    app = create_app(engine=engine)
    backend = app[STATE]
    run = None
    wire = None

    def require_owner(request):
        key = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if not (permitted_origin(request) and backend.session and
                hmac.compare_digest(key.encode(), backend.session.encode())):
            raise web.HTTPForbidden()

    async def start(request):
        nonlocal run, wire
        require_owner(request)
        if run is not None or any(name not in backend.sources or not backend.sources[name].handle for name in SOURCES):
            raise web.HTTPConflict()
        seconds = (await request.json()).get("epochMs", 0) / 1000 - time.time()
        if seconds < 0 or seconds > 5:
            raise web.HTTPBadRequest()
        wire = OutboxMeasurements(backend.outbox)
        run = asyncio.create_task(drivers.feed(blocks, time.perf_counter() + seconds))
        return web.json_response({"scheduledAudioFrames": len(blocks) * BLOCK, "scheduledSerialBytes": serial_bytes})

    async def diagnostics(request):
        require_owner(request)
        return web.json_response({
            "completed": run is not None and run.done() and run.exception() is None,
            "outboxPeakMessages": wire.peak if wire is not None else 0,
            "outboxFull": wire.full if wire is not None else 0,
            "outboxWaitMs": summary(wire.wait_ms if wire is not None else []),
            "waveletHistory": backend.wavelet_history.diagnostics() if backend.wavelet_history is not None else None,
            "drivers": {name: source.handle.capture_diagnostics() for name, source in backend.sources.items()
                        if source.handle},
        })

    app.router.add_post("/api/benchmark/start", start)
    app.router.add_get("/api/benchmark/diagnostics", diagnostics)
    with patch("serial.Serial", drivers.open_serial), patch("backend.audio.open_audio", drivers.open_audio):
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        host, port = runner.addresses[0][:2]
        print(f"SerialPlotter V3: http://{host}:{port}/", flush=True)
        print(f"访问码: {backend.access_code}", flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            if run is not None:
                run.cancel()
                await asyncio.gather(run, return_exceptions=True)
            await runner.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=10)
    parser.add_argument("--speed", type=float, default=1)
    parser.add_argument("--recording", type=Path)
    parser.add_argument("--stress", action="store_true", help="Force outbox overflow and check replay and eviction")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--write-fixture", type=Path, help="Write the synthetic input as .spr and exit")
    parser.add_argument("--serve", action="store_true", help="Run the isolated V3 capture fixture server for Chrome replay")
    parser.add_argument("--engine", choices=("cpu", "cuda"), default="cpu")
    args = parser.parse_args()
    if not (1 <= args.seconds <= 240 and 1 <= args.speed <= 10) or args.output and args.output.exists():
        parser.error("Require 1–240 seconds, 1–10× speed and a new output path")
    if args.write_fixture and (args.recording or args.serve or args.write_fixture.exists()):
        parser.error("--write-fixture requires a new path and synthetic input")
    blocks = list(capture_blocks(math.floor(args.seconds * RATE / BLOCK), args.recording))
    if args.write_fixture:
        first, second, audio = zip(*blocks)
        save(args.write_fixture, b"".join(audio), (first, second))
        return
    if args.serve:
        asyncio.run(serve_capture(blocks, args.engine))
        return

    async def measure():
        return {
            "scope": "Python loopback, synthetic drivers, same process, no browser or physical hardware",
            "input": "recorded" if args.recording else "synthetic",
            "bareWebSocket": await bare_socket(),
            "capture": await run_capture(blocks, args.speed, check_ordinals=args.recording is None, stress=args.stress),
        }

    result = json.dumps(asyncio.run(measure()), indent=2) + "\n"
    if args.output:
        with args.output.open("x", encoding="utf-8") as output:
            output.write(result)
    print(result, end="")


if __name__ == "__main__":
    main()
