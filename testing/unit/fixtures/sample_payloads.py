"""Realistic anonymized sample payloads reused across Home Hub unit tests.

All fixture factories return fresh dicts/lists on every call so tests can
safely mutate them without cross-test contamination. All names, addresses,
coordinates, MAC addresses, and LAN IPs are strictly synthetic placeholders.
"""

from __future__ import annotations

from typing import Any


# ---------------------------------------------------------------------------
# Weather Fixtures (Open-Meteo forecast & NWS station observations)
# ---------------------------------------------------------------------------

def sample_open_meteo_payload(base_date: str = "2026-11-25") -> dict[str, Any]:
    """Return a 36-hour hourly + 7-day daily Open-Meteo response (US/Fahrenheit units)."""
    times = [f"{base_date}T{h:02d}:00" for h in range(24)] + [
        f"2026-11-26T{h:02d}:00" for h in range(12)
    ]
    n = len(times)
    return {
        "current": {
            "temperature_2m": 38.4,
            "apparent_temperature": 33.1,
            "relative_humidity_2m": 72,
            "wind_speed_10m": 8.5,
            "wind_gusts_10m": 14.2,
            "is_day": 1,
            "weather_code": 2,
        },
        "hourly": {
            "time": times,
            "temperature_2m": [34.0 + (i % 12) for i in range(n)],
            "apparent_temperature": [30.0 + (i % 12) for i in range(n)],
            "precipitation_probability": [45 if i == 12 else 10 for i in range(n)],
            "weather_code": [61 if i == 12 else 2 for i in range(n)],
            "wind_speed_10m": [7.5 for _ in range(n)],
            "is_day": [1 if 6 <= (i % 24) < 17 else 0 for i in range(n)],
        },
        "daily": {
            "time": [
                base_date,
                "2026-11-26",
                "2026-11-27",
                "2026-11-28",
                "2026-11-29",
                "2026-11-30",
                "2026-12-01",
            ],
            "temperature_2m_max": [48.2, 42.0, 39.5, 41.0, 44.0, 46.0, 45.0],
            "temperature_2m_min": [29.4, 27.1, 24.0, 26.0, 30.0, 31.0, 28.0],
            "precipitation_probability_max": [45, 20, 60, 10, 0, 15, 30],
            "precipitation_sum": [0.15, 0.0, 0.4, 0.0, 0.0, 0.02, 0.1],
            "wind_speed_10m_max": [12.4, 9.0, 15.0, 8.0, 7.0, 10.0, 11.0],
            "weather_code": [61, 1, 71, 0, 2, 3, 61],
            "sunrise": [f"{base_date}T06:58"],
            "sunset": [f"{base_date}T16:26"],
        },
    }


def sample_nws_observation_payload() -> dict[str, Any]:
    """Return a minimal NWS ``observations/latest`` JSON payload (SI metric units: C, km/h)."""
    return {
        "properties": {
            "temperature": {"value": 4.0},
            "windChill": {"value": 0.5},
            "relativeHumidity": {"value": 68.4},
            "windSpeed": {"value": 16.0},
            "windGust": {"value": 24.0},
            "textDescription": "Mostly Cloudy",
        }
    }


# ---------------------------------------------------------------------------
# School Bus Fixtures (Tyler My Ride K-12 students, stops & WKT geometry)
# ---------------------------------------------------------------------------

