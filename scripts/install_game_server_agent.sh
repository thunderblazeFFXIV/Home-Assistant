#!/usr/bin/env bash
# Hardened Local Game Server Control Agent for Home Assistant Game Servers Hub
#
# Prerequisites:
#   - Root privileges on an Ubuntu/Debian game server host (systemd + python3)
#   - Optional runtime tools for 1-click provisioning: steamcmd, docker, or java
#
# Environment variables:
#   HA_ALLOWED_IP        (recommended) Comma-separated HA client IPs allowed alongside localhost
#   AGENT_API_KEY        (optional)    Override X-API-Key; preserves existing key or auto-generates
#   LISTEN_HOST          (optional)    Bind address (default: 0.0.0.0)
#   LISTEN_PORT          (optional)    Bind port (default: 9147)
#   DEFAULT_GAME_USER    (optional)    Default Linux user for provisioned servers
#   DEFAULT_BACKUP_MOUNT   (optional)    Expected dedicated mount point for backup disks
#   PROTECTED_SERVICES     (optional)    Comma-separated game IDs/services blocked from provisioning overwrites
#   DISABLE_GAME_AUTOSTART (optional)    Disable boot auto-start for registered games on install/upgrade (default: 1)
#
# Run on your Ubuntu game server host as root:
#   sudo HA_ALLOWED_IP="<HA_IP>" bash install_game_server_agent.sh
#
# Optional overrides:
#   sudo AGENT_API_KEY="<key>" LISTEN_PORT=9147 HA_ALLOWED_IP="192.168.1.52" bash install_game_server_agent.sh
#
# Safe to run while existing game servers are actively running:
# this script NEVER stops or restarts any game service.
set -euo pipefail

# --- Environment Configuration & Prerequisites ---
LISTEN_HOST="${LISTEN_HOST:-0.0.0.0}"
LISTEN_PORT="${LISTEN_PORT:-9147}"
HA_ALLOWED_IP="${HA_ALLOWED_IP:-}"
DEFAULT_GAME_USER="${DEFAULT_GAME_USER:-${SUDO_USER:-gameserver}}"
DEFAULT_BACKUP_MOUNT="${DEFAULT_BACKUP_MOUNT:-}"
PROTECTED_SERVICES="${PROTECTED_SERVICES:-}"
DISABLE_GAME_AUTOSTART="${DISABLE_GAME_AUTOSTART:-1}"
CONFIG_DIR="/etc/game-server-agent"
ENV_FILE="/etc/game-server-agent.env"
GAMES_FILE="${CONFIG_DIR}/games.json"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: Please run as root (e.g. sudo bash $0)." >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "ERROR: python3 is required on this host." >&2
  exit 1
fi

mkdir -p "${CONFIG_DIR}"
chmod 750 "${CONFIG_DIR}"

# --- API Key & Existing Env Preservation ---
# Preserve existing env settings on re-install unless explicitly overridden
_read_env_val() {
  local key="$1"
  if [[ -f "${ENV_FILE}" ]]; then
    grep -E "^${key}=" "${ENV_FILE}" | head -n 1 | cut -d'=' -f2- | tr -d '\r\n' || true
  fi
}

EXISTING_KEY="$(_read_env_val AGENT_API_KEY | tr -d '[:space:]')"
if [[ -z "${HA_ALLOWED_IP}" ]]; then
  HA_ALLOWED_IP="$(_read_env_val HA_ALLOWED_IP)"
fi
if [[ -z "${DEFAULT_BACKUP_MOUNT}" ]]; then
  DEFAULT_BACKUP_MOUNT="$(_read_env_val DEFAULT_BACKUP_MOUNT)"
fi
if [[ -z "${PROTECTED_SERVICES}" ]]; then
  PROTECTED_SERVICES="$(_read_env_val PROTECTED_SERVICES)"
fi
EXISTING_GAME_USER="$(_read_env_val DEFAULT_GAME_USER)"
if [[ -z "${DEFAULT_GAME_USER:-}" || ( -n "${EXISTING_GAME_USER}" && "${DEFAULT_GAME_USER}" == "${SUDO_USER:-gameserver}" ) ]]; then
  DEFAULT_GAME_USER="${EXISTING_GAME_USER:-${DEFAULT_GAME_USER}}"
fi

if [[ -n "${AGENT_API_KEY:-}" ]]; then
  FINAL_KEY="${AGENT_API_KEY}"
elif [[ -n "${EXISTING_KEY}" ]]; then
  FINAL_KEY="${EXISTING_KEY}"
else
  FINAL_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
fi

# Lock file permissions before writing AGENT_API_KEY to disk
umask 077
cat <<EOF >"${ENV_FILE}"
AGENT_API_KEY=${FINAL_KEY}
LISTEN_HOST=${LISTEN_HOST}
LISTEN_PORT=${LISTEN_PORT}
HA_ALLOWED_IP=${HA_ALLOWED_IP}
DEFAULT_GAME_USER=${DEFAULT_GAME_USER}
DEFAULT_BACKUP_MOUNT=${DEFAULT_BACKUP_MOUNT}
PROTECTED_SERVICES=${PROTECTED_SERVICES}
GAMES_CONFIG_PATH=${GAMES_FILE}
EOF
chmod 600 "${ENV_FILE}"

# --- Game Registry Initialization ---
# Seed an empty game registry ONLY if games.json does not already exist
if [[ ! -f "${GAMES_FILE}" ]]; then
  cat <<'JSONEOF' >"${GAMES_FILE}"
{
  "games": []
}
JSONEOF
  chmod 640 "${GAMES_FILE}"
  echo "Initialized empty game registry at ${GAMES_FILE}"
else
  echo "Preserving existing game registry at ${GAMES_FILE}"
fi

# --- Embedded Python Agent Daemon (/usr/local/bin/game-server-agent.py) ---
cat <<'PYEOF' >/usr/local/bin/game-server-agent.py
#!/usr/bin/env python3
"""Hardened Local Game Server Control Agent for Home Assistant Home Hub.

Provides a zero-dependency HTTP JSON API restricted by client IP + X-API-Key:
  GET  /health               -> Basic liveness check (IP-restricted)
  GET  /status               -> Host metrics, per-game systemd/backup status, recent jobs
  GET  /games/<id>/logs      -> Recent journalctl output for a game's systemd service
  POST /games/<id>/action    -> Async start | stop | restart | update | backup job
  GET  /jobs/<job_id>        -> Status & stdout/stderr tail for an async job
  POST /games                -> Create or update a game definition in games.json
  DELETE /games/<id>         -> Remove a game definition from games.json
"""

from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import hmac
import http.server
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import subprocess
import threading
import time
from typing import Any
from urllib.parse import parse_qs, urlparse
import urllib.request
import uuid
import zipfile

# --- Configuration, Validation & Registry Persistence ---
LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0").strip() or "0.0.0.0"
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "9147") or "9147")
AGENT_API_KEY = os.environ.get("AGENT_API_KEY", "").strip()
DEFAULT_GAME_USER = os.environ.get("DEFAULT_GAME_USER", "gameserver").strip() or "gameserver"
DEFAULT_BACKUP_MOUNT = os.environ.get("DEFAULT_BACKUP_MOUNT", "").strip()
PROTECTED_SERVICES = {
    s.strip().lower()
    for s in os.environ.get("PROTECTED_SERVICES", "").split(",")
    if s.strip()
}
GAMES_CONFIG_PATH = Path(os.environ.get("GAMES_CONFIG_PATH", "/etc/game-server-agent/games.json"))

ALLOWED_IPS = {"127.0.0.1", "::1"}
for _ip in os.environ.get("HA_ALLOWED_IP", "").split(","):
    if _ip.strip():
        ALLOWED_IPS.add(_ip.strip())

# Strict allowlist regexes block command/path injection before inputs reach systemd or subprocesses
GAME_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
SERVICE_RE = re.compile(r"^[A-Za-z0-9@_.-]{1,128}\.service$")
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
APP_ID_RE = re.compile(r"^\d{1,12}$")
VALID_ACTIONS = ("start", "stop", "restart", "update", "backup")
MAX_JOBS = 40
MAX_LOG_TAIL_CHARS = 12000

CONFIG_LOCK = threading.Lock()
JOBS_LOCK = threading.Lock()
JOBS: OrderedDict[str, dict[str, Any]] = OrderedDict()
# Per-game mutexes serialize start/stop/update/provision operations for the same server
GAME_LOCKS_GUARD = threading.Lock()
GAME_LOCKS: dict[str, threading.Lock] = {}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _game_lock(game_id: str) -> threading.Lock:
    """Return (or lazily create) the serialization mutex for a single game ID."""
    with GAME_LOCKS_GUARD:
        lock = GAME_LOCKS.get(game_id)
        if lock is None:
            lock = threading.Lock()
            GAME_LOCKS[game_id] = lock
        return lock


def _is_safe_abs_path(val: str) -> bool:
    """Reject relative paths, NUL bytes, and parent-directory traversal segments."""
    if not val:
        return True
    if not val.startswith("/") or "\x00" in val or ".." in Path(val).parts:
        return False
    return True


