"""Unit tests for the hostable games catalog and provisioning recipes in home_hub.helpers.games_catalog.

Verifies catalog search by name, alias, Steam App ID, and category; SteamCMD
app-info parsing (platform detection, depot size, suffix stripping); and
automatic provisioning recipe resolution across SteamCMD, PaperMC, Docker, and
manual fallbacks.
"""

from __future__ import annotations

import unittest

from home_hub.helpers import games_catalog as gc


class TestGamesCatalog(unittest.TestCase):
    def test_search_by_name_alias_appid_and_category(self) -> None:
        all_games = gc.search_hostable_games("")
        self.assertGreaterEqual(len(all_games), 25)

        # Exact Steam App ID lookup
        by_id = gc.search_hostable_games("2394010")
        self.assertEqual(by_id[0]["id"], "palworld")
        self.assertEqual(by_id[0]["service"], "palworld.service")
        self.assertEqual(by_id[0]["install_dir"], "/opt/palworld")

        # Alias match ("mc" -> Minecraft, "dst" -> Don't Starve Together)
        mc = gc.search_hostable_games("mc")
        self.assertTrue(any(g["id"] == "minecraft-java" for g in mc))
        dst = gc.search_hostable_games("dst")
        self.assertEqual(dst[0]["id"], "dont-starve-together")

        # Category filter
        factory = gc.search_hostable_games("", category="Factory")
        self.assertTrue(all(g["category"] == "Factory" for g in factory))
        self.assertTrue(any(g["id"] == "satisfactory" for g in factory))

        # Multi-token search + no match
        tok = gc.search_hostable_games("zombie voxel")
        self.assertTrue(any(g["id"] == "7daystodie" for g in tok))
        self.assertEqual(gc.search_hostable_games("xyznonexistentgame999"), [])

    def test_parse_steamcmd_app_info(self) -> None:
        sample = {
            "status": "success",
            "data": {
                "4019830": {
                    "common": {
                        "name": "RuneScape: Dragonwilds Dedicated Server",
                        "oslist": "windows,linux",
                        "freetodownload": "1",
                        "type": "Tool",
                    },
                    "config": {
                        "launch": {
                            "0": {"config": {"oslist": "windows"}, "executable": "RS.exe"},
                            "1": {"config": {"oslist": "linux"}, "executable": "RSDragonwildsServer.sh"},
                        }
                    },
                    "depots": {
                        "3501791": {
                            "config": {"oslist": "linux"},
                            "manifests": {"public": {"size": str(5 * 1024 ** 3)}},
                        },
                        "4019831": {
                            "config": {"oslist": "windows"},
                            "manifests": {"public": {"size": str(4 * 1024 ** 3)}},
                        },
                    },
                }
            },
        }
        parsed = gc.parse_steamcmd_app_info("4019830", sample, port_hint=7777)
        assert parsed is not None
        self.assertEqual(parsed["name"], "RuneScape: Dragonwilds")
        self.assertEqual(parsed["steam_app_id"], "4019830")
        self.assertEqual(parsed["platform"], "Linux Native")
        self.assertTrue(parsed["anonymous"])
        self.assertEqual(parsed["install_size_gb"], 5.0)
        self.assertEqual(parsed["linux_executable"], "RSDragonwildsServer.sh")
        self.assertEqual(parsed["source"], "steamcmd_live")

        # Invalid payloads return None
        self.assertIsNone(gc.parse_steamcmd_app_info("abc", sample))
        self.assertIsNone(gc.parse_steamcmd_app_info("999999", sample))
        self.assertIsNone(gc.parse_steamcmd_app_info("123", {"data": {"123": {"common": {}}}}))

        # Dedicated Server suffix edge cases (multi-space, bare name, non-suffix)
        multi_ws = gc.parse_steamcmd_app_info(
            "1001", {"data": {"1001": {"common": {"name": "Palworld   Dedicated   Server"}}}}
        )
        assert multi_ws is not None
        self.assertEqual(multi_ws["name"], "Palworld")

        bare_ds = gc.parse_steamcmd_app_info(
            "1002", {"data": {"1002": {"common": {"name": "Dedicated Server"}}}}
        )
        assert bare_ds is not None
        self.assertEqual(bare_ds["name"], "Dedicated Server")

        non_suffix = gc.parse_steamcmd_app_info(
            "1003", {"data": {"1003": {"common": {"name": "Dedicated Server Tool"}}}}
        )
        assert non_suffix is not None
        self.assertEqual(non_suffix["name"], "Dedicated Server Tool")

    def test_get_provision_recipe_and_catalog_attachment(self) -> None:
        # Known SteamCMD Linux recipe
        pal = gc.get_provision_recipe("palworld")
        self.assertTrue(pal["auto_installable"])
        self.assertEqual(pal["method"], "steamcmd_linux")
        self.assertIn("PalServer.sh", pal["exec_start"])

        # Known PaperMC / Factorio / Terraria / Docker recipes
        mc = gc.get_provision_recipe("minecraft-java")
        self.assertEqual(mc["method"], "paper_mc")
        self.assertTrue(mc["auto_installable"])
        fac = gc.get_provision_recipe("factorio")
        self.assertEqual(fac["method"], "factorio_headless")
        ter = gc.get_provision_recipe("terraria")
        self.assertEqual(ter["method"], "terraria_dedicated")
        self.assertTrue(ter["auto_installable"])
        ens = gc.get_provision_recipe("enshrouded")
        self.assertEqual(ens["method"], "docker")
        self.assertIn("enshrouded", ens["docker_image"])

        # Generic Linux SteamCMD app gets auto-installable steamcmd_linux recipe
        gen = gc.get_provision_recipe(
            "custom-linux-game",
            steam_app_id="123456",
            platform="Linux Native",
            linux_executable="CustomServer.sh",
        )
        self.assertTrue(gen["auto_installable"])
        self.assertEqual(gen["method"], "steamcmd_linux")
        self.assertEqual(gen["exec_start"], "{install_dir}/CustomServer.sh")

        # Unknown non-Linux / non-SteamCMD game falls back to manual
        man = gc.get_provision_recipe("unknown-windows-only", steam_app_id="123456", platform="Windows")
        self.assertFalse(man["auto_installable"])
        self.assertEqual(man["method"], "manual")

        # Search results include attached provision dict
        pal_hit = gc.search_hostable_games("palworld")[0]
        self.assertEqual(pal_hit["provision"]["method"], "steamcmd_linux")


if __name__ == "__main__":
    unittest.main()
