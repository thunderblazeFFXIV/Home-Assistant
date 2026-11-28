"""Network Hub domain orchestrator for Home Hub.

Aggregates LAN/WAN infrastructure health and telemetry across dual Pi-hole v6
instances, ASUS GT-BE98 Pro + AiMesh router/client tables, Netgear GS724TPv3
SNMP switch ports, Proxmox VE host/guest metrics, and Tailscale gateway
telemetry. Also hosts the outage watchdog, zero-drop temporary Guest Wi-Fi
controller, and Matter Hub add-on provisioning via Home Assistant Supervisor.

Polled connectors: ``connections.{asus, netgear, pihole, proxmox, tailscale}``.
HTTP handlers: ``handle_network_hub``, ``handle_guest_wifi``,
``handle_asus_radio_info``, and ``handle_riddix_matter_hub``.
"""

from __future__ import annotations

import asyncio
import base64
from datetime import datetime
import json
import os
import re
import time
from typing import Any
from zoneinfo import ZoneInfo

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import env_config, secrets_config
from .connections import asus, netgear, pihole, proxmox, tailscale
from .helpers import network_helpers
from .shared import (
    DOMAIN,
    _LOGGER,
    _pooled_session,
    hub_storage_path,
    load_storage_json_sync,
    save_storage_json_sync,
)

# Re-export connector helpers for backwards compatibility (e.g. remote.py imports _ensure_asuswrt_temp_sensors)
_ensure_asuswrt_temp_sensors = asus.ensure_asuswrt_temp_sensors
_poll_netgear_snmp = netgear.poll_netgear_snmp
_poll_proxmox_host = proxmox.poll_proxmox_host
_poll_tailscale_telemetry = tailscale.poll_tailscale_telemetry
_poll_asus_appget = asus.poll_asus_appget


# --- Background Watchdogs & Outage Alerts ---


def _is_active_owner(user: Any) -> bool:
    """Return whether a Home Assistant User object is an active owner account.

    Args:
        user: Home Assistant ``User`` object (or mock) from ``hass.auth.async_get_users()``.

    Returns:
        ``True`` if both ``is_owner`` and ``is_active`` evaluate truthy, else ``False``.
    """
    return bool(getattr(user, "is_owner", False)) and bool(getattr(user, "is_active", False))


def _ensure_network_watchdog(hass: HomeAssistant) -> None:
    """Start (or replace on hot-reload) the 60s background infrastructure outage watchdog.

    Monitors the AiMesh node, Netgear switch, and configured Pi-hole hosts via TCP
    probes with a 2-minute outage debounce before sending push alerts (plus recovery
    notifications once reachable again), and alerts when dual Pi-hole gravity counts
    diverge for more than 15 minutes. Uses ``WATCHDOG_VER`` under ``hass.data[DOMAIN]``
    to replace stale tasks cleanly on ``?reload=1``.

    Args:
        hass: Active Home Assistant core instance.

    Returns:
        ``None``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    # Bump WATCHDOG_VER when changing loop logic so ?reload=1 replaces the running task cleanly
    WATCHDOG_VER = 1
    old_task = domain_data.get("network_watchdog_task")
    if old_task is not None and not old_task.done() and domain_data.get("network_watchdog_ver") == WATCHDOG_VER:
        return
    if old_task is not None and not old_task.done():
        old_task.cancel()

    async def _watchdog_loop() -> None:
        """Continuously probe critical LAN hosts and dual Pi-hole gravity parity.

        Waits 25 seconds after startup before the first check, then runs every 60
        seconds. Persists per-host outage/debounce state in
        ``hass.data[DOMAIN]["network_watchdog_state"]`` so ``handle_network_hub``
        can surface active outages in the UI.

        Returns:
            ``None`` (runs indefinitely until cancelled).
        """
        state_track: dict[str, dict[str, Any]] = domain_data.setdefault("network_watchdog_state", {})
        # Allow HA networking and integrations to settle before the first probe cycle
        await asyncio.sleep(25.0)
        while True:
            try:
                cfg_path = hub_storage_path(hass, "network_hub_config.json")

                def _read_cfg() -> dict[str, Any]:
                    """Synchronously read ``network_hub_config.json`` inside the executor pool.

                    Returns:
                        Parsed configuration dictionary, or ``{}`` if missing or invalid.
                    """
                    d = load_storage_json_sync(cfg_path, dict)
                    return d if isinstance(d, dict) else {}

                cfg = await hass.async_add_executor_job(_read_cfg)
                alerts_on = bool(cfg.get("alerts_enabled", True))
                if alerts_on:
                    # Build TCP probe targets: AiMesh node, Netgear switch, and all configured Pi-holes
                    piholes = cfg.get("piholes") or [
                        {"id": "pihole1", "name": "pihole1", "url": env_config.PIHOLE_PRIMARY_URL},
                        {"id": "pihole2", "name": "pihole2", "url": env_config.PIHOLE_SECONDARY_URL},
                    ]
                    checks: list[tuple[str, str, str, list[int]]] = [
                        ("aimesh_node", "ASUS AiMesh Node", env_config.AIMESH_NODE_HOST, [80, 443, env_config.MAIN_ROUTER_HTTPS_PORT, 22]),
                        ("netgear_switch", "Netgear GS724TPv3 Switch", env_config.NETGEAR_SWITCH_HOST, [80, 443]),
                    ]
                    for ph in piholes:
                        h = network_helpers.strip_url_to_host(str(ph.get("url") or ""))
                        if h:
                            checks.append((str(ph.get("id") or h), str(ph.get("name") or h), h, [80, 443]))

                    now_ts = time.time()
                    for key, label, host, ports in checks:
                        probe = await pihole.probe_host(host, ports, timeout=1.6)
                        is_up = bool(probe.get("online"))

                        st = state_track.setdefault(key, {"down_since": None, "alerted": False})
                        if not is_up:
                            if st["down_since"] is None:
                                st["down_since"] = now_ts
                            # Require >2 min continuous downtime before alerting to ignore brief reboot/Wi-Fi blips
                            elif not st["alerted"] and (now_ts - float(st["down_since"])) >= 120.0:
                                st["alerted"] = True
                                try:
                                    from .shared import _normalize_notify_services

                                    for nsvc in _normalize_notify_services(env_config.PRIMARY_NOTIFY_SERVICE, hass=hass):
                                        await hass.services.async_call(
                                            "notify",
                                            nsvc,
                                            {
                                                "title": f"⚠️ Network Alert: {label} Offline",
                                                "message": f"{label} ({host}) has been unreachable for over 2 minutes.",
                                                "data": {"url": "/dashboard-network", "group": "network-alerts"},
                                            },
                                            blocking=False,
                                        )
                                except Exception:
                                    pass
                        else:
                            # Send a recovery push only if an outage alert had already fired for this host
                            if st.get("alerted"):
                                try:
                                    from .shared import _normalize_notify_services

                                    for nsvc in _normalize_notify_services(env_config.PRIMARY_NOTIFY_SERVICE, hass=hass):
                                        await hass.services.async_call(
                                            "notify",
                                            nsvc,
                                            {
                                                "title": f"✅ Network Recovered: {label}",
                                                "message": f"{label} ({host}) is back online.",
                                                "data": {"url": "/dashboard-network", "group": "network-alerts"},
                                            },
                                            blocking=False,
                                        )
                                except Exception:
                                    pass
                            st["down_since"] = None
                            st["alerted"] = False

                    # Check gravity drift (stored by recent Pi-hole polls) > 15 min
                    g_vals = domain_data.get("last_gravity_counts") or []
                    gst = state_track.setdefault("gravity_sync", {"diff_since": None, "alerted": False})
                    if len(g_vals) >= 2 and len(set(g_vals)) > 1:
                        if gst["diff_since"] is None:
                            gst["diff_since"] = now_ts
                        elif not gst["alerted"] and (now_ts - float(gst["diff_since"])) >= 900.0:
                            gst["alerted"] = True
                            try:
                                from .shared import _normalize_notify_services

                                for nsvc in _normalize_notify_services(env_config.PRIMARY_NOTIFY_SERVICE, hass=hass):
                                    await hass.services.async_call(
                                        "notify",
                                        nsvc,
                                        {
                                            "title": "⚠️ Pi-hole Blocklists Out of Sync",
                                            "message": f"pihole1 ({g_vals[0]:,}) and pihole2 ({g_vals[1]:,}) have differing gravity domain counts for >15 min.",
                                            "data": {"url": "/dashboard-network", "group": "network-alerts"},
                                        },
                                        blocking=False,
                                    )
                            except Exception:
                                pass
                    else:
                        gst["diff_since"] = None
                        gst["alerted"] = False
            except Exception as err:
                _LOGGER.debug("Network watchdog error: %s", err)
            await asyncio.sleep(60.0)

    domain_data["network_watchdog_ver"] = WATCHDOG_VER
    domain_data["network_watchdog_task"] = hass.async_create_task(_watchdog_loop())


# --- Temporary Guest Wi-Fi Controller ---


async def _handle_guest_wifi_request(
    hass: HomeAssistant,
    cmd: str,
    query: Any,
) -> dict[str, Any]:
    """Execute zero-drop Temporary Guest Wi-Fi operations with offline QR generation.

    Controls the Guest BSS across both ASUS router nodes via SSH without restarting
    primary radios. Supports ``start`` / ``extend`` (with ``minutes``/``duration_min``
    or ``"midnight"`` rolling over to 4 hours if enabled within 5 minutes of midnight),
    ``stop``, and ``status`` (which self-heals expired timers or re-enforces BSS down
    if a router reboot re-enabled the guest interface). Side effects: persists state
    in ``.storage/home_hub.guest_wifi_state.json``, schedules/cancels
    ``guest_wifi_timer_task``, and updates ``binary_sensor.guest_wifi_active``.

    Args:
        hass: Active Home Assistant core instance.
        cmd: Operation name (``"start"``, ``"extend"``, ``"stop"``, or ``"status"``).
        query: Mapping or request query params carrying optional ``minutes`` or
            ``duration_min``.

    Returns:
        Status dictionary with keys ``ok``, ``active``, ``desired_enabled``, ``ssid``,
        ``hidden``, ``password`` (empty when inactive), ``qr_data_uri`` (empty when
        inactive), ``guest_clients``, ``started_at``, ``expires_at``,
        ``remaining_sec``, ``duration_min``, and ``nodes`` (``basement``/``office``),
        or ``{"ok": False, "error": ...}`` when ASUS SSH is unconfigured.
    """
    state_path = hub_storage_path(hass, "guest_wifi_state.json")
    domain_data = hass.data.setdefault(DOMAIN, {})
    target_ssid = env_config.GUEST_WIFI_SSID or asus.GUEST_WIFI_SSID or "GuestWiFi"

    def _load_gw_state() -> dict[str, Any]:
        """Synchronously load persisted Guest Wi-Fi timer state merged with defaults.

        Returns:
            Dictionary containing ``enabled``, ``started_at``, ``expires_at``,
            ``duration_min``, and ``ssid``.
        """
        default_st = {
            "enabled": False,
            "started_at": None,
            "expires_at": None,
            "duration_min": 0,
            "ssid": target_ssid,
        }
        d = load_storage_json_sync(state_path, dict)
        if isinstance(d, dict):
            default_st.update(d)
        return default_st

    def _save_gw_state(st_obj: dict[str, Any]) -> None:
        """Atomically persist Guest Wi-Fi state to ``.storage/home_hub.guest_wifi_state.json``.

        Args:
            st_obj: Guest Wi-Fi state dictionary to write.

        Returns:
            ``None``.
        """
        save_storage_json_sync(state_path, st_obj)

    ssh_cfg = asus.get_asus_ssh_config(hass)
    if ssh_cfg is None:
        return {"ok": False, "error": "ASUS router integration (asuswrt) is not configured"}

    def _schedule_auto_off(expires_ts: float | None) -> None:
        """Cancel any existing auto-off task and schedule a new one for ``expires_ts``.

        Args:
            expires_ts: Unix timestamp when Guest Wi-Fi should automatically turn off,
                or ``None`` to only cancel the existing timer.

        Returns:
            ``None``.
        """
        old_t = domain_data.get("guest_wifi_timer_task")
        if old_t is not None and not old_t.done():
            old_t.cancel()
        if not expires_ts:
            return

        async def _wait_and_stop() -> None:
            """Sleep until ``expires_ts`` and invoke the ``stop`` command to tear down Guest BSS.

            Returns:
                ``None``.
            """
            try:
                delay = max(1.0, float(expires_ts) - time.time())
                await asyncio.sleep(delay)
                await _handle_guest_wifi_request(hass, "stop", {})
                _LOGGER.info("Temporary Guest Wi-Fi timer expired — turned %s OFF (zero-drop bss down)", target_ssid)
            except Exception as terr:
                _LOGGER.warning("Guest Wi-Fi auto-off error: %s", terr)

        domain_data["guest_wifi_timer_task"] = hass.async_create_task(_wait_and_stop())

    gw_st = await hass.async_add_executor_job(_load_gw_state)
    now_ts = time.time()

    if cmd in ("start", "extend"):
        raw_min = str(
            (query.get("minutes") if hasattr(query, "get") and query.get("minutes") is not None else None)
            or (query.get("duration_min") if hasattr(query, "get") and query.get("duration_min") is not None else None)
            or "240"
        ).strip().lower()
        from .shared import get_local_tz

        tz = get_local_tz(hass)
        if raw_min == "midnight":
            now_dt = datetime.now(tz)
            eod = now_dt.replace(hour=23, minute=59, second=59, microsecond=0)
            exp_ts = eod.timestamp()
            # If enabled within 5 min of midnight, roll over to a 4-hour window instead of expiring immediately
            if exp_ts <= now_ts + 300:
                exp_ts = now_ts + (4 * 3600)
            dur_min = max(1, round((exp_ts - now_ts) / 60.0))
        else:
            # Clamp manual durations to [0, 1440] minutes (0 = indefinite, no auto-off timer)
            try:
                dur_min = max(0, min(1440, int(float(raw_min))))
            except ValueError:
                dur_min = 240
            if cmd == "extend" and gw_st.get("enabled") and gw_st.get("expires_at") and float(gw_st["expires_at"]) > now_ts:
                exp_ts = float(gw_st["expires_at"]) + (dur_min * 60.0) if dur_min > 0 else None
            else:
                exp_ts = (now_ts + (dur_min * 60.0)) if dur_min > 0 else None

        # Bring Guest BSS interfaces up on both router nodes and arm auto-off timer
        ssh_res = await asus.ssh_guest_wifi_op(ssh_cfg, "up", target_ssid=target_ssid)
        gw_st.update({
            "enabled": True,
            "started_at": gw_st.get("started_at") if (cmd == "extend" and gw_st.get("started_at")) else now_ts,
            "expires_at": exp_ts,
            "duration_min": dur_min,
            "ssid": ssh_res["basement"].get("ssid") or target_ssid,
        })
        await hass.async_add_executor_job(_save_gw_state, gw_st)
        _schedule_auto_off(exp_ts)
    elif cmd == "stop":
        _schedule_auto_off(None)
        ssh_res = await asus.ssh_guest_wifi_op(ssh_cfg, "down", target_ssid=target_ssid)
        gw_st.update({
            "enabled": False,
            "started_at": None,
            "expires_at": None,
            "duration_min": 0,
        })
        await hass.async_add_executor_job(_save_gw_state, gw_st)
    else:
        # Status check + self-heal if expired or router rebooted while Guest should be OFF
        if gw_st.get("enabled") and gw_st.get("expires_at") and float(gw_st["expires_at"]) <= now_ts:
            _schedule_auto_off(None)
            ssh_res = await asus.ssh_guest_wifi_op(ssh_cfg, "down", target_ssid=target_ssid)
            gw_st.update({"enabled": False, "started_at": None, "expires_at": None, "duration_min": 0})
            await hass.async_add_executor_job(_save_gw_state, gw_st)
        else:
            ssh_res = await asus.ssh_guest_wifi_op(ssh_cfg, "status", target_ssid=target_ssid)
            any_up = any(
                it.get("bss") == "up"
                for node in (ssh_res["basement"], ssh_res["office"])
                for it in (node.get("interfaces") or [])
            )
            if not gw_st.get("enabled") and any_up:
                # Router rebooted and brought APG1 back up while Guest should be OFF -> enforce bss down
                ssh_res = await asus.ssh_guest_wifi_op(ssh_cfg, "down", target_ssid=target_ssid)

    # Aggregate live interface state, connected guest count, credentials, and QR code across both nodes
    b_node = ssh_res["basement"]
    o_node = ssh_res["office"]
    all_ifaces = (b_node.get("interfaces") or []) + (o_node.get("interfaces") or [])
    is_active = any(it.get("bss") == "up" for it in all_ifaces)
    guest_clients = sum(int(it.get("clients") or 0) for it in all_ifaces)
    ssid_live = b_node.get("ssid") or gw_st.get("ssid") or target_ssid
    hidden_live = bool(b_node.get("hidden")) or any(it.get("closed") for it in all_ifaces)
    pw_live = network_helpers.parse_apg_password(b_node.get("sec") or "")
    # Only expose password and Wi-Fi QR payload while the guest BSS is actively broadcasting
    qr_uri = network_helpers.build_wifi_qr_data_uri(ssid_live, pw_live, hidden_live) if (is_active and pw_live) else ""
    exp_val = gw_st.get("expires_at")
    rem_sec = max(0, int(float(exp_val) - time.time())) if (is_active and exp_val) else None

    # Mirror live Guest Wi-Fi state into a Home Assistant binary_sensor for dashboards and automations
    try:
        hass.states.async_set(
            "binary_sensor.guest_wifi_active",
            "on" if is_active else "off",
            {
                "friendly_name": "Guest Wi-Fi Active",
                "icon": "mdi:wifi-star" if is_active else "mdi:wifi-off",
                "ssid": ssid_live,
                "guest_clients": guest_clients,
                "remaining_sec": rem_sec,
                "duration_min": gw_st.get("duration_min") or 0,
            },
        )
    except Exception:
        pass

    return {
        "ok": bool(b_node.get("ok") or o_node.get("ok")),
        "active": is_active,
        "desired_enabled": bool(gw_st.get("enabled")),
        "ssid": ssid_live,
        "hidden": hidden_live,
        "password": pw_live if is_active else "",
        "qr_data_uri": qr_uri,
        "guest_clients": guest_clients,
        "started_at": gw_st.get("started_at"),
        "expires_at": exp_val,
        "remaining_sec": rem_sec,
        "duration_min": gw_st.get("duration_min") or 0,
        "nodes": {
            "basement": {
                "ok": b_node.get("ok"),
                "interfaces": b_node.get("interfaces") or [],
            },
            "office": {
                "ok": o_node.get("ok"),
                "interfaces": o_node.get("interfaces") or [],
            },
        },
    }


def _ensure_guest_wifi_watchdog(hass: HomeAssistant) -> None:
    """Register ``home_hub.guest_wifi`` service and run a one-shot boot reconciliation sync.

    Always re-registers the ``home_hub.guest_wifi`` service handler on hot-reload,
    while guarding the delayed boot-time reconciliation task with
    ``guest_wifi_boot_synced`` in ``hass.data[DOMAIN]``.

    Args:
        hass: Active Home Assistant core instance.

    Returns:
        ``None``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})

    async def _handle_guest_wifi_svc(call: Any) -> None:
        """Handle ``home_hub.guest_wifi`` HA service calls by delegating to the controller.

        Args:
            call: Home Assistant ``ServiceCall`` with optional ``cmd``/``command``
                (default ``"status"``) and ``duration_min`` (default ``120``).

        Returns:
            ``None``.
        """
        g_cmd = str(call.data.get("cmd") or call.data.get("command") or "status").strip().lower()
        g_dur = call.data.get("duration_min", 120)
        await _handle_guest_wifi_request(hass, g_cmd, {"duration_min": str(g_dur)})

    hass.services.async_register(DOMAIN, "guest_wifi", _handle_guest_wifi_svc)

    if domain_data.get("guest_wifi_boot_synced"):
        return
    domain_data["guest_wifi_boot_synced"] = True

    async def _boot_sync() -> None:
        """Reconcile router Guest BSS state against persisted state 8s after startup.

        Returns:
            ``None``.
        """
        try:
            await asyncio.sleep(8.0)
            await _handle_guest_wifi_request(hass, "status", {})
        except Exception as err:
            _LOGGER.debug("Guest Wi-Fi boot sync error: %s", err)

    hass.async_create_task(_boot_sync())


