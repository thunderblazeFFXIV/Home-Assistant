"""Unit tests for home_hub.connections.asus (incl. 2-POST appGet quirk & SSH guest Wi-Fi)."""

from __future__ import annotations

import json
import sys
import types
import unittest
from unittest.mock import AsyncMock, patch

from home_hub import env_config
from home_hub.connections import asus
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeResponse,
    FakeState,
)
from unit.fixtures.sample_payloads import sample_asus_appget_live_and_db


class _FakeEntry:
    def __init__(self, entry_id: str, data: dict, runtime_data=None) -> None:
        self.entry_id = entry_id
        self.data = data
        self.runtime_data = runtime_data


class TestAsusConnector(unittest.IsolatedAsyncioTestCase):
    """Verifies ASUS router sensor discovery, 2-POST appGet polling, caching, and SSH guest Wi-Fi controls."""

    def setUp(self) -> None:
        self._env_patch = patch.multiple(
            env_config,
            MAIN_ROUTER_HOST="192.168.1.1",
            MAIN_ROUTER_HTTPS_PORT=8443,
            MAIN_ROUTER_SSH_PORTS=[22],
            AIMESH_NODE_HOST="",
            GUEST_WIFI_SSID="GuestWiFi",
        )
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    async def test_ensure_temp_sensors_and_router_info(self) -> None:
        ent_reg = FakeEntityRegistry([
            FakeEntityEntry("sensor.192_168_1_1_cpu_temperature", disabled_by="integration"),
            FakeEntityEntry("sensor.192_168_1_1_2_4ghz_temperature", disabled_by=None),
        ])
        hass = FakeHomeAssistant(
            states=[
                FakeState("sensor.192_168_1_1_cpu_usage", "12"),
                FakeState("sensor.192_168_1_1_cpu_temperature", "64.5"),
                FakeState("sensor.192_168_1_1_memory_usage", "unavailable"),
            ],
            config_entries={"asuswrt": [_FakeEntry("ce_asus", {"host": "192.168.1.1"})]},
            entity_registry=ent_reg,
        )
        res = await asus.ensure_asuswrt_temp_sensors(hass)
        self.assertEqual(res["enabled"], ["sensor.192_168_1_1_cpu_temperature"])
        self.assertTrue(res["reloaded"])
        self.assertEqual(hass.config_entries.reloaded, ["ce_asus"])

        info = asus.get_asus_router_info(hass)
        self.assertEqual(info["cpu_usage"], "12")
        self.assertEqual(info["cpu_temp"], "64.5")
        self.assertIsNone(info["memory_usage"])

    async def test_discover_runtime_and_poll_live_devices(self) -> None:
        class FakeApi:
            async def async_get_connected_devices(self):
                return {"AA:BB:CC:DD:EE:FF": types.SimpleNamespace(ip="192.168.1.88", name="DeskPC")}

        api_obj = FakeApi()
        router_wrap = types.SimpleNamespace(api=api_obj, devices={"aa": 1})
        hass = FakeHomeAssistant(
            config_entries={"asuswrt": [_FakeEntry("ce1", {}, runtime_data=router_wrap)]}
        )
        apis, dev_maps = asus.discover_asuswrt_runtime(hass)
        self.assertEqual(apis, [api_obj])
        self.assertEqual(len(dev_maps), 1)

        domain_data: dict = {}
        devs = await asus.poll_asus_live_devices(apis, domain_data)
        self.assertEqual(devs["aa:bb:cc:dd:ee:ff"]["name"], "DeskPC")
        # Second call hits 30s cache
        devs_cached = await asus.poll_asus_live_devices([], domain_data)
        self.assertEqual(devs_cached["aa:bb:cc:dd:ee:ff"]["ip"], "192.168.1.88")

    async def test_poll_asus_appget_enforces_separate_two_post_quirk(self) -> None:
        """Enforce the ASUS appGet.cgi 2-POST quirk: chaining json_database with live hooks corrupts firmware output."""
        live_body, db_body = sample_asus_appget_live_and_db()
        appget_payloads: list[str] = []

        def responder(method: str, url: str, kwargs: dict):
            if url.endswith("/login.cgi"):
                return FakeResponse(status=200, json_data={"asus_token": "tok_123456789"})
            if url.endswith("/appGet.cgi"):
                body_str = kwargs.get("data", "")
                appget_payloads.append(body_str)
                if "get_clientlist_from_json_database" in body_str:
                    return FakeResponse(status=200, text_data=json.dumps(db_body))
                return FakeResponse(status=200, text_data=json.dumps(live_body))
            return FakeResponse(status=404, text_data="not found")

        session = FakeClientSession(responder=responder)
        hass = FakeHomeAssistant(
            config_entries={
                "asuswrt": [
                    _FakeEntry(
                        "ce1",
                        {"host": "192.168.1.1", "protocol": "https", "port": 8443, "username": "admin", "password": "pw"},
                    )
                ]
            }
        )
        domain_data: dict = {}
        res = await asus.poll_asus_appget(hass, session, [], domain_data)
        self.assertTrue(res["ok"])
        self.assertEqual(res["online_count"], 2)
        self.assertEqual(res["offline_count"], 1)

        # Verify CRITICAL 2-POST quirk: live hook and JSON DB hook are NEVER chained in one POST
        self.assertEqual(len(appget_payloads), 2)
        self.assertIn("get_clientlist();get_cfg_clientlist()", appget_payloads[0])
        self.assertNotIn("get_clientlist_from_json_database", appget_payloads[0])
        self.assertEqual(appget_payloads[1], "hook=get_clientlist_from_json_database()")

        # Second call returns 30s cached response without extra HTTP calls
        cached = await asus.poll_asus_appget(hass, session, [], domain_data)
        self.assertIs(cached, res)

        # Missing config entry returns error cleanly
        res_no_ce = await asus.poll_asus_appget(FakeHomeAssistant(), session, [], {})
        self.assertFalse(res_no_ce["ok"])
        self.assertIn("No asuswrt config entry", res_no_ce["error"])

    async def test_ssh_config_guest_wifi_and_radio_diagnostics(self) -> None:
        """Verify SSH port-list failover (configured port refused -> fallback port) and guest Wi-Fi/radio output parsing."""
        hass = FakeHomeAssistant(
            config_entries={"asuswrt": [_FakeEntry("ce1", {"username": "admin", "password": "pw", "port": 5885})]}
        )
        ssh_cfg = asus.get_asus_ssh_config(hass)
        self.assertEqual(ssh_cfg["ports_list"][0], 5885)
        self.assertIsNone(asus.get_asus_ssh_config(FakeHomeAssistant()))

        # Mock asyncssh.connect to test run_ssh_command port fallback
        attempts: list[int] = []

        class FakeConn:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_a):
                return False

            async def run(self, _cmd, check=False):
                return types.SimpleNamespace(stdout="SSID=GuestWiFi\nHIDE=0\nIF|wl0.1|bss=up|closed=0|cnt=1\n")

        def fake_connect(**kw):
            attempts.append(kw["port"])
            if kw["port"] == 5885:
                raise ConnectionRefusedError("refused")
            return FakeConn()

        fake_asyncssh = types.SimpleNamespace(connect=fake_connect)
        with patch.dict(sys.modules, {"asyncssh": fake_asyncssh}):
            gw = await asus.ssh_guest_wifi_op(ssh_cfg, "up")
            self.assertTrue(gw["basement"]["ok"])
            self.assertEqual(gw["basement"]["ssid"], "GuestWiFi")
            self.assertEqual(gw["basement"]["interfaces"][0]["bss"], "up")

            gw_down = await asus.ssh_guest_wifi_op(ssh_cfg, "down")
            self.assertTrue(gw_down["office"]["ok"])

            for sub_cmd in ("radios", "guest_probe", "sdn", "dhcp"):
                diag = await asus.query_asus_radio_diagnostics(hass, sub_cmd=sub_cmd, do_down=(sub_cmd == "guest_probe"))
                self.assertTrue(diag["ok"])


if __name__ == "__main__":
    unittest.main()
