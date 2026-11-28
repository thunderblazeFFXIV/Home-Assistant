"""Home Operations & HA Maintenance domain orchestrator.

Handles cross-cutting Home Assistant operational endpoints:
- Kids AI morning briefing & TTS replay (``morning_briefing``)
- 3D House Map person-room overrides & Leviton cloud probe (``house_map``)
- Google Calendar reload/enable/prune maintenance (``calendar_sync``)
- HA registry hygiene, light groups, automation categories & Nest motion
  diagnostics (``sync_device_metadata``, ``reload_automations``,
  ``setup_light_groups``, ``check_nest_motion``, ``categorize_automations``,
  ``polish_ha_registries``)
- Gemini Assist exposure policy & preferred pipeline setup (``gemini_setup``)
- Per-user seasonal theme config & birthday auto-trigger (``theme_hub``)
- Lightweight Google Translate TTS audio proxy (``tts_audio``)

Persistent JSON state lives under ``/config/.storage/``:
``morning_briefing_history.json``, ``house_3d_map.json``, and
``seasonal_theme.json``.
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import json
import os
import re
import time
from typing import Any
from zoneinfo import ZoneInfo

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import admin, env_config, profile_config
from .dashboards import (
    _ensure_global_theme_extra_module,
    _ensure_house_map_dashboard,
)
from .helpers.home_helpers import (
    ASSIST_ENTITY_ALIASES,
    ASSIST_LOCK_ONLY_SCRIPTS,
    THEME_BIRTHDAY_STRINGS,
    apply_birthday_theme_rule,
    is_no_school_calendar_event,
    is_special_school_schedule_event,
    normalize_theme_entry,
    normalize_theme_store,
    normalize_theme_user_id,
    parse_birthday_mmdd_list,
    resolve_assist_exposure_targets,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _pooled_session,
    hub_storage_path,
    load_storage_json_sync,
    now_ny,
    save_storage_json_sync,
)

# ---------------------------------------------------------------------------
# Kids Morning Briefing (Gemini AI + TTS)
# ---------------------------------------------------------------------------


async def _run_morning_family_briefing(
    hass: HomeAssistant,
    media_player_entity_id: str | list[str] = "media_player.downstairs",
    voice: str = "sulafat",
    dry_run: bool = False,
) -> dict[str, Any]:
    """Generate and optionally broadcast the kids' AI morning briefing via TTS.

    Pulls live weather, outfit advice, and bus timing from the local
    ``school_hub`` endpoint, inspects today's school/household calendars to
    skip playback on No School days, generates a brief spoken script via
    ``ai_task.google_ai_task`` (with a deterministic fallback), and speaks it
    via ``tts.google_ai_tts``.

    Args:
        hass: Active Home Assistant instance.
        media_player_entity_id: Target media player entity ID or list of IDs.
        voice: Google AI TTS voice name (defaults to ``"sulafat"``).
        dry_run: When ``True``, builds the briefing text without calling TTS
            or writing history.

    Returns:
        Result dictionary containing ``ok``, ``dry_run``, ``used_ai``,
        ``spoken``, ``media_player``, ``voice``, ``briefing_text``, and
        ``errors`` (plus ``skipped_no_school`` / ``no_school_reason`` when
        skipped, or ``facts`` when generated).

    Side effects:
        Performs a loopback GET to ``school_hub``, calls HA ``calendar``,
        ``ai_task``, and ``tts`` services, and atomically appends to
        ``.storage/morning_briefing_history.json`` on successful playback.
    """
    from datetime import datetime
    from . import profile_config
    from .shared import get_local_tz

    # Resolve household profile settings and local timezone for today's briefing window
    errors: list[str] = []
    now_local = datetime.now(get_local_tz(hass))
    hh_prof = profile_config.get_household_profile()
    primary_cal = hh_prof.get("primary_calendar_entity") or ""
    school_cal = hh_prof.get("school_calendar_entity") or "calendar.school"
    briefing_kws = hh_prof.get("morning_briefing_keywords") or ["school", "kids", "bus", "recess", "half day", "delay"]
    recipients = hh_prof.get("morning_briefing_recipients") or ""
    audience = hh_prof.get("morning_briefing_audience") or "the kids"
    greeting_target = f"Good morning {recipients}!" if recipients else "Good morning!"
    session = async_get_clientsession(hass)

    # Pull weather, outfit advice, and active bus stop via loopback so briefing shares school_hub's cache
    school_data: dict[str, Any] = {}
    try:
        async with session.get(
            "http://127.0.0.1:8123/api/home_hub/status?action=school_hub&cmd=status",
            timeout=aiohttp.ClientTimeout(total=15.0),
        ) as resp:
            if resp.status == 200:
                school_data = await resp.json()
    except Exception as err:
        # Continue with partial context if school_hub is slow or temporarily unavailable
        errors.append(f"school_fetch_error: {err}")

    # Collect today's kid-relevant calendar events and detect No School / Recess / Half Day / Delay
    kid_events: list[str] = []
    no_school_today = False
    no_school_reason = ""
    special_schedule = ""
    try:
        day_start = now_local.replace(hour=0, minute=0, second=0, microsecond=0).isoformat()
        day_end = now_local.replace(hour=23, minute=59, second=59, microsecond=0).isoformat()
        target_cals = [c for c in (school_cal, primary_cal, "calendar.holidays_in_united_states", "calendar.birthdays") if c]
        check_cal_ids = [
            st.entity_id
            for st in hass.states.async_all("calendar")
            if st.entity_id in target_cals
            and st.state not in ("unavailable", "unknown")
        ]
        if check_cal_ids:
            cal_res = await hass.services.async_call(
                "calendar",
                "get_events",
                {"entity_id": check_cal_ids, "start_date_time": day_start, "end_date_time": day_end},
                blocking=True,
                return_response=True,
            )
            if isinstance(cal_res, dict):
                seen_ev: set[str] = set()
                for cid in target_cals:
                    cval = cal_res.get(cid)
                    evs = cval.get("events") if isinstance(cval, dict) else []
                    for ev in (evs or []):
                        summ = str(ev.get("summary") or "").strip()
                        low_s = summ.lower()
                        if not summ:
                            continue
                        st_raw = str(ev.get("start") or "")
                        is_all_day_ev = "T" not in st_raw
                        # Flag No School days (holidays, breaks, conference days) so the briefing is suppressed
                        if is_no_school_calendar_event(cid, summ, is_all_day=is_all_day_ev, primary_calendar_id=primary_cal, school_calendar_id=school_cal):
                            no_school_today = True
                            if not no_school_reason:
                                no_school_reason = summ
                        # Capture special schedules (early dismissal, half day, delay) to mention alongside bus timing
                        if is_special_school_schedule_event(summ) and not special_schedule:
                            special_schedule = summ
                        # Only read School, Birthdays, and Holidays aloud to the kids (skip adult family events unless school-related)
                        if primary_cal and cid == primary_cal and not any(
                            k in low_s for k in briefing_kws
                        ):
                            continue
                        if low_s in seen_ev:
                            continue
                        seen_ev.add(low_s)
                        st_raw = str(ev.get("start") or "")
                        if "T" in st_raw:
                            try:
                                dt_ev = datetime.fromisoformat(st_raw)
                                t_lbl = dt_ev.strftime("%I:%M %p").lstrip("0")
                                kid_events.append(f"{summ} at {t_lbl}")
                            except Exception:
                                kid_events.append(summ)
                        else:
                            kid_events.append(f"{summ} (all day)")
    except Exception as err:
        # Record calendar errors but avoid crashing briefing generation
        errors.append(f"calendar_fetch_error: {err}")

    # Short-circuit before calling Gemini or TTS when today is a No School day
    if no_school_today:
        return {
            "ok": len(errors) == 0,
            "dry_run": dry_run,
            "used_ai": False,
            "spoken": False,
            "skipped_no_school": True,
            "no_school_reason": no_school_reason,
            "media_player": media_player_entity_id,
            "voice": voice,
            "briefing_text": "",
            "errors": errors,
        }

    # Extract concise weather, outfit & bus context from school_hub payload
    wx = school_data.get("weather") if isinstance(school_data.get("weather"), dict) else {}
    wx_cur = wx.get("current") if isinstance(wx.get("current"), dict) else {}
    wx_tod = wx.get("today") if isinstance(wx.get("today"), dict) else {}
    wx_outfits = wx.get("outfit_advisor") if isinstance(wx.get("outfit_advisor"), list) else []
    bt = school_data.get("bus_tracker") if isinstance(school_data.get("bus_tracker"), dict) else {}
    cur_temp = wx_cur.get("temp_f") or wx.get("current_temp_f")
    high_f = wx_tod.get("high_f") or wx.get("high_f")
    low_f = wx_tod.get("low_f") or wx.get("low_f")
    cond = wx_tod.get("condition") or wx_cur.get("condition") or wx.get("condition") or ""
    outfit = "; ".join(
        f"{o.get('title')} ({o.get('detail')})"
        for o in wx_outfits[:2]
        if isinstance(o, dict) and o.get("title")
    )
    bus_time = bt.get("active_stop_time") or "7:55 AM"

    bus_line = f"The school bus picks up at {bus_time}."
    if special_schedule:
        bus_line += f" Special school schedule today: {special_schedule}."
    facts = (
        f"Day: {now_local.strftime('%A, %B %d')}\n"
        f"Weather: current {cur_temp}F, high {high_f}F, low {low_f}F, {cond}. Outfit advice: {outfit}\n"
        f"School bus: {bus_line}\n"
        f"School/Kids events today: {', '.join(kid_events) if kid_events else 'None'}"
    )

    # Attempt natural-language briefing generation via HA's Google AI Task entity
    briefing_text = ""
    used_ai = False
    try:
        if hass.states.get("ai_task.google_ai_task"):
            ai_res = await hass.services.async_call(
                "ai_task",
                "generate_data",
                {
                    "entity_id": "ai_task.google_ai_task",
                    "task_name": "kids_morning_briefing",
                    "instructions": (
                        f"Write a fun, warm, calm 15-to-20-second spoken morning message ONLY for {audience} "
                        "played before school. Plain text ONLY (no emojis, no bullet points, no markdown, no asterisks). "
                        f"Keep it to 3 short, friendly sentences: greet {recipients or 'them'}, share today's weather and what to wear (coat/hoodie/shoes), "
                        "calmly mention the bus time (just say 'the school bus' or 'the bus' — NEVER mention a bus number or street address, and NEVER say 'head out the door', 'hurry', 'rush', or anything that sounds like it is time to leave right now; frame it calmly so they have plenty of time to get ready and have breakfast), "
                        "and mention any school/kids event today if listed. Do NOT mention adults, cars, tires, or household chores.\n\n"
                        f"Facts:\n{facts}"
                    ),
                },
                blocking=True,
                return_response=True,
            )
            if isinstance(ai_res, dict) and ai_res.get("data"):
                briefing_text = str(ai_res["data"]).strip()
                used_ai = True
    except Exception as err:
        # Fall back to deterministic template if AI Task fails or times out
        errors.append(f"ai_task_error: {err}")

    # Deterministic fallback text when AI Task is unavailable or returned empty data
    if not briefing_text:
        ev_part = f" Also today: {', '.join(kid_events[:2])}." if kid_events else ""
        wx_part = f"It's currently {cur_temp} degrees with a high of {high_f} and {cond}." if cur_temp is not None else ""
        if no_school_today:
            briefing_text = f"{greeting_target} Happy {now_local.strftime('%A')} — there is no school today! {wx_part} Have an awesome day off!{ev_part}".strip()
        else:
            briefing_text = f"{greeting_target} Happy {now_local.strftime('%A')}. {wx_part} {outfit} The school bus comes at {bus_time}.{ev_part} Have a great day at school!".strip()

    # Speak the briefing over TTS and record bounded history unless running in dry-run mode
    spoken = False
    if not dry_run:
        try:
            await hass.services.async_call(
                "tts",
                "speak",
                {
                    "entity_id": "tts.google_ai_tts",
                    "media_player_entity_id": media_player_entity_id,
                    "message": briefing_text,
                    "language": "en-US",
                    "options": {"voice": voice},
                    "cache": True,
                },
                blocking=True,
            )
            spoken = True
            try:
                hist_path = hub_storage_path(hass, "morning_briefing_history.json")
                def _append_briefing_hist() -> None:
                    """Load, append, trim to 30 entries, and atomically save briefing history.

                    Returns:
                        None.
                    """
                    loaded = load_storage_json_sync(hist_path, list)
                    hist: list[dict[str, Any]] = loaded if isinstance(loaded, list) else []
                    hist.append({
                        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime()),
                        "media_player": media_player_entity_id,
                        "voice": voice,
                        "used_ai": used_ai,
                        "briefing_text": briefing_text,
                    })
                    # Retain only the 30 most recent briefings to keep storage bounded
                    save_storage_json_sync(hist_path, hist[-30:])
                await hass.async_add_executor_job(_append_briefing_hist)
            except Exception:
                # Non-fatal: playback already succeeded even if history persistence fails
                pass
        except Exception as err:
            errors.append(f"tts_speak_error: {err}")

    return {
        "ok": len(errors) == 0,
        "dry_run": dry_run,
        "used_ai": used_ai,
        "spoken": spoken,
        "media_player": media_player_entity_id,
        "voice": voice,
        "facts": facts,
        "briefing_text": briefing_text,
        "errors": errors,
    }

# ---------------------------------------------------------------------------
# 3D House Map Overrides & Leviton Cloud Probe
# ---------------------------------------------------------------------------


async def handle_house_map(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle ``action=house_map`` for 3D map person-room overrides and Leviton probes.

    Supports ``cmd=status`` (default), ``set_person_room``, ``reset_all``, and
    ``test_leviton``, plus optional ``ensure_dash=1`` to register the 3D Map
    Lovelace dashboard on demand.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp GET request carrying query parameters.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``cmd``, ``house_map``,
        ``map_dash_err``, and ``leviton_test``.

    Side effects:
        Reads and atomically writes ``.storage/house_3d_map.json`` when
        overrides change, and invokes ``light.turn_on``/``turn_off`` on
        ``test_leviton``.
    """
    if request.query.get("ensure_dash") == "1":
        await _ensure_house_map_dashboard(hass)
    cmd = request.query.get("cmd", "status").strip()
    hm_file = hub_storage_path(hass, "house_3d_map.json")

    def _load_hm() -> dict[str, Any]:
        """Load persisted 3D house map overrides and sensor mappings from storage.

        Returns:
            Normalized house map dictionary containing ``overrides``,
            ``sensor_map``, and ``updated_at``.
        """
        default_hm = {"overrides": {}, "sensor_map": {}, "updated_at": int(time.time())}
        d = load_storage_json_sync(hm_file, lambda: dict(default_hm))
        return d if isinstance(d, dict) else default_hm

    def _save_hm(d: dict[str, Any]) -> None:
        """Atomically persist the 3D house map state dictionary to storage.

        Args:
            d: House map payload to serialize into ``house_3d_map.json``.

        Returns:
            None.
        """
        save_storage_json_sync(hm_file, d)

    hm_data = await hass.async_add_executor_job(_load_hm)
    overrides = hm_data.setdefault("overrides", {})
    dirty = False

    # Mutate manual person-to-room placement overrides when requested
    if cmd == "set_person_room":
        p_id = request.query.get("person", "").strip().lower()
        r_id = request.query.get("room", "").strip().lower()
        if p_id:
            if not r_id or r_id == "auto":
                overrides.pop(p_id, None)
            else:
                overrides[p_id] = r_id
            hm_data["updated_at"] = int(time.time())
            dirty = True
    elif cmd == "reset_all":
        overrides.clear()
        hm_data["updated_at"] = int(time.time())
        dirty = True

    # Run a non-disruptive Leviton cloud connectivity probe by re-issuing the light's current state
    leviton_test: dict[str, Any] | None = None
    if cmd == "test_leviton":
        test_eid = request.query.get("entity_id", "light.laundry_room_light").strip()
        st_before = hass.states.get(test_eid)
        cur_st = st_before.state if st_before else "off"
        try:
            # Call current state so we test the full Leviton Decora cloud API round-trip without disturbing the room
            svc_name = "turn_on" if cur_st == "on" else "turn_off"
            await hass.services.async_call("light", svc_name, {"entity_id": test_eid}, blocking=True)
            leviton_test = {"ok": True, "entity_id": test_eid, "service": f"light.{svc_name}", "state": cur_st}
        except Exception as l_err:
            leviton_test = {"ok": False, "entity_id": test_eid, "err": repr(l_err)}

    # Persist changes only when an override mutation occurred
    if dirty:
        await hass.async_add_executor_job(_save_hm, hm_data)

    return web.json_response({
        "ok": True,
        "cmd": cmd,
        "house_map": hm_data,
        "map_dash_err": hass.data.get(DOMAIN, {}).get("map_dash_err"),
        "leviton_test": leviton_test,
    })


