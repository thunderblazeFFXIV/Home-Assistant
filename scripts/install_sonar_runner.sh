#!/usr/bin/env bash
# Hardened SonarQube Scanner Runner daemon for Home Assistant Security Hub
#
# Prerequisites:
#   - Root privileges on the SonarQube host/LXC (systemd + python3)
#   - Either Docker (with sonarsource/sonar-scanner-cli) or local sonar-scanner CLI
#
# Environment variables:
#   SONAR_TOKEN    (required) SonarQube API token (matches HA secrets.yaml)
#   RUNNER_API_KEY (optional) X-API-Key expected from HA; defaults to SONAR_TOKEN
#   SONAR_HOST_URL (optional) Local SonarQube URL (default: http://127.0.0.1:9000)
#   LISTEN_HOST    (optional) Bind address (default: 0.0.0.0)
#   LISTEN_PORT    (optional) Bind port (default: 9090)
#   HA_ALLOWED_IP  (optional) Comma-separated client IPs allowed alongside localhost
#   SCANNER_IMAGE  (optional) Docker scanner image (default: sonarsource/sonar-scanner-cli:latest)
#
# Run on your SonarQube host as root:
#   sudo SONAR_TOKEN="<your_sonarqube_api_key>" HA_ALLOWED_IP="<HA_IP>" bash install_sonar_runner.sh
#
# Listens on 0.0.0.0:9090 (restricted to 127.0.0.1 & HA_ALLOWED_IP + X-API-Key).
# Accepts .zip code archives from HA Security Hub, runs sonarsource/sonar-scanner-cli
# (or local sonar-scanner CLI) against local SonarQube (http://127.0.0.1:9000),
# deletes the temporary source directory immediately on completion, and exposes job status.
set -euo pipefail

# --- Environment Configuration & Prerequisites ---
LISTEN_HOST="${LISTEN_HOST:-0.0.0.0}"
LISTEN_PORT="${LISTEN_PORT:-9090}"
SONAR_HOST_URL="${SONAR_HOST_URL:-http://127.0.0.1:9000}"
HA_ALLOWED_IP="${HA_ALLOWED_IP:-}"
SCANNER_IMAGE="${SCANNER_IMAGE:-sonarsource/sonar-scanner-cli:latest}"

if [[ -z "${SONAR_TOKEN:-}" ]]; then
  echo "ERROR: Set SONAR_TOKEN to your sonarqube_api_key (same value as HA /config/secrets.yaml)." >&2
  echo "Usage: sudo SONAR_TOKEN='<token>' bash $0" >&2
  exit 1
fi

# Prefer an already-cached Docker image so air-gapped/offline hosts never block on registry pulls
if command -v docker >/dev/null 2>&1; then
  if docker image inspect "${SCANNER_IMAGE}" >/dev/null 2>&1; then
    echo "Found local image ${SCANNER_IMAGE} (offline mode, skipping docker pull)."
  else
    echo "Pulling ${SCANNER_IMAGE}..."
    docker pull "${SCANNER_IMAGE}"
  fi
elif ! command -v sonar-scanner >/dev/null 2>&1; then
  echo "ERROR: Neither 'docker' nor 'sonar-scanner' CLI was found on this host." >&2
  exit 1
fi

# --- Environment File & Secrets ---
# Restrict file creation mask before writing SONAR_TOKEN to /etc/sonar-runner.env
umask 077
cat <<EOF >/etc/sonar-runner.env
SONAR_TOKEN=${SONAR_TOKEN}
RUNNER_API_KEY=${RUNNER_API_KEY:-${SONAR_TOKEN}}
SONAR_HOST_URL=${SONAR_HOST_URL}
LISTEN_HOST=${LISTEN_HOST}
LISTEN_PORT=${LISTEN_PORT}
HA_ALLOWED_IP=${HA_ALLOWED_IP}
SCANNER_IMAGE=${SCANNER_IMAGE}
EOF
chmod 600 /etc/sonar-runner.env

# --- Embedded Python Runner Daemon (/usr/local/bin/sonar-runner.py) ---
cat <<'PYEOF' >/usr/local/bin/sonar-runner.py
#!/usr/bin/env python3
"""Hardened local SonarQube Scanner Runner for Home Assistant Security Hub."""

from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import hmac
import http.server
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse
import uuid
import zipfile

# --- Configuration & Concurrency Guards ---
LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "9090"))
SONAR_HOST_URL = os.environ.get("SONAR_HOST_URL", "http://127.0.0.1:9000").rstrip("/")
SONAR_TOKEN = os.environ.get("SONAR_TOKEN", "").strip()
RUNNER_API_KEY = os.environ.get("RUNNER_API_KEY", SONAR_TOKEN).strip()
SCANNER_IMAGE = os.environ.get("SCANNER_IMAGE", "sonarsource/sonar-scanner-cli:latest")
ALLOWED_IPS = {"127.0.0.1", "::1"}
for _ip in os.environ.get("HA_ALLOWED_IP", "").split(","):
    if _ip.strip():
        ALLOWED_IPS.add(_ip.strip())

