"""Pure validation, normalization, and KPI helpers for the Game Servers Hub.

Pure, side-effect-free stdlib module (zero Home Assistant or ``aiohttp`` imports)
covering identifier/path/URL validation, game and 1-click auto-provision payload
checks, port conflict resolution, game-server agent status normalizers, and
fleet-level KPI aggregation.
"""

from __future__ import annotations

import json
import re
from typing import Any

# --- Constants & Validation Patterns ---
# Allowed lifecycle actions, transport protocols, and 1-click provision strategies.
VALID_GAME_ACTIONS: tuple[str, ...] = ("start", "stop", "restart", "update", "backup")
VALID_PROTOCOLS: tuple[str, ...] = ("UDP", "TCP", "TCP/UDP")
VALID_PROVISION_METHODS: tuple[str, ...] = ("steamcmd_linux", "paper_mc", "factorio_headless", "terraria_dedicated", "docker")

# Strict identifier & safety regexes enforced before forwarding configs to the host agent:
#   - _GAME_ID_RE: Lowercase slug (1-48 chars) starting with alnum.
#   - _SERVICE_RE: Systemd unit filename ending with ".service".
#   - _USER_RE: POSIX Linux login username (1-32 chars).
#   - _APP_ID_RE: Numeric SteamCMD App ID (1-12 digits).
#   - _JOB_ID_RE: Agent background job ID token (3-96 safe chars).
#   - _SAFE_URL_RE: HTTP(S) URL with no whitespace.
#   - _DOCKER_IMG_RE: Lowercase OCI image repository with optional ":tag".
_GAME_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_SERVICE_RE = re.compile(r"^[A-Za-z0-9@_.-]{1,128}\.service$")
_USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
_APP_ID_RE = re.compile(r"^\d{1,12}$")
_JOB_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{3,96}$")
_SAFE_URL_RE = re.compile(r"^https?://[A-Za-z0-9._:\[\]-]+(?:/[^\s]*)?$")
_DOCKER_IMG_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{1,120}(?::[A-Za-z0-9._-]{1,40})?$")

__all__ = [
    "VALID_GAME_ACTIONS",
    "VALID_PROTOCOLS",
    "VALID_PROVISION_METHODS",
    "detect_port_conflict",
    "extract_agent_error",
    "find_next_free_port",
    "format_connect_address",
    "is_valid_game_action",
    "is_valid_game_id",
    "is_valid_job_id",
    "is_valid_world_id",
    "normalize_backup_status",
    "normalize_game_item",
    "normalize_games_status",
    "normalize_host_metrics",
    "normalize_job_item",
    "sanitize_agent_url",
    "sanitize_game_id",
    "summarize_fleet_kpis",
    "validate_create_world_payload",
    "validate_game_payload",
    "validate_provision_payload",
]


# --- Identifier, URL & Path Validators ---


def sanitize_game_id(raw: Any) -> str:
    """Convert a display name or raw ID into a safe lowercase slug.

    Replaces disallowed character runs with ``-``, trims leading/trailing ``-``
    and ``_``, and caps length at 48 characters.

    Args:
        raw: Candidate game display name or identifier.

    Returns:
        Sanitized lowercase slug (possibly ``""`` if no valid characters remain).
    """
    text = str(raw or "").strip().lower()
    text = re.sub(r"[^a-z0-9_-]+", "-", text).strip("-_")
    return text[:48]


def is_valid_game_id(raw: Any) -> bool:
    """Return True if ``raw`` matches the canonical lowercase game ID slug pattern.

    Args:
        raw: Candidate game identifier.

    Returns:
        True when trimmed lowercase ``raw`` matches ``^[a-z0-9][a-z0-9_-]{0,47}$``.
    """
    return bool(_GAME_ID_RE.match(str(raw or "").strip().lower()))


def is_valid_game_action(raw: Any) -> bool:
    """Return True if ``raw`` is an allowed lifecycle action.

    Args:
        raw: Candidate action name (case-insensitive).

    Returns:
        True when ``raw`` is one of ``VALID_GAME_ACTIONS``
        (``start``, ``stop``, ``restart``, ``update``, ``backup``).
    """
    return str(raw or "").strip().lower() in VALID_GAME_ACTIONS


def is_valid_job_id(raw: Any) -> bool:
    """Return True if ``raw`` matches the agent's safe background job identifier format.

    Args:
        raw: Candidate job ID string.

    Returns:
        True when trimmed ``raw`` matches ``^[A-Za-z0-9._:-]{3,96}$``.
    """
    return bool(_JOB_ID_RE.match(str(raw or "").strip()))


