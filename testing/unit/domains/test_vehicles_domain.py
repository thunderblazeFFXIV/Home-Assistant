"""Unit tests for the Tesla Fleet and zone/person management orchestrator in home_hub.vehicles.

Covers TPMS low-tire and overnight-unplugged alerts (including snapshot
fallback when live polling fails), vehicle status with active navigation
routing, wake/ping, geocoded destination dispatch, all remote vehicle control
operations, and zone/person storage collection management.
"""

from __future__ import annotations

import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import vehicles
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeRequest,
    FakeResponse,
    FakeState,
)


# --- Storage Collection Stub & Synthetic Fleet Metadata ---


class _FakeStorageCollection:
    """In-memory stand-in for HA zone and person storage collections."""
    def __init__(self, items: list[dict] | None = None) -> None:
        self._items = list(items or [])

    def async_items(self):
        return list(self._items)

    async def async_create_item(self, data: dict):
        item = {"id": f"id_{len(self._items) + 1}", **data}
        self._items.append(item)
        return item

    async def async_update_item(self, item_id: str, data: dict):
        for i, it in enumerate(self._items):
            if it.get("id") == item_id:
                self._items[i] = {"id": item_id, **data}
                return self._items[i]
        return {"id": item_id, **data}

    async def async_delete_item(self, item_id: str):
        self._items = [it for it in self._items if it.get("id") != item_id]


_SAMPLE_VEHICLE_META = {
    "vehicle_1": {
        "id": "vehicle_1",
        "name": "Vehicle 1",
        "short_name": "Vehicle 1",
        "owner": "Alex",
        "vin": "5YJTEST0000000001",
        "device_id": "dev_vehicle_1",
        "model_year": "2026",
        "model_name": "Model Y",
        "trim_badge": "AWD",
        "exterior_color": "Silver",
        "exterior_hex": "#94a3b8",
        "accent_hex": "#38bdf8",
        "interior": "Black",
        "seats": 5,
        "rows": 2,
        "style": "standard",
        "wheels": "19\"",
        "hero_image": "",
        "prefix": "garage_vehicle_1_tesla",
        "alt_prefix": "",
    },
    "vehicle_2": {
        "id": "vehicle_2",
        "name": "Vehicle 2",
        "short_name": "Vehicle 2",
        "owner": "Jordan",
        "vin": "5YJTEST0000000002",
        "device_id": "dev_vehicle_2",
        "model_year": "2023",
        "model_name": "Model Y",
        "trim_badge": "AWD",
        "exterior_color": "Blue",
        "exterior_hex": "#60a5fa",
        "accent_hex": "#60a5fa",
        "interior": "Black",
        "seats": 7,
        "rows": 3,
        "style": "standard",
        "wheels": "19\"",
        "hero_image": "",
        "prefix": "garage_vehicle_2_tesla",
        "alt_prefix": "",
    },
}


