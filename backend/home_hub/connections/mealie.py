"""Mealie v3 HTTP API, organizer sync, and sitemap discovery connector for Home Hub.

Encapsulates all transport with the self-hosted Mealie v3 REST API:
- Bearer token and host discovery from Home Assistant's ``mealie`` config entry
  (with a disk fallback to ``.storage/core.config_entries``).
- Authenticated recipe/mealplan CRUD, image proxying, and paginated collection
  sweeps.
- Serialized recipe PATCH writes (guarded by an ``asyncio.Lock`` so Mealie's
  SQLite ORM never duplicates child ingredient rows under contention) with
  automatic ``PUT`` fallback on HTTP 405/422 and linear backoff on 5xx errors.
- Unauthenticated XML sitemap/index crawling for external recipe URL discovery.

Pure parsing, normalization, and formatting helpers live in
``home_hub.helpers.shopping_helpers`` and ``home_hub.helpers.meals_helpers``
(re-exported here for callers).
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
import json
import os
import re
import time
from typing import Any
from urllib.parse import quote as url_quote

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.meals_helpers import (
    choose_recipe_child_sitemaps,
    dedupe_paired_mealie_ingredients,
    normalize_source_url,
    parse_sitemap_xml,
    split_mealie_recipe_ingredients,
)
from ..helpers.shopping_helpers import (
    MEALIE_SLOT_ORDER,
    VALID_MEALIE_SLOTS,
    _format_num,
    _parse_positive_float,
    extract_mealie_error,
    extract_mealie_items,
    extract_mealie_slug,
    extract_mealie_total,
    format_mealie_recipe_ingredients,
    format_mealie_recipe_instructions,
    format_num,
    group_mealplan_days,
    mealie_image_url,
    mealie_names_list,
    normalize_mealie_host,
    normalize_recipe_summary,
    parse_iso_date_str,
    parse_positive_float,
)
from ..shared import _LOGGER, _pooled_session, now_ny

_LAST_MEALIE_INFO: dict[str, Any] = {"configured": False, "host": ""}

__all__ = [
    "MEALIE_SLOT_ORDER",
    "VALID_MEALIE_SLOTS",
    "_format_num",
    "_parse_positive_float",
    "async_add_mealplan",
    "async_delete_mealplan",
    "async_delete_recipe",
    "async_ensure_organizers",
    "async_fetch_recipes_batch",
    "async_fetch_sitemap_recipe_urls",
    "async_get_mealplans_raw",
    "async_get_recipe",
    "async_get_status",
    "async_import_recipe_url",
    "async_list_all_recipes_raw",
    "async_list_mealplan",
    "async_list_organizers",
    "async_list_recipes",
    "async_mealie_fetch_image",
    "async_mealie_request",
    "async_normalize_recipe_ingredients",
    "async_patch_recipe_ingredients",
    "async_save_recipe",
    "async_sync_recipe_metadata_to_mealie",
    "extract_mealie_error",
    "extract_mealie_items",
    "extract_mealie_slug",
    "extract_mealie_total",
    "format_mealie_recipe_ingredients",
    "format_mealie_recipe_instructions",
    "format_num",
    "get_last_mealie_info",
    "get_mealie_config",
    "get_mealie_config_fast",
    "group_mealplan_days",
    "mealie_image_url",
    "mealie_names_list",
    "normalize_mealie_host",
    "normalize_recipe_summary",
    "parse_iso_date_str",
    "parse_positive_float",
]


# --- Configuration Discovery & Core HTTP Transport ---


def get_last_mealie_info() -> dict[str, Any]:
    """Return the last known Mealie configuration summary ({configured, host})."""
    return dict(_LAST_MEALIE_INFO)


def get_mealie_config_fast(hass: HomeAssistant) -> dict[str, str] | None:
    """Synchronous in-memory lookup of HA's configured Mealie integration entry."""
    global _LAST_MEALIE_INFO
    try:
        for entry in hass.config_entries.async_entries("mealie"):
            d = entry.data or {}
            o = entry.options or {}
            host = normalize_mealie_host(d.get("host") or o.get("host") or env_config.MEALIE_DEFAULT_HOST)
            token = str(d.get("api_token") or o.get("api_token") or d.get("token") or "").strip()
            if host and token:
                # Cache only non-secret status fields (never persist api_token in module state).
                _LAST_MEALIE_INFO = {"configured": True, "host": host}
                return {"host": host, "api_token": token}
    except Exception:
        pass
    return None


async def get_mealie_config(hass: HomeAssistant) -> dict[str, str] | None:
    """Discover Mealie host & API token from HA config entries (with .storage fallback)."""
    global _LAST_MEALIE_INFO
    fast = get_mealie_config_fast(hass)
    if fast is not None:
        return fast

    def _read_from_storage() -> dict[str, str] | None:
        """Read the Mealie config entry directly from .storage when not yet loaded in hass."""
        fp = hass.config.path(".storage", "core.config_entries")
        if not os.path.isfile(fp):
            return None
        try:
            with open(fp, "r", encoding="utf-8-sig") as f:
                raw = json.load(f)
            for entry in raw.get("data", {}).get("entries", []):
                if entry.get("domain") == "mealie":
                    d = entry.get("data") or {}
                    o = entry.get("options") or {}
                    host = normalize_mealie_host(d.get("host") or o.get("host") or env_config.MEALIE_DEFAULT_HOST)
                    token = str(d.get("api_token") or o.get("api_token") or d.get("token") or "").strip()
                    if host and token:
                        return {"host": host, "api_token": token}
        except Exception:
            pass
        return None

    cfg = await hass.async_add_executor_job(_read_from_storage)
    if cfg is not None:
        _LAST_MEALIE_INFO = {"configured": True, "host": cfg["host"]}
    else:
        _LAST_MEALIE_INFO = {"configured": False, "host": ""}
    return cfg


