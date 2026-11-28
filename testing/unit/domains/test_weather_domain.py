"""Unit tests for the unified weather and outfit-advisor orchestrator in home_hub.weather.

Covers HA weather condition mapping, temperature/precipitation outfit-advisor
tiers, offline fallback to weather.forecast_home, live Open-Meteo + NWS
merging with response caching, and force-refresh HTTP handling.
"""

from __future__ import annotations

import unittest
from unittest.mock import AsyncMock, patch

from home_hub import weather
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest, FakeState
from unit.fixtures.sample_payloads import sample_nws_observation_payload, sample_open_meteo_payload
from home_hub.helpers.home_helpers import parse_nws_observation


class TestWeatherDomain(unittest.IsolatedAsyncioTestCase):
    def test_ha_condition_to_info_and_outfit_advisor_tiers(self) -> None:
        self.assertEqual(weather._ha_condition_to_info("sunny", 1), ("Sunny", "☀️"))
        self.assertEqual(weather._ha_condition_to_info("clear", 0), ("Clear Night", "🌙"))
        self.assertEqual(weather._ha_condition_to_info("custom_mist", 1), ("Custom Mist", "⛅"))

        # Freezing + high rain probability -> winter coat, hat/gloves, rain jacket, boots
        cold_wet = weather._build_outfit_advisor(
            {"temp_f": 28, "feels_like_f": 22, "precip_prob": 50},
            {"temp_f": 34, "precip_prob": 20},
            {"temp_f": 36, "precip_prob": 10},
            50,
        )
        titles = [item["title"] for item in cold_wet]
        self.assertIn("Heavy Winter Coat", titles)
        self.assertIn("Warm Hat & Gloves", titles)
        self.assertIn("Pack Rain Jacket & Umbrella", titles)
        self.assertIn("Waterproof Shoes / Boots", titles)

        # Crisp 40°F dry
        crisp = weather._build_outfit_advisor({"temp_f": 40, "feels_like_f": 40}, {"temp_f": 48}, {"temp_f": 50}, 10)
        self.assertEqual(crisp[0]["title"], "Warm Layered Jacket / Fleece")
        self.assertEqual(crisp[1]["title"], "Sneakers & Dry Gear")

        # Mild 55°F & warm 72°F
        mild = weather._build_outfit_advisor({"temp_f": 55, "feels_like_f": 55}, {}, {"temp_f": 62}, 0)
        self.assertEqual(mild[0]["title"], "Light Jacket or Hoodie")
        warm = weather._build_outfit_advisor({"temp_f": 72, "feels_like_f": 72}, {}, {"temp_f": 80}, 0)
        self.assertEqual(warm[0]["title"], "Short Sleeves / Light Layer")

    async def test_unified_weather_live_cache_offline_fallback_and_handler(self) -> None:
        hass = FakeHomeAssistant(
            states=[
                FakeState("zone.home", "0", {"latitude": 40.7128, "longitude": -74.0060}),
                FakeState(
                    "weather.forecast_home",
                    "cloudy",
                    {"temperature": 41.0, "apparent_temperature": 38.0, "humidity": 70, "wind_speed": 6.0},
                ),
            ]
        )

        # Offline fetch falls back to weather.forecast_home
        with patch.object(weather, "fetch_open_meteo_forecast", AsyncMock(side_effect=RuntimeError("offline"))):
            fb = await weather.async_get_unified_weather(hass)
        self.assertIn("Fallback", fb["station"])
        self.assertEqual(fb["current"]["temp_f"], 41.0)
        self.assertEqual(len(fb["hourly_24h"]), 24)

        # Live fetch succeeds, caches, and serves HTTP handler
        om = sample_open_meteo_payload()
        nws = parse_nws_observation(sample_nws_observation_payload())
        with (
            patch.object(weather, "fetch_open_meteo_forecast", AsyncMock(return_value=om)) as m_om,
            patch.object(weather, "_fetch_nws_station_current", AsyncMock(return_value=nws)),
        ):
            live = await weather.async_get_unified_weather(hass)
            self.assertIn("Open-Meteo", live["station"])
            self.assertEqual(live["current"]["temp_f"], 39.2)

            # Cached call does not re-fetch
            cached = await weather.async_get_unified_weather(hass)
            self.assertIs(cached, live)
            self.assertEqual(m_om.await_count, 1)

            # HTTP handler with force=1 triggers fresh fetch
            resp = await weather.handle_weather_hub(hass, FakeRequest({"cmd": "status", "force": "1"}))
            self.assertEqual(resp.status, 200)
            body = resp.json()
            self.assertTrue(body["ok"])
            self.assertIn("weather", body)
            self.assertEqual(m_om.await_count, 2)


if __name__ == "__main__":
    unittest.main()
