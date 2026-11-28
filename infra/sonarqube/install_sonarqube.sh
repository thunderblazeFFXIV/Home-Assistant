#!/usr/bin/env bash
# =============================================================================
# Install SonarQube Community Build + PostgreSQL 16 via Docker Compose
# =============================================================================
# Run on a Linux host/VM with >= 4 GB RAM as root:
#   sudo bash infra/sonarqube/install_sonarqube.sh
#
# After generating a SonarQube User Token, optionally install the local runner:
#   sudo SONAR_TOKEN="<token>" HA_ALLOWED_IP="<HA_IP>" bash scripts/install_sonar_runner.sh
# =============================================================================
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/sonarqube}"
SONARQUBE_PORT="${SONARQUBE_PORT:-9000}"
HOST_IP="${HOST_IP:-$(hostname -I | awk '{print $1}')}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: Run as root (sudo bash $0)." >&2
  exit 1
fi

echo "=== 1. Tuning Linux kernel sysctl limits required by SonarQube ==="
cat <<'EOF' >/etc/sysctl.d/99-sonarqube.conf
vm.max_map_count=524288
fs.file-max=131072
EOF
sysctl --system >/dev/null 2>&1 || true

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker Engine + Compose plugin..."
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://get.docker.com | sh
fi

mkdir -p "${INSTALL_DIR}"
cp -f "${SCRIPT_DIR}/docker-compose.yml" "${INSTALL_DIR}/docker-compose.yml"

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  PG_PASS="$(openssl rand -hex 20)"
  umask 077
  cat <<EOF >"${INSTALL_DIR}/.env"
SONARQUBE_PORT=${SONARQUBE_PORT}
POSTGRES_DB=sonarqube
POSTGRES_USER=sonar
POSTGRES_PASSWORD=${PG_PASS}
EOF
  chmod 600 "${INSTALL_DIR}/.env"
fi

cd "${INSTALL_DIR}"
docker compose pull
docker compose up -d

echo ""
echo "=================================================================="
echo " SonarQube Community Build is starting (~60-90s first boot)!"
echo " URL: http://${HOST_IP}:${SONARQUBE_PORT} (default login: admin / admin)"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  SONARQUBE_URL=http://${HOST_IP}:${SONARQUBE_PORT}"
echo "  SONARQUBE_RUNNER_URL=http://${HOST_IP}:9090"
echo ""
echo "Add to Home Assistant /config/secrets.yaml (after creating a User Token):"
echo "  sonarqube_api_key: \"<your_sonar_user_token>\""
echo "=================================================================="