# Caps on uploaded zip size, unpacked bytes (zip-bomb guard), and retained job history
MAX_ZIP_BYTES = 35 * 1024 * 1024
MAX_EXTRACTED_BYTES = 80 * 1024 * 1024
MAX_JOBS = 50
KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,400}$")

JOBS_LOCK = threading.Lock()
JOBS: OrderedDict[str, dict] = OrderedDict()
# Serialize scans one at a time to prevent RAM spikes and shared scanner cache contention
SCAN_SEMAPHORE = threading.Semaphore(1)


def _detect_engine() -> str:
    """Prefer native sonar-scanner CLI when installed; otherwise fall back to Docker."""
    if shutil.which("sonar-scanner"):
        return "cli"
    if shutil.which("docker"):
        return "docker"
    return "none"


ENGINE = _detect_engine()


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


# --- Archive Extraction & Scan Execution ---
def _safe_extract_zip(zip_bytes: bytes, dest_dir: str) -> int:
    """Extract archive safely, blocking zip-slip traversal and enforcing MAX_EXTRACTED_BYTES."""
    total = 0
    dest_real = os.path.realpath(dest_dir)
    with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            rel = info.filename.replace("\\", "/").lstrip("/")
            if not rel or ".." in rel.split("/"):
                continue
            target = os.path.realpath(os.path.join(dest_real, rel))
            if os.path.commonpath([dest_real, target]) != dest_real:
                continue
            data = zf.read(info)
            total += len(data)
            if total > MAX_EXTRACTED_BYTES:
                raise ValueError("Extracted archive exceeds size limit")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as out_f:
                out_f.write(data)
    return total


def _run_job(job_id: str, project_key: str, project_name: str, zip_bytes: bytes) -> None:
    """Unpack a submitted zip, run SonarScanner, record status/logs, and scrub temp files."""
    tmp_dir = ""
    t0 = time.monotonic()
    with SCAN_SEMAPHORE:
        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]["status"] = "running"
                JOBS[job_id]["started_at"] = _utc_now()
        try:
            tmp_dir = tempfile.mkdtemp(prefix=f"sonar_run_{job_id}_")
            # World-readable mode allows the non-root user inside sonar-scanner-cli to read /usr/src:ro
            os.chmod(tmp_dir, 0o755)
            _safe_extract_zip(zip_bytes, tmp_dir)

            # Auto-wire Cobertura Python coverage report when no sonar-project.properties is bundled
            extra_sonar_args = []
            props_file = os.path.join(tmp_dir, "sonar-project.properties")
            if not os.path.isfile(props_file):
                for cov_rel in ("coverage.xml", "testing/reports/coverage.xml"):
                    if os.path.isfile(os.path.join(tmp_dir, cov_rel)):
                        extra_sonar_args.append(f"-Dsonar.python.coverage.reportPaths={cov_rel}")
                        break

            if ENGINE == "cli":
                cmd = [
                    "sonar-scanner",
                    f"-Dsonar.host.url={SONAR_HOST_URL}",
                    f"-Dsonar.projectKey={project_key}",
                    f"-Dsonar.projectName={project_name}",
                    "-Dsonar.sources=.",
                    "-Dsonar.qualitygate.wait=true",
                    "-Dsonar.qualitygate.timeout=180",
                    "-Dsonar.scm.disabled=true",
                    *extra_sonar_args,
                ]
                env = os.environ.copy()
                env["SONAR_TOKEN"] = SONAR_TOKEN
                proc = subprocess.run(
                    cmd,
                    cwd=tmp_dir,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=360,
                )
            elif ENGINE == "docker":
                # --pull=never keeps air-gapped scans offline; --network host reaches local SonarQube;
                # working directory is placed in /tmp so the bind-mounted /usr/src stays read-only
                cmd = [
                    "docker",
                    "run",
                    "--rm",
                    "--pull=never",
                    "--network",
                    "host",
                    "-e",
                    f"SONAR_HOST_URL={SONAR_HOST_URL}",
                    "-e",
                    f"SONAR_TOKEN={SONAR_TOKEN}",
                    "-v",
                    f"{tmp_dir}:/usr/src:ro",
                    "-v",
                    "sonar_runner_cache:/opt/sonar-scanner/.sonar/cache",
                    SCANNER_IMAGE,
                    f"-Dsonar.projectKey={project_key}",
                    f"-Dsonar.projectName={project_name}",
                    "-Dsonar.sources=.",
                    "-Dsonar.working.directory=/tmp/.scannerwork",
                    "-Dsonar.qualitygate.wait=true",
                    "-Dsonar.qualitygate.timeout=180",
                    "-Dsonar.scm.disabled=true",
                    *extra_sonar_args,
                ]
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    timeout=360,
                )
            else:
                raise RuntimeError("No sonar-scanner CLI or docker runtime available")

            combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
            tail = "\n".join(combined.splitlines()[-25:])
            # Note: sonar.qualitygate.wait=true exits non-zero if Quality Gate FAILS even though analysis succeeded.
            analysis_ok = (proc.returncode == 0) or ("ANALYSIS SUCCESSFUL" in combined)
            gate_failed = ("QUALITY GATE STATUS: FAILED" in combined) or ("Quality Gate status: ERROR" in combined)
            with JOBS_LOCK:
                if job_id in JOBS:
                    JOBS[job_id]["status"] = "completed" if analysis_ok else "failed"
                    JOBS[job_id]["exit_code"] = proc.returncode
                    JOBS[job_id]["quality_gate_failed"] = gate_failed
                    JOBS[job_id]["completed_at"] = _utc_now()
                    JOBS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                    JOBS[job_id]["error"] = "" if analysis_ok else (tail[-400:] or f"sonar-scanner exit {proc.returncode}")
                    JOBS[job_id]["log_tail"] = tail[-1600:]
        except Exception as err:
            with JOBS_LOCK:
                if job_id in JOBS:
                    JOBS[job_id]["status"] = "failed"
                    JOBS[job_id]["completed_at"] = _utc_now()
                    JOBS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                    JOBS[job_id]["error"] = str(err)
        finally:
            # Always wipe extracted source code immediately after scan completes or fails
            if tmp_dir and os.path.isdir(tmp_dir):
                shutil.rmtree(tmp_dir, ignore_errors=True)


