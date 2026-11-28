"""Lovelace Dashboard & Frontend Resource orchestrator for Home Hub.

Syncs versioned JS bundles from `versions.json` into Home Assistant's global
`extra_modules` and `.storage/lovelace_resources`, provisions storage-mode
panel dashboards in `.storage/lovelace_dashboards` and `.storage/lovelace.*`
without colliding with HA's built-in calendar route, purges legacy dashboards,
and delegates per-user access enforcement (`action=apply_user_access`) to
`home_hub.admin`.
"""

from __future__ import annotations

import json
import os
from typing import Any

from homeassistant.core import HomeAssistant

from .shared import DOMAIN, _LOGGER, save_storage_json_sync

# --- Resource Manifest & Versioned URL Helpers ---

_DEFAULT_VERSIONS: dict[str, Any] = {
    "extra_modules": [
        {
            "id": "11223344556677889900aabbccddeeff",
            "file": "core/ha-modal-core.js",
            "url": "/local/hub/core/ha-modal-core.js",
            "v": 5,
        },
        {
            "id": "22334455667788990011bbccddeeff00",
            "file": "core/hub-core.js",
            "url": "/local/hub/core/hub-core.js",
            "v": 8,
        },
        {
            "id": "22334455667788990011aabbccddeeff",
            "file": "core/hub-api.js",
            "url": "/local/hub/core/hub-api.js",
            "v": 1,
        },
        {
            "id": "33445566778899001122ccddeeff0011",
            "file": "core/hub-weather.js",
            "url": "/local/hub/core/hub-weather.js",
            "v": 3,
        },
        {
            "id": "44556677889900112233ddeeff001122",
            "file": "core/hub-map.js",
            "url": "/local/hub/core/hub-map.js",
            "v": 1,
        },
        {
            "id": "55667788990011223344eeff00112233",
            "file": "core/hub-camera.js",
            "url": "/local/hub/core/hub-camera.js",
            "v": 1,
        },
        {
            "id": "6600112233445566778899aabbccddee",
            "file": "core/hub-appliances.js",
            "url": "/local/hub/core/hub-appliances.js",
            "v": 1,
        },
        {
            "id": "66f5e4d3c2b14a0987654321fedcba98",
            "file": "core/ha-seasonal-themes.js",
            "url": "/local/hub/core/ha-seasonal-themes.js",
            "v": 144,
        },
        {
            "id": "66f5e4d3c2b14a0987654321fedcba99",
            "file": "core/hub-sidebar.js",
            "url": "/local/hub/core/hub-sidebar.js",
            "v": 1,
        },
        {
            "id": "66f5e4d3c2b14a0987654321fedcba9a",
            "file": "core/hub-shell.js",
            "url": "/local/hub/core/hub-shell.js",
            "v": 1,
        },
        {
            "id": "66f5e4d3c2b14a0987654321fedcba9c",
            "file": "core/hub-privacy.js",
            "url": "/local/hub/core/hub-privacy.js",
            "v": 1,
        },
        {
            "id": "66f5e4d3c2b14a0987654321fedcba9b",
            "file": "core/hub-settings-ui.js",
            "url": "/local/hub/core/hub-settings-ui.js",
            "v": 1,
        },
        {
            "id": "77a8b9c0d1e2f30415263748596a7b8c",
            "file": "core/hub-assist.js",
            "url": "/local/hub/core/hub-assist.js",
            "v": 2,
        },
    ],
    "dashboards": [
        {
            "id": "aa11bb22cc3344dd55ee66ff77889900",
            "file": "dashboards/unified-home-overview.js",
            "url": "/local/hub/dashboards/unified-home-overview.js",
            "v": 34,
        },
        {
            "id": "88b7c6d5e4f34a2b9c8d7e6f5a4b3c2d",
            "file": "dashboards/unified-house-3d-map.js",
            "url": "/local/hub/dashboards/unified-house-3d-map.js",
            "v": 39,
        },
        {
            "id": "bb22cc33dd4455ee66ff77889900aabb",
            "file": "dashboards/unified-calendar-hub.js",
            "url": "/local/hub/dashboards/unified-calendar-hub.js",
            "v": 9,
        },
        {
            "id": "cc33dd44ee5566ff77889900aabbccdd",
            "file": "dashboards/unified-cameras-hub.js",
            "url": "/local/hub/dashboards/unified-cameras-hub.js",
            "v": 12,
        },
        {
            "id": "04aceb5d0cdc483c93ee630f2f5c72bc",
            "file": "dashboards/unified-cleaning-hub.js",
            "url": "/local/hub/dashboards/unified-cleaning-hub.js",
            "v": 33,
        },
        {
            "id": "13403a8959724f9aa26ed5c2cc916500",
            "file": "dashboards/unified-music-hub.js",
            "url": "/local/hub/dashboards/unified-music-hub.js",
            "v": 44,
        },
        {
            "id": "dd44ee55ff6677889900aabbccddeeff",
            "file": "dashboards/unified-network-hub.js",
            "url": "/local/hub/dashboards/unified-network-hub.js",
            "v": 21,
        },
        {
            "id": "cc41aba866954ab99f9d1bf3a7e71352",
            "file": "dashboards/unified-media-remote.js",
            "url": "/local/hub/dashboards/unified-media-remote.js",
            "v": 40,
        },
        {
            "id": "77a6b5c4d3e24f1a9b8c7d6e5f4a3b2c",
            "file": "dashboards/unified-school-hub.js",
            "url": "/local/hub/dashboards/unified-school-hub.js",
            "v": 54,
        },
        {
            "id": "98b7c6d5e4f34a2b8c1d0e9f8a7b6c5d",
            "file": "dashboards/unified-vehicle-hub.js",
            "url": "/local/hub/dashboards/unified-vehicle-hub.js",
            "v": 42,
        },
        {
            "id": "ee55ff6600112233445566778899aabb",
            "file": "dashboards/unified-shopping-hub.js",
            "url": "/local/hub/dashboards/unified-shopping-hub.js",
            "v": 28,
        },
        {
            "id": "a1b2c3d4e5f6478990123456789abcde",
            "file": "dashboards/unified-meals-hub.js",
            "url": "/local/hub/dashboards/unified-meals-hub.js",
            "v": 1,
        },
        {
            "id": "ff66aa77bb88cc99dd00ee11ff223344",
            "file": "dashboards/unified-security-hub.js",
            "url": "/local/hub/dashboards/unified-security-hub.js",
            "v": 19,
        },
        {
            "id": "aa99bb88cc77dd66ee55ff4400112233",
            "file": "dashboards/unified-games-hub.js",
            "url": "/local/hub/dashboards/unified-games-hub.js",
            "v": 16,
        },
        {
            "id": "bb88cc77dd66ee55ff44001122334455",
            "file": "dashboards/unified-admin-hub.js",
            "url": "/local/hub/dashboards/unified-admin-hub.js",
            "v": 7,
        },
    ],
    "assets": [
        "assets/three.min.js",
        "assets/hub-3d-primitives.js",
        "assets/watch-remote.html",
    ],
}


