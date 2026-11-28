# Companion Infrastructure Stacks (`infra/`)

Every companion service used by Home Hub is **100% optional** and runs cleanly on Proxmox VE (LXC/VM) or any Linux Docker host. Each installer script is idempotent, generates strong random credentials locally, and prints the exact `/config/.env` and `/config/secrets.yaml` lines to paste into Home Assistant.

| Folder / Script | Service | Used By Dashboard | Quick Command |
| :--- | :--- | :--- | :--- |
| [setup-wizard.sh](./setup-wizard.sh) | Interactive Local Config Bootstrapper | All | `bash infra/setup-wizard.sh` |
| [proxmox/create_ha_token.sh](./proxmox/create_ha_token.sh) | Proxmox VE Scoped API Token | Network & Game Servers | `sudo bash infra/proxmox/create_ha_token.sh` |
| [mealie/install_mealie.sh](./mealie/install_mealie.sh) | Mealie v3 + PostgreSQL 16 (`pg_trgm`) | Meals & Shopping | `sudo TZ="UTC" bash infra/mealie/install_mealie.sh` |
| [sonarqube/install_sonarqube.sh](./sonarqube/install_sonarqube.sh) | SonarQube Community Build + PostgreSQL 16 | Security & Quality | `sudo bash infra/sonarqube/install_sonarqube.sh` |
| [../scripts/install_sonar_runner.sh](../scripts/install_sonar_runner.sh) | Hardened Local SonarQube Scanner Runner | Security & Quality | `sudo SONAR_TOKEN="<tok>" HA_ALLOWED_IP="<HA_IP>" bash scripts/install_sonar_runner.sh` |
| [sec-scanner/install_sec_scanner.sh](./sec-scanner/install_sec_scanner.sh) | Air-Gapped FastAPI Scanner (Gitleaks + Semgrep + Vacuum) | Security & Quality | `sudo HA_ALLOWED_IP="<HA_IP>" bash infra/sec-scanner/install_sec_scanner.sh` |
| [pihole/install_pihole.sh](./pihole/install_pihole.sh) | Pi-hole v6 DNS Ad-Blocker | Network Console | `sudo TZ="UTC" bash infra/pihole/install_pihole.sh` |
| [tailscale/install_tailscale_gateway.sh](./tailscale/install_tailscale_gateway.sh) | Tailscale Subnet Router / Exit Node + Telemetry | Network Console | `sudo HA_ALLOWED_IP="<HA_IP>" ADVERTISE_ROUTES="192.168.1.0/24" bash infra/tailscale/install_tailscale_gateway.sh` |
| [../scripts/install_game_server_agent.sh](../scripts/install_game_server_agent.sh) | Dedicated Game Server Control Agent (systemd + SteamCMD/Docker) | Game Servers | `sudo HA_ALLOWED_IP="<HA_IP>" bash scripts/install_game_server_agent.sh` |
| [../scripts/flash_bermuda_proxies.ps1](../scripts/flash_bermuda_proxies.ps1) | ESPHome Bermuda BLE Room Proxy Flasher (AtomS3U) | 3D Map Presence | `powershell -ExecutionPolicy Bypass -File .\scripts\flash_bermuda_proxies.ps1` |
| [../scripts/migrate_mealie_to_postgres.sh](../scripts/migrate_mealie_to_postgres.sh) | Mealie SQLite -> PostgreSQL Migrator | Meals | `sudo bash scripts/migrate_mealie_to_postgres.sh` |
