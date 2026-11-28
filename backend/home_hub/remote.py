"""Multi-room TV, Roku, webOS, Vizio, soundbar, and Apple Watch remote orchestrator.

Coordinates room selection, closed-loop Wi-Fi soundbar and Vizio SmartCast volume
ramping, Android TV passthrough wake guards, Roku ECP/HTTP navigation & app
launching, LG webOS Wake-on-LAN sync, actionable iOS/Apple Watch notifications,
and the WebSocket bridge for Roku Private Listening PCM audio.

Connectors: ``connections.roku``.
HTTP/WS handlers: ``HomeHubWsView`` (``/api/home_hub/ws``), ``handle_watch_remote``,
``handle_wol``, ``handle_apps``, ``handle_icon``, ``handle_launch``, and
``handle_remote_type``.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from typing import Any

import aiohttp
from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant

from . import env_config, profile_config
from .connections.roku import (
    DEFAULT_REMOTE_RTCP_PORT,
    LOCAL_RTCP_PORT,
    LOCAL_RTP_PORT,
    RTCP_BYE_PACKET,
    RTCP_CVER_PACKET,
    RTCP_RR_PACKET,
    RTCP_VDLY_PACKET,
    VDLY_MICROSECONDS,
    RokuHeadphonesSession,
    _ecp2_one_shot,
    _ecp2_send_keys,
    _find_live_ip_for_macs,
    _launch_webos_app_on_entity,
    _probe_tcp_any,
    _schedule_webos_wake_and_sync,
    _send_wol_packets_sync,
    async_send_wol_packets,
    roku_http_keypress,
    roku_launch_app,
    roku_query_apps,
    roku_query_icon,
    roku_send_type_keys,
    vizio_get_audio_settings,
    vizio_get_live_audio_state,
    vizio_get_power_and_input,
    vizio_get_volume_info,
    vizio_lookup_connection,
    vizio_send_key_command,
    vizio_send_volume_steps,
    vizio_set_mute,
    vizio_set_volume_closed_loop,
    webos_send_type_input,
)
from .dashboards import _ensure_all_dashboards
from .helpers.home_helpers import (
    ROKU_AUTH_SEED,
    WEBOS_INACTIVE_STATES,
    _compute_auth_response,
    _is_tv_state_active,
    build_roku_type_keys,
    classify_soundbar_passthrough_state,
    compute_roku_auth_response,
    extract_service_entity_ids,
    is_roku_tv_input,
    is_tv_state_active,
)
from .network import _ensure_asuswrt_temp_sensors
from .shared import (
    DOMAIN,
    _LOGGER,
    _normalize_notify_services,
)

# --- Room Registry & App Launch Maps ---

_DEFAULT_REMOTE_ORDER: tuple[str, ...] = (
    "master_bedroom",
    "family_room",
    "playroom",
    "guest_room",
    "basement",
)

# Safety ceiling enforced on both closed-loop slider ramps and step-up button presses
MAX_REMOTE_VOLUME_PCT: int = 70

_DEFAULT_REMOTE_ROOMS: dict[str, dict[str, str]] = {
    "master_bedroom": {
        "id": "master_bedroom",
        "name": "Master Bedroom",
        "short": "Master Bed",
        "tv_entity": "media_player.master_bedroom_tv",
        "tv_remote": "remote.master_bedroom_tv",
        "roku_entity": "media_player.master_bedroom_roku",
        "roku_remote": "remote.master_bedroom_roku",
        "roku_ip": env_config.ROKU_MASTER_IP,
        "roku_port": "HDMI-3",
    },
    "family_room": {
        "id": "family_room",
        "name": "Family Room",
        "short": "Family Room",
        "tv_entity": "media_player.family_room_tv",
        "tv_remote": "remote.family_room_tv",
        "roku_entity": "media_player.family_room_roku",
        "roku_remote": "remote.family_room_roku",
        "roku_ip": env_config.ROKU_FAMILY_IP,
        "roku_port": "HDMI-1",
    },
    "playroom": {
        "id": "playroom",
        "name": "Playroom",
        "short": "Playroom",
        "tv_entity": "media_player.playroom_tv",
        "tv_remote": "remote.playroom_tv",
        "roku_entity": "media_player.playroom_roku",
        "roku_remote": "remote.playroom_roku",
        "roku_ip": env_config.ROKU_PLAYROOM_IP,
        "roku_port": "HDMI-1",
    },
    "guest_room": {
        "id": "guest_room",
        "name": "Guest Bedroom",
        "short": "Guest Bed",
        "tv_entity": "media_player.guest_room_tv",
        "tv_remote": "remote.guest_room_tv",
        "roku_entity": "media_player.guest_room_roku",
        "roku_remote": "remote.guest_room_roku",
        "roku_ip": env_config.ROKU_GUEST_IP,
        "roku_port": "HDMI-3",
    },
    "basement": {
        "id": "basement",
        "name": "Basement",
        "short": "Basement",
        "platform": "webos",
        "tv_entity": "media_player.basement_tv",
        "tv_remote": "",
        "roku_entity": "",
        "roku_remote": "",
        "roku_ip": "",
        "roku_port": "HDMI 1",
        "wol_macs": ",".join(env_config.WEBOS_BASEMENT_WOL_MACS),
    },
}

_prof_order, _prof_rooms = profile_config.get_remote_rooms()
WATCH_REMOTE_ORDER: tuple[str, ...] = _prof_order or _DEFAULT_REMOTE_ORDER
WATCH_REMOTE_ROOMS: dict[str, dict[str, str]] = _prof_rooms or _DEFAULT_REMOTE_ROOMS

WEBOS_APP_MAP: dict[str, tuple[str, str]] = {
    "app_netflix": ("Netflix", "netflix"),
    "app_youtube": ("YouTube", "youtube.leanback.v4"),
    "app_disney": ("Disney+", "com.disney.disneyplus-prod"),
    "app_plex": ("Plex", "cdp-30"),
    "app_hulu": ("Hulu", "hulu"),
    "app_max": ("HBO Max", "com.hbo.hbomax"),
    "app_prime": ("Prime Video", "amazon"),
    "app_apple": ("Apple TV", "com.apple.appletv"),
}

WATCH_APP_IDS: dict[str, tuple[str, str]] = {
    "app_netflix": ("12", "Netflix"),
    "app_youtube": ("837", "YouTube"),
    "app_disney": ("291097", "Disney+"),
    "app_plex": ("13535", "Plex"),
    "app_hulu": ("2285", "Hulu"),
    "app_max": ("61322", "HBO Max"),
    "app_prime": ("13", "Prime Video"),
    "app_apple": ("551012", "Apple TV"),
}


# --- Room Selection, Soundbar Passthrough Guard & Volume Control ---


def _get_active_watch_room_id(hass: HomeAssistant) -> str:
    """Resolve the currently selected room ID for remote and Apple Watch commands.

    Checks sources in priority order: ``input_select.active_roku``, cached
    ``hass.data[DOMAIN]["watch_active_room"]``, the first powered-on room TV in
    ``WATCH_REMOTE_ORDER``, and finally falls back to ``"master_bedroom"``.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Room key present in ``WATCH_REMOTE_ROOMS`` (or ``"master_bedroom"``).
    """
    # 1. Prefer the live HA input_select helper when it holds a known room key
    sel = hass.states.get("input_select.active_roku")
    if sel and sel.state in WATCH_REMOTE_ROOMS:
        return sel.state
    # 2. Fall back to the last in-memory selection stored by the remote engine
    domain_data = hass.data.setdefault(DOMAIN, {})
    saved = domain_data.get("watch_active_room")
    if saved in WATCH_REMOTE_ROOMS:
        return str(saved)
    # 3. Otherwise pick the first room whose TV is currently powered on
    for r_id in WATCH_REMOTE_ORDER:
        tv_st = hass.states.get(WATCH_REMOTE_ROOMS[r_id]["tv_entity"])
        if tv_st and tv_st.state == "on":
            return r_id
    return "master_bedroom"


def _cancel_vizio_volume_task(hass: HomeAssistant, room_id: str) -> bool:
    """Cancel any in-flight volume ramp task for a room so newer commands take over cleanly.

    Removes ``room_id`` from ``hass.data[DOMAIN]["vizio_volume_tasks"]`` and
    cancels its ``asyncio.Task`` if still running.

    Args:
        hass: Active Home Assistant instance.
        room_id: Room key whose active volume ramp should be cancelled.

    Returns:
        ``True`` if an unfinished task was found and cancelled; ``False`` otherwise.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    tasks_map: dict[str, asyncio.Task[Any]] = domain_data.setdefault("vizio_volume_tasks", {})
    old_task = tasks_map.pop(room_id, None)
    if old_task is not None and not old_task.done():
        old_task.cancel()
        return True
    return False


def _get_online_soundbar_entities(hass: HomeAssistant, room: dict[str, str]) -> tuple[str, str] | None:
    """Return a room's Wi-Fi soundbar entities when online and reporting live volume.

    Verifies the configured ``soundbar_entity`` exists, is neither off nor
    unavailable/unknown, and exposes a numeric ``volume_level`` attribute.

    Args:
        hass: Active Home Assistant instance.
        room: Room configuration dictionary from ``WATCH_REMOTE_ROOMS``.

    Returns:
        ``(soundbar_media_player_entity, soundbar_remote_entity)`` if usable,
        or ``None`` when the room has no online Wi-Fi soundbar.
    """
    sb_entity = room.get("soundbar_entity") or ""
    sb_remote = room.get("soundbar_remote") or ""
    if not sb_entity:
        return None
    st = hass.states.get(sb_entity)
    if not st or str(st.state or "").lower() in ("unavailable", "unknown", "off"):
        return None
    raw_v = st.attributes.get("volume_level")
    if not isinstance(raw_v, (int, float)):
        return None
    return sb_entity, sb_remote


def _read_soundbar_passthrough_status(hass: HomeAssistant, room: dict[str, str]) -> tuple[str, str]:
    """Classify an Android TV passthrough soundbar's current foreground mode and app.

    Combines state/attributes from the soundbar's ``media_player`` and
    ``remote`` entities and delegates classification to
    ``classify_soundbar_passthrough_state``.

    Args:
        hass: Active Home Assistant instance.
        room: Room configuration dictionary containing ``soundbar_entity``,
            ``soundbar_remote``, and ``soundbar_passthrough_app``.

    Returns:
        ``(mode, cur_app)`` where ``mode`` is ``"passthrough"``, ``"menu"``, or
        an inactive/waking state, and ``cur_app`` is the trimmed active app or
        activity identifier string.
    """
    sb_entity = room.get("soundbar_entity") or ""
    sb_remote = room.get("soundbar_remote") or ""
    passthrough_app = room.get("soundbar_passthrough_app") or ""
    sb_st = hass.states.get(sb_entity) if sb_entity else None
    sb_rem_st = hass.states.get(sb_remote) if sb_remote else None
    sb_state = sb_st.state if sb_st else "off"
    sb_app_id = (sb_st.attributes.get("app_id") or sb_st.attributes.get("app_name") or "") if sb_st else ""
    sb_activity = (sb_rem_st.attributes.get("current_activity") or "") if sb_rem_st else ""
    mode = classify_soundbar_passthrough_state(sb_state, sb_app_id, sb_activity, passthrough_app)
    cur_app = str(sb_app_id or sb_activity or "").strip()
    return mode, cur_app


