"""User & Access Administration domain module for Home Hub.

Provides the backend HTTP API (`action=admin_hub` with `cmd=my_access|status|
save_user|reset_user|apply_all|create_user|delete_user`), HA WebSocket services
(`home_hub.admin_save_user_access`, `home_hub.admin_reset_user_access`,
`home_hub.admin_apply_all`, `home_hub.admin_create_user`,
`home_hub.admin_delete_user`), persistent `.storage/user_access_hub.json`
management, and 3-layer enforcement across Lovelace view visibility allowlists,
per-user HA `frontend.user_data_<uid>` defaults, and live frontend `HubAccess`
hydration.
"""

from __future__ import annotations

import json
import os
from typing import Any

from aiohttp import web
from homeassistant.core import HomeAssistant, SupportsResponse

from .helpers.admin_helpers import (
    DASHBOARD_CATALOG,
    build_client_access_payload,
    build_effective_user_access,
    build_frontend_user_data_patch,
    collect_user_birthdays,
    compute_dashboard_visibility_map,
    get_preset_policy,
    normalize_user_policy,
    sanitize_user_id,
    serialize_dashboard_catalog,
    serialize_presets,
    utc_now_iso,
    validate_create_user_payload,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    async_load_storage_json,
    async_save_storage_json,
    save_storage_json_sync,
)

# --- Storage & Policy Persistence ---

STORAGE_FILE = "user_access_hub.json"


def _default_store() -> dict[str, Any]:
    """Return the initial empty schema for `user_access_hub.json`.

    Returns:
        Fresh store dictionary containing schema `version`, monotonic
        `policy_version`, and an empty `users` override map.
    """
    return {
        "version": 1,
        "policy_version": 1,
        "users": {},
    }


async def async_load_access_store(hass: HomeAssistant) -> dict[str, Any]:
    """Load and sanitize persisted per-user access overrides from storage.

    Reads `.storage/home_hub.user_access_hub.json` (with legacy fallback via
    `async_load_storage_json`), drops malformed user entries, and normalizes
    `policy_version` to at least 1.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Normalized store dict with keys `version`, `policy_version`, and
        `users` (`dict[user_id, policy_dict]`).
    """
    raw = await async_load_storage_json(hass, STORAGE_FILE, _default_store)
    if not isinstance(raw, dict):
        return _default_store()

    # Keep only sanitized user IDs whose persisted value is a dictionary
    users_raw = raw.get("users")
    users_clean: dict[str, dict[str, Any]] = {}
    if isinstance(users_raw, dict):
        for k, v in users_raw.items():
            uid = sanitize_user_id(k)
            if uid and isinstance(v, dict):
                users_clean[uid] = dict(v)

    # Guard against corrupt or non-numeric policy_version values
    try:
        pver = max(1, int(raw.get("policy_version") or 1))
    except (TypeError, ValueError):
        pver = 1
    return {
        "version": 1,
        "policy_version": pver,
        "users": users_clean,
    }


async def async_save_access_store(hass: HomeAssistant, store: dict[str, Any]) -> None:
    """Atomically persist per-user access overrides to storage.

    Args:
        hass: Active Home Assistant instance.
        store: Normalized store dictionary (`version`, `policy_version`, `users`).

    Returns:
        None. Writes `.storage/home_hub.user_access_hub.json` atomically.
    """
    await async_save_storage_json(hass, STORAGE_FILE, store)


async def async_get_configured_birthdays(hass: HomeAssistant) -> list[str]:
    """Return sorted unique ``MM-DD`` birthdays configured across Admin Hub users.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Sorted list of unique ``"MM-DD"`` birthday strings.
    """
    store = await async_load_access_store(hass)
    return collect_user_birthdays(store.get("users"))


# --- HA User Discovery & Role Resolution ---


def _read_auth_users_sync(storage_dir: str) -> list[dict[str, Any]]:
    """Fallback synchronous reader for `.storage/auth` when HA auth API is unavailable.

    Executed in HA's executor thread; filters out system-generated and inactive
    accounts and derives admin status from owner flag or `system-admin` group.

    Args:
        storage_dir: Absolute path to Home Assistant's `.storage` directory.

    Returns:
        List of active human user dicts with keys `id`, `name`, `is_admin`,
        `is_owner`, and `is_active`.
    """
    out: list[dict[str, Any]] = []
    auth_fp = os.path.join(storage_dir, "auth")
    if not os.path.isfile(auth_fp):
        return out
    try:
        with open(auth_fp, "r", encoding="utf-8-sig") as f:
            adata = json.load(f)
        for u in adata.get("data", {}).get("users", []):
            if not isinstance(u, dict):
                continue
            # Exclude internal integration accounts and disabled users
            if u.get("system_generated") or not u.get("is_active", True):
                continue
            uid = sanitize_user_id(u.get("id"))
            if not uid:
                continue
            group_ids = set(u.get("group_ids") or [])
            is_owner = bool(u.get("is_owner", False))
            is_admin = bool(is_owner or u.get("is_admin", False) or "system-admin" in group_ids)
            out.append(
                {
                    "id": uid,
                    "name": str(u.get("name") or "User").strip() or "User",
                    "is_admin": is_admin,
                    "is_owner": is_owner,
                    "is_active": True,
                }
            )
    except Exception as err:
        _LOGGER.debug("Fallback read .storage/auth error: %s", err)
    return out