def sample_myride_students_payload() -> list[dict[str, Any]]:
    """Return two anonymized students sharing run 501, including WKT ``LINESTRING`` segments.

    Exercises leading ``*`` school-name stripping, ``1900-01-01T...`` time-only
    stop timestamps, zero-distance wait steps, and space-split interstate tokens
    (``I-8 90``) normalized by ``home_helpers``.
    """
    return [
        {
            "studentId": 1001,
            "firstName": "StudentA",
            "lastName": "Family",
            "gradeName": "5th",
            "locationName": "*Maple Elementary",
            "runInfo": [
                {
                    "runId": 501,
                    "visibleName": "501 AM",
                    "days": "MTWTF",
                    "runningDays": ["2026-11-25T00:00:00"],
                    "rolloutBusNumber": "42",
                    "rolloutDriverName": "Driver One",
                    "isCurrentRun": True,
                    "effectiveStopsInfo": [
                        {
                            "stopId": 10,
                            "actionType": "Pickup",
                            "stopTime": "1900-01-01T07:59:26",
                            "stopAddress": "100 Main St",
                            "stopLat": 40.7128,
                            "stopLong": -74.0060,
                            "etaMinutes": 4,
                        },
                        {
                            "stopId": 19,
                            "actionType": "Dropoff",
                            "stopTime": "1900-01-01T08:15:00",
                            "locationName": "*Maple Elementary",
                            "stopAddress": "200 Oak Rd",
                            "stopLat": 40.7400,
                            "stopLong": -73.9800,
                        },
                    ],
                    "runDetail": [
                        {
                            "runStopSeq": 0,
                            "stopId": 1,
                            "stopTime": "1900-01-01T07:48:00",
                            "directions": "Head north on Birch Ave",
                            "distance": 1.1,
                            "time": 4.0,
                            "directionGeomLine": "LINESTRING (-74.0100 40.7100, -74.0080 40.7115)",
                        },
                        {
                            "runStopSeq": 1,
                            "stopId": 10,
                            "stopTime": "1900-01-01T07:59:00",
                            "directions": "Wait 2 minutes",
                            "distance": 0.0,
                            "time": 0.0,
                        },
                        {
                            "runStopSeq": 2,
                            "stopId": 12,
                            "stopTime": "1900-01-01T08:02:00",
                            "directions": "Turn right on I-8 90 toward Exit 9A",
                            "distance": 2.4,
                            "time": 9.5,
                            "directionGeomLine": "LINESTRING (-74.0060 40.7128, -73.9800 40.7400)",
                        },
                        {
                            "runStopSeq": 3,
                            "stopId": 19,
                            "stopTime": "1900-01-01T08:15:00",
                            "directions": "Arrive at school",
                            "distance": 0.2,
                            "time": 1.0,
                        },
                    ],
                }
            ],
        },
        {
            "studentId": 1002,
            "firstName": "StudentB",
            "lastName": "Family",
            "gradeName": "3rd",
            "locationName": "*Maple Elementary",
            "runInfo": [
                {"runId": 501, "visibleName": "501 AM"},
            ],
        },
    ]


# ---------------------------------------------------------------------------
# Router Fixtures (ASUS appGet.cgi live + persistent JSON client database)
# ---------------------------------------------------------------------------

def sample_asus_appget_live_and_db() -> tuple[dict[str, Any], dict[str, Any]]:
    """Return paired ``(live_payload, json_db_payload)`` for the ASUS 2-POST appGet flow.

    Covers key merge edge cases:
    - AiMesh node MACs and gateway rows filtered out of end-user client lists.
    - Generic DHCP vendor strings (``dhcpcd-9.4``) enriched from the JSON DB.
    - Clients marked offline in ``get_clientlist`` with ``0.0.0.0`` reconciled
      against online status and nicknames in ``get_clientlist_from_json_database``.
    - Historical offline clients present only in the JSON DB.
    """
    live = {
        "get_cfg_clientlist": [
            {"mac": "60:CF:84:AA:BB:01", "ap2g": "60:cf:84:aa:bb:02"},
        ],
        "get_clientlist": {
            "60:CF:84:AA:BB:01": {"mac": "60:CF:84:AA:BB:01", "ip": "192.168.1.1", "isOnline": "1"},
            "AA:BB:CC:00:00:01": {
                "mac": "AA:BB:CC:00:00:01",
                "ip": "192.168.1.1",
                "isGateway": "1",
                "isOnline": "1",
            },
            "02:AA:BB:CC:DD:01": {
                "mac": "02:AA:BB:CC:DD:01",
                "ip": "192.168.1.95",
                "nickName": "Basement LG TV",
                "name": "LGwebOSTV",
                "vendor": "dhcpcd-9.4",
                "isOnline": "1",
                "isWL": "0",
                "rssi": "-48",
                "amesh_isReClient": "1",
            },
            "B0:4A:39:11:22:33": {
                "mac": "B0:4A:39:11:22:33",
                "ip": "0.0.0.0",
                "name": "Vacuum",
                "vendor": "Roborock",
                "isOnline": "0",
                "isWL": "1",
                "rssi": "0",
            },
        },
    }
    db = {
        "get_clientlist_from_json_database": {
            "02:AA:BB:CC:DD:01": {
                "mac": "02:AA:BB:CC:DD:01",
                "vendor": "LG Electronics",
                "conn_ts": 1700000100,
                "online": "1",
                "wireless": "0",
            },
            "B0:4A:39:11:22:33": {
                "mac": "B0:4A:39:11:22:33",
                "nickName": "Downstairs Roborock",
                "online": "1",
                "wireless": "1",
                "conn_ts": 1700000200,
            },
            "00:07:A6:44:55:66": {
                "mac": "00:07:A6:44:55:66",
                "name": "Kitchen Switch",
                "vendor": "Leviton",
                "online": "0",
                "wireless": "1",
                "conn_ts": 1700000050,
            },
        }
    }
    return live, db