async def async_mealie_request(
    hass: HomeAssistant,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
    timeout: float = 15.0,
) -> tuple[bool, int, Any]:
    """Perform an authenticated HTTP request against the configured Mealie v3 API.

    Returns ``(ok, http_status, parsed_json_or_error)`` where ``http_status == 0``
    indicates a missing configuration, timeout, or connection error.
    """
    cfg = await get_mealie_config(hass)
    if not cfg:
        return False, 0, "Mealie is not configured in Home Assistant"

    clean_path = path if path.startswith("/") else f"/{path}"
    url = f"{cfg['host']}{clean_path}"
    headers = {
        "Authorization": f"Bearer {cfg['api_token']}",
        "Accept": "application/json",
    }
    clean_params: dict[str, Any] | None = None
    if isinstance(params, dict):
        clean_params = {k: v for k, v in params.items() if v is not None and v != ""}

    try:
        async with _pooled_session(hass) as session:
            async with session.request(
                method.upper(),
                url,
                params=clean_params,
                json=json_body,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                status = resp.status
                body_text = await resp.text()
                if 200 <= status < 300:
                    if not body_text.strip():
                        return True, status, None
                    try:
                        return True, status, json.loads(body_text)
                    except Exception:
                        return True, status, body_text
                return False, status, extract_mealie_error(status, body_text)
    except asyncio.TimeoutError:
        return False, 0, f"Mealie request timed out ({method.upper()} {clean_path})"
    except Exception as err:
        _LOGGER.debug("Mealie request error (%s %s): %s", method, clean_path, err)
        return False, 0, f"Mealie connection error: {err}"


async def async_mealie_fetch_image(
    hass: HomeAssistant,
    recipe_id: str,
    *,
    timeout: float = 10.0,
) -> tuple[bytes | None, str, str]:
    """Fetch a Mealie recipe image with Bearer auth. Returns (bytes_or_none, content_type, error)."""
    rid = str(recipe_id or "").strip()
    # Restrict recipe_id to safe slug/UUID characters to block path traversal in media URLs.
    if not rid or not re.match(r"^[a-zA-Z0-9_-]{1,80}$", rid):
        return None, "", "Invalid recipe_id"

    cfg = await get_mealie_config(hass)
    if not cfg:
        return None, "", "Mealie not configured"

    headers = {"Authorization": f"Bearer {cfg['api_token']}"}
    # Prefer Mealie's optimized thumbnail first; fall back to full original if ungenerated.
    candidates = (
        f"{cfg['host']}/api/media/recipes/{rid}/images/min-original.webp",
        f"{cfg['host']}/api/media/recipes/{rid}/images/original.webp",
    )
    try:
        async with _pooled_session(hass) as session:
            for img_url in candidates:
                try:
                    async with session.get(
                        img_url,
                        headers=headers,
                        timeout=aiohttp.ClientTimeout(total=timeout),
                    ) as resp:
                        if resp.status == 200:
                            img_bytes = await resp.read()
                            if img_bytes:
                                ct = (
                                    (resp.headers.get("Content-Type") or "image/webp")
                                    .split(";")[0]
                                    .strip()
                                    or "image/webp"
                                )
                                return img_bytes, ct, ""
                except Exception:
                    continue
    except Exception as err:
        _LOGGER.debug("Mealie image proxy error (%s): %s", rid, err)
    return None, "", "Recipe image not found"


async def async_get_status(hass: HomeAssistant) -> dict[str, Any]:
    """Fetch Mealie about/status info plus recipe and mealplan totals."""
    cfg = await get_mealie_config(hass)
    if not cfg:
        return {
            "ok": True,
            "mealie": {
                "configured": False,
                "connected": False,
                "host": "",
                "version": "",
                "recipes_total": 0,
                "plans_total": 0,
            },
        }

    # Probe version plus collection counts concurrently using perPage=1 to avoid downloading full payloads.
    about_res, recipes_res, plans_res = await asyncio.gather(
        async_mealie_request(hass, "GET", "/api/app/about", timeout=8.0),
        async_mealie_request(hass, "GET", "/api/recipes", params={"perPage": 1}, timeout=8.0),
        async_mealie_request(hass, "GET", "/api/households/mealplans", params={"perPage": 1}, timeout=8.0),
    )
    about_ok, _, about_data = about_res
    recipes_ok, _, recipes_data = recipes_res
    plans_ok, _, plans_data = plans_res

    connected = bool(about_ok or recipes_ok)
    version = str(about_data.get("version") or "").strip() if (about_ok and isinstance(about_data, dict)) else ""
    recipes_total = extract_mealie_total(recipes_data) if recipes_ok else 0
    plans_total = extract_mealie_total(plans_data) if plans_ok else 0

    return {
        "ok": True,
        "mealie": {
            "configured": True,
            "connected": connected,
            "host": cfg["host"],
            "version": version,
            "recipes_total": recipes_total,
            "plans_total": plans_total,
        },
    }


# --- Recipe Read, Batch Fetch & Import ---


async def async_list_recipes(
    hass: HomeAssistant,
    *,
    query: str = "",
    page: int = 1,
    per_page: int = 30,
) -> dict[str, Any]:
    """Search and paginate Mealie v3 recipes."""
    eff_page = max(1, int(page or 1))
    eff_per_page = min(100, max(1, int(per_page or 30)))
    req_params: dict[str, Any] = {
        "page": eff_page,
        "perPage": eff_per_page,
        "orderBy": "name",
        "orderDirection": "asc",
    }
    clean_q = str(query or "").strip()
    if clean_q:
        req_params["search"] = clean_q

    ok, _, res = await async_mealie_request(hass, "GET", "/api/recipes", params=req_params, timeout=15.0)
    if not ok:
        return {"ok": False, "error": str(res), "total": 0, "page": eff_page, "recipes": []}

    raw_items = extract_mealie_items(res)
    total = extract_mealie_total(res)
    recipes = [normalize_recipe_summary(r) for r in raw_items]
    return {
        "ok": True,
        "host": _LAST_MEALIE_INFO.get("host", ""),
        "total": total,
        "page": eff_page,
        "recipes": recipes,
    }


async def async_get_recipe(
    hass: HomeAssistant,
    slug_or_id: str,
    *,
    timeout: float = 15.0,
) -> tuple[bool, Any]:
    """Fetch a full Mealie v3 recipe record by slug or UUID."""
    clean_slug = str(slug_or_id or "").strip()
    if not clean_slug:
        return False, "slug is required"
    ok, _, res = await async_mealie_request(
        hass,
        "GET",
        f"/api/recipes/{url_quote(clean_slug, safe='')}",
        timeout=timeout,
    )
    if not ok or not isinstance(res, dict):
        return False, str(res or "Recipe not found")
    return True, res


async def async_fetch_recipes_batch(
    hass: HomeAssistant,
    slugs_or_ids: list[str],
    *,
    concurrency: int = 6,
    timeout: float = 15.0,
) -> list[dict[str, Any] | None]:
    """Concurrently fetch multiple full Mealie recipes with bounded concurrency."""
    sem = asyncio.Semaphore(max(1, concurrency))

    async def _fetch_one(target_slug: str) -> dict[str, Any] | None:
        async with sem:
            rok, rdata = await async_get_recipe(hass, target_slug, timeout=timeout)
            return rdata if (rok and isinstance(rdata, dict)) else None

    return list(await asyncio.gather(*(_fetch_one(s) for s in slugs_or_ids)))


async def async_fetch_page_html(
    hass: HomeAssistant,
    url: str,
    *,
    timeout: float = 15.0,
) -> tuple[bool, str]:
    """Fetch raw HTML of a recipe webpage for pre-import inspection (capped at 2 MB)."""
    clean_url = str(url or "").strip()
    if not clean_url or not clean_url.startswith(("http://", "https://")):
        return False, ""
    try:
        session = _pooled_session(hass)
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept": "text/html,application/xhtml+xml",
        }
        async with session.get(
            clean_url,
            headers=headers,
            timeout=ClientTimeout(total=timeout),
            allow_redirects=True,
        ) as resp:
            if resp.status != 200:
                return False, ""
            raw = await resp.content.read(2 * 1024 * 1024)
            return True, raw.decode("utf-8", errors="replace")
    except Exception:
        return False, ""


