"""Unit tests for the multi-room TV/Roku/soundbar remote orchestrator in home_hub.remote.

Covers Watch/mobile remote command execution across Roku, Vizio SmartCast, and
LG webOS rooms, HA event-bus listeners and active-room option sync, closed-loop
Vizio and Android TV Wi-Fi soundbar volume control (with safety cap and task
cancellation semantics), WoL/app-launch/icon-cache/typing HTTP endpoints,
Private Listening WebSocket lifecycle, and the soundbar Roku wake guard.
"""

from __future__ import annotations

import asyncio
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiohttp

from home_hub import remote
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest, FakeState


# --- Synthetic Room Topology Fixture ---


_TEST_REMOTE_ROOMS = {
    "master_bedroom": {
        "id": "master_bedroom",
        "name": "Master Bedroom",
        "short": "Master Bed",
        "tv_entity": "media_player.master_bedroom_tv",
        "tv_remote": "remote.master_bedroom_tv",
        "roku_entity": "media_player.master_bedroom_roku",
        "roku_remote": "remote.master_bedroom_roku",
        "roku_ip": "192.168.1.60",
        "roku_port": "HDMI-3",
    },
    "family_room": {
        "id": "family_room",
        "name": "Family Room",
        "short": "Family Room",
        "tv_entity": "media_player.family_room_tv",
        "tv_remote": "remote.family_room_tv",
        "roku_entity": "media_player.family_room_roku",
        "roku_remote": "remote.family_room_roku",
        "roku_ip": "192.168.1.61",
        "roku_port": "HDMI-1",
        "soundbar_entity": "media_player.family_room_stream_soundbar",
        "soundbar_remote": "remote.family_room_stream_soundbar",
        "soundbar_passthrough_app": "com.droidlogic.android.tv",
    },
    "playroom": {
        "id": "playroom",
        "name": "Playroom",
        "short": "Playroom",
        "tv_entity": "media_player.playroom_tv",
        "tv_remote": "remote.playroom_tv",
        "roku_entity": "media_player.playroom_roku",
        "roku_remote": "remote.playroom_roku",
        "roku_ip": "192.168.1.62",
        "roku_port": "HDMI-1",
    },
    "guest_room": {
        "id": "guest_room",
        "name": "Guest Bedroom",
        "short": "Guest Bed",
        "tv_entity": "media_player.guest_room_tv",
        "tv_remote": "remote.guest_room_tv",
        "roku_entity": "media_player.guest_room_roku",
        "roku_remote": "remote.guest_room_roku",
        "roku_ip": "192.168.1.63",
        "roku_port": "HDMI-3",
    },
    "basement": {
        "id": "basement",
        "name": "Basement",
        "short": "Basement",
        "platform": "webos",
        "tv_entity": "media_player.basement_tv",
        "tv_remote": "",
        "roku_entity": "",
        "roku_remote": "",
        "roku_ip": "",
        "roku_port": "HDMI 1",
        "wol_macs": "02:aa:bb:cc:dd:01",
    },
}


