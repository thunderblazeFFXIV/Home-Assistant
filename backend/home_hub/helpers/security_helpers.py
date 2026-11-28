"""Pure, side-effect-free helpers for Security Scanner Hub (zero HA / aiohttp imports).

Handles scanner tool validation, severity & report normalization, fingerprint-based
finding diffing, safe LAN OpenAPI URL validation, traversal-safe in-memory ZIP
packaging, Markdown/SARIF/JSON report export, SonarQube metric/issue parsing,
unit test summary normalization, and persistent false-positive suppressions.
"""

from __future__ import annotations

from datetime import datetime
import fnmatch
import hashlib
import io
import ipaddress
import json
import os
import re
from typing import Any, Iterable
from urllib.parse import urlparse
import zipfile

from .network_helpers import is_lan_ip

# ---------------------------------------------------------------------------
# Scanner Constants, Severity Aliases & Built-In HA Target Presets
# ---------------------------------------------------------------------------

VALID_TOOLS: tuple[str, ...] = ("gitleaks", "semgrep", "vacuum")
ALL_SCAN_TOOLS: tuple[str, ...] = ("gitleaks", "semgrep", "vacuum", "sonarqube")
SEVERITY_ORDER: tuple[str, ...] = ("critical", "high", "medium", "low", "info")

_SEVERITY_ALIASES: dict[str, str] = {
    "crit": "critical",
    "critical": "critical",
    "blocker": "critical",
    "fatal": "critical",
    "high": "high",
    "error": "high",
    "err": "high",
    "severe": "high",
    "med": "medium",
    "medium": "medium",
    "moderate": "medium",
    "warn": "medium",
    "warning": "medium",
    "low": "low",
    "minor": "low",
    "info": "info",
    "informational": "info",
    "note": "info",
    "hint": "info",
    "suggestion": "info",
    "style": "info",
}

_JOB_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_SAFE_TARGET_RE = re.compile(r"[^A-Za-z0-9._\-\s/()]+")

# Files & directories always excluded when packaging HA directories
DEFAULT_EXCLUDED_DIRS: frozenset[str] = frozenset({
    "__pycache__",
    ".git",
    ".hg",
    ".svn",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "node_modules",
    ".storage",
    ".cloud",
    "deps",
    "tts",
    "media",
    "backups",
    "blueprints",
    "image",
    "zigbee2mqtt",
    "esphome",
    "roku_icons",
    "shopping",
})

DEFAULT_EXCLUDED_GLOBS: tuple[str, ...] = (
    "*.db",
    "*.db-*",
    "*.sqlite",
    "*.sqlite*",
    "*.log",
    "*.log.*",
    "*.pyc",
    "*.pyo",
    "*.pyd",
    "*.so",
    "*.dll",
    "*.exe",
    "*.mp3",
    "*.mp4",
    "*.wav",
    "*.ogg",
    "*.jpg",
    "*.jpeg",
    "*.png",
    "*.gif",
    "*.webp",
    "*.ico",
    "*.woff",
    "*.woff2",
    "*.ttf",
    "*.zip",
    "*.tar",
    "*.gz",
    "*.7z",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "_backup*",
    "home-assistant_v2*",
    "secrets.yaml",
    ".env",
    ".HA_VERSION",
    ".uuid",
)

# Curated built-in Home Assistant targets (relative to HA config root)
HA_PRESET_TARGETS: tuple[dict[str, Any], ...] = (
    {
        "id": "ha_home_hub",
        "name": "HA Backend (home_hub)",
        "target_name": "ha-home-hub-backend",
        "kind": "ha_path",
        "description": "Custom Home Hub Python integration (custom_components/home_hub)",
        "paths": ["custom_components/home_hub"],
        "default_tools": ["gitleaks", "semgrep"],
        "icon": "🐍",
    },
    {
        "id": "ha_frontend",
        "name": "HA Frontend (www/hub)",
        "target_name": "ha-home-hub-frontend",
        "kind": "ha_path",
        "description": "Custom Lovelace dashboards & core JS modules (www/hub, excludes static media)",
        "paths": ["www/hub/core", "www/hub/dashboards"],
        "default_tools": ["gitleaks", "semgrep"],
        "icon": "🎨",
    },
    {
        "id": "ha_yaml",
        "name": "HA YAML Configs",
        "target_name": "ha-yaml-configs",
        "kind": "ha_yaml",
        "description": "Root Home Assistant YAML configs & packages (excludes secrets.yaml & .db files)",
        "paths": ["."],
        "root_yaml_only": True,
        "default_tools": ["gitleaks", "semgrep"],
        "icon": "📄",
    },
    {
        "id": "ha_full",
        "name": "HA Full Codebase",
        "target_name": "ha-full-codebase",
        "kind": "ha_full",
        "description": "Backend Python + Frontend JS + Root YAML configs (excludes secrets.yaml & .db)",
        "paths": ["custom_components/home_hub", "www/hub/core", "www/hub/dashboards"],
        "include_root_yaml": True,
        "default_tools": ["gitleaks", "semgrep", "vacuum", "sonarqube"],
        "icon": "🏠",
    },
)


# ---------------------------------------------------------------------------
# Tool Selection, Target Sanitization & Severity Normalization
# ---------------------------------------------------------------------------


def normalize_tools(raw_tools: Any, default: Iterable[str] = ("gitleaks", "semgrep")) -> list[str]:
    """Validate and deduplicate sec-scanner tool names into canonical order."""
    items: list[str] = []
    if isinstance(raw_tools, str):
        items = [p.strip().lower() for p in re.split(r"[,\s;]+", raw_tools) if p.strip()]
    elif isinstance(raw_tools, (list, tuple, set)):
        for it in raw_tools:
            s = str(it or "").strip().lower()
            if s:
                items.append(s)

    seen: set[str] = set()
    out: list[str] = []
    for tool in VALID_TOOLS:
        if tool in items and tool not in seen:
            seen.add(tool)
            out.append(tool)
    if not out:
        for tool in default:
            t = str(tool or "").strip().lower()
            if t in VALID_TOOLS and t not in seen:
                seen.add(t)
                out.append(t)
    return out or ["gitleaks", "semgrep"]


def split_requested_tools(
    raw_tools: Any,
    default: Iterable[str] = ("gitleaks", "semgrep"),
) -> tuple[list[str], bool]:
    """Split user-selected tools into (sec_scanner_tools, run_sonarqube).

    Allows running sec-scanner alone, SonarQube alone, or both in parallel.
    """
    items: list[str] = []
    if isinstance(raw_tools, str):
        items = [p.strip().lower() for p in re.split(r"[,\s;]+", raw_tools) if p.strip()]
    elif isinstance(raw_tools, (list, tuple, set)):
        for it in raw_tools:
            s = str(it or "").strip().lower()
            if s:
                items.append(s)

    if not items:
        items = [str(t or "").strip().lower() for t in default if str(t or "").strip()]

    run_sonar = any(t in ("sonarqube", "sonar") for t in items)
    sec_tools = [t for t in VALID_TOOLS if t in items]
    if not sec_tools and not run_sonar:
        sec_tools = [t for t in VALID_TOOLS if t in default] or ["gitleaks", "semgrep"]
    return sec_tools, run_sonar


def target_to_sonar_key(raw: Any, fallback: str = "Home-Assistant") -> str:
    """Convert a target name into a valid SonarQube projectKey."""
    s = str(raw or "").strip()
    if s.lower().startswith("ha-") or s.lower().startswith("ha_"):
        return "Home-Assistant"
    cleaned = re.sub(r"[^A-Za-z0-9._:-]+", "-", s).strip("-")
    if not cleaned or cleaned.isdigit():
        return fallback
    return cleaned[:200]


def sanitize_target_name(raw: Any, fallback: str = "custom-target") -> str:
    """Clean a scan target name for display and scanner API submission."""
    s = str(raw or "").strip()
    s = s.replace("\\", "/").replace("..", "")
    s = _SAFE_TARGET_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip(" /._-")
    if not s:
        return fallback
    return s[:80]


