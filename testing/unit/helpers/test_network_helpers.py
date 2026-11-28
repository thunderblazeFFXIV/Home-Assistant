"""Unit tests for pure network parsing and protocol helpers in home_hub.helpers.network_helpers.

Covers OUI vendor lookup, ASUS appGet live/JSON-DB client merging, Guest Wi-Fi
output parsing and QR SVG URI generation, Apple model decoding, Tailscale route
extraction, SNMPv2c BER encoding/decoding, Pi-hole v6 normalizers, Proxmox disk/
fsinfo/interface/RRD parsers, and SSRF LAN URL guards.
"""

from __future__ import annotations

import ipaddress
import sys
import time
import types
import unittest
from unittest.mock import patch

from home_hub.helpers import network_helpers as nh
from unit.fixtures.sample_payloads import sample_asus_appget_live_and_db


# --- ASUS Router, Guest Wi-Fi & Tailscale Helpers ---


class TestAsusAndTailscaleHelpers(unittest.TestCase):
    def test_oui_slug_and_vendor_cleaning(self) -> None:
        self.assertEqual(nh.lookup_oui_vendor("24:E8:53:00:11:22"), "LG Electronics")
        self.assertEqual(nh.lookup_oui_vendor("short"), "")
        self.assertEqual(nh.host_to_entity_slug("192.168.1.1"), "192_168_1_1")
        self.assertEqual(nh.clean_asus_vendor("dhcpcd-9.4"), "")
        self.assertEqual(nh.clean_asus_vendor("MSFT 5.0"), "")
        self.assertEqual(nh.clean_asus_vendor("Roborock"), "Roborock")

    def test_parse_asus_appget_payload_merges_live_and_json_db(self) -> None:
        live, db = sample_asus_appget_live_and_db()
        clients, router_macs = nh.parse_asus_appget_payload(
            live, db, excluded_ips={"192.168.1.1", "192.168.1.222"}
        )
        self.assertIn("60:cf:84:aa:bb:01", router_macs)
        self.assertIn("aa:bb:cc:00:00:01", router_macs)
        self.assertNotIn("60:cf:84:aa:bb:01", clients)

        tv = clients["02:aa:bb:cc:dd:01"]
        self.assertTrue(tv["connected"])
        self.assertEqual(tv["name"], "Basement LG TV")
        self.assertEqual(tv["vendor"], "LG Electronics")  # Backfilled from JSON DB
        self.assertEqual(tv["rssi"], -48)
        self.assertTrue(tv["aimesh"])
        self.assertEqual(tv["conn_ts"], 1700000100)

        vac = clients["b0:4a:39:11:22:33"]
        self.assertTrue(vac["connected"])  # Marked online by JSON DB
        self.assertEqual(vac["ip"], "")    # 0.0.0.0 stripped
        self.assertEqual(vac["name"], "Downstairs Roborock")
        self.assertEqual(vac["conn_band"], "2.4G")

        sw = clients["00:07:a6:44:55:66"]
        self.assertFalse(sw["connected"])
        self.assertEqual(sw["vendor"], "Leviton")

    def test_guest_wifi_parsers_and_qr_builder(self) -> None:
        parsed = nh.parse_asus_guest_wifi_output([
            "SSID=GuestWiFi",
            "HIDE=1",
            "SEC=<psk2>psk2>aes>SecretPass123>",
            "IF|wl0.1|bss=up|closed=0|cnt=3",
        ])
        self.assertEqual(parsed["ssid"], "GuestWiFi")
        self.assertTrue(parsed["hidden"])
        self.assertEqual(parsed["interfaces"][0]["clients"], 3)
        self.assertEqual(nh.parse_apg_password("<1>psk2>aes>MyGuestPass>"), "MyGuestPass")
        self.assertEqual(nh.parse_apg_password("<1>open>none>>"), "")
        self.assertEqual(nh.esc_wifi_qr('a;b:c\\d"e,f'), 'a\\;b\\:c\\\\d\\"e\\,f')

        # Mock segno for deterministic offline QR SVG URI generation
        class FakeQR:
            def save(self, buf, **_kw):
                buf.write(b"<svg></svg>")

        fake_segno = types.SimpleNamespace(make=lambda payload, error="m": FakeQR())
        with patch.dict(sys.modules, {"segno": fake_segno}):
            uri = nh.build_wifi_qr_data_uri("GuestNet", "Pass;1", True)
        self.assertTrue(uri.startswith("data:image/svg+xml;base64,"))

        # Missing segno returns ""
        with patch.dict(sys.modules, {"segno": None}):
            self.assertEqual(nh.build_wifi_qr_data_uri("GuestNet", "", False), "")

    def test_apple_models_and_tailscale_routes(self) -> None:
        self.assertEqual(nh.decode_apple_model("iPhone18,2"), "iPhone 17 Pro Max")
        self.assertIsNone(nh.decode_apple_model("pixel-9"))
        subnets, is_exit = nh.extract_tailscale_routes(
            ["192.168.1.0/24", "192.168.1.0/24", "100.64.0.1/32", "0.0.0.0/0", ""]
        )
        self.assertEqual(subnets, ["192.168.1.0/24"])
        self.assertTrue(is_exit)


