"""NWS station observation and Open-Meteo forecast HTTP connector.

Provides keyless HTTPS fetchers for:
- National Weather Service (`api.weather.gov/stations/{station}/observations/latest`,
  GeoJSON with required `User-Agent` header) for live airport METAR readings.
- Open-Meteo (`api.open-meteo.com/v1/forecast`) for current, hourly, and
  multi-day forecasts in Fahrenheit/mph/inches.

Pure WMO code mapping and payload parsers live in `home_hub.helpers.home_helpers`.
"""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.home_helpers import (
    WMO_CODE_MAP,
    format_hour_12,
    parse_nws_observation,
    parse_open_meteo_and_nws,
    wmo_code_to_info,
)
from ..shared import _pooled_session

NWS_STATION_OBS_URL = (
    f"https://api.weather.gov/stations/{env_config.WEATHER_STATION}/observations/latest"
    if env_config.WEATHER_STATION
    else ""
)
NWS_USER_AGENT = "HomeHubWeather/2.0 (homeassistant@local)"
OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast"


def _nws_obs_url() -> str:
    """Build the NWS latest-observation GeoJSON URL from ``env_config.WEATHER_STATION``.

    Evaluated dynamically on each call so hot-reloaded ``/config/.env`` station
    changes take effect immediately without restarting Home Assistant.

    Returns:
        Full ``https://api.weather.gov/stations/{STATION}/observations/latest``
        URL string, or ``""`` when no station code is configured.
    """
    station = str(env_config.WEATHER_STATION or "").strip().upper()
    if not station:
        return ""
    return f"https://api.weather.gov/stations/{station}/observations/latest"


async def fetch_nws_station_current(hass: HomeAssistant, *, timeout: float = 3.0) -> dict[str, Any] | None:
    """Fetch and parse the latest live NWS airport METAR observation for the configured station.

    Uses a fast 3-second default timeout and swallows transport/HTTP errors by
    returning ``None`` so callers seamlessly fall back to Open-Meteo current
    conditions without delaying dashboard loads.

    Args:
        hass: Active Home Assistant instance used for the pooled HTTP session.
        timeout: Request timeout in seconds.

    Returns:
        Normalized observation dict from ``parse_nws_observation``, or ``None``
        when no station is configured, HTTP status is non-200, or the request fails.
    """
    obs_url = _nws_obs_url()
    if not obs_url:
        return None
    # api.weather.gov rejects requests lacking a descriptive User-Agent (HTTP 403).
    headers = {
        "User-Agent": NWS_USER_AGENT,
        "Accept": "application/geo+json",
    }
    try:
        async with _pooled_session(hass) as session:
            async with session.get(obs_url, headers=headers, timeout=timeout) as resp:
                if resp.status != 200:
                    return None
                raw = await resp.json()
        # Delegate GeoJSON property extraction and unit conversions to the pure helper.
        return parse_nws_observation(raw)
    except Exception:
        # Silently fall back to Open-Meteo current conditions if NWS times out or errors.
        return None


async def fetch_open_meteo_forecast(
    hass: HomeAssistant,
    lat: float,
    lon: float,
    *,
    forecast_days: int = 7,
    timeout: float = 6.0,
) -> dict[str, Any]:
    """Fetch current, hourly, and multi-day forecast JSON from the Open-Meteo API.

    Resolves the query timezone in priority order (``env_config.TIMEZONE`` when
    non-UTC -> ``hass.config.time_zone`` -> ``"auto"``) so hourly and
    sunrise/sunset timestamps match local wall-clock time.

    Args:
        hass: Active Home Assistant instance used for the pooled session and
            timezone fallback.
        lat: Target latitude in decimal degrees (rounded to 4 decimals).
        lon: Target longitude in decimal degrees (rounded to 4 decimals).
        forecast_days: Number of daily forecast entries to request (default ``7``).
        timeout: Request timeout in seconds.

    Returns:
        Raw decoded JSON dict from ``https://api.open-meteo.com/v1/forecast``
        with temperatures in Fahrenheit, wind speeds in mph, and precipitation in inches.
    """
    # Prefer configured local timezone -> HA timezone -> "auto" so hourly/sunrise timestamps match wall-clock time.
    tz_name = str(env_config.TIMEZONE or "").strip()
    if not tz_name or tz_name.upper() == "UTC":
        try:
            tz_name = str(getattr(hass.config, "time_zone", "") or "").strip() or "auto"
        except Exception:
            tz_name = "auto"
    # Request current, hourly, and daily series in US customary units in a single keyless call.
    om_params = {
        "latitude": f"{lat:.4f}",
        "longitude": f"{lon:.4f}",
        "current": "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m,wind_gusts_10m",
        "hourly": "temperature_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m,is_day",
        "daily": "weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset,precipitation_sum,precipitation_probability_max,wind_speed_10m_max",
        "temperature_unit": "fahrenheit",
        "wind_speed_unit": "mph",
        "precipitation_unit": "inch",
        "timezone": tz_name,
        "forecast_days": str(forecast_days),
    }
    async with _pooled_session(hass) as session:
        async with session.get(OPEN_METEO_FORECAST_URL, params=om_params, timeout=timeout) as wr:
            return await wr.json()


__all__ = [
    "NWS_STATION_OBS_URL",
    "NWS_USER_AGENT",
    "OPEN_METEO_FORECAST_URL",
    "WMO_CODE_MAP",
    "fetch_nws_station_current",
    "fetch_open_meteo_forecast",
    "format_hour_12",
    "parse_nws_observation",
    "parse_open_meteo_and_nws",
    "wmo_code_to_info",
]
