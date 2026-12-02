"""Loopback service for the SerialPlotter V3 workspace."""
import argparse
import asyncio
import json
import os
import re
import secrets
import struct
import time
import webbrowser
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web
from .capture_journal import CaptureJournal
from .js_kernel import JavaScriptKernel, KernelError, node_executable
from .live_projection import PENDING_CAPTURE_LIMIT, LiveCaptureProjection
from .raw_line_scanner import RawLineScanner
from .stft_stream import MAX_INPUT_POINTS, STFT_JOB_KINDS, StftStream, sample_ordinal
from .wavelet_pcm import WaveletPcmIndex


ROOT = Path(__file__).resolve().parent.parent
HEADER_LIMIT = 64 * 1024
MESSAGE_LIMIT = 24 * 1024 * 1024
ANALYSIS_REQUEST_LIMIT = 96 * 1024 * 1024
CAPTURE_REPLAY_BYTES = 1024 * 1024
CAPTURE_REPLAY_EVENTS = 128
SOURCE_ID = re.compile(r"[a-zA-Z0-9_-]{1,64}\Z")
ASSET_SUFFIXES = {".js", ".mjs", ".css", ".woff", ".woff2", ".png", ".svg", ".ico"}
KERNEL_ANALYSIS_KINDS = frozenset((
    "protocol-stream-check", "protocol-stream-open", "protocol-stream-batch", "protocol-stream-close",
    "protocol-csv-export", "protocol-text-export", "protocol-encode", "workspace-sync", "protocol-sync",
    "raw-replay-open", "raw-replay-batch", "raw-replay-close", "raw-replay-recover",
))


class RequestError(ValueError):
    def __init__(self, message, code="request"):
        super().__init__(message)
        self.code = code


class KernelHandoff(Exception):
    def __init__(self, kind, task=None):
        self.kind = kind
        self.task = task


