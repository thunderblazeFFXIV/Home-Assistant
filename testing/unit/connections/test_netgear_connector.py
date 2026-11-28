"""Unit tests for home_hub.connections.netgear."""

from __future__ import annotations

import unittest
from unittest.mock import MagicMock, patch

from home_hub.connections import netgear
from home_hub.helpers import network_helpers as nh
from unit.fixtures.ha_stubs import FakeHomeAssistant


def _build_snmp_response(varbinds: list[tuple[str, bytes]]) -> bytes:
    """Build a minimal BER-encoded SNMPv2c GetResponse packet (PDU tag 0xA2) for the given OID varbinds."""
    vbs = b"".join(nh.ber_tlv(0x30, nh.ber_oid(oid) + enc_val) for oid, enc_val in varbinds)
    pdu = nh.ber_tlv(0xA2, nh.ber_int(1234) + nh.ber_int(0) + nh.ber_int(0) + nh.ber_tlv(0x30, vbs))
    return nh.ber_tlv(0x30, nh.ber_int(1) + nh.ber_tlv(0x04, b"public") + pdu)


class TestNetgearConnector(unittest.IsolatedAsyncioTestCase):
    """Covers raw-UDP SNMPv2c BER decoding and Netgear PoE+ switch telemetry polling."""

    def test_snmp_v2c_get_sync_sends_udp_and_decodes_response(self) -> None:
        resp_bytes = _build_snmp_response([
            ("1.3.6.1.2.1.1.3.0", nh.ber_tlv(0x43, (360000).to_bytes(4, "big"))),
        ])
        mock_sock = MagicMock()
        mock_sock.recvfrom.return_value = (resp_bytes, ("192.168.1.13", 161))

        with patch("home_hub.connections.netgear.socket.socket", return_value=mock_sock):
            res = netgear.snmp_v2c_get_sync("192.168.1.13", "public", ["1.3.6.1.2.1.1.3.0"])

        self.assertEqual(res["1.3.6.1.2.1.1.3.0"], 360000)
        mock_sock.sendto.assert_called_once()
        mock_sock.close.assert_called_once()

    async def test_poll_netgear_snmp_parses_uptime_poe_and_ports(self) -> None:
        """Verify TimeTicks->seconds uptime, PoE budget/draw, active port count, and community-string redaction."""
        hass = FakeHomeAssistant()

        # Empty host/community short-circuits
        res_empty = await netgear.poll_netgear_snmp(hass, "", "")
        self.assertFalse(res_empty["reachable"])
        self.assertFalse(res_empty["has_community"])

        def fake_snmp(_host: str, _comm: str, oids: list[str], _timeout: float) -> dict[str, int | None]:
            if "1.3.6.1.2.1.1.3.0" in oids:
                return {
                    "1.3.6.1.2.1.1.3.0": 8640000,
                    "1.3.6.1.2.1.105.1.3.1.1.2.1": 190,
                    "1.3.6.1.2.1.105.1.3.1.1.4.1": 42,
                }
            # Mark odd ports up (1) and even ports down (2)
            return {oid: (1 if int(oid.rsplit(".", 1)[-1]) % 2 == 1 else 2) for oid in oids}

        with patch.object(netgear, "snmp_v2c_get_sync", side_effect=fake_snmp):
            res = await netgear.poll_netgear_snmp(hass, "192.168.1.13", "mycomm")

        self.assertTrue(res["reachable"])
        self.assertEqual(res["community"], "")  # Never exposes community string in output
        self.assertTrue(res["has_community"])
        self.assertEqual(res["uptime_sec"], 86400)
        self.assertEqual(res["poe_budget_watts"], 190)
        self.assertEqual(res["poe_watts"], 42)
        self.assertEqual(res["total_ports"], 26)
        self.assertEqual(res["active_ports"], 13)

        # Unreachable switch degrades cleanly
        with patch.object(netgear, "snmp_v2c_get_sync", side_effect=TimeoutError("no reply")):
            res_err = await netgear.poll_netgear_snmp(hass, "192.168.1.13", "mycomm")
        self.assertFalse(res_err["reachable"])


if __name__ == "__main__":
    unittest.main()
