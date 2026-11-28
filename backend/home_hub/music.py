"""Music Hub domain orchestrator — 100% native Music Assistant (Spotify & YouTube Music) + live Cast topology.

Handles all 9 ``MUSIC_ACTIONS`` routed from ``/api/home_hub/status``:
- ``music_search``: Native Music Assistant track/playlist search with explicit-content filter
- ``play_cast`` / ``queue_step`` / ``seek_cast`` / ``shuffle_queue`` / ``stop_cast``:
  Single- or multi-speaker playback and transport control with automatic Cast-group snapping
- ``transfer_cast``: Native 1-to-1 MA queue transfer (or multi-speaker stop+play+seek fallback)
- ``now_playing``: Live MA metadata, pychromecast + MA Cast group topology, volumes & states
- ``favorites``: Persistent quick-play favorites in ``.storage/home_hub.music_favorites.json``

In-memory runtime caches (``ma_playlists_cache`` 45s, ``ma_cast_groups_cache`` 20s,
``active_tracks``, ``ma_active_targets``) and a background unicast mDNS Cast-group
watchdog live under ``hass.data[DOMAIN]``.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import os
import re
import secrets
import socket
import time
from typing import Any

from aiohttp import web
from homeassistant.core import HomeAssistant

from . import env_config
from .shared import (
    DOMAIN,
    _LOGGER,
    _get_local_ip,
    hub_storage_path,
    load_storage_json_sync,
    save_storage_json_sync,
)

MUSIC_ACTIONS: frozenset[str] = frozenset({
    "music_search",
    "stop_cast",
    "shuffle_queue",
    "play_cast",
    "transfer_cast",
    "queue_step",
    "now_playing",
    "favorites",
    "seek_cast",
})

_SECURE_RNG = secrets.SystemRandom()

_EXPLICIT_RE = re.compile(
    r"\b(explicit|uncensored|dirty version|nsfw|fuck|f\*ck|shit|sh\*t|bitch|b\*tch|nigga|pussy|dick)\b",
    re.IGNORECASE,
)

DEFAULT_CAST_GROUPS: tuple[str, ...] = (
    "media_player.whole_house",
    "media_player.downstairs",
    "media_player.upstairs",
    "media_player.master_bedroom",
)

DEFAULT_CAST_SPEAKERS: tuple[str, ...] = (
    "media_player.family_room_speaker",
    "media_player.living_room_speaker",
    "media_player.kitchen_display",
    "media_player.office_display",
    "media_player.playroom_display",
    "media_player.master_bedroom_display",
    "media_player.guest_room_speaker",
    "media_player.master_bathroom_speaker",
)


async def handle_music_action(hass: HomeAssistant, request: web.Request, action: str) -> web.Response:
    """Dispatch Music Assistant search, playback, transport, topology, and favorites actions.

    Routes the nine actions in ``MUSIC_ACTIONS`` (``music_search``, ``stop_cast``,
    ``shuffle_queue``, ``transfer_cast``, ``play_cast``, ``queue_step``,
    ``now_playing``, ``favorites``, and ``seek_cast``). Ensures the background
    unicast mDNS Cast-group watchdog is active on every request and shares runtime
    caches/state under ``hass.data[DOMAIN]`` (``ma_playlists_cache``,
    ``ma_cast_groups_cache``, ``active_tracks``, ``ma_active_targets``,
    ``group_members_live``, ``active_selection``, and ``shuffle_enabled``).

    Args:
        hass: Active Home Assistant core instance.
        request: Incoming aiohttp GET request carrying action query parameters.
        action: Normalized action name from ``MUSIC_ACTIONS``.

    Returns:
        An ``aiohttp.web.Response`` containing the JSON payload for the requested
        action, or an error JSON body with an appropriate HTTP status code
        (400, 404, 500, or 503).
    """

    # ------------------------------------------------------------------
    # Music Assistant Client & Metadata Helpers
    # ------------------------------------------------------------------

    def _get_mass_client() -> Any:
        """Return the active Music Assistant client instance from HA config entries.

        Iterates over loaded ``music_assistant`` config entries and returns the first
        non-null ``runtime_data.mass`` client handle.

        Returns:
            The Music Assistant API client object if the integration is loaded and
            connected, otherwise ``None``.
        """
        for e in hass.config_entries.async_entries("music_assistant"):
            rd = getattr(e, "runtime_data", None)
            mass = getattr(rd, "mass", None) if rd else None
            if mass is not None:
                return mass
        return None

    def _extract_ma_thumb(item: dict[str, Any]) -> str:
        """Extract the first HTTP(S) artwork URL from a Music Assistant media item.

        Inspects ``item["metadata"]["images"]`` first, then falls back to the nested
        ``item["album"]["metadata"]["images"]`` list so tracks without track-level
        artwork still inherit their album cover.

        Args:
            item: Raw Music Assistant track, playlist, or queue item dictionary.

        Returns:
            First valid ``http://`` or ``https://`` artwork URL, or ``""`` if none.
        """
        if not isinstance(item, dict):
            return ""
        # Check item-level metadata first, then fall back to nested album artwork
        for obj in (item, item.get("album") if isinstance(item.get("album"), dict) else {}):
            meta = obj.get("metadata") if isinstance(obj, dict) else None
            if isinstance(meta, dict):
                imgs = meta.get("images")
                if isinstance(imgs, list):
                    for img in imgs:
                        if isinstance(img, dict):
                            p = str(img.get("path") or "").strip()
                            if p.startswith(("http://", "https://")):
                                return p
        return ""

    def _extract_ma_artists(item: dict[str, Any]) -> str:
        """Join artist names from a Music Assistant item, falling back to playlist owner.

        Args:
            item: Raw Music Assistant track, playlist, or queue item dictionary.

        Returns:
            Comma-separated artist names (e.g. ``"Artist A, Artist B"``), or the
            trimmed ``owner`` string when no artists list is present, or ``""``.
        """
        if not isinstance(item, dict):
            return ""
        arts = item.get("artists")
        if isinstance(arts, list):
            names = [
                str(a.get("name") or "").strip()
                for a in arts
                if isinstance(a, dict) and str(a.get("name") or "").strip()
            ]
            if names:
                return ", ".join(names)
        # Playlists typically expose an owner instead of an artists array
        return str(item.get("owner") or "").strip()

    def _get_ma_provider_info(item: dict[str, Any]) -> dict[str, str]:
        """Resolve canonical provider domain, instance, and Spotify/YouTube IDs.

        Normalizes raw Music Assistant provider identifiers (e.g. ``spotify--abc`` ->
        ``spotify``, ``ytmusic--xyz`` -> ``ytmusic``) and scans ``provider_mappings``
        to backfill concrete streaming IDs when the item comes from ``library``.

        Args:
            item: Raw Music Assistant track or playlist dictionary.

        Returns:
            Dictionary with keys ``domain``, ``instance``, ``item_id``, ``yt_id``
            (11-char YouTube video ID if present), and ``sp_id`` (Spotify ID if present).
        """
        if not isinstance(item, dict):
            return {"domain": "", "instance": "", "item_id": "", "yt_id": "", "sp_id": ""}
        raw_prov = str(item.get("provider") or "")
        raw_id = str(item.get("item_id") or "")
        # Normalize provider instance prefixes (e.g. spotify--123) to canonical domains
        domain = (
            "spotify"
            if raw_prov.startswith("spotify")
            else ("ytmusic" if raw_prov.startswith("ytmusic") else raw_prov)
        )
        instance = raw_prov
        yt_id = raw_id if (domain == "ytmusic" and re.fullmatch(r"[0-9A-Za-z_-]{11}", raw_id)) else ""
        sp_id = raw_id if domain == "spotify" else ""
        # Inspect provider_mappings to uncover underlying streaming IDs for library items
        mappings = item.get("provider_mappings")
        if isinstance(mappings, list):
            for m in mappings:
                if not isinstance(m, dict):
                    continue
                md = str(m.get("provider_domain") or "")
                mi = str(m.get("provider_instance") or "")
                mid = str(m.get("item_id") or "")
                if md == "ytmusic" and re.fullmatch(r"[0-9A-Za-z_-]{11}", mid):
                    yt_id = mid
                if md == "spotify" and mid:
                    sp_id = mid
                if domain in ("", "library") and md in ("spotify", "ytmusic", "builtin"):
                    domain = md
                    instance = mi or md
        return {
            "domain": domain,
            "instance": instance,
            "item_id": raw_id,
            "yt_id": yt_id,
            "sp_id": sp_id,
        }

    def _parse_duration_sec(d_val: Any) -> float:
        """Parse numeric seconds or ``MM:SS`` / ``HH:MM:SS`` duration strings into seconds.

        Args:
            d_val: Duration as an ``int``, ``float``, numeric string, or colon-separated
                timestamp string.

        Returns:
            Duration in seconds as a ``float``, or ``0.0`` if empty or unparseable.
        """
        if not d_val:
            return 0.0
        if isinstance(d_val, (int, float)):
            return float(d_val)
        s = str(d_val).strip()
        # Handle MM:SS and HH:MM:SS display strings from UI query parameters
        if ":" in s:
            parts = s.split(":")
            try:
                if len(parts) == 2:
                    return float(int(parts[0]) * 60 + int(parts[1]))
                if len(parts) == 3:
                    return float(int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2]))
            except ValueError:
                return 0.0
        try:
            return float(s)
        except ValueError:
            return 0.0

    async def _get_ma_user_playlists(force_refresh: bool = False) -> list[dict[str, Any]]:
        """Fetch and prioritize Music Assistant library playlists with a 45-second cache.

        Filters out synthetic built-in dynamic playlists (infinite/album/artist mixes),
        promotes playlists matching ``favorite_playlist_keywords`` from the household
        profile to the top, and falls back to any stale cached list if Music Assistant
        is temporarily unreachable.

        Args:
            force_refresh: When ``True``, bypasses the 45s ``ma_playlists_cache`` TTL.

        Returns:
            Sorted list of normalized playlist dicts containing ``id``, ``ma_item_id``,
            ``ma_provider``, ``uri``, ``title``, ``artist``, ``query``, ``is_playlist``,
            ``thumb``, ``service``, and ``provider_domain``.
        """
        domain_data = hass.data.setdefault(DOMAIN, {})
        cached_pls = domain_data.get("ma_playlists_cache")
        cached_ts = float(domain_data.get("ma_playlists_ts") or 0.0)
        # Return cached library playlists within the 45-second TTL unless forced
        if not force_refresh and isinstance(cached_pls, list) and cached_pls and (time.time() - cached_ts < 45.0):
            return cached_pls
        mass = _get_mass_client()
        if not mass:
            return cached_pls if isinstance(cached_pls, list) else []
        try:
            raw_pls = await mass.send_command("music/playlists/library_items", limit=50)
            parsed: list[dict[str, Any]] = []
            for pl in (raw_pls or []):
                if not isinstance(pl, dict):
                    continue
                name = str(pl.get("name") or "").strip()
                raw_id = str(pl.get("item_id") or "").strip()
                if not name or not raw_id:
                    continue
                pinfo = _get_ma_provider_info(pl)
                # Exclude MA's auto-generated builtin radio/album/artist playlists
                if pinfo["domain"] == "builtin" and any(w in name.lower() for w in ("infinite", "album", "artist")):
                    continue
                owner = str(pl.get("owner") or "").strip()
                thumb = _extract_ma_thumb(pl)
                svc = "youtube" if pinfo["domain"] == "ytmusic" else "spotify"
                prov_label = (
                    "Spotify"
                    if pinfo["domain"] == "spotify"
                    else ("YouTube Music" if pinfo["domain"] == "ytmusic" else "Music Assistant")
                )
                sub = f"{owner} · {prov_label}" if (owner and owner.lower() != prov_label.lower()) else prov_label
                # Priority tiers: -1 favorite keywords, 0 Spotify/YTMusic, 1 other providers
                prio = 0 if pinfo["domain"] in ("spotify", "ytmusic") else 1
                from . import profile_config

                fav_kws = profile_config.get_household_profile().get("favorite_playlist_keywords") or ["liked"]
                if any(kw in name.lower() for kw in fav_kws):
                    prio = -1
                parsed.append({
                    "id": f"ma_pl_{raw_id}",
                    "ma_item_id": raw_id,
                    "ma_provider": str(pl.get("provider") or "library"),
                    "uri": str(pl.get("uri") or ""),
                    "title": name,
                    "artist": sub,
                    "query": name,
                    "is_playlist": True,
                    "thumb": thumb,
                    "service": svc,
                    "provider_domain": pinfo["domain"],
                    "_prio": prio,
                })
            # Sort by priority tier then case-insensitive title, stripping internal _prio key
            parsed.sort(key=lambda x: (x.get("_prio", 0), x.get("title", "").lower()))
            for x in parsed:
                x.pop("_prio", None)
            domain_data["ma_playlists_cache"] = parsed
            domain_data["ma_playlists_ts"] = time.time()
            return parsed
        except Exception as err:
            # Preserve last known playlist list if MA query fails transiently
            _LOGGER.debug("Music Assistant playlist fetch error: %s", err)
            return cached_pls if isinstance(cached_pls, list) else []

    # ------------------------------------------------------------------
    # Cast Registry, Topology & mDNS Watchdog
    # ------------------------------------------------------------------

    cast_speaker_ips: tuple[str, ...] = tuple(env_config.CAST_SPEAKER_IPS)

    def _get_known_cast_groups() -> tuple[str, ...]:
        """Return default Cast speaker groups merged with dynamically discovered groups.

        Reads ``discovered_cast_groups`` cached in ``hass.data[DOMAIN]`` and appends
        any unseen entity IDs after ``DEFAULT_CAST_GROUPS`` while preserving order.

        Returns:
            Ordered tuple of Cast group ``media_player.*`` entity IDs.
        """
        cached_grps = hass.data.get(DOMAIN, {}).get("discovered_cast_groups")
        if isinstance(cached_grps, (list, tuple)) and cached_grps:
            merged: list[str] = list(DEFAULT_CAST_GROUPS)
            for g in cached_grps:
                if g not in merged:
                    merged.append(g)
            return tuple(merged)
        return DEFAULT_CAST_GROUPS

    def _discover_cast_registry() -> dict[str, Any]:
        """Discover Cast groups, speakers, and their 1-to-1 Music Assistant player mappings.

        Scans Home Assistant's entity and device registries in two passes: first
        indexing enabled ``music_assistant`` players (excluding Dashboard Display
        mirrors), then linking enabled ``cast`` entities to their MA counterparts by
        compact UUID or friendly name. Side effect: refreshes ``discovered_cast_groups``,
        ``cast_to_ma_pid``, and ``cast_to_ma_eid`` caches under ``hass.data[DOMAIN]``.

        Returns:
            Dictionary with keys ``groups`` (list of Cast group descriptors), ``rooms``
            (list of speaker/display descriptors), ``uuid_to_eid``, ``name_to_eid``,
            ``cast_to_ma_pid``, ``cast_to_ma_eid``, and ``all_ids`` (set of Cast entity IDs).
        """
        groups: list[dict[str, Any]] = []
        rooms: list[dict[str, Any]] = []
        uuid_to_eid: dict[str, str] = {}
        name_to_eid: dict[str, str] = {}
        cast_to_ma_pid: dict[str, str] = {}
        cast_to_ma_eid: dict[str, str] = {}
        seen_eids: set[str] = set()
        ma_by_compact_uuid: dict[str, tuple[str, str]] = {}
        ma_by_name: dict[str, tuple[str, str]] = {}
        try:
            from homeassistant.helpers import device_registry as dr_mod, entity_registry as er_mod

            ent_reg = er_mod.async_get(hass)
            dev_reg = dr_mod.async_get(hass)
            # Pass 1: Index Music Assistant media_player entities (skipping "Dashboard display" mirrors)
            for ent in ent_reg.entities.values():
                if ent.disabled_by or ent.platform != "music_assistant" or not ent.entity_id.startswith("media_player."):
                    continue
                dev = dev_reg.async_get(ent.device_id) if ent.device_id else None
                model_low = str(getattr(dev, "model", "") or "").lower()
                if "dashboard display" in model_low:
                    continue
                ma_pid = ""
                for ident_dom, ident_val in (getattr(dev, "identifiers", None) or ()):
                    if ident_dom == "music_assistant" and ident_val:
                        ma_pid = str(ident_val).strip()
                        break
                if not ma_pid and ent.unique_id:
                    ma_pid = str(ent.unique_id).strip()
                ma_name = str(
                    ent.name
                    or getattr(dev, "name_by_user", None)
                    or getattr(dev, "name", None)
                    or ent.original_name
                    or ""
                ).strip()
                if ma_pid:
                    ma_by_compact_uuid[ma_pid.lower().replace("-", "")] = (ma_pid, ent.entity_id)
                if ma_name and ma_name.lower() not in ma_by_name:
                    ma_by_name[ma_name.lower()] = (ma_pid, ent.entity_id)

            # Pass 2: Discover Cast groups & speakers and link each to its Music Assistant player
            for ent in ent_reg.entities.values():
                if ent.disabled_by or ent.platform != "cast" or not ent.entity_id.startswith("media_player."):
                    continue
                dev = dev_reg.async_get(ent.device_id) if ent.device_id else None
                model = str(getattr(dev, "model", "") or "").strip()
                model_low = model.lower()
                raw_name = str(
                    ent.name
                    or getattr(dev, "name_by_user", None)
                    or getattr(dev, "name", None)
                    or ent.original_name
                    or ent.entity_id.split(".", 1)[-1].replace("_", " ").title()
                ).strip()
                eid = ent.entity_id
                seen_eids.add(eid)
                name_to_eid[raw_name.lower()] = eid
                cast_uuids: list[str] = []
                # Index both hyphenated and compact UUID forms so MA player_ids and pychromecast UUIDs always match
                for ident_dom, ident_val in (getattr(dev, "identifiers", None) or ()):
                    if ident_dom == "cast" and ident_val:
                        u = str(ident_val).lower()
                        uuid_to_eid[u] = eid
                        uuid_to_eid[u.replace("-", "")] = eid
                        cast_uuids.append(u.replace("-", ""))
                if ent.unique_id:
                    u = str(ent.unique_id).lower()
                    uuid_to_eid[u] = eid
                    uuid_to_eid[u.replace("-", "")] = eid
                    cast_uuids.append(u.replace("-", ""))
                # Prefer exact UUID correlation; fall back to lowercased display name
                matched_ma: tuple[str, str] | None = None
                for cu in cast_uuids:
                    if cu in ma_by_compact_uuid:
                        matched_ma = ma_by_compact_uuid[cu]
                        break
                if matched_ma is None and raw_name.lower() in ma_by_name:
                    matched_ma = ma_by_name[raw_name.lower()]
                if matched_ma is not None:
                    if matched_ma[0]:
                        cast_to_ma_pid[eid] = matched_ma[0]
                    if matched_ma[1]:
                        cast_to_ma_eid[eid] = matched_ma[1]

                # Classify Cast entity as speaker group vs individual Nest/Google speaker or display
                if "cast group" in model_low or "speaker group" in model_low:
                    groups.append({
                        "entity_id": eid,
                        "name": raw_name,
                        "model": model or "Google Cast Group",
                        "type": "cast_group",
                    })
                elif any(
                    kw in model_low
                    for kw in ("nest", "google home", "chromecast audio", "home mini", "home max", "home speaker")
                ):
                    is_disp = ("hub" in model_low) or ("display" in model_low) or ("display" in raw_name.lower())
                    rooms.append({
                        "entity_id": eid,
                        "name": raw_name,
                        "model": model or ("Google Nest Hub" if is_disp else "Google Home Speaker"),
                        "type": "cast_display" if is_disp else "cast_speaker",
                    })
        except Exception:
            pass
        # Persist discovered lookups in hass.data[DOMAIN] for subsequent actions and watchdog checks
        if groups:
            hass.data.setdefault(DOMAIN, {})["discovered_cast_groups"] = [g["entity_id"] for g in groups]
        if cast_to_ma_pid:
            hass.data.setdefault(DOMAIN, {})["cast_to_ma_pid"] = dict(cast_to_ma_pid)
        if cast_to_ma_eid:
            hass.data.setdefault(DOMAIN, {})["cast_to_ma_eid"] = dict(cast_to_ma_eid)
        return {
            "groups": groups,
            "rooms": rooms,
            "uuid_to_eid": uuid_to_eid,
            "name_to_eid": name_to_eid,
            "cast_to_ma_pid": cast_to_ma_pid,
            "cast_to_ma_eid": cast_to_ma_eid,
            "all_ids": seen_eids,
        }

    async def _resolve_ma_player(cast_eid: str) -> tuple[str, str]:
        """Resolve a Cast ``media_player`` entity ID to ``(ma_player_id, ma_entity_id)``.

        Checks the in-memory ``cast_to_ma_pid`` cache first, then refreshes via
        ``_discover_cast_registry()``, and finally probes Music Assistant's live
        ``players/all`` API against pychromecast UUIDs and friendly names. Newly
        discovered ``ma_player_id`` entries are cached in ``hass.data[DOMAIN]``.

        Args:
            cast_eid: Home Assistant Cast ``media_player`` entity ID.

        Returns:
            Tuple of ``(ma_player_id, ma_entity_id)``; either or both may be ``""``
            if the speaker is unknown to Music Assistant.
        """
        domain_data = hass.data.setdefault(DOMAIN, {})
        pid_map = domain_data.get("cast_to_ma_pid") or {}
        eid_map = domain_data.get("cast_to_ma_eid") or {}
        # Fast path: reuse cached Cast -> MA mapping
        if cast_eid in pid_map:
            return (pid_map[cast_eid], eid_map.get(cast_eid, ""))
        # Second tier: refresh from HA device/entity registries
        reg = _discover_cast_registry()
        if cast_eid in reg["cast_to_ma_pid"]:
            return (reg["cast_to_ma_pid"][cast_eid], reg["cast_to_ma_eid"].get(cast_eid, ""))
        # Third tier: live query against MA players/all using pychromecast UUIDs and display names
        mass = _get_mass_client()
        if mass is not None:
            try:
                mp_comp = hass.data.get("entity_components", {}).get("media_player") or hass.data.get("media_player")
                ent_obj = mp_comp.get_entity(cast_eid) if (mp_comp and hasattr(mp_comp, "get_entity")) else None
                cc = getattr(ent_obj, "_chromecast", None) if ent_obj else None
                cand_uuids = {
                    str(u).lower().replace("-", "")
                    for u in (
                        getattr(cc, "uuid", None) if cc else None,
                        getattr(getattr(ent_obj, "_cast_info", None), "uuid", None) if ent_obj else None,
                        getattr(ent_obj, "unique_id", None) if ent_obj else None,
                    )
                    if u
                }
                st_c = hass.states.get(cast_eid)
                friendly = str(st_c.attributes.get("friendly_name") or "").lower().strip() if st_c else ""
                short_name = cast_eid.split(".", 1)[-1].replace("_", " ").lower().strip()
                players = await mass.send_command("players/all")
                for pl in (players or []):
                    if not isinstance(pl, dict):
                        continue
                    pid = str(pl.get("player_id") or "").strip()
                    p_compact = pid.lower().replace("-", "")
                    pname = str(pl.get("display_name") or pl.get("name") or "").lower().strip()
                    if (p_compact and p_compact in cand_uuids) or (pname and pname in (friendly, short_name)):
                        domain_data.setdefault("cast_to_ma_pid", {})[cast_eid] = pid
                        return (pid, reg["cast_to_ma_eid"].get(cast_eid, ""))
            except Exception:
                pass
        return ("", "")

    def _extract_ma_queue_track(q_data: dict[str, Any] | None, ma_eid: str = "") -> dict[str, Any] | None:
        """Extract normalized track metadata from a Music Assistant queue or HA player state.

        Prefers the live ``current_item`` inside ``q_data`` from
        ``player_queues/get_active_queue``; falls back to the Home Assistant
        ``media_player`` state attributes for ``ma_eid`` when queue data is absent
        or lacks a title.

        Args:
            q_data: Active queue payload returned by Music Assistant, or ``None``.
            ma_eid: Optional Music Assistant ``media_player`` entity ID for fallback lookup.

        Returns:
            Normalized dict with keys ``title``, ``artist``, ``thumb``, ``duration``
            (defaulting to 210s), ``elapsed``, and ``state``, or ``None`` if idle/empty.
        """
        # Primary source: active queue payload directly from Music Assistant
        if isinstance(q_data, dict):
            cur = q_data.get("current_item")
            if isinstance(cur, dict):
                mi = cur.get("media_item") if isinstance(cur.get("media_item"), dict) else cur
                title = str(mi.get("name") or cur.get("name") or "").strip()
                artist = _extract_ma_artists(mi) or _extract_ma_artists(cur)
                thumb = _extract_ma_thumb(mi) or _extract_ma_thumb(cur)
                if not thumb and isinstance(cur.get("image"), dict):
                    p = str(cur["image"].get("path") or "").strip()
                    if p.startswith(("http://", "https://")):
                        thumb = p
                dur = float(cur.get("duration") or mi.get("duration") or 0.0)
                elapsed = float(q_data.get("elapsed_time") or 0.0)
                if title:
                    return {
                        "title": title,
                        "artist": artist,
                        "thumb": thumb,
                        "duration": int(dur) if dur > 0 else 210,
                        "elapsed": elapsed,
                        "state": str(q_data.get("state") or ""),
                    }
        # Fallback source: Home Assistant state attributes on the linked MA media_player
        if ma_eid:
            st = hass.states.get(ma_eid)
            if st and st.state in ("playing", "paused", "buffering"):
                a = st.attributes
                title = str(a.get("media_title") or "").strip()
                if title:
                    return {
                        "title": title,
                        "artist": str(a.get("media_artist") or "").strip(),
                        "thumb": str(a.get("entity_picture") or "").strip(),
                        "duration": int(float(a.get("media_duration") or 210)),
                        "elapsed": float(a.get("media_position") or 0.0),
                        "state": st.state,
                    }
        return None

    async def _fetch_ma_cast_group_members(
        uuid_to_eid: dict[str, str],
        name_to_eid: dict[str, str],
        force_refresh: bool = False,
    ) -> dict[str, list[str]]:
        """Read live Google Home Cast group memberships from Music Assistant ``players/all``.

        Results are cached for 20 seconds under ``ma_cast_groups_cache`` in
        ``hass.data[DOMAIN]`` and return defensive shallow copies. On transient errors,
        falls back to the last cached mapping if present.

        Args:
            uuid_to_eid: Mapping of hyphenated/compact Cast UUIDs to Cast entity IDs.
            name_to_eid: Mapping of lowercased speaker/group names to Cast entity IDs.
            force_refresh: When ``True``, bypasses the 20-second cache TTL.

        Returns:
            Dictionary mapping each Cast group entity ID to its ordered list of
            member speaker Cast entity IDs.
        """
        domain_data = hass.data.setdefault(DOMAIN, {})
        cached_gm = domain_data.get("ma_cast_groups_cache")
        cached_ts = float(domain_data.get("ma_cast_groups_ts") or 0.0)
        # Return shallow copy of cached group topology within the 20-second TTL
        if not force_refresh and isinstance(cached_gm, dict) and (time.time() - cached_ts < 20.0):
            return {k: list(v) for k, v in cached_gm.items()}
        mass = _get_mass_client()
        if mass is None:
            return {}
        try:
            players = await mass.send_command("players/all")
            if not isinstance(players, list):
                return {}
            # First index every MA player_id to its corresponding HA Cast entity_id
            pid_to_eid: dict[str, str] = {}
            for pl in players:
                if not isinstance(pl, dict):
                    continue
                pid = str(pl.get("player_id") or "").lower().strip()
                pname = str(pl.get("display_name") or pl.get("name") or "").lower().strip()
                eid = uuid_to_eid.get(pid) or uuid_to_eid.get(pid.replace("-", "")) or name_to_eid.get(pname)
                if pid and eid:
                    pid_to_eid[pid] = eid
                    pid_to_eid[pid.replace("-", "")] = eid
            # Resolve group_childs / group_members lists into deduplicated Cast member entity IDs
            result: dict[str, list[str]] = {}
            for pl in players:
                if not isinstance(pl, dict):
                    continue
                raw_children = pl.get("group_childs") or pl.get("group_members") or []
                if not isinstance(raw_children, list) or not raw_children:
                    continue
                pid = str(pl.get("player_id") or "").lower().strip()
                pname = str(pl.get("display_name") or pl.get("name") or "").lower().strip()
                g_eid = pid_to_eid.get(pid) or name_to_eid.get(pname)
                if not g_eid:
                    continue
                mem_eids: list[str] = []
                for child_id in raw_children:
                    ck = str(child_id or "").lower().strip()
                    m_eid = pid_to_eid.get(ck) or uuid_to_eid.get(ck) or uuid_to_eid.get(ck.replace("-", ""))
                    if m_eid and m_eid != g_eid and m_eid not in mem_eids:
                        mem_eids.append(m_eid)
                if mem_eids:
                    result[g_eid] = mem_eids
            domain_data["ma_cast_groups_cache"] = {k: list(v) for k, v in result.items()}
            domain_data["ma_cast_groups_ts"] = time.time()
            return result
        except Exception as ma_grp_err:
            # Fall back to cached topology on transient MA transport failures
            _LOGGER.debug("Music Assistant cast group lookup error: %s", ma_grp_err)
            return {k: list(v) for k, v in cached_gm.items()} if isinstance(cached_gm, dict) else {}

    def _ping_cast_mdns_sync() -> int:
        """Send mDNS PTR queries for ``_googlecast._tcp.local`` to keep Cast groups online.

        Blocking UDP helper intended to run in HA's executor pool. Dispatches both
        multicast-response (QM) and unicast-response (QU) mDNS PTR queries to
        ``224.0.0.251:5353`` and every configured IP in ``CAST_SPEAKER_IPS``, then
        forwards incoming responses to local port 5353 so Home Assistant's zeroconf
        stack refreshes Cast group advertisements dropped over Wi-Fi.

        Returns:
            Number of non-local mDNS response packets forwarded to local port 5353.
        """
        # Send both QM (0x0001) and QU (0x8001) PTR queries unicast to speakers and forward replies to local port 5353
        # so HA/pychromecast re-discovers Cast groups if multicast packets were dropped over Wi-Fi.
        qm_query = bytes([
            0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x0B, 0x5F, 0x67, 0x6F, 0x6F, 0x67, 0x6C, 0x65, 0x63, 0x61, 0x73, 0x74,
            0x04, 0x5F, 0x74, 0x63, 0x70,
            0x05, 0x6C, 0x6F, 0x63, 0x61, 0x6C, 0x00,
            0x00, 0x0C, 0x00, 0x01,
        ])
        qu_query = bytes([
            0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x0B, 0x5F, 0x67, 0x6F, 0x6F, 0x67, 0x6C, 0x65, 0x63, 0x61, 0x73, 0x74,
            0x04, 0x5F, 0x74, 0x63, 0x70,
            0x05, 0x6C, 0x6F, 0x63, 0x61, 0x6C, 0x00,
            0x00, 0x0C, 0x80, 0x01,
        ])
        forwarded = 0
        local_ha_ip = _get_local_ip(env_config.MAIN_ROUTER_HOST)
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        try:
            sock.settimeout(0.25)
            sock.bind((local_ha_ip, 0))
            # Trigger standard multicast mDNS discovery first
            try:
                sock.sendto(qm_query, ("224.0.0.251", 5353))
            except Exception:
                pass
            # Follow up with direct unicast queries to each known Cast speaker IP
            for cip in cast_speaker_ips:
                try:
                    sock.sendto(qm_query, (cip, 5353))
                    sock.sendto(qu_query, (cip, 5353))
                except Exception:
                    pass
            # Collect speaker replies for up to 1 second and relay them to HA's local mDNS listener
            deadline = time.time() + 1.0
            while time.time() < deadline:
                try:
                    data, addr = sock.recvfrom(9000)
                    if len(data) > 12 and addr[0] not in ("127.0.0.1", local_ha_ip):
                        try:
                            sock.sendto(data, (local_ha_ip, 5353))
                        except Exception:
                            pass
                        forwarded += 1
                except socket.timeout:
                    break
                except Exception:
                    break
        finally:
            try:
                sock.close()
            except Exception:
                pass
        return forwarded

    async def _ensure_cast_group_online(ent_id: str) -> None:
        """Wake a Google Cast speaker group via mDNS if it is currently unavailable.

        Skips non-group entities and already-available groups. When an unavailable
        group is targeted, runs ``_ping_cast_mdns_sync`` in the executor and polls
        Home Assistant state up to 10 times (2 seconds total) until it comes online.

        Args:
            ent_id: Target ``media_player`` entity ID about to receive playback.

        Returns:
            ``None``.
        """
        if ent_id not in _get_known_cast_groups():
            return
        st = hass.states.get(ent_id)
        if st and st.state != "unavailable":
            return
        try:
            await hass.async_add_executor_job(_ping_cast_mdns_sync)
            # Wait up to 2s for zeroconf/pychromecast to transition the group back online
            for _ in range(10):
                await asyncio.sleep(0.2)
                st2 = hass.states.get(ent_id)
                if st2 and st2.state != "unavailable":
                    return
        except Exception as mdns_err:
            _LOGGER.debug("Cast mDNS refresh error for %s: %s", ent_id, mdns_err)

    def _ensure_cast_mdns_watchdog() -> None:
        """Ensure the singleton background Cast mDNS watchdog task is running.

        Cleans up any legacy ``auto_advance_unsub`` listener or superseded task on
        hot-reload (guarded by ``cast_mdns_watchdog_ver`` in ``hass.data[DOMAIN]``),
        then spawns ``_watchdog_loop`` as a managed Home Assistant task.

        Returns:
            ``None``.
        """
        domain_data = hass.data.setdefault(DOMAIN, {})
        # Tear down any legacy local MP3 auto-advance listener/task on hot-reload
        old_unsub = domain_data.pop("auto_advance_unsub", None)
        if callable(old_unsub):
            try:
                old_unsub()
            except Exception:
                pass
        if domain_data.get("cast_mdns_watchdog_ver") == 1:
            old_task = domain_data.get("auto_advance_task")
            if old_task and not old_task.done():
                return
        old_task = domain_data.get("auto_advance_task")
        if old_task and not old_task.done():
            old_task.cancel()

        async def _watchdog_loop() -> None:
            """Periodically wake unavailable Cast groups via unicast mDNS queries.

            Checks every 30 seconds whether any known Cast speaker group is missing or
            ``unavailable``, enforcing a 60-second cooldown between executor mDNS pings
            to avoid flooding the LAN.

            Returns:
                ``None`` (runs indefinitely until cancelled).
            """
            last_mdns_ping = 0.0
            while True:
                await asyncio.sleep(30.0)
                now_ts = time.time()
                any_group_unavail = any(
                    hass.states.get(ge) is None or hass.states.get(ge).state == "unavailable"
                    for ge in _get_known_cast_groups()
                )
                # Rate-limit unicast mDNS bursts to at most once every 60 seconds
                if any_group_unavail and (now_ts - last_mdns_ping >= 60.0):
                    last_mdns_ping = now_ts
                    try:
                        await hass.async_add_executor_job(_ping_cast_mdns_sync)
                    except Exception:
                        pass

        domain_data["auto_advance_task"] = hass.async_create_task(_watchdog_loop())
        domain_data["cast_mdns_watchdog_ver"] = 1

    _ensure_cast_mdns_watchdog()

    # ------------------------------------------------------------------
    # Multi-Target Playback & Queue Helpers
    # ------------------------------------------------------------------

    def _parse_entity_ids(single_val: str = "", multi_val: str = "") -> list[str]:
        """Parse single and/or comma-separated entity IDs into a deduplicated ordered list.

        Processes ``multi_val`` before ``single_val`` so explicit multi-speaker
        selections retain primary ordering without duplicates.

        Args:
            single_val: Single ``media_player`` entity ID query parameter.
            multi_val: Comma-separated ``media_player`` entity IDs query parameter.

        Returns:
            Deduplicated list of non-empty trimmed entity IDs.
        """
        raw_parts: list[str] = []
        for src in (multi_val, single_val):
            for part in str(src or "").split(","):
                cleaned = part.strip()
                if cleaned and cleaned not in raw_parts:
                    raw_parts.append(cleaned)
        return raw_parts

    async def _resolve_target_selection(raw_eids: list[str]) -> tuple[list[str], str]:
        """Resolve target entity IDs, snapping exact multi-speaker sets to a native Cast group.

        When multiple speakers are selected, checks ``group_members_live`` (lazily
        populated from Music Assistant if empty) and replaces the set with a matching
        Google Cast group entity ID so audio stays hardware-synced.

        Args:
            raw_eids: Ordered list of requested Cast ``media_player`` entity IDs.

        Returns:
            Tuple of ``(resolved_entity_ids, primary_entity_id)``.
        """
        if not raw_eids:
            return ([], "")
        if len(raw_eids) == 1:
            return ([raw_eids[0]], raw_eids[0])
        domain_data = hass.data.setdefault(DOMAIN, {})
        group_map = domain_data.get("group_members_live") or {}
        # Lazy-load live Cast group memberships if now_playing hasn't populated them yet
        if not group_map:
            reg = _discover_cast_registry()
            group_map = await _fetch_ma_cast_group_members(reg["uuid_to_eid"], reg["name_to_eid"])
            if group_map:
                domain_data["group_members_live"] = {k: list(v) for k, v in group_map.items()}
        # Snap exact multi-speaker sets to a native Cast Group for hardware-synced multi-room audio
        req_set = set(raw_eids)
        for g_eid, members in group_map.items():
            if isinstance(members, (list, tuple)) and members and set(members) == req_set:
                return ([g_eid], g_eid)
        return (list(raw_eids), raw_eids[0])

    async def _stop_cast_targets(eids: list[str], exclude_eids: set[str] | None = None) -> list[str]:
        """Stop Music Assistant queues and HA ``media_player`` sessions for Cast targets.

        Clears ``ma_active_targets`` and ``active_tracks`` entries for each stopped
        entity, stops the underlying MA queue if resolvable, and issues
        ``media_player.media_stop`` against both the MA and Cast entities.

        Args:
            eids: List of Cast ``media_player`` entity IDs to stop.
            exclude_eids: Optional set of entity IDs that must not be stopped (e.g.
                destination speakers during a transfer).

        Returns:
            Ordered list of all ``media_player`` entity IDs that received ``media_stop``.
        """
        domain_data = hass.data.setdefault(DOMAIN, {})
        active_targets_map = domain_data.setdefault("ma_active_targets", {})
        active_tracks_map = domain_data.setdefault("active_tracks", {})
        mass_c = _get_mass_client()
        excl = exclude_eids or set()
        stopped_all: list[str] = []
        for eid in eids:
            if not eid or eid in excl:
                continue
            # Evict cached playback state before sending stop commands
            ma_info = active_targets_map.pop(eid, None)
            active_tracks_map.pop(eid, None)
            ma_pid = str(ma_info.get("player_id") or "") if isinstance(ma_info, dict) else ""
            ma_eid = str(ma_info.get("ma_entity_id") or "") if isinstance(ma_info, dict) else ""
            if not ma_pid and mass_c is not None:
                ma_pid, ma_eid = await _resolve_ma_player(eid)
            # Stop the Music Assistant queue first so it won't re-buffer onto Cast
            if mass_c is not None and ma_pid:
                try:
                    await mass_c.send_command("player_queues/stop", queue_id=ma_pid)
                except Exception:
                    pass
            stop_list: list[str] = []
            if ma_eid and ma_eid not in excl:
                stop_list.append(ma_eid)
            if eid not in stop_list:
                stop_list.append(eid)
            # Follow up with HA media_stop on both MA and native Cast entities
            for st_ent in stop_list:
                try:
                    await hass.services.async_call("media_player", "media_stop", {"entity_id": st_ent}, blocking=True)
                except Exception:
                    pass
                if st_ent not in stopped_all:
                    stopped_all.append(st_ent)
        return stopped_all

    async def _play_on_resolved_targets(
        mass_c: Any,
        resolved_targets: list[tuple[str, str, str]],
        ma_media: str | list[str],
        use_radio: bool,
        is_playlist: bool,
        shuffle_on: bool,
    ) -> None:
        """Start Music Assistant playback across one or more resolved Cast targets.

        When playing a playlist across multiple independent speakers, expands and
        optionally shuffles the playlist's track URIs once (capped at 25 tracks) so
        every speaker plays the identical track order. Dispatches concurrently via
        ``asyncio.gather`` and raises only if every target fails.

        Args:
            mass_c: Active Music Assistant API client instance.
            resolved_targets: List of ``(cast_eid, ma_player_id, ma_entity_id)`` tuples.
            ma_media: Single MA URI string or ordered list of track URI strings.
            use_radio: Enable Music Assistant radio auto-continue mode after track end.
            is_playlist: Whether the media payload represents a playlist/track queue.
            shuffle_on: Whether to shuffle playlist playback.

        Returns:
            ``None``.
        """
        # For custom multi-speaker playlists with shuffle, expand & shuffle track URIs once so all speakers play the same song!
        media_payload: str | list[str] = ma_media
        per_player_shuffle = shuffle_on
        if len(resolved_targets) > 1 and is_playlist and isinstance(ma_media, str) and "://playlist/" in ma_media:
            try:
                prov_part, item_part = ma_media.split("://playlist/", 1)
                pl_tracks = await mass_c.send_command(
                    "music/playlists/playlist_tracks",
                    item_id=item_part,
                    provider_instance_id_or_domain=prov_part,
                )
                track_uris = [
                    str(t.get("uri") or "").strip()
                    for t in (pl_tracks or [])
                    if isinstance(t, dict) and str(t.get("uri") or "").strip()
                ]
                if track_uris:
                    if shuffle_on:
                        _SECURE_RNG.shuffle(track_uris)
                    media_payload = track_uris[:25]
                    per_player_shuffle = False
            except Exception:
                pass

        async def _start_one(cast_eid: str, m_pid: str, m_eid: str) -> None:
            """Wake a single Cast target and start playback via MA API or HA service fallback.

            Args:
                cast_eid: Cast ``media_player`` entity ID (used to wake Cast groups).
                m_pid: Music Assistant player/queue ID.
                m_eid: Linked Music Assistant ``media_player`` entity ID for fallback.

            Returns:
                ``None``.
            """
            # Wake unavailable Cast speaker groups before sending queue playback commands
            await _ensure_cast_group_online(cast_eid)
            if is_playlist:
                try:
                    await mass_c.send_command("player_queues/shuffle", queue_id=m_pid, shuffle_enabled=per_player_shuffle)
                except Exception:
                    pass
            try:
                await mass_c.send_command(
                    "player_queues/play_media",
                    queue_id=m_pid,
                    media=media_payload,
                    option="replace",
                    radio_mode=use_radio,
                )
            except Exception as ma_cmd_err:
                # Fall back to the HA music_assistant.play_media service if direct WS fails
                if m_eid:
                    await hass.services.async_call(
                        "music_assistant",
                        "play_media",
                        {
                            "entity_id": m_eid,
                            "media_id": media_payload,
                            "enqueue": "replace",
                            "radio_mode": use_radio,
                        },
                        blocking=True,
                    )
                else:
                    raise ma_cmd_err

        if len(resolved_targets) == 1:
            await _start_one(*resolved_targets[0])
        else:
            results = await asyncio.gather(
                *(_start_one(c_e, m_p, m_e) for c_e, m_p, m_e in resolved_targets),
                return_exceptions=True,
            )
            # Only fail the overall request if every speaker failed to start playback
            if all(isinstance(r, Exception) for r in results):
                raise results[0]  # type: ignore[misc]

    # ------------------------------------------------------------------
    # 1. music_search — Native Music Assistant search (Spotify & YTMusic)
    # ------------------------------------------------------------------
    if action == "music_search":
        service = request.query.get("service", "spotify").strip().lower()
        query = request.query.get("q", "").strip()
        hide_explicit = request.query.get("hide_explicit", "1").strip() != "0"
        if not query:
            return web.json_response({"results": []})
        mass = _get_mass_client()
        if mass is None:
            return web.json_response(
                {"error": "Music Assistant is unavailable", "service": service, "results": []},
                status=503,
            )
        try:
            target_domain = "ytmusic" if service == "youtube" else "spotify"
            srch = await mass.send_command(
                "music/search",
                search_query=query,
                media_types=["track", "playlist"],
                limit=25,
            )
            ma_tracks: list[dict[str, Any]] = []
            ma_other_tracks: list[dict[str, Any]] = []
            ma_playlists: list[dict[str, Any]] = []
            seen_keys: set[str] = set()

            # Collect up to 3 playlists matching the active service (or library) and explicit filter
            for pl in (srch.get("playlists") or []):
                if not isinstance(pl, dict):
                    continue
                pinfo = _get_ma_provider_info(pl)
                if pinfo["domain"] not in (target_domain, "library"):
                    continue
                pl_title = str(pl.get("name") or "").strip()
                pl_id = str(pl.get("item_id") or "").strip()
                if not pl_title or not pl_id:
                    continue
                is_exp = bool((pl.get("metadata") or {}).get("explicit")) or bool(_EXPLICIT_RE.search(pl_title))
                if hide_explicit and is_exp:
                    continue
                owner = str(pl.get("owner") or "").strip()
                ma_playlists.append({
                    "id": pl_id,
                    "ma_item_id": pl_id,
                    "ma_provider": str(pl.get("provider") or target_domain),
                    "uri": str(pl.get("uri") or ""),
                    "title": pl_title,
                    "artist": f"Playlist · {owner}" if owner else "Playlist",
                    "duration": "Playlist",
                    "thumbnail": _extract_ma_thumb(pl),
                    "explicit": is_exp,
                    "is_playlist": True,
                    "service": service,
                })
                if len(ma_playlists) >= 3:
                    break

            # Partition tracks into primary-service hits vs secondary-provider hits for backfill/fallback
            for tr in (srch.get("tracks") or []):
                if not isinstance(tr, dict):
                    continue
                pinfo = _get_ma_provider_info(tr)
                t_title = str(tr.get("name") or "").strip()
                t_artist = _extract_ma_artists(tr)
                if not t_title:
                    continue
                is_exp = bool((tr.get("metadata") or {}).get("explicit")) or bool(_EXPLICIT_RE.search(t_title))
                if hide_explicit and is_exp:
                    continue
                dedup_key = f"{t_title.lower()}::{t_artist.lower()}"
                dur_sec = int(float(tr.get("duration") or 0))
                mins = dur_sec // 60
                secs = dur_sec % 60
                alb = tr.get("album")
                alb_name = str(alb.get("name") or "").strip() if isinstance(alb, dict) else ""
                track_entry = {
                    "id": pinfo["yt_id"] or str(tr.get("item_id") or ""),
                    "video_id": pinfo["yt_id"],
                    "ma_item_id": str(tr.get("item_id") or ""),
                    "ma_provider": str(tr.get("provider") or target_domain),
                    "uri": str(tr.get("uri") or ""),
                    "title": t_title,
                    "artist": t_artist,
                    "album": alb_name,
                    "duration": f"{mins}:{secs:02d}" if dur_sec > 0 else "",
                    "duration_sec": dur_sec,
                    "thumbnail": _extract_ma_thumb(tr),
                    "explicit": is_exp,
                    "is_playlist": False,
                    "service": service,
                    "provider_domain": pinfo["domain"],
                }
                if pinfo["domain"] == target_domain:
                    if dedup_key not in seen_keys:
                        seen_keys.add(dedup_key)
                        ma_tracks.append(track_entry)
                else:
                    ma_other_tracks.append(track_entry)

            # Backfill missing duration/album/thumbnail on primary-provider hits from matching secondary-provider tracks
            other_by_key = {f"{o['title'].lower()}::{o['artist'].lower()}": o for o in ma_other_tracks}
            for ex in ma_tracks:
                oth = other_by_key.get(f"{ex['title'].lower()}::{ex['artist'].lower()}")
                if not oth:
                    continue
                if oth.get("duration_sec") and not ex.get("duration_sec"):
                    ex["duration_sec"] = oth["duration_sec"]
                    ex["duration"] = oth["duration"]
                if oth.get("album") and not ex.get("album"):
                    ex["album"] = oth["album"]
                if oth.get("thumbnail") and not ex.get("thumbnail"):
                    ex["thumbnail"] = oth["thumbnail"]

            # Pad results up to 12 tracks from secondary providers when primary provider returns too few hits
            if len(ma_tracks) < 12:
                for o_tr in ma_other_tracks:
                    dk = f"{o_tr['title'].lower()}::{o_tr['artist'].lower()}"
                    if dk not in seen_keys:
                        seen_keys.add(dk)
                        ma_tracks.append(o_tr)
                    if len(ma_tracks) >= 12:
                        break

            ma_results = ma_tracks[:13] + ma_playlists[:3]
            return web.json_response({
                "service": service,
                "source": "music_assistant",
                "hide_explicit": hide_explicit,
                "results": ma_results[:16],
            })
        except Exception as err:
            return web.json_response({"error": str(err), "results": []}, status=500)

    # ------------------------------------------------------------------
    # 2. stop_cast — Stop Music Assistant queue(s) & Cast player(s)
    # ------------------------------------------------------------------
    if action == "stop_cast":
        req_eids = _parse_entity_ids(
            request.query.get("entity_id", "").strip(),
            request.query.get("entity_ids", "").strip(),
        )
        if not req_eids:
            return web.json_response({"error": "Missing entity_id"}, status=400)
        target_eids, primary_eid = await _resolve_target_selection(req_eids)
        stop_targets = await _stop_cast_targets(target_eids)
        domain_data = hass.data.setdefault(DOMAIN, {})
        if domain_data.get("active_selection"):
            rem = [e for e in domain_data["active_selection"] if e not in target_eids]
            domain_data["active_selection"] = rem
        return web.json_response({"ok": True, "stopped": primary_eid, "stopped_ids": target_eids, "targets": stop_targets})

    # ------------------------------------------------------------------
    # 3. shuffle_queue — Toggle Music Assistant queue shuffle
    # ------------------------------------------------------------------
    if action == "shuffle_queue":
        req_eids = _parse_entity_ids(
            request.query.get("entity_id", "").strip(),
            request.query.get("entity_ids", "").strip(),
        )
        shuffle_on = request.query.get("shuffle", "1").strip() != "0"
        domain_data = hass.data.setdefault(DOMAIN, {})
        domain_data["shuffle_enabled"] = shuffle_on
        target_eids, primary_eid = await _resolve_target_selection(req_eids) if req_eids else ([], "")
        if target_eids:
            mass = _get_mass_client()
            if mass is not None:
                for eid in target_eids:
                    ma_pid, _ = await _resolve_ma_player(eid)
                    if ma_pid:
                        try:
                            await mass.send_command("player_queues/shuffle", queue_id=ma_pid, shuffle_enabled=shuffle_on)
                        except Exception:
                            pass
        return web.json_response({"ok": True, "shuffle": shuffle_on, "entity_id": primary_eid, "entity_ids": target_eids})

    # ------------------------------------------------------------------
    # 3b. transfer_cast — Stop active source group/speakers & switch playback to target
    # ------------------------------------------------------------------
    if action == "transfer_cast":
        req_dst_eids = _parse_entity_ids(
            request.query.get("entity_id", "").strip() or request.query.get("target_entity_id", "").strip(),
            request.query.get("entity_ids", "").strip() or request.query.get("target_entity_ids", "").strip(),
        )
        if not req_dst_eids:
            return web.json_response({"error": "Missing target entity_id"}, status=400)

        mass = _get_mass_client()
        if mass is None:
            return web.json_response({"error": "Music Assistant is unavailable"}, status=503)

        domain_data = hass.data.setdefault(DOMAIN, {})
        active_tracks = domain_data.setdefault("active_tracks", {})
        ma_active_targets = domain_data.setdefault("ma_active_targets", {})

        dst_eids, dst_primary = await _resolve_target_selection(req_dst_eids)
        dst_resolved: list[tuple[str, str, str]] = []
        for de in dst_eids:
            mpid, meid = await _resolve_ma_player(de)
            if mpid:
                dst_resolved.append((de, mpid, meid))
        if not dst_resolved:
            return web.json_response(
                {"error": f"Target speaker '{dst_primary}' is not available in Music Assistant"},
                status=404,
            )

        # Collect source entity IDs (explicitly passed + any other currently active Cast target)
        req_src_eids = _parse_entity_ids(
            request.query.get("source_entity_id", "").strip(),
            request.query.get("source_entity_ids", "").strip(),
        )
        src_eids, _ = await _resolve_target_selection(req_src_eids) if req_src_eids else ([], "")
        for cand_eid in list(ma_active_targets.keys()) + list(DEFAULT_CAST_GROUPS) + list(DEFAULT_CAST_SPEAKERS):
            if cand_eid in dst_eids or cand_eid in src_eids:
                continue
            st_cand = hass.states.get(cand_eid)
            if st_cand and st_cand.state in ("playing", "paused", "buffering"):
                src_eids.append(cand_eid)

        # Short-circuit as a no-op if the active source set already matches the requested destination
        if set(src_eids) == set(dst_eids) and src_eids:
            cur_meta = active_tracks.get(dst_primary) or active_tracks.get("_latest") or {}
            return web.json_response({
                "ok": True,
                "transferred": False,
                "noop": True,
                "entity_id": dst_primary,
                "entity_ids": dst_eids,
                "title": cur_meta.get("title", ""),
                "artist": cur_meta.get("artist", ""),
                "thumb": cur_meta.get("thumb", ""),
                "playlist_name": cur_meta.get("playlist_name", ""),
                "duration": int(cur_meta.get("duration") or 210),
            })

        # Capture current track, URI, upcoming items, and elapsed playback position from the active source
        src_primary = src_eids[0] if src_eids else ""
        src_ma_pid, src_ma_eid = await _resolve_ma_player(src_primary) if src_primary else ("", "")
        q_live: dict[str, Any] | None = None
        if src_ma_pid:
            try:
                q_live = await mass.send_command("player_queues/get_active_queue", player_id=src_ma_pid)
            except Exception:
                q_live = None

        live_tr = _extract_ma_queue_track(q_live, src_ma_eid) if (q_live or src_ma_eid) else None
        prev_meta = (active_tracks.get(src_primary) if src_primary else None) or active_tracks.get("_latest") or {}
        src_ma_meta = (ma_active_targets.get(src_primary) if src_primary else None) or {}
        req_title = request.query.get("title", "").strip()
        req_artist = request.query.get("artist", "").strip()
        req_thumb = request.query.get("thumb", "").strip()
        req_pl_name = request.query.get("playlist_name", "").strip()
        req_service = request.query.get("service", "").strip().lower() or str(src_ma_meta.get("service") or "spotify")
        req_uri = request.query.get("uri", "").strip()

        out_title = (live_tr or {}).get("title") or str(prev_meta.get("title") or "") or req_title
        out_artist = (live_tr or {}).get("artist") or str(prev_meta.get("artist") or "") or req_artist
        out_thumb = (live_tr or {}).get("thumb") or str(prev_meta.get("thumb") or "") or req_thumb
        out_pl_name = str(src_ma_meta.get("playlist_name") or prev_meta.get("playlist_name") or req_pl_name)
        out_dur = int((live_tr or {}).get("duration") or prev_meta.get("duration") or 210)
        captured_elapsed = float((live_tr or {}).get("elapsed") or 0.0)
        # Estimate elapsed time from cached started_at if the live queue reported 0
        if captured_elapsed <= 0 and prev_meta.get("started_at"):
            captured_elapsed = max(0.0, time.time() - float(prev_meta["started_at"]))

        # Extract current item URI (and upcoming queue URIs if multi-speaker fallback is needed)
        cur_uri = req_uri
        upcoming_uris: list[str] = []
        if isinstance(q_live, dict):
            cur_item = q_live.get("current_item")
            if isinstance(cur_item, dict):
                mi = cur_item.get("media_item") if isinstance(cur_item.get("media_item"), dict) else cur_item
                q_uri = str(mi.get("uri") or cur_item.get("uri") or "").strip()
                if q_uri and "://" in q_uri:
                    cur_uri = q_uri
            if len(dst_resolved) > 1 and src_ma_pid:
                try:
                    cur_idx = int(q_live.get("current_index") or 0)
                    q_items = await mass.send_command("player_queues/items", queue_id=src_ma_pid, limit=25, offset=cur_idx)
                    for qi in (q_items or []):
                        if not isinstance(qi, dict):
                            continue
                        qmi = qi.get("media_item") if isinstance(qi.get("media_item"), dict) else qi
                        qu = str(qmi.get("uri") or qi.get("uri") or "").strip()
                        if qu and "://" in qu and qu not in upcoming_uris:
                            upcoming_uris.append(qu)
                except Exception:
                    pass

        try:
            transferred_natively = False
            # Path A: Native 1-to-1 Music Assistant queue transfer (moves entire queue + exact timestamp & stops source!)
            if len(dst_resolved) == 1 and src_ma_pid and isinstance(q_live, dict) and q_live.get("current_item"):
                dst_eid0, dst_pid0, dst_meid0 = dst_resolved[0]
                if src_ma_pid != dst_pid0:
                    await _ensure_cast_group_online(dst_eid0)
                    # Stop any extra secondary active sources first
                    extra_srcs = [s for s in src_eids if s != src_primary and s not in dst_eids]
                    if extra_srcs:
                        await _stop_cast_targets(extra_srcs, exclude_eids=set(dst_eids))
                    try:
                        await mass.send_command(
                            "player_queues/transfer",
                            source_queue_id=src_ma_pid,
                            target_queue_id=dst_pid0,
                            auto_play=True,
                        )
                        transferred_natively = True
                    except Exception:
                        # Retry transfer via HA's music_assistant.transfer_queue service on WS failure
                        if src_ma_eid and dst_meid0:
                            try:
                                await hass.services.async_call(
                                    "music_assistant",
                                    "transfer_queue",
                                    {
                                        "entity_id": dst_meid0,
                                        "source_player": src_ma_eid,
                                        "auto_play": True,
                                    },
                                    blocking=True,
                                )
                                transferred_natively = True
                            except Exception:
                                transferred_natively = False
                    if transferred_natively:
                        # Clean old source metadata & verify source queue stopped without disturbing target
                        ma_active_targets.pop(src_primary, None)
                        active_tracks.pop(src_primary, None)
                        try:
                            await mass.send_command("player_queues/stop", queue_id=src_ma_pid)
                        except Exception:
                            pass

            # Path B: Multi-speaker destination OR fallback stop-source-then-play + seek
            if not transferred_natively:
                if src_eids:
                    await _stop_cast_targets(src_eids)
                    await asyncio.sleep(0.35)
                play_media_arg: str | list[str] | None = None
                if len(upcoming_uris) >= 1:
                    play_media_arg = upcoming_uris
                elif cur_uri and "://" in cur_uri:
                    play_media_arg = cur_uri
                elif out_title:
                    # Last-resort URI recovery by searching Music Assistant for the active title + artist
                    srch_q = f"{out_title} {out_artist}".strip()
                    srch = await mass.send_command("music/search", search_query=srch_q, media_types=["track"], limit=5)
                    for tr in (srch.get("tracks") or []):
                        if isinstance(tr, dict) and str(tr.get("uri") or "").strip():
                            play_media_arg = str(tr["uri"]).strip()
                            if not out_thumb:
                                out_thumb = _extract_ma_thumb(tr)
                            break
                if not play_media_arg:
                    return web.json_response(
                        {"ok": False, "error": "No active track found to transfer"},
                        status=404,
                    )
                await _play_on_resolved_targets(
                    mass,
                    dst_resolved,
                    play_media_arg,
                    use_radio=(not bool(upcoming_uris)),
                    is_playlist=bool(upcoming_uris),
                    shuffle_on=False,
                )
                # Seek destination queues near the captured source offset unless at track start/end
                if captured_elapsed >= 3.0 and (out_dur <= 0 or captured_elapsed < out_dur - 4):
                    await asyncio.sleep(0.4)
                    seek_pos = int(captured_elapsed)
                    await asyncio.gather(
                        *(mass.send_command("player_queues/seek", queue_id=mpid, position=seek_pos) for _, mpid, _ in dst_resolved),
                        return_exceptions=True,
                    )

            # Poll destination queue briefly to confirm live metadata
            dst_eid0, dst_pid0, dst_meid0 = dst_resolved[0]
            post_tr: dict[str, Any] | None = None
            for _ in range(5):
                await asyncio.sleep(0.15)
                try:
                    q_post = await mass.send_command("player_queues/get_active_queue", player_id=dst_pid0)
                except Exception:
                    q_post = None
                post_tr = _extract_ma_queue_track(q_post, dst_meid0)
                if post_tr and post_tr.get("title"):
                    break

            final_title = (post_tr or {}).get("title") or out_title or "Playing"
            final_artist = (post_tr or {}).get("artist") or out_artist
            final_thumb = (post_tr or {}).get("thumb") or out_thumb
            final_dur = int((post_tr or {}).get("duration") or out_dur or 210)
            final_elapsed = float((post_tr or {}).get("elapsed") or captured_elapsed or 0.0)
            now_ts = time.time()
            track_meta = {
                "video_id": "",
                "title": final_title,
                "artist": final_artist,
                "thumb": final_thumb,
                "playlist_name": out_pl_name,
                "duration": final_dur,
                "seek_offset": 0.0,
                "started_at": now_ts - final_elapsed,
                "updated_at": now_ts,
                "engine": "music_assistant",
            }
            # Evict stale source target caches and record the new active destination targets
            for se in src_eids:
                if se not in dst_eids:
                    active_tracks.pop(se, None)
                    ma_active_targets.pop(se, None)
            for de, mpid, meid in dst_resolved:
                active_tracks[de] = dict(track_meta)
                ma_active_targets[de] = {
                    "player_id": mpid,
                    "ma_entity_id": meid,
                    "playlist_name": out_pl_name,
                    "service": req_service,
                    "started_at": now_ts - final_elapsed,
                }
            active_tracks["_latest"] = dict(track_meta)
            domain_data["active_selection"] = list(dst_eids)
            return web.json_response({
                "ok": True,
                "transferred": True,
                "native_transfer": transferred_natively,
                "engine": "music_assistant",
                "entity_id": dst_primary,
                "entity_ids": dst_eids,
                "stopped_sources": src_eids,
                "title": final_title,
                "artist": final_artist,
                "thumb": final_thumb,
                "playlist_name": out_pl_name,
                "duration": final_dur,
                "elapsed": final_elapsed,
                "shuffle": bool(domain_data.get("shuffle_enabled", True)),
            })
        except Exception as err:
            _LOGGER.error("transfer_cast error %s -> %s: %s", src_eids, dst_eids, err)
            return web.json_response({"error": str(err)}, status=500)

    # ------------------------------------------------------------------
    # 4. play_cast & queue_step — 100% Native Music Assistant playback
    # ------------------------------------------------------------------
    if action in ("play_cast", "queue_step"):
        req_eids = _parse_entity_ids(
            request.query.get("entity_id", "").strip(),
            request.query.get("entity_ids", "").strip(),
        )
        if not req_eids:
            return web.json_response({"error": "Missing entity_id"}, status=400)

        mass = _get_mass_client()
        if mass is None:
            return web.json_response({"error": "Music Assistant is unavailable"}, status=503)

        domain_data = hass.data.setdefault(DOMAIN, {})
        active_tracks = domain_data.setdefault("active_tracks", {})

        is_playlist = request.query.get("is_playlist", "0").strip() == "1"
        hide_explicit = request.query.get("hide_explicit", "1").strip() != "0"
        shuffle_param = request.query.get("shuffle", "").strip()
        if shuffle_param in ("0", "1"):
            shuffle_on = shuffle_param == "1"
            domain_data["shuffle_enabled"] = shuffle_on
        else:
            shuffle_on = bool(domain_data.get("shuffle_enabled", True))

        query = request.query.get("q", "").strip()
        req_title = request.query.get("title", "").strip()
        req_artist = request.query.get("artist", "").strip()
        req_thumb = request.query.get("thumb", "").strip()
        playlist_name = request.query.get("playlist_name", "").strip()
        req_service = request.query.get("service", "spotify").strip().lower()
        req_uri = request.query.get("uri", "").strip()
        req_dur_sec = _parse_duration_sec(request.query.get("duration", "").strip())
        ma_item_id = request.query.get("ma_item_id", "").strip()
        ma_provider = request.query.get("ma_provider", "").strip() or "library"

        target_eids, entity_id = await _resolve_target_selection(req_eids)
        resolved_targets: list[tuple[str, str, str]] = []
        for te in target_eids:
            mpid, meid = await _resolve_ma_player(te)
            if mpid:
                resolved_targets.append((te, mpid, meid))
        if not resolved_targets:
            return web.json_response(
                {"error": f"Speaker '{entity_id}' is not available in Music Assistant"},
                status=404,
            )
        entity_id, ma_pid, ma_eid = resolved_targets[0]

        try:
            if action == "queue_step":
                step_dir = request.query.get("dir", "next").strip()
                prev_title = str((active_tracks.get(entity_id) or {}).get("title") or "")
                ma_cmd = "player_queues/next" if step_dir == "next" else "player_queues/previous"

                async def _step_one(_ce: str, m_p: str, m_e: str) -> None:
                    """Advance or rewind a single Music Assistant queue with HA service fallback.

                    Args:
                        _ce: Unused Cast entity ID slot from the resolved-target tuple.
                        m_p: Music Assistant player/queue ID.
                        m_e: Linked Music Assistant ``media_player`` entity ID for fallback.

                    Returns:
                        ``None``.
                    """
                    try:
                        await mass.send_command(ma_cmd, queue_id=m_p)
                    except Exception:
                        # Fall back to standard HA media_player next/previous service if WS fails
                        if m_e:
                            await hass.services.async_call(
                                "media_player",
                                "media_next_track" if step_dir == "next" else "media_previous_track",
                                {"entity_id": m_e},
                                blocking=True,
                            )
                        else:
                            raise

                if len(resolved_targets) == 1:
                    await _step_one(*resolved_targets[0])
                else:
                    await asyncio.gather(*(_step_one(*rt) for rt in resolved_targets), return_exceptions=True)

                # Poll briefly until MA reports the new track title after stepping
                tr_info: dict[str, Any] | None = None
                for _ in range(6):
                    await asyncio.sleep(0.15)
                    try:
                        q_live = await mass.send_command("player_queues/get_active_queue", player_id=ma_pid)
                    except Exception:
                        q_live = None
                    tr_info = _extract_ma_queue_track(q_live, ma_eid)
                    if tr_info and tr_info.get("title") and tr_info["title"] != prev_title:
                        break
                ma_meta = domain_data.setdefault("ma_active_targets", {}).get(entity_id) or {}
                pl_lbl = str(ma_meta.get("playlist_name") or (active_tracks.get(entity_id) or {}).get("playlist_name") or "")
                out_title = (tr_info or {}).get("title") or prev_title or "Playing"
                out_artist = (tr_info or {}).get("artist") or ""
                out_thumb = (tr_info or {}).get("thumb") or ""
                out_dur = int((tr_info or {}).get("duration") or 210)
                now_ts = time.time()
                track_meta = {
                    "video_id": "",
                    "title": out_title,
                    "artist": out_artist,
                    "thumb": out_thumb,
                    "playlist_name": pl_lbl,
                    "duration": out_dur,
                    "seek_offset": 0.0,
                    "started_at": now_ts,
                    "updated_at": now_ts,
                    "engine": "music_assistant",
                }
                for te, _, _ in resolved_targets:
                    active_tracks[te] = dict(track_meta)
                active_tracks["_latest"] = dict(track_meta)
                return web.json_response({
                    "ok": True,
                    "engine": "music_assistant",
                    "entity_id": entity_id,
                    "entity_ids": target_eids,
                    "video_id": "",
                    "title": out_title,
                    "artist": out_artist,
                    "thumb": out_thumb,
                    "playlist_name": pl_lbl,
                    "duration": out_dur,
                    "shuffle": shuffle_on,
                })

            # action == "play_cast"
            target_domain = "ytmusic" if req_service == "youtube" else "spotify"
            ma_media: str | list[str] | None = None
            use_radio = not is_playlist
            matched_meta: dict[str, Any] = {
                "title": req_title or playlist_name or query or "Music",
                "artist": req_artist or "",
                "thumb": req_thumb or "",
                "duration": int(req_dur_sec) if req_dur_sec > 0 else 210,
            }

            # Resolve playable MA URI(s): direct URI -> library/search playlist -> single track search
            if req_uri and "://" in req_uri:
                ma_media = req_uri
            elif is_playlist:
                pl_title_q = (playlist_name or req_title or query).strip()
                # First try matching an existing library playlist by title or ID
                if not ma_item_id:
                    user_pls = await _get_ma_user_playlists()
                    target_low = pl_title_q.lower()
                    matched_pl = next(
                        (
                            p
                            for p in user_pls
                            if p.get("title", "").lower().strip() == target_low
                            or p.get("id") == request.query.get("id", "").strip()
                        ),
                        None,
                    )
                    if matched_pl:
                        ma_item_id = str(matched_pl.get("ma_item_id") or "")
                        ma_provider = str(matched_pl.get("ma_provider") or "library")
                        if matched_pl.get("uri"):
                            ma_media = str(matched_pl["uri"])
                        if matched_pl.get("thumb") and not matched_meta["thumb"]:
                            matched_meta["thumb"] = str(matched_pl["thumb"])
                if not ma_media and ma_item_id:
                    ma_media = f"{ma_provider}://playlist/{ma_item_id}"

                # Fall back to live MA search when playlist wasn't found in library
                if not ma_media:
                    srch_q = query or req_title or playlist_name
                    srch = await mass.send_command(
                        "music/search",
                        search_query=srch_q,
                        media_types=["playlist", "track"],
                        limit=15,
                    )
                    clean_domain_uris: list[str] = []
                    clean_any_uris: list[str] = []
                    first_clean_tr: dict[str, Any] | None = None
                    for tr in (srch.get("tracks") or []):
                        if not isinstance(tr, dict):
                            continue
                        t_uri = str(tr.get("uri") or "").strip()
                        t_name = str(tr.get("name") or "").strip()
                        if not t_uri or not t_name:
                            continue
                        is_exp = bool((tr.get("metadata") or {}).get("explicit")) or bool(_EXPLICIT_RE.search(t_name))
                        if hide_explicit and is_exp:
                            continue
                        pinfo = _get_ma_provider_info(tr)
                        if pinfo["domain"] == target_domain:
                            if t_uri not in clean_domain_uris:
                                clean_domain_uris.append(t_uri)
                                if first_clean_tr is None:
                                    first_clean_tr = tr
                        elif t_uri not in clean_any_uris:
                            clean_any_uris.append(t_uri)
                    pl_uri = ""
                    pl_thumb = ""
                    for pl in (srch.get("playlists") or []):
                        if not isinstance(pl, dict):
                            continue
                        pu = str(pl.get("uri") or "").strip()
                        pn = str(pl.get("name") or "").strip()
                        if not pu or not pn:
                            continue
                        is_exp = bool((pl.get("metadata") or {}).get("explicit")) or bool(_EXPLICIT_RE.search(pn))
                        if hide_explicit and is_exp:
                            continue
                        pinfo = _get_ma_provider_info(pl)
                        if pinfo["domain"] in (target_domain, "library"):
                            pl_uri = pu
                            pl_thumb = _extract_ma_thumb(pl)
                            break
                    # When hide_explicit is active and >=4 clean tracks were found, build a clean track queue instead of raw playlist
                    chosen_tr_uris = clean_domain_uris or clean_any_uris
                    if hide_explicit and len(chosen_tr_uris) >= 4:
                        if shuffle_on:
                            _SECURE_RNG.shuffle(chosen_tr_uris)
                        ma_media = chosen_tr_uris[:15]
                        if first_clean_tr is not None:
                            matched_meta["title"] = str(first_clean_tr.get("name") or matched_meta["title"])
                            matched_meta["artist"] = _extract_ma_artists(first_clean_tr) or matched_meta["artist"]
                            matched_meta["thumb"] = _extract_ma_thumb(first_clean_tr) or matched_meta["thumb"]
                            if float(first_clean_tr.get("duration") or 0) > 0:
                                matched_meta["duration"] = int(float(first_clean_tr["duration"]))
                    elif pl_uri:
                        ma_media = pl_uri
                        if pl_thumb and not matched_meta["thumb"]:
                            matched_meta["thumb"] = pl_thumb
                    elif chosen_tr_uris:
                        if shuffle_on:
                            _SECURE_RNG.shuffle(chosen_tr_uris)
                        ma_media = chosen_tr_uris[:15]
            else:
                # Single track: construct URI from MA IDs directly or resolve via MA track search
                if ma_item_id and ma_provider:
                    ma_media = f"{ma_provider}://track/{ma_item_id}"
                else:
                    srch_q = f"{req_title} {req_artist}".strip() if req_artist else (req_title or query)
                    srch = await mass.send_command(
                        "music/search",
                        search_query=srch_q,
                        media_types=["track"],
                        limit=10,
                    )
                    best_dom_tr: dict[str, Any] | None = None
                    best_any_tr: dict[str, Any] | None = None
                    for tr in (srch.get("tracks") or []):
                        if not isinstance(tr, dict):
                            continue
                        t_uri = str(tr.get("uri") or "").strip()
                        t_name = str(tr.get("name") or "").strip()
                        if not t_uri or not t_name:
                            continue
                        is_exp = bool((tr.get("metadata") or {}).get("explicit")) or bool(_EXPLICIT_RE.search(t_name))
                        if hide_explicit and is_exp:
                            continue
                        pinfo = _get_ma_provider_info(tr)
                        if pinfo["domain"] == target_domain and best_dom_tr is None:
                            best_dom_tr = tr
                            break
                        if best_any_tr is None:
                            best_any_tr = tr
                    picked = best_dom_tr or best_any_tr
                    if picked is not None:
                        ma_media = str(picked.get("uri") or "").strip()
                        matched_meta["title"] = str(picked.get("name") or matched_meta["title"])
                        matched_meta["artist"] = _extract_ma_artists(picked) or matched_meta["artist"]
                        matched_meta["thumb"] = _extract_ma_thumb(picked) or matched_meta["thumb"]
                        if float(picked.get("duration") or 0) > 0:
                            matched_meta["duration"] = int(float(picked["duration"]))

            if not ma_media:
                return web.json_response(
                    {"error": f"No matching track or playlist found in Music Assistant for '{req_title or query}'"},
                    status=404,
                )

            await _play_on_resolved_targets(
                mass,
                resolved_targets,
                ma_media,
                use_radio=use_radio,
                is_playlist=is_playlist,
                shuffle_on=shuffle_on,
            )

            # Poll active queue briefly so the response returns actual resolved track metadata
            live_tr: dict[str, Any] | None = None
            for _ in range(6):
                await asyncio.sleep(0.15)
                try:
                    q_live = await mass.send_command("player_queues/get_active_queue", player_id=ma_pid)
                except Exception:
                    q_live = None
                live_tr = _extract_ma_queue_track(q_live, ma_eid)
                if live_tr and live_tr.get("title"):
                    break

            final_pl_name = playlist_name or (req_title if is_playlist else "")
            out_title = (live_tr or {}).get("title") or matched_meta["title"]
            out_artist = (live_tr or {}).get("artist") or matched_meta["artist"] or ("YouTube Music" if req_service == "youtube" else "Spotify")
            out_thumb = (live_tr or {}).get("thumb") or matched_meta["thumb"]
            out_dur = int((live_tr or {}).get("duration") or matched_meta["duration"] or 210)
            now_ts = time.time()
            track_meta = {
                "video_id": "",
                "title": out_title,
                "artist": out_artist,
                "thumb": out_thumb,
                "playlist_name": final_pl_name,
                "duration": out_dur,
                "seek_offset": 0.0,
                "started_at": now_ts,
                "updated_at": now_ts,
                "engine": "music_assistant",
            }
            for te, t_pid, t_meid in resolved_targets:
                active_tracks[te] = dict(track_meta)
                domain_data.setdefault("ma_active_targets", {})[te] = {
                    "player_id": t_pid,
                    "ma_entity_id": t_meid,
                    "playlist_name": final_pl_name,
                    "service": req_service,
                    "started_at": now_ts,
                }
            active_tracks["_latest"] = dict(track_meta)
            domain_data["active_selection"] = list(target_eids)
            return web.json_response({
                "ok": True,
                "engine": "music_assistant",
                "entity_id": entity_id,
                "entity_ids": target_eids,
                "video_id": "",
                "title": out_title,
                "artist": out_artist,
                "thumb": out_thumb,
                "playlist_name": final_pl_name,
                "duration": out_dur,
                "shuffle": shuffle_on,
            })
        except Exception as err:
            _LOGGER.error("play_cast error on %s: %s", entity_id, err)
            return web.json_response({"error": str(err)}, status=500)

    # ------------------------------------------------------------------
    # 5. now_playing — Live MA metadata, Cast topology, volumes & groups
    # ------------------------------------------------------------------
    if action == "now_playing":
        domain_data = hass.data.setdefault(DOMAIN, {})
        active_tracks = domain_data.setdefault("active_tracks", {})

        # Optional Lovelace resource cache-buster when invoked with ?bump_v=<ver>
        bump_v = request.query.get("bump_v", "").strip()
        bumped = False
        if bump_v:
            try:
                ll = hass.data.get("lovelace")
                res = getattr(ll, "resources", None) or (ll.get("resources") if isinstance(ll, dict) else None)
                if res and hasattr(res, "async_items"):
                    for item in list(res.async_items()):
                        u = item.get("url", "")
                        if "unified-music-hub.js" in u and u != f"/local/hub/dashboards/unified-music-hub.js?v={bump_v}":
                            await res.async_update_item(item["id"], {"res_type": "module", "url": f"/local/hub/dashboards/unified-music-hub.js?v={bump_v}"})
                            bumped = True
                        if "unified-media-remote.js" in u and u != f"/local/hub/dashboards/unified-media-remote.js?v={bump_v}":
                            await res.async_update_item(item["id"], {"res_type": "module", "url": f"/local/hub/dashboards/unified-media-remote.js?v={bump_v}"})
                            bumped = True
                        if "unified-cleaning-hub.js" in u and u != f"/local/hub/dashboards/unified-cleaning-hub.js?v={bump_v}":
                            await res.async_update_item(item["id"], {"res_type": "module", "url": f"/local/hub/dashboards/unified-cleaning-hub.js?v={bump_v}"})
                            bumped = True
                await hass.services.async_call("rest", "reload", {}, blocking=False)
            except Exception:
                pass

        device_volumes: dict[str, int] = {}
        device_states: dict[str, str] = {}
        group_members_live: dict[str, list[str]] = {}
        cast_reg = _discover_cast_registry()
        uuid_to_eid: dict[str, str] = dict(cast_reg["uuid_to_eid"])
        name_to_eid: dict[str, str] = dict(cast_reg["name_to_eid"])

        # Collect live states, volumes, UUID aliases, and group_members from HA Cast entities & pychromecast
        try:
            mp_comp = hass.data.get("entity_components", {}).get("media_player") or hass.data.get("media_player")
            all_cast_ids_list: list[str] = list(DEFAULT_CAST_GROUPS) + list(DEFAULT_CAST_SPEAKERS)
            for reg_item in cast_reg["groups"] + cast_reg["rooms"]:
                if reg_item["entity_id"] not in all_cast_ids_list:
                    all_cast_ids_list.append(reg_item["entity_id"])
            for c_id in all_cast_ids_list:
                st_c = hass.states.get(c_id)
                device_states[c_id] = st_c.state if st_c else "missing"
                if st_c and st_c.attributes.get("friendly_name"):
                    name_to_eid.setdefault(str(st_c.attributes["friendly_name"]).lower(), c_id)
                ent_obj = mp_comp.get_entity(c_id) if (mp_comp and hasattr(mp_comp, "get_entity")) else None
                cc = getattr(ent_obj, "_chromecast", None) if ent_obj else None
                for cand_uuid in (
                    getattr(cc, "uuid", None) if cc else None,
                    getattr(getattr(ent_obj, "_cast_info", None), "uuid", None) if ent_obj else None,
                    getattr(ent_obj, "unique_id", None) if ent_obj else None,
                ):
                    if cand_uuid:
                        u_str = str(cand_uuid).lower()
                        uuid_to_eid[u_str] = c_id
                        uuid_to_eid[u_str.replace("-", "")] = c_id
                # Prefer live pychromecast status volume; fall back to HA state volume_level
                cc_st = getattr(cc, "status", None) if cc else None
                if cc_st is not None and getattr(cc_st, "volume_level", None) is not None:
                    device_volumes[c_id] = round(float(cc_st.volume_level) * 100)
                elif st_c and isinstance(st_c.attributes.get("volume_level"), (int, float)):
                    device_volumes[c_id] = round(float(st_c.attributes["volume_level"]) * 100)
                if st_c:
                    attr_gm = st_c.attributes.get("group_members")
                    if isinstance(attr_gm, (list, tuple)) and attr_gm:
                        valid_gm = [str(m) for m in attr_gm if isinstance(m, str) and m.startswith("media_player.") and m != c_id]
                        if valid_gm:
                            group_members_live[c_id] = valid_gm

            # Probe pychromecast's internal multizone_manager (hass.data -> config entries -> entities)
            # to read live Cast group membership even when HA's group_members attribute lags.
            mz_mgr = None
            for dk, dv in hass.data.items():
                dk_name = f"{dk} {getattr(dk, 'name', '')}".lower()
                if "multizone" in dk_name and dv is not None:
                    mz_mgr = dv
                    break
                if ("cast" == str(dk).lower() or getattr(dk, "name", "") == "cast") and dv is not None:
                    if isinstance(dv, dict):
                        mz_mgr = dv.get("multizone_manager") or dv.get("mz_mgr") or dv.get("mz_manager")
                    else:
                        mz_mgr = getattr(dv, "multizone_manager", None) or getattr(dv, "mz_mgr", None)
                    if mz_mgr is not None:
                        break
            if mz_mgr is None:
                for ce in hass.config_entries.async_entries("cast"):
                    rd = getattr(ce, "runtime_data", None)
                    if rd is not None:
                        mz_mgr = getattr(rd, "multizone_manager", None) or getattr(rd, "mz_mgr", None)
                        if mz_mgr is not None:
                            break
            if mz_mgr is None:
                for c_id in all_cast_ids_list:
                    ent_obj = mp_comp.get_entity(c_id) if (mp_comp and hasattr(mp_comp, "get_entity")) else None
                    if ent_obj:
                        for attr_n in ("_mz_mgr", "_multizone_manager", "mz_mgr", "_mz_manager"):
                            cand_mz = getattr(ent_obj, attr_n, None)
                            if cand_mz is not None:
                                mz_mgr = cand_mz
                                break
                        if mz_mgr is not None:
                            break
            if mz_mgr is not None:
                groups_dict = getattr(mz_mgr, "_groups", None) or {}
                for g_uuid, g_info in groups_dict.items():
                    g_key = str(g_uuid).lower()
                    g_eid = uuid_to_eid.get(g_key) or uuid_to_eid.get(g_key.replace("-", ""))
                    if not g_eid:
                        continue
                    mem_uuids = None
                    if isinstance(g_info, dict):
                        mem_uuids = g_info.get("members") or g_info.get("member_uuids")
                        if not mem_uuids and g_info.get("chromecast") is not None:
                            mem_uuids = getattr(g_info.get("chromecast"), "members", None)
                    else:
                        mem_uuids = getattr(g_info, "members", None)
                    mem_eids: list[str] = []
                    for u in (mem_uuids or []):
                        uk = str(u).lower()
                        me = uuid_to_eid.get(uk) or uuid_to_eid.get(uk.replace("-", ""))
                        if me and me != g_eid and me not in mem_eids:
                            mem_eids.append(me)
                    if mem_eids:
                        group_members_live[g_eid] = mem_eids
                by_mem = getattr(mz_mgr, "_groups_by_member", None) or getattr(mz_mgr, "_members", None) or {}
                if isinstance(by_mem, dict):
                    for m_uuid, g_list in by_mem.items():
                        mk = str(m_uuid).lower()
                        m_eid = uuid_to_eid.get(mk) or uuid_to_eid.get(mk.replace("-", ""))
                        if not m_eid:
                            continue
                        for g_u in (g_list or []):
                            gk = str(g_u).lower()
                            g_eid = uuid_to_eid.get(gk) or uuid_to_eid.get(gk.replace("-", ""))
                            if g_eid and m_eid != g_eid:
                                cur = group_members_live.setdefault(g_eid, [])
                                if m_eid not in cur:
                                    cur.append(m_eid)
        except Exception:
            pass

        ma_groups = await _fetch_ma_cast_group_members(uuid_to_eid, name_to_eid)
        for g_eid, m_list in ma_groups.items():
            if m_list and not group_members_live.get(g_eid):
                group_members_live[g_eid] = list(m_list)
        if group_members_live:
            domain_data["group_members_live"] = {k: list(v) for k, v in group_members_live.items()}

        # Sync live track metadata from Music Assistant for any active MA speaker/group
        cast_to_ma_eid = cast_reg.get("cast_to_ma_eid") or domain_data.get("cast_to_ma_eid") or {}
        ma_active_targets = domain_data.get("ma_active_targets") or {}
        for c_eid, ma_eid in list(cast_to_ma_eid.items()):
            if not ma_eid:
                continue
            st_ma = hass.states.get(ma_eid)
            if not st_ma or st_ma.state not in ("playing", "paused", "buffering"):
                continue
            ma_tr = _extract_ma_queue_track(None, ma_eid)
            if ma_tr and ma_tr.get("title"):
                prev_m = active_tracks.get(c_eid) or {}
                ma_info = ma_active_targets.get(c_eid) or {}
                pl_nm = str(ma_info.get("playlist_name") or prev_m.get("playlist_name") or "")
                elapsed_s = float(ma_tr.get("elapsed") or 0.0)
                upd_ts = time.time()
                # Extrapolate live elapsed playback time from HA's last position timestamp while playing
                pos_upd = st_ma.attributes.get("media_position_updated_at")
                if st_ma.state == "playing" and pos_upd:
                    try:
                        if isinstance(pos_upd, str):
                            dt = datetime.fromisoformat(pos_upd.replace("Z", "+00:00"))
                            elapsed_s += max(0.0, (datetime.now(timezone.utc) - dt.astimezone(timezone.utc)).total_seconds())
                    except Exception:
                        pass
                active_tracks[c_eid] = {
                    "video_id": "",
                    "title": ma_tr["title"],
                    "artist": ma_tr["artist"],
                    "thumb": ma_tr["thumb"] or prev_m.get("thumb", ""),
                    "playlist_name": pl_nm,
                    "duration": ma_tr["duration"],
                    "seek_offset": 0.0,
                    "started_at": upd_ts - elapsed_s,
                    "updated_at": upd_ts,
                    "engine": "music_assistant",
                }

        ma_pls = await _get_ma_user_playlists()
        payload: dict[str, Any] = {
            "active_tracks": active_tracks,
            "active_selection": list(domain_data.get("active_selection") or []),
            "bumped": bumped,
            "shuffle": bool(domain_data.get("shuffle_enabled", True)),
            "queues": domain_data.get("ma_active_targets") or {},
            "device_volumes": device_volumes,
            "device_states": device_states,
            "group_members_live": group_members_live,
            "cast_catalog": {
                "groups": cast_reg["groups"],
                "rooms": cast_reg["rooms"],
            },
            "ma_connected": _get_mass_client() is not None,
            "ma_playlists": ma_pls,
            "audio_engine": {
                "engine": "music_assistant",
                "ma_connected": _get_mass_client() is not None,
            },
        }
        if request.query.get("debug") == "1":
            ma_players_dbg: list[dict[str, Any]] = []
            mass_dbg = _get_mass_client()
            if mass_dbg is not None:
                try:
                    raw_pls_dbg = await mass_dbg.send_command("players/all")
                    for pl in (raw_pls_dbg or []):
                        if isinstance(pl, dict):
                            di = pl.get("device_info") if isinstance(pl.get("device_info"), dict) else {}
                            ma_players_dbg.append({
                                "player_id": pl.get("player_id"),
                                "name": pl.get("display_name") or pl.get("name"),
                                "provider": pl.get("provider"),
                                "type": pl.get("type"),
                                "available": pl.get("available"),
                                "enabled": pl.get("enabled"),
                                "state": pl.get("state"),
                                "ip_address": di.get("ip_address") or di.get("address"),
                                "model": di.get("model"),
                                "supported_features": pl.get("supported_features") or [],
                                "can_group_with": pl.get("can_group_with") or [],
                                "group_childs": pl.get("group_childs") or pl.get("group_members") or [],
                            })
                except Exception as dbg_err:
                    ma_players_dbg.append({"error": str(dbg_err)})
            ma_server_info: dict[str, Any] = {}
            if mass_dbg is not None:
                try:
                    si = getattr(mass_dbg, "server_info", None)
                    ma_server_info["server_version"] = getattr(si, "server_version", None) if si else None
                    provs = await mass_dbg.send_command("providers")
                    ma_server_info["providers"] = [
                        {"domain": p.get("domain"), "type": p.get("type"), "instance_id": p.get("instance_id"), "available": p.get("available")}
                        for p in (provs or []) if isinstance(p, dict)
                    ]
                    cmds = await mass_dbg.send_command("config/players")
                    ma_server_info["has_config_players"] = isinstance(cmds, list)
                except Exception as si_err:
                    ma_server_info["err"] = str(si_err)
            payload["debug"] = {
                "cast_speaker_ips": list(cast_speaker_ips),
                "cast_to_ma_pid": dict(cast_reg.get("cast_to_ma_pid") or {}),
                "cast_to_ma_eid": dict(cast_reg.get("cast_to_ma_eid") or {}),
                "ma_server_info": ma_server_info,
                "ma_players": ma_players_dbg,
            }
        return web.json_response(payload)

    # ------------------------------------------------------------------
    # 6. favorites — Persistent .storage/home_hub.music_favorites.json CRUD
    # ------------------------------------------------------------------
    if action == "favorites":
        fav_path = hub_storage_path(hass, "music_favorites.json")
        legacy_root_fav_path = hass.config.path("music_favorites.json")
        default_favs = [
            {
                "id": "fav_taylor_swift",
                "title": "Taylor Swift",
                "artist": "All Eras & Greatest Hits",
                "query": "Taylor Swift",
                "is_playlist": True,
                "thumb": "",
                "service": "spotify",
            },
            {
                "id": "fav_disney_hits",
                "title": "Disney Hits",
                "artist": "Classic & Modern Disney Favorites",
                "query": "Disney Hits",
                "is_playlist": True,
                "thumb": "",
                "service": "spotify",
            },
            {
                "id": "fav_2000s_throwbacks",
                "title": "90s & 2000s Throwbacks",
                "artist": "Classic Pop & Nostalgia",
                "query": "2000s Throwback Pop Hits",
                "is_playlist": True,
                "thumb": "",
                "service": "spotify",
            },
        ]

        def _load_favs() -> list[dict[str, Any]]:
            """Load saved quick-play favorites from atomic storage with legacy migration.

            Reads ``.storage/home_hub.music_favorites.json`` (falling back to the
            legacy config-root ``music_favorites.json`` and then ``default_favs``).
            Intended to run via ``hass.async_add_executor_job``.

            Returns:
                List of favorite track/playlist dictionaries.
            """
            data = load_storage_json_sync(
                fav_path,
                lambda: list(default_favs),
                legacy_paths=(legacy_root_fav_path,),
            )
            return data if isinstance(data, list) else list(default_favs)

        def _save_favs(items: list[dict[str, Any]]) -> None:
            """Atomically persist the quick-play favorites list to domain storage.

            Args:
                items: Full list of favorite track/playlist dictionaries to write.

            Returns:
                ``None``.
            """
            save_storage_json_sync(fav_path, items)

        op = request.query.get("op", "get").strip()
        favs = await hass.async_add_executor_job(_load_favs)
        if op == "toggle":
            fav_id = request.query.get("id", "").strip()
            title = request.query.get("title", "").strip()
            artist = request.query.get("artist", "").strip()
            query_str = request.query.get("q", "").strip() or f"{title} {artist}".strip()
            thumb = request.query.get("thumb", "").strip()
            is_pl = request.query.get("is_playlist", "0").strip() == "1"
            svc = request.query.get("service", "spotify").strip()
            ma_item_id = request.query.get("ma_item_id", "").strip()
            ma_provider = request.query.get("ma_provider", "").strip()
            fav_uri = request.query.get("uri", "").strip()
            # Synthesize a stable slug ID when the caller didn't supply an explicit favorite ID
            if not fav_id:
                fav_id = re.sub(r"[^a-z0-9_]", "", f"{title}_{artist}".lower().replace(" ", "_"))[:48]

            # Remove if already present (by ID or title+artist), otherwise prepend as new favorite
            existing_idx = next(
                (
                    i
                    for i, x in enumerate(favs)
                    if x.get("id") == fav_id
                    or (x.get("title", "").lower() == title.lower() and x.get("artist", "").lower() == artist.lower())
                ),
                -1,
            )
            if existing_idx >= 0:
                favs.pop(existing_idx)
            elif title:
                new_fav: dict[str, Any] = {
                    "id": fav_id,
                    "title": title,
                    "artist": artist,
                    "query": query_str,
                    "is_playlist": is_pl,
                    "thumb": thumb,
                    "service": svc,
                }
                if ma_item_id:
                    new_fav["ma_item_id"] = ma_item_id
                    new_fav["ma_provider"] = ma_provider or "library"
                if fav_uri:
                    new_fav["uri"] = fav_uri
                favs.insert(0, new_fav)
            await hass.async_add_executor_job(_save_favs, favs)

        ma_pls = await _get_ma_user_playlists()
        return web.json_response({
            "favorites": favs,
            "ma_connected": _get_mass_client() is not None,
            "ma_playlists": ma_pls,
        })

    # ------------------------------------------------------------------
    # 7. seek_cast — Native Music Assistant seek (single or multi-speaker)
    # ------------------------------------------------------------------
    if action == "seek_cast":
        req_eids = _parse_entity_ids(
            request.query.get("entity_id", "").strip(),
            request.query.get("entity_ids", "").strip(),
        )
        try:
            seek_sec = max(0.0, float(request.query.get("position", "0").strip()))
        except ValueError:
            seek_sec = 0.0
        if not req_eids:
            return web.json_response({"error": "Missing entity_id"}, status=400)
        mass = _get_mass_client()
        if mass is None:
            return web.json_response({"error": "Music Assistant is unavailable"}, status=503)
        domain_data = hass.data.setdefault(DOMAIN, {})
        active_tracks = domain_data.setdefault("active_tracks", {})
        target_eids, entity_id = await _resolve_target_selection(req_eids)
        resolved_targets: list[tuple[str, str, str]] = []
        for te in target_eids:
            mpid, meid = await _resolve_ma_player(te)
            if mpid:
                resolved_targets.append((te, mpid, meid))
        if not resolved_targets:
            return web.json_response({"error": "No active Music Assistant player to seek"}, status=404)
        cur_meta = active_tracks.get(entity_id) or active_tracks.get("_latest")
        dur = float((cur_meta or {}).get("duration") or 210.0)

        async def _seek_one(_ce: str, m_p: str, m_e: str) -> None:
            """Seek a single Music Assistant queue to ``seek_sec`` with HA service fallback.

            Args:
                _ce: Unused Cast entity ID slot from the resolved-target tuple.
                m_p: Music Assistant player/queue ID.
                m_e: Linked Music Assistant ``media_player`` entity ID for fallback.

            Returns:
                ``None``.
            """
            try:
                await mass.send_command("player_queues/seek", queue_id=m_p, position=int(seek_sec))
            except Exception:
                # Fall back to standard HA media_player.media_seek if direct MA WS command fails
                if m_e:
                    await hass.services.async_call(
                        "media_player",
                        "media_seek",
                        {"entity_id": m_e, "seek_position": seek_sec},
                        blocking=True,
                    )
                else:
                    raise

        if len(resolved_targets) == 1:
            try:
                await _seek_one(*resolved_targets[0])
            except Exception:
                return web.json_response({"error": "Failed to seek Music Assistant player"}, status=500)
        else:
            res_s = await asyncio.gather(*(_seek_one(*rt) for rt in resolved_targets), return_exceptions=True)
            if all(isinstance(r, Exception) for r in res_s):
                return web.json_response({"error": "Failed to seek Music Assistant player"}, status=500)

        # Re-anchor started_at across all affected target caches so progress bars stay accurate
        for te, _, _ in resolved_targets:
            cm = active_tracks.get(te)
            if isinstance(cm, dict):
                cm["seek_offset"] = 0.0
                cm["started_at"] = time.time() - seek_sec
                cm["updated_at"] = time.time()
        if isinstance(cur_meta, dict):
            cur_meta["seek_offset"] = 0.0
            cur_meta["started_at"] = time.time() - seek_sec
            cur_meta["updated_at"] = time.time()
        return web.json_response({
            "ok": True,
            "native_seek": True,
            "engine": "music_assistant",
            "entity_id": entity_id,
            "entity_ids": target_eids,
            "seek_offset": 0,
            "position": seek_sec,
            "duration": dur,
        })

    return web.json_response({"error": f"Unknown music action: {action}"}, status=400)
