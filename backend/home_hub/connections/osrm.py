"""OSRM driving routing and OpenStreetMap Nominatim geocoding connector.

Provides keyless HTTP access to:
- OSRM v1 driving route API (`router.project-osrm.org/route/v1/driving`) for
  road polylines, distances, ETAs, and turn-by-turn street lists.
- OpenStreetMap Nominatim (`/search` and `/reverse`) for forward and reverse
  geocoding, identifying requests with a custom `User-Agent` per Nominatim's
  usage policy.

All callers degrade gracefully to haversine/coordinate fallbacks if the public
endpoints are slow, rate-limited, or unreachable.
"""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant

from ..shared import _haversine_miles, _pooled_session

OSRM_DRIVING_BASE = "http://router.project-osrm.org/route/v1/driving"
NOMINATIM_SEARCH_URL = "https://nominatim.openstreetmap.org/search"
NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse"
NOMINATIM_USER_AGENT = "HomeAssistantVehicleHub/1.0"


# --- OSRM Routing ---


async def fetch_driving_route(
    hass: HomeAssistant,
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
    *,
    route_cache: dict[str, Any] | None = None,
    timeout: float = 4.5,
) -> dict[str, Any]:
    """Fetch driving polyline, distance (mi), and ETA (min) from OSRM with straight-line fallback."""
    # Round to 4 decimals (~11 m) so minor GPS jitter still hits the route cache.
    rkey = f"{lat1:.4f},{lon1:.4f}->{lat2:.4f},{lon2:.4f}"
    if isinstance(route_cache, dict) and rkey in route_cache and isinstance(route_cache[rkey], dict):
        return route_cache[rkey]
    try:
        async with _pooled_session(hass) as session:
            # OSRM path syntax uses GeoJSON lon,lat ordering rather than lat,lon.
            osrm_url = f"{OSRM_DRIVING_BASE}/{lon1:.6f},{lat1:.6f};{lon2:.6f},{lat2:.6f}"
            params = {"overview": "full", "geometries": "geojson"}
            async with session.get(osrm_url, params=params, timeout=timeout) as r:
                if r.status == 200:
                    rdata = await r.json()
                    routes = rdata.get("routes") or []
                    if routes:
                        r0 = routes[0]
                        coords_lonlat = (r0.get("geometry") or {}).get("coordinates") or []
                        # Convert [lon, lat] -> [lat, lon] for Leaflet
                        latlons = [[float(pt[1]), float(pt[0])] for pt in coords_lonlat if len(pt) >= 2]
                        dist_mi = round(float(r0.get("distance") or 0.0) / 1609.344, 1)
                        dur_min = round(float(r0.get("duration") or 0.0) / 60.0, 1)
                        res_obj = {
                            "geometry": latlons,
                            "distance_mi": dist_mi,
                            "duration_min": dur_min,
                        }
                        if isinstance(route_cache, dict):
                            route_cache[rkey] = res_obj
                        return res_obj
    except Exception:
        pass
    # Fallback applies a 1.22x road circuity factor and ~34 mph average suburban speed.
    straight_mi = round(_haversine_miles(lat1, lon1, lat2, lon2) * 1.22, 1)
    est_min = round(max(1.0, (straight_mi / 34.0) * 60.0), 1)
    return {
        "geometry": [[lat1, lon1], [lat2, lon2]],
        "distance_mi": straight_mi,
        "duration_min": est_min,
    }


