# Home Hub Frontend (`frontend/`)

All files in `frontend/` are deployed to `<HA_CONFIG>/www/hub/` and served by Home Assistant at **`/local/hub/*`** via [deploy.ps1](../deploy.ps1) (Windows) or [deploy.sh](../deploy.sh) (Linux/macOS).

---

## Directory Layout

| Folder | Live HA URL Prefix | Purpose |
| :--- | :--- | :--- |
| **`core/`** | `/local/hub/core/` | **16 global `extra_modules`** loaded in strict dependency order on every HA route (`add_extra_js_url` + `.storage/lovelace_resources`) |
| **`dashboards/`** | `/local/hub/dashboards/` | **15 custom Lovelace Web Component dashboards** (`unified-*.js`) plus co-located submodules under `cleaning/`, `shopping/`, and `meals/` |
| **`assets/`** | `/local/hub/assets/` | Self-hosted static assets: `three.min.js` (offline Three.js WebGL engine for `/map`), `hub-3d-primitives.js`, `watch-remote.html` (Apple Watch remote UI), and `roku_icons/` |

> **Note on `install_game_server_agent.sh`:** The canonical script lives in [scripts/install_game_server_agent.sh](../scripts/install_game_server_agent.sh) and is published automatically to `<HA_CONFIG>/www/hub/assets/install_game_server_agent.sh` on deploy. Personal vehicle photos (`assets/tesla_*`, `assets/vehicle_*`) and cached shopping thumbnails (`assets/shopping/`) are gitignored.

---

## Global Core Modules (`core/`)

Loaded in exact dependency order (declared in [versions.json](../versions.json)):

1. `ha-modal-core.js` — `<hub-modal>` CSS Top Layer `<dialog>` portal & Shadow DOM scroll lock (`window.HubModal`)
2. `hub-core.js` — `HubCore`, `HubProfile` (hydrated from `?action=hub_profile`), `HubCardBase`, `HubCalendar`, and `HubAccess`
3. `hub-api.js` — Centralized REST, WebSocket, and HA service client (`window.HubApi`)
4. `hub-ui.js` — Shared design tokens (`--hub-*`) and Shadow DOM / modal CSS primitives (`window.HubUI`)
5. `hub-widgets.js` — Shared `<hub-guest-wifi>` and `HubShoppingScan` modals
6. `hub-home-registry.js` — Canonical floors/rooms/devices catalog with dynamic `HubProfile` overlay (`window.HubHomeRegistry`, `HubControls`)
7. `hub-weather.js` — Shared `<hub-weather>` panel & modal (`window.HubWeather`)
8. `hub-map.js` — Keyless Esri ArcGIS `<hub-slippy-map>` (`window.HubMap`)
9. `hub-camera.js` — Persistent WebRTC `<hub-camera-view>` with battery standby & Nest 429 guard (`window.HubCamera`)
10. `hub-appliances.js` — Shared faucet, dishwasher, dehumidifier, air purifier, and smoke/CO detector cards (`window.HubAppliances`)
11. `ha-seasonal-themes.js` — 27-theme per-user seasonal theme config store (`window.HubTheme`)
12. `hub-sidebar.js` — Sidebar theming, panel SVG icons, collapsible groups, and access hooks (`window.HubSidebar`)
13. `hub-shell.js` — iOS status bar sync, dark HA system pages, and dashboard theme applier (`window.HubShell`)
14. `hub-privacy.js` — Reversible Shadow-DOM privacy/screenshot redactor (`window.HubPrivacy`)
15. `hub-settings-ui.js` — Floating settings cog, holiday garland/particles overlay, theme picker, and privacy toggle (`window.HubSettingsUI`)
16. `hub-assist.js` — Gemini Chat & Voice Assist dialog with lock/camera exclusions (`window.HubAssist`)

---

## Development & Versioning Rules

1. **Single-Manifest Cache Busting ([versions.json](../versions.json)):**
   - Whenever you edit any `.js` file in `frontend/core/` or `frontend/dashboards/`, bump **both** its internal version constant inside the file and its `"v"` integer in [versions.json](../versions.json).
   - Running `./deploy.ps1` or `./deploy.sh` automatically updates `.storage/lovelace_resources` and triggers live module refreshes.
2. **Hot-Upgradeable Custom Elements:**
   - Register all dashboard cards via `HubCore.registerCard(...)` / `HubCore.defineOrUpgrade(...)` so open desktop and iOS Companion App WKWebView tabs upgrade cleanly in place.
3. **Zero Cross-Card ES Imports:**
   - Never use `import('/local/...')` between unrelated dashboards — shared utilities and UI components live in `frontend/core/` and attach to `window.*`.
4. **Responsive Layout & Scroll Safety:**
   - Every dashboard must support Phone (`<= 680px`) and Desktop/Wall (`> 1080px`) with zero horizontal overflow.
   - Never apply global `overflow` overrides to `html`, `body`, or `#view`, and avoid inline `overscroll-behavior-y: none` on intermediate Shadow DOM containers.