def is_valid_job_id(job_id: Any) -> bool:
    """Validate scanner job_id before interpolating into /scans/{job_id}."""
    s = str(job_id or "").strip()
    return bool(s and _JOB_ID_RE.match(s) and ".." not in s)


def normalize_severity(raw: Any) -> str:
    """Normalize arbitrary scanner severity strings into critical|high|medium|low|info."""
    s = str(raw or "").strip().lower()
    if not s:
        return "info"
    if s in _SEVERITY_ALIASES:
        return _SEVERITY_ALIASES[s]
    for key, canon in _SEVERITY_ALIASES.items():
        if key in s:
            return canon
    return "info"


def severity_rank(severity: str) -> int:
    """Return sort rank (0=critical .. 4=info)."""
    norm = normalize_severity(severity)
    try:
        return SEVERITY_ORDER.index(norm)
    except ValueError:
        return len(SEVERITY_ORDER)


def extract_error_message(status: int, body_text: str) -> str:
    """Extract a readable error string from FastAPI / HTTP error responses."""
    raw = str(body_text or "").strip()
    if raw:
        try:
            import json

            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                detail = parsed.get("detail")
                if isinstance(detail, list) and detail:
                    first = detail[0]
                    if isinstance(first, dict):
                        loc = ".".join(str(x) for x in (first.get("loc") or []))
                        msg = str(first.get("msg") or "")
                        return f"HTTP {status}: {loc}: {msg}".strip(": ")
                    return f"HTTP {status}: {first}"
                for key in ("detail", "error", "message", "note"):
                    val = parsed.get(key)
                    if val:
                        return f"HTTP {status}: {val}"
        except Exception:
            pass
        return f"HTTP {status}: {raw[:240]}"
    return f"HTTP {status}"


# ---------------------------------------------------------------------------
# Scan Report Normalization & Fingerprint Diff Engine
# ---------------------------------------------------------------------------


def normalize_finding(raw: Any) -> dict[str, Any]:
    """Normalize a single finding object from GET /scans/{job_id}."""
    if not isinstance(raw, dict):
        return {
            "scanner": "unknown",
            "severity": "info",
            "rule_id": "",
            "file": "",
            "line": 0,
            "message": str(raw or ""),
            "snippet": "",
            "fingerprint": "",
        }
    scanner = str(
        raw.get("scanner") or raw.get("tool") or raw.get("engine") or "unknown"
    ).strip().lower()
    severity = normalize_severity(
        raw.get("severity") or raw.get("level") or raw.get("impact") or "info"
    )
    rule_id = str(
        raw.get("rule_id") or raw.get("rule") or raw.get("check_id") or raw.get("code") or ""
    ).strip()
    file_path = str(
        raw.get("file") or raw.get("path") or raw.get("filename") or ""
    ).strip()
    raw_line = raw.get("line") if raw.get("line") is not None else raw.get("start_line")
    try:
        line_num = max(0, int(raw_line or 0))
    except (TypeError, ValueError):
        line_num = 0
    message = str(
        raw.get("message") or raw.get("description") or raw.get("title") or ""
    ).strip()
    snippet = str(
        raw.get("snippet") or raw.get("match") or raw.get("code_snippet") or raw.get("secret") or ""
    ).strip()
    if len(snippet) > 600:
        snippet = snippet[:600] + "…"

    # Derive a stable deterministic fingerprint when the scanner omits a native one so diffs track findings across runs
    fp_raw = f"{scanner}|{rule_id}|{file_path}|{line_num}|{message[:120]}"
    fingerprint = str(raw.get("fingerprint") or "").strip() or hashlib.sha256(
        fp_raw.encode("utf-8", errors="ignore")
    ).hexdigest()[:12]

    return {
        "scanner": scanner,
        "severity": severity,
        "rule_id": rule_id,
        "file": file_path,
        "line": line_num,
        "message": message,
        "snippet": snippet,
        "fingerprint": fingerprint,
    }


def normalize_counts(raw_counts: Any, findings: list[dict[str, Any]] | None = None) -> dict[str, int]:
    """Produce canonical {critical, high, medium, low, info, total} integer counts."""
    counts: dict[str, int] = {k: 0 for k in SEVERITY_ORDER}
    used_raw = False
    if isinstance(raw_counts, dict):
        for k, v in raw_counts.items():
            lk = str(k or "").strip().lower()
            if lk == "total":
                continue
            canon = _SEVERITY_ALIASES.get(lk)
            if canon:
                try:
                    counts[canon] += max(0, int(v or 0))
                    used_raw = True
                except (TypeError, ValueError):
                    pass

    # Fall back to tallying normalized findings only when the scanner payload omitted summary counts
    if not used_raw and isinstance(findings, list):
        for f in findings:
            sev = normalize_severity(f.get("severity") if isinstance(f, dict) else "info")
            counts[sev] = counts.get(sev, 0) + 1

    counts["total"] = sum(counts[k] for k in SEVERITY_ORDER)
    return counts


def _extract_tools_field(raw: dict[str, Any]) -> list[str]:
    """Extract normalized lowercase tool names from varying scanner summary keys."""
    t = raw.get("tools") or raw.get("scanners") or raw.get("requested_tools")
    if isinstance(t, str):
        return [p.strip().lower() for p in re.split(r"[,\s;]+", t) if p.strip()]
    if isinstance(t, list):
        return [str(x).strip().lower() for x in t if str(x).strip()]
    return []


def normalize_scan_summary(raw: Any) -> dict[str, Any]:
    """Normalize a scan record from GET /scans (or POST /scans/upload response)."""
    if not isinstance(raw, dict):
        return {}
    job_id = str(raw.get("job_id") or raw.get("id") or raw.get("scan_id") or "").strip()
    target_name = str(
        raw.get("target_name") or raw.get("target") or raw.get("name") or "unknown"
    ).strip()
    status = str(raw.get("status") or raw.get("state") or "unknown").strip().lower()
    tools = _extract_tools_field(raw)
    raw_counts = (
        raw.get("severity_counts")
        or raw.get("counts")
        or (raw.get("summary") if isinstance(raw.get("summary"), dict) else None)
    )
    if isinstance(raw_counts, dict) and isinstance(raw_counts.get("severity_counts"), dict):
        raw_counts = raw_counts.get("severity_counts")
    if isinstance(raw_counts, dict) and isinstance(raw_counts.get("by_severity"), dict):
        raw_counts = raw_counts.get("by_severity")
    counts = normalize_counts(raw_counts)

    created_at = str(
        raw.get("created_at") or raw.get("queued_at") or raw.get("started_at") or raw.get("timestamp") or ""
    ).strip()
    started_at = str(raw.get("started_at") or "").strip()
    completed_at = str(raw.get("completed_at") or raw.get("finished_at") or "").strip()
    duration_sec = raw.get("duration_sec")
    if duration_sec is None:
        duration_sec = raw.get("duration_seconds")
    if duration_sec is None:
        duration_sec = raw.get("duration")
    try:
        dur_val = round(float(duration_sec), 2) if duration_sec is not None else None
    except (TypeError, ValueError):
        dur_val = None

    if dur_val is None and completed_at and (started_at or created_at):
        try:
            t_start = datetime.fromisoformat((started_at or created_at).replace("Z", "+00:00"))
            t_end = datetime.fromisoformat(completed_at.replace("Z", "+00:00"))
            delta = (t_end - t_start).total_seconds()
            if delta >= 0:
                dur_val = round(delta, 1)
        except Exception:
            pass

    error_msg = str(raw.get("error") or raw.get("error_message") or "").strip()

    return {
        "job_id": job_id,
        "target_name": target_name,
        "status": status,
        "tools": tools,
        "counts": counts,
        "created_at": created_at,
        "started_at": started_at,
        "completed_at": completed_at,
        "duration_sec": dur_val,
        "error": error_msg,
    }