def _validate_game(raw: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
    """Validate and normalize a game registry payload before saving or executing."""
    if not isinstance(raw, dict):
        return None, "Game payload must be an object"
    gid = str(raw.get("id") or "").strip().lower()
    if not GAME_ID_RE.match(gid):
        return None, "Invalid game id (use lowercase letters, digits, - or _)"
    name = str(raw.get("name") or gid).strip()[:80]
    icon = str(raw.get("icon") or "🎮").strip()[:8] or "🎮"
    service = str(raw.get("service") or "").strip()
    if service and not service.endswith(".service"):
        service = f"{service}.service"
    if not SERVICE_RE.match(service):
        return None, "Invalid systemd service name (expected e.g. mygame.service)"
    user = str(raw.get("user") or "").strip()
    if user and not USER_RE.match(user):
        return None, "Invalid Linux username"
    install_dir = str(raw.get("install_dir") or "").strip()
    if install_dir and not _is_safe_abs_path(install_dir):
        return None, "install_dir must be a clean absolute path"
    steam_app_id = str(raw.get("steam_app_id") or "").strip()
    if steam_app_id and not APP_ID_RE.match(steam_app_id):
        return None, "steam_app_id must be numeric"
    steam_validate = bool(raw.get("steam_validate", True))
    update_script = str(raw.get("update_script") or "").strip()
    if update_script and not _is_safe_abs_path(update_script):
        return None, "update_script must be a clean absolute path"
    backup_script = str(raw.get("backup_script") or "").strip()
    if backup_script and not _is_safe_abs_path(backup_script):
        return None, "backup_script must be a clean absolute path"
    backup_dir = str(raw.get("backup_dir") or "").strip()
    if backup_dir and not _is_safe_abs_path(backup_dir):
        return None, "backup_dir must be a clean absolute path"
    backup_mount_expected = str(raw.get("backup_mount_expected") or "").strip()
    if backup_mount_expected and not _is_safe_abs_path(backup_mount_expected):
        return None, "backup_mount_expected must be a clean absolute path"
    try:
        port = int(raw.get("port") or 0)
    except (TypeError, ValueError):
        port = 0
    if port < 0 or port > 65535:
        return None, "port must be between 0 and 65535"
    protocol = str(raw.get("protocol") or "UDP").strip().upper()
    if protocol not in ("UDP", "TCP", "TCP/UDP"):
        protocol = "UDP"
    try:
        max_age = float(raw.get("backup_max_age_hours") or 6.0)
    except (TypeError, ValueError):
        max_age = 6.0
    max_age = max(0.5, min(168.0, max_age))
    cron_pat = str(raw.get("backup_cron_pattern") or "").strip()[:80]
    notes = str(raw.get("notes") or "").strip()[:240]

    return {
        "id": gid,
        "name": name,
        "icon": icon,
        "service": service,
        "user": user,
        "install_dir": install_dir,
        "steam_app_id": steam_app_id,
        "steam_validate": steam_validate,
        "update_script": update_script,
        "port": port,
        "protocol": protocol,
        "show_connect": bool(raw.get("show_connect", port > 0)),
        "backup_script": backup_script,
        "backup_dir": backup_dir,
        "backup_mount_expected": backup_mount_expected,
        "backup_max_age_hours": max_age,
        "backup_cron_pattern": cron_pat,
        "notes": notes,
    }, ""


def _load_games() -> list[dict[str, Any]]:
    with CONFIG_LOCK:
        if not GAMES_CONFIG_PATH.is_file():
            return []
        try:
            data = json.loads(GAMES_CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            return []
        raw_list = data.get("games") if isinstance(data, dict) else []
        out: list[dict[str, Any]] = []
        if isinstance(raw_list, list):
            for item in raw_list:
                clean, _err = _validate_game(item)
                if clean is not None:
                    out.append(clean)
        return out


def _save_games(games: list[dict[str, Any]]) -> None:
    """Persist games.json atomically via a sibling temp file + os.replace."""
    with CONFIG_LOCK:
        GAMES_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = GAMES_CONFIG_PATH.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps({"games": games}, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, GAMES_CONFIG_PATH)


# --- Host Telemetry, Mount Resolution & Backup Health ---
def _read_proc_mounts() -> list[tuple[str, str, str]]:
    """Parse /proc/mounts into (device, mount_point, fstype) tuples, unescaping \\040 spaces."""
    mounts: list[tuple[str, str, str]] = []
    try:
        for line in Path("/proc/mounts").read_text(encoding="utf-8", errors="replace").splitlines():
            parts = line.split()
            if len(parts) >= 3:
                mounts.append((parts[0], parts[1].replace("\\040", " "), parts[2]))
    except OSError:
        pass
    return mounts


def _resolve_mount_info(target_path: str, mounts: list[tuple[str, str, str]]) -> dict[str, Any]:
    """Find the active mountpoint owning target_path (walking up if path doesn't exist yet)."""
    p = Path(target_path)
    cur = p
    while not cur.exists() and cur != cur.parent:
        cur = cur.parent
    resolved = str(cur.resolve()) if cur.exists() else str(p)
    best_dev = ""
    best_mp = "/"
    best_fs = ""
    best_len = -1
    for dev, mp, fstype in mounts:
        if resolved == mp or (mp == "/" and resolved.startswith("/")) or resolved.startswith(mp.rstrip("/") + "/"):
            if len(mp) > best_len:
                best_len = len(mp)
                best_dev = dev
                best_mp = mp
                best_fs = fstype
    usage_obj: dict[str, Any] = {}
    try:
        du = shutil.disk_usage(resolved)
        gb = float(1024 ** 3)
        usage_obj = {
            "total_gb": round(du.total / gb, 1),
            "used_gb": round(du.used / gb, 1),
            "free_gb": round(du.free / gb, 1),
            "pct": round((du.used / du.total) * 100.0, 1) if du.total > 0 else 0.0,
        }
    except OSError:
        pass
    return {
        "path": target_path,
        "device": best_dev,
        "mount_point": best_mp,
        "fstype": best_fs,
        "is_dedicated_mount": best_mp != "/" and os.path.ismount(target_path),
        **usage_obj,
    }


def _get_host_metrics(games: list[dict[str, Any]]) -> dict[str, Any]:
    hostname = socket.gethostname()
    uptime_sec = 0.0
    try:
        uptime_sec = float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0])
    except Exception:
        pass

    load_1, load_5, load_15 = 0.0, 0.0, 0.0
    try:
        load_1, load_5, load_15 = os.getloadavg()
    except OSError:
        pass

    mem_total_kb = 0
    mem_avail_kb = 0
    try:
        for ln in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if ln.startswith("MemTotal:"):
                mem_total_kb = int(ln.split()[1])
            elif ln.startswith("MemAvailable:"):
                mem_avail_kb = int(ln.split()[1])
    except Exception:
        pass
    mem_used_kb = max(0, mem_total_kb - mem_avail_kb)
    mem_total_mb = round(mem_total_kb / 1024.0, 1) if mem_total_kb else 0.0
    mem_used_mb = round(mem_used_kb / 1024.0, 1) if mem_total_kb else 0.0
    mem_pct = round((mem_used_kb / mem_total_kb) * 100.0, 1) if mem_total_kb else 0.0

    mounts = _read_proc_mounts()
    disk_paths: list[str] = ["/"]
    for g in games:
        mp = str(g.get("backup_mount_expected") or "").strip()
        if mp and mp not in disk_paths:
            disk_paths.append(mp)
    disks = [_resolve_mount_info(dp, mounts) for dp in disk_paths]

    return {
        "hostname": hostname,
        "uptime_sec": round(uptime_sec, 1),
        "cpu_count": os.cpu_count() or 1,
        "load_1m": round(load_1, 2),
        "load_5m": round(load_5, 2),
        "load_15m": round(load_15, 2),
        "mem_total_mb": mem_total_mb,
        "mem_used_mb": mem_used_mb,
        "mem_pct": mem_pct,
        "disks": disks,
        "capabilities": {
            "provision_api": True,
            "boot_autostart_api": True,
            "worlds_api": True,
            "steamcmd": bool(shutil.which("steamcmd") or os.path.isfile("/usr/games/steamcmd")),
            "docker": bool(shutil.which("docker")),
            "java": bool(shutil.which("java")),
            "default_user": next((g.get("user") for g in games if g.get("user")), DEFAULT_GAME_USER),
        },
    }


def _get_systemd_status(service: str) -> dict[str, Any]:
    props = (
        "LoadState",
        "ActiveState",
        "SubState",
        "UnitFileState",
        "MainPID",
        "MemoryCurrent",
        "CPUUsageNSec",
        "ActiveEnterTimestampMonotonic",
        "ActiveEnterTimestamp",
        "NRestarts",
        "Description",
    )
    out: dict[str, Any] = {
        "load_state": "unknown",
        "active_state": "unknown",
        "sub_state": "unknown",
        "unit_file_state": "unknown",
        "running": False,
        "enabled": False,
        "pid": 0,
        "memory_mb": None,
        "uptime_sec": 0,
        "started_at": "",
        "restarts": 0,
        "description": "",
    }
    try:
        proc = subprocess.run(
            ["systemctl", "show", service, "--no-pager", *[f"--property={p}" for p in props]],
            capture_output=True,
            text=True,
            timeout=5,
        )
        kv: dict[str, str] = {}
        for line in (proc.stdout or "").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                kv[k.strip()] = v.strip()
        out["load_state"] = kv.get("LoadState", "unknown")
        out["active_state"] = kv.get("ActiveState", "unknown")
        out["sub_state"] = kv.get("SubState", "unknown")
        out["unit_file_state"] = kv.get("UnitFileState", "unknown")
        out["running"] = out["active_state"] == "active" and out["sub_state"] in ("running", "exited")
        out["enabled"] = out["unit_file_state"] in ("enabled", "static")
        try:
            out["pid"] = int(kv.get("MainPID") or 0)
        except ValueError:
            out["pid"] = 0
        mem_raw = kv.get("MemoryCurrent", "")
        if mem_raw.isdigit():
            mem_bytes = int(mem_raw)
            # Filter out systemd's UINT64_MAX sentinel reported when cgroup memory accounting is unset
            if mem_bytes < (1 << 60):
                out["memory_mb"] = round(mem_bytes / (1024.0 * 1024.0), 1)
        try:
            out["restarts"] = int(kv.get("NRestarts") or 0)
        except ValueError:
            out["restarts"] = 0
        out["started_at"] = kv.get("ActiveEnterTimestamp", "")
        out["description"] = kv.get("Description", "")
        enter_us = kv.get("ActiveEnterTimestampMonotonic", "")
        if out["running"] and enter_us.isdigit() and int(enter_us) > 0:
            now_us = int(time.monotonic() * 1_000_000)
            out["uptime_sec"] = max(0, int((now_us - int(enter_us)) / 1_000_000))
    except Exception as err:
        out["error"] = str(err)
    return out


def _check_cron_entries(pattern: str, game_user: str) -> dict[str, Any]:
    if not pattern:
        return {"configured": False, "owner": "", "line": ""}
    users_to_check = ["root"]
    if game_user and game_user not in users_to_check:
        users_to_check.append(game_user)
    for usr in users_to_check:
        try:
            cmd = ["crontab", "-l"] if usr == "root" else ["crontab", "-u", usr, "-l"]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
            if proc.returncode == 0:
                for line in (proc.stdout or "").splitlines():
                    stripped = line.strip()
                    if stripped and not stripped.startswith("#") and pattern in stripped:
                        return {"configured": True, "owner": usr, "line": stripped}
        except Exception:
            continue
    return {"configured": False, "owner": "", "line": ""}


def _get_backup_status(game: dict[str, Any], mounts: list[tuple[str, str, str]]) -> dict[str, Any]:
    backup_dir = str(game.get("backup_dir") or "").strip()
    expected_mount = str(game.get("backup_mount_expected") or "").strip()
    max_age_h = float(game.get("backup_max_age_hours") or 6.0)
    cron_pat = str(game.get("backup_cron_pattern") or "").strip()
    if not cron_pat and game.get("backup_script"):
        cron_pat = Path(str(game["backup_script"])).name

    cron_info = _check_cron_entries(cron_pat, str(game.get("user") or ""))
    info: dict[str, Any] = {
        "configured": bool(backup_dir),
        "backup_dir": backup_dir,
        "backup_script": str(game.get("backup_script") or ""),
        "script_exists": bool(game.get("backup_script") and os.path.isfile(str(game["backup_script"]))),
        "dir_exists": False,
        "mount_expected": expected_mount,
        "mount_ok": True,
        "mount_device": "",
        "mount_point": "",
        "mount_warning": "",
        "count": 0,
        "total_size_mb": 0.0,
        "newest_file": "",
        "newest_mtime_iso": "",
        "newest_age_hours": None,
        "max_age_hours": max_age_h,
        "stale": False,
        "cron_configured": cron_info["configured"],
        "cron_owner": cron_info["owner"],
        "cron_line": cron_info["line"],
        "recent_files": [],
    }
    if not backup_dir:
        return info

    check_mount_path = expected_mount or backup_dir
    m_info = _resolve_mount_info(check_mount_path, mounts)
    info["mount_device"] = m_info["device"]
    info["mount_point"] = m_info["mount_point"]
    if expected_mount:
        is_mounted = os.path.ismount(expected_mount)
        info["mount_ok"] = bool(is_mounted)
        if not is_mounted:
            info["mount_warning"] = (
                f"{expected_mount} is NOT mounted as a separate drive "
                f"(currently writing to {m_info['mount_point']} on {m_info['device'] or 'root disk'})"
            )

    bpath = Path(backup_dir)
    if not bpath.is_dir():
        info["stale"] = True
        return info

    info["dir_exists"] = True
    files_meta: list[tuple[float, str, int]] = []
    try:
        for entry in bpath.iterdir():
            if not entry.is_file():
                continue
            if entry.name.startswith("."):
                continue
            st = entry.stat()
            files_meta.append((st.st_mtime, entry.name, st.st_size))
    except OSError:
        pass

    files_meta.sort(key=lambda t: t[0], reverse=True)
    info["count"] = len(files_meta)
    total_bytes = sum(t[2] for t in files_meta)
    info["total_size_mb"] = round(total_bytes / (1024.0 * 1024.0), 2)

    now_ts = time.time()
    if files_meta:
        newest_mtime, newest_name, _newest_sz = files_meta[0]
        age_h = max(0.0, (now_ts - newest_mtime) / 3600.0)
        info["newest_file"] = newest_name
        info["newest_mtime_iso"] = datetime.fromtimestamp(newest_mtime, tz=timezone.utc).isoformat()
        info["newest_age_hours"] = round(age_h, 2)
        info["stale"] = age_h > max_age_h
    else:
        info["stale"] = True

    info["recent_files"] = [
        {
            "name": nm,
            "size_mb": round(sz / (1024.0 * 1024.0), 2),
            "mtime_iso": datetime.fromtimestamp(mt, tz=timezone.utc).isoformat(),
            "age_hours": round(max(0.0, (now_ts - mt) / 3600.0), 2),
        }
        for mt, nm, sz in files_meta[:12]
    ]
    return info


