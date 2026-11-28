"""Unified Weather domain orchestrator (action=weather_hub).

Combines National Weather Service (NWS) current station observations with
Open-Meteo hourly/daily forecasts, derives school bus-stop/recess windows and
outfit recommendations, and caches the unified payload in
``hass.data[DOMAIN]["weather_cache"]`` for 10 minutes. Falls back to stale
cache or HA's local ``weather.forecast_home`` entity when upstream APIs fail.
"""

from __future__ import annotations

import datetime
import time
from typing import Any

from aiohttp import web
from homeassistant.core import HomeAssistant

from . import env_config
from .connections.weather_api import (
    fetch_nws_station_current as _fetch_nws_station_current,
    fetch_open_meteo_forecast,
)
from .helpers.home_helpers import (
    format_hour_12 as _format_hour_12,
    parse_open_meteo_and_nws,
    wmo_code_to_info as _wmo_code_to_info,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    now_ny,
)

WEATHER_CACHE_TTL_SEC = 600.0


def _ha_condition_to_info(raw_cond: Any, is_day: int = 1) -> tuple[str, str]:
    """Map an HA weather entity condition slug to a `(label, emoji)` display pair.

    Args:
        raw_cond: Raw state string from an HA `weather.*` entity (e.g. `"partlycloudy"`,
            `"snowy-rainy"`, or `None`).
        is_day: `1` for daytime icons or `0` for nighttime variants on clear/partly-cloudy skies.

    Returns:
        Two-tuple `(condition_label, emoji_str)`, falling back to title-cased text and `"⛅"`
        for unrecognized slugs.
    """
    # Normalize underscore/case differences before lookup
    key = str(raw_cond or "").strip().lower().replace("_", "-")
    mapping: dict[str, tuple[str, str]] = {
        "sunny": ("Sunny", "☀️"),
        "clear-night": ("Clear Night", "🌙"),
        "clear": ("Clear Sky" if is_day else "Clear Night", "☀️" if is_day else "🌙"),
        "partlycloudy": ("Partly Cloudy", "⛅" if is_day else "🌙"),
        "cloudy": ("Cloudy", "☁️"),
        "fog": ("Fog", "🌫️"),
        "rainy": ("Rain", "🌧️"),
        "pouring": ("Heavy Rain", "🌧️"),
        "snowy": ("Snow", "❄️"),
        "snowy-rainy": ("Wintry Mix", "🌨️"),
        "hail": ("Hail", "🌨️"),
        "lightning": ("Thunderstorm", "⛈️"),
        "lightning-rainy": ("Thunderstorm", "⛈️"),
        "windy": ("Windy", "💨"),
        "windy-variant": ("Windy", "💨"),
        "exceptional": ("Severe Weather", "⚠️"),
    }
    if key in mapping:
        return mapping[key]
    label = key.replace("-", " ").title() if key else "Partly Cloudy"
    return (label, "⛅")


def _build_outfit_advisor(
    am_bus_win: dict[str, Any],
    recess_win: dict[str, Any],
    pm_bus_win: dict[str, Any],
    daily_pop: int,
) -> list[dict[str, str]]:
    """Generate layered clothing and rain-gear tips from school-day weather windows.

    Args:
        am_bus_win: Morning bus-stop forecast window dict (`temp_f`, `feels_like_f`, `precip_prob`).
        recess_win: Midday/recess forecast window dict (`precip_prob`).
        pm_bus_win: Afternoon drop-off forecast window dict (`temp_f`, `precip_prob`).
        daily_pop: Maximum daily precipitation probability percentage (`0`–`100`).

    Returns:
        List of recommendation dicts (`{"icon", "title", "detail"}`) covering outerwear
        based on morning wind chill and footwear/rain gear based on peak school-hour PoP.
    """
    am_fl = float(am_bus_win.get("feels_like_f", am_bus_win.get("temp_f", 45.0)))
    am_t = am_bus_win.get("temp_f", am_fl)
    pm_t = pm_bus_win.get("temp_f", am_t)
    # Take the worst-case rain chance across all school windows plus the full-day max
    max_school_pop = max(
        int(am_bus_win.get("precip_prob", 0)),
        int(recess_win.get("precip_prob", 0)),
        int(pm_bus_win.get("precip_prob", 0)),
        int(daily_pop),
    )

    # Tier 1: Select coat/layer guidance from morning feels-like temperature thresholds
    outfit_items: list[dict[str, str]] = []
    if am_fl <= 32:
        outfit_items.append({
            "icon": "🧥",
            "title": "Heavy Winter Coat",
            "detail": f"Chilly {am_t}°F (feels like {am_fl}°F) at the morning bus stop",
        })
        outfit_items.append({
            "icon": "🧤",
            "title": "Warm Hat & Gloves",
            "detail": "Below freezing wind chill while waiting for the bus",
        })
    elif am_fl <= 45:
        outfit_items.append({
            "icon": "🧥",
            "title": "Warm Layered Jacket / Fleece",
            "detail": f"Crisp {am_t}°F morning stop, warming to {pm_t}°F by afternoon bus drop-off",
        })
    elif am_fl <= 60:
        outfit_items.append({
            "icon": "🧥",
            "title": "Light Jacket or Hoodie",
            "detail": f"Mild {am_t}°F morning, {pm_t}°F this afternoon",
        })
    else:
        outfit_items.append({
            "icon": "👕",
            "title": "Short Sleeves / Light Layer",
            "detail": f"Warm {am_t}°F morning and {pm_t}°F afternoon",
        })

    # Tier 2: Add wet-weather vs dry-gear guidance at the 40% precipitation threshold
    if max_school_pop >= 40:
        outfit_items.append({
            "icon": "☔",
            "title": "Pack Rain Jacket & Umbrella",
            "detail": f"{max_school_pop}% chance of precipitation during school hours",
        })
        outfit_items.append({
            "icon": "🥾",
            "title": "Waterproof Shoes / Boots",
            "detail": "Wet pavement expected at the bus stop",
        })
    else:
        outfit_items.append({
            "icon": "👟",
            "title": "Sneakers & Dry Gear",
            "detail": f"Dry bus stop conditions ({max_school_pop}% rain chance today)",
        })
    return outfit_items


