"""Vehicles Hub domain orchestrator for Home Hub.

Aggregates live Tesla Fleet coordinator telemetry, persisted sleep-safe vehicle
snapshots, Wall Connector and Powerwall HA entities, Nominatim geocoding, OSRM
driving routes, automated TPMS / nightly unplugged alert checks, and Home
Assistant Zone/Person collection inspection and management.

Connectors: ``connections.osrm`` and the HA ``tesla_fleet`` runtime data.
HTTP handlers: ``handle_vehicle_hub``, ``handle_check_tesla_tpms``,
``handle_check_tesla_unplugged``, ``handle_manage_zones``, and
``handle_manage_persons``.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import math
import os
import re
import time
from typing import Any
from zoneinfo import ZoneInfo

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import env_config, profile_config
from .connections.osrm import (
    fetch_driving_route,
    geocode_search_nominatim,
    reverse_geocode_nominatim,
)
from .dashboards import _ensure_vehicle_dashboard
from .shared import (
    DOMAIN,
    _LOGGER,
    _bar_to_psi,
    _c_to_f,
    _haversine_miles,
    _heading_to_cardinal,
    _normalize_notify_services,
    hub_storage_path,
    load_storage_json_sync,
    save_storage_json_sync,
)

# --- Vehicle Metadata & Snapshot Helpers ---

VEHICLE_META: dict[str, dict[str, Any]] = profile_config.get_vehicles_meta()


def _active_vehicle_meta() -> dict[str, dict[str, Any]]:
    """Return the active configured vehicle metadata mapping.

    Provides an indirection over module-level ``VEHICLE_META`` so runtime
    reloads and unit-test monkeypatching take effect consistently across alert
    checks.

    Returns:
        Dict keyed by vehicle slug mapping to profile metadata dicts (``name``,
        ``vin``, ``prefix``, ``device_id``, ``owner``, etc.).
    """
    return VEHICLE_META


def _load_snapshot_json(snap_path: str) -> Any:
    """Synchronously load cached vehicle snapshots, geocode cache, and routes.

    Intended for execution inside Home Assistant's executor thread pool via
    ``hass.async_add_executor_job``.

    Args:
        snap_path: Absolute path to ``tesla_vehicle_snapshots.json`` in
            domain-prefixed HA storage.

    Returns:
        Parsed JSON object (typically a dict) or ``None`` if the file is
        missing or unreadable.
    """
    return load_storage_json_sync(snap_path, lambda: None)


# --- Automated TPMS & Nightly Unplugged Checks ---


async def _run_tesla_tpms_check(
    hass: HomeAssistant,
    threshold_psi: float = 42.0,
    notify_service: str | list[str] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Check configured vehicles' TPMS readings and alert on low tire pressure.

    Queries the local ``vehicle_hub`` status endpoint first so readings include
    live Tesla Fleet coordinator telemetry plus sleep-safe fallbacks; if that
    HTTP lookup fails, falls back directly to persisted
    ``tesla_vehicle_snapshots.json``. Sends one independent push notification
    per vehicle that has any valid tire reading (>5 PSI) below ``threshold_psi``.

    Args:
        hass: Active Home Assistant instance.
        threshold_psi: Minimum acceptable tire pressure in PSI (default ``42.0``).
        notify_service: Optional target ``notify.*`` service name(s); resolved
            via ``_normalize_notify_services`` when omitted.
        dry_run: When True, evaluates pressure thresholds and builds alert
            payloads without invoking HA ``notify`` services.

    Returns:
        Dict with keys ``ok`` (bool), ``threshold_psi``, ``dry_run``,
        ``checked`` (per-vehicle readings and low-tire list), ``alerts`` (list
        of alert payload dicts with delivery tracking), and ``errors``.

    Side Effects:
        When ``dry_run`` is False and low tires are detected, invokes
        ``notify.<service>`` for each configured notification target.
    """
    notify_services = _normalize_notify_services(notify_service, hass=hass)
    alerts_sent: list[dict[str, Any]] = []
    checked: dict[str, Any] = {}
    errors: list[str] = []

    # Prefer live aggregated vehicle_hub status so awake coordinator data and snapshot merges are already applied.
    vehs: dict[str, Any] = {}
    try:
        session = async_get_clientsession(hass)
        async with session.get(
            "http://127.0.0.1:8123/api/home_hub/status?action=vehicle_hub&cmd=status",
            timeout=aiohttp.ClientTimeout(total=15.0),
        ) as resp:
            if resp.status == 200:
                payload = await resp.json()
                if isinstance(payload, dict) and isinstance(payload.get("vehicles"), dict):
                    vehs = payload["vehicles"]
    except Exception as err:
        errors.append(f"vehicle_hub_fetch_error: {err}")

    meta_map = _active_vehicle_meta()
    # Fall back to persisted sleep-safe snapshots if the local vehicle_hub HTTP status lookup failed
    if not vehs:
        snap_path = hub_storage_path(hass, "tesla_vehicle_snapshots.json")
        try:
            snaps = await hass.async_add_executor_job(_load_snapshot_json, snap_path)
            if isinstance(snaps, dict):
                src_snaps = snaps.get("vehicles") if isinstance(snaps.get("vehicles"), dict) else snaps
                for vk, sv in src_snaps.items():
                    if isinstance(sv, dict):
                        vname = (meta_map.get(vk) or {}).get("name") or str(vk).replace("_", " ").title()
                        vehs[vk] = {
                            "name": vname,
                            "tpms": {
                                "fl": sv.get("tpms_fl"),
                                "fr": sv.get("tpms_fr"),
                                "rl": sv.get("tpms_rl"),
                                "rr": sv.get("tpms_rr"),
                            },
                        }
        except Exception as err:
            errors.append(f"snapshot_fallback_error: {err}")

    tire_labels = (("fl", "FL"), ("fr", "FR"), ("rl", "RL"), ("rr", "RR"))
    thr_txt = f"{threshold_psi:g}"

    # Evaluate each vehicle independently so each car with low pressure gets its own notification tag.
    veh_keys = list(meta_map.keys()) or list(vehs.keys())
    for vk in veh_keys:
        v = vehs.get(vk)
        if not isinstance(v, dict):
            continue
        v_name = str(v.get("name") or (meta_map.get(vk) or {}).get("name") or str(vk).replace("_", " ").title())
        tpms = v.get("tpms") if isinstance(v.get("tpms"), dict) else {}
        readings: dict[str, float] = {}
        low_tires: list[str] = []
        all_parts: list[str] = []
        for tk, tlbl in tire_labels:
            raw_val = tpms.get(tk)
            try:
                val = round(float(raw_val), 1)
            except (TypeError, ValueError):
                val = None
            # Ignore <=5 PSI sentinel/uninitialized readings so sleepy TPMS sensors do not trigger false alerts
            if val is not None and val > 5.0:
                readings[tk] = val
                all_parts.append(f"{tlbl} {val:.1f}")
                if val < threshold_psi:
                    low_tires.append(f"{tlbl} {val:.1f}")
        checked[vk] = {"name": v_name, "readings_psi": readings, "low_tires": low_tires}

        if low_tires:
            title = f"🛞 {v_name} — Low Tire Pressure"
            if len(low_tires) == len(readings):
                msg = f"All tires below {thr_txt} PSI: {' · '.join(all_parts)} PSI"
            else:
                msg = f"Low (< {thr_txt} PSI): {', '.join(low_tires)} · All: {' · '.join(all_parts)} PSI"
            alert_payload = {
                "vehicle": vk,
                "title": title,
                "message": msg,
                "notify_services": notify_services,
                "sent_to": [],
                "sent": False,
            }
            if not dry_run:
                for nsvc in notify_services:
                    try:
                        await hass.services.async_call(
                            "notify",
                            nsvc,
                            {
                                "title": title,
                                "message": msg,
                                "data": {
                                    "url": "/dashboard-vehicles",
                                    "clickAction": "/dashboard-vehicles",
                                    "group": "tesla-tpms",
                                    "tag": f"tesla-tpms-{vk}",
                                    "push": {"sound": "default"},
                                },
                            },
                            blocking=True,
                        )
                        alert_payload["sent_to"].append(nsvc)
                        alert_payload["sent"] = True
                    except Exception as err:
                        errors.append(f"notify_{vk}_{nsvc}_error: {err}")
            alerts_sent.append(alert_payload)

    return {
        "ok": len(errors) == 0,
        "threshold_psi": threshold_psi,
        "dry_run": dry_run,
        "checked": checked,
        "alerts": alerts_sent,
        "errors": errors,
    }


