"""Exercise pairing, stream lifetimes, and binary RPC on loopback."""
import asyncio
import json
import struct

import numpy as np
import unittest

from aiohttp import ClientSession, WSServerHandshakeError
from aiohttp.test_utils import TestServer

from backend.service import STATE, create_app, pack, unpack


class FakeTransport:
    async def send(self, data):
        self.on_bytes(data)

    async def close(self):
        self.closed = True


class BackendTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.opens = []

        async def open_transport(settings, on_bytes, *, on_status):
            driver = FakeTransport()
            driver.on_bytes, driver.closed = on_bytes, False
            self.opens.append(driver)
            on_status("connected")
            return driver

        self.app = create_app(access_code="test-code", transport_open=open_transport)
        self.server = TestServer(self.app)
        await self.server.start_server()
        self.client = ClientSession()

    async def asyncTearDown(self):
        await self.client.close()
        await self.server.close()

    async def peer(self, **kwargs):
        return await self.client.ws_connect(self.server.make_url("/api/v3/session"), **kwargs)

    async def pair(self, peer, **kwargs):
        await peer.send_json({"cmd": "pair", "id": 1, "code": "test-code", **kwargs})
        return await peer.receive_json()

    async def test_code_and_origin(self):
        self.assertIsNone(self.app[STATE].socket)
        with self.assertRaises(WSServerHandshakeError):
            await self.peer(origin="https://example.invalid")
        async with await self.peer() as peer:
            await peer.send_json({"cmd": "pair", "id": 1, "code": "wrong"})
            self.assertEqual((await peer.receive_json())["code"], "access-code")
        async with await self.client.get(self.server.make_url("/api/v3/health")) as health:
            response = await health.json()
            self.assertEqual(response["protocol"], 3)
            self.assertNotIn("code", response)

    async def test_pair_resume_and_source_cleanup(self):
        peer = await self.peer()
        paired = await self.pair(peer)
        self.assertTrue(paired["ok"])
        async with await self.peer() as busy:
            self.assertEqual((await self.pair(busy))["code"], "workspace-busy")
        await peer.send_json({"cmd": "open", "id": 2, "source": "primary", "settings": {"mode": "serial"}})
        while (await peer.receive_json()).get("id") != 2:
            pass
        await peer.send_bytes(pack({"cmd": "send", "id": 3, "source": "primary"}, b"ABC"))
        received = await peer.receive()
        result, data = unpack(received.data)
        self.assertEqual(result["event"], "bytes")
        self.assertEqual(result["sequence"], 0)
        self.assertEqual(data, b"ABC")
        self.assertTrue((await peer.receive_json())["ok"])
        await peer.close()
        for _ in range(25):
            if self.app[STATE].socket is None:
                break
            await asyncio.sleep(.01)
        self.assertFalse(self.opens[0].closed)
        async with await self.peer() as recovered:
            reply = await self.pair(recovered, resume=paired["session"])
            self.assertEqual(reply["session"], paired["session"])
            await recovered.send_json({"cmd": "release", "id": 4})
            self.assertTrue((await recovered.receive_json())["ok"])
        self.assertTrue(self.opens[0].closed)

    async def test_two_instances_authenticate_and_release_independently(self):
        async with TestServer(create_app(access_code="other-code")) as other:
            async with await self.peer() as left, await self.client.ws_connect(other.make_url("/api/v3/session")) as right:
                first = await self.pair(left)
                self.assertTrue(first["ok"])
                denied = await self.pair(right, resume=first["session"])
                self.assertEqual(denied["code"], "access-code")
                second = await self.pair(right, code="other-code")
                self.assertTrue(second["ok"])
                self.assertNotEqual(first["instance"], second["instance"])
                await left.send_json({"cmd": "release", "id": 2})
                self.assertTrue((await left.receive_json())["ok"])
                self.assertEqual(other.app[STATE].session, second["session"])

    async def test_confirmed_fallback_releases_reserved_serial_even_without_websocket(self):
        peer = await self.peer()
        session = (await self.pair(peer))["session"]
        await peer.send_json({"cmd": "open", "id": 2, "source": "primary", "settings": {"mode": "serial"}})
        while (await peer.receive_json()).get("id") != 2:
            pass
        await peer.close()
        endpoint = self.server.make_url("/api/v3/release")
        async with self.client.post(endpoint, headers={"Authorization": "Bearer invalid"}) as response:
            self.assertEqual(response.status, 403)
        self.assertFalse(self.opens[0].closed)
        async with self.client.post(endpoint, headers={"Authorization": "Bearer " + session}) as response:
            self.assertEqual(response.status, 204)
        self.assertTrue(self.opens[0].closed)

    async def test_wavelet_delta_matches_full_window(self):
        async with await self.peer() as peer:
            self.assertTrue((await self.pair(peer))["ok"])
            signal = np.sin(np.arange(1056, dtype="<f8") / 8)
            async def calculate(first, end, payload_first, ident):
                header = {"cmd": "wavelet", "id": ident, "windowStream": "test", "rate": 1000,
                          "inputFirst": first, "inputEnd": end, "payloadFirst": payload_first,
                          "visibleStart": 0, "visibleLength": end - first, "frequencyRows": 10}
                await peer.send_bytes(pack(header, signal[payload_first:end].tobytes()))
                reply = await peer.receive()
                return unpack(reply.data)

            initial, _ = await calculate(0, 1024, 0, 2)
            delta, subset = await calculate(32, 1056, 1024, 3)
            exact, full = await calculate(32, 1056, 32, 4)
            self.assertEqual(initial["engine"], "cpu")
            self.assertEqual(delta["columns"], exact["columns"])
            self.assertEqual(subset, full)

    async def test_array_batch_decodes_big_endian_payloads_without_touching_frame_boundaries(self):
        async with await self.peer() as peer:
            self.assertTrue((await self.pair(peer))["ok"])
            first = b"\xAB" + struct.pack(">qq", -9007199254740993, 7) + b"\xF3"
            second = b"\xAB" + struct.pack(">qq", 2**63 - 1, -6) + b"\xF3"
            header = {"cmd": "decode-array-batch", "id": 3, "type": "int64", "littleEndian": False,
                      "frameLength": 18, "headerLength": 1, "channels": 2}
            await peer.send_bytes(pack(header, first + second))
            response = await peer.receive()
            self.assertIsInstance(response.data, bytes, response.data)
            reply, data = unpack(response.data)
            self.assertEqual(reply["samples"], 4)
            self.assertEqual(struct.unpack("<4d", data), (-9007199254740992.0, 7., float(2**63), -6.))
            await peer.send_bytes(pack(header, first + second[:-1]))
            self.assertFalse((await peer.receive_json())["ok"])

    async def test_array_batch_preserves_float_special_values_and_unsigned_payloads(self):
        async with await self.peer() as peer:
            self.assertTrue((await self.pair(peer))["ok"])
            header = {"cmd": "decode-array-batch", "id": 3, "type": "float32", "littleEndian": True,
                      "frameLength": 17, "headerLength": 0, "channels": 4}
            raw = struct.pack("<4f", float("inf"), float("nan"), -0., -2.5) + b"\xCD"
            await peer.send_bytes(pack(header, raw))
            _, data = unpack((await peer.receive()).data)
            values = np.frombuffer(data, dtype="<f8")
            np.testing.assert_array_equal(values, [np.inf, np.nan, -0., -2.5])
            self.assertTrue(np.signbit(values[2]))
            await peer.send_bytes(pack({**header, "type": "uint32", "channels": 1, "frameLength": 4},
                                       struct.pack("<I", 2**32 - 1)))
            _, data = unpack((await peer.receive()).data)
            self.assertEqual(struct.unpack("<d", data), (4294967295.0,))

    def test_binary_header_validation(self):
        packet = pack({"event": "bytes"}, b"\xff")
        self.assertEqual((4 + struct.unpack_from("<I", packet)[0]) % 8, 0)
        self.assertEqual(unpack(packet), ({"event": "bytes"}, b"\xff"))
        with self.assertRaises(ValueError):
            unpack(struct.pack("<I", 4) + b"{}")
        invalid = json.dumps([]).encode()
        with self.assertRaises(ValueError):
            unpack(struct.pack("<I", len(invalid)) + invalid)