def load_versions() -> dict[str, Any]:
    """Read `versions.json` next to this module, falling back to built-in defaults.

    Returns:
        Dictionary with keys `extra_modules`, `dashboards`, and `assets`
        populated from `versions.json` when readable, or `_DEFAULT_VERSIONS`
        on missing/malformed files.
    """
    v_path = os.path.join(os.path.dirname(__file__), "versions.json")
    if os.path.isfile(v_path):
        try:
            with open(v_path, "r", encoding="utf-8-sig") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {
                    "extra_modules": data.get("extra_modules") or _DEFAULT_VERSIONS["extra_modules"],
                    "dashboards": data.get("dashboards") or _DEFAULT_VERSIONS["dashboards"],
                    "assets": data.get("assets") or _DEFAULT_VERSIONS["assets"],
                }
        except Exception as err:
            _LOGGER.debug("Failed loading versions.json (%s); using defaults", err)
    return _DEFAULT_VERSIONS


def _format_versioned_url(entry: dict[str, Any]) -> str:
    """Append a `?v=<ver>` cache-buster to a manifest entry's URL when absent.

    Args:
        entry: Single resource dict from `versions.json` containing `url` and
            optional `v` version token.

    Returns:
        Versioned URL string, or empty string if `url` is blank.
    """
    base_url = str(entry.get("url") or "").strip()
    ver = entry.get("v")
    if not base_url:
        return ""
    if ver is None or str(ver) == "" or "?v=" in base_url:
        return base_url
    return f"{base_url}?v={ver}"


def _url_filename(url: Any) -> str:
    """Extract the bare basename from a resource URL, stripping any query string.

    Args:
        url: Resource URL or path (may contain `?v=...` query parameters).

    Returns:
        Final path segment (filename) without query string.
    """
    return str(url or "").split("?", 1)[0].rsplit("/", 1)[-1]


def _entry_filename(entry: dict[str, Any]) -> str:
    """Return the canonical JS filename for a `versions.json` entry.

    Args:
        entry: Manifest entry dict with `url` and/or `file` keys.

    Returns:
        Bare filename derived from `url` (preferred) or `file`.
    """
    return _url_filename(entry.get("url") or entry.get("file") or "")


def get_all_resource_entries() -> list[dict[str, str]]:
    """Build a deduplicated list of all frontend module and dashboard resources.

    Flattens `extra_modules` followed by `dashboards` from `versions.json`,
    deduplicating by canonical filename so each bundle has one authoritative
    versioned URL.

    Returns:
        List of dicts each containing `id`, `filename`, and versioned `url`.
    """
    versions = load_versions()
    entries: list[dict[str, str]] = []
    seen: set[str] = set()
    # Preserve manifest ordering: global core modules first, then Lovelace dashboards
    for bucket in ("extra_modules", "dashboards"):
        for raw in versions.get(bucket) or []:
            if not isinstance(raw, dict):
                continue
            fname = _entry_filename(raw)
            v_url = _format_versioned_url(raw)
            rid = str(raw.get("id") or "").strip()
            if not fname or not v_url or fname in seen:
                continue
            seen.add(fname)
            entries.append({"id": rid, "filename": fname, "url": v_url})
    return entries


# --- Frontend Extra Modules & Lovelace Resource Sync ---


