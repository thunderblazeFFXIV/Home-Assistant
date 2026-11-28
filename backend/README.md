# Home Hub Backend (`backend/home_hub/`)

`backend/home_hub/` is the custom Home Assistant integration (`DOMAIN = "home_hub"`), deployed to `<HA_CONFIG>/custom_components/home_hub/` via [deploy.ps1](../deploy.ps1) or [deploy.sh](../deploy.sh).

---

## Strict Layered Architecture (51 Modules)

Dependencies flow strictly one way so modules stay modular, testable, and hot-reloadable in topological DAG order without restarting Home Assistant:

```text
env_config / secrets_config / profile_config / shared
                       │
                       ▼
                 helpers/ (12)       Pure parsers, codecs & lookup tables (zero HA/aiohttp)
                       │
                       ▼
               connections/ (17)     External API transport, auth & polling only
                       │
                       ▼
             Domain Modules (16)     State, persistence, API actions & HA services
                       │
                       ▼
                 __init__.py         Thin entrypoint, HTTP/WS router & DAG ?reload=1
```

### Core Infrastructure Modules
| File | Responsibility |
| :--- | :--- |
| `__init__.py` | Thin integration setup, `/api/home_hub/status` (GET/POST), `/api/home_hub/ws` (WebSocket), `action=hub_profile`, and strict DAG `?reload=1` hot-reloader |
| `env_config.py` | Pure-stdlib `/config/.env` loader (`reload_env()`, typed getters, 54 keys kept 1:1 with `config/.env.example`) |
| `secrets_config.py` | Centralized `/config/secrets.yaml` reader/updater (YAML with regex fallback) — all credentials live here |
| `profile_config.py` | Pure-stdlib `/config/home_hub_profile.json` loader serving sanitized household data to `window.HubProfile` (strips `vin` & `device_id`) |
| `shared.py` | `DOMAIN`, `get_local_tz()`/`now_local()`, pooled `aiohttp` session, atomic domain-prefixed `.storage/home_hub.<name>` helpers, TTS & notify utilities |
| `dashboards.py` | Reads `versions.json`, registers all 16 `extra_modules`, atomically syncs `.storage/lovelace_resources`, ensures storage-mode dashboards |
| `config_flow.py` | Home Assistant config entry flow |

### Subpackages & Domain Modules
- **`helpers/` (12 pure modules — zero HA/`aiohttp` imports):** `admin_helpers`, `cleaning_helpers`, `games_catalog`, `games_helpers`, `home_helpers`, `meals_helpers`, `meals_planner_helpers`, `network_helpers`, `security_helpers`, `shopping_helpers`, `walmart_staples`.
- **`connections/` (17 external connectors):** `asus`, `barcodes`, `game_server`, `gemini`, `mealie`, `moen`, `myride`, `netgear`, `osrm`, `pihole`, `proxmox`, `roku`, `sec_scanner`, `sonarqube`, `tailscale`, `weather_api`.
- **Domain Orchestrators (16 modules):** `admin`, `appliances`, `cleaning`, `games`, `home_ops`, `matter`, `meals`, `music`, `network`, `remote`, `school`, `security`, `shopping`, `vehicles`, `weather`, plus `dashboards`.

---

## Key Backend Standards

1. **Atomic, Domain-Prefixed Storage (`shared.py`):**
   - Never write mutable JSON to `/config/` root or call raw `open(..., "w")` + `json.dump()` directly.
   - All `home_hub`-owned stores live under `/config/.storage/home_hub.<name>` via `hub_storage_path()` / `async_load_storage_json()` / `async_save_storage_json()`, with automatic legacy fallback reads from unprefixed `.storage/<name>`.
   - Every JSON write uses atomic `.tmp` + `flush()` + `os.fsync()` + `os.replace()` via `save_storage_json_sync()`.
2. **Hot-Reload Without Restarting HA:**
   - Trigger a full DAG reload live via:
     `GET http://<HA_HOST>:8123/api/home_hub/status?reload=1&action=watch_remote&cmd=status`
   - Any new submodule added under `helpers/`, `connections/`, or `backend/home_hub/` must be registered in `_RELOAD_SUBMODULES` in `__init__.py` and `UNIT_TESTED_MODULES` in `testing/run_tests.py`.
3. **Large Payloads via HA WebSocket Services:**
   - Large write operations use HA WebSocket services (`home_hub.shopping_*`, `home_hub.admin_*`, `home_hub.security_*`, `home_hub.meals_*` with `SupportsResponse.OPTIONAL`), which hot-register live without restarting HA.
4. **Testing & Coverage Gate:**
   - Every module in `backend/home_hub/` is covered by hermetic unit tests in [testing/](../testing/) with an enforced **`>= 80%` line coverage** gate (`python3 testing/run_tests.py` or `.\testing\run_tests.ps1`).
