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
    """Return the initial empty schema for `user_access_hub.json`."""
    return {
        "version": 1,
        "policy_version": 1,
        "users": {},
    }


async def async_load_access_store(hass: HomeAssistant) -> dict[str, Any]:
    """Load persisted per-user access overrides from `.storage/user_access_hub.json`."""
    raw = await async_load_storage_json(hass, STORAGE_FILE, _default_store)
    if not isinstance(raw, dict):
        return _default_store()
    users_raw = raw.get("users")
    users_clean: dict[str, dict[str, Any]] = {}
    if isinstance(users_raw, dict):
        for k, v in users_raw.items():
            uid = sanitize_user_id(k)
            if uid and isinstance(v, dict):
                users_clean[uid] = dict(v)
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
    """Persist per-user access overrides to `.storage/user_access_hub.json`."""
    await async_save_storage_json(hass, STORAGE_FILE, store)


# --- HA User Discovery & Role Resolution ---


def _read_auth_users_sync(storage_dir: str) -> list[dict[str, Any]]:
    """Fallback reader for `.storage/auth` when `hass.auth.async_get_users()` is unavailable."""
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
    """Discover all active human HA users enriched with linked `person.*` states."""
    users_out: list[dict[str, Any]] = []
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
    """Return True if `user_id` corresponds to an active HA admin or owner."""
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
    """Load store + HA users and compute effective access policies sorted cleanly."""
    cur_store = store if isinstance(store, dict) else await async_load_access_store(hass)
    saved_map = cur_store.get("users") or {}
    ha_users = await async_discover_ha_users(hass)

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
    """Patch Lovelace view `visible` allowlists and per-user `frontend.user_data_<uid>` on disk."""
    dashboards_updated: list[str] = []
    user_data_updated: list[str] = []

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

    # Persist HA per-user frontend defaults for every restricted or custom-configured user,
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
    """Enforce all per-user dashboard visibility & frontend defaults live without HA restart."""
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

        vis_map = compute_dashboard_visibility_map(effective_users)
        if not vis_map:
            return summary

        storage_dir = hass.config.path(".storage")
        changed_keys, changed_users = await hass.async_add_executor_job(
            _apply_storage_patches_sync, storage_dir, vis_map, effective_users
        )
        summary["dashboards_updated"] = changed_keys
        summary["user_data_updated"] = changed_users

        # Refresh in-memory Lovelace dashboards immediately so changes apply live without HA restart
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

    hass.data.setdefault(DOMAIN, {})["user_access_summary"] = summary
    return summary


# --- Policy CRUD & Client Hydration ---


async def async_save_user_policy(
    hass: HomeAssistant,
    payload: dict[str, Any],
    *,
    caller_user_id: str | None = None,
) -> dict[str, Any]:
    """Validate and save one user's access policy, then enforce across HA immediately."""
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to modify user access.", "status": 403}

    target_uid = sanitize_user_id(payload.get("user_id") or payload.get("id"))
    if not target_uid:
        return {"ok": False, "error": "Missing or invalid user_id.", "status": 400}

    ha_users = await async_discover_ha_users(hass)
    target_user = next((u for u in ha_users if u["id"] == target_uid), None)
    if target_user is None:
        return {"ok": False, "error": f"Unknown Home Assistant user: {target_uid}", "status": 404}

    raw_policy = payload.get("policy") if isinstance(payload.get("policy"), dict) else payload
    is_admin = bool(target_user.get("is_admin") or target_user.get("is_owner"))
    norm = normalize_user_policy(raw_policy, is_admin=is_admin, default_kid=False)
    norm["updated_at"] = utc_now_iso()

    store = await async_load_access_store(hass)
    store["users"][target_uid] = norm
    store["policy_version"] = int(store.get("policy_version") or 1) + 1
    await async_save_access_store(hass, store)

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
    """Delete a user's custom override so they revert to their default role policy."""
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to reset user access.", "status": 403}

    target_uid = sanitize_user_id(user_id)
    if not target_uid:
        return {"ok": False, "error": "Missing or invalid user_id.", "status": 400}

    ha_users = await async_discover_ha_users(hass)
    target_user = next((u for u in ha_users if u["id"] == target_uid), None)
    if target_user is None:
        return {"ok": False, "error": f"Unknown Home Assistant user: {target_uid}", "status": 404}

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
    """Resolve the active client access policy for a single user (used by `HubAccess`)."""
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
    """Locate HA's built-in `homeassistant` username/password auth provider."""
    auth = getattr(hass, "auth", None)
    if auth is None:
        return None
    if hasattr(auth, "async_get_auth_provider"):
        try:
            prov = auth.async_get_auth_provider("homeassistant", None)
            if prov is not None:
                return prov
        except Exception:
            pass
    for prov in getattr(auth, "auth_providers", None) or ():
        if getattr(prov, "type", "") == "homeassistant":
            return prov
    return None


