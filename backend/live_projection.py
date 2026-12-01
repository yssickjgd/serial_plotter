"""Ordered live protocol and raw projections with transport-time deadlines."""

import asyncio
import time

from .job_wire import decode_job, encode_job
from .js_kernel import KernelError
from .raw_array_follow import ArrayRawFollow


PENDING_CAPTURE_LIMIT = 8 * 1024 * 1024


class LiveCaptureProjection:
    def __init__(self, stream, kernel, specification, raw_follow, publish, fault):
        self.stream = stream
        self.kernel = kernel
        self.specification = specification
        self.raw_follow = raw_follow
        self.raw_format = None
        self.native_raw = None
        if raw_follow:
            self.raw_format = dict(raw_follow["format"])
            if array := self.raw_format.get("arrayFraming"):
                self.raw_format["arrayFraming"] = {**array, "header": bytes(array["header"]), "footer": bytes(array["footer"])}
                if specification is None and not self.raw_format.get("protocolFraming"):
                    self.native_raw = ArrayRawFollow(self.raw_format)
        self.publish = publish
        self.fault = fault
        self.pending_bytes = 0
        self.sequence = 0
        self.queue = asyncio.Queue()
        self.timer = None
        self.worker = None
        self.accepting = False
        self.failure = None
        self.stream_start = None

    async def start(self):
        try:
            await self.command("open")
        except KernelError:
            try:
                await self.command("close")
            except KernelError:
                pass
            raise
        self.accepting = True
        self.worker = asyncio.create_task(self._consume())

    async def command(self, operation, **fields):
        protocol = None
        raw = None
        if self.specification is not None:
            protocol = {**fields, "kind": "protocol-stream-" + operation, "stream": self.stream}
            if operation == "open":
                protocol.update(self.specification["format"])
        if self.raw_follow is not None:
            raw = {"kind": "raw-live-" + operation, "stream": self.stream + ":raw-follow", **fields}
            if operation == "open":
                raw["format"] = self.raw_format
            elif operation == "push":
                raw["metadata"] = raw.pop("stamp")
        if self.native_raw is not None:
            return encode_job({"raw": self.native_raw.run(raw)})
        task = protocol if raw is None else {"kind": "capture-projection", "protocol": protocol, "raw": raw}
        return await self.kernel.run_wire(encode_job(task), timeout=5)

    def receive(self, meta, raw, arrival=None):
        if not self.accepting:
            return
        if self.pending_bytes + len(raw) > PENDING_CAPTURE_LIMIT:
            self.accepting = False
            self.fault(KernelError("帧解析积压超过 8 MiB，当前来源已暂停接收", "capture-queue-limit"))
            return
        self.pending_bytes += len(raw)
        self.queue.put_nowait((meta, raw, time.perf_counter() * 1000 if arrival is None else arrival))

    def publish_after_reads(self, meta):
        if not self.accepting:
            self.publish(meta, None)
            return
        self.queue.put_nowait((meta, None, None))

    def _cancel_timer(self):
        if self.timer is not None:
            self.timer.cancel()
            self.timer = None

    def _schedule_deadline(self, deadline):
        self._cancel_timer()
        if deadline is None or not self.accepting:
            return

        def expire():
            self.timer = None
            self.queue.put_nowait((None, None, time.perf_counter() * 1000))

        self.timer = asyncio.get_running_loop().call_later(max(0, deadline / 1000 - time.perf_counter()), expire)

    def _emit(self, meta, payload, result, *, boundary=False):
        decoded = decode_job(result)
        protocol = decoded if self.raw_follow is None else decoded.get("protocol")
        raw_follow = decoded.get("raw") if self.raw_follow else None
        deadlines = [item["deadline"] for item in (protocol, raw_follow) if item and item["deadline"] is not None]
        if not boundary:
            self._schedule_deadline(min(deadlines, default=None))
        if meta["event"] == "protocol-idle" and not (
                protocol and protocol["events"] or raw_follow and (raw_follow["ends"].size or raw_follow.get("streamEnded"))):
            return
        length = len(payload)
        aligned = (length + 7) // 8 * 8
        if protocol is not None:
            meta["protocol"] = {"revision": self.specification["revision"], "bytes": length,
                                "resultStart": aligned, "combined": self.raw_follow is not None}
            meta["recordCount"] = len(protocol["events"])
        if raw_follow is not None:
            meta["rawFollow"] = {"revision": self.raw_follow["revision"], "resultStart": aligned,
                                 "bytes": meta.get("array", {}).get("bytes", length)}
        self.publish(meta, payload + b"\0" * (aligned - length) + result)

    async def _consume(self):
        while True:
            item = await self.queue.get()
            if item is None:
                break
            meta, payload, arrival = item
            if meta is not None and payload is None:
                self.publish(meta, None)
                continue
            try:
                if self.failure is not None:
                    raise self.failure
                if meta is None:
                    result = await self.command("flush", arrival=arrival, idleOnly=True)
                    self._emit(self._boundary_meta(), b"", result)
                else:
                    size = meta["array"]["bytes"] if "array" in meta else len(payload)
                    self.sequence = meta["sequence"] + size
                    if self.stream_start is None:
                        self.stream_start = meta["sequence"]
                    stamp = {"timestamp": meta["timestamp"], "arrival": arrival,
                             "byteOffset": meta["sequence"], "order": meta["sequence"],
                             "streamStartByte": self.stream_start}
                    result = await self.command("push", bytes=payload[:size], stamp=stamp)
                    self._emit(meta, payload, result)
            except (ValueError, OSError) as error:
                self.failure = error
                if self.accepting:
                    self.accepting = False
                    self.fault(error)
                if meta is not None:
                    if self.specification is not None:
                        meta["protocol"] = {"revision": self.specification["revision"], "bytes": len(payload), "error": str(error)}
                    self.publish(meta, payload)
            finally:
                self.pending_bytes -= len(payload) if payload is not None else 0

    def _boundary_meta(self):
        return {"event": "protocol-idle", "sequence": self.sequence, "timestamp": time.time_ns() / 1e6}

    async def close(self, *, flush=True):
        self.accepting = False
        self._cancel_timer()
        if self.worker is None:
            return
        worker, self.worker = self.worker, None
        self.queue.put_nowait(None)
        await worker
        try:
            if flush and self.failure is None:
                result = await self.command("flush", arrival=time.perf_counter() * 1000, idleOnly=False)
                self._emit(self._boundary_meta(), b"", result, boundary=True)
        finally:
            try:
                await self.command("close")
            except KernelError:
                if self.failure is None:
                    raise
