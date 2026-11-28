"""Meal Planning & Recipe Book domain orchestrator (action=meals_hub).

Treats Mealie v3 as the single source of truth for recipes, metadata, tools,
and meal plans while caching a fast searchable Recipe Book index in
``/config/.storage/meals_hub.json`` (15-minute TTL + debounced push-sync
webhook ``home_hub_mealie_sync``).

Owns:
- Single-source-of-truth Mealie enrichment pipeline (Gemini + deterministic
  categories/tags/tools, salt/pepper splitting, multi-recipe WPRM auto-split,
  and non-recipe how-to exclusion) patched directly back to Mealie.
- Persistent Recipe Book index & background detail indexer with automatic
  Walmart grocery catalog alignment and missing-ingredient bulk review.
- Bulk XML sitemap importer with URL/slug deduplication, bounded waves, live
  progress polling, and graceful stop.
- Meal Calendar CRUD, AI Day/Week cookbook-only meal planner, Gemini AI Chef
  recipe generator, and HA WebSocket services (``meals_save_recipe``,
  ``meals_bulk_plan``, ``meals_walmart_align_bulk``) for large payloads.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from aiohttp import ClientTimeout, web
from homeassistant.core import HomeAssistant, SupportsResponse

from . import shopping
from .connections import gemini as gemini_conn, mealie as mealie_conn
from .helpers.meals_helpers import (
    COURSE_TYPES,
    DEFAULT_DOWNSHIFTOLOGY_SITEMAP,
    DIET_ID_TO_MEALIE_TAG,
    DIET_TAGS,
    KITCHEN_TOOLS,
    MEALIE_MEANT_FOR_CATEGORIES,
    PROTEIN_ID_TO_MEALIE_TAG,
    PROTEIN_TYPES,
    aggregate_missing_walmart_ingredients,
    align_ingredients_to_walmart,
    build_deterministic_mealie_enrichment,
    build_dynamic_mealie_taxonomies,
    build_indexed_recipe,
    build_walmart_cart_url,
    build_walmart_catalog_index,
    compute_recipe_walmart_stats,
    compute_top_missing_on_hand_tools,
    dedupe_paired_mealie_ingredients,
    dedupe_paired_mealie_instructions,
    detect_all_mealie_tools,
    detect_courses,
    detect_proteins,
    extract_on_hand_tool_ids,
    extract_source_domain,
    extract_walmart_html_metadata,
    extract_wprm_multi_recipes_from_html,
    filter_and_sort_recipes,
    is_non_recipe_howto_recipe,
    is_non_recipe_howto_url,
    normalize_ingredient_for_walmart,
    normalize_mealie_timestamp,
    normalize_source_url,
    parse_walmart_product_url,
    recipe_needs_mealie_enrichment,
    resolve_tool_alternatives,
    split_mealie_recipe_ingredients,
)
from .helpers.meals_planner_helpers import (
    build_ai_plan_dates,
    build_alternatives_by_slot,
    build_fallback_ai_meal_plan,
    filter_recipes_for_ai_plan,
    parse_ai_plan_spec,
    select_candidate_pool_for_prompt,
    validate_and_hydrate_ai_plan,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _pooled_session,
    async_load_storage_json,
    async_save_storage_json,
    now_ny,
)

STORAGE_FILE = "meals_hub.json"
MEALS_ENGINE_VER = 4
_INDEX_SYNC_TTL_SEC = 900.0
_WEBHOOK_ID = "home_hub_mealie_sync"
_WEBHOOK_DEBOUNCE_SEC = 2.0


# ---------------------------------------------------------------------------
# Persistent Store & Background Job State
# ---------------------------------------------------------------------------


def _now_ts() -> int:
    """Return the current local epoch timestamp as whole seconds.

    Returns:
        Integer Unix timestamp derived from ``now_ny()``.
    """
    return int(now_ny().timestamp())


def _default_store() -> dict[str, Any]:
    """Build a fresh, empty ``meals_hub`` persistent storage dictionary.

    Returns:
        Default store schema containing ``version``, ``favorites``, ``index``,
        ``walmart_overrides``, ``last_sync_ts``, and ``last_import``.
    """
    return {
        "version": 1,
        "favorites": [],
        "index": {},
        "walmart_overrides": {},
        "last_sync_ts": 0,
        "last_import": None,
    }


def _get_lock(hass: HomeAssistant) -> asyncio.Lock:
    """Return the per-HA-instance ``asyncio.Lock`` guarding ``meals_hub`` store writes.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Shared ``asyncio.Lock`` stored under ``hass.data[DOMAIN]["meals_hub_lock"]``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    lock = domain_data.get("meals_hub_lock")
    if lock is None:
        lock = asyncio.Lock()
        domain_data["meals_hub_lock"] = lock
    return lock


async def _load_store(hass: HomeAssistant) -> dict[str, Any]:
    """Return the cached ``meals_hub`` store, hydrating and sanitizing from disk on cold start.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Normalized ``meals_hub`` store dict cached under
        ``hass.data[DOMAIN]["meals_hub_store"]``.

    Side effects:
        Reads ``/config/.storage/home_hub.meals_hub.json`` (with legacy
        fallback) on cache miss and populates ``hass.data``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    cached = domain_data.get("meals_hub_store")
    if isinstance(cached, dict) and isinstance(cached.get("index"), dict):
        return cached

    # Cold start: read persisted store and defensively sanitize every top-level field
    raw = await async_load_storage_json(hass, STORAGE_FILE, _default_store)
    store = _default_store()
    if isinstance(raw, dict):
        if isinstance(raw.get("favorites"), list):
            store["favorites"] = [str(x).strip() for x in raw["favorites"] if str(x).strip()]
        if isinstance(raw.get("index"), dict):
            store["index"] = {
                str(k): v for k, v in raw["index"].items() if isinstance(v, dict) and k
            }
        if isinstance(raw.get("walmart_overrides"), dict):
            store["walmart_overrides"] = {
                str(k): v for k, v in raw["walmart_overrides"].items() if isinstance(v, dict) and k
            }
        if isinstance(raw.get("last_sync_ts"), (int, float)):
            store["last_sync_ts"] = int(raw["last_sync_ts"])
        if isinstance(raw.get("last_import"), dict):
            store["last_import"] = dict(raw["last_import"])

    domain_data["meals_hub_store"] = store
    return store


async def _save_store(hass: HomeAssistant, store: dict[str, Any]) -> None:
    """Update the in-memory ``meals_hub`` cache and atomically persist to ``.storage``.

    Args:
        hass: Active Home Assistant instance.
        store: Full ``meals_hub`` store dictionary to cache and save.

    Returns:
        None.

    Side effects:
        Updates ``hass.data[DOMAIN]["meals_hub_store"]`` and performs an atomic
        write to ``.storage/home_hub.meals_hub.json``.
    """
    hass.data.setdefault(DOMAIN, {})["meals_hub_store"] = store
    await async_save_storage_json(hass, STORAGE_FILE, store)


def _get_indexer_state(hass: HomeAssistant) -> dict[str, Any]:
    """Return the mutable live progress dictionary for the background detail indexer.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Dict tracking ``running``, ``total``, ``processed``, ``started_at``,
        ``finished_at``, and ``error``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    state = domain_data.get("meals_indexer_state")
    if not isinstance(state, dict):
        state = {
            "running": False,
            "total": 0,
            "processed": 0,
            "started_at": 0,
            "finished_at": 0,
            "error": "",
        }
        domain_data["meals_indexer_state"] = state
    return state


