"""Security Scanner Hub domain orchestrator for Home Hub.

Orchestrates air-gapped security scanning (Gitleaks, Semgrep, Vacuum) against
the local ``sec-scanner`` FastAPI service and static analysis against SonarQube
Community Build (plus its runner service) for Home Assistant presets, LAN
OpenAPI specs, and uploaded archives. Also coordinates local unit-test/coverage
runs (``testing/run_tests.py``), false-positive suppression syncing, and
Markdown/SARIF/JSON report exports.

Connectors: ``connections.sec_scanner`` and ``connections.sonarqube``.
API surfaces: ``handle_security_hub`` (``action=security_hub``) and hot-registered
HA WebSocket services (``security_upload_scan``, ``security_save_config``,
``security_scan_ha``, ``security_run_tests``).
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
from pathlib import Path
import re
import time
from typing import Any
import uuid
import zipfile

from aiohttp import web
from homeassistant.core import HomeAssistant, SupportsResponse

from . import env_config, secrets_config
from .connections import (
    sec_scanner as scanner_conn,
    sonarqube as sonar_conn,
)
from .helpers.security_helpers import (
    ALL_SCAN_TOOLS,
    DEFAULT_SUPPRESSIONS,
    HA_PRESET_TARGETS,
    SEVERITY_ORDER,
    VALID_TOOLS,
    apply_suppressions_to_findings,
    apply_suppressions_to_sonar_issues,
    build_export_filename,
    build_sonar_project_properties,
    build_zip_from_ha_paths,
    compute_finding_diff,
    filter_findings,
    format_report_json,
    format_report_markdown,
    format_report_sarif,
    inject_files_into_zip,
    normalize_counts,
    normalize_suppression,
    normalize_test_run_summary,
    normalize_tools,
    resolve_safe_subpath,
    sanitize_target_name,
    split_requested_tools,
    suppressions_signature,
    target_to_sonar_key,
    validate_lan_spec_url,
    wrap_single_file_as_zip,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    async_load_storage_json,
    async_save_storage_json,
    now_ny,
)

STORAGE_FILE = "security_hub.json"
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB compressed upload safety cap
MAX_TEST_HISTORY = 12

# Serialize subprocess test runs so concurrent calls cannot clobber shared coverage.xml / test_results.json outputs
_TEST_RUN_LOCK = asyncio.Lock()
_TEST_RUN_STATE: dict[str, Any] = {
    "running": False,
    "started_at": "",
    "trigger": "",
}

_DEFAULT_STORE: dict[str, Any] = {
    "custom_targets": [],
    "suppressions": [],
    "suppressions_seeded": False,
    "test_results": {"latest": None, "history": []},
}


# --- Persistent Store & Target Catalog ---


async def _load_store(hass: HomeAssistant) -> dict[str, Any]:
    """Load security_hub.json, normalize custom targets/suppressions/test history, and seed default suppressions once."""
    data = await async_load_storage_json(
        hass,
        STORAGE_FILE,
        lambda: {
            "custom_targets": [],
            "suppressions": [],
            "suppressions_seeded": False,
            "test_results": {"latest": None, "history": []},
        },
    )
    if not isinstance(data, dict):
        data = {}
    raw_targets = data.get("custom_targets")
    if not isinstance(raw_targets, list):
        raw_targets = []

    raw_sups = data.get("suppressions")
    seeded = bool(data.get("suppressions_seeded"))
    suppressions: list[dict[str, str]] = []
    if isinstance(raw_sups, list):
        for s in raw_sups:
            norm = normalize_suppression(s)
            if norm is not None:
                suppressions.append(norm)

    raw_tests = data.get("test_results")
    if not isinstance(raw_tests, dict):
        raw_tests = {"latest": None, "history": []}
    latest_test = raw_tests.get("latest") if isinstance(raw_tests.get("latest"), dict) else None
    hist_tests = raw_tests.get("history") if isinstance(raw_tests.get("history"), list) else []
    test_results = {"latest": latest_test, "history": hist_tests[:MAX_TEST_HISTORY]}

    if not seeded:
        existing_ids = {s["id"] for s in suppressions}
        for ds in DEFAULT_SUPPRESSIONS:
            if ds["id"] not in existing_ids:
                suppressions.append(dict(ds))
        store = {
            "custom_targets": raw_targets,
            "suppressions": suppressions,
            "suppressions_seeded": True,
            "test_results": test_results,
        }
        await _save_store(hass, store)
        return store

    return {
        "custom_targets": raw_targets,
        "suppressions": suppressions,
        "suppressions_seeded": True,
        "test_results": test_results,
    }


async def _save_store(hass: HomeAssistant, store: dict[str, Any]) -> None:
    """Persist the Security Hub store (custom targets, suppressions, and test history) to HA storage."""
    await async_save_storage_json(hass, STORAGE_FILE, store)


def _clear_suppression_cache(hass: HomeAssistant) -> None:
    """Invalidate cached post-suppression scan counts after any suppression rule change."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    domain_data["sec_suppression_cache"] = {}


async def _adjust_scan_summary_counts(
    hass: HomeAssistant,
    scan_summary: dict[str, Any],
    suppressions: list[dict[str, str]],
    sup_sig: str,
) -> None:
    """Apply active scanner suppressions to a completed scan summary's counts (cached per job_id)."""
    if not suppressions or not isinstance(scan_summary, dict):
        return
    if str(scan_summary.get("status") or "").lower() != "completed":
        return
    raw_counts = scan_summary.get("counts") or {}
    if int(raw_counts.get("total") or 0) <= 0:
        scan_summary["suppressed_count"] = 0
        return
    job_id = str(scan_summary.get("job_id") or "").strip()
    if not job_id:
        return

    domain_data = hass.data.setdefault(DOMAIN, {})
    cache: dict[str, dict[str, Any]] = domain_data.setdefault("sec_suppression_cache", {})
    # Key cache by (job_id, suppressions_signature) so summary polls avoid re-fetching full reports unless rules change
    cache_key = f"{job_id}:{sup_sig}"
    cached = cache.get(cache_key)
    if cached is None:
        ok, detail, _ = await scanner_conn.async_get_scan(hass, job_id, timeout=8.0)
        if not ok or not isinstance(detail, dict):
            return
        active_f, sup_f = apply_suppressions_to_findings(
            detail.get("findings") or [],
            suppressions,
            target_name=str(detail.get("target_name") or scan_summary.get("target_name") or ""),
        )
        cached = {
            "counts": normalize_counts(None, findings=active_f),
            "suppressed_count": len(sup_f),
        }
        if len(cache) > 120:
            cache.clear()
        cache[cache_key] = cached

    scan_summary["raw_counts"] = dict(raw_counts)
    scan_summary["counts"] = dict(cached["counts"])
    scan_summary["suppressed_count"] = int(cached["suppressed_count"])


def _builtin_openapi_targets() -> list[dict[str, Any]]:
    """Build dynamic built-in LAN OpenAPI scan targets derived from active env_config hosts."""
    targets: list[dict[str, Any]] = []
    mealie_url = str(env_config.MEALIE_DEFAULT_HOST or "").strip().rstrip("/")
    if mealie_url:
        targets.append({
            "id": "mealie_openapi",
            "name": "Mealie API Spec",
            "target_name": "mealie-openapi",
            "kind": "openapi_url",
            "url": f"{mealie_url}/openapi.json",
            "description": f"Mealie v3 OpenAPI spec at {mealie_url}/openapi.json",
            "default_tools": ["vacuum"],
            "icon": "🍳",
            "builtin": True,
        })
    return targets


