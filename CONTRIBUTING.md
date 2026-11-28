# Contributing to Home Hub

Thank you for contributing! Please follow these core engineering and privacy standards before opening a pull request.

## Architecture & Modularity
1. **Strict Backend Layering (`backend/home_hub/`):**
   - `env_config.py` / `profile_config.py` / `secrets_config.py` own all configuration and credentials.
   - `helpers/` holds pure, side-effect-free parsers, codecs, and lookup tables (zero HA/`aiohttp` imports).
   - `connections/` holds external API transport, authentication, and polling logic only.
   - Domain modules orchestrate state and API routes using atomic domain-prefixed storage (`shared.hub_storage_path` / `shared.save_storage_json_sync`).
2. **Frontend Versioning (`versions.json`):**
   - Whenever modifying any file in `frontend/`, bump both its internal version constant and its `v` in `versions.json`.
   - Reuse centralized core modules (`HubModal`, `HubCore`, `HubProfile`, `HubApi`, `HubUI`, `HubWeather`, `HubMap`, `HubCamera`, `HubAppliances`) — never add cross-dashboard ES `import(...)` links.
3. **Zero Personal Info or Secrets:**
   - Never commit personal names, LAN IPs, addresses, coordinates, VINs, MACs, local user paths, or tokens.
   - If adding a new environment variable in `env_config.py`, document it in `config/.env.example` (strict 1:1 key parity is enforced by tests).

## Verification Before Submitting a PR
Run the full unit test, coverage (`>= 80%`), and governance suite:
```bash
python3 testing/run_tests.py
```
On Windows PowerShell:
```powershell
powershell -ExecutionPolicy Bypass -File ".\testing\run_tests.ps1"
```