def is_valid_world_id(raw: Any) -> bool:
    """Return True if ``raw`` is a safe lowercase world preset identifier.

    Args:
        raw: Candidate world identifier.

    Returns:
        True when trimmed lowercase ``raw`` matches ``_GAME_ID_RE``.
    """
    return bool(_GAME_ID_RE.match(str(raw or "").strip().lower()))


def sanitize_agent_url(raw: Any) -> tuple[bool, str, str]:
    """Validate and normalize a local LAN game-server agent URL.

    Strips whitespace and trailing slashes, then enforces ``http://`` or
    ``https://`` with no embedded whitespace.

    Args:
        raw: Candidate agent base URL.

    Returns:
        3-tuple ``(ok, normalized_url, error_message)``.
    """
    url = str(raw or "").strip().rstrip("/")
    if not url:
        return False, "", "Agent URL is required"
    if not _SAFE_URL_RE.match(url):
        return False, "", "Agent URL must start with http:// or https:// and contain no spaces"
    return True, url, ""


def _is_clean_abs_path(val: str) -> bool:
    """Return True for empty optional paths or absolute POSIX paths without NUL or ``..`` traversal.

    Args:
        val: Candidate filesystem path string.

    Returns:
        True if empty, or starts with ``/``, contains no NUL byte, and has no
        ``".."`` path component.
    """
    if not val:
        return True
    if not val.startswith("/") or "\x00" in val:
        return False
    parts = [p for p in val.split("/") if p]
    return ".." not in parts


# --- Game Configuration Payload Validation ---


def validate_game_payload(raw: Any) -> tuple[bool, dict[str, Any] | None, str]:
    """Validate and normalize a create/update game server payload.

    Derives ``id`` from ``name`` when omitted, auto-appends ``.service`` to
    systemd unit names, verifies POSIX paths, Linux user, Steam App ID, TCP/UDP
    port bounds (``0..65535``), and clamps backup freshness hours to ``[0.5, 168.0]``.

    Args:
        raw: Candidate JSON object describing a managed game server.

    Returns:
        3-tuple ``(ok, cleaned_dict, error_message)``. When ``ok`` is True,
        ``cleaned_dict`` contains the normalized agent configuration keys and
        ``error_message`` is ``""``.
    """
    if not isinstance(raw, dict):
        return False, None, "Game configuration must be a JSON object"

    # Fall back to slugified display name when caller omits an explicit ID.
    raw_id = str(raw.get("id") or "").strip().lower()
    name = str(raw.get("name") or "").strip()[:80]
    gid = raw_id or sanitize_game_id(name)
    if not is_valid_game_id(gid):
        return False, None, "Game ID must start with a letter or digit (lowercase, -, _)"
    if not name:
        name = gid

    icon = str(raw.get("icon") or "🎮").strip()[:8] or "🎮"
    # Normalize short unit names (e.g. "valheim") by appending ".service".
    service = str(raw.get("service") or "").strip()
    if service and not service.endswith(".service"):
        service = f"{service}.service"
    if not _SERVICE_RE.match(service):
        return False, None, "Systemd service name is required (e.g. dragonwilds.service)"

    user = str(raw.get("user") or "").strip()
    if user and not _USER_RE.match(user):
        return False, None, "Linux username contains invalid characters"

    install_dir = str(raw.get("install_dir") or "").strip()
    if install_dir and not _is_clean_abs_path(install_dir):
        return False, None, "Install directory must be a valid absolute Linux path"

    steam_app_id = str(raw.get("steam_app_id") or "").strip()
    if steam_app_id and not _APP_ID_RE.match(steam_app_id):
        return False, None, "Steam App ID must be numeric"

    update_script = str(raw.get("update_script") or "").strip()
    if update_script and not _is_clean_abs_path(update_script):
        return False, None, "Update script must be a valid absolute Linux path"

    backup_script = str(raw.get("backup_script") or "").strip()
    if backup_script and not _is_clean_abs_path(backup_script):
        return False, None, "Backup script must be a valid absolute Linux path"

    backup_dir = str(raw.get("backup_dir") or "").strip()
    if backup_dir and not _is_clean_abs_path(backup_dir):
        return False, None, "Backup directory must be a valid absolute Linux path"

    backup_mount = str(raw.get("backup_mount_expected") or "").strip()
    if backup_mount and not _is_clean_abs_path(backup_mount):
        return False, None, "Expected backup mount must be a valid absolute Linux path"

    try:
        port = int(raw.get("port") or 0)
    except (TypeError, ValueError):
        return False, None, "Port must be an integer between 0 and 65535"
    if port < 0 or port > 65535:
        return False, None, "Port must be between 0 and 65535"

    protocol = str(raw.get("protocol") or "UDP").strip().upper()
    if protocol not in VALID_PROTOCOLS:
        protocol = "UDP"

    try:
        max_age_h = float(raw.get("backup_max_age_hours") or 5.0)
    except (TypeError, ValueError):
        max_age_h = 5.0
    # Clamp freshness threshold between 30 minutes and 7 days.
    max_age_h = round(max(0.5, min(168.0, max_age_h)), 1)

    cron_pattern = str(raw.get("backup_cron_pattern") or "").strip()[:80]
    notes = str(raw.get("notes") or "").strip()[:240]
    # Lobby-joined titles (e.g. dragonwilds) omit the copyable IP:port badge by default.
    default_show_connect = (gid != "dragonwilds") and (port > 0)
    show_connect = bool(raw.get("show_connect")) if "show_connect" in raw else default_show_connect

    return True, {
        "id": gid,
        "name": name,
        "icon": icon,
        "service": service,
        "user": user,
        "install_dir": install_dir,
        "steam_app_id": steam_app_id,
        "steam_validate": bool(raw.get("steam_validate", True)),
        "update_script": update_script,
        "port": port,
        "protocol": protocol,
        "show_connect": show_connect,
        "backup_script": backup_script,
        "backup_dir": backup_dir,
        "backup_mount_expected": backup_mount,
        "backup_max_age_hours": max_age_h,
        "backup_cron_pattern": cron_pattern,
        "notes": notes,
    }, ""


