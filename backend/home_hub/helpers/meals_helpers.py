"""Pure recipe classification, search, faceted filtering, enrichment & alignment helpers for Meals Hub.

Strictly stdlib-only (zero Home Assistant, aiohttp, connection, or domain imports)
so taxonomy extraction, Mealie tool/category/tag enrichment, salt-and-pepper splitting,
sitemap discovery, Walmart ingredient alignment, and WPRM multi-recipe splitting remain
pure, side-effect-free, and directly unit-testable.
"""

from __future__ import annotations

from collections import Counter
from datetime import datetime, timezone
import html
from html.parser import HTMLParser
import json
import re
from typing import Any
from urllib.parse import quote as url_quote, unquote as url_unquote, urlparse
import uuid
import xml.etree.ElementTree as ET

from .walmart_staples import WALMART_GROCERY_STAPLES

# ---------------------------------------------------------------------------
# Canonical Recipe Book Taxonomies (Tools, Proteins, Courses, Diets)
# ---------------------------------------------------------------------------

KITCHEN_TOOLS: tuple[dict[str, str], ...] = (
    {"id": "oven", "label": "Oven / Bake", "emoji": "🔥"},
    {"id": "stovetop", "label": "Stovetop / Skillet", "emoji": "🍳"},
    {"id": "blender", "label": "Blender", "emoji": "🌀"},
    {"id": "food_processor", "label": "Food Processor", "emoji": "⚙️"},
    {"id": "slow_cooker", "label": "Slow Cooker", "emoji": "🍲"},
    {"id": "instant_pot", "label": "Instant Pot", "emoji": "⏱️"},
    {"id": "air_fryer", "label": "Air Fryer", "emoji": "💨"},
    {"id": "microwave", "label": "Microwave", "emoji": "📡"},
    {"id": "grill", "label": "Grill", "emoji": "🥩"},
    {"id": "mixer", "label": "Mixer", "emoji": "🥣"},
    {"id": "no_cook", "label": "No-Cook", "emoji": "❄️"},
)

PROTEIN_TYPES: tuple[dict[str, str], ...] = (
    {"id": "chicken", "label": "Chicken", "emoji": "🍗"},
    {"id": "beef", "label": "Beef", "emoji": "🥩"},
    {"id": "pork", "label": "Pork & Sausage", "emoji": "🥓"},
    {"id": "turkey", "label": "Turkey", "emoji": "🦃"},
    {"id": "seafood", "label": "Fish & Seafood", "emoji": "🐟"},
    {"id": "lamb", "label": "Lamb", "emoji": "🐑"},
    {"id": "eggs", "label": "Eggs", "emoji": "🥚"},
    {"id": "meatless", "label": "Meatless", "emoji": "🥬"},
)

COURSE_TYPES: tuple[dict[str, str], ...] = (
    {"id": "breakfast", "label": "Breakfast", "emoji": "🌅"},
    {"id": "lunch", "label": "Lunch", "emoji": "🥪"},
    {"id": "dinner", "label": "Dinner", "emoji": "🍽️"},
    {"id": "side", "label": "Side", "emoji": "🥦"},
    {"id": "snack", "label": "Snack", "emoji": "🥨"},
    {"id": "dessert", "label": "Dessert", "emoji": "🍰"},
    {"id": "drink", "label": "Drink", "emoji": "🥤"},
    {"id": "alcohol", "label": "Alcohol", "emoji": "🍸"},
    {"id": "salad", "label": "Salads & Bowls", "emoji": "🥗"},
    {"id": "soup", "label": "Soups & Stews", "emoji": "🍲"},
    {"id": "sauce", "label": "Sauces & Dips", "emoji": "🥫"},
)

MEALIE_MEANT_FOR_CATEGORIES: tuple[str, ...] = (
    "Breakfast",
    "Lunch",
    "Dinner",
    "Side",
    "Snack",
    "Dessert",
    "Drink",
    "Alcohol",
    "Sauce & Condiment",
)

MEALIE_CATEGORY_TO_COURSE_ID: dict[str, str] = {
    "breakfast": "breakfast",
    "lunch": "lunch",
    "dinner": "dinner",
    "side": "side",
    "snack": "snack",
    "dessert": "dessert",
    "drink": "drink",
    "alcohol": "alcohol",
    "salad": "salad",
    "salads & bowls": "salad",
    "soup": "soup",
    "soups & stews": "soup",
    "sauce & condiment": "sauce",
    "sauce-condiment": "sauce",
    "sauce": "sauce",
    "condiment": "sauce",
}

MEALIE_TAG_TO_PROTEIN_ID: dict[str, str] = {
    "chicken": "chicken",
    "beef": "beef",
    "pork": "pork",
    "pork & sausage": "pork",
    "turkey": "turkey",
    "seafood": "seafood",
    "fish & seafood": "seafood",
    "lamb": "lamb",
    "eggs": "eggs",
    "meatless": "meatless",
}

MEALIE_TAG_TO_DIET_ID: dict[str, str] = {
    "gluten-free": "gluten_free",
    "gluten free": "gluten_free",
    "dairy-free": "dairy_free",
    "dairy free": "dairy_free",
    "paleo": "paleo",
    "whole30": "whole30",
    "whole 30": "whole30",
    "low-carb": "low_carb",
    "low carb": "low_carb",
    "low-carb / keto": "low_carb",
    "keto": "low_carb",
    "vegan": "vegan",
    "one-pan": "one_pan",
    "one pan": "one_pan",
    "one-pan / sheet-pan": "one_pan",
}

MEALIE_TOOL_ALIAS_TO_CORE_ID: dict[str, str] = {
    "oven": "oven",
    "oven / bake": "oven",
    "stovetop": "stovetop",
    "stovetop / skillet": "stovetop",
    "blender": "blender",
    "immersion blender": "blender",
    "food processor": "food_processor",
    "slow cooker": "slow_cooker",
    "instant pot": "instant_pot",
    "pressure cooker": "instant_pot",
    "air fryer": "air_fryer",
    "microwave": "microwave",
    "grill": "grill",
    "mixer": "mixer",
    "stand mixer": "mixer",
    "hand mixer": "mixer",
    "no-cook": "no_cook",
    "no cook": "no_cook",
}

_MEALIE_TOOL_EMOJI_MAP: dict[str, str] = {
    "oven": "🔥",
    "stovetop": "🍳",
    "blender": "🌀",
    "immersion_blender": "🌀",
    "food_processor": "⚙️",
    "slow_cooker": "🍲",
    "instant_pot": "⏱️",
    "air_fryer": "💨",
    "microwave": "📡",
    "grill": "🥩",
    "mixer": "🥣",
    "stand_mixer": "🥣",
    "hand_mixer": "🥣",
    "no_cook": "❄️",
    "skillet": "🍳",
    "cast_iron_skillet": "🍳",
    "grill_pan": "🍳",
    "dutch_oven": "🥘",
    "saucepan": "🍲",
    "stockpot": "🍲",
    "wok": "🥘",
    "sheet_pan": "📋",
    "baking_dish": "🥘",
    "casserole_dish": "🥘",
    "roasting_pan": "🥘",
    "muffin_tin": "🧁",
    "loaf_pan": "🍞",
    "cake_pan": "🎂",
    "pie_dish": "🥧",
    "springform_pan": "🎂",
    "ramekins": "🍮",
    "waffle_maker": "🧇",
    "ice_cream_maker": "🍨",
    "measuring_cups": "🥛",
    "measuring_spoons": "🥄",
    "mixing_bowl": "🥣",
    "cutting_board": "🪵",
    "chef_s_knife": "🔪",
    "whisk": "🥄",
    "spatula": "🥄",
    "wooden_spoon": "🥄",
    "tongs": "🥢",
    "colander": "🧺",
    "fine_mesh_strainer": "🧺",
    "cheese_grater": "🧀",
    "microplane_zester": "🍋",
    "citrus_juicer": "🍋",
    "garlic_press": "🧄",
    "vegetable_peeler": "🥕",
    "potato_masher": "🥔",
    "rolling_pin": "🥐",
    "meat_thermometer": "🌡️",
    "parchment_paper": "📄",
    "aluminum_foil": "📄",
    "can_opener": "🥫",
    "cocktail_shaker": "🍸",
    "popsicle_molds": "🍦",
    "mason_jar": "🫙",
    "skewers": "🍢",
    "baking_liners": "🧁",
}


# ---------------------------------------------------------------------------
# Mealie Tool Normalization, On-Hand Filtering & Dynamic Taxonomies
# ---------------------------------------------------------------------------


def slugify_taxonomy_id(name: Any) -> str:
    """Convert a Mealie organizer name into a clean snake_case filter identifier.

    Normalizes punctuation, spaces, and casing (e.g., ``"Muffin Tin"`` -> ``"muffin_tin"``,
    ``"Chef's Knife"`` -> ``"chef_s_knife"``).

    Args:
        name: Raw organizer name or slug value from Mealie.

    Returns:
        Lowercase ASCII snake_case identifier string, or ``""`` when empty.
    """
    return re.sub(r"[^a-z0-9]+", "_", str(name or "").strip().lower()).strip("_")


def extract_tool_ids_from_mealie_tools(mealie_tools: list[str]) -> list[str]:
    """Derive canonical and dynamic snake_case tool filter IDs directly from Mealie's recipe tools.

    Emits both the mapped core appliance ID (when a Mealie tool matches
    ``MEALIE_TOOL_ALIAS_TO_CORE_ID``) and its normalized snake_case ID so core appliance
    chips and granular tool chips both match the recipe.

    Args:
        mealie_tools: List of tool names/slugs from a Mealie recipe's ``tools`` field.

    Returns:
        Deduplicated list of lowercase tool filter IDs preserving discovery order.
    """
    out: list[str] = []
    for raw_t in mealie_tools or []:
        clean = str(raw_t or "").strip()
        if not clean:
            continue
        low = clean.lower()
        # Map known Mealie appliance aliases (e.g. "Immersion Blender" -> "blender") into core bucket IDs
        core_id = MEALIE_TOOL_ALIAS_TO_CORE_ID.get(low)
        if core_id and core_id not in out:
            out.append(core_id)
        # Always include the granular slug ID so specific tools (e.g. "muffin_tin") remain filterable
        slug_id = slugify_taxonomy_id(clean)
        if slug_id and slug_id not in out:
            out.append(slug_id)
    return out


def is_mealie_tool_on_hand(tool_obj: dict[str, Any], household_keys: set[str] | list[str] | None = None) -> bool:
    """Return True if a Mealie ``/api/organizers/tools`` record is marked On Hand for the household.

    Supports both Mealie's boolean ``onHand`` flag and its ``householdsWithTool`` list
    (matching household dicts by ``slug``/``id``/``name`` or plain strings).

    Args:
        tool_obj: Raw tool organizer dictionary from Mealie.
        household_keys: Optional collection of household slugs, IDs, or names to scope the check.

    Returns:
        ``True`` if the tool is on hand for the target household (or any household when
        ``household_keys`` is empty), else ``False``.
    """
    if not isinstance(tool_obj, dict):
        return False
    # Fast-path explicit Mealie boolean flag
    if tool_obj.get("onHand") is True:
        return True
    hwt = tool_obj.get("householdsWithTool")
    if not isinstance(hwt, list) or not hwt:
        return False
    norm_keys = {str(k or "").strip().lower() for k in (household_keys or []) if str(k or "").strip()}
    # Single-household fallback: when caller didn't scope by household, any non-empty assignment counts as on-hand
    if not norm_keys:
        return True
    # Match against household dicts (slug/id/name) or plain household identifier strings
    for entry in hwt:
        if isinstance(entry, dict):
            vals = (entry.get("slug"), entry.get("id"), entry.get("name"))
            if any(str(v or "").strip().lower() in norm_keys for v in vals):
                return True
        elif str(entry or "").strip().lower() in norm_keys:
            return True
    return False


_APPLIANCE_ON_HAND_CORE_MAP: dict[str, str] = {
    "oven": "oven",
    "oven / bake": "oven",
    "stovetop": "stovetop",
    "stovetop / skillet": "stovetop",
    "blender": "blender",
    "immersion blender": "blender",
    "food processor": "food_processor",
    "slow cooker": "slow_cooker",
    "crockpot": "slow_cooker",
    "instant pot": "instant_pot",
    "pressure cooker": "instant_pot",
    "air fryer": "air_fryer",
    "microwave": "microwave",
    "grill": "grill",
    "outdoor grill": "grill",
    "mixer": "mixer",
    "hand mixer": "mixer",
    "stand mixer": "mixer",
    "no-cook": "no_cook",
    "no cook": "no_cook",
}


def extract_on_hand_tool_ids(
    raw_tools: list[dict[str, Any]] | None,
    household_keys: set[str] | list[str] | None = None,
) -> tuple[set[str], list[str]]:
    """Extract on-hand tool IDs and display names directly from Mealie's ``/api/organizers/tools``.

    Includes both slugified granular IDs and mapped core appliance IDs (via
    ``_APPLIANCE_ON_HAND_CORE_MAP``) so recipes can be checked against either representation.

    Args:
        raw_tools: List of Mealie tool organizer dicts.
        household_keys: Optional household slugs/IDs/names to scope on-hand status.

    Returns:
        Tuple ``(on_hand_ids, sorted_on_hand_names)`` where ``on_hand_ids`` is a ``set[str]``
        of canonical/slug IDs and ``sorted_on_hand_names`` is a case-insensitively sorted
        list of unique display names.
    """
    ids: set[str] = set()
    names: list[str] = []
    seen_names: set[str] = set()
    for t in raw_tools or []:
        if not is_mealie_tool_on_hand(t, household_keys):
            continue
        clean = str(t.get("name") or t.get("slug") or "").strip()
        if not clean:
            continue
        low = clean.lower()
        # Preserve original display casing while deduplicating case-insensitively
        if low not in seen_names:
            seen_names.add(low)
            names.append(clean)
        sid = slugify_taxonomy_id(clean)
        if sid:
            ids.add(sid)
        # Also record core appliance alias so owning e.g. "Hand Mixer" satisfies "mixer"
        core_id = _APPLIANCE_ON_HAND_CORE_MAP.get(low)
        if core_id:
            ids.add(core_id)
    names.sort(key=lambda s: s.lower())
    return ids, names


def recipe_uses_only_on_hand_tools(rec: dict[str, Any], on_hand_ids: set[str] | None) -> bool:
    """Return True if every Mealie tool required by ``rec`` is marked On Hand.

    Prefers Mealie's explicit ``mealie_tools`` list over inferred core ``tools`` buckets
    so Mealie remains the single source of truth for equipment requirements.

    Args:
        rec: Indexed cookbook recipe dict.
        on_hand_ids: Set of tool IDs marked On Hand for the household.

    Returns:
        ``True`` if ``on_hand_ids`` is non-empty and all required recipe tools are present
        (or the recipe requires zero listed tools), else ``False``.
    """
    if not on_hand_ids:
        return False
    # Prefer Mealie's explicit recipe.tools over inferred core tool buckets when available
    raw_mt = rec.get("mealie_tools") or []
    if raw_mt:
        req_ids = [slugify_taxonomy_id(t) for t in raw_mt if slugify_taxonomy_id(t)]
    else:
        req_ids = [str(t).strip().lower() for t in (rec.get("tools") or []) if str(t).strip()]
    # Recipes requiring zero listed tools are always makeable with on-hand equipment
    if not req_ids:
        return True
    return all(tid in on_hand_ids for tid in req_ids)


def compute_top_missing_on_hand_tools(
    recipes: list[dict[str, Any]],
    on_hand_ids: set[str] | None,
    *,
    limit: int = 8,
) -> list[dict[str, Any]]:
    """Return the top Mealie tools not marked On Hand that exclude the most recipes.

    Counts each missing tool at most once per recipe so UI nudges highlight which
    equipment additions unlock the largest share of the cookbook.

    Args:
        recipes: List of indexed cookbook recipe dicts.
        on_hand_ids: Set of tool IDs currently marked On Hand.
        limit: Maximum number of missing tools to return (clamped to at least 1).

    Returns:
        List of dicts sorted by descending frequency, each with keys ``id``, ``name``,
        and ``recipe_count``. Returns ``[]`` if ``on_hand_ids`` is empty.
    """
    oh_set = set(on_hand_ids or ())
    if not oh_set:
        return []
    counts: Counter[str] = Counter()
    labels: dict[str, str] = {}
    for rec in recipes or []:
        if not isinstance(rec, dict):
            continue
        raw_mt = rec.get("mealie_tools") or []
        # Deduplicate per recipe so repeated tool mentions don't inflate recipe_count
        seen_rec: set[str] = set()
        for raw_t in raw_mt:
            clean = str(raw_t or "").strip()
            sid = slugify_taxonomy_id(clean)
            if not sid or sid in oh_set or sid in seen_rec:
                continue
            seen_rec.add(sid)
            counts[sid] += 1
            labels.setdefault(sid, clean)
    return [
        {"id": sid, "name": labels.get(sid, sid), "recipe_count": cnt}
        for sid, cnt in counts.most_common(max(1, limit))
    ]


