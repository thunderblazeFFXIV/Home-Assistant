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
    """Read SonarQube URLs from /config/.env and token from /config/secrets.yaml."""
    url = str(env_config.SONARQUBE_URL or "").strip().rstrip("/")
    runner_url = str(env_config.SONARQUBE_RUNNER_URL or "").strip().rstrip("/")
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
    """Execute an HTTP request directly against the SonarQube Web API."""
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
    """GET /api/system/status — returns UP or offline/unreachable state."""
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
    """GET /api/projects/search?ps=100 — returns projects with key, name, lastAnalysisDate."""
    ok, _code, payload = await _sonar_request(
        hass, "GET", "/api/projects/search", params={"ps": 100}, require_key=True, timeout=timeout
    )
    if not ok or not isinstance(payload, dict):
        raise RuntimeError(str(payload or "Failed to list SonarQube projects"))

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
    """POST /api/projects/create with project={project_key}&name={name}."""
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

    proj_raw = payload.get("project") if isinstance(payload, dict) else None
    proj = normalize_sonar_project(proj_raw if isinstance(proj_raw, dict) else {"key": clean_key, "name": clean_name})
    return {"ok": True, "project": proj}


async def get_project_summary(
    hass: HomeAssistant,
    project_key: str,
    *,
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Fetch Quality Gate status and component measures for a SonarQube project."""
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err}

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
    """Fetch open issues across SonarQube pages (ps<=500) and return issues + paging total."""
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
    """GET /api/issues/search?componentKeys={project_key}&resolved=false&ps={limit}."""
    res = await get_project_issues_paged(hass, project_key, limit=limit, timeout=timeout)
    return list(res["issues"])


async def get_project_ncloc_breakdown(
    hass: HomeAssistant,
    project_key: str,
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Fetch per-file ncloc & issue metrics via /api/measures/component_tree and group by folder/language."""
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err}

    collected: list[dict[str, Any]] = []
    page = 1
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
    """Apply a SonarQube issue workflow transition (falsepositive/accept/wontfix/reopen) + optional comment."""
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
    """Push matching HA suppression rules directly to SonarQube via /api/issues/do_transition."""
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid:
        return {"ok": False, "error": err, "matched": 0, "transitioned": 0}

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
    """Reopen SonarQube issues previously marked falsepositive/accepted when a suppression is deleted."""
    valid, clean_key, err = validate_sonar_project_key(project_key)
    if not valid or not isinstance(removed_suppression, dict):
        return {"ok": False, "error": err or "Invalid suppression", "reopened": 0}
    if str(removed_suppression.get("source") or "").lower() not in ("sonarqube", "any"):
        return {"ok": True, "project_key": clean_key, "reopened": 0}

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
    """Perform an HTTP request against SONARQUBE_RUNNER_URL using X-API-Key."""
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
    """Check GET /health on SONARQUBE_RUNNER_URL."""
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
    """Fetch recent sonar-runner jobs from GET /scans."""
    ok, _code, payload = await _runner_request(
        hass, "GET", "/scans", require_key=True, timeout=timeout
    )
    if not ok or not isinstance(payload, dict):
        return []
    jobs = payload.get("jobs")
    return [j for j in jobs if isinstance(j, dict)] if isinstance(jobs, list) else []


async def get_runner_job(hass: HomeAssistant, job_id: str, *, timeout: float = 6.0) -> dict[str, Any] | None:
    """Fetch a single sonar-runner job from GET /scans/{job_id}."""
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
    """Ensure the SonarQube project exists and submit a .zip archive to sonar-runner."""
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

