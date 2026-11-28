---
name: ha-governor
description: >-
  Manages, modifies, and extends the Home Hub Home Assistant OS integration and dashboard suite,
  including the template-safe, config-driven custom home_hub backend (`env_config`, `secrets_config`,
  `profile_config`), all 15 custom Lovelace Web Component dashboards (Overview, 3D Map, Calendar,
  Cameras, Cleaning, Meals, Music, Network, Remote, School, Security, Shopping, Vehicles, Game
  Servers, User & Access Admin), the 16 global core modules (incl. `HubProfile`, `HubTheme`,
  `HubSidebar`, `HubShell`, `HubPrivacy`, `HubSettingsUI`, `HubAssist`), Proxmox VE / Tailscale /
  ASUS Router / Pi-hole v6 / Netgear SNMP network console, Nest WebRTC cameras, multi-calendar hub,
  Roborock vacuums, Roku/LG webOS/Vizio/Apple Watch remote, Google Cast audio streaming, Tesla Fleet
  controls, My Ride K-12 school bus tracking, AI-powered Shopping Hub, and whole-house automations.
  Delegates all Mealie, recipe, and meal-planning work to `mealie-governor`. Invoke with /ha-governor
  or whenever working on Home Assistant.
---

# Home Assistant Governor (`ha-governor`)

This skill governs all modifications, bug fixes, new features, and deployments for the **Home Hub** Home Assistant OS integration and 15-dashboard Lovelace Web Component suite.

- For generic technical architecture across every dashboard, core module, connector, and backend action, read [references/architecture.md](./references/architecture.md).
- For personal live environment details (LAN IPs, VM/LXC IDs, entity IDs, Samba share path, household inventory), read local gitignored `references/household.local.md` **if it exists** in your workspace (never commit `*.local.md` files).

> **Mandatory Mealie Delegation (`mealie-governor`):** For **all** work touching Mealie, recipes, ingredients, categories/tags/kitchen tools, meal planning, AI Meal Planner, or the Meals & Recipe Book Hub (`/dashboard-meals`, `meals.py`, `connections/mealie.py`, `helpers/meals_*.py`), you MUST also read and follow **`mealie-governor`** ([`../mealie-governor/SKILL.md`](../mealie-governor/SKILL.md)). Mealie is the single source of truth — any pulling, tagging, tool, ingredient, or recipe issue must be resolved in Mealie and its automated ingestion/enrichment pipeline rather than patched locally in HA.

---

## 1. Core Architecture & File Map

All development is staged locally in this repository and deployed via `./deploy.ps1` (Windows) or `./deploy.sh` (Linux/macOS) using target settings from gitignored `.deploy.env` (see `.deploy.env.example`). Resource versions live in one single manifest: `versions.json` (mirrored to `backend/home_hub/versions.json`).

### Backend & Tooling

