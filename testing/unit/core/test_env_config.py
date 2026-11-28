"""Unit tests for home_hub.env_config."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from home_hub import env_config


class TestEnvConfig(unittest.TestCase):
    """Covers .env parsing edge cases, typed getters, and live reload_env() constant refresh."""

    def tearDown(self) -> None:
        # Restore clean module state after every test
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HOME_HUB_ENV_PATH", None)
            env_config.reload_env()

    def test_parse_env_file_handles_quotes_exports_comments_and_bom(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / ".env"
            p.write_text(
                "\ufeff# Header comment\n"
                "\n"
                "NO_EQUALS_LINE\n"
                "=MISSING_KEY\n"
                "export MAIN_ROUTER_HOST=10.0.0.1 # inline comment\n"
                'HA_URL="http://10.0.0.52:8123/"\n'
                "WEATHER_STATION='kbuf'\n"
                "MAIN_ROUTER_HTTPS_PORT=9443\n"
                "MAIN_ROUTER_SSH_PORTS=2222, bad, 5885, \n"
                "CAST_SPEAKER_IPS=10.0.0.14, 10.0.0.15\n"
                "HOME_LAT=43.1234\n"
                "BAD_INT=notanint\n"
                "BAD_FLOAT=notafloat\n",
                encoding="utf-8",
            )
            parsed = env_config._parse_env_file(p)
            self.assertEqual(parsed["MAIN_ROUTER_HOST"], "10.0.0.1")
            self.assertEqual(parsed["HA_URL"], "http://10.0.0.52:8123/")
            self.assertEqual(parsed["WEATHER_STATION"], "kbuf")
            self.assertNotIn("NO_EQUALS_LINE", parsed)

    def test_parse_env_file_missing_returns_empty(self) -> None:
        self.assertEqual(env_config._parse_env_file(Path("/nonexistent/path/.env")), {})

    def test_reload_env_refreshes_typed_constants_and_getters(self) -> None:
        """Verify reload_env normalizes casing (MAC lower, NWS station upper), filters bad list items, and falls back to os.environ/defaults."""
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / ".env"
            p.write_text(
                "HA_HOST=10.10.0.52\n"
                "MAIN_ROUTER_HOST=10.10.0.1\n"
                "MAIN_ROUTER_HTTPS_PORT=9443\n"
                "MAIN_ROUTER_SSH_PORTS=2222, 5885, invalid\n"
                "WEBOS_BASEMENT_MAC=AA:BB:CC:DD:EE:FF\n"
                "WEATHER_STATION=kbuf\n"
                "HOME_LAT=42.5\n"
                "BAD_INT=abc\n"
                "BAD_FLOAT=xyz\n"
                "BAD_INT_LIST=a,b\n"
                "EMPTY_LIST=\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"HOME_HUB_ENV_PATH": str(p), "PROC_FALLBACK": "from_proc"}, clear=False):
                loaded = env_config.reload_env()
                self.assertEqual(loaded["HA_HOST"], "10.10.0.52")
                self.assertEqual(env_config.HA_URL, "http://10.10.0.52:8123")
                self.assertEqual(env_config.MAIN_ROUTER_HOST, "10.10.0.1")
                self.assertEqual(env_config.MAIN_ROUTER_HTTPS_PORT, 9443)
                self.assertEqual(env_config.MAIN_ROUTER_SSH_PORTS, [2222, 5885])
                self.assertEqual(env_config.WEBOS_BASEMENT_MAC, "aa:bb:cc:dd:ee:ff")
                self.assertEqual(env_config.WEATHER_STATION, "KBUF")
                self.assertAlmostEqual(env_config.HOME_LAT, 42.5)

                # Typed fallback getters
                self.assertEqual(env_config.env_str("PROC_FALLBACK", "def"), "from_proc")
                self.assertEqual(env_config.env_str("UNSET_KEY", "def"), "def")
                self.assertEqual(env_config.env_int("BAD_INT", 77), 77)
                self.assertEqual(env_config.env_int("UNSET_INT", 88), 88)
                self.assertEqual(env_config.env_float("BAD_FLOAT", 1.5), 1.5)
                self.assertEqual(env_config.env_float("UNSET_FLOAT", 2.5), 2.5)
                self.assertEqual(env_config.env_list("EMPTY_LIST", ("x", "y")), ["x", "y"])
                self.assertEqual(env_config.env_int_list("BAD_INT_LIST", (1, 2)), [1, 2])
                self.assertEqual(env_config.env_int_list("UNSET_INT_LIST", (9,)), [9])


if __name__ == "__main__":
    unittest.main()