def build_dynamic_mealie_taxonomies(
    recipes: list[dict[str, Any]],
    *,
    on_hand_tool_ids: set[str] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Build live frontend filter taxonomies strictly from what exists in Mealie's recipes and tools.

    Prevents ghost filter chips (such as appliances with zero recipes) while surfacing
    dynamic Mealie tools (tiered under ``"more"``) and custom Mealie categories ordered
    by cookbook frequency. ``gluten_free`` is always retained in the dietary taxonomy.

    Args:
        recipes: Indexed cookbook recipe dicts from Mealie.
        on_hand_tool_ids: Optional set of tool IDs currently marked On Hand.

    Returns:
        Dict with keys ``tools``, ``proteins``, ``courses``, and ``diets``, each mapping
        to a list of chip descriptor dicts (``id``, ``label``, ``emoji``, plus ``tier``
        and ``on_hand`` on tool descriptors).
    """
    oh_set = set(on_hand_tool_ids or ())
    core_tool_ids = {t["id"] for t in KITCHEN_TOOLS}
    valid_recs = [r for r in (recipes or []) if isinstance(r, dict)]

    # Fall back to canonical baseline taxonomies when the cookbook index is empty
    if not valid_recs:
        return {
            "tools": [dict(t, tier="core", on_hand=(t["id"] in oh_set)) for t in KITCHEN_TOOLS],
            "proteins": [dict(p) for p in PROTEIN_TYPES],
            "courses": [dict(c) for c in COURSE_TYPES],
            "diets": [dict(d) for d in DIET_TAGS],
        }

    # Seed tool visibility with on-hand tools and always keep gluten_free available
    seen_tool_ids: set[str] = set(oh_set)
    seen_protein_ids: set[str] = set()
    seen_course_ids: set[str] = set()
    seen_diet_ids: set[str] = {"gluten_free"}  # Gluten-Free is always available as a dietary filter
    extra_tool_counts: Counter[str] = Counter()
    extra_tool_labels: dict[str, str] = {}
    extra_cat_counts: Counter[str] = Counter()
    extra_cat_labels: dict[str, str] = {}

    # Tally active core IDs and discover non-core Mealie tools and custom categories
    for rec in valid_recs:
        for tid in rec.get("tools") or []:
            if tid:
                seen_tool_ids.add(str(tid).strip().lower())
        for raw_t in rec.get("mealie_tools") or []:
            clean = str(raw_t or "").strip()
            if not clean:
                continue
            sid = slugify_taxonomy_id(clean)
            if sid:
                seen_tool_ids.add(sid)
            core_alias = MEALIE_TOOL_ALIAS_TO_CORE_ID.get(clean.lower())
            if core_alias:
                seen_tool_ids.add(core_alias)
            if not sid or sid in core_tool_ids:
                continue
            # Avoid duplicating exact aliases of core appliances (e.g. "Oven / Bake")
            if core_alias == sid:
                continue
            extra_tool_counts[sid] += 1
            extra_tool_labels.setdefault(sid, clean)
        for pid in rec.get("proteins") or []:
            if pid:
                seen_protein_ids.add(str(pid).strip().lower())
        for cid in rec.get("courses") or []:
            if cid:
                seen_course_ids.add(str(cid).strip().lower())
        for raw_c in rec.get("categories") or []:
            clean_c = str(raw_c or "").strip()
            if not clean_c:
                continue
            if clean_c.lower() in MEALIE_CATEGORY_TO_COURSE_ID:
                seen_course_ids.add(MEALIE_CATEGORY_TO_COURSE_ID[clean_c.lower()])
                continue
            cid = slugify_taxonomy_id(clean_c)
            if cid:
                extra_cat_counts[cid] += 1
                extra_cat_labels.setdefault(cid, clean_c)
        for did in rec.get("diets") or []:
            if did:
                seen_diet_ids.add(str(did).strip().lower())

    # Only include core appliances that actually exist in Mealie (never show ghost tools like Instant Pot with 0 recipes!)
    tools_out: list[dict[str, Any]] = [
        dict(t, tier="core", on_hand=(t["id"] in oh_set))
        for t in KITCHEN_TOOLS
        if t["id"] in seen_tool_ids
    ]
    # Append non-core Mealie tools sorted by recipe frequency
    for sid, _cnt in extra_tool_counts.most_common():
        tools_out.append({
            "id": sid,
            "label": extra_tool_labels[sid],
            "emoji": _MEALIE_TOOL_EMOJI_MAP.get(sid, "🔧"),
            "tier": "more",
            "on_hand": sid in oh_set,
        })

    # Keep canonical lists as fallback when no recipes have proteins/courses populated yet
    proteins_out = [dict(p) for p in PROTEIN_TYPES if p["id"] in seen_protein_ids] or [dict(p) for p in PROTEIN_TYPES]
    courses_out: list[dict[str, Any]] = [dict(c) for c in COURSE_TYPES if c["id"] in seen_course_ids] or [dict(c) for c in COURSE_TYPES]
    known_course_ids = {c["id"] for c in courses_out}
    for cid, _cnt in extra_cat_counts.most_common():
        if cid not in known_course_ids:
            courses_out.append({
                "id": cid,
                "label": extra_cat_labels[cid],
                "emoji": "🏷️",
            })
    diets_out = [dict(d) for d in DIET_TAGS if d["id"] in seen_diet_ids]

    return {
        "tools": tools_out,
        "proteins": proteins_out,
        "courses": courses_out,
        "diets": diets_out,
    }

# ---------------------------------------------------------------------------
# Reverse Taxonomy Maps & Classification Sets
# ---------------------------------------------------------------------------

COURSE_ID_TO_MEALIE_CATEGORY: dict[str, str] = {
    "breakfast": "Breakfast",
    "lunch": "Lunch",
    "dinner": "Dinner",
    "side": "Side",
    "snack": "Snack",
    "dessert": "Dessert",
    "drink": "Drink",
    "alcohol": "Alcohol",
    "sauce": "Sauce & Condiment",
}

DIET_ID_TO_MEALIE_TAG: dict[str, str] = {
    "gluten_free": "Gluten-Free",
    "dairy_free": "Dairy-Free",
    "paleo": "Paleo",
    "whole30": "Whole30",
    "low_carb": "Low-Carb",
    "vegan": "Vegan",
    "one_pan": "One-Pan",
}

PROTEIN_ID_TO_MEALIE_TAG: dict[str, str] = {
    "chicken": "Chicken",
    "beef": "Beef",
    "pork": "Pork",
    "turkey": "Turkey",
    "seafood": "Seafood",
    "lamb": "Lamb",
    "eggs": "Eggs",
    "meatless": "Meatless",
}

DIET_TAGS: tuple[dict[str, str], ...] = (
    {"id": "gluten_free", "label": "Gluten-Free", "emoji": "🌾"},
    {"id": "dairy_free", "label": "Dairy-Free", "emoji": "🥛"},
    {"id": "paleo", "label": "Paleo", "emoji": "🥑"},
    {"id": "whole30", "label": "Whole30", "emoji": "🌿"},
    {"id": "low_carb", "label": "Low-Carb / Keto", "emoji": "⚡"},
    {"id": "vegan", "label": "Vegan", "emoji": "🌱"},
    {"id": "one_pan", "label": "One-Pan / Sheet-Pan", "emoji": "🍳"},
)

HEAT_TOOL_IDS: frozenset[str] = frozenset({
    "oven",
    "stovetop",
    "slow_cooker",
    "instant_pot",
    "air_fryer",
    "microwave",
    "grill",
})

MEAT_PROTEIN_IDS: frozenset[str] = frozenset({
    "chicken",
    "beef",
    "pork",
    "turkey",
    "seafood",
    "lamb",
})

DEFAULT_DOWNSHIFTOLOGY_SITEMAP = "https://downshiftology.com/recipes-sitemap.xml"

# ---------------------------------------------------------------------------
# Compiled Detection Patterns
# ---------------------------------------------------------------------------

_TOOL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "oven",
        re.compile(
            r"\b(?:"
            r"preheat(?:\s+your|\s+the)?\s+oven|in\s+the\s+oven|into\s+the\s+oven|from\s+the\s+oven|"
            r"oven[- ]?(?:proof|safe|baked|roasted)|convection\s+oven|toaster\s+oven|"
            r"baking\s+(?:sheet|pan|dish|tray)|sheet\s+pan|roasting\s+pan|casserole\s+dish|"
            r"muffin\s+(?:tin|pan)|loaf\s+pan|cake\s+pan|pie\s+(?:dish|pan|plate)|springform|"
            r"bake\s+(?:for|at|until|in|the)|roast\s+(?:for|at|until|in|the)|broil(?:er|ing)?|"
            r"(?:300|325|350|375|400|425|450|475|500)\s*°?\s*[fF]\b"
            r")",
            re.IGNORECASE,
        ),
    ),
    (
        "stovetop",
        re.compile(
            r"\b(?:"
            r"stovetop|stove\s+top|on\s+the\s+stove|over\s+(?:low|medium|high|medium-high|medium-low)\s+heat|"
            r"skillet|frying\s+pan|saut[eé]\s+pan|saucepan|sauce\s+pan|stockpot|stock\s+pot|"
            r"soup\s+pot|large\s+pot|medium\s+pot|small\s+pot|dutch\s+oven|wok|cast[- ]iron|"
            r"griddle|double\s+boiler|bring\s+to\s+a\s+(?:boil|simmer)|simmer(?:ing)?\s+(?:for|until|uncovered|covered)|"
            r"sear(?:ing)?\s+(?:the|for|until)|saut[eé](?:ing)?\s+(?:for|until|the)"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "blender",
        re.compile(
            r"\b(?:"
            r"high[- ]?speed\s+blender|immersion\s+blender|stick\s+blender|hand\s+blender|"
            r"blender|vitamix|nutribullet|blend\s+(?:until|on\s+high|together|smooth)"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "food_processor",
        re.compile(
            r"\b(?:food\s+processor|mini\s+food\s+processor|pulse\s+in\s+(?:a|the)\s+food\s+processor)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "slow_cooker",
        re.compile(
            r"\b(?:slow\s+cooker|crock[- ]?pot|cook\s+on\s+(?:low|high)\s+for\s+\d+\s*(?:to|-)\s*\d+\s*hours)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "instant_pot",
        re.compile(
            r"\b(?:instant\s+pot|pressure\s+cooker|manual\s+high\s+pressure|quick\s+release|natural\s+release)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "air_fryer",
        re.compile(r"\b(?:air[- ]?fryer|air[- ]?fry)\b", re.IGNORECASE),
    ),
    (
        "microwave",
        re.compile(r"\b(?:microwave|microwave[- ]?safe)\b", re.IGNORECASE),
    ),
    (
        "grill",
        re.compile(
            r"\b(?:preheat(?:\s+your|\s+the)?\s+grill|grill\s+pan|outdoor\s+grill|gas\s+grill|"
            r"charcoal\s+grill|grill\s+grates|on\s+the\s+grill|barbecue\s+grill|grilled\s+\w+)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "mixer",
        re.compile(
            r"\b(?:stand\s+mixer|hand\s+mixer|electric\s+mixer|kitchenaid|paddle\s+attachment|whisk\s+attachment)\b",
            re.IGNORECASE,
        ),
    ),
)

# Strip stock/broth/bouillon/sauce phrases before checking meat ingredients so veggie soup
# with "chicken broth" or stir-fry with "fish sauce" does not get misclassified as meat.
_NON_MEAT_BROTH_RE = re.compile(
    r"\b(?:chicken|beef|turkey|pork|bone|fish|seafood|lamb)\s+"
    r"(?:broth|stock|bouillon|base|sauce|gravy|drippings|fat|tallow|lard|gelatin|collagen)\b|"
    r"\b(?:oyster\s+sauce|anchovy\s+paste|worcestershire|eggplant|nutmeg)\b",
    re.IGNORECASE,
)

_PROTEIN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "chicken",
        re.compile(
            r"\b(?:chicken|chickens|rotisserie\s+chicken|chicken\s+breast|chicken\s+thigh|drumstick|chicken\s+wing)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "beef",
        re.compile(
            r"\b(?:ground\s+beef|beef|steak|sirloin|ribeye|rib[- ]eye|flank\s+steak|skirt\s+steak|"
            r"chuck\s+roast|pot\s+roast|brisket|short\s+ribs?|filet\s+mignon|tenderloin\s+steak|"
            r"tri[- ]tip|stew\s+meat|corned\s+beef|roast\s+beef|carne\s+asada|meatloaf|meatballs?|hamburgers?|burgers?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "pork",
        re.compile(
            r"\b(?:pork|bacon|pancetta|prosciutto|ham|sausage|chorizo|kielbasa|bratwurst|"
            r"andouille|carnitas|pulled\s+pork|baby\s+back\s+ribs|spare\s+ribs|pork\s+chop|pork\s+tenderloin|pepperoni|salami)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "turkey",
        re.compile(r"\b(?:turkey|ground\s+turkey|turkey\s+breast|turkey\s+sausage|turkey\s+bacon)\b", re.IGNORECASE),
    ),
    (
        "seafood",
        re.compile(
            r"\b(?:salmon|tuna|cod|halibut|tilapia|mahi|trout|sea\s+bass|snapper|swordfish|haddock|"
            r"sardines?|mackerel|fish\s+fillet|fish\s+taco|white\s+fish|shrimp|prawns?|scallops?|"
            r"crab|lobster|clams?|mussels?|calamari|squid|seafood)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "lamb",
        re.compile(r"\b(?:lamb|ground\s+lamb|lamb\s+chops?|rack\s+of\s+lamb|leg\s+of\s+lamb)\b", re.IGNORECASE),
    ),
    (
        "eggs",
        re.compile(
            r"\b(?:eggs?|frittata|omelet|omelette|quiche|shakshuka|scrambled\s+egg|hard[- ]boiled\s+egg|"
            r"poached\s+egg|deviled\s+egg|egg\s+muffin|egg\s+salad)\b",
            re.IGNORECASE,
        ),
    ),
)

_COURSE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "breakfast",
        re.compile(
            r"\b(?:breakfast|brunch|pancakes?|waffles?|omelet|omelette|frittata|quiche|shakshuka|"
            r"oatmeal|porridge|granola|chia\s+pudding|hash\s+browns?|french\s+toast|muffins?|"
            r"breakfast\s+burrito|breakfast\s+tacos?|breakfast\s+casserole|egg\s+bites?|egg\s+muffins?|"
            r"egg\s+cups?|overnight\s+oats|crepes?|scones?|scrambled\s+eggs?|poached\s+eggs?|"
            r"sweet\s+potato\s+toast|avocado\s+toast)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "salad",
        re.compile(
            r"\b(?:salad|salads|slaw|coleslaw|tabbouleh|fattoush|caprese|cobb|caesar|nicoise|buddha\s+bowl|grain\s+bowl|burrito\s+bowl|power\s+bowl)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "soup",
        re.compile(
            r"\b(?:soup|soups|stew|stews|chili|chowder|bisque|broth|pho|ramen|minestrone|gumbo|goulash|curry\s+soup)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "sauce",
        re.compile(
            r"\b(?:sauce|dressing|vinaigrette|marinade|pesto|salsa|guacamole|hummus|dip|aioli|"
            r"mayonnaise|mayo|gravy|chutney|chimichurri|tzatziki|tahini|crema|seasoning|spice\s+mix|"
            r"spice\s+blend|rub|jam|compote|curd|frosting|glaze|reduction|compound\s+butter|"
            r"herb\s+butter|cashew\s+cream|coconut\s+butter|nut\s+butter|almond\s+butter|cashew\s+butter|nutella)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "dessert",
        re.compile(
            r"\b(?:dessert|desserts|cake|cupcakes?|cookies?|brownies?|blondies?|pie|tart|"
            r"(?:apple|berry|peach|pear|rhubarb|fruit|cherry|plum|blueberry|strawberry|cranberry)\s+crisp|"
            r"crumble|cobbler|pudding|mousse|ice\s+cream|sorbet|popsicles?|fudge|truffles?|"
            r"cheesecake|tiramisu|souffl[eé]|marshmallows?|affogato|"
            r"(?:lemon|chocolate|granola|protein|magic|pumpkin|pecan|oatmeal|brownie|fudge|crunch|peanut\s+butter|almond\s+butter|date|fig|berry|caramel)\s+bars?|"
            r"s['’]?mores|bark|candied|frosting|sweet\s+treat|whipped\s+cream)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "drink",
        re.compile(
            r"\b(?:smoothie|smoothies|cocktail|mocktail|margarita|sangria|lemonade|latte|tea|"
            r"hot\s+chocolate|cider|juice|punch|mojito|mimosa|bellini|float|milkshake|shake|"
            r"drink|beverage|almond\s+milk|oat\s+milk|hemp\s+milk|cold\s+brew|coffee|spritz|eggnog|ginger\s+shots?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "snack",
        re.compile(
            r"\b(?:appetizer|appetizers|snack|snacks|bites|energy\s+balls?|bliss\s+balls?|"
            r"stuffed\s+mushrooms?|stuffed\s+mini\s+peppers?|nachos?|wings?|sliders?|skewers?|"
            r"deviled\s+eggs?|bruschetta|crostini|chips|crisps|crackers|popcorn|trail\s+mix)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "side",
        re.compile(
            r"\b(?:side\s+dish|sides|coleslaw|slaw|brussels\s+sprouts|fajita\s+veggies|crispy\s+shallots|"
            r"roasted\s+(?:carrots|broccoli|cauliflower|asparagus|brussels|vegetables|veggies|potatoes|sweet\s+potatoes|beets|squash)|"
            r"mashed\s+(?:potatoes|cauliflower)|creamed\s+corn|garlic\s+green\s+beans|green\s+beans|"
            r"baked\s+potato(?:es)?|sweet\s+potato\s+casserole|rice\s+pilaf|"
            r"cilantro\s+lime\s+rice|cauliflower\s+rice|potato\s+wedges|fries|mash|stuffing|cornbread|biscuits|rolls)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "dinner",
        re.compile(
            r"\b(?:dinner|main\s+course|mains|entree|entr[eé]e|weeknight\s+dinner|casserole|"
            r"tacos?|enchiladas?|fajitas?|stir[- ]?fry|curry|lasagna|pasta|bolognese|meatloaf|"
            r"meatballs?|pot\s+roast|roast\s+chicken|roast\s+turkey|baked\s+salmon|butter\s+chicken|"
            r"stuffed\s+peppers?|stuffed\s+butternut|sheet\s+pan|one[- ]pan|skillet\s+dinner|"
            r"burgers?|kebabs?|kabobs?|risotto|paella|piccata|marsala|shawarma|gyros?|"
            r"(?:chicken|eggplant|veal)\s+parmesan|alfredo\s+pasta|"
            r"teriyaki\s+(?:chicken|salmon|beef|pork|shrimp|meatballs?|bowls?))\b",
            re.IGNORECASE,
        ),
    ),
)

_NON_DINNER_TITLE_HEAD_RE = re.compile(
    r"\b(?:sauce|marinade|seasoning|spice\s+mix|rub|dressing|vinaigrette|crema|glaze|reduction|"
    r"compound\s+butter|herb\s+butter|dip|salsa|guacamole|hummus|pesto|tahini|gravy|"
    r"breakfast|omelet|omelette|egg\s+muffins?|egg\s+bites?|scrambled\s+eggs?|poached\s+eggs?|"
    r"pancakes?|waffles?|overnight\s+oats|chia\s+pudding|sweet\s+potato\s+toast|"
    r"coleslaw|slaw|brussels\s+sprouts|parmesan\s+crisps?|fajita\s+veggies|sweet\s+potato\s+casserole|"
    r"burger\s+bites|stuffed\s+mini\s+peppers?|smoothie|almond\s+milk|oat\s+milk|hemp\s+milk|coffee|"
    r"marshmallows?|nutella|souffl[eé]|cake|cookies?|brownies?|pie|crumble|cobbler|tart|mousse)\b",
    re.IGNORECASE,
)

_DIET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("gluten_free", re.compile(r"\b(?:gluten[- ]?free|gf)\b", re.IGNORECASE)),
    ("dairy_free", re.compile(r"\b(?:dairy[- ]?free|non[- ]?dairy|milk[- ]?free)\b", re.IGNORECASE)),
    ("paleo", re.compile(r"\b(?:paleo)\b", re.IGNORECASE)),
    ("whole30", re.compile(r"\b(?:whole\s*30)\b", re.IGNORECASE)),
    ("low_carb", re.compile(r"\b(?:low[- ]?carb|keto|ketogenic)\b", re.IGNORECASE)),
    ("vegan", re.compile(r"\b(?:vegan|plant[- ]?based)\b", re.IGNORECASE)),
    (
        "one_pan",
        re.compile(r"\b(?:one[- ]?pan|one[- ]?pot|one[- ]?skillet|sheet[- ]?pan|30[- ]?minute)\b", re.IGNORECASE),
    ),
)

_NON_RECIPE_PATH_SEGMENTS = (
    "/category/",
    "/tag/",
    "/author/",
    "/page/",
    "/courses/",
    "/diets/",
    "/collections/",
    "/wp-content/",
)

# Pure kitchen technique / prep / freezing / single-item "How-To" tutorial detectors
_HOWTO_TECHNIQUE_RE = re.compile(
    r"\bhow[\s-]+to[\s-]+(?:"
    r"carve|spatchcock|truss|brine|peel|cut|chop|dice|slice|mince|julienne|core|pit|seed|deseed|"
    r"devein|shuck|fillet|butterfly|shred|zest|supreme|segment|blanch|freeze|store|preserve|thaw|"
    r"defrost|reheat|wash|clean|measure|convert|substitute|pick|choose|ripen|sprout|soak|"
    r"season[\s-]+(?:a[\s-]+|your[\s-]+)?cast[\s-]+iron|"
    r"(?:cook|boil|poach|steam|bake|roast|fry|make)[\s-]+(?:"
    r"bacon|scrambled[\s-]+eggs?|boiled[\s-]+eggs?|hard[\s-]+boiled[\s-]+eggs?|soft[\s-]+boiled[\s-]+eggs?|"
    r"poached[\s-]+eggs?|fried[\s-]+eggs?|rice|brown[\s-]+rice|white[\s-]+rice|quinoa|lentils?|"
    r"beans|chickpeas|spaghetti[\s-]+squash|crab[\s-]+legs?|broccoli|asparagus|corn[\s-]+on[\s-]+the[\s-]+cob|"
    r"sweet[\s-]+potato[\s-]+toast|ghee|powdered[\s-]+sugar|homemade[\s-]+yogurt|yogurt|buttermilk|"
    r"oat[\s-]+flour|almond[\s-]+flour|breadcrumbs"
    r")"
    r")\b",
    re.IGNORECASE,
)

_NON_RECIPE_SINGLE_ITEM_RE = re.compile(
    r"(?:^|\b)(?:"
    r"easy[\s-]+to[\s-]+peel[\s-]+hard[\s-]+boiled[\s-]+eggs?|"
    r"(?:perfect[\s-]+)?(?:soft[\s-]+boiled[\s-]+)?hard[\s-]+boiled[\s-]+eggs?$|"
    r"^poached[\s-]+eggs?(?:[\s-]+recipe)?$|"
    r"^steamed[\s-]+broccoli(?:[\s-]+how[\s-]+to[\s-]+steam.*)?$"
    r")",
    re.IGNORECASE,
)

# Consolidated salt & pepper ingredient line splitter patterns
_NON_TABLE_PEPPER_RE = re.compile(
    r"\b(?:"
    r"bell\s+peppers?|red\s+peppers?|green\s+peppers?|yellow\s+peppers?|orange\s+peppers?|"
    r"sweet\s+peppers?|chili\s+peppers?|chile\s+peppers?|jalape(?:n|ñ)o|serrano|poblano|"
    r"habanero|cayenne|red\s+pepper\s+flakes?|crushed\s+red\s+pepper|chipotle|banana\s+peppers?|"
    r"anaheim|shishito|lemon\s+pepper|pepper\s+jack|dr\.?\s+pepper|pepperoni|pepperoncini|"
    r"peppermint|salt[- ]free|salted|unsalted"
    r")\b",
    re.IGNORECASE,
)

_SALT_TERM = r"(?:(?:fine|coarse|flaky|maldon|himalayan|pink|sea|kosher|table|iodized|smoked|seasoned)\s+){0,3}salt"
_PEPPER_TERM = (
    r"(?:(?:freshly|fresh|coarsely|finely)\s+)?"
    r"(?:(?:ground|cracked|crushed)\s+)?"
    r"(?:(?:black|white|rainbow)\s+)?"
    r"pepper(?:corns?)?"
)
_QTY_UNIT_PREFIX = (
    r"(?:(?:a\s+)?(?:pinch|dash|sprinkle|generous\s+pinch)\s+of\s+|"
    r"(?:\d+(?:\s+\d+/\d+|/\d+|\.\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞])"
    r"(?:\s*(?:-|to)\s*(?:\d+(?:\s+\d+/\d+|/\d+|\.\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞]))?"
    r"\s*(?:teaspoons?|tsps?\.?|tablespoons?|tbsps?\.?|pinch(?:es)?|dash(?:es)?|ounces?|oz\.?|grams?|g\b)\s*"
    r"(?:each\s+)?(?:of\s+)?)"
)
_SALT_AND_PEPPER_TWO_QTY_RE = re.compile(
    rf"^(?P<left>{_QTY_UNIT_PREFIX}{_SALT_TERM}(?:\s*,?\s*divided)?)\s+(?:and|&)\s+"
    rf"(?P<right>{_QTY_UNIT_PREFIX}{_PEPPER_TERM}(?:\s*,?\s*divided)?)(?P<tail>.*)$",
    re.IGNORECASE,
)
_SALT_AND_PEPPER_SHARED_RE = re.compile(
    rf"^(?P<lead>(?:optional:\s*)?(?:[^,]+,\s*)*)"
    rf"(?P<qty>{_QTY_UNIT_PREFIX})?"
    rf"(?P<salt>{_SALT_TERM})\s*(?:and|&)\s*"
    rf"(?P<pepper>{_PEPPER_TERM})"
    rf"(?P<tail>(?:\s*(?:\([^)]*\)|,\s*[^,]+|\bto\s+taste\b|\bfor\s+(?:seasoning|garnish|topping|serving)\b|\bdivided\b|\bplus\s+more\b.*))*)$",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Non-Recipe How-To Detection & Consolidated Salt/Pepper Splitters
# ---------------------------------------------------------------------------


def is_non_recipe_howto_url(url: Any) -> bool:
    """Return True if a URL slug represents a non-recipe how-to, technique, or single-item prep tutorial.

    Used by sitemap discovery and pre-import guards to prevent kitchen tutorials (e.g.
    carving, freezing, boiling eggs) from polluting the Mealie cookbook.

    Args:
        url: Full recipe URL or bare path/slug string.

    Returns:
        ``True`` if the final path segment matches ``_HOWTO_TECHNIQUE_RE`` or
        ``_NON_RECIPE_SINGLE_ITEM_RE``, else ``False``.
    """
    raw = str(url or "").strip()
    if not raw:
        return False
    # Extract URL path safely whether given a full http(s) URL or a bare path/slug
    try:
        path = (urlparse(raw).path or "").strip("/") if raw.startswith(("http://", "https://")) else raw.strip("/")
    except Exception:
        path = raw.strip("/")
    slug = path.rsplit("/", 1)[-1].lower() if path else ""
    if not slug:
        return False
    return bool(_HOWTO_TECHNIQUE_RE.search(slug) or _NON_RECIPE_SINGLE_ITEM_RE.search(slug))


def is_non_recipe_howto_recipe(
    name: Any,
    *,
    url: Any = "",
    ingredients_count: int | None = None,
) -> bool:
    """Return True if a recipe title/URL is a pure kitchen how-to guide rather than a real recipe.

    Checks the URL slug first, then tests the normalized title against technique and
    single-item regexes, and finally flags ``"How to ..."`` guides that have at most 2
    ingredients.

    Args:
        name: Recipe display title.
        url: Optional source URL to evaluate via ``is_non_recipe_howto_url``.
        ingredients_count: Optional count of recipe ingredients for low-ingredient heuristic.

    Returns:
        ``True`` if the entry should be excluded as a non-recipe how-to guide, else ``False``.
    """
    if is_non_recipe_howto_url(url):
        return True
    title = re.sub(r"\s+", " ", str(name or "").strip())
    if not title:
        return False
    if _HOWTO_TECHNIQUE_RE.search(title) or _NON_RECIPE_SINGLE_ITEM_RE.search(title):
        return True
    # Catch generic "How to cook/prep ..." tutorials when ingredient list is trivial (<= 2 items)
    if (
        ingredients_count is not None
        and ingredients_count <= 2
        and re.match(r"^how\s+to\s+(?:cook|boil|steam|roast|bake|fry|poach|freeze|cut|peel|prep|make)\b", title, re.IGNORECASE)
    ):
        return True
    return False


def _clean_ing_spacing(text: str) -> str:
    """Collapse redundant whitespace and tighten spacing around parentheses and commas.

    Args:
        text: Raw ingredient line or fragment.

    Returns:
        Cleaned single-spaced string with normalized punctuation spacing.
    """
    s = " ".join(str(text or "").split())
    s = s.replace("( ", "(").replace(" )", ")").replace(" ,", ",")
    return s.strip()


def split_salt_and_pepper_line(line: Any) -> list[str]:
    """Split a consolidated ``salt and pepper`` ingredient line into separate ingredient lines.

    Enforces the Mealie data-hygiene rule that table salt and table pepper must be stored
    as distinct ingredient rows. Preserves quantities (both two-quantity and shared-quantity
    forms), modifiers (kosher/sea/flaky salt, freshly ground black/white pepper), optional
    prefixes, comma-prefixed lead items, and trailing notes (``(to taste)``, ``, divided``).
    Guards against false splits on non-table peppers (bell pepper, chili pepper, etc.).

    Args:
        line: Raw ingredient text line.

    Returns:
        List of 2+ split ingredient strings when the line is a consolidated table salt +
        pepper line, ``[cleaned_line]`` untouched otherwise, or ``[]`` for empty input.
    """
    orig = _clean_ing_spacing(str(line or ""))
    if not orig:
        return []
    low = orig.lower()
    # Require both "salt" and "pepper" as whole words and exclude culinary/vegetable peppers
    if not (re.search(r"\bsalt\b", low) and re.search(r"\bpepper\b", low)):
        return [orig]
    if _NON_TABLE_PEPPER_RE.search(low):
        return [orig]

    # Case 1: Separate explicit quantities on both sides ("1 tsp kosher salt and 1/2 tsp black pepper")
    m_two = _SALT_AND_PEPPER_TWO_QTY_RE.match(orig)
    if m_two:
        left = _clean_ing_spacing(m_two.group("left"))
        right = _clean_ing_spacing(m_two.group("right"))
        tail = _clean_ing_spacing(m_two.group("tail") or "")
        if tail:
            joiner = "" if tail.startswith(",") else " "
            left = _clean_ing_spacing(f"{left}{joiner}{tail}")
            right = _clean_ing_spacing(f"{right}{joiner}{tail}")
        return [left, right]

    # Case 2: Shared quantity/prefix ("kosher salt and freshly ground black pepper (to taste)")
    m_shared = _SALT_AND_PEPPER_SHARED_RE.match(orig)
    if not m_shared:
        return [orig]

    lead = _clean_ing_spacing(m_shared.group("lead") or "")
    qty = _clean_ing_spacing(m_shared.group("qty") or "")
    salt_part = _clean_ing_spacing(m_shared.group("salt") or "")
    pepper_part = _clean_ing_spacing(m_shared.group("pepper") or "")
    tail = _clean_ing_spacing(m_shared.group("tail") or "")

    # Strip "each" from shared quantity ("1/2 tsp each" -> "1/2 tsp")
    qty = re.sub(r"\beach\b", "", qty, flags=re.IGNORECASE)
    qty = _clean_ing_spacing(qty)

    # Preserve leading "optional:" label across split items, while splitting comma-prefixed items separately
    opt_prefix = ""
    extra_items: list[str] = []
    if lead:
        if lead.lower().startswith("optional:"):
            opt_prefix = lead[:9]
            rest_lead = _clean_ing_spacing(lead[9:])
        else:
            rest_lead = lead
        for chunk in rest_lead.split(","):
            c = _clean_ing_spacing(chunk)
            if c:
                extra_items.append(c)

    # Mirror title capitalization on pepper when the original started directly with capitalized Salt
    if not lead and not qty and salt_part and salt_part[0].isupper() and pepper_part and pepper_part[0].islower():
        pepper_part = pepper_part[0].upper() + pepper_part[1:]

    tail_sep = "" if (not tail or tail.startswith(",")) else " "

    def _finish(body: str) -> str:
        """Assemble a split ingredient line with any shared ``optional:`` prefix and trailing note.

        Args:
            body: Core ingredient text (optional quantity plus salt/pepper/lead item).

        Returns:
            Normalized ingredient string ready for Mealie storage.
        """
        base = f"{opt_prefix} {body}".strip() if opt_prefix else body
        return _clean_ing_spacing(f"{base}{tail_sep}{tail}" if tail else base)

    out: list[str] = []
    for item in extra_items:
        out.append(_finish(item))
    out.append(_finish(f"{qty} {salt_part}".strip() if qty else salt_part))
    out.append(_finish(f"{qty} {pepper_part}".strip() if qty else pepper_part))
    return out


def _norm_mealie_line(raw: Any) -> str:
    """Normalize a Mealie ingredient or instruction string for exact duplicate comparison.

    Args:
        raw: Raw ingredient or instruction text value.

    Returns:
        Single-spaced, trimmed, lowercase comparison key.
    """
    return re.sub(r"\s+", " ", str(raw or "").strip()).lower()


def dedupe_paired_mealie_ingredients(raw_ingredients: Any) -> tuple[list[dict[str, Any]], int]:
    """Collapse scraper-duplicated Mealie ingredient lists where every item is repeated twice in a row.

    Triggers strictly on full paired-duplicate sequences (``[A, A, B, B, ...]``) so
    legitimate non-adjacent repeats across recipe sections (e.g., onion used in two
    different recipe sections) are preserved untouched. Salvages section ``title`` if
    attached only to the second entry of a pair.

    Args:
        raw_ingredients: Raw ``recipeIngredient`` list from a Mealie v3 recipe payload.

    Returns:
        Tuple ``(cleaned_ingredients, removed_count)`` containing the deduplicated list of
        ingredient dicts and the number of removed duplicate rows.
    """
    if not isinstance(raw_ingredients, list):
        return [], 0
    items = [ing for ing in raw_ingredients if isinstance(ing, dict)]
    n = len(items)
    if n < 2 or n % 2 != 0:
        return items, 0

    def _ing_key(ing: dict[str, Any]) -> str:
        """Build a normalized text key for a single Mealie ingredient dict.

        Args:
            ing: Mealie ``recipeIngredient`` dictionary.

        Returns:
            Lowercase single-spaced key derived from ``originalText``, ``display``,
            ``note``, or ``food.name`` (in fallback order).
        """
        disp = str(ing.get("display") or "").strip()
        orig = str(ing.get("originalText") or "").strip()
        note = str(ing.get("note") or "").strip()
        food = ing.get("food")
        food_name = str(food.get("name") or "").strip() if isinstance(food, dict) else ""
        return _norm_mealie_line(orig or disp or note or food_name)

    # Only collapse when the entire list matches the strict paired-duplicate pattern [A, A, B, B, ...]
    keys = [_ing_key(ing) for ing in items]
    if not all(keys[i] and keys[i] == keys[i + 1] for i in range(0, n, 2)):
        return items, 0

    cleaned: list[dict[str, Any]] = []
    for i in range(0, n, 2):
        first = dict(items[i])
        # Salvage section header title if the scraper attached it only to the second duplicate
        if not first.get("title") and items[i + 1].get("title"):
            first["title"] = items[i + 1]["title"]
        cleaned.append(first)
    return cleaned, n - len(cleaned)


def dedupe_paired_mealie_instructions(raw_instructions: Any) -> tuple[list[dict[str, Any]], int]:
    """Collapse scraper-duplicated Mealie instruction lists where every step is repeated twice in a row.

    Applies the same strict paired-duplicate check (``[S1, S1, S2, S2, ...]``) as
    ``dedupe_paired_mealie_ingredients`` and preserves section ``title`` metadata from
    either entry in each pair.

    Args:
        raw_instructions: Raw ``recipeInstructions`` list from a Mealie v3 recipe payload.

    Returns:
        Tuple ``(cleaned_instructions, removed_count)`` with the deduplicated step dicts
        and the number of removed duplicate steps.
    """
    if not isinstance(raw_instructions, list):
        return [], 0
    items = [st for st in raw_instructions if isinstance(st, dict)]
    n = len(items)
    if n < 2 or n % 2 != 0:
        return items, 0

    # Require every adjacent pair (0,1), (2,3), ... to have identical non-empty step text
    keys = [_norm_mealie_line(st.get("text")) for st in items]
    if not all(keys[i] and keys[i] == keys[i + 1] for i in range(0, n, 2)):
        return items, 0

    cleaned: list[dict[str, Any]] = []
    for i in range(0, n, 2):
        first = dict(items[i])
        # Salvage section heading if the scraper placed it only on the duplicate copy
        if not first.get("title") and items[i + 1].get("title"):
            first["title"] = items[i + 1]["title"]
        cleaned.append(first)
    return cleaned, n - len(cleaned)


def split_mealie_recipe_ingredients(raw_ingredients: Any) -> tuple[list[dict[str, Any]], int]:
    """Split any consolidated salt-and-pepper rows in a Mealie v3 ``recipeIngredient`` list.

    Leaves all other ingredient dicts completely untouched (preserving structured
    ``food``/``unit``/``quantity`` fields). For each split row, preserves the section
    ``title`` and original ``referenceId`` on the first child row, clears ``originalText``
    so Mealie renders the split ``note``/``display``, and mints fresh UUID ``referenceId``
    values for added rows.

    Args:
        raw_ingredients: Raw ``recipeIngredient`` list from a Mealie recipe.

    Returns:
        Tuple ``(updated_ingredients, split_line_count)`` where ``split_line_count`` is
        the number of consolidated rows that were expanded into separate items.
    """
    if not isinstance(raw_ingredients, list):
        return [], 0

    updated: list[dict[str, Any]] = []
    split_count = 0
    for ing in raw_ingredients:
        if not isinstance(ing, dict):
            continue
        # Resolve best available text representation to test for consolidated salt & pepper
        disp = str(ing.get("display") or "").strip()
        orig = str(ing.get("originalText") or "").strip()
        note = str(ing.get("note") or "").strip()
        food = ing.get("food")
        food_name = str(food.get("name") or "").strip() if isinstance(food, dict) else ""
        line = orig or disp or note or food_name
        parts = split_salt_and_pepper_line(line)
        if len(parts) <= 1:
            updated.append(ing)
            continue

        split_count += 1
        section_title = ing.get("title")
        orig_ref = str(ing.get("referenceId") or "").strip() or str(uuid.uuid4())
        for idx, part in enumerate(parts):
            # Clear originalText so Mealie renders the split note/display, and mint fresh UUIDs for added rows
            updated.append({
                "quantity": None,
                "unit": None,
                "food": None,
                "referencedRecipe": None,
                "note": part,
                "display": part,
                "title": section_title if idx == 0 else None,
                "originalText": None,
                "substitutions": [],
                "referenceId": orig_ref if idx == 0 else str(uuid.uuid4()),
            })
    return updated, split_count


# ---------------------------------------------------------------------------
# Pure URL, Duration & Sitemap Parsing Helpers
# ---------------------------------------------------------------------------

def normalize_source_url(raw_url: Any) -> str:
    """Normalize a recipe URL into a canonical deduplication key.

    Lowercases the hostname, strips any leading ``www.``, collapses duplicate slashes,
    drops trailing slashes and query/fragment parts, and requires ``http://`` or
    ``https://``.

    Args:
        raw_url: Raw recipe URL string.

    Returns:
        Canonical ``"<host><path>"`` key string, or ``""`` for invalid/non-HTTP inputs.
    """
    s = str(raw_url or "").strip()
    if not s:
        return ""
    if not s.startswith(("http://", "https://")):
        return ""
    try:
        parsed = urlparse(s)
        host = (parsed.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        # Collapse redundant slashes and strip trailing slash for stable dedupe keys
        path = re.sub(r"/+", "/", (parsed.path or "").strip()).rstrip("/").lower()
        if not host:
            return ""
        return f"{host}{path}"
    except Exception:
        return ""


def extract_source_domain(raw_url: Any) -> tuple[str, str]:
    """Extract a normalized domain and human-friendly publisher name from a recipe ``orgURL``.

    Maps popular recipe publishers via an explicit lookup table and falls back to
    title-casing the root hostname label.

    Args:
        raw_url: Raw source URL from Mealie's ``orgURL`` field.

    Returns:
        Tuple ``(domain, friendly_source_name)``, or ``("", "")`` if ``raw_url`` is not a
        valid HTTP(S) URL.
    """
    s = str(raw_url or "").strip()
    if not s.startswith(("http://", "https://")):
        return "", ""
    try:
        host = (urlparse(s).hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        if not host:
            return "", ""
        known = {
            "downshiftology.com": "Downshiftology",
            "allrecipes.com": "Allrecipes",
            "seriouseats.com": "Serious Eats",
            "skinnytaste.com": "Skinnytaste",
            "minimalistbaker.com": "Minimalist Baker",
            "budgetbytes.com": "Budget Bytes",
            "loveandlemons.com": "Love & Lemons",
            "cookieandkate.com": "Cookie and Kate",
            "recipetineats.com": "RecipeTin Eats",
            "pinchofyum.com": "Pinch of Yum",
            "halfbakedharvest.com": "Half Baked Harvest",
            "damndelicious.net": "Damn Delicious",
            "wellplated.com": "Well Plated",
            "ambitiouskitchen.com": "Ambitious Kitchen",
            "sallysbakingaddiction.com": "Sally's Baking",
            "nytimes.com": "NYT Cooking",
            "cooking.nytimes.com": "NYT Cooking",
        }
        if host in known:
            return host, known[host]
        # Fallback: humanize the first hostname label (e.g. "my-food-blog.com" -> "My Food Blog")
        base = host.split(".")[0].replace("-", " ").replace("_", " ").strip()
        return host, base.title() if base else host
    except Exception:
        return "", ""


def parse_duration_minutes(raw: Any) -> int | None:
    """Parse an ISO-8601 duration, human duration string, or numeric value into integer minutes.

    Supports numeric minutes, ISO-8601 durations (``PT1H15M``, ``P0DT45M``), multi-unit
    human strings (``"1 hr 20 min"``), and bare integer strings (``"35"``).

    Args:
        raw: Duration value from Mealie or scraped schema.org metadata.

    Returns:
        Positive integer minute count, or ``None`` if unparseable or non-positive.
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = int(round(float(raw)))
        return val if val > 0 else None
    s = str(raw or "").strip()
    if not s:
        return None

    # ISO-8601 duration: P0DT1H30M or PT45M
    m_iso = re.match(
        r"^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$",
        s,
        re.IGNORECASE,
    )
    if m_iso and any(m_iso.groups()):
        days = int(m_iso.group(1) or 0)
        hours = int(m_iso.group(2) or 0)
        mins = int(m_iso.group(3) or 0)
        secs = int(m_iso.group(4) or 0)
        # Round seconds >= 30 up to the nearest minute
        total = days * 1440 + hours * 60 + mins + (1 if secs >= 30 else 0)
        return total if total > 0 else None

    # Human duration string: accumulate all matched day/hour/minute tokens
    total_mins = 0.0
    matched = False
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\b", s, re.IGNORECASE):
        num = float(m.group(1))
        unit = m.group(2).lower()
        matched = True
        if unit.startswith("d"):
            total_mins += num * 1440
        elif unit.startswith("h"):
            total_mins += num * 60
        else:
            total_mins += num
    if matched and total_mins > 0:
        return int(round(total_mins))

    # Plain integer string like "35"
    if re.fullmatch(r"\d{1,4}", s):
        val = int(s)
        return val if val > 0 else None
    return None


def format_minutes_label(minutes: int | None) -> str:
    """Format integer minutes into a concise display label (e.g., ``"25 min"``, ``"1h 15m"``).

    Args:
        minutes: Duration in minutes, or ``None``.

    Returns:
        Formatted duration label string, or ``""`` when ``minutes`` is falsy or ``<= 0``.
    """
    if not minutes or minutes <= 0:
        return ""
    if minutes < 60:
        return f"{minutes} min"
    hrs, rem = divmod(minutes, 60)
    return f"{hrs}h {rem}m" if rem else f"{hrs}h"


def parse_mealie_time_minutes(str_val: Any, seconds_val: Any = None) -> int | None:
    """Parse a Mealie v3 duration from native ``*TimeSeconds`` or a legacy duration string.

    Prefers Mealie's numeric ``seconds_val`` when positive (clamping sub-minute values up
    to 1 minute) and falls back to ``parse_duration_minutes(str_val)``.

    Args:
        str_val: Legacy duration string (e.g. ``prepTime``/``totalTime``).
        seconds_val: Optional Mealie v3 integer/float seconds value.

    Returns:
        Positive integer minutes, or ``None`` if neither source provides a valid duration.
    """
    if seconds_val is not None and not isinstance(seconds_val, bool):
        try:
            secs = float(seconds_val)
            if secs > 0:
                return max(1, int(round(secs / 60.0)))
        except (TypeError, ValueError):
            pass
    return parse_duration_minutes(str_val)


def parse_sitemap_xml(xml_text: str) -> tuple[str, list[str]]:
    """Parse an XML sitemap or sitemap index into ``(kind, urls)``.

    Handles arbitrary XML namespaces via Clark-notation stripping and includes a regex
    fallback for malformed XML. For ``"urlset"`` documents, filters out archive, asset,
    and non-recipe how-to URLs and deduplicates by normalized source URL.

    Args:
        xml_text: Raw XML response body from a sitemap URL.

    Returns:
        Tuple ``(kind, urls)`` where ``kind`` is ``"index"`` or ``"urlset"`` and ``urls``
        is a deduplicated list of HTTP(S) URLs.
    """
    text = str(xml_text or "").strip()
    if not text:
        return "urlset", []

    urls: list[str] = []
    seen: set[str] = set()
    kind = "urlset"

    try:
        root = ET.fromstring(text)
        # Strip Clark-notation XML namespaces (e.g. "{http://...}urlset") so any sitemap schema parses cleanly
        root_tag = root.tag.rsplit("}", 1)[-1].lower()
        if root_tag == "sitemapindex":
            kind = "index"
            for el in root.iter():
                if el.tag.rsplit("}", 1)[-1].lower() == "loc" and el.text:
                    u = el.text.strip()
                    if u.startswith(("http://", "https://")) and u not in seen:
                        seen.add(u)
                        urls.append(u)
            return kind, urls

        # Standard urlset: keep only probable individual recipe pages deduplicated by normalized key
        for el in root.iter():
            if el.tag.rsplit("}", 1)[-1].lower() == "loc" and el.text:
                u = el.text.strip()
                if not u.startswith(("http://", "https://")):
                    continue
                if _is_probable_recipe_url(u):
                    norm = normalize_source_url(u)
                    if norm and norm not in seen:
                        seen.add(norm)
                        urls.append(u)
        return "urlset", urls
    except ET.ParseError:
        # Regex fallback for malformed XML
        if "<sitemapindex" in text.lower():
            kind = "index"
        for m in re.finditer(r"<loc>\s*(https?://[^<\s]+)\s*</loc>", text, re.IGNORECASE):
            u = m.group(1).strip()
            if kind == "index":
                if u not in seen:
                    seen.add(u)
                    urls.append(u)
            elif _is_probable_recipe_url(u):
                norm = normalize_source_url(u)
                if norm and norm not in seen:
                    seen.add(norm)
                    urls.append(u)
        return kind, urls


def _is_probable_recipe_url(url: str) -> bool:
    """Return True if a sitemap URL looks like an individual recipe page rather than an archive or tutorial.

    Args:
        url: Candidate HTTP(S) URL extracted from a sitemap ``<loc>`` element.

    Returns:
        ``True`` if the URL path passes archive, root-listing, media-extension, and
        how-to exclusions, else ``False``.
    """
    try:
        parsed = urlparse(url)
        path = (parsed.path or "").strip()
        if not path or path == "/":
            return False
        low = path.lower()
        if any(seg in low for seg in _NON_RECIPE_PATH_SEGMENTS):
            return False
        # Exclude root listing paths like /recipes or /recipes/
        stripped = low.strip("/")
        if stripped in ("recipes", "recipe", "blog", "posts", "about", "contact", "shop", "videos", "meal-prep"):
            return False
        # Exclude image/asset files
        if re.search(r"\.(?:jpg|jpeg|png|webp|gif|svg|pdf|xml|css|js)$", low):
            return False
        # Exclude pure kitchen how-to / carving / freezing / single-item prep tutorials
        if is_non_recipe_howto_url(url):
            return False
        return True
    except Exception:
        return False


def choose_recipe_child_sitemaps(child_urls: list[str]) -> list[str]:
    """Select the most relevant child sitemap URLs from a sitemap index.

    Prioritizes child sitemaps containing ``"recipe"``, falls back to ``"post"`` sitemaps,
    and otherwise returns all non-taxonomy/non-media child sitemaps.

    Args:
        child_urls: List of child sitemap URLs extracted from a ``<sitemapindex>``.

    Returns:
        Filtered list of child sitemap URLs to crawl for recipes.
    """
    if not child_urls:
        return []
    # Tier 1: dedicated recipe sitemaps (e.g. recipes-sitemap.xml)
    recipe_maps = [u for u in child_urls if "recipe" in u.lower()]
    if recipe_maps:
        return recipe_maps
    # Tier 2: general blog post sitemaps
    post_maps = [u for u in child_urls if "post" in u.lower()]
    if post_maps:
        return post_maps
    # Tier 3: exclude obvious taxonomy/static sitemaps
    return [u for u in child_urls if not any(k in u.lower() for k in ("author", "category", "tag", "page", "video"))]


# ---------------------------------------------------------------------------
# Pure Recipe Classification (Tools, Proteins, Courses, Diets)
# ---------------------------------------------------------------------------

def detect_kitchen_tools(
    text: str,
    *,
    mealie_tools: list[str] | None = None,
    has_instructions: bool = False,
) -> list[str]:
    """Detect canonical core kitchen tool IDs from recipe text and Mealie tool names.

    Appends ``"no_cook"`` only when no heat-producing tool in ``HEAT_TOOL_IDS`` was
    detected and either instructions exist or explicit no-cook/no-bake wording appears.

    Args:
        text: Combined recipe title, description, tags, ingredients, and instructions text.
        mealie_tools: Optional existing Mealie tool names to include in the scan corpus.
        has_instructions: Whether the recipe has parsed instruction steps.

    Returns:
        List of canonical core tool IDs matching ``KITCHEN_TOOLS``.
    """
    combined = " ".join(
        p for p in [str(text or ""), " ".join(str(t) for t in (mealie_tools or []))] if p
    ).strip()
    if not combined:
        return []

    found: list[str] = []
    # Match each core appliance regex in canonical declaration order
    for tool_id, pat in _TOOL_PATTERNS:
        if pat.search(combined):
            found.append(tool_id)

    # Mark as no_cook when recipe has instructions (or explicit no-cook/no-bake keywords)
    # and does NOT require any heat-producing appliance.
    has_heat = any(t in HEAT_TOOL_IDS for t in found)
    explicit_no_cook = bool(re.search(r"\b(?:no[- ]?cook|no[- ]?bake|raw\s+vegan)\b", combined, re.IGNORECASE))
    if not has_heat and (has_instructions or explicit_no_cook):
        found.append("no_cook")
    return found


def detect_proteins(
    title: str,
    ingredients_text: str = "",
    tags_text: str = "",
    *,
    has_ingredients: bool = False,
) -> list[str]:
    """Detect primary protein IDs while filtering out broth/stock/sauce false positives.

    Strips phrases matching ``_NON_MEAT_BROTH_RE`` (e.g. ``"chicken broth"``,
    ``"fish sauce"``, ``"eggplant"``) before scanning. Tags ``"eggs"`` only when
    egg-focused in title/tags or when 3+ eggs/egg whites appear without meat, and adds
    ``"meatless"`` when no ``MEAT_PROTEIN_IDS`` match.

    Args:
        title: Recipe display title.
        ingredients_text: Flattened ingredient lines string.
        tags_text: Flattened description, tags, and categories string.
        has_ingredients: Whether the recipe includes parsed ingredient lines.

    Returns:
        List of canonical protein IDs from ``PROTEIN_TYPES``.
    """
    # Strip broth/stock/sauce/false-friend phrases so veggie dishes with stock stay meatless
    cleaned_ing = _NON_MEAT_BROTH_RE.sub(" ", str(ingredients_text or ""))
    cleaned_title = _NON_MEAT_BROTH_RE.sub(" ", str(title or ""))
    cleaned_tags = _NON_MEAT_BROTH_RE.sub(" ", str(tags_text or ""))
    meat_corpus = f"{cleaned_title} {cleaned_ing} {cleaned_tags}".strip()

    found: list[str] = []
    for pid, pat in _PROTEIN_PATTERNS:
        if pid == "eggs":
            # Only tag "eggs" as a primary protein when egg is in the title/tags OR
            # when no meat is present and eggs appear as a core ingredient (not just 1 egg in cake)
            if pat.search(cleaned_title) or pat.search(cleaned_tags):
                found.append("eggs")
            elif not any(m in MEAT_PROTEIN_IDS for m in found) and re.search(
                r"\b(?:[3-9]|1[0-2])\s*(?:large\s+|whole\s+)?eggs\b|\begg\s+whites?\b",
                cleaned_ing,
                re.IGNORECASE,
            ):
                found.append("eggs")
        elif pat.search(meat_corpus):
            found.append(pid)

    # Mark meatless whenever no meat protein matched and the recipe has text/ingredients
    has_meat = any(p in MEAT_PROTEIN_IDS for p in found)
    if not has_meat and (has_ingredients or bool(meat_corpus)):
        found.append("meatless")
    return found


def detect_courses(
    title: str,
    description: str = "",
    categories: list[str] | None = None,
    tags: list[str] | None = None,
    proteins: list[str] | None = None,
    *,
    ingredients_count: int = 0,
) -> list[str]:
    """Detect meal course IDs from recipe title, categories, tags, and description.

    Prioritizes matches in title/categories/tags before falling back to description.
    Applies a title-head guardrail (before ``"with"``) so sauces, sides, breakfasts,
    snacks, drinks, and desserts are not double-tagged as ``"dinner"``, and defaults
    unclassified meat dishes (with ``ingredients_count == 0`` or ``>= 3``) to ``"dinner"``.

    Args:
        title: Recipe title.
        description: Optional recipe summary/description.
        categories: Optional list of existing Mealie category names.
        tags: Optional list of existing Mealie tag names.
        proteins: Optional detected protein IDs for dinner fallback inference.
        ingredients_count: Number of parsed ingredients (0 if detail not yet fetched).

    Returns:
        List of canonical course IDs from ``COURSE_TYPES``.
    """
    title_str = str(title or "").strip()
    primary = " ".join(
        p
        for p in [
            title_str,
            " ".join(str(c) for c in (categories or [])),
            " ".join(str(t) for t in (tags or [])),
        ]
        if p
    )
    full = f"{primary} {str(description or '')}".strip()
    if not full:
        return []

    found: list[str] = []
    # Match against title/categories/tags first for precision
    for cid, pat in _COURSE_PATTERNS:
        if pat.search(primary):
            found.append(cid)

    # Fall back to description if nothing matched title/tags/categories
    if not found:
        for cid, pat in _COURSE_PATTERNS:
            if pat.search(full):
                found.append(cid)

    # Guardrail: inspect the primary dish head (before "with ...") so condiments, marinades,
    # seasonings, breakfasts, sides, slaws, snacks, drinks, and desserts aren't double-tagged as "dinner".
    title_head = re.split(r"\bwith\b", title_str, maxsplit=1, flags=re.IGNORECASE)[0].strip()
    is_non_dinner_dish = bool(_NON_DINNER_TITLE_HEAD_RE.search(title_head))
    if is_non_dinner_dish and "dinner" in found and len(found) > 1:
        found = [c for c in found if c != "dinner"]

    # If a recipe has a primary meat protein and wasn't classified as breakfast/salad/soup/snack/sauce/dessert/drink/side,
    # only default to "dinner" when it's a real dish (not a condiment/how-to/1-ingredient prep).
    if (
        not found
        and not is_non_dinner_dish
        and (ingredients_count == 0 or ingredients_count >= 3)
        and proteins
        and any(p in MEAT_PROTEIN_IDS for p in proteins)
    ):
        found.append("dinner")
    return found


def detect_diets(
    title: str,
    description: str = "",
    categories: list[str] | None = None,
    tags: list[str] | None = None,
    org_url: str = "",
) -> list[str]:
    """Detect dietary and cooking-style badge IDs from recipe metadata and source domain.

    Automatically tags all ``downshiftology.com`` recipes as ``"gluten_free"`` per
    cookbook source convention.

    Args:
        title: Recipe title.
        description: Optional recipe description.
        categories: Optional list of category names.
        tags: Optional list of tag names.
        org_url: Optional original recipe URL.

    Returns:
        Deduplicated list of canonical diet IDs from ``DIET_TAGS``.
    """
    combined = " ".join(
        p
        for p in [
            str(title or ""),
            str(description or ""),
            " ".join(str(c) for c in (categories or [])),
            " ".join(str(t) for t in (tags or [])),
        ]
        if p
    )
    found: list[str] = []
    # Publisher rule: Downshiftology publishes exclusively gluten-free recipes
    domain, _ = extract_source_domain(org_url)
    if domain == "downshiftology.com":
        found.append("gluten_free")

    for did, pat in _DIET_PATTERNS:
        if did not in found and pat.search(combined):
            found.append(did)
    return found


def _extract_names(raw: Any) -> list[str]:
    """Extract deduplicated organizer names or slugs from a Mealie tag, category, or tool list.

    Args:
        raw: List of Mealie organizer dicts (with ``name``/``slug``) or plain strings.

    Returns:
        Order-preserving list of non-empty unique organizer strings.
    """
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, dict):
            val = str(item.get("name") or item.get("slug") or "").strip()
        else:
            val = str(item or "").strip()
        if val and val not in out:
            out.append(val)
    return out