# --- Error Formatting & Type Coercion Helpers ---


def extract_agent_error(status_code: int, body_text: str) -> str:
    """Extract a clean human-readable error message from an agent HTTP failure.

    Attempts to parse ``body_text`` as JSON and read ``error``, ``detail``, or
    ``message`` before falling back to a truncated plain-text or status-only string.

    Args:
        status_code: HTTP response status code returned by the host agent.
        body_text: Raw HTTP response body text.

    Returns:
        Concise error message string capped to safe UI length.
    """
    raw = str(body_text or "").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                msg = parsed.get("error") or parsed.get("detail") or parsed.get("message")
                if msg:
                    return str(msg)[:240]
        except Exception:
            pass
        return f"HTTP {status_code}: {raw[:180]}"
    return f"Game server agent returned HTTP {status_code}"


def format_connect_address(host: str, port: int | str | None) -> str:
    """Format a player-facing ``host:port`` string (or bare host when ``port <= 0``).

    Args:
        host: Hostname or IP address string of the game server host.
        port: Optional numeric port (int, numeric string, or None).

    Returns:
        Formatted ``"<host>:<port>"`` string, bare ``"<host>"`` if port is non-positive
        or unparseable, or ``""`` if ``host`` is empty.
    """
    clean_host = str(host or "").strip()
    try:
        p = int(port or 0)
    except (TypeError, ValueError):
        p = 0
    if not clean_host:
        return ""
    return f"{clean_host}:{p}" if p > 0 else clean_host


def _safe_float(val: Any, default: float | None = None) -> float | None:
    """Convert ``val`` to float, returning ``default`` for empty or unparseable values.

    Args:
        val: Raw value to parse.
        default: Fallback returned when ``val`` is None, ``""``, or non-numeric.

    Returns:
        Parsed float or ``default``.
    """
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    """Convert ``val`` to int, returning ``default`` for empty or unparseable values.

    Args:
        val: Raw value to parse.
        default: Fallback returned when ``val`` is None, ``""``, or non-integer.

    Returns:
        Parsed int or ``default``.
    """
    if val is None or val == "":
        return default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


# --- Agent Telemetry & Status Normalizers ---


def normalize_job_item(raw: Any) -> dict[str, Any]:
    """Normalize an asynchronous agent job record (update/backup/provision) into a stable schema.

    Args:
        raw: Raw job dictionary from the host agent (non-dicts yield ``{}``).

    Returns:
        Normalized job dict with keys ``job_id``, ``game_id``, ``game_name``,
        ``action``, ``status``, ``created_at``, ``started_at``, ``completed_at``,
        ``duration_sec``, ``exit_code``, ``error``, and ``log_tail``.
    """
    if not isinstance(raw, dict):
        return {}
    return {
        "job_id": str(raw.get("job_id") or "").strip(),
        "game_id": str(raw.get("game_id") or "").strip(),
        "game_name": str(raw.get("game_name") or raw.get("game_id") or "").strip(),
        "action": str(raw.get("action") or "").strip().lower(),
        "status": str(raw.get("status") or "unknown").strip().lower(),
        "created_at": str(raw.get("created_at") or ""),
        "started_at": str(raw.get("started_at") or ""),
        "completed_at": str(raw.get("completed_at") or ""),
        "duration_sec": _safe_float(raw.get("duration_sec")),
        "exit_code": raw.get("exit_code") if isinstance(raw.get("exit_code"), int) else None,
        "error": str(raw.get("error") or ""),
        "log_tail": str(raw.get("log_tail") or ""),
    }