def normalize_scan_detail(raw: Any) -> dict[str, Any]:
    """Normalize a full scan report from GET /scans/{job_id}."""
    base = normalize_scan_summary(raw)
    if not isinstance(raw, dict):
        base["findings"] = []
        base["by_scanner"] = {}
        base["tool_results"] = {}
        return base

    raw_findings = raw.get("findings")
    if not isinstance(raw_findings, list):
        raw_findings = raw.get("results") if isinstance(raw.get("results"), list) else []

    findings = [normalize_finding(f) for f in raw_findings]
    findings.sort(
        key=lambda f: (
            severity_rank(f["severity"]),
            f["scanner"],
            f["file"],
            f["line"],
        )
    )

    raw_counts = (
        raw.get("severity_counts")
        or raw.get("counts")
        or (raw.get("summary") if isinstance(raw.get("summary"), dict) else None)
    )
    if isinstance(raw_counts, dict) and isinstance(raw_counts.get("severity_counts"), dict):
        raw_counts = raw_counts.get("severity_counts")
    if isinstance(raw_counts, dict) and isinstance(raw_counts.get("by_severity"), dict):
        raw_counts = raw_counts.get("by_severity")
    base["counts"] = normalize_counts(raw_counts, findings=findings)

    by_scanner: dict[str, int] = {}
    for f in findings:
        sc = f["scanner"] or "unknown"
        by_scanner[sc] = by_scanner.get(sc, 0) + 1

    # Preserve per-tool execution metadata if scanner includes it
    tool_results = raw.get("tool_results") or raw.get("tools_status") or raw.get("scanner_status") or {}
    if not isinstance(tool_results, dict):
        tool_results = {}

    base["findings"] = findings
    base["by_scanner"] = by_scanner
    base["tool_results"] = tool_results
    return base