# --- Async Job Execution & Game Actions ---
def _active_job_for_game(game_id: str) -> dict[str, Any] | None:
    """Return a copy of the currently queued/running job for game_id, if any."""
    with JOBS_LOCK:
        for job in reversed(JOBS.values()):
            if job.get("game_id") == game_id and job.get("status") in ("queued", "running"):
                return dict(job)
    return None


def _resolve_steamcmd_bin() -> str:
    for cand in (
        shutil.which("steamcmd"),
        "/usr/games/steamcmd",
        "/usr/local/bin/steamcmd",
        "/usr/bin/steamcmd",
    ):
        if cand and os.path.isfile(cand):
            return cand
    return "steamcmd"


def _append_job_log(job_id: str, chunk: str) -> None:
    """Append output to a job's bounded tail buffer (MAX_LOG_TAIL_CHARS)."""
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        cur = (job.get("log_tail") or "") + chunk
        if len(cur) > MAX_LOG_TAIL_CHARS:
            cur = cur[-MAX_LOG_TAIL_CHARS:]
        job["log_tail"] = cur


def _run_step(job_id: str, label: str, argv: list[str], timeout: int = 900) -> int:
    """Run a subprocess step, streaming merged stdout/stderr into the job log under a wall-clock timeout."""
    _append_job_log(job_id, f"\n>>> {label}\n")
    env = os.environ.copy()
    env["PATH"] = f"/usr/games:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:{env.get('PATH', '')}"
    proc = subprocess.Popen(
        argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
        bufsize=1,
    )
    deadline = time.monotonic() + timeout
    assert proc.stdout is not None
    try:
        for line in proc.stdout:
            _append_job_log(job_id, line)
            if time.monotonic() > deadline:
                proc.kill()
                _append_job_log(job_id, f"\n[ERROR] Timed out after {timeout}s\n")
                return 124
        proc.wait(timeout=max(1, int(deadline - time.monotonic())))
    except subprocess.TimeoutExpired:
        proc.kill()
        _append_job_log(job_id, f"\n[ERROR] Timed out after {timeout}s\n")
        return 124
    return int(proc.returncode or 0)


def _execute_game_job(job_id: str, game: dict[str, Any], action: str) -> None:
    gid = game["id"]
    service = game["service"]
    user = str(game.get("user") or "").strip()
    t0 = time.monotonic()

    lock = _game_lock(gid)
    with lock:
        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]["status"] = "running"
                JOBS[job_id]["started_at"] = _utc_now()
        rc = 0
        err_msg = ""
        try:
            if action == "start":
                rc = _run_step(job_id, f"systemctl start {service}", ["systemctl", "start", service], timeout=120)
            elif action == "stop":
                rc = _run_step(job_id, f"systemctl stop {service}", ["systemctl", "stop", service], timeout=120)
            elif action == "restart":
                rc = _run_step(job_id, f"systemctl restart {service}", ["systemctl", "restart", service], timeout=180)
            elif action == "backup":
                b_script = str(game.get("backup_script") or "").strip()
                if not b_script or not os.path.isfile(b_script):
                    raise RuntimeError(f"Backup script not found: {b_script or '(not configured)'}")
                rc = _run_step(job_id, f"bash {b_script}", ["/bin/bash", b_script], timeout=300)
            elif action == "update":
                rc_stop = _run_step(job_id, f"systemctl stop {service}", ["systemctl", "stop", service], timeout=120)
                if rc_stop != 0:
                    _append_job_log(job_id, f"[WARN] stop returned exit {rc_stop}; continuing update...\n")

                steam_app_id = str(game.get("steam_app_id") or "").strip()
                install_dir = str(game.get("install_dir") or "").strip()
                update_script = str(game.get("update_script") or "").strip()

                if update_script and os.path.isfile(update_script):
                    is_docker_game = bool(install_dir and os.path.isfile(os.path.join(install_dir, "docker-compose.yml")))
                    upd_argv = (
                        ["sudo", "-u", user, "/bin/bash", update_script]
                        if (user and user != "root" and not is_docker_game)
                        else ["/bin/bash", update_script]
                    )
                    rc = _run_step(job_id, f"Update script {update_script}", upd_argv, timeout=1200)
                elif steam_app_id and install_dir:
                    steam_bin = _resolve_steamcmd_bin()
                    app_upd = [steam_app_id, "validate"] if game.get("steam_validate", True) else [steam_app_id]
                    steam_argv = [
                        steam_bin,
                        "+force_install_dir",
                        install_dir,
                        "+login",
                        "anonymous",
                        "+app_update",
                        *app_upd,
                        "+quit",
                    ]
                    if user:
                        steam_argv = ["sudo", "-u", user, "-H", *steam_argv]
                    rc = _run_step(
                        job_id,
                        f"steamcmd app_update {steam_app_id} -> {install_dir}" + (f" (as {user})" if user else ""),
                        steam_argv,
                        timeout=1200,
                    )
                else:
                    raise RuntimeError("Neither steam_app_id+install_dir nor update_script is configured")

                rc_start = _run_step(job_id, f"systemctl start {service}", ["systemctl", "start", service], timeout=120)
                if rc == 0 and rc_start != 0:
                    rc = rc_start
                    err_msg = f"Update succeeded but systemctl start failed (exit {rc_start})"
                elif rc != 0:
                    err_msg = f"Update command failed (exit {rc}); start exit={rc_start}"
            else:
                raise RuntimeError(f"Unsupported action: {action}")

            if rc != 0 and not err_msg:
                err_msg = f"Command exited with status {rc}"
        except Exception as exc:
            rc = rc or 1
            err_msg = str(exc)
            _append_job_log(job_id, f"\n[ERROR] {exc}\n")

        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]["status"] = "completed" if rc == 0 else "failed"
                JOBS[job_id]["exit_code"] = rc
                JOBS[job_id]["completed_at"] = _utc_now()
                JOBS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                JOBS[job_id]["error"] = err_msg


# --- One-Click Game Server Provisioning ---
def _resolve_default_game_user(requested: str, existing_games: list[dict[str, Any]]) -> str:
    """Pick the first valid existing Linux user from request, existing games, or root fallback."""
    cand = str(requested or "").strip()
    if cand and USER_RE.match(cand):
        try:
            pwd.getpwnam(cand)
            return cand
        except KeyError:
            pass
    for g in existing_games:
        u = str(g.get("user") or "").strip()
        if u and USER_RE.match(u):
            try:
                pwd.getpwnam(u)
                return u
            except KeyError:
                continue
    return "root"


def _chown_tree(path: Path, username: str) -> None:
    if not username or username == "root":
        return
    try:
        pw = pwd.getpwnam(username)
    except KeyError:
        return
    os.chown(path, pw.pw_uid, pw.pw_gid)
    for root_dir, dirs, files in os.walk(path):
        for d in dirs:
            try:
                os.chown(os.path.join(root_dir, d), pw.pw_uid, pw.pw_gid)
            except OSError:
                pass
        for f in files:
            try:
                os.chown(os.path.join(root_dir, f), pw.pw_uid, pw.pw_gid)
            except OSError:
                pass


def _ensure_root_cron_entry(script_path: str) -> bool:
    """Idempotently add a 4-hour backup cron line to root's crontab without touching existing jobs."""
    cron_line = f"0 */4 * * * {script_path}"
    proc = subprocess.run(["crontab", "-l"], capture_output=True, text=True, timeout=5)
    existing = proc.stdout if proc.returncode == 0 else ""
    for ln in existing.splitlines():
        if script_path in ln.strip() and not ln.strip().startswith("#"):
            return False
    new_cron = (existing.rstrip("\n") + "\n" if existing.strip() else "") + cron_line + "\n"
    upd = subprocess.run(["crontab", "-"], input=new_cron, text=True, capture_output=True, timeout=5)
    if upd.returncode != 0:
        raise RuntimeError(f"Failed updating root crontab: {upd.stderr.strip()}")
    return True


def _detect_linux_executable(install_dir: str) -> str:
    base = Path(install_dir)
    for pat in ("*Server*.sh", "start*.sh", "Start*.sh", "*.sh", "*_server.x86_64", "*Server*.x86_64"):
        for cand in sorted(base.glob(pat)):
            if cand.is_file() and cand.name not in ("backup.sh", "update.sh"):
                os.chmod(cand, 0o755)
                return str(cand)
    return ""


def detect_non_steam_method(install_dir: str) -> str:
    """Infer non-SteamCMD server type from files already present in install_dir."""
    base = Path(install_dir)
    if (base / "TerrariaServer.bin.x86_64").is_file():
        return "terraria_dedicated"
    if (base / "paper.jar").is_file():
        return "paper_mc"
    if (base / "bin" / "x64" / "factorio").is_file():
        return "factorio_headless"
    if (base / "docker-compose.yml").is_file():
        return "docker"
    return ""


