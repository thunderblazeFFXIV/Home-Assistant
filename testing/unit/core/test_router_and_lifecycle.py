"""Unit tests for home_hub.config_flow and home_hub.__init__ routing & lifecycle."""

from __future__ import annotations

import asyncio
import json
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from aiohttp import web

import home_hub
from home_hub.config_flow import HomeHubConfigFlow
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


class TestConfigFlow(unittest.IsolatedAsyncioTestCase):
    """Verifies single-instance config flow creation and duplicate-entry abort."""

    async def test_user_step_creates_entry_and_aborts_if_configured(self) -> None:
        flow = HomeHubConfigFlow()
        res = await flow.async_step_user()
        self.assertEqual(res["type"], "create_entry")
        self.assertEqual(res["title"], "Home Hub")

        flow._configured_ids.add("home_hub")
        with self.assertRaises(RuntimeError):
            await flow.async_step_user()


class TestRouterAndLifecycle(unittest.IsolatedAsyncioTestCase):
    """Covers HTTP action routing, setup/unload lifecycle idempotency, and DAG hot-reloading."""

    async def test_handle_api_action_routes_known_music_and_unknown(self) -> None:
        hass = FakeHomeAssistant()

        # Unknown action returns 400 JSON
        resp_bad = await home_hub.handle_api_action(hass, FakeRequest({"action": "no_such_action"}))
        self.assertEqual(resp_bad.status, 400)
        self.assertIn("Unknown action", resp_bad.json()["error"])

        # Mapped domain action delegates to route handler
        mock_weather = AsyncMock(return_value=web.json_response({"ok": True, "route": "weather"}))
        with patch.dict(home_hub._ACTION_ROUTES, {"weather_hub": mock_weather}):
            resp_ok = await home_hub.handle_api_action(hass, FakeRequest({"action": "weather_hub"}))
        self.assertEqual(resp_ok.status, 200)
        self.assertEqual(resp_ok.json()["route"], "weather")

        # Music action delegates to music.handle_music_action
        sample_music_action = next(iter(home_hub.music.MUSIC_ACTIONS))
        with patch.object(
            home_hub.music,
            "handle_music_action",
            AsyncMock(return_value=web.json_response({"ok": True, "route": "music"})),
        ) as m_music:
            resp_m = await home_hub.handle_api_action(hass, FakeRequest({"action": sample_music_action}))
        self.assertEqual(resp_m.json()["route"], "music")
        m_music.assert_awaited_once()

    async def test_status_view_get_and_post_dispatch(self) -> None:
        hass = FakeHomeAssistant()
        view = home_hub.HomeHubStatusView(hass)

        # POST without action -> 400
        with patch.object(home_hub.shopping, "_ensure_shopping_engine"), patch.object(
            home_hub.security, "_ensure_security_engine"
        ):
            r_no_act = await view.post(FakeRequest({}))
            self.assertEqual(r_no_act.status, 400)

            # POST with action dispatches via handle_api_action
            with patch.object(
                home_hub,
                "handle_api_action",
                AsyncMock(return_value=web.json_response({"ok": True, "posted": True})),
            ):
                r_post = await view.post(FakeRequest({"action": "shopping_hub"}))
                self.assertEqual(r_post.json()["posted"], True)

        # GET without action -> inactive session JSON
        with (
            patch.object(home_hub.remote, "_ensure_watch_remote_engine"),
            patch.object(home_hub.network, "_ensure_network_watchdog"),
            patch.object(home_hub.school, "_ensure_myride_signalr"),
            patch.object(home_hub.school, "_ensure_school_bus_announcer"),
            patch.object(home_hub.network, "_ensure_guest_wifi_watchdog"),
            patch.object(home_hub.appliances, "_ensure_moen_watchdog"),
            patch.object(home_hub.shopping, "_ensure_shopping_engine"),
            patch.object(home_hub.security, "_ensure_security_engine"),
        ):
            r_inactive = await view.get(FakeRequest({}))
            self.assertEqual(r_inactive.json()["active"], False)

            # Active RokuHeadphonesSession branch
            fake_session = types.SimpleNamespace(
                closed=False,
                roku_ip="192.168.1.60",
                local_ip="192.168.1.52",
                rtp_packets_received=120,
                rtcp_packets_received=4,
                got_xdly=types.SimpleNamespace(is_set=lambda: True),
                got_ncli=types.SimpleNamespace(is_set=lambda: False),
                started_at=100.0,
            )
            hass.data[home_hub.DOMAIN] = {"active_session": fake_session}
            r_active = await view.get(FakeRequest({}))
            payload = r_active.json()
            self.assertTrue(payload["active"])
            self.assertEqual(payload["roku_ip"], "192.168.1.60")
            self.assertEqual(payload["rtp_packets"], 120)

    async def test_setup_setup_entry_and_unload_entry(self) -> None:
        """Verify setup registers HTTP views idempotently and unload stops active audio sessions and background tasks."""
        hass = FakeHomeAssistant()
        with (
            patch.object(home_hub, "_ensure_global_theme_extra_module") as m_theme,
            patch.object(home_hub, "_purge_removed_dashboards", AsyncMock()) as m_purge,
            patch.object(home_hub.remote, "_ensure_watch_remote_engine"),
            patch.object(home_hub.network, "_ensure_network_watchdog"),
            patch.object(home_hub.school, "_ensure_myride_signalr"),
            patch.object(home_hub.school, "_ensure_school_bus_announcer"),
            patch.object(home_hub.network, "_ensure_guest_wifi_watchdog"),
            patch.object(home_hub.appliances, "_ensure_moen_watchdog"),
            patch.object(home_hub.shopping, "_ensure_shopping_engine"),
            patch.object(home_hub.security, "_ensure_security_engine"),
        ):
            ok = await home_hub.async_setup(hass, {})
            self.assertTrue(ok)
            self.assertEqual(len(hass.http.views), 2)
            m_theme.assert_called_once()
            m_purge.assert_awaited_once()

            # async_setup_entry is idempotent once views are registered
            ok_entry = await home_hub.async_setup_entry(hass, MagicMock())
            self.assertTrue(ok_entry)
            self.assertEqual(len(hass.http.views), 2)

        # async_unload_entry stops active session and cancels running tasks
        stop_mock = AsyncMock()
        active_sess = types.SimpleNamespace(closed=False, stop=stop_mock)
        running_task = asyncio.create_task(asyncio.sleep(30))
        wake_task = asyncio.create_task(asyncio.sleep(30))
        hass.data[home_hub.DOMAIN]["active_session"] = active_sess
        hass.data[home_hub.DOMAIN]["network_watchdog_task"] = running_task
        hass.data[home_hub.DOMAIN]["webos_wake_tasks"] = {"basement": wake_task}

        unloaded = await home_hub.async_unload_entry(hass, MagicMock())
        self.assertTrue(unloaded)
        stop_mock.assert_awaited_once()
        await asyncio.sleep(0)
        self.assertTrue(running_task.cancelled())
        self.assertTrue(wake_task.cancelled())

    async def test_reload_all_modules_invokes_importlib_in_order(self) -> None:
        """Ensure ?reload=1 reloads foundation modules before dependents and reloads root home_hub last."""
        hass = FakeHomeAssistant()
        reloaded: list[str] = []

        def fake_reload(mod: object) -> object:
            reloaded.append(getattr(mod, "__name__", ""))
            return mod

        with (
            patch("home_hub.importlib.reload", side_effect=fake_reload),
            patch.object(home_hub.dashboards, "_ensure_global_theme_extra_module") as m_extra,
        ):
            mod = home_hub._reload_all_modules(hass)
        self.assertIs(mod, sys.modules["home_hub"])
        self.assertEqual(reloaded[-1], "home_hub")
        self.assertIn("home_hub.env_config", reloaded)
        self.assertLess(reloaded.index("home_hub.env_config"), reloaded.index("home_hub.shared"))
        m_extra.assert_called_once()


if __name__ == "__main__":
    unittest.main()