def _get_import_state(hass: HomeAssistant) -> dict[str, Any]:
    """Return the mutable live progress dictionary for the background sitemap importer.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Dict tracking run flags, counters (``total_found``, ``already_existing``,
        ``queued``, ``imported``, ``failed``, ``skipped``), ``current_url``,
        rolling ``recent_imported``/``recent_errors`` lists, timestamps, and
        ``error``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    state = domain_data.get("meals_import_state")
    if not isinstance(state, dict):
        state = {
            "running": False,
            "stop_requested": False,
            "sitemap_url": DEFAULT_DOWNSHIFTOLOGY_SITEMAP,
            "total_found": 0,
            "already_existing": 0,
            "queued": 0,
            "imported": 0,
            "failed": 0,
            "skipped": 0,
            "current_url": "",
            "recent_imported": [],
            "recent_errors": [],
            "started_at": 0,
            "finished_at": 0,
            "error": "",
        }
        domain_data["meals_import_state"] = state
    return state


def _public_import_state(hass: HomeAssistant) -> dict[str, Any]:
    """Return a shallow API-safe snapshot of sitemap import progress.

    Trims ``recent_imported`` and ``recent_errors`` to their latest 10 entries
    so status polling responses stay compact.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Copied import-state dict suitable for JSON serialization.
    """
    st = dict(_get_import_state(hass))
    st["recent_imported"] = list(st.get("recent_imported") or [])[-10:]
    st["recent_errors"] = list(st.get("recent_errors") or [])[-10:]
    return st


# ---------------------------------------------------------------------------
# Recipe Book Sync & Background Detail Indexer
# ---------------------------------------------------------------------------

async def _sync_recipe_list_into_index(
    hass: HomeAssistant,
    *,
    force_full: bool = False,
) -> tuple[bool, int, list[str], str]:
    """Fetch all recipe summaries from Mealie and merge them into the local index.

    Preserves previously cached detail fields (ingredients, tools, Walmart
    stats) during summary refresh so UI percentages never regress to zero,
    prunes recipes deleted from Mealie, and returns the list of slugs that
    need a full detail fetch.

    Args:
        hass: Active Home Assistant instance.
        force_full: When ``True``, queues every recipe slug for a full detail
            refresh regardless of cached timestamps.

    Returns:
        Tuple ``(ok, total_recipes, slugs_needing_detail, error)``.

    Side effects:
        Updates and persists ``.storage/home_hub.meals_hub.json`` under lock.
    """
    ok, raw_items, total, err = await mealie_conn.async_list_all_recipes_raw(hass)
    if not ok:
        return False, 0, [], err

    needs_detail: list[str] = []
    async with _get_lock(hass):
        store = await _load_store(hass)
        idx: dict[str, dict[str, Any]] = store.setdefault("index", {})
        live_ids: set[str] = set()

        for raw in raw_items:
            rid = str(raw.get("id") or raw.get("slug") or "").strip()
            slug = str(raw.get("slug") or "").strip()
            if not rid:
                continue
            live_ids.add(rid)
            # ALWAYS preserve cached ingredient_lines & detail fields so live counts NEVER drop to 0% during refresh!
            existing = idx.get(rid)
            raw_updated = normalize_mealie_timestamp(raw.get("updatedAt") or raw.get("dateUpdated") or "")
            existing_updated = normalize_mealie_timestamp((existing or {}).get("updated_at") or "")
            updated_changed = bool(raw_updated and existing_updated and raw_updated != existing_updated)

            entry = build_indexed_recipe(raw, existing=existing)
            idx[rid] = entry
            # Queue detail fetch for newly discovered, modified, or force-refreshed recipes
            if slug and (not entry.get("has_detail") or updated_changed or force_full):
                needs_detail.append(slug)

        # Prune deleted recipes from local index
        stale_keys = [k for k in list(idx.keys()) if k not in live_ids]
        for sk in stale_keys:
            idx.pop(sk, None)

        store["last_sync_ts"] = _now_ts()
        await _save_store(hass, store)

    return True, max(total, len(live_ids)), needs_detail, ""


async def _async_classify_recipe_with_gemini(
    hass: HomeAssistant,
    raw_rec: dict[str, Any],
) -> dict[str, list[str]] | None:
    """Classify a Mealie recipe's categories, diets, and kitchen tools via Gemini.

    Sends compact recipe metadata, ingredients, and instructions to Gemini and
    strictly validates the returned JSON against canonical Mealie category and
    diet allow-lists.

    Args:
        hass: Active Home Assistant instance.
        raw_rec: Full Mealie recipe payload dict.

    Returns:
        Dict with keys ``categories``, ``diets``, and ``tools`` on valid
        classification, or ``None`` if Gemini errors or returns no valid
        categories.
    """
    name = str(raw_rec.get("name") or "").strip()
    if not name:
        return None
    # Build bounded context excerpts so Gemini prompt size stays fast and predictable
    desc = str(raw_rec.get("description") or "").strip()[:240]
    org_url = str(raw_rec.get("orgURL") or "").strip()
    ings = [
        str(i.get("display") or i.get("note") or i.get("originalText") or "").strip()
        for i in (raw_rec.get("recipeIngredient") or [])
        if isinstance(i, dict)
    ]
    insts = [
        str(s.get("text") or "").strip()
        for s in (raw_rec.get("recipeInstructions") or [])
        if isinstance(s, dict)
    ]
    ing_blob = "; ".join(x for x in ings if x)[:900]
    inst_blob = " ".join(x for x in insts if x)[:1200]
    valid_cats = ", ".join(MEALIE_MEANT_FOR_CATEGORIES)
    valid_diets = ", ".join(DIET_ID_TO_MEALIE_TAG.values())

    prompt = (
        f"Classify this recipe for a Mealie server.\n"
        f"Title: {name}\n"
        f"URL: {org_url}\n"
        f"Description: {desc}\n"
        f"Ingredients: {ing_blob}\n"
        f"Instructions: {inst_blob}\n\n"
        f"Return ONLY valid JSON:\n"
        f'{{"meant_for": [...], "diets": [...], "tools": [...]}}\n'
        f"Rules:\n"
        f"- `meant_for`: 1+ values strictly from [{valid_cats}]. Combinations encouraged (e.g. [\"Lunch\", \"Dinner\"] or [\"Drink\", \"Alcohol\"]). "
        f"Only tag \"Alcohol\" for alcoholic beverages/cocktails (never dinner sauces with cooked wine). Never tag pure sauces/sides/desserts/drinks as \"Dinner\".\n"
        f"- `diets`: values strictly from [{valid_diets}]. If URL is downshiftology.com, ALWAYS include \"Gluten-Free\".\n"
        f"- `tools`: Title Case list of ONLY genuinely needed kitchen tools from the recipe instructions/ingredients — "
        f"appliances (Oven, Stovetop, Blender, Immersion Blender, Food Processor, Slow Cooker, Instant Pot, Air Fryer, Microwave, Grill, Stand Mixer, Hand Mixer, No-Cook), "
        f"cookware/bakeware (Skillet, Dutch Oven, Saucepan, Stockpot, Sheet Pan, Baking Dish, Muffin Tin, Loaf Pan, Cake Pan, Pie Dish, etc.), "
        f"and measuring/prep utensils (Measuring Cups, Measuring Spoons, Mixing Bowl, Cutting Board, Chef's Knife, Colander, Whisk, Spatula, etc.). "
        f"CRITICAL TOOL RULES: (1) NEVER tag Oven just because a recipe uses a Dutch oven on the stovetop! "
        f"(2) When instructions offer an 'or' / 'alternatively' choice (e.g. 'large pot or Dutch oven', 'immersion blender or blender', 'cast iron or skillet'), pick ONLY the simpler, less exotic common tool (Stockpot, Blender, Skillet) — NEVER include both! "
        f"(3) NEVER invent unmentioned utensils (no Wooden Spoon just for 'stir', no Ladle just for soup, no Citrus Juicer just for lemon/lime juice, no Garlic Press just for minced garlic, no Vegetable Peeler for peeled shrimp/garlic)."
    )
    parsed, err = await gemini_conn.async_gemini_generate_json(
        hass,
        prompt,
        temperature=0.15,
        timeout=20.0,
    )
    if err or not isinstance(parsed, dict):
        return None

    # Validate and canonicalize Gemini outputs against strict Mealie vocabularies
    cat_map = {c.lower(): c for c in MEALIE_MEANT_FOR_CATEGORIES}
    diet_map = {d.lower(): d for d in DIET_ID_TO_MEALIE_TAG.values()}

    cats = []
    for c in parsed.get("meant_for") or []:
        canon = cat_map.get(str(c or "").strip().lower())
        if canon and canon not in cats:
            cats.append(canon)
    if not cats:
        return None

    diets = []
    for d in parsed.get("diets") or []:
        canon = diet_map.get(str(d or "").strip().lower())
        if canon and canon not in diets:
            diets.append(canon)

    tools = []
    seen_t: set[str] = set()
    for t in parsed.get("tools") or []:
        clean_t = str(t or "").strip()
        if clean_t and len(clean_t) <= 40 and clean_t.lower() not in seen_t:
            seen_t.add(clean_t.lower())
            tools.append(clean_t)

    return {"categories": cats, "diets": diets, "tools": tools}


async def async_enrich_recipe_in_mealie(
    hass: HomeAssistant,
    slug: str,
    *,
    recipe_data: dict[str, Any] | None = None,
    use_ai: bool = True,
) -> tuple[bool, bool, dict[str, Any] | None, str]:
    """Enrich a Mealie recipe in place so Mealie remains the single source of truth.

    Combines Gemini classification (when ``use_ai=True``) with deterministic
    ``meals_helpers`` course/protein/tool detection, resolves ``or`` tool
    alternatives, deduplicates paired WPRM ingredient/instruction rows, splits
    combined salt-and-pepper lines, and PATCHes all updates directly back to
    Mealie.

    Args:
        hass: Active Home Assistant instance.
        slug: Mealie recipe slug to enrich.
        recipe_data: Optional already-fetched Mealie recipe dict to avoid an
            extra GET round-trip.
        use_ai: Whether to invoke Gemini classification before falling back to
            deterministic rules.

    Returns:
        Tuple ``(ok, changed, updated_recipe_dict, error)`` from
        ``mealie_conn.async_sync_recipe_metadata_to_mealie``.

    Side effects:
        PATCHes recipe categories, tags, tools, ingredients, and instructions
        directly on the Mealie v3 server.
    """
    rec = recipe_data
    if not isinstance(rec, dict):
        ok_g, fetched = await mealie_conn.async_get_recipe(hass, slug, timeout=15.0)
        if not ok_g or not isinstance(fetched, dict):
            return False, False, None, str(fetched or "Recipe not found")
        rec = fetched

    eff_slug = str(rec.get("slug") or slug or "").strip()
    if not eff_slug:
        return False, False, rec, "slug is required"

    # Compute deterministic baseline and optional Gemini AI classification
    det_plan = build_deterministic_mealie_enrichment(rec)
    ai_plan = await _async_classify_recipe_with_gemini(hass, rec) if use_ai else None

    categories = list(ai_plan["categories"]) if (ai_plan and ai_plan.get("categories")) else list(det_plan["categories"])
    diets_list = list(ai_plan["diets"]) if ai_plan else []
    # Guarantee downshiftology.com -> Gluten-Free always
    domain, _ = extract_source_domain(rec.get("orgURL") or "")
    if domain == "downshiftology.com" and "Gluten-Free" not in diets_list:
        diets_list.insert(0, "Gluten-Free")
    # Merge deterministic diet tags if AI was not used
    if not ai_plan:
        diets_list = [t for t in det_plan["tags"] if t in DIET_ID_TO_MEALIE_TAG.values()]

    ing_texts = [
        str(i.get("display") or i.get("note") or i.get("originalText") or "").strip()
        for i in (rec.get("recipeIngredient") or [])
        if isinstance(i, dict)
    ]
    inst_texts = [
        str(s.get("text") or "").strip()
        for s in (rec.get("recipeInstructions") or [])
        if isinstance(s, dict)
    ]
    proteins = detect_proteins(
        str(rec.get("name") or ""),
        ingredients_text=" ".join(ing_texts),
        tags_text=str(rec.get("description") or ""),
        has_ingredients=bool(ing_texts),
    )

    # Assemble canonical Mealie tags: categories + Salad/Soup sub-courses + diets + proteins
    tags: list[str] = list(categories)
    desc_courses = detect_courses(
        str(rec.get("name") or ""),
        description=str(rec.get("description") or ""),
        proteins=proteins,
        ingredients_count=len(ing_texts),
    )
    if "salad" in desc_courses and "Salad" not in tags:
        tags.append("Salad")
    if "soup" in desc_courses and "Soup" not in tags:
        tags.append("Soup")
    for dt in diets_list:
        if dt not in tags:
            tags.append(dt)
    for p in proteins:
        pt = PROTEIN_ID_TO_MEALIE_TAG.get(p)
        if pt and pt not in tags:
            tags.append(pt)

    # Combine AI tools + deterministic utensils (resolving 'or' alternatives & dropping false Oven/hallucinations)
    inst_joined = " ".join(inst_texts)
    tools = resolve_tool_alternatives(
        list(ai_plan.get("tools") if ai_plan else []) + detect_all_mealie_tools(inst_joined, " ".join(ing_texts)),
        inst_joined,
    )
    # Tag No-Cook when instructions are present and no heating appliance is required
    heat_names = {"oven", "stovetop", "slow cooker", "instant pot", "air fryer", "microwave", "grill", "waffle maker"}
    if not any(t.lower() in heat_names for t in tools) and inst_joined.strip():
        tools.append("No-Cook")

    # Normalize duplicated WPRM pairs and split combined salt/pepper lines before patching Mealie
    deduped_ings, dup_ing_cnt = dedupe_paired_mealie_ingredients(rec.get("recipeIngredient"))
    updated_ings, split_cnt = split_mealie_recipe_ingredients(deduped_ings)
    deduped_insts, dup_inst_cnt = dedupe_paired_mealie_instructions(rec.get("recipeInstructions"))

    return await mealie_conn.async_sync_recipe_metadata_to_mealie(
        hass,
        eff_slug,
        recipe_data=rec,
        categories=categories,
        tags=tags,
        tools=tools,
        recipe_ingredients=updated_ings if (dup_ing_cnt > 0 or split_cnt > 0) else None,
        recipe_instructions=deduped_insts if dup_inst_cnt > 0 else None,
        replace_categories=True,
        replace_tools=True,
        timeout=15.0,
    )


async def _run_background_detail_indexer(
    hass: HomeAssistant,
    slugs: list[str],
) -> None:
    """Fetch full recipe details in batches, auto-enrich in Mealie, and update the local index.

    Runs as a single background HA task, updates ``meals_indexer_state`` after
    each batch of 16 recipes, persists updated index entries atomically, and
    recomputes Walmart coverage statistics on completion.

    Args:
        hass: Active Home Assistant instance.
        slugs: List of Mealie recipe slugs requiring full detail indexing.

    Returns:
        None.

    Side effects:
        PATCHes un-enriched recipes back to Mealie, writes updated entries to
        ``.storage/home_hub.meals_hub.json``, and triggers Walmart alignment.
    """
    state = _get_indexer_state(hass)
    state.update({
        "running": True,
        "total": len(slugs),
        "processed": 0,
        "started_at": _now_ts(),
        "finished_at": 0,
        "error": "",
    })
    try:
        batch_size = 16
        for start in range(0, len(slugs), batch_size):
            chunk = slugs[start : start + batch_size]
            details = await mealie_conn.async_fetch_recipes_batch(
                hass,
                chunk,
                concurrency=8,
                timeout=15.0,
            )
            # Auto-enrich any new/un-enriched Mealie recipes (categories, tags, tools, salt/pepper split)
            # even when imported directly in Mealie's own UI!
            normalized_details: list[dict[str, Any]] = []
            for rec in details:
                if not isinstance(rec, dict):
                    continue
                r_slug = str(rec.get("slug") or "").strip()
                if r_slug and recipe_needs_mealie_enrichment(rec):
                    e_ok, _e_chg, e_rec, _ = await async_enrich_recipe_in_mealie(
                        hass,
                        r_slug,
                        recipe_data=rec,
                        use_ai=True,
                    )
                    if e_ok and isinstance(e_rec, dict):
                        rec = e_rec
                else:
                    # Still enforce ingredient deduplication and salt/pepper splitting on already-enriched recipes
                    deduped_ings, dup_ing_cnt = dedupe_paired_mealie_ingredients(rec.get("recipeIngredient"))
                    updated_ings, split_cnt = split_mealie_recipe_ingredients(deduped_ings)
                    deduped_insts, dup_inst_cnt = dedupe_paired_mealie_instructions(rec.get("recipeInstructions"))
                    if (dup_ing_cnt > 0 or split_cnt > 0 or dup_inst_cnt > 0) and r_slug:
                        p_ok, _p_chg, p_rec, _ = await mealie_conn.async_sync_recipe_metadata_to_mealie(
                            hass,
                            r_slug,
                            recipe_data=rec,
                            recipe_ingredients=updated_ings if (dup_ing_cnt > 0 or split_cnt > 0) else None,
                            recipe_instructions=deduped_insts if dup_inst_cnt > 0 else None,
                            timeout=12.0,
                        )
                        if p_ok and isinstance(p_rec, dict):
                            rec = p_rec
                normalized_details.append(rec)

            # Persist the processed batch under lock so concurrent reads see fresh progress
            changed = False
            async with _get_lock(hass):
                store = await _load_store(hass)
                idx = store.setdefault("index", {})
                for rec in normalized_details:
                    rid = str(rec.get("id") or rec.get("slug") or "").strip()
                    if not rid:
                        continue
                    idx[rid] = build_indexed_recipe(rec, existing=idx.get(rid))
                    changed = True
                if changed:
                    await _save_store(hass, store)
            state["processed"] = min(len(slugs), start + len(chunk))
            await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        state["error"] = "Cancelled"
        raise
    except Exception as err:
        _LOGGER.debug("Meals background indexer error: %s", err)
        state["error"] = str(err)
    finally:
        state["running"] = False
        state["finished_at"] = _now_ts()
        # Recompute Walmart coverage percentages once new recipe details land in the index
        try:
            await _align_all_indexed_recipes_to_walmart(hass)
        except Exception:
            pass


def _schedule_detail_indexer(hass: HomeAssistant, slugs: list[str]) -> bool:
    """Kick off background detail indexing if slugs remain and no indexer task is active.

    Args:
        hass: Active Home Assistant instance.
        slugs: Recipe slugs queued for background detail fetching.

    Returns:
        ``True`` if a new background task was scheduled, ``False`` if ``slugs``
        is empty or an indexer task is already running.

    Side effects:
        Creates an HA background task and stores its handle under
        ``hass.data[DOMAIN]["meals_indexer_task"]``.
    """
    if not slugs:
        return False
    domain_data = hass.data.setdefault(DOMAIN, {})
    existing_task = domain_data.get("meals_indexer_task")
    if existing_task is not None and not existing_task.done():
        return False
    task = hass.async_create_task(_run_background_detail_indexer(hass, list(slugs)))
    domain_data["meals_indexer_task"] = task
    return True


async def _ensure_index_fresh(
    hass: HomeAssistant,
    *,
    force: bool = False,
    force_full: bool = False,
) -> dict[str, Any]:
    """Ensure the local recipe index is within TTL and schedule detail indexing if needed.

    Args:
        hass: Active Home Assistant instance.
        force: Force a Mealie summary list refresh regardless of TTL.
        force_full: Force both a summary refresh and full detail re-fetch for
            all recipes.

    Returns:
        Up-to-date ``meals_hub`` store dictionary.

    Side effects:
        May sync from Mealie, write ``.storage/home_hub.meals_hub.json``, and
        spawn ``_run_background_detail_indexer`` for unindexed slugs.
    """
    store = await _load_store(hass)
    idx = store.get("index") or {}
    age = time.time() - float(store.get("last_sync_ts") or 0)
    if force or force_full or not idx or age > _INDEX_SYNC_TTL_SEC:
        ok, _total, needs_detail, _err = await _sync_recipe_list_into_index(hass, force_full=force_full)
        if ok and needs_detail:
            _schedule_detail_indexer(hass, needs_detail)
        store = await _load_store(hass)
    else:
        # Even when summaries are fresh, finish detailing any entries lacking full metadata
        unindexed = [
            str(r.get("slug") or "")
            for r in idx.values()
            if isinstance(r, dict) and r.get("slug") and not r.get("has_detail")
        ]
        if unindexed:
            _schedule_detail_indexer(hass, unindexed)
    return store


# ---------------------------------------------------------------------------
# Bulk Sitemap Importer (Downshiftology 100% Gluten-Free & Any Recipe Site)
# ---------------------------------------------------------------------------

async def _collect_existing_mealie_keys(hass: HomeAssistant) -> tuple[set[str], set[str], int]:
    """Collect normalized ``orgURL`` values and lowercase slugs across all Mealie recipes.

    Merges live Mealie summary listings with cached local index entries because
    some Mealie list endpoints omit ``orgURL`` until recipe detail is fetched.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Tuple ``(normalized_org_urls, existing_slugs, total_count)``.
    """
    store = await _load_store(hass)
    ok, raw_items, total, _ = await mealie_conn.async_list_all_recipes_raw(hass)
    org_urls: set[str] = set()
    slugs: set[str] = set()

    source_list = raw_items if ok else list((store.get("index") or {}).values())
    for item in source_list:
        if not isinstance(item, dict):
            continue
        nu = normalize_source_url(item.get("orgURL"))
        if nu:
            org_urls.add(nu)
        sl = str(item.get("slug") or "").strip().lower()
        if sl:
            slugs.add(sl)

    # Also merge orgURLs already captured in local index (since Mealie list summary may omit orgURL on some versions)
    for cached in (store.get("index") or {}).values():
        if not isinstance(cached, dict):
            continue
        nu = normalize_source_url(cached.get("orgURL"))
        if nu:
            org_urls.add(nu)
        sl = str(cached.get("slug") or "").strip().lower()
        if sl:
            slugs.add(sl)

    return org_urls, slugs, max(total, len(source_list))


def _url_already_in_mealie(url: str, org_urls: set[str], slugs: set[str]) -> bool:
    """Check whether a candidate recipe URL already exists in Mealie by ``orgURL`` or slug.

    Args:
        url: Candidate recipe page URL discovered from a sitemap.
        org_urls: Set of normalized source URLs already stored in Mealie.
        slugs: Set of lowercase recipe slugs already stored in Mealie.

    Returns:
        ``True`` if the URL or its trailing path slug matches an existing
        Mealie recipe, otherwise ``False``.
    """
    norm = normalize_source_url(url)
    if norm and norm in org_urls:
        return True
    # Also match final URL path segment against existing Mealie slugs (e.g. /recipes/stuffed-mushrooms/)
    path_seg = norm.rsplit("/", 1)[-1] if "/" in norm else ""
    if path_seg and path_seg in slugs:
        return True
    return False


async def _cmd_sitemap_preview(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Preview a recipe sitemap by diffing discovered URLs against existing Mealie recipes.

    Args:
        hass: Active Home Assistant instance.
        params: Command parameters accepting optional ``url`` or
            ``sitemap_url`` (defaults to ``DEFAULT_DOWNSHIFTOLOGY_SITEMAP``).

    Returns:
        Dict with ``ok``, ``sitemap_url``, ``total_found``,
        ``already_existing``, ``new_to_import``, ``mealie_total``, and
        ``sample_urls`` (up to 8 URLs), or ``{"ok": False, "error": ...}``.
    """
    target_url = str(params.get("url") or params.get("sitemap_url") or DEFAULT_DOWNSHIFTOLOGY_SITEMAP).strip()
    ok, urls, resolved_url, err = await mealie_conn.async_fetch_sitemap_recipe_urls(hass, target_url)
    if not ok:
        return {"ok": False, "error": err or "Could not fetch sitemap", "sitemap_url": target_url}

    org_urls, slugs, mealie_total = await _collect_existing_mealie_keys(hass)
    new_urls = [u for u in urls if not _url_already_in_mealie(u, org_urls, slugs)]
    already_existing = len(urls) - len(new_urls)

    return {
        "ok": True,
        "sitemap_url": resolved_url or target_url,
        "total_found": len(urls),
        "already_existing": already_existing,
        "new_to_import": len(new_urls),
        "mealie_total": mealie_total,
        "sample_urls": new_urls[:8],
    }


