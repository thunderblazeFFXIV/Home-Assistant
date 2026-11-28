# Home Hub Testing Suite

Hermetic unit test suite bridging **`ha-governor`** architectural invariants and **`test-case-governor`**'s **>= 80% coverage goal**.

## Folder Organization

```text
testing/
├── README.md                              # This guide
├── pyproject.toml                         # pytest + coverage.py config (fail_under = 80, branch = true)
├── run_tests.ps1                          # Canonical Windows runner + test-case-governor gate
├── run_tests.py                           # Zero-dependency stdlib unittest + bytecode line coverage + Cobertura XML
├── reports/                               # Generated coverage.xml (git-ignored)
└── unit/
    ├── fixtures/                          # Shared hermetic stubs & anonymized payloads
    │   ├── ha_stubs.py                    # HomeAssistant, aiohttp, yaml, defusedxml, ZoneInfo stubs & fake HTTP session
    │   └── sample_payloads.py             # Anonymized NWS, Open-Meteo, My Ride, ASUS appGet payloads
    ├── governance/                        # ha-governor structural & manifest invariants
    │   └── test_ha_governor_invariants.py # versions.json, DAG reload order, pure helpers check, /calendar safety, HubAccess
    ├── core/                              # Core backend infrastructure
    │   ├── test_env_config.py
    │   ├── test_secrets_config.py
    │   ├── test_shared.py
    │   └── test_router_and_lifecycle.py
    ├── helpers/                           # Pure helpers (90%+ target)
    │   ├── test_home_helpers.py
    │   ├── test_network_helpers.py
    │   ├── test_security_helpers.py
    │   └── test_shopping_helpers.py
    ├── connections/                       # All 15 external connectors with mocked transport (>= 80% target)
    │   ├── test_asus_connector.py         # Includes ASUS GT-BE98 Pro 2-POST appGet quirk & SSH guest Wi-Fi
    │   ├── test_barcodes_connector.py
    │   ├── test_gemini_connector.py
    │   ├── test_mealie_connector.py
    │   ├── test_moen_connector.py
    │   ├── test_myride_connector.py
    │   ├── test_netgear_connector.py
    │   ├── test_osrm_connector.py
    │   ├── test_pihole_connector.py
    │   ├── test_proxmox_connector.py
    │   ├── test_roku_connector.py
    │   ├── test_sec_scanner_connector.py
    │   ├── test_sonarqube_connector.py
    │   ├── test_tailscale_connector.py
    │   └── test_weather_api_connector.py
    └── domains/                           # All 12 domain orchestrators (modularized for shopping)
        ├── test_appliances_domain.py
        ├── test_dashboards_domain.py
        ├── test_home_ops_domain.py
        ├── test_matter_domain.py
        ├── test_music_domain.py
        ├── test_network_domain.py
        ├── test_remote_domain.py
        ├── test_school_domain.py
        ├── test_security_domain.py
        ├── test_shopping_domain_catalog_and_sync.py
        ├── test_shopping_domain_core.py
        ├── test_shopping_domain_mealie_and_ai.py
        ├── test_vehicles_domain.py
        └── test_weather_domain.py
```

## Running Unit Tests

### Windows PowerShell (Zero External Dependencies)
```powershell
powershell -ExecutionPolicy Bypass -File ".\testing\run_tests.ps1"
```
- Auto-discovers Python 3 on `PATH` or falls back to `C:\Program Files\LibreOffice\program\python.exe`.
- Runs all tests in `testing/unit/`, prints per-module line coverage with missing lines, writes Cobertura XML to `testing/reports/coverage.xml`, and validates the report with `~/.gemini/config/skills/test-case-governor/scripts/check_coverage.py`.

### Standard `pytest` / CI Runner
```bash
pytest -c testing/pyproject.toml --cov=backend/home_hub --cov-branch --cov-report=term-missing --cov-report=xml:testing/reports/coverage.xml --cov-fail-under=80
```

### SonarQube Coverage Integration
Point SonarQube at the generated Cobertura XML report:
```properties
sonar.python.coverage.reportPaths=testing/reports/coverage.xml
```
