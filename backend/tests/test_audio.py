import asyncio
from contextlib import contextmanager
import sys
from types import SimpleNamespace
import threading
import unittest

import numpy as np

from backend.audio import AudioError, list_audio_devices, open_audio


class FakeAudioDriver:
    def __init__(self, packets=()):
        self.packets = iter(packets)
        self.closed = threading.Event()
        self.exhausted = threading.Event()
        self.worker = None

    def endpoints(self, kind):
        if kind == "input":
            return [{"id": "mic-42", "name": "Microphone", "kind": "input", "isDefault": True}]
        return [
            {"id": "speakers-61", "name": "Speakers", "kind": "output", "isDefault": True},
            {"id": "headphones-07", "name": "Headphones", "kind": "output", "isDefault": False,
             "deviceSampleRate": 44100},
        ]

    @contextmanager
    def capture(self, kind, device_id):
        self.worker = threading.get_ident()
        try:
            endpoints = self.endpoints(kind)
            self.endpoint = next(
                (item for item in endpoints if (item["id"] == device_id if device_id else item["isDefault"])),
                None,
            )
            if self.endpoint is None:
                raise OSError(f"WASAPI endpoint {device_id} is unavailable")
            yield self
        finally:
            self.closed.set()

    sample_rate = 48000
    channel_count = 2
    sample_format = "pcm16"
    poll_interval = 0.001

    def read(self):
        packet = next(self.packets, None)
        if packet is None:
            self.exhausted.set()
        if isinstance(packet, BaseException):
            raise packet
        return packet


def packet(position, timestamp, frames, data=None, discontinuity=False):
    return SimpleNamespace(
        position=position,
        timestamp=timestamp,
        frames=frames,
        data=data,
        discontinuity=discontinuity,
    )


class AudioTests(unittest.IsolatedAsyncioTestCase):
    def test_enumerates_stable_ids_by_endpoint_kind(self):
        driver = FakeAudioDriver()
        outputs = list_audio_devices("output", driver=driver)
        self.assertEqual([device["id"] for device in outputs], ["speakers-61", "headphones-07"])
        self.assertTrue(outputs[0]["isDefault"])
        self.assertEqual(list_audio_devices("input", driver=driver)[0]["id"], "mic-42")

    async def test_explicit_output_preserves_stereo_ordinals_silence_and_gaps(self):
        driver = FakeAudioDriver([
            packet(40, 1.25, 2, b"\x00\x80\x00\x40\x00\x00\xff\x7f"),
            packet(46, 1.50, 2, discontinuity=True),
        ])
        blocks = asyncio.Queue()
        metadata = []

        def receive(first_frame, rate, pcm):
            blocks.put_nowait((first_frame, rate, pcm, threading.get_ident()))

        handle = await open_audio(
            {"audioKind": "output", "audioDeviceId": "headphones-07"},
            receive,
            on_metadata=metadata.append,
            driver=driver,
        )
        self.addAsyncCleanup(handle.close)
        first = await asyncio.wait_for(blocks.get(), 1)
        second = await asyncio.wait_for(blocks.get(), 1)

        self.assertEqual(handle.info["id"], "headphones-07")
        self.assertEqual(handle.info["deviceSampleRate"], 44100)
        self.assertEqual(handle.info["channelCount"], 2)
        self.assertEqual(first[:2], (40, 48000))
        self.assertEqual(first[2].dtype, np.float32)
        np.testing.assert_array_equal(first[2], [[-1, 0.5], [0, 32767 / 32768]])
        self.assertEqual(first[3], threading.get_ident())
        self.assertNotEqual(first[3], driver.worker)
        np.testing.assert_array_equal(second[2], [[0, 0], [0, 0]])
        self.assertEqual(second[0], 46)
        self.assertEqual(metadata[1].monotonic_time, 1.50)
        self.assertEqual(metadata[1].dropped_frames, 4)
        self.assertTrue(metadata[1].discontinuity)

        await asyncio.wait_for(handle.close(), 1)
        self.assertTrue(driver.closed.is_set())

    async def test_bounded_queue_reports_frames_lost_while_event_loop_is_busy(self):
        driver = FakeAudioDriver(packet(frame, 1.25 + frame / 48000, 1) for frame in range(40))
        deliveries = asyncio.Queue()
        handle = await open_audio({}, lambda *_: None, on_metadata=deliveries.put_nowait, driver=driver)
        self.addAsyncCleanup(handle.close)

        self.assertTrue(driver.exhausted.wait(1))
        first = await asyncio.wait_for(deliveries.get(), 1)
        self.assertGreater(first.first_frame, 0)
        self.assertEqual(first.dropped_frames, first.first_frame)
        self.assertTrue(first.discontinuity)
        stats = handle.capture_diagnostics()
        self.assertEqual(stats["capturedFrames"], 40)
        self.assertEqual(stats["queueEvictedFrames"], first.first_frame)
        self.assertEqual(stats["deviceMissingFrames"], 0)
        self.assertEqual(stats["queuePeakPackets"], 32)

    async def test_capture_diagnostics_count_device_gap_separately(self):
        driver = FakeAudioDriver([packet(4, 1, 2), packet(9, 2, 3, discontinuity=True)])
        delivered = asyncio.Queue()
        handle = await open_audio({}, lambda *args: delivered.put_nowait(args), driver=driver)
        self.addAsyncCleanup(handle.close)
        await asyncio.wait_for(delivered.get(), 1)
        await asyncio.wait_for(delivered.get(), 1)
        stats = handle.capture_diagnostics()
        self.assertEqual(stats["capturedFrames"], 5)
        self.assertEqual(stats["deliveredFrames"], 5)
        self.assertEqual(stats["deviceMissingFrames"], 3)
        self.assertEqual(stats["deviceDiscontinuities"], 1)
        self.assertEqual(stats["queueEvictedFrames"], 0)

    async def test_open_returns_before_delivery_and_estimates_invalid_timestamps(self):
        driver = FakeAudioDriver([packet(20, 1.5, 2), packet(None, None, 1)])
        metadata = asyncio.Queue()
        opened = False

        def receive(value):
            self.assertTrue(opened)
            metadata.put_nowait(value)

        handle = await open_audio({}, lambda *_: None, on_metadata=receive, driver=driver)
        opened = True
        self.addAsyncCleanup(handle.close)
        await asyncio.wait_for(metadata.get(), 1)
        next_block = await asyncio.wait_for(metadata.get(), 1)
        self.assertEqual(next_block.first_frame, 22)
        self.assertIsNone(next_block.device_position)
        self.assertAlmostEqual(next_block.monotonic_time, 1.5 + 2 / 48000)
        self.assertTrue(next_block.timestamp_estimated)

    async def test_legacy_browser_device_resolves_to_default_input(self):
        driver = FakeAudioDriver()
        handle = await open_audio({"microphoneDeviceId": "opaque-browser-id"}, self.fail, driver=driver)
        self.addAsyncCleanup(handle.close)
        self.assertEqual(handle.info["id"], "mic-42")

    async def test_open_failure_releases_stream_and_reports_endpoint(self):
        driver = FakeAudioDriver()
        with self.assertRaisesRegex(AudioError, "missing-07"):
            await open_audio({"audioKind": "output", "audioDeviceId": "missing-07"}, self.fail, driver=driver)
        self.assertTrue(driver.closed.is_set())

    async def test_capture_failure_notifies_event_loop_and_releases_stream(self):
        driver = FakeAudioDriver([OSError("device disconnected")])
        errors = asyncio.Queue()
        handle = await open_audio({}, self.fail, driver=driver, on_error=errors.put_nowait)
        self.addAsyncCleanup(handle.close)
        self.assertRegex(str(await asyncio.wait_for(errors.get(), 1)), "device disconnected")
        self.assertTrue(driver.closed.is_set())


