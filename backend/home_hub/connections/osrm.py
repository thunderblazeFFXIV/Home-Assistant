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
    """Fetch driving polyline, distance (mi), and ETA (min) from OSRM with straight-line fallback.

    Args:
        hass: Active Home Assistant instance used to obtain the pooled HTTP session.
        lat1: Origin latitude in decimal degrees.
        lon1: Origin longitude in decimal degrees.
        lat2: Destination latitude in decimal degrees.
        lon2: Destination longitude in decimal degrees.
        route_cache: Optional mutable cache dict keyed by rounded coordinate pairs.
        timeout: HTTP request timeout in seconds.

    Returns:
        Dict with keys ``geometry`` (list of ``[lat, lon]`` pairs), ``distance_mi`` (float),
        and ``duration_min`` (float).

    Notes:
        Stores successful OSRM results in ``route_cache`` when provided. Falls back to a
        circuity-adjusted haversine estimate if OSRM is unreachable or returns no routes.
    """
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
                        # Convert GeoJSON [lon, lat] vertices into [lat, lon] for Leaflet polylines.
                        latlons = [[float(pt[1]), float(pt[0])] for pt in coords_lonlat if len(pt) >= 2]
                        # Convert OSRM meters -> statute miles and seconds -> minutes.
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

    Args:
        hass: Active Home Assistant instance used to obtain the pooled HTTP session.
        orig_lat: Origin latitude in decimal degrees.
        orig_lon: Origin longitude in decimal degrees.
        dest_lat: Destination latitude in decimal degrees.
        dest_lon: Destination longitude in decimal degrees.
        default_streets: Fallback street name list when OSRM omits step names or fails.
        route_cache: Optional mutable cache dict keyed by rounded coordinate pairs.
        timeout: HTTP request timeout in seconds.

    Returns:
        Tuple ``(route_obj, cache_updated)`` where ``route_obj`` has keys ``geometry``
        (``[[lat, lon], ...]``), ``total_miles`` (float), ``total_minutes`` (float), and
        ``streets`` (list[str]), and ``cache_updated`` indicates whether ``route_cache`` was written.

    Notes:
        Scales passenger-car duration by 1.45x (minimum 4.0 min) to model bus stops. If OSRM
        fails or returns no geometry, synthesizes a 3-point straight polyline without caching it.
    """
    r_key = f"{orig_lat:.4f},{orig_lon:.4f}->{dest_lat:.4f},{dest_lon:.4f}"
    route_obj = route_cache.get(r_key) if isinstance(route_cache, dict) else None
    cache_updated = False
    # Only query OSRM when the cache has no valid non-empty geometry for this corridor.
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
                            # Collect unique non-empty maneuver street names in traversal order.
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
    """Forward geocode a query via Nominatim biased toward ref_lat/ref_lon with global fallback.

    Args:
        hass: Active Home Assistant instance used to obtain the pooled HTTP session.
        query: Free-text place, POI, or street address query.
        ref_lat: Reference latitude used to construct the local bias viewbox.
        ref_lon: Reference longitude used to construct the local bias viewbox.
        timeout: HTTP request timeout in seconds per Nominatim pass.

    Returns:
        Dict with keys ``latitude`` (float), ``longitude`` (float), ``name`` (str), and
        ``address`` (str), or ``None`` if neither pass returns a match.

    Notes:
        Executes up to two requests: first strictly bounded to a +/-1.2 deg box around the
        reference coordinates, then unbounded with the same box as a soft preference. Sends
        ``NOMINATIM_USER_AGENT`` per OpenStreetMap Nominatim usage policy.
    """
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
                # Trim full comma-delimited Nominatim display_name to the first 3 components.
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
    """Reverse geocode lat/lon to a concise street address using Nominatim and an optional cache.

    Args:
        hass: Active Home Assistant instance used to obtain the pooled HTTP session.
        lat_val: Target latitude in decimal degrees.
        lon_val: Target longitude in decimal degrees.
        home_lat: Configured home latitude used for the proximity short-circuit.
        home_lon: Configured home longitude used for the proximity short-circuit.
        geo_cache: Optional mutable cache dict keyed by 4-decimal ``"lat,lon"`` strings.
        timeout: HTTP request timeout in seconds.

    Returns:
        Configured home label when within 0.08 mi of home, a cached or formatted
        ``"<street>, <city>, <state>"`` string, or ``"<lat:.4f>, <lon:.4f>"`` on failure.

    Notes:
        Populates ``geo_cache`` on successful Nominatim lookups. Silently swallows network
        and parsing errors so telemetry callers always receive a displayable string.
    """
    # Short-circuit within ~420 ft of home to avoid Nominatim calls and driveway GPS jitter.
    dist_home_mi = _haversine_miles(lat_val, lon_val, home_lat, home_lon)
    if dist_home_mi <= 0.08:
        from .. import env_config

        return env_config.HOME_ADDRESS_LABEL or "Home"
    # Round to 4 decimals (~11 m) to reuse cached reverse-geocode labels for parked vehicles.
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
                    # Prefer 2-letter US state code from ISO3166-2-lvl4 over full state name.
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
    # Fall back to raw rounded coordinates when Nominatim is unreachable or returns no address parts.
    return f"{lat_val:.4f}, {lon_val:.4f}"