def _all_targets(store: dict[str, Any]) -> list[dict[str, Any]]:
    """Combine built-in HA presets, dynamic OpenAPI targets, and user-defined custom targets into one catalog."""
    out: list[dict[str, Any]] = []
    for preset in HA_PRESET_TARGETS:
        item = dict(preset)
        item["builtin"] = True
        out.append(item)
    out.extend(_builtin_openapi_targets())
    for raw in store.get("custom_targets") or []:
        if not isinstance(raw, dict):
            continue
        tid = str(raw.get("id") or "").strip()
        if not tid:
            continue
        item = dict(raw)
        item["builtin"] = False
        item["default_tools"] = normalize_tools(item.get("default_tools"), ("gitleaks", "semgrep"))
        out.append(item)
    return out


def _upsert_env_key_sync(hass: HomeAssistant, key: str, value: str) -> None:
    """Update or append a non-secret key in /config/.env (UTF-8 without BOM)."""
    env_path = Path(hass.config.path(".env"))
    lines: list[str] = []
    if env_path.is_file():
        try:
            lines = env_path.read_text(encoding="utf-8-sig").splitlines()
        except OSError:
            lines = []
    key_re = re.compile(rf"^(?:export\s+)?{re.escape(key)}\s*=")
    replaced = False
    out_lines: list[str] = []
    for ln in lines:
        if key_re.match(ln.strip()):
            out_lines.append(f"{key}={value}")
            replaced = True
        else:
            out_lines.append(ln)
    if not replaced:
        if out_lines and out_lines[-1].strip() != "":
            out_lines.append("")
        out_lines.append(f"{key}={value}")
    env_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")


# --- Status Aggregation & Scan Detail Diffing ---


async def async_get_status(hass: HomeAssistant, *, include_openapi: bool = False) -> dict[str, Any]:
    """Assemble full Security Hub status: scanner health, targets, recent scans & KPIs."""
    store = await _load_store(hass)
    cfg = await scanner_conn.async_get_scanner_config(hass)

    health_task = scanner_conn.async_get_health(hass, timeout=6.0)
    scans_task = (
        scanner_conn.async_list_scans(hass, limit=50, timeout=10.0)
        if cfg["api_key_configured"]
        else asyncio.sleep(0, result=(False, [], "API key not configured"))
    )
    openapi_task = (
        scanner_conn.async_get_openapi(hass, timeout=6.0)
        if include_openapi
        else asyncio.sleep(0, result=(False, None))
    )
    sonar_task = sonar_conn.get_status(hass, timeout=5.0)
    sonar_runner_task = sonar_conn.get_runner_health(hass, timeout=3.5)

    health, (scans_ok, scans, scans_err), (oa_ok, oa_doc), sonar_status, sonar_runner = await asyncio.gather(
        health_task, scans_task, openapi_task, sonar_task, sonar_runner_task
    )
    sonar_runner_jobs = (
        await sonar_conn.list_runner_jobs(hass, timeout=5.0)
        if sonar_runner.get("online")
        else []
    )

    # Index latest scan per target_name (and latest completed scan per target_name)
    suppressions = store.get("suppressions") or []
    scanner_sups = [s for s in suppressions if s.get("source") in ("scanner", "any")]
    sup_sig = suppressions_signature(scanner_sups)

    latest_by_target: dict[str, dict[str, Any]] = {}
    latest_completed_by_target: dict[str, dict[str, Any]] = {}
    active_jobs = 0
    for sc in scans:
        tname = str(sc.get("target_name") or "").strip().lower()
        st = str(sc.get("status") or "").strip().lower()
        if st in ("queued", "running", "pending", "in_progress"):
            active_jobs += 1
        if tname and tname not in latest_by_target:
            latest_by_target[tname] = sc
        if tname and st == "completed" and tname not in latest_completed_by_target:
            latest_completed_by_target[tname] = sc

    # Adjust counts on latest completed scans per target so KPIs reflect suppressed false positives
    if scanner_sups and latest_completed_by_target:
        await asyncio.gather(
            *(
                _adjust_scan_summary_counts(hass, sc, scanner_sups, sup_sig)
                for sc in latest_completed_by_target.values()
            )
        )

    # Aggregate latest completed counts across distinct scanned targets
    agg_counts: dict[str, int] = {k: 0 for k in SEVERITY_ORDER}
    clean_targets = 0
    total_suppressed = 0
    for sc in latest_completed_by_target.values():
        c = sc.get("counts") or {}
        tot = int(c.get("total") or 0)
        total_suppressed += int(sc.get("suppressed_count") or 0)
        if tot == 0:
            clean_targets += 1
        for k in SEVERITY_ORDER:
            agg_counts[k] += int(c.get(k) or 0)
    agg_counts["total"] = sum(agg_counts[k] for k in SEVERITY_ORDER)

    targets = _all_targets(store)
    for t in targets:
        key = str(t.get("target_name") or t.get("name") or "").strip().lower()
        t["last_scan"] = latest_by_target.get(key)

    tr_store = store.get("test_results") or {}
    latest_test = tr_store.get("latest")
    runner_py = hass.config.path("testing", "run_tests.py")
    xml_path = hass.config.path("testing", "reports", "coverage.xml")

    resp: dict[str, Any] = {
        "ok": True,
        "timestamp": now_ny().isoformat(),
        "scanner": {
            "url": cfg["url"],
            "online": bool(health.get("online")),
            "api_key_configured": cfg["api_key_configured"],
            "tools": health.get("tools") or {},
            "health_error": health.get("error") or "",
            "health_raw": health.get("raw"),
        },
        "sonarqube": {
            **sonar_status,
            "runner": sonar_runner,
            "runner_jobs": sonar_runner_jobs[:15],
        },
        "test_results": {
            "runner_available": os.path.isfile(runner_py),
            "coverage_xml_ready": os.path.isfile(xml_path),
            "running": bool(_TEST_RUN_STATE.get("running")),
            "running_since": str(_TEST_RUN_STATE.get("started_at") or ""),
            "running_trigger": str(_TEST_RUN_STATE.get("trigger") or ""),
            "latest_summary": normalize_test_run_summary(latest_test, include_tests=False) if latest_test else None,
            "history": list(tr_store.get("history") or [])[:MAX_TEST_HISTORY],
        },
        "valid_tools": list(ALL_SCAN_TOOLS),
        "targets": targets,
        "scans": scans,
        "scans_ok": scans_ok,
        "scans_error": scans_err if (not scans_ok and cfg["api_key_configured"]) else "",
        "suppressions": suppressions,
        "kpis": {
            "total_scans": len(scans),
            "active_jobs": active_jobs,
            "targets_scanned": len(latest_completed_by_target),
            "clean_targets": clean_targets,
            "latest_counts": agg_counts,
            "suppressed_total": total_suppressed,
            "last_scan_at": scans[0].get("created_at") if scans else "",
        },
    }
    if include_openapi:
        resp["openapi_ok"] = oa_ok
        if oa_ok and isinstance(oa_doc, dict):
            resp["openapi_info"] = {
                "title": (oa_doc.get("info") or {}).get("title", ""),
                "version": (oa_doc.get("info") or {}).get("version", ""),
                "paths": sorted(list((oa_doc.get("paths") or {}).keys())),
            }
    return resp


