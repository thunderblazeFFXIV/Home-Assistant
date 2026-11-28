"""Unit tests for cross-cutting home operations in home_hub.home_ops.

Covers morning briefing generation (no-school skip, AI task vs. template
fallback, speaker fallback, custom text, MP3 replay), house-map overrides,
Google Calendar sync and automation reload, device/entity/area/floor/category
registry hygiene, light-group creation, Nest motion diagnostics, Gemini Assist
exposure setup, per-user theme isolation with birthday auto-triggers, and TTS
audio proxying.
"""

from __future__ import annotations

import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import home_ops
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeRequest,
    FakeResponse,
    FakeServices,
    FakeState,
)


# --- Registry & Assist Pipeline Stubs ---


class _SimpleRegistry:
    """Generic in-memory stand-in for HA device, area, floor, label, and category registries."""
    def __init__(self, items: dict[str, object] | None = None, *, kind: str = "generic") -> None:
        self._items = dict(items or {})
        self.devices = self._items
        self._kind = kind
        self.updates: list[tuple] = []
        self._counter = 0

    def async_get_floor(self, fid: str):
        return self._items.get(fid)

    def async_get_area(self, aid: str):
        return self._items.get(aid)

    def async_get_label(self, lid: str):
        return self._items.get(lid)

    def async_get(self, key: str):
        return self._items.get(key)

    def async_list_labels(self):
        return list(self._items.values())

    def async_list_categories(self, *, scope: str):
        return [c for c in self._items.values() if getattr(c, "scope", scope) == scope]

    def async_create(self, **kw):
        self._counter += 1
        name = kw.get("name", f"item_{self._counter}")
        slug = name.lower().replace(" ", "_").replace(":", "").replace("&", "").replace("-", "_")
        if "scope" in kw:
            obj = types.SimpleNamespace(category_id=f"cat_{self._counter}", name=name, icon=kw.get("icon"), scope=kw["scope"])
            self._items[obj.category_id] = obj
            return obj
        obj = types.SimpleNamespace(label_id=slug, name=name, icon=kw.get("icon"), color=kw.get("color"))
        self._items[obj.label_id] = obj
        return obj

    def async_update(self, key: str | None = None, **kw):
        if key is None and "category_id" in kw:
            key = kw["category_id"]
        self.updates.append((key, kw))
        obj = self._items.get(key)
        if obj is not None:
            for k, v in kw.items():
                setattr(obj, k, v)
        return obj

    def async_update_device(self, dev_id: str, **kw):
        return self.async_update(dev_id, **kw)


class _FakePipelineStore:
    """In-memory stand-in for HA's Assist pipeline storage collection."""
    def __init__(self, items: list[dict] | None = None) -> None:
        self._items = list(items or [])
        self._preferred = None

    def async_items(self):
        return list(self._items)

    async def async_create_item(self, params: dict):
        item = {"id": "pipe_gem_1", **params}
        self._items.append(item)
        return item

    async def async_update_item(self, item_id: str, params: dict):
        for i, it in enumerate(self._items):
            if it["id"] == item_id:
                self._items[i] = {"id": item_id, **params}
                return self._items[i]
        return {"id": item_id, **params}

    def async_set_preferred_item(self, item_id: str):
        self._preferred = item_id

    def async_get_preferred_item(self):
        return self._preferred


