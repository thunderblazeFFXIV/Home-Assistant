"""Air-gapped FastAPI static analysis service (Gitleaks + Semgrep + Vacuum) for Home Hub."""

from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import hmac
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any
import uuid
import zipfile

from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, Request, UploadFile

API_KEY = os.environ.get("API_KEY", "").strip()
ALLOWED_IPS = {"127.0.0.1", "::1"}
for _ip in os.environ.get("HA_ALLOWED_IP", "").split(","):
    if _ip.strip():
        ALLOWED_IPS.add(_ip.strip())

MAX_UPLOAD_BYTES = 35 * 1024 * 1024
MAX_SCANS = 50

SCANS_LOCK = threading.Lock()
SCANS: OrderedDict[str, dict[str, Any]] = OrderedDict()
SCAN_SEMAPHORE = threading.Semaphore(1)

app = FastAPI(title="Home Hub Air-Gapped Security Scanner", version="1.0.0")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _verify_client(request: Request) -> None:
    client_ip = request.client.host if request.client else ""
    if len(ALLOWED_IPS) > 2 and client_ip not in ALLOWED_IPS:
        raise HTTPException(status_code=403, detail="Forbidden client IP")


def _verify_auth(request: Request, x_api_key: str = Header(default="")) -> None:
    _verify_client(request)
    if not API_KEY or not x_api_key or not hmac.compare_digest(x_api_key.strip(), API_KEY):
        raise HTTPException(status_code=401, detail="Invalid X-API-Key")


def _safe_extract_zip(raw_bytes: bytes, dest: Path) -> None:
    dest_real = dest.resolve()
    with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            rel = info.filename.replace("\\", "/").lstrip("/")
            if not rel or ".." in rel.split("/"):
                continue
            target = (dest_real / rel).resolve()
            if dest_real not in target.parents and target != dest_real:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(zf.read(info))


