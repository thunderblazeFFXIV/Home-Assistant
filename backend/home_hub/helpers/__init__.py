"""Pure sanitization, parsing, formatting, and lookup helper modules for Home Hub.

All submodules in this package are strictly pure and side-effect-free (zero
Home Assistant or ``aiohttp`` imports), keeping business transformations
deterministic and easily unit-testable. Separated from ``home_hub.connections``
so external connectors stay strictly responsible for network/hardware I/O.

Submodule coverage:
- ``admin_helpers``: User access catalog, policy normalization, visibility maps (imported directly by ``admin.py``).
- ``cleaning_helpers``: Vacuum map calibration, binary ``.rr`` parsing, polygons, schedules.
- ``games_catalog`` / ``games_helpers``: Dedicated game server catalog, validation, KPIs.
- ``home_helpers``: Weather, bus transit, school calendar, water, TV remotes, themes, Assist.
- ``meals_helpers`` / ``meals_planner_helpers`` / ``walmart_staples``: Recipes & meal plans.
- ``network_helpers``: MAC/OUI lookups, Wi-Fi QR, SNMP BER codecs, router/DNS parsers.
- ``security_helpers``: Static-scanner normalizers, finding diffs, safe archive helpers.
- ``shopping_helpers``: Barcode/nutrition/allergen sanitizers and grocery item parsers.
"""

from __future__ import annotations

# Re-export core pure helper submodules so callers can import from ``home_hub.helpers``
# and ``home_hub.__init__`` can hot-reload the package cleanly in DAG order.
from . import (
    cleaning_helpers,
    games_catalog,
    games_helpers,
    home_helpers,
    meals_helpers,
    meals_planner_helpers,
    network_helpers,
    security_helpers,
    shopping_helpers,
    walmart_staples,
)

# Public submodule surface exposed via ``from home_hub.helpers import *`` and package inspection.
__all__ = [
    "cleaning_helpers",
    "games_catalog",
    "games_helpers",
    "home_helpers",
    "meals_helpers",
    "meals_planner_helpers",
    "network_helpers",
    "security_helpers",
    "shopping_helpers",
    "walmart_staples",
]
