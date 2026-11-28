# Home Hub — Home Assistant OS Technical Architecture Reference

> **Local Environment Specifics:** This document describes the generic, template-safe **Home Hub** architecture. For local live LAN IPs, VM/LXC IDs, entity IDs, and household inventory, see your gitignored [household.local.md](./household.local.md) (if present locally).

---

## 1. Integration Architecture & Layering (`custom_components/home_hub`, `DOMAIN = "home_hub"`)

Home Hub is a modular, template-safe custom Home Assistant integration composed of **51 Python modules** organized into strict, acyclic layers:

1. **Configuration & Secrets (`env_config.py`, `secrets_config.py`, `profile_config.py`):**
   - `env_config.py`: Pure-stdlib `/config/.env` loader (`reload_env()`, typed `env_str`/`env_int`/`env_float`/`env_list`/`env_int_list`, generic/empty defaults) supplying all non-secret LAN IPs, ports, companion URLs, `TIMEZONE`, `WEATHER_STATION`, `NOTIFY_SERVICES`, `GUEST_WIFI_SSID`, `ENABLED_DASHBOARDS`/`DISABLED_DASHBOARDS`, `PRIVACY_AREA_PLACES`, and coordinates. Key parity with `config/.env.example` (54 keys) is enforced automatically by unit tests.
   - `secrets_config.py`: Centralized `/config/secrets.yaml` loader & updater (YAML with line-by-line regex fallback; template in `config/secrets.yaml.example`) owning all credentials, tokens, API keys, passwords, and SNMP community strings so zero secrets ever live in `.env`, `.storage/*.json`, `home_hub_profile.json`, or source code.
   - `profile_config.py`: Pure-stdlib structured household profile loader reading `/config/home_hub_profile.json` (template in `config/home_hub_profile.example.json`). Supplies household labels, calendars, birthdays, privacy places, vehicles, remote rooms, school catalog, shopping stores, house people/topology, and dashboard feature flags; serves sanitized public payload via `action=hub_profile` (stripping `vin` & `device_id`) to `window.HubProfile`.

2. **Core Runtime & Atomic Storage (`shared.py`):**
   - Exposes `DOMAIN`, `_LOGGER`, `get_local_tz()`/`now_local()` (with `NY_TZ`/`now_ny()` aliases), `_pooled_session`, shared math/TTS/notify helpers, and atomic domain-prefixed storage helpers:
     - `hub_storage_filename(filename)` / `hub_storage_path(hass, filename)` -> `/config/.storage/home_hub.<name>`
     - `load_storage_json_sync()` / `async_load_storage_json()` -> reads `.storage/home_hub.<name>` with automatic fallback to legacy unprefixed `.storage/<name>` and explicit `legacy_paths` (e.g., `/config/music_favorites.json`)
     - `save_storage_json_sync()` / `async_save_storage_json()` -> writes atomically via `<path>.<pid>.<tid>.tmp` + `flush()` + `os.fsync()` + `os.replace()` (UTF-8 without BOM)

3. **Pure Helpers (`backend/home_hub/helpers/`, 12 modules — zero HA/`aiohttp` imports):**
   - `admin_helpers.py`: Per-user dashboard access catalog, Full/Kid/Guest presets, visibility allowlists & `frontend.user_data_<uid>` patchers.
   - `cleaning_helpers.py`: Roborock map geometry/calibration/contour polygons, cron & schedule helpers.
   - `games_catalog.py` & `games_helpers.py`: Hostable dedicated game catalog, payload validators, systemd/backup/mount normalizers, KPIs.
   - `home_helpers.py`: WMO/NWS weather, My Ride K-12 WKT/SignalR, Moen, Roku/TV, theme normalization, school calendar classifier.
   - `meals_helpers.py`, `meals_planner_helpers.py`, `walmart_staples.py`: Recipe Book kitchen tool/protein/course/diet classifiers, search, XML sitemap parser, Walmart 3-tier alignment, AI Day/Week planner constraints.
   - `network_helpers.py`: OUI vendor tables, Apple hardware model decoder, Wi-Fi QR/APG helpers, ASN.1/BER SNMPv2c codecs, ASUS/Pi-hole/Proxmox parsers.
   - `security_helpers.py`: Gitleaks/Semgrep/Vacuum/SonarQube normalizers, finding diffs, Markdown/SARIF/JSON exporters, safe in-memory `.zip` packager.
   - `shopping_helpers.py`: UPC/barcode/nutrition/allergen sanitizers, Open Food Facts & offer parsers, Mealie/Gemini parsers, Kid Quick Picks.

