"""Unit tests for home_hub.shared."""

from __future__ import annotations

import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from home_hub import shared
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeState


class TestSharedPureHelpers(unittest.TestCase):
    """Covers synchronous storage I/O, migration precedence, notify normalization, and geo/unit helpers."""

    def test_now_ny_and_domain_data(self) -> None:
        dt = shared.now_ny()
        self.assertIsNotNone(dt.tzinfo)
        hass = FakeHomeAssistant()
        bucket = shared.get_domain_data(hass)
        bucket["k"] = 1
        self.assertIs(shared.get_domain_data(hass), bucket)

    def test_storage_json_sync_roundtrip_and_fallbacks(self) -> None:
        """Verify atomic temp-file writes preserve prior state on os.replace failure and clean up .tmp artifacts."""
        with tempfile.TemporaryDirectory() as td:
            fp = os.path.join(td, "nested", "store.json")
            self.assertEqual(shared.load_storage_json_sync(fp, lambda: {"default": True}), {"default": True})
            shared.save_storage_json_sync(fp, {"items": [1, 2]})
            self.assertFalse(Path(fp).read_bytes().startswith(b"\xef\xbb\xbf"))
            self.assertEqual(shared.load_storage_json_sync(fp, dict), {"items": [1, 2]})
            # Atomic write leaves no leftover .tmp files
            leftover_tmps = [p.name for p in Path(td, "nested").iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftover_tmps, [])

            # Atomic write failure preserves existing file and cleans up .tmp
            with patch("home_hub.shared.os.replace", side_effect=OSError("disk full")):
                shared.save_storage_json_sync(fp, {"corrupted": True})
                with self.assertRaises(OSError):
                    shared.save_storage_json_sync(fp, {"corrupted": True}, raise_on_error=True)
            self.assertEqual(shared.load_storage_json_sync(fp, dict), {"items": [1, 2]})
            leftover_tmps_after = [p.name for p in Path(td, "nested").iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftover_tmps_after, [])

            # Corrupt JSON falls back to default_factory
            Path(fp).write_text("{bad json", encoding="utf-8")
            self.assertEqual(shared.load_storage_json_sync(fp, lambda: ["fb"]), ["fb"])

    def test_hub_storage_prefix_and_legacy_fallback(self) -> None:
        """Verify 3-tier read precedence: canonical .storage/home_hub.<name> > legacy .storage/<name> > explicit legacy_paths."""
        self.assertEqual(shared.hub_storage_filename("demo.json"), "home_hub.demo.json")
        self.assertEqual(shared.hub_storage_filename("home_hub.demo.json"), "home_hub.demo.json")
        self.assertEqual(shared.hub_storage_filename(""), "home_hub.data.json")

        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            prefixed = shared.hub_storage_path(hass, "favorites.json")
            self.assertTrue(prefixed.endswith(os.path.join(".storage", "home_hub.favorites.json")))

            # 1. Explicit legacy_paths fallback (e.g. /config/favorites.json)
            root_legacy = os.path.join(td, "favorites.json")
            Path(root_legacy).write_text('{"src": "root"}', encoding="utf-8")
            self.assertEqual(
                shared.load_storage_json_sync(prefixed, dict, legacy_paths=(root_legacy,)),
                {"src": "root"},
            )

            # 2. Auto unprefixed .storage/<name> takes precedence over root legacy
            storage_legacy = os.path.join(td, ".storage", "favorites.json")
            os.makedirs(os.path.dirname(storage_legacy), exist_ok=True)
            Path(storage_legacy).write_text('{"src": "storage_legacy"}', encoding="utf-8")
            self.assertEqual(
                shared.load_storage_json_sync(prefixed, dict, legacy_paths=(root_legacy,)),
                {"src": "storage_legacy"},
            )

            # 3. Canonical prefixed store takes precedence over all legacy paths
            shared.save_storage_json_sync(prefixed, {"src": "prefixed"})
            self.assertEqual(
                shared.load_storage_json_sync(prefixed, dict, legacy_paths=(root_legacy,)),
                {"src": "prefixed"},
            )

    def test_normalize_notify_services(self) -> None:
        from home_hub import env_config

        with patch.object(env_config, "NOTIFY_SERVICES", ()):
            self.assertEqual(shared._normalize_notify_services(None), [])
            hass_auto = FakeHomeAssistant(
                services={"notify": {"mobile_app_parent_a": object(), "mobile_app_parent_b": object(), "persistent_notification": object()}}
            )
            self.assertEqual(
                shared._normalize_notify_services(None, hass=hass_auto),
                ["mobile_app_parent_a", "mobile_app_parent_b"],
            )
        with patch.object(env_config, "NOTIFY_SERVICES", ("mobile_app_alex", "notify.mobile_app_sam")):
            self.assertEqual(
                shared._normalize_notify_services(None),
                ["mobile_app_alex", "mobile_app_sam"],
            )
        self.assertEqual(
            shared._normalize_notify_services("notify.phone_a, phone_b, notify.phone_a"),
            ["phone_a", "phone_b"],
        )
        self.assertEqual(
            shared._normalize_notify_services(["notify.dev1", " ", "dev2"]),
            ["dev1", "dev2"],
        )

    def test_geo_unit_and_timestamp_conversions(self) -> None:
        # Haversine distance (0 for identical, ~3 miles between two sample points)
        self.assertAlmostEqual(shared._haversine_miles(40.7128, -74.0060, 40.7128, -74.0060), 0.0, places=5)
        dist = shared._haversine_miles(40.7128, -74.0060, 40.7500, -73.9800)
        self.assertTrue(2.5 < dist < 3.5)

        # Heading to cardinal
        self.assertEqual(shared._heading_to_cardinal(0), "N")
        self.assertEqual(shared._heading_to_cardinal(90), "E")
        self.assertEqual(shared._heading_to_cardinal(225), "SW")
        self.assertEqual(shared._heading_to_cardinal(359), "N")
        self.assertEqual(shared._heading_to_cardinal("bad"), "")

        # C to F and bar to PSI
        self.assertEqual(shared._c_to_f(0), 32.0)
        self.assertEqual(shared._c_to_f(20), 68.0)
        self.assertIsNone(shared._c_to_f("hot"))
        self.assertEqual(shared._bar_to_psi(2.9), 42.1)
        self.assertIsNone(shared._bar_to_psi(0))
        self.assertIsNone(shared._bar_to_psi("bad"))

        # ISO epoch parsing (valid, nanosecond precision, zero-time, pre-2000, invalid)
        self.assertIsNone(shared._parse_iso_epoch(None))
        self.assertIsNone(shared._parse_iso_epoch(""))
        self.assertIsNone(shared._parse_iso_epoch("0001-01-01T00:00:00Z"))
        self.assertIsNone(shared._parse_iso_epoch("1999-12-31T23:59:59Z"))
        self.assertIsNone(shared._parse_iso_epoch("not-a-date"))
        ts = shared._parse_iso_epoch("2026-11-25T12:00:00.123456789Z")
        self.assertIsInstance(ts, int)
        self.assertGreater(ts, 1700000000)
        ts_offset = shared._parse_iso_epoch("2026-11-25 12:00:00+00:00")
        self.assertEqual(ts, ts_offset)

    def test_get_local_ip_uses_udp_socket(self) -> None:
        mock_sock = MagicMock()
        mock_sock.getsockname.return_value = ("192.168.1.52", 54321)
        with patch("home_hub.shared.socket.socket", return_value=mock_sock):
            ip = shared._get_local_ip("192.168.1.1")
        self.assertEqual(ip, "192.168.1.52")
        mock_sock.connect.assert_called_once_with(("192.168.1.1", 8060))
        mock_sock.close.assert_called_once()