def _cancel_soundbar_roku_guard(hass: HomeAssistant, room_id: str) -> bool:
    """Cancel an active Android TV soundbar passthrough wake guard task for a room.

    Removes ``room_id`` from ``hass.data[DOMAIN]["soundbar_roku_guard_tasks"]``
    and cancels its background monitor task when the TV turns off or a new
    forced guard supersedes it.

    Args:
        hass: Active Home Assistant instance.
        room_id: Room key whose wake guard task should be stopped.

    Returns:
        ``True`` if an active guard task was cancelled; ``False`` otherwise.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    tasks_map: dict[str, asyncio.Task[Any]] = domain_data.setdefault("soundbar_roku_guard_tasks", {})
    old_task = tasks_map.pop(room_id, None)
    if old_task is not None and not old_task.done():
        old_task.cancel()
        return True
    return False


async def _send_soundbar_passthrough_switch(
    hass: HomeAssistant,
    room: dict[str, str],
    *,
    include_androidtv_cmd: bool = False,
) -> list[str]:
    """Switch an Android TV passthrough soundbar back to its HDMI-IN Roku input.

    Optionally launches the soundbar's passthrough activity and sends
    ``TV_INPUT_HDMI_1`` over ``androidtv_remote`` before sending a Roku ``Home``
    keypress (HDMI-CEC One-Touch Play) so the Roku reclaims video focus.

    Args:
        hass: Active Home Assistant instance.
        room: Room configuration dictionary with soundbar and Roku fields.
        include_androidtv_cmd: When ``True``, escalate to direct
            ``remote.turn_on`` activity + ``TV_INPUT_HDMI_1`` commands on the
            soundbar before sending Roku ``Home``.

    Returns:
        Ordered list of action tokens executed (e.g. ``"sb_activity"``,
        ``"sb_hdmi1_key"``, ``"roku_home"``).
    """
    actions: list[str] = []
    sb_remote = room.get("soundbar_remote") or ""
    passthrough_app = room.get("soundbar_passthrough_app") or ""
    roku_ip = room.get("roku_ip") or ""
    roku_remote = room.get("roku_remote") or ""

    # Escalation path: command the Android TV soundbar directly into its HDMI-IN passthrough app
    if include_androidtv_cmd and sb_remote and hass.states.get(sb_remote):
        if passthrough_app:
            try:
                await hass.services.async_call(
                    "remote",
                    "turn_on",
                    {"entity_id": sb_remote, "activity": passthrough_app},
                    blocking=True,
                )
                actions.append("sb_activity")
            except Exception as err:
                _LOGGER.debug("Soundbar activity launch (%s) failed: %s", passthrough_app, err)
        try:
            await hass.services.async_call(
                "remote",
                "send_command",
                {"entity_id": sb_remote, "command": "TV_INPUT_HDMI_1"},
                blocking=True,
            )
            actions.append("sb_hdmi1_key")
        except Exception as err:
            _LOGGER.debug("Soundbar TV_INPUT_HDMI_1 failed: %s", err)
        # Brief pause so the soundbar finishes switching inputs before CEC One-Touch Play fires
        await asyncio.sleep(0.35)

    # Primary gentle nudge: Roku Home triggers HDMI-CEC One-Touch Play back to the Roku input
    if roku_ip or roku_remote:
        await roku_http_keypress(
            hass,
            roku_ip,
            "Home",
            fallback_remote_entity=roku_remote,
            timeout=2.5,
        )
        actions.append("roku_home")

    return actions


def _schedule_soundbar_roku_guard(
    hass: HomeAssistant,
    room_id: str,
    *,
    trigger: str = "power_on",
    verify_vizio_power: bool = False,
    force: bool = False,
) -> bool:
    """Schedule a closed-loop wake guard keeping an Android TV passthrough soundbar on its Roku input.

    Watches the soundbar's live Android TV foreground app over the ~16s TV wake
    window. Aborts immediately if the TV is off or tuned to a non-Roku HDMI
    input. Intervenes only when the soundbar lands in its launcher menu, trying
    Roku ``Home`` (HDMI-CEC One-Touch Play) first and escalating to direct
    ``androidtv_remote`` passthrough switching until ``soundbar_passthrough_app``
    stabilizes. Stores diagnostic results under
    ``hass.data[DOMAIN]["last_roku_guard_results"][room_id]``.

    Args:
        hass: Active Home Assistant instance.
        room_id: Room key from ``WATCH_REMOTE_ROOMS``.
        trigger: Event origin string (e.g. ``"service_turn_on"``,
            ``"watch_power"``, ``"tv_state_on"``, ``"soundbar_state_on"``,
            ``"roku_home"``, or ``"manual"``).
        verify_vizio_power: When ``True``, abort if the live Vizio probe
            reports the TV is powered off.
        force: When ``True``, cancel any in-flight guard and bypass the 18s
            deduplication cooldown.

    Returns:
        ``True`` if a background guard task was scheduled; ``False`` if the room
        lacks passthrough configuration or was deduplicated.
    """
    room = WATCH_REMOTE_ROOMS.get(room_id)
    if not room or not room.get("soundbar_entity") or not room.get("soundbar_passthrough_app"):
        return False

    domain_data = hass.data.setdefault(DOMAIN, {})
    tasks_map: dict[str, asyncio.Task[Any]] = domain_data.setdefault("soundbar_roku_guard_tasks", {})
    ts_map: dict[str, float] = domain_data.setdefault("soundbar_roku_guard_ts", {})
    now_mono = time.monotonic()

    # Deduplicate overlapping wake triggers unless force=True explicitly supersedes them
    existing = tasks_map.get(room_id)
    if existing is not None and not existing.done():
        if not force:
            return False
        existing.cancel()
        tasks_map.pop(room_id, None)
    elif not force and trigger in ("tv_state_on", "soundbar_state_on"):
        # Avoid re-running when HA's delayed Vizio poll fires 10-15s after a service_turn_on / soundbar wake
        if (now_mono - ts_map.get(room_id, 0.0)) < 18.0:
            return False

    ts_map[room_id] = now_mono
    tv_entity = room["tv_entity"]
    tv_remote = room.get("tv_remote", "")
    roku_port = room.get("roku_port", "HDMI-1")

    async def _probe_vizio_live() -> tuple[bool | None, str | None]:
        """Query the Vizio SmartCast API for live power/input, falling back to HA state.

        Returns:
            ``(power_on, current_input)`` where either element may be ``None`` if
            neither Vizio SmartCast nor HA state can report it.
        """
        v_host, v_tok = vizio_lookup_connection(hass, tv_entity, tv_remote)
        power_on: bool | None = None
        cur_input: str | None = None
        if v_host:
            try:
                v_info = await vizio_get_power_and_input(hass, v_host, v_tok, timeout=2.5)
                power_on = v_info.get("power_on")
                cur_input = v_info.get("current_input")
            except Exception as verr:
                _LOGGER.debug("Vizio live wake probe failed for %s: %s", room_id, verr)
        # Fill any missing fields from HA's cached TV entity state
        tv_st_now = hass.states.get(tv_entity)
        if power_on is None and tv_st_now is not None:
            power_on = _is_tv_state_active(tv_st_now.state)
        if not cur_input and tv_st_now is not None:
            raw_src = tv_st_now.attributes.get("source")
            if raw_src:
                cur_input = str(raw_src).strip()
        return power_on, cur_input

    async def _guard() -> None:
        """Background monitor loop that watches soundbar passthrough state and intervenes if stuck in menu.

        Records final diagnostics into ``last_roku_guard_results[room_id]`` and
        unregisters itself from ``soundbar_roku_guard_tasks`` on exit.

        Returns:
            None.
        """
        start_m = time.monotonic()
        initial_mode, initial_app = _read_soundbar_passthrough_status(hass, room)
        diag: dict[str, Any] = {
            "room": room_id,
            "trigger": trigger,
            "started_at": int(time.time()),
            "initial_mode": initial_mode,
            "initial_app": initial_app,
            "interventions": 0,
            "actions_taken": [],
            "settled": False,
            "aborted": None,
            "current_input": None,
        }
        try:
            # Wait briefly so HDMI-CEC wake handshakes settle before probing Vizio and soundbar state
            if trigger in ("service_turn_on", "watch_power"):
                initial_delay = 1.6
            elif trigger in ("tv_state_on", "soundbar_state_on"):
                initial_delay = 0.7
            else:
                initial_delay = 0.15
            await asyncio.sleep(initial_delay)

            # Confirm the TV is actually on (if required) and not intentionally on a non-Roku HDMI input
            power_on, cur_input = await _probe_vizio_live()
            diag["current_input"] = cur_input
            if verify_vizio_power and power_on is False:
                diag["aborted"] = "tv_off"
                return
            if is_roku_tv_input(cur_input, roku_port) is False:
                diag["aborted"] = "non_roku_input"
                return

            max_window = 16.0
            attempts = 0
            last_attempt_m = 0.0
            passthrough_since: float | None = None
            verified_input = cur_input is not None

            while (time.monotonic() - start_m) < max_window:
                # Re-check HA TV source each tick so manual input switches abort immediately
                tv_st_loop = hass.states.get(tv_entity)
                if tv_st_loop is not None:
                    ha_src = tv_st_loop.attributes.get("source")
                    if is_roku_tv_input(ha_src, roku_port) is False:
                        diag["aborted"] = "switched_input"
                        diag["current_input"] = str(ha_src)
                        return

                mode, cur_app = _read_soundbar_passthrough_status(hass, room)
                diag["final_mode"] = mode
                diag["final_app"] = cur_app
                now_m = time.monotonic()

                if mode == "passthrough":
                    # Require sustained passthrough stability before declaring the wake settled
                    if passthrough_since is None:
                        passthrough_since = now_m
                    stable_for = now_m - passthrough_since
                    elapsed = now_m - start_m
                    if (attempts > 0 and stable_for >= 3.5) or (attempts == 0 and stable_for >= 5.0 and elapsed >= 7.5):
                        diag["settled"] = True
                        return
                elif mode == "menu":
                    # Soundbar hijacked display with its Android TV launcher; intervene up to 3 times with backoff
                    passthrough_since = None
                    if attempts < 3 and (attempts == 0 or (now_m - last_attempt_m) >= 2.6):
                        if not verified_input:
                            p_now, in_now = await _probe_vizio_live()
                            if in_now:
                                verified_input = True
                                diag["current_input"] = in_now
                            if verify_vizio_power and p_now is False:
                                diag["aborted"] = "tv_off"
                                return
                            if is_roku_tv_input(in_now, roku_port) is False:
                                diag["aborted"] = "non_roku_input"
                                return
                        attempts += 1
                        last_attempt_m = time.monotonic()
                        # First attempt uses gentle Roku Home CEC; subsequent attempts escalate to androidtv_remote
                        sent = await _send_soundbar_passthrough_switch(
                            hass,
                            room,
                            include_androidtv_cmd=(attempts >= 2),
                        )
                        diag["interventions"] = attempts
                        diag["actions_taken"].extend(sent)
                else:
                    # Soundbar is still waking/offline/initializing; send one gentle Roku Home nudge after 4s
                    passthrough_since = None
                    if (
                        attempts == 0
                        and (now_m - start_m) >= 4.0
                        and trigger in ("service_turn_on", "watch_power", "manual")
                    ):
                        attempts += 1
                        last_attempt_m = now_m
                        sent = await _send_soundbar_passthrough_switch(
                            hass,
                            room,
                            include_androidtv_cmd=False,
                        )
                        diag["interventions"] = attempts
                        diag["actions_taken"].extend(sent)

                await asyncio.sleep(0.9)

            # Capture terminal mode after the 16s watch window expires
            end_mode, end_app = _read_soundbar_passthrough_status(hass, room)
            diag["final_mode"] = end_mode
            diag["final_app"] = end_app
            diag["settled"] = end_mode == "passthrough"
        except asyncio.CancelledError:
            diag["aborted"] = "cancelled"
            raise
        except Exception as err:
            diag["aborted"] = f"error:{err}"
            _LOGGER.warning("Soundbar Roku wake guard error for %s: %s", room_id, err)
        finally:
            diag["elapsed_sec"] = round(time.monotonic() - start_m, 2)
            domain_data.setdefault("last_roku_guard_results", {})[room_id] = diag
            cur_task = asyncio.current_task()
            if tasks_map.get(room_id) is cur_task:
                tasks_map.pop(room_id, None)

    tasks_map[room_id] = hass.async_create_task(_guard())
    return True


async def _set_androidtv_soundbar_volume(
    hass: HomeAssistant,
    sb_entity: str,
    sb_remote: str,
    target_pct: int,
) -> dict[str, Any]:
    """Perform closed-loop Wi-Fi volume ramping on an Android TV Remote soundbar.

    Bypasses slow HDMI-CEC forwarding by using native ``media_player.volume_set``
    when supported (feature bit 4) or calibrated protobuf ``VOLUME_UP`` /
    ``VOLUME_DOWN`` bursts with push-readback settling, per-leg click budgets,
    single-reversal overshoot protection, and stall detection.

    Args:
        hass: Active Home Assistant instance.
        sb_entity: Soundbar ``media_player.*`` entity ID.
        sb_remote: Optional soundbar ``remote.*`` entity ID for batched repeats.
        target_pct: Desired volume percentage (clamped to ``0..100``).

    Returns:
        Result dictionary containing ``ok``, ``volume``, ``target``, ``method``
        (``"androidtv_noop"``, ``"androidtv_set"``, or ``"androidtv_wifi"``),
        ``steps_sent``, and optional ``initial``, ``step_gain``, ``passes``, or
        ``error`` keys.
    """
    target = max(0, min(100, int(round(float(target_pct)))))

    def _read_cur() -> tuple[int | None, bool]:
        """Read the soundbar's current volume percentage and mute flag from HA state.

        Returns:
            ``(volume_pct, is_muted)`` where ``volume_pct`` is ``0..100`` or
            ``None`` when unavailable.
        """
        st = hass.states.get(sb_entity)
        if not st:
            return None, False
        rv = st.attributes.get("volume_level")
        vol_i = max(0, min(100, int(round(float(rv) * 100)))) if isinstance(rv, (int, float)) else None
        return vol_i, bool(st.attributes.get("is_volume_muted"))

    cur, is_muted = _read_cur()
    if cur is None:
        return {"ok": False, "error": "Soundbar volume unavailable", "target": target}

    # Unmute before ramping above zero so volume steps take audible effect immediately
    if target > 0 and is_muted:
        try:
            await hass.services.async_call(
                "media_player",
                "volume_mute",
                {"entity_id": sb_entity, "is_volume_muted": False},
                blocking=True,
            )
        except Exception:
            pass

    if cur == target:
        return {"ok": True, "volume": cur, "target": target, "method": "androidtv_noop", "steps_sent": 0}

    # Check if entity natively supports VOLUME_SET (bit 4) for single-shot volume assignment
    st_init = hass.states.get(sb_entity)
    features = int(st_init.attributes.get("supported_features") or 0) if st_init else 0
    if features & 4:
        await hass.services.async_call(
            "media_player",
            "volume_set",
            {"entity_id": sb_entity, "volume_level": target / 100.0},
            blocking=True,
        )
        await asyncio.sleep(0.25)
        after_v, _ = _read_cur()
        return {
            "ok": True,
            "volume": after_v if after_v is not None else target,
            "target": target,
            "initial": cur,
            "method": "androidtv_set",
            "steps_sent": 0,
        }

    # Persistent TLS protobuf stepping directly over Wi-Fi (instant push readbacks!).
    # Android TV input dispatcher drains ~15 keys/sec (0.065s/step). Matching that rate
    # with budget-capped <=25-click chunks and 2-read settle guarantees zero overshoot.
    initial_cur = cur
    initial_dir = 1 if target > cur else -1
    step_gain = 1.0
    total_steps = 0
    leg_start_vol = cur
    leg_steps_sent = 0
    reversals = 0
    stalls = 0
    passes_log: list[dict[str, Any]] = []

    async def _send_clicks(direction: int, count: int) -> None:
        """Send a paced burst of volume up/down clicks via soundbar remote or media_player.

        Args:
            direction: Positive for volume up, non-positive for volume down.
            count: Number of discrete key clicks to dispatch.

        Returns:
            None.
        """
        key = "VOLUME_UP" if direction > 0 else "VOLUME_DOWN"
        if sb_remote and hass.states.get(sb_remote):
            await hass.services.async_call(
                "remote",
                "send_command",
                {
                    "entity_id": sb_remote,
                    "command": key,
                    "num_repeats": int(count),
                    "delay_secs": 0.065,
                },
                blocking=True,
            )
        else:
            # Fallback to per-click media_player service calls when no remote entity exists
            svc = "volume_up" if direction > 0 else "volume_down"
            for i in range(int(count)):
                await hass.services.async_call(
                    "media_player",
                    svc,
                    {"entity_id": sb_entity},
                    blocking=True,
                )
                if i + 1 < count:
                    await asyncio.sleep(0.065)

    async def _wait_push_settled(prev_v: int) -> int | None:
        """Wait for the Android TV input queue to drain and return a stabilized volume readback.

        Polls HA state up to 6 times after an initial 0.45s drain delay until
        two consecutive reads return the same volume percentage.

        Args:
            prev_v: Volume percentage recorded before the click burst.

        Returns:
            Settled volume percentage, or ``prev_v`` if no readback arrived.
        """
        # Allow Android input queue to drain, then confirm 2 matching push readbacks
        await asyncio.sleep(0.45)
        last_v: int | None = None
        for _ in range(6):
            v_now, _ = _read_cur()
            if v_now is not None:
                if last_v is not None and v_now == last_v:
                    return v_now
                last_v = v_now
            await asyncio.sleep(0.22)
        return last_v if last_v is not None else prev_v

    for pass_num in range(1, 10):
        tol = 0 if target in (0, 100) else max(1, int(step_gain / 2))
        err = target - cur
        if abs(err) <= tol or total_steps >= 130:
            break
        direction = 1 if err > 0 else -1
        if direction != initial_dir:
            # Allow at most one corrective reversal so delayed push readbacks cannot cause volume oscillation
            if reversals >= 1:
                break
            reversals += 1
            leg_start_vol = cur
            leg_steps_sent = 0

        # Track per-leg step budget so queued presses cannot run past the target before state settles
        leg_est_total = max(1, int(round(abs(target - leg_start_vol) / max(1.0, step_gain))))
        leg_rem_budget = max(0, leg_est_total - leg_steps_sent)

        if pass_num == 1:
            # Send a small probe burst first to calibrate step_gain on soundbars that move >1% per click
            clicks = min(abs(err), 3) if abs(err) > 4 else abs(err)
        else:
            est = max(1, int(round(abs(err) / max(1.0, step_gain))))
            max_chunk = 5 if direction != initial_dir else 25
            if leg_rem_budget > 0:
                clicks = min(max_chunk, est, leg_rem_budget)
            else:
                clicks = min(max_chunk, est)
            clicks = max(1, clicks)

        await _send_clicks(direction, clicks)
        total_steps += clicks
        leg_steps_sent += clicks

        next_v = await _wait_push_settled(cur)
        if next_v is None:
            stalls += 1
            if stalls >= 2:
                break
            continue

        moved = (next_v - cur) * direction
        passes_log.append({"pass": pass_num, "from": cur, "sent": clicks * direction, "to": next_v})
        cur = next_v

        # Reset leg baseline once the estimated leg clicks have been expended
        if (leg_est_total - leg_steps_sent) <= 0:
            leg_start_vol = cur
            leg_steps_sent = 0

        if moved <= 0:
            # Abort after two consecutive zero-movement passes (e.g. hardware floor/ceiling or sleep)
            stalls += 1
            if stalls >= 2:
                break
        else:
            stalls = 0
            # Calibrate step_gain from pass 1 when each click shifts volume by more than 1%
            if pass_num == 1 and moved > clicks + 1:
                step_gain = max(1.0, min(10.0, moved / max(1, clicks)))

    # Ensure unmuted after lifting off 0
    if target > 0:
        _, muted_after = _read_cur()
        if muted_after:
            try:
                await hass.services.async_call(
                    "media_player",
                    "volume_mute",
                    {"entity_id": sb_entity, "is_volume_muted": False},
                    blocking=True,
                )
            except Exception:
                pass

    return {
        "ok": True,
        "volume": cur,
        "target": target,
        "initial": initial_cur,
        "method": "androidtv_wifi",
        "steps_sent": total_steps,
        "step_gain": round(step_gain, 2),
        "passes": passes_log,
    }


async def _await_volume_task(
    tasks_map: dict[str, asyncio.Task[Any]],
    room_id: str,
    task: asyncio.Task[Any],
    target: int,
) -> dict[str, Any]:
    """Track and await a room volume ramp task, handling superseding cancellations cleanly.

    Registers ``task`` in ``tasks_map[room_id]``, awaits completion via
    ``asyncio.wait`` so an internal task cancellation returns a structured
    ``cancelled=True`` dict rather than raising, while still cancelling ``task``
    if the HTTP caller itself disconnects.

    Args:
        tasks_map: Mutable mapping of ``room_id`` to active volume ramp tasks.
        room_id: Room key owning the volume ramp.
        task: Newly created ``asyncio.Task`` returning a volume result dict.
        target: Requested target volume percentage.

    Returns:
        Dictionary containing ``room`` plus either ``cancelled=True`` or the
        underlying ramp result fields.
    """
    tasks_map[room_id] = task
    try:
        await asyncio.wait({task})
        if task.cancelled():
            return {"ok": True, "room": room_id, "cancelled": True, "target": target}
        res = task.result()
    finally:
        # Cancel orphaned worker task if the caller was cancelled mid-await
        if not task.done():
            task.cancel()
        if tasks_map.get(room_id) is task:
            tasks_map.pop(room_id, None)
    return {"room": room_id, **res}


async def _set_room_volume_accurate(hass: HomeAssistant, room_id: str, target_pct: int) -> dict[str, Any]:
    """Set room TV volume via webOS, direct Wi-Fi soundbar, closed-loop Vizio, or HA fallback.

    Enforces the ``MAX_REMOTE_VOLUME_PCT`` safety cap, cancels any in-flight
    volume ramp for ``room_id``, stores diagnostics in
    ``hass.data[DOMAIN]["last_volume_results"][room_id]``, and refreshes
    ``sensor.watch_remote_status`` on success.

    Args:
        hass: Active Home Assistant instance.
        room_id: Room key in ``WATCH_REMOTE_ROOMS``.
        target_pct: Desired volume percentage (clamped to ``0..MAX_REMOTE_VOLUME_PCT``).

    Returns:
        Result dictionary with ``ok``, ``room``, ``volume``, ``target``,
        ``method`` (or ``cancelled`` / ``error``).
    """
    room = WATCH_REMOTE_ROOMS.get(room_id)
    if not room:
        return {"ok": False, "error": f"Unknown room: {room_id}"}

    target = max(0, min(MAX_REMOTE_VOLUME_PCT, int(round(float(target_pct)))))
    tv_entity = room["tv_entity"]
    was_cancelled = _cancel_vizio_volume_task(hass, room_id)

    # LG webOS natively accepts exact volume_set percentages without CEC stepping
    if room.get("platform") == "webos":
        await hass.services.async_call(
            "media_player",
            "volume_set",
            {"entity_id": tv_entity, "volume_level": target / 100.0},
            blocking=True,
        )
        return {"ok": True, "room": room_id, "volume": target, "target": target, "method": "webos"}

    domain_data = hass.data.setdefault(DOMAIN, {})
    tasks_map: dict[str, asyncio.Task[Any]] = domain_data.setdefault("vizio_volume_tasks", {})

    # Prefer direct Wi-Fi Android TV Remote soundbar when online (bypasses slow HDMI-CEC!)
    sb_pair = _get_online_soundbar_entities(hass, room)
    if sb_pair is not None:
        sb_entity, sb_remote = sb_pair

        async def _run_sb_ramp() -> dict[str, Any]:
            """Execute the Android TV Wi-Fi soundbar ramp and record its result.

            Returns:
                Result dictionary from ``_set_androidtv_soundbar_volume``.
            """
            # Give any cancelled ramp's in-flight clicks a moment to settle before reading baseline volume
            if was_cancelled:
                await asyncio.sleep(0.20)
            res = await _set_androidtv_soundbar_volume(hass, sb_entity, sb_remote, target)
            domain_data.setdefault("last_volume_results", {})[room_id] = dict(res)
            if res.get("ok"):
                _update_watch_remote_sensor(hass, last_cmd=f"vol:{res.get('volume')}")
            return res

        task = hass.async_create_task(_run_sb_ramp())
        return await _await_volume_task(tasks_map, room_id, task, target)

    # Fall back to standard HA media_player.volume_set when no Vizio SmartCast credentials exist
    v_host, v_tok = vizio_lookup_connection(hass, tv_entity, room.get("tv_remote", ""))
    if not v_host:
        await hass.services.async_call(
            "media_player",
            "volume_set",
            {"entity_id": tv_entity, "volume_level": target / 100.0},
            blocking=True,
        )
        return {"ok": True, "room": room_id, "volume": target, "target": target, "method": "ha_fallback"}

    async def _ha_read_vol() -> int | None:
        """Force-refresh the Vizio TV entity in HA and return its integer volume percentage.

        Returns:
            Clamped ``0..100`` volume percentage, or ``None`` if unavailable.
        """
        try:
            await hass.services.async_call(
                "homeassistant",
                "update_entity",
                {"entity_id": tv_entity},
                blocking=True,
            )
        except Exception:
            pass
        st_now = hass.states.get(tv_entity)
        raw_v = st_now.attributes.get("volume_level") if st_now else None
        if isinstance(raw_v, (int, float)):
            return max(0, min(100, int(round(float(raw_v) * 100))))
        return None

    async def _on_unmuted() -> None:
        """Schedule a non-blocking HA entity refresh after the Vizio ramp unmutes the TV.

        Returns:
            None.
        """
        try:
            await hass.services.async_call(
                "homeassistant",
                "update_entity",
                {"entity_id": tv_entity},
                blocking=False,
            )
        except Exception:
            pass

    async def _run_ramp() -> dict[str, Any]:
        """Run the closed-loop Vizio SmartCast volume ramp and sync HA entity state.

        Returns:
            Result dictionary from ``vizio_set_volume_closed_loop``.
        """
        # Allow a cancelled Vizio HDMI-CEC burst to finish draining before sampling baseline volume
        if was_cancelled:
            await asyncio.sleep(0.45)
        res = await vizio_set_volume_closed_loop(
            hass,
            v_host,
            v_tok,
            target,
            ha_read_volume=_ha_read_vol,
            on_unmuted=_on_unmuted,
            max_volume=MAX_REMOTE_VOLUME_PCT,
        )
        domain_data.setdefault("last_volume_results", {})[room_id] = dict(res)
        if res.get("ok"):
            # Sync HA's media_player state so dashboards immediately reflect the final ramped level
            try:
                await hass.services.async_call(
                    "homeassistant",
                    "update_entity",
                    {"entity_id": tv_entity},
                    blocking=True,
                )
            except Exception:
                pass
            _update_watch_remote_sensor(hass, last_cmd=f"vol:{res.get('volume')}")
        return res

    task = hass.async_create_task(_run_ramp())
    return await _await_volume_task(tasks_map, room_id, task, target)


# --- Watch Remote Command Execution & Service Engine ---


def _update_watch_remote_sensor(hass: HomeAssistant, last_cmd: str = "") -> dict[str, Any]:
    """Publish the active room's TV/Roku summary state and attributes to ``sensor.watch_remote_status``.

    Reads the currently active room's TV and Roku ``media_player`` entities,
    formats a compact complication string (room, power, active app, volume/mute),
    and updates ``sensor.watch_remote_status`` in HA state memory.

    Args:
        hass: Active Home Assistant instance.
        last_cmd: Optional short tag describing the most recent remote command.

    Returns:
        Dictionary containing ``state`` plus all published sensor attributes
        (``active_room``, ``room_name``, ``short_name``, ``tv_state``,
        ``tv_volume``, ``tv_muted``, ``tv_source``, ``roku_app``, ``roku_ip``,
        ``last_command``, ``updated_at``).
    """
    room_id = _get_active_watch_room_id(hass)
    room = WATCH_REMOTE_ROOMS.get(room_id, WATCH_REMOTE_ROOMS["master_bedroom"])
    is_webos = room.get("platform") == "webos"
    tv_st = hass.states.get(room["tv_entity"])
    rk_st = hass.states.get(room["roku_entity"]) if room.get("roku_entity") else None
    tv_on = bool(tv_st and _is_tv_state_active(tv_st.state))
    vol_raw = tv_st.attributes.get("volume_level") if tv_st else None
    vol_pct = round(float(vol_raw) * 100) if isinstance(vol_raw, (int, float)) else None
    muted = bool(tv_st and tv_st.attributes.get("is_volume_muted"))
    # webOS reports its active app directly via TV source; Roku rooms report via roku_entity
    rk_app = (
        (tv_st.attributes.get("source") or "")
        if is_webos and tv_st
        else (
            (rk_st.attributes.get("app_name") or rk_st.attributes.get("source") or "")
            if rk_st
            else ""
        )
    )
    tv_src = (tv_st.attributes.get("source") or room["roku_port"]) if tv_st else room["roku_port"]

    # Assemble compact Apple Watch complication summary
    status_parts = [room["short"], "ON" if tv_on else "OFF"]
    if tv_on:
        if rk_app and rk_app != "Home":
            status_parts.append(str(rk_app))
        if muted:
            status_parts.append("MUTED")
        elif vol_pct is not None:
            status_parts.append(f"{vol_pct}%")
    state_str = " · ".join(status_parts)

    attrs = {
        "friendly_name": "Apple Watch Remote",
        "icon": "mdi:watch-variant",
        "active_room": room_id,
        "room_name": room["name"],
        "short_name": room["short"],
        "tv_state": "on" if tv_on else "off",
        "tv_volume": vol_pct,
        "tv_muted": muted,
        "tv_source": tv_src,
        "roku_app": rk_app or "Home",
        "roku_ip": room["roku_ip"],
        "last_command": last_cmd,
        "updated_at": int(time.time()),
    }
    hass.states.async_set("sensor.watch_remote_status", state_str, attrs)
    return {"state": state_str, **attrs}


async def _execute_watch_remote_command(
    hass: HomeAssistant,
    cmd: str,
    room_override: str = "",
    app_id: str = "",
) -> dict[str, Any]:
    """Route a Watch, iOS action, scene, or dashboard remote command to the target room's devices.

    Normalizes ``ios.action_fired`` and ``scene.*``/``script.*`` aliases,
    updates the active room if requested, and dispatches power, volume (with
    ``MAX_REMOTE_VOLUME_PCT`` safety capping), mute, app launch, or navigation
    keys to LG webOS, Vizio SmartCast, Android TV Wi-Fi soundbars, or Roku ECP.

    Args:
        hass: Active Home Assistant instance.
        cmd: Command or iOS/scene alias name (case-insensitive).
        room_override: Optional room key to target and persist as active.
        app_id: Optional channel/app identifier when ``cmd == "launch"``.

    Returns:
        Result dictionary containing ``ok``, ``action``, ``room``, updated
        ``status`` sensor payload, and command-specific metadata (e.g.
        ``tv_was_on``, ``capped``, ``muted``, ``channel_id``, or ``app``).
    """
    cmd_clean = (cmd or "").strip().lower()
    domain_data = hass.data.setdefault(DOMAIN, {})

    # Handle ios.action_fired actionName aliases directly
    ios_map: dict[str, tuple[str, str]] = {
        "watch_remote_room_cycle": ("cycle_room", ""),
        "watch_room_master_bedroom": ("set_room", "master_bedroom"),
        "watch_room_family_room": ("set_room", "family_room"),
        "watch_room_playroom": ("set_room", "playroom"),
        "watch_room_guest_room": ("set_room", "guest_room"),
        "watch_remote_power": ("power", ""),
        "watch_remote_play_pause": ("play_pause", ""),
        "watch_remote_vol_up": ("vol_up", ""),
        "watch_remote_vol_down": ("vol_down", ""),
        "watch_remote_mute": ("mute", ""),
        "watch_remote_ok": ("ok", ""),
        "watch_remote_up": ("up", ""),
        "watch_remote_down": ("down", ""),
        "watch_remote_left": ("left", ""),
        "watch_remote_right": ("right", ""),
        "watch_remote_back": ("back", ""),
        "watch_remote_home": ("home", ""),
        "watch_remote_replay": ("replay", ""),
        "watch_power_master_bedroom": ("power", "master_bedroom"),
        "watch_power_family_room": ("power", "family_room"),
        "watch_power_playroom": ("power", "playroom"),
        "watch_power_guest_room": ("power", "guest_room"),
        "watch_app_netflix": ("app_netflix", ""),
        "watch_app_youtube": ("app_youtube", ""),
        "watch_app_disney": ("app_disney", ""),
        "watch_app_plex": ("app_plex", ""),
        "remote_tv_power": ("power", ""),
        "remote_play_pause": ("play_pause", ""),
        "remote_volume_up": ("vol_up", ""),
        "remote_volume_down": ("vol_down", ""),
        "remote_volume_mute": ("mute", ""),
        "remote_nav_ok": ("ok", ""),
        "remote_nav_up": ("up", ""),
        "remote_nav_down": ("down", ""),
        "remote_nav_left": ("left", ""),
        "remote_nav_right": ("right", ""),
        "remote_nav_back": ("back", ""),
        "remote_nav_home": ("home", ""),
        "remote_nav_replay": ("replay", ""),
        "remote_room_cycle": ("cycle_room", ""),
        "remote_room_master_bedroom": ("set_room", "master_bedroom"),
        "remote_room_family_room": ("set_room", "family_room"),
        "remote_room_playroom": ("set_room", "playroom"),
        "remote_room_guest_bedroom": ("set_room", "guest_room"),
        "remote_master_bedroom_power": ("power", "master_bedroom"),
        "remote_family_room_power": ("power", "family_room"),
        "remote_playroom_power": ("power", "playroom"),
        "remote_guest_bedroom_power": ("power", "guest_room"),
        "remote_launch_netflix": ("app_netflix", ""),
        "remote_launch_youtube": ("app_youtube", ""),
        "remote_launch_disney": ("app_disney", ""),
        "remote_launch_plex": ("app_plex", ""),
        "watch_open_wrist_remote": ("push_watch_remote", ""),
        "remote_send_to_watch": ("push_watch_remote", ""),
    }
    # Strip HA entity domain prefixes when triggered via scene.remote_* or script.remote_*
    if cmd_clean.startswith("scene.") or cmd_clean.startswith("script."):
        cmd_clean = cmd_clean.split(".", 1)[1]
    if cmd_clean in ios_map:
        mapped_cmd, mapped_room = ios_map[cmd_clean]
        cmd_clean = mapped_cmd
        if mapped_room and not room_override:
            room_override = mapped_room

    if cmd_clean == "push_watch_remote":
        return await _push_wrist_remote_notification(hass)

    # Persist room override into domain state and input_select.active_roku when supplied
    if room_override in WATCH_REMOTE_ROOMS:
        room_id = room_override
        domain_data["watch_active_room"] = room_id
        if hass.states.get("input_select.active_roku"):
            await hass.services.async_call(
                "input_select",
                "select_option",
                {"entity_id": "input_select.active_roku", "option": room_id},
                blocking=True,
            )
    else:
        room_id = _get_active_watch_room_id(hass)

    if cmd_clean == "set_room":
        info = _update_watch_remote_sensor(hass, last_cmd=f"room:{room_id}")
        return {"ok": True, "action": "set_room", "room": room_id, "status": info}

    if cmd_clean == "cycle_room":
        cur_idx = WATCH_REMOTE_ORDER.index(room_id) if room_id in WATCH_REMOTE_ORDER else 0
        next_room = WATCH_REMOTE_ORDER[(cur_idx + 1) % len(WATCH_REMOTE_ORDER)]
        domain_data["watch_active_room"] = next_room
        if hass.states.get("input_select.active_roku"):
            await hass.services.async_call(
                "input_select",
                "select_option",
                {"entity_id": "input_select.active_roku", "option": next_room},
                blocking=True,
            )
        info = _update_watch_remote_sensor(hass, last_cmd=f"cycle:{next_room}")
        return {"ok": True, "action": "cycle_room", "room": next_room, "status": info}

    room = WATCH_REMOTE_ROOMS.get(room_id, WATCH_REMOTE_ROOMS["master_bedroom"])
    is_webos = room.get("platform") == "webos"
    tv_st = hass.states.get(room["tv_entity"])
    tv_on = bool(tv_st and _is_tv_state_active(tv_st.state))

    async def _roku_http_key(key_name: str) -> None:
        """Send a single Roku ECP HTTP keypress for the active room with HA remote fallback.

        Args:
            key_name: Roku ECP key identifier (e.g. ``"Home"``, ``"Select"``, ``"Play"``).

        Returns:
            None.
        """
        await roku_http_keypress(
            hass,
            room.get("roku_ip", ""),
            key_name,
            fallback_remote_entity=room.get("roku_remote", ""),
            timeout=2.5,
        )

    # Power toggle: stop any volume ramp, handle TV off, webOS WoL wake, or Vizio/Roku wake
    if cmd_clean == "power":
        _cancel_vizio_volume_task(hass, room_id)
        if tv_on:
            _cancel_soundbar_roku_guard(hass, room_id)
            await hass.services.async_call(
                "media_player",
                "turn_off",
                {"entity_id": room["tv_entity"]},
                blocking=True,
            )
        elif is_webos:
            mac_list = [m.strip() for m in room.get("wol_macs", "").split(",") if m.strip()]
            if mac_list:
                await async_send_wol_packets(hass, mac_list, 3)
            _schedule_webos_wake_and_sync(hass, room["tv_entity"], mac_list)
        else:
            await hass.services.async_call(
                "media_player",
                "turn_on",
                {"entity_id": room["tv_entity"]},
                blocking=True,
            )
            # Launch soundbar wake guard on passthrough rooms; otherwise nudge Roku directly
            if room.get("soundbar_passthrough_app"):
                _schedule_soundbar_roku_guard(hass, room_id, trigger="watch_power")
            else:
                hass.async_create_task(_roku_http_key("Home"))
        info = _update_watch_remote_sensor(hass, last_cmd="power")
        return {"ok": True, "action": "power", "room": room_id, "tv_was_on": tv_on, "status": info}

    # Volume up: prefer online Wi-Fi soundbar and enforce MAX_REMOTE_VOLUME_PCT ceiling
    if cmd_clean in ("vol_up", "volume_up"):
        _cancel_vizio_volume_task(hass, room_id)
        sb_pair = _get_online_soundbar_entities(hass, room)
        vol_eid = sb_pair[0] if sb_pair else room["tv_entity"]
        vol_st = hass.states.get(vol_eid)
        raw_v = vol_st.attributes.get("volume_level") if vol_st else None
        cur_pct = max(0, min(100, int(round(float(raw_v) * 100)))) if isinstance(raw_v, (int, float)) else None
        # Probe Vizio directly when HA entity state lacks a numeric volume_level
        if cur_pct is None and not is_webos:
            v_host, v_tok = vizio_lookup_connection(hass, room["tv_entity"], room.get("tv_remote", ""))
            if v_host:
                try:
                    vi = await vizio_get_volume_info(hass, v_host, v_tok, timeout=2.0)
                    if isinstance(vi.get("volume"), (int, float)):
                        cur_pct = int(round(float(vi["volume"])))
                except Exception:
                    pass
        if cur_pct is not None and cur_pct >= MAX_REMOTE_VOLUME_PCT:
            info = _update_watch_remote_sensor(hass, last_cmd="vol_up:capped")
            return {
                "ok": True,
                "action": "vol_up",
                "room": room_id,
                "capped": True,
                "max_volume": MAX_REMOTE_VOLUME_PCT,
                "status": info,
            }
        steps_to_send = 2 if cur_pct is None else max(0, min(2, MAX_REMOTE_VOLUME_PCT - cur_pct))
        for _ in range(steps_to_send):
            await hass.services.async_call(
                "media_player",
                "volume_up",
                {"entity_id": vol_eid},
                blocking=True,
            )
        info = _update_watch_remote_sensor(hass, last_cmd="vol_up")
        return {"ok": True, "action": "vol_up", "room": room_id, "status": info}

    if cmd_clean in ("vol_down", "volume_down"):
        _cancel_vizio_volume_task(hass, room_id)
        sb_pair = _get_online_soundbar_entities(hass, room)
        vol_eid = sb_pair[0] if sb_pair else room["tv_entity"]
        for _ in range(2):
            await hass.services.async_call(
                "media_player",
                "volume_down",
                {"entity_id": vol_eid},
                blocking=True,
            )
        info = _update_watch_remote_sensor(hass, last_cmd="vol_down")
        return {"ok": True, "action": "vol_down", "room": room_id, "status": info}

    if cmd_clean in ("mute", "volume_mute"):
        sb_pair = _get_online_soundbar_entities(hass, room)
        vol_eid = sb_pair[0] if sb_pair else room["tv_entity"]
        vol_st = hass.states.get(vol_eid)
        cur_muted = bool(vol_st and vol_st.attributes.get("is_volume_muted"))
        await hass.services.async_call(
            "media_player",
            "volume_mute",
            {"entity_id": vol_eid, "is_volume_muted": not cur_muted},
            blocking=True,
        )
        info = _update_watch_remote_sensor(hass, last_cmd="mute")
        return {"ok": True, "action": "mute", "room": room_id, "muted": not cur_muted, "status": info}

    # App launching: wake TV if off, then launch on webOS or Roku ECP
    if cmd_clean in WATCH_APP_IDS or (cmd_clean == "launch" and app_id):
        if is_webos:
            w_src, w_aid = WEBOS_APP_MAP.get(cmd_clean, ("", app_id))
            mac_list = [m.strip() for m in room.get("wol_macs", "").split(",") if m.strip()]
            if not tv_on:
                if mac_list:
                    await async_send_wol_packets(hass, mac_list, 3)
                _schedule_webos_wake_and_sync(hass, room["tv_entity"], mac_list, launch_source=w_src, launch_app_id=w_aid)
            else:
                ok = await _launch_webos_app_on_entity(hass, room["tv_entity"], w_src, w_aid)
                if not ok:
                    _schedule_webos_wake_and_sync(hass, room["tv_entity"], mac_list, launch_source=w_src, launch_app_id=w_aid)
            info = _update_watch_remote_sensor(hass, last_cmd=f"launch:{w_src or w_aid}")
            return {"ok": True, "action": "launch", "room": room_id, "app": w_src or w_aid, "status": info}
        ch_id = app_id if (cmd_clean == "launch" and app_id) else WATCH_APP_IDS[cmd_clean][0]
        if not tv_on:
            hass.async_create_task(
                hass.services.async_call(
                    "media_player",
                    "turn_on",
                    {"entity_id": room["tv_entity"]},
                    blocking=False,
                )
            )
        await roku_launch_app(
            hass,
            room["roku_ip"],
            str(ch_id),
            allow_http_fallback=True,
            timeout=4.0,
        )
        info = _update_watch_remote_sensor(hass, last_cmd=f"launch:{ch_id}")
        return {"ok": True, "action": "launch", "room": room_id, "channel_id": ch_id, "status": info}

    # Navigation & Playback
    if is_webos:
        if cmd_clean in ("play_pause", "play"):
            await hass.services.async_call(
                "media_player",
                "media_play_pause",
                {"entity_id": room["tv_entity"]},
                blocking=True,
            )
        else:
            lg_map = {
                "ok": "ENTER", "select": "ENTER", "up": "UP", "down": "DOWN",
                "left": "LEFT", "right": "RIGHT", "back": "BACK", "home": "HOME",
                "info": "INFO", "rev": "REWIND", "fwd": "FASTFORWARD", "replay": "REWIND",
            }
            await hass.services.async_call(
                "webostv",
                "button",
                {"entity_id": room["tv_entity"], "button": lg_map.get(cmd_clean, "ENTER")},
                blocking=True,
            )
        info = _update_watch_remote_sensor(hass, last_cmd=cmd_clean)
        return {"ok": True, "action": cmd_clean, "room": room_id, "status": info}
    cur_src = (tv_st.attributes.get("source") or "").upper() if tv_st else ""
    # Route D-pad keys to the Vizio TV itself whenever the active input is SmartCast/WatchFree or a non-Roku HDMI port
    is_vizio_nav = bool(
        cur_src
        and (
            "SMARTCAST" in cur_src
            or "WATCHFREE" in cur_src
            or ("HDMI" in cur_src and room["roku_port"].upper() not in cur_src)
        )
    )

    if cmd_clean == "home":
        # Pressing Home returns to Roku, switches TV back to Roku HDMI if needed, and rescues soundbar menu
        await _roku_http_key("Home")
        if is_vizio_nav:
            hass.async_create_task(
                hass.services.async_call(
                    "media_player",
                    "select_source",
                    {"entity_id": room["tv_entity"], "source": room["roku_port"]},
                    blocking=False,
                )
            )
        if room.get("soundbar_passthrough_app"):
            sb_mode, _ = _read_soundbar_passthrough_status(hass, room)
            if sb_mode == "menu":
                _schedule_soundbar_roku_guard(hass, room_id, trigger="roku_home", verify_vizio_power=False, force=True)
    elif is_vizio_nav and cmd_clean in ("up", "down", "left", "right", "ok", "select", "back"):
        vizio_map = {
            "up": "UP",
            "down": "DOWN",
            "left": "LEFT",
            "right": "RIGHT",
            "ok": "OK",
            "select": "OK",
            "back": "BACK",
        }
        await hass.services.async_call(
            "remote",
            "send_command",
            {"entity_id": room["tv_remote"], "command": vizio_map[cmd_clean]},
            blocking=True,
        )
    else:
        roku_key_map = {
            "play_pause": "Play",
            "play": "Play",
            "ok": "Select",
            "select": "Select",
            "up": "Up",
            "down": "Down",
            "left": "Left",
            "right": "Right",
            "back": "Back",
            "home": "Home",
            "replay": "InstantReplay",
            "info": "Info",
            "rev": "Rev",
            "fwd": "Fwd",
        }
        ecp_key = roku_key_map.get(cmd_clean, "Select")
        await _roku_http_key(ecp_key)

    info = _update_watch_remote_sensor(hass, last_cmd=cmd_clean)
    return {"ok": True, "action": cmd_clean, "room": room_id, "status": info}


async def _push_wrist_remote_notification(hass: HomeAssistant, target_service: str = "") -> dict[str, Any]:
    """Send an actionable wrist-remote push notification to the Companion mobile app.

    Builds a time-sensitive notification tagged ``tv-wrist-remote`` with quick
    actions for playback, volume, mute, navigation, room cycling, TV power, and
    a deep link to ``watch-remote.html``.

    Args:
        hass: Active Home Assistant instance.
        target_service: Optional ``notify`` service name (without ``notify.``
            prefix); defaults to the configured ``PRIMARY_NOTIFY_SERVICE``.

    Returns:
        Dictionary with ``ok``, ``status`` (sensor snapshot), and either
        ``pushed_to`` on success or ``error`` on failure.
    """
    if not target_service:
        svcs = _normalize_notify_services(env_config.PRIMARY_NOTIFY_SERVICE, hass=hass)
        target_service = svcs[0] if svcs else ""
    info = _update_watch_remote_sensor(hass)
    tv_on = info.get("tv_state") == "on"
    vol_str = "MUTED" if info.get("tv_muted") else (f"{info['tv_volume']}%" if info.get("tv_volume") is not None else "Standby")
    title_str = f"📺 {info['short_name']} · {'ON' if tv_on else 'OFF'}"
    msg_str = f"Roku: {info.get('roku_app') or 'Home'} · Vol: {vol_str} (Tap a button below)"

    payload = {
        "title": title_str,
        "message": msg_str,
        "data": {
            "tag": "tv-wrist-remote",
            "group": "tv-wrist-remote",
            "url": "/local/hub/assets/watch-remote.html",
            "clickAction": "/local/hub/assets/watch-remote.html",
            "push": {
                "interruption-level": "time-sensitive",
            },
            "actions": [
                {"action": "WATCH_ACT_PLAY_PAUSE", "title": "⏯️ Play / Pause", "icon": "sfsymbols:playpause.fill"},
                {"action": "WATCH_ACT_VOL_UP", "title": "🔊 Volume +", "icon": "sfsymbols:speaker.wave.3.fill"},
                {"action": "WATCH_ACT_VOL_DOWN", "title": "🔉 Volume −", "icon": "sfsymbols:speaker.wave.1.fill"},
                {"action": "WATCH_ACT_MUTE", "title": "🔇 Mute", "icon": "sfsymbols:speaker.slash.fill"},
                {"action": "WATCH_ACT_OK", "title": "🟣 OK / Select", "icon": "sfsymbols:record.circle.fill"},
                {"action": "WATCH_ACT_HOME", "title": "🏠 Roku Home", "icon": "sfsymbols:house.fill"},
                {"action": "WATCH_ACT_CYCLE_ROOM", "title": f"🔄 Next Room ({info['short_name']})", "icon": "sfsymbols:arrow.triangle.2.circlepath"},
                {"action": "WATCH_ACT_POWER", "title": f"⚡ Turn TV {'OFF' if tv_on else 'ON'}", "icon": "sfsymbols:power"},
                {"action": "URI", "title": "🎛️ Full Watch D-Pad", "uri": f"{env_config.HA_URL}/local/hub/assets/watch-remote.html", "icon": "sfsymbols:dpad.fill"},
            ],
        },
    }
    try:
        await hass.services.async_call("notify", target_service, payload, blocking=True)
        return {"ok": True, "pushed_to": target_service, "status": info}
    except Exception as err:
        return {"ok": False, "error": str(err), "status": info}


async def _ensure_active_roku_options(hass: HomeAssistant) -> None:
    """Ensure ``input_select.active_roku`` includes ``"basement"`` live and in ``configuration.yaml``.

    Appends ``"basement"`` to the live ``input_select`` options via service call
    if absent, then runs a targeted line-preserving patch on
    ``configuration.yaml`` in the executor thread so the option persists across
    HA restarts.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    try:
        st = hass.states.get("input_select.active_roku")
        if st is not None:
            opts = list(st.attributes.get("options") or [])
            if "basement" not in opts:
                opts.append("basement")
                await hass.services.async_call(
                    "input_select",
                    "set_options",
                    {"entity_id": "input_select.active_roku", "options": opts},
                    blocking=True,
                )

        cfg_path = hass.config.path("configuration.yaml")

        def _patch_cfg_yaml() -> None:
            """Synchronously insert ``- basement`` into the ``active_roku`` YAML options list if missing.

            Preserves surrounding indentation and comments by editing lines in
            place rather than re-dumping the entire YAML file.

            Returns:
                None.
            """
            if not os.path.exists(cfg_path):
                return
            with open(cfg_path, "r", encoding="utf-8") as f:
                text = f.read()
            lines = text.splitlines(keepends=True)
            n_lines = len(lines)
            for i in range(n_lines):
                if not lines[i].rstrip(" \t\r\n").endswith("active_roku:"):
                    continue
                j = i + 1
                while j < n_lines and lines[j] and lines[j][0] in (" ", "\t"):
                    if lines[j].strip() == "options:":
                        k = j + 1
                        opt_indent = "      "
                        has_basement = False
                        # Walk all indented list items under options: to capture indent and check membership
                        while k < n_lines:
                            ln = lines[k]
                            stripped = ln.lstrip(" \t")
                            if (
                                ln.endswith("\n")
                                and len(stripped) < len(ln)
                                and stripped.startswith("-")
                                and len(stripped) > 1
                                and stripped[1] in (" ", "\t")
                                and stripped[1:].strip()
                            ):
                                if k == j + 1:
                                    opt_indent = ln[: len(ln) - len(stripped)]
                                if stripped[1:].strip() == "basement":
                                    has_basement = True
                                k += 1
                            else:
                                break
                        if k > j + 1:
                            if not has_basement:
                                lines.insert(k, f"{opt_indent}- basement\n")
                                with open(cfg_path, "w", encoding="utf-8") as f:
                                    f.write("".join(lines))
                            return
                    j += 1

        await hass.async_add_executor_job(_patch_cfg_yaml)
    except Exception as err:
        _LOGGER.debug("Ensure active_roku options error: %s", err)


