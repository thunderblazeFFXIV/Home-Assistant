# Home Hub — Home Assistant OS Project

This workspace is the local staging and source repository for **Home Hub**, a modular, template-safe **Home Assistant OS** custom integration and 15-dashboard Lovelace Web Component suite.

> **Context & Deep Reference:** This project is governed by the **`ha-governor`** skill bundled in `.agents/skills/ha-governor/SKILL.md` and, for **all Mealie / Recipes / Meal Planning work**, by the **`mealie-governor`** skill bundled in `.agents/skills/mealie-governor/SKILL.md`. Before modifying any dashboard, entity, LAN device, or automation, read `.agents/skills/ha-governor/references/architecture.md` (and, if present locally, the gitignored `.agents/skills/ha-governor/references/household.local.md`); before modifying anything touching Mealie or Meals Hub, read `.agents/skills/mealie-governor/SKILL.md` and treat Mealie as the single source of truth.

---

## 1. Repository Layout

```text
ha/
├── GEMINI.md                     # Always-on project rules (this file)
├── README.md                     # Project overview & quick start
├── versions.json                 # Single version manifest (16 core + 15 dashboards + 14 assets/submodules)
├── deploy.ps1 / deploy.sh        # Canonical cross-platform deployers + live API/HTTP 200 verifiers
├── .deploy.env.example           # Local deployer target config template (copy to gitignored .deploy.env)
├── .agents/skills/ha-governor/   # Project-scoped ha-governor skill & architecture.md (+ optional gitignored household.local.md)
├── .agents/skills/mealie-governor/ # Project-scoped mealie-governor skill (Mealie source-of-truth rules & API reference)
├── backend/home_hub/             # Custom HA integration -> <HA_CONFIG>/custom_components/home_hub/
│   ├── __init__.py               # Thin entrypoint + DAG ?reload=1 hot-reloader
│   ├── env_config.py             # Pure-stdlib /config/.env loader (non-secret configs only)
│   ├── secrets_config.py         # Centralized /config/secrets.yaml loader & updater (all secrets)
│   ├── profile_config.py         # Pure-stdlib /config/home_hub_profile.json loader (household profile)
│   ├── shared.py                 # DOMAIN, get_local_tz()/now_local(), pooled aiohttp session, atomic domain-prefixed storage helpers
│   ├── helpers/                  # Pure sanitization, parsing, codecs & lookup tables (no HA/aiohttp)
│   ├── connections/              # Strict transport, auth & data-pull connectors (16 modules)
│   └── {admin,appliances,cleaning,config_flow,dashboards,games,home_ops,matter,meals,music,network,remote,school,security,shopping,vehicles,weather}.py
├── frontend/                     # Served as /local/hub/* -> <HA_CONFIG>/www/hub/*
│   ├── core/                     # 16 global extra_modules (loaded on every HA route in strict order)
│   ├── dashboards/               # 15 custom Lovelace dashboards (unified-*.js) + cleaning/, shopping/, meals/ submodules
│   └── assets/                   # three.min.js, hub-3d-primitives.js, watch-remote.html, roku_icons/
├── config/                       # Sanitized *.example.* templates (live .env, secrets.yaml, home_hub_profile.json, *.yaml gitignored)
├── infra/                        # Turnkey companion server Docker Compose stacks & install scripts
├── scripts/                      # Parameterized host agent & ESPHome helper scripts
├── docs/                         # Step-by-step setup & customization guides
└── testing/                      # Hermetic unit testing suite (testing/unit/*, run_tests.ps1, >= 80% coverage + PII gate)
```

---

## 2. Mandatory Operating Rules

1. **Stage Locally, Deploy via Canonical Script:**
   - Always edit files inside this local repository — never edit live Home Assistant config files directly over Samba/SSH.
   - Configure `.deploy.env` (copied from `.deploy.env.example`, gitignored) and deploy with:
     ```powershell
     powershell -ExecutionPolicy Bypass -File ".\deploy.ps1"
     ```
     *(or `./deploy.sh` on Linux/macOS)*.
   - `deploy.ps1` syncs `versions.json`, deploys `backend/home_hub/`, local untracked `config/home_hub_profile.json` & merged `config/.env`, `testing/`, `frontend/`, and `scripts/install_game_server_agent.sh`, atomically updates `.storage/lovelace_resources` as UTF-8 without BOM, triggers `?reload=1`, probes all 17 backend endpoints, and verifies HTTP 200 on all 45 `/local/hub/` resources.

2. **Hot-Reload Without Restarting Home Assistant:**
   - `HomeHubStatusView` hot-reloads in strict DAG order (`env_config` -> `secrets_config` -> `profile_config` -> `shared` -> `helpers.*` -> `helpers` -> `connections.*` -> `connections` -> domain orchestrators -> `home_hub`) via:
     `http://<HA_HOST>:8123/api/home_hub/status?reload=1&action=watch_remote&cmd=status`
   - Reload `automations.yaml` live via `?action=reload_automations`.
   - Note: `HomeHubStatusView` only registered `GET` at HA boot; large frontend payloads use HA WebSocket services (`home_hub.shopping_*`, `home_hub.admin_*`, `home_hub.security_*`, `home_hub.meals_*` with `SupportsResponse.OPTIONAL`), which hot-register live without restarting HA.

