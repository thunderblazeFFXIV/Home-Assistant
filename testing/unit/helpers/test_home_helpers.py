"""Unit tests for shared home-domain helpers in home_hub.helpers.home_helpers.

Verifies weather WMO/NWS/Open-Meteo parsing, My Ride K-12 timestamp/WKT/SignalR
decoders, school calendar no-school authority rules, Moen faucet temperature
and usage parsers, Roku/Vizio/WoL/soundbar passthrough helpers, per-user theme
store migration and birthday rules, and Assist entity exposure policies.
"""

from __future__ import annotations

import datetime
import unittest
from zoneinfo import ZoneInfo

from home_hub.helpers import home_helpers as hh
from unit.fixtures.sample_payloads import (
    sample_myride_students_payload,
    sample_nws_observation_payload,
    sample_open_meteo_payload,
)

NY_TZ = ZoneInfo("America/New_York")


# --- Weather Observation & Forecast Helpers ---


class TestWeatherHelpers(unittest.TestCase):
    def test_wmo_code_and_hour_formatting(self) -> None:
        self.assertEqual(hh.wmo_code_to_info(0, 1), ("Clear Sky", "☀️"))
        self.assertEqual(hh.wmo_code_to_info(0, 0), ("Clear Night", "🌙"))
        self.assertEqual(hh.wmo_code_to_info(1, 1), ("Mainly Clear", "🌤️"))
        self.assertEqual(hh.wmo_code_to_info(1, 0), ("Mainly Clear", "🌙"))
        self.assertEqual(hh.wmo_code_to_info(95, 1), ("Thunderstorm", "⛈️"))
        self.assertEqual(hh.wmo_code_to_info(999, 1), ("Partly Sunny", "⛅"))

        self.assertEqual(hh.format_hour_12(0), "12 AM")
        self.assertEqual(hh.format_hour_12(7), "7 AM")
        self.assertEqual(hh.format_hour_12(12), "12 PM")
        self.assertEqual(hh.format_hour_12(15), "3 PM")
        self.assertIsNone(hh._celsius_to_fahrenheit("x"))

    def test_parse_nws_observation_and_merge_open_meteo(self) -> None:
        self.assertIsNone(hh.parse_nws_observation("bad"))
        self.assertIsNone(hh.parse_nws_observation({"properties": {}}))

        nws = hh.parse_nws_observation(sample_nws_observation_payload())
        self.assertIsNotNone(nws)
        assert nws is not None
        self.assertEqual(nws["temp_f"], 39.2)
        self.assertEqual(nws["feels_like_f"], 32.9)
        self.assertEqual(nws["humidity"], 68)
        self.assertAlmostEqual(nws["wind_mph"], 9.9, places=1)
        self.assertEqual(nws["condition"], "Mostly Cloudy")

        # Heat index branch when windChill absent
        nws_hi = hh.parse_nws_observation({"properties": {"heatIndex": {"value": 30.0}}})
        self.assertEqual(nws_hi["feels_like_f"], 86.0)

        now_dt = datetime.datetime(2026, 11, 25, 8, 15, tzinfo=NY_TZ)
        merged = hh.parse_open_meteo_and_nws(sample_open_meteo_payload(), nws, now_dt=now_dt)
        self.assertIn("Open-Meteo", merged["station"])
        self.assertEqual(merged["current"]["temp_f"], 39.2)
        self.assertEqual(merged["current"]["condition"], "Mostly Cloudy")
        self.assertEqual(len(merged["hourly"]), 13)
        self.assertEqual(len(merged["hourly_24h"]), 24)
        self.assertEqual(merged["hourly_24h"][0]["label"], "Now")
        self.assertEqual(len(merged["daily"]), 7)
        self.assertEqual(merged["daily"][0]["day_name"], "Today")
        self.assertEqual(merged["daily"][1]["day_name"], "Tomorrow")

        # Without NWS observation uses local forecast label and Open-Meteo values
        om_only = hh.parse_open_meteo_and_nws(sample_open_meteo_payload(), None, now_dt=now_dt)
        self.assertIn("Local Forecast", om_only["station"])
        self.assertEqual(om_only["current"]["temp_f"], 38.4)


# --- My Ride K-12 Bus Telemetry & SignalR Parsers ---


