"""Game Servers Hub domain module for Home Hub.

Orchestrates dedicated game server lifecycle (start/stop/restart/update/backup),
SteamCMD provisioning, journald logs, backup & mount health monitoring, Proxmox VE
host VM power management, and SteamCMD/Gemini catalog discovery against the
hardened LAN game-server agent (`connections/game_server.py`). Persists agent URL
overrides and per-game UI preferences in `.storage/games_hub.json`, registers
`home_hub.games_*` WebSocket services, and serves `action=games_hub`.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant, SupportsResponse

from . import env_config, secrets_config
from .connections import (
    game_server as agent_conn,
    gemini as gemini_conn,
    proxmox as proxmox_conn,
)
from .helpers.games_catalog import (
    CATALOG_CATEGORIES,
    search_hostable_games,
)
from .helpers.games_helpers import (
    VALID_GAME_ACTIONS,
    detect_port_conflict,
    find_next_free_port,
    is_valid_game_action,
    is_valid_game_id,
    is_valid_job_id,
    is_valid_world_id,
    normalize_games_status,
    sanitize_agent_url,
    validate_create_world_payload,
    validate_game_payload,
    validate_provision_payload,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _pooled_session,
    async_load_storage_json,
    async_save_storage_json,
)

# --- Persistent Storage & Proxmox VM Control ---

STORAGE_FILE = "games_hub.json"
VALID_VM_POWER_ACTIONS: tuple[str, ...] = ("start", "shutdown", "reboot")


async def _load_store(hass: HomeAssistant) -> dict[str, Any]:
    """Load persisted agent URL override and per-game display preferences from `.storage/games_hub.json`.

    Args:
        hass: Active Home Assistant instance for storage path resolution and executor I/O.

    Returns:
        Normalized dict with keys:
        - `agent_url`: Trimmed URL override string without trailing slash (or `""`).
        - `game_prefs`: Per-game display preference mapping (`dict[str, Any]`).
    """
    data = await async_load_storage_json(
        hass,
        STORAGE_FILE,
        lambda: {"agent_url": "", "game_prefs": {}},
    )
    if not isinstance(data, dict):
        data = {}
    prefs_raw = data.get("game_prefs")
    prefs = prefs_raw if isinstance(prefs_raw, dict) else {}
    return {
        "agent_url": str(data.get("agent_url") or "").strip().rstrip("/"),
        "game_prefs": prefs,
    }


async def _load_proxmox_cfg(hass: HomeAssistant) -> dict[str, str]:
    """Load Proxmox VE API credentials from `secrets.yaml` (preferring a dedicated games token).

    Args:
        hass: Active Home Assistant instance used to read `secrets.yaml` off the event loop.

    Returns:
        Dict with keys `url`, `token_id`, and `token_secret` ready for `proxmox_conn`.
    """
    sec = await hass.async_add_executor_job(lambda: secrets_config.load_secrets_sync(hass=hass))
    # Prefer scoped games-only Proxmox token when present, falling back to general PVE token
    tok_id = sec.get("proxmox_games_token_id") or sec.get("proxmox_token_id", "")
    tok_sec = sec.get("proxmox_games_token_secret") or sec.get("proxmox_token_secret", "")
    return {
        "url": proxmox_conn.DEFAULT_PROXMOX_URL,
        "token_id": str(tok_id or "").strip(),
        "token_secret": str(tok_sec or "").strip(),
    }


async def _resolve_proxmox_vm_meta(hass: HomeAssistant, *, force: bool = False) -> dict[str, Any]:
    """Fetch live Proxmox VM metadata and power-control permissions for `GAME_SERVER_PROXMOX_VMID`.

    Args:
        hass: Active Home Assistant instance for caching and pooled aiohttp access.
        force: When `True`, bypasses the 60s monotonic TTL cache in `hass.data[DOMAIN]`.

    Returns:
        Dict with keys `vmid`, `name`, `type`, `raw_type`, `status`, `node`, `maxcpu`,
        `maxmem_mb`, and `can_power_control` — or `{}` if unconfigured, unauthenticated,
        or unreachable.
    """
    vmid = int(env_config.GAME_SERVER_PROXMOX_VMID or 0)
    if vmid <= 0:
        return {}
    domain_data = hass.data.setdefault(DOMAIN, {})
    cache = domain_data.get("games_pve_vm_cache")
    now_m = time.monotonic()
    # Return cached VM metadata within the 60s monotonic TTL unless forced
    if (
        not force
        and isinstance(cache, dict)
        and cache.get("vmid") == vmid
        and (now_m - float(cache.get("ts") or 0.0)) < 60.0
    ):
        return dict(cache.get("meta") or {})

    pve_cfg = await _load_proxmox_cfg(hass)
    hdrs = proxmox_conn.get_proxmox_headers(pve_cfg)
    if not hdrs:
        return {}

    meta: dict[str, Any] = {}
    can_power = False
    try:
        async with _pooled_session(hass) as session:
            async def _fetch_vm() -> Any:
                """Query Proxmox `/cluster/resources?type=vm` for live guest runtime state.

                Returns:
                    Parsed JSON response dict on HTTP 200, or `None` otherwise.
                """
                async with session.get(
                    f"{pve_cfg['url']}/api2/json/cluster/resources?type=vm",
                    headers=hdrs,
                    timeout=aiohttp.ClientTimeout(total=3.0),
                    ssl=False,
                ) as resp:
                    if resp.status == 200:
                        return await resp.json(content_type=None)
                return None

            async def _fetch_perms() -> Any:
                """Query Proxmox `/access/permissions` for token privileges on `/vms/{vmid}`.

                Returns:
                    Parsed JSON response dict on HTTP 200, or `None` otherwise.
                """
                async with session.get(
                    f"{pve_cfg['url']}/api2/json/access/permissions?path=/vms/{vmid}",
                    headers=hdrs,
                    timeout=aiohttp.ClientTimeout(total=3.0),
                    ssl=False,
                ) as resp:
                    if resp.status == 200:
                        return await resp.json(content_type=None)
                return None

            # Query VM runtime status and token power permissions in parallel to minimize latency
            vm_body, perm_body = await asyncio.gather(_fetch_vm(), _fetch_perms(), return_exceptions=True)

            # Inspect token privileges to determine whether UI power controls should be enabled
            if isinstance(perm_body, dict):
                perm_data = perm_body.get("data") if isinstance(perm_body.get("data"), dict) else {}
                vm_perms = perm_data.get(f"/vms/{vmid}") if isinstance(perm_data.get(f"/vms/{vmid}"), dict) else {}
                can_power = bool(vm_perms.get("VM.PowerMgmt"))

            # Locate the configured VMID in the cluster resource list and normalize fields
            if isinstance(vm_body, dict):
                items = vm_body.get("data")
                for it in items if isinstance(items, list) else []:
                    if isinstance(it, dict) and int(it.get("vmid") or 0) == vmid:
                        raw_type = str(it.get("type") or "qemu").strip().lower()
                        meta = {
                            "vmid": vmid,
                            "name": str(it.get("name") or f"VM {vmid}"),
                            "type": raw_type.upper(),
                            "raw_type": raw_type,
                            "status": str(it.get("status") or "unknown").lower(),
                            "node": str(it.get("node") or "pve"),
                            "maxcpu": it.get("maxcpu"),
                            "maxmem_mb": int(round(float(it.get("maxmem") or 0) / (1024 ** 2))),
                            "can_power_control": can_power,
                        }
                        break
    except Exception as err:
        _LOGGER.debug("Proxmox VM %s lookup error: %s", vmid, err)

    domain_data["games_pve_vm_cache"] = {"vmid": vmid, "ts": now_m, "meta": meta}
    return dict(meta)


async def _trigger_proxmox_vm_power(hass: HomeAssistant, power_action: str) -> dict[str, Any]:
    """Trigger `start`, `shutdown`, or `reboot` on `GAME_SERVER_PROXMOX_VMID` via Proxmox VE API.

    Args:
        hass: Active Home Assistant instance.
        power_action: Desired VM power action (`"start"`, `"shutdown"`, or `"reboot"`).

    Returns:
        Result dict with `ok: bool`, `status: int` (HTTP status code), and either
        `vmid`, `name`, `power_action`, and `upid` on success or `error: str` on failure.

    Notes:
        - Invalidates `games_pve_vm_cache` and records a transient state marker in
          `hass.data[DOMAIN]["games_vm_transition"]` so UI polls display live progress.
    """
    act = str(power_action or "").strip().lower()
    if act not in VALID_VM_POWER_ACTIONS:
        return {"ok": False, "status": 400, "error": f"Invalid power_action (expected {', '.join(VALID_VM_POWER_ACTIONS)})"}

    # Force-refresh VM metadata to ensure accurate target Proxmox node and guest type (qemu/lxc)
    meta = await _resolve_proxmox_vm_meta(hass, force=True)
    vmid = int(meta.get("vmid") or env_config.GAME_SERVER_PROXMOX_VMID or 0)
    if vmid <= 0:
        return {"ok": False, "status": 400, "error": "GAME_SERVER_PROXMOX_VMID is not configured"}

    pve_cfg = await _load_proxmox_cfg(hass)
    if not proxmox_conn.get_proxmox_headers(pve_cfg):
        return {"ok": False, "status": 400, "error": "Proxmox API token is not configured in secrets.yaml"}

    node = str(meta.get("node") or "pve")
    raw_type = str(meta.get("raw_type") or "qemu")
    async with _pooled_session(hass) as session:
        res = await proxmox_conn.proxmox_guest_action(session, pve_cfg, node, raw_type, vmid, act)

    # Clear VM metadata cache so immediate status polls reflect the state change
    hass.data.setdefault(DOMAIN, {}).pop("games_pve_vm_cache", None)

    if not res.get("ok"):
        http_status = int(res.get("status") or 0)
        if http_status == 403:
            err_msg = (
                f"Proxmox API token lacks VM.PowerMgmt permission on /vms/{vmid}. "
                f"Grant VM.PowerMgmt on /vms/{vmid} in Proxmox VE to enable power control."
            )
            return {"ok": False, "status": 403, "error": err_msg}
        return {"ok": False, "status": 502, "error": str(res.get("error") or f"Proxmox HTTP {http_status}")}

    # Record transient power state so UI polls show progress before VM/agent reflects the change
    trans_map = {"shutdown": "shutting_down", "start": "starting", "reboot": "rebooting"}
    if act in trans_map:
        hass.data.setdefault(DOMAIN, {})["games_vm_transition"] = {
            "state": trans_map[act],
            "ts": time.time(),
        }

    return {
        "ok": True,
        "status": 200,
        "vmid": vmid,
        "name": str(meta.get("name") or f"VM {vmid}"),
        "power_action": act,
        "upid": (res.get("data") or {}).get("data") if isinstance(res.get("data"), dict) else None,
    }


# --- Request Parsing & Configuration/Game Mutations ---


def _apply_game_prefs(games_list: list[dict[str, Any]], prefs: dict[str, Any]) -> None:
    """Apply HA-stored per-game display preferences (e.g. `show_connect`) onto game dicts in place.

    Args:
        games_list: List of normalized game status dicts returned by the game-server agent.
        prefs: Mapping from game ID to stored preference dicts from `.storage/games_hub.json`.

    Returns:
        None. Mutates matching game entries in `games_list` in place.
    """
    for g in games_list:
        gid = str(g.get("id") or "")
        pref = prefs.get(gid)
        if isinstance(pref, dict) and "show_connect" in pref:
            g["show_connect"] = bool(pref["show_connect"])


async def _save_store(hass: HomeAssistant, store: dict[str, Any]) -> None:
    """Persist agent URL override and per-game preferences atomically to `.storage/games_hub.json`.

    Args:
        hass: Active Home Assistant instance.
        store: Store dict containing `agent_url` and `game_prefs`.

    Returns:
        None.
    """
    await async_save_storage_json(hass, STORAGE_FILE, store)


async def _read_request_payload(request: web.Request) -> dict[str, Any]:
    """Merge parameters from query string, optional JSON `data` query param, and POST JSON body.

    Args:
        request: Incoming aiohttp web request.

    Returns:
        Unified parameter dict where JSON `data` overrides query params and POST JSON body
        takes highest precedence.
    """
    out: dict[str, Any] = dict(request.query)
    # Support GET requests encoding structured payloads inside a `data` JSON query parameter
    raw_data = request.query.get("data")
    if raw_data:
        try:
            parsed = json.loads(raw_data)
            if isinstance(parsed, dict):
                out.update(parsed)
        except Exception:
            pass
    if request.method.upper() == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                out.update(body)
        except Exception:
            pass
    return out


async def _save_config_impl(hass: HomeAssistant, payload: dict[str, Any]) -> dict[str, Any]:
    """Update the game-server agent URL in storage and/or its API key in `secrets.yaml`, then probe health.

    Args:
        hass: Active Home Assistant instance.
        payload: Dict with optional `agent_url` (empty string resets override to `.env` default)
            and optional `api_key` (persisted into `secrets.yaml`).

    Returns:
        Dict with `ok: True`, `agent_url`, `api_key_configured`, and live `health` probe dict,
        or `{"ok": False, "error": str}` if `agent_url` fails sanitization.
    """
    store = await _load_store(hass)
    url_raw = str(payload.get("agent_url") or "").strip()
    api_key_raw = str(payload.get("api_key") or "").strip()

    # Validate and save custom agent URL, or clear override when explicitly emptied
    if url_raw:
        ok_u, clean_u, err_u = sanitize_agent_url(url_raw)
        if not ok_u:
            return {"ok": False, "error": err_u}
        store["agent_url"] = clean_u
        await _save_store(hass, store)
    elif "agent_url" in payload and url_raw == "":
        store["agent_url"] = ""
        await _save_store(hass, store)

    # Store API key strictly in secrets.yaml (never in .storage JSON)
    if api_key_raw:
        await hass.async_add_executor_job(
            lambda: secrets_config.upsert_secrets_sync(
                {agent_conn.SECRET_KEY_NAME: api_key_raw},
                hass=hass,
                section_comment="Game Server Control Agent",
            )
        )

    eff_url = store.get("agent_url") or env_config.GAME_SERVER_AGENT_URL
    health = await agent_conn.async_get_health(hass, url_override=eff_url)
    return {
        "ok": True,
        "agent_url": eff_url,
        "api_key_configured": health["api_key_configured"],
        "health": health,
    }


async def _save_game_impl(hass: HomeAssistant, payload: dict[str, Any]) -> dict[str, Any]:
    """Validate and upsert a game definition on the remote agent and persist local display prefs.

    Args:
        hass: Active Home Assistant instance.
        payload: Dict containing either a nested `game` dict or flat game configuration fields.

    Returns:
        Dict `{"ok": True, "game": saved}` on success, or `{"ok": False, "error": str}` on
        validation or remote agent failure.
    """
    store = await _load_store(hass)
    eff_url = store.get("agent_url") or env_config.GAME_SERVER_AGENT_URL
    game_raw = payload.get("game") if isinstance(payload.get("game"), dict) else payload
    valid, clean, v_err = validate_game_payload(game_raw)
    if not valid or clean is None:
        return {"ok": False, "error": v_err}
    ok, saved, err = await agent_conn.async_save_game(hass, clean, url_override=eff_url)
    if not ok:
        return {"ok": False, "error": err}
    # Persist HA-only display preference (`show_connect`) locally alongside the remote save
    prefs = dict(store.get("game_prefs") or {})
    prefs[clean["id"]] = {"show_connect": bool(clean.get("show_connect", False))}
    store["game_prefs"] = prefs
    await _save_store(hass, store)
    if isinstance(saved, dict):
        saved = {**saved, "show_connect": bool(clean.get("show_connect", False))}
    return {"ok": True, "game": saved}


async def _provision_game_impl(hass: HomeAssistant, payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a SteamCMD provisioning request, fail fast on port collisions, and enqueue the agent job.

    Args:
        hass: Active Home Assistant instance.
        payload: Provisioning payload validated by `validate_provision_payload`.

    Returns:
        Dict `{"ok": True, "job": job, "game": clean["game"]}` on success, or
        `{"ok": False, "error": str}` on validation failure, port conflict, or agent error.
    """
    store = await _load_store(hass)
    eff_url = store.get("agent_url") or env_config.GAME_SERVER_AGENT_URL
    valid, clean, v_err = validate_provision_payload(payload)
    if not valid or clean is None:
        return {"ok": False, "error": v_err}

    # Guard against colliding with an existing configured game's port (e.g., Dragonwilds on 7777)
    ok_st, cur_st, _err_st = await agent_conn.async_get_status(hass, url_override=eff_url)
    if ok_st and isinstance(cur_st, dict):
        conflict = detect_port_conflict(
            clean["game"]["port"],
            cur_st.get("games") or [],
            exclude_id=clean["game"]["id"],
        )
        if conflict is not None:
            return {
                "ok": False,
                "error": f"Port {conflict['port']} is already used by {conflict['name']}. Pick a different port (e.g. {conflict['port'] + 1}).",
            }

    ok, job, err = await agent_conn.async_provision_game(hass, clean, url_override=eff_url)
    if not ok:
        return {"ok": False, "error": err}

    # Default newly provisioned servers to showing connection info in the dashboard card
    prefs = dict(store.get("game_prefs") or {})
    prefs[clean["game"]["id"]] = {"show_connect": bool(clean["game"].get("show_connect", True))}
    store["game_prefs"] = prefs
    await _save_store(hass, store)
    return {"ok": True, "job": job, "game": clean["game"]}


