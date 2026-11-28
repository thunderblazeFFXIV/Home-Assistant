"""Matter commissioning & Leviton auto-pairing orchestrator (action=matter_autopair).

Exposes live Matter node discovery, manual-code commissioning, and a bounded
background auto-pairing loop that matches commissionable Leviton Matter
switches against existing cloud light entities, commissions them (falling back
to direct IP + PIN when multiple switches share a discriminator), and copies
friendly names, areas, and labels onto the new Matter devices.

Runtime state and task handle live in ``hass.data[DOMAIN]`` under
``matter_autopair_state`` and ``matter_autopair_task``.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Any

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant

from .shared import DOMAIN, _LOGGER, _pooled_session


async def handle_matter_autopair(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle `action=matter_autopair` modes: `status`, `discover`, `commission`, `start`, and `stop`.

    Args:
        hass: Active Home Assistant instance providing the Matter integration client,
            light entity components, device/entity registries, and task runner.
        request: Incoming aiohttp web request with query parameters:
            - `mode`: Operation mode (`"status"`, `"discover"`, `"commission"`,
              `"start"`, or `"stop"`; defaults to `"status"`).
            - `minutes`: Auto-pair loop duration in minutes clamped to `[1.0, 30.0]`
              (defaults to `15.0`).
            - `code` / `network_only`: Used by `mode=commission` for manual/QR pairing.

    Returns:
        JSON `web.Response` whose shape depends on `mode`:
        - `discover`: `{"ok": True, "count": int, "commissionable": list[dict]}`.
        - `commission`: `{"ok": True, "node_id", "vendor_name", "product_name",
          "serial_number", "available"}` (or error with 400/500/503 status).
        - `start` / `stop` / `status`: `{"ok": True, "state": ap_state}` reflecting
          `hass.data[DOMAIN]["matter_autopair_state"]`.

    Notes:
        - `start` cancels any previously running auto-pair task before spawning a new
          bounded `_autopair_loop` task stored in `hass.data[DOMAIN]["matter_autopair_task"]`.
    """
    mode_ap = request.query.get("mode", "status").strip().lower()
    # Clamp auto-pair session window between 1 and 30 minutes
    try:
        dur_min = max(1.0, min(30.0, float(request.query.get("minutes", "15"))))
    except ValueError:
        dur_min = 15.0
    domain_data = hass.data.setdefault(DOMAIN, {})
    ap_state = domain_data.setdefault("matter_autopair_state", {
        "running": False,
        "started_at": None,
        "expires_at": None,
        "scans": 0,
        "total_paired": 0,
        "total_leviton": 36,
        "newly_paired": [],
        "errors": [],
        "last_scan": None,
    })
    old_task = domain_data.get("matter_autopair_task")

    # Mode 1: One-shot mDNS discovery of currently commissionable Matter nodes
    if mode_ap == "discover":
        from homeassistant.components.matter import get_matter

        m_client = getattr(get_matter(hass), "matter_client", None)
        if m_client is None:
            return web.json_response({"ok": False, "error": "Matter client unavailable"}, status=503)
        try:
            found = await asyncio.wait_for(m_client.discover_commissionable_nodes(), timeout=15.0)
        except Exception as err:
            return web.json_response({"ok": False, "error": f"{type(err).__name__}: {err}"}, status=500)
        nodes_out = []
        for nf in (found or []):
            nodes_out.append({
                "instance_name": getattr(nf, "instance_name", None),
                "host_name": getattr(nf, "host_name", None),
                "device_name": getattr(nf, "device_name", None),
                "vendor_id": getattr(nf, "vendor_id", None),
                "product_id": getattr(nf, "product_id", None),
                "long_discriminator": getattr(nf, "long_discriminator", None),
                "commissioning_mode": getattr(nf, "commissioning_mode", None),
                "addresses": list(getattr(nf, "addresses", []) or []),
                "port": getattr(nf, "port", None),
            })
        return web.json_response({"ok": True, "count": len(nodes_out), "commissionable": nodes_out})

    # Mode 2: Direct one-off commissioning using a QR payload or numeric manual pairing code
    if mode_ap == "commission":
        from homeassistant.components.matter import get_matter

        # Strip formatting hyphens and stray whitespace from QR/manual pairing codes
        code = re.sub(r"[^0-9A-Za-z\-:.]", "", request.query.get("code", "").strip()).replace("-", "")
        if not code:
            return web.json_response({"ok": False, "error": "Missing code parameter"}, status=400)
        net_only = request.query.get("network_only", "1").strip().lower() not in ("0", "false", "no")
        m_client = getattr(get_matter(hass), "matter_client", None)
        if m_client is None:
            return web.json_response({"ok": False, "error": "Matter client unavailable"}, status=503)
        try:
            node = await asyncio.wait_for(
                m_client.commission_with_code(code=code, network_only=net_only),
                timeout=60.0,
            )
            di = getattr(node, "device_info", None)
            return web.json_response({
                "ok": True,
                "node_id": getattr(node, "node_id", str(node)),
                "vendor_name": getattr(di, "vendorName", None),
                "product_name": getattr(di, "productName", None),
                "serial_number": getattr(di, "serialNumber", None),
                "available": getattr(node, "available", None),
            })
        except Exception as err:
            return web.json_response({
                "ok": False,
                "error": f"{type(err).__name__}: {err}",
                "network_only": net_only,
            }, status=500)

    # Mode 3: Cancel an in-flight background auto-pair loop
    if mode_ap == "stop":
        if old_task is not None and not old_task.done():
            old_task.cancel()
        ap_state["running"] = False
        return web.json_response({"ok": True, "state": ap_state})

    # Mode 4: Launch bounded background auto-pairing loop for Leviton Matter switches
    if mode_ap == "start":
        if old_task is not None and not old_task.done():
            old_task.cancel()

        async def _autopair_loop() -> None:
            """Poll commissionable Matter nodes until deadline or all Leviton switches pair.

            Returns:
                None. Continuously indexes cloud Leviton light entities, matches
                discovered Matter nodes, commissions unpaired switches (using IP+PIN
                fallback on discriminator collisions), copies friendly names/areas/labels
                onto Matter device registry entries, and updates `ap_state` in place.
            """
            from homeassistant.components.matter import get_matter
            from homeassistant.helpers import device_registry as dr_mod
            from homeassistant.helpers import entity_registry as er_mod

            now_ts = time.time()
            deadline = now_ts + (dur_min * 60.0)
            ap_state.update({
                "running": True,
                "started_at": time.strftime("%H:%M:%S"),
                "expires_at": time.strftime("%H:%M:%S", time.localtime(deadline)),
                "scans": 0,
                "newly_paired": [],
                "errors": [],
            })
            try:
                while time.time() < deadline:
                    ap_state["scans"] += 1
                    ap_state["last_scan"] = time.strftime("%H:%M:%S")
                    m_client_ap = getattr(get_matter(hass), "matter_client", None)
                    if m_client_ap is None:
                        await asyncio.sleep(10.0)
                        continue

                    # Build lookup tables from existing Leviton cloud light entities for cross-matching
                    dev_reg_ap = dr_mod.async_get(hass)
                    ent_reg_ap = er_mod.async_get(hass)
                    l_comp = hass.data.get("entity_components", {}).get("light")
                    by_d: dict[int, list[dict[str, Any]]] = {}
                    by_s: dict[str, dict[str, Any]] = {}
                    by_mac: dict[str, dict[str, Any]] = {}
                    by_ip: dict[str, dict[str, Any]] = {}
                    if l_comp is not None:
                        for st_l in hass.states.async_all("light"):
                            e_o = l_comp.get_entity(st_l.entity_id)
                            sw = getattr(e_o, "_switch", None) if e_o else None
                            if sw is not None:
                                d = getattr(sw, "data", {}) or {}
                                er_e = ent_reg_ap.async_get(st_l.entity_id)
                                mac_l = str(d.get("mac") or "").lower().replace("-", ":")
                                inf = {
                                    "entity_id": st_l.entity_id,
                                    "name": st_l.attributes.get("friendly_name"),
                                    "qr": d.get("matterQRCode"),
                                    "code": d.get("matterManualCode"),
                                    "serial": d.get("serial"),
                                    "model": d.get("model"),
                                    "mac": mac_l,
                                    "ip": str(d.get("localIP") or ""),
                                    "area_id": er_e.area_id if er_e else None,
                                    "labels": sorted(er_e.labels or set()) if er_e else ["lights"],
                                }
                                if d.get("matterDiscriminator") is not None:
                                    by_d.setdefault(int(d["matterDiscriminator"]), []).append(inf)
                                if d.get("serial"):
                                    by_s[str(d["serial"]).upper()] = inf
                                if mac_l:
                                    by_mac[mac_l] = inf
                                if inf["ip"]:
                                    by_ip[inf["ip"]] = inf

                    def _match_node_to_leviton(nf_obj: Any) -> tuple[dict[str, Any] | None, str | None]:
                        """Match a commissionable Matter node to a known Leviton switch via EUI-64 MAC, IPv4, or discriminator.

                        Args:
                            nf_obj: Commissionable node descriptor returned by
                                `matter_client.discover_commissionable_nodes()`.

                        Returns:
                            Tuple `(switch_info, ipv4_addr)` where `switch_info` is the
                            matched Leviton metadata dict (or `None` if unmatched) and
                            `ipv4_addr` is the first IPv4 address advertised by the node.
                        """
                        addrs = list(getattr(nf_obj, "addresses", []) or [])
                        ipv4 = next((a for a in addrs if "." in str(a)), None)
                        # 1. Exact MAC from IPv6 EUI-64 (invert RFC 4291 universal/local bit via ^ 0x02)
                        for a in addrs:
                            s_a = str(a).lower().split("%")[0]
                            m6 = re.search(r"([0-9a-f]{1,4}):([0-9a-f]{2})ff:fe([0-9a-f]{2}):([0-9a-f]{1,4})$", s_a)
                            if m6:
                                p1 = m6.group(1).zfill(4)
                                b0 = int(p1[:2], 16) ^ 0x02
                                b1 = int(p1[2:], 16)
                                b2 = int(m6.group(2), 16)
                                b3 = int(m6.group(3), 16)
                                p4 = m6.group(4).zfill(4)
                                b4 = int(p4[:2], 16)
                                b5 = int(p4[2:], 16)
                                mac_g = f"{b0:02x}:{b1:02x}:{b2:02x}:{b3:02x}:{b4:02x}:{b5:02x}"
                                if mac_g in by_mac:
                                    return by_mac[mac_g], ipv4
                        # 2. Exact IPv4 match
                        if ipv4 and ipv4 in by_ip:
                            return by_ip[ipv4], ipv4
                        # 3. Fallback to any unpaired switch sharing this discriminator
                        ld_v = getattr(nf_obj, "long_discriminator", None)
                        if ld_v is not None and int(ld_v) in by_d:
                            cands = by_d[int(ld_v)]
                            for c in cands:
                                if str(c.get("serial") or "").upper() not in paired_s:
                                    return c, ipv4
                            return cands[0], ipv4
                        return None, ipv4

                    def _manual_code_to_pin(manual_code: str) -> int | None:
                        """Decode the 27-bit Matter setup PIN from an 11- or 21-digit manual pairing code.

                        Args:
                            manual_code: Raw manual pairing code string (with or without hyphens).

                        Returns:
                            27-bit integer setup PIN per Matter specification bit layout, or
                            `None` if the stripped digit string is not 11 or 21 digits long.
                        """
                        digs = re.sub(r"\D", "", str(manual_code or ""))
                        if len(digs) not in (11, 21):
                            return None
                        # Chunk 1 holds low 14 bits of the PIN; chunk 2 holds upper 13 bits
                        c1 = int(digs[1:6])
                        c2 = int(digs[6:10])
                        return (c1 & 0x3FFF) | ((c2 & 0x1FFF) << 14)

                    # Fall back to expected fleet size (36) if cloud light entities have not finished loading
                    ap_state["total_leviton"] = len(by_s) or 36
                    paired_s: set[str] = set()
                    for nd in (m_client_ap.get_nodes() or []):
                        di = getattr(nd, "device_info", None)
                        ser = str(getattr(di, "serialNumber", "") or "").upper()
                        if ser and ser in by_s:
                            paired_s.add(ser)
                    ap_state["total_paired"] = len(paired_s)

                    # Stop early once every known Leviton switch is paired on Matter
                    if len(by_s) > 0 and len(paired_s) >= len(by_s):
                        break

                    # Scan LAN via mDNS for switches currently in commissioning mode
                    try:
                        found = await asyncio.wait_for(
                            m_client_ap.discover_commissionable_nodes(),
                            timeout=12.0,
                        )
                    except Exception:
                        found = []

                    # Commission each matched, unpaired Leviton switch discovered in this scan
                    for n_f in (found or []):
                        m_sw, node_ip = _match_node_to_leviton(n_f)
                        if not m_sw:
                            continue
                        ser_u = str(m_sw.get("serial") or "").upper()
                        if ser_u in paired_s:
                            continue
                        use_c = str(m_sw.get("qr") or str(m_sw.get("code") or "").replace("-", ""))
                        if not use_c:
                            continue
                        try:
                            # If discriminator is shared by >1 switch, commission directly by IP + PIN to avoid mDNS collision!
                            ld_n = getattr(n_f, "long_discriminator", None)
                            has_collision = ld_n is not None and len(by_d.get(int(ld_n), [])) > 1
                            pin_val = _manual_code_to_pin(str(m_sw.get("code") or ""))
                            if has_collision and node_ip and pin_val:
                                p_nd = await asyncio.wait_for(
                                    m_client_ap.commission_on_network(
                                        setup_pin_code=pin_val,
                                        ip_addr=node_ip,
                                    ),
                                    timeout=35.0,
                                )
                            else:
                                p_nd = await asyncio.wait_for(
                                    m_client_ap.commission_with_code(code=use_c, network_only=True),
                                    timeout=35.0,
                                )
                            paired_s.add(ser_u)
                            ap_state["total_paired"] = len(paired_s)
                            ap_state["newly_paired"].append({
                                "name": m_sw["name"],
                                "model": m_sw["model"],
                                "area_id": m_sw["area_id"],
                                "node_id": getattr(p_nd, "node_id", str(p_nd)),
                                "at": time.strftime("%H:%M:%S"),
                            })
                        except Exception as perr:
                            # Retain only the 12 most recent pairing errors to bound state memory
                            ap_state["errors"] = (ap_state["errors"] + [f"{m_sw['name']}: {type(perr).__name__}"])[-12:]

                    # Auto-name & assign Area/Labels on all paired Leviton Matter devices
                    for dev in list(dev_reg_ap.devices.values()):
                        if not dev.serial_number:
                            continue
                        lm = by_s.get(str(dev.serial_number).upper())
                        if lm and (dev.manufacturer or "").lower().startswith("leviton"):
                            upd_d: dict[str, Any] = {}
                            if lm["name"] and dev.name_by_user != lm["name"]:
                                upd_d["name_by_user"] = lm["name"]
                            if lm.get("area_id") and dev.area_id != lm["area_id"]:
                                upd_d["area_id"] = lm["area_id"]
                            desired_l = set(dev.labels or set()) | set(lm.get("labels") or ["lights"])
                            if desired_l != set(dev.labels or set()):
                                upd_d["labels"] = desired_l
                            if upd_d:
                                dev_reg_ap.async_update_device(dev.id, **upd_d)

                    if len(by_s) > 0 and len(paired_s) >= len(by_s):
                        break
                    await asyncio.sleep(8.0)
            finally:
                ap_state["running"] = False

        domain_data["matter_autopair_task"] = hass.async_create_task(_autopair_loop())
        # Yield briefly so the loop initializes ap_state timestamps before we return status
        await asyncio.sleep(0.2)

    return web.json_response({"ok": True, "state": ap_state})

