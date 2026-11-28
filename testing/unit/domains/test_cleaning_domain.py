"""Unit tests for the dual-Roborock map, zone, and schedule orchestrator in home_hub.cleaning.

Covers binary .rr map extraction and caching, room-name fallback via the
roborock.get_maps service, saved-zone CRUD persistence, live robot setting/
timer/routine controls, local schedule execution with same-minute double-fire
protection, GET data=<json> query transport, smart resume routing, and trait
boolean readers.
"""

from __future__ import annotations

import json
import struct
import tempfile
import unittest
from types import SimpleNamespace

from home_hub import cleaning
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


# --- Synthetic Roborock Map & Coordinator Stubs ---


def _make_fake_rr_bytes() -> bytes:
    """Build a minimal 24x24 uncompressed Roborock .rr binary map containing rooms 19 and 20."""
    w, h = 24, 24
    pix = bytearray(w * h)
    for y in range(4, 20):
        for x in range(4, 12):
            pix[y * w + x] = 20 << 3
        for x in range(13, 20):
            pix[y * w + x] = 19 << 3
    img_hdr = struct.pack("<HHIiiiiii", 2, 28, len(pix), 0, 400, 400, h, w, 0)[:28]
    block = img_hdr + bytes(pix)
    file_hdr = struct.pack("<2sHIHHII", b"RR", 20, len(block), 1, 1, 0, 1)
    return file_hdr + block


class _FakeRoom:
    """Stub representing a Roborock room bounding box with a midpoint helper."""
    def __init__(self, number: int, name: str, x0: float, y0: float, x1: float, y1: float) -> None:
        self.number = number
        self.name = name
        self.x0 = x0
        self.y0 = y0
        self.x1 = x1
        self.y1 = y1

    def point(self) -> SimpleNamespace:
        return SimpleNamespace(x=(self.x0 + self.x1) / 2, y=(self.y0 + self.y1) / 2)


class _FakeMapData:
    """Stub mimicking python-roborock MapData with affine calibration points and obstacles."""
    def __init__(self) -> None:
        self.image = SimpleNamespace(size=SimpleNamespace(x=400, y=400), data=None)
        self.rooms = {
            20: _FakeRoom(20, "kitchen", 20200, 20200, 20600, 21000),
            19: _FakeRoom(19, "family room", 20650, 20200, 21000, 21000),
        }
        self.charger = SimpleNamespace(x=20500, y=20500)
        self.vacuum_position = SimpleNamespace(x=20550, y=20520, a=90)
        self.no_go_areas = [
            SimpleNamespace(x0=20100, y0=20100, x1=20200, y1=20100, x2=20200, y2=20200, x3=20100, y3=20200)
        ]
        self.no_mopping_areas = []

    def calibration(self) -> list[dict]:
        return [
            {"vacuum": {"x": 20000, "y": 20000}, "map": {"x": 0.0, "y": 400.0}},
            {"vacuum": {"x": 21200, "y": 20000}, "map": {"x": 400.0, "y": 400.0}},
            {"vacuum": {"x": 20000, "y": 21200}, "map": {"x": 0.0, "y": 0.0}},
        ]