4. **External Connectors (`backend/home_hub/connections/`, 17 modules — transport, auth & polling only):**
   - `asus.py`: ASUS router `appGet.cgi` client (preserving the 2-POST quirk where `get_clientlist_from_json_database()` runs in its own POST), AiMesh/asuswrt telemetry, SSH radio diagnostics, zero-drop Broadcom Guest Wi-Fi (`wl -i <ifn> bss up/down`) & offline QR SVG.
   - `barcodes.py`: Multi-source UPC lookup (Open Food Facts v2, UPCitemdb, Open Products/Beauty Facts) + thumbnail cache.
   - `game_server.py`: Hardened LAN game-server-agent HTTP client (`X-API-Key`).
   - `gemini.py`: Reusable Gemini multimodal REST client with multi-model fallback & JSON fence extraction.
   - `mealie.py`: Mealie v3 REST client (config discovery, paginated recipes/organizers, write lock, PATCH retries, mealplans, image proxy).
   - `moen.py`: `MoenSmartWaterClient` AWS Cognito OAuth2 + Invoker API.
   - `myride.py`: Tyler My Ride K-12 AWS Cognito auth/refresh/MFA + SignalR `livevehiclehub` WebSocket client.
   - `netgear.py`: Pure-Python BER SNMPv2c poller for managed PoE+ switches.
   - `osrm.py`: OSRM driving/bus routing & Nominatim geocoding (shared by `vehicles.py` & `school.py`).
   - `pihole.py`: Dual Pi-hole v6 SID/CSRF auth + 401 retry, status/history/top/live-feed polling, blocking & domain rules.
   - `proxmox.py`: Proxmox VE `PVEAPIToken` client (node stats, storage pools, VM/LXC list w/ `pvestatd` rates, 1h RRD, guest actions).
   - `roku.py`: Roku ECP-2/HTTP, `RokuHeadphonesSession` (RTP/RTCP/PyAV), Wake-on-LAN, LG webOS & Vizio SmartCast helpers.
   - `sec_scanner.py`: Air-gapped FastAPI static analysis service client (`X-API-Key`).
   - `sonarqube.py`: Direct SonarQube Community Build Web API client (`BasicAuth`) + optional Scanner Runner bridge.
   - `tailscale.py`: Read-only Tailscale telemetry daemon poller + Apple hardware decoder.
   - `weather_api.py`: US NWS station + global Open-Meteo fetchers.

5. **Thin Entrypoint & 16 Domain Orchestrators:**
   - `__init__.py`: Registers `/api/home_hub/status` (GET/POST), `/api/home_hub/ws` (WebSocket), and DAG `?reload=1` hot-reloader.
   - `dashboards.py`: Reads `versions.json`, registers all 16 `extra_modules` via `frontend.add_extra_js_url`, atomically syncs `.storage/lovelace_resources` + live `res_col`, ensures storage-mode dashboards, and delegates per-user visibility enforcement to `admin.py`.
   - `admin.py`, `appliances.py`, `cleaning.py`, `games.py`, `home_ops.py`, `matter.py`, `meals.py`, `music.py`, `network.py`, `remote.py`, `school.py`, `security.py`, `shopping.py`, `vehicles.py`, `weather.py`, `config_flow.py`.

---

## 2. Backend API Routes & Persistent Runtime Stores

