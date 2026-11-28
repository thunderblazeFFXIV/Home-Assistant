"""Unit tests for home_hub.connections.game_server."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from home_hub import env_config
from home_hub.connections import game_server
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestGameServerConnector(unittest.IsolatedAsyncioTestCase):
    """Covers LAN game-server-agent HTTP CRUD, SteamCMD lookups, input validation, and provisioning."""

    def setUp(self) -> None:
        self._env_patch = patch.multiple(
            env_config,
            GAME_SERVER_AGENT_URL="http://192.168.1.47:9147",
            GAME_SERVER_HOST="192.168.1.47",
        )
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def _make_hass(self, td: str, session: FakeClientSession, *, with_key: bool = True) -> FakeHomeAssistant:
        if with_key:
            (Path(td) / "secrets.yaml").write_text('game_server_api_key: "gs-secret-key"\n', encoding="utf-8")
        return FakeHomeAssistant(config_dir=td, clientsession=session)

    async def test_health_status_action_logs_job_and_crud(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            session = FakeClientSession(
                responses=[
                    FakeResponse(status=200, text_data=json.dumps({"status": "ok", "hostname": "ubuntuServer1", "games_count": 1, "active_jobs": 0})),
                    FakeResponse(status=200, text_data=json.dumps({"host": {"hostname": "ubuntuServer1"}, "games": [{"id": "dragonwilds", "name": "Dragonwilds", "service": "dragonwilds.service", "port": 7777}], "jobs": []})),
                    FakeResponse(status=202, text_data=json.dumps({"ok": True, "job": {"job_id": "gs-1", "game_id": "dragonwilds", "action": "restart", "status": "queued"}})),
                    FakeResponse(status=200, text_data=json.dumps({"ok": True, "service": "dragonwilds.service", "logs": "line1\nline2"})),
                    FakeResponse(status=200, text_data=json.dumps({"ok": True, "job": {"job_id": "gs-1", "status": "completed", "exit_code": 0}})),
                    FakeResponse(status=200, text_data=json.dumps({"ok": True, "game": {"id": "valheim", "name": "Valheim", "service": "valheim.service"}})),
                    FakeResponse(status=200, text_data=json.dumps({"ok": True, "deleted": "valheim"})),
                ]
            )
            hass = self._make_hass(td, session)

            health = await game_server.async_get_health(hass)
            self.assertTrue(health["online"])
            self.assertEqual(health["hostname"], "ubuntuServer1")

            ok_s, st, err_s = await game_server.async_get_status(hass)
            self.assertTrue(ok_s)
            self.assertEqual(err_s, "")
            assert st is not None
            self.assertEqual(st["games"][0]["connect_address"], "192.168.1.47:7777")

            ok_a, job, err_a = await game_server.async_trigger_action(hass, "dragonwilds", "restart")
            self.assertTrue(ok_a)
            self.assertEqual(err_a, "")
            assert job is not None
            self.assertEqual(job["job_id"], "gs-1")

            ok_l, logs, _ = await game_server.async_get_game_logs(hass, "dragonwilds", lines=50)
            self.assertTrue(ok_l)
            assert logs is not None
            self.assertIn("line1", logs["logs"])

            ok_j, job_detail, _ = await game_server.async_get_job(hass, "gs-1")
            self.assertTrue(ok_j)
            assert job_detail is not None
            self.assertEqual(job_detail["status"], "completed")

            ok_sv, saved, _ = await game_server.async_save_game(hass, {"id": "valheim", "name": "Valheim", "service": "valheim.service"})
            self.assertTrue(ok_sv)
            assert saved is not None
            self.assertEqual(saved["id"], "valheim")

            ok_d, err_d = await game_server.async_delete_game(hass, "valheim")
            self.assertTrue(ok_d)
            self.assertEqual(err_d, "")

    async def test_validation_missing_key_timeout_and_http_errors(self) -> None:
        """Verify path-traversal/action validation short-circuits pre-HTTP and missing-key/timeout/500 errors surface cleanly."""
        with tempfile.TemporaryDirectory() as td:
            hass_nokey = self._make_hass(td, FakeClientSession(), with_key=False)
            ok, _, err = await game_server.async_get_status(hass_nokey)
            self.assertFalse(ok)
            self.assertIn("game_server_api_key", err)

            # Input validation short-circuits before HTTP
            self.assertFalse((await game_server.async_trigger_action(hass_nokey, "../bad", "start"))[0])
            self.assertFalse((await game_server.async_trigger_action(hass_nokey, "dragonwilds", "badop"))[0])
            self.assertFalse((await game_server.async_get_game_logs(hass_nokey, "../bad"))[0])
            self.assertFalse((await game_server.async_get_job(hass_nokey, "../bad"))[0])
            self.assertFalse((await game_server.async_save_game(hass_nokey, {"id": "!!"}))[0])
            self.assertFalse((await game_server.async_delete_game(hass_nokey, "../bad"))[0])

            # Timeout, connection error, and 500 error
            hass_err = self._make_hass(
                td,
                FakeClientSession(
                    responses=[
                        asyncio.TimeoutError(),
                        RuntimeError("refused"),
                        FakeResponse(status=500, text_data='{"error":"boom"}'),
                    ]
                ),
            )
            h1 = await game_server.async_get_health(hass_err)
            self.assertFalse(h1["online"])
            self.assertIn("timed out", h1["error"])

            ok2, _, err2 = await game_server.async_get_status(hass_err)
            self.assertFalse(ok2)
            self.assertIn("unreachable", err2)

            ok3, _, err3 = await game_server.async_trigger_action(hass_err, "dragonwilds", "start")
            self.assertFalse(ok3)
            self.assertIn("boom", err3)

    async def test_fetch_steamcmd_info_success_and_errors(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ok_payload = {
                "status": "success",
                "data": {
                    "2394010": {
                        "common": {"name": "Palworld Dedicated Server", "oslist": "windows,linux", "freetodownload": "1", "type": "Tool"},
                        "config": {"launch": {"0": {"config": {"oslist": "linux"}, "executable": "PalServer.sh"}}},
                        "depots": {},
                    }
                },
            }
            session = FakeClientSession(
                responses=[
                    FakeResponse(status=200, text_data=json.dumps(ok_payload)),
                    FakeResponse(status=404, text_data=""),
                    asyncio.TimeoutError(),
                ]
            )
            hass = self._make_hass(td, session)
            self.assertFalse((await game_server.async_fetch_steamcmd_info(hass, "not-numeric"))[0])

            ok1, info1, err1 = await game_server.async_fetch_steamcmd_info(hass, "2394010", port_hint=8211)
            self.assertTrue(ok1)
            self.assertEqual(err1, "")
            assert info1 is not None
            self.assertEqual(info1["name"], "Palworld")
            self.assertEqual(info1["port"], 8211)

            self.assertFalse((await game_server.async_fetch_steamcmd_info(hass, "999999"))[0])
            ok3, _, err3 = await game_server.async_fetch_steamcmd_info(hass, "12345")
            self.assertFalse(ok3)
            self.assertIn("Timed out", err3)

    async def test_provision_game_success_404_upgrade_and_validation(self) -> None:
        """Ensure protected services are blocked pre-HTTP and HTTP 404 maps to an agent-upgrade hint."""
        with tempfile.TemporaryDirectory() as td:
            payload = {
                "game": {
                    "id": "valheim",
                    "name": "Valheim",
                    "service": "valheim.service",
                    "steam_app_id": "896660",
                    "port": 2456,
                },
                "method": "steamcmd_linux",
            }
            session = FakeClientSession(
                responses=[
                    FakeResponse(
                        status=202,
                        text_data=json.dumps({
                            "ok": True,
                            "job": {"job_id": "gs-prov-1", "game_id": "valheim", "action": "provision", "status": "queued"},
                        }),
                    ),
                    FakeResponse(status=404, text_data='{"error": "Not found"}'),
                    FakeResponse(status=500, text_data='{"error": "disk full"}'),
                ]
            )
            hass = self._make_hass(td, session)

            # Validation rejects protected service before HTTP
            bad_ok, _, bad_err = await game_server.async_provision_game(
                hass,
                {"game": {"id": "dragonwilds", "service": "dragonwilds.service", "steam_app_id": "4019830"}},
            )
            self.assertFalse(bad_ok)
            self.assertIn("Protected", bad_err)

            ok1, job1, err1 = await game_server.async_provision_game(hass, payload)
            self.assertTrue(ok1)
            self.assertEqual(err1, "")
            assert job1 is not None
            self.assertEqual(job1["job_id"], "gs-prov-1")

            # 404 yields friendly zero-downtime upgrade hint
            ok2, _, err2 = await game_server.async_provision_game(hass, payload)
            self.assertFalse(ok2)
            self.assertIn("install_game_server_agent.sh", err2)

            # 500 passes through error
            ok3, _, err3 = await game_server.async_provision_game(hass, payload)
            self.assertFalse(ok3)
            self.assertIn("disk full", err3)

    async def test_set_autostart_success_validation_and_errors(self) -> None:
        """Verify POST /games/<id>/autostart toggles systemd enablement and surfaces 404 upgrade hints."""
        with tempfile.TemporaryDirectory() as td:
            session = FakeClientSession(
                responses=[
                    FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "ok": True,
                            "game_id": "dragonwilds",
                            "service": "dragonwilds.service",
                            "enabled": False,
                            "unit_file_state": "disabled",
                        }),
                    ),
                    FakeResponse(status=404, text_data='{"error": "Not found"}'),
                    FakeResponse(status=500, text_data='{"error": "systemctl failed"}'),
                ]
            )
            hass = self._make_hass(td, session)

            # Invalid game_id short-circuits pre-HTTP
            bad_ok, _, bad_err = await game_server.async_set_autostart(hass, "../bad", False)
            self.assertFalse(bad_ok)
            self.assertIn("Invalid game_id", bad_err)

            ok1, res1, err1 = await game_server.async_set_autostart(hass, "dragonwilds", False)
            self.assertTrue(ok1)
            self.assertEqual(err1, "")
            assert res1 is not None
            self.assertFalse(res1["enabled"])

            ok2, _, err2 = await game_server.async_set_autostart(hass, "dragonwilds", False)
            self.assertFalse(ok2)
            self.assertIn("install_game_server_agent.sh", err2)

            ok3, _, err3 = await game_server.async_set_autostart(hass, "dragonwilds", True)
            self.assertFalse(ok3)
            self.assertIn("systemctl failed", err3)

    async def test_select_world_success_validation_and_errors(self) -> None:
        """Verify POST /games/<id>/world switches pre-loaded worlds and surfaces 404 upgrade hints."""
        with tempfile.TemporaryDirectory() as td:
            session = FakeClientSession(
                responses=[
                    FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "ok": True,
                            "game_id": "necesse",
                            "world_id": "florida",
                            "label": "Florida",
                            "worlds": {"active": "florida", "items": [{"id": "normal", "label": "Normal"}, {"id": "florida", "label": "Florida"}]},
                        }),
                    ),
                    FakeResponse(status=404, text_data='{"error": "Not found"}'),
                    FakeResponse(status=500, text_data='{"error": "disk error"}'),
                ]
            )
            hass = self._make_hass(td, session)

            self.assertFalse((await game_server.async_select_world(hass, "../bad", "florida"))[0])
            self.assertFalse((await game_server.async_select_world(hass, "necesse", "../bad"))[0])

            ok1, res1, err1 = await game_server.async_select_world(hass, "necesse", "florida")
            self.assertTrue(ok1)
            self.assertEqual(err1, "")
            assert res1 is not None
            self.assertEqual(res1["world_id"], "florida")

            ok2, _, err2 = await game_server.async_select_world(hass, "terraria", "getfixedboi")
            self.assertFalse(ok2)
            self.assertIn("install_game_server_agent.sh", err2)

            ok3, _, err3 = await game_server.async_select_world(hass, "terraria", "getfixedboi")
            self.assertFalse(ok3)
            self.assertIn("disk error", err3)

    async def test_create_world_success_validation_and_errors(self) -> None:
        """Verify POST /games/<id>/world/create creates custom seeded worlds and surfaces 404 upgrade hints."""
        with tempfile.TemporaryDirectory() as td:
            session = FakeClientSession(
                responses=[
                    FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "ok": True,
                            "game_id": "terraria",
                            "world_id": "familyworld2",
                            "label": "FamilyWorld2 (AB12CD34)",
                        }),
                    ),
                    FakeResponse(status=404, text_data='{"error": "Not found"}'),
                    FakeResponse(status=500, text_data='{"error": "write failed"}'),
                ]
            )
            hass = self._make_hass(td, session)

            self.assertFalse((await game_server.async_create_world(hass, {"game_id": "../bad", "world_name": "W"}))[0])

            ok1, res1, err1 = await game_server.async_create_world(
                hass,
                {"game_id": "terraria", "world_name": "FamilyWorld2", "world_seed": "AB12CD34", "world_size": 3, "world_difficulty": 1},
            )
            self.assertTrue(ok1)
            self.assertEqual(err1, "")
            assert res1 is not None
            self.assertEqual(res1["world_id"], "familyworld2")

            ok2, _, err2 = await game_server.async_create_world(
                hass,
                {"game_id": "necesse", "world_name": "CustomNec", "world_seed": "9X8Y7"},
            )
            self.assertFalse(ok2)
            self.assertIn("install_game_server_agent.sh", err2)

            ok3, _, err3 = await game_server.async_create_world(
                hass,
                {"game_id": "necesse", "world_name": "CustomNec", "world_seed": "9X8Y7"},
            )
            self.assertFalse(ok3)
            self.assertIn("write failed", err3)


if __name__ == "__main__":
    unittest.main()
