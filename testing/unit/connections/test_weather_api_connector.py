"""Unit tests for home_hub.connections.weather_api."""

from __future__ import annotations

import unittest
from unittest.mock import patch

from home_hub import env_config
from home_hub.connections import weather_api
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse
from unit.fixtures.sample_payloads import sample_nws_observation_payload, sample_open_meteo_payload


class TestWeatherApiConnector(unittest.IsolatedAsyncioTestCase):
    """Covers NWS station current observations and Open-Meteo multi-day forecast fetches."""

    async def test_fetch_nws_station_current_success_non_200_and_error(self) -> None:
        """Verify empty-station short-circuit, required NWS User-Agent header, C->F conversion, and None degradation on error."""
        session = FakeClientSession(
            responses=[
                FakeResponse(status=200, json_data=sample_nws_observation_payload()),
                FakeResponse(status=503, text_data="unavailable"),
                RuntimeError("timeout"),
            ]
        )
        hass = FakeHomeAssistant(clientsession=session)

        # Unconfigured station returns None without making an HTTP call
        with patch.object(env_config, "WEATHER_STATION", ""):
            self.assertIsNone(await weather_api.fetch_nws_station_current(hass))
        self.assertEqual(len(session.calls), 0)

        with patch.object(env_config, "WEATHER_STATION", "KJFK"):
            obs = await weather_api.fetch_nws_station_current(hass)
            self.assertIsNotNone(obs)
            assert obs is not None
            self.assertEqual(obs["temp_f"], 39.2)
            self.assertEqual(session.calls[0]["headers"]["User-Agent"], weather_api.NWS_USER_AGENT)
            self.assertIn("/stations/KJFK/", session.calls[0]["url"])

            self.assertIsNone(await weather_api.fetch_nws_station_current(hass))
            self.assertIsNone(await weather_api.fetch_nws_station_current(hass))

    async def test_fetch_open_meteo_forecast_passes_coordinates_and_units(self) -> None:
        payload = sample_open_meteo_payload()
        session = FakeClientSession(responses=[FakeResponse(status=200, json_data=payload)])
        hass = FakeHomeAssistant(clientsession=session)

        res = await weather_api.fetch_open_meteo_forecast(hass, 40.7128, -74.0060, forecast_days=5)
        self.assertEqual(res["current"]["temperature_2m"], 38.4)
        params = session.calls[0]["params"]
        self.assertEqual(params["latitude"], "40.7128")
        self.assertEqual(params["longitude"], "-74.0060")
        self.assertEqual(params["forecast_days"], "5")
        self.assertEqual(params["temperature_unit"], "fahrenheit")


if __name__ == "__main__":
    unittest.main()
