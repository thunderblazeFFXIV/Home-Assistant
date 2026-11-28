"""Home Hub custom integration entrypoint and API router for Home Assistant.

Sits at the top of the layered backend DAG
(``env_config`` -> ``secrets_config`` -> ``profile_config`` -> ``shared`` ->
``helpers`` -> ``connections`` -> domain orchestrators) and stays intentionally thin:
it registers the HTTP status/action router and WebSocket audio view, bootstraps
background engines/watchdogs, and coordinates live ``?reload=1`` hot-reloading in
strict dependency order without restarting Home Assistant.
"""

from __future__ import annotations

import importlib
import sys
import time
from typing import Any

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

# ---------------------------------------------------------------------------
# Hot-Reload Tracking & DAG Submodule Order
# ---------------------------------------------------------------------------
# Capture both the immediate prior view class and the original boot-registered root class
# before redefinition so repeated ?reload=1 calls keep live aiohttp routes bound to fresh code.
_OLD_STATUS_CLS = globals().get("HomeHubStatusView")
_OLD_WS_CLS = globals().get("HomeHubWsView")
_ROOT_STATUS_CLS = globals().get("_ROOT_STATUS_CLS") or _OLD_STATUS_CLS
_ROOT_WS_CLS = globals().get("_ROOT_WS_CLS") or _OLD_WS_CLS

# Strict dependency order for hot-reloading every loaded home_hub submodule
_RELOAD_SUBMODULES: tuple[str, ...] = (
    "env_config",
    "secrets_config",
    "profile_config",
    "shared",
    # Pure sanitization, parsing & formatting helpers (reloaded before connectors)
    "helpers.admin_helpers",
    "helpers.cleaning_helpers",
    "helpers.walmart_staples",
    "helpers.meals_helpers",
    "helpers.meals_planner_helpers",
    "helpers.shopping_helpers",
    "helpers.network_helpers",
    "helpers.home_helpers",
    "helpers.security_helpers",
    "helpers.games_helpers",
    "helpers.games_catalog",
    "helpers",
    # External API & hardware connectors (reloaded before domain orchestrators)
    "connections.asus",
    "connections.gemini",
    "connections.barcodes",
    "connections.game_server",
    "connections.mealie",
    "connections.moen",
    "connections.osrm",
    "connections.myride",
    "connections.netgear",
    "connections.pihole",
    "connections.proxmox",
    "connections.roku",
    "connections.sec_scanner",
    "connections.sonarqube",
    "connections.tailscale",
    "connections.weather_api",
    "connections",
    # Domain orchestrators
    "weather",
    "admin",
    "dashboards",
    "cleaning",
    "shopping",
    "meals",
    "school",
    "vehicles",
    "network",
    "security",
    "games",
    "music",
    "remote",
    "appliances",
    "matter",
    "home_ops",
)

# When Home Assistant's boot-bound view calls importlib.reload(home_hub), reload all
# already-loaded submodules in strict DAG order BEFORE re-importing symbols from them.
# _IN_SUBMODULE_RELOAD prevents double-reloading when invoked via _reload_all_modules().
_pkg_name = __package__ or __name__
if not globals().get("_IN_SUBMODULE_RELOAD") and any(f"{_pkg_name}.{_s}" in sys.modules for _s in _RELOAD_SUBMODULES):
    for _sub_name in _RELOAD_SUBMODULES:
        _sub_mod = sys.modules.get(f"{_pkg_name}.{_sub_name}")
        if _sub_mod is not None:
            importlib.reload(_sub_mod)

from . import (
    admin,
    appliances,
    cleaning,
    dashboards,
    games,
    home_ops,
    matter,
    meals,
    music,
    network,
    profile_config,
    remote,
    school,
    security,
    shared,
    shopping,
    vehicles,
    weather,
)
from .helpers.admin_helpers import DASHBOARD_CATALOG
from .dashboards import _ensure_global_theme_extra_module, _purge_removed_dashboards
from .remote import HomeHubWsView, RokuHeadphonesSession
from .shared import DOMAIN, _LOGGER