class TestMyRideHelpers(unittest.TestCase):
    def test_field_lookup_and_time_parsing(self) -> None:
        self.assertEqual(hh.myride_get_field({"runId": 5}, "RunId"), 5)
        self.assertEqual(hh.myride_get_field({"RunId": 6}, "runId"), 6)
        self.assertEqual(hh.myride_get_field({}, "runId", 9), 9)
        self.assertEqual(hh.myride_get_field("bad", "runId", 0), 0)

        now_ny = datetime.datetime(2026, 11, 25, 7, 30, tzinfo=NY_TZ)
        # 1900 template timestamp stays in local NY time
        dt_sched, s_sched, m_sched = hh.parse_myride_dt_ny("1900-01-01T07:59:26", NY_TZ, now_ny)
        self.assertEqual(s_sched, "7:59 AM")
        self.assertEqual(m_sched, 479)
        self.assertEqual(dt_sched.year, 2026)

        # Real-date naive SignalR timestamp is interpreted as UTC and converted to NY (EST = UTC-5)
        _, s_utc, m_utc = hh.parse_myride_dt_ny("2026-11-25T13:05:00", NY_TZ, now_ny)
        self.assertEqual(s_utc, "8:05 AM")
        self.assertEqual(m_utc, 485)

        # Explicit Z timezone
        _, s_z, _ = hh.parse_myride_dt_ny("2026-11-25T20:10:00Z", NY_TZ, now_ny)
        self.assertEqual(s_z, "3:10 PM")

        # Fallback HH:MM parser and invalid input
        _, s_fb, m_fb = hh.parse_myride_dt_ny("14:30:10", NY_TZ, now_ny)
        self.assertEqual(s_fb, "2:30 PM")
        self.assertEqual(m_fb, 870)
        self.assertEqual(hh.parse_myride_dt_ny("", NY_TZ, now_ny), (None, "", None))
        self.assertEqual(hh.parse_myride_dt_ny("invalid", NY_TZ, now_ny), (None, "", None))

        # fmt_myride_time rounding at >= 30s and fallback
        self.assertEqual(hh.fmt_myride_time("1900-01-01T07:59:40"), ("8:00 AM", 480))
        self.assertEqual(hh.fmt_myride_time("bad"), ("8:00 AM", 480))

    def test_wkt_linestring_and_students_runs_and_events(self) -> None:
        self.assertEqual(hh.parse_wkt_linestring("POINT (1 2)"), [])
        pts = hh.parse_wkt_linestring("LINESTRING (-73.9 42.7, -73.9 42.7, -73.8 42.8, bad)")
        self.assertEqual(pts, [[42.7, -73.9], [42.8, -73.8]])

        cfg: dict[str, object] = {}
        found, summary, runs = hh.parse_students_and_runs_payload(sample_myride_students_payload(), cfg=cfg)
        self.assertEqual(len(found), 2)
        self.assertEqual(len(summary), 2)
        self.assertEqual(cfg["school_name"], "Maple Elementary")
        self.assertIn(501, runs)
        r501 = runs[501]
        self.assertEqual(r501["direction"], "am")
        self.assertEqual(r501["bus_number"], "Bus 42")
        self.assertEqual(r501["students"], ["StudentA", "StudentB"])
        self.assertEqual(r501["wait_minutes"], 2)
        self.assertIn("I-890", r501["ride_streets"])
        self.assertIn("Birch Ave", r501["approach_streets"])

        # Empty payload returns empty structures
        self.assertEqual(hh.parse_students_and_runs_payload(None), ([], [], {}))

        # Bus REST telemetry & SignalR NewLocation / NewETA events
        recs = hh.parse_bus_telemetry_payload(
            {"assetUniqueId": "42", "latitude": 42.78, "longitude": -73.96, "speed": 25.44, "heading": 180},
            now_ts=1000.0,
        )
        self.assertIn("42", recs)
        self.assertEqual(recs["42"]["speed_mph"], 25.4)

        now_ny = datetime.datetime(2026, 11, 25, 8, 0, tzinfo=NY_TZ)
        loc = hh.parse_new_location_event(
            {"AssetUniqueId": "42", "Latitude": 42.77, "Longitude": -73.94, "Speed": 18.2, "LogTime": "2026-11-25T13:00:00"},
            NY_TZ,
            now_ny,
            2000.0,
        )
        self.assertEqual(loc["vehicle_id"], "42")
        self.assertIsNone(hh.parse_new_location_event({"AssetUniqueId": "42"}, NY_TZ, now_ny, 2000.0))
        self.assertIsNone(
            hh.parse_new_location_event({"AssetUniqueId": "42", "Latitude": "bad", "Longitude": -73}, NY_TZ, now_ny, 2000.0)
        )

        eta = hh.parse_new_eta_event(
            {
                "runId": 501,
                "stopId": 10,
                "eta": "2026-11-25T13:05:00",
                "plannedTime": "2026-11-25T13:00:00",
                "etaStatus": "Late",
            },
            NY_TZ,
            now_ny,
            2000.0,
        )
        self.assertEqual(eta["delay_min"], 5)
        self.assertEqual(eta["eta_time_str"], "8:05 AM")
        self.assertIsNone(hh.parse_new_eta_event({"runId": 501}, NY_TZ, now_ny, 2000.0))


