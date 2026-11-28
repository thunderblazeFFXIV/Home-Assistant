"""Unit tests for home_hub.profile_config and the public hub_profile endpoint."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import home_hub
from home_hub import env_config, profile_config
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


class TestProfileConfig(unittest.IsolatedAsyncioTestCase):
    """Verifies home_hub_profile.json loading, fallback defaults, dashboard feature flags, and public PII scrubbing."""

    def tearDown(self) -> None:
        os.environ.pop("HOME_HUB_PROFILE_PATH", None)
        profile_config.reload_profile()

    def test_empty_defaults_when_profile_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            missing = str(Path(td) / "nonexistent_profile.json")
            with (
                patch.dict(os.environ, {"HOME_HUB_PROFILE_PATH": missing}),
                patch.object(profile_config, "_candidate_profile_paths", return_value=[Path(missing)]),
                patch.multiple(
                    env_config,
                    HOME_LABEL="",
                    HOME_ADDRESS_LABEL="",
                    WEATHER_LOCATION_LABEL="",
                    PRIMARY_CALENDAR_ENTITY="",
                    SCHOOL_CALENDAR_ENTITY="",
                    NOTIFY_TARGET_LABEL="",
                    PRIVACY_AREA_PLACES=(),
                    ENABLED_DASHBOARDS=(),
                    DISABLED_DASHBOARDS=(),
                    SCHOOL_LAT=0.0,
                    SCHOOL_LON=0.0,
                    SHOPPING_DEFAULT_USER="",
                    SHOPPING_DEFAULT_KID="",
                    SHOPPING_PRICE_REGION="",
                ),
            ):
                data = profile_config.reload_profile()
                self.assertEqual(data, {})
                self.assertEqual(profile_config.get_profile(), {})
                self.assertEqual(profile_config.get_loaded_path(), "")

                hh = profile_config.get_household_profile()
                self.assertEqual(hh["assistant_name"], "Home Hub")
                self.assertIn("school", hh["morning_briefing_keywords"])
                self.assertIn("favorites", hh["favorite_playlist_keywords"])
                self.assertEqual(hh["birthdays"], [])

                self.assertEqual(profile_config.get_vehicles_meta(), {})
                self.assertEqual(profile_config.get_remote_rooms(), ((), {}))
                self.assertEqual(profile_config.get_house_profile(), {})

                sch = profile_config.get_school_profile()
                self.assertEqual(sch["school_name"], "Local School")
                self.assertEqual(sch["school_catalog"], {})

                shop = profile_config.get_shopping_profile()
                self.assertGreaterEqual(len(shop["stores"]), 5)
                self.assertEqual(shop["default_user"], "Home")
                self.assertEqual(shop["default_kid"], "Kid")
                self.assertEqual(shop["price_region"], "United States")

    def test_full_profile_loading_feature_flags_and_public_payload(self) -> None:
        """Verify profile normalization, env/profile list merging, disabled>enabled precedence, and VIN/device_id redaction."""
        sample_profile = {
            "household": {
                "name": "Maple Home",
                "assistant_name": "Maple Assist",
                "home_address_label": "100 Main St",
                "weather_location_label": "Springfield",
                "primary_calendar_entity": "calendar.family",
                "primary_calendar_label": "Family",
                "school_calendar_entity": "calendar.school",
                "calendar_overrides": {"calendar.custom": {"label": "Custom"}},
                "morning_briefing_recipients": "Sam and Jordan",
                "morning_briefing_audience": "Sam & Jordan",
                "morning_briefing_keywords": ["Soccer", "Bus"],
                "favorite_playlist_keywords": ["Roadtrip", "Chill"],
                "birthdays": ["06-15", "11-02"],
                "notify_target_label": "Alex iPhone",
                "privacy_area_places": ["Springfield", "Maple"],
            },
            "enabled_dashboards": ["dashboard-calendar", "dashboard-meals", "dashboard-network"],
            "disabled_dashboards": ["dashboard-network"],
            "vehicles": [
                {
                    "id": "ev_primary",
                    "name": "Primary EV",
                    "vin": "5YJTEST0000000001",
                    "device_id": "dev_secret_123",
                    "model_name": "Model Y",
                },
                "skip-non-dict",
            ],
            "remote_rooms": [
                {
                    "id": "living_room",
                    "name": "Living Room",
                    "short": "Living",
                    "tv_entity": "media_player.living_tv",
                    "roku_ip": "192.168.1.60",
                    "soundbar_entity": "media_player.living_sb",
                    "soundbar_remote": "remote.living_sb",
                    "soundbar_passthrough_app": "com.example.hdmi",
                    "wol_macs": "02:aa:bb:cc:dd:01",
                },
                {"id": "living_room", "name": "Duplicate Ignored"},
            ],
            "school": {
                "school_id": "maple_elem",
                "school_name": "Maple Elementary",
                "district": "Springfield USD",
                "latitude": 40.74,
                "longitude": -73.98,
                "school_catalog": {
                    "maple_elem": {"name": "Maple Elementary", "lat": 40.74, "lon": -73.98}
                },
            },
            "shopping": {
                "stores": [
                    {"id": "walmart", "name": "Walmart", "short": "Walmart", "color": "#0ea5e9"},
                    {"id": "local", "name": "Corner Market"},
                ],
                "default_user": "Alex",
                "default_kid": "Sam",
                "price_region": "Northeast US",
            },
            "house": {
                "floors": [{"id": "main", "name": "Main Floor"}],
                "people": [{"id": "alex", "name": "Alex", "entity": "person.alex"}],
            },
        }
        with tempfile.TemporaryDirectory() as td:
            prof_file = Path(td) / "home_hub_profile.json"
            prof_file.write_text(json.dumps(sample_profile), encoding="utf-8")

            with patch.dict(os.environ, {"HOME_HUB_PROFILE_PATH": str(prof_file)}), patch.multiple(
                env_config,
                ENABLED_DASHBOARDS=(),
                DISABLED_DASHBOARDS=(),
                PRIVACY_AREA_PLACES=("Oakville",),
            ):
                loaded = profile_config.reload_profile()
                self.assertEqual(loaded["household"]["name"], "Maple Home")
                self.assertEqual(profile_config.get_loaded_path(), str(prof_file))

                hh = profile_config.get_household_profile()
                self.assertEqual(hh["name"], "Maple Home")
                self.assertEqual(hh["morning_briefing_keywords"], ["soccer", "bus"])
                self.assertEqual(hh["favorite_playlist_keywords"], ["roadtrip", "chill"])
                self.assertEqual(hh["birthdays"], ["06-15", "11-02"])
                self.assertEqual(hh["privacy_area_places"], ["Oakville", "Springfield", "Maple"])

                vehs = profile_config.get_vehicles_meta()
                self.assertIn("ev_primary", vehs)
                self.assertEqual(vehs["ev_primary"]["vin"], "5YJTEST0000000001")

                order, rooms = profile_config.get_remote_rooms()
                self.assertEqual(order, ("living_room",))
                self.assertEqual(rooms["living_room"]["soundbar_entity"], "media_player.living_sb")
                self.assertEqual(rooms["living_room"]["wol_macs"], "02:aa:bb:cc:dd:01")

                sch = profile_config.get_school_profile()
                self.assertEqual(sch["school_id"], "maple_elem")
                self.assertIn("maple_elem", sch["school_catalog"])

                shop = profile_config.get_shopping_profile()
                self.assertEqual(len(shop["stores"]), 2)
                self.assertEqual(shop["default_user"], "Alex")
                self.assertEqual(shop["default_kid"], "Sam")

                self.assertEqual(profile_config.get_house_profile()["floors"][0]["id"], "main")

                # Feature flags: enabled_dashboards keeps lovelace & dashboard-admin, disabled overrides enabled
                all_ids = [
                    "lovelace",
                    "dashboard-calendar",
                    "dashboard-meals",
                    "dashboard-network",
                    "dashboard-vehicles",
                    "dashboard-admin",
                ]
                active = profile_config.get_enabled_dashboard_ids(all_ids)
                self.assertEqual(active, ["lovelace", "dashboard-calendar", "dashboard-meals", "dashboard-admin"])
                self.assertTrue(profile_config.is_dashboard_enabled("dashboard-meals", all_ids))
                self.assertFalse(profile_config.is_dashboard_enabled("dashboard-network", all_ids))
                self.assertFalse(profile_config.is_dashboard_enabled("", all_ids))

                # Public payload strips VIN and device_id
                pub = profile_config.build_public_profile_payload(all_ids)
                self.assertTrue(pub["ok"])
                self.assertTrue(pub["profile_loaded"])
                self.assertNotIn("vin", pub["vehicles"]["ev_primary"])
                self.assertNotIn("device_id", pub["vehicles"]["ev_primary"])
                self.assertIn("dashboard-network", pub["disabled_dashboards"])

    def test_dict_vehicles_and_remote_rooms_and_corrupt_json(self) -> None:
        """Ensure corrupt JSON degrades to empty defaults and both dict- and list-shaped profile schemas are accepted."""
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "bad.json"
            bad.write_text("{corrupt", encoding="utf-8")
            with patch.object(profile_config, "_candidate_profile_paths", return_value=[bad]):
                self.assertEqual(profile_config.reload_profile(), {})

            good = Path(td) / "dict_profile.json"
            good.write_text(
                json.dumps({
                    "vehicles": {"car_a": {"name": "Car A"}},
                    "remote_rooms": {"den": {"name": "Den", "tv_entity": "media_player.den_tv"}},
                }),
                encoding="utf-8",
            )
            with patch.object(profile_config, "_candidate_profile_paths", return_value=[good]):
                profile_config.reload_profile()
                self.assertIn("car_a", profile_config.get_vehicles_meta())
                order, rooms = profile_config.get_remote_rooms()
                self.assertEqual(order, ("den",))
                self.assertEqual(rooms["den"]["tv_entity"], "media_player.den_tv")

    async def test_handle_hub_profile_http_endpoint(self) -> None:
        hass = FakeHomeAssistant()
        resp = await home_hub.handle_hub_profile(hass, FakeRequest({"action": "hub_profile"}))
        self.assertEqual(resp.status, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertIn("household", body)
        self.assertIn("env", body)
        self.assertIn("enabled_dashboards", body)


if __name__ == "__main__":
    unittest.main()
