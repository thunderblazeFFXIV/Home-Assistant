#!/usr/bin/env bash
# Hardened read-only Tailscale telemetry daemon for Home Assistant Network Hub
#
# Prerequisites:
#   - Root privileges on the Tailscale host/LXC (systemd, python3, tailscaled)
#
# Environment variables:
#   HA_ALLOWED_IP (optional) Comma-separated client IPs allowed alongside localhost
#   LISTEN_HOST   (optional) Bind address (default: 0.0.0.0)
#   LISTEN_PORT   (optional) Bind port (default: 9129)
#
# Usage: sudo HA_ALLOWED_IP="<HA_IP>" [LISTEN_HOST="0.0.0.0"] [LISTEN_PORT="9129"] bash install_tailscale_telemetry.sh
set -euo pipefail

# --- Configuration ---
LISTEN_HOST="${LISTEN_HOST:-0.0.0.0}"
LISTEN_PORT="${LISTEN_PORT:-9129}"
HA_ALLOWED_IP="${HA_ALLOWED_IP:-}"

# --- Embedded Telemetry Daemon (/usr/local/bin/tailscale-telemetry.py) ---
cat <<'EOF' >/usr/local/bin/tailscale-telemetry.py
#!/usr/bin/env python3
"""Hardened read-only local LAN telemetry endpoint for Home Assistant Network Hub."""
import http.server
import os
import subprocess
import time

LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "9129"))
ALLOWED = {"127.0.0.1", "::1"}
for _ip in os.environ.get("HA_ALLOWED_IP", "").split(","):
    if _ip.strip():
        ALLOWED.add(_ip.strip())
# Short-lived in-memory cache throttles `tailscale status --json` subprocess calls under polling
CACHE = {"ts": 0.0, "body": b"{}"}


class Handler(http.server.BaseHTTPRequestHandler):
    """Serves cached `tailscale status --json` snapshots on / and /status.json."""

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        # Enforce IP allowlist whenever at least one remote HA IP was configured
        if len(ALLOWED) > 2 and self.client_address[0] not in ALLOWED:
            self.send_response(403)
            self.end_headers()
            return
        if self.path.split("?", 1)[0] not in ("/", "/status.json"):
            self.send_response(404)
            self.end_headers()
            return
        now = time.monotonic()
        if now - CACHE["ts"] >= 3.0 or CACHE["body"] == b"{}":
            CACHE["body"] = subprocess.check_output(["tailscale", "status", "--json"], timeout=5)
            CACHE["ts"] = now
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(CACHE["body"])))
        self.end_headers()
        self.wfile.write(CACHE["body"])


if __name__ == "__main__":
    http.server.ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), Handler).serve_forever()
EOF

chmod 755 /usr/local/bin/tailscale-telemetry.py

# --- Environment & Hardened Systemd Unit ---
cat <<EOF >/etc/default/tailscale-telemetry
LISTEN_HOST=${LISTEN_HOST}
LISTEN_PORT=${LISTEN_PORT}
HA_ALLOWED_IP=${HA_ALLOWED_IP}
EOF

cat <<'EOF' >/etc/systemd/system/tailscale-telemetry.service
[Unit]
Description=Tailscale Local Telemetry
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
EnvironmentFile=-/etc/default/tailscale-telemetry
# Run as an ephemeral unprivileged user with read-only filesystem and no home access
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ExecStart=/usr/bin/python3 /usr/local/bin/tailscale-telemetry.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# --- Service Activation & Smoke Check ---
systemctl daemon-reload
systemctl enable --now tailscale-telemetry.service
curl -s "http://127.0.0.1:${LISTEN_PORT}/status.json" | head -c 160
echo ""
