#!/usr/bin/env bash
# =============================================================================
# Install Pi-hole v6 via Docker Compose for Home Hub Network Console
# =============================================================================
# Run on a dedicated Debian/Ubuntu host or Proxmox LXC as root:
#   sudo TZ="America/New_York" bash infra/pihole/install_pihole.sh
# =============================================================================
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/pihole}"
PIHOLE_WEB_PORT="${PIHOLE_WEB_PORT:-80}"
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

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  ADMIN_PW="${PIHOLE_PASSWORD:-$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 20)}"
  umask 077
  cat <<EOF >"${INSTALL_DIR}/.env"
TZ=${TZ_VAL}
PIHOLE_WEB_PORT=${PIHOLE_WEB_PORT}
PIHOLE_PASSWORD=${ADMIN_PW}
EOF
  chmod 600 "${INSTALL_DIR}/.env"
else
  ADMIN_PW="$(grep -E '^PIHOLE_PASSWORD=' "${INSTALL_DIR}/.env" | cut -d'=' -f2-)"
fi

cd "${INSTALL_DIR}"
docker compose pull
docker compose up -d

echo ""
echo "=================================================================="
echo " Pi-hole v6 is running at http://${HOST_IP}:${PIHOLE_WEB_PORT}/admin"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  PIHOLE_PRIMARY_URL=http://${HOST_IP}"
echo ""
echo "Add to Home Assistant /config/secrets.yaml:"
echo "  pihole1_password: \"${ADMIN_PW}\""
echo "=================================================================="