def normalize_backup_status(raw: Any) -> dict[str, Any]:
    """Normalize a game's backup mount, freshness, cron, and recent-archive metadata.

    Args:
        raw: Raw ``backup`` status dict from the host agent. Non-dicts return a
            safe unconfigured default dictionary.

    Returns:
        Normalized backup dict including mount health (``mount_ok``, ``mount_warning``),
        freshness (``stale``, ``newest_age_hours``, ``max_age_hours``), cron info,
        and sanitized ``recent_files`` entries.
    """
    if not isinstance(raw, dict):
        return {
            "configured": False,
            "mount_ok": True,
            "mount_warning": "",
            "stale": False,
            "count": 0,
            "total_size_mb": 0.0,
            "newest_file": "",
            "newest_mtime_iso": "",
            "newest_age_hours": None,
            "max_age_hours": 5.0,
            "cron_configured": False,
            "cron_owner": "",
            "cron_line": "",
            "recent_files": [],
        }
    recent_in = raw.get("recent_files")
    recent_out: list[dict[str, Any]] = []
    if isinstance(recent_in, list):
        for it in recent_in:
            if not isinstance(it, dict):
                continue
            recent_out.append({
                "name": str(it.get("name") or ""),
                "size_mb": round(_safe_float(it.get("size_mb"), 0.0) or 0.0, 2),
                "mtime_iso": str(it.get("mtime_iso") or ""),
                "age_hours": _safe_float(it.get("age_hours")),
            })
    return {
        "configured": bool(raw.get("configured")),
        "backup_dir": str(raw.get("backup_dir") or ""),
        "backup_script": str(raw.get("backup_script") or ""),
        "script_exists": bool(raw.get("script_exists")),
        "dir_exists": bool(raw.get("dir_exists")),
        "mount_expected": str(raw.get("mount_expected") or ""),
        "mount_ok": bool(raw.get("mount_ok", True)),
        "mount_device": str(raw.get("mount_device") or ""),
        "mount_point": str(raw.get("mount_point") or ""),
        "mount_warning": str(raw.get("mount_warning") or ""),
        "count": _safe_int(raw.get("count"), 0),
        "total_size_mb": round(_safe_float(raw.get("total_size_mb"), 0.0) or 0.0, 2),
        "newest_file": str(raw.get("newest_file") or ""),
        "newest_mtime_iso": str(raw.get("newest_mtime_iso") or ""),
        "newest_age_hours": _safe_float(raw.get("newest_age_hours")),
        "max_age_hours": _safe_float(raw.get("max_age_hours"), 5.0) or 5.0,
        "stale": bool(raw.get("stale")),
        "cron_configured": bool(raw.get("cron_configured")),
        "cron_owner": str(raw.get("cron_owner") or ""),
        "cron_line": str(raw.get("cron_line") or ""),
        "recent_files": recent_out,
    }