async def async_get_scan_detail(hass: HomeAssistant, job_id: str) -> dict[str, Any]:
    """Fetch full normalized scan report for job_id plus diff vs. previous scan of same target."""
    store = await _load_store(hass)
    suppressions = store.get("suppressions") or []
    ok, detail, err = await scanner_conn.async_get_scan(hass, job_id)
    if not ok or detail is None:
        return {"ok": False, "error": err or "Failed to load scan detail"}

    cur_target_name = str(detail.get("target_name") or "")
    raw_counts = dict(detail.get("counts") or {})
    active_findings, suppressed_findings = apply_suppressions_to_findings(
        detail.get("findings") or [],
        suppressions,
        target_name=cur_target_name,
    )
    active_by_scanner: dict[str, int] = {}
    for f in active_findings:
        sc_k = str(f.get("scanner") or "unknown")
        active_by_scanner[sc_k] = active_by_scanner.get(sc_k, 0) + 1
    detail["raw_counts"] = raw_counts
    detail["counts"] = normalize_counts(None, findings=active_findings)
    detail["by_scanner"] = active_by_scanner
    detail["suppressed_count"] = len(suppressed_findings)

    diff = compute_finding_diff(active_findings, None)
    prev_job_id = ""
    if detail.get("status") == "completed":
        # Walk the newest-first scan list past job_id to locate the prior completed scan of the same target for diffing
        list_ok, scans, _ = await scanner_conn.async_list_scans(hass, limit=50, timeout=8.0)
        if list_ok and scans:
            cur_target = cur_target_name.strip().lower()
            seen_current = False
            for sc in scans:
                sid = sc.get("job_id")
                if sid == detail.get("job_id"):
                    seen_current = True
                    continue
                if seen_current and str(sc.get("target_name") or "").strip().lower() == cur_target:
                    if str(sc.get("status") or "").lower() == "completed" and sid:
                        prev_job_id = sid
                        break
            if prev_job_id:
                p_ok, p_detail, _ = await scanner_conn.async_get_scan(hass, prev_job_id, timeout=8.0)
                if p_ok and p_detail is not None:
                    prev_active, _ = apply_suppressions_to_findings(
                        p_detail.get("findings") or [],
                        suppressions,
                        target_name=cur_target_name,
                    )
                    diff = compute_finding_diff(active_findings, prev_active)
                    new_set = set(diff.get("new_fingerprints") or [])
                    for f in detail.get("findings") or []:
                        f["is_new"] = (not f.get("suppressed")) and (f.get("fingerprint") in new_set)

    return {
        "ok": True,
        "scan": detail,
        "diff": diff,
        "previous_job_id": prev_job_id,
        "suppressions": suppressions,
    }


# --- Unit Test Runner & Dual-Pipeline Scan Dispatch ---


async def async_get_test_results(hass: HomeAssistant) -> dict[str, Any]:
    """Return the latest persisted unit test & coverage run plus recent history."""
    store = await _load_store(hass)
    tr_store = store.get("test_results") or {}
    runner_py = hass.config.path("testing", "run_tests.py")
    xml_path = hass.config.path("testing", "reports", "coverage.xml")
    latest = tr_store.get("latest")
    return {
        "ok": True,
        "runner_available": os.path.isfile(runner_py),
        "coverage_xml_ready": os.path.isfile(xml_path),
        "running": bool(_TEST_RUN_STATE.get("running")),
        "running_since": str(_TEST_RUN_STATE.get("started_at") or ""),
        "running_trigger": str(_TEST_RUN_STATE.get("trigger") or ""),
        "latest": latest,
        "history": list(tr_store.get("history") or [])[:MAX_TEST_HISTORY],
    }


