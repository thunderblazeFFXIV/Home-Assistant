#!/usr/bin/env bash
# =============================================================================
# Install Tailscale Subnet Router / Exit Node + Read-Only Telemetry Daemon
# =============================================================================
# Run on a dedicated Debian/Ubuntu host or Proxmox LXC as root:
#   sudo HA_ALLOWED_IP="<HA_IP>" ADVERTISE_ROUTES="192.168.1.0/24" bash infra/tailscale/install_tailscale_gateway.sh
# =============================================================================
set -euo pipefail

HA_ALLOWED_IP="${HA_ALLOWED_IP:-}"
ADVERTISE_ROUTES="${ADVERTISE_ROUTES:-}"
ENABLE_EXIT_NODE="${ENABLE_EXIT_NODE:-1}"
LISTEN_PORT="${LISTEN_PORT:-9129}"
HOST_IP="${HOST_IP:-$(hostname -I | awk '{print $1}')}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TELEMETRY_SCRIPT="$(cd "${SCRIPT_DIR}/../.." && pwd)/scripts/install_tailscale_telemetry.sh"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: Run as root (sudo bash $0)." >&2
  exit 1
fi

echo "=== 1. Enabling IPv4 / IPv6 forwarding ==="
cat <<'EOF' >/etc/sysctl.d/99-tailscale.conf
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
EOF
sysctl -p /etc/sysctl.d/99-tailscale.conf >/dev/null 2>&1 || true

echo "=== 2. Installing Tailscale ==="
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
systemctl enable --now tailscaled

UP_ARGS=()
[[ -n "${ADVERTISE_ROUTES}" ]] && UP_ARGS+=("--advertise-routes=${ADVERTISE_ROUTES}")
[[ "${ENABLE_EXIT_NODE}" == "1" ]] && UP_ARGS+=("--advertise-exit-node")

echo "=== 3. Bringing Tailscale online ==="
echo "Follow the login link below if this host is not yet authenticated:"
tailscale up "${UP_ARGS[@]}" || true

echo "=== 4. Installing read-only telemetry daemon on :${LISTEN_PORT} ==="
if [[ -f "${TELEMETRY_SCRIPT}" ]]; then
  HA_ALLOWED_IP="${HA_ALLOWED_IP}" LISTEN_PORT="${LISTEN_PORT}" bash "${TELEMETRY_SCRIPT}"
fi

echo ""
echo "=================================================================="
echo " Tailscale Gateway + Telemetry Daemon Ready"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  TAILSCALE_HOST=${HOST_IP}"
echo "  TAILSCALE_TELEMETRY_PORT=${LISTEN_PORT}"
echo "  TAILSCALE_TELEMETRY_URL=http://${HOST_IP}:${LISTEN_PORT}/status.json"
echo "=================================================================="