def _ensure_global_theme_extra_module(
    hass: HomeAssistant,
    theme_url: str | None = None,
    modal_url: str | None = None,
) -> dict[str, Any]:
    """Register all global `extra_modules` from `versions.json` with HA frontend.

    Prunes any stale `?v=` query versions for the same filename from
    `DATA_EXTRA_MODULE_URL` before calling `frontend.add_extra_js_url` so
    clients never load duplicate versions of a core module simultaneously.

    Args:
        hass: Active Home Assistant instance.
        theme_url: Optional override URL for `ha-seasonal-themes.js`.
        modal_url: Optional override URL for `ha-modal-core.js`.

    Returns:
        Diagnostic dict with keys `modules`, `url`, `modal_url`, `registered`,
        `removed`, plus optional `extra_module_urls` or `error`.
    """
    versions = load_versions()
    extra_entries = [e for e in (versions.get("extra_modules") or []) if isinstance(e, dict)]

    # Build ordered list of (filename, target_url), allowing explicit override params if passed
    targets: list[tuple[str, str]] = []
    for entry in extra_entries:
        fname = _entry_filename(entry)
        target_url = _format_versioned_url(entry)
        if fname == "ha-seasonal-themes.js" and theme_url:
            target_url = theme_url
        elif fname == "ha-modal-core.js" and modal_url:
            target_url = modal_url
        if fname and target_url:
            targets.append((fname, target_url))

    info: dict[str, Any] = {
        "modules": {fn: u for fn, u in targets},
        "url": next((u for fn, u in targets if fn == "ha-seasonal-themes.js"), theme_url or ""),
        "modal_url": next((u for fn, u in targets if fn == "ha-modal-core.js"), modal_url or ""),
        "registered": False,
        "removed": [],
    }
    try:
        from homeassistant.components.frontend import (
            DATA_EXTRA_MODULE_URL,
            add_extra_js_url,
        )

        mgr = hass.data.get(DATA_EXTRA_MODULE_URL)
        if mgr is not None and hasattr(mgr, "urls"):
            # Prune older ?v= query strings for the same filename so clients never load two versions at once
            for fname, target_url in targets:
                stale = [
                    u for u in list(mgr.urls)
                    if _url_filename(u) == fname and str(u) != target_url
                ]
                for old_u in stale:
                    try:
                        mgr.remove(old_u)
                        info["removed"].append(old_u)
                    except Exception:
                        pass

        # Register every target URL in manifest load order
        for _fname, target_url in targets:
            add_extra_js_url(hass, target_url)

        info["registered"] = True
        if mgr is not None and hasattr(mgr, "urls"):
            info["extra_module_urls"] = sorted(list(mgr.urls))
    except Exception as err:
        info["error"] = str(err)
    return info