def _build_ha_fallback_weather(hass: HomeAssistant, cfg: dict[str, Any]) -> dict[str, Any]:
    """Build a safe unified weather payload from HA's `weather.forecast_home` entity when offline.

    Args:
        hass: Active Home Assistant instance for reading `weather.forecast_home` state.
        cfg: Optional caller config providing `am_pickup_time` and `pm_dropoff_time` labels.

    Returns:
        Full unified weather dict matching `async_get_unified_weather`'s schema (`location`,
        `station`, `current`, `today`, `school_windows`, `outfit_advisor`, `hourly`,
        `hourly_24h`, `daily`) populated with local entity observations and safe defaults.
    """
    ny_dt = now_ny()
    is_day = 1 if 6 <= ny_dt.hour < 19 else 0
    st = hass.states.get("weather.forecast_home")
    attrs = dict(st.attributes) if st is not None else {}

    # Coerce numeric weather attributes with safe fallback values if the local entity is absent
    raw_temp = attrs.get("temperature")
    cur_temp = round(float(raw_temp), 1) if isinstance(raw_temp, (int, float)) else 45.0
    raw_app = attrs.get("apparent_temperature")
    cur_feels = round(float(raw_app), 1) if isinstance(raw_app, (int, float)) else cur_temp
    raw_hum = attrs.get("humidity")
    cur_hum = int(round(float(raw_hum))) if isinstance(raw_hum, (int, float)) else 65
    raw_wind = attrs.get("wind_speed")
    cur_wind = round(float(raw_wind), 1) if isinstance(raw_wind, (int, float)) else 5.0
    raw_gust = attrs.get("wind_gust_speed")
    cur_gust = round(float(raw_gust), 1) if isinstance(raw_gust, (int, float)) else cur_wind
    cur_cond, cur_icon = _ha_condition_to_info(st.state if st is not None else "partlycloudy", is_day)

    # Mirror current conditions across the three school-day windows when no hourly forecast exists
    am_win = {
        "label": "Morning Bus Stop",
        "time": cfg.get("am_pickup_time", "7:45 AM"),
        "temp_f": cur_temp,
        "feels_like_f": cur_feels,
        "precip_prob": 0,
        "wind_mph": cur_wind,
        "condition": cur_cond,
        "icon": cur_icon,
    }
    recess_win = {
        "label": "Midday / Recess",
        "time": "12:00 PM",
        "temp_f": cur_temp,
        "feels_like_f": cur_feels,
        "precip_prob": 0,
        "wind_mph": cur_wind,
        "condition": cur_cond,
        "icon": cur_icon,
    }
    pm_win = {
        "label": "Afternoon Drop-Off",
        "time": cfg.get("pm_dropoff_time", "3:08 PM"),
        "temp_f": cur_temp,
        "feels_like_f": cur_feels,
        "precip_prob": 0,
        "wind_mph": cur_wind,
        "condition": cur_cond,
        "icon": cur_icon,
    }

    # Synthesize a flat 24-hour strip so dashboard widgets still render cleanly offline
    hourly_24h: list[dict[str, Any]] = []
    base_hour = ny_dt.replace(minute=0, second=0, microsecond=0)
    for offset in range(24):
        dt_h = base_hour + datetime.timedelta(hours=offset)
        h24 = dt_h.hour
        hourly_24h.append({
            "iso": dt_h.strftime("%Y-%m-%dT%H:00"),
            "hour": h24,
            "label": "Now" if offset == 0 else _format_hour_12(h24),
            "temp_f": round(cur_temp, 0),
            "precip_prob": 0,
            "icon": cur_icon,
            "condition": cur_cond,
        })

    loc_label = env_config.WEATHER_LOCATION_LABEL or env_config.HOME_LABEL or "Home"
    return {
        "location": loc_label,
        "station": "Home Assistant Local Fallback (weather.forecast_home)",
        "current": {
            "temp_f": cur_temp,
            "feels_like_f": cur_feels,
            "humidity": cur_hum,
            "wind_mph": cur_wind,
            "wind_gust_mph": cur_gust,
            "condition": cur_cond,
            "icon": cur_icon,
        },
        "today": {
            "high_f": cur_temp,
            "low_f": cur_temp,
            "precip_prob_max": 0,
            "precip_in": 0.0,
            "wind_max_mph": cur_wind,
            "condition": cur_cond,
            "icon": cur_icon,
            "sunrise": "06:52",
            "sunset": "16:31",
        },
        "school_windows": {
            "morning_bus": am_win,
            "recess": recess_win,
            "afternoon_bus": pm_win,
        },
        "outfit_advisor": _build_outfit_advisor(am_win, recess_win, pm_win, 0),
        "hourly": [],
        "hourly_24h": hourly_24h,
        "daily": [],
    }


