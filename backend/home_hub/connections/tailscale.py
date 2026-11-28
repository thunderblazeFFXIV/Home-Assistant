"""Read-only local Tailscale telemetry connector for Home Hub.

Polls the unauthenticated LAN telemetry endpoint configured via
`TAILSCALE_TELEMETRY_URL` (serving `tailscale status --json` over HTTP/HTTPS
with `ssl=False`), normalizes self/peer metadata, decodes Apple hardware model
identifiers, and computes per-peer throughput rates from cumulative byte deltas.
"""

from __future__ import annotations

import time
from typing import Any

import aiohttp

from .. import env_config
from ..helpers.network_helpers import (
    APPLE_HARDWARE_MODELS,
    decode_apple_model,
    extract_tailscale_routes,
)
from ..shared import _parse_iso_epoch

DEFAULT_TAILSCALE_TELEMETRY_URL = env_config.TAILSCALE_TELEMETRY_URL


async def poll_tailscale_telemetry(
    session: aiohttp.ClientSession,
    telemetry_url: str,
    peer_prev: dict[str, tuple[float, int, int]] | None = None,
) -> dict[str, Any]:
    """Poll optional local read-only Tailscale telemetry JSON (`tailscale status --json`)."""
    url = str(telemetry_url or "").strip()
    out: dict[str, Any] = {
        "telemetry_url": url,
        "telemetry_online": False,
        "telemetry_error": None,
        "backend_state": None,
        "version": None,
        "tailnet": None,
        "self": None,
        "is_exit_node": False,
        "subnet_routes": [],
        "peers": [],
        "peers_total": 0,
        "peers_online": 0,
        "peers_active": 0,
        "peers_direct": 0,
        "peers_relayed": 0,
        "total_peer_rx_bytes": 0,
        "total_peer_tx_bytes": 0,
    }
    if not url:
        return out
    try:
        # Short timeout so an offline optional telemetry sidecar does not stall Network Hub polls.
        async with session.get(
            url,
            timeout=aiohttp.ClientTimeout(total=1.8),
            ssl=False,
        ) as resp:
            if resp.status != 200:
                out["telemetry_error"] = f"HTTP {resp.status}"
                return out
            data = await resp.json(content_type=None)
            if not isinstance(data, dict) or ("Self" not in data and "BackendState" not in data):
                out["telemetry_error"] = "Invalid Tailscale JSON"
                return out

            out["telemetry_online"] = True
            out["backend_state"] = str(data.get("BackendState") or "")
            # Strip build/commit hash suffix (e.g. "1.76.1-t12345" -> "1.76.1").
            ver_raw = str(data.get("Version") or "")
            out["version"] = ver_raw.split("-", 1)[0] if ver_raw else None
            ct = data.get("CurrentTailnet") if isinstance(data.get("CurrentTailnet"), dict) else {}
            out["tailnet"] = str(ct.get("Name") or data.get("MagicDNSSuffix") or "").strip() or None

            self_obj = data.get("Self") if isinstance(data.get("Self"), dict) else {}
            self_ips = [str(x) for x in (self_obj.get("TailscaleIPs") or []) if x]
            # Prefer IPv4 address when both IPv4 and IPv6 Tailscale IPs are present.
            self_v4 = next((x for x in self_ips if "." in x), self_ips[0] if self_ips else None)
            raw_routes = list(self_obj.get("PrimaryRoutes") or []) + list(self_obj.get("AllowedIPs") or [])
            subnets, is_exit = extract_tailscale_routes(raw_routes, bool(self_obj.get("ExitNodeOption")))
            out["is_exit_node"] = is_exit
            out["subnet_routes"] = subnets
            out["self"] = {
                "hostname": str(self_obj.get("HostName") or "").strip(),
                "dns_name": str(self_obj.get("DNSName") or "").strip().rstrip("."),
                "os": str(self_obj.get("OS") or "").strip(),
                "tailscale_ip": self_v4,
                "relay": str(self_obj.get("Relay") or "").strip(),
                "online": bool(self_obj.get("Online", True)),
            }

            users_raw = data.get("User") if isinstance(data.get("User"), dict) else {}
            peers_raw = data.get("Peer") if isinstance(data.get("Peer"), dict) else {}
            now_m = time.monotonic()
            peers_list: list[dict[str, Any]] = []
            tot_rx = 0
            tot_tx = 0
            cnt_on = 0
            cnt_act = 0
            cnt_dir = 0
            cnt_rel = 0

            for pkey, pobj in peers_raw.items():
                if not isinstance(pobj, dict):
                    continue
                p_ips = [str(x) for x in (pobj.get("TailscaleIPs") or []) if x]
                p_v4 = next((x for x in p_ips if "." in x), p_ips[0] if p_ips else "")
                p_host = str(pobj.get("HostName") or "").strip()
                p_dns = str(pobj.get("DNSName") or "").strip().rstrip(".")
                p_dns_short = p_dns.split(".", 1)[0] if p_dns else ""
                p_uid = str(pobj.get("UserID") or "")
                u_obj = users_raw.get(p_uid) if isinstance(users_raw.get(p_uid), dict) else {}
                p_owner = str(u_obj.get("DisplayName") or u_obj.get("LoginName") or "").strip()
                p_first_name = p_owner.split(" ", 1)[0].strip() if p_owner and "@" not in p_owner else ""

                # Prefer MagicDNS short label when HostName is blank or generic "localhost".
                raw_slug = (
                    p_dns_short
                    if (not p_host or p_host.lower() in ("localhost", "localhost.localdomain")) and p_dns_short
                    else (p_host or p_dns_short or p_v4 or str(pkey)[:10])
                )
                p_model = decode_apple_model(raw_slug)
                if p_model:
                    p_name = f"{p_first_name}'s {p_model}" if p_first_name else p_model
                else:
                    p_name = raw_slug
                p_online = bool(pobj.get("Online"))
                p_active = bool(pobj.get("Active"))
                p_rx = int(pobj.get("RxBytes") or 0)
                p_tx = int(pobj.get("TxBytes") or 0)
                p_cur = str(pobj.get("CurAddr") or "").strip()
                p_rel = str(pobj.get("Relay") or "").strip()
                # Non-empty CurAddr indicates a direct WireGuard UDP path; otherwise DERP relay or idle.
                if p_cur:
                    conn_type = "Direct"
                elif p_rel and (p_active or p_online):
                    conn_type = "Relay"
                else:
                    conn_type = "Idle"

                # Derive B/s from monotonic deltas, rejecting sub-1.5s bursts, stale gaps, and counter resets.
                p_rx_bps: float | None = None
                p_tx_bps: float | None = None
                if peer_prev is not None:
                    prev_rec = peer_prev.get(str(pkey))
                    if prev_rec is not None:
                        pr_ts, pr_rx, pr_tx = prev_rec
                        dt_s = now_m - pr_ts
                        if 1.5 <= dt_s <= 600.0 and p_rx >= pr_rx and p_tx >= pr_tx:
                            p_rx_bps = round((p_rx - pr_rx) / dt_s, 1)
                            p_tx_bps = round((p_tx - pr_tx) / dt_s, 1)
                    peer_prev[str(pkey)] = (now_m, p_rx, p_tx)

                # Exclude single-host /32 and /128 entries so only advertised subnet CIDRs remain.
                p_routes = [
                    str(r).strip()
                    for r in (pobj.get("PrimaryRoutes") or [])
                    if str(r).strip() and not str(r).strip().endswith(("/32", "/128"))
                ]
                tot_rx += p_rx
                tot_tx += p_tx
                if p_online:
                    cnt_on += 1
                if p_active:
                    cnt_act += 1
                    if conn_type == "Direct":
                        cnt_dir += 1
                    elif conn_type == "Relay":
                        cnt_rel += 1

                peers_list.append({
                    "id": str(pobj.get("ID") or pkey),
                    "name": p_name,
                    "raw_name": raw_slug,
                    "dns_name": p_dns,
                    "owner": p_owner or None,
                    "device_model": p_model,
                    "os": str(pobj.get("OS") or "").strip(),
                    "tailscale_ip": p_v4,
                    "online": p_online,
                    "active": p_active,
                    "rx_bytes": p_rx,
                    "tx_bytes": p_tx,
                    "rx_bps": p_rx_bps,
                    "tx_bps": p_tx_bps,
                    "conn_type": conn_type,
                    "cur_addr": p_cur,
                    "relay": p_rel,
                    "exit_node": bool(pobj.get("ExitNode") or pobj.get("ExitNodeOption")),
                    "last_seen": _parse_iso_epoch(pobj.get("LastSeen")),
                    "last_handshake": _parse_iso_epoch(pobj.get("LastHandshake")),
                    "last_write": _parse_iso_epoch(pobj.get("LastWrite")),
                    "key_expiry": _parse_iso_epoch(pobj.get("KeyExpiry")),
                    "routes": p_routes,
                })

            # Order active peers first, then online, then offline, breaking ties by total bytes transferred.
            peers_list.sort(
                key=lambda p: (
                    0 if p["active"] else (1 if p["online"] else 2),
                    -(int(p["rx_bytes"]) + int(p["tx_bytes"])),
                    str(p["name"]).lower(),
                )
            )
            out["peers"] = peers_list
            out["peers_total"] = len(peers_list)
            out["peers_online"] = cnt_on
            out["peers_active"] = cnt_act
            out["peers_direct"] = cnt_dir
            out["peers_relayed"] = cnt_rel
            out["total_peer_rx_bytes"] = tot_rx
            out["total_peer_tx_bytes"] = tot_tx
    except Exception as err:
        out["telemetry_error"] = str(err) or "Unreachable"
    return out


__all__ = [
    "APPLE_HARDWARE_MODELS",
    "DEFAULT_TAILSCALE_TELEMETRY_URL",
    "decode_apple_model",
    "poll_tailscale_telemetry",
]
