"""External API and local hardware connector layer for Home Hub.

Each module encapsulates transport, authentication, polling, and wire-level
request handling for one external service or local hardware device. Layering
boundaries enforced across this package:

- Non-secret endpoints, hosts, and ports come from ``home_hub.env_config``.
- Credentials, API keys, and tokens come from ``home_hub.secrets_config`` or
  Home Assistant config entries (never hardcoded here).
- Pure parsing, sanitization, codecs, and lookup tables live in
  ``home_hub.helpers`` rather than in connector modules.
- Newly added connector modules must also be listed in ``_RELOAD_SUBMODULES``
  in ``home_hub/__init__.py`` so live hot-reloads pick them up cleanly.
"""

from __future__ import annotations

from . import (
    asus,
    barcodes,
    game_server,
    gemini,
    mealie,
    moen,
    myride,
    netgear,
    osrm,
    pihole,
    proxmox,
    roku,
    sec_scanner,
    sonarqube,
    tailscale,
    weather_api,
)

__all__ = [
    "asus",
    "barcodes",
    "game_server",
    "gemini",
    "mealie",
    "moen",
    "myride",
    "netgear",
    "osrm",
    "pihole",
    "proxmox",
    "roku",
    "sec_scanner",
    "sonarqube",
    "tailscale",
    "weather_api",
]