def _ensure_watch_remote_engine(hass: HomeAssistant) -> None:
    """Register Home Hub HA services and event bus listeners for Watch/iOS remotes and wake guards.

    Idempotently guarded by ``hass.data[DOMAIN]["watch_remote_engine_ver"]`` so
    hot-reloads cleanly unsubscribe prior ``ios.action_fired``,
    ``mobile_app_notification_action``, ``call_service``, and ``state_changed``
    listeners before re-registering all domain services and updating
    ``sensor.watch_remote_status``.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    # Bump engine version whenever listener/service wiring changes so ?reload=1 unsubscribes stale handlers cleanly
    if domain_data.get("watch_remote_engine_ver") == 12:
        _update_watch_remote_sensor(hass)
        return

    # Tear down any previous bus subscriptions before registering refreshed closures
    for k in ("watch_ios_unsub", "watch_state_unsub", "watch_scene_unsub", "watch_notif_unsub"):
        old_u = domain_data.pop(k, None)
        if callable(old_u):
            try:
                old_u()
            except Exception:
                pass

    async def _handle_service(call: Any) -> None:
        """Handle ``home_hub.remote_command`` service calls.

        Args:
            call: HA ``ServiceCall`` containing ``command``/``cmd``, optional
                ``room``, and optional ``app_id``.

        Returns:
            None.
        """
        c_cmd = str(call.data.get("command") or call.data.get("cmd") or "ok")
        c_room = str(call.data.get("room") or "")
        c_app = str(call.data.get("app_id") or "")
        await _execute_watch_remote_command(hass, c_cmd, room_override=c_room, app_id=c_app)

    async def _handle_tpms_check(call: Any) -> None:
        """Handle ``home_hub.check_tesla_tire_pressure`` service calls.

        Args:
            call: HA ``ServiceCall`` with optional ``threshold_psi``,
                ``notify_service``, and ``dry_run`` fields.

        Returns:
            None.
        """
        from . import vehicles
        thr = float(call.data.get("threshold_psi", 42.0))
        nsvc = _normalize_notify_services(call.data.get("notify_service"))
        dry = bool(call.data.get("dry_run", False))
        await vehicles._run_tesla_tpms_check(hass, threshold_psi=thr, notify_service=nsvc, dry_run=dry)

    async def _handle_unplugged_check(call: Any) -> None:
        """Handle ``home_hub.check_tesla_unplugged`` service calls.

        Args:
            call: HA ``ServiceCall`` with optional ``threshold_pct``,
                ``notify_service``, and ``dry_run`` fields.

        Returns:
            None.
        """
        from . import vehicles
        thr = float(call.data.get("threshold_pct", 65.0))
        nsvc = _normalize_notify_services(call.data.get("notify_service"))
        dry = bool(call.data.get("dry_run", False))
        await vehicles._run_tesla_unplugged_check(hass, threshold_pct=thr, notify_service=nsvc, dry_run=dry)

    async def _handle_morning_briefing(call: Any) -> None:
        """Handle ``home_hub.morning_family_briefing`` TTS broadcast service calls.

        Args:
            call: HA ``ServiceCall`` with optional ``media_player_entity_id``
                (string, comma-separated list, or list), ``voice``, and ``dry_run``.

        Returns:
            None.
        """
        from . import home_ops
        raw_mp = call.data.get("media_player_entity_id") or ["media_player.downstairs", "media_player.playroom_display"]
        if isinstance(raw_mp, list):
            mp: str | list[str] = [str(x).strip() for x in raw_mp if str(x).strip()]
        else:
            s_mp = str(raw_mp).strip()
            mp = [x.strip() for x in s_mp.split(",") if x.strip()] if "," in s_mp else s_mp
        vc = str(call.data.get("voice") or "sulafat").strip()
        dry = bool(call.data.get("dry_run", False))
        await home_ops._run_morning_family_briefing(hass, media_player_entity_id=mp, voice=vc, dry_run=dry)

    async def _handle_guest_wifi_svc(call: Any) -> None:
        """Handle ``home_hub.guest_wifi`` service calls to toggle or inspect guest Wi-Fi.

        Args:
            call: HA ``ServiceCall`` with ``cmd``/``command`` and optional
                ``duration_min``.

        Returns:
            None.
        """
        from . import network
        g_cmd = str(call.data.get("cmd") or call.data.get("command") or "status").strip().lower()
        g_dur = call.data.get("duration_min", 120)
        await network._handle_guest_wifi_request(hass, g_cmd, {"duration_min": str(g_dur)})

    async def _handle_moen_start_svc(call: Any) -> None:
        """Handle ``home_hub.moen_faucet_start`` service calls.

        Args:
            call: HA ``ServiceCall`` with optional ``temperature`` and
                ``flow_rate`` fields.

        Returns:
            None.
        """
        from . import appliances
        await appliances._handle_moen_hub_request(hass, "start", {
            "temperature": str(call.data.get("temperature", "coldest")),
            "flow_rate": str(call.data.get("flow_rate", 100)),
        })

    async def _handle_moen_stop_svc(call: Any) -> None:
        """Handle ``home_hub.moen_faucet_stop`` service calls.

        Args:
            call: HA ``ServiceCall`` (unused parameters).

        Returns:
            None.
        """
        from . import appliances
        await appliances._handle_moen_hub_request(hass, "stop", {})

    async def _handle_moen_dispense_svc(call: Any) -> None:
        """Handle ``home_hub.moen_faucet_dispense`` measured-volume service calls.

        Converts ``cups`` or ``oz`` to milliliters when ``volume_ml`` is not
        provided directly, defaulting to ``240`` mL.

        Args:
            call: HA ``ServiceCall`` with optional ``temperature``,
                ``flow_rate``, and one of ``volume_ml``, ``cups``, or ``oz``.

        Returns:
            None.
        """
        from . import appliances
        q: dict[str, str] = {
            "temperature": str(call.data.get("temperature", "coldest")),
            "flow_rate": str(call.data.get("flow_rate", 100)),
        }
        # Normalize requested dispense volume into milliliters for the Moen connector
        if call.data.get("volume_ml") is not None:
            q["volume_ml"] = str(call.data["volume_ml"])
        elif call.data.get("cups") is not None:
            q["volume_ml"] = str(int(round(float(call.data["cups"]) * 236.588)))
        elif call.data.get("oz") is not None:
            q["volume_ml"] = str(int(round(float(call.data["oz"]) * 29.5735)))
        else:
            q["volume_ml"] = "240"
        await appliances._handle_moen_hub_request(hass, "dispense", q)

    hass.services.async_register(DOMAIN, "remote_command", _handle_service)
    hass.services.async_register(DOMAIN, "check_tesla_tire_pressure", _handle_tpms_check)
    hass.services.async_register(DOMAIN, "check_tesla_unplugged", _handle_unplugged_check)
    hass.services.async_register(DOMAIN, "morning_family_briefing", _handle_morning_briefing)
    hass.services.async_register(DOMAIN, "guest_wifi", _handle_guest_wifi_svc)
    hass.services.async_register(DOMAIN, "moen_faucet_start", _handle_moen_start_svc)
    hass.services.async_register(DOMAIN, "moen_faucet_stop", _handle_moen_stop_svc)
    hass.services.async_register(DOMAIN, "moen_faucet_dispense", _handle_moen_dispense_svc)

    def _on_ios_action(event: Any) -> None:
        """Dispatch ``ios.action_fired`` events prefixed with ``watch_`` or ``remote_``.

        Args:
            event: HA ``Event`` from the Companion app action bus.

        Returns:
            None.
        """
        act_name = str(event.data.get("actionName") or event.data.get("actionID") or "").strip()
        if act_name.startswith("watch_") or act_name.startswith("remote_"):
            hass.async_create_task(_execute_watch_remote_command(hass, act_name))

    def _on_mobile_notif_action(event: Any) -> None:
        """Handle button taps from the ``tv-wrist-remote`` actionable push notification.

        Args:
            event: HA ``Event`` for ``mobile_app_notification_action``.

        Returns:
            None.
        """
        act_id = str(event.data.get("action") or "").strip().upper()
        notif_map = {
            "WATCH_ACT_PLAY_PAUSE": "play_pause",
            "WATCH_ACT_VOL_UP": "vol_up",
            "WATCH_ACT_VOL_DOWN": "vol_down",
            "WATCH_ACT_MUTE": "mute",
            "WATCH_ACT_OK": "ok",
            "WATCH_ACT_HOME": "home",
            "WATCH_ACT_CYCLE_ROOM": "cycle_room",
            "WATCH_ACT_POWER": "power",
        }
        if act_id in notif_map:
            async def _run_and_repush() -> None:
                """Execute the mapped notification action and refresh the wrist notification on room cycle.

                Returns:
                    None.
                """
                await _execute_watch_remote_command(hass, notif_map[act_id])
                if act_id == "WATCH_ACT_CYCLE_ROOM":
                    await _push_wrist_remote_notification(hass)
            hass.async_create_task(_run_and_repush())

    # Pre-index lowercase entity IDs for rooms configured with an Android TV passthrough soundbar
    soundbar_guard_tv_map: dict[str, str] = {
        r["tv_entity"].lower(): r_id
        for r_id, r in WATCH_REMOTE_ROOMS.items()
        if r.get("tv_entity") and r.get("soundbar_entity") and r.get("soundbar_passthrough_app")
    }
    soundbar_guard_sb_map: dict[str, str] = {
        r["soundbar_entity"].lower(): r_id
        for r_id, r in WATCH_REMOTE_ROOMS.items()
        if r.get("soundbar_entity") and r.get("soundbar_passthrough_app")
    }
    soundbar_guard_roku_remote_map: dict[str, str] = {
        r["roku_remote"].lower(): r_id
        for r_id, r in WATCH_REMOTE_ROOMS.items()
        if r.get("roku_remote") and r.get("soundbar_entity") and r.get("soundbar_passthrough_app")
    }

    def _on_service_call(event: Any) -> None:
        """Intercept remote scenes, TV power calls, and Roku Home keys on the HA service bus.

        Routes ``scene.remote_*`` activations to the remote command engine and
        starts or cancels Android TV soundbar passthrough wake guards when a
        guarded TV turns on/off or receives a Roku ``home`` keypress while stuck
        in the soundbar launcher menu.

        Args:
            event: HA ``call_service`` bus event.

        Returns:
            None.
        """
        svc_domain = str(event.data.get("domain") or "").lower()
        svc_name = str(event.data.get("service") or "").lower()
        s_data = event.data.get("service_data") or {}
        eids = extract_service_entity_ids(s_data)

        # Route Apple Watch / HomeKit remote scenes into _execute_watch_remote_command
        if svc_domain == "scene" and svc_name == "turn_on":
            for eid in eids:
                if eid.startswith("scene.remote_"):
                    hass.async_create_task(_execute_watch_remote_command(hass, eid))
            return

        # Coordinate soundbar passthrough wake guards whenever a guarded TV is powered on or off
        if svc_domain in ("media_player", "homeassistant") and eids:
            if svc_name == "turn_off":
                for eid in eids:
                    rid = soundbar_guard_tv_map.get(eid)
                    if rid:
                        _cancel_soundbar_roku_guard(hass, rid)
            elif svc_name in ("turn_on", "toggle"):
                for eid in eids:
                    rid = soundbar_guard_tv_map.get(eid)
                    if rid:
                        cur_tv = hass.states.get(WATCH_REMOTE_ROOMS[rid]["tv_entity"])
                        cur_on = bool(cur_tv and _is_tv_state_active(cur_tv.state))
                        if svc_name == "turn_on" or not cur_on:
                            _schedule_soundbar_roku_guard(hass, rid, trigger="service_turn_on")
                        else:
                            _cancel_soundbar_roku_guard(hass, rid)
            return

        # Rescue a soundbar stuck in its Android TV launcher whenever Roku Home is pressed via HA remote
        if svc_domain == "remote" and svc_name == "send_command" and eids:
            raw_cmd = s_data.get("command")
            cmds = [str(c).strip().lower() for c in (raw_cmd if isinstance(raw_cmd, list) else [raw_cmd]) if c]
            if "home" in cmds:
                for eid in eids:
                    rid = soundbar_guard_roku_remote_map.get(eid)
                    if rid:
                        sb_mode, _ = _read_soundbar_passthrough_status(hass, WATCH_REMOTE_ROOMS[rid])
                        if sb_mode == "menu":
                            _schedule_soundbar_roku_guard(
                                hass,
                                rid,
                                trigger="roku_home",
                                verify_vizio_power=True,
                                force=True,
                            )

    watched_entities = {
        "input_select.active_roku",
        *(r["tv_entity"] for r in WATCH_REMOTE_ROOMS.values() if r.get("tv_entity")),
        *(r["roku_entity"] for r in WATCH_REMOTE_ROOMS.values() if r.get("roku_entity")),
        *(r["soundbar_entity"] for r in WATCH_REMOTE_ROOMS.values() if r.get("soundbar_entity")),
    }

    def _on_watch_entity_state(event: Any) -> None:
        """Refresh the Watch Remote sensor and trigger/cancel soundbar wake guards on entity transitions.

        Args:
            event: HA ``state_changed`` bus event.

        Returns:
            None.
        """
        eid = str(event.data.get("entity_id") or "")
        if eid not in watched_entities:
            return
        _update_watch_remote_sensor(hass)

        eid_low = eid.lower()
        old_st = event.data.get("old_state")
        new_st = event.data.get("new_state")
        old_active = bool(old_st and _is_tv_state_active(getattr(old_st, "state", None)))
        new_active = bool(new_st and _is_tv_state_active(getattr(new_st, "state", None)))

        tv_rid = soundbar_guard_tv_map.get(eid_low)
        if tv_rid:
            if not old_active and new_active:
                _schedule_soundbar_roku_guard(hass, tv_rid, trigger="tv_state_on")
            elif old_active and not new_active:
                _cancel_soundbar_roku_guard(hass, tv_rid)
            return

        sb_rid = soundbar_guard_sb_map.get(eid_low)
        if sb_rid and not old_active and new_active:
            # Physical remote turn-on wakes the Android TV soundbar over Wi-Fi push ~10-20s
            # faster than Vizio's HA poll; verify Vizio live power/input before intervening.
            _schedule_soundbar_roku_guard(
                hass,
                sb_rid,
                trigger="soundbar_state_on",
                verify_vizio_power=True,
            )

    domain_data["watch_ios_unsub"] = hass.bus.async_listen("ios.action_fired", _on_ios_action)
    domain_data["watch_notif_unsub"] = hass.bus.async_listen("mobile_app_notification_action", _on_mobile_notif_action)
    domain_data["watch_scene_unsub"] = hass.bus.async_listen("call_service", _on_service_call)
    domain_data["watch_state_unsub"] = hass.bus.async_listen("state_changed", _on_watch_entity_state)
    domain_data["watch_remote_engine_ver"] = 12
    _update_watch_remote_sensor(hass)

# --- Roku Private Listening WebSocket View ---


class HomeHubWsView(HomeAssistantView):
    """WebSocket endpoint that streams decoded Roku Private Listening PCM audio to the browser.

    Registered at ``/api/home_hub/ws`` without HA header auth so embedded
    dashboard audio players can connect directly with ``?ip=<roku_ip>``.
    Enforces a single active ``RokuHeadphonesSession`` at a time because Roku
    Private Listening binds fixed local RTP/RTCP UDP ports.
    """

    url = "/api/home_hub/ws"
    name = "api:home_hub:ws"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        """Initialize the WebSocket view with the Home Assistant instance.

        Args:
            hass: Active Home Assistant instance.
        """
        self.hass = hass

    async def get(self, request: web.Request) -> web.StreamResponse:
        """Accept a browser WebSocket and bridge it to a single active Roku Private Listening session.

        Stops any prior active session stored in ``hass.data[DOMAIN]["active_session"]``
        before binding UDP ports, streams audio until the client sends ``"stop"``
        or disconnects, and guarantees session + WebSocket cleanup in ``finally``.

        Args:
            request: Incoming aiohttp WebSocket upgrade request expecting query
                parameter ``ip`` (target Roku device host/IP).

        Returns:
            Prepared ``web.WebSocketResponse`` (or HTTP 400 ``web.Response`` if
            ``ip`` is missing).
        """
        roku_ip = request.query.get("ip", "").strip()
        if not roku_ip:
            return web.Response(status=400, text="Missing ?ip=<roku_ip>")

        ws = web.WebSocketResponse(heartbeat=15.0)
        await ws.prepare(request)

        domain_data = self.hass.data.setdefault(DOMAIN, {})
        # Stop any prior session first because Private Listening binds fixed local RTP/RTCP UDP ports
        prev_session: RokuHeadphonesSession | None = domain_data.get("active_session")
        if prev_session is not None and not prev_session.closed:
            await prev_session.stop()
            await asyncio.sleep(0.15)

        # Allow hot-reloaded session class override via hass.data[DOMAIN]["session_cls"]
        session_cls = domain_data.get("session_cls", RokuHeadphonesSession)
        session = session_cls(self.hass, roku_ip, ws)
        domain_data["active_session"] = session

        try:
            await session.start()
            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    if msg.data == "stop":
                        break
                elif msg.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSED):
                    break
        except Exception as err:
            _LOGGER.error("Roku headphones session error for %s: %s", roku_ip, err)
            if not ws.closed:
                await ws.send_json({"type": "error", "message": str(err)})
        finally:
            await session.stop()
            if domain_data.get("active_session") is session:
                domain_data["active_session"] = None
            if not ws.closed:
                await ws.close()

        return ws

# --- Remote Control HTTP Handlers ---


async def handle_watch_remote(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Handle ``action=watch_remote`` HTTP requests for remote control, volume, and diagnostics.

    Supports ``cmd`` values: ``reload_scripts`` (reloads scripts, scenes, and
    iOS actions), ``cancel_volume``, ``ensure_roku``, ``live_volume``,
    ``set_volume``, ``audio_status``, ``status`` (default, also ensures
    dashboards/options/temp sensors), and any generic remote command delegated
    to ``_execute_watch_remote_command``.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request with query params ``cmd``/``command``,
            optional ``room``, ``app_id``, and ``volume``.

    Returns:
        JSON ``web.Response`` containing command-specific status and results
        (or HTTP 400 on invalid volume input).
    """
    cmd = request.query.get("cmd", "").strip() or request.query.get("command", "").strip()
    room_ov = request.query.get("room", "").strip()
    app_id = request.query.get("app_id", "").strip()
    if cmd == "reload_scripts":
        out_r: dict[str, Any] = {}
        try:
            await hass.services.async_call("script", "reload", {}, blocking=True)
            out_r["scripts_reloaded"] = True
        except Exception as se:
            out_r["script_err"] = str(se)
        try:
            await hass.services.async_call("scene", "reload", {}, blocking=True)
            out_r["scenes_reloaded"] = True
        except Exception as sce:
            out_r["scene_err"] = str(sce)
        try:
            import yaml
            from homeassistant.components.ios.const import IOS_DATA
            from homeassistant.helpers import entity_registry as er
            from homeassistant.setup import async_setup_component

            cfg_path = hass.config.path("configuration.yaml")
            def _read_ios_yaml() -> dict[str, Any]:
                """Read and parse the top-level ``ios`` block from ``configuration.yaml``.

                Replaces custom HA YAML tags (e.g. ``!secret``, ``!include``)
                with empty strings so ``yaml.safe_load`` succeeds outside HA's
                custom loader.

                Returns:
                    Dictionary of the form ``{"ios": <parsed_ios_config_dict>}``.
                """
                with open(cfg_path, "r", encoding="utf-8") as f:
                    raw_text = f.read()
                # Strip custom HA YAML tags (!secret, !include) so safe_load can parse the top-level ios block alone
                cleaned = re.sub(r"![a-zA-Z0-9_]+\s+[^\r\n]+", '""', raw_text)
                parsed = yaml.safe_load(cleaned) or {}
                return {"ios": parsed.get("ios") or {}}

            ios_cfg = await hass.async_add_executor_job(_read_ios_yaml)
            if "ios" not in hass.config.components:
                ok_ios = await async_setup_component(hass, "ios", ios_cfg)
                out_r["ios_setup"] = ok_ios
            else:
                # Hot-swap the in-memory iOS user action table without restarting HA
                u_cfg = ios_cfg.get("ios") or {}
                u_cfg.setdefault("push", {})
                for key_cand in (IOS_DATA, "ios"):
                    if key_cand in hass.data and isinstance(hass.data[key_cand], dict):
                        user_dict = hass.data[key_cand].setdefault("user", {})
                        user_dict.clear()
                        user_dict.update(u_cfg)
                out_r["ios_updated"] = True
            out_r["ios_actions_count"] = len((ios_cfg.get("ios") or {}).get("actions") or [])

            # Ensure all script.remote_* and scene.remote_* entities have clean names in entity_registry
            ent_reg = er.async_get(hass)
            cleaned_entities = []
            for st in list(hass.states.async_all("script")) + list(hass.states.async_all("scene")):
                if ".remote_" in st.entity_id:
                    fname = st.attributes.get("friendly_name")
                    if ent_reg.async_get(st.entity_id) and fname:
                        ent_reg.async_update_entity(st.entity_id, original_name=str(fname), name=None)
                    cleaned_entities.append(f"{st.entity_id}: {fname}")
            out_r["remote_entities_count"] = len(cleaned_entities)

            # Notify connected Companion App clients (iPhone & Apple Watch) that config & actions updated
            hass.bus.async_fire("component_loaded", {"component": "ios"})
            hass.bus.async_fire("core_config_updated")
        except Exception as ie:
            out_r["ios_err"] = str(ie)
        info = _update_watch_remote_sensor(hass)
        out_r["status"] = info
        return web.json_response(out_r)
    if cmd == "cancel_volume":
        r_id = room_ov if room_ov in WATCH_REMOTE_ROOMS else _get_active_watch_room_id(hass)
        _cancel_vizio_volume_task(hass, r_id)
        return web.json_response({"ok": True, "room": r_id, "cancelled": True})
    if cmd == "ensure_roku":
        r_id = room_ov if room_ov in WATCH_REMOTE_ROOMS else _get_active_watch_room_id(hass)
        scheduled = _schedule_soundbar_roku_guard(
            hass,
            r_id,
            trigger="manual",
            verify_vizio_power=False,
            force=True,
        )
        return web.json_response({"ok": True, "room": r_id, "scheduled": scheduled})
    if cmd == "live_volume":
        target_ids = [room_ov] if room_ov in WATCH_REMOTE_ROOMS else list(WATCH_REMOTE_ROOMS.keys())

        async def _poll_room(r_id: str) -> tuple[str, dict[str, Any] | None]:
            """Poll a single room's live volume and mute status from soundbar, webOS, or Vizio.

            Args:
                r_id: Room key in ``WATCH_REMOTE_ROOMS``.

            Returns:
                ``(room_id, {"volume": int | None, "muted": bool | None})`` or
                ``(room_id, None)`` when unreachable.
            """
            r_cfg = WATCH_REMOTE_ROOMS[r_id]
            # 1. Prefer live Wi-Fi soundbar state when online
            sb_pair = _get_online_soundbar_entities(hass, r_cfg)
            if sb_pair is not None:
                st_sb = hass.states.get(sb_pair[0])
                raw_v = st_sb.attributes.get("volume_level") if st_sb else None
                vol_i = max(0, min(100, int(round(float(raw_v) * 100)))) if isinstance(raw_v, (int, float)) else None
                muted_b = st_sb.attributes.get("is_volume_muted") if st_sb else None
                return r_id, {"volume": vol_i, "muted": muted_b if isinstance(muted_b, bool) else None}
            # 2. Read webOS TV volume directly from HA state
            eid = r_cfg["tv_entity"]
            if r_cfg.get("platform") == "webos":
                st = hass.states.get(eid)
                raw_v = st.attributes.get("volume_level") if st else None
                vol_i = max(0, min(100, int(round(float(raw_v) * 100)))) if isinstance(raw_v, (int, float)) else None
                muted_b = st.attributes.get("is_volume_muted") if st else None
                return r_id, {"volume": vol_i, "muted": muted_b if isinstance(muted_b, bool) else None}
            # 3. Query Vizio SmartCast API directly to avoid stale HA polling cache
            v_host, v_tok = vizio_lookup_connection(hass, eid, r_cfg.get("tv_remote", ""))
            if not v_host:
                return r_id, None
            try:
                live = await vizio_get_live_audio_state(hass, v_host, v_tok, timeout=2.5)
                return r_id, {"volume": live.get("volume"), "muted": live.get("muted")}
            except Exception:
                return r_id, None

        results = await asyncio.gather(*(_poll_room(rid) for rid in target_ids))
        rooms_out = {rid: info for rid, info in results if info is not None and info.get("volume") is not None}
        return web.json_response({"ok": True, "rooms": rooms_out})
    if cmd == "set_volume":
        r_id = room_ov if room_ov in WATCH_REMOTE_ROOMS else _get_active_watch_room_id(hass)
        raw_vol = request.query.get("volume", "").strip()
        try:
            vol_int = int(round(float(raw_vol)))
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "Missing or invalid volume"}, status=400)
        res = await _set_room_volume_accurate(hass, r_id, vol_int)
        return web.json_response(res)
    # Diagnostic snapshot covering every configured room's TV, soundbar, Roku, and Vizio audio state
    if cmd == "audio_status":
        from homeassistant.helpers import entity_registry as er

        ent_reg = er.async_get(hass)
        rooms_diag: dict[str, Any] = {}
        for r_id, r_cfg in WATCH_REMOTE_ROOMS.items():
            eid = r_cfg["tv_entity"]
            st = hass.states.get(eid)
            ent_entry = ent_reg.async_get(eid) if ent_reg else None
            cfg_meta: dict[str, Any] = {}
            v_audio: dict[str, Any] | None = None
            if ent_entry and ent_entry.config_entry_id:
                ce = hass.config_entries.async_get_entry(ent_entry.config_entry_id)
                if ce:
                    cfg_meta = {
                        "domain": ce.domain,
                        "device_class": ce.data.get("device_class"),
                        "host": ce.data.get("host"),
                        "options": dict(ce.options or {}),
                    }
            v_vol_info: dict[str, Any] | None = None
            if r_cfg.get("platform") != "webos":
                v_host, v_tok = vizio_lookup_connection(hass, eid, r_cfg.get("tv_remote", ""))
                if v_host:
                    try:
                        v_audio = await vizio_get_audio_settings(hass, v_host, v_tok, timeout=3.0)
                    except Exception as verr:
                        v_audio = {"error": str(verr), "host": v_host}
                    try:
                        v_vol_info = await vizio_get_volume_info(hass, v_host, v_tok, timeout=3.0)
                    except Exception as vierr:
                        v_vol_info = {"error": str(vierr), "host": v_host}
            sb_eid = r_cfg.get("soundbar_entity") or ""
            sb_rem = r_cfg.get("soundbar_remote") or ""
            sb_st = hass.states.get(sb_eid) if sb_eid else None
            sb_rem_st = hass.states.get(sb_rem) if sb_rem else None
            rk_eid = r_cfg.get("roku_entity") or ""
            rk_st = hass.states.get(rk_eid) if rk_eid else None
            rooms_diag[r_id] = {
                "entity_id": eid,
                "state": st.state if st else None,
                "volume_level": st.attributes.get("volume_level") if st else None,
                "is_volume_muted": st.attributes.get("is_volume_muted") if st else None,
                "source": st.attributes.get("source") if st else None,
                "source_list": list(st.attributes.get("source_list") or []) if st else None,
                "supported_features": st.attributes.get("supported_features") if st else None,
                "config": cfg_meta,
                "soundbar": {
                    "entity_id": sb_eid,
                    "state": sb_st.state if sb_st else None,
                    "attributes": dict(sb_st.attributes) if sb_st else None,
                    "remote_entity_id": sb_rem,
                    "remote_state": sb_rem_st.state if sb_rem_st else None,
                    "remote_attributes": dict(sb_rem_st.attributes) if sb_rem_st else None,
                } if sb_eid else None,
                "roku": {
                    "entity_id": rk_eid,
                    "state": rk_st.state if rk_st else None,
                    "app_id": rk_st.attributes.get("app_id") if rk_st else None,
                    "app_name": rk_st.attributes.get("app_name") if rk_st else None,
                    "source": rk_st.attributes.get("source") if rk_st else None,
                } if rk_eid else None,
                "vizio_vol_info": v_vol_info,
                "last_volume_result": hass.data.get(DOMAIN, {}).get("last_volume_results", {}).get(r_id),
                "last_roku_guard": hass.data.get(DOMAIN, {}).get("last_roku_guard_results", {}).get(r_id),
                "vizio_audio": v_audio,
            }
        all_tv_players = [
            {
                "entity_id": s.entity_id,
                "state": s.state,
                "friendly_name": s.attributes.get("friendly_name"),
                "volume_level": s.attributes.get("volume_level"),
                "device_class": s.attributes.get("device_class"),
            }
            for s in hass.states.async_all("media_player")
            if any(k in s.entity_id.lower() for k in ("vizio", "tv", "sound", "bar", "roku", "webos"))
        ]
        return web.json_response({"ok": True, "rooms": rooms_diag, "media_players": all_tv_players})
    # Default status probe: also reconciles dashboards, active_roku options, and router temp sensors
    if not cmd or cmd == "status":
        await _ensure_all_dashboards(hass)
        await _ensure_active_roku_options(hass)
        asus_temps_res = await _ensure_asuswrt_temp_sensors(hass)
        info = _update_watch_remote_sensor(hass)
        ll = hass.data.get("lovelace")
        fp_map = hass.data.get("frontend_panels") or {}
        lg_st = hass.states.get("media_player.lg_webos_tv_43un6955zuf")
        ar_st = hass.states.get("input_select.active_roku")
        res_col = getattr(ll, "resources", None) if ll else None
        ll_debug: dict[str, Any] = {
            "asus_temps": asus_temps_res,
            "active_roku": {"state": ar_st.state, "options": list(ar_st.attributes.get("options") or [])} if ar_st else None,
            "lg_tv": {"state": lg_st.state, "source": lg_st.attributes.get("source")} if lg_st else None,
            "cams_err": hass.data.get(DOMAIN, {}).get("cams_dash_err"),
            "cameras_panel": {"url_path": "dashboard-cameras", "loaded": "dashboard-cameras" in fp_map},
            "camera_states": {st.entity_id: st.state for st in hass.states.async_all("camera")},
            "resources": list(res_col.async_items()) if (res_col and hasattr(res_col, "async_items")) else None,
        }
        return web.json_response({
            "ok": True,
            "status": info,
            "ll_debug": ll_debug,
            "rooms": list(WATCH_REMOTE_ROOMS.values()),
        })
    res = await _execute_watch_remote_command(hass, cmd, room_override=room_ov, app_id=app_id)
    return web.json_response(res)


