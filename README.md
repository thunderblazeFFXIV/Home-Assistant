# Home Hub — Modular Home Assistant OS Suite

A turnkey, **template-safe** Home Assistant OS integration (`custom_components/home_hub`) paired with **15 custom Lovelace Web Component dashboards**, **16 global UI core modules** (27 seasonal themes, Privacy/Screenshot Mode, Gemini Chat/Voice Assist, dynamic Admin Hub), and **turnkey companion homelab server stacks** (Proxmox VE, Mealie v3 + PostgreSQL, Pi-hole v6, Tailscale, SonarQube, Air-Gapped Security Scanner, Dedicated Game Server Agent).

> **Zero Hardcoded Household Data:** Every IP, port, timezone, location, room, vehicle, remote room, store list, and credential is externalized to `/config/.env`, `/config/home_hub_profile.json`, and `/config/secrets.yaml` — verified automatically in CI by our PII & secret governance test suite.

---

## Highlights

- **15 Custom Dashboards (Phone + Desktop/Wall Responsive):**
  - **Home & Family:** Home Overview (`/`), Three.js 3D House Map (`/map`), Multi-Calendar Hub (`/dashboard-calendar`), AI Shopping Hub (`/dashboard-shopping`), Meals & Recipe Book Hub (`/dashboard-meals`), School Bus Tracker (`/dashboard-school`)
  - **Controllers:** WebRTC Cameras Hub (`/dashboard-cameras`), Roborock Cleaning Hub (`/dashboard-cleaning`), Music Assistant & Cast Hub (`/dashboard-music`), Multi-Room Media Remote + Apple Watch (`/dashboard-roku`), EV / Tesla Vehicles Hub (`/dashboard-vehicles`)
  - **System:** Network & Homelab Console (`/dashboard-network`), Security Scanner & SonarQube (`/dashboard-security`), Dedicated Game Servers (`/dashboard-games`), User & Access Admin Hub (`/dashboard-admin`)
- **Modular Feature Flags:** Enable all 15 dashboards or pick any subset via `ENABLED_DASHBOARDS` / `DISABLED_DASHBOARDS` in `/config/.env`.
- **27 Per-User Seasonal Themes & Privacy Mode:** Built-in `HubTheme` engine + reversible Shadow-DOM `HubPrivacy` redactor for safe screenshots.
- **Zero-Restart Hot-Reload & Atomic Storage:** Hot-reload all 51 Python backend modules via `?reload=1`; all runtime JSON stores live in `/config/.storage/home_hub.<name>` using atomic `.tmp` + `fsync` + `os.replace()`.
- **87%+ Hermetic Unit Test Coverage:** 210+ zero-external-dependency Python unit tests + Cobertura XML coverage gate (`>= 80%`) + automated PII/secret/env-parity governance tests.

---

## Choose Your Path (Quick Start)

### Path A — Minimal Core Setup (~15 Minutes)
Already have Home Assistant OS running? Get Overview, Calendar, Weather, Themes, Privacy Mode, and User Admin running immediately:

1. **Create your local configs** (run the wizard or copy templates):
   ```bash
   bash infra/setup-wizard.sh
   ```
   Or copy manually:
   - `config/.env.example` -> `config/.env` (set `HA_HOST`, `HA_URL`, `TIMEZONE`, `HOME_LAT`/`HOME_LON`)
   - `config/home_hub_profile.example.json` -> `config/home_hub_profile.json`
   - `.deploy.env.example` -> `.deploy.env`
2. **Add `home_hub:`** to your Home Assistant `/config/configuration.yaml` (see [config/configuration.example.yaml](config/configuration.example.yaml)) and restart HA once.
3. **Deploy & verify:**
   - **Windows PowerShell:**
     ```powershell
     powershell -ExecutionPolicy Bypass -File ".\deploy.ps1"
     ```
   - **Linux / macOS:**
     ```bash
     chmod +x ./deploy.sh && ./deploy.sh
     ```
4. Reload your browser — all enabled dashboards and global modules register automatically.

### Path B — Full Homelab Stack (Proxmox VE + Companion Servers)
Want the full Proxmox VE hypervisor, Home Assistant OS VM, Mealie v3 + PostgreSQL, Dual Pi-hole v6, Tailscale Gateway, Air-Gapped Security Scanner, SonarQube, and Dedicated Game Server stack? Follow the numbered guides below.

---

## Using with Antigravity (AI Agent Workflow & Samba Setup)

This repository is pre-wired for **Google Antigravity** (and compatible AI coding agents) so you can customize dashboards, add integrations, troubleshoot entities, and deploy changes conversationally.

### 1. Built-In Agent Rules & Skills
When you open your local clone of this repo in Antigravity, it automatically loads:
- **[GEMINI.md](GEMINI.md)** — Always-on architecture, layering, storage, and deployment rules.
- **`ha-governor`** (`.agents/skills/ha-governor/`) — Complete guide to all 15 dashboards, 16 core modules, backend actions, versioning (`versions.json`), and safe hot-reload workflows.
- **`mealie-governor`** (`.agents/skills/mealie-governor/`) — Mealie v3 single-source-of-truth rules for recipes, ingredients, tools, and meal planning.