| Component | Local Staging (`<repo>/`) | Live HA Destination (`<HA_CONFIG>/`) | Purpose / Endpoint |
| :--- | :--- | :--- | :--- |
| **Single Version Manifest** | `versions.json` (+ `backend/home_hub/versions.json`) | `custom_components/home_hub/versions.json` | Single source of truth for all 16 `extra_modules`, 15 `dashboards`, and 14 `assets`/submodules (45 HTTP 200 checks) |
| **Canonical Deployers** | `deploy.ps1` / `deploy.sh` + `.deploy.env.example` | — (run from workstation) | Copies backend (incl. `helpers/`, `connections/`), untracked local `config/home_hub_profile.json` & merged `config/.env`, `testing/`, `frontend/`, and `scripts/install_game_server_agent.sh`; atomically syncs `.storage/lovelace_resources`; reloads backend; probes 17 APIs + 45 HTTP 200 checks |
| **Modular Backend (`home_hub`, 51 `.py` modules)** | `backend/home_hub/{__init__,env_config,secrets_config,profile_config,shared,admin,appliances,cleaning,config_flow,dashboards,games,home_ops,matter,meals,music,network,remote,school,security,shopping,vehicles,weather}.py` + `helpers/` (12 pure modules) + `connections/` (17 transport modules) + `manifest.json` | `custom_components/home_hub/*` | `/api/home_hub/status?action=...` (incl. `hub_profile`), `/api/home_hub/ws`, & `home_hub.*` WS services; reads `/config/.env`, `/config/secrets.yaml`, & `/config/home_hub_profile.json` live on `?reload=1` |
| **3-Tier Config & Secrets (Gitignored Live + Tracked `.example` Templates)** | `config/.env.example`, `config/secrets.yaml.example`, `config/home_hub_profile.example.json`, `config/*.example.yaml` (tracked); local `config/.env`, `config/home_hub_profile.json`, `config/*.yaml` (gitignored) | `<HA>/.env`, `<HA>/secrets.yaml`, `<HA>/home_hub_profile.json` | Flat LAN IPs/ports/timezone/notify/feature flags in `.env`; all secrets strictly in `secrets.yaml` (never touched by deploy); structured household profile (vehicles, remote rooms, schools, stores, people, birthdays, privacy places) in `home_hub_profile.json` |
| **Companion Infrastructure** | `infra/*` & `scripts/*` | Proxmox VE / Companion LXCs & VMs | Parameterized Docker Compose stacks and hardened install scripts for Proxmox/HAOS, Mealie v3 + Postgres, SonarQube + Runner, air-gapped `sec-scanner`, Tailscale, Pi-hole v6, Game Server Agent, and ESPHome Bermuda proxies |
| **Unit Tests & Governance Suite** | `testing/{run_tests.ps1,run_tests.py,unit/**}` | `<HA>/testing/*` | 210+ hermetic unit tests across all 51 backend modules (`>= 80%` coverage gate) + `test_ha_governor_invariants.py` (incl. 1:1 `env_config.py` <-> `.env.example` parity) + `test_no_pii_or_secrets.py` |

### Global Core Modules (`frontend/core/` -> `<HA>/www/hub/core/`, registered via `add_extra_js_url` + `lovelace_resources`)

Loaded globally in exact order on **every** HA route (Dashboards, Settings `/config/*`, History, Developer Tools):