class TestVehiclesDomain(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        """Patch VEHICLE_META with synthetic two-vehicle fleet metadata."""
        self._v_patch = patch.dict(vehicles.VEHICLE_META, _SAMPLE_VEHICLE_META, clear=True)
        self._v_patch.start()
        self.addCleanup(self._v_patch.stop)

    # --- TPMS & Overnight Unplugged Alerts ---

    async def test_tpms_and_unplugged_checks_live_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            (Path(td) / ".storage" / "tesla_vehicle_snapshots.json").write_text(
                json.dumps({"vehicle_1": {"tpms_fl": 39.0, "tpms_fr": 39.5, "tpms_rl": 40.0, "tpms_rr": 38.5}}),
                encoding="utf-8",
            )
            # 1. Live fetch returns low tire on Vehicle 1, OK on Vehicle 2
            live_payload = {
                "vehicles": {
                    "vehicle_1": {"name": "Vehicle 1", "tpms": {"fl": 38.0, "fr": 43.0, "rl": 43.0, "rr": 43.0}, "at_home": True, "battery_level": 50, "range_miles": 150, "plugged_in": False, "charging_state": "Disconnected"},
                    "vehicle_2": {"name": "Vehicle 2", "tpms": {"fl": 43.0, "fr": 43.0, "rl": 43.0, "rr": 43.0}, "at_home": True, "battery_level": 60, "range_miles": 180, "plugged_in": False, "charging_state": "Disconnected"},
                },
                "wall_connector": {"vehicle_connected": False, "status": "not_connected"},
            }
            hass = FakeHomeAssistant(
                config_dir=td,
                services={"notify": {"mobile_app_parent_a": object(), "mobile_app_parent_b": object()}},
                clientsession=FakeClientSession(
                    responses=[
                        FakeResponse(status=200, json_data=live_payload),
                        RuntimeError("hub down"),  # triggers snapshot fallback
                        FakeResponse(status=200, json_data=live_payload),
                        FakeResponse(status=200, json_data={**live_payload, "wall_connector": {"vehicle_connected": True, "connected_vehicle_name": "Vehicle 1"}}),
                    ]
                ),
            )

            r_tpms = await vehicles.handle_check_tesla_tpms(hass, FakeRequest({"threshold_psi": "42", "dry_run": "0"}))
            body = r_tpms.json()
            self.assertTrue(body["ok"])
            self.assertEqual(len(body["alerts"]), 1)
            self.assertTrue(body["alerts"][0]["sent"])

            # Snapshot fallback when live fetch raises
            res_fb = await vehicles._run_tesla_tpms_check(hass, threshold_psi=42.0, dry_run=True)
            self.assertEqual(len(res_fb["alerts"]), 1)
            self.assertIn("All tires below", res_fb["alerts"][0]["message"])

            # Unplugged check: both at home <= 65% and neither plugged -> sends alert
            r_unp = await vehicles.handle_check_tesla_unplugged(hass, FakeRequest({"threshold_pct": "65", "dry_run": "0"}))
            ubody = r_unp.json()
            self.assertFalse(ubody["any_plugged_in"])
            self.assertIsNotNone(ubody["alert"])
            self.assertTrue(ubody["alert"]["sent"])

            # When Wall Connector shows connected -> no alert
            res_plugged = await vehicles._run_tesla_unplugged_check(hass, threshold_pct=65.0, dry_run=False)
            self.assertTrue(res_plugged["any_plugged_in"])
            self.assertIsNone(res_plugged["alert"])

    # --- Vehicle Status, Navigation, Controls & Zones ---

    async def test_vehicle_hub_status_ping_destination_and_controls(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            api_states = [{"response": {"state": "asleep"}}, {"response": {"state": "online"}}]
            api_v1 = types.SimpleNamespace(
                vehicle=AsyncMock(side_effect=lambda: api_states.pop(0) if api_states else {"response": {"state": "online"}}),
                wake_up=AsyncMock(),
                navigation_gps_request=AsyncMock(),
                flash_lights=AsyncMock(),
                honk_horn=AsyncMock(),
            )
            coord_v1 = types.SimpleNamespace(
                async_refresh=AsyncMock(),
                data={
                    "state": "online",
                    "charge_state_battery_level": 72,
                    "charge_state_battery_range": 220.5,
                    "charge_state_charging_state": "Charging",
                    "charge_state_charger_power": 11.2,
                    "drive_state_latitude": 40.725,
                    "drive_state_longitude": -74.000,
                    "drive_state_speed": 35,
                    "drive_state_shift_state": "D",
                    "drive_state_heading": 90,
                    "drive_state_active_route_destination": "Work",
                    "drive_state_active_route_latitude": 40.760,
                    "drive_state_active_route_longitude": -73.980,
                    "drive_state_active_route_miles_to_arrival": 12.5,
                    "drive_state_active_route_minutes_to_arrival": 18,
                    "climate_state_inside_temp": 21.0,
                    "climate_state_outside_temp": 10.0,
                    "vehicle_state_locked": True,
                    "vehicle_state_tpms_pressure_fl": 2.9,
                },
            )
            v1 = types.SimpleNamespace(vin=vehicles.VEHICLE_META["vehicle_1"]["vin"], api=api_v1, coordinator=coord_v1)
            ce_fleet = types.SimpleNamespace(entry_id="tf1", domain="tesla_fleet", runtime_data=types.SimpleNamespace(vehicles=[v1]))

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("zone.home", "2", {"friendly_name": "Home", "latitude": 40.7128, "longitude": -74.0060, "radius": 100}),
                    FakeState("zone.alex_work", "0", {"friendly_name": "Alex Work", "latitude": 40.760, "longitude": -73.980, "radius": 350}),
                    FakeState("binary_sensor.tesla_wall_connector_vehicle_connected", "on"),
                    FakeState("sensor.tesla_wall_connector_total_power", "11.2"),
                    FakeState("climate.garage_vehicle_1_tesla_climate", "off"),
                    FakeState("switch.garage_vehicle_1_tesla_defrost", "off"),
                    FakeState("switch.garage_vehicle_1_tesla_sentry_mode", "on"),
                    FakeState("cover.garage_vehicle_1_tesla_charge_port_door", "closed"),
                    FakeState("switch.garage_vehicle_1_tesla_charge", "on"),
                ],
                config_entries={"tesla_fleet": [ce_fleet]},
            )

            with (
                patch.object(vehicles, "_ensure_vehicle_dashboard", AsyncMock()),
                patch.object(vehicles, "reverse_geocode_nominatim", AsyncMock(return_value="123 Main St, NY")),
                patch.object(vehicles, "geocode_search_nominatim", AsyncMock(return_value={"latitude": 40.75, "longitude": -73.99, "name": "Target", "address": "Target NY"})),
                patch.object(vehicles, "fetch_driving_route", AsyncMock(return_value={"distance_mi": 10.2, "duration_min": 15.0, "geometry": [[40.72, -74.00], [40.75, -73.99]]})),
                patch("home_hub.vehicles.asyncio.sleep", AsyncMock()),
            ):
                # Status with active Tesla nav route
                r_st = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "status"}))
                body = r_st.json()
                self.assertTrue(body["ok"])
                self.assertEqual(body["vehicles"]["vehicle_1"]["location_zone"], "Driving")
                self.assertTrue(body["vehicles"]["vehicle_1"]["route"]["active"])

                # Ping wakes asleep car
                r_ping = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "ping", "vehicle": "vehicle_1"}))
                self.assertTrue(r_ping.json()["action_result"]["results"][0]["woke"])

                # Set destination (geocode + send_to_car) & clear destination
                r_dest = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "set_destination", "vehicle": "vehicle_2", "q": "Target", "send_to_car": "1"}))
                self.assertTrue(r_dest.json()["action_result"]["ok"])
                self.assertTrue(r_dest.json()["vehicles"]["vehicle_2"]["route"]["active"])

                r_home = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "set_destination", "vehicle": "vehicle_1", "q": "home", "send_to_car": "1"}))
                self.assertTrue(r_home.json()["action_result"]["sent_to_car"])

                r_clr = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "clear_destination", "vehicle": "both"}))
                self.assertTrue(r_clr.json()["action_result"]["ok"])

                # All control ops
                for op, val in (
                    ("lock", ""),
                    ("unlock", ""),
                    ("climate_toggle", ""),
                    ("defrost_toggle", ""),
                    ("sentry_toggle", ""),
                    ("charge_port_toggle", ""),
                    ("charge_toggle", ""),
                    ("set_charge_limit", "85"),
                    ("set_charge_amps", "32"),
                    ("flash_lights", ""),
                    ("honk_horn", ""),
                ):
                    rc = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "control", "vehicle": "vehicle_1", "op": op, "value": val}))
                    self.assertTrue(rc.json()["action_result"]["ok"], f"op={op} failed")

                r_bad = await vehicles.handle_vehicle_hub(hass, FakeRequest({"cmd": "control", "vehicle": "vehicle_1", "op": "eject"}))
                self.assertEqual(r_bad.status, 400)

    async def test_manage_zones_and_persons(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            zone_col = _FakeStorageCollection([{"id": "z1", "name": "Alex Work"}])
            person_col = _FakeStorageCollection([{"id": "jordan_smith", "name": "Jordan Smith", "user_id": "u1", "picture": "/local/j.jpg"}])
            ent_reg = FakeEntityRegistry([FakeEntityEntry("person.jordan_smith")])
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("zone.home", "1", {"friendly_name": "Home", "latitude": 40.7128, "longitude": -74.0060}),
                    FakeState("person.jordan_smith", "home", {"friendly_name": "Jordan Smith", "id": "jordan_smith"}),
                ],
                entity_registry=ent_reg,
            )
            hass._label_registry = types.SimpleNamespace(async_list_labels=lambda: [types.SimpleNamespace(label_id="person", name="Person")])
            hass.data["zone"] = zone_col
            hass.data["person"] = person_col

            rz1 = await vehicles.handle_manage_zones(hass, FakeRequest({"cmd": "upsert", "name": "Alex Work", "lat": "40.76", "lon": "-73.98", "radius": "300"}))
            self.assertTrue(rz1.json()["ok"])
            self.assertEqual(rz1.json()["results"][0]["action"], "updated")

            # Fallback storage file mode when collection absent
            hass.data.pop("zone")
            rz2 = await vehicles.handle_manage_zones(hass, FakeRequest({"cmd": "upsert", "name": "School", "lat": "40.74", "lon": "-73.98"}))
            self.assertEqual(rz2.json()["method"], "storage_file_fallback")
            self.assertTrue((Path(td) / ".storage" / "zone").is_file())

            # Person list
            rp = await vehicles.handle_manage_persons(hass, FakeRequest({"cmd": "list"}))
            pbody = rp.json()
            self.assertTrue(pbody["ok"])
            self.assertEqual(len(pbody["live_persons"]), 1)


if __name__ == "__main__":
    unittest.main()