All `home_hub`-owned runtime stores live under `/config/.storage/home_hub.<name>` and are written atomically via `shared.save_storage_json_sync()`:

| Action / Service | Domain Module | Persistent Store (`.storage/`) |
| :--- | :--- | :--- |
| `hub_profile` | `__init__.py` | Reads `/config/home_hub_profile.json` + `/config/.env` (strips `vin` & `device_id`) |
| `admin_hub` + `home_hub.admin_*` WS | `admin.py` | `home_hub.user_access_hub.json` (+ atomic writes to HA `lovelace.*`, `frontend.user_data_*`) |
| `cleaning_hub` | `cleaning.py` | `home_hub.cleaning_hub.json` |
| `games_hub` | `games.py` | `home_hub.games_hub.json` |
| `meals_hub` + `home_hub.meals_*` WS | `meals.py` | `home_hub.meals_hub.json` |
| `security_hub` + `home_hub.security_*` WS | `security.py` | `home_hub.security_hub.json` |
| `shopping_hub` + `home_hub.shopping_*` WS | `shopping.py` | `home_hub.shopping_hub.json` (+ 2-way `todo.shopping_list` sync) |
| `moen_hub` + `home_hub.moen_faucet_*` | `appliances.py` | `home_hub.moen_hub_tokens.json` |
| `morning_briefing` | `home_ops.py` | `home_hub.morning_briefing_history.json` |
| `house_map` | `home_ops.py` | `home_hub.house_3d_map.json` |
| `theme_hub` | `home_ops.py` | `home_hub.seasonal_theme.json` (v2 per-user schema) |
| `favorites` + `music_*` / `now_playing` | `music.py` | `home_hub.music_favorites.json` (legacy fallback: `/config/music_favorites.json`) |
| `network_hub` / `guest_wifi` / `asus_radio_info` / `riddix_matter_hub` | `network.py` | `home_hub.network_hub_config.json` (`0o600`), `home_hub.guest_wifi_state.json` |
| `school_hub` | `school.py` | `home_hub.school_bus_hub.json` |
| `vehicle_hub` / `check_tesla_*` / `manage_zones` / `manage_persons` | `vehicles.py` | `home_hub.tesla_vehicle_snapshots.json` (+ atomic write to HA `.storage/zone`) |
| `weather_hub` | `weather.py` | In-memory 10-min cache |
| `watch_remote` / `wol` / `apps` / `icon` / `launch` / `remote_type` / `/api/home_hub/ws` | `remote.py` | In-memory + `/local/hub/assets/roku_icons/` |
| `matter_autopair` | `matter.py` | Matter Server WebSocket |

---

## 3. Frontend Architecture: 16 Global Core Modules & 15 Dashboards

All 16 core modules in `frontend/core/` load globally via `frontend.add_extra_js_url` and `.storage/lovelace_resources` in strict dependency order:

1. `ha-modal-core.js` (`<hub-modal>`, `window.HubModal`) — CSS Top Layer `<dialog>` modal system with deep Shadow DOM scroll lock & VisualViewport keyboard pinning.
2. `hub-core.js` (`HubCore`, `HubProfile`, `HubCardBase`, `HubCalendar`, `HubAccess`) — card registration/hot-upgrade, profile hydration (`?action=hub_profile`), shared calendar helpers, and dynamic Admin Hub access enforcement.
3. `hub-api.js` (`window.HubApi`) — unified REST, WebSocket, HA service, and store URL client.
4. `hub-ui.js` (`window.HubUI`) — universal Shadow DOM & modal design tokens (`--hub-*`) and UI primitives.
5. `hub-widgets.js` (`<hub-guest-wifi>`, `HubGuestWifi`, `HubShoppingScan`) — cross-dashboard modals reused by Overview, Network, and Shopping.
6. `hub-home-registry.js` (`HubHomeRegistry`, `HubControls`) — canonical floors/rooms/devices model hydrated with `HubProfile.get().house`.
7. `hub-weather.js` (`<hub-weather>`, `HubWeather`) — shared weather panel/modal (NWS + Open-Meteo + HA fallback).
8. `hub-map.js` (`<hub-slippy-map>`, `HubMap`) — keyless Esri ArcGIS slippy map (Satellite, Daylight Streets, Dark Night; 60fps pan & pinch-zoom).
9. `hub-camera.js` (`<hub-camera-view>`, `HubCamera`) — persistent WebRTC `<ha-camera-stream>`, snapshot fallback, battery on-demand pause, Nest 429 guard.
10. `hub-appliances.js` (`<hub-faucet-card>`, `<hub-dishwasher-card>`, `<hub-dehumidifier-card>`, `<hub-air-purifier-card>`, `<hub-smoke-detector-card>`, `HubAppliances`).
11. `ha-seasonal-themes.js` (`window.HubTheme`) — 27-theme per-user store (`seasons`, `holidays`, `fun`), auto-holiday/birthday resolver, `--ht-*` tokens, reactive broadcaster.
12. `hub-sidebar.js` (`window.HubSidebar`) — sidebar theming, animated corner brand FX, full-color SVG panel icons, Option B collapsible sidebar groups, `HubAccess` restriction hook.
13. `hub-shell.js` (`window.HubShell`) — iOS status bar sync, dark HA system UI, Area badges, universal `.hub-*` + shadowRoot seasonal CSS.
14. `hub-privacy.js` (`window.HubPrivacy`) — reversible Shadow-DOM-aware redactor hiding IPs, MACs, emails, paths, GPS, addresses, UUIDs, configured `PRIVACY_AREA_PLACES`, and dynamically discovered HA user/person names.
15. `hub-settings-ui.js` (`window.HubSettingsUI`) — floating cog, holiday garland, particles/Matrix rain, Settings & Theme modal, privacy toggle, module auto-updater.
16. `hub-assist.js` (`window.HubAssist`) — Gemini Chat & Voice pills/dialog with security entity exclusions (locks/cameras/covers) and `HubAccess` gating.

### Custom Dashboards (15)
- **Home & Family:** Overview (`/`), 3D Map (`/map`), Calendar (`/dashboard-calendar` — never `/calendar`), Shopping (`/dashboard-shopping`), Meals & Recipe Book (`/dashboard-meals`), School (`/dashboard-school`).
- **Controllers:** Cameras (`/dashboard-cameras`), Cleaning (`/dashboard-cleaning`), Music (`/dashboard-music`), Media Remote (`/dashboard-roku`), Vehicles (`/dashboard-vehicles`).
- **System:** Network Console (`/dashboard-network`), Security Scanner & SonarQube (`/dashboard-security`), Game Servers (`/dashboard-games`), User & Access Admin (`/dashboard-admin`, admin-only).

---

## 4. Platform Safety & Modularization Standards

- **Zero-PII Template Governance:** `testing/unit/governance/test_no_pii_or_secrets.py` scans all tracked code, scripts, configs, docs, and skills to guarantee zero personal names, addresses, VINs, MACs, LAN subnets, local user paths, or tokens.
- **Env Parity Governance:** `testing/unit/governance/test_ha_governor_invariants.py` enforces 1:1 key parity between `backend/home_hub/env_config.py`, `config/.env.example`, and local `config/.env` (when present), plus zero hardcoded IPv4s in `.env.example`.
- **Unit Testing Gate:** `testing/run_tests.ps1` / `testing/run_tests.py` runs 210+ hermetic tests across all 51 backend modules with an `>= 80.0%` line coverage requirement and Cobertura XML export for SonarQube.
- **Modularization Target:** Keep entrypoints thin, pure helpers side-effect-free, connectors strictly transport-only, and split oversized dashboard/domain monoliths into co-located submodules (e.g., `frontend/dashboards/{cleaning,shopping,meals}/`) rather than adding cross-dashboard ES `import(...)` links.