> **Keep Personal Details Local (`household.local.md`):** Optionally create `.agents/skills/ha-governor/references/household.local.md` with your own LAN IPs, entity IDs, room layout, and hardware notes. All `*.local.md` files are automatically excluded by [.gitignore](.gitignore), so your agent gets full context for your house without ever committing private info to Git.

### 2. Connect Home Assistant OS to Antigravity via Samba Network Drive
Instead of editing live files directly on Home Assistant, map HA's `/config` folder as a network drive so Antigravity edits your local repo, runs tests, and deploys cleanly via `deploy.ps1` / `deploy.sh`:

1. **Enable Samba Share in Home Assistant OS:**
   - Open Home Assistant → **Settings → Add-ons → Add-on Store → Samba share** → **Install**.
   - Under the **Configuration** tab, set a `username` and `password` (and verify `allow_hosts` includes your LAN subnet, e.g., `192.168.0.0/16` or `10.0.0.0/8`).
   - Start the add-on and toggle **Start on boot** + **Watchdog** ON.
2. **Map the Network Drive on Your Workstation:**
   - **Windows (PowerShell — quickest):**
     ```powershell
     net use Z: \\<HA_IP>\config /user:<samba_username> /persistent:yes
     ```
     *(Or in File Explorer: **This PC → Map network drive**, choose drive **`Z:`**, folder **`\\<HA_IP>\config`**, check **Reconnect at sign-in** and **Connect using different credentials**.)*
   - **macOS:** In Finder press `Cmd + K`, connect to `smb://<HA_IP>/config` (mounts at `/Volumes/config`).
   - **Linux:** Mount via `mount.cifs //<HA_IP>/config /mnt/ha-config` (or use SSH with `HA_SSH_TARGET=root@<HA_IP>:/config` in `.deploy.env`).
3. **Wire `.deploy.env` to Your Mapped Drive:**
   Copy `.deploy.env.example` → `.deploy.env` (gitignored) and set:
   ```dotenv
   HA_URL=http://<HA_IP>:8123
   HA_CONFIG_PATH=Z:\
   HA_CONFIG_FALLBACK=\\<HA_IP>\config
   ```
4. **Open Your Local Repo in Antigravity (Not `Z:\`):**
   - Open your cloned repository folder in Antigravity — never edit `Z:\` directly.
   - Ask Antigravity things like:
     - *"Set up my `config/.env` and `config/home_hub_profile.json` for my rooms and devices."*
     - *"Disable the School and Vehicles dashboards and deploy to Home Assistant."*
     - *"Add a new card for my living room air purifier, bump `versions.json`, run unit tests, and deploy."*
     - *"Check my repo for any leaked PII or secrets before I push to GitHub."*

---

## Documentation Guides (`docs/`)

1. **[01 — Proxmox VE & Home Assistant OS Setup](docs/01-proxmox-and-haos.md)** — Hardware sizing, official Proxmox VE / Ventoy / HAOS download links, VM creation, Samba & SSH setup.
2. **[02 — Installing & Deploying Home Hub](docs/02-install-home-hub.md)** — Configuring `.env`, `home_hub_profile.json`, `secrets.yaml`, `.deploy.env`, feature flags, and live hot-reload.
3. **[03 — Companion Homelab Servers (`infra/`)](docs/03-companion-servers.md)** — Turnkey Docker Compose & Bash installers for Mealie, Pi-hole v6, Tailscale, Proxmox API token, Security Scanner, SonarQube, and Game Server Agent.
4. **[04 — Customizing Your Home, Themes & Users](docs/04-customizing-your-home.md)** — Rooms, vehicles, 3D House Map, 27 seasonal themes, Privacy Mode, and Admin Hub / Kid Mode policies.
5. **[05 — Optional Smart Home Integrations](docs/05-optional-integrations.md)** — Nest WebRTC, Roborock, Tesla Fleet, Roku/Vizio/LG webOS, Moen Smart Water, My Ride K-12, Gemini AI Assist, ASUS Router, Netgear SNMP, and ESPHome Bermuda BLE proxies.

---

## Repository Layout

```text
.
├── backend/home_hub/       # Custom HA integration (51 modules: env/secrets/profile + helpers/ + connections/ + domains)
├── frontend/               # 16 global core modules + 15 Lovelace dashboards + assets/
├── config/                 # Sanitized *.example.* templates (.env, secrets.yaml, home_hub_profile.json, HA YAMLs)
├── infra/                  # Turnkey companion server Docker Compose stacks & install scripts
├── scripts/                # Host agent & ESPHome helper scripts (game server, sonar runner, tailscale, bermuda)
├── docs/                   # Step-by-step setup & customization guides
├── testing/                # 210+ hermetic unit tests, coverage gate (>= 80%), & PII/secret governance tests
├── deploy.ps1 / deploy.sh  # Cross-platform deployers with live API & HTTP 200 verification
└── versions.json           # Single source of truth for frontend cache-busting versions
```

---

## Running the Unit Test & Governance Suite

Zero external Python dependencies required (uses standard library `unittest` + `trace`):

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File ".\testing\run_tests.ps1"
```

```bash
# Linux / macOS
python3 testing/run_tests.py
```

---

## Security & License

- **Never commit** `.env`, `.deploy.env`, `secrets.yaml`, `home_hub_profile.json`, `*.local.*`, or `*.pem` files — all are pre-configured in [.gitignore](.gitignore).
- See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
- Released under the [MIT License](LICENSE).