def write_non_steam_update_script(method: str, install_dir: str, user: str = "") -> str:
    """Create a safe update.sh script for non-SteamCMD servers (preserving worlds & configs)."""
    if method not in ("terraria_dedicated", "paper_mc", "factorio_headless", "docker"):
        return ""
    inst_path = Path(install_dir)
    inst_path.mkdir(parents=True, exist_ok=True)
    upd_path = inst_path / "update.sh"

    if method == "terraria_dedicated":
        script_body = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            f'INSTALL_DIR="{install_dir}"\n'
            'python3 - "$INSTALL_DIR" <<\'TERRARIA_UPD\'\n'
            "import json\n"
            "import os\n"
            "import shutil\n"
            "import sys\n"
            "import urllib.request\n"
            "import zipfile\n"
            "from pathlib import Path\n\n"
            "inst_path = Path(sys.argv[1])\n"
            'pkg_name = "terraria-server-1458.zip"\n'
            'print("Querying terraria.org for latest Linux Dedicated Server...")\n'
            'req = urllib.request.Request(\n'
            '    "https://terraria.org/api/get/dedicated-servers-names",\n'
            '    headers={"User-Agent": "HomeHubGameAgent/1.0"},\n'
            ")\n"
            "with urllib.request.urlopen(req, timeout=20) as r1:\n"
            '    names = json.loads(r1.read().decode("utf-8"))\n'
            "if isinstance(names, list) and names:\n"
            '    pc_pkg = next((str(n).strip() for n in names if str(n).strip().lower().startswith("terraria-server-")), str(names[0]).strip())\n'
            "    if pc_pkg:\n"
            "        pkg_name = pc_pkg\n"
            'dl_url = f"https://terraria.org/api/download/pc-dedicated-server/{pkg_name}"\n'
            'print(f"Downloading {dl_url}...")\n'
            'zip_dst = inst_path / ".terraria-update.zip"\n'
            'req_dl = urllib.request.Request(dl_url, headers={"User-Agent": "HomeHubGameAgent/1.0"})\n'
            'with urllib.request.urlopen(req_dl, timeout=180) as r_dl, open(zip_dst, "wb") as f_out:\n'
            "    shutil.copyfileobj(r_dl, f_out)\n"
            "extracted = 0\n"
            'with zipfile.ZipFile(zip_dst, "r") as zf:\n'
            "    for member in zf.infolist():\n"
            "        if member.is_dir():\n"
            "            continue\n"
            '        parts = [p for p in member.filename.replace("\\\\", "/").split("/") if p and p != ".."]\n'
            '        if "Linux" not in parts:\n'
            "            continue\n"
            '        rel_parts = parts[parts.index("Linux") + 1:]\n'
            "        if not rel_parts:\n"
            "            continue\n"
            '        if rel_parts[0].lower() in ("worlds", "serverconfig.txt"):\n'
            "            continue\n"
            "        target_f = inst_path.joinpath(*rel_parts)\n"
            "        target_f.parent.mkdir(parents=True, exist_ok=True)\n"
            '        with zf.open(member, "r") as src_f, open(target_f, "wb") as dst_f:\n'
            "            shutil.copyfileobj(src_f, dst_f)\n"
            "        extracted += 1\n"
            "zip_dst.unlink(missing_ok=True)\n"
            "if extracted == 0:\n"
            '    raise RuntimeError("Terraria server zip did not contain a Linux/ directory")\n'
            'for exe_name in ("TerrariaServer.bin.x86_64", "TerrariaServer"):\n'
            "    exe_p = inst_path / exe_name\n"
            "    if exe_p.is_file():\n"
            "        os.chmod(exe_p, 0o755)\n"
            'print(f"Updated Terraria Dedicated Server ({pkg_name}, {extracted} files; Worlds/ and serverconfig.txt preserved).")\n'
            "TERRARIA_UPD\n"
        )
    elif method == "paper_mc":
        script_body = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            f'INSTALL_DIR="{install_dir}"\n'
            'python3 - "$INSTALL_DIR" <<\'PAPER_UPD\'\n'
            "import json\n"
            "import os\n"
            "import sys\n"
            "import urllib.request\n"
            "from pathlib import Path\n\n"
            "inst_path = Path(sys.argv[1])\n"
            'print("Querying PaperMC Fill API for latest stable release...")\n'
            'with urllib.request.urlopen("https://api.papermc.io/v2/projects/paper", timeout=20) as r1:\n'
            '    proj = json.loads(r1.read().decode("utf-8"))\n'
            'mc_ver = str((proj.get("versions") or [])[-1])\n'
            'with urllib.request.urlopen(f"https://api.papermc.io/v2/projects/paper/versions/{mc_ver}/builds", timeout=20) as r2:\n'
            '    builds_obj = json.loads(r2.read().decode("utf-8"))\n'
            'latest_b = (builds_obj.get("builds") or [])[-1]\n'
            'build_num = latest_b["build"]\n'
            'jar_name = latest_b["downloads"]["application"]["name"]\n'
            'dl_url = f"https://api.papermc.io/v2/projects/paper/versions/{mc_ver}/builds/{build_num}/downloads/{jar_name}"\n'
            'print(f"Downloading PaperMC {mc_ver} build #{build_num} ({jar_name})...")\n'
            'tmp_jar = inst_path / "paper.jar.tmp"\n'
            "urllib.request.urlretrieve(dl_url, str(tmp_jar))\n"
            'os.replace(tmp_jar, inst_path / "paper.jar")\n'
            'print(f"Updated paper.jar to PaperMC {mc_ver} build #{build_num} (world and server.properties preserved).")\n'
            "PAPER_UPD\n"
        )
    elif method == "factorio_headless":
        script_body = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            f'INSTALL_DIR="{install_dir}"\n'
            'TMP_TAR="${INSTALL_DIR}/.factorio_update.tar.xz"\n'
            'echo "Downloading latest Factorio stable Linux headless server..."\n'
            'curl -fsSL "https://factorio.com/get-download/stable/headless/linux64" -o "${TMP_TAR}"\n'
            'echo "Extracting archive (saves/ preserved)..."\n'
            'tar -xf "${TMP_TAR}" --strip-components=1 -C "${INSTALL_DIR}"\n'
            'rm -f "${TMP_TAR}"\n'
            'echo "Factorio headless server updated."\n'
        )
    else:
        script_body = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            f'COMPOSE_FILE="{install_dir}/docker-compose.yml"\n'
            'echo "Pulling latest Docker image for ${COMPOSE_FILE}..."\n'
            'docker compose -f "${COMPOSE_FILE}" pull\n'
            'echo "Docker image pull complete."\n'
        )

    upd_path.write_text(script_body, encoding="utf-8")
    os.chmod(upd_path, 0o755)
    if user and user != "root" and method != "docker":
        try:
            pw = pwd.getpwnam(user)
            os.chown(upd_path, pw.pw_uid, pw.pw_gid)
        except (KeyError, OSError):
            pass
    return str(upd_path)


TERRARIA_DEFAULT_WORLDS: tuple[tuple[str, str, str, str], ...] = (
    ("normal", "Normal", "Normal", ""),
    ("getfixedboi", "Zenith (getfixedboi)", "Zenith", "getfixedboi"),
    ("for_the_worthy", "For the Worthy", "ForTheWorthy", "for the worthy"),
    ("celebrationmk10", "Celebrationmk10", "Celebration", "celebrationmk10"),
    ("drunk_world", "Drunk World (5162020)", "DrunkWorld", "5162020"),
    ("not_the_bees", "Not the Bees", "NotTheBees", "not the bees"),
    ("the_constant", "The Constant", "TheConstant", "the constant"),
    ("no_traps", "No Traps", "NoTraps", "no traps"),
    ("dontdigup", "Don't Dig Up", "DontDigUp", "dontdigup"),
    ("skyblock", "Skyblock (1.4.5)", "Skyblock", "skyblock"),
)

NECESSE_DEFAULT_WORLDS: tuple[tuple[str, str, str, str], ...] = (
    ("normal", "Normal", "Normal", ""),
    ("florida", "Florida", "Florida", "Florida"),
    ("compact", "Compact Biomes (1IVrX)", "Compact", "1IVrX"),
    ("rivers", "Rivers & Coast (N0RVRPLS)", "Rivers", "N0RVRPLS"),
)


def _detect_world_pack_kind(game: dict[str, Any]) -> str:
    inst = str(game.get("install_dir") or "").strip()
    gid = str(game.get("id") or "").strip().lower()
    base = Path(inst) if inst else None
    if base and base.is_dir():
        if (base / "TerrariaServer.bin.x86_64").is_file() or (base / "serverconfig.txt").is_file():
            return "terraria"
        if (base / "StartServer-nogui.sh").is_file():
            return "necesse"
    if gid.startswith("terraria"):
        return "terraria"
    if gid.startswith("necesse"):
        return "necesse"
    return ""


def _world_pack_entries(kind: str) -> tuple[tuple[str, str, str, str], ...]:
    if kind == "terraria":
        return TERRARIA_DEFAULT_WORLDS
    if kind == "necesse":
        return NECESSE_DEFAULT_WORLDS
    return ()


def _load_custom_worlds(base: Path) -> list[dict[str, Any]]:
    cw_file = base / "custom_worlds.json"
    if not cw_file.is_file():
        return []
    try:
        data = json.loads(cw_file.read_text(encoding="utf-8"))
    except Exception:
        return []
    items = data.get("worlds") if isinstance(data, dict) else []
    out: list[dict[str, Any]] = []
    if isinstance(items, list):
        for it in items:
            if not isinstance(it, dict):
                continue
            wid = str(it.get("id") or "").strip().lower()
            if not GAME_ID_RE.match(wid):
                continue
            wname = re.sub(r"[^A-Za-z0-9_-]+", "_", str(it.get("world_name") or wid).strip()).strip("_")[:40] or wid
            wseed = re.sub(r'[\r\n\x00"`$<>|;&]', "", str(it.get("seed") or "")).strip()[:64]
            label = str(it.get("label") or (f"{wname} ({wseed})" if wseed else wname)).strip()[:80]
            try:
                wsize = max(1, min(3, int(it.get("world_size") or 2)))
            except (TypeError, ValueError):
                wsize = 2
            try:
                wdiff = max(0, min(3, int(it.get("world_difficulty") or 0)))
            except (TypeError, ValueError):
                wdiff = 0
            out.append({
                "id": wid,
                "label": label,
                "world_name": wname,
                "seed": wseed,
                "world_size": wsize,
                "world_difficulty": wdiff,
                "custom": True,
            })
    return out


