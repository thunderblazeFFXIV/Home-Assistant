"""Unit tests for home_hub.connections.tailscale."""

from __future__ import annotations

import time
import unittest

from home_hub.connections import tailscale
from unit.fixtures.ha_stubs import FakeClientSession, FakeResponse


class TestTailscaleConnector(unittest.IsolatedAsyncioTestCase):
    """Covers read-only Tailscale telemetry JSON parsing, peer classification, and error handling."""

    async def test_poll_tailscale_telemetry_full_parse_and_bps_rate(self) -> None:
        """Verify version stripping, Apple hardware/owner name enrichment, Direct vs. Relayed counts, and delta bps rates."""
        payload = {
            "BackendState": "Running",
            "Version": "1.76.1-t1234",
            "CurrentTailnet": {"Name": "home.ts.net"},
            "Self": {
                "HostName": "tailscale-lxc",
                "DNSName": "tailscale-lxc.home.ts.net.",
                "OS": "linux",
                "TailscaleIPs": ["100.64.0.1", "fd7a::1"],
                "PrimaryRoutes": ["192.168.1.0/24"],
                "AllowedIPs": ["0.0.0.0/0"],
                "ExitNodeOption": True,
                "Online": True,
            },
            "User": {
                "42": {"DisplayName": "Alex Home", "LoginName": "alex@example.com"},
            },
            "Peer": {
                "peer_iphone": {
                    "ID": "p1",
                    "HostName": "localhost",
                    "DNSName": "iphone182.home.ts.net.",
                    "UserID": 42,
                    "OS": "iOS",
                    "TailscaleIPs": ["100.64.0.2"],
                    "Online": True,
                    "Active": True,
                    "RxBytes": 2000,
                    "TxBytes": 1000,
                    "CurAddr": "1.2.3.4:41641",
                    "Relay": "nyc",
                    "PrimaryRoutes": ["192.168.1.0/24", "100.64.0.2/32"],
                    "LastSeen": "2026-11-25T12:00:00Z",
                },
                "peer_relayed": {
                    "ID": "p2",
                    "HostName": "laptop",
                    "Online": True,
                    "Active": True,
                    "RxBytes": 100,
                    "TxBytes": 50,
                    "CurAddr": "",
                    "Relay": "nyc",
                },
                "peer_idle": {
                    "ID": "p3",
                    "HostName": "tablet",
                    "Online": False,
                    "Active": False,
                    "RxBytes": 0,
                    "TxBytes": 0,
                },
            },
        }

        prev = {"peer_iphone": (time.monotonic() - 10.0, 1000, 500)}
        session = FakeClientSession(responses=[FakeResponse(status=200, json_data=payload)])
        res = await tailscale.poll_tailscale_telemetry(session, "http://192.168.1.29:9129/status.json", peer_prev=prev)

        self.assertTrue(res["telemetry_online"])
        self.assertEqual(res["version"], "1.76.1")
        self.assertTrue(res["is_exit_node"])
        self.assertEqual(res["subnet_routes"], ["192.168.1.0/24"])
        self.assertEqual(res["peers_total"], 3)
        self.assertEqual(res["peers_online"], 2)
        self.assertEqual(res["peers_active"], 2)
        self.assertEqual(res["peers_direct"], 1)
        self.assertEqual(res["peers_relayed"], 1)

        iphone = res["peers"][0]
        self.assertEqual(iphone["name"], "Alex's iPhone 17 Pro Max")
        self.assertEqual(iphone["conn_type"], "Direct")
        self.assertIsNotNone(iphone["rx_bps"])
        self.assertGreater(iphone["rx_bps"], 50.0)

    async def test_poll_tailscale_error_and_edge_branches(self) -> None:
        session = FakeClientSession(
            responses=[
                FakeResponse(status=500, text_data="boom"),
                FakeResponse(status=200, json_data={"unrelated": True}),
                OSError("connection refused"),
            ]
        )
        # Empty URL short-circuits
        res_empty = await tailscale.poll_tailscale_telemetry(session, "")
        self.assertFalse(res_empty["telemetry_online"])
        self.assertEqual(len(session.calls), 0)

        r500 = await tailscale.poll_tailscale_telemetry(session, "http://192.168.1.29:9129/status.json")
        self.assertEqual(r500["telemetry_error"], "HTTP 500")

        rbad = await tailscale.poll_tailscale_telemetry(session, "http://192.168.1.29:9129/status.json")
        self.assertEqual(rbad["telemetry_error"], "Invalid Tailscale JSON")

        rerr = await tailscale.poll_tailscale_telemetry(session, "http://192.168.1.29:9129/status.json")
        self.assertIn("connection refused", rerr["telemetry_error"])


if __name__ == "__main__":
    unittest.main()
