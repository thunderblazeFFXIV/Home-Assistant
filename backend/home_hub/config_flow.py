"""Config flow for registering the Home Hub integration in Home Assistant.

Provides a minimal single-instance UI setup entry point. All non-secret runtime
settings live in ``/config/.env`` (``env_config``) and ``/config/home_hub_profile.json``
(``profile_config``), while credentials live in ``/config/secrets.yaml``
(``secrets_config``).
"""

from __future__ import annotations
from typing import Any
from homeassistant import config_entries
from homeassistant.data_entry_flow import FlowResult

DOMAIN = "home_hub"


class HomeHubConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle single-instance UI registration for Home Hub."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> FlowResult:
        """Create the singleton config entry with empty data (config is file-driven)."""
        # Enforce a single integration instance per Home Assistant installation
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        return self.async_create_entry(title="Home Hub", data={})