3. **3-Tier Separation — Config in `/config/.env`, Profile in `/config/home_hub_profile.json`, Secrets in `/config/secrets.yaml`:**
   - Never hardcode personal LAN IPs, ports, Mealie host, weather station IDs, names, addresses, VINs, MACs, or coordinates in tracked code — pull flat specs from `env_config.py` (backed by `/config/.env`, documented 1:1 in `config/.env.example`) and structured household data from `profile_config.py` (backed by `/config/home_hub_profile.json`, documented in `config/home_hub_profile.example.json`).
   - Store **all secrets** (tokens, API keys, passwords, SNMP community strings) strictly in `/config/secrets.yaml` (via `home_hub/secrets_config.py` or YAML `!secret`), never in `/config/.env`, `.storage/*.json`, `home_hub_profile.json`, or committed files.
   - Enforced automatically by `testing/unit/governance/test_no_pii_or_secrets.py` and `testing/unit/governance/test_ha_governor_invariants.py`.

4. **Atomic, Domain-Prefixed Runtime Storage (`shared.py`):**
   - Never write mutable runtime JSON into `/config/` root or call raw `open(..., "w")` + `json.dump()` directly.
   - All `home_hub`-owned runtime stores live in `/config/.storage/home_hub.<name>` via `shared.hub_storage_path` / `shared.async_load_storage_json` / `shared.async_save_storage_json` (with automatic legacy fallback to unprefixed `.storage/<name>`).
   - Every JSON write (including HA-owned `.storage/lovelace*`, `frontend.user_data_*`, and `zone`) uses atomic `.tmp` + `fsync` + `os.replace()` via `shared.save_storage_json_sync()`.

5. **Strict Backend Layering (`env_config` -> `helpers/` -> `connections/` -> Domain Modules):**
   - `helpers/` holds **pure** sanitization, parsing, normalization, codecs, and lookup tables (zero HA/`aiohttp` imports).
   - `connections/` holds **strictly** API transport, authentication, polling, and hardware I/O. New external integrations drop into `connections/<service>.py` and are registered in `_RELOAD_SUBMODULES` in `home_hub/__init__.py`.
   - Preserve the ASUS GT-BE98 Pro `appGet.cgi` 2-POST quirk (`get_clientlist_from_json_database()` in its own POST).

6. **Single-Manifest Frontend Versioning (`versions.json`) & Centralized Core Modules:**
   - When modifying any frontend `.js` file, bump its internal version constant **and** its `v` in `versions.json`.
   - Register custom elements via `HubCore.registerCard(...)` / `HubCore.defineOrUpgrade(...)` so open iOS WKWebView tabs hot-upgrade cleanly.
   - **Never duplicate centralized components:** always use `<hub-modal>` / `window.HubModal`, `window.HubCore`, `window.HubProfile`, `window.HubCalendar`, `window.HubAccess`, `window.HubApi`, `window.HubUI`, `<hub-weather>`, `<hub-slippy-map>` (keyless Esri ArcGIS tiles only), `<hub-camera-view>`, and `<hub-appliances>`.
   - **No cross-card ES `import(...)`** between dashboard files — shared code lives in `frontend/core/` under `extra_modules`.
   - **Generic Naming Rule:** Always use generic `hub-*` / `Hub*` identifiers across all symbols, classes, global APIs, events, CSS attributes, storage keys, and UI headings.

7. **Mealie Single Source of Truth (`mealie-governor`):**
   - Always invoke and follow `.agents/skills/mealie-governor/SKILL.md` for any task involving Mealie, recipes, ingredients, categories/tags/tools, meal planning, or `/dashboard-meals`.
   - Maintain all recipe metadata (Categories, Tags, Tools, split salt/pepper lines, how-to exclusions) **inside Mealie** so Home Assistant pulls clean data directly from Mealie.

8. **UI, Scroll, Access & Platform Safety:**
   - Support both Phone (`<= 680px`) and Desktop/Wall (`> 1080px`) with zero horizontal overflow. Never set global `overflow` overrides on `html`/`body`/`#view` or `overscroll-behavior-y: none` on intermediate Shadow DOM ancestors.
   - Never register a Lovelace dashboard at `/calendar` (always `/dashboard-calendar`).
   - Drive all restricted / Kid Mode user access policies dynamically via Admin Hub (`/dashboard-admin`, `HubAccess`, and `.storage/home_hub.user_access_hub.json`) — never hardcode user UUIDs or personal names in code.
   - On Windows PowerShell 5.1, always write UTF-8 **without BOM** (`New-Object System.Text.UTF8Encoding($false)`) and keep `ha-governor` docs updated after structural changes.