def _extract_ingredient_texts(raw_ings: Any) -> list[str]:
    """Extract normalized display text lines from a Mealie ``recipeIngredient`` list.

    Args:
        raw_ings: List of Mealie ingredient dicts or raw strings.

    Returns:
        List of single-spaced non-empty ingredient text lines.
    """
    if not isinstance(raw_ings, list):
        return []
    out: list[str] = []
    for ing in raw_ings:
        if isinstance(ing, str):
            s = re.sub(r"\s+", " ", ing.strip())
            if s:
                out.append(s)
        elif isinstance(ing, dict):
            # Prefer display/originalText/note, falling back to structured food.name
            food = ing.get("food")
            food_name = str(food.get("name") or "").strip() if isinstance(food, dict) else str(food or "").strip()
            disp = str(ing.get("display") or ing.get("originalText") or ing.get("note") or "").strip()
            txt = disp or food_name
            if txt:
                out.append(re.sub(r"\s+", " ", txt))
    return out


def _extract_instruction_texts(raw_inst: Any) -> list[str]:
    """Extract non-empty instruction step strings from a Mealie ``recipeInstructions`` list.

    Args:
        raw_inst: List of Mealie instruction step dicts (with ``text``) or strings.

    Returns:
        List of trimmed, non-empty instruction strings.
    """
    if not isinstance(raw_inst, list):
        return []
    out: list[str] = []
    for step in raw_inst:
        if isinstance(step, dict):
            txt = str(step.get("text") or "").strip()
        else:
            txt = str(step or "").strip()
        if txt:
            out.append(txt)
    return out


_ALCOHOL_TITLE_RE = re.compile(
    r"\b(?:cocktail|margarita|sangria|mojito|mimosa|bellini|spritz|spritzer|martini|paloma|"
    r"negroni|daiquiri|mule|old\s+fashioned|manhattan|cosmopolitan|gimlet|sour|mai\s+tai|"
    r"pi[nñ]a\s+colada|mulled\s+wine|hot\s+toddy|irish\s+coffee|spiked|boozy|wine\s+slush|"
    r"fros[eé]|aperol|prosecco|champagne\s+punch|hard\s+cider|vodka|tequila|rum\s+punch|"
    r"whiskey|bourbon|gin\s+and\s+tonic|gin\s+fizz|eggnog)\b",
    re.IGNORECASE,
)
_ALCOHOL_SPIRIT_ING_RE = re.compile(
    r"\b(?:tequila|vodka|white\s+rum|dark\s+rum|spiced\s+rum|gin\b|bourbon|whiskey|whisky|"
    r"brandy|cognac|amaretto|triple\s+sec|cointreau|grand\s+marnier|kahlua|campari|aperol|"
    r"prosecco|champagne|sparkling\s+wine|hard\s+cider|mezcal|vermouth|st\.?\s*germain|"
    r"liqueur|schnapps)\b",
    re.IGNORECASE,
)
_COOKED_FOOD_NOT_DRINK_RE = re.compile(
    r"\b(?:chicken|beef|pork|turkey|salmon|shrimp|steak|stew|soup|chili|pasta|risotto|"
    r"lasagna|bolognese|piccata|marsala|dijon|sauce|gravy|marinade|glaze|cake|crepe|pie|tiramisu|brownies?|cookies?)\b",
    re.IGNORECASE,
)


