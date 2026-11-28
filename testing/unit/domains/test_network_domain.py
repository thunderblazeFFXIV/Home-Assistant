"""Unit tests for the network console and Guest Wi-Fi orchestrator in home_hub.network.

Covers timed Guest Wi-Fi start/extend/midnight/stop with router-reboot
self-healing, network hub auth persistence (stripping secrets into
secrets.yaml), Pi-hole domain/blocking/alert actions, LAN client polling
(appGet primary vs. asuswrt fallback), radio diagnostics, and Supervisor-backed
Matter Hub add-on management.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import tempfile
import time
import types
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import network
from home_hub.shared import DOMAIN
from unit.fixtures.ha_stubs import (
    FakeAuth,
    FakeClientSession,
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeRequest,
    FakeResponse,
    FakeState,
)


# --- Registry Stub ---


class _SimpleReg:
    """Minimal in-memory stand-in for HA device, label, and category registries."""
    def __init__(self, items: dict | None = None) -> None:
        self._items = dict(items or {})
        self.devices = self._items

    def async_get(self, k: str):
        return self._items.get(k)

    def async_remove_device(self, k: str):
        self._items.pop(k, None)

    def async_list_labels(self):
        return list(self._items.values())

    def async_list_categories(self, *, scope: str):
        return [c for c in self._items.values() if getattr(c, "scope", scope) == scope]

    def async_create(self, **kw):
        if "scope" in kw:
            obj = types.SimpleNamespace(category_id="cat_1", name=kw["name"], icon=kw.get("icon"), scope=kw["scope"])
            self._items[obj.category_id] = obj
            return obj
        obj = types.SimpleNamespace(label_id="google_home", name=kw["name"], icon=kw.get("icon"))
        self._items[obj.label_id] = obj
        return obj


class TestNetworkDomain(unittest.IsolatedAsyncioTestCase):
    # --- Guest Wi-Fi & Network Hub Endpoints ---

    async def test_guest_wifi_start_extend_midnight_stop_and_self_heal(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)

            # Missing asuswrt config returns error
            with patch.object(network.asus, "get_asus_ssh_config", return_value=None):
                res_err = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "status"}))
            self.assertFalse(res_err.json()["ok"])

            ssh_up = {
                "basement": {"ok": True, "ssid": "GuestWiFi", "sec": "1>psk2>aes>GuestPass123", "hidden": False, "interfaces": [{"bss": "up", "clients": 2}]},
                "office": {"ok": True, "interfaces": [{"bss": "up", "clients": 1}]},
            }
            ssh_down = {
                "basement": {"ok": True, "ssid": "GuestWiFi", "sec": "1>psk2>aes>GuestPass123", "hidden": False, "interfaces": [{"bss": "down", "clients": 0}]},
                "office": {"ok": True, "interfaces": [{"bss": "down", "clients": 0}]},
            }

            with (
                patch.object(network.asus, "get_asus_ssh_config", return_value={"host": "192.168.1.1"}),
                patch.object(network.asus, "ssh_guest_wifi_op", AsyncMock(side_effect=[ssh_up, ssh_up, ssh_up, ssh_down, ssh_up, ssh_down])) as m_op,
                patch.object(network.network_helpers, "build_wifi_qr_data_uri", return_value="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
            ):
                r_start = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "start", "minutes": "60"}))
                body = r_start.json()
                self.assertTrue(body["ok"])
                self.assertTrue(body["active"])
                self.assertEqual(body["guest_clients"], 3)
                self.assertTrue(body["qr_data_uri"].startswith("data:image/svg+xml"))
                self.assertEqual(hass.states.get("binary_sensor.guest_wifi_active").state, "on")

                r_ext = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "extend", "minutes": "30"}))
                self.assertTrue(r_ext.json()["active"])

                r_mid = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "start", "minutes": "midnight"}))
                self.assertTrue(r_mid.json()["active"])

                r_stop = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "stop"}))
                self.assertFalse(r_stop.json()["active"])

                # Status self-heal: router rebooted APG1 up while desired_enabled is False -> forces bss down
                r_heal = await network.handle_guest_wifi(hass, FakeRequest({"cmd": "status"}))
                self.assertFalse(r_heal.json()["active"])
                self.assertEqual(m_op.await_args_list[-1].args[1], "down")

            # Service & watchdog registration
            network._ensure_guest_wifi_watchdog(hass)
            self.assertIn("guest_wifi", hass.services.async_services()[DOMAIN])
            network._ensure_network_watchdog(hass)
            self.assertIn("network_watchdog_task", hass.data[DOMAIN])

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

    async def test_network_hub_save_auth_domain_alerts_sync_forget_blocking_and_status(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            (Path(td) / "secrets.yaml").write_text("", encoding="utf-8")

            ent_reg = FakeEntityRegistry([
                FakeEntityEntry("device_tracker.old_laptop", platform="asuswrt", unique_id="aa:bb:cc:dd:ee:01", device_id="dev_old"),
                FakeEntityEntry("sensor.kasa_plug", platform="tplink", device_id="dev_kasa"),
            ])
            dev_reg = _SimpleReg({
                "dev_old": types.SimpleNamespace(id="dev_old", name="Old Laptop", name_by_user=None, manufacturer="Dell", connections={("mac", "aa:bb:cc:dd:ee:01")}, config_entries=set()),
                "dev_kasa": types.SimpleNamespace(id="dev_kasa", name="Living Room Plug", name_by_user=None, manufacturer="TP-Link", connections={("mac", "aa:bb:cc:dd:ee:02")}, config_entries={"ce_kasa"}),
            })
            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("sensor.kasa_plug", "on", last_changed=datetime(2026, 11, 25, 12, 0)),
                    FakeState("device_tracker.phone", "home", {"friendly_name": "Phone", "ip": "192.168.1.90", "mac": "aa:bb:cc:dd:ee:03"}),
                ],
                config_entries={
                    "asuswrt": [types.SimpleNamespace(entry_id="as1", domain="asuswrt", data={"host": "192.168.1.1"}, title="ASUS")],
                    "tplink": [types.SimpleNamespace(entry_id="ce_kasa", domain="tplink", data={"host": "192.168.1.85"}, title="Kasa")],
                },
                services={"notify": {"mobile_app_parent_a": object()}},
                entity_registry=ent_reg,
                clientsession=FakeClientSession(),
            )
            hass._device_registry = dev_reg

            # save_auth missing / invalid / valid
            r_miss = await network.handle_network_hub(hass, FakeRequest({"cmd": "save_auth"}))
            self.assertEqual(r_miss.status, 400)

            cfg_payload = {
                "piholes": [{"id": "pihole1", "name": "pihole1", "url": "http://192.168.1.22", "password": "pw1"}],
                "switch_snmp": {"community": "sec_comm"},
                "proxmox": {"url": "https://192.168.1.31:8006", "token_id": "u@pam!t", "token_secret": "s123"},
                "tailscale": {"telemetry_url": "http://192.168.1.10:9199/status.json"},
            }
            hdr_val = base64.b64encode(json.dumps(cfg_payload).encode()).decode()
            with (
                patch.object(network.pihole, "poll_pihole", AsyncMock(return_value={"id": "pihole1", "name": "pihole1", "online": True, "authenticated": True, "blocking": "enabled", "summary": {"queries": {"total": 100, "blocked": 25}, "clients": {"active": 5}, "gravity": {"domains_being_blocked": 50000}}, "history": [{"ts": 1700000400, "total": 10, "blocked": 2}], "top_clients": [{"name": "", "ip": "192.168.1.85"}], "recent_blocked": [{"ts": 1700000400, "client": "", "ip": "192.168.1.85"}]})),
                patch.object(network.proxmox, "poll_proxmox_host", AsyncMock(return_value={"online": True, "url": "https://192.168.1.31:8006", "tailscale_guest": {"status": "running", "lan_ip": "192.168.1.19"}})),
                patch.object(network.tailscale, "poll_tailscale_telemetry", AsyncMock(side_effect=[{"telemetry_online": True}, {"telemetry_online": False}, {"telemetry_online": True}, {"telemetry_online": True}])),
            ):
                r_save = await network.handle_network_hub(hass, FakeRequest({"cmd": "save_auth"}, headers={"X-Network-Config": hdr_val}))
                self.assertTrue(r_save.json()["ok"])
                # Verify secrets saved to secrets.yaml and stripped from domain-prefixed json
                saved_json = json.loads((Path(td) / ".storage" / "home_hub.network_hub_config.json").read_text(encoding="utf-8"))
                self.assertNotIn("password", saved_json["piholes"][0])

                # domain, alerts, sync_lan, forget_client, blocking
                with patch.object(network.pihole, "apply_pihole_domain_rule", AsyncMock(return_value={"ok": True})):
                    r_dom = await network.handle_network_hub(hass, FakeRequest({"cmd": "domain", "op": "allow", "domain": "ok.example.com", "ttl": "60"}))
                    self.assertTrue(r_dom.json()["ok"])
                r_dom_bad = await network.handle_network_hub(hass, FakeRequest({"cmd": "domain", "domain": "bad/url"}))
                self.assertEqual(r_dom_bad.status, 400)

                r_alt = await network.handle_network_hub(hass, FakeRequest({"cmd": "alerts", "test": "1"}))
                self.assertTrue(r_alt.json()["tested"])
                r_alt_off = await network.handle_network_hub(hass, FakeRequest({"cmd": "alerts", "enabled": "0"}))
                self.assertFalse(r_alt_off.json()["alerts_enabled"])

                with patch("home_hub.network.asyncio.sleep", AsyncMock()):
                    r_sync = await network.handle_network_hub(hass, FakeRequest({"cmd": "sync_lan"}))
                self.assertEqual(r_sync.json()["reloaded"], ["as1"])

                r_fgt = await network.handle_network_hub(hass, FakeRequest({"cmd": "forget_client", "mac": "aa:bb:cc:dd:ee:01"}))
                self.assertIn("device_tracker.old_laptop", r_fgt.json()["removed_entities"])

                with patch.object(network.pihole, "set_pihole_blocking", AsyncMock(return_value={"ok": True})):
                    r_blk = await network.handle_network_hub(hass, FakeRequest({"cmd": "blocking", "blocking": "0", "timer": "300"}))
                    self.assertTrue(r_blk.json()["ok"])

                # Full status poll (appget authoritative path + fallback path)
                appget_ok = {
                    "ok": True,
                    "clients_by_mac": {
                        "aa:bb:cc:dd:ee:02": {"ip": "192.168.1.85", "name": "tp-link", "nick": "", "connected": True, "vendor": "TP-Link", "conn_ts": 1700000500, "conn_band": "2.4G", "rssi": -50},
                        "aa:bb:cc:dd:ee:04": {"ip": "192.168.1.86", "name": "Laptop", "nick": "Work Laptop", "connected": True, "vendor": "Apple"},
                    },
                }
                with (
                    patch.object(network.pihole, "probe_host", AsyncMock(return_value={"online": True, "latency_ms": 2.0})),
                    patch.object(network.pihole, "fetch_pihole_network_devices", AsyncMock(return_value=[{"hwaddr": "aa:bb:cc:dd:ee:03", "macVendor": "Apple", "lastQuery": 1700000600, "ips": [{"ip": "192.168.1.90", "name": "iPhone"}]}])),
                    patch.object(network.netgear, "poll_netgear_snmp", AsyncMock(return_value={"reachable": True, "ports": []})),
                    patch.object(network.asus, "discover_asuswrt_runtime", return_value=([], [{"aa:bb:cc:dd:ee:05": types.SimpleNamespace(mac="aa:bb:cc:dd:ee:05", ip_address="192.168.1.91", name="Tablet", is_connected=True)}])),
                    patch.object(network.asus, "poll_asus_appget", AsyncMock(return_value=appget_ok)),
                    patch.object(network.asus, "poll_asus_live_devices", AsyncMock(return_value={"aa:bb:cc:dd:ee:05": {"name": "Tablet Live", "ip": "192.168.1.91"}})),
                    patch.object(network.asus, "get_asus_router_info", return_value={"model": "GT-BE98 Pro"}),
                ):
                    r_st = await network.handle_network_hub(hass, FakeRequest({"cmd": "status"}))
                    sbody = r_st.json()
                    self.assertTrue(sbody["ok"])
                    self.assertEqual(sbody["router"]["client_source"], "asus_appget")
                    self.assertEqual(sbody["combined"]["total_queries"], 100)

                # Fallback client source when appget fails
                with (
                    patch.object(network.pihole, "probe_host", AsyncMock(return_value={"online": True, "latency_ms": 2.0})),
                    patch.object(network.pihole, "fetch_pihole_network_devices", AsyncMock(return_value=[])),
                    patch.object(network.netgear, "poll_netgear_snmp", AsyncMock(return_value={"reachable": False})),
                    patch.object(network.asus, "discover_asuswrt_runtime", return_value=([], [{"aa:bb:cc:dd:ee:05": types.SimpleNamespace(mac="aa:bb:cc:dd:ee:05", ip_address="192.168.1.91", name="Tablet", is_connected=True)}])),
                    patch.object(network.asus, "poll_asus_appget", AsyncMock(return_value={"ok": False, "error": "timeout"})),
                    patch.object(network.asus, "poll_asus_live_devices", AsyncMock(return_value={})),
                    patch.object(network.asus, "get_asus_router_info", return_value={"model": "GT-BE98 Pro"}),
                ):
                    r_fb = await network.handle_network_hub(hass, FakeRequest({"cmd": "status"}))
                    self.assertEqual(r_fb.json()["router"]["client_source"], "asuswrt_fallback")

            with patch.object(network.asus, "query_asus_radio_diagnostics", AsyncMock(return_value={"ok": True})):
                r_rad = await network.handle_asus_radio_info(hass, FakeRequest({"cmd": "radios", "down": "1"}))
                self.assertTrue(r_rad.json()["ok"])

    # --- Matter Hub Add-on Management ---

    async def test_riddix_matter_hub_commands(self) -> None:
        hass = FakeHomeAssistant()
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SUPERVISOR_TOKEN", None)
            r_no = await network.handle_riddix_matter_hub(hass, FakeRequest({"cmd": "status"}))
            self.assertFalse(r_no.json()["ok"])

        store_resp = {"data": {"repositories": [{"slug": "r1", "source": "https://github.com/RiDDiX/home-assistant-addons"}], "addons": [{"slug": "3fd9e6b0_hamh", "name": "Matter Hub", "repository": "r1", "installed": False}]}}
        info_resp = {"data": {"slug": "3fd9e6b0_hamh", "name": "Matter Hub", "state": "started", "ingress_url": "/api/hassio_ingress/tok", "options": {}, "schema": [{"name": "local_api_password"}, {"name": "allow_local_access"}, {"name": "mdns_network_interface"}]}}
        bridges_json = json.dumps([{"id": "b1", "name": "Home Assistant", "port": 5540}])

        def responder(method: str, url: str, _kw: dict):
            if url.endswith("/store"):
                return FakeResponse(status=200, json_data=store_resp)
            if url.endswith("/info"):
                return FakeResponse(status=200, json_data=info_resp)
            if url.endswith("/logs"):
                return FakeResponse(status=200, text_data="line1\nline2\n")
            if url.endswith("/ingress/session"):
                return FakeResponse(status=200, json_data={"data": {"session": "ing_sess_1"}})
            if "/api/matter/bridges" in url and method == "GET":
                return FakeResponse(status=200, text_data=bridges_json)
            return FakeResponse(status=200, json_data={"result": "ok"})

        ent_reg = FakeEntityRegistry([FakeEntityEntry("switch.ceiling_fans"), FakeEntityEntry("script.all_lights_off")])
        hass = FakeHomeAssistant(clientsession=FakeClientSession(responder=responder), entity_registry=ent_reg)
        hass._label_registry = _SimpleReg()
        hass._category_registry = _SimpleReg()
        hass.auth = FakeAuth([types.SimpleNamespace(id="owner1", is_owner=True, is_active=True)])

        async def f_init(_dom, **_kw):
            return {"flow_id": "t1", "type": "menu"}
        async def f_cfg(_fid, data):
            if "next_step_id" in data:
                return {"flow_id": "t1", "type": "form"}
            return {"type": "create_entry", "title": data["name"]}
        hass.config_entries.flow = types.SimpleNamespace(async_init=f_init, async_configure=f_cfg)

        with patch.dict(os.environ, {"SUPERVISOR_TOKEN": "sup_tok_1"}), patch("home_hub.network.asyncio.sleep", AsyncMock()):
            for cmd in ("install", "switch_to_stable", "set_auth", "setup_entities", "open_pairing", "configure_bridge"):
                resp = await network.handle_riddix_matter_hub(hass, FakeRequest({"cmd": cmd}))
                self.assertTrue(resp.json()["ok"], f"cmd={cmd} failed")


if __name__ == "__main__":
    unittest.main()
