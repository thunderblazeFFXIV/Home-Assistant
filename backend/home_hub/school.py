"""School & Bus Tracker Hub domain orchestrator for Home Hub.

Integrates Tyler Technologies My Ride K-12 (AWS Cognito auth, REST student/run
schedules, and persistent SignalR ``livevehiclehub`` WebSocket GPS/ETA streams),
Home Assistant school/family calendar no-school detection, OSRM fallback bus
routing, unified weather forecasts, and morning TTS departure announcements.

Connectors: ``connections.myride``, ``connections.osrm``, and ``weather``.
HTTP handler: ``handle_school_hub`` (``action=school_hub``).
"""

from __future__ import annotations

import asyncio
import datetime
import json
import os
import time
from typing import Any
from zoneinfo import ZoneInfo

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant

from . import env_config, profile_config
from .connections.myride import (
    MYRIDE_API_BASE,
    MYRIDE_COGNITO_CLIENT_ID,
    MYRIDE_COGNITO_POOL,
    MYRIDE_PORTAL_URL,
    build_rest_headers,
    cognito_password_auth,
    cognito_refresh_token,
    cognito_respond_mfa,
    fetch_bus_telemetry_fallback,
    fetch_students_and_runs,
    fetch_user_tenant,
    negotiate_signalr_ws,
    read_myride_secrets_sync,
    stream_signalr_livevehiclehub,
)
from .connections.osrm import fetch_bus_fallback_route
from .dashboards import _ensure_school_dashboard
from .helpers.home_helpers import (
    SCHOOL_CALENDAR_IDS,
    classify_school_calendar_window,
    myride_get_field as _myride_get_field,
    parse_myride_dt_ny as _parse_myride_dt_ny,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _broadcast_tts_to_speakers,
    _haversine_miles,
    _heading_to_cardinal,
    _pooled_session,
    get_local_tz,
    hub_storage_path,
    load_storage_json_sync,
    save_storage_json_sync,
)
from .weather import async_get_unified_weather

LOCAL_SCHOOL_CATALOG: dict[str, dict[str, Any]] = profile_config.get_school_profile()["school_catalog"]


# --- School Calendar & Storage Helpers ---


