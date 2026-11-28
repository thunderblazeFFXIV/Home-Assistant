"""Unit tests for home_hub.connections.osrm."""

from __future__ import annotations

import unittest
from unittest.mock import patch

from home_hub import env_config
from home_hub.connections import osrm
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestOsrmConnector(unittest.IsolatedAsyncioTestCase):
    """Covers OSRM driving/bus routing, caching, straight-line fallback, and Nominatim forward/reverse geocoding."""

    async def test_fetch_driving_route_success_cache_and_fallback(self) -> None:
        """Verify GeoJSON [lon, lat]->[lat, lon] conversion, route cache hits, and Haversine straight-line fallback."""
        osrm_json = {
            "routes": [
                {
                    "distance": 4828.032,  # 3.0 miles
                    "duration": 600.0,     # 10.0 min
                    "geometry": {"coordinates": [[-73.96, 42.78], [-73.91, 42.76]]},
                }
            ]
        }
        session = FakeClientSession(responses=[FakeResponse(status=200, json_data=osrm_json)])
        hass = FakeHomeAssistant(clientsession=session)
        cache: dict = {}

        res = await osrm.fetch_driving_route(hass, 42.78, -73.96, 42.76, -73.91, route_cache=cache)
        self.assertEqual(res["distance_mi"], 3.0)
        self.assertEqual(res["duration_min"], 10.0)
        self.assertEqual(res["geometry"], [[42.78, -73.96], [42.76, -73.91]])

        # Second call hits cache
        cached = await osrm.fetch_driving_route(hass, 42.78, -73.96, 42.76, -73.91, route_cache=cache)
        self.assertIs(cached, res)
        self.assertEqual(len(session.calls), 1)

        # Failure falls back to straight-line estimate
        err_session = FakeClientSession(responses=[RuntimeError("offline")])
        fb = await osrm.fetch_driving_route(FakeHomeAssistant(clientsession=err_session), 42.78, -73.96, 42.76, -73.91)
        self.assertEqual(len(fb["geometry"]), 2)
        self.assertGreater(fb["distance_mi"], 0)

    async def test_fetch_bus_fallback_route_and_nominatim_geocoding(self) -> None:
        """Verify adjacent street deduplication, Nominatim bounded=1->bounded=0 fallback, and home-proximity short-circuit."""
        bus_json = {
            "routes": [
                {
                    "distance": 3218.688,
                    "duration": 300.0,
                    "geometry": {"coordinates": [[-73.96, 42.78], [-73.92, 42.76]]},
                    "legs": [{"steps": [{"name": "Kings Rd"}, {"name": "Kings Rd"}, {"name": "Curry Rd"}]}],
                }
            ]
        }
        session = FakeClientSession(
            responses=[
                FakeResponse(status=200, json_data=bus_json),
                FakeResponse(status=200, json_data=[]),  # bounded=1 miss
                FakeResponse(
                    status=200,
                    json_data=[{"lat": "40.7400", "lon": "-73.9800", "name": "Maple Elementary", "display_name": "Maple Elementary, Springfield, NY, USA"}],
                ),
                FakeResponse(
                    status=200,
                    json_data={"address": {"house_number": "200", "road": "Oak Rd", "town": "Springfield", "ISO3166-2-lvl4": "US-NY"}},
                ),
            ]
        )
        hass = FakeHomeAssistant(clientsession=session)
        rcache: dict = {}

        route, updated = await osrm.fetch_bus_fallback_route(
            hass, 42.78, -73.96, 42.76, -73.92, default_streets=["Fallback Rd"], route_cache=rcache
        )
        self.assertTrue(updated)
        self.assertEqual(route["streets"], ["Kings Rd", "Curry Rd"])

        # Forward geocode falls back from bounded=1 to bounded=0
        geo = await osrm.geocode_search_nominatim(hass, "Maple Elementary", ref_lat=40.71, ref_lon=-74.00)
        self.assertEqual(geo["name"], "Maple Elementary")
        self.assertEqual(geo["address"], "Maple Elementary, Springfield, NY")

        # Reverse geocode near home returns home label without HTTP call
        with patch.object(env_config, "HOME_ADDRESS_LABEL", "Home"):
            home_lbl = await osrm.reverse_geocode_nominatim(hass, 42.7884, -73.9627, home_lat=42.7884, home_lon=-73.9627)
        self.assertIn("Home", home_lbl)

        # Reverse geocode away from home populates cache
        gcache: dict = {}
        addr = await osrm.reverse_geocode_nominatim(
            hass, 42.7635, -73.9177, home_lat=42.7884, home_lon=-73.9627, geo_cache=gcache
        )
        self.assertEqual(addr, "200 Oak Rd, Springfield, NY")
        # Cache hit
        self.assertEqual(
            await osrm.reverse_geocode_nominatim(
                hass, 42.7635, -73.9177, home_lat=42.7884, home_lon=-73.9627, geo_cache=gcache
            ),
            addr,
        )


if __name__ == "__main__":
    unittest.main()
