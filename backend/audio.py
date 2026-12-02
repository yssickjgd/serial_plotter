"""Asynchronous control for endpoint audio capture."""

import asyncio
from collections import deque
from dataclasses import dataclass
import sys
import threading
from time import perf_counter


class AudioError(RuntimeError):
    """An audio endpoint could not be enumerated, opened, or read."""


@dataclass(frozen=True)
class AudioPacket:
    first_frame: int
    device_position: int | None
    monotonic_time: float
    timestamp_estimated: bool
    frames: int
    discontinuity: bool
    dropped_frames: int


def _validate_kind(kind):
    if kind not in ("input", "output"):
        raise AudioError(f"Unknown audio capture type: {kind!r}")


def _windows_driver():
    from . import _wasapi

    return _wasapi


def list_audio_devices(kind, *, driver=None):
    """List active endpoint IDs and names. Call off the event loop."""
    _validate_kind(kind)
    if driver is None and sys.platform != "win32":
        return []

    try:
        return (driver or _windows_driver()).endpoints(kind)
    except OSError as error:
        raise AudioError(f"Unable to enumerate WASAPI {kind} endpoints: {error}") from error


def _decode_pcm(np, packet, channels, sample_format):
    if packet.data is None:
        return np.zeros((packet.frames, channels), dtype=np.float32)

    if sample_format == "pcm24":
        octets = np.frombuffer(packet.data, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        values = octets[:, 0] | (octets[:, 1] << 8) | (octets[:, 2] << 16)
        values = (values ^ 0x800000) - 0x800000
        pcm = values.astype(np.float32) / 8388608
    elif sample_format == "pcm8":
        values = np.frombuffer(packet.data, dtype=np.uint8).astype(np.float32)
        pcm = (values - 128) / 128
    elif sample_format in ("float32", "float64"):
        pcm = np.frombuffer(packet.data, dtype="<f4" if sample_format == "float32" else "<f8")
        pcm = pcm.astype(np.float32, copy=False)
    else:
        dtype, full_scale = {"pcm16": ("<i2", 32768), "pcm32": ("<i4", 2147483648)}[sample_format]
        pcm = np.frombuffer(packet.data, dtype=dtype).astype(np.float32) / full_scale

    return pcm.reshape(packet.frames, channels)


class AudioHandle:
    def __init__(self, kind, device_id, on_audio, on_error, on_metadata, driver):
        self.info = {}
        self._on_audio = on_audio
        self._on_error = on_error
        self._on_metadata = on_metadata
        self._loop = asyncio.get_running_loop()
        self._ready = self._loop.create_future()
        self._finished = self._loop.create_future()
        self._stop = threading.Event()
        self._start_reading = threading.Event()
        self._queue_lock = threading.Lock()
        self._packets = deque(maxlen=32)
        self._drain_scheduled = False
        self._first_captured_frame = None
        self._next_delivered_frame = None
        self._next_captured_frame = None
        self._captured_frames = self._delivered_frames = 0
        self._device_missing_frames = self._device_discontinuities = 0
        self._queue_evicted_frames = self._queue_peak_packets = 0
        self._thread = threading.Thread(
            target=self._capture, args=(kind, device_id, driver), name=f"WASAPI {kind}", daemon=True,
        )

    async def _start(self):
        self._thread.start()
        try:
            await asyncio.shield(self._ready)
        except asyncio.CancelledError:
            self._ready.cancel()
            await self.close()
            raise
        self._start_reading.set()

    async def close(self):
        """Stop delivery and wait until the capture worker releases the endpoint."""
        self._stop.set()
        self._start_reading.set()
        await asyncio.shield(self._finished)

    def _capture(self, kind, device_id, driver):
        failure = None
        try:
            import numpy as np

            if driver is None:
                driver = _windows_driver()
            with driver.capture(kind, device_id) as stream:
                rate = stream.sample_rate
                channels = stream.channel_count
                self._loop.call_soon_threadsafe(self._opened, {
                    **stream.endpoint,
                    "sampleRate": rate,
                    "deviceSampleRate": stream.endpoint.get("deviceSampleRate") or rate,
                    "channelCount": channels,
                })
                self._start_reading.wait()
                next_frame = 0
                next_time = None
                while not self._stop.is_set():
                    raw = stream.read()
                    if raw is None:
                        self._stop.wait(stream.poll_interval)
                        continue

                    frame = max(next_frame, raw.position) if raw.position is not None else next_frame
                    timestamp = raw.timestamp
                    if timestamp is None:
                        timestamp = next_time if next_time is not None else perf_counter() - raw.frames / rate
                    elif next_time is not None:
                        timestamp = max(timestamp, next_time)
                    next_frame = frame + raw.frames
                    next_time = timestamp + raw.frames / rate
                    pcm = _decode_pcm(np, raw, channels, stream.sample_format)
                    self._enqueue(raw, frame, timestamp, rate, pcm)
        except Exception as error:
            failure = AudioError(f"WASAPI {kind} capture ({device_id or 'system default'}): {error}")
            failure.__cause__ = error
        finally:
            self._loop.call_soon_threadsafe(self._end, failure)

    def _opened(self, info):
        self.info = info
        if not self._ready.done():
            self._ready.set_result(None)

    def _enqueue(self, raw, frame, timestamp, rate, pcm):
        with self._queue_lock:
            if self._first_captured_frame is None:
                self._first_captured_frame = frame
            if self._next_captured_frame is not None:
                self._device_missing_frames += max(0, frame - self._next_captured_frame)
            self._next_captured_frame = frame + raw.frames
            self._captured_frames += raw.frames
            self._device_discontinuities += bool(raw.discontinuity)
            if len(self._packets) == self._packets.maxlen:
                self._queue_evicted_frames += self._packets[0][0].frames
            self._packets.append((raw, frame, timestamp, rate, pcm))
            self._queue_peak_packets = max(self._queue_peak_packets, len(self._packets))
            if not self._drain_scheduled:
                self._drain_scheduled = True
                self._loop.call_soon_threadsafe(self._drain)

    def _drain(self):
        with self._queue_lock:
            packets = list(self._packets)
            self._packets.clear()
            self._drain_scheduled = False

        for raw, frame, timestamp, rate, pcm in packets:
            if self._stop.is_set():
                return
            previous_end = self._next_delivered_frame
            if previous_end is None:
                previous_end = self._first_captured_frame
            dropped = frame - previous_end
            self._next_delivered_frame = frame + raw.frames
            try:
                if self._on_metadata is not None:
                    self._on_metadata(AudioPacket(
                        first_frame=frame,
                        device_position=raw.position,
                        monotonic_time=timestamp,
                        timestamp_estimated=raw.timestamp is None,
                        frames=raw.frames,
                        discontinuity=raw.discontinuity or dropped > 0,
                        dropped_frames=dropped,
                    ))
                self._on_audio(frame, rate, pcm)
                with self._queue_lock:
                    self._delivered_frames += raw.frames
            except Exception as error:
                self._stop.set()
                self._report_error(error)
                return

    def capture_diagnostics(self):
        with self._queue_lock:
            return {
                "capturedFrames": self._captured_frames,
                "deliveredFrames": self._delivered_frames,
                "deviceMissingFrames": self._device_missing_frames,
                "deviceDiscontinuities": self._device_discontinuities,
                "queueEvictedFrames": self._queue_evicted_frames,
                "queuePendingPackets": len(self._packets),
                "queuePeakPackets": self._queue_peak_packets,
            }

    def _end(self, failure):
        if not self._ready.done():
            self._ready.set_exception(failure or AudioError("WASAPI stream closed during startup"))
        self._finished.set_result(None)
        if failure is not None and self.info and not self._stop.is_set():
            self._report_error(failure)

    def _report_error(self, error):
        if self._on_error is not None:
            self._on_error(error)
        else:
            self._loop.call_exception_handler({"message": "WASAPI capture failed", "exception": error})


async def open_audio(settings, on_audio, *, on_error=None, on_metadata=None, driver=None):
    """Open an endpoint and deliver (first frame, rate, Float32 PCM) on the event loop."""
    kind = settings.get("audioKind", "input")
    _validate_kind(kind)
    if driver is None and sys.platform != "win32":
        raise AudioError("WASAPI audio capture requires Windows")

    # Browser MediaDevices IDs are origin-scoped and cannot identify an MMDevice.
    device_id = settings.get("audioDeviceId") or ""
    handle = AudioHandle(kind, device_id, on_audio, on_error, on_metadata, driver)
    await handle._start()
    return handle
