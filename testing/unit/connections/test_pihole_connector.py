"""Unit tests for home_hub.connections.pihole."""

from __future__ import annotations

import asyncio
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from home_hub.connections import pihole
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestPiholeConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Pi-hole v6 TCP probing, SID/CSRF authentication, polling, blocking toggles, and temporary allow rules."""

    async def test_probe_host_success_and_failure(self) -> None:
        mock_writer = MagicMock()
        mock_writer.wait_closed = AsyncMock()
        with patch("home_hub.connections.pihole.asyncio.open_connection", AsyncMock(return_value=(MagicMock(), mock_writer))):
            res = await pihole.probe_host("192.168.1.22", [80])
        self.assertTrue(res["online"])
        self.assertEqual(res["port"], 80)

        with patch("home_hub.connections.pihole.asyncio.open_connection", AsyncMock(side_effect=OSError("refused"))):
            res_off = await pihole.probe_host("192.168.1.22", [80, 443])
        self.assertFalse(res_off["online"])

    async def test_auth_poll_and_network_devices(self) -> None:
        ph = {"id": "primary", "name": "Pi-hole 1", "url": "http://192.168.1.22", "password": "pw"}
        cache: dict = {}

        def responder(method: str, url: str, _kw: dict):
            if url.endswith("/api/auth"):
                return FakeResponse(status=200, json_data={"session": {"valid": True, "sid": "sid1", "csrf": "csrf1", "validity": 1800}})
            if url.endswith("/api/stats/summary"):
                return FakeResponse(status=200, json_data={"queries": {"total": 1000, "blocked": 200}})
            if url.endswith("/api/dns/blocking"):
                return FakeResponse(status=200, json_data={"blocking": "enabled", "timer": None})
            if "/api/stats/top_domains" in url:
                return FakeResponse(status=200, json_data={"domains": [{"domain": "ads.test", "count": 50}]})
            if "/api/stats/top_clients" in url:
                return FakeResponse(status=200, json_data={"clients": [{"ip": "192.168.1.10", "count": 90}]})
            if url.endswith("/api/info/version"):
                return FakeResponse(status=200, json_data={"version": {"core": {"local": {"version": "v6.0"}}}})
            if url.endswith("/api/info/system"):
                return FakeResponse(status=200, json_data={"system": {"uptime": 999, "cpu": {"%cpu": 2.0}}})
            if url.endswith("/api/history"):
                return FakeResponse(status=200, json_data={"history": [{"timestamp": 1700, "total": 10, "blocked": 2}]})
            if "/api/queries" in url:
                return FakeResponse(status=200, json_data={"queries": [{"status": "GRAVITY", "domain": "ad.test", "client": "192.168.1.10", "time": 1}]})
            if "/api/network/devices" in url:
                return FakeResponse(status=200, json_data={"devices": [{"hwaddr": "aa:bb:cc:dd:ee:ff"}]})
            return FakeResponse(status=404)

        session = FakeClientSession(responder=responder)
        with patch.object(pihole, "probe_host", AsyncMock(return_value={"online": True, "latency_ms": 1.2, "port": 80})):
            polled = await pihole.poll_pihole(session, ph, cache)

        self.assertTrue(polled["online"])
        self.assertTrue(polled["authenticated"])
        self.assertEqual(polled["blocking"], "enabled")
        self.assertEqual(polled["top_blocked"][0]["domain"], "ads.test")
        self.assertEqual(polled["recent_blocked"][0]["domain"], "ad.test")

        # Network devices fetch & cache
        domain_data: dict = {}
        devs = await pihole.fetch_pihole_network_devices(session, [ph], cache, domain_data)
        self.assertEqual(len(devs), 1)
        devs_cached = await pihole.fetch_pihole_network_devices(session, [ph], cache, domain_data)
        self.assertEqual(len(devs_cached), 1)

        # Unreachable host short-circuits
        with patch.object(pihole, "probe_host", AsyncMock(return_value={"online": False, "latency_ms": None, "port": None})):
            off = await pihole.poll_pihole(session, ph, cache)
        self.assertEqual(off["error"], "Host unreachable")

    async def test_blocking_and_domain_rules_with_401_retry_and_temp_allow(self) -> None:
        """Verify Pi-hole v6 HTTP 401 session re-auth retry and temp-allow background timer cancellation on remove_allow."""
        ph = {"id": "p1", "url": "http://192.168.1.22", "password": "pw"}
        cache: dict = {}

        # Blocking 401 -> re-auth -> 200
        sess_blk = FakeClientSession(
            responses=[
                FakeResponse(status=200, json_data={"session": {"valid": True, "sid": "s1", "csrf": "c1", "validity": 1800}}),
                FakeResponse(status=401, json_data={}),
                FakeResponse(status=200, json_data={"session": {"valid": True, "sid": "s2", "csrf": "c2", "validity": 1800}}),
                FakeResponse(status=200, json_data={"blocking": "disabled", "timer": 300}),
            ]
        )
        res_blk = await pihole.set_pihole_blocking(sess_blk, ph, cache, enable_blk=False, timer_val=300)
        self.assertTrue(res_blk["ok"])

        # Apply temp allow (with task), permanent allow (cancels timer), deny, and remove_allow
        def rule_resp(method: str, url: str, _kw: dict):
            if url.endswith("/api/auth"):
                return FakeResponse(status=200, json_data={"session": {"valid": True, "sid": "s3", "csrf": "c3", "validity": 1800}})
            if method == "POST":
                return FakeResponse(status=201, json_data={"ok": True})
            if method == "DELETE":
                return FakeResponse(status=204, text_data="")
            return FakeResponse(status=404)

        hass = FakeHomeAssistant(clientsession=FakeClientSession(responder=rule_resp))
        domain_data: dict = {}

        res_temp = await pihole.apply_pihole_domain_rule(hass, [ph], cache, domain_data, "allow", "example.com", ttl_sec=60)
        self.assertTrue(res_temp["ok"])
        self.assertIn("example.com", domain_data["temp_allows"])
        task = domain_data["temp_allows"]["example.com"]["task"]

        res_rem = await pihole.apply_pihole_domain_rule(hass, [ph], cache, domain_data, "remove_allow", "example.com")
        self.assertTrue(res_rem["ok"])
        await asyncio.sleep(0)
        self.assertTrue(task.cancelled())

        res_deny = await pihole.apply_pihole_domain_rule(hass, [ph], cache, domain_data, "deny", "bad.example.com")
        self.assertTrue(res_deny["ok"])
        self.assertEqual(res_deny["op"], "deny")


if __name__ == "__main__":
    unittest.main()