| Module | Live URL & Ver | Global Exports / Web Components |
| :--- | :--- | :--- |
| **1. Modal Core** | `/local/hub/core/ha-modal-core.js?v=8` | `<hub-modal>` (`<dialog>.showModal()` CSS Top Layer, auto-injects `HubUI.MODAL_CSS`) + `window.HubModal` (deep Shadow DOM scroll lock, VisualViewport keyboard pinning, SPA route scroll reset, `Escape`/stack manager) |
| **2. Core Utilities, Profile, Card Base, Calendar & Access** | `/local/hub/core/hub-core.js?v=17` | `window.HubCore` (`installPtrGuard`, `defineOrUpgrade`, `registerCard`, `toast`, `copyText`, `loadScriptOnce`, `navigate`, `bindLayout`, `esc`, `fmtTime`, `fmtDate`, `fmt`), `window.HubProfile` (`get`, `refresh`, `whenReady`, `getEnv`, `getHousehold`, `isDashboardEnabled` backed by `?action=hub_profile`), `window.HubCardBase`, `window.HubCalendar`, & `window.HubAccess` (dynamic Admin Hub policy backed by `.storage/home_hub.user_access_hub.json`) |
| **3. Centralized API Client** | `/local/hub/core/hub-api.js?v=2` | `window.HubApi` (`STATUS_PATH`, `WS_PATH`, `STORE_PORTALS`, `ALLOWED_SYNC_ORIGINS`, `walmartCartUrl`, `url`, `wsUrl`, `get`, `post`, `request`, `service`, `serviceOrPost`) |
| **4. Universal Design System** | `/local/hub/core/hub-ui.js?v=1` | `window.HubUI` (`BASE_CSS`, `MODAL_CSS`, `baseCss`, `inject`) — shared Shadow DOM reset, `--hub-*` tokens, glass surfaces, buttons, pills, tabs, forms, sliders, spinners |
| **5. Universal Cross-Dashboard Widgets** | `/local/hub/core/hub-widgets.js?v=4` | `<hub-guest-wifi>` + `window.HubGuestWifi` and `window.HubShoppingScan` |
| **6. House Registry & Controls** | `/local/hub/core/hub-home-registry.js?v=9` | `window.HubHomeRegistry` (canonical floors/rooms/devices model with dynamic `HubProfile.get().house` overlay) & `window.HubControls` |
| **7. Universal Weather** | `/local/hub/core/hub-weather.js?v=6` | `<hub-weather>` (`mode="modal|panel"`, dynamic area/station badge from `HubProfile`, desktop grid + 12h/24h toggle, mobile swipe strip) & `window.HubWeather` |
| **8. Universal Slippy Map** | `/local/hub/core/hub-map.js?v=2` | `<hub-slippy-map>` & `window.HubMap` (Web Mercator math, keyless Esri `World_Imagery`/`World_Street_Map`/dark, 60fps pan & pinch-zoom) |
| **9. Universal Camera** | `/local/hub/core/hub-camera.js?v=3` | `<hub-camera-view>` & `window.HubCamera` (persistent `<ha-camera-stream>`, snapshot fallback, battery on-demand pause, Nest 429 guard) |
| **10. Shared Appliances** | `/local/hub/core/hub-appliances.js?v=7` | `<hub-faucet-card>`, `<hub-dishwasher-card>`, `<hub-dehumidifier-card>`, `<hub-air-purifier-card>`, `<hub-smoke-detector-card>`, & `window.HubAppliances` |
| **11. Seasonal Theme Config Store** | `/local/hub/core/ha-seasonal-themes.js?v=143` | `window.HubTheme` — 27 per-user seasonal themes, animated brand FX, Auto-Holiday/birthday resolver, per-user `theme_hub` sync, `--ht-*` tokens, reactive `subscribe()` |
| **12. Sidebar Controller** | `/local/hub/core/hub-sidebar.js?v=6` | `window.HubSidebar` — themes `ha-sidebar`, corner brand emblem, full-color SVG panel icons, `HubAccess` restriction hook, Option B collapsible sidebar groups |
| **13. HA Chrome & Dark Shell** | `/local/hub/core/hub-shell.js?v=6` | `window.HubShell` — iOS status bar + dark root tokens, `hui-root` header/view theming, Area badges, universal `.hub-*` + custom dashboard shadowRoot seasonal CSS |
| **14. Privacy & Screenshot Mode** | `/local/hub/core/hub-privacy.js?v=5` | `window.HubPrivacy` — reversible Shadow-DOM-aware privacy redactor hiding IPs, MACs, emails, paths, GPS, addresses, configured `PRIVACY_AREA_PLACES`, UUIDs, and dynamically discovered HA user/person names (`hub_privacy_mode_v1`) |
| **15. Settings UI & Effects Overlay** | `/local/hub/core/hub-settings-ui.js?v=9` | `window.HubSettingsUI` — floating cog, holiday string-light garland, falling particles / Matrix rain, Settings & Theme modal, privacy toggle, module auto-updater |
| **16. Hub Assist (Gemini Chat & Voice)** | `/local/hub/core/hub-assist.js?v=6` | `window.HubAssist` — floating chat/voice pills, Gemini Assist dialog (locks/cameras/security covers excluded), Web Speech & Companion App voice bridge, gated via `HubAccess` |

### Custom Dashboards & Assets (`frontend/{dashboards,assets}/` -> `<HA>/www/hub/{dashboards,assets}/`)

