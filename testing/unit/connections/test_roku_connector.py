"""Unit tests for home_hub.connections.roku (ECP-2, Private Listening, WoL, webOS, Vizio)."""

from __future__ import annotations

import asyncio
import base64
import json
import struct
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp

from home_hub.connections import roku
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeResponse,
    FakeState,
)


class _FakeEcpWS:
    """Minimal async WebSocket stub simulating Roku ECP-2 challenge/auth and response frames."""

    def __init__(self, rx_messages: list[dict]) -> None:
        self._rx = list(rx_messages)
        self.sent: list[str] = []
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    async def receive_json(self):
        return self._rx.pop(0)

    async def send_str(self, data: str):
        self.sent.append(data)

    async def close(self):
        self.closed = True


class _FakeClientSessionCM:
    """Async context-manager wrapper yielding a fake ``aiohttp.ClientSession`` for ECP-2 WS calls."""

    def __init__(self, ws: _FakeEcpWS) -> None:
        self._ws = ws
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    def ws_connect(self, *_a, **_kw):
        return self._ws

    async def close(self):
        self.closed = True


class TestRokuConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Roku ECP-2/HTTP fallbacks, Private Listening RTP/RTCP audio, WoL, LG webOS, and Vizio SmartCast controls."""

    async def test_ecp2_query_apps_icon_launch_and_keys_with_fallbacks(self) -> None:
        """Verify the ECP-2 WebSocket -> HTTP ECP -> HA remote.send_command fallback ladder."""
        apps_xml = b'<apps><app id="12" type="appl" version="1.0">Netflix</app></apps>'
        ws_apps = _FakeEcpWS([
            {"param-challenge": "ch1"},
            {"status": "200"},
            {"response-id": "2", "content-data": base64.b64encode(apps_xml).decode()},
        ])
        with patch.object(roku.aiohttp, "ClientSession", return_value=_FakeClientSessionCM(ws_apps)):
            apps = await roku.roku_query_apps("192.168.1.60")
        self.assertEqual(apps[0]["name"], "Netflix")

        ws_icon = _FakeEcpWS([
            {"param-challenge": "ch2"},
            {"status": "200"},
            {"response-id": "2", "content-data": base64.b64encode(b"PNG").decode(), "content-type": "image/png"},
        ])
        with patch.object(roku.aiohttp, "ClientSession", return_value=_FakeClientSessionCM(ws_icon)):
            icon_b, ctype = await roku.roku_query_icon("192.168.1.60", "12")
        self.assertEqual((icon_b, ctype), (b"PNG", "image/png"))

        # Launch via ECP-2 succeeds; fallback via HTTP when allowed
        ws_launch = _FakeEcpWS([{"param-challenge": "c"}, {"status": "200"}, {"response-id": "2", "status": "200"}])
        hass = FakeHomeAssistant(clientsession=FakeClientSession(responses=[FakeResponse(status=200), FakeResponse(status=200)]))
        with patch.object(roku.aiohttp, "ClientSession", return_value=_FakeClientSessionCM(ws_launch)):
            res_l = await roku.roku_launch_app(hass, "192.168.1.60", "12", content_id="abc", media_type="movie")
        self.assertEqual(res_l["status"], "200")

        with patch.object(roku, "_ecp2_one_shot", AsyncMock(side_effect=RuntimeError("ws down"))):
            res_fb = await roku.roku_launch_app(hass, "192.168.1.60", "12", allow_http_fallback=True)
        self.assertEqual(res_fb["method"], "http")

        # Keys via ECP-2 and HTTP fallback
        ws_keys = _FakeEcpWS([{"param-challenge": "c"}, {"status": "200"}, {"response-id": "2", "status": "200"}])
        with patch.object(roku.aiohttp, "ClientSession", return_value=_FakeClientSessionCM(ws_keys)):
            method, cnt = await roku.roku_send_type_keys(hass, "192.168.1.60", ["Lit_A"])
        self.assertEqual((method, cnt), ("ecp2", 1))

        with patch.object(roku, "_ecp2_send_keys", AsyncMock(side_effect=RuntimeError("no ecp2"))):
            m2, c2 = await roku.roku_send_type_keys(hass, "192.168.1.60", ["Lit_B"])
        self.assertEqual((m2, c2), ("http", 1))

        # roku_http_keypress error triggers remote.send_command fallback
        hass_kp = FakeHomeAssistant(clientsession=FakeClientSession(responses=[RuntimeError("net")]))
        await roku.roku_http_keypress(hass_kp, "192.168.1.60", "Home", fallback_remote_entity="remote.family_room")
        self.assertEqual(hass_kp.services.calls[0][1], "send_command")

    async def test_headphones_session_rtp_rtcp_and_stop(self) -> None:
        """Verify RTCP XDLY/NCLI handshake flags, RTP v2 Opus (PT=97) decoding, non-Opus filtering, and idempotent stop()."""
        fake_rframe = types.SimpleNamespace(samples=960, planes=[bytes(960 * 4)])
        fake_codec = types.SimpleNamespace(decode=lambda pkt: [object()])
        fake_resampler = types.SimpleNamespace(resample=lambda fr: [fake_rframe])
        fake_av = types.SimpleNamespace(
            CodecContext=types.SimpleNamespace(create=lambda *a: fake_codec),
            AudioResampler=lambda **_kw: fake_resampler,
            Packet=lambda data: data,
        )
        browser_ws = types.SimpleNamespace(closed=False, send_bytes=AsyncMock(), send_json=AsyncMock())

        with patch.dict(sys.modules, {"av": fake_av}), patch.object(roku, "_get_local_ip", return_value="192.168.1.52"):
            sess = roku.RokuHeadphonesSession(FakeHomeAssistant(), "192.168.1.60", browser_ws)
            sess._streaming_ready = True
            sess.rtp_transport = MagicMock()
            sess.rtcp_transport = MagicMock()

            # RTCP XDLY and NCLI detection
            sess.on_rtcp_datagram(b"\x80\xcc\x00\x03\x00\x00\x00\x00XDLY\x00\x00", ("192.168.1.60", 5150))
            sess.on_rtcp_datagram(b"\x80\xcc\x00\x03\x00\x00\x00\x00NCLI\x00\x00", ("192.168.1.60", 5150))
            self.assertTrue(sess.got_xdly.is_set())
            self.assertTrue(sess.got_ncli.is_set())

            # Valid RTP v2 payload type 97 (Opus) decodes into 3840-byte PCM chunk
            rtp_hdr = bytes([0x80, 97]) + b"\x00" * 10 + b"\xaa\xbb\xcc"
            sess.on_rtp_datagram(rtp_hdr, ("192.168.1.60", 6970))
            self.assertEqual(sess.rtp_packets_received, 1)
            self.assertEqual(sess._send_queue.qsize(), 1)

            # Non-RTP / wrong PT ignored
            sess.on_rtp_datagram(bytes([0x80, 96]) + b"\x00" * 12, ("192.168.1.60", 6970))
            self.assertEqual(sess.rtp_packets_received, 1)

            # RTCP handshake completes immediately since XDLY & NCLI are set
            await sess._rtcp_handshake()
            await sess.stop()
            self.assertTrue(sess.closed)
            await sess.stop()  # idempotent

    async def test_wol_webos_and_vizio_controls(self) -> None:
        mock_sock = MagicMock()
        hass = FakeHomeAssistant(
            states=[FakeState("media_player.basement_tv", "on", {"source_list": ["YouTube", "HDMI 1"]})],
            clientsession=FakeClientSession(responses=[FakeResponse(status=200), FakeResponse(status=200)]),
            config_entries={"vizio": [types.SimpleNamespace(entry_id="viz1", domain="vizio", data={"host": "192.168.1.70", "access_token": "vtok"})]},
            entity_registry=FakeEntityRegistry([FakeEntityEntry("media_player.master_tv", config_entry_id="viz1")]),
        )

        with patch("home_hub.connections.roku.socket.socket", return_value=mock_sock):
            sent = await roku.async_send_wol_packets(hass, ["02:aa:bb:cc:dd:01"], bursts=2, interval_sec=0)
        self.assertEqual(sent, ["02:aa:bb:cc:dd:01"])

        # webOS launch & typing
        self.assertTrue(await roku._launch_webos_app_on_entity(hass, "media_player.basement_tv", launch_source="youtube"))
        self.assertTrue(await roku._launch_webos_app_on_entity(hass, "media_player.basement_tv", launch_app_id="netflix"))
        await roku.webos_send_type_input(hass, "media_player.basement_tv", text="abc", special_key="enter")
        await roku.webos_send_type_input(hass, "media_player.basement_tv", special_key="backspace")
        await roku.webos_send_type_input(hass, "media_player.basement_tv", special_key="ok")
        await roku.webos_send_type_input(hass, "media_player.basement_tv", special_key="back")

        # Vizio lookup & batched key_command (> 6 chars triggers 2 PUT batches)
        host, tok = roku.vizio_lookup_connection(hass, "media_player.master_tv", "")
        self.assertEqual((host, tok), ("192.168.1.70", "vtok"))
        res_v = await roku.vizio_send_key_command(hass, host, tok, text="ABCDEFG")
        self.assertEqual(res_v, ("192.168.1.70:7345", 7))
        self.assertIsNone(await roku.vizio_send_key_command(hass, "", tok, text="A"))

    async def test_headphones_session_start_and_webos_wake_helpers(self) -> None:
        fake_av = types.SimpleNamespace(
            CodecContext=types.SimpleNamespace(create=lambda *a: types.SimpleNamespace(decode=lambda p: [])),
            AudioResampler=lambda **_kw: types.SimpleNamespace(resample=lambda f: []),
            Packet=lambda d: d,
        )
        ws = _FakeEcpWS([{"param-challenge": "ch1"}, {"status": "200"}, {"status": "200"}])
        ws.__aiter__ = lambda: ws
        ws.__anext__ = AsyncMock(side_effect=StopAsyncIteration)

        async def _ws_connect(*_a, **_kw):
            return ws

        ecp_sess = types.SimpleNamespace(ws_connect=_ws_connect, closed=False, close=AsyncMock())
        browser_ws = types.SimpleNamespace(closed=False, send_bytes=AsyncMock(), send_json=AsyncMock())

        loop = asyncio.get_running_loop()
        with (
            patch.dict(sys.modules, {"av": fake_av}),
            patch.object(roku, "_get_local_ip", return_value="192.168.1.52"),
            patch("home_hub.connections.roku.socket.socket", return_value=MagicMock()),
            patch.object(loop, "create_datagram_endpoint", AsyncMock(return_value=(MagicMock(), MagicMock()))),
            patch.object(roku.aiohttp, "ClientSession", return_value=ecp_sess),
        ):
            sess = roku.RokuHeadphonesSession(FakeHomeAssistant(), "192.168.1.60", browser_ws)
            await sess.start()
            self.assertTrue(sess._streaming_ready)
            browser_ws.send_json.assert_awaited_once()
            await sess.stop()
            self.assertTrue(sess.closed)

        # _find_live_ip_for_macs & _probe_tcp_any
        api_stub = types.SimpleNamespace(
            async_get_connected_devices=AsyncMock(return_value={"02:aa:bb:cc:dd:01": types.SimpleNamespace(ip="192.168.1.99")})
        )
        hass_as = FakeHomeAssistant(
            config_entries={"asuswrt": [types.SimpleNamespace(entry_id="a1", runtime_data=types.SimpleNamespace(_api=api_stub))]}
        )
        self.assertEqual(await roku._find_live_ip_for_macs(hass_as, ["02:AA:BB:CC:DD:01"]), "192.168.1.99")

        mock_w = MagicMock()
        mock_w.wait_closed = AsyncMock()
        with patch("home_hub.connections.roku.asyncio.open_connection", AsyncMock(return_value=(MagicMock(), mock_w))):
            self.assertTrue(await roku._probe_tcp_any("192.168.1.99"))
        with patch("home_hub.connections.roku.asyncio.open_connection", AsyncMock(side_effect=OSError("down"))):
            self.assertFalse(await roku._probe_tcp_any("192.168.1.99"))

    async def test_vizio_audio_settings_and_closed_loop_volume(self) -> None:
        """Verify internal-speaker MODIFY vs. CEC soundbar closed-loop ramp (2x gain, ARC-0 glitch filter, auto-unmute, max_volume trim, stall guard)."""
        # 1. vizio_get_audio_settings + vizio_get_volume_info
        hass_info = FakeHomeAssistant(
            clientsession=FakeClientSession(
                responses=[
                    FakeResponse(
                        status=200,
                        json_data={
                            "STATUS": {"RESULT": "SUCCESS"},
                            "ITEMS": [
                                {"CNAME": "tv_speakers", "NAME": "Audio Out", "VALUE": "VIZIO M21d", "TYPE": "T_LIST_X_V1"},
                                {"CNAME": "volume", "NAME": "Volume", "VALUE": 44, "TYPE": "T_VALUE_V1", "ENABLED": "FALSE"},
                            ],
                        },
                    ),
                    FakeResponse(status=404),
                    FakeResponse(
                        status=200,
                        json_data={
                            "ITEMS": [
                                {"CNAME": "tv_speakers", "VALUE": "VIZIO M21d"},
                                {"CNAME": "volume", "VALUE": 44, "HASHVAL": 999, "ENABLED": "FALSE"},
                            ]
                        },
                    ),
                ]
            )
        )
        aud = await roku.vizio_get_audio_settings(hass_info, "192.168.1.93", "tok")
        self.assertEqual(aud["items"][1]["value"], 44)
        vinfo = await roku.vizio_get_volume_info(hass_info, "192.168.1.93", "tok")
        self.assertEqual(vinfo["volume"], 44)
        self.assertEqual(vinfo["enabled"], "FALSE")
        self.assertEqual(vinfo["hashval"], 999)

        # 2. vizio_send_volume_steps chunks into <= 4 keys per PUT
        sess_steps = FakeClientSession(responses=[FakeResponse(status=200), FakeResponse(status=200)])
        hass_steps = FakeHomeAssistant(clientsession=sess_steps)
        sent = await roku.vizio_send_volume_steps(
            hass_steps, "192.168.1.93", "tok", 1, 6, chunk_size=4, chunk_delay=0
        )
        self.assertEqual(sent, 6)
        self.assertEqual(len(sess_steps.calls), 2)

        # 3. Fast MODIFY path on internal TV speakers (ENABLED != "FALSE")
        hass_mod = FakeHomeAssistant(
            clientsession=FakeClientSession(responses=[FakeResponse(status=200, json_data={"STATUS": {"RESULT": "SUCCESS"}})])
        )
        with (
            patch.object(
                roku,
                "vizio_get_volume_info",
                AsyncMock(
                    side_effect=[
                        {"volume": 100, "hashval": 123, "enabled": "TRUE"},
                        {"volume": 50, "hashval": 123, "enabled": "TRUE"},
                    ]
                ),
            ),
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_mod = await roku.vizio_set_volume_closed_loop(hass_mod, "192.168.1.33", "tok", 50)
        self.assertTrue(res_mod["ok"])
        self.assertEqual(res_mod["method"], "modify")
        self.assertEqual(res_mod["volume"], 50)

        # 4. Paced 2-key CEC soundbar path (ENABLED="FALSE" skips fake MODIFY): 2x gain + transient 0 filtered!
        # Starts at 20, target 60:
        #   Pass 1 sends 6 clicks (calibration probe) -> transient 0 ignored -> reads 32, 32 (+12 => gain 2.0)
        #   Pass 2 computes err=28 / 2.0 = 14 clicks -> reads 60, 60 -> done!
        read_seq = [
            {"volume": 20, "hashval": 11, "enabled": "FALSE"},
            {"volume": 0, "hashval": 11, "enabled": "FALSE"},   # transient ARC 0 glitch!
            {"volume": 32, "hashval": 11, "enabled": "FALSE"},
            {"volume": 32, "hashval": 11, "enabled": "FALSE"},  # stable readback
            {"volume": 60, "hashval": 11, "enabled": "FALSE"},
            {"volume": 60, "hashval": 11, "enabled": "FALSE"},  # converged!
        ]
        step_calls: list[tuple[int, int]] = []

        async def _fake_steps(_h, _host, _tok, direction, count, **_kw):
            step_calls.append((direction, count))
            return count

        with (
            patch.object(roku, "vizio_get_volume_info", AsyncMock(side_effect=read_seq)),
            patch.object(roku, "vizio_send_volume_steps", AsyncMock(side_effect=_fake_steps)),
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_cl = await roku.vizio_set_volume_closed_loop(FakeHomeAssistant(), "192.168.1.89", "tok", 60)
        self.assertTrue(res_cl["ok"])
        self.assertEqual(res_cl["method"], "closed_loop")
        self.assertEqual(res_cl["volume"], 60)
        self.assertEqual(step_calls, [(1, 6), (1, 14)])

        # 4b. Full 0 -> 100 sweep with simulated occasional CEC drops auto-unmutes and reaches 100
        sim_vol = 0
        sweep_calls: list[tuple[int, int]] = []
        unmute_cb = AsyncMock()

        async def _sim_read(*_a, **_kw):
            return {"volume": sim_vol, "hashval": 11, "enabled": "FALSE"}

        async def _sim_steps(_h, _host, _tok, direction, count, **kw):
            nonlocal sim_vol
            self.assertEqual(kw.get("chunk_size"), 1)
            sweep_calls.append((direction, count))
            eff = max(1, count - (1 if count >= 16 else 0))
            sim_vol = max(0, min(100, sim_vol + direction * eff))
            return count

        with (
            patch.object(roku, "vizio_get_volume_info", AsyncMock(side_effect=_sim_read)),
            patch.object(roku, "vizio_send_volume_steps", AsyncMock(side_effect=_sim_steps)),
            patch.object(roku, "vizio_set_mute", AsyncMock(return_value=True)) as m_unmute,
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_full = await roku.vizio_set_volume_closed_loop(
                FakeHomeAssistant(), "192.168.1.20", "tok", 100, on_unmuted=unmute_cb
            )
        self.assertTrue(res_full["ok"])
        self.assertEqual(res_full["volume"], 100)
        self.assertTrue(res_full["unmuted"])
        m_unmute.assert_awaited_once()
        unmute_cb.assert_awaited_once()
        self.assertTrue(all(cnt <= 16 for _, cnt in sweep_calls))

        # 4c. vizio_set_mute & vizio_get_live_audio_state (standby volume + mute)
        sess_mute = FakeClientSession(
            responses=[
                FakeResponse(status=200),
                FakeResponse(status=200, json_data={"ITEMS": [{"CNAME": "volume", "VALUE": 55, "ENABLED": "FALSE"}]}),
                FakeResponse(status=200, json_data={"ITEMS": [{"CNAME": "mute", "VALUE": "Off"}]}),
            ]
        )
        hass_mute = FakeHomeAssistant(clientsession=sess_mute)
        self.assertTrue(await roku.vizio_set_mute(hass_mute, "192.168.1.89", "tok", muted=False))
        live_aud = await roku.vizio_get_live_audio_state(hass_mute, "192.168.1.89", "tok")
        self.assertEqual(live_aud["volume"], 55)
        self.assertFalse(live_aud["muted"])

        # 4d. Overshoot past max_volume=70 is strictly trimmed back down to <= 70
        cap_reads = [
            {"volume": 50, "hashval": 11, "enabled": "FALSE"},
            {"volume": 56, "hashval": 11, "enabled": "FALSE"},  # pass 1 (+6)
            {"volume": 74, "hashval": 11, "enabled": "FALSE"},  # pass 2 overshot to 74
            {"volume": 74, "hashval": 11, "enabled": "FALSE"},
            {"volume": 72, "hashval": 11, "enabled": "FALSE"},  # pass 3 trim #1 (-4 -> 72)
            {"volume": 72, "hashval": 11, "enabled": "FALSE"},
            {"volume": 70, "hashval": 11, "enabled": "FALSE"},  # pass 4 trim #2 (-2 -> 70!)
            {"volume": 70, "hashval": 11, "enabled": "FALSE"},
        ]
        with (
            patch.object(roku, "vizio_get_volume_info", AsyncMock(side_effect=cap_reads)),
            patch.object(roku, "vizio_send_volume_steps", AsyncMock(side_effect=lambda _h, _ho, _t, _d, c, **_kw: c)),
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_cap = await roku.vizio_set_volume_closed_loop(
                FakeHomeAssistant(), "192.168.1.20", "tok", 90, max_volume=70
            )
        self.assertTrue(res_cap["ok"])
        self.assertEqual(res_cap["target"], 70)
        self.assertLessEqual(res_cap["volume"], 70)

        # 4e. Stall guard stops cleanly if TV refuses to move (e.g., powered off mid-ramp)
        with (
            patch.object(roku, "vizio_get_volume_info", AsyncMock(return_value={"volume": 25, "hashval": 11, "enabled": "FALSE"})),
            patch.object(roku, "vizio_send_volume_steps", AsyncMock(return_value=6)),
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_stall = await roku.vizio_set_volume_closed_loop(FakeHomeAssistant(), "192.168.1.20", "tok", 80)
        self.assertTrue(res_stall["ok"])
        self.assertEqual(res_stall["volume"], 25)
        self.assertLessEqual(len(res_stall["passes"]), 2)

        # 5. Noop when already at target & error when unreadable
        with patch.object(roku, "vizio_get_volume_info", AsyncMock(return_value={"volume": 42, "hashval": None, "enabled": "FALSE"})):
            res_noop = await roku.vizio_set_volume_closed_loop(FakeHomeAssistant(), "192.168.1.20", "tok", 42)
        self.assertEqual(res_noop["method"], "noop")

        with (
            patch.object(roku, "vizio_get_volume_info", AsyncMock(return_value={"volume": None, "hashval": None, "enabled": None})),
            patch.object(roku.asyncio, "sleep", AsyncMock()),
        ):
            res_err = await roku.vizio_set_volume_closed_loop(FakeHomeAssistant(), "192.168.1.20", "tok", 42)
        self.assertFalse(res_err["ok"])

        # 6. vizio_get_power_and_input (parallel power_mode + current_input probe)
        sess_pi = FakeClientSession(
            responses=[
                FakeResponse(status=200, json_data={"ITEMS": [{"CNAME": "power_mode", "VALUE": 1}]}),
                FakeResponse(status=200, json_data={"ITEMS": [{"CNAME": "current_input", "VALUE": "HDMI-1"}]}),
            ]
        )
        pi = await roku.vizio_get_power_and_input(FakeHomeAssistant(clientsession=sess_pi), "192.168.1.89", "tok")
        self.assertTrue(pi["power_on"])
        self.assertEqual(pi["current_input"], "HDMI-1")

        pi_empty = await roku.vizio_get_power_and_input(FakeHomeAssistant(), "", "tok")
        self.assertIsNone(pi_empty["power_on"])
        self.assertIsNone(pi_empty["current_input"])


if __name__ == "__main__":
    unittest.main()