def _reload_all_modules(hass: HomeAssistant) -> Any:
    """Hot-reload every loaded ``home_hub.*`` submodule in strict DAG order, then reload ``home_hub``.

    Args:
        hass: Active Home Assistant instance whose ``hass.data[DOMAIN]`` runtime
            references and Lovelace extra-module registrations are refreshed.

    Returns:
        The freshly reloaded ``home_hub`` root module object, or ``None`` if
        the module is absent from ``sys.modules``.

    Notes:
        Sets ``mod._IN_SUBMODULE_RELOAD`` around ``importlib.reload(mod)`` so
        the module-level reload guard in ``__init__.py`` does not perform a
        second pass over ``_RELOAD_SUBMODULES``.
    """
    pkg_name = __package__ or __name__
    # Reload only already-imported submodules in dependency order so downstream layers see fresh bindings
    for sub_name in _RELOAD_SUBMODULES:
        full_name = f"{pkg_name}.{sub_name}"
        sub_mod = sys.modules.get(full_name)
        if sub_mod is not None:
            importlib.reload(sub_mod)

    mod = sys.modules.get(__name__)
    if mod is not None:
        # Guard against recursive submodule reloading when __init__.py re-executes top-level code
        mod._IN_SUBMODULE_RELOAD = True
        try:
            importlib.reload(mod)
        finally:
            mod._IN_SUBMODULE_RELOAD = False
        # Refresh runtime references on hass.data so live views and WS handlers use the new classes
        domain_data = hass.data.setdefault(DOMAIN, {})
        domain_data["session_cls"] = mod.RokuHeadphonesSession
        domain_data["api_mod"] = mod
        # Re-verify frontend extra_modules registration via dashboards submodule or fallback export
        if hasattr(mod, "dashboards") and hasattr(mod.dashboards, "_ensure_global_theme_extra_module"):
            mod.dashboards._ensure_global_theme_extra_module(hass)
        elif hasattr(mod, "_ensure_global_theme_extra_module"):
            mod._ensure_global_theme_extra_module(hass)
    return mod


# ---------------------------------------------------------------------------
# HTTP View & Request Dispatch
# ---------------------------------------------------------------------------
class HomeHubStatusView(HomeAssistantView):
    """Status view and modular API router for Home Hub.

    Registered unauthenticated for LAN dashboard/kiosk reads and health checks;
    large mutations and privileged operations use authenticated HA WebSocket services.

    Attributes:
        url: HTTP endpoint path exposed under Home Assistant's API router.
        name: Unique aiohttp route name for Home Assistant's HTTP component.
        requires_auth: Disabled to allow kiosk and local polling access.
    """

    url = "/api/home_hub/status"
    name = "api:home_hub:status"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        """Bind the HTTP view instance to the active Home Assistant object.

        Args:
            hass: Active Home Assistant instance passed into downstream handlers.
        """
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        """Handle GET status checks, live ``?reload=1`` hot-reloads, and ``?action=...`` dispatches.

        Args:
            request: Incoming aiohttp GET request containing optional ``reload``
                and ``action`` query parameters.

        Returns:
            An ``aiohttp.web.Response`` produced by ``handle_status_get`` from
            the most recently reloaded ``home_hub`` module.

        Notes:
            When ``reload=1`` is present, reloads all submodules and rebinds
            ``get``/``post`` on the boot-registered HTTP and WS view classes so
            live aiohttp routes execute updated code without restarting HA.
        """
        if request.query.get("reload") == "1":
            mod = _reload_all_modules(self.hass)
            if mod is not None:
                # Rebind this live view class & original WS view class so subsequent requests hit fresh code
                if hasattr(mod, "HomeHubStatusView") and type(self) is not mod.HomeHubStatusView:
                    type(self).get = mod.HomeHubStatusView.get  # type: ignore[method-assign]
                    if hasattr(mod.HomeHubStatusView, "post"):
                        type(self).post = mod.HomeHubStatusView.post  # type: ignore[method-assign]
                ws_cls = self.hass.data.get(DOMAIN, {}).get("ws_view_cls")
                if ws_cls is not None and hasattr(mod, "HomeHubWsView") and ws_cls is not mod.HomeHubWsView:
                    ws_cls.get = mod.HomeHubWsView.get  # type: ignore[method-assign]

        # Delegate through hass.data["api_mod"] so even a prior bound view invokes the newest handler
        api_mod = self.hass.data.get(DOMAIN, {}).get("api_mod")
        if api_mod and hasattr(api_mod, "handle_status_get"):
            return await api_mod.handle_status_get(self, request)
        return await handle_status_get(self, request)

    async def post(self, request: web.Request) -> web.Response:
        """Handle POST ``?action=...`` requests via the latest reloaded handler module.

        Args:
            request: Incoming aiohttp POST request targeting a domain action.

        Returns:
            An ``aiohttp.web.Response`` produced by ``handle_status_post`` from
            the active reloaded module (or this module as fallback).
        """
        # Prefer the reloaded module reference stored on hass.data so hot-reloads take effect immediately
        api_mod = self.hass.data.get(DOMAIN, {}).get("api_mod")
        if api_mod and hasattr(api_mod, "handle_status_post"):
            return await api_mod.handle_status_post(self, request)
        return await handle_status_post(self, request)