async def _create_world_impl(hass: HomeAssistant, payload: dict[str, Any]) -> dict[str, Any]:
    """Validate and create a new custom seeded world on the remote game-server agent.

    Args:
        hass: Active Home Assistant instance.
        payload: World creation parameters validated by `validate_create_world_payload`.

    Returns:
        Dict merging `{"ok": True}` with the agent response on success, or
        `{"ok": False, "error": str}` on validation/agent failure.
    """
    store = await _load_store(hass)
    eff_url = store.get("agent_url") or env_config.GAME_SERVER_AGENT_URL
    valid, clean, v_err = validate_create_world_payload(payload)
    if not valid or clean is None:
        return {"ok": False, "error": v_err}
    ok, res_data, err = await agent_conn.async_create_world(hass, clean, url_override=eff_url)
    if not ok:
        return {"ok": False, "error": err}
    return {"ok": True, **(res_data or {})}


# --- WebSocket Service Registration ---


def _ensure_games_engine(hass: HomeAssistant) -> None:
    """Register Game Servers Hub WebSocket services once per service version (safe on `?reload=1`).

    Args:
        hass: Active Home Assistant instance for registering `home_hub.games_*` services
            with `SupportsResponse.OPTIONAL`.

    Returns:
        None. Tracks registration version in `hass.data[DOMAIN]["games_services_ver"]`.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get("games_services_ver") == 3:
        return

    async def _svc_save_config(call: Any) -> dict[str, Any]:
        """WebSocket service handler for `home_hub.games_save_config`.

        Args:
            call: Home Assistant ServiceCall containing `agent_url` and/or `api_key`.

        Returns:
            Result dict from `_save_config_impl`.
        """
        return await _save_config_impl(hass, dict(getattr(call, "data", {}) or {}))

    async def _svc_save_game(call: Any) -> dict[str, Any]:
        """WebSocket service handler for `home_hub.games_save_game`.

        Args:
            call: Home Assistant ServiceCall containing game configuration fields.

        Returns:
            Result dict from `_save_game_impl`.
        """
        return await _save_game_impl(hass, dict(getattr(call, "data", {}) or {}))

    async def _svc_provision_game(call: Any) -> dict[str, Any]:
        """WebSocket service handler for `home_hub.games_provision_game`.

        Args:
            call: Home Assistant ServiceCall containing SteamCMD provisioning parameters.

        Returns:
            Result dict from `_provision_game_impl`.
        """
        return await _provision_game_impl(hass, dict(getattr(call, "data", {}) or {}))

    async def _svc_create_world(call: Any) -> dict[str, Any]:
        """WebSocket service handler for `home_hub.games_create_world`.

        Args:
            call: Home Assistant ServiceCall containing custom world creation parameters.

        Returns:
            Result dict from `_create_world_impl`.
        """
        return await _create_world_impl(hass, dict(getattr(call, "data", {}) or {}))

    try:
        hass.services.async_register(
            DOMAIN,
            "games_save_config",
            _svc_save_config,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "games_save_game",
            _svc_save_game,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "games_provision_game",
            _svc_provision_game,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "games_create_world",
            _svc_create_world,
            supports_response=SupportsResponse.OPTIONAL,
        )
        domain_data["games_services_ver"] = 3
    except Exception as err:
        _LOGGER.debug("Failed registering games_hub services: %s", err)


# --- HTTP Action Dispatcher ---


async def handle_games_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP router for `/api/home_hub/status?action=games_hub&cmd=...`.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp web request with `cmd` (and command-specific params via
            query string, JSON `data` param, or POST JSON body). Supported commands:
            `health`, `catalog`, `status`, `vm_power`, `action`, `autostart`, `logs`,
            `job`, `save_game`, `provision_game`, `select_world`, `create_world`,
            `delete_game`, and `save_config`.

    Returns:
        JSON `web.Response` with command result payload and appropriate HTTP status code
        (`200`, `400`, `403`, or `502`).
    """
    _ensure_games_engine(hass)
    payload = await _read_request_payload(request)
    cmd = str(payload.get("cmd") or "status").strip().lower()
    store = await _load_store(hass)
    eff_url = store.get("agent_url") or env_config.GAME_SERVER_AGENT_URL

    # Lightweight agent reachability & API-key presence check
    if cmd == "health":
        health = await agent_conn.async_get_health(hass, url_override=eff_url)
        return web.json_response({"ok": True, "agent": health})

    # Local curated catalog search + optional live SteamCMD/Gemini online discovery
    if cmd == "catalog":
        q = str(payload.get("q") or "").strip()
        category = str(payload.get("category") or "All").strip()
        online_lookup = str(payload.get("online") or "").strip() == "1"
        results = search_hostable_games(q, category=category, limit=40)
        seen_app_ids = {str(r.get("steam_app_id") or "") for r in results if r.get("steam_app_id")}
        online_error = ""
        online_note = ""

        # If user typed a raw numeric Steam App ID directly, verify it live against api.steamcmd.net
        if q.isdigit() and q not in seen_app_ids:
            ok_s, item_s, err_s = await agent_conn.async_fetch_steamcmd_info(hass, q)
            if ok_s and item_s is not None:
                results.insert(0, item_s)
                seen_app_ids.add(q)
            elif err_s:
                online_error = err_s
        elif online_lookup and q:
            # Ask Gemini for candidate SteamCMD dedicated server App IDs, then verify EVERY ID live on api.steamcmd.net
            prompt = (
                f"Find up to 4 real, officially hostable dedicated game servers matching: {q!r}.\n"
                "Return ONLY valid JSON object with keys:\n"
                '{"results":[{"name":"Game Name","steam_app_id":"numeric SteamCMD dedicated server App ID","port":7777,"protocol":"UDP","notes":"brief Linux/Proton note"}],"note":"optional 1-sentence note if the game has no official dedicated server (e.g. peer-to-peer co-op only or requires community Docker/modded client)"}\n'
                "Use the DEDICATED SERVER SteamCMD App ID (not the client game ID unless they are identical). "
                "If a game does not have an official dedicated server, return an empty results array and explain briefly in note."
            )
            try:
                ai_data, ai_err = await gemini_conn.async_gemini_generate_json(
                    hass, prompt, max_output_tokens=600, timeout=15.0
                )
                ai_items: list[Any] = []
                if not ai_err and isinstance(ai_data, dict):
                    raw_res = ai_data.get("results")
                    if isinstance(raw_res, list):
                        ai_items = raw_res
                    online_note = str(ai_data.get("note") or "").strip()[:280]
                elif not ai_err and isinstance(ai_data, list):
                    ai_items = ai_data

                # Verify up to 4 AI-suggested App IDs concurrently against SteamCMD metadata
                if not ai_err and ai_items:
                    candidates = [
                        c for c in ai_items
                        if isinstance(c, dict)
                        and str(c.get("steam_app_id") or "").strip().isdigit()
                        and str(c.get("steam_app_id") or "").strip() not in seen_app_ids
                    ][:4]
                    if candidates:
                        verified_tasks = [
                            agent_conn.async_fetch_steamcmd_info(
                                hass,
                                str(c["steam_app_id"]).strip(),
                                port_hint=int(c.get("port") or 7777) if str(c.get("port") or "").isdigit() else 7777,
                                protocol_hint=str(c.get("protocol") or "UDP"),
                                notes_hint=str(c.get("notes") or "")[:140],
                            )
                            for c in candidates
                        ]
                        verified_list = await asyncio.gather(*verified_tasks, return_exceptions=True)
                        for vr in verified_list:
                            if isinstance(vr, tuple) and vr[0] and isinstance(vr[1], dict):
                                aid = str(vr[1].get("steam_app_id") or "")
                                if aid and aid not in seen_app_ids:
                                    seen_app_ids.add(aid)
                                    results.append(vr[1])
                elif ai_err:
                    online_error = str(ai_err)
            except Exception as err:
                online_error = f"Online lookup failed: {err}"

        online_searched = online_lookup or q.isdigit()
        if online_searched and not results and not online_error and not online_note:
            online_note = (
                f'No official SteamCMD dedicated server was found for "{q}". '
                "Some games only support in-game co-op hosting or community Docker/modded setups "
                "(uncheck Auto-Install below to register a custom server manually)."
            )

        # Annotate each catalog hit with conflict-free suggested ports against installed servers
        known_games = list(hass.data.get(DOMAIN, {}).get("games_last_known") or [])
        enriched_results: list[dict[str, Any]] = []
        for item in results:
            entry = dict(item)
            def_port = int(entry.get("port") or 0)
            entry["default_port"] = def_port
            if def_port > 0 and known_games:
                next_port = find_next_free_port(def_port, known_games, exclude_id=str(entry.get("id") or ""))
                entry["suggested_port"] = next_port
                conflict = detect_port_conflict(def_port, known_games, exclude_id=str(entry.get("id") or ""))
                entry["port_conflict"] = conflict["name"] if conflict else ""
            else:
                entry["suggested_port"] = def_port
                entry["port_conflict"] = ""
            enriched_results.append(entry)

        return web.json_response({
            "ok": True,
            "query": q,
            "category": category,
            "categories": list(CATALOG_CATEGORIES),
            "results": enriched_results,
            "online_searched": online_searched,
            "online_note": online_note,
            "online_error": online_error,
        })

    # Unified dashboard status combining Proxmox VM power state, agent health, and server telemetry
    if cmd == "status":
        domain_data = hass.data.setdefault(DOMAIN, {})
        trans_obj = domain_data.get("games_vm_transition")
        active_trans = ""
        trans_age = 0.0
        # Expire transient VM power transition banners after 180s
        if isinstance(trans_obj, dict):
            trans_age = time.time() - float(trans_obj.get("ts") or 0.0)
            if 0.0 <= trans_age <= 180.0:
                active_trans = str(trans_obj.get("state") or "")
            else:
                domain_data.pop("games_vm_transition", None)

        force_pve = str(payload.get("force") or "").strip() == "1" or bool(active_trans)
        pve_vm = await _resolve_proxmox_vm_meta(hass, force=force_pve)
        vm_stopped = str(pve_vm.get("status") or "").lower() == "stopped"
        if vm_stopped and active_trans != "starting":
            # Skip 5s TCP SYN timeout to a powered-off VM so status loads in ~50ms
            agent_cfg = await agent_conn.async_get_agent_config(hass, url_override=eff_url)
            health = {
                "online": False,
                "status_code": 0,
                "url": agent_cfg["url"],
                "host": agent_cfg["host"],
                "api_key_configured": agent_cfg["api_key_configured"],
                "hostname": "",
                "games_count": 0,
                "active_jobs": 0,
                "error": "",
            }
        else:
            health = await agent_conn.async_get_health(hass, url_override=eff_url)
        cfg_meta = {
            "agent_url": health["url"],
            "default_url": env_config.GAME_SERVER_AGENT_URL,
            "host": health["host"],
            "api_key_configured": health["api_key_configured"],
            "proxmox_vmid": env_config.GAME_SERVER_PROXMOX_VMID,
            "valid_actions": list(VALID_GAME_ACTIONS),
            "valid_vm_power_actions": list(VALID_VM_POWER_ACTIONS),
        }
        # Clear transient VM power state once observed reality catches up (reboot waits 15s for shutdown to begin)
        if active_trans == "shutting_down" and vm_stopped:
            domain_data.pop("games_vm_transition", None)
            active_trans = ""
        elif active_trans == "starting" and health["online"]:
            domain_data.pop("games_vm_transition", None)
            active_trans = ""
        elif active_trans == "rebooting" and health["online"] and trans_age > 15.0:
            domain_data.pop("games_vm_transition", None)
            active_trans = ""
        pve_vm_out = {**pve_vm, "transition": active_trans} if pve_vm else {}

        # Return normalized offline/unconfigured skeleton so the UI still renders VM power & config controls
        if not health["online"] or not health["api_key_configured"]:
            empty = normalize_games_status({}, default_host=health["host"])
            empty["host"]["proxmox_vm"] = pve_vm_out
            err_msg = ""
            if not health["online"]:
                err_msg = "" if (vm_stopped or active_trans) else health["error"]
            else:
                err_msg = "Agent is online — paste the Agent API Key in Config to connect."
            return web.json_response({
                "ok": True,
                "agent": health,
                "config": cfg_meta,
                **empty,
                "error": err_msg,
            })
        ok, status_data, err = await agent_conn.async_get_status(hass, url_override=eff_url)
        if not ok or status_data is None:
            empty = normalize_games_status({}, default_host=health["host"])
            empty["host"]["proxmox_vm"] = pve_vm_out
            return web.json_response({
                "ok": True,
                "agent": health,
                "config": cfg_meta,
                **empty,
                "error": err,
            })
        # Merge HA-local display prefs and cache latest server list for catalog port-conflict checks
        _apply_game_prefs(status_data.get("games") or [], store.get("game_prefs") or {})
        domain_data["games_last_known"] = list(status_data.get("games") or [])
        status_data["host"]["proxmox_vm"] = pve_vm_out
        return web.json_response({
            "ok": True,
            "agent": health,
            "config": cfg_meta,
            **status_data,
            "error": "",
        })

    # Host VM power control via Proxmox VE
    if cmd == "vm_power":
        power_action = str(payload.get("power_action") or payload.get("op") or "").strip().lower()
        res = await _trigger_proxmox_vm_power(hass, power_action)
        status_code = int(res.pop("status", 200 if res.get("ok") else 400))
        return web.json_response(res, status=status_code)

    # Trigger a per-game lifecycle action (start/stop/restart/update/backup)
    if cmd == "action":
        game_id = str(payload.get("game_id") or "").strip().lower()
        game_action = str(payload.get("game_action") or payload.get("op") or "").strip().lower()
        if not is_valid_game_id(game_id):
            return web.json_response({"ok": False, "error": "Invalid game_id"}, status=400)
        if not is_valid_game_action(game_action):
            return web.json_response(
                {"ok": False, "error": f"Invalid game_action (expected {', '.join(VALID_GAME_ACTIONS)})"},
                status=400,
            )
        ok, job, err = await agent_conn.async_trigger_action(
            hass, game_id, game_action, url_override=eff_url
        )
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, "job": job})

    # Toggle systemd boot autostart for a specific game server
    if cmd == "autostart":
        game_id = str(payload.get("game_id") or "").strip().lower()
        if not is_valid_game_id(game_id):
            return web.json_response({"ok": False, "error": "Invalid game_id"}, status=400)
        raw_enabled = payload.get("enabled")
        if isinstance(raw_enabled, bool):
            want_enabled = raw_enabled
        elif isinstance(raw_enabled, str) and raw_enabled.strip().lower() in ("1", "true", "yes", "on"):
            want_enabled = True
        elif isinstance(raw_enabled, str) and raw_enabled.strip().lower() in ("0", "false", "no", "off"):
            want_enabled = False
        else:
            return web.json_response({"ok": False, "error": "Invalid enabled value (expected true/false or 1/0)"}, status=400)
        ok, res_data, err = await agent_conn.async_set_autostart(
            hass, game_id, want_enabled, url_override=eff_url
        )
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, **(res_data or {})})

    # Fetch recent journald log lines for a configured game server
    if cmd == "logs":
        game_id = str(payload.get("game_id") or "").strip().lower()
        if not is_valid_game_id(game_id):
            return web.json_response({"ok": False, "error": "Invalid game_id"}, status=400)
        try:
            lines = int(payload.get("lines") or 120)
        except (TypeError, ValueError):
            lines = 120
        ok, log_data, err = await agent_conn.async_get_game_logs(
            hass, game_id, lines=lines, url_override=eff_url
        )
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, **(log_data or {})})

    # Poll asynchronous agent job status (provisioning, updates, backups)
    if cmd == "job":
        job_id = str(payload.get("job_id") or "").strip()
        if not is_valid_job_id(job_id):
            return web.json_response({"ok": False, "error": "Invalid job_id"}, status=400)
        ok, job, err = await agent_conn.async_get_job(hass, job_id, url_override=eff_url)
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, "job": job})

    if cmd == "save_game":
        res = await _save_game_impl(hass, payload)
        return web.json_response(res, status=200 if res.get("ok") else 400)

    if cmd == "provision_game":
        res = await _provision_game_impl(hass, payload)
        return web.json_response(res, status=200 if res.get("ok") else 400)

    # Switch the active world slot for multi-world game servers
    if cmd == "select_world":
        game_id = str(payload.get("game_id") or "").strip().lower()
        world_id = str(payload.get("world_id") or "").strip().lower()
        if not is_valid_game_id(game_id):
            return web.json_response({"ok": False, "error": "Invalid game_id"}, status=400)
        if not is_valid_world_id(world_id):
            return web.json_response({"ok": False, "error": "Invalid world_id"}, status=400)
        ok, res_data, err = await agent_conn.async_select_world(
            hass, game_id, world_id, url_override=eff_url
        )
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, **(res_data or {})})

    if cmd == "create_world":
        res = await _create_world_impl(hass, payload)
        return web.json_response(res, status=200 if res.get("ok") else 400)

    # Remove a registered game definition from the remote agent
    if cmd == "delete_game":
        game_id = str(payload.get("game_id") or "").strip().lower()
        if not is_valid_game_id(game_id):
            return web.json_response({"ok": False, "error": "Invalid game_id"}, status=400)
        ok, err = await agent_conn.async_delete_game(hass, game_id, url_override=eff_url)
        if not ok:
            return web.json_response({"ok": False, "error": err}, status=502)
        return web.json_response({"ok": True, "deleted": game_id})

    if cmd == "save_config":
        res = await _save_config_impl(hass, payload)
        return web.json_response(res, status=200 if res.get("ok") else 400)

    return web.json_response({"ok": False, "error": f"Unknown games_hub cmd: {cmd}"}, status=400)