def pack(header, payload=b""):
    metadata = json.dumps(header, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")).encode("utf-8")
    metadata += b" " * (-(4 + len(metadata)) % 8)
    if not 2 <= len(metadata) <= HEADER_LIMIT:
        raise ValueError("消息头大小无效")
    return struct.pack("<I", len(metadata)) + metadata + payload


def unpack(frame):
    if len(frame) < 6 or len(frame) > MESSAGE_LIMIT:
        raise ValueError("二进制消息大小无效")
    size, = struct.unpack_from("<I", frame)
    if not 2 <= size <= min(HEADER_LIMIT, len(frame) - 4):
        raise ValueError("消息头大小无效")
    header = json.loads(frame[4:4 + size])
    if not isinstance(header, dict):
        raise ValueError("消息头必须是对象")
    return header, frame[4 + size:]


async def default_transport(settings, on_bytes, **options):
    from .transport import open_transport
    return await open_transport(settings, on_bytes, **options)


def list_devices(kind):
    if kind == "serial":
        from serial.tools.list_ports import comports
        return [{"id": p.device, "name": p.description, "serialNumber": p.serial_number,
                 "vendorId": p.vid, "productId": p.pid} for p in
                sorted(comports(), key=lambda port: port.device)]
    if kind in ("input", "output"):
        from .audio import list_audio_devices
        return list_audio_devices(kind)
    raise RequestError("设备类型无效")


def analysis_kinds(kernel_available=False):
    from .history_jobs import HISTORY_JOB_KINDS
    from .signal_jobs import SIGNAL_JOB_KINDS
    kinds = HISTORY_JOB_KINDS | SIGNAL_JOB_KINDS | STFT_JOB_KINDS | {"wavelet", "wavelet-history", "system-response",
                                                                  "protocol-decode", "array-frame-replay"}
    return sorted(kinds | KERNEL_ANALYSIS_KINDS if kernel_available else kinds)


def run_analysis(body, interpolation_cache=None, kernel_available=False, engine=None):
    started = time.perf_counter()
    from .history_jobs import history_job, supports_history_job
    from .job_wire import decode_job, encode_job
    from .signal_jobs import SIGNAL_JOB_KINDS, signal_job
    from .wavelet_jobs import wavelet_job
    task = decode_job(body)
    if not isinstance(task, dict) or not isinstance(task.get("kind"), str):
        raise RequestError("分析任务类型无效")
    kind = task["kind"]
    if kind in STFT_JOB_KINDS:
        raise KernelHandoff(kind, task)
    if kind == "wavelet-history" or kind == "wavelet" and any(key in task for key in ("pcmRead", "arrayRead", "workspaceRead")):
        raise KernelHandoff("wavelet-history", task)
    if kernel_available and kind in ("fft", "pairSpectrum") and "workspaceRead" in task:
        raise KernelHandoff("workspace-frequency-input", task)
    if kernel_available and kind in KERNEL_ANALYSIS_KINDS:
        raise KernelHandoff(kind)
    if kind == "wavelet":
        result = wavelet_job(task, engine=engine)
    elif kind == "array-frame-replay":
        from .array_stream import replay_array
        result = replay_array(task)
    elif kind == "system-response":
        from .system_response import system_response
        result = system_response(task)
    elif kind == "protocol-decode":
        from .protocol_jobs import ProtocolJobError, protocol_job
        if kernel_available and task.get("mappingKey"):
            raise KernelHandoff(kind)
        try:
            result = protocol_job(task)
        except ProtocolJobError as error:
            if kernel_available and error.code == "protocol-schema-unsupported":
                raise KernelHandoff(kind) from error
            raise
    elif kind in SIGNAL_JOB_KINDS:
        result = signal_job(task, interpolation_cache)
    elif supports_history_job(task):
        result = history_job(task)
    elif kernel_available and kind in ("monitor-search", "text-count", "text-prepare", "text-export"):
        raise KernelHandoff(kind)
    else:
        raise RequestError("Python 后端尚未支持此分析任务", "analysis-kind")
    try:
        encoded = encode_job(result)
    except ValueError as error:
        if kind == "protocol-decode":
            code = "protocol-batch-limit" if len(task["records"]) > 1 else "protocol-wire-limit"
            raise RequestError(str(error), code) from error
        raise
    return encoded, (time.perf_counter() - started) * 1000


def run_workspace_spectrum(task, inputs, interpolation_cache):
    from .job_wire import encode_job
    from .signal_jobs import signal_job
    snapshots = inputs["snapshots"]
    size = 2 if task["kind"] == "pairSpectrum" else 1
    if len(snapshots) != size or any(snapshot is None for snapshot in snapshots):
        raise RequestError("同步表频谱窗口已变化", "stale-workspace-window")
    task.pop("workspaceRead")
    task["workspacePair" if size == 2 else "workspaceSamples"] = snapshots if size == 2 else snapshots[0]
    return encode_job(signal_job(task, interpolation_cache))


@dataclass(slots=True)
class SpectrogramInput:
    key: tuple
    stream: StftStream
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    subscribers: dict[str, int] = field(default_factory=dict)


@dataclass(slots=True)
class SpectrogramSubscription:
    source: SpectrogramInput
    retention: int
    cursor: int | None = None


class Source:
    def __init__(self, key, settings):
        self.key, self.settings = key, settings
        self.stream = secrets.token_hex(8)
        self.handle = None
        self.opening = None
        self.sequence = 0
        self.visible = settings.get("visible") is not False
        self.capture_after = float("-inf")
        self.state = "opening"
        self.detail = None
        self.trace_gap = False
        self.array_stream = None
        self.array_revision = None
        self.array_format = None
        self.array_timer = None
        self.raw_stream = None
        self.raw_revision = None
        self.raw_format = None
        self.raw_timer = None
        self.protocol = None
        self.protocol_lock = asyncio.Lock()
        self.protocol_handoff = None
        self.protocol_handoff_bytes = 0
        self.line_scanner = RawLineScanner()
        self.capture_counts = Counter()

    def stop_array_timer(self):
        if self.array_timer is not None:
            self.array_timer.cancel()
            self.array_timer = None

    def set_array_format(self, specification):
        if specification is None:
            self.stop_array_timer()
            self.array_stream = self.array_revision = None
            self.array_format = None
            return
        from .array_stream import ArrayStream
        revision, settings = specification.get("revision"), specification.get("format")
        if type(revision) is not int or revision < 0 or not isinstance(settings, dict):
            raise RequestError("Data_Array 规则版本无效")
        stream = ArrayStream(settings)
        self.stop_array_timer()
        self.array_stream = stream
        self.array_revision = revision
        self.array_format = settings

    def stop_raw_timer(self):
        if self.raw_timer is not None:
            self.raw_timer.cancel()
            self.raw_timer = None

    def set_raw_format(self, specification):
        if specification is None:
            self.stop_raw_timer()
            self.raw_stream = self.raw_revision = self.raw_format = None
            return
        from .raw_stream import RawStreamFramer
        revision, settings = specification.get("revision"), specification.get("format")
        maximum = settings.get("maxFrameBytes", 0) if isinstance(settings, dict) else 0
        if type(revision) is not int or revision < 0 or type(maximum) is not int or not 64 <= maximum <= 67108864:
            raise RequestError("Raw_Data 分段规则无效")
        stream = RawStreamFramer(maximum, settings.get("idleTimeoutMs", 0))
        self.stop_raw_timer()
        self.raw_stream, self.raw_revision, self.raw_format = stream, revision, settings

    def byte_event(self, data):
        sequence = self.sequence
        self.sequence += len(data)
        header = {"event": "bytes", "source": self.key, "stream": self.stream, "sequence": sequence,
                  "timestamp": time.time_ns() / 1e6}
        raw = bytes(data)
        if self.raw_stream is not None:
            scanner = self.raw_stream
            before = scanner.pending_length
            cuts = scanner.append(len(raw), time.perf_counter() * 1000)
            header["raw"] = {"revision": self.raw_revision, "before": before,
                             "ends": cuts.cut_offsets, "gapBefore": cuts.gap_before}
        if self.array_stream is None:
            return header, raw
        entries, packed, base, consumed, failures, timed_out = self.array_stream.append(
            raw, sequence, time.perf_counter() * 1000)
        from .array_stream import pack_entries
        positions = pack_entries(entries)
        data_start = (len(raw) + 7) // 8 * 8
        values_start = (data_start + len(positions) + 7) // 8 * 8
        header["array"] = {"revision": self.array_revision, "bytes": len(raw), "rows": len(entries),
                           "valuesStart": values_start, "base": base, "consumed": consumed,
                           "failures": failures, "timeout": timed_out}
        payload = b"".join((raw, b"\0" * (data_start - len(raw)), positions,
                            b"\0" * (values_start - data_start - len(positions)), packed))
        return header, payload


class Backend:
    def __init__(self, access_code, engine, transport_open):
        self.access_code = access_code
        self.engine = engine
        self.pair_lock = asyncio.Lock()
        self.transport_open = transport_open
        self.instance = secrets.token_hex(12)
        self.session = None
        self.socket = None
        self.outbox = None
        self.sources = {}
        self.retired_sources = {}
        self.capture_journal = CaptureJournal(max_bytes=64 * 1024 * 1024, max_events=32768)
        self.capture_live = True
        self.capture_client = False
        self.capture_line_projection = False
        self.interpolation_cache = None
        self.kernel_executable = node_executable()
        self.history_kernel = self.workspace_kernel = self.capture_kernel = None
        self.release_task = None
        self.calculator = None
        self.analysis = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plot-v3-analysis")
        workers = max(1, min(12, (os.cpu_count() or 4) - 2))
        self.analysis_jobs = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="plot-v3-jobs")
        self.analysis_slots = asyncio.Semaphore(workers)
        self.wavelet_pending = None
        self.wavelet_window = None
        self.wavelet_history = None
        self.wavelet_pcm = WaveletPcmIndex()
        self.spectrogram_inputs = {}
        self.spectrogram_subscriptions = {}
        self.capture_queue_high_water = 0
        self.capture_queue_overflows = 0
        self.capture_replayed = 0
        self.capture_reported_missing = 0

    def publish_capture(self, source, header, payload=None):
        stream = source.stream
        header["cursor"] = self.capture_journal.next_id(stream)
        if header["event"] == "pcm" and payload:
            self.wavelet_pcm.append(header, len(payload) // (4 * header["channels"]),
                                    self.capture_journal.bounds(stream)[0])
        elif "array" in header and payload and source.array_format is not None:
            self.wavelet_pcm.append_array(header, len(payload), source.array_format["channels"],
                                          self.capture_journal.bounds(stream)[0])
        if self.capture_line_projection and header["event"] == "bytes" and payload:
            raw_length = header.get("array", header.get("protocol", {})).get("bytes", len(payload))
            state, flags = source.line_scanner.scan(payload[:raw_length])
            header["rawLineCuts"] = {**state, "start": len(payload)}
            payload += flags
        packet = pack(header, payload if payload is not None else b"")
        if header["event"] == "pcm":
            count = len(payload) // (4 * header["channels"])
            source.capture_counts["audioFrames"] += count
            source.capture_counts["audioDroppedFrames"] += header.get("droppedFrames", 0)
        elif "recordCount" in header:
            count = header["recordCount"]
            source.capture_counts["protocolRecords"] += count
        elif "array" in header:
            count = header["array"]["rows"]
            source.capture_counts["arrayRecords"] += count
            source.capture_counts["arrayRejected"] += header["array"].get("failures", 0)
        elif "raw" in header:
            raw = header["raw"]
            count = len(raw["ends"]) + bool(raw["gapBefore"] and raw["before"])
        else:
            count = int(header["event"] in ("bytes", "raw-idle"))
        if header.get("protocol", {}).get("error"):
            source.capture_counts["protocolErrorEvents"] += 1
        source.capture_counts["archivedEvents"] += 1
        self.capture_journal.append(stream, packet, frames=count)
        if (not self.capture_live or self.socket is None or self.socket.closed or self.outbox is None or
                header["event"] == "tx" and not self.capture_client):
            return
        try:
            self.outbox.put_nowait(header if payload is None else packet)
            self.capture_queue_high_water = max(self.capture_queue_high_water, self.outbox.qsize())
        except asyncio.QueueFull:
            self.capture_queue_overflows += 1
            # Close the subscription and surface its transport gap on reconnect.
            for source in self.sources.values():
                source.trace_gap = True
            asyncio.create_task(self.socket.close(code=1013, message=b"Subscriber behind"))

    def publish_acquisition(self, source, meta, payload=None, arrival=None):
        if source.protocol_handoff is not None:
            if payload is not None:
                source.protocol_handoff_bytes += len(payload)
                if source.protocol_handoff_bytes > PENDING_CAPTURE_LIMIT:
                    source.state, source.visible, source.trace_gap = "error", False, True
                    source.protocol_handoff.append(({"event": "source", "source": source.key,
                        "stream": source.stream, "state": "error", "error": "帧解析切换积压超过 8 MiB，当前来源已暂停接收"},
                        None, None))
                    return
                arrival = time.perf_counter() * 1000
            source.protocol_handoff.append((meta, payload, arrival))
            return
        protocol = source.protocol
        if protocol is not None and payload is None:
            protocol.publish_after_reads(meta)
        elif protocol is not None and protocol.accepting:
            protocol.receive(meta, payload, arrival)
        else:
            self.publish_capture(source, meta, payload)

    def retained_sources(self):
        return (*self.sources.values(), *self.retired_sources.values())

    async def pair(self, socket, command, outbox):
        async with self.pair_lock:
            if self.release_task and not self.release_task.done():
                await asyncio.shield(self.release_task)
            code, resume = command.get("code"), command.get("resume")
            if self.socket is not None and not self.socket.closed:
                raise RequestError("该后端已绑定其它网页", "workspace-busy")
            resume_ok = isinstance(resume, str) and self.session and secrets.compare_digest(
                resume.encode("utf-8"), self.session.encode("utf-8"))
            code_ok = isinstance(code, str) and len(code) <= 256 and secrets.compare_digest(
                code.encode("utf-8"), self.access_code.encode("utf-8"))
            if not code_ok and not resume_ok:
                raise RequestError("Python 后端访问码无效", "access-code")
            if self.session and not resume_ok:
                if command.get("takeover") is not True:
                    raise RequestError("原会话仍持有设备，请使用原网页恢复", "workspace-reserved")
                await self.release()
            self.session = self.session or secrets.token_urlsafe(24)
            if not resume_ok:
                self.capture_queue_high_water = self.capture_queue_overflows = 0
                self.capture_replayed = self.capture_reported_missing = 0
                from .signal_jobs import WorkspaceInterpolationCache
                self.interpolation_cache = WorkspaceInterpolationCache()
                if self.kernel_executable:
                    self.history_kernel = JavaScriptKernel("analysis", self.kernel_executable)
                    self.workspace_kernel = JavaScriptKernel("workspace", self.kernel_executable)
                    self.capture_kernel = JavaScriptKernel("capture", self.kernel_executable)
            self.socket, self.outbox = socket, outbox
            replay = command.get("captureReplay") is True
            self.capture_client = replay
            self.capture_line_projection = command.get("rawLineProjection") is True
            retained = self.retained_sources()
            self.capture_live = not (resume_ok and replay and retained)
            return {"instance": self.instance, "session": self.session, "engine": self.engine,
                    "analysisKinds": analysis_kinds(self.history_kernel is not None),
                    "protocolKernel": self.history_kernel is not None,
                    "rawFollowKernel": self.capture_kernel is not None,
                    "strictCaptureProjection": self.history_kernel is not None,
                    "captureReplay": {"pending": not self.capture_live, "retention": True},
                    "sources": [{"id": source.key, "state": source.state, "info": source.detail,
                                 "stream": source.stream, "sequence": source.sequence,
                                 "visible": source.visible, "arrayRevision": source.array_revision,
                                 "arrayFormat": source.array_format, "rawRevision": source.raw_revision,
                                 "rawFormat": source.raw_format,
                                 "protocolRevision": (source.protocol.specification or {}).get("revision") if source.protocol else None,
                                 "protocolFormat": (source.protocol.specification or {}).get("format") if source.protocol else None,
                                 "rawFollowRevision": (source.protocol.raw_follow or {}).get("revision") if source.protocol else None,
                                 "rawFollowFormat": (source.protocol.raw_follow or {}).get("format") if source.protocol else None,
                                 "gap": source.trace_gap and not replay}
                                for source in retained]}

    def replay_capture(self, requested):
        if self.capture_live:
            raise RequestError("当前连接未等待恢复采集", "capture-live")
        if not isinstance(requested, dict) or len(requested) > 32 or any(
                type(value) is not int or not 0 <= value < 2**53 for value in requested.values()):
            raise RequestError("恢复位置无效")
        retained = self.retained_sources()
        cursors = {source.stream: requested.get(source.stream, self.capture_journal.next_id(source.stream) - 1)
                   for source in retained}
        for stream, cursor in cursors.items():
            if cursor >= self.capture_journal.next_id(stream):
                raise RequestError("恢复位置超出保留记录")
        batch = self.capture_journal.read_merged(cursors, max_events=CAPTURE_REPLAY_EVENTS, max_bytes=CAPTURE_REPLAY_BYTES)
        self.capture_replayed += len(batch.events)
        self.capture_reported_missing += sum(batch.floors[stream] - 1 - cursors[stream] for stream in batch.gaps)
        chunks = []
        lengths = []
        for event in batch.events:
            length = len(event.packet)
            lengths.append(length)
            chunks.extend((event.packet, b"\0" * (-length % 8)))
        # The response is enqueued in this same event-loop turn before any newly
        # arriving capture packet can enter the live outbox.
        self.capture_live = not any(batch.pending.values()) and not self.outbox.full()
        reply = {"lengths": lengths, "floors": batch.floors, "heads": batch.heads, "gaps": list(batch.gaps),
                 "cursors": batch.next_after, "live": self.capture_live}
        if self.capture_live:
            reply["states"] = {source.stream: source.state for source in retained}
        return reply, b"".join(chunks)

    async def open(self, key, settings):
        if not self.session or self.release_task and not self.release_task.done():
            raise RequestError("Python 会话正在退出", "workspace-releasing")
        previous = self.sources.get(key)
        if previous and previous.state not in ("error", "disconnected"):
            return {"info": previous.detail, "state": previous.state, "stream": previous.stream}
        if previous:
            await self.close_source(key, retain=True)
        if len(self.sources) >= 32:
            raise RequestError("此实例已达到来源上限", "source-limit")
        if not isinstance(settings, dict):
            raise RequestError("来源配置无效")
        source = Source(key, settings)
        source.set_array_format(settings.get("arrayFormat"))
        source.set_raw_format(settings.get("rawFormat"))
        retired = self.retired_sources.pop(key, None)
        if retired is not None:
            same_kind = all(settings.get(name) == retired.settings.get(name)
                            for name in ("mode", "audioDeviceId", "audioKind"))
            if same_kind:
                source.stream, source.sequence = retired.stream, retired.sequence
            else:
                self.capture_journal.clear_source(retired.stream)
                self.wavelet_pcm.discard(retired.stream)
        self.sources[key] = source

        def is_current():
            return self.sources.get(key) is source

        def state(event, error=None):
            if not is_current():
                return
            if event != "peer-disconnected":
                source.state = event
            meta = {"event": "source", "source": key, "state": event,
                    "error": str(error) if error else None, "stream": source.stream}
            if event in ("error", "disconnected"):
                self.publish_acquisition(source, meta)
            else:
                self.publish_capture(source, meta)

        def publish_boundary(meta):
            self.publish_acquisition(source, meta)

        def receive(data):
            if is_current() and data and source.visible:
                protocol = source.protocol
                chunk_size = 4096 if protocol or source.protocol_handoff is not None else 65536
                for offset in range(0, len(data), chunk_size):
                    if not source.visible:
                        return
                    meta, payload = source.byte_event(data[offset:offset + chunk_size])
                    self.publish_acquisition(source, meta, payload)
                source.stop_array_timer()
                scanner = source.array_stream
                if scanner is not None and scanner.pending and scanner.timeout:
                    def flush():
                        source.array_timer = None
                        scanner.pending = b""
                        if is_current() and source.visible:
                            publish_boundary({"event": "array-idle", "source": key, "stream": source.stream,
                                              "sequence": source.sequence, "revision": source.array_revision,
                                              "timestamp": time.time_ns() / 1e6})
                    source.array_timer = asyncio.get_running_loop().call_later(scanner.timeout / 1000, flush)
                source.stop_raw_timer()
                raw_scanner = source.raw_stream
                if raw_scanner is not None and raw_scanner.idle_deadline_ms is not None:
                    loop = asyncio.get_running_loop()

                    def schedule_raw():
                        delay = max(0, raw_scanner.idle_deadline_ms / 1000 - time.perf_counter())
                        source.raw_timer = loop.call_later(delay, flush_raw)

                    def flush_raw():
                        source.raw_timer = None
                        if raw_scanner.flush_idle(time.perf_counter() * 1000) and is_current() and source.visible:
                            publish_boundary({"event": "raw-idle", "source": key, "stream": source.stream,
                                              "sequence": source.sequence, "revision": source.raw_revision,
                                              "timestamp": time.time_ns() / 1e6})
                        elif raw_scanner.idle_deadline_ms is not None:
                            schedule_raw()

                    schedule_raw()

        audio_metadata = None
        local_epoch = time.time() - time.perf_counter()

        def note_audio(metadata):
            nonlocal audio_metadata
            audio_metadata = metadata

        def receive_audio(first, rate, values):
            if is_current() and source.visible:
                timestamp = (local_epoch + audio_metadata.monotonic_time) * 1000 if audio_metadata else (
                    time.time_ns() / 1e6 - (len(values) - 1) * 1000 / rate)
                if timestamp < source.capture_after:
                    return
                source.sequence = first + len(values)
                self.publish_capture(source, {"event": "pcm", "source": key, "stream": source.stream,
                           "first": first, "rate": rate, "channels": values.shape[1],
                           "timestamp": timestamp,
                           "discontinuity": bool(audio_metadata and audio_metadata.discontinuity),
                           "droppedFrames": audio_metadata.dropped_frames if audio_metadata else 0},
                          values.astype("<f4", copy=False).tobytes())

        async def start():
            await self.set_source_protocol(source, settings.get("protocolFormat"), settings.get("rawFollowFormat"))
            if settings.get("mode") == "microphone":
                from .audio import open_audio
                source.handle = await open_audio(settings, receive_audio,
                                                 on_error=lambda error: state("error", error),
                                                 on_metadata=note_audio)
                info = source.handle.info
                source.detail = {**info, "label": info["name"], "trackRate": info["deviceSampleRate"],
                                 "channels": info["channelCount"]}
                state("connected")
            else:
                source.handle = await self.transport_open(settings, receive, on_status=state)

        source.opening = asyncio.create_task(start())
        try:
            await asyncio.shield(source.opening)
            if not is_current():
                raise RequestError("打开来源的请求已取消", "source-closed")
            return {"info": source.detail, "state": source.state, "stream": source.stream}
        except BaseException:
            if is_current():
                await self.close_source(key, retain=retired is not None)
            raise
        finally:
            source.opening = None

    async def close_source(self, key, retain=False):
        source = self.sources.pop(key, None)
        if source is None:
            if not retain:
                retired = self.retired_sources.pop(key, None)
                if retired is not None:
                    self.capture_journal.clear_source(retired.stream)
                    self.wavelet_pcm.discard(retired.stream)
            return
        source.stop_array_timer()
        source.stop_raw_timer()
        if source.opening is not None:
            await asyncio.gather(asyncio.shield(source.opening), return_exceptions=True)
        try:
            async with source.protocol_lock:
                if source.protocol is not None:
                    await source.protocol.close()
        finally:
            if retain:
                if source.state != "disconnected":
                    source.state = "disconnected"
                    self.publish_capture(source, {"event": "source", "source": key, "stream": source.stream,
                                                  "state": source.state})
                self.retired_sources[key] = source
            else:
                self.capture_journal.clear_source(source.stream)
                self.wavelet_pcm.discard(source.stream)
            if source.handle is not None:
                handle, source.handle = source.handle, None
                await handle.close()

    async def set_source_protocol(self, source, specification, raw_follow=None):
        for spec in (specification, raw_follow):
            if spec is not None and (
                    self.capture_kernel is None or not isinstance(spec, dict) or
                    type(spec.get("revision")) is not int or spec["revision"] < 0 or
                    not isinstance(spec.get("format"), dict)):
                raise RequestError("帧解析配置无效")
        def publish(meta, payload):
            self.publish_capture(source, {**meta, "source": source.key, "stream": source.stream}, payload)

        def fault(error):
            source.state, source.visible = "error", False
            self.publish_capture(source, {"event": "source", "source": source.key, "stream": source.stream,
                                          "state": "error", "error": str(error)})

        async with source.protocol_lock:
            if source.protocol is None and specification is None and raw_follow is None:
                return
            # A retiring projector may still publish older reads. Hold newer
            # acquisition events until its final boundary has entered the journal.
            handoff = source.protocol_handoff = []
            source.protocol_handoff_bytes = 0
            try:
                previous, source.protocol = source.protocol, None
                if previous is not None:
                    await previous.close()
                if specification is not None or raw_follow is not None:
                    protocol = LiveCaptureProjection(source.stream, self.capture_kernel, specification, raw_follow, publish, fault)
                    await protocol.start()
                    source.protocol = protocol
            finally:
                source.protocol_handoff = None
                for item in handoff:
                    self.publish_acquisition(source, *item)

    async def release(self):
        if self.release_task is None or self.release_task.done():
            self.release_task = asyncio.create_task(self._release_sources())
        await asyncio.shield(self.release_task)

    async def _release_sources(self):
        await asyncio.gather(*(self.close_source(key) for key in (*self.sources, *self.retired_sources)),
                             return_exceptions=True)
        await asyncio.gather(*(kernel.close() for kernel in
                               (self.history_kernel, self.workspace_kernel, self.capture_kernel) if kernel is not None),
                             return_exceptions=True)
        self.history_kernel = self.workspace_kernel = self.capture_kernel = None
        self.session = None
        self.interpolation_cache = None
        self.wavelet_pcm.clear()
        self.wavelet_history = None
        self.clear_spectrograms()

    def clear_spectrograms(self):
        self.spectrogram_subscriptions.clear()
        self.spectrogram_inputs.clear()

    def open_spectrogram(self, task):
        source_key = task.get("sourceKey")
        if not isinstance(source_key, str) or not 0 < len(source_key) <= 1024:
            raise RequestError("STFT 来源标识无效")
        if len(self.spectrogram_subscriptions) >= 256:
            raise RequestError("STFT 订阅数量超过限制", "spectrogram-limit")
        stream = StftStream(task.get("windowPoints"), sample_rate=task.get("sampleRate"),
                            overlap_percent=task.get("overlapPercent", 75), window_type=task.get("windowType", "hann"),
                            remove_dc=task.get("removeDc", True), retain_columns=task.get("retainColumns", 1024))
        key = (source_key, *stream.key)
        source = self.spectrogram_inputs.get(key)
        if source is None:
            if len(self.spectrogram_inputs) >= 64:
                raise RequestError("STFT 来源数量超过限制", "spectrogram-limit")
            source = self.spectrogram_inputs[key] = SpectrogramInput(key, stream)
        ident, retention = secrets.token_urlsafe(18), stream.retain_columns
        source.subscribers[ident] = retention
        source.stream.set_retention(max(source.subscribers.values()))
        self.spectrogram_subscriptions[ident] = SpectrogramSubscription(source, retention)
        return {"subscriptionId": ident, "windowPoints": stream.window_points, "fftSize": stream.fft_size,
                "hop": stream.hop, "retainColumns": retention}

    def close_spectrogram(self, ident):
        subscription = self.spectrogram_subscriptions.pop(ident, None)
        if subscription is not None:
            source = subscription.source
            del source.subscribers[ident]
            if source.subscribers:
                source.stream.set_retention(max(source.subscribers.values()))
            else:
                self.spectrogram_inputs.pop(source.key)
        return {}

    async def spectrogram_workspace_samples(self, reference):
        key, token = reference.get("key"), reference.get("token")
        protocol, computed = (reference.get(name, False) for name in ("protocol", "computed"))
        if (not isinstance(key, str) or not isinstance(token, str) or
                type(protocol) is not bool or type(computed) is not bool or protocol and computed):
            raise RequestError("STFT 同步表输入引用无效")
        if self.workspace_kernel is None:
            return None
        try:
            series, = await self.workspace_kernel.run({"kind": "protocol-sync" if protocol else "workspace-sync",
                "operation": "computed-wavelet-samples" if computed else "wavelet-samples",
                "key": key, "token": token, "ranges": [reference], "allowPartialSampleRange": True})
            return series
        except KernelError as error:
            if error.code in ("stale-workspace-window", "backend-kernel-reset"):
                return None
            raise

    async def analyze_spectrogram(self, task):
        from .job_wire import encode_job

        kind = task["kind"]
        if kind == "spectrogram-open":
            return encode_job(self.open_spectrogram(task))
        ident = task.get("subscriptionId")
        if not isinstance(ident, str):
            raise RequestError("STFT 订阅标识无效")
        if kind == "spectrogram-close":
            return encode_job(self.close_spectrogram(ident))

        subscription = self.spectrogram_subscriptions.get(ident)

        def ensure_subscription():
            if subscription is None or self.spectrogram_subscriptions.get(ident) is not subscription:
                raise RequestError("STFT 订阅已失效", "spectrogram-subscription-stale")

        ensure_subscription()
        source = subscription.source
        async with source.lock:
            ensure_subscription()
            first, values, cuts = task.get("first"), task.get("values"), task.get("cuts", ())
            start, end = task.get("requestFirst"), task.get("requestEnd")
            explicit = start is not None or end is not None
            if not explicit and subscription.cursor is not None:
                start = subscription.cursor
            references = [(name, task[name]) for name in ("pcmRead", "arrayRead", "workspaceRead") if name in task]
            if len(references) > 1 or references and values is not None:
                raise RequestError("STFT 只能从一个输入读取样点")
            snapshot = workspace = unavailable_end = None
            if references:
                name, reference = references[0]
                sample_ordinal(first)
                if not isinstance(reference, dict):
                    raise RequestError("STFT 输入引用无效")
                if name == "workspaceRead":
                    ranges = reference.get("ranges")
                    if ranges is not None:
                        if not isinstance(ranges, list) or len(ranges) != 1 or not isinstance(ranges[0], dict):
                            raise RequestError("STFT 同步表输入引用无效")
                        reference = {**reference, **ranges[0]}
                    if "range" in reference:
                        if not isinstance(reference["range"], dict):
                            raise RequestError("STFT 同步表输入引用无效")
                        reference = {**reference, **reference["range"]}
                ref_first, ref_end = reference.get("first"), reference.get("end")
                if (type(ref_first) is not int or type(ref_end) is not int or
                        not 0 < ref_end - ref_first <= MAX_INPUT_POINTS):
                    raise RequestError("STFT 输入引用区间无效")
                unavailable_end = sample_ordinal(first + ref_end - ref_first)
                if name == "workspaceRead":
                    reference = {"clipFirst": ref_first, "clipEnd": ref_end, **reference}
                    workspace = await self.spectrogram_workspace_samples(reference)
                else:
                    snapshot = self.wavelet_pcm.snapshot(self.capture_journal, reference, partial=True)
                ensure_subscription()

            def compute():
                data = snapshot.read() if snapshot is not None else workspace
                input_values, input_cuts = (values, cuts) if data is None else (data["values"], [*cuts, *data["cuts"]])
                result = source.stream.read(first, input_values, input_cuts, request_first=start, request_end=end,
                                            unavailable_end=unavailable_end, limit=subscription.retention)
                return encode_job(result), result["nextFirst"]

            job = asyncio.get_running_loop().run_in_executor(self.analysis_jobs, compute)
            try:
                response, next_first = await asyncio.shield(job)
            except asyncio.CancelledError:
                await asyncio.gather(job, return_exceptions=True)
                raise
            ensure_subscription()
            if not explicit:
                subscription.cursor = next_first
            return response

    async def analyze_wavelet_history(self, task):
        from .job_wire import encode_job
        from .wavelet_jobs import wavelet_job
        from .wavelet_stream import WAVELET_HISTORY_BATCH_SIZE, WaveletHistory

        direct = task["kind"] == "wavelet"
        blocks = [task] if direct else task.get("blocks")
        if not isinstance(blocks, list) or not 1 <= len(blocks) <= WAVELET_HISTORY_BATCH_SIZE:
            raise RequestError("小波历史块批次无效")
        snapshots, workspace_groups, workspace_inputs = {}, {}, {}
        for block in blocks:
            if not isinstance(block, dict):
                raise RequestError("小波历史块无效")
            reference = block.get("pcmRead", block.get("arrayRead"))
            if reference is not None:
                snapshot = self.wavelet_pcm.snapshot(self.capture_journal, reference)
                if snapshot is None:
                    raise RequestError("采集样点已移出后端保留范围", "wavelet-input-stale")
                snapshots[id(reference)] = snapshot
            workspace_read = block.get("workspaceRead")
            if workspace_read is not None:
                if reference is not None or not isinstance(workspace_read, dict):
                    raise RequestError("小波同步表输入引用无效")
                key, token = workspace_read.get("key"), workspace_read.get("token")
                protocol, computed = (workspace_read.get(name, False) for name in ("protocol", "computed"))
                if (not isinstance(key, str) or not isinstance(token, str) or
                        type(protocol) is not bool or type(computed) is not bool or protocol and computed):
                    raise RequestError("小波同步表输入引用无效")
                workspace_groups.setdefault((key, token, protocol, computed), []).append((block, workspace_read))

        for (key, token, protocol, computed), requests in workspace_groups.items():
            if self.workspace_kernel is None:
                raise RequestError("小波同步表尚未就绪", "wavelet-input-stale")
            try:
                kind = "protocol-sync" if protocol else "workspace-sync"
                operation = "computed-wavelet-samples" if computed else "wavelet-samples"
                series = await self.workspace_kernel.run({"kind": kind, "operation": operation,
                                                          "key": key, "token": token,
                                                          "ranges": [reference for _, reference in requests]})
            except KernelError as error:
                if error.code in ("stale-workspace-window", "backend-kernel-reset"):
                    raise RequestError(str(error), "wavelet-input-stale") from error
                raise
            for (block, _), samples in zip(requests, series, strict=True):
                workspace_inputs[id(block)] = samples

        def read_pcm(reference):
            return snapshots[id(reference)].read()

        if not direct and self.wavelet_history is None:
            self.wavelet_history = WaveletHistory()
        history, engine = self.wavelet_history, self.engine

        def compute():
            if direct:
                data = workspace_inputs[id(task)] if workspace_inputs else read_pcm(task.get("pcmRead", task.get("arrayRead")))
                return encode_job(wavelet_job({**task, **data}, engine=engine))
            prepared = [{**block, "task": {**block["task"], **workspace_inputs[id(block)]}}
                        if id(block) in workspace_inputs else {**block, "pcmRead": block.get("pcmRead", block.get("arrayRead"))}
                        for block in blocks]
            return encode_job(history.run(prepared, read_pcm, engine))

        return await asyncio.get_running_loop().run_in_executor(self.analysis, compute)

    async def dispose(self):
        await self.release()
        await asyncio.gather(*(asyncio.to_thread(pool.shutdown, cancel_futures=True)
                               for pool in (self.analysis, self.analysis_jobs)))

    def wavelet(self, command, payload, snapshot=None):
        import numpy as np
        from .wavelet import MorletTransform
        if snapshot is not None:
            samples = snapshot.read()
            values, cuts = samples["values"], samples["cuts"]
        else:
            if not payload or len(payload) % 8 or len(payload) // 8 > 2_500_000:
                raise RequestError("小波输入样本长度无效")
            values, cuts = np.frombuffer(payload, dtype="<f8"), command.get("cuts", ())
        stream = command.get("windowStream")
        stream_key = (command.get("workspaceSession"), stream)
        first = command.get("inputFirst")
        end = command.get("inputEnd")
        payload_first = command.get("payloadFirst")
        if stream is not None:
            if (not isinstance(stream, str) or len(stream) > 256 or
                    not all(type(i) is int for i in (first, payload_first, end)) or
                    not 0 <= first <= payload_first < end or end - first > 2_500_000 or
                    len(values) != end - payload_first):
                raise RequestError("小波增量块范围无效")
            if payload_first != first:
                previous = self.wavelet_window
                if (not previous or previous[0] != stream_key or previous[2] != payload_first or
                        previous[1] > first):
                    raise RequestError("小波窗口历史已经更新，请重新提交整窗", "wavelet-resync")
                values = np.concatenate((previous[3][first - previous[1]:], values))
            self.wavelet_window = (stream_key, first, end, values)
        requested = command.get("engine", self.engine)
        if requested not in ("cpu", "cuda"):
            raise RequestError("小波执行方式无效")
        if self.calculator is None or self.calculator[0] != requested:
            self.calculator = (requested, MorletTransform(engine=requested, workers=2))
        transform = self.calculator[1]
        start = command.get("visibleStart", 0)
        options = {"visible_start": start, "visible_length": command.get("visibleLength", len(values) - start),
                   "cuts": cuts, "edge_extension": command.get("edgeExtension", "mirror"),
                   "remove_dc": command.get("removeDc", False), "frequency_scale": command.get("frequencyScale", "log"),
                   "frequency_rows": command.get("frequencyRows", 0),
                   **({"frequency_band": command["frequencyBand"]} if "frequencyBand" in command else {}),
                   "include_phase": command.get("magnitudeOnly") is not True}
        started = time.perf_counter()
        result = transform.calculate(values, command.get("rate"), **options)
        duration = (time.perf_counter() - started) * 1000
        keys = ("frequencies", "magnitude", "phase", "reference")
        chunks = [result[key].astype("u1" if key == "reference" else "<f8", copy=False).tobytes()
                  for key in keys]
        meta = {key: value for key, value in result.items() if key not in keys}
        values = result["magnitude"]
        low = float(np.min(values, where=np.isfinite(values), initial=np.inf))
        meta.update(engine=transform.engine, fallback=transform.fallback_reason,
                    computeMs=duration, lengths=[len(chunk) for chunk in chunks],
                    minMagnitude=low if np.isfinite(low) else None)
        return meta, b"".join(chunks)

    async def command(self, header, payload):
        operation = header.get("cmd")
        if operation == "release":
            await self.release()
            return {}, None
        if not self.session or self.release_task and not self.release_task.done():
            raise RequestError("Python 会话正在退出", "workspace-releasing")
        if operation == "list":
            return {"devices": await asyncio.to_thread(list_devices, header.get("kind"))}, None
        if operation == "capture-replay":
            return self.replay_capture(header.get("cursors"))
        if operation == "capture-diagnostics":
            sources = {}
            for source in self.retained_sources():
                diagnostics = getattr(source.handle, "capture_diagnostics", None)
                sources[source.key] = {"stream": source.stream, "sequence": source.sequence, "state": source.state,
                                       "driver": diagnostics() if diagnostics else None,
                                       "capture": dict(source.capture_counts)}
            return {"capture": self.capture_journal.diagnostics(), "sources": sources,
                    "waveletHistory": self.wavelet_history.diagnostics() if self.wavelet_history is not None else None,
                    "queue": {"size": self.outbox.qsize() if self.outbox is not None else 0,
                              "highWater": self.capture_queue_high_water, "overflows": self.capture_queue_overflows},
                    "replay": {"sentEvents": self.capture_replayed,
                               "reportedMissingEvents": self.capture_reported_missing}}, None
        if operation == "capture-retention":
            byte_limit, frame_limit = header.get("maxBytes"), header.get("maxFrames")
            if (type(byte_limit) is not int or not 1024 * 1024 <= byte_limit <= 8192 * 1024 * 1024 or
                    type(frame_limit) is not int or not 2 <= frame_limit <= 10_000_000):
                raise RequestError("后端历史保留数量无效")
            # Packet metadata also has an allocation cost even when an event has no body.
            self.capture_journal.configure(max_bytes=byte_limit, max_events=max(128, byte_limit // 512),
                                           max_frames=frame_limit)
            return {}, None
        if operation == "capture-clear":
            sources = tuple(self.sources.values())
            for source in sources:
                source.stop_array_timer()
                if source.array_stream is not None:
                    source.array_stream.pending = b""
                source.stop_raw_timer()
                if source.raw_stream is not None:
                    source.raw_stream.reset()
                protocol = source.protocol
                if protocol is not None:
                    await self.set_source_protocol(source, protocol.specification, protocol.raw_follow)
                source.line_scanner.reset()
            self.capture_journal.clear()
            self.wavelet_pcm.clear()
            self.clear_spectrograms()
            if self.wavelet_history is not None:
                self.wavelet_history.clear()
            return {}, None
        if operation == "decode-array-batch":
            from .array_decode import decode_array_batch
            return await asyncio.to_thread(decode_array_batch, header, payload)
        if operation == "wavelet":
            if self.wavelet_pending is not None and not self.wavelet_pending.done():
                raise RequestError("已有小波任务正在计算", "busy")
            command = {**header, "workspaceSession": self.session}
            snapshot = None
            if "pcmRead" in command:
                if payload or "windowStream" in command:
                    raise RequestError("小波 PCM 输入不能同时上传样点")
                snapshot = self.wavelet_pcm.snapshot(self.capture_journal, command["pcmRead"])
                if snapshot is None:
                    raise RequestError("PCM 样点已移出后端保留范围", "wavelet-input-stale")
            job = self.wavelet_pending = asyncio.get_running_loop().run_in_executor(self.analysis, self.wavelet, command, payload, snapshot)
            try:
                return await asyncio.shield(job)
            finally:
                if job.done() and self.wavelet_pending is job:
                    self.wavelet_pending = None
        key = header.get("source")
        if not isinstance(key, str) or not SOURCE_ID.fullmatch(key):
            raise RequestError("来源标识无效")
        if operation == "open":
            return await self.open(key, header.get("settings")), None
        if operation in ("close", "forget-capture"):
            await self.close_source(key, retain=operation == "close")
            return {}, None
        source = self.sources.get(key)
        if not source or not source.handle:
            raise RequestError("来源未连接", "source-closed")
        if operation == "send":
            method = getattr(source.handle, "send", None)
            if method is None:
                raise RequestError("该来源不支持发送")
            await method(payload)
            if self.sources.get(key) is source:
                self.publish_capture(source, {"event": "tx", "source": key, "stream": source.stream,
                                              "timestamp": time.time_ns() / 1e6}, payload)
            return {}, None
        if operation == "visibility":
            if not source.visible and header.get("visible") is not False:
                source.capture_after = time.time_ns() / 1e6
            source.visible = header.get("visible") is not False
            source.stop_array_timer()
            if source.array_stream is not None:
                source.array_stream.pending = b""
            source.stop_raw_timer()
            if source.raw_stream is not None:
                source.raw_stream.reset()
            if source.protocol is not None:
                await self.set_source_protocol(source, source.protocol.specification, source.protocol.raw_follow)
            source.line_scanner.reset()
            return {}, None
        if operation == "array-format":
            source.set_array_format(header.get("specification"))
            if "rawSpecification" in header:
                source.set_raw_format(header["rawSpecification"])
            if "protocolSpecification" in header or "rawFollowSpecification" in header:
                await self.set_source_protocol(source, header.get("protocolSpecification"), header.get("rawFollowSpecification"))
            return {}, None
        raise RequestError("未知命令")


def permitted_origin(request):
    origin = request.headers.get("Origin")
    try:
        host = urlsplit("//" + request.host).hostname
    except ValueError:
        return False
    return host in ("127.0.0.1", "::1", "localhost") and (origin is None or origin == f"http://{request.host}")


async def workspace(request):
    if "engine" not in request.query:
        raise web.HTTPFound("/?engine=v3")
    return web.FileResponse(ROOT / "index.html")


async def asset(request):
    name = request.match_info["name"]
    file = (ROOT / name).resolve()
    if file.suffix not in ASSET_SUFFIXES or not file.is_relative_to(ROOT) or not file.is_file():
        raise web.HTTPNotFound()
    path = file.relative_to(ROOT)
    if len(path.parts) > 1 and path.parts[0] not in ("assets", "v2"):
        raise web.HTTPNotFound()
    response = web.FileResponse(file)
    if file.suffix in (".js", ".mjs"):
        response.content_type = "text/javascript"
    return response


STATE = web.AppKey("state", Backend)


async def health(request):
    state = request.app[STATE]
    return web.json_response({"protocol": 3, "instance": state.instance, "engine": state.engine},
                             headers={"Cache-Control": "no-store"})


async def release_session(request):
    backend = request.app[STATE]
    secret = request.headers.get("Authorization", "").removeprefix("Bearer ")
    if (not permitted_origin(request) or not backend.session or len(secret) > 256 or
            not secrets.compare_digest(secret.encode(), backend.session.encode())):
        raise web.HTTPForbidden()
    socket = backend.socket
    await backend.release()
    if socket is not None and not socket.closed:
        asyncio.create_task(socket.close())
    return web.Response(status=204)


async def analysis_endpoint(request):
    backend = request.app[STATE]
    secret = request.headers.get("Authorization", "").removeprefix("Bearer ")
    socket = backend.socket

    def require_owner():
        if (socket is None or socket is not backend.socket or socket.closed or
                backend.release_task and not backend.release_task.done() or
                not backend.session or len(secret) > 256 or
                not secrets.compare_digest(secret.encode(), backend.session.encode())):
            reject("analysis-session-inactive", "Python 后端会话当前不可用，请等待恢复连接或重新登录")

    def reject(code, message):
        raise web.HTTPForbidden(text=json.dumps({"error": message, "code": code}),
                                content_type="application/json", headers={"Cache-Control": "no-store"})

    if not permitted_origin(request):
        reject("analysis-origin", "请从 Python 后端提供的本机网页发起分析")
    require_owner()
    async with backend.analysis_slots:
        require_owner()
        body = await request.read()
        require_owner()
        history_kernel, workspace_kernel = backend.history_kernel, backend.workspace_kernel
        job = asyncio.get_running_loop().run_in_executor(
            backend.analysis_jobs, run_analysis, body, backend.interpolation_cache, history_kernel is not None, backend.engine)
        try:
            try:
                response, compute_ms = await asyncio.shield(job)
            except KernelHandoff as handoff:
                require_owner()
                started = time.perf_counter()
                if handoff.kind == "wavelet-history":
                    response = await backend.analyze_wavelet_history(handoff.task)
                elif handoff.kind in STFT_JOB_KINDS:
                    response = await backend.analyze_spectrogram(handoff.task)
                elif handoff.kind == "workspace-frequency-input":
                    window = handoff.task["workspaceRead"]
                    inputs = await workspace_kernel.run({"kind": "workspace-sync", "operation": "fft-snapshots",
                                                        "key": window["key"], "token": window["token"],
                                                        "ranges": window["ranges"]})
                    response = await asyncio.get_running_loop().run_in_executor(
                        backend.analysis_jobs, run_workspace_spectrum, handoff.task, inputs, backend.interpolation_cache)
                else:
                    kernel = workspace_kernel if handoff.kind in ("workspace-sync", "protocol-sync") else history_kernel
                    response = await kernel.run_wire(body)
                compute_ms = (time.perf_counter() - started) * 1000
        except asyncio.CancelledError:
            await asyncio.gather(job, return_exceptions=True)
            raise
        except (ValueError, TypeError, KeyError, IndexError, RecursionError, OverflowError, ImportError) as error:
            return web.json_response({"error": str(error), "code": getattr(error, "code", "analysis")},
                                     status=400, headers={"Cache-Control": "no-store"})
        require_owner()
        return web.Response(body=response, content_type="application/octet-stream",
                            headers={"Cache-Control": "no-store", "Server-Timing": f"analysis;dur={compute_ms:.2f}"})


async def session_endpoint(request):
    if not permitted_origin(request):
        raise web.HTTPForbidden()
    backend = request.app[STATE]
    socket = web.WebSocketResponse(max_msg_size=MESSAGE_LIMIT, heartbeat=15, compress=False)
    await socket.prepare(request)
    outbox = asyncio.Queue(32)

    async def write():
        while True:
            message = await outbox.get()
            if isinstance(message, bytes):
                await socket.send_bytes(message)
            else:
                await socket.send_json(message)

    writer = asyncio.create_task(write())
    tasks = set()

    async def run(header, payload, received_ms=None):
        ident = header.get("id")
        try:
            result, data = await backend.command(header, payload)
            response = {"id": ident, "ok": True, **result}
            if received_ms is not None:
                response.update(serverReceivedMs=received_ms, serverReplyMs=time.time_ns() / 1_000_000)
            await outbox.put(response if data is None else pack(response, data))
        except (ValueError, OSError, RuntimeError, ImportError, TypeError) as error:
            await outbox.put({"id": ident, "ok": False, "error": str(error),
                              "code": getattr(error, "code", "request")})

    try:
        async for message in socket:
            if message.type not in (WSMsgType.TEXT, WSMsgType.BINARY):
                break
            header = None
            try:
                header, payload = unpack(message.data) if message.type == WSMsgType.BINARY else (json.loads(message.data), b"")
                if not isinstance(header, dict):
                    raise RequestError("控制消息必须是对象")
                if backend.socket is not socket:
                    if header.get("cmd") != "pair":
                        raise RequestError("请先绑定 Python 后端", "pair-required")
                    reply = await backend.pair(socket, header, outbox)
                    await outbox.put({"id": header.get("id"), "ok": True, **reply})
                    continue
                if len(tasks) >= 48:
                    raise RequestError("后台任务过多", "busy")
                if header.get("cmd") in ("wavelet", "decode-array-batch"):
                    task = asyncio.create_task(run(header, payload,
                                                   time.time_ns() / 1_000_000 if "clientSentMs" in header else None))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
                else:
                    await run(header, payload)
            except (ValueError, TypeError) as error:
                ident = header.get("id") if isinstance(header, dict) else None
                await outbox.put({"id": ident, "ok": False, "error": str(error),
                                  "code": getattr(error, "code", "request")})
    finally:
        if backend.socket is socket:
            backend.socket, backend.outbox = None, None
            for source in backend.sources.values():
                source.trace_gap = True
        writer.cancel()
        for task in tasks:
            task.cancel()
        await asyncio.gather(writer, *tasks, return_exceptions=True)
    return socket


def create_app(access_code=None, engine="cpu", transport_open=default_transport):
    app = web.Application(client_max_size=ANALYSIS_REQUEST_LIMIT)
    app[STATE] = Backend(access_code or secrets.token_urlsafe(16), engine, transport_open)

    async def cleanup(app):
        await app[STATE].dispose()

    app.on_cleanup.append(cleanup)
    app.router.add_get("/", workspace)
    app.router.add_get("/index.html", workspace)
    app.router.add_get("/api/v3/health", health)
    app.router.add_post("/api/v3/release", release_session)
    app.router.add_post("/api/v3/analysis", analysis_endpoint)
    app.router.add_get("/api/v3/session", session_endpoint)
    app.router.add_get("/{name:.+}", asset)
    return app


async def serve(args):
    app = create_app(engine=args.engine)
    if not app[STATE].kernel_executable:
        raise SystemExit("缺少后端计算运行时，请使用 V3 启动脚本安装依赖")
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", args.port)
    await site.start()
    host, port = runner.addresses[0][:2]
    address = f"http://{host}:{port}/"
    print(f"SerialPlotter V3: {address}", flush=True)
    print(f"访问码: {app[STATE].access_code}", flush=True)
    if args.open:
        await asyncio.to_thread(webbrowser.open, address)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SerialPlotter V3 本地后端")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--engine", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--open", action="store_true")
    try:
        asyncio.run(serve(parser.parse_args()))
    except KeyboardInterrupt:
        pass