async def handle_status_post(view: HomeHubStatusView, request: web.Request) -> web.Response:
    """Ensure stateful domain engines are initialized, then dispatch a POST API action.

    Args:
        view: Bound ``HomeHubStatusView`` carrying the ``hass`` reference.
        request: Incoming aiohttp POST request requiring an ``action`` query parameter.

    Returns:
        JSON ``web.Response`` from the matched domain handler, or HTTP 400
        ``{"ok": False, "error": ...}`` when ``action`` is missing.
    """
    hass = view.hass
    # Idempotently initialize engines that receive POST payloads after a live hot-reload
    shopping._ensure_shopping_engine(hass)
    meals._ensure_meals_engine(hass)
    security._ensure_security_engine(hass)
    games._ensure_games_engine(hass)
    admin._ensure_admin_engine(hass)
    action = request.query.get("action", "")
    if action:
        return await handle_api_action(hass, request)
    # Reject bare POST calls that do not identify a target action
    return web.json_response({"ok": False, "error": "Missing action query parameter"}, status=400)


async def handle_status_get(view: HomeHubStatusView, request: web.Request) -> web.Response:
    """Ensure background engines are running, dispatch GET actions, or return audio/codec health.

    Args:
        view: Bound ``HomeHubStatusView`` used to access ``hass`` and serialize
            JSON health responses.
        request: Incoming aiohttp GET request with optional ``reload`` and
            ``action`` query parameters.

    Returns:
        An ``aiohttp.web.Response`` from the dispatched domain handler if
        ``action`` is specified; otherwise a JSON status payload containing:
        - ``active`` (bool): Whether a Private Listening session is open.
        - ``av_opus_ok`` (bool): Whether PyAV can construct an Opus decoder.
        - ``av_err`` (str | None): Exception string if Opus initialization failed.
        - When active: ``roku_ip``, ``local_ip``, ``rtp_packets``,
          ``rtcp_packets``, ``got_xdly``, ``got_ncli``, and ``uptime_sec``.

    Notes:
        On ``reload=1``, invalidates cached Music Assistant playlist timestamps
        and purges retired Lovelace dashboards before dispatching.
    """
    hass = view.hass
    # Idempotently verify every background watchdog/engine so hot-reloads recover cleanly
    remote._ensure_watch_remote_engine(hass)
    network._ensure_network_watchdog(hass)
    school._ensure_myride_signalr(hass)
    school._ensure_school_bus_announcer(hass)
    network._ensure_guest_wifi_watchdog(hass)
    appliances._ensure_moen_watchdog(hass)
    cleaning._ensure_cleaning_scheduler(hass)
    shopping._ensure_shopping_engine(hass)
    meals._ensure_meals_engine(hass)
    security._ensure_security_engine(hass)
    games._ensure_games_engine(hass)
    admin._ensure_admin_engine(hass)

    if request.query.get("reload") == "1":
        # Invalidate cached Music Assistant playlist listings and prune retired Lovelace panels
        hass.data.setdefault(DOMAIN, {})["ma_playlists_ts"] = 0.0
        await _purge_removed_dashboards(hass)

    action = request.query.get("action", "")
    if action:
        return await handle_api_action(hass, request)

    # Default (no action): report active Private Listening RTP/RTCP session and PyAV Opus readiness
    active: RokuHeadphonesSession | None = hass.data.get(DOMAIN, {}).get("active_session")
    av_ok = False
    av_err = None
    try:
        # Probe PyAV lazily so missing native codec libs degrade gracefully in status checks
        import av
        c = av.CodecContext.create("opus", "r")
        av_ok = c is not None
    except Exception as err:
        av_err = str(err)

    if active and not active.closed:
        return view.json({
            "active": True,
            "roku_ip": active.roku_ip,
            "local_ip": active.local_ip,
            "rtp_packets": active.rtp_packets_received,
            "rtcp_packets": active.rtcp_packets_received,
            "got_xdly": active.got_xdly.is_set(),
            "got_ncli": active.got_ncli.is_set(),
            "uptime_sec": round(time.time() - active.started_at, 1),
            "av_opus_ok": av_ok,
            "av_err": av_err,
        })
    return view.json({
        "active": False,
        "av_opus_ok": av_ok,
        "av_err": av_err,
    })