# --- School Calendar Classification ---


class TestSchoolCalendarHelpers(unittest.TestCase):
    def test_expand_calendar_event_dates_all_day_and_timed(self) -> None:
        dates, all_day = hh.expand_calendar_event_dates(
            {"start": {"date": "2026-11-26"}, "end": {"date": "2026-11-28"}},
            NY_TZ,
        )
        self.assertTrue(all_day)
        self.assertEqual(dates, [datetime.date(2026, 11, 26), datetime.date(2026, 11, 27)])

        dates_t, all_day_t = hh.expand_calendar_event_dates(
            {"start": "2026-11-25T08:00:00-05:00", "end": "2026-11-25T11:30:00-05:00"},
            NY_TZ,
        )
        self.assertFalse(all_day_t)
        self.assertEqual(dates_t, [datetime.date(2026, 11, 25)])
        self.assertEqual(hh.expand_calendar_event_dates({}, NY_TZ), ([], False))

    def test_no_school_authority_and_window_classification(self) -> None:
        # calendar.school is authoritative for recesses/holidays; US holidays never trigger no-school
        self.assertTrue(hh.is_no_school_calendar_event("calendar.school", "Thanksgiving Recess", True))
        self.assertTrue(hh.is_no_school_calendar_event("calendar.school", "District Closed", True))
        self.assertTrue(hh.is_no_school_calendar_event("calendar.family", "Snow Day", True, primary_calendar_id="calendar.family"))
        self.assertFalse(hh.is_no_school_calendar_event("calendar.family", "Thanksgiving", True, primary_calendar_id="calendar.family"))
        self.assertFalse(hh.is_no_school_calendar_event("calendar.holidays_in_united_states", "No School", True))
        self.assertTrue(hh.is_special_school_schedule_event("2-Hour Delay"))
        self.assertFalse(hh.is_special_school_schedule_event(""))

        # Wednesday Nov 25: Half Day; Thu-Fri Nov 26-27: Thanksgiving Break -> next school day Mon Nov 30
        cals = {
            "calendar.school": [
                {"summary": "Half Day", "start": "2026-11-25", "end": "2026-11-26"},
                {"summary": "Thanksgiving Break", "start": "2026-11-26", "end": "2026-11-28"},
            ]
        }
        wed = hh.classify_school_calendar_window(cals, datetime.date(2026, 11, 25), NY_TZ)
        self.assertTrue(wed["is_school_day"])
        self.assertEqual(wed["special_schedule"], "Half Day")
        self.assertEqual(wed["next_school_date_iso"], "2026-11-30")

        # Thursday Nov 26: No school due to Thanksgiving Break
        thu = hh.classify_school_calendar_window(cals, datetime.date(2026, 11, 26), NY_TZ)
        self.assertFalse(thu["is_school_day"])
        self.assertTrue(thu["is_calendar_no_school"])
        self.assertEqual(thu["no_school_reason"], "Thanksgiving Break")

        # Saturday Nov 28: Weekend -> next school day Monday Nov 30
        sat = hh.classify_school_calendar_window(cals, datetime.date(2026, 11, 28), NY_TZ)
        self.assertTrue(sat["is_weekend"])
        self.assertEqual(sat["no_school_reason"], "Weekend")
        self.assertEqual(sat["next_school_date_iso"], "2026-11-30")


# --- Moen Faucet, Remote Control, Themes & Assist Exposure ---


