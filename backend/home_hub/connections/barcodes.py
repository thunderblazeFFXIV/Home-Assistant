"""External barcode and Open Food Facts HTTP connector for Shopping Hub.

Queries unauthenticated public product APIs (identifying via ``USER_AGENT``) in
a bounded fallback cascade:
1. Open Food Facts v2 (richest grocery nutrition, ingredient, and allergen data).
2. UPCitemdb public trial API (general retail metadata and multi-store offers,
   with immediate bailout on HTTP 429 rate limits).
3. Open Products Facts v2 & Open Beauty Facts v2 (household and personal-care
   fallbacks).

Also handles local thumbnail caching under ``www/hub/assets/shopping/``. Pure
parsing, sanitization, and lookup tables live in
``home_hub.helpers.shopping_helpers`` (re-exported here for callers).
"""

from __future__ import annotations

from collections.abc import Callable
import hashlib
import os
import re
from typing import Any
from urllib.parse import quote as url_quote

import aiohttp
from homeassistant.core import HomeAssistant

from ..helpers.shopping_helpers import (
    ALLERGEN_ALIASES,
    CANONICAL_CLAIM_LOOKUP,
    CLAIM_PATTERNS,
    MERCHANT_STORE_PATTERNS,
    OFF_LABEL_MAP,
    _best_offer_price,
    _parse_float,
    _parse_off_product,
    best_offer_price,
    clean_image_url,
    clean_product_url,
    extract_allergens,
    extract_nutrient_claims,
    extract_pure_upc,
    match_merchant_store_id,
    normalize_allergen_token,
    normalize_department,
    normalize_us_item_id,
    parse_float,
    parse_off_product,
    parse_string_list_input,
    parse_upcitemdb_item,
    pick_best_off_search_product,
    save_image_bytes_sync,
    upc_canonical_key,
    upc_variants,
)
from ..shared import _LOGGER, _pooled_session

USER_AGENT = "HomeHubShopping/1.0 (homeassistant)"

__all__ = [
    "ALLERGEN_ALIASES",
    "CANONICAL_CLAIM_LOOKUP",
    "CLAIM_PATTERNS",
    "MERCHANT_STORE_PATTERNS",
    "OFF_LABEL_MAP",
    "USER_AGENT",
    "_best_offer_price",
    "_parse_float",
    "_parse_off_product",
    "async_lookup_external_upc",
    "async_lookup_open_food_facts",
    "best_offer_price",
    "cache_upc_image",
    "clean_image_url",
    "clean_product_url",
    "extract_allergens",
    "extract_nutrient_claims",
    "extract_pure_upc",
    "match_merchant_store_id",
    "normalize_allergen_token",
    "normalize_department",
    "normalize_us_item_id",
    "parse_float",
    "parse_off_product",
    "parse_string_list_input",
    "parse_upcitemdb_item",
    "pick_best_off_search_product",
    "save_image_bytes_sync",
    "upc_canonical_key",
    "upc_variants",
]


# --- Product Thumbnail Disk Caching ---


