#!/usr/bin/env bash
# =============================================================================
# Install Mealie v3 + PostgreSQL 16 (with pg_trgm) via Docker Compose
# =============================================================================
# Run on a Debian/Ubuntu host or Proxmox LXC as root:
#   sudo TZ="America/New_York" bash infra/mealie/install_mealie.sh
# =============================================================================
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/mealie}"
MEALIE_PORT="${MEALIE_PORT:-9925}"
TZ_VAL="${TZ:-UTC}"
HOST_IP="${HOST_IP:-$(hostname -I | awk '{print $1}')}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: Run as root (sudo bash $0)." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker Engine + Compose plugin..."
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://get.docker.com | sh
fi

mkdir -p "${INSTALL_DIR}"
cp -f "${SCRIPT_DIR}/docker-compose.yml" "${INSTALL_DIR}/docker-compose.yml"
cp -f "${SCRIPT_DIR}/init-pg-trgm.sql" "${INSTALL_DIR}/init-pg-trgm.sql"

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  PG_PASS="$(openssl rand -hex 20)"
  umask 077
  cat <<EOF >"${INSTALL_DIR}/.env"
TZ=${TZ_VAL}
MEALIE_PORT=${MEALIE_PORT}
BASE_URL=http://${HOST_IP}:${MEALIE_PORT}
POSTGRES_DB=mealie
POSTGRES_USER=mealie
POSTGRES_PASSWORD=${PG_PASS}
ALLOW_SIGNUP=false
EOF
  chmod 600 "${INSTALL_DIR}/.env"
fi

cd "${INSTALL_DIR}"
docker compose pull
docker compose up -d

echo ""
echo "=================================================================="
echo " Mealie v3 + PostgreSQL 16 (pg_trgm) is starting!"
echo " URL: http://${HOST_IP}:${MEALIE_PORT}"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  MEALIE_DEFAULT_HOST=http://${HOST_IP}:${MEALIE_PORT}"
echo ""
echo "Next steps:"
echo "  1. Open http://${HOST_IP}:${MEALIE_PORT} and create your admin account."
echo "  2. Generate an API Token (User Profile -> Manage API Tokens) and add"
echo "     the native Mealie integration in Home Assistant (or mealie_api_token in secrets.yaml)."
echo "  3. Optional instant sync: Mealie Household -> Notifications -> Add Webhook:"
echo "     http://<HA_HOST>:8123/api/webhook/home_hub_mealie_sync"
echo "=================================================================="