async def _sync_all_lovelace_resources(hass: HomeAssistant) -> None:
    """Sync all `versions.json` bundles into `.storage/lovelace_resources` and live HA memory.

    Deduplicates entries sharing the same JS filename on disk, ensures every
    entry has `type="module"` and the latest `?v=` query parameter, and updates
    HA's live `lovelace.resources` collection so `?reload=1` takes effect
    without restarting Home Assistant.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    entries = get_all_resource_entries()
    storage_dir = hass.config.path(".storage")

    def _sync_storage_file() -> None:
        """Atomically update and deduplicate `.storage/lovelace_resources` in an executor.

        Returns:
            None. Writes the storage file only when at least one entry changed.
        """
        lr_file = os.path.join(storage_dir, "lovelace_resources")
        if not os.path.isfile(lr_file):
            return
        with open(lr_file, "r", encoding="utf-8-sig") as f:
            lr_data = json.load(f)
        r_items = lr_data.setdefault("data", {}).setdefault("items", [])
        changed = False
        for entry in entries:
            fname = entry["filename"]
            target_url = entry["url"]
            matched = False
            next_items: list[dict[str, Any]] = []
            # Keep the first matching resource item, update its URL/type, and drop duplicates
            for it in r_items:
                u_str = str(it.get("url", ""))
                if _url_filename(u_str) == fname:
                    if not matched:
                        matched = True
                        if u_str != target_url:
                            it["url"] = target_url
                            changed = True
                        if it.get("type") != "module":
                            it["type"] = "module"
                            changed = True
                        next_items.append(it)
                    else:
                        changed = True
                else:
                    next_items.append(it)
            r_items = next_items
            if not matched:
                r_items.append({
                    "id": entry["id"] or fname.replace(".", "_"),
                    "url": target_url,
                    "type": "module",
                })
                changed = True
        if changed:
            lr_data.setdefault("data", {})["items"] = r_items
            save_storage_json_sync(lr_file, lr_data)

    # Step 1: persist updated resource URLs to disk storage
    try:
        await hass.async_add_executor_job(_sync_storage_file)
    except Exception as err:
        _LOGGER.debug("Sync lovelace_resources storage error: %s", err)

    # Step 2: update live in-memory Lovelace resources so ?reload=1 takes effect without restarting HA
    ll = hass.data.get("lovelace")
    res_col = getattr(ll, "resources", None) if ll else None
    if res_col is None:
        return
    try:
        if hasattr(res_col, "async_load"):
            await res_col.async_load()
        cur_items = list(res_col.async_items()) if hasattr(res_col, "async_items") else []
        for entry in entries:
            fname = entry["filename"]
            target_url = entry["url"]
            matches = [it for it in cur_items if _url_filename(it.get("url", "")) == fname]
            if not matches:
                if hasattr(res_col, "async_create_item"):
                    await res_col.async_create_item({
                        "res_type": "module",
                        "url": target_url,
                    })
                elif hasattr(res_col, "data") and isinstance(res_col.data, dict):
                    rid = entry["id"] or fname.replace(".", "_")
                    res_col.data[rid] = {
                        "id": rid,
                        "url": target_url,
                        "type": "module",
                    }
            else:
                for it in matches:
                    if str(it.get("url", "")) != target_url and hasattr(res_col, "async_update_item"):
                        await res_col.async_update_item(it["id"], {"url": target_url})
    except Exception as re_err:
        _LOGGER.debug("Sync in-memory lovelace resources error: %s", re_err)


# --- Panel Dashboard Registration ---


def _make_panel_config(title: str, card_type: str) -> dict[str, Any]:
    """Build a single-view panel Lovelace config hosting one custom card.

    Args:
        title: View and dashboard display title.
        card_type: Lovelace card type string (e.g., `"custom:unified-cameras-hub"`).

    Returns:
        Lovelace configuration dict containing a single `panel` view with the
        requested card.
    """
    return {
        "title": title,
        "views": [
            {
                "title": title,
                "path": "default_view",
                "type": "panel",
                "cards": [
                    {
                        "type": card_type,
                    }
                ],
            }
        ],
    }


async def _ensure_standard_panel_dashboard(
    hass: HomeAssistant,
    *,
    dash_id: str,
    url_path: str,
    title: str,
    panel_title: str,
    icon: str,
    card_type: str,
    err_key: str,
    overwrite_storage_file: bool = True,
    always_save_panel: bool = True,
    only_register_panel_if_missing: bool = False,
    require_admin: bool = False,
) -> None:
    """Provision a storage-mode Lovelace panel dashboard in storage, memory, and sidebar.

    Upserts the dashboard entry in `.storage/lovelace_dashboards`, writes
    `.storage/lovelace.<dash_id>`, attaches/saves a live `LovelaceStorage`
    instance in `hass.data["lovelace"].dashboards`, and registers the built-in
    sidebar panel. Any exception is captured in `hass.data[DOMAIN][err_key]`.

    Args:
        hass: Active Home Assistant instance.
        dash_id: Storage identifier used in `lovelace.<dash_id>`.
        url_path: Frontend URL path (e.g., `"dashboard-cameras"`).
        title: Sidebar display title.
        panel_title: View title embedded inside the Lovelace panel config.
        icon: MDI icon identifier for the sidebar entry.
        card_type: Custom Lovelace card type string.
        err_key: Diagnostic key under `hass.data[DOMAIN]` for storing errors.
        overwrite_storage_file: When True, overwrite `.storage/lovelace.<dash_id>`
            even if it already exists on disk.
        always_save_panel: When True, unconditionally save the canonical panel
            config into live `LovelaceStorage`; when False, only save if the
            target card is missing.
        only_register_panel_if_missing: When True, skip frontend panel
            registration if `url_path` is already present in `frontend_panels`.
        require_admin: When True, restrict the sidebar panel to HA admins.

    Returns:
        None.
    """
    hass.data.setdefault(DOMAIN, {}).pop(err_key, None)
    try:
        from homeassistant.components import frontend
        from homeassistant.components.lovelace.dashboard import LovelaceStorage

        storage_dir = hass.config.path(".storage")
        dash_item = {
            "id": dash_id,
            "show_in_sidebar": True,
            "icon": icon,
            "title": title,
            "require_admin": bool(require_admin),
            "mode": "storage",
            "url_path": url_path,
        }
        panel_config = _make_panel_config(panel_title, card_type)

        def _write_storage() -> None:
            """Atomically upsert dashboard registry and view config JSON files on disk.

            Returns:
                None.
            """
            # Upsert dashboard metadata in .storage/lovelace_dashboards
            ld_file = os.path.join(storage_dir, "lovelace_dashboards")
            if os.path.isfile(ld_file):
                with open(ld_file, "r", encoding="utf-8-sig") as f:
                    ld_data = json.load(f)
                items = ld_data.setdefault("data", {}).setdefault("items", [])
                found = False
                for it in items:
                    if it.get("id") == dash_id or it.get("url_path") == url_path:
                        it["show_in_sidebar"] = True
                        it["icon"] = icon
                        it["title"] = title
                        it["require_admin"] = bool(require_admin)
                        found = True
                if not found:
                    items.append(dash_item)
                save_storage_json_sync(ld_file, ld_data)

            # Write per-dashboard Lovelace view config file when missing or overwrite is requested
            ds_file = os.path.join(storage_dir, f"lovelace.{dash_id}")
            if overwrite_storage_file or not os.path.isfile(ds_file):
                ds_payload = {
                    "version": 1,
                    "minor_version": 1,
                    "key": f"lovelace.{dash_id}",
                    "data": {"config": panel_config},
                }
                save_storage_json_sync(ds_file, ds_payload)

        # Step 1: persist dashboard metadata and view config to .storage
        await hass.async_add_executor_job(_write_storage)

        # Step 2: bind live LovelaceStorage object in hass.data["lovelace"].dashboards
        ll = hass.data.get("lovelace")
        dash_dict = getattr(ll, "dashboards", None) if ll else None
        if isinstance(dash_dict, dict):
            if url_path not in dash_dict or not isinstance(dash_dict[url_path], LovelaceStorage):
                dash_dict[url_path] = LovelaceStorage(hass, dash_item)
            d_obj = dash_dict[url_path]
            # When always_save_panel is False, preserve user customizations unless the target card is missing
            need_save = always_save_panel
            if not need_save:
                try:
                    cur_cfg = await d_obj.async_load(False)
                    card_tag = card_type.replace("custom:", "")
                    if not isinstance(cur_cfg, dict) or card_tag not in json.dumps(cur_cfg):
                        need_save = True
                except BaseException:
                    need_save = True
            if need_save:
                try:
                    await d_obj.async_save(panel_config)
                except BaseException as se:
                    _LOGGER.debug("Save %s panel config error: %s", dash_id, se)

        # Step 3: register (or update) the frontend sidebar panel
        panels = hass.data.get("frontend_panels", {})
        if not only_register_panel_if_missing or not isinstance(panels, dict) or url_path not in panels:
            frontend.async_register_built_in_panel(
                hass,
                "lovelace",
                frontend_url_path=url_path,
                require_admin=bool(require_admin),
                sidebar_title=title,
                sidebar_icon=icon,
                config={"mode": "storage"},
                update=True,
            )
    except Exception as err:
        hass.data.setdefault(DOMAIN, {})[err_key] = repr(err)
        _LOGGER.debug("Ensure %s dashboard error: %s", dash_id, err)


async def _ensure_vehicle_dashboard(hass: HomeAssistant) -> None:
    """Provision the Vehicles dashboard (`/dashboard-vehicles`) hosting `unified-vehicle-hub`.

    Preserves existing storage customizations when the vehicle card is already present.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_vehicles",
        url_path="dashboard-vehicles",
        title="Vehicles",
        panel_title="Vehicles",
        icon="mdi:car-electric",
        card_type="custom:unified-vehicle-hub",
        err_key="veh_dash_err",
        overwrite_storage_file=False,
        always_save_panel=False,
    )