def _find_person_collection(hass: HomeAssistant) -> Any:
    """Locate HA's live storage `person` collection for optional Person creation/cleanup."""
    raw_person = hass.data.get("person")
    if isinstance(raw_person, (tuple, list)):
        for item in raw_person:
            if hasattr(item, "async_create_item") and hasattr(item, "async_items"):
                return item
    elif raw_person is not None and hasattr(raw_person, "async_create_item") and hasattr(raw_person, "async_items"):
        return raw_person

    for dk, dv in list(hass.data.items()):
        dks = str(dk).lower()
        if hasattr(dv, "async_create_item") and hasattr(dv, "async_items"):
            if "person" in dks or "person" in type(dv).__name__.lower():
                return dv

    # Fallback: walk the person/create WS handler closure chain when HA Core changes internal hass.data keys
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
    """Create a new Home Assistant user, optional login credentials, optional Person entity, and initial access policy."""
    if caller_user_id is not None and not await async_is_admin_user(hass, caller_user_id):
        return {"ok": False, "error": "Admin privileges required to create users.", "status": 403}

    valid, clean, v_err = validate_create_user_payload(payload)
    if not valid or clean is None:
        return {"ok": False, "error": v_err, "status": 400}

    auth = getattr(hass, "auth", None)
    if auth is None or not hasattr(auth, "async_create_user"):
        return {"ok": False, "error": "Home Assistant auth manager is unavailable.", "status": 500}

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

    # Persist initial access policy & enforce across HA immediately
    base_policy = (
        dict(clean["policy"])
        if isinstance(clean.get("policy"), dict)
        else get_preset_policy(clean["preset"], is_admin=clean["is_admin"])
    )
    if clean["notes"]:
        base_policy["notes"] = clean["notes"]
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
    """Delete a non-owner Home Assistant user, its login credentials, and access override."""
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

    # Remove linked homeassistant auth provider usernames cleanly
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
    """Register Admin Hub WebSocket services once (safe on ?reload=1)."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    # Version guard avoids duplicate registration while allowing service upgrades on hot-reload
    if domain_data.get("admin_services_ver") == 2:
        return

    async def _svc_save_user_access(call: Any) -> dict[str, Any]:
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        return await async_save_user_policy(
            hass,
            dict(getattr(call, "data", {}) or {}),
            caller_user_id=caller_uid,
        )

    async def _svc_reset_user_access(call: Any) -> dict[str, Any]:
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        data = dict(getattr(call, "data", {}) or {})
        return await async_reset_user_policy(
            hass,
            str(data.get("user_id") or data.get("id") or ""),
            caller_user_id=caller_uid,
        )

    async def _svc_apply_all(call: Any) -> dict[str, Any]:
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        if caller_uid is not None and not await async_is_admin_user(hass, caller_uid):
            return {"ok": False, "error": "Admin privileges required.", "status": 403}
        summary = await async_enforce_user_access(hass)
        return {"ok": bool(summary.get("ok")), "summary": summary}

    async def _svc_create_user(call: Any) -> dict[str, Any]:
        ctx = getattr(call, "context", None)
        caller_uid = getattr(ctx, "user_id", None) if ctx is not None else None
        return await async_create_ha_user(
            hass,
            dict(getattr(call, "data", {}) or {}),
            caller_user_id=caller_uid,
        )

    async def _svc_delete_user(call: Any) -> dict[str, Any]:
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
    """Merge query parameters, optional POST JSON body, and JSON-encoded `data` param."""
    payload: dict[str, Any] = dict(request.query)
    if request.method.upper() == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                payload.update(body)
        except Exception:
            pass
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
    """HTTP `action=admin_hub` handler."""
    _ensure_admin_engine(hass)
    payload = await _parse_request_payload(request)
    cmd = str(payload.get("cmd") or "status").strip().lower()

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