def _save_custom_worlds(base: Path, items: list[dict[str, Any]], user: str = "") -> None:
    cw_file = base / "custom_worlds.json"
    tmp_p = base / "custom_worlds.json.tmp"
    tmp_p.write_text(json.dumps({"worlds": items}, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_p, cw_file)
    if user and user != "root":
        try:
            pw = pwd.getpwnam(user)
            os.chown(cw_file, pw.pw_uid, pw.pw_gid)
        except (KeyError, OSError):
            pass


def _all_world_specs(kind: str, base: Path | None) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = [
        {
            "id": wid,
            "label": label,
            "world_name": wname,
            "seed": wseed,
            "world_size": 2,
            "world_difficulty": 0,
            "custom": False,
        }
        for wid, label, wname, wseed in _world_pack_entries(kind)
    ]
    seen = {s["id"] for s in specs}
    if base and base.is_dir():
        for cw in _load_custom_worlds(base):
            if cw["id"] not in seen:
                specs.append(cw)
                seen.add(cw["id"])
    return specs


def _write_necesse_world_cfg(
    cfg_path: Path,
    *,
    port: int,
    slots: int,
    password: str,
    world_name: str,
    world_seed: str,
    motd: str,
) -> None:
    cfg_lines = [
        "SERVER = {",
        f"    port = {int(port or 14159)},",
        f"    slots = {max(1, min(100, int(slots or 8)))},",
        f"    password = {password},",
        "    pauseWhenEmpty = true,",
        "    giveClientsPower = true,",
        "    logging = true,",
        "    language = en,",
        "    zipSaves = true,",
        f'    MOTD = "{motd}",',
        f'    worldName = "{world_name}",',
        f'    worldSeed = "{world_seed}",',
        "}",
        "",
    ]
    cfg_path.write_text("\n".join(cfg_lines), encoding="utf-8")


def _update_necesse_systemd_world(service: str, world_name: str, cfg_path: Path) -> None:
    unit_p = Path(f"/etc/systemd/system/{service}")
    if not unit_p.is_file():
        return
    u_txt = unit_p.read_text(encoding="utf-8", errors="replace")
    new_u_lines: list[str] = []
    changed = False
    for ln in u_txt.splitlines():
        if ln.startswith("ExecStart=") and "StartServer-nogui.sh" in ln:
            cmd_part = ln.split("=", 1)[1].strip()
            if re.search(r'-world\s+"?[^"\s]+"?', cmd_part):
                cmd_part = re.sub(r'-world\s+"?[^"\s]+"?', f'-world "{world_name}"', cmd_part)
            else:
                cmd_part += f' -world "{world_name}"'
            if "-localdir" not in cmd_part:
                cmd_part += " -localdir"
            if re.search(r"-settings\s+\S+", cmd_part):
                cmd_part = re.sub(r"-settings\s+\S+", f"-settings {cfg_path}", cmd_part)
            else:
                cmd_part += f" -settings {cfg_path}"
            new_ln = f"ExecStart={cmd_part}"
            if new_ln != ln:
                changed = True
            new_u_lines.append(new_ln)
        else:
            new_u_lines.append(ln)
    if changed:
        unit_p.write_text("\n".join(new_u_lines) + "\n", encoding="utf-8")
        subprocess.run(["systemctl", "daemon-reload"], capture_output=True, text=True, timeout=30)


def setup_default_worlds(
    game: dict[str, Any],
    *,
    active_id: str = "",
    server_name: str = "",
    password: str = "",
    max_players: int = 8,
) -> dict[str, Any]:
    """Pre-create Normal + all special seeded world configs (and any custom worlds) for Terraria or Necesse."""
    kind = _detect_world_pack_kind(game)
    inst_dir = str(game.get("install_dir") or "").strip()
    if not kind or not inst_dir:
        return {"active": "", "items": []}
    base = Path(inst_dir)
    base.mkdir(parents=True, exist_ok=True)
    specs = _all_world_specs(kind, base)
    if not specs:
        return {"active": "", "items": []}
    user = str(game.get("user") or "").strip()
    service = str(game.get("service") or "").strip()
    port = int(game.get("port") or (7777 if kind == "terraria" else 14159))
    motd = str(server_name or f"Home {game.get('name') or kind.title()} Server").strip()

    valid_ids = {s["id"] for s in specs}
    active_file = base / ".active_world"
    cur_active = active_id.strip().lower()
    if cur_active not in valid_ids and active_file.is_file():
        saved_a = active_file.read_text(encoding="utf-8", errors="replace").strip().lower()
        if saved_a in valid_ids:
            cur_active = saved_a
    if cur_active not in valid_ids:
        cur_active = "normal"

    if kind == "terraria":
        worlds_dir = base / "Worlds"
        cfg_dir = base / "world_configs"
        worlds_dir.mkdir(parents=True, exist_ok=True)
        cfg_dir.mkdir(parents=True, exist_ok=True)
        cur_cfg = base / "serverconfig.txt"
        existing_kv: dict[str, str] = {}
        if cur_cfg.is_file():
            for ln in cur_cfg.read_text(encoding="utf-8", errors="replace").splitlines():
                s = ln.strip()
                if s and not s.startswith("#") and "=" in s:
                    k, v = s.split("=", 1)
                    existing_kv[k.strip().lower()] = v.strip()
        eff_port = existing_kv.get("port") or str(port)
        eff_max = existing_kv.get("maxplayers") or str(max_players)
        eff_motd = existing_kv.get("motd") or motd
        eff_pw = password if password else existing_kv.get("password", "")

        for sp in specs:
            lines = [
                f"world={worlds_dir}/{sp['world_name']}.wld",
                f"autocreate={sp['world_size']}",
                f"difficulty={sp['world_difficulty']}",
                f"worldname={sp['world_name']}",
                f"worldpath={worlds_dir}",
                f"maxplayers={eff_max}",
                f"port={eff_port}",
                f"motd={eff_motd}",
                "upnp=0",
                "secure=1",
                "npcstream=0",
            ]
            if sp["seed"]:
                lines.append(f"seed={sp['seed']}")
            if eff_pw:
                lines.append(f"password={eff_pw}")
            (cfg_dir / f"{sp['id']}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

        shutil.copyfile(cfg_dir / f"{cur_active}.txt", base / "serverconfig.txt")
        active_file.write_text(cur_active + "\n", encoding="utf-8")
        _chown_tree(base, user)

    elif kind == "necesse":
        cfg_dir = base / "cfg"
        saves_dir = base / "saves"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        saves_dir.mkdir(parents=True, exist_ok=True)
        active_wname = "Normal"
        for sp in specs:
            _write_necesse_world_cfg(
                cfg_dir / f"{sp['id']}.cfg",
                port=port,
                slots=max_players,
                password=password,
                world_name=sp["world_name"],
                world_seed=sp["seed"],
                motd=motd,
            )
            if sp["id"] == cur_active:
                active_wname = sp["world_name"]
        active_file.write_text(cur_active + "\n", encoding="utf-8")
        _chown_tree(cfg_dir, user)
        _chown_tree(saves_dir, user)
        if service:
            _update_necesse_systemd_world(service, active_wname, cfg_dir / f"{cur_active}.cfg")

    return {
        "active": cur_active,
        "items": [{"id": s["id"], "label": s["label"], "seed": s["seed"], "custom": s["custom"]} for s in specs],
    }


def _get_game_worlds(game: dict[str, Any]) -> dict[str, Any]:
    """Return available pre-loaded + custom worlds and active world ID for Terraria or Necesse."""
    kind = _detect_world_pack_kind(game)
    if not kind:
        return {"active": "", "items": []}
    inst_dir = str(game.get("install_dir") or "").strip()
    base = Path(inst_dir) if inst_dir else None
    specs = _all_world_specs(kind, base)
    if not specs:
        return {"active": "", "items": []}
    valid_ids = {s["id"] for s in specs}
    active = "normal"
    if base:
        active_file = base / ".active_world"
        if active_file.is_file():
            saved = active_file.read_text(encoding="utf-8", errors="replace").strip().lower()
            if saved in valid_ids:
                active = saved
    return {
        "active": active,
        "items": [{"id": s["id"], "label": s["label"], "seed": s["seed"], "custom": s["custom"]} for s in specs],
    }


def _select_game_world(game: dict[str, Any], world_id: str) -> tuple[bool, dict[str, Any], str]:
    """Switch active pre-loaded or custom world for Terraria or Necesse, restarting only if currently running."""
    kind = _detect_world_pack_kind(game)
    inst_dir = str(game.get("install_dir") or "").strip()
    base = Path(inst_dir) if inst_dir else None
    specs = _all_world_specs(kind, base)
    if not kind or not specs:
        return False, {}, f"Pre-loaded worlds are not configured for {game.get('name') or game.get('id')}"
    wid = str(world_id or "").strip().lower()
    match = next((s for s in specs if s["id"] == wid), None)
    if match is None:
        return False, {}, f"Unknown world '{wid}'"
    service = str(game.get("service") or "").strip()
    was_running = bool(_get_systemd_status(service).get("running"))
    if was_running:
        subprocess.run(["systemctl", "stop", service], capture_output=True, text=True, timeout=120)
    worlds = setup_default_worlds(game, active_id=wid)
    if was_running:
        subprocess.run(["systemctl", "start", service], capture_output=True, text=True, timeout=120)
    return True, {
        "game_id": game["id"],
        "service": service,
        "world_id": wid,
        "label": match["label"],
        "worlds": worlds,
        "restarted": was_running,
    }, ""


def _create_custom_world(game: dict[str, Any], body: dict[str, Any]) -> tuple[bool, dict[str, Any], str]:
    """Create a new custom seeded world config alongside the built-in default worlds."""
    kind = _detect_world_pack_kind(game)
    inst_dir = str(game.get("install_dir") or "").strip()
    if not kind or not inst_dir:
        return False, {}, f"Custom seeded worlds are not supported for {game.get('name') or game.get('id')}"
    base = Path(inst_dir)
    base.mkdir(parents=True, exist_ok=True)
    raw_name = str(body.get("world_name") or "").strip()
    wname = re.sub(r"[^A-Za-z0-9_-]+", "_", raw_name).strip("_")[:40]
    if not wname:
        return False, {}, "World name is required (letters, numbers, -, _)"
    wseed = re.sub(r'[\r\n\x00"`$<>|;&]', "", str(body.get("world_seed") or "")).strip()[:64]
    try:
        wsize = max(1, min(3, int(body.get("world_size") or 2)))
    except (TypeError, ValueError):
        wsize = 2
    try:
        wdiff = max(0, min(3, int(body.get("world_difficulty") or 0)))
    except (TypeError, ValueError):
        wdiff = 0
    activate = bool(body.get("activate", True))

    base_slug = re.sub(r"[^a-z0-9_-]+", "-", wname.lower()).strip("-_")[:40] or "custom-world"
    existing_ids = {s["id"] for s in _all_world_specs(kind, base)}
    wid = base_slug
    idx = 2
    while wid in existing_ids:
        wid = f"{base_slug}-{idx}"[:48]
        idx += 1

    label = f"{wname} ({wseed})" if wseed else f"{wname} (Random)"
    custom_list = _load_custom_worlds(base)
    custom_list.append({
        "id": wid,
        "label": label,
        "world_name": wname,
        "seed": wseed,
        "world_size": wsize,
        "world_difficulty": wdiff,
        "custom": True,
    })
    _save_custom_worlds(base, custom_list, user=str(game.get("user") or "").strip())

    if activate:
        return _select_game_world(game, wid)
    worlds = setup_default_worlds(game)
    return True, {
        "game_id": game["id"],
        "service": str(game.get("service") or ""),
        "world_id": wid,
        "label": label,
        "worlds": worlds,
        "restarted": False,
    }, ""


def _execute_provision_job(job_id: str, spec: dict[str, Any]) -> None:
    """Provision a new game server safely without touching any existing running service."""
    game = dict(spec["game"])
    gid = game["id"]
    service = game["service"]
    install_dir = game["install_dir"]
    method = str(spec["method"])
    t0 = time.monotonic()

    lock = _game_lock(gid)
    with lock:
        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]["status"] = "running"
                JOBS[job_id]["started_at"] = _utc_now()
        rc = 0
        err_msg = ""
        try:
            existing_games = _load_games()
            user = _resolve_default_game_user(game.get("user") or "", existing_games)
            game["user"] = user
            _append_job_log(job_id, f"Target: {game['name']} ({service}) in {install_dir} as user '{user}'\n")
            _append_job_log(job_id, "Safety check: existing game services will NOT be touched.\n")

            du = shutil.disk_usage("/")
            free_gb = du.free / float(1024 ** 3)
            if free_gb < 2.0:
                raise RuntimeError(f"Insufficient free disk space on / ({free_gb:.1f} GB free; need >= 2.0 GB)")

            unit_path = Path(f"/etc/systemd/system/{service}")
            if unit_path.exists():
                raise RuntimeError(f"Systemd unit {unit_path} already exists — refusing to overwrite")

            inst_path = Path(install_dir)
            inst_path.mkdir(parents=True, exist_ok=True)
            _chown_tree(inst_path, user)

            save_subdir = str(spec.get("save_subdir") or "saves").strip().strip("/")
            save_path = inst_path / save_subdir
            save_path.mkdir(parents=True, exist_ok=True)
            _chown_tree(save_path, user)

            fmt_ctx = {
                "install_dir": install_dir,
                "port": int(game.get("port") or 7777),
                "server_name": str(spec.get("server_name") or f"Home {game['name']} Server"),
                "world_name": str(spec.get("world_name") or "MainWorld"),
                "password": str(spec.get("password") or "HomeServer123"),
                "max_players": int(spec.get("max_players") or 8),
                "ram_gb": int(spec.get("ram_gb") or 4),
            }

            exec_start_tpl = str(spec.get("exec_start") or "").strip()
            exec_start = ""
            exec_stop = ""
            unit_user = user

            if method == "steamcmd_linux":
                steam_bin = _resolve_steamcmd_bin()
                if not shutil.which("steamcmd") and not os.path.isfile(steam_bin):
                    raise RuntimeError("steamcmd is not installed on this host")
                app_id = str(game.get("steam_app_id") or "").strip()
                steam_argv = [
                    steam_bin,
                    "+force_install_dir",
                    install_dir,
                    "+login",
                    "anonymous",
                    "+app_update",
                    app_id,
                    "validate",
                    "+quit",
                ]
                if user != "root":
                    steam_argv = ["sudo", "-u", user, "-H", *steam_argv]
                rc = _run_step(job_id, f"Downloading via steamcmd (App ID {app_id} -> {install_dir})", steam_argv, timeout=1800)
                if rc != 0:
                    raise RuntimeError(f"steamcmd download failed with exit code {rc}")
                _chown_tree(inst_path, user)
                if exec_start_tpl:
                    exec_start = exec_start_tpl.format(**fmt_ctx)
                else:
                    detected = _detect_linux_executable(install_dir)
                    if not detected:
                        raise RuntimeError(f"Installed files into {install_dir}, but no Linux start script/binary was auto-detected")
                    exec_start = detected
                # Ensure referenced script/binary is executable
                first_tok = exec_start.split()[0]
                if os.path.isfile(first_tok):
                    os.chmod(first_tok, 0o755)
                if gid.startswith("necesse") or "StartServer-nogui.sh" in exec_start:
                    w_info = setup_default_worlds(
                        game,
                        active_id="normal",
                        server_name=fmt_ctx["server_name"],
                        password=str(spec.get("password") or ""),
                        max_players=fmt_ctx["max_players"],
                    )
                    exec_start = f'{install_dir}/StartServer-nogui.sh -world "Normal" -port {fmt_ctx["port"]} -slots {fmt_ctx["max_players"]} -localdir -settings {install_dir}/cfg/normal.cfg'
                    _append_job_log(job_id, f">>> Pre-loaded {len(w_info['items'])} Necesse worlds (Normal + special seeds)\n")

            elif method == "paper_mc":
                if not shutil.which("java"):
                    raise RuntimeError("Java is not installed on this VM. Install OpenJDK 21 first: sudo apt update && sudo apt install -y openjdk-21-jre-headless")
                _append_job_log(job_id, "\n>>> Querying PaperMC Fill API for latest stable release...\n")
                with urllib.request.urlopen("https://api.papermc.io/v2/projects/paper", timeout=15) as r1:
                    proj = json.loads(r1.read().decode("utf-8"))
                mc_ver = str((proj.get("versions") or [])[-1])
                with urllib.request.urlopen(f"https://api.papermc.io/v2/projects/paper/versions/{mc_ver}/builds", timeout=15) as r2:
                    builds_obj = json.loads(r2.read().decode("utf-8"))
                builds = builds_obj.get("builds") or []
                latest_b = builds[-1]
                build_num = latest_b["build"]
                jar_name = latest_b["downloads"]["application"]["name"]
                dl_url = f"https://api.papermc.io/v2/projects/paper/versions/{mc_ver}/builds/{build_num}/downloads/{jar_name}"
                _append_job_log(job_id, f"Downloading PaperMC {mc_ver} build #{build_num} ({jar_name})...\n")
                jar_dst = inst_path / "paper.jar"
                urllib.request.urlretrieve(dl_url, str(jar_dst))
                (inst_path / "eula.txt").write_text("eula=true\n", encoding="utf-8")
                (inst_path / "server.properties").write_text(
                    f"server-port={fmt_ctx['port']}\n"
                    f"motd={fmt_ctx['server_name']}\n"
                    f"max-players={fmt_ctx['max_players']}\n"
                    f"level-name={fmt_ctx['world_name']}\n",
                    encoding="utf-8",
                )
                _chown_tree(inst_path, user)
                java_bin = shutil.which("java") or "/usr/bin/java"
                exec_start = f"{java_bin} -Xms{fmt_ctx['ram_gb']}G -Xmx{fmt_ctx['ram_gb']}G -jar {install_dir}/paper.jar --nogui"
                save_path = inst_path / fmt_ctx["world_name"]
                game["update_script"] = write_non_steam_update_script("paper_mc", install_dir, user)

            elif method == "factorio_headless":
                _append_job_log(job_id, "\n>>> Downloading Factorio stable Linux headless server...\n")
                tar_dst = inst_path / "factorio_headless.tar.xz"
                urllib.request.urlretrieve("https://factorio.com/get-download/stable/headless/linux64", str(tar_dst))
                rc = _run_step(job_id, "Extracting Factorio headless archive", ["tar", "-xf", str(tar_dst), "--strip-components=1", "-C", install_dir], timeout=180)
                tar_dst.unlink(missing_ok=True)
                if rc != 0:
                    raise RuntimeError(f"Failed extracting Factorio archive (exit {rc})")
                _chown_tree(inst_path, user)
                save_zip = inst_path / "saves" / f"{fmt_ctx['world_name']}.zip"
                if not save_zip.exists():
                    create_cmd = [f"{install_dir}/bin/x64/factorio", "--create", str(save_zip)]
                    if user != "root":
                        create_cmd = ["sudo", "-u", user, "-H", *create_cmd]
                    rc = _run_step(job_id, f"Creating initial Factorio save {save_zip.name}", create_cmd, timeout=120)
                    if rc != 0:
                        raise RuntimeError(f"Factorio --create failed (exit {rc})")
                exec_start = f"{install_dir}/bin/x64/factorio --start-server {save_zip} --port {fmt_ctx['port']}"
                game["update_script"] = write_non_steam_update_script("factorio_headless", install_dir, user)

            elif method == "terraria_dedicated":
                _append_job_log(job_id, "\n>>> Querying terraria.org for latest Linux Dedicated Server...\n")
                pkg_name = "terraria-server-1458.zip"
                try:
                    req = urllib.request.Request(
                        "https://terraria.org/api/get/dedicated-servers-names",
                        headers={"User-Agent": "HomeHubGameAgent/1.0"},
                    )
                    with urllib.request.urlopen(req, timeout=15) as r1:
                        names = json.loads(r1.read().decode("utf-8"))
                    if isinstance(names, list) and names:
                        pc_pkg = next((str(n).strip() for n in names if str(n).strip().lower().startswith("terraria-server-")), str(names[0]).strip())
                        if pc_pkg:
                            pkg_name = pc_pkg
                except Exception as err:
                    _append_job_log(job_id, f"Fallback to {pkg_name} (API lookup note: {err})\n")
                dl_url = f"https://terraria.org/api/download/pc-dedicated-server/{pkg_name}"
                _append_job_log(job_id, f"Downloading {dl_url}...\n")
                zip_dst = inst_path / "terraria-server.zip"
                req_dl = urllib.request.Request(dl_url, headers={"User-Agent": "HomeHubGameAgent/1.0"})
                with urllib.request.urlopen(req_dl, timeout=180) as r_dl, open(zip_dst, "wb") as f_out:
                    shutil.copyfileobj(r_dl, f_out)
                _append_job_log(job_id, "Extracting Linux dedicated server files...\n")
                extracted = 0
                with zipfile.ZipFile(zip_dst, "r") as zf:
                    for member in zf.infolist():
                        if member.is_dir():
                            continue
                        parts = [p for p in member.filename.replace("\\", "/").split("/") if p and p != ".."]
                        if "Linux" not in parts:
                            continue
                        rel_parts = parts[parts.index("Linux") + 1:]
                        if not rel_parts:
                            continue
                        target_f = inst_path.joinpath(*rel_parts)
                        target_f.parent.mkdir(parents=True, exist_ok=True)
                        with zf.open(member, "r") as src_f, open(target_f, "wb") as dst_f:
                            shutil.copyfileobj(src_f, dst_f)
                        extracted += 1
                zip_dst.unlink(missing_ok=True)
                if extracted == 0:
                    raise RuntimeError("Terraria server zip did not contain a Linux/ directory")
                bin_path = inst_path / "TerrariaServer.bin.x86_64"
                sh_path = inst_path / "TerrariaServer"
                for exe_p in (bin_path, sh_path):
                    if exe_p.is_file():
                        os.chmod(exe_p, 0o755)
                if not bin_path.is_file():
                    raise RuntimeError(f"TerrariaServer.bin.x86_64 not found after extracting into {install_dir}")
                worlds_dir = inst_path / "Worlds"
                worlds_dir.mkdir(parents=True, exist_ok=True)
                cfg_path = inst_path / "serverconfig.txt"
                w_info = setup_default_worlds(
                    game,
                    active_id="normal",
                    server_name=fmt_ctx["server_name"],
                    password=str(spec.get("password") or ""),
                    max_players=fmt_ctx["max_players"],
                )
                _append_job_log(job_id, f">>> Pre-loaded {len(w_info['items'])} Terraria worlds (Normal + special seeds)\n")
                save_path = worlds_dir
                # Keep stdin open cleanly under systemd so TerrariaServer does not exit on EOF
                exec_start = f"/bin/bash -c 'tail -f /dev/null | exec {bin_path} -config {cfg_path}'"
                game["update_script"] = write_non_steam_update_script("terraria_dedicated", install_dir, user)

            elif method == "docker":
                docker_bin = shutil.which("docker")
                if not docker_bin:
                    raise RuntimeError(
                        "Docker is required for Windows/Proton dedicated servers on Linux. "
                        "Install Docker on this game server host first (sudo apt update && sudo apt install -y docker.io docker-compose-v2) "
                        "then re-run 1-Click Install."
                    )
                img = str(spec.get("docker_image") or "").strip()
                proto_l = "tcp" if game.get("protocol") == "TCP" else "udp"
                compose_restart = "unless-stopped" if spec.get("boot_autostart") else '"no"'
                compose_path = inst_path / "docker-compose.yml"
                compose_text = (
                    "services:\n"
                    f"  {gid}:\n"
                    f"    image: {img}\n"
                    f"    container_name: gamesrv-{gid}\n"
                    f"    restart: {compose_restart}\n"
                    "    ports:\n"
                    f"      - \"{fmt_ctx['port']}:{fmt_ctx['port']}/{proto_l}\"\n"
                    "    volumes:\n"
                    f"      - \"{install_dir}/data:/data\"\n"
                    "    environment:\n"
                    f"      - SERVER_NAME={fmt_ctx['server_name']}\n"
                    f"      - WORLD_NAME={fmt_ctx['world_name']}\n"
                    f"      - MAX_PLAYERS={fmt_ctx['max_players']}\n"
                )
                (inst_path / "data").mkdir(parents=True, exist_ok=True)
                compose_path.write_text(compose_text, encoding="utf-8")
                rc = _run_step(job_id, f"Pulling Docker image {img}", [docker_bin, "compose", "-f", str(compose_path), "pull"], timeout=900)
                if rc != 0:
                    raise RuntimeError(f"docker compose pull failed (exit {rc})")
                unit_user = "root"
                exec_start = f"{docker_bin} compose -f {compose_path} up"
                exec_stop = f"{docker_bin} compose -f {compose_path} down"
                save_path = inst_path / "data"
                game["update_script"] = write_non_steam_update_script("docker", install_dir, "root")
            else:
                raise RuntimeError(f"Unsupported provision method: {method}")

            # 2. Write systemd service unit
            _append_job_log(job_id, f"\n>>> Writing systemd unit {unit_path}\n")
            unit_lines = [
                "[Unit]",
                f"Description={game['name']} Dedicated Server",
                "After=network-online.target",
                "Wants=network-online.target",
                "",
                "[Service]",
                "Type=simple",
                f"User={unit_user}",
                f"WorkingDirectory={install_dir}",
                f"ExecStart={exec_start}",
            ]
            if exec_stop:
                unit_lines.append(f"ExecStop={exec_stop}")
            unit_lines.extend([
                "Restart=on-failure",
                "RestartSec=10",
                "TimeoutStartSec=300",
                "",
                "[Install]",
                "WantedBy=multi-user.target",
                "",
            ])
            unit_path.write_text("\n".join(unit_lines), encoding="utf-8")
            rc_dr = _run_step(job_id, "systemctl daemon-reload", ["systemctl", "daemon-reload"], timeout=30)
            if rc_dr != 0:
                raise RuntimeError(f"systemctl daemon-reload failed (exit {rc_dr})")
            if spec.get("boot_autostart"):
                _run_step(job_id, f"systemctl enable {service}", ["systemctl", "enable", service], timeout=30)
            else:
                _run_step(job_id, f"systemctl disable {service} (on-demand launch)", ["systemctl", "disable", service], timeout=30)
                _append_job_log(job_id, ">>> Boot auto-start disabled — launch this game on demand from Home Assistant.\n")

            # 3. Generate backup script + 4h cron job
            if spec.get("setup_backup_cron", True) and game.get("backup_script") and game.get("backup_dir"):
                b_script = Path(game["backup_script"])
                b_dir = game["backup_dir"]
                b_mount = game.get("backup_mount_expected") or DEFAULT_BACKUP_MOUNT
                b_script.parent.mkdir(parents=True, exist_ok=True)
                script_body = (
                    "#!/bin/bash\n"
                    "set -euo pipefail\n"
                    f"BACKUP_DIR=\"{b_dir}\"\n"
                    f"SOURCE_DIR=\"{save_path}\"\n"
                    f"MOUNT_POINT=\"{b_mount}\"\n"
                    "if [ -n \"$MOUNT_POINT\" ] && ! mountpoint -q \"$MOUNT_POINT\"; then\n"
                    "  echo \"ERROR: $MOUNT_POINT is not mounted; refusing to write backups to root disk.\" >&2\n"
                    "  exit 1\n"
                    "fi\n"
                    "mkdir -p \"$BACKUP_DIR\" \"$SOURCE_DIR\"\n"
                    "TIMESTAMP=$(date +\"%Y%m%d_%H%M%S\")\n"
                    f"tar -czf \"$BACKUP_DIR/{gid}_save_$TIMESTAMP.tar.gz\" -C \"$SOURCE_DIR\" .\n"
                    "find \"$BACKUP_DIR\" -type f -name \"*.tar.gz\" -mtime +7 -delete\n"
                )
                b_script.write_text(script_body, encoding="utf-8")
                os.chmod(b_script, 0o755)
                added = _ensure_root_cron_entry(str(b_script))
                _append_job_log(
                    job_id,
                    f">>> Backup script ready at {b_script} (cron {'added' if added else 'already present'})\n",
                )

            # 4. Register in /etc/game-server-agent/games.json
            games_now = _load_games()
            games_now = [x for x in games_now if x["id"] != gid]
            games_now.append(game)
            _save_games(games_now)
            _append_job_log(job_id, f">>> Registered {game['name']} in {GAMES_CONFIG_PATH}\n")

            # 5. Optional auto-start
            if spec.get("auto_start"):
                rc_st = _run_step(job_id, f"systemctl start {service}", ["systemctl", "start", service], timeout=120)
                if rc_st != 0:
                    raise RuntimeError(f"Server installed cleanly, but systemctl start failed (exit {rc_st})")
            else:
                _append_job_log(job_id, ">>> Provision complete — good to close! Click Start on the game card whenever you are ready to launch.\n")
            rc = 0
        except Exception as exc:
            rc = rc or 1
            err_msg = str(exc)
            _append_job_log(job_id, f"\n[ERROR] {exc}\n")

        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]["status"] = "completed" if rc == 0 else "failed"
                JOBS[job_id]["exit_code"] = rc
                JOBS[job_id]["completed_at"] = _utc_now()
                JOBS[job_id]["duration_sec"] = round(time.monotonic() - t0, 1)
                JOBS[job_id]["error"] = err_msg