class TestRemoteDomain(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        """Patch WATCH_REMOTE_ROOMS with isolated synthetic room definitions."""
        self._rooms_patch = patch.dict(remote.WATCH_REMOTE_ROOMS, _TEST_REMOTE_ROOMS, clear=True)
        self._rooms_patch.start()
        self.addCleanup(self._rooms_patch.stop)

    # --- Watch Engine & HTTP / WebSocket Handlers ---

    async def test_watch_remote_commands_across_roku_vizio_and_webos_rooms(self) -> None:
        hass = FakeHomeAssistant(
            states=[
                FakeState("input_select.active_roku", "master_bedroom", {"options": ["master_bedroom", "family_room"]}),
                FakeState("media_player.master_bedroom_tv", "on", {"volume_level": 0.35, "is_volume_muted": False, "source": "HDMI-3"}),
                FakeState("media_player.master_bedroom_roku", "playing", {"app_name": "Plex"}),
                FakeState("media_player.basement_tv", "off", {"source": "YouTube"}),
            ],
            services={"notify": {"mobile_app_parent_a": object()}},
        )

        # Sensor update & set_room / cycle_room
        s = remote._update_watch_remote_sensor(hass, last_cmd="init")
        self.assertIn("Plex", s["state"])
        self.assertIn("35%", s["state"])

        with (
            patch.object(remote, "roku_http_keypress", AsyncMock()) as m_kp,
            patch.object(remote, "roku_launch_app", AsyncMock(return_value={"status": "200"})) as m_launch,
            patch.object(remote, "async_send_wol_packets", AsyncMock(return_value=["02:aa:bb:cc:dd:01"])),
            patch.object(remote, "_schedule_webos_wake_and_sync"),
            patch.object(remote, "_launch_webos_app_on_entity", AsyncMock(return_value=True)),
        ):
            r_set = await remote._execute_watch_remote_command(hass, "watch_room_family_room")
            self.assertEqual(r_set["room"], "family_room")
            hass.states.set("input_select.active_roku", "family_room", {"options": ["master_bedroom", "family_room"]})

            r_cyc = await remote._execute_watch_remote_command(hass, "cycle_room")
            self.assertEqual(r_cyc["room"], "playroom")

            # Roku power off, vol_up, vol_down, mute, ok, home, launch app
            r_pwr = await remote._execute_watch_remote_command(hass, "power", room_override="master_bedroom")
            self.assertTrue(r_pwr["tv_was_on"])
            await remote._execute_watch_remote_command(hass, "vol_up", room_override="master_bedroom")
            await remote._execute_watch_remote_command(hass, "vol_down", room_override="master_bedroom")
            await remote._execute_watch_remote_command(hass, "mute", room_override="master_bedroom")
            await remote._execute_watch_remote_command(hass, "ok", room_override="master_bedroom")
            await remote._execute_watch_remote_command(hass, "app_netflix", room_override="master_bedroom")
            m_kp.assert_awaited()
            m_launch.assert_awaited()

            # Vizio SmartCast nav routing branch
            hass.states.set("media_player.master_bedroom_tv", "on", {"source": "SMARTCAST"})
            await remote._execute_watch_remote_command(hass, "up", room_override="master_bedroom")
            await remote._execute_watch_remote_command(hass, "home", room_override="master_bedroom")

            # Basement LG webOS power on (WoL), launch app while off, play_pause & button while on
            await remote._execute_watch_remote_command(hass, "power", room_override="basement")
            await remote._execute_watch_remote_command(hass, "app_youtube", room_override="basement")
            hass.states.set("media_player.basement_tv", "on", {"source": "YouTube"})
            await remote._execute_watch_remote_command(hass, "play_pause", room_override="basement")
            await remote._execute_watch_remote_command(hass, "ok", room_override="basement")

            # Push wrist remote notification
            pushed = await remote._execute_watch_remote_command(hass, "push_watch_remote")
            self.assertTrue(pushed["ok"])

        for t in hass.created_tasks:
            t.cancel()
        await asyncio.sleep(0)

    async def test_engine_listeners_and_http_handlers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cfg_yaml = Path(td) / "configuration.yaml"
            cfg_yaml.write_text("input_select:\n  active_roku:\n    options:\n      - master_bedroom\n", encoding="utf-8")
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[FakeState("input_select.active_roku", "master_bedroom", {"options": ["master_bedroom"]})],
            )
            remote._ensure_watch_remote_engine(hass)
            self.assertIn("remote_command", hass.services.async_services()["home_hub"])

            # Fire bus events to exercise listeners
            with patch.object(remote, "_execute_watch_remote_command", AsyncMock()) as m_exec:
                hass.bus.async_fire("ios.action_fired", {"actionName": "watch_remote_ok"})
                hass.bus.async_fire("mobile_app_notification_action", {"action": "WATCH_ACT_MUTE"})
                hass.bus.async_fire("call_service", {"domain": "scene", "service": "turn_on", "service_data": {"entity_id": "scene.remote_nav_ok"}})
                hass.bus.async_fire("state_changed", {"entity_id": "input_select.active_roku"})
                await asyncio.sleep(0)
                self.assertEqual(m_exec.await_count, 3)

            # _ensure_active_roku_options appends basement to live entity & configuration.yaml
            await remote._ensure_active_roku_options(hass)
            self.assertIn("- basement", cfg_yaml.read_text(encoding="utf-8"))

            # handle_watch_remote status, set_volume (Vizio closed-loop + webOS + 400), audio_status
            with (
                patch.object(remote, "_ensure_all_dashboards", AsyncMock()),
                patch.object(remote, "_ensure_asuswrt_temp_sensors", AsyncMock(return_value={"enabled": []})),
            ):
                r_st = await remote.handle_watch_remote(hass, FakeRequest({"cmd": "status"}))
                self.assertTrue(r_st.json()["ok"])

            self.assertEqual((await remote.handle_watch_remote(hass, FakeRequest({"cmd": "set_volume", "room": "playroom"}))).status, 400)
            with (
                patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.93:7345", "tok")),
                patch.object(
                    remote,
                    "vizio_set_volume_closed_loop",
                    AsyncMock(return_value={"ok": True, "volume": 42, "target": 42, "method": "closed_loop", "steps_sent": 10}),
                ),
            ):
                r_vol = await remote.handle_watch_remote(
                    hass, FakeRequest({"cmd": "set_volume", "room": "playroom", "volume": "42"})
                )
                self.assertTrue(r_vol.json()["ok"])
                self.assertEqual(r_vol.json()["volume"], 42)

            r_cvol = await remote.handle_watch_remote(
                hass, FakeRequest({"cmd": "cancel_volume", "room": "playroom"})
            )
            self.assertTrue(r_cvol.json()["cancelled"])

            with (
                patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.89:7345", "tok")),
                patch.object(
                    remote,
                    "vizio_get_live_audio_state",
                    AsyncMock(return_value={"volume": 55, "muted": False, "enabled": "FALSE"}),
                ),
            ):
                r_live = await remote.handle_watch_remote(
                    hass, FakeRequest({"cmd": "live_volume", "room": "family_room"})
                )
                self.assertTrue(r_live.json()["ok"])
                self.assertEqual(r_live.json()["rooms"]["family_room"]["volume"], 55)

            # Direct Wi-Fi Android TV Remote soundbar volume control (Family Room Stream Soundbar)
            hass.states.set(
                "media_player.family_room_stream_soundbar",
                "on",
                {"volume_level": 0.25, "is_volume_muted": False, "supported_features": 1032},
            )
            hass.states.set("remote.family_room_stream_soundbar", "on", {})
            sb_vol = [25]

            orig_call = hass.services.async_call

            async def _fake_sb_call(domain, service, data, **kw):
                if domain == "remote" and service == "send_command" and data.get("entity_id") == "remote.family_room_stream_soundbar":
                    reps = int(data.get("num_repeats") or 1)
                    delta = reps if data.get("command") == "VOLUME_UP" else -reps
                    sb_vol[0] = max(0, min(100, sb_vol[0] + delta))
                    hass.states.set(
                        "media_player.family_room_stream_soundbar",
                        "on",
                        {"volume_level": sb_vol[0] / 100.0, "is_volume_muted": False, "supported_features": 1032},
                    )
                    return None
                return await orig_call(domain, service, data, **kw)

            with (
                patch.object(hass.services, "async_call", side_effect=_fake_sb_call),
                patch.object(remote.asyncio, "sleep", AsyncMock()),
            ):
                # Requesting 95 is capped to MAX_REMOTE_VOLUME_PCT (70)
                r_sb = await remote.handle_watch_remote(
                    hass, FakeRequest({"cmd": "set_volume", "room": "family_room", "volume": "95"})
                )
            self.assertTrue(r_sb.json()["ok"])
            self.assertEqual(r_sb.json()["method"], "androidtv_wifi")
            self.assertEqual(r_sb.json()["volume"], 70)
            self.assertEqual(r_sb.json()["target"], 70)

            # vol_up is blocked once at the 70% cap
            r_cap = await remote._execute_watch_remote_command(hass, "vol_up", room_override="family_room")
            self.assertTrue(r_cap["capped"])
            self.assertEqual(r_cap["max_volume"], 70)

            r_wvol = await remote.handle_watch_remote(
                hass, FakeRequest({"cmd": "set_volume", "room": "basement", "volume": "30"})
            )
            self.assertEqual(r_wvol.json()["method"], "webos")

            with (
                patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.93:7345", "tok")),
                patch.object(remote, "vizio_get_audio_settings", AsyncMock(return_value={"host": "192.168.1.93:7345", "items": []})),
                patch.object(remote, "vizio_get_volume_info", AsyncMock(return_value={"volume": 44, "enabled": "FALSE"})),
            ):
                r_aud = await remote.handle_watch_remote(hass, FakeRequest({"cmd": "audio_status"}))
                self.assertTrue(r_aud.json()["ok"])
                self.assertIn("playroom", r_aud.json()["rooms"])

            # handle_wol, handle_apps, handle_icon (fetch + cache), handle_launch, handle_remote_type
            self.assertEqual((await remote.handle_wol(hass, FakeRequest({}))).status, 400)
            with (
                patch.object(remote, "async_send_wol_packets", AsyncMock(return_value=["02:aa:bb:cc:dd:01"])),
                patch.object(remote, "_schedule_webos_wake_and_sync"),
            ):
                r_wol = await remote.handle_wol(hass, FakeRequest({"mac": "02:aa:bb:cc:dd:01"}))
                self.assertTrue(r_wol.json()["ok"])

            self.assertEqual((await remote.handle_apps(hass, FakeRequest({}))).status, 400)
            with patch.object(remote, "roku_query_apps", AsyncMock(return_value=[{"id": "12", "name": "Netflix"}])):
                r_apps = await remote.handle_apps(hass, FakeRequest({"ip": "192.168.1.60"}))
                self.assertEqual(r_apps.json()["apps"][0]["id"], "12")

            self.assertEqual((await remote.handle_icon(hass, FakeRequest({}))).status, 400)
            png_bytes = b"\x89PNG" + b"0" * 150
            with patch.object(remote, "roku_query_icon", AsyncMock(return_value=(png_bytes, "image/png"))):
                r_ic1 = await remote.handle_icon(hass, FakeRequest({"ip": "192.168.1.60", "id": "12"}))
                self.assertEqual(r_ic1.status, 200)
                # Second call serves from disk cache
                r_ic2 = await remote.handle_icon(hass, FakeRequest({"ip": "192.168.1.60", "id": "12"}))
                self.assertEqual(r_ic2.body, png_bytes)

            self.assertEqual((await remote.handle_launch(hass, FakeRequest({}))).status, 400)
            with patch.object(remote, "roku_launch_app", AsyncMock(return_value={"status": "200"})):
                r_l = await remote.handle_launch(hass, FakeRequest({"ip": "192.168.1.60", "id": "12"}))
                self.assertTrue(r_l.json()["ok"])

            # handle_remote_type across webos, vizio, and roku targets
            with (
                patch.object(remote, "webos_send_type_input", AsyncMock()),
                patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.70", "tok")),
                patch.object(remote, "vizio_send_key_command", AsyncMock(return_value=("192.168.1.70:7345", 2))),
                patch.object(remote, "roku_send_type_keys", AsyncMock(return_value=("ecp2", 2))),
            ):
                self.assertTrue((await remote.handle_remote_type(hass, FakeRequest({"target": "webos", "text": "hi"}))).json()["ok"])
                self.assertTrue((await remote.handle_remote_type(hass, FakeRequest({"target": "vizio", "room": "master_bedroom", "text": "hi"}))).json()["ok"])
                self.assertTrue((await remote.handle_remote_type(hass, FakeRequest({"target": "roku", "room": "master_bedroom", "text": "hi"}))).json()["ok"])

    async def test_ws_view_missing_ip_and_session_lifecycle(self) -> None:
        hass = FakeHomeAssistant()
        view = remote.HomeHubWsView(hass)
        self.assertEqual((await view.get(FakeRequest({}))).status, 400)

        fake_sess = types.SimpleNamespace(closed=False, start=AsyncMock(), stop=AsyncMock())
        hass.data[remote.DOMAIN] = {"session_cls": lambda _h, _ip, _ws: fake_sess}
        fake_ws = aiohttp.web.WebSocketResponse()
        fake_ws._incoming = [types.SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data="stop")]
        with patch.object(remote.web, "WebSocketResponse", return_value=fake_ws):
            await view.get(FakeRequest({"ip": "192.168.1.60"}))
        fake_sess.start.assert_awaited_once()
        fake_sess.stop.assert_awaited_once()

    # --- Volume Task Cancellation & Soundbar Branches ---

    async def test_volume_task_cancellation_semantics_and_soundbar_branches(self) -> None:
        # 1. Superseded child task cancellation returns clean cancelled dict and cleans tasks_map
        tasks_map: dict[str, asyncio.Task] = {}
        started = asyncio.Event()

        async def _slow_ramp() -> dict[str, object]:
            started.set()
            await asyncio.sleep(60)
            return {"ok": True, "volume": 50}

        child = asyncio.create_task(_slow_ramp())
        awaiter = asyncio.create_task(remote._await_volume_task(tasks_map, "playroom", child, 50))
        await started.wait()
        self.assertIs(tasks_map.get("playroom"), child)
        child.cancel()
        res = await awaiter
        self.assertEqual(res, {"ok": True, "room": "playroom", "cancelled": True, "target": 50})
        self.assertNotIn("playroom", tasks_map)

        # 2. Caller task cancellation MUST propagate CancelledError (S7497) and cancel the child task
        started2 = asyncio.Event()

        async def _slow_ramp2() -> dict[str, object]:
            started2.set()
            await asyncio.sleep(60)
            return {"ok": True, "volume": 40}

        child2 = asyncio.create_task(_slow_ramp2())
        awaiter2 = asyncio.create_task(remote._await_volume_task(tasks_map, "family_room", child2, 40))
        await started2.wait()
        awaiter2.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await awaiter2
        await asyncio.sleep(0)
        self.assertTrue(child2.cancelled() or child2.done())
        self.assertNotIn("family_room", tasks_map)

        # 3. _get_active_watch_room_id fallbacks + _set_room_volume_accurate unknown & ha_fallback
        hass = FakeHomeAssistant(
            states=[
                FakeState("media_player.playroom_tv", "on", {"volume_level": 0.20}),
            ]
        )
        self.assertEqual(remote._get_active_watch_room_id(hass), "playroom")
        hass.data.setdefault(remote.DOMAIN, {})["watch_active_room"] = "family_room"
        self.assertEqual(remote._get_active_watch_room_id(hass), "family_room")

        unk = await remote._set_room_volume_accurate(hass, "nonexistent", 25)
        self.assertFalse(unk["ok"])

        with patch.object(remote, "vizio_lookup_connection", return_value=("", "")):
            fb = await remote._set_room_volume_accurate(hass, "playroom", 25)
        self.assertEqual(fb["method"], "ha_fallback")
        self.assertEqual(fb["volume"], 25)

        # 4. _set_androidtv_soundbar_volume noop, muted unmute, native VOLUME_SET, and media_player stepping
        hass.states.set(
            "media_player.family_room_stream_soundbar",
            "on",
            {"volume_level": 0.30, "is_volume_muted": True, "supported_features": 4},
        )
        with patch.object(remote.asyncio, "sleep", AsyncMock()):
            noop = await remote._set_androidtv_soundbar_volume(hass, "media_player.family_room_stream_soundbar", "", 30)
            self.assertEqual(noop["method"], "androidtv_noop")

            native = await remote._set_androidtv_soundbar_volume(hass, "media_player.family_room_stream_soundbar", "", 45)
            self.assertEqual(native["method"], "androidtv_set")

            # Missing entity -> unavailable
            unavail = await remote._set_androidtv_soundbar_volume(hass, "media_player.missing_sb", "", 20)
            self.assertFalse(unavail["ok"])

            # Fallback media_player volume_up/volume_down when no sb_remote is online
            hass.states.set(
                "media_player.family_room_stream_soundbar",
                "on",
                {"volume_level": 0.20, "is_volume_muted": False, "supported_features": 0},
            )
            cur_v = [20]
            orig_call = hass.services.async_call

            async def _step_call(domain, service, data, **kw):
                if domain == "media_player" and service in ("volume_up", "volume_down"):
                    cur_v[0] += 1 if service == "volume_up" else -1
                    hass.states.set(
                        "media_player.family_room_stream_soundbar",
                        "on",
                        {"volume_level": cur_v[0] / 100.0, "is_volume_muted": False, "supported_features": 0},
                    )
                    return None
                return await orig_call(domain, service, data, **kw)

            with patch.object(hass.services, "async_call", side_effect=_step_call):
                stepped = await remote._set_androidtv_soundbar_volume(
                    hass, "media_player.family_room_stream_soundbar", "", 22
                )
            self.assertTrue(stepped["ok"])
            self.assertEqual(stepped["volume"], 22)

    # --- Soundbar Roku Wake Guard & Bus Triggers ---

    async def test_soundbar_roku_wake_guard_and_bus_listeners(self) -> None:
        # 1. Soundbar lands in launcher menu -> Attempt 1 Roku Home -> Attempt 2 androidtv_remote escalation -> settles
        hass = FakeHomeAssistant(
            states=[
                FakeState("media_player.family_room_tv", "on", {"source": "HDMI-1"}),
                FakeState(
                    "media_player.family_room_stream_soundbar",
                    "on",
                    {"app_id": "com.google.android.tvlauncher", "volume_level": 0.3},
                ),
                FakeState(
                    "remote.family_room_stream_soundbar",
                    "on",
                    {"current_activity": "com.google.android.tvlauncher"},
                ),
            ]
        )
        clock = [100.0]

        async def _fast_sleep(sec: float) -> None:
            clock[0] += max(0.1, float(sec))

        orig_call = hass.services.async_call
        roku_presses: list[str] = []

        async def _fake_roku_kp(_h, _ip, key, **_kw):
            roku_presses.append(key)

        async def _fake_svc_call(domain, service, data, **kw):
            if domain == "remote" and service == "turn_on" and data.get("activity") == "com.droidlogic.android.tv":
                hass.states.set(
                    "media_player.family_room_stream_soundbar",
                    "on",
                    {"app_id": "com.droidlogic.android.tv", "volume_level": 0.3},
                )
                hass.states.set(
                    "remote.family_room_stream_soundbar",
                    "on",
                    {"current_activity": "com.droidlogic.android.tv"},
                )
            return await orig_call(domain, service, data, **kw)

        with (
            patch.object(remote.time, "monotonic", side_effect=lambda: clock[0]),
            patch.object(remote.asyncio, "sleep", side_effect=_fast_sleep),
            patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.89:7345", "tok")),
            patch.object(
                remote,
                "vizio_get_power_and_input",
                AsyncMock(return_value={"power_on": True, "current_input": "HDMI-1"}),
            ),
            patch.object(remote, "roku_http_keypress", side_effect=_fake_roku_kp),
            patch.object(hass.services, "async_call", side_effect=_fake_svc_call),
        ):
            self.assertTrue(remote._schedule_soundbar_roku_guard(hass, "family_room", trigger="service_turn_on"))
            task = hass.data[remote.DOMAIN]["soundbar_roku_guard_tasks"]["family_room"]
            await task

        diag = hass.data[remote.DOMAIN]["last_roku_guard_results"]["family_room"]
        self.assertTrue(diag["settled"])
        self.assertEqual(diag["interventions"], 2)
        self.assertIn("roku_home", diag["actions_taken"])
        self.assertIn("sb_activity", diag["actions_taken"])
        self.assertIn("sb_hdmi1_key", diag["actions_taken"])
        self.assertGreaterEqual(len(roku_presses), 2)

        # 2. Aborts immediately when TV is on HDMI-2 (Steam Deck)
        hass2 = FakeHomeAssistant(
            states=[
                FakeState("media_player.family_room_tv", "on", {"source": "HDMI-2"}),
                FakeState("media_player.family_room_stream_soundbar", "on", {"app_id": "com.google.android.tvlauncher"}),
            ]
        )
        with (
            patch.object(remote.asyncio, "sleep", AsyncMock()),
            patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.89:7345", "tok")),
            patch.object(
                remote,
                "vizio_get_power_and_input",
                AsyncMock(return_value={"power_on": True, "current_input": "HDMI-2"}),
            ),
            patch.object(remote, "roku_http_keypress", AsyncMock()) as m_kp2,
        ):
            remote._schedule_soundbar_roku_guard(hass2, "family_room", trigger="service_turn_on")
            await hass2.data[remote.DOMAIN]["soundbar_roku_guard_tasks"]["family_room"]
            m_kp2.assert_not_awaited()
        self.assertEqual(hass2.data[remote.DOMAIN]["last_roku_guard_results"]["family_room"]["aborted"], "non_roku_input")

        # 3. Aborts immediately when soundbar wakes alone while TV is OFF
        hass3 = FakeHomeAssistant(
            states=[
                FakeState("media_player.family_room_tv", "off", {}),
                FakeState("media_player.family_room_stream_soundbar", "on", {"app_id": "com.google.android.tvlauncher"}),
            ]
        )
        with (
            patch.object(remote.asyncio, "sleep", AsyncMock()),
            patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.89:7345", "tok")),
            patch.object(
                remote,
                "vizio_get_power_and_input",
                AsyncMock(return_value={"power_on": False, "current_input": "HDMI-1"}),
            ),
            patch.object(remote, "roku_http_keypress", AsyncMock()) as m_kp3,
        ):
            remote._schedule_soundbar_roku_guard(hass3, "family_room", trigger="soundbar_state_on", verify_vizio_power=True)
            await hass3.data[remote.DOMAIN]["soundbar_roku_guard_tasks"]["family_room"]
            m_kp3.assert_not_awaited()
        self.assertEqual(hass3.data[remote.DOMAIN]["last_roku_guard_results"]["family_room"]["aborted"], "tv_off")

        # 4. Soundbar wakes cleanly on passthrough -> 0 interventions & settled
        hass4 = FakeHomeAssistant(
            states=[
                FakeState("media_player.family_room_tv", "on", {"source": "HDMI-1"}),
                FakeState("media_player.family_room_stream_soundbar", "on", {"app_id": "com.droidlogic.android.tv"}),
            ]
        )
        clock4 = [500.0]

        async def _fast_sleep4(sec: float) -> None:
            clock4[0] += max(0.1, float(sec))

        with (
            patch.object(remote.time, "monotonic", side_effect=lambda: clock4[0]),
            patch.object(remote.asyncio, "sleep", side_effect=_fast_sleep4),
            patch.object(remote, "vizio_lookup_connection", return_value=("192.168.1.89:7345", "tok")),
            patch.object(
                remote,
                "vizio_get_power_and_input",
                AsyncMock(return_value={"power_on": True, "current_input": "HDMI-1"}),
            ),
            patch.object(remote, "roku_http_keypress", AsyncMock()) as m_kp4,
        ):
            remote._schedule_soundbar_roku_guard(hass4, "family_room", trigger="tv_state_on")
            await hass4.data[remote.DOMAIN]["soundbar_roku_guard_tasks"]["family_room"]
            m_kp4.assert_not_awaited()
        d4 = hass4.data[remote.DOMAIN]["last_roku_guard_results"]["family_room"]
        self.assertTrue(d4["settled"])
        self.assertEqual(d4["interventions"], 0)

        # 5. Bus listeners & HTTP ensure_roku command wire up cleanly
        hass5 = FakeHomeAssistant(
            states=[
                FakeState("media_player.family_room_tv", "off", {}),
                FakeState("media_player.family_room_stream_soundbar", "on", {"app_id": "com.google.android.tvlauncher"}),
            ]
        )
        remote._ensure_watch_remote_engine(hass5)
        with (
            patch.object(remote, "_schedule_soundbar_roku_guard", return_value=True) as m_sched,
            patch.object(remote, "_cancel_soundbar_roku_guard", return_value=True) as m_canc,
        ):
            hass5.bus.async_fire("call_service", {"domain": "media_player", "service": "turn_on", "service_data": {"entity_id": "media_player.family_room_tv"}})
            hass5.bus.async_fire("call_service", {"domain": "media_player", "service": "turn_off", "service_data": {"entity_id": "media_player.family_room_tv"}})
            hass5.bus.async_fire("call_service", {"domain": "remote", "service": "send_command", "service_data": {"entity_id": "remote.family_room_roku", "command": "home"}})
            hass5.bus.async_fire(
                "state_changed",
                {
                    "entity_id": "media_player.family_room_stream_soundbar",
                    "old_state": FakeState("media_player.family_room_stream_soundbar", "off"),
                    "new_state": FakeState("media_player.family_room_stream_soundbar", "on"),
                },
            )
            r_ens = await remote.handle_watch_remote(hass5, FakeRequest({"cmd": "ensure_roku", "room": "family_room"}))
            self.assertTrue(r_ens.json()["scheduled"])
            self.assertGreaterEqual(m_sched.call_count, 4)
            m_canc.assert_called_once_with(hass5, "family_room")

            # watch_remote power ON & home on family_room invoke the soundbar wake guard
            await remote._execute_watch_remote_command(hass5, "power", room_override="family_room")
            hass5.states.set("media_player.family_room_tv", "on", {"source": "HDMI-1"})
            with patch.object(remote, "roku_http_keypress", AsyncMock()):
                await remote._execute_watch_remote_command(hass5, "home", room_override="family_room")

        # 6. Active guard cancellation & dedup when already running
        started_ev = asyncio.Event()
        real_sleep = asyncio.sleep

        async def _blocking_sleep(_sec: float) -> None:
            started_ev.set()
            await real_sleep(60)

        with patch.object(remote.asyncio, "sleep", side_effect=_blocking_sleep):
            self.assertTrue(remote._schedule_soundbar_roku_guard(hass5, "family_room", trigger="service_turn_on", force=True))
            # Non-forced duplicate while running is ignored
            self.assertFalse(remote._schedule_soundbar_roku_guard(hass5, "family_room", trigger="tv_state_on", force=False))
            await started_ev.wait()
            self.assertTrue(remote._cancel_soundbar_roku_guard(hass5, "family_room"))
            await real_sleep(0)
            self.assertFalse(remote._cancel_soundbar_roku_guard(hass5, "family_room"))


if __name__ == "__main__":
    unittest.main()
