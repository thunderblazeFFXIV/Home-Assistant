"""Local Game Server Control Agent HTTP connector for Home Hub.

Communicates over pooled HTTP/JSON with the hardened LAN game-server agent
(``GAME_SERVER_AGENT_URL`` from ``/config/.env`` or an optional stored override)
authenticating protected endpoints with ``X-API-Key`` from
``/config/secrets.yaml`` (``game_server_api_key``; ``/health`` is unauthenticated).
Also provides an unauthenticated lookup against ``api.steamcmd.net`` to enrich
dedicated-server Steam App IDs.

Pure payload validation and status/job normalization live in
``home_hub.helpers.games_helpers`` and ``home_hub.helpers.games_catalog``.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from urllib.parse import urlparse

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config, secrets_config
from ..helpers.games_catalog import parse_steamcmd_app_info
from ..helpers.games_helpers import (
    extract_agent_error,
    is_valid_game_action,
    is_valid_game_id,
    is_valid_job_id,
    is_valid_world_id,
    normalize_games_status,
    normalize_job_item,
    validate_create_world_payload,
    validate_game_payload,
    validate_provision_payload,
)
from ..shared import _LOGGER, _pooled_session

SECRET_KEY_NAME = "game_server_api_key"
STEAMCMD_INFO_URL = "https://api.steamcmd.net/v1/info"

__all__ = [
    "SECRET_KEY_NAME",
    "STEAMCMD_INFO_URL",
    "async_create_world",
    "async_delete_game",
    "async_fetch_steamcmd_info",
    "async_get_agent_config",
    "async_get_game_logs",
    "async_get_health",
    "async_get_job",
    "async_get_status",
    "async_provision_game",
    "async_save_game",
    "async_select_world",
    "async_set_autostart",
    "async_trigger_action",
]


# --- Agent Configuration & HTTP Transport ---


def _extract_host_from_url(url: str) -> str:
    """Extract the hostname from an agent base URL, falling back to ``GAME_SERVER_HOST``.

    Args:
        url: Agent base URL string (e.g. ``http://<host>:<port>``).

    Returns:
        Parsed hostname string, or ``env_config.GAME_SERVER_HOST`` when the URL
        is empty, missing a hostname, or fails to parse.
    """
    try:
        parsed = urlparse(url)
        return parsed.hostname or env_config.GAME_SERVER_HOST
    except Exception:
        return env_config.GAME_SERVER_HOST


async def async_get_agent_config(
    hass: HomeAssistant,
    *,
    url_override: str = "",
) -> dict[str, Any]:
    """Read agent URL from override / env_config and API key from ``/config/secrets.yaml``.

    Args:
        hass: Active Home Assistant instance used to read secrets in the executor.
        url_override: Optional stored override URL taking precedence over
            ``env_config.GAME_SERVER_AGENT_URL``.

    Returns:
        Dictionary with keys:
        - ``url`` (``str``): Normalized base URL without a trailing slash.
        - ``host`` (``str``): Hostname extracted from ``url`` (or ``GAME_SERVER_HOST``).
        - ``api_key`` (``str``): Stripped ``game_server_api_key`` secret value.
        - ``configured`` (``bool``): ``True`` when both ``url`` and ``api_key`` are set.
        - ``api_key_configured`` (``bool``): ``True`` when ``api_key`` is non-empty.
    """
    raw_url = str(url_override or env_config.GAME_SERVER_AGENT_URL or "").strip().rstrip("/")
    # Offload synchronous secrets.yaml file read to HA's executor thread pool.
    api_key = await hass.async_add_executor_job(
        lambda: secrets_config.get_secret_sync(SECRET_KEY_NAME, "", hass=hass)
    )
    api_key = str(api_key or "").strip()
    return {
        "url": raw_url,
        "host": _extract_host_from_url(raw_url),
        "api_key": api_key,
        "configured": bool(raw_url and api_key),
        "api_key_configured": bool(api_key),
    }


async def _agent_request(
    hass: HomeAssistant,
    method: str,
    path: str,
    *,
    url_override: str = "",
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
    require_key: bool = True,
    timeout: float = 12.0,
) -> tuple[bool, int, Any]:
    """Execute an authenticated HTTP request against the LAN game-server agent.

    Args:
        hass: Active Home Assistant instance for config loading and pooled HTTP session.
        method: HTTP verb (e.g. ``"GET"``, ``"POST"``, ``"DELETE"``).
        path: Agent endpoint path (leading slash added automatically if omitted).
        url_override: Optional base URL overriding ``GAME_SERVER_AGENT_URL``.
        params: Optional query string parameters; ``None`` and ``""`` values are omitted.
        json_body: Optional JSON request body dictionary.
        require_key: When ``True``, fails fast if ``game_server_api_key`` is unset.
        timeout: Total HTTP request timeout in seconds.

    Returns:
        Tuple ``(ok, http_status, parsed_payload_or_error)`` where ``http_status == 0``
        indicates a local configuration, timeout, or transport failure. On 2xx responses,
        returns parsed JSON (or ``{}`` for empty bodies, or raw text if non-JSON).
    """
    # Validate required URL and API-key configuration before opening a connection.
    cfg = await async_get_agent_config(hass, url_override=url_override)
    if not cfg["url"]:
        return False, 0, "GAME_SERVER_AGENT_URL is not configured in /config/.env"
    if require_key and not cfg["api_key"]:
        return False, 0, "game_server_api_key is not configured in /config/secrets.yaml"

    clean_path = path if path.startswith("/") else f"/{path}"
    full_url = f"{cfg['url']}{clean_path}"
    headers: dict[str, str] = {"Accept": "application/json"}
    if cfg["api_key"]:
        headers["X-API-Key"] = cfg["api_key"]

    # Drop empty query parameters so optional filters are omitted cleanly.
    clean_params = (
        {k: v for k, v in params.items() if v is not None and v != ""}
        if isinstance(params, dict)
        else None
    )

    try:
        async with _pooled_session(hass) as session:
            async with session.request(
                method.upper(),
                full_url,
                params=clean_params,
                json=json_body,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                status = resp.status
                body_text = await resp.text()
                # Decode 2xx payloads as JSON when present, falling back to {} or raw text.
                if 200 <= status < 300:
                    if not body_text.strip():
                        return True, status, {}
                    try:
                        return True, status, json.loads(body_text)
                    except Exception:
                        return True, status, body_text
                # Normalize non-2xx error bodies into a concise user-facing message.
                return False, status, extract_agent_error(status, body_text)
    except asyncio.TimeoutError:
        return False, 0, f"Game server agent timed out ({method.upper()} {clean_path})"
    except Exception as err:
        _LOGGER.debug("game-server-agent request error (%s %s): %s", method, clean_path, err)
        return False, 0, f"Game server agent unreachable: {err}"


# --- Host Health, Status & Job/Log Queries ---


async def async_get_health(
    hass: HomeAssistant,
    *,
    url_override: str = "",
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Probe ``GET /health`` on the game server agent.

    Args:
        hass: Active Home Assistant instance.
        url_override: Optional agent base URL override.
        timeout: Total probe timeout in seconds.

    Returns:
        Dictionary with keys ``online`` (``bool``), ``status_code`` (``int``),
        ``url``, ``host``, ``api_key_configured`` (``bool``), ``hostname``,
        ``games_count`` (``int``), ``active_jobs`` (``int``), and ``error`` (``str``).

    Notes:
        Calls ``/health`` without requiring an API key so the UI can distinguish an
        unreachable host from a missing ``game_server_api_key`` secret.
    """
    cfg = await async_get_agent_config(hass, url_override=url_override)
    # /health intentionally omits API-key enforcement so UI can distinguish offline host vs missing key.
    ok, status, payload = await _agent_request(
        hass,
        "GET",
        "/health",
        url_override=url_override,
        require_key=False,
        timeout=timeout,
    )
    if not ok:
        return {
            "online": False,
            "status_code": status,
            "url": cfg["url"],
            "host": cfg["host"],
            "api_key_configured": cfg["api_key_configured"],
            "hostname": "",
            "games_count": 0,
            "active_jobs": 0,
            "error": str(payload),
        }
    data = payload if isinstance(payload, dict) else {}
    return {
        "online": True,
        "status_code": status,
        "url": cfg["url"],
        "host": cfg["host"],
        "api_key_configured": cfg["api_key_configured"],
        "hostname": str(data.get("hostname") or ""),
        "games_count": int(data.get("games_count") or 0),
        "active_jobs": int(data.get("active_jobs") or 0),
        "error": "",
    }


async def async_get_status(
    hass: HomeAssistant,
    *,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Fetch full host, games, backups, and recent jobs from ``GET /status``.

    Args:
        hass: Active Home Assistant instance.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, normalized_status, error)`` where ``normalized_status`` is the
        dictionary produced by ``normalize_games_status`` on success or ``None`` on error.
    """
    cfg = await async_get_agent_config(hass, url_override=url_override)
    ok, _status, payload = await _agent_request(
        hass,
        "GET",
        "/status",
        url_override=url_override,
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, None, str(payload)
    # Normalize raw agent telemetry using the resolved agent host as default connection host.
    return True, normalize_games_status(payload, default_host=cfg["host"]), ""


# --- Game Lifecycle, CRUD & Provisioning ---


async def async_trigger_action(
    hass: HomeAssistant,
    game_id: str,
    action: str,
    *,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Trigger start/stop/restart/update/backup for a game via ``POST /games/<id>/action``.

    Args:
        hass: Active Home Assistant instance.
        game_id: Target game identifier (normalized to lowercase and validated).
        action: Lifecycle action name validated via ``is_valid_game_action``.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, normalized_job, error)`` where ``normalized_job`` is the queued
        agent job dict from ``normalize_job_item`` on success, or ``None`` on error.
    """
    # Normalize and validate path/action parameters before sending the request.
    gid = str(game_id or "").strip().lower()
    act = str(action or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, None, "Invalid game_id"
    if not is_valid_game_action(act):
        return False, None, f"Invalid action '{act}'"

    ok, _status, payload = await _agent_request(
        hass,
        "POST",
        f"/games/{gid}/action",
        url_override=url_override,
        json_body={"action": act},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, None, str(payload)
    job_raw = payload.get("job") if isinstance(payload, dict) else {}
    return True, normalize_job_item(job_raw), ""


async def async_set_autostart(
    hass: HomeAssistant,
    game_id: str,
    enabled: bool,
    *,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Enable or disable systemd boot auto-start for a game via ``POST /games/<id>/autostart``.

    Args:
        hass: Active Home Assistant instance.
        game_id: Target game identifier (validated via ``is_valid_game_id``).
        enabled: Desired systemd auto-start state.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, response_data, error)`` where ``response_data`` is the agent's
        JSON response dictionary on success or ``None`` on failure.

    Notes:
        Translates HTTP 404 into an upgrade hint for older host agent installations
        that predate the ``/autostart`` route.
    """
    gid = str(game_id or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, None, "Invalid game_id"
    ok, status, payload = await _agent_request(
        hass,
        "POST",
        f"/games/{gid}/autostart",
        url_override=url_override,
        json_body={"enabled": bool(enabled)},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        # 404 indicates an older agent deployment lacking the boot auto-start endpoint.
        if status == 404:
            return (
                False,
                None,
                "Game server agent needs a quick zero-downtime upgrade to control boot auto-start. "
                "Re-run install_game_server_agent.sh on your game server host (safe while existing game services are running).",
            )
        return False, None, str(payload)
    data = payload if isinstance(payload, dict) else {}
    return True, data, ""


async def async_select_world(
    hass: HomeAssistant,
    game_id: str,
    world_id: str,
    *,
    url_override: str = "",
    timeout: float = 20.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Switch the active pre-loaded world for a game via ``POST /games/<id>/world``.

    Args:
        hass: Active Home Assistant instance.
        game_id: Target game identifier (validated via ``is_valid_game_id``).
        world_id: Pre-loaded world identifier (validated via ``is_valid_world_id``).
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds (longer default for world restart).

    Returns:
        Tuple ``(ok, response_data, error)`` where ``response_data`` is the agent's
        JSON response dictionary on success or ``None`` on failure.

    Notes:
        Translates HTTP 404 into an upgrade hint for older agent installations
        predating the world-selection route.
    """
    gid = str(game_id or "").strip().lower()
    wid = str(world_id or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, None, "Invalid game_id"
    if not is_valid_world_id(wid):
        return False, None, "Invalid world_id"
    ok, status, payload = await _agent_request(
        hass,
        "POST",
        f"/games/{gid}/world",
        url_override=url_override,
        json_body={"world_id": wid},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        # 404 indicates an older agent deployment lacking pre-loaded world switching.
        if status == 404:
            return (
                False,
                None,
                "Game server agent needs a quick zero-downtime upgrade to switch pre-loaded worlds. "
                "Re-run install_game_server_agent.sh on your game server host.",
            )
        return False, None, str(payload)
    data = payload if isinstance(payload, dict) else {}
    return True, data, ""


async def async_create_world(
    hass: HomeAssistant,
    world_payload: dict[str, Any],
    *,
    url_override: str = "",
    timeout: float = 20.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Create a new custom seeded world for Terraria or Necesse via ``POST /games/<id>/world/create``.

    Args:
        hass: Active Home Assistant instance.
        world_payload: Raw world creation parameters validated and sanitized via
            ``validate_create_world_payload`` (must include ``game_id``).
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, response_data, error)`` where ``response_data`` is the agent's
        JSON response dictionary on success or ``None`` on validation/transport error.

    Notes:
        Strips ``game_id`` from the JSON request body since it is sent in the URL path,
        and translates HTTP 404 into an upgrade hint for older agents.
    """
    valid, clean, err = validate_create_world_payload(world_payload)
    if not valid or clean is None:
        return False, None, err
    gid = clean["game_id"]
    # Move game_id into the endpoint path and send the remaining validated fields as JSON.
    ok, status, payload = await _agent_request(
        hass,
        "POST",
        f"/games/{gid}/world/create",
        url_override=url_override,
        json_body={k: v for k, v in clean.items() if k != "game_id"},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        # 404 indicates an older agent deployment lacking custom world creation.
        if status == 404:
            return (
                False,
                None,
                "Game server agent needs a quick zero-downtime upgrade to create custom seeded worlds. "
                "Re-run install_game_server_agent.sh on your game server host.",
            )
        return False, None, str(payload)
    data = payload if isinstance(payload, dict) else {}
    return True, data, ""


async def async_get_game_logs(
    hass: HomeAssistant,
    game_id: str,
    *,
    lines: int = 120,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Fetch recent journalctl output from ``GET /games/<id>/logs``.

    Args:
        hass: Active Home Assistant instance.
        game_id: Target game identifier (validated via ``is_valid_game_id``).
        lines: Requested trailing log line count, clamped to the range ``[10, 500]``.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, log_payload, error)`` where ``log_payload`` on success has keys
        ``game_id``, ``service``, ``lines``, and ``logs``.
    """
    gid = str(game_id or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, None, "Invalid game_id"
    # Clamp log tail size to keep journalctl responses bounded and fast over the HA API.
    clamped = max(10, min(500, int(lines or 120)))
    ok, _status, payload = await _agent_request(
        hass,
        "GET",
        f"/games/{gid}/logs",
        url_override=url_override,
        params={"lines": clamped},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, None, str(payload)
    data = payload if isinstance(payload, dict) else {}
    return True, {
        "game_id": gid,
        "service": str(data.get("service") or ""),
        "lines": clamped,
        "logs": str(data.get("logs") or ""),
    }, ""


async def async_get_job(
    hass: HomeAssistant,
    job_id: str,
    *,
    url_override: str = "",
    timeout: float = 8.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Fetch status & log tail for an async agent job via ``GET /jobs/<id>``.

    Args:
        hass: Active Home Assistant instance.
        job_id: Agent job identifier (validated via ``is_valid_job_id``).
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, normalized_job, error)`` where ``normalized_job`` is produced by
        ``normalize_job_item`` on success or ``None`` on validation/request failure.
    """
    clean_id = str(job_id or "").strip()
    if not is_valid_job_id(clean_id):
        return False, None, "Invalid job_id"
    ok, _status, payload = await _agent_request(
        hass,
        "GET",
        f"/jobs/{clean_id}",
        url_override=url_override,
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, None, str(payload)
    # Unwrap either {"job": {...}} envelope or a direct job dict.
    job_raw = payload.get("job") if isinstance(payload, dict) else payload
    return True, normalize_job_item(job_raw), ""


async def async_save_game(
    hass: HomeAssistant,
    game_payload: dict[str, Any],
    *,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Create or update a game definition via ``POST /games``.

    Args:
        hass: Active Home Assistant instance.
        game_payload: Raw game definition dictionary validated via ``validate_game_payload``.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, saved_game, error)`` where ``saved_game`` is the agent's returned
        ``"game"`` dict (or the validated ``clean`` payload fallback) on success.
    """
    valid, clean, err = validate_game_payload(game_payload)
    if not valid or clean is None:
        return False, None, err
    ok, _status, payload = await _agent_request(
        hass,
        "POST",
        "/games",
        url_override=url_override,
        json_body=clean,
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, None, str(payload)
    data = payload if isinstance(payload, dict) else {}
    return True, data.get("game") or clean, ""


async def async_provision_game(
    hass: HomeAssistant,
    provision_payload: dict[str, Any],
    *,
    url_override: str = "",
    timeout: float = 15.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Start an async 1-click auto-install job via ``POST /games/provision``.

    Args:
        hass: Active Home Assistant instance.
        provision_payload: Raw provisioning parameters validated via
            ``validate_provision_payload``.
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, normalized_job, error)`` where ``normalized_job`` is the started
        provisioning job dict from ``normalize_job_item`` on success or ``None`` on error.

    Notes:
        Translates HTTP 404 into an upgrade hint for older host agents predating the
        1-click provisioning endpoint.
    """
    valid, clean, err = validate_provision_payload(provision_payload)
    if not valid or clean is None:
        return False, None, err
    ok, status, payload = await _agent_request(
        hass,
        "POST",
        "/games/provision",
        url_override=url_override,
        json_body=clean,
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        # 404 indicates an older agent deployment predating the 1-click provision route.
        if status == 404:
            return (
                False,
                None,
                "Game server agent needs a quick zero-downtime upgrade to support 1-Click Auto-Install. "
                "Re-run install_game_server_agent.sh on your game server host (safe while existing game services are running).",
            )
        return False, None, str(payload)
    job_raw = payload.get("job") if isinstance(payload, dict) else {}
    return True, normalize_job_item(job_raw), ""


async def async_delete_game(
    hass: HomeAssistant,
    game_id: str,
    *,
    url_override: str = "",
    timeout: float = 10.0,
) -> tuple[bool, str]:
    """Delete a game definition via ``DELETE /games/<id>``.

    Args:
        hass: Active Home Assistant instance.
        game_id: Target game identifier (validated via ``is_valid_game_id``).
        url_override: Optional agent base URL override.
        timeout: Total HTTP timeout in seconds.

    Returns:
        Tuple ``(ok, error)`` where ``error`` is ``""`` on success.
    """
    gid = str(game_id or "").strip().lower()
    if not is_valid_game_id(gid):
        return False, "Invalid game_id"
    ok, _status, payload = await _agent_request(
        hass,
        "DELETE",
        f"/games/{gid}",
        url_override=url_override,
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return False, str(payload)
    return True, ""


# --- External SteamCMD Metadata Lookup ---


async def async_fetch_steamcmd_info(
    hass: HomeAssistant,
    app_id: str | int,
    *,
    port_hint: int = 0,
    protocol_hint: str = "UDP",
    notes_hint: str = "",
    timeout: float = 6.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Verify and enrich a SteamCMD Dedicated Server App ID via ``api.steamcmd.net``.

    Args:
        hass: Active Home Assistant instance for the pooled HTTP session.
        app_id: Numeric Steam Dedicated Server App ID (up to 12 digits).
        port_hint: Optional default game port passed to ``parse_steamcmd_app_info``.
        protocol_hint: Optional default transport protocol (e.g. ``"UDP"`` / ``"TCP"``).
        notes_hint: Optional catalog notes merged into parsed metadata.
        timeout: Total HTTP request timeout in seconds.

    Returns:
        Tuple ``(ok, parsed_app_info, error)`` where ``parsed_app_info`` is the
        enriched metadata dictionary from ``parse_steamcmd_app_info`` on success, or
        ``None`` on validation, HTTP, timeout, or missing-metadata errors.
    """
    # Validate numeric Steam App ID before interpolating into the public metadata URL.
    clean_id = str(app_id or "").strip()
    if not clean_id.isdigit() or len(clean_id) > 12:
        return False, None, "Steam App ID must be numeric"
    try:
        async with _pooled_session(hass) as session:
            async with session.get(
                f"{STEAMCMD_INFO_URL}/{clean_id}",
                headers={"Accept": "application/json"},
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status != 200:
                    return False, None, f"SteamCMD API returned HTTP {resp.status}"
                body = await resp.json(content_type=None)
    except asyncio.TimeoutError:
        return False, None, f"Timed out looking up Steam App ID {clean_id}"
    except Exception as err:
        return False, None, f"SteamCMD lookup failed: {err}"

    # Extract dedicated-server metadata and blend caller-supplied catalog hints.
    parsed = parse_steamcmd_app_info(
        clean_id,
        body,
        port_hint=port_hint,
        protocol_hint=protocol_hint,
        notes_hint=notes_hint,
    )
    if parsed is None:
        return False, None, f"No Steam app metadata found for App ID {clean_id}"
    return True, parsed, ""