# --- SNMPv2c BER Codec ---


class TestSnmpBerCodec(unittest.TestCase):
    def test_ber_roundtrip_and_snmp_v2c_packet_and_response(self) -> None:
        # Short and multi-byte BER length
        self.assertEqual(nh.ber_len(5), b"\x05")
        self.assertEqual(nh.ber_len(300), b"\x82\x01\x2c")
        self.assertEqual(nh.ber_int(0), b"\x02\x01\x00")
        self.assertEqual(nh.ber_decode_oid(b""), "")

        oid = "1.3.6.1.2.1.105.1.3.1.1.2.1"
        enc_oid = nh.ber_oid(oid)
        tag, raw_oid, _ = nh.ber_read_tlv(enc_oid, 0)
        self.assertEqual(tag, 0x06)
        self.assertEqual(nh.ber_decode_oid(raw_oid), oid)

        req_pkt = nh.build_snmp_v2c_get_packet("public", [oid], 4242)
        self.assertEqual(req_pkt[0], 0x30)

        # Construct synthetic SNMPv2c GetResponse with TimeTicks, INTEGER, and Null varbinds
        vb1 = nh.ber_tlv(0x30, nh.ber_oid("1.3.6.1.2.1.1.3.0") + nh.ber_tlv(0x43, (123456).to_bytes(4, "big")))
        vb2 = nh.ber_tlv(0x30, nh.ber_oid(oid) + nh.ber_int(190))
        vb3 = nh.ber_tlv(0x30, nh.ber_oid("1.3.6.1.2.1.1.5.0") + b"\x05\x00")
        pdu = nh.ber_tlv(0xA2, nh.ber_int(4242) + nh.ber_int(0) + nh.ber_int(0) + nh.ber_tlv(0x30, vb1 + vb2 + vb3))
        resp = nh.ber_tlv(0x30, nh.ber_int(1) + nh.ber_tlv(0x04, b"public") + pdu)

        parsed = nh.parse_snmp_v2c_response(resp)
        self.assertEqual(parsed["1.3.6.1.2.1.1.3.0"], 123456)
        self.assertEqual(parsed[oid], 190)
        self.assertIsNone(parsed["1.3.6.1.2.1.1.5.0"])


# --- Pi-hole v6, Proxmox VE & SSRF LAN Guards ---