class TestHomeOpsDomain(unittest.IsolatedAsyncioTestCase):
    # --- Morning Briefing, House Map & Calendar Sync ---

    async def test_morning_briefing_ai_fallback_no_school_custom_and_replay(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            (Path(td) / "tts").mkdir()
            (Path(td) / "tts" / "clip.mp3").write_bytes(b"ID3")

            school_payload = {
                "weather": {
                    "current": {"temp_f": 42, "condition": "Partly Cloudy"},
                    "today": {"high_f": 55, "low_f": 34, "condition": "Partly Cloudy"},
                    "outfit_advisor": [{"title": "Light Jacket", "detail": "Chilly morning"}],
                },
                "bus_tracker": {"active_stop_time": "7:59 AM"},
            }

            # 1. No School day skips briefing
            def cal_no_school(dom: str, svc: str, _data: dict):
                if dom == "calendar" and svc == "get_events":
                    return {"calendar.school": {"events": [{"summary": "No School - Conference Day", "start": "2026-11-25"}]}}
                return None

            hass_ns = FakeHomeAssistant(
                config_dir=td,
                states=[FakeState("calendar.school", "on")],
                clientsession=FakeClientSession(responses=[FakeResponse(status=200, json_data=school_payload)]),
            )
            hass_ns.services = FakeServices(call_responder=cal_no_school)
            res_ns = await home_ops._run_morning_family_briefing(hass_ns, dry_run=False)
            self.assertTrue(res_ns["skipped_no_school"])
            self.assertFalse(res_ns["spoken"])

            # 2. School day with AI Task + TTS speak + history persistence
            def svc_ai(dom: str, svc: str, _data: dict):
                if dom == "calendar" and svc == "get_events":
                    return {
                        "calendar.school": {"events": [{"summary": "Half Day Dismissal", "start": "2026-11-25T11:30:00"}]},
                        "calendar.family": {
                            "events": [
                                {"summary": "Adult Dentist", "start": "2026-11-25T14:00:00"},
                                {"summary": "Sam Soccer", "start": "2026-11-25"},
                            ]
                        },
                    }
                if dom == "ai_task" and svc == "generate_data":
                    return {"data": "Good morning Sam and Jordan! Wear a jacket today."}
                return None

            hass_ok = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("calendar.school", "off"),
                    FakeState("calendar.family", "off"),
                    FakeState("ai_task.google_ai_task", "ready"),
                    FakeState("media_player.master_bedroom", "unavailable"),
                    FakeState("media_player.master_bedroom_display", "idle"),
                ],
                clientsession=FakeClientSession(
                    responses=[
                        FakeResponse(status=200, json_data=school_payload),
                        FakeResponse(status=200, json_data=school_payload),
                    ]
                ),
            )
            hass_ok.services = FakeServices(call_responder=svc_ai)

            hh_prof = {
                "morning_briefing_recipients": "Sam and Jordan",
                "morning_briefing_audience": "Sam and Jordan",
                "morning_briefing_keywords": ["sam", "jordan", "soccer", "school"],
                "primary_calendar_entity": "calendar.family",
                "school_calendar_entity": "calendar.school",
                "birthdays": ["06-15"],
            }
            with patch.object(home_ops.profile_config, "get_household_profile", return_value=hh_prof):
                res_ai = await home_ops._run_morning_family_briefing(hass_ok, dry_run=False)
                self.assertTrue(res_ai["ok"])
                self.assertTrue(res_ai["used_ai"])
                self.assertTrue(res_ai["spoken"])
                self.assertTrue((Path(td) / ".storage" / "home_hub.morning_briefing_history.json").is_file())

                # 3. Fallback template when AI returns empty & dry_run via HTTP handler
                hass_ok.services = FakeServices(call_responder=lambda d, s, _x: {} if d == "ai_task" else None)
                r_dry = await home_ops.handle_morning_briefing(hass_ok, FakeRequest({"dry_run": "1"}))
                self.assertFalse(r_dry.json()["used_ai"])
                self.assertIn("Sam and Jordan", r_dry.json()["briefing_text"])

            # 4. custom_text & replay_file (with master_bedroom fallback -> master_bedroom_display + 404)
            r_cust = await home_ops.handle_morning_briefing(
                hass_ok, FakeRequest({"custom_text": "Time for dinner", "media_player": "media_player.master_bedroom"})
            )
            self.assertEqual(r_cust.json()["media_player"], "media_player.master_bedroom_display")

            r_rep = await home_ops.handle_morning_briefing(
                hass_ok, FakeRequest({"replay_file": "clip.mp3", "media_player": "media_player.master_bedroom"})
            )
            self.assertTrue(r_rep.json()["ok"])
            self.assertTrue((Path(td) / "www" / "morning_briefing_replay.mp3").is_file())

            r_miss = await home_ops.handle_morning_briefing(hass_ok, FakeRequest({"replay_file": "nope.mp3"}))
            self.assertEqual(r_miss.status, 404)

    async def test_house_map_calendar_sync_and_reload_automations(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            ent_reg = FakeEntityRegistry([
                FakeEntityEntry("calendar.stale_google", platform="google"),
                FakeEntityEntry("calendar.family", platform="google", disabled_by="user", name="Old"),
                FakeEntityEntry("calendar.holidays_in_united_states", platform="google", name="US"),
                FakeEntityEntry("automation.fans_off", labels={"ceiling_fans"}),
            ])
            cat_reg = _SimpleRegistry()
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("light.laundry_room_light", "on"),
                    FakeState("calendar.holidays_in_united_states", "off", {"friendly_name": "Holidays"}),
                    FakeState("automation.fans_off", "on", {"id": "ceiling_fans_weekday_off", "friendly_name": "Fans Off"}),
                    FakeState("calendar.household", "off", {"message": "Trash"}),
                ],
                config_entries={"google": [types.SimpleNamespace(entry_id="g1", domain="google")]},
                entity_registry=ent_reg,
            )
            hass._category_registry = cat_reg

            with (
                patch.object(home_ops, "_ensure_house_map_dashboard", AsyncMock()),
                patch("home_hub.home_ops.asyncio.sleep", AsyncMock()),
            ):
                r1 = await home_ops.handle_house_map(hass, FakeRequest({"ensure_dash": "1", "cmd": "set_person_room", "person": "alex", "room": "office"}))
                self.assertEqual(r1.json()["house_map"]["overrides"]["alex"], "office")

                r2 = await home_ops.handle_house_map(hass, FakeRequest({"cmd": "set_person_room", "person": "alex", "room": "auto"}))
                self.assertNotIn("alex", r2.json()["house_map"]["overrides"])

                r3 = await home_ops.handle_house_map(hass, FakeRequest({"cmd": "test_leviton"}))
                self.assertTrue(r3.json()["leviton_test"]["ok"])

                r4 = await home_ops.handle_house_map(hass, FakeRequest({"cmd": "reset_all"}))
                self.assertEqual(r4.json()["house_map"]["overrides"], {})

                rcal = await home_ops.handle_calendar_sync(hass, FakeRequest({"do_reload": "1", "enable": "1", "prune": "1"}))
                cbody = rcal.json()
                self.assertIn("calendar.stale_google", cbody["pruned"])
                self.assertIn("calendar.family", cbody["enabled_now"])

                rrel = await home_ops.handle_reload_automations(hass, FakeRequest({}))
                self.assertTrue(rrel.json()["ok"])
                self.assertNotIn("ceiling_fans", ent_reg.async_get("automation.fans_off").labels)

    # --- Device Metadata, Light Groups & Registry Polish ---

    async def test_sync_device_metadata_light_groups_nest_categorize_and_polish(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ce_list = [
                types.SimpleNamespace(entry_id="ce_tp", domain="tplink", title="TP"),
                types.SimpleNamespace(entry_id="ce_viz", domain="vizio", title="Vizio"),
                types.SimpleNamespace(entry_id="ce_rk", domain="roku", title="Roku"),
                types.SimpleNamespace(entry_id="ce_rb", domain="roborock", title="Roborock"),
                types.SimpleNamespace(entry_id="ce_vs", domain="vesync", title="VeSync"),
                types.SimpleNamespace(entry_id="ce_md", domain="midea", title="Midea"),
                types.SimpleNamespace(entry_id="ce_br", domain="brother", title="Brother"),
                types.SimpleNamespace(entry_id="ce_ma", domain="mobile_app", title="iPhone"),
                types.SimpleNamespace(entry_id="ce_twc", domain="tesla_wall_connector", title="TWC"),
                types.SimpleNamespace(entry_id="ce_tf", domain="tesla_fleet", title="Tesla"),
                types.SimpleNamespace(entry_id="ce_mt", domain="matter", title="Matter"),
                types.SimpleNamespace(entry_id="ce_ns", domain="nest", title="Nest", state="loaded", data={"topic_name": "t", "subscription_name": "s"}, runtime_data=types.SimpleNamespace(subscriber=object())),
                types.SimpleNamespace(entry_id="ce_cs", domain="cast", title="Cast"),
                types.SimpleNamespace(entry_id="ce_mus", domain="music_assistant", title="MA"),
            ]
            devices = {
                "6560a14f5b2dd0cccc880ff2380f66fb": types.SimpleNamespace(id="6560a14f5b2dd0cccc880ff2380f66fb", name="Guest Bedroom Roku", name_by_user=None, primary_config_entry="ce_rk", area_id="bedroom", labels=set(), disabled_by=None),
                "d_tp": types.SimpleNamespace(id="d_tp", name="Kitchen Light", name_by_user=None, primary_config_entry="ce_tp", area_id=None, labels=set(), disabled_by=None),
                "d_viz": types.SimpleNamespace(id="d_viz", name="Master Bedroom TV", name_by_user=None, primary_config_entry="ce_viz", area_id=None, labels=set(), disabled_by=None),
                "d_rb": types.SimpleNamespace(id="d_rb", name="Downstairs Roborock", name_by_user=None, primary_config_entry="ce_rb", area_id=None, labels=set(), disabled_by=None),
                "d_vs": types.SimpleNamespace(id="d_vs", name="Girls Bathroom Humidifier", name_by_user=None, primary_config_entry="ce_vs", area_id=None, labels=set(), disabled_by=None),
                "d_md": types.SimpleNamespace(id="d_md", name="Basement Dehumidifier", name_by_user=None, primary_config_entry="ce_md", area_id=None, labels=set(), disabled_by=None),
                "d_br": types.SimpleNamespace(id="d_br", name="MFC-J1260W", name_by_user=None, primary_config_entry="ce_br", area_id=None, labels=set(), disabled_by=None),
                "d_ma": types.SimpleNamespace(id="d_ma", name="Phone", name_by_user=None, primary_config_entry="ce_ma", area_id=None, labels=set(), disabled_by=None),
                "d_twc": types.SimpleNamespace(id="d_twc", name="Wall Connector", name_by_user=None, primary_config_entry="ce_twc", area_id=None, labels=set(), disabled_by=None),
                "d_tf1": types.SimpleNamespace(id="d_tf1", name="Powerwall", name_by_user=None, primary_config_entry="ce_tf", area_id=None, labels=set(), disabled_by=None),
                "d_tf2": types.SimpleNamespace(id="d_tf2", name="Model Y", name_by_user=None, primary_config_entry="ce_tf", area_id=None, labels=set(), disabled_by=None),
                "d_mt1": types.SimpleNamespace(id="d_mt1", name="Aqara U100 Lock", name_by_user=None, primary_config_entry="ce_mt", area_id=None, labels=set(), disabled_by=None),
                "cd94b6af716440fb765787e481f61f1d": types.SimpleNamespace(id="cd94b6af716440fb765787e481f61f1d", name="Aqara Smart Lock U400", name_by_user=None, primary_config_entry="ce_mt", area_id=None, labels=set(), disabled_by=None),
                "d_mt2": types.SimpleNamespace(id="d_mt2", name="Aqara Hub M2", name_by_user=None, primary_config_entry="ce_mt", area_id=None, labels=set(), disabled_by=None),
                "d_ns1": types.SimpleNamespace(id="d_ns1", name="Front Doorbell", name_by_user=None, primary_config_entry="ce_ns", area_id=None, labels=set(), disabled_by=None),
                "d_ns2": types.SimpleNamespace(id="d_ns2", name="Kitchen", name_by_user=None, primary_config_entry="ce_ns", area_id=None, labels=set(), disabled_by=None),
                "d_cs1": types.SimpleNamespace(id="d_cs1", name="Downstairs", name_by_user=None, primary_config_entry="ce_cs", area_id=None, labels={"tvs"}, disabled_by=None),
                "d_cs2": types.SimpleNamespace(id="d_cs2", name="Living Room Display", name_by_user=None, primary_config_entry="ce_cs", area_id=None, labels=set(), disabled_by=None),
                "d_cs3": types.SimpleNamespace(id="d_cs3", name="Playroom Speaker", name_by_user=None, primary_config_entry="ce_cs", area_id=None, labels=set(), disabled_by=None),
                "d_cs4": types.SimpleNamespace(id="d_cs4", name="Basement UN6955ZUF", name_by_user=None, primary_config_entry="ce_cs", area_id=None, labels=set(), disabled_by=None),
                "d_mus": types.SimpleNamespace(id="d_mus", name="Office Mirror", name_by_user=None, primary_config_entry="ce_mus", area_id=None, labels=set(), disabled_by=None),
            }
            ent_reg = FakeEntityRegistry([
                FakeEntityEntry("camera.laundry_room_laundry_room_camera", device_id="d_ns1"),
                FakeEntityEntry("media_player.whole_house"),
                FakeEntityEntry("light.family_room_ceiling_lights", config_entry_id="grp_1"),
                FakeEntityEntry("calendar.school"),
                FakeEntityEntry("automation.lights_sync_backyard_lights"),
                FakeEntityEntry("script.all_lights_off"),
                FakeEntityEntry("script.remote_launch_netflix"),
                FakeEntityEntry("script.remote_playroom_power"),
                FakeEntityEntry("script.remote_nav_ok"),
                FakeEntityEntry("input_select.active_roku"),
            ])
            dev_reg = _SimpleRegistry(devices)
            lbl_reg = _SimpleRegistry({"shower_fans": types.SimpleNamespace(label_id="shower_fans", name="Shower Fans", icon=None)})
            area_reg = _SimpleRegistry({
                "family_room": types.SimpleNamespace(area_id="family_room", icon=None, aliases=set(), floor_id="downstairs"),
                "downstairs_hallway": types.SimpleNamespace(area_id="downstairs_hallway", icon=None, aliases=set(), floor_id="downstairs"),
                "front_door": types.SimpleNamespace(area_id="front_door", icon=None, aliases=set(), floor_id=None),
            })
            floor_reg = _SimpleRegistry({
                "upstairs": types.SimpleNamespace(floor_id="upstairs", icon=None, aliases=set()),
                "downstairs": types.SimpleNamespace(floor_id="downstairs", icon=None, aliases=set()),
            })
            cat_reg = _SimpleRegistry()

            ce_map: dict[str, list] = {}
            for ce in ce_list:
                ce_map.setdefault(ce.domain, []).append(ce)
            ce_map["group"] = [types.SimpleNamespace(entry_id="grp_1", domain="group", title="Family Room Ceiling Lights")]

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("event.front_door_motion", "2026-11-25", {"event_type": "motion"}),
                    FakeState("light.driveway_light", "off"),
                    FakeState("sun.sun", "below_horizon"),
                    FakeState("light.family_room_ceiling_lights", "on"),
                ],
                config_entries=ce_map,
                entity_registry=ent_reg,
            )
            hass._device_registry = dev_reg
            hass._label_registry = lbl_reg
            hass._area_registry = area_reg
            hass._floor_registry = floor_reg
            hass._category_registry = cat_reg

            # Setup config entry flow fake for handle_setup_light_groups
            step_state = {"calls": 0}
            async def fake_init(_domain, **_kw):
                return {"flow_id": "f1", "type": "menu"}
            async def fake_cfg(_fid, data):
                if "next_step_id" in data:
                    return {"flow_id": "f1", "type": "form"}
                step_state["calls"] += 1
                if step_state["calls"] == 1:
                    return {"type": "create_entry", "result": types.SimpleNamespace(entry_id="grp_new")}
                return {"type": "abort", "errors": {"base": "dup"}}
            hass.config_entries.flow = types.SimpleNamespace(async_init=fake_init, async_configure=fake_cfg, async_abort=lambda _f: None)

            r_dm = await home_ops.handle_sync_device_metadata(hass, FakeRequest({}))
            self.assertTrue(r_dm.json()["ok"])
            self.assertGreater(r_dm.json()["updated_devices_count"], 10)
            self.assertNotIn("tvs", devices["d_cs1"].labels)
            self.assertEqual(devices["d_md"].area_id, "basement")
            self.assertIn("dehumidifiers", devices["d_md"].labels)

            with patch("home_hub.home_ops.asyncio.sleep", AsyncMock()):
                r_lg = await home_ops.handle_setup_light_groups(hass, FakeRequest({}))
            self.assertEqual(len(r_lg.json()["groups"]), 3)

            r_nest = await home_ops.handle_check_nest_motion(hass, FakeRequest({}))
            self.assertEqual(len(r_nest.json()["nest_entries"]), 1)

            r_cat = await home_ops.handle_categorize_automations(hass, FakeRequest({}))
            self.assertEqual(r_cat.json()["updated_count"], 1)

            r_pol = await home_ops.handle_polish_ha_registries(hass, FakeRequest({}))
            self.assertTrue(r_pol.json()["ok"])
            self.assertGreater(r_pol.json()["counts"]["script_categories"], 0)

    # --- Gemini Assist Setup, Per-User Themes & TTS Proxy ---

    async def test_gemini_setup_theme_hub_and_tts_audio(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            ent_reg = FakeEntityRegistry([
                FakeEntityEntry("sensor.brother_ink", platform="brother"),
                FakeEntityEntry("sensor.office_printer_black_ink", platform="brother"),
                FakeEntityEntry("sensor.office_printer_cyan_ink", platform="brother"),
                FakeEntityEntry("sensor.office_printer_uptime", platform="brother", disabled_by="integration"),
                FakeEntityEntry("sensor.garage_vehicle_1_tesla_battery_level", platform="tesla_fleet"),
                FakeEntityEntry("sensor.front_yard_powerwall_percentage_charged", platform="tesla_fleet"),
                FakeEntityEntry("cover.garage_vehicle_1_tesla_frunk", platform="tesla_fleet"),
                FakeEntityEntry("cover.garage_vehicle_2_tesla_trunk", platform="tesla_fleet"),
                FakeEntityEntry("weather.forecast_home", platform="nws"),
                FakeEntityEntry("calendar.mealie_dinner", platform="mealie"),
                FakeEntityEntry("person.alex", platform="person"),
                FakeEntityEntry("script.all_lights_off", platform="script"),
                FakeEntityEntry("sensor.front_door_lock_battery", platform="matter"),
                FakeEntityEntry("lock.front_door"),
                FakeEntityEntry("script.lock_front_door"),
                FakeEntityEntry("script.lock_all_doors"),
                FakeEntityEntry("switch.master_bedroom_fan"),
            ])
            sub_conv = types.SimpleNamespace(subentry_type="conversation", title="Gemini", data={"prompt": "old", "llm_hass_api": []})
            gem_ce = types.SimpleNamespace(entry_id="gem1", domain="google_generative_ai_conversation", title="Gemini", state="loaded", reason=None, subentries={"s1": sub_conv})
            ipp_ce = types.SimpleNamespace(entry_id="ipp1", domain="ipp", title="IPP")
            pstore = _FakePipelineStore()
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("sensor.brother_ink", "80", {"unit_of_measurement": "%"}),
                    FakeState("camera.front_door", "idle"),
                    FakeState("stt.google_ai_stt", "ready"),
                    FakeState("tts.google_ai_tts", "ready"),
                    FakeState("conversation.google_ai_conversation", "ready"),
                ],
                config_entries={"google_generative_ai_conversation": [gem_ce], "ipp": [ipp_ce]},
                entity_registry=ent_reg,
                clientsession=FakeClientSession(
                    responses=[FakeResponse(status=200, raw_bytes=b"MP3DATA"), FakeResponse(status=500)]
                ),
            )
            hass._area_registry = _SimpleRegistry({"front_door": types.SimpleNamespace(area_id="front_door", floor_id=None)})
            hass._floor_registry = _SimpleRegistry({"downstairs": types.SimpleNamespace(floor_id="downstairs", aliases=set())})
            hass.data["assist_pipeline"] = types.SimpleNamespace(pipeline_store=pstore)
            hass.data["_stt_entities"] = {"stt.google_ai_stt": types.SimpleNamespace(supported_languages=["en-US"])}
            hass.data["_tts_entities"] = {
                "tts.google_ai_tts": types.SimpleNamespace(
                    supported_languages=["en-US"],
                    async_get_supported_voices=lambda _l: [types.SimpleNamespace(voice_id="sulafat", name="Sulafat")],
                )
            }
            hass.services = FakeServices(call_responder=lambda d, s, _x: {"response": {"speech": "72F"}} if d == "conversation" else None)

            with patch("home_hub.home_ops.asyncio.sleep", AsyncMock()):
                r_cfg = await home_ops.handle_gemini_setup(hass, FakeRequest({"cmd": "configure", "test": "1"}))
            gbody = r_cfg.json()
            self.assertTrue(gbody["ok"])
            self.assertEqual(gbody["preferred_pipeline_id"], "pipe_gem_1")
            self.assertFalse(gbody["lock_and_camera_exposed"]["lock.front_door"])
            self.assertFalse(gbody["security_covers_exposed"]["cover.garage_vehicle_1_tesla_frunk"])
            self.assertFalse(gbody["security_covers_exposed"]["cover.garage_vehicle_2_tesla_trunk"])
            self.assertTrue(gbody["lock_only_scripts_exposed"]["script.lock_front_door"])
            self.assertTrue(gbody["lock_only_scripts_exposed"]["script.lock_all_doors"])
            self.assertTrue(gbody["printer_exposed"]["sensor.brother_ink"])
            self.assertTrue(gbody["printer_exposed"]["sensor.office_printer_black_ink"])
            self.assertTrue(gbody["printer_exposed"]["sensor.office_printer_cyan_ink"])
            self.assertNotIn("sensor.office_printer_uptime", gbody["printer_exposed"])
            self.assertEqual(gbody["exposed_groups_summary"]["tesla_vehicles"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["powerwall_solar"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["weather"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["calendars_meals"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["presence"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["whole_home_scripts"], {"exposed": 1, "total": 1})
            self.assertEqual(gbody["exposed_groups_summary"]["lock_batteries"], {"exposed": 1, "total": 1})
            self.assertIn("Home Weather", ent_reg.async_get("weather.forecast_home").aliases)

            r_ipp = await home_ops.handle_gemini_setup(hass, FakeRequest({"cmd": "remove_ipp"}))
            self.assertIn("ipp1", hass.config_entries.removed)

            # Theme hub: set + auto birthday trigger + auto birthday revert
            with (
                patch.object(home_ops, "_ensure_global_theme_extra_module", return_value="ok"),
                patch.object(home_ops.profile_config, "get_household_profile", return_value={"birthdays": ["06-15"]}),
                patch.object(home_ops, "now_ny", return_value=home_ops.datetime.datetime(2026, 6, 15, 10, 0)),
            ):
                r_bday = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_bday.json()["theme_config"]["theme"], "birthday")

            with (
                patch.object(home_ops, "_ensure_global_theme_extra_module", return_value="ok"),
                patch.object(home_ops.profile_config, "get_household_profile", return_value={"birthdays": ["06-15"]}),
                patch.object(home_ops, "now_ny", return_value=home_ops.datetime.datetime(2026, 6, 16, 10, 0)),
            ):
                r_rev = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_rev.json()["theme_config"]["theme"], "auto")

            # Admin-configured user birthday triggers confetti even with empty profile birthdays,
            # and immediately reverts if removed on the same day.
            with (
                patch.object(home_ops, "_ensure_global_theme_extra_module", return_value="ok"),
                patch.object(home_ops.profile_config, "get_household_profile", return_value={"birthdays": []}),
                patch.object(home_ops.admin, "async_get_configured_birthdays", AsyncMock(return_value=["08-19"])),
                patch.object(home_ops, "now_ny", return_value=home_ops.datetime.datetime(2026, 8, 19, 9, 0)),
            ):
                r_adm_bday = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_adm_bday.json()["theme_config"]["theme"], "birthday")
                self.assertEqual(r_adm_bday.json()["theme_config"]["birthdays"], ["08-19"])

            with (
                patch.object(home_ops, "_ensure_global_theme_extra_module", return_value="ok"),
                patch.object(home_ops.profile_config, "get_household_profile", return_value={"birthdays": []}),
                patch.object(home_ops.admin, "async_get_configured_birthdays", AsyncMock(return_value=[])),
                patch.object(home_ops, "now_ny", return_value=home_ops.datetime.datetime(2026, 8, 19, 9, 5)),
            ):
                r_adm_clr = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status"}))
                self.assertEqual(r_adm_clr.json()["theme_config"]["theme"], "auto")
                self.assertEqual(r_adm_clr.json()["theme_config"]["birthdays"], [])

            with (
                patch.object(home_ops, "_ensure_global_theme_extra_module", return_value="ok"),
                patch.object(home_ops.profile_config, "get_household_profile", return_value={"birthdays": ["06-15"]}),
                patch.object(home_ops, "now_ny", return_value=home_ops.datetime.datetime(2026, 6, 16, 10, 0)),
            ):

                r_set = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "set", "theme": "winter", "garland": "0", "particles": "1"}))
                self.assertEqual(r_set.json()["theme_config"]["theme"], "winter")
                self.assertFalse(r_set.json()["theme_config"]["garland"])
                self.assertEqual(r_set.json()["scope"], "default")

                # Per-user isolation: brand-new user starts on "auto" instead of inheriting global "winter"
                r_u1_init = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status", "user_id": "user_alex", "user_name": "Alex"}))
                self.assertEqual(r_u1_init.json()["scope"], "user")
                self.assertEqual(r_u1_init.json()["user_id"], "user_alex")
                self.assertEqual(r_u1_init.json()["theme_config"]["theme"], "auto")
                self.assertTrue(r_u1_init.json()["theme_config"]["is_default"])

                # User 2 selects "winter" -> must NOT change User 1's theme
                r_u2_set = await home_ops.handle_theme_hub(
                    hass, FakeRequest({"cmd": "set", "user_id": "user_sam", "user_name": "Sam", "theme": "winter", "garland": "1", "particles": "0"})
                )
                self.assertEqual(r_u2_set.json()["theme_config"]["theme"], "winter")
                self.assertFalse(r_u2_set.json()["theme_config"]["particles"])

                r_u1_after = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status", "user_id": "user_alex"}))
                self.assertEqual(r_u1_after.json()["theme_config"]["theme"], "auto")
                self.assertTrue(r_u1_after.json()["theme_config"]["particles"])

                # User 1 sets "cyberpunk" -> User 2 stays on "winter"
                await home_ops.handle_theme_hub(
                    hass, FakeRequest({"cmd": "set", "user_id": "user_alex", "user_name": "Alex", "theme": "cyberpunk"})
                )
                r_u1_check = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status", "user_id": "user_alex"}))
                r_u2_check = await home_ops.handle_theme_hub(hass, FakeRequest({"cmd": "status", "user_id": "user_sam"}))
                self.assertEqual(r_u1_check.json()["theme_config"]["theme"], "cyberpunk")
                self.assertEqual(r_u2_check.json()["theme_config"]["theme"], "winter")

                # Authenticated request hass_user overrides query user_id
                auth_req = FakeRequest({"cmd": "status", "user_id": "user_sam"})
                auth_req.get = lambda k, d=None: types.SimpleNamespace(id="user_alex", name="Alex") if k == "hass_user" else d  # type: ignore[attr-defined]
                r_auth = await home_ops.handle_theme_hub(hass, auth_req)
                self.assertEqual(r_auth.json()["user_id"], "user_alex")
                self.assertEqual(r_auth.json()["theme_config"]["theme"], "cyberpunk")

            # TTS audio proxy success & 502 error
            r_tts = await home_ops.handle_tts_audio(hass, FakeRequest({"text": "Bus is arriving"}))
            self.assertEqual(r_tts.status, 200)
            self.assertEqual(r_tts.body, b"MP3DATA")

            r_tts_err = await home_ops.handle_tts_audio(hass, FakeRequest({"text": "Fail"}))
            self.assertEqual(r_tts_err.status, 502)


if __name__ == "__main__":
    unittest.main()