def detect_alcohol(title: str, ingredients_text: str = "", tags_text: str = "") -> bool:
    """Return True if a recipe is an alcoholic beverage or cocktail.

    Excludes cooked food dishes that use wine/spirits (e.g. chicken marsala, tiramisu,
    bourbon glaze) and non-alcoholic mocktail/virgin variants.

    Args:
        title: Recipe title.
        ingredients_text: Optional flattened ingredient text for spirit inspection.
        tags_text: Optional flattened tags text for drink/mocktail context.

    Returns:
        ``True`` if classified as an alcoholic drink, else ``False``.
    """
    t = str(title or "").strip()
    if not t:
        return False
    # Never classify savory entrees, sauces, or baked desserts cooked with alcohol as drinks
    if _COOKED_FOOD_NOT_DRINK_RE.search(t):
        return False
    if _ALCOHOL_TITLE_RE.search(t):
        # Allow mocktail/virgin drinks to remain non-alcoholic
        if re.search(r"\b(?:mocktail|non[- ]?alcoholic|virgin|alcohol[- ]?free)\b", f"{t} {tags_text}", re.IGNORECASE):
            return False
        return True
    # Generic drink/punch titles qualify only when a spirit/sparkling wine appears in ingredients
    if re.search(r"\b(?:drink|beverage|punch|sangria|spritz|cooler|slush)\b", f"{t} {tags_text}", re.IGNORECASE):
        if _ALCOHOL_SPIRIT_ING_RE.search(str(ingredients_text or "")):
            return True
    return False


# ---------------------------------------------------------------------------
# Mealie Equipment Detection, Alternative Resolution & Enrichment
# ---------------------------------------------------------------------------

_MEALIE_TOOL_CANONICAL_NAME: dict[str, str] = {
    "rubber spatula": "Spatula",
    "silicone spatula": "Spatula",
    "offset spatula": "Spatula",
    "box grater": "Cheese Grater",
    "grater": "Cheese Grater",
    "peeler": "Vegetable Peeler",
    "fine mesh sieve": "Fine-Mesh Strainer",
    "fine-mesh sieve": "Fine-Mesh Strainer",
    "sieve": "Fine-Mesh Strainer",
    "strainer": "Fine-Mesh Strainer",
    "casserole dish": "Baking Dish",
    "muffin cups": "Muffin Tin",
    "muffin pan": "Muffin Tin",
    "baking sheet": "Sheet Pan",
    "cookie sheet": "Sheet Pan",
    "frying pan": "Skillet",
    "saute pan": "Skillet",
    "sauté pan": "Skillet",
    "large pot": "Stockpot",
    "soup pot": "Stockpot",
    "electric mixer": "Hand Mixer",
    "electric hand mixer": "Hand Mixer",
    "oven / bake": "Oven",
    "stovetop / skillet": "Stovetop",
    "crockpot": "Slow Cooker",
    "crock pot": "Slow Cooker",
    "pressure cooker": "Instant Pot",
    "outdoor grill": "Grill",
    "stick blender": "Immersion Blender",
    "hand blender": "Immersion Blender",
}

_MEALIE_EQUIPMENT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    # Appliances & Heat Sources (NOTE: Oven explicitly excludes 'Dutch oven'!)
    (
        "Oven",
        re.compile(
            r"\b(?:"
            r"preheat(?:\s+your|\s+the)?\s+oven|in\s+the\s+oven|into\s+the\s+oven|from\s+the\s+oven|"
            r"oven[- ]?(?:proof|safe|baked|roasted)|convection\s+oven|toaster\s+oven|"
            r"bake\s+(?:for|at|until|in|the)|roast\s+(?:for|at|until|in|the)|broil(?:er|ing)?|"
            r"(?:300|325|350|375|400|425|450|475|500)\s*°?\s*[fF]"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    ("Stovetop", re.compile(r"\b(?:stovetop|stove\s+top|on\s+the\s+stove|skillet|frying\s+pan|saucepan|dutch\s+oven|stockpot|soup\s+pot|large\s+pot|saut[eé]|simmer|bring\s+to\s+a\s+boil|medium[- ]high\s+heat|medium\s+heat|low\s+heat|high\s+heat)\b", re.IGNORECASE)),
    ("Blender", re.compile(r"\b(?:high[- ]?(?:speed|powered)\s+blender|vitamix|nutribullet|(?<!immersion\s)(?<!hand\s)(?<!stick\s)blender|blend\s+until\s+smooth)\b", re.IGNORECASE)),
    ("Immersion Blender", re.compile(r"\b(?:immersion\s+blender|hand\s+blender|stick\s+blender)\b", re.IGNORECASE)),
    ("Food Processor", re.compile(r"\bfood\s+processor\b", re.IGNORECASE)),
    ("Slow Cooker", re.compile(r"\b(?:slow\s+cooker|crock[- ]?pot)\b", re.IGNORECASE)),
    ("Instant Pot", re.compile(r"\b(?:instant\s+pot|pressure\s+cooker)\b", re.IGNORECASE)),
    ("Air Fryer", re.compile(r"\bair\s+fryer\b", re.IGNORECASE)),
    ("Microwave", re.compile(r"\bmicrowave\b", re.IGNORECASE)),
    ("Grill", re.compile(r"\b(?:outdoor\s+grill|gas\s+grill|charcoal\s+grill|grill\s+grates|preheat(?:\s+your|\s+the)?\s+grill|on\s+the\s+grill)\b", re.IGNORECASE)),
    ("Stand Mixer", re.compile(r"\b(?:stand\s+mixer|kitchenaid|paddle\s+attachment)\b", re.IGNORECASE)),
    ("Hand Mixer", re.compile(r"\b(?:hand\s+mixer|electric\s+mixer|electric\s+hand\s+mixer)\b", re.IGNORECASE)),
    ("Waffle Maker", re.compile(r"\b(?:waffle\s+maker|waffle\s+iron)\b", re.IGNORECASE)),
    ("Ice Cream Maker", re.compile(r"\bice\s+cream\s+maker\b", re.IGNORECASE)),
    # Cookware & Bakeware
    ("Cast Iron Skillet", re.compile(r"\bcast[- ]iron\s+(?:skillet|pan)\b", re.IGNORECASE)),
    ("Skillet", re.compile(r"\b(?:(?<!cast[- ]iron\s)skillet|frying\s+pan|saut[eé]\s+pan)\b", re.IGNORECASE)),
    ("Grill Pan", re.compile(r"\bgrill\s+pan\b", re.IGNORECASE)),
    ("Dutch Oven", re.compile(r"\bdutch\s+oven\b", re.IGNORECASE)),
    ("Saucepan", re.compile(r"\bsauce\s*pan\b", re.IGNORECASE)),
    ("Stockpot", re.compile(r"\b(?:stock\s*pot|soup\s+pot|large\s+pot)\b", re.IGNORECASE)),
    ("Wok", re.compile(r"\bwok\b", re.IGNORECASE)),
    ("Sheet Pan", re.compile(r"\b(?:baking\s+sheet|sheet\s+pan|cookie\s+sheet|rimmed\s+sheet)\b", re.IGNORECASE)),
    ("Baking Dish", re.compile(r"\b(?:baking\s+dish|baking\s+pan|casserole\s+dish|9x13|8x8|9x9)\b", re.IGNORECASE)),
    ("Roasting Pan", re.compile(r"\broasting\s+pan\b", re.IGNORECASE)),
    ("Muffin Tin", re.compile(r"\b(?:muffin\s+tin|muffin\s+pan|cupcake\s+tin|cupcake\s+pan)\b", re.IGNORECASE)),
    ("Loaf Pan", re.compile(r"\bloaf\s+pan\b", re.IGNORECASE)),
    ("Cake Pan", re.compile(r"\bcake\s+pan\b", re.IGNORECASE)),
    ("Pie Dish", re.compile(r"\b(?:pie\s+dish|pie\s+pan|pie\s+plate|tart\s+pan)\b", re.IGNORECASE)),
    ("Springform Pan", re.compile(r"\bspringform\s+pan\b", re.IGNORECASE)),
    ("Ramekins", re.compile(r"\bramekins?\b", re.IGNORECASE)),
    ("Steamer Basket", re.compile(r"\bsteamer\s+basket\b", re.IGNORECASE)),
    ("Cooling Rack", re.compile(r"\b(?:cooling\s+rack|wire\s+rack)\b", re.IGNORECASE)),
    # Prep & Measuring Utensils (strict — no hallucinated gadgets!)
    ("Mixing Bowl", re.compile(r"\b(?:mixing\s+bowl|large\s+bowl|medium\s+bowl|small\s+bowl|in\s+a\s+bowl)\b", re.IGNORECASE)),
    ("Whisk", re.compile(r"\bwhisk\b", re.IGNORECASE)),
    ("Spatula", re.compile(r"\bspatula\b", re.IGNORECASE)),
    ("Wooden Spoon", re.compile(r"\bwooden\s+spoon\b", re.IGNORECASE)),
    ("Tongs", re.compile(r"\btongs\b", re.IGNORECASE)),
    ("Slotted Spoon", re.compile(r"\bslotted\s+spoon\b", re.IGNORECASE)),
    ("Ladle", re.compile(r"\bladle\b", re.IGNORECASE)),
    ("Colander", re.compile(r"\b(?:colander|drain\s+in\s+a\s+colander)\b", re.IGNORECASE)),
    ("Fine-Mesh Strainer", re.compile(r"\b(?:fine[- ]mesh\s+(?:strainer|sieve)|mesh\s+strainer|strainer|sieve)\b", re.IGNORECASE)),
    ("Cheese Grater", re.compile(r"\b(?:box\s+grater|cheese\s+grater|grater)\b|\bgrate\s+(?:the\s+)?(?:cheese|parmesan|cheddar|mozzarella|zucchini|carrots?|potatoes?|cauliflower|ginger|apples?)\b", re.IGNORECASE)),
    ("Microplane Zester", re.compile(r"\b(?:zester|microplane)\b", re.IGNORECASE)),
    ("Citrus Juicer", re.compile(r"\b(?:citrus\s+juicer|lemon\s+juicer|lime\s+juicer|juicer)\b", re.IGNORECASE)),
    ("Garlic Press", re.compile(r"\bgarlic\s+press\b", re.IGNORECASE)),
    ("Vegetable Peeler", re.compile(r"\b(?:vegetable\s+peeler|peeler)\b|\bpeel\s+(?:the\s+|and\s+\w+\s+the\s+)?(?:potatoes?|sweet\s+potatoes?|carrots?|apples?|pears?|butternut|squash|cucumbers?|beets?|parsnips?|turnips?|mangoes?|ginger)\b", re.IGNORECASE)),
    ("Potato Masher", re.compile(r"\b(?:potato\s+masher|masher)\b", re.IGNORECASE)),
    ("Rolling Pin", re.compile(r"\brolling\s+pin\b", re.IGNORECASE)),
    ("Pastry Brush", re.compile(r"\b(?:pastry\s+brush|basting\s+brush|silicone\s+brush)\b", re.IGNORECASE)),
    ("Meat Thermometer", re.compile(r"\b(?:meat\s+thermometer|instant[- ]read\s+thermometer|digital\s+thermometer|thermometer)\b", re.IGNORECASE)),
    ("Parchment Paper", re.compile(r"\bparchment\s+paper\b", re.IGNORECASE)),
    ("Aluminum Foil", re.compile(r"\b(?:aluminum\s+foil|tin\s+foil|foil)\b", re.IGNORECASE)),
    ("Plastic Wrap", re.compile(r"\bplastic\s+wrap\b", re.IGNORECASE)),
    ("Mandoline", re.compile(r"\bmandoline?\b", re.IGNORECASE)),
    ("Spiralizer", re.compile(r"\bspiralizer\b", re.IGNORECASE)),
    ("Can Opener", re.compile(r"\b\d+(?:\.\d+)?[- ]?oz\.?\s+can\b|\bcan\s+of\b|\bcanned\b", re.IGNORECASE)),
    ("Cocktail Shaker", re.compile(r"\bcocktail\s+shaker\b", re.IGNORECASE)),
    ("Popsicle Molds", re.compile(r"\bpopsicle\s+molds?\b", re.IGNORECASE)),
    ("Mason Jar", re.compile(r"\bmason\s+jars?\b", re.IGNORECASE)),
    ("Kitchen Shears", re.compile(r"\b(?:kitchen\s+shears|kitchen\s+scissors)\b", re.IGNORECASE)),
    ("Skewers", re.compile(r"\bskewers?\b", re.IGNORECASE)),
    ("Baking Liners", re.compile(r"\b(?:muffin\s+liners?|cupcake\s+liners?|paper\s+liners?)\b", re.IGNORECASE)),
)
_MEALIE_HEAT_TOOL_NAMES: frozenset[str] = frozenset({
    "Oven", "Stovetop", "Slow Cooker", "Instant Pot", "Air Fryer", "Microwave", "Grill", "Waffle Maker",
})
_MEALIE_OVEN_BAKEWARE_NAMES: frozenset[str] = frozenset({
    "Sheet Pan", "Baking Dish", "Roasting Pan", "Muffin Tin", "Loaf Pan",
    "Cake Pan", "Pie Dish", "Springform Pan", "Ramekins",
})


def canonicalize_mealie_tool_name(raw_name: Any) -> str:
    """Normalize duplicate or synonym Mealie tool names into one canonical Title Case name.

    Uses ``_MEALIE_TOOL_CANONICAL_NAME`` to collapse synonyms (e.g. ``"baking sheet"`` ->
    ``"Sheet Pan"``, ``"crockpot"`` -> ``"Slow Cooker"``) while preserving already
    canonical names.

    Args:
        raw_name: Raw Mealie tool name string.

    Returns:
        Canonical Title Case tool name, or ``""`` when input is blank.
    """
    clean = re.sub(r"\s+", " ", str(raw_name or "").strip())
    if not clean:
        return ""
    return _MEALIE_TOOL_CANONICAL_NAME.get(clean.lower(), clean)


def resolve_tool_alternatives(tools: list[str], instructions_text: str = "") -> list[str]:
    """Deduplicate canonical Mealie tools and collapse alternative pairs to the simpler common tool.

    Prevents recipes from requiring redundant/exotic duplicates when a standard tool is
    also listed (e.g., drops ``Immersion Blender`` when ``Blender`` is present), checks
    instruction text for explicit ``"or"``/``"alternatively"`` pairings, drops false
    ``Oven`` matches triggered solely by stovetop ``Dutch oven`` references, and enforces
    mutual exclusion between ``No-Cook`` and heat appliances.

    Args:
        tools: Raw or detected Mealie tool names for a recipe.
        instructions_text: Flattened recipe instruction text for context-aware checks.

    Returns:
        Deduplicated list of canonical Mealie tool display names.
    """
    out: list[str] = []
    seen_low: set[str] = set()
    # Canonicalize and deduplicate incoming tool names while preserving order
    for raw in tools or []:
        canon = canonicalize_mealie_tool_name(raw)
        if canon and canon.lower() not in seen_low:
            seen_low.add(canon.lower())
            out.append(canon)

    inst = str(instructions_text or "")

    def _has(name: str) -> bool:
        """Return True if canonical tool ``name`` is currently present (case-insensitive).

        Args:
            name: Canonical tool display name to check.

        Returns:
            ``True`` when present in ``seen_low``, else ``False``.
        """
        return name.lower() in seen_low

    def _drop(name: str) -> None:
        """Remove canonical tool ``name`` from ``out`` and ``seen_low`` if present.

        Args:
            name: Canonical tool display name to drop.

        Returns:
            ``None``. Mutates enclosing ``out`` list and ``seen_low`` set.
        """
        nonlocal out
        nl = name.lower()
        if nl in seen_low:
            seen_low.discard(nl)
            out = [t for t in out if t.lower() != nl]

    # Always prefer the simpler, less exotic tool when both an exotic and standard option are listed
    if _has("Immersion Blender") and _has("Blender"):
        _drop("Immersion Blender")
    if _has("Dutch Oven") and (_has("Stockpot") or _has("Saucepan")):
        _drop("Dutch Oven")
    if _has("Cast Iron Skillet") and _has("Skillet"):
        _drop("Cast Iron Skillet")
    if _has("Stand Mixer") and _has("Hand Mixer"):
        _drop("Stand Mixer")
    if _has("Roasting Pan") and _has("Sheet Pan"):
        _drop("Roasting Pan")
    if _has("Microplane Zester") and _has("Cheese Grater"):
        _drop("Microplane Zester")

    # Context-aware "or" / "alternatively" checks in instructions
    if _has("Whisk") and (_has("Hand Mixer") or _has("Stand Mixer")):
        if re.search(
            r"\b(?:(?:hand|stand|electric)\s+)?mixer\s+or\s+(?:a\s+)?whisk\b|"
            r"\bwhisk\s+or\s+(?:a\s+|an\s+)?(?:(?:hand|stand|electric)\s+)?mixer\b",
            inst,
            re.IGNORECASE,
        ):
            _drop("Stand Mixer")
            _drop("Hand Mixer")

    if _has("Food Processor") and _has("Blender"):
        if re.search(
            r"\bfood\s+processor\s+or\s+(?:a\s+|an\s+|high[- ]?(?:speed|powered)\s+)?blender\b|"
            r"\bblender\s+or\s+(?:a\s+)?food\s+processor\b|"
            r"\balternatively[^.]{0,90}\b(?:blender|food\s+processor)\b",
            inst,
            re.IGNORECASE,
        ):
            _drop("Food Processor")

    if _has("Grill") and (_has("Grill Pan") or _has("Skillet")):
        if re.search(
            r"\bgrill\s+or\s+(?:a\s+)?(?:grill\s+pan|skillet|stovetop)\b|"
            r"\b(?:grill\s+pan|skillet)\s+or\s+(?:an?\s+)?(?:outdoor\s+)?grill\b",
            inst,
            re.IGNORECASE,
        ):
            _drop("Grill")

    if _has("Mandoline") and _has("Chef's Knife"):
        if re.search(
            r"\bmandoline?\s+or\s+(?:a\s+)?(?:sharp\s+|chef'?s?\s+)?knife\b|"
            r"\b(?:sharp\s+|chef'?s?\s+)?knife\s+or\s+(?:a\s+)?mandoline?\b",
            inst,
            re.IGNORECASE,
        ):
            _drop("Mandoline")

    if _has("Fine-Mesh Strainer") and _has("Colander"):
        if re.search(
            r"\bcolander\s+or\s+(?:a\s+)?(?:fine[- ]mesh\s+)?(?:strainer|sieve)\b|"
            r"\b(?:fine[- ]mesh\s+)?(?:strainer|sieve)\s+or\s+(?:a\s+)?colander\b",
            inst,
            re.IGNORECASE,
        ):
            _drop("Fine-Mesh Strainer")

    # Guardrail: drop false 'Oven' triggered only by stovetop 'Dutch oven'
    if _has("Oven") and inst:
        inst_no_dutch = re.sub(r"\bdutch\s+ovens?\b", " ", inst, flags=re.IGNORECASE)
        oven_pat = _MEALIE_EQUIPMENT_PATTERNS[0][1]
        has_bakeware = any(t in _MEALIE_OVEN_BAKEWARE_NAMES for t in out)
        if not oven_pat.search(inst_no_dutch) and not has_bakeware:
            _drop("Oven")

    # Enforce No-Cook mutual exclusion with heat appliances
    if _has("No-Cook") and any(t in _MEALIE_HEAT_TOOL_NAMES for t in out):
        _drop("No-Cook")

    return out


def detect_all_mealie_tools(
    instructions_text: str,
    ingredients_text: str = "",
    *,
    mealie_tools: list[str] | None = None,
) -> list[str]:
    """Deterministically detect appliances, cookware/bakeware, and prep/measuring utensils for Mealie.

    Scans instructions (plus ingredients for ``Can Opener``, measuring cups/spoons, and
    knife-prep cues), preserves any existing Mealie tools, resolves alternative tool pairs
    via ``resolve_tool_alternatives``, and adds ``"No-Cook"`` when instructions exist
    without any heat appliance.

    Args:
        instructions_text: Flattened recipe instruction steps.
        ingredients_text: Optional flattened recipe ingredient lines.
        mealie_tools: Optional existing Mealie tool names to merge with detected tools.

    Returns:
        Deduplicated list of canonical Mealie tool display names.
    """
    inst_str = str(instructions_text or "").strip()
    ing_str = str(ingredients_text or "").strip()
    # Strip 'Dutch oven' only when testing Oven pattern, while keeping full instructions for Stovetop/Dutch Oven
    combined = f"{inst_str} {ing_str}".strip()
    found: list[str] = []
    seen_low: set[str] = set()

    def _add(name: str) -> None:
        """Canonicalize and append a detected tool name if not already recorded.

        Args:
            name: Raw or canonical tool name to record.

        Returns:
            ``None``. Mutates enclosing ``found`` list and ``seen_low`` set.
        """
        clean = canonicalize_mealie_tool_name(name)
        if clean and clean.lower() not in seen_low:
            seen_low.add(clean.lower())
            found.append(clean)

    # Seed with existing Mealie tools so manual curation is preserved
    for existing_t in mealie_tools or []:
        _add(existing_t)

    # Match cookware/appliances against instructions (and Can Opener against ingredients)
    for tool_name, pat in _MEALIE_EQUIPMENT_PATTERNS:
        target_text = combined if tool_name == "Can Opener" else (inst_str or combined)
        if tool_name == "Oven":
            target_text = re.sub(r"\bdutch\s+ovens?\b", " ", target_text, flags=re.IGNORECASE)
        if pat.search(target_text):
            _add(tool_name)

    # Measuring utensils directly implied by ingredient quantities
    if re.search(r"\bcups?\b", ing_str, re.IGNORECASE):
        _add("Measuring Cups")
    if re.search(r"\b(?:teaspoons?|tsps?\.?|tablespoons?|tbsps?\.?)\b", ing_str, re.IGNORECASE):
        _add("Measuring Spoons")
    # Cutting board & chef's knife directly implied by knife-prep verbs
    if re.search(r"\b(?:chopped|diced|sliced|minced|cubed|julienned|halved|quartered|cut\s+into|slice\s+the|dice\s+the|chop\s+the)\b", combined, re.IGNORECASE):
        _add("Cutting Board")
        _add("Chef's Knife")

    # Collapse redundant/alternative tools and tag No-Cook if no heat appliance is required
    found = resolve_tool_alternatives(found, inst_str)
    if not any(t in _MEALIE_HEAT_TOOL_NAMES for t in found) and inst_str:
        _add("No-Cook")
    return found


def build_deterministic_mealie_enrichment(raw_rec: dict[str, Any]) -> dict[str, list[str]]:
    """Build canonical Mealie ``categories``, ``tags``, and ``tools`` from a raw Mealie recipe.

    Enforces Mealie taxonomy conventions:
    - Categories use the meant-for meal categories (``MEALIE_MEANT_FOR_CATEGORIES``);
      salads and soups map to ``Lunch`` (plus ``Dinner`` for soups and meat salads) while
      retaining ``Salad``/``Soup`` as Mealie tags.
    - Alcoholic beverages receive ``["Drink", "Alcohol"]``.
    - Tags mirror categories plus ``Salad``/``Soup``, canonical diet tags, and protein tags.
    - Tools are derived deterministically via ``detect_all_mealie_tools``.

    Args:
        raw_rec: Raw Mealie v3 recipe dictionary.

    Returns:
        Dict with keys ``categories``, ``tags``, and ``tools``, each a ``list[str]`` of
        canonical Mealie organizer display names.
    """
    name = str(raw_rec.get("name") or "").strip()
    desc = str(raw_rec.get("description") or "").strip()
    org_url = str(raw_rec.get("orgURL") or "").strip()
    ing_texts = _extract_ingredient_texts(raw_rec.get("recipeIngredient"))
    inst_texts = _extract_instruction_texts(raw_rec.get("recipeInstructions"))
    existing_tags = _extract_names(raw_rec.get("tags"))
    existing_cats = _extract_names(raw_rec.get("recipeCategory") or raw_rec.get("categories"))
    existing_tools = _extract_names(raw_rec.get("tools"))

    ing_str = " ".join(ing_texts)
    inst_str = " ".join(inst_texts)

    # Run pure classifiers across title, ingredients, tags, categories, and source domain
    proteins = detect_proteins(name, ingredients_text=ing_str, tags_text=" ".join([desc, *existing_tags, *existing_cats]), has_ingredients=bool(ing_texts))
    courses = detect_courses(name, description=desc, categories=existing_cats, tags=existing_tags, proteins=proteins, ingredients_count=len(ing_texts))
    diets = detect_diets(name, description=desc, categories=existing_cats, tags=existing_tags, org_url=org_url)
    is_alc = detect_alcohol(name, ing_str, " ".join(existing_tags))

    # Build meant-for categories strictly aligned to MEALIE_MEANT_FOR_CATEGORIES
    categories: list[str] = []
    if is_alc:
        categories = ["Drink", "Alcohol"]
    else:
        for c in courses:
            # Map Salad/Soup to meant-for categories (Lunch, plus Dinner for soups or meat salads)
            # while keeping "Salad" / "Soup" as Mealie tags below
            if c in ("salad", "soup"):
                if "Lunch" not in categories:
                    categories.append("Lunch")
                if c == "soup" or any(p in MEAT_PROTEIN_IDS for p in proteins):
                    if "Dinner" not in categories:
                        categories.append("Dinner")
                continue
            mc = COURSE_ID_TO_MEALIE_CATEGORY.get(c)
            if mc and mc not in categories:
                categories.append(mc)
        if not categories:
            categories = ["Dinner"] if any(p in MEAT_PROTEIN_IDS for p in proteins) else ["Side"]

    # Assemble canonical tags: categories + Salad/Soup style tags + diets + proteins
    tags: list[str] = list(categories)
    if "salad" in courses and "Salad" not in tags:
        tags.append("Salad")
    if "soup" in courses and "Soup" not in tags:
        tags.append("Soup")
    for d in diets:
        dt = DIET_ID_TO_MEALIE_TAG.get(d)
        if dt and dt not in tags:
            tags.append(dt)
    for p in proteins:
        pt = PROTEIN_ID_TO_MEALIE_TAG.get(p)
        if pt and pt not in tags:
            tags.append(pt)

    tools = detect_all_mealie_tools(inst_str, ing_str, mealie_tools=existing_tools)
    return {"categories": categories, "tags": tags, "tools": tools}


def recipe_needs_mealie_enrichment(raw_rec: dict[str, Any]) -> bool:
    """Return True if a Mealie recipe lacks canonical categories, tools, or the Downshiftology Gluten-Free tag.

    Args:
        raw_rec: Raw Mealie recipe summary or detail dict.

    Returns:
        ``True`` if enrichment should run on ``raw_rec``, else ``False``.
    """
    if not isinstance(raw_rec, dict) or not raw_rec.get("slug"):
        return False
    # Check 1: at least one canonical meant-for category
    cats = {c.strip().lower() for c in _extract_names(raw_rec.get("recipeCategory") or raw_rec.get("categories"))}
    has_canonical_cat = any(c in MEALIE_CATEGORY_TO_COURSE_ID for c in cats)
    if not has_canonical_cat:
        return True
    # Check 2: non-empty Mealie tools list
    tools = _extract_names(raw_rec.get("tools"))
    if not tools:
        return True
    # Check 3: Downshiftology source recipes must carry the Gluten-Free tag in Mealie
    domain, _ = extract_source_domain(raw_rec.get("orgURL") or "")
    if domain == "downshiftology.com":
        tags = {t.strip().lower() for t in _extract_names(raw_rec.get("tags"))}
        if "gluten-free" not in tags and "gluten free" not in tags:
            return True
    return False


# ---------------------------------------------------------------------------
# Recipe Index Builder & Mealie-First Hydration
# ---------------------------------------------------------------------------


def build_meals_image_url(recipe_id: Any, image_field: Any) -> str:
    """Build the Home Hub proxy URL for a Mealie recipe photo.

    Args:
        recipe_id: Mealie recipe UUID string.
        image_field: Raw ``image`` field value from Mealie (empty/sentinel values yield ``""``).

    Returns:
        Relative Home Hub image proxy URL string, or ``""`` if the recipe has no image.
    """
    rid = str(recipe_id or "").strip()
    if not rid:
        return ""
    img_str = str(image_field or "").strip()
    if not img_str or img_str.lower() in ("none", "null", "false", "no image"):
        return ""
    return f"/api/home_hub/status?action=meals_hub&cmd=image&recipe_id={url_quote(rid, safe='')}"


def normalize_mealie_timestamp(raw: Any) -> str:
    """Normalize Mealie ISO-8601 timestamps into canonical UTC ``YYYY-MM-DDTHH:MM:SSZ``.

    Ensures Mealie summary endpoints (``+00:00``) and detail endpoints (``Z``) compare
    identically during incremental cache-sync checks.

    Args:
        raw: Raw ISO-8601 timestamp string from Mealie.

    Returns:
        UTC timestamp string ending in ``Z``, or ``""`` for empty input.
    """
    s = str(raw or "").strip()
    if not s:
        return ""
    try:
        iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc)
        return dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return s.replace("+00:00", "Z")