async def fetch_bus_fallback_route(
    hass: HomeAssistant,
    orig_lat: float,
    orig_lon: float,
    dest_lat: float,
    dest_lon: float,
    *,
    default_streets: list[str],
    route_cache: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> tuple[dict[str, Any], bool]:
    """Fetch road geometry and turn-by-turn street names from OSRM for school bus fallback routing.

    Returns (route_obj, cache_updated).
    """
    r_key = f"{orig_lat:.4f},{orig_lon:.4f}->{dest_lat:.4f},{dest_lon:.4f}"
    route_obj = route_cache.get(r_key) if isinstance(route_cache, dict) else None
    cache_updated = False
    if not isinstance(route_obj, dict) or not route_obj.get("geometry"):
        try:
            async with _pooled_session(hass) as session:
                osrm_u = f"{OSRM_DRIVING_BASE}/{orig_lon:.6f},{orig_lat:.6f};{dest_lon:.6f},{dest_lat:.6f}"
                async with session.get(
                    osrm_u,
                    params={"overview": "full", "geometries": "geojson", "steps": "true"},
                    timeout=timeout,
                ) as rr:
                    if rr.status == 200:
                        rj = await rr.json()
                        routes_arr = rj.get("routes") or []
                        if routes_arr:
                            r0 = routes_arr[0]
                            raw_coords = (r0.get("geometry") or {}).get("coordinates") or []
                            latlons = [[float(c[1]), float(c[0])] for c in raw_coords if len(c) >= 2]
                            dist_mi = round(float(r0.get("distance") or 2400.0) / 1609.344, 2)
                            # Scale passenger-car ETA by 1.45x (4 min floor) to reflect bus stop-and-go pacing.
                            dur_min = round(max(4.0, (float(r0.get("duration") or 420.0) / 60.0) * 1.45), 1)
                            street_names: list[str] = []
                            for leg in (r0.get("legs") or []):
                                for stp in (leg.get("steps") or []):
                                    nm = str(stp.get("name") or "").strip()
                                    if nm and nm not in street_names:
                                        street_names.append(nm)
                            route_obj = {
                                "geometry": latlons,
                                "total_miles": dist_mi,
                                "total_minutes": dur_min,
                                "streets": street_names or list(default_streets),
                            }
                            if isinstance(route_cache, dict):
                                route_cache[r_key] = route_obj
                                cache_updated = True
        except Exception:
            pass
    if not isinstance(route_obj, dict) or not route_obj.get("geometry"):
        # Insert a synthetic midpoint so route progress interpolation always has >= 3 vertices.
        route_obj = {
            "geometry": [
                [orig_lat, orig_lon],
                [(orig_lat + dest_lat) / 2, (orig_lon + dest_lon) / 2],
                [dest_lat, dest_lon],
            ],
            "total_miles": round(_haversine_miles(orig_lat, orig_lon, dest_lat, dest_lon) * 1.25, 2),
            "total_minutes": 15.0,
            "streets": list(default_streets),
        }
    return route_obj, cache_updated


# --- Nominatim Geocoding ---


async def geocode_search_nominatim(
    hass: HomeAssistant,
    query: str,
    *,
    ref_lat: float,
    ref_lon: float,
    timeout: float = 6.0,
) -> dict[str, Any] | None:
    """Forward geocode a query via Nominatim biased toward ref_lat/ref_lon with global fallback."""
    async with _pooled_session(hass) as session:
        headers = {"User-Agent": NOMINATIM_USER_AGENT}
        # First pass restricts results inside a +/-1.2 deg local box; second pass keeps it as a soft bias.
        viewbox = f"{ref_lon - 1.2},{ref_lat + 1.2},{ref_lon + 1.2},{ref_lat - 1.2}"
        for bounded in ("1", "0"):
            params = {
                "q": query,
                "format": "jsonv2",
                "limit": "5",
                "addressdetails": "1",
                "viewbox": viewbox,
            }
            if bounded == "1":
                params["bounded"] = "1"
            async with session.get(NOMINATIM_SEARCH_URL, params=params, headers=headers, timeout=timeout) as resp:
                hits = await resp.json()
            if isinstance(hits, list) and hits:
                top = hits[0]
                disp = str(top.get("display_name") or query)
                parts = [p.strip() for p in disp.split(",") if p.strip()]
                return {
                    "latitude": float(top["lat"]),
                    "longitude": float(top["lon"]),
                    "name": str(top.get("name") or parts[0] or query),
                    "address": ", ".join(parts[:3]) if len(parts) > 1 else disp,
                }
    return None


async def reverse_geocode_nominatim(
    hass: HomeAssistant,
    lat_val: float,
    lon_val: float,
    *,
    home_lat: float,
    home_lon: float,
    geo_cache: dict[str, Any] | None = None,
    timeout: float = 4.5,
) -> str:
    """Reverse geocode lat/lon to a concise street address using Nominatim and an optional cache."""
    # Short-circuit within ~420 ft of home to avoid Nominatim calls and driveway GPS jitter.
    dist_home_mi = _haversine_miles(lat_val, lon_val, home_lat, home_lon)
    if dist_home_mi <= 0.08:
        from .. import env_config

        return env_config.HOME_ADDRESS_LABEL or "Home"
    key = f"{lat_val:.4f},{lon_val:.4f}"
    if isinstance(geo_cache, dict) and key in geo_cache and geo_cache[key]:
        return str(geo_cache[key])
    try:
        async with _pooled_session(hass) as session:
            headers = {"User-Agent": NOMINATIM_USER_AGENT}
            # zoom=18 requests building/house-number granularity.
            params = {"lat": f"{lat_val:.6f}", "lon": f"{lon_val:.6f}", "format": "jsonv2", "zoom": "18"}
            async with session.get(NOMINATIM_REVERSE_URL, params=params, headers=headers, timeout=timeout) as r:
                if r.status == 200:
                    gdata = await r.json()
                    addr = gdata.get("address") or {}
                    num = str(addr.get("house_number") or "").strip()
                    road = str(addr.get("road") or addr.get("pedestrian") or addr.get("suburb") or "").strip()
                    city = str(
                        addr.get("city") or addr.get("town") or addr.get("village") or addr.get("hamlet") or ""
                    ).strip()
                    state_abbr = (
                        str(addr.get("ISO3166-2-lvl4") or "").replace("US-", "")
                        or str(addr.get("state") or "").strip()
                    )
                    street = f"{num} {road}".strip() if (num or road) else str(gdata.get("name") or "")
                    parts = [p for p in (street, city, state_abbr) if p]
                    if parts:
                        label = ", ".join(parts)
                        if isinstance(geo_cache, dict):
                            geo_cache[key] = label
                        return label
    except Exception:
        pass
    return f"{lat_val:.4f}, {lon_val:.4f}"
