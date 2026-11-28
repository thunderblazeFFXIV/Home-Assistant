#!/usr/bin/env bash
# =============================================================================
# Home Hub — Interactive First-Time Setup Wizard
# =============================================================================
# Generates local gitignored .deploy.env, config/.env, and config/home_hub_profile.json
# from the tracked *.example templates so you can deploy Home Hub in minutes.
# =============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "=================================================================="
echo " Home Hub — Interactive Setup Wizard"
echo "=================================================================="
read -r -p "Home Assistant LAN IP (e.g. 192.168.1.50): " HA_HOST
read -r -p "Home Assistant Port [8123]: " HA_PORT
HA_PORT="${HA_PORT:-8123}"
read -r -p "IANA Timezone (e.g. America/New_York, UTC) [UTC]: " TZ_VAL
TZ_VAL="${TZ_VAL:-UTC}"
read -r -p "Household Display Label [Home]: " HOME_LBL
HOME_LBL="${HOME_LBL:-Home}"
read -r -p "Main Router LAN IP (optional, press Enter to skip): " ROUTER_IP
read -r -p "HA Config mount path or SSH target for deploy (e.g. /mnt/ha-config or root@${HA_HOST}:/config): " DEPLOY_TARGET

HA_URL="http://${HA_HOST}:${HA_PORT}"
SUBNET_PREFIX="$(awk -F. 'NF==4 {print $1"."$2"."$3"."}' <<<"${HA_HOST}")"
BROADCAST_IP="${SUBNET_PREFIX:+${SUBNET_PREFIX}255}"

if [[ ! -f "${REPO_ROOT}/config/.env" ]]; then
  cp "${REPO_ROOT}/config/.env.example" "${REPO_ROOT}/config/.env"
  python3 - "${REPO_ROOT}/config/.env" "${HA_HOST}" "${HA_URL}" "${SUBNET_PREFIX}" "${BROADCAST_IP}" "${TZ_VAL}" "${HOME_LBL}" "${ROUTER_IP}" <<'PYEOF'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
updates = {
    "HA_HOST": sys.argv[2],
    "HA_URL": sys.argv[3],
    "LAN_SUBNET_PREFIX": sys.argv[4],
    "LAN_BROADCAST_IP": sys.argv[5],
    "TIMEZONE": sys.argv[6],
    "HOME_LABEL": sys.argv[7],
    "HOME_ADDRESS_LABEL": sys.argv[7],
    "WEATHER_LOCATION_LABEL": sys.argv[7],
    "MAIN_ROUTER_HOST": sys.argv[8],
}
lines = []
for raw in p.read_text(encoding="utf-8").splitlines():
    if "=" in raw and not raw.lstrip().startswith("#"):
        k = raw.split("=", 1)[0].strip()
        if k in updates and updates[k]:
            lines.append(f"{k}={updates[k]}")
            continue
    lines.append(raw)
p.write_text("\n".join(lines) + "\n", encoding="utf-8")
PYEOF
  echo "Created ${REPO_ROOT}/config/.env"
else
  echo "Preserved existing ${REPO_ROOT}/config/.env"
fi

if [[ ! -f "${REPO_ROOT}/config/home_hub_profile.json" ]]; then
  cp "${REPO_ROOT}/config/home_hub_profile.example.json" "${REPO_ROOT}/config/home_hub_profile.json"
  echo "Created ${REPO_ROOT}/config/home_hub_profile.json (customize your rooms, vehicles, and stores here)"
else
  echo "Preserved existing ${REPO_ROOT}/config/home_hub_profile.json"
fi

if [[ ! -f "${REPO_ROOT}/.deploy.env" ]]; then
  if [[ "${DEPLOY_TARGET}" == *":"* && "${DEPLOY_TARGET}" != *":\\"* ]]; then
    cat <<EOF >"${REPO_ROOT}/.deploy.env"
HA_URL=${HA_URL}
HA_SSH_TARGET=${DEPLOY_TARGET}
EOF
  else
    cat <<EOF >"${REPO_ROOT}/.deploy.env"
HA_URL=${HA_URL}
HA_CONFIG_PATH=${DEPLOY_TARGET}
EOF
  fi
  echo "Created ${REPO_ROOT}/.deploy.env"
else
  echo "Preserved existing ${REPO_ROOT}/.deploy.env"
fi

echo ""
echo "Next steps:"
echo "  1. Review config/.env and config/home_hub_profile.json."
echo "  2. Copy any optional keys from config/secrets.yaml.example into HA's /config/secrets.yaml."
echo "  3. Deploy to Home Assistant: ./deploy.sh (Linux/macOS) or .\\deploy.ps1 (Windows)."
echo "  4. Optional companion servers: see infra/README.md and docs/03-companion-servers.md."
