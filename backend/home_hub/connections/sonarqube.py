"""Direct SonarQube Community Build Web API connector for Home Hub.

Communicates directly with the local SonarQube server (`SONARQUBE_URL` from
`/config/.env`) using HTTP Basic Auth with `username = sonarqube_api_key`
(from `/config/secrets.yaml`) and empty password (`aiohttp.BasicAuth(token, "")`).
Also talks to the companion local `sonar-runner` sidecar (`SONARQUBE_RUNNER_URL`,
authenticated via `X-API-Key`) for on-demand `.zip` archive scans.

Pure parsing and validation helpers live in `home_hub.helpers.security_helpers`.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config, secrets_config
from ..helpers.security_helpers import (
    SONAR_METRIC_KEYS,
    build_sonar_ncloc_breakdown,
    extract_error_message,
    match_suppression,
    normalize_sonar_issue,
    normalize_sonar_project,
    parse_sonar_measures,
    parse_sonar_quality_gate,
    validate_sonar_project_key,
)
from ..shared import _LOGGER, _pooled_session

__all__ = [
    "async_get_sonar_config",
    "create_project",
    "get_project_issues",
    "get_project_issues_paged",
    "get_project_ncloc_breakdown",
    "get_project_summary",
    "get_runner_health",
    "get_runner_job",
    "get_status",
    "list_projects",
    "list_runner_jobs",
    "reopen_suppressed_in_project",
    "sync_suppressions_to_project",
    "transition_issue",
    "trigger_runner_scan",
]


# --- Configuration & Core SonarQube HTTP Transport ---


async def async_get_sonar_config(hass: HomeAssistant) -> dict[str, Any]:
    """Read SonarQube server/runner URLs and API token from local config stores.

    Offloads synchronous `/config/secrets.yaml` lookup to Home Assistant's
    executor thread pool so the event loop is not blocked.

    Args:
        hass: Active Home Assistant instance used for executor offload and
            config directory resolution.

    Returns:
        Configuration dict with keys:
        - ``url``: Stripped SonarQube server base URL without trailing slash.
        - ``runner_url``: Stripped ``sonar-runner`` sidecar base URL.
        - ``api_key``: Stripped ``sonarqube_api_key`` token string.
        - ``configured``: ``True`` when both ``url`` and ``api_key`` are set.
        - ``api_key_configured``: ``True`` when ``api_key`` is non-empty.
    """
    url = str(env_config.SONARQUBE_URL or "").strip().rstrip("/")
    runner_url = str(env_config.SONARQUBE_RUNNER_URL or "").strip().rstrip("/")
    # Offload synchronous secrets.yaml I/O to HA's executor thread pool.
    token = await hass.async_add_executor_job(
        lambda: secrets_config.get_secret_sync("sonarqube_api_key", "", hass=hass)
    )
    token = str(token or "").strip()
    return {
        "url": url,
        "runner_url": runner_url,
        "api_key": token,
        "configured": bool(url and token),
        "api_key_configured": bool(token),
    }


async def _sonar_request(
    hass: HomeAssistant,
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    require_key: bool = True,
    timeout: float = 12.0,
) -> tuple[bool, int, Any]:
    """Execute an HTTP request directly against the local SonarQube Web API.

    Authenticates with HTTP Basic Auth (``username = token``, empty password),
    prunes blank/``None`` query params, and parses SonarQube's structured
    ``{"errors": [{"msg": "..."}]}`` error body before falling back to generic
    HTTP error extraction.

    Args:
        hass: Active Home Assistant instance.
        method: HTTP verb (e.g. ``"GET"``, ``"POST"``).
        path: Web API path relative to ``SONARQUBE_URL``.
        params: Optional query/form parameters; ``None`` and ``""`` values are omitted.
        require_key: If ``True``, fail fast when ``sonarqube_api_key`` is unset.
        timeout: Total request timeout in seconds.

    Returns:
        3-tuple ``(ok, status_code, payload_or_error)``:
        - On 2xx responses: ``(True, status, parsed_json_or_dict_or_text)`` with
          empty bodies returning ``{}``.
        - On missing config, non-2xx status, timeout, or transport failure:
          ``(False, status_or_0, error_message)``.
    """
    # Fail fast before making a network call if required configuration is missing.
    cfg = await async_get_sonar_config(hass)
    if not cfg["url"]:
        return False, 0, "SONARQUBE_URL is not configured in /config/.env"
    if require_key and not cfg["api_key"]:
        return False, 0, "sonarqube_api_key is not configured in /config/secrets.yaml"

    clean_path = path if path.startswith("/") else f"/{path}"
    full_url = f"{cfg['url']}{clean_path}"
    # SonarQube token auth uses the API token as HTTP Basic username with an empty password.
    auth = aiohttp.BasicAuth(cfg["api_key"], "") if cfg["api_key"] else None
    headers = {"Accept": "application/json"}
    # Strip blank/None query values so optional SonarQube filters are not sent empty.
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
                auth=auth,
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
                        # Return raw text for 2xx endpoints that do not emit JSON.
                        return True, status, body_text
                # Extract SonarQube {"errors": [{"msg": "..."}]} nicely if present
                try:
                    parsed = json.loads(body_text)
                    if isinstance(parsed, dict) and isinstance(parsed.get("errors"), list) and parsed["errors"]:
                        msgs = [str(e.get("msg") or e) for e in parsed["errors"] if e]
                        if msgs:
                            return False, status, f"HTTP {status}: {'; '.join(msgs)}"
                except Exception:
                    pass
                return False, status, extract_error_message(status, body_text)
    except asyncio.TimeoutError:
        return False, 0, f"SonarQube request timed out ({method.upper()} {clean_path})"
    except Exception as err:
        _LOGGER.debug("SonarQube request error (%s %s): %s", method, clean_path, err)
        return False, 0, f"SonarQube unreachable: {err}"


# --- System Status, Projects & Metrics ---


async def get_status(hass: HomeAssistant, *, timeout: float = 6.0) -> dict[str, Any]:
    """Probe ``GET /api/system/status`` and return normalized SonarQube server health.

    Does not require an API key (``require_key=False``) so unauthenticated
    liveness checks still report ``STARTING``, ``UP``, or ``OFFLINE`` states.

    Args:
        hass: Active Home Assistant instance.
        timeout: Request timeout in seconds.

    Returns:
        Status dict with keys:
        - ``online``: ``True`` only when SonarQube reports status ``"UP"``.
        - ``status``: Uppercase server state string (or ``"OFFLINE"``).
        - ``status_code``: HTTP status code (``0`` on connection/config error).
        - ``version``: SonarQube server version string.
        - ``id``: SonarQube server instance ID string.
        - ``url``: Configured SonarQube base URL.
        - ``api_key_configured``: Whether ``sonarqube_api_key`` is set.
        - ``error``: Error string (``""`` when status is ``"UP"``).
    """
    cfg = await async_get_sonar_config(hass)
    ok, code, payload = await _sonar_request(
        hass, "GET", "/api/system/status", require_key=False, timeout=timeout
    )
    if not ok:
        return {
            "online": False,
            "status": "OFFLINE",
            "status_code": code,
            "version": "",
            "id": "",
            "url": cfg["url"],
            "api_key_configured": cfg["api_key_configured"],
            "error": str(payload),
        }

    # Treat non-UP states (e.g. STARTING, DB_MIGRATION_NEEDED) as reachable but not yet online.
    raw_status = str((payload.get("status") if isinstance(payload, dict) else "") or "UNKNOWN").strip().upper()
    return {
        "online": raw_status == "UP",
        "status": raw_status,
        "status_code": code,
        "version": str((payload.get("version") if isinstance(payload, dict) else "") or "").strip(),
        "id": str((payload.get("id") if isinstance(payload, dict) else "") or "").strip(),
        "url": cfg["url"],
        "api_key_configured": cfg["api_key_configured"],
        "error": "" if raw_status == "UP" else f"SonarQube status: {raw_status}",
    }


async def list_projects(hass: HomeAssistant, *, timeout: float = 10.0) -> list[dict[str, Any]]:
    """Fetch up to 100 SonarQube projects from ``GET /api/projects/search``.

    Args:
        hass: Active Home Assistant instance.
        timeout: Request timeout in seconds.

    Returns:
        List of normalized project dicts (each having a non-empty ``key``),
        sorted descending by ``lastAnalysisDate`` and ``name``.

    Raises:
        RuntimeError: If the SonarQube API request fails or returns a non-dict body.
    """
    ok, _code, payload = await _sonar_request(
        hass, "GET", "/api/projects/search", params={"ps": 100}, require_key=True, timeout=timeout
    )
    if not ok or not isinstance(payload, dict):
        raise RuntimeError(str(payload or "Failed to list SonarQube projects"))

    # Normalize components, discard malformed records without keys, and sort most-recently analyzed first.
    comps = payload.get("components") or []
    projects = [normalize_sonar_project(c) for c in comps if isinstance(c, dict)]
    projects = [p for p in projects if p.get("key")]
    projects.sort(key=lambda p: (p.get("lastAnalysisDate") or "", p.get("name") or ""), reverse=True)
    return projects


async def create_project(
    hass: HomeAssistant,
    project_key: str,
    name: str,
    *,
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Provision a new SonarQube project via ``POST /api/projects/create``.

    Validates ``project_key`` before calling the API and caps display ``name``
    at 200 characters (falling back to the validated key when blank).

    Args:
        hass: Active Home Assistant instance.
        project_key: Desired SonarQube project key.
        name: Human-readable project display name.
        timeout: Request timeout in seconds.

    Returns:
        Dict ``{"ok": True, "project": normalized_project_dict}`` on success,
        or ``{"ok": False, "error": error_message}`` on validation/API failure.
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err}
    clean_name = str(name or "").strip()[:200] or clean_key

    ok, _code, payload = await _sonar_request(
        hass,
        "POST",
        "/api/projects/create",
        params={"project": clean_key, "name": clean_name},
        require_key=True,
        timeout=timeout,
    )
    if not ok:
        return {"ok": False, "error": str(payload)}

    # Fall back to the submitted key/name if the server omits the nested "project" object.
    proj_raw = payload.get("project") if isinstance(payload, dict) else None
    proj = normalize_sonar_project(proj_raw if isinstance(proj_raw, dict) else {"key": clean_key, "name": clean_name})
    return {"ok": True, "project": proj}


async def get_project_summary(
    hass: HomeAssistant,
    project_key: str,
    *,
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Concurrently fetch Quality Gate status and metric measures for a project.

    Issues ``/api/qualitygates/project_status`` and ``/api/measures/component``
    in parallel via ``asyncio.gather`` and tolerates single-endpoint failure so
    the dashboard still renders whichever half succeeded.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to inspect.
        timeout: Per-request timeout in seconds.

    Returns:
        Dict with keys ``ok``, ``project_key``, ``name``, ``quality_gate``,
        ``measures``, ``gate_error``, and ``measures_error`` on full or partial
        success, or ``{"ok": False, "error": error_message}`` when validation
        or both API calls fail.
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err}

    # Fetch Quality Gate and component metrics concurrently to minimize dashboard latency.
    gate_task = _sonar_request(
        hass,
        "GET",
        "/api/qualitygates/project_status",
        params={"projectKey": clean_key},
        require_key=True,
        timeout=timeout,
    )
    measures_task = _sonar_request(
        hass,
        "GET",
        "/api/measures/component",
        params={"component": clean_key, "metricKeys": ",".join(SONAR_METRIC_KEYS)},
        require_key=True,
        timeout=timeout,
    )
    (gate_ok, _gc, gate_payload), (meas_ok, _mc, meas_payload) = await asyncio.gather(
        gate_task, measures_task
    )

    # Tolerate partial failure so the UI still renders whichever endpoint succeeded.
    if not gate_ok and not meas_ok:
        return {"ok": False, "error": str(meas_payload or gate_payload)}

    gate = parse_sonar_quality_gate(gate_payload) if gate_ok else parse_sonar_quality_gate(None)
    measures = parse_sonar_measures(meas_payload) if meas_ok else parse_sonar_measures(None)
    comp_name = ""
    if meas_ok and isinstance(meas_payload, dict) and isinstance(meas_payload.get("component"), dict):
        comp_name = str(meas_payload["component"].get("name") or "").strip()

    return {
        "ok": True,
        "project_key": clean_key,
        "name": comp_name or clean_key,
        "quality_gate": gate,
        "measures": measures,
        "gate_error": "" if gate_ok else str(gate_payload),
        "measures_error": "" if meas_ok else str(meas_payload),
    }


# --- Issue Search, Transitions & Suppression Sync ---


async def get_project_issues_paged(
    hass: HomeAssistant,
    project_key: str,
    limit: int = 2000,
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Page through open SonarQube issues (``ps <= 500``) and return issues with total.

    Respects SonarQube's 500-item page size and 20-page (10,000-result) search
    limit. If a subsequent page fails after earlier pages succeeded, returns
    the already-collected issues instead of aborting the entire query.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to query.
        limit: Maximum number of open issues to collect (clamped to ``1..2000``).
        timeout: Per-page request timeout in seconds.

    Returns:
        Dict with keys:
        - ``issues``: List of up to ``limit`` normalized open issue dicts.
        - ``total``: Maximum of SonarQube's reported total and collected count.

    Raises:
        RuntimeError: If ``project_key`` is invalid or the first page request fails.
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        raise RuntimeError(err)

    # SonarQube caps /api/issues/search at 500 items per page and 10,000 results total (20 pages).
    max_items = max(1, min(2000, int(limit or 2000)))
    page_size = min(500, max_items)
    collected: list[dict[str, Any]] = []
    total_reported = 0
    page = 1

    while len(collected) < max_items:
        req_ps = min(page_size, max_items - len(collected))
        ok, _code, payload = await _sonar_request(
            hass,
            "GET",
            "/api/issues/search",
            params={
                "componentKeys": clean_key,
                "resolved": "false",
                "ps": req_ps,
                "p": page,
            },
            require_key=True,
            timeout=timeout,
        )
        if not ok or not isinstance(payload, dict):
            # Return already-collected pages rather than discarding the whole query on a mid-stream error.
            if collected:
                break
            raise RuntimeError(str(payload or "Failed to load SonarQube issues"))

        # Support both modern nested paging.total and legacy top-level total fields.
        paging = payload.get("paging") if isinstance(payload.get("paging"), dict) else {}
        try:
            total_reported = int(paging.get("total") if paging.get("total") is not None else (payload.get("total") or 0))
        except (TypeError, ValueError):
            total_reported = 0

        raw_issues = payload.get("issues") or []
        batch = [normalize_sonar_issue(i) for i in raw_issues if isinstance(i, dict)]
        if not batch:
            break
        collected.extend(batch)

        # Stop paging on a short page, once all reported items are fetched, or at the 20-page API cap.
        if len(raw_issues) < req_ps:
            break
        if total_reported and len(collected) >= total_reported:
            break
        page += 1
        if page > 20:
            break

    return {
        "issues": collected[:max_items],
        "total": max(total_reported, len(collected)),
    }


async def get_project_issues(
    hass: HomeAssistant,
    project_key: str,
    limit: int = 50,
    *,
    timeout: float = 12.0,
) -> list[dict[str, Any]]:
    """Fetch open SonarQube issues for a project as a flat normalized list.

    Thin convenience wrapper over ``get_project_issues_paged`` when the caller
    only needs the issue list and not the reported paging total.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to query.
        limit: Maximum number of open issues to return (clamped to ``1..2000``).
        timeout: Per-page request timeout in seconds.

    Returns:
        List of normalized open issue dicts.
    """
    res = await get_project_issues_paged(hass, project_key, limit=limit, timeout=timeout)
    return list(res["issues"])


async def get_project_ncloc_breakdown(
    hass: HomeAssistant,
    project_key: str,
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Fetch per-file ``ncloc``, issue, and coverage metrics grouped by folder/language.

    Pages through ``/api/measures/component_tree`` restricted to leaf files
    (``qualifiers=FIL``) up to 10 pages (5,000 files max) so directory rollups
    are never double-counted. Preserves already-fetched pages on mid-stream errors.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to inspect.
        timeout: Per-page request timeout in seconds.

    Returns:
        Dict ``{"ok": True, "project_key": str, ...}`` merged with the output
        of ``build_sonar_ncloc_breakdown`` on success, or
        ``{"ok": False, "error": error_message}`` on validation/first-page failure.
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err}

    collected: list[dict[str, Any]] = []
    page = 1
    # Cap at 10 pages (5,000 leaf files) to bound latency and memory on large repositories.
    while page <= 10:
        ok, _code, payload = await _sonar_request(
            hass,
            "GET",
            "/api/measures/component_tree",
            params={
                "component": clean_key,
                # Restrict to leaf files (FIL) so directory rollups are not double-counted.
                "qualifiers": "FIL",
                "metricKeys": "ncloc,bugs,vulnerabilities,code_smells,coverage",
                "ps": 500,
                "p": page,
            },
            require_key=True,
            timeout=timeout,
        )
        if not ok or not isinstance(payload, dict):
            # Return partial file breakdown rather than failing if earlier pages succeeded.
            if collected:
                break
            return {"ok": False, "error": str(payload or "Failed to load component tree")}

        batch = payload.get("components") or []
        if not isinstance(batch, list) or not batch:
            break
        collected.extend(c for c in batch if isinstance(c, dict))

        paging = payload.get("paging") if isinstance(payload.get("paging"), dict) else {}
        try:
            total = int(paging.get("total") or 0)
        except (TypeError, ValueError):
            total = 0
        if len(batch) < 500 or (total and len(collected) >= total):
            break
        page += 1

    breakdown = build_sonar_ncloc_breakdown(collected)
    return {
        "ok": True,
        "project_key": clean_key,
        **breakdown,
    }


async def transition_issue(
    hass: HomeAssistant,
    issue_key: str,
    *,
    transition: str = "falsepositive",
    comment: str = "",
    timeout: float = 10.0,
) -> tuple[bool, str]:
    """Apply a SonarQube issue workflow transition and optional Home Hub comment.

    Cascades across transition aliases (``falsepositive``/``accept``/``wontfix``)
    to maintain compatibility across SonarQube 9.x, 10.x, and 25.x workflows.
    When ``comment`` is non-empty, appends a best-effort ``[Home Hub]`` comment
    truncated to 280 characters after the transition succeeds.

    Args:
        hass: Active Home Assistant instance.
        issue_key: SonarQube issue UUID/key to transition.
        transition: Primary workflow transition name (e.g. ``"falsepositive"``,
            ``"accept"``, ``"wontfix"``, ``"reopen"``).
        comment: Optional justification comment attached after transitioning.
        timeout: Per-request timeout in seconds.

    Returns:
        2-tuple ``(ok, error_message)`` where ``error_message`` is ``""`` on success.
    """
    clean_key = str(issue_key or "").strip()
    if not clean_key:
        return False, "Missing SonarQube issue key"

    # Cascade across workflow transition names that changed between SonarQube 9.x, 10.x, and 25.x.
    candidates = [transition]
    if transition == "falsepositive":
        candidates.extend(["accept", "wontfix"])
    elif transition == "accept":
        candidates.extend(["falsepositive", "wontfix"])

    last_err = ""
    succeeded = False
    for tr in candidates:
        ok, _code, payload = await _sonar_request(
            hass,
            "POST",
            "/api/issues/do_transition",
            params={"issue": clean_key, "transition": tr},
            require_key=True,
            timeout=timeout,
        )
        if ok:
            succeeded = True
            break
        last_err = str(payload)

    if not succeeded:
        return False, last_err or f"Failed to transition issue {clean_key}"

    # Attach an audit trail comment on a best-effort basis without failing the transition.
    clean_comment = str(comment or "").strip()
    if clean_comment:
        await _sonar_request(
            hass,
            "POST",
            "/api/issues/add_comment",
            params={"issue": clean_key, "text": f"[Home Hub] {clean_comment[:280]}"},
            require_key=True,
            timeout=timeout,
        )
    return True, ""


async def sync_suppressions_to_project(
    hass: HomeAssistant,
    project_key: str,
    suppressions: list[dict[str, str]],
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Push matching Home Hub suppression rules to SonarQube as false-positive transitions.

    Filters ``suppressions`` to rules targeting ``"sonarqube"`` or ``"any"``
    (short-circuiting with zero HTTP calls if none apply), fetches up to 2,000
    open issues, and transitions every matching issue via ``transition_issue``.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to synchronize.
        suppressions: List of Home Hub suppression rule dicts.
        timeout: Timeout in seconds for fetching open project issues.

    Returns:
        Summary dict with keys:
        - ``ok``: ``True`` if the sync ran to completion, ``False`` on validation
          or initial issue-fetch failure.
        - ``project_key``: Validated project key (present when ``ok`` is ``True``).
        - ``matched``: Count of open issues matching at least one suppression rule.
        - ``transitioned``: Count of matched issues successfully transitioned.
        - ``errors``: Up to 10 per-issue error strings (or ``error`` on top-level failure).
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err, "matched": 0, "transitioned": 0}

    # Skip network calls entirely when no suppression rules apply to SonarQube.
    relevant = [
        s for s in (suppressions or [])
        if isinstance(s, dict) and str(s.get("source") or "").lower() in ("sonarqube", "any")
    ]
    if not relevant:
        return {"ok": True, "project_key": clean_key, "matched": 0, "transitioned": 0, "errors": []}

    try:
        paged = await get_project_issues_paged(hass, clean_key, limit=2000, timeout=timeout)
        open_issues = list(paged.get("issues") or [])
    except Exception as fetch_err:
        return {"ok": False, "error": str(fetch_err), "matched": 0, "transitioned": 0}

    # Match each open issue against active rules and transition hits sequentially.
    matched = 0
    transitioned = 0
    errors: list[str] = []
    for issue in open_issues:
        sup = match_suppression(issue, relevant, source="sonarqube", target_name=clean_key)
        if sup is None:
            continue
        matched += 1
        ikey = str(issue.get("key") or "").strip()
        if not ikey:
            continue
        ok, t_err = await transition_issue(
            hass,
            ikey,
            transition="falsepositive",
            comment=str(sup.get("reason") or "Accepted false positive"),
            timeout=10.0,
        )
        if ok:
            transitioned += 1
        elif t_err:
            errors.append(f"{ikey}: {t_err}")

    return {
        "ok": True,
        "project_key": clean_key,
        "matched": matched,
        "transitioned": transitioned,
        "errors": errors[:10],
    }


async def reopen_suppressed_in_project(
    hass: HomeAssistant,
    project_key: str,
    removed_suppression: dict[str, str],
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Reopen SonarQube issues previously suppressed by a deleted Home Hub rule.

    Queries suppressed issues using SonarQube 10.4+/25.x ``issueStatuses``
    (``FALSE_POSITIVE,ACCEPTED``) first and falls back to legacy
    ``resolutions`` (``FALSE-POSITIVE,WONTFIX``) on older servers, then applies
    the ``reopen`` transition to every issue matching ``removed_suppression``.

    Args:
        hass: Active Home Assistant instance.
        project_key: SonarQube project key to update.
        removed_suppression: Deleted Home Hub suppression rule dict.
        timeout: Timeout in seconds for the issue search query.

    Returns:
        Summary dict with keys:
        - ``ok``: ``True`` on completion, ``False`` on validation or search failure.
        - ``project_key``: Validated project key (when valid).
        - ``reopened``: Count of matching issues successfully reopened.
        - ``errors``: Up to 10 per-issue transition error strings (or ``error`` on failure).
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid or not isinstance(removed_suppression, dict):
        return {"ok": False, "error": err or "Invalid suppression", "reopened": 0}
    if str(removed_suppression.get("source") or "").lower() not in ("sonarqube", "any"):
        return {"ok": True, "project_key": clean_key, "reopened": 0}

    # Try modern SonarQube issueStatuses filter first before falling back to legacy resolutions.
    ok, _code, payload = await _sonar_request(
        hass,
        "GET",
        "/api/issues/search",
        params={
            "componentKeys": clean_key,
            "issueStatuses": "FALSE_POSITIVE,ACCEPTED",
            "ps": 500,
        },
        require_key=True,
        timeout=timeout,
    )
    if not ok or not isinstance(payload, dict):
        # Fallback for older SonarQube versions using resolutions param
        ok, _code, payload = await _sonar_request(
            hass,
            "GET",
            "/api/issues/search",
            params={
                "componentKeys": clean_key,
                "resolutions": "FALSE-POSITIVE,WONTFIX",
                "ps": 500,
            },
            require_key=True,
            timeout=timeout,
        )
    if not ok or not isinstance(payload, dict):
        return {"ok": False, "error": str(payload), "reopened": 0}

    # Reopen only suppressed issues that actually match the deleted rule's criteria.
    raw_issues = payload.get("issues") or []
    reopened = 0
    errors: list[str] = []
    for raw in raw_issues:
        if not isinstance(raw, dict):
            continue
        norm = normalize_sonar_issue(raw)
        if match_suppression(norm, [removed_suppression], source="sonarqube", target_name=clean_key) is None:
            continue
        ikey = norm.get("key") or ""
        if not ikey:
            continue
        t_ok, t_err = await transition_issue(
            hass,
            ikey,
            transition="reopen",
            comment="Suppression removed in Home Hub",
            timeout=10.0,
        )
        if t_ok:
            reopened += 1
        elif t_err:
            errors.append(f"{ikey}: {t_err}")

    return {"ok": True, "project_key": clean_key, "reopened": reopened, "errors": errors[:10]}


# ---------------------------------------------------------------------------
# Local SonarQube Scanner Runner (scripts/install_sonar_runner.sh on :9090)
# ---------------------------------------------------------------------------
async def _runner_request(
    hass: HomeAssistant,
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    data: bytes | None = None,
    require_key: bool = True,
    timeout: float = 15.0,
) -> tuple[bool, int, Any]:
    """Perform an HTTP request against the companion ``sonar-runner`` sidecar.

    Reuses ``sonarqube_api_key`` in the ``X-API-Key`` header and sets
    ``Content-Type: application/zip`` whenever raw archive ``data`` is sent.

    Args:
        hass: Active Home Assistant instance.
        method: HTTP verb (e.g. ``"GET"``, ``"POST"``).
        path: Endpoint path relative to ``SONARQUBE_RUNNER_URL``.
        params: Optional query parameters dict.
        data: Optional raw ``.zip`` archive bytes for upload endpoints.
        require_key: If ``True``, fail fast when ``sonarqube_api_key`` is unset.
        timeout: Total request timeout in seconds.

    Returns:
        3-tuple ``(ok, status_code, payload_or_error)``:
        - On 2xx responses: ``(True, status, parsed_json_or_dict_or_text)``.
        - On missing config, non-2xx status, timeout, or transport error:
          ``(False, status_or_0, error_message)``.
    """
    cfg = await async_get_sonar_config(hass)
    r_url = cfg["runner_url"]
    if not r_url:
        return False, 0, "SONARQUBE_RUNNER_URL is not configured in /config/.env"
    if require_key and not cfg["api_key"]:
        return False, 0, "sonarqube_api_key is not configured in /config/secrets.yaml"

    clean_path = path if path.startswith("/") else f"/{path}"
    full_url = f"{r_url}{clean_path}"
    headers: dict[str, str] = {"Accept": "application/json"}
    # sonar-runner reuses sonarqube_api_key via X-API-Key and accepts raw .zip request bodies.
    if cfg["api_key"]:
        headers["X-API-Key"] = cfg["api_key"]
    if data is not None:
        headers["Content-Type"] = "application/zip"

    try:
        async with _pooled_session(hass) as session:
            async with session.request(
                method.upper(),
                full_url,
                params=params,
                data=data,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                code = resp.status
                body_text = await resp.text()
                if 200 <= code < 300:
                    if not body_text.strip():
                        return True, code, {}
                    try:
                        return True, code, json.loads(body_text)
                    except Exception:
                        return True, code, body_text
                return False, code, extract_error_message(code, body_text)
    except asyncio.TimeoutError:
        return False, 0, f"Sonar runner timed out ({method.upper()} {clean_path})"
    except Exception as err:
        return False, 0, f"Sonar runner unreachable: {err}"


async def get_runner_health(hass: HomeAssistant, *, timeout: float = 4.0) -> dict[str, Any]:
    """Probe ``GET /health`` on the local ``sonar-runner`` sidecar.

    Uses ``require_key=False`` and a short default timeout so an offline runner
    does not stall Security Hub status refreshes.

    Args:
        hass: Active Home Assistant instance.
        timeout: Request timeout in seconds.

    Returns:
        Health dict with keys:
        - ``online``: ``True`` when the runner responds with ``status == "ok"``.
        - ``url``: Configured ``SONARQUBE_RUNNER_URL``.
        - ``status_code``: HTTP status code (``0`` on connection/config error).
        - ``engine``: Reported scanner engine label (e.g. ``"docker"``/``"cli"``).
        - ``active_jobs``: Number of currently running scan jobs.
        - ``error``: Error message string (``""`` when healthy).
    """
    cfg = await async_get_sonar_config(hass)
    ok, code, payload = await _runner_request(
        hass, "GET", "/health", require_key=False, timeout=timeout
    )
    if not ok or not isinstance(payload, dict):
        return {
            "online": False,
            "url": cfg["runner_url"],
            "status_code": code,
            "engine": "",
            "active_jobs": 0,
            "error": str(payload),
        }
    return {
        "online": str(payload.get("status") or "").lower() == "ok",
        "url": cfg["runner_url"],
        "status_code": code,
        "engine": str(payload.get("engine") or ""),
        "active_jobs": int(payload.get("active_jobs") or 0),
        "error": "",
    }


async def list_runner_jobs(hass: HomeAssistant, *, timeout: float = 6.0) -> list[dict[str, Any]]:
    """Fetch recent ``sonar-runner`` scan jobs from ``GET /scans``.

    Args:
        hass: Active Home Assistant instance.
        timeout: Request timeout in seconds.

    Returns:
        List of job status dicts from the runner's ``jobs`` array, or ``[]``
        if the runner is unreachable or returns an unexpected response shape.
    """
    ok, _code, payload = await _runner_request(
        hass, "GET", "/scans", require_key=True, timeout=timeout
    )
    if not ok or not isinstance(payload, dict):
        return []
    jobs = payload.get("jobs")
    return [j for j in jobs if isinstance(j, dict)] if isinstance(jobs, list) else []


async def get_runner_job(hass: HomeAssistant, job_id: str, *, timeout: float = 6.0) -> dict[str, Any] | None:
    """Fetch a single ``sonar-runner`` job record from ``GET /scans/{job_id}``.

    Rejects empty identifiers or path-traversal tokens (``/``, ``..``) before
    interpolating ``job_id`` into the URL path.

    Args:
        hass: Active Home Assistant instance.
        job_id: Runner job identifier.
        timeout: Request timeout in seconds.

    Returns:
        Job detail dict on success, or ``None`` on invalid ``job_id`` or request failure.
    """
    # Reject path-traversal segments before interpolating job_id into the URL.
    jid = str(job_id or "").strip()
    if not jid or "/" in jid or ".." in jid:
        return None
    ok, _code, payload = await _runner_request(
        hass, "GET", f"/scans/{jid}", require_key=True, timeout=timeout
    )
    return payload if (ok and isinstance(payload, dict)) else None


async def trigger_runner_scan(
    hass: HomeAssistant,
    *,
    project_key: str,
    project_name: str,
    zip_bytes: bytes,
    timeout: float = 60.0,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Ensure the SonarQube project exists and submit a ``.zip`` archive to ``sonar-runner``.

    Performs best-effort project auto-provisioning via ``list_projects`` and
    ``create_project`` before uploading; pre-provisioning errors are ignored so
    the runner upload can still proceed against already-provisioned projects.

    Args:
        hass: Active Home Assistant instance.
        project_key: Target SonarQube project key (validated before upload).
        project_name: Display name for auto-provisioning (capped at 200 chars).
        zip_bytes: Non-empty raw ``.zip`` source archive bytes.
        timeout: Upload request timeout in seconds.

    Returns:
        3-tuple ``(ok, job_payload, error)`` where ``job_payload`` is the
        runner's queued-job dict on success (``None`` on failure) and ``error``
        is ``""`` on success.
    """
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return False, None, err
    if not zip_bytes:
        return False, None, "Archive payload is empty"

    clean_name = str(project_name or clean_key).strip()[:200] or clean_key

    # Auto-provision the project in SonarQube if it doesn't exist yet (ignore already-exists error)
    try:
        existing = await list_projects(hass, timeout=8.0)
        if not any(p.get("key") == clean_key for p in existing):
            await create_project(hass, clean_key, clean_name, timeout=10.0)
    except Exception:
        pass

    # Upload the raw .zip payload to the runner sidecar with project metadata in query params.
    ok, _code, payload = await _runner_request(
        hass,
        "POST",
        "/scans/upload",
        params={"project_key": clean_key, "project_name": clean_name},
        data=zip_bytes,
        require_key=True,
        timeout=timeout,
    )
    if not ok or not isinstance(payload, dict):
        return False, None, str(payload or "Sonar runner upload failed")
    return True, payload, ""