def _run_gitleaks(scan_dir: Path) -> list[dict[str, Any]]:
    out_file = scan_dir.parent / f"{scan_dir.name}_gitleaks.json"
    subprocess.run(
        ["gitleaks", "dir", str(scan_dir), "--no-banner", "--redact", "--report-format", "json", "--report-path", str(out_file)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    findings: list[dict[str, Any]] = []
    if out_file.is_file():
        try:
            raw = json.loads(out_file.read_text(encoding="utf-8") or "[]")
            for item in raw if isinstance(raw, list) else []:
                findings.append({
                    "tool": "gitleaks",
                    "severity": "HIGH",
                    "rule_id": item.get("RuleID", "gitleaks"),
                    "message": item.get("Description", "Potential secret detected"),
                    "file": str(item.get("File", "")).replace(str(scan_dir) + "/", ""),
                    "line": item.get("StartLine", 0),
                    "snippet": item.get("Match", ""),
                })
        except Exception:
            pass
        out_file.unlink(missing_ok=True)
    return findings


def _run_semgrep(scan_dir: Path) -> list[dict[str, Any]]:
    proc = subprocess.run(
        ["semgrep", "--config", "auto", "--json", "--quiet", "--metrics=off", str(scan_dir)],
        capture_output=True,
        text=True,
        timeout=240,
    )
    findings: list[dict[str, Any]] = []
    try:
        data = json.loads(proc.stdout or "{}")
        for res in data.get("results") or []:
            extra = res.get("extra") or {}
            findings.append({
                "tool": "semgrep",
                "severity": str(extra.get("severity") or "MEDIUM").upper(),
                "rule_id": res.get("check_id", "semgrep"),
                "message": extra.get("message", ""),
                "file": str(res.get("path", "")).replace(str(scan_dir) + "/", ""),
                "line": (res.get("start") or {}).get("line", 0),
                "snippet": extra.get("lines", ""),
            })
    except Exception:
        pass
    return findings


def _run_vacuum(scan_dir: Path) -> list[dict[str, Any]]:
    specs = [p for p in scan_dir.rglob("*") if p.is_file() and p.suffix.lower() in (".json", ".yaml", ".yml") and "openapi" in p.name.lower()]
    findings: list[dict[str, Any]] = []
    for sp in specs[:5]:
        proc = subprocess.run(
            ["vacuum", "report", "--stdin=false", "--no-pretty", str(sp), "/dev/stdout"],
            capture_output=True,
            text=True,
            timeout=90,
        )
        try:
            data = json.loads(proc.stdout or "{}")
            for res in (data.get("resultSet") or {}).get("results") or []:
                findings.append({
                    "tool": "vacuum",
                    "severity": str(res.get("ruleSeverity") or "LOW").upper(),
                    "rule_id": res.get("ruleId", "vacuum"),
                    "message": res.get("message", ""),
                    "file": str(sp.relative_to(scan_dir)),
                    "line": res.get("startLine", 0),
                    "snippet": res.get("path", ""),
                })
        except Exception:
            pass
    return findings


def _execute_scan(job_id: str, filename: str, raw_bytes: bytes, tools: list[str]) -> None:
    t0 = time.monotonic()
    tmp_dir = ""
    with SCAN_SEMAPHORE:
        with SCANS_LOCK:
            if job_id in SCANS:
                SCANS[job_id]["status"] = "running"
                SCANS[job_id]["started_at"] = _utc_now()
        try:
            tmp_dir = tempfile.mkdtemp(prefix=f"sec_{job_id}_")
            scan_dir = Path(tmp_dir) / "src"
            scan_dir.mkdir(parents=True, exist_ok=True)
            if zipfile.is_zipfile(io.BytesIO(raw_bytes)):
                _safe_extract_zip(raw_bytes, scan_dir)
            else:
                (scan_dir / Path(filename or "upload.txt").name).write_bytes(raw_bytes)

            all_findings: list[dict[str, Any]] = []
            if "gitleaks" in tools and shutil.which("gitleaks"):
                all_findings.extend(_run_gitleaks(scan_dir))
            if "semgrep" in tools and shutil.which("semgrep"):
                all_findings.extend(_run_semgrep(scan_dir))
            if "vacuum" in tools and shutil.which("vacuum"):
                all_findings.extend(_run_vacuum(scan_dir))

            with SCANS_LOCK:
                if job_id in SCANS:
                    SCANS[job_id]["status"] = "completed"
                    SCANS[job_id]["completed_at"] = _utc_now()
                    SCANS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                    SCANS[job_id]["findings"] = all_findings
                    SCANS[job_id]["finding_count"] = len(all_findings)
        except Exception as err:
            with SCANS_LOCK:
                if job_id in SCANS:
                    SCANS[job_id]["status"] = "failed"
                    SCANS[job_id]["completed_at"] = _utc_now()
                    SCANS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                    SCANS[job_id]["error"] = str(err)
        finally:
            if tmp_dir and os.path.isdir(tmp_dir):
                shutil.rmtree(tmp_dir, ignore_errors=True)


@app.get("/health")
def health(request: Request) -> dict[str, Any]:
    _verify_client(request)
    return {
        "status": "ok",
        "tools": {
            "gitleaks": bool(shutil.which("gitleaks")),
            "semgrep": bool(shutil.which("semgrep")),
            "vacuum": bool(shutil.which("vacuum")),
        },
    }


@app.get("/scans", dependencies=[Depends(_verify_auth)])
def list_scans() -> dict[str, Any]:
    with SCANS_LOCK:
        items = [
            {k: v for k, v in s.items() if k != "findings"}
            for s in reversed(SCANS.values())
        ]
    return {"scans": items}


@app.get("/scans/{job_id}", dependencies=[Depends(_verify_auth)])
def get_scan(job_id: str) -> dict[str, Any]:
    with SCANS_LOCK:
        item = SCANS.get(job_id)
    if not item:
        raise HTTPException(status_code=404, detail="Scan job not found")
    return item


@app.post("/scans/upload", status_code=202, dependencies=[Depends(_verify_auth)])
async def upload_scan(
    file: UploadFile = File(...),
    target_name: str = Query(default="upload"),
    tools: str = Query(default="gitleaks,semgrep,vacuum"),
) -> dict[str, Any]:
    raw = await file.read()
    if not raw or len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="File size invalid or exceeds limit")
    selected = [t.strip().lower() for t in tools.split(",") if t.strip()] or ["gitleaks", "semgrep", "vacuum"]
    job_id = f"scan-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    record: dict[str, Any] = {
        "job_id": job_id,
        "target_name": target_name,
        "tools": selected,
        "status": "queued",
        "created_at": _utc_now(),
        "started_at": "",
        "completed_at": "",
        "duration_sec": None,
        "finding_count": 0,
        "findings": [],
        "error": "",
    }
    with SCANS_LOCK:
        SCANS[job_id] = record
        while len(SCANS) > MAX_SCANS:
            SCANS.popitem(last=False)
    threading.Thread(target=_execute_scan, args=(job_id, file.filename or "upload.zip", raw, selected), daemon=True).start()
    return {"ok": True, **{k: v for k, v in record.items() if k != "findings"}}