def compute_finding_diff(
    current_findings: list[dict[str, Any]],
    previous_findings: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    """Compare current findings against a prior scan's findings by fingerprint."""
    if previous_findings is None:
        return {"has_baseline": False, "new_count": 0, "resolved_count": 0, "unchanged_count": 0, "new_fingerprints": []}
    cur_fps = {str(f.get("fingerprint") or "") for f in current_findings if isinstance(f, dict)}
    prev_fps = {str(f.get("fingerprint") or "") for f in previous_findings if isinstance(f, dict)}
    cur_fps.discard("")
    prev_fps.discard("")
    new_fps = sorted(cur_fps - prev_fps)
    resolved_fps = prev_fps - cur_fps
    unchanged_fps = cur_fps & prev_fps
    return {
        "has_baseline": True,
        "new_count": len(new_fps),
        "resolved_count": len(resolved_fps),
        "unchanged_count": len(unchanged_fps),
        "new_fingerprints": new_fps,
    }


# ---------------------------------------------------------------------------
# OpenAPI Upload Inspection, LAN Spec Validation & Safe ZIP Packaging
# ---------------------------------------------------------------------------


def detect_upload_field_name(openapi_doc: Any) -> str:
    """Inspect FastAPI /openapi.json to find the exact multipart file field for POST /scans/upload."""
    if not isinstance(openapi_doc, dict):
        return "file"
    paths = openapi_doc.get("paths") or {}
    upload_op = (paths.get("/scans/upload") or {}).get("post") or {}
    req_body = upload_op.get("requestBody") or {}
    content = req_body.get("content") or {}
    mp = content.get("multipart/form-data") or {}
    schema = mp.get("schema") or {}
    # Dereference FastAPI's generated Body_* schema in components.schemas before inspecting properties
    if "$ref" in schema:
        ref_name = str(schema["$ref"]).rsplit("/", 1)[-1]
        schema = ((openapi_doc.get("components") or {}).get("schemas") or {}).get(ref_name) or {}
    props = schema.get("properties") or {}
    for prop_name, prop_def in props.items():
        if not isinstance(prop_def, dict):
            continue
        fmt = str(prop_def.get("format") or "").lower()
        ctype = str(prop_def.get("contentMediaType") or "").lower()
        if fmt == "binary" or "octet-stream" in ctype or "zip" in ctype:
            return str(prop_name)
    for candidate in ("archive", "file", "upload", "zip_file"):
        if candidate in props:
            return candidate
    return "file"


def validate_lan_spec_url(raw_url: str) -> tuple[bool, str, str]:
    """Validate that a user-provided OpenAPI spec URL points strictly to a local/LAN host."""
    url = str(raw_url or "").strip()
    if not url:
        return False, "", "URL is required"
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return False, "", "Only http:// and https:// URLs are supported"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "", "Missing hostname"
    if host in ("localhost", "homeassistant.local") or host.endswith(".local") or host.endswith(".lan"):
        return True, url, ""
    try:
        ip = ipaddress.ip_address(host)
        if is_lan_ip(ip):
            return True, url, ""
        return False, "", f"Refusing non-LAN address ({host}); only local LAN / Tailscale hosts are allowed"
    except ValueError:
        return False, "", f"Refusing non-LAN hostname ({host}); use a LAN IP or .local host"


def _is_excluded_name(name: str, extra_globs: Iterable[str] = ()) -> bool:
    """Return True if a filename matches any secret, binary, database, or caller-supplied exclusion glob."""
    for pat in DEFAULT_EXCLUDED_GLOBS:
        if fnmatch.fnmatch(name, pat) or fnmatch.fnmatch(name.lower(), pat.lower()):
            return True
    for pat in extra_globs:
        if fnmatch.fnmatch(name, pat) or fnmatch.fnmatch(name.lower(), pat.lower()):
            return True
    return False


def resolve_safe_subpath(root_dir: str, rel_path: str) -> tuple[bool, str, str]:
    """Resolve rel_path strictly inside root_dir, blocking path traversal."""
    root_real = os.path.realpath(root_dir)
    clean_rel = str(rel_path or "").strip().replace("\\", "/").lstrip("/")
    if not clean_rel or clean_rel == ".":
        return True, root_real, "."
    if ".." in clean_rel.split("/"):
        return False, "", "Path traversal ('..') is not allowed"
    # Resolve symlinks before verifying containment via commonpath so symlinks cannot escape root_dir
    candidate = os.path.realpath(os.path.join(root_real, clean_rel))
    try:
        common = os.path.commonpath([root_real, candidate])
    except ValueError:
        return False, "", "Path outside Home Assistant config directory"
    if common != root_real:
        return False, "", "Path outside Home Assistant config directory"
    return True, candidate, clean_rel


def build_zip_from_ha_paths(
    root_dir: str,
    rel_paths: Iterable[str],
    *,
    root_yaml_only: bool = False,
    include_root_yaml: bool = False,
    max_file_bytes: int = 5 * 1024 * 1024,
    max_total_bytes: int = 40 * 1024 * 1024,
) -> dict[str, Any]:
    """Package selected Home Assistant directories/files into an in-memory .zip archive.

    Always excludes secrets.yaml, .env, .storage, SQLite .db files, logs, and media/binary assets.
    """
    root_real = os.path.realpath(root_dir)
    buf = io.BytesIO()
    added_arcs: set[str] = set()
    files_packed = 0
    skipped = 0
    total_raw_bytes = 0

    def _add_file(zf: zipfile.ZipFile, abs_file: str, arcname: str) -> None:
        nonlocal files_packed, skipped, total_raw_bytes
        norm_arc = arcname.replace("\\", "/").lstrip("/")
        if not norm_arc or norm_arc in added_arcs:
            return
        fname = os.path.basename(abs_file)
        if _is_excluded_name(fname):
            skipped += 1
            return
        try:
            st = os.stat(abs_file)
            # Enforce per-file and cumulative uncompressed byte caps before reading into memory
            if st.st_size > max_file_bytes or (total_raw_bytes + st.st_size) > max_total_bytes:
                skipped += 1
                return
            with open(abs_file, "rb") as f:
                data = f.read()
        except OSError:
            skipped += 1
            return
        zf.writestr(norm_arc, data)
        added_arcs.add(norm_arc)
        files_packed += 1
        total_raw_bytes += len(data)

    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        if root_yaml_only or include_root_yaml:
            try:
                for entry in sorted(os.listdir(root_real)):
                    if _is_excluded_name(entry):
                        continue
                    full = os.path.join(root_real, entry)
                    if os.path.isfile(full) and entry.lower().endswith((".yaml", ".yml")):
                        _add_file(zf, full, entry)
                # Also include packages/ YAML files if present
                pkg_dir = os.path.join(root_real, "packages")
                if os.path.isdir(pkg_dir):
                    for cur_root, dirs, files in os.walk(pkg_dir):
                        dirs[:] = [d for d in sorted(dirs) if d not in DEFAULT_EXCLUDED_DIRS and not d.startswith(".")]
                        for fn in sorted(files):
                            if fn.lower().endswith((".yaml", ".yml")):
                                full = os.path.join(cur_root, fn)
                                rel = os.path.relpath(full, root_real)
                                _add_file(zf, full, rel)
            except OSError:
                pass

        if not root_yaml_only:
            for rel in rel_paths:
                ok, target_abs, clean_rel = resolve_safe_subpath(root_real, rel)
                if not ok or not os.path.exists(target_abs):
                    continue
                if os.path.isfile(target_abs):
                    _add_file(zf, target_abs, clean_rel)
                elif os.path.isdir(target_abs):
                    for cur_root, dirs, files in os.walk(target_abs):
                        dirs[:] = [
                            d for d in sorted(dirs)
                            if d not in DEFAULT_EXCLUDED_DIRS and not d.startswith(".")
                        ]
                        for fn in sorted(files):
                            full = os.path.join(cur_root, fn)
                            arc = os.path.relpath(full, root_real)
                            _add_file(zf, full, arc)

    zip_bytes = buf.getvalue()
    return {
        "zip_bytes": zip_bytes,
        "zip_size": len(zip_bytes),
        "files_packed": files_packed,
        "raw_bytes": total_raw_bytes,
        "skipped": skipped,
    }


def wrap_single_file_as_zip(filename: str, raw_bytes: bytes) -> bytes:
    """Wrap a single file (e.g. openapi.json / openapi.yaml) into an in-memory .zip archive."""
    clean_name = os.path.basename(str(filename or "spec.json").replace("\\", "/")) or "spec.json"
    clean_name = re.sub(r"[^A-Za-z0-9._-]", "_", clean_name)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr(clean_name, raw_bytes)
    return buf.getvalue()


def inject_files_into_zip(zip_bytes: bytes, extra_files: dict[str, bytes]) -> bytes:
    """Return a copy of ``zip_bytes`` with ``extra_files`` added or replaced."""
    if not extra_files:
        return zip_bytes
    normalized: dict[str, bytes] = {}
    for k, v in extra_files.items():
        arc = str(k or "").replace("\\", "/").lstrip("/")
        # Reject relative traversal segments so injected entries stay strictly inside the archive root
        if not arc or ".." in arc.split("/"):
            continue
        normalized[arc] = v if isinstance(v, (bytes, bytearray)) else str(v).encode("utf-8")
    if not normalized:
        return zip_bytes

    out_buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(zip_bytes), mode="r") as src_zf:
        with zipfile.ZipFile(out_buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as dst_zf:
            for info in src_zf.infolist():
                arc_name = info.filename.replace("\\", "/").lstrip("/")
                # Skip entries being replaced so the output ZIP has no duplicate archive paths
                if arc_name in normalized:
                    continue
                dst_zf.writestr(info, src_zf.read(info.filename))
            for arc_name, payload in normalized.items():
                dst_zf.writestr(arc_name, payload)
    return out_buf.getvalue()


def build_sonar_project_properties(
    *,
    has_python_coverage: bool = False,
    coverage_report_path: str = "coverage.xml",
    suppressions: Iterable[dict[str, Any]] | None = None,
) -> str:
    """Build sonar-project.properties injected into SonarQube scan archives."""
    lines: list[str] = [
        "sonar.exclusions=**/testing/**,**/__pycache__/**,coverage.xml",
    ]
    if has_python_coverage:
        clean_cov = str(coverage_report_path or "coverage.xml").replace("\\", "/").lstrip("/")
        lines.append(f"sonar.python.coverage.reportPaths={clean_cov}")
        lines.append(
            "sonar.coverage.exclusions=www/**,**/*.js,**/*.yaml,**/*.yml,**/*.json,**/*.html,**/*.css"
        )

    mc_ids: list[str] = []
    mc_lines: list[str] = []
    for sup in suppressions or ():
        if not isinstance(sup, dict):
            continue
        src = str(sup.get("source") or "").strip().lower()
        if src not in ("sonarqube", "any"):
            continue
        rule_id = str(sup.get("rule_id") or "").strip()
        # SonarQube multicriteria ruleKey requires '<repo>:<rule>' format (e.g. 'python:S5332')
        if not rule_id or ":" not in rule_id:
            continue
        idx = len(mc_ids) + 1
        key = f"sup{idx}"
        mc_ids.append(key)
        raw_file = str(sup.get("file") or "").strip().replace("\\", "/").lstrip("/")
        # Strip scanner's 'src/' unpacking prefix so resourceKey matches SonarQube's project root
        if raw_file.lower().startswith("src/"):
            raw_file = raw_file[4:]
        res_key = f"**/{raw_file}" if raw_file else "**/*"
        mc_lines.append(f"sonar.issue.ignore.multicriteria.{key}.ruleKey={rule_id}")
        mc_lines.append(f"sonar.issue.ignore.multicriteria.{key}.resourceKey={res_key}")

    if mc_ids:
        lines.append(f"sonar.issue.ignore.multicriteria={','.join(mc_ids)}")
        lines.extend(mc_lines)

    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Unit Test Report Normalization, Filtering & Export Formatters (MD / SARIF / JSON)
# ---------------------------------------------------------------------------


def normalize_test_run_summary(raw: Any, *, include_tests: bool = True) -> dict[str, Any]:
    """Normalize a JSON report produced by testing/run_tests.py for storage and API responses."""
    if not isinstance(raw, dict):
        return {}
    counts_raw = raw.get("counts") if isinstance(raw.get("counts"), dict) else {}
    cov_raw = raw.get("coverage") if isinstance(raw.get("coverage"), dict) else {}

    counts = {
        "total": max(0, int(counts_raw.get("total") or 0)),
        "passed": max(0, int(counts_raw.get("passed") or 0)),
        "failed": max(0, int(counts_raw.get("failed") or 0)),
        "errors": max(0, int(counts_raw.get("errors") or 0)),
        "skipped": max(0, int(counts_raw.get("skipped") or 0)),
    }
    try:
        cov_pct = round(float(cov_raw.get("percent") or 0.0), 2)
    except (TypeError, ValueError):
        cov_pct = 0.0
    coverage = {
        "total_lines": max(0, int(cov_raw.get("total_lines") or 0)),
        "covered_lines": max(0, int(cov_raw.get("covered_lines") or 0)),
        "missed_lines": max(0, int(cov_raw.get("missed_lines") or 0)),
        "percent": cov_pct,
        "xml_ready": bool(cov_raw.get("xml_ready")),
        "xml_path": str(cov_raw.get("xml_path") or "").strip(),
    }

    modules: list[dict[str, Any]] = []
    for m in raw.get("modules") or []:
        if not isinstance(m, dict):
            continue
        try:
            mpct = round(float(m.get("percent") or 0.0), 1)
        except (TypeError, ValueError):
            mpct = 0.0
        modules.append({
            "module": str(m.get("module") or "").strip(),
            "filename": str(m.get("filename") or "").strip(),
            "stmts": max(0, int(m.get("stmts") or 0)),
            "covered": max(0, int(m.get("covered") or 0)),
            "missed": max(0, int(m.get("missed") or 0)),
            "percent": mpct,
            "missing_ranges": str(m.get("missing_ranges") or "-").strip(),
        })

    suites: list[dict[str, Any]] = []
    for s in raw.get("suites") or []:
        if not isinstance(s, dict):
            continue
        try:
            sdur = round(float(s.get("duration_sec") or 0.0), 3)
        except (TypeError, ValueError):
            sdur = 0.0
        suites.append({
            "suite": str(s.get("suite") or "").strip(),
            "total": max(0, int(s.get("total") or 0)),
            "passed": max(0, int(s.get("passed") or 0)),
            "failed": max(0, int(s.get("failed") or 0)),
            "errors": max(0, int(s.get("errors") or 0)),
            "skipped": max(0, int(s.get("skipped") or 0)),
            "duration_sec": sdur,
        })

    tests: list[dict[str, Any]] = []
    if include_tests:
        for t in raw.get("tests") or []:
            if not isinstance(t, dict):
                continue
            try:
                tdur = round(float(t.get("duration_sec") or 0.0), 4)
            except (TypeError, ValueError):
                tdur = 0.0
            msg = str(t.get("message") or "")
            # Keep the tail of long tracebacks so the final AssertionError/exception remains visible
            if len(msg) > 2400:
                msg = msg[-2400:]
            tests.append({
                "id": str(t.get("id") or "").strip(),
                "suite": str(t.get("suite") or "").strip(),
                "class_name": str(t.get("class_name") or "").strip(),
                "name": str(t.get("name") or "").strip(),
                "status": str(t.get("status") or "passed").strip().lower(),
                "duration_sec": tdur,
                "message": msg,
            })

    try:
        dur_val = round(float(raw.get("duration_sec") or 0.0), 2)
    except (TypeError, ValueError):
        dur_val = 0.0
    try:
        thr_val = round(float(raw.get("threshold") or 80.0), 1)
    except (TypeError, ValueError):
        thr_val = 80.0

    passed = bool(raw.get("passed"))
    out: dict[str, Any] = {
        "schema": str(raw.get("schema") or "home_hub.unit_tests.v1"),
        "run_at": str(raw.get("run_at") or "").strip(),
        "duration_sec": dur_val,
        "layout": str(raw.get("layout") or "").strip(),
        "trigger": str(raw.get("trigger") or "manual").strip(),
        "status": "passed" if passed else "failed",
        "passed": passed,
        "tests_passed": bool(raw.get("tests_passed", passed)),
        "coverage_passed": bool(raw.get("coverage_passed", cov_pct >= thr_val)),
        "threshold": thr_val,
        "counts": counts,
        "coverage": coverage,
        "error": str(raw.get("error") or "").strip()[:800],
    }
    if include_tests:
        out["modules"] = modules
        out["suites"] = suites
        out["tests"] = tests
    else:
        out["module_count"] = len(modules)
        out["suite_count"] = len(suites)
    return out


def filter_findings(
    findings: Iterable[dict[str, Any]],
    *,
    severity: str = "",
    tool: str = "",
    new_only: bool = False,
    query: str = "",
) -> list[dict[str, Any]]:
    """Filter normalized findings by severity, scanner tool, new-only flag, and substring query."""
    sev_f = str(severity or "").strip().lower()
    if sev_f in ("", "all"):
        sev_f = ""
    else:
        sev_f = normalize_severity(sev_f)

    tool_f = str(tool or "").strip().lower()
    if tool_f in ("", "all"):
        tool_f = ""

    q = str(query or "").strip().lower()
    out: list[dict[str, Any]] = []
    for f in findings:
        if not isinstance(f, dict):
            continue
        if sev_f and str(f.get("severity") or "").lower() != sev_f:
            continue
        if tool_f and str(f.get("scanner") or "").lower() != tool_f:
            continue
        if new_only and not f.get("is_new"):
            continue
        if q:
            hay = (
                f"{f.get('rule_id', '')} {f.get('file', '')} {f.get('message', '')} "
                f"{f.get('snippet', '')} {f.get('scanner', '')}"
            ).lower()
            if q not in hay:
                continue
        out.append(f)
    return out


def build_export_filename(scan: dict[str, Any], ext: str) -> str:
    """Build a safe download filename like `ha-full-codebase_20261125-153315-b22e71.md`."""
    raw_target = str(scan.get("target_name") or "security-scan").strip().lower()
    slug = re.sub(r"[^a-z0-9._-]+", "-", raw_target).strip("-") or "security-scan"
    jid = re.sub(r"[^A-Za-z0-9._-]+", "-", str(scan.get("job_id") or "").strip()).strip("-")
    clean_ext = str(ext or "md").lstrip(".").lower()
    return f"{slug}_{jid}.{clean_ext}" if jid else f"{slug}.{clean_ext}"


def format_report_markdown(
    scan: dict[str, Any],
    findings: list[dict[str, Any]],
    *,
    diff: dict[str, Any] | None = None,
    prompt_mode: bool = True,
) -> str:
    """Format a scan report as an actionable Markdown remediation document / AI fix prompt."""
    target = str(scan.get("target_name") or "unknown")
    job_id = str(scan.get("job_id") or "")
    tools = ", ".join(scan.get("tools") or []) or "gitleaks, semgrep, vacuum"
    completed = str(scan.get("completed_at") or scan.get("created_at") or "")
    dur = scan.get("duration_sec")
    counts = normalize_counts(None, findings=findings)

    lines: list[str] = []
    if prompt_mode:
        lines.extend([
            f"# Security Remediation Plan — `{target}`",
            "",
            "Please review and fix the following static security scan findings in this project.",
            "For each finding:",
            "1. Inspect the referenced file and line number in context.",
            "2. Implement a clean, minimal security fix (or document why it is a false positive if not exploitable, e.g., non-cryptographic cache keys).",
            "3. Never hardcode secrets or tokens — move any real credentials to environment/secrets config.",
            "4. Preserve existing behavior and verify all tests/linters pass after fixing.",
            "",
        ])
    else:
        lines.extend([f"# Security Scan Report — `{target}`", ""])

    lines.extend([
        "## Scan Summary",
        "",
        f"- **Target:** `{target}`",
        f"- **Job ID:** `{job_id}`",
        f"- **Scanners:** `{tools}`",
        f"- **Completed:** `{completed or 'N/A'}`",
    ])
    if dur is not None:
        lines.append(f"- **Duration:** `{dur}s`")
    lines.append(
        f"- **Findings ({counts['total']}):** "
        f"Critical: **{counts['critical']}** | High: **{counts['high']}** | "
        f"Medium: **{counts['medium']}** | Low: **{counts['low']}** | Info: **{counts['info']}**"
    )
    if isinstance(diff, dict) and diff.get("has_baseline"):
        lines.append(
            f"- **Diff vs. Previous Scan:** +{diff.get('new_count', 0)} New / "
            f"-{diff.get('resolved_count', 0)} Resolved"
        )
    lines.append("")

    if not findings:
        lines.append("No findings match this report scope. Clean scan.")
        return "\n".join(lines) + "\n"

    # Quick checklist grouped in severity order
    lines.extend(["## Fix Checklist", ""])
    for idx, f in enumerate(findings, 1):
        sev = str(f.get("severity") or "info").upper()
        loc = f.get("file") or "(unknown file)"
        if f.get("line"):
            loc = f"{loc}:{f['line']}"
        new_tag = " **[NEW]**" if f.get("is_new") else ""
        lines.append(
            f"- [ ] **{idx}. [{sev}]** `{loc}` — `{f.get('rule_id') or 'rule'}` ({f.get('scanner') or 'scanner'}){new_tag}"
        )
    lines.append("")

    # Detailed findings grouped by file so fixes can be applied file-by-file
    by_file: dict[str, list[dict[str, Any]]] = {}
    for f in findings:
        fp = str(f.get("file") or "(general)").strip() or "(general)"
        by_file.setdefault(fp, []).append(f)

    lines.extend(["## Detailed Findings by File", ""])
    for fp, items in by_file.items():
        lines.append(f"### `{fp}` ({len(items)} finding{'s' if len(items) != 1 else ''})")
        lines.append("")
        for f in items:
            sev = str(f.get("severity") or "info").upper()
            scanner = str(f.get("scanner") or "unknown")
            rule_id = str(f.get("rule_id") or "rule")
            line_num = int(f.get("line") or 0)
            loc_str = f"Line `{line_num}`" if line_num > 0 else "File-level"
            new_badge = " · `NEW`" if f.get("is_new") else ""
            lines.append(f"#### [{sev}] `{rule_id}` ({scanner}) — {loc_str}{new_badge}")
            if f.get("message"):
                lines.append("")
                lines.append(str(f["message"]))
            snippet = str(f.get("snippet") or "").strip()
            if snippet:
                lines.extend(["", "```", snippet, "```"])
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def format_report_sarif(scan: dict[str, Any], findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Format normalized findings as standard OASIS SARIF 2.1.0 for IDE / GitHub Code Scanning."""
    sev_to_level = {
        "critical": "error",
        "high": "error",
        "medium": "warning",
        "low": "note",
        "info": "note",
    }
    sev_to_score = {
        "critical": "9.5",
        "high": "7.5",
        "medium": "5.0",
        "low": "2.5",
        "info": "1.0",
    }

    by_tool: dict[str, list[dict[str, Any]]] = {}
    for f in findings:
        sc = str(f.get("scanner") or "sec-scanner").strip().lower() or "sec-scanner"
        by_tool.setdefault(sc, []).append(f)
    if not by_tool:
        for t in (scan.get("tools") or ["sec-scanner"]):
            by_tool[str(t)] = []

    runs: list[dict[str, Any]] = []
    for tool_name, tool_findings in by_tool.items():
        rules_map: dict[str, dict[str, Any]] = {}
        results: list[dict[str, Any]] = []
        for f in tool_findings:
            rule_id = str(f.get("rule_id") or f"{tool_name}.finding")
            sev = normalize_severity(f.get("severity"))
            level = sev_to_level.get(sev, "note")
            if rule_id not in rules_map:
                rules_map[rule_id] = {
                    "id": rule_id,
                    "shortDescription": {"text": rule_id},
                    "defaultConfiguration": {"level": level},
                    "properties": {
                        "security-severity": sev_to_score.get(sev, "1.0"),
                        "severity": sev,
                    },
                }

            uri = str(f.get("file") or "").replace("\\", "/").lstrip("/")
            if uri.startswith("src/"):
                uri = uri[4:]
            # SARIF 2.1.0 requires 1-based positive startLine values
            line_num = max(1, int(f.get("line") or 0)) if f.get("line") else 1
            phys_loc: dict[str, Any] = {
                "artifactLocation": {"uri": uri or "unknown"},
                "region": {"startLine": line_num},
            }
            snippet = str(f.get("snippet") or "").strip()
            if snippet:
                phys_loc["region"]["snippet"] = {"text": snippet}

            results.append({
                "ruleId": rule_id,
                "level": level,
                "message": {"text": str(f.get("message") or rule_id)},
                "locations": [{"physicalLocation": phys_loc}],
                "partialFingerprints": {
                    "primaryLocationLineHash": str(f.get("fingerprint") or ""),
                },
                "properties": {
                    "severity": sev,
                    "scanner": tool_name,
                    "is_new": bool(f.get("is_new")),
                },
            })

        runs.append({
            "tool": {
                "driver": {
                    "name": tool_name,
                    "rules": list(rules_map.values()),
                }
            },
            "automationDetails": {
                "id": f"{scan.get('target_name') or 'scan'}/{scan.get('job_id') or ''}",
            },
            "results": results,
        })

    return {
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": runs,
    }


def format_report_json(
    scan: dict[str, Any],
    findings: list[dict[str, Any]],
    *,
    diff: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Format a clean project-ready JSON report grouped both flat and by file."""
    by_file: dict[str, list[dict[str, Any]]] = {}
    for f in findings:
        fp = str(f.get("file") or "(general)").strip() or "(general)"
        by_file.setdefault(fp, []).append(f)

    return {
        "schema": "home_hub.security_report.v1",
        "job_id": scan.get("job_id") or "",
        "target_name": scan.get("target_name") or "",
        "status": scan.get("status") or "",
        "tools": scan.get("tools") or [],
        "created_at": scan.get("created_at") or "",
        "completed_at": scan.get("completed_at") or "",
        "duration_sec": scan.get("duration_sec"),
        "counts": normalize_counts(None, findings=findings),
        "diff": diff if isinstance(diff, dict) else {"has_baseline": False},
        "findings_by_file": by_file,
        "findings": findings,
    }


# ---------------------------------------------------------------------------
# SonarQube Community Build Pure Parsing & Validation Helpers
# ---------------------------------------------------------------------------
SONAR_METRIC_KEYS: tuple[str, ...] = (
    "bugs",
    "vulnerabilities",
    "code_smells",
    "security_hotspots",
    "coverage",
    "lines_to_cover",
    "uncovered_lines",
    "new_coverage",
    "duplicated_lines_density",
    "ncloc",
    "reliability_rating",
    "security_rating",
    "sqale_rating",
)

_SONAR_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,400}$")
_SONAR_RATING_MAP: dict[str, str] = {
    "1": "A",
    "2": "B",
    "3": "C",
    "4": "D",
    "5": "E",
}
_SONAR_SEVERITY_MAP: dict[str, str] = {
    "BLOCKER": "critical",
    "CRITICAL": "critical",
    "HIGH": "high",
    "MAJOR": "high",
    "MEDIUM": "medium",
    "MINOR": "medium",
    "LOW": "low",
    "INFO": "info",
}


def validate_sonar_project_key(raw: Any) -> tuple[bool, str, str]:
    """Validate a SonarQube project key (alphanumeric plus . _ : -, at least one non-digit)."""
    key = str(raw or "").strip()
    if not key:
        return False, "", "Project key is required"
    if not _SONAR_KEY_RE.match(key):
        return False, "", "Project key may only contain letters, digits, '.', '_', ':', and '-'"
    if key.isdigit():
        return False, "", "Project key must contain at least one non-digit character"
    return True, key, ""


def normalize_sonar_rating(raw: Any) -> str:
    """Convert SonarQube numeric rating ('1.0'..'5.0') to letter grade ('A'..'E')."""
    s = str(raw or "").strip()
    if not s:
        return "—"
    if s.upper() in ("A", "B", "C", "D", "E"):
        return s.upper()
    try:
        idx = str(int(round(float(s))))
        return _SONAR_RATING_MAP.get(idx, "—")
    except (TypeError, ValueError):
        return "—"


def normalize_sonar_gate_status(raw: Any) -> dict[str, str]:
    """Map SonarQube quality gate status ('OK'|'WARN'|'ERROR'|'NONE') to UI label & tone."""
    code = str(raw or "NONE").strip().upper()
    if code == "OK":
        return {"raw": "OK", "label": "PASSED", "tone": "pass"}
    if code == "ERROR":
        return {"raw": "ERROR", "label": "FAILED", "tone": "fail"}
    if code == "WARN":
        return {"raw": "WARN", "label": "WARNING", "tone": "warn"}
    return {"raw": "NONE", "label": "NONE", "tone": "none"}


def parse_sonar_quality_gate(raw_payload: Any) -> dict[str, Any]:
    """Parse GET /api/qualitygates/project_status into normalized status + failing conditions."""
    ps = raw_payload.get("projectStatus") if isinstance(raw_payload, dict) else None
    if not isinstance(ps, dict):
        gate = normalize_sonar_gate_status("NONE")
        return {
            "status": gate["raw"],
            "label": gate["label"],
            "tone": gate["tone"],
            "failing_conditions": [],
            "conditions": [],
        }

    gate = normalize_sonar_gate_status(ps.get("status"))
    conditions: list[dict[str, Any]] = []
    failing: list[dict[str, Any]] = []
    for cond in ps.get("conditions") or []:
        if not isinstance(cond, dict):
            continue
        c_status = str(cond.get("status") or "").strip().upper()
        item = {
            "metric": str(cond.get("metricKey") or "").strip(),
            "status": c_status,
            "comparator": str(cond.get("comparator") or "").strip(),
            "threshold": str(cond.get("errorThreshold") or "").strip(),
            "actual": str(cond.get("actualValue") or "").strip(),
        }
        conditions.append(item)
        if c_status in ("ERROR", "WARN"):
            failing.append(item)

    return {
        "status": gate["raw"],
        "label": gate["label"],
        "tone": gate["tone"],
        "failing_conditions": failing,
        "conditions": conditions,
    }


def parse_sonar_measures(raw_payload: Any) -> dict[str, Any]:
    """Parse GET /api/measures/component response into a flat metric dictionary."""
    comp = raw_payload.get("component") if isinstance(raw_payload, dict) else None
    raw_list = (comp.get("measures") if isinstance(comp, dict) else None) or []

    flat: dict[str, Any] = {
        "bugs": 0,
        "vulnerabilities": 0,
        "code_smells": 0,
        "security_hotspots": 0,
        "coverage": None,
        "new_coverage": None,
        "lines_to_cover": 0,
        "uncovered_lines": 0,
        "covered_lines": 0,
        "duplicated_lines_density": 0.0,
        "ncloc": 0,
        "reliability_rating": "",
        "security_rating": "",
        "sqale_rating": "",
        "reliability_grade": "—",
        "security_grade": "—",
        "sqale_grade": "—",
    }

    int_keys = {
        "bugs",
        "vulnerabilities",
        "code_smells",
        "security_hotspots",
        "lines_to_cover",
        "uncovered_lines",
        "ncloc",
    }
    float_keys = {"coverage", "new_coverage", "duplicated_lines_density"}
    rating_keys = {
        "reliability_rating": "reliability_grade",
        "security_rating": "security_grade",
        "sqale_rating": "sqale_grade",
    }

    for m in raw_list:
        if not isinstance(m, dict):
            continue
        k = str(m.get("metric") or "").strip()
        v = m.get("value")
        if v is None and isinstance(m.get("period"), dict):
            v = m["period"].get("value")
        if not k or v is None:
            continue
        if k in int_keys:
            try:
                flat[k] = int(round(float(v)))
            except (TypeError, ValueError):
                pass
        elif k in float_keys:
            try:
                flat[k] = round(float(v), 1)
            except (TypeError, ValueError):
                pass
        elif k in rating_keys:
            flat[k] = str(v).strip()
            flat[rating_keys[k]] = normalize_sonar_rating(v)
        else:
            flat[k] = str(v).strip()

    flat["covered_lines"] = max(0, int(flat["lines_to_cover"]) - int(flat["uncovered_lines"]))
    return flat


def normalize_sonar_project(raw: Any) -> dict[str, Any]:
    """Normalize a project entry from GET /api/projects/search or POST /api/projects/create."""
    if not isinstance(raw, dict):
        return {}
    return {
        "key": str(raw.get("key") or "").strip(),
        "name": str(raw.get("name") or raw.get("key") or "").strip(),
        "qualifier": str(raw.get("qualifier") or "TRK").strip(),
        "visibility": str(raw.get("visibility") or "").strip(),
        "lastAnalysisDate": str(raw.get("lastAnalysisDate") or "").strip(),
    }


def normalize_sonar_issue(raw: Any) -> dict[str, Any]:
    """Normalize an issue from GET /api/issues/search."""
    if not isinstance(raw, dict):
        return {}
    component = str(raw.get("component") or "").strip()
    file_path = component.split(":", 1)[1] if ":" in component else component
    raw_sev = str(raw.get("severity") or "").strip().upper()
    if not raw_sev:
        # SonarQube Clean Code Taxonomy fallback via impacts[]
        impacts = raw.get("impacts") or []
        if isinstance(impacts, list) and impacts and isinstance(impacts[0], dict):
            raw_sev = str(impacts[0].get("severity") or "INFO").strip().upper()
    if not raw_sev:
        raw_sev = "INFO"

    raw_line = raw.get("line")
    if raw_line is None and isinstance(raw.get("textRange"), dict):
        raw_line = raw["textRange"].get("startLine")
    try:
        line_num = max(0, int(raw_line or 0))
    except (TypeError, ValueError):
        line_num = 0

    return {
        "key": str(raw.get("key") or "").strip(),
        "rule": str(raw.get("rule") or "").strip(),
        "severity": raw_sev,
        "canonical_severity": _SONAR_SEVERITY_MAP.get(raw_sev, normalize_severity(raw_sev)),
        "component": component,
        "file": file_path,
        "line": line_num,
        "message": str(raw.get("message") or "").strip(),
        "type": str(raw.get("type") or "CODE_SMELL").strip().upper(),
        "effort": str(raw.get("effort") or raw.get("debt") or "").strip(),
        "creationDate": str(raw.get("creationDate") or "").strip(),
    }


# ---------------------------------------------------------------------------
# Persistent False-Positive Suppressions (Scanner & SonarQube)
# ---------------------------------------------------------------------------
DEFAULT_SUPPRESSIONS: tuple[dict[str, str], ...] = (
    {
        "id": "sup_roku_ecp2_sha1",
        "source": "scanner",
        "rule_id": "rules.python.lang.security.insecure-hash-algorithm-sha1",
        "file": "custom_components/home_hub/helpers/home_helpers.py",
        "target": "",
        "reason": "Roku ECP-2 firmware protocol mandates SHA-1 for challenge/response framing (usedforsecurity=False).",
        "created_at": "2026-11-25T00:00:00Z",
    },
    {
        "id": "sup_sonar_lan_http_ws",
        "source": "sonarqube",
        "rule_id": "python:S5332",
        "file": "",
        "target": "",
        "reason": "Local LAN device protocols (Roku ECP-2, ASUS router, OSRM, internal HA endpoints) use HTTP/WS.",
        "created_at": "2026-11-25T00:00:00Z",
    },
    {
        "id": "sup_sonar_lan_ip_defaults",
        "source": "sonarqube",
        "rule_id": "python:S1313",
        "file": "",
        "target": "",
        "reason": "RFC1918 LAN fallback defaults in env_config.py (overridden at runtime by /config/.env).",
        "created_at": "2026-11-25T00:00:00Z",
    },
    {
        "id": "sup_sonar_remote_lan_ips",
        "source": "sonarqube",
        "rule_id": "javascript:S1313",
        "file": "www/hub/dashboards/unified-media-remote.js",
        "target": "",
        "reason": "Local LAN Roku/TV device IPs used directly by the 5-room media remote dashboard.",
        "created_at": "2026-11-25T00:00:00Z",
    },
    {
        "id": "sup_sonar_shopping_bookmarklet",
        "source": "sonarqube",
        "rule_id": "javascript:S1523",
        "file": "www/hub/dashboards/unified-shopping-hub.js",
        "target": "",
        "reason": "Generates the draggable 7-store browser sync bookmarklet (<a href='javascript:...'>); requires javascript: scheme.",
        "created_at": "2026-11-25T00:00:00Z",
    },
)


def normalize_suppression_path(raw_path: Any) -> str:
    """Normalize a file path for resilient suppression matching (strips /src/ and leading slashes)."""
    p = str(raw_path or "").strip().replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    p = p.lstrip("/")
    if p.lower().startswith("src/"):
        p = p[4:]
    return p.lower()


def _normalize_rule_key(rule_id: Any) -> str:
    """Lowercase a scanner/SonarQube rule ID and strip Semgrep's optional 'rules.' prefix."""
    r = str(rule_id or "").strip().lower()
    if r.startswith("rules."):
        return r[6:]
    return r


def normalize_suppression(raw: Any, *, default_id: str = "") -> dict[str, str] | None:
    """Validate and normalize a single false-positive suppression entry."""
    if not isinstance(raw, dict):
        return None
    rule_id = str(raw.get("rule_id") or raw.get("rule") or "").strip()[:240]
    if not rule_id:
        return None
    source = str(raw.get("source") or "scanner").strip().lower()
    if source not in ("scanner", "sonarqube", "any"):
        source = "scanner"
    file_path = str(raw.get("file") or "").strip().replace("\\", "/").lstrip("/")[:300]
    if file_path.lower().startswith("src/"):
        file_path = file_path[4:]
    target = str(raw.get("target") or "").strip()[:120]
    reason = str(raw.get("reason") or "").strip()[:300]
    created_at = str(raw.get("created_at") or "").strip()[:64]
    sup_id = str(raw.get("id") or default_id or "").strip()[:80]
    if not sup_id:
        seed = f"{source}|{_normalize_rule_key(rule_id)}|{normalize_suppression_path(file_path)}|{target.lower()}"
        sup_id = f"sup_{hashlib.sha256(seed.encode('utf-8')).hexdigest()[:12]}"
    return {
        "id": sup_id,
        "source": source,
        "rule_id": rule_id,
        "file": file_path,
        "target": target,
        "reason": reason,
        "created_at": created_at,
    }


def suppressions_signature(suppressions: list[dict[str, str]]) -> str:
    """Compute a stable short SHA-256 digest of the active suppression list for cache invalidation."""
    canonical = sorted(
        "|".join(
            (
                str(s.get("source", "")),
                _normalize_rule_key(s.get("rule_id", "")),
                normalize_suppression_path(s.get("file", "")),
                str(s.get("target", "")).lower(),
            )
        )
        for s in suppressions
        if isinstance(s, dict)
    )
    return hashlib.sha256("\n".join(canonical).encode("utf-8")).hexdigest()[:16]


def match_suppression(
    item: dict[str, Any],
    suppressions: list[dict[str, str]],
    *,
    source: str,
    target_name: str = "",
) -> dict[str, str] | None:
    """Return the first suppression matching `item` (finding or SonarQube issue), or None."""
    if not isinstance(item, dict) or not suppressions:
        return None
    item_rule = _normalize_rule_key(item.get("rule_id") or item.get("rule") or "")
    if not item_rule:
        return None
    item_file = normalize_suppression_path(item.get("file") or item.get("component") or "")
    item_target = str(target_name or "").strip().lower()

    for sup in suppressions:
        if not isinstance(sup, dict):
            continue
        s_src = str(sup.get("source") or "scanner").lower()
        if s_src not in ("any", source):
            continue
        if _normalize_rule_key(sup.get("rule_id") or "") != item_rule:
            continue
        s_target = str(sup.get("target") or "").strip().lower()
        if s_target and item_target and s_target != item_target:
            continue
        s_file = normalize_suppression_path(sup.get("file") or "")
        if s_file:
            if not item_file:
                continue
            # Allow suffix matching so suppressions remain resilient across varying archive root prefixes
            if item_file != s_file and not item_file.endswith(f"/{s_file}"):
                continue
        return sup
    return None


def apply_suppressions_to_findings(
    findings: list[dict[str, Any]],
    suppressions: list[dict[str, str]],
    *,
    target_name: str = "",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Annotate scanner findings with suppression metadata and split into `(active, suppressed)`."""
    active: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    for f in findings or []:
        if not isinstance(f, dict):
            continue
        m = match_suppression(f, suppressions, source="scanner", target_name=target_name)
        if m is not None:
            f["suppressed"] = True
            f["suppression_id"] = m.get("id", "")
            f["suppression_reason"] = m.get("reason", "")
            suppressed.append(f)
        else:
            f["suppressed"] = False
            f["suppression_id"] = ""
            f["suppression_reason"] = ""
            active.append(f)
    return active, suppressed


def apply_suppressions_to_sonar_issues(
    issues: list[dict[str, Any]],
    suppressions: list[dict[str, str]],
    *,
    project_key: str = "",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Annotate SonarQube issues with suppression metadata and split into `(active, suppressed)`."""
    active: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    for it in issues or []:
        if not isinstance(it, dict):
            continue
        m = match_suppression(it, suppressions, source="sonarqube", target_name=project_key)
        if m is not None:
            it["suppressed"] = True
            it["suppression_id"] = m.get("id", "")
            it["suppression_reason"] = m.get("reason", "")
            suppressed.append(it)
        else:
            it["suppressed"] = False
            it["suppression_id"] = ""
            it["suppression_reason"] = ""
            active.append(it)
    return active, suppressed


def build_sonar_ncloc_breakdown(raw_components: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Aggregate SonarQube /api/measures/component_tree (qualifiers=FIL) into folder & language breakdowns."""
    files: list[dict[str, Any]] = []
    for comp in raw_components or []:
        if not isinstance(comp, dict):
            continue
        path = str(comp.get("path") or comp.get("name") or "").strip().replace("\\", "/").lstrip("/")
        if not path:
            continue
        lang = str(comp.get("language") or "").strip().lower()
        if not lang and "." in os.path.basename(path):
            lang = os.path.splitext(path)[1].lstrip(".").lower()
        lang = lang or "other"

        m_map: dict[str, str] = {}
        for m in comp.get("measures") or []:
            if isinstance(m, dict) and m.get("metric"):
                val = m.get("value")
                if val is None and isinstance(m.get("period"), dict):
                    val = m["period"].get("value")
                if val is not None:
                    m_map[str(m["metric"])] = str(val)

        def _int_m(key: str) -> int:
            try:
                return max(0, int(round(float(m_map.get(key, "0")))))
            except (TypeError, ValueError):
                return 0

        cov_val: float | None = None
        if "coverage" in m_map:
            try:
                cov_val = round(float(m_map["coverage"]), 1)
            except (TypeError, ValueError):
                cov_val = None

        folder = os.path.dirname(path) or "(root)"
        files.append({
            "path": path,
            "name": os.path.basename(path),
            "folder": folder,
            "language": lang,
            "ncloc": _int_m("ncloc"),
            "bugs": _int_m("bugs"),
            "vulnerabilities": _int_m("vulnerabilities"),
            "code_smells": _int_m("code_smells"),
            "coverage": cov_val,
        })

    total_ncloc = sum(f["ncloc"] for f in files)
    denom = total_ncloc if total_ncloc > 0 else 1

    lang_buckets: dict[str, dict[str, Any]] = {}
    folder_buckets: dict[str, dict[str, Any]] = {}
    for f in files:
        f["share_pct"] = round(f["ncloc"] / denom * 100.0, 1) if total_ncloc > 0 else 0.0

        lb = lang_buckets.setdefault(
            f["language"],
            {"language": f["language"], "files": 0, "ncloc": 0},
        )
        lb["files"] += 1
        lb["ncloc"] += f["ncloc"]

        fb = folder_buckets.setdefault(
            f["folder"],
            {
                "folder": f["folder"],
                "files": 0,
                "ncloc": 0,
                "bugs": 0,
                "vulnerabilities": 0,
                "code_smells": 0,
                "languages": set(),
            },
        )
        fb["files"] += 1
        fb["ncloc"] += f["ncloc"]
        fb["bugs"] += f["bugs"]
        fb["vulnerabilities"] += f["vulnerabilities"]
        fb["code_smells"] += f["code_smells"]
        fb["languages"].add(f["language"])

    by_language = sorted(lang_buckets.values(), key=lambda x: (-x["ncloc"], x["language"]))
    for lb in by_language:
        lb["share_pct"] = round(lb["ncloc"] / denom * 100.0, 1) if total_ncloc > 0 else 0.0

    folders: list[dict[str, Any]] = []
    for fb in folder_buckets.values():
        folders.append({
            "folder": fb["folder"],
            "files": fb["files"],
            "ncloc": fb["ncloc"],
            "share_pct": round(fb["ncloc"] / denom * 100.0, 1) if total_ncloc > 0 else 0.0,
            "bugs": fb["bugs"],
            "vulnerabilities": fb["vulnerabilities"],
            "code_smells": fb["code_smells"],
            "languages": sorted(fb["languages"]),
        })
    folders.sort(key=lambda x: (-x["ncloc"], x["folder"]))
    files.sort(key=lambda x: (-x["ncloc"], x["path"]))

    return {
        "total_ncloc": total_ncloc,
        "total_files": len(files),
        "by_language": by_language,
        "folders": folders,
        "files": files,
    }