async def handle_wol(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Send Wake-on-LAN magic packets and optionally schedule a webOS wake-and-launch sync watcher.

    Auto-resolves the target webOS ``tv_entity`` from ``WATCH_REMOTE_ROOMS``
    when only MAC addresses are passed. If the TV is already active and an app
    launch was requested, attempts an immediate launch before falling back to
    the background wake watcher.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request accepting query parameters ``mac``
            (comma-separated), ``entity_id``, ``launch_source``,
            ``launch_app_id``, and ``wake`` (``"0"`` skips WoL packets).

    Returns:
        JSON ``web.Response`` with ``ok``, ``sent``, ``entity_id``,
        ``watcher_started``, ``launch_source``, and ``launch_app_id`` (or HTTP
        400 if both ``mac`` and ``entity_id`` are omitted).
    """
    raw_macs = request.query.get("mac", "").strip()
    mac_list = [m.strip() for m in raw_macs.split(",") if m.strip()]
    entity_id = request.query.get("entity_id", "").strip()
    launch_source = request.query.get("launch_source", "").strip()
    launch_app_id = request.query.get("launch_app_id", "").strip()
    do_wake = request.query.get("wake", "1").strip() != "0"

    if not mac_list and not entity_id:
        return web.json_response({"ok": False, "error": "Missing mac or entity_id"}, status=400)

    sent_macs: list[str] = []
    if do_wake and mac_list:
        sent_macs = await async_send_wol_packets(hass, mac_list, 3)

    # Auto-detect webOS TV entity from configured room WoL MACs if entity_id wasn't explicitly passed
    macs_lower = {m.lower() for m in mac_list}
    if not entity_id and macs_lower:
        for _r_cfg in WATCH_REMOTE_ROOMS.values():
            _r_macs = {m.strip().lower() for m in str(_r_cfg.get("wol_macs") or "").split(",") if m.strip()}
            if _r_macs & macs_lower and _r_cfg.get("tv_entity"):
                entity_id = _r_cfg["tv_entity"]
                break

    watcher_started = False
    if entity_id:
        # If entity is already active and caller requested an app launch with wake=0, try immediate launch first
        st = hass.states.get(entity_id)
        launched_now = False
        if st is not None and _is_tv_state_active(st.state) and (launch_source or launch_app_id):
            launched_now = await _launch_webos_app_on_entity(hass, entity_id, launch_source, launch_app_id)
        if not launched_now:
            _schedule_webos_wake_and_sync(
                hass,
                entity_id,
                mac_list,
                launch_source=launch_source,
                launch_app_id=launch_app_id,
            )
            watcher_started = True

    return web.json_response({
        "ok": bool(sent_macs) or watcher_started or bool(entity_id),
        "sent": sent_macs,
        "entity_id": entity_id,
        "watcher_started": watcher_started,
        "launch_source": launch_source,
        "launch_app_id": launch_app_id,
    })


async def handle_apps(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Return the installed channel/app list queried from a Roku device over ECP.

    Args:
        hass: Active Home Assistant instance (unused; kept for handler signature).
        request: Incoming aiohttp request expecting query parameter ``ip``.

    Returns:
        JSON ``web.Response`` containing ``{"ip": str, "apps": list}`` (or HTTP
        400/500 with ``{"error": str}``).
    """
    roku_ip = request.query.get("ip", "").strip()
    if not roku_ip:
        return web.json_response({"error": "Missing ip"}, status=400)
    try:
        apps = await roku_query_apps(roku_ip, timeout=4.0)
        return web.json_response({"ip": roku_ip, "apps": apps})
    except Exception as err:
        return web.json_response({"error": str(err)}, status=500)


def _read_cached_icon(icon_dir: str, cached_path: str) -> bytes | None:
    """Synchronously read a cached Roku channel icon PNG from disk if present and non-trivial.

    Creates ``icon_dir`` if it does not yet exist.

    Args:
        icon_dir: Local directory path storing cached Roku icons.
        cached_path: Full path to the target ``<app_id>.png`` file.

    Returns:
        Raw image bytes when a valid (>100 bytes) cached file exists, else ``None``.
    """
    os.makedirs(icon_dir, exist_ok=True)
    if os.path.isfile(cached_path) and os.path.getsize(cached_path) > 100:
        with open(cached_path, "rb") as f:
            return f.read()
    return None


def _write_cached_icon(cached_path: str, img_bytes: bytes) -> None:
    """Synchronously write fetched Roku channel icon bytes to the local disk cache.

    Args:
        cached_path: Destination file path under ``www/hub/assets/roku_icons``.
        img_bytes: Raw PNG/image payload returned by the Roku device.

    Returns:
        None.
    """
    with open(cached_path, "wb") as f:
        f.write(img_bytes)


async def handle_icon(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Serve a Roku channel icon, caching fetched images under ``www/hub/assets/roku_icons``.

    Sanitizes ``id`` to alphanumeric/underscore/dash characters to prevent path
    traversal, serves directly from disk when cached, and sets a 24-hour HTTP
    ``Cache-Control`` header.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request expecting query params ``ip`` and ``id``.

    Returns:
        Binary image ``web.Response`` (or HTTP 400/500 text error response).
    """
    roku_ip = request.query.get("ip", "").strip()
    # Restrict app_id to safe filename characters before building the cache path
    app_id = re.sub(r"[^0-9a-zA-Z_-]", "", request.query.get("id", "").strip())
    if not roku_ip or not app_id:
        return web.Response(status=400, text="Missing ip or id")
    icon_dir = hass.config.path("www", "hub", "assets", "roku_icons")
    cached_path = os.path.join(icon_dir, f"{app_id}.png")
    data = await hass.async_add_executor_job(_read_cached_icon, icon_dir, cached_path)
    if data is not None:
        return web.Response(body=data, content_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
    try:
        img_bytes, ctype = await roku_query_icon(roku_ip, app_id, timeout=5.0)
        if len(img_bytes) > 100:
            await hass.async_add_executor_job(_write_cached_icon, cached_path, img_bytes)
        return web.Response(body=img_bytes, content_type=ctype, headers={"Cache-Control": "public, max-age=86400"})
    except Exception as err:
        return web.Response(status=500, text=str(err))


async def handle_launch(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Launch a Roku channel over ECP-2 with optional deep-link parameters.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request expecting query params ``ip`` and
            ``id``, plus optional ``content_id`` and ``media_type``.

    Returns:
        JSON ``web.Response`` containing ``{"ok": bool, "response": dict}`` (or
        HTTP 400/500 with ``{"error": str}``).
    """
    roku_ip = request.query.get("ip", "").strip()
    app_id = request.query.get("id", "").strip()
    content_id = request.query.get("content_id", "").strip()
    media_type = request.query.get("media_type", "").strip()
    if not roku_ip or not app_id:
        return web.json_response({"error": "Missing ip or id"}, status=400)
    try:
        resp = await roku_launch_app(
            hass,
            roku_ip,
            app_id,
            content_id=content_id,
            media_type=media_type,
            allow_http_fallback=False,
            timeout=5.0,
        )
        return web.json_response({"ok": str(resp.get("status")) == "200", "response": resp})
    except Exception as err:
        return web.json_response({"error": str(err)}, status=500)


async def handle_remote_type(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Dispatch virtual keyboard text and special keys to Roku, LG webOS, or Vizio SmartCast.

    Resolves missing device addresses/entities from ``WATCH_REMOTE_ROOMS[room]``
    when ``room`` is provided. For Vizio targets, attempts SmartCast key
    commands first and falls back to HA ``remote.send_command`` for basic
    navigation keys (OK/BACK).

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request with query params ``target``
            (``"roku"``, ``"webos"``, or ``"vizio"``), optional ``room``,
            ``ip``, ``tv_entity``, ``tv_remote``, ``text``, and ``key``.

    Returns:
        JSON ``web.Response`` with ``ok``, ``target``, and transport metadata
        (``sent``, ``method``, ``entity_id``, ``host``, ``fallback``, or ``error``).
    """
    target = request.query.get("target", "roku").strip().lower()
    room_id = request.query.get("room", "").strip()
    roku_ip = request.query.get("ip", "").strip()
    tv_entity = request.query.get("tv_entity", "").strip()
    tv_remote = request.query.get("tv_remote", "").strip()
    text = request.query.get("text", "")
    special_key = request.query.get("key", "").strip()

    # Fill omitted target device addresses from the room registry when a room key is supplied
    room_cfg = WATCH_REMOTE_ROOMS.get(room_id) or {}
    if not roku_ip:
        roku_ip = room_cfg.get("roku_ip", "")
    if not tv_entity:
        tv_entity = room_cfg.get("tv_entity", "")
    if not tv_remote:
        tv_remote = room_cfg.get("tv_remote", "")

    if target == "webos":
        if not tv_entity:
            tv_entity = "media_player.lg_webos_tv_43un6955zuf"
        try:
            await webos_send_type_input(hass, tv_entity, text=text, special_key=special_key)
            return web.json_response({"ok": True, "target": "webos", "entity_id": tv_entity})
        except Exception as lg_err:
            _LOGGER.warning("LG webOS remote_type error (%s): %s", tv_entity, lg_err)
            return web.json_response({"ok": False, "target": "webos", "error": str(lg_err)}, status=500)

    if target == "vizio":
        vizio_host, vizio_token = vizio_lookup_connection(hass, tv_entity, tv_remote)
        if vizio_host:
            try:
                vz_res = await vizio_send_key_command(
                    hass, vizio_host, vizio_token, text=text, special_key=special_key
                )
                if vz_res is not None:
                    host_port, sent_cnt = vz_res
                    return web.json_response({"ok": True, "target": "vizio", "sent": sent_cnt, "host": host_port})
            except Exception as vz_err:
                _LOGGER.warning("Vizio SmartCast key_command error (%s): %s", vizio_host, vz_err)

        # Fallback to HA remote.send_command for nav/select/back if SmartCast key_command unavailable
        if tv_remote and special_key:
            v_map = {"enter": "OK", "select": "OK", "ok": "OK", "back": "BACK", "backspace": "BACK", "search": "OK"}
            mapped = v_map.get(special_key.lower())
            if mapped:
                await hass.services.async_call(
                    "remote",
                    "send_command",
                    {"entity_id": tv_remote, "command": mapped},
                    blocking=False,
                )
                return web.json_response({"ok": True, "target": "vizio", "fallback": mapped})
        return web.json_response({"ok": False, "target": "vizio", "error": "No Vizio SmartCast host/keys"}, status=400)

    # Default target == "roku"
    if not roku_ip:
        return web.json_response({"ok": False, "error": "Missing roku ip"}, status=400)

    roku_keys = build_roku_type_keys(text=text, special_key=special_key)
    if not roku_keys:
        return web.json_response({"ok": True, "target": "roku", "sent": 0})

    try:
        method, sent_cnt = await roku_send_type_keys(hass, roku_ip, roku_keys, timeout=5.0)
        return web.json_response({"ok": True, "target": "roku", "method": method, "sent": sent_cnt})
    except Exception as http_err:
        return web.json_response({"ok": False, "target": "roku", "error": str(http_err)}, status=500)