class TestCleaningDomain(unittest.IsolatedAsyncioTestCase):
    def _setup_hass_with_roborock(self, td: str) -> FakeHomeAssistant:
        """Create a FakeHomeAssistant seeded with a downstairs v1 Roborock coordinator and image entity."""
        hass = FakeHomeAssistant(config_dir=td)
        hass.states.async_set(
            "image.downstairs_roborock_downstairs",
            "2026-11-25T16:00:00",
            {"entity_picture": "/api/image_proxy/image.downstairs_roborock_downstairs?token=abc"},
        )
        hass.states.async_set(
            "image.upstairs_roborock_upstairs",
            "2026-11-25T16:00:00",
            {"entity_picture": "/api/image_proxy/image.upstairs_roborock_upstairs?token=def"},
        )

        rr_bytes = _make_fake_rr_bytes()
        fake_md = _FakeMapData()
        down_coord = SimpleNamespace(
            name="Downstairs Roborock",
            device=SimpleNamespace(
                name="Downstairs Roborock",
                model="roborock.vacuum.a97",
                v1_properties=SimpleNamespace(
                    maps=SimpleNamespace(
                        current_map_data=fake_md,
                        map_content=SimpleNamespace(image_content=rr_bytes, map_data=fake_md),
                    )
                ),
            ),
        )
        hass.config_entries._entries["roborock"] = [
            SimpleNamespace(
                entry_id="rr_entry",
                domain="roborock",
                runtime_data=SimpleNamespace(v1={"d1": down_coord}),
            )
        ]
        # Also attach a fake image entity component to cover image entity lookup & debug
        fake_img_ent = SimpleNamespace(
            map_flag=0,
            map_data=fake_md,
            _cached_image=b"\x89PNG\r\n\x1a\n" + b"\x00" * 80,
        )
        hass.data["entity_components"] = {
            "image": SimpleNamespace(
                get_entity=lambda eid: fake_img_ent if eid == "image.downstairs_roborock_downstairs" else None
            )
        }
        return hass

    # --- Map Extraction, Caching & Saved Zones ---

    async def test_status_map_data_and_debug_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)

            # Debug endpoint
            dbg_res = await cleaning.handle_cleaning_hub(hass, FakeRequest({"cmd": "debug"}))
            dbg = dbg_res.json()
            self.assertTrue(dbg["ok"])
            self.assertEqual(dbg["debug"]["coordinator_count"], 1)

            # Map data endpoint (downstairs has live RR map; upstairs falls back gracefully)
            md_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "map_data", "robot": "downstairs", "force": "1"})
            )
            md = md_res.json()
            self.assertTrue(md["ok"])
            self.assertTrue(md["map"]["available"])
            self.assertEqual(md["map"]["shape_source"], "rr")
            self.assertEqual(md["map"]["width"], 400)
            self.assertIsNotNone(md["map"]["charger"])
            self.assertIsNotNone(md["map"]["vacuum"])
            self.assertEqual(len(md["map"]["no_go_areas"]), 1)
            kitchen = next(r for r in md["map"]["rooms"] if r["id"] == 20)
            self.assertEqual(kitchen["name"], "Kitchen")
            self.assertTrue(kitchen["paths"])

            # Status returns both floors (and exercises cache hit for downstairs)
            st_res = await cleaning.handle_cleaning_hub(hass, FakeRequest({"cmd": "status"}))
            st = st_res.json()
            self.assertTrue(st["ok"])
            self.assertIn("downstairs", st["maps"])
            self.assertIn("upstairs", st["maps"])
            self.assertFalse(st["maps"]["upstairs"]["available"])

    async def test_save_and_delete_zone_persistence_and_validation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)

            # Validation errors
            bad1 = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "save_zone", "robot": "downstairs"}, method="POST", body={})
            )
            self.assertEqual(bad1.status, 400)

            bad2 = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_zone", "robot": "downstairs"},
                    method="POST",
                    body={"name": "Tiny", "rect": [1000, 1000, 1020, 1020]},
                ),
            )
            self.assertEqual(bad2.status, 400)

            # Valid save
            save_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_zone", "robot": "downstairs"},
                    method="POST",
                    body={"name": "Under Dining Table", "rect": [22000, 23000, 25000, 26000], "passes": 2},
                ),
            )
            saved = save_res.json()
            self.assertTrue(saved["ok"])
            self.assertEqual(len(saved["saved_zones"]), 1)
            zid = saved["zone"]["id"]
            self.assertEqual(saved["zone"]["name"], "Under Dining Table")

            # Reload via map_data confirms disk persistence
            md_res = await cleaning.handle_cleaning_hub(hass, FakeRequest({"cmd": "map_data", "robot": "downstairs"}))
            self.assertEqual(len(md_res.json()["saved_zones"]), 1)

            # Delete validation & deletion
            del_bad = await cleaning.handle_cleaning_hub(hass, FakeRequest({"cmd": "delete_zone", "robot": "downstairs"}))
            self.assertEqual(del_bad.status, 400)

            del_ok = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "delete_zone", "robot": "downstairs", "id": zid})
            )
            self.assertTrue(del_ok.json()["ok"])
            self.assertEqual(del_ok.json()["saved_zones"], [])

    async def test_roborock_get_maps_service_and_hass_data_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            # Register roborock.get_maps service response and legacy hass.data["roborock"]
            hass.services.async_register("roborock", "get_maps", lambda *a, **k: None)
            hass.services._call_responder = lambda dom, svc, data: {
                "vacuum.upstairs_roborock": {
                    "maps": [{"flag": 0, "rooms": {"17": "Home Office", "22": "Game Room"}}]
                }
            }
            unnamed_md = _FakeMapData()
            unnamed_md.rooms = {
                17: _FakeRoom(17, "", 20200, 20200, 20600, 20600),
                22: _FakeRoom(22, "", 20650, 20200, 21000, 20600),
            }
            hass.data["roborock"] = {
                "entry1": {
                    "up": SimpleNamespace(
                        name="Upstairs Roborock",
                        device=SimpleNamespace(name="Upstairs", model="a70"),
                        data=unnamed_md,
                    )
                }
            }
            res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "map_data", "robot": "upstairs", "force": "1"})
            )
            body = res.json()
            self.assertTrue(body["ok"])
            self.assertTrue(body["map"]["available"])
            names = {r["id"]: r["name"] for r in body["map"]["rooms"]}
            self.assertEqual(names[17], "Home Office")
            self.assertEqual(names[22], "Game Room")

    # --- Live Robot Settings, Timers, Routines & Local Scheduler ---

    async def test_settings_timers_routines_schedules_and_scheduler_tick(self) -> None:
        from datetime import datetime
        from unittest.mock import patch
        from zoneinfo import ZoneInfo

        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)
            sent_cmds: list[tuple[str, object]] = []
            trait_calls: list[str] = []

            class _FakeCmd:
                async def send(self, method: str, params=None):
                    sent_cmds.append((method, params))
                    if method == "get_carpet_mode":
                        return [{"enable": 1}]
                    if method == "get_carpet_clean_mode":
                        return [{"carpet_clean_mode": 1}]
                    if method == "get_collision_avoid_status":
                        return {"status": 1}
                    if method == "app_get_dryer_setting":
                        return {"status": 1, "on": {"dry_time": 10800}, "off": {"count": 10}}
                    if method == "get_timer":
                        return [["9001", "on", ["0 8 * * 1-5"]]]
                    if method == "get_server_timer":
                        return [["1733544485508", "off", 0]]
                    return ["ok"]

            class _FakeToggleTrait:
                def __init__(self, name: str, on: bool = False) -> None:
                    self._name = name
                    self.is_on = on

                async def enable(self):
                    self.is_on = True
                    trait_calls.append(f"{self._name}:enable")

                async def disable(self):
                    self.is_on = False
                    trait_calls.append(f"{self._name}:disable")

                async def refresh(self):
                    trait_calls.append(f"{self._name}:refresh")

            class _FakeWashMode:
                wash_mode = "smart"
                wash_towel_mode_options = ["smart", "light", "balanced", "deep"]

                async def set_wash_towel_mode(self, mode: str):
                    self.wash_mode = mode
                    trait_calls.append(f"wash:{mode}")

                async def refresh(self):
                    pass

            class _FakeInnerApi:
                async def get_schedules(self, ud, did):
                    return [
                        SimpleNamespace(
                            as_dict=lambda: {
                                "id": 2385360,
                                "cron": "00 9 * * ?",
                                "repeated": True,
                                "enabled": False,
                                "param": {
                                    "params": [
                                        {
                                            "repeat": 1,
                                            "water_box_mode": 202,
                                            "segments": "16,20",
                                            "fan_power": 102,
                                            "mop_mode": 300,
                                            "name": "1733544485508",
                                        }
                                    ]
                                },
                            }
                        )
                    ]

            class _FakeRoutines:
                _device_id = "dev_down"
                _web_api = SimpleNamespace(_web_api=_FakeInnerApi(), _user_data=SimpleNamespace(uid="u1"))

                async def get_routines(self):
                    return [SimpleNamespace(id=42, name="After Dinner", enabled=True)]

                async def execute_routine(self, rid: int):
                    trait_calls.append(f"routine:{rid}")

            v1p = hass.config_entries._entries["roborock"][0].runtime_data.v1["d1"].device.v1_properties
            v1p.command = _FakeCmd()
            v1p.led_status = _FakeToggleTrait("led", False)
            v1p.child_lock = _FakeToggleTrait("child_lock", False)
            v1p.mop_dryer = _FakeToggleTrait("mop_dryer", True)
            v1p.wash_towel_mode = _FakeWashMode()
            v1p.routines = _FakeRoutines()
            v1p.sound_volume = SimpleNamespace(volume=85)
            async def _noop_async():
                return None

            v1p.dnd = SimpleNamespace(
                as_dict=lambda: {"startHour": 22, "startMinute": 0, "endHour": 7, "endMinute": 0, "enabled": 1},
                refresh=_noop_async,
            )
            v1p.valley_electricity_timer = _FakeToggleTrait("valley", False)
            v1p.valley_electricity_timer.as_dict = lambda: {
                "startHour": 23, "startMinute": 0, "endHour": 7, "endMinute": 0, "enabled": 0
            }
            v1p.smart_wash_params = SimpleNamespace(
                as_dict=lambda: {"smartWash": 0, "washInterval": 900}
            )

            # 1. Read live settings, timers & routines
            get_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "settings", "robot": "downstairs"})
            )
            gbody = get_res.json()
            self.assertTrue(gbody["ok"])
            self.assertTrue(gbody["settings"]["carpet_boost"])
            self.assertTrue(gbody["settings"]["mop_dryer_auto"])
            self.assertEqual(gbody["settings"]["mop_dryer_duration"], 10800)
            self.assertEqual(gbody["settings"]["carpet_clean_mode"], "rise")
            self.assertEqual(gbody["settings"]["wash_towel_mode"], "smart")
            self.assertEqual(len(gbody["app_timers"]), 2)
            self.assertEqual(gbody["routines"][0]["name"], "After Dinner")

            # 2. Write each setting type
            for payload in (
                {"setting": "carpet_boost", "value": False},
                {"setting": "carpet_clean_mode", "value": "cross"},
                {"setting": "collision_avoid", "value": False},
                {"setting": "led_status", "value": True},
                {"setting": "child_lock", "value": True},
                {"setting": "sound_volume", "value": 75},
                {"setting": "dock_empty_mode", "value": "balanced"},
                {"setting": "wash_towel_mode", "value": "deep"},
                {"setting": "smart_wash", "by_room": True, "interval_sec": 1200},
                {"setting": "mop_dryer", "value": False},
                {"setting": "mop_dryer_duration", "value": 14400},
                {"setting": "dnd", "enabled": True, "start": "21:30", "end": "06:30"},
                {"setting": "valley_timer", "enabled": True, "start": "23:00", "end": "06:00"},
            ):
                r = await cleaning.handle_cleaning_hub(
                    hass, FakeRequest({"cmd": "set_setting", "robot": "downstairs"}, method="POST", body=payload)
                )
                self.assertTrue(r.json()["ok"], f"Failed setting {payload}: {r.json()}")

            # 3. Toggle, run, and delete app timer & execute routine
            t_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "toggle_app_timer", "robot": "downstairs"},
                    method="POST",
                    body={"id": "1733544485508", "kind": "server", "enabled": True},
                ),
            )
            self.assertTrue(t_res.json()["ok"])

            run_app = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "run_app_timer", "robot": "downstairs"},
                    method="POST",
                    body={"name": "Dining & Kitchen", "room_ids": [16, 20], "passes": 1, "cleaning_mode": "vac_and_mop"},
                ),
            )
            self.assertTrue(run_app.json()["ok"])

            del_app = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "delete_app_timer", "robot": "downstairs"},
                    method="POST",
                    body={"id": "1733544485508", "kind": "server"},
                ),
            )
            self.assertTrue(del_app.json()["ok"])

            rt_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest({"cmd": "run_routine", "robot": "downstairs"}, method="POST", body={"id": 42}),
            )
            self.assertTrue(rt_res.json()["ok"])
            self.assertIn("routine:42", trait_calls)

            # 4. Schedule CRUD + Run Now + Background Scheduler Tick
            # Save a zone first for zone schedule test
            z_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_zone", "robot": "downstairs"},
                    method="POST",
                    body={"name": "Kitchen Island", "rect": [22000, 22000, 24000, 24000], "passes": 1},
                ),
            )
            zid = z_res.json()["zone"]["id"]

            # Save room schedule & zone schedule
            s1_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_schedule", "robot": "downstairs"},
                    method="POST",
                    body={
                        "name": "Morning Kitchen",
                        "time": "09:30",
                        "days": [3],  # Wednesday (2026-11-25 is Wednesday!)
                        "target_type": "rooms",
                        "room_ids": [20, 16],
                        "passes": 2,
                        "cleaning_mode": "vac_and_mop",
                    },
                ),
            )
            self.assertTrue(s1_res.json()["ok"])
            s1_id = s1_res.json()["schedule"]["id"]

            s2_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_schedule", "robot": "downstairs"},
                    method="POST",
                    body={
                        "name": "Island Zone",
                        "time": "12:00",
                        "days": [3],
                        "target_type": "zones",
                        "zone_ids": [zid],
                        "passes": 1,
                    },
                ),
            )
            self.assertTrue(s2_res.json()["ok"])
            s2_id = s2_res.json()["schedule"]["id"]

            # Run zone schedule immediately
            run_z = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "run_schedule", "robot": "downstairs", "id": s2_id})
            )
            self.assertTrue(run_z.json()["ok"])

            # Fire background scheduler tick on Wednesday 2026-11-25 at 09:30 NY time
            fake_now = datetime(2026, 11, 25, 9, 30, tzinfo=ZoneInfo("America/New_York"))
            with patch("home_hub.cleaning.now_ny", return_value=fake_now):
                fired_count = await cleaning._run_scheduler_tick(hass)
                self.assertEqual(fired_count, 1)
                # Second tick same minute must NOT double-fire
                fired_again = await cleaning._run_scheduler_tick(hass)
                self.assertEqual(fired_again, 0)

            # Toggle & delete schedule
            tog = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "toggle_schedule", "robot": "downstairs", "id": s1_id})
            )
            self.assertFalse(tog.json()["schedule"]["enabled"])
            d_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "delete_schedule", "robot": "downstairs", "id": s1_id})
            )
            self.assertEqual(len(d_res.json()["schedules"]), 1)

            # Verify GET `data=<json>` query-param transport (used live when HomeHubStatusView routes GET only)
            get_set = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {
                        "cmd": "set_setting",
                        "robot": "downstairs",
                        "data": json.dumps({"setting": "carpet_boost", "value": False}),
                    },
                    method="GET",
                ),
            )
            self.assertTrue(get_set.json()["ok"])
            self.assertIn(("set_carpet_mode", [{"enable": 0, "current_integral": 1000, "current_high": 500, "current_low": 1000, "stall_time": 10}]), sent_cmds)

            get_tog = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest(
                    {
                        "cmd": "toggle_app_timer",
                        "robot": "downstairs",
                        "data": json.dumps({"id": "1733544485508", "kind": "server", "enabled": True}),
                    },
                    method="GET",
                ),
            )
            self.assertTrue(get_tog.json()["ok"])
            self.assertIn(("upd_server_timer", [["1733544485508", "on"]]), sent_cmds)

            # Verify smart cmd=resume picks resume_segment_clean / resume_zoned_clean / vacuum.start
            v1p.status = SimpleNamespace(in_cleaning=3)
            r_seg = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "resume", "robot": "downstairs"}, method="GET")
            )
            self.assertTrue(r_seg.json()["ok"])
            self.assertEqual(r_seg.json()["method"], "resume_segment_clean")
            self.assertIn(("resume_segment_clean", None), sent_cmds)

            v1p.status = SimpleNamespace(in_cleaning=2)
            r_zone = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "resume", "robot": "downstairs"}, method="GET")
            )
            self.assertTrue(r_zone.json()["ok"])
            self.assertEqual(r_zone.json()["method"], "resume_zoned_clean")
            self.assertIn(("resume_zoned_clean", None), sent_cmds)

            v1p.status = SimpleNamespace(in_cleaning=1)
            r_full = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "resume", "robot": "downstairs"}, method="GET")
            )
            self.assertTrue(r_full.json()["ok"])
            self.assertEqual(r_full.json()["method"], "vacuum.start")

    def test_read_trait_bool_handles_property_callable_and_missing(self) -> None:
        self.assertIsNone(cleaning._read_trait_bool(None))
        self.assertIsNone(cleaning._read_trait_bool(SimpleNamespace()))
        self.assertIs(cleaning._read_trait_bool(SimpleNamespace(is_on=True)), True)
        self.assertIs(cleaning._read_trait_bool(SimpleNamespace(is_on=False)), False)
        self.assertIs(cleaning._read_trait_bool(SimpleNamespace(is_on=lambda: True)), True)
        self.assertIs(cleaning._read_trait_bool(SimpleNamespace(is_on=lambda: False)), False)

    async def test_live_map_refresh_throttling_backoff_and_live_image(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)
            png_v1 = b"\x89PNG\r\n\x1a\n" + b"A" * 100
            png_v2 = b"\x89PNG\r\n\x1a\n" + b"B" * 100

            fake_md = _FakeMapData()
            refresh_calls = {"count": 0, "fail": False}

            class _FakeMapContent:
                def __init__(self) -> None:
                    self.map_data = fake_md
                    self.image_content = png_v1

                async def refresh(self) -> None:
                    refresh_calls["count"] += 1
                    if refresh_calls["fail"]:
                        raise RuntimeError("cloud rate limit")
                    self.map_data.vacuum_position = SimpleNamespace(x=20800, y=20700, a=45)
                    self.image_content = png_v2

            mc = _FakeMapContent()
            up_coord = SimpleNamespace(
                name="Upstairs Roborock",
                device=SimpleNamespace(
                    name="Upstairs Roborock",
                    model="roborock.vacuum.a70",
                    v1_properties=SimpleNamespace(map_content=mc),
                ),
            )
            hass.config_entries._entries["roborock"][0].runtime_data.v1["u1"] = up_coord

            # 1. Idle robot -> does NOT call map_content.refresh(), still serves pose & live_image
            hass.states.async_set("vacuum.upstairs_roborock", "docked")
            hass.states.async_set("sensor.upstairs_roborock_status", "charging")
            hass.states.async_set("binary_sensor.upstairs_roborock_cleaning", "off")
            idle_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_map", "robot": "upstairs"})
            )
            idle_body = idle_res.json()
            self.assertTrue(idle_body["ok"])
            self.assertFalse(idle_body["active"])
            self.assertFalse(idle_body["refreshed"])
            self.assertEqual(refresh_calls["count"], 0)
            self.assertEqual(idle_body["image_seq"], 1)

            # 2. Active cleaning -> calls map_content.refresh(), bumps image_seq, serves PNG via live_image
            hass.states.async_set("vacuum.upstairs_roborock", "cleaning")
            hass.states.async_set("sensor.upstairs_roborock_status", "segment_cleaning")
            hass.states.async_set("binary_sensor.upstairs_roborock_cleaning", "on")
            act_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_map", "robot": "upstairs"})
            )
            act_body = act_res.json()
            self.assertTrue(act_body["ok"])
            self.assertTrue(act_body["active"])
            self.assertTrue(act_body["refreshed"])
            self.assertEqual(refresh_calls["count"], 1)
            self.assertEqual(act_body["image_seq"], 2)
            self.assertIn("cmd=live_image", act_body["image_url"])
            self.assertIsNotNone(act_body["vacuum"])
            self.assertIn("heading_svg", act_body["vacuum"])

            img_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_image", "robot": "upstairs"})
            )
            self.assertEqual(img_res.status, 200)
            self.assertEqual(img_res.body, png_v2)

            # 3. Immediate second call is throttled (no duplicate refresh within LIVE_MAP_MIN_INTERVAL_SEC)
            throt_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_map", "robot": "upstairs"})
            )
            self.assertFalse(throt_res.json()["refreshed"])
            self.assertEqual(refresh_calls["count"], 1)

            # 4. Refresh failure triggers clean backoff instead of crashing
            cleaning._get_live_state(hass, "upstairs")["last_refresh_ts"] = 0.0
            refresh_calls["fail"] = True
            err_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_map", "robot": "upstairs"})
            )
            err_body = err_res.json()
            self.assertTrue(err_body["ok"])
            self.assertFalse(err_body["refreshed"])
            self.assertTrue(err_body["backoff"])
            self.assertEqual(refresh_calls["count"], 2)

            # While backed off, subsequent non-forced calls do not hammer refresh()
            back_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "live_map", "robot": "upstairs"})
            )
            self.assertTrue(back_res.json()["backoff"])
            self.assertEqual(refresh_calls["count"], 2)

    async def test_drain_water_capability_gating_dock_safety_and_rpc_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)
            sent: list[str] = []

            class _FakeCmd:
                async def send(self, method: str, params=None):
                    sent.append(method)
                    return ["ok"]

            down_v1p = hass.config_entries._entries["roborock"][0].runtime_data.v1["d1"].device.v1_properties
            down_v1p.device_features = SimpleNamespace(
                is_left_water_drain_supported=True,
                is_pumping_water_supported=True,
                is_hot_wash_towel_supported=True,
            )
            down_v1p.command = _FakeCmd()

            up_coord = SimpleNamespace(
                name="Upstairs Roborock",
                device=SimpleNamespace(
                    name="Upstairs Roborock",
                    model="roborock.vacuum.a70",
                    v1_properties=SimpleNamespace(
                        device_features=SimpleNamespace(
                            is_left_water_drain_supported=False,
                            is_pumping_water_supported=False,
                            is_hot_wash_towel_supported=False,
                        ),
                        command=_FakeCmd(),
                    ),
                ),
            )
            hass.config_entries._entries["roborock"][0].runtime_data.v1["u1"] = up_coord

            # Status reports hardware capability flags accurately for both floors
            st_res = await cleaning.handle_cleaning_hub(hass, FakeRequest({"cmd": "status"}))
            caps = st_res.json()["capabilities"]
            self.assertTrue(caps["downstairs"]["can_drain_water"])
            self.assertFalse(caps["upstairs"]["can_drain_water"])

            # Unsupported robot (upstairs) is rejected cleanly with 400
            up_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "drain_water", "robot": "upstairs"})
            )
            self.assertEqual(up_res.status, 400)
            self.assertEqual(sent, [])

            # Active/cleaning robot (downstairs) is rejected with 400 until docked
            hass.states.async_set("vacuum.downstairs_roborock", "cleaning")
            hass.states.async_set("binary_sensor.downstairs_roborock_cleaning", "on")
            busy_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "drain_water", "robot": "downstairs"})
            )
            self.assertEqual(busy_res.status, 400)
            self.assertEqual(sent, [])

            # Docked downstairs robot dispatches app_empty_rinse_tank_water cleanly
            hass.states.async_set("vacuum.downstairs_roborock", "docked")
            hass.states.async_set("sensor.downstairs_roborock_status", "charging")
            hass.states.async_set("binary_sensor.downstairs_roborock_cleaning", "off")
            ok_res = await cleaning.handle_cleaning_hub(
                hass, FakeRequest({"cmd": "drain_water", "robot": "downstairs"})
            )
            ok_body = ok_res.json()
            self.assertTrue(ok_body["ok"])
            self.assertEqual(ok_body["command"], "app_empty_rinse_tank_water")
            self.assertEqual(sent, ["app_empty_rinse_tank_water"])

    async def test_silent_auto_redock_toggle_mutes_redocks_and_restores_volume(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = self._setup_hass_with_roborock(td)
            hass.states.async_set("number.upstairs_roborock_volume", "85.0")
            hass.states.async_set("vacuum.upstairs_roborock", "idle")
            hass.states.async_set("sensor.upstairs_roborock_status", "charger_disconnected")
            hass.states.async_set("binary_sensor.upstairs_roborock_charging", "off")
            hass.states.async_set("binary_sensor.upstairs_roborock_cleaning", "off")
            hass.states.async_set("sensor.upstairs_roborock_vacuum_error", "charging_error")

            # Enable Silent Auto-Redock -> saves 85%, mutes to 0%, and immediately redocks
            on_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest({"cmd": "set_dock_guard", "robot": "upstairs", "enabled": "true"}),
            )
            on_body = on_res.json()
            self.assertTrue(on_body["ok"])
            self.assertTrue(on_body["dock_guard"]["upstairs"]["enabled"])
            self.assertEqual(on_body["dock_guard"]["upstairs"]["saved_volume"], 85)
            self.assertEqual(on_body["dock_guard"]["upstairs"]["redock_count"], 1)

            calls = hass.services.calls
            self.assertTrue(
                any(d == "number" and s == "set_value" and p.get("value") == 0 for d, s, p, *_ in calls)
            )
            self.assertTrue(
                any(d == "vacuum" and s == "return_to_base" and p.get("entity_id") == "vacuum.upstairs_roborock" for d, s, p, *_ in calls)
            )

            # Immediate tick is throttled by cooldown
            self.assertEqual(await cleaning._run_dock_guard_tick(hass), 0)

            # After cooldown elapses and still disconnected, redocks again nonstop
            hass.data["home_hub"]["cleaning_dock_guard_runtime"]["upstairs"] = 0.0
            self.assertEqual(await cleaning._run_dock_guard_tick(hass), 1)

            # Once charging on dock, tick does nothing
            hass.data["home_hub"]["cleaning_dock_guard_runtime"]["upstairs"] = 0.0
            hass.states.async_set("vacuum.upstairs_roborock", "docked")
            hass.states.async_set("sensor.upstairs_roborock_status", "charging")
            hass.states.async_set("binary_sensor.upstairs_roborock_charging", "on")
            hass.states.async_set("sensor.upstairs_roborock_vacuum_error", "none")
            self.assertEqual(await cleaning._run_dock_guard_tick(hass), 0)

            # Disable Silent Auto-Redock -> restores saved volume (85%)
            off_res = await cleaning.handle_cleaning_hub(
                hass,
                FakeRequest({"cmd": "set_dock_guard", "robot": "upstairs", "enabled": "false"}),
            )
            self.assertTrue(off_res.json()["ok"])
            self.assertFalse(off_res.json()["dock_guard"]["upstairs"]["enabled"])
            self.assertTrue(
                any(d == "number" and s == "set_value" and p.get("value") == 85 for d, s, p, *_ in hass.services.calls)
            )


if __name__ == "__main__":
    unittest.main()
