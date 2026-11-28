"""Pure AI Meal Planner specification parsing, strict filtering & plan hydration helpers.

Strictly stdlib-only (zero Home Assistant, aiohttp, connection, or domain imports)
so all constraint parsing (avoid ingredients/proteins, tool-only rules, max cook time,
diets), candidate stratification, and plan validation remain pure and unit-testable.
"""

from __future__ import annotations

from datetime import date, timedelta
import random
import re
from typing import Any

from .meals_helpers import (
    DIET_TAGS,
    KITCHEN_TOOLS,
    MEAT_PROTEIN_IDS,
    PROTEIN_TYPES,
    recipe_uses_only_on_hand_tools,
)

# ---------------------------------------------------------------------------
# Canonical Slots, Aliases, Ingredient Families & Spec Regexes
# ---------------------------------------------------------------------------

VALID_MEAL_SLOTS: tuple[str, ...] = (
    "breakfast",
    "lunch",
    "dinner",
    "side",
    "snack",
    "dessert",
)

_TOOL_ID_SET: frozenset[str] = frozenset(t["id"] for t in KITCHEN_TOOLS)
_PROTEIN_ID_SET: frozenset[str] = frozenset(p["id"] for p in PROTEIN_TYPES)
_DIET_ID_SET: frozenset[str] = frozenset(d["id"] for d in DIET_TAGS)

_TOOL_ALIASES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("slow_cooker", re.compile(r"\b(?:slow[- ]?cookers?|crock[- ]?pots?)\b", re.IGNORECASE)),
    ("instant_pot", re.compile(r"\b(?:instant[- ]?pots?|pressure[- ]?cookers?)\b", re.IGNORECASE)),
    ("air_fryer", re.compile(r"\b(?:air[- ]?fryers?|air[- ]?fry)\b", re.IGNORECASE)),
    ("food_processor", re.compile(r"\bfood\s+processors?\b", re.IGNORECASE)),
    ("blender", re.compile(r"\b(?:blenders?|vitamix|immersion\s+blender)\b", re.IGNORECASE)),
    ("microwave", re.compile(r"\bmicrowaves?\b", re.IGNORECASE)),
    ("oven", re.compile(r"\b(?:ovens?|baking|bake|roast(?:ing)?|sheet[- ]?pan)\b", re.IGNORECASE)),
    ("stovetop", re.compile(r"\b(?:stove[- ]?tops?|stoves?|skillets?|pan[- ]?fry)\b", re.IGNORECASE)),
    ("grill", re.compile(r"\b(?:grills?|grilling|bbq)\b", re.IGNORECASE)),
    ("mixer", re.compile(r"\b(?:stand\s+mixers?|hand\s+mixers?|mixers?)\b", re.IGNORECASE)),
    ("no_cook", re.compile(r"\b(?:no[- ]?cook|no[- ]?bake|raw)\b", re.IGNORECASE)),
)

_PROTEIN_ALIASES: dict[str, str] = {
    "chicken": "chicken",
    "poultry": "chicken",
    "beef": "beef",
    "steak": "beef",
    "pork": "pork",
    "turkey": "turkey",
    "seafood": "seafood",
    "fish": "seafood",
    "shellfish": "seafood",
    "lamb": "lamb",
    "egg": "eggs",
    "eggs": "eggs",
    "meatless": "meatless",
    "vegetarian": "meatless",
}

# Family-expanded ingredient groups when someone says "avoid dairy", "avoid nuts", etc.
_INGREDIENT_FAMILY_EXPANSIONS: dict[str, tuple[str, ...]] = {
    "dairy": (
        "milk", "butter", "cheese", "cream", "yogurt", "parmesan", "mozzarella",
        "cheddar", "feta", "goat cheese", "ricotta", "sour cream", "cream cheese",
        "heavy cream", "half and half", "buttermilk", "ghee", "whey", "gruyere",
        "brie", "provolone", "cottage cheese", "mascarpone", "pecorino",
    ),
    "nuts": (
        "almond", "walnut", "pecan", "cashew", "pistachio", "peanut", "hazelnut",
        "macadamia", "pine nut", "brazil nut", "nut butter",
    ),
    "tree nuts": (
        "almond", "walnut", "pecan", "cashew", "pistachio", "hazelnut",
        "macadamia", "pine nut", "brazil nut",
    ),
    "shellfish": ("shrimp", "prawn", "crab", "lobster", "scallop", "clam", "mussel", "oyster"),
    "nightshades": ("tomato", "pepper", "paprika", "cayenne", "eggplant", "potato", "jalapeno", "chili"),
    "alliums": ("garlic", "onion", "shallot", "scallion", "leek", "chive"),
}

_SLOT_PREFERRED_COURSES: dict[str, tuple[str, ...]] = {
    "breakfast": ("breakfast", "drink"),
    "lunch": ("lunch", "salad", "soup", "dinner", "snack"),
    "dinner": ("dinner", "soup", "salad"),
    "side": ("side", "salad", "sauce"),
    "snack": ("snack", "drink", "side"),
    "dessert": ("dessert",),
}