# --- HTTP API Request Handler ---
class Handler(http.server.BaseHTTPRequestHandler):
    """IP-restricted, X-API-Key authenticated HTTP API for async SonarQube scan jobs."""

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send_json(self, status: int, payload: dict | list) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _check_ip(self) -> bool:
        if self.client_address[0] not in ALLOWED_IPS:
            self._send_json(403, {"ok": False, "error": "Forbidden client IP"})
            return False
        return True

    def _check_auth(self) -> bool:
        # Constant-time digest comparison avoids timing leaks on X-API-Key
        hdr = (self.headers.get("X-API-Key") or "").strip()
        if not RUNNER_API_KEY or not hdr or not hmac.compare_digest(hdr, RUNNER_API_KEY):
            self._send_json(401, {"ok": False, "error": "Invalid X-API-Key"})
            return False
        return True

    def do_GET(self) -> None:
        if not self._check_ip():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        if path == "/health":
            with JOBS_LOCK:
                active = sum(1 for j in JOBS.values() if j["status"] in ("queued", "running"))
            self._send_json(200, {
                "status": "ok",
                "engine": ENGINE,
                "sonar_url": SONAR_HOST_URL,
                "active_jobs": active,
            })
            return

        if not self._check_auth():
            return

        if path == "/scans":
            with JOBS_LOCK:
                items = list(reversed(JOBS.values()))
            self._send_json(200, {"ok": True, "jobs": items})
            return

        if path.startswith("/scans/"):
            jid = path.split("/", 2)[2].strip()
            with JOBS_LOCK:
                job = JOBS.get(jid)
            if not job:
                self._send_json(404, {"ok": False, "error": "Job not found"})
                return
            self._send_json(200, job)
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not self._check_ip() or not self._check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")
        if path != "/scans/upload":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return

        qs = parse_qs(parsed.query)
        project_key = (qs.get("project_key") or [""])[0].strip()
        project_name = (qs.get("project_name") or [project_key])[0].strip() or project_key
        # SonarQube rejects purely numeric project keys as well as characters outside KEY_RE
        if not project_key or not KEY_RE.match(project_key) or project_key.isdigit():
            self._send_json(400, {"ok": False, "error": "Invalid project_key"})
            return

        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_ZIP_BYTES:
            self._send_json(400, {"ok": False, "error": f"Archive must be between 1 byte and {MAX_ZIP_BYTES} bytes"})
            return

        body = self.rfile.read(length)
        if not zipfile.is_zipfile(io.BytesIO(body)):
            self._send_json(400, {"ok": False, "error": "Body must be a valid .zip archive"})
            return

        job_id = f"sq-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
        record = {
            "job_id": job_id,
            "project_key": project_key,
            "project_name": project_name,
            "status": "queued",
            "created_at": _utc_now(),
            "started_at": "",
            "completed_at": "",
            "duration_sec": None,
            "exit_code": None,
            "quality_gate_failed": False,
            "error": "",
            "log_tail": "",
        }
        with JOBS_LOCK:
            JOBS[job_id] = record
            while len(JOBS) > MAX_JOBS:
                JOBS.popitem(last=False)

        threading.Thread(
            target=_run_job,
            args=(job_id, project_key, project_name, body),
            daemon=True,
        ).start()
        self._send_json(202, {"ok": True, **record})


if __name__ == "__main__":
    http.server.ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), Handler).serve_forever()
PYEOF

chmod 755 /usr/local/bin/sonar-runner.py

# --- Systemd Service & Health Verification ---
cat <<'EOF' >/etc/systemd/system/sonar-runner.service
[Unit]
Description=SonarQube Scanner Runner for Home Assistant Security Hub
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/sonar-runner.env
ExecStart=/usr/bin/python3 /usr/local/bin/sonar-runner.py
Restart=always
RestartSec=3
# Prevent privilege escalation via setuid/setgid binaries inside the daemon process
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now sonar-runner.service
sleep 1
curl -s "http://127.0.0.1:${LISTEN_PORT}/health"
echo ""
