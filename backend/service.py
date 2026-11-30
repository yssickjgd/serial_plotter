"""Loopback service for the SerialPlotter V3 workspace."""
import argparse
import asyncio
import json
import re
import secrets
import struct
import time
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web


ROOT = Path(__file__).resolve().parent.parent
HEADER_LIMIT = 64 * 1024
MESSAGE_LIMIT = 24 * 1024 * 1024
SOURCE_ID = re.compile(r"[a-zA-Z0-9_-]{1,64}\Z")
ASSET_SUFFIXES = {".js", ".mjs", ".css", ".woff", ".woff2", ".png", ".svg", ".ico"}


class RequestError(ValueError):
    def __init__(self, message, code="request"):
        super().__init__(message)
        self.code = code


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


class Source:
    def __init__(self, key, settings):
        self.key, self.settings = key, settings
        self.stream = secrets.token_hex(8)
        self.handle = None
        self.sequence = 0
        self.visible = True
        self.state = "opening"
        self.detail = None
        self.trace_gap = False


class Backend:
    def __init__(self, access_code, engine, transport_open):
        self.access_code = access_code
        self.engine = engine
        self.transport_open = transport_open
        self.instance = secrets.token_hex(12)
        self.session = None
        self.socket = None
        self.outbox = None
        self.sources = {}
        self.calculator = None
        self.analysis = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plot-v3-analysis")
        self.wavelet_pending = None
        self.wavelet_window = None

    def send(self, header, payload=None):
        if self.socket is None or self.socket.closed or self.outbox is None:
            return
        try:
            self.outbox.put_nowait(header if payload is None else pack(header, payload))
        except asyncio.QueueFull:
            # Close the subscription and surface its transport gap on reconnect.
            for source in self.sources.values():
                source.trace_gap = True
            asyncio.create_task(self.socket.close(code=1013, message=b"Subscriber behind"))

    async def pair(self, socket, command, outbox):
        code, resume = command.get("code"), command.get("resume")
        if self.socket is not None and not self.socket.closed:
            raise RequestError("该后端已绑定其它网页", "workspace-busy")
        resume_ok = isinstance(resume, str) and self.session and secrets.compare_digest(resume, self.session)
        code_ok = isinstance(code, str) and len(code) <= 256 and secrets.compare_digest(
            code.encode("utf-8"), self.access_code.encode("utf-8"))
        if not code_ok and not resume_ok:
            raise RequestError("Python 后端访问码无效", "access-code")
        if self.session and not resume_ok:
            raise RequestError("原会话仍持有设备，请使用原网页恢复", "workspace-reserved")
        self.session = self.session or secrets.token_urlsafe(24)
        self.socket, self.outbox = socket, outbox
        return {"instance": self.instance, "session": self.session, "engine": self.engine,
                "sources": [{"id": source.key, "state": source.state, "info": source.detail,
                             "stream": source.stream, "sequence": source.sequence,
                             "gap": source.trace_gap} for source in self.sources.values()]}

    async def open(self, key, settings):
        previous = self.sources.get(key)
        if previous and previous.state not in ("error", "disconnected"):
            return {"info": previous.detail, "state": previous.state, "stream": previous.stream}
        if previous:
            await self.close_source(key)
        if len(self.sources) >= 32:
            raise RequestError("此实例已达到来源上限", "source-limit")
        if not isinstance(settings, dict):
            raise RequestError("来源配置无效")
        source = Source(key, settings)
        self.sources[key] = source

        def is_current():
            return self.sources.get(key) is source

        def state(event, error=None):
            if not is_current():
                return
            if event != "peer-disconnected":
                source.state = event
            self.send({"event": "source", "source": key, "state": event,
                       "error": str(error) if error else None, "stream": source.stream})

        def receive(data):
            if is_current() and data and source.visible:
                meta = {"event": "bytes", "source": key, "stream": source.stream,
                        "sequence": source.sequence, "timestamp": time.time_ns() / 1e6}
                source.sequence += len(data)
                if self.socket is None:
                    source.trace_gap = True
                self.send(meta, bytes(data))

        audio_metadata = None
        local_epoch = time.time() - time.perf_counter()

        def note_audio(metadata):
            nonlocal audio_metadata
            audio_metadata = metadata

        def receive_audio(first, rate, values):
            if is_current() and source.visible:
                if self.socket is None:
                    source.trace_gap = True
                source.sequence = first + len(values)
                timestamp = (local_epoch + audio_metadata.monotonic_time) * 1000 if audio_metadata else (
                    time.time_ns() / 1e6 - (len(values) - 1) * 1000 / rate)
                self.send({"event": "pcm", "source": key, "stream": source.stream,
                           "first": first, "rate": rate, "channels": values.shape[1],
                           "timestamp": timestamp,
                           "discontinuity": bool(audio_metadata and audio_metadata.discontinuity),
                           "droppedFrames": audio_metadata.dropped_frames if audio_metadata else 0},
                          values.astype("<f4", copy=False).tobytes())

        try:
            if settings.get("mode") == "microphone":
                from .audio import open_audio
                source.handle = await open_audio(settings, receive_audio,
                                                 on_error=lambda error: state("error", error),
                                                 on_metadata=note_audio)
                info = source.handle.info
                source.detail = {**info, "label": info["name"], "trackRate": info["deviceSampleRate"],
                                 "channels": info["channelCount"]}
                source.state = "connected"
            else:
                source.handle = await self.transport_open(settings, receive, on_status=state)
            return {"info": source.detail, "state": source.state, "stream": source.stream}
        except BaseException:
            self.sources.pop(key, None)
            raise

    async def close_source(self, key):
        source = self.sources.pop(key, None)
        if source and source.handle:
            await source.handle.close()

    async def release(self):
        await asyncio.gather(*(self.close_source(key) for key in tuple(self.sources)),
                             return_exceptions=True)
        self.session = None

    async def dispose(self):
        await self.release()
        await asyncio.to_thread(self.analysis.shutdown, cancel_futures=True)

    def wavelet(self, command, payload):
        import numpy as np
        from .wavelet import MorletTransform
        if not payload or len(payload) % 8 or len(payload) // 8 > 2_500_000:
            raise RequestError("小波输入样本长度无效")
        values = np.frombuffer(payload, dtype="<f8")
        stream = command.get("windowStream")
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
                if (not previous or previous[0] != stream or previous[2] != payload_first or
                        previous[1] > first):
                    raise RequestError("小波窗口历史已经更新，请重新提交整窗", "wavelet-resync")
                values = np.concatenate((previous[3][first - previous[1]:], values))
            self.wavelet_window = (stream, first, end, values)
        requested = command.get("engine", self.engine)
        if requested not in ("cpu", "cuda"):
            raise RequestError("小波执行方式无效")
        if self.calculator is None or self.calculator[0] != requested:
            self.calculator = (requested, MorletTransform(engine=requested, workers=2))
        transform = self.calculator[1]
        start = command.get("visibleStart", 0)
        options = {"visible_start": start, "visible_length": command.get("visibleLength", len(values) - start),
                   "cuts": command.get("cuts", ()), "edge_extension": command.get("edgeExtension", "mirror"),
                   "remove_dc": command.get("removeDc", False), "frequency_scale": command.get("frequencyScale", "log"),
                   "frequency_rows": command.get("frequencyRows", 0)}
        started = time.perf_counter()
        result = transform.calculate(values, command.get("rate"), **options)
        duration = (time.perf_counter() - started) * 1000
        keys = ("frequencies", "magnitude", "phase", "reference")
        chunks = [result[key].astype("u1" if key == "reference" else "<f8", copy=False).tobytes()
                  for key in keys]
        meta = {key: value for key, value in result.items() if key not in keys}
        meta.update(engine=transform.engine, fallback=transform.fallback_reason,
                    computeMs=duration, lengths=[len(chunk) for chunk in chunks])
        return meta, b"".join(chunks)

    async def command(self, header, payload):
        operation = header.get("cmd")
        if operation == "list":
            return {"devices": await asyncio.to_thread(list_devices, header.get("kind"))}, None
        if operation == "release":
            await self.release()
            return {}, None
        if operation == "decode-array-batch":
            from .array_decode import decode_array_batch
            return await asyncio.to_thread(decode_array_batch, header, payload)
        if operation == "wavelet":
            if self.wavelet_pending is not None and not self.wavelet_pending.done():
                raise RequestError("已有小波任务正在计算", "busy")
            job = self.wavelet_pending = asyncio.get_running_loop().run_in_executor(self.analysis, self.wavelet, header, payload)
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
        if operation == "close":
            await self.close_source(key)
            return {}, None
        source = self.sources.get(key)
        if not source or not source.handle:
            raise RequestError("来源未连接", "source-closed")
        if operation == "send":
            method = getattr(source.handle, "send", None)
            if method is None:
                raise RequestError("该来源不支持发送")
            await method(payload)
            return {}, None
        if operation == "visibility":
            source.visible = header.get("visible") is not False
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
        await socket.close()
    return web.Response(status=204)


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
    app = web.Application(client_max_size=MESSAGE_LIMIT)
    app[STATE] = Backend(access_code or secrets.token_urlsafe(16), engine, transport_open)

    async def cleanup(app):
        await app[STATE].dispose()

    app.on_cleanup.append(cleanup)
    app.router.add_get("/", workspace)
    app.router.add_get("/index.html", workspace)
    app.router.add_get("/api/v3/health", health)
    app.router.add_post("/api/v3/release", release_session)
    app.router.add_get("/api/v3/session", session_endpoint)
    app.router.add_get("/{name:.+}", asset)
    return app


async def serve(args):
    app = create_app(engine=args.engine)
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
