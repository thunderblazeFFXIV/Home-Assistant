"""Centralized household profile loader for Home Hub.

Sits in the configuration layer of the backend DAG
(``env_config`` -> ``secrets_config`` -> ``profile_config`` -> ``shared`` ->
``helpers`` -> ``connections`` -> domain orchestrators), layering optional structured
household configuration from ``/config/home_hub_profile.json`` (or
``HOME_HUB_PROFILE_PATH``) on top of ``env_config`` defaults.

Keeps rooms, vehicles, TV/remote rooms, school runs, custom stores, calendars, and
privacy terms cleanly decoupled from source code, and exposes a sanitized public
payload to frontend modules via ``action=hub_profile``. Zero secrets belong in
``home_hub_profile.json`` — all credentials live strictly in ``/config/secrets.yaml``
via ``secrets_config.py``.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Iterable

from . import env_config

# In-memory cache of the parsed household profile JSON object and its resolved disk path
_PROFILE_DATA: dict[str, Any] = {}
_PROFILE_LOADED_PATH: str = ""

# Fallback grocery/retail store metadata used when no custom stores are configured in profile JSON
DEFAULT_GENERIC_STORES: list[dict[str, str]] = [
    {"id": "walmart", "name": "Walmart", "short": "Walmart", "color": "#0ea5e9"},
    {"id": "target", "name": "Target", "short": "Target", "color": "#f43f5e"},
    {"id": "costco", "name": "Costco", "short": "Costco", "color": "#1d4ed8"},
    {"id": "aldi", "name": "Aldi", "short": "Aldi", "color": "#2563eb"},
    {"id": "bjs", "name": "BJ's Wholesale", "short": "BJ's", "color": "#e11d48"},
    {"id": "kroger", "name": "Kroger", "short": "Kroger", "color": "#0284c7"},
    {"id": "local", "name": "Local Grocery", "short": "Local", "color": "#16a34a"},
]


# ---------------------------------------------------------------------------
# Profile Discovery & Reloading
# ---------------------------------------------------------------------------
def _candidate_profile_paths() -> list[Path]:
    """Return ordered candidate filesystem paths for locating ``home_hub_profile.json``.

    Search precedence:
      1. ``HOME_HUB_PROFILE_PATH`` process environment variable override (when non-empty).
      2. Home Assistant OS standard path ``/config/home_hub_profile.json``.
      3. Two levels above this module (``<config>/home_hub_profile.json``).

    Returns:
        Ordered list of ``Path`` candidates to probe for a readable JSON profile.
    """
    paths: list[Path] = []
    override = os.environ.get("HOME_HUB_PROFILE_PATH", "").strip()
    if override:
        paths.append(Path(override))
    paths.append(Path("/config/home_hub_profile.json"))
    try:
        # Relative fallback for repo-local tests or non-container HA installs
        paths.append(Path(__file__).resolve().parents[2] / "home_hub_profile.json")
    except Exception:
        pass
    return paths


def reload_profile() -> dict[str, Any]:
    """Re-read ``home_hub_profile.json`` from disk and update the in-memory cache.

    Returns:
        Shallow copy of the newly loaded profile dictionary (empty dict if no
        valid JSON object file is found).

    Notes:
        Called eagerly on module import and automatically on ``?reload=1``
        hot-reloads. Skips unreadable, invalid JSON, or non-dict files and
        continues down ``_candidate_profile_paths()``.
    """
    global _PROFILE_DATA, _PROFILE_LOADED_PATH
    loaded: dict[str, Any] = {}
    loaded_path = ""
    for candidate in _candidate_profile_paths():
        if candidate.is_file():
            try:
                # utf-8-sig strips any UTF-8 BOM; skip malformed or non-object JSON safely
                raw = json.loads(candidate.read_text(encoding="utf-8-sig"))
                if isinstance(raw, dict):
                    loaded = raw
                    loaded_path = str(candidate)
                    break
            except Exception:
                continue
    _PROFILE_DATA = loaded
    _PROFILE_LOADED_PATH = loaded_path
    return dict(_PROFILE_DATA)


def get_profile() -> dict[str, Any]:
    """Return a shallow copy of the currently loaded profile dictionary.

    Returns:
        Shallow copy of ``_PROFILE_DATA`` so callers cannot mutate top-level keys directly.
    """
    return dict(_PROFILE_DATA)


def get_loaded_path() -> str:
    """Return the filesystem path from which the profile was loaded.

    Returns:
        String path of the loaded ``home_hub_profile.json``, or ``""`` if no
        profile file was found or loaded.
    """
    return _PROFILE_LOADED_PATH


# ---------------------------------------------------------------------------
# Domain Profile Accessors
# ---------------------------------------------------------------------------
def get_household_profile() -> dict[str, Any]:
    """Return normalized household naming, calendar, briefing, notification, and privacy settings.

    Layers ``_PROFILE_DATA["household"]`` values over ``env_config`` fallbacks
    and merges ``privacy_area_places`` from both sources without duplicates.

    Returns:
        Dictionary with keys: ``name``, ``assistant_name``, ``home_address_label``,
        ``weather_location_label``, ``primary_calendar_entity``,
        ``primary_calendar_label``, ``school_calendar_entity``,
        ``calendar_overrides``, ``morning_briefing_recipients``,
        ``morning_briefing_audience``, ``morning_briefing_keywords``,
        ``favorite_playlist_keywords``, ``birthdays``, ``notify_target_label``,
        and ``privacy_area_places``.
    """
    hh = _PROFILE_DATA.get("household")
    hh = hh if isinstance(hh, dict) else {}

    # Merge env-level and profile-level privacy redaction terms without duplicates
    places: list[str] = []
    for src in (env_config.PRIVACY_AREA_PLACES, hh.get("privacy_area_places") or ()):
        if isinstance(src, (list, tuple)):
            for item in src:
                s = str(item or "").strip()
                if s and s not in places:
                    places.append(s)

    cal_overrides = hh.get("calendar_overrides")
    if not isinstance(cal_overrides, dict):
        cal_overrides = {}

    # Normalize briefing filter keywords to lowercase, falling back to generic school/family terms
    kw_raw = hh.get("morning_briefing_keywords")
    if isinstance(kw_raw, (list, tuple)) and kw_raw:
        briefing_keywords = [str(k).strip().lower() for k in kw_raw if str(k).strip()]
    else:
        briefing_keywords = ["school", "kids", "bus", "recess", "half day", "delay"]

    # Normalize favorite playlist matching tokens to lowercase
    pl_raw = hh.get("favorite_playlist_keywords")
    if isinstance(pl_raw, (list, tuple)) and pl_raw:
        playlist_keywords = [str(k).strip().lower() for k in pl_raw if str(k).strip()]
    else:
        playlist_keywords = ["liked", "favorites"]

    primary_cal = str(
        hh.get("primary_calendar_entity") or env_config.PRIMARY_CALENDAR_ENTITY or ""
    ).strip()
    school_cal = str(
        hh.get("school_calendar_entity") or env_config.SCHOOL_CALENDAR_ENTITY or "calendar.school"
    ).strip()

    bdays_raw = hh.get("birthdays")
    birthdays = [str(b).strip() for b in bdays_raw if str(b).strip()] if isinstance(bdays_raw, (list, tuple)) else []

    return {
        "name": str(hh.get("name") or env_config.HOME_LABEL or "Smart Home").strip(),
        "assistant_name": str(hh.get("assistant_name") or "Home Hub").strip(),
        "home_address_label": str(
            hh.get("home_address_label") or env_config.HOME_ADDRESS_LABEL or "Home"
        ).strip(),
        "weather_location_label": str(
            hh.get("weather_location_label")
            or env_config.WEATHER_LOCATION_LABEL
            or env_config.HOME_LABEL
            or "Home"
        ).strip(),
        "primary_calendar_entity": primary_cal,
        "primary_calendar_label": str(hh.get("primary_calendar_label") or "Family").strip(),
        "school_calendar_entity": school_cal,
        "calendar_overrides": dict(cal_overrides),
        "morning_briefing_recipients": str(hh.get("morning_briefing_recipients") or "").strip(),
        "morning_briefing_audience": str(
            hh.get("morning_briefing_audience") or "the kids"
        ).strip(),
        "morning_briefing_keywords": briefing_keywords,
        "favorite_playlist_keywords": playlist_keywords,
        "birthdays": birthdays,
        "notify_target_label": str(
            hh.get("notify_target_label") or env_config.NOTIFY_TARGET_LABEL or "Mobile Device"
        ).strip(),
        "privacy_area_places": places,
    }


def get_vehicles_meta() -> dict[str, dict[str, Any]]:
    """Return normalized vehicle metadata definitions keyed by vehicle ID.

    Accepts ``_PROFILE_DATA["vehicles"]`` as either a dict keyed by vehicle ID
    or an ordered list of vehicle dicts, filling standard UI and entity-prefix
    defaults on every entry.

    Returns:
        Dictionary mapping vehicle ID -> normalized vehicle metadata dict
        (containing ``id``, ``name``, ``short_name``, ``owner``, ``vin``,
        ``device_id``, ``model_year``, ``model_name``, ``trim_badge``,
        ``exterior_color``, ``exterior_hex``, ``accent_hex``, ``interior``,
        ``seats``, ``rows``, ``style``, ``wheels``, ``hero_image``,
        ``prefix``, and ``alt_prefix``), or empty dict if unconfigured.
    """
    raw = _PROFILE_DATA.get("vehicles")
    out: dict[str, dict[str, Any]] = {}
    # Accept either a dict keyed by vehicle ID or an ordered list of vehicle objects
    if isinstance(raw, dict):
        items = list(raw.items())
    elif isinstance(raw, list):
        items = [
            (str(v.get("id") or f"vehicle_{idx + 1}").strip(), v)
            for idx, v in enumerate(raw)
            if isinstance(v, dict)
        ]
    else:
        items = []

    for vid_raw, v in items:
        if not isinstance(v, dict):
            continue
        vid = str(v.get("id") or vid_raw or "").strip()
        if not vid:
            continue
        # Copy each vehicle definition and populate safe UI/telemetry defaults
        entry = dict(v)
        entry["id"] = vid
        entry.setdefault("name", vid.replace("_", " ").title())
        entry.setdefault("short_name", entry["name"])
        entry.setdefault("owner", "")
        entry.setdefault("vin", "")
        entry.setdefault("device_id", "")
        entry.setdefault("model_year", "")
        entry.setdefault("model_name", "Electric Vehicle")
        entry.setdefault("trim_badge", "")
        entry.setdefault("exterior_color", "")
        entry.setdefault("exterior_hex", "#94a3b8")
        entry.setdefault("accent_hex", "#38bdf8")
        entry.setdefault("interior", "")
        entry.setdefault("seats", 5)
        entry.setdefault("rows", 2)
        entry.setdefault("style", "standard")
        entry.setdefault("wheels", "")
        entry.setdefault("hero_image", "")
        entry.setdefault("prefix", "")
        entry.setdefault("alt_prefix", "")
        out[vid] = entry
    return out


def get_remote_rooms() -> tuple[tuple[str, ...], dict[str, dict[str, str]]]:
    """Return ordered room IDs and room config dicts for the Media Remote / Watch Remote engine.

    Accepts ``_PROFILE_DATA["remote_rooms"]`` as either a list of room dicts or
    a dict keyed by room ID, deduplicating room IDs while preserving input order.

    Returns:
        Two-tuple ``(ordered_room_ids, rooms_dict)`` where ``ordered_room_ids``
        is a ``tuple[str, ...]`` and ``rooms_dict`` maps each room ID to a dict
        of string entity/IP/port fields (plus optional keys such as ``platform``,
        ``tv_ip``, ``soundbar_entity``, ``soundbar_remote``,
        ``soundbar_passthrough_app``, and ``wol_macs`` when present).
    """
    raw = _PROFILE_DATA.get("remote_rooms")
    order: list[str] = []
    rooms: dict[str, dict[str, str]] = {}

    # Normalize both list-based and dict-based room definitions into a single iterable
    if isinstance(raw, list):
        iterable = [r for r in raw if isinstance(r, dict)]
    elif isinstance(raw, dict):
        iterable = [
            {"id": k, **v} for k, v in raw.items() if isinstance(v, dict)
        ]
    else:
        iterable = []

    for r in iterable:
        rid = str(r.get("id") or "").strip()
        # Skip unnamed or duplicate room IDs
        if not rid or rid in rooms:
            continue
        room_cfg: dict[str, str] = {
            "id": rid,
            "name": str(r.get("name") or rid.replace("_", " ").title()),
            "short": str(r.get("short") or r.get("name") or rid.replace("_", " ").title()),
            "tv_entity": str(r.get("tv_entity") or ""),
            "tv_remote": str(r.get("tv_remote") or ""),
            "roku_entity": str(r.get("roku_entity") or ""),
            "roku_remote": str(r.get("roku_remote") or ""),
            "roku_ip": str(r.get("roku_ip") or ""),
            "roku_port": str(r.get("roku_port") or "HDMI-1"),
        }
        # Copy optional hardware/soundbar/WoL attributes only when explicitly configured
        for opt_key in (
            "platform",
            "tv_ip",
            "soundbar_entity",
            "soundbar_remote",
            "soundbar_passthrough_app",
            "wol_macs",
        ):
            if r.get(opt_key):
                room_cfg[opt_key] = str(r[opt_key])
        order.append(rid)
        rooms[rid] = room_cfg

    return tuple(order), rooms


def get_school_profile() -> dict[str, Any]:
    """Return normalized school configuration, bus run metadata, and optional school catalog.

    Falls back to ``env_config.SCHOOL_LAT`` and ``env_config.SCHOOL_LON`` when
    coordinates are omitted from ``_PROFILE_DATA["school"]``.

    Returns:
        Dictionary with keys: ``school_id``, ``school_name``, ``district``,
        ``address``, ``latitude``, ``longitude``, ``students_label``,
        ``am_bus_number``, ``am_stop_name``, ``am_stop_short``,
        ``pm_bus_number``, ``pm_stop_name``, ``pm_stop_short``, and
        ``school_catalog``.
    """
    raw = _PROFILE_DATA.get("school")
    raw = raw if isinstance(raw, dict) else {}
    # Normalize optional multi-school catalog mapping keyed by school ID
    catalog_raw = raw.get("school_catalog")
    catalog: dict[str, dict[str, Any]] = {}
    if isinstance(catalog_raw, dict):
        for k, v in catalog_raw.items():
            if isinstance(v, dict):
                sid = str(v.get("id") or k).strip()
                if sid:
                    catalog[sid] = {"id": sid, **v}

    return {
        "school_id": str(raw.get("school_id") or "").strip(),
        "school_name": str(raw.get("school_name") or "Local School").strip(),
        "district": str(raw.get("district") or "").strip(),
        "address": str(raw.get("address") or "").strip(),
        "latitude": float(raw.get("latitude") or env_config.SCHOOL_LAT or 0.0),
        "longitude": float(raw.get("longitude") or env_config.SCHOOL_LON or 0.0),
        "students_label": str(raw.get("students_label") or "").strip(),
        "am_bus_number": str(raw.get("am_bus_number") or "").strip(),
        "am_stop_name": str(raw.get("am_stop_name") or "").strip(),
        "am_stop_short": str(raw.get("am_stop_short") or "").strip(),
        "pm_bus_number": str(raw.get("pm_bus_number") or "").strip(),
        "pm_stop_name": str(raw.get("pm_stop_name") or "").strip(),
        "pm_stop_short": str(raw.get("pm_stop_short") or "").strip(),
        "school_catalog": catalog,
    }


def get_shopping_profile() -> dict[str, Any]:
    """Return normalized store catalog and shopping user/region defaults.

    Uses ``DEFAULT_GENERIC_STORES`` whenever ``_PROFILE_DATA["shopping"]["stores"]``
    is absent or contains no valid entries, and falls back to ``env_config``
    values for user, kid, and price-region labels.

    Returns:
        Dictionary with keys: ``stores`` (list of ``{id, name, short, color}``),
        ``default_user``, ``default_kid``, and ``price_region``.
    """
    raw = _PROFILE_DATA.get("shopping")
    raw = raw if isinstance(raw, dict) else {}
    stores_raw = raw.get("stores")
    stores: list[dict[str, str]] = []
    if isinstance(stores_raw, list):
        for st in stores_raw:
            # Require at least id and name for a store definition to be usable in the UI
            if isinstance(st, dict) and st.get("id") and st.get("name"):
                stores.append({
                    "id": str(st["id"]).strip(),
                    "name": str(st["name"]).strip(),
                    "short": str(st.get("short") or st["name"]).strip(),
                    "color": str(st.get("color") or "#38bdf8").strip(),
                })
    # Fall back to built-in generic national stores if no custom stores were configured
    if not stores:
        stores = [dict(s) for s in DEFAULT_GENERIC_STORES]

    return {
        "stores": stores,
        "default_user": str(
            raw.get("default_user") or env_config.SHOPPING_DEFAULT_USER or "Home"
        ).strip(),
        "default_kid": str(
            raw.get("default_kid") or env_config.SHOPPING_DEFAULT_KID or "Kid"
        ).strip(),
        "price_region": str(
            raw.get("price_region") or env_config.SHOPPING_PRICE_REGION or "United States"
        ).strip(),
    }


def get_house_profile() -> dict[str, Any]:
    """Return optional custom house topology (floors, rooms, people, appliances, cameras).

    Returns:
        Shallow copy of ``_PROFILE_DATA["house"]`` when it is a dict, otherwise
        an empty dictionary.
    """
    raw = _PROFILE_DATA.get("house")
    return dict(raw) if isinstance(raw, dict) else {}


# ---------------------------------------------------------------------------
# Dashboard Feature Flags
# ---------------------------------------------------------------------------
def get_enabled_dashboard_ids(all_dashboard_ids: Iterable[str]) -> list[str]:
    """Resolve active dashboard IDs after applying ``ENABLED_DASHBOARDS`` / ``DISABLED_DASHBOARDS``.

    Precedence: ``env_config.ENABLED_DASHBOARDS`` overrides profile-level allowlists,
    while denylists from both sources are unioned. Overview (``"lovelace"``) and
    Admin Hub (``"dashboard-admin"``) stay active unless explicitly denylisted.

    Args:
        all_dashboard_ids: Canonical ordered iterable of known dashboard IDs.

    Returns:
        Filtered list of enabled dashboard IDs preserving the original order and
        casing from ``all_dashboard_ids``.
    """
    canonical = [str(d).strip() for d in all_dashboard_ids if str(d).strip()]
    # Env allowlist takes precedence over profile JSON allowlist
    enabled_raw = list(env_config.ENABLED_DASHBOARDS or ())
    if not enabled_raw and isinstance(_PROFILE_DATA.get("enabled_dashboards"), list):
        enabled_raw = [str(d).strip() for d in _PROFILE_DATA["enabled_dashboards"] if str(d).strip()]

    # Union denylists from both .env and profile JSON so either source can hide a dashboard
    disabled_raw = list(env_config.DISABLED_DASHBOARDS or ())
    if isinstance(_PROFILE_DATA.get("disabled_dashboards"), list):
        disabled_raw.extend(
            str(d).strip() for d in _PROFILE_DATA["disabled_dashboards"] if str(d).strip()
        )
    disabled_set = {d.lower() for d in disabled_raw}

    # Apply allowlist mode unless unset or explicitly set to "all"
    if enabled_raw and "all" not in {d.lower() for d in enabled_raw}:
        enabled_set = {d.lower() for d in enabled_raw}
        # Always keep Overview and Admin Hub available unless explicitly disabled
        enabled_set.add("lovelace")
        enabled_set.add("dashboard-admin")
        return [d for d in canonical if d.lower() in enabled_set and d.lower() not in disabled_set]

    return [d for d in canonical if d.lower() not in disabled_set]


def is_dashboard_enabled(dashboard_id: str, all_dashboard_ids: Iterable[str] | None = None) -> bool:
    """Check whether ``dashboard_id`` is enabled under current env and profile feature flags.

    Args:
        dashboard_id: Target dashboard identifier to test (case-insensitive).
        all_dashboard_ids: Optional full catalog of dashboard IDs; defaults to a
            single-item pool containing ``dashboard_id``.

    Returns:
        ``True`` if ``dashboard_id`` is non-empty and survives allowlist/denylist
        filtering, otherwise ``False``.
    """
    did = str(dashboard_id or "").strip().lower()
    if not did:
        return False
    # Ensure the queried ID is present in the candidate pool before evaluating flags
    pool = list(all_dashboard_ids) if all_dashboard_ids is not None else [did]
    if did not in {p.lower() for p in pool}:
        pool.append(did)
    return did in {x.lower() for x in get_enabled_dashboard_ids(pool)}


# ---------------------------------------------------------------------------
# Public Frontend Payload
# ---------------------------------------------------------------------------
def build_public_profile_payload(all_dashboard_ids: Iterable[str] = ()) -> dict[str, Any]:
    """Build the non-secret profile payload served to frontend modules via ``action=hub_profile``.

    Args:
        all_dashboard_ids: Optional iterable of canonical dashboard IDs used to
            compute ``enabled_dashboards`` and ``disabled_dashboards``.

    Returns:
        JSON-serializable dictionary with keys: ``ok``, ``profile_loaded``,
        ``household``, ``env`` (non-secret host/location/station fields),
        ``enabled_dashboards``, ``disabled_dashboards``, ``house``,
        ``remote_rooms_order``, ``remote_rooms``, ``vehicles`` (with ``vin``
        and ``device_id`` stripped), ``school``, and ``shopping``.
    """
    hh = get_household_profile()
    sch = get_school_profile()
    shop = get_shopping_profile()
    order, r_rooms = get_remote_rooms()
    vehs = get_vehicles_meta()
    # Strip sensitive vehicle identifiers before exposing metadata on the unauthenticated endpoint
    public_vehicles = {
        vid: {k: v for k, v in meta.items() if k not in ("vin", "device_id")}
        for vid, meta in vehs.items()
    }
    enabled_ids = get_enabled_dashboard_ids(all_dashboard_ids) if all_dashboard_ids else []
    disabled_ids = (
        [d for d in all_dashboard_ids if d not in enabled_ids] if all_dashboard_ids else []
    )

    return {
        "ok": True,
        "profile_loaded": bool(_PROFILE_LOADED_PATH),
        "household": hh,
        "env": {
            "ha_host": env_config.HA_HOST,
            "ha_url": env_config.HA_URL,
            "timezone": env_config.TIMEZONE,
            "home_lat": env_config.HOME_LAT,
            "home_lon": env_config.HOME_LON,
            "school_lat": env_config.SCHOOL_LAT,
            "school_lon": env_config.SCHOOL_LON,
            "weather_station": env_config.WEATHER_STATION,
            "weather_station_label": env_config.WEATHER_STATION_LABEL,
            "weather_location_label": hh["weather_location_label"],
            "guest_wifi_ssid": env_config.GUEST_WIFI_SSID,
            "main_router_host": env_config.MAIN_ROUTER_HOST,
            "aimesh_node_host": env_config.AIMESH_NODE_HOST,
            "netgear_switch_host": env_config.NETGEAR_SWITCH_HOST,
            "pihole_primary_url": env_config.PIHOLE_PRIMARY_URL,
            "pihole_secondary_url": env_config.PIHOLE_SECONDARY_URL,
            "proxmox_host": env_config.PROXMOX_HOST,
            "proxmox_port": env_config.PROXMOX_PORT,
            "sonarqube_url": env_config.SONARQUBE_URL,
            "game_server_host": env_config.GAME_SERVER_HOST,
            "game_server_agent_url": env_config.GAME_SERVER_AGENT_URL,
        },
        "enabled_dashboards": enabled_ids,
        "disabled_dashboards": disabled_ids,
        "house": get_house_profile(),
        "remote_rooms_order": list(order),
        "remote_rooms": r_rooms,
        "vehicles": public_vehicles,
        "school": sch,
        "shopping": shop,
    }


# Eagerly load profile JSON on import so downstream modules see configured defaults immediately
reload_profile()