class TestSharedAsyncHelpers(unittest.IsolatedAsyncioTestCase):
    """Covers pooled aiohttp sessions, async storage wrappers, and multi-tier TTS speaker broadcasts."""

    async def test_async_storage_and_pooled_session(self) -> None:
        sentinel_session = object()
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td, clientsession=sentinel_session)
            async with shared._pooled_session(hass) as s:
                self.assertIs(s, sentinel_session)
            # Legacy unprefixed .storage/demo.json is read automatically before migration
            legacy_demo = Path(td) / ".storage" / "demo.json"
            legacy_demo.parent.mkdir(parents=True, exist_ok=True)
            legacy_demo.write_text('{"legacy": true}', encoding="utf-8")
            self.assertEqual(await shared.async_load_storage_json(hass, "demo.json", dict), {"legacy": True})

            # Saving writes atomically to domain-prefixed .storage/home_hub.demo.json
            await shared.async_save_storage_json(hass, "demo.json", {"ok": True})
            self.assertTrue((Path(td) / ".storage" / "home_hub.demo.json").is_file())
            loaded = await shared.async_load_storage_json(hass, "demo.json", dict)
            self.assertEqual(loaded, {"ok": True})

    async def test_broadcast_tts_all_fallback_paths(self) -> None:
        """Verify 4-tier TTS fallback cascade: tts.speak -> cloud_say -> generic *_say -> play_media tts_audio URL."""
        # 1. Preferred tts.speak with tts.google_ai_tts (adds sulafat voice options)
        hass1 = FakeHomeAssistant(
            states=[
                FakeState("tts.piper", "ready"),
                FakeState("tts.google_ai_tts", "ready"),
            ],
            services={"tts": {"speak": object()}},
        )
        res1 = await shared._broadcast_tts_to_speakers(hass1, "media_player.kitchen", "Bus is here")
        self.assertTrue(res1["ok"])
        self.assertIn("tts.google_ai_tts", res1["method"])
        dom, svc, data, blocking = hass1.services.calls[0]
        self.assertEqual((dom, svc, blocking), ("tts", "speak", True))
        self.assertEqual(data["options"]["voice"], "sulafat")

        # 2. Named legacy service (cloud_say)
        hass2 = FakeHomeAssistant(services={"tts": {"cloud_say": object()}})
        res2 = await shared._broadcast_tts_to_speakers(hass2, "media_player.kitchen", "Hello")
        self.assertEqual(res2["method"], "tts.cloud_say")

        # 3. Generic *_say fallback
        hass3 = FakeHomeAssistant(services={"tts": {"custom_engine_say": object()}})
        res3 = await shared._broadcast_tts_to_speakers(hass3, "media_player.kitchen", "Hi")
        self.assertEqual(res3["method"], "tts.custom_engine_say")

        # 4. Final media_player.play_media fallback using tts_audio endpoint
        hass4 = FakeHomeAssistant(services={})
        with patch.object(shared, "_get_local_ip", return_value="192.168.1.52"):
            res4 = await shared._broadcast_tts_to_speakers(hass4, "media_player.kitchen", "Alert!")
        self.assertEqual(res4["method"], "media_player.play_media (tts_audio)")
        self.assertIn("action=tts_audio", hass4.services.calls[0][2]["media_content_id"])


if __name__ == "__main__":
    unittest.main()