# --- HTTP API Request Handler ---
class Handler(http.server.BaseHTTPRequestHandler):
    """IP-restricted, X-API-Key authenticated JSON API for Home Assistant Games Hub."""

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _send_json(self, status: int, payload: dict[str, Any] | list[Any]) -> None:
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
        # Constant-time digest comparison prevents timing attacks against AGENT_API_KEY
        hdr = (self.headers.get("X-API-Key") or "").strip()
        if not AGENT_API_KEY or not hdr or not hmac.compare_digest(hdr, AGENT_API_KEY):
            self._send_json(401, {"ok": False, "error": "Invalid X-API-Key"})
            return False
        return True

    def _read_json_body(self) -> tuple[dict[str, Any] | None, str]:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            return {}, ""
        if length > 256 * 1024:
            return None, "Request body too large"
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as err:
            return None, f"Invalid JSON body: {err}"
        if not isinstance(parsed, dict):
            return None, "JSON body must be an object"
        return parsed, ""

    def do_GET(self) -> None:
        if not self._check_ip():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        qs = parse_qs(parsed.query)

        if path == "/health":
            games = _load_games()
            with JOBS_LOCK:
                active = sum(1 for j in JOBS.values() if j["status"] in ("queued", "running"))
            self._send_json(200, {
                "ok": True,
                "status": "ok",
                "hostname": socket.gethostname(),
                "games_count": len(games),
                "active_jobs": active,
            })
            return

        if not self._check_auth():
            return

        if path == "/status":
            games = _load_games()
            mounts = _read_proc_mounts()
            host = _get_host_metrics(games)
            enriched: list[dict[str, Any]] = []
            for g in games:
                sd = _get_systemd_status(g["service"])
                bk = _get_backup_status(g, mounts)
                worlds = _get_game_worlds(g)
                act_job = _active_job_for_game(g["id"])
                enriched.append({
                    **g,
                    "systemd": sd,
                    "backup": bk,
                    "worlds": worlds,
                    "active_job": act_job,
                })
            with JOBS_LOCK:
                jobs_list = [dict(j) for j in reversed(JOBS.values())][:25]
            self._send_json(200, {
                "ok": True,
                "host": host,
                "games": enriched,
                "jobs": jobs_list,
                "timestamp": _utc_now(),
            })
            return

        if path.startswith("/jobs/"):
            jid = path.split("/", 2)[2].strip()
            with JOBS_LOCK:
                job = JOBS.get(jid)
            if not job:
                self._send_json(404, {"ok": False, "error": "Job not found"})
                return
            self._send_json(200, {"ok": True, "job": dict(job)})
            return

        parts = [p for p in path.split("/") if p]
        if len(parts) == 3 and parts[0] == "games" and parts[2] == "logs":
            gid = parts[1].strip().lower()
            games = _load_games()
            game = next((g for g in games if g["id"] == gid), None)
            if not game:
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            try:
                lines = max(10, min(500, int((qs.get("lines") or ["120"])[0])))
            except ValueError:
                lines = 120
            try:
                proc = subprocess.run(
                    ["journalctl", "-u", game["service"], "-n", str(lines), "--no-pager", "-o", "short-iso"],
                    capture_output=True,
                    text=True,
                    timeout=8,
                )
                log_text = proc.stdout or proc.stderr or ""
                self._send_json(200, {
                    "ok": True,
                    "game_id": gid,
                    "service": game["service"],
                    "lines": lines,
                    "logs": log_text[-48000:],
                })
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not self._check_ip() or not self._check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        body, b_err = self._read_json_body()
        if b_err or body is None:
            self._send_json(400, {"ok": False, "error": b_err or "Invalid body"})
            return

        if path == "/games":
            clean, v_err = _validate_game(body)
            if v_err or clean is None:
                self._send_json(400, {"ok": False, "error": v_err})
                return
            games = _load_games()
            updated = False
            for idx, existing in enumerate(games):
                if existing["id"] == clean["id"]:
                    games[idx] = clean
                    updated = True
                    break
            if not updated:
                games.append(clean)
            _save_games(games)
            self._send_json(200, {"ok": True, "game": clean, "updated": updated})
            return

        if path == "/games/provision":
            game_raw = body.get("game") if isinstance(body.get("game"), dict) else body
            clean, v_err = _validate_game(game_raw)
            if v_err or clean is None:
                self._send_json(400, {"ok": False, "error": v_err})
                return
            gid = clean["id"]
            svc_lower = clean["service"].lower()
            if gid in PROTECTED_SERVICES or svc_lower in PROTECTED_SERVICES or svc_lower.removesuffix(".service") in PROTECTED_SERVICES:
                self._send_json(400, {"ok": False, "error": f"Protected service {clean['service']} cannot be overwritten"})
                return
            if not clean["install_dir"]:
                clean["install_dir"] = f"/opt/{gid}"
            if _active_job_for_game(gid) is not None:
                self._send_json(409, {"ok": False, "error": f"A job is already running for {clean['name']}"})
                return
            method = str(body.get("method") or "steamcmd_linux").strip().lower()
            if method not in ("steamcmd_linux", "paper_mc", "factorio_headless", "terraria_dedicated", "docker"):
                self._send_json(400, {"ok": False, "error": f"Unsupported provision method: {method}"})
                return

            job_id = f"gs-prov-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
            record: dict[str, Any] = {
                "job_id": job_id,
                "game_id": gid,
                "game_name": clean["name"],
                "action": "provision",
                "status": "queued",
                "created_at": _utc_now(),
                "started_at": "",
                "completed_at": "",
                "duration_sec": None,
                "exit_code": None,
                "error": "",
                "log_tail": f"[{_utc_now()}] Queued 1-click install ({method}) for {clean['name']}...\n",
            }
            with JOBS_LOCK:
                JOBS[job_id] = record
                while len(JOBS) > MAX_JOBS:
                    JOBS.popitem(last=False)

            spec = {
                "game": clean,
                "method": method,
                "exec_start": str(body.get("exec_start") or ""),
                "save_subdir": str(body.get("save_subdir") or "saves"),
                "docker_image": str(body.get("docker_image") or ""),
                "server_name": str(body.get("server_name") or f"Home {clean['name']} Server"),
                "world_name": str(body.get("world_name") or "MainWorld"),
                "password": str(body.get("password") or ""),
                "max_players": int(body.get("max_players") or 8),
                "ram_gb": int(body.get("ram_gb") or 4),
                "setup_backup_cron": bool(body.get("setup_backup_cron", True)),
                "auto_start": bool(body.get("auto_start", False)),
                "boot_autostart": bool(body.get("boot_autostart", False)),
            }
            threading.Thread(target=_execute_provision_job, args=(job_id, spec), daemon=True).start()
            self._send_json(202, {"ok": True, "job": dict(record)})
            return

        parts = [p for p in path.split("/") if p]
        if len(parts) == 4 and parts[0] == "games" and parts[2] == "world" and parts[3] == "create":
            gid = parts[1].strip().lower()
            games = _load_games()
            game = next((g for g in games if g["id"] == gid), None)
            if not game:
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            with _game_lock(gid):
                ok_cw, res_cw, err_cw = _create_custom_world(game, body)
            if not ok_cw:
                self._send_json(400, {"ok": False, "error": err_cw})
                return
            self._send_json(200, {"ok": True, **res_cw})
            return

        if len(parts) == 3 and parts[0] == "games" and parts[2] == "world":
            gid = parts[1].strip().lower()
            games = _load_games()
            game = next((g for g in games if g["id"] == gid), None)
            if not game:
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            wid = str(body.get("world_id") or "").strip().lower()
            with _game_lock(gid):
                ok_w, res_w, err_w = _select_game_world(game, wid)
            if not ok_w:
                self._send_json(400, {"ok": False, "error": err_w})
                return
            self._send_json(200, {"ok": True, **res_w})
            return

        if len(parts) == 3 and parts[0] == "games" and parts[2] == "autostart":
            gid = parts[1].strip().lower()
            games = _load_games()
            game = next((g for g in games if g["id"] == gid), None)
            if not game:
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            if "enabled" not in body or not isinstance(body.get("enabled"), bool):
                self._send_json(400, {"ok": False, "error": "Field 'enabled' must be a boolean"})
                return
            want_enabled = bool(body["enabled"])
            service = game["service"]
            if service.lower() == "game-server-agent.service":
                self._send_json(400, {"ok": False, "error": "Cannot modify agent service auto-start"})
                return
            with _game_lock(gid):
                subcmd = "enable" if want_enabled else "disable"
                proc = subprocess.run(
                    ["systemctl", subcmd, service],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if proc.returncode != 0:
                    err_out = (proc.stderr or proc.stdout or f"systemctl {subcmd} exited {proc.returncode}").strip()
                    self._send_json(500, {"ok": False, "error": err_out[:240]})
                    return
                install_dir = str(game.get("install_dir") or "").strip()
                compose_path = Path(install_dir) / "docker-compose.yml" if install_dir else None
                if compose_path and compose_path.is_file():
                    try:
                        c_txt = compose_path.read_text(encoding="utf-8")
                        target_restart = "restart: unless-stopped" if want_enabled else 'restart: "no"'
                        new_txt = re.sub(
                            r'(?m)^(\s*)restart:\s*(?:unless-stopped|always|"no"|no)\s*$',
                            rf"\1{target_restart}",
                            c_txt,
                        )
                        if new_txt != c_txt:
                            compose_path.write_text(new_txt, encoding="utf-8")
                    except OSError:
                        pass
                sd = _get_systemd_status(service)
            self._send_json(200, {
                "ok": True,
                "game_id": gid,
                "service": service,
                "enabled": sd["enabled"],
                "unit_file_state": sd["unit_file_state"],
                "systemd": sd,
            })
            return

        if len(parts) == 3 and parts[0] == "games" and parts[2] == "action":
            gid = parts[1].strip().lower()
            action = str(body.get("action") or "").strip().lower()
            if action not in VALID_ACTIONS:
                self._send_json(400, {"ok": False, "error": f"Invalid action '{action}'"})
                return
            games = _load_games()
            game = next((g for g in games if g["id"] == gid), None)
            if not game:
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            if _active_job_for_game(gid) is not None:
                self._send_json(409, {"ok": False, "error": f"An action is already running for {game['name']}"})
                return

            job_id = f"gs-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
            record: dict[str, Any] = {
                "job_id": job_id,
                "game_id": gid,
                "game_name": game["name"],
                "action": action,
                "status": "queued",
                "created_at": _utc_now(),
                "started_at": "",
                "completed_at": "",
                "duration_sec": None,
                "exit_code": None,
                "error": "",
                "log_tail": f"[{_utc_now()}] Queued {action} for {game['name']} ({game['service']})\n",
            }
            with JOBS_LOCK:
                JOBS[job_id] = record
                while len(JOBS) > MAX_JOBS:
                    JOBS.popitem(last=False)

            threading.Thread(
                target=_execute_game_job,
                args=(job_id, dict(game), action),
                daemon=True,
            ).start()
            self._send_json(202, {"ok": True, "job": dict(record)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_DELETE(self) -> None:
        if not self._check_ip() or not self._check_auth():
            return
        parsed = urlparse(self.path)
        parts = [p for p in parsed.path.strip("/").split("/") if p]
        if len(parts) == 2 and parts[0] == "games":
            gid = parts[1].strip().lower()
            games = _load_games()
            next_games = [g for g in games if g["id"] != gid]
            if len(next_games) == len(games):
                self._send_json(404, {"ok": False, "error": f"Unknown game: {gid}"})
                return
            _save_games(next_games)
            self._send_json(200, {"ok": True, "deleted": gid})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})


if __name__ == "__main__":
    http.server.ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), Handler).serve_forever()
