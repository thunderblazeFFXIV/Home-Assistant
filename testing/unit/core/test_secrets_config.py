"""Unit tests for home_hub.secrets_config."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from home_hub import secrets_config
from unit.fixtures.ha_stubs import FakeHomeAssistant


class TestSecretsConfig(unittest.TestCase):
    """Covers secrets.yaml path resolution, malformed-YAML regex fallback, and BOM-free in-place upserts."""

    def test_resolve_secrets_path_precedence(self) -> None:
        """Verify precedence: explicit sec_path > hass.config.path('secrets.yaml') > HOME_HUB_SECRETS_PATH."""
        with tempfile.TemporaryDirectory() as td:
            explicit = Path(td) / "explicit.yaml"
            hass = FakeHomeAssistant(config_dir=td)
            self.assertEqual(secrets_config.resolve_secrets_path(hass=hass, sec_path=explicit), explicit)
            self.assertEqual(secrets_config.resolve_secrets_path(hass=hass), Path(td) / "secrets.yaml")

            env_path = Path(td) / "env_sec.yaml"
            with patch.dict(os.environ, {"HOME_HUB_SECRETS_PATH": str(env_path)}, clear=False):
                self.assertEqual(secrets_config.resolve_secrets_path(), env_path)

            # Broken hass.config.path falls through cleanly
            bad_hass = type("BadHass", (), {"config": None})()
            with patch.dict(os.environ, {"HOME_HUB_SECRETS_PATH": str(env_path)}, clear=False):
                self.assertEqual(secrets_config.resolve_secrets_path(hass=bad_hass), env_path)

    def test_load_and_get_secret_yaml_and_regex_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sec = Path(td) / "secrets.yaml"
            sec.write_text(
                'sonarqube_api_key: "sqa_test_token"\n'
                "pihole_password: 'pw123'\n"
                "empty_key:\n",
                encoding="utf-8",
            )
            loaded = secrets_config.load_secrets_sync(sec_path=sec)
            self.assertEqual(loaded["sonarqube_api_key"], "sqa_test_token")
            self.assertEqual(loaded["pihole_password"], "pw123")
            self.assertEqual(loaded["empty_key"], "")
            self.assertEqual(secrets_config.get_secret_sync("sonarqube_api_key", sec_path=sec), "sqa_test_token")
            self.assertEqual(secrets_config.get_secret_sync("missing_key", "fallback", sec_path=sec), "fallback")

            # Unclosed quote forces regex fallback parser
            broken = Path(td) / "broken_secrets.yaml"
            broken.write_text(
                "# comment\n"
                "not_a_valid_line\n"
                'token_a: "unclosed_val\n'
                'token_b: "quoted_val"\n'
                "token_c: bare_val # trailing note\n",
                encoding="utf-8",
            )
            fb = secrets_config.load_secrets_sync(sec_path=broken)
            self.assertEqual(fb["token_a"], "unclosed_val")
            self.assertEqual(fb["token_b"], "quoted_val")
            self.assertEqual(fb["token_c"], "bare_val")

            # Missing file returns {}
            self.assertEqual(secrets_config.load_secrets_sync(sec_path=Path(td) / "missing.yaml"), {})

    def test_upsert_secrets_sync_updates_in_place_appends_and_escapes(self) -> None:
        """Ensure upserts write UTF-8 without BOM, escape YAML metacharacters, and never duplicate section headers."""
        with tempfile.TemporaryDirectory() as td:
            sec = Path(td) / "secrets.yaml"
            # Empty updates should not create file
            secrets_config.upsert_secrets_sync({}, sec_path=sec)
            self.assertFalse(sec.exists())

            # Create new file with section comment and special characters
            secrets_config.upsert_secrets_sync(
                {"api_key": 'a"b\\c\nd', "empty_val": None},
                sec_path=sec,
                section_comment="Security Scanner",
            )
            raw_bytes = sec.read_bytes()
            self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"), "Must write UTF-8 without BOM")
            txt = raw_bytes.decode("utf-8")
            self.assertIn("# Security Scanner", txt)
            self.assertIn('api_key: "a\\"b\\\\c\\nd"', txt)

            # Update existing key in-place and append another key without duplicating section header
            secrets_config.upsert_secrets_sync(
                {"api_key": "updated_token", "second_key": "val2"},
                sec_path=sec,
                section_comment="# Security Scanner",
            )
            txt2 = sec.read_text(encoding="utf-8")
            self.assertEqual(txt2.count("# Security Scanner"), 1)
            reloaded = secrets_config.load_secrets_sync(sec_path=sec)
            self.assertEqual(reloaded["api_key"], "updated_token")
            self.assertEqual(reloaded["second_key"], "val2")


if __name__ == "__main__":
    unittest.main()