def normalize_game_item(raw: Any, default_host: str = "") -> dict[str, Any]:
    """Normalize a single game server entry including systemd unit state, backups, worlds, and active job.

    Args:
        raw: Raw game dict from the host agent ``/status`` response (non-dicts yield ``{}``).
        default_host: Hostname or LAN IP used to build ``connect_address``.

    Returns:
        Normalized game dict with config fields, ``connect_address``, ``can_update``
        capability flag, nested ``systemd``, ``backup``, ``worlds``, and optional
        ``active_job``.
    """
    if not isinstance(raw, dict):
        return {}
    sd_raw = raw.get("systemd") if isinstance(raw.get("systemd"), dict) else {}
    active_job_raw = raw.get("active_job")
    active_job = normalize_job_item(active_job_raw) if isinstance(active_job_raw, dict) and active_job_raw.get("job_id") else None
    port = _safe_int(raw.get("port"), 0)
    gid = str(raw.get("id") or "").strip().lower()
    # Lobby-joined titles default to hiding the copyable IP:port badge unless overridden.
    default_show_connect = (gid != "dragonwilds") and (port > 0)
    show_connect = bool(raw.get("show_connect")) if "show_connect" in raw else default_show_connect
    backup = normalize_backup_status(raw.get("backup"))
    # Normalize optional multi-world preset list (e.g. Terraria / Necesse worlds).
    worlds_raw = raw.get("worlds") if isinstance(raw.get("worlds"), dict) else {}
    world_items_in = worlds_raw.get("items") if isinstance(worlds_raw.get("items"), list) else []
    world_items: list[dict[str, str]] = []
    for wi in world_items_in:
        if not isinstance(wi, dict):
            continue
        wid = str(wi.get("id") or "").strip().lower()
        if not wid:
            continue
        world_items.append({
            "id": wid,
            "label": str(wi.get("label") or wid).strip(),
            "seed": str(wi.get("seed") or "").strip(),
            "custom": bool(wi.get("custom", False)),
        })
    worlds: dict[str, Any] = {
        "active": str(worlds_raw.get("active") or "").strip().lower(),
        "items": world_items,
    }
    return {
        "id": gid,
        "name": str(raw.get("name") or raw.get("id") or "Game Server").strip(),
        "icon": str(raw.get("icon") or "🎮").strip() or "🎮",
        "service": str(raw.get("service") or "").strip(),
        "user": str(raw.get("user") or "").strip(),
        "install_dir": str(raw.get("install_dir") or "").strip(),
        "steam_app_id": str(raw.get("steam_app_id") or "").strip(),
        "steam_validate": bool(raw.get("steam_validate", True)),
        "update_script": str(raw.get("update_script") or "").strip(),
        "port": port,
        "protocol": str(raw.get("protocol") or "UDP").strip().upper(),
        "show_connect": show_connect,
        "connect_address": format_connect_address(default_host, port),
        "backup_script": str(raw.get("backup_script") or "").strip(),
        "backup_dir": str(raw.get("backup_dir") or "").strip(),
        "backup_mount_expected": str(raw.get("backup_mount_expected") or "").strip(),
        "backup_max_age_hours": _safe_float(raw.get("backup_max_age_hours"), 5.0) or 5.0,
        "backup_cron_pattern": str(raw.get("backup_cron_pattern") or "").strip(),
        "notes": str(raw.get("notes") or "").strip(),
        "can_update": bool(
            (str(raw.get("steam_app_id") or "").strip() and str(raw.get("install_dir") or "").strip())
            or str(raw.get("update_script") or "").strip()
        ),
        "systemd": {
            "load_state": str(sd_raw.get("load_state") or "unknown"),
            "active_state": str(sd_raw.get("active_state") or "unknown"),
            "sub_state": str(sd_raw.get("sub_state") or "unknown"),
            "unit_file_state": str(sd_raw.get("unit_file_state") or "unknown"),
            "running": bool(sd_raw.get("running")),
            "enabled": bool(sd_raw.get("enabled")),
            "pid": _safe_int(sd_raw.get("pid"), 0),
            "memory_mb": _safe_float(sd_raw.get("memory_mb")),
            "uptime_sec": _safe_int(sd_raw.get("uptime_sec"), 0),
            "started_at": str(sd_raw.get("started_at") or ""),
            "restarts": _safe_int(sd_raw.get("restarts"), 0),
            "description": str(sd_raw.get("description") or ""),
        },
        "backup": backup,
        "worlds": worlds,
        "active_job": active_job,
    }


