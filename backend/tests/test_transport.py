import asyncio
import queue
import socket
import sys
import threading
import types
import unittest
from unittest.mock import patch

from backend.transport import open_transport


LOOPBACK = "127.0.0.1"


async def within(awaitable):
    return await asyncio.wait_for(awaitable, timeout=3)


async def close_stream(writer):
    writer.close()
    try:
        await writer.wait_closed()
    except ConnectionError:
        pass


async def collect_bytes(incoming, count):
    result = bytearray()
    while len(result) < count:
        result.extend(await within(incoming.get()))
    return bytes(result)


class NetworkTransportTests(unittest.IsolatedAsyncioTestCase):
    async def open_source(self, settings, on_bytes, **options):
        source = await within(open_transport(settings, on_bytes, **options))
        self.addAsyncCleanup(source.close)
        return source

    async def test_tcp_client_stream_and_reconnect_after_eof(self):
        accepted = asyncio.Queue()
        peer = await asyncio.start_server(
            lambda reader, writer: accepted.put_nowait((reader, writer)),
            LOOPBACK, 0,
        )
        self.addAsyncCleanup(peer.wait_closed)
        self.addCleanup(peer.close)
        port = peer.sockets[0].getsockname()[1]
        incoming, statuses = asyncio.Queue(), asyncio.Queue()
        settings = {"mode": "tcp-client", "host": LOOPBACK, "port": str(port)}
        source = await self.open_source(
            settings, incoming.put_nowait,
            on_status=lambda event, error: statuses.put_nowait((event, error)),
        )
        reader, writer = await within(accepted.get())
        self.addAsyncCleanup(close_stream, writer)
        self.assertEqual(await within(statuses.get()), ("connected", None))

        writer.write(b"\x00first")
        await writer.drain()
        self.assertEqual(await collect_bytes(incoming, 6), b"\x00first")
        writer.write(b"second\xff")
        await writer.drain()
        self.assertEqual(await collect_bytes(incoming, 7), b"second\xff")
        self.assertEqual(source.capture_diagnostics()["receivedBytes"], 13)
        await source.send(b"reply")
        self.assertEqual(await within(reader.readexactly(5)), b"reply")

        await close_stream(writer)
        self.assertEqual(await within(statuses.get()), ("disconnected", None))
        with self.assertRaises(ConnectionError):
            await source.send(b"offline")
        await source.close()

        reopened = await self.open_source(settings, incoming.put_nowait)
        reader, writer = await within(accepted.get())
        self.addAsyncCleanup(close_stream, writer)
        await reopened.send(b"again")
        self.assertEqual(await within(reader.readexactly(5)), b"again")

    async def test_tcp_server_replaces_the_previous_peer(self):
        incoming, statuses = asyncio.Queue(), asyncio.Queue()
        source = await self.open_source(
            {"mode": "tcp-server", "localHost": LOOPBACK, "port": 0},
            incoming.put_nowait,
            on_status=lambda event, error: statuses.put_nowait((event, error)),
        )
        self.assertEqual(await within(statuses.get()), ("listening", None))
        with self.assertRaises(ConnectionError):
            await source.send(b"no peer")

        first_read, first_write = await asyncio.open_connection(*source.local_address)
        self.addAsyncCleanup(close_stream, first_write)
        self.assertEqual(await within(statuses.get()), ("peer-connected", None))
        first_write.write(b"first")
        await first_write.drain()
        self.assertEqual(await collect_bytes(incoming, 5), b"first")

        second_read, second_write = await asyncio.open_connection(*source.local_address)
        self.addAsyncCleanup(close_stream, second_write)
        self.assertEqual(await within(statuses.get()), ("peer-connected", None))
        try:
            self.assertEqual(await within(first_read.read()), b"")
        except ConnectionResetError:
            pass
        second_write.write(b"second")
        await second_write.drain()
        self.assertEqual(await collect_bytes(incoming, 6), b"second")
        await source.send(b"current peer")
        self.assertEqual(await within(second_read.readexactly(12)), b"current peer")

        await close_stream(second_write)
        self.assertEqual(await within(statuses.get()), ("peer-disconnected", None))
        with self.assertRaises(ConnectionError):
            await source.send(b"no peer again")

    async def test_udp_preserves_datagrams_from_multiple_senders(self):
        loop = asyncio.get_running_loop()
        remote = self.udp_socket()
        other = self.udp_socket()
        incoming = asyncio.Queue()
        source = await self.open_source(
            {"mode": "udp", "host": "localhost", "port": remote.getsockname()[1],
             "localHost": LOOPBACK, "localPort": "0"}, incoming.put_nowait,
        )
        self.assertNotEqual(source.local_address[1], remote.getsockname()[1])
        await loop.sock_sendto(remote, b"\x00one", source.local_address)
        self.assertEqual(await within(incoming.get()), b"\x00one")
        await loop.sock_sendto(other, b"two\xff", source.local_address)
        self.assertEqual(await within(incoming.get()), b"two\xff")
        remote.sendto(b"", source.local_address)
        self.assertEqual(await within(incoming.get()), b"")

        await source.send(b"outbound")
        data, sender = await within(loop.sock_recvfrom(remote, 64))
        self.assertEqual((data, sender), (b"outbound", source.local_address))
        await source.send(b"")
        data, sender = await within(loop.sock_recvfrom(remote, 64))
        self.assertEqual((data, sender), (b"", source.local_address))

    async def test_listeners_reject_conflict_and_release_port_on_close(self):
        for mode in ("tcp-server", "udp"):
            with self.subTest(mode=mode):
                settings = {"mode": mode, "localHost": LOOPBACK}
                if mode == "udp":
                    settings.update(host=LOOPBACK, port=self.udp_socket().getsockname()[1], localPort=0)
                else:
                    settings.update(port=0)
                source = await self.open_source(settings, lambda _: None)
                address = source.local_address
                bind_field = "localPort" if mode == "udp" else "port"
                settings[bind_field] = address[1]
                other = await self.open_source({**settings, bind_field: 0}, lambda _: None)
                self.assertNotEqual(other.local_address, address)
                with self.assertRaisesRegex(OSError, f"{LOOPBACK}:{address[1]}"):
                    await open_transport(settings, lambda _: None)
                await asyncio.gather(source.close(), source.close())
                reused = await self.open_source(settings, lambda _: None)
                self.assertEqual(reused.local_address, address)

    async def test_tcp_listener_can_reopen_after_closing_with_a_peer(self):
        statuses = asyncio.Queue()
        settings = {"mode": "tcp-server", "localHost": LOOPBACK, "port": 0}
        source = await self.open_source(
            settings, lambda _: None,
            on_status=lambda event, error: statuses.put_nowait(event),
        )
        self.assertEqual(await within(statuses.get()), "listening")
        _reader, writer = await asyncio.open_connection(*source.local_address)
        self.addAsyncCleanup(close_stream, writer)
        self.assertEqual(await within(statuses.get()), "peer-connected")
        await within(source.close())
        settings["port"] = source.local_address[1]
        reopened = await self.open_source(settings, lambda _: None)
        self.assertEqual(reopened.local_address, source.local_address)

    async def test_tcp_server_uses_configured_port_instead_of_stale_udp_port(self):
        source = await self.open_source(
            {"mode": "tcp-server", "localHost": LOOPBACK, "port": 0, "localPort": 1},
            lambda _: None,
        )
        self.assertGreater(source.local_address[1], 1)

    def udp_socket(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(sock.close)
        sock.bind((LOOPBACK, 0))
        sock.setblocking(False)
        return sock


class FakeSerial:
    def __init__(self, **options):
        self.options = options
        self.reads = queue.Queue()
        self.writes = queue.Queue()
        self.closed = threading.Event()

    @property
    def in_waiting(self):
        return 0

    def read(self, size):
        try:
            return self.reads.get(timeout=self.options["timeout"])
        except queue.Empty:
            return b""

    def write(self, data):
        self.writes.put((threading.get_ident(), data))
        return len(data)

    def close(self):
        self.closed.set()


class SerialTransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_serial_uses_driver_off_loop_and_dispatches_ordered_bytes(self):
        incoming = asyncio.Queue()
        opened = []

        def open_serial(**settings):
            device = FakeSerial(**settings)
            opened.append((threading.get_ident(), device))
            return device

        driver = types.SimpleNamespace(Serial=open_serial)
        with patch.dict(sys.modules, {"serial": driver}):
            source = await within(open_transport(
                {"mode": "bridge-serial", "path": "VIRTUAL", "baudRate": "1250000",
                 "dataBits": 7, "stopBits": 2, "parity": "even"},
                lambda data: incoming.put_nowait((threading.get_ident(), data)),
            ))
        self.addAsyncCleanup(source.close)
        opened_thread, device = opened[0]
        loop_thread = threading.get_ident()
        self.assertNotEqual(opened_thread, loop_thread)
        self.assertEqual(
            {key: device.options[key] for key in ("port", "baudrate", "bytesize", "stopbits",
                                                 "parity")},
            {"port": "VIRTUAL", "baudrate": 1250000, "bytesize": 7, "stopbits": 2, "parity": "E"},
        )
        device.reads.put(b"\x00first")
        device.reads.put(b"second\xff")
        self.assertEqual(await within(incoming.get()), (loop_thread, b"\x00first"))
        self.assertEqual(await within(incoming.get()), (loop_thread, b"second\xff"))
        await source.send(b"\x00send\xff")
        write_thread, data = device.writes.get_nowait()
        self.assertNotEqual(write_thread, loop_thread)
        self.assertEqual(data, b"\x00send\xff")
        await asyncio.gather(source.close(), source.close())
        self.assertTrue(device.closed.is_set())

    async def test_cancelled_serial_write_keeps_port_open_until_driver_returns(self):
        loop = asyncio.get_running_loop()
        writing = asyncio.Event()
        finish_write = threading.Event()
        opened = []

        class SlowWriteSerial(FakeSerial):
            def write(self, data):
                loop.call_soon_threadsafe(writing.set)
                if not finish_write.wait(3):
                    raise OSError("test write timed out")
                return len(data)

        def open_serial(**options):
            device = SlowWriteSerial(**options)
            opened.append(device)
            return device

        driver = types.SimpleNamespace(Serial=open_serial)
        with patch.dict(sys.modules, {"serial": driver}):
            source = await within(open_transport(
                {"mode": "serial", "path": "VIRTUAL"}, lambda _: None,
            ))
        self.addAsyncCleanup(source.close)
        self.addCleanup(finish_write.set)
        sending = asyncio.create_task(source.send(b"command"))
        await within(writing.wait())
        try:
            sending.cancel()
            await asyncio.sleep(0)
            sending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await within(sending)
            closing = asyncio.create_task(source.close())
            done, _pending = await asyncio.wait({closing}, timeout=0.2)
            self.assertFalse(done)
            self.assertFalse(opened[0].closed.is_set())
        finally:
            finish_write.set()
        await within(closing)
        self.assertTrue(opened[0].closed.is_set())

    async def test_missing_serial_driver_reports_dependency(self):
        with patch.dict(sys.modules, {"serial": None}):
            with self.assertRaisesRegex(RuntimeError, "pySerial"):
                await open_transport({"mode": "serial", "path": "VIRTUAL"}, lambda _: None)


if __name__ == "__main__":
    unittest.main()
