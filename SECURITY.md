# Security Policy

## Credential & Privacy Handling
- **Secrets belong exclusively in `/config/secrets.yaml`** (never in `/config/.env`, `/config/home_hub_profile.json`, `.storage/*.json`, frontend assets, or Git commits).
- **Local LAN isolation:** Companion services (`infra/sec-scanner`, `scripts/install_sonar_runner.sh`, `scripts/install_tailscale_telemetry.sh`, `scripts/install_game_server_agent.sh`) enforce static `X-API-Key` authentication (constant-time `hmac.compare_digest`) and `HA_ALLOWED_IP` source-IP allowlisting.
- **Automated CI Guards:** Every pull request runs `testing/unit/governance/test_no_pii_or_secrets.py` alongside `test_ha_governor_invariants.py` to block leaked keys, tokens, or personal data.

## Reporting a Vulnerability
If you discover a security vulnerability, please open a private security advisory on GitHub rather than posting exploit details in a public issue.