class TestMoenAndRemoteHelpers(unittest.TestCase):
    def test_moen_temperature_and_usage(self) -> None:
        self.assertEqual(hh.parse_moen_temperature("cold"), "coldest")
        self.assertEqual(hh.parse_moen_temperature("HOT"), "hottest")
        self.assertEqual(hh.parse_moen_temperature("warm"), "equal")
        self.assertEqual(hh.parse_moen_temperature("104"), 40.0)
        self.assertEqual(hh.parse_moen_temperature("38"), 38.0)
        self.assertEqual(hh.parse_moen_temperature("bad"), "coldest")

        self.assertEqual(hh.moen_c_to_f(25.0), 77.0)
        self.assertIsNone(hh.moen_c_to_f(0.5))
        self.assertIsNone(hh.moen_c_to_f("25"))

        self.assertEqual(hh.parse_moen_daily_usage_liters({"current": {"total": 2_500_000}}), 2.5)
        self.assertEqual(hh.parse_moen_daily_usage_liters({"usage": {"a": 1200, "b": 800}}), 2.0)
        self.assertEqual(hh.parse_moen_daily_usage_liters({"data": [{"volume": 5000}]}), 5.0)
        self.assertEqual(hh.parse_moen_daily_usage_liters([{"total": 1_250_000}]), 1.25)
        self.assertIsNone(hh.parse_moen_daily_usage_liters({}))

    def test_roku_vizio_and_wol_helpers(self) -> None:
        auth = hh.compute_roku_auth_response("test-challenge")
        self.assertEqual(len(auth), 28)

        keys = hh.build_roku_type_keys("Hi!\n", "backspace")
        self.assertEqual(keys, ["Lit_H", "Lit_i", "Lit_%21", "Enter", "Backspace"])
        self.assertEqual(hh.build_roku_type_keys("", "ok"), ["Select"])

        apps = hh.parse_roku_apps_xml(
            '<apps><app id="12" type="appl" version="5.1">Netflix</app><app id="99" type="menu">Settings</app></apps>'
        )
        self.assertEqual(apps, [{"id": "12", "name": "Netflix", "version": "5.1"}])

        self.assertTrue(hh.is_tv_state_active("playing"))
        self.assertFalse(hh.is_tv_state_active("standby"))
        self.assertFalse(hh.is_tv_state_active(None))

        pkts = hh.build_wol_magic_packets(["02:aa:bb:cc:dd:01", "bad-mac", "zz:zz:zz:zz:zz:zz"])
        self.assertEqual(len(pkts), 1)
        self.assertEqual(len(pkts[0][1]), 102)
        self.assertTrue(pkts[0][1].startswith(b"\xff" * 6))

        vkeys = hh.build_vizio_keylist("A\x01", "enter")
        self.assertEqual(
            vkeys,
            [
                {"CODESET": 0, "CODE": 65, "ACTION": "KEYPRESS"},
                {"CODESET": 0, "CODE": 13, "ACTION": "KEYPRESS"},
            ],
        )
        self.assertEqual(hh.build_vizio_keylist("", "back")[0]["CODESET"], 4)
        self.assertEqual(hh.build_vizio_keylist("", "select")[0]["CODESET"], 3)
        self.assertEqual(hh.build_vizio_keylist("", "backspace")[0]["CODE"], 8)

        # Soundbar passthrough & TV input classification helpers
        self.assertIsNone(hh.is_roku_tv_input("", "HDMI-1"))
        self.assertIsNone(hh.is_roku_tv_input(None, "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("HDMI-1", "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("HDMI 1", "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("Stream Soundbar", "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("Stream Soundba", "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("Player 1", "HDMI-1"))
        self.assertTrue(hh.is_roku_tv_input("Family Room Roku", "HDMI-1"))
        self.assertFalse(hh.is_roku_tv_input("HDMI-2", "HDMI-1"))
        self.assertFalse(hh.is_roku_tv_input("SMARTCAST", "HDMI-1"))
        self.assertFalse(hh.is_roku_tv_input("WatchFree+", "HDMI-1"))

        self.assertEqual(
            hh.classify_soundbar_passthrough_state("off", "com.droidlogic.android.tv", "", "com.droidlogic.android.tv"),
            "off",
        )
        self.assertEqual(
            hh.classify_soundbar_passthrough_state("on", "com.droidlogic.android.tv", "", "com.droidlogic.android.tv"),
            "passthrough",
        )
        self.assertEqual(
            hh.classify_soundbar_passthrough_state("on", "", "com.droidlogic.android.tv", "com.droidlogic.android.tv"),
            "passthrough",
        )
        self.assertEqual(
            hh.classify_soundbar_passthrough_state("on", "com.google.android.tvlauncher", "", "com.droidlogic.android.tv"),
            "menu",
        )
        self.assertEqual(
            hh.classify_soundbar_passthrough_state("on", "", "", "com.droidlogic.android.tv"),
            "unknown",
        )

        self.assertEqual(hh.extract_service_entity_ids({"entity_id": "Media_Player.Family_Room_TV"}), ["media_player.family_room_tv"])
        self.assertEqual(
            hh.extract_service_entity_ids({"target": {"entity_id": ["media_player.a", "media_player.a", "media_player.b"]}}),
            ["media_player.a", "media_player.b"],
        )
        self.assertEqual(hh.extract_service_entity_ids(None), [])

    def test_per_user_theme_helpers(self) -> None:
        self.assertEqual(hh.normalize_theme_user_id("AbC-123_xy!@#"), "abc-123_xy")
        self.assertEqual(hh.normalize_theme_user_id(""), "")
        self.assertEqual(hh.normalize_theme_user_id("default"), "")
        self.assertEqual(hh.normalize_theme_user_id("global"), "")
        self.assertEqual(hh.normalize_theme_user_id(None), "")

        entry = hh.normalize_theme_entry({"theme": "Winter!", "garland": False, "user_name": "Alex"}, now_ts=100)
        self.assertEqual(entry["theme"], "winter")
        self.assertFalse(entry["garland"])
        self.assertTrue(entry["particles"])
        self.assertEqual(entry["user_name"], "Alex")
        self.assertEqual(entry["updated_at"], 100)

        # Legacy v1 flat store migrates to v2 with default preserved and users empty
        migrated = hh.normalize_theme_store({"theme": "winter", "garland": False, "particles": True}, now_ts=200)
        self.assertEqual(migrated["schema_version"], 2)
        self.assertEqual(migrated["default"]["theme"], "winter")
        self.assertEqual(migrated["users"], {})

        # v2 store preserves valid user entries and filters reserved/invalid keys
        v2 = hh.normalize_theme_store(
            {
                "schema_version": 2,
                "default": {"theme": "auto"},
                "users": {
                    "u_alex": {"theme": "cyberpunk", "garland": False},
                    "default": {"theme": "winter"},
                    "u_bad": "not-a-dict",
                },
            },
            now_ts=300,
        )
        self.assertEqual(list(v2["users"].keys()), ["u_alex"])
        self.assertEqual(v2["users"]["u_alex"]["theme"], "cyberpunk")

        # Birthday auto-trigger & next-day revert (using configured birthdays)
        b_entry = hh.normalize_theme_entry({"theme": "autumn"}, now_ts=400)
        self.assertTrue(
            hh.apply_birthday_theme_rule(
                b_entry, now_dt=datetime.datetime(2026, 6, 15, 9, 0), now_ts=401, birthdays=["06-15"]
            )
        )
        self.assertEqual(b_entry["theme"], "birthday")
        self.assertEqual(b_entry["pre_birthday_theme"], "autumn")
        self.assertFalse(
            hh.apply_birthday_theme_rule(
                b_entry, now_dt=datetime.datetime(2026, 6, 15, 12, 0), now_ts=402, birthdays=["06-15"]
            )
        )
        self.assertTrue(
            hh.apply_birthday_theme_rule(
                b_entry, now_dt=datetime.datetime(2026, 6, 16, 9, 0), now_ts=403, birthdays=["06-15"]
            )
        )
        self.assertEqual(b_entry["theme"], "autumn")
        self.assertNotIn("auto_birthday_active", b_entry)

    def test_resolve_assist_exposure_targets(self) -> None:
        avail = {
            "lock.front_door_smart_lock",
            "camera.front_door_doorbell",
            "cover.garage_vehicle_1_tesla_frunk",
            "cover.garage_vehicle_2_tesla_windows",
            "script.lock_front_door",
            "script.all_lights_off",
            "sensor.office_printer_black_ink",
            "sensor.brother_custom_ink",
            "sensor.garage_vehicle_1_tesla_battery_level",
            "weather.forecast_home",
            "person.alex",
        }
        policy = hh.resolve_assist_exposure_targets(
            available_entity_ids=avail,
            active_brother_ids={"sensor.office_printer_black_ink", "sensor.brother_custom_ink"},
            lock_and_camera_ids={"lock.front_door_smart_lock", "camera.front_door_doorbell"},
        )
        self.assertIn("lock.front_door_smart_lock", policy["exclude_ids"])
        self.assertIn("camera.front_door_doorbell", policy["exclude_ids"])
        self.assertEqual(
            policy["excluded_covers"],
            ["cover.garage_vehicle_1_tesla_frunk", "cover.garage_vehicle_2_tesla_windows"],
        )
        self.assertEqual(policy["lock_scripts"], ["script.lock_front_door"])
        self.assertIn("sensor.brother_custom_ink", policy["exposed_by_group"]["brother_printer"])
        self.assertIn("sensor.garage_vehicle_1_tesla_battery_level", policy["expose_ids"])
        self.assertIn("weather.forecast_home", policy["expose_ids"])
        self.assertIn("person.alex", policy["expose_ids"])
        self.assertIn("script.all_lights_off", policy["expose_ids"])
        self.assertNotIn("cover.garage_vehicle_1_tesla_frunk", policy["expose_ids"])


if __name__ == "__main__":
    unittest.main()
