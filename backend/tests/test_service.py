"""Exercise pairing, stream lifetimes, and binary RPC on loopback."""
import asyncio
import json
import struct

import numpy as np
import unittest

from aiohttp import ClientSession, WSServerHandshakeError
from aiohttp.test_utils import TestServer
from unittest.mock import patch

from backend.service import STATE, create_app, pack, unpack
from backend.job_wire import decode_job, encode_job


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

    async def test_analysis_requires_live_owner_and_returns_typed_data(self):
        endpoint = self.server.make_url("/api/v3/analysis")
        task = encode_job({"kind": "fft", "values": np.array([0., 1., 0., -1.])})
        async with self.client.post(endpoint, data=task) as response:
            self.assertEqual(response.status, 403)
        async with await self.peer() as peer:
            pair = await self.pair(peer)
            self.assertIn("fft", pair["analysisKinds"])
            headers = {"Authorization": "Bearer " + pair["session"]}
            async with self.client.post(endpoint, data=task, headers=headers) as response:
                self.assertEqual(response.status, 200)
                spectrum = decode_job(await response.read())
                self.assertTrue(spectrum)
            async with self.client.post(endpoint, data=task,
                                        headers={**headers, "Origin": "https://example.invalid"}) as response:
                self.assertEqual(response.status, 403)
            async with self.client.post(endpoint, data=b"bad", headers=headers) as response:
                self.assertEqual(response.status, 400)
            await peer.send_json({"cmd": "release", "id": 2})
            self.assertTrue((await peer.receive_json())["ok"])
            async with self.client.post(endpoint, data=task, headers=headers) as response:
                self.assertEqual(response.status, 403)

    async def test_array_source_yields_raw_bytes_and_framed_samples_in_the_same_event(self):
        async with await self.peer() as peer:
            await self.pair(peer)
            settings = {"mode": "serial", "arrayFormat": {"revision": 2, "format": {
                "header": [171], "footer": [], "channels": 1, "type": "uint16", "littleEndian": True}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (await peer.receive_json()).get("id") != 2:
                pass
            driver = self.opens[0]
            driver.on_bytes(b"\xab\x15")
            driver.on_bytes(b"\x02")
            first, data = unpack((await peer.receive()).data)
            self.assertEqual(first["array"]["rows"], 0)
            self.assertEqual(data[:2], b"\xab\x15")
            second, data = unpack((await peer.receive()).data)
            self.assertEqual(second["array"]["revision"], 2)
            self.assertEqual(second["array"]["base"], -2)
            self.assertEqual(struct.unpack_from("<iiI", data, 8), (-2, 3, 0))
            self.assertEqual(struct.unpack_from("<d", data, second["array"]["valuesStart"])[0], 533)

    async def test_array_idle_emits_a_boundary_before_the_next_transport_chunk(self):
        async with await self.peer() as peer:
            await self.pair(peer)
            settings = {"mode": "serial", "arrayFormat": {"revision": 3, "format": {
                "header": [171], "footer": [], "channels": 1, "type": "uint16", "idleTimeoutMs": 10}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (await peer.receive_json()).get("id") != 2:
                pass
            self.opens[0].on_bytes(b"\xab\x01")
            self.assertEqual(unpack((await peer.receive()).data)[0]["sequence"], 0)
            boundary = await asyncio.wait_for(peer.receive_json(), 2)
            self.assertEqual((boundary["event"], boundary["sequence"], boundary["revision"]), ("array-idle", 2, 3))
            self.opens[0].on_bytes(b"\0\xab\x02\0")
            framed, payload = unpack((await peer.receive()).data)
            self.assertEqual(struct.unpack_from("<d", payload, framed["array"]["valuesStart"])[0], 2)

    async def test_raw_format_publishes_backend_size_and_idle_boundaries(self):
        async with await self.peer() as peer:
            await self.pair(peer, captureReplay=True)
            settings = {"mode": "serial", "rawFormat": {"revision": 4,
                        "format": {"maxFrameBytes": 64, "idleTimeoutMs": 10}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (await peer.receive_json()).get("id") != 2:
                pass
            self.opens[0].on_bytes(b"x" * 130)
            received, raw = unpack((await peer.receive()).data)
            self.assertEqual((received["raw"]["revision"], received["raw"]["ends"]), (4, [64, 128]))
            self.assertEqual(raw, b"x" * 130)
            boundary = await asyncio.wait_for(peer.receive_json(), 2)
            self.assertEqual((boundary["event"], boundary["sequence"], boundary["revision"]), ("raw-idle", 130, 4))

    async def test_line_projection_keeps_original_and_decoded_array_payloads_separate(self):
        async with await self.peer() as peer:
            await self.pair(peer, captureReplay=True, rawLineProjection=True)
            settings = {"mode": "serial", "arrayFormat": {"revision": 1, "format": {
                "header": [171], "footer": [], "channels": 1, "type": "uint16", "littleEndian": True}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (await peer.receive_json()).get("id") != 2:
                pass
            self.opens[0].on_bytes(b"\xab\x0d\x0a")
            header, payload = unpack((await peer.receive()).data)
            array, lines = header["array"], header["rawLineCuts"]
            self.assertEqual(payload[:array["bytes"]], b"\xab\x0d\x0a")
            self.assertEqual(np.frombuffer(payload[array["valuesStart"]:lines["start"]], dtype="<f8").tolist(), [2573.])
            self.assertTrue(payload[lines["start"]:])

    async def test_raw_follow_recognizes_a_wire_frame_even_when_the_array_checksum_rejects_it(self):
        async with await self.peer() as peer:
            pair = await self.pair(peer, captureReplay=True, rawLineProjection=True)
            self.assertTrue(pair["rawFollowKernel"])
            settings = {"mode": "serial",
                        "arrayFormat": {"revision": 1, "format": {
                            "header": [171], "footer": [], "channels": 1, "type": "uint16",
                            "littleEndian": True, "checksum": True}},
                        "rawFollowFormat": {"revision": 2, "format": {
                            "boundary": "idle", "idleGapSeconds": 1.0, "maxFrameBytes": 1024,
                            "arrayFraming": {"header": [171], "footer": [], "footerOffset": 3, "frameLength": 4}}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (reply := await peer.receive_json()).get("id") != 2:
                pass
            self.assertTrue(reply["ok"], reply)
            self.opens[0].on_bytes(b"\xab\x01\x00\x00")
            header, payload = unpack((await asyncio.wait_for(peer.receive(), 3)).data)
            self.assertEqual(header["array"]["failures"], 1)
            follow, lines = header["rawFollow"], header["rawLineCuts"]
            result = decode_job(payload[follow["resultStart"]:lines["start"]])["raw"]
            self.assertEqual((result["before"], result["after"]), (0, 0))
            self.assertEqual(int(result["ends"][0]) // 8, 4)
            self.assertEqual(payload[:follow["bytes"]], b"\xab\x01\x00\x00")

    async def test_native_protocol_job_preserves_exact_values_over_the_http_wire(self):
        from backend.tests.test_protocol_jobs import task, field
        payload = task([field("serial", "uint64", 8)], (2**62 + 9).to_bytes(8, "little"))
        async with await self.peer() as peer:
            owner = await self.pair(peer)
            self.assertIn("protocol-decode", owner["analysisKinds"])
            async with self.client.post(self.server.make_url("/api/v3/analysis"), data=encode_job(payload),
                                        headers={"Authorization": "Bearer " + owner["session"]}) as response:
                self.assertEqual(response.status, 200)
                record = decode_job(await response.read())[0]
                self.assertEqual(record["fields"]["serial"], 2**62 + 9)

    async def test_live_protocol_reassembles_variable_length_reads_in_the_backend(self):
        schema = {"id": "variable", "schemaVersion": 3, "messages": [
            {"id": "frame", "byteLength": 0, "lengthFrom": "size + 2", "fields": [
                {"id": "magic", "name": "magic", "type": "fixed", "byteLength": 1,
                 "bytes": [170], "framingRole": "sync"},
                {"id": "size", "name": "size", "type": "uint8", "byteLength": 1},
                {"id": "data", "name": "data", "type": "bytes", "byteLength": 0, "lengthFrom": "size"}]}]}
        async with await self.peer() as peer:
            pair = await self.pair(peer, captureReplay=True)
            self.assertTrue(pair["protocolKernel"])
            settings = {"mode": "serial", "protocolFormat": {"revision": 5,
                        "format": {"schema": schema, "idleTimeoutMs": 0}}}
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": settings})
            while (await peer.receive_json()).get("id") != 2:
                pass
            self.opens[0].on_bytes(bytes([170, 2]))
            self.opens[0].on_bytes(bytes([10, 11]))
            packets = [unpack((await asyncio.wait_for(peer.receive(), 3)).data) for _ in range(2)]
            self.assertEqual(packets[0][0].get("protocol", {}).get("revision"), 5)
            for meta, payload in packets:
                self.assertEqual(payload[:meta["protocol"]["bytes"]], packets[meta["sequence"] // 2][1][:2])
            meta, payload = packets[-1]
            [record] = decode_job(payload[meta["protocol"]["resultStart"]:])["events"]
            self.assertEqual(record["metadata"]["byteOffset"], 0)
            self.assertEqual(record["metadata"]["endByte"], 4)
            self.assertEqual(record["record"]["fields"]["data"].tobytes(), b"\x0a\x0b")

    async def test_protocol_cutover_keeps_pending_reads_and_idle_in_capture_cursor_order(self):
        schema = {"id": "cutover", "schemaVersion": 3, "messages": [
            {"id": "frame", "byteLength": 0, "lengthFrom": "size + 2", "fields": [
                {"id": "sync", "name": "sync", "type": "fixed", "byteLength": 1,
                 "bytes": [170], "framingRole": "sync"},
                {"id": "size", "name": "size", "type": "uint8", "byteLength": 1},
                {"id": "data", "name": "data", "type": "bytes", "byteLength": 0, "lengthFrom": "size"}]}]}
        old_format = {"revision": 1, "format": {"schema": schema, "idleTimeoutMs": 0}}
        async with await self.peer() as peer:
            await self.pair(peer, captureReplay=True)
            await peer.send_json({"cmd": "open", "id": 2, "source": "a",
                                  "settings": {"mode": "serial", "protocolFormat": old_format}})
            while (reply := await asyncio.wait_for(peer.receive_json(), 3)).get("id") != 2:
                pass
            self.assertTrue(reply["ok"], reply)
            backend = self.app[STATE]
            projection = backend.sources["a"].protocol
            kernel = backend.capture_kernel
            original_run, original_close = kernel.run_wire, projection.close
            pushing, closing, resume_push = asyncio.Event(), asyncio.Event(), asyncio.Event()

            async def run_wire(body, **options):
                if decode_job(body)["kind"] == "protocol-stream-push" and not pushing.is_set():
                    pushing.set()
                    await resume_push.wait()
                return await original_run(body, **options)

            async def close_projection(**options):
                closing.set()
                return await original_close(**options)

            receive = self.opens[0].on_bytes
            with patch.object(kernel, "run_wire", run_wire), patch.object(projection, "close", close_projection):
                try:
                    receive(b"\xaa\x02")
                    await asyncio.wait_for(pushing.wait(), 3)
                    await peer.send_json({"cmd": "array-format", "id": 3, "source": "a", "specification": None,
                                          "protocolSpecification": {**old_format, "revision": 2}})
                    await asyncio.wait_for(closing.wait(), 3)
                    receive(b"\xaa\x01\x0a")
                    receive(b"\xaa\x01\x0b")
                finally:
                    resume_push.set()

                packets, reply = [], None
                while len(packets) < 4 or reply is None:
                    event = await asyncio.wait_for(peer.receive(), 3)
                    if isinstance(event.data, bytes):
                        meta, payload = unpack(event.data)
                        size = meta.get("protocol", {}).get("bytes", len(payload))
                        packets.append((meta["cursor"], meta["event"], meta["sequence"], payload[:size]))
                    else:
                        reply = json.loads(event.data)

            self.assertEqual(reply.get("id"), 3)
            self.assertTrue(reply["ok"], reply)
            self.assertEqual(packets, [(2, "bytes", 0, b"\xaa\x02"), (3, "protocol-idle", 2, b""),
                                       (4, "bytes", 2, b"\xaa\x01\x0a"), (5, "bytes", 5, b"\xaa\x01\x0b")])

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

    async def test_replay_retains_disconnected_reads_and_hands_off_atomically(self):
        async with await self.peer() as peer:
            paired = await self.pair(peer, captureReplay=True)
            streams = {}
            for req, key in enumerate(("first", "second"), 2):
                await peer.send_json({"cmd": "open", "id": req, "source": key, "settings": {"mode": "serial"}})
                while True:
                    reply = await peer.receive_json()
                    if reply.get("id") == req:
                        streams[key] = reply["stream"]
                        break
            self.opens[0].on_bytes(b"already")
            before, _ = unpack((await peer.receive()).data)
        for _ in range(25):
            if self.app[STATE].socket is None:
                break
            await asyncio.sleep(.01)
        self.opens[1].on_bytes(b"B")
        self.opens[0].on_bytes(b"A")
        async with await self.peer() as recovered:
            hello = await self.pair(recovered, resume=paired["session"], captureReplay=True)
            self.assertTrue(hello["captureReplay"]["pending"])
            self.opens[1].on_bytes(b"C")
            await recovered.send_json({"cmd": "capture-replay", "id": 5,
                                       "cursors": {streams["first"]: before["cursor"], streams["second"]: 0}})
            replay, payload = unpack((await recovered.receive()).data)
            self.assertTrue(replay["live"])
            self.assertEqual(replay["states"], dict.fromkeys(streams.values(), "connected"))
            recovered_bytes, offset = [], 0
            for length in replay["lengths"]:
                event, raw = unpack(payload[offset:offset + length])
                if event["event"] == "bytes":
                    recovered_bytes.append(raw)
                offset += (length + 7) // 8 * 8
            self.assertEqual(recovered_bytes, [b"B", b"A", b"C"])
            self.opens[0].on_bytes(b"after")
            latest, raw = unpack((await recovered.receive()).data)
            self.assertEqual(latest["cursor"], replay["cursors"][streams["first"]] + 1)
            self.assertEqual(raw, b"after")

    async def test_replay_keeps_history_from_both_sides_of_a_source_reopen(self):
        async with await self.peer() as peer:
            owner = await self.pair(peer, captureReplay=True)
            for request, data in ((2, b"before"), (4, b"after")):
                await peer.send_json({"cmd": "open", "id": request, "source": "a", "settings": {"mode": "serial"}})
                while (await peer.receive_json()).get("id") != request:
                    pass
                self.opens[-1].on_bytes(data)
                while (await peer.receive()).type.name != "BINARY":
                    pass
                if request == 2:
                    await peer.send_json({"cmd": "close", "id": 3, "source": "a"})
                    while (await peer.receive_json()).get("id") != 3:
                        pass
        for _ in range(50):
            if self.app[STATE].socket is None:
                break
            await asyncio.sleep(.01)
        async with await self.peer() as resumed:
            info = await self.pair(resumed, resume=owner["session"], captureReplay=True)
            [source] = info["sources"]
            await resumed.send_json({"cmd": "capture-replay", "id": 5, "cursors": {source["stream"]: 0}})
            meta, payload = unpack((await resumed.receive()).data)
            offset = 0
            events = []
            for length in meta["lengths"]:
                header, body = unpack(payload[offset:offset + length])
                events.append((header["event"], header.get("state"), body))
                offset += (length + 7) // 8 * 8
            self.assertEqual(events, [("source", "connected", b""), ("bytes", None, b"before"),
                                      ("source", "disconnected", b""), ("source", "connected", b""),
                                      ("bytes", None, b"after")])

    async def test_clearing_the_backends_retention_drops_old_records_without_reusing_the_cursor(self):
        async with await self.peer() as peer:
            await self.pair(peer, captureReplay=True)
            await peer.send_json({"cmd": "capture-retention", "id": 2, "maxBytes": 1048576, "maxFrames": 2})
            self.assertTrue((await peer.receive_json())["ok"])
            await peer.send_json({"cmd": "open", "id": 3, "source": "a", "settings": {"mode": "serial"}})
            while (reply := await peer.receive_json()).get("id") != 3:
                pass
            stream = reply["stream"]
            journal = self.app[STATE].capture_journal
            for data in (b"one", b"two", b"three"):
                self.opens[0].on_bytes(data)
                prior, _ = unpack((await peer.receive()).data)
            self.assertEqual([unpack(event.packet)[1] for event in journal.read(stream, 0).events], [b"two", b"three"])
            await peer.send_json({"cmd": "capture-clear", "id": 4})
            self.assertTrue((await peer.receive_json())["ok"])
            self.assertEqual(journal.read(stream, 0).events, ())
            self.opens[0].on_bytes(b"after")
            next_header, _ = unpack((await peer.receive()).data)
            self.assertEqual(next_header["cursor"], prior["cursor"] + 1)

    async def test_successful_tx_is_retained_separately_from_device_rx(self):
        async with await self.peer() as peer:
            await self.pair(peer, captureReplay=True)
            await peer.send_json({"cmd": "open", "id": 2, "source": "loop", "settings": {"mode": "serial"}})
            while (await peer.receive_json()).get("id") != 2:
                pass
            await peer.send_bytes(pack({"cmd": "send", "id": 3, "source": "loop"}, b"sent"))
            received, _ = unpack((await peer.receive()).data)
            sent, data = unpack((await peer.receive()).data)
            self.assertEqual((received["event"], sent["event"], data), ("bytes", "tx", b"sent"))
            self.assertEqual(sent["cursor"], received["cursor"] + 1)
            self.assertTrue((await peer.receive_json())["ok"])
            journal = self.app[STATE].capture_journal
            self.assertEqual([unpack(event.packet)[0]["event"] for event in journal.read(sent["stream"], 0).events],
                             ["source", "bytes", "tx"])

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

    async def test_http_logout_joins_an_in_progress_open_and_releases_its_handle(self):
        entered, continue_open = asyncio.Event(), asyncio.Event()
        original = self.app[STATE].transport_open

        async def slow_open(*args, **kwargs):
            entered.set()
            await continue_open.wait()
            return await original(*args, **kwargs)

        self.app[STATE].transport_open = slow_open
        async with await self.peer() as peer:
            session = (await self.pair(peer))["session"]
            await peer.send_json({"cmd": "open", "id": 2, "source": "a", "settings": {"mode": "serial"}})
            await asyncio.wait_for(entered.wait(), 2)
            endpoint = self.server.make_url("/api/v3/release")
            release = asyncio.create_task(self.client.post(endpoint, headers={"Authorization": "Bearer " + session}))
            for _ in range(100):
                if not self.app[STATE].sources:
                    break
                await asyncio.sleep(.001)
            self.assertEqual(self.app[STATE].sources, {})
            self.assertFalse(release.done())
            continue_open.set()
            async with await asyncio.wait_for(release, 2) as response:
                self.assertEqual(response.status, 204)
            self.assertEqual(self.app[STATE].sources, {})
            self.assertIsNone(self.app[STATE].session)
            self.assertTrue(self.opens[0].closed)

    async def test_confirmed_takeover_can_replace_only_a_detached_session(self):
        peer = await self.peer()
        paired = await self.pair(peer)
        self.assertTrue(paired["ok"])
        await peer.send_json({"cmd": "open", "id": 2, "source": "primary", "settings": {"mode": "serial"}})
        while (await peer.receive_json()).get("id") != 2:
            pass
        async with await self.peer() as candidate:
            self.assertEqual((await self.pair(candidate, takeover=True))["code"], "workspace-busy")
            await peer.close()
            for _ in range(25):
                if self.app[STATE].socket is None:
                    break
                await asyncio.sleep(.01)
            self.assertEqual((await self.pair(candidate))["code"], "workspace-reserved")
            accepted = await self.pair(candidate, takeover=True)
            self.assertTrue(accepted["ok"])
            self.assertNotEqual(accepted["session"], paired["session"])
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
