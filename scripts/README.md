# Host Agents & Utility Scripts (`scripts/`)

Standalone, parameterized host daemon installers and hardware helper scripts used alongside Home Hub's optional dashboards. *(For full Docker Compose companion server stacks like Mealie, SonarQube, Pi-hole, and Security Scanner, see [infra/README.md](../infra/README.md).)*

---

## Script Inventory

| Script | Target OS / Host | Used By Dashboard | Purpose |
| :--- | :--- | :--- | :--- |
| **[install_game_server_agent.sh](install_game_server_agent.sh)** | Ubuntu / Debian Linux (root) | Game Servers (`/dashboard-games`) | Installs the hardened local Python `systemd` agent (`:9147`, `X-API-Key` + `HA_ALLOWED_IP`) for managing dedicated game servers (SteamCMD, PaperMC, Factorio, Terraria, Docker), live `journalctl` logs, disk/backup checks, and 1-click installs. Also published automatically to `<HA_CONFIG>/www/hub/assets/install_game_server_agent.sh` on deploy. |
| **[install_sonar_runner.sh](install_sonar_runner.sh)** | Linux SonarQube host (root) | Security & Quality (`/dashboard-security`) | Installs a hardened local HTTP runner daemon (`:9090`, `X-API-Key` + `HA_ALLOWED_IP`) that accepts `.zip` archives from Home Hub, runs `sonar-scanner` (CLI or Docker) with unit test `coverage.xml`, and deletes temporary source directories immediately on completion. |
| **[install_tailscale_telemetry.sh](install_tailscale_telemetry.sh)** | Linux Tailscale gateway (root) | Network Console (`/dashboard-network`) | Installs a read-only `DynamicUser=yes` Python daemon (`:9129/status.json`, `HA_ALLOWED_IP` allowlist) exposing cached `tailscale status --json` peer telemetry to Home Assistant. |
| **[migrate_mealie_to_postgres.sh](migrate_mealie_to_postgres.sh)** | Linux Mealie host/LXC (root) | Meals Hub (`/dashboard-meals`) | Installs PostgreSQL with `pg_trgm`, creates the `mealie` role/database, and prints the exact environment variables to migrate an existing SQLite Mealie v3 instance to PostgreSQL. |
| **[flash_bermuda_proxies.ps1](flash_bermuda_proxies.ps1)** | Windows PowerShell | 3D House Map (`/map`) | Compiles the universal M5Stack AtomS3U ESPHome Bermuda BLE proxy firmware once and rapidly USB-flashes room sticks (plus `-Mode irk` for Apple IRK capture), logging MACs to `config/esphome/flashed_inventory.csv`. Loads rooms from `config/home_hub_profile.json` (or `-RoomsFile`) with a generic starter fallback. |

---

## Common Usage Examples

### Dedicated Game Server Agent
```bash
sudo HA_ALLOWED_IP="<HA_IP>" DEFAULT_GAME_USER="gameserver" bash scripts/install_game_server_agent.sh
```
Optional environment overrides: `LISTEN_PORT=9147`, `AGENT_API_KEY="<key>"`, `DEFAULT_BACKUP_MOUNT="/mnt/backups"`, `PROTECTED_SERVICES="mygame.service"`.

### Local SonarQube Scanner Runner
```bash
sudo SONAR_TOKEN="<sonarqube_user_token>" HA_ALLOWED_IP="<HA_IP>" bash scripts/install_sonar_runner.sh
```
Optional overrides: `LISTEN_PORT=9090`, `SONAR_HOST_URL="http://127.0.0.1:9000"`, `SCANNER_IMAGE="sonarsource/sonar-scanner-cli:latest"`.

### Tailscale Read-Only Telemetry Daemon
```bash
sudo HA_ALLOWED_IP="<HA_IP>" bash scripts/install_tailscale_telemetry.sh
```
Optional overrides: `LISTEN_HOST="0.0.0.0"`, `LISTEN_PORT=9129`.

### ESPHome Bermuda BLE Proxies (Windows)
```powershell
# Compile once and flash room proxies:
powershell -ExecutionPolicy Bypass -File ".\scripts\flash_bermuda_proxies.ps1"

# Flash an Apple IRK capture stick:
powershell -ExecutionPolicy Bypass -File ".\scripts\flash_bermuda_proxies.ps1" -Mode irk
```

---

## Security & CI Standards
- All `.sh` scripts in `scripts/` use LF line endings (`.gitattributes`), enforce `set -euo pipefail`, keep credentials out of source code, and are linted automatically by **ShellCheck** in [.github/workflows/ci.yml](../.github/workflows/ci.yml).