def normalize_host_metrics(raw: Any) -> dict[str, Any]:
    """Normalize host CPU load, memory, disk mounts, and agent capabilities.

    Args:
        raw: Raw ``host`` telemetry dict from the game-server agent. Non-dicts
            return a zeroed default metrics dictionary.

    Returns:
        Normalized host dict with ``hostname``, ``uptime_sec``, ``cpu_count``,
        ``load_1m``/``load_5m``/``load_15m``, ``mem_total_mb``/``mem_used_mb``/``mem_pct``,
        sanitized ``disks`` list, and ``capabilities`` dict (when ``raw`` is a dict).
    """
    if not isinstance(raw, dict):
        return {
            "hostname": "",
            "uptime_sec": 0.0,
            "cpu_count": 0,
            "load_1m": 0.0,
            "load_5m": 0.0,
            "load_15m": 0.0,
            "mem_total_mb": 0.0,
            "mem_used_mb": 0.0,
            "mem_pct": 0.0,
            "disks": [],
        }
    disks_in = raw.get("disks")
    disks: list[dict[str, Any]] = []
    if isinstance(disks_in, list):
        for d in disks_in:
            if not isinstance(d, dict):
                continue
            disks.append({
                "path": str(d.get("path") or "/"),
                "device": str(d.get("device") or ""),
                "mount_point": str(d.get("mount_point") or "/"),
                "fstype": str(d.get("fstype") or ""),
                "is_dedicated_mount": bool(d.get("is_dedicated_mount")),
                "total_gb": _safe_float(d.get("total_gb"), 0.0) or 0.0,
                "used_gb": _safe_float(d.get("used_gb"), 0.0) or 0.0,
                "free_gb": _safe_float(d.get("free_gb"), 0.0) or 0.0,
                "pct": _safe_float(d.get("pct"), 0.0) or 0.0,
            })
    return {
        "hostname": str(raw.get("hostname") or ""),
        "uptime_sec": _safe_float(raw.get("uptime_sec"), 0.0) or 0.0,
        "cpu_count": _safe_int(raw.get("cpu_count"), 0),
        "load_1m": _safe_float(raw.get("load_1m"), 0.0) or 0.0,
        "load_5m": _safe_float(raw.get("load_5m"), 0.0) or 0.0,
        "load_15m": _safe_float(raw.get("load_15m"), 0.0) or 0.0,
        "mem_total_mb": _safe_float(raw.get("mem_total_mb"), 0.0) or 0.0,
        "mem_used_mb": _safe_float(raw.get("mem_used_mb"), 0.0) or 0.0,
        "mem_pct": _safe_float(raw.get("mem_pct"), 0.0) or 0.0,
        "disks": disks,
        "capabilities": raw.get("capabilities") if isinstance(raw.get("capabilities"), dict) else {},
    }


# --- Port Conflict Detection & Auto-Provisioning Validation ---


def detect_port_conflict(
    port: int,
    existing_games: list[dict[str, Any]],
    *,
    exclude_id: str = "",
) -> dict[str, Any] | None:
    """Return the first existing game already using ``port`` (excluding ``exclude_id``).

    Args:
        port: Candidate TCP/UDP port number (non-positive values never conflict).
        existing_games: List of existing game dicts to scan.
        exclude_id: Optional game ID to ignore (used when editing an existing game).

    Returns:
        Conflict descriptor ``{"id": str, "name": str, "port": int}`` if another
        game claims ``port``, or ``None`` if free.
    """
    p = _safe_int(port, 0)
    if p <= 0:
        return None
    excl = str(exclude_id or "").strip().lower()
    for g in existing_games:
        if not isinstance(g, dict):
            continue
        gid = str(g.get("id") or "").strip().lower()
        if excl and gid == excl:
            continue
        if _safe_int(g.get("port"), 0) == p:
            return {"id": gid, "name": str(g.get("name") or gid), "port": p}
    return None


def find_next_free_port(
    preferred_port: int,
    existing_games: list[dict[str, Any]],
    *,
    exclude_id: str = "",
) -> int:
    """Return ``preferred_port`` if unused, otherwise the next available port upward.

    Args:
        preferred_port: Starting port number (non-positive values return ``0``).
        existing_games: List of existing game dicts whose ports are reserved.
        exclude_id: Optional game ID whose own port should not be treated as occupied.

    Returns:
        First free port integer ``>= preferred_port`` (capped at ``65535``), or ``0``
        when ``preferred_port <= 0``.
    """
    p = _safe_int(preferred_port, 0)
    if p <= 0:
        return 0
    excl = str(exclude_id or "").strip().lower()
    used: set[int] = set()
    for g in existing_games:
        if not isinstance(g, dict):
            continue
        gid = str(g.get("id") or "").strip().lower()
        if excl and gid == excl:
            continue
        gp = _safe_int(g.get("port"), 0)
        if gp > 0:
            used.add(gp)
    # Increment linearly until an unused port is found or 65535 is reached.
    candidate = p
    while candidate in used and candidate < 65535:
        candidate += 1
    return candidate


