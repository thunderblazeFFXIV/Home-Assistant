"""Proxmox VE REST API (`/api2/json/*`) connector for Home Hub.

Authenticates via stateless `PVEAPIToken=<token_id>=<token_secret>` headers over
HTTPS (`ssl=False` for self-signed Proxmox certificates).

Capabilities & endpoints:
- Guest power actions: `POST /api2/json/nodes/{node}/{qemu|lxc}/{vmid}/status/{action}`
- Cluster inventory & telemetry: `GET /api2/json/cluster/resources`, per-guest
  `/config`, per-storage `/content`, QEMU Guest Agent `/agent/get-fsinfo`, and
  Tailscale LXC `/interfaces` + `/rrddata?timeframe=hour`.

Pure disk/fsinfo/interface/RRD parsers live in `home_hub.helpers.network_helpers`.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import aiohttp

from .. import env_config
from ..helpers.network_helpers import (
    normalize_proxmox_rrd_history,
    parse_proxmox_fsinfo,
    parse_proxmox_guest_disks,
    parse_proxmox_ts_interfaces,
)

DEFAULT_PROXMOX_HOST = env_config.PROXMOX_HOST
DEFAULT_PROXMOX_PORT = env_config.PROXMOX_PORT
DEFAULT_PROXMOX_URL = f"https://{env_config.PROXMOX_HOST}:{env_config.PROXMOX_PORT}"


# --- Authentication & Guest Power Controls ---


def get_proxmox_headers(pve_cfg: dict[str, Any]) -> dict[str, str]:
    """Build Proxmox VE PVEAPIToken authorization header from config.

    Args:
        pve_cfg: Proxmox configuration dict containing ``token_id`` and ``token_secret``.

    Returns:
        Dict with ``Authorization`` header in ``PVEAPIToken=<id>=<secret>`` format, or an
        empty dict if either credential part is missing.
    """
    tok_id = str(pve_cfg.get("token_id") or "").strip()
    tok_sec = str(pve_cfg.get("token_secret") or "").strip()
    if not tok_id or not tok_sec:
        return {}
    return {"Authorization": f"PVEAPIToken={tok_id}={tok_sec}"}


async def proxmox_guest_action(
    session: aiohttp.ClientSession,
    pve_cfg: dict[str, Any],
    node: str,
    guest_type: str,
    vmid: int | str,
    action: str,
) -> dict[str, Any]:
    """Execute a Proxmox VE VM/LXC power action (start, stop, shutdown, reboot, reset).

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTPS requests.
        pve_cfg: Proxmox config dict with ``url``, ``token_id``, and ``token_secret``.
        node: Proxmox node name hosting the guest.
        guest_type: Guest hypervisor type (``"qemu"`` or ``"lxc"``).
        vmid: Numeric VM/container ID.
        action: Power control verb (``"start"``, ``"stop"``, ``"shutdown"``, ``"reboot"``,
            or ``"reset"``).

    Returns:
        Dict with ``ok`` (bool) and either ``status``/``data`` from Proxmox or ``error`` (str).

    Notes:
        Validates ``guest_type`` and ``action`` against strict allow-lists before issuing
        the POST request with ``ssl=False`` for self-signed Proxmox certificates.
    """
    url = str(pve_cfg.get("url") or "").strip().rstrip("/")
    hdrs = get_proxmox_headers(pve_cfg)
    g_type = str(guest_type or "qemu").strip().lower()
    act = str(action or "").strip().lower()
    # Reject unconfigured tokens or unsupported guest/action verbs before calling Proxmox.
    if not url or not hdrs:
        return {"ok": False, "error": "Proxmox API token not configured"}
    if g_type not in ("qemu", "lxc"):
        return {"ok": False, "error": f"Unsupported guest type: {g_type}"}
    if act not in ("start", "stop", "shutdown", "reboot", "reset"):
        return {"ok": False, "error": f"Unsupported guest action: {act}"}
    try:
        async with session.post(
            f"{url}/api2/json/nodes/{node}/{g_type}/{vmid}/status/{act}",
            headers=hdrs,
            timeout=aiohttp.ClientTimeout(total=10.0),
            ssl=False,
        ) as resp:
            body = await resp.json(content_type=None)
            return {"ok": resp.status == 200, "status": resp.status, "data": body}
    except Exception as err:
        return {"ok": False, "error": str(err)}


# --- Cluster, Guest & Storage Polling ---


async def poll_proxmox_host(
    session: aiohttp.ClientSession,
    pve_cfg: dict[str, Any],
    net_prev: dict[str, tuple[float, int, int, float | None, float | None]] | None = None,
) -> dict[str, Any]:
    """Poll Proxmox VE API using read-only API token for node stats, storages, guests, and Tailscale RRD.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTPS requests.
        pve_cfg: Proxmox config dict with ``url``, ``token_id``, and ``token_secret``.
        net_prev: Optional mutable state map keyed by ``"<node>:<type>:<vmid>"`` holding
            ``(monotonic_ts, netin_bytes, netout_bytes, last_rx_bps, last_tx_bps)`` tuples
            for deriving live guest throughput rates between polls.

    Returns:
        Dict with keys ``configured``, ``url``, ``token_id``, ``has_secret``, ``online``,
        ``node``, ``cpu_pct``, ``maxcpu``, ``ram_pct``, ``mem_used_gb``, ``mem_total_gb``,
        ``disk_pct``, ``disk_used_gb``, ``disk_total_gb``, ``uptime``, ``storages``
        (sorted list), ``guests`` (sorted running-first list), ``tailscale_guest`` (dict | None),
        and ``error`` (str | None).

    Notes:
        Side effects: mutates ``net_prev`` in place when provided. Fetches guest configs,
        storage contents, QEMU Guest Agent fsinfo, and Tailscale LXC interfaces/RRD in
        parallel, reconciles guest disk occupancy across a 4-tier accuracy cascade, and
        strips internal ``raw_type``/``node`` join keys before returning.
    """
    url = str(pve_cfg.get("url") or "").strip().rstrip("/")
    tok_id = str(pve_cfg.get("token_id") or "").strip()
    tok_sec = str(pve_cfg.get("token_secret") or "").strip()
    out: dict[str, Any] = {
        "configured": bool(url and tok_id and tok_sec),
        "url": url,
        "token_id": tok_id,
        "has_secret": bool(tok_sec),
        "online": False,
        "node": None,
        "cpu_pct": None,
        "maxcpu": None,
        "ram_pct": None,
        "mem_used_gb": None,
        "mem_total_gb": None,
        "disk_pct": None,
        "disk_used_gb": None,
        "disk_total_gb": None,
        "uptime": None,
        "storages": [],
        "guests": [],
        "tailscale_guest": None,
        "error": None,
    }
    if not out["configured"]:
        return out
    try:
        hdrs = get_proxmox_headers(pve_cfg)
        async with session.get(
            f"{url}/api2/json/cluster/resources",
            headers=hdrs,
            timeout=aiohttp.ClientTimeout(total=3.5),
            ssl=False,
        ) as resp:
            if resp.status != 200:
                out["error"] = f"Proxmox HTTP {resp.status}"
                return out
            body = await resp.json(content_type=None)
            items = body.get("data") if isinstance(body, dict) else []
            if not isinstance(items, list):
                return out
            out["online"] = True
            guests = []
            storages = []
            gb = float(1024 ** 3)
            mb = float(1024 ** 2)
            # Partition /cluster/resources rows into primary node, storage pools, and QEMU/LXC guests.
            for it in items:
                if not isinstance(it, dict):
                    continue
                t = it.get("type")
                if t == "node" and out["node"] is None:
                    out["node"] = it.get("node")
                    cpu_f = it.get("cpu")
                    mem = it.get("mem")
                    maxmem = it.get("maxmem")
                    disk = it.get("disk")
                    maxdisk = it.get("maxdisk")
                    out["cpu_pct"] = round(float(cpu_f) * 100.0, 1) if isinstance(cpu_f, (int, float)) else None
                    out["maxcpu"] = it.get("maxcpu")
                    if mem is not None and maxmem:
                        out["ram_pct"] = round((float(mem) / float(maxmem)) * 100.0, 1)
                        out["mem_used_gb"] = round(float(mem) / gb, 1)
                        out["mem_total_gb"] = round(float(maxmem) / gb, 1)
                    if disk is not None and maxdisk:
                        out["disk_pct"] = round((float(disk) / float(maxdisk)) * 100.0, 1)
                        out["disk_used_gb"] = round(float(disk) / gb, 1)
                        out["disk_total_gb"] = round(float(maxdisk) / gb, 1)
                    out["uptime"] = it.get("uptime")
                elif t == "storage":
                    s_max = float(it.get("maxdisk") or 0)
                    s_used = float(it.get("disk") or 0)
                    storages.append({
                        "name": str(it.get("storage") or "storage"),
                        "node": str(it.get("node") or out["node"] or "pve"),
                        "plugintype": str(it.get("plugintype") or ""),
                        "status": str(it.get("status") or "available"),
                        "used_gb": round(s_used / gb, 1) if s_max > 0 else None,
                        "total_gb": round(s_max / gb, 1) if s_max > 0 else None,
                        "pct": round((s_used / s_max) * 100.0, 1) if s_max > 0 else None,
                        "attached_vms": [],
                        "backups": [],
                        "iso_count": 0,
                    })
                elif t in ("qemu", "lxc"):
                    g_mem = float(it.get("mem") or 0)
                    g_maxmem = float(it.get("maxmem") or 0)
                    g_disk = float(it.get("disk") or 0)
                    g_maxdisk = float(it.get("maxdisk") or 0)
                    g_net_in = int(it.get("netin") or 0)
                    g_net_out = int(it.get("netout") or 0)
                    g_node_nm = str(it.get("node") or out["node"] or "pve")
                    g_status = str(it.get("status") or "unknown")
                    g_disk_used_gb: float | None = None
                    g_disk_total_gb: float | None = None
                    g_disk_pct: float | None = None
                    g_disk_source: str | None = "allocated" if g_maxdisk > 0 else None
                    # Proxmox reports live rootfs occupancy directly for LXC containers (not QEMU VMs).
                    if t == "lxc" and g_disk > 0 and g_maxdisk > 0:
                        g_disk_used_gb = round(g_disk / gb, 1)
                        g_disk_total_gb = round(g_maxdisk / gb, 1)
                        g_disk_pct = round((g_disk / g_maxdisk) * 100.0, 1)
                        g_disk_source = "lxc"
                    g_rx_bps: float | None = None
                    g_tx_bps: float | None = None
                    # Proxmox /cluster/resources exposes cumulative netin/netout byte counters
                    # refreshed roughly every 10-20s. Derive B/s from monotonic deltas, reset on
                    # counter wraps or >10m gaps, and hold the last rate for up to 22s between PVE
                    # ticks so charts do not dip to artificial 0 B/s readings.
                    if net_prev is not None and g_status == "running":
                        now_m = time.monotonic()
                        pkey = f"{g_node_nm}:{t}:{it.get('vmid')}"
                        prev_s = net_prev.get(pkey)
                        if prev_s is not None and len(prev_s) == 5:
                            p_ts, p_in, p_out, p_rx_r, p_tx_r = prev_s
                            dt_s = now_m - p_ts
                            if g_net_in < p_in or g_net_out < p_out or dt_s > 600.0:
                                net_prev[pkey] = (now_m, g_net_in, g_net_out, None, None)
                            elif g_net_in != p_in or g_net_out != p_out:
                                eff_dt = max(1.0, dt_s)
                                g_rx_bps = round((g_net_in - p_in) / eff_dt, 1)
                                g_tx_bps = round((g_net_out - p_out) / eff_dt, 1)
                                net_prev[pkey] = (now_m, g_net_in, g_net_out, g_rx_bps, g_tx_bps)
                            elif dt_s >= 22.0:
                                g_rx_bps = 0.0
                                g_tx_bps = 0.0
                                net_prev[pkey] = (now_m, g_net_in, g_net_out, 0.0, 0.0)
                            else:
                                g_rx_bps = p_rx_r
                                g_tx_bps = p_tx_r
                        else:
                            net_prev[pkey] = (now_m, g_net_in, g_net_out, None, None)
                    elif g_status != "running":
                        g_rx_bps = 0.0
                        g_tx_bps = 0.0
                    guests.append({
                        "vmid": it.get("vmid"),
                        "node": g_node_nm,
                        "name": str(it.get("name") or f"{t}-{it.get('vmid')}"),
                        "type": t.upper(),
                        "raw_type": t,
                        "status": g_status,
                        "cpu_pct": round(float(it.get("cpu", 0)) * 100.0, 1),
                        "maxcpu": it.get("maxcpu"),
                        "mem_mb": int(round(g_mem / mb)) if g_maxmem > 0 else None,
                        "maxmem_mb": int(round(g_maxmem / mb)) if g_maxmem > 0 else None,
                        "mem_pct": round((g_mem / g_maxmem) * 100.0, 1) if g_maxmem > 0 else None,
                        "disk_gb": round(g_maxdisk / gb, 1) if g_maxdisk > 0 else None,
                        "disk_used_gb": g_disk_used_gb,
                        "disk_total_gb": g_disk_total_gb,
                        "disk_allocated_gb": round(g_maxdisk / gb, 1) if g_maxdisk > 0 else None,
                        "disk_pct": g_disk_pct,
                        "disk_source": g_disk_source,
                        "uptime": it.get("uptime"),
                        "net_in_bytes": g_net_in,
                        "net_out_bytes": g_net_out,
                        "net_in_bps": g_rx_bps,
                        "net_out_bps": g_tx_bps,
                        "lan_ip": None,
                        "tailscale_ip": None,
                        "disks": [],
                        "storages": [],
                    })

            async def _fetch_guest_cfg(g_obj: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
                """Fetch VM/LXC hardware config to resolve attached disk slots and storage pools.

                Args:
                    g_obj: Guest summary dict containing ``node``, ``raw_type``, and ``vmid``.

                Returns:
                    Tuple ``(g_obj, config_dict)`` where ``config_dict`` is empty on error.
                """
                g_node = g_obj.get("node") or out["node"] or "pve"
                g_rt = g_obj.get("raw_type") or "qemu"
                g_id = g_obj.get("vmid")
                try:
                    async with session.get(
                        f"{url}/api2/json/nodes/{g_node}/{g_rt}/{g_id}/config",
                        headers=hdrs,
                        timeout=aiohttp.ClientTimeout(total=2.5),
                        ssl=False,
                    ) as cresp:
                        if cresp.status == 200:
                            cbody = await cresp.json(content_type=None)
                            cdata = cbody.get("data") if isinstance(cbody, dict) else {}
                            if isinstance(cdata, dict):
                                return g_obj, cdata
                except Exception:
                    pass
                return g_obj, {}

            async def _fetch_storage_content(s_obj: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
                """List volumes, backups, and ISOs stored in a single Proxmox storage pool.

                Args:
                    s_obj: Storage pool summary dict containing ``node`` and ``name``.

                Returns:
                    Tuple ``(s_obj, content_items)`` where ``content_items`` is empty on error.
                """
                s_node = s_obj.get("node") or out["node"] or "pve"
                s_nm = s_obj.get("name") or ""
                if not s_nm:
                    return s_obj, []
                try:
                    async with session.get(
                        f"{url}/api2/json/nodes/{s_node}/storage/{s_nm}/content",
                        headers=hdrs,
                        timeout=aiohttp.ClientTimeout(total=2.2),
                        ssl=False,
                    ) as sresp:
                        if sresp.status == 200:
                            sbody = await sresp.json(content_type=None)
                            sdata = sbody.get("data") if isinstance(sbody, dict) else []
                            if isinstance(sdata, list):
                                return s_obj, sdata
                except Exception:
                    pass
                return s_obj, []

            # Identify the dedicated Tailscale gateway guest (if present) for interface/RRD enrichment.
            ts_guest_ref = next(
                (g for g in guests if "tailscale" in str(g.get("name") or "").lower()),
                None,
            )

            async def _fetch_ts_interfaces(g_obj: dict[str, Any] | None) -> list[dict[str, Any]]:
                """Query network interfaces for a running Tailscale LXC to resolve LAN/tunnel IPs.

                Args:
                    g_obj: Tailscale guest summary dict, or ``None`` if no Tailscale guest exists.

                Returns:
                    List of Proxmox LXC interface dicts, or an empty list if stopped/non-LXC/failed.
                """
                if not g_obj or g_obj.get("status") != "running" or g_obj.get("raw_type") != "lxc":
                    return []
                g_node = g_obj.get("node") or out["node"] or "pve"
                g_id = g_obj.get("vmid")
                try:
                    async with session.get(
                        f"{url}/api2/json/nodes/{g_node}/lxc/{g_id}/interfaces",
                        headers=hdrs,
                        timeout=aiohttp.ClientTimeout(total=2.2),
                        ssl=False,
                    ) as iresp:
                        if iresp.status == 200:
                            ibody = await iresp.json(content_type=None)
                            idata = ibody.get("data") if isinstance(ibody, dict) else []
                            if isinstance(idata, list):
                                return idata
                except Exception:
                    pass
                return []

            async def _fetch_guest_rrd(g_obj: dict[str, Any] | None) -> list[dict[str, Any]]:
                """Fetch 1-hour RRD telemetry history for the Tailscale guest.

                Args:
                    g_obj: Guest summary dict, or ``None`` if no target guest exists.

                Returns:
                    List of raw Proxmox RRD sample dicts over ``timeframe=hour``, or ``[]`` on error.
                """
                if not g_obj:
                    return []
                g_node = g_obj.get("node") or out["node"] or "pve"
                g_rt = g_obj.get("raw_type") or "lxc"
                g_id = g_obj.get("vmid")
                try:
                    async with session.get(
                        f"{url}/api2/json/nodes/{g_node}/{g_rt}/{g_id}/rrddata?timeframe=hour",
                        headers=hdrs,
                        timeout=aiohttp.ClientTimeout(total=2.5),
                        ssl=False,
                    ) as rresp:
                        if rresp.status == 200:
                            rbody = await rresp.json(content_type=None)
                            rdata = rbody.get("data") if isinstance(rbody, dict) else []
                            if isinstance(rdata, list):
                                return rdata
                except Exception:
                    pass
                return []

            async def _fetch_qemu_fsinfo(g_obj: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
                """Query QEMU Guest Agent get-fsinfo for real in-guest filesystem occupancy.

                Args:
                    g_obj: Guest summary dict containing ``raw_type``, ``status``, ``node``, and ``vmid``.

                Returns:
                    Tuple ``(g_obj, fsinfo_list)`` where ``fsinfo_list`` is empty for non-QEMU,
                    stopped guests, or VMs without a responsive QEMU Guest Agent.
                """
                if g_obj.get("raw_type") != "qemu" or g_obj.get("status") != "running":
                    return g_obj, []
                g_node = g_obj.get("node") or out["node"] or "pve"
                g_id = g_obj.get("vmid")
                try:
                    async with session.get(
                        f"{url}/api2/json/nodes/{g_node}/qemu/{g_id}/agent/get-fsinfo",
                        headers=hdrs,
                        timeout=aiohttp.ClientTimeout(total=2.0),
                        ssl=False,
                    ) as fresp:
                        if fresp.status == 200:
                            fbody = await fresp.json(content_type=None)
                            fdata = fbody.get("data") if isinstance(fbody, dict) else {}
                            fres = fdata.get("result") if isinstance(fdata, dict) else []
                            if isinstance(fres, list):
                                return g_obj, fres
                except Exception:
                    pass
                return g_obj, []

            # Fan out all secondary per-guest, per-storage, and Tailscale queries concurrently.
            running_qemus = [g for g in guests if g.get("raw_type") == "qemu" and g.get("status") == "running"]
            cfg_results, st_results, fsinfo_results, ts_ifaces, ts_rrd = await asyncio.gather(
                asyncio.gather(*[_fetch_guest_cfg(g) for g in guests]),
                asyncio.gather(*[_fetch_storage_content(s) for s in storages]),
                asyncio.gather(*[_fetch_qemu_fsinfo(g) for g in running_qemus]),
                _fetch_ts_interfaces(ts_guest_ref),
                _fetch_guest_rrd(ts_guest_ref),
            )

            storage_by_name = {s["name"]: s for s in storages}
            guest_by_vmid = {str(g.get("vmid")): g for g in guests if g.get("vmid") is not None}

            # Index thin-provisioned volume occupancy by volid for fallback when guest-agent data is unavailable.
            vol_usage_by_volid: dict[str, tuple[float, float]] = {}
            for _s_obj, s_items in st_results:
                for ci in s_items:
                    if not isinstance(ci, dict):
                        continue
                    if str(ci.get("content") or "") not in ("images", "rootdir"):
                        continue
                    volid = str(ci.get("volid") or "").strip()
                    used_b = ci.get("used")
                    size_b = ci.get("size")
                    if volid and isinstance(used_b, (int, float)) and used_b > 0:
                        vol_usage_by_volid[volid] = (
                            float(used_b),
                            float(size_b) if isinstance(size_b, (int, float)) and size_b > 0 else 0.0,
                        )

            # Reconcile guest disk usage in accuracy order:
            # 1) LXC rootfs from /cluster/resources ("lxc")
            # 2) QEMU Guest Agent get-fsinfo ("agent")
            # 3) Storage-pool volume usage ("storage")
            # 4) Config-allocated primary disk capacity ("allocated")
            for g_obj, cdata in cfg_results:
                disks_found, pools_seen = parse_proxmox_guest_disks(cdata)
                g_obj["disks"] = disks_found
                g_obj["storages"] = pools_seen

                # Exclude optical/firmware/TPM/unused slots when summing allocated guest disk size.
                primary_alloc_gb = sum(
                    float(d["size_gb"])
                    for d in disks_found
                    if not d["is_cdrom"]
                    and not d["slot"].startswith(("efidisk", "tpmstate", "unused"))
                    and d.get("size_gb") is not None
                )
                if primary_alloc_gb > 0:
                    g_obj["disk_allocated_gb"] = round(primary_alloc_gb, 1)

                # Tier 1: Backfill LXC rootfs slot metrics from /cluster/resources.
                if g_obj.get("disk_source") == "lxc" and g_obj.get("disk_used_gb") is not None:
                    for d in disks_found:
                        if d["slot"] == "rootfs":
                            d["used_gb"] = g_obj["disk_used_gb"]
                            d["total_gb"] = g_obj["disk_total_gb"]
                            d["pct"] = g_obj["disk_pct"]
                            break

            # Tier 2: Apply QEMU Guest Agent in-guest filesystem metrics and per-slot breakdowns.
            for g_obj, fs_list in fsinfo_results:
                fs_summary = parse_proxmox_fsinfo(fs_list)
                if fs_summary["total_gb"] is not None:
                    g_obj["disk_used_gb"] = fs_summary["used_gb"]
                    g_obj["disk_total_gb"] = fs_summary["total_gb"]
                    g_obj["disk_pct"] = fs_summary["pct"]
                    g_obj["disk_source"] = "agent"
                    by_slot = fs_summary["by_slot"]
                    for d in g_obj.get("disks") or []:
                        slot_info = by_slot.get(str(d.get("slot") or "").lower())
                        if slot_info:
                            d["used_gb"] = slot_info["used_gb"]
                            d["total_gb"] = slot_info["total_gb"]
                            d["pct"] = slot_info["pct"]

            # Tier 3: Fall back to storage-pool thin-volume occupancy for guests still missing used_gb.
            if vol_usage_by_volid:
                for g_obj in guests:
                    if g_obj.get("disk_used_gb") is not None:
                        continue
                    g_used_b = 0.0
                    g_tot_b = 0.0
                    matched_any = False
                    for d in g_obj.get("disks") or []:
                        if d["is_cdrom"] or d["slot"].startswith(("efidisk", "tpmstate", "unused")):
                            continue
                        vu = vol_usage_by_volid.get(str(d.get("volid") or ""))
                        if not vu:
                            continue
                        matched_any = True
                        u_b, s_b = vu
                        g_used_b += u_b
                        eff_s_b = s_b if s_b > 0 else (float(d["size_gb"]) * gb if d.get("size_gb") else 0.0)
                        g_tot_b += eff_s_b
                        d["used_gb"] = round(u_b / gb, 1)
                        if eff_s_b > 0:
                            d["total_gb"] = round(eff_s_b / gb, 1)
                            d["pct"] = round((u_b / eff_s_b) * 100.0, 1)
                    if matched_any:
                        g_obj["disk_used_gb"] = round(g_used_b / gb, 1)
                        if g_tot_b > 0:
                            g_obj["disk_total_gb"] = round(g_tot_b / gb, 1)
                            g_obj["disk_pct"] = round((g_used_b / g_tot_b) * 100.0, 1)
                        g_obj["disk_source"] = "storage"

            # Tier 4: Default disk_total_gb to allocated size and cross-link guest disks onto storage pools.
            for g_obj in guests:
                if g_obj.get("disk_total_gb") is None and g_obj.get("disk_allocated_gb") is not None:
                    g_obj["disk_total_gb"] = g_obj["disk_allocated_gb"]
                    if g_obj.get("disk_source") is None:
                        g_obj["disk_source"] = "allocated"

                per_pool_disks: dict[str, list[dict[str, Any]]] = {}
                for d in g_obj.get("disks") or []:
                    per_pool_disks.setdefault(d["storage"], []).append(d)
                for p_nm, p_disks in per_pool_disks.items():
                    s_ref = storage_by_name.get(p_nm)
                    if s_ref is not None:
                        primary_disks = [
                            d for d in p_disks
                            if not d["is_cdrom"] and not d["slot"].startswith(("efidisk", "tpmstate"))
                        ]
                        display_disks = primary_disks if primary_disks else p_disks
                        used_vals = [float(d["used_gb"]) for d in display_disks if d.get("used_gb") is not None]
                        alloc_vals = [float(d["size_gb"]) for d in display_disks if d.get("size_gb") is not None]
                        s_ref["attached_vms"].append({
                            "vmid": g_obj.get("vmid"),
                            "name": g_obj["name"],
                            "status": g_obj["status"],
                            "slots": [d["slot"] for d in display_disks],
                            "sizes": [d["size"] for d in display_disks if d["size"]],
                            "used_gb": round(sum(used_vals), 1) if used_vals else None,
                            "alloc_gb": round(sum(alloc_vals), 1) if alloc_vals else None,
                            "is_cdrom": all(d["is_cdrom"] for d in p_disks),
                        })

            # Aggregate per-pool backup counts, ISO totals, and any unlinked VM/LXC disk images.
            for s_obj, s_items in st_results:
                bkp_counts: dict[str, int] = {}
                iso_cnt = 0
                img_vmids: set[str] = set()
                attached_vmids = {str(av.get("vmid")) for av in s_obj["attached_vms"]}
                for ci in s_items:
                    if not isinstance(ci, dict):
                        continue
                    ctype = str(ci.get("content") or "")
                    cvmid = str(ci.get("vmid")) if ci.get("vmid") is not None else ""
                    if ctype == "backup":
                        key_b = cvmid or "host"
                        bkp_counts[key_b] = bkp_counts.get(key_b, 0) + 1
                    elif ctype == "iso":
                        iso_cnt += 1
                    elif ctype in ("images", "rootdir") and cvmid and cvmid not in attached_vmids:
                        img_vmids.add(cvmid)
                s_obj["iso_count"] = iso_cnt
                bkp_list = []
                for bk_id, bk_cnt in sorted(bkp_counts.items()):
                    g_ref = guest_by_vmid.get(bk_id)
                    bkp_list.append({
                        "vmid": int(bk_id) if bk_id.isdigit() else None,
                        "name": g_ref["name"] if g_ref else (f"VM {bk_id}" if bk_id.isdigit() else "Backups"),
                        "count": bk_cnt,
                    })
                s_obj["backups"] = bkp_list
                # Surface any pool-resident disk volumes whose VMID wasn't already linked via /config.
                for ivm in sorted(img_vmids):
                    g_ref = guest_by_vmid.get(ivm)
                    if g_ref:
                        s_obj["attached_vms"].append({
                            "vmid": g_ref.get("vmid"),
                            "name": g_ref["name"],
                            "status": g_ref["status"],
                            "slots": ["disk"],
                            "sizes": [],
                            "is_cdrom": False,
                        })
                s_obj["attached_vms"].sort(key=lambda a: (0 if a["status"] == "running" else 1, a["name"].lower()))

            # Populate the dedicated Tailscale gateway summary with interface IPs and 1-hour RRD history.
            if ts_guest_ref is not None:
                ts_net = parse_proxmox_ts_interfaces(ts_ifaces)
                ts_hist, last_rrd_rx, last_rrd_tx = normalize_proxmox_rrd_history(ts_rrd, limit=60)

                # On the first poll before a net_prev delta exists, seed rates from the latest RRD point.
                if ts_guest_ref.get("net_in_bps") is None and last_rrd_rx is not None:
                    ts_guest_ref["net_in_bps"] = last_rrd_rx
                if ts_guest_ref.get("net_out_bps") is None and last_rrd_tx is not None:
                    ts_guest_ref["net_out_bps"] = last_rrd_tx
                if ts_net["lan_ip"]:
                    ts_guest_ref["lan_ip"] = ts_net["lan_ip"]
                if ts_net["tailscale_ip"]:
                    ts_guest_ref["tailscale_ip"] = ts_net["tailscale_ip"]

                out["tailscale_guest"] = {
                    "vmid": ts_guest_ref.get("vmid"),
                    "name": ts_guest_ref.get("name"),
                    "type": ts_guest_ref.get("type"),
                    "status": ts_guest_ref.get("status"),
                    "uptime": ts_guest_ref.get("uptime"),
                    "cpu_pct": ts_guest_ref.get("cpu_pct"),
                    "mem_mb": ts_guest_ref.get("mem_mb"),
                    "maxmem_mb": ts_guest_ref.get("maxmem_mb"),
                    "lan_ip": ts_net["lan_ip"],
                    "mac": ts_net["mac"],
                    "tailscale_ip": ts_net["tailscale_ip"],
                    "tailscale_ipv6": ts_net["tailscale_ipv6"],
                    "tunnel_up": ts_net["tunnel_up"],
                    "net_in_bytes": ts_guest_ref.get("net_in_bytes", 0),
                    "net_out_bytes": ts_guest_ref.get("net_out_bytes", 0),
                    "rx_bps": ts_guest_ref.get("net_in_bps"),
                    "tx_bps": ts_guest_ref.get("net_out_bps"),
                    "history_1h": ts_hist,
                }

            # Strip internal join keys before serializing payload to callers.
            for g_obj in guests:
                g_obj.pop("raw_type", None)
                g_obj.pop("node", None)
            for s_obj in storages:
                s_obj.pop("node", None)

            guests.sort(key=lambda g: (0 if g["status"] == "running" else 1, g["name"].lower()))
            storages.sort(key=lambda s: s["name"].lower())
            out["guests"] = guests
            out["storages"] = storages
    except Exception as err:
        out["error"] = str(err)
    return out


__all__ = [
    "DEFAULT_PROXMOX_HOST",
    "DEFAULT_PROXMOX_PORT",
    "DEFAULT_PROXMOX_URL",
    "get_proxmox_headers",
    "poll_proxmox_host",
    "proxmox_guest_action",
]