| Dashboard / Asset | Staging (`frontend/`) | Panel Path (`card_type`) |
| :--- | :--- | :--- |
| **1. Overview** | `dashboards/unified-home-overview.js` | `/` · `/home` · `/lovelace` (`custom:unified-home-overview`) |
| **2. 3D House Map** | `dashboards/unified-house-3d-map.js` | `/map` (`custom:unified-house-3d-map`) |
| **3. Calendar Hub** | `dashboards/unified-calendar-hub.js` | `/dashboard-calendar` (`custom:unified-calendar-hub`) |
| **4. Cameras Hub** | `dashboards/unified-cameras-hub.js` | `/dashboard-cameras` (`custom:unified-cameras-hub`) |
| **5. Cleaning Hub** | `dashboards/unified-cleaning-hub.js` + `dashboards/cleaning/*.js` | `/dashboard-cleaning` (`custom:unified-cleaning-hub`) |
| **6. Music Hub** | `dashboards/unified-music-hub.js` | `/dashboard-music` (`custom:unified-music-hub`) |
| **7. Network Console** | `dashboards/unified-network-hub.js` | `/dashboard-network` (`custom:unified-network-hub`) |
| **8. Media Remote** | `dashboards/unified-media-remote.js` | `/dashboard-roku` (`custom:unified-media-remote`) |
| **9. School Hub** | `dashboards/unified-school-hub.js` | `/dashboard-school` (`custom:unified-school-hub`) |
| **10. Shopping Hub** | `dashboards/unified-shopping-hub.js` + `dashboards/shopping/*.js` | `/dashboard-shopping` (`custom:unified-shopping-hub`) |
| **11. Meals & Recipe Book Hub** | `dashboards/unified-meals-hub.js` + `dashboards/meals/*.js` | `/dashboard-meals` (`custom:unified-meals-hub`) |
| **12. Vehicles Hub** | `dashboards/unified-vehicle-hub.js` | `/dashboard-vehicles` (`custom:unified-vehicle-hub`) |
| **13. Security Scanner Hub** | `dashboards/unified-security-hub.js` | `/dashboard-security` (`custom:unified-security-hub`) |
| **14. Game Servers Hub** | `dashboards/unified-games-hub.js` | `/dashboard-games` (`custom:unified-games-hub`) |
| **15. User & Access Admin Hub** | `dashboards/unified-admin-hub.js` | `/dashboard-admin` (`custom:unified-admin-hub`, `require_admin: true`) |
| **Static Assets & Submodules (14)** | `assets/{three.min.js,hub-3d-primitives.js,watch-remote.html}` + `dashboards/{cleaning,shopping,meals}/*.js` | `/local/hub/assets/<file>` |

---

## 2. Mandatory Operating Rules & Constraints

1. **Stage Locally, Deploy via Canonical Script:**
   - Always edit files inside the local repository — never edit live HA config shares directly.
   - Deploy via `./deploy.ps1` (Windows) or `./deploy.sh` (Linux/macOS), configured via gitignored `.deploy.env` (`-CleanOldRoot` prunes legacy root `www/` files).
2. **Hot-Reload Without Restarting Home Assistant:**
   - `HomeHubStatusView` in `home_hub/__init__.py` hot-reloads every loaded `home_hub.*` submodule in strict DAG order (`env_config` -> `secrets_config` -> `profile_config` -> `shared` -> `helpers.*` -> `helpers` -> `connections.*` -> `connections` -> `weather` -> `dashboards` -> `admin` -> `shopping` -> `meals` -> `cleaning` -> `school` -> `vehicles` -> `network` -> `security` -> `games` -> `music` -> `remote` -> `appliances` -> `matter` -> `home_ops` -> `home_hub`) via:
     `http://<HA_HOST>:8123/api/home_hub/status?reload=1&action=watch_remote&cmd=status`
   - Live-reload `automations.yaml` via `?action=reload_automations`.
3. **Single-Manifest Cache-Busting (`versions.json`) & Hot-Upgrading:**
   - Whenever modifying any frontend `.js` file, bump its internal version constant **and** its `v` in `versions.json`.
   - Register/upgrade custom elements via `HubCore.registerCard(...)` / `HubCore.defineOrUpgrade(...)` so open iOS Companion App WKWebView tabs hot-upgrade in place.
   - **No Cross-Card ES Imports:** Never add cross-card `import('/local/...')` statements between dashboard JS files — shared core modules attach to `window.*` and load globally via `extra_modules` in `versions.json`.
   - **Generic Naming Rule:** Always use generic `hub-*` / `Hub*` identifiers across components, globals, events, CSS attributes, storage keys, and headings.