async def async_get_school_day_status(
    hass: HomeAssistant,
    *,
    ny_now: datetime.datetime | None = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Determine whether today is an active school day and compute the next school day.

    Queries the configured HA school calendar and primary household calendar
    over a 14-day lookahead window via ``calendar.get_events``, supplements with
    any active live calendar entity state, delegates classification to
    ``classify_school_calendar_window``, and caches the result for 5 minutes per
    calendar date under ``hass.data[DOMAIN]["school_calendar_cache"]``.

    Args:
        hass: Active Home Assistant instance.
        ny_now: Optional timezone-aware ``datetime`` override for evaluation.
        force_refresh: When ``True``, bypass the 5-minute per-day cache.

    Returns:
        Copy of the classified school-day dictionary containing keys such as
        ``is_school_day``, ``is_weekend``, ``is_calendar_no_school``,
        ``no_school_reason``, ``no_school_source``, ``special_schedule``,
        ``next_school_date_iso``, ``next_school_day_short``,
        ``next_school_day_label``, and ``next_school_day_full``.
    """
    ny_tz = get_local_tz(hass)
    now_dt = ny_now if ny_now is not None else datetime.datetime.now(ny_tz)
    today_date = now_dt.date()
    today_iso = today_date.isoformat()

    domain_data = hass.data.setdefault(DOMAIN, {})
    # Cache for 5 min per calendar date so 5-10s bus polls do not hammer HA's calendar.get_events service
    cache = domain_data.get("school_calendar_cache")
    if (
        not force_refresh
        and isinstance(cache, dict)
        and cache.get("today_iso") == today_iso
        and isinstance(cache.get("result"), dict)
        and (time.time() - float(cache.get("ts") or 0.0)) < 300.0
    ):
        return dict(cache["result"])

    # Resolve configured school and primary calendars from the household profile
    cal_events_by_id: dict[str, list[dict[str, Any]]] = {}
    hh_prof = profile_config.get_household_profile()
    school_cal = hh_prof.get("school_calendar_entity") or "calendar.school"
    primary_cal = hh_prof.get("primary_calendar_entity") or ""
    candidate_cals = [c for c in (school_cal, primary_cal) if c] or list(SCHOOL_CALENDAR_IDS)
    check_cal_ids = [
        cid
        for cid in candidate_cals
        if (st := hass.states.get(cid)) is not None and st.state not in ("unavailable", "unknown")
    ]

    if check_cal_ids:
        # Query a 14-day window to cover multi-day breaks and find the next active school day
        win_start = now_dt.replace(hour=0, minute=0, second=0, microsecond=0).isoformat()
        win_end = (
            (now_dt + datetime.timedelta(days=14))
            .replace(hour=23, minute=59, second=59, microsecond=0)
            .isoformat()
        )
        try:
            cal_res = await hass.services.async_call(
                "calendar",
                "get_events",
                {
                    "entity_id": check_cal_ids,
                    "start_date_time": win_start,
                    "end_date_time": win_end,
                },
                blocking=True,
                return_response=True,
            )
            if isinstance(cal_res, dict):
                for cid in check_cal_ids:
                    cval = cal_res.get(cid)
                    evs = cval.get("events") if isinstance(cval, dict) else []
                    if isinstance(evs, list):
                        cal_events_by_id[cid] = list(evs)
        except Exception as cal_err:
            _LOGGER.debug("School calendar get_events lookup error: %s", cal_err)

        # Defensive supplement from live calendar entity state (in case get_events missed an active event)
        for cid in check_cal_ids:
            st = hass.states.get(cid)
            if not st or st.state != "on":
                continue
            msg = str(st.attributes.get("message") or "").strip()
            if not msg:
                continue
            existing_evs = cal_events_by_id.setdefault(cid, [])
            if not any(
                isinstance(e, dict) and str(e.get("summary") or "").strip().lower() == msg.lower()
                for e in existing_evs
            ):
                is_all_day_attr = bool(st.attributes.get("all_day"))
                st_attr = str(st.attributes.get("start_time") or "").strip()
                en_attr = str(st.attributes.get("end_time") or "").strip()
                if is_all_day_attr or not st_attr:
                    ev_start = st_attr[:10] if len(st_attr) >= 10 else today_iso
                    ev_end = en_attr[:10] if len(en_attr) >= 10 else (today_date + datetime.timedelta(days=1)).isoformat()
                else:
                    ev_start = st_attr.replace(" ", "T")
                    ev_end = en_attr.replace(" ", "T") if en_attr else ""
                existing_evs.append({
                    "summary": msg,
                    "start": ev_start,
                    "end": ev_end,
                })

    result = classify_school_calendar_window(cal_events_by_id, today_date, ny_tz, lookahead_days=14)
    domain_data["school_calendar_cache"] = {
        "today_iso": today_iso,
        "ts": time.time(),
        "result": result,
    }
    return dict(result)


def _read_myride_store_auth(store_path: str) -> dict[str, Any]:
    """Synchronously load the ``school_bus_hub.json`` runtime store from disk.

    Intended to be invoked via ``hass.async_add_executor_job`` from async loops.

    Args:
        store_path: Absolute path to ``.storage/home_hub.school_bus_hub.json``.

    Returns:
        Parsed store dictionary, or an empty ``dict`` if missing or invalid.
    """
    d = load_storage_json_sync(store_path, dict)
    return d if isinstance(d, dict) else {}


def _save_myride_store_tokens(store_path: str, access_tok: str, id_tok: str, exp_ts: int) -> None:
    """Persist refreshed Cognito tokens and expiry timestamp atomically to ``school_bus_hub.json``.

    Updates ``myride.access_token``, optional ``myride.id_token``,
    ``myride.token_expires_at``, and sets ``myride.cloud_authenticated = True``.

    Args:
        store_path: Absolute path to ``.storage/home_hub.school_bus_hub.json``.
        access_tok: Fresh Cognito JWT access token.
        id_tok: Fresh Cognito JWT ID token (ignored when empty).
        exp_ts: Unix epoch timestamp when ``access_tok`` expires.

    Returns:
        None.
    """
    try:
        d = _read_myride_store_auth(store_path)
        if not isinstance(d, dict):
            return
        mr = d.setdefault("myride", {})
        if isinstance(mr, dict):
            mr["access_token"] = access_tok
            if id_tok:
                mr["id_token"] = id_tok
            mr["token_expires_at"] = exp_ts
            mr["cloud_authenticated"] = True
            save_storage_json_sync(store_path, d)
    except Exception:
        pass


def _read_last_broadcast_date(store_path: str) -> str:
    """Read the ISO date of the most recent morning bus TTS announcement from disk.

    Used by the morning bus announcer to prevent duplicate announcements across
    hot-reloads or HA restarts on the same day.

    Args:
        store_path: Absolute path to ``.storage/home_hub.school_bus_hub.json``.

    Returns:
        ``YYYY-MM-DD`` date string, or ``""`` if never recorded.
    """
    d = load_storage_json_sync(store_path, dict)
    if isinstance(d, dict):
        return str((d.get("bus_state") or {}).get("last_am_3min_broadcast_date") or "")
    return ""


def _write_last_broadcast_date(store_path: str, iso_date: str) -> None:
    """Atomically record today's ISO date and timestamp when the morning bus announcement fires.

    Args:
        store_path: Absolute path to ``.storage/home_hub.school_bus_hub.json``.
        iso_date: Current local calendar date in ``YYYY-MM-DD`` format.

    Returns:
        None.
    """
    try:
        data = load_storage_json_sync(store_path, dict)
        if not isinstance(data, dict):
            data = {}
        bs = data.setdefault("bus_state", {})
        if isinstance(bs, dict):
            bs["last_am_3min_broadcast_date"] = iso_date
            bs["last_am_3min_broadcast_ts"] = int(time.time())
        save_storage_json_sync(store_path, data)
    except Exception:
        pass


# --- Background SignalR Telemetry & Morning Bus Announcer ---


def _ensure_myride_signalr(hass: HomeAssistant) -> None:
    """Ensure the persistent My Ride K-12 SignalR ``livevehiclehub`` background task is running.

    Version-gated by ``SIGNALR_VER`` so hot-reloads replace older loop tasks
    and clear stale ETA entries. Populates shared domain state dictionaries
    (``myride_live_buses``, ``myride_live_etas``, ``myride_completed_stops``,
    ``myride_signalr_state``) used by ``handle_school_hub``.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    SIGNALR_VER = 3
    old_task = domain_data.get("myride_signalr_task")
    if old_task is not None and not old_task.done() and domain_data.get("myride_signalr_ver") == SIGNALR_VER:
        return
    if old_task is not None and not old_task.done():
        old_task.cancel()
        # Clear any stale ETAs from prior parser version on upgrade
        if isinstance(domain_data.get("myride_live_etas"), dict):
            domain_data["myride_live_etas"].clear()

    store_path = hub_storage_path(hass, "school_bus_hub.json")
    live_buses: dict[str, dict[str, Any]] = domain_data.setdefault("myride_live_buses", {})
    live_etas: dict[str, dict[str, Any]] = domain_data.setdefault("myride_live_etas", {})
    completed_stops: dict[str, set[int]] = domain_data.setdefault("myride_completed_stops", {})
    sr_state: dict[str, Any] = domain_data.setdefault("myride_signalr_state", {})
    sr_state.setdefault("connected", False)
    sr_state.setdefault("location_count", 0)
    sr_state.setdefault("eta_count", 0)
    sr_state.setdefault("last_error", "")

    async def _signalr_loop() -> None:
        """Manage the SignalR lifecycle across daily resets, off-hours sleep, auth refresh, and reconnect backoff.

        Stays dormant outside Mon–Fri bus operating hours (6:55 AM–4:35 PM) and
        on calendar no-school days unless explicitly woken via
        ``myride_signalr_force_until``.

        Returns:
            None (runs indefinitely until cancelled).
        """
        import datetime
        from urllib.parse import quote
        from zoneinfo import ZoneInfo

        ny_tz = get_local_tz(hass)
        backoff = 2.0
        last_date_iso = ""

        while True:
            try:
                ny_now = datetime.datetime.now(ny_tz)
                today_iso = ny_now.strftime("%Y-%m-%d")
                # Clear prior day's cached telemetry on midnight rollover
                if last_date_iso and last_date_iso != today_iso:
                    live_buses.clear()
                    live_etas.clear()
                    completed_stops.clear()
                last_date_iso = today_iso

                mins_of_day = ny_now.hour * 60 + ny_now.minute
                # Only hold an upstream SignalR socket during Mon-Fri bus hours (6:55 AM - 4:35 PM) unless explicitly woken
                is_weekday_hours = (ny_now.weekday() < 5) and (415 <= mins_of_day <= 995)
                forced_open = float(domain_data.get("myride_signalr_force_until") or 0.0) > time.time()
                if is_weekday_hours and not forced_open:
                    cal_st = await async_get_school_day_status(hass, ny_now=ny_now)
                    if not cal_st.get("is_school_day", True):
                        sr_state["connected"] = False
                        sr_state["mode"] = "sleeping_no_school"
                        sr_state["no_school_reason"] = str(cal_st.get("no_school_reason") or "")
                        await asyncio.sleep(120.0)
                        continue
                if not is_weekday_hours and not forced_open:
                    sr_state["connected"] = False
                    sr_state["mode"] = "sleeping_off_hours"
                    await asyncio.sleep(60.0)
                    continue

                # Load latest tenant ID, Cognito tokens, and scheduled runs snapshot from storage
                store_d = await hass.async_add_executor_job(_read_myride_store_auth, store_path)
                mr = store_d.get("myride") if isinstance(store_d, dict) else {}
                if not isinstance(mr, dict):
                    mr = {}
                tenant_id = str(mr.get("tenant_id") or "").strip()
                access_tok = str(mr.get("access_token") or "").strip()
                id_tok = str(mr.get("id_token") or "").strip()
                refresh_tok = str(mr.get("refresh_token") or "").strip()
                exp_ts = int(mr.get("token_expires_at") or 0)
                runs_snapshot = mr.get("runs") if isinstance(mr.get("runs"), list) else []

                if not tenant_id or (not access_tok and not refresh_tok):
                    sr_state["connected"] = False
                    sr_state["last_error"] = "missing_myride_credentials"
                    await asyncio.sleep(30.0)
                    continue

                async with _pooled_session(hass) as session:
                    async def _persist_refreshed(new_at: str, new_id: str, new_exp: int) -> None:
                        """Persist freshly minted Cognito tokens to disk via the HA executor.

                        Args:
                            new_at: Refreshed Cognito access token.
                            new_id: Refreshed Cognito ID token.
                            new_exp: Token expiration Unix timestamp.

                        Returns:
                            None.
                        """
                        await hass.async_add_executor_job(_save_myride_store_tokens, store_path, new_at, new_id, new_exp)

                    # Refresh Cognito access token before expiry
                    if refresh_tok and (not access_tok or time.time() > exp_ts - 300):
                        try:
                            ar = await cognito_refresh_token(session, refresh_tok, timeout=10.0)
                            if isinstance(ar, dict) and ar.get("AccessToken"):
                                access_tok = str(ar["AccessToken"])
                                id_tok = str(ar.get("IdToken") or id_tok)
                                exp_ts = int(time.time()) + int(ar.get("ExpiresIn") or 3600)
                                await _persist_refreshed(access_tok, id_tok, exp_ts)
                        except Exception as ref_err:
                            sr_state["last_error"] = f"token_refresh: {ref_err}"

                    ws_url, headers, access_tok, new_exp = await negotiate_signalr_ws(
                        session,
                        tenant_id,
                        access_tok,
                        refresh_tok=refresh_tok,
                        id_tok=id_tok,
                        on_tokens_refreshed=_persist_refreshed,
                        timeout=10.0,
                    )
                    if new_exp is not None:
                        exp_ts = new_exp

                    sr_state["mode"] = "connecting"

                    def _should_disconnect() -> bool:
                        """Evaluate whether the active SignalR WebSocket should close cleanly.

                        Triggers disconnect when exiting school/bus hours (if
                        not forced open) or within 3 minutes of Cognito token
                        expiration so the outer loop negotiates fresh auth.

                        Returns:
                            ``True`` to close the stream; ``False`` to keep streaming.
                        """
                        now_ny_chk = datetime.datetime.now(ny_tz)
                        m_chk = now_ny_chk.hour * 60 + now_ny_chk.minute
                        cal_cache = domain_data.get("school_calendar_cache")
                        cal_no_school = (
                            isinstance(cal_cache, dict)
                            and cal_cache.get("today_iso") == now_ny_chk.strftime("%Y-%m-%d")
                            and isinstance(cal_cache.get("result"), dict)
                            and cal_cache["result"].get("is_school_day") is False
                        )
                        if (now_ny_chk.weekday() >= 5 or cal_no_school or not (415 <= m_chk <= 995)) and float(
                            domain_data.get("myride_signalr_force_until") or 0.0
                        ) <= time.time():
                            return True
                        # Proactively recycle the socket 3 min before Cognito token expiry so reconnect negotiates fresh auth
                        return time.time() > exp_ts - 180

                    def _on_connected() -> None:
                        """Mark SignalR state as streaming and reset reconnect backoff on handshake success.

                        Returns:
                            None.
                        """
                        nonlocal backoff
                        sr_state["connected"] = True
                        sr_state["mode"] = "streaming"
                        sr_state["connected_at"] = int(time.time())
                        sr_state["last_error"] = ""
                        backoff = 2.0
                        _LOGGER.info("Connected to My Ride K-12 SignalR livevehiclehub")

                    def _on_msg_ts(ts_val: int) -> None:
                        """Record the Unix timestamp of the most recent inbound SignalR frame.

                        Args:
                            ts_val: Epoch timestamp in seconds.

                        Returns:
                            None.
                        """
                        sr_state["last_msg_at"] = ts_val

                    def _on_location(rec: dict[str, Any]) -> None:
                        """Ingest a ``NewLocation`` GPS frame and mark any matched bus stop visited within 150 m.

                        Args:
                            rec: Normalized vehicle telemetry record containing
                                ``vehicle_id``, ``latitude``, ``longitude``, and ``date_iso``.

                        Returns:
                            None.
                        """
                        veh_id = str(rec["vehicle_id"])
                        lat_f = float(rec["latitude"])
                        lon_f = float(rec["longitude"])
                        ev_iso = str(rec["date_iso"])
                        live_buses[veh_id] = rec
                        sr_state["location_count"] = int(sr_state.get("location_count", 0)) + 1
                        sr_state["last_location_sample"] = rec
                        sr_state["vehicles_seen"] = sorted(live_buses.keys())

                        # Proximity stop completion tracking for today's runs
                        for r_cfg in runs_snapshot:
                            if not isinstance(r_cfg, dict):
                                continue
                            r_raw_bus = str(r_cfg.get("raw_bus") or r_cfg.get("bus_number") or "").replace("Bus", "").strip()
                            if r_raw_bus != veh_id:
                                continue
                            r_id_v = int(r_cfg.get("run_id") or 0)
                            st_id_v = int(r_cfg.get("stop_id") or 0)
                            st_la = r_cfg.get("stop_lat")
                            st_lo = r_cfg.get("stop_lon")
                            if r_id_v and st_id_v and st_la is not None and st_lo is not None:
                                d_mi = _haversine_miles(lat_f, lon_f, float(st_la), float(st_lo))
                                if d_mi <= 0.095:  # ~150m arrival radius
                                    c_key = f"{ev_iso}_{r_id_v}"
                                    completed_stops.setdefault(c_key, set()).add(st_id_v)

                    def _on_eta(eta_rec: dict[str, Any]) -> None:
                        """Ingest a ``NewETA`` frame keyed by ``<run_id>_<stop_id>``.

                        Args:
                            eta_rec: Normalized ETA payload containing ``run_id`` and ``stop_id``.

                        Returns:
                            None.
                        """
                        live_etas[f"{eta_rec['run_id']}_{eta_rec['stop_id']}"] = eta_rec
                        sr_state["eta_count"] = int(sr_state.get("eta_count", 0)) + 1
                        sr_state["last_eta_sample"] = eta_rec

                    await stream_signalr_livevehiclehub(
                        session,
                        ws_url,
                        headers,
                        ny_tz=ny_tz,
                        should_disconnect=_should_disconnect,
                        on_connected=_on_connected,
                        on_message_ts=_on_msg_ts,
                        on_location=_on_location,
                        on_eta=_on_eta,
                    )

                    sr_state["connected"] = False
            except asyncio.CancelledError:
                sr_state["connected"] = False
                sr_state["mode"] = "cancelled"
                raise
            except Exception as sr_err:
                sr_state["connected"] = False
                sr_state["mode"] = "reconnecting"
                sr_state["last_error"] = str(sr_err)
                _LOGGER.debug("My Ride K-12 SignalR reconnect after error: %s", sr_err)

            # Exponential reconnect delay capped at 60s
            try:
                await asyncio.sleep(backoff)
            except asyncio.CancelledError:
                sr_state["connected"] = False
                sr_state["mode"] = "cancelled"
                raise
            backoff = min(60.0, backoff * 2.0)

    domain_data["myride_signalr_ver"] = SIGNALR_VER
    domain_data["myride_signalr_task"] = hass.async_create_task(_signalr_loop())


def _ensure_school_bus_announcer(hass: HomeAssistant) -> None:
    """Ensure the weekday morning school bus TTS announcer background task is running.

    Version-gated by ``ANNOUNCER_VER`` so hot-reloads replace any prior task.
    Polls live bus status between 7:30 AM and 8:15 AM on active school days and
    broadcasts a one-time departure reminder on ``media_player.downstairs`` when
    the AM pickup bus is within 2 minutes of the stop.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    ANNOUNCER_VER = 5
    old_task = domain_data.get("school_bus_announcer_task")
    if old_task is not None and not old_task.done() and domain_data.get("school_bus_announcer_ver") == ANNOUNCER_VER:
        return
    if old_task is not None and not old_task.done():
        old_task.cancel()

    store_path = hub_storage_path(hass, "school_bus_hub.json")

    async def _announcer_loop() -> None:
        """Continuously watch morning bus proximity and trigger a once-per-day TTS departure broadcast.

        Uses adaptive sleep intervals (60s off-window, 120s on no-school days,
        20s during the 7:30–8:15 AM window, and 10s when <=5 minutes away) and
        persists the broadcast date before calling TTS so reloads cannot
        double-fire the announcement.

        Returns:
            None (runs indefinitely until cancelled).
        """
        import datetime
        from zoneinfo import ZoneInfo

        ny_tz = get_local_tz(hass)
        await asyncio.sleep(5.0)
        while True:
            sleep_sec = 60.0
            try:
                ny_now = datetime.datetime.now(ny_tz)
                mins_of_day = ny_now.hour * 60 + ny_now.minute
                today_iso = ny_now.strftime("%Y-%m-%d")
                # Mon-Fri school days between 7:30 AM (450) and 8:15 AM (495)
                if ny_now.weekday() < 5 and 450 <= mins_of_day <= 495:
                    cal_st = await async_get_school_day_status(hass, ny_now=ny_now)
                    if not cal_st.get("is_school_day", True):
                        sleep_sec = 120.0
                    else:
                        sleep_sec = 20.0
                        # Cross-check disk state so an HA restart/reload today will not repeat the TTS
                        last_sent = str(domain_data.get("school_bus_broadcast_date") or "")
                        if last_sent != today_iso:
                            persisted = await hass.async_add_executor_job(_read_last_broadcast_date, store_path)
                            if persisted == today_iso:
                                domain_data["school_bus_broadcast_date"] = today_iso
                                last_sent = today_iso
                        if last_sent != today_iso:
                            # Reuse the canonical school_hub status pipeline via local loopback
                            async with _pooled_session(hass) as session:
                                async with session.get(
                                    "http://127.0.0.1:8123/api/home_hub/status?action=school_hub&cmd=status&live=1",
                                    timeout=aiohttp.ClientTimeout(total=15.0),
                                ) as resp:
                                    if resp.status == 200:
                                        j = await resp.json(content_type=None)
                                        bt = (j.get("bus_tracker") or {}) if isinstance(j, dict) else {}
                                        r_dir = str(bt.get("active_run_direction") or "")
                                        r_type = str(bt.get("run_type") or "")
                                        s_code = str(bt.get("status_code") or "")
                                        m_rem = bt.get("minutes_remaining")
                                        if bt.get("is_school_day") is False or s_code == "no_school":
                                            sleep_sec = 120.0
                                        else:
                                            # Speed up polling to 10s as bus gets within 5 minutes of the morning stop
                                            if r_dir == "am" and r_type == "am_pickup" and (
                                                s_code in ("approaching", "due_now")
                                                or (isinstance(m_rem, (int, float)) and int(m_rem) <= 5)
                                            ):
                                                sleep_sec = 10.0
                                            if (
                                                r_dir == "am"
                                                and r_type == "am_pickup"
                                                and s_code in ("en_route", "approaching", "due_now")
                                                and (
                                                    s_code == "due_now"
                                                    or (isinstance(m_rem, (int, float)) and 0 <= int(m_rem) <= 2)
                                                )
                                            ):
                                                # Mark sent before TTS so it can never double-fire
                                                domain_data["school_bus_broadcast_date"] = today_iso
                                                await hass.async_add_executor_job(_write_last_broadcast_date, store_path, today_iso)
                                                msg = "The bus is close, go outside."
                                                res = await _broadcast_tts_to_speakers(hass, "media_player.downstairs", msg)
                                                domain_data["school_bus_broadcast_last"] = {
                                                    "date": today_iso,
                                                    "ts": int(time.time()),
                                                    "minutes_remaining": int(m_rem) if isinstance(m_rem, (int, float)) else 0,
                                                    "result": res,
                                                }
                                                _LOGGER.info("Morning school bus 2-min broadcast sent: %s", res)
            except Exception as err:
                _LOGGER.debug("School bus announcer error: %s", err)
                domain_data["school_bus_broadcast_err"] = str(err)
            await asyncio.sleep(sleep_sec)

    domain_data["school_bus_announcer_ver"] = ANNOUNCER_VER
    domain_data["school_bus_announcer_task"] = hass.async_create_task(_announcer_loop())


# --- School Hub HTTP Handler ---


async def handle_school_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle ``action=school_hub`` HTTP commands for bus tracking, My Ride sync, and weather.

    Ensures the School Hub dashboard and SignalR background engine are active,
    dispatches lightweight diagnostic commands (``signalr_status``,
    ``broadcast_status``, ``test_broadcast``) or mutating commands
    (``select_run``, ``set_progress``, ``webhook_eta``, ``save_config``,
    ``myride_sync``), and computes the full live bus tracker payload (calendar
    no-school status, SignalR GPS/ETA fusion, route polyline projection, OSRM
    fallback routing, checkpoints, unified weather, and adaptive refresh rate).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request with query parameter ``cmd`` (default
            ``"status"``) and command-specific parameters.

    Returns:
        JSON ``web.Response`` containing ``ok``, ``action_result``,
        ``server_time``, ``schools_catalog``, ``config``, ``myride``,
        ``bus_tracker``, and ``weather`` (or command-specific diagnostic payload).
    """
    await _ensure_school_dashboard(hass)
    _ensure_myride_signalr(hass)
    cmd = request.query.get("cmd", "status").strip().lower()
    # Lightweight diagnostic and test endpoints that bypass full bus-tracker computation
    if cmd == "signalr_status":
        d_data = hass.data.get(DOMAIN, {})
        if request.query.get("wake") == "1":
            d_data["myride_signalr_force_until"] = time.time() + 180.0
        sr_st = dict(d_data.get("myride_signalr_state") or {})
        l_buses = d_data.get("myride_live_buses") or {}
        l_etas = d_data.get("myride_live_etas") or {}
        c_stops = {k: sorted(list(v)) for k, v in (d_data.get("myride_completed_stops") or {}).items()}
        return web.json_response({
            "ok": True,
            "signalr": sr_st,
            "live_buses": l_buses,
            "live_etas": l_etas,
            "completed_stops": c_stops,
        })
    if cmd == "broadcast_status":
        all_svcs = hass.services.async_services()
        tts_svcs = sorted((all_svcs.get("tts") or {}).keys())
        tts_ents = [st.entity_id for st in hass.states.async_all("tts")]
        ds_st = hass.states.get("media_player.downstairs")
        d_data = hass.data.get(DOMAIN, {})
        return web.json_response({
            "ok": True,
            "tts_services": tts_svcs,
            "tts_entities": tts_ents,
            "downstairs_state": ds_st.state if ds_st else None,
            "announcer_running": bool(d_data.get("school_bus_announcer_task") and not d_data["school_bus_announcer_task"].done()),
            "last_broadcast_date": d_data.get("school_bus_broadcast_date"),
            "last_broadcast": d_data.get("school_bus_broadcast_last"),
            "last_err": d_data.get("school_bus_broadcast_err"),
        })
    if cmd == "test_broadcast":
        msg = request.query.get("msg", "The bus is close, go outside.").strip()
        try:
            res = await _broadcast_tts_to_speakers(hass, "media_player.downstairs", msg)
            return web.json_response({"ok": True, "result": res})
        except Exception as berr:
            return web.json_response({"ok": False, "error": str(berr)}, status=500)
    school_store_path = hub_storage_path(hass, "school_bus_hub.json")

    hz_st = hass.states.get("zone.home")
    home_lat = float(hz_st.attributes.get("latitude", env_config.HOME_LAT)) if hz_st else env_config.HOME_LAT
    home_lon = float(hz_st.attributes.get("longitude", env_config.HOME_LON)) if hz_st else env_config.HOME_LON

    sch_prof = profile_config.get_school_profile()

    def _default_school_store() -> dict[str, Any]:
        """Construct the initial ``school_bus_hub.json`` schema seeded from profile and env defaults.

        Returns:
            Dictionary with ``config``, ``myride``, ``bus_state``,
            ``route_cache``, and ``weather_cache`` sections.
        """
        sch_id = sch_prof.get("school_id") or "local_school"
        sch_name = sch_prof.get("school_name") or "Local School"
        sch_dist = sch_prof.get("district") or ""
        sch_addr = sch_prof.get("address") or ""
        am_stop = sch_prof.get("am_stop_name") or env_config.HOME_ADDRESS_LABEL or "Home Stop"
        am_short = sch_prof.get("am_stop_short") or "Home Stop"
        return {
            "config": {
                "school_id": sch_id,
                "school_name": sch_name,
                "district_name": sch_dist,
                "school_address": sch_addr,
                "school_lat": float(sch_prof.get("latitude") or env_config.SCHOOL_LAT or home_lat),
                "school_lon": float(sch_prof.get("longitude") or env_config.SCHOOL_LON or home_lon),
                "bus_number": sch_prof.get("am_bus_number") or "School Bus",
                "driver_note": f"My Ride K-12 Live Schedule · {sch_name}",
                "stop_name": am_stop,
                "stop_short": am_short,
                "stop_lat": home_lat,
                "stop_lon": home_lon,
                "am_pickup_time": "7:55 AM",
                "am_school_arrival": "8:20 AM",
                "pm_departure_time": "2:50 PM",
                "pm_dropoff_time": "3:15 PM",
            },
            "myride": {
                "portal_url": MYRIDE_PORTAL_URL,
                "api_endpoint": MYRIDE_API_BASE,
                "cognito_pool": MYRIDE_COGNITO_POOL,
                "cognito_client_id": MYRIDE_COGNITO_CLIENT_ID,
                "email": "",
                "district": sch_dist,
                "connected": False,
                "sync_mode": "Direct Home Assistant Server -> My Ride K-12 Cloud Polling",
                "last_sync_at": 0,
                "last_notification": "Configure My Ride K-12 credentials in Settings",
            },
            "bus_state": {
                "run_type": "at_school",
                "progress_pct": 0,
                "status_code": "at_school",
                "speed_mph": 0,
                "delay_min": 0,
                "selected_run_id": "auto",
                "updated_at": int(time.time()),
            },
            "route_cache": {},
            "weather_cache": {},
        }

    def _load_school_store() -> dict[str, Any]:
        """Synchronously load ``school_bus_hub.json`` or initialize and persist defaults if absent.

        Returns:
            Loaded or newly initialized school hub store dictionary.
        """
        loaded = load_storage_json_sync(school_store_path, lambda: None)
        if isinstance(loaded, dict) and "config" in loaded:
            return loaded
        d = _default_school_store()
        save_storage_json_sync(school_store_path, d)
        return d

    def _save_school_store(data: dict[str, Any]) -> None:
        """Synchronously persist the mutated school hub store via atomic replacement.

        Args:
            data: Full ``school_bus_hub.json`` dictionary to write.

        Returns:
            None.
        """
        save_storage_json_sync(school_store_path, data)

    s_store = await hass.async_add_executor_job(_load_school_store)
    cfg = s_store.setdefault("config", {})
    myride = s_store.setdefault("myride", {})
    b_state = s_store.setdefault("bus_state", {})
    r_cache = s_store.setdefault("route_cache", {})
    w_cache = s_store.setdefault("weather_cache", {})
    store_dirty = False
    action_res: dict[str, Any] | None = None

    # Ensure school metadata has sane defaults from profile if unset
    if not cfg.get("school_name"):
        cfg["school_id"] = sch_prof.get("school_id") or "local_school"
        cfg["school_name"] = sch_prof.get("school_name") or "Local School"
        cfg["district_name"] = sch_prof.get("district") or ""
        cfg["school_address"] = sch_prof.get("address") or ""
        cfg["school_lat"] = float(sch_prof.get("latitude") or env_config.SCHOOL_LAT or home_lat)
        cfg["school_lon"] = float(sch_prof.get("longitude") or env_config.SCHOOL_LON or home_lon)
        store_dirty = True

    async def _poll_myride_cloud_api() -> dict[str, Any]:
        """Poll Tyler My Ride K-12 Cloud REST API directly from Home Assistant to sync schedules and runs.

        Bootstraps credentials from ``/config/secrets.yaml`` if no tokens are
        cached yet, refreshes expiring Cognito tokens, discovers the district
        tenant GUID via ``/api/user``, refreshes student/run schedules via
        ``/api/student``, and queries ``/api/bus`` as a silent telemetry
        fallback only when SignalR is disconnected. Mutates the outer ``myride``
        dict and flags ``store_dirty`` on changes.

        Returns:
            Summary dictionary with ``ok``, ``students_count``, ``runs_count``,
            ``live_bus``, ``signalr_connected``, and ``tenant_id`` (or
            ``{"ok": False, "reason": "no_token"}`` if unauthenticated).
        """
        nonlocal store_dirty
        access_tok = str(myride.get("access_token") or "")
        id_tok = str(myride.get("id_token") or "")
        refresh_tok = str(myride.get("refresh_token") or "")
        exp_ts = int(myride.get("token_expires_at") or 0)

        # Check /config/secrets.yaml for myride_email / myride_password / myride_refresh_token if not yet authenticated
        if not access_tok and not refresh_tok:
            sec_path = hass.config.path("secrets.yaml")
            sec_creds = await hass.async_add_executor_job(read_myride_secrets_sync, sec_path)
            if sec_creds.get("refresh_token"):
                refresh_tok = sec_creds["refresh_token"]
                myride["refresh_token"] = refresh_tok
                store_dirty = True
            elif sec_creds.get("email") and sec_creds.get("password"):
                try:
                    async with _pooled_session(hass) as s_auth:
                        c_js = await cognito_password_auth(
                            s_auth, sec_creds["email"], sec_creds["password"], timeout=8.0
                        )
                        ar = c_js.get("AuthenticationResult")
                        if isinstance(ar, dict) and ar.get("AccessToken"):
                            access_tok = str(ar["AccessToken"])
                            id_tok = str(ar.get("IdToken") or "")
                            refresh_tok = str(ar.get("RefreshToken") or "")
                            myride["email"] = sec_creds["email"]
                            myride["access_token"] = access_tok
                            myride["id_token"] = id_tok
                            if refresh_tok:
                                myride["refresh_token"] = refresh_tok
                            myride["token_expires_at"] = int(time.time()) + int(ar.get("ExpiresIn") or 3600)
                            myride["cloud_authenticated"] = True
                            store_dirty = True
                except Exception:
                    pass

        async with _pooled_session(hass) as session:
            # 1. Auto-refresh token on server if expired or expiring within 10 minutes
            if refresh_tok and (not access_tok or time.time() > exp_ts - 600):
                try:
                    auth_r = await cognito_refresh_token(session, refresh_tok, timeout=8.0)
                    if isinstance(auth_r, dict) and auth_r.get("AccessToken"):
                        access_tok = str(auth_r["AccessToken"])
                        id_tok = str(auth_r.get("IdToken") or id_tok)
                        myride["access_token"] = access_tok
                        myride["id_token"] = id_tok
                        myride["token_expires_at"] = int(time.time()) + int(auth_r.get("ExpiresIn") or 3600)
                        myride["cloud_authenticated"] = True
                        store_dirty = True
                except Exception as ref_err:
                    _LOGGER.debug("My Ride K-12 session refresh failed (%s)", type(ref_err).__name__)

            bearer = access_tok or id_tok
            if not bearer:
                return {"ok": False, "reason": "no_token"}

            tenant_id = str(myride.get("tenant_id") or "")
            api_headers = build_rest_headers(bearer, tenant_id)

            # 2. Fetch /api/user to discover District / Tenant ID (inside groups[0].groupGuid)
            tid, g_name = await fetch_user_tenant(session, api_headers, id_tok=id_tok, bearer=bearer, timeout=8.0)
            if g_name:
                myride["district"] = g_name
            if tid:
                tenant_id = tid
                myride["tenant_id"] = tid
                store_dirty = True

            # 3. Fetch /api/student for linked kids, bus numbers, stops, destinations & turn-by-turn routes
            students_found, students_summary, parsed_runs_by_id = await fetch_students_and_runs(
                session,
                api_headers,
                home_lat=home_lat,
                home_lon=home_lon,
                cfg=cfg,
                timeout=10.0,
            )
            if students_found:
                if students_summary:
                    myride["students"] = students_summary
                if parsed_runs_by_id:
                    # Sort AM runs first, then PM runs
                    sorted_runs = sorted(
                        parsed_runs_by_id.values(),
                        key=lambda x: (0 if x.get("direction") == "am" else 1, x.get("pickup_mins", 0)),
                    )
                    myride["runs"] = sorted_runs
                myride["cloud_authenticated"] = True
                myride["connected"] = True
                store_dirty = True

            # 4. Live GPS & ETAs stream via SignalR livevehiclehub; keep /api/bus only as silent optional fallback
            d_hub = hass.data.setdefault(DOMAIN, {})
            sr_buses = d_hub.setdefault("myride_live_buses", {})
            bus_telemetry = None
            if not (d_hub.get("myride_signalr_state") or {}).get("connected"):
                fallback_buses = await fetch_bus_telemetry_fallback(session, api_headers, timeout=4.0)
                if fallback_buses:
                    sr_buses.update(fallback_buses)
                    bus_telemetry = next(iter(fallback_buses.values()))

            myride["last_sync_at"] = int(time.time())
            myride["sync_mode"] = "Direct HA Server -> My Ride K-12 SignalR Live Stream + Cloud API"
            return {
                "ok": True,
                "students_count": len(students_found),
                "runs_count": len(parsed_runs_by_id),
                "live_bus": bool(bus_telemetry or sr_buses),
                "signalr_connected": bool((d_hub.get("myride_signalr_state") or {}).get("connected")),
                "tenant_id": tenant_id,
            }

    # Mutating School Hub commands: manual run preview, simulation progress, webhook ETA, config, Cognito sync
    if cmd == "select_run":
        sel_id = request.query.get("run_id", "auto").strip()
        b_state["selected_run_id"] = sel_id
        b_state["manual_select_at"] = 0 if sel_id == "auto" else int(time.time())
        b_state["updated_at"] = int(time.time())
        store_dirty = True
        action_res = {"cmd": "select_run", "ok": True, "selected_run_id": sel_id}

    elif cmd == "set_progress":
        if "progress" in request.query:
            try:
                p_val = max(0, min(100, int(float(request.query.get("progress", "68")))))
                b_state["progress_pct"] = p_val
            except ValueError:
                pass
        if "run_type" in request.query:
            rt_val = request.query.get("run_type", "am_pickup").strip()
            if rt_val in ("am_pickup", "pm_dropoff", "at_school"):
                b_state["run_type"] = rt_val
        p_now = int(b_state.get("progress_pct", 68))
        if b_state.get("run_type") == "at_school" or p_now == 0:
            b_state["status_code"] = "at_school"
            b_state["speed_mph"] = 0
        elif p_now >= 98:
            b_state["status_code"] = "at_stop"
            b_state["speed_mph"] = 0
        elif p_now >= 80:
            b_state["status_code"] = "approaching"
            b_state["speed_mph"] = 18
        else:
            b_state["status_code"] = "en_route"
            b_state["speed_mph"] = 25
        b_state["updated_at"] = int(time.time())
        myride["last_sync_at"] = int(time.time())
        store_dirty = True
        action_res = {"cmd": "set_progress", "ok": True, "bus_state": b_state}

    elif cmd == "webhook_eta":
        # External webhook or iOS Shortcut trigger when My Ride K-12 notification arrives
        eta_min_str = request.query.get("eta_min", "").strip()
        bus_num = request.query.get("bus", "").strip()
        note_msg = request.query.get("message", "").strip()
        if bus_num:
            cfg["bus_number"] = bus_num
        if eta_min_str:
            try:
                eta_m = max(0.0, float(eta_min_str))
                # Convert ETA minutes (0..15 min) into route progress % (100% = 0 min, 0% = 15 min)
                prog = max(5, min(100, int(round(100.0 - (eta_m / 14.0) * 100.0))))
                b_state["progress_pct"] = prog
                b_state["status_code"] = "at_stop" if prog >= 98 else ("approaching" if eta_m <= 3 else "en_route")
                b_state["speed_mph"] = 0 if prog >= 98 else 22
            except ValueError:
                pass
        if note_msg:
            myride["last_notification"] = note_msg
        b_state["updated_at"] = int(time.time())
        myride["last_sync_at"] = int(time.time())
        store_dirty = True
        action_res = {"cmd": "webhook_eta", "ok": True, "bus_state": b_state}

    elif cmd == "save_config":
        for field in (
            "kid1_name",
            "kid1_grade",
            "kid2_name",
            "kid2_grade",
            "bus_number",
            "stop_name",
            "am_pickup_time",
            "am_school_arrival",
            "pm_departure_time",
            "pm_dropoff_time",
        ):
            if field in request.query:
                val = request.query.get(field, "").strip()
                if val:
                    cfg[field] = val
        if "school_id" in request.query:
            sid = request.query.get("school_id", "").strip()
            if sid in LOCAL_SCHOOL_CATALOG:
                sch = LOCAL_SCHOOL_CATALOG[sid]
                cfg["school_id"] = sch["id"]
                cfg["school_name"] = sch["name"]
                cfg["district_name"] = sch["district"]
                cfg["school_address"] = sch["address"]
                cfg["school_lat"] = sch["latitude"]
                cfg["school_lon"] = sch["longitude"]
        if "myride_email" in request.query:
            em = request.query.get("myride_email", "").strip()
            if em:
                myride["email"] = em
        if "myride_district" in request.query:
            dist = request.query.get("myride_district", "").strip()
            if dist:
                myride["district"] = dist
        myride["connected"] = True
        myride["last_sync_at"] = int(time.time())
        store_dirty = True
        action_res = {"cmd": "save_config", "ok": True, "config": cfg, "myride": myride}

    elif cmd == "myride_sync":
        email_arg = request.query.get("email", "").strip()
        pass_arg = request.query.get("password", "").strip()
        token_arg = request.query.get("token", "").strip()
        refresh_arg = request.query.get("refresh_token", "").strip()
        mfa_arg = request.query.get("mfa_code", "").strip()
        if email_arg:
            myride["email"] = email_arg
        if token_arg:
            myride["access_token"] = token_arg
            myride["id_token"] = token_arg
            myride["cloud_authenticated"] = True
            myride["connected"] = True
        if refresh_arg:
            myride["refresh_token"] = refresh_arg
            myride["cloud_authenticated"] = True
            myride["connected"] = True
        auth_note = "Synced with My Ride K-12 Server Cloud Bridge (No iPhone Required)"
        auth_ok = True
        cloud_poll_info: dict[str, Any] = {}

        # Complete pending 2FA/SMS challenge when mfa_code is submitted
        if mfa_arg and myride.get("mfa_session"):
            try:
                async with _pooled_session(hass) as session:
                    ch_name = str(myride.get("mfa_challenge_name") or "SMS_MFA")
                    c_json = await cognito_respond_mfa(
                        session,
                        str(myride.get("email", email_arg)),
                        ch_name,
                        str(myride["mfa_session"]),
                        mfa_arg,
                        timeout=8.0,
                    )
                    auth_res = c_json.get("AuthenticationResult")
                    if isinstance(auth_res, dict) and auth_res.get("AccessToken"):
                        myride["access_token"] = auth_res["AccessToken"]
                        myride["id_token"] = auth_res.get("IdToken", "")
                        if auth_res.get("RefreshToken"):
                            myride["refresh_token"] = auth_res["RefreshToken"]
                        myride["token_expires_at"] = int(time.time()) + int(auth_res.get("ExpiresIn") or 3600)
                        myride["cloud_authenticated"] = True
                        myride["connected"] = True
                        myride.pop("mfa_session", None)
                        myride.pop("mfa_challenge_name", None)
                        auth_note = "Authenticated with My Ride K-12 Cloud API (2FA Verified · 100% Server-Direct)"
                    else:
                        auth_ok = False
                        auth_note = str(c_json.get("message") or "Invalid MFA code")
            except Exception as mfa_err:
                auth_ok = False
                auth_note = f"MFA verification error: {mfa_err}"

        elif email_arg and pass_arg:
            # Direct Server-Side AWS Cognito InitiateAuth against My Ride K-12 User Pool
            try:
                async with _pooled_session(hass) as session:
                    c_json = await cognito_password_auth(session, email_arg, pass_arg, timeout=8.0)
                    auth_res = c_json.get("AuthenticationResult")
                    if isinstance(auth_res, dict) and auth_res.get("AccessToken"):
                        myride["access_token"] = auth_res["AccessToken"]
                        myride["id_token"] = auth_res.get("IdToken", "")
                        if auth_res.get("RefreshToken"):
                            myride["refresh_token"] = auth_res["RefreshToken"]
                        myride["token_expires_at"] = int(time.time()) + int(auth_res.get("ExpiresIn") or 3600)
                        myride["cloud_authenticated"] = True
                        myride["connected"] = True
                        myride["auth_error"] = ""
                        myride.pop("mfa_session", None)
                        myride.pop("mfa_challenge_name", None)
                        auth_note = "Authenticated directly with My Ride K-12 Cloud API (100% iPhone-Independent)"
                    elif c_json.get("ChallengeName"):
                        ch_name = str(c_json.get("ChallengeName"))
                        myride["mfa_challenge_name"] = ch_name
                        myride["mfa_session"] = str(c_json.get("Session") or "")
                        auth_note = f"My Ride K-12 sent a verification code ({ch_name}) — enter the 6-digit code to finish linking"
                    else:
                        err_msg = str(c_json.get("message") or c_json.get("__type") or "Invalid My Ride K-12 email or password")
                        myride["auth_error"] = err_msg
                        auth_ok = False
                        auth_note = f"My Ride K-12 Login: {err_msg}"
            except Exception as cog_err:
                auth_ok = False
                auth_note = f"Cognito connection error: {cog_err}"

        # Immediately sync tenant, students, and bus routes whenever valid auth tokens exist
        if myride.get("access_token") or myride.get("refresh_token"):
            cloud_poll_info = await _poll_myride_cloud_api()
            myride["last_cloud_poll_at"] = int(time.time())

        myride["last_sync_at"] = int(time.time())
        b_state["updated_at"] = int(time.time())
        store_dirty = True
        action_res = {
            "cmd": "myride_sync",
            "ok": auth_ok,
            "note": auth_note,
            "cloud_poll": cloud_poll_info,
            "mfa_required": bool(myride.get("mfa_session")),
            "myride": {
                "email": myride.get("email", ""),
                "district": myride.get("district", ""),
                "connected": bool(myride.get("connected")),
                "cloud_authenticated": bool(myride.get("cloud_authenticated")),
                "mfa_required": bool(myride.get("mfa_session")),
                "auth_error": myride.get("auth_error", ""),
                "sync_mode": myride.get("sync_mode", ""),
                "last_sync_at": myride.get("last_sync_at", 0),
            },
        }

    import datetime
    from zoneinfo import ZoneInfo

    ny_tz = get_local_tz(hass)
    ny_now = datetime.datetime.now(ny_tz)
    mins_of_day = ny_now.hour * 60 + ny_now.minute
    exact_mins_of_day = float(mins_of_day) + (ny_now.second / 60.0)
    wday_idx = ny_now.weekday()  # 0 = Mon .. 4 = Fri, 5 = Sat, 6 = Sun
    school_cal = await async_get_school_day_status(
        hass,
        ny_now=ny_now,
        force_refresh=(cmd == "myride_sync"),
    )
    is_weekend = bool(school_cal.get("is_weekend", wday_idx >= 5))
    is_calendar_no_school = bool(school_cal.get("is_calendar_no_school", False))
    is_school_day = bool(school_cal.get("is_school_day", not is_weekend))
    no_school_reason = str(school_cal.get("no_school_reason") or ("Weekend" if is_weekend else ""))
    no_school_source = str(school_cal.get("no_school_source") or ("weekend" if is_weekend else ""))
    special_schedule = str(school_cal.get("special_schedule") or "")
    next_school_date_iso = str(school_cal.get("next_school_date_iso") or "")
    next_school_day_short = str(school_cal.get("next_school_day_short") or "Mon")
    next_school_day_label = str(school_cal.get("next_school_day_label") or "Monday")
    next_school_day_full = str(school_cal.get("next_school_day_full") or "Monday")
    # 7:00 AM (420) to 4:30 PM (990) on active school days only; no polling on weekends or calendar no-school days
    in_poll_window = bool(is_school_day and 420 <= mins_of_day <= 990)
    is_live_morning_window = bool(is_school_day and 420 <= mins_of_day <= 500)
    is_live_pm_window = bool(is_school_day and 885 <= mins_of_day <= 920)
    force_live_poll = in_poll_window and (request.query.get("live", "").strip() == "1" or is_live_morning_window or is_live_pm_window)

    # Reset to 'auto' on fresh dashboard load (init=1) or after 90s of temporary manual preview
    if cmd == "status":
        is_init_load = request.query.get("init", "").strip() == "1"
        cur_sel = str(b_state.get("selected_run_id") or "auto").strip()
        man_ts = float(b_state.get("manual_select_at") or 0.0)
        if is_init_load or (cur_sel != "auto" and (time.time() - man_ts > 90.0)):
            if cur_sel != "auto":
                b_state["selected_run_id"] = "auto"
                b_state["manual_select_at"] = 0
                store_dirty = True

    # Refresh /api/student routes & schedules periodically (live GPS & ETAs stream in real time via SignalR)
    existing_runs = myride.get("runs") if isinstance(myride.get("runs"), list) else []
    needs_schema_upgrade = bool(existing_runs) and any(
        isinstance(r, dict) and ("pickup_stop_id" not in r or "ride_street_spans" not in r)
        for r in existing_runs
    )
    if cmd in ("status", "select_run") and (in_poll_window or not existing_runs or needs_schema_upgrade):
        poll_interval_sec = 300.0
        if not existing_runs or needs_schema_upgrade or (time.time() - float(myride.get("last_cloud_poll_at") or 0) >= poll_interval_sec):
            await _poll_myride_cloud_api()
            myride["last_cloud_poll_at"] = int(time.time())
            b_state["updated_at"] = int(time.time())
            store_dirty = True

    today_iso = ny_now.strftime("%Y-%m-%d")
    wday_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    wday_abbr = wday_names[wday_idx]
    effective_wday = next_school_day_short if not is_school_day else wday_abbr

    all_runs: list[dict[str, Any]] = myride.get("runs") if isinstance(myride.get("runs"), list) else []
    am_runs = [r for r in all_runs if isinstance(r, dict) and r.get("direction") == "am"]
    pm_runs = [r for r in all_runs if isinstance(r, dict) and r.get("direction") == "pm"]

    def _match_run_for_day(runs_pool: list[dict[str, Any]], iso_d: str, w_abbr: str) -> dict[str, Any] | None:
        """Select the best-matching AM or PM bus run for a target calendar date and weekday.

        Matches in priority order: (1) both weekday token and ``running_days``
        ISO date, (2) weekday token alone (for split-week bus assignments),
        (3) ``running_days`` ISO date alone, or (4) first run in ``runs_pool``.

        Args:
            runs_pool: List of normalized AM or PM run dictionaries.
            iso_d: Target date in ``YYYY-MM-DD`` format.
            w_abbr: Three-letter weekday abbreviation (e.g. ``"Mon"``).

        Returns:
            Matching run dictionary, or ``None`` if ``runs_pool`` is empty.
        """
        # 1. Exact match on both today's day of the week AND My Ride K-12 running_days ISO date
        for r in runs_pool:
            d_tokens = [x.strip() for x in str(r.get("days") or "").split(",") if x.strip()]
            r_days_iso = r.get("running_days") or []
            if w_abbr in d_tokens and iso_d in r_days_iso:
                return r
        # 2. Exact match on today's day of the week (e.g. 'Thu' vs 'Wed' split-week bus assignments)
        for r in runs_pool:
            d_tokens = [x.strip() for x in str(r.get("days") or "").split(",") if x.strip()]
            if w_abbr in d_tokens:
                return r
        # 3. Match on My Ride K-12 running_days ISO date
        for r in runs_pool:
            r_days_iso = r.get("running_days") or []
            if iso_d in r_days_iso:
                return r
        return runs_pool[0] if runs_pool else None

    school_name = str(cfg.get("school_name") or sch_prof.get("school_name") or "School").strip()
    school_short = school_name.split(" Intermediate")[0].split(" Elementary")[0].split(" School")[0].strip() or "School"
    school_addr = str(cfg.get("school_address") or sch_prof.get("address") or "").strip()
    school_full_lbl = f"{school_name} ({school_addr})" if school_addr else school_name
    district_lbl = str(myride.get("district") or cfg.get("district_name") or sch_prof.get("district") or "School District").strip()
    bus_lot_lbl = f"{district_lbl.split(' ')[0]} Bus Lot" if district_lbl else "Bus Lot"
    default_am_stop = str(cfg.get("am_stop_name") or cfg.get("stop_short") or sch_prof.get("am_stop_short") or "Home Stop").strip()
    default_pm_stop = str(cfg.get("pm_stop_name") or cfg.get("stop_short") or sch_prof.get("pm_stop_short") or "Drop-Off Stop").strip()

    today_am_run = _match_run_for_day(am_runs, today_iso, effective_wday) or {
        "run_id": 0,
        "run_name": f"{school_short} AM",
        "direction": "am",
        "days": "Mon,Tue,Wed,Thu,Fri",
        "bus_number": str(cfg.get("am_bus_number") or sch_prof.get("am_bus_number") or "AM Bus"),
        "driver_name": "",
        "pickup_time": str(cfg.get("am_pickup_time") or "7:55 AM"),
        "pickup_mins": 475,
        "dropoff_time": str(cfg.get("am_school_arrival") or "8:20 AM"),
        "dropoff_mins": 500,
        "stop_address": default_am_stop,
        "stop_address_full": str(cfg.get("stop_name") or default_am_stop),
        "stop_lat": float(cfg.get("stop_lat") or home_lat),
        "stop_lon": float(cfg.get("stop_lon") or home_lon),
        "school_lat": float(cfg.get("school_lat") or env_config.SCHOOL_LAT or home_lat),
        "school_lon": float(cfg.get("school_lon") or env_config.SCHOOL_LON or home_lon),
        "ride_geometry": [],
        "ride_streets": [default_am_stop, school_short],
        "ride_miles": 3.0,
        "ride_minutes": 15.0,
        "approach_geometry": [],
        "approach_streets": [bus_lot_lbl, default_am_stop],
        "approach_miles": 2.0,
        "approach_start_time": "7:45 AM",
        "approach_start_mins": 465,
    }

    today_pm_run = _match_run_for_day(pm_runs, today_iso, effective_wday) or {
        "run_id": 0,
        "run_name": f"{school_short} PM",
        "direction": "pm",
        "days": "Mon,Tue,Wed,Thu,Fri",
        "bus_number": str(cfg.get("pm_bus_number") or sch_prof.get("pm_bus_number") or "PM Bus"),
        "driver_name": "",
        "pickup_time": str(cfg.get("pm_departure_time") or "2:50 PM"),
        "pickup_mins": 890,
        "dropoff_time": str(cfg.get("pm_dropoff_time") or "3:15 PM"),
        "dropoff_mins": 915,
        "stop_address": default_pm_stop,
        "stop_address_full": default_pm_stop,
        "stop_lat": float(cfg.get("stop_lat") or home_lat),
        "stop_lon": float(cfg.get("stop_lon") or home_lon),
        "school_lat": float(cfg.get("school_lat") or env_config.SCHOOL_LAT or home_lat),
        "school_lon": float(cfg.get("school_lon") or env_config.SCHOOL_LON or home_lon),
        "ride_geometry": [],
        "ride_streets": [f"{school_short} Bus Loop", default_pm_stop],
        "ride_miles": 3.0,
        "ride_minutes": 15.0,
        "wait_minutes": 10,
    }

    selected_run_id = str(b_state.get("selected_run_id") or "auto").strip()
    manual_run: dict[str, Any] | None = None
    if selected_run_id != "auto":
        for r in all_runs:
            if str(r.get("run_id")) == selected_run_id or str(r.get("run_name")) == selected_run_id:
                manual_run = r
                break

    am_start_m = int(today_am_run.get("approach_start_mins") or 468)
    am_pick_m = int(today_am_run.get("pickup_mins") or 479)
    am_arr_m = int(today_am_run.get("dropoff_mins") or 500)

    pm_pick_m = int(today_pm_run.get("pickup_mins") or 890)
    pm_wait_m = int(today_pm_run.get("wait_minutes") or 10)
    pm_roll_m = pm_pick_m + max(2, min(12, pm_wait_m))
    pm_drop_m = int(today_pm_run.get("dropoff_mins") or 910)

    # Determine active run automatically by day of week & time of day unless manually selected
    if manual_run:
        active_run = manual_run
    else:
        if is_school_day and (am_arr_m + 30) < mins_of_day < 1200:
            active_run = today_pm_run
        else:
            active_run = today_am_run

    active_dir = str(active_run.get("direction") or "pm")
    active_bus = str(active_run.get("bus_number") or "School Bus")
    active_run_name = str(active_run.get("run_name") or f"{school_short} Route")
    active_days = str(active_run.get("days") or "Mon-Fri")
    active_driver = str(active_run.get("driver_name") or "")
    active_stop_short = str(active_run.get("stop_address") or default_am_stop)
    active_stop_full = str(active_run.get("stop_address_full") or active_stop_short)
    stop_lat = float(active_run.get("stop_lat") or home_lat)
    stop_lon = float(active_run.get("stop_lon") or home_lon)
    sch_lat = float(active_run.get("school_lat") or cfg.get("school_lat", env_config.SCHOOL_LAT))
    sch_lon = float(active_run.get("school_lon") or cfg.get("school_lon", env_config.SCHOOL_LON))

    # Keep cfg synced with actual My Ride K-12 values
    cfg["bus_number"] = active_bus
    cfg["stop_name"] = active_stop_full
    cfg["stop_short"] = active_stop_short
    cfg["stop_lat"] = stop_lat
    cfg["stop_lon"] = stop_lon
    cfg["school_lat"] = sch_lat
    cfg["school_lon"] = sch_lon
    cfg["am_bus_number"] = today_am_run.get("bus_number", "AM Bus")
    cfg["am_stop_name"] = today_am_run.get("stop_address", default_am_stop)
    cfg["am_pickup_time"] = today_am_run.get("pickup_time", "7:55 AM")
    cfg["am_school_arrival"] = today_am_run.get("dropoff_time", "8:20 AM")
    cfg["pm_bus_number"] = today_pm_run.get("bus_number", "PM Bus")
    cfg["pm_stop_name"] = today_pm_run.get("stop_address", default_pm_stop)
    cfg["pm_departure_time"] = today_pm_run.get("pickup_time", "2:50 PM")
    cfg["pm_dropoff_time"] = today_pm_run.get("dropoff_time", "3:15 PM")

    # Helper: format minutes-of-day (e.g. 481) into '8:01 AM'
    def _mins_to_clock(total_m: int) -> str:
        """Format minutes since midnight into a 12-hour clock label (e.g. ``"8:01 AM"``).

        Args:
            total_m: Total minutes from midnight (wraps modulo 24 hours).

        Returns:
            Formatted 12-hour time string with ``AM`` or ``PM`` suffix.
        """
        hh_r = (int(total_m) // 60) % 24
        mm_r = int(total_m) % 60
        ampm = "PM" if hh_r >= 12 else "AM"
        hh_12 = hh_r % 12 or 12
        return f"{hh_12}:{mm_r:02d} {ampm}"

    # Pull real-time SignalR telemetry (NewLocation & NewETA) from background hub
    d_hub = hass.data.get(DOMAIN, {})
    sr_state = d_hub.get("myride_signalr_state") or {}
    sr_connected = bool(sr_state.get("connected"))
    sr_live_buses = d_hub.get("myride_live_buses") or {}
    sr_live_etas = d_hub.get("myride_live_etas") or {}
    sr_completed_stops = d_hub.get("myride_completed_stops") or {}

    active_run_id = int(active_run.get("run_id") or 0)
    active_raw_bus = str(active_run.get("raw_bus") or active_bus).replace("Bus", "").strip()
    is_active_today_run = is_school_day and (
        active_run_id in (int(today_am_run.get("run_id") or 0), int(today_pm_run.get("run_id") or 0))
    )

    # Look up SignalR live ETA records for BOTH pickup stop and dropoff stop of active_run
    p_stop_id_act = int(active_run.get("pickup_stop_id") or (active_run.get("stop_id") if active_dir == "am" else active_run.get("school_stop_id") or 19) or 0)
    d_stop_id_act = int(active_run.get("dropoff_stop_id") or (active_run.get("school_stop_id") if active_dir == "am" else active_run.get("stop_id") or 0) or 0)

    def _get_fresh_eta(run_id_v: int, stop_id_v: int) -> dict[str, Any] | None:
        """Return a today-dated SignalR ``NewETA`` record if received within the last 30 minutes.

        Args:
            run_id_v: Numeric My Ride run ID.
            stop_id_v: Numeric My Ride stop ID.

        Returns:
            Matching ETA dictionary from ``sr_live_etas``, or ``None`` if
            missing, stale (>1800s), from a different day, or inactive run.
        """
        if not run_id_v or not stop_id_v or not is_active_today_run:
            return None
        rec = sr_live_etas.get(f"{run_id_v}_{stop_id_v}")
        if not isinstance(rec, dict):
            return None
        if rec.get("date_iso") != today_iso:
            return None
        if (time.time() - float(rec.get("received_at") or 0)) > 1800:
            return None
        return rec

    live_pickup_eta = _get_fresh_eta(active_run_id, p_stop_id_act)
    live_dropoff_eta = _get_fresh_eta(active_run_id, d_stop_id_act)

    # Look up SignalR live GPS for active_run's vehicle (must be fresh & matching today's active run)
    live_bus_rec = sr_live_buses.get(active_raw_bus) if (is_active_today_run and active_raw_bus) else None
    bus_on_other_run = ""
    has_live_gps = False
    gps_age_sec: int | None = None
    bus_heading: float | None = None
    live_bus_addr = ""

    if isinstance(live_bus_rec, dict) and live_bus_rec.get("latitude") is not None and live_bus_rec.get("longitude") is not None:
        recv_age = max(0.0, time.time() - float(live_bus_rec.get("received_at") or 0))
        log_age = max(0.0, time.time() - float(live_bus_rec.get("log_ts") or live_bus_rec.get("received_at") or 0))
        eff_age = max(recv_age, log_age) if log_age < 3600 else recv_age
        # Check if today's run already finished (dropoff ETA > 3 min ago) so post-run deadhead to garage isn't shown as active
        run_already_finished = False
        if live_dropoff_eta and live_dropoff_eta.get("eta_ts"):
            if (time.time() - float(live_dropoff_eta["eta_ts"])) > 180:
                run_already_finished = True
        elif active_dir == "am" and mins_of_day > (am_arr_m + 10) and not live_pickup_eta and not live_dropoff_eta:
            run_already_finished = True
        elif active_dir == "pm" and mins_of_day > (pm_drop_m + 15) and not live_dropoff_eta:
            run_already_finished = True

        if not run_already_finished and recv_age < 600 and eff_age < 900:
            vis_run = str(live_bus_rec.get("visible_run_name") or "").strip()
            in_active_dir_window = (
                (active_dir == "am" and (am_start_m - 20) <= mins_of_day <= (am_arr_m + 20))
                or (active_dir == "pm" and (pm_pick_m - 20) <= mins_of_day <= (pm_drop_m + 25))
            )
            run_matches = True
            # Reject telemetry when the shared bus is currently serving a different school/direction run
            if vis_run:
                vr_low = vis_run.lower()
                ar_low = active_run_name.lower()
                if ar_low not in vr_low and vr_low not in ar_low:
                    dir_kw = "am" if active_dir == "am" else "pm"
                    sch_tok = school_short.lower().split()[0] if school_short else ""
                    if not (sch_tok and sch_tok in vr_low and dir_kw in vr_low):
                        run_matches = False
                        bus_on_other_run = vis_run
            if run_matches and (vis_run or in_active_dir_window or live_pickup_eta or live_dropoff_eta):
                has_live_gps = True
                gps_age_sec = int(round(eff_age))
                bus_heading = live_bus_rec.get("heading")
                live_bus_addr = str(live_bus_rec.get("location_address") or "").strip()

    # Check whether pickup stop has already been physically visited today
    today_completed = sr_completed_stops.get(f"{today_iso}_{active_run_id}") or set()
    pickup_stop_done = (p_stop_id_act in today_completed) if p_stop_id_act else False

    # Determine real-time schedule state & which geometry leg to display
    use_approach_leg = False
    gps_dist_mi: float | None = None
    if has_live_gps and isinstance(live_bus_rec, dict):
        bus_lat = float(live_bus_rec["latitude"])
        bus_lon = float(live_bus_rec["longitude"])
        speed_mph = int(round(float(live_bus_rec.get("speed_mph") or 0.0)))
        dist_to_student_stop = _haversine_miles(bus_lat, bus_lon, stop_lat, stop_lon)
        dist_to_school = _haversine_miles(bus_lat, bus_lon, sch_lat, sch_lon)

        if active_dir == "am":
            # Decide if bus is still approaching student's pickup stop OR already picked up & en route to school
            eta_pickup_past = False
            if live_pickup_eta and live_pickup_eta.get("eta_ts"):
                if (time.time() - float(live_pickup_eta["eta_ts"])) > 120 and dist_to_student_stop > 0.18:
                    eta_pickup_past = True
            if not pickup_stop_done and not eta_pickup_past and mins_of_day <= (am_arr_m + 10):
                # Still on AM approach leg to student's pickup stop!
                use_approach_leg = True
                run_type = "am_pickup"
                run_title = f"{active_run_name} · Approaching {active_stop_short}"
                gps_dist_mi = dist_to_student_stop
                if dist_to_student_stop <= 0.05:
                    prog_pct = 100
                    status_code = "at_stop"
                else:
                    prog_pct = 50  # Will be refined by exact route geometry projection below
                    status_code = "approaching" if dist_to_student_stop <= 0.5 else "en_route"
            else:
                # Picked up at student stop -> en route to school
                use_approach_leg = False
                run_type = "to_school"
                run_title = f"{active_run_name} · {active_stop_short} → {school_name}"
                gps_dist_mi = dist_to_school
                if dist_to_school <= 0.10:
                    prog_pct = 100
                    status_code = "at_school"
                else:
                    prog_pct = 50
                    status_code = "en_route_school"
        else:
            # PM Drop-Off run: school -> student stop
            run_type = "pm_dropoff"
            run_title = f"{active_run_name} · {school_short} → {active_stop_short}"
            gps_dist_mi = dist_to_student_stop
            if dist_to_school <= 0.14 and speed_mph <= 3 and mins_of_day < pm_roll_m + 10:
                prog_pct = 0
                status_code = "boarding"
            elif dist_to_student_stop <= 0.05:
                prog_pct = 100
                status_code = "at_stop"
            else:
                prog_pct = 50
                status_code = "approaching" if dist_to_student_stop <= 0.5 else "en_route"
    elif manual_run:
        # User explicitly tapped a specific run chip to inspect its route & schedule
        if active_dir == "am":
            if is_school_day and am_start_m <= mins_of_day <= am_pick_m + 2:
                use_approach_leg = True
                run_type = "am_pickup"
                span_m = max(1.0, float(am_pick_m - am_start_m))
                raw_pct = int(round(((exact_mins_of_day - am_start_m) / span_m) * 100.0))
                prog_pct = max(2, min(95, raw_pct))
                is_due = exact_mins_of_day >= (am_pick_m - 0.5)
                speed_mph = 0
                status_code = "due_now" if is_due else ("approaching" if prog_pct >= 78 else "en_route")
                run_title = f"{active_run_name} · Approaching {active_stop_short}"
            elif is_school_day and (am_pick_m + 2) < mins_of_day <= am_arr_m:
                run_type = "to_school"
                span_m = max(1.0, float(am_arr_m - am_pick_m))
                prog_pct = max(2, min(98, int(round(((exact_mins_of_day - am_pick_m) / span_m) * 100.0))))
                speed_mph = 0
                status_code = "at_school" if mins_of_day >= am_arr_m else "en_route_school"
                run_title = f"{active_run_name} · {active_stop_short} → {school_name}"
            elif is_school_day and 420 <= mins_of_day < am_start_m:
                use_approach_leg = True
                run_type = "am_live_staging"
                prog_pct = 0
                speed_mph = 0
                status_code = "live_morning_staging"
                run_title = f"{active_run_name} · Morning Tracking ({active_stop_short} at {active_run.get('pickup_time')})"
            else:
                run_type = "scheduled"
                prog_pct = 0
                speed_mph = 0
                status_code = "scheduled"
                run_title = f"{active_run_name} · {active_stop_short} ({active_run.get('pickup_time')}) → {school_short} ({active_run.get('dropoff_time')})"
        else:
            if is_school_day and active_run.get("run_id") == today_pm_run.get("run_id") and pm_pick_m <= mins_of_day < pm_roll_m:
                run_type = "pm_dropoff"
                prog_pct = 0
                speed_mph = 0
                status_code = "boarding"
                run_title = f"{active_run_name} · Boarding at {school_name}"
            elif is_school_day and active_run.get("run_id") == today_pm_run.get("run_id") and pm_roll_m <= mins_of_day <= pm_drop_m + 2:
                run_type = "pm_dropoff"
                span_m = max(1.0, float(pm_drop_m - pm_roll_m))
                raw_pct = int(round(((exact_mins_of_day - pm_roll_m) / span_m) * 100.0))
                prog_pct = max(2, min(95, raw_pct))
                is_due = exact_mins_of_day >= (pm_drop_m - 0.5)
                speed_mph = 0
                status_code = "due_now" if is_due else ("approaching" if prog_pct >= 78 else "en_route")
                run_title = f"{active_run_name} · {school_short} → {active_stop_short}"
            elif is_school_day and active_run.get("run_id") == today_pm_run.get("run_id") and (pm_drop_m + 2) < mins_of_day < 1200:
                run_type = "completed"
                prog_pct = 100
                speed_mph = 0
                status_code = "completed"
                run_title = f"{active_run_name} · Drop-Off Complete at {active_stop_short}"
            elif is_school_day and active_run.get("run_id") == today_pm_run.get("run_id") and am_arr_m < mins_of_day < pm_pick_m:
                run_type = "at_school"
                prog_pct = 0
                speed_mph = 0
                status_code = "at_school"
                run_title = f"{active_run_name} · {school_short} → {active_stop_short} ({active_run.get('dropoff_time')})"
            else:
                run_type = "scheduled_pm"
                prog_pct = 0
                speed_mph = 0
                status_code = "scheduled_pm"
                run_title = f"{active_run_name} ({active_days}) · {school_short} ({active_run.get('pickup_time')}) → {active_stop_short} ({active_run.get('dropoff_time')})"
    else:
        # Automatic schedule fallback when live bus GPS transponder is not broadcasting
        eff_am_pick_m = int(live_pickup_eta["eta_mins"]) if (live_pickup_eta and live_pickup_eta.get("eta_mins")) else am_pick_m
        eff_am_arr_m = int(live_dropoff_eta["eta_mins"]) if (live_dropoff_eta and live_dropoff_eta.get("eta_mins")) else am_arr_m
        eff_pm_drop_m = int(live_dropoff_eta["eta_mins"]) if (live_dropoff_eta and live_dropoff_eta.get("eta_mins")) else pm_drop_m
        if not is_school_day:
            run_type = "no_school"
            run_title = (
                f"No School Today · {no_school_reason}"
                if is_calendar_no_school and no_school_reason
                else f"No School Today · Bus Service Resumes {next_school_day_full}"
            )
            status_code = "no_school"
            prog_pct = 0
            speed_mph = 0
        elif 420 <= mins_of_day < am_start_m:
            use_approach_leg = True
            run_type = "am_live_staging"
            run_title = f"{active_run_name} · Morning Tracking ({active_stop_short} at {active_run.get('pickup_time')})"
            prog_pct = 0
            speed_mph = 0
            status_code = "live_morning_staging"
        elif am_start_m <= mins_of_day <= eff_am_pick_m + 2:
            use_approach_leg = True
            run_type = "am_pickup"
            run_title = f"{active_run_name} · Approaching {active_stop_short}"
            span_m = max(1.0, float(eff_am_pick_m - am_start_m))
            raw_pct = int(round(((exact_mins_of_day - am_start_m) / span_m) * 100.0))
            prog_pct = max(2, min(95, raw_pct))
            is_due = exact_mins_of_day >= (eff_am_pick_m - 0.5)
            speed_mph = 0
            status_code = "due_now" if is_due else ("approaching" if prog_pct >= 78 else "en_route")
        elif (eff_am_pick_m + 2) < mins_of_day <= eff_am_arr_m:
            run_type = "to_school"
            run_title = f"{active_run_name} · {active_stop_short} → {school_name}"
            span_m = max(1.0, float(eff_am_arr_m - eff_am_pick_m))
            prog_pct = max(2, min(98, int(round(((exact_mins_of_day - eff_am_pick_m) / span_m) * 100.0))))
            speed_mph = 0
            status_code = "at_school" if mins_of_day >= eff_am_arr_m else "en_route_school"
        elif eff_am_arr_m < mins_of_day < pm_pick_m:
            run_type = "at_school"
            run_title = f"{active_run_name} · {school_short} → {active_stop_short}"
            prog_pct = 0
            speed_mph = 0
            status_code = "at_school"
        elif pm_pick_m <= mins_of_day < pm_roll_m:
            run_type = "pm_dropoff"
            run_title = f"{active_run_name} · Boarding at {school_short} → {active_stop_short}"
            prog_pct = 0
            speed_mph = 0
            status_code = "boarding"
        elif pm_roll_m <= mins_of_day <= eff_pm_drop_m + 2:
            run_type = "pm_dropoff"
            run_title = f"{active_run_name} · {school_short} → {active_stop_short}"
            span_m = max(1.0, float(eff_pm_drop_m - pm_roll_m))
            raw_pct = int(round(((exact_mins_of_day - pm_roll_m) / span_m) * 100.0))
            prog_pct = max(2, min(95, raw_pct))
            is_due = exact_mins_of_day >= (eff_pm_drop_m - 0.5)
            speed_mph = 0
            status_code = "due_now" if is_due else ("approaching" if prog_pct >= 78 else "en_route")
        elif (eff_pm_drop_m + 2) < mins_of_day < 1200:
            run_type = "completed"
            run_title = f"{active_run_name} · Drop-Off Complete at {active_stop_short}"
            prog_pct = 100
            speed_mph = 0
            status_code = "completed"
        else:
            run_type = "scheduled"
            run_title = f"{active_run_name} · Pickup Scheduled at {active_stop_short} ({active_run.get('pickup_time')})"
            prog_pct = 0
            speed_mph = 0
            status_code = "scheduled"

    # Select exact route geometry, streets & street_spans from My Ride K-12 runDetail
    street_spans: list[list[Any]] = []
    if use_approach_leg and active_run.get("approach_geometry"):
        geom_pts = list(active_run["approach_geometry"])
        streets_list = list(active_run.get("approach_streets") or [bus_lot_lbl, active_stop_short])
        street_spans = list(active_run.get("approach_street_spans") or [])
        total_mi = float(active_run.get("approach_miles") or 2.25)
        total_min = float(max(3, am_pick_m - am_start_m))
    elif active_run.get("ride_geometry"):
        geom_pts = list(active_run["ride_geometry"])
        streets_list = list(active_run.get("ride_streets") or [school_short, active_stop_short])
        street_spans = list(active_run.get("ride_street_spans") or [])
        total_mi = float(active_run.get("ride_miles") or 4.5)
        total_min = float(
            max(5, (am_arr_m - am_pick_m) if active_dir == "am" else (pm_drop_m - pm_roll_m))
        )
    else:
        # Fallback to OSRM road route if My Ride K-12 runDetail was empty
        orig_lat, orig_lon = (stop_lat, stop_lon) if active_dir == "am" else (sch_lat, sch_lon)
        dest_lat, dest_lon = (sch_lat, sch_lon) if active_dir == "am" else (stop_lat, stop_lon)
        route_obj, cache_updated = await fetch_bus_fallback_route(
            hass,
            orig_lat,
            orig_lon,
            dest_lat,
            dest_lon,
            default_streets=[school_short, "En Route", active_stop_short],
            route_cache=r_cache,
            timeout=5.0,
        )
        if cache_updated:
            store_dirty = True
        geom_pts = route_obj["geometry"]
        streets_list = route_obj.get("streets") or [school_short, "En Route", active_stop_short]
        total_mi = float(route_obj.get("total_miles", 4.5))
        total_min = float(route_obj.get("total_minutes", 15.0))

    total_pts = len(geom_pts)
    route_nearest_idx = 0
    route_rem_mi: float | None = None
    projected_street = ""

    if has_live_gps and total_pts >= 2:
        # Project actual live GPS coordinates onto route_geometry for accurate progress, remaining road distance & street.
        # Uses a fast local-latitude equirectangular squared distance before computing haversine along route segments.
        best_i = 0
        best_d2 = float("inf")
        cos_lat = 0.7338  # cos(42.78 deg)
        for idx_p, pt_p in enumerate(geom_pts):
            d_la = float(pt_p[0]) - bus_lat
            d_lo = (float(pt_p[1]) - bus_lon) * cos_lat
            d2 = d_la * d_la + d_lo * d_lo
            if d2 < best_d2:
                best_d2 = d2
                best_i = idx_p
        route_nearest_idx = best_i
        off_route_mi = _haversine_miles(bus_lat, bus_lon, float(geom_pts[best_i][0]), float(geom_pts[best_i][1]))
        # Compute cumulative distance covered vs remaining along route_geometry
        dist_covered = 0.0
        dist_remain = 0.0
        for idx_p in range(total_pts - 1):
            seg_d = _haversine_miles(float(geom_pts[idx_p][0]), float(geom_pts[idx_p][1]), float(geom_pts[idx_p + 1][0]), float(geom_pts[idx_p + 1][1]))
            if idx_p < best_i:
                dist_covered += seg_d
            else:
                dist_remain += seg_d
        geom_total_d = max(0.05, dist_covered + dist_remain)
        if status_code not in ("at_stop", "at_school", "boarding"):
            prog_pct = max(2, min(97, int(round((dist_covered / geom_total_d) * 100.0))))
            if gps_dist_mi is not None and gps_dist_mi <= 0.45:
                status_code = "approaching" if status_code in ("en_route", "approaching") else status_code
            elif status_code == "approaching" and (gps_dist_mi or 0) > 0.55 and dist_remain > 0.65:
                status_code = "en_route"
        if off_route_mi <= 0.35:
            route_rem_mi = round(dist_remain + off_route_mi, 2)
        elif gps_dist_mi is not None:
            # Inflate straight-line haversine by 1.25x road factor when bus detours far off the polyline
            route_rem_mi = round(gps_dist_mi * 1.25, 2)
        # Lookup exact street name at best_i from street_spans
        if street_spans:
            for sp_idx, sp_name in street_spans:
                if int(sp_idx) <= best_i:
                    projected_street = str(sp_name)
                else:
                    break
            if projected_street and off_route_mi > 0.25:
                projected_street = f"Near {projected_street}"
    else:
        # Without live GPS, interpolate bus coordinates linearly along the active route polyline
        pt_idx = min(total_pts - 1, max(0, int(round((prog_pct / 100.0) * max(1, total_pts - 1)))))
        route_nearest_idx = pt_idx
        bus_lat, bus_lon = geom_pts[pt_idx][0], geom_pts[pt_idx][1]

    b_state["run_type"] = run_type
    b_state["progress_pct"] = prog_pct
    b_state["status_code"] = status_code
    b_state["speed_mph"] = speed_mph

    # Build dynamic route checkpoints along the active My Ride K-12 route (0%, 25%, 50%, 75%, 100%)
    if use_approach_leg:
        origin_label = bus_lot_lbl
        origin_short = "Bus Lot"
        destination_label = f"{active_stop_short} ({active_run.get('pickup_time')} Pickup)"
        destination_short = active_stop_short
    elif active_dir == "am":
        origin_label = f"{active_stop_short} ({active_run.get('pickup_time')} Pickup)"
        origin_short = active_stop_short
        destination_label = f"{school_name} ({active_run.get('dropoff_time')} Arrival)"
        destination_short = school_short
    else:
        origin_label = f"{school_name} ({active_run.get('pickup_time')} Dismissal)"
        origin_short = school_short
        destination_label = f"{active_stop_short} ({active_run.get('dropoff_time')} Drop-Off)"
        destination_short = active_stop_short

    # Sample three representative intermediate street names for the 25%, 50%, and 75% progress markers
    mid_streets = [s for s in streets_list if s.lower() not in (f"{school_short.lower()} bus loop", "bus lot", "bus garage driveway", active_stop_short.lower())]
    if len(mid_streets) >= 3:
        m1 = mid_streets[max(0, int(len(mid_streets) * 0.2))]
        m2 = mid_streets[max(1, int(len(mid_streets) * 0.5))]
        m3 = mid_streets[min(len(mid_streets) - 1, int(len(mid_streets) * 0.8))]
    elif len(mid_streets) == 2:
        m1, m2, m3 = mid_streets[0], f"{mid_streets[0]} / {mid_streets[1]}", mid_streets[1]
    elif len(mid_streets) == 1:
        m1, m2, m3 = mid_streets[0], mid_streets[0], mid_streets[0]
    else:
        m1, m2, m3 = "Route Start", "Mid-Route", "Approaching"

    if use_approach_leg:
        cp_defs = [
            (f"🚌 {bus_lot_lbl}", "Bus Lot", False, False),
            (f"🚏 {m1}", m1, False, False),
            (f"🚏 {m2}", m2, False, False),
            (f"🚏 {m3}", m3, False, False),
            (f"🏠 {active_stop_short} ({active_run.get('pickup_time')})", active_stop_short, False, True),
        ]
    elif active_dir == "am":
        cp_defs = [
            (f"🏠 {active_stop_short} ({active_run.get('pickup_time')})", active_stop_short, False, True),
            (f"🚏 {m1}", m1, False, False),
            (f"🚏 {m2}", m2, False, False),
            (f"🚏 {m3}", m3, False, False),
            (f"🏫 {school_full_lbl}", school_short, True, False),
        ]
    else:
        cp_defs = [
            (f"🏫 {school_full_lbl}", school_short, True, False),
            (f"🚏 {m1}", m1, False, False),
            (f"🚏 {m2}", m2, False, False),
            (f"🚏 {m3}", m3, False, False),
            (f"📍 {active_stop_short} ({active_run.get('dropoff_time')})", active_stop_short, False, True),
        ]

    stop_fractions = [0.0, 0.25, 0.50, 0.75, 1.0]
    route_stops: list[dict[str, Any]] = []
    for idx_s, frac in enumerate(stop_fractions):
        s_i = min(total_pts - 1, max(0, int(round(frac * (total_pts - 1)))))
        cp_name, cp_short, is_sch, is_st = cp_defs[idx_s]
        route_stops.append({
            "index": idx_s,
            "name": cp_name,
            "short_name": cp_short,
            "fraction": int(frac * 100),
            "latitude": geom_pts[s_i][0],
            "longitude": geom_pts[s_i][1],
            "passed": prog_pct >= int(frac * 100),
            "is_home_stop": is_st,
            "is_school": is_sch,
        })

    rem_frac = max(0.0, (100.0 - prog_pct) / 100.0)
    if has_live_gps and route_rem_mi is not None:
        miles_remaining = route_rem_mi
    elif has_live_gps and gps_dist_mi is not None:
        miles_remaining = round(gps_dist_mi, 2)
    else:
        miles_remaining = round(total_mi * rem_frac, 2)

    # Compute live ETA minutes remaining (priority: SignalR NewETA -> live GPS distance/speed -> schedule)
    target_live_eta = live_pickup_eta if use_approach_leg else live_dropoff_eta
    if target_live_eta and target_live_eta.get("eta_ts") is not None:
        mins_remaining = max(0, int(round((float(target_live_eta["eta_ts"]) - time.time()) / 60.0)))
    elif has_live_gps:
        if status_code in ("at_stop", "at_school"):
            mins_remaining = 0
        else:
            # Neighborhood bus average including stop dwells ~14 mph
            eff_mph = max(12.0, min(28.0, float(speed_mph) if speed_mph >= 10 else 14.5))
            mins_remaining = max(1, int(round((miles_remaining / eff_mph) * 60.0)))
    else:
        mins_remaining = max(0, int(round(total_min * rem_frac)))
        if run_type in ("am_pickup", "pm_dropoff") and int(active_run.get("stop_eta_minutes") or 0) > 0:
            mins_remaining = int(active_run["stop_eta_minutes"])

    stops_remaining = sum(1 for stp in route_stops[1:] if not stp["passed"])

    # Compute Scheduled vs. Actual/Estimated Pickup & Dropoff Times
    sched_pickup_mins = int(active_run.get("scheduled_pickup_mins") or active_run.get("pickup_mins") or am_pick_m)
    sched_pickup_time = str(active_run.get("scheduled_pickup_time") or active_run.get("pickup_time") or _mins_to_clock(sched_pickup_mins))
    sched_dropoff_mins = int(active_run.get("scheduled_dropoff_mins") or active_run.get("dropoff_mins") or (am_arr_m if active_dir == "am" else pm_drop_m))
    sched_dropoff_time = str(active_run.get("scheduled_dropoff_time") or active_run.get("dropoff_time") or _mins_to_clock(sched_dropoff_mins))

    est_pickup_mins = int(active_run.get("pickup_mins") or sched_pickup_mins)
    est_pickup_time = str(active_run.get("pickup_time") or sched_pickup_time)
    est_dropoff_mins = int(active_run.get("dropoff_mins") or sched_dropoff_mins)
    est_dropoff_time = str(active_run.get("dropoff_time") or sched_dropoff_time)

    if live_pickup_eta and live_pickup_eta.get("eta_mins") is not None:
        est_pickup_mins = int(live_pickup_eta["eta_mins"])
        est_pickup_time = str(live_pickup_eta.get("eta_time_str") or _mins_to_clock(est_pickup_mins))
    elif has_live_gps and use_approach_leg and status_code not in ("at_stop",):
        est_pickup_mins = int(round(exact_mins_of_day + mins_remaining))
        est_pickup_time = _mins_to_clock(est_pickup_mins)

    pickup_delay_min = est_pickup_mins - sched_pickup_mins

    if live_dropoff_eta and live_dropoff_eta.get("eta_mins") is not None:
        est_dropoff_mins = int(live_dropoff_eta["eta_mins"])
        est_dropoff_time = str(live_dropoff_eta.get("eta_time_str") or _mins_to_clock(est_dropoff_mins))
    elif has_live_gps and (run_type in ("to_school", "pm_dropoff")) and status_code not in ("at_stop", "at_school", "boarding"):
        est_dropoff_mins = int(round(exact_mins_of_day + mins_remaining))
        est_dropoff_time = _mins_to_clock(est_dropoff_mins)
    elif use_approach_leg and pickup_delay_min != 0:
        # Propagate pickup delay to estimated school arrival just like My Ride K-12 does
        est_dropoff_mins = sched_dropoff_mins + pickup_delay_min
        est_dropoff_time = _mins_to_clock(est_dropoff_mins)

    dropoff_delay_min = est_dropoff_mins - sched_dropoff_mins
    pickup_differs = bool(est_pickup_time and sched_pickup_time and est_pickup_time != sched_pickup_time)
    dropoff_differs = bool(est_dropoff_time and sched_dropoff_time and est_dropoff_time != sched_dropoff_time)
    est_ride_minutes = max(1, est_dropoff_mins - est_pickup_mins)

    primary_delay_min = pickup_delay_min if use_approach_leg else dropoff_delay_min
    delay_status = "delayed" if primary_delay_min >= 1 else ("early" if primary_delay_min <= -1 else "on_time")
    b_state["delay_min"] = primary_delay_min

    tracking_source = "live_gps" if has_live_gps else ("live_eta" if (live_pickup_eta or live_dropoff_eta) else "schedule")

    # Update destination_label with actual vs scheduled pickup/dropoff time if it differs
    if use_approach_leg:
        destination_label = (
            f"{active_stop_short} ({est_pickup_time}, was {sched_pickup_time})"
            if pickup_differs
            else f"{active_stop_short} ({sched_pickup_time} Pickup)"
        )
    elif active_dir == "am":
        origin_label = (
            f"{active_stop_short} ({est_pickup_time}, was {sched_pickup_time})"
            if pickup_differs
            else f"{active_stop_short} ({sched_pickup_time} Pickup)"
        )
        destination_label = (
            f"{school_name} ({est_dropoff_time}, was {sched_dropoff_time})"
            if dropoff_differs
            else f"{school_name} ({sched_dropoff_time} Arrival)"
        )
    else:
        destination_label = (
            f"{active_stop_short} ({est_dropoff_time}, was {sched_dropoff_time})"
            if dropoff_differs
            else f"{active_stop_short} ({sched_dropoff_time} Drop-Off)"
        )

    # Resolve display street name (priority: SignalR address -> projected street span -> status fallback)
    st_idx = min(len(streets_list) - 1, max(0, int(round((prog_pct / 100.0) * (len(streets_list) - 1)))))
    if has_live_gps and live_bus_addr:
        current_street = live_bus_addr
    elif has_live_gps and projected_street:
        current_street = projected_street
    elif status_code in ("at_school", "boarding", "scheduled_pm"):
        current_street = school_full_lbl
    elif status_code == "scheduled":
        current_street = f"{active_stop_short} → {school_name}"
    elif status_code in ("at_stop", "completed"):
        current_street = f"{active_stop_short} ({active_stop_full})"
    elif status_code == "due_now":
        current_street = f"Approaching {active_stop_short}"
    else:
        current_street = streets_list[st_idx]

    eta_clock = est_pickup_time if use_approach_leg else (
        est_dropoff_time if run_type in ("to_school", "pm_dropoff")
        else time.strftime("%I:%M %p", time.localtime(time.time() + mins_remaining * 60)).lstrip("0")
    )

    am_bus_lbl = today_am_run.get("bus_number", "AM Bus")
    am_stop_lbl = today_am_run.get("stop_address", default_am_stop)
    am_pick_lbl = est_pickup_time if (active_dir == "am" and pickup_differs) else today_am_run.get("pickup_time", "7:55 AM")
    am_arr_lbl = est_dropoff_time if (active_dir == "am" and dropoff_differs) else today_am_run.get("dropoff_time", "8:20 AM")

    pm_bus_lbl = today_pm_run.get("bus_number", "PM Bus")
    pm_stop_lbl = today_pm_run.get("stop_address", default_pm_stop)
    pm_pick_lbl = today_pm_run.get("pickup_time", "2:50 PM")
    pm_drop_lbl = est_dropoff_time if (active_dir == "pm" and dropoff_differs) else today_pm_run.get("dropoff_time", "3:15 PM")

    # Compose user-facing hero badge, status line, and ETA display copy per status_code
    src_prefix = "🟢 LIVE GPS" if has_live_gps else ("📡 LIVE ETA" if tracking_source == "live_eta" else "⏱️ SCHEDULE EST.")
    delay_tag = (
        f" · DELAYED +{primary_delay_min}M" if primary_delay_min >= 1
        else (f" · EARLY {abs(primary_delay_min)}M" if primary_delay_min <= -1 else "")
    )

    if status_code == "no_school":
        status_badge = "NO SCHOOL · CALENDAR" if is_calendar_no_school else "NO SCHOOL · WEEKEND"
        reason_lbl = no_school_reason if is_calendar_no_school and no_school_reason else wday_abbr
        status_label = f"No school today ({reason_lbl}) · Bus tracking resumes {next_school_day_full} 7:00 AM – 8:20 AM ({am_bus_lbl} at {am_stop_lbl}, {sched_pickup_time})"
        hero_eta_main = "NO SCHOOL"
        hero_eta_sub = f"Resumes {next_school_day_label} · {sched_pickup_time}"
        miles_remaining = 0.0
        mins_remaining = 0
        stops_remaining = 0
    elif status_code == "live_morning_staging":
        mins_to_pickup = max(1, est_pickup_mins - mins_of_day)
        mins_to_rollout = max(1, am_start_m - mins_of_day)
        rollout_str = str(today_am_run.get("approach_start_time") or "7:45 AM")
        other_note = f" (currently on {bus_on_other_run})" if bus_on_other_run else ""
        status_badge = f"{src_prefix} · PICKUP IN {mins_to_pickup} MIN{delay_tag}"
        status_label = (
            f"SignalR {'connected' if sr_connected else 'connecting'} · {active_bus}{other_note} scheduled to depart {bus_lot_lbl} in {mins_to_rollout} min ({rollout_str}) "
            f"→ {active_stop_short} pickup at {est_pickup_time}" + (f" (was {sched_pickup_time})" if pickup_differs else "")
        )
        hero_eta_main = f"{mins_to_pickup} MIN"
        hero_eta_sub = f"Pickup {est_pickup_time} (was {sched_pickup_time})" if pickup_differs else f"Pickup {sched_pickup_time} ({active_stop_short})"
        current_street = f"Other Run: {bus_on_other_run}" if bus_on_other_run else bus_lot_lbl
        mins_remaining = mins_to_pickup
    elif status_code == "at_school":
        status_badge = f"{src_prefix} · ARRIVED {school_short.upper()}" if has_live_gps else f"AT {school_short.upper()} · IN SESSION"
        if active_dir == "am":
            status_label = (
                f"Morning drop-off completed ({am_bus_lbl} at {est_dropoff_time}"
                + (f", was {sched_dropoff_time}" if dropoff_differs else "")
                + f") · Afternoon {pm_bus_lbl} departs {school_short} at {pm_pick_lbl} for {pm_stop_lbl}"
            )
            hero_eta_main = "ARRIVED"
            hero_eta_sub = f"{school_short} {est_dropoff_time} (was {sched_dropoff_time})" if dropoff_differs else f"Arrived {school_short} {est_dropoff_time}"
            miles_remaining = 0.0
            mins_remaining = 0
            stops_remaining = 0
        else:
            status_label = f"Morning drop-off completed ({am_bus_lbl} at {am_arr_lbl}) · Afternoon {active_bus} ({active_run_name}) departs {school_short} at {pm_pick_lbl} for {active_stop_short}"
            hero_eta_main = str(est_dropoff_time)
            hero_eta_sub = f"Est. {active_stop_short} {est_dropoff_time} (was {sched_dropoff_time})" if dropoff_differs else f"Est. {active_stop_short} Drop-Off"
    elif status_code == "boarding":
        status_badge = f"{src_prefix} · BOARDING" if has_live_gps else f"BOARDING · {active_bus.upper()}"
        status_label = f"{active_bus} ({active_run_name}) loading at {school_short} Bus Loop ({pm_pick_lbl}) · Destination: {active_stop_short}"
        hero_eta_main = str(est_dropoff_time)
        hero_eta_sub = f"Est. {active_stop_short} {est_dropoff_time} (was {sched_dropoff_time})" if dropoff_differs else f"Est. {active_stop_short} Arrival"
    elif status_code == "en_route_school":
        mins_to_sch = mins_remaining if (has_live_gps or live_dropoff_eta) else max(1, est_dropoff_mins - mins_of_day)
        status_badge = f"{src_prefix} · TO {school_short.upper()}{delay_tag}"
        status_label = f"Picked up at {active_stop_short} ({est_pickup_time}) · {active_bus} en route on {current_street} to {school_short} ({mins_to_sch} min)"
        hero_eta_main = f"{mins_to_sch} MIN"
        hero_eta_sub = f"{school_short} {est_dropoff_time} (was {sched_dropoff_time})" if dropoff_differs else f"Arrives {school_short} {est_dropoff_time}"
        mins_remaining = mins_to_sch
    elif status_code == "completed":
        status_badge = "DROP-OFF COMPLETE"
        status_label = f"{active_bus} afternoon drop-off completed at {active_stop_short} ({pm_drop_lbl}) · Next morning pickup: {am_bus_lbl} at {am_stop_lbl} ({today_am_run.get('pickup_time', '7:55 AM')})"
        hero_eta_main = today_am_run.get("pickup_time", "7:55 AM")
        hero_eta_sub = f"Next Pickup ({am_stop_lbl})"
        miles_remaining = 0.0
        mins_remaining = 0
        stops_remaining = 0
    elif status_code == "scheduled_pm":
        status_badge = f"{active_bus.upper()} · {active_days.upper()}"
        status_label = f"{active_run_name} ({active_days}) · Departs {school_short} at {active_run.get('pickup_time')} → Drop-Off at {active_stop_short} ({active_run.get('dropoff_time')})"
        hero_eta_main = str(active_run.get("dropoff_time") or pm_drop_lbl)
        hero_eta_sub = f"Dest: {active_stop_short}"
    elif status_code == "scheduled":
        status_badge = (
            "NO BUS RUN · NO SCHOOL"
            if not is_school_day
            else f"SCHEDULED · {active_run.get('pickup_time', sched_pickup_time)}"
        )
        status_label = (
            f"No School Today ({no_school_reason or wday_abbr}) · Next morning pickup {next_school_day_full}: {am_bus_lbl} at {am_stop_lbl} ({today_am_run.get('pickup_time', '7:55 AM')})"
            if not is_school_day
            else f"Scheduled morning pickup: {active_bus} at {active_stop_short} at {active_run.get('pickup_time', sched_pickup_time)} (Arrives {school_short} {active_run.get('dropoff_time', sched_dropoff_time)})"
        )
        hero_eta_main = str(active_run.get("pickup_time") or sched_pickup_time)
        hero_eta_sub = f"Next Pickup {next_school_day_label}" if not is_school_day else f"Pickup at {active_stop_short}"
    elif status_code == "at_stop":
        status_badge = f"{src_prefix} · AT {active_stop_short.upper()}"
        status_label = f"{active_bus} arrived at {active_stop_full}"
        hero_eta_main = "ARRIVED"
        hero_eta_sub = f"At {active_stop_short} Now"
    elif status_code == "due_now":
        sched_t = sched_pickup_time if active_dir == "am" else sched_dropoff_time
        est_t = est_pickup_time if active_dir == "am" else est_dropoff_time
        diff_now = pickup_differs if active_dir == "am" else dropoff_differs
        status_badge = f"{src_prefix} · DUE AT {active_stop_short.upper()}{delay_tag}"
        status_label = (
            f"{active_bus} due at {active_stop_short} (est. {est_t}, was {sched_t} · waiting for live GPS)"
            if diff_now
            else f"{active_bus} due at {active_stop_short} (scheduled {sched_t} · no live GPS yet)"
        )
        hero_eta_main = "DUE NOW"
        hero_eta_sub = f"Est. {est_t} (was {sched_t})" if diff_now else f"Sched. {sched_t}"
    elif mins_remaining <= 2 or prog_pct >= 78:
        status_badge = f"{src_prefix} · APPROACHING{delay_tag}"
        eta_txt = "< 1 min away" if mins_remaining <= 0 else f"{mins_remaining} min away"
        status_label = f"{active_bus} approaching {active_stop_short} on {current_street} · {eta_txt}"
        hero_eta_main = "< 1 MIN" if mins_remaining <= 0 else f"{mins_remaining} MIN"
        diff_act = pickup_differs if use_approach_leg else dropoff_differs
        sched_act = sched_pickup_time if use_approach_leg else sched_dropoff_time
        hero_eta_sub = f"Est. {eta_clock} (was {sched_act})" if diff_act else f"Est. {active_stop_short} {eta_clock}"
    else:
        status_badge = f"{src_prefix} · EN ROUTE{delay_tag}"
        status_label = f"{active_bus} en route on {current_street} · {mins_remaining} min to {active_stop_short}"
        hero_eta_main = f"{mins_remaining} MIN"
        diff_act = pickup_differs if use_approach_leg else dropoff_differs
        sched_act = sched_pickup_time if use_approach_leg else sched_dropoff_time
        hero_eta_sub = f"Est. {eta_clock} (was {sched_act})" if diff_act else f"Est. {active_stop_short} {eta_clock}"

    # Fetch Today's Unified Weather Forecast (NWS + Open-Meteo + HA fallback) and refresh 10-min disk cache
    weather_payload = await async_get_unified_weather(hass, cfg)
    now_ts = time.time()
    if isinstance(weather_payload, dict) and (now_ts - float(w_cache.get("ts", 0)) > 600):
        w_cache["data"] = weather_payload
        w_cache["ts"] = now_ts
        store_dirty = True

    if store_dirty:
        await hass.async_add_executor_job(_save_school_store, s_store)

    # Build display header label for enrolled student(s) and grade
    st_list = myride.get("students") if isinstance(myride.get("students"), list) else []
    if st_list:
        names_str = " & ".join(str(x.get("first_name") or "").strip() for x in st_list if isinstance(x, dict) and x.get("first_name"))
        grade_str = str(st_list[0].get("grade") or "").strip() if isinstance(st_list[0], dict) else ""
        students_label = f"{names_str} (Grade {grade_str})" if (names_str and grade_str) else (names_str or "Students")
    else:
        students_label = sch_prof.get("students_label") or "Students"

    # Project full runs list into compact chip metadata for the dashboard run selector
    runs_ui_list: list[dict[str, Any]] = []
    for r in all_runs:
        if not isinstance(r, dict):
            continue
        r_dir = str(r.get("direction") or "am")
        runs_ui_list.append({
            "run_id": r.get("run_id"),
            "run_name": r.get("run_name"),
            "direction": r_dir,
            "days": r.get("days"),
            "bus_number": r.get("bus_number"),
            "driver_name": r.get("driver_name"),
            "pickup_time": r.get("pickup_time"),
            "dropoff_time": r.get("dropoff_time"),
            "stop_address": r.get("stop_address"),
            "stop_address_full": r.get("stop_address_full"),
            "stop_lat": r.get("stop_lat"),
            "stop_lon": r.get("stop_lon"),
            "is_active": r.get("run_id") == active_run.get("run_id"),
            "is_today": is_school_day and (r.get("run_id") in (today_am_run.get("run_id"), today_pm_run.get("run_id"))),
        })

    # Advise an adaptive frontend polling interval: off-hours 0s, live approach 5-10s, staging/idle 20-60s
    if not in_poll_window:
        refresh_interval_sec = 0
    elif has_live_gps:
        refresh_interval_sec = 5 if (status_code in ("approaching", "due_now", "at_stop") or mins_remaining <= 5) else 10
    elif run_type in ("am_pickup", "pm_dropoff") and (
        status_code in ("approaching", "due_now", "at_stop")
        or mins_remaining <= 3
        or miles_remaining <= 0.8
    ):
        refresh_interval_sec = 10
    elif status_code in ("en_route", "en_route_school") or (run_type in ("am_pickup", "pm_dropoff") and mins_remaining <= 8):
        refresh_interval_sec = 15
    elif status_code in ("live_morning_staging", "boarding"):
        refresh_interval_sec = 20
    else:
        refresh_interval_sec = 60

    return web.json_response({
        "ok": True,
        "action_result": action_res,
        "server_time": int(time.time()),
        "schools_catalog": list(LOCAL_SCHOOL_CATALOG.values()),
        "config": cfg,
        "myride": {
            "email": myride.get("email", ""),
            "district": myride.get("district", district_lbl),
            "tenant_id": myride.get("tenant_id", ""),
            "connected": bool(myride.get("connected")),
            "cloud_authenticated": bool(myride.get("cloud_authenticated")),
            "signalr_connected": sr_connected,
            "sync_mode": myride.get("sync_mode", ""),
            "last_sync_at": myride.get("last_sync_at", 0),
            "students": st_list,
        },
        "bus_tracker": {
            "is_school_day": is_school_day,
            "is_weekend": is_weekend,
            "is_calendar_no_school": is_calendar_no_school,
            "no_school_reason": no_school_reason,
            "no_school_source": no_school_source,
            "special_schedule": special_schedule,
            "next_school_date_iso": next_school_date_iso,
            "next_school_day_short": next_school_day_short,
            "next_school_day_label": next_school_day_label,
            "next_school_day_full": next_school_day_full,
            "day_of_week": wday_abbr,
            "is_live_morning_window": is_live_morning_window,
            "live_window_label": "7:00 AM – 8:20 AM",
            "am_approach_start_mins": am_start_m,
            "am_pickup_mins": am_pick_m,
            "am_arrival_mins": am_arr_m,
            "bus_number": active_bus,
            "driver_name": active_driver,
            "students_label": students_label,
            "selected_run_id": selected_run_id,
            "active_run_id": active_run.get("run_id"),
            "active_run_name": active_run_name,
            "active_run_direction": active_dir,
            "active_run_days": active_days,
            "active_stop_name": active_stop_full,
            "active_stop_short": active_stop_short,
            "active_stop_time": est_pickup_time if active_dir == "am" else est_dropoff_time,
            "active_stop_scheduled_time": sched_pickup_time if active_dir == "am" else sched_dropoff_time,
            "scheduled_pickup_time": sched_pickup_time,
            "estimated_pickup_time": est_pickup_time,
            "pickup_delay_min": pickup_delay_min,
            "pickup_differs": pickup_differs,
            "scheduled_dropoff_time": sched_dropoff_time,
            "estimated_dropoff_time": est_dropoff_time,
            "dropoff_delay_min": dropoff_delay_min,
            "dropoff_differs": dropoff_differs,
            "est_ride_minutes": est_ride_minutes,
            "delay_min": primary_delay_min,
            "delay_status": delay_status,
            "tracking_source": tracking_source,
            "signalr_connected": sr_connected,
            "gps_age_sec": gps_age_sec,
            "bus_heading": bus_heading,
            "bus_heading_cardinal": _heading_to_cardinal(bus_heading),
            "bus_on_other_run": bus_on_other_run,
            "route_nearest_idx": route_nearest_idx,
            "active_stop_lat": stop_lat,
            "active_stop_lon": stop_lon,
            "origin_label": origin_label,
            "destination_label": destination_label,
            "origin_short": origin_short,
            "destination_short": destination_short,
            "am_summary_pill": (
                f"{am_bus_lbl} · {am_stop_lbl} ({est_pickup_time}, was {sched_pickup_time})"
                if (active_dir == "am" and pickup_differs)
                else f"{am_bus_lbl} · {am_stop_lbl} ({am_pick_lbl})"
            ),
            "pm_summary_pill": (
                f"{pm_bus_lbl} · {pm_stop_lbl} ({est_dropoff_time}, was {sched_dropoff_time})"
                if (active_dir == "pm" and dropoff_differs)
                else f"{pm_bus_lbl} · {pm_stop_lbl} ({pm_drop_lbl})"
            ),
            "all_runs": runs_ui_list,
            "run_type": run_type,
            "run_title": run_title,
            "status_code": status_code,
            "status_badge": status_badge,
            "status_label": status_label,
            "hero_eta_main": hero_eta_main,
            "hero_eta_sub": hero_eta_sub,
            "has_live_gps": has_live_gps,
            "progress_pct": prog_pct,
            "latitude": bus_lat,
            "longitude": bus_lon,
            "current_street": current_street,
            "speed_mph": speed_mph,
            "miles_remaining": miles_remaining,
            "minutes_remaining": mins_remaining,
            "stops_remaining": stops_remaining,
            "eta_clock": eta_clock,
            "total_miles": round(total_mi, 2),
            "total_minutes": round(total_min, 1),
            "route_geometry": geom_pts,
            "route_stops": route_stops,
            "refresh_interval_sec": refresh_interval_sec,
            "updated_at": int(b_state.get("updated_at") or time.time()),
        },
        "weather": weather_payload,
    })

