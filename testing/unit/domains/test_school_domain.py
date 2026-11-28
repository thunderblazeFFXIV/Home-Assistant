"""Unit tests for the School & Bus Tracker orchestrator in home_hub.school.

Covers school-day calendar evaluation and caching, My Ride K-12 token storage,
Cognito password/MFA sync flow, manual run selection and webhook ETA updates,
live SignalR GPS/ETA tracking across AM/PM runs, schedule-based time-window
fallbacks, no-school overrides, and background task registration.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

from home_hub import school
from home_hub.shared import DOMAIN
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeHomeAssistant,
    FakeRequest,
    FakeResponse,
    FakeServices,
    FakeState,
)


# --- Synthetic Bus Runs & Frozen Clock Stubs ---


def _sample_runs() -> list[dict]:
    """Return synthetic AM and PM bus run fixtures with approach and ride geometry."""
    return [
        {
            "run_id": 1792,
            "run_name": "Maple North AM",
            "direction": "am",
            "days": "Mon,Tue,Wed,Thu,Fri",
            "running_days": ["2026-11-25"],
            "bus_number": "Bus 101",
            "raw_bus": "101",
            "driver_name": "Driver A",
            "pickup_time": "7:59 AM",
            "pickup_mins": 479,
            "dropoff_time": "8:20 AM",
            "dropoff_mins": 500,
            "pickup_stop_id": 101,
            "dropoff_stop_id": 19,
            "stop_id": 101,
            "school_stop_id": 19,
            "stop_address": "100 Main St",
            "stop_address_full": "100 Main St, Springfield, NY 10001",
            "stop_lat": 40.712800,
            "stop_lon": -74.006000,
            "school_lat": 40.740000,
            "school_lon": -73.980000,
            "approach_start_time": "7:48 AM",
            "approach_start_mins": 468,
            "approach_geometry": [[40.705, -74.015], [40.709, -74.010], [40.712800, -74.006000]],
            "approach_streets": ["Elm Way", "Birch Ave", "Main St"],
            "approach_street_spans": [[0, "Elm Way"], [1, "Birch Ave"], [2, "Main St"]],
            "approach_miles": 2.25,
            "ride_geometry": [[40.712800, -74.006000], [40.726, -73.993], [40.740000, -73.980000]],
            "ride_streets": ["Main St", "Cedar Rd", "Oak Rd"],
            "ride_street_spans": [[0, "Main St"], [1, "Cedar Rd"], [2, "Oak Rd"]],
            "ride_miles": 4.72,
            "ride_minutes": 20.5,
        },
        {
            "run_id": 1742,
            "run_name": "Maple South PM",
            "direction": "pm",
            "days": "Mon,Tue,Wed,Thu,Fri",
            "running_days": ["2026-11-25"],
            "bus_number": "Bus 102",
            "raw_bus": "102",
            "driver_name": "Driver B",
            "pickup_time": "2:50 PM",
            "pickup_mins": 890,
            "dropoff_time": "3:10 PM",
            "dropoff_mins": 910,
            "pickup_stop_id": 19,
            "dropoff_stop_id": 202,
            "stop_id": 202,
            "school_stop_id": 19,
            "stop_address": "120 Cedar Rd",
            "stop_address_full": "120 Cedar Rd, Springfield 10001",
            "stop_lat": 40.713000,
            "stop_lon": -74.008000,
            "school_lat": 40.740000,
            "school_lon": -73.980000,
            "ride_geometry": [[40.740000, -73.980000], [40.726, -73.993], [40.713000, -74.008000]],
            "ride_streets": ["Oak Rd", "Park Ave", "Cedar Rd"],
            "ride_street_spans": [[0, "Oak Rd"], [1, "Park Ave"], [2, "Cedar Rd"]],
            "ride_miles": 5.18,
            "ride_minutes": 10.0,
            "wait_minutes": 10,
        },
    ]


class _FrozenDateTime(datetime.datetime):
    """Controllable datetime subclass for testing schedule time-window transitions."""
    _now_val: datetime.datetime = datetime.datetime(2026, 11, 25, 7, 55, tzinfo=ZoneInfo("America/New_York"))

    @classmethod
    def now(cls, tz=None):
        return cls._now_val if tz is None else cls._now_val.astimezone(tz)


class TestSchoolDomain(unittest.IsolatedAsyncioTestCase):
    # --- School Calendar & My Ride Sync Commands ---

    async def test_school_day_status_and_store_helpers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sp = str(Path(td) / "school_bus_hub.json")
            school._save_myride_store_tokens(sp, "acc1", "id1", 9999999999)
            self.assertEqual(school._read_myride_store_auth(sp)["myride"]["access_token"], "acc1")
            school._write_last_broadcast_date(sp, "2026-11-25")
            self.assertEqual(school._read_last_broadcast_date(sp), "2026-11-25")

            ny_wed = datetime.datetime(2026, 11, 25, 7, 45, tzinfo=ZoneInfo("America/New_York"))
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("calendar.school", "on", {"message": "No School - Conference", "all_day": True}),
                ],
            )
            hass.services = FakeServices(call_responder=lambda d, s, _x: {"calendar.school": {"events": []}})
            st = await school.async_get_school_day_status(hass, ny_now=ny_wed)
            self.assertFalse(st["is_school_day"])
            self.assertIn("No School", st["no_school_reason"])
            # Cached call returns identical result
            st2 = await school.async_get_school_day_status(hass, ny_now=ny_wed)
            self.assertEqual(st2["is_school_day"], st["is_school_day"])

    async def test_school_hub_commands_and_myride_sync_flow(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("zone.home", "2", {"latitude": 40.7128, "longitude": -74.0060}),
                    FakeState("media_player.downstairs", "idle"),
                    FakeState("tts.google_ai_tts", "ready"),
                ],
                services={"tts": {"speak": object()}},
                clientsession=FakeClientSession(),
            )
            weather_stub = {"current": {"temp_f": 45}, "today": {"high_f": 55, "low_f": 35}}

            with (
                patch.object(school, "_ensure_school_dashboard", AsyncMock()),
                patch.object(school, "_ensure_myride_signalr"),
                patch.object(school, "async_get_unified_weather", AsyncMock(return_value=weather_stub)),
                patch.object(school, "_broadcast_tts_to_speakers", AsyncMock(return_value={"ok": True})),
                patch.object(school, "cognito_password_auth", AsyncMock(side_effect=[
                    {"ChallengeName": "SMS_MFA", "Session": "mfa_s1"},
                    {"AuthenticationResult": {"AccessToken": "at_1", "IdToken": "id_1", "RefreshToken": "rt_1", "ExpiresIn": 3600}},
                ])),
                patch.object(school, "cognito_respond_mfa", AsyncMock(return_value={
                    "AuthenticationResult": {"AccessToken": "at_mfa", "IdToken": "id_mfa", "RefreshToken": "rt_mfa", "ExpiresIn": 3600}
                })),
                patch.object(school, "fetch_user_tenant", AsyncMock(return_value=("tenant-1", "Springfield USD"))),
                patch.object(school, "fetch_students_and_runs", AsyncMock(return_value=(
                    [{"id": 1}], [{"first_name": "Sam", "grade": "3"}, {"first_name": "Jordan", "grade": "3"}],
                    {1792: _sample_runs()[0], 1742: _sample_runs()[1]},
                ))),
                patch.object(school, "fetch_bus_telemetry_fallback", AsyncMock(return_value={})),
                patch.object(school, "async_get_school_day_status", AsyncMock(return_value={
                    "is_school_day": True, "is_weekend": False, "is_calendar_no_school": False,
                    "next_school_day_short": "Thu", "next_school_day_label": "Thursday", "next_school_day_full": "Thursday",
                })),
            ):
                # Quick status endpoints
                r_sr = await school.handle_school_hub(hass, FakeRequest({"cmd": "signalr_status", "wake": "1"}))
                self.assertTrue(r_sr.json()["ok"])
                r_bs = await school.handle_school_hub(hass, FakeRequest({"cmd": "broadcast_status"}))
                self.assertIn("tts.google_ai_tts", r_bs.json()["tts_entities"])
                r_tb = await school.handle_school_hub(hass, FakeRequest({"cmd": "test_broadcast", "msg": "Bus here"}))
                self.assertTrue(r_tb.json()["ok"])

                # save_config, set_progress, webhook_eta, select_run
                r_cfg = await school.handle_school_hub(hass, FakeRequest({"cmd": "save_config", "school_id": "maple_elem", "bus_number": "Bus 101", "myride_email": "p@example.com"}))
                self.assertTrue(r_cfg.json()["action_result"]["ok"])

                r_prog = await school.handle_school_hub(hass, FakeRequest({"cmd": "set_progress", "progress": "85", "run_type": "am_pickup"}))
                self.assertTrue(r_prog.json()["action_result"]["ok"])

                r_wh = await school.handle_school_hub(hass, FakeRequest({"cmd": "webhook_eta", "eta_min": "2", "bus": "Bus 101", "message": "2 min away"}))
                self.assertTrue(r_wh.json()["action_result"]["ok"])

                # myride_sync: MFA challenge -> MFA verify -> direct password auth
                r_mfa1 = await school.handle_school_hub(hass, FakeRequest({"cmd": "myride_sync", "email": "p@example.com", "password": "pw"}))
                self.assertTrue(r_mfa1.json()["action_result"]["mfa_required"])

                r_mfa2 = await school.handle_school_hub(hass, FakeRequest({"cmd": "myride_sync", "mfa_code": "123456"}))
                self.assertTrue(r_mfa2.json()["action_result"]["ok"])
                self.assertEqual(r_mfa2.json()["bus_tracker"]["students_label"], "Sam & Jordan (Grade 3)")

                r_pw = await school.handle_school_hub(hass, FakeRequest({"cmd": "myride_sync", "email": "p@example.com", "password": "pw"}))
                self.assertTrue(r_pw.json()["action_result"]["ok"])

                # select_run manual preview
                r_sel = await school.handle_school_hub(hass, FakeRequest({"cmd": "select_run", "run_id": "1742"}))
                self.assertEqual(r_sel.json()["bus_tracker"]["active_run_id"], 1742)

    # --- Live GPS Tracking & Schedule Fallback Windows ---

    async def test_bus_tracker_time_windows_live_gps_and_no_school(self) -> None:
        from home_hub import env_config

        with tempfile.TemporaryDirectory() as td, patch.multiple(
            env_config,
            TIMEZONE="America/New_York",
            HOME_LAT=40.7128,
            HOME_LON=-74.0060,
            SCHOOL_LAT=40.7400,
            SCHOOL_LON=-73.9800,
        ):
            (Path(td) / ".storage").mkdir()
            store_path = Path(td) / ".storage" / "school_bus_hub.json"
            runs = _sample_runs()
            store_path.write_text(
                json.dumps({
                    "config": {"school_id": "maple_elem"},
                    "myride": {"runs": runs, "last_cloud_poll_at": int(time.time()), "connected": True, "cloud_authenticated": True},
                    "bus_state": {"selected_run_id": "auto"},
                    "route_cache": {},
                    "weather_cache": {},
                }),
                encoding="utf-8",
            )
            hass = FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession())
            ny_tz = ZoneInfo("America/New_York")

            school_day_ok = {
                "is_school_day": True, "is_weekend": False, "is_calendar_no_school": False,
                "next_school_day_short": "Thu", "next_school_day_label": "Thursday", "next_school_day_full": "Thursday",
            }
            no_school_cal = {
                "is_school_day": False, "is_weekend": False, "is_calendar_no_school": True,
                "no_school_reason": "Thanksgiving", "no_school_source": "school",
                "next_school_day_short": "Mon", "next_school_day_label": "Monday", "next_school_day_full": "Monday",
            }

            with (
                patch.object(school, "_ensure_school_dashboard", AsyncMock()),
                patch.object(school, "_ensure_myride_signalr"),
                patch.object(school, "async_get_unified_weather", AsyncMock(return_value={})),
                patch("datetime.datetime", _FrozenDateTime),
            ):
                # 1. Live GPS during AM approach (7:55 AM) with SignalR NewETA
                _FrozenDateTime._now_val = datetime.datetime(2026, 11, 25, 7, 55, tzinfo=ny_tz)
                hass.data.setdefault(DOMAIN, {})["myride_signalr_state"] = {"connected": True}
                hass.data[DOMAIN]["myride_live_buses"] = {
                    "101": {"latitude": 40.709, "longitude": -74.010, "speed_mph": 20, "heading": 135, "received_at": time.time(), "log_ts": time.time(), "visible_run_name": "Maple North AM"}
                }
                hass.data[DOMAIN]["myride_live_etas"] = {
                    "1792_101": {"date_iso": "2026-11-25", "received_at": time.time(), "eta_ts": time.time() + 180, "eta_mins": 481, "eta_time_str": "8:01 AM"}
                }
                with patch.object(school, "async_get_school_day_status", AsyncMock(return_value=school_day_ok)):
                    r_am_gps = await school.handle_school_hub(hass, FakeRequest({"cmd": "status", "live": "1"}))
                    bt = r_am_gps.json()["bus_tracker"]
                    self.assertTrue(bt["has_live_gps"])
                    self.assertEqual(bt["tracking_source"], "live_gps")
                    self.assertEqual(bt["delay_status"], "delayed")

                # 2. Live GPS during AM to_school after pickup stop completed
                hass.data[DOMAIN]["myride_completed_stops"] = {"2026-11-25_1792": {101}}
                with patch.object(school, "async_get_school_day_status", AsyncMock(return_value=school_day_ok)):
                    r_am_sch = await school.handle_school_hub(hass, FakeRequest({"cmd": "status"}))
                    self.assertEqual(r_am_sch.json()["bus_tracker"]["run_type"], "to_school")

                # 3. Live GPS during PM dropoff (3:05 PM)
                _FrozenDateTime._now_val = datetime.datetime(2026, 11, 25, 15, 5, tzinfo=ny_tz)
                hass.data[DOMAIN]["myride_live_buses"]["102"] = {
                    "latitude": 40.726, "longitude": -73.993, "speed_mph": 22, "heading": 300, "received_at": time.time(), "log_ts": time.time(), "visible_run_name": "Maple South PM"
                }
                with patch.object(school, "async_get_school_day_status", AsyncMock(return_value=school_day_ok)):
                    r_pm_gps = await school.handle_school_hub(hass, FakeRequest({"cmd": "status"}))
                    self.assertEqual(r_pm_gps.json()["bus_tracker"]["run_type"], "pm_dropoff")

                # 4. Schedule fallback across key windows (staging 7:30, am_pickup 7:55, to_school 8:10, at_school 11:00, boarding 14:52, pm_dropoff 15:05, completed 16:00, evening 21:00)
                hass.data[DOMAIN]["myride_live_buses"].clear()
                hass.data[DOMAIN]["myride_live_etas"].clear()
                expected_windows = [
                    (7, 30, "live_morning_staging"),
                    (7, 55, "en_route"),
                    (8, 10, "en_route_school"),
                    (11, 0, "at_school"),
                    (14, 52, "boarding"),
                    (15, 5, "en_route"),
                    (16, 0, "completed"),
                    (21, 0, "scheduled"),
                ]
                with patch.object(school, "async_get_school_day_status", AsyncMock(return_value=school_day_ok)):
                    for hh, mm, exp_code in expected_windows:
                        _FrozenDateTime._now_val = datetime.datetime(2026, 11, 25, hh, mm, tzinfo=ny_tz)
                        r_win = await school.handle_school_hub(hass, FakeRequest({"cmd": "status", "init": "1"}))
                        self.assertEqual(r_win.json()["bus_tracker"]["status_code"], exp_code, f"at {hh}:{mm}")

                # 5. Calendar No School day
                _FrozenDateTime._now_val = datetime.datetime(2026, 11, 26, 7, 55, tzinfo=ny_tz)
                with patch.object(school, "async_get_school_day_status", AsyncMock(return_value=no_school_cal)):
                    r_ns = await school.handle_school_hub(hass, FakeRequest({"cmd": "status"}))
                    self.assertEqual(r_ns.json()["bus_tracker"]["status_code"], "no_school")
                    self.assertIn("Thanksgiving", r_ns.json()["bus_tracker"]["status_label"])

            # Background task launchers register cleanly
            school._ensure_myride_signalr(hass)
            school._ensure_school_bus_announcer(hass)
            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)


if __name__ == "__main__":
    unittest.main()