class TestPiholeProxmoxAndSsrfHelpers(unittest.TestCase):
    def test_pihole_helpers(self) -> None:
        self.assertEqual(nh.strip_url_to_host("https://192.168.1.22:8443/admin"), "192.168.1.22")
        self.assertEqual(nh.extract_url_host_port("http://192.168.1.22"), ("192.168.1.22", 80))
        self.assertEqual(nh.extract_url_host_port("https://192.168.1.22"), ("192.168.1.22", 443))
        self.assertEqual(nh.extract_url_host_port("http://192.168.1.22:8080/"), ("192.168.1.22", 8080))

        self.assertEqual(nh.normalize_pihole_top_blocked([{"domain": "ads.test", "count": 5}, {"count": 1}]), [{"domain": "ads.test", "count": 5}])
        self.assertEqual(nh.normalize_pihole_top_blocked(None), [])
        self.assertEqual(nh.normalize_pihole_top_clients([{"ip": "192.168.1.10", "count": 12}])[0]["name"], "192.168.1.10")
        self.assertEqual(nh.normalize_pihole_top_clients(None), [])

        ver = nh.normalize_pihole_versions({"core": {"local": {"version": "v6.0"}}, "ftl": {"local": {"version": "v6.1"}}})
        self.assertEqual(ver["core"], "v6.0")
        self.assertIsNone(nh.normalize_pihole_versions(None))

        sys_i = nh.normalize_pihole_system({"uptime": 500, "cpu": {"%cpu": 4.2}, "memory": {"ram": {"%used": 21.5}}})
        self.assertEqual(sys_i["cpu_pct"], 4.2)
        self.assertIsNone(nh.normalize_pihole_system(None))

        hist = nh.normalize_pihole_history([{"timestamp": 1700, "total": 100, "blocked": 25}, {"total": 1}])
        self.assertEqual(hist, [{"ts": 1700, "total": 100, "blocked": 25}])
        self.assertEqual(nh.normalize_pihole_history("bad"), [])

        blk = nh.normalize_pihole_recent_blocked(
            [
                {"status": "FORWARDED", "domain": "ok.com"},
                {"status": "GRAVITY", "domain": "ad.com", "client": {"name": "iPhone", "ip": "192.168.1.40"}, "time": 10},
                {"status": "REGEX_DENY", "domain": "trk.com", "client": "192.168.1.41", "time": 11},
            ],
            "Primary",
            "primary",
            limit=2,
        )
        self.assertEqual(len(blk), 2)
        self.assertEqual(blk[0]["client"], "iPhone")
        self.assertEqual(blk[1]["ip"], "192.168.1.41")

        future = time.time() + 120
        allows = nh.get_active_temp_allows(
            {"temp_allows": {"good.com": {"expires_at": future}, "old.com": {"expires_at": 100}}}
        )
        self.assertEqual(len(allows), 1)
        self.assertEqual(allows[0]["domain"], "good.com")

    def test_proxmox_parsers_and_ssrf_lan_url_guard(self) -> None:
        disks, pools = nh.parse_proxmox_guest_disks({
            "ide2": "local:iso/ha.iso,media=cdrom",
            "efidisk0": "local-lvm:vm-100-disk-0,size=4M",
            "scsi0": "local-lvm:vm-100-disk-1,size=64G",
            "scsi1": "ssd-pool:vm-100-disk-2,size=120G",
            "sata0": "none,media=cdrom",
            "cores": 4,
        })
        self.assertEqual([d["slot"] for d in disks], ["scsi0", "scsi1", "efidisk0", "ide2"])
        self.assertEqual(set(pools), {"local-lvm", "ssd-pool", "local"})
        self.assertEqual(disks[0]["volid"], "local-lvm:vm-100-disk-1")
        self.assertEqual(disks[0]["size_gb"], 64.0)

        # Size token converter
        self.assertEqual(nh.parse_proxmox_size_to_gb("32G"), 32.0)
        self.assertEqual(nh.parse_proxmox_size_to_gb("1.5T"), 1536.0)
        self.assertAlmostEqual(nh.parse_proxmox_size_to_gb("512M"), 0.5)
        self.assertAlmostEqual(nh.parse_proxmox_size_to_gb("1048576K"), 1.0)
        self.assertAlmostEqual(nh.parse_proxmox_size_to_gb(str(2 * 1024 ** 3)), 2.0)
        self.assertIsNone(nh.parse_proxmox_size_to_gb(""))
        self.assertIsNone(nh.parse_proxmox_size_to_gb("bad"))
        self.assertIsNone(nh.parse_proxmox_size_to_gb("0G"))

        # QEMU Guest Agent get-fsinfo parser (filters zram/tmpfs, dedupes bind mounts, attributes slots)
        gb = 1024 ** 3
        fs = nh.parse_proxmox_fsinfo([
            {"name": "zram0", "type": "ext4", "mountpoint": "/tmp", "used-bytes": 1024, "total-bytes": 100 * 1024 * 1024, "disk": []},
            {"name": "tmpfs", "type": "tmpfs", "mountpoint": "/run", "used-bytes": 1024, "total-bytes": 100 * 1024 * 1024, "disk": []},
            {"name": "sda1", "type": "ext4", "mountpoint": "/mnt/data", "used-bytes": 12 * gb, "total-bytes": 30 * gb, "disk": [{"serial": "0QEMU_QEMU_HARDDISK_drive-scsi0"}]},
            {"name": "sda1", "type": "ext4", "mountpoint": "/var/bind", "used-bytes": 12 * gb, "total-bytes": 30 * gb, "disk": [{"serial": "0QEMU_QEMU_HARDDISK_drive-scsi0"}]},
            {"name": "sdb1", "type": "ext4", "mountpoint": "/mnt/backups", "used-bytes": 10 * gb, "total-bytes": 50 * gb, "disk": [{"serial": "0QEMU_QEMU_HARDDISK_drive-scsi1"}]},
            {"name": "bad", "type": "ext4", "used-bytes": -1, "total-bytes": 0},
        ])
        self.assertEqual(fs["used_gb"], 22.0)
        self.assertEqual(fs["total_gb"], 80.0)
        self.assertEqual(fs["pct"], 27.5)
        self.assertEqual(fs["by_slot"]["scsi0"]["used_gb"], 12.0)
        self.assertEqual(fs["by_slot"]["scsi1"]["pct"], 20.0)
        self.assertIsNone(nh.parse_proxmox_fsinfo([])["total_gb"])
        self.assertIsNone(nh.parse_proxmox_fsinfo("not-a-list")["total_gb"])

        ifaces = nh.parse_proxmox_ts_interfaces([
            {"name": "eth0", "inet": "192.168.1.29/24", "hwaddr": "BC:24:11:AA:BB:CC"},
            {
                "name": "tailscale0",
                "ip-addresses": [
                    {"ip-address": "100.80.1.2", "ip-address-type": "inet"},
                    {"ip-address": "fd7a:115c:a1e0::1", "ip-address-type": "inet6"},
                ],
            },
        ])
        self.assertEqual(ifaces["lan_ip"], "192.168.1.29")
        self.assertEqual(ifaces["mac"], "bc:24:11:aa:bb:cc")
        self.assertTrue(ifaces["tunnel_up"])
        self.assertEqual(ifaces["tailscale_ip"], "100.80.1.2")
        self.assertTrue(ifaces["tailscale_ipv6"].startswith("fd7a:"))

        hist, rx, tx = nh.normalize_proxmox_rrd_history([
            {"time": 100, "netin": 500.44, "netout": -5.0},
            {"time": 200, "netin": None, "netout": None},
        ])
        self.assertEqual(hist, [{"ts": 100, "rx_bps": 500.4, "tx_bps": 0.0}])
        self.assertEqual((rx, tx), (500.4, 0.0))

        # SSRF LAN IP & URL validation
        self.assertTrue(nh.is_lan_ip(ipaddress.ip_address("192.168.1.52")))
        self.assertTrue(nh.is_lan_ip(ipaddress.ip_address("100.64.1.10")))
        self.assertTrue(nh.is_lan_ip(ipaddress.ip_address("fd7a::1")))
        self.assertFalse(nh.is_lan_ip(ipaddress.ip_address("8.8.8.8")))
        self.assertFalse(nh.is_lan_ip(ipaddress.ip_address("2606:4700:4700::1111")))

        self.assertEqual(nh.normalize_lan_url(""), (True, "", ""))
        self.assertEqual(nh.normalize_lan_url("192.168.1.168:9000/"), (True, "http://192.168.1.168:9000", ""))
        self.assertEqual(nh.normalize_lan_url("https://homeassistant.local:8123"), (True, "https://homeassistant.local:8123", ""))
        self.assertFalse(nh.normalize_lan_url("ftp://192.168.1.1")[0])
        self.assertFalse(nh.normalize_lan_url("http://user:pass@192.168.1.1")[0])
        self.assertFalse(nh.normalize_lan_url("http://example.com/api")[0])
        self.assertFalse(nh.normalize_lan_url("http://1.1.1.1/")[0])
        self.assertFalse(nh.normalize_lan_url("http://192.168.1.1:99999")[0])


if __name__ == "__main__":
    unittest.main()