async def cache_upc_image(
    hass: HomeAssistant,
    session: aiohttp.ClientSession,
    upc_code: str,
    remote_url: str,
) -> str:
    """Cache a remote UPC product thumbnail locally to ``www/hub/assets/shopping/upc_<upc>.jpg``.

    Args:
        hass: Active Home Assistant instance used to resolve config paths and run
            blocking disk I/O in the executor thread pool.
        session: Shared ``aiohttp.ClientSession`` for fetching the remote thumbnail.
        upc_code: Product barcode used to derive the deterministic local filename;
            falls back to a SHA-256 prefix of ``remote_url`` when empty.
        remote_url: Candidate remote HTTP(S) or already-local ``/local/...`` image URL.

    Returns:
        Local ``/local/hub/assets/shopping/<slug>.jpg`` URL when already cached or
        saved, the original ``/local/...`` path if already local, the cleaned remote
        URL if downloading/saving fails, or ``""`` when the input URL is invalid.

    Notes:
        Only persists responses between 512 bytes and 3 MB to avoid caching HTML error
        stubs or oversized files.
    """
    # Short-circuit empty values, already-local assets, and non-HTTP(S) URLs.
    raw = str(remote_url or "").strip()
    if not raw:
        return ""
    if raw.startswith("/local/"):
        return raw
    clean_remote = clean_image_url(raw)
    if not clean_remote or not clean_remote.startswith(("http://", "https://")):
        return ""

    # Key cached files by digits-only UPC, falling back to a URL hash when no barcode is present.
    safe_upc = re.sub(r"\D+", "", str(upc_code or ""))[:14]
    slug = f"upc_{safe_upc}" if safe_upc else f"upc_{hashlib.sha256(clean_remote.encode('utf-8')).hexdigest()[:12]}"
    asset_path = hass.config.path("www", "hub", "assets", "shopping", f"{slug}.jpg")
    local_url = f"/local/hub/assets/shopping/{slug}.jpg"
    try:
        # Reuse an already-cached thumbnail on disk without making a network request.
        exists = await hass.async_add_executor_job(os.path.isfile, asset_path)
        if exists:
            return local_url
        async with session.get(
            clean_remote,
            headers={"User-Agent": USER_AGENT},
            timeout=aiohttp.ClientTimeout(total=6.0),
        ) as img_resp:
            if img_resp.status == 200:
                img_bytes = await img_resp.read()
                # Guard against tiny HTML error stubs (<512 B) and oversized non-thumbnail downloads (>3 MB).
                if 512 <= len(img_bytes) <= 3_000_000:
                    saved = await hass.async_add_executor_job(save_image_bytes_sync, asset_path, img_bytes)
                    if saved:
                        return local_url
    except Exception as img_err:
        _LOGGER.debug("UPC image cache error (%s): %s", safe_upc or clean_remote, img_err)
    # Fall back to the sanitized remote URL so the UI can still attempt direct rendering.
    return clean_remote


# --- Open Food Facts Enrichment ---


