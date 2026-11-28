"""Centralized .env configuration loader for Home Hub.

Foundation layer (Layer 1) of the backend DAG (``env_config`` -> ``secrets_config`` ->
``profile_config`` -> ``shared`` -> ``helpers`` -> ``connections`` -> domain orchestrators).
Uses pure Python stdlib with zero Home Assistant or aiohttp dependencies.

Reads non-secret ``key=value`` settings from Home Assistant's ``/config/.env`` (or the path
in ``HOME_HUB_ENV_PATH``) with typed getters and safe fallbacks so hosts, ports, device
addresses, and location coordinates are never hardcoded across connectors or domain modules.
All credentials belong strictly in ``/config/secrets.yaml`` via ``secrets_config.py``.
Calling ``reload_env()`` (triggered automatically on ``?reload=1``) picks up edits to
``/config/.env`` live without restarting Home Assistant.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Iterable

# In-memory cache of key/value pairs parsed from the active .env file and its resolved path
_ENV_VALUES: dict[str, str] = {}
_ENV_LOADED_PATH: str = ""


# ---------------------------------------------------------------------------
# File Discovery & .env Parsing
# ---------------------------------------------------------------------------
def _candidate_env_paths() -> list[Path]:
    """Return ordered candidate filesystem paths for locating the active ``.env`` file.

    Search precedence:
      1. ``HOME_HUB_ENV_PATH`` process environment variable override (when non-empty).
      2. Home Assistant OS standard path ``/config/.env``.
      3. Two levels above this module (``<config>/.env`` for custom_components layouts).

    Returns:
        Ordered list of ``Path`` candidates to probe for an existing file.
    """
    paths: list[Path] = []
    override = os.environ.get("HOME_HUB_ENV_PATH", "").strip()
    if override:
        paths.append(Path(override))
    # Inside Home Assistant OS container: /config/.env
    paths.append(Path("/config/.env"))
    # Relative to custom_components/home_hub/env_config.py -> <config>/.env
    try:
        paths.append(Path(__file__).resolve().parents[2] / ".env")
    except Exception:
        pass
    return paths


def _parse_env_file(path: Path) -> dict[str, str]:
    """Parse a dotenv file into key-to-value pairs, stripping BOMs, quotes, and inline comments.

    Args:
        path: Filesystem path to the ``.env`` file to read.

    Returns:
        Dictionary mapping stripped setting names to their parsed string values,
        or an empty dict if the file cannot be read.
    """
    parsed: dict[str, str] = {}
    try:
        # utf-8-sig handles files saved with a UTF-8 BOM on Windows editors
        raw_text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return parsed
    for raw_line in raw_text.splitlines():
        line = raw_line.strip()
        # Skip blank lines, full-line comments, and non-assignment lines
        if not line or line.startswith("#") or "=" not in line:
            continue
        # Support shell-style "export KEY=VALUE" syntax
        if line.startswith("export "):
            line = line[7:].strip()
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not key:
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            # Unwrap matching single or double quotes while preserving literal content inside
            val = val[1:-1]
        elif " #" in val:
            # Strip trailing inline comments only for unquoted values so quoted '#' survives
            val = val.split(" #", 1)[0].strip()
        parsed[key] = val
    return parsed


def reload_env() -> dict[str, str]:
    """Re-read ``/config/.env`` from disk and refresh all module-level specification constants.

    Returns:
        Shallow copy of the newly loaded ``_ENV_VALUES`` mapping (empty dict if
        no candidate ``.env`` file exists).

    Notes:
        Updates module globals ``_ENV_VALUES`` and ``_ENV_LOADED_PATH``, then
        invokes ``_refresh_constants()`` so importers reading module attributes
        immediately see updated values after a ``?reload=1`` cycle.
    """
    global _ENV_VALUES, _ENV_LOADED_PATH
    loaded: dict[str, str] = {}
    loaded_path = ""
    # Stop at the first existing candidate according to _candidate_env_paths() precedence
    for candidate in _candidate_env_paths():
        if candidate.is_file():
            loaded = _parse_env_file(candidate)
            loaded_path = str(candidate)
            break
    _ENV_VALUES = loaded
    _ENV_LOADED_PATH = loaded_path
    _refresh_constants()
    return dict(_ENV_VALUES)


# ---------------------------------------------------------------------------
# Typed Environment Getters
# ---------------------------------------------------------------------------
def env_str(key: str, default: str = "") -> str:
    """Return a string setting from ``.env``, falling back to process env then ``default``.

    Args:
        key: Environment variable name to look up.
        default: Fallback string returned when ``key`` is missing or empty in both sources.

    Returns:
        Resolved string value according to precedence:
        ``_ENV_VALUES[key]`` -> ``os.environ[key]`` -> ``default``.
    """
    # File values take precedence over process env so live .env edits override boot env vars
    val = _ENV_VALUES.get(key)
    if val is not None and val != "":
        return val
    os_val = os.environ.get(key)
    if os_val is not None and os_val != "":
        return os_val
    return default


def env_int(key: str, default: int) -> int:
    """Return an integer setting from env, or ``default`` if unset or unparseable.

    Args:
        key: Environment variable name to look up.
        default: Fallback integer returned when the value is absent or not a valid base-10 int.

    Returns:
        Parsed ``int`` value or ``default``.
    """
    raw = env_str(key, "")
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def env_float(key: str, default: float) -> float:
    """Return a floating-point setting from env, or ``default`` if unset or unparseable.

    Args:
        key: Environment variable name to look up.
        default: Fallback float returned when the value is absent or not parseable as float.

    Returns:
        Parsed ``float`` value or ``default``.
    """
    raw = env_str(key, "")
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def env_list(key: str, default: Iterable[str] = ()) -> list[str]:
    """Parse a comma-separated env setting into non-empty stripped strings.

    Args:
        key: Environment variable name containing comma-delimited entries.
        default: Fallback iterable converted to a ``list[str]`` when ``key`` is unset/empty.

    Returns:
        List of trimmed non-empty string tokens, or ``list(default)`` when unset.
    """
    raw = env_str(key, "")
    if not raw:
        return list(default)
    return [part.strip() for part in raw.split(",") if part.strip()]


def env_int_list(key: str, default: Iterable[int] = ()) -> list[int]:
    """Parse a comma-separated env setting into ints, skipping invalid tokens and falling back if empty.

    Args:
        key: Environment variable name containing comma-delimited integers.
        default: Fallback iterable converted to ``list[int]`` when unset or no valid ints parse.

    Returns:
        List of parsed integers, or ``list(default)`` when no valid tokens are found.
    """
    raw = env_str(key, "")
    if not raw:
        return list(default)
    out: list[int] = []
    for part in raw.split(","):
        p = part.strip()
        if not p:
            continue
        try:
            out.append(int(p))
        except ValueError:
            # Skip malformed tokens instead of aborting the entire list
            continue
    return out or list(default)


# ---------------------------------------------------------------------------
# Typed Specification Constants (populated by reload_env() at import & reload)
# ---------------------------------------------------------------------------
# Core Home Assistant, Household & Dashboard Defaults
HA_URL: str = ""
HA_HOST: str = ""
LAN_SUBNET_PREFIX: str = ""
LAN_BROADCAST_IP: str = ""
TIMEZONE: str = "UTC"
HOME_LABEL: str = "Home"
HOME_ADDRESS_LABEL: str = "Home"
WEATHER_LOCATION_LABEL: str = "Home"
GUEST_WIFI_SSID: str = "GuestWiFi"
PRIMARY_CALENDAR_ENTITY: str = ""
SCHOOL_CALENDAR_ENTITY: str = "calendar.school"
NOTIFY_SERVICES: list[str] = []
PRIMARY_NOTIFY_SERVICE: str = ""
NOTIFY_TARGET_LABEL: str = "Mobile Device"
ENABLED_DASHBOARDS: list[str] = []
DISABLED_DASHBOARDS: list[str] = []
PRIVACY_AREA_PLACES: list[str] = []
SHOPPING_PRICE_REGION: str = "United States"
SHOPPING_DEFAULT_USER: str = "Home"
SHOPPING_DEFAULT_KID: str = "Kid"

# Network Infrastructure & Virtualization Hosts
MAIN_ROUTER_HOST: str = ""
MAIN_ROUTER_HTTPS_PORT: int = 8443
MAIN_ROUTER_SSH_PORTS: list[int] = []
AIMESH_NODE_HOST: str = ""
NETGEAR_SWITCH_HOST: str = ""
PIHOLE_PRIMARY_URL: str = ""
PIHOLE_SECONDARY_URL: str = ""
PROXMOX_HOST: str = ""
PROXMOX_PORT: int = 8006
TAILSCALE_HOST: str = ""
TAILSCALE_TELEMETRY_PORT: int = 9129
TAILSCALE_TELEMETRY_URL: str = ""

# Media Players, TVs & Cast Devices
ROKU_MASTER_IP: str = ""
ROKU_FAMILY_IP: str = ""
ROKU_PLAYROOM_IP: str = ""
ROKU_GUEST_IP: str = ""
WEBOS_BASEMENT_IP: str = ""
WEBOS_BASEMENT_MAC: str = ""
WEBOS_BASEMENT_WOL_MACS: list[str] = []
VIZIO_DEFAULT_PORT: int = 7345
CAST_SPEAKER_IPS: list[str] = []

# Companion Services, Weather & Geolocation Coordinates
MEALIE_DEFAULT_HOST: str = ""
SEC_SCANNER_URL: str = ""
SONARQUBE_URL: str = ""
SONARQUBE_RUNNER_URL: str = ""
GAME_SERVER_HOST: str = ""
GAME_SERVER_AGENT_URL: str = ""
GAME_SERVER_PROXMOX_VMID: int = 0
WEATHER_STATION: str = ""
WEATHER_STATION_LABEL: str = ""
HOME_LAT: float = 0.0
HOME_LON: float = 0.0
SCHOOL_LAT: float = 0.0
SCHOOL_LON: float = 0.0


# ---------------------------------------------------------------------------
# Constant Hydration & Module Initialization
# ---------------------------------------------------------------------------
def _refresh_constants() -> None:
    """Recompute all module-level typed constants from the currently loaded env map.

    Returns:
        ``None``. Mutates all exported uppercase module constants in place using
        typed getters and derived URL/label fallbacks (e.g., building ``HA_URL``
        from ``HA_HOST``, ``TAILSCALE_TELEMETRY_URL`` from ``TAILSCALE_HOST``,
        and normalizing MAC addresses and weather station codes).
    """
    global HA_URL, HA_HOST, LAN_SUBNET_PREFIX, LAN_BROADCAST_IP, TIMEZONE
    global HOME_LABEL, HOME_ADDRESS_LABEL, WEATHER_LOCATION_LABEL, GUEST_WIFI_SSID
    global PRIMARY_CALENDAR_ENTITY, SCHOOL_CALENDAR_ENTITY
    global NOTIFY_SERVICES, PRIMARY_NOTIFY_SERVICE, NOTIFY_TARGET_LABEL
    global ENABLED_DASHBOARDS, DISABLED_DASHBOARDS, PRIVACY_AREA_PLACES
    global SHOPPING_PRICE_REGION, SHOPPING_DEFAULT_USER, SHOPPING_DEFAULT_KID
    global MAIN_ROUTER_HOST, MAIN_ROUTER_HTTPS_PORT, MAIN_ROUTER_SSH_PORTS
    global AIMESH_NODE_HOST, NETGEAR_SWITCH_HOST
    global PIHOLE_PRIMARY_URL, PIHOLE_SECONDARY_URL
    global PROXMOX_HOST, PROXMOX_PORT
    global TAILSCALE_HOST, TAILSCALE_TELEMETRY_PORT, TAILSCALE_TELEMETRY_URL
    global ROKU_MASTER_IP, ROKU_FAMILY_IP, ROKU_PLAYROOM_IP, ROKU_GUEST_IP
    global WEBOS_BASEMENT_IP, WEBOS_BASEMENT_MAC, WEBOS_BASEMENT_WOL_MACS, VIZIO_DEFAULT_PORT, CAST_SPEAKER_IPS
    global MEALIE_DEFAULT_HOST, SEC_SCANNER_URL, SONARQUBE_URL, SONARQUBE_RUNNER_URL, GAME_SERVER_HOST, GAME_SERVER_AGENT_URL, GAME_SERVER_PROXMOX_VMID, WEATHER_STATION, WEATHER_STATION_LABEL
    global HOME_LAT, HOME_LON, SCHOOL_LAT, SCHOOL_LON

    # Core Home Assistant endpoint, LAN addressing, household labels, and notification defaults
    HA_HOST = env_str("HA_HOST", "127.0.0.1")
    HA_URL = env_str("HA_URL", f"http://{HA_HOST}:8123").rstrip("/")
    LAN_SUBNET_PREFIX = env_str("LAN_SUBNET_PREFIX", "192.168.1.")
    LAN_BROADCAST_IP = env_str("LAN_BROADCAST_IP", "192.168.1.255")
    TIMEZONE = env_str("TIMEZONE", "UTC")
    HOME_LABEL = env_str("HOME_LABEL", "Home")
    HOME_ADDRESS_LABEL = env_str("HOME_ADDRESS_LABEL", HOME_LABEL)
    WEATHER_LOCATION_LABEL = env_str("WEATHER_LOCATION_LABEL", HOME_LABEL)
    GUEST_WIFI_SSID = env_str("GUEST_WIFI_SSID", "GuestWiFi")
    PRIMARY_CALENDAR_ENTITY = env_str("PRIMARY_CALENDAR_ENTITY", "")
    SCHOOL_CALENDAR_ENTITY = env_str("SCHOOL_CALENDAR_ENTITY", "calendar.school")
    NOTIFY_SERVICES = env_list("NOTIFY_SERVICES", ())
    PRIMARY_NOTIFY_SERVICE = env_str(
        "PRIMARY_NOTIFY_SERVICE",
        NOTIFY_SERVICES[0] if NOTIFY_SERVICES else "",
    )
    NOTIFY_TARGET_LABEL = env_str("NOTIFY_TARGET_LABEL", "Mobile Device")
    ENABLED_DASHBOARDS = env_list("ENABLED_DASHBOARDS", ())
    DISABLED_DASHBOARDS = env_list("DISABLED_DASHBOARDS", ())
    PRIVACY_AREA_PLACES = env_list("PRIVACY_AREA_PLACES", ())
    SHOPPING_PRICE_REGION = env_str("SHOPPING_PRICE_REGION", "United States")
    SHOPPING_DEFAULT_USER = env_str("SHOPPING_DEFAULT_USER", "Home")
    SHOPPING_DEFAULT_KID = env_str("SHOPPING_DEFAULT_KID", "Kid")

    # Network infrastructure, DNS, virtualization, and Tailscale telemetry endpoints
    MAIN_ROUTER_HOST = env_str("MAIN_ROUTER_HOST", "192.168.1.1")
    MAIN_ROUTER_HTTPS_PORT = env_int("MAIN_ROUTER_HTTPS_PORT", 8443)
    MAIN_ROUTER_SSH_PORTS = env_int_list("MAIN_ROUTER_SSH_PORTS", (22,))
    AIMESH_NODE_HOST = env_str("AIMESH_NODE_HOST", "")
    NETGEAR_SWITCH_HOST = env_str("NETGEAR_SWITCH_HOST", "")
    PIHOLE_PRIMARY_URL = env_str("PIHOLE_PRIMARY_URL", "").rstrip("/")
    PIHOLE_SECONDARY_URL = env_str("PIHOLE_SECONDARY_URL", "").rstrip("/")
    PROXMOX_HOST = env_str("PROXMOX_HOST", "")
    PROXMOX_PORT = env_int("PROXMOX_PORT", 8006)
    TAILSCALE_HOST = env_str("TAILSCALE_HOST", "")
    TAILSCALE_TELEMETRY_PORT = env_int("TAILSCALE_TELEMETRY_PORT", 9129)
    TAILSCALE_TELEMETRY_URL = env_str(
        "TAILSCALE_TELEMETRY_URL",
        f"http://{TAILSCALE_HOST}:{TAILSCALE_TELEMETRY_PORT}/status.json" if TAILSCALE_HOST else "",
    )

    # Media devices, TVs, Wake-on-LAN MACs (normalized lowercase), and Cast speakers
    ROKU_MASTER_IP = env_str("ROKU_MASTER_IP", "")
    ROKU_FAMILY_IP = env_str("ROKU_FAMILY_IP", "")
    ROKU_PLAYROOM_IP = env_str("ROKU_PLAYROOM_IP", "")
    ROKU_GUEST_IP = env_str("ROKU_GUEST_IP", "")
    WEBOS_BASEMENT_IP = env_str("WEBOS_BASEMENT_IP", "")
    WEBOS_BASEMENT_MAC = env_str("WEBOS_BASEMENT_MAC", "").lower()
    WEBOS_BASEMENT_WOL_MACS = [
        m.lower()
        for m in env_list(
            "WEBOS_BASEMENT_WOL_MACS",
            (WEBOS_BASEMENT_MAC,) if WEBOS_BASEMENT_MAC else (),
        )
    ]
    VIZIO_DEFAULT_PORT = env_int("VIZIO_DEFAULT_PORT", 7345)
    CAST_SPEAKER_IPS = env_list("CAST_SPEAKER_IPS", ())

    # Companion services, weather station formatting, and home/school coordinates
    MEALIE_DEFAULT_HOST = env_str("MEALIE_DEFAULT_HOST", "").rstrip("/")
    SEC_SCANNER_URL = env_str("SEC_SCANNER_URL", "").rstrip("/")
    SONARQUBE_URL = env_str("SONARQUBE_URL", "").rstrip("/")
    SONARQUBE_RUNNER_URL = env_str("SONARQUBE_RUNNER_URL", "").rstrip("/")
    GAME_SERVER_HOST = env_str("GAME_SERVER_HOST", "")
    GAME_SERVER_AGENT_URL = env_str(
        "GAME_SERVER_AGENT_URL",
        f"http://{GAME_SERVER_HOST}:9147" if GAME_SERVER_HOST else "",
    ).rstrip("/")
    GAME_SERVER_PROXMOX_VMID = env_int("GAME_SERVER_PROXMOX_VMID", 0)
    WEATHER_STATION = env_str("WEATHER_STATION", "").upper()
    WEATHER_STATION_LABEL = env_str(
        "WEATHER_STATION_LABEL",
        f"NWS ({WEATHER_STATION})" if WEATHER_STATION else "Local Forecast",
    )
    HOME_LAT = env_float("HOME_LAT", 0.0)
    HOME_LON = env_float("HOME_LON", 0.0)
    SCHOOL_LAT = env_float("SCHOOL_LAT", 0.0)
    SCHOOL_LON = env_float("SCHOOL_LON", 0.0)


# Eagerly hydrate typed constants on import so downstream layers read live values immediately
reload_env()
