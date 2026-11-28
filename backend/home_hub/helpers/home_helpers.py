"""Pure parsing, sanitization, formatting, and encoding helpers for Home Hub.

Pure, side-effect-free helper module consolidating stateless transformations
across seven domains:
  - Weather (WMO codes, NWS station observations, Open-Meteo forecasts)
  - My Ride K-12 (timestamp normalization, WKT geometry, student/run/SignalR parsers)
  - School Calendar (no-school / recess / delay classification & next school day)
  - Moen Smart Water (temperature normalization, shadow °C->°F, daily usage scaling)
  - Roku / LG webOS / Vizio SmartCast (ECP-2 auth, key encoders, XML/WoL/CEC helpers)
  - Per-User Seasonal Themes (v1->v2 store normalization & birthday auto-theme rules)
  - Gemini Assist Exposure Policy (security exclusions & dynamic entity-group targets)

Strictly stdlib + ``defusedxml`` + ``..env_config`` only (no Home Assistant,
``aiohttp``, connector, or domain imports).
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import re
import time
from typing import Any
from urllib.parse import quote as url_quote
import defusedxml.ElementTree as ET

from .. import env_config

# ---------------------------------------------------------------------------
# Weather (WMO codes, NWS observations, Open-Meteo forecast parsing)
# ---------------------------------------------------------------------------

WMO_CODE_MAP: dict[int, tuple[str, str]] = {
    2: ("Partly Cloudy", "⛅"),
    3: ("Overcast", "☁️"),
    45: ("Morning Fog", "🌫️"),
    48: ("Morning Fog", "🌫️"),
    51: ("Light Drizzle", "🌦️"),
    53: ("Light Drizzle", "🌦️"),
    55: ("Light Drizzle", "🌦️"),
    56: ("Light Drizzle", "🌦️"),
    57: ("Light Drizzle", "🌦️"),
    61: ("Rain Showers", "🌧️"),
    63: ("Rain Showers", "🌧️"),
    65: ("Rain Showers", "🌧️"),
    66: ("Freezing Rain", "🌨️"),
    67: ("Freezing Rain", "🌨️"),
    71: ("Snow Showers", "❄️"),
    73: ("Snow Showers", "❄️"),
    75: ("Snow Showers", "❄️"),
    77: ("Snow Showers", "❄️"),
    80: ("Rain Showers", "🌧️"),
    81: ("Rain Showers", "🌧️"),
    82: ("Rain Showers", "🌧️"),
    85: ("Snow Showers", "❄️"),
    86: ("Snow Showers", "❄️"),
    95: ("Thunderstorm", "⛈️"),
    96: ("Thunderstorm", "⛈️"),
    99: ("Thunderstorm", "⛈️"),
}


def _celsius_to_fahrenheit(val_c: Any) -> float | None:
    """Convert a numeric Celsius reading to Fahrenheit rounded to 1 decimal place."""
    if isinstance(val_c, (int, float)):
        return round(float(val_c) * 9.0 / 5.0 + 32.0, 1)
    return None


def wmo_code_to_info(code: Any, is_day: int = 1) -> tuple[str, str]:
    """Map an Open-Meteo WMO weather interpretation code to (label, emoji) with day/night handling."""
    c = int(code or 0)
    if c == 0:
        return ("Clear Sky" if is_day else "Clear Night", "☀️" if is_day else "🌙")
    if c == 1:
        return ("Mainly Clear", "🌤️" if is_day else "🌙")
    if c in WMO_CODE_MAP:
        return WMO_CODE_MAP[c]
    return ("Partly Sunny", "⛅")


def format_hour_12(hour_24: int) -> str:
    """Format a 24-hour integer (0..23) as a compact 12-hour label (e.g. '12 AM', '3 PM')."""
    h = int(hour_24) % 24
    if h == 0:
        return "12 AM"
    if h < 12:
        return f"{h} AM"
    if h == 12:
        return "12 PM"
    return f"{h - 12} PM"


def parse_nws_observation(raw: Any) -> dict[str, Any] | None:
    """Parse an NWS /stations/<id>/observations/latest GeoJSON response."""
    props = raw.get("properties") if isinstance(raw, dict) else None
    if not isinstance(props, dict):
        return None
    out: dict[str, Any] = {}
    t_c = (props.get("temperature") or {}).get("value")
    if isinstance(t_c, (int, float)):
        out["temp_f"] = _celsius_to_fahrenheit(t_c)
    wc_c = (props.get("windChill") or {}).get("value")
    hi_c = (props.get("heatIndex") or {}).get("value")
    if isinstance(wc_c, (int, float)):
        out["feels_like_f"] = _celsius_to_fahrenheit(wc_c)
    elif isinstance(hi_c, (int, float)):
        out["feels_like_f"] = _celsius_to_fahrenheit(hi_c)
    rh = (props.get("relativeHumidity") or {}).get("value")
    if isinstance(rh, (int, float)):
        out["humidity"] = int(round(float(rh)))
    # NWS wind observations arrive in km/h; convert to mph (1 km/h = 0.621371 mph).
    ws_kmh = (props.get("windSpeed") or {}).get("value")
    if isinstance(ws_kmh, (int, float)):
        out["wind_mph"] = round(float(ws_kmh) * 0.621371, 1)
    wg_kmh = (props.get("windGust") or {}).get("value")
    if isinstance(wg_kmh, (int, float)):
        out["wind_gust_mph"] = round(float(wg_kmh) * 0.621371, 1)
    desc = str(props.get("textDescription") or "").strip()
    if desc:
        out["condition"] = desc
    return out if out else None


def parse_open_meteo_and_nws(
    om: dict[str, Any],
    nws_obs: dict[str, Any] | None,
    *,
    now_dt: datetime.datetime,
    am_pickup_time: str = "7:45 AM",
    pm_dropoff_time: str = "3:08 PM",
) -> dict[str, Any]:
    """Merge Open-Meteo forecast JSON with optional live NWS station observation."""
    cur = om.get("current") or {}
    daily = om.get("daily") or {}
    hourly = om.get("hourly") or {}

    cur_temp = round(float(cur.get("temperature_2m", 45.0)), 1)
    cur_feels = round(float(cur.get("apparent_temperature", cur_temp)), 1)
    cur_hum = int(float(cur.get("relative_humidity_2m", 65)))
    cur_wind = round(float(cur.get("wind_speed_10m", 4.0)), 1)
    cur_gust = round(float(cur.get("wind_gusts_10m", cur_wind)), 1)
    cur_is_day = int(cur.get("is_day", 1))
    cur_cond, cur_icon = wmo_code_to_info(cur.get("weather_code", 0), cur_is_day)

    station_base = env_config.WEATHER_STATION_LABEL or f"NWS ({env_config.WEATHER_STATION})"
    station_label = f"{station_base} + Open-Meteo"
    # Prefer live NWS station readings over Open-Meteo modeled current values when present.
    if isinstance(nws_obs, dict):
        if nws_obs.get("temp_f") is not None:
            cur_temp = float(nws_obs["temp_f"])
        if nws_obs.get("feels_like_f") is not None:
            cur_feels = float(nws_obs["feels_like_f"])
        if nws_obs.get("humidity") is not None:
            cur_hum = int(nws_obs["humidity"])
        if nws_obs.get("wind_mph") is not None:
            cur_wind = float(nws_obs["wind_mph"])
        if nws_obs.get("wind_gust_mph") is not None:
            cur_gust = float(nws_obs["wind_gust_mph"])
        if nws_obs.get("condition"):
            cur_cond = str(nws_obs["condition"])
    else:
        station_label = f"{station_base} + Local Forecast"

    d_max = round(float((daily.get("temperature_2m_max") or [58.0])[0]), 1)
    d_min = round(float((daily.get("temperature_2m_min") or [32.0])[0]), 1)
    d_pop = int(float((daily.get("precipitation_probability_max") or [0])[0]))
    d_precip = round(float((daily.get("precipitation_sum") or [0.0])[0]), 2)
    d_wind_max = round(float((daily.get("wind_speed_10m_max") or [8.0])[0]), 1)
    d_cond, d_icon = wmo_code_to_info((daily.get("weather_code") or [0])[0], 1)
    raw_sunrise = str((daily.get("sunrise") or ["2026-11-19T06:52"])[0]).split("T")[-1]
    raw_sunset = str((daily.get("sunset") or ["2026-11-19T16:31"])[0]).split("T")[-1]

    h_times = hourly.get("time") or []
    h_temps = hourly.get("temperature_2m") or []
    h_feels = hourly.get("apparent_temperature") or []
    h_pops = hourly.get("precipitation_probability") or []
    h_codes = hourly.get("weather_code") or []
    h_winds = hourly.get("wind_speed_10m") or []
    h_is_day = hourly.get("is_day") or []

    def _hour_snapshot(hour_24: int, label: str, time_str: str) -> dict[str, Any]:
        idx_h = min(len(h_temps) - 1, max(0, hour_24)) if h_temps else 0
        t_f = round(float(h_temps[idx_h]), 1) if idx_h < len(h_temps) else cur_temp
        fl_f = round(float(h_feels[idx_h]), 1) if idx_h < len(h_feels) else t_f
        pop_val = int(float(h_pops[idx_h])) if idx_h < len(h_pops) else 0
        w_val = round(float(h_winds[idx_h]), 1) if idx_h < len(h_winds) else cur_wind
        c_txt, c_ic = wmo_code_to_info(h_codes[idx_h] if idx_h < len(h_codes) else 0, 1)
        return {
            "label": label,
            "time": time_str,
            "temp_f": t_f,
            "feels_like_f": fl_f,
            "precip_prob": pop_val,
            "wind_mph": w_val,
            "condition": c_txt,
            "icon": c_ic,
        }

    am_bus_win = _hour_snapshot(7, "Morning Bus Stop", am_pickup_time)
    recess_win = _hour_snapshot(12, "Midday / Recess", "12:00 PM")
    pm_bus_win = _hour_snapshot(15, "Afternoon Drop-Off", pm_dropoff_time)

    # School day timeline: today 6 AM - 6 PM (local timezone)
    hourly_strip: list[dict[str, Any]] = []
    for h_i in range(6, 19):
        if h_i < len(h_temps):
            day_flag = int(h_is_day[h_i]) if h_i < len(h_is_day) else (1 if h_i < 17 else 0)
            c_t, c_ic = wmo_code_to_info(h_codes[h_i] if h_i < len(h_codes) else 0, day_flag)
            hourly_strip.append({
                "hour": h_i,
                "label": format_hour_12(h_i),
                "temp_f": round(float(h_temps[h_i]), 0),
                "precip_prob": int(float(h_pops[h_i])) if h_i < len(h_pops) else 0,
                "icon": c_ic,
                "condition": c_t,
                "is_bus_hour": h_i in (7, 8, 15),
            })

    # Rolling next 24 hours from current local hour
    cur_hour_prefix = now_dt.strftime("%Y-%m-%dT%H:00")
    start_idx = 0
    for idx_t, t_str in enumerate(h_times):
        if str(t_str).startswith(cur_hour_prefix):
            start_idx = idx_t
            break
    else:
        start_idx = min(max(0, now_dt.hour), max(0, len(h_temps) - 1))

    hourly_24h: list[dict[str, Any]] = []
    for off in range(24):
        idx_24 = start_idx + off
        if idx_24 >= len(h_temps):
            break
        iso_val = str(h_times[idx_24]) if idx_24 < len(h_times) else ""
        try:
            h_num = int(iso_val.split("T")[1].split(":")[0]) if "T" in iso_val else ((now_dt.hour + off) % 24)
        except Exception:
            h_num = (now_dt.hour + off) % 24
        day_flag = int(h_is_day[idx_24]) if idx_24 < len(h_is_day) else (1 if 6 <= h_num < 19 else 0)
        c_t, c_ic = wmo_code_to_info(h_codes[idx_24] if idx_24 < len(h_codes) else 0, day_flag)
        hourly_24h.append({
            "iso": iso_val,
            "hour": h_num,
            "label": "Now" if off == 0 else format_hour_12(h_num),
            "temp_f": round(float(h_temps[idx_24]), 0),
            "precip_prob": int(float(h_pops[idx_24])) if idx_24 < len(h_pops) else 0,
            "icon": c_ic,
            "condition": c_t,
        })

    # 7-day outlook
    daily_strip: list[dict[str, Any]] = []
    d_times = daily.get("time") or []
    d_maxs = daily.get("temperature_2m_max") or []
    d_mins = daily.get("temperature_2m_min") or []
    d_codes = daily.get("weather_code") or []
    d_pops = daily.get("precipitation_probability_max") or []
    for di in range(min(7, len(d_times))):
        dt_str = str(d_times[di])
        try:
            dt_obj = datetime.date.fromisoformat(dt_str)
            day_name = "Today" if di == 0 else ("Tomorrow" if di == 1 else dt_obj.strftime("%a %m/%d"))
        except Exception:
            day_name = dt_str
        dc_txt, dc_ic = wmo_code_to_info(d_codes[di] if di < len(d_codes) else 0, 1)
        daily_strip.append({
            "date": dt_str,
            "day_name": day_name,
            "high_f": round(float(d_maxs[di]), 0) if di < len(d_maxs) else d_max,
            "low_f": round(float(d_mins[di]), 0) if di < len(d_mins) else d_min,
            "precip_prob": int(float(d_pops[di])) if di < len(d_pops) else 0,
            "condition": dc_txt,
            "icon": dc_ic,
        })

    return {
        "station": station_label,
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
            "high_f": d_max,
            "low_f": d_min,
            "precip_prob_max": d_pop,
            "precip_in": d_precip,
            "wind_max_mph": d_wind_max,
            "condition": d_cond,
            "icon": d_icon,
            "sunrise": raw_sunrise,
            "sunset": raw_sunset,
        },
        "school_windows": {
            "morning_bus": am_bus_win,
            "recess": recess_win,
            "afternoon_bus": pm_bus_win,
        },
        "hourly": hourly_strip,
        "hourly_24h": hourly_24h,
        "daily": daily_strip,
    }


# ---------------------------------------------------------------------------
# My Ride K-12 (Payload lookup, timestamp parsing, WKT geometry, SignalR events)
# ---------------------------------------------------------------------------


def myride_get_field(obj: Any, key: str, default: Any = None) -> Any:
    """Case-insensitive camelCase / PascalCase lookup for My Ride K-12 payloads."""
    if not isinstance(obj, dict) or not key:
        return default
    if key in obj:
        return obj[key]
    camel = key[0].lower() + key[1:]
    if camel in obj:
        return obj[camel]
    pascal = key[0].upper() + key[1:]
    if pascal in obj:
        return obj[pascal]
    return default


def parse_myride_dt_ny(iso_val: Any, ny_tz: Any, ny_now: Any) -> tuple[Any | None, str, int | None]:
    """Parse a My Ride K-12 ISO timestamp into (aware NY datetime, '7:59 AM', mins_of_day).

    Note: Tyler's /api/student stopTime uses year 1900 in local school time ('1900-01-01T07:59:26'),
    whereas SignalR NewETA sends today's real date in UTC without a 'Z' suffix ('2026-11-24T13:01:31').
    """
    s = str(iso_val or "").strip()
    if not s:
        return None, "", None
    try:
        s_norm = s.replace("Z", "+00:00")
        dt_obj = datetime.datetime.fromisoformat(s_norm)
        if dt_obj.tzinfo is not None:
            dt_ny = dt_obj.astimezone(ny_tz)
        elif dt_obj.year <= 1905:
            # 1900-01-01 schedule template timestamps are already local school time
            dt_ny = datetime.datetime(
                ny_now.year,
                ny_now.month,
                ny_now.day,
                dt_obj.hour,
                dt_obj.minute,
                dt_obj.second,
                dt_obj.microsecond,
                tzinfo=ny_tz,
            )
        else:
            # Real-date naive timestamps from Tyler SignalR NewETA / NewLocation are UTC
            dt_ny = dt_obj.replace(tzinfo=datetime.timezone.utc).astimezone(ny_tz)
        total_m = dt_ny.hour * 60 + dt_ny.minute
        hh_r = (total_m // 60) % 24
        mm_r = total_m % 60
        ampm = "PM" if hh_r >= 12 else "AM"
        hh_12 = hh_r % 12 or 12
        return dt_ny, f"{hh_12}:{mm_r:02d} {ampm}", total_m
    except Exception:
        pass
    # Fallback HH:MM(:SS) parser
    t_part = s.split("T", 1)[1] if "T" in s else s
    parts = t_part.split(":")
    if len(parts) >= 2:
        try:
            hh = int(parts[0])
            mm = int(parts[1])
            ss = float(re.sub(r"[^0-9.]", "", parts[2])) if len(parts) >= 3 else 0.0
            dt_ny = datetime.datetime(
                ny_now.year,
                ny_now.month,
                ny_now.day,
                hh % 24,
                mm % 60,
                int(ss) % 60,
                tzinfo=ny_tz,
            )
            total_m = hh * 60 + mm
            hh_r = (total_m // 60) % 24
            mm_r = total_m % 60
            ampm = "PM" if hh_r >= 12 else "AM"
            hh_12 = hh_r % 12 or 12
            return dt_ny, f"{hh_12}:{mm_r:02d} {ampm}", total_m
        except Exception:
            pass
    return None, "", None


def fmt_myride_time(iso_val: Any) -> tuple[str, int]:
    """Convert My Ride K-12 stopTime ('1900-01-01T07:59:26.18') to ('7:59 AM', 479)."""
    s = str(iso_val or "").strip()
    if "T" in s:
        s = s.split("T", 1)[1]
    parts = s.split(":")
    if len(parts) >= 2:
        try:
            hh = int(parts[0])
            mm = int(parts[1])
            ss = float(parts[2]) if len(parts) >= 3 else 0.0
            total_m = hh * 60 + mm + (1 if ss >= 30.0 else 0)
            hh_r = (total_m // 60) % 24
            mm_r = total_m % 60
            ampm = "PM" if hh_r >= 12 else "AM"
            hh_12 = hh_r % 12 or 12
            return f"{hh_12}:{mm_r:02d} {ampm}", total_m
        except Exception:
            pass
    return "8:00 AM", 480


def parse_wkt_linestring(wkt_str: Any) -> list[list[float]]:
    """Parse WKT 'LINESTRING (-73.9176933 42.7635018, ...)' into [[lat, lon], ...]."""
    s = str(wkt_str or "").strip()
    if "LINESTRING" not in s.upper() or "(" not in s or ")" not in s:
        return []
    inner = s[s.find("(") + 1 : s.rfind(")")]
    pts: list[list[float]] = []
    for pair in inner.split(","):
        toks = pair.strip().split()
        if len(toks) >= 2:
            try:
                # WKT coordinates are ordered "lon lat"; swap to Leaflet/slippy-map [lat, lon] and drop near-duplicates.
                lon_v = float(toks[0])
                lat_v = float(toks[1])
                if not pts or abs(pts[-1][0] - lat_v) > 1e-6 or abs(pts[-1][1] - lon_v) > 1e-6:
                    pts.append([lat_v, lon_v])
            except Exception:
                pass
    return pts


def extract_run_leg(details: list[dict[str, Any]], seq_start: int, seq_end: int) -> dict[str, Any]:
    """Extract route geometry, distance, wait time, street spans, and street names from My Ride K-12 runDetail."""
    geom: list[list[float]] = []
    streets: list[str] = []
    street_spans: list[list[Any]] = []
    dist_mi = 0.0
    dur_min = 0.0
    wait_min = 0.0
    first_time_iso = ""
    for rd in details:
        if not isinstance(rd, dict):
            continue
        seq_v = int(rd.get("runStopSeq") or 0)
        if seq_v < seq_start or seq_v >= seq_end:
            continue
        if not first_time_iso and rd.get("stopTime"):
            first_time_iso = str(rd.get("stopTime"))
        d_txt = str(rd.get("directions") or "").strip()
        # Separate dwell/wait steps from active driving time and distance.
        w_m = re.match(r"^Wait\s+(\d+(?:\.\d+)?)\s+minutes", d_txt, re.IGNORECASE)
        if w_m:
            try:
                wait_min += float(w_m.group(1))
            except Exception:
                pass
        else:
            try:
                dist_mi += float(rd.get("distance") or 0.0)
                dur_min += float(rd.get("time") or 0.0)
            except Exception:
                pass
        # Reverse-scan trailing ASCII words/punctuation to isolate the street clause in linear time (avoids regex backtracking).
        st_clean = ""
        tail_idx = len(d_txt)
        while tail_idx > 0 and (
            (d_txt[tail_idx - 1].isascii() and d_txt[tail_idx - 1].isalnum())
            or d_txt[tail_idx - 1] in " \t\r\n\f\v.-"
        ):
            tail_idx -= 1
        d_tail = d_txt[tail_idx:]
        st_m = re.search(r"(?:stay on|on|toward)\s+(\S)", d_tail, re.IGNORECASE)
        if st_m:
            st_raw = d_tail[st_m.start(1) :].strip()
            # Normalize vendor turn-by-turn highway/street formatting quirks.
            st_clean = (
                st_raw.title()
                .replace("I-8 90", "I-890")
                .replace("Interstate 8 90", "I-890")
                .replace("Interstate 890", "I-890")
                .replace("Obrien", "O'Brien")
            )
            idx_toward = st_clean.lower().find(" toward ")
            if idx_toward != -1:
                st_clean = st_clean[:idx_toward].strip()
            if "exit 9a" in st_clean.lower():
                st_clean = "I-890 Exit 9A"
            elif "i-890" in st_clean.lower():
                st_clean = "I-890"
            elif st_clean.lower().startswith("ramp") or "traffic circle" in st_clean.lower():
                st_clean = ""
            if st_clean and st_clean.lower() not in ("the right", "the left", "ramp") and st_clean not in streets:
                streets.append(st_clean)
        seg_start_idx = len(geom)
        seg_pts = parse_wkt_linestring(rd.get("directionGeomLine"))
        for pt in seg_pts:
            if not geom or abs(geom[-1][0] - pt[0]) > 1e-6 or abs(geom[-1][1] - pt[1]) > 1e-6:
                geom.append(pt)
        if st_clean and st_clean.lower() not in ("the right", "the left", "ramp") and len(geom) > seg_start_idx:
            if not street_spans or street_spans[-1][1] != st_clean:
                street_spans.append([seg_start_idx, st_clean])
    start_t_str, start_t_mins = fmt_myride_time(first_time_iso) if first_time_iso else ("", 0)
    return {
        "geometry": geom,
        "streets": streets,
        "street_spans": street_spans,
        "total_miles": round(max(0.2, dist_mi), 2),
        "total_minutes": round(max(2.0, dur_min), 1),
        "wait_minutes": int(round(wait_min)),
        "start_time": start_t_str,
        "start_mins": start_t_mins,
    }


def parse_students_and_runs_payload(
    s_data: Any,
    *,
    home_lat: float | None = None,
    home_lon: float | None = None,
    cfg: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[int, dict[str, Any]]]:
    """Parse raw /api/student JSON into (students_found, students_summary, parsed_runs_by_id)."""
    eff_home_lat = env_config.HOME_LAT if home_lat is None else home_lat
    eff_home_lon = env_config.HOME_LON if home_lon is None else home_lon
    cfg_ref = cfg if isinstance(cfg, dict) else {}

    students_found: list[dict[str, Any]] = []
    parsed_runs_by_id: dict[int, dict[str, Any]] = {}
    students_summary: list[dict[str, Any]] = []

    if not isinstance(s_data, list) or not s_data:
        return students_found, students_summary, parsed_runs_by_id

    students_found = s_data
    for idx_st, st_obj in enumerate(s_data):
        if not isinstance(st_obj, dict):
            continue
        st_first = str(st_obj.get("firstName") or st_obj.get("name") or "").strip()
        st_last = str(st_obj.get("lastName") or "").strip()
        st_grade = str(st_obj.get("gradeName") or st_obj.get("grade") or "").strip()
        st_school_raw = (
            str(st_obj.get("locationName") or st_obj.get("schoolName") or "")
            .strip()
            .lstrip("*")
            .strip()
        )
        if st_first and idx_st < 2:
            cfg_ref[f"kid{idx_st + 1}_name"] = st_first
        if st_grade and idx_st < 2:
            cfg_ref[f"kid{idx_st + 1}_grade"] = st_grade
        if st_school_raw:
            cfg_ref["school_name"] = st_school_raw
        students_summary.append({
            "student_id": st_obj.get("studentId"),
            "first_name": st_first,
            "last_name": st_last,
            "grade": st_grade,
            "school": cfg_ref.get("school_name", "Local School"),
        })

        runs_arr = (
            st_obj.get("runInfo")
            or st_obj.get("RunInfo")
            or st_obj.get("runs")
            or st_obj.get("Runs")
            or []
        )
        if not isinstance(runs_arr, list):
            continue
        for r_item in runs_arr:
            if not isinstance(r_item, dict):
                continue
            r_id = int(r_item.get("runId") or 0)
            if r_id in parsed_runs_by_id:
                if st_first and st_first not in parsed_runs_by_id[r_id]["students"]:
                    parsed_runs_by_id[r_id]["students"].append(st_first)
                continue

            r_name = str(r_item.get("visibleName") or r_item.get("runName") or "").strip()
            r_days = str(r_item.get("days") or "").strip()
            r_running_days = [str(d)[:10] for d in (r_item.get("runningDays") or []) if d]
            raw_bus = str(
                r_item.get("rolloutBusNumber")
                or r_item.get("activeVehicle")
                or r_item.get("assetUniqueId")
                or r_item.get("busNumber")
                or ""
            ).strip()
            b_num = (
                f"Bus {raw_bus}"
                if raw_bus and not raw_bus.lower().startswith("bus")
                else (raw_bus or "Bus")
            )
            drv_name = str(
                r_item.get("rolloutDriverName") or r_item.get("driverName") or ""
            ).strip()
            is_cur = bool(r_item.get("isCurrentRun"))

            stops_info = r_item.get("effectiveStopsInfo") or r_item.get("stopsInfo") or []
            pickup_stop: dict[str, Any] = {}
            dropoff_stop: dict[str, Any] = {}
            if isinstance(stops_info, list):
                for si in stops_info:
                    if not isinstance(si, dict):
                        continue
                    act = str(si.get("actionType") or "").strip().lower()
                    if act == "pickup" and not pickup_stop:
                        pickup_stop = si
                    elif act == "dropoff" and not dropoff_stop:
                        dropoff_stop = si
                if not pickup_stop and len(stops_info) >= 1 and isinstance(stops_info[0], dict):
                    pickup_stop = stops_info[0]
                if not dropoff_stop and len(stops_info) >= 2 and isinstance(stops_info[1], dict):
                    dropoff_stop = stops_info[1]

            # Check if an alternate stop is selected in My Ride K-12
            sel_stop_id = r_item.get("selectedStopId")
            alt_stops = r_item.get("alternateStops")
            if sel_stop_id and isinstance(alt_stops, list):
                for alt_s in alt_stops:
                    if isinstance(alt_s, dict) and alt_s.get("stopId") == sel_stop_id:
                        act_alt = str(alt_s.get("actionType") or "").strip().lower()
                        if act_alt == "pickup":
                            pickup_stop = alt_s
                        else:
                            dropoff_stop = alt_s

            p_sched_str, p_sched_mins = fmt_myride_time(pickup_stop.get("stopTime"))
            d_sched_str, d_sched_mins = fmt_myride_time(dropoff_stop.get("stopTime"))
            p_time_str, p_mins = fmt_myride_time(
                pickup_stop.get("stopTimeShifted") or pickup_stop.get("stopTime")
            )
            d_time_str, d_mins = fmt_myride_time(
                dropoff_stop.get("stopTimeShifted") or dropoff_stop.get("stopTime")
            )
            p_stop_id = int(pickup_stop.get("stopId") or 0)
            d_stop_id = int(dropoff_stop.get("stopId") or 0)

            d_loc = str(dropoff_stop.get("locationName") or "").strip().lstrip("*")
            d_addr = str(
                dropoff_stop.get("stopAddress") or dropoff_stop.get("visibleStopName") or ""
            ).strip()

            # Infer AM vs PM run direction from run title, destination hints, or pre-noon pickup (< 720 min).
            school_hint = str(cfg_ref.get("school_name") or "").strip().lower()
            school_addr_hint = str(cfg_ref.get("school_address") or "").strip().lower()[:12]
            is_am_run = (
                ("am" in r_name.lower())
                or (bool(school_hint) and school_hint.split()[0] in d_loc.lower())
                or (bool(school_addr_hint) and school_addr_hint in d_addr.lower())
                or (p_mins < 720)
            )
            direction = "am" if is_am_run else "pm"
            student_stop = pickup_stop if is_am_run else dropoff_stop
            school_stop = dropoff_stop if is_am_run else pickup_stop

            st_stop_addr = str(
                student_stop.get("stopAddress") or student_stop.get("visibleStopName") or ""
            ).strip()
            st_stop_full = str(student_stop.get("stopAddressFull") or st_stop_addr).strip()
            st_stop_lat = float(
                student_stop.get("stopLat") or student_stop.get("stopLatitude") or eff_home_lat
            )
            st_stop_lon = float(
                student_stop.get("stopLong") or student_stop.get("stopLongitude") or eff_home_lon
            )
            st_stop_id = int(student_stop.get("stopId") or 0)
            st_stop_eta = int(float(student_stop.get("etaMinutes") or 0))

            sch_stop_lat = float(
                school_stop.get("stopLat") or school_stop.get("stopLatitude") or env_config.SCHOOL_LAT
            )
            sch_stop_lon = float(
                school_stop.get("stopLong") or school_stop.get("stopLongitude") or env_config.SCHOOL_LON
            )
            sch_stop_id = int(school_stop.get("stopId") or 19)
            cfg_ref["school_lat"] = sch_stop_lat
            cfg_ref["school_lon"] = sch_stop_lon

            r_details = r_item.get("runDetail") or []
            p_seq = 0
            d_seq = 1
            max_seq = 0
            if isinstance(r_details, list) and r_details:
                p_matches = [
                    int(x.get("runStopSeq") or 0)
                    for x in r_details
                    if isinstance(x, dict)
                    and int(x.get("stopId") or -1) == int(pickup_stop.get("stopId") or -2)
                ]
                d_matches = [
                    int(x.get("runStopSeq") or 0)
                    for x in r_details
                    if isinstance(x, dict)
                    and int(x.get("stopId") or -1) == int(dropoff_stop.get("stopId") or -2)
                ]
                max_seq = max(int(x.get("runStopSeq") or 0) for x in r_details if isinstance(x, dict)) + 1
                p_seq = p_matches[0] if p_matches else 0
                d_seq = d_matches[0] if d_matches else max_seq

            ride_leg = (
                extract_run_leg(r_details, p_seq, d_seq)
                if isinstance(r_details, list) and r_details
                else {}
            )
            approach_leg = (
                extract_run_leg(r_details, 0, p_seq)
                if (is_am_run and p_seq > 0 and isinstance(r_details, list))
                else {}
            )

            parsed_runs_by_id[r_id] = {
                "run_id": r_id,
                "run_name": r_name,
                "direction": direction,
                "days": r_days,
                "running_days": r_running_days,
                "bus_number": b_num,
                "raw_bus": raw_bus,
                "driver_name": drv_name,
                "is_current_run": is_cur,
                "students": [st_first] if st_first else [],
                "pickup_time": p_time_str,
                "pickup_mins": p_mins,
                "scheduled_pickup_time": p_sched_str,
                "scheduled_pickup_mins": p_sched_mins,
                "pickup_stop_id": p_stop_id,
                "dropoff_time": d_time_str,
                "dropoff_mins": d_mins,
                "scheduled_dropoff_time": d_sched_str,
                "scheduled_dropoff_mins": d_sched_mins,
                "dropoff_stop_id": d_stop_id,
                "stop_id": st_stop_id,
                "stop_address": st_stop_addr,
                "stop_address_full": st_stop_full,
                "stop_lat": st_stop_lat,
                "stop_lon": st_stop_lon,
                "stop_eta_minutes": st_stop_eta,
                "school_stop_id": sch_stop_id,
                "school_lat": sch_stop_lat,
                "school_lon": sch_stop_lon,
                "ride_geometry": ride_leg.get("geometry") or [],
                "ride_streets": ride_leg.get("streets") or [],
                "ride_street_spans": ride_leg.get("street_spans") or [],
                "ride_miles": ride_leg.get("total_miles") or 3.8,
                "ride_minutes": ride_leg.get("total_minutes") or 16.0,
                "wait_minutes": ride_leg.get("wait_minutes") or 0,
                "approach_geometry": approach_leg.get("geometry") or [],
                "approach_streets": approach_leg.get("streets") or [],
                "approach_street_spans": approach_leg.get("street_spans") or [],
                "approach_miles": approach_leg.get("total_miles") or 1.6,
                "approach_start_time": approach_leg.get("start_time") or "7:48 AM",
                "approach_start_mins": approach_leg.get("start_mins") or 468,
            }

    return students_found, students_summary, parsed_runs_by_id


def parse_bus_telemetry_payload(b_data: Any, *, now_ts: float | None = None) -> dict[str, dict[str, Any]]:
    """Parse /api/bus REST fallback payload into {vehicle_id: telemetry_record}."""
    records: dict[str, dict[str, Any]] = {}
    ts_val = time.time() if now_ts is None else now_ts
    bus_list = b_data if isinstance(b_data, list) else ([b_data] if isinstance(b_data, dict) else [])
    for b_item in bus_list:
        if not isinstance(b_item, dict):
            continue
        veh_id = str(
            myride_get_field(b_item, "assetUniqueId") or myride_get_field(b_item, "vehicleId") or ""
        ).strip()
        v_lat = myride_get_field(b_item, "latitude") or b_item.get("y")
        v_lon = myride_get_field(b_item, "longitude") or b_item.get("x")
        if veh_id and v_lat is not None and v_lon is not None:
            records[veh_id] = {
                "vehicle_id": veh_id,
                "latitude": float(v_lat),
                "longitude": float(v_lon),
                "speed_mph": round(float(myride_get_field(b_item, "speed") or 0.0), 1),
                "heading": (
                    float(myride_get_field(b_item, "heading"))
                    if myride_get_field(b_item, "heading") is not None
                    else None
                ),
                "visible_run_name": str(myride_get_field(b_item, "visibleRunName") or "").strip(),
                "location_address": str(myride_get_field(b_item, "locationAddress") or "").strip(),
                "log_time": str(myride_get_field(b_item, "logTime") or "").strip(),
                "log_ts": ts_val,
                "received_at": ts_val,
            }
    return records


def parse_new_location_event(
    payload: dict[str, Any],
    ny_tz: Any,
    now_ny_ev: Any,
    now_ep: float,
) -> dict[str, Any] | None:
    """Parse a SignalR NewLocation invocation payload into a normalized bus GPS record."""
    veh_id = str(
        myride_get_field(payload, "assetUniqueId")
        or myride_get_field(payload, "vehicleId")
        or myride_get_field(payload, "busNumber")
        or ""
    ).strip()
    lat_v = myride_get_field(payload, "latitude")
    lon_v = myride_get_field(payload, "longitude")
    if not veh_id or lat_v is None or lon_v is None:
        return None
    try:
        lat_f = float(lat_v)
        lon_f = float(lon_v)
    except Exception:
        return None

    spd_raw = myride_get_field(payload, "speed")
    hdg_raw = myride_get_field(payload, "heading")
    log_t_raw = str(myride_get_field(payload, "logTime") or "").strip()
    vis_run = str(
        myride_get_field(payload, "visibleRunName") or myride_get_field(payload, "runName") or ""
    ).strip()
    addr_raw = str(
        myride_get_field(payload, "locationAddress") or myride_get_field(payload, "address") or ""
    ).strip()
    log_dt, _, _ = parse_myride_dt_ny(log_t_raw, ny_tz, now_ny_ev)
    log_ts = log_dt.timestamp() if log_dt is not None else now_ep
    return {
        "vehicle_id": veh_id,
        "latitude": lat_f,
        "longitude": lon_f,
        "speed_mph": round(float(spd_raw), 1) if spd_raw is not None else 0.0,
        "heading": float(hdg_raw) if hdg_raw is not None else None,
        "visible_run_name": vis_run,
        "location_address": addr_raw,
        "log_time": log_t_raw,
        "log_ts": log_ts,
        "received_at": now_ep,
        "date_iso": now_ny_ev.strftime("%Y-%m-%d"),
    }


def parse_new_eta_event(
    payload: dict[str, Any],
    ny_tz: Any,
    now_ny_ev: Any,
    now_ep: float,
) -> dict[str, Any] | None:
    """Parse a SignalR NewETA invocation payload into a normalized ETA record."""
    r_id_raw = myride_get_field(payload, "runId")
    s_id_raw = myride_get_field(payload, "stopId")
    eta_raw = myride_get_field(payload, "eta")
    plan_raw = myride_get_field(payload, "plannedTime") or myride_get_field(payload, "plannedStopTime")
    eta_status_raw = myride_get_field(payload, "etaStatus")
    if r_id_raw is None or s_id_raw is None or not eta_raw:
        return None
    try:
        r_id_i = int(r_id_raw)
        s_id_i = int(s_id_raw)
    except Exception:
        return None

    eta_dt, eta_str, eta_mins = parse_myride_dt_ny(eta_raw, ny_tz, now_ny_ev)
    plan_dt, plan_str, plan_mins = (
        parse_myride_dt_ny(plan_raw, ny_tz, now_ny_ev) if plan_raw else (None, "", None)
    )
    delay_m = (eta_mins - plan_mins) if (eta_mins is not None and plan_mins is not None) else None
    return {
        "run_id": r_id_i,
        "stop_id": s_id_i,
        "eta_iso": str(eta_raw),
        "eta_ts": eta_dt.timestamp() if eta_dt is not None else None,
        "eta_time_str": eta_str,
        "eta_mins": eta_mins,
        "planned_iso": str(plan_raw or ""),
        "planned_time_str": plan_str,
        "planned_mins": plan_mins,
        "delay_min": delay_m,
        "eta_status": eta_status_raw,
        "received_at": now_ep,
        "date_iso": now_ny_ev.strftime("%Y-%m-%d"),
    }


# ---------------------------------------------------------------------------
# School Calendar (No-School Day / Recess / Holiday & Next School Day logic)
# ---------------------------------------------------------------------------

SCHOOL_CALENDAR_IDS: tuple[str, ...] = (
    "calendar.school",
)

# Explicit last-minute closures (e.g. Snow Day / No School) honored on either School or Family calendar
NO_SCHOOL_CLOSURE_KEYWORDS: tuple[str, ...] = (
    "no school",
    "school closed",
    "schools closed",
    "snow day",
    "weather closing",
    "emergency closing",
    "no bus",
)

# Scheduled breaks, recesses, holidays & conference days honored strictly on calendar.school
NO_SCHOOL_SCHOOL_CAL_KEYWORDS: tuple[str, ...] = (
    "no classes",
    "school recess",
    "school break",
    "school vacation",
    "superintendent's conference",
    "superintendent conference",
    "supt conference",
    "conference day",
    "spring break",
    "winter break",
    "mid-winter break",
    "midwinter break",
    "holiday break",
    "thanksgiving break",
    "thanksgiving recess",
    "winter recess",
    "spring recess",
    "mid-winter recess",
    "midwinter recess",
    "staff development",
    "teacher workday",
    "in-service",
    "day off",
    "thanksgiving",
    "christmas",
    "new year's day",
    "new years day",
    "memorial day",
    "labor day",
    "martin luther king",
    "mlk day",
    "presidents' day",
    "presidents day",
    "juneteenth",
    "veterans day",
    "veterans' day",
    "columbus day",
    "indigenous peoples",
    "good friday",
    "lunar new year",
    "rosh hashanah",
    "yom kippur",
    "diwali",
    "eid al-fitr",
    "eid al-adha",
    "election day",
    "superintendent",
)

NO_SCHOOL_SCHOOL_CAL_ALLDAY_KEYWORDS: tuple[str, ...] = (
    "recess",
    "vacation",
    "break",
    "closed",
)

SPECIAL_SCHOOL_SCHEDULE_KEYWORDS: tuple[str, ...] = (
    "half day",
    "1/2 day",
    "early dismissal",
    "early release",
    "2-hour delay",
    "2 hour delay",
    "two hour delay",
    "1-hour delay",
    "1 hour delay",
    "delay",
)


def _extract_cal_value(raw_val: Any) -> str:
    """Extract an ISO date or dateTime string from an HA/Google calendar event boundary."""
    if isinstance(raw_val, dict):
        return str(raw_val.get("dateTime") or raw_val.get("date") or "").strip()
    return str(raw_val or "").strip()


def expand_calendar_event_dates(ev: dict[str, Any], ny_tz: Any) -> tuple[list[datetime.date], bool]:
    """Expand a Home Assistant calendar event dict into (covered local dates, is_all_day)."""
    st_raw = _extract_cal_value(ev.get("start"))
    en_raw = _extract_cal_value(ev.get("end"))
    if not st_raw:
        return [], False

    # All-day date-only format: 'YYYY-MM-DD' (end date is exclusive in iCalendar/HA)
    if "T" not in st_raw and len(st_raw) >= 10:
        try:
            s_d = datetime.date.fromisoformat(st_raw[:10])
        except ValueError:
            return [], False
        e_d = s_d + datetime.timedelta(days=1)
        if en_raw and len(en_raw) >= 10:
            try:
                parsed_e = datetime.date.fromisoformat(en_raw[:10])
                if parsed_e > s_d:
                    e_d = parsed_e
            except ValueError:
                pass
        # Cap expansion at 60 days to guard against malformed multi-year spans.
        span = min(60, max(1, (e_d - s_d).days))
        return [s_d + datetime.timedelta(days=i) for i in range(span)], True

    # Timed ISO datetime format
    try:
        st_dt = datetime.datetime.fromisoformat(st_raw.replace("Z", "+00:00"))
        st_ny = st_dt.astimezone(ny_tz) if st_dt.tzinfo is not None else st_dt.replace(tzinfo=ny_tz)
    except ValueError:
        return [], False

    en_ny = st_ny
    if en_raw:
        try:
            en_dt = datetime.datetime.fromisoformat(en_raw.replace("Z", "+00:00"))
            en_ny = en_dt.astimezone(ny_tz) if en_dt.tzinfo is not None else en_dt.replace(tzinfo=ny_tz)
        except ValueError:
            en_ny = st_ny

    s_d = st_ny.date()
    if en_ny > st_ny:
        # Subtract 1 second so an end time of 00:00:00 on the next day stays on the previous day
        e_d = (en_ny - datetime.timedelta(seconds=1)).date()
        is_all_day = (en_ny - st_ny).total_seconds() >= 20 * 3600
    else:
        e_d = s_d
        is_all_day = False

    span = min(60, max(1, (e_d - s_d).days + 1))
    return [s_d + datetime.timedelta(days=i) for i in range(span)], is_all_day


def is_no_school_calendar_event(
    calendar_id: str,
    summary: str,
    is_all_day: bool = True,
    *,
    school_calendar_id: str = "calendar.school",
    primary_calendar_id: str = "",
) -> bool:
    """Return True if a calendar event indicates school is not in session.

    Authoritative source is ``school_calendar_id`` (default ``calendar.school`` — recesses,
    holidays, breaks, conference days, snow days). Any other non-holiday family calendar
    (or ``primary_calendar_id``) only triggers on explicit closure entries (e.g. Snow Day /
    No School). ``calendar.holidays_in_united_states`` never triggers no-school status.
    """
    low = str(summary or "").strip().lower()
    if not low:
        return False
    cid = str(calendar_id or "").strip().lower()
    sc_id = str(school_calendar_id or "calendar.school").strip().lower()
    pc_id = str(primary_calendar_id or "").strip().lower()
    if cid == sc_id:
        if any(kw in low for kw in NO_SCHOOL_CLOSURE_KEYWORDS):
            return True
        if any(kw in low for kw in NO_SCHOOL_SCHOOL_CAL_KEYWORDS):
            return True
        if is_all_day and any(kw in low for kw in NO_SCHOOL_SCHOOL_CAL_ALLDAY_KEYWORDS):
            return True
        return False
    if cid == "calendar.holidays_in_united_states":
        return False
    if pc_id and cid == pc_id:
        return any(kw in low for kw in NO_SCHOOL_CLOSURE_KEYWORDS)
    if cid.startswith("calendar.") and cid not in ("calendar.birthdays", "calendar.working_location"):
        return any(kw in low for kw in NO_SCHOOL_CLOSURE_KEYWORDS)
    return False


def is_special_school_schedule_event(summary: str) -> bool:
    """Return True if a calendar event summary indicates a half day, early dismissal, or delay."""
    low = str(summary or "").strip().lower()
    if not low:
        return False
    return any(kw in low for kw in SPECIAL_SCHOOL_SCHEDULE_KEYWORDS)


def classify_school_calendar_window(
    cal_events_by_id: dict[str, list[dict[str, Any]]],
    today_date: datetime.date,
    ny_tz: Any,
    lookahead_days: int = 14,
) -> dict[str, Any]:
    """Determine if today is a school day, why not, and when school next resumes."""
    # Priority: calendar.school > family calendar > US holidays
    ordered_cids = list(SCHOOL_CALENDAR_IDS) + [
        cid for cid in cal_events_by_id.keys() if cid not in SCHOOL_CALENDAR_IDS
    ]
    no_school_by_date: dict[str, tuple[str, str]] = {}
    special_by_date: dict[str, str] = {}

    for cid in ordered_cids:
        evs = cal_events_by_id.get(cid) or []
        if not isinstance(evs, list):
            continue
        for ev in evs:
            if not isinstance(ev, dict):
                continue
            summ = str(ev.get("summary") or "").strip()
            if not summ:
                continue
            dates, is_all_day = expand_calendar_event_dates(ev, ny_tz)
            if not dates:
                continue
            no_sch = is_no_school_calendar_event(cid, summ, is_all_day=is_all_day)
            spec = (not no_sch) and is_special_school_schedule_event(summ)
            for d_obj in dates:
                d_iso = d_obj.isoformat()
                if no_sch and d_iso not in no_school_by_date:
                    no_school_by_date[d_iso] = (summ, cid)
                elif spec and d_iso not in special_by_date:
                    special_by_date[d_iso] = summ

    today_iso = today_date.isoformat()
    is_weekend = today_date.weekday() >= 5
    today_cal_hit = no_school_by_date.get(today_iso)
    is_calendar_no_school = today_cal_hit is not None
    is_school_day = (not is_weekend) and (not is_calendar_no_school)
    no_school_reason = today_cal_hit[0] if today_cal_hit else ("Weekend" if is_weekend else "")
    no_school_source = today_cal_hit[1] if today_cal_hit else ("weekend" if is_weekend else "")
    special_schedule = special_by_date.get(today_iso, "") if is_school_day else ""

    # Find next school day after today (skipping weekends & calendar no-school days)
    next_date = today_date + datetime.timedelta(days=1)
    for offset in range(1, max(7, lookahead_days) + 1):
        cand = today_date + datetime.timedelta(days=offset)
        if cand.weekday() < 5 and cand.isoformat() not in no_school_by_date:
            next_date = cand
            break
    else:
        # Fallback to next weekday if entire lookahead is blocked
        cand = today_date + datetime.timedelta(days=1)
        while cand.weekday() >= 5:
            cand += datetime.timedelta(days=1)
        next_date = cand

    wday_shorts = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    wday_fulls = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    month_shorts = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

    next_short = wday_shorts[next_date.weekday()]
    next_full_day = wday_fulls[next_date.weekday()]
    next_md = f"{month_shorts[next_date.month - 1]} {next_date.day}"
    days_until = (next_date - today_date).days
    if days_until == 1:
        next_label = f"Tomorrow ({next_short})"
        next_full = f"Tomorrow ({next_full_day}, {next_md})"
    else:
        next_label = f"{next_short}, {next_md}"
        next_full = f"{next_full_day}, {next_md}"

    return {
        "today_iso": today_iso,
        "is_weekend": is_weekend,
        "is_calendar_no_school": is_calendar_no_school,
        "is_school_day": is_school_day,
        "no_school_reason": no_school_reason,
        "no_school_source": no_school_source,
        "special_schedule": special_schedule,
        "next_school_date_iso": next_date.isoformat(),
        "next_school_day_short": next_short,
        "next_school_day_label": next_label,
        "next_school_day_full": next_full,
        "no_school_dates": {k: v[0] for k, v in no_school_by_date.items()},
    }


# ---------------------------------------------------------------------------
# Moen Smart Water (Temperature normalization, shadow conversion, usage parser)
# ---------------------------------------------------------------------------


def parse_moen_temperature(raw_t: str) -> str | float:
    """Normalize user temperature parameter ('cold', 'warm', 'hot', °F, or °C) for Moen Invoker."""
    s = str(raw_t or "coldest").strip().lower()
    if s in ("cold", "coldest"):
        return "coldest"
    if s in ("hot", "hottest"):
        return "hottest"
    if s in ("warm", "equal"):
        return "equal"
    try:
        v = float(s)
        # If user passed Fahrenheit (> 45), convert to Celsius for Moen API
        if v > 45.0:
            v = round((v - 32.0) * 5.0 / 9.0, 1)
        return v
    except ValueError:
        return "coldest"


def moen_c_to_f(val_raw: Any) -> float | None:
    """Convert a Moen shadow Celsius reading into °F (ignoring invalid sentinel values)."""
    try:
        if val_raw is not None and not isinstance(val_raw, str):
            tc = float(val_raw)
            if 1.0 < tc < 100.0:
                return round((tc * 9.0 / 5.0) + 32.0, 1)
    except (TypeError, ValueError):
        pass
    return None


def parse_moen_daily_usage_liters(usage_raw: Any) -> float | None:
    """Parse daily water usage in liters from Moen usage API payload (microliters or milliliters)."""
    try:
        if isinstance(usage_raw, dict):
            cur_u = usage_raw.get("current") if isinstance(usage_raw.get("current"), dict) else usage_raw
            tot = cur_u.get("total")
            if tot is None and isinstance(cur_u.get("usage"), dict):
                tot = sum(float(v or 0) for v in cur_u["usage"].values())
            if tot is None and isinstance(usage_raw.get("data"), list) and usage_raw["data"]:
                tot = usage_raw["data"][-1].get("total") or usage_raw["data"][-1].get("volume")
            if tot is not None:
                # Moen endpoints return microliters (>= 10,000) or milliliters (< 10,000) depending on firmware/API version.
                val_u = float(tot)
                return round(val_u / 1_000_000.0, 2) if val_u >= 10_000 else round(val_u / 1000.0, 2)
        elif isinstance(usage_raw, list) and usage_raw:
            last_u = usage_raw[-1]
            if isinstance(last_u, dict):
                tot = last_u.get("total") or last_u.get("volume") or last_u.get("usage")
                if tot is not None:
                    val_u = float(tot)
                    return round(val_u / 1_000_000.0, 2) if val_u >= 10_000 else round(val_u / 1000.0, 2)
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# Roku / LG webOS / Vizio SmartCast (ECP-2 auth, key encoders, XML/WOL helpers)
# ---------------------------------------------------------------------------

# Public Roku ECP-2 protocol specification challenge UUID (not a user secret or API key).
ROKU_AUTH_SEED = "F3A278B8-1C6F-44A9-9D89-F1979CA4C6F1"  # gitleaks:allow
WEBOS_INACTIVE_STATES: tuple[str, ...] = ("off", "standby", "unavailable", "unknown", "")


def compute_roku_auth_response(challenge: str) -> str:
    """Compute the base64-encoded SHA-1 ECP-2 authentication response for a Roku challenge."""
    raw = (challenge + ROKU_AUTH_SEED).encode("utf-8")
    # Roku ECP-2 firmware protocol mandates SHA-1 for challenge/response framing.
    digest = hashlib.sha1(raw, usedforsecurity=False).digest()  # nosemgrep: rules.python.lang.security.insecure-hash-algorithm-sha1
    return base64.b64encode(digest).decode("ascii")


# Legacy private alias retained for backward compatibility with existing callers/tests.
_compute_auth_response = compute_roku_auth_response


def build_roku_type_keys(text: str = "", special_key: str = "") -> list[str]:
    """Convert text and optional special key into Roku ECP keypress tokens."""
    roku_keys: list[str] = []
    for ch in text:
        if ch == "\n" or ch == "\r":
            roku_keys.append("Enter")
        else:
            roku_keys.append(f"Lit_{url_quote(ch, safe='')}")
    if special_key:
        sk_map = {
            "backspace": "Backspace",
            "enter": "Enter",
            "return": "Enter",
            "search": "Search",
            "select": "Select",
            "ok": "Select",
            "back": "Back",
            "space": "Lit_%20",
        }
        roku_keys.append(sk_map.get(special_key.lower(), special_key))
    return roku_keys


def parse_roku_apps_xml(xml_text: str) -> list[dict[str, str]]:
    """Parse Roku ECP-2 query-apps XML into a list of installed channel dicts."""
    root = ET.fromstring(xml_text)
    apps: list[dict[str, str]] = []
    for app_el in root.findall("app"):
        if app_el.attrib.get("type") == "appl":
            apps.append({
                "id": app_el.attrib.get("id", ""),
                "name": (app_el.text or "").strip(),
                "version": app_el.attrib.get("version", ""),
            })
    return apps


def is_tv_state_active(state_val: str | None) -> bool:
    """Return True when a TV media_player state represents an active/awake TV."""
    return str(state_val or "").strip().lower() not in WEBOS_INACTIVE_STATES


# Legacy private alias retained for backward compatibility with existing callers/tests.
_is_tv_state_active = is_tv_state_active


def build_wol_magic_packets(mac_list: list[str]) -> list[tuple[str, bytes]]:
    """Build (original_mac, magic_packet_bytes) tuples for valid MAC addresses."""
    valid: list[tuple[str, bytes]] = []
    for m in mac_list:
        cleaned = m.replace(":", "").replace("-", "").strip()
        if len(cleaned) != 12:
            continue
        try:
            # Standard Wake-on-LAN payload: 6-byte 0xFF sync header + 16 repetitions of target MAC.
            valid.append((m, b"\xff" * 6 + bytes.fromhex(cleaned) * 16))
        except Exception:
            continue
    return valid


def build_vizio_keylist(text: str = "", special_key: str = "") -> list[dict[str, Any]]:
    """Convert text and optional special key into Vizio SmartCast KEYLIST dicts."""
    keylist: list[dict[str, Any]] = []
    # Printable ASCII (32..126) maps directly to SmartCast CODESET 0; control keys use hardware codesets 0/3/4.
    for ch in text:
        code = ord(ch)
        if 32 <= code <= 126:
            keylist.append({"CODESET": 0, "CODE": code, "ACTION": "KEYPRESS"})
    if special_key:
        sk = special_key.lower()
        if sk == "backspace":
            keylist.append({"CODESET": 0, "CODE": 8, "ACTION": "KEYPRESS"})
        elif sk in ("enter", "return"):
            keylist.append({"CODESET": 0, "CODE": 13, "ACTION": "KEYPRESS"})
        elif sk in ("select", "ok", "search"):
            keylist.append({"CODESET": 3, "CODE": 2, "ACTION": "KEYPRESS"})
        elif sk == "back":
            keylist.append({"CODESET": 4, "CODE": 0, "ACTION": "KEYPRESS"})
    return keylist


def is_roku_tv_input(source: Any, roku_port: str = "HDMI-1") -> bool | None:
    """Classify whether a Vizio TV source points to the room's Roku/passthrough HDMI port.

    Returns None when the source is empty/unknown (e.g. TV still waking up),
    True when it matches the Roku HDMI port or CEC passthrough alias, and
    False when the TV is explicitly on another input (e.g. HDMI-2 Steam Deck, SmartCast).
    """
    raw = str(source or "").strip()
    if not raw:
        return None
    norm_src = re.sub(r"[\s_-]+", "", raw).lower()
    norm_port = re.sub(r"[\s_-]+", "", str(roku_port or "")).lower()
    if norm_port and (norm_src == norm_port or norm_port in norm_src):
        return True
    low = raw.lower()
    if "roku" in low or "stream soundba" in low or low == "player 1":
        return True
    return False


def classify_soundbar_passthrough_state(
    sb_state: Any,
    sb_app_id: Any,
    sb_activity: Any,
    passthrough_app: str,
) -> str:
    """Classify an Android TV passthrough soundbar as 'off', 'passthrough', 'menu', or 'unknown'."""
    if not is_tv_state_active(sb_state):
        return "off"
    cur_app = str(sb_app_id or "").strip() or str(sb_activity or "").strip()
    if not cur_app:
        return "unknown"
    target = str(passthrough_app or "").strip().lower()
    if target and cur_app.lower() == target:
        return "passthrough"
    return "menu"


def extract_service_entity_ids(service_data: Any) -> list[str]:
    """Normalize HA call_service service_data entity_id (str or iterable) into lowercase entity IDs."""
    if not isinstance(service_data, dict):
        return []
    raw = service_data.get("entity_id")
    if raw is None and isinstance(service_data.get("target"), dict):
        raw = service_data["target"].get("entity_id")
    if isinstance(raw, str):
        items = [raw]
    elif isinstance(raw, (list, tuple, set)):
        items = list(raw)
    else:
        return []
    out: list[str] = []
    for item in items:
        s = str(item or "").strip().lower()
        if s and s not in out:
            out.append(s)
    return out


# ---------------------------------------------------------------------------
# Per-User Seasonal Theme Helpers
# ---------------------------------------------------------------------------

THEME_FAMILY_BIRTHDAYS: tuple[tuple[int, int], ...] = ()
THEME_BIRTHDAY_STRINGS: list[str] = []
# Reserved store keys and JS nullish literals rejected as per-user theme storage keys.
_THEME_RESERVED_KEYS: frozenset[str] = frozenset({"default", "global", "all", "null", "undefined", "none"})


def parse_birthday_mmdd_list(raw: Any) -> tuple[tuple[int, int], ...]:
    """Parse ['MM-DD', ...] or [(m, d), ...] into validated (month, day) tuples."""
    if not raw:
        return ()
    out: list[tuple[int, int]] = []
    items = raw.split(",") if isinstance(raw, str) else (list(raw) if isinstance(raw, (list, tuple, set)) else [])
    for it in items:
        if isinstance(it, (list, tuple)) and len(it) == 2:
            try:
                m, d = int(it[0]), int(it[1])
                if 1 <= m <= 12 and 1 <= d <= 31:
                    out.append((m, d))
            except Exception:
                continue
        else:
            m_re = re.match(r"^\s*(\d{1,2})[-/](\d{1,2})\s*$", str(it or ""))
            if m_re:
                m, d = int(m_re.group(1)), int(m_re.group(2))
                if 1 <= m <= 12 and 1 <= d <= 31:
                    out.append((m, d))
    return tuple(out)


def normalize_theme_user_id(raw_user_id: Any) -> str:
    """Sanitize a Home Assistant user ID into a safe per-user storage key, or '' if absent/invalid."""
    s = str(raw_user_id or "").strip().lower()
    if not s or s in _THEME_RESERVED_KEYS:
        return ""
    cleaned = re.sub(r"[^a-z0-9_-]", "", s)[:64]
    if not cleaned or cleaned in _THEME_RESERVED_KEYS:
        return ""
    return cleaned


def normalize_theme_entry(raw: Any, *, now_ts: int | None = None) -> dict[str, Any]:
    """Normalize a single theme configuration dict with safe defaults."""
    ts = int(time.time()) if now_ts is None else int(now_ts)
    src = raw if isinstance(raw, dict) else {}
    raw_theme = str(src.get("theme") or "auto").strip()
    theme_id = re.sub(r"[^a-z0-9_-]", "", raw_theme.lower())[:40] or "auto"
    entry: dict[str, Any] = {
        "theme": theme_id,
        "garland": bool(src.get("garland", True)),
        "particles": bool(src.get("particles", True)),
        "updated_at": int(src.get("updated_at") or ts),
    }
    for opt_key in ("manual_set_date", "pre_birthday_theme", "auto_birthday_active", "user_name"):
        val = src.get(opt_key)
        if isinstance(val, str) and val.strip():
            entry[opt_key] = val.strip()[:64]
    return entry


def normalize_theme_store(raw: Any, *, now_ts: int | None = None) -> dict[str, Any]:
    """Normalize legacy flat or v2 per-user theme storage into canonical v2 structure."""
    ts = int(time.time()) if now_ts is None else int(now_ts)
    if isinstance(raw, dict) and isinstance(raw.get("users"), dict):
        default_entry = normalize_theme_entry(raw.get("default"), now_ts=ts)
        users_out: dict[str, dict[str, Any]] = {}
        for raw_uid, u_cfg in raw["users"].items():
            uid = normalize_theme_user_id(raw_uid)
            if uid and isinstance(u_cfg, dict):
                users_out[uid] = normalize_theme_entry(u_cfg, now_ts=ts)
        return {
            "schema_version": 2,
            "default": default_entry,
            "users": users_out,
        }
    # Legacy v1 flat format -> preserve under "default", keep "users" isolated & clean
    default_entry = normalize_theme_entry(raw if isinstance(raw, dict) else {}, now_ts=ts)
    return {
        "schema_version": 2,
        "default": default_entry,
        "users": {},
    }


def apply_birthday_theme_rule(
    entry: dict[str, Any],
    *,
    now_dt: datetime.datetime,
    now_ts: int | None = None,
    birthdays: Any = None,
) -> bool:
    """Apply automatic birthday theme trigger/revert to a theme entry. Returns True if mutated."""
    ts = int(time.time()) if now_ts is None else int(now_ts)
    today_md = (now_dt.month, now_dt.day)
    today_iso = now_dt.strftime("%Y-%m-%d")
    bday_set = parse_birthday_mmdd_list(birthdays) if birthdays is not None else THEME_FAMILY_BIRTHDAYS

    # Trigger birthday theme on matching (month, day) unless the user manually overrode it today;
    # revert to the prior theme automatically once the date advances past the birthday.
    if today_md in bday_set and entry.get("manual_set_date") != today_iso:
        if entry.get("theme") != "birthday":
            entry["pre_birthday_theme"] = entry.get("theme", "auto")
            entry["theme"] = "birthday"
            entry["auto_birthday_active"] = today_iso
            entry["updated_at"] = ts
            return True
    elif entry.get("auto_birthday_active") and entry.get("auto_birthday_active") != today_iso:
        entry["theme"] = entry.pop("pre_birthday_theme", "auto")
        entry.pop("auto_birthday_active", None)
        entry["updated_at"] = ts
        return True
    return False


# ---------------------------------------------------------------------------
# Gemini Assist Exposure Policy & Natural-Language Aliases
# ---------------------------------------------------------------------------

ASSIST_LOCK_ONLY_SCRIPTS: tuple[str, ...] = (
    "script.lock_front_door",
    "script.lock_garage_door",
    "script.lock_all_doors",
    "script.goodnight_house",
)

ASSIST_SECURITY_EXCLUDED_COVERS: tuple[str, ...] = ()

ASSIST_EXPOSED_GROUPS: dict[str, tuple[str, ...]] = {
    "weather": (
        "weather.forecast_home",
    ),
    "calendars_meals": (
        "calendar.school",
        "calendar.household",
        "calendar.birthdays",
        "calendar.holidays_in_united_states",
        "calendar.mealie_breakfast",
        "calendar.mealie_lunch",
        "calendar.mealie_dinner",
    ),
    "whole_home_scripts": (
        "script.all_lights_off",
        "script.all_tvs_off",
    ),
}

ASSIST_ENTITY_ALIASES: dict[str, frozenset[str]] = {
    "weather.forecast_home": frozenset({"Home Weather", "Weather Forecast"}),
    "calendar.school": frozenset({"School Calendar"}),
    "calendar.household": frozenset({"Household Calendar", "Trash Calendar"}),
    "calendar.birthdays": frozenset({"Birthdays Calendar"}),
    "calendar.holidays_in_united_states": frozenset({"US Holidays Calendar", "Holidays Calendar"}),
    "calendar.mealie_breakfast": frozenset({"Breakfast Meal Plan", "Breakfast Menu"}),
    "calendar.mealie_lunch": frozenset({"Lunch Meal Plan", "Lunch Menu"}),
    "calendar.mealie_dinner": frozenset({"Dinner Meal Plan", "Dinner Menu"}),
}


def resolve_assist_exposure_targets(
    available_entity_ids: set[str],
    active_brother_ids: set[str],
    lock_and_camera_ids: set[str],
) -> dict[str, Any]:
    """Compute canonical Assist expose/exclude entity sets from live available entity IDs."""
    # Unconditionally exclude locks, cameras, and security-sensitive vehicle/garage covers from Assist.
    _sec_cover_suffixes = ("_frunk", "_trunk", "_windows", "_garage_door", "_charge_port_door")
    excluded_covers = sorted(
        eid for eid in available_entity_ids
        if eid in ASSIST_SECURITY_EXCLUDED_COVERS
        or (eid.startswith("cover.") and eid.endswith(_sec_cover_suffixes))
    )
    exclude_ids = sorted(set(lock_and_camera_ids) | set(excluded_covers))
    exclude_set = set(exclude_ids)

    # Lock-only scripts stay exposed so Assist can lock doors without exposing unlock controls.
    lock_scripts = [
        eid for eid in ASSIST_LOCK_ONLY_SCRIPTS
        if eid in available_entity_ids and eid not in exclude_set
    ]

    exposed_by_group: dict[str, list[str]] = {}
    expose_all: set[str] = set(lock_scripts)

    dynamic_groups: dict[str, list[str]] = {
        "brother_printer": [
            bid for bid in sorted(active_brother_ids)
            if bid.endswith("_ink") and bid not in exclude_set
        ],
        "tesla_vehicles": [
            eid for eid in sorted(available_entity_ids)
            if eid.startswith("sensor.") and "tesla" in eid and eid not in exclude_set
        ],
        "powerwall_solar": [
            eid for eid in sorted(available_entity_ids)
            if eid.startswith("sensor.") and ("powerwall" in eid or "solar" in eid) and eid not in exclude_set
        ],
        "weather": [
            eid for eid in sorted(available_entity_ids)
            if eid.startswith("weather.") and eid not in exclude_set
        ],
        "calendars_meals": [
            eid for eid in sorted(available_entity_ids)
            if (eid in ASSIST_EXPOSED_GROUPS.get("calendars_meals", ()) or eid.startswith("calendar.mealie_"))
            and eid not in exclude_set
        ],
        "presence": [
            eid for eid in sorted(available_entity_ids)
            if eid.startswith("person.") and eid not in exclude_set
        ],
        "whole_home_scripts": [
            eid for eid in ASSIST_EXPOSED_GROUPS.get("whole_home_scripts", ())
            if eid in available_entity_ids and eid not in exclude_set
        ],
        "lock_batteries": [
            eid for eid in sorted(available_entity_ids)
            if eid.startswith("sensor.") and "lock" in eid and eid.endswith("_battery") and eid not in exclude_set
        ],
    }

    for group_name, matched in dynamic_groups.items():
        if matched:
            exposed_by_group[group_name] = sorted(set(matched))
            expose_all.update(matched)

    return {
        "exclude_ids": exclude_ids,
        "excluded_covers": excluded_covers,
        "lock_scripts": lock_scripts,
        "exposed_by_group": exposed_by_group,
        "expose_ids": sorted(expose_all),
    }
