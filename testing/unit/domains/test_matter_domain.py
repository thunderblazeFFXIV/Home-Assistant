"""Unit tests for Matter commissioning and Leviton auto-pairing in home_hub.matter.

Covers discriminator-collision detection (routing shared discriminators to
IP/EUI-64 commission_on_network and unique discriminators to
commission_with_code), device-registry metadata sync after pairing, start/
status/stop lifecycle controls, and ad-hoc discovery and manual code
commissioning.
"""

from __future__ import annotations

import asyncio
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from home_hub import matter
from unit.fixtures.ha_stubs import FakeEntityEntry, FakeEntityRegistry, FakeHomeAssistant, FakeRequest, FakeState


class TestMatterDomain(unittest.IsolatedAsyncioTestCase):
    async def test_status_stop_and_start_autopair_collision_and_direct_commissioning(self) -> None:
        # Build 2 switches sharing discriminator 3840 (forces commission_on_network by PIN+IP)
        # and 1 unique discriminator switch (uses commission_with_code)
        sw1 = types.SimpleNamespace(
            data={
                "mac": "00:07:a6:11:22:33",
                "localIP": "192.168.1.101",
                "serial": "SER001",
                "model": "D215S",
                "matterDiscriminator": 3840,
                "matterQRCode": "MT:QR1",
                "matterManualCode": "34970112332",
            }
        )
        sw2 = types.SimpleNamespace(
            data={
                "mac": "00:07:a6:44:55:66",
                "localIP": "192.168.1.102",
                "serial": "SER002",
                "model": "D26HD",
                "matterDiscriminator": 3840,
                "matterQRCode": "MT:QR2",
                "matterManualCode": "34970112332",
            }
        )
        sw3 = types.SimpleNamespace(
            data={
                "mac": "00:07:a6:77:88:99",
                "localIP": "192.168.1.103",
                "serial": "SER003",
                "model": "D215S",
                "matterDiscriminator": 1234,
                "matterQRCode": "MT:QR3",
                "matterManualCode": "",
            }
        )
        ent_map = {
            "light.kitchen": types.SimpleNamespace(_switch=sw1),
            "light.hall": types.SimpleNamespace(_switch=sw2),
            "light.porch": types.SimpleNamespace(_switch=sw3),
        }
        l_comp = types.SimpleNamespace(get_entity=lambda eid: ent_map.get(eid))

        ent_reg = FakeEntityRegistry([
            FakeEntityEntry("light.kitchen"),
            FakeEntityEntry("light.hall"),
            FakeEntityEntry("light.porch"),
        ])
        for eid, area in (("light.kitchen", "kitchen"), ("light.hall", "hall"), ("light.porch", "porch")):
            ent_reg.async_get(eid).area_id = area
            ent_reg.async_get(eid).labels = {"lights"}

        dev_obj = types.SimpleNamespace(
            id="dev1", serial_number="SER001", manufacturer="Leviton", name_by_user=None, area_id=None, labels=set()
        )
        dev_reg = types.SimpleNamespace(devices={"dev1": dev_obj}, async_update_device=MagicMock())

        # Discovered nodes: node 1 via IPv6 EUI-64 (00:07:a6:11:22:33 -> 0207:a6ff:fe11:2233), node 2 via IPv4, node 3 via discriminator
        n1 = types.SimpleNamespace(addresses=["fe80::207:a6ff:fe11:2233", "192.168.1.101"], long_discriminator=3840)
        n2 = types.SimpleNamespace(addresses=["192.168.1.102"], long_discriminator=3840)
        n3 = types.SimpleNamespace(addresses=[], long_discriminator=1234)

        mock_client = types.SimpleNamespace(
            get_nodes=lambda: [],
            discover_commissionable_nodes=AsyncMock(return_value=[n1, n2, n3]),
            commission_on_network=AsyncMock(return_value=types.SimpleNamespace(node_id=11)),
            commission_with_code=AsyncMock(return_value=types.SimpleNamespace(node_id=13)),
        )
        fake_matter_mod = types.ModuleType("homeassistant.components.matter")
        fake_matter_mod.get_matter = lambda _h: types.SimpleNamespace(matter_client=mock_client)

        hass = FakeHomeAssistant(
            states=[
                FakeState("light.kitchen", "off", {"friendly_name": "Kitchen Light"}),
                FakeState("light.hall", "off", {"friendly_name": "Hall Light"}),
                FakeState("light.porch", "off", {"friendly_name": "Porch Light"}),
            ],
            entity_registry=ent_reg,
        )
        hass._device_registry = dev_reg
        hass.data["entity_components"] = {"light": l_comp}

        # Status before start
        st0 = await matter.handle_matter_autopair(hass, FakeRequest({"mode": "status", "minutes": "bad"}))
        self.assertFalse(st0.json()["state"]["running"])

        with patch.dict(sys.modules, {"homeassistant.components.matter": fake_matter_mod}):
            r_start = await matter.handle_matter_autopair(hass, FakeRequest({"mode": "start", "minutes": "1"}))
            self.assertTrue(r_start.json()["ok"])
            task = hass.data[matter.DOMAIN]["matter_autopair_task"]
            await asyncio.wait_for(task, timeout=2.0)

        state = hass.data[matter.DOMAIN]["matter_autopair_state"]
        self.assertEqual(state["total_paired"], 3)
        self.assertEqual(mock_client.commission_on_network.await_count, 2)
        mock_client.commission_with_code.assert_awaited_once()
        dev_reg.async_update_device.assert_called_once()

        # Stop mode
        r_stop = await matter.handle_matter_autopair(hass, FakeRequest({"mode": "stop"}))
        self.assertFalse(r_stop.json()["state"]["running"])

    async def test_discover_and_commission_modes(self) -> None:
        nf = types.SimpleNamespace(
            instance_name="inst1",
            host_name="u400.local",
            device_name="Aqara Smart Lock U400",
            vendor_id=4447,
            product_id=10244,
            long_discriminator=1234,
            commissioning_mode=2,
            addresses=["fd00::1"],
            port=5540,
        )
        comm_node = types.SimpleNamespace(
            node_id=102,
            available=True,
            device_info=types.SimpleNamespace(
                vendorName="Aqara",
                productName="Aqara Smart Lock U400",
                serialNumber="54EF4410017FDEEB",
            ),
        )
        mock_client = types.SimpleNamespace(
            discover_commissionable_nodes=AsyncMock(return_value=[nf]),
            commission_with_code=AsyncMock(return_value=comm_node),
        )
        fake_matter_mod = types.ModuleType("homeassistant.components.matter")
        fake_matter_mod.get_matter = lambda _h: types.SimpleNamespace(matter_client=mock_client)
        hass = FakeHomeAssistant()

        with patch.dict(sys.modules, {"homeassistant.components.matter": fake_matter_mod}):
            r_disc = await matter.handle_matter_autopair(hass, FakeRequest({"mode": "discover"}))
            self.assertEqual(r_disc.status, 200)
            self.assertEqual(r_disc.json()["count"], 1)

            r_missing = await matter.handle_matter_autopair(hass, FakeRequest({"mode": "commission"}))
            self.assertEqual(r_missing.status, 400)

            r_comm = await matter.handle_matter_autopair(
                hass,
                FakeRequest({"mode": "commission", "code": "0430-000-9550"}),
            )
            self.assertEqual(r_comm.status, 200)
            self.assertEqual(r_comm.json()["node_id"], 102)
            mock_client.commission_with_code.assert_awaited_once_with(code="04300009550", network_only=True)


if __name__ == "__main__":
    unittest.main()