async def async_discover_ha_users(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Discover all active human HA users enriched with linked `person.*` states.

    Queries `hass.auth.async_get_users()` first, falls back to reading
    `.storage/auth` in an executor if empty/unavailable, and merges matching
    `person.*` entity metadata (`person_entity_id`, `person_state`,
    `entity_picture`) by `user_id`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        List of user dictionaries containing `id`, `name`, `is_admin`,
        `is_owner`, `is_active`, `person_entity_id`, `person_state`, and
        `entity_picture`.
    """
    users_out: list[dict[str, Any]] = []
    # Primary path: query live HA auth manager
    try:
        raw_users = await hass.auth.async_get_users()
        for u in raw_users or []:
            if getattr(u, "system_generated", False) or not getattr(u, "is_active", True):
                continue
            uid = sanitize_user_id(getattr(u, "id", ""))
            if not uid:
                continue
            is_owner = bool(getattr(u, "is_owner", False))
            is_admin = bool(getattr(u, "is_admin", False) or is_owner)
            users_out.append(
                {
                    "id": uid,
                    "name": str(getattr(u, "name", "") or "User").strip() or "User",
                    "is_admin": is_admin,
                    "is_owner": is_owner,
                    "is_active": True,
                }
            )
    except Exception as err:
        _LOGGER.debug("hass.auth.async_get_users() failed, falling back to .storage/auth: %s", err)

    # Secondary fallback: read .storage/auth directly when live auth returned no users
    if not users_out:
        storage_dir = hass.config.path(".storage")
        users_out = await hass.async_add_executor_job(_read_auth_users_sync, storage_dir)

    # Enrich with linked person.* entity state & avatar if present
    person_by_uid: dict[str, dict[str, str]] = {}
    try:
        for st in hass.states.async_all("person"):
            attrs = getattr(st, "attributes", None) or {}
            p_uid = sanitize_user_id(attrs.get("user_id"))
            if p_uid:
                person_by_uid[p_uid] = {
                    "person_entity_id": str(getattr(st, "entity_id", "") or ""),
                    "person_state": str(getattr(st, "state", "") or ""),
                    "entity_picture": str(attrs.get("entity_picture") or ""),
                }
    except Exception:
        pass

    # Attach person metadata or empty defaults so downstream payload keys stay consistent
    for u in users_out:
        p_meta = person_by_uid.get(u["id"])
        if p_meta:
            u.update(p_meta)
        else:
            u.setdefault("person_entity_id", "")
            u.setdefault("person_state", "")
            u.setdefault("entity_picture", "")

    return users_out


async def async_is_admin_user(hass: HomeAssistant, user_id: str | None) -> bool:
    """Check whether `user_id` corresponds to an active HA admin or owner.

    Args:
        hass: Active Home Assistant instance.
        user_id: Candidate Home Assistant user ID (may be None or unsanitized).

    Returns:
        True if the user exists among active HA users and has admin or owner
        privileges; otherwise False.
    """
    uid = sanitize_user_id(user_id)
    if not uid:
        return False
    users = await async_discover_ha_users(hass)
    for u in users:
        if u["id"] == uid:
            return bool(u.get("is_admin") or u.get("is_owner"))
    return False


async def async_build_all_effective_users(
    hass: HomeAssistant,
    store: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Compute sorted effective access policies for all active HA users.

    Merges discovered HA users with persisted policy overrides from `store`
    (loading from `.storage` if omitted) and orders accounts by role priority
    (Owner -> Admin -> Kid Mode -> Standard/Restricted) then display name.

    Args:
        hass: Active Home Assistant instance.
        store: Optional pre-loaded access store dict to avoid redundant disk I/O.

    Returns:
        Tuple of `(cur_store, effective_users)` where `cur_store` is the active
        store dict and `effective_users` is the sorted list of effective user
        access dictionaries.
    """
    cur_store = store if isinstance(store, dict) else await async_load_access_store(hass)
    saved_map = cur_store.get("users") or {}
    ha_users = await async_discover_ha_users(hass)

    # Combine each live HA account with its optional saved policy override
    effective: list[dict[str, Any]] = []
    for u in ha_users:
        saved = saved_map.get(u["id"])
        effective.append(build_effective_user_access(u, saved))

    # Sort: Owner -> Admin -> Kid Mode -> Restricted -> Full Adult -> Name
    effective.sort(
        key=lambda x: (
            0 if x["is_owner"] else (1 if x["is_admin"] else (2 if x["policy"]["kid_mode"] else 3)),
            x["name"].lower(),
        )
    )
    return cur_store, effective


# --- 3-Layer Access Enforcement ---


def _apply_storage_patches_sync(
    storage_dir: str,
    vis_map: dict[str, list[dict[str, str]] | None],
    effective_users: list[dict[str, Any]],
) -> tuple[list[str], list[str]]:
    """Patch Lovelace view allowlists and per-user frontend defaults on disk.

    Executed synchronously in an executor thread. Performs two atomic `.storage`
    update passes:
    1. Updates `visible` allowlists across Lovelace storage JSON files matching
       `DASHBOARD_CATALOG`.
    2. Writes or cleans up `frontend.user_data_<uid>` sidebar/default-panel
       settings for restricted or custom-configured users.

    Args:
        storage_dir: Absolute path to Home Assistant's `.storage` directory.
        vis_map: Mapping of dashboard ID to either a Lovelace `visible` list
            (`[{"user": uid}, ...]`) or `None` (unrestricted / remove key).
        effective_users: List of effective user access dictionaries.

    Returns:
        Tuple of `(dashboards_updated, user_data_updated)` containing the
        storage keys and user IDs whose files were atomically rewritten.
    """
    dashboards_updated: list[str] = []
    user_data_updated: list[str] = []

    # Layer 1 (disk): enforce Lovelace view-level `visible` allowlists per dashboard file
    for dash in DASHBOARD_CATALOG:
        did = dash["id"]
        if did not in vis_map:
            continue
        target_vis = vis_map[did]
        for storage_key in dash["storage_keys"]:
            fp = os.path.join(storage_dir, storage_key)
            if not os.path.isfile(fp):
                continue
            try:
                with open(fp, "r", encoding="utf-8-sig") as f:
                    data = json.load(f)
                views = data.get("data", {}).get("config", {}).get("views", [])
                if not isinstance(views, list) or not views:
                    continue
                dirty = False
                for v in views:
                    if not isinstance(v, dict):
                        continue
                    # None removes the allowlist (visible to all); a list restricts view access to those user IDs
                    if target_vis is None:
                        if "visible" in v:
                            v.pop("visible", None)
                            dirty = True
                    elif v.get("visible") != target_vis:
                        v["visible"] = list(target_vis)
                        dirty = True
                if dirty:
                    save_storage_json_sync(fp, data)
                    dashboards_updated.append(storage_key)
            except Exception as err:
                _LOGGER.debug("Patch visibility storage %s error: %s", storage_key, err)

    # Layer 2 (disk): persist HA per-user frontend defaults for restricted/custom users,
    # and clean up stale sidebarHiddenPanels if a user was restored to full access.
    for u in effective_users:
        uid = u.get("user_id") or ""
        if not uid:
            continue
        pol = u.get("policy") or {}
        should_write = bool(pol.get("restricted") or u.get("is_custom"))
        ufp = os.path.join(storage_dir, f"frontend.user_data_{uid}")
        if not should_write and not os.path.isfile(ufp):
            continue
        try:
            if os.path.isfile(ufp):
                with open(ufp, "r", encoding="utf-8-sig") as f:
                    udata = json.load(f)
            else:
                udata = {
                    "version": 1,
                    "minor_version": 1,
                    "key": f"frontend.user_data_{uid}",
                    "data": {},
                }
            patch = build_frontend_user_data_patch(u)
            ud = udata.setdefault("data", {})
            core_d = ud.setdefault("core", {})
            dirty = False
            # Mirror keys into both data.core and top-level data to cover HA Core schema differences
            for k, val in patch.items():
                if core_d.get(k) != val:
                    core_d[k] = val
                    dirty = True
                if ud.get(k) != val:
                    ud[k] = val
                    dirty = True
            if dirty or not os.path.isfile(ufp):
                save_storage_json_sync(ufp, udata)
                user_data_updated.append(uid)
        except Exception as err:
            _LOGGER.debug("Patch frontend.user_data_%s error: %s", uid, err)

    return dashboards_updated, user_data_updated


async def async_enforce_user_access(
    hass: HomeAssistant,
    *,
    store: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Enforce all per-user dashboard visibility and frontend defaults live.

    Coordinates disk patches (`.storage/lovelace*` and `frontend.user_data_*`)
    and live in-memory Lovelace dashboard updates so policy changes apply
    immediately without restarting Home Assistant. Caches the resulting summary
    under `hass.data[DOMAIN]["user_access_summary"]`.

    Args:
        hass: Active Home Assistant instance.
        store: Optional pre-loaded access store dict.

    Returns:
        Enforcement summary dict with keys `ok`, `restricted_ids`, `kid_ids`,
        `allowed_viewer_ids`, `dashboards_updated`, `user_data_updated`,
        `policy_version`, and optional `error`.
    """
    summary: dict[str, Any] = {
        "ok": False,
        "restricted_ids": [],
        "kid_ids": [],
        "allowed_viewer_ids": [],
        "dashboards_updated": [],
        "user_data_updated": [],
        "policy_version": 1,
    }
    try:
        # Step 1: resolve effective policies and classify accounts for diagnostics
        cur_store, effective_users = await async_build_all_effective_users(hass, store=store)
        summary["policy_version"] = int(cur_store.get("policy_version") or 1)
        restricted_ids = sorted(
            u["user_id"] for u in effective_users if u["policy"].get("restricted")
        )
        kid_ids = sorted(
            u["user_id"] for u in effective_users if u["policy"].get("kid_mode")
        )
        unrestricted_ids = sorted(
            u["user_id"] for u in effective_users if not u["policy"].get("restricted")
        )
        summary["restricted_ids"] = restricted_ids
        summary["kid_ids"] = kid_ids
        summary["allowed_viewer_ids"] = unrestricted_ids

        # Step 2: derive per-dashboard view visibility allowlists and patch .storage files
        vis_map = compute_dashboard_visibility_map(effective_users)
        if not vis_map:
            return summary

        storage_dir = hass.config.path(".storage")
        changed_keys, changed_users = await hass.async_add_executor_job(
            _apply_storage_patches_sync, storage_dir, vis_map, effective_users
        )
        summary["dashboards_updated"] = changed_keys
        summary["user_data_updated"] = changed_users

        # Step 3: refresh in-memory Lovelace dashboards immediately so changes apply live without HA restart
        ll = hass.data.get("lovelace")
        dash_dict = getattr(ll, "dashboards", None) if ll else None
        if isinstance(dash_dict, dict):
            for dash in DASHBOARD_CATALOG:
                did = dash["id"]
                if did not in vis_map:
                    continue
                target_vis = vis_map[did]
                for ll_key in dash["lovelace_keys"]:
                    d_obj = dash_dict.get(ll_key)
                    if d_obj is None:
                        continue
                    try:
                        cur_cfg = await d_obj.async_load(True)
                        if isinstance(cur_cfg, dict) and isinstance(cur_cfg.get("views"), list):
                            dirty = False
                            for v in cur_cfg["views"]:
                                if not isinstance(v, dict):
                                    continue
                                if target_vis is None:
                                    if "visible" in v:
                                        v.pop("visible", None)
                                        dirty = True
                                elif v.get("visible") != target_vis:
                                    v["visible"] = list(target_vis)
                                    dirty = True
                            if dirty and hasattr(d_obj, "async_save"):
                                await d_obj.async_save(cur_cfg)
                    except Exception as mem_err:
                        _LOGGER.debug("Update live view visibility for %s error: %s", ll_key, mem_err)

        summary["ok"] = True
    except Exception as err:
        summary["error"] = repr(err)
        _LOGGER.debug("Enforce user access error: %s", err)

    # Publish latest enforcement summary for Admin Hub status inspection
    hass.data.setdefault(DOMAIN, {})["user_access_summary"] = summary
    return summary


# --- Policy CRUD & Client Hydration ---


async def async_save_user_policy(
    hass: HomeAssistant,
    payload: dict[str, Any],
    *,
    caller_user_id: str | None = None,
) -> dict[str, Any]:
    """Validate and save one user's access policy, then enforce across HA immediately.

    Persists the normalized override in `.storage/home_hub.user_access_hub.json`,
    bumps `policy_version`, and triggers `async_enforce_user_access`.

    Args:
        hass: Active Home Assistant instance.
        payload: Request payload containing `user_id`/`id` and policy fields
            (either nested under `policy` or at top level).
        caller_user_id: Optional HA user ID of the caller; when provided, admin
            privileges are enforced.

    Returns:
        Result dict with `ok`, `user`, `client_access`, `policy_version`, and
        `summary` on success, or `ok=False`, `error`, and HTTP `status` on failure.
    """
    # Enforce caller admin authorization when a caller identity is supplied
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to modify user access.", "status": 403}

    target_uid = sanitize_user_id(payload.get("user_id") or payload.get("id"))
    if not target_uid:
        return {"ok": False, "error": "Missing or invalid user_id.", "status": 400}

    ha_users = await async_discover_ha_users(hass)
    target_user = next((u for u in ha_users if u["id"] == target_uid), None)
    if target_user is None:
        return {"ok": False, "error": f"Unknown Home Assistant user: {target_uid}", "status": 404}

    # Normalize policy against target role (admins cannot be locked out) and stamp update time
    raw_policy = payload.get("policy") if isinstance(payload.get("policy"), dict) else payload
    is_admin = bool(target_user.get("is_admin") or target_user.get("is_owner"))
    norm = normalize_user_policy(raw_policy, is_admin=is_admin, default_kid=False)
    norm["updated_at"] = utc_now_iso()

    store = await async_load_access_store(hass)
    store["users"][target_uid] = norm
    store["policy_version"] = int(store.get("policy_version") or 1) + 1
    await async_save_access_store(hass, store)

    # Re-enforce across Lovelace storage, live dashboards, and frontend user_data
    summary = await async_enforce_user_access(hass, store=store)
    effective = build_effective_user_access(target_user, norm)
    return {
        "ok": True,
        "user": effective,
        "client_access": build_client_access_payload(effective, policy_version=store["policy_version"]),
        "policy_version": store["policy_version"],
        "summary": summary,
    }


async def async_reset_user_policy(
    hass: HomeAssistant,
    user_id: str,
    *,
    caller_user_id: str | None = None,
) -> dict[str, Any]:
    """Delete a user's custom override so they revert to their default role policy.

    Removes the user's entry from `.storage/home_hub.user_access_hub.json`,
    increments `policy_version`, and re-runs enforcement immediately.

    Args:
        hass: Active Home Assistant instance.
        user_id: Target Home Assistant user ID to reset.
        caller_user_id: Optional HA user ID of the caller; checked for admin role.

    Returns:
        Result dict with `ok`, `removed`, `user`, `client_access`,
        `policy_version`, and `summary` on success, or `ok=False`, `error`,
        and `status` on validation/auth failure.
    """
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to reset user access.", "status": 403}

    target_uid = sanitize_user_id(user_id)
    if not target_uid:
        return {"ok": False, "error": "Missing or invalid user_id.", "status": 400}

    ha_users = await async_discover_ha_users(hass)
    target_user = next((u for u in ha_users if u["id"] == target_uid), None)
    if target_user is None:
        return {"ok": False, "error": f"Unknown Home Assistant user: {target_uid}", "status": 404}

    # Drop persisted override, bump policy version, and re-apply defaults across HA
    store = await async_load_access_store(hass)
    removed = store["users"].pop(target_uid, None) is not None
    store["policy_version"] = int(store.get("policy_version") or 1) + 1
    await async_save_access_store(hass, store)

    summary = await async_enforce_user_access(hass, store=store)
    effective = build_effective_user_access(target_user, None)
    return {
        "ok": True,
        "removed": removed,
        "user": effective,
        "client_access": build_client_access_payload(effective, policy_version=store["policy_version"]),
        "policy_version": store["policy_version"],
        "summary": summary,
    }


async def async_get_client_access_for_user(
    hass: HomeAssistant,
    user_id: str,
) -> dict[str, Any]:
    """Resolve the active client access policy for a single user (`HubAccess`).

    Args:
        hass: Active Home Assistant instance.
        user_id: Requesting Home Assistant user ID.

    Returns:
        Dict with keys `ok`, `found` (bool), `policy_version` (int), and
        `access` (serialized client access payload or `None` if unknown).
    """
    uid = sanitize_user_id(user_id)
    store, effective_users = await async_build_all_effective_users(hass)
    pver = int(store.get("policy_version") or 1)
    if uid:
        for u in effective_users:
            if u["user_id"] == uid:
                return {
                    "ok": True,
                    "found": True,
                    "policy_version": pver,
                    "access": build_client_access_payload(u, policy_version=pver),
                }
    return {
        "ok": True,
        "found": False,
        "policy_version": pver,
        "access": None,
    }


# --- Native HA User & Person Lifecycle ---


async def _find_homeassistant_auth_provider(hass: HomeAssistant) -> Any:
    """Locate HA's built-in `homeassistant` username/password auth provider.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        The `homeassistant` auth provider instance if enabled, else `None`.
    """
    auth = getattr(hass, "auth", None)
    if auth is None:
        return None
    # Prefer direct lookup API when available on the HA auth manager
    if hasattr(auth, "async_get_auth_provider"):
        try:
            prov = auth.async_get_auth_provider("homeassistant", None)
            if prov is not None:
                return prov
        except Exception:
            pass
    # Fallback: scan registered auth_providers tuple/list by provider type
    for prov in getattr(auth, "auth_providers", None) or ():
        if getattr(prov, "type", "") == "homeassistant":
            return prov
    return None


def _find_person_collection(hass: HomeAssistant) -> Any:
    """Locate HA's live storage `person` collection for optional Person creation/cleanup.

    Probes `hass.data["person"]`, scans `hass.data` values for a person-like
    storage collection, and falls back to walking the `person/create` WebSocket
    handler's closure chain to remain resilient across HA Core refactors.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        The storage collection object exposing `async_create_item` and
        `async_items`, or `None` if unavailable.
    """
    # Strategy 1: inspect hass.data["person"] directly (tuple/list or single collection)
    raw_person = hass.data.get("person")
    if isinstance(raw_person, (tuple, list)):
        for item in raw_person:
            if hasattr(item, "async_create_item") and hasattr(item, "async_items"):
                return item
    elif raw_person is not None and hasattr(raw_person, "async_create_item") and hasattr(raw_person, "async_items"):
        return raw_person

    # Strategy 2: scan all hass.data entries for a person-named storage collection
    for dk, dv in list(hass.data.items()):
        dks = str(dk).lower()
        if hasattr(dv, "async_create_item") and hasattr(dv, "async_items"):
            if "person" in dks or "person" in type(dv).__name__.lower():
                return dv

    # Strategy 3: walk the person/create WS handler closure chain when HA Core changes internal hass.data keys
    ws_cmds = hass.data.get("websocket_api") or {}
    p_entry = ws_cmds.get("person/create")
    p_handler = p_entry[0] if isinstance(p_entry, tuple) and p_entry else p_entry
    if p_handler is not None:
        seen_objs: set[int] = set()
        stack: list[Any] = [p_handler]
        while stack:
            cur = stack.pop()
            if cur is None or id(cur) in seen_objs:
                continue
            seen_objs.add(id(cur))
            if hasattr(cur, "async_create_item") and hasattr(cur, "async_items"):
                return cur
            if hasattr(cur, "storage_collection") and hasattr(cur.storage_collection, "async_create_item"):
                return cur.storage_collection
            if hasattr(cur, "__self__") and cur.__self__ is not None:
                stack.append(cur.__self__)
            if hasattr(cur, "__wrapped__") and cur.__wrapped__ is not None:
                stack.append(cur.__wrapped__)
            for cell in getattr(cur, "__closure__", None) or ():
                try:
                    stack.append(cell.cell_contents)
                except ValueError:
                    pass
    return None


async def async_create_ha_user(
    hass: HomeAssistant,
    payload: dict[str, Any],
    *,
    caller_user_id: str | None = None,
) -> dict[str, Any]:
    """Create a new HA user, optional login credentials, Person entity, and access policy.

    Validates the payload, checks for duplicate usernames, creates the native
    Home Assistant account (rolling it back if credential linking fails),
    optionally provisions a linked `person.*` storage item, persists the initial
    policy to `.storage/home_hub.user_access_hub.json`, and enforces it live.

    Args:
        hass: Active Home Assistant instance.
        payload: Creation request dict validated by `validate_create_user_payload`.
        caller_user_id: Optional HA user ID of the caller; verified as admin.

    Returns:
        Result dict with `ok`, `user`, `username`, `person_created`,
        `person_error`, `policy_version`, and `summary` on success, or
        `ok=False`, `error`, and HTTP `status` on failure.
    """
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to create users.", "status": 403}

    valid, clean, v_err = validate_create_user_payload(payload)
    if not valid or clean is None:
        return {"ok": False, "error": v_err, "status": 400}

    auth = getattr(hass, "auth", None)
    if auth is None or not hasattr(auth, "async_create_user"):
        return {"ok": False, "error": "Home Assistant auth manager is unavailable.", "status": 500}

    # Pre-validate username/password auth provider availability and uniqueness before creating the user
    provider = None
    if clean["create_login"]:
        provider = await _find_homeassistant_auth_provider(hass)
        if provider is None:
            return {
                "ok": False,
                "error": "Home Assistant username/password auth provider is not enabled.",
                "status": 500,
            }
        if hasattr(provider, "async_initialize"):
            await provider.async_initialize()
        pdata = getattr(provider, "data", None)
        existing_users = getattr(pdata, "users", None) if pdata is not None else None
        if isinstance(existing_users, list):
            for entry in existing_users:
                if isinstance(entry, dict) and str(entry.get("username") or "").strip().lower() == clean["username"]:
                    return {
                        "ok": False,
                        "error": f"Username '{clean['username']}' is already in use.",
                        "status": 409,
                    }

    # Create the core HA auth user in the appropriate built-in permission group
    group_ids = ["system-admin"] if clean["is_admin"] else ["system-users"]
    created_user = None
    try:
        created_user = await auth.async_create_user(
            clean["name"],
            group_ids=group_ids,
            local_only=bool(clean["local_only"]),
        )
    except Exception as err:
        return {"ok": False, "error": f"Failed to create Home Assistant user: {err}", "status": 500}

    # Link username/password credentials via Home Assistant's native auth provider
    if clean["create_login"] and provider is not None:
        try:
            if hasattr(provider, "async_add_auth"):
                await provider.async_add_auth(clean["username"], clean["password"])
            else:
                pdata = getattr(provider, "data", None)
                if pdata is None or not hasattr(pdata, "add_auth"):
                    raise RuntimeError("Auth provider does not support adding credentials")
                await hass.async_add_executor_job(pdata.add_auth, clean["username"], clean["password"])
                if hasattr(pdata, "async_save"):
                    await pdata.async_save()

            creds = await provider.async_get_or_create_credentials({"username": clean["username"]})
            await auth.async_link_user(created_user, creds)
        except Exception as cred_err:
            # Roll back partial user creation so we never leave an orphaned user without credentials
            if hasattr(auth, "async_remove_user"):
                try:
                    await auth.async_remove_user(created_user)
                except Exception:
                    pass
            msg = str(cred_err)
            status_code = 409 if "already" in msg.lower() or "duplicate" in msg.lower() else 400
            return {"ok": False, "error": f"Failed to create login credentials: {msg}", "status": status_code}

    # Optionally create a linked person.* entity
    person_created = False
    person_error = ""
    if clean["create_person"]:
        person_col = _find_person_collection(hass)
        if person_col is not None:
            try:
                await person_col.async_create_item(
                    {
                        "name": clean["name"],
                        "user_id": str(created_user.id),
                        "device_trackers": [],
                    }
                )
                person_created = True
            except Exception as perr:
                person_error = str(perr)
                _LOGGER.debug("Create linked person for %s failed: %s", clean["name"], perr)

    # Persist initial access policy (explicit override or preset) & enforce across HA immediately
    base_policy = (
        dict(clean["policy"])
        if isinstance(clean.get("policy"), dict)
        else get_preset_policy(clean["preset"], is_admin=clean["is_admin"])
    )
    if clean["notes"]:
        base_policy["notes"] = clean["notes"]
    if clean.get("birthday"):
        base_policy["birthday"] = clean["birthday"]
    norm = normalize_user_policy(base_policy, is_admin=clean["is_admin"], default_kid=False)
    norm["updated_at"] = utc_now_iso()

    uid = str(created_user.id)
    store = await async_load_access_store(hass)
    store["users"][uid] = norm
    store["policy_version"] = int(store.get("policy_version") or 1) + 1
    await async_save_access_store(hass, store)

    summary = await async_enforce_user_access(hass, store=store)
    effective = build_effective_user_access(
        {
            "id": uid,
            "name": clean["name"],
            "is_admin": clean["is_admin"],
            "is_owner": False,
            "is_active": True,
        },
        norm,
    )
    return {
        "ok": True,
        "user": effective,
        "username": clean["username"],
        "person_created": person_created,
        "person_error": person_error,
        "policy_version": store["policy_version"],
        "summary": summary,
    }


async def async_delete_ha_user(
    hass: HomeAssistant,
    user_id: str,
    *,
    caller_user_id: str | None = None,
    delete_person: bool = False,
) -> dict[str, Any]:
    """Delete a non-owner Home Assistant user, its login credentials, and access override.

    Enforces admin caller checks, blocks self-deletion and deletion of the HA
    Owner account, cleans up linked username/password auth entries, optionally
    deletes linked `person.*` storage items, removes any saved access override,
    and re-enforces visibility rules.

    Args:
        hass: Active Home Assistant instance.
        user_id: Target Home Assistant user ID to remove.
        caller_user_id: Optional HA user ID of the caller; verified as admin and
            checked to prevent self-deletion.
        delete_person: When True, also delete any linked storage `person` item.

    Returns:
        Result dict with `ok`, `deleted_user_id`, `person_deleted`,
        `policy_version`, and `summary` on success, or `ok=False`, `error`,
        and HTTP `status` on failure.
    """
    # Authorization & safety guards (admin-only, non-empty target, no self-delete)
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to delete users.", "status": 403}

    target_uid = sanitize_user_id(user_id)
    if not target_uid:
        return {"ok": False, "error": "Missing or invalid user_id.", "status": 400}

    if caller_user_id is not None and sanitize_user_id(caller_user_id) == target_uid:
        return {"ok": False, "error": "You cannot delete your own active account.", "status": 400}

    auth = getattr(hass, "auth", None)
    if auth is None or not hasattr(auth, "async_remove_user"):
        return {"ok": False, "error": "Home Assistant auth manager is unavailable.", "status": 500}

    # Resolve the live HA User object (prefer direct lookup, fall back to full scan)
    ha_user_obj = None
    try:
        if hasattr(auth, "async_get_user"):
            ha_user_obj = await auth.async_get_user(target_uid)
        if ha_user_obj is None:
            for u in await auth.async_get_users():
                if str(getattr(u, "id", "")) == target_uid:
                    ha_user_obj = u
                    break
    except Exception:
        ha_user_obj = None

    if ha_user_obj is None:
        return {"ok": False, "error": f"Unknown Home Assistant user: {target_uid}", "status": 404}

    if getattr(ha_user_obj, "is_owner", False):
        return {"ok": False, "error": "The Home Assistant Owner account cannot be deleted.", "status": 403}

    # Remove linked homeassistant auth provider usernames cleanly before deleting the user
    provider = await _find_homeassistant_auth_provider(hass)
    if provider is not None:
        for cred in list(getattr(ha_user_obj, "credentials", None) or ()):
            if getattr(cred, "auth_provider_type", "") == "homeassistant":
                uname = str((getattr(cred, "data", None) or {}).get("username") or "").strip()
                if uname:
                    try:
                        if hasattr(provider, "async_remove_auth"):
                            await provider.async_remove_auth(uname)
                    except Exception as rem_err:
                        _LOGGER.debug("Remove auth username %s error: %s", uname, rem_err)

    try:
        await auth.async_remove_user(ha_user_obj)
    except Exception as err:
        return {"ok": False, "error": f"Failed to delete Home Assistant user: {err}", "status": 500}

    # Optionally delete any storage Person entity linked to the removed user
    person_deleted = False
    if delete_person:
        person_col = _find_person_collection(hass)
        if person_col is not None and hasattr(person_col, "async_delete_item"):
            try:
                for p_item in list(person_col.async_items()):
                    if isinstance(p_item, dict) and str(p_item.get("user_id") or "") == target_uid:
                        pid = str(p_item.get("id") or "")
                        if pid:
                            await person_col.async_delete_item(pid)
                            person_deleted = True
            except Exception as pd_err:
                _LOGGER.debug("Delete linked person for %s error: %s", target_uid, pd_err)

    # Remove stale policy override from store and re-sync dashboard visibility allowlists
    store = await async_load_access_store(hass)
    store["users"].pop(target_uid, None)
    store["policy_version"] = int(store.get("policy_version") or 1) + 1
    await async_save_access_store(hass, store)

    summary = await async_enforce_user_access(hass, store=store)
    return {
        "ok": True,
        "deleted_user_id": target_uid,
        "person_deleted": person_deleted,
        "policy_version": store["policy_version"],
        "summary": summary,
    }


# --- WebSocket Services & HTTP Action Dispatcher ---


def _ensure_admin_engine(hass: HomeAssistant) -> None:
    """Register Admin Hub WebSocket services once (idempotent across `?reload=1`).

    Registers `home_hub.admin_save_user_access`, `home_hub.admin_reset_user_access`,
    `home_hub.admin_apply_all`, `home_hub.admin_create_user`, and
    `home_hub.admin_delete_user` with `SupportsResponse.OPTIONAL`, gated by
    `hass.data[DOMAIN]["admin_services_ver"]`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    # Version guard avoids duplicate registration while allowing service upgrades on hot-reload
    if domain_data.get("admin_services_ver") == 2:
        return

    async def _svc_save_user_access(call: Any) -> dict[str, Any]:
        """Handle the `home_hub.admin_save_user_access` WebSocket service call.

        Args:
            call: Home Assistant `ServiceCall` with user policy fields in `call.data`.

        Returns:
            Result dict from `async_save_user_policy`.
        """
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        return await async_save_user_policy(
            hass,
            dict(getattr(call, "data", {}) or {}),
            caller_user_id=caller_uid,
        )

    async def _svc_reset_user_access(call: Any) -> dict[str, Any]:
        """Handle the `home_hub.admin_reset_user_access` WebSocket service call.

        Args:
            call: Home Assistant `ServiceCall` with `user_id`/`id` in `call.data`.

        Returns:
            Result dict from `async_reset_user_policy`.
        """
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        data = dict(getattr(call, "data", {}) or {})
        return await async_reset_user_policy(
            hass,
            str(data.get("user_id") or data.get("id") or ""),
            caller_user_id=caller_uid,
        )

    async def _svc_apply_all(call: Any) -> dict[str, Any]:
        """Handle the `home_hub.admin_apply_all` WebSocket service call.

        Verifies caller admin privileges (when context user is present) and
        re-enforces access rules across all dashboards and users.

        Args:
            call: Home Assistant `ServiceCall`.

        Returns:
            Dict with `ok` and enforcement `summary`, or `ok=False`, `error`,
            and `status=403` if unauthorized.
        """
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        if caller_uid is not None and not await async_is_admin_user(hass, caller_uid):
            return {"ok": False, "error": "Admin privileges required.", "status": 403}
        summary = await async_enforce_user_access(hass)
        return {"ok": bool(summary.get("ok")), "summary": summary}

    async def _svc_create_user(call: Any) -> dict[str, Any]:
        """Handle the `home_hub.admin_create_user` WebSocket service call.

        Args:
            call: Home Assistant `ServiceCall` containing new user fields in `call.data`.

        Returns:
            Result dict from `async_create_ha_user`.
        """
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        return await async_create_ha_user(
            hass,
            dict(getattr(call, "data", {}) or {}),
            caller_user_id=caller_uid,
        )

    async def _svc_delete_user(call: Any) -> dict[str, Any]:
        """Handle the `home_hub.admin_delete_user` WebSocket service call.

        Args:
            call: Home Assistant `ServiceCall` with `user_id`/`id` and optional
                `delete_person` flag in `call.data`.

        Returns:
            Result dict from `async_delete_ha_user`.
        """
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        data = dict(getattr(call, "data", {}) or {})
        return await async_delete_ha_user(
            hass,
            str(data.get("user_id") or data.get("id") or ""),
            caller_user_id=caller_uid,
            delete_person=bool(data.get("delete_person", False)),
        )

    try:
        hass.services.async_register(
            DOMAIN,
            "admin_save_user_access",
            _svc_save_user_access,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "admin_reset_user_access",
            _svc_reset_user_access,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "admin_apply_all",
            _svc_apply_all,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "admin_create_user",
            _svc_create_user,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "admin_delete_user",
            _svc_delete_user,
            supports_response=SupportsResponse.OPTIONAL,
        )
        domain_data["admin_services_ver"] = 2
    except Exception as err:
        _LOGGER.debug("Register admin_hub services error: %s", err)


async def _parse_request_payload(request: web.Request) -> dict[str, Any]:
    """Merge query parameters, optional POST JSON body, and JSON-encoded `data` param.

    Args:
        request: Incoming aiohttp HTTP request.

    Returns:
        Combined dictionary of request arguments, with POST body fields and
        decoded `data` JSON overriding query-string keys.
    """
    payload: dict[str, Any] = dict(request.query)
    # Merge JSON body on POST requests (ignored if body is absent or invalid JSON)
    if request.method.upper() == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                payload.update(body)
        except Exception:
            pass
    # Support legacy GET callers passing structured arguments via ?data={...}
    raw_data = payload.get("data")
    if isinstance(raw_data, str) and raw_data.strip().startswith("{"):
        try:
            parsed = json.loads(raw_data)
            if isinstance(parsed, dict):
                payload.update(parsed)
        except Exception:
            pass
    return payload


async def handle_admin_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Dispatch HTTP `action=admin_hub` commands for User & Access Administration.

    Ensures Admin Hub WebSocket services are registered, parses the request
    payload, and routes `cmd` across `my_access`, `status`, `save_user`,
    `reset_user`, `apply_all`, `create_user` (POST-only), and `delete_user`.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp HTTP request.

    Returns:
        aiohttp JSON response with command result and appropriate HTTP status code.
    """
    _ensure_admin_engine(hass)
    payload = await _parse_request_payload(request)
    cmd = str(payload.get("cmd") or "status").strip().lower()

    # Read-only commands: per-client hydration and full admin status snapshot
    if cmd == "my_access":
        uid = str(payload.get("user_id") or payload.get("uid") or "").strip()
        res = await async_get_client_access_for_user(hass, uid)
        return web.json_response(res)

    if cmd == "status":
        store, effective_users = await async_build_all_effective_users(hass)
        summary = hass.data.get(DOMAIN, {}).get("user_access_summary") or {}
        return web.json_response(
            {
                "ok": True,
                "policy_version": int(store.get("policy_version") or 1),
                "users": effective_users,
                "dashboards": serialize_dashboard_catalog(),
                "presets": serialize_presets(),
                "summary": summary,
            }
        )

    # Mutating commands optionally carry caller_user_id for admin privilege checks
    caller_uid = payload.get("caller_user_id")
    caller_check = str(caller_uid).strip() if caller_uid is not None else None

    if cmd == "save_user":
        res = await async_save_user_policy(hass, payload, caller_user_id=caller_check)
        status_code = int(res.pop("status", 200 if res.get("ok") else 400))
        return web.json_response(res, status=status_code)

    if cmd == "reset_user":
        uid = str(payload.get("user_id") or payload.get("id") or "")
        res = await async_reset_user_policy(hass, uid, caller_user_id=caller_check)
        status_code = int(res.pop("status", 200 if res.get("ok") else 400))
        return web.json_response(res, status=status_code)

    if cmd == "apply_all":
        if caller_check is not None and not await async_is_admin_user(hass, caller_check):
            return web.json_response({"ok": False, "error": "Admin privileges required."}, status=403)
        summary = await async_enforce_user_access(hass)
        return web.json_response({"ok": bool(summary.get("ok")), "summary": summary})

    if cmd == "create_user":
        # Reject GET so plaintext passwords never appear in URL query strings or access logs
        if request.method.upper() != "POST":
            return web.json_response(
                {"ok": False, "error": "create_user requires POST or WebSocket service."},
                status=405,
            )
        res = await async_create_ha_user(hass, payload, caller_user_id=caller_check)
        status_code = int(res.pop("status", 200 if res.get("ok") else 400))
        return web.json_response(res, status=status_code)

    if cmd == "delete_user":
        uid = str(payload.get("user_id") or payload.get("id") or "")
        del_person = str(payload.get("delete_person") or "").strip().lower() in ("1", "true", "yes")
        if isinstance(payload.get("delete_person"), bool):
            del_person = payload["delete_person"]
        res = await async_delete_ha_user(
            hass,
            uid,
            caller_user_id=caller_check,
            delete_person=del_person,
        )
        status_code = int(res.pop("status", 200 if res.get("ok") else 400))
        return web.json_response(res, status=status_code)

    return web.json_response({"ok": False, "error": f"Unknown admin_hub cmd: {cmd}"}, status=400)
