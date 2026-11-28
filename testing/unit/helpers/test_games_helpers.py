"""Unit tests for pure game-server validation and telemetry helpers in home_hub.helpers.games_helpers.

Covers game/job/action ID sanitization, agent URL validation, game and
provisioning payload validation (including protected-service blocks and port
conflict resolution), and status/backup/KPI normalization.
"""

from __future__ import annotations

import unittest

from home_hub.helpers import games_helpers as gh


class TestGamesHelpers(unittest.TestCase):
    # --- Identifiers, URLs & Game Payloads ---

    def test_id_action_job_and_url_validators(self) -> None:
        self.assertEqual(gh.sanitize_game_id("RuneScape: Dragonwilds!"), "runescape-dragonwilds")
        self.assertTrue(gh.is_valid_game_id("dragonwilds"))
        self.assertFalse(gh.is_valid_game_id("../etc"))
        self.assertTrue(gh.is_valid_game_action("update"))
        self.assertFalse(gh.is_valid_game_action("nuke"))
        self.assertTrue(gh.is_valid_job_id("gs-20261126-120000-ab12cd"))
        self.assertFalse(gh.is_valid_job_id("bad/id"))

        ok_u, clean_u, err_u = gh.sanitize_agent_url("http://192.168.1.47:9147/")
        self.assertTrue(ok_u)
        self.assertEqual(clean_u, "http://192.168.1.47:9147")
        self.assertEqual(err_u, "")
        self.assertFalse(gh.sanitize_agent_url("")[0])
        self.assertFalse(gh.sanitize_agent_url("ftp://192.168.1.47")[0])
        self.assertEqual(gh.format_connect_address("192.168.1.47", 7777), "192.168.1.47:7777")
        self.assertEqual(gh.format_connect_address("192.168.1.47", 0), "192.168.1.47")
        self.assertEqual(gh.format_connect_address("", "bad"), "")

    def test_validate_game_payload_valid_and_invalid_cases(self) -> None:
        ok, clean, err = gh.validate_game_payload({
            "name": "RuneScape: Dragonwilds",
            "service": "dragonwilds",
            "user": "gameserver",
            "install_dir": "/opt/dragonwilds",
            "steam_app_id": "4019830",
            "port": 7777,
            "protocol": "udp",
            "backup_script": "/opt/dragonwilds/backup.sh",
            "backup_dir": "/mnt/backups-drive/dragonwilds_backups",
            "backup_mount_expected": "/mnt/backups-drive",
            "backup_max_age_hours": 5,
        })
        self.assertTrue(ok)
        self.assertEqual(err, "")
        assert clean is not None
        self.assertEqual(clean["id"], "runescape-dragonwilds")
        self.assertEqual(clean["service"], "dragonwilds.service")
        self.assertEqual(clean["protocol"], "UDP")

        # Invalid cases
        self.assertFalse(gh.validate_game_payload("not-a-dict")[0])
        self.assertFalse(gh.validate_game_payload({"id": "!!", "service": "a.service"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "bad service!"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "user": "BAD USER"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "install_dir": "relative/path"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "install_dir": "/opt/../etc"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "steam_app_id": "abc"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "update_script": "rel.sh"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "backup_script": "rel.sh"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "backup_dir": "rel"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "backup_mount_expected": "rel"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "port": "bad"})[0])
        self.assertFalse(gh.validate_game_payload({"id": "g1", "service": "a.service", "port": 70000})[0])

        # Fallback protocol & invalid max_age_hours recover cleanly
        ok2, clean2, _ = gh.validate_game_payload({
            "id": "g2",
            "service": "g2.service",
            "protocol": "SCTP",
            "backup_max_age_hours": "bad",
        })
        self.assertTrue(ok2)
        assert clean2 is not None
        self.assertEqual(clean2["name"], "g2")
        self.assertEqual(clean2["protocol"], "UDP")
        self.assertEqual(clean2["backup_max_age_hours"], 5.0)

    # --- Telemetry Normalization, Port Conflicts & Provisioning ---

    def test_extract_error_and_normalize_status_and_kpis(self) -> None:
        self.assertEqual(gh.extract_agent_error(401, '{"error": "Invalid X-API-Key"}'), "Invalid X-API-Key")
        self.assertIn("HTTP 500", gh.extract_agent_error(500, "plain crash"))
        self.assertIn("HTTP 502", gh.extract_agent_error(502, ""))

        self.assertEqual(gh.normalize_job_item("bad"), {})
        self.assertEqual(gh.normalize_game_item("bad"), {})
        self.assertFalse(gh.normalize_backup_status("bad")["configured"])
        self.assertEqual(gh.normalize_host_metrics("bad")["hostname"], "")

        status = gh.normalize_games_status(
            {
                "host": {
                    "hostname": "ubuntuServer1",
                    "uptime_sec": 3600,
                    "cpu_count": 4,
                    "load_1m": 0.5,
                    "mem_total_mb": 8192,
                    "mem_used_mb": 2048,
                    "mem_pct": 25.0,
                    "disks": [
                        {"path": "/", "device": "/dev/sda", "mount_point": "/", "is_dedicated_mount": False, "total_gb": 54, "used_gb": 16, "free_gb": 36, "pct": 30},
                        "ignore-me",
                    ],
                },
                "games": [
                    {
                        "id": "dragonwilds",
                        "name": "RuneScape: Dragonwilds",
                        "service": "dragonwilds.service",
                        "install_dir": "/opt/dragonwilds",
                        "steam_app_id": "4019830",
                        "port": 7777,
                        "systemd": {"running": True, "active_state": "active", "memory_mb": 1433.6, "uptime_sec": 780, "pid": 56706},
                        "backup": {
                            "configured": True,
                            "mount_ok": False,
                            "mount_warning": "/mnt/backups-drive not mounted",
                            "stale": True,
                            "count": 10,
                            "total_size_mb": 25.0,
                            "newest_age_hours": 6.5,
                            "recent_files": [{"name": "a.tar.gz", "size_mb": 2.5, "age_hours": 6.5}, "skip"],
                        },
                        "active_job": {"job_id": "gs-1", "game_id": "dragonwilds", "action": "update", "status": "running"},
                    }
                ],
                "jobs": [
                    {"job_id": "gs-1", "game_id": "dragonwilds", "action": "update", "status": "running"},
                    {"job_id": "gs-0", "game_id": "dragonwilds", "action": "backup", "status": "completed", "exit_code": 0, "duration_sec": 1.4},
                ],
                "timestamp": "2026-11-26T23:00:00Z",
            },
            default_host="192.168.1.47",
        )
        self.assertEqual(status["host"]["hostname"], "ubuntuServer1")
        self.assertEqual(len(status["host"]["disks"]), 1)
        self.assertEqual(status["games"][0]["connect_address"], "192.168.1.47:7777")
        self.assertFalse(status["games"][0]["show_connect"])
        self.assertTrue(status["games"][0]["can_update"])
        self.assertEqual(status["games"][0]["active_job"]["job_id"], "gs-1")
        self.assertEqual(status["kpis"]["running_games"], 1)
        self.assertEqual(status["kpis"]["games_mem_mb"], 1433.6)
        self.assertEqual(status["kpis"]["stale_backups"], 1)
        self.assertEqual(status["kpis"]["warning_count"], 2)
        self.assertEqual(status["kpis"]["active_jobs"], 1)

    def test_detect_port_conflict_and_validate_provision_payload(self) -> None:
        existing = [
            {"id": "dragonwilds", "name": "RuneScape: Dragonwilds", "port": 7777},
            {"id": "palworld", "name": "Palworld", "port": 8211},
            "ignore",
        ]
        hit = gh.detect_port_conflict(7777, existing)
        assert hit is not None
        self.assertEqual(hit["id"], "dragonwilds")
        self.assertIsNone(gh.detect_port_conflict(7777, existing, exclude_id="dragonwilds"))
        self.assertIsNone(gh.detect_port_conflict(2456, existing))
        self.assertIsNone(gh.detect_port_conflict(0, existing))

        # find_next_free_port skips single and chained occupied ports
        self.assertEqual(gh.find_next_free_port(7777, existing), 7778)
        self.assertEqual(
            gh.find_next_free_port(7777, [*existing, {"id": "terraria", "port": 7778}]),
            7779,
        )
        self.assertEqual(gh.find_next_free_port(7777, existing, exclude_id="dragonwilds"), 7777)
        self.assertEqual(gh.find_next_free_port(2456, existing), 2456)
        self.assertEqual(gh.find_next_free_port(0, existing), 0)

        # Valid steamcmd_linux provision payload (method inferred from steam_app_id, install_dir auto-filled)
        ok, clean, err = gh.validate_provision_payload({
            "game": {
                "id": "valheim",
                "name": "Valheim",
                "service": "valheim.service",
                "steam_app_id": "896660",
                "port": 2456,
            },
            "server_name": "Family Valheim`rm`",
            "world_name": "My World!",
            "max_players": 10,
            "ram_gb": 4,
            "setup_backup_cron": True,
            "auto_start": True,
        })
        self.assertTrue(ok)
        self.assertEqual(err, "")
        assert clean is not None
        self.assertEqual(clean["method"], "steamcmd_linux")
        self.assertEqual(clean["game"]["install_dir"], "/opt/valheim")
        self.assertNotIn("`", clean["server_name"])
        self.assertEqual(clean["world_name"], "My_World")
        self.assertTrue(clean["auto_start"])
        self.assertFalse(clean["boot_autostart"])

        # Valid paper_mc, terraria_dedicated, and docker payloads
        ok_mc, clean_mc, _ = gh.validate_provision_payload({
            "game": {"id": "minecraft-java", "name": "Minecraft", "service": "minecraft-java.service", "port": 25565},
            "method": "paper_mc",
            "ram_gb": 6,
            "boot_autostart": True,
        })
        self.assertTrue(ok_mc)
        assert clean_mc is not None
        self.assertEqual(clean_mc["method"], "paper_mc")
        self.assertTrue(clean_mc["boot_autostart"])

        ok_ter, clean_ter, _ = gh.validate_provision_payload({
            "game": {"id": "terraria", "name": "Terraria", "service": "terraria.service", "port": 7778, "protocol": "TCP"},
            "method": "terraria_dedicated",
        })
        self.assertTrue(ok_ter)
        assert clean_ter is not None
        self.assertEqual(clean_ter["method"], "terraria_dedicated")
        self.assertTrue(gh.is_valid_world_id("getfixedboi"))
        self.assertFalse(gh.is_valid_world_id("../bad"))

        norm_w = gh.normalize_game_item({
            "id": "necesse",
            "name": "Necesse",
            "service": "necesse.service",
            "worlds": {
                "active": "florida",
                "items": [{"id": "normal", "label": "Normal"}, {"id": "florida", "label": "Florida"}, "skip", {"id": ""}],
            },
        })
        self.assertEqual(norm_w["worlds"]["active"], "florida")
        self.assertEqual(len(norm_w["worlds"]["items"]), 2)

        ok_cw, clean_cw, err_cw = gh.validate_create_world_payload({
            "game_id": "terraria",
            "world_name": "My Sky World!",
            "world_seed": "skyblock`rm`",
            "world_size": 3,
            "world_difficulty": 1,
            "activate": True,
        })
        self.assertTrue(ok_cw)
        self.assertEqual(err_cw, "")
        assert clean_cw is not None
        self.assertEqual(clean_cw["world_name"], "My_Sky_World")
        self.assertEqual(clean_cw["world_seed"], "skyblockrm")
        self.assertEqual(clean_cw["world_size"], 3)
        self.assertEqual(clean_cw["world_difficulty"], 1)
        self.assertFalse(gh.validate_create_world_payload("bad")[0])
        self.assertFalse(gh.validate_create_world_payload({"game_id": "../bad", "world_name": "Ok"})[0])
        self.assertFalse(gh.validate_create_world_payload({"game_id": "terraria", "world_name": "!!!"})[0])

        ok_dk, clean_dk, _ = gh.validate_provision_payload({
            "game": {"id": "enshrouded", "name": "Enshrouded", "service": "enshrouded.service", "port": 15636},
            "method": "docker",
            "docker_image": "mornedhels/enshrouded-server:latest",
        })
        self.assertTrue(ok_dk)
        assert clean_dk is not None
        self.assertEqual(clean_dk["docker_image"], "mornedhels/enshrouded-server:latest")

        # Hard-blocked protected service (dragonwilds)
        ok_dw, _, err_dw = gh.validate_provision_payload({
            "game": {"id": "dragonwilds", "name": "Dragonwilds", "service": "dragonwilds.service", "steam_app_id": "4019830"},
            "method": "steamcmd_linux",
        })
        self.assertFalse(ok_dw)
        self.assertIn("Protected", err_dw)

        # Validation error branches
        self.assertFalse(gh.validate_provision_payload("bad")[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "!!", "service": "bad"}})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}, "method": "bad"})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}, "method": "steamcmd_linux"})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}, "method": "docker", "docker_image": "bad image!"})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}, "method": "paper_mc", "exec_start": "a\nb"})[0])
        self.assertFalse(gh.validate_provision_payload({"game": {"id": "g1", "service": "g1.service"}, "method": "paper_mc", "save_subdir": "../etc"})[0])


if __name__ == "__main__":
    unittest.main()