async def async_lookup_open_food_facts(
    hass: HomeAssistant,
    *,
    upc: str = "",
    name: str = "",
    slug: str = "",
    download_image: bool = True,
) -> dict[str, Any]:
    """Query Open Food Facts by UPC (v2) with search fallback (cgi/search.pl) for full product enrichment.

    Args:
        hass: Active Home Assistant instance for pooled HTTP sessions and local image storage.
        upc: Optional product barcode (8–14 digits after stripping non-digits).
        name: Optional product name used for ``cgi/search.pl`` fallback when UPC lookup
            misses or no valid barcode is provided.
        slug: Optional filename stem for locally cached product thumbnails; defaults to
            a SHA-256-derived ``off_<hash>`` slug.
        download_image: When ``True``, downloads and caches the matched product image
            into ``www/hub/assets/shopping/<slug>.jpg``.

    Returns:
        Dictionary with keys ``found`` (``bool``), ``source`` (``"upc"``, ``"search"``,
        or ``""``), ``name``, ``brand``, ``qty``, ``upc``, ``department``,
        ``department_path``, ``ingredients``, ``allergens``, ``nutrient_claims``,
        ``nutriscore_grade``, and ``image_url``.

    Notes:
        Tries up to 4 normalized UPC variants against OFF v2 before falling back to
        name search. Network and parse failures are logged at debug level and return
        the partial/unfound result without raising.
    """
    clean_upc = re.sub(r"\D+", "", str(upc or ""))
    clean_name = str(name or "").strip()
    result: dict[str, Any] = {
        "found": False,
        "source": "",
        "name": "",
        "brand": "",
        "qty": "",
        "upc": clean_upc if 8 <= len(clean_upc) <= 14 else "",
        "department": "",
        "department_path": [],
        "ingredients": "",
        "allergens": [],
        "nutrient_claims": [],
        "nutriscore_grade": "",
        "image_url": "",
    }
    # Bail out early if neither a valid barcode length nor a search name was supplied.
    if not (8 <= len(clean_upc) <= 14) and not clean_name:
        return result

    headers = {"User-Agent": USER_AGENT}
    prod: dict[str, Any] | None = None
    source = ""

    try:
        async with _pooled_session(hass) as session:
            # Step 1: Direct UPC lookup (v2) trying normalized barcode variants (e.g. UPC-A / EAN-13 zero-padding)
            if 8 <= len(clean_upc) <= 14:
                off_codes = [v for v in upc_variants(clean_upc) if 8 <= len(v) <= 14][:4]
                for code in off_codes:
                    url = f"https://world.openfoodfacts.org/api/v2/product/{code}.json"
                    try:
                        async with session.get(
                            url,
                            headers=headers,
                            timeout=aiohttp.ClientTimeout(total=8.0),
                        ) as resp:
                            if resp.status == 200:
                                payload = await resp.json(content_type=None)
                                # OFF v2 returns HTTP 200 with status=0 for misses; status=1 confirms a match.
                                if (
                                    isinstance(payload, dict)
                                    and payload.get("status") == 1
                                    and isinstance(payload.get("product"), dict)
                                ):
                                    prod = payload["product"]
                                    source = "upc"
                                    break
                    except Exception as upc_err:
                        _LOGGER.debug("Open Food Facts UPC lookup error (%s): %s", code, upc_err)

            # Step 2: Search fallback by product name
            if prod is None and clean_name:
                search_url = "https://world.openfoodfacts.org/cgi/search.pl"
                search_params = {
                    "search_terms": clean_name,
                    "search_simple": "1",
                    "action": "process",
                    "json": "1",
                    "page_size": "3",
                }
                try:
                    async with session.get(
                        search_url,
                        params=search_params,
                        headers=headers,
                        timeout=aiohttp.ClientTimeout(total=10.0),
                    ) as resp:
                        if resp.status == 200:
                            payload = await resp.json(content_type=None)
                            products = payload.get("products") if isinstance(payload, dict) else None
                            best = pick_best_off_search_product(products)
                            if best is not None:
                                prod = best
                                source = "search"
                except Exception as srch_err:
                    _LOGGER.debug("Open Food Facts search error (%s): %s", clean_name, srch_err)

            if prod is None:
                return result

            # Normalize raw OFF fields into the Home Hub enrichment structure.
            parsed = parse_off_product(prod)
            result.update({
                "found": True,
                "source": source,
                "name": parsed["name"],
                "brand": parsed["brand"],
                "qty": parsed["qty"],
                "upc": parsed["upc"] or result["upc"],
                "department": parsed["department"],
                "department_path": parsed["department_path"],
                "ingredients": parsed["ingredients"],
                "allergens": parsed["allergens"],
                "nutrient_claims": parsed["nutrient_claims"],
                "nutriscore_grade": parsed["nutriscore_grade"],
            })

            # Optionally fetch and locally cache the matched product thumbnail within size bounds.
            img_remote = parsed.get("image_remote") or ""
            if download_image and img_remote.startswith("http"):
                eff_slug = slug or f"off_{hashlib.sha256((result['upc'] or clean_name or parsed['name']).encode('utf-8')).hexdigest()[:12]}"
                try:
                    async with session.get(
                        img_remote,
                        headers=headers,
                        timeout=aiohttp.ClientTimeout(total=6.0),
                    ) as img_resp:
                        if img_resp.status == 200:
                            img_bytes = await img_resp.read()
                            if 512 <= len(img_bytes) <= 3_000_000:
                                asset_path = hass.config.path("www", "hub", "assets", "shopping", f"{eff_slug}.jpg")
                                saved = await hass.async_add_executor_job(save_image_bytes_sync, asset_path, img_bytes)
                                if saved:
                                    result["image_url"] = f"/local/hub/assets/shopping/{eff_slug}.jpg"
                except Exception as img_err:
                    _LOGGER.debug("OFF image download error (%s): %s", clean_upc or clean_name, img_err)
    except Exception as err:
        _LOGGER.debug("Open Food Facts lookup error (%s / %s): %s", clean_upc, clean_name, err)
    return result


# --- Multi-Source External UPC Cascade ---