async def _run_tesla_unplugged_check(
    hass: HomeAssistant,
    threshold_pct: float = 65.0,
    notify_service: str | list[str] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Check nightly charging readiness and alert if no car is plugged in when one needs charge.

    Inspects both the shared garage Wall Connector telemetry (flags, power draw,
    status string, and HA binary sensor) and each vehicle's charging state.
    Fires a single notification ONLY when no vehicle is plugged in AND at least
    one at-home vehicle is at or below ``threshold_pct`` battery SoC, sorting
    multiple candidates by lowest SoC first.

    Args:
        hass: Active Home Assistant instance.
        threshold_pct: Battery percentage threshold at or below which an
            at-home vehicle should be plugged in (default ``65.0``).
        notify_service: Optional target ``notify.*`` service name(s); resolved
            via ``_normalize_notify_services`` when omitted.
        dry_run: When True, evaluates state and returns the planned alert dict
            without sending push notifications.

    Returns:
        Dict with keys ``ok``, ``threshold_pct``, ``dry_run``,
        ``wall_connector_connected``, ``any_plugged_in``, ``plugged_cars``,
        ``checked``, ``needing_charge``, ``alert`` (dict or None), and
        ``errors``.

    Side Effects:
        When ``dry_run`` is False and an alert condition is met, invokes
        ``notify.<service>`` for each configured notification target.
    """
    notify_services = _normalize_notify_services(notify_service, hass=hass)
    errors: list[str] = []
    payload: dict[str, Any] = {}
    try:
        session = async_get_clientsession(hass)
        async with session.get(
            "http://127.0.0.1:8123/api/home_hub/status?action=vehicle_hub&cmd=status",
            timeout=aiohttp.ClientTimeout(total=15.0),
        ) as resp:
            if resp.status == 200:
                payload = await resp.json()
    except Exception as err:
        errors.append(f"vehicle_hub_fetch_error: {err}")

    vehs = payload.get("vehicles") if isinstance(payload.get("vehicles"), dict) else {}
    wc = payload.get("wall_connector") if isinstance(payload.get("wall_connector"), dict) else {}

    # Determine if ANY car is currently plugged into the single garage Wall Connector
    wc_connected = bool(wc.get("vehicle_connected")) or bool(wc.get("contactor_closed"))
    try:
        if float(wc.get("power_kw") or 0) > 0.2:
            wc_connected = True
    except (TypeError, ValueError):
        pass
    wc_st = str(wc.get("status") or "").strip().lower()
    if wc_st and wc_st not in ("not_connected", "disconnected", "unknown", "unavailable", "ready"):
        wc_connected = True
    wc_bin = hass.states.get("binary_sensor.tesla_wall_connector_vehicle_connected")
    if wc_bin and str(wc_bin.state).lower() == "on":
        wc_connected = True

    plugged_cars: list[str] = []
    if wc_connected and wc.get("connected_vehicle_name"):
        plugged_cars.append(str(wc["connected_vehicle_name"]))

    needing_charge: list[dict[str, Any]] = []
    checked: dict[str, Any] = {}

    # Inspect each configured vehicle for plugged-in status and low at-home battery level.
    meta_map = _active_vehicle_meta()
    veh_keys = list(meta_map.keys()) or list(vehs.keys())
    for vk in veh_keys:
        v = vehs.get(vk)
        if not isinstance(v, dict):
            continue
        v_name = str(v.get("name") or (meta_map.get(vk) or {}).get("name") or str(vk).replace("_", " ").title())
        cs = str(v.get("charging_state") or "").strip().lower()
        kw = 0.0
        try:
            kw = float(v.get("charger_power_kw") or 0)
        except (TypeError, ValueError):
            kw = 0.0
        car_plugged = bool(v.get("plugged_in")) or (cs in ("charging", "complete", "stopped", "starting", "nopower")) or (kw > 0.2)
        if car_plugged and v_name not in plugged_cars:
            plugged_cars.append(v_name)

        at_home = bool(v.get("at_home"))
        bat = None
        try:
            if v.get("battery_level") is not None:
                bat = round(float(v.get("battery_level")), 0)
        except (TypeError, ValueError):
            bat = None
        rng = None
        try:
            if v.get("range_miles") is not None:
                rng = round(float(v.get("range_miles")), 0)
        except (TypeError, ValueError):
            rng = None

        checked[vk] = {
            "name": v_name,
            "battery_level": bat,
            "range_miles": rng,
            "at_home": at_home,
            "charging_state": v.get("charging_state"),
            "plugged_in": car_plugged,
        }
        if at_home and bat is not None and bat <= threshold_pct:
            needing_charge.append({"id": vk, "name": v_name, "battery_level": int(bat), "range_miles": int(rng) if rng is not None else None})

    any_plugged_in = wc_connected or len(plugged_cars) > 0
    alert_obj: dict[str, Any] | None = None

    # Only remind to plug in when the single shared Wall Connector is idle and at least one home car is low.
    if not any_plugged_in and needing_charge:
        needing_charge.sort(key=lambda x: x["battery_level"])
        parts: list[str] = []
        for c in needing_charge:
            rm = c.get("range_miles")
            rng_txt = f", {rm} mi" if rm is not None else ""
            parts.append(f"{c['name']} ({c['battery_level']}%{rng_txt})")
        if len(needing_charge) == 1:
            title = f"🔌 Plug In {needing_charge[0]['name']}"
            msg = f"{parts[0]} is at or below {int(threshold_pct)}% and neither Tesla is plugged in."
        else:
            title = "🔌 Neither Tesla Plugged In"
            msg = f"Wall Connector is free — plug in {needing_charge[0]['name']} first. At home <= {int(threshold_pct)}%: {' · '.join(parts)}."
        alert_obj = {"title": title, "message": msg, "notify_services": notify_services, "sent_to": [], "sent": False}
        if not dry_run:
            for nsvc in notify_services:
                try:
                    await hass.services.async_call(
                        "notify",
                        nsvc,
                        {
                            "title": title,
                            "message": msg,
                            "data": {
                                "url": "/dashboard-vehicles",
                                "clickAction": "/dashboard-vehicles",
                                "group": "tesla-charging",
                                "tag": "tesla-unplugged-nightly",
                                "push": {"sound": "default"},
                            },
                        },
                        blocking=True,
                    )
                    alert_obj["sent_to"].append(nsvc)
                    alert_obj["sent"] = True
                except Exception as err:
                    errors.append(f"notify_{nsvc}_error: {err}")

    return {
        "ok": len(errors) == 0,
        "threshold_pct": threshold_pct,
        "dry_run": dry_run,
        "wall_connector_connected": wc_connected,
        "any_plugged_in": any_plugged_in,
        "plugged_cars": plugged_cars,
        "checked": checked,
        "needing_charge": needing_charge,
        "alert": alert_obj,
        "errors": errors,
    }


# --- Vehicle Hub & Telemetry HTTP Handlers ---


async def handle_check_tesla_tpms(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP handler for on-demand or automated TPMS low-pressure checks.

    Parses ``threshold_psi`` (default ``42``), ``notify_service``, and
    ``dry_run`` (defaults to dry-run unless ``dry_run=0``) from query
    parameters, delegates to ``_run_tesla_tpms_check``, and appends discovered
    ``mobile_app_*`` notify services for UI/automation diagnostics.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request``.

    Returns:
        JSON ``aiohttp.web.Response`` containing the TPMS check result plus
        ``available_mobile_notify``.
    """
    try:
        thr = float(request.query.get("threshold_psi", "42"))
    except ValueError:
        thr = 42.0
    nsvc = _normalize_notify_services(request.query.get("notify_service"))
    dry = request.query.get("dry_run", "1").strip() != "0"
    res = await _run_tesla_tpms_check(hass, threshold_psi=thr, notify_service=nsvc, dry_run=dry)
    res["available_mobile_notify"] = sorted(
        s for s in (hass.services.async_services().get("notify") or {}).keys()
        if s.startswith("mobile_app_")
    )
    return web.json_response(res)


async def handle_check_tesla_unplugged(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP handler for nightly unplugged-vehicle checks.

    Parses ``threshold_pct`` (default ``65``), ``notify_service``, and
    ``dry_run`` (defaults to dry-run unless ``dry_run=0``) from query
    parameters, delegates to ``_run_tesla_unplugged_check``, and appends
    available ``mobile_app_*`` notify services.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request``.

    Returns:
        JSON ``aiohttp.web.Response`` containing the unplugged-check result
        plus ``available_mobile_notify``.
    """
    try:
        thr = float(request.query.get("threshold_pct", "65"))
    except ValueError:
        thr = 65.0
    nsvc = _normalize_notify_services(request.query.get("notify_service"))
    dry = request.query.get("dry_run", "1").strip() != "0"
    res = await _run_tesla_unplugged_check(hass, threshold_pct=thr, notify_service=nsvc, dry_run=dry)
    res["available_mobile_notify"] = sorted(
        s for s in (hass.services.async_services().get("notify") or {}).keys()
        if s.startswith("mobile_app_")
    )
    return web.json_response(res)


async def handle_vehicle_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle ``action=vehicle_hub`` commands and return sleep-safe vehicle telemetry.

    Supports ``cmd`` values ``status`` (default), ``ping`` (wake and refresh
    vehicles), ``set_destination`` (geocode/plot preview route and optionally
    push GPS destination to car), ``clear_destination``, and ``control`` (wake
    and execute lock/climate/defrost/sentry/charge/lights/horn commands).
    Always returns the latest merged vehicle, Wall Connector, Powerwall, and
    zone state, falling back to persisted snapshots for sleeping vehicles so
    polling ``status`` never wakes a car.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request`` carrying ``cmd``, ``vehicle``,
            and command-specific query params (``q``, ``lat``, ``lon``,
            ``name``, ``send_to_car``, ``op``, ``value``).

    Returns:
        JSON ``aiohttp.web.Response`` with keys ``ok``, ``action_result``,
        ``server_time``, ``home_zone``, ``zones``, ``vehicles``,
        ``wall_connector``, and ``powerwall`` (or a 400/404 error response for
        invalid destination/control inputs).

    Side Effects:
        Ensures the Vehicles dashboard is registered, may wake vehicles and
        invoke HA entity/Tesla Fleet services on mutation commands, and writes
        updated snapshots/geocode/route caches to
        ``tesla_vehicle_snapshots.json`` when dirty or after mutations.
    """
    await _ensure_vehicle_dashboard(hass)
    cmd = request.query.get("cmd", "status").strip().lower()
    target_veh = request.query.get("vehicle", "both").strip().lower()
    snap_path = hub_storage_path(hass, "tesla_vehicle_snapshots.json")

    def _load_snapshots() -> dict[str, Any]:
        """Synchronously load the vehicle snapshot/geocode/route cache file.

        Returns:
            Persisted dict if valid, otherwise a freshly initialized cache
            structure with ``vehicles``, ``geocode_cache``, ``preview_routes``,
            and ``route_cache``.
        """
        data = load_storage_json_sync(snap_path, lambda: None)
        if isinstance(data, dict):
            return data
        return {"vehicles": {}, "geocode_cache": {}, "preview_routes": {}, "route_cache": {}}

    def _save_snapshots(data: dict[str, Any]) -> None:
        """Synchronously persist updated snapshots and caches atomically to disk.

        Args:
            data: Snapshot store dict containing ``vehicles``,
                ``geocode_cache``, ``preview_routes``, and ``route_cache``.

        Returns:
            None.
        """
        save_storage_json_sync(snap_path, data)

    store = await hass.async_add_executor_job(_load_snapshots)
    veh_snaps = store.setdefault("vehicles", {})
    geo_cache = store.setdefault("geocode_cache", {})
    preview_routes = store.setdefault("preview_routes", {})
    route_cache = store.setdefault("route_cache", {})

    # Map VIN -> live tesla_fleet vehicle object (gives direct access to wake_up, nav GPS push, and raw coordinator data)
    fleet_objs: dict[str, Any] = {}
    for ce in hass.config_entries.async_entries("tesla_fleet"):
        rd = getattr(ce, "runtime_data", None)
        v_list = getattr(rd, "vehicles", None) if rd else None
        if isinstance(v_list, list):
            for v_obj in v_list:
                vin_str = str(getattr(v_obj, "vin", "") or "")
                if vin_str:
                    fleet_objs[vin_str] = v_obj

    async def _wake_and_refresh_vehicle(v_key: str, max_wait_sec: int = 24) -> dict[str, Any]:
        """Wake a sleeping Tesla via Tesla Fleet API, poll until online, and refresh its coordinator.

        Checks the vehicle's current state first so already-online cars skip
        ``wake_up()``. Polls every 2 seconds up to ``max_wait_sec`` before
        refreshing the HA coordinator and recording ``last_ping_at`` /
        ``last_ping_online`` in the vehicle snapshot.

        Args:
            v_key: Vehicle slug in ``VEHICLE_META``.
            max_wait_sec: Maximum seconds to wait for the vehicle to come online.

        Returns:
            Dict with ``ok``, ``vehicle``, ``woke``, ``online``, and
            ``pinged_at`` on success, or ``ok=False`` and ``error`` on failure.
        """
        meta = VEHICLE_META.get(v_key)
        if not meta:
            return {"ok": False, "error": f"Unknown vehicle {v_key}"}
        v_obj = fleet_objs.get(meta["vin"])
        if not v_obj:
            return {"ok": False, "error": f"Tesla Fleet vehicle {meta['vin']} not found"}
        api = getattr(v_obj, "api", None)
        coord = getattr(v_obj, "coordinator", None)
        woke = False
        online_now = False
        try:
            if api:
                v_chk = await api.vehicle()
                st_now = str(((v_chk or {}).get("response") or {}).get("state") or "").lower()
                if st_now == "online":
                    online_now = True
                else:
                    # Vehicle is asleep/offline: trigger wake_up and poll every 2s until online or budget expires.
                    await api.wake_up()
                    woke = True
                    loops = max(1, int(max_wait_sec // 2))
                    for _ in range(loops):
                        await asyncio.sleep(2.0)
                        v_chk2 = await api.vehicle()
                        st_now2 = str(((v_chk2 or {}).get("response") or {}).get("state") or "").lower()
                        if st_now2 == "online":
                            online_now = True
                            break
            if coord:
                await coord.async_refresh()
            v_snap = veh_snaps.setdefault(v_key, {})
            v_snap["last_ping_at"] = int(time.time())
            v_snap["last_ping_online"] = online_now
            return {"ok": True, "vehicle": v_key, "woke": woke, "online": online_now, "pinged_at": v_snap["last_ping_at"]}
        except Exception as err:
            return {"ok": False, "vehicle": v_key, "error": str(err)}

    action_result: dict[str, Any] | None = None

    first_veh_key = next(iter(VEHICLE_META.keys()), "")

    # Dispatch optional state-changing or wake commands before assembling the latest status snapshot.
    if cmd == "ping":
        targets = list(VEHICLE_META.keys()) if target_veh in ("both", "all", "") else [target_veh]
        ping_res = await asyncio.gather(*(_wake_and_refresh_vehicle(tk) for tk in targets if tk in VEHICLE_META))
        action_result = {"cmd": "ping", "results": list(ping_res)}

    elif cmd == "clear_destination":
        if target_veh in ("both", "all", ""):
            preview_routes.clear()
        else:
            preview_routes.pop(target_veh, None)
        await hass.async_add_executor_job(_save_snapshots, store)
        action_result = {"cmd": "clear_destination", "vehicle": target_veh, "ok": True}

    elif cmd == "set_destination":
        v_key = target_veh if target_veh in VEHICLE_META else first_veh_key
        if not v_key:
            return web.json_response({"ok": False, "error": "No vehicles configured in home_hub_profile.json"}, status=400)
        q_str = request.query.get("q", "").strip()
        lat_arg = request.query.get("lat", "").strip()
        lon_arg = request.query.get("lon", "").strip()
        name_arg = request.query.get("name", "").strip()
        send_to_car = request.query.get("send_to_car", "0").strip() == "1"

        hz = hass.states.get("zone.home")
        home_lat = float(hz.attributes.get("latitude", env_config.HOME_LAT)) if hz else env_config.HOME_LAT
        home_lon = float(hz.attributes.get("longitude", env_config.HOME_LON)) if hz else env_config.HOME_LON

        d_lat: float | None = None
        d_lon: float | None = None
        d_name = name_arg or q_str
        d_addr = ""

        # Accept explicit lat/lon coordinates first; otherwise resolve "home" shortcut or geocode via Nominatim.
        if lat_arg and lon_arg:
            try:
                d_lat = float(lat_arg)
                d_lon = float(lon_arg)
            except ValueError:
                pass

        if d_lat is None or d_lon is None:
            if q_str.lower() in ("home", "my home", "house", "garage"):
                d_lat = home_lat
                d_lon = home_lon
                d_name = "Home"
                d_addr = env_config.HOME_ADDRESS_LABEL or "Home"
            elif q_str:
                # Geocode query with Nominatim (biased toward current/home coordinates first, then global fallback)
                cur_v_snap = veh_snaps.get(v_key) or {}
                ref_lat = float(cur_v_snap.get("drive_state_latitude") or home_lat)
                ref_lon = float(cur_v_snap.get("drive_state_longitude") or home_lon)
                try:
                    geo_hit = await geocode_search_nominatim(
                        hass, q_str, ref_lat=ref_lat, ref_lon=ref_lon, timeout=6.0
                    )
                    if geo_hit:
                        d_lat = geo_hit["latitude"]
                        d_lon = geo_hit["longitude"]
                        d_name = geo_hit["name"]
                        d_addr = geo_hit["address"]
                except Exception as geo_err:
                    return web.json_response({"ok": False, "error": f"Geocoding error: {geo_err}"}, status=400)

        if d_lat is None or d_lon is None:
            return web.json_response({"ok": False, "error": f"Could not find location for '{q_str}'"}, status=404)

        # When send_to_car=1, wake the vehicle and push GPS coordinates via Fleet API (or HA service fallback).
        sent_car_ok = False
        sent_car_err = None
        if send_to_car:
            await _wake_and_refresh_vehicle(v_key, max_wait_sec=22)
            v_obj = fleet_objs.get(VEHICLE_META[v_key]["vin"])
            api = getattr(v_obj, "api", None) if v_obj else None
            coord = getattr(v_obj, "coordinator", None) if v_obj else None
            try:
                if api and hasattr(api, "navigation_gps_request"):
                    await api.navigation_gps_request(lat=d_lat, lon=d_lon, order=1)
                    sent_car_ok = True
                else:
                    await hass.services.async_call(
                        "tesla_fleet",
                        "navigate_to_coordinates",
                        {
                            "device_id": VEHICLE_META[v_key]["device_id"],
                            "latitude": d_lat,
                            "longitude": d_lon,
                        },
                        blocking=True,
                    )
                    sent_car_ok = True
                if coord:
                    await asyncio.sleep(1.5)
                    await coord.async_refresh()
            except Exception as nav_err:
                sent_car_err = str(nav_err)

        preview_routes[v_key] = {
            "name": d_name or "Destination",
            "address": d_addr or d_name or f"{d_lat:.5f}, {d_lon:.5f}",
            "latitude": d_lat,
            "longitude": d_lon,
            "sent_to_car": sent_car_ok,
            "created_at": int(time.time()),
        }
        await hass.async_add_executor_job(_save_snapshots, store)
        action_result = {
            "cmd": "set_destination",
            "ok": True,
            "vehicle": v_key,
            "destination": preview_routes[v_key],
            "sent_to_car": sent_car_ok,
            "send_error": sent_car_err,
        }

    elif cmd == "control":
        v_key = target_veh if target_veh in VEHICLE_META else first_veh_key
        if not v_key:
            return web.json_response({"ok": False, "error": "No vehicles configured in home_hub_profile.json"}, status=400)
        op = request.query.get("op", "").strip().lower()
        val_str = request.query.get("value", "").strip()
        meta = VEHICLE_META[v_key]
        pfx = meta["prefix"]

        # Wake target car first so HA entity / Fleet API control calls succeed reliably.
        await _wake_and_refresh_vehicle(v_key, max_wait_sec=22)
        v_obj = fleet_objs.get(meta["vin"])
        api = getattr(v_obj, "api", None) if v_obj else None
        coord = getattr(v_obj, "coordinator", None) if v_obj else None

        try:
            if op == "lock":
                await hass.services.async_call("lock", "lock", {"entity_id": f"lock.{pfx}_lock"}, blocking=True)
            elif op == "unlock":
                await hass.services.async_call("lock", "unlock", {"entity_id": f"lock.{pfx}_lock"}, blocking=True)
            elif op in ("climate_on", "climate_off", "climate_toggle"):
                c_ent = f"climate.{pfx}_climate"
                c_st = hass.states.get(c_ent)
                is_on = bool(c_st and c_st.state not in ("off", "unknown", "unavailable"))
                if op == "climate_on" or (op == "climate_toggle" and not is_on):
                    await hass.services.async_call("climate", "turn_on", {"entity_id": c_ent}, blocking=True)
                else:
                    await hass.services.async_call("climate", "turn_off", {"entity_id": c_ent}, blocking=True)
            elif op == "defrost_toggle":
                d_ent = f"switch.{pfx}_defrost"
                d_st = hass.states.get(d_ent)
                await hass.services.async_call(
                    "switch",
                    "turn_off" if (d_st and d_st.state == "on") else "turn_on",
                    {"entity_id": d_ent},
                    blocking=True,
                )
            elif op == "sentry_toggle":
                s_ent = f"switch.{pfx}_sentry_mode"
                s_st = hass.states.get(s_ent)
                await hass.services.async_call(
                    "switch",
                    "turn_off" if (s_st and s_st.state == "on") else "turn_on",
                    {"entity_id": s_ent},
                    blocking=True,
                )
            elif op == "charge_port_toggle":
                cp_ent = f"cover.{pfx}_charge_port_door"
                cp_st = hass.states.get(cp_ent)
                await hass.services.async_call(
                    "cover",
                    "close_cover" if (cp_st and cp_st.state == "open") else "open_cover",
                    {"entity_id": cp_ent},
                    blocking=True,
                )
            elif op == "charge_toggle":
                ch_ent = f"switch.{pfx}_charge"
                ch_st = hass.states.get(ch_ent)
                await hass.services.async_call(
                    "switch",
                    "turn_off" if (ch_st and ch_st.state == "on") else "turn_on",
                    {"entity_id": ch_ent},
                    blocking=True,
                )
            elif op == "set_charge_limit" and val_str:
                lim = max(50, min(100, int(float(val_str))))
                await hass.services.async_call(
                    "number",
                    "set_value",
                    {"entity_id": f"number.{pfx}_charge_limit", "value": lim},
                    blocking=True,
                )
            elif op == "set_charge_amps" and val_str:
                amps = max(5, min(48, int(float(val_str))))
                await hass.services.async_call(
                    "number",
                    "set_value",
                    {"entity_id": f"number.{pfx}_charge_current", "value": amps},
                    blocking=True,
                )
            elif op == "flash_lights" and api:
                await api.flash_lights()
            elif op == "honk_horn" and api:
                await api.honk_horn()
            else:
                return web.json_response({"ok": False, "error": f"Unsupported control op: {op}"}, status=400)

            if coord:
                await asyncio.sleep(1.0)
                await coord.async_refresh()
            action_result = {"cmd": "control", "ok": True, "vehicle": v_key, "op": op, "value": val_str}
        except Exception as ctrl_err:
            action_result = {"cmd": "control", "ok": False, "vehicle": v_key, "op": op, "error": str(ctrl_err)}

    # Home zone coordinates + all HA zone.* entities
    hz_st = hass.states.get("zone.home")
    home_lat = float(hz_st.attributes.get("latitude", env_config.HOME_LAT)) if hz_st else env_config.HOME_LAT
    home_lon = float(hz_st.attributes.get("longitude", env_config.HOME_LON)) if hz_st else env_config.HOME_LON
    home_radius_m = float(hz_st.attributes.get("radius", 100)) if hz_st else 100.0

    zones_payload: list[dict[str, Any]] = []
    for zst in hass.states.async_all("zone"):
        z_lat = zst.attributes.get("latitude")
        z_lon = zst.attributes.get("longitude")
        if z_lat is None or z_lon is None:
            continue
        zones_payload.append({
            "entity_id": zst.entity_id,
            "id": zst.entity_id.replace("zone.", ""),
            "name": str(zst.attributes.get("friendly_name") or zst.entity_id.replace("zone.", "").replace("_", " ").title()),
            "latitude": float(z_lat),
            "longitude": float(z_lon),
            "radius_m": float(zst.attributes.get("radius") or 100.0),
            "icon": str(zst.attributes.get("icon") or ("mdi:home" if zst.entity_id == "zone.home" else "mdi:map-marker")),
            "is_home": zst.entity_id == "zone.home",
        })
    zones_payload.sort(key=lambda z: (0 if z["is_home"] else 1, z["name"].lower()))

    async def _reverse_geocode(lat_val: float, lon_val: float) -> str:
        """Reverse-geocode coordinates into a street/place label using the shared cache.

        Args:
            lat_val: Latitude in decimal degrees.
            lon_val: Longitude in decimal degrees.

        Returns:
            Human-readable address or label string (cached in ``geo_cache``).
        """
        return await reverse_geocode_nominatim(
            hass,
            lat_val,
            lon_val,
            home_lat=home_lat,
            home_lon=home_lon,
            geo_cache=geo_cache,
            timeout=4.5,
        )

    async def _get_driving_route(lat1: float, lon1: float, lat2: float, lon2: float) -> dict[str, Any]:
        """Fetch an OSRM driving route between two coordinate pairs using the shared cache.

        Args:
            lat1: Origin latitude in decimal degrees.
            lon1: Origin longitude in decimal degrees.
            lat2: Destination latitude in decimal degrees.
            lon2: Destination longitude in decimal degrees.

        Returns:
            Route dict with ``distance_mi``, ``duration_min``, and ``geometry``
            polyline coordinates (cached in ``route_cache``).
        """
        return await fetch_driving_route(
            hass,
            lat1,
            lon1,
            lat2,
            lon2,
            route_cache=route_cache,
            timeout=4.5,
        )

    # Build Wall Connector status first so we can link it to vehicles
    def _st_val(eid: str, default: Any = None) -> Any:
        """Read a Home Assistant entity state string, returning ``default`` when unavailable.

        Args:
            eid: Full HA entity ID (e.g. ``"sensor.tesla_wall_connector_status"``).
            default: Fallback value if the entity is missing, empty, ``unknown``,
                or ``unavailable``.

        Returns:
            Raw entity state string or ``default``.
        """
        st = hass.states.get(eid)
        if not st or st.state in ("unknown", "unavailable", ""):
            return default
        return st.state

    def _st_float(eid: str, default: float = 0.0) -> float:
        """Read a numeric Home Assistant entity state as ``float`` with safe fallback.

        Args:
            eid: Full HA entity ID.
            default: Fallback float returned if missing or non-numeric.

        Returns:
            Parsed ``float`` value or ``default``.
        """
        v = _st_val(eid)
        if v is None:
            return default
        try:
            return float(v)
        except (ValueError, TypeError):
            return default

    wc_status = str(_st_val("sensor.tesla_wall_connector_status", "not_connected"))
    wc_veh_conn = _st_val("binary_sensor.tesla_wall_connector_vehicle_connected") == "on"
    wc_contactor = _st_val("binary_sensor.tesla_wall_connector_contactor_closed") == "on"
    wc_power_kw = round(max(_st_float("sensor.tesla_wall_connector_total_power"), _st_float("sensor.garage_wall_connector_power")), 2)
    wc_volts = round(_st_float("sensor.tesla_wall_connector_grid_voltage", 240.0), 1)
    wc_amps = round(_st_float("sensor.garage_tesla_wall_connector_vehicle_current", 0.0), 1)
    wc_session_kwh = round(_st_float("sensor.tesla_wall_connector_session_energy", 0.0), 2)
    wc_lifetime_kwh = round(_st_float("sensor.tesla_wall_connector_energy", 0.0), 1)
    wc_handle_temp_f = round(_st_float("sensor.tesla_wall_connector_handle_temperature", 60.0), 1)
    wc_pcb_temp_f = round(_st_float("sensor.tesla_wall_connector_pcb_temperature", 64.0), 1)
    wc_wifi_rssi = int(_st_float("sensor.garage_tesla_wall_connector_wifi_rssi", -60.0))
    wc_fleet_veh = str(_st_val("sensor.garage_wall_connector_vehicle", "") or "")

    vehicles_payload: dict[str, Any] = {}
    dirty_snap = False

    for v_key, meta in VEHICLE_META.items():
        vin = meta["vin"]
        pfx = meta["prefix"]
        v_obj = fleet_objs.get(vin)
        coord = getattr(v_obj, "coordinator", None) if v_obj else None
        live_data = (getattr(coord, "data", None) or {}) if coord else {}

        # Persist any fresh non-sentinel coordinator fields into the sleep-safe snapshot.
        snap = veh_snaps.setdefault(v_key, {})
        for k, val in live_data.items():
            if val is not None and val != "<invalid>":
                if snap.get(k) != val:
                    snap[k] = val
                    dirty_snap = True

        # Prefer live coordinator data, then HA entity state, then persisted snapshot so asleep cars keep telemetry
        def _get_field(key: str, ha_eid: str = "", default: Any = None) -> Any:
            """Resolve a vehicle telemetry field across live, HA entity, and snapshot tiers.

            Checks ``live_data[key]`` first, then the optional HA entity state
            ``ha_eid``, then the persisted sleep-safe ``snap[key]``, ignoring
            ``None`` and Tesla's ``"<invalid>"`` sentinel values.

            Args:
                key: Tesla Fleet coordinator/snapshot field name.
                ha_eid: Optional fallback HA entity ID.
                default: Default value returned when all three tiers lack data.

            Returns:
                Resolved telemetry value or ``default``.
            """
            val = live_data.get(key)
            if val is not None and val != "<invalid>":
                return val
            if ha_eid:
                h_val = _st_val(ha_eid)
                if h_val is not None:
                    return h_val
            s_val = snap.get(key)
            if s_val is not None and s_val != "<invalid>":
                return s_val
            return default

        raw_state = str(live_data.get("state") or snap.get("state") or "offline").lower()
        status_bin = _st_val(f"binary_sensor.{pfx}_status")
        is_awake = raw_state == "online" or status_bin == "on"

        batt_level = int(float(_get_field("charge_state_battery_level", f"sensor.{pfx}_battery_level", 0) or 0))
        usable_batt = int(float(_get_field("charge_state_usable_battery_level", "", batt_level) or batt_level))
        batt_range = round(float(_get_field("charge_state_battery_range", f"sensor.{pfx}_battery_range", 0.0) or 0.0), 1)
        ideal_range = round(float(_get_field("charge_state_ideal_battery_range", "", batt_range) or batt_range), 1)
        charge_limit = int(float(_get_field("charge_state_charge_limit_soc", f"number.{pfx}_charge_limit", 80) or 80))

        charging_state_raw = str(_get_field("charge_state_charging_state", f"sensor.{pfx}_charging", "Disconnected") or "Disconnected")
        charging_state = charging_state_raw.capitalize()
        cable_bin = _st_val(f"binary_sensor.{pfx}_charge_cable")
        conn_cable_raw = str(live_data.get("charge_state_conn_charge_cable") or "")
        cable_connected = bool(
            cable_bin == "on"
            or (conn_cable_raw and conn_cable_raw != "<invalid>")
            or charging_state.lower() not in ("disconnected", "unknown", "unavailable", "")
        )
        port_door_open = bool(
            _get_field("charge_state_charge_port_door_open", "", False)
            or _st_val(f"cover.{pfx}_charge_port_door") == "open"
        )
        charger_power = round(float(_get_field("charge_state_charger_power", f"sensor.{pfx}_charger_power", 0.0) or 0.0), 2)
        charger_volts = int(float(_get_field("charge_state_charger_voltage", f"sensor.{pfx}_charger_voltage", 0) or 0))
        charger_amps = int(float(_get_field("charge_state_charger_actual_current", f"sensor.{pfx}_charger_current", 0) or 0))
        charge_amps_req = int(float(_get_field("charge_state_charge_current_request", f"number.{pfx}_charge_current", 48) or 48))
        charge_rate_mph = round(float(_get_field("charge_state_charge_rate", f"sensor.{pfx}_charge_rate", 0.0) or 0.0), 1)
        energy_added_kwh = round(float(_get_field("charge_state_charge_energy_added", f"sensor.{pfx}_charge_energy_added", 0.0) or 0.0), 2)
        miles_added = round(float(_get_field("charge_state_charge_miles_added_rated", "", round(energy_added_kwh * 3.9, 1)) or 0.0), 1)
        mins_to_full = int(float(_get_field("charge_state_minutes_to_full_charge", "", 0) or 0))
        is_charging = charging_state.lower() in ("charging", "starting") or charger_power > 0.1
        is_on_charger = cable_connected or is_charging

        # Location & GPS
        loc_st = hass.states.get(f"device_tracker.{pfx}_location")
        lat_val = _get_field("drive_state_latitude")
        lon_val = _get_field("drive_state_longitude")
        if (lat_val is None or lon_val is None) and loc_st:
            lat_val = loc_st.attributes.get("latitude")
            lon_val = loc_st.attributes.get("longitude")
        lat = float(lat_val) if lat_val is not None else home_lat
        lon = float(lon_val) if lon_val is not None else home_lon
        heading = int(float(_get_field("drive_state_heading", "", 0) or 0))
        speed_raw = _get_field("drive_state_speed", "", 0)
        speed_mph = round(float(speed_raw or 0.0), 1)
        shift_raw = _get_field("drive_state_shift_state", "", None)
        shift_state = str(shift_raw).upper() if shift_raw else ("D" if speed_mph > 0 else "P")
        drive_power_kw = int(float(_get_field("drive_state_power", "", 0) or 0))
        gps_as_of = int(float(_get_field("drive_state_gps_as_of", "", int(time.time())) or int(time.time())))

        # Allow a 0.12 mi home radius and +25 m zone buffer alongside device_tracker state to smooth garage GPS drift
        dist_from_home_mi = round(_haversine_miles(lat, lon, home_lat, home_lon), 2)
        at_home = dist_from_home_mi <= 0.12 or (loc_st and loc_st.state == "home")
        matched_zone: dict[str, Any] | None = None
        if not at_home:
            for z_item in zones_payload:
                if z_item["is_home"]:
                    continue
                z_dist_m = _haversine_miles(lat, lon, z_item["latitude"], z_item["longitude"]) * 1609.344
                if z_dist_m <= (z_item["radius_m"] + 25.0) or (
                    loc_st and str(loc_st.state or "").strip().lower() == z_item["name"].strip().lower()
                ):
                    matched_zone = z_item
                    break
        if shift_state in ("D", "R", "N") and speed_mph > 0.5:
            location_zone = "Driving"
        elif at_home:
            location_zone = "Home"
        elif matched_zone:
            location_zone = matched_zone["name"]
        else:
            location_zone = "Away"
        address_str = await _reverse_geocode(lat, lon)

        # Active Navigation Route (from Tesla Nav or Dashboard Destination Plotter)
        route_st = hass.states.get(f"device_tracker.{pfx}_route")
        nav_dest_name = _get_field("drive_state_active_route_destination")
        nav_dest_lat = _get_field("drive_state_active_route_latitude")
        nav_dest_lon = _get_field("drive_state_active_route_longitude")
        if (nav_dest_lat is None or nav_dest_lon is None) and route_st:
            nav_dest_lat = route_st.attributes.get("latitude")
            nav_dest_lon = route_st.attributes.get("longitude")
        nav_miles = _get_field("drive_state_active_route_miles_to_arrival", f"sensor.{pfx}_distance_to_arrival")
        nav_mins = _get_field("drive_state_active_route_minutes_to_arrival")
        nav_soc = _get_field("drive_state_active_route_energy_at_arrival")
        nav_traffic = _get_field("drive_state_active_route_traffic_minutes_delay")

        has_tesla_route = bool(
            nav_dest_lat is not None
            and nav_dest_lon is not None
            and (nav_dest_name or nav_miles is not None)
        )
        prev_route = preview_routes.get(v_key)

        route_info: dict[str, Any] = {
            "active": False,
            "source": "",
            "destination_name": "",
            "destination_address": "",
            "destination_latitude": None,
            "destination_longitude": None,
            "miles_to_arrival": None,
            "minutes_to_arrival": None,
            "eta_formatted": "",
            "arrival_soc": None,
            "traffic_delay_min": 0.0,
            "geometry": [],
        }

        # Prefer active in-car Tesla Navigation over a dashboard-plotted preview route, enriching either with OSRM geometry.
        if has_tesla_route:
            d_lat_f = float(nav_dest_lat)
            d_lon_f = float(nav_dest_lon)
            d_addr_f = await _reverse_geocode(d_lat_f, d_lon_f)
            osrm_r = await _get_driving_route(lat, lon, d_lat_f, d_lon_f)
            mi_rem = round(float(nav_miles), 1) if nav_miles is not None else osrm_r["distance_mi"]
            min_rem = round(float(nav_mins), 1) if nav_mins is not None else osrm_r["duration_min"]
            # Fall back to ~0.31% SoC per mile when Tesla Nav does not report energy_at_arrival
            est_soc = round(float(nav_soc), 0) if nav_soc is not None else max(0, round(batt_level - (mi_rem * 0.31)))
            eta_ts = time.time() + (min_rem * 60.0)
            eta_str = time.strftime("%I:%M %p", time.localtime(eta_ts)).lstrip("0")
            route_info = {
                "active": True,
                "source": "tesla_nav",
                "destination_name": str(nav_dest_name or d_addr_f.split(",")[0] or "Tesla Destination"),
                "destination_address": d_addr_f,
                "destination_latitude": d_lat_f,
                "destination_longitude": d_lon_f,
                "miles_to_arrival": mi_rem,
                "minutes_to_arrival": min_rem,
                "eta_formatted": eta_str,
                "arrival_soc": int(est_soc),
                "traffic_delay_min": round(float(nav_traffic or 0.0), 1),
                "geometry": osrm_r["geometry"],
            }
        elif isinstance(prev_route, dict) and prev_route.get("latitude") is not None:
            # Dashboard preview route fallback when Tesla Navigation has no active destination.
            d_lat_f = float(prev_route["latitude"])
            d_lon_f = float(prev_route["longitude"])
            d_addr_f = str(prev_route.get("address") or await _reverse_geocode(d_lat_f, d_lon_f))
            osrm_r = await _get_driving_route(lat, lon, d_lat_f, d_lon_f)
            mi_rem = osrm_r["distance_mi"]
            min_rem = osrm_r["duration_min"]
            est_soc = max(0, round(batt_level - (mi_rem * 0.31)))
            eta_ts = time.time() + (min_rem * 60.0)
            eta_str = time.strftime("%I:%M %p", time.localtime(eta_ts)).lstrip("0")
            route_info = {
                "active": True,
                "source": "sent_to_car" if prev_route.get("sent_to_car") else "dashboard_route",
                "destination_name": str(prev_route.get("name") or "Destination"),
                "destination_address": d_addr_f,
                "destination_latitude": d_lat_f,
                "destination_longitude": d_lon_f,
                "miles_to_arrival": mi_rem,
                "minutes_to_arrival": min_rem,
                "eta_formatted": eta_str,
                "arrival_soc": int(est_soc),
                "traffic_delay_min": 0.0,
                "geometry": osrm_r["geometry"],
            }

        # Climate, Lock, Openings, Odometer & TPMS
        locked_raw = _get_field("vehicle_state_locked")
        lock_st = _st_val(f"lock.{pfx}_lock")
        is_locked = bool(locked_raw) if locked_raw is not None else (lock_st != "unlocked")
        sentry_on = bool(_get_field("vehicle_state_sentry_mode", "", _st_val(f"switch.{pfx}_sentry_mode") == "on"))
        user_present = bool(_get_field("vehicle_state_is_user_present", "", _st_val(f"binary_sensor.{pfx}_user_present") == "on"))

        in_temp_c = _get_field("climate_state_inside_temp")
        out_temp_c = _get_field("climate_state_outside_temp")
        inside_temp_f = _c_to_f(in_temp_c) if in_temp_c is not None else round(_st_float(f"sensor.{pfx}_inside_temperature", 65.0), 1)
        outside_temp_f = _c_to_f(out_temp_c) if out_temp_c is not None else round(_st_float(f"sensor.{pfx}_outside_temperature", 50.0), 1)
        drv_set_c = _get_field("climate_state_driver_temp_setting", "", 20.0)
        target_temp_f = _c_to_f(drv_set_c) or 68.0
        climate_on = bool(_get_field("climate_state_is_climate_on", "", _st_val(f"climate.{pfx}_climate") not in ("off", None)))
        defrost_on = bool(_get_field("climate_state_defrost_mode", "", 0)) or (_st_val(f"switch.{pfx}_defrost") == "on")

        odometer_mi = round(float(_get_field("vehicle_state_odometer", "", 0.0) or 0.0), 1)
        car_version = str(_get_field("vehicle_state_car_version", "", "2026.38.5.13") or "2026.38.5.13").split(" ")[0]

        tpms_fl = _bar_to_psi(_get_field("vehicle_state_tpms_pressure_fl"))
        tpms_fr = _bar_to_psi(_get_field("vehicle_state_tpms_pressure_fr"))
        tpms_rl = _bar_to_psi(_get_field("vehicle_state_tpms_pressure_rl"))
        tpms_rr = _bar_to_psi(_get_field("vehicle_state_tpms_pressure_rr"))
        tpms_rec = _bar_to_psi(_get_field("vehicle_state_tpms_rcp_front_value", "", 2.9)) or 42.0

        openings = {
            "frunk": bool(_get_field("vehicle_state_ft", "", 0)),
            "trunk": bool(_get_field("vehicle_state_rt", "", 0)),
            "front_left_door": bool(_get_field("vehicle_state_df", "", 0)),
            "front_right_door": bool(_get_field("vehicle_state_pf", "", 0)),
            "rear_left_door": bool(_get_field("vehicle_state_dr", "", 0)),
            "rear_right_door": bool(_get_field("vehicle_state_pr", "", 0)),
            "windows_open": any(
                bool(_get_field(wk, "", 0))
                for wk in ("vehicle_state_fd_window", "vehicle_state_fp_window", "vehicle_state_rd_window", "vehicle_state_rp_window")
            ),
            "charge_port": port_door_open,
        }

        on_wall_connector = bool(
            (at_home and is_on_charger)
            or (vin in wc_fleet_veh)
            or (meta["owner"].lower() in wc_fleet_veh.lower())
        )

        vehicles_payload[v_key] = {
            **meta,
            "online_state": "online" if is_awake else "asleep",
            "is_awake": is_awake,
            "battery_level": batt_level,
            "usable_battery_level": usable_batt,
            "battery_range": batt_range,
            "ideal_battery_range": ideal_range,
            "charge_limit_soc": charge_limit,
            "charging_state": charging_state,
            "is_on_charger": is_on_charger,
            "is_charging": is_charging,
            "charge_cable_connected": cable_connected,
            "charge_port_door_open": port_door_open,
            "charger_power_kw": charger_power,
            "charger_voltage": charger_volts,
            "charger_amps": charger_amps,
            "charge_amps_request": charge_amps_req,
            "charge_rate_mph": charge_rate_mph,
            "charge_energy_added_kwh": energy_added_kwh,
            "charge_miles_added": miles_added,
            "minutes_to_full_charge": mins_to_full,
            "on_wall_connector": on_wall_connector,
            "latitude": lat,
            "longitude": lon,
            "heading": heading,
            "heading_cardinal": _heading_to_cardinal(heading),
            "speed_mph": speed_mph,
            "shift_state": shift_state,
            "drive_power_kw": drive_power_kw,
            "location_zone": location_zone,
            "zone_id": "home" if at_home else (matched_zone["id"] if matched_zone else None),
            "at_home": at_home,
            "distance_from_home_mi": dist_from_home_mi,
            "address": address_str,
            "gps_as_of": gps_as_of,
            "last_ping_at": int(snap.get("last_ping_at") or gps_as_of),
            "route": route_info,
            "locked": is_locked,
            "sentry_mode": sentry_on,
            "user_present": user_present,
            "climate_on": climate_on,
            "defrost_on": defrost_on,
            "inside_temp_f": inside_temp_f,
            "outside_temp_f": outside_temp_f,
            "target_temp_f": target_temp_f,
            "has_seat_cooling": bool(_get_field("vehicle_config_has_seat_cooling", "", bool(meta.get("has_seat_cooling") or meta.get("style") == "juniper"))),
            "odometer_mi": odometer_mi,
            "software_version": car_version,
            "tpms": {
                "fl": tpms_fl,
                "fr": tpms_fr,
                "rl": tpms_rl,
                "rr": tpms_rr,
                "recommended_psi": tpms_rec,
            },
            "openings": openings,
        }

    # Determine which car is connected to the Garage Wall Connector
    wc_connected_car = None
    for vk, vp in vehicles_payload.items():
        if vp["on_wall_connector"]:
            wc_connected_car = vk
            break

    wall_connector_payload = {
        "name": "Garage Wall Connector",
        "model": "Universal Wall Connector",
        "serial": "",
        "status": wc_status,
        "vehicle_connected": wc_veh_conn or (wc_connected_car is not None),
        "contactor_closed": wc_contactor,
        "power_kw": wc_power_kw,
        "grid_voltage": wc_volts,
        "current_a": wc_amps,
        "session_energy_kwh": wc_session_kwh,
        "lifetime_energy_kwh": wc_lifetime_kwh,
        "handle_temp_f": wc_handle_temp_f,
        "pcb_temp_f": wc_pcb_temp_f,
        "wifi_rssi": wc_wifi_rssi,
        "connected_vehicle_id": wc_connected_car,
        "connected_vehicle_name": vehicles_payload[wc_connected_car]["name"] if wc_connected_car else None,
    }

    powerwall_payload = {
        "name": "Home Powerwall 3",
        "percentage_charged": round(_st_float("sensor.front_yard_powerwall_percentage_charged", 30.0), 1),
        "backup_reserve": int(_st_float("number.front_yard_powerwall_backup_reserve", 30.0)),
        "solar_power_kw": round(_st_float("sensor.front_yard_powerwall_solar_power", 0.0), 2),
        "battery_power_kw": round(_st_float("sensor.front_yard_powerwall_battery_power", 0.0), 2),
        "load_power_kw": round(_st_float("sensor.front_yard_powerwall_load_power", 0.0), 2),
        "grid_power_kw": round(_st_float("sensor.front_yard_powerwall_grid_power", 0.0), 2),
        "grid_status": str(_st_val("sensor.front_yard_powerwall_grid_status", "on_grid")),
    }

    if dirty_snap or cmd in ("ping", "set_destination", "clear_destination", "control"):
        await hass.async_add_executor_job(_save_snapshots, store)

    return web.json_response({
        "ok": True,
        "action_result": action_result,
        "server_time": int(time.time()),
        "home_zone": {
            "name": env_config.HOME_LABEL or "Home",
            "address": env_config.HOME_ADDRESS_LABEL or "Home",
            "latitude": home_lat,
            "longitude": home_lon,
            "radius_m": home_radius_m,
        },
        "zones": zones_payload,
        "vehicles": vehicles_payload,
        "wall_connector": wall_connector_payload,
        "powerwall": powerwall_payload,
    })


# --- Home Assistant Zone & Person Collection Management ---


async def handle_manage_zones(hass: HomeAssistant, request: web.Request) -> web.Response:
    """List or upsert Home Assistant ``zone.*`` entries via ``ZoneStorageCollection`` or file fallback.

    Discovers HA's live ``ZoneStorageCollection`` in ``hass.data`` (or by
    walking ``websocket_api["zone/create"]`` closures). For ``cmd=upsert``,
    creates or updates the zone through the live collection when found;
    otherwise atomically updates ``.storage/zone`` and calls ``zone.reload``.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request`` supporting ``cmd`` (``list``
            or ``upsert``) and zone fields ``name``, ``lat``, ``lon``,
            ``radius``, ``icon``, and ``passive``.

    Returns:
        JSON ``aiohttp.web.Response`` with keys ``ok``, ``cmd``, ``method``,
        ``results`` (list of created/updated ops), and ``live_zones``.

    Side Effects:
        When ``cmd=upsert`` with a ``name``, mutates HA's live
        ``ZoneStorageCollection`` (or rewrites ``.storage/zone`` and reloads
        the ``zone`` integration).
    """
    cmd = str(request.query.get("cmd") or "list").strip().lower()
    results: list[dict[str, Any]] = []
    method_used = "inspect"

    # Find HA's native ZoneStorageCollection in hass.data or websocket_api closure
    zone_col = None
    for dk, dv in list(hass.data.items()):
        dks = str(dk).lower()
        if hasattr(dv, "async_create_item") and hasattr(dv, "async_items"):
            if "zone" in dks or "zone" in type(dv).__name__.lower():
                zone_col = dv
                break
        elif isinstance(dv, dict) and "zone" in dks:
            for sub_v in dv.values():
                if hasattr(sub_v, "async_create_item") and hasattr(sub_v, "async_items"):
                    zone_col = sub_v
                    break
            if zone_col is not None:
                break
    if zone_col is None:
        # Walk HA's registered zone/create websocket handler closures to locate the live StorageCollection in memory
        ws_cmds = hass.data.get("websocket_api") or {}
        z_entry = ws_cmds.get("zone/create")
        z_handler = z_entry[0] if isinstance(z_entry, tuple) and z_entry else z_entry
        if z_handler is not None:
            seen_objs: set[int] = set()
            stack: list[Any] = [z_handler]
            while stack and zone_col is None:
                cur = stack.pop()
                if cur is None or id(cur) in seen_objs:
                    continue
                seen_objs.add(id(cur))
                if hasattr(cur, "async_create_item") and hasattr(cur, "async_items"):
                    zone_col = cur
                    break
                if hasattr(cur, "storage_collection") and hasattr(cur.storage_collection, "async_create_item"):
                    zone_col = cur.storage_collection
                    break
                if hasattr(cur, "__self__") and cur.__self__ is not None:
                    stack.append(cur.__self__)
                if hasattr(cur, "__wrapped__") and cur.__wrapped__ is not None:
                    stack.append(cur.__wrapped__)
                for cell in getattr(cur, "__closure__", None) or ():
                    try:
                        stack.append(cell.cell_contents)
                    except ValueError:
                        pass

    desired_zones: list[dict[str, Any]] = []
    if cmd == "upsert" and request.query.get("name"):
        desired_zones = [
            {
                "name": str(request.query.get("name")).strip(),
                "latitude": float(request.query.get("lat")),
                "longitude": float(request.query.get("lon")),
                "radius": float(request.query.get("radius") or 150.0),
                "icon": str(request.query.get("icon") or "mdi:map-marker").strip(),
                "passive": str(request.query.get("passive") or "false").lower() in ("1", "true", "yes"),
            }
        ]

    if desired_zones:
        if zone_col is not None:
            # Preferred path: mutate HA's in-memory StorageCollection so entities update immediately without reload.
            method_used = f"storage_collection:{type(zone_col).__name__}"
            existing_items = list(zone_col.async_items())
            for dz in desired_zones:
                match = next(
                    (it for it in existing_items if str(it.get("name", "")).strip().lower() == dz["name"].lower()),
                    None,
                )
                if match:
                    item_id = match.get("id")
                    updated = await zone_col.async_update_item(item_id, dz)
                    results.append({"action": "updated", "item": updated})
                else:
                    created = await zone_col.async_create_item(dz)
                    results.append({"action": "created", "item": created})
        else:
            # Fallback: persist .storage/zone directly and reload zone component
            method_used = "storage_file_fallback"
            zpath = hass.config.path(".storage", "zone")
            def _write_zone_store() -> list[dict[str, Any]]:
                """Synchronously upsert desired zones into ``.storage/zone`` atomically.

                Reads the existing HA storage envelope (if present), updates
                matching zones by case-insensitive name or appends new UUID
                entries, and writes the file via ``save_storage_json_sync``.

                Returns:
                    List of ``{"action": "updated"|"created", "item": ...}``
                    operation summaries.
                """
                import uuid
                data_obj: dict[str, Any] = {
                    "version": 1,
                    "minor_version": 1,
                    "key": "zone",
                    "data": {"items": []},
                }
                if os.path.exists(zpath):
                    with open(zpath, "r", encoding="utf-8") as fh:
                        data_obj = json.load(fh)
                items = data_obj.setdefault("data", {}).setdefault("items", [])
                out_ops = []
                for dz in desired_zones:
                    match = next((it for it in items if str(it.get("name", "")).strip().lower() == dz["name"].lower()), None)
                    if match:
                        match.update(dz)
                        out_ops.append({"action": "updated", "item": dict(match)})
                    else:
                        new_it = {"id": uuid.uuid4().hex, **dz}
                        items.append(new_it)
                        out_ops.append({"action": "created", "item": dict(new_it)})
                save_storage_json_sync(zpath, data_obj)
                return out_ops
            results = await hass.async_add_executor_job(_write_zone_store)
            try:
                await hass.services.async_call("zone", "reload", {}, blocking=True)
            except Exception:
                pass

    live_zones = [
        {
            "entity_id": st.entity_id,
            "name": st.attributes.get("friendly_name"),
            "latitude": st.attributes.get("latitude"),
            "longitude": st.attributes.get("longitude"),
            "radius": st.attributes.get("radius"),
            "icon": st.attributes.get("icon"),
            "persons": st.attributes.get("persons", []),
            "state": st.state,
        }
        for st in hass.states.async_all("zone")
    ]
    return web.json_response({
        "ok": True,
        "cmd": cmd,
        "method": method_used,
        "results": results,
        "live_zones": live_zones,
    })


async def handle_manage_persons(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Inspect live Home Assistant ``person.*`` entities and detect their storage collection.

    Searches ``hass.data`` and ``websocket_api["person/create"]`` closures to
    locate HA's ``PersonStorageCollection`` (diagnostic inspection only; does
    not mutate person records) and returns every live ``person.*`` entity with
    its tracked devices and current zone state.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request`` carrying optional ``cmd``
            (default ``"list"``).

    Returns:
        JSON ``aiohttp.web.Response`` with keys ``ok``, ``cmd``, ``collection``
        (discovered collection class name or None), ``ops``, and
        ``live_persons``.
    """
    cmd = str(request.query.get("cmd") or "list").strip().lower()
    # Locate HA's live PersonStorageCollection in hass.data or via websocket_api closure traversal.
    person_col = None
    for dk, dv in list(hass.data.items()):
        dks = str(dk).lower()
        if hasattr(dv, "async_create_item") and hasattr(dv, "async_items"):
            if "person" in dks or "person" in type(dv).__name__.lower():
                person_col = dv
                break
    if person_col is None:
        ws_cmds = hass.data.get("websocket_api") or {}
        p_entry = ws_cmds.get("person/create")
        p_handler = p_entry[0] if isinstance(p_entry, tuple) and p_entry else p_entry
        if p_handler is not None:
            seen_objs: set[int] = set()
            stack: list[Any] = [p_handler]
            while stack and person_col is None:
                cur = stack.pop()
                if cur is None or id(cur) in seen_objs:
                    continue
                seen_objs.add(id(cur))
                if hasattr(cur, "async_create_item") and hasattr(cur, "async_items"):
                    person_col = cur
                    break
                if hasattr(cur, "storage_collection") and hasattr(cur.storage_collection, "async_create_item"):
                    person_col = cur.storage_collection
                    break
                if hasattr(cur, "__self__") and cur.__self__ is not None:
                    stack.append(cur.__self__)
                if hasattr(cur, "__wrapped__") and cur.__wrapped__ is not None:
                    stack.append(cur.__wrapped__)
                for cell in getattr(cur, "__closure__", None) or ():
                    try:
                        stack.append(cell.cell_contents)
                    except ValueError:
                        pass

    ops: list[dict[str, Any]] = []

    live_persons = [
        {
            "entity_id": st.entity_id,
            "name": st.attributes.get("friendly_name"),
            "id": st.attributes.get("id"),
            "state": st.state,
            "source": st.attributes.get("source"),
            "device_trackers": st.attributes.get("device_trackers"),
        }
        for st in hass.states.async_all("person")
    ]
    return web.json_response({
        "ok": True,
        "cmd": cmd,
        "collection": type(person_col).__name__ if person_col else None,
        "ops": ops,
        "live_persons": live_persons,
    })