@unittest.skipUnless(sys.platform == "win32", "WASAPI uses Windows mutexes")
class WasapiNativeTests(unittest.TestCase):
    def test_device_invalidated_hresult_names_the_capture_failure(self):
        from backend._wasapi import _check

        with self.assertRaisesRegex(OSError, "0x88890004.*device disconnected"):
            _check("IAudioCaptureClient::GetBuffer", -2004287484)

    def test_native_packet_copies_pcm_and_releases_buffer(self):
        import ctypes as ct
        from ctypes import wintypes as win

        from backend._wasapi import _Stream

        payload = (ct.c_ubyte * 4)(0, 128, 0, 64)
        released = []

        def get_buffer(_, data, frames, flags, position, qpc):
            data[0] = ct.addressof(payload)
            frames[0] = 1
            flags[0] = 1  # AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY
            position[0] = 103
            qpc[0] = 12_500_000
            return 0

        def release_buffer(_, frames):
            released.append(frames)
            payload[1] = 0
            return 0

        get = ct.WINFUNCTYPE(
            ct.c_long, ct.c_void_p, ct.POINTER(ct.c_void_p), ct.POINTER(win.UINT),
            ct.POINTER(win.DWORD), ct.POINTER(ct.c_uint64), ct.POINTER(ct.c_uint64),
        )(get_buffer)
        release = ct.WINFUNCTYPE(ct.c_long, ct.c_void_p, win.UINT)(release_buffer)
        vtable = (ct.c_void_p * 5)(None, None, None, ct.cast(get, ct.c_void_p), ct.cast(release, ct.c_void_p))
        client = ct.c_void_p(ct.addressof(vtable))
        mix = SimpleNamespace(sample_rate=48000, channels=2, block_align=4)
        stream = _Stream(ct.cast(ct.pointer(client), ct.c_void_p), {}, mix, "pcm16", 0.01)

        block = stream.read()

        self.assertEqual(released, [1])
        self.assertEqual(block.data, b"\x00\x80\x00\x40")
        self.assertEqual(block.position, 103)
        self.assertEqual(block.timestamp, 1.25)
        self.assertTrue(block.discontinuity)

    def test_conflicting_thread_releases_endpoint_when_owner_unwinds(self):
        from backend._wasapi import _claim_endpoint

        endpoint = "serialplotter audio test endpoint"
        errors = []

        def contender():
            try:
                with _claim_endpoint("output", endpoint, "Synthetic"):
                    pass
            except OSError as error:
                errors.append(str(error))

        with self.assertRaisesRegex(RuntimeError, "synthetic open failed"):
            with _claim_endpoint("output", endpoint, "Synthetic"):
                thread = threading.Thread(target=contender)
                thread.start()
                thread.join(1)
                self.assertFalse(thread.is_alive())
                self.assertEqual(len(errors), 1)
                self.assertIn("already in use", errors[0])
                raise RuntimeError("synthetic open failed")

        with _claim_endpoint("output", endpoint, "Synthetic"):
            pass