def build_indexed_recipe(
    raw: dict[str, Any],
    *,
    existing: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a compact, richly classified Recipe Book index entry from a Mealie summary or detail payload.

    Follows the Mealie-first rule across all 4 filter taxonomies (tools, proteins, courses,
    diets), falling back to local text heuristics only when Mealie has not populated a
    group yet. When refreshing from a summary payload while full detail is already cached
    in ``existing``, preserves cached ingredient lines while still honoring freshly updated
    Mealie categories, tags, and tools.

    Args:
        raw: Raw Mealie recipe summary or detail dict.
        existing: Optional previously indexed recipe dict for incremental merge.

    Returns:
        Normalized cookbook index dict containing keys: ``id``, ``slug``, ``name``,
        ``description``, ``rating``, ``totalTime``, ``prepTime``, ``cookTime``,
        ``total_minutes``, ``recipeServings``, ``tags``, ``categories``, ``mealie_tools``,
        ``tools``, ``proteins``, ``courses``, ``diets``, ``orgURL``, ``source_domain``,
        ``source_name``, ``image_url``, ``ingredient_lines``, ``ingredients_count``,
        ``instructions_count``, ``has_detail``, ``updated_at``, and ``created_at``.
    """
    rid = str(raw.get("id") or (existing or {}).get("id") or "").strip()
    slug = str(raw.get("slug") or (existing or {}).get("slug") or "").strip()
    name = str(raw.get("name") or (existing or {}).get("name") or slug or "Untitled Recipe").strip()
    description = str(raw.get("description") or (existing or {}).get("description") or "").strip()
    org_url = str(raw.get("orgURL") or (existing or {}).get("orgURL") or "").strip()
    updated_at = normalize_mealie_timestamp(
        raw.get("updatedAt") or raw.get("dateUpdated") or (existing or {}).get("updated_at") or ""
    )
    created_at = normalize_mealie_timestamp(
        raw.get("createdAt") or raw.get("dateAdded") or (existing or {}).get("created_at") or ""
    )

    # Prefer freshly provided organizer lists from raw; otherwise retain cached values
    tags = _extract_names(raw.get("tags")) if "tags" in raw else list((existing or {}).get("tags") or [])
    categories = (
        _extract_names(raw.get("recipeCategory") or raw.get("categories"))
        if ("recipeCategory" in raw or "categories" in raw)
        else list((existing or {}).get("categories") or [])
    )
    mealie_tools = _extract_names(raw.get("tools")) if "tools" in raw else list((existing or {}).get("mealie_tools") or [])

    # Parse servings from numeric recipeServings first, then extract leading number from recipeYield
    servings_raw = raw.get("recipeServings")
    servings_out: int | float | None = None
    if isinstance(servings_raw, (int, float)) and not isinstance(servings_raw, bool) and servings_raw > 0:
        servings_out = int(servings_raw) if float(servings_raw).is_integer() else round(float(servings_raw), 1)
    else:
        ry = str(raw.get("recipeYield") or "").strip()
        m_y = re.search(r"(\d+(?:\.\d+)?)", ry)
        if m_y:
            try:
                v = float(m_y.group(1))
                if v > 0:
                    servings_out = int(v) if v.is_integer() else round(v, 1)
            except ValueError:
                pass
    if servings_out is None and existing:
        servings_out = existing.get("recipeServings")

    # Parse prep/cook/total times from Mealie v3 *TimeSeconds or legacy strings, summing prep+cook if total missing
    raw_prep_str = str(raw.get("prepTime") or "").strip()
    raw_cook_str = str(raw.get("cookTime") or raw.get("performTime") or "").strip()
    raw_total_str = str(raw.get("totalTime") or "").strip()

    prep_mins = parse_mealie_time_minutes(raw_prep_str, raw.get("prepTimeSeconds"))
    cook_mins = parse_mealie_time_minutes(
        raw_cook_str,
        raw.get("performTimeSeconds") if raw.get("performTimeSeconds") is not None else raw.get("cookTimeSeconds"),
    )
    total_mins = parse_mealie_time_minutes(raw_total_str, raw.get("totalTimeSeconds"))

    if prep_mins is None and existing:
        prep_mins = parse_duration_minutes(existing.get("prepTime"))
    if cook_mins is None and existing:
        cook_mins = parse_duration_minutes(existing.get("cookTime"))
    if total_mins is None:
        if prep_mins or cook_mins:
            total_mins = (prep_mins or 0) + (cook_mins or 0)
        elif existing:
            prev_tm = existing.get("total_minutes")
            if isinstance(prev_tm, (int, float)) and prev_tm > 0:
                total_mins = int(round(float(prev_tm)))
            else:
                total_mins = parse_duration_minutes(existing.get("totalTime"))

    prep_time = format_minutes_label(prep_mins) or raw_prep_str or str((existing or {}).get("prepTime") or "").strip()
    cook_time = format_minutes_label(cook_mins) or raw_cook_str or str((existing or {}).get("cookTime") or "").strip()
    total_time = format_minutes_label(total_mins) or raw_total_str or str((existing or {}).get("totalTime") or "").strip()

    # Determine whether this payload includes full ingredient/instruction arrays or is a lightweight summary
    has_detail_in_raw = ("recipeIngredient" in raw and isinstance(raw.get("recipeIngredient"), list)) or (
        "recipeInstructions" in raw and isinstance(raw.get("recipeInstructions"), list)
    )

    if has_detail_in_raw:
        ing_texts = _extract_ingredient_texts(raw.get("recipeIngredient"))
        inst_texts = _extract_instruction_texts(raw.get("recipeInstructions"))
        has_detail = True
        instructions_count = len(inst_texts)
        ingredients_count = len(ing_texts)
        # Keep compact searchable ingredient tokens (capped to keep storage small)
        compact_ings = [t[:80] for t in ing_texts[:40]]
    elif existing and existing.get("has_detail"):
        ing_texts = list(existing.get("ingredient_lines") or [])
        inst_texts = []
        has_detail = True
        instructions_count = int(existing.get("instructions_count") or 0)
        ingredients_count = int(existing.get("ingredients_count") or len(ing_texts))
        compact_ings = ing_texts
    else:
        ing_texts = []
        inst_texts = []
        has_detail = False
        instructions_count = 0
        ingredients_count = 0
        compact_ings = []

    source_domain, source_name = extract_source_domain(org_url)
    image_url = build_meals_image_url(rid, raw.get("image")) or str((existing or {}).get("image_url") or "")

    # Mealie-first extraction across ALL 4 filter groups (Tools, Proteins, Courses, Diets).
    # Only fall back to local text heuristics when Mealie hasn't populated a group yet.
    if has_detail_in_raw or not (existing and existing.get("has_detail")):
        # 1. Tools directly from Mealie's recipe.tools when present
        if mealie_tools:
            tools = extract_tool_ids_from_mealie_tools(mealie_tools)
        else:
            tool_corpus = " ".join([name, description, " ".join(tags), " ".join(categories), " ".join(inst_texts), " ".join(ing_texts)])
            tools = detect_kitchen_tools(
                tool_corpus,
                mealie_tools=mealie_tools,
                has_instructions=bool(inst_texts),
            )

        # 2. Proteins directly from Mealie's recipe.tags when canonical protein tags exist
        mealie_proteins: list[str] = []
        for t in tags:
            pid = MEALIE_TAG_TO_PROTEIN_ID.get(t.strip().lower())
            if pid and pid not in mealie_proteins:
                mealie_proteins.append(pid)
        if mealie_proteins:
            proteins = mealie_proteins
        else:
            proteins = detect_proteins(
                name,
                ingredients_text=" ".join(ing_texts),
                tags_text=" ".join([description, " ".join(tags), " ".join(categories)]),
                has_ingredients=bool(ing_texts),
            )

        # 3. Courses directly from Mealie's recipeCategory + canonical Salad/Soup tags when present
        mealie_courses: list[str] = []
        for cat in categories:
            low_c = cat.strip().lower()
            cid = MEALIE_CATEGORY_TO_COURSE_ID.get(low_c) or slugify_taxonomy_id(cat)
            if cid and cid not in mealie_courses:
                mealie_courses.append(cid)
        for t in tags:
            low_t = t.strip().lower()
            if low_t in ("salad", "salads & bowls", "soup", "soups & stews"):
                cid = MEALIE_CATEGORY_TO_COURSE_ID[low_t]
                if cid not in mealie_courses:
                    mealie_courses.append(cid)
        if mealie_courses:
            courses = mealie_courses
        else:
            courses = detect_courses(
                name,
                description=description,
                categories=categories,
                tags=tags,
                proteins=proteins,
                ingredients_count=ingredients_count,
            )
            if detect_alcohol(name, " ".join(ing_texts), " ".join(tags)):
                if "drink" not in courses:
                    courses.append("drink")
                if "alcohol" not in courses:
                    courses.append("alcohol")

        # 4. Diets directly from Mealie's recipe.tags when recipe has Mealie metadata
        mealie_diets: list[str] = []
        for t in tags:
            did = MEALIE_TAG_TO_DIET_ID.get(t.strip().lower())
            if did and did not in mealie_diets:
                mealie_diets.append(did)
        if mealie_diets or mealie_courses:
            diets = mealie_diets
            if source_domain == "downshiftology.com" and "gluten_free" not in diets:
                diets.insert(0, "gluten_free")
        else:
            diets = detect_diets(
                name,
                description=description,
                categories=categories,
                tags=tags,
                org_url=org_url,
            )
    else:
        # Summary refresh while detail is already cached: still honor any freshly updated Mealie categories/tags/tools!
        if mealie_tools:
            tools = extract_tool_ids_from_mealie_tools(mealie_tools)
        else:
            tools = list(existing.get("tools") or [])

        mealie_proteins = []
        for t in tags:
            pid = MEALIE_TAG_TO_PROTEIN_ID.get(t.strip().lower())
            if pid and pid not in mealie_proteins:
                mealie_proteins.append(pid)
        proteins = mealie_proteins or list(existing.get("proteins") or [])

        mealie_courses = []
        for cat in categories:
            low_c = cat.strip().lower()
            cid = MEALIE_CATEGORY_TO_COURSE_ID.get(low_c) or slugify_taxonomy_id(cat)
            if cid and cid not in mealie_courses:
                mealie_courses.append(cid)
        for t in tags:
            low_t = t.strip().lower()
            if low_t in ("salad", "salads & bowls", "soup", "soups & stews"):
                cid = MEALIE_CATEGORY_TO_COURSE_ID[low_t]
                if cid not in mealie_courses:
                    mealie_courses.append(cid)
        courses = mealie_courses or list(existing.get("courses") or [])

        mealie_diets = []
        for t in tags:
            did = MEALIE_TAG_TO_DIET_ID.get(t.strip().lower())
            if did and did not in mealie_diets:
                mealie_diets.append(did)
        diets = mealie_diets if (mealie_diets or mealie_courses) else list(existing.get("diets") or [])
        if source_domain == "downshiftology.com" and "gluten_free" not in diets:
            diets.insert(0, "gluten_free")

    rating_val = raw.get("rating")
    if rating_val is None and existing:
        rating_val = existing.get("rating")

    return {
        "id": rid,
        "slug": slug,
        "name": name,
        "description": description[:340],
        "rating": rating_val,
        "totalTime": total_time,
        "prepTime": prep_time,
        "cookTime": cook_time,
        "total_minutes": total_mins,
        "recipeServings": servings_out,
        "tags": tags[:40],
        "categories": categories[:16],
        "mealie_tools": mealie_tools[:30],
        "tools": tools,
        "proteins": proteins,
        "courses": courses,
        "diets": diets,
        "orgURL": org_url,
        "source_domain": source_domain,
        "source_name": source_name,
        "image_url": image_url,
        "ingredient_lines": compact_ings,
        "ingredients_count": ingredients_count,
        "instructions_count": instructions_count,
        "has_detail": has_detail,
        "updated_at": updated_at,
        "created_at": created_at,
    }


# ---------------------------------------------------------------------------
# Search, Faceted Filtering & Sorting
# ---------------------------------------------------------------------------

def _parse_filter_list(raw: Any) -> list[str]:
    """Normalize a comma-separated string or iterable of filter IDs into lowercase tokens.

    Args:
        raw: Comma-delimited string or list/tuple/set of filter identifiers.

    Returns:
        List of trimmed lowercase non-empty filter tokens.
    """
    if not raw:
        return []
    if isinstance(raw, str):
        return [p.strip().lower() for p in raw.split(",") if p.strip()]
    if isinstance(raw, (list, tuple, set)):
        return [str(p or "").strip().lower() for p in raw if str(p or "").strip()]
    return []


def filter_and_sort_recipes(
    recipes: list[dict[str, Any]],
    *,
    q: str = "",
    tools: Any = None,
    exclude_tools: Any = None,
    tools_mode: str = "all",
    on_hand_only: bool = False,
    on_hand_tool_ids: set[str] | None = None,
    proteins: Any = None,
    courses: Any = None,
    diets: Any = None,
    max_minutes: Any = None,
    source: str = "",
    favorites_only: bool = False,
    favorite_ids: set[str] | None = None,
    sort: str = "name",
) -> tuple[list[dict[str, Any]], dict[str, dict[str, int]]]:
    """Filter and sort indexed recipes with tiered multi-token search and cross-filtered facets.

    Applies base criteria (favorites, source domain, max minutes, multi-token search with
    4-tier relevance ranking) first, then computes cross-filtered facet counts so each
    filter dimension reflects all other active selections, and sorts matched recipes.

    Args:
        recipes: List of indexed cookbook recipe dicts.
        q: Optional whitespace-tokenized search query (all tokens must match).
        tools: Required tool IDs (CSV string or iterable).
        exclude_tools: Excluded tool IDs (CSV string or iterable).
        tools_mode: ``"all"`` (AND) or ``"any"`` (OR) matching for ``tools``.
        on_hand_only: When ``True``, restrict to recipes whose tools are all in ``on_hand_tool_ids``.
        on_hand_tool_ids: Set of household on-hand Mealie tool IDs.
        proteins: Protein filter IDs (OR-matched).
        courses: Course filter IDs (OR-matched).
        diets: Diet filter IDs (AND-matched).
        max_minutes: Optional positive integer ceiling on ``total_minutes``.
        source: Optional exact ``source_domain`` filter.
        favorites_only: When ``True``, restrict to favorite recipes.
        favorite_ids: Optional set of favorite recipe IDs or slugs.
        sort: Sort mode (``"name"``, ``"quickest"``, ``"newest"``, ``"favorites"``, ``"rating"``).

    Returns:
        Tuple ``(matched_recipes, facets)`` where ``matched_recipes`` contains shallow
        recipe copies with ``is_favorite`` set and ``facets`` maps ``tools``, ``proteins``,
        ``courses``, ``diets``, ``sources``, and ``quick`` to ``{id: count}`` dicts.
    """
    favs = favorite_ids or set()
    req_tools = _parse_filter_list(tools)
    exc_tools = _parse_filter_list(exclude_tools)
    oh_set = set(on_hand_tool_ids or ())
    req_proteins = _parse_filter_list(proteins)
    req_courses = _parse_filter_list(courses)
    req_diets = _parse_filter_list(diets)
    src_f = str(source or "").strip().lower()
    t_mode = "any" if str(tools_mode or "all").strip().lower() == "any" else "all"

    # Coerce optional max_minutes into a positive integer ceiling
    max_m: int | None = None
    if max_minutes is not None and str(max_minutes).strip() != "":
        try:
            mv = int(max_minutes)
            if mv > 0:
                max_m = mv
        except (TypeError, ValueError):
            max_m = None

    q_tokens = [tok for tok in str(q or "").strip().lower().split() if tok]
    q_full = " ".join(q_tokens)

    # First pass: apply text search + favorites + source + max_minutes to compute responsive facet counts
    base_pool: list[tuple[int, dict[str, Any]]] = []
    for rec in recipes:
        if not isinstance(rec, dict):
            continue
        rid = str(rec.get("id") or "")
        slug = str(rec.get("slug") or "")
        is_fav = bool((rid and rid in favs) or (slug and slug in favs))
        if favorites_only and not is_fav:
            continue
        if src_f and str(rec.get("source_domain") or "").lower() != src_f:
            continue
        if max_m is not None:
            tm = rec.get("total_minutes")
            if not isinstance(tm, (int, float)) or tm <= 0 or tm > max_m:
                continue

        tier = 0
        if q_tokens:
            name_low = str(rec.get("name") or "").lower()
            desc_low = str(rec.get("description") or "").lower()
            tags_low = " ".join(str(t) for t in (rec.get("tags") or [])).lower()
            cats_low = " ".join(str(c) for c in (rec.get("categories") or [])).lower()
            ing_low = " ".join(str(i) for i in (rec.get("ingredient_lines") or [])).lower()
            meta_low = " ".join(
                [
                    name_low,
                    tags_low,
                    cats_low,
                    " ".join(str(x) for x in (rec.get("tools") or [])),
                    " ".join(str(x) for x in (rec.get("proteins") or [])),
                    " ".join(str(x) for x in (rec.get("courses") or [])),
                    " ".join(str(x) for x in (rec.get("diets") or [])),
                    str(rec.get("source_name") or "").lower(),
                ]
            )
            full_hay = f"{meta_low} {desc_low} {ing_low}"
            if not all(tok in full_hay for tok in q_tokens):
                continue
            # Assign relevance tiers (0: exact/prefix name, 1: all tokens in name, 2: metadata, 3: desc/ingredients)
            if name_low == q_full or name_low.startswith(q_full):
                tier = 0
            elif all(tok in name_low for tok in q_tokens):
                tier = 1
            elif all(tok in meta_low for tok in q_tokens):
                tier = 2
            else:
                tier = 3

        item_out = dict(rec)
        item_out["is_favorite"] = is_fav
        base_pool.append((tier, item_out))

    # Compute facet counts over the full dataset (filtered by search/favorites/time) so chips always show accurate counts
    facets: dict[str, dict[str, int]] = {
        "tools": {t["id"]: 0 for t in KITCHEN_TOOLS},
        "proteins": {p["id"]: 0 for p in PROTEIN_TYPES},
        "courses": {c["id"]: 0 for c in COURSE_TYPES},
        "diets": {d["id"]: 0 for d in DIET_TAGS},
        "sources": {},
        "quick": {"on_hand_tools": 0},
    }

    matched: list[tuple[int, dict[str, Any]]] = []
    for tier, rec in base_pool:
        r_tools = set(rec.get("tools") or [])
        r_proteins = set(rec.get("proteins") or [])
        r_courses = set(rec.get("courses") or [])
        r_diets = set(rec.get("diets") or [])
        is_oh = bool(oh_set and recipe_uses_only_on_hand_tools(rec, oh_set))

        ok_oh = (not on_hand_only) or is_oh
        if req_tools:
            ok_req_tools = any(t in r_tools for t in req_tools) if t_mode == "any" else all(t in r_tools for t in req_tools)
        else:
            ok_req_tools = True
        ok_exc_tools = not (exc_tools and any(t in r_tools for t in exc_tools))
        ok_tools = ok_req_tools and ok_exc_tools
        ok_proteins = (not req_proteins) or any(p in r_proteins for p in req_proteins)
        ok_courses = (not req_courses) or any(c in r_courses for c in req_courses)
        ok_diets = (not req_diets) or all(d in r_diets for d in req_diets)

        # Cross-filtered facet counts: each dimension reflects all OTHER active filters (and always honors on_hand_only)
        if is_oh and ok_tools and ok_proteins and ok_courses and ok_diets:
            facets["quick"]["on_hand_tools"] += 1
        if ok_oh and ok_proteins and ok_courses and ok_diets:
            for tid in r_tools:
                facets["tools"][tid] = facets["tools"].get(tid, 0) + 1
        if ok_oh and ok_tools and ok_courses and ok_diets:
            for pid in r_proteins:
                facets["proteins"][pid] = facets["proteins"].get(pid, 0) + 1
        if ok_oh and ok_tools and ok_proteins and ok_diets:
            for cid in r_courses:
                facets["courses"][cid] = facets["courses"].get(cid, 0) + 1
        if ok_oh and ok_tools and ok_proteins and ok_courses and ok_diets:
            for did in r_diets:
                facets["diets"][did] = facets["diets"].get(did, 0) + 1
            sdom = str(rec.get("source_domain") or "").strip().lower()
            if sdom:
                facets["sources"][sdom] = facets["sources"].get(sdom, 0) + 1
            matched.append((tier, rec))

    # Apply requested sort mode while keeping search relevance tiers primary when q is active
    sort_key = str(sort or "name").strip().lower()
    if sort_key == "quickest":
        matched.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                0 if (pair[1].get("total_minutes") or 0) > 0 else 1,
                int(pair[1].get("total_minutes") or 99999),
                str(pair[1].get("name") or "").lower(),
            )
        )
    elif sort_key == "newest":
        matched.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                str(pair[1].get("created_at") or pair[1].get("updated_at") or ""),
            ),
            reverse=True,
        )
        # Stable secondary pass restores ascending relevance tier order after reverse-chronological sort
        if q_tokens:
            matched.sort(key=lambda pair: pair[0])
    elif sort_key == "favorites":
        matched.sort(
            key=lambda pair: (
                0 if pair[1].get("is_favorite") else 1,
                pair[0] if q_tokens else 0,
                str(pair[1].get("name") or "").lower(),
            )
        )
    elif sort_key == "rating":
        matched.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                -(float(pair[1].get("rating") or 0)),
                str(pair[1].get("name") or "").lower(),
            )
        )
    else:
        matched.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                str(pair[1].get("name") or "").lower(),
            )
        )

    return [pair[1] for pair in matched], facets


# ---------------------------------------------------------------------------
# Recipe Ingredient -> Walmart Item Alignment Engine
# ---------------------------------------------------------------------------

_NON_FOOD_AISLES: frozenset[str] = frozenset({"household", "personal", "other"})

_NON_FOOD_PRODUCT_RE = re.compile(
    r"\b(?:"
    r"water\s+softener|softener\s+salt|salt\s+pellets?|air\s+freshener|plug[- ]?in|scented\s+oil|"
    r"oil\s+warmer|refill\s+kit|bandages?|band[- ]?aid|facial\s+tissues?|kleenex|toilet\s+paper|"
    r"paper\s+towels?|paper\s+plates?|napkins?|trash\s+bags?|garbage\s+bags?|detergent|bleach|"
    r"disinfectant|cleaner|dish\s+soap|hand\s+soap|body\s+wash|shampoo|conditioner|toothpaste|"
    r"toothbrush|mouthwash|deodorant|lotion|sunscreen|diapers?|baby\s+wipes?|dog\s+(?:food|treats?)|"
    r"cat\s+(?:food|litter)|pet\s+(?:food|treats?)|nylon\s+spoon|solid\s+spoon|cereal\s+bowl|"
    r"plastic\s+bowl|dinner\s+plate|greeting\s+card|birthday\s+card|wrapping\s+paper|batteries?|"
    r"light\s*bulb|air\s+filter|furnace\s+filter|candle|plunger|ziploc|storage\s+bags?|"
    r"aluminum\s+foil|parchment\s+paper|wax\s+paper|plastic\s+wrap|coffee\s+filter"
    r")\b",
    re.IGNORECASE,
)

_READY_MEAL_TRAP_RE = re.compile(
    r"\b(?:"
    r"ice\s+cream|italian\s+ice|sherbet|gelato|popsicle|cookies?|lunchables?|lunchmakers?|"
    r"frozen\s+pizza|pizza\s+rolls?|pizza\s+kit|seltzer|sparkling\s+water|cheeseballs?|"
    r"cheese\s+balls?|fruit\s+crisps?|fruit\s+snacks?|gummies?|candy|donuts?|cupcakes?|"
    r"brownies?|cereal|chex|cheerios|granola\s+bars?|protein\s+bars?|pop[- ]?tarts?|texas\s+toast|"
    r"single\s+serve|frozen\s+meals?|frozen\s+entrees?|frozen\s+dinner|pancakes?|waffles?|"
    r"flavored\s+drink|sports\s+drink|electrolyte|juice\s+box|pouches|small\s+plates?|"
    r"muffins?|uncrustables?|sandwiches?|mashed\s+potatoes?|bean\s+bowl|cauliflower\s+bowl|"
    r"veggie\s+straws?|rice\s+cakes?|rice\s+crisps?|rice\s+pudding|fruit\s+cocktail|fruit\s+tray|"
    r"crescent\s+rolls?|snack\s+pack|snack\s+sticks?|meatballs?|jerky|snapple|bottled\s+tea|"
    r"iced\s+tea|alani\s+nu|soda\s+pop|iced\s+coffee|coffee\s+creamer|fruit\s+bars?|taco\s+shells?|"
    r"cheez[- ]?it|goldfish|crackers?|cheetos|marshmallow\s+squares?|rice\s+krispies|lasagna|"
    r"spaghetti\s+with|fettuccine\s+alfredo|pad\s+thai|rigatoni|pot\s+roast|canned\s+soup|"
    r"soup\s+cup|bread\s+stick|honey\s+wheat\s+bread|sourdough\s+bread|pastry\s+dough|"
    r"cheese\s+dip|con\s+queso|cheese\s+snack|shakers?\s+set"
    r")\b",
    re.IGNORECASE,
)

_CHIP_SNACK_RE = re.compile(
    r"\b(?:potato\s+chips?|tortilla\s+chips?|snack\s+chips?|pretzels?|popcorn|trail\s+mix)\b",
    re.IGNORECASE,
)

# Phrases inside Walmart product titles that describe what is ABSENT or packaging/marketing filler —
# must be stripped before matching so "No Salt Added Black Beans" never matches "salt"!
_WM_TITLE_STRIP_RE = re.compile(
    r"\b(?:"
    r"no\s+salt\s+added|low[- ]?sodium|reduced[- ]?sodium|salt[- ]?free|"
    r"no\s+sugar\s+added|no\s+added\s+sugar|sugar[- ]?free|zero\s+sugar|unsweetened|"
    r"fat[- ]?free|low[- ]?fat|reduced[- ]?fat|non[- ]?fat|zero\s+fat|0%\s*fat|"
    r"gluten[- ]?free|dairy[- ]?free|lactose[- ]?free|nut[- ]?free|soy[- ]?free|non[- ]?gmo|"
    r"no\s+antibiotics\s+ever|no\s+allergens|in\s+tomato\s+juice|with\s+tomato\s+puree|"
    r"with\s+rib\s+meat|made\s+with\s+cage[- ]?free\s+eggs|food\s+form\s+liquid|"
    r"usda\s+organic|organic|all\s+natural|natural|naturally|freshness\s+guaranteed|great\s+value|"
    r"marketside|fresh\s+produce|fresh|unbranded|family\s+size|value\s+pack|party\s+size|"
    r"variety\s+pack|mega\s+pack|twin\s+pack|ready[- ]to[- ]eat|ready[- ]to[- ]heat|"
    r"ready\s+to\s+drink|for\s+school\s+lunches|shelf[- ]?stable|ambient|refrigerated|"
    r"original\s+flavor|original|classic|traditional|homemade|premium|select|deluxe|"
    r"extra\s+creamy|creamy|finely\s+shredded|shredded|sliced|chopped|whole\s+grain|whole|"
    r"lean|fat|all[- ]?purpose|superfine|blanched|unrefined|refined|pure|real|pitted|"
    r"slow\s+churned|sweet\s+cream|hickory|boneless|skinless|tail[- ]?off|skin[- ]?on|"
    r"wild\s+caught|double\s+acting|low[- ]?moisture|part[- ]?skim|crumbled|grated|"
    r"halves|pieces|peeled|canned|tri[- ]?color|of\s+modena|popular|squeeze\s+bear|"
    r"american|100%|jumbo|large|medium|mini|extra|fine|cut|chunk|tenderloins?|"
    r"steamable|frozen|leaves|bunch|stalk|bulb|root|brick|sticks?|clamshell|clam\s+shell|"
    r"plastic|tray|tub|roll|bag|box|can|jar|bottle|carton|container|pack|count|ct|oz|"
    r"fl\.?\s*oz|ounce|ounces|lb|lbs|pound|pounds|gallon|quart|pint|liter|ml|kg|gram|grams|"
    r"each|per\s+lb|cup|cups|tbsp|tsp|each"
    r")\b",
    re.IGNORECASE,
)

_ING_LEAD_QTY_RE = re.compile(
    r"^(?:optional\s*:\s*)?(?:[\d\s/.,¼½¾⅓⅔⅛⅜⅝⅞-]+(?:to|-)\s*[\d\s/.,¼½¾⅓⅔⅛⅜⅝⅞-]+|[\d\s/.,¼½¾⅓⅔⅛⅜⅝⅞-]+)?\s*"
    r"(?:(?:fl\.?\s*oz|cups?|tablespoons?|tbsps?|teaspoons?|tsps?|ounces?|oz|pounds?|lbs?|"
    r"grams?|g|kg|ml|liters?|l|cans?|jars?|bottles?|bags?|boxes?|packages?|pkgs?|cloves?|"
    r"stalks?|sprigs?|bunches?|heads?|slices?|pieces?|pinch(?:es)?|dash(?:es)?|handfuls?|"
    r"scoops?|ears?|links?|strips?|fillets?|clusters?|sticks?|ribs?|bulbs?|"
    r"small|medium|large|extra[- ]?large|heaping|packed|rounded|recipe|of|and)\.?\s+)*",
    re.IGNORECASE,
)

_ING_PREP_WORDS_RE = re.compile(
    r"\b(?:"
    r"finely|roughly|coarsely|thinly|thickly|freshly|lightly|loosely|tightly|well|"
    r"chopped|minced|sliced|grated|shredded|ground|mashed|peeled|seeded|pitted|"
    r"deseeded|cored|halved|quartered|cubed|trimmed|rinsed|drained|patted\s+dry|thawed|"
    r"melted|softened|beaten|whisked|sifted|toasted|roasted|cooked|blanched|steamed|boiled|"
    r"divided|optional|to\s+taste|for\s+garnish|for\s+serving|as\s+needed|or\s+more|or\s+less|"
    r"room\s+temperature|boneless|skinless|skin[- ]?on|bone[- ]?in|cut\s+into.*$|"
    r"fresh|ripe|raw|uncooked|cold|warm|hot|boiling|chilled|plain|pure|real|good\s+quality|"
    r"lean|extra[- ]?lean|low[- ]?sodium|reduced[- ]?sodium|no[- ]?salt[- ]?added|"
    r"unsweetened|organic|full[- ]?fat|canned|dried|packed|about|approx\.?|approximately|"
    r"plus\s+more.*$"
    r")\b",
    re.IGNORECASE,
)

_ING_SYNONYM_MAP: dict[str, str] = {
    "garlic cloves": "garlic",
    "garlic clove": "garlic",
    "cloves garlic": "garlic",
    "clove garlic": "garlic",
    "celery ribs": "celery",
    "celery rib": "celery",
    "celery stalks": "celery",
    "celery stalk": "celery",
    "scallions": "green onion",
    "scallion": "green onion",
    "green onions": "green onion",
    "garbanzo beans": "chickpeas",
    "garbanzo bean": "chickpeas",
    "cacao powder": "cocoa powder",
    "rolled oats": "old fashioned oats",
    "old-fashioned oats": "old fashioned oats",
    "oats": "old fashioned oats",
    "extra-virgin olive oil": "extra virgin olive oil",
    "evoo": "extra virgin olive oil",
    "olive oil": "extra virgin olive oil",
    "red pepper flakes": "crushed red pepper flakes",
    "red chili flakes": "crushed red pepper flakes",
    "tamari": "tamari soy sauce",
    "soy sauce": "tamari soy sauce",
    "gluten-free tamari": "tamari soy sauce",
    "gluten-free soy sauce": "tamari soy sauce",
    "mini chocolate chips": "semi-sweet chocolate baking chips",
    "chocolate chips": "semi-sweet chocolate baking chips",
    "dark chocolate chips": "semi-sweet chocolate baking chips",
    "kosher salt and black pepper": "kosher salt",
    "kosher salt and ground black pepper": "kosher salt",
    "salt and pepper": "kosher salt",
    "salt and black pepper": "kosher salt",
    "salt and ground black pepper": "kosher salt",
    "salt": "kosher salt",
    "table salt": "kosher salt",
    "butter or ghee": "unsalted butter",
    "whole milk": "milk",
    "english cucumber": "cucumber",
    "thyme leaves": "thyme",
    "egg yolks": "eggs",
    "egg yolk": "eggs",
    "red pepper": "red bell pepper",
    "red peppers": "red bell pepper",
    "honey or maple syrup": "maple syrup",
    "maple syrup or honey": "maple syrup",
    "baby spinach": "baby spinach",
    "spinach": "baby spinach",
    "parsley": "italian parsley",
    "flat-leaf parsley": "italian parsley",
    "cilantro leaves": "cilantro",
    "mint leaves": "mint",
    "basil leaves": "basil",
    "dill weed": "dill",
    "parmesan": "parmesan cheese",
    "mozzarella": "mozzarella cheese",
    "feta": "feta cheese",
    "cheddar": "cheddar cheese",
    "yogurt": "plain greek yogurt",
    "greek yogurt": "plain greek yogurt",
    "heavy whipping cream": "heavy cream",
    "whipping cream": "heavy cream",
    "mayo": "mayonnaise",
    "acv": "apple cider vinegar",
    "corn starch": "cornstarch",
    "white sugar": "granulated sugar",
    "sugar": "granulated sugar",
    "pumpkin puree": "canned pumpkin puree",
    "pumpkin": "canned pumpkin puree",
    "jalapeno": "jalapeno pepper",
    "jalapenos": "jalapeno pepper",
    "yellow onions": "yellow onion",
    "onion": "yellow onion",
    "onions": "yellow onion",
    "red onions": "red onion",
    "sweet potatoes": "sweet potato",
    "russet potato": "russet potatoes",
    "potato": "russet potatoes",
    "potatoes": "russet potatoes",
    "tomatoes": "roma tomato",
    "tomato": "roma tomato",
    "pecan halves": "pecans",
    "walnut halves": "walnuts",
    "cashew": "cashews",
    "almond": "sliced almonds",
    "almonds": "sliced almonds",
    "shredded coconut": "shredded coconut flakes",
    "coconut flakes": "shredded coconut flakes",
    "coconut": "shredded coconut flakes",
    "dates": "medjool dates",
    "butter": "unsalted butter",
    "chicken": "chicken breast",
    "ground black pepper": "black pepper",
    "pepper": "black pepper",
    "cinnamon": "ground cinnamon",
    "cumin": "ground cumin",
}

_SKIP_WALMART_INGREDIENTS: frozenset[str] = frozenset({
    "water",
    "tap water",
    "cold water",
    "warm water",
    "hot water",
    "boiling water",
    "filtered water",
    "ice",
    "ice cube",
    "ice cubes",
    "crushed ice",
    "sauce",
    "herbs",
    "spices",
    "seasoning",
    "garnish",
})

_STOP_TOKENS: frozenset[str] = frozenset({
    "a", "an", "and", "or", "of", "the", "in", "with", "for", "to", "from", "into", "on", "at",
    "no", "added", "style", "flavor", "brand", "size", "piece", "pieces", "pack", "count",
})

_SINGULAR_MAP: dict[str, str] = {
    "tomatoes": "tomato",
    "potatoes": "potato",
    "berries": "berry",
    "strawberries": "strawberry",
    "blueberries": "blueberry",
    "blackberries": "blackberry",
    "raspberries": "raspberry",
    "cherries": "cherry",
    "cranberries": "cranberry",
    "anchovies": "anchovy",
    "leaves": "leaf",
    "halves": "half",
    "loaves": "loaf",
    "cloves": "clove",
    "onions": "onion",
    "scallions": "scallion",
    "shallots": "shallot",
    "carrots": "carrot",
    "peppers": "pepper",
    "jalapenos": "jalapeno",
    "lemons": "lemon",
    "limes": "lime",
    "oranges": "orange",
    "apples": "apple",
    "bananas": "banana",
    "avocados": "avocado",
    "cucumbers": "cucumber",
    "mushrooms": "mushroom",
    "eggs": "egg",
    "beans": "bean",
    "peas": "pea",
    "chickpeas": "chickpea",
    "oats": "oat",
    "seeds": "seed",
    "nuts": "nut",
    "almonds": "almond",
    "walnuts": "walnut",
    "pecans": "pecan",
    "cashews": "cashew",
    "pistachios": "pistachio",
    "peanuts": "peanut",
    "tortillas": "tortilla",
    "noodles": "noodle",
    "breasts": "breast",
    "thighs": "thigh",
    "fillets": "fillet",
    "chops": "chop",
    "sausages": "sausage",
    "florets": "floret",
    "olives": "olive",
    "pickles": "pickle",
    "dates": "date",
    "raisins": "raisin",
    "figs": "fig",
    "peaches": "peach",
    "pears": "pear",
    "plums": "plum",
    "grapes": "grape",
    "chips": "chip",
    "crackers": "cracker",
    "crumbs": "crumb",
    "herbs": "herb",
    "spices": "spice",
    "lentils": "lentil",
    "chives": "chive",
}

_CONFLICT_PAIRS: tuple[tuple[frozenset[str], frozenset[str]], ...] = (
    # "black pepper" must not match bell pepper, pepperoni, pepper jack, jalapeno, cayenne, chili, crushed red pepper
    (frozenset({"black", "pepper"}), frozenset({"bell", "pepperoni", "jack", "jalapeno", "cayenne", "chili", "red", "crushed", "flake", "shaker"})),
    (frozenset({"pepper"}), frozenset({"pepperoni", "jack", "shaker"})),
    # "salt" alone must not match salted butter/nuts/caramel/broth/shaker
    (frozenset({"salt"}), frozenset({"butter", "almond", "peanut", "cashew", "caramel", "broth", "stock", "cracker", "chip", "pretzel", "pork", "beef", "chicken", "bean", "shaker", "softener", "pellet"})),
    # "milk" alone must not match coconut/almond/oat/soy milk, buttermilk, or chocolate
    (frozenset({"milk"}), frozenset({"almond", "coconut", "oat", "soy", "chocolate", "buttermilk", "condensed", "evaporated"})),
    # "butter" alone must not match peanut/almond/apple/sunflower butter, buttermilk, or lettuce
    (frozenset({"butter"}), frozenset({"peanut", "almond", "cashew", "sunflower", "apple", "pumpkin", "cocoa", "buttermilk", "cookie", "cracker", "lettuce", "believe", "spread"})),
    # "oil" must not match veggie straws, tuna in oil, scented oil, or a different oil type
    (frozenset({"oil"}), frozenset({"straw", "veggie", "tuna", "sardine", "warmer", "scented", "meal", "pad", "thai"})),
    (frozenset({"olive", "oil"}), frozenset({"coconut", "sesame", "avocado", "vegetable", "canola", "peanut"})),
    (frozenset({"avocado", "oil"}), frozenset({"olive", "coconut", "sesame", "vegetable", "canola", "peanut"})),
    (frozenset({"coconut", "oil"}), frozenset({"olive", "sesame", "avocado", "vegetable", "canola", "milk", "flour", "sugar", "flake"})),
    (frozenset({"sesame", "oil"}), frozenset({"olive", "coconut", "avocado", "vegetable", "canola"})),
    # "honey" alone must not match honey wheat bread, honey jerky, honey mustard, sandwiches
    (frozenset({"honey"}), frozenset({"bread", "wheat", "jerky", "habanero", "mustard", "cereal", "sandwich", "uncrustable", "ham"})),
    # "almond" alone must not match almond milk, almond butter, almond flour, yogurt
    (frozenset({"almond"}), frozenset({"milk", "butter", "flour", "coco", "flip", "yogurt", "snack", "cheese"})),
    # "peanut" / "peanut butter" must not match sandwiches, cookies, candy
    (frozenset({"peanut"}), frozenset({"sandwich", "sandwiche", "uncrustable", "cookie", "cooky", "cracker", "candy", "bar"})),
    # "lemon" / "lime" / "orange" fruit must not match drinks, teas, juice, ice, soda, zest
    (frozenset({"lemon"}), frozenset({"tea", "snapple", "drink", "soda", "sherbet", "italian", "ice", "juice", "pepper", "alani"})),
    (frozenset({"lime"}), frozenset({"tea", "drink", "soda", "sherbet", "ice", "juice", "tortilla", "chip"})),
    (frozenset({"orange"}), frozenset({"tea", "drink", "soda", "sherbet", "alani", "kiss", "juice", "ice"})),
    # "basil" must not match pesto or pasta sauce
    (frozenset({"basil"}), frozenset({"pesto", "pasta", "sauce", "tomato"})),
    # "vanilla" must not match almond milk, yogurt, coffee, creamer, soda
    (frozenset({"vanilla"}), frozenset({"milk", "almond", "yogurt", "coffee", "creamer", "dip", "soda", "coca", "ice", "iced", "berry"})),
    # "tomato" (fresh or diced/crushed) must not match pasta sauce, soup, ketchup, salsa, paste, sauce
    (frozenset({"tomato"}), frozenset({"soup", "ketchup", "salsa", "pasta", "sauce", "paste", "basil"})),
    (frozenset({"tomato", "sauce"}), frozenset({"pasta", "basil", "garlic", "spaghetti", "meat", "lasagna"})),
    # "potato" must not match mashed potatoes, chips, soup, sweet potato
    (frozenset({"potato"}), frozenset({"mashed", "chip", "soup", "loaded", "baked", "sweet"})),
    # "chicken" / "beef" must not match broth, stock, seasoning, soup, bowls, pasta
    (frozenset({"chicken"}), frozenset({"broth", "stock", "soup", "nugget", "ramen", "bouillon", "salad", "pot", "seasoning", "rotisserie", "bowl", "pasta", "rigatoni", "pad", "thai", "noodle", "poultry"})),
    (frozenset({"beef"}), frozenset({"broth", "stock", "soup", "jerky", "bouillon", "ramen", "roast", "pot"})),
    # "rice" must not match soup, pudding, cakes, crisps, pasta, bowls
    (frozenset({"rice"}), frozenset({"soup", "pudding", "cake", "crisp", "cracker", "snack", "elbow", "pasta", "bowl", "chicken", "vinegar"})),
    # "garlic" / "onion" fresh must not match powder, pasta sauce, soup
    (frozenset({"garlic"}), frozenset({"powder", "pasta", "sauce", "bread", "toast"})),
    (frozenset({"onion"}), frozenset({"powder", "soup", "dip", "ring", "green"})),
    # "cinnamon" must not match bread, cereal, tea
    (frozenset({"cinnamon"}), frozenset({"bread", "raisin", "cereal", "chex", "tea", "apple"})),
    # "cheese" must not match cream cheese (unless requested), dips, puffs, crackers, pizza, sandwiches, snack packs
    (frozenset({"cheese"}), frozenset({"cream", "dip", "queso", "ball", "cheeseball", "puff", "cracker", "snack", "stick", "sandwich", "pizza", "toast", "shell", "taco", "lunchable", "plate", "nacho"})),
    # "apple" fruit must not match apple cider vinegar or apple crisps
    (frozenset({"apple"}), frozenset({"vinegar", "cider", "crisp", "tea", "juice"})),
    # "wine" must not match wine vinegar
    (frozenset({"wine"}), frozenset({"vinegar"})),
    # "red pepper" / "red bell pepper" must not match crushed red pepper flakes
    (frozenset({"red", "pepper"}), frozenset({"crushed", "flake", "cayenne"})),
    # "sour cream" must not match mashed potatoes or dips
    (frozenset({"sour", "cream"}), frozenset({"potato", "mashed", "chip", "dip", "chive"})),
    # Berries must not match yogurt, waffles, pancakes, ice, seltzer
    (frozenset({"berry"}), frozenset({"yogurt", "waffle", "pancake", "ice", "italian", "seltzer", "sparkling", "water"})),
    (frozenset({"strawberry"}), frozenset({"yogurt", "waffle", "pancake", "ice", "italian", "seltzer", "sparkling", "water"})),
    (frozenset({"blueberry"}), frozenset({"yogurt", "waffle", "pancake", "ice", "italian", "seltzer", "sparkling", "water"})),
    (frozenset({"raspberry"}), frozenset({"yogurt", "waffle", "pancake", "ice", "italian", "seltzer", "sparkling", "water"})),
    # "carrot" / "broccoli" must not match snack trays or soup
    (frozenset({"carrot"}), frozenset({"snack", "tray", "almond", "cheese", "cake", "soup"})),
    (frozenset({"broccoli"}), frozenset({"snack", "tray", "almond", "cheese", "soup"})),
    # "coconut" must distinguish milk vs oil vs flour vs sugar vs shredded flakes
    (frozenset({"coconut"}), frozenset({"ice", "bar", "milk", "oil", "flour", "sugar"})),
    # "bacon" must not match pizza
    (frozenset({"bacon"}), frozenset({"pizza", "crust", "soup"})),
    # "bean" must not match prepared bowls
    (frozenset({"bean"}), frozenset({"bowl", "chicken", "mediterranean"})),
    # "vinegar" subtypes must not cross-match
    (frozenset({"apple", "cider", "vinegar"}), frozenset({"balsamic", "rice", "wine"})),
    (frozenset({"balsamic", "vinegar"}), frozenset({"apple", "cider", "rice", "wine"})),
    (frozenset({"white", "wine", "vinegar"}), frozenset({"apple", "cider", "balsamic", "rice", "red"})),
    (frozenset({"rice", "vinegar"}), frozenset({"apple", "cider", "balsamic", "wine"})),
    # "paprika" vs "smoked paprika"
    (frozenset({"paprika"}), frozenset({"smoked"})),
    # "ginger" fresh vs ground? Actually Fresh Ginger Root matches "ginger" and "fresh ginger"
    (frozenset({"sugar"}), frozenset({"brown", "coconut", "powdered", "confectioner"})),
    (frozenset({"brown", "sugar"}), frozenset({"granulated", "white", "coconut"})),
    (frozenset({"baking", "soda"}), frozenset({"powder"})),
    (frozenset({"baking", "powder"}), frozenset({"soda"})),
    (frozenset({"yogurt"}), frozenset({"berry", "mixed", "almond", "coco", "flip"})),
)


def _singularize_token(tok: str) -> str:
    """Singularize a lowercase food token using an explicit irregular map plus safe suffix rules.

    Args:
        tok: Lowercase alphanumeric token.

    Returns:
        Singularized token string (preserving words ending in ``ss``, ``us``, ``is``).
    """
    if tok in _SINGULAR_MAP:
        return _SINGULAR_MAP[tok]
    if len(tok) > 4 and tok.endswith("ies"):
        return tok[:-3] + "y"
    if len(tok) > 4 and tok.endswith("s") and not tok.endswith(("ss", "us", "is")):
        return tok[:-1]
    return tok


def _tokenize_food_text(text: str) -> list[str]:
    """Tokenize food or Walmart product text into deduplicated, stop-word-filtered singular tokens.

    Args:
        text: Raw or pre-cleaned ingredient or product title string.

    Returns:
        Order-preserving list of lowercase singular tokens (length >= 2, non-numeric,
        excluding ``_STOP_TOKENS``).
    """
    cleaned = re.sub(r"[^a-z0-9\s]+", " ", str(text or "").lower())
    out: list[str] = []
    for raw in cleaned.split():
        if len(raw) < 2 or raw.isdigit():
            continue
        if raw in _STOP_TOKENS:
            continue
        tok = _singularize_token(raw)
        if tok not in _STOP_TOKENS and tok not in out:
            out.append(tok)
    return out


def normalize_ingredient_for_walmart(raw_name: Any) -> str:
    """Normalize a recipe ingredient string into a clean grocery matching key.

    Strips HTML entities, parentheticals, trailing comma prep notes, leading quantities
    and units, and generic prep adjectives while shielding meaningful product forms
    (e.g., ``ground beef``, ``diced tomatoes``, ``crushed red pepper``) via temporary
    sentinels, then maps common culinary aliases through ``_ING_SYNONYM_MAP``.

    Args:
        raw_name: Raw recipe ingredient text or food name.

    Returns:
        Canonical lowercase grocery key string, or ``""`` when blank.
    """
    s = html.unescape(str(raw_name or "")).strip()
    if not s:
        return ""
    # Strip parenthetical notes like "(about 3 tbsp)" or "(optional)"
    s = re.sub(r"\([^)]*\)", " ", s)
    # Strip trailing comma prep clauses like ", finely diced"
    if "," in s:
        head, _ = s.split(",", 1)
        if len(head.strip()) >= 3:
            s = head
    s = _ING_LEAD_QTY_RE.sub("", s).strip()
    # Shield meaningful food forms ("ground beef/spices", "diced/crushed tomatoes", "crushed red pepper")
    # with temporary sentinels so _ING_PREP_WORDS_RE doesn't strip them as generic prep adjectives.
    keep_ground = bool(re.search(r"\bground\s+(?:beef|turkey|pork|chicken|lamb|cumin|cinnamon|ginger|cloves?|nutmeg|coriander|turmeric|mustard|flax|pepper|black\s+pepper)\b", s, re.IGNORECASE))
    keep_tomato_form = bool(re.search(r"\b(?:diced|crushed|stewed|whole)\s+tomato(?:es)?\b", s, re.IGNORECASE))
    keep_crushed_pepper = bool(re.search(r"\bcrushed\s+red\s+pepper\b", s, re.IGNORECASE))
    if keep_ground:
        s = re.sub(r"\bground\b", "__GROUND__", s, flags=re.IGNORECASE)
    if keep_tomato_form:
        s = re.sub(r"\b(diced|crushed)\b", r"__TF_\1__", s, flags=re.IGNORECASE)
    if keep_crushed_pepper:
        s = re.sub(r"\bcrushed\b", "__CRUSHED__", s, flags=re.IGNORECASE)
    s = _ING_PREP_WORDS_RE.sub(" ", s)
    if keep_ground:
        s = s.replace("__GROUND__", "ground")
    if keep_tomato_form:
        s = re.sub(r"__TF_(diced|crushed)__", r"\1", s, flags=re.IGNORECASE)
    if keep_crushed_pepper:
        s = s.replace("__CRUSHED__", "crushed")
    # Strip leftover "diced" / "crushed" when NOT qualifying tomatoes or crushed red pepper
    if not keep_tomato_form and not keep_crushed_pepper:
        s = re.sub(r"\b(?:diced|crushed)\b", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"[^a-zA-Z0-9%\s&'-]+", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" -'").lower()
    # Strip leftover leading filler words after prep removal (e.g. "of romaine lettuce", "bunch cilantro")
    s = re.sub(r"^(?:of|and|or|the|a|an|for|with|recipe|bunch|head|sprig|sprigs)\s+", "", s).strip()
    if s in _ING_SYNONYM_MAP:
        return _ING_SYNONYM_MAP[s]
    return s


def is_skip_walmart_ingredient(norm_name: str) -> bool:
    """Return True for non-purchasable pantry/tap items (water, ice, generic garnish) skipped from Walmart carts.

    Args:
        norm_name: Normalized ingredient key from ``normalize_ingredient_for_walmart``.

    Returns:
        ``True`` if empty or in ``_SKIP_WALMART_INGREDIENTS``, else ``False``.
    """
    s = str(norm_name or "").strip().lower()
    if not s:
        return True
    return s in _SKIP_WALMART_INGREDIENTS


def is_edible_walmart_candidate(entry: dict[str, Any]) -> bool:
    """Return True if a Shopping Hub catalog entry is a valid edible Walmart product with ``us_item_id``.

    Filters out non-food aisles (``_NON_FOOD_AISLES``) and household/personal-care items
    matching ``_NON_FOOD_PRODUCT_RE`` (such as water-softener salt or aluminum foil).

    Args:
        entry: Raw Shopping Hub purchase-history item dict.

    Returns:
        ``True`` if eligible for recipe ingredient alignment, else ``False``.
    """
    if not isinstance(entry, dict):
        return False
    uid = re.sub(r"\D+", "", str(entry.get("us_item_id") or entry.get("usItemId") or ""))
    if not (5 <= len(uid) <= 15):
        return False
    aisle = str(entry.get("aisle") or "").strip().lower()
    if aisle in _NON_FOOD_AISLES:
        return False
    name = html.unescape(str(entry.get("name") or "")).strip()
    if not name:
        return False
    if _NON_FOOD_PRODUCT_RE.search(name):
        return False
    return True


def _build_catalog_entry(raw: dict[str, Any], *, source: str = "catalog") -> dict[str, Any] | None:
    """Convert a single edible Walmart item dict into a pre-tokenized catalog candidate.

    Strips brand prefixes, negative claims (e.g., ``"No Salt Added"``), marketing filler,
    and pack-size quantities before tokenizing ``core_text``/``tokens``, while retaining
    unstripped ``raw_tokens`` for conflict-pair safety checks.

    Args:
        raw: Raw Shopping Hub history item or verified staple dict.
        source: Origin label (``"catalog"`` for household history or ``"staple"`` for curated staples).

    Returns:
        Pre-tokenized candidate dict with keys ``us_item_id``, ``name``, ``brand``, ``aisle``,
        ``price``, ``image_url``, ``is_staple``, ``count``, ``is_gf``, ``is_ready_trap``,
        ``is_chip_trap``, ``is_snack_trap``, ``source``, ``core_text``, ``tokens``,
        ``raw_tokens``, and ``product_url``; or ``None`` if invalid/empty.
    """
    uid = re.sub(r"\D+", "", str(raw.get("us_item_id") or raw.get("usItemId") or ""))
    if not (5 <= len(uid) <= 15):
        return None

    name = re.sub(r"\s+", " ", html.unescape(str(raw.get("name") or "")).replace("\xa0", " ")).strip()
    brand = str(raw.get("brand") or "").strip()
    # Extract Walmart-specific price from store_prices when present, falling back to top-level price
    sp = raw.get("store_prices") if isinstance(raw.get("store_prices"), dict) else {}
    wm_sp = sp.get("walmart")
    wm_price_raw = (wm_sp.get("price") if isinstance(wm_sp, dict) else wm_sp) or raw.get("price")
    try:
        wm_price = round(float(wm_price_raw), 2) if wm_price_raw and float(wm_price_raw) > 0 else None
    except (TypeError, ValueError):
        wm_price = None

    # Strip brand prefix & negative claims ("No Salt Added", "Gluten Free") for accurate matching
    core_str = name
    if brand and len(brand) >= 2:
        core_str = re.sub(rf"\b{re.escape(brand)}\b", " ", core_str, flags=re.IGNORECASE)
    core_str = _WM_TITLE_STRIP_RE.sub(" ", core_str)
    core_str = re.sub(r"\b\d+(?:\.\d+)?\s*(?:%|oz|lb|lbs|fl|ct|pk|g|kg|ml|l|in|ft)\b", " ", core_str, flags=re.IGNORECASE)
    core_str = re.sub(r"\s+", " ", core_str).strip()

    tokens = _tokenize_food_text(core_str)
    if not tokens:
        tokens = _tokenize_food_text(name)
    if not tokens:
        return None

    # Precompute gluten-free status and ready-meal/snack trap flags for fast matching
    claims = [str(c).lower() for c in (raw.get("nutrient_claims") or [])]
    is_gf = bool(raw.get("is_gf")) or any("gluten" in c for c in claims) or bool(re.search(r"\bgluten[- ]?free\b", name, re.IGNORECASE))
    is_ready_trap = bool(_READY_MEAL_TRAP_RE.search(name))
    is_chip_trap = bool(_CHIP_SNACK_RE.search(name))

    return {
        "us_item_id": uid,
        "name": name,
        "brand": brand,
        "aisle": str(raw.get("aisle") or "other").strip().lower(),
        "price": wm_price,
        "image_url": str(raw.get("image_url") or "").strip(),
        "is_staple": bool(raw.get("is_staple")),
        "count": int(raw.get("count") or 0),
        "is_gf": is_gf,
        "is_ready_trap": is_ready_trap,
        "is_chip_trap": is_chip_trap,
        "is_snack_trap": is_ready_trap or is_chip_trap,
        "source": source,
        "core_text": " ".join(tokens),
        "tokens": frozenset(tokens),
        "raw_tokens": frozenset(_tokenize_food_text(name)),
        "product_url": f"https://www.walmart.com/ip/{url_quote(uid, safe='')}",
    }


def build_walmart_catalog_index(
    history_map: dict[str, Any],
    *,
    include_staples: bool = False,
) -> list[dict[str, Any]]:
    """Build a deduplicated, pre-tokenized list of edible Walmart products for ingredient alignment.

    Household Shopping Hub history entries are indexed first (``source="catalog"``) and
    take deduplication precedence by ``us_item_id`` over optional ``WALMART_GROCERY_STAPLES``
    entries (``source="staple"``).

    Args:
        history_map: Mapping of item keys to Shopping Hub history item dicts.
        include_staples: When ``True``, append curated ``WALMART_GROCERY_STAPLES`` items not
            already present in ``history_map``.

    Returns:
        List of pre-tokenized catalog candidate dicts from ``_build_catalog_entry``.
    """
    catalog: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    # Pass 1: household Shopping Hub catalog items (higher priority than generic staples)
    if isinstance(history_map, dict):
        for _key, raw in history_map.items():
            if not is_edible_walmart_candidate(raw):
                continue
            uid = re.sub(r"\D+", "", str(raw.get("us_item_id") or raw.get("usItemId") or ""))
            if uid in seen_ids:
                continue
            entry = _build_catalog_entry(raw, source="catalog")
            if entry is not None:
                seen_ids.add(uid)
                catalog.append(entry)

    # Pass 2: optional curated Walmart grocery staples for items not yet purchased in history
    if include_staples:
        for raw_st in WALMART_GROCERY_STAPLES:
            uid = re.sub(r"\D+", "", str(raw_st.get("us_item_id") or ""))
            if not uid or uid in seen_ids:
                continue
            entry = _build_catalog_entry(raw_st, source="staple")
            if entry is not None:
                seen_ids.add(uid)
                catalog.append(entry)

    return catalog


def build_walmart_cart_url(entries: list[dict[str, Any]]) -> str:
    """Build a canonical Walmart Express Cart deep link from item entries.

    Encodes each entry's numeric ``us_item_id`` (with ``|<qty>`` suffix when ``qty > 1``,
    clamped to ``1..99``) into ``https://www.walmart.com/sc/cart/addToCart?items=...``.

    Args:
        entries: List of dicts containing ``us_item_id`` (or ``usItemId``) and optional ``qty``.

    Returns:
        Walmart Express Cart URL string, or ``""`` if no valid item IDs were supplied.
    """
    parts: list[str] = []
    for e in entries:
        if not isinstance(e, dict):
            continue
        uid = re.sub(r"\D+", "", str(e.get("us_item_id") or e.get("usItemId") or ""))
        if not uid:
            continue
        # Clamp quantity safely to Walmart's 1..99 cart bounds
        try:
            q = max(1, min(99, int(e.get("qty") or 1)))
        except (TypeError, ValueError):
            q = 1
        enc = url_quote(uid, safe="")
        parts.append(f"{enc}|{q}" if q > 1 else enc)
    return f"https://www.walmart.com/sc/cart/addToCart?items={','.join(parts)}" if parts else ""


def estimate_walmart_purchase_qty(ing_qty: Any, wm_product_name: str = "") -> int:
    """Estimate integer Walmart package quantity from a recipe ingredient quantity string.

    Maps small culinary measures (tsp/tbsp/cup/clove/pinch) to ``1`` package, rounds up
    explicit container counts (cans/jars/bags/boxes, capped at 12), and scales pound
    quantities only when ``wm_product_name`` explicitly denotes a ``1 lb`` pack (capped at 10).

    Args:
        ing_qty: Parsed ingredient quantity string (e.g. ``"2 cans"``, ``"1.5 lbs"``).
        wm_product_name: Matched Walmart product title for pack-weight inspection.

    Returns:
        Positive integer package count (at least ``1``).
    """
    s = str(ing_qty or "").strip().lower()
    if not s:
        return 1
    m_num = re.match(r"^(\d+(?:\.\d+)?)", s)
    if not m_num:
        return 1
    try:
        val = float(m_num.group(1))
    except ValueError:
        return 1
    if val <= 1.0:
        return 1
    unit = s[m_num.end():].strip()
    # Small culinary measures (tsp, tbsp, cup, clove, pinch, oz of spice) -> buy 1 package
    if re.search(r"\b(?:tsp|teaspoon|tbsp|tablespoon|pinch|dash|clove|sprig|slice|stalk|leaf|leaves|cup)\b", unit):
        return 1
    # Explicit cans/bags/jars/bottles/packages -> round up count (capped reasonably)
    if re.search(r"\b(?:can|cans|jar|jars|bag|bags|box|boxes|bottle|bottles|pkg|package|packages|carton)\b", unit):
        return max(1, min(12, int(-(-val // 1))))
    # Pounds vs 1 lb Walmart pack
    if re.search(r"\b(?:lb|lbs|pound|pounds)\b", unit):
        if re.search(r"\b1\s*(?:lb|pound)\b", wm_product_name or "", re.IGNORECASE):
            return max(1, min(10, int(-(-val // 1))))
        return 1
    return 1


def match_ingredient_to_walmart(
    raw_name: Any,
    wm_catalog: list[dict[str, Any]],
    *,
    overrides: dict[str, dict[str, Any]] | None = None,
    min_score: float = 0.72,
) -> dict[str, Any] | None:
    """Match a single recipe ingredient to its best Walmart catalog item or persisted override.

    Matching pipeline:
    1. Return ``None`` immediately for empty or skipped items (water/ice/garnish).
    2. Check persisted user ``overrides`` (by normalized key, then token-joined key) and
       return a ``confidence=1.0`` ``match_source="pinned"`` match if present.
    3. Score every ``wm_catalog`` candidate using recall (100% required for 1-2 tokens,
       >= 66% for 3+ tokens), precision, contiguous phrase bonus, ready-meal/chip traps,
       ``_CONFLICT_PAIRS`` checked against unstripped ``raw_tokens``, and household/meat/GF
       tie-breakers.

    Args:
        raw_name: Raw recipe ingredient text or food name.
        wm_catalog: Pre-tokenized Walmart candidate list from ``build_walmart_catalog_index``.
        overrides: Optional persisted user pin map ``{walmart_key: product_dict}``.
        min_score: Minimum composite score required to accept an automatic match.

    Returns:
        Match dict with keys ``us_item_id``, ``name``, ``brand``, ``price``, ``image_url``,
        ``confidence``, ``match_source`` (``"pinned"``, ``"auto"``, or ``"staple"``), and
        ``product_url``; or ``None`` if no candidate meets ``min_score``.
    """
    norm = normalize_ingredient_for_walmart(raw_name)
    if not norm or is_skip_walmart_ingredient(norm):
        return None

    # 1. Check persisted user override first
    if isinstance(overrides, dict):
        ov = overrides.get(norm)
        if not ov:
            # Also try canonical token-sorted key
            tk = " ".join(_tokenize_food_text(norm))
            ov = overrides.get(tk)
        if isinstance(ov, dict) and ov.get("us_item_id"):
            uid = re.sub(r"\D+", "", str(ov.get("us_item_id") or ""))
            if 5 <= len(uid) <= 15:
                return {
                    "us_item_id": uid,
                    "name": str(ov.get("name") or norm).strip(),
                    "brand": str(ov.get("brand") or "").strip(),
                    "price": ov.get("price"),
                    "image_url": str(ov.get("image_url") or "").strip(),
                    "confidence": 1.0,
                    "match_source": "pinned",
                    "product_url": f"https://www.walmart.com/ip/{url_quote(uid, safe='')}",
                }

    if not wm_catalog:
        return None

    ing_tokens = _tokenize_food_text(norm)
    if not ing_tokens:
        return None
    ing_set = frozenset(ing_tokens)
    ing_phrase = " ".join(ing_tokens)
    ing_wants_ready = bool(_READY_MEAL_TRAP_RE.search(norm))
    ing_wants_chip = bool(_CHIP_SNACK_RE.search(norm))

    best_score = 0.0
    best_item: dict[str, Any] | None = None

    for cand in wm_catalog:
        # Skip prepared meals/snacks unless the ingredient explicitly asks for them
        if cand.get("is_ready_trap") and not ing_wants_ready:
            continue
        if cand.get("is_chip_trap") and not ing_wants_chip:
            continue

        c_tokens: frozenset[str] = cand["tokens"]
        overlap = ing_set & c_tokens
        if not overlap:
            continue

        recall = len(overlap) / len(ing_set)
        # Require full recall for 1-2 word ingredients, high recall for 3+ word ingredients
        if len(ing_set) <= 2 and recall < 1.0:
            continue
        if len(ing_set) >= 3 and recall < 0.66:
            continue

        # Enforce conflict guardrails against unstripped raw_tokens so stripped qualifiers (e.g. "almond", "powder") still block false matches
        conflict = False
        for req_set, bad_set in _CONFLICT_PAIRS:
            if req_set.issubset(ing_set) and not (bad_set & ing_set):
                if bad_set & cand["raw_tokens"]:
                    conflict = True
                    break
        if conflict:
            continue

        precision = len(overlap) / max(1, len(c_tokens))
        phrase_hit = ing_phrase in cand["core_text"]

        # Score formula favoring exact core matches and penalizing noisy multi-ingredient packaged items
        score = (0.58 * recall) + (0.34 * precision)
        if phrase_hit:
            score += 0.14
        if len(ing_set) == 1 and len(c_tokens) > 3:
            # Single-word ingredient like "garlic" shouldn't match a 6-word composite product
            score -= 0.14
        # Prefer household's own Shopping Hub purchases over generic staples when both match accurately
        if cand.get("source") == "catalog":
            score += 0.05
        # Prefer fresh meat aisle over shelf-stable canned meat (e.g. Perdue Chicken Breast > Swanson Canned)
        if cand.get("aisle") == "meat":
            score += 0.04
        if cand["is_gf"]:
            score += 0.03
        if cand["is_staple"]:
            score += 0.02
        elif cand["count"] >= 3:
            score += 0.015

        raw_score = round(score, 4)
        if raw_score > best_score:
            best_score = raw_score
            best_item = cand

    if best_item is None or best_score < min_score:
        return None

    return {
        "us_item_id": best_item["us_item_id"],
        "name": best_item["name"],
        "brand": best_item["brand"],
        "price": best_item["price"],
        "image_url": best_item["image_url"],
        "confidence": min(0.99, round(best_score, 3)),
        "match_source": "staple" if best_item.get("source") == "staple" else "auto",
        "product_url": best_item["product_url"],
    }


def align_ingredients_to_walmart(
    ingredients: list[dict[str, Any]],
    wm_catalog: list[dict[str, Any]],
    *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Enrich parsed ingredient dicts with aligned Walmart items and aggregate summary stats.

    Args:
        ingredients: List of parsed ingredient dicts containing ``name``/``raw`` and optional ``qty``.
        wm_catalog: Pre-tokenized Walmart candidate list from ``build_walmart_catalog_index``.
        overrides: Optional persisted user pin map ``{walmart_key: product_dict}``.

    Returns:
        Tuple ``(enriched_ingredients, summary)`` where each enriched dict gains
        ``walmart_key``, ``skip_walmart``, ``walmart``, and ``walmart_qty`` (plus backfilled
        ``price``), and ``summary`` contains ``total``, ``buyable``, ``matched``,
        ``unmatched``, ``skipped``, ``pct``, and ``est_total``.
    """
    enriched: list[dict[str, Any]] = []
    matched_cnt = 0
    unmatched_cnt = 0
    skipped_cnt = 0
    est_total = 0.0

    for ing in ingredients:
        if not isinstance(ing, dict):
            continue
        row = dict(ing)
        raw_name = row.get("name") or row.get("raw") or ""
        norm_key = normalize_ingredient_for_walmart(raw_name)
        row["walmart_key"] = norm_key
        if is_skip_walmart_ingredient(norm_key):
            row["skip_walmart"] = True
            row["walmart"] = None
            row["walmart_qty"] = 0
            skipped_cnt += 1
        else:
            row["skip_walmart"] = False
            wm = match_ingredient_to_walmart(raw_name, wm_catalog, overrides=overrides)
            row["walmart"] = wm
            if wm:
                wqty = estimate_walmart_purchase_qty(row.get("qty"), wm.get("name", ""))
                row["walmart_qty"] = wqty
                matched_cnt += 1
                # Accumulate estimated cart cost and backfill missing unit price on the row
                if wm.get("price"):
                    est_total += float(wm["price"]) * wqty
                if not row.get("price") and wm.get("price"):
                    row["price"] = wm["price"]
            else:
                row["walmart_qty"] = 1
                unmatched_cnt += 1
        enriched.append(row)

    buyable = matched_cnt + unmatched_cnt
    summary = {
        "total": len(enriched),
        "buyable": buyable,
        "matched": matched_cnt,
        "unmatched": unmatched_cnt,
        "skipped": skipped_cnt,
        "pct": round((matched_cnt / buyable) * 100) if buyable > 0 else 0,
        "est_total": round(est_total, 2),
    }
    return enriched, summary


