# 02 — Installing & Deploying Home Hub

Home Hub uses a **3-tier configuration architecture** so your personal household settings and secrets never touch tracked source code:

| File (Local Repo) | Live HA Destination | Tracked in Git? | Purpose |
| :--- | :--- | :--- | :--- |
| `config/.env` *(from `.env.example`)* | `/config/.env` | **No** (gitignored) | Flat non-secret hosts, ports, timezone, coordinates, feature flags |
| `config/home_hub_profile.json` *(from `.example.json`)* | `/config/home_hub_profile.json` | **No** (gitignored) | Structured household profile (rooms, people, vehicles, remote rooms, stores, birthdays) |
| `/config/secrets.yaml` *(template: `config/secrets.yaml.example`)* | `/config/secrets.yaml` | **No** (never deployed) | All API keys, passwords, tokens, SNMP community strings |
| `.deploy.env` *(from `.deploy.env.example`)* | *(Workstation only)* | **No** (gitignored) | Local deploy target (`HA_URL`, `HA_CONFIG_PATH` / `HA_SSH_TARGET`) |

---

## 1. Initialize Your Local Config Files

Run the interactive bootstrapper (Linux/macOS/Git Bash):
```bash
bash infra/setup-wizard.sh
```
Or copy the templates manually:
```powershell
Copy-Item .deploy.env.example .deploy.env
Copy-Item config\.env.example config\.env
Copy-Item config\home_hub_profile.example.json config\home_hub_profile.json
```

Fill in at minimum:
- **`.deploy.env`:** `HA_URL=http://<HA_IP>:8123` and `HA_CONFIG_PATH=Z:\` (or `HA_SSH_TARGET=root@<HA_IP>:/config`).
- **`config/.env`:** `HA_HOST`, `HA_URL`, `LAN_SUBNET_PREFIX`, `LAN_BROADCAST_IP`, `TIMEZONE`, `HOME_LABEL`, `HOME_LAT`, `HOME_LON`.

---

## 2. Choose Which Dashboards to Enable (Feature Flags)

In `config/.env`, control which of the 15 dashboards appear in Home Assistant:
```dotenv
# Enable everything (default):
ENABLED_DASHBOARDS=all
DISABLED_DASHBOARDS=

# Or disable modules you don't use:
DISABLED_DASHBOARDS=dashboard-school,dashboard-vehicles,dashboard-games,dashboard-security
```
Available dashboard IDs:
`lovelace`, `map`, `dashboard-calendar`, `dashboard-cameras`, `dashboard-cleaning`, `dashboard-music`, `dashboard-network`, `dashboard-roku`, `dashboard-school`, `dashboard-vehicles`, `dashboard-shopping`, `dashboard-meals`, `dashboard-security`, `dashboard-games`, `dashboard-admin`.

---

## 3. Enable the Integration in Home Assistant

1. Add `home_hub:` to your `/config/configuration.yaml` (see [config/configuration.example.yaml](../config/configuration.example.yaml)).
2. Deploy once so `custom_components/home_hub` is copied to Home Assistant:
   - **Windows:** `powershell -ExecutionPolicy Bypass -File ".\deploy.ps1"`
   - **Linux / macOS:** `./deploy.sh`
3. Restart Home Assistant **once** (the first install needs one restart so HA discovers `custom_components/home_hub`).
4. Run `./deploy.ps1` (or `./deploy.sh`) again — all subsequent backend and frontend changes **hot-reload live via `?reload=1` with zero HA restarts!**

---

## 4. Verify Deployment

`deploy.ps1` automatically:
1. Syncs `versions.json` and copies all 51 backend modules + `testing/` + frontend bundles + `scripts/install_game_server_agent.sh`.
2. Copies your untracked `config/home_hub_profile.json` and merges `config/.env` (never touching `secrets.yaml`).
3. Atomically updates `.storage/lovelace_resources` as UTF-8 without BOM.
4. Calls `GET /api/home_hub/status?reload=1&action=watch_remote&cmd=status`.
5. Probes all 17 backend API actions and verifies `HTTP 200` on all 45 `/local/hub/` resources.

Next: **[03 — Companion Homelab Servers](03-companion-servers.md)**
