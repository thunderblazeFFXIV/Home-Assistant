#!/usr/bin/env bash
# =============================================================================
# Home Hub — Cross-Platform Deployer (Linux / macOS)
# =============================================================================
# Deploys backend/home_hub/, frontend/, testing/, scripts/install_game_server_agent.sh,
# and optional local gitignored config/{home_hub_profile.json,.env} to Home Assistant OS
# via a mounted config directory (HA_CONFIG_PATH) or rsync over SSH (HA_SSH_TARGET),
# then hot-reloads and probes live endpoints.
#
# Setup:
#   cp .deploy.env.example .deploy.env   # fill in HA_URL + HA_CONFIG_PATH or HA_SSH_TARGET
#   ./deploy.sh
# =============================================================================
set -euo pipefail

STAGING_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSIONS_PATH="${STAGING_ROOT}/versions.json"

if [[ ! -f "${VERSIONS_PATH}" ]]; then
  echo "ERROR: Missing versions.json at ${VERSIONS_PATH}" >&2
  exit 1
fi

# Load optional .deploy.env (and fallback HA_URL from config/.env)
load_env_file() {
  local f="$1"
  [[ -f "$f" ]] || return 0
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    local line="${raw#"${raw%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
    line="${line#export }"
    local k="${line%%=*}"
    local v="${line#*=}"
    k="${k// /}"
    v="${v#\"}" ; v="${v%\"}"
    v="${v#\'}" ; v="${v%\'}"
    if [[ -z "${!k:-}" ]]; then
      export "$k=$v"
    fi
  done < "$f"
}

load_env_file "${STAGING_ROOT}/.deploy.env"
load_env_file "${STAGING_ROOT}/config/.env"

HA_URL="${HA_URL:-}"
HA_URL="${HA_URL%/}"
HA_CONFIG_PATH="${HA_CONFIG_PATH:-}"
HA_SSH_TARGET="${HA_SSH_TARGET:-}"

if [[ -z "${HA_URL}" || "${HA_URL}" == *"<HA_HOST>"* ]]; then
  echo "ERROR: Set HA_URL in .deploy.env (see .deploy.env.example)." >&2
  exit 1
fi

echo "=== Home Hub Deploy (POSIX) ==="
echo "Staging : ${STAGING_ROOT}"
echo "HA URL  : ${HA_URL}"

# Keep backend copy of versions.json synced
cp -f "${VERSIONS_PATH}" "${STAGING_ROOT}/backend/home_hub/versions.json"

if [[ -n "${HA_SSH_TARGET}" && "${HA_SSH_TARGET}" != *"<HA_HOST>"* ]]; then
  echo "Target  : SSH (${HA_SSH_TARGET})"
  rsync -av --delete \
    --exclude='__pycache__/' --exclude='*.pyc' --exclude='_backup*' \
    "${STAGING_ROOT}/backend/home_hub/" "${HA_SSH_TARGET}/custom_components/home_hub/"
  rsync -av \
    --exclude='__pycache__/' --exclude='reports/' --exclude='_backup*' \
    "${STAGING_ROOT}/testing/" "${HA_SSH_TARGET}/testing/"
  [[ -f "${STAGING_ROOT}/config/.env.example" ]] && rsync -av "${STAGING_ROOT}/config/.env.example" "${HA_SSH_TARGET}/testing/.env.example"
  for sub in core dashboards assets; do
    [[ -d "${STAGING_ROOT}/frontend/${sub}" ]] && rsync -av --exclude='_backup*' "${STAGING_ROOT}/frontend/${sub}/" "${HA_SSH_TARGET}/www/hub/${sub}/"
  done
  [[ -f "${STAGING_ROOT}/scripts/install_game_server_agent.sh" ]] && rsync -av "${STAGING_ROOT}/scripts/install_game_server_agent.sh" "${HA_SSH_TARGET}/www/hub/assets/install_game_server_agent.sh"
  [[ -f "${STAGING_ROOT}/config/home_hub_profile.json" ]] && rsync -av "${STAGING_ROOT}/config/home_hub_profile.json" "${HA_SSH_TARGET}/home_hub_profile.json"
  [[ -f "${STAGING_ROOT}/config/.env" ]] && rsync -av "${STAGING_ROOT}/config/.env" "${HA_SSH_TARGET}/.env"
elif [[ -n "${HA_CONFIG_PATH}" && -d "${HA_CONFIG_PATH}/www" ]]; then
  echo "Target  : Local Mount (${HA_CONFIG_PATH})"
  mkdir -p "${HA_CONFIG_PATH}/custom_components/home_hub" "${HA_CONFIG_PATH}/www/hub/core" "${HA_CONFIG_PATH}/www/hub/dashboards" "${HA_CONFIG_PATH}/www/hub/assets" "${HA_CONFIG_PATH}/testing"
  rsync -a --exclude='__pycache__/' --exclude='*.pyc' --exclude='_backup*' "${STAGING_ROOT}/backend/home_hub/" "${HA_CONFIG_PATH}/custom_components/home_hub/"
  rsync -a --exclude='__pycache__/' --exclude='reports/' --exclude='_backup*' "${STAGING_ROOT}/testing/" "${HA_CONFIG_PATH}/testing/"
  [[ -f "${STAGING_ROOT}/config/.env.example" ]] && cp -f "${STAGING_ROOT}/config/.env.example" "${HA_CONFIG_PATH}/testing/.env.example"
  for sub in core dashboards assets; do
    [[ -d "${STAGING_ROOT}/frontend/${sub}" ]] && rsync -a --exclude='_backup*' "${STAGING_ROOT}/frontend/${sub}/" "${HA_CONFIG_PATH}/www/hub/${sub}/"
  done
  [[ -f "${STAGING_ROOT}/scripts/install_game_server_agent.sh" ]] && cp -f "${STAGING_ROOT}/scripts/install_game_server_agent.sh" "${HA_CONFIG_PATH}/www/hub/assets/install_game_server_agent.sh"
  [[ -f "${STAGING_ROOT}/config/home_hub_profile.json" ]] && cp -f "${STAGING_ROOT}/config/home_hub_profile.json" "${HA_CONFIG_PATH}/home_hub_profile.json"
  [[ -f "${STAGING_ROOT}/config/.env" ]] && cp -f "${STAGING_ROOT}/config/.env" "${HA_CONFIG_PATH}/.env"

  # Atomically sync .storage/lovelace_resources if python3 is available
  if command -v python3 >/dev/null 2>&1 && [[ -f "${HA_CONFIG_PATH}/.storage/lovelace_resources" ]]; then
    python3 - "${VERSIONS_PATH}" "${HA_CONFIG_PATH}/.storage/lovelace_resources" <<'PYEOF'
import json, os, sys
v_path, r_path = sys.argv[1], sys.argv[2]
versions = json.loads(open(v_path, encoding="utf-8").read())
res_obj = json.loads(open(r_path, encoding="utf-8-sig").read())
desired = [
    {"id": m["id"], "file": os.path.basename(m["file"]), "url": f"{m['url']}?v={m['v']}"}
    for m in (versions.get("extra_modules", []) + versions.get("dashboards", []))
]
items = res_obj.setdefault("data", {}).setdefault("items", [])
for des in desired:
    matched = False
    nxt = []
    for it in items:
        base = str(it.get("url", "")).split("?", 1)[0]
        if base.rsplit("/", 1)[-1] == des["file"]:
            if not matched:
                it["url"] = des["url"]
                it["type"] = "module"
                nxt.append(it)
                matched = True
        else:
            nxt.append(it)
    if not matched:
        nxt.append({"id": des["id"], "url": des["url"], "type": "module"})
    items = nxt
res_obj["data"]["items"] = items
tmp = f"{r_path}.tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(res_obj, fh, indent=2)
    fh.flush()
    os.fsync(fh.fileno())
os.replace(tmp, r_path)
print(f"Updated {r_path} atomically ({len(items)} resource entries)")
PYEOF
  fi
else
  echo "ERROR: Configure either HA_CONFIG_PATH (mounted /config) or HA_SSH_TARGET in .deploy.env." >&2
  exit 1
fi

echo "Triggering backend hot-reload..."
curl -fsS --max-time 25 "${HA_URL}/api/home_hub/status?reload=1&action=watch_remote&cmd=status" >/dev/null
echo "Hot-reload OK"

for action in hub_profile weather_hub theme_hub admin_hub shopping_hub; do
  curl -fsS --max-time 25 "${HA_URL}/api/home_hub/status?action=${action}&cmd=status" >/dev/null
  echo "  PROBE OK: ${action}"
done

echo "Deploy complete!"
