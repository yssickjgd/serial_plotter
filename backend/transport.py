"""Source transports with ordered byte callbacks on the backend event loop."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
import socket


READ_SIZE = 65536
TCP_CONNECT_TIMEOUT = 10
SERIAL_READ_TIMEOUT = 0.05
SERIAL_WRITE_TIMEOUT = 1


def _number(value, name, minimum, maximum):
    try:
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            raise ValueError
        parsed = int(value)
        if isinstance(value, float) and parsed != value:
            raise ValueError
        if minimum <= parsed <= maximum:
            return parsed
    except (ValueError, OverflowError):
        pass
    raise ValueError(f"{name} must be an integer from {minimum} to {maximum}")


def _address(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} is required")
    return value.strip()


def _endpoint(host, port):
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


def _notify(callback, event, error=None):
    if callback is None:
        return
    try:
        callback(event, error)
    except Exception as exc:
        asyncio.get_running_loop().call_exception_handler(
            {"message": "Source status callback failed", "exception": exc}
        )


def _resource_error(resource, error):
    return OSError(error.errno, f"{resource}: {error.strerror or error}") if error.errno else OSError(
        f"{resource}: {error}"
    )


async def _bind_socket(host, port, kind):
    family = socket.AF_INET6 if kind == socket.SOCK_STREAM and ":" in host else socket.AF_INET
    addresses = await asyncio.get_running_loop().getaddrinfo(host, port, family=family, type=kind)
    sock = socket.socket(family, kind)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        elif kind == socket.SOCK_STREAM:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(addresses[0][4])
        sock.setblocking(False)
        return sock
    except BaseException:
        sock.close()
        raise


class _Transport:
    def __init__(self, resource, on_bytes, on_status):
        self._resource = resource
        self._on_bytes = on_bytes
        self._on_status = on_status
        self._close_task = None
        self._disconnected = False
        self._received_bytes = self._received_chunks = self._read_errors = self._delivery_errors = 0
        self.local_address = None

    def _status(self, event, error=None):
        _notify(self._on_status, event, error)

    def _deliver(self, data):
        self._received_bytes += len(data)
        self._received_chunks += 1
        try:
            self._on_bytes(data)
        except Exception as exc:
            self._delivery_errors += 1
            asyncio.get_running_loop().call_exception_handler(
                {"message": f"{self._resource} byte callback failed", "exception": exc}
            )

    def _error(self, error):
        self._read_errors += 1
        self._status("error", str(_resource_error(self._resource, error)))

    def capture_diagnostics(self):
        return {
            "receivedBytes": self._received_bytes, "receivedChunks": self._received_chunks,
            "readErrors": self._read_errors, "deliveryErrors": self._delivery_errors,
        }

    def _disconnect(self):
        if not self._disconnected:
            self._disconnected = True
            self._status("disconnected")

    def _start_close(self):
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close())
        return self._close_task

    async def close(self):
        await asyncio.shield(self._start_close())

    async def _close(self):
        try:
            await self._release()
        finally:
            self._disconnect()


class _TcpTransport(_Transport):
    def __init__(self, resource, on_bytes, on_status, *, listening):
        super().__init__(resource, on_bytes, on_status)
        self._listening = listening
        self._server = None
        self._writer = None
        self._readers = set()

    async def listen(self, host, port):
        sock = await _bind_socket(host, port, socket.SOCK_STREAM)
        try:
            self._server = await asyncio.start_server(self._attach, sock=sock)
        except BaseException:
            sock.close()
            raise
        self.local_address = sock.getsockname()[:2]
        self._status("listening")

    async def connect(self, host, port):
        try:
            async with asyncio.timeout(TCP_CONNECT_TIMEOUT):
                reader, writer = await asyncio.open_connection(host, port)
        except TimeoutError as exc:
            raise OSError("connection timed out") from exc
        self.local_address = writer.get_extra_info("sockname")[:2]
        self._attach(reader, writer)

    def _attach(self, reader, writer):
        if self._close_task is not None:
            writer.transport.abort()
            return
        if self._writer is not None:
            self._writer.transport.abort()
        self._writer = writer
        task = asyncio.create_task(self._read(reader, writer))
        self._readers.add(task)
        task.add_done_callback(self._readers.discard)
        self._status("peer-connected" if self._listening else "connected")

    async def _read(self, reader, writer):
        try:
            while self._writer is writer and self._close_task is None:
                data = await reader.read(READ_SIZE)
                if not data:
                    break
                if self._writer is writer and self._close_task is None:
                    self._deliver(data)
        except OSError as exc:
            if self._writer is writer and self._close_task is None:
                self._error(exc)
        finally:
            if self._writer is writer:
                self._writer = None
                if self._close_task is None:
                    if self._listening:
                        self._status("peer-disconnected")
                    else:
                        self._disconnect()
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()

    async def send(self, data):
        writer = self._writer
        if writer is None or writer.is_closing() or self._close_task is not None:
            raise ConnectionError(f"{self._resource}: no connected peer")
        writer.write(data)
        await writer.drain()

    async def _release(self):
        if self._server is not None:
            self._server.close()
        if self._writer is not None:
            self._writer.transport.abort()
        if self._readers:
            await asyncio.gather(*self._readers)
        if self._server is not None:
            await self._server.wait_closed()


class _UdpTransport(_Transport):
    async def listen(self, host, port, local_host, local_port):
        self._loop = asyncio.get_running_loop()
        remote = await self._loop.getaddrinfo(host, port, family=socket.AF_INET, type=socket.SOCK_DGRAM)
        self._remote = remote[0][4]
        self._socket = await _bind_socket(local_host, local_port, socket.SOCK_DGRAM)
        self.local_address = self._socket.getsockname()
        self._reader = asyncio.create_task(self._read())
        self._status("listening")

    async def _read(self):
        while self._close_task is None:
            try:
                data, _peer = await self._loop.sock_recvfrom(self._socket, READ_SIZE)
            except ConnectionResetError as exc:
                # On Windows an ICMP Port Unreachable can surface on an unconnected socket.
                if self._close_task is None:
                    self._error(exc)
                continue
            except OSError as exc:
                if self._close_task is None:
                    self._error(exc)
                    self._start_close()
                break
            if self._close_task is None:
                self._deliver(data)

    async def send(self, data):
        if self._close_task is not None:
            raise ConnectionError(f"{self._resource}: socket closed")
        await self._loop.sock_sendto(self._socket, data, self._remote)

    async def _release(self):
        self._reader.cancel()
        try:
            with suppress(asyncio.CancelledError):
                await self._reader
        finally:
            self._socket.close()


class _SerialTransport(_Transport):
    async def connect(self, path, baud, bits, stop, parity):
        try:
            import serial
        except ImportError as exc:
            raise RuntimeError("Serial sources require pySerial") from exc
        self._loop = asyncio.get_running_loop()
        self._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="serialplotter-serial")
        self._write_lock = asyncio.Lock()
        self._pending_write = None
        opening = self._executor.submit(
            serial.Serial, port=path, baudrate=baud, bytesize=bits, stopbits=stop,
            parity=parity, timeout=SERIAL_READ_TIMEOUT, write_timeout=SERIAL_WRITE_TIMEOUT,
            exclusive=True,
        )
        opened = asyncio.wrap_future(opening)
        try:
            self._device = await asyncio.shield(opened)
        except asyncio.CancelledError:
            if not opened.cancel() and not opened.cancelled():
                opened.exception()
            # A serial driver can complete the open after the owner has cancelled.
            self._executor.submit(self._close_abandoned_device, opening)
            self._executor.shutdown(wait=False)
            raise
        except BaseException:
            self._executor.shutdown(wait=False)
            raise
        self._reader = asyncio.create_task(self._read())
        self._status("connected")

    @staticmethod
    def _close_abandoned_device(opening):
        with suppress(Exception):
            opening.result().close()

    def _read_batch(self):
        return self._device.read(min(self._device.in_waiting or 1, READ_SIZE))

    async def _read(self):
        try:
            while self._close_task is None:
                data = await self._loop.run_in_executor(self._executor, self._read_batch)
                if data and self._close_task is None:
                    self._deliver(data)
        except OSError as exc:
            if self._close_task is None:
                self._error(exc)
                self._start_close()

    async def _wait_for_write(self):
        # A cancelled caller can leave its driver write running.
        if self._pending_write is not None:
            with suppress(Exception):
                await asyncio.shield(self._pending_write)

    async def send(self, data):
        async with self._write_lock:
            await self._wait_for_write()
            if self._close_task is not None:
                raise ConnectionError(f"{self._resource}: port closed")
            self._pending_write = self._loop.run_in_executor(
                self._executor, self._device.write, bytes(data)
            )
            written = await asyncio.shield(self._pending_write)
            if written != len(data):
                raise OSError(f"{self._resource}: wrote {written} of {len(data)} bytes")

    async def _release(self):
        try:
            await self._reader
        finally:
            try:
                async with self._write_lock:
                    await self._wait_for_write()
                    await self._loop.run_in_executor(self._executor, self._device.close)
            finally:
                self._executor.shutdown(wait=False)


async def open_transport(settings, on_bytes, *, on_status=None):
    """Open a source; callbacks receive bytes or (event, error) on the event loop."""
    mode = settings.get("mode")
    resource = mode
    try:
        if mode in ("serial", "bridge-serial"):
            path = _address(settings.get("path"), "serial path")
            resource = f"Serial {path}"
            baud = _number(settings.get("baudRate", 115200), "baudRate", 1, 2147483647)
            bits = _number(settings.get("dataBits", 8), "dataBits", 5, 8)
            stop = _number(settings.get("stopBits", 1), "stopBits", 1, 2)
            parity = {"none": "N", "even": "E", "odd": "O"}.get(str(settings.get("parity", "none")))
            if parity is None:
                raise ValueError("parity must be none, even or odd")
            transport = _SerialTransport(resource, on_bytes, on_status)
            await transport.connect(path, baud, bits, stop, parity)
        elif mode == "tcp-client":
            host = _address(settings.get("host"), "host")
            port = _number(settings.get("port"), "port", 1, 65535)
            resource = f"TCP client {_endpoint(host, port)}"
            transport = _TcpTransport(resource, on_bytes, on_status, listening=False)
            await transport.connect(host, port)
        elif mode == "tcp-server":
            host = _address(settings.get("localHost", "0.0.0.0"), "localHost")
            port = _number(settings.get("port", settings.get("localPort")), "port", 0, 65535)
            resource = f"TCP listener {_endpoint(host, port)}"
            transport = _TcpTransport(resource, on_bytes, on_status, listening=True)
            await transport.listen(host, port)
        elif mode == "udp":
            host = _address(settings.get("host"), "host")
            port = _number(settings.get("port"), "port", 1, 65535)
            local_host = _address(settings.get("localHost", "0.0.0.0"), "localHost")
            configured_port = settings.get("localPort")
            local_port = port if configured_port is None or str(configured_port).strip() == "" else _number(
                configured_port, "localPort", 0, 65535
            )
            resource = f"UDP listener {_endpoint(local_host, local_port)} to {_endpoint(host, port)}"
            transport = _UdpTransport(resource, on_bytes, on_status)
            await transport.listen(host, port, local_host, local_port)
        else:
            raise ValueError(f"Unsupported source transport: {mode!r}")
    except OSError as exc:
        error = _resource_error(resource, exc)
        _notify(on_status, "error", str(error))
        raise error from exc
    except (ValueError, RuntimeError) as exc:
        _notify(on_status, "error", str(exc))
        raise
    return transport
