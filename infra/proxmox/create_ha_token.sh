#!/usr/bin/env bash
# =============================================================================
# Proxmox VE — Create Scoped API Token for Home Hub Network & Games Hubs
# =============================================================================
# Run on your Proxmox VE host as root:
#   sudo bash infra/proxmox/create_ha_token.sh
#
# Optional overrides:
#   PROXMOX_USER="homehub@pve" TOKEN_NAME="ha-monitor" ALLOW_VM_POWER="1" bash create_ha_token.sh
# =============================================================================
set -euo pipefail

PROXMOX_USER="${PROXMOX_USER:-homehub@pve}"
TOKEN_NAME="${TOKEN_NAME:-ha-monitor}"
ALLOW_VM_POWER="${ALLOW_VM_POWER:-0}"
PVE_HOST_IP="${PVE_HOST_IP:-$(hostname -I | awk '{print $1}')}"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: Run as root on your Proxmox VE host." >&2
  exit 1
fi

if ! command -v pveum >/dev/null 2>&1; then
  echo "ERROR: pveum not found — run this script directly on a Proxmox VE node." >&2
  exit 1
fi

echo "=== 1. Creating Proxmox user ${PROXMOX_USER} (if absent) ==="
if ! pveum user list | awk '{print $1}' | grep -qx "${PROXMOX_USER}"; then
  pveum user add "${PROXMOX_USER}" --comment "Home Hub Monitoring & Automation"
fi

ROLE="PVEAuditor"
if [[ "${ALLOW_VM_POWER}" == "1" ]]; then
  ROLE="PVEVMAdmin"
fi

echo "=== 2. Granting ${ROLE} on / to ${PROXMOX_USER} ==="
pveum aclmod / -user "${PROXMOX_USER}" -role "${ROLE}"

echo "=== 3. Creating API token ${PROXMOX_USER}!${TOKEN_NAME} ==="
TOKEN_OUT="$(pveum user token add "${PROXMOX_USER}" "${TOKEN_NAME}" --privsep 0 --output-format json)"
TOKEN_SECRET="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("value",""))' <<<"${TOKEN_OUT}")"

if [[ -z "${TOKEN_SECRET}" ]]; then
  echo "Token creation output:"
  echo "${TOKEN_OUT}"
  echo "If the token already existed, delete it first with: pveum user token remove ${PROXMOX_USER} ${TOKEN_NAME}" >&2
  exit 1
fi

echo ""
echo "=================================================================="
echo " Proxmox VE API Token Ready (${ROLE})"
echo "=================================================================="
echo "Add to Home Assistant /config/.env:"
echo "  PROXMOX_HOST=${PVE_HOST_IP}"
echo "  PROXMOX_PORT=8006"
echo ""
echo "Add to Home Assistant /config/secrets.yaml:"
echo "  proxmox_token_id: \"${PROXMOX_USER}!${TOKEN_NAME}\""
echo "  proxmox_token_secret: \"${TOKEN_SECRET}\""
echo "=================================================================="