PYEOF

chmod 755 /usr/local/bin/game-server-agent.py

# --- Systemd Unit Installation & Health Verification ---
# Runs as root so the agent can control per-game systemd units, update root crontab,
# and chown game directories; HTTP access is gated by ALLOWED_IPS + X-API-Key above.
cat <<'EOF' >/etc/systemd/system/game-server-agent.service
[Unit]
Description=Local Game Server Control Agent for Home Assistant
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/game-server-agent.env
ExecStart=/usr/bin/python3 /usr/local/bin/game-server-agent.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable game-server-agent.service
systemctl restart game-server-agent.service
sleep 1

# Disable boot auto-start on registered game services so powering on the VM brings up the
# control agent only (never stops or restarts currently running game servers).
if [[ "${DISABLE_GAME_AUTOSTART}" == "1" && -f "${GAMES_FILE}" ]]; then
  echo ""
  echo "=== Disabling Boot Auto-Start on Registered Game Services ==="
  python3 - "${GAMES_FILE}" <<'DISABLE_PY'
import json
import re
import subprocess
import sys
from pathlib import Path

games_path = Path(sys.argv[1])
svc_re = re.compile(r"^[A-Za-z0-9@_.-]{1,128}\.service$")
try:
    data = json.loads(games_path.read_text(encoding="utf-8"))