async def _run_sitemap_import_job(
    hass: HomeAssistant,
    *,
    sitemap_url: str,
    limit: int = 0,
    concurrency: int = 3,
) -> None:
    """Background task that imports new recipe URLs from a sitemap into Mealie.

    Deduplicates against live Mealie recipes, processes pending URLs in bounded
    waves of 15 with concurrency throttling, auto-splits multi-recipe WPRM pages,
    deletes non-recipe how-to guides, enriches every imported recipe directly
    in Mealie, and batches local index persistence.

    Args:
        hass: Active Home Assistant instance.
        sitemap_url: XML sitemap URL to crawl for recipe links.
        limit: Optional cap on number of new URLs to import (``0`` = unlimited).
        concurrency: Max concurrent recipe imports (clamped to ``1..5``).

    Returns:
        None.

    Side effects:
        Mutates ``meals_import_state``, creates/enriches/deletes recipes in
        Mealie, and persists ``index`` and ``last_import`` to
        ``.storage/home_hub.meals_hub.json``.
    """
    state = _get_import_state(hass)
    state.update({
        "running": True,
        "stop_requested": False,
        "sitemap_url": sitemap_url,
        "total_found": 0,
        "already_existing": 0,
        "queued": 0,
        "imported": 0,
        "failed": 0,
        "skipped": 0,
        "current_url": "",
        "recent_imported": [],
        "recent_errors": [],
        "started_at": _now_ts(),
        "finished_at": 0,
        "error": "",
    })

    try:
        # Phase 1: Fetch sitemap URLs
        ok, urls, resolved_url, err = await mealie_conn.async_fetch_sitemap_recipe_urls(hass, sitemap_url)
        if not ok or not urls:
            state["error"] = err or "No recipe URLs found in sitemap"
            return

        state["sitemap_url"] = resolved_url or sitemap_url
        state["total_found"] = len(urls)

        # Phase 2: Ensure we have orgURLs for existing recipes so deduplication is rock-solid
        await _sync_recipe_list_into_index(hass, force_full=False)
        store = await _load_store(hass)
        unindexed_existing = [
            str(r.get("slug") or "")
            for r in (store.get("index") or {}).values()
            if isinstance(r, dict) and r.get("slug") and not r.get("orgURL") and not r.get("has_detail")
        ]
        if unindexed_existing:
            fetched = await mealie_conn.async_fetch_recipes_batch(hass, unindexed_existing[:200], concurrency=8, timeout=15.0)
            async with _get_lock(hass):
                store = await _load_store(hass)
                idx = store.setdefault("index", {})
                for rec in fetched:
                    if isinstance(rec, dict):
                        rid = str(rec.get("id") or rec.get("slug") or "").strip()
                        if rid:
                            idx[rid] = build_indexed_recipe(rec, existing=idx.get(rid))
                await _save_store(hass, store)

        # Phase 3: Diff sitemap URLs against Mealie and apply optional import limit
        org_urls, slugs, _ = await _collect_existing_mealie_keys(hass)
        pending: list[str] = []
        for u in urls:
            if _url_already_in_mealie(u, org_urls, slugs):
                state["already_existing"] += 1
            else:
                pending.append(u)

        if limit > 0:
            pending = pending[:limit]
        state["queued"] = len(pending)

        if not pending:
            return

        sem = asyncio.Semaphore(max(1, min(5, int(concurrency or 3))))
        pending_index_updates: list[dict[str, Any]] = []
        flush_lock = asyncio.Lock()

        async def _flush_index(force: bool = False) -> None:
            """Flush batched newly imported recipe index entries to ``.storage``.

            Args:
                force: When ``True``, flushes even if fewer than 8 entries are
                    buffered.

            Returns:
                None.
            """
            # Batch index writes every 8 imported recipes to avoid excessive .storage disk churn
            async with flush_lock:
                if not pending_index_updates or (not force and len(pending_index_updates) < 8):
                    return
                batch = list(pending_index_updates)
                pending_index_updates.clear()
            async with _get_lock(hass):
                st = await _load_store(hass)
                idx_map = st.setdefault("index", {})
                for rec_entry in batch:
                    rid = str(rec_entry.get("id") or rec_entry.get("slug") or "").strip()
                    if rid:
                        idx_map[rid] = rec_entry
                st["last_sync_ts"] = _now_ts()
                await _save_store(hass, st)

        async def _import_one(url: str) -> None:
            """Import, validate, enrich, and queue-index a single recipe URL.

            Respects ``stop_requested``, auto-splits bundled multi-recipe
            pages, retries once on transient HTTP/timeout errors, removes
            non-recipe how-to guides from Mealie, and updates job counters.

            Args:
                url: Candidate recipe page URL to import.

            Returns:
                None.
            """
            if state.get("stop_requested"):
                state["skipped"] += 1
                return
            async with sem:
                if state.get("stop_requested"):
                    state["skipped"] += 1
                    return
                state["current_url"] = url
                # Pre-import guard: detect bundled multi-recipe pages (e.g. Base + 3 Omelettes) and auto-split
                split_res = await _try_autosplit_import_url(hass, url)
                if split_res is not None:
                    created_recs = split_res.get("indexed_recipes") or []
                    for idx_rec in created_recs:
                        async with flush_lock:
                            pending_index_updates.append(idx_rec)
                        state["imported"] += 1
                        rec_list = state["recent_imported"]
                        rec_list.append({"slug": idx_rec["slug"], "name": idx_rec["name"], "url": url})
                        if len(rec_list) > 20:
                            del rec_list[:-20]
                    await _flush_index(force=False)
                    await asyncio.sleep(0.25)
                    return

                imp_ok, slug, imp_err = await mealie_conn.async_import_recipe_url(
                    hass,
                    url,
                    include_tags=False,
                    timeout=35.0,
                )
                # Retry once on transient network/timeout error
                if not imp_ok and not state.get("stop_requested") and any(
                    tok in str(imp_err or "").lower() for tok in ("timed out", "502", "503", "504", "connection")
                ):
                    await asyncio.sleep(1.5)
                    imp_ok, slug, imp_err = await mealie_conn.async_import_recipe_url(
                        hass,
                        url,
                        include_tags=False,
                        timeout=40.0,
                    )

                if imp_ok and slug:
                    det_ok, raw_det = await mealie_conn.async_get_recipe(hass, slug, timeout=15.0)
                    rec_name = slug
                    if det_ok and isinstance(raw_det, dict):
                        if not raw_det.get("orgURL"):
                            raw_det["orgURL"] = url
                        raw_ings = raw_det.get("recipeIngredient") or []
                        # Delete imported how-to articles immediately so they never pollute Mealie
                        if is_non_recipe_howto_recipe(
                            raw_det.get("name"),
                            url=url,
                            ingredients_count=len(raw_ings) if isinstance(raw_ings, list) else None,
                        ):
                            await mealie_conn.async_delete_recipe(hass, slug)
                            state["skipped"] += 1
                            await asyncio.sleep(0.25)
                            return
                        # Enrich newly imported recipe directly in Mealie before indexing locally
                        _, _, norm_rec, _ = await async_enrich_recipe_in_mealie(
                            hass,
                            slug,
                            recipe_data=raw_det,
                            use_ai=True,
                        )
                        if isinstance(norm_rec, dict):
                            raw_det = norm_rec
                        indexed = build_indexed_recipe(raw_det)
                        rec_name = indexed["name"]
                        async with flush_lock:
                            pending_index_updates.append(indexed)
                    state["imported"] += 1
                    rec_list = state["recent_imported"]
                    rec_list.append({"slug": slug, "name": rec_name, "url": url})
                    if len(rec_list) > 20:
                        del rec_list[:-20]
                    await _flush_index(force=False)
                else:
                    state["failed"] += 1
                    err_list = state["recent_errors"]
                    err_list.append({"url": url, "error": str(imp_err or "Import failed")[:160]})
                    if len(err_list) > 20:
                        del err_list[:-20]

                # Gentle pacing so external blog servers stay happy
                await asyncio.sleep(0.25)

        # Process in bounded waves so cancellation is immediate and memory stays tiny
        wave_size = 15
        for i in range(0, len(pending), wave_size):
            if state.get("stop_requested"):
                state["skipped"] += len(pending) - i
                break
            wave = pending[i : i + wave_size]
            await asyncio.gather(*(_import_one(u) for u in wave))

        await _flush_index(force=True)
    except asyncio.CancelledError:
        state["stop_requested"] = True
        raise
    except Exception as err:
        _LOGGER.debug("Sitemap bulk import error: %s", err)
        state["error"] = str(err)
    finally:
        # Always mark job stopped and persist the final import summary snapshot
        state["running"] = False
        state["current_url"] = ""
        state["finished_at"] = _now_ts()
        try:
            async with _get_lock(hass):
                st = await _load_store(hass)
                st["last_import"] = {
                    "sitemap_url": state["sitemap_url"],
                    "total_found": state["total_found"],
                    "already_existing": state["already_existing"],
                    "imported": state["imported"],
                    "failed": state["failed"],
                    "finished_at": state["finished_at"],
                }
                await _save_store(hass, st)
        except Exception:
            pass


