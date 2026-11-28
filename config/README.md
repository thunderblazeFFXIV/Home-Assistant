# Home Hub Configuration Templates (`config/`)

This folder holds **sanitized `*.example.*` starter templates** tracked in Git alongside your **local gitignored household configs** deployed to `<HA_CONFIG>/`.

> **Never commit live config or credential files.** [.gitignore](../.gitignore) automatically excludes `config/.env`, `config/home_hub_profile.json`, `secrets.yaml`, live `config/*.yaml` files, and `config/esphome/secrets.yaml`.

---

## 3-Tier Configuration Separation

| Tier | Tracked Template | Local Gitignored File | Live HA Path | What Goes Here |
| :--- | :--- | :--- | :--- | :--- |
| **1. Environment Specs** | [.env.example](.env.example) | `config/.env` | `/config/.env` | Flat non-secret LAN IPs, ports, companion URLs, `TIMEZONE`, coordinates, notification services, `PRIVACY_AREA_PLACES`, and `ENABLED_DASHBOARDS` / `DISABLED_DASHBOARDS` |
| **2. Household Profile** | [home_hub_profile.example.json](home_hub_profile.example.json) | `config/home_hub_profile.json` | `/config/home_hub_profile.json` | Structured household data: display labels, rooms/people, vehicles, media remote rooms, school schedule metadata, grocery stores, and birthday theme dates |
| **3. Secrets** | [secrets.yaml.example](secrets.yaml.example) | *(Managed directly on HA)* | `/config/secrets.yaml` | **All** API keys, tokens, passwords, and SNMP community strings — never synced or overwritten by `deploy.ps1` / `deploy.sh` |

---

## Starter Home Assistant YAML Templates

Copy relevant sections into your live Home Assistant `/config/` directory as needed:

- **[configuration.example.yaml](configuration.example.yaml)** — Minimal `configuration.yaml` enabling `default_config:`, `home_hub:`, lean `recorder:` settings, and optional Roku/Apple Watch helpers.
- **[automations.example.yaml](automations.example.yaml)** — Example label-driven lighting automations (midnight all-off, 15-minute utility room auto-off).
- **[scripts.example.yaml](scripts.example.yaml)** — Label-driven `all_lights_off`, toggle-safe `all_tvs_off`, and `goodnight_house` scripts used by Overview and Media Remote.
- **[scenes.example.yaml](scenes.example.yaml)** — Starter scene example.
- **[esphome/](esphome/)** — Universal M5Stack AtomS3U Bermuda BLE room proxy (`bermuda-atoms3u-proxy.yaml`), Apple IRK capture (`bermuda-atoms3u-irk.yaml`), and `secrets.yaml.example` (flashed via [scripts/flash_bermuda_proxies.ps1](../scripts/flash_bermuda_proxies.ps1)).

---

## Quick Setup & Hot-Reload

1. **Bootstrap automatically** (Linux/macOS/Git Bash):
   ```bash
   bash infra/setup-wizard.sh
   ```
   Or copy manually in PowerShell:
   ```powershell
   Copy-Item config\.env.example config\.env
   Copy-Item config\home_hub_profile.example.json config\home_hub_profile.json
   ```
2. **Deploy & Hot-Reload:**
   - Running `./deploy.ps1` or `./deploy.sh` copies `config/home_hub_profile.json` and merges `config/.env` into `<HA_CONFIG>/` (preserving any extra live keys and never touching `/config/secrets.yaml`), then calls `?reload=1` so changes apply live without restarting Home Assistant.
3. **Automated Parity Check:**
   - `testing/unit/governance/test_ha_governor_invariants.py` enforces **strict 1:1 key parity** between `backend/home_hub/env_config.py`, `config/.env.example`, and local `config/.env`, and rejects any secret keys or hardcoded IPv4 values in `.env.example`.