async def async_import_recipe_url(
    hass: HomeAssistant,
    url: str,
    *,
    include_tags: bool = False,
    timeout: float = 30.0,
) -> tuple[bool, str, str]:
    """Import a recipe from an external http(s) URL into Mealie. Returns (ok, slug, error)."""
    clean_url = str(url or "").strip()
    if not clean_url or not clean_url.startswith(("http://", "https://")):
        return False, "", "Valid http(s) recipe URL is required"

    ok, _, res = await async_mealie_request(
        hass,
        "POST",
        "/api/recipes/create/url",
        json_body={"url": clean_url, "includeTags": include_tags},
        timeout=timeout,
    )
    if not ok:
        return False, "", str(res)

    slug = extract_mealie_slug(res)
    if not slug:
        return False, "", "Mealie did not return a recipe slug"
    return True, slug, ""


# --- Serialized Recipe Writes & Ingredient Normalization ---


async def async_save_recipe(
    hass: HomeAssistant,
    *,
    name: str,
    description: str = "",
    servings: Any = None,
    ingredients: Any = None,
    instructions: Any = None,
    org_url: str = "",
    image_url: str = "",
) -> dict[str, Any]:
    """Create a recipe in Mealie v3 and populate its ingredients, servings, instructions, and optional image."""
    clean_name = str(name or "").strip()
    if not clean_name:
        return {"ok": False, "error": "Recipe name is required"}

    cfg = await get_mealie_config(hass)
    if not cfg:
        return {"ok": False, "error": "Mealie is not configured in Home Assistant"}

    # Split consolidated salt-and-pepper lines before saving so Mealie remains the clean source of truth.
    formatted_ingredients, _ = split_mealie_recipe_ingredients(format_mealie_recipe_ingredients(ingredients))
    formatted_instructions = format_mealie_recipe_instructions(instructions)
    servings_num = parse_positive_float(servings)
    if servings_num is not None and servings_num <= 0:
        servings_num = None

    # Mealie v3 creates a stub record on POST /api/recipes and returns its slug; fields are populated via PATCH.
    ok_create, _, create_res = await async_mealie_request(
        hass,
        "POST",
        "/api/recipes",
        json_body={"name": clean_name},
        timeout=15.0,
    )
    if not ok_create:
        return {"ok": False, "error": str(create_res)}

    slug = extract_mealie_slug(create_res)
    if not slug:
        return {"ok": False, "error": "Mealie did not return a slug for created recipe"}

    ok_get, _, current_rec = await async_mealie_request(
        hass,
        "GET",
        f"/api/recipes/{url_quote(slug, safe='')}",
        timeout=15.0,
    )

    patch_body: dict[str, Any] = {
        "description": str(description or "").strip(),
        "recipeIngredient": formatted_ingredients,
        "recipeInstructions": formatted_instructions,
    }
    clean_org = str(org_url or "").strip()
    if clean_org:
        patch_body["orgURL"] = clean_org
    if servings_num is not None:
        patch_body["recipeServings"] = servings_num
        patch_body["recipeYield"] = f"{format_num(servings_num)} servings"

    ok_patch = False
    patch_res: Any = ""
    # Serialize writes with a shared lock; fall back to full-object PUT on 405/422 and retry transient 5xx.
    async with _get_mealie_write_lock(hass):
        for attempt in range(3):
            ok_patch, patch_status, patch_res = await async_mealie_request(
                hass,
                "PATCH",
                f"/api/recipes/{url_quote(slug, safe='')}",
                json_body=patch_body,
                timeout=15.0,
            )
            if ok_patch:
                break
            if patch_status in (405, 422) and ok_get and isinstance(current_rec, dict):
                full_body = dict(current_rec)
                full_body.update(patch_body)
                ok_patch, _, patch_res = await async_mealie_request(
                    hass,
                    "PUT",
                    f"/api/recipes/{url_quote(slug, safe='')}",
                    json_body=full_body,
                    timeout=15.0,
                )
                break
            if attempt < 2 and patch_status in (0, 500, 502, 503):
                await asyncio.sleep(0.35 * (attempt + 1))
                continue
            break

    if not ok_patch:
        return {"ok": False, "error": str(patch_res), "slug": slug}

    # Image ingestion is best-effort; do not fail recipe creation if the remote image host is slow or blocks Mealie.
    clean_img = str(image_url or "").strip()
    if clean_img.startswith(("http://", "https://")):
        try:
            await async_mealie_request(
                hass,
                "POST",
                f"/api/recipes/{url_quote(slug, safe='')}/image",
                json_body={"url": clean_img, "includeTags": False},
                timeout=15.0,
            )
        except Exception:
            pass

    return {
        "ok": True,
        "slug": slug,
        "name": clean_name,
        "host_url": f"{cfg['host']}/g/home/r/{slug}",
    }