# ---------------------------------------------------------------------------
# Action Routing Table
# ---------------------------------------------------------------------------
async def handle_hub_profile(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Return non-secret household/environment profile and enabled dashboard flags for frontend hydration.

    Args:
        hass: Active Home Assistant instance (unused directly; matches router signature).
        request: Incoming aiohttp request; passes ``reload=1`` to re-read
            ``home_hub_profile.json`` from disk before building the payload.

    Returns:
        JSON ``web.Response`` containing the sanitized payload returned by
        ``profile_config.build_public_profile_payload``.
    """
    # Force a fresh disk read when the caller explicitly requests a reload
    if request.query.get("reload") == "1":
        profile_config.reload_profile()
    all_ids = [d["id"] for d in DASHBOARD_CATALOG]
    return web.json_response(profile_config.build_public_profile_payload(all_ids))


# Central dispatch map linking ?action=<name> query strings to async domain handlers
_ACTION_ROUTES: dict[str, Any] = {
    # Profile & Feature Flags
    "hub_profile": handle_hub_profile,
    # Weather
    "weather_hub": weather.handle_weather_hub,
    # Interactive Shopping Hub & Meal Planning / Recipe Book Hub
    "shopping_hub": shopping.handle_shopping_hub,
    "meals_hub": meals.handle_meals_hub,
    # School & Bus Tracker
    "school_hub": school.handle_school_hub,
    # Vehicles & Tesla Fleet
    "vehicle_hub": vehicles.handle_vehicle_hub,
    "check_tesla_tpms": vehicles.handle_check_tesla_tpms,
    "check_tesla_unplugged": vehicles.handle_check_tesla_unplugged,
    "manage_zones": vehicles.handle_manage_zones,
    "manage_persons": vehicles.handle_manage_persons,
    # Network & Guest Wi-Fi
    "network_hub": network.handle_network_hub,
    "guest_wifi": network.handle_guest_wifi,
    "asus_radio_info": network.handle_asus_radio_info,
    "riddix_matter_hub": network.handle_riddix_matter_hub,
    # Security Scanner & Game Servers
    "security_hub": security.handle_security_hub,
    "games_hub": games.handle_games_hub,
    # Remote & Watch Controls
    "watch_remote": remote.handle_watch_remote,
    "wol": remote.handle_wol,
    "apps": remote.handle_apps,
    "icon": remote.handle_icon,
    "launch": remote.handle_launch,
    "remote_type": remote.handle_remote_type,
    # Appliances (Moen Kitchen Faucet) & Cleaning (Roborock Interactive Maps)
    "moen_hub": appliances.handle_moen_hub,
    "cleaning_hub": cleaning.handle_cleaning_hub,
    # Matter Auto-Pairing
    "matter_autopair": matter.handle_matter_autopair,
    # Home Operations, Themes, Calendar, Briefings & Registries
    "house_map": home_ops.handle_house_map,
    "theme_hub": home_ops.handle_theme_hub,
    "calendar_sync": home_ops.handle_calendar_sync,
    "reload_automations": home_ops.handle_reload_automations,
    "setup_light_groups": home_ops.handle_setup_light_groups,
    "sync_device_metadata": home_ops.handle_sync_device_metadata,
    "categorize_automations": home_ops.handle_categorize_automations,
    "polish_ha_registries": home_ops.handle_polish_ha_registries,
    "gemini_setup": home_ops.handle_gemini_setup,
    "morning_briefing": home_ops.handle_morning_briefing,
    "check_nest_motion": home_ops.handle_check_nest_motion,
    "tts_audio": home_ops.handle_tts_audio,
    "apply_user_access": dashboards.handle_apply_user_access,
    "admin_hub": admin.handle_admin_hub,
}


async def handle_api_action(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Dispatch active Home Hub HTTP API actions to their domain submodules.

    Args:
        hass: Active Home Assistant instance forwarded to the target handler.
        request: Incoming aiohttp request whose ``action`` query parameter
            selects either a ``music.MUSIC_ACTIONS`` route or an ``_ACTION_ROUTES`` entry.

    Returns:
        An ``aiohttp.web.Response`` from the matched domain handler, or HTTP 400
        ``{"error": "Unknown action: <action>"}`` if unrecognized.
    """
    action = request.query.get("action", "")
    # Music actions share a dedicated multi-action dispatcher in the music module
    if action in music.MUSIC_ACTIONS:
        return await music.handle_music_action(hass, request, action)

    handler = _ACTION_ROUTES.get(action)
    if handler is not None:
        return await handler(hass, request)

    return web.json_response({"error": f"Unknown action: {action}"}, status=400)


# ---------------------------------------------------------------------------
# Home Assistant Integration Lifecycle
# ---------------------------------------------------------------------------
async def async_setup(hass: HomeAssistant, config: dict[str, Any]) -> bool:
    """Set up Home Hub from ``configuration.yaml``, registering views and background engines.

    Args:
        hass: Active Home Assistant instance.
        config: Full parsed Home Assistant configuration dictionary.

    Returns:
        ``True`` once HTTP/WS views, global frontend extra modules, retired
        dashboard cleanup, and all domain watchdogs/engines are initialized.

    Notes:
        Guarded by ``hass.data[DOMAIN]["views_registered"]`` so simultaneous
        YAML and config-entry setup never registers duplicate aiohttp routes.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    domain_data["session_cls"] = RokuHeadphonesSession
    domain_data["api_mod"] = sys.modules[__name__]
    # Guard against duplicate aiohttp route registration when both YAML and config entry load
    if not domain_data.get("views_registered"):
        hass.http.register_view(HomeHubStatusView(hass))
        hass.http.register_view(HomeHubWsView(hass))
        domain_data["status_view_cls"] = HomeHubStatusView
        domain_data["ws_view_cls"] = HomeHubWsView
        domain_data["views_registered"] = True
        _LOGGER.info("Registered Home Hub HTTP/WS views")
    # Ensure core Lovelace frontend modules are mounted and remove any retired panels
    _ensure_global_theme_extra_module(hass)
    await _purge_removed_dashboards(hass)
    # Start all domain background engines and watchdogs idempotently
    remote._ensure_watch_remote_engine(hass)
    network._ensure_network_watchdog(hass)
    school._ensure_myride_signalr(hass)
    school._ensure_school_bus_announcer(hass)
    network._ensure_guest_wifi_watchdog(hass)
    appliances._ensure_moen_watchdog(hass)
    cleaning._ensure_cleaning_scheduler(hass)
    shopping._ensure_shopping_engine(hass)
    meals._ensure_meals_engine(hass)
    security._ensure_security_engine(hass)
    games._ensure_games_engine(hass)
    admin._ensure_admin_engine(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Home Hub from a UI config entry, ensuring HTTP/WS views are registered.

    Args:
        hass: Active Home Assistant instance.
        entry: Config entry created by ``HomeHubConfigFlow``.

    Returns:
        ``True`` after binding runtime module references and registering views
        if ``async_setup`` has not already done so.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    domain_data["session_cls"] = RokuHeadphonesSession
    domain_data["api_mod"] = sys.modules[__name__]
    # Register views only if YAML setup has not already mounted them
    if not domain_data.get("views_registered"):
        hass.http.register_view(HomeHubStatusView(hass))
        hass.http.register_view(HomeHubWsView(hass))
        domain_data["status_view_cls"] = HomeHubStatusView
        domain_data["ws_view_cls"] = HomeHubWsView
        domain_data["views_registered"] = True
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Stop active audio sessions and cancel all tracked background tasks on unload.

    Args:
        hass: Active Home Assistant instance.
        entry: Config entry being unloaded by Home Assistant.

    Returns:
        ``True`` after stopping any active ``RokuHeadphonesSession`` and
        cancelling all singleton and per-device background tasks stored under
        ``hass.data[DOMAIN]``.
    """
    domain_data = hass.data.get(DOMAIN, {})
    active: RokuHeadphonesSession | None = domain_data.get("active_session")
    if active is not None and not active.closed:
        await active.stop()
    # Pop and cancel singleton background coroutines to avoid leaked tasks across reloads
    for t_key in (
        "network_watchdog_task",
        "myride_signalr_task",
        "school_bus_announcer_task",
        "auto_advance_task",
        "matter_autopair_task",
        "guest_wifi_timer_task",
        "moen_watchdog_task",
        "cleaning_scheduler_task",
        "meals_indexer_task",
        "meals_import_task",
    ):
        task = domain_data.pop(t_key, None)
        if task is not None and not task.done():
            task.cancel()
    # Cancel per-device task maps (e.g., pending Wake-on-LAN / webOS wake timers)
    for t_map_key in ("webos_wake_tasks",):
        t_map = domain_data.pop(t_map_key, None)
        if isinstance(t_map, dict):
            for task in t_map.values():
                if task is not None and not task.done():
                    task.cancel()
    return True


# ---------------------------------------------------------------------------
# Live View Rebinding on Hot-Reload
# ---------------------------------------------------------------------------
# Rebind both immediate prior and original boot-registered aiohttp views on ?reload=1
for _prev_status in (_OLD_STATUS_CLS, _ROOT_STATUS_CLS):
    if _prev_status is not None and _prev_status is not HomeHubStatusView:
        _prev_status.get = HomeHubStatusView.get  # type: ignore[method-assign]
        _prev_status.post = HomeHubStatusView.post  # type: ignore[method-assign]
for _prev_ws in (_OLD_WS_CLS, _ROOT_WS_CLS):
    if _prev_ws is not None and _prev_ws is not HomeHubWsView:
        _prev_ws.get = HomeHubWsView.get  # type: ignore[method-assign]
