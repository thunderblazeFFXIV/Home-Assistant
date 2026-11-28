"""ASUS GT-BE98 Pro router and AiMesh node connector for Home Hub.

Supports three transport paths against the main router and AiMesh node:
1. Home Assistant ``asuswrt`` integration introspection & state-machine sensors.
2. ASUS Router App HTTP(S) ``login.cgi`` / ``appGet.cgi`` JSON endpoints
   (authenticated with ``asus_token`` cookies and the Android DUTUtil User-Agent).
3. ``asyncssh`` CLI commands (Broadcom ``wl`` / ``nvram``) for zero-drop Guest
   Wi-Fi BSS toggling and radio/DHCP/SDN diagnostics.

Critical protocol quirk: ``appGet.cgi`` MUST fetch
``get_clientlist_from_json_database()`` in a separate POST from
``get_clientlist();get_cfg_clientlist()`` because the combined response exceeds
the router CGI output buffer. Pure payload parsing, OUI lookups, and Wi-Fi QR
helpers live in ``home_hub.helpers.network_helpers``.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import time
from typing import Any
from urllib.parse import quote as _url_quote

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.network_helpers import (
    OUI_VENDORS,
    _esc_wifi_qr,
    build_wifi_qr_data_uri,
    host_to_entity_slug,
    lookup_oui_vendor,
    parse_apg_password,
    parse_asus_appget_payload,
    parse_asus_guest_wifi_output,
)

MAIN_ROUTER_HOST = env_config.MAIN_ROUTER_HOST
AIMESH_NODE_HOST = env_config.AIMESH_NODE_HOST
GUEST_WIFI_SSID = env_config.GUEST_WIFI_SSID
# ASUS firmware requires the official Router App User-Agent on login.cgi and appGet.cgi.
ASUS_APPGET_UA = "asusrouter-Android-DUTUtil-1.0.0.245"


# --- Home Assistant asuswrt Integration & State Helpers ---


async def ensure_asuswrt_temp_sensors(hass: HomeAssistant) -> dict[str, Any]:
    """Enable the 5 disabled-by-default ASUS GT-BE98 Pro temperature sensors once and reload asuswrt.

    Args:
        hass: Active Home Assistant instance used to access the entity registry
            and reload ``asuswrt`` config entries.

    Returns:
        Result dictionary with keys:
        - ``enabled`` (``list[str]``): Entity IDs re-enabled during this call.
        - ``reloaded`` (``bool``): Whether at least one ``asuswrt`` config entry
          was reloaded after enabling sensors.
        - ``reload_err`` (``str``, optional): ``repr()`` of any config-entry reload failure.
        - ``err`` (``str``, optional): ``repr()`` of any unexpected outer exception.

    Notes:
        Mutates Home Assistant's entity registry and triggers an integration reload
        only when one or more thermal sensors were previously disabled.
    """
    res: dict[str, Any] = {"enabled": [], "reloaded": False}
    try:
        from homeassistant.helpers import entity_registry as er

        ent_reg = er.async_get(hass)
        router_slug = host_to_entity_slug(env_config.MAIN_ROUTER_HOST)
        # HA's built-in asuswrt integration registers CPU and radio thermal sensors disabled by default.
        temp_ids = (
            f"sensor.{router_slug}_cpu_temperature",
            f"sensor.{router_slug}_2_4ghz_temperature",
            f"sensor.{router_slug}_5ghz_temperature",
            f"sensor.{router_slug}_5ghz_temperature_radio_2",
            f"sensor.{router_slug}_6ghz_temperature",
        )
        # Re-enable any thermal sensor currently marked disabled in the entity registry.
        changed = False
        for eid in temp_ids:
            entry = ent_reg.async_get(eid)
            if entry is not None and entry.disabled_by is not None:
                ent_reg.async_update_entity(eid, disabled_by=None)
                res["enabled"].append(eid)
                changed = True
        # Reload asuswrt entries only when registry state changed so HA starts polling the sensors.
        if changed:
            for ce in hass.config_entries.async_entries("asuswrt"):
                try:
                    await hass.config_entries.async_reload(ce.entry_id)
                    res["reloaded"] = True
                except Exception as rl_err:
                    res["reload_err"] = repr(rl_err)
    except Exception as err:
        res["err"] = repr(err)
    return res


def discover_asuswrt_runtime(hass: HomeAssistant) -> tuple[list[Any], list[dict[Any, Any]]]:
    """Discover live HA asuswrt API objects and device maps from hass.data / config entry runtime_data.

    Args:
        hass: Active Home Assistant instance to introspect.

    Returns:
        Tuple ``(api_objs_found, dev_dicts_found)`` where:
        - ``api_objs_found`` is a list of runtime objects exposing
          ``async_get_connected_devices``.
        - ``dev_dicts_found`` is a list of internal ``devices`` / ``_devices`` dicts
          found on traversed wrapper objects.

    Notes:
        Performs a cycle-safe breadth-first traversal over ``hass.data["asuswrt"]``
        and ``runtime_data`` on all ``asuswrt`` config entries to stay compatible
        across Home Assistant versions.
    """
    # Collect top-level candidate roots from both legacy hass.data and modern config entry runtime_data.
    asus_objs: list[Any] = []
    aw_data = hass.data.get("asuswrt")
    if isinstance(aw_data, dict):
        asus_objs.extend(aw_data.values())
    elif aw_data is not None:
        asus_objs.append(aw_data)
    for ce in hass.config_entries.async_entries("asuswrt"):
        rd = getattr(ce, "runtime_data", None)
        if rd is not None:
            asus_objs.append(rd)
    # BFS over known wrapper attributes because HA's asuswrt object graph varies across releases;
    # tracking visited object IDs prevents infinite loops on cyclic references.
    seen_cands: set[int] = set()
    queue_objs: list[Any] = list(asus_objs)
    api_objs_found: list[Any] = []
    dev_dicts_found: list[dict[Any, Any]] = []
    while queue_objs:
        obj = queue_objs.pop(0)
        if obj is None or id(obj) in seen_cands:
            continue
        seen_cands.add(id(obj))
        # Expand nested mapping containers (e.g. entry_id -> runtime wrapper).
        if isinstance(obj, dict):
            for v in obj.values():
                if v is not None and id(v) not in seen_cands:
                    queue_objs.append(v)
            continue
        if hasattr(obj, "async_get_connected_devices"):
            api_objs_found.append(obj)
        # Follow common HA coordinator/router wrapper attributes to uncover the underlying API client.
        for sub_attr in ("router", "api", "_api", "asuswrt", "coordinator"):
            sub = getattr(obj, sub_attr, None)
            if sub is not None and id(sub) not in seen_cands:
                queue_objs.append(sub)
        # Collect internal device tables when exposed by the coordinator or router object.
        devs = getattr(obj, "devices", None)
        if not isinstance(devs, dict):
            devs = getattr(obj, "_devices", None)
        if isinstance(devs, dict):
            dev_dicts_found.append(devs)
    return api_objs_found, dev_dicts_found


async def poll_asus_live_devices(
    api_objs_found: list[Any],
    domain_data: dict[str, Any],
    cache_ttl: float = 30.0,
) -> dict[str, dict[str, Any]]:
    """Poll fresh live client names directly from HA's asuswrt API object (cached 30s).

    Args:
        api_objs_found: Discovered HA ``asuswrt`` runtime objects implementing
            ``async_get_connected_devices()``.
        domain_data: Mutable Home Hub domain store used to read and update
            ``asus_live_devs_cache``.
        cache_ttl: Minimum age in seconds before triggering a fresh router poll.

    Returns:
        Mapping of lowercase MAC address string to ``{"mac": str, "ip": str, "name": str}``.
        Returns the last cached device map (or ``{}``) if the cache is still fresh
        or all API objects fail.

    Notes:
        Mutates ``domain_data["asus_live_devs_cache"]`` only when a non-empty device
        snapshot is returned so transient poll failures preserve prior data.
    """
    live_cache = domain_data.get("asus_live_devs_cache") or {}
    # Refresh only when cache has expired and at least one API client is available.
    if time.time() - float(live_cache.get("ts") or 0) > cache_ttl and api_objs_found:
        fresh_map: dict[str, dict[str, Any]] = {}
        for api_o in api_objs_found:
            try:
                raw_live = await api_o.async_get_connected_devices()
                if isinstance(raw_live, dict):
                    for mk, dv in raw_live.items():
                        ms = str(mk or "").lower().strip()
                        if not ms:
                            continue
                        # Handle both pyasuswrt device objects and plain dicts across versions.
                        dip = str(
                            getattr(dv, "ip", None)
                            or (dv.get("ip") if isinstance(dv, dict) else None)
                            or ""
                        ).strip()
                        dnm = str(
                            getattr(dv, "name", None)
                            or (dv.get("name") if isinstance(dv, dict) else None)
                            or ""
                        ).strip()
                        fresh_map[ms] = {"mac": ms, "ip": dip, "name": dnm}
                    # Stop at the first API object that yields connected clients.
                    if fresh_map:
                        break
            except Exception:
                pass
        if fresh_map:
            live_cache = {"ts": time.time(), "devices": fresh_map}
            domain_data["asus_live_devs_cache"] = live_cache
    return live_cache.get("devices") or {}


def get_asus_router_info(hass: HomeAssistant) -> dict[str, Any]:
    """Read ASUS GT-BE98 Pro telemetry sensors from Home Assistant state machine.

    Args:
        hass: Active Home Assistant instance whose state machine holds the
            ``asuswrt`` router sensors.

    Returns:
        Dictionary of router telemetry values (``str | None`` per metric) with keys:
        ``name``, ``host``, ``download_speed``, ``upload_speed``, ``download_total``,
        ``upload_total``, ``devices_connected``, ``cpu_usage``, ``cpu_cores``
        (4-element list), ``memory_usage``, ``memory_used``, ``memory_free``,
        ``uptime``, ``last_boot``, ``cpu_temp``, ``temp_2g``, ``temp_5g``,
        ``temp_5g2``, and ``temp_6g``.
    """
    def _sval(eid: str) -> str | None:
        """Return an entity's state string, normalizing HA unavailable/unknown sentinels to None.

        Args:
            eid: Full Home Assistant entity ID to look up.

        Returns:
            The entity's state string, or ``None`` if the entity is missing or
            in the ``"unavailable"`` / ``"unknown"`` state.
        """
        st = hass.states.get(eid)
        return st.state if (st is not None and st.state not in ("unavailable", "unknown")) else None

    # Derive the HA sensor prefix from the configured router host.
    router_host = env_config.MAIN_ROUTER_HOST
    router_slug = host_to_entity_slug(router_host)
    return {
        "name": "ASUS GT-BE98 Pro",
        "host": router_host,
        "download_speed": _sval(f"sensor.{router_slug}_download_speed"),
        "upload_speed": _sval(f"sensor.{router_slug}_upload_speed"),
        "download_total": _sval(f"sensor.{router_slug}_download"),
        "upload_total": _sval(f"sensor.{router_slug}_upload"),
        "devices_connected": _sval(f"sensor.{router_slug}_devices_connected"),
        "cpu_usage": _sval(f"sensor.{router_slug}_cpu_usage"),
        "cpu_cores": [
            _sval(f"sensor.{router_slug}_cpu_core_1_usage"),
            _sval(f"sensor.{router_slug}_cpu_core_2_usage"),
            _sval(f"sensor.{router_slug}_cpu_core_3_usage"),
            _sval(f"sensor.{router_slug}_cpu_core_4_usage"),
        ],
        "memory_usage": _sval(f"sensor.{router_slug}_memory_usage"),
        "memory_used": _sval(f"sensor.{router_slug}_memory_used"),
        "memory_free": _sval(f"sensor.{router_slug}_memory_free"),
        "uptime": _sval(f"sensor.{router_slug}_uptime"),
        "last_boot": _sval(f"sensor.{router_slug}_last_boot"),
        "cpu_temp": _sval(f"sensor.{router_slug}_cpu_temperature"),
        "temp_2g": _sval(f"sensor.{router_slug}_2_4ghz_temperature"),
        "temp_5g": _sval(f"sensor.{router_slug}_5ghz_temperature"),
        "temp_5g2": _sval(f"sensor.{router_slug}_5ghz_temperature_radio_2"),
        "temp_6g": _sval(f"sensor.{router_slug}_6ghz_temperature"),
    }


# --- ASUS Router App (appGet.cgi) HTTP Connector ---


async def poll_asus_appget(
    hass: HomeAssistant,
    session: aiohttp.ClientSession,
    api_objs_found: list[Any],
    domain_data: dict[str, Any],
) -> dict[str, Any]:
    """Query ASUS GT-BE98 Pro appGet.cgi for the exact client table shown in the ASUS Router App
    (both Online across Main+AiMesh and full Offline list from get_clientlist + nmp_client_list).
    Cached for 30s; cleared on Sync Router.

    Args:
        hass: Active Home Assistant instance used to read ``asuswrt`` config entry credentials.
        session: Shared ``aiohttp.ClientSession`` for router HTTP(S) POST calls.
        api_objs_found: Discovered HA ``asuswrt`` objects inspected for existing host/port/token state.
        domain_data: Mutable Home Hub domain store caching ``asus_appget_cache``,
            ``asus_appget_token``, and ``asus_appget_base_url``.

    Returns:
        Snapshot dictionary with keys:
        - ``ok`` (``bool``): ``True`` when at least one online client was parsed.
        - ``ts`` (``float``): Unix epoch timestamp of the snapshot.
        - ``clients_by_mac`` (``dict[str, dict[str, Any]]``): Normalized client table keyed by MAC.
        - ``router_node_macs`` (``set[str]``): MAC addresses belonging to the router / AiMesh nodes.
        - ``online_count`` (``int``): Count of currently connected clients.
        - ``offline_count`` (``int``): Count of offline/historical clients.
        - ``error`` (``str | None``): Diagnostic error message if polling failed.

    Notes:
        CRITICAL: ``get_clientlist_from_json_database()`` MUST remain in its own separate POST from
        ``get_clientlist();get_cfg_clientlist()`` because the ~80KB JSON DB exceeds appGet's combined buffer.
    """
    # Return the cached snapshot immediately while within the 30-second TTL window.
    cache = domain_data.get("asus_appget_cache")
    if isinstance(cache, dict) and (time.time() - float(cache.get("ts") or 0)) < 30.0 and cache.get("ok"):
        return cache

    out: dict[str, Any] = {
        "ok": False,
        "ts": time.time(),
        "clients_by_mac": {},
        "router_node_macs": set(),
        "online_count": 0,
        "offline_count": 0,
        "error": None,
    }
    try:
        # Read router host, protocol, port, and login credentials from HA's asuswrt config entry.
        ce_list = list(hass.config_entries.async_entries("asuswrt"))
        if not ce_list:
            out["error"] = "No asuswrt config entry"
            return out
        ce_data = ce_list[0].data or {}
        host = str(ce_data.get("host") or env_config.MAIN_ROUTER_HOST).strip()
        proto = str(ce_data.get("protocol") or "https").strip().lower()
        if proto not in ("http", "https"):
            proto = "https"
        port_raw = ce_data.get("port")
        username = str(ce_data.get("username") or "").strip()
        password = str(ce_data.get("password") or "")
        ua = ASUS_APPGET_UA

        # Build candidate base URLs (ASUSWRT default HTTPS port comes from env_config when omitted in config_entries)
        cand_urls: list[str] = []
        # First inspect live pyasuswrt client for its exact host/port/token
        token = str(domain_data.get("asus_appget_token") or "").strip()
        cached_base = str(domain_data.get("asus_appget_base_url") or "").strip()
        if cached_base:
            cand_urls.append(cached_base)
        for obj in api_objs_found:
            for cand in (obj, getattr(obj, "_api", None), getattr(obj, "_connection", None)):
                if cand is None:
                    continue
                c_port = getattr(cand, "_port", None) or getattr(cand, "port", None)
                c_ssl = getattr(cand, "_use_https", None)
                if c_port:
                    c_proto = "https" if (c_ssl is True or (c_ssl is None and proto == "https")) else "http"
                    u_c = f"{c_proto}://{host}:{c_port}"
                    if u_c not in cand_urls:
                        cand_urls.append(u_c)
                # Opportunistically reuse an active session token from pyasuswrt to avoid redundant logins.
                if not token:
                    t_attr = getattr(cand, "_token", None) or getattr(cand, "token", None)
                    if isinstance(t_attr, str) and len(t_attr) > 8:
                        token = t_attr.strip()
                    else:
                        h_attr = getattr(cand, "_header", None) or getattr(cand, "_headers", None)
                        if isinstance(h_attr, dict):
                            ck = str(h_attr.get("cookie") or h_attr.get("Cookie") or "")
                            m_tk = re.search(r"asus_token=([^;\s]+)", ck)
                            if m_tk:
                                token = m_tk.group(1).strip()

        # Append configured entry URL and standard ASUS HTTPS/HTTP fallbacks in priority order.
        if port_raw and str(port_raw) not in ("0", ""):
            u_cfg = f"{proto}://{host}:{port_raw}"
            if u_cfg not in cand_urls:
                cand_urls.append(u_cfg)
        https_port = env_config.MAIN_ROUTER_HTTPS_PORT
        for u_def in (f"https://{host}:{https_port}", f"https://{host}", f"http://{host}"):
            if u_def not in cand_urls:
                cand_urls.append(u_def)

        async def _login_router(b_url: str) -> str:
            """Authenticate via login.cgi and cache the returned asus_token and working base URL.

            Args:
                b_url: Candidate router base URL (scheme, host, and optional port).

            Returns:
                Stripped ``asus_token`` string on success, or ``""`` on missing
                credentials, non-200 HTTP status, or transport error.

            Notes:
                Caches working ``asus_appget_token`` and ``asus_appget_base_url`` in
                ``domain_data`` and records transport failures on ``out["error"]``.
            """
            if not username or not password:
                return ""
            # ASUS login.cgi expects URL-encoded Base64("username:password") as form data.
            b64_auth = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
            hdrs_l = {
                "User-Agent": ua,
                "Content-Type": "application/x-www-form-urlencoded",
            }
            try:
                async with session.post(
                    f"{b_url}/login.cgi",
                    data=f"login_authorization={_url_quote(b64_auth, safe='')}",
                    headers=hdrs_l,
                    timeout=aiohttp.ClientTimeout(total=3.5),
                    ssl=False,  # Router web UI uses a self-signed LAN certificate.
                ) as lresp:
                    if lresp.status != 200:
                        return ""
                    lbody = await lresp.json(content_type=None)
                    if isinstance(lbody, dict) and lbody.get("asus_token"):
                        tk = str(lbody["asus_token"]).strip()
                        domain_data["asus_appget_token"] = tk
                        domain_data["asus_appget_base_url"] = b_url
                        return tk
            except Exception as le:
                out["error"] = f"login {b_url}: {le}"
            return ""

        hook_live = "hook=get_clientlist();get_cfg_clientlist()"
        hook_db = "hook=get_clientlist_from_json_database()"

        async def _call_appget(b_url: str, tk: str, payload_str: str) -> dict[str, Any] | None:
            """POST an appGet.cgi hook payload with cookie auth; returns None on HTTP or token error.

            Args:
                b_url: Candidate router base URL.
                tk: Active ``asus_token`` cookie value.
                payload_str: Form-encoded ``hook=...`` query string to POST.

            Returns:
                Parsed JSON dictionary on success, or ``None`` if the token is empty,
                the HTTP status is non-200, the router returned an ``error_status``
                envelope, or parsing/transport failed.

            Notes:
                Persists ``b_url`` into ``domain_data["asus_appget_base_url"]`` on success
                and records failure context into ``out["error"]``.
            """
            if not tk:
                return None
            hdrs_q = {
                "User-Agent": ua,
                "Cookie": f"asus_token={tk}",
                "Content-Type": "application/x-www-form-urlencoded",
            }
            try:
                async with session.post(
                    f"{b_url}/appGet.cgi",
                    data=payload_str,
                    headers=hdrs_q,
                    timeout=aiohttp.ClientTimeout(total=4.5),
                    ssl=False,
                ) as qresp:
                    if qresp.status != 200:
                        out["error"] = f"appGet {b_url}: HTTP {qresp.status}"
                        return None
                    raw_txt = await qresp.text()
                    # Expired/invalid tokens still return HTTP 200 with an error_status JSON envelope.
                    if not raw_txt or "error_status" in raw_txt[:120]:
                        out["error"] = f"appGet {b_url}: {raw_txt[:120]}"
                        return None
                    parsed = json.loads(raw_txt)
                    if isinstance(parsed, dict):
                        domain_data["asus_appget_base_url"] = b_url
                        return parsed
            except Exception as qe:
                out["error"] = f"appGet {b_url}: {qe}"
            return None

        # Try any cached/extracted token first; if stale or rejected, re-login on the same URL before advancing.
        body: dict[str, Any] | None = None
        active_base = ""
        for b_url in cand_urls:
            if token:
                body = await _call_appget(b_url, token, hook_live)
                if body is not None:
                    active_base = b_url
                    break
            fresh_tk = await _login_router(b_url)
            if fresh_tk:
                token = fresh_tk
                body = await _call_appget(b_url, token, hook_live)
                if body is not None:
                    active_base = b_url
                    break
        if not isinstance(body, dict):
            if not out["error"]:
                out["error"] = "appGet.cgi returned no data"
            return out

        # Fetch full persistent JSON database in a separate POST (it is ~80KB and exceeds appGet's combined buffer if chained)
        db_body = await _call_appget(active_base, token, hook_db) if active_base and token else None

        # Merge live client list and persistent offline database, filtering out the router and AiMesh node IPs.
        clients_by_mac, router_node_macs = parse_asus_appget_payload(
            body,
            db_body,
            excluded_ips={env_config.MAIN_ROUTER_HOST, env_config.AIMESH_NODE_HOST},
        )
        on_cnt = sum(1 for c in clients_by_mac.values() if c["connected"])
        off_cnt = sum(1 for c in clients_by_mac.values() if not c["connected"])
        # Only cache non-empty snapshots so a transient empty router response cannot poison the 30s cache.
        if on_cnt > 0:
            out["ok"] = True
            out["clients_by_mac"] = clients_by_mac
            out["router_node_macs"] = router_node_macs
            out["online_count"] = on_cnt
            out["offline_count"] = off_cnt
            domain_data["asus_appget_cache"] = out
    except Exception as err:
        out["error"] = str(err)
    return out


# --- SSH Transport, Guest Wi-Fi & Radio Diagnostics ---


def get_asus_ssh_config(hass: HomeAssistant) -> dict[str, Any] | None:
    """Read SSH credentials and candidate ports from the HA ``asuswrt`` config entry.

    Args:
        hass: Active Home Assistant instance holding the ``asuswrt`` config entry.

    Returns:
        Dictionary with keys ``username``, ``password``, ``port``, ``ssh_key``,
        and ``ports_list`` (prioritized candidate SSH ports), or ``None`` if no
        ``asuswrt`` config entry is configured.
    """
    asus_ce = next(iter(hass.config_entries.async_entries("asuswrt")), None)
    if asus_ce is None:
        return None
    d_cfg = dict(asus_ce.data or {})
    default_ports = list(env_config.MAIN_ROUTER_SSH_PORTS) or [22, 5885]
    u_port = int(d_cfg.get("port") or default_ports[0])
    # Prioritize the configured port first, then fall back through remaining defaults.
    ports_list = [u_port] + [p for p in default_ports if p != u_port]
    return {
        "username": str(d_cfg.get("username") or ""),
        "password": str(d_cfg.get("password") or ""),
        "port": u_port,
        "ssh_key": str(d_cfg.get("ssh_key") or ""),
        "ports_list": ports_list,
    }


async def run_ssh_command(
    host_ip: str,
    ssh_cfg: dict[str, Any],
    remote_cmd: str,
    connect_timeout: float = 6.0,
    cmd_timeout: float = 10.0,
) -> dict[str, Any]:
    """Run a single SSH command against an ASUS main router or AiMesh node.

    Args:
        host_ip: Target router or AiMesh node hostname/IP.
        ssh_cfg: SSH configuration dict from ``get_asus_ssh_config`` containing
            ``username``, ``password``, ``ssh_key``, and ``ports_list``.
        remote_cmd: POSIX shell command string to execute remotely.
        connect_timeout: Per-port SSH handshake timeout in seconds.
        cmd_timeout: Remote command execution timeout in seconds.

    Returns:
        Dictionary with ``{"ok": True, "host": host_ip, "port": int, "output": list[str]}``
        on success, or ``{"ok": False, "host": host_ip, "error": str | None}`` when
        all candidate ports fail.

    Notes:
        Lazy-imports ``asyncssh``, tries candidate ports sequentially, and disables
        ``known_hosts`` verification because router host keys can regenerate on reset.
    """
    # Lazy import avoids pulling asyncssh into non-SSH code paths or unit tests.
    import asyncssh

    u_name = str(ssh_cfg.get("username") or "")
    u_pass = str(ssh_cfg.get("password") or "")
    u_key = str(ssh_cfg.get("ssh_key") or "")
    ports_try = list(ssh_cfg.get("ports_list") or env_config.MAIN_ROUTER_SSH_PORTS or [22, 5885])
    last_err = None
    # Attempt each candidate port until a connection and command execution succeed.
    for pt in ports_try:
        try:
            kw: dict[str, Any] = {
                "host": host_ip,
                "port": pt,
                "username": u_name,
                "known_hosts": None,  # LAN router host keys regenerate on firmware resets.
                "connect_timeout": connect_timeout,
            }
            if u_key and os.path.isfile(u_key):
                kw["client_keys"] = [u_key]
            if u_pass:
                kw["password"] = u_pass
            async with asyncssh.connect(**kw) as conn:
                res = await asyncio.wait_for(conn.run(remote_cmd, check=False), timeout=cmd_timeout)
                return {"ok": True, "host": host_ip, "port": pt, "output": (res.stdout or "").splitlines()}
        except Exception as err:
            last_err = f"port {pt}: {type(err).__name__}: {err}"
    return {"ok": False, "host": host_ip, "error": last_err}


async def ssh_guest_wifi_op(
    ssh_cfg: dict[str, Any],
    op: str,
    target_ssid: str = GUEST_WIFI_SSID,
) -> dict[str, Any]:
    """Execute zero-drop Broadcom ``wl -i <ifn> bss up/down/status`` across main router + AiMesh node.

    Args:
        ssh_cfg: SSH credentials and candidate ports from ``get_asus_ssh_config``.
        op: Operation mode: ``"up"`` to bring guest BSS interfaces up, ``"down"`` to
            deauthenticate active guest clients and drop the BSS, or any other value
            (e.g. ``"status"``) to query current state without mutating interfaces.
        target_ssid: Guest SSID substring used to match Broadcom virtual interfaces.

    Returns:
        Dictionary with keys ``"basement"`` (main router) and ``"office"`` (AiMesh node),
        each mapping to a per-node result dict containing ``ok``, ``host``, and either
        parsed guest Wi-Fi metadata/interfaces or ``error`` + empty ``interfaces``.

    Notes:
        Executes concurrently against both nodes via ``asyncio.gather`` to keep Guest
        Wi-Fi BSS state synchronized across the mesh without restarting primary radios.
    """
    # Toggle only the matching guest virtual BSS via `wl` instead of `service restart_wireless`
    # so primary LAN/IoT Wi-Fi clients experience zero disconnects.
    if op == "up":
        act_sn = 'wl -i "$ifn" bss up 2>/dev/null; '
    elif op == "down":
        # Explicitly deauthenticate guest clients before dropping the BSS so devices detach immediately.
        act_sn = (
            'for cm in $(wl -i "$ifn" assoclist 2>/dev/null | awk "{print \\$2}"); do '
            'wl -i "$ifn" deauthenticate "$cm" 2>/dev/null; done; '
            'wl -i "$ifn" bss down 2>/dev/null; '
        )
    else:
        act_sn = ""

    # Read APG1 NVRAM settings and inspect/toggle every wl* interface matching target_ssid.
    remote_cmd = (
        'echo "SSID=$(nvram get apg1_ssid)"; '
        'echo "HIDE=$(nvram get apg1_hide_ssid)"; '
        'echo "SEC=$(nvram get apg1_security)"; '
        'for ifn in $(ls /sys/class/net 2>/dev/null | grep -E "^wl[0-9]"); do '
        'ss=$(wl -i "$ifn" ssid 2>/dev/null); '
        f'case "$ss" in *{target_ssid}*) '
        + act_sn
        + 'bs=$(wl -i "$ifn" bss 2>/dev/null); '
        'cl=$(wl -i "$ifn" closed 2>/dev/null); '
        'cnt=$(wl -i "$ifn" assoclist 2>/dev/null | wc -l); '
        'echo "IF|${ifn}|bss=${bs}|closed=${cl}|cnt=${cnt}" ;; '
        'esac; done'
    )

    async def _run_on_host(host_ip: str) -> dict[str, Any]:
        """Run the guest Wi-Fi shell snippet on a single node and parse its structured output.

        Args:
            host_ip: Target router or AiMesh node hostname/IP.

        Returns:
            Dictionary with ``ok``, ``host``, and either ``error`` + empty
            ``interfaces`` on SSH failure or unpacked fields from
            ``parse_asus_guest_wifi_output``.
        """
        raw = await run_ssh_command(host_ip, ssh_cfg, remote_cmd, connect_timeout=6, cmd_timeout=10.0)
        if not raw.get("ok"):
            return {"ok": False, "host": host_ip, "error": raw.get("error"), "interfaces": []}
        parsed = parse_asus_guest_wifi_output(raw.get("output") or [])
        return {
            "ok": True,
            "host": host_ip,
            **parsed,
        }

    # Apply concurrently to both the main router and AiMesh node to keep BSS state in sync.
    b_res, o_res = await asyncio.gather(
        _run_on_host(env_config.MAIN_ROUTER_HOST),
        _run_on_host(env_config.AIMESH_NODE_HOST),
    )
    return {"basement": b_res, "office": o_res}


async def query_asus_radio_diagnostics(
    hass: HomeAssistant,
    sub_cmd: str = "radios",
    do_down: bool = False,
) -> dict[str, Any]:
    """Query ASUS main router + AiMesh node over SSH for radio/client RSSI, SDN APGs, or Guest probe.

    Args:
        hass: Active Home Assistant instance used to look up SSH credentials.
        sub_cmd: Diagnostic probe to run: ``"guest_probe"`` (list/optionally drop guest
            BSS interfaces), ``"dhcp"`` (static reservations and dnsmasq leases),
            ``"sdn"`` (SDN/Guest Network Pro APG slots 1–8), or default ``"radios"``
            (active wireless interfaces and per-client RSSI).
        do_down: When ``True`` and ``sub_cmd == "guest_probe"``, also runs
            ``wl -i <ifn> bss down`` on matching guest interfaces.

    Returns:
        Dictionary with ``{"ok": False, "error": str}`` if no ``asuswrt`` config entry
        exists, or ``{"ok": True, "qr_libs": list[str], "basement": dict, "office": dict}``
        containing available QR encoder modules and raw SSH results for both nodes.
    """
    ssh_cfg = get_asus_ssh_config(hass)
    if ssh_cfg is None:
        return {"ok": False, "error": "No asuswrt config entry found"}

    # Select the remote diagnostic shell command for the requested sub-command.
    if sub_cmd == "guest_probe":
        # Strip shell metacharacters before interpolating the SSID into the remote `case` pattern.
        ssid_safe = re.sub(r"[^A-Za-z0-9_ . -]", "", env_config.GUEST_WIFI_SSID or GUEST_WIFI_SSID or "GuestWiFi")
        cmd_str = (
            'echo "HOST=$(nvram get lan_ipaddr)"; '
            'for ifn in $(ls /sys/class/net 2>/dev/null | grep -E "^wl[0-9]"); do '
            'ss=$(wl -i "$ifn" ssid 2>/dev/null); '
            'bs=$(wl -i "$ifn" bss 2>/dev/null); '
            'cl=$(wl -i "$ifn" closed 2>/dev/null); '
            'cnt=$(wl -i "$ifn" assoclist 2>/dev/null | wc -l); '
            f'case "$ss" in *{ssid_safe}*) '
            + ('wl -i "$ifn" bss down 2>/dev/null; ' if do_down else '')
            + 'bs2=$(wl -i "$ifn" bss 2>/dev/null); '
            'echo "GUEST|${ifn}|${ss}|before=${bs}|after=${bs2}|closed=${cl}|cnt=${cnt}" ;; '
            '*) echo "IF|${ifn}|${ss}|bss=${bs}|cnt=${cnt}" ;; esac; '
            'done'
        )
    elif sub_cmd == "dhcp":
        # Dump NVRAM static DHCP table alongside active dnsmasq lease entries.
        cmd_str = (
            'echo "DHCP_STATIC_X=$(nvram get dhcp_static_x)"; '
            'echo "DHCP_STATICLIST=$(nvram get dhcp_staticlist)"; '
            'echo "LEASES_START"; '
            'cat /var/lib/misc/dnsmasq.leases 2>/dev/null || true'
        )
    elif sub_cmd == "sdn":
        # Inspect SDN/Guest Network Pro APG slots 1-8; report security byte count only (never raw PSK).
        cmd_str = (
            'echo "SDN_RL=$(nvram get sdn_rl)"; '
            'for i in 1 2 3 4 5 6 7 8; do '
            's=$(nvram get apg${i}_ssid); '
            '[ -z "$s" ] && continue; '
            'en=$(nvram get apg${i}_enable); '
            'ex=$(nvram get apg${i}_expire); '
            'iso=$(nvram get apg${i}_lanaccess); '
            'ap=$(nvram get apg${i}_ap_isolate); '
            'has_pw=$(nvram get apg${i}_security | wc -c); '
            'echo "APG${i}|enable=${en}|ssid=${s}|expire=${ex}|lanaccess=${iso}|ap_iso=${ap}|sec_len=${has_pw}"; '
            'done'
        )
    else:
        # Default "radios" probe: list active wireless interfaces and per-client RSSI values.
        cmd_str = (
            'echo "HOST=$(nvram get productid) IP=$(nvram get lan_ipaddr) RE_MODE=$(nvram get re_mode)"; '
            'for ifn in $(ls /sys/class/net 2>/dev/null | grep -E "^wl[0-9]"); do '
            'ssid=$(wl -i "$ifn" ssid 2>/dev/null | sed "s/Current SSID: //"); '
            'cnt=$(wl -i "$ifn" assoclist 2>/dev/null | wc -l); '
            '[ "$cnt" -eq 0 ] && continue; '
            'echo "RADIO|${ifn}|ssid=${ssid}|clients=${cnt}"; '
            'for m in $(wl -i "$ifn" assoclist 2>/dev/null | awk "{print \\$2}"); do '
            'r=$(wl -i "$ifn" rssi "$m" 2>/dev/null); '
            'echo "CLI|${ifn}|${m}|${r}"; '
            'done; '
            'done'
        )

    # Probe main router and AiMesh node in parallel to minimize diagnostic latency.
    base_res, off_res = await asyncio.gather(
        run_ssh_command(env_config.MAIN_ROUTER_HOST, ssh_cfg, cmd_str, connect_timeout=6, cmd_timeout=10.0),
        run_ssh_command(env_config.AIMESH_NODE_HOST, ssh_cfg, cmd_str, connect_timeout=6, cmd_timeout=10.0),
    )
    # Report available QR encoder packages so diagnostics can verify Guest Wi-Fi QR support.
    qr_libs = []
    for mod_n in ("segno", "qrcode", "pyqrcode", "qrcodegen"):
        try:
            __import__(mod_n)
            qr_libs.append(mod_n)
        except Exception:
            pass
    return {"ok": True, "qr_libs": qr_libs, "basement": base_res, "office": off_res}


__all__ = [
    "AIMESH_NODE_HOST",
    "ASUS_APPGET_UA",
    "GUEST_WIFI_SSID",
    "MAIN_ROUTER_HOST",
    "OUI_VENDORS",
    "_esc_wifi_qr",
    "build_wifi_qr_data_uri",
    "discover_asuswrt_runtime",
    "ensure_asuswrt_temp_sensors",
    "get_asus_router_info",
    "get_asus_ssh_config",
    "lookup_oui_vendor",
    "parse_apg_password",
    "poll_asus_appget",
    "poll_asus_live_devices",
    "query_asus_radio_diagnostics",
    "run_ssh_command",
    "ssh_guest_wifi_op",
]
