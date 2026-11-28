#!/usr/bin/env bash
# =============================================================================
# Install Air-Gapped Security Scanner (Gitleaks + Semgrep + Vacuum)
# =============================================================================
# Run on a dedicated Linux host or Proxmox LXC as root:
#   sudo HA_ALLOWED_IP="<HA_IP>" bash infra/sec-scanner/install_sec_scanner.sh
# =============================================================================
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/sec-scanner}"
SEC_SCANNER_PORT="${SEC_SCANNER_PORT:-8090}"
HA_ALLOWED_IP="${HA_ALLOWED_IP:-}"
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
cp -f "${SCRIPT_DIR}/Dockerfile" "${INSTALL_DIR}/Dockerfile"
cp -f "${SCRIPT_DIR}/docker-compose.yml" "${INSTALL_DIR}/docker-compose.yml"
cp -f "${SCRIPT_DIR}/app.py" "${INSTALL_DIR}/app.py"

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  API_KEY="${SEC_SCANNER_API_KEY:-$(openssl rand -hex 24)}"
  umask 077
  cat <<EOF >"${INSTALL_DIR}/.env"
SEC_SCANNER_PORT=${SEC_SCANNER_PORT}
SEC_SCANNER_API_KEY=${API_KEY}
HA_ALLOWED_IP=${HA_ALLOWED_IP}
EOF
  chmod 600 "${INSTALL_DIR}/.env"
else
  API_KEY="$(grep -E '^SEC_SCANNER_API_KEY=' "${INSTALL_DIR}/.env" | cut -d'=' -f2-)"
fi

cd "${INSTALL_DIR}"
docker compose build
docker compose up -d

echo ""
echo "=================================================================="
echo " Security Scanner running on http://${HOST_IP}:${SEC_SCANNER_PORT}"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  SEC_SCANNER_URL=http://${HOST_IP}:${SEC_SCANNER_PORT}"
echo ""
echo "Add to Home Assistant /config/secrets.yaml:"
echo "  sec_scanner_api_key: \"${API_KEY}\""
echo "=================================================================="