def validate_provision_payload(raw: Any) -> tuple[bool, dict[str, Any] | None, str]:
    """Validate a 1-click game server auto-provisioning payload.

    Validates the nested (or flat) game definition via :func:`validate_game_payload`,
    blocks accidental overwrite of the protected primary ``dragonwilds.service``,
    verifies provision strategy/Docker image/single-line ``exec_start``/safe
    ``save_subdir``, and strips shell metacharacters from free-text parameters.

    Args:
        raw: Candidate provisioning request dict from the Game Servers Hub UI.

    Returns:
        3-tuple ``(ok, cleaned_payload, error_message)``. When ``ok`` is True,
        ``cleaned_payload`` contains ``game``, ``method``, ``exec_start``,
        ``save_subdir``, ``docker_image``, ``server_name``, ``world_name``,
        ``password``, ``max_players`` (1–100), ``ram_gb`` (1–12),
        ``setup_backup_cron``, ``auto_start``, and ``boot_autostart``.
    """
    if not isinstance(raw, dict):
        return False, None, "Provision payload must be an object"
    game_raw = raw.get("game") if isinstance(raw.get("game"), dict) else raw
    ok_g, clean_g, err_g = validate_game_payload(game_raw)
    if not ok_g or clean_g is None:
        return False, None, err_g

    # Guard the primary production game service from accidental auto-provision overwrite.
    if clean_g["id"] == "dragonwilds" or clean_g["service"].lower() == "dragonwilds.service":
        return False, None, "Protected active service (dragonwilds.service) cannot be overwritten by auto-provision"
    if not clean_g["install_dir"]:
        clean_g["install_dir"] = f"/opt/{clean_g['id']}"

    # Infer steamcmd_linux when method is omitted and a Steam App ID is present.
    method = str(raw.get("method") or "").strip().lower()
    if not method:
        if clean_g["steam_app_id"]:
            method = "steamcmd_linux"
        else:
            return False, None, "This game is not configured for 1-Click Auto-Install (uncheck Auto-Install to add it manually)"
    if method not in VALID_PROVISION_METHODS:
        return False, None, f"Unsupported provision method '{method}'"
    if method == "steamcmd_linux" and not clean_g["steam_app_id"]:
        return False, None, "SteamCMD App ID is required for steamcmd_linux provisioning"

    docker_image = str(raw.get("docker_image") or "").strip()
    if method == "docker":
        if not docker_image or not _DOCKER_IMG_RE.match(docker_image):
            return False, None, "Valid Docker image name is required for docker provisioning"

    # Reject multi-line or NUL-injected ExecStart directives to protect generated unit files.
    exec_start = str(raw.get("exec_start") or "").strip()[:512]
    if "\n" in exec_start or "\r" in exec_start or "\x00" in exec_start:
        return False, None, "exec_start must be a single line"

    save_subdir = str(raw.get("save_subdir") or "saves").strip().strip("/")
    if ".." in save_subdir.split("/") or "\x00" in save_subdir:
        return False, None, "save_subdir contains invalid path segments"

    def _clean_text(val: Any, default: str, max_len: int = 64) -> str:
        """Strip shell metacharacters and control chars from a free-text ExecStart field.

        Args:
            val: Raw input string or value.
            default: Fallback string used when sanitized output is empty.
            max_len: Maximum returned character length.

        Returns:
            Sanitized single-line string safe for systemd ``ExecStart`` interpolation.
        """
        s = re.sub(r'[\r\n\x00"`$<>|;&]', "", str(val or "")).strip()
        return (s or default)[:max_len]

    server_name = _clean_text(raw.get("server_name"), f"Home {clean_g['name']} Server", 64)
    world_name = re.sub(r"[^A-Za-z0-9_-]+", "_", str(raw.get("world_name") or "MainWorld").strip()).strip("_")[:40] or "MainWorld"
    password = _clean_text(raw.get("password"), "", 48)
    max_players = max(1, min(100, _safe_int(raw.get("max_players"), 8)))
    ram_gb = max(1, min(12, _safe_int(raw.get("ram_gb"), 4)))

    return True, {
        "game": clean_g,
        "method": method,
        "exec_start": exec_start,
        "save_subdir": save_subdir,
        "docker_image": docker_image,
        "server_name": server_name,
        "world_name": world_name,
        "password": password,
        "max_players": max_players,
        "ram_gb": ram_gb,
        "setup_backup_cron": bool(raw.get("setup_backup_cron", True)),
        "auto_start": bool(raw.get("auto_start", False)),
        "boot_autostart": bool(raw.get("boot_autostart", False)),
    }, ""