async def _build_off_result(
    hass: HomeAssistant,
    session: aiohttp.ClientSession,
    src_name: str,
    code: str,
    product: dict[str, Any],
    classify_aisle: Callable[[str, Any, str], str] | None = None,
) -> dict[str, Any] | None:
    """Normalize an Open Food/Products/Beauty Facts product record into the Shopping Hub schema.

    Args:
        hass: Active Home Assistant instance used when caching the product thumbnail.
        session: Active ``aiohttp.ClientSession`` for thumbnail download.
        src_name: Source identifier (e.g. ``"open_food_facts"``, ``"open_products_facts"``,
            ``"open_beauty_facts"``).
        code: Barcode variant that matched the upstream API.
        product: Raw ``product`` dictionary from the Open*Facts v2 JSON payload.
        classify_aisle: Optional callback ``(name, department, brand) -> aisle`` used to
            assign a Shopping Hub aisle.

    Returns:
        Normalized Shopping Hub product dictionary (with keys ``source``, ``name``,
        ``brand``, ``aisle``, ``stores``, ``price``, ``price_source``, ``store_prices``,
        ``store_urls``, ``image_url``, ``upc``, ``us_item_id``, ``department``,
        ``department_path``, ``nutrient_claims``, ``ingredients``, and ``allergens``),
        or ``None`` if the parsed product has no usable name.
    """
    parsed = parse_off_product(product)
    # Reject incomplete upstream records that lack a displayable product name.
    if not parsed["name"]:
        return None
    resolved_upc = parsed["upc"] or code
    img_url = await cache_upc_image(hass, session, resolved_upc, parsed.get("image_remote") or "")
    aisle = classify_aisle(parsed["name"], parsed["department"], parsed["brand"]) if classify_aisle is not None else ""
    return {
        "source": src_name,
        "name": parsed["name"],
        "brand": parsed["brand"],
        "aisle": aisle,
        "stores": [],
        "price": None,
        "price_source": "est",
        "store_prices": {},
        "store_urls": {},
        "image_url": img_url,
        "upc": resolved_upc,
        "us_item_id": "",
        "department": parsed["department"],
        "department_path": parsed["department_path"],
        "nutrient_claims": parsed["nutrient_claims"],
        "ingredients": parsed["ingredients"],
        "allergens": parsed["allergens"],
    }