def _get_mealie_write_lock(hass: HomeAssistant) -> asyncio.Lock:
    """Serialize Mealie v3 recipe PATCH/PUT writes so SQLite ORM never duplicates child rows under contention."""
    domain_data = hass.data.setdefault("home_hub", {})
    lock = domain_data.get("mealie_write_lock")
    if lock is None:
        lock = asyncio.Lock()
        domain_data["mealie_write_lock"] = lock
    return lock


async def async_patch_recipe_ingredients(
    hass: HomeAssistant,
    slug: str,
    recipe_ingredients: list[dict[str, Any]],
    *,
    current_recipe: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> tuple[bool, str]:
    """Update a Mealie v3 recipe's ``recipeIngredient`` list via serialized PATCH."""
    clean_slug = str(slug or "").strip()
    if not clean_slug:
        return False, "slug is required"
    patch_body = {"recipeIngredient": recipe_ingredients}
    async with _get_mealie_write_lock(hass):
        patch_res: Any = ""
        for attempt in range(3):
            ok_patch, status, patch_res = await async_mealie_request(
                hass,
                "PATCH",
                f"/api/recipes/{url_quote(clean_slug, safe='')}",
                json_body=patch_body,
                timeout=timeout,
            )
            if ok_patch:
                return True, ""
            if status in (405, 422) and isinstance(current_recipe, dict):
                full_body = dict(current_recipe)
                full_body["recipeIngredient"] = recipe_ingredients
                ok_put, _, put_res = await async_mealie_request(
                    hass,
                    "PUT",
                    f"/api/recipes/{url_quote(clean_slug, safe='')}",
                    json_body=full_body,
                    timeout=timeout,
                )
                return (True, "") if ok_put else (False, str(put_res))
            if attempt < 2 and status in (0, 500, 502, 503):
                await asyncio.sleep(0.35 * (attempt + 1))
                continue
            break
    return False, str(patch_res)


async def async_normalize_recipe_ingredients(
    hass: HomeAssistant,
    slug: str,
    *,
    recipe_data: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> tuple[bool, int, dict[str, Any] | None, str]:
    """Split consolidated salt-and-pepper ingredient lines in a Mealie recipe if present.

    Returns ``(ok, split_count, updated_recipe_dict, error)``. Makes no write call when
    the recipe has zero consolidated salt-and-pepper lines.
    """
    rec = recipe_data
    if not isinstance(rec, dict):
        ok_get, fetched = await async_get_recipe(hass, slug, timeout=timeout)
        if not ok_get or not isinstance(fetched, dict):
            return False, 0, None, str(fetched or "Recipe not found")
        rec = fetched

    raw_ings = rec.get("recipeIngredient")
    # Dedupe paired lines before splitting so previously duplicated lines are not split twice.
    deduped_ings, dup_cnt = dedupe_paired_mealie_ingredients(raw_ings)
    updated_ings, split_cnt = split_mealie_recipe_ingredients(deduped_ings)
    total_changes = dup_cnt + split_cnt
    if total_changes <= 0:
        return True, 0, rec, ""

    eff_slug = str(rec.get("slug") or slug or "").strip()
    ok_patch, err = await async_patch_recipe_ingredients(
        hass,
        eff_slug,
        updated_ings,
        current_recipe=rec,
        timeout=timeout,
    )
    if not ok_patch:
        return False, 0, rec, err
    updated_rec = dict(rec)
    updated_rec["recipeIngredient"] = updated_ings
    return True, total_changes, updated_rec, ""


# --- Organizers, Household & Tools Inventory ---


async def async_list_organizers(
    hass: HomeAssistant,
    kind: str,
    *,
    per_page: int = 500,
    timeout: float = 15.0,
) -> tuple[bool, list[dict[str, Any]], str]:
    """List all Mealie v3 organizers for ``kind`` ('categories' | 'tags' | 'tools')."""
    clean_kind = str(kind or "").strip().lower()
    if clean_kind not in ("categories", "tags", "tools"):
        return False, [], f"Invalid organizer kind: {kind}"
    all_items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for page in range(1, 15):
        ok, _, res = await async_mealie_request(
            hass,
            "GET",
            f"/api/organizers/{clean_kind}",
            params={"page": page, "perPage": per_page},
            timeout=timeout,
        )
        if not ok:
            if all_items:
                return True, all_items, ""
            return False, [], str(res)
        page_items = extract_mealie_items(res)
        total = extract_mealie_total(res)
        for it in page_items:
            oid = str(it.get("id") or it.get("slug") or "")
            if oid and oid not in seen_ids:
                seen_ids.add(oid)
                all_items.append(it)
        if len(page_items) < per_page or (total > 0 and len(all_items) >= total):
            break
    return True, all_items, ""


async def async_get_household_self(
    hass: HomeAssistant,
    *,
    force: bool = False,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Fetch and cache the active Mealie household metadata (id, slug, name)."""
    domain_data = hass.data.setdefault("home_hub", {})
    cached = domain_data.get("mealie_household_self")
    if not force and isinstance(cached, dict) and (cached.get("slug") or cached.get("id")):
        return cached
    ok, _, res = await async_mealie_request(hass, "GET", "/api/households/self", timeout=timeout)
    if ok and isinstance(res, dict):
        info = {
            "id": str(res.get("id") or "").strip(),
            "slug": str(res.get("slug") or "").strip(),
            "name": str(res.get("name") or "").strip(),
        }
        domain_data["mealie_household_self"] = info
        return info
    return cached if isinstance(cached, dict) else {}


async def async_get_tools_inventory(
    hass: HomeAssistant,
    *,
    force: bool = False,
    ttl_sec: float = 45.0,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Fetch Mealie's /api/organizers/tools list (including householdsWithTool / onHand) with short TTL cache."""
    domain_data = hass.data.setdefault("home_hub", {})
    cached = domain_data.get("mealie_tools_inventory")
    # Use monotonic clock for TTL checks so NTP/DST clock jumps never invalidate or freeze the cache.
    now_mono = time.monotonic()
    if (
        not force
        and isinstance(cached, dict)
        and (now_mono - float(cached.get("fetched_mono") or 0.0)) < ttl_sec
    ):
        return cached

    ok, tools, err = await async_list_organizers(hass, "tools", per_page=500, timeout=timeout)
    if not ok:
        # Serve stale cached tools on transient Mealie outage rather than breaking kitchen-tool filters.
        if isinstance(cached, dict):
            return cached
        return {"ok": False, "tools": [], "household_keys": [], "error": err, "fetched_mono": 0.0}

    hh = await async_get_household_self(hass, force=force, timeout=min(10.0, timeout))
    hh_keys = [v for v in (hh.get("slug"), hh.get("id"), hh.get("name")) if v]
    inv = {
        "ok": True,
        "tools": tools,
        "household_keys": hh_keys,
        "error": "",
        "fetched_mono": now_mono,
    }
    domain_data["mealie_tools_inventory"] = inv
    return inv


async def async_ensure_organizers(
    hass: HomeAssistant,
    kind: str,
    names: list[str],
    *,
    timeout: float = 15.0,
) -> list[dict[str, Any]]:
    """Ensure every organizer name exists in Mealie for ``kind`` and return their {id, name, slug} dicts."""
    clean_kind = str(kind or "").strip().lower()
    if clean_kind not in ("categories", "tags", "tools") or not names:
        return []

    org_cache = hass.data.setdefault("home_hub", {}).setdefault("mealie_org_cache", {})
    by_key: dict[str, dict[str, Any]] | None = org_cache.get(clean_kind)
    if by_key is None:
        ok, existing, _ = await async_list_organizers(hass, clean_kind, timeout=timeout)
        by_key = {}
        if ok:
            for it in existing:
                nm = str(it.get("name") or "").strip()
                sl = str(it.get("slug") or "").strip()
                if nm:
                    by_key[nm.lower()] = {"id": it.get("id"), "name": nm, "slug": sl}
                if sl:
                    by_key[sl.lower()] = {"id": it.get("id"), "name": nm or sl, "slug": sl}
        org_cache[clean_kind] = by_key

    result: list[dict[str, Any]] = []
    seen_out: set[str] = set()
    for raw_nm in names:
        clean_nm = re.sub(r"\s+", " ", str(raw_nm or "").strip())
        if not clean_nm:
            continue
        k = clean_nm.lower()
        slug_k = re.sub(r"[^a-z0-9]+", "-", k).strip("-")
        obj = by_key.get(k) or by_key.get(slug_k)
        if obj is None:
            ok_c, _, created = await async_mealie_request(
                hass,
                "POST",
                f"/api/organizers/{clean_kind}",
                json_body={"name": clean_nm},
                timeout=timeout,
            )
            if ok_c and isinstance(created, dict) and created.get("id"):
                obj = {
                    "id": created["id"],
                    "name": str(created.get("name") or clean_nm).strip(),
                    "slug": str(created.get("slug") or slug_k).strip(),
                }
                by_key[obj["name"].lower()] = obj
                if obj["slug"]:
                    by_key[obj["slug"].lower()] = obj
                by_key[k] = obj
            else:
                # Refresh list once in case of concurrent creation / slug collision
                ok_r, existing, _ = await async_list_organizers(hass, clean_kind, timeout=timeout)
                if ok_r:
                    for it in existing:
                        nm = str(it.get("name") or "").strip()
                        sl = str(it.get("slug") or "").strip()
                        entry = {"id": it.get("id"), "name": nm or sl, "slug": sl}
                        if nm:
                            by_key[nm.lower()] = entry
                        if sl:
                            by_key[sl.lower()] = entry
                    obj = by_key.get(k) or by_key.get(slug_k)
        if obj and obj.get("id"):
            oid = str(obj["id"])
            if oid not in seen_out:
                seen_out.add(oid)
                result.append(obj)
    return result


async def async_sync_recipe_metadata_to_mealie(
    hass: HomeAssistant,
    slug: str,
    *,
    recipe_data: dict[str, Any] | None = None,
    categories: list[str] | None = None,
    tags: list[str] | None = None,
    tools: list[str] | None = None,
    recipe_ingredients: list[dict[str, Any]] | None = None,
    recipe_instructions: list[dict[str, Any]] | None = None,
    replace_categories: bool = True,
    replace_tools: bool = False,
    timeout: float = 15.0,
) -> tuple[bool, bool, dict[str, Any] | None, str]:
    """Push canonical categories, tags, tools, and optional ingredients back to Mealie via PATCH.

    Preserves existing recipe tags while adding canonical tags. Skips the HTTP write when
    nothing changed. Returns ``(ok, changed, updated_recipe, error)``.
    """
    rec = recipe_data
    if not isinstance(rec, dict):
        ok_g, fetched = await async_get_recipe(hass, slug, timeout=timeout)
        if not ok_g or not isinstance(fetched, dict):
            return False, False, None, str(fetched or "Recipe not found")
        rec = fetched

    eff_slug = str(rec.get("slug") or slug or "").strip()
    if not eff_slug:
        return False, False, rec, "slug is required"

    patch_body: dict[str, Any] = {}

    if categories is not None:
        cat_objs = await async_ensure_organizers(hass, "categories", categories, timeout=timeout)
        cur_cats = rec.get("recipeCategory") if isinstance(rec.get("recipeCategory"), list) else []
        if replace_categories:
            final_cats = cat_objs
        else:
            seen_c = {str(c.get("id")) for c in cur_cats if isinstance(c, dict) and c.get("id")}
            final_cats = list(cur_cats) + [c for c in cat_objs if str(c.get("id")) not in seen_c]
        cur_c_ids = {str(c.get("id")) for c in cur_cats if isinstance(c, dict) and c.get("id")}
        new_c_ids = {str(c.get("id")) for c in final_cats if isinstance(c, dict) and c.get("id")}
        if new_c_ids != cur_c_ids:
            patch_body["recipeCategory"] = final_cats

    if tags is not None:
        tag_objs = await async_ensure_organizers(hass, "tags", tags, timeout=timeout)
        cur_tags = rec.get("tags") if isinstance(rec.get("tags"), list) else []
        cur_t_ids = {str(t.get("id")) for t in cur_tags if isinstance(t, dict) and t.get("id")}
        add_tags = [t for t in tag_objs if str(t.get("id")) not in cur_t_ids]
        if add_tags:
            patch_body["tags"] = list(cur_tags) + add_tags

    if tools is not None:
        tool_objs = await async_ensure_organizers(hass, "tools", tools, timeout=timeout)
        cur_tools = rec.get("tools") if isinstance(rec.get("tools"), list) else []
        if replace_tools:
            final_tools = tool_objs
        else:
            seen_tl = {str(t.get("id")) for t in cur_tools if isinstance(t, dict) and t.get("id")}
            final_tools = list(cur_tools) + [t for t in tool_objs if str(t.get("id")) not in seen_tl]
        cur_tl_ids = {str(t.get("id")) for t in cur_tools if isinstance(t, dict) and t.get("id")}
        new_tl_ids = {str(t.get("id")) for t in final_tools if isinstance(t, dict) and t.get("id")}
        if new_tl_ids != cur_tl_ids:
            patch_body["tools"] = final_tools

    if recipe_ingredients is not None:
        patch_body["recipeIngredient"] = recipe_ingredients

    if recipe_instructions is not None:
        patch_body["recipeInstructions"] = recipe_instructions

    if not patch_body:
        return True, False, rec, ""

    # Acquire the write lock and prefer PATCH, falling back to full-record PUT on 405/422.
    async with _get_mealie_write_lock(hass):
        ok_p = False
        res_p: Any = ""
        for attempt in range(3):
            ok_p, status_p, res_p = await async_mealie_request(
                hass,
                "PATCH",
                f"/api/recipes/{url_quote(eff_slug, safe='')}",
                json_body=patch_body,
                timeout=timeout,
            )
            if ok_p:
                break
            if status_p in (405, 422):
                full_body = dict(rec)
                full_body.update(patch_body)
                ok_p, _, res_p = await async_mealie_request(
                    hass,
                    "PUT",
                    f"/api/recipes/{url_quote(eff_slug, safe='')}",
                    json_body=full_body,
                    timeout=timeout,
                )
                break
            if attempt < 2 and status_p in (0, 500, 502, 503):
                await asyncio.sleep(0.35 * (attempt + 1))
                continue
            break
    if not ok_p:
        return False, False, rec, str(res_p)

    updated = dict(rec)
    updated.update(patch_body)
    if isinstance(res_p, dict):
        for ts_k in ("updatedAt", "dateUpdated"):
            if res_p.get(ts_k):
                updated[ts_k] = res_p[ts_k]
    return True, True, updated, ""


# --- Meal Plan CRUD ---


async def async_get_mealplans_raw(
    hass: HomeAssistant,
    *,
    start_date: str,
    end_date: str,
    per_page: int = 100,
    timeout: float = 15.0,
) -> tuple[bool, Any]:
    """Fetch raw Mealie household mealplan entries for a date window."""
    ok, _, res = await async_mealie_request(
        hass,
        "GET",
        "/api/households/mealplans",
        params={
            "start_date": start_date,
            "end_date": end_date,
            "perPage": per_page,
        },
        timeout=timeout,
    )
    return ok, res


async def async_list_mealplan(
    hass: HomeAssistant,
    *,
    start_date: Any = None,
    end_date: Any = None,
) -> dict[str, Any]:
    """List and group Mealie household mealplan entries by calendar day."""
    today = now_ny().date()
    start_d = parse_iso_date_str(start_date) or today
    end_d = parse_iso_date_str(end_date) or (start_d + timedelta(days=13))
    if end_d < start_d:
        end_d = start_d
    if (end_d - start_d).days > 60:
        end_d = start_d + timedelta(days=60)

    ok, res = await async_get_mealplans_raw(
        hass,
        start_date=start_d.isoformat(),
        end_date=end_d.isoformat(),
        per_page=100,
        timeout=15.0,
    )
    if not ok:
        return {
            "ok": False,
            "error": str(res),
            "start_date": start_d.isoformat(),
            "end_date": end_d.isoformat(),
            "days": [],
            "total_entries": 0,
        }

    raw_entries = extract_mealie_items(res)
    days, total_entries = group_mealplan_days(raw_entries, start_d, end_d, today)

    return {
        "ok": True,
        "host": _LAST_MEALIE_INFO.get("host", ""),
        "start_date": start_d.isoformat(),
        "end_date": end_d.isoformat(),
        "days": days,
        "total_entries": total_entries,
    }


async def async_add_mealplan(
    hass: HomeAssistant,
    *,
    entry_date: Any = None,
    entry_type: Any = "dinner",
    recipe_id: Any = "",
    title: Any = "",
    text: Any = "",
) -> dict[str, Any]:
    """Create a Mealie household mealplan entry."""
    d_obj = parse_iso_date_str(entry_date) or now_ny().date()
    slot = str(entry_type or "dinner").strip().lower()
    if slot not in VALID_MEALIE_SLOTS:
        slot = "dinner"
    rid = str(recipe_id or "").strip()
    clean_title = str(title or "").strip()
    clean_text = str(text or "").strip()

    if not rid and not clean_title:
        return {"ok": False, "error": "Either recipe_id or title is required"}

    body: dict[str, Any] = {
        "date": d_obj.isoformat(),
        "entryType": slot,
        "title": clean_title,
        "text": clean_text,
    }
    if rid:
        body["recipeId"] = rid

    ok, _, res = await async_mealie_request(
        hass,
        "POST",
        "/api/households/mealplans",
        json_body=body,
        timeout=15.0,
    )
    if not ok:
        return {"ok": False, "error": str(res)}

    return {"ok": True, "entry": res}


async def async_delete_mealplan(hass: HomeAssistant, plan_id: Any) -> dict[str, Any]:
    """Delete a Mealie household mealplan entry by ID."""
    pid = str(plan_id or "").strip()
    if not pid:
        return {"ok": False, "error": "id is required"}

    ok, _, res = await async_mealie_request(
        hass,
        "DELETE",
        f"/api/households/mealplans/{url_quote(pid, safe='')}",
        timeout=15.0,
    )
    if not ok:
        return {"ok": False, "error": str(res)}

    return {"ok": True, "deleted_id": pid}


# --- Bulk Pagination, Deletion & Sitemap Discovery ---


async def async_list_all_recipes_raw(
    hass: HomeAssistant,
    *,
    per_page: int = 100,
    max_pages: int = 30,
    timeout: float = 20.0,
) -> tuple[bool, list[dict[str, Any]], int, str]:
    """Paginate through ALL recipes in Mealie v3 and return (ok, raw_items, total, error)."""
    eff_per = min(100, max(10, int(per_page or 100)))
    all_items: list[dict[str, Any]] = []
    # Deduplicate by id/slug across pages in case recipes are inserted/renamed mid-sweep.
    seen_ids: set[str] = set()
    total = 0

    for page in range(1, max(1, int(max_pages or 30)) + 1):
        ok, _, res = await async_mealie_request(
            hass,
            "GET",
            "/api/recipes",
            params={
                "page": page,
                "perPage": eff_per,
                "orderBy": "name",
                "orderDirection": "asc",
            },
            timeout=timeout,
        )
        if not ok:
            # Return partial results already collected rather than discarding earlier pages.
            if all_items:
                return True, all_items, max(total, len(all_items)), ""
            return False, [], 0, str(res)

        page_items = extract_mealie_items(res)
        page_total = extract_mealie_total(res)
        if page == 1:
            total = page_total
        for item in page_items:
            key = str(item.get("id") or item.get("slug") or "")
            if key and key in seen_ids:
                continue
            if key:
                seen_ids.add(key)
            all_items.append(item)

        if len(page_items) < eff_per or (total > 0 and len(all_items) >= total):
            break

    return True, all_items, max(total, len(all_items)), ""


async def async_delete_recipe(hass: HomeAssistant, slug_or_id: str) -> tuple[bool, str]:
    """Delete a recipe from Mealie v3 by slug or ID."""
    clean = str(slug_or_id or "").strip()
    if not clean:
        return False, "slug is required"
    ok, _, res = await async_mealie_request(
        hass,
        "DELETE",
        f"/api/recipes/{url_quote(clean, safe='')}",
        timeout=15.0,
    )
    if not ok:
        return False, str(res)
    return True, ""


async def _async_fetch_text_url(
    hass: HomeAssistant,
    url: str,
    *,
    timeout: float = 20.0,
) -> tuple[bool, str, str]:
    """Fetch raw XML/HTML text from an external recipe site for sitemap discovery."""
    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; HomeHubRecipeImporter/1.0)",
        "Accept": "application/xml, text/xml, text/html, */*;q=0.8",
    }
    try:
        async with _pooled_session(hass) as session:
            async with session.get(
                url,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
                allow_redirects=True,
            ) as resp:
                if 200 <= resp.status < 300:
                    return True, await resp.text(), ""
                return False, "", f"HTTP {resp.status} fetching {url}"
    except asyncio.TimeoutError:
        return False, "", f"Timed out fetching {url}"
    except Exception as err:
        return False, "", f"Failed fetching {url}: {err}"


async def async_fetch_sitemap_recipe_urls(
    hass: HomeAssistant,
    site_or_sitemap_url: str,
    *,
    timeout: float = 20.0,
) -> tuple[bool, list[str], str, str]:
    """Discover all recipe URLs from a site or XML sitemap URL.

    Accepts either a direct recipe sitemap URL (e.g. ``https://downshiftology.com/recipes-sitemap.xml``),
    a ``sitemap_index.xml``, or a root website URL (``https://downshiftology.com/``).
    Returns ``(ok, recipe_urls, resolved_sitemap_url, error)``.
    """
    raw = str(site_or_sitemap_url or "").strip()
    if not raw:
        return False, [], "", "Sitemap or website URL is required"
    if not raw.startswith(("http://", "https://")):
        raw = f"https://{raw}"

    candidates: list[str] = []
    if raw.lower().endswith(".xml"):
        candidates.append(raw)
    else:
        base = raw.rstrip("/")
        # Probe WordPress/Yoast recipe-specific sitemaps before falling back to generic indexes.
        candidates.extend([
            f"{base}/recipes-sitemap.xml",
            f"{base}/sitemap_index.xml",
            f"{base}/sitemap.xml",
        ])

    last_err = "Could not locate recipe sitemap"
    for cand in candidates:
        ok, xml_text, err = await _async_fetch_text_url(hass, cand, timeout=timeout)
        if not ok or not xml_text.strip():
            last_err = err or last_err
            continue
        kind, urls = parse_sitemap_xml(xml_text)
        if kind == "urlset" and urls:
            return True, urls, cand, ""
        if kind == "index" and urls:
            # Cap child sitemap fetches to 6 to keep bulk discovery latency bounded on large blogs.
            child_maps = choose_recipe_child_sitemaps(urls)[:6]
            merged: list[str] = []
            seen: set[str] = set()
            resolved = cand
            for child_url in child_maps:
                c_ok, c_xml, _ = await _async_fetch_text_url(hass, child_url, timeout=timeout)
                if not c_ok or not c_xml.strip():
                    continue
                _, c_urls = parse_sitemap_xml(c_xml)
                if c_urls:
                    resolved = child_url if len(child_maps) == 1 else cand
                    for u in c_urls:
                        nk = normalize_source_url(u)
                        if nk and nk not in seen:
                            seen.add(nk)
                            merged.append(u)
            if merged:
                return True, merged, resolved, ""

    return False, [], "", last_err