def validate_create_world_payload(raw: Any) -> tuple[bool, dict[str, Any] | None, str]:
    """Validate a new custom seeded world payload for multi-world games (e.g. Terraria or Necesse).

    Sanitizes ``world_name`` to safe filesystem slug chars, strips shell metacharacters
    from ``world_seed``, and clamps ``world_size`` (``1..3``) and ``world_difficulty``
    (``0..3``).

    Args:
        raw: Candidate world creation JSON dict.

    Returns:
        3-tuple ``(ok, cleaned_payload, error_message)`` with keys ``game_id``,
        ``world_name``, ``world_seed``, ``world_size``, ``world_difficulty``,
        and ``activate``.
    """
    if not isinstance(raw, dict):
        return False, None, "World payload must be an object"
    gid = str(raw.get("game_id") or raw.get("id") or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, None, "Invalid game_id"
    world_name = re.sub(r"[^A-Za-z0-9_-]+", "_", str(raw.get("world_name") or "").strip()).strip("_")[:40]
    if not world_name:
        return False, None, "World name is required (letters, numbers, -, _)"
    # Strip shell metacharacters so custom seeds cannot inject commands in wrapper scripts.
    world_seed = re.sub(r'[\r\n\x00"`$<>|;&]', "", str(raw.get("world_seed") or "")).strip()[:64]
    world_size = max(1, min(3, _safe_int(raw.get("world_size"), 2)))
    world_difficulty = max(0, min(3, _safe_int(raw.get("world_difficulty"), 0)))
    return True, {
        "game_id": gid,
        "world_name": world_name,
        "world_seed": world_seed,
        "world_size": world_size,
        "world_difficulty": world_difficulty,
        "activate": bool(raw.get("activate", True)),
    }, ""


# --- Fleet KPI Summarization & Full Status Normalization ---


def summarize_fleet_kpis(games: list[dict[str, Any]], jobs: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute top-bar KPI counts and warning messages for the Game Servers Hub.

    Args:
        games: List of normalized game dicts from :func:`normalize_game_item`.
        jobs: List of normalized job dicts from :func:`normalize_job_item`.

    Returns:
        Summary dictionary with keys ``total_games``, ``running_games``,
        ``stopped_games``, ``stale_backups``, ``mount_warnings`` (deduplicated list),
        ``warning_count``, ``active_jobs`` (``queued`` or ``running``), and
        ``games_mem_mb`` (summed RSS across running game units).
    """
    total_games = len(games)
    running_games = sum(1 for g in games if (g.get("systemd") or {}).get("running"))
    stopped_games = total_games - running_games
    stale_backups = sum(
        1
        for g in games
        if (g.get("backup") or {}).get("configured") and (g.get("backup") or {}).get("stale")
    )
    # Deduplicate mount warnings so multiple games sharing one unmounted backup volume show once.
    mount_warnings: list[str] = []
    for g in games:
        bk = g.get("backup") or {}
        if bk.get("configured") and not bk.get("mount_ok", True):
            warn_msg = bk.get("mount_warning") or f"{g.get('name')}: backup drive not mounted"
            if warn_msg not in mount_warnings:
                mount_warnings.append(warn_msg)
    active_jobs = sum(1 for j in jobs if str(j.get("status") or "") in ("queued", "running"))
    games_mem_mb = round(
        sum(
            float((g.get("systemd") or {}).get("memory_mb") or 0.0)
            for g in games
            if (g.get("systemd") or {}).get("running")
        ),
        1,
    )
    return {
        "total_games": total_games,
        "running_games": running_games,
        "stopped_games": stopped_games,
        "stale_backups": stale_backups,
        "mount_warnings": mount_warnings,
        "warning_count": stale_backups + len(mount_warnings),
        "active_jobs": active_jobs,
        "games_mem_mb": games_mem_mb,
    }


def normalize_games_status(raw: Any, default_host: str = "") -> dict[str, Any]:
    """Normalize a full ``/status`` response from the game-server agent.

    Drops malformed game records missing an ``id`` and job records missing a
    ``job_id``, then computes aggregate fleet KPIs.

    Args:
        raw: Decoded JSON payload from the host agent ``/status`` endpoint.
        default_host: Hostname or LAN IP used to build each game's ``connect_address``.

    Returns:
        Normalized status envelope with keys ``host``, ``games``, ``jobs``,
        ``kpis``, and ``timestamp``.
    """
    data = raw if isinstance(raw, dict) else {}
    host = normalize_host_metrics(data.get("host"))
    raw_games = data.get("games") if isinstance(data.get("games"), list) else []
    games = [normalize_game_item(g, default_host=default_host) for g in raw_games if isinstance(g, dict)]
    games = [g for g in games if g.get("id")]
    raw_jobs = data.get("jobs") if isinstance(data.get("jobs"), list) else []
    jobs = [normalize_job_item(j) for j in raw_jobs if isinstance(j, dict)]
    jobs = [j for j in jobs if j.get("job_id")]
    return {
        "host": host,
        "games": games,
        "jobs": jobs,
        "kpis": summarize_fleet_kpis(games, jobs),
        "timestamp": str(data.get("timestamp") or ""),
    }