_AVOID_CLAUSE_RE = re.compile(
    r"\b(?:avoid(?:ing)?|no|without|exclude(?:s|d)?|skip(?:ping)?|hold(?:\s+the)?|"
    r"allergic\s+to|free\s+of|don'?t\s+(?:use|want|include|like))\s+([^.;!\n]+)",
    re.IGNORECASE,
)

_CLAUSE_STOP_RE = re.compile(
    r"\b(?:use|using|only|under|less\s+than|within|max|prefer|include|with|make|plan|for\s+(?:a|the|my|this)|quick|fast|easy|high|low|paleo|whole30|vegan|vegetarian|keto)\b",
    re.IGNORECASE,
)

_ONLY_TOOL_AFTER_RE = re.compile(
    r"(?:^|[.;,!\n]\s*)(?:use\s+|using\s+)?([^.;,!\n]{2,55}?)\s+only\b",
    re.IGNORECASE,
)

_ONLY_TOOL_BEFORE_RE = re.compile(
    r"\bonly\s+(?:use\s+|using\s+)?([^.;,!\n]{2,55}?)(?:[.;,!\n]|$)",
    re.IGNORECASE,
)

_MAX_TIME_RE = re.compile(
    r"\b(?:under|less\s+than|max(?:imum)?|within|<=?)\s*(\d{1,3})\s*(min(?:ute)?s?|m\b|hr(?:s)?|hours?)",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Specification Parsing & Ingredient Avoidance
# ---------------------------------------------------------------------------


def _split_csv_list(raw: Any) -> list[str]:
    """Split a string or iterable into deduplicated lowercase non-empty tokens."""
    if not raw:
        return []
    if isinstance(raw, str):
        return [p.strip().lower() for p in re.split(r"[,;\n]+", raw) if p.strip()]
    if isinstance(raw, (list, tuple, set)):
        out: list[str] = []
        for item in raw:
            s = str(item or "").strip().lower()
            if s and s not in out:
                out.append(s)
        return out
    return []


def _extract_tools_from_phrase(phrase: str) -> list[str]:
    """Return canonical kitchen tool IDs mentioned in a free-text phrase."""
    found: list[str] = []
    for tid, pat in _TOOL_ALIASES:
        if pat.search(phrase) and tid not in found:
            found.append(tid)
    return found


def parse_ai_plan_spec(
    specs_text: str = "",
    *,
    scope: str = "week",
    slots: Any = None,
    avoid_ingredients: Any = None,
    exclude_proteins: Any = None,
    include_proteins: Any = None,
    only_tools: Any = None,
    include_tools: Any = None,
    exclude_tools: Any = None,
    on_hand_tools: Any = False,
    diets: Any = None,
    max_minutes: Any = None,
    favorites_first: bool = False,
) -> dict[str, Any]:
    """Parse free-text AI planner specifications + explicit UI filters into a normalized spec."""
    eff_scope = "day" if str(scope or "week").strip().lower() == "day" else "week"

    # Parse meal slots in canonical chronological order (breakfast -> lunch -> dinner -> side -> snack -> dessert)
    raw_slots = set(_split_csv_list(slots))
    eff_slots = [s for s in VALID_MEAL_SLOTS if s in raw_slots]
    if not eff_slots:
        eff_slots = ["breakfast", "lunch", "dinner"] if eff_scope == "day" else ["dinner"]

    av_ing: list[str] = []
    exc_prot: list[str] = [p for p in _split_csv_list(exclude_proteins) if p in _PROTEIN_ID_SET]
    inc_prot: list[str] = [p for p in _split_csv_list(include_proteins) if p in _PROTEIN_ID_SET]
    o_tools: list[str] = [t for t in _split_csv_list(only_tools) if t in _TOOL_ID_SET]
    i_tools: list[str] = [t for t in _split_csv_list(include_tools) if t in _TOOL_ID_SET]
    e_tools: list[str] = [t for t in _split_csv_list(exclude_tools) if t in _TOOL_ID_SET]
    req_diets: list[str] = [d for d in _split_csv_list(diets) if d in _DIET_ID_SET]

    for ing in _split_csv_list(avoid_ingredients):
        if ing not in av_ing:
            av_ing.append(ing)

    max_m: int | None = None
    if max_minutes is not None and str(max_minutes).strip() != "":
        try:
            mv = int(max_minutes)
            if mv > 0:
                max_m = mv
        except (TypeError, ValueError):
            max_m = None

    text = str(specs_text or "").strip()
    if text:
        # 1. Detect "X only" / "use X only" tool constraints
        for rx in (_ONLY_TOOL_AFTER_RE, _ONLY_TOOL_BEFORE_RE):
            for m in rx.finditer(text):
                seg = m.group(1)
                for tid in _extract_tools_from_phrase(seg):
                    if tid not in o_tools:
                        o_tools.append(tid)

        # 2. Detect explicit avoidance clauses: "avoid garlic, chicken", "no oven", "without dairy"
        for m in _AVOID_CLAUSE_RE.finditer(text):
            clause = m.group(1).strip()
            # Truncate clause if another directive starts mid-sentence
            m_stop = _CLAUSE_STOP_RE.search(clause)
            if m_stop and m_stop.start() > 0:
                clause = clause[: m_stop.start()].strip()
            # Protect "no-cook" from being misparsed as "avoid cook"
            if re.match(r"^-?cook\b", clause, re.IGNORECASE):
                continue
            parts = [
                p.strip(" .:-").lower()
                for p in re.split(r"(?:,|\band\b|\bor\b|/|\+|&)+", clause, flags=re.IGNORECASE)
                if p.strip(" .:-")
            ]
            for raw_term in parts:
                term = re.sub(r"^(?:any|all|the|fresh|raw|dried)\s+", "", raw_term).strip()
                if not term or len(term) < 2:
                    continue
                if term in ("meat", "meats", "red meat"):
                    if term == "red meat":
                        for mp in ("beef", "pork", "lamb"):
                            if mp not in exc_prot:
                                exc_prot.append(mp)
                    else:
                        for mp in sorted(MEAT_PROTEIN_IDS):
                            if mp not in exc_prot:
                                exc_prot.append(mp)
                    continue
                if term in _PROTEIN_ALIASES:
                    pid = _PROTEIN_ALIASES[term]
                    if pid != "meatless" and pid not in exc_prot:
                        exc_prot.append(pid)
                    continue
                # Check tool avoidance (e.g. "no oven", "avoid microwave"); cap word count
                # so longer ingredient phrases mentioning a tool word aren't treated as tool exclusions.
                matched_tools = _extract_tools_from_phrase(term)
                if matched_tools and len(term.split()) <= 3:
                    for tid in matched_tools:
                        if tid not in e_tools and tid not in o_tools:
                            e_tools.append(tid)
                    continue
                # Pair dairy avoidance with the dairy_free diet filter for defense-in-depth
                if term == "dairy" and "dairy_free" not in req_diets:
                    req_diets.append("dairy_free")
                if term not in av_ing:
                    av_ing.append(term)

        # 3. Detect dietary keywords in free text
        diet_checks = (
            ("dairy_free", r"\bdairy[- ]?free\b"),
            ("paleo", r"\bpaleo\b"),
            ("whole30", r"\bwhole\s*30\b"),
            ("low_carb", r"\b(?:low[- ]?carb|keto)\b"),
            ("vegan", r"\bvegan\b"),
            ("one_pan", r"\b(?:one[- ]?pan|sheet[- ]?pan|one[- ]?pot)\b"),
            ("gluten_free", r"\bgluten[- ]?free\b"),
        )
        for did, pat in diet_checks:
            if re.search(pat, text, re.IGNORECASE) and did not in req_diets:
                req_diets.append(did)
        if re.search(r"\b(?:vegetarian|meatless)\b", text, re.IGNORECASE):
            for mp in sorted(MEAT_PROTEIN_IDS):
                if mp not in exc_prot:
                    exc_prot.append(mp)

        # 4. Detect max cook time in free text ("under 30 min", "<= 45 minutes")
        if max_m is None:
            m_tm = _MAX_TIME_RE.search(text)
            if m_tm:
                val = int(m_tm.group(1))
                unit = m_tm.group(2).lower()
                if unit.startswith("h"):
                    val *= 60
                if val > 0:
                    max_m = val
            elif re.search(r"\b(?:quick|fast|weeknight)\b", text, re.IGNORECASE):
                max_m = 35

        # 5. Detect positive "no-cook" directive if not already in only_tools
        if re.search(r"\bno[- ]?cook\b", text, re.IGNORECASE) and "no_cook" not in o_tools and "no_cook" not in i_tools:
            if re.search(r"\bno[- ]?cook\s+only\b|\bonly\s+no[- ]?cook\b", text, re.IGNORECASE):
                o_tools.append("no_cook")
            else:
                i_tools.append("no_cook")

    # Remove contradictions (if a tool is in only_tools, don't also exclude it)
    e_tools = [t for t in e_tools if t not in o_tools]

    eff_on_hand = bool(on_hand_tools)
    if not eff_on_hand and text and re.search(
        r"\b(?:only\s+)?tools\s+(?:we|i)\s+(?:have|own)\b|\bon[- ]?hand\s+tools?\b|\btools\s+on[- ]?hand\b",
        text,
        re.IGNORECASE,
    ):
        eff_on_hand = True

    return {
        "scope": eff_scope,
        "slots": eff_slots,
        "specs_text": text,
        "avoid_ingredients": av_ing,
        "exclude_proteins": exc_prot,
        "include_proteins": inc_prot,
        "only_tools": o_tools,
        "include_tools": i_tools,
        "exclude_tools": e_tools,
        "on_hand_tools": eff_on_hand,
        "diets": req_diets,
        "max_minutes": max_m,
        "favorites_first": bool(favorites_first),
    }


def _term_in_text(term: str, haystack: str) -> bool:
    """Return True if an avoided ingredient term appears in haystack with clean word-boundary safety."""
    t = str(term or "").strip().lower()
    if not t or not haystack:
        return False
    # Exact/plural stem match: e.g. "egg" must NOT match "eggplant", "corn" matches "cornstarch" if desired?
    # Using \b<term>(?:e?s)?\b handles singular/plural accurately without false substring hits.
    escaped = re.escape(t)
    if t.endswith("y") and len(t) > 3:
        pat = rf"\b(?:{escaped}|{re.escape(t[:-1])}ies)\b"
    elif t.endswith("s") and len(t) > 3:
        pat = rf"\b(?:{escaped}|{re.escape(t[:-1])})\b"
    else:
        pat = rf"\b{escaped}(?:e?s)?\b"
    return bool(re.search(pat, haystack, re.IGNORECASE))


def recipe_avoids_ingredient(recipe: dict[str, Any], term: str) -> bool:
    """Return True if a recipe cleanly AVOIDS the given ingredient term (and any family members)."""
    t = str(term or "").strip().lower()
    if not t:
        return True
    name = str(recipe.get("name") or "")
    ings = " ".join(str(x) for x in (recipe.get("ingredient_lines") or []))
    desc = str(recipe.get("description") or "")
    # Primary check on name + ingredients (highest signal); also check description for single-word ingredients
    # unless the recipe has full detail indexed (description can say "skip the garlic" or "serve with...").
    corpus = f"{name} {ings}" if recipe.get("has_detail") and ings else f"{name} {ings} {desc}"

    if t in _INGREDIENT_FAMILY_EXPANSIONS:
        if t == "dairy" and "dairy_free" in (recipe.get("diets") or []):
            # Still verify ingredients don't sneak butter/cheese/milk in
            pass
        for sub in _INGREDIENT_FAMILY_EXPANSIONS[t]:
            # Protect "coconut milk", "almond milk", "peanut butter", "almond butter", "coconut cream" from "dairy"!
            if t == "dairy" and sub in ("milk", "butter", "cream"):
                cleaned = re.sub(
                    r"\b(?:coconut|almond|oat|soy|cashew|hemp|rice|peanut|sunflower|apple|pumpkin|cocoa)\s+(?:milk|butter|cream|yogurt)\b",
                    " ",
                    corpus,
                    flags=re.IGNORECASE,
                )
                if _term_in_text(sub, cleaned):
                    return False
            elif _term_in_text(sub, corpus):
                return False
        return True

    return not _term_in_text(t, corpus)


# ---------------------------------------------------------------------------
# Deterministic Candidate Filtering & Date Window Generation
# ---------------------------------------------------------------------------


def filter_recipes_for_ai_plan(
    recipes: list[dict[str, Any]],
    spec: dict[str, Any],
    *,
    favorite_ids: set[str] | None = None,
    on_hand_tool_ids: set[str] | None = None,
    min_needed: int = 1,
) -> tuple[list[dict[str, Any]], list[str], dict[str, Any]]:
    """Deterministically filter indexed recipes to 100% comply with AI planner specifications.

    Hard avoidance rules (avoid_ingredients, exclude_proteins, exclude_tools, diets, include_proteins)
    are NEVER relaxed. ``only_tools`` tries strict exclusivity first and only widens to "uses any
    selected tool" with a transparent ``relaxed_notes`` explanation if strict mode has fewer than
    ``min_needed`` recipes.
    """
    favs = favorite_ids or set()
    av_ings = list(spec.get("avoid_ingredients") or [])
    exc_prots = set(spec.get("exclude_proteins") or [])
    inc_prots = set(spec.get("include_proteins") or [])
    only_tools = set(spec.get("only_tools") or [])
    inc_tools = set(spec.get("include_tools") or [])
    exc_tools = set(spec.get("exclude_tools") or [])
    req_on_hand = bool(spec.get("on_hand_tools"))
    oh_set = set(on_hand_tool_ids or ())
    req_diets = set(spec.get("diets") or [])
    max_m = spec.get("max_minutes")

    hard_pool: list[dict[str, Any]] = []
    for rec in recipes:
        if not isinstance(rec, dict) or not rec.get("slug"):
            continue
        r_prots = set(rec.get("proteins") or [])
        r_tools = set(rec.get("tools") or [])
        r_diets = set(rec.get("diets") or [])

        # Hard on-hand tools filter (from Mealie's /api/organizers/tools householdsWithTool/onHand)
        if req_on_hand and not recipe_uses_only_on_hand_tools(rec, oh_set):
            continue

        # Hard protein exclusions (also check ingredient/title text for protein keyword)
        if exc_prots:
            if r_prots & exc_prots:
                continue
            if any(not recipe_avoids_ingredient(rec, p) for p in exc_prots if p != "meatless"):
                continue

        # Hard protein inclusions
        if inc_prots and not (r_prots & inc_prots):
            continue

        # Hard tool exclusions
        if exc_tools and (r_tools & exc_tools):
            continue

        # Hard diet tags (for dairy_free, also accept untagged recipes whose ingredients contain no dairy)
        if req_diets:
            missing_diets = req_diets - r_diets
            if missing_diets:
                if missing_diets == {"dairy_free"} and recipe_avoids_ingredient(rec, "dairy"):
                    pass
                else:
                    continue

        # Hard ingredient avoidances
        if av_ings and any(not recipe_avoids_ingredient(rec, term) for term in av_ings):
            continue

        hard_pool.append(rec)

    relaxed_notes: list[str] = []
    pool = hard_pool

    # Tool-only filtering (strict exclusivity first, graceful widening with transparent note if needed)
    if only_tools:
        strict_only = [r for r in pool if set(r.get("tools") or []) and set(r.get("tools") or []).issubset(only_tools)]
        uses_selected = [r for r in pool if set(r.get("tools") or []) & only_tools]
        if len(strict_only) >= max(1, min_needed):
            pool = strict_only
        elif uses_selected:
            strict_slugs = {r["slug"] for r in strict_only}
            extra = [r for r in uses_selected if r["slug"] not in strict_slugs]
            pool = strict_only + extra
            tool_lbls = ", ".join(t.replace("_", " ") for t in sorted(only_tools))
            if strict_only:
                relaxed_notes.append(
                    f"Found {len(strict_only)} exclusive {tool_lbls} recipe(s); also included {len(extra)} {tool_lbls} recipe(s) that mention optional secondary prep."
                )
            else:
                relaxed_notes.append(
                    f"Included {len(extra)} {tool_lbls} recipe(s) that also mention secondary prep steps."
                )
        else:
            pool = []
    elif inc_tools:
        pool = [r for r in pool if set(r.get("tools") or []) & inc_tools]

    # Max cook time filter
    if isinstance(max_m, int) and max_m > 0:
        timed = [r for r in pool if isinstance(r.get("total_minutes"), (int, float)) and 0 < r["total_minutes"] <= max_m]
        if timed or not pool:
            pool = timed
        else:
            relaxed_notes.append(f"No matching recipes had a recorded cook time ≤ {max_m} min.")

    # Mark favorites on copies
    out: list[dict[str, Any]] = []
    for r in pool:
        rid = str(r.get("id") or "")
        slug = str(r.get("slug") or "")
        item = dict(r)
        item["is_favorite"] = bool((rid and rid in favs) or (slug and slug in favs))
        out.append(item)

    summary = {
        "avoid_ingredients": av_ings,
        "exclude_proteins": sorted(exc_prots),
        "include_proteins": sorted(inc_prots),
        "only_tools": sorted(only_tools),
        "on_hand_tools": bool(req_on_hand),
        "include_tools": sorted(inc_tools),
        "exclude_tools": sorted(exc_tools),
        "diets": sorted(req_diets),
        "max_minutes": max_m,
        "favorites_first": bool(spec.get("favorites_first")),
    }
    return out, relaxed_notes, summary


def build_ai_plan_dates(start_date_str: str = "", scope: str = "week", *, today: date | None = None) -> list[dict[str, str]]:
    """Build ordered list of {date, weekday, label} dicts for a 1-day or 7-day meal plan."""
    base = today or date.today()
    s = str(start_date_str or "").strip()
    if s:
        try:
            base = date.fromisoformat(s[:10])
        except ValueError:
            pass
    num_days = 1 if str(scope or "week").strip().lower() == "day" else 7
    out: list[dict[str, str]] = []
    for i in range(num_days):
        d = base + timedelta(days=i)
        out.append({
            "date": d.isoformat(),
            "weekday": d.strftime("%A"),
            "label": d.strftime("%a, %b ") + str(d.day),
        })
    return out


# ---------------------------------------------------------------------------
# Complete-Meal Scoring, Candidate Stratification & Plan Hydration
# ---------------------------------------------------------------------------

_NON_COMPLETE_DINNER_TITLE_RE = re.compile(
    r"\b(?:how\s+to\s+(?:cook|make|boil|carve|spatchcock|peel|cut|freeze|steam)\b|"
    r"marinade|seasoning|spice\s+mix|dressing|vinaigrette|compound\s+butter|herb\s+butter|"
    r"sauce\b(?!.*(?:pasta|chicken|beef|pork|salmon|shrimp|meatballs?|steak|turkey|fish|tacos?|enchiladas?))|"
    r"coleslaw|slaw\b(?!.*(?:tacos?|bowls?|sliders?|burgers?))|"
    r"breakfast|scrambled\s+eggs?|hard[- ]boiled\s+eggs?|poached\s+eggs?|omelet|omelette|"
    r"pancakes?|waffles?|oatmeal|overnight\s+oats|chia\s+pudding|smoothie|muffins?|"
    r"sweet\s+potato\s+toast|parmesan\s+crisps?|brussels\s+sprouts|fajita\s+veggies|"
    r"baked\s+potato|sweet\s+potato\s+casserole|roasted\s+beets|bacon\s+in\s+the\s+oven|"
    r"burger\s+bites|stuffed\s+mini\s+peppers?|dip\b|hummus|guacamole|salsa|crema)\b",
    re.IGNORECASE,
)

_NON_COMPLETE_LUNCH_TITLE_RE = re.compile(
    r"\b(?:marinade|seasoning|spice\s+mix|dressing|vinaigrette|compound\s+butter|herb\s+butter|"
    r"frosting|glaze|pancakes?|waffles?|oatmeal|overnight\s+oats|chia\s+pudding|smoothie|"
    r"cookies?|brownies?|cake|pie|cobbler|crumble|mousse|marshmallows?|nutella|souffl[eé]|"
    r"almond\s+milk|oat\s+milk|hemp\s+milk|coffee|cocktail|margarita|spritz|eggnog)\b",
    re.IGNORECASE,
)


def is_complete_meal_for_slot(rec: dict[str, Any], slot: str) -> bool:
    """Return True if a cookbook recipe is a genuine, complete dish suited for the target meal slot."""
    courses = set(rec.get("courses") or [])
    name = str(rec.get("name") or "").strip()
    # Inspect only the dish head before "with ..." so entrees like "Chicken with Herb Sauce" aren't rejected as sauces
    title_head = re.split(r"\bwith\b", name, maxsplit=1, flags=re.IGNORECASE)[0].strip()
    ing_cnt = int(rec.get("ingredients_count") or len(rec.get("ingredient_lines") or []))

    # Never schedule alcoholic drinks for any meal slot
    if "alcohol" in courses:
        return False

    if slot == "dinner":
        # Reject minimal 1-2 ingredient preps/condiments when full ingredient counts are known
        if ing_cnt > 0 and ing_cnt < 3:
            return False
        if _NON_COMPLETE_DINNER_TITLE_RE.search(title_head):
            return False
        if courses and courses.issubset({"sauce", "dessert", "drink", "breakfast", "side", "snack"}):
            return False
        if "breakfast" in courses or "dessert" in courses or "drink" in courses:
            return False
        return bool(
            ("dinner" in courses)
            or ("soup" in courses)
            or ("salad" in courses and any(p in MEAT_PROTEIN_IDS for p in (rec.get("proteins") or [])))
            or (not courses and any(p in MEAT_PROTEIN_IDS for p in (rec.get("proteins") or [])))
        )

    if slot == "lunch":
        if ing_cnt > 0 and ing_cnt < 3:
            return False
        if _NON_COMPLETE_LUNCH_TITLE_RE.search(title_head):
            return False
        if "lunch" in courses:
            return True
        if courses and courses.issubset({"sauce", "dessert", "drink", "breakfast", "side"}):
            return False
        return True

    if slot == "breakfast":
        if "breakfast" in courses or ("drink" in courses and "smoothie" in name.lower()):
            return True
        if courses and courses.issubset({"dinner", "soup", "sauce", "side", "dessert"}):
            return False
        return True

    if slot == "side":
        return bool({"side", "salad"} & courses) if courses else True

    if slot == "snack":
        return bool({"snack", "drink", "salad"} & courses) if courses else True

    if slot == "dessert":
        return "dessert" in courses if courses else True

    return True


def _slot_candidate_pool(candidates: list[dict[str, Any]], slot: str) -> list[dict[str, Any]]:
    """Prefer complete-meal candidates for ``slot``, falling back to the full pool if none qualify."""
    strict = [r for r in candidates if is_complete_meal_for_slot(r, slot)]
    return strict if strict else list(candidates)


def _score_recipe_for_slot(rec: dict[str, Any], slot: str, *, favorites_first: bool = False) -> float:
    """Score a recipe's suitability for ``slot`` by course fit, completeness, favorites, imagery, and Walmart alignment."""
    courses = set(rec.get("courses") or [])
    name_low = str(rec.get("name") or "").lower()
    pref = _SLOT_PREFERRED_COURSES.get(slot, ("dinner",))
    score = 0.0
    if is_complete_meal_for_slot(rec, slot):
        score += 14.0
    if courses:
        matched_pref = False
        for idx, cid in enumerate(pref):
            if cid in courses:
                score += max(3.0, 12.0 - idx * 3.0)
                matched_pref = True
                break
        if not matched_pref:
            if slot == "dinner" and courses.issubset({"sauce", "dessert", "drink", "breakfast", "side", "snack"}):
                score -= 12.0
            elif slot == "lunch" and courses.issubset({"sauce", "dessert", "drink", "breakfast"}):
                score -= 10.0
            elif slot == "breakfast" and courses.issubset({"sauce", "dinner", "soup", "side"}):
                score -= 10.0
    elif slot == "dinner":
        if any(p in MEAT_PROTEIN_IDS for p in (rec.get("proteins") or [])):
            score += 4.0

    if slot == "dinner":
        if "breakfast" in courses or any(k in name_low for k in ("breakfast", "scrambled egg", "toast", "smoothie", "oatmeal", "pancake", "waffle", "muffin", "coleslaw", "marinade")):
            score -= 12.0
        if any(p in MEAT_PROTEIN_IDS for p in (rec.get("proteins") or [])):
            score += 2.0
    elif slot == "lunch":
        if "breakfast" in courses or "dessert" in courses:
            score -= 8.0

    if rec.get("is_favorite"):
        score += 5.0 if favorites_first else 1.5
    if rec.get("image_url"):
        score += 0.8
    wm_pct = int(rec.get("walmart_pct") or 0)
    score += min(1.5, wm_pct / 70.0)
    return score


def select_candidate_pool_for_prompt(
    candidates: list[dict[str, Any]],
    *,
    slots: list[str],
    num_days: int = 7,
    favorites_first: bool = False,
    max_candidates: int = 90,
    rng: random.Random | None = None,
) -> list[dict[str, Any]]:
    """Select a stratified, diverse shortlist of complete-meal compliant recipes for Gemini curation."""
    if not candidates:
        return []

    rand = rng or random.Random()
    chosen: list[dict[str, Any]] = []
    seen_slugs: set[str] = set()
    per_slot = max(14, max_candidates // max(1, len(slots)))

    for slot in slots:
        slot_pool = _slot_candidate_pool(candidates, slot)
        # Add bounded jitter so repeated plan generations vary within top-scoring cookbook tiers
        scored = [
            (_score_recipe_for_slot(r, slot, favorites_first=favorites_first) + rand.uniform(0.0, 2.2), r)
            for r in slot_pool
        ]
        scored.sort(key=lambda pair: pair[0], reverse=True)
        added = 0
        for _sc, r in scored:
            slug = str(r.get("slug") or "")
            if not slug or slug in seen_slugs:
                continue
            seen_slugs.add(slug)
            chosen.append(r)
            added += 1
            if added >= per_slot or len(chosen) >= max_candidates:
                break

    if len(chosen) < min(max_candidates, len(candidates)):
        rem = [r for r in candidates if str(r.get("slug") or "") not in seen_slugs]
        rand.shuffle(rem)
        chosen.extend(rem[: max_candidates - len(chosen)])

    return chosen[:max_candidates]


def _hydrate_meal_entry(rec: dict[str, Any], slot: str, reason: str = "") -> dict[str, Any]:
    """Project an indexed cookbook recipe into a UI-ready meal plan entry dict."""
    return {
        "slot": slot,
        "recipe_id": str(rec.get("id") or ""),
        "slug": str(rec.get("slug") or ""),
        "name": str(rec.get("name") or rec.get("slug") or "Recipe"),
        "image_url": str(rec.get("image_url") or ""),
        "totalTime": str(rec.get("totalTime") or ""),
        "total_minutes": rec.get("total_minutes"),
        "tools": list(rec.get("tools") or []),
        "proteins": list(rec.get("proteins") or []),
        "courses": list(rec.get("courses") or []),
        "walmart_matched": int(rec.get("walmart_matched") or 0),
        "walmart_total": int(rec.get("walmart_total") or 0),
        "walmart_pct": int(rec.get("walmart_pct") or 0),
        "is_favorite": bool(rec.get("is_favorite")),
        "reason": str(reason or "").strip()[:180],
    }


def build_fallback_ai_meal_plan(
    candidates: list[dict[str, Any]],
    *,
    dates: list[dict[str, str]],
    slots: list[str],
    favorites_first: bool = False,
    rng: random.Random | None = None,
) -> list[dict[str, Any]]:
    """Deterministic fallback planner when Gemini is unavailable or returns partial results."""
    rand = rng or random.Random()
    used_slugs: set[str] = set()
    used_prots_recent: list[str] = []
    days_out: list[dict[str, Any]] = []

    for d_info in dates:
        day_meals: list[dict[str, Any]] = []
        for slot in slots:
            slot_pool = _slot_candidate_pool(candidates, slot)
            pool = [r for r in slot_pool if str(r.get("slug") or "") not in used_slugs]
            if not pool:
                pool = [r for r in candidates if str(r.get("slug") or "") not in used_slugs] or list(slot_pool)
            if not pool:
                continue

            def _pick_key(r: dict[str, Any]) -> float:
                base = _score_recipe_for_slot(r, slot, favorites_first=favorites_first) + rand.uniform(0.0, 1.8)
                # Penalize back-to-back repeats of the same primary meat protein to encourage variety
                r_prots = [p for p in (r.get("proteins") or []) if p in MEAT_PROTEIN_IDS]
                if r_prots and used_prots_recent and r_prots[0] == used_prots_recent[-1]:
                    base -= 2.5
                return base

            best = max(pool, key=_pick_key)
            slug = str(best.get("slug") or "")
            used_slugs.add(slug)
            b_prots = [p for p in (best.get("proteins") or []) if p in MEAT_PROTEIN_IDS]
            if b_prots:
                used_prots_recent.append(b_prots[0])
            day_meals.append(_hydrate_meal_entry(best, slot, "Matched all your recipe book specifications."))
        days_out.append({
            "date": d_info["date"],
            "weekday": d_info["weekday"],
            "label": d_info["label"],
            "meals": day_meals,
        })
    return days_out


def validate_and_hydrate_ai_plan(
    raw_days: Any,
    candidates: list[dict[str, Any]],
    *,
    dates: list[dict[str, str]],
    slots: list[str],
    favorites_first: bool = False,
    rng: random.Random | None = None,
) -> list[dict[str, Any]]:
    """Strictly validate Gemini's meal plan against pre-filtered compliant candidates and hydrate metadata."""
    # Only allow recipes from the pre-filtered pool so LLM hallucinations or constraint drifts are rejected
    by_slug = {str(r.get("slug") or "").strip().lower(): r for r in candidates if r.get("slug")}
    by_name = {str(r.get("name") or "").strip().lower(): r for r in candidates if r.get("name")}
    rand = rng or random.Random()

    # Index raw Gemini picks by (date, slot)
    ai_picks: dict[tuple[str, str], tuple[dict[str, Any], str]] = {}
    if isinstance(raw_days, list):
        for idx, raw_day in enumerate(raw_days):
            if not isinstance(raw_day, dict):
                continue
            d_str = str(raw_day.get("date") or "").strip()
            if not d_str and idx < len(dates):
                d_str = dates[idx]["date"]
            meals_list = raw_day.get("meals")
            if not isinstance(meals_list, list):
                continue
            for m in meals_list:
                if not isinstance(m, dict):
                    continue
                sl = str(m.get("slot") or "").strip().lower()
                if sl not in slots:
                    continue
                slug_q = str(m.get("slug") or "").strip().lower()
                name_q = str(m.get("name") or "").strip().lower()
                rec = by_slug.get(slug_q) or by_name.get(name_q)
                if rec is not None:
                    ai_picks[(d_str, sl)] = (rec, str(m.get("reason") or "").strip())

    used_slugs: set[str] = set()
    days_out: list[dict[str, Any]] = []

    for d_info in dates:
        d_str = d_info["date"]
        day_meals: list[dict[str, Any]] = []
        for slot in slots:
            pick = ai_picks.get((d_str, slot))
            chosen_rec: dict[str, Any] | None = None
            reason = ""
            if pick is not None:
                cand_rec, cand_reason = pick
                c_slug = str(cand_rec.get("slug") or "")
                if c_slug not in used_slugs or len(candidates) <= len(used_slugs):
                    chosen_rec = cand_rec
                    reason = cand_reason

            if chosen_rec is None and candidates:
                slot_pool = _slot_candidate_pool(candidates, slot)
                avail = [r for r in slot_pool if str(r.get("slug") or "") not in used_slugs] or list(slot_pool)
                chosen_rec = max(
                    avail,
                    key=lambda r: _score_recipe_for_slot(r, slot, favorites_first=favorites_first) + rand.uniform(0.0, 1.5),
                )
                reason = "Selected from matching recipes in your cookbook."

            if chosen_rec is not None:
                used_slugs.add(str(chosen_rec.get("slug") or ""))
                day_meals.append(_hydrate_meal_entry(chosen_rec, slot, reason))

        days_out.append({
            "date": d_str,
            "weekday": d_info["weekday"],
            "label": d_info["label"],
            "meals": day_meals,
        })
    return days_out


def build_alternatives_by_slot(
    candidates: list[dict[str, Any]],
    *,
    slots: list[str],
    used_slugs: set[str],
    favorites_first: bool = False,
    limit_per_slot: int = 16,
) -> dict[str, list[dict[str, Any]]]:
    """Build per-slot complete-meal swap candidates so the UI can 1-tap swap meals instantly."""
    out: dict[str, list[dict[str, Any]]] = {}
    for slot in slots:
        slot_pool = _slot_candidate_pool(candidates, slot)
        ranked = sorted(
            slot_pool,
            key=lambda r: (
                0 if str(r.get("slug") or "") not in used_slugs else 1,
                -_score_recipe_for_slot(r, slot, favorites_first=favorites_first),
                str(r.get("name") or "").lower(),
            ),
        )
        out[slot] = [
            _hydrate_meal_entry(r, slot, "Compliant swap from your cookbook.")
            for r in ranked[:limit_per_slot]
        ]
    return out