def compute_recipe_walmart_stats(
    ingredient_lines: list[str],
    wm_catalog: list[dict[str, Any]],
    *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> tuple[int, int, int]:
    """Compute Walmart ingredient alignment coverage for a recipe's ``ingredient_lines``.

    Deduplicates normalized ingredient keys per recipe and skips water/ice/garnish entries.

    Args:
        ingredient_lines: List of ingredient text lines from an indexed recipe.
        wm_catalog: Pre-tokenized Walmart catalog list.
        overrides: Optional persisted user override map.

    Returns:
        Tuple ``(matched_count, buyable_count, pct)`` where ``pct`` is an integer ``0..100``.
    """
    matched = 0
    buyable = 0
    seen_keys: set[str] = set()
    for line in ingredient_lines or []:
        nk = normalize_ingredient_for_walmart(line)
        if not nk or is_skip_walmart_ingredient(nk) or nk in seen_keys:
            continue
        seen_keys.add(nk)
        buyable += 1
        if match_ingredient_to_walmart(line, wm_catalog, overrides=overrides) is not None:
            matched += 1
    pct = round((matched / buyable) * 100) if buyable > 0 else 0
    return matched, buyable, pct


# ---------------------------------------------------------------------------
# Walmart URL Parsing, HTML Metadata Extraction & Missing-Item Aggregation
# ---------------------------------------------------------------------------

_WM_IP_SLUG_RE = re.compile(
    r"/ip/(?:(?P<slug>[^/?#]+)/)?(?P<id>\d{5,15})(?:[/?#]|$)",
    re.IGNORECASE,
)
_WM_SLUG_DECIMAL_RE = re.compile(
    r"\b(\d{1,2})\s+(\d{1,2})\s+(oz|fl\s+oz|lb|lbs|g|kg|ml|l|qt|pt|gal|in|ft)\b",
    re.IGNORECASE,
)
_WM_CHALLENGE_RE = re.compile(
    r"robot\s+or\s+human|verify\s+your\s+identity|px-captcha|perimeterx|access\s+denied",
    re.IGNORECASE,
)


def parse_walmart_product_url(raw_input: Any) -> dict[str, str]:
    """Extract ``us_item_id``, canonical ``product_url``, and slug-derived ``slug_name`` from a Walmart link or ID.

    Handles ``/ip/<slug>/<id>``, ``/ip/<id>``, query parameters (``usItemId``/``itemId``/``id``),
    and bare 5-15 digit IDs. Restores hyphen-encoded decimal pack sizes in URL slugs
    (e.g., ``14-5-oz`` -> ``14.5 oz``).

    Args:
        raw_input: Raw Walmart product URL or numeric item ID string.

    Returns:
        Dict with keys ``us_item_id``, ``slug_name``, ``product_url``, and ``raw_url``.
    """
    raw = str(raw_input or "").strip()
    if not raw:
        return {"us_item_id": "", "slug_name": "", "product_url": "", "raw_url": ""}

    uid = ""
    raw_slug = ""
    # Priority 1: canonical /ip/[<slug>/]<id> path pattern
    m = _WM_IP_SLUG_RE.search(raw)
    if m:
        uid = m.group("id") or ""
        raw_slug = m.group("slug") or ""
    else:
        # Also handle query params like ?itemId=123456 or ?usItemId=123456 or plain 5-15 digit ID
        m_q = re.search(r"[?&](?:usItemId|itemId|id)=(\d{5,15})\b", raw, re.IGNORECASE)
        if m_q:
            uid = m_q.group(1)
        else:
            digits = re.sub(r"\D+", "", raw)
            if 5 <= len(digits) <= 15 and digits == raw.strip():
                uid = digits
            elif not raw.startswith(("http://", "https://")) and 5 <= len(digits) <= 15:
                uid = digits

    # Decode human-readable product title hint from the URL slug (skipping generic placeholders)
    slug_name = ""
    if raw_slug and raw_slug.lower() not in ("seort", "product", "item"):
        decoded = url_unquote(raw_slug)
        cleaned = re.sub(r"[-_]+", " ", decoded)
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        # Restore decimal pack sizes encoded as hyphens in Walmart URL slugs (e.g. "14-5-oz" -> "14.5 oz")
        cleaned = _WM_SLUG_DECIMAL_RE.sub(r"\1.\2 \3", cleaned)
        slug_name = cleaned

    if not uid:
        return {"us_item_id": "", "slug_name": slug_name, "product_url": "", "raw_url": raw}

    return {
        "us_item_id": uid,
        "slug_name": slug_name,
        "product_url": f"https://www.walmart.com/ip/{url_quote(uid, safe='')}",
        "raw_url": raw if raw.startswith(("http://", "https://")) else f"https://www.walmart.com/ip/{url_quote(uid, safe='')}",
    }


class _WalmartHtmlParser(HTMLParser):
    """Linear-time HTML parser for Walmart JSON-LD, ``__NEXT_DATA__``, and OpenGraph tags.

    Avoids backtracking regexes over large HTML pages by streaming ``<script>`` bodies
    and ``<meta property="og:*">`` attributes in a single pass.
    """

    def __init__(self) -> None:
        """Initialize parser buffers and extracted metadata attributes.

        Returns:
            ``None``.
        """
        super().__init__(convert_charrefs=False)
        self.ld_json_blocks: list[str] = []
        self.next_data_block: str = ""
        self.og_title: str = ""
        self.og_image: str = ""
        self._script_kind: str = ""
        self._script_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Capture JSON-LD/``__NEXT_DATA__`` script start tags and OpenGraph meta tags.

        Args:
            tag: Lowercase or mixed-case HTML tag name.
            attrs: List of ``(attr_name, attr_value)`` pairs from the start tag.

        Returns:
            ``None``.
        """
        t = tag.lower()
        if t == "script":
            attr_map = {k.lower(): (v or "") for k, v in attrs}
            if attr_map.get("type", "").strip().lower() == "application/ld+json":
                self._script_kind = "ld"
                self._script_buf = []
            elif attr_map.get("id", "").strip() == "__NEXT_DATA__":
                self._script_kind = "next"
                self._script_buf = []
        elif t == "meta":
            attr_map = {k.lower(): (v or "") for k, v in attrs}
            prop = attr_map.get("property", "").strip().lower()
            content = attr_map.get("content", "").strip()
            if prop == "og:title" and content and not self.og_title:
                self.og_title = content
            elif prop == "og:image" and content and not self.og_image:
                self.og_image = content

    def handle_endtag(self, tag: str) -> None:
        """Flush buffered script text when closing a tracked ``<script>`` block.

        Args:
            tag: Closing HTML tag name.

        Returns:
            ``None``.
        """
        if tag.lower() == "script" and self._script_kind:
            raw = "".join(self._script_buf)
            if self._script_kind == "ld":
                self.ld_json_blocks.append(raw)
            elif self._script_kind == "next" and not self.next_data_block:
                self.next_data_block = raw
            self._script_kind = ""
            self._script_buf = []

    def handle_data(self, data: str) -> None:
        """Accumulate text chunks while inside a tracked JSON-LD or ``__NEXT_DATA__`` script.

        Args:
            data: Raw character data slice emitted by ``HTMLParser``.

        Returns:
            ``None``.
        """
        if self._script_kind:
            self._script_buf.append(data)


def extract_walmart_html_metadata(html_text: Any, us_item_id: str = "") -> dict[str, Any]:
    """Purely extract product ``name``, ``brand``, ``price``, and ``image_url`` from a Walmart HTML page.

    Checks three structured sources in descending fidelity order:
    1. Schema.org ``application/ld+json`` Product blocks.
    2. Next.js ``__NEXT_DATA__`` initial product payload.
    3. OpenGraph ``og:title`` / ``og:image`` fallback tags.

    Returns an empty dict immediately if the page is empty or triggers ``_WM_CHALLENGE_RE``
    (anti-bot / PerimeterX challenge pages).

    Args:
        html_text: Raw HTML document string.
        us_item_id: Optional Walmart item ID echoed back in the returned metadata dict.

    Returns:
        Dict with keys ``us_item_id``, ``name``, ``brand``, ``price``, and ``image_url``,
        or ``{}`` if no valid metadata was extracted.
    """
    text = str(html_text or "")
    if not text or _WM_CHALLENGE_RE.search(text[:6000]):
        return {}

    parser = _WalmartHtmlParser()
    try:
        parser.feed(text)
        parser.close()
    except Exception:
        pass

    name = ""
    brand = ""
    price: float | None = None
    image_url = ""

    # 1. Try JSON-LD Product block
    for raw_ld in parser.ld_json_blocks:
        try:
            data = json.loads(html.unescape(raw_ld.strip()))
        except Exception:
            continue
        objs = data if isinstance(data, list) else [data]
        for obj in objs:
            if not isinstance(obj, dict):
                continue
            otype = str(obj.get("@type") or "").lower()
            if "product" not in otype:
                continue
            if not name and obj.get("name"):
                name = re.sub(r"\s+", " ", html.unescape(str(obj["name"]))).strip()
            if not brand and obj.get("brand"):
                b = obj["brand"]
                brand = str(b.get("name") if isinstance(b, dict) else b or "").strip()
            if not image_url and obj.get("image"):
                im = obj["image"]
                image_url = str(im[0] if isinstance(im, list) and im else im or "").strip()
            offers = obj.get("offers")
            offer_obj = offers[0] if isinstance(offers, list) and offers else offers
            if price is None and isinstance(offer_obj, dict):
                try:
                    p = float(offer_obj.get("price"))
                    if 0 < p < 2000:
                        price = round(p, 2)
                except (TypeError, ValueError):
                    pass

    # 2. Try __NEXT_DATA__ initial product payload if still missing fields
    if (not name or price is None or not image_url) and parser.next_data_block:
        try:
            nd = json.loads(parser.next_data_block.strip())
            prod = (
                (nd.get("props") or {})
                .get("pageProps", {})
                .get("initialData", {})
                .get("data", {})
                .get("product")
            )
            if isinstance(prod, dict):
                if not name and prod.get("name"):
                    name = re.sub(r"\s+", " ", html.unescape(str(prod["name"]))).strip()
                if not brand and prod.get("brand"):
                    brand = str(prod["brand"]).strip()
                if not image_url:
                    im_info = prod.get("imageInfo") or {}
                    image_url = str(im_info.get("thumbnailUrl") or "").strip()
                if price is None:
                    pi = (prod.get("priceInfo") or {}).get("currentPrice") or {}
                    try:
                        p = float(pi.get("price"))
                        if 0 < p < 2000:
                            price = round(p, 2)
                    except (TypeError, ValueError):
                        pass
        except Exception:
            pass

    # 3. OpenGraph meta tag fallback (strip trailing " - Walmart.com" / " | Walmart.com" branding)
    if not name and parser.og_title:
        og_t = html.unescape(parser.og_title).strip()
        if og_t.lower().endswith("walmart.com"):
            prefix = og_t[:-len("walmart.com")].rstrip()
            if prefix.endswith(("-", "|")):
                og_t = prefix[:-1].rstrip()
        if og_t and not _WM_CHALLENGE_RE.search(og_t):
            name = og_t
    if not image_url and parser.og_image:
        image_url = html.unescape(parser.og_image).strip()

    if not any([name, brand, price is not None, image_url]):
        return {}
    return {
        "us_item_id": us_item_id,
        "name": name,
        "brand": brand,
        "price": price,
        "image_url": image_url,
    }


def aggregate_missing_walmart_ingredients(
    recipes: list[dict[str, Any]],
    wm_catalog: list[dict[str, Any]],
    *,
    overrides: dict[str, dict[str, Any]] | None = None,
    q: str = "",
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Aggregate all unmatched Walmart ingredients across the cookbook, sorted by impact.

    Caches per-key matching results across recipes for speed, counts each normalized
    ingredient key once per recipe, tracks the most common raw wording and up to 5 sample
    recipes per missing key, optionally filters by search tokens ``q``, and ranks by
    descending ``recipe_count`` then alphabetical ``walmart_key``.

    Args:
        recipes: List of indexed cookbook recipe dicts containing ``ingredient_lines``.
        wm_catalog: Pre-tokenized Walmart catalog list.
        overrides: Optional persisted user pin map ``{walmart_key: product_dict}``.
        q: Optional whitespace-tokenized search filter over missing keys/samples.

    Returns:
        Tuple ``(missing_items, summary)`` where each item dict contains ``walmart_key``,
        ``recipe_count``, ``sample_raw``, ``sample_recipes``, and ``walmart_search_url``,
        and ``summary`` contains ``recipes_total``, ``unique_missing``, ``filtered_count``,
        ``matched_occurrences``, ``missing_occurrences``, ``overall_pct``, and ``overrides_count``.
    """
    missing_map: dict[str, dict[str, Any]] = {}
    match_cache: dict[str, bool] = {}
    matched_occurrences = 0
    missing_occurrences = 0
    recipes_total = 0

    # Scan every recipe's unique normalized ingredients and bucket unmatched keys
    for rec in recipes or []:
        if not isinstance(rec, dict):
            continue
        lines = rec.get("ingredient_lines") or []
        if not isinstance(lines, list):
            continue
        recipes_total += 1
        rec_name = str(rec.get("name") or rec.get("slug") or "").strip()
        rec_slug = str(rec.get("slug") or "").strip()
        seen_in_rec: set[str] = set()

        for line in lines:
            nk = normalize_ingredient_for_walmart(line)
            if not nk or is_skip_walmart_ingredient(nk) or nk in seen_in_rec:
                continue
            seen_in_rec.add(nk)

            # Memoize catalog matching per normalized key across the cookbook
            if nk not in match_cache:
                match_cache[nk] = match_ingredient_to_walmart(nk, wm_catalog, overrides=overrides) is not None

            if match_cache[nk]:
                matched_occurrences += 1
                continue

            missing_occurrences += 1
            bucket = missing_map.get(nk)
            if bucket is None:
                bucket = {
                    "walmart_key": nk,
                    "recipe_count": 0,
                    "raw_counter": Counter(),
                    "sample_recipes": [],
                }
                missing_map[nk] = bucket
            bucket["recipe_count"] += 1
            raw_clean = re.sub(r"\s+", " ", str(line or "").strip())
            if raw_clean:
                bucket["raw_counter"][raw_clean] += 1
            if rec_name and len(bucket["sample_recipes"]) < 5:
                bucket["sample_recipes"].append({"name": rec_name, "slug": rec_slug})

    # Project buckets into UI rows, apply optional multi-token search filter, and sort by frequency
    q_toks = [t for t in str(q or "").strip().lower().split() if t]
    items: list[dict[str, Any]] = []
    for nk, b in missing_map.items():
        top_raw = b["raw_counter"].most_common(1)[0][0] if b["raw_counter"] else nk
        sample_names = [r["name"] for r in b["sample_recipes"]]
        if q_toks:
            hay = f"{nk} {top_raw} {' '.join(sample_names)}".lower()
            if not all(t in hay for t in q_toks):
                continue
        items.append({
            "walmart_key": nk,
            "recipe_count": b["recipe_count"],
            "sample_raw": top_raw,
            "sample_recipes": b["sample_recipes"],
            "walmart_search_url": f"https://www.walmart.com/search?q={url_quote(nk, safe='')}",
        })

    items.sort(key=lambda x: (-int(x["recipe_count"]), x["walmart_key"]))

    total_occ = matched_occurrences + missing_occurrences
    summary = {
        "recipes_total": recipes_total,
        "unique_missing": len(missing_map),
        "filtered_count": len(items),
        "matched_occurrences": matched_occurrences,
        "missing_occurrences": missing_occurrences,
        "overall_pct": round((matched_occurrences / total_occ) * 100) if total_occ > 0 else 0,
        "overrides_count": len(overrides or {}),
    }
    return items, summary


# ---------------------------------------------------------------------------
# Pre-Import Guard: Bundled Multi-Recipe (WPRM) Detection & Auto-Split
# ---------------------------------------------------------------------------

_WPRM_BASE_GROUP_RE = re.compile(
    r"^(?:basic|base|egg\s+base|base\s+[\w\s]{1,28}\s+recipe|master\s+recipe|starter\s+base)\b",
    re.IGNORECASE,
)

_WPRM_IGNORE_GROUP_RE = re.compile(
    r"^(?:optional(?:\s+(?:toppings?|garnish(?:es)?|add-?ins?|mix-?ins?))?|"
    r"(?:for\s+)?serving|to\s+serve|garnish(?:es)?|equipment|notes?)$",
    re.IGNORECASE,
)

_WPRM_SUBPART_GROUP_RE = re.compile(
    r"^(?:for\s+the\s+|the\s+)?(?:"
    r"sauce|dressing|marinade|glaze|topping|toppings|garnish|garnishes|frosting|icing|filling|crust|dough|batter|"
    r"salad|soup|bowl|broth|stock|vinaigrette|dip|salsa|crema|aioli|mayo|mayonnaise|pesto|chimichurri|tzatziki|"
    r"tahini|gravy|roux|slurry|seasoning|spice\s+mix|spice\s+blend|rub|brine|pickled?\s+\w+|"
    r"chicken|beef|pork|salmon|shrimp|steak|turkey|tofu|meatballs|patties|burgers|tacos|fajitas|rice|noodles|"
    r"pasta|potatoes|veggies|vegetables|roasted\s+veggies|slaw|coleslaw|croutons|breadcrumbs|crumble|streusel|"
    r"compote|caramel|ganache|whipped\s+cream|cream\s+cheese|syrup|reduction|butter|herb\s+butter|garlic\s+butter|"
    r"coating|breading|dredge|egg\s+wash|assembly|dry\s+ingredients|wet\s+ingredients|main\s+ingredients|"
    r"remaining\s+ingredients|other\s+ingredients|for\s+the\s+.*"
    r")s?:?$",
    re.IGNORECASE,
)

_WPRM_MULTI_TITLE_RE = re.compile(
    r"\b(?:\d+\s+(?:ways|flavors|recipes|smoothies|marinades|dressings|ideas|variations)|"
    r"(?:two|three|four|five|six|seven|eight)\s+(?:ways|flavors|recipes|smoothies|marinades|variations)|"
    r"several\s+flavors|flavor\s+variations)\b",
    re.IGNORECASE,
)


def _clean_wprm_html_text(raw: str) -> str:
    """Strip inline HTML tags, WPRM checkbox/bullet prefixes, and extra whitespace from a card line.

    Args:
        raw: Raw inner text accumulated from a WPRM HTML element.

    Returns:
        Cleaned, single-spaced text string with leading checkbox/bullet glyphs removed.
    """
    s = html.unescape(re.sub(r"<[^>]+>", " ", str(raw or "")))
    s = re.sub(r"^[\s\u25a2\u2610\u2611\u2713\u2714\u2022*-]+", "", s)
    return " ".join(s.split()).replace(" ,", ",").strip()


class _WprmHtmlParser(HTMLParser):
    """Linear-time HTML parser for WordPress Recipe Maker (WPRM) multi-variation recipe cards.

    Tracks nested ``<div>`` and ``<li>`` depth inside ``wprm-recipe-ingredient-group`` and
    ``wprm-recipe-instruction-group`` containers so grouped ingredients, grouped steps,
    recipe title, servings, and ``og:image`` are extracted cleanly in a single pass.
    """

    def __init__(self) -> None:
        """Initialize WPRM parser state, output collections, and active element buffers.

        Returns:
            ``None``.
        """
        super().__init__(convert_charrefs=True)
        self.recipe_title: str = ""
        self.image_url: str = ""
        self.servings: int | None = None
        self.ing_groups: list[tuple[str, list[str]]] = []
        self.inst_groups: list[tuple[str, list[str]]] = []

        self._name_tag: str = ""
        self._name_buf: list[str] = []
        self._await_servings: bool = False

        self._group_kind: str = ""
        self._group_div_depth: int = 0
        self._group_title: str = ""
        self._group_items: list[str] = []

        self._gtitle_tag: str = ""
        self._gtitle_buf: list[str] = []

        self._li_depth: int = 0
        self._li_buf: list[str] = []

    def _flush_group(self) -> None:
        """Commit the currently active ingredient or instruction group and reset group state.

        Returns:
            ``None``.
        """
        if self._group_kind and self._group_items:
            entry = (self._group_title, list(self._group_items))
            if self._group_kind == "ing":
                self.ing_groups.append(entry)
            else:
                self.inst_groups.append(entry)
        self._group_kind = ""
        self._group_div_depth = 0
        self._group_title = ""
        self._group_items = []
        self._gtitle_tag = ""
        self._gtitle_buf = []
        self._li_depth = 0
        self._li_buf = []

    def _handle_div_start(self, cls_tokens: set[str]) -> None:
        """Update nested ``<div>`` depth or open a new WPRM ingredient/instruction group.

        Args:
            cls_tokens: Set of lowercase CSS class tokens on the opening ``<div>``.

        Returns:
            ``None``.
        """
        # Track nested <div> depth inside an active WPRM group so we flush only when the outer group container closes
        if self._group_kind:
            self._group_div_depth += 1
        elif "wprm-recipe-ingredient-group" in cls_tokens:
            self._group_kind = "ing"
            self._group_div_depth = 1
            self._group_title = ""
            self._group_items = []
        elif "wprm-recipe-instruction-group" in cls_tokens:
            self._group_kind = "inst"
            self._group_div_depth = 1
            self._group_title = ""
            self._group_items = []

    def _handle_group_child_start(self, tag: str, cls_low: str) -> None:
        """Detect group heading tags (``h3``-``h5``) and ingredient/instruction ``<li>`` items.

        Args:
            tag: Lowercase HTML tag name inside an active WPRM group.
            cls_low: Lowercase ``class`` attribute string for the tag.

        Returns:
            ``None``.
        """
        if tag in ("h3", "h4", "h5") and not self._group_title and not self._gtitle_tag:
            want_cls = (
                "wprm-recipe-ingredient-group-name"
                if self._group_kind == "ing"
                else "wprm-recipe-instruction-group-name"
            )
            if want_cls in cls_low:
                self._gtitle_tag = tag
                self._gtitle_buf = []
            return
        if tag != "li":
            return
        # Track nested <li> depth so inner list items don't prematurely terminate the outer entry
        if self._li_depth > 0:
            self._li_depth += 1
            return
        want_li = "wprm-recipe-ingredient" if self._group_kind == "ing" else "wprm-recipe-instruction"
        if want_li in cls_low:
            self._li_depth = 1
            self._li_buf = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Dispatch WPRM metadata tags, group containers, and inline spacing separators.

        Args:
            tag: HTML tag name encountered by ``HTMLParser``.
            attrs: List of ``(attr_name, attr_value)`` pairs on the tag.

        Returns:
            ``None``.
        """
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        cls_low = attr_map.get("class", "").lower()

        # Insert space boundaries across inline child tags (e.g. <span>amount</span><span>unit</span>)
        if self._name_tag:
            self._name_buf.append(" ")
        if self._gtitle_tag:
            self._gtitle_buf.append(" ")
        if self._li_depth > 0:
            self._li_buf.append(" ")

        if t == "meta":
            if attr_map.get("property", "").strip().lower() == "og:image" and not self.image_url:
                self.image_url = attr_map.get("content", "").strip()
            return

        if t in ("h1", "h2", "h3") and "wprm-recipe-name" in cls_low and not self.recipe_title and not self._name_tag:
            self._name_tag = t
            self._name_buf = []

        if self.servings is None and "wprm-recipe-servings" in cls_low:
            self._await_servings = True

        if t == "div":
            self._handle_div_start(set(cls_low.split()))
        elif self._group_kind:
            self._handle_group_child_start(t, cls_low)

    def handle_endtag(self, tag: str) -> None:
        """Finalize captured titles, list items, and WPRM group containers on closing tags.

        Args:
            tag: Closing HTML tag name.

        Returns:
            ``None``.
        """
        t = tag.lower()
        if self._name_tag and t == self._name_tag:
            self.recipe_title = _clean_wprm_html_text("".join(self._name_buf))
            self._name_tag = ""
            self._name_buf = []
        if self._gtitle_tag and t == self._gtitle_tag:
            self._group_title = _clean_wprm_html_text("".join(self._gtitle_buf))
            self._gtitle_tag = ""
            self._gtitle_buf = []
        if t == "li" and self._li_depth > 0:
            self._li_depth -= 1
            if self._li_depth == 0:
                cleaned = _clean_wprm_html_text("".join(self._li_buf))
                self._li_buf = []
                # Skip footnote lines ("*Note: ...") mistakenly embedded inside ingredient lists
                if cleaned and (self._group_kind != "ing" or not cleaned.lower().startswith("*note:")):
                    self._group_items.append(cleaned)
        if t == "div" and self._group_kind:
            self._group_div_depth -= 1
            if self._group_div_depth <= 0:
                self._flush_group()

    def handle_data(self, data: str) -> None:
        """Capture text slices for servings, recipe title, group title, and active list items.

        Args:
            data: Text content emitted by ``HTMLParser``.

        Returns:
            ``None``.
        """
        if self._await_servings:
            self._await_servings = False
            if self.servings is None:
                m_s = re.match(r"\s*(\d+)", data)
                if m_s:
                    sv = int(m_s.group(1))
                    if 1 <= sv <= 48:
                        self.servings = sv
        if self._name_tag:
            self._name_buf.append(data)
        if self._gtitle_tag:
            self._gtitle_buf.append(data)
        if self._li_depth > 0:
            self._li_buf.append(data)

    def close(self) -> None:
        """Finalize parsing and flush any unclosed WPRM group at end-of-document.

        Returns:
            ``None``.
        """
        super().close()
        if self._group_kind:
            self._flush_group()


def extract_wprm_multi_recipes_from_html(
    html_text: str,
    *,
    page_url: str = "",
    page_title: str = "",
) -> list[dict[str, Any]]:
    """Detect bundled multi-variation WPRM recipe cards and split them into standalone recipe specs.

    Returns an empty list ``[]`` for normal single recipes (including recipes with
    sauce/marinade/topping sub-groups or serving-size variants). Returns a list of ``>= 2``
    standalone recipe dicts only when strong multi-recipe evidence holds:
    - An explicit base group plus ``>= 2`` distinct variation groups, OR
    - A multi-recipe parent title (e.g. ``"3 Ways"``, ``"6 Flavors"``) plus ``>= 2`` variations, OR
    - ``>= 3`` distinct non-subpart variation groups.

    Each emitted variation merges any shared base ingredients and pairs matching
    per-variation instructions (or shared base/default steps) while appending a derived
    parent dish suffix when the variation title is only a flavor label.

    Args:
        html_text: Raw HTML page body containing a WPRM recipe card.
        page_url: Source page URL persisted as ``org_url`` on each split recipe.
        page_title: Fallback page title when ``wprm-recipe-name`` is absent.

    Returns:
        List of ``>= 2`` standalone recipe spec dicts (keys: ``name``, ``description``,
        ``servings``, ``ingredients``, ``instructions``, ``org_url``, ``image_url``), or
        ``[]`` for single recipes or unparseable HTML.
    """
    body = str(html_text or "")
    if not body or "wprm-recipe-ingredient-group" not in body:
        return []

    parser = _WprmHtmlParser()
    try:
        parser.feed(body)
        parser.close()
    except Exception:
        return []

    recipe_title = parser.recipe_title or str(page_title or "").strip()
    image_url = parser.image_url
    servings = parser.servings
    ing_groups = parser.ing_groups
    if len(ing_groups) < 2:
        return []
    inst_groups = parser.inst_groups

    # Partition ingredient groups into shared base ingredients vs distinct recipe variations
    base_ings: list[str] = []
    variations: list[tuple[str, list[str]]] = []
    has_named_base = False
    for g_title, lis in ing_groups:
        tl = g_title.strip()
        if not tl:
            if not base_ings:
                base_ings = list(lis)
            continue
        if _WPRM_IGNORE_GROUP_RE.match(tl):
            continue
        if _WPRM_BASE_GROUP_RE.match(tl):
            base_ings.extend(lis)
            has_named_base = True
            continue
        if _WPRM_SUBPART_GROUP_RE.match(tl):
            continue
        # Reject serving-size duplicates (e.g. "Individual Serving" / "Larger Bowl (4 servings)")
        if re.search(r"\b(?:individual\s+serving|larger\s+bowl|single\s+serving|\d+\s+servings?)\b", tl, re.I):
            continue
        variations.append((tl, lis))

    title_is_multi = bool(_WPRM_MULTI_TITLE_RE.search(recipe_title))
    # Require strong evidence: either an explicit Base + >= 2 distinct variations,
    # OR multi-recipe page title + >= 2 variations, OR >= 3 distinct non-subpart variations
    if not (
        (has_named_base and len(variations) >= 2)
        or (title_is_multi and len(variations) >= 2)
        or len(variations) >= 3
    ):
        return []

    # Match per-variation instructions when available; fall back to shared steps
    base_steps: list[str] = []
    inst_by_key: dict[str, list[str]] = {}
    for g_title, steps in inst_groups:
        tl = g_title.strip()
        if not tl or _WPRM_BASE_GROUP_RE.match(tl):
            base_steps.extend(steps)
        else:
            inst_by_key[tl.lower()] = steps
    if not base_steps and len(inst_groups) == 1:
        base_steps = list(inst_groups[0][1])

    # Derive dish suffix from recipe title if variation titles are short flavor names (e.g. "Blueberry Muffin" -> "Blueberry Muffin Overnight Oats")
    dish_suffix = ""
    if recipe_title:
        cleaned_parent = re.sub(r"\([^)]*\)", "", recipe_title)
        cleaned_parent = re.sub(r"^\s*(?:easy|simple|best|how\s+to\s+make(?:\s+an?)?|\d+)\s+", "", cleaned_parent, flags=re.I)
        cleaned_parent = " ".join(cleaned_parent.split())
        m_multi_tail = re.search(r"[-–—:]\s*\d+\s+(?:ways|flavors|recipes|ideas)\b", cleaned_parent, flags=re.I)
        if m_multi_tail:
            cleaned_parent = cleaned_parent[:m_multi_tail.start()].rstrip()
        cleaned_parent = re.sub(r"\b(?:recipes?|ways|flavors|super\s+easy|that\s+taste\s+amazing)\b", "", cleaned_parent, flags=re.I)
        cleaned_parent = " ".join(cleaned_parent.split()).strip(" -–—:")
        if 3 <= len(cleaned_parent) <= 32:
            dish_suffix = cleaned_parent

    out: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    for v_title, v_ings in variations:
        # Append dish suffix only if the variation name doesn't already share a core noun with the parent dish
        name = v_title.strip()
        if dish_suffix:
            suffix_words = [w.lower() for w in re.findall(r"[a-zA-Z]{4,}", dish_suffix)]
            if suffix_words and not any(w in name.lower() for w in suffix_words):
                name = f"{name} {dish_suffix}"
        nk = name.lower()
        if nk in seen_names:
            continue
        seen_names.add(nk)

        # Pair variation-specific instruction group by substring match when present
        v_steps = list(base_steps)
        vl = v_title.lower()
        for ik, is_list in inst_by_key.items():
            if ik in vl or vl in ik:
                v_steps = list(base_steps) + list(is_list)
                break
        if not v_steps and inst_groups:
            v_steps = list(inst_groups[0][1])

        merged_ings = list(base_ings) + list(v_ings)
        out.append({
            "name": name,
            "description": f"{name} (auto-split from {recipe_title or 'multi-recipe page'}).",
            "servings": servings,
            "ingredients": merged_ings,
            "instructions": v_steps,
            "org_url": str(page_url or "").strip(),
            "image_url": image_url,
        })

    return out if len(out) >= 2 else []