# ---------------------------------------------------------------------------
# AI Chef (Gemini Recipe Generator)
# ---------------------------------------------------------------------------

async def _cmd_ai_suggest(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Generate a structured recipe draft via Gemini AI Chef normalized to Shopping Hub aisles.

    Args:
        hass: Active Home Assistant instance.
        params: Command parameters expecting ``meal`` (or ``q``) and optional
            ``dietary`` preference (defaults to ``"gluten-free"``).

    Returns:
        Dict ``{"ok": True, "recipe": {...}}`` containing ``name``,
        ``description``, ``servings``, ``prepTime``, ``cookTime``,
        ``totalTime``, ``tools``, normalized ``ingredients``, and
        ``instructions`` — or ``{"ok": False, "error": ...}``.
    """
    prompt_meal = str(params.get("meal") or params.get("q") or "").strip()
    dietary = str(params.get("dietary") or "gluten-free").strip()
    if not prompt_meal:
        return {"ok": False, "error": "Please enter a meal idea or ingredients"}

    prompt = (
        f"Create a delicious, practical family dinner/meal recipe for: '{prompt_meal}'.\n"
        f"Dietary preference: {dietary or 'gluten-free'}.\n"
        "Return ONLY valid JSON with this exact structure:\n"
        "{\n"
        '  "name": "Recipe Title",\n'
        '  "description": "1-2 sentence appetizing cookbook summary",\n'
        '  "servings": 4,\n'
        '  "prep_time": "15 min",\n'
        '  "cook_time": "25 min",\n'
        '  "total_time": "40 min",\n'
        '  "tools": ["Oven", "Skillet"],\n'
        '  "ingredients": [\n'
        '    {"name": "chicken thighs", "qty": "2 lbs", "aisle": "meat", "est_price": 7.99}\n'
        "  ],\n"
        '  "instructions": ["Step 1...", "Step 2..."]\n'
        "}\n"
        "Use aisles strictly from: produce, dairy, meat, bakery, frozen, pantry, drinks, snacks, other. "
        "Estimate realistic Upstate NY grocery prices (USD) for each ingredient."
    )
    parsed, err = await gemini_conn.async_gemini_generate_json(
        hass,
        prompt,
        temperature=0.35,
        timeout=35.0,
    )
    if err or not isinstance(parsed, dict):
        return {"ok": False, "error": err or "AI Chef could not generate a recipe right now"}

    # Normalize each generated ingredient against Shopping Hub aisle taxonomy and float pricing
    raw_ings = parsed.get("ingredients") if isinstance(parsed.get("ingredients"), list) else []
    ingredients: list[dict[str, Any]] = []
    for item in raw_ings:
        if not isinstance(item, dict):
            continue
        iname = str(item.get("name") or "").strip()
        if not iname:
            continue
        aisle = shopping._normalize_aisle(item.get("aisle"), iname)
        est_p = shopping._parse_float(item.get("est_price"))
        ingredients.append({
            "name": iname,
            "qty": str(item.get("qty") or "1").strip(),
            "aisle": aisle,
            "est_price": est_p,
        })

    raw_inst = parsed.get("instructions") if isinstance(parsed.get("instructions"), list) else []
    instructions = [str(st or "").strip() for st in raw_inst if str(st or "").strip()]

    return {
        "ok": True,
        "recipe": {
            "name": str(parsed.get("name") or prompt_meal).strip(),
            "description": str(parsed.get("description") or "").strip(),
            "servings": parsed.get("servings") or 4,
            "prepTime": str(parsed.get("prep_time") or "").strip(),
            "cookTime": str(parsed.get("cook_time") or "").strip(),
            "totalTime": str(parsed.get("total_time") or "").strip(),
            "tools": [str(t).strip() for t in (parsed.get("tools") or []) if str(t).strip()],
            "ingredients": ingredients,
            "instructions": instructions,
        },
    }


# ---------------------------------------------------------------------------
# AI Day/Week Meal Planner & Bulk Calendar Apply
# ---------------------------------------------------------------------------


async def _get_on_hand_tools_info(
    hass: HomeAssistant,
    *,
    force: bool = False,
) -> tuple[set[str], list[str]]:
    """Return ``(on_hand_tool_ids, sorted_on_hand_tool_names)`` from Mealie's tools API.

    Args:
        hass: Active Home Assistant instance.
        force: When ``True``, bypasses the connector's cached tools inventory.

    Returns:
        Tuple of normalized on-hand tool IDs and sorted display names (or
        ``(set(), [])`` if Mealie is unreachable).
    """
    try:
        inv = await mealie_conn.async_get_tools_inventory(hass, force=force)
    except Exception:
        return set(), []
    if not isinstance(inv, dict) or not inv.get("ok"):
        return set(), []
    return extract_on_hand_tool_ids(inv.get("tools") or [], inv.get("household_keys") or [])


async def _cmd_ai_plan(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Curate a 1-day or 7-day meal plan strictly from existing cookbook recipes.

    Applies hard dietary, ingredient-avoidance, protein, and kitchen-tool
    constraints deterministically before prompting Gemini so AI selections can
    only choose verified cookbook slugs, falling back to a deterministic
    cookbook planner if Gemini fails.

    Args:
        hass: Active Home Assistant instance.
        params: Planning options including ``specs``/``prompt``, ``scope``,
            ``start_date``, ``slots``, ``avoid_ingredients``,
            ``exclude_proteins``, ``include_proteins``, ``only_tools``,
            ``include_tools``, ``exclude_tools``, ``on_hand_tools``, ``diets``,
            ``max_minutes``, and ``favorites_first``.

    Returns:
        Dict containing ``ok``, ``scope``, ``start_date``, ``end_date``,
        ``slots``, ``chef_summary``, ``used_ai``, ``ai_note``,
        ``applied_constraints``, ``relaxed_notes``, ``matching_pool_count``,
        ``library_total``, hydrated ``days``, and ``alternatives_by_slot``.
    """
    store = await _ensure_index_fresh(hass, force=False)
    idx = store.get("index") or {}
    all_recipes = [r for r in idx.values() if isinstance(r, dict) and r.get("slug")]
    favs = set(store.get("favorites") or [])

    if not all_recipes:
        return {"ok": False, "error": "No recipes found in your cookbook yet. Sync or import recipes first."}

    # Parse structured and free-text constraints into a canonical planning spec
    spec = parse_ai_plan_spec(
        str(params.get("specs") or params.get("prompt") or ""),
        scope=str(params.get("scope") or "week"),
        slots=params.get("slots"),
        avoid_ingredients=params.get("avoid_ingredients"),
        exclude_proteins=params.get("exclude_proteins"),
        include_proteins=params.get("include_proteins"),
        only_tools=params.get("only_tools"),
        include_tools=params.get("include_tools"),
        exclude_tools=params.get("exclude_tools"),
        on_hand_tools=_parse_bool_param(params.get("on_hand_tools"), False),
        diets=params.get("diets"),
        max_minutes=params.get("max_minutes"),
        favorites_first=_parse_bool_param(params.get("favorites_first"), False),
    )
    oh_ids: set[str] = set()
    if spec.get("on_hand_tools"):
        oh_ids, _ = await _get_on_hand_tools_info(hass, force=False)
    dates = build_ai_plan_dates(
        str(params.get("start_date") or ""),
        spec["scope"],
        today=now_ny().date(),
    )
    needed = len(dates) * len(spec["slots"])
    # Hard-filter the cookbook before prompting Gemini so dietary/tool/avoidance rules are strictly enforced
    candidates, relaxed_notes, applied = filter_recipes_for_ai_plan(
        all_recipes,
        spec,
        favorite_ids=favs,
        on_hand_tool_ids=oh_ids,
        min_needed=needed,
    )
    if not candidates:
        return {
            "ok": False,
            "error": "No recipes in your cookbook match all of those strict specifications. Try broadening your kitchen tool or ingredient rules.",
            "applied_constraints": applied,
            "matching_pool_count": 0,
            "library_total": len(all_recipes),
        }

    # Narrow to a balanced <=65 recipe shortlist to fit comfortably in Gemini's context window
    shortlist = select_candidate_pool_for_prompt(
        candidates,
        slots=spec["slots"],
        num_days=len(dates),
        favorites_first=spec["favorites_first"],
        max_candidates=65,
    )

    # Compact catalog lines for Gemini prompt (every candidate is already 100% constraint-verified)
    catalog_lines: list[str] = []
    for r in shortlist:
        c_txt = ",".join(r.get("courses") or []) or "general"
        p_txt = ",".join(r.get("proteins") or []) or "any"
        t_txt = ",".join(r.get("tools") or []) or "any"
        tm = f"{r['total_minutes']}m" if r.get("total_minutes") else ""
        fav_mark = " ★" if r.get("is_favorite") else ""
        tm_part = f" | time:{tm}" if tm else ""
        catalog_lines.append(f"- {r['slug']} | {r['name']}{fav_mark} | course:{c_txt} | protein:{p_txt} | tools:{t_txt}{tm_part}")

    date_list_txt = ", ".join(f"{d['date']} ({d['weekday']})" for d in dates)
    slots_txt = ", ".join(spec["slots"])
    spec_desc = spec["specs_text"] or "Balanced, varied family meals"
    time_hint = f"\nTime preference: prioritize quick recipes typically under {spec['max_minutes']} minutes." if spec.get("max_minutes") else ""

    prompt = (
        f"You are a thoughtful home chef planning a {spec['scope']} meal plan STRICTLY using existing recipes "
        f"from the family's cookbook list below.\n"
        f"Dates to plan: {date_list_txt}\n"
        f"Meal slots per day: {slots_txt}\n"
        f"User specifications: {spec_desc}{time_hint}\n"
        f"Every recipe in the list below has ALREADY been verified to obey all hard avoidances and tool rules.\n"
        f"Rules:\n"
        f"1. ONLY pick exact `slug` values from the candidate list below — NEVER invent recipes.\n"
        f"2. Do NOT repeat the same recipe across the plan (unless fewer candidates exist than slots).\n"
        f"3. Match meal slots naturally (breakfasts/smoothies for breakfast, salads/soups/light meals for lunch, hearty mains/soups/entrees for dinner — NEVER pick desserts, sauces, sides, or drinks for dinner).\n"
        f"4. Vary proteins and flavors across days; prefer ★ favorites when fitting.\n"
        f"5. Return ONLY valid JSON with this exact schema:\n"
        f'{{\n'
        f'  "chef_summary": "1-2 friendly sentences summarizing the plan and how it meets their specs",\n'
        f'  "days": [\n'
        f'    {{\n'
        f'      "date": "YYYY-MM-DD",\n'
        f'      "meals": [\n'
        f'        {{"slot": "dinner", "slug": "exact-slug-from-list", "reason": "Short <=14-word note why it fits"}}\n'
        f'      ]\n'
        f'    }}\n'
        f'  ]\n'
        f'}}\n\n'
        f"CANDIDATE COOKBOOK RECIPES ({len(catalog_lines)}):\n"
        + "\n".join(catalog_lines)
    )

    parsed, err = await gemini_conn.async_gemini_generate_json(
        hass,
        prompt,
        temperature=0.45,
        timeout=35.0,
    )

    # Hydrate and validate AI selections against the verified pool, or run deterministic fallback
    used_ai = False
    chef_summary = ""
    if not err and isinstance(parsed, dict) and isinstance(parsed.get("days"), list):
        used_ai = True
        chef_summary = str(parsed.get("chef_summary") or "").strip()[:320]
        plan_days = validate_and_hydrate_ai_plan(
            parsed.get("days"),
            candidates,
            dates=dates,
            slots=spec["slots"],
            favorites_first=spec["favorites_first"],
        )
    else:
        plan_days = build_fallback_ai_meal_plan(
            candidates,
            dates=dates,
            slots=spec["slots"],
            favorites_first=spec["favorites_first"],
        )
        chef_summary = (
            f"Curated {len(dates)} day{'s' if len(dates) != 1 else ''} strictly from "
            f"{len(candidates)} matching recipes in your cookbook."
        )

    # Build swap-in alternatives per slot excluding recipes already placed in the plan
    used_slugs = {
        str(m.get("slug") or "")
        for d in plan_days
        for m in (d.get("meals") or [])
        if m.get("slug")
    }
    alternatives = build_alternatives_by_slot(
        candidates,
        slots=spec["slots"],
        used_slugs=used_slugs,
        favorites_first=spec["favorites_first"],
    )

    return {
        "ok": True,
        "scope": spec["scope"],
        "start_date": dates[0]["date"],
        "end_date": dates[-1]["date"],
        "slots": spec["slots"],
        "chef_summary": chef_summary,
        "used_ai": used_ai,
        "ai_note": "" if used_ai else str(err or "Used smart cookbook planner"),
        "applied_constraints": applied,
        "relaxed_notes": relaxed_notes,
        "matching_pool_count": len(candidates),
        "library_total": len(all_recipes),
        "days": plan_days,
        "alternatives_by_slot": alternatives,
    }


async def _cmd_mealplan_bulk_add(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Apply a batch of planned meals into Mealie's Meal Calendar.

    Optionally clears existing Mealie mealplan entries on the target dates when
    ``replace_existing`` is truthy before inserting each validated meal entry.

    Args:
        hass: Active Home Assistant instance.
        params: Command parameters containing ``entries`` (list of dicts or
            JSON string) and optional ``replace_existing`` boolean flag.

    Returns:
        Dict with ``ok``, ``added``, ``removed``, ``start_date``, ``end_date``,
        ``errors`` (up to 10), and ``error``.

    Side effects:
        Deletes (if replacing) and creates mealplan entries on the Mealie v3
        server.
    """
    raw_entries = params.get("entries")
    if isinstance(raw_entries, str):
        try:
            raw_entries = json.loads(raw_entries)
        except Exception as err:
            return {"ok": False, "error": f"Invalid entries JSON: {err}"}
    if not isinstance(raw_entries, list) or not raw_entries:
        return {"ok": False, "error": "entries list is required"}

    # Normalize incoming meal entries and collect unique target dates
    cleaned: list[dict[str, str]] = []
    target_dates: set[str] = set()
    for item in raw_entries:
        if not isinstance(item, dict):
            continue
        dt = str(item.get("date") or "").strip()[:10]
        sl = str(item.get("entry_type") or item.get("entryType") or item.get("slot") or "dinner").strip().lower()
        rid = str(item.get("recipe_id") or item.get("recipeId") or "").strip()
        title = str(item.get("title") or item.get("name") or "").strip()
        if not dt or (not rid and not title):
            continue
        cleaned.append({"date": dt, "entry_type": sl, "recipe_id": rid, "title": title})
        target_dates.add(dt)

    if not cleaned:
        return {"ok": False, "error": "No valid meal entries to apply"}

    replace_existing = _parse_bool_param(params.get("replace_existing"), False)
    removed = 0
    errors: list[str] = []
    start_d = min(target_dates)
    end_d = max(target_dates)

    # Clear existing calendar entries on target dates first when overwrite mode is enabled
    if replace_existing:
        mp_data = await mealie_conn.async_list_mealplan(hass, start_date=start_d, end_date=end_d)
        if isinstance(mp_data, dict) and mp_data.get("ok"):
            for day in mp_data.get("days") or []:
                if str(day.get("date") or "") not in target_dates:
                    continue
                for en in day.get("entries") or []:
                    eid = en.get("id")
                    if eid is not None:
                        del_res = await mealie_conn.async_delete_mealplan(hass, eid)
                        if del_res.get("ok"):
                            removed += 1

    # Insert each planned meal into Mealie and collect any per-entry errors
    added = 0
    for item in cleaned:
        res = await mealie_conn.async_add_mealplan(
            hass,
            entry_date=item["date"],
            entry_type=item["entry_type"],
            recipe_id=item["recipe_id"],
            title=item["title"],
        )
        if res.get("ok"):
            added += 1
        else:
            errors.append(f"{item['date']} {item['title']}: {res.get('error') or 'failed'}")

    return {
        "ok": added > 0,
        "added": added,
        "removed": removed,
        "start_date": start_d,
        "end_date": end_d,
        "errors": errors[:10],
        "error": errors[0] if (added == 0 and errors) else "",
    }


# ---------------------------------------------------------------------------
# Walmart Catalog Alignment & Missing-Ingredient Review
# ---------------------------------------------------------------------------


def _parse_bool_param(val: Any, default: bool = False) -> bool:
    """Coerce a query or service parameter value to a boolean.

    Args:
        val: Raw boolean, string, number, or ``None`` input.
        default: Fallback boolean returned for ``None`` or unrecognized values.

    Returns:
        Parsed boolean value.
    """
    if isinstance(val, bool):
        return val
    if val is None:
        return default
    s = str(val).strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off"):
        return False
    return default


async def _get_walmart_catalog(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Build the edible Walmart product index from Shopping Hub history and staples.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        List of normalized Walmart catalog product dicts produced by
        ``build_walmart_catalog_index``.
    """
    async with shopping._get_lock(hass):
        shop_data = await shopping._load_data(hass)
        history_map = dict(shop_data.get("history") or {})
    return build_walmart_catalog_index(history_map, include_staples=True)


async def _align_all_indexed_recipes_to_walmart(hass: HomeAssistant) -> dict[str, Any]:
    """Compute and persist Walmart alignment coverage across every indexed recipe.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Summary dict containing ``ok``, ``walmart_catalog_size``,
        ``overrides_count``, ``recipes_total``, ``recipes_with_matches``,
        ``ingredients_matched``, ``ingredients_total``, and ``overall_pct``.

    Side effects:
        Updates ``walmart_matched``, ``walmart_total``, and ``walmart_pct`` on
        each recipe entry and saves ``.storage/home_hub.meals_hub.json``.
    """
    wm_catalog = await _get_walmart_catalog(hass)
    async with _get_lock(hass):
        store = await _load_store(hass)
        idx = store.setdefault("index", {})
        overrides = dict(store.get("walmart_overrides") or {})
        recipes_total = 0
        recipes_with_matches = 0
        ing_total = 0
        ing_matched = 0
        for rec in idx.values():
            if not isinstance(rec, dict):
                continue
            recipes_total += 1
            m_cnt, b_cnt, pct = compute_recipe_walmart_stats(
                rec.get("ingredient_lines") or [],
                wm_catalog,
                overrides=overrides,
            )
            rec["walmart_matched"] = m_cnt
            rec["walmart_total"] = b_cnt
            rec["walmart_pct"] = pct
            ing_matched += m_cnt
            ing_total += b_cnt
            if m_cnt > 0:
                recipes_with_matches += 1
        await _save_store(hass, store)

    return {
        "ok": True,
        "walmart_catalog_size": len(wm_catalog),
        "overrides_count": len(overrides),
        "recipes_total": recipes_total,
        "recipes_with_matches": recipes_with_matches,
        "ingredients_matched": ing_matched,
        "ingredients_total": ing_total,
        "overall_pct": round((ing_matched / ing_total) * 100) if ing_total > 0 else 0,
    }


def _build_walmart_cart_payload(
    enriched_ingredients: list[dict[str, Any]],
    *,
    label: str,
    recipe_names: list[str],
    summary: dict[str, Any],
) -> dict[str, Any]:
    """Deduplicate aligned Walmart items by ``us_item_id`` and partition cart buckets.

    Splits enriched ingredients into ``ready`` (deduplicated by Walmart item
    ID with summed quantities capped at 99), ``unmatched``, and ``skipped``
    (pantry/water staples), then builds a one-click Walmart cart deep link.

    Args:
        enriched_ingredients: Output ingredient list from
            ``align_ingredients_to_walmart``.
        label: Human-readable title for the cart preview (recipe name or date
            range).
        recipe_names: List of source recipe names contributing to the cart.
        summary: Alignment statistics dictionary from
            ``align_ingredients_to_walmart``.

    Returns:
        Dict with ``ok``, ``label``, ``recipe_names``, ``ready``, ``unmatched``,
        ``skipped``, ``summary`` (augmented with ``ready_unique`` and
        ``est_total``), and ``cart_url``.
    """
    ready_by_uid: dict[str, dict[str, Any]] = {}
    unmatched: list[dict[str, Any]] = []
    skipped: list[str] = []

    for ing in enriched_ingredients:
        # Pantry/zero-purchase staples (e.g. water, ice) are listed separately as skipped
        if ing.get("skip_walmart"):
            nm = str(ing.get("name") or "").strip()
            if nm and nm not in skipped:
                skipped.append(nm)
            continue

        wm = ing.get("walmart")
        if isinstance(wm, dict) and wm.get("us_item_id"):
            uid = str(wm["us_item_id"])
            qty_add = max(1, int(ing.get("walmart_qty") or 1))
            ing_label = str(ing.get("name") or ing.get("raw") or "").strip()
            ing_qty_txt = str(ing.get("qty") or "").strip()
            ing_desc = f"{ing_qty_txt} {ing_label}".strip() if ing_qty_txt else ing_label
            existing = ready_by_uid.get(uid)
            if existing is None:
                ready_by_uid[uid] = {
                    "us_item_id": uid,
                    "name": wm.get("name") or ing_label,
                    "brand": wm.get("brand") or "",
                    "price": wm.get("price"),
                    "image_url": wm.get("image_url") or "",
                    "product_url": wm.get("product_url") or f"https://www.walmart.com/ip/{uid}",
                    "qty": qty_add,
                    "match_source": wm.get("match_source") or "auto",
                    "confidence": wm.get("confidence") or 0,
                    "walmart_key": ing.get("walmart_key") or "",
                    "for_ingredients": [ing_desc] if ing_desc else [],
                    "from_recipes": list(ing.get("from_recipes") or []),
                    "already_on_list": bool(ing.get("already_on_list")),
                    "aisle": ing.get("aisle") or "other",
                }
            else:
                # Merge duplicate Walmart SKUs across multiple recipes/ingredients
                existing["qty"] = min(99, int(existing["qty"]) + qty_add)
                if ing_desc and ing_desc not in existing["for_ingredients"]:
                    existing["for_ingredients"].append(ing_desc)
                for rn in ing.get("from_recipes") or []:
                    if rn and rn not in existing["from_recipes"]:
                        existing["from_recipes"].append(rn)
        else:
            unmatched.append({
                "name": str(ing.get("name") or ing.get("raw") or "").strip(),
                "qty": str(ing.get("qty") or "").strip(),
                "aisle": ing.get("aisle") or "other",
                "walmart_key": ing.get("walmart_key") or normalize_ingredient_for_walmart(ing.get("name") or ""),
                "from_recipes": list(ing.get("from_recipes") or []),
                "already_on_list": bool(ing.get("already_on_list")),
            })

    ready_list = list(ready_by_uid.values())
    est_total = round(
        sum((float(it["price"]) * int(it["qty"])) for it in ready_list if it.get("price")),
        2,
    )
    return {
        "ok": True,
        "label": label,
        "recipe_names": recipe_names,
        "ready": ready_list,
        "unmatched": unmatched,
        "skipped": skipped,
        "summary": {**summary, "ready_unique": len(ready_list), "est_total": est_total},
        "cart_url": build_walmart_cart_url(ready_list),
    }


async def _resolve_walmart_product_from_link(
    hass: HomeAssistant,
    raw_url_or_id: str,
    *,
    wm_catalog_by_id: dict[str, dict[str, Any]],
    fallback_name: str = "",
) -> tuple[dict[str, Any] | None, str]:
    """Resolve Walmart product metadata from a pasted URL or item ID.

    Cascade:
    1. Exact ``us_item_id`` hit in local Shopping Hub + staples catalog (instant, full price/brand/image).
    2. Single polite HTTP GET to extract public JSON-LD / OpenGraph product metadata (backs off on any challenge).
    3. Clean product name parsed directly from the Walmart ``/ip/<Product-Slug>/<id>`` URL path.

    Args:
        hass: Active Home Assistant instance.
        raw_url_or_id: User-supplied Walmart product URL or numeric item ID.
        wm_catalog_by_id: Lookup map of ``us_item_id`` to local catalog entry.
        fallback_name: Ingredient or user-provided name fallback when metadata
            cannot be extracted.

    Returns:
        Tuple ``(product_info_dict, error_message)`` where ``product_info_dict``
        contains ``us_item_id``, ``name``, ``brand``, ``price``, ``image_url``,
        and ``extract_source`` (or ``(None, error)`` if no valid item ID was
        found).
    """
    parsed = parse_walmart_product_url(raw_url_or_id)
    uid = parsed.get("us_item_id") or ""
    if not uid:
        return None, "Could not find a valid 5–15 digit Walmart Item ID in that link"

    # Tier 1: Instant hit in Shopping Hub history + curated grocery staples catalog
    cat_hit = wm_catalog_by_id.get(uid)
    if isinstance(cat_hit, dict):
        return {
            "us_item_id": uid,
            "name": str(cat_hit.get("name") or parsed.get("slug_name") or fallback_name or uid).strip(),
            "brand": str(cat_hit.get("brand") or "").strip(),
            "price": cat_hit.get("price"),
            "image_url": str(cat_hit.get("image_url") or "").strip(),
            "extract_source": "catalog",
        }, ""

    # Tier 2: Best-effort single HTML fetch for public product JSON-LD/OpenGraph tags
    meta: dict[str, Any] = {}
    fetch_url = parsed.get("raw_url") or ""
    if fetch_url.startswith(("http://", "https://")) and "walmart.com" in fetch_url.lower():
        try:
            async with _pooled_session(hass) as session:
                async with session.get(
                    fetch_url,
                    headers={
                        "User-Agent": "Mozilla/5.0 (compatible; HomeHubRecipeBook/1.0)",
                        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
                    },
                    timeout=ClientTimeout(total=5.0),
                    allow_redirects=True,
                ) as resp:
                    if resp.status == 200:
                        body = await resp.text()
                        meta = extract_walmart_html_metadata(body, us_item_id=uid)
        except Exception:
            meta = {}

    # Tier 3: Fall back to URL path slug or supplied ingredient name
    final_name = (
        str(meta.get("name") or "").strip()
        or str(parsed.get("slug_name") or "").strip()
        or str(fallback_name or "").strip()
        or f"Walmart Item #{uid}"
    )
    src = "page" if meta.get("name") else ("url_slug" if parsed.get("slug_name") else "id")
    return {
        "us_item_id": uid,
        "name": final_name,
        "brand": str(meta.get("brand") or "").strip(),
        "price": meta.get("price"),
        "image_url": str(meta.get("image_url") or "").strip(),
        "extract_source": src,
    }, ""


async def _cmd_walmart_missing_review(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Return cookbook ingredients missing a Walmart match, ranked by recipe impact.

    Args:
        hass: Active Home Assistant instance.
        params: Optional search filter ``q`` and ``limit`` (clamped to
            ``10..500``, default ``250``).

    Returns:
        Dict with ``ok``, ``summary`` (including ``indexing`` and
        ``indexed_detailed``), ``total``, ``has_more``, and ``items``.
    """
    store = await _ensure_index_fresh(hass, force=False)
    idx = store.get("index") or {}
    recipes = [r for r in idx.values() if isinstance(r, dict)]
    overrides = dict(store.get("walmart_overrides") or {})
    wm_catalog = await _get_walmart_catalog(hass)

    q_str = str(params.get("q") or "").strip()
    try:
        limit = min(500, max(10, int(params.get("limit") or 250)))
    except (TypeError, ValueError):
        limit = 250

    items, summary = aggregate_missing_walmart_ingredients(
        recipes,
        wm_catalog,
        overrides=overrides,
        q=q_str,
    )
    idx_state = _get_indexer_state(hass)
    summary["indexing"] = bool(idx_state.get("running"))
    summary["indexed_detailed"] = sum(1 for r in recipes if r.get("has_detail"))
    return {
        "ok": True,
        "summary": summary,
        "total": len(items),
        "has_more": len(items) > limit,
        "items": items[:limit],
    }


async def _cmd_walmart_align_bulk(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Resolve submitted Walmart links/IDs concurrently and pin overrides across the cookbook.

    Args:
        hass: Active Home Assistant instance.
        params: Command parameters containing ``entries`` (list of dicts or
            JSON string with ``ingredient``/``walmart_key``,
            ``walmart_url``/``url``/``us_item_id``, and optional ``name``).

    Returns:
        Dict with ``ok``, ``saved_count``, ``saved``, ``errors``, ``error``,
        and updated cookbook ``alignment`` stats.

    Side effects:
        Persists new ``walmart_overrides`` to ``.storage/home_hub.meals_hub.json``
        and recomputes Walmart coverage stats for all indexed recipes.
    """
    raw_entries = params.get("entries")
    if isinstance(raw_entries, str):
        try:
            raw_entries = json.loads(raw_entries)
        except Exception as err:
            return {"ok": False, "error": f"Invalid entries JSON: {err}"}
    if not isinstance(raw_entries, list) or not raw_entries:
        return {"ok": False, "error": "Include at least one ingredient with a Walmart link or Item ID"}

    wm_catalog = await _get_walmart_catalog(hass)
    wm_by_id = {str(c.get("us_item_id") or ""): c for c in wm_catalog if c.get("us_item_id")}

    # Validate and normalize each ingredient -> Walmart link pair before launching concurrent resolution
    tasks: list[tuple[str, str, str]] = []
    for item in raw_entries:
        if not isinstance(item, dict):
            continue
        raw_ing = str(item.get("ingredient") or item.get("walmart_key") or "").strip()
        raw_link = str(item.get("walmart_url") or item.get("url") or item.get("us_item_id") or "").strip()
        opt_name = str(item.get("name") or "").strip()
        if not raw_ing or not raw_link:
            continue
        norm_key = normalize_ingredient_for_walmart(raw_ing)
        if not norm_key:
            continue
        tasks.append((norm_key, raw_link, opt_name))

    if not tasks:
        return {"ok": False, "error": "No valid ingredient + Walmart link entries were provided"}

    sem = asyncio.Semaphore(5)

    async def _resolve_one(norm_key: str, raw_link: str, opt_name: str) -> tuple[str, dict[str, Any] | None, str]:
        """Resolve a single Walmart link under the concurrency semaphore.

        Args:
            norm_key: Normalized ingredient lookup key.
            raw_link: Walmart URL or numeric item ID.
            opt_name: Optional caller-supplied display name override.

        Returns:
            Tuple ``(norm_key, product_info_or_none, error_message)``.
        """
        async with sem:
            info, err = await _resolve_walmart_product_from_link(
                hass,
                raw_link,
                wm_catalog_by_id=wm_by_id,
                fallback_name=opt_name or norm_key,
            )
            if info and opt_name and info.get("extract_source") in ("id", "url_slug"):
                info["name"] = opt_name
            return norm_key, info, err

    resolved = await asyncio.gather(*(_resolve_one(k, u, n) for k, u, n in tasks))

    # Persist all valid resolutions into walmart_overrides in one locked write
    saved: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    async with _get_lock(hass):
        store = await _load_store(hass)
        ov_map = store.setdefault("walmart_overrides", {})
        for norm_key, info, err in resolved:
            if not info or not info.get("us_item_id"):
                errors.append({"ingredient": norm_key, "error": err or "Invalid Walmart link"})
                continue
            ov_map[norm_key] = {
                "us_item_id": info["us_item_id"],
                "name": info["name"],
                "brand": info.get("brand") or "",
                "price": info.get("price"),
                "image_url": info.get("image_url") or "",
            }
            saved.append({
                "ingredient": norm_key,
                "us_item_id": info["us_item_id"],
                "name": info["name"],
                "price": info.get("price"),
                "extract_source": info.get("extract_source") or "url_slug",
            })
        if saved:
            await _save_store(hass, store)

    # Recompute cookbook-wide Walmart percentages when at least one override was saved
    alignment = await _align_all_indexed_recipes_to_walmart(hass) if saved else None
    return {
        "ok": len(saved) > 0,
        "saved_count": len(saved),
        "saved": saved,
        "errors": errors,
        "error": errors[0]["error"] if (not saved and errors) else "",
        "alignment": alignment,
    }


# ---------------------------------------------------------------------------
# Command Dispatcher
# ---------------------------------------------------------------------------


async def _dispatch_meals_cmd(
    hass: HomeAssistant,
    cmd: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    """Route a ``meals_hub`` command to its Mealie, index, Walmart, or AI handler.

    Handles both HTTP ``action=meals_hub`` commands and Home Assistant
    WebSocket service calls (``meals_save_recipe``, ``meals_bulk_plan``,
    ``meals_walmart_align_bulk``).

    Args:
        hass: Active Home Assistant instance.
        cmd: Normalized lowercase command name (e.g. ``"status"``,
            ``"recipes"``, ``"recipe_detail"``, ``"toggle_favorite"``,
            ``"reindex"``, ``"import_url"``, ``"cleanup_mealie"``,
            ``"sitemap_*"``, ``"mealplan*"``, ``"walmart_*"``, ``"ai_*"``,
            ``"save_recipe"``, ``"enrich_mealie"``, ``"webhook_sync"``).
        params: Merged query/body/service parameters dict.

    Returns:
        JSON-serializable result dictionary containing ``ok`` and
        command-specific fields (or ``{"ok": False, "error": ...}``).

    Side effects:
        Depending on ``cmd``, may read/write ``.storage/home_hub.meals_hub.json``,
        mutate recipes/mealplans on the Mealie v3 server, or spawn background
        indexing/import tasks.
    """
    # Status & summary telemetry (Mealie health, index progress, taxonomies, on-hand tools)
    if cmd in ("", "status"):
        force_sync = _parse_bool_param(params.get("force"), False)
        st_res = await mealie_conn.async_get_status(hass)
        store = await _ensure_index_fresh(hass, force=force_sync)
        idx = store.get("index") or {}
        detailed = sum(1 for r in idx.values() if isinstance(r, dict) and r.get("has_detail"))
        oh_ids, oh_names = await _get_on_hand_tools_info(hass, force=force_sync)
        return {
            "ok": True,
            "mealie": st_res.get("mealie") or mealie_conn.get_last_mealie_info(),
            "index": {
                "total": len(idx),
                "detailed": detailed,
                "last_sync_ts": store.get("last_sync_ts") or 0,
                "indexer": dict(_get_indexer_state(hass)),
            },
            "favorites_count": len(store.get("favorites") or []),
            "import_job": _public_import_state(hass),
            "last_import": store.get("last_import"),
            "taxonomies": build_dynamic_mealie_taxonomies(list(idx.values()), on_hand_tool_ids=oh_ids),
            "on_hand_tools": {"count": len(oh_names), "ids": sorted(oh_ids), "names": oh_names},
            "default_sitemap_url": DEFAULT_DOWNSHIFTOLOGY_SITEMAP,
        }

    # Paginated, multi-faceted cookbook search powered by the cached local index
    if cmd == "recipes":
        force_sync = _parse_bool_param(params.get("force"), False)
        store = await _ensure_index_fresh(hass, force=force_sync)
        idx = store.get("index") or {}
        favs = set(store.get("favorites") or [])
        all_recipes = [r for r in idx.values() if isinstance(r, dict)]
        oh_ids, oh_names = await _get_on_hand_tools_info(hass, force=force_sync)

        matched, facets = filter_and_sort_recipes(
            all_recipes,
            q=str(params.get("q") or params.get("search") or ""),
            tools=params.get("tools"),
            exclude_tools=params.get("exclude_tools"),
            tools_mode=str(params.get("tools_mode") or "all"),
            on_hand_only=_parse_bool_param(params.get("on_hand_tools"), False),
            on_hand_tool_ids=oh_ids,
            proteins=params.get("proteins"),
            courses=params.get("courses"),
            diets=params.get("diets"),
            max_minutes=params.get("max_minutes"),
            source=str(params.get("source") or ""),
            favorites_only=_parse_bool_param(params.get("favorites"), False),
            favorite_ids=favs,
            sort=str(params.get("sort") or "name"),
        )

        try:
            page = max(1, int(params.get("page") or 1))
        except (TypeError, ValueError):
            page = 1
        try:
            per_page = min(120, max(1, int(params.get("per_page") or 36)))
        except (TypeError, ValueError):
            per_page = 36

        start = (page - 1) * per_page
        page_items = matched[start : start + per_page]
        # Omit full ingredient_lines from list payload to keep response lightweight & snappy
        lean_items = [
            {k: v for k, v in rec.items() if k != "ingredient_lines"}
            for rec in page_items
        ]
        detailed = sum(1 for r in all_recipes if r.get("has_detail"))
        gf_total = sum(1 for r in all_recipes if "gluten_free" in (r.get("diets") or []))
        cfg = mealie_conn.get_last_mealie_info()
        return {
            "ok": True,
            "host": cfg.get("host", ""),
            "total": len(matched),
            "library_total": len(all_recipes),
            "gluten_free_total": gf_total,
            "indexed_detailed": detailed,
            "indexing": bool(_get_indexer_state(hass).get("running")),
            "indexer": dict(_get_indexer_state(hass)),
            "page": page,
            "per_page": per_page,
            "has_more": (start + per_page) < len(matched),
            "recipes": lean_items,
            "facets": facets,
            "taxonomies": build_dynamic_mealie_taxonomies(all_recipes, on_hand_tool_ids=oh_ids),
            "on_hand_tools": {
                "count": len(oh_names),
                "ids": sorted(oh_ids),
                "names": oh_names,
                "matching_recipes": int((facets.get("quick") or {}).get("on_hand_tools") or 0),
                "top_missing": compute_top_missing_on_hand_tools(all_recipes, oh_ids, limit=8),
            },
            "import_job": _public_import_state(hass),
        }

    # Live Mealie recipe detail enriched with Shopping Hub active-list state and Walmart matches
    if cmd == "recipe_detail":
        slug = str(params.get("slug") or "").strip()
        ok, raw_rec = await mealie_conn.async_get_recipe(hass, slug, timeout=15.0)
        if not ok or not isinstance(raw_rec, dict):
            return {"ok": False, "error": str(raw_rec or "Recipe not found")}

        # Update local index immediately with full detail
        indexed = build_indexed_recipe(raw_rec)
        async with _get_lock(hass):
            store = await _load_store(hass)
            rid = indexed["id"] or indexed["slug"]
            if rid:
                store.setdefault("index", {})[rid] = indexed
                await _save_store(hass, store)
            favs = set(store.get("favorites") or [])

        # Enrich ingredients against live Shopping Hub active list & price history
        async with shopping._get_lock(hass):
            shop_data = await shopping._load_data(hass)
            active_keys = {
                shopping._norm_key(it.get("name"))
                for it in (shop_data.get("items") or [])
                if not it.get("checked")
            }
            history_map = dict(shop_data.get("history") or {})

        detail = shopping._normalize_mealie_recipe_detail(raw_rec, active_keys, history_map)
        wm_catalog = build_walmart_catalog_index(history_map, include_staples=True)
        overrides = dict(store.get("walmart_overrides") or {})
        enriched_ings, wm_summary = align_ingredients_to_walmart(
            detail.get("ingredients") or [],
            wm_catalog,
            overrides=overrides,
        )
        detail["ingredients"] = enriched_ings
        detail["walmart_summary"] = wm_summary
        detail["image_url"] = indexed["image_url"] or detail.get("image_url") or ""
        detail["tools"] = indexed["tools"]
        detail["mealie_tools"] = indexed["mealie_tools"]
        detail["proteins"] = indexed["proteins"]
        detail["courses"] = indexed["courses"]
        detail["diets"] = indexed["diets"]
        detail["total_minutes"] = indexed["total_minutes"]
        detail["totalTime"] = detail.get("totalTime") or indexed["totalTime"]
        detail["source_domain"] = indexed["source_domain"]
        detail["source_name"] = indexed["source_name"]
        detail["rating"] = indexed["rating"]
        detail["is_favorite"] = bool(
            (detail.get("id") and detail["id"] in favs)
            or (detail.get("slug") and detail["slug"] in favs)
        )
        return {
            "ok": True,
            "host": mealie_conn.get_last_mealie_info().get("host", ""),
            "recipe": detail,
        }

    # Toggle a recipe ID/slug in the persistent favorites list
    if cmd == "toggle_favorite":
        rid = str(params.get("id") or "").strip()
        slug = str(params.get("slug") or "").strip()
        key = rid or slug
        if not key:
            return {"ok": False, "error": "id or slug is required"}
        async with _get_lock(hass):
            store = await _load_store(hass)
            favs: list[str] = list(store.get("favorites") or [])
            if key in favs or (slug and slug in favs) or (rid and rid in favs):
                favs = [f for f in favs if f not in (key, rid, slug)]
                is_fav = False
            else:
                favs.append(key)
                is_fav = True
            store["favorites"] = favs
            await _save_store(hass, store)
        return {"ok": True, "id": rid, "slug": slug, "is_favorite": is_fav, "favorites_count": len(favs)}

    # Manual reindex: pull summaries, refresh on-hand tools, and schedule background detail indexing
    if cmd == "reindex":
        full = _parse_bool_param(params.get("full"), False)
        ok, total, needs_detail, err = await _sync_recipe_list_into_index(hass, force_full=full)
        if not ok:
            return {"ok": False, "error": err or "Could not sync Mealie recipes"}
        await _get_on_hand_tools_info(hass, force=True)
        started = _schedule_detail_indexer(hass, needs_detail)
        return {
            "ok": True,
            "total": total,
            "queued_for_detail": len(needs_detail),
            "indexer_started": started,
            "indexer": dict(_get_indexer_state(hass)),
        }

    # Single-URL import with how-to exclusion, multi-recipe WPRM auto-split, and immediate Mealie enrichment
    if cmd == "import_url":
        url = str(params.get("url") or "").strip()
        allow_howto = _parse_bool_param(params.get("allow_howto"), False)
        if not allow_howto and is_non_recipe_howto_url(url):
            return {
                "ok": False,
                "skipped_howto": True,
                "error": "Skipped non-recipe how-to guide URL (pass allow_howto=1 to override).",
            }
        # Pre-import guard: auto-split bundled multi-recipe pages into standalone Mealie recipes
        split_res = await _try_autosplit_import_url(hass, url)
        if split_res is not None and split_res.get("slugs"):
            first_slug = split_res["slugs"][0]
            det = await _dispatch_meals_cmd(hass, "recipe_detail", {"slug": first_slug})
            return {
                "ok": True,
                "autosplit": True,
                "split_count": len(split_res["slugs"]),
                "slugs": split_res["slugs"],
                "slug": first_slug,
                "recipe": det.get("recipe") if det.get("ok") else {"slug": first_slug, "name": first_slug},
            }

        ok, slug, err = await mealie_conn.async_import_recipe_url(hass, url, include_tags=False, timeout=30.0)
        if not ok:
            return {"ok": False, "error": err}
        ok_raw, raw_rec = await mealie_conn.async_get_recipe(hass, slug, timeout=15.0)
        if ok_raw and isinstance(raw_rec, dict):
            raw_ings = raw_rec.get("recipeIngredient") or []
            # Remove non-recipe how-to articles discovered after scraping
            if not allow_howto and is_non_recipe_howto_recipe(
                raw_rec.get("name"),
                url=url,
                ingredients_count=len(raw_ings) if isinstance(raw_ings, list) else None,
            ):
                await mealie_conn.async_delete_recipe(hass, slug)
                return {
                    "ok": False,
                    "skipped_howto": True,
                    "error": f"Skipped non-recipe how-to guide '{raw_rec.get('name') or slug}'.",
                }
            await async_enrich_recipe_in_mealie(hass, slug, recipe_data=raw_rec, use_ai=True)
        det = await _dispatch_meals_cmd(hass, "recipe_detail", {"slug": slug})
        if not det.get("ok"):
            return {"ok": True, "slug": slug, "recipe": {"slug": slug, "name": slug}}
        return {"ok": True, "slug": slug, "recipe": det["recipe"]}

    if cmd == "webhook_sync":
        return await _trigger_webhook_sync(hass, params)

    # Batch Mealie maintenance: prune how-to guides and split combined salt/pepper ingredient lines
    if cmd == "cleanup_mealie":
        dry_run = _parse_bool_param(params.get("dry_run"), False)
        remove_howtos = _parse_bool_param(params.get("remove_howtos"), True)
        split_sp = _parse_bool_param(params.get("split_salt_pepper"), True)
        ok_all, raw_items, _total, err = await mealie_conn.async_list_all_recipes_raw(hass)
        if not ok_all:
            return {"ok": False, "error": err or "Could not list Mealie recipes"}
        slugs = [str(it.get("slug") or "").strip() for it in raw_items if str(it.get("slug") or "").strip()]
        scanned = 0
        howtos_removed: list[str] = []
        recipes_split = 0
        lines_split = 0
        errors: list[str] = []
        batch_size = 20
        for start in range(0, len(slugs), batch_size):
            chunk = slugs[start : start + batch_size]
            details = await mealie_conn.async_fetch_recipes_batch(hass, chunk, concurrency=8, timeout=15.0)
            for rec in details:
                if not isinstance(rec, dict):
                    continue
                scanned += 1
                r_slug = str(rec.get("slug") or "").strip()
                r_name = str(rec.get("name") or r_slug).strip()
                raw_ings = rec.get("recipeIngredient") or []
                if remove_howtos and is_non_recipe_howto_recipe(
                    r_name,
                    url=rec.get("orgURL") or "",
                    ingredients_count=len(raw_ings) if isinstance(raw_ings, list) else None,
                ):
                    if not dry_run:
                        d_ok, d_err = await mealie_conn.async_delete_recipe(hass, r_slug)
                        if not d_ok:
                            errors.append(f"delete {r_slug}: {d_err}")
                            continue
                    howtos_removed.append(r_slug)
                    continue
                if split_sp:
                    updated_ings, s_cnt = split_mealie_recipe_ingredients(raw_ings)
                    if s_cnt > 0:
                        if not dry_run:
                            p_ok, p_err = await mealie_conn.async_patch_recipe_ingredients(
                                hass,
                                r_slug,
                                updated_ings,
                                current_recipe=rec,
                                timeout=15.0,
                            )
                            if not p_ok:
                                errors.append(f"patch {r_slug}: {p_err}")
                                continue
                        recipes_split += 1
                        lines_split += s_cnt
        # Resync local index whenever live Mealie edits were applied
        if not dry_run and (howtos_removed or recipes_split > 0):
            ok_s, _tot, needs_d, _ = await _sync_recipe_list_into_index(hass, force_full=True)
            if ok_s and needs_d:
                _schedule_detail_indexer(hass, needs_d)
        return {
            "ok": True,
            "dry_run": dry_run,
            "recipes_scanned": scanned,
            "recipes_split": recipes_split,
            "lines_split": lines_split,
            "howtos_removed_count": len(howtos_removed),
            "howtos_removed": howtos_removed,
            "errors": errors[:20],
        }

    # Sitemap preview and background bulk-import lifecycle controls
    if cmd == "sitemap_preview":
        return await _cmd_sitemap_preview(hass, params)

    if cmd == "sitemap_import_start":
        domain_data = hass.data.setdefault(DOMAIN, {})
        existing_task = domain_data.get("meals_import_task")
        if existing_task is not None and not existing_task.done():
            return {
                "ok": True,
                "already_running": True,
                "import_job": _public_import_state(hass),
            }
        sitemap_url = str(params.get("url") or params.get("sitemap_url") or DEFAULT_DOWNSHIFTOLOGY_SITEMAP).strip()
        try:
            limit = max(0, int(params.get("limit") or 0))
        except (TypeError, ValueError):
            limit = 0
        try:
            concurrency = max(1, min(5, int(params.get("concurrency") or 3)))
        except (TypeError, ValueError):
            concurrency = 3

        task = hass.async_create_task(
            _run_sitemap_import_job(
                hass,
                sitemap_url=sitemap_url,
                limit=limit,
                concurrency=concurrency,
            )
        )
        domain_data["meals_import_task"] = task
        await asyncio.sleep(0)
        return {
            "ok": True,
            "started": True,
            "import_job": _public_import_state(hass),
        }

    if cmd == "sitemap_import_status":
        return {
            "ok": True,
            "import_job": _public_import_state(hass),
            "indexer": dict(_get_indexer_state(hass)),
        }

    if cmd == "sitemap_import_stop":
        state = _get_import_state(hass)
        state["stop_requested"] = True
        return {
            "ok": True,
            "stopping": True,
            "import_job": _public_import_state(hass),
        }

    # Mealie Meal Calendar CRUD & aggregated grocery ingredients
    if cmd == "mealplan":
        res = await mealie_conn.async_list_mealplan(
            hass,
            start_date=params.get("start_date"),
            end_date=params.get("end_date"),
        )
        # Re-point proxied mealplan thumbnails to meals_hub image proxy
        for day in res.get("days") or []:
            for en in day.get("entries") or []:
                rec = en.get("recipe")
                if isinstance(rec, dict) and rec.get("id") and rec.get("image_url"):
                    rec["image_url"] = rec["image_url"].replace(
                        "action=shopping_hub&cmd=mealie_image",
                        "action=meals_hub&cmd=image",
                    )
        return res

    if cmd == "mealplan_add":
        return await mealie_conn.async_add_mealplan(
            hass,
            entry_date=params.get("date"),
            entry_type=params.get("entry_type") or params.get("entryType") or "dinner",
            recipe_id=params.get("recipe_id") or params.get("recipeId") or "",
            title=params.get("title") or "",
            text=params.get("text") or "",
        )

    if cmd == "mealplan_delete":
        return await mealie_conn.async_delete_mealplan(hass, params.get("id"))

    if cmd == "mealplan_ingredients":
        res = await shopping._cmd_mealie_mealplan_ingredients(hass, params)
        if not res.get("ok"):
            return res
        wm_catalog = await _get_walmart_catalog(hass)
        store = await _load_store(hass)
        overrides = dict(store.get("walmart_overrides") or {})
        enriched, wm_summary = align_ingredients_to_walmart(
            res.get("ingredients") or [],
            wm_catalog,
            overrides=overrides,
        )
        res["ingredients"] = enriched
        res["walmart_summary"] = wm_summary
        return res

    # Walmart cart builder (single recipe by slug, or date-range meal plan)
    if cmd == "walmart_cart":
        slug = str(params.get("slug") or "").strip()
        label = str(params.get("label") or "").strip()
        wm_catalog = await _get_walmart_catalog(hass)
        store = await _load_store(hass)
        overrides = dict(store.get("walmart_overrides") or {})

        if slug:
            det = await _dispatch_meals_cmd(hass, "recipe_detail", {"slug": slug})
            if not det.get("ok"):
                return det
            rec = det["recipe"]
            ings = list(rec.get("ingredients") or [])
            for item in ings:
                item["from_recipes"] = [rec.get("name") or slug]
            return _build_walmart_cart_payload(
                ings,
                label=label or str(rec.get("name") or slug),
                recipe_names=[str(rec.get("name") or slug)],
                summary=rec.get("walmart_summary") or {},
            )

        mp_res = await shopping._cmd_mealie_mealplan_ingredients(hass, params)
        if not mp_res.get("ok"):
            return mp_res
        enriched, wm_summary = align_ingredients_to_walmart(
            mp_res.get("ingredients") or [],
            wm_catalog,
            overrides=overrides,
        )
        eff_label = label or (
            mp_res.get("start_date")
            if mp_res.get("start_date") == mp_res.get("end_date")
            else f"{mp_res.get('start_date', '')} → {mp_res.get('end_date', '')}"
        )
        return _build_walmart_cart_payload(
            enriched,
            label=eff_label,
            recipe_names=list(mp_res.get("recipe_names") or []),
            summary=wm_summary,
        )

    # Local Walmart grocery catalog search (prioritizes gluten-free and frequently purchased items)
    if cmd == "walmart_catalog_search":
        q_str = str(params.get("q") or "").strip().lower()
        q_toks = [t for t in q_str.split() if t]
        wm_catalog = await _get_walmart_catalog(hass)
        hits: list[dict[str, Any]] = []
        for cand in wm_catalog:
            hay = f"{cand['name']} {cand['brand']} {cand['aisle']} {cand['us_item_id']}".lower()
            if q_toks and not all(t in hay for t in q_toks):
                continue
            hits.append({
                "us_item_id": cand["us_item_id"],
                "name": cand["name"],
                "brand": cand["brand"],
                "aisle": cand["aisle"],
                "price": cand["price"],
                "image_url": cand["image_url"],
                "is_gf": cand["is_gf"],
                "is_staple": cand["is_staple"],
                "count": cand["count"],
                "product_url": cand["product_url"],
            })
        hits.sort(key=lambda x: (not x["is_gf"], -int(x["count"] or 0), x["name"].lower()))
        return {"ok": True, "total": len(hits), "items": hits[:40]}

    # Pin or clear a single manual ingredient -> Walmart SKU override and recompute stats
    if cmd == "walmart_align_save":
        raw_ing = str(params.get("ingredient") or params.get("walmart_key") or "").strip()
        norm_key = normalize_ingredient_for_walmart(raw_ing)
        if not norm_key:
            return {"ok": False, "error": "ingredient is required"}
        clear = _parse_bool_param(params.get("clear"), False)
        async with _get_lock(hass):
            store = await _load_store(hass)
            ov_map = store.setdefault("walmart_overrides", {})
            if clear:
                ov_map.pop(norm_key, None)
            else:
                uid = "".join(ch for ch in str(params.get("us_item_id") or "") if ch.isdigit())
                if not (5 <= len(uid) <= 15):
                    return {"ok": False, "error": "Valid Walmart us_item_id (5-15 digits) is required"}
                price_val = shopping._parse_float(params.get("price"))
                ov_map[norm_key] = {
                    "us_item_id": uid,
                    "name": str(params.get("name") or raw_ing).strip(),
                    "brand": str(params.get("brand") or "").strip(),
                    "price": price_val,
                    "image_url": str(params.get("image_url") or "").strip(),
                }
            await _save_store(hass, store)
        stats = await _align_all_indexed_recipes_to_walmart(hass)
        return {
            "ok": True,
            "walmart_key": norm_key,
            "cleared": clear,
            "alignment": stats,
        }

    if cmd == "walmart_align_all":
        return await _align_all_indexed_recipes_to_walmart(hass)

    if cmd == "walmart_missing_review":
        return await _cmd_walmart_missing_review(hass, params)

    if cmd == "walmart_align_bulk":
        return await _cmd_walmart_align_bulk(hass, params)

    # AI Chef, AI Meal Planner & bulk mealplan apply
    if cmd == "ai_suggest":
        return await _cmd_ai_suggest(hass, params)

    if cmd == "ai_plan":
        return await _cmd_ai_plan(hass, params)

    if cmd == "mealplan_bulk_add":
        return await _cmd_mealplan_bulk_add(hass, params)

    # Create a custom/AI recipe directly in Mealie, immediately enrich it, and cache its detail
    if cmd == "save_recipe":
        res = await mealie_conn.async_save_recipe(
            hass,
            name=str(params.get("name") or ""),
            description=str(params.get("description") or ""),
            servings=params.get("servings"),
            ingredients=params.get("ingredients"),
            instructions=params.get("instructions"),
        )
        if res.get("ok") and res.get("slug"):
            await async_enrich_recipe_in_mealie(hass, res["slug"], use_ai=True)
            await _dispatch_meals_cmd(hass, "recipe_detail", {"slug": res["slug"]})
        return res

    # Batch-enrich un-enriched (or all, if force=1) Mealie recipes up to the configured limit
    if cmd == "enrich_mealie":
        force_all = _parse_bool_param(params.get("force"), False)
        use_ai = _parse_bool_param(params.get("use_ai"), True)
        try:
            limit = max(0, int(params.get("limit") or 50))
        except (TypeError, ValueError):
            limit = 50
        ok_all, raw_items, _tot, err = await mealie_conn.async_list_all_recipes_raw(hass)
        if not ok_all:
            return {"ok": False, "error": err or "Could not list Mealie recipes"}
        slugs = [str(it.get("slug") or "").strip() for it in raw_items if str(it.get("slug") or "").strip()]
        enriched_cnt = 0
        scanned = 0
        errors: list[str] = []
        for start in range(0, len(slugs), 20):
            if limit > 0 and enriched_cnt >= limit:
                break
            chunk = slugs[start : start + 20]
            details = await mealie_conn.async_fetch_recipes_batch(hass, chunk, concurrency=8, timeout=15.0)
            for rec in details:
                if not isinstance(rec, dict):
                    continue
                scanned += 1
                r_slug = str(rec.get("slug") or "").strip()
                if not r_slug:
                    continue
                if not force_all and not recipe_needs_mealie_enrichment(rec):
                    continue
                e_ok, changed, _e_rec, e_err = await async_enrich_recipe_in_mealie(
                    hass,
                    r_slug,
                    recipe_data=rec,
                    use_ai=use_ai,
                )
                if not e_ok:
                    errors.append(f"{r_slug}: {e_err}")
                elif changed:
                    enriched_cnt += 1
                if limit > 0 and enriched_cnt >= limit:
                    break
        if enriched_cnt > 0:
            ok_s, _t, needs_d, _ = await _sync_recipe_list_into_index(hass, force_full=True)
            if ok_s and needs_d:
                _schedule_detail_indexer(hass, needs_d)
        return {
            "ok": True,
            "recipes_scanned": scanned,
            "recipes_enriched": enriched_cnt,
            "errors": errors[:20],
        }

    return {"ok": False, "error": f"Unknown meals_hub cmd: {cmd}"}


# ---------------------------------------------------------------------------
# Multi-Recipe Auto-Split, Webhook Push Sync & Service Registration
# ---------------------------------------------------------------------------


async def _try_autosplit_import_url(
    hass: HomeAssistant,
    url: str,
) -> dict[str, Any] | None:
    """Inspect a recipe URL's HTML before Mealie import and split bundled multi-recipes.

    Detects pages embedding multiple WPRM recipe cards (for example a base
    recipe plus variations), saves each card as an independent Mealie recipe,
    and enriches every newly created recipe directly in Mealie.

    Args:
        hass: Active Home Assistant instance.
        url: Candidate recipe page URL.

    Returns:
        Dict ``{"slugs": [...], "indexed_recipes": [...]}`` if two or more
        standalone recipes were created, or ``None`` to fall back to standard
        single-recipe URL import.

    Side effects:
        Fetches page HTML, creates multiple recipes on the Mealie server, and
        enriches each created recipe in Mealie.
    """
    clean_url = str(url or "").strip()
    if not clean_url.startswith(("http://", "https://")):
        return None
    ok_html, html_text = await mealie_conn.async_fetch_page_html(hass, clean_url, timeout=15.0)
    if not ok_html or not html_text:
        return None
    specs = extract_wprm_multi_recipes_from_html(html_text, page_url=clean_url)
    if len(specs) < 2:
        return None

    # Save each extracted recipe card individually in Mealie and enrich it immediately
    created_slugs: list[str] = []
    indexed_recipes: list[dict[str, Any]] = []
    for sp in specs:
        res = await mealie_conn.async_save_recipe(
            hass,
            name=sp["name"],
            description=sp.get("description") or "",
            servings=sp.get("servings"),
            ingredients=sp.get("ingredients"),
            instructions=sp.get("instructions"),
            org_url=sp.get("org_url") or clean_url,
            image_url=sp.get("image_url") or "",
        )
        if not res.get("ok") or not res.get("slug"):
            continue
        cslug = str(res["slug"])
        created_slugs.append(cslug)
        _, _, norm_rec, _ = await async_enrich_recipe_in_mealie(hass, cslug, use_ai=True)
        if isinstance(norm_rec, dict):
            indexed_recipes.append(build_indexed_recipe(norm_rec))
        else:
            ok_d, raw_d = await mealie_conn.async_get_recipe(hass, cslug, timeout=15.0)
            if ok_d and isinstance(raw_d, dict):
                indexed_recipes.append(build_indexed_recipe(raw_d))

    if not created_slugs:
        return None
    return {"slugs": created_slugs, "indexed_recipes": indexed_recipes}


async def _trigger_webhook_sync(
    hass: HomeAssistant,
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Handle push notifications from Mealie webhooks with a debounced incremental sync.

    Drops burst deliveries within ``_WEBHOOK_DEBOUNCE_SEC`` seconds and spawns
    a background task that refreshes on-hand tools, syncs the Mealie recipe
    list, and schedules detail indexing for modified/new slugs.

    Args:
        hass: Active Home Assistant instance.
        payload: Optional decoded JSON payload sent by Mealie's webhook.

    Returns:
        Dict ``{"ok": True, "debounced": True, "queued": 0}`` when throttled,
        or ``{"ok": True, "accepted": True, "event": ...}`` when scheduled.

    Side effects:
        Updates ``meals_webhook_last_ts`` in ``hass.data`` and spawns a
        background HA sync task.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    now = time.time()
    last_ts = float(domain_data.get("meals_webhook_last_ts") or 0.0)
    if (now - last_ts) < _WEBHOOK_DEBOUNCE_SEC:
        return {"ok": True, "debounced": True, "queued": 0}
    domain_data["meals_webhook_last_ts"] = now

    async def _run_sync() -> None:
        """Execute the debounced background sync from Mealie into the local index.

        Returns:
            None.
        """
        try:
            await _get_on_hand_tools_info(hass, force=True)
            ok_s, _total, needs_detail, _err = await _sync_recipe_list_into_index(hass, force_full=False)
            if ok_s and needs_detail:
                _schedule_detail_indexer(hass, needs_detail)
        except Exception as err:
            _LOGGER.debug("Mealie webhook background sync error: %s", err)

    hass.async_create_task(_run_sync())
    return {
        "ok": True,
        "accepted": True,
        "event": str((payload or {}).get("title") or (payload or {}).get("event") or "mealie_webhook")[:80],
    }


def _ensure_meals_engine(hass: HomeAssistant) -> None:
    """Register Home Assistant WebSocket services and the live Mealie push-sync webhook.

    Idempotently registers ``home_hub.meals_save_recipe``,
    ``home_hub.meals_bulk_plan``, and ``home_hub.meals_walmart_align_bulk``
    (with ``SupportsResponse.OPTIONAL`` so large frontend payloads bypass the
    GET-only status view) plus webhook ``home_hub_mealie_sync``, gated by
    ``MEALS_ENGINE_VER`` for hot-reload updates.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None.

    Side effects:
        Registers HA services and an HA webhook handler, and records
        ``meals_engine_ver`` in ``hass.data[DOMAIN]``.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    # Gate re-registration on MEALS_ENGINE_VER so hot-reloads refresh handlers only when bumped
    if domain_data.get("meals_engine_ver") == MEALS_ENGINE_VER:
        return
    domain_data["meals_engine_ver"] = MEALS_ENGINE_VER

    async def _handle_meals_save_svc(call: Any) -> dict[str, Any]:
        """Handle HA WebSocket service ``home_hub.meals_save_recipe``.

        Args:
            call: Home Assistant ``ServiceCall`` with recipe fields in ``call.data``.

        Returns:
            Result dict from ``_dispatch_meals_cmd(..., "save_recipe", ...)``.
        """
        d = dict(call.data or {})
        return await _dispatch_meals_cmd(hass, "save_recipe", d)

    async def _handle_meals_bulk_plan_svc(call: Any) -> dict[str, Any]:
        """Handle HA WebSocket service ``home_hub.meals_bulk_plan``.

        Args:
            call: Home Assistant ``ServiceCall`` with mealplan entries in ``call.data``.

        Returns:
            Result dict from ``_dispatch_meals_cmd(..., "mealplan_bulk_add", ...)``.
        """
        d = dict(call.data or {})
        return await _dispatch_meals_cmd(hass, "mealplan_bulk_add", d)

    async def _handle_meals_walmart_bulk_svc(call: Any) -> dict[str, Any]:
        """Handle HA WebSocket service ``home_hub.meals_walmart_align_bulk``.

        Args:
            call: Home Assistant ``ServiceCall`` with Walmart alignment entries in ``call.data``.

        Returns:
            Result dict from ``_dispatch_meals_cmd(..., "walmart_align_bulk", ...)``.
        """
        d = dict(call.data or {})
        return await _dispatch_meals_cmd(hass, "walmart_align_bulk", d)

    async def _handle_mealie_webhook(
        _hass: HomeAssistant,
        _webhook_id: str,
        request: web.Request,
    ) -> web.Response:
        """Receive HTTP webhook callbacks from Mealie and trigger debounced sync.

        Args:
            _hass: Home Assistant instance passed by the webhook component.
            _webhook_id: Registered webhook identifier.
            request: Incoming aiohttp webhook POST request.

        Returns:
            JSON ``web.Response`` from ``_trigger_webhook_sync``.
        """
        body: dict[str, Any] = {}
        try:
            txt = await request.text()
            if txt.strip():
                parsed = json.loads(txt)
                if isinstance(parsed, dict):
                    body = parsed
        except Exception:
            # Accept empty or non-JSON webhook pings gracefully
            pass
        res = await _trigger_webhook_sync(_hass, body)
        return web.json_response(res)

    # Large payloads use HA WebSocket services with SupportsResponse.OPTIONAL since status view is GET-only at boot
    try:
        hass.services.async_register(
            DOMAIN,
            "meals_save_recipe",
            _handle_meals_save_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "meals_bulk_plan",
            _handle_meals_bulk_plan_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "meals_walmart_align_bulk",
            _handle_meals_walmart_bulk_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
    except Exception as err:
        _LOGGER.debug("Register meals services error: %s", err)

    # Unregister any prior webhook handle before registering the refreshed callback
    try:
        from homeassistant.components import webhook as ha_webhook

        try:
            ha_webhook.async_unregister(hass, _WEBHOOK_ID)
        except Exception:
            pass
        ha_webhook.async_register(
            hass,
            DOMAIN,
            "Home Hub Mealie Sync",
            _WEBHOOK_ID,
            _handle_mealie_webhook,
        )
    except Exception as err:
        _LOGGER.debug("Register Mealie webhook error: %s", err)


async def handle_meals_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP GET/POST entrypoint for ``action=meals_hub``.

    Ensures WebSocket services and the Mealie push-sync webhook are registered,
    merges query parameters with optional POST JSON body fields, proxies
    recipe images on ``cmd=image``, and dispatches all other commands through
    ``_dispatch_meals_cmd``.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp request.

    Returns:
        Binary image ``web.Response`` for ``cmd=image``, HTTP 400 JSON error
        for malformed POST JSON, or JSON ``web.Response`` from
        ``_dispatch_meals_cmd``.
    """
    _ensure_meals_engine(hass)
    params: dict[str, Any] = dict(request.query)

    # Merge optional JSON POST body over query parameters
    if request.method.upper() == "POST":
        try:
            body_text = await request.text()
            if body_text.strip():
                body_json = json.loads(body_text)
                if isinstance(body_json, dict):
                    params.update(body_json)
        except Exception as err:
            return web.json_response({"ok": False, "error": f"Invalid JSON body: {err}"}, status=400)

    cmd = str(params.get("cmd") or "status").strip().lower()
    # Proxy recipe images directly from Mealie via Shopping Hub's shared image helper
    if cmd == "image":
        rid = str(params.get("recipe_id") or params.get("id") or "").strip()
        return await shopping._handle_mealie_image(hass, rid)

    result = await _dispatch_meals_cmd(hass, cmd, params)
    return web.json_response(result)