# ---------------------------------------------------------------------------
# Google Calendar Sync & Registry Hygiene
# ---------------------------------------------------------------------------


async def handle_calendar_sync(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Reload Google Calendar entries and maintain calendar registry hygiene.

    Optionally reloads Google Calendar config entries (``do_reload=1``),
    prunes stale unavailable Google calendar entities (``prune=1``), and
    bulk-enables/renames active calendars (``enable=1``).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request with ``do_reload``, ``enable``, and
            ``prune`` query flags.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``reloaded``, ``enabled_now``,
        ``pruned``, ``errors``, ``registry_calendars``, and
        ``state_calendars``.

    Side effects:
        Reloads ``google`` config entries and mutates HA's entity registry and
        state machine for pruned/enabled/renamed calendar entities.
    """
    do_reload = request.query.get("do_reload", "1") == "1"
    do_enable = request.query.get("enable", "0") == "1"
    do_prune = request.query.get("prune", "1" if do_reload else "0") == "1"
    reloaded: list[str] = []
    errs: list[str] = []
    # Phase 1: Reload all Google Calendar config entries and wait for states to settle
    if do_reload:
        for ce in hass.config_entries.async_entries("google"):
            try:
                await hass.config_entries.async_reload(ce.entry_id)
                reloaded.append(ce.entry_id)
            except Exception as ge:
                errs.append(f"{ce.entry_id}: {ge}")
        await asyncio.sleep(1.5)
    # Phase 2: Audit calendar entities in the entity registry (prune stale, enable, and normalize names)
    from homeassistant.helpers import entity_registry as er
    ent_reg = er.async_get(hass)
    enabled_now: list[str] = []
    pruned_now: list[str] = []
    reg_cals: list[dict[str, Any]] = []
    for entry in list(ent_reg.entities.values()):
        if entry.domain == "calendar":
            # Remove orphaned Google calendar entities that remain unavailable after reload
            if do_prune and entry.platform == "google" and entry.disabled_by is None:
                cur_st = hass.states.get(entry.entity_id)
                if cur_st is None or cur_st.state in ("unavailable", "unknown"):
                    try:
                        ent_reg.async_remove(entry.entity_id)
                        hass.states.async_remove(entry.entity_id)
                        pruned_now.append(entry.entity_id)
                        continue
                    except Exception as pe:
                        errs.append(f"prune {entry.entity_id}: {pe}")
            # Skip Google Workspace working_location calendars when bulk-enabling disabled calendars
            if do_enable and entry.disabled_by is not None and "working_location" not in entry.entity_id:
                try:
                    ent_reg.async_update_entity(entry.entity_id, disabled_by=None)
                    enabled_now.append(entry.entity_id)
                except Exception as ee:
                    errs.append(f"enable {entry.entity_id}: {ee}")
            # Apply friendly display names for the household primary and US holiday calendars
            from . import profile_config as _pc

            _hh = _pc.get_household_profile()
            _p_cal = _hh.get("primary_calendar_entity") or ""
            _p_lbl = _hh.get("primary_calendar_label") or "Family"
            if do_enable and _p_cal and entry.entity_id == _p_cal and entry.name != _p_lbl:
                try:
                    ent_reg.async_update_entity(entry.entity_id, name=_p_lbl)
                except Exception as ne:
                    errs.append(f"rename {entry.entity_id}: {ne}")
            if do_enable and entry.entity_id == "calendar.holidays_in_united_states" and entry.name != "Holidays in United States":
                try:
                    ent_reg.async_update_entity(entry.entity_id, name="Holidays in United States")
                except Exception as ne:
                    errs.append(f"rename {entry.entity_id}: {ne}")
            reg_cals.append({
                "entity_id": entry.entity_id,
                "original_name": entry.original_name,
                "name": entry.name,
                "platform": entry.platform,
                "disabled_by": str(entry.disabled_by) if entry.disabled_by else None,
                "unique_id": entry.unique_id,
            })
    # Reload Google Calendar a second time so newly enabled entities populate live state immediately
    if enabled_now:
        for ce in hass.config_entries.async_entries("google"):
            try:
                await hass.config_entries.async_reload(ce.entry_id)
            except Exception:
                pass
        await asyncio.sleep(1.5)
    # Phase 3: Collect live calendar states for verification
    cal_states: list[dict[str, Any]] = []
    for st in hass.states.async_all("calendar"):
        cal_states.append({
            "entity_id": st.entity_id,
            "state": st.state,
            "friendly_name": st.attributes.get("friendly_name"),
            "message": st.attributes.get("message"),
            "start_time": st.attributes.get("start_time"),
        })
    return web.json_response({
        "ok": True,
        "reloaded": reloaded,
        "enabled_now": enabled_now,
        "pruned": pruned_now,
        "errors": errs,
        "registry_calendars": reg_cals,
        "state_calendars": cal_states,
    })


async def handle_sync_device_metadata(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Create standard HA device labels and backfill missing areas/labels.

    Idempotently creates category labels in HA's label registry, applies
    explicit device-ID area fixes or name-based area inference, merges
    inferred labels with existing user/child-entity labels without wiping
    custom tags, and fixes key entity-level labels (cameras and speaker
    groups).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request (unused query parameters).

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``created_labels``,
        ``updated_devices_count``, ``updated_devices``, ``updated_entities``,
        and ``errors``.

    Side effects:
        Creates labels in HA's label registry and updates entries in the
        device and entity registries.
    """
    from homeassistant.helpers import device_registry as dr_mod
    from homeassistant.helpers import entity_registry as er_mod
    from homeassistant.helpers import label_registry as lr_mod

    dev_reg = dr_mod.async_get(hass)
    ent_reg = er_mod.async_get(hass)
    lbl_reg = lr_mod.async_get(hass)
    errs_dm: list[str] = []
    created_labels: list[str] = []
    updated_devices: list[dict[str, Any]] = []
    updated_entities: list[str] = []

    # 1. Ensure clean device category labels exist (reusing all existing labels)
    desired_labels = [
        ("speaker_group", "Speaker Group", "mdi:speaker-multiple", "blue"),
        ("vacuums", "Vacuums", "mdi:robot-vacuum", "teal"),
        ("humidifiers", "Humidifiers", "mdi:air-humidifier", "cyan"),
        ("dehumidifiers", "Dehumidifiers", "mdi:air-humidifier-off", "teal"),
        ("vehicles", "Vehicles", "mdi:car-electric", "indigo"),
        ("energy", "Energy", "mdi:solar-power", "amber"),
        ("locks", "Locks", "mdi:lock", "red"),
        ("streaming", "Streaming", "mdi:cast-connected", "purple"),
        ("printer", "Printer", "mdi:printer", "grey"),
    ]
    existing_lbl_ids = {l.label_id for l in lbl_reg.async_list_labels()}
    existing_lbl_names = {l.name.lower(): l.label_id for l in lbl_reg.async_list_labels()}
    lbl_id_map: dict[str, str] = {}
    for lid, lname, licon, lcolor in desired_labels:
        if lid in existing_lbl_ids:
            lbl_id_map[lid] = lid
        elif lname.lower() in existing_lbl_names:
            lbl_id_map[lid] = existing_lbl_names[lname.lower()]
        else:
            try:
                created = lbl_reg.async_create(name=lname, icon=licon, color=lcolor)
                lbl_id_map[lid] = created.label_id
                created_labels.append(f"{created.label_id} ({lname})")
            except Exception as err:
                errs_dm.append(f"label_create_{lid}: {err}")

    def _lid(key: str) -> str:
        """Resolve a logical label key to its registered HA label_id.

        Args:
            key: Logical label slug (for example ``"speaker_group"``).

        Returns:
            Matching HA ``label_id`` string, falling back to ``key`` itself.
        """
        return lbl_id_map.get(key, key)

    # Map config entry id -> integration domain
    ce_dom = {ce.entry_id: ce.domain for ce in hass.config_entries.async_entries()}

    # Explicit device-id overrides for wrong/missing areas
    explicit_area_by_id = {
        "6560a14f5b2dd0cccc880ff2380f66fb": "guest_room",  # Guest Bedroom Roku (was bedroom)
        "e1d04984bf28a3707e2313c165e85527": "guest_room",  # Guest Bedroom TV (was bedroom)
        "035b33671d573243d09cf8ad93ac4c63": "garage",      # Aqara Smart Lock U100
        "cd94b6af716440fb765787e481f61f1d": "living_room", # Aqara Smart Lock U400 (Front Door)
        "62b8c147aa8eb29f04d6cccad8b324d6": "office",      # Upstairs Roborock Dock
        "b923164781e38536fa160f0a2aa1d2ea": "bedroom",     # Master Bedroom Humidifier
    }

    def _infer_area(d_name: str, dom: str) -> str | None:
        """Infer an HA area_id from a device's display name and domain.

        Args:
            d_name: User-assigned or default device name.
            dom: Primary integration domain for the device.

        Returns:
            Canonical HA ``area_id`` string, or ``None`` for multi-room
            groups or unrecognized names.
        """
        low = d_name.lower().strip()
        # Whole-floor/house speaker groups intentionally remain unassigned to a single room
        if low in ("downstairs", "upstairs", "whole house"):
            return None
        if "guest bedroom" in low or "guest room" in low:
            return "guest_room"
        if "master bedroom" in low:
            return "bedroom"
        if "master bath" in low:
            return "master_bathroom"
        if "girl" in low and "bath" in low:
            return "girl_s_bathroom"
        if "girl" in low:
            return "girl_s_room"
        if "family room" in low:
            return "family_room"
        if "living room" in low or "stream soundbar" in low or "u400" in low:
            return "living_room"
        if "kitchen" in low:
            return "kitchen"
        if "dining" in low or "downstairs humidifier" in low or "downstairs roborock" in low:
            return "dining_room"
        if "laundry" in low:
            return "laundry_room"
        if "playroom" in low:
            return "playroom"
        if "office" in low or "upstairs roborock" in low or "mfc-j1260w" in low:
            return "office"
        if "upstairs hallway" in low:
            return "upstairs_hallway"
        if "basement" in low or "un6955zuf" in low:
            return "basement"
        if "front door" in low or "powerwall" in low:
            return "front_yard"
        if "garage" in low or "tesla" in low or "wall connector" in low or "u100" in low:
            return "garage"
        return None

    def _infer_labels(d_name: str, dom: str, child_ent_labels: set[str]) -> set[str]:
        """Compute category labels for a device from its integration domain and name.

        Args:
            d_name: User-assigned or default device name.
            dom: Primary integration domain for the device.
            child_ent_labels: Labels already attached to active child entities.

        Returns:
            Set of HA ``label_id`` strings to merge onto the device.
        """
        low = d_name.lower().strip()
        out: set[str] = set(child_ent_labels)
        if dom == "tplink":
            out.add("lights")
        elif dom in ("vizio", "webostv"):
            out.add("tvs")
        elif dom == "roku":
            out.add(_lid("streaming"))
        elif dom == "roborock":
            out.add(_lid("vacuums"))
        elif dom == "vesync":
            out.add(_lid("humidifiers"))
        elif dom == "midea":
            out.add(_lid("dehumidifiers") if "dehumid" in low else _lid("appliances"))
        elif dom == "brother":
            out.add(_lid("printer"))
        elif dom == "mobile_app":
            out.add("person")
        elif dom == "tesla_wall_connector":
            out.add(_lid("energy"))
        elif dom == "tesla_fleet":
            if "powerwall" in low or "wall connector" in low:
                out.add(_lid("energy"))
            else:
                out.add(_lid("vehicles"))
        elif dom == "matter":
            if "lock" in low or "u100" in low or "u400" in low:
                out.add(_lid("locks"))
            elif "hub" in low:
                out.add("hub")
        elif dom == "nest":
            if "camera" in low or "doorbell" in low or "display" in low or low == "playroom":
                out.add("cameras")
            elif low in ("kitchen", "upstairs hallway"):
                out.add("thermostat")
        elif dom in ("cast", "music_assistant"):
            if low in ("downstairs", "upstairs", "whole house", "master bedroom"):
                out.add(_lid("speaker_group"))
            elif "display" in low:
                out.add("hub")
                out.add("speaker")
            elif "speaker" in low or "soundbar" in low:
                out.add("speaker")
            elif "roku" in low:
                out.add(_lid("streaming"))
            elif dom == "cast" and ("tv" in low or "un6955zuf" in low):
                out.add(_lid("streaming"))
        return out

    # Group child entity labels by device_id so devices inherit tags from their active entities
    child_lbls_by_dev: dict[str, set[str]] = {}
    for e in ent_reg.entities.values():
        if e.device_id and not e.disabled_by and e.labels:
            child_lbls_by_dev.setdefault(e.device_id, set()).update(e.labels)

    # Skip system/cloud/service domains that are not physical household devices
    skip_domains = {
        "asuswrt", "backup", "google_drive", "google_generative_ai_conversation",
        "google_translate", "hassio", "met", "nws", "sun", "other",
    }

    for d in list(dev_reg.devices.values()):
        if d.disabled_by:
            continue
        dom = ce_dom.get(d.primary_config_entry or "", "other")
        if dom in skip_domains:
            continue
        d_name = str(d.name_by_user or d.name or "")
        upd: dict[str, Any] = {}

        # Area update: explicit override always applies; otherwise fill missing area
        if d.id in explicit_area_by_id:
            if d.area_id != explicit_area_by_id[d.id]:
                upd["area_id"] = explicit_area_by_id[d.id]
        elif not d.area_id:
            inferred_a = _infer_area(d_name, dom)
            if inferred_a:
                upd["area_id"] = inferred_a

        # Label merge (never wipes user's existing labels, except removing wrong 'tvs' from cast/music_assistant)
        inferred_l = _infer_labels(d_name, dom, child_lbls_by_dev.get(d.id, set()))
        merged_l = set(d.labels or set()) | inferred_l
        if dom in ("cast", "music_assistant"):
            merged_l.discard("tvs")
        if merged_l != set(d.labels or set()):
            upd["labels"] = merged_l

        if upd:
            try:
                dev_reg.async_update_device(d.id, **upd)
                updated_devices.append({
                    "domain": dom,
                    "name": d_name,
                    "area_id": upd.get("area_id", d.area_id),
                    "labels": sorted(upd.get("labels", d.labels or set())),
                })
            except Exception as err:
                errs_dm.append(f"dev_{d.id}: {err}")

    # Also ensure key entity-level labels are clean (Laundry Camera + all 4 Cast Speaker Groups)
    ent_label_fixes = {
        "camera.laundry_room_laundry_room_camera": {"cameras"},
        "media_player.whole_house": {_lid("speaker_group")},
        "media_player.downstairs": {_lid("speaker_group")},
        "media_player.upstairs": {_lid("speaker_group")},
        "media_player.master_bedroom": {_lid("speaker_group")},
    }
    for eid, add_lbls in ent_label_fixes.items():
        e_obj = ent_reg.async_get(eid)
        if e_obj:
            merged_el = set(e_obj.labels or set()) | add_lbls
            if merged_el != set(e_obj.labels or set()):
                ent_reg.async_update_entity(eid, labels=merged_el)
                updated_entities.append(f"{eid} -> {sorted(merged_el)}")

    return web.json_response({
        "ok": len(errs_dm) == 0,
        "created_labels": created_labels,
        "updated_devices_count": len(updated_devices),
        "updated_devices": updated_devices,
        "updated_entities": updated_entities,
        "errors": errs_dm,
    })


async def handle_morning_briefing(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle ``action=morning_briefing`` for announcements, replays, or briefings.

    Supports three modes selected by query parameters:
    - ``custom_text``: speaks an ad-hoc announcement over Google AI TTS.
    - ``replay_file``: copies a cached MP3 from ``/config/tts`` into
      ``/config/www`` and broadcasts it via ``media_player.play_media``.
    - Default: runs ``_run_morning_family_briefing`` (``dry_run=1`` by default).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp GET request carrying ``media_player``,
            ``voice``, ``custom_text``, ``replay_file``, or ``dry_run``.

    Returns:
        JSON ``web.Response`` describing playback status, target player, and
        briefing/replay metadata (or HTTP 404 if ``replay_file`` is missing).

    Side effects:
        Invokes ``tts.speak`` or ``media_player.play_media``, copies replay
        MP3s to ``/config/www/morning_briefing_replay.mp3``, or updates
        briefing history on live runs.
    """
    mp = request.query.get("media_player", "media_player.downstairs").strip()
    vc = request.query.get("voice", "sulafat").strip()
    custom_text = request.query.get("custom_text", "").strip()
    # Mode 1: Direct custom text-to-speech announcement
    if custom_text:
        target_mp = mp
        st_mp = hass.states.get(target_mp)
        # Fall back from bedroom speaker group to bedroom display when the Cast group is offline
        if (st_mp is None or st_mp.state in ("unavailable", "unknown")) and target_mp == "media_player.master_bedroom":
            alt_st = hass.states.get("media_player.master_bedroom_display")
            if alt_st is not None and alt_st.state not in ("unavailable", "unknown"):
                target_mp = "media_player.master_bedroom_display"
        await hass.services.async_call(
            "tts",
            "speak",
            {
                "entity_id": "tts.google_ai_tts",
                "media_player_entity_id": target_mp,
                "message": custom_text,
                "language": "en-US",
                "options": {"voice": vc},
                "cache": True,
            },
            blocking=True,
        )
        return web.json_response({
            "ok": True,
            "voice": vc,
            "media_player": target_mp,
            "message": custom_text,
        })
    # Mode 2: Replay a previously cached TTS MP3 (strip directory components to prevent path traversal)
    replay_file = os.path.basename(request.query.get("replay_file", "").strip())
    if replay_file:
        import shutil

        src_tts = hass.config.path("tts", replay_file)
        if not os.path.isfile(src_tts):
            return web.json_response({"ok": False, "error": f"TTS file not found: {replay_file}"}, status=404)
        www_dir = hass.config.path("www")
        os.makedirs(www_dir, exist_ok=True)
        dst_name = "morning_briefing_replay.mp3"
        dst_www = os.path.join(www_dir, dst_name)
        # Copy cached TTS MP3 into /config/www with a timestamp query param so Cast fetches fresh audio
        await hass.async_add_executor_job(shutil.copy2, src_tts, dst_www)
        target_mp = mp
        st_mp = hass.states.get(target_mp)
        if (st_mp is None or st_mp.state in ("unavailable", "unknown")) and target_mp == "media_player.master_bedroom":
            alt_st = hass.states.get("media_player.master_bedroom_display")
            if alt_st is not None and alt_st.state not in ("unavailable", "unknown"):
                target_mp = "media_player.master_bedroom_display"
        mp_states = {
            eid: (hass.states.get(eid).state if hass.states.get(eid) else None)
            for eid in ("media_player.master_bedroom", "media_player.master_bedroom_display")
        }
        media_url = f"{env_config.HA_URL}/local/{dst_name}?t={int(time.time())}"
        await hass.services.async_call(
            "media_player",
            "play_media",
            {
                "entity_id": target_mp,
                "media_content_id": media_url,
                "media_content_type": "audio/mpeg",
                "announce": True,
            },
            blocking=True,
        )
        return web.json_response({
            "ok": True,
            "replayed_file": replay_file,
            "media_player": target_mp,
            "media_url": media_url,
            "mp_states": mp_states,
        })
    # Mode 3: Run full AI morning briefing (defaults to dry_run=True unless dry_run=0 is passed)
    dry = request.query.get("dry_run", "1").strip() != "0"
    res = await _run_morning_family_briefing(hass, media_player_entity_id=mp, voice=vc, dry_run=dry)
    return web.json_response(res)


# ---------------------------------------------------------------------------
# Automations, Light Groups & Nest Diagnostics
# ---------------------------------------------------------------------------


async def handle_reload_automations(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Reload HA automations and scripts live and normalize fan categories.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``error``, ``automations``,
        ``calendar_household``, ``whole_house_state``, and ``tts_state``.

    Side effects:
        Calls ``automation.reload`` and ``script.reload``, creates the
        ``Climate & Fans`` automation category if absent, and updates
        category/label assignments on fan automations.
    """
    err_msg = None
    # Reload YAML automations and scripts in place without restarting Home Assistant
    try:
        await hass.services.async_call("automation", "reload", {}, blocking=True)
        await hass.services.async_call("script", "reload", {}, blocking=True)
        await asyncio.sleep(0.5)
    except Exception as err:
        err_msg = str(err)
    # Ensure Ceiling Fans automations have native Category (`Climate & Fans`) & clear legacy fan labels
    try:
        from homeassistant.helpers import category_registry as cr, entity_registry as er
        cat_reg = cr.async_get(hass)
        ent_reg = er.async_get(hass)
        fan_cat = next(
            (c for c in cat_reg.async_list_categories(scope="automation") if c.name.lower() in ("climate & fans", "climate", "fans")),
            None,
        )
        if fan_cat is None:
            fan_cat = cat_reg.async_create(name="Climate & Fans", scope="automation", icon="mdi:ceiling-fan")
        for st in hass.states.async_all("automation"):
            aid = str(st.attributes.get("id") or "")
            if aid in ("ceiling_fans_weekday_off", "ceiling_fans_weekday_on", "auto_off_shower_fans_1h"):
                ent_e = ent_reg.async_get(st.entity_id)
                if ent_e:
                    new_cats = dict(ent_e.categories or {})
                    new_cats["automation"] = fan_cat.category_id
                    new_lbls = set(ent_e.labels or set())
                    new_lbls.discard("ceiling_fans")
                    new_lbls.discard("shower_fans")
                    ent_reg.async_update_entity(st.entity_id, categories=new_cats, labels=new_lbls)
    except Exception:
        # Category normalization is best-effort and must not fail the reload response
        pass
    # Collect live automation metadata and key broadcast/calendar health states
    autos = [
        {
            "entity_id": st.entity_id,
            "state": st.state,
            "friendly_name": st.attributes.get("friendly_name"),
            "id": st.attributes.get("id"),
            "last_triggered": str(st.attributes.get("last_triggered") or ""),
        }
        for st in hass.states.async_all("automation")
    ]
    hh_cal = hass.states.get("calendar.household")
    hh_info = {
        "state": hh_cal.state if hh_cal else None,
        "message": hh_cal.attributes.get("message") if hh_cal else None,
        "start_time": hh_cal.attributes.get("start_time") if hh_cal else None,
        "end_time": hh_cal.attributes.get("end_time") if hh_cal else None,
    }
    wh_st = hass.states.get("media_player.whole_house")
    tts_st = hass.states.get("tts.google_translate_en_com")
    return web.json_response({
        "ok": err_msg is None,
        "error": err_msg,
        "automations": autos,
        "calendar_household": hh_info,
        "whole_house_state": wh_st.state if wh_st else None,
        "tts_state": tts_st.state if tts_st else None,
    })


async def handle_setup_light_groups(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Idempotently create UI-editable HA Light Group helpers with areas/labels.

    Drives HA's native ``group`` config flow for any missing household light
    group so helpers appear in the Settings UI without requiring YAML edits or
    restarts, then assigns each group's target area and ``lights`` label.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``errors``, and ``groups``
        (per-group creation status, ``entry_id``, ``entity_id``, ``area_id``,
        ``labels``, ``state``, and ``members``).

    Side effects:
        Creates ``group`` config entries and updates the HA entity registry.
    """
    from homeassistant.helpers import entity_registry as er_mod
    from homeassistant.helpers import area_registry as ar_mod

    ent_reg = er_mod.async_get(hass)
    area_reg = ar_mod.async_get(hass)
    # Index existing group config entries by lowercase title for idempotency
    existing_by_title = {
        (ce.title or "").strip().lower(): ce
        for ce in hass.config_entries.async_entries("group")
    }

    group_specs = [
        {
            "name": "Family Room Ceiling Lights",
            "entities": [
                "light.family_room_ceiling_light_1_2",
                "light.family_room_ceiling_light_2_2",
                "light.family_room_ceiling_light_3_2",
                "light.family_room_ceiling_light_4_2",
            ],
            "area_id": "family_room",
            "labels": {"lights"},
            "hide_members": False,
        },
        {
            "name": "Backyard Lights",
            "entities": [
                "light.backyard_left_light",
                "light.backyard_middle_light",
                "light.backyard_right_light",
            ],
            "area_id": "backyard",
            "labels": {"lights"},
            "hide_members": False,
        },
        {
            "name": "Kitchen Lights",
            "entities": [
                "light.kitchen_light_2",
                "light.kitchen_recessed_lights_2",
            ],
            "area_id": "kitchen",
            "labels": {"lights"},
            "hide_members": False,
        },
    ]

    results: list[dict[str, Any]] = []
    errors: list[str] = []

    for spec in group_specs:
        g_name = spec["name"]
        key = g_name.lower()
        entry = existing_by_title.get(key)
        status_note = "existing"
        if entry is None:
            flow_id = None
            try:
                # Drive HA's native group config flow so helpers remain UI-editable without YAML restarts
                flow_res = await hass.config_entries.flow.async_init(
                    "group",
                    context={"source": "user"},
                )
                flow_id = flow_res.get("flow_id")
                if flow_res.get("type") == "menu":
                    flow_res = await hass.config_entries.flow.async_configure(
                        flow_id,
                        {"next_step_id": "light"},
                    )
                if flow_res.get("type") == "form":
                    flow_res = await hass.config_entries.flow.async_configure(
                        flow_id,
                        {
                            "name": g_name,
                            "entities": spec["entities"],
                            "hide_members": bool(spec["hide_members"]),
                        },
                    )
                if flow_res.get("type") == "create_entry":
                    entry = flow_res.get("result")
                    status_note = "created"
                else:
                    # Abort incomplete flows so dangling flow entries do not linger in HA
                    errors.append(
                        f"{g_name}: unexpected flow result type={flow_res.get('type')} errors={flow_res.get('errors')}"
                    )
                    if flow_id:
                        try:
                            hass.config_entries.flow.async_abort(flow_id)
                        except Exception:
                            pass
                    status_note = "failed"
            except Exception as err:
                errors.append(f"{g_name}: {err}")
                if flow_id:
                    try:
                        hass.config_entries.flow.async_abort(flow_id)
                    except Exception:
                        pass
                status_note = "error"

        # Brief settle so newly created group entities appear in the entity registry
        await asyncio.sleep(0.35)
        created_entity_id = None
        area_applied = None
        labels_applied: list[str] = []
        live_state = None
        if entry is not None:
            entry_entities = [
                e for e in ent_reg.entities.values()
                if e.config_entry_id == entry.entry_id
            ]
            if entry_entities:
                ent = entry_entities[0]
                created_entity_id = ent.entity_id
                target_area = spec["area_id"]
                if area_reg.async_get_area(target_area) is None:
                    target_area = None
                merged_labels = set(ent.labels or set()) | set(spec["labels"])
                ent_reg.async_update_entity(
                    ent.entity_id,
                    area_id=target_area if target_area else ent.area_id,
                    labels=merged_labels,
                )
                updated_ent = ent_reg.async_get(ent.entity_id)
                if updated_ent:
                    area_applied = updated_ent.area_id
                    labels_applied = sorted(updated_ent.labels or set())
                st = hass.states.get(ent.entity_id)
                live_state = st.state if st else None

        results.append({
            "name": g_name,
            "status": status_note,
            "entry_id": entry.entry_id if entry else None,
            "entity_id": created_entity_id,
            "area_id": area_applied,
            "labels": labels_applied,
            "state": live_state,
            "members": spec["entities"],
        })

    return web.json_response({
        "ok": len(errors) == 0,
        "errors": errors,
        "groups": results,
    })


async def handle_check_nest_motion(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Inspect Nest SDM Pub/Sub diagnostics, event entities, and outdoor context.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``event_entities``,
        ``nest_entries``, ``driveway_light``, and ``sun``.
    """
    # Collect all HA event entities (including Nest camera motion/person events)
    ev_states = []
    for st in hass.states.async_all("event"):
        ev_states.append({
            "entity_id": st.entity_id,
            "state": st.state,
            "event_type": st.attributes.get("event_type"),
            "event_types": st.attributes.get("event_types"),
            "last_changed": str(st.last_changed),
        })
    # Inspect Nest config entries, live Pub/Sub subscriber object, and SDM diagnostics
    nest_entries = []
    for ce in hass.config_entries.async_entries("nest"):
        rd = getattr(ce, "runtime_data", None)
        sub_info = None
        diag_data = None
        if rd is not None:
            sub = getattr(rd, "subscriber", None)
            sub_info = {
                "type": type(rd).__name__,
                "sub_type": type(sub).__name__ if sub else None,
                "sub_attrs": [a for a in dir(sub) if not a.startswith("__")][:30] if sub else [],
            }
            try:
                from google_nest_sdm import diagnostics as sdm_diag
                diag_data = sdm_diag.get_diagnostics()
            except Exception as derr:
                diag_data = {"err": str(derr)}
        nest_entries.append({
            "title": ce.title,
            "state": str(ce.state),
            "has_topic": bool((ce.data or {}).get("topic_name")),
            "has_sub": bool((ce.data or {}).get("subscription_name")),
            "runtime_data": sub_info,
            "sdm_diagnostics": diag_data,
        })
    # Include driveway light and sun elevation state for motion-lighting debugging
    driveway_st = hass.states.get("light.driveway_light")
    sun_st = hass.states.get("sun.sun")
    return web.json_response({
        "ok": True,
        "event_entities": ev_states,
        "nest_entries": nest_entries,
        "driveway_light": {
            "state": driveway_st.state if driveway_st else None,
            "attrs": dict(driveway_st.attributes) if driveway_st else None,
        },
        "sun": sun_st.state if sun_st else None,
    })


async def handle_categorize_automations(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Ensure core automation categories exist and assign known automations.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``categories``,
        ``updated_count``, ``updated``, and ``missing``.

    Side effects:
        Creates or updates automation-scoped categories in HA's category
        registry and updates category links in the entity registry.
    """
    from homeassistant.helpers import category_registry as cr_mod
    from homeassistant.helpers import entity_registry as er_mod

    cat_reg = cr_mod.async_get(hass)
    ent_reg = er_mod.async_get(hass)

    # Create or reconcile icon metadata for the four standard automation categories
    cat_specs = [
        ("Announcements", "mdi:bullhorn"),
        ("Climate & Fans", "mdi:ceiling-fan"),
        ("Lighting", "mdi:lightbulb-group"),
        ("Vehicles", "mdi:car-electric"),
    ]
    existing_cats = {
        c.name.lower(): c for c in cat_reg.async_list_categories(scope="automation")
    }
    cat_ids: dict[str, str] = {}
    for cname, cicon in cat_specs:
        cur = existing_cats.get(cname.lower())
        if cur is None:
            cur = cat_reg.async_create(scope="automation", name=cname, icon=cicon)
        elif cur.icon != cicon:
            cur = cat_reg.async_update(scope="automation", category_id=cur.category_id, icon=cicon)
        cat_ids[cname] = cur.category_id

    assignments = {
        "automation.household_trash_night_whole_house_broadcast": "Announcements",
        "automation.household_weekday_7_15_am_gemini_morning_briefing": "Announcements",
        "automation.ceiling_fans_off_8_00_am_weekdays_voice": "Climate & Fans",
        "automation.ceiling_fans_on_3_00_pm_weekdays_voice": "Climate & Fans",
        "automation.shower_fans_auto_off_after_1_hour": "Climate & Fans",
        "automation.climate_basement_dehumidifier_filter_cleaning_alert": "Climate & Fans",
        "automation.lights_sync_backyard_lights": "Lighting",
        "automation.lights_sync_kitchen_main_recessed_lights": "Lighting",
        "automation.lights_sync_family_room_ceiling_bulbs_1_4": "Lighting",
        "automation.lights_auto_off_bathroom_closets_hallway_garage_15_min": "Lighting",
        "automation.lights_all_lights_off_midnight_daily": "Lighting",
        "automation.lights_outside_lights_on": "Lighting",
        "automation.lights_outside_lights_off": "Lighting",
        "automation.lights_downstairs_lights_on": "Lighting",
        "automation.lights_downstairs_lights_off": "Lighting",
        "automation.lights_upstairs_lights_on": "Lighting",
        "automation.lights_upstairs_lights_off": "Lighting",
        "automation.vehicles_6_am_low_tesla_tire_pressure_alert": "Vehicles",
        "automation.vehicles_9_30_pm_unplugged_tesla_alert_65": "Vehicles",
    }
    # Apply category assignments and report any missing entity IDs
    updated: list[dict[str, Any]] = []
    missing: list[str] = []
    for eid, cname in assignments.items():
        ent = ent_reg.async_get(eid)
        if ent is None:
            missing.append(eid)
            continue
        cid = cat_ids[cname]
        new_cats = dict(ent.categories or {})
        new_cats["automation"] = cid
        ent_reg.async_update_entity(eid, categories=new_cats)
        updated.append({"entity_id": eid, "category": cname, "category_id": cid})

    return web.json_response({
        "ok": len(missing) == 0,
        "categories": cat_ids,
        "updated_count": len(updated),
        "updated": updated,
        "missing": missing,
    })


async def handle_polish_ha_registries(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Enrich HA registries with icons, voice aliases, categories, and optional pruning.

    Runs six idempotent cleanup passes across HA's floor, area, label,
    category, device, and entity registries, plus an optional
    ``remove_devices=<id1>,<id2>`` teardown that deletes targeted devices,
    their child entities, and any matching cached Resideo coordinator entries.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request with optional ``remove_devices``
            comma-separated device ID query parameter.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``counts``, and ``changes``.

    Side effects:
        Updates HA floor/area/label/category/device/entity registries and, when
        ``remove_devices`` is supplied, removes devices/entities and mutates
        in-memory Resideo coordinator data.
    """
    from homeassistant.helpers import floor_registry as fr_mod
    from homeassistant.helpers import area_registry as ar_mod
    from homeassistant.helpers import label_registry as lr_mod
    from homeassistant.helpers import category_registry as cr_mod
    from homeassistant.helpers import device_registry as dr_mod
    from homeassistant.helpers import entity_registry as er_mod

    fl_reg = fr_mod.async_get(hass)
    ar_reg = ar_mod.async_get(hass)
    lb_reg = lr_mod.async_get(hass)
    ct_reg = cr_mod.async_get(hass)
    dv_reg = dr_mod.async_get(hass)
    en_reg = er_mod.async_get(hass)

    changes: dict[str, list[str]] = {
        "floors": [],
        "areas": [],
        "labels": [],
        "script_categories": [],
        "helper_categories": [],
        "calendars": [],
        "devices": [],
    }

    # 1. Floors: fill missing icons & helpful aliases
    floor_updates = {
        "upstairs": {"icon": "mdi:home-floor-2", "aliases": {"2nd Floor", "Second Floor"}},
        "downstairs": {"icon": "mdi:home-floor-1", "aliases": {"1st Floor", "First Floor", "Main Floor"}},
        "basement": {"icon": "mdi:home-floor-b", "aliases": {"Lower Level"}},
        "outside": {"icon": "mdi:border-outside", "aliases": {"Outdoors", "Exterior", "Yard"}},
    }
    for fid, cfg in floor_updates.items():
        fl = fl_reg.async_get_floor(fid)
        if fl:
            merged_a = set(fl.aliases or set()) | cfg["aliases"]
            upd_f: dict[str, Any] = {}
            if not fl.icon and cfg["icon"]:
                upd_f["icon"] = cfg["icon"]
            if merged_a != set(fl.aliases or set()):
                upd_f["aliases"] = merged_a
            if upd_f:
                fl_reg.async_update(fid, **upd_f)
                changes["floors"].append(f"{fid}: {list(upd_f.keys())}")

    # 2. Areas: fill missing icons & natural-language voice aliases
    area_updates = {
        "downstairs_hallway": {"icon": "mdi:door-open", "aliases": {"First Floor Hallway", "Entryway", "Foyer"}},
        "upstairs_hallway": {"icon": "mdi:stairs", "aliases": {"Second Floor Hallway"}},
        "bedroom": {"aliases": {"Primary Bedroom", "Main Bedroom"}},
        "girl_s_room": {"aliases": {"Girls Room", "Kids Room"}},
        "girl_s_bathroom": {"aliases": {"Girls Bathroom", "Kids Bathroom"}},
        "backyard": {"aliases": {"Backyard"}},
        "front_yard": {"aliases": {"Frontyard", "Driveway", "Front Door"}},
        "downstairs_bathroom": {"aliases": {"First Floor Bathroom", "Half Bath", "Powder Room"}},
    }
    for aid, cfg in area_updates.items():
        ar = ar_reg.async_get_area(aid)
        if ar:
            upd_a: dict[str, Any] = {}
            if cfg.get("icon") and not ar.icon:
                upd_a["icon"] = cfg["icon"]
            if cfg.get("aliases"):
                merged_aa = set(ar.aliases or set()) | cfg["aliases"]
                if merged_aa != set(ar.aliases or set()):
                    upd_a["aliases"] = merged_aa
            if upd_a:
                ar_reg.async_update(aid, **upd_a)
                changes["areas"].append(f"{aid}: {list(upd_a.keys())}")

    # 3. Labels: fix missing icon on shower_fans + add Calendars & Music Assistant labels
    sh_lbl = lb_reg.async_get_label("shower_fans")
    if sh_lbl and not sh_lbl.icon:
        lb_reg.async_update("shower_fans", icon="mdi:fan")
        changes["labels"].append("shower_fans: added icon mdi:fan")

    existing_lids = {l.label_id for l in lb_reg.async_list_labels()}
    existing_lnames = {l.name.lower(): l.label_id for l in lb_reg.async_list_labels()}
    new_lbl_ids: dict[str, str] = {}
    for lid, lname, licon, lcolor in [
        ("calendars", "Calendars", "mdi:calendar", "blue"),
        ("music_assistant", "Music Assistant", "mdi:music-circle", "deep-purple"),
    ]:
        if lid in existing_lids:
            new_lbl_ids[lid] = lid
        elif lname.lower() in existing_lnames:
            new_lbl_ids[lid] = existing_lnames[lname.lower()]
        else:
            cr = lb_reg.async_create(name=lname, icon=licon, color=lcolor)
            new_lbl_ids[lid] = cr.label_id
            changes["labels"].append(f"created {cr.label_id} ({lname})")

    # Apply Calendars label to all active Google Calendar entities
    cal_lid = new_lbl_ids["calendars"]
    for ent in list(en_reg.entities.values()):
        if ent.entity_id.startswith("calendar.") and not ent.disabled_by:
            merged_cl = set(ent.labels or set()) | {cal_lid}
            if merged_cl != set(ent.labels or set()):
                en_reg.async_update_entity(ent.entity_id, labels=merged_cl)
                changes["calendars"].append(ent.entity_id)

    # Apply Music Assistant label to unlabeled music_assistant mirror devices and set Aqara Hub area
    ma_lid = new_lbl_ids["music_assistant"]
    ce_dom_map = {ce.entry_id: ce.domain for ce in hass.config_entries.async_entries()}
    for dev in list(dv_reg.devices.values()):
        if dev.disabled_by:
            continue
        dom = ce_dom_map.get(dev.primary_config_entry or "", "")
        if dom == "music_assistant" and not dev.labels:
            dv_reg.async_update_device(dev.id, labels={ma_lid})
            changes["devices"].append(f"{dev.name_by_user or dev.name} -> {ma_lid}")
        elif dom == "matter" and "aqara hub" in str(dev.name_by_user or dev.name or "").lower():
            if dev.area_id != "dining_room":
                dv_reg.async_update_device(dev.id, area_id="dining_room")
                changes["devices"].append(f"{dev.name_by_user or dev.name} -> area=dining_room")

    # 4. Script Categories (scope="script") — organize scripts into 4 clean groups
    def _ensure_cat(scope: str, name: str, icon: str) -> str:
        """Create or reconcile a scoped HA category and return its category_id.

        Args:
            scope: Category scope (e.g. ``"script"`` or ``"helpers"``).
            name: Human-readable category display name.
            icon: MDI icon string to assign to the category.

        Returns:
            Registered ``category_id`` string.
        """
        ex = {c.name.lower(): c for c in ct_reg.async_list_categories(scope=scope)}
        cur = ex.get(name.lower())
        if cur is None:
            cur = ct_reg.async_create(scope=scope, name=name, icon=icon)
        elif cur.icon != icon:
            cur = ct_reg.async_update(scope=scope, category_id=cur.category_id, icon=icon)
        return cur.category_id

    sc_whole = _ensure_cat("script", "Whole-Home Controls", "mdi:home-automation")
    sc_power = _ensure_cat("script", "Remote: Power & Rooms", "mdi:television")
    sc_nav = _ensure_cat("script", "Remote: Navigation & Volume", "mdi:remote")
    sc_apps = _ensure_cat("script", "Remote: Apps & Watch", "mdi:apps")

    for ent in list(en_reg.entities.values()):
        if not ent.entity_id.startswith("script.") or ent.disabled_by:
            continue
        oid = ent.entity_id.split(".", 1)[1]
        if oid in ("all_lights_off", "all_tvs_off"):
            cid, cname = sc_whole, "Whole-Home Controls"
        elif oid.startswith("remote_launch_") or oid == "remote_send_to_watch":
            cid, cname = sc_apps, "Remote: Apps & Watch"
        elif oid.endswith("_power") or oid.startswith("remote_room_"):
            cid, cname = sc_power, "Remote: Power & Rooms"
        elif oid.startswith(("remote_nav_", "remote_volume_", "remote_play", "roku_")):
            cid, cname = sc_nav, "Remote: Navigation & Volume"
        else:
            continue
        nc = dict(ent.categories or {})
        if nc.get("script") != cid:
            nc["script"] = cid
            en_reg.async_update_entity(ent.entity_id, categories=nc)
            changes["script_categories"].append(f"{ent.entity_id} -> {cname}")

    # 5. Helper Categories (scope="helpers") — organize Light Groups & Media Remote helpers
    hp_lights = _ensure_cat("helpers", "Lighting Groups", "mdi:lightbulb-group")
    hp_remote = _ensure_cat("helpers", "Media Remote", "mdi:remote")
    helper_map = {
        "light.family_room_ceiling_lights": (hp_lights, "Lighting Groups"),
        "light.backyard_lights": (hp_lights, "Lighting Groups"),
        "light.kitchen_lights": (hp_lights, "Lighting Groups"),
        "input_select.active_roku": (hp_remote, "Media Remote"),
    }
    for eid, (cid, cname) in helper_map.items():
        ent = en_reg.async_get(eid)
        if ent is None:
            continue
        nc = dict(ent.categories or {})
        if nc.get("helpers") != cid:
            nc["helpers"] = cid
            en_reg.async_update_entity(eid, categories=nc)
            changes["helper_categories"].append(f"{eid} -> {cname}")

    # 6. Assign room Areas to single-room automations & room-specific scripts
    room_entity_areas = {
        "automation.lights_sync_backyard_lights": "backyard",
        "automation.lights_sync_kitchen_main_recessed_lights": "kitchen",
        "automation.lights_sync_family_room_ceiling_bulbs_1_4": "family_room",
        "automation.vehicles_6_am_low_tesla_tire_pressure_alert": "garage",
        "automation.vehicles_9_30_pm_unplugged_tesla_alert_65": "garage",
        "automation.climate_basement_dehumidifier_filter_cleaning_alert": "basement",
        "script.remote_family_room_power": "family_room",
        "script.remote_room_family_room": "family_room",
        "script.remote_master_bedroom_power": "bedroom",
        "script.remote_room_master_bedroom": "bedroom",
        "script.remote_playroom_power": "playroom",
        "script.remote_room_playroom": "playroom",
        "script.remote_guest_bedroom_power": "guest_room",
        "script.remote_room_guest_bedroom": "guest_room",
    }
    changes["automation_script_areas"] = []
    for eid, target_aid in room_entity_areas.items():
        ent = en_reg.async_get(eid)
        if ent is not None and ent.area_id != target_aid:
            en_reg.async_update_entity(eid, area_id=target_aid)
            changes["automation_script_areas"].append(f"{eid} -> {target_aid}")

    # Optional explicit device removal: ?action=polish_ha_registries&remove_devices=<dev_id1>,<dev_id2>
    remove_raw = (request.query.get("remove_devices") or "").strip()
    if remove_raw:
        changes["removed_devices"] = []
        changes["removed_entities"] = []
        target_dev_ids = [d.strip() for d in remove_raw.split(",") if d.strip()]
        removed_ext_ids: set[str] = set()
        for dev_id in target_dev_ids:
            dev = dv_reg.async_get(dev_id)
            if dev is None:
                continue
            for ident in (dev.identifiers or set()):
                if isinstance(ident, (tuple, list)) and len(ident) >= 2:
                    removed_ext_ids.add(str(ident[1]))
            for ent in list(en_reg.entities.values()):
                if ent.device_id == dev_id:
                    eid = ent.entity_id
                    en_reg.async_remove(eid)
                    hass.states.async_remove(eid)
                    changes["removed_entities"].append(eid)
            dv_reg.async_remove_device(dev_id)
            changes["removed_devices"].append(f"{dev_id} ({dev.name_by_user or dev.name})")
        # Also prune from live resideo_firstalert coordinator memory if present
        if removed_ext_ids:
            for ce in hass.config_entries.async_entries("resideo_firstalert"):
                coord = getattr(ce, "runtime_data", None)
                if coord is not None and isinstance(getattr(coord, "data", None), dict):
                    for ext_id in list(removed_ext_ids):
                        coord.data.pop(ext_id, None)

    return web.json_response({
        "ok": True,
        "counts": {k: len(v) for k, v in changes.items()},
        "changes": changes,
    })


# ---------------------------------------------------------------------------
# Gemini Assist Exposure Policy & Voice Pipeline Setup
# ---------------------------------------------------------------------------


async def handle_gemini_setup(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Configure or audit Gemini Assist exposure, system prompt, and voice pipeline.

    Supports ``cmd=status`` (read-only audit), ``cmd=configure`` (applies
    security exposure exclusions, enriches floor/area/entity metadata, syncs
    the Gemini system prompt, and sets ``Google Gemini`` as the preferred
    Assist pipeline), and ``cmd=remove_ipp`` (removes redundant IPP entries).
    Passing ``test=1`` runs a live ``conversation.process`` smoke test.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request carrying ``cmd``, ``test``, and ``q``.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``cmd``, ``actions_taken``,
        ``errors``, ``gemini_entries``, ``gemini_states``,
        ``preferred_pipeline_id``, ``pipelines``, ``lock_and_camera_exposed``,
        ``security_covers_exposed``, ``lock_only_scripts_exposed``,
        ``printer_exposed``, ``exposed_groups_summary``, ``printer_entities``,
        and ``test_reply``.

    Side effects:
        When ``cmd=configure``, mutates Assist entity exposure settings, HA
        registries, Gemini conversation config subentries, and the Assist
        pipeline store.
    """
    cmd = request.query.get("cmd", "status").strip().lower()
    errs: list[str] = []
    actions_taken: list[str] = []

    # Collect live states for Brother SNMP vs IPP comparison and Assist exposure policy
    from homeassistant.helpers import entity_registry as er_mod
    ent_reg = er_mod.async_get(hass)
    printer_entities: dict[str, list[dict[str, Any]]] = {"brother": [], "ipp": []}
    lock_and_cam_ids: set[str] = set()
    available_entity_ids: set[str] = set()
    active_brother_ids: set[str] = set()
    for e in ent_reg.entities.values():
        if e.platform in ("brother", "ipp"):
            st = hass.states.get(e.entity_id)
            printer_entities[e.platform].append({
                "entity_id": e.entity_id,
                "disabled_by": str(e.disabled_by) if e.disabled_by else None,
                "state": st.state if st else None,
                "unit": st.attributes.get("unit_of_measurement") if st else None,
            })
        if not e.disabled_by:
            available_entity_ids.add(e.entity_id)
            if e.platform == "brother":
                active_brother_ids.add(e.entity_id)
        if e.entity_id.startswith(("lock.", "camera.")):
            lock_and_cam_ids.add(e.entity_id)
    for st in hass.states.async_all():
        available_entity_ids.add(st.entity_id)
        if st.entity_id.startswith(("lock.", "camera.")):
            lock_and_cam_ids.add(st.entity_id)

    # Resolve pure exposure allow/deny lists via home_helpers
    policy = resolve_assist_exposure_targets(
        available_entity_ids=available_entity_ids,
        active_brother_ids=active_brother_ids,
        lock_and_camera_ids=lock_and_cam_ids,
    )
    lock_only_script_ids = tuple(policy["lock_scripts"])
    printer_expose_ids = list(policy["exposed_by_group"].get("brother_printer", []))
    excluded_cover_ids = list(policy["excluded_covers"])

    if cmd == "configure":
        # 1. Exclude ALL direct lock.*, camera.*, & Tesla cabin/cargo cover entities from Assist,
        #    while exposing dedicated lock-only scripts and curated home/vehicle/weather/calendar/sensor groups.
        try:
            from homeassistant.components.homeassistant.exposed_entities import (
                async_expose_entity,
            )
            for eid in policy["exclude_ids"]:
                async_expose_entity(hass, "conversation", eid, False)
            for eid in policy["expose_ids"]:
                async_expose_entity(hass, "conversation", eid, True)
            actions_taken.append(
                f"Excluded {len(lock_and_cam_ids)} lock/camera entity(ies) and "
                f"{len(excluded_cover_ids)} Tesla access cover(s) from Assist"
            )
            if lock_only_script_ids:
                actions_taken.append(f"Exposed {len(lock_only_script_ids)} lock-only script(s) to Assist")
            group_counts = {k: len(v) for k, v in policy["exposed_by_group"].items()}
            if group_counts:
                total_curated = sum(group_counts.values())
                actions_taken.append(
                    f"Exposed {total_curated} curated entity(ies) across {len(group_counts)} group(s) to Assist"
                )
        except Exception as err:
            errs.append(f"expose_error: {err}")

        # 1b. Clean up Floor aliases, Area floor links, and missing Entity areas/labels so Gemini has complete context
        try:
            from homeassistant.helpers import area_registry as ar_mod
            from homeassistant.helpers import floor_registry as fl_mod
            fl_reg = fl_mod.async_get(hass)
            ar_reg = ar_mod.async_get(hass)

            # Floor aliases so "First Floor / 1st Floor" & "Second Floor / 2nd Floor" resolve cleanly
            floor_alias_map = {
                "downstairs": {"First Floor", "1st Floor", "Main Floor"},
                "upstairs": {"Second Floor", "2nd Floor"},
            }
            for fid, add_aliases in floor_alias_map.items():
                fl = fl_reg.async_get_floor(fid)
                if fl:
                    merged = set(fl.aliases or set()) | add_aliases
                    if merged != set(fl.aliases or set()):
                        fl_reg.async_update(fid, aliases=merged)
                        actions_taken.append(f"Updated floor '{fid}' aliases")

            # Assign Front door area to outside floor
            fd_area = ar_reg.async_get_area("front_door")
            if fd_area and not fd_area.floor_id:
                ar_reg.async_update("front_door", floor_id="outside")
                actions_taken.append("Assigned area 'front_door' to floor 'outside'")

            # Fix unlabeled / unassigned fan, light & curated Assist entities
            ent_fixes: dict[str, dict[str, Any]] = {
                "switch.master_bedroom_fan": {"area_id": "bedroom", "labels": {"fan"}, "aliases": {"Master Bedroom Floor Fan", "Bedroom Fan"}},
                "switch.office_desk_fan": {"area_id": "office", "labels": {"fan"}, "aliases": {"Office Fan", "Desk Fan"}},
                "switch.tree_1": {"area_id": "living_room", "labels": {"lights"}, "aliases": {"Christmas Tree", "Living Room Tree"}},
                "light.upstairs_hallway_closet": {"area_id": "upstairs_hallway", "labels": {"lights"}},
                "light.family_room_ceiling_light_1_2": {"labels": {"lights"}},
                "light.family_room_ceiling_light_2_2": {"labels": {"lights"}},
                "light.family_room_ceiling_light_3_2": {"labels": {"lights"}},
                "light.family_room_ceiling_light_4_2": {"labels": {"lights"}},
            }
            for aeid, a_aliases in ASSIST_ENTITY_ALIASES.items():
                if aeid in ent_fixes:
                    ent_fixes[aeid]["aliases"] = set(ent_fixes[aeid].get("aliases") or set()) | set(a_aliases)
                else:
                    ent_fixes[aeid] = {"aliases": set(a_aliases)}
            fixed_cnt = 0
            for eid, fix in ent_fixes.items():
                e_obj = ent_reg.async_get(eid)
                if not e_obj:
                    continue
                upd: dict[str, Any] = {}
                if "area_id" in fix and not e_obj.area_id:
                    upd["area_id"] = fix["area_id"]
                if "labels" in fix:
                    merged_lbl = set(e_obj.labels or set()) | set(fix["labels"])
                    if merged_lbl != set(e_obj.labels or set()):
                        upd["labels"] = merged_lbl
                if "aliases" in fix:
                    merged_al = set(e_obj.aliases or set()) | set(fix["aliases"])
                    if merged_al != set(e_obj.aliases or set()):
                        upd["aliases"] = merged_al
                if upd:
                    ent_reg.async_update_entity(eid, **upd)
                    fixed_cnt += 1
            if fixed_cnt:
                actions_taken.append(f"Enriched area/labels/aliases on {fixed_cnt} fan & light entities")
        except Exception as err:
            errs.append(f"registry_enrich_error: {err}")

        # 2. Update Gemini Conversation prompt only if changed (updating triggers entry reload)
        try:
            from . import profile_config as _pc

            _asst = _pc.get_household_profile().get("assistant_name") or "Home Hub"
            desired_prompt = (
                f"You are the {_asst} Smart Home voice and chat assistant running on Home Assistant.\n"
                "Answer questions truthfully and control exposed smart home devices accurately.\n"
                "Keep responses concise, natural, and in plain text without markdown symbols, bullet lists, or asterisks.\n"
                "IMPORTANT DEVICE CONTEXT:\n"
                "- Several ceiling fans, exhaust/shower fans, and desk/floor fans are wired to smart switches that Home Assistant exposes under the 'light' domain, but they are FANS (labeled 'Ceiling Fans', 'Shower Fans', or 'Fan', or have 'Fan' in their name).\n"
                "- Always refer to those fan entities as fans (e.g. 'Turned on the Master Bedroom ceiling fan'), NEVER call a fan a 'light'.\n"
                "- When asked to turn on or off 'lights' (for a room, floor, or whole house), ONLY control actual light entities (labeled 'Lights') and do NOT toggle ceiling fans, shower fans, or floor/desk fans unless explicitly asked.\n"
                "- Floors: Downstairs (1st Floor), Upstairs (2nd Floor), Basement, and Outside.\n"
                "- Security & Locks: Direct lock entities, security cameras, and Tesla frunk/trunk/windows covers are intentionally excluded. You MAY lock doors when asked using the exposed lock-only scripts (Lock Front Door, Lock Garage Door, Lock All Doors, Goodnight House), but NEVER attempt to unlock any door or vehicle lock or open vehicle trunks/frunks/windows — politely explain that unlocking and vehicle access covers are disabled for security."
            )
            reloaded_gem = False
            gem_entries = [
                ce for ce in hass.config_entries.async_entries("google_generative_ai_conversation")
            ]
            for ce in gem_entries:
                for sub_id, sub in list(ce.subentries.items()):
                    if sub.subentry_type == "conversation":
                        cur_prompt = str(sub.data.get("prompt") or "")
                        cur_apis = sub.data.get("llm_hass_api")
                        if cur_prompt != desired_prompt or cur_apis != ["assist"]:
                            new_data = dict(sub.data)
                            new_data["llm_hass_api"] = ["assist"]
                            new_data["prompt"] = desired_prompt
                            hass.config_entries.async_update_subentry(ce, sub, data=new_data)
                            reloaded_gem = True
                            actions_taken.append(f"Updated Gemini conversation subentry ({sub.title})")
            if reloaded_gem:
                # Allow HA time to reload the conversation subentry before probing pipelines
                await asyncio.sleep(2.0)
        except Exception as err:
            errs.append(f"prompt_error: {err}")

        # 3. Create or update 'Google Gemini' Assist Pipeline and set as Preferred
        try:
            from homeassistant.components.assist_pipeline import pipeline as ap_pipe
            pipe_data = hass.data.get(getattr(ap_pipe, "DATA_PIPELINE", "assist_pipeline"))
            if pipe_data is None:
                # Fallback: locate PipelineData in hass.data by attribute
                for v in hass.data.values():
                    if hasattr(v, "pipeline_store") and hasattr(v.pipeline_store, "async_set_preferred_item"):
                        pipe_data = v
                        break
            if pipe_data and hasattr(pipe_data, "pipeline_store"):
                store = pipe_data.pipeline_store

                # Inspect exact supported languages & voices from live STT and TTS entities
                stt_langs: list[str] = []
                tts_langs: list[str] = []
                tts_voices_out: list[dict[str, str]] = []
                chosen_stt_lang = "en-US"
                chosen_tts_lang = "en-US"
                chosen_tts_voice = None

                try:
                    from homeassistant.components.stt import async_get_speech_to_text_entity
                    stt_ent = async_get_speech_to_text_entity(hass, "stt.google_ai_stt")
                    if stt_ent:
                        stt_langs = list(getattr(stt_ent, "supported_languages", []) or [])
                        if stt_langs:
                            for cand in ("en-US", "en-us", "en", "en-GB"):
                                if cand in stt_langs:
                                    chosen_stt_lang = cand
                                    break
                            else:
                                en_match = next((l for l in stt_langs if str(l).lower().startswith("en")), None)
                                chosen_stt_lang = en_match or stt_langs[0]
                except Exception as err:
                    errs.append(f"stt_inspect_error: {err}")

                try:
                    from homeassistant.components.tts.helper import get_engine_instance
                    tts_ent = get_engine_instance(hass, "tts.google_ai_tts")
                    if tts_ent:
                        tts_langs = list(getattr(tts_ent, "supported_languages", []) or [])
                        if tts_langs:
                            for cand in ("en-US", "en-us", "en", "en-GB"):
                                if cand in tts_langs:
                                    chosen_tts_lang = cand
                                    break
                            else:
                                en_match = next((l for l in tts_langs if str(l).lower().startswith("en")), None)
                                chosen_tts_lang = en_match or tts_langs[0]
                        voices = tts_ent.async_get_supported_voices(chosen_tts_lang) if hasattr(tts_ent, "async_get_supported_voices") else None
                        if voices:
                            tts_voices_out = [{"id": v.voice_id, "name": v.name} for v in voices]
                            preferred_names = ("sulafat", "zephyr", "aoede", "kore", "puck", "leda")
                            picked = None
                            for pref_v in preferred_names:
                                picked = next(
                                    (
                                        v.voice_id
                                        for v in voices
                                        if str(v.voice_id).lower() == pref_v or str(v.name).lower() == pref_v
                                    ),
                                    None,
                                )
                                if picked:
                                    break
                            chosen_tts_voice = picked or voices[0].voice_id
                except Exception as err:
                    errs.append(f"tts_inspect_error: {err}")

                pipeline_params = {
                    "name": "Google Gemini",
                    "language": "en",
                    "conversation_engine": "conversation.google_ai_conversation",
                    "conversation_language": "en",
                    "stt_engine": "stt.google_ai_stt" if hass.states.get("stt.google_ai_stt") else None,
                    "stt_language": chosen_stt_lang if hass.states.get("stt.google_ai_stt") else None,
                    "tts_engine": "tts.google_ai_tts" if hass.states.get("tts.google_ai_tts") else "tts.google_translate_en_com",
                    "tts_language": chosen_tts_lang,
                    "tts_voice": chosen_tts_voice,
                    "wake_word_entity": None,
                    "wake_word_id": None,
                    "prefer_local_intents": False,
                }
                actions_taken.append(
                    f"Resolved STT lang={chosen_stt_lang} (from {len(stt_langs)}), TTS lang={chosen_tts_lang} (from {len(tts_langs)}), voice={chosen_tts_voice} (from {len(tts_voices_out)})"
                )
                # Upsert the 'Google Gemini' Assist pipeline and mark it preferred
                existing_gem = None
                for item in store.async_items():
                    it_name = item.get("name") if isinstance(item, dict) else getattr(item, "name", None)
                    it_eng = item.get("conversation_engine") if isinstance(item, dict) else getattr(item, "conversation_engine", None)
                    if it_name == "Google Gemini" or it_eng == "conversation.google_ai_conversation":
                        existing_gem = item
                        break
                if existing_gem:
                    ex_id = existing_gem["id"] if isinstance(existing_gem, dict) else existing_gem.id
                    updated = await store.async_update_item(ex_id, pipeline_params)
                    target_id = updated["id"] if isinstance(updated, dict) else updated.id
                    actions_taken.append(f"Updated Assist pipeline 'Google Gemini' ({target_id})")
                else:
                    created = await store.async_create_item(pipeline_params)
                    target_id = created["id"] if isinstance(created, dict) else created.id
                    actions_taken.append(f"Created Assist pipeline 'Google Gemini' ({target_id})")
                store.async_set_preferred_item(target_id)
                actions_taken.append(f"Set 'Google Gemini' ({target_id}) as preferred Assist pipeline")
            else:
                errs.append("assist_pipeline store not found in hass.data")
        except Exception as err:
            errs.append(f"pipeline_error: {err}")

    # Optional cleanup: remove duplicate IPP printer config entries when Brother SNMP is preferred
    if cmd == "remove_ipp":
        try:
            ipp_entries = list(hass.config_entries.async_entries("ipp"))
            for ce in ipp_entries:
                await hass.config_entries.async_remove(ce.entry_id)
                actions_taken.append(f"Removed redundant IPP config entry: {ce.title} ({ce.entry_id})")
        except Exception as err:
            errs.append(f"remove_ipp_error: {err}")

    # Optional live smoke test of Gemini Assist
    test_reply = None
    if request.query.get("test", "").strip() == "1":
        try:
            test_q = request.query.get("q", "What is the current kitchen temperature?").strip()
            res = await hass.services.async_call(
                "conversation",
                "process",
                {"agent_id": "conversation.google_ai_conversation", "text": test_q},
                blocking=True,
                return_response=True,
            )
            test_reply = res
        except Exception as err:
            errs.append(f"test_error: {err}")

    # Read back current exposure state of locks & cameras + Tesla security covers + lock-only scripts + curated groups
    exposure_map: dict[str, bool] = {}
    security_covers_exposure: dict[str, bool] = {}
    lock_scripts_exposure: dict[str, bool] = {}
    printer_exposure: dict[str, bool] = {}
    exposed_groups_summary: dict[str, dict[str, int]] = {}
    try:
        from homeassistant.components.homeassistant.exposed_entities import (
            async_should_expose,
        )
        for eid in sorted(lock_and_cam_ids):
            exposure_map[eid] = bool(async_should_expose(hass, "conversation", eid))
        for cid in excluded_cover_ids:
            security_covers_exposure[cid] = bool(async_should_expose(hass, "conversation", cid))
        for seid in ASSIST_LOCK_ONLY_SCRIPTS:
            if ent_reg.async_get(seid) or hass.states.get(seid):
                lock_scripts_exposure[seid] = bool(async_should_expose(hass, "conversation", seid))
        for peid in printer_expose_ids:
            printer_exposure[peid] = bool(async_should_expose(hass, "conversation", peid))
        for gname, gids in policy["exposed_by_group"].items():
            exp_cnt = sum(1 for gid in gids if async_should_expose(hass, "conversation", gid))
            exposed_groups_summary[gname] = {"exposed": exp_cnt, "total": len(gids)}
    except Exception as err:
        errs.append(f"exposure_read_error: {err}")

    # Serialize registered Assist pipelines and identify the currently preferred pipeline ID
    pipelines_out: list[dict[str, Any]] = []
    preferred_id = None
    try:
        from homeassistant.components.assist_pipeline import pipeline as ap_pipe
        pipe_data = hass.data.get(getattr(ap_pipe, "DATA_PIPELINE", "assist_pipeline"))
        if pipe_data is None:
            for v in hass.data.values():
                if hasattr(v, "pipeline_store") and hasattr(v.pipeline_store, "async_set_preferred_item"):
                    pipe_data = v
                    break
        if pipe_data and hasattr(pipe_data, "pipeline_store"):
            raw_items = list(pipe_data.pipeline_store.async_items())
            for pit in raw_items:
                if hasattr(pit, "to_json"):
                    pipelines_out.append(pit.to_json())
                elif isinstance(pit, dict):
                    pipelines_out.append(pit)
                else:
                    pipelines_out.append({
                        "id": getattr(pit, "id", None),
                        "name": getattr(pit, "name", None),
                        "conversation_engine": getattr(pit, "conversation_engine", None),
                        "stt_engine": getattr(pit, "stt_engine", None),
                        "tts_engine": getattr(pit, "tts_engine", None),
                        "tts_voice": getattr(pit, "tts_voice", None),
                        "prefer_local_intents": getattr(pit, "prefer_local_intents", None),
                    })
            preferred_id = pipe_data.pipeline_store.async_get_preferred_item()
    except Exception as err:
        errs.append(f"pipeline_read_error: {err}")

    gemini_entries_info = [
        {"entry_id": ce.entry_id, "title": ce.title, "state": str(ce.state), "reason": ce.reason}
        for ce in hass.config_entries.async_entries("google_generative_ai_conversation")
    ]
    gemini_states = {
        eid: (hass.states.get(eid).state if hass.states.get(eid) else None)
        for eid in (
            "conversation.google_ai_conversation",
            "stt.google_ai_stt",
            "tts.google_ai_tts",
            "ai_task.google_ai_task",
        )
    }
    return web.json_response({
        "ok": len(errs) == 0,
        "cmd": cmd,
        "actions_taken": actions_taken,
        "errors": errs,
        "gemini_entries": gemini_entries_info,
        "gemini_states": gemini_states,
        "preferred_pipeline_id": preferred_id,
        "pipelines": pipelines_out,
        "lock_and_camera_exposed": exposure_map,
        "security_covers_exposed": security_covers_exposure,
        "lock_only_scripts_exposed": lock_scripts_exposure,
        "printer_exposed": printer_exposure,
        "exposed_groups_summary": exposed_groups_summary,
        "printer_entities": printer_entities,
        "test_reply": test_reply,
    })


# ---------------------------------------------------------------------------
# Seasonal Theme Store & Birthday Trigger
# ---------------------------------------------------------------------------


async def handle_theme_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Read or update per-user seasonal theme settings and birthday triggers.

    Resolves the caller's HA user ID (authenticated user takes precedence over
    ``user_id`` query param), handles ``cmd=set`` updates (theme, garland,
    particles), evaluates automatic household birthday overrides on reads, and
    returns the active Lovelace resource map alongside global extra-module
    registration status.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp GET request carrying ``cmd``, ``user_id``,
            ``user_name``, ``theme``, ``garland``, and ``particles``.

    Returns:
        JSON ``web.Response`` with keys ``ok``, ``scope``, ``user_id``,
        ``theme_config``, ``resources``, and ``global_extra_module``.

    Side effects:
        Reads and atomically writes ``.storage/seasonal_theme.json`` when
        updated or when birthday rules trigger, and ensures the global theme
        ``extra_modules`` registration.
    """
    cmd = request.query.get("cmd", "status").strip().lower()
    theme_path = hub_storage_path(hass, "seasonal_theme.json")

    # Resolve per-user identity: authenticated HA user takes precedence over query parameter
    hass_user = request.get("hass_user") if hasattr(request, "get") else None
    auth_uid = normalize_theme_user_id(getattr(hass_user, "id", "") if hass_user is not None else "")
    query_uid = normalize_theme_user_id(request.query.get("user_id", ""))
    user_id = auth_uid or query_uid
    user_name = str(
        (getattr(hass_user, "name", "") if auth_uid and hass_user is not None else "")
        or request.query.get("user_name", "")
    ).strip()[:64]
    scope = "user" if user_id else "default"

    now_ts = int(time.time())

    def _load_theme_store() -> dict[str, Any]:
        """Load and normalize the seasonal theme store from ``.storage``.

        Returns:
            Normalized theme store dict with ``default`` and ``users`` maps.
        """
        d = load_storage_json_sync(theme_path, dict)
        return normalize_theme_store(d if isinstance(d, dict) else {}, now_ts=now_ts)

    def _save_theme_store(data: dict[str, Any]) -> None:
        """Atomically persist the seasonal theme store dictionary to disk.

        Args:
            data: Normalized theme store dictionary to write.

        Returns:
            None.
        """
        save_storage_json_sync(theme_path, data)

    store = await hass.async_add_executor_job(_load_theme_store)
    ny_bday = now_ny()
    today_iso = ny_bday.strftime("%Y-%m-%d")

    # Select either the resolved per-user entry or the household default entry
    if user_id:
        users_map = store.setdefault("users", {})
        is_new_user = user_id not in users_map
        t_data = normalize_theme_entry(users_map.get(user_id), now_ts=now_ts)
        if user_name:
            t_data["user_name"] = user_name
    else:
        is_new_user = False
        t_data = normalize_theme_entry(store.get("default"), now_ts=now_ts)

    # Combine optional per-user birthdays from Admin Hub with any household profile birthdays
    admin_birthdays = await admin.async_get_configured_birthdays(hass)
    prof_raw = profile_config.get_household_profile().get("birthdays") or []
    prof_birthdays = [f"{m:02d}-{d:02d}" for m, d in parse_birthday_mmdd_list(prof_raw)]
    all_birthdays = sorted({*admin_birthdays, *prof_birthdays})

    dirty = False
    if cmd == "set":
        # Sanitize and apply manual theme/decoration selections
        if "theme" in request.query:
            raw_theme = request.query.get("theme", "auto").strip()
            t_data["theme"] = re.sub(r"[^a-z0-9_-]", "", raw_theme.lower())[:40] or "auto"
            # Recording manual_set_date and clearing birthday flags prevents auto-birthday from overriding today's pick
            t_data["manual_set_date"] = today_iso
            t_data.pop("auto_birthday_active", None)
            t_data.pop("pre_birthday_theme", None)
        if "garland" in request.query:
            t_data["garland"] = request.query.get("garland", "1").strip() in ("1", "true", "yes")
        if "particles" in request.query:
            t_data["particles"] = request.query.get("particles", "1").strip() in ("1", "true", "yes")
        t_data["updated_at"] = now_ts
        dirty = True
    else:
        # Automatic Birthday Theme Trigger on Admin-configured or household birthdays (evaluated per user)
        if apply_birthday_theme_rule(t_data, now_dt=ny_bday, now_ts=now_ts, birthdays=all_birthdays):
            dirty = True

    # Write back only when manual settings changed or a birthday auto-transition fired
    if dirty:
        if user_id:
            store.setdefault("users", {})[user_id] = t_data
        else:
            store["default"] = t_data
        await hass.async_add_executor_job(_save_theme_store, store)

    t_out = {**t_data, "birthdays": all_birthdays}
    if user_id:
        t_out["user_id"] = user_id
        if is_new_user and not dirty:
            t_out["is_default"] = True

    # Collect current Lovelace /local/ resource URLs so the frontend can inspect cache-busted versions
    res_map: dict[str, str] = {}
    try:
        ll = hass.data.get("lovelace")
        res_col = getattr(ll, "resources", None) or (ll.get("resources") if isinstance(ll, dict) else None)
        if res_col and hasattr(res_col, "async_items"):
            for it in res_col.async_items():
                u = str(it.get("url") or "")
                if "/local/" in u:
                    base = u.split("?")[0].rsplit("/", 1)[-1]
                    res_map[base] = u
    except Exception:
        pass
    extra_mod_info = _ensure_global_theme_extra_module(hass)
    return web.json_response({
        "ok": True,
        "scope": scope,
        "user_id": user_id or None,
        "theme_config": t_out,
        "resources": res_map,
        "global_extra_module": extra_mod_info,
    })


# ---------------------------------------------------------------------------
# Lightweight TTS Audio Proxy
# ---------------------------------------------------------------------------


async def handle_tts_audio(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Proxy short (<=200 char) Google Translate TTS MP3 audio with 1-hour caching.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp GET request carrying optional ``text`` query
            parameter.

    Returns:
        ``web.Response`` containing ``audio/mpeg`` bytes with
        ``Cache-Control: public, max-age=3600``, or an HTTP 502 error text
        response if the upstream TTS fetch fails.
    """
    from urllib.parse import quote as _url_quote

    # Cap query text to Google Translate TTS's 200-character limit
    txt = request.query.get("text", "The bus is close, go outside.").strip()[:200]
    g_url = f"https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q={_url_quote(txt, safe='')}"
    try:
        async with _pooled_session(hass) as session:
            async with session.get(
                g_url,
                headers={"User-Agent": "Mozilla/5.0"},
                timeout=aiohttp.ClientTimeout(total=8.0),
            ) as gresp:
                if gresp.status == 200:
                    mp3_bytes = await gresp.read()
                    return web.Response(
                        body=mp3_bytes,
                        content_type="audio/mpeg",
                        headers={"Cache-Control": "public, max-age=3600"},
                    )
    except Exception as terr:
        return web.Response(status=502, text=str(terr))
    # Return 502 Bad Gateway when upstream returns a non-200 status
    return web.Response(status=502, text="TTS fetch failed")