async def async_get_unified_weather(
    hass: HomeAssistant,
    cfg: dict[str, Any] | None = None,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Fetch unified NWS station + Open-Meteo weather with caching and offline fallback.

    Args:
        hass: Active Home Assistant instance for cache storage, `zone.home` coordinates,
            and fallback entity lookup.
        cfg: Optional config dict supplying `am_pickup_time` and `pm_dropoff_time`.
        force: When `True`, bypasses the 600s in-memory cache and queries upstream APIs.

    Returns:
        Unified weather payload dict with keys `location`, `station`, `current`, `today`,
        `school_windows`, `outfit_advisor`, `hourly`, `hourly_24h`, and `daily`.

    Notes:
        - Fallback cascade on upstream errors: fresh upstream -> stale `weather_cache` ->
          local `weather.forecast_home` entity fallback via `_build_ha_fallback_weather`.
    """
    cfg_dict = cfg if isinstance(cfg, dict) else {}
    domain_data = hass.data.setdefault(DOMAIN, {})
    w_cache = domain_data.setdefault("weather_cache", {})
    now_ts = time.time()

    # Require hourly_24h so partial/legacy cache shapes trigger a fresh upstream fetch
    cached = w_cache.get("data")
    if (
        not force
        and isinstance(cached, dict)
        and isinstance(cached.get("hourly_24h"), list)
        and (now_ts - float(w_cache.get("ts", 0.0))) < WEATHER_CACHE_TTL_SEC
    ):
        return cached

    # Prefer HA's live zone.home coordinates so UI location edits override static .env defaults
    hz_st = hass.states.get("zone.home")
    home_lat = float(hz_st.attributes.get("latitude", env_config.HOME_LAT)) if hz_st else env_config.HOME_LAT
    home_lon = float(hz_st.attributes.get("longitude", env_config.HOME_LON)) if hz_st else env_config.HOME_LON

    try:
        # Pull Open-Meteo forecast and NWS station observation, then merge via pure helper
        om = await fetch_open_meteo_forecast(hass, home_lat, home_lon)
        nws_obs = await _fetch_nws_station_current(hass)
        parsed = parse_open_meteo_and_nws(
            om,
            nws_obs,
            now_dt=now_ny(),
            am_pickup_time=cfg_dict.get("am_pickup_time", "7:45 AM"),
            pm_dropoff_time=cfg_dict.get("pm_dropoff_time", "3:08 PM"),
        )
        sw = parsed["school_windows"]
        outfit_items = _build_outfit_advisor(
            sw["morning_bus"],
            sw["recess"],
            sw["afternoon_bus"],
            int(parsed["today"]["precip_prob_max"]),
        )
        weather_payload: dict[str, Any] = {
            "location": env_config.WEATHER_LOCATION_LABEL or env_config.HOME_LABEL or "Home",
            "station": parsed["station"],
            "current": parsed["current"],
            "today": parsed["today"],
            "school_windows": sw,
            "outfit_advisor": outfit_items,
            "hourly": parsed["hourly"],
            "hourly_24h": parsed["hourly_24h"],
            "daily": parsed["daily"],
        }
        w_cache["data"] = weather_payload
        w_cache["ts"] = now_ts
        return weather_payload
    except Exception as w_err:
        _LOGGER.debug("Unified weather fetch fallback: %s", w_err)
        # Prefer stale full forecast over coarser local entity fallback when available
        if isinstance(cached, dict):
            return cached
        return _build_ha_fallback_weather(hass, cfg_dict)


async def handle_weather_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP router for `action=weather_hub` (`cmd=status` or `cmd=refresh`, optional `force=1`).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp web request with optional `cmd` and `force` query params.

    Returns:
        JSON `web.Response` containing `ok`, `cmd`, `server_time`, `weather` (nested),
        and flattened top-level weather fields for backward-compatible frontend access.
    """
    cmd = request.query.get("cmd", "status").strip().lower()
    force = request.query.get("force", "0").strip() in ("1", "true", "yes") or cmd == "refresh"
    weather_payload = await async_get_unified_weather(hass, force=force)
    return web.json_response({
        "ok": True,
        "cmd": cmd,
        "server_time": int(time.time()),
        "weather": weather_payload,
        **weather_payload,
    })
