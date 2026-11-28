"""Air-gapped Security Scanner (Proxmox LXC 105) HTTP connector for Home Hub.

Communicates strictly with the local FastAPI security scanner service
(`SEC_SCANNER_URL` from `/config/.env`) using static `X-API-Key` auth from
`/config/secrets.yaml` (`sec_scanner_api_key`). Pure normalization and zip
packaging helpers live in `home_hub.helpers.security_helpers`.

Endpoints used:
- `GET /health`, `GET /openapi.json` (key optional)
- `GET /scans`, `GET /scans/{job_id}`, `POST /scans/upload` (`X-API-Key` required)
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config, secrets_config
from ..helpers.security_helpers import (
    detect_upload_field_name,
    extract_error_message,
    is_valid_job_id,
    normalize_scan_detail,
    normalize_scan_summary,
    normalize_tools,
    sanitize_target_name,
    validate_lan_spec_url,
)
from ..shared import _LOGGER, _pooled_session

# Cached multipart form field name ("file" vs "archive") discovered from /openapi.json.
_CACHED_UPLOAD_FIELD: str = ""

__all__ = [
    "async_fetch_lan_spec",
    "async_get_health",
    "async_get_openapi",
    "async_get_scan",
    "async_get_scanner_config",
    "async_list_scans",
    "async_upload_scan",
]


# --- Configuration & Core HTTP Transport ---


async def async_get_scanner_config(hass: HomeAssistant) -> dict[str, Any]:
    """Read scanner URL from env_config and API key from /config/secrets.yaml."""
    url = str(env_config.SEC_SCANNER_URL or "").strip().rstrip("/")
    # Offload synchronous secrets.yaml I/O to HA's executor thread pool.
    api_key = await hass.async_add_executor_job(
        lambda: secrets_config.get_secret_sync("sec_scanner_api_key", "", hass=hass)
    )
    api_key = str(api_key or "").strip()
    return {
        "url": url,
        "api_key": api_key,
        "configured": bool(url and api_key),
        "api_key_configured": bool(api_key),
    }


async def _scanner_request(
    hass: HomeAssistant,
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    data: Any = None,
    require_key: bool = True,
    timeout: float = 15.0,
) -> tuple[bool, int, Any]:
    """Perform an authenticated HTTP request against the LXC 105 sec-scanner API."""
    cfg = await async_get_scanner_config(hass)
    if not cfg["url"]:
        return False, 0, "SEC_SCANNER_URL is not configured in /config/.env"
    if require_key and not cfg["api_key"]:
        return False, 0, "sec_scanner_api_key is not configured in /config/secrets.yaml"

    clean_path = path if path.startswith("/") else f"/{path}"
    full_url = f"{cfg['url']}{clean_path}"
    headers: dict[str, str] = {"Accept": "application/json"}
    if cfg["api_key"]:
        headers["X-API-Key"] = cfg["api_key"]

    # Omit blank/None query values so FastAPI optional query parameters validate cleanly.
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
                data=data,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                status = resp.status
                body_text = await resp.text()
                if 200 <= status < 300:
                    if not body_text.strip():
                        return True, status, {}
                    try:
                        return True, status, json.loads(body_text)
                    except Exception:
                        return True, status, body_text
                return False, status, extract_error_message(status, body_text)
    except asyncio.TimeoutError:
        return False, 0, f"Security scanner timed out ({method.upper()} {clean_path})"
    except Exception as err:
        _LOGGER.debug("sec-scanner request error (%s %s): %s", method, clean_path, err)
        return False, 0, f"Security scanner unreachable: {err}"


# --- Health, Discovery & Scan Queries ---


async def async_get_health(hass: HomeAssistant, *, timeout: float = 6.0) -> dict[str, Any]:
    """Check GET /health on the security scanner (works with or without API key)."""
    cfg = await async_get_scanner_config(hass)
    ok, status, payload = await _scanner_request(
        hass, "GET", "/health", require_key=False, timeout=timeout
    )
    if not ok:
        return {
            "online": False,
            "status_code": status,
            "url": cfg["url"],
            "api_key_configured": cfg["api_key_configured"],
            "error": str(payload),
            "tools": {},
            "raw": None,
        }

    tools_map: dict[str, Any] = {}
    if isinstance(payload, dict):
        raw_tools = payload.get("tools") or payload.get("scanners") or {}
        if isinstance(raw_tools, dict):
            tools_map = raw_tools
        elif isinstance(raw_tools, list):
            tools_map = {str(t): True for t in raw_tools}

    return {
        "online": True,
        "status_code": status,
        "url": cfg["url"],
        "api_key_configured": cfg["api_key_configured"],
        "error": "",
        "tools": tools_map,
        "raw": payload if isinstance(payload, dict) else {"status": str(payload)},
    }


async def async_get_openapi(hass: HomeAssistant, *, timeout: float = 8.0) -> tuple[bool, Any]:
    """Fetch GET /openapi.json from the FastAPI scanner service."""
    global _CACHED_UPLOAD_FIELD
    ok, _status, payload = await _scanner_request(
        hass, "GET", "/openapi.json", require_key=False, timeout=timeout
    )
    if ok and isinstance(payload, dict):
        detected = detect_upload_field_name(payload)
        if detected:
            _CACHED_UPLOAD_FIELD = detected
    return ok, payload


async def _resolve_upload_field(hass: HomeAssistant) -> str:
    """Resolve the multipart file field name from /openapi.json once per reload."""
    global _CACHED_UPLOAD_FIELD
    if _CACHED_UPLOAD_FIELD:
        return _CACHED_UPLOAD_FIELD
    ok, doc = await async_get_openapi(hass, timeout=5.0)
    if ok and isinstance(doc, dict):
        _CACHED_UPLOAD_FIELD = detect_upload_field_name(doc)
        return _CACHED_UPLOAD_FIELD
    return "file"


async def async_list_scans(
    hass: HomeAssistant,
    *,
    limit: int = 50,
    timeout: float = 10.0,
) -> tuple[bool, list[dict[str, Any]], str]:
    """Fetch GET /scans and return normalized scan summaries."""
    ok, _status, payload = await _scanner_request(
        hass, "GET", "/scans", params={"limit": limit}, require_key=True, timeout=timeout
    )
    if not ok:
        return False, [], str(payload)

    # Support both bare list responses and wrapped pagination envelopes across API versions.
    items: list[Any] = []
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        for key in ("scans", "items", "jobs", "results", "data"):
            if isinstance(payload.get(key), list):
                items = payload[key]
                break

    normalized = [normalize_scan_summary(it) for it in items if isinstance(it, dict)]
    normalized = [it for it in normalized if it.get("job_id")]
    normalized.sort(
        key=lambda s: str(s.get("created_at") or s.get("completed_at") or s.get("job_id") or ""),
        reverse=True,
    )
    return True, normalized, ""


async def async_get_scan(
    hass: HomeAssistant,
    job_id: str,
    *,
    timeout: float = 12.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Fetch GET /scans/{job_id} and return normalized scan detail + findings."""
    clean_id = str(job_id or "").strip()
    if not is_valid_job_id(clean_id):
        return False, None, "Invalid job_id"

    ok, _status, payload = await _scanner_request(
        hass, "GET", f"/scans/{clean_id}", require_key=True, timeout=timeout
    )
    if not ok:
        return False, None, str(payload)
    return True, normalize_scan_detail(payload), ""