# --- Network Hub HTTP Handlers ---


async def handle_guest_wifi(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle HTTP requests for temporary Guest Wi-Fi start, extend, stop, and status.

    Args:
        hass: Active Home Assistant core instance.
        request: Incoming aiohttp GET request with ``cmd`` and optional ``minutes`` /
            ``duration_min`` query parameters.

    Returns:
        JSON ``web.Response`` containing the dict returned by ``_handle_guest_wifi_request``.
    """
    cmd = request.query.get("cmd", "status").strip().lower()
    res = await _handle_guest_wifi_request(hass, cmd, request.query)
    return web.json_response(res)


async def handle_asus_radio_info(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle HTTP requests for ASUS router radio diagnostics and optional BSS-down probes.

    Args:
        hass: Active Home Assistant core instance.
        request: Incoming aiohttp GET request with ``cmd`` (default ``"radios"``) and
            optional ``down=1`` flag.

    Returns:
        JSON ``web.Response`` from ``asus.query_asus_radio_diagnostics``.
    """
    sub_cmd = request.query.get("cmd", "radios").strip().lower()
    do_down = request.query.get("down", "0").strip() == "1"
    res = await asus.query_asus_radio_diagnostics(hass, sub_cmd=sub_cmd, do_down=do_down)
    return web.json_response(res)


async def handle_network_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle Network Hub API commands and parallel multi-source telemetry fan-out.

    Supports ``save_auth`` (base64 ``X-Network-Config`` header, writing secrets solely
    to ``/config/secrets.yaml``), ``domain`` (dual Pi-hole allow/deny with optional
    auto-expiry TTL timer), ``alerts`` (toggle or send test push), ``sync_lan``
    (reload ``asuswrt`` entries and drop LAN caches), ``forget_client`` (hide offline
    MAC/IP and prune ``asuswrt`` tracker/device), ``blocking`` (enable/pause Pi-hole
    blocking), and default ``status`` (parallel fan-out across dual Pi-hole v6,
    infra TCP probes, Netgear SNMP, Proxmox VE, Tailscale telemetry, ASUS ``appGet.cgi``
    / ``asuswrt`` client tables, and HA registries).

    Args:
        hass: Active Home Assistant core instance.
        request: Incoming aiohttp GET request with ``cmd`` and command-specific query
            parameters or headers.

    Returns:
        JSON ``web.Response`` for the requested Network Hub command.
    """
    cmd = request.query.get("cmd", "status").strip().lower()
    cfg_path = hub_storage_path(hass, "network_hub_config.json")
    sec_path = hass.config.path("secrets.yaml")

    def _default_net_cfg() -> dict[str, Any]:
        """Build the default non-secret Network Hub configuration from ``env_config``.

        Returns:
            Dictionary with keys ``piholes``, ``infra``, ``switch_snmp``, ``proxmox``,
            ``tailscale``, ``alerts_enabled``, and ``hidden_offline``.
        """
        return {
            "piholes": [
                {"id": "pihole1", "name": "pihole1", "url": env_config.PIHOLE_PRIMARY_URL, "password": ""},
                {"id": "pihole2", "name": "pihole2", "url": env_config.PIHOLE_SECONDARY_URL, "password": ""},
            ],
            "infra": [
                {"id": "router_main", "name": "ASUS GT-BE98 Pro", "role": "Primary Router", "host": env_config.MAIN_ROUTER_HOST, "ports": [80, 443, env_config.MAIN_ROUTER_HTTPS_PORT], "url": f"http://{env_config.MAIN_ROUTER_HOST}/"},
                {"id": "aimesh_node", "name": "ASUS AiMesh Node", "role": "Mesh Node", "host": env_config.AIMESH_NODE_HOST, "ports": [80, 443, env_config.MAIN_ROUTER_HTTPS_PORT, 22], "url": f"http://{env_config.AIMESH_NODE_HOST}/"},
                {"id": "netgear_switch", "name": "Netgear GS724TPv3", "role": "24-Port PoE+ Switch", "host": env_config.NETGEAR_SWITCH_HOST, "ports": [80, 443], "url": f"http://{env_config.NETGEAR_SWITCH_HOST}/"},
                {"id": "wan_dns", "name": "WAN Internet", "role": "Cloudflare 1.1.1.1", "host": "1.1.1.1", "ports": [443, 53], "url": ""},
            ],
            "switch_snmp": {"host": env_config.NETGEAR_SWITCH_HOST, "community": netgear.DEFAULT_NETGEAR_COMMUNITY},
            "proxmox": {"url": proxmox.DEFAULT_PROXMOX_URL, "token_id": "", "token_secret": ""},
            "tailscale": {"telemetry_url": env_config.TAILSCALE_TELEMETRY_URL},
            "alerts_enabled": True,
            "hidden_offline": [],
        }

    def _load_net_cfg() -> dict[str, Any]:
        """Load persisted Network Hub config and hydrate secrets from ``/config/secrets.yaml``.

        Merges saved ``network_hub_config.json`` fields over ``_default_net_cfg()``
        and overlays Pi-hole passwords, Netgear SNMP community string, and Proxmox
        API token credentials strictly from ``secrets.yaml``.

        Returns:
            Hydrated configuration dictionary ready for connector polling.
        """
        base = _default_net_cfg()
        loaded = load_storage_json_sync(cfg_path, dict)
        if isinstance(loaded, dict):
            if isinstance(loaded.get("piholes"), list) and len(loaded["piholes"]) > 0:
                base["piholes"] = [dict(p) for p in loaded["piholes"] if isinstance(p, dict)]
            if isinstance(loaded.get("infra"), list) and len(loaded["infra"]) > 0:
                base["infra"] = loaded["infra"]
            if isinstance(loaded.get("switch_snmp"), dict):
                base["switch_snmp"].update(loaded["switch_snmp"])
            if isinstance(loaded.get("proxmox"), dict):
                base["proxmox"].update(loaded["proxmox"])
            if isinstance(loaded.get("tailscale"), dict):
                base["tailscale"].update(loaded["tailscale"])
            if "alerts_enabled" in loaded:
                base["alerts_enabled"] = bool(loaded["alerts_enabled"])
            if isinstance(loaded.get("hidden_offline"), list):
                base["hidden_offline"] = [str(x).lower().strip() for x in loaded["hidden_offline"] if str(x).strip()]

        # Hydrate all secrets strictly from /config/secrets.yaml (with legacy fallback if not yet migrated)
        sec = secrets_config.load_secrets_sync(sec_path=sec_path)
        for ph in base["piholes"]:
            pid = str(ph.get("id") or "").strip()
            sec_pw = sec.get(f"{pid}_password", "") if pid else ""
            ph["password"] = sec_pw if sec_pw != "" else str(ph.get("password") or "")

        sec_comm = sec.get("netgear_snmp_community", "")
        if sec_comm:
            base["switch_snmp"]["community"] = sec_comm
        elif not str(base["switch_snmp"].get("community") or "").strip():
            base["switch_snmp"]["community"] = netgear.DEFAULT_NETGEAR_COMMUNITY

        sec_tid = sec.get("proxmox_token_id", "")
        sec_tsec = sec.get("proxmox_token_secret", "")
        if sec_tid:
            base["proxmox"]["token_id"] = sec_tid
        if sec_tsec:
            base["proxmox"]["token_secret"] = sec_tsec
        if not str(base["proxmox"].get("url") or "").strip() and base["proxmox"].get("token_id") and base["proxmox"].get("token_secret"):
            base["proxmox"]["url"] = proxmox.DEFAULT_PROXMOX_URL

        return base

    def _save_net_cfg(data: dict[str, Any], secret_updates: dict[str, str | None] | None = None) -> None:
        """Persist secret updates to ``secrets.yaml`` and sanitized config to domain storage.

        Strips all password, SNMP community, and API token fields before writing
        ``.storage/home_hub.network_hub_config.json`` atomically with ``0o600`` mode.

        Args:
            data: Full Network Hub configuration dictionary.
            secret_updates: Optional mapping of ``secrets.yaml`` keys to upsert.

        Returns:
            ``None``.
        """
        # Persist secrets exclusively to /config/secrets.yaml
        if secret_updates:
            secrets_config.upsert_secrets_sync(
                secret_updates,
                sec_path=sec_path,
                section_comment="Network Hub",
            )
        # Strip all secret fields before writing non-secret config to .storage/home_hub.network_hub_config.json
        sanitized: dict[str, Any] = {
            "piholes": [
                {
                    "id": str(p.get("id") or "").strip(),
                    "name": str(p.get("name") or "").strip(),
                    "url": str(p.get("url") or "").strip(),
                }
                for p in (data.get("piholes") or [])
                if isinstance(p, dict)
            ],
            "infra": data.get("infra") or [],
            "switch_snmp": {
                "host": str((data.get("switch_snmp") or {}).get("host") or env_config.NETGEAR_SWITCH_HOST).strip(),
            },
            "proxmox": {
                "url": str((data.get("proxmox") or {}).get("url") or "").strip(),
            },
            "tailscale": dict(data.get("tailscale") or {}),
            "alerts_enabled": bool(data.get("alerts_enabled", True)),
            "hidden_offline": list(data.get("hidden_offline") or []),
        }
        save_storage_json_sync(cfg_path, sanitized)
        try:
            os.chmod(cfg_path, 0o600)
        except Exception:
            pass

    net_cfg = await hass.async_add_executor_job(_load_net_cfg)
    domain_data = hass.data.setdefault(DOMAIN, {})
    sessions_cache: dict[str, dict[str, Any]] = domain_data.setdefault("pihole_v6_sessions", {})

    if cmd == "save_auth":
        # Credentials arrive base64-encoded in a header rather than query params to avoid leaking secrets in URL logs
        raw_hdr = request.headers.get("X-Network-Config", "").strip()
        if not raw_hdr:
            return web.json_response({"ok": False, "error": "Missing credentials payload"}, status=400)
        try:
            payload = json.loads(base64.b64decode(raw_hdr).decode("utf-8"))
        except Exception as parse_err:
            return web.json_response({"ok": False, "error": f"Invalid payload: {parse_err}"}, status=400)

        incoming_list = payload.get("piholes") if isinstance(payload, dict) else None
        if not isinstance(incoming_list, list):
            return web.json_response({"ok": False, "error": "Missing piholes array"}, status=400)

        sec_updates: dict[str, str | None] = {}
        existing_by_id = {str(p.get("id")): p for p in net_cfg.get("piholes", []) if isinstance(p, dict)}
        updated_list = []
        for item in incoming_list:
            if not isinstance(item, dict):
                continue
            pid = str(item.get("id") or "").strip()
            if not pid:
                continue
            prev = existing_by_id.get(pid, {})
            raw_ph_url = str(item.get("url") or prev.get("url") or "").strip()
            ok_u, new_url, err_u = network_helpers.normalize_lan_url(raw_ph_url, "http")
            if not ok_u:
                return web.json_response({"ok": False, "error": f"Invalid Pi-hole URL ({pid}): {err_u}"}, status=400)
            new_name = str(item.get("name") or prev.get("name") or pid).strip()
            if item.get("clear_password"):
                new_pw = ""
                sec_updates[f"{pid}_password"] = ""
            elif str(item.get("password") or "") != "":
                new_pw = str(item.get("password"))
                sec_updates[f"{pid}_password"] = new_pw
            else:
                new_pw = str(prev.get("password") or "")
            updated_list.append({"id": pid, "name": new_name, "url": new_url, "password": new_pw})
            # Drop cached Pi-hole v6 SID/CSRF token so the next poll authenticates with updated credentials
            sessions_cache.pop(pid, None)

        if updated_list:
            net_cfg["piholes"] = updated_list

        sw_in = payload.get("switch_snmp") if isinstance(payload, dict) else None
        if isinstance(sw_in, dict):
            comm = str(sw_in.get("community") or "").strip()
            if comm:
                net_cfg.setdefault(
                    "switch_snmp",
                    {"host": netgear.DEFAULT_NETGEAR_HOST, "community": netgear.DEFAULT_NETGEAR_COMMUNITY},
                )["community"] = comm
                sec_updates["netgear_snmp_community"] = comm

        pve_in = payload.get("proxmox") if isinstance(payload, dict) else None
        if isinstance(pve_in, dict):
            prev_pve = net_cfg.get("proxmox") or {}
            raw_pve_url = str(pve_in.get("url") if "url" in pve_in else prev_pve.get("url") or "").strip()
            if pve_in.get("clear_proxmox"):
                pve_url = ""
            else:
                ok_pve, pve_url, err_pve = network_helpers.normalize_lan_url(raw_pve_url, "https")
                if not ok_pve:
                    return web.json_response({"ok": False, "error": f"Invalid Proxmox URL: {err_pve}"}, status=400)
            pve_tid_in = str(pve_in.get("token_id") or "").strip()
            pve_sec_in = str(pve_in.get("token_secret") or "").strip()
            pve_tid = pve_tid_in or str(prev_pve.get("token_id") or "").strip()
            pve_sec = pve_sec_in or str(prev_pve.get("token_secret") or "").strip()
            if pve_in.get("clear_proxmox"):
                pve_url, pve_tid, pve_sec = "", "", ""
                sec_updates["proxmox_token_id"] = ""
                sec_updates["proxmox_token_secret"] = ""
            else:
                if pve_tid_in:
                    sec_updates["proxmox_token_id"] = pve_tid_in
                if pve_sec_in:
                    sec_updates["proxmox_token_secret"] = pve_sec_in
            net_cfg["proxmox"] = {"url": pve_url, "token_id": pve_tid, "token_secret": pve_sec}

        ts_in = payload.get("tailscale") if isinstance(payload, dict) else None
        if isinstance(ts_in, dict):
            raw_ts_url = str(ts_in.get("telemetry_url") or "").strip()
            ok_ts, ts_url, err_ts = network_helpers.normalize_lan_url(
                raw_ts_url, "http", strip_trailing_slash=False
            )
            if not ok_ts:
                return web.json_response({"ok": False, "error": f"Invalid Tailscale URL: {err_ts}"}, status=400)
            net_cfg["tailscale"] = {"telemetry_url": ts_url}

        await hass.async_add_executor_job(_save_net_cfg, net_cfg, sec_updates)

        # Immediately probe saved Pi-hole, Proxmox, and Tailscale endpoints to validate credentials
        session = async_get_clientsession(hass)
        test_results = await asyncio.gather(
            *[pihole.poll_pihole(session, ph, sessions_cache) for ph in net_cfg["piholes"]]
        )
        pve_res = await proxmox.poll_proxmox_host(session, net_cfg.get("proxmox") or {})
        ts_cfg_now = net_cfg.get("tailscale") or {}
        ts_res = await tailscale.poll_tailscale_telemetry(session, str(ts_cfg_now.get("telemetry_url") or ""))
        return web.json_response({"ok": True, "piholes": list(test_results), "proxmox": pve_res, "tailscale": ts_res})

    if cmd == "domain":
        # Apply allow/deny rule across all configured Pi-holes; positive TTL schedules auto-expiry rollback in domain_data
        op = request.query.get("op", "allow").strip().lower()
        dom = request.query.get("domain", "").strip().lower()
        ttl_raw = request.query.get("ttl", "0").strip()
        ttl_sec = int(ttl_raw) if ttl_raw.isdigit() else 0
        if not dom or " " in dom or "/" in dom:
            return web.json_response({"ok": False, "error": "Enter a valid domain name (e.g. example.com)"}, status=400)
        res = await pihole.apply_pihole_domain_rule(
            hass,
            net_cfg.get("piholes", []),
            sessions_cache,
            domain_data,
            op,
            dom,
            ttl_sec,
        )
        return web.json_response(res)

    if cmd == "alerts":
        # Send a live test notification when ?test=1 is passed; otherwise toggle persisted alerts_enabled flag
        if request.query.get("test") == "1":
            try:
                from .shared import _normalize_notify_services

                targets = _normalize_notify_services(env_config.PRIMARY_NOTIFY_SERVICE, hass=hass)
                if not targets:
                    return web.json_response({"ok": False, "error": "No mobile notify service configured in NOTIFY_SERVICES"}, status=400)
                for nsvc in targets:
                    await hass.services.async_call(
                        "notify",
                        nsvc,
                        {
                            "title": "🌐 Network Alerts Active",
                            "message": "Test notification from Home Network Hub (Pi-hole, AiMesh & Switch watchdog).",
                            "data": {"url": "/dashboard-network", "group": "network-alerts"},
                        },
                        blocking=True,
                    )
                return web.json_response({"ok": True, "tested": True, "targets": targets})
            except Exception as n_err:
                return web.json_response({"ok": False, "error": str(n_err)}, status=500)
        if "enabled" in request.query:
            net_cfg["alerts_enabled"] = request.query.get("enabled", "1").strip().lower() in ("1", "true", "yes", "on")
            await hass.async_add_executor_job(_save_net_cfg, net_cfg)
        return web.json_response({"ok": True, "alerts_enabled": bool(net_cfg.get("alerts_enabled", True))})

    if cmd == "sync_lan":
        # Reload all asuswrt config entries and flush LAN/Pi-hole caches to force a clean client refresh
        reloaded_ids: list[str] = []
        for ce in hass.config_entries.async_entries("asuswrt"):
            try:
                await hass.config_entries.async_reload(ce.entry_id)
                reloaded_ids.append(ce.entry_id)
            except Exception:
                pass
        domain_data.pop("asus_live_devs_cache", None)
        domain_data.pop("asus_appget_cache", None)
        domain_data.pop("pihole_netdevs_cache", None)
        await asyncio.sleep(1.5)
        return web.json_response({"ok": True, "reloaded": reloaded_ids})

    if cmd == "forget_client":
        f_mac = request.query.get("mac", "").lower().strip()
        f_ip = request.query.get("ip", "").strip()
        if not f_mac and not f_ip:
            return web.json_response({"ok": False, "error": "Missing mac or ip"}, status=400)
        hidden_set = set(net_cfg.get("hidden_offline") or [])
        if f_mac:
            hidden_set.add(f_mac)
        if f_ip:
            hidden_set.add(f_ip)
        net_cfg["hidden_offline"] = sorted(hidden_set)
        await hass.async_add_executor_job(_save_net_cfg, net_cfg)

        removed_eids: list[str] = []
        # Also remove matching asuswrt device_tracker/orphan device entries so forgotten clients do not reappear
        if f_mac:
            try:
                from homeassistant.helpers import device_registry as dr, entity_registry as er

                ent_reg = er.async_get(hass)
                dev_reg = dr.async_get(hass)
                touched_devs: set[str] = set()
                for ent in list(ent_reg.entities.values()):
                    if ent.platform == "asuswrt" and ent.domain == "device_tracker" and str(ent.unique_id or "").lower().strip() == f_mac:
                        if ent.device_id:
                            touched_devs.add(ent.device_id)
                        ent_reg.async_remove(ent.entity_id)
                        removed_eids.append(ent.entity_id)
                for did in touched_devs:
                    if dev_reg.async_get(did) and not er.async_entries_for_device(ent_reg, did, include_disabled_entities=True):
                        dev_reg.async_remove_device(did)
            except Exception:
                pass
        domain_data.pop("asus_live_devs_cache", None)
        domain_data.pop("asus_appget_cache", None)
        return web.json_response({"ok": True, "mac": f_mac, "ip": f_ip, "removed_entities": removed_eids})

    if cmd == "blocking":
        # Fan out Pi-hole v6 blocking toggle (or timed pause) to one or both Pi-hole instances
        target = request.query.get("target", "both").strip().lower()
        enable_blk = request.query.get("blocking", "1").strip().lower() in ("1", "true", "yes", "on")
        timer_raw = request.query.get("timer", "").strip()
        timer_val: int | None = None
        if not enable_blk and timer_raw.isdigit() and int(timer_raw) > 0:
            timer_val = int(timer_raw)

        targets = [
            ph for ph in net_cfg.get("piholes", [])
            if target == "both" or str(ph.get("id", "")).lower() == target
        ]

        async with _pooled_session(hass) as session:
            results = await asyncio.gather(
                *[pihole.set_pihole_blocking(session, ph, sessions_cache, enable_blk, timer_val) for ph in targets]
            )
        return web.json_response({"ok": all(r.get("ok") for r in results), "results": list(results)})

    # Default: cmd == "status" -> poll both Pi-holes + LAN/WAN probes + Switch SNMP + Proxmox + Tailscale in parallel
    sw_cfg = net_cfg.get("switch_snmp") or {
        "host": netgear.DEFAULT_NETGEAR_HOST,
        "community": netgear.DEFAULT_NETGEAR_COMMUNITY,
    }
    pve_cfg = net_cfg.get("proxmox") or {}
    ts_cfg = net_cfg.get("tailscale") or {}
    ts_telem_url = str(ts_cfg.get("telemetry_url") or tailscale.DEFAULT_TAILSCALE_TELEMETRY_URL).strip()
    # Persist prior byte counters in domain_data so Proxmox and Tailscale connectors can compute live throughput deltas
    pve_net_prev = domain_data.setdefault("proxmox_net_prev", {})
    ts_peer_prev = domain_data.setdefault("tailscale_peer_prev", {})
    async with _pooled_session(hass) as session:
        ph_task = asyncio.gather(
            *[pihole.poll_pihole(session, ph, sessions_cache) for ph in net_cfg.get("piholes", [])]
        )
        infra_list = net_cfg.get("infra", [])
        infra_task = asyncio.gather(
            *[pihole.probe_host(str(item.get("host", "")), list(item.get("ports") or [80])) for item in infra_list]
        )
        snmp_task = netgear.poll_netgear_snmp(
            hass,
            str(sw_cfg.get("host") or netgear.DEFAULT_NETGEAR_HOST),
            str(sw_cfg.get("community") or netgear.DEFAULT_NETGEAR_COMMUNITY),
        )
        pve_task = proxmox.poll_proxmox_host(session, pve_cfg, pve_net_prev)
        ts_task = tailscale.poll_tailscale_telemetry(session, ts_telem_url, ts_peer_prev)
        ph_results, infra_probes, sw_snmp, pve_info, ts_telem = await asyncio.gather(
            ph_task, infra_task, snmp_task, pve_task, ts_task
        )

        ts_guest = pve_info.get("tailscale_guest") if isinstance(pve_info, dict) else None
        # If the user didn't configure a custom URL and Tailscale LXC has a different DHCP IP, retry telemetry on that IP once
        if (
            not ts_telem.get("telemetry_online")
            and isinstance(ts_guest, dict)
            and ts_guest.get("lan_ip")
            and ts_guest["lan_ip"] not in ts_telem_url
        ):
            auto_ts_url = f"http://{ts_guest['lan_ip']}:{env_config.TAILSCALE_TELEMETRY_PORT}/status.json"
            ts_telem = await tailscale.poll_tailscale_telemetry(session, auto_ts_url, ts_peer_prev)

        tailscale_out: dict[str, Any] = {
            "detected": bool(ts_guest or ts_telem.get("telemetry_online")),
            "guest": ts_guest,
            **ts_telem,
        }

        # Build IP -> Friendly Device Name map from ASUS GT-BE98 Pro (asuswrt) + HA registries + Pi-hole MAC/IPv6 table
        pihole1_host = network_helpers.strip_url_to_host(env_config.PIHOLE_PRIMARY_URL)
        pihole2_host = network_helpers.strip_url_to_host(env_config.PIHOLE_SECONDARY_URL)
        ip_to_name: dict[str, str] = {
            env_config.MAIN_ROUTER_HOST: "ASUS GT-BE98 Pro",
            env_config.NETGEAR_SWITCH_HOST: "Netgear GS724TPv3",
            env_config.TAILSCALE_HOST: "Tailscale Gateway",
            env_config.PROXMOX_HOST: "Proxmox VE",
            env_config.HA_HOST: "Home Assistant",
            env_config.WEBOS_BASEMENT_IP: "Basement LG TV",
            env_config.ROKU_GUEST_IP: "Guest Bedroom Roku",
            env_config.AIMESH_NODE_HOST: "ASUS AiMesh Node",
            env_config.ROKU_MASTER_IP: "Master Bedroom Roku",
        }
        if pihole1_host:
            ip_to_name[pihole1_host] = "pihole1"
        if pihole2_host:
            ip_to_name[pihole2_host] = "pihole2"
        if isinstance(ts_guest, dict) and ts_guest.get("lan_ip"):
            ip_to_name[str(ts_guest["lan_ip"])] = "Tailscale Gateway"

        mac_to_name: dict[str, str] = {}
        mac_to_vendor: dict[str, str] = {}
        ip_to_vendor: dict[str, str] = {}
        mac_to_last_seen: dict[str, int] = {}
        ip_to_last_seen: dict[str, int] = {}
        ip_to_mac: dict[str, str] = {}
        mac_to_ip: dict[str, str] = {}
        known_asus_er_macs: set[str] = set()
        mac_re = re.compile(r"^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$", re.I)

        def _lookup_vendor(mac_val: str = "", ip_val: str = "") -> str:
            """Resolve a device's hardware vendor from MAC/IP tables or OUI prefix lookup.

            Args:
                mac_val: Device MAC address string (case-insensitive).
                ip_val: Device IPv4/IPv6 address string.

            Returns:
                Resolved manufacturer/vendor string, or ``""`` if unknown.
            """
            mv = str(mac_val or "").lower().strip()
            iv = str(ip_val or "").strip()
            if mv and mv in mac_to_vendor:
                return mac_to_vendor[mv]
            if iv and iv in ip_to_vendor:
                return ip_to_vendor[iv]
            return network_helpers.lookup_oui_vendor(mv)

        def _record_last_seen(mac_val: str, ip_val: str, ts_val: Any) -> None:
            """Record the latest valid Unix timestamp observed for a MAC and/or IP.

            Ignores unparseable values and timestamps at or before ``1600000000``
            (pre-2020 sentinel/zero epochs) and keeps only the maximum timestamp seen.

            Args:
                mac_val: Device MAC address string.
                ip_val: Device IP address string.
                ts_val: Candidate Unix epoch timestamp (int, float, or numeric string).

            Returns:
                ``None``.
            """
            try:
                t_int = int(ts_val)
            except Exception:
                return
            # Reject zero/pre-2020 sentinel epochs from uninitialized device records
            if t_int <= 1600000000:
                return
            mv = str(mac_val or "").lower().strip()
            iv = str(ip_val or "").strip()
            if mv and t_int > mac_to_last_seen.get(mv, 0):
                mac_to_last_seen[mv] = t_int
            if iv and t_int > ip_to_last_seen.get(iv, 0):
                ip_to_last_seen[iv] = t_int

        def _is_good_name(nm: str | None) -> bool:
            """Return whether ``nm`` is a meaningful human-readable device name.

            Filters out blank strings, placeholder tokens (``unknown``, ``none``, ``*``),
            raw MAC addresses, and bare IPv4 literals.

            Args:
                nm: Candidate display name string or ``None``.

            Returns:
                ``True`` if ``nm`` is usable as a friendly device label, else ``False``.
            """
            if not nm:
                return False
            s = nm.strip()
            if not s or s.lower() in ("unknown", "none", "*") or mac_re.match(s):
                return False
            if re.match(r"^\d{1,3}(\.\d{1,3}){3}$", s):
                return False
            return True

        # 1) HA Device Registry (MAC -> name/manufacturer) & Entity Registry (valid asuswrt MACs) & Config Entries (host -> title)
        try:
            from homeassistant.helpers import device_registry as dr, entity_registry as er

            dev_reg = dr.async_get(hass)
            ent_reg = er.async_get(hass)
            for ent in ent_reg.entities.values():
                if ent.platform == "asuswrt" and ent.domain == "device_tracker":
                    um = str(ent.unique_id or "").lower().strip()
                    if mac_re.match(um):
                        known_asus_er_macs.add(um)
            for dev in dev_reg.devices.values():
                dname = (dev.name_by_user or dev.name or "").strip()
                dmfr = str(dev.manufacturer or "").strip()
                dev_macs: list[str] = []
                for ctype, cval in (dev.connections or ()):
                    if ctype == dr.CONNECTION_NETWORK_MAC and cval:
                        mlo = str(cval).lower().strip()
                        dev_macs.append(mlo)
                        if _is_good_name(dname):
                            mac_to_name[mlo] = dname
                        if dmfr and mlo not in mac_to_vendor:
                            mac_to_vendor[mlo] = dmfr
                # Link single-device config entry host IP -> device MAC/vendor (deduplicates tplink/vizio/roku/webostv)
                if dev_macs and dev.config_entries:
                    for ce_id in dev.config_entries:
                        ce_o = hass.config_entries.async_get_entry(ce_id)
                        if ce_o is None or ce_o.domain not in ("tplink", "vizio", "roku", "webostv"):
                            continue
                        h_raw = str(ce_o.data.get("host") or ce_o.data.get("ip_address") or "").strip()
                        if h_raw:
                            h_ip = network_helpers.strip_url_to_host(h_raw)
                            if h_ip.startswith(env_config.LAN_SUBNET_PREFIX) and h_ip != env_config.MAIN_ROUTER_HOST:
                                ip_to_mac.setdefault(h_ip, dev_macs[0])
                                mac_to_ip.setdefault(dev_macs[0], h_ip)
                                if dmfr:
                                    ip_to_vendor.setdefault(h_ip, dmfr)
                # Record last_changed/last_updated from any entity attached to this device as fallback last_seen
                if dev_macs:
                    for d_ent in er.async_entries_for_device(ent_reg, dev.id, include_disabled_entities=False):
                        d_st = hass.states.get(d_ent.entity_id)
                        if d_st is not None and d_st.last_changed is not None:
                            try:
                                _record_last_seen(dev_macs[0], mac_to_ip.get(dev_macs[0], ""), d_st.last_changed.timestamp())
                            except Exception:
                                pass
        except Exception:
            pass

        try:
            for ce in hass.config_entries.async_entries():
                h_raw = str(ce.data.get("host") or ce.data.get("ip_address") or "").strip()
                if h_raw:
                    h_ip = network_helpers.strip_url_to_host(h_raw)
                    if h_ip.startswith(env_config.LAN_SUBNET_PREFIX) and h_ip not in ip_to_name and _is_good_name(ce.title):
                        ip_to_name[h_ip] = ce.title.strip()
        except Exception:
            pass

        # 2) ASUS GT-BE98 Pro live router device table: query unfiltered appGet.cgi (get_clientlist + nmp_client_list)
        # AND fallback to HA asuswrt's async_get_connected_devices() (cached 30s)
        asus_clients_by_ip: dict[str, dict[str, Any]] = {}
        asus_offline_by_mac: dict[str, dict[str, Any]] = {}
        live_router_by_mac: dict[str, dict[str, Any]] = {}
        asus_appget: dict[str, Any] = {"ok": False}
        try:
            api_objs_found, dev_dicts_found = asus.discover_asuswrt_runtime(hass)

            # Primary: query full unfiltered ASUS appGet.cgi (exact Main+AiMesh Online + full Offline list)
            asus_appget = await asus.poll_asus_appget(hass, session, api_objs_found, domain_data)
            if asus_appget.get("ok") and isinstance(asus_appget.get("clients_by_mac"), dict):
                for mac_s, cinfo in asus_appget["clients_by_mac"].items():
                    c_nm = str(cinfo.get("name") or "").strip()
                    c_ip = str(cinfo.get("ip") or "").strip()
                    c_vd = str(cinfo.get("vendor") or "").strip()
                    if _is_good_name(c_nm):
                        mac_to_name[mac_s] = c_nm
                        if c_ip:
                            ip_to_name[c_ip] = c_nm
                    if c_vd:
                        mac_to_vendor[mac_s] = c_vd
                        if c_ip:
                            ip_to_vendor.setdefault(c_ip, c_vd)
                    if c_ip:
                        ip_to_mac.setdefault(c_ip, mac_s)
                        mac_to_ip.setdefault(mac_s, c_ip)

            # Poll fresh live client names directly from ASUS router API (30s cache)
            live_router_by_mac = await asus.poll_asus_live_devices(api_objs_found, domain_data)

            # Apply fresh router names first (highest authority from router itself)
            for mac_s, linfo in live_router_by_mac.items():
                l_nm = str(linfo.get("name") or "").strip()
                l_ip = str(linfo.get("ip") or "").strip()
                if l_ip == "0.0.0.0":
                    l_ip = ""
                if _is_good_name(l_nm):
                    mac_to_name[mac_s] = l_nm
                    if l_ip and re.match(r"^\d{1,3}(\.\d{1,3}){3}$", l_ip):
                        ip_to_name[l_ip] = l_nm
                if l_ip and re.match(r"^\d{1,3}(\.\d{1,3}){3}$", l_ip):
                    asus_clients_by_ip[l_ip] = {
                        "ip": l_ip,
                        "name": l_nm if _is_good_name(l_nm) else (ip_to_name.get(l_ip) or mac_to_name.get(mac_s) or mac_s.upper()),
                        "mac": mac_s,
                        "connected": True,
                    }

            # Merge any remaining cached AsusWrtDevInfo entries (using live router name if available for that MAC)
            for devs in dev_dicts_found:
                for mac_k, dev_info in devs.items():
                    mac_s = str(
                        getattr(dev_info, "mac", None)
                        or getattr(dev_info, "_mac", None)
                        or (dev_info.get("mac") if isinstance(dev_info, dict) else None)
                        or mac_k
                        or ""
                    ).lower().strip()
                    d_ip = str(
                        getattr(dev_info, "ip_address", None)
                        or getattr(dev_info, "_ip_address", None)
                        or getattr(dev_info, "ip", None)
                        or (dev_info.get("ip_address") if isinstance(dev_info, dict) else None)
                        or (dev_info.get("ip") if isinstance(dev_info, dict) else None)
                        or ""
                    ).strip()
                    if d_ip == "0.0.0.0":
                        d_ip = ""
                    live_hit = live_router_by_mac.get(mac_s)
                    if live_hit and _is_good_name(live_hit.get("name")):
                        d_nm = str(live_hit["name"]).strip()
                        # Keep HA's in-memory AsusWrtDevInfo._name synced with the router's live name too
                        if hasattr(dev_info, "_name") and getattr(dev_info, "_name", None) != d_nm:
                            try:
                                dev_info._name = d_nm
                            except Exception:
                                pass
                    else:
                        d_nm = str(
                            getattr(dev_info, "name", None)
                            or getattr(dev_info, "_name", None)
                            or (dev_info.get("name") if isinstance(dev_info, dict) else None)
                            or ""
                        ).strip()
                    d_conn = bool(
                        live_hit is not None
                        or getattr(dev_info, "is_connected", False)
                        or (dev_info.get("is_connected") if isinstance(dev_info, dict) else False)
                    )
                    if not _is_good_name(d_nm) and mac_s in mac_to_name:
                        d_nm = mac_to_name[mac_s]
                    if _is_good_name(d_nm):
                        if mac_s:
                            mac_to_name.setdefault(mac_s, d_nm)
                        if d_ip and d_ip not in ip_to_name:
                            ip_to_name[d_ip] = d_nm
                    last_act = getattr(dev_info, "last_activity", None) or getattr(dev_info, "_last_activity", None)
                    if last_act is not None and hasattr(last_act, "timestamp"):
                        try:
                            _record_last_seen(mac_s, d_ip, last_act.timestamp())
                        except Exception:
                            pass
                    if d_ip and re.match(r"^\d{1,3}(\.\d{1,3}){3}$", d_ip):
                        if mac_s:
                            ip_to_mac.setdefault(d_ip, mac_s)
                            mac_to_ip.setdefault(mac_s, d_ip)
                        prev_c = asus_clients_by_ip.get(d_ip)
                        if prev_c is None or (d_conn and not prev_c.get("connected")):
                            asus_clients_by_ip[d_ip] = {
                                "ip": d_ip,
                                "name": d_nm if _is_good_name(d_nm) else (ip_to_name.get(d_ip) or mac_to_name.get(mac_s) or (mac_s.upper() if mac_s else d_ip)),
                                "mac": mac_s,
                                "connected": d_conn,
                            }
                    elif not d_conn and mac_s and mac_s not in live_router_by_mac and mac_s in known_asus_er_macs:
                        best_off_nm = d_nm if _is_good_name(d_nm) else mac_to_name.get(mac_s, "")
                        if _is_good_name(best_off_nm):
                            asus_offline_by_mac[mac_s] = {
                                "ip": mac_to_ip.get(mac_s, ""),
                                "name": best_off_nm,
                                "mac": mac_s,
                                "connected": False,
                            }
        except Exception:
            pass

        # 3) Live device_tracker states (ip + mac attributes)
        try:
            for st in hass.states.async_all("device_tracker"):
                a = st.attributes or {}
                nm = str(a.get("friendly_name") or "").strip()
                ip_a = str(a.get("ip") or a.get("ip_address") or "").strip()
                mac_a = str(a.get("mac") or a.get("mac_address") or "").lower().strip()
                if _is_good_name(nm):
                    if mac_a:
                        mac_to_name.setdefault(mac_a, nm)
                    if ip_a and ip_a not in ip_to_name:
                        ip_to_name[ip_a] = nm
        except Exception:
            pass

        # 4) Pi-hole v6 /api/network/devices (cached 3m) to map IPv6 ULA & secondary IPs via MAC -> Asus name!
        ph_netdevs = await pihole.fetch_pihole_network_devices(
            session, net_cfg.get("piholes", []), sessions_cache, domain_data
        )
        for nd in ph_netdevs:
            if not isinstance(nd, dict):
                continue
            hw = str(nd.get("hwaddr") or "").lower().strip()
            mv = str(nd.get("macVendor") or "").strip()
            lq = nd.get("lastQuery")
            fs = nd.get("firstSeen")
            if hw and mv and mv.lower() not in ("unknown", "none"):
                mac_to_vendor.setdefault(hw, mv)
            if lq:
                _record_last_seen(hw, "", lq)
            elif fs:
                _record_last_seen(hw, "", fs)
            ips_raw = nd.get("ips") or []
            ip_strs: list[str] = []
            ph_host_name = ""
            for ip_item in ips_raw:
                if isinstance(ip_item, dict):
                    ia = str(ip_item.get("ip") or "").strip()
                    inm = str(ip_item.get("name") or "").strip()
                    ils = ip_item.get("lastSeen")
                    if ia:
                        ip_strs.append(ia)
                        if ils:
                            _record_last_seen(hw, ia, ils)
                        if ia.startswith(env_config.LAN_SUBNET_PREFIX) and hw:
                            ip_to_mac.setdefault(ia, hw)
                            mac_to_ip.setdefault(hw, ia)
                            if mv and mv.lower() not in ("unknown", "none"):
                                ip_to_vendor.setdefault(ia, mv)
                    if not ph_host_name and _is_good_name(inm):
                        ph_host_name = inm
                elif isinstance(ip_item, str) and ip_item.strip():
                    ip_strs.append(ip_item.strip())
            resolved_nm = mac_to_name.get(hw) or ""
            if not resolved_nm:
                for ia in ip_strs:
                    if ia in ip_to_name:
                        resolved_nm = ip_to_name[ia]
                        break
            if not resolved_nm and ph_host_name:
                resolved_nm = ph_host_name
            if _is_good_name(resolved_nm):
                for ia in ip_strs:
                    if ia.startswith(env_config.LAN_SUBNET_PREFIX):
                        ip_to_name.setdefault(ia, resolved_nm)

        def _format_client_display(raw_name: str, raw_ip: str) -> str:
            """Format a Pi-hole client label as ``Name (IP)`` with compact IPv6 ellipsis.

            Prefers the resolved friendly name from ``ip_to_name`` over ``raw_name``
            and shortens long IPv6 addresses (>18 chars) for compact dashboard pills.

            Args:
                raw_name: Client hostname reported by Pi-hole.
                raw_ip: Client IPv4 or IPv6 address string.

            Returns:
                Formatted display string (e.g. ``"Apple TV (10.0.0.5)"`` or raw IP).
            """
            ip_s = str(raw_ip or "").strip()
            nm_s = str(raw_name or "").strip()
            best = ip_to_name.get(ip_s) or (nm_s if _is_good_name(nm_s) else "")
            if not best:
                return ip_s or nm_s
            if not ip_s:
                return best
            if ":" in ip_s and len(ip_s) > 18:
                short_v6 = f"{ip_s[:9]}…{ip_s[-5:]}"
                return f"{best} ({short_v6})"
            return f"{best} ({ip_s})"

        for ph_r in ph_results:
            for tc in ph_r.get("top_clients") or []:
                tc["name"] = _format_client_display(tc.get("name", ""), tc.get("ip", ""))
            for rb in ph_r.get("recent_blocked") or []:
                rb["client"] = _format_client_display(rb.get("client", ""), rb.get("ip", ""))

    infra_out = []
    for item, pr in zip(infra_list, infra_probes):
        infra_out.append({
            "id": item.get("id"),
            "name": item.get("name"),
            "role": item.get("role"),
            "host": item.get("host"),
            "url": item.get("url") or "",
            "online": pr.get("online", False),
            "latency_ms": pr.get("latency_ms"),
        })

    # Aggregate combined query/block totals, 10-min 24h history buckets, gravity parity, and recent blocked feed
    total_q = 0
    total_b = 0
    max_clients = 0
    gravity_counts: list[int] = []
    split_raw: list[tuple[str, str, int]] = []
    hist_buckets: dict[int, dict[str, int]] = {}
    merged_blocked: list[dict[str, Any]] = []

    for ph_r in ph_results:
        sm = ph_r.get("summary")
        q_cnt = 0
        if isinstance(sm, dict):
            q_obj = sm.get("queries") or {}
            c_obj = sm.get("clients") or {}
            g_obj = sm.get("gravity") or {}
            q_cnt = int(q_obj.get("total") or 0)
            total_q += q_cnt
            total_b += int(q_obj.get("blocked") or 0)
            max_clients = max(max_clients, int(c_obj.get("active") or 0))
            if g_obj.get("domains_being_blocked") is not None:
                gravity_counts.append(int(g_obj["domains_being_blocked"]))
        split_raw.append((str(ph_r.get("id") or ""), str(ph_r.get("name") or ""), q_cnt))

        for b in ph_r.get("history") or []:
            ts_bucket = int(b.get("ts", 0))
            if ts_bucket <= 0:
                continue
            # Align to 10-min (600s) bucket so pihole1 & pihole2 merge cleanly
            ts_norm = (ts_bucket // 600) * 600
            cur_b = hist_buckets.setdefault(ts_norm, {"ts": ts_norm, "total": 0, "blocked": 0})
            cur_b["total"] += int(b.get("total", 0))
            cur_b["blocked"] += int(b.get("blocked", 0))
        ph_r.pop("history", None)

        for row in ph_r.get("recent_blocked") or []:
            merged_blocked.append(row)
        ph_r.pop("recent_blocked", None)

    # Save gravity counts for the background watchdog's 15-minute drift detector
    domain_data["last_gravity_counts"] = gravity_counts
    history_24h = [hist_buckets[k] for k in sorted(hist_buckets.keys())][-144:]
    merged_blocked.sort(key=lambda r: float(r.get("ts") or 0), reverse=True)
    blocked_feed = merged_blocked[:35]

    split_out = [
        {
            "id": pid,
            "name": pname,
            "queries": qcnt,
            "pct": round((qcnt / total_q) * 100.0, 1) if total_q > 0 else 0.0,
        }
        for pid, pname, qcnt in split_raw
    ]

    combined = {
        "total_queries": total_q,
        "total_blocked": total_b,
        "percent_blocked": round((total_b / total_q) * 100.0, 1) if total_q > 0 else 0.0,
        "active_clients": max_clients,
        "domains_being_blocked": max(gravity_counts) if gravity_counts else 0,
        "gravity_synced": (len(gravity_counts) >= 2 and len(set(gravity_counts)) == 1),
        "all_blocking_enabled": all(r.get("blocking") == "enabled" for r in ph_results if r.get("authenticated")),
        "any_authenticated": any(r.get("authenticated") for r in ph_results),
        "split": split_out,
    }

    router_info = asus.get_asus_router_info(hass)

    # Infrastructure hosts verified online by direct probes/SNMP/Proxmox override idle router ARP states
    online_infra_ips: set[str] = {env_config.HA_HOST}
    for io_it in infra_out:
        if io_it.get("online") and io_it.get("host"):
            online_infra_ips.add(str(io_it["host"]).strip())
    for ph_it in ph_results:
        if ph_it.get("online") and ph_it.get("host"):
            online_infra_ips.add(str(ph_it["host"]).strip())
    if isinstance(sw_snmp, dict) and sw_snmp.get("reachable"):
        online_infra_ips.add(str(sw_cfg.get("host") or env_config.NETGEAR_SWITCH_HOST).strip())
    if isinstance(pve_info, dict) and pve_info.get("online") and pve_info.get("url"):
        pve_h = network_helpers.strip_url_to_host(str(pve_info["url"]))
        if pve_h:
            online_infra_ips.add(pve_h)
    if isinstance(ts_guest, dict) and ts_guest.get("status") == "running" and ts_guest.get("lan_ip"):
        online_infra_ips.add(str(ts_guest["lan_ip"]).strip())

    hidden_offline_set = {str(x).lower().strip() for x in (net_cfg.get("hidden_offline") or []) if str(x).strip()}
    # Router itself & AiMesh node have dedicated cards above and are not counted as router clients by ASUS
    router_fabric_ips = {env_config.MAIN_ROUTER_HOST, env_config.AIMESH_NODE_HOST}
    lan_map: dict[str, dict[str, Any]] = {}
    seen_lan_macs: set[str] = set()
    seen_lan_names: set[str] = set()

    if asus_appget.get("ok") and isinstance(asus_appget.get("clients_by_mac"), dict) and len(asus_appget["clients_by_mac"]) > 0:
        # Authoritative 1-to-1 ASUS Router App client list (Main + AiMesh Online + full Offline table)
        generic_router_names = {"tp-link systems inc", "tp-link", "msft 5.0", "proxmox server solutions gmbh", "azurewave technology inc."}
        for m_k, cinfo in asus_appget["clients_by_mac"].items():
            ip_k = str(cinfo.get("ip") or mac_to_ip.get(m_k) or "").strip()
            if ip_k and (not ip_k.startswith(env_config.LAN_SUBNET_PREFIX) or ip_k in router_fabric_ips):
                ip_k = ""
            is_conn = bool(cinfo.get("connected")) or (bool(ip_k) and ip_k in online_infra_ips)
            if not is_conn and ((m_k and m_k in hidden_offline_set) or (ip_k and ip_k in hidden_offline_set)):
                continue
            nick_nm = str(cinfo.get("nick") or "").strip()
            raw_nm = str(cinfo.get("name") or "").strip()
            # Prefer user nickName from router; if router only has a generic OUI name, use HA's friendly name (e.g. Family Room Ceiling Light 1)
            if _is_good_name(nick_nm):
                best_nm = nick_nm
            elif raw_nm.lower() in generic_router_names and (_is_good_name(mac_to_name.get(m_k)) or _is_good_name(ip_to_name.get(ip_k))):
                best_nm = mac_to_name.get(m_k) or ip_to_name.get(ip_k) or raw_nm
            elif _is_good_name(raw_nm):
                best_nm = raw_nm
            else:
                best_nm = ip_to_name.get(ip_k) or mac_to_name.get(m_k) or m_k.upper()
            vend_v = str(cinfo.get("vendor") or "").strip() or _lookup_vendor(m_k, ip_k)
            router_cts = int(cinfo.get("conn_ts") or 0)
            ls_ts = max(router_cts, mac_to_last_seen.get(m_k, 0), ip_to_last_seen.get(ip_k, 0))
            lan_map[f"mac:{m_k}"] = {
                "ip": ip_k,
                "name": best_nm,
                "mac": m_k,
                "vendor": vend_v,
                "last_seen": ls_ts if ls_ts > 0 else None,
                "connected": is_conn,
                "conn_band": str(cinfo.get("conn_band") or "") if is_conn else "",
                "rssi": cinfo.get("rssi") if is_conn else None,
                "aimesh": bool(cinfo.get("aimesh")) if is_conn else False,
            }
            seen_lan_macs.add(m_k)
            seen_lan_names.add(best_nm.strip().lower())

        live_on_cnt = sum(1 for x in lan_map.values() if x.get("connected"))
        router_info["devices_connected"] = str(live_on_cnt)
        router_info["live_connected_count"] = live_on_cnt
        router_info["client_source"] = "asus_appget"
    else:
        router_info["client_source"] = "asuswrt_fallback"
        router_info["appget_error"] = asus_appget.get("error")
        for ip_k, a_info in asus_clients_by_ip.items():
            if not ip_k.startswith(env_config.LAN_SUBNET_PREFIX) or ip_k in router_fabric_ips:
                continue
            best_nm = ip_to_name.get(ip_k) or a_info["name"]
            m_k = str(a_info.get("mac") or ip_to_mac.get(ip_k) or "").lower().strip()
            is_conn = bool(a_info.get("connected")) or (ip_k in online_infra_ips)
            if not is_conn and ((m_k and m_k in hidden_offline_set) or ip_k in hidden_offline_set):
                continue
            ls_ts = max(mac_to_last_seen.get(m_k, 0), ip_to_last_seen.get(ip_k, 0))
            lan_map[ip_k] = {
                "ip": ip_k,
                "name": best_nm,
                "mac": m_k,
                "vendor": _lookup_vendor(m_k, ip_k),
                "last_seen": ls_ts if ls_ts > 0 else None,
                "connected": is_conn,
            }
            if m_k:
                seen_lan_macs.add(m_k)
            seen_lan_names.add(best_nm.strip().lower())
        for ip_k, nm_v in ip_to_name.items():
            if not ip_k.startswith(env_config.LAN_SUBNET_PREFIX) or ip_k in lan_map or ip_k in router_fabric_ips:
                continue
            m_k = str(ip_to_mac.get(ip_k) or "").lower().strip()
            if m_k and m_k in seen_lan_macs:
                continue
            is_conn = ip_k in online_infra_ips
            if not is_conn and ((m_k and m_k in hidden_offline_set) or ip_k in hidden_offline_set):
                continue
            ls_ts = max(mac_to_last_seen.get(m_k, 0), ip_to_last_seen.get(ip_k, 0))
            lan_map[ip_k] = {
                "ip": ip_k,
                "name": nm_v,
                "mac": m_k,
                "vendor": _lookup_vendor(m_k, ip_k),
                "last_seen": ls_ts if ls_ts > 0 else None,
                "connected": is_conn,
            }
            if m_k:
                seen_lan_macs.add(m_k)
            seen_lan_names.add(nm_v.strip().lower())
        for mac_k, off_info in asus_offline_by_mac.items():
            if mac_k in seen_lan_macs or mac_k in hidden_offline_set:
                continue
            off_nm = str(off_info.get("name") or "").strip()
            if not off_nm:
                continue
            off_ip = str(off_info.get("ip") or mac_to_ip.get(mac_k) or "").strip()
            if off_ip and not off_ip.startswith(env_config.LAN_SUBNET_PREFIX):
                off_ip = ""
            if off_ip and off_ip in lan_map:
                if not lan_map[off_ip].get("mac"):
                    lan_map[off_ip]["mac"] = mac_k
                if not lan_map[off_ip].get("vendor"):
                    lan_map[off_ip]["vendor"] = _lookup_vendor(mac_k, off_ip)
                ls_merge = max(int(lan_map[off_ip].get("last_seen") or 0), mac_to_last_seen.get(mac_k, 0))
                if ls_merge > 0:
                    lan_map[off_ip]["last_seen"] = ls_merge
                seen_lan_macs.add(mac_k)
                continue
            # Avoid duplicating Basement LG TV if already present at WEBOS_BASEMENT_IP
            webos_ip = env_config.WEBOS_BASEMENT_IP
            if mac_k == env_config.WEBOS_BASEMENT_MAC and webos_ip in lan_map:
                if not lan_map[webos_ip].get("mac"):
                    lan_map[webos_ip]["mac"] = mac_k
                if not lan_map[webos_ip].get("vendor"):
                    lan_map[webos_ip]["vendor"] = _lookup_vendor(mac_k, webos_ip)
                ls_lg = max(int(lan_map[webos_ip].get("last_seen") or 0), mac_to_last_seen.get(mac_k, 0))
                if ls_lg > 0:
                    lan_map[webos_ip]["last_seen"] = ls_lg
                continue
            if off_nm.lower() in seen_lan_names:
                continue
            ls_ts = max(mac_to_last_seen.get(mac_k, 0), ip_to_last_seen.get(off_ip, 0))
            lan_map[f"mac:{mac_k}"] = {
                "ip": off_ip,
                "name": off_nm,
                "mac": mac_k,
                "vendor": _lookup_vendor(mac_k, off_ip),
                "last_seen": ls_ts if ls_ts > 0 else None,
                "connected": False,
            }
            seen_lan_macs.add(mac_k)
            seen_lan_names.add(off_nm.lower())

    # Sort online clients alphabetically first, then offline clients by most-recently-seen descending
    def _lan_sort_key(x: dict[str, Any]) -> tuple[Any, ...]:
        """Compute deterministic sort key placing online clients alphabetically before offline ones.

        Offline clients are ordered by descending ``last_seen`` timestamp, breaking
        ties by lowercased display name and numeric IPv4 octet tuple.

        Args:
            x: Normalized LAN client dictionary from ``lan_map``.

        Returns:
            Sort tuple ``(status_rank, neg_last_seen, name_lower, ipv4_octets)``.
        """
        ip_s = str(x.get("ip") or "")
        ip_t = tuple(int(p) for p in ip_s.split(".")) if re.match(r"^\d{1,3}(\.\d{1,3}){3}$", ip_s) else (999, 999, 999, 999)
        if x.get("connected"):
            return (0, 0, str(x.get("name") or "").lower(), ip_t)
        return (1, -int(x.get("last_seen") or 0), str(x.get("name") or "").lower(), ip_t)

    lan_clients = sorted(lan_map.values(), key=_lan_sort_key)

    wd_state = domain_data.get("network_watchdog_state") or {}
    active_outages = [k for k, v in wd_state.items() if isinstance(v, dict) and v.get("alerted")]
    active_temp_allows = network_helpers.get_active_temp_allows(domain_data)

    return web.json_response({
        "ok": True,
        "timestamp": int(time.time()),
        "combined": combined,
        "history_24h": history_24h,
        "blocked_feed": blocked_feed,
        "temp_allows": active_temp_allows,
        "piholes": list(ph_results),
        "infra": infra_out,
        "router": router_info,
        "lan_clients": lan_clients,
        "switch_snmp": sw_snmp,
        "proxmox": pve_info,
        "tailscale": tailscale_out,
        "alerts": {
            "enabled": bool(net_cfg.get("alerts_enabled", True)),
            "target": env_config.NOTIFY_TARGET_LABEL or "Mobile Device",
            "active_outages": active_outages,
        },
    })


# --- Matter Hub Add-on Provisioning ---


async def handle_riddix_matter_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Provision, authenticate, configure, and pair the Matter Hub add-on via HA Supervisor.

    Supports ``cmd`` values: ``status``, ``install``, ``switch_to_stable``, ``set_auth``,
    ``setup_entities`` (creates ``google_home`` label and floor/fan template switches),
    ``logs``, ``configure_bridge`` (PUT/POST Matter bridge filter via Ingress session),
    and ``open_pairing`` (opens commissioning window with add-on restart fallback).
    Requires ``SUPERVISOR_TOKEN`` in the process environment.

    Args:
        hass: Active Home Assistant core instance.
        request: Incoming aiohttp GET request with ``cmd`` and optional ``password``
            query parameters.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``cmd``, ``matches``, ``target_slug``,
        ``steps``, ``addon_info``, ``api_probe``, and ``logs_tail`` (or error JSON if
        ``SUPERVISOR_TOKEN`` is absent).
    """
    cmd = str(request.query.get("cmd") or "status").strip().lower()
    sup_tok = os.environ.get("SUPERVISOR_TOKEN") or ""
    if not sup_tok:
        return web.json_response({"ok": False, "error": "SUPERVISOR_TOKEN not available"})
    sup_hdr = {"Authorization": f"Bearer {sup_tok}", "Content-Type": "application/json"}
    repo_url = "https://github.com/RiDDiX/home-assistant-addons"

    async def _sup_req(method: str, path: str, payload: dict[str, Any] | None = None, timeout_s: float = 60.0) -> tuple[int, Any]:
        """Issue an authenticated JSON request to the local HA Supervisor API.

        Args:
            method: HTTP method (e.g. ``"GET"``, ``"POST"``).
            path: Supervisor endpoint path starting with ``"/"``.
            payload: Optional JSON request body dictionary.
            timeout_s: Total request timeout in seconds.

        Returns:
            Tuple of ``(http_status_code, parsed_json_or_raw_text)``.
        """
        url = f"http://supervisor{path}"
        async with _pooled_session(hass) as sess:
            async with sess.request(method, url, headers=sup_hdr, json=payload, timeout=aiohttp.ClientTimeout(total=timeout_s)) as r:
                txt = await r.text()
                try:
                    return r.status, json.loads(txt)
                except Exception:
                    return r.status, txt

    steps_log: list[dict[str, Any]] = []

    if cmd == "install":
        # 1. Ensure RiDDiX repo is added
        st_r, d_r = await _sup_req("POST", "/store/repositories", {"repository": repo_url}, 45.0)
        steps_log.append({"step": "add_repo", "status": st_r, "resp": d_r})
        st_rl, d_rl = await _sup_req("POST", "/store/reload", None, 45.0)
        steps_log.append({"step": "reload_store", "status": st_rl})

    # Inspect store & installed addons to find RiDDiX Matter Hub slug
    st_store, store_data = await _sup_req("GET", "/store", None, 30.0)
    addons_list = ((store_data or {}).get("data") or {}).get("addons") or []
    repos_list = ((store_data or {}).get("data") or {}).get("repositories") or []
    riddix_repo_slugs = {
        r.get("slug") for r in repos_list
        if "riddix" in str(r.get("source") or r.get("url") or r.get("name") or "").lower()
    }
    matches = [
        {
            "slug": a.get("slug"),
            "name": a.get("name"),
            "version": a.get("version"),
            "installed": a.get("installed"),
            "repository": a.get("repository"),
            "description": a.get("description"),
        }
        for a in addons_list
        if (a.get("repository") in riddix_repo_slugs)
        or ("matter" in str(a.get("name") or "").lower() and "hub" in str(a.get("name") or "").lower())
    ]
    # Prefer exact stable slug `3fd9e6b0_hamh` (never alpha/beta/testing!)
    target_addon = next(
        (m for m in matches if str(m.get("slug") or "") == "3fd9e6b0_hamh"),
        None,
    ) or next(
        (
            m for m in matches
            if m["repository"] in riddix_repo_slugs
            and not any(tok in str(m["slug"]).lower() for tok in ("alpha", "beta", "testing"))
        ),
        None,
    )
    slug = target_addon["slug"] if target_addon else "3fd9e6b0_hamh"

    if cmd == "switch_to_stable":
        # Stop & uninstall accidental testing add-on if installed
        st_ts, d_ts = await _sup_req("POST", "/addons/3fd9e6b0_hamh-testing/stop", None, 45.0)
        steps_log.append({"step": "stop_testing", "status": st_ts})
        st_tu, d_tu = await _sup_req("POST", "/addons/3fd9e6b0_hamh-testing/uninstall", None, 60.0)
        steps_log.append({"step": "uninstall_testing", "status": st_tu, "resp": d_tu})
        # Install stable 3fd9e6b0_hamh
        st_in, d_in = await _sup_req("POST", f"/addons/{slug}/install", None, 300.0)
        steps_log.append({"step": "install_stable", "slug": slug, "status": st_in, "resp": d_in})
        # Disable auto_update, enable boot=auto & watchdog=true
        st_opt, d_opt = await _sup_req(
            "POST",
            f"/addons/{slug}/options",
            {"auto_update": False, "boot": "auto", "watchdog": True},
            30.0,
        )
        steps_log.append({"step": "set_options", "status": st_opt, "resp": d_opt})
        # Start stable add-on
        st_st, d_st = await _sup_req("POST", f"/addons/{slug}/start", None, 60.0)
        steps_log.append({"step": "start_stable", "status": st_st, "resp": d_st})
        await asyncio.sleep(6.0)

    if cmd == "set_auth":
        import secrets as _secrets
        st_inf0, d_inf0 = await _sup_req("GET", f"/addons/{slug}/info", None, 20.0)
        cur_opts = dict(((d_inf0 or {}).get("data") or {}).get("options") or {})
        schema_list = ((d_inf0 or {}).get("data") or {}).get("schema") or []
        schema_names = {str(s.get("name") or "") for s in schema_list if isinstance(s, dict)}
        auth_pass = (
            str(request.query.get("password") or "").strip()
            or str(cur_opts.get("local_api_password") or "").strip()
            or f"HAMH-{_secrets.token_urlsafe(14)}"
        )
        applied_keys: list[str] = []
        if "local_api_password" in schema_names:
            cur_opts["local_api_password"] = auth_pass
            applied_keys.append("local_api_password")
        if "allow_local_access" in schema_names:
            cur_opts["allow_local_access"] = False
            applied_keys.append("allow_local_access=False")
        if "mdns_network_interface" in schema_names:
            cur_opts["mdns_network_interface"] = "enp6s18"
            applied_keys.append("mdns_network_interface=enp6s18")
        st_op, d_op = await _sup_req(
            "POST",
            f"/addons/{slug}/options",
            {"auto_update": False, "boot": "auto", "watchdog": True, "options": cur_opts},
            30.0,
        )
        steps_log.append({"step": "set_auth_options", "applied_keys": applied_keys, "password_set": auth_pass, "status": st_op, "resp": d_op})
        st_rs, d_rs = await _sup_req("POST", f"/addons/{slug}/restart", None, 60.0)
        steps_log.append({"step": "restart_after_auth", "status": st_rs})
        await asyncio.sleep(15.0)

    if cmd == "setup_entities":
        from homeassistant.helpers import category_registry as cr, entity_registry as er, label_registry as lr
        lbl_reg = lr.async_get(hass)
        ent_reg = er.async_get(hass)
        cat_reg = cr.async_get(hass)

        # 1. Create `google_home` label
        gh_lbl = next(
            (l for l in lbl_reg.async_list_labels() if l.label_id == "google_home" or l.name.lower() == "google home"),
            None,
        )
        if gh_lbl is None:
            gh_lbl = lbl_reg.async_create(name="Google Home", icon="mdi:google-home", color="blue")
        gh_lbl_id = gh_lbl.label_id
        steps_log.append({"step": "google_home_label", "label_id": gh_lbl_id})

        # 2. Create label-driven `switch.ceiling_fans` Template Switch helper via native config flow (if missing)
        if hass.states.get("switch.ceiling_fans") is None:
            try:
                flow_res = await hass.config_entries.flow.async_init(
                    "template",
                    context={"source": "user"},
                )
                if flow_res.get("type") == "menu":
                    flow_res = await hass.config_entries.flow.async_configure(
                        flow_res["flow_id"],
                        {"next_step_id": "switch"},
                    )
                if flow_res.get("type") == "form":
                    flow_res = await hass.config_entries.flow.async_configure(
                        flow_res["flow_id"],
                        {
                            "name": "Ceiling Fans",
                            "value_template": (
                                "{{ expand(label_entities('ceiling_fans')) "
                                "| rejectattr('domain', 'eq', 'automation') "
                                "| selectattr('state', 'eq', 'on') "
                                "| list | count > 0 }}"
                            ),
                            "turn_on": [
                                {
                                    "action": "homeassistant.turn_on",
                                    "target": {"label_id": "ceiling_fans"},
                                }
                            ],
                            "turn_off": [
                                {
                                    "action": "homeassistant.turn_off",
                                    "target": {"label_id": "ceiling_fans"},
                                }
                            ],
                        },
                    )
                steps_log.append({"step": "create_ceiling_fans_switch", "flow_type": str(flow_res.get("type")), "title": flow_res.get("title"), "errors": flow_res.get("errors")})
                await asyncio.sleep(1.0)
            except Exception as cf_err:
                steps_log.append({"step": "create_ceiling_fans_switch_err", "error": str(cf_err)})

        # 2b. Create floor+label dynamic Template Switch helpers for Outside, Downstairs, and Upstairs Lights
        floor_light_switches = [
            ("switch.outside_lights", "Outside Lights", "outside", "mdi:outdoor-lamp"),
            ("switch.downstairs_lights", "Downstairs Lights", "downstairs", "mdi:home-floor-1"),
            ("switch.upstairs_lights", "Upstairs Lights", "upstairs", "mdi:home-floor-2"),
        ]
        for sw_eid, sw_name, sw_floor, sw_icon in floor_light_switches:
            if hass.states.get(sw_eid) is None:
                try:
                    val_tpl = (
                        f"{{% set fe = floor_areas('{sw_floor}') | map('area_entities') | sum(start=[]) %}}"
                        "{{ expand(label_entities('lights') | select('in', fe) "
                        "| reject('in', integration_entities('group')) | list) "
                        "| selectattr('state', 'eq', 'on') | list | count > 0 }}"
                    )
                    tgt_tpl = (
                        f"{{% set fe = floor_areas('{sw_floor}') | map('area_entities') | sum(start=[]) %}}"
                        "{{ label_entities('lights') | select('in', fe) "
                        "| reject('in', integration_entities('group')) | list }}"
                    )
                    flow_res = await hass.config_entries.flow.async_init(
                        "template",
                        context={"source": "user"},
                    )
                    if flow_res.get("type") == "menu":
                        flow_res = await hass.config_entries.flow.async_configure(
                            flow_res["flow_id"],
                            {"next_step_id": "switch"},
                        )
                    if flow_res.get("type") == "form":
                        flow_res = await hass.config_entries.flow.async_configure(
                            flow_res["flow_id"],
                            {
                                "name": sw_name,
                                "value_template": val_tpl,
                                "turn_on": [
                                    {
                                        "action": "homeassistant.turn_on",
                                        "target": {"entity_id": tgt_tpl},
                                    }
                                ],
                                "turn_off": [
                                    {
                                        "action": "homeassistant.turn_off",
                                        "target": {"entity_id": tgt_tpl},
                                    }
                                ],
                            },
                        )
                    steps_log.append({
                        "step": f"create_{sw_floor}_lights_switch",
                        "entity_id": sw_eid,
                        "flow_type": str(flow_res.get("type")),
                        "title": flow_res.get("title"),
                        "errors": flow_res.get("errors"),
                    })
                    await asyncio.sleep(0.5)
                except Exception as fl_err:
                    steps_log.append({"step": f"create_{sw_floor}_lights_switch_err", "error": str(fl_err)})

        # 3. Assign icons, helper category, and ONLY tag the minimal Google Home entities
        helper_cat = next(
            (c for c in cat_reg.async_list_categories(scope="helpers") if c.name.lower() in ("whole-home controls", "climate & fans")),
            None,
        )
        if helper_cat is None:
            helper_cat = cat_reg.async_create(name="Whole-Home Controls", scope="helpers", icon="mdi:home-automation")

        helper_switches = [
            ("switch.ceiling_fans", "mdi:ceiling-fan", {"ceiling_fans"}),
            ("switch.outside_lights", "mdi:outdoor-lamp", {"lights"}),
            ("switch.downstairs_lights", "mdi:home-floor-1", {"lights"}),
            ("switch.upstairs_lights", "mdi:home-floor-2", {"lights"}),
        ]
        for h_eid, h_icon, discard_lbls in helper_switches:
            h_ent = ent_reg.async_get(h_eid)
            if h_ent:
                new_cats = dict(h_ent.categories or {})
                new_cats["helpers"] = helper_cat.category_id
                h_lbls = set(h_ent.labels or set())
                for dl in discard_lbls:
                    h_lbls.discard(dl)
                h_lbls.add(gh_lbl_id)
                ent_reg.async_update_entity(
                    h_eid,
                    icon=h_icon,
                    labels=h_lbls,
                    categories=new_cats,
                )

        exposed_targets = [
            "switch.ceiling_fans",
            "switch.outside_lights",
            "switch.downstairs_lights",
            "switch.upstairs_lights",
            "script.all_lights_off",
            "script.all_tvs_off",
            "script.goodnight_house",
        ]
        tagged_ok: list[str] = []
        for eid in exposed_targets:
            ee = ent_reg.async_get(eid)
            if ee:
                nl = set(ee.labels or set())
                nl.add(gh_lbl_id)
                ent_reg.async_update_entity(eid, labels=nl)
                tagged_ok.append(eid)
        steps_log.append({
            "step": "tagged_google_home",
            "entities": tagged_ok,
            "switch_states": {
                eid: (hass.states.get(eid).state if hass.states.get(eid) else None)
                for eid in [
                    "switch.ceiling_fans",
                    "switch.outside_lights",
                    "switch.downstairs_lights",
                    "switch.upstairs_lights",
                ]
            },
        })

    addon_info: Any = None
    if cmd == "install" and slug:
        if not (target_addon and target_addon.get("installed")):
            st_in, d_in = await _sup_req("POST", f"/addons/{slug}/install", None, 300.0)
            steps_log.append({"step": "install_addon", "slug": slug, "status": st_in, "resp": d_in})
        # Explicitly disable auto_update and enable boot=auto & watchdog=true
        st_opt, d_opt = await _sup_req(
            "POST",
            f"/addons/{slug}/options",
            {"auto_update": False, "boot": "auto", "watchdog": True},
            30.0,
        )
        steps_log.append({"step": "set_options", "status": st_opt, "resp": d_opt})
        # Start add-on
        st_st, d_st = await _sup_req("POST", f"/addons/{slug}/start", None, 60.0)
        steps_log.append({"step": "start_addon", "status": st_st, "resp": d_st})
        await asyncio.sleep(5.0)

    if slug:
        st_inf, d_inf = await _sup_req("GET", f"/addons/{slug}/info", None, 20.0)
        if isinstance(d_inf, dict):
            dd = d_inf.get("data") or {}
            addon_info = {
                "slug": dd.get("slug"),
                "name": dd.get("name"),
                "version": dd.get("version"),
                "state": dd.get("state"),
                "auto_update": dd.get("auto_update"),
                "boot": dd.get("boot"),
                "watchdog": dd.get("watchdog"),
                "ingress": dd.get("ingress"),
                "ingress_url": dd.get("ingress_url"),
                "ingress_port": dd.get("ingress_port"),
                "ip_address": dd.get("ip_address"),
                "network": dd.get("network"),
                "options": dd.get("options"),
                "schema": dd.get("schema"),
            }

    # Optionally fetch logs or probe local Matter Hub API
    logs_tail = ""
    api_probe: dict[str, Any] = {}
    if slug and cmd in ("status", "install", "switch_to_stable", "set_auth", "setup_entities", "logs", "configure_bridge", "open_pairing"):
        st_lg, d_lg = await _sup_req("GET", f"/addons/{slug}/logs", None, 15.0)
        if isinstance(d_lg, str):
            logs_tail = "\n".join(d_lg.splitlines()[-35:])

        # Connect cleanly via official Supervisor Ingress session (since allow_local_access is False!)
        ing_url = str((addon_info or {}).get("ingress_url") or "")
        ing_cookie: dict[str, str] = {}
        ing_base = ""
        if ing_url:
            owner_uid = None
            try:
                for u_obj in await hass.auth.async_get_users():
                    if _is_active_owner(u_obj):
                        owner_uid = u_obj.id
                        break
            except Exception:
                pass
            sess_body = {"user_id": owner_uid} if owner_uid else {}
            st_is, d_is = await _sup_req("POST", "/ingress/session", sess_body, 15.0)
            sess_tok = ((d_is or {}).get("data") or {}).get("session") if isinstance(d_is, dict) else None
            api_probe["ingress_session_status"] = st_is
            if not sess_tok:
                api_probe["ingress_session_resp"] = d_is
            else:
                ing_cookie = {"ingress_session": str(sess_tok)}
                ing_base = f"http://127.0.0.1:8123{ing_url.rstrip('/')}"
                try:
                    async with _pooled_session(hass) as sess:
                        async with sess.get(f"{ing_base}/api/matter/bridges", cookies=ing_cookie, timeout=aiohttp.ClientTimeout(total=8.0)) as r:
                            txt = await r.text()
                            api_probe.update({"base_url": ing_base, "status": r.status, "bridges_raw": txt[:2000]})
                        for probe_ep in ("/api/auth/status", "/api/settings"):
                            try:
                                async with sess.get(f"{ing_base}{probe_ep}", cookies=ing_cookie, timeout=aiohttp.ClientTimeout(total=4.0)) as ra:
                                    if ra.status == 200:
                                        api_probe[probe_ep] = (await ra.text())[:500]
                            except Exception:
                                pass
                except Exception as perr:
                    api_probe["ingress_err"] = str(perr)

    if cmd == "open_pairing" and api_probe.get("base_url") and api_probe.get("status") == 200:
        # Try known Matter Hub commissioning/restart API endpoints in order, falling back to Supervisor add-on restart
        base_u = api_probe["base_url"]
        try:
            existing_b = json.loads(api_probe.get("bridges_raw") or "[]")
        except Exception:
            existing_b = []
        if isinstance(existing_b, list) and existing_b:
            bid = existing_b[0].get("id")
            async with _pooled_session(hass) as sess:
                tried = []
                opened = False
                for ep_m, ep_p in (
                    ("POST", f"/api/matter/bridges/{bid}/actions/open-commissioning-window"),
                    ("POST", f"/api/matter/bridges/{bid}/commissioning"),
                    ("GET", f"/api/matter/bridges/{bid}/actions/restart"),
                    ("POST", f"/api/matter/bridges/{bid}/actions/restart"),
                ):
                    try:
                        async with sess.request(ep_m, f"{base_u}{ep_p}", cookies=ing_cookie, timeout=aiohttp.ClientTimeout(total=15.0)) as rp:
                            rtxt = await rp.text()
                            tried.append({"method": ep_m, "path": ep_p, "status": rp.status, "resp": rtxt[:300]})
                            if rp.status < 300:
                                opened = True
                                break
                    except Exception as e_op:
                        tried.append({"method": ep_m, "path": ep_p, "err": str(e_op)})
                api_probe["open_pairing_attempts"] = tried
                if not opened:
                    # Fallback: restart add-on cleanly to open fresh commissioning window
                    await _sup_req("POST", f"/addons/{slug}/restart", None, 60.0)
                    await asyncio.sleep(15.0)
                    api_probe["restarted_addon_fallback"] = True
                else:
                    await asyncio.sleep(2.0)
                async with sess.get(f"{base_u}/api/matter/bridges", cookies=ing_cookie, timeout=aiohttp.ClientTimeout(total=10.0)) as r2:
                    api_probe["bridges_after"] = await r2.text()

    if cmd == "configure_bridge" and api_probe.get("base_url") and api_probe.get("status") == 200:
        # Upsert the primary Matter bridge filtered strictly to entities carrying the `google_home` label
        base_u = api_probe["base_url"]
        try:
            existing_b = json.loads(api_probe.get("bridges_raw") or "[]")
        except Exception:
            existing_b = []
        bridge_cfg = {
            "name": "Home Assistant",
            "port": 5540,
            "filter": {
                "include": [{"type": "label", "value": "google_home"}],
                "exclude": [],
            },
        }
        async with _pooled_session(hass) as sess:
            if isinstance(existing_b, list) and existing_b:
                b0 = existing_b[0]
                bid = b0.get("id")
                upd_payload = {
                    "id": bid,
                    "name": b0.get("name") or "Home Assistant",
                    "port": b0.get("port") or 5540,
                    "filter": bridge_cfg["filter"],
                }
                async with sess.put(f"{base_u}/api/matter/bridges/{bid}", cookies=ing_cookie, json=upd_payload, timeout=aiohttp.ClientTimeout(total=15.0)) as r:
                    api_probe["configure_status"] = r.status
                    api_probe["configure_resp"] = await r.text()
            else:
                async with sess.post(f"{base_u}/api/matter/bridges", cookies=ing_cookie, json=bridge_cfg, timeout=aiohttp.ClientTimeout(total=15.0)) as r:
                    api_probe["configure_status"] = r.status
                    api_probe["configure_resp"] = await r.text()
            await asyncio.sleep(3.0)
            async with sess.get(f"{base_u}/api/matter/bridges", cookies=ing_cookie, timeout=aiohttp.ClientTimeout(total=10.0)) as r2:
                api_probe["bridges_after"] = await r2.text()

    return web.json_response({
        "ok": True,
        "cmd": cmd,
        "matches": matches,
        "target_slug": slug,
        "steps": steps_log,
        "addon_info": addon_info,
        "api_probe": api_probe,
        "logs_tail": logs_tail,
    })
