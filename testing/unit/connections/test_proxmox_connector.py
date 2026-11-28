"""Unit tests for home_hub.connections.proxmox."""

from __future__ import annotations

import time
import unittest

from home_hub.connections import proxmox
from unit.fixtures.ha_stubs import FakeClientSession, FakeResponse


class TestProxmoxConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Proxmox VE PVEAPIToken auth, guest power actions, cluster telemetry, and 3-tier disk attribution."""

    async def test_headers_and_guest_actions(self) -> None:
        cfg = {"url": "https://192.168.1.31:8006", "token_id": "ha@pam!ro", "token_secret": "sec-uuid"}
        self.assertEqual(proxmox.get_proxmox_headers(cfg)["Authorization"], "PVEAPIToken=ha@pam!ro=sec-uuid")
        self.assertEqual(proxmox.get_proxmox_headers({}), {})

        session = FakeClientSession(responses=[FakeResponse(status=200, json_data={"data": "UPID:1"})])
        ok = await proxmox.proxmox_guest_action(session, cfg, "pve", "qemu", 100, "reboot")
        self.assertTrue(ok["ok"])

        # Validation failures
        self.assertFalse((await proxmox.proxmox_guest_action(session, {}, "pve", "qemu", 100, "start"))["ok"])
        self.assertFalse((await proxmox.proxmox_guest_action(session, cfg, "pve", "docker", 100, "start"))["ok"])
        self.assertFalse((await proxmox.proxmox_guest_action(session, cfg, "pve", "qemu", 100, "nuke"))["ok"])

    async def test_poll_proxmox_host_full_cluster_storages_guests_and_tailscale(self) -> None:
        """Verify 3-tier disk attribution (QEMU agent filtering zram > LXC rootfs > LVM-thin storage for stopped VMs) and Tailscale RRD stats."""
        cfg = {"url": "https://192.168.1.31:8006", "token_id": "ha@pam!ro", "token_secret": "sec"}
        gb = 1024 ** 3

        def responder(method: str, url: str, _kw: dict):
            if url.endswith("/cluster/resources"):
                return FakeResponse(
                    status=200,
                    json_data={
                        "data": [
                            {"type": "node", "node": "pve", "cpu": 0.15, "maxcpu": 8, "mem": 8 * gb, "maxmem": 32 * gb, "disk": 50 * gb, "maxdisk": 200 * gb, "uptime": 9999},
                            {"type": "storage", "node": "pve", "storage": "local-lvm", "plugintype": "lvmthin", "status": "available", "disk": 40 * gb, "maxdisk": 100 * gb},
                            {"type": "storage", "node": "pve", "storage": "local", "plugintype": "dir", "status": "available", "disk": 10 * gb, "maxdisk": 100 * gb},
                            {"type": "qemu", "node": "pve", "vmid": 100, "name": "homeassistant", "status": "running", "cpu": 0.08, "maxcpu": 4, "mem": 4 * gb, "maxmem": 8 * gb, "disk": 0, "maxdisk": 64 * gb, "netin": 5000, "netout": 2000, "uptime": 5000},
                            {"type": "lxc", "node": "pve", "vmid": 103, "name": "tailscale", "status": "running", "cpu": 0.01, "maxcpu": 1, "mem": 128 * 1024 * 1024, "maxmem": 512 * 1024 * 1024, "disk": 2 * gb, "maxdisk": 8 * gb, "netin": 1000, "netout": 500, "uptime": 4000},
                            {"type": "lxc", "node": "pve", "vmid": 104, "name": "stopped-box", "status": "stopped", "cpu": 0.0, "maxcpu": 1, "mem": 0, "maxmem": 512 * 1024 * 1024},
                            {"type": "qemu", "node": "pve", "vmid": 105, "name": "stopped-vm", "status": "stopped", "cpu": 0.0, "maxcpu": 4, "mem": 0, "maxmem": 8 * gb, "disk": 0, "maxdisk": 50 * gb},
                        ]
                    },
                )
            if "/qemu/100/config" in url:
                return FakeResponse(status=200, json_data={"data": {"scsi0": "local-lvm:vm-100-disk-0,size=64G", "ide2": "local:iso/ha.iso,media=cdrom"}})
            if "/qemu/100/agent/get-fsinfo" in url:
                return FakeResponse(
                    status=200,
                    json_data={
                        "data": {
                            "result": [
                                {"name": "sda8", "type": "ext4", "mountpoint": "/mnt/data", "used-bytes": 16 * gb, "total-bytes": 60 * gb, "disk": [{"serial": "0QEMU_QEMU_HARDDISK_drive-scsi0"}]},
                                {"name": "zram0", "type": "ext4", "mountpoint": "/tmp", "used-bytes": 1024, "total-bytes": 16 * 1024 * 1024, "disk": []},
                            ]
                        }
                    },
                )
            if "/lxc/103/config" in url:
                return FakeResponse(status=200, json_data={"data": {"rootfs": "local-lvm:subvol-103-disk-0,size=8G"}})
            if "/lxc/104/config" in url:
                return FakeResponse(status=200, json_data={"data": {}})
            if "/qemu/105/config" in url:
                return FakeResponse(status=200, json_data={"data": {"scsi0": "local-lvm:vm-105-disk-0,size=50G"}})
            if "/storage/local/content" in url:
                return FakeResponse(
                    status=200,
                    json_data={"data": [{"content": "backup", "vmid": 100}, {"content": "iso"}, {"content": "rootdir", "vmid": 104}]},
                )
            if "/storage/local-lvm/content" in url:
                return FakeResponse(
                    status=200,
                    json_data={"data": [{"content": "images", "vmid": 105, "volid": "local-lvm:vm-105-disk-0", "used": 10 * gb, "size": 50 * gb}]},
                )
            if "/lxc/103/interfaces" in url:
                return FakeResponse(
                    status=200,
                    json_data={"data": [{"name": "eth0", "inet": "192.168.1.29/24", "hwaddr": "bc:24:11:00:00:01"}, {"name": "tailscale0", "inet": "100.64.0.1/32"}]},
                )
            if "/rrddata" in url:
                return FakeResponse(status=200, json_data={"data": [{"time": 1700, "netin": 120.5, "netout": 45.2}]})
            return FakeResponse(status=404)

        net_prev = {"pve:qemu:100": (time.monotonic() - 10.0, 2000, 1000, None, None)}
        res = await proxmox.poll_proxmox_host(FakeClientSession(responder=responder), cfg, net_prev=net_prev)

        self.assertTrue(res["online"])
        self.assertEqual(res["node"], "pve")
        self.assertEqual(res["cpu_pct"], 15.0)
        self.assertEqual(res["ram_pct"], 25.0)
        self.assertEqual(len(res["guests"]), 4)
        self.assertEqual(len(res["storages"]), 2)
        self.assertIsNotNone(res["tailscale_guest"])
        self.assertTrue(res["tailscale_guest"]["tunnel_up"])
        self.assertEqual(res["tailscale_guest"]["rx_bps"], 120.5)

        ha_g = next(g for g in res["guests"] if g["vmid"] == 100)
        self.assertEqual(ha_g["disk_used_gb"], 16.0)
        self.assertEqual(ha_g["disk_total_gb"], 60.0)
        self.assertEqual(ha_g["disk_allocated_gb"], 64.0)
        self.assertEqual(ha_g["disk_source"], "agent")
        self.assertEqual(ha_g["disks"][0]["used_gb"], 16.0)

        ts_g = next(g for g in res["guests"] if g["vmid"] == 103)
        self.assertEqual(ts_g["disk_used_gb"], 2.0)
        self.assertEqual(ts_g["disk_total_gb"], 8.0)
        self.assertEqual(ts_g["disk_pct"], 25.0)
        self.assertEqual(ts_g["disk_source"], "lxc")
        self.assertEqual(ts_g["disks"][0]["used_gb"], 2.0)

        st_vm = next(g for g in res["guests"] if g["vmid"] == 105)
        self.assertEqual(st_vm["disk_used_gb"], 10.0)
        self.assertEqual(st_vm["disk_total_gb"], 50.0)
        self.assertEqual(st_vm["disk_pct"], 20.0)
        self.assertEqual(st_vm["disk_source"], "storage")

        local_lvm = next(s for s in res["storages"] if s["name"] == "local-lvm")
        ha_att = next(a for a in local_lvm["attached_vms"] if a["vmid"] == 100)
        self.assertEqual(ha_att["used_gb"], 16.0)

        local_st = next(s for s in res["storages"] if s["name"] == "local")
        self.assertEqual(local_st["iso_count"], 1)
        self.assertEqual(local_st["backups"][0]["name"], "homeassistant")

        # Unconfigured & HTTP error branches
        self.assertFalse((await proxmox.poll_proxmox_host(FakeClientSession(), {}))["configured"])
        err_res = await proxmox.poll_proxmox_host(FakeClientSession(responses=[FakeResponse(status=401)]), cfg)
        self.assertEqual(err_res["error"], "Proxmox HTTP 401")


if __name__ == "__main__":
    unittest.main()