# --- Archive Upload & LAN OpenAPI Fetch ---


async def async_upload_scan(
    hass: HomeAssistant,
    *,
    target_name: str,
    tools: list[str],
    zip_bytes: bytes,
    filename: str = "archive.zip",
    timeout: float = 60.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Submit a .zip archive to POST /scans/upload with multipart/form-data."""
    global _CACHED_UPLOAD_FIELD
    if not zip_bytes:
        return False, None, "Archive payload is empty"

    clean_target = sanitize_target_name(target_name)
    clean_tools = normalize_tools(tools)
    tools_csv = ",".join(clean_tools)
    field_name = await _resolve_upload_field(hass)

    def _build_form(file_field: str) -> aiohttp.FormData:
        """Build a fresh multipart/form-data payload for each upload attempt."""
        form = aiohttp.FormData()
        form.add_field("target_name", clean_target)
        form.add_field("tools", tools_csv)
        form.add_field(
            file_field,
            zip_bytes,
            filename=filename or "archive.zip",
            content_type="application/zip",
        )
        return form

    ok, status, payload = await _scanner_request(
        hass,
        "POST",
        "/scans/upload",
        data=_build_form(field_name),
        require_key=True,
        timeout=timeout,
    )
    # If FastAPI rejected field name with 422, retry once with alternate field name
    if not ok and status == 422:
        alt_field = "archive" if field_name == "file" else "file"
        ok2, _status2, payload2 = await _scanner_request(
            hass,
            "POST",
            "/scans/upload",
            data=_build_form(alt_field),
            require_key=True,
            timeout=timeout,
        )
        if ok2:
            _CACHED_UPLOAD_FIELD = alt_field
            ok, payload = ok2, payload2

    if not ok:
        return False, None, str(payload)

    # Backfill target/tools when the scanner returns a minimal queued-job acknowledgment.
    summary = normalize_scan_summary(payload)
    if not summary.get("tools"):
        summary["tools"] = clean_tools
    if not summary.get("target_name") or summary["target_name"] == "unknown":
        summary["target_name"] = clean_target
    return True, summary, ""


async def async_fetch_lan_spec(
    hass: HomeAssistant,
    raw_url: str,
    *,
    timeout: float = 10.0,
) -> tuple[bool, bytes, str, str]:
    """Fetch a local LAN OpenAPI JSON/YAML spec safely for Vacuum scanning.

    Returns (ok, raw_bytes, suggested_filename, error).
    """
    # Enforce private-LAN URL allowlisting to prevent SSRF to external or metadata hosts.
    valid, clean_url, err = validate_lan_spec_url(raw_url)
    if not valid:
        return False, b"", "", err

    try:
        async with _pooled_session(hass) as session:
            async with session.get(
                clean_url,
                headers={"Accept": "application/json, application/yaml, text/yaml, */*"},
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status < 200 or resp.status >= 300:
                    return False, b"", "", f"OpenAPI fetch failed: HTTP {resp.status}"
                raw = await resp.read()
                if not raw:
                    return False, b"", "", "OpenAPI spec response was empty"
                # Cap spec size before forwarding to the scanner to protect HA memory.
                if len(raw) > 15 * 1024 * 1024:
                    return False, b"", "", "OpenAPI spec exceeds 15 MB limit"
                ct = (resp.headers.get("Content-Type") or "").lower()
                is_yaml = (
                    clean_url.lower().endswith((".yaml", ".yml"))
                    or "yaml" in ct
                )
                fname = "openapi.yaml" if is_yaml else "openapi.json"
                return True, raw, fname, ""
    except asyncio.TimeoutError:
        return False, b"", "", f"Timed out fetching OpenAPI spec from {clean_url}"
    except Exception as fetch_err:
        return False, b"", "", f"Failed fetching OpenAPI spec: {fetch_err}"
