# 03 — Companion Homelab Servers (`infra/`)

Every companion service is **optional**. Install only the servers matching the dashboards you want to use — each script prints the exact `/config/.env` and `/config/secrets.yaml` lines to paste into Home Assistant.

---

## 1. Proxmox VE API Token (Network & Game Servers Hubs)

Run directly on your Proxmox VE host as `root`:
```bash
# Read-only monitoring (PVEAuditor):
sudo bash infra/proxmox/create_ha_token.sh

# Or allow VM power On/Shutdown from Game Servers Hub (PVEVMAdmin):
sudo ALLOW_VM_POWER=1 bash infra/proxmox/create_ha_token.sh
```
Paste the printed `PROXMOX_HOST` into `/config/.env` and `proxmox_token_id` / `proxmox_token_secret` into `/config/secrets.yaml`.

---

## 2. Mealie v3 + PostgreSQL 16 (`pg_trgm`) (Meals & Shopping Hubs)

Run on a Debian/Ubuntu host or Proxmox LXC (2 vCPU, 2 GB RAM):
```bash
sudo TZ="America/New_York" bash infra/mealie/install_mealie.sh
```
- Starts Mealie v3 + PostgreSQL 16 with `pg_trgm` fuzzy search enabled automatically.
- Add `MEALIE_DEFAULT_HOST=http://<MEALIE_IP>:9925` to `/config/.env`.
- In Mealie UI: create an API token and add the native **Mealie** integration in Home Assistant (or set `mealie_api_token` in `/config/secrets.yaml`).
- **Optional Instant Sync Webhook:** In Mealie -> Household -> Notifications, add webhook `http://<HA_IP>:8123/api/webhook/home_hub_mealie_sync`.
- *(Upgrading an existing SQLite Mealie install? See `scripts/migrate_mealie_to_postgres.sh`.)*

---

## 3. Pi-hole v6 (Network Console)

Run on one or two Debian/Ubuntu LXCs/VMs:
```bash
sudo TZ="America/New_York" bash infra/pihole/install_pihole.sh
```
- Paste `PIHOLE_PRIMARY_URL` (and optional `PIHOLE_SECONDARY_URL`) into `/config/.env`.
- Paste `pihole1_password` (and optional `pihole2_password`) into `/config/secrets.yaml`.

---

## 4. Tailscale Subnet Router / Exit Node + Telemetry (Network Console)

Run on a lightweight Debian/Ubuntu LXC (1 vCPU, 512 MB RAM, `/dev/net/tun` enabled):
```bash
sudo HA_ALLOWED_IP="<HA_IP>" ADVERTISE_ROUTES="192.168.1.0/24" bash infra/tailscale/install_tailscale_gateway.sh
```
- Configures IP forwarding, brings up Tailscale, and installs the hardened read-only telemetry daemon (`DynamicUser=yes`) on `:9129/status.json`.
- Paste `TAILSCALE_HOST` and `TAILSCALE_TELEMETRY_URL` into `/config/.env`.

---

## 5. Air-Gapped Security Scanner (Security Hub)

Runs **Gitleaks**, **Semgrep**, and **Vacuum** inside a hardened, read-only container with `X-API-Key` and IP allowlisting:
```bash
sudo HA_ALLOWED_IP="<HA_IP>" bash infra/sec-scanner/install_sec_scanner.sh
```
- Paste `SEC_SCANNER_URL` into `/config/.env` and `sec_scanner_api_key` into `/config/secrets.yaml`.

---

## 6. SonarQube Community Build + Local Scanner Runner (Security Hub)

Run on a VM/host with **>= 4 GB RAM**:
```bash
sudo bash infra/sonarqube/install_sonarqube.sh
```
1. Open `http://<SONAR_IP>:9000` (default `admin` / `admin`), change password, and generate a **User Token**.
2. Install the companion runner so Home Hub can trigger 1-tap scans with unit test `coverage.xml`:
   ```bash
   sudo SONAR_TOKEN="<token>" HA_ALLOWED_IP="<HA_IP>" bash scripts/install_sonar_runner.sh
   ```
3. Paste `SONARQUBE_URL` + `SONARQUBE_RUNNER_URL` into `/config/.env` and `sonarqube_api_key` into `/config/secrets.yaml`.

---

## 7. Dedicated Game Server Control Agent (Game Servers Hub)

Run on your Ubuntu dedicated game server host as `root`:
```bash
sudo HA_ALLOWED_IP="<HA_IP>" DEFAULT_GAME_USER="gameserver" bash scripts/install_game_server_agent.sh
```
- Optional overrides: `DEFAULT_BACKUP_MOUNT="/mnt/backups"`, `PROTECTED_SERVICES="mygame.service"`, `LISTEN_PORT=9147`.
- Paste `GAME_SERVER_HOST`, `GAME_SERVER_AGENT_URL`, and `GAME_SERVER_PROXMOX_VMID` into `/config/.env`, and paste the printed `AGENT_API_KEY` into `/config/secrets.yaml` (`game_server_api_key`) or directly via Game Servers Hub -> **Config**.

Next: **[04 — Customizing Your Home, Themes & Users](04-customizing-your-home.md)**
