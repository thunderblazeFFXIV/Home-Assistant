"""Unit tests for the Game Servers Hub orchestrator in home_hub.games.

Verifies agent health/status aggregation, missing-key and upstream error
handling, lifecycle actions/logs/job polling, game CRUD and secrets.yaml API
key persistence, Proxmox VM metadata caching and power controls (including
shutdown transition fast-paths), local/SteamCMD/Gemini catalog search, and
port-conflict-guarded provisioning via HTTP and WebSocket services.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import games
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeRequest, FakeResponse


class TestGamesDomain(unittest.IsolatedAsyncioTestCase):
    # --- Agent Health, Status, Actions & Config CRUD ---

    async def test_health_status_online_offline_and_unconfigured(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            health_ok = {
                "online": True,
                "url": "http://192.168.1.47:9147",
                "host": "192.168.1.47",
                "api_key_configured": True,
                "hostname": "ubuntuServer1",
                "games_count": 1,
                "active_jobs": 0,
                "error": "",
            }
            status_payload = {
                "host": {"hostname": "ubuntuServer1", "disks": []},
                "games": [{"id": "dragonwilds", "name": "Dragonwilds", "systemd": {"running": True}}],
                "jobs": [],
                "kpis": {"total_games": 1, "running_games": 1, "stopped_games": 0, "stale_backups": 0, "mount_warnings": [], "warning_count": 0, "active_jobs": 0},
                "timestamp": "2026-11-26T23:00:00Z",
            }
            with (
                patch.object(games.agent_conn, "async_get_health", AsyncMock(return_value=health_ok)),
                patch.object(games.agent_conn, "async_get_status", AsyncMock(return_value=(True, status_payload, ""))),
                patch.object(games, "_resolve_proxmox_vm_meta", AsyncMock(return_value={"vmid": 102, "name": "DragonWilds", "status": "running"})),
            ):
                r_h = await games.handle_games_hub(hass, FakeRequest({"cmd": "health"}))
                self.assertTrue(r_h.json()["agent"]["online"])

                r_s = await games.handle_games_hub(hass, FakeRequest({"cmd": "status"}))
                body = r_s.json()
                self.assertTrue(body["ok"])
                self.assertEqual(body["kpis"]["running_games"], 1)
                self.assertEqual(body["host"]["proxmox_vm"]["name"], "DragonWilds")
                self.assertEqual(body["error"], "")

            # Online but missing API key returns helpful prompt
            health_nokey = {**health_ok, "api_key_configured": False}
            with patch.object(games.agent_conn, "async_get_health", AsyncMock(return_value=health_nokey)):
                r_nk = await games.handle_games_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertIn("API Key", r_nk.json()["error"])

            # Status fetch error surfaces cleanly
            with (
                patch.object(games.agent_conn, "async_get_health", AsyncMock(return_value=health_ok)),
                patch.object(games.agent_conn, "async_get_status", AsyncMock(return_value=(False, None, "Invalid X-API-Key"))),
            ):
                r_err = await games.handle_games_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_err.json()["error"], "Invalid X-API-Key")

    async def test_actions_logs_job_crud_config_and_services(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            health_ok = {"online": True, "url": "http://192.168.1.47:9147", "host": "192.168.1.47", "api_key_configured": True, "error": ""}

            with (
                patch.object(games.agent_conn, "async_trigger_action", AsyncMock(return_value=(True, {"job_id": "gs-1", "status": "queued"}, ""))),
                patch.object(games.agent_conn, "async_get_game_logs", AsyncMock(return_value=(True, {"game_id": "dragonwilds", "logs": "ok"}, ""))),
                patch.object(games.agent_conn, "async_get_job", AsyncMock(return_value=(True, {"job_id": "gs-1", "status": "completed"}, ""))),
                patch.object(games.agent_conn, "async_save_game", AsyncMock(return_value=(True, {"id": "valheim", "name": "Valheim"}, ""))),
                patch.object(games.agent_conn, "async_delete_game", AsyncMock(return_value=(True, ""))),
                patch.object(games.agent_conn, "async_get_health", AsyncMock(return_value=health_ok)),
            ):
                # Action valid + invalid
                r_act = await games.handle_games_hub(hass, FakeRequest({"cmd": "action", "game_id": "dragonwilds", "game_action": "update"}))
                self.assertEqual(r_act.status, 200)
                self.assertEqual(r_act.json()["job"]["job_id"], "gs-1")
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "action", "game_id": "../bad", "game_action": "start"}))).status, 400)
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "action", "game_id": "dragonwilds", "game_action": "bad"}))).status, 400)

                # Boot auto-start toggle valid + invalid + upstream error
                with patch.object(
                    games.agent_conn,
                    "async_set_autostart",
                    AsyncMock(side_effect=[
                        (True, {"game_id": "dragonwilds", "enabled": False, "unit_file_state": "disabled"}, ""),
                        (True, {"game_id": "dragonwilds", "enabled": True, "unit_file_state": "enabled"}, ""),
                        (False, None, "Agent upgrade required"),
                    ]),
                ):
                    r_as_off = await games.handle_games_hub(hass, FakeRequest({"cmd": "autostart", "game_id": "dragonwilds", "enabled": "0"}))
                    self.assertEqual(r_as_off.status, 200)
                    self.assertFalse(r_as_off.json()["enabled"])

                    r_as_on = await games.handle_games_hub(
                        hass,
                        FakeRequest({"cmd": "autostart"}, method="POST", body={"game_id": "dragonwilds", "enabled": True}),
                    )
                    self.assertEqual(r_as_on.status, 200)
                    self.assertTrue(r_as_on.json()["enabled"])

                    r_as_err = await games.handle_games_hub(hass, FakeRequest({"cmd": "autostart", "game_id": "dragonwilds", "enabled": "true"}))
                    self.assertEqual(r_as_err.status, 502)

                    self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "autostart", "game_id": "../bad", "enabled": "0"}))).status, 400)
                    self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "autostart", "game_id": "dragonwilds", "enabled": "maybe"}))).status, 400)

                # Logs valid + invalid
                r_log = await games.handle_games_hub(hass, FakeRequest({"cmd": "logs", "game_id": "dragonwilds", "lines": "80"}))
                self.assertEqual(r_log.json()["logs"], "ok")
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "logs", "game_id": "../bad"}))).status, 400)

                # Job valid + invalid
                r_job = await games.handle_games_hub(hass, FakeRequest({"cmd": "job", "job_id": "gs-1"}))
                self.assertEqual(r_job.json()["job"]["status"], "completed")
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "job", "job_id": "../bad"}))).status, 400)

                # Save game (POST JSON) + invalid + Delete game
                r_sv = await games.handle_games_hub(
                    hass,
                    FakeRequest(
                        {"cmd": "save_game"},
                        method="POST",
                        body={"game": {"id": "valheim", "name": "Valheim", "service": "valheim.service"}},
                    ),
                )
                self.assertTrue(r_sv.json()["ok"])
                r_sv_bad = await games.handle_games_hub(
                    hass,
                    FakeRequest({"cmd": "save_game", "data": json.dumps({"id": "!!", "service": "bad"})}),
                )
                self.assertEqual(r_sv_bad.status, 400)

                r_del = await games.handle_games_hub(hass, FakeRequest({"cmd": "delete_game", "game_id": "valheim"}))
                self.assertTrue(r_del.json()["ok"])
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "delete_game", "game_id": "../bad"}))).status, 400)

                # Save config persists URL & writes API key to secrets.yaml
                r_cfg = await games.handle_games_hub(
                    hass,
                    FakeRequest(
                        {"cmd": "save_config"},
                        method="POST",
                        body={"agent_url": "http://192.168.1.47:9147", "api_key": "new-secret-key"},
                    ),
                )
                self.assertTrue(r_cfg.json()["ok"])
                self.assertIn("new-secret-key", (Path(td) / "secrets.yaml").read_text(encoding="utf-8"))

                # Invalid URL rejected
                r_cfg_bad = await games.handle_games_hub(
                    hass,
                    FakeRequest({"cmd": "save_config"}, method="POST", body={"agent_url": "ftp://bad"}),
                )
                self.assertEqual(r_cfg_bad.status, 400)

                # Unknown cmd -> 400
                self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "nope"}))).status, 400)

                # Verify WS services registered and callable
                svcs = hass.services.async_services()["home_hub"]
                svc_res = await svcs["games_save_config"](type("Call", (), {"data": {"agent_url": ""}})())
                self.assertTrue(svc_res["ok"])
                svc_gres = await svcs["games_save_game"](
                    type("Call", (), {"data": {"game": {"id": "valheim", "service": "valheim.service"}}})()
                )
                self.assertTrue(svc_gres["ok"])

    # --- Proxmox VM Power Control ---

    async def test_resolve_proxmox_vm_meta_and_vm_power_actions(self) -> None:
        from home_hub import env_config

        with tempfile.TemporaryDirectory() as td, patch.multiple(
            env_config,
            PROXMOX_HOST="192.168.1.31",
            GAME_SERVER_HOST="192.168.1.47",
            GAME_SERVER_AGENT_URL="http://192.168.1.47:9147",
            GAME_SERVER_PROXMOX_VMID=102,
        ):
            (Path(td) / "secrets.yaml").write_text(
                'proxmox_token_id: "root@pam!tok"\nproxmox_token_secret: "sec"\n',
                encoding="utf-8",
            )
            session = FakeClientSession(
                responses=[
                    FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "data": [
                                {"vmid": 102, "name": "DragonWilds", "type": "qemu", "status": "stopped", "node": "pve", "maxcpu": 8, "maxmem": 16 * 1024 ** 3},
                            ]
                        }),
                    ),
                    FakeResponse(
                        status=200,
                        text_data=json.dumps({"data": {"/vms/102": {"VM.Audit": 1, "VM.PowerMgmt": 1}}}),
                    ),
                ]
            )
            hass = FakeHomeAssistant(config_dir=td, clientsession=session)
            meta1 = await games._resolve_proxmox_vm_meta(hass)
            self.assertEqual(meta1["name"], "DragonWilds")
            self.assertEqual(meta1["vmid"], 102)
            self.assertTrue(meta1["can_power_control"])
            # Second call hits 60s cache without extra HTTP calls
            meta2 = await games._resolve_proxmox_vm_meta(hass)
            self.assertEqual(meta2["name"], "DragonWilds")
            self.assertEqual(len(session.calls), 2)

            # vm_power start succeeds, 403 gives friendly permission error, invalid action -> 400
            with (
                patch.object(games, "_resolve_proxmox_vm_meta", AsyncMock(return_value=meta1)),
                patch.object(
                    games.proxmox_conn,
                    "proxmox_guest_action",
                    AsyncMock(side_effect=[
                        {"ok": True, "status": 200, "data": {"data": "UPID:pve:start"}},
                        {"ok": False, "status": 403, "error": "Forbidden"},
                        {"ok": False, "status": 500, "error": "boom"},
                    ]),
                ),
            ):
                r_start = await games.handle_games_hub(hass, FakeRequest({"cmd": "vm_power", "power_action": "start"}))
                self.assertEqual(r_start.status, 200)
                self.assertEqual(r_start.json()["upid"], "UPID:pve:start")

                r_403 = await games.handle_games_hub(hass, FakeRequest({"cmd": "vm_power", "power_action": "shutdown"}))
                self.assertEqual(r_403.status, 403)
                self.assertIn("VM.PowerMgmt", r_403.json()["error"])

                r_500 = await games.handle_games_hub(hass, FakeRequest({"cmd": "vm_power", "power_action": "reboot"}))
                self.assertEqual(r_500.status, 502)

                r_bad = await games.handle_games_hub(hass, FakeRequest({"cmd": "vm_power", "power_action": "nuke"}))
                self.assertEqual(r_bad.status, 400)

            # Shutdown transition reports shutting_down while running, then clears once stopped
            hass.data.setdefault("home_hub", {})["games_vm_transition"] = {"state": "shutting_down", "ts": games.time.time()}
            health_off = {"online": False, "url": "http://192.168.1.47:9147", "host": "192.168.1.47", "api_key_configured": True, "error": "down"}
            with (
                patch.object(games.agent_conn, "async_get_health", AsyncMock(return_value=health_off)),
                patch.object(
                    games,
                    "_resolve_proxmox_vm_meta",
                    AsyncMock(side_effect=[
                        {"vmid": 102, "name": "DragonWilds", "status": "running"},
                        {"vmid": 102, "name": "DragonWilds", "status": "stopped"},
                    ]),
                ),
            ):
                r_sd1 = await games.handle_games_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_sd1.json()["host"]["proxmox_vm"]["transition"], "shutting_down")
                self.assertEqual(r_sd1.json()["error"], "")

                r_sd2 = await games.handle_games_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_sd2.json()["host"]["proxmox_vm"]["transition"], "")
                self.assertEqual(r_sd2.json()["host"]["proxmox_vm"]["status"], "stopped")
                self.assertFalse(r_sd2.json()["agent"]["online"])
                # Stopped VM fast-path skips agent HTTP health check (called only once when running)
                self.assertEqual(games.agent_conn.async_get_health.await_count, 1)

    # --- Hostable Game Catalog & Provisioning ---

    async def test_catalog_local_appid_and_online_verified_search(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            # Local catalog query + suggested_port auto-bump when 7777 is already used
            hass.data.setdefault("home_hub", {})["games_last_known"] = [
                {"id": "dragonwilds", "name": "RuneScape: Dragonwilds", "port": 7777},
            ]
            r_loc = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "valheim"}))
            self.assertEqual(r_loc.status, 200)
            self.assertEqual(r_loc.json()["results"][0]["steam_app_id"], "896660")
            self.assertEqual(r_loc.json()["results"][0]["suggested_port"], 2456)

            r_ter = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "terraria"}))
            ter0 = r_ter.json()["results"][0]
            self.assertEqual(ter0["default_port"], 7777)
            self.assertEqual(ter0["suggested_port"], 7778)
            self.assertEqual(ter0["port_conflict"], "RuneScape: Dragonwilds")

            # Raw numeric Steam App ID not in local catalog hits async_fetch_steamcmd_info
            live_item = {"id": "bellwright", "name": "Bellwright", "steam_app_id": "3123456", "port": 7777, "source": "steamcmd_live"}
            with patch.object(games.agent_conn, "async_fetch_steamcmd_info", AsyncMock(return_value=(True, live_item, ""))):
                r_num = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "3123456"}))
                self.assertEqual(r_num.json()["results"][0]["steam_app_id"], "3123456")

            # Online search combines Gemini candidates (2-tuple return) with live SteamCMD verification
            with (
                patch.object(
                    games.gemini_conn,
                    "async_gemini_generate_json",
                    AsyncMock(return_value=([{"name": "Bellwright", "steam_app_id": "3123456", "port": 7777}], None)),
                ),
                patch.object(games.agent_conn, "async_fetch_steamcmd_info", AsyncMock(return_value=(True, live_item, ""))),
            ):
                r_on = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "bellwright", "online": "1"}))
                body_on = r_on.json()
                self.assertTrue(body_on["online_searched"])
                self.assertTrue(any(it["steam_app_id"] == "3123456" for it in body_on["results"]))

            # Online search returning dict with note (e.g. game has no official dedicated server) surfaces online_note
            with patch.object(
                games.gemini_conn,
                "async_gemini_generate_json",
                AsyncMock(return_value=({"results": [], "note": "Stardew Valley has no official dedicated server."}, None)),
            ):
                r_note = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "stardew", "online": "1"}))
                body_note = r_note.json()
                self.assertTrue(body_note["online_searched"])
                self.assertEqual(body_note["results"], [])
                self.assertIn("no official dedicated server", body_note["online_note"])

            # Online search returning empty list without note falls back to default explanation
            with patch.object(
                games.gemini_conn,
                "async_gemini_generate_json",
                AsyncMock(return_value=([], None)),
            ):
                r_empty = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "unknowncoopgame", "online": "1"}))
                body_empty = r_empty.json()
                self.assertTrue(body_empty["online_searched"])
                self.assertIn("No official SteamCMD dedicated server", body_empty["online_note"])

            # Online search error degrades cleanly (still returns local matches with HTTP 200)
            with patch.object(
                games.gemini_conn,
                "async_gemini_generate_json",
                AsyncMock(return_value=(None, "Gemini quota exceeded")),
            ):
                r_err = await games.handle_games_hub(hass, FakeRequest({"cmd": "catalog", "q": "terraria", "online": "1"}))
                self.assertEqual(r_err.status, 200)
                body_err = r_err.json()
                self.assertIn("quota", body_err["online_error"])
                self.assertTrue(any(it["id"] == "terraria" for it in body_err["results"]))

    async def test_provision_game_conflict_guard_success_and_ws_service(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            live_status = {
                "games": [{"id": "dragonwilds", "name": "RuneScape: Dragonwilds", "port": 7777}],
            }
            with (
                patch.object(games.agent_conn, "async_get_status", AsyncMock(return_value=(True, live_status, ""))),
                patch.object(
                    games.agent_conn,
                    "async_provision_game",
                    AsyncMock(return_value=(True, {"job_id": "gs-prov-2", "game_id": "valheim", "action": "provision", "status": "queued"}, "")),
                ),
            ):
                # Port collision with Dragonwilds (7777) is blocked before calling agent
                r_col = await games.handle_games_hub(
                    hass,
                    FakeRequest(
                        {"cmd": "provision_game"},
                        method="POST",
                        body={
                            "game": {
                                "id": "satisfactory",
                                "name": "Satisfactory",
                                "service": "satisfactory.service",
                                "steam_app_id": "1690800",
                                "port": 7777,
                            },
                            "method": "steamcmd_linux",
                        },
                    ),
                )
                self.assertEqual(r_col.status, 400)
                self.assertIn("7777", r_col.json()["error"])

                # Non-colliding port provisions cleanly and saves show_connect preference
                r_ok = await games.handle_games_hub(
                    hass,
                    FakeRequest(
                        {"cmd": "provision_game"},
                        method="POST",
                        body={
                            "game": {
                                "id": "valheim",
                                "name": "Valheim",
                                "service": "valheim.service",
                                "steam_app_id": "896660",
                                "port": 2456,
                                "show_connect": True,
                            },
                            "method": "steamcmd_linux",
                        },
                    ),
                )
                self.assertEqual(r_ok.status, 200)
                self.assertEqual(r_ok.json()["job"]["job_id"], "gs-prov-2")

                # WS service games_provision_game is registered and callable
                svcs = hass.services.async_services()["home_hub"]
                ws_res = await svcs["games_provision_game"](
                    type("Call", (), {"data": {
                        "game": {"id": "valheim", "name": "Valheim", "service": "valheim.service", "steam_app_id": "896660", "port": 2456},
                        "method": "steamcmd_linux",
                    }})()
                )
                self.assertTrue(ws_res["ok"])

                # Pre-loaded world switcher valid, invalid, and upstream error
                with patch.object(
                    games.agent_conn,
                    "async_select_world",
                    AsyncMock(side_effect=[
                        (True, {"game_id": "terraria", "world_id": "getfixedboi", "label": "Zenith (getfixedboi)"}, ""),
                        (False, None, "Upgrade agent"),
                    ]),
                ):
                    r_w = await games.handle_games_hub(
                        hass,
                        FakeRequest({"cmd": "select_world", "game_id": "terraria", "world_id": "getfixedboi"}),
                    )
                    self.assertEqual(r_w.status, 200)
                    self.assertEqual(r_w.json()["world_id"], "getfixedboi")

                    r_w_err = await games.handle_games_hub(
                        hass,
                        FakeRequest({"cmd": "select_world", "game_id": "necesse", "world_id": "florida"}),
                    )
                    self.assertEqual(r_w_err.status, 502)
                    self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "select_world", "game_id": "../bad", "world_id": "florida"}))).status, 400)
                    self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "select_world", "game_id": "necesse", "world_id": "../bad"}))).status, 400)

                # Create custom seeded world via HTTP & WS service
                with patch.object(
                    games.agent_conn,
                    "async_create_world",
                    AsyncMock(side_effect=[
                        (True, {"game_id": "terraria", "world_id": "familyworld2", "label": "FamilyWorld2 (AB12)"}, ""),
                        (True, {"game_id": "necesse", "world_id": "myflorida", "label": "MyFlorida (Florida)"}, ""),
                        (False, None, "Upgrade agent"),
                    ]),
                ):
                    r_cw = await games.handle_games_hub(
                        hass,
                        FakeRequest(
                            {"cmd": "create_world"},
                            method="POST",
                            body={"game_id": "terraria", "world_name": "FamilyWorld2", "world_seed": "AB12"},
                        ),
                    )
                    self.assertEqual(r_cw.status, 200)
                    self.assertEqual(r_cw.json()["world_id"], "familyworld2")

                    ws_cw = await svcs["games_create_world"](
                        type("Call", (), {"data": {"game_id": "necesse", "world_name": "MyFlorida", "world_seed": "Florida"}})()
                    )
                    self.assertTrue(ws_cw["ok"])

                    r_cw_err = await games.handle_games_hub(
                        hass,
                        FakeRequest({"cmd": "create_world"}, method="POST", body={"game_id": "necesse", "world_name": "Test"}),
                    )
                    self.assertEqual(r_cw_err.status, 400)
                    self.assertEqual((await games.handle_games_hub(hass, FakeRequest({"cmd": "create_world"}, method="POST", body={"game_id": "../bad", "world_name": "X"}))).status, 400)


if __name__ == "__main__":
    unittest.main()