async def _ensure_school_dashboard(hass: HomeAssistant) -> None:
    """Provision the School dashboard (`/dashboard-school`) hosting `unified-school-hub`.

    Preserves existing storage customizations when the school card is already present.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_school",
        url_path="dashboard-school",
        title="School",
        panel_title="School",
        icon="mdi:bus-school",
        card_type="custom:unified-school-hub",
        err_key="sch_dash_err",
        overwrite_storage_file=False,
        always_save_panel=False,
    )


async def _ensure_house_map_dashboard(hass: HomeAssistant) -> None:
    """Provision the 3D House Map dashboard (`/map`) hosting `unified-house-3d-map`.

    Only registers the frontend panel if `/map` is not already registered, so
    HA's built-in panel table is not disturbed unnecessarily.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="map",
        url_path="map",
        title="3D Map",
        panel_title="3D House Map",
        icon="mdi:floor-plan",
        card_type="custom:unified-house-3d-map",
        err_key="map_dash_err",
        overwrite_storage_file=True,
        always_save_panel=False,
        only_register_panel_if_missing=True,
    )


async def _ensure_cameras_dashboard(hass: HomeAssistant) -> None:
    """Provision the Cameras dashboard (`/dashboard-cameras`) hosting `unified-cameras-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_cameras",
        url_path="dashboard-cameras",
        title="Cameras",
        panel_title="Cameras",
        icon="mdi:cctv",
        card_type="custom:unified-cameras-hub",
        err_key="cams_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_network_dashboard(hass: HomeAssistant) -> None:
    """Provision the Network dashboard (`/dashboard-network`) hosting `unified-network-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_network",
        url_path="dashboard-network",
        title="Network",
        panel_title="Network",
        icon="mdi:lan",
        card_type="custom:unified-network-hub",
        err_key="net_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_shopping_dashboard(hass: HomeAssistant) -> None:
    """Provision the Shopping dashboard (`/dashboard-shopping`) hosting `unified-shopping-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_shopping",
        url_path="dashboard-shopping",
        title="Shopping",
        panel_title="Shopping",
        icon="mdi:cart",
        card_type="custom:unified-shopping-hub",
        err_key="shop_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_meals_dashboard(hass: HomeAssistant) -> None:
    """Provision the Meals dashboard (`/dashboard-meals`) hosting `unified-meals-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_meals",
        url_path="dashboard-meals",
        title="Meals",
        panel_title="Meal Planning",
        icon="mdi:book-open-variant",
        card_type="custom:unified-meals-hub",
        err_key="meals_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_security_dashboard(hass: HomeAssistant) -> None:
    """Provision the Security dashboard (`/dashboard-security`) hosting `unified-security-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_security",
        url_path="dashboard-security",
        title="Security",
        panel_title="Security",
        icon="mdi:shield-search",
        card_type="custom:unified-security-hub",
        err_key="sec_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_games_dashboard(hass: HomeAssistant) -> None:
    """Provision the Game Servers dashboard (`/dashboard-games`) hosting `unified-games-hub`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_games",
        url_path="dashboard-games",
        title="Game Servers",
        panel_title="Game Servers",
        icon="mdi:gamepad-variant",
        card_type="custom:unified-games-hub",
        err_key="games_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
    )


async def _ensure_admin_dashboard(hass: HomeAssistant) -> None:
    """Provision the admin-only User & Access Admin dashboard (`/dashboard-admin`).

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    await _ensure_standard_panel_dashboard(
        hass,
        dash_id="dashboard_admin",
        url_path="dashboard-admin",
        title="Admin",
        panel_title="User & Access Admin",
        icon="mdi:shield-account",
        card_type="custom:unified-admin-hub",
        err_key="admin_dash_err",
        overwrite_storage_file=True,
        always_save_panel=True,
        require_admin=True,
    )


# --- Specialized Overview & Calendar Dashboards ---


async def _ensure_overview_dashboard(hass: HomeAssistant) -> None:
    """Bind the Overview dashboard (`/lovelace` and `/home`) to `unified-home-overview`.

    Removes any stray duplicate `"lovelace"` entry from `lovelace_dashboards`,
    writes both `.storage/lovelace` and `.storage/lovelace.home`, updates live
    `LovelaceStorage` objects for keys `None` and `"home"`, and registers the
    sidebar (`lovelace`) and hidden alias (`home`) panels. Errors are recorded
    under `hass.data[DOMAIN]["overview_dash_err"]`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    hass.data.setdefault(DOMAIN, {}).pop("overview_dash_err", None)
    try:
        from homeassistant.components import frontend
        from homeassistant.components.lovelace.dashboard import LovelaceStorage

        storage_dir = hass.config.path(".storage")
        home_dash_item = {
            "id": "home",
            "show_in_sidebar": False,
            "icon": "mdi:view-dashboard",
            "title": "Overview",
            "require_admin": False,
            "mode": "storage",
            "url_path": "home",
        }
        overview_panel_config = _make_panel_config("Overview", "custom:unified-home-overview")

        def _write_overview_storage() -> None:
            """Clean duplicate `lovelace` entries and write Overview storage files on disk.

            Returns:
                None.
            """
            # HA manages the default Overview under key None; strip any duplicate "lovelace" dashboard entry
            ld_file = os.path.join(storage_dir, "lovelace_dashboards")
            if os.path.isfile(ld_file):
                try:
                    with open(ld_file, "r", encoding="utf-8-sig") as f:
                        ld_data = json.load(f)
                    items = ld_data.setdefault("data", {}).setdefault("items", [])
                    cleaned = [
                        it for it in items
                        if not (it.get("id") == "lovelace" or it.get("url_path") == "lovelace")
                    ]
                    if len(cleaned) != len(items):
                        ld_data["data"]["items"] = cleaned
                        save_storage_json_sync(ld_file, ld_data)
                except Exception:
                    pass
            dup_ll = os.path.join(storage_dir, "lovelace.lovelace")
            if os.path.isfile(dup_ll):
                try:
                    os.remove(dup_ll)
                except Exception:
                    pass

            # Keep both default Overview (.storage/lovelace) and /home alias in sync
            for key_name in ("lovelace", "lovelace.home"):
                ds_file = os.path.join(storage_dir, key_name)
                ds_payload = {
                    "version": 1,
                    "minor_version": 1,
                    "key": key_name,
                    "data": {"config": overview_panel_config},
                }
                save_storage_json_sync(ds_file, ds_payload)

        # Step 1: persist cleaned dashboard registry and Overview storage files
        await hass.async_add_executor_job(_write_overview_storage)

        # Step 2: push Overview config into live LovelaceStorage objects (None and "home")
        ll = hass.data.get("lovelace")
        dash_dict = getattr(ll, "dashboards", None) if ll else None
        if isinstance(dash_dict, dict):
            if None not in dash_dict:
                dash_dict[None] = LovelaceStorage(hass, None)
            try:
                await dash_dict[None].async_save(overview_panel_config)
            except BaseException as se:
                _LOGGER.debug("Save overview (None) panel config error: %s", se)

            if "home" not in dash_dict or not isinstance(dash_dict["home"], LovelaceStorage):
                dash_dict["home"] = LovelaceStorage(hass, home_dash_item)
            try:
                await dash_dict["home"].async_save(overview_panel_config)
            except BaseException as se:
                _LOGGER.debug("Save overview (home) panel config error: %s", se)

        # Step 3: register visible /lovelace panel and hidden /home alias
        frontend.async_register_built_in_panel(
            hass,
            "lovelace",
            frontend_url_path="lovelace",
            require_admin=False,
            sidebar_title="Overview",
            sidebar_icon="mdi:view-dashboard",
            config={"mode": "storage"},
            update=True,
        )
        frontend.async_register_built_in_panel(
            hass,
            "lovelace",
            frontend_url_path="home",
            require_admin=False,
            sidebar_title=None,
            sidebar_icon=None,
            config={"mode": "storage"},
            update=True,
        )
    except Exception as err:
        hass.data.setdefault(DOMAIN, {})["overview_dash_err"] = repr(err)
        _LOGGER.debug("Ensure overview dashboard error: %s", err)


async def _ensure_calendar_dashboard(hass: HomeAssistant) -> None:
    """Bind the Calendar sidebar dashboard (`/dashboard-calendar`) safely.

    Strips any conflicting legacy entry that collides with HA's built-in
    calendar route, writes `.storage/lovelace.dashboard_calendar`, removes any
    duplicate built-in calendar sidebar panel, saves the live Lovelace config,
    and registers `/dashboard-calendar`. Errors are stored under
    `hass.data[DOMAIN]["cal_dash_err"]`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    hass.data.setdefault(DOMAIN, {}).pop("cal_dash_err", None)
    try:
        from homeassistant.components import frontend
        from homeassistant.components.lovelace.dashboard import LovelaceStorage

        storage_dir = hass.config.path(".storage")
        dash_id = "dashboard_calendar"
        url_path = "dashboard-calendar"
        dash_item = {
            "id": dash_id,
            "show_in_sidebar": True,
            "icon": "mdi:calendar",
            "title": "Calendar",
            "require_admin": False,
            "mode": "storage",
            "url_path": url_path,
        }
        cal_panel_config = _make_panel_config("Calendar", "custom:unified-calendar-hub")

        def _write_cal_storage() -> None:
            """Update `lovelace_dashboards` and write `.storage/lovelace.dashboard_calendar`.

            Also deletes any obsolete `.storage/lovelace.calendar` file to
            prevent route conflicts on HA startup.

            Returns:
                None.
            """
            # Purge any conflicting legacy entry and upsert the safe dashboard-calendar route
            ld_file = os.path.join(storage_dir, "lovelace_dashboards")
            if os.path.isfile(ld_file):
                with open(ld_file, "r", encoding="utf-8-sig") as f:
                    ld_data = json.load(f)
                items = ld_data.setdefault("data", {}).setdefault("items", [])
                items = [
                    it for it in items
                    if not (it.get("id") == "calendar" or it.get("url_path") == "calendar")
                ]
                found_dash = False
                for it in items:
                    if it.get("id") == dash_id or it.get("url_path") == url_path:
                        it["id"] = dash_id
                        it["url_path"] = url_path
                        it["show_in_sidebar"] = True
                        it["icon"] = "mdi:calendar"
                        it["title"] = "Calendar"
                        it["require_admin"] = False
                        found_dash = True
                if not found_dash:
                    items.append(dash_item)
                ld_data["data"]["items"] = items
                save_storage_json_sync(ld_file, ld_data)

            # Remove obsolete legacy storage file if present
            old_cal_file = os.path.join(storage_dir, "lovelace.calendar")
            if os.path.isfile(old_cal_file):
                try:
                    os.remove(old_cal_file)
                except Exception:
                    pass

            ds_file = os.path.join(storage_dir, f"lovelace.{dash_id}")
            ds_payload = {
                "version": 1,
                "minor_version": 1,
                "key": f"lovelace.{dash_id}",
                "data": {"config": cal_panel_config},
            }
            save_storage_json_sync(ds_file, ds_payload)

        # Step 1: update disk storage cleanly
        await hass.async_add_executor_job(_write_cal_storage)

        # Step 2: remove any conflicting panel at the built-in calendar route so /dashboard-calendar is the sole sidebar entry
        panels = hass.data.get("frontend_panels", {})
        if isinstance(panels, dict) and "calendar" in panels:
            old_p = panels.get("calendar")
            old_comp = getattr(old_p, "component_name", None)
            if old_comp == "lovelace" or (old_comp == "calendar" and "calendar" in hass.config.components):
                try:
                    frontend.async_remove_panel(hass, "calendar")
                except Exception:
                    pass

        # Step 3: update live Lovelace dashboard registry and register the frontend sidebar panel
        ll = hass.data.get("lovelace")
        dash_dict = getattr(ll, "dashboards", None) if ll else None
        if isinstance(dash_dict, dict):
            dash_dict.pop("calendar", None)
            if url_path not in dash_dict or not isinstance(dash_dict[url_path], LovelaceStorage):
                dash_dict[url_path] = LovelaceStorage(hass, dash_item)
            try:
                await dash_dict[url_path].async_save(cal_panel_config)
            except BaseException as se:
                _LOGGER.debug("Save calendar panel config error: %s", se)

        frontend.async_register_built_in_panel(
            hass,
            "lovelace",
            frontend_url_path=url_path,
            require_admin=False,
            sidebar_title="Calendar",
            sidebar_icon="mdi:calendar",
            config={"mode": "storage"},
            update=True,
        )
    except Exception as err:
        hass.data.setdefault(DOMAIN, {})["cal_dash_err"] = repr(err)
        _LOGGER.debug("Ensure calendar dashboard error: %s", err)


# --- Restricted User Access & Dashboard Orchestration ---

RESTRICTED_USER_IDS: tuple[str, ...] = ()
RESTRICTED_USER_NAMES: tuple[str, ...] = ()
ALLOWED_RESTRICTED_PANELS: tuple[str, ...] = (
    "dashboard-calendar",
    "dashboard-school",
    "dashboard-shopping",
    "dashboard-roku",
    "dashboard-games",
)
RESTRICTED_DASHBOARD_STORAGE_KEYS: tuple[tuple[str, str | None], ...] = (
    ("lovelace", None),
    ("lovelace.map", "map"),
    ("lovelace.dashboard_cameras", "dashboard-cameras"),
    ("lovelace.dashboard_music", "dashboard-music"),
    ("lovelace.dashboard_cleaning", "dashboard-cleaning"),
    ("lovelace.dashboard_vehicles", "dashboard-vehicles"),
    ("lovelace.dashboard_meals", "dashboard-meals"),
    ("lovelace.dashboard_network", "dashboard-network"),
    ("lovelace.dashboard_security", "dashboard-security"),
)
HIDDEN_PANELS_FOR_RESTRICTED: list[str] = [
    "lovelace",
    "home",
    "map",
    "dashboard-cameras",
    "dashboard-music",
    "dashboard-cleaning",
    "dashboard-vehicles",
    "dashboard-meals",
    "dashboard-network",
    "dashboard-security",
    "energy",
    "history",
    "logbook",
    "media-browser",
    "todo",
    "calendar",
    "config",
    "developer-tools",
]


async def _enforce_restricted_user_access(hass: HomeAssistant) -> dict[str, Any]:
    """Enforce per-user dashboard visibility and frontend defaults from storage.

    Delegates to `home_hub.admin.async_enforce_user_access` so boot, `?reload=1`,
    `action=apply_user_access`, and the Admin Hub UI all share a single source
    of truth.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Enforcement summary dictionary returned by `admin.async_enforce_user_access`.
    """
    from . import admin

    return await admin.async_enforce_user_access(hass)


async def handle_apply_user_access(hass: HomeAssistant, request: Any) -> Any:
    """HTTP `action=apply_user_access` handler to re-apply per-user visibility rules.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp HTTP request (unused; kept for dispatcher signature).

    Returns:
        aiohttp JSON response containing the enforcement summary dictionary.
    """
    from aiohttp import web

    summary = await _enforce_restricted_user_access(hass)
    return web.json_response(summary)


async def _ensure_all_dashboards(hass: HomeAssistant) -> None:
    """Sync all Lovelace resource URLs and provision every profile-enabled dashboard.

    Consults `profile_config.get_enabled_dashboard_ids` to honor per-household
    enabled dashboards, syncs `versions.json` into `.storage/lovelace_resources`,
    provisions each enabled dashboard, and enforces per-user view allowlists last
    so all view configs exist beforehand.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    from . import profile_config
    from .helpers.admin_helpers import DASHBOARD_CATALOG

    # Resolve profile-enabled dashboard IDs before provisioning panels
    all_ids = [d["id"] for d in DASHBOARD_CATALOG]
    enabled = set(profile_config.get_enabled_dashboard_ids(all_ids))

    # Sync frontend module/dashboard bundle URLs first so newly registered views resolve immediately
    await _sync_all_lovelace_resources(hass)
    ensure_map = (
        ("dashboard-vehicles", _ensure_vehicle_dashboard),
        ("dashboard-school", _ensure_school_dashboard),
        ("map", _ensure_house_map_dashboard),
        ("lovelace", _ensure_overview_dashboard),
        ("dashboard-calendar", _ensure_calendar_dashboard),
        ("dashboard-cameras", _ensure_cameras_dashboard),
        ("dashboard-network", _ensure_network_dashboard),
        ("dashboard-security", _ensure_security_dashboard),
        ("dashboard-games", _ensure_games_dashboard),
        ("dashboard-shopping", _ensure_shopping_dashboard),
        ("dashboard-meals", _ensure_meals_dashboard),
        ("dashboard-admin", _ensure_admin_dashboard),
    )
    for dash_id, fn in ensure_map:
        if dash_id in enabled:
            await fn(hass)
    # Enforce user access last so all Lovelace view configs exist before visibility allowlists are patched
    await _enforce_restricted_user_access(hass)


# --- Legacy Dashboard Cleanup ---


def _purge_removed_dashboard_files_sync(
    storage_dir: str,
    target_ids: tuple[str, ...],
    target_urls: tuple[str, ...],
) -> None:
    """Remove obsolete dashboard entries and storage files synchronously on disk.

    Filters matching entries out of `.storage/lovelace_dashboards` atomically
    and deletes superseded `.storage/lovelace.<legacy>` files if present.

    Args:
        storage_dir: Absolute path to Home Assistant's `.storage` directory.
        target_ids: Legacy dashboard IDs to prune from `lovelace_dashboards`.
        target_urls: Legacy dashboard URL paths to prune from `lovelace_dashboards`.

    Returns:
        None.
    """
    # Strip obsolete entries from the storage dashboard registry
    ld_file = os.path.join(storage_dir, "lovelace_dashboards")
    if os.path.isfile(ld_file):
        with open(ld_file, "r", encoding="utf-8-sig") as f:
            ld_data = json.load(f)
        items = ld_data.get("data", {}).get("items", [])
        new_items = [
            it for it in items
            if it.get("id") not in target_ids and it.get("url_path") not in target_urls
        ]
        if len(new_items) != len(items):
            ld_data["data"]["items"] = new_items
            save_storage_json_sync(ld_file, ld_data)
    # Delete orphaned per-dashboard view JSON files left behind by retired dashboards
    for fn in (
        "lovelace.dashboard_1",
        "lovelace.dashboard_dashboard",
        "lovelace.dashboard_testing",
        "lovelace.master_bedroom",
    ):
        fp = os.path.join(storage_dir, fn)
        if os.path.isfile(fp):
            try:
                os.remove(fp)
            except Exception:
                pass


async def _purge_removed_dashboards(hass: HomeAssistant) -> None:
    """Remove obsolete dashboards from memory/disk, then sync all active dashboards.

    Deletes legacy `LovelaceStorage` objects, unregisters their sidebar panels,
    cleans their `.storage` files via `_purge_removed_dashboard_files_sync`,
    and delegates to `_ensure_all_dashboards`.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.
    """
    try:
        from homeassistant.components import frontend

        target_ids = ("dashboard_1", "dashboard_dashboard", "dashboard_testing", "master_bedroom")
        target_urls = ("dashboard-1", "dashboard-dashboard", "dashboard-testing", "master-bedroom")
        # Step 1: delete live Lovelace dashboard instances from hass.data["lovelace"]
        ll = hass.data.get("lovelace")
        dash_dict = getattr(ll, "dashboards", None) if ll else None
        if isinstance(dash_dict, dict):
            for u in target_urls:
                cfg_obj = dash_dict.get(u)
                if cfg_obj and hasattr(cfg_obj, "async_delete"):
                    try:
                        await cfg_obj.async_delete()
                    except Exception:
                        pass
                if u in dash_dict:
                    dash_dict.pop(u, None)
        # Step 2: remove stale sidebar panels from frontend
        for u in target_urls:
            try:
                frontend.async_remove_panel(hass, u, warn_if_unknown=False)
            except Exception:
                pass
        # Step 3: prune registry entries and files in .storage
        storage_dir = hass.config.path(".storage")
        await hass.async_add_executor_job(
            _purge_removed_dashboard_files_sync, storage_dir, target_ids, target_urls
        )
    except Exception:
        pass
    # Step 4: synchronize current Lovelace resources, enabled panels, and user access policies
    await _ensure_all_dashboards(hass)