except Exception as err:
    print(f"Skipping auto-start cleanup (could not read {games_path}): {err}")
    sys.exit(0)

games = data.get("games") if isinstance(data, dict) else []
if not isinstance(games, list) or not games:
    print("No registered games found yet.")
    sys.exit(0)

for g in games:
    if not isinstance(g, dict):
        continue
    svc = str(g.get("service") or "").strip()
    if not svc or svc.lower() == "game-server-agent.service" or not svc_re.match(svc):
        continue
    proc = subprocess.run(["systemctl", "disable", svc], capture_output=True, text=True, timeout=30)
    if proc.returncode == 0:
        print(f"  ✓ Boot auto-start disabled for {svc} (running state untouched)")
    else:
        detail = (proc.stderr or proc.stdout or "").strip()
        print(f"  ! Could not disable {svc}: {detail}")
    inst_dir = str(g.get("install_dir") or "").strip()
    compose_p = Path(inst_dir) / "docker-compose.yml" if inst_dir else None
    if compose_p and compose_p.is_file():
        try:
            c_txt = compose_p.read_text(encoding="utf-8")
            new_txt = re.sub(r'(?m)^(\s*)restart:\s*(?:unless-stopped|always)\s*$', r'\1restart: "no"', c_txt)
            if new_txt != c_txt:
                compose_p.write_text(new_txt, encoding="utf-8")
                print(f"  ✓ Updated Docker restart policy to \"no\" in {compose_p}")
        except OSError:
            pass
DISABLE_PY
fi

# Backfill update.sh for existing non-SteamCMD servers (e.g. Terraria, PaperMC, Factorio, Docker)
# so they get 1-click Update & Start without touching running servers.
if [[ -f "${GAMES_FILE}" ]]; then
  echo ""
  echo "=== Checking Non-SteamCMD Auto-Update Scripts ==="
  python3 - "${GAMES_FILE}" <<'BACKFILL_UPD_PY'
import importlib.util
import json
import os
import sys
from pathlib import Path

games_path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("game_server_agent", "/usr/local/bin/game-server-agent.py")
if spec is None or spec.loader is None:
    sys.exit(0)
agent_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent_mod)

try:
    data = json.loads(games_path.read_text(encoding="utf-8"))
except Exception as err:
    print(f"Skipping update-script backfill (could not read {games_path}): {err}")
    sys.exit(0)

games = data.get("games") if isinstance(data, dict) else []
if not isinstance(games, list) or not games:
    sys.exit(0)

changed = False
for g in games:
    if not isinstance(g, dict):
        continue
    if str(g.get("steam_app_id") or "").strip():
        continue
    cur_upd = str(g.get("update_script") or "").strip()
    if cur_upd and os.path.isfile(cur_upd):
        continue
    inst_dir = str(g.get("install_dir") or "").strip()
    if not inst_dir or not os.path.isdir(inst_dir):
        continue
    method = agent_mod.detect_non_steam_method(inst_dir)
    if not method:
        continue
    upd_path = agent_mod.write_non_steam_update_script(method, inst_dir, str(g.get("user") or "").strip())
    if upd_path:
        g["update_script"] = upd_path
        changed = True
        print(f"  ✓ Created {upd_path} ({method}) for {g.get('name') or g.get('id')}")

if changed:
    tmp_path = games_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps({"games": games}, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, games_path)
    print(f"  ✓ Updated {games_path}")
else:
    print("  All non-SteamCMD games already have update scripts configured.")

for g in games:
    if not isinstance(g, dict):
        continue
    w_info = agent_mod.setup_default_worlds(g)
    if w_info.get("items"):
        print(f"  ✓ Pre-loaded {len(w_info['items'])} default worlds (active: {w_info['active']}) for {g.get('name') or g.get('id')}")
BACKFILL_UPD_PY
fi

echo ""
echo "=== Game Server Agent Health Check ==="
curl -s "http://127.0.0.1:${LISTEN_PORT}/health"
echo ""
echo ""
echo "=================================================================="
echo " Game Server Agent installed and running on port ${LISTEN_PORT}"
echo " Allowed HA IP : ${HA_ALLOWED_IP}"
echo " Games Config  : ${GAMES_FILE}"
echo " Agent API Key : ${FINAL_KEY}"
echo "=================================================================="
echo "Next step: Open Home Assistant -> Game Servers -> Config, and paste"
echo "the Agent API Key above (it is stored securely in /config/secrets.yaml)."
echo "Note: Existing game services were NOT touched."