4. **Mandatory Centralized Core Components & Storage Standards:**
   - **Modals (`ha-modal-core.js`):** Always use `<hub-modal>` via `window.HubModal.getPortal(id, opts)` — never build ad-hoc `.modal-backdrop` overlays or custom scroll locks.
   - **Frontend API Client (`hub-api.js`):** Always route `/api/home_hub/status`, `/api/home_hub/ws`, and HA WebSocket service calls through `window.HubApi`.
   - **Template-Safe Zero-PII Rule (`test_no_pii_or_secrets.py`):** Never hardcode personal names, local user paths, private LAN subnets, Tailscale IPs, home coordinates, street addresses, school/district names, vehicle VINs, real MACs, HA user UUIDs, or tokens in tracked files. Keep personal specifics in gitignored `config/.env`, `config/home_hub_profile.json`, `.deploy.env`, `references/household.local.md`, and `/config/secrets.yaml`.
   - **Atomic, Domain-Prefixed Runtime Storage (`shared.py`):** Never write mutable runtime JSON into `/config/` root or use raw `open(..., "w")` + `json.dump()` directly. All `home_hub`-owned runtime stores live in `/config/.storage/home_hub.<name>` via `shared.hub_storage_path` / `shared.async_*_storage_json` (including `home_hub.music_favorites.json`), with automatic legacy fallback to unprefixed `.storage/<name>` (and `/config/music_favorites.json`). Every JSON write uses atomic `.tmp` + `fsync` + `os.replace()` via `shared.save_storage_json_sync()`.
   - **Pure Helpers (`home_hub/helpers/`) & Isolated Connectors (`home_hub/connections/`):** Keep pure parsers/codecs/lookup tables in `helpers/` (zero HA/`aiohttp` imports) and external transport/auth/polling in `connections/`.
   - **Weather, Maps, Cameras, Appliances, Themes, Sidebar, Shell, Privacy, Assist:** Reuse `<hub-weather>`, `<hub-slippy-map>` (keyless Esri ArcGIS tiles only), `<hub-camera-view>` (battery standby + Nest 429 guard), `<hub-appliances>`, `HubTheme`, `HubSidebar`, `HubShell`, `HubPrivacy`, `HubSettingsUI`, and `HubAssist` without duplicating logic.
5. **Lovelace Panel Path & Scroll Safety:**
   - **Never** register a custom Lovelace dashboard with `url_path="calendar"` — always use `url_path="dashboard-calendar"`.
   - **Never** leave duplicate `lovelace` entries in `.storage/lovelace_dashboards`.
   - Support both Phone (`<= 680px`) and Desktop/Wall (`> 1080px`) with zero horizontal overflow; never set global `overflow` overrides on `html`/`body`/`#view` or `overscroll-behavior-y: none` on intermediate Shadow DOM ancestors.
6. **Windows PowerShell UTF-8 & Script Safety:**
   - Always read/write UTF-8 without BOM (`New-Object System.Text.UTF8Encoding($false)`). Stage Samba dot-file writes (`.env`) through non-dot temp files + `Move-Item -Force` so Samba's Hidden attribute never blocks `.NET WriteAllText`.

---

## 3. Standard Deployment Workflow

1. **Edit Local Staging Files** in this repository.
2. **If a frontend `.js` changed**, bump its internal version constant AND its `v` in `versions.json`.
3. **Run Unit Tests & PII Governance Before Deploying:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\testing\run_tests.ps1"
   ```
   Verify 0 failures, `>= 80%` coverage, and 0 violations in `test_no_pii_or_secrets.py` + `test_ha_governor_invariants.py`.
4. **Run Canonical Deploy & Verification Script:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\deploy.ps1"
   ```
   *(or `./deploy.sh` on Linux/macOS)* — syncs backend, local profile, `.env`, `testing/`, `frontend/`, and `scripts/install_game_server_agent.sh`, atomically updates `.storage/lovelace_resources`, hot-reloads via `?reload=1`, probes all 17 backend endpoints, and verifies HTTP 200 on all 45 `/local/hub/` resources.
5. **Verify External Endpoints Before Deploying:** Whenever changing external tile URLs, APIs, or telemetry endpoints, test them live before shipping.
