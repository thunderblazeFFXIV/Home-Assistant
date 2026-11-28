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

# Integration domain identifier matching manifest.json and shared.DOMAIN
DOMAIN = "home_hub"


class HomeHubConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle single-instance UI registration for Home Hub.

    Because all runtime configuration is file-driven (``.env``,
    ``home_hub_profile.json``, and ``secrets.yaml``), the UI flow collects no
    form fields and immediately creates a singleton entry.

    Attributes:
        VERSION: Home Assistant config entry schema version.
    """

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> FlowResult:
        """Create the singleton Home Hub config entry with empty data.

        Args:
            user_input: Optional form payload supplied by Home Assistant's UI
                (unused because configuration is loaded from files).

        Returns:
            A ``FlowResult`` creating the ``"Home Hub"`` config entry with
            ``data={}``, or an abort result if an instance is already configured.
        """
        # Enforce a single integration instance per Home Assistant installation
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        # Persist empty entry data; runtime values come from /config/.env, profile JSON, and secrets.yaml
        return self.async_create_entry(title="Home Hub", data={})