async def async_run_unit_tests(
    hass: HomeAssistant,
    *,
    trigger: str = "manual",
    all_backend: bool = False,
    threshold: float = 80.0,
    timeout: float = 180.0,
    include_xml_bytes: bool = False,
) -> dict[str, Any]:
    """Execute /config/testing/run_tests.py to generate coverage.xml & structured test results."""
    runner_py = hass.config.path("testing", "run_tests.py")
    if not os.path.isfile(runner_py):
        return {
            "ok": False,
            "error": "Unit test suite not deployed at /config/testing/run_tests.py. Run deploy.ps1 first.",
            "runner_available": False,
        }

    reports_dir = hass.config.path("testing", "reports")
    xml_path = os.path.join(reports_dir, "coverage.xml")
    json_path = os.path.join(reports_dir, "test_results.json")

    safe_trigger = re.sub(r"[^A-Za-z0-9_.:-]", "", str(trigger or "manual")).lstrip("-")[:64] or "manual"
    try:
        safe_threshold = max(0.0, min(100.0, float(threshold)))
    except (TypeError, ValueError):
        safe_threshold = 80.0

    async with _TEST_RUN_LOCK:
        _TEST_RUN_STATE["running"] = True
        _TEST_RUN_STATE["started_at"] = now_ny().isoformat()
        _TEST_RUN_STATE["trigger"] = safe_trigger
        t0 = time.monotonic()
        try:
            await hass.async_add_executor_job(lambda: os.makedirs(reports_dir, exist_ok=True))
            # Static python3 binary, fixed relative runner/report paths under cwd=config_dir, and sanitized CLI args.
            if all_backend:
                proc = await asyncio.create_subprocess_exec(
                    "python3",
                    "testing/run_tests.py",
                    "--threshold",
                    str(safe_threshold),
                    "--filename-prefix",
                    "custom_components/home_hub",
                    "--source-dir",
                    ".",
                    "--xml",
                    "testing/reports/coverage.xml",
                    "--json",
                    "testing/reports/test_results.json",
                    "--trigger",
                    safe_trigger,
                    "--verbosity",
                    "1",
                    "--all-backend",
                    cwd=hass.config.config_dir,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
            else:
                proc = await asyncio.create_subprocess_exec(
                    "python3",
                    "testing/run_tests.py",
                    "--threshold",
                    str(safe_threshold),
                    "--filename-prefix",
                    "custom_components/home_hub",
                    "--source-dir",
                    ".",
                    "--xml",
                    "testing/reports/coverage.xml",
                    "--json",
                    "testing/reports/test_results.json",
                    "--trigger",
                    safe_trigger,
                    "--verbosity",
                    "1",
                    cwd=hass.config.config_dir,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
            except asyncio.TimeoutError:
                try:
                    proc.kill()
                    await proc.wait()
                except Exception:
                    pass
                return {
                    "ok": False,
                    "error": f"Unit test run timed out after {int(timeout)}s",
                    "runner_available": True,
                }

            duration = round(time.monotonic() - t0, 2)
            raw_out = (stdout_b or b"").decode("utf-8", errors="replace")
            raw_err = (stderr_b or b"").decode("utf-8", errors="replace")

            def _read_artifacts() -> tuple[dict[str, Any] | None, bytes]:
                parsed: dict[str, Any] | None = None
                if os.path.isfile(json_path):
                    try:
                        parsed = json.loads(Path(json_path).read_text(encoding="utf-8"))
                    except Exception:
                        parsed = None
                xml_b = b""
                if os.path.isfile(xml_path):
                    try:
                        xml_b = Path(xml_path).read_bytes()
                    except OSError:
                        xml_b = b""
                return parsed, xml_b

            parsed_json, xml_bytes = await hass.async_add_executor_job(_read_artifacts)

            if parsed_json is None:
                tail = (raw_err or raw_out).strip()[-600:]
                parsed_json = {
                    "schema": "home_hub.unit_tests.v1",
                    "run_at": now_ny().isoformat(),
                    "duration_sec": duration,
                    "trigger": safe_trigger,
                    "passed": False,
                    "tests_passed": False,
                    "coverage_passed": False,
                    "threshold": safe_threshold,
                    "counts": {"total": 0, "passed": 0, "failed": 0, "errors": 1, "skipped": 0},
                    "coverage": {
                        "total_lines": 0,
                        "covered_lines": 0,
                        "missed_lines": 0,
                        "percent": 0.0,
                        "xml_ready": bool(xml_bytes),
                        "xml_path": xml_path if xml_bytes else "",
                    },
                    "modules": [],
                    "suites": [],
                    "tests": [],
                    "error": tail or f"Test runner exited with code {proc.returncode}",
                }

            normalized = normalize_test_run_summary(parsed_json, include_tests=True)
            compact = normalize_test_run_summary(parsed_json, include_tests=False)

            store = await _load_store(hass)
            hist = [h for h in (store["test_results"].get("history") or []) if isinstance(h, dict)]
            hist.insert(0, compact)
            store["test_results"] = {
                "latest": normalized,
                "history": hist[:MAX_TEST_HISTORY],
            }
            await _save_store(hass, store)

            out: dict[str, Any] = {
                "ok": True,
                "runner_available": True,
                "coverage_xml_ready": bool(xml_bytes),
                "latest": normalized,
                "history": hist[:MAX_TEST_HISTORY],
            }
            if include_xml_bytes:
                out["_coverage_xml_bytes"] = xml_bytes
            return out
        except Exception as err:
            _LOGGER.warning("Unit test execution error: %s", err)
            return {"ok": False, "error": f"Unit test execution failed: {err}", "runner_available": True}
        finally:
            _TEST_RUN_STATE["running"] = False
            _TEST_RUN_STATE["started_at"] = ""
            _TEST_RUN_STATE["trigger"] = ""


async def _dispatch_dual_scan(
    hass: HomeAssistant,
    *,
    target_name: str,
    zip_bytes: bytes,
    filename: str,
    sec_tools: list[str],
    run_sonar: bool,
    sonar_project_key: str = "",
    sonar_project_name: str = "",
    run_pre_sonar_tests: bool = False,
) -> dict[str, Any]:
    """Run sec-scanner and/or sonar-runner concurrently using one packaged .zip archive.

    When ``run_sonar`` and ``run_pre_sonar_tests`` are both True, runs the Home Hub unit test
    suite first to generate fresh ``coverage.xml`` and injects both ``coverage.xml`` and
    ``sonar-project.properties`` into the SonarQube archive while sec-scanner starts immediately.
    """
    tasks: list[Any] = []
    if sec_tools:
        tasks.append(
            scanner_conn.async_upload_scan(
                hass,
                target_name=target_name,
                tools=sec_tools,
                zip_bytes=zip_bytes,
                filename=filename,
            )
        )
    else:
        tasks.append(asyncio.sleep(0, result=(False, None, "")))

    test_summary_box: dict[str, Any] = {}

    async def _run_sonar_pipeline() -> tuple[bool, dict[str, Any] | None, str]:
        eff_key = sonar_project_key.strip() or target_to_sonar_key(target_name)
        eff_name = sonar_project_name.strip() or ("Home Assistant" if eff_key == "Home-Assistant" else target_name)
        sonar_zip = zip_bytes
        extra_files: dict[str, bytes] = {}
        has_cov = False

        if run_pre_sonar_tests:
            test_res = await async_run_unit_tests(
                hass,
                trigger=f"pre_sonar:{target_name}",
                all_backend=True,
                include_xml_bytes=True,
            )
            if test_res.get("ok") and test_res.get("latest"):
                test_summary_box["summary"] = normalize_test_run_summary(
                    test_res["latest"], include_tests=False
                )
                xml_b = test_res.get("_coverage_xml_bytes") or b""
                if xml_b:
                    extra_files["coverage.xml"] = xml_b
                    has_cov = True
            elif test_res.get("error"):
                test_summary_box["error"] = str(test_res["error"])

        store_for_props = await _load_store(hass)
        props_txt = build_sonar_project_properties(
            has_python_coverage=has_cov,
            coverage_report_path="coverage.xml",
            suppressions=store_for_props.get("suppressions") or [],
        )
        extra_files["sonar-project.properties"] = props_txt.encode("utf-8")
        sonar_zip = await hass.async_add_executor_job(inject_files_into_zip, zip_bytes, extra_files)

        return await sonar_conn.trigger_runner_scan(
            hass,
            project_key=eff_key,
            project_name=eff_name,
            zip_bytes=sonar_zip,
        )

    if run_sonar:
        tasks.append(_run_sonar_pipeline())
    else:
        tasks.append(asyncio.sleep(0, result=(False, None, "")))

    (sec_ok, sec_job, sec_err), (sq_ok, sq_job, sq_err) = await asyncio.gather(*tasks)

    any_ok = bool((sec_tools and sec_ok) or (run_sonar and sq_ok))
    if not any_ok:
        errs = [e for e in (sec_err if sec_tools else "", sq_err if run_sonar else "") if e]
        return {
            "ok": False,
            "error": " | ".join(errs) or "Scan dispatch failed",
            "test_run": test_summary_box.get("summary"),
            "test_error": test_summary_box.get("error", ""),
        }

    return {
        "ok": True,
        "job": sec_job,
        "sonar_job": sq_job,
        "scanner_error": sec_err if (sec_tools and not sec_ok) else "",
        "sonar_error": sq_err if (run_sonar and not sq_ok) else "",
        "test_run": test_summary_box.get("summary"),
        "test_error": test_summary_box.get("error", ""),
    }


async def async_scan_ha_target(
    hass: HomeAssistant,
    *,
    target_id: str = "ha_home_hub",
    subpath: str = "",
    target_name: str = "",
    tools: Any = None,
    sonar_project_key: str = "",
) -> dict[str, Any]:
    """Package a Home Assistant preset or custom subpath in memory and submit to sec-scanner and/or SonarQube."""
    store = await _load_store(hass)
    all_t = {t["id"]: t for t in _all_targets(store)}
    preset = all_t.get(str(target_id or "").strip())

    config_root = hass.config.config_dir
    rel_paths: list[str] = []
    root_yaml_only = False
    include_root_yaml = False
    eff_target_name = ""
    default_tools: list[str] = ["gitleaks", "semgrep"]

    if subpath:
        ok_p, abs_p, clean_rel = resolve_safe_subpath(config_root, subpath)
        if not ok_p or not os.path.exists(abs_p):
            return {"ok": False, "error": f"Invalid or missing HA path: {subpath}"}
        rel_paths = [clean_rel]
        eff_target_name = sanitize_target_name(target_name or f"ha-{clean_rel.replace('/', '-')}")
    elif preset and preset.get("kind") in ("ha_path", "ha_yaml", "ha_full"):
        rel_paths = list(preset.get("paths") or ([preset["path"]] if preset.get("path") else []))
        root_yaml_only = bool(preset.get("root_yaml_only"))
        include_root_yaml = bool(preset.get("include_root_yaml"))
        eff_target_name = sanitize_target_name(target_name or preset.get("target_name") or preset.get("name"))
        default_tools = list(preset.get("default_tools") or ["gitleaks", "semgrep"])
    else:
        return {"ok": False, "error": f"Unknown HA scan target: {target_id}"}

    sec_tools, run_sonar = split_requested_tools(tools, default_tools)

    packed = await hass.async_add_executor_job(
        lambda: build_zip_from_ha_paths(
            config_root,
            rel_paths,
            root_yaml_only=root_yaml_only,
            include_root_yaml=include_root_yaml,
        )
    )
    if packed["files_packed"] <= 0 or not packed["zip_bytes"]:
        return {
            "ok": False,
            "error": "No scannable files were found in the selected Home Assistant path.",
        }

    includes_backend = any("home_hub" in str(p or "").lower() for p in rel_paths)
    runner_exists = os.path.isfile(hass.config.path("testing", "run_tests.py"))

    dispatched = await _dispatch_dual_scan(
        hass,
        target_name=eff_target_name,
        zip_bytes=packed["zip_bytes"],
        filename=f"{eff_target_name}.zip",
        sec_tools=sec_tools,
        run_sonar=run_sonar,
        sonar_project_key=sonar_project_key or "Home-Assistant",
        sonar_project_name="Home Assistant",
        run_pre_sonar_tests=bool(run_sonar and includes_backend and runner_exists),
    )
    if not dispatched.get("ok"):
        return dispatched

    return {
        **dispatched,
        "packaging": {
            "files_packed": packed["files_packed"],
            "zip_size": packed["zip_size"],
            "raw_bytes": packed["raw_bytes"],
            "skipped": packed["skipped"],
        },
    }


async def async_scan_openapi_target(
    hass: HomeAssistant,
    *,
    target_id: str = "",
    url: str = "",
    target_name: str = "",
    tools: Any = None,
) -> dict[str, Any]:
    """Fetch a local LAN OpenAPI spec, zip it in memory, and submit to sec-scanner."""
    store = await _load_store(hass)
    all_t = {t["id"]: t for t in _all_targets(store)}
    preset = all_t.get(str(target_id or "").strip()) if target_id else None

    eff_url = str(url or (preset.get("url") if preset else "") or "").strip()
    eff_name = sanitize_target_name(
        target_name or (preset.get("target_name") if preset else "") or "lan-openapi-spec"
    )
    eff_tools = normalize_tools(tools, (preset.get("default_tools") if preset else None) or ["vacuum"])

    ok_f, raw_bytes, fname, ferr = await scanner_conn.async_fetch_lan_spec(hass, eff_url)
    if not ok_f:
        return {"ok": False, "error": ferr}

    zip_bytes = await hass.async_add_executor_job(wrap_single_file_as_zip, fname, raw_bytes)
    ok, job, err = await scanner_conn.async_upload_scan(
        hass,
        target_name=eff_name,
        tools=eff_tools,
        zip_bytes=zip_bytes,
        filename=f"{eff_name}.zip",
    )
    if not ok or job is None:
        return {"ok": False, "error": err or "Scanner upload failed"}

    return {
        "ok": True,
        "job": job,
        "packaging": {
            "files_packed": 1,
            "zip_size": len(zip_bytes),
            "raw_bytes": len(raw_bytes),
            "source_url": eff_url,
        },
    }


async def async_upload_custom_scan(
    hass: HomeAssistant,
    *,
    file_b64: str,
    filename: str = "archive.zip",
    target_name: str = "",
    tools: Any = None,
    sonar_project_key: str = "",
) -> dict[str, Any]:
    """Decode a base64 .zip or single spec/source file and submit it to sec-scanner and/or SonarQube."""
    raw_b64 = str(file_b64 or "").strip()
    if not raw_b64:
        return {"ok": False, "error": "Missing file payload"}
    if "," in raw_b64 and raw_b64[:64].lower().startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]

    try:
        decoded = await hass.async_add_executor_job(base64.b64decode, raw_b64)
    except Exception as err:
        return {"ok": False, "error": f"Invalid base64 upload: {err}"}

    if not decoded:
        return {"ok": False, "error": "Uploaded file is empty"}
    if len(decoded) > MAX_UPLOAD_BYTES:
        return {"ok": False, "error": f"Upload exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MB limit"}

    clean_fname = os.path.basename(str(filename or "archive.zip").replace("\\", "/")) or "archive.zip"
    default_tname = os.path.splitext(clean_fname)[0] or "uploaded-project"
    eff_target_name = sanitize_target_name(target_name or default_tname)
    is_spec_file = clean_fname.lower().endswith((".json", ".yaml", ".yml"))
    sec_tools, run_sonar = split_requested_tools(tools, ["vacuum"] if is_spec_file else ["gitleaks", "semgrep"])

    def _prepare_zip() -> tuple[bytes, str]:
        if decoded[:4] == b"PK\x03\x04":
            try:
                if zipfile.is_zipfile(io.BytesIO(decoded)):
                    out_fn = clean_fname if clean_fname.lower().endswith(".zip") else f"{eff_target_name}.zip"
                    return decoded, out_fn
            except Exception:
                pass
        return wrap_single_file_as_zip(clean_fname, decoded), f"{eff_target_name}.zip"

    zip_bytes, out_filename = await hass.async_add_executor_job(_prepare_zip)
    dispatched = await _dispatch_dual_scan(
        hass,
        target_name=eff_target_name,
        zip_bytes=zip_bytes,
        filename=out_filename,
        sec_tools=sec_tools,
        run_sonar=run_sonar,
        sonar_project_key=sonar_project_key or target_to_sonar_key(eff_target_name),
        sonar_project_name=eff_target_name,
    )
    if not dispatched.get("ok"):
        return dispatched

    return {
        **dispatched,
        "packaging": {
            "zip_size": len(zip_bytes),
            "raw_bytes": len(decoded),
            "filename": out_filename,
        },
    }


# --- Configuration & SonarQube Orchestration ---


async def async_save_config(
    hass: HomeAssistant,
    *,
    api_key: str = "",
    scanner_url: str = "",
    sonarqube_api_key: str = "",
    sonarqube_url: str = "",
    sonarqube_runner_url: str = "",
) -> dict[str, Any]:
    """Save sec-scanner & SonarQube URLs to /config/.env and API keys to /config/secrets.yaml."""
    clean_url = str(scanner_url or "").strip().rstrip("/")
    clean_key = str(api_key or "").strip()
    clean_sq_url = str(sonarqube_url or "").strip().rstrip("/")
    clean_sq_runner_url = str(sonarqube_runner_url or "").strip().rstrip("/")
    clean_sq_key = str(sonarqube_api_key or "").strip()

    env_dirty = False
    if clean_url:
        valid, norm_url, err = validate_lan_spec_url(clean_url)
        if not valid:
            return {"ok": False, "error": err}
        await hass.async_add_executor_job(_upsert_env_key_sync, hass, "SEC_SCANNER_URL", norm_url.rstrip("/"))
        env_dirty = True

    if clean_sq_url:
        valid_sq, norm_sq_url, err_sq = validate_lan_spec_url(clean_sq_url)
        if not valid_sq:
            return {"ok": False, "error": err_sq}
        await hass.async_add_executor_job(_upsert_env_key_sync, hass, "SONARQUBE_URL", norm_sq_url.rstrip("/"))
        env_dirty = True

    if clean_sq_runner_url:
        valid_sr, norm_sr_url, err_sr = validate_lan_spec_url(clean_sq_runner_url)
        if not valid_sr:
            return {"ok": False, "error": err_sr}
        await hass.async_add_executor_job(_upsert_env_key_sync, hass, "SONARQUBE_RUNNER_URL", norm_sr_url.rstrip("/"))
        env_dirty = True

    if env_dirty:
        await hass.async_add_executor_job(env_config.reload_env)

    secret_updates: dict[str, str] = {}
    if clean_key:
        secret_updates["sec_scanner_api_key"] = clean_key
    if clean_sq_key:
        secret_updates["sonarqube_api_key"] = clean_sq_key
    if secret_updates:
        await hass.async_add_executor_job(
            lambda: secrets_config.upsert_secrets_sync(
                secret_updates,
                hass=hass,
                section_comment="Security Scanner & SonarQube",
            )
        )

    health, sonar_status, sonar_runner = await asyncio.gather(
        scanner_conn.async_get_health(hass, timeout=6.0),
        sonar_conn.get_status(hass, timeout=6.0),
        sonar_conn.get_runner_health(hass, timeout=4.0),
    )
    scans_ok = False
    scans_err = ""
    if health.get("api_key_configured") and health.get("online"):
        scans_ok, _scans, scans_err = await scanner_conn.async_list_scans(hass, limit=5, timeout=8.0)

    return {
        "ok": True,
        "scanner": {
            "url": health.get("url") or env_config.SEC_SCANNER_URL,
            "online": bool(health.get("online")),
            "api_key_configured": bool(health.get("api_key_configured")),
            "auth_verified": scans_ok,
            "auth_error": scans_err,
            "health_error": health.get("error") or "",
            "tools": health.get("tools") or {},
        },
        "sonarqube": {
            **sonar_status,
            "runner": sonar_runner,
        },
    }


async def async_get_sonarqube_status(
    hass: HomeAssistant,
    *,
    project_key: str = "",
    limit: int = 2000,
) -> dict[str, Any]:
    """Fetch SonarQube server status, runner status, project list, and selected project summary & open issues."""
    status, runner = await asyncio.gather(
        sonar_conn.get_status(hass, timeout=6.0),
        sonar_conn.get_runner_health(hass, timeout=4.0),
    )
    runner_jobs = await sonar_conn.list_runner_jobs(hass, timeout=5.0) if runner.get("online") else []
    projects: list[dict[str, Any]] = []
    projects_error = ""
    selected_key = str(project_key or "").strip()
    summary: dict[str, Any] | None = None
    issues: list[dict[str, Any]] = []
    total_issues = 0
    issues_error = ""

    if status.get("online") and status.get("api_key_configured"):
        try:
            projects = await sonar_conn.list_projects(hass, timeout=10.0)
        except Exception as err:
            projects_error = str(err)

        if projects:
            if not selected_key or not any(p.get("key") == selected_key for p in projects):
                selected_key = str(projects[0].get("key") or "")

        if selected_key:
            sum_task = sonar_conn.get_project_summary(hass, selected_key, timeout=12.0)
            iss_task = sonar_conn.get_project_issues_paged(hass, selected_key, limit=limit, timeout=15.0)
            sum_res, iss_res = await asyncio.gather(sum_task, iss_task, return_exceptions=True)
            if isinstance(sum_res, dict):
                summary = sum_res
            elif isinstance(sum_res, Exception):
                summary = {"ok": False, "error": str(sum_res)}
            if isinstance(iss_res, dict):
                issues = list(iss_res.get("issues") or [])
                total_issues = int(iss_res.get("total") or len(issues))
            elif isinstance(iss_res, Exception):
                issues_error = str(iss_res)

    store = await _load_store(hass)
    suppressions = store.get("suppressions") or []
    active_issues, suppressed_issues = apply_suppressions_to_sonar_issues(
        issues,
        suppressions,
        project_key=selected_key,
    )

    return {
        "ok": True,
        "timestamp": now_ny().isoformat(),
        "server": status,
        "runner": runner,
        "runner_jobs": runner_jobs[:15],
        "projects": projects,
        "projects_error": projects_error,
        "selected_project": selected_key,
        "summary": summary,
        "issues": issues,
        "total_issues": max(total_issues, len(issues)),
        "active_issues_count": len(active_issues),
        "suppressed_count": len(suppressed_issues),
        "suppressions": suppressions,
        "issues_error": issues_error,
    }


async def async_get_sonarqube_project(
    hass: HomeAssistant,
    project_key: str,
    *,
    limit: int = 2000,
) -> dict[str, Any]:
    """Fetch Quality Gate, measures, and open issues for a single SonarQube project."""
    clean_key = str(project_key or "").strip()
    if not clean_key:
        return {"ok": False, "error": "Missing project_key"}

    sum_task = sonar_conn.get_project_summary(hass, clean_key, timeout=12.0)
    iss_task = sonar_conn.get_project_issues_paged(hass, clean_key, limit=limit, timeout=15.0)
    sum_res, iss_res = await asyncio.gather(sum_task, iss_task, return_exceptions=True)

    summary = sum_res if isinstance(sum_res, dict) else {"ok": False, "error": str(sum_res)}
    issues: list[dict[str, Any]] = list(iss_res.get("issues") or []) if isinstance(iss_res, dict) else []
    total_issues = int(iss_res.get("total") or len(issues)) if isinstance(iss_res, dict) else len(issues)
    issues_error = str(iss_res) if isinstance(iss_res, Exception) else ""

    if not summary.get("ok") and issues_error:
        return {"ok": False, "error": summary.get("error") or issues_error}

    store = await _load_store(hass)
    suppressions = store.get("suppressions") or []
    active_issues, suppressed_issues = apply_suppressions_to_sonar_issues(
        issues,
        suppressions,
        project_key=clean_key,
    )

    return {
        "ok": True,
        "project_key": clean_key,
        "summary": summary,
        "issues": issues,
        "total_issues": max(total_issues, len(issues)),
        "active_issues_count": len(active_issues),
        "suppressed_count": len(suppressed_issues),
        "suppressions": suppressions,
        "issues_error": issues_error,
    }


async def async_create_sonarqube_project(
    hass: HomeAssistant,
    *,
    project_key: str,
    name: str,
) -> dict[str, Any]:
    """Provision a new SonarQube project and return refreshed project list."""
    res = await sonar_conn.create_project(hass, project_key, name, timeout=12.0)
    if not res.get("ok"):
        return res
    projects: list[dict[str, Any]] = []
    try:
        projects = await sonar_conn.list_projects(hass, timeout=10.0)
    except Exception:
        pass
    return {
        "ok": True,
        "project": res.get("project"),
        "projects": projects,
    }


async def async_get_sonarqube_breakdown(
    hass: HomeAssistant,
    project_key: str = "",
) -> dict[str, Any]:
    """Return folder, language, and per-file Lines of Code breakdown for a SonarQube project."""
    clean_key = str(project_key or "").strip() or "Home-Assistant"
    return await sonar_conn.get_project_ncloc_breakdown(hass, clean_key, timeout=15.0)


# --- Custom Targets & False-Positive Suppressions ---


async def async_save_custom_target(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Create or update a user-defined custom scan target (HA subpath or LAN OpenAPI URL)."""
    kind = str(params.get("kind") or "openapi_url").strip().lower()
    if kind not in ("ha_path", "openapi_url"):
        return {"ok": False, "error": "Target kind must be 'ha_path' or 'openapi_url'"}

    name = str(params.get("name") or "").strip()[:60]
    if not name:
        return {"ok": False, "error": "Target name is required"}
    target_name = sanitize_target_name(params.get("target_name") or name)
    description = str(params.get("description") or "").strip()[:160]
    default_tools = normalize_tools(
        params.get("default_tools") or params.get("tools"),
        ["vacuum"] if kind == "openapi_url" else ["gitleaks", "semgrep"],
    )

    entry: dict[str, Any] = {
        "id": str(params.get("id") or "").strip() or f"custom_{uuid.uuid4().hex[:8]}",
        "name": name,
        "target_name": target_name,
        "kind": kind,
        "description": description,
        "default_tools": default_tools,
        "icon": "📐" if kind == "openapi_url" else "📁",
    }

    if kind == "openapi_url":
        raw_url = str(params.get("url") or "").strip()
        valid, clean_url, err = validate_lan_spec_url(raw_url)
        if not valid:
            return {"ok": False, "error": err}
        entry["url"] = clean_url
        if not entry["description"]:
            entry["description"] = f"LAN OpenAPI spec at {clean_url}"
    else:
        raw_path = str(params.get("path") or "").strip()
        ok_p, abs_p, clean_rel = resolve_safe_subpath(hass.config.config_dir, raw_path)
        if not ok_p or not os.path.exists(abs_p):
            return {"ok": False, "error": f"Path not found inside HA /config: {raw_path}"}
        entry["path"] = clean_rel
        entry["paths"] = [clean_rel]
        if not entry["description"]:
            entry["description"] = f"HA config path: /config/{clean_rel}"

    store = await _load_store(hass)
    targets = [t for t in store["custom_targets"] if isinstance(t, dict) and t.get("id") != entry["id"]]
    targets.append(entry)
    store["custom_targets"] = targets
    await _save_store(hass, store)
    return {"ok": True, "target": entry, "targets": _all_targets(store)}


async def async_delete_custom_target(hass: HomeAssistant, target_id: str) -> dict[str, Any]:
    """Remove a user-defined custom scan target."""
    tid = str(target_id or "").strip()
    if not tid:
        return {"ok": False, "error": "Missing target id"}
    store = await _load_store(hass)
    before = len(store["custom_targets"])
    store["custom_targets"] = [
        t for t in store["custom_targets"] if isinstance(t, dict) and t.get("id") != tid
    ]
    if len(store["custom_targets"]) == before:
        return {"ok": False, "error": "Custom target not found"}
    await _save_store(hass, store)
    return {"ok": True, "targets": _all_targets(store)}


async def async_add_suppression(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Persist a new false-positive suppression rule for future scanner/SonarQube runs."""
    raw = {
        "id": str(params.get("id") or "").strip(),
        "source": str(params.get("source") or "scanner").strip().lower(),
        "rule_id": str(params.get("rule_id") or params.get("rule") or "").strip(),
        "file": str(params.get("file") or "").strip(),
        "target": str(params.get("target") or "").strip(),
        "reason": str(params.get("reason") or "").strip() or "Accepted false positive",
        "created_at": now_ny().isoformat(),
    }
    entry = normalize_suppression(raw)
    if entry is None:
        return {"ok": False, "error": "rule_id is required to add a suppression"}

    store = await _load_store(hass)
    sups = [s for s in (store.get("suppressions") or []) if s.get("id") != entry["id"]]
    sups.append(entry)
    store["suppressions"] = sups
    store["suppressions_seeded"] = True
    await _save_store(hass, store)
    _clear_suppression_cache(hass)

    sonar_sync: dict[str, Any] | None = None
    if entry["source"] in ("sonarqube", "any"):
        p_key = str(params.get("project_key") or entry.get("target") or "Home-Assistant").strip() or "Home-Assistant"
        try:
            sonar_sync = await sonar_conn.sync_suppressions_to_project(hass, p_key, [entry])
        except Exception as err:
            sonar_sync = {"ok": False, "error": str(err), "matched": 0, "transitioned": 0}

    return {"ok": True, "suppression": entry, "suppressions": sups, "sonar_sync": sonar_sync}


async def async_delete_suppression(
    hass: HomeAssistant,
    sup_id: str,
    *,
    project_key: str = "",
) -> dict[str, Any]:
    """Delete a persisted false-positive suppression rule by id (and reopen matching SonarQube issues)."""
    clean_id = str(sup_id or "").strip()
    if not clean_id:
        return {"ok": False, "error": "Missing suppression id"}
    store = await _load_store(hass)
    before = list(store.get("suppressions") or [])
    removed = next((s for s in before if s.get("id") == clean_id), None)
    after = [s for s in before if s.get("id") != clean_id]
    if removed is None:
        return {"ok": False, "error": "Suppression not found"}
    store["suppressions"] = after
    store["suppressions_seeded"] = True
    await _save_store(hass, store)
    _clear_suppression_cache(hass)

    sonar_sync: dict[str, Any] | None = None
    if str(removed.get("source") or "").lower() in ("sonarqube", "any"):
        p_key = str(project_key or removed.get("target") or "Home-Assistant").strip() or "Home-Assistant"
        try:
            sonar_sync = await sonar_conn.reopen_suppressed_in_project(hass, p_key, removed)
        except Exception as err:
            sonar_sync = {"ok": False, "error": str(err), "reopened": 0}

    return {"ok": True, "suppressions": after, "sonar_sync": sonar_sync}


async def async_sync_suppressions_to_sonarqube(
    hass: HomeAssistant,
    project_key: str = "",
) -> dict[str, Any]:
    """Push all active SonarQube/Any suppression rules in HA directly to SonarQube."""
    store = await _load_store(hass)
    sups = list(store.get("suppressions") or [])
    p_key = str(project_key or "").strip() or "Home-Assistant"
    return await sonar_conn.sync_suppressions_to_project(hass, p_key, sups)


# --- WebSocket Service Registration & HTTP Handler ---


def _ensure_security_engine(hass: HomeAssistant) -> None:
    """Hot-register HA WebSocket-callable Security Hub services (zero restart required)."""
    hass.data.setdefault(DOMAIN, {})

    async def _svc_upload_scan(call: Any) -> dict[str, Any]:
        return await async_upload_custom_scan(
            hass,
            file_b64=str(call.data.get("file_b64") or ""),
            filename=str(call.data.get("filename") or "archive.zip"),
            target_name=str(call.data.get("target_name") or ""),
            tools=call.data.get("tools"),
            sonar_project_key=str(call.data.get("sonar_project_key") or ""),
        )

    async def _svc_save_config(call: Any) -> dict[str, Any]:
        return await async_save_config(
            hass,
            api_key=str(call.data.get("api_key") or ""),
            scanner_url=str(call.data.get("scanner_url") or ""),
            sonarqube_api_key=str(call.data.get("sonarqube_api_key") or ""),
            sonarqube_url=str(call.data.get("sonarqube_url") or ""),
            sonarqube_runner_url=str(call.data.get("sonarqube_runner_url") or ""),
        )

    async def _svc_scan_ha(call: Any) -> dict[str, Any]:
        return await async_scan_ha_target(
            hass,
            target_id=str(call.data.get("target_id") or "ha_home_hub"),
            subpath=str(call.data.get("subpath") or ""),
            target_name=str(call.data.get("target_name") or ""),
            tools=call.data.get("tools"),
            sonar_project_key=str(call.data.get("sonar_project_key") or ""),
        )

    async def _svc_run_tests(call: Any) -> dict[str, Any]:
        all_b = str(call.data.get("all_backend") or "").strip().lower() in ("1", "true", "yes")
        return await async_run_unit_tests(
            hass,
            trigger=str(call.data.get("trigger") or "manual"),
            all_backend=all_b,
        )

    try:
        hass.services.async_register(
            DOMAIN,
            "security_upload_scan",
            _svc_upload_scan,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "security_save_config",
            _svc_save_config,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "security_scan_ha",
            _svc_scan_ha,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "security_run_tests",
            _svc_run_tests,
            supports_response=SupportsResponse.OPTIONAL,
        )
    except Exception as err:
        _LOGGER.debug("Register security HA services error: %s", err)


async def handle_security_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP GET/POST handler for action=security_hub."""
    _ensure_security_engine(hass)
    params: dict[str, Any] = dict(request.query)
    if request.method.upper() == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                params.update(body)
        except Exception as err:
            return web.json_response({"ok": False, "error": f"Invalid JSON body: {err}"}, status=400)

    cmd = str(params.get("cmd") or "status").strip().lower()

    if cmd == "status":
        inc_oa = str(params.get("include_openapi") or "").strip().lower() in ("1", "true", "yes")
        return web.json_response(await async_get_status(hass, include_openapi=inc_oa))

    if cmd == "health":
        health = await scanner_conn.async_get_health(hass, timeout=6.0)
        res: dict[str, Any] = {"ok": True, "scanner": health}
        if str(params.get("include_openapi") or "").strip().lower() in ("1", "true", "yes"):
            oa_ok, oa_doc = await scanner_conn.async_get_openapi(hass, timeout=6.0)
            res["openapi_ok"] = oa_ok
            res["openapi"] = oa_doc if oa_ok else None
        return web.json_response(res)

    if cmd == "scans":
        limit = 50
        try:
            limit = max(1, min(200, int(params.get("limit") or 50)))
        except (TypeError, ValueError):
            limit = 50
        ok, scans, err = await scanner_conn.async_list_scans(hass, limit=limit)
        if not ok:
            return web.json_response({"ok": False, "error": err, "scans": []})
        return web.json_response({"ok": True, "scans": scans})

    if cmd == "scan_detail":
        job_id = str(params.get("job_id") or "").strip()
        return web.json_response(await async_get_scan_detail(hass, job_id))

    if cmd == "export":
        job_id = str(params.get("job_id") or "").strip()
        fmt = str(params.get("format") or "md").strip().lower()
        if fmt not in ("md", "markdown", "prompt", "sarif", "json"):
            return web.json_response({"ok": False, "error": f"Unsupported export format: {fmt}"}, status=400)
        detail_res = await async_get_scan_detail(hass, job_id)
        if not detail_res.get("ok") or not detail_res.get("scan"):
            return web.json_response(detail_res, status=404)

        scan = detail_res["scan"]
        diff = detail_res.get("diff")
        new_only = str(params.get("new_only") or "").strip().lower() in ("1", "true", "yes")
        include_suppressed = str(params.get("include_suppressed") or "").strip().lower() in ("1", "true", "yes")
        base_findings = [
            f for f in (scan.get("findings") or [])
            if include_suppressed or not f.get("suppressed")
        ]
        filtered = filter_findings(
            base_findings,
            severity=str(params.get("severity") or ""),
            tool=str(params.get("tool") or ""),
            new_only=new_only,
            query=str(params.get("q") or ""),
        )

        if fmt == "sarif":
            ext = "sarif"
            ctype = "application/sarif+json"
            content_str = json.dumps(format_report_sarif(scan, filtered), indent=2)
        elif fmt == "json":
            ext = "json"
            ctype = "application/json"
            content_str = json.dumps(format_report_json(scan, filtered, diff=diff), indent=2)
        else:
            ext = "md"
            ctype = "text/markdown"
            prompt_mode = fmt in ("md", "prompt")
            content_str = format_report_markdown(scan, filtered, diff=diff, prompt_mode=prompt_mode)

        filename = build_export_filename(scan, ext)
        as_download = str(params.get("download") or "").strip().lower() in ("1", "true", "yes")
        if as_download:
            return web.Response(
                text=content_str,
                content_type=ctype,
                charset="utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="{filename}"',
                    "Cache-Control": "no-store",
                },
            )
        return web.json_response({
            "ok": True,
            "job_id": scan.get("job_id"),
            "target_name": scan.get("target_name"),
            "format": ext,
            "filename": filename,
            "content_type": ctype,
            "count": len(filtered),
            "total_count": len(scan.get("findings") or []),
            "content": content_str,
        })

    if cmd == "scan_ha":
        return web.json_response(
            await async_scan_ha_target(
                hass,
                target_id=str(params.get("target_id") or "ha_home_hub"),
                subpath=str(params.get("subpath") or ""),
                target_name=str(params.get("target_name") or ""),
                tools=params.get("tools"),
                sonar_project_key=str(params.get("sonar_project_key") or ""),
            )
        )

    if cmd == "scan_openapi":
        return web.json_response(
            await async_scan_openapi_target(
                hass,
                target_id=str(params.get("target_id") or ""),
                url=str(params.get("url") or ""),
                target_name=str(params.get("target_name") or ""),
                tools=params.get("tools"),
            )
        )

    if cmd == "scan_upload":
        return web.json_response(
            await async_upload_custom_scan(
                hass,
                file_b64=str(params.get("file_b64") or ""),
                filename=str(params.get("filename") or "archive.zip"),
                target_name=str(params.get("target_name") or ""),
                tools=params.get("tools"),
                sonar_project_key=str(params.get("sonar_project_key") or ""),
            )
        )

    if cmd == "save_config":
        # Reject API keys on GET query strings so credentials never appear in HTTP access logs or browser history
        if request.method.upper() != "POST" and (params.get("api_key") or params.get("sonarqube_api_key")):
            return web.json_response(
                {"ok": False, "error": "Use WebSocket service or POST body to save API key"},
                status=400,
            )
        return web.json_response(
            await async_save_config(
                hass,
                api_key=str(params.get("api_key") or ""),
                scanner_url=str(params.get("scanner_url") or ""),
                sonarqube_api_key=str(params.get("sonarqube_api_key") or ""),
                sonarqube_url=str(params.get("sonarqube_url") or ""),
                sonarqube_runner_url=str(params.get("sonarqube_runner_url") or ""),
            )
        )

    if cmd == "sonarqube_status":
        try:
            lim = max(1, min(2000, int(params.get("limit") or 2000)))
        except (TypeError, ValueError):
            lim = 2000
        return web.json_response(
            await async_get_sonarqube_status(
                hass,
                project_key=str(params.get("project_key") or ""),
                limit=lim,
            )
        )

    if cmd == "sonarqube_project":
        try:
            lim = max(1, min(2000, int(params.get("limit") or 2000)))
        except (TypeError, ValueError):
            lim = 2000
        return web.json_response(
            await async_get_sonarqube_project(
                hass,
                project_key=str(params.get("project_key") or ""),
                limit=lim,
            )
        )

    if cmd == "sonarqube_create_project":
        return web.json_response(
            await async_create_sonarqube_project(
                hass,
                project_key=str(params.get("project_key") or params.get("project") or ""),
                name=str(params.get("name") or ""),
            )
        )

    if cmd == "sonarqube_breakdown":
        return web.json_response(
            await async_get_sonarqube_breakdown(
                hass,
                project_key=str(params.get("project_key") or ""),
            )
        )

    if cmd == "test_results":
        return web.json_response(await async_get_test_results(hass))

    if cmd == "run_tests":
        all_b = str(params.get("all_backend") or "").strip().lower() in ("1", "true", "yes")
        return web.json_response(
            await async_run_unit_tests(
                hass,
                trigger=str(params.get("trigger") or "manual"),
                all_backend=all_b,
            )
        )

    if cmd == "save_target":
        return web.json_response(await async_save_custom_target(hass, params))

    if cmd == "delete_target":
        return web.json_response(
            await async_delete_custom_target(hass, str(params.get("id") or params.get("target_id") or ""))
        )

    if cmd == "suppressions":
        store = await _load_store(hass)
        return web.json_response({"ok": True, "suppressions": store.get("suppressions") or []})

    if cmd == "add_suppression":
        return web.json_response(await async_add_suppression(hass, params))

    if cmd == "delete_suppression":
        return web.json_response(
            await async_delete_suppression(
                hass,
                str(params.get("id") or params.get("suppression_id") or ""),
                project_key=str(params.get("project_key") or ""),
            )
        )

    if cmd == "sync_suppressions_sonarqube":
        return web.json_response(
            await async_sync_suppressions_to_sonarqube(
                hass,
                project_key=str(params.get("project_key") or ""),
            )
        )

    return web.json_response({"ok": False, "error": f"Unknown security_hub cmd: {cmd}"}, status=400)