async def async_lookup_external_upc(
    hass: HomeAssistant,
    upc: str,
    *,
    classify_aisle: Callable[[str, Any, str], str] | None = None,
) -> dict[str, Any] | None:
    """Query external barcode databases: Open Food Facts v2 -> UPCitemdb -> Open Products/Beauty Facts v2.

    Args:
        hass: Active Home Assistant instance for pooled HTTP sessions and thumbnail caching.
        upc: Raw barcode string (must contain 8–14 digits after stripping non-digits).
        classify_aisle: Optional callback ``(name, department, brand) -> aisle`` applied
            to the first matching product record.

    Returns:
        Normalized Shopping Hub product dictionary from the first external source that
        returns a valid product (with ``source`` set to ``"open_food_facts"``,
        ``"upcitemdb"``, ``"open_products_facts"``, or ``"open_beauty_facts"``), or
        ``None`` when the barcode is invalid or no source matched.

    Notes:
        Uses bounded variant retry budgets per provider and exits the UPCitemdb stage
        immediately on HTTP 429 rate-limit responses to keep scan latency predictable.
    """
    # Strip non-digits and validate standard barcode length (EAN-8 through GTIN-14).
    digits = re.sub(r"\D+", "", str(upc or ""))
    if not (8 <= len(digits) <= 14):
        return None
    variants = upc_variants(digits)
    if not variants:
        return None

    api_variants = [v for v in variants if 8 <= len(v) <= 14]
    headers_off = {"User-Agent": USER_AGENT}
    headers_upc = {
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }

    try:
        async with _pooled_session(hass) as session:
            # Source 1 (External): Open Food Facts v2 (8s timeout) — prioritized for richest grocery metadata.
            for code in api_variants[:4]:
                off_url = f"https://world.openfoodfacts.org/api/v2/product/{code}.json"
                try:
                    async with session.get(
                        off_url,
                        headers=headers_off,
                        timeout=aiohttp.ClientTimeout(total=8.0),
                    ) as resp:
                        if resp.status != 200:
                            continue
                        payload = await resp.json(content_type=None)
                        if not (
                            isinstance(payload, dict)
                            and payload.get("status") == 1
                            and isinstance(payload.get("product"), dict)
                        ):
                            continue
                        built = await _build_off_result(
                            hass, session, "open_food_facts", code, payload["product"], classify_aisle
                        )
                        if built is not None:
                            return built
                except Exception as off_err:
                    _LOGGER.debug("UPC OFF v2 lookup error (%s): %s", code, off_err)

            # Source 2 (External): UPCitemdb Free Public Lookup (8s timeout) — adds retail offers/pricing.
            # Prefer raw digits plus standard UPC-A (12), EAN-13 (13), and EAN-8 (8) lengths.
            upcitemdb_codes: list[str] = []
            for cand in [digits] + [v for v in api_variants if len(v) in (12, 13, 8)]:
                if cand and cand not in upcitemdb_codes:
                    upcitemdb_codes.append(cand)
            for code in upcitemdb_codes[:3]:
                uidb_url = f"https://api.upcitemdb.com/prod/trial/lookup?upc={url_quote(code, safe='')}"
                try:
                    async with session.get(
                        uidb_url,
                        headers=headers_upc,
                        timeout=aiohttp.ClientTimeout(total=8.0),
                    ) as resp:
                        # Stop retrying UPCitemdb immediately on 429 so we fall through to Source 3 without burning quota.
                        if resp.status == 429:
                            _LOGGER.debug("UPCitemdb rate-limited (429) for %s", code)
                            break
                        if resp.status != 200:
                            continue
                        payload = await resp.json(content_type=None)
                        items = payload.get("items") if isinstance(payload, dict) else None
                        if not isinstance(items, list) or not items or not isinstance(items[0], dict):
                            continue
                        parsed_item = parse_upcitemdb_item(items[0], fallback_code=code)
                        if parsed_item is None:
                            continue
                        # Cache any remote thumbnail and map UPCitemdb retail offers into the hub schema.
                        img_remote = parsed_item.pop("image_remote", "")
                        img_url = (
                            await cache_upc_image(hass, session, parsed_item["upc"], img_remote)
                            if img_remote
                            else ""
                        )
                        return {
                            "source": "upcitemdb",
                            "name": parsed_item["name"],
                            "brand": parsed_item["brand"],
                            "aisle": (
                                classify_aisle(parsed_item["name"], parsed_item["department"], parsed_item["brand"])
                                if classify_aisle is not None
                                else ""
                            ),
                            "stores": parsed_item["stores"],
                            "price": parsed_item["price"],
                            "price_source": parsed_item["price_source"],
                            "store_prices": parsed_item["store_prices"],
                            "store_urls": parsed_item["store_urls"],
                            "image_url": img_url,
                            "upc": parsed_item["upc"],
                            "us_item_id": parsed_item["us_item_id"],
                            "department": parsed_item["department"],
                            "department_path": parsed_item["department_path"],
                            "nutrient_claims": parsed_item["nutrient_claims"],
                            "ingredients": "",
                            "allergens": [],
                        }
                except Exception as uidb_err:
                    _LOGGER.debug("UPCitemdb lookup error (%s): %s", code, uidb_err)

            # Source 3 (External): Open Products Facts / Open Beauty Facts fallback (6s timeout)
            # Covers non-food household/personal-care items with tighter retry budgets to bound scan latency.
            fallback_hosts = (
                ("open_products_facts", "https://world.openproductsfacts.org/api/v2/product"),
                ("open_beauty_facts", "https://world.openbeautyfacts.org/api/v2/product"),
            )
            for src_name, base_url in fallback_hosts:
                max_tries = 3 if src_name == "open_products_facts" else 2
                for code in api_variants[:max_tries]:
                    fb_url = f"{base_url}/{code}.json"
                    try:
                        async with session.get(
                            fb_url,
                            headers=headers_off,
                            timeout=aiohttp.ClientTimeout(total=6.0),
                        ) as resp:
                            if resp.status != 200:
                                continue
                            payload = await resp.json(content_type=None)
                            if not (
                                isinstance(payload, dict)
                                and payload.get("status") == 1
                                and isinstance(payload.get("product"), dict)
                            ):
                                continue
                            built = await _build_off_result(
                                hass, session, src_name, code, payload["product"], classify_aisle
                            )
                            if built is not None:
                                return built
                    except Exception as fb_err:
                        _LOGGER.debug("%s lookup error (%s): %s", src_name, code, fb_err)
    except Exception as err:
        _LOGGER.debug("async_lookup_external_upc error (%s): %s", digits, err)

    return None
