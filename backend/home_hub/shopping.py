"""Shopping Hub backend orchestration for the Home Hub integration.

Coordinates all shopping-list workflows and exposes both HTTP (`action=shopping_hub`)
and Home Assistant WebSocket service entrypoints:
- Storage & catalog: schema normalization, seed staples, per-store pricing, reusable
  Starter Baskets, completed trip history, and `asyncio.Lock` write serialization.
- Native HA sync: two-way mirroring with `todo.shopping_list` for voice/assistant adds.
- Barcode & Vision AI: multi-source UPC/EAN lookup cascade (local history -> Open Food
  Facts -> UPCitemdb -> Open Products/Beauty Facts) and Gemini Vision receipt/product/list
  scanning with local thumbnail caching.
- Mealie integration: recipe search/detail, URL import, meal-plan ingredient aggregation,
  and recipe creation delegated through `home_hub.connections.mealie`.
- Store history & bookmarklet ingest: JSON/CSV/Gemini-text purchase history import,
  multi-store catalog sync exports, live price-change reconciliation, and OFF enrichment.
- Kids requests: request queue, parent approval/dismissal, and actionable push alerts.
- Service & HTTP layer: hot-reload-safe `SupportsResponse.OPTIONAL` WebSocket services
  (for large scan/import payloads) and unified command dispatch.
"""

from __future__ import annotations

import asyncio
import base64
import csv
from datetime import timedelta
import hashlib
import io
import json
import math
import os
import re
from typing import Any
import uuid

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant, SupportsResponse

from . import env_config, profile_config
from .connections import (
    barcodes as barcodes_conn,
    gemini as gemini_conn,
    mealie as mealie_conn,
)
from .helpers.shopping_helpers import (
    KID_QUICK_CATEGORIES,
    build_kid_quick_picks,
    build_kid_request_notification,
    filter_and_sort_catalog,
    kid_request_notification_tag,
    parse_kid_request_notification_action,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _normalize_notify_services,
    _pooled_session,
    async_load_storage_json,
    async_save_storage_json,
    hub_storage_path,
    now_ny,
)

# ---------------------------------------------------------------------------
# Storage Constants, Aisles & Classification Rules
# ---------------------------------------------------------------------------

STORAGE_FILE = "shopping_hub.json"
TODO_ENTITY_ID = "todo.shopping_list"
GEMINI_MODELS: tuple[str, ...] = gemini_conn.GEMINI_MODELS

AISLES: list[dict[str, str]] = [
    {"id": "produce", "name": "Produce", "emoji": "🥬", "label": "🥬 Produce"},
    {"id": "dairy", "name": "Dairy & Eggs", "emoji": "🥛", "label": "🥛 Dairy & Eggs"},
    {"id": "meat", "name": "Meat & Deli", "emoji": "🥩", "label": "🥩 Meat & Deli"},
    {"id": "bakery", "name": "Bakery", "emoji": "🍞", "label": "🍞 Bakery"},
    {"id": "frozen", "name": "Frozen", "emoji": "🧊", "label": "🧊 Frozen"},
    {"id": "pantry", "name": "Pantry", "emoji": "🥫", "label": "🥫 Pantry"},
    {"id": "drinks", "name": "Drinks", "emoji": "🧃", "label": "🧃 Drinks"},
    {"id": "snacks", "name": "Snacks & Kids", "emoji": "🥨", "label": "🥨 Snacks & Kids"},
    {"id": "household", "name": "Household", "emoji": "🧻", "label": "🧻 Household"},
    {"id": "personal", "name": "Personal Care", "emoji": "🧴", "label": "🧴 Personal Care"},
    {"id": "other", "name": "Hardware & Other", "emoji": "🔧", "label": "🔧 Hardware & Other"},
]
VALID_AISLE_IDS: set[str] = {a["id"] for a in AISLES}

DEFAULT_STORES: list[dict[str, str]] = profile_config.get_shopping_profile()["stores"]

# Ordered by specificity: e.g. "frozen" must precede "meat"/"produce" so phrases like
# "chicken nuggets" or "frozen pizza" do not fall into fresh meat/bakery aisles.
_AISLE_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("frozen", (
        "ice cream", "frozen ", "popsicle", "popsicles", "waffle", "waffles", "eggo",
        "pizza rolls", "totino", "frozen pizza", "tater tots", "french fries", "nuggets",
        "chicken nuggets", "dino nuggets", "sorbet", "gelato", "edamame", "pierogi",
        "ice pops", "freezer",
    )),
    ("dairy", (
        "milk", "almond milk", "oat milk", "half and half", "heavy cream", "whipped cream",
        "butter", "margarine", "egg", "eggs", "cheese", "cheddar", "mozzarella", "parmesan",
        "cream cheese", "sour cream", "cottage cheese", "ricotta", "yogurt", "greek yogurt",
        "gogurt", "kefir", "coffee creamer", "creamer", "string cheese", "babybel",
    )),
    ("drinks", (
        "snapple", "iced tea", "green tea", "black tea", "herbal tea", "tea",
        "juice", "juice box", "juice boxes", "orange juice", "apple juice", "lemonade",
        "capri sun", "gatorade", "powerade", "bodyarmor", "vitaminwater", "electrolyte",
        "sports drink", "energy drink", "soda", "coke", "pepsi", "sprite", "ginger ale",
        "cola", "root beer", "dr pepper", "mountain dew", "seltzer", "sparkling water",
        "la croix", "polar", "water", "bottled water", "coffee", "k-cup", "k-cups",
        "espresso", "beer", "wine", "cider", "kombucha", "hot chocolate", "cocoa",
        "honest kids", "smoothie", "fruit punch", "arizona", "brisk", "lipton",
        "pure leaf", "celsius", "red bull", "monster",
    )),
    ("produce", (
        "apple", "apples", "banana", "bananas", "strawberry", "strawberries", "blueberry",
        "blueberries", "raspberry", "raspberries", "blackberry", "blackberries", "berry",
        "berries", "grape", "grapes", "orange", "oranges", "clementine", "tangerine",
        "lemon", "lemons", "lime", "limes", "avocado", "avocados", "tomato", "tomatoes",
        "potato", "potatoes", "sweet potato", "onion", "onions", "garlic", "carrot",
        "carrots", "celery", "broccoli", "cauliflower", "spinach", "lettuce", "romaine",
        "arugula", "kale", "salad", "cucumber", "cucumbers", "pepper", "peppers",
        "bell pepper", "jalapeno", "zucchini", "squash", "mushroom", "mushrooms", "corn",
        "asparagus", "green beans", "cilantro", "parsley", "basil", "mint", "ginger",
        "watermelon", "cantaloupe", "melon", "pineapple", "mango", "peach", "peaches",
        "pear", "pears", "plum", "cherries", "kiwi", "fresh fruit", "fresh veg",
    )),
    ("meat", (
        "chicken", "chicken breast", "chicken thighs", "rotisserie", "beef", "ground beef",
        "steak", "roast", "pork", "pork chop", "bacon", "sausage", "ham", "turkey",
        "ground turkey", "deli", "salami", "pepperoni", "prosciutto", "bologna",
        "hot dog", "hot dogs", "meatball", "meatballs", "ribs", "lamb", "salmon",
        "shrimp", "cod", "tilapia", "tuna steak", "fish", "seafood", "crab", "lobster",
        "scallop", "brisket", "burger patties", "burgers",
    )),
    ("bakery", (
        "bread", "sourdough", "bagel", "bagels", "english muffin", "muffin", "muffins",
        "croissant", "croissants", "roll", "rolls", "dinner rolls", "bun", "buns",
        "hamburger buns", "hot dog buns", "baguette", "ciabatta", "pita", "naan",
        "tortilla", "tortillas", "wrap", "wraps", "cake", "cupcake", "cupcakes",
        "donut", "donuts", "doughnut", "pie", "pastry", "brownie", "brioche",
    )),
    ("snacks", (
        "goldfish", "fruit snacks", "cheez-it", "cheez it", "crackers", "ritz", "triscuit",
        "wheat thins", "chips", "potato chips", "tortilla chips", "doritos", "cheetos",
        "pretzel", "pretzels", "popcorn", "skinny pop", "pirate's booty", "puffs",
        "granola bar", "granola bars", "protein bar", "clif bar", "kind bar", "nutri-grain",
        "cookie", "cookies", "oreo", "oreos", "chips ahoy", "graham cracker", "chocolate",
        "candy", "gummies", "trail mix", "nuts", "almonds", "cashews", "peanuts",
        "pistachios", "raisins", "applesauce", "squeeze pouch", "gogosqueez", "rice cakes",
        "beef jerky", "jerky", "animal crackers", "teddy grahams", "lunchable", "lunchables",
    )),
    ("household", (
        "paper towel", "paper towels", "toilet paper", "tissue", "tissues", "kleenex",
        "napkin", "napkins", "paper plate", "paper plates", "plastic cup", "trash bag",
        "trash bags", "garbage bag", "ziploc", "sandwich bag", "freezer bag", "foil",
        "aluminum foil", "plastic wrap", "saran wrap", "parchment paper", "wax paper",
        "dishwasher pod", "dishwasher pods", "cascade", "dish soap", "dawn", "sponge",
        "sponges", "laundry detergent", "tide", "fabric softener", "dryer sheet",
        "dryer sheets", "stain remover", "bleach", "clorox", "lysol", "disinfectant",
        "wipes", "all-purpose cleaner", "windex", "glass cleaner", "floor cleaner",
        "swiffer", "broom", "mop", "air freshener", "candle", "cat litter", "dog food",
        "pet food", "dog treats",
    )),
    ("personal", (
        "shampoo", "conditioner", "body wash", "soap", "hand soap", "face wash",
        "lotion", "moisturizer", "sunscreen", "deodorant", "toothpaste", "toothbrush",
        "mouthwash", "floss", "razor", "shaving cream", "band-aid", "bandaid", "bandages",
        "tylenol", "advil", "ibuprofen", "motrin", "allergy", "zyrtec", "claritin",
        "benadryl", "vitamin", "vitamins", "melatonin", "cough drop", "cold medicine",
        "lip balm", "chapstick", "cotton swab", "q-tip", "makeup", "tampon", "pads",
        "baby wipes", "diaper", "diapers", "pull-ups", "hairbrush", "hair tie",
    )),
    ("pantry", (
        "pasta", "spaghetti", "penne", "macaroni", "mac & cheese", "mac and cheese",
        "ramen", "noodles", "rice", "quinoa", "couscous", "oats", "oatmeal", "cereal",
        "cheerios", "granola", "pancake mix", "syrup", "maple syrup", "flour", "sugar",
        "brown sugar", "baking soda", "baking powder", "yeast", "vanilla", "chocolate chips",
        "olive oil", "vegetable oil", "canola oil", "cooking spray", "vinegar",
        "peanut butter", "almond butter", "nutella", "jelly", "jam", "honey",
        "ketchup", "mustard", "mayo", "mayonnaise", "ranch", "salad dressing", "bbq sauce",
        "hot sauce", "soy sauce", "teriyaki", "marinara", "pasta sauce", "tomato sauce",
        "tomato paste", "salsa", "taco seasoning", "taco shells", "beans", "black beans",
        "chickpeas", "soup", "broth", "stock", "canned", "tuna", "chili", "pickles",
        "olives", "spices", "salt", "black pepper", "garlic powder", "cinnamon",
        "breadcrumbs", "panko", "stuffing", "croutons", "pudding", "jello",
    )),
    ("other", (
        "battery", "batteries", "light bulb", "lightbulb", "bulb", "tape", "duct tape",
        "glue", "super glue", "screw", "screws", "nail", "nails", "paint", "mulch",
        "soil", "potting mix", "fertilizer", "hose", "extension cord", "filter",
        "air filter", "furnace filter", "water filter", "motor oil", "wiper blade",
        "windshield fluid", "charcoal", "propane", "wood", "lumber", "hardware",
        "tool", "hammer", "wrench", "drill", "charger", "cable", "usb", "gift card",
        "wrapping paper", "notebook", "pencil", "marker", "crayon", "glue stick",
    )),
)

# Ordered by specificity: "other" (e.g. Home Improvement) must run before the trailing
# top-level "Home" -> "household" fallback in _map_department_to_aisle.
_DEPARTMENT_AISLE_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("other", re.compile(
        r"\b(?:home improvement|hardware|electronics|clothing|apparel|patio|auto|automotive|tires|tools|office supplies|toys|sporting goods)\b",
        re.IGNORECASE,
    )),
    ("frozen", re.compile(
        r"\b(?:frozen|ice cream|frozen foods?|frozen meals?|frozen vegetables?|frozen fruits?|frozen pizza|novelties)\b",
        re.IGNORECASE,
    )),
    ("personal", re.compile(
        r"\b(?:personal care|health|beauty|pharmacy|medicine|oral care|skin care|hair care|bath\s*&\s*body|baby|diapers|vitamins|supplements|first aid|shaving|deodorant|cosmetics)\b",
        re.IGNORECASE,
    )),
    ("household", re.compile(
        r"\b(?:household|cleaning|paper|laundry|trash|kitchen|dining|storage|pets|pet supplies|pet food|dishwashing|air care|candles|home essentials)\b",
        re.IGNORECASE,
    )),
    ("drinks", re.compile(
        r"\b(?:beverages?|drinks?|water|teas?|coffees?|juices?|sodas?|soft drinks?|sports drinks?|energy drinks?|lemonade|seltzer|sparkling water|kombucha|cider|beer|wine)\b",
        re.IGNORECASE,
    )),
    ("pantry", re.compile(
        r"\b(?:canned|condiments|baking|pasta|grains|spices|sauces|breakfast|cereal|soups?|broth|oils?|vinegar|peanut butter|spreads|seasonings|dressings)\b",
        re.IGNORECASE,
    )),
    ("snacks", re.compile(
        r"\b(?:snacks?|candy|candies|chips|cookies|crackers|jerky|popcorn|pretzels|trail mix|fruit snacks|granola bars?|chocolate|gummies)\b",
        re.IGNORECASE,
    )),
    ("pantry", re.compile(
        r"\b(?:pantry|dry goods|shelf stable|rice|beans|pickles|olives|jams?|jellies|honey|syrup)\b",
        re.IGNORECASE,
    )),
    ("dairy", re.compile(
        r"\b(?:dairy|eggs?|cheeses?|butter|yogurts?|milk|cream|creamer|sour cream|cottage cheese|margarine)\b",
        re.IGNORECASE,
    )),
    ("meat", re.compile(
        r"\b(?:meat|seafood|deli|poultry|beef|pork|chicken|turkey|fish|shellfish|bacon|sausage|ham|hot dogs?|lunch meat)\b",
        re.IGNORECASE,
    )),
    ("bakery", re.compile(
        r"\b(?:bakery|breads?|bagels|muffins|rolls|buns|tortillas|pastries|cakes|donuts|pies)\b",
        re.IGNORECASE,
    )),
    ("produce", re.compile(
        r"\b(?:produce|fresh fruits?|fresh vegetables?|fruits?|vegetables?|salads?|herbs|berries)\b",
        re.IGNORECASE,
    )),
)

_CLAIM_PATTERNS = barcodes_conn.CLAIM_PATTERNS
_CANONICAL_CLAIM_LOOKUP = barcodes_conn.CANONICAL_CLAIM_LOOKUP
_ALLERGEN_ALIASES = barcodes_conn.ALLERGEN_ALIASES
_OFF_LABEL_MAP = barcodes_conn.OFF_LABEL_MAP

_UNIT_WORDS: set[str] = {
    "lb", "lbs", "pound", "pounds", "oz", "ounce", "ounces",
    "gal", "gallon", "gallons", "qt", "quart", "quarts", "pt", "pint", "pints",
    "l", "liter", "liters", "ml", "kg", "g", "gram", "grams",
    "doz", "dozen", "ct", "count", "pk", "pack", "packs", "pkg", "package", "packages",
    "box", "boxes", "bag", "bags", "can", "cans", "jar", "jars",
    "bottle", "bottles", "carton", "cartons", "tub", "tubs", "case", "cases",
    "roll", "rolls", "loaf", "loaves", "bunch", "bunches", "head", "heads",
    "slice", "slices", "piece", "pieces", "bar", "bars", "pouch", "pouches",
    "stick", "sticks", "cup", "cups", "pair", "pairs", "set", "sets",
}


# ---------------------------------------------------------------------------
# Scalar, Quantity, Aisle & Store Normalization Helpers
# ---------------------------------------------------------------------------

def _now_ts() -> int:
    """Return the current local Unix timestamp in whole seconds.

    Returns:
        int: Epoch timestamp derived from ``shared.now_ny()``.
    """
    return int(now_ny().timestamp())


def _norm_key(name: Any) -> str:
    """Normalize a product or ingredient name into a canonical lookup key.

    Args:
        name: Raw name value (any type; coerced to string).

    Returns:
        str: Lowercased, whitespace-collapsed string suitable as a dict key in
        ``data["history"]`` and deduplication maps.
    """
    return re.sub(r"\s+", " ", str(name or "").strip().lower())


def _new_id(prefix: str) -> str:
    """Generate a short random identifier with a domain prefix.

    Args:
        prefix: Entity prefix such as ``"itm"``, ``"req"``, ``"bsk"``, or ``"trp"``.

    Returns:
        str: Identifier formatted as ``"<prefix>_<10-hex-chars>"``.
    """
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _parse_float(val: Any) -> float | None:
    """Parse a non-negative currency/float value rounded to 2 decimals.

    Args:
        val: Numeric value or formatted currency string (e.g. ``"$3.49"``, ``"1,200.5"``).
            Booleans and negative numbers are rejected.

    Returns:
        float | None: Non-negative float rounded to 2 decimal places, or ``None`` if
        the input is missing, invalid, boolean, or negative.
    """
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return round(f, 2) if f >= 0 else None
    # Strip currency formatting before float conversion.
    s = str(val).strip().replace("$", "").replace(",", "")
    if not s:
        return None
    try:
        f = float(s)
        return round(f, 2) if f >= 0 else None
    except ValueError:
        return None


def _parse_bool(val: Any, default: bool = False) -> bool:
    """Coerce a boolean or query-string truthy/falsy flag with a fallback default.

    Args:
        val: Raw flag value (bool, int, string such as ``"true"``/``"1"``/``"yes"``/``"on"``
            or ``"false"``/``"0"``/``"no"``/``"off"``, or ``None``).
        default: Fallback returned when ``val`` is ``None`` or unrecognized.

    Returns:
        bool: Parsed boolean value or ``default``.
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


_PACKAGE_SIZE_RE = re.compile(
    r"(?:^|[\d\s\-/.,])("
    r"fl\.?\s*oz|fluid\s+ounces?|sq\.?\s*ft|sqft|"
    r"oz|ounces?|lbs?|pounds?|kg|kilograms?|g|grams?|mg|milligrams?|"
    r"ml|milliliters?|millilitres?|l|liters?|litres?|gal|gallons?|"
    r"qt|quarts?|pt|pints?|cups?|tbsp|tablespoons?|tsp|teaspoons?|"
    r"ct|counts?|pk|packs?|pkg|packages?|doz|dozen|"
    r"rolls?|sheets?|pouches?|pouch|sticks?|cans?|bottles?|bags?|boxes?|box|"
    r"jars?|cartons?|tubs?|cases?|loaves?|loaf|bunches?|bunch|heads?|slices?|"
    r"bars?|pods?|tabs?|tablets?|caps?|capsules?|wipes?|pads?|pairs?|sets?|"
    r"pcs?|pieces?|drops?|ea|each|servings?|"
    r"inches|inch|in|ft|foot|feet|yd|yards?|mm|cm"
    r")\.?(?=$|[\s,;/)\]-])",
    re.IGNORECASE,
)


def _is_package_size_str(s: str) -> bool:
    """Check whether a string represents a package/weight/volume measurement.

    Args:
        s: Candidate quantity or product-prefix string (e.g. ``"8 oz"``, ``"10 lb"``,
            ``"12 pack"``).

    Returns:
        bool: ``True`` if ``s`` matches ``_PACKAGE_SIZE_RE``, ``False`` otherwise.
    """
    text = str(s or "").strip()
    if not text:
        return False
    return bool(_PACKAGE_SIZE_RE.search(text))


def _extract_qty_num(qty: Any) -> int:
    """Extract a clamped integer purchase count (1..99) from a quantity value.

    Args:
        qty: Raw quantity value (int or string such as ``"2x"``, ``"x3"``, or ``"4"``).
            Booleans, empty strings, and package-size strings (e.g. ``"16 oz"``)
            are treated as a single package.

    Returns:
        int: Integer purchase count clamped to ``1..99`` (defaults to ``1``).
    """
    if isinstance(qty, bool):
        return 1
    if isinstance(qty, int):
        return max(1, min(99, qty))
    s = str(qty or "").strip()
    # Package sizes describe weight/volume per unit, not how many units to buy.
    if not s or _is_package_size_str(s):
        return 1
    m = re.match(r"^(?:[x×]\s*)?(\d+)(?:\s*[x×])?$", s, re.IGNORECASE)
    if not m:
        # Fall back to a leading integer token (ignoring decimals like "1.5").
        m = re.match(r"^(\d+)(?!\s*\.\d)(?:\s*[x×])?(?=$|\s)", s, re.IGNORECASE)
    if not m:
        return 1
    try:
        v = int(m.group(1))
        if v <= 0:
            return 1
        return min(99, v)
    except ValueError:
        return 1


def _normalize_qty(raw_qty: Any = None, raw_qty_num: Any = None) -> tuple[str, int]:
    """Normalize quantity inputs into a canonical ``(qty_str, qty_num)`` pair.

    Args:
        raw_qty: Primary quantity input (int or string). Package-size strings
            always reset to ``("1", 1)`` so weight/volume is never multiplied as a count.
        raw_qty_num: Secondary numeric fallback (int, whole-number float, or digit string)
            consulted only when ``raw_qty`` did not yield a valid count.

    Returns:
        tuple[str, int]: Pair ``(str(n), n)`` with ``n`` clamped to ``1..99``.
    """
    if isinstance(raw_qty, bool):
        s = ""
    elif isinstance(raw_qty, int):
        n = max(1, min(99, raw_qty))
        return str(n), n
    else:
        s = str(raw_qty or "").strip()

    if s:
        # Reject package sizes early so raw_qty_num cannot override them into a fake count.
        if _is_package_size_str(s):
            return "1", 1
        m_pure = re.match(r"^(?:[x×]\s*)?(\d+)(?:\s*[x×])?$", s, re.IGNORECASE)
        if m_pure:
            n = max(1, min(99, int(m_pure.group(1))))
            return str(n), n

    if raw_qty_num is not None and not isinstance(raw_qty_num, bool):
        if isinstance(raw_qty_num, int) and raw_qty_num >= 1:
            n = max(1, min(99, raw_qty_num))
            return str(n), n
        if isinstance(raw_qty_num, float) and raw_qty_num >= 1 and raw_qty_num.is_integer():
            n = max(1, min(99, int(raw_qty_num)))
            return str(n), n
        if isinstance(raw_qty_num, str):
            m_num = re.match(r"^\s*(\d+)\s*$", raw_qty_num)
            if m_num and int(m_num.group(1)) >= 1:
                n = max(1, min(99, int(m_num.group(1))))
                return str(n), n

    return "1", 1


def _parse_name_and_qty(raw_text: str) -> tuple[str, str, int]:
    """Parse explicit leading integer count prefixes from a raw item string.

    Supports ``"2x Milk"``, ``"x2 Milk"``, ``"3 Milk"``, and ``"2 × Eggs"`` while
    never misinterpreting percentages (``"2% Milk"``) or package-size prefixes
    (``"8 oz Lettuce"``, ``"3 lbs Chicken"``, ``"2 fl oz Vanilla"``) as purchase counts.

    Args:
        raw_text: Freeform item text entered by a user or synced from voice/todo.

    Returns:
        tuple[str, str, int]: ``(clean_name, qty_str, qty_num)`` with default
        ``("", "1", 1)`` for blank input.
    """
    name = re.sub(r"\s+", " ", str(raw_text or "").strip())
    if not name:
        return "", "1", 1

    # Leading multiplier: "2x Milk", "2 x Milk", "2× Milk", "2 × Eggs", "2x 3 lbs Chicken"
    m_mult = re.match(r"^(\d+) ?[x×] (\S.*)$", name, re.IGNORECASE)
    if m_mult:
        rest = m_mult.group(2).strip()
        if rest:
            q_str, q_num = _normalize_qty(m_mult.group(1))
            return rest, q_str, q_num

    # Leading x-prefix multiplier: "x2 Milk", "× 2 Milk"
    m_xlead = re.match(r"^[x×] ?(\d+) (\S.*)$", name, re.IGNORECASE)
    if m_xlead:
        rest = m_xlead.group(2).strip()
        if rest:
            q_str, q_num = _normalize_qty(m_xlead.group(1))
            return rest, q_str, q_num

    # Leading plain integer count: "3 Milk", "2 Eggs"
    # Skip percentages ("2% Milk") and package-size prefixes ("3 lbs Chicken", "8 oz Lettuce", "2 fl oz Vanilla")
    m_cnt = re.match(r"^(\d+) ([^\s%].*)$", name)
    if m_cnt:
        raw_num = int(m_cnt.group(1))
        rest = m_cnt.group(2).strip()
        if rest and 1 <= raw_num <= 99 and not rest.startswith(("%", "-", "/")):
            words = rest.split()
            first_tok = words[0] if words else ""
            first_low = first_tok.rstrip(".,").lower()
            # Probe two tokens for compound units like "fl oz" or "sq ft".
            if first_low in ("fl", "fluid", "sq") and len(words) >= 2:
                probe = f"{raw_num} {words[0]} {words[1]}"
            else:
                probe = f"{raw_num} {first_tok}"
            if not _is_package_size_str(probe):
                q_str, q_num = _normalize_qty(raw_num)
                return rest, q_str, q_num

    return name, "1", 1


def _parse_qty_from_name(raw_name: str, explicit_qty: str = "") -> tuple[str, str, int]:
    """Extract a leading integer count from ``raw_name`` unless ``explicit_qty`` is given.

    Args:
        raw_name: Raw item name, optionally prefixed with a count (e.g. ``"2x Milk"``).
        explicit_qty: Optional explicit quantity field that takes precedence over
            any count embedded in ``raw_name``.

    Returns:
        tuple[str, str, int]: ``(clean_name, qty_str, qty_num)``.
    """
    name = re.sub(r"\s+", " ", str(raw_name or "").strip())
    qty = str(explicit_qty or "").strip()
    if qty:
        q_str, q_num = _normalize_qty(qty)
        return name, q_str, q_num
    return _parse_name_and_qty(name)


_normalize_department = barcodes_conn.normalize_department
_normalize_us_item_id = barcodes_conn.normalize_us_item_id
_parse_string_list_input = barcodes_conn.parse_string_list_input
_extract_nutrient_claims = barcodes_conn.extract_nutrient_claims
_normalize_allergen_token = barcodes_conn.normalize_allergen_token
_extract_allergens = barcodes_conn.extract_allergens


def _map_department_to_aisle(department: Any, department_path: Any = None) -> str | None:
    """Map retailer or Open Food Facts department taxonomy to a Shopping Hub aisle ID.

    Args:
        department: Raw department string or taxonomy tag (e.g. ``"en:beverages"``,
            ``"Food > Dairy & Eggs"``).
        department_path: Optional list of taxonomy hierarchy segments.

    Returns:
        str | None: Valid aisle ID from ``VALID_AISLE_IDS``, or ``None`` if no rule matches.
    """
    dept_str, path = _normalize_department(department, department_path)
    if not dept_str and not path:
        return None
    # Strip Open Food Facts language prefixes (e.g. "en:") and normalize separators.
    cleaned = re.sub(r"\b[a-z]{2}:", "", dept_str, flags=re.IGNORECASE)
    cleaned = re.sub(r"[_-]+", " ", cleaned)
    for aisle_id, pat in _DEPARTMENT_AISLE_RULES:
        if pat.search(cleaned):
            return aisle_id
    # Handle top-level "Home" (only after "Home Improvement" was already caught above)
    if path and path[0].strip().lower() == "home":
        return "household"
    if re.search(r"\bhome\b", cleaned, flags=re.IGNORECASE):
        return "household"
    return None


def _classify_aisle_by_name(name: str, brand: str = "") -> str:
    """Classify an item into an aisle via ordered keyword lookup on name and brand.

    Args:
        name: Product name string.
        brand: Optional product brand string.

    Returns:
        str: Matched aisle ID from ``VALID_AISLE_IDS``, defaulting to ``"other"``.
    """
    text = f" {name} {brand} ".lower()
    text = re.sub(r"[^a-z0-9&\-]+", " ", text)
    for aisle_id, keywords in _AISLE_KEYWORDS:
        for kw in keywords:
            # Multi-word phrases match as substrings; single words require word boundaries
            # to avoid partial-word false positives (e.g. "tea" inside "steak").
            if " " in kw.strip():
                if kw in text:
                    return aisle_id
            else:
                if re.search(rf"\b{re.escape(kw)}\b", text):
                    return aisle_id
    return "other"


def _guess_aisle(name: str, department: Any = "", brand: str = "") -> str:
    """Infer an aisle ID, preferring department taxonomy over name keyword matching.

    Args:
        name: Product name string.
        department: Optional retailer or Open Food Facts department taxonomy value.
        brand: Optional product brand string.

    Returns:
        str: Valid aisle ID from ``VALID_AISLE_IDS``.
    """
    if department:
        mapped = _map_department_to_aisle(department)
        if mapped in VALID_AISLE_IDS:
            return mapped
    return _classify_aisle_by_name(name, brand)


def _classify_aisle(name: str, brand: str = "", department: Any = "") -> str:
    """Backward-compatible wrapper around ``_guess_aisle`` with ``(name, brand, department)`` order.

    Args:
        name: Product name string.
        brand: Optional product brand string.
        department: Optional retailer or Open Food Facts department value.

    Returns:
        str: Valid aisle ID from ``VALID_AISLE_IDS``.
    """
    return _guess_aisle(name, department, brand=brand)


def _normalize_aisle(raw_aisle: Any, name: str = "", brand: str = "", department: Any = "") -> str:
    """Validate an aisle ID, resolve common aliases, or infer one from product metadata.

    Args:
        raw_aisle: Candidate aisle ID or alias (e.g. ``"beverages"``, ``"veggies"``).
        name: Product name fallback used when ``raw_aisle`` is empty or unknown.
        brand: Optional product brand fallback.
        department: Optional department taxonomy fallback.

    Returns:
        str: Valid aisle ID from ``VALID_AISLE_IDS``.
    """
    s = str(raw_aisle or "").strip().lower()
    if s in VALID_AISLE_IDS:
        return s
    # Map common LLM/external-API synonyms onto canonical Shopping Hub aisle IDs.
    aliases = {
        "fruits": "produce",
        "vegetables": "produce",
        "fruit": "produce",
        "veggies": "produce",
        "eggs": "dairy",
        "deli": "meat",
        "seafood": "meat",
        "beverages": "drinks",
        "beverage": "drinks",
        "kids": "snacks",
        "snack": "snacks",
        "cleaning": "household",
        "home": "household",
        "paper": "household",
        "health": "personal",
        "beauty": "personal",
        "pharmacy": "personal",
        "toiletries": "personal",
        "hardware": "other",
        "misc": "other",
    }
    if s in aliases:
        return aliases[s]
    return _guess_aisle(name, department, brand=brand)


def _normalize_store_list(raw: Any, valid_ids: set[str] | None = None) -> list[str]:
    """Normalize CSV or iterable store IDs into a deduplicated, validated list.

    Args:
        raw: Comma-separated store string or iterable of store IDs.
        valid_ids: Optional whitelist of configured store IDs; unknown IDs are dropped.

    Returns:
        list[str]: Ordered, deduplicated store IDs excluding filter sentinels
        (``"all"``, ``"any"``, ``"none"``).
    """
    if isinstance(raw, str):
        parts = [p.strip().lower() for p in raw.split(",") if p.strip()]
    elif isinstance(raw, (list, tuple, set)):
        parts = [str(p).strip().lower() for p in raw if str(p).strip()]
    else:
        parts = []
    out: list[str] = []
    for sid in parts:
        if sid in ("all", "any", "none"):
            continue
        if valid_ids is not None and sid not in valid_ids:
            continue
        if sid not in out:
            out.append(sid)
    return out


def _normalize_store_prices(
    raw: Any,
    default_source: str = "est",
    valid_ids: set[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Parse a per-store price map into validated ``{store_id: {price, source}}`` entries.

    Args:
        raw: Dict or JSON-encoded string mapping store IDs to either a float/string
            price or a ``{"price": ..., "source": "exact"|"est"}`` dict.
        default_source: Fallback source tag (``"est"`` or ``"exact"``) when an entry
            does not explicitly specify ``"exact"``.
        valid_ids: Optional whitelist of configured store IDs.

    Returns:
        dict[str, dict[str, Any]]: Validated mapping containing only positive prices.
    """
    if isinstance(raw, str):
        raw_s = raw.strip()
        if not raw_s:
            return {}
        try:
            raw = json.loads(raw_s)
        except Exception:
            return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for k, v in raw.items():
        sid = str(k or "").strip().lower()
        if not sid or (valid_ids is not None and sid not in valid_ids):
            continue
        if isinstance(v, dict):
            p = _parse_float(v.get("price"))
            src = "exact" if str(v.get("source") or "").strip().lower() == "exact" else default_source
        else:
            p = _parse_float(v)
            src = default_source
        if p is not None and p > 0:
            out[sid] = {"price": p, "source": src}
    return out


_clean_product_url = barcodes_conn.clean_product_url
_clean_image_url = barcodes_conn.clean_image_url


def _normalize_store_urls(
    raw: Any,
    valid_ids: set[str] | None = None,
) -> dict[str, str]:
    """Parse and sanitize a per-store product URL map.

    Args:
        raw: Dict or JSON-encoded string mapping store IDs to product URLs.
        valid_ids: Optional whitelist of configured store IDs.

    Returns:
        dict[str, str]: Mapping of normalized ``store_id`` to sanitized HTTP(S) URL.
    """
    if isinstance(raw, str):
        raw_s = raw.strip()
        if not raw_s:
            return {}
        try:
            raw = json.loads(raw_s)
        except Exception:
            return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for k, v in raw.items():
        sid = str(k or "").strip().lower()
        if not sid or (valid_ids is not None and sid not in valid_ids):
            continue
        url = _clean_product_url(v)
        if url:
            out[sid] = url
    return out


_upc_canonical_key = barcodes_conn.upc_canonical_key
_extract_pure_upc = barcodes_conn.extract_pure_upc
_upc_variants = barcodes_conn.upc_variants


def _derive_item_price(
    price: float | None,
    price_source: str,
    store_prices: dict[str, dict[str, Any]],
    stores: list[str],
) -> tuple[float | None, str]:
    """Resolve an item's effective display unit price and source tag.

    Precedence:
    1. Explicit positive ``price`` argument.
    2. Lowest positive price among the item's assigned ``stores``.
    3. Lowest positive price across all known entries in ``store_prices``.

    Args:
        price: Explicit unit price, or ``None`` to derive from ``store_prices``.
        price_source: Source tag (``"exact"`` or ``"est"``) for ``price``.
        store_prices: Per-store price map ``{store_id: {"price": float, "source": str}}``.
        stores: List of store IDs assigned to the item.

    Returns:
        tuple[float | None, str]: ``(effective_price, effective_source)`` where
        ``effective_source`` is ``"exact"`` or ``"est"``.
    """
    src = "exact" if price_source == "exact" else "est"
    if price is not None and price > 0:
        return round(price, 2), src
    if store_prices:
        # Prefer prices from the item's assigned stores before falling back to any known store.
        preferred = [store_prices[s] for s in stores if s in store_prices and _parse_float(store_prices[s].get("price"))]
        pool = preferred if preferred else list(store_prices.values())
        best_entry: dict[str, Any] | None = None
        for entry in pool:
            p = _parse_float(entry.get("price"))
            if p is None or p <= 0:
                continue
            if best_entry is None or p < float(best_entry["price"]):
                best_entry = {"price": p, "source": "exact" if entry.get("source") == "exact" else "est"}
        if best_entry is not None:
            return float(best_entry["price"]), str(best_entry["source"])
    return None, src


# ---------------------------------------------------------------------------
# Storage Schema, Seed Catalog, Concurrency Lock & Payload Assembly
# ---------------------------------------------------------------------------

def _seed_history() -> dict[str, dict[str, Any]]:
    """Build the initial staple product catalog used when creating a fresh storage file.

    Returns:
        dict[str, dict[str, Any]]: Mapping of normalized product key to full
        history-schema dict seeded with common grocery staples marked ``is_staple=True``.
    """
    now = _now_ts()
    seeds: list[dict[str, Any]] = [
        {
            "name": "Whole Milk",
            "brand": "",
            "aisle": "dairy",
            "qty": "1",
            "stores": ["market32", "aldi"],
            "price": 3.79,
            "store_prices": {
                "market32": {"price": 3.99, "source": "est"},
                "aldi": {"price": 3.29, "source": "est"},
            },
            "count": 8,
        },
        {
            "name": "Eggs",
            "brand": "",
            "aisle": "dairy",
            "qty": "1",
            "stores": ["market32", "aldi"],
            "price": 3.99,
            "store_prices": {
                "market32": {"price": 4.29, "source": "est"},
                "aldi": {"price": 3.49, "source": "est"},
            },
            "count": 7,
        },
        {
            "name": "Bread",
            "brand": "",
            "aisle": "bakery",
            "qty": "1",
            "stores": ["walmart", "target"],
            "price": 3.49,
            "store_prices": {
                "walmart": {"price": 3.29, "source": "est"},
                "target": {"price": 3.69, "source": "est"},
            },
            "count": 7,
        },
        {
            "name": "Bananas",
            "brand": "",
            "aisle": "produce",
            "qty": "1",
            "stores": ["walmart", "aldi"],
            "price": 1.49,
            "store_prices": {
                "walmart": {"price": 1.59, "source": "est"},
                "aldi": {"price": 1.29, "source": "est"},
            },
            "count": 6,
        },
        {
            "name": "Strawberries",
            "brand": "",
            "aisle": "produce",
            "qty": "1",
            "stores": ["market32", "aldi"],
            "price": 3.99,
            "store_prices": {
                "market32": {"price": 4.49, "source": "est"},
                "aldi": {"price": 3.49, "source": "est"},
            },
            "count": 6,
        },
        {
            "name": "Chicken Breast",
            "brand": "",
            "aisle": "meat",
            "qty": "1",
            "stores": ["market32", "bjs"],
            "price": 7.99,
            "store_prices": {
                "market32": {"price": 8.49, "source": "est"},
                "bjs": {"price": 6.99, "source": "est"},
            },
            "count": 6,
        },
        {
            "name": "Greek Yogurt",
            "brand": "",
            "aisle": "dairy",
            "qty": "1",
            "stores": ["market32", "aldi"],
            "price": 4.99,
            "store_prices": {
                "market32": {"price": 5.49, "source": "est"},
                "aldi": {"price": 3.89, "source": "est"},
            },
            "count": 5,
        },
        {
            "name": "Coffee",
            "brand": "",
            "aisle": "drinks",
            "qty": "1",
            "stores": ["market32", "bjs"],
            "price": 9.99,
            "store_prices": {
                "market32": {"price": 10.49, "source": "est"},
                "bjs": {"price": 8.99, "source": "est"},
            },
            "count": 5,
        },
        {
            "name": "Paper Towels",
            "brand": "",
            "aisle": "household",
            "qty": "1",
            "stores": ["bjs", "target"],
            "price": 14.99,
            "store_prices": {
                "bjs": {"price": 13.99, "source": "est"},
                "target": {"price": 15.49, "source": "est"},
            },
            "count": 4,
        },
        {
            "name": "Dishwasher Pods",
            "brand": "",
            "aisle": "household",
            "qty": "1",
            "stores": ["bjs", "target"],
            "price": 15.99,
            "store_prices": {
                "bjs": {"price": 14.99, "source": "est"},
                "target": {"price": 16.49, "source": "est"},
            },
            "count": 4,
        },
        {
            "name": "Goldfish Crackers",
            "brand": "Pepperidge Farm",
            "aisle": "snacks",
            "qty": "1",
            "stores": ["market32", "target"],
            "price": 3.49,
            "store_prices": {
                "market32": {"price": 3.69, "source": "est"},
                "target": {"price": 3.29, "source": "est"},
            },
            "count": 5,
        },
        {
            "name": "Fruit Snacks",
            "brand": "",
            "aisle": "snacks",
            "qty": "1",
            "stores": ["market32", "target"],
            "price": 4.29,
            "store_prices": {
                "market32": {"price": 4.49, "source": "est"},
                "target": {"price": 3.99, "source": "est"},
            },
            "count": 5,
        },
        {
            "name": "Mac & Cheese",
            "brand": "",
            "aisle": "pantry",
            "qty": "1",
            "stores": ["market32", "aldi"],
            "price": 2.98,
            "store_prices": {
                "market32": {"price": 3.18, "source": "est"},
                "aldi": {"price": 2.38, "source": "est"},
            },
            "count": 4,
        },
        {
            "name": "Juice Boxes",
            "brand": "",
            "aisle": "drinks",
            "qty": "1",
            "stores": ["market32", "bjs"],
            "price": 4.49,
            "store_prices": {
                "market32": {"price": 4.79, "source": "est"},
                "bjs": {"price": 3.99, "source": "est"},
            },
            "count": 4,
        },
    ]
    out: dict[str, dict[str, Any]] = {}
    for entry in seeds:
        key = _norm_key(entry["name"])
        seed_qty, _ = _normalize_qty(entry.get("qty"))
        out[key] = {
            "name": entry["name"],
            "brand": entry["brand"],
            "aisle": entry["aisle"],
            "qty": seed_qty,
            "stores": list(entry["stores"]),
            "price": entry["price"],
            "price_source": "est",
            "store_prices": entry["store_prices"],
            "store_urls": {},
            "image_url": "",
            "upc": "",
            "us_item_id": "",
            "department": "",
            "department_path": [],
            "nutrient_claims": [],
            "ingredients": "",
            "allergens": [],
            "count": entry["count"],
            "is_staple": True,
            "last_used": now,
        }
    return out


def _default_storage_payload() -> dict[str, Any]:
    """Build a fresh default Shopping Hub storage document seeded with common staples.

    Returns:
        dict[str, Any]: Storage root dict with keys ``settings``, ``items``,
        ``kids_requests``, ``history``, ``baskets``, and ``trip_history``.
    """
    return {
        "settings": {
            "store_mode": True,
            "auto_price": True,
            "stores": [dict(s) for s in DEFAULT_STORES],
        },
        "items": [],
        "kids_requests": [],
        "history": _seed_history(),
        "baskets": [],
        "trip_history": [],
    }


def _get_lock(hass: HomeAssistant) -> asyncio.Lock:
    """Return the per-HA-instance lock serializing ``shopping_hub.json`` RMW cycles.

    Args:
        hass: Active Home Assistant instance; lock is cached under
            ``hass.data[DOMAIN]["shopping_lock"]``.

    Returns:
        asyncio.Lock: Shared lock guarding storage reads/writes. Callers must
        release it before performing external HTTP/Gemini/Mealie/HA-service I/O.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    lock = domain_data.get("shopping_lock")
    if not isinstance(lock, asyncio.Lock):
        lock = asyncio.Lock()
        domain_data["shopping_lock"] = lock
    return lock


def _normalize_stores_config(raw_stores: Any) -> list[dict[str, str]]:
    """Sanitize configured store definitions, falling back to ``DEFAULT_STORES``.

    Args:
        raw_stores: Raw list of store dicts (each with ``id``, ``name``, ``short``,
            and hex ``color``).

    Returns:
        list[dict[str, str]]: Deduplicated list of normalized store dicts with valid
        slug IDs and hex colors (defaulting to ``"#64748b"`` when invalid).
    """
    if not isinstance(raw_stores, list) or not raw_stores:
        return [dict(s) for s in DEFAULT_STORES]
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw_stores:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()
        raw_id = str(entry.get("id") or "").strip().lower()
        if not raw_id and name:
            # Derive a compact alphanumeric slug when a user adds a store by display name only.
            raw_id = re.sub(r"[^a-z0-9]+", "", name.lower())[:20]
        if not raw_id or raw_id in seen:
            continue
        seen.add(raw_id)
        short = str(entry.get("short") or name or raw_id).strip()[:20]
        color = str(entry.get("color") or "#64748b").strip()
        if not re.match(r"^#[0-9a-fA-F]{3,8}$", color):
            color = "#64748b"
        out.append({
            "id": raw_id,
            "name": name or short,
            "short": short,
            "color": color,
        })
    return out if out else [dict(s) for s in DEFAULT_STORES]


def _normalize_item(it: dict[str, Any], valid_store_ids: set[str]) -> dict[str, Any] | None:
    """Validate and backfill all schema fields for an active shopping list item.

    Args:
        it: Raw active item dict loaded from storage.
        valid_store_ids: Set of configured store IDs allowed in ``stores``,
            ``store_prices``, and ``store_urls``.

    Returns:
        dict[str, Any] | None: Normalized item dict (keys: ``id``, ``name``, ``brand``,
        ``qty``, ``qty_num``, ``aisle``, ``stores``, ``note``, ``price``, ``price_source``,
        ``store_prices``, ``store_urls``, ``image_url``, ``upc``, ``us_item_id``,
        ``department``, ``department_path``, ``nutrient_claims``, ``ingredients``,
        ``allergens``, ``checked``, ``added_by``, ``added_at``, ``todo_uid``), or
        ``None`` if ``name`` is blank.
    """
    name = str(it.get("name") or "").strip()
    if not name:
        return None
    brand = str(it.get("brand") or "").strip()
    qty, qty_num = _normalize_qty(it.get("qty"), it.get("qty_num"))
    department, department_path = _normalize_department(it.get("department"), it.get("department_path"))
    aisle = _normalize_aisle(it.get("aisle"), name, brand, department=department)
    item_stores = _normalize_store_list(it.get("stores"), valid_store_ids)
    sp = _normalize_store_prices(it.get("store_prices"), valid_ids=valid_store_ids)
    su = _normalize_store_urls(it.get("store_urls"), valid_ids=valid_store_ids)
    price, price_source = _derive_item_price(
        _parse_float(it.get("price")),
        str(it.get("price_source") or "est").strip().lower(),
        sp,
        item_stores,
    )
    ingredients = str(it.get("ingredients") or "").strip()
    nutrient_claims = _extract_nutrient_claims("", existing=it.get("nutrient_claims"))
    allergens = _extract_allergens("", existing=it.get("allergens"))
    return {
        "id": str(it.get("id") or _new_id("itm")),
        "name": name,
        "brand": brand,
        "qty": qty,
        "qty_num": qty_num,
        "aisle": aisle,
        "stores": item_stores,
        "note": str(it.get("note") or "").strip(),
        "price": price,
        "price_source": price_source,
        "store_prices": sp,
        "store_urls": su,
        "image_url": str(it.get("image_url") or "").strip(),
        "upc": re.sub(r"\D+", "", str(it.get("upc") or ""))[:14],
        "us_item_id": _normalize_us_item_id(it.get("us_item_id") or it.get("usItemId")),
        "department": department,
        "department_path": department_path,
        "nutrient_claims": nutrient_claims,
        "ingredients": ingredients,
        "allergens": allergens,
        "checked": bool(it.get("checked", False)),
        "added_by": str(it.get("added_by") or env_config.SHOPPING_DEFAULT_USER).strip(),
        "added_at": int(it.get("added_at") or _now_ts()),
        "todo_uid": str(it.get("todo_uid") or "").strip(),
    }


def _normalize_history_entry(k: str, h: dict[str, Any], valid_store_ids: set[str]) -> tuple[str, dict[str, Any]] | None:
    """Validate and normalize a persisted product catalog entry.

    Args:
        k: Storage map key for the catalog entry (used as name fallback).
        h: Raw history entry dict loaded from ``data["history"]``.
        valid_store_ids: Set of configured store IDs allowed on the entry.

    Returns:
        tuple[str, dict[str, Any]] | None: ``(norm_key, entry_dict)`` with all
        catalog metadata fields populated, or ``None`` if neither ``h["name"]``
        nor ``k`` yields a non-empty key.
    """
    hname = str(h.get("name") or k or "").strip()
    hkey = _norm_key(hname or k)
    if not hkey:
        return None
    hbrand = str(h.get("brand") or "").strip()
    department, department_path = _normalize_department(h.get("department"), h.get("department_path"))
    hstores = _normalize_store_list(h.get("stores"), valid_store_ids)
    hsp = _normalize_store_prices(h.get("store_prices"), valid_ids=valid_store_ids)
    hsu = _normalize_store_urls(h.get("store_urls"), valid_ids=valid_store_ids)
    hprice, hpsrc = _derive_item_price(
        _parse_float(h.get("price")),
        str(h.get("price_source") or "est").strip().lower(),
        hsp,
        hstores,
    )
    ingredients = str(h.get("ingredients") or "").strip()
    nutrient_claims = _extract_nutrient_claims("", existing=h.get("nutrient_claims"))
    allergens = _extract_allergens("", existing=h.get("allergens"))
    hqty, _ = _normalize_qty(h.get("qty"))
    return hkey, {
        "name": hname or k,
        "brand": hbrand,
        "aisle": _normalize_aisle(h.get("aisle"), hname, hbrand, department=department),
        "qty": hqty,
        "stores": hstores,
        "price": hprice,
        "price_source": hpsrc,
        "store_prices": hsp,
        "store_urls": hsu,
        "image_url": str(h.get("image_url") or "").strip(),
        "upc": re.sub(r"\D+", "", str(h.get("upc") or ""))[:14],
        "us_item_id": _normalize_us_item_id(h.get("us_item_id") or h.get("usItemId")),
        "department": department,
        "department_path": department_path,
        "nutrient_claims": nutrient_claims,
        "ingredients": ingredients,
        "allergens": allergens,
        "count": max(1, int(h.get("count") or 1)),
        "is_staple": bool(h.get("is_staple", False)),
        "last_used": int(h.get("last_used") or _now_ts()),
    }


def _snapshot_item(
    it: dict[str, Any],
    valid_store_ids: set[str] | None = None,
) -> dict[str, Any] | None:
    """Create a normalized, detached item snapshot for Starter Baskets and trip history.

    Deep-copies nested dicts/lists (``store_prices``, ``store_urls``, ``department_path``,
    ``nutrient_claims``, ``allergens``) and omits transient list state (``id``, ``checked``,
    ``added_by``, ``added_at``, ``todo_uid``).

    Args:
        it: Source item or snapshot dict.
        valid_store_ids: Optional whitelist of configured store IDs.

    Returns:
        dict[str, Any] | None: Detached snapshot dict, or ``None`` if ``it`` is not
        a dict or lacks a non-empty ``name``.
    """
    if not isinstance(it, dict):
        return None
    name = str(it.get("name") or "").strip()
    if not name:
        return None
    brand = str(it.get("brand") or "").strip()
    qty, qty_num = _normalize_qty(it.get("qty"), it.get("qty_num"))
    department, department_path = _normalize_department(it.get("department"), it.get("department_path"))
    aisle = _normalize_aisle(it.get("aisle"), name, brand, department=department)
    item_stores = _normalize_store_list(it.get("stores"), valid_store_ids)
    sp = _normalize_store_prices(it.get("store_prices"), valid_ids=valid_store_ids)
    su = _normalize_store_urls(it.get("store_urls"), valid_ids=valid_store_ids)
    price, price_source = _derive_item_price(
        _parse_float(it.get("price")),
        str(it.get("price_source") or "est").strip().lower(),
        sp,
        item_stores,
    )
    ingredients = str(it.get("ingredients") or "").strip()
    nutrient_claims = _extract_nutrient_claims("", existing=it.get("nutrient_claims"))
    allergens = _extract_allergens("", existing=it.get("allergens"))
    return {
        "name": name,
        "brand": brand,
        "qty": qty,
        "qty_num": qty_num,
        "aisle": aisle,
        "stores": item_stores,
        "price": price,
        "price_source": price_source,
        "store_prices": {sid: dict(val) for sid, val in sp.items()},
        "store_urls": dict(su),
        "image_url": str(it.get("image_url") or "").strip(),
        "upc": re.sub(r"\D+", "", str(it.get("upc") or ""))[:14],
        "us_item_id": _normalize_us_item_id(it.get("us_item_id") or it.get("usItemId")),
        "department": department,
        "department_path": list(department_path),
        "nutrient_claims": list(nutrient_claims),
        "ingredients": ingredients,
        "allergens": list(allergens),
        "note": str(it.get("note") or "").strip(),
    }


def _item_unit_price_for_trip(it: dict[str, Any]) -> float:
    """Resolve the unit price used when totaling a completed shopping trip.

    Prefers an ``"exact"`` per-store price when the item is assigned to a single
    store, otherwise falls back to ``it["price"]`` or ``0.0``.

    Args:
        it: Active item or snapshot dict.

    Returns:
        float: Non-negative unit price (``0.0`` when unpriced).
    """
    stores = it.get("stores") or []
    sp = it.get("store_prices") or {}
    if len(stores) == 1:
        sid = stores[0]
        sp_entry = sp.get(sid)
        if isinstance(sp_entry, dict) and sp_entry.get("source") == "exact":
            sp_p = _parse_float(sp_entry.get("price"))
            if sp_p is not None and sp_p > 0:
                return sp_p
    p = _parse_float(it.get("price"))
    return p if (p is not None and p > 0) else 0.0


def _compute_items_trip_total(items: list[dict[str, Any]]) -> float:
    """Sum quantity-weighted unit prices across a list of shopping items.

    Args:
        items: List of active items or snapshots included in the trip.

    Returns:
        float: Total cost rounded to 2 decimal places.
    """
    total = 0.0
    for it in items:
        _, q_mult = _normalize_qty(it.get("qty"), it.get("qty_num"))
        unit_p = _item_unit_price_for_trip(it)
        total += round(unit_p * q_mult, 2)
    return round(total, 2)


def _normalize_basket(
    raw: dict[str, Any],
    valid_store_ids: set[str],
) -> dict[str, Any] | None:
    """Validate and normalize a reusable Starter Basket and its item snapshots.

    Args:
        raw: Raw basket dict loaded from ``data["baskets"]``.
        valid_store_ids: Set of configured store IDs allowed on the basket and items.

    Returns:
        dict[str, Any] | None: Normalized basket dict (``id``, ``name``, ``emoji``,
        ``store``, ``created_at``, ``updated_at``, ``last_used``, ``items``), or
        ``None`` if ``raw`` is invalid or has an empty name.
    """
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    now = _now_ts()
    emoji = str(raw.get("emoji") or "").strip() or "🧺"
    raw_store = str(raw.get("store") or "").strip().lower()
    store = raw_store if raw_store in valid_store_ids else ""
    raw_items = raw.get("items") if isinstance(raw.get("items"), list) else []
    snaps: list[dict[str, Any]] = []
    for entry in raw_items:
        snap = _snapshot_item(entry, valid_store_ids)
        if snap is not None:
            snaps.append(snap)
    return {
        "id": str(raw.get("id") or _new_id("bsk")).strip() or _new_id("bsk"),
        "name": name,
        "emoji": emoji,
        "store": store,
        "created_at": int(raw.get("created_at") or now),
        "updated_at": int(raw.get("updated_at") or now),
        "last_used": int(raw.get("last_used") or 0),
        "items": snaps,
    }


def _normalize_trip(
    raw: dict[str, Any],
    valid_store_ids: set[str],
) -> dict[str, Any] | None:
    """Validate and normalize a completed shopping trip record.

    Backfills ``store_ids`` from item snapshots and recomputes ``total`` /
    ``item_count`` if omitted.

    Args:
        raw: Raw trip dict loaded from ``data["trip_history"]``.
        valid_store_ids: Set of configured store IDs.

    Returns:
        dict[str, Any] | None: Normalized trip dict (``id``, ``title``, ``store_ids``,
        ``completed_at``, ``completed_by``, ``item_count``, ``total``, ``items``), or
        ``None`` if ``raw`` is not a dict.
    """
    if not isinstance(raw, dict):
        return None
    now = _now_ts()
    raw_items = raw.get("items") if isinstance(raw.get("items"), list) else []
    snaps: list[dict[str, Any]] = []
    for entry in raw_items:
        snap = _snapshot_item(entry, valid_store_ids)
        if snap is not None:
            snaps.append(snap)
    title = str(raw.get("title") or "").strip() or "Shopping Trip"
    store_ids = _normalize_store_list(raw.get("store_ids"), valid_store_ids)
    # Derive store_ids from item snapshots when older trip records lack an explicit list.
    if not store_ids:
        for snap in snaps:
            for sid in snap.get("stores") or []:
                if sid not in store_ids:
                    store_ids.append(sid)
    raw_total = _parse_float(raw.get("total"))
    total = round(raw_total, 2) if raw_total is not None else _compute_items_trip_total(snaps)
    raw_cnt = raw.get("item_count")
    item_count = len(snaps) if snaps else (int(raw_cnt) if isinstance(raw_cnt, int) and raw_cnt >= 0 else 0)
    return {
        "id": str(raw.get("id") or _new_id("trp")).strip() or _new_id("trp"),
        "title": title,
        "store_ids": store_ids,
        "completed_at": int(raw.get("completed_at") or now),
        "completed_by": str(raw.get("completed_by") or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER,
        "item_count": item_count,
        "total": total,
        "items": snaps,
    }


def _normalize_data(raw: Any) -> tuple[dict[str, Any], bool]:
    """Validate and migrate a loaded Shopping Hub storage document in full.

    Re-seeds ``history`` if empty, normalizes all six top-level sections, caps
    ``trip_history`` at 100 entries, and sets ``dirty=True`` whenever structural
    defaults or quantity migrations alter stored fields.

    Args:
        raw: Raw JSON-decoded object loaded from `.storage`.

    Returns:
        tuple[dict[str, Any], bool]: ``(normalized_data, dirty)`` where ``dirty``
        signals to ``_load_data`` that the migrated document should be persisted.
    """
    dirty = False
    if not isinstance(raw, dict) or not raw:
        return _default_storage_payload(), True

    settings = raw.get("settings")
    if not isinstance(settings, dict):
        settings = {}
        dirty = True
    stores = _normalize_stores_config(settings.get("stores"))
    norm_settings = {
        "store_mode": _parse_bool(settings.get("store_mode"), True),
        "auto_price": _parse_bool(settings.get("auto_price"), True),
        "stores": stores,
    }
    valid_store_ids = {s["id"] for s in stores}

    raw_items = raw.get("items")
    if not isinstance(raw_items, list):
        raw_items = []
        dirty = True
    items: list[dict[str, Any]] = []
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        norm_it = _normalize_item(it, valid_store_ids)
        if norm_it is not None:
            # Flag dirty when legacy package-size qty strings are migrated to integer counts.
            if it.get("qty") != norm_it["qty"] or it.get("qty_num") != norm_it["qty_num"]:
                dirty = True
            items.append(norm_it)

    raw_kids = raw.get("kids_requests")
    if not isinstance(raw_kids, list):
        raw_kids = []
        dirty = True
    kids_requests: list[dict[str, Any]] = []
    for req in raw_kids:
        if not isinstance(req, dict):
            continue
        rname = str(req.get("name") or "").strip()
        if not rname:
            continue
        rstatus = str(req.get("status") or "pending").strip().lower()
        if rstatus not in ("pending", "approved", "in_cart", "completed", "dismissed"):
            rstatus = "pending"
        rqty, _ = _normalize_qty(req.get("qty"))
        if req.get("qty") != rqty:
            dirty = True
        kids_requests.append({
            "id": str(req.get("id") or _new_id("req")),
            "name": rname,
            "qty": rqty,
            "note": str(req.get("note") or "").strip(),
            "requested_by": str(req.get("requested_by") or env_config.SHOPPING_DEFAULT_KID).strip(),
            "requested_at": int(req.get("requested_at") or _now_ts()),
            "status": rstatus,
            "linked_item_id": str(req.get("linked_item_id") or "").strip(),
        })

    raw_hist = raw.get("history")
    if not isinstance(raw_hist, dict) or not raw_hist:
        history = _seed_history()
        dirty = True
    else:
        history = {}
        for k, h in raw_hist.items():
            if not isinstance(h, dict):
                continue
            norm_pair = _normalize_history_entry(k, h, valid_store_ids)
            if norm_pair is not None:
                hkey, hval = norm_pair
                if h.get("qty") != hval["qty"]:
                    dirty = True
                history[hkey] = hval

    raw_baskets = raw.get("baskets")
    if not isinstance(raw_baskets, list):
        raw_baskets = []
        dirty = True
    baskets: list[dict[str, Any]] = []
    for b in raw_baskets:
        norm_b = _normalize_basket(b, valid_store_ids)
        if norm_b is not None:
            if isinstance(b, dict) and isinstance(b.get("items"), list):
                for orig_it, snap_it in zip(b["items"], norm_b["items"]):
                    if isinstance(orig_it, dict) and (
                        orig_it.get("qty") != snap_it["qty"] or orig_it.get("qty_num") != snap_it["qty_num"]
                    ):
                        dirty = True
                        break
            baskets.append(norm_b)

    raw_trips = raw.get("trip_history")
    if not isinstance(raw_trips, list):
        raw_trips = []
        dirty = True
    trip_history: list[dict[str, Any]] = []
    for trp in raw_trips[:100]:
        norm_t = _normalize_trip(trp, valid_store_ids)
        if norm_t is not None:
            if isinstance(trp, dict) and isinstance(trp.get("items"), list):
                for orig_it, snap_it in zip(trp["items"], norm_t["items"]):
                    if isinstance(orig_it, dict) and (
                        orig_it.get("qty") != snap_it["qty"] or orig_it.get("qty_num") != snap_it["qty_num"]
                    ):
                        dirty = True
                        break
            trip_history.append(norm_t)

    return {
        "settings": norm_settings,
        "items": items,
        "kids_requests": kids_requests,
        "history": history,
        "baskets": baskets,
        "trip_history": trip_history,
    }, dirty


async def _load_data(hass: HomeAssistant) -> dict[str, Any]:
    """Load and schema-normalize ``shopping_hub.json`` from `.storage`.

    Seeds defaults on first run and atomically persists schema migrations whenever
    ``_normalize_data`` reports ``dirty=True``. Callers should hold ``_get_lock(hass)``.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        dict[str, Any]: Normalized Shopping Hub storage document.
    """
    # Check both the namespaced hub storage path and legacy .storage/shopping_hub.json so
    # existing deployments are never overwritten with seed defaults during path migration.
    prefixed_path = hub_storage_path(hass, STORAGE_FILE)
    legacy_path = hass.config.path(".storage", STORAGE_FILE)
    existed = await hass.async_add_executor_job(
        lambda: os.path.isfile(prefixed_path) or os.path.isfile(legacy_path)
    )
    if not existed:
        data = _default_storage_payload()
        await async_save_storage_json(hass, STORAGE_FILE, data)
        return data
    raw = await async_load_storage_json(hass, STORAGE_FILE, _default_storage_payload)
    data, dirty = _normalize_data(raw)
    if dirty:
        await async_save_storage_json(hass, STORAGE_FILE, data)
    return data


async def _save_data(hass: HomeAssistant, data: dict[str, Any]) -> None:
    """Atomically persist the Shopping Hub storage document to `.storage/home_hub.shopping_hub.json`.

    Args:
        hass: Active Home Assistant instance.
        data: Full Shopping Hub storage dict (caller must hold ``_get_lock(hass)``).

    Returns:
        None
    """
    await async_save_storage_json(hass, STORAGE_FILE, data)


def _update_history_entry(
    data: dict[str, Any],
    *,
    name: str,
    brand: str = "",
    aisle: str = "",
    qty: str = "",
    stores: list[str] | None = None,
    price: float | None = None,
    price_source: str = "est",
    store_prices: dict[str, dict[str, Any]] | None = None,
    store_urls: dict[str, str] | None = None,
    image_url: str = "",
    upc: str = "",
    us_item_id: str = "",
    department: str = "",
    department_path: list[str] | None = None,
    nutrient_claims: list[str] | None = None,
    ingredients: str = "",
    allergens: list[str] | None = None,
    replace_department: bool = False,
    replace_claims: bool = False,
    replace_ingredients: bool = False,
    replace_allergens: bool = False,
    replace_upc: bool = False,
    replace_us_item_id: bool = False,
    increment_count: bool = False,
    is_staple: bool | None = None,
) -> dict[str, Any]:
    """Upsert a product record in ``data["history"]`` with price-precedence preservation.

    Mutates ``data["history"]`` in place. Never downgrades an ``"exact"`` base or
    per-store price with an ``"est"`` estimate, and merges metadata fields additively
    unless the corresponding ``replace_*`` flag is ``True``.

    Args:
        data: Mutable Shopping Hub storage dict.
        name: Product display name (normalized via ``_norm_key`` as the map key).
        brand: Optional brand string.
        aisle: Optional aisle ID (inferred if missing or invalid on create).
        qty: Optional quantity string (normalized to integer count).
        stores: Optional store IDs assigned to the product.
        price: Optional base unit price.
        price_source: ``"exact"`` or ``"est"`` provenance for ``price``.
        store_prices: Optional per-store price map to merge.
        store_urls: Optional per-store product URL map to merge.
        image_url: Optional local or remote thumbnail URL.
        upc: Optional 8-14 digit barcode string.
        us_item_id: Optional retailer item identifier.
        department: Optional department taxonomy string.
        department_path: Optional list of taxonomy hierarchy segments.
        nutrient_claims: Optional list of canonical dietary/nutrient claims.
        ingredients: Optional ingredient list string.
        allergens: Optional list of canonical allergen tokens.
        replace_department: If ``True``, overwrite stored department even with blank.
        replace_claims: If ``True``, replace stored ``nutrient_claims`` instead of unioning.
        replace_ingredients: If ``True``, overwrite stored ``ingredients`` even with blank.
        replace_allergens: If ``True``, replace stored ``allergens`` instead of unioning.
        replace_upc: If ``True``, overwrite stored ``upc`` even with blank.
        replace_us_item_id: If ``True``, overwrite stored ``us_item_id`` even with blank.
        increment_count: If ``True``, increment ``count`` by 1 on existing entries.
        is_staple: Optional explicit staple flag override.

    Returns:
        dict[str, Any]: The created or updated history entry stored in ``data["history"]``.
    """
    key = _norm_key(name)
    hist = data.setdefault("history", {})
    existing = hist.get(key)
    now = _now_ts()
    norm_dept, norm_dept_path = _normalize_department(department, department_path)
    norm_upc = re.sub(r"\D+", "", str(upc or ""))[:14]
    norm_us_id = _normalize_us_item_id(us_item_id)
    norm_ing = str(ingredients or "").strip()
    norm_claims = _extract_nutrient_claims("", existing=nutrient_claims) if nutrient_claims is not None else []
    norm_allergens = _extract_allergens("", existing=allergens) if allergens is not None else []
    norm_qty, _ = _normalize_qty(qty)

    if not isinstance(existing, dict):
        # On insert, infer dietary claims and allergens from text unless explicit lists were forced.
        eff_claims = norm_claims if replace_claims else _extract_nutrient_claims(
            f"{name} {brand} {norm_dept} {norm_ing}",
            existing=norm_claims,
        )
        eff_allergens = norm_allergens if replace_allergens else _extract_allergens(
            norm_ing,
            existing=norm_allergens,
        )
        existing = {
            "name": name,
            "brand": brand,
            "aisle": _normalize_aisle(aisle, name, brand, department=norm_dept),
            "qty": norm_qty,
            "stores": list(stores or []),
            "price": price,
            "price_source": "exact" if price_source == "exact" else "est",
            "store_prices": dict(store_prices or {}),
            "store_urls": _normalize_store_urls(store_urls),
            "image_url": image_url,
            "upc": norm_upc,
            "us_item_id": norm_us_id,
            "department": norm_dept,
            "department_path": norm_dept_path,
            "nutrient_claims": eff_claims,
            "ingredients": norm_ing,
            "allergens": eff_allergens,
            "count": 1,
            "is_staple": bool(is_staple) if is_staple is not None else False,
            "last_used": now,
        }
        hist[key] = existing
        return existing

    existing["name"] = name or existing.get("name", "")
    if brand:
        existing["brand"] = brand
    if aisle and aisle in VALID_AISLE_IDS:
        existing["aisle"] = aisle
    if str(qty or "").strip():
        existing["qty"] = norm_qty
    else:
        existing["qty"], _ = _normalize_qty(existing.get("qty"))
    if stores is not None and len(stores) > 0:
        existing["stores"] = list(stores)
    if store_prices:
        merged_sp = dict(existing.get("store_prices") or {})
        for sid, sp_entry in store_prices.items():
            prev = merged_sp.get(sid)
            # Never downgrade an exact receipt/store-sync price with an AI estimate.
            if prev and prev.get("source") == "exact" and sp_entry.get("source") != "exact":
                continue
            merged_sp[sid] = dict(sp_entry)
        existing["store_prices"] = merged_sp
    if store_urls:
        merged_su = _normalize_store_urls(existing.get("store_urls"))
        merged_su.update(_normalize_store_urls(store_urls))
        existing["store_urls"] = merged_su
    if price is not None and price > 0:
        # Apply the same exact-over-estimate precedence to the top-level display price.
        if price_source == "exact" or existing.get("price_source") != "exact" or not existing.get("price"):
            existing["price"] = round(price, 2)
            existing["price_source"] = "exact" if price_source == "exact" else "est"
    if image_url:
        existing["image_url"] = image_url
    if replace_upc:
        existing["upc"] = norm_upc
    elif norm_upc:
        existing["upc"] = norm_upc
    if replace_us_item_id:
        existing["us_item_id"] = norm_us_id
    elif norm_us_id:
        existing["us_item_id"] = norm_us_id
    if replace_department:
        existing["department"] = norm_dept
        existing["department_path"] = norm_dept_path
    elif norm_dept:
        existing["department"] = norm_dept
        existing["department_path"] = norm_dept_path
    if replace_ingredients:
        existing["ingredients"] = norm_ing
    elif norm_ing:
        existing["ingredients"] = norm_ing
    if replace_claims:
        existing["nutrient_claims"] = norm_claims
    elif norm_claims:
        existing["nutrient_claims"] = _extract_nutrient_claims(
            "",
            existing=list(existing.get("nutrient_claims") or []) + norm_claims,
        )
    if replace_allergens:
        existing["allergens"] = norm_allergens
    elif norm_allergens:
        existing["allergens"] = _extract_allergens(
            "",
            existing=list(existing.get("allergens") or []) + norm_allergens,
        )
    if increment_count:
        existing["count"] = int(existing.get("count") or 0) + 1
    if is_staple is not None:
        existing["is_staple"] = bool(is_staple)
    existing["last_used"] = now
    return existing


def _build_payload(
    data: dict[str, Any],
    *,
    ok: bool = True,
    action_result: Any = None,
    error: str | None = None,
    mealie_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Assemble the full Shopping Hub API response payload with computed totals and UI metadata.

    Attaches live ``is_staple`` flags to active items, computes list/cart/per-store totals,
    sorts ``kids_requests`` by lifecycle status and recency, caps ``history`` at 350 and
    ``trip_history`` at 50 for fast mobile loads, and builds Kid Mode quick-pick chips.

    Args:
        data: Normalized Shopping Hub storage document.
        ok: Operation success flag.
        action_result: Optional command-specific result dict embedded under ``"action_result"``.
        error: Optional error message (included under ``"error"`` only when truthy).
        mealie_info: Optional ``{"configured": bool, "host": str}`` override; defaults
            to cached ``mealie_conn.get_last_mealie_info()``.

    Returns:
        dict[str, Any]: Standard Shopping Hub response dict with keys ``ok``, ``aisles``,
        ``settings``, ``items``, ``kids_requests``, ``kid_quick_picks``,
        ``kid_quick_categories``, ``staples``, ``history``, ``history_total``, ``baskets``,
        ``trip_history``, ``mealie``, ``totals``, ``action_result``, and optional ``error``.
    """
    history_map: dict[str, dict[str, Any]] = data.get("history") or {}
    stores_cfg: list[dict[str, str]] = data.get("settings", {}).get("stores") or []
    items_raw: list[dict[str, Any]] = data.get("items") or []
    kids_raw: list[dict[str, Any]] = data.get("kids_requests") or []

    # Attach live is_staple flag to each item for UI convenience
    items_out: list[dict[str, Any]] = []
    list_total = 0.0
    cart_total = 0.0
    active_count = 0
    cart_count = 0
    by_store: dict[str, dict[str, Any]] = {
        s["id"]: {"count": 0, "total": 0.0} for s in stores_cfg
    }
    by_store["any"] = {"count": 0, "total": 0.0}

    for it in items_raw:
        item_copy = dict(it)
        h_entry = history_map.get(_norm_key(it.get("name")))
        item_copy["is_staple"] = bool(h_entry.get("is_staple")) if isinstance(h_entry, dict) else False
        items_out.append(item_copy)

        _, q_mult = _normalize_qty(it.get("qty"), it.get("qty_num"))
        p = _parse_float(it.get("price"))
        unit_p = p if p is not None else 0.0
        p_val = round(unit_p * q_mult, 2)
        if it.get("checked"):
            cart_count += 1
            cart_total += p_val
        else:
            active_count += 1
            list_total += p_val
            it_stores = it.get("stores") or []
            sp_map = it.get("store_prices") or {}
            if not it_stores:
                by_store["any"]["count"] += 1
                by_store["any"]["total"] = round(by_store["any"]["total"] + p_val, 2)
            else:
                # Multi-store items contribute to each candidate store's estimate so per-store
                # trip budgets reflect what that trip would cost if purchased there.
                for sid in it_stores:
                    if sid not in by_store:
                        by_store[sid] = {"count": 0, "total": 0.0}
                    sp_val = _parse_float((sp_map.get(sid) or {}).get("price")) if isinstance(sp_map.get(sid), dict) else None
                    eff_p = round((sp_val if sp_val is not None else unit_p) * q_mult, 2)
                    by_store[sid]["count"] += 1
                    by_store[sid]["total"] = round(by_store[sid]["total"] + eff_p, 2)

    pending_kids_count = sum(1 for r in kids_raw if r.get("status") == "pending")

    # Sort kids requests: pending first, then approved, then in_cart, then completed, then dismissed (newest first within group)
    status_order = {"pending": 0, "approved": 1, "in_cart": 2, "completed": 3, "dismissed": 4}
    kids_sorted = sorted(
        kids_raw,
        key=lambda r: (status_order.get(str(r.get("status") or ""), 9), -int(r.get("requested_at") or 0)),
    )

    history_list: list[dict[str, Any]] = []
    for k, h in history_map.items():
        if isinstance(h, dict):
            row = dict(h)
            row["key"] = k
            history_list.append(row)

    staples = sorted(
        [h for h in history_list if h.get("is_staple")],
        key=lambda h: (-int(h.get("count") or 0), str(h.get("name") or "").lower()),
    )
    # Cap status payload history at top 350 entries for fast mobile loads; full catalog uses cmd=catalog.
    top_history = sorted(
        history_list,
        key=lambda h: (-int(h.get("count") or 0), -int(h.get("last_used") or 0)),
    )[:350]

    eff_mealie = dict(mealie_info) if isinstance(mealie_info, dict) else mealie_conn.get_last_mealie_info()
    baskets_out: list[dict[str, Any]] = list(data.get("baskets") or [])
    trip_history_out: list[dict[str, Any]] = list((data.get("trip_history") or [])[:50])
    kid_quick_picks = build_kid_quick_picks(history_map, kids_raw)

    payload: dict[str, Any] = {
        "ok": ok,
        "aisles": AISLES,
        "settings": data.get("settings") or {},
        "items": items_out,
        "kids_requests": kids_sorted,
        "kid_quick_picks": kid_quick_picks,
        "kid_quick_categories": list(KID_QUICK_CATEGORIES),
        "staples": staples,
        "history": top_history,
        "history_total": len(history_list),
        "baskets": baskets_out,
        "trip_history": trip_history_out,
        "mealie": eff_mealie,
        "totals": {
            "list_total": round(list_total, 2),
            "cart_total": round(cart_total, 2),
            "active_count": active_count,
            "cart_count": cart_count,
            "pending_kids_count": pending_kids_count,
            "by_store": by_store,
        },
        "action_result": action_result,
    }
    if error:
        payload["error"] = error
    return payload


# ---------------------------------------------------------------------------
# Native Home Assistant todo.shopping_list 2-Way Sync
# ---------------------------------------------------------------------------

async def _fetch_native_todo_items(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Fetch items from HA's ``todo.shopping_list`` with fallback to legacy JSON files.

    First invokes ``todo.get_items`` when ``todo.shopping_list`` is loaded, and if
    unavailable or empty/errored, falls back to reading ``.shopping_list.json`` or
    ``.storage/shopping_list.json`` via the executor thread pool.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        list[dict[str, Any]]: List of HA todo item dicts with ``summary``, ``uid``,
        and ``status`` (``"needs_action"`` or ``"completed"``), or ``[]`` on failure.
    """
    try:
        if hass.states.get(TODO_ENTITY_ID) is not None:
            res = await hass.services.async_call(
                "todo",
                "get_items",
                {"entity_id": TODO_ENTITY_ID},
                blocking=True,
                return_response=True,
            )
            if isinstance(res, dict):
                bucket = res.get(TODO_ENTITY_ID)
                if isinstance(bucket, dict) and isinstance(bucket.get("items"), list):
                    return bucket["items"]
    except Exception as err:
        _LOGGER.debug("todo.get_items(%s) error: %s", TODO_ENTITY_ID, err)

    # Fallback: check HA legacy .shopping_list.json or .storage/shopping_list.json
    def _read_legacy() -> list[dict[str, Any]]:
        """Read legacy HA shopping list JSON files synchronously on the executor thread.

        Returns:
            list[dict[str, Any]]: Legacy entries mapped to ``todo.get_items`` dict shape
            (``summary``, ``uid``, ``status``), or ``[]`` if no readable file exists.
        """
        for rel in (".shopping_list.json", os.path.join(".storage", "shopping_list.json")):
            fp = hass.config.path(rel)
            if not os.path.isfile(fp):
                continue
            try:
                with open(fp, "r", encoding="utf-8-sig") as f:
                    raw = json.load(f)
                if isinstance(raw, list):
                    return [
                        {
                            "summary": str(x.get("name") or "").strip(),
                            "uid": str(x.get("id") or "").strip(),
                            "status": "completed" if x.get("complete") else "needs_action",
                        }
                        for x in raw
                        if isinstance(x, dict) and x.get("name")
                    ]
            except Exception:
                pass
        return []

    try:
        return await hass.async_add_executor_job(_read_legacy)
    except Exception:
        return []


async def _sync_from_todo(hass: HomeAssistant, data: dict[str, Any]) -> bool:
    """Import new ``needs_action`` items from ``todo.shopping_list`` and link ``todo_uid``s.

    Mutates ``data["items"]``, ``data["kids_requests"]``, and ``data["history"]`` in
    place. Links unlinked items by normalized name, mirrors completion back ONLY when
    linked by exact ``todo_uid``, and enriches newly imported voice/HA entries from
    local product history.

    Args:
        hass: Active Home Assistant instance.
        data: Mutable Shopping Hub storage dict (caller must hold ``_get_lock(hass)``).

    Returns:
        bool: ``True`` if any item was linked, checked, or imported so caller persists ``data``.
    """
    todo_items = await _fetch_native_todo_items(hass)
    if not todo_items:
        return False

    dirty = False
    items = data.setdefault("items", [])
    history = data.setdefault("history", {})
    valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}

    by_uid: dict[str, dict[str, Any]] = {}
    by_name: dict[str, dict[str, Any]] = {}
    for it in items:
        if it.get("todo_uid"):
            by_uid[str(it["todo_uid"])] = it
        by_name[_norm_key(it.get("name"))] = it

    for t in todo_items:
        if not isinstance(t, dict):
            continue
        summary = str(t.get("summary") or t.get("name") or "").strip()
        uid = str(t.get("uid") or t.get("id") or "").strip()
        status = str(t.get("status") or ("completed" if t.get("complete") else "needs_action")).strip().lower()
        if not summary:
            continue

        matched = by_uid.get(uid) if uid else None
        if matched is None:
            parsed_name, _, _ = _parse_qty_from_name(summary)
            matched = by_name.get(_norm_key(summary)) or by_name.get(_norm_key(parsed_name))
            if matched is not None and uid and not matched.get("todo_uid"):
                # Backfill todo_uid on name-matched items so future completions sync reliably.
                matched["todo_uid"] = uid
                by_uid[uid] = matched
                dirty = True

        if matched is not None:
            # Only mirror completion when explicitly linked by todo_uid
            if uid and matched.get("todo_uid") == uid and status == "completed" and not matched.get("checked"):
                matched["checked"] = True
                for req in data.get("kids_requests") or []:
                    if req.get("linked_item_id") == matched["id"]:
                        req["status"] = "in_cart"
                dirty = True
            continue

        if status != "needs_action":
            continue

        # Hydrate newly discovered voice/HA todo additions with learned aisle, prices, and metadata.
        parsed_name, parsed_qty, parsed_qty_num = _parse_qty_from_name(summary)
        had_prefix_qty = parsed_name != re.sub(r"\s+", " ", summary)
        h_entry = history.get(_norm_key(parsed_name)) or history.get(_norm_key(summary))
        learned_dept, learned_dept_path = _normalize_department(
            h_entry.get("department") if isinstance(h_entry, dict) else "",
            h_entry.get("department_path") if isinstance(h_entry, dict) else None,
        )
        learned_brand = str(h_entry.get("brand") or "") if isinstance(h_entry, dict) else ""
        aisle = (
            str(h_entry.get("aisle"))
            if isinstance(h_entry, dict) and h_entry.get("aisle") in VALID_AISLE_IDS
            else _guess_aisle(parsed_name, learned_dept, brand=learned_brand)
        )
        learned_stores = _normalize_store_list(h_entry.get("stores"), valid_store_ids) if isinstance(h_entry, dict) else []
        learned_sp = _normalize_store_prices(h_entry.get("store_prices"), valid_ids=valid_store_ids) if isinstance(h_entry, dict) else {}
        learned_su = _normalize_store_urls(h_entry.get("store_urls"), valid_ids=valid_store_ids) if isinstance(h_entry, dict) else {}
        learned_price = _parse_float(h_entry.get("price")) if isinstance(h_entry, dict) else None
        learned_src = str(h_entry.get("price_source") or "est") if isinstance(h_entry, dict) else "est"
        eff_price, eff_src = _derive_item_price(learned_price, learned_src, learned_sp, learned_stores)
        if had_prefix_qty:
            learned_qty, learned_qty_num = parsed_qty, parsed_qty_num
        else:
            learned_qty, learned_qty_num = _normalize_qty(h_entry.get("qty") if isinstance(h_entry, dict) else "1")
        learned_ingredients = str(h_entry.get("ingredients") or "") if isinstance(h_entry, dict) else ""
        learned_claims = _extract_nutrient_claims(
            f"{parsed_name} {learned_brand} {learned_dept} {learned_ingredients}",
            existing=h_entry.get("nutrient_claims") if isinstance(h_entry, dict) else None,
        )
        learned_allergens = _extract_allergens(
            learned_ingredients,
            existing=h_entry.get("allergens") if isinstance(h_entry, dict) else None,
        )
        learned_upc = re.sub(r"\D+", "", str(h_entry.get("upc") or ""))[:14] if isinstance(h_entry, dict) else ""
        learned_us_id = _normalize_us_item_id(h_entry.get("us_item_id") if isinstance(h_entry, dict) else "")

        new_item: dict[str, Any] = {
            "id": _new_id("itm"),
            "name": parsed_name,
            "brand": learned_brand,
            "qty": learned_qty,
            "qty_num": learned_qty_num,
            "aisle": aisle,
            "stores": learned_stores,
            "note": "",
            "price": eff_price,
            "price_source": eff_src,
            "store_prices": learned_sp,
            "store_urls": learned_su,
            "image_url": str(h_entry.get("image_url") or "") if isinstance(h_entry, dict) else "",
            "upc": learned_upc,
            "us_item_id": learned_us_id,
            "department": learned_dept,
            "department_path": learned_dept_path,
            "nutrient_claims": learned_claims,
            "ingredients": learned_ingredients,
            "allergens": learned_allergens,
            "checked": False,
            "added_by": "Voice / HA",
            "added_at": _now_ts(),
            "todo_uid": uid,
        }
        items.append(new_item)
        if uid:
            by_uid[uid] = new_item
        by_name[_norm_key(parsed_name)] = new_item
        _update_history_entry(
            data,
            name=new_item["name"],
            brand=new_item["brand"],
            aisle=new_item["aisle"],
            qty=new_item["qty"],
            stores=new_item["stores"],
            price=new_item["price"],
            price_source=new_item["price_source"],
            store_prices=new_item["store_prices"],
            store_urls=new_item["store_urls"],
            image_url=new_item["image_url"],
            upc=new_item["upc"],
            us_item_id=new_item["us_item_id"],
            department=new_item["department"],
            department_path=new_item["department_path"],
            nutrient_claims=new_item["nutrient_claims"],
            ingredients=new_item["ingredients"],
            allergens=new_item["allergens"],
            increment_count=True,
        )
        dirty = True

    return dirty


async def _todo_add_item(hass: HomeAssistant, name: str) -> None:
    """Mirror a newly added Shopping Hub item into HA's native ``todo.shopping_list``.

    No-ops silently when ``todo.shopping_list`` is absent or the service call fails.
    Intended to be called outside ``_get_lock(hass)``.

    Args:
        hass: Active Home Assistant instance.
        name: Display name of the item to append to ``todo.shopping_list``.

    Returns:
        None
    """
    if not name or hass.states.get(TODO_ENTITY_ID) is None:
        return
    try:
        await hass.services.async_call(
            "todo",
            "add_item",
            {"entity_id": TODO_ENTITY_ID, "item": name},
            blocking=True,
        )
    except Exception as err:
        _LOGGER.debug("todo.add_item(%s) error: %s", name, err)


async def _todo_update_item(hass: HomeAssistant, item: dict[str, Any], checked: bool) -> None:
    """Sync an item's checked state to ``todo.shopping_list``.

    Tries the item's linked ``todo_uid`` first before falling back to its ``name``.
    Intended to be called outside ``_get_lock(hass)``; errors are swallowed and logged.

    Args:
        hass: Active Home Assistant instance.
        item: Shopping Hub item dict containing ``todo_uid`` and/or ``name``.
        checked: ``True`` to mark ``"completed"``, ``False`` to mark ``"needs_action"``.

    Returns:
        None
    """
    if hass.states.get(TODO_ENTITY_ID) is None:
        return
    status = "completed" if checked else "needs_action"
    # Prefer the exact HA todo UID when linked; fall back to item summary for unlinked entries.
    targets = [t for t in (item.get("todo_uid"), item.get("name")) if t]
    for target in targets:
        try:
            await hass.services.async_call(
                "todo",
                "update_item",
                {"entity_id": TODO_ENTITY_ID, "item": target, "status": status},
                blocking=True,
            )
            return
        except Exception as err:
            _LOGGER.debug("todo.update_item(%s -> %s) error: %s", target, status, err)


async def _todo_remove_item(hass: HomeAssistant, item: dict[str, Any]) -> None:
    """Remove an item from ``todo.shopping_list``.

    Tries the item's linked ``todo_uid`` first before falling back to its ``name``.
    Intended to be called outside ``_get_lock(hass)``; errors are swallowed and logged.

    Args:
        hass: Active Home Assistant instance.
        item: Shopping Hub item dict containing ``todo_uid`` and/or ``name``.

    Returns:
        None
    """
    if hass.states.get(TODO_ENTITY_ID) is None:
        return
    # Try exact UID before summary fallback in case the item was renamed locally.
    targets = [t for t in (item.get("todo_uid"), item.get("name")) if t]
    for target in targets:
        try:
            await hass.services.async_call(
                "todo",
                "remove_item",
                {"entity_id": TODO_ENTITY_ID, "item": target},
                blocking=True,
            )
            return
        except Exception as err:
            _LOGGER.debug("todo.remove_item(%s) error: %s", target, err)


async def _todo_remove_completed(hass: HomeAssistant) -> None:
    """Prune all completed entries from HA's native ``todo.shopping_list``.

    Called outside ``_get_lock(hass)`` after ``clear_checked`` or ``complete_trip``.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None
    """
    if hass.states.get(TODO_ENTITY_ID) is None:
        return
    try:
        await hass.services.async_call(
            "todo",
            "remove_completed_items",
            {"entity_id": TODO_ENTITY_ID},
            blocking=True,
        )
    except Exception as err:
        _LOGGER.debug("todo.remove_completed_items error: %s", err)


# ---------------------------------------------------------------------------
# Gemini API + External Barcode Connectors (delegated to home_hub.connections)
# ---------------------------------------------------------------------------

_get_gemini_api_key = gemini_conn.get_gemini_api_key
_strip_json_fences = gemini_conn.strip_json_fences


async def _call_gemini_json(
    hass: HomeAssistant,
    parts: list[dict[str, Any]],
    *,
    timeout_sec: float = 25.0,
) -> tuple[Any | None, str | None]:
    """Adapt legacy raw Gemini ``parts`` payloads to ``gemini_conn.async_gemini_generate_json``.

    Args:
        hass: Active Home Assistant instance.
        parts: List of Gemini content part dicts (``{"text": ...}`` and/or
            ``{"inline_data": {"data": ..., "mime_type": ...}}``).
        timeout_sec: HTTP timeout in seconds forwarded to the Gemini connector.

    Returns:
        tuple[Any | None, str | None]: ``(parsed_json, error_message)`` from
        ``gemini_conn.async_gemini_generate_json``.
    """
    prompt_chunks: list[str] = []
    img_b64 = ""
    img_mime = "image/jpeg"
    extra: list[dict[str, Any]] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        # Concatenate leading text chunks and extract the first inline image; preserve
        # any subsequent/non-standard parts in `extra_parts` to maintain part ordering.
        if "text" in part and not extra:
            prompt_chunks.append(str(part.get("text") or ""))
        elif "inline_data" in part and not img_b64 and isinstance(part["inline_data"], dict):
            img_b64 = str(part["inline_data"].get("data") or "")
            img_mime = str(part["inline_data"].get("mime_type") or "image/jpeg")
        else:
            extra.append(part)
    return await gemini_conn.async_gemini_generate_json(
        hass,
        "\n".join(prompt_chunks),
        image_b64=img_b64,
        mime_type=img_mime,
        models=GEMINI_MODELS,
        timeout=timeout_sec,
        temperature=0.2,
        extra_parts=extra or None,
    )


async def _lookup_prices_gemini(
    hass: HomeAssistant,
    *,
    name: str,
    qty: str,
    brand: str,
    stores_cfg: list[dict[str, str]],
    target_stores: list[str],
) -> dict[str, Any]:
    """Query Gemini for regional shelf price estimates, aisle classification, and store picks.

    Args:
        hass: Active Home Assistant instance.
        name: Product display name.
        qty: Quantity string (note: prompt asks for single-unit shelf price).
        brand: Optional brand string.
        stores_cfg: Configured store list from ``settings["stores"]``.
        target_stores: Preferred store IDs to price; defaults to the first 4 stores.

    Returns:
        dict[str, Any]: On success, ``{"ok": True, "est_price": float | None,
        "price_source": "est", "aisle": str, "suggested_stores": list[str],
        "store_prices": dict}``; on failure, ``{"ok": False, "error": str}``.
    """
    valid_ids = {s["id"] for s in stores_cfg}
    store_desc = ", ".join(f"{s['id']} ({s['name']})" for s in stores_cfg)
    req_stores = target_stores if target_stores else [s["id"] for s in stores_cfg][:4]
    region = env_config.SHOPPING_PRICE_REGION or "United States"
    prompt = (
        f"Estimate realistic 2026 retail shelf prices in {region} (USD) "
        f"for this shopping item:\n"
        f"- Item: {name}\n"
        f"- Brand: {brand or 'generic / popular brand'}\n"
        "- Quantity: 1 unit / standard single package (return unit shelf price for 1 item)\n"
        f"- Requested store IDs to price: {', '.join(req_stores)}\n"
        f"- All available store IDs: {store_desc}\n\n"
        "Return strict JSON with this exact shape:\n"
        '{\n'
        '  "est_price": 3.79,\n'
        '  "aisle": "dairy",\n'
        '  "suggested_stores": ["walmart", "aldi"],\n'
        '  "store_prices": { "walmart": 3.89, "aldi": 3.29 }\n'
        '}\n'
        f"Rules: aisle must be one of {sorted(VALID_AISLE_IDS)}. "
        "est_price and store_prices must be realistic USD numbers for the stated quantity (not per-unit if a multi-pack/lb weight is given). "
        "Include 2 to 4 relevant store_prices using only available store IDs."
    )
    parsed, err = await gemini_conn.async_gemini_generate_json(hass, prompt, timeout=18.0)
    if err or not isinstance(parsed, dict):
        return {"ok": False, "error": err or "Invalid Gemini response"}

    sp = _normalize_store_prices(parsed.get("store_prices"), default_source="est", valid_ids=valid_ids)
    suggested = _normalize_store_list(parsed.get("suggested_stores"), valid_ids)
    if not suggested and sp:
        suggested = list(sp.keys())[:2]
    est_price, _ = _derive_item_price(_parse_float(parsed.get("est_price")), "est", sp, suggested)
    aisle = _normalize_aisle(parsed.get("aisle"), name, brand)
    return {
        "ok": True,
        "est_price": est_price,
        "price_source": "est",
        "aisle": aisle,
        "suggested_stores": suggested,
        "store_prices": sp,
    }


async def _bg_auto_price_item(hass: HomeAssistant, item_id: str) -> None:
    """Background task that populates AI price estimates after an instant quick-add.

    Uses a split-lock pattern: reads item metadata under ``_get_lock(hass)``, releases
    the lock during the Gemini HTTP call, then re-acquires the lock and aborts if the
    item was deleted or already received an ``"exact"`` price in the interim. Updates
    both the active item and ``data["history"]``, then persists to `.storage`.

    Args:
        hass: Active Home Assistant instance.
        item_id: Target active item ID in ``data["items"]``.

    Returns:
        None
    """
    try:
        async with _get_lock(hass):
            data = await _load_data(hass)
            if not data.get("settings", {}).get("auto_price", True):
                return
            target = next((it for it in data.get("items") or [] if it.get("id") == item_id), None)
            if target is None or target.get("price") is not None:
                return
            name = target["name"]
            qty = target.get("qty") or ""
            brand = target.get("brand") or ""
            stores_cfg = list(data.get("settings", {}).get("stores") or [])
            item_stores = list(target.get("stores") or [])

        # Release shopping_lock during the external Gemini call, then re-acquire and re-check
        # that the item still exists and has not acquired an exact price in the meantime.
        res = await _lookup_prices_gemini(
            hass,
            name=name,
            qty=qty,
            brand=brand,
            stores_cfg=stores_cfg,
            target_stores=item_stores,
        )
        if not res.get("ok"):
            return

        async with _get_lock(hass):
            data = await _load_data(hass)
            target = next((it for it in data.get("items") or [] if it.get("id") == item_id), None)
            if target is None:
                return
            if target.get("price_source") == "exact" and target.get("price"):
                return
            sp = dict(target.get("store_prices") or {})
            for sid, sp_entry in (res.get("store_prices") or {}).items():
                # Never clobber an exact per-store price with a background AI estimate.
                if sid not in sp or sp[sid].get("source") != "exact":
                    sp[sid] = sp_entry
            target["store_prices"] = sp
            if not target.get("stores") and res.get("suggested_stores"):
                target["stores"] = list(res["suggested_stores"])
            eff_price, eff_src = _derive_item_price(
                res.get("est_price"),
                "est",
                sp,
                target.get("stores") or [],
            )
            if eff_price is not None:
                target["price"] = eff_price
                target["price_source"] = eff_src
            _update_history_entry(
                data,
                name=target["name"],
                brand=target.get("brand") or "",
                aisle=target.get("aisle") or "other",
                qty=target.get("qty") or "",
                stores=target.get("stores") or [],
                price=target.get("price"),
                price_source=target.get("price_source") or "est",
                store_prices=target.get("store_prices") or {},
                image_url=target.get("image_url") or "",
            )
            await _save_data(hass, data)
    except Exception as err:
        _LOGGER.debug("Background auto-price error for %s: %s", item_id, err)


async def _suggest_meal_items_gemini(
    hass: HomeAssistant,
    meal: str,
    stores_cfg: list[dict[str, str]],
) -> tuple[list[dict[str, Any]], str | None]:
    """Ask Gemini for a structured grocery ingredient list for a meal name.

    Args:
        hass: Active Home Assistant instance.
        meal: Free-text meal description (e.g. ``"Taco Tuesday"``).
        stores_cfg: Configured store list from ``settings["stores"]``.

    Returns:
        tuple[list[dict[str, Any]], str | None]: ``(suggestions, error)`` where each
        suggestion dict has ``name``, ``qty``, ``aisle``, ``est_price``, and
        ``suggested_stores``. On failure, returns ``([], error_str)``.
    """
    valid_ids = {s["id"] for s in stores_cfg}
    store_desc = ", ".join(f"{s['id']} ({s['name']})" for s in stores_cfg)
    region = env_config.SHOPPING_PRICE_REGION or "United States"
    prompt = (
        f"Generate a practical family grocery shopping ingredient list for: {meal}\n"
        f"Use realistic 2026 {region} retail prices (USD).\n"
        f"Available store IDs: {store_desc}\n"
        f"Valid aisle IDs: {sorted(VALID_AISLE_IDS)}\n\n"
        "Return strict JSON:\n"
        '{\n'
        '  "meal": "Taco Tuesday",\n'
        '  "suggestions": [\n'
        '    {\n'
        '      "name": "Ground Beef (1.5 lbs)",\n'
        '      "qty": "1",\n'
        '      "aisle": "meat",\n'
        '      "est_price": 8.49,\n'
        '      "suggested_stores": ["market32", "aldi"]\n'
        '    }\n'
        '  ]\n'
        '}\n'
        "Return 6 to 12 practical ingredients (skip tap water / basic salt unless essential). qty must be a simple integer purchase count like '1' or '2'."
    )
    parsed, err = await gemini_conn.async_gemini_generate_json(hass, prompt, timeout=22.0)
    if err or not isinstance(parsed, dict):
        return [], err or "Invalid Gemini meal response"

    raw_sugg = parsed.get("suggestions")
    if not isinstance(raw_sugg, list):
        return [], "No suggestions returned"

    out: list[dict[str, Any]] = []
    for entry in raw_sugg:
        if not isinstance(entry, dict):
            continue
        iname = str(entry.get("name") or "").strip()
        if not iname:
            continue
        iqty, _ = _normalize_qty(entry.get("qty"))
        iaisle = _normalize_aisle(entry.get("aisle"), iname)
        iprice = _parse_float(entry.get("est_price"))
        istores = _normalize_store_list(entry.get("suggested_stores"), valid_ids)
        if not istores:
            # Ensure every suggestion has a default primary store when Gemini omits valid IDs.
            istores = ["market32"] if "market32" in valid_ids else ([stores_cfg[0]["id"]] if stores_cfg else [])
        out.append({
            "name": iname,
            "qty": iqty,
            "aisle": iaisle,
            "est_price": iprice,
            "suggested_stores": istores,
        })
    return out, None


# ---------------------------------------------------------------------------
# Multi-Source Barcode/UPC Lookup & Gemini Vision Scanner
# ---------------------------------------------------------------------------

_save_image_bytes_sync = barcodes_conn.save_image_bytes_sync
_parse_off_product = barcodes_conn.parse_off_product
_lookup_open_food_facts = barcodes_conn.async_lookup_open_food_facts
_match_merchant_store_id = barcodes_conn.match_merchant_store_id
_cache_upc_image = barcodes_conn.cache_upc_image


async def _enrich_from_open_food_facts(
    hass: HomeAssistant,
    upc: str,
    slug: str,
) -> dict[str, Any]:
    """Query Open Food Facts by UPC for official product photo and nutrition metadata.

    Args:
        hass: Active Home Assistant instance.
        upc: 8-14 digit barcode string.
        slug: Deterministic filename stem used when caching the product image locally.

    Returns:
        dict[str, Any]: Parsed Open Food Facts payload from
        ``barcodes_conn.async_lookup_open_food_facts`` (includes ``found`` flag).
    """
    return await barcodes_conn.async_lookup_open_food_facts(hass, upc=upc, slug=slug, download_image=True)


async def async_lookup_upc_full(
    hass: HomeAssistant,
    upc: str,
    data: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Resolve a UPC/EAN barcode via a 4-tier lookup cascade.

    Order of sources:
    1. Local ``data["history"]`` (0 ms, preserves exact per-store prices & ``us_item_id``).
    2. Open Food Facts v2 API.
    3. UPCitemdb API.
    4. Open Products / Beauty Facts v2 APIs (delegated to ``barcodes_conn``).

    Args:
        hass: Active Home Assistant instance.
        upc: Raw barcode string (non-digits stripped; must be 8-14 digits).
        data: Optional pre-loaded storage snapshot; loaded under ``_get_lock(hass)``
            if omitted.

    Returns:
        dict[str, Any] | None: Normalized product metadata dict (keys include ``source``,
        ``name``, ``brand``, ``aisle``, ``stores``, ``price``, ``price_source``,
        ``store_prices``, ``store_urls``, ``image_url``, ``upc``, ``us_item_id``,
        ``department``, ``department_path``, ``nutrient_claims``, ``ingredients``,
        ``allergens``), or ``None`` if invalid or not found across all sources.
    """
    digits = re.sub(r"\D+", "", str(upc or ""))
    if not (8 <= len(digits) <= 14):
        return None
    variants = _upc_variants(digits)
    if not variants:
        return None

    # Source 1: Local History Match (0ms, exact store prices & us_item_id)
    local_data = data
    if local_data is None:
        async with _get_lock(hass):
            local_data = await _load_data(hass)
    hist = local_data.get("history") if isinstance(local_data, dict) else {}
    if isinstance(hist, dict) and hist:
        hist_by_upc = _index_history_by_upc(hist)
        matched_hist: tuple[str, dict[str, Any]] | None = None
        for v in variants:
            if v in hist_by_upc:
                matched_hist = hist_by_upc[v]
                break
            canon = _upc_canonical_key(v)
            if canon and canon in hist_by_upc:
                matched_hist = hist_by_upc[canon]
                break
        if matched_hist is not None:
            hkey, h_entry = matched_hist
            h_name = str(h_entry.get("name") or "").strip()
            # Ignore stale history rows whose name is still an unresolved raw barcode string.
            if h_name and not _extract_pure_upc(h_name):
                h_brand = str(h_entry.get("brand") or "").strip()
                h_dept, h_dept_path = _normalize_department(
                    h_entry.get("department"),
                    h_entry.get("department_path"),
                )
                return {
                    "source": "history",
                    "name": h_name,
                    "brand": h_brand,
                    "aisle": _normalize_aisle(h_entry.get("aisle"), h_name, h_brand, department=h_dept),
                    "stores": list(h_entry.get("stores") or []),
                    "price": _parse_float(h_entry.get("price")),
                    "price_source": str(h_entry.get("price_source") or "est"),
                    "store_prices": {
                        str(sid): dict(val)
                        for sid, val in (h_entry.get("store_prices") or {}).items()
                        if isinstance(val, dict)
                    },
                    "store_urls": _normalize_store_urls(h_entry.get("store_urls")),
                    "image_url": str(h_entry.get("image_url") or "").strip(),
                    "upc": str(h_entry.get("upc") or digits).strip() or digits,
                    "us_item_id": _normalize_us_item_id(h_entry.get("us_item_id") or h_entry.get("usItemId")),
                    "department": h_dept,
                    "department_path": h_dept_path,
                    "nutrient_claims": list(h_entry.get("nutrient_claims") or []),
                    "ingredients": str(h_entry.get("ingredients") or "").strip(),
                    "allergens": list(h_entry.get("allergens") or []),
                    "history_key": hkey,
                }

    # Sources 2-4: Open Food Facts v2 -> UPCitemdb -> Open Products/Beauty Facts v2
    return await barcodes_conn.async_lookup_external_upc(
        hass,
        digits,
        classify_aisle=lambda name, dept, brand: _guess_aisle(name, dept, brand=brand),
    )


_lookup_upc_full = async_lookup_upc_full


async def async_scan_image(
    hass: HomeAssistant,
    image_b64: str,
    mode: str = "auto",
) -> dict[str, Any]:
    """Scan a product photo, barcode, receipt, or handwritten list via Gemini Vision + UPC lookup.

    Decodes the base64 payload (stripping optional ``data:image/...;base64,`` headers),
    queries Gemini Vision outside ``_get_lock(hass)``, enriches any detected UPC via
    ``async_lookup_upc_full``, and caches the uploaded JPEG under
    ``www/hub/assets/shopping/`` for single-product/barcode scans lacking a catalog photo.

    Args:
        hass: Active Home Assistant instance.
        image_b64: Base64-encoded image string or data URI (>= 128 decoded bytes).
        mode: Optional scan hint (``"auto"``, ``"product"``, ``"barcode"``,
            ``"receipt"``, or ``"list"``).

    Returns:
        dict[str, Any]: Dict with keys ``ok``, ``scan_type``, ``store_detected``,
        ``items`` (list of normalized candidate item dicts), and ``error`` on failure.
    """
    raw_b64 = str(image_b64 or "").strip()
    if not raw_b64:
        return {
            "ok": False,
            "error": "No image data provided",
            "scan_type": "unknown",
            "store_detected": "",
            "items": [],
        }

    mime_type = "image/jpeg"
    m_data = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", raw_b64, re.DOTALL)
    if m_data:
        mime_type = m_data.group(1).lower()
        if mime_type == "image/jpg":
            mime_type = "image/jpeg"
        clean_b64 = re.sub(r"\s+", "", m_data.group(2))
    else:
        clean_b64 = re.sub(r"\s+", "", raw_b64)

    try:
        img_bytes = base64.b64decode(clean_b64, validate=False)
    except Exception as err:
        return {
            "ok": False,
            "error": f"Invalid base64 image: {err}",
            "scan_type": "unknown",
            "store_detected": "",
            "items": [],
        }
    if len(img_bytes) < 128:
        return {
            "ok": False,
            "error": "Image payload too small",
            "scan_type": "unknown",
            "store_detected": "",
            "items": [],
        }

    async with _get_lock(hass):
        data = await _load_data(hass)
        stores_cfg = list(data.get("settings", {}).get("stores") or [])
    valid_store_ids = {s["id"] for s in stores_cfg}
    store_desc = ", ".join(f"{s['id']} ({s['name']})" for s in stores_cfg)

    mode_clean = str(mode or "auto").strip().lower()
    mode_hint = (
        f"User scan mode hint: {mode_clean}. "
        if mode_clean in ("product", "barcode", "receipt", "list")
        else "Auto-detect whether this image is a single product, barcode, store receipt, or shopping list. "
    )
    region = env_config.SHOPPING_PRICE_REGION or "United States"
    prompt = (
        f"You are a smart family grocery & shopping scanner for {region}.\n"
        f"{mode_hint}\n"
        f"Available store IDs: {store_desc}\n"
        f"Valid aisle IDs: {sorted(VALID_AISLE_IDS)}\n\n"
        "Analyze the image and return strict JSON with this exact schema:\n"
        '{\n'
        '  "scan_type": "product|barcode|receipt|list",\n'
        '  "store_detected": "<store_id or empty string>",\n'
        '  "items": [\n'
        '    {\n'
        '      "name": "Whole Milk, 1 gal",\n'
        '      "brand": "Stewart\'s",\n'
        '      "qty": "1",\n'
        '      "aisle": "dairy",\n'
        '      "upc": "012345678901",\n'
        '      "est_price": 3.79,\n'
        '      "price_source": "est|exact",\n'
        '      "suggested_stores": ["market32", "aldi"],\n'
        '      "store_prices": { "market32": 3.99, "aldi": 3.29 },\n'
        '      "note": ""\n'
        '    }\n'
        '  ]\n'
        '}\n'
        "Rules:\n"
        "- If this is a store receipt: extract every purchased grocery/household item (skip tax, subtotal, change, card lines), "
        "expand receipt abbreviations into clean readable item names, set price_source to 'exact' with the printed price, "
        "set store_detected to the matching available store ID (e.g. Walmart -> walmart, Target -> target, Costco -> costco), "
        "and include store_detected in suggested_stores and store_prices.\n"
        "- If this is a product or barcode: read any visible UPC/EAN digits into upc (digits only, 8-14 chars), identify brand, product name (include package size in name if helpful), set qty to '1' (simple purchase count), "
        "and estimate realistic Upstate NY prices (price_source: 'est') across 2-3 likely stores.\n"
        "- If this is a handwritten or printed list: extract every item cleanly with realistic Upstate NY estimated prices and integer purchase count qty ('1', '2', etc.).\n"
        "- Only use valid aisle IDs and available store IDs."
    )

    parsed, err = await gemini_conn.async_gemini_generate_json(
        hass,
        prompt,
        image_b64=clean_b64,
        mime_type=mime_type,
        timeout=35.0,
    )
    if err or not isinstance(parsed, dict):
        return {
            "ok": False,
            "error": err or "Could not analyze image",
            "scan_type": "unknown",
            "store_detected": "",
            "items": [],
        }

    scan_type = str(parsed.get("scan_type") or "product").strip().lower()
    if scan_type not in ("product", "barcode", "receipt", "list"):
        scan_type = "product"
    store_detected = str(parsed.get("store_detected") or "").strip().lower()
    if store_detected not in valid_store_ids:
        store_detected = ""

    raw_items = parsed.get("items")
    if not isinstance(raw_items, list):
        raw_items = []

    out_items: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            continue
        iname = str(entry.get("name") or "").strip()
        ibrand = str(entry.get("brand") or "").strip()
        iqty, _ = _normalize_qty(entry.get("qty"))
        iupc = re.sub(r"\D+", "", str(entry.get("upc") or ""))
        if not (8 <= len(iupc) <= 14):
            iupc = ""
        if not iupc:
            pure_from_name = _extract_pure_upc(iname)
            if pure_from_name:
                iupc = pure_from_name
                iname = ""
        ius_item_id = _normalize_us_item_id(entry.get("us_item_id") or entry.get("usItemId"))
        inote = str(entry.get("note") or "").strip()
        psrc = "exact" if (scan_type == "receipt" or str(entry.get("price_source") or "").lower() == "exact") else "est"

        slug_seed = iupc or f"{_norm_key(iname)}_{_now_ts()}_{idx}"
        slug = f"itm_{hashlib.sha256(slug_seed.encode('utf-8')).hexdigest()[:12]}"
        image_url = ""
        idept, idept_path = _normalize_department(entry.get("department"), entry.get("department_path"))
        iing = str(entry.get("ingredients") or "").strip()
        iclaims = _extract_nutrient_claims("", existing=entry.get("nutrient_claims"))
        iallergens = _extract_allergens("", existing=entry.get("allergens"))
        upc_stores: list[str] = []
        upc_sp: dict[str, dict[str, Any]] = {}
        upc_su: dict[str, str] = {}
        upc_price: float | None = None
        upc_psrc = ""
        upc_source = ""

        # Enrich via multi-source UPC lookup (Local History -> Open Food Facts -> UPCitemdb -> Open Products Facts)
        if iupc:
            upc_info = await async_lookup_upc_full(hass, iupc, data)
            if upc_info:
                upc_source = str(upc_info.get("source") or "")
                if (not iname or _extract_pure_upc(iname)) and upc_info.get("name"):
                    iname = str(upc_info["name"])
                if not ibrand and upc_info.get("brand"):
                    ibrand = str(upc_info["brand"])
                if upc_info.get("image_url"):
                    image_url = str(upc_info["image_url"])
                if upc_info.get("upc"):
                    iupc = str(upc_info["upc"])
                if upc_info.get("us_item_id") and not ius_item_id:
                    ius_item_id = str(upc_info["us_item_id"])
                if upc_info.get("department") and not idept:
                    idept, idept_path = _normalize_department(upc_info.get("department"), upc_info.get("department_path"))
                if upc_info.get("ingredients") and not iing:
                    iing = str(upc_info["ingredients"])
                if upc_info.get("nutrient_claims"):
                    iclaims = _extract_nutrient_claims("", existing=iclaims + list(upc_info["nutrient_claims"]))
                if upc_info.get("allergens"):
                    iallergens = _extract_allergens("", existing=iallergens + list(upc_info["allergens"]))
                upc_stores = _normalize_store_list(upc_info.get("stores"), valid_store_ids)
                upc_sp = _normalize_store_prices(
                    upc_info.get("store_prices"),
                    default_source=str(upc_info.get("price_source") or "est"),
                    valid_ids=valid_store_ids,
                )
                upc_su = _normalize_store_urls(upc_info.get("store_urls"), valid_ids=valid_store_ids)
                upc_price = _parse_float(upc_info.get("price"))
                upc_psrc = str(upc_info.get("price_source") or "est").strip().lower()

        if not iname:
            continue

        iclaims = _extract_nutrient_claims(f"{iname} {ibrand} {idept} {iing}", existing=iclaims)
        iallergens = _extract_allergens(iing, existing=iallergens)

        # Save uploaded camera JPEG thumbnail for single-product / barcode scans if no product photo found
        if not image_url and scan_type in ("product", "barcode") and len(raw_items) == 1:
            asset_path = hass.config.path("www", "hub", "assets", "shopping", f"{slug}.jpg")
            saved = await hass.async_add_executor_job(_save_image_bytes_sync, asset_path, img_bytes)
            if saved:
                image_url = f"/local/hub/assets/shopping/{slug}.jpg"

        iaisle = _normalize_aisle(entry.get("aisle"), iname, ibrand, department=idept)
        if iaisle == "other" and idept:
            dept_aisle = _map_department_to_aisle(idept, idept_path)
            if dept_aisle:
                iaisle = dept_aisle
        istores = _normalize_store_list(entry.get("suggested_stores"), valid_store_ids)
        # For receipt scans, preserve the exact printed store/prices instead of blending in
        # catalog prices from other retailers returned by the UPC lookup.
        if scan_type != "receipt" and upc_stores:
            for sid in upc_stores:
                if sid not in istores:
                    istores.append(sid)
        if store_detected and store_detected not in istores:
            istores.insert(0, store_detected)
        isp = _normalize_store_prices(entry.get("store_prices"), default_source=psrc, valid_ids=valid_store_ids)
        if scan_type != "receipt" and upc_sp:
            for sid, sp_entry in upc_sp.items():
                if sid not in isp or (sp_entry.get("source") == "exact" and isp[sid].get("source") != "exact"):
                    isp[sid] = dict(sp_entry)
        raw_p = _parse_float(entry.get("est_price"))
        if raw_p is None:
            raw_p = _parse_float(entry.get("price"))
        if scan_type != "receipt" and upc_price is not None and upc_price > 0:
            if upc_psrc == "exact" and psrc != "exact":
                raw_p = upc_price
                psrc = "exact"
            elif raw_p is None:
                raw_p = upc_price
        if store_detected and raw_p is not None and raw_p > 0 and store_detected not in isp:
            isp[store_detected] = {"price": raw_p, "source": psrc}
        eff_price, eff_src = _derive_item_price(raw_p, psrc, isp, istores)

        out_items.append({
            "name": iname,
            "brand": ibrand,
            "qty": iqty,
            "aisle": iaisle,
            "upc": iupc,
            "us_item_id": ius_item_id,
            "upc_source": upc_source,
            "department": idept,
            "department_path": idept_path,
            "nutrient_claims": iclaims,
            "ingredients": iing,
            "allergens": iallergens,
            "est_price": eff_price,
            "price": eff_price,
            "price_source": eff_src,
            "suggested_stores": istores,
            "stores": istores,
            "store_prices": isp,
            "store_urls": upc_su,
            "image_url": image_url,
            "note": inote,
        })

    return {
        "ok": True,
        "scan_type": scan_type,
        "store_detected": store_detected,
        "items": out_items,
    }


# ---------------------------------------------------------------------------
# Core Item Mutation Logic (shared by HTTP GET/POST & HA Services)
# ---------------------------------------------------------------------------

def _add_or_merge_item_in_data(
    data: dict[str, Any],
    *,
    raw_name: str,
    explicit_qty: str = "",
    aisle: str = "",
    stores: list[str] | None = None,
    stores_provided: bool = False,
    note: str = "",
    price: float | None = None,
    price_source: str = "",
    store_prices: dict[str, dict[str, Any]] | None = None,
    store_urls: dict[str, str] | None = None,
    brand: str = "",
    image_url: str = "",
    upc: str = "",
    us_item_id: str = "",
    department: str = "",
    department_path: Any = None,
    nutrient_claims: Any = None,
    ingredients: str = "",
    allergens: Any = None,
    added_by: str = "",
) -> tuple[dict[str, Any], bool, bool]:
    """Add an item to ``data["items"]`` or merge/reactivate an existing matching row.

    Hydrates missing aisle, store, price, and nutrition metadata from ``data["history"]``,
    merges into an existing item when normalized names match without conflicting brands
    (reactivating checked items), and increments the corresponding history entry count.
    Mutates ``data["items"]`` and ``data["history"]`` in place.

    Args:
        data: Mutable Shopping Hub storage dict (caller must hold ``_get_lock(hass)``).
        raw_name: Item name (may contain a leading integer multiplier like ``"2x Milk"``).
        explicit_qty: Explicit quantity string taking precedence over any name prefix.
        aisle: Optional aisle ID override.
        stores: Optional store IDs to assign or merge.
        stores_provided: Distinguishes an explicit empty store list from omitted stores.
        note: Optional item note.
        price: Optional explicit unit price.
        price_source: ``"exact"`` or ``"est"`` provenance for ``price``.
        store_prices: Optional per-store price map to merge.
        store_urls: Optional per-store product URL map to merge.
        brand: Optional brand string.
        image_url: Optional local or remote thumbnail URL.
        upc: Optional 8-14 digit barcode string.
        us_item_id: Optional retailer item identifier.
        department: Optional department taxonomy string.
        department_path: Optional list of taxonomy hierarchy segments.
        nutrient_claims: Optional dietary/nutrient claims list or CSV.
        ingredients: Optional ingredients text.
        allergens: Optional allergens list or CSV.
        added_by: Display name of the user/source adding the item.

    Returns:
        tuple[dict[str, Any], bool, bool]: ``(item, is_new_for_todo, needs_auto_price)``
        where ``is_new_for_todo`` is ``True`` for newly created or reactivated-from-checked
        items (signaling caller to mirror to ``todo.shopping_list``), and
        ``needs_auto_price`` is ``True`` when the item has neither a base price nor
        ``store_prices``.
    """
    valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
    clean_raw_name = re.sub(r"\s+", " ", str(raw_name or "").strip())
    has_explicit_qty = bool(str(explicit_qty or "").strip())
    parsed_name, parsed_qty, parsed_qty_num = _parse_qty_from_name(raw_name, explicit_qty)
    had_prefix_qty = (not has_explicit_qty) and (parsed_name != clean_raw_name)
    key = _norm_key(parsed_name)
    hist = data.get("history") or {}
    h_entry = hist.get(key) if isinstance(hist.get(key), dict) else None

    eff_brand = str(brand or "").strip() or (str(h_entry.get("brand") or "") if h_entry else "")
    if has_explicit_qty or had_prefix_qty:
        eff_qty, eff_qty_num = parsed_qty, parsed_qty_num
    else:
        eff_qty, eff_qty_num = _normalize_qty(h_entry.get("qty") if h_entry else "1")

    in_dept, in_dept_path = _normalize_department(department, department_path)
    h_dept, h_dept_path = _normalize_department(
        h_entry.get("department") if h_entry else "",
        h_entry.get("department_path") if h_entry else None,
    )
    eff_dept = in_dept or h_dept
    eff_dept_path = in_dept_path if in_dept else h_dept_path

    if aisle and aisle.strip().lower() in VALID_AISLE_IDS:
        eff_aisle = aisle.strip().lower()
    elif h_entry and h_entry.get("aisle") in VALID_AISLE_IDS:
        eff_aisle = str(h_entry["aisle"])
        if eff_aisle == "other" and eff_dept:
            dept_aisle = _map_department_to_aisle(eff_dept, eff_dept_path)
            if dept_aisle:
                eff_aisle = dept_aisle
    else:
        eff_aisle = _guess_aisle(parsed_name, eff_dept, brand=eff_brand)

    if stores_provided:
        eff_stores = _normalize_store_list(stores or [], valid_store_ids)
    elif h_entry:
        eff_stores = _normalize_store_list(h_entry.get("stores"), valid_store_ids)
    else:
        eff_stores = []

    eff_sp = _normalize_store_prices(
        h_entry.get("store_prices") if h_entry else {},
        default_source="est",
        valid_ids=valid_store_ids,
    )
    if store_prices:
        for sid, sp_val in store_prices.items():
            if sid in valid_store_ids:
                eff_sp[sid] = dict(sp_val)

    eff_su = _normalize_store_urls(
        h_entry.get("store_urls") if h_entry else {},
        valid_ids=valid_store_ids,
    )
    if store_urls:
        eff_su.update(_normalize_store_urls(store_urls, valid_ids=valid_store_ids))

    in_src = str(price_source or "").strip().lower()
    if price is not None and price > 0:
        eff_price_raw: float | None = round(price, 2)
        eff_src_raw = "exact" if in_src != "est" else "est"
    elif h_entry and _parse_float(h_entry.get("price")):
        eff_price_raw = _parse_float(h_entry.get("price"))
        eff_src_raw = str(h_entry.get("price_source") or "est")
    else:
        eff_price_raw = None
        eff_src_raw = in_src or "est"

    eff_price, eff_src = _derive_item_price(eff_price_raw, eff_src_raw, eff_sp, eff_stores)
    eff_image = str(image_url or "").strip() or (str(h_entry.get("image_url") or "") if h_entry else "")
    eff_upc = re.sub(r"\D+", "", str(upc or ""))[:14] or (
        re.sub(r"\D+", "", str(h_entry.get("upc") or ""))[:14] if h_entry else ""
    )
    eff_us_item_id = _normalize_us_item_id(us_item_id) or (
        _normalize_us_item_id(h_entry.get("us_item_id") or h_entry.get("usItemId")) if h_entry else ""
    )
    eff_ingredients = str(ingredients or "").strip() or (str(h_entry.get("ingredients") or "") if h_entry else "")
    h_claims = list(h_entry.get("nutrient_claims") or []) if h_entry else []
    in_claims = _parse_string_list_input(nutrient_claims)
    eff_claims = _extract_nutrient_claims(
        f"{parsed_name} {eff_brand} {eff_dept} {eff_ingredients}",
        existing=h_claims + in_claims,
    )
    h_allergens = list(h_entry.get("allergens") or []) if h_entry else []
    in_allergens = _parse_string_list_input(allergens)
    eff_allergens = _extract_allergens(eff_ingredients, existing=h_allergens + in_allergens)
    eff_note = str(note or "").strip()
    eff_added_by = str(added_by or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER

    # Merge into an existing row when normalized names match and brands do not conflict
    # (blank brand on either side is treated as compatible; distinct brands remain separate).
    items = data.setdefault("items", [])
    existing: dict[str, Any] | None = None
    for it in items:
        if _norm_key(it.get("name")) != key:
            continue
        it_brand = _norm_key(it.get("brand"))
        new_brand = _norm_key(eff_brand)
        if it_brand and new_brand and it_brand != new_brand:
            continue
        existing = it
        break

    if existing is not None:
        # Track prior checked state so callers uncheck a reactivated item in HA todo.shopping_list.
        was_checked = bool(existing.get("checked"))
        existing["checked"] = False
        if has_explicit_qty or had_prefix_qty:
            existing["qty"] = eff_qty
            existing["qty_num"] = eff_qty_num
        else:
            existing["qty"], existing["qty_num"] = _normalize_qty(existing.get("qty"), existing.get("qty_num"))
        if eff_brand and not existing.get("brand"):
            existing["brand"] = eff_brand
        if aisle and aisle.strip().lower() in VALID_AISLE_IDS:
            existing["aisle"] = aisle.strip().lower()
        if eff_note:
            existing["note"] = eff_note
        if stores_provided and eff_stores:
            merged_stores = list(existing.get("stores") or [])
            for sid in eff_stores:
                if sid not in merged_stores:
                    merged_stores.append(sid)
            existing["stores"] = merged_stores
        if store_prices:
            merged_sp = dict(existing.get("store_prices") or {})
            merged_sp.update(store_prices)
            existing["store_prices"] = merged_sp
        if eff_su:
            merged_su = _normalize_store_urls(existing.get("store_urls"), valid_ids=valid_store_ids)
            merged_su.update(eff_su)
            existing["store_urls"] = merged_su
        if price is not None and price > 0:
            existing["price"] = round(price, 2)
            existing["price_source"] = "exact" if in_src != "est" else "est"
        if eff_image and not existing.get("image_url"):
            existing["image_url"] = eff_image
        if eff_upc and not existing.get("upc"):
            existing["upc"] = eff_upc
        if eff_us_item_id and not existing.get("us_item_id"):
            existing["us_item_id"] = eff_us_item_id
        if eff_dept and not existing.get("department"):
            existing["department"] = eff_dept
            existing["department_path"] = eff_dept_path
        if eff_ingredients and not existing.get("ingredients"):
            existing["ingredients"] = eff_ingredients
        if eff_claims:
            existing["nutrient_claims"] = _extract_nutrient_claims(
                "",
                existing=list(existing.get("nutrient_claims") or []) + eff_claims,
            )
        if eff_allergens:
            existing["allergens"] = _extract_allergens(
                "",
                existing=list(existing.get("allergens") or []) + eff_allergens,
            )
        existing["added_at"] = _now_ts()
        _update_history_entry(
            data,
            name=existing["name"],
            brand=existing.get("brand") or "",
            aisle=existing.get("aisle") or "other",
            qty=existing.get("qty") or "",
            stores=existing.get("stores") or [],
            price=existing.get("price"),
            price_source=existing.get("price_source") or "est",
            store_prices=existing.get("store_prices") or {},
            store_urls=existing.get("store_urls") or {},
            image_url=existing.get("image_url") or "",
            upc=existing.get("upc") or "",
            us_item_id=existing.get("us_item_id") or "",
            department=existing.get("department") or "",
            department_path=existing.get("department_path") or [],
            nutrient_claims=existing.get("nutrient_claims") or [],
            ingredients=existing.get("ingredients") or "",
            allergens=existing.get("allergens") or [],
            increment_count=True,
        )
        needs_price = existing.get("price") is None and not existing.get("store_prices")
        return existing, was_checked, needs_price

    new_item: dict[str, Any] = {
        "id": _new_id("itm"),
        "name": parsed_name,
        "brand": eff_brand,
        "qty": eff_qty,
        "qty_num": eff_qty_num,
        "aisle": eff_aisle,
        "stores": eff_stores,
        "note": eff_note,
        "price": eff_price,
        "price_source": eff_src,
        "store_prices": eff_sp,
        "store_urls": eff_su,
        "image_url": eff_image,
        "upc": eff_upc,
        "us_item_id": eff_us_item_id,
        "department": eff_dept,
        "department_path": eff_dept_path,
        "nutrient_claims": eff_claims,
        "ingredients": eff_ingredients,
        "allergens": eff_allergens,
        "checked": False,
        "added_by": eff_added_by,
        "added_at": _now_ts(),
        "todo_uid": "",
    }
    items.append(new_item)
    _update_history_entry(
        data,
        name=new_item["name"],
        brand=new_item["brand"],
        aisle=new_item["aisle"],
        qty=new_item["qty"],
        stores=new_item["stores"],
        price=new_item["price"],
        price_source=new_item["price_source"],
        store_prices=new_item["store_prices"],
        store_urls=new_item["store_urls"],
        image_url=new_item["image_url"],
        upc=new_item["upc"],
        us_item_id=new_item["us_item_id"],
        department=new_item["department"],
        department_path=new_item["department_path"],
        nutrient_claims=new_item["nutrient_claims"],
        ingredients=new_item["ingredients"],
        allergens=new_item["allergens"],
        increment_count=True,
    )
    needs_price = new_item["price"] is None and not new_item["store_prices"]
    return new_item, True, needs_price


async def async_bulk_add_items(
    hass: HomeAssistant,
    raw_items: Any,
    added_by: str = "",
) -> dict[str, Any]:
    """Add multiple items in one atomic storage transaction (Meal-to-List or Scan review).

    Persists all valid items under a single ``_get_lock(hass)`` acquisition, then runs
    ``todo.shopping_list`` mirroring and up to 6 background Gemini auto-price tasks
    outside the lock.

    Args:
        hass: Active Home Assistant instance.
        raw_items: List of item dicts or JSON-encoded string representing that list.
        added_by: Fallback user label applied to items lacking their own ``added_by``.

    Returns:
        dict[str, Any]: Full Shopping Hub payload from ``_build_payload`` with
        ``action_result={"added_count": int, "added_ids": list[str], "items": list[dict]}``,
        or ``ok=False`` on malformed JSON.
    """
    if isinstance(raw_items, str):
        try:
            items_list = json.loads(raw_items)
        except Exception as err:
            async with _get_lock(hass):
                data = await _load_data(hass)
            return _build_payload(data, ok=False, error=f"Invalid items_json: {err}")
    elif isinstance(raw_items, list):
        items_list = raw_items
    else:
        items_list = []

    added: list[dict[str, Any]] = []
    todo_adds: list[str] = []
    todo_unchecks: list[dict[str, Any]] = []
    bg_price_ids: list[str] = []

    async with _get_lock(hass):
        data = await _load_data(hass)
        valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
        auto_price_on = bool(data.get("settings", {}).get("auto_price", True))

        for entry in items_list:
            if not isinstance(entry, dict):
                continue
            rname = str(entry.get("name") or "").strip()
            if not rname:
                continue
            raw_stores = entry.get("stores") if "stores" in entry else entry.get("suggested_stores")
            stores_provided = raw_stores is not None
            norm_stores = _normalize_store_list(raw_stores, valid_store_ids) if stores_provided else []
            psrc = str(entry.get("price_source") or "est").strip().lower()
            raw_price = _parse_float(entry.get("price"))
            if raw_price is None:
                raw_price = _parse_float(entry.get("est_price"))
            sp = _normalize_store_prices(entry.get("store_prices"), default_source=psrc or "est", valid_ids=valid_store_ids)

            item, is_new_or_unchecked, needs_price = _add_or_merge_item_in_data(
                data,
                raw_name=rname,
                explicit_qty=str(entry.get("qty") or "").strip(),
                aisle=str(entry.get("aisle") or "").strip(),
                stores=norm_stores,
                stores_provided=stores_provided,
                note=str(entry.get("note") or "").strip(),
                price=raw_price,
                price_source=psrc,
                store_prices=sp,
                store_urls=_normalize_store_urls(entry.get("store_urls"), valid_ids=valid_store_ids),
                brand=str(entry.get("brand") or "").strip(),
                image_url=str(entry.get("image_url") or "").strip(),
                upc=str(entry.get("upc") or "").strip(),
                us_item_id=str(entry.get("us_item_id") or entry.get("usItemId") or "").strip(),
                department=str(entry.get("department") or "").strip(),
                department_path=entry.get("department_path"),
                nutrient_claims=entry.get("nutrient_claims"),
                ingredients=str(entry.get("ingredients") or "").strip(),
                allergens=entry.get("allergens"),
                added_by=str(entry.get("added_by") or added_by or env_config.SHOPPING_DEFAULT_USER).strip(),
            )
            added.append(item)
            if is_new_or_unchecked:
                if item.get("todo_uid"):
                    todo_unchecks.append(item)
                else:
                    todo_adds.append(item["name"])
            if auto_price_on and needs_price:
                bg_price_ids.append(item["id"])

        if added:
            await _save_data(hass, data)
        payload = _build_payload(
            data,
            action_result={
                "added_count": len(added),
                "added_ids": [x["id"] for x in added],
                "items": added,
            },
        )

    # Run HA todo mirroring and background AI pricing outside shopping_lock; cap concurrent
    # auto-price tasks per bulk operation to avoid Gemini rate bursts.
    for t_name in todo_adds:
        await _todo_add_item(hass, t_name)
    for t_item in todo_unchecks:
        await _todo_update_item(hass, t_item, False)
    for pid in bg_price_ids[:6]:
        hass.async_create_task(_bg_auto_price_item(hass, pid))

    return payload


def _add_snapshot_items_to_list(
    data: dict[str, Any],
    snapshot_items: list[dict[str, Any]],
    *,
    store_override: str = "",
    fallback_store: str = "",
    added_by: str = "",
) -> tuple[int, int, list[str], list[dict[str, Any]], list[str]]:
    """Replay snapshot items from a Starter Basket or completed trip onto ``data["items"]``.

    Skips items already unchecked on the active list (unless ``store_override`` adds a
    missing store tag to the active row). Mutates ``data["items"]`` and ``data["history"]``
    in place; callers must perform ``_save_data`` and post-lock todo/pricing side effects.

    Args:
        data: Mutable Shopping Hub storage dict (caller must hold ``_get_lock(hass)``).
        snapshot_items: List of normalized item snapshots from a basket or trip record.
        store_override: Optional store ID forcing every loaded item onto that store.
        fallback_store: Optional store ID used only when a snapshot has no stores of its own.
        added_by: User label recorded on newly created items.

    Returns:
        tuple[int, int, list[str], list[dict[str, Any]], list[str]]:
        ``(added_count, skipped_count, todo_adds, todo_unchecks, bg_price_ids)``.
    """
    valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
    eff_override = str(store_override or "").strip().lower()
    if eff_override not in valid_store_ids:
        eff_override = ""
    eff_fallback = str(fallback_store or "").strip().lower()
    if eff_fallback not in valid_store_ids:
        eff_fallback = ""
    auto_price_on = bool(data.get("settings", {}).get("auto_price", True))

    # Index unchecked items so loading a basket/trip does not duplicate items already to buy.
    active_by_key: dict[str, dict[str, Any]] = {}
    for it in data.get("items") or []:
        if not it.get("checked"):
            k = _norm_key(it.get("name"))
            if k and k not in active_by_key:
                active_by_key[k] = it

    added_count = 0
    skipped_count = 0
    todo_adds: list[str] = []
    todo_unchecks: list[dict[str, Any]] = []
    bg_price_ids: list[str] = []

    for snap in snapshot_items:
        if not isinstance(snap, dict):
            continue
        rname = str(snap.get("name") or "").strip()
        if not rname:
            continue
        key = _norm_key(rname)
        if not key:
            continue

        existing_active = active_by_key.get(key)
        if existing_active is not None:
            if eff_override:
                ex_stores = list(existing_active.get("stores") or [])
                if eff_override not in ex_stores:
                    ex_stores.append(eff_override)
                    existing_active["stores"] = ex_stores
                    added_count += 1
                    continue
            skipped_count += 1
            continue

        # Store precedence: explicit override > snapshot's own stores > basket fallback store.
        snap_stores = _normalize_store_list(snap.get("stores"), valid_store_ids)
        if eff_override:
            target_stores = [eff_override]
            stores_provided = True
        elif snap_stores:
            target_stores = snap_stores
            stores_provided = True
        elif eff_fallback:
            target_stores = [eff_fallback]
            stores_provided = True
        else:
            target_stores = []
            stores_provided = False

        sp = _normalize_store_prices(
            snap.get("store_prices"),
            default_source=str(snap.get("price_source") or "est").strip().lower() or "est",
            valid_ids=valid_store_ids,
        )
        raw_price = _parse_float(snap.get("price"))
        psrc = str(snap.get("price_source") or "est").strip().lower()

        item, is_new_or_unchecked, needs_price = _add_or_merge_item_in_data(
            data,
            raw_name=rname,
            explicit_qty=str(snap.get("qty") or "").strip(),
            aisle=str(snap.get("aisle") or "").strip(),
            stores=target_stores,
            stores_provided=stores_provided,
            note=str(snap.get("note") or "").strip(),
            price=raw_price,
            price_source=psrc,
            store_prices=sp,
            brand=str(snap.get("brand") or "").strip(),
            image_url=str(snap.get("image_url") or "").strip(),
            upc=str(snap.get("upc") or "").strip(),
            us_item_id=str(snap.get("us_item_id") or "").strip(),
            department=str(snap.get("department") or "").strip(),
            department_path=snap.get("department_path"),
            nutrient_claims=snap.get("nutrient_claims"),
            ingredients=str(snap.get("ingredients") or "").strip(),
            allergens=snap.get("allergens"),
            added_by=str(added_by or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER,
        )
        active_by_key[_norm_key(item.get("name"))] = item
        added_count += 1
        if is_new_or_unchecked:
            if item.get("todo_uid"):
                todo_unchecks.append(item)
            else:
                todo_adds.append(item["name"])
        if auto_price_on and needs_price:
            bg_price_ids.append(item["id"])

    return added_count, skipped_count, todo_adds, todo_unchecks, bg_price_ids


async def async_save_basket(
    hass: HomeAssistant,
    params: dict[str, Any],
) -> dict[str, Any]:
    """Create or update a reusable Starter Basket in ``shopping_hub.json``.

    Supports sourcing basket items from explicit ``items``/``items_json``, a completed
    ``trip_id`` (when ``source="trip"``), a specific ``ids`` subset, or the ``active``,
    ``checked``, or ``all`` list subsets. Persists under ``_get_lock(hass)``.

    Args:
        hass: Active Home Assistant instance.
        params: Parameter dict supporting ``name``, ``emoji``, ``store``, ``source``,
            ``trip_id``, ``basket_id`` (for updates), ``ids``, and ``items``/``items_json``.

    Returns:
        dict[str, Any]: Full Shopping Hub payload from ``_build_payload`` with
        ``action_result={"basket": dict}``, or ``ok=False`` with ``error`` on validation failure.
    """
    bname = str(params.get("name") or "").strip()
    emoji = str(params.get("emoji") or "").strip() or "🧺"
    raw_store = str(params.get("store") or "").strip().lower()
    source = str(params.get("source") or "active").strip().lower()
    if source not in ("active", "checked", "all", "trip"):
        source = "active"
    trip_id = str(params.get("trip_id") or "").strip()
    basket_id = str(params.get("basket_id") or "").strip()
    id_list = _parse_string_list_input(params.get("ids"))
    raw_explicit_items = params.get("items") if "items" in params else params.get("items_json")

    explicit_items: list[dict[str, Any]] | None = None
    if raw_explicit_items is not None and raw_explicit_items != "":
        if isinstance(raw_explicit_items, str):
            try:
                parsed_exp = json.loads(raw_explicit_items)
            except Exception as err:
                async with _get_lock(hass):
                    data = await _load_data(hass)
                return _build_payload(data, ok=False, error=f"Invalid items JSON: {err}")
            if isinstance(parsed_exp, list):
                explicit_items = [x for x in parsed_exp if isinstance(x, dict)]
        elif isinstance(raw_explicit_items, list):
            explicit_items = [x for x in raw_explicit_items if isinstance(x, dict)]

    async with _get_lock(hass):
        data = await _load_data(hass)
        if not bname:
            return _build_payload(data, ok=False, error="Basket name is required")
        valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
        store_val = raw_store if raw_store in valid_store_ids else ""

        candidates: list[dict[str, Any]] = []
        if explicit_items is not None:
            candidates = explicit_items
        elif source == "trip":
            trip = next((t for t in (data.get("trip_history") or []) if t.get("id") == trip_id), None)
            if trip is None:
                return _build_payload(data, ok=False, error=f"Trip not found: {trip_id}")
            candidates = list(trip.get("items") or [])
        elif id_list:
            id_set = set(id_list)
            candidates = [it for it in (data.get("items") or []) if it.get("id") in id_set]
        elif source == "checked":
            candidates = [it for it in (data.get("items") or []) if it.get("checked")]
        elif source == "all":
            candidates = list(data.get("items") or [])
        else:
            candidates = [it for it in (data.get("items") or []) if not it.get("checked")]

        snapshots: list[dict[str, Any]] = []
        for entry in candidates:
            snap = _snapshot_item(entry, valid_store_ids)
            if snap is not None:
                snapshots.append(snap)

        if not snapshots:
            return _build_payload(data, ok=False, error="No items to save in basket")

        now = _now_ts()
        baskets = data.setdefault("baskets", [])
        existing_basket = next((b for b in baskets if b.get("id") == basket_id), None) if basket_id else None
        if existing_basket is not None:
            existing_basket["name"] = bname
            existing_basket["emoji"] = emoji
            existing_basket["store"] = store_val
            existing_basket["updated_at"] = now
            existing_basket["items"] = snapshots
            basket_obj = existing_basket
        else:
            basket_obj = {
                "id": _new_id("bsk"),
                "name": bname,
                "emoji": emoji,
                "store": store_val,
                "created_at": now,
                "updated_at": now,
                "last_used": 0,
                "items": snapshots,
            }
            baskets.insert(0, basket_obj)

        await _save_data(hass, data)
        return _build_payload(data, action_result={"basket": dict(basket_obj)})


# ---------------------------------------------------------------------------
# Mealie v3.31.0 Integration (delegated to home_hub.connections.mealie)
# ---------------------------------------------------------------------------

_MEALIE_SLOT_ORDER = mealie_conn.MEALIE_SLOT_ORDER
_VALID_MEALIE_SLOTS = mealie_conn.VALID_MEALIE_SLOTS
_AISLE_ORDER: dict[str, int] = {a["id"]: idx for idx, a in enumerate(AISLES)}

_COOKING_UNITS: set[str] = set(_UNIT_WORDS) | {
    "tbsp", "tbs", "tablespoon", "tablespoons",
    "tsp", "teaspoon", "teaspoons",
    "clove", "cloves", "pinch", "pinches", "dash", "dashes",
    "stalk", "stalks", "sprig", "sprigs", "handful", "handfuls",
    "cube", "cubes", "sheet", "sheets", "fillet", "fillets",
    "ear", "ears", "wedge", "wedges", "strip", "strips", "link", "links",
    "fl", "fluid", "medium", "large", "small",
}

_UNICODE_FRACTIONS: dict[str, float] = {
    "¼": 0.25, "½": 0.5, "¾": 0.75,
    "⅓": 1.0 / 3.0, "⅔": 2.0 / 3.0,
    "⅕": 0.2, "⅖": 0.4, "⅗": 0.6, "⅘": 0.8,
    "⅙": 1.0 / 6.0, "⅚": 5.0 / 6.0,
    "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875,
}

_normalize_mealie_host = mealie_conn.normalize_mealie_host
_get_mealie_config_fast = mealie_conn.get_mealie_config_fast
_get_mealie_config = mealie_conn.get_mealie_config
_extract_mealie_error = mealie_conn.extract_mealie_error
_mealie_request = mealie_conn.async_mealie_request
_mealie_image_url = mealie_conn.mealie_image_url
_mealie_names_list = mealie_conn.mealie_names_list
_normalize_mealie_recipe_summary = mealie_conn.normalize_recipe_summary
_extract_mealie_total = mealie_conn.extract_mealie_total
_extract_mealie_items = mealie_conn.extract_mealie_items
_parse_iso_date_str = mealie_conn.parse_iso_date_str


def _format_qty_num(val: float) -> str:
    """Format a numeric recipe quantity cleanly, dropping ``.0`` and trailing zeros.

    Args:
        val: Numeric ingredient quantity.

    Returns:
        str: Compact numeric string (e.g. ``2.0 -> "2"``, ``1.50 -> "1.5"``).
    """
    if abs(val - round(val)) < 1e-6:
        return str(int(round(val)))
    return f"{val:.2f}".rstrip("0").rstrip(".")


def _parse_fraction_str(token: str) -> float | None:
    """Parse a recipe quantity expression into a positive float.

    Supports Unicode vulgar fractions (``"½"``, ``"1½"``), mixed numbers (``"1 1/2"``),
    slash fractions (``"3/4"``), numeric ranges (``"1-2"``, taking the lower bound),
    and plain decimals.

    Args:
        token: Raw quantity token string.

    Returns:
        float | None: Positive float rounded to 3 decimals, or ``None`` if unparseable
        or non-positive.
    """
    s = str(token or "").strip()
    if not s:
        return None
    # Replace unicode fractions with spaced decimal-friendly values
    total = 0.0
    matched = False
    # Handle forms like "1½" or "½"
    for uf, uv in _UNICODE_FRACTIONS.items():
        if uf in s:
            prefix = s.replace(uf, "").strip()
            if prefix:
                try:
                    total += float(prefix)
                except ValueError:
                    return None
            return round(total + uv, 3)
    # Mixed number "1 1/2"
    m_mix = re.match(r"^(\d+)\s+(\d+)\s*/\s*(\d+)$", s)
    if m_mix:
        den = int(m_mix.group(3))
        if den > 0:
            return round(int(m_mix.group(1)) + int(m_mix.group(2)) / den, 3)
        return None
    # Simple fraction "3/4"
    m_frac = re.match(r"^(\d+)\s*/\s*(\d+)$", s)
    if m_frac:
        den = int(m_frac.group(2))
        if den > 0:
            return round(int(m_frac.group(1)) / den, 3)
        return None
    # Range "1-2" or "1 to 2" -> take first number
    m_rng = re.match(r"^(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)$", s, re.IGNORECASE)
    if m_rng:
        try:
            return round(float(m_rng.group(1)), 3)
        except ValueError:
            return None
    try:
        v = float(s)
        matched = True
        return round(v, 3) if matched and v > 0 else None
    except ValueError:
        return None


def _singular_plural_variants(name: str) -> list[str]:
    """Generate simple singular and plural normalized keys for fuzzy ingredient matching.

    Args:
        name: Raw ingredient or product name.

    Returns:
        list[str]: Candidate normalized keys (original form plus naive ``-ies``/``-es``/``-s``
        transformations), or ``[]`` for empty input.
    """
    k = _norm_key(name)
    if not k:
        return []
    variants = [k]
    if k.endswith("ies") and len(k) > 4:
        variants.append(k[:-3] + "y")
    elif k.endswith("es") and len(k) > 3:
        variants.append(k[:-2])
        variants.append(k[:-1])
    elif k.endswith("s") and len(k) > 2:
        variants.append(k[:-1])
    else:
        variants.append(k + "s")
        if k.endswith("y") and len(k) > 2:
            variants.append(k[:-1] + "ies")
    return variants


def _clean_ingredient_match_name(name: str) -> str:
    """Strip parenthetical notes and comma-separated prep phrases for catalog matching.

    Args:
        name: Raw ingredient name (e.g. ``"chicken breast (boneless), diced"``).

    Returns:
        str: Cleaned base ingredient name (e.g. ``"chicken breast"``).
    """
    s = re.sub(r"\([^)]*\)", " ", str(name or ""))
    s = s.split(",")[0]
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _is_on_active_list(name: str, active_keys: set[str]) -> bool:
    """Check whether an ingredient matches any active unchecked item on the shopping list.

    Args:
        name: Ingredient name to probe.
        active_keys: Set of normalized keys for currently unchecked active list items.

    Returns:
        bool: ``True`` if any raw/cleaned singular/plural variant is in ``active_keys``.
    """
    if not active_keys:
        return False
    for candidate in (name, _clean_ingredient_match_name(name)):
        for v in _singular_plural_variants(candidate):
            if v in active_keys:
                return True
    return False


def _lookup_history_match(name: str, history_map: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    """Find a matching local product history entry using cleaned and singular/plural variants.

    Args:
        name: Ingredient name to look up.
        history_map: ``data["history"]`` dict keyed by normalized product name.

    Returns:
        dict[str, Any] | None: First matching history dict, or ``None`` if absent.
    """
    if not history_map:
        return None
    for candidate in (name, _clean_ingredient_match_name(name)):
        for v in _singular_plural_variants(candidate):
            h = history_map.get(v)
            if isinstance(h, dict):
                return h
    return None


def _parse_freeform_ingredient_text(text: str) -> tuple[str, str, float, str]:
    """Parse a freeform recipe ingredient string into name, formatted qty, numeric qty, and unit.

    Args:
        text: Unstructured ingredient line such as ``"1 1/2 lbs chicken breast, diced"``.

    Returns:
        tuple[str, str, float, str]: ``(name, qty_str, qty_num, unit)`` where ``qty_num``
        defaults to ``1.0`` and ``qty_str``/``unit`` default to ``""`` when no leading
        quantity is recognized.
    """
    s = re.sub(r"\s+", " ", str(text or "").strip())
    if not s:
        return "", "", 1.0, ""

    # Leading numeric/fraction expression: e.g. "1 1/2", "1/2", "1½", "½", "2.5", "1-2"
    num_pat = (
        r"^("
        r"\d+\s+\d+\s*/\s*\d+"
        r"|\d+\s*[¼½¾⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]"
        r"|[¼½¾⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]"
        r"|\d+\s*/\s*\d+"
        r"|\d+(?:\.\d+)?\s*(?:-|–)\s*\d+(?:\.\d+)?"
        r"|\d+(?:\.\d+)?"
        r")\s*(.*)$"
    )
    m = re.match(num_pat, s)
    qty_num: float = 1.0
    qty_str = ""
    unit = ""
    rest = s

    if m:
        raw_num = m.group(1).strip()
        tail = m.group(2).strip()
        # Avoid stripping percentages like "2% milk"
        if tail and not tail.startswith("%"):
            parsed_num = _parse_fraction_str(raw_num)
            if parsed_num is not None and parsed_num > 0:
                qty_num = parsed_num
                qty_str = _format_qty_num(qty_num)
                rest = tail
                # Check for two-word unit "fl oz"
                m_floz = re.match(r"^(?:fl\.?\s*oz|fluid\s+ounces?)\b\.?", rest, re.IGNORECASE)
                if m_floz and rest[m_floz.end() :].strip():
                    unit = "fl oz"
                    qty_str = f"{qty_str} {unit}"
                    rest = rest[m_floz.end() :].strip()
                else:
                    # Check single-word unit
                    m_u = re.match(r"^([a-zA-Z]+)\.?\s+(\S.*)$", rest)
                    if m_u and m_u.group(1).lower() in _COOKING_UNITS:
                        unit = m_u.group(1).strip()
                        qty_str = f"{qty_str} {unit}"
                        rest = m_u.group(2).strip()

    # Clean leading "of " if any
    rest = re.sub(r"^of\s+", "", rest, flags=re.IGNORECASE).strip()
    # Trim leading punctuation/dashes
    rest = rest.lstrip("-–:, ").strip()
    name = rest or s
    return name, qty_str, qty_num, unit


def _parse_mealie_ingredient(
    raw_ing: Any,
    active_keys: set[str],
    history_map: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    """Normalize a Mealie v3 ``recipeIngredient`` entry and enrich it from local data.

    Handles both structured Mealie objects (with ``food``/``unit``/``quantity``) and
    unparsed URL-imported strings/dicts, skipping pure section headers, and annotating
    aisle, historical price/stores, and ``already_on_list`` state.

    Args:
        raw_ing: Mealie ingredient dict or freeform string.
        active_keys: Set of normalized keys currently unchecked on ``data["items"]``.
        history_map: ``data["history"]`` dict for aisle/price/store hydration.

    Returns:
        dict[str, Any] | None: Ingredient dict (keys: ``raw``, ``name``, ``qty``,
        ``qty_num``, ``unit``, ``aisle``, ``price``, ``stores``, ``already_on_list``),
        or ``None`` for empty or header-only entries.
    """
    if isinstance(raw_ing, str):
        raw_text = re.sub(r"\s+", " ", raw_ing.strip())
        if not raw_text:
            return None
        name, qty, qty_num, unit = _parse_freeform_ingredient_text(raw_text)
    elif isinstance(raw_ing, dict):
        display_s = re.sub(r"\s+", " ", str(raw_ing.get("display") or raw_ing.get("originalText") or "").strip())
        note_s = re.sub(r"\s+", " ", str(raw_ing.get("note") or "").strip())
        food_raw = raw_ing.get("food")
        unit_raw = raw_ing.get("unit")
        food_name = (
            str(food_raw.get("name") or "").strip()
            if isinstance(food_raw, dict)
            else str(food_raw or "").strip()
        )
        unit_name = (
            str(unit_raw.get("abbreviation") or unit_raw.get("name") or "").strip()
            if isinstance(unit_raw, dict)
            else str(unit_raw or "").strip()
        )
        q_raw = raw_ing.get("quantity")
        q_val: float | None = None
        if isinstance(q_raw, (int, float)) and not isinstance(q_raw, bool) and float(q_raw) > 0:
            q_val = round(float(q_raw), 3)

        # Skip pure section headers (title only, no ingredient content)
        if not display_s and not note_s and not food_name:
            return None

        if food_name:
            name = food_name
            qty_num = q_val if q_val is not None else 1.0
            unit = unit_name
            if q_val is not None:
                q_fmt = _format_qty_num(q_val)
                qty = f"{q_fmt} {unit}".strip()
            else:
                qty = unit
            raw_text = display_s or " ".join(p for p in (qty, food_name, note_s) if p).strip()
        else:
            # Mealie v3 URL-imported unparsed ingredients often have food=None, unit=None, quantity=1.0
            # and full string in display/note. Parse display/note directly for accurate qty scaling.
            raw_text = display_s or note_s
            name, qty, qty_num, unit = _parse_freeform_ingredient_text(raw_text)
            if not qty and q_val is not None and (unit_name or not math.isclose(q_val, 1.0)):
                qty_num = q_val
                unit = unit_name
                qty = f"{_format_qty_num(q_val)} {unit}".strip()
    else:
        return None

    clean_name = _clean_ingredient_match_name(name) or name
    if not clean_name:
        return None

    h_match = _lookup_history_match(clean_name, history_map)
    aisle = (
        str(h_match.get("aisle"))
        if isinstance(h_match, dict) and h_match.get("aisle") in VALID_AISLE_IDS
        else _guess_aisle(clean_name)
    )
    price = _parse_float(h_match.get("price")) if isinstance(h_match, dict) else None
    stores = list(h_match.get("stores") or []) if isinstance(h_match, dict) else []
    already_on_list = _is_on_active_list(clean_name, active_keys)

    qty_num_out: int | float = int(qty_num) if abs(qty_num - round(qty_num)) < 1e-6 else round(qty_num, 2)
    return {
        "raw": raw_text,
        "name": clean_name,
        "qty": qty,
        "qty_num": qty_num_out,
        "unit": unit,
        "aisle": aisle,
        "price": price,
        "stores": stores,
        "already_on_list": already_on_list,
    }


def _normalize_mealie_recipe_detail(
    raw: dict[str, Any],
    active_keys: set[str],
    history_map: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Normalize a Mealie v3 recipe object with enriched ingredients and instructions.

    Args:
        raw: Raw recipe dict returned by the Mealie API.
        active_keys: Set of normalized active list keys for ``already_on_list`` tagging.
        history_map: ``data["history"]`` dict for aisle/price/store lookup.

    Returns:
        dict[str, Any]: Normalized recipe detail dict with keys ``id``, ``slug``, ``name``,
        ``description``, ``recipeServings``, ``totalTime``, ``prepTime``, ``cookTime``,
        ``image_url``, ``orgURL``, ``tags``, ``categories``, ``instructions``, and
        ``ingredients``.
    """
    summary = _normalize_mealie_recipe_summary(raw)
    raw_inst = raw.get("recipeInstructions") or []
    instructions: list[str] = []
    if isinstance(raw_inst, list):
        for step in raw_inst:
            if isinstance(step, dict):
                txt = str(step.get("text") or "").strip()
            else:
                txt = str(step or "").strip()
            if txt:
                instructions.append(txt)

    raw_ings = raw.get("recipeIngredient") or []
    ingredients: list[dict[str, Any]] = []
    if isinstance(raw_ings, list):
        for ing in raw_ings:
            parsed = _parse_mealie_ingredient(ing, active_keys, history_map)
            if parsed is not None:
                ingredients.append(parsed)

    return {
        "id": summary["id"],
        "slug": summary["slug"],
        "name": summary["name"],
        "description": summary["description"],
        "recipeServings": summary["recipeServings"],
        "totalTime": summary["totalTime"],
        "prepTime": summary["prepTime"],
        "cookTime": summary["cookTime"],
        "image_url": summary["image_url"],
        "orgURL": str(raw.get("orgURL") or "").strip(),
        "tags": summary["tags"],
        "categories": summary["categories"],
        "instructions": instructions,
        "ingredients": ingredients,
    }


async def _handle_mealie_image(hass: HomeAssistant, recipe_id: str) -> web.Response:
    """Proxy a Mealie recipe image with Bearer authentication and 1-hour HTTP caching.

    Args:
        hass: Active Home Assistant instance.
        recipe_id: Mealie recipe UUID.

    Returns:
        web.Response: Image binary response (HTTP 200) or 404 text response on failure.
    """
    img_bytes, content_type, err = await mealie_conn.async_mealie_fetch_image(hass, recipe_id)
    if img_bytes:
        return web.Response(
            body=img_bytes,
            content_type=content_type or "image/webp",
            headers={"Cache-Control": "public, max-age=3600"},
        )
    return web.Response(status=404, text=err or "Recipe image not found")


async def _cmd_mealie_status(hass: HomeAssistant) -> dict[str, Any]:
    """Return live Mealie connectivity, configuration, and recipe count status.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        dict[str, Any]: Status payload delegated directly from ``mealie_conn.async_get_status``.
    """
    return await mealie_conn.async_get_status(hass)


async def _cmd_mealie_recipes(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Search or paginate Mealie recipes with clamped ``page`` and ``per_page`` bounds.

    Args:
        hass: Active Home Assistant instance.
        params: Query params supporting ``q``/``search``, ``page`` (>= 1), and
            ``per_page`` (clamped to ``1..100``, default 30).

    Returns:
        dict[str, Any]: Paginated recipe summary dict from ``mealie_conn.async_list_recipes``.
    """
    q = str(params.get("q") or params.get("search") or "").strip()
    try:
        page = max(1, int(params.get("page") or 1))
    except (TypeError, ValueError):
        page = 1
    try:
        per_page = min(100, max(1, int(params.get("per_page") or 30)))
    except (TypeError, ValueError):
        per_page = 30
    return await mealie_conn.async_list_recipes(hass, query=q, page=page, per_page=per_page)


async def _cmd_mealie_recipe_detail(hass: HomeAssistant, slug: str) -> dict[str, Any]:
    """Fetch a Mealie recipe by slug and annotate ingredients against local list and catalog.

    Fetches from Mealie outside ``_get_lock(hass)``, then snapshots active item keys and
    ``data["history"]`` under the lock for ingredient matching.

    Args:
        hass: Active Home Assistant instance.
        slug: Mealie recipe slug or ID.

    Returns:
        dict[str, Any]: ``{"ok": True, "recipe": dict}`` or ``{"ok": False, "error": str}``.
    """
    ok, res = await mealie_conn.async_get_recipe(hass, slug, timeout=15.0)
    if not ok or not isinstance(res, dict):
        return {"ok": False, "error": str(res or "Recipe not found")}

    async with _get_lock(hass):
        data = await _load_data(hass)
        active_keys = {_norm_key(it.get("name")) for it in (data.get("items") or []) if not it.get("checked")}
        history_map = dict(data.get("history") or {})

    recipe = _normalize_mealie_recipe_detail(res, active_keys, history_map)
    return {"ok": True, "recipe": recipe}


async def _cmd_mealie_import_url(hass: HomeAssistant, url: str) -> dict[str, Any]:
    """Import a recipe URL into Mealie and return its normalized detail payload.

    Args:
        hass: Active Home Assistant instance.
        url: Source recipe webpage URL to scrape in Mealie.

    Returns:
        dict[str, Any]: ``{"ok": True, "slug": str, "recipe": dict}`` (falling back to a
        minimal ``{"slug": slug, "name": slug}`` if the follow-up detail fetch fails), or
        ``{"ok": False, "error": str}``.
    """
    ok, slug, err = await mealie_conn.async_import_recipe_url(hass, url, include_tags=True, timeout=30.0)
    if not ok:
        return {"ok": False, "error": err}

    detail_res = await _cmd_mealie_recipe_detail(hass, slug)
    if not detail_res.get("ok"):
        return {"ok": True, "slug": slug, "recipe": {"slug": slug, "name": slug}}
    return {
        "ok": True,
        "slug": slug,
        "recipe": detail_res["recipe"],
    }


async def _cmd_mealie_mealplan(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """List scheduled Mealie meal-plan entries across an optional date range.

    Args:
        hass: Active Home Assistant instance.
        params: Query params supporting optional ISO ``start_date`` and ``end_date``.

    Returns:
        dict[str, Any]: Meal-plan payload from ``mealie_conn.async_list_mealplan``.
    """
    return await mealie_conn.async_list_mealplan(
        hass,
        start_date=params.get("start_date"),
        end_date=params.get("end_date"),
    )


async def _cmd_mealie_mealplan_add(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Schedule a recipe or free-text meal entry on the Mealie meal plan.

    Args:
        hass: Active Home Assistant instance.
        params: Payload supporting ``date``, ``entry_type``/``entryType`` (default
            ``"dinner"``), ``recipe_id``/``recipeId``, ``title``, and ``text``.

    Returns:
        dict[str, Any]: Creation result from ``mealie_conn.async_add_mealplan``.
    """
    return await mealie_conn.async_add_mealplan(
        hass,
        entry_date=params.get("date"),
        entry_type=params.get("entry_type") or params.get("entryType") or "dinner",
        recipe_id=params.get("recipe_id") or params.get("recipeId") or "",
        title=params.get("title") or "",
        text=params.get("text") or "",
    )


async def _cmd_mealie_mealplan_delete(hass: HomeAssistant, plan_id: Any) -> dict[str, Any]:
    """Delete a scheduled meal-plan entry from Mealie by ID.

    Args:
        hass: Active Home Assistant instance.
        plan_id: Mealie meal-plan entry ID.

    Returns:
        dict[str, Any]: Deletion result from ``mealie_conn.async_delete_mealplan``.
    """
    return await mealie_conn.async_delete_mealplan(hass, plan_id)


async def _cmd_mealie_mealplan_ingredients(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Aggregate and deduplicate ingredients across Mealie meal-plan recipes in a date window.

    Defaults to a 14-day window starting today (clamped to <= 60 days), batch-fetches
    unique referenced recipes concurrently outside ``_get_lock(hass)``, snapshots active
    list and catalog under the lock, merges identical ingredients (summing compatible
    units or concatenating incompatible units), and sorts results by aisle order.

    Args:
        hass: Active Home Assistant instance.
        params: Query params supporting optional ISO ``start_date`` and ``end_date``.

    Returns:
        dict[str, Any]: Dict with keys ``ok``, ``start_date``, ``end_date``,
        ``recipes_count``, ``recipe_names``, ``ingredients`` (list of aggregated
        ingredient dicts), and ``error`` on Mealie fetch failure.
    """
    # Default to a 14-day window when no dates are given; clamp spans to <= 60 days to bound Mealie fetches.
    today = now_ny().date()
    start_d = _parse_iso_date_str(params.get("start_date")) or today
    if params.get("end_date"):
        end_d = _parse_iso_date_str(params.get("end_date")) or start_d
    elif params.get("start_date"):
        end_d = start_d
    else:
        end_d = start_d + timedelta(days=13)
    if end_d < start_d:
        end_d = start_d
    if (end_d - start_d).days > 60:
        end_d = start_d + timedelta(days=60)

    ok, res = await mealie_conn.async_get_mealplans_raw(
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
            "recipes_count": 0,
            "recipe_names": [],
            "ingredients": [],
        }

    raw_entries = _extract_mealie_items(res)
    unique_targets: list[tuple[str, str]] = []
    seen_targets: set[str] = set()
    for e in raw_entries:
        rec = e.get("recipe")
        slug_or_id = ""
        r_name = ""
        if isinstance(rec, dict):
            slug_or_id = str(rec.get("slug") or rec.get("id") or "").strip()
            r_name = str(rec.get("name") or "").strip()
        if not slug_or_id:
            slug_or_id = str(e.get("recipeId") or "").strip()
        if slug_or_id and slug_or_id not in seen_targets:
            seen_targets.add(slug_or_id)
            unique_targets.append((slug_or_id, r_name))

    if not unique_targets:
        return {
            "ok": True,
            "start_date": start_d.isoformat(),
            "end_date": end_d.isoformat(),
            "recipes_count": 0,
            "recipe_names": [],
            "ingredients": [],
        }

    # Fetch full recipe details concurrently outside shopping_lock before snapshotting local data.
    fetched_recipes = await mealie_conn.async_fetch_recipes_batch(
        hass,
        [s for s, _ in unique_targets],
        concurrency=6,
        timeout=15.0,
    )

    async with _get_lock(hass):
        data = await _load_data(hass)
        active_keys = {_norm_key(it.get("name")) for it in (data.get("items") or []) if not it.get("checked")}
        history_map = dict(data.get("history") or {})

    recipe_names: list[str] = []
    agg: dict[str, dict[str, Any]] = {}

    for raw_rec in fetched_recipes:
        if not isinstance(raw_rec, dict):
            continue
        detail = _normalize_mealie_recipe_detail(raw_rec, active_keys, history_map)
        r_name = detail["name"]
        if r_name and r_name not in recipe_names:
            recipe_names.append(r_name)

        for ing in detail["ingredients"]:
            ikey = _norm_key(ing["name"])
            if not ikey:
                continue
            existing = agg.get(ikey)
            if existing is None:
                agg[ikey] = {
                    "name": ing["name"],
                    "qty": ing["qty"],
                    "qty_num": float(ing.get("qty_num") or 1.0),
                    "unit": str(ing.get("unit") or "").strip(),
                    "qty_parts": [ing["qty"]] if ing["qty"] else [],
                    "aisle": ing["aisle"],
                    "stores": list(ing.get("stores") or []),
                    "price": ing.get("price"),
                    "already_on_list": bool(ing.get("already_on_list")),
                    "from_recipes": [r_name] if r_name else [],
                }
            else:
                if r_name and r_name not in existing["from_recipes"]:
                    existing["from_recipes"].append(r_name)
                new_q = str(ing.get("qty") or "").strip()
                new_u = str(ing.get("unit") or "").strip()
                new_n = float(ing.get("qty_num") or 1.0)
                # Sum quantities numerically only when units match; otherwise join incompatible
                # measurements (e.g. "2 cloves + 1 tsp") so no recipe requirement is lost.
                if existing["unit"].lower() == new_u.lower() and existing["qty"] and new_q:
                    combined_n = round(float(existing["qty_num"]) + new_n, 2)
                    existing["qty_num"] = combined_n
                    existing["qty"] = f"{_format_qty_num(combined_n)} {existing['unit']}".strip()
                    existing["qty_parts"] = [existing["qty"]]
                elif new_q:
                    if new_q not in existing["qty_parts"]:
                        existing["qty_parts"].append(new_q)
                    existing["qty"] = " + ".join(existing["qty_parts"])

    merged_out: list[dict[str, Any]] = []
    for entry in agg.values():
        merged_out.append({
            "name": entry["name"],
            "qty": entry["qty"],
            "aisle": entry["aisle"],
            "stores": entry["stores"],
            "price": entry["price"],
            "already_on_list": entry["already_on_list"],
            "from_recipes": entry["from_recipes"],
        })

    merged_out.sort(key=lambda x: (_AISLE_ORDER.get(x["aisle"], 99), x["name"].lower()))
    return {
        "ok": True,
        "start_date": start_d.isoformat(),
        "end_date": end_d.isoformat(),
        "recipes_count": len(recipe_names),
        "recipe_names": recipe_names,
        "ingredients": merged_out,
    }


async def async_mealie_save_recipe(
    hass: HomeAssistant,
    *,
    name: str,
    description: str = "",
    servings: Any = None,
    ingredients: Any = None,
    instructions: Any = None,
) -> dict[str, Any]:
    """Create a recipe in Mealie v3 and populate its ingredients, servings, and instructions.

    Delegates directly to ``mealie_conn.async_save_recipe`` (invoked from both HTTP
    ``cmd=mealie_save_recipe`` and the ``home_hub.shopping_mealie_save`` WS service).

    Args:
        hass: Active Home Assistant instance.
        name: Recipe title.
        description: Optional recipe summary/description.
        servings: Optional serving count (int/float/str).
        ingredients: Optional list or newline-delimited string of ingredient lines.
        instructions: Optional list or newline-delimited string of instruction steps.

    Returns:
        dict[str, Any]: Save response dict from ``mealie_conn.async_save_recipe``.
    """
    return await mealie_conn.async_save_recipe(
        hass,
        name=name,
        description=description,
        servings=servings,
        ingredients=ingredients,
        instructions=instructions,
    )


# ---------------------------------------------------------------------------
# Walmart / Purchase History Importer (JSON, CSV, Gemini Text Fallback)
# ---------------------------------------------------------------------------

_IMPORT_NOISE_EXACT: set[str] = {
    "subtotal", "sub total", "total", "order total", "estimated total", "grand total",
    "tax", "sales tax", "estimated tax", "delivery", "delivery fee", "shipping",
    "shipping fee", "driver tip", "tip", "bag fee", "service fee", "discount",
    "savings", "promo", "coupon", "refund", "credit", "adjustment",
    "buy again", "reorder", "view details", "track order", "see more", "add to cart",
    "item", "items", "product", "products", "price", "quantity", "qty", "name", "title",
}

_IMPORT_CSV_HEADER_ALIASES: dict[str, tuple[str, ...]] = {
    "name": ("name", "title", "product", "product_name", "product name", "item", "item_name", "item name", "description"),
    "brand": ("brand", "brand_name", "brand name", "manufacturer"),
    "price": ("price", "unit_price", "unit price", "item_price", "item price", "cost", "amount", "line_price"),
    "count": ("count", "times_bought", "times bought", "purchase_count", "order_count", "frequency", "quantity", "qty"),
    "qty": ("qty", "size", "pack_size", "pack size", "unit", "weight", "package"),
    "image_url": ("image_url", "image url", "image", "thumbnail", "thumbnail_url", "img", "photo"),
    "upc": ("upc", "gtin", "barcode", "ean", "sku"),
    "us_item_id": ("us_item_id", "usitemid", "item_id", "item id", "product_id", "product id", "walmart_id"),
    "department": ("department", "dept", "category", "categories", "department_path", "department path", "category_path"),
    "nutrient_claims": ("nutrient_claims", "nutrient claims", "claims", "dietary_claims", "dietary claims", "dietary", "labels", "tags"),
    "ingredients": ("ingredients", "ingredient_list", "ingredient list", "ingredients_text"),
    "allergens": ("allergens", "allergen", "contains"),
    "product_url": ("product_url", "product url", "url", "link", "href"),
}


def _clean_imported_product_name(raw_name: Any, existing_qty: str = "") -> tuple[str, str]:
    """Clean verbose retailer product titles while rejecting receipt/UI noise lines.

    Filters out totals/fees/UI labels (``_IMPORT_NOISE_EXACT``), pure numbers/symbols,
    and ``"+N more"`` counters; trims long trailing packaging boilerplate; and caps
    titles at 96 characters on a word/comma boundary.

    Args:
        raw_name: Raw product title string from an import payload.
        existing_qty: Preserved on rejected lines; accepted imports always normalize
            ``qty`` to ``"1"`` so package sizes are never treated as counts.

    Returns:
        tuple[str, str]: ``(cleaned_name, qty_str)`` where ``cleaned_name`` is ``""``
        when the line should be discarded.
    """
    s = re.sub(r"\s+", " ", str(raw_name or "").strip())
    s = s.strip("•-*|>· ")
    if not s or len(s) < 2:
        return "", existing_qty
    low = s.lower()
    if low in _IMPORT_NOISE_EXACT:
        return "", existing_qty
    if re.match(r"^[\d\s$.,%+\-/]+$", s):
        return "", existing_qty
    if re.match(r"^\+\d+\s*(more|items?)$", low):
        return "", existing_qty

    # Never copy package sizes (e.g. "8 oz") into qty; imported history always defaults to count "1"
    qty_out = "1"

    # Strip overly verbose trailing packaging / "1 Count" fluff on long Walmart titles
    if len(s) > 42:
        s = re.sub(
            r"(?:,\s*|\s+)(?:\(?\b1\s*(?:count|ct|each|ea|pk|pack)\b\)?|"
            r"\bplastic\s+(?:jug|bottle|tub|container)\b|"
            r"\bresealable\s+(?:bag|pouch|pack)\b|"
            r"\b(?:fresh|frozen|shelf[- ]stable)\s+tray\b)\s*$",
            "",
            s,
            flags=re.IGNORECASE,
        ).strip(" ,;-")

    if len(s) > 96:
        # Cut cleanly at last comma or space before 96 chars
        cut = s[:96]
        last_sep = max(cut.rfind(","), cut.rfind(" "))
        s = (cut[:last_sep] if last_sep > 40 else cut).strip(" ,;-")

    return s, qty_out


def _extract_price_any(raw_val: Any) -> float | None:
    """Recursively extract a sane positive USD price (< $5,000) from heterogeneous values.

    Args:
        raw_val: Nested retailer price dict (checking ``price``, ``currentPrice``,
            ``unitPrice``, ``priceString``, ``amount``, ``value``), number, or formatted
            currency string.

    Returns:
        float | None: Price rounded to 2 decimals if ``0 < price < 5000``, else ``None``.
    """
    if raw_val is None or isinstance(raw_val, bool):
        return None
    if isinstance(raw_val, dict):
        for k in ("price", "currentPrice", "unitPrice", "priceString", "amount", "value"):
            if k in raw_val:
                p = _extract_price_any(raw_val[k])
                if p is not None:
                    return p
        return None
    if isinstance(raw_val, (int, float)):
        f = float(raw_val)
        return round(f, 2) if 0 < f < 5000 else None
    s = str(raw_val or "").strip()
    if not s:
        return None
    m = re.search(r"(\d{1,4}(?:,\d{3})*(?:\.\d{1,2})?)", s)
    if not m:
        return None
    try:
        f = float(m.group(1).replace(",", ""))
        return round(f, 2) if 0 < f < 5000 else None
    except ValueError:
        return None


def _is_zero_count(raw_val: Any) -> bool:
    """Check whether an imported purchase count is explicitly zero.

    Explicit zero marks a bookmarklet price-refresh-only record that should update
    store prices without inflating purchase counts or auto-promoting staples.

    Args:
        raw_val: Raw count field from an imported record.

    Returns:
        bool: ``True`` if ``raw_val`` represents numeric ``0`` or ``"0"``.
    """
    if raw_val is None or isinstance(raw_val, bool):
        return False
    if isinstance(raw_val, (int, float)):
        return int(round(float(raw_val))) == 0
    return str(raw_val or "").strip() == "0"


def _extract_count_int(raw_val: Any, default: int = 1) -> int:
    """Parse a clamped integer purchase count (``1..999``) from an import field.

    Args:
        raw_val: Numeric or string count field.
        default: Fallback returned when ``raw_val`` is missing, boolean, or unparseable.

    Returns:
        int: Clamped integer purchase count in ``1..999`` (or ``default``).
    """
    if raw_val is None or isinstance(raw_val, bool):
        return default
    if isinstance(raw_val, (int, float)):
        v = int(round(float(raw_val)))
        return max(1, min(v, 999))
    m = re.search(r"(\d+)", str(raw_val or ""))
    if m:
        try:
            return max(1, min(int(m.group(1)), 999))
        except ValueError:
            pass
    return default


def _dedupe_and_finalize_imported_items(raw_records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate imported records across name, ``us_item_id``, and canonical UPC.

    Merges purchase counts (summing normal records, preserving ``price_refresh_only``
    records without inflating counts), keeps the lowest or refreshed price, fills
    missing brand/department/image/URL/UPC/claims/allergens, and sorts by count desc.

    Args:
        raw_records: List of pre-mapped import record dicts.

    Returns:
        list[dict[str, Any]]: Deduplicated, finalized import item dicts sorted by
        ``(-count, name.lower())``.
    """
    agg: dict[str, dict[str, Any]] = {}
    by_us_id: dict[str, str] = {}
    by_upc: dict[str, str] = {}
    for rec in raw_records:
        if not isinstance(rec, dict):
            continue
        raw_name = rec.get("name") or ""
        clean_name, _ = _clean_imported_product_name(raw_name, "1")
        clean_qty = "1"
        us_item_id = _normalize_us_item_id(rec.get("us_item_id"), rec.get("url"))
        upc = re.sub(r"\D+", "", str(rec.get("upc") or ""))
        if not (8 <= len(upc) <= 14):
            upc = ""
        upc_canon = _upc_canonical_key(upc)
        if not clean_name and not us_item_id:
            continue
        # Resolve dedupe key across name -> retailer us_item_id -> raw/canonical UPC so
        # renamed titles or price-only sweeps still coalesce onto the same product record.
        key = _norm_key(clean_name) if clean_name else f"__wm_{us_item_id}"
        if not key:
            continue
        if key not in agg and us_item_id and us_item_id in by_us_id:
            key = by_us_id[us_item_id]
        if key not in agg and upc:
            if upc in by_upc:
                key = by_upc[upc]
            elif upc_canon and upc_canon in by_upc:
                key = by_upc[upc_canon]

        brand = str(rec.get("brand") or "").strip()[:60]
        price = _extract_price_any(rec.get("price"))
        raw_cnt = rec.get("count")
        # Price-refresh-only sweeps (e.g. bookmarklet catalog checks with count=0) update
        # prices without inflating purchase counts or auto-promoting items to staples.
        price_refresh_only = _parse_bool(rec.get("price_refresh_only"), False) or _is_zero_count(raw_cnt)
        if price_refresh_only and (raw_cnt is None or _is_zero_count(raw_cnt)):
            count = 0
        else:
            count = _extract_count_int(raw_cnt, default=1)
        image_url = _clean_image_url(rec.get("image_url"))
        product_url = _clean_product_url(rec.get("product_url") or rec.get("url"))
        department, department_path = _normalize_department(rec.get("department"), rec.get("department_path"))
        ingredients = str(rec.get("ingredients") or "").strip()
        nutrient_claims = _extract_nutrient_claims(
            f"{clean_name} {brand} {department} {ingredients}",
            existing=rec.get("nutrient_claims"),
        )
        allergens = _extract_allergens(ingredients, existing=rec.get("allergens"))

        existing = agg.get(key)
        if existing is None:
            agg[key] = {
                "name": clean_name,
                "brand": brand,
                "aisle": _guess_aisle(clean_name, department, brand=brand),
                "qty": clean_qty,
                "price": price,
                "count": count,
                "price_refresh_only": price_refresh_only,
                "image_url": image_url,
                "product_url": product_url,
                "upc": upc,
                "us_item_id": us_item_id,
                "department": department,
                "department_path": department_path,
                "nutrient_claims": nutrient_claims,
                "ingredients": ingredients,
                "allergens": allergens,
            }
            if us_item_id:
                by_us_id[us_item_id] = key
            if upc:
                by_upc[upc] = key
                if upc_canon:
                    by_upc[upc_canon] = key
        else:
            if clean_name and not existing["name"]:
                existing["name"] = clean_name
                if existing["aisle"] == "other":
                    existing["aisle"] = _guess_aisle(clean_name, existing["department"], brand=existing["brand"] or brand)
            if existing.get("price_refresh_only") and price_refresh_only:
                existing["count"] = max(int(existing["count"]), count)
            elif not price_refresh_only:
                if existing.get("price_refresh_only"):
                    existing["price_refresh_only"] = False
                    existing["count"] = count
                else:
                    existing["count"] = min(999, int(existing["count"]) + count)
            if price is not None and price > 0:
                if price_refresh_only or existing["price"] is None or price < float(existing["price"]):
                    existing["price"] = price
            if brand and not existing["brand"]:
                existing["brand"] = brand
                if existing["aisle"] == "other":
                    existing["aisle"] = _guess_aisle(existing["name"], existing["department"], brand=brand)
            if not existing["qty"]:
                existing["qty"] = clean_qty
            if image_url and not existing["image_url"]:
                existing["image_url"] = image_url
            if product_url and not existing["product_url"]:
                existing["product_url"] = product_url
            if upc and not existing["upc"]:
                existing["upc"] = upc
                by_upc[upc] = key
                if upc_canon:
                    by_upc[upc_canon] = key
            if us_item_id and not existing["us_item_id"]:
                existing["us_item_id"] = us_item_id
                by_us_id[us_item_id] = key
            if department and not existing["department"]:
                existing["department"] = department
                existing["department_path"] = department_path
                dept_aisle = _map_department_to_aisle(department, department_path)
                if dept_aisle:
                    existing["aisle"] = dept_aisle
            if ingredients and not existing["ingredients"]:
                existing["ingredients"] = ingredients
            if nutrient_claims:
                existing["nutrient_claims"] = _extract_nutrient_claims(
                    "",
                    existing=list(existing.get("nutrient_claims") or []) + nutrient_claims,
                )
            if allergens:
                existing["allergens"] = _extract_allergens(
                    "",
                    existing=list(existing.get("allergens") or []) + allergens,
                )

    out = list(agg.values())
    out.sort(key=lambda x: (-int(x["count"]), x["name"].lower()))
    return out


def _normalize_json_item_dict(
    entry: dict[str, Any],
    *,
    default_price_refresh_only: bool = False,
) -> dict[str, Any] | None:
    """Map heterogeneous retailer or bookmarklet JSON item shapes into a canonical record.

    Inspects camelCase/snake_case aliases and nested ``productInfo`` / ``imageInfo``
    containers used by Walmart, Target, and bookmarklet scrapers.

    Args:
        entry: Raw product JSON object.
        default_price_refresh_only: Default ``price_refresh_only`` flag inherited from
            the enclosing JSON envelope when omitted on individual items.

    Returns:
        dict[str, Any] | None: Canonical pre-deduplication import dict, or ``None`` if
        ``entry`` is not a dict or lacks both a product name and ``us_item_id``.
    """
    if not isinstance(entry, dict):
        return None
    name = (
        entry.get("name")
        or entry.get("title")
        or entry.get("productName")
        or entry.get("product_name")
        or entry.get("description")
        or entry.get("item")
    )
    pi = entry.get("productInfo") if isinstance(entry.get("productInfo"), dict) else {}
    if not name and pi:
        name = pi.get("name") or pi.get("title")

    item_url = (
        entry.get("product_url")
        or entry.get("productUrl")
        or entry.get("canonicalUrl")
        or entry.get("url")
        or entry.get("href")
        or entry.get("link")
        or (pi.get("canonicalUrl") if pi else "")
        or ""
    )
    product_url = _clean_product_url(item_url)
    us_item_id = _normalize_us_item_id(
        entry.get("us_item_id")
        or entry.get("usItemId")
        or entry.get("itemId")
        or entry.get("productId")
        or (pi.get("usItemId") if pi else ""),
        item_url,
    )
    if not name and not us_item_id:
        return None

    brand = entry.get("brand") or entry.get("brandName") or entry.get("manufacturer") or ""
    if not brand and pi:
        brand = pi.get("brand") or ""

    price = None
    for pk in ("price", "unit_price", "unitPrice", "item_price", "itemPrice", "currentPrice", "priceInfo", "linePrice"):
        if pk in entry and entry[pk] is not None:
            price = _extract_price_any(entry[pk])
            if price is not None:
                break

    count_raw = (
        entry.get("count")
        if entry.get("count") is not None
        else entry.get("times_bought")
        if entry.get("times_bought") is not None
        else entry.get("purchase_count")
        if entry.get("purchase_count") is not None
        else entry.get("order_count")
    )
    raw_pro = (
        entry.get("price_refresh_only")
        if "price_refresh_only" in entry
        else entry.get("priceRefreshOnly")
    )
    price_refresh_only = _parse_bool(raw_pro, default_price_refresh_only) or _is_zero_count(count_raw)
    if price_refresh_only and (count_raw is None or _is_zero_count(count_raw)):
        count = 0
    else:
        count = _extract_count_int(count_raw, default=1)

    # Never copy product package sizes into history qty; default to simple integer purchase count "1"
    qty = "1"

    image_url = (
        entry.get("image_url")
        or entry.get("imageUrl")
        or entry.get("image")
        or entry.get("thumbnail")
        or entry.get("thumbnailUrl")
        or ""
    )
    if not image_url and isinstance(entry.get("imageInfo"), dict):
        image_url = entry["imageInfo"].get("thumbnailUrl") or entry["imageInfo"].get("url") or ""

    upc = entry.get("upc") or entry.get("gtin") or entry.get("barcode") or (pi.get("upc") if pi else "") or ""
    department = (
        entry.get("department")
        or entry.get("category")
        or entry.get("categoryPath")
        or (pi.get("category") if pi else "")
        or ""
    )
    department_path = entry.get("department_path") or entry.get("departmentPath") or entry.get("category_path")
    nutrient_claims = (
        entry.get("nutrient_claims")
        if entry.get("nutrient_claims") is not None
        else entry.get("claims")
        if entry.get("claims") is not None
        else entry.get("dietary_claims")
        if entry.get("dietary_claims") is not None
        else entry.get("labels")
    )
    ingredients = (
        entry.get("ingredients")
        or entry.get("ingredients_text")
        or entry.get("ingredientsText")
        or ""
    )
    allergens = (
        entry.get("allergens")
        if entry.get("allergens") is not None
        else entry.get("allergens_list")
    )
    return {
        "name": name or "",
        "brand": brand,
        "price": price,
        "count": count,
        "price_refresh_only": price_refresh_only,
        "qty": qty,
        "image_url": image_url,
        "product_url": product_url,
        "upc": upc,
        "us_item_id": us_item_id,
        "url": item_url,
        "department": department,
        "department_path": department_path,
        "nutrient_claims": nutrient_claims,
        "ingredients": ingredients,
        "allergens": allergens,
    }


def _parse_json_history_items(parsed: Any) -> list[dict[str, Any]]:
    """Extract, normalize, and deduplicate product entries from decoded JSON structures.

    Accepts a top-level list, an envelope dict containing ``items``, ``orders[].items``,
    ``products``, ``data``, or ``history``, or a single product object dict.

    Args:
        parsed: JSON-decoded Python object.

    Returns:
        list[dict[str, Any]]: Deduplicated list of finalized import records.
    """
    raw_entries: list[dict[str, Any]] = []
    top_price_refresh_only = False
    if isinstance(parsed, list):
        raw_entries = [x for x in parsed if isinstance(x, dict)]
    elif isinstance(parsed, dict):
        top_raw_pro = (
            parsed.get("price_refresh_only")
            if "price_refresh_only" in parsed
            else parsed.get("priceRefreshOnly")
        )
        top_price_refresh_only = _parse_bool(top_raw_pro, False)
        if isinstance(parsed.get("items"), list):
            raw_entries.extend(x for x in parsed["items"] if isinstance(x, dict))
        if isinstance(parsed.get("orders"), list):
            for order in parsed["orders"]:
                if isinstance(order, dict) and isinstance(order.get("items"), list):
                    raw_entries.extend(x for x in order["items"] if isinstance(x, dict))
        if not raw_entries:
            for alt_k in ("products", "data", "history"):
                val = parsed.get(alt_k)
                if isinstance(val, list):
                    raw_entries.extend(x for x in val if isinstance(x, dict))
                    break
        if not raw_entries and any(k in parsed for k in ("name", "title", "productName", "us_item_id", "usItemId")):
            raw_entries = [parsed]

    normalized = []
    for entry in raw_entries:
        item = _normalize_json_item_dict(entry, default_price_refresh_only=top_price_refresh_only)
        if item is not None:
            normalized.append(item)
    return _dedupe_and_finalize_imported_items(normalized)


def _parse_csv_history_items(text: str) -> list[dict[str, Any]] | None:
    """Parse CSV or TSV purchase history exports using header-alias resolution.

    Args:
        text: Raw tabular text (comma- or tab-delimited, at least 2 non-empty lines).

    Returns:
        list[dict[str, Any]] | None: Deduplicated import records when a recognized
        ``name`` column header is present, or ``None`` if ``text`` is not a recognized
        CSV/TSV table (signaling the caller to fall through to Gemini text extraction).
    """
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if len(lines) < 2:
        return None
    header_line = lines[0]
    delim = "\t" if ("\t" in header_line and "," not in header_line) else ","
    if delim not in header_line:
        return None

    try:
        reader = csv.DictReader(io.StringIO(text), delimiter=delim)
        if not reader.fieldnames:
            return None
        field_map: dict[str, str] = {}
        for fn in reader.fieldnames:
            norm_fn = re.sub(r"[^a-z0-9_ ]+", "", str(fn or "").strip().lower()).strip()
            if norm_fn:
                field_map[norm_fn] = fn

        def _find_col(canonical: str) -> str | None:
            """Return the original CSV header name matching the first known alias for ``canonical``.

            Args:
                canonical: Logical field name key in ``_IMPORT_CSV_HEADER_ALIASES``.

            Returns:
                str | None: Original CSV column name if present, else ``None``.
            """
            for alias in _IMPORT_CSV_HEADER_ALIASES[canonical]:
                if alias in field_map:
                    return field_map[alias]
            return None

        name_col = _find_col("name")
        if not name_col:
            return None
        brand_col = _find_col("brand")
        price_col = _find_col("price")
        count_col = _find_col("count")
        qty_col = _find_col("qty")
        img_col = _find_col("image_url")
        upc_col = _find_col("upc")
        us_id_col = _find_col("us_item_id")
        dept_col = _find_col("department")
        claims_col = _find_col("nutrient_claims")
        ing_col = _find_col("ingredients")
        allergens_col = _find_col("allergens")
        url_col = _find_col("product_url")

        rows: list[dict[str, Any]] = []
        for row in reader:
            if not isinstance(row, dict):
                continue
            r_name = row.get(name_col)
            if not r_name or not str(r_name).strip():
                continue
            r_count_raw = row.get(count_col) if count_col else None
            # When 'qty' matched both count and size aliases, avoid interpreting a package size as purchase count.
            if count_col == qty_col and r_count_raw and _is_package_size_str(str(r_count_raw)):
                r_count_raw = 1
            rows.append({
                "name": r_name,
                "brand": row.get(brand_col) if brand_col else "",
                "price": row.get(price_col) if price_col else None,
                "count": r_count_raw,
                "qty": "1",
                "image_url": row.get(img_col) if img_col else "",
                "product_url": row.get(url_col) if url_col else "",
                "upc": row.get(upc_col) if upc_col else "",
                "us_item_id": row.get(us_id_col) if us_id_col else "",
                "department": row.get(dept_col) if dept_col else "",
                "nutrient_claims": row.get(claims_col) if claims_col else "",
                "ingredients": row.get(ing_col) if ing_col else "",
                "allergens": row.get(allergens_col) if allergens_col else "",
            })
        return _dedupe_and_finalize_imported_items(rows)
    except Exception:
        return None


async def _parse_raw_text_history_gemini(hass: HomeAssistant, text: str) -> tuple[list[dict[str, Any]], str | None]:
    """Use Gemini to extract and deduplicate purchased items from pasted order/receipt text.

    Truncates input to 35,000 characters, calls ``gemini_conn.async_gemini_generate_json``,
    and normalizes/deduplicates the returned items via ``_parse_json_history_items``.

    Args:
        hass: Active Home Assistant instance.
        text: Unstructured pasted order history or receipt text.

    Returns:
        tuple[list[dict[str, Any]], str | None]: ``(items, error)`` where ``error`` is
        ``None`` on success.
    """
    snippet = str(text or "").strip()[:35000]
    if not snippet:
        return [], "Import payload is empty"

    prompt = (
        "Extract every purchased grocery, household, or retail product item from the pasted order history / receipt text below.\n"
        "Skip order headers, delivery fees, tips, taxes, subtotals, discounts, navigation links, and non-product UI lines.\n"
        "Deduplicate identical products by summing how many times they appear into `count`.\n\n"
        "Return strict JSON with this exact shape:\n"
        '{\n'
        '  "items": [\n'
        '    {\n'
        '      "name": "Whole Milk, 1 gal",\n'
        '      "brand": "Great Value",\n'
        '      "price": 3.48,\n'
        '      "qty": "1",\n'
        '      "count": 3\n'
        '    }\n'
        '  ]\n'
        '}\n'
        "Rules:\n"
        "- `price` must be a numeric USD unit price (or null if not present in the text).\n"
        "- `count` must be an integer >= 1.\n"
        "- Clean product names cleanly (readable grocery names, no trailing '1 Count' noise).\n\n"
        f"Pasted text:\n{snippet}"
    )
    parsed, err = await gemini_conn.async_gemini_generate_json(hass, prompt, timeout=35.0)
    if err or parsed is None:
        return [], err or "Gemini could not parse pasted purchase history"

    if isinstance(parsed, list):
        raw_items = parsed
    elif isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
        raw_items = parsed["items"]
    else:
        return [], "Gemini returned unexpected JSON format"

    return _parse_json_history_items(raw_items), None


def _extract_payload_source_store(
    payload: Any,
    valid_store_ids: set[str],
) -> tuple[str, bool]:
    """Inspect a JSON import envelope for an embedded store ID and ``raw_text`` fallback.

    Maps legacy ``pricechopper`` aliases onto ``market32`` when configured.

    Args:
        payload: Import payload dict or JSON string.
        valid_store_ids: Whitelist of configured store IDs.

    Returns:
        tuple[str, bool]: ``(valid_store_id, has_non_empty_raw_text)``.
    """
    parsed_obj: dict[str, Any] | None = None
    if isinstance(payload, dict):
        parsed_obj = payload
    elif isinstance(payload, str):
        s = payload.strip()
        if s.startswith("{"):
            try:
                loaded = json.loads(s)
                if isinstance(loaded, dict):
                    parsed_obj = loaded
            except Exception:
                parsed_obj = None
    if not isinstance(parsed_obj, dict):
        return "", False

    has_raw_text = bool(str(parsed_obj.get("raw_text") or "").strip())
    raw_src = str(
        parsed_obj.get("source")
        or parsed_obj.get("store_id")
        or parsed_obj.get("store")
        or ""
    ).strip().lower()
    src_clean = re.sub(r"[^a-z0-9_-]+", "", raw_src)
    if src_clean in ("pricechopper", "price_chopper", "price-chopper") and "market32" in valid_store_ids:
        src_clean = "market32"
    if src_clean and src_clean in valid_store_ids:
        return src_clean, has_raw_text
    return "", has_raw_text


async def _parse_history_import_payload(
    hass: HomeAssistant,
    payload: Any,
) -> tuple[list[dict[str, Any]], str, str | None]:
    """Auto-detect and parse JSON, CSV/TSV, or raw pasted text purchase history payloads.

    Tries structured JSON first (falling back to embedded ``raw_text`` via Gemini if the
    JSON envelope carried unstructured text), then CSV/TSV headers, and finally Gemini
    text extraction.

    Args:
        hass: Active Home Assistant instance.
        payload: Dict, list, JSON string, CSV/TSV string, or freeform pasted text.

    Returns:
        tuple[list[dict[str, Any]], str, str | None]:
        ``(items, parse_mode, error)`` where ``parse_mode`` is one of
        ``"none"``, ``"json"``, ``"csv"``, or ``"text_ai"``.
    """
    if payload is None:
        return [], "none", "No import payload provided"

    if isinstance(payload, (list, dict)):
        items = _parse_json_history_items(payload)
        if items:
            return items, "json", None
        if isinstance(payload, dict):
            # Support bookmarklet payloads that wrap raw page text under {"source": ..., "raw_text": ...}.
            wrapped_raw_text = str(payload.get("raw_text") or "").strip()
            if wrapped_raw_text:
                ai_items, ai_err = await _parse_raw_text_history_gemini(hass, wrapped_raw_text)
                if ai_err:
                    return [], "text_ai", ai_err
                if not ai_items:
                    return [], "text_ai", "No grocery/product items could be extracted from pasted text"
                return ai_items, "text_ai", None
        return [], "json", "No valid product items found in JSON payload"

    text = str(payload).strip()
    if not text:
        return [], "none", "Import payload is empty"

    # Format 1: JSON string
    if text[0] in "[{":
        try:
            parsed = json.loads(text)
            items = _parse_json_history_items(parsed)
            if items:
                return items, "json", None
            if isinstance(parsed, dict):
                wrapped_raw_text = str(parsed.get("raw_text") or "").strip()
                if wrapped_raw_text:
                    ai_items, ai_err = await _parse_raw_text_history_gemini(hass, wrapped_raw_text)
                    if ai_err:
                        return [], "text_ai", ai_err
                    if not ai_items:
                        return [], "text_ai", "No grocery/product items could be extracted from pasted text"
                    return ai_items, "text_ai", None
            return [], "json", "Valid JSON detected, but no product items were found"
        except Exception:
            pass

    # Format 2: CSV / TSV string with recognized header
    csv_items = _parse_csv_history_items(text)
    if csv_items is not None:
        if csv_items:
            return csv_items, "csv", None
        return [], "csv", "CSV header detected, but no valid product rows were found"

    # Format 3: Raw pasted text -> Gemini fallback
    ai_items, ai_err = await _parse_raw_text_history_gemini(hass, text)
    if ai_err:
        return [], "text_ai", ai_err
    if not ai_items:
        return [], "text_ai", "No grocery/product items could be extracted from pasted text"
    return ai_items, "text_ai", None


async def _fetch_history_thumbnail(
    hass: HomeAssistant,
    sem: asyncio.Semaphore,
    session: aiohttp.ClientSession,
    cached_map: dict[str, str],
    norm_key: str,
    remote_url: str,
    asset_path: str,
    local_url: str,
) -> None:
    """Download and locally cache a single product thumbnail under a shared semaphore.

    Writes validated image bytes (512 B .. 3 MB) to ``asset_path`` via the executor and
    records ``cached_map[norm_key] = local_url`` on success. Errors are logged and ignored.

    Args:
        hass: Active Home Assistant instance.
        sem: Concurrency limiter shared across the thumbnail batch.
        session: Pooled ``aiohttp.ClientSession``.
        cached_map: Output dict mapping ``norm_key`` to cached ``/local/hub/...`` URL.
        norm_key: Normalized catalog key for the product.
        remote_url: Source HTTPS thumbnail URL.
        asset_path: Destination filesystem path under ``www/hub/assets/shopping/``.
        local_url: Public ``/local/hub/assets/shopping/<slug>.jpg`` URL stored on success.

    Returns:
        None
    """
    async with sem:
        try:
            async with session.get(
                remote_url,
                headers={"User-Agent": "HomeHubShopping/1.0 (homeassistant)"},
                timeout=aiohttp.ClientTimeout(total=6.0),
            ) as resp:
                if resp.status != 200:
                    return
                img_bytes = await resp.read()
                # Reject tiny tracking pixels/error pages (<512B) and oversized payloads (>3MB).
                if 512 <= len(img_bytes) <= 3_000_000:
                    saved = await hass.async_add_executor_job(_save_image_bytes_sync, asset_path, img_bytes)
                    if saved:
                        cached_map[norm_key] = local_url
        except Exception as err:
            _LOGGER.debug("History thumb download error (%s): %s", norm_key, err)


async def _download_history_thumbnails(
    hass: HomeAssistant,
    candidates: list[tuple[str, str]],
) -> dict[str, str]:
    """Download up to 40 uncached remote product thumbnails concurrently (6 at a time).

    Reuses already-cached files on disk under ``www/hub/assets/shopping/`` without
    re-fetching. Must be invoked outside ``_get_lock(hass)``.

    Args:
        hass: Active Home Assistant instance.
        candidates: List of ``(norm_key, remote_url)`` pairs to cache.

    Returns:
        dict[str, str]: Mapping of ``norm_key`` to local ``/local/hub/assets/shopping/...`` URL.
    """
    cached_map: dict[str, str] = {}
    to_download: list[tuple[str, str, str, str]] = []

    for norm_key, remote_url in candidates:
        slug = f"imp_{hashlib.sha256(norm_key.encode('utf-8')).hexdigest()[:12]}"
        asset_path = hass.config.path("www", "hub", "assets", "shopping", f"{slug}.jpg")
        local_url = f"/local/hub/assets/shopping/{slug}.jpg"
        exists = await hass.async_add_executor_job(os.path.isfile, asset_path)
        if exists:
            cached_map[norm_key] = local_url
        elif len(to_download) < 40:
            to_download.append((norm_key, remote_url, asset_path, local_url))

    if not to_download:
        return cached_map

    sem = asyncio.Semaphore(6)

    async with _pooled_session(hass) as session:
        await asyncio.gather(
            *(
                _fetch_history_thumbnail(hass, sem, session, cached_map, k, u, p, lu)
                for k, u, p, lu in to_download
            )
        )
    return cached_map


# ---------------------------------------------------------------------------
# Catalog Indexes, Store Price-Sync Exports, History Commit & Product Enrichment
# ---------------------------------------------------------------------------

def _index_history_by_us_item_id(history_map: dict[str, Any]) -> dict[str, tuple[str, dict[str, Any]]]:
    """Build a lookup index from normalized retailer ``us_item_id`` to ``(history_key, entry)``.

    Args:
        history_map: ``data["history"]`` dict keyed by normalized product name.

    Returns:
        dict[str, tuple[str, dict[str, Any]]]: First-seen mapping per ``us_item_id``.
    """
    out: dict[str, tuple[str, dict[str, Any]]] = {}
    for hk, hv in history_map.items():
        if not isinstance(hv, dict):
            continue
        uid = _normalize_us_item_id(hv.get("us_item_id") or hv.get("usItemId"))
        if uid and uid not in out:
            out[uid] = (hk, hv)
    return out


def _index_history_by_upc(history_map: dict[str, Any]) -> dict[str, tuple[str, dict[str, Any]]]:
    """Build a lookup index across raw, canonical, and zero-padded UPC/EAN variants.

    Args:
        history_map: ``data["history"]`` dict keyed by normalized product name.

    Returns:
        dict[str, tuple[str, dict[str, Any]]]: First-seen mapping from any 8-14 digit
        UPC/EAN variant to ``(history_key, entry)``.
    """
    out: dict[str, tuple[str, dict[str, Any]]] = {}
    for hk, hv in history_map.items():
        if not isinstance(hv, dict):
            continue
        raw_upc = re.sub(r"\D+", "", str(hv.get("upc") or ""))[:14]
        if 8 <= len(raw_upc) <= 14:
            if raw_upc not in out:
                out[raw_upc] = (hk, hv)
            canon = _upc_canonical_key(raw_upc)
            if canon and canon not in out:
                out[canon] = (hk, hv)
            for v in _upc_variants(raw_upc):
                if v not in out:
                    out[v] = (hk, hv)
    return out


def _compute_price_change_diff(
    existing: dict[str, Any] | None,
    store_id: str,
    new_price: float | None,
) -> tuple[float | None, float, bool]:
    """Compare a newly imported store price against the stored price, flagging deltas >= $0.01.

    Prefers the existing entry's per-store price for ``store_id`` over its base ``price``.

    Args:
        existing: Existing history entry dict, or ``None`` for a new product.
        store_id: Target store ID being imported.
        new_price: Newly imported unit price, or ``None``.

    Returns:
        tuple[float | None, float, bool]: ``(prev_price, diff_dollars, price_changed)``.
    """
    prev_price: float | None = None
    if isinstance(existing, dict):
        ex_sp_map = existing.get("store_prices") if isinstance(existing.get("store_prices"), dict) else {}
        existing_sp = ex_sp_map.get(store_id) if isinstance(ex_sp_map.get(store_id), dict) else None
        sp_p = _parse_float(existing_sp.get("price")) if existing_sp else None
        base_p = _parse_float(existing.get("price"))
        if sp_p is not None and sp_p > 0:
            prev_price = sp_p
        elif base_p is not None and base_p > 0:
            prev_price = base_p

    if (
        prev_price is not None
        and prev_price > 0
        and new_price is not None
        and new_price > 0
        and abs(new_price - prev_price) >= 0.01
    ):
        return prev_price, round(new_price - prev_price, 2), True
    return prev_price, 0.0, False


async def _cmd_walmart_ids(hass: HomeAssistant) -> dict[str, Any]:
    """Return all deduplicated ``us_item_id`` records across active items and history (uncapped).

    Prioritizes unchecked active items, then checked items, then history sorted by
    purchase count and recency so bookmarklet price sweeps refresh active needs first.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        dict[str, Any]: ``{"ok": True, "count": int, "us_item_ids": list[str],
        "items": list[{"us_item_id": str, "name": str, "price": float | None}]}``.
    """
    async with _get_lock(hass):
        data = await _load_data(hass)

    us_item_ids: list[str] = []
    items_out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    def _collect_entry(entry: Any) -> None:
        """Append ``entry`` to ``us_item_ids`` and ``items_out`` if it has an unseen ``us_item_id``.

        Args:
            entry: Candidate active-list or history product dict.

        Returns:
            None
        """
        if not isinstance(entry, dict):
            return
        uid = _normalize_us_item_id(entry.get("us_item_id") or entry.get("usItemId"))
        if not uid or uid in seen_ids:
            return
        seen_ids.add(uid)
        sp_map = entry.get("store_prices") if isinstance(entry.get("store_prices"), dict) else {}
        wm_sp = sp_map.get("walmart") if isinstance(sp_map.get("walmart"), dict) else None
        wm_price = _parse_float(wm_sp.get("price")) if wm_sp else None
        if wm_price is None or wm_price <= 0:
            wm_price = _parse_float(entry.get("price"))
        us_item_ids.append(uid)
        items_out.append({
            "us_item_id": uid,
            "name": str(entry.get("name") or "").strip(),
            "price": wm_price,
        })

    # Collect in priority order: unchecked list items -> checked cart items -> popular history.
    active_items = list(data.get("items") or [])
    for it in active_items:
        if isinstance(it, dict) and not it.get("checked"):
            _collect_entry(it)
    for it in active_items:
        if isinstance(it, dict) and it.get("checked"):
            _collect_entry(it)

    history_entries = [h for h in (data.get("history") or {}).values() if isinstance(h, dict)]
    history_entries.sort(key=lambda h: (-int(h.get("count") or 0), -int(h.get("last_used") or 0)))
    for h in history_entries:
        _collect_entry(h)

    return {
        "ok": True,
        "count": len(us_item_ids),
        "us_item_ids": us_item_ids,
        "items": items_out,
    }


async def _cmd_sync_catalog(hass: HomeAssistant) -> dict[str, Any]:
    """Export all Walmart ``us_item_id``s plus the top 80 prioritized items for multi-store price sync.

    Orders ``top_items`` by: (1) unchecked active list items, (2) staples by count/recency,
    and (3) remaining highest-count history items, capped at 80 entries.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        dict[str, Any]: ``{"ok": True, "walmart_ids": list[str], "walmart_count": int,
        "top_items": list[dict]}``.
    """
    async with _get_lock(hass):
        data = await _load_data(hass)

    history_map: dict[str, dict[str, Any]] = data.get("history") or {}
    active_items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    history_entries = [h for h in history_map.values() if isinstance(h, dict)]
    history_entries.sort(key=lambda h: (-int(h.get("count") or 0), -int(h.get("last_used") or 0)))

    walmart_ids: list[str] = []
    seen_wm_ids: set[str] = set()

    def _collect_wm_id(entry: dict[str, Any]) -> None:
        """Record a normalized, deduplicated Walmart ``us_item_id`` from ``entry``.

        Args:
            entry: Active-list or history product dict.

        Returns:
            None
        """
        uid = _normalize_us_item_id(entry.get("us_item_id") or entry.get("usItemId"))
        if uid and uid not in seen_wm_ids:
            seen_wm_ids.add(uid)
            walmart_ids.append(uid)

    for it in active_items:
        if not it.get("checked"):
            _collect_wm_id(it)
    for it in active_items:
        if it.get("checked"):
            _collect_wm_id(it)
    for h in history_entries:
        _collect_wm_id(h)

    top_items: list[dict[str, Any]] = []
    seen_item_keys: set[str] = set()

    def _append_top_item(entry: dict[str, Any], fallback_hist: dict[str, Any] | None = None) -> None:
        """Append a deduplicated summary dict to ``top_items`` (capped at 80 items).

        Hydrates missing brand, UPC, aisle, stores, price, and ``is_staple`` from
        ``fallback_hist`` when ``entry`` comes from the active list.

        Args:
            entry: Primary active-list or history product dict.
            fallback_hist: Optional matching history entry for metadata backfill.

        Returns:
            None
        """
        if len(top_items) >= 80:
            return
        name = str(entry.get("name") or "").strip()
        key = _norm_key(name)
        if not key or key in seen_item_keys:
            return
        seen_item_keys.add(key)
        h_ref = fallback_hist if isinstance(fallback_hist, dict) else None
        brand = str(entry.get("brand") or (h_ref.get("brand") if h_ref else "") or "").strip()
        upc = re.sub(r"\D+", "", str(entry.get("upc") or (h_ref.get("upc") if h_ref else "") or ""))[:14]
        aisle = str(entry.get("aisle") or (h_ref.get("aisle") if h_ref else "") or "other").strip() or "other"
        sp_raw = entry.get("store_prices") if isinstance(entry.get("store_prices"), dict) else {}
        if not sp_raw and h_ref and isinstance(h_ref.get("store_prices"), dict):
            sp_raw = h_ref.get("store_prices") or {}
        store_prices = {
            str(sid): dict(val)
            for sid, val in sp_raw.items()
            if isinstance(val, dict)
        }
        stores = list(entry.get("stores") or [])
        if not stores and h_ref:
            stores = list(h_ref.get("stores") or [])
        price = _parse_float(entry.get("price"))
        if (price is None or price <= 0) and h_ref:
            price = _parse_float(h_ref.get("price"))
        is_staple = bool(entry.get("is_staple")) or (bool(h_ref.get("is_staple")) if h_ref else False)
        top_items.append({
            "name": name,
            "brand": brand,
            "upc": upc,
            "aisle": aisle,
            "price": price,
            "is_staple": is_staple,
            "stores": stores,
            "store_prices": store_prices,
        })

    # 1. All unchecked active items first
    for it in active_items:
        if not it.get("checked"):
            h_match = history_map.get(_norm_key(it.get("name")))
            _append_top_item(it, fallback_hist=h_match if isinstance(h_match, dict) else None)

    # 2. Top staples sorted by count desc, recency desc, name asc
    staple_entries = sorted(
        [h for h in history_entries if h.get("is_staple")],
        key=lambda h: (-int(h.get("count") or 0), -int(h.get("last_used") or 0), str(h.get("name") or "").lower()),
    )
    for h in staple_entries:
        _append_top_item(h)

    # 3. Remaining highest-count history items
    for h in history_entries:
        if not h.get("is_staple"):
            _append_top_item(h)

    return {
        "ok": True,
        "walmart_ids": walmart_ids,
        "walmart_count": len(walmart_ids),
        "top_items": top_items,
    }


async def _cmd_catalog(hass: HomeAssistant, params: dict[str, Any]) -> dict[str, Any]:
    """Return the complete uncapped product catalog with optional server-side filters and sorting.

    Delegates filtering and sorting to ``helpers.shopping_helpers.filter_and_sort_catalog``.

    Args:
        hass: Active Home Assistant instance.
        params: Query params supporting ``q``, ``aisle``, ``store``, ``claim``,
            ``staples_only``, ``priced_only``, and ``sort`` (default ``"popular"``).

    Returns:
        dict[str, Any]: ``{"ok": True, "total": int, "matched": int, "items": list[dict]}``.
    """
    async with _get_lock(hass):
        data = await _load_data(hass)

    history_map: dict[str, dict[str, Any]] = data.get("history") or {}
    stores_cfg: list[dict[str, Any]] = data.get("settings", {}).get("stores") or []
    store_names = {
        str(s.get("id") or "").strip().lower(): f"{s.get('short') or ''} {s.get('name') or ''}".strip()
        for s in stores_cfg
        if isinstance(s, dict) and s.get("id")
    }

    rows, total_count = filter_and_sort_catalog(
        history_map,
        q=str(params.get("q") or ""),
        aisle=str(params.get("aisle") or ""),
        store=str(params.get("store") or ""),
        claim=str(params.get("claim") or ""),
        staples_only=_parse_bool(params.get("staples_only"), False),
        priced_only=_parse_bool(params.get("priced_only"), False),
        sort=str(params.get("sort") or "popular"),
        store_names=store_names,
    )
    return {
        "ok": True,
        "total": total_count,
        "matched": len(rows),
        "items": rows,
    }


async def async_import_history(
    hass: HomeAssistant,
    *,
    payload: Any,
    store_id: str = "walmart",
    auto_staples: bool = True,
    staple_min_count: int = 2,
    download_thumbs: bool = True,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Import retailer purchase history or live price sweeps into ``data["history"]`` and active items.

    Reconciles imported records against existing history by normalized name, ``us_item_id``,
    and canonical UPC. Uses a split-lock workflow: snapshots existing history for preview
    and thumbnail planning under ``_get_lock(hass)``, downloads up to 40 missing thumbnails
    outside the lock, then re-acquires the lock to commit idempotent updates (preserving
    legacy single-store base prices, updating exact per-store prices, syncing active
    unchecked items, and saving `.storage/home_hub.shopping_hub.json`).

    Args:
        hass: Active Home Assistant instance.
        payload: JSON/CSV/raw-text import payload.
        store_id: Target store ID (may be overridden by a valid ``source`` in ``payload``).
        auto_staples: Auto-mark non-refresh items as staples once ``count >= staple_min_count``.
        staple_min_count: Minimum purchase count for automatic staple promotion (>= 1).
        download_thumbs: If ``True``, cache remote HTTPS thumbnails locally before commit.
        dry_run: If ``True``, return summary and top-120 preview without mutating storage.

    Returns:
        dict[str, Any]: On ``dry_run`` or error, ``{"ok": bool, "dry_run": bool,
        "summary": dict, "preview": list[dict], ...}``; on commit, ``{"ok": True,
        "dry_run": False, "summary": dict, "status": full_payload}``.
    """
    default_store_ids = {s["id"] for s in DEFAULT_STORES}
    raw_store_arg = str(store_id or "").strip().lower()
    clean_store = re.sub(r"[^a-z0-9_-]+", "", raw_store_arg) or "walmart"
    payload_source_store, payload_has_raw_text = _extract_payload_source_store(payload, default_store_ids)
    if payload_source_store and (payload_has_raw_text or not raw_store_arg or clean_store == "walmart"):
        clean_store = payload_source_store
    min_cnt = max(1, int(staple_min_count or 2))

    parsed_items, parse_mode, parse_err = await _parse_history_import_payload(hass, payload)
    if parse_err or not parsed_items:
        return {
            "ok": False,
            "dry_run": dry_run,
            "error": parse_err or "No valid items found in import payload",
            "summary": {
                "total_parsed": 0,
                "new_items": 0,
                "updated_items": 0,
                "with_prices": 0,
                "with_images": 0,
                "with_departments": 0,
                "with_ingredients": 0,
                "with_claims": 0,
                "auto_staples": 0,
                "price_changes": 0,
                "active_items_updated": 0,
                "parse_mode": parse_mode,
                "store_id": clean_store,
            },
            "preview": [],
        }

    # Snapshot existing history under lock (read-only) for preview or thumb planning
    async with _get_lock(hass):
        data = await _load_data(hass)
        existing_history = dict(data.get("history") or {})
        cfg_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or []) if isinstance(s, dict) and s.get("id")}

    if not payload_source_store and cfg_store_ids:
        cfg_source_store, cfg_has_raw_text = _extract_payload_source_store(payload, cfg_store_ids)
        if cfg_source_store and (cfg_has_raw_text or not raw_store_arg or clean_store == "walmart"):
            clean_store = cfg_source_store

    hist_by_us_id = _index_history_by_us_item_id(existing_history)
    hist_by_upc = _index_history_by_upc(existing_history)

    new_items_cnt = 0
    updated_items_cnt = 0
    with_prices_cnt = 0
    with_images_cnt = 0
    with_departments_cnt = 0
    with_ingredients_cnt = 0
    with_claims_cnt = 0
    auto_staples_cnt = 0
    price_changes_cnt = 0
    preview: list[dict[str, Any]] = []
    thumb_candidates: list[tuple[str, str]] = []

    for item in parsed_items:
        imp_name = str(item.get("name") or "").strip()
        key = _norm_key(imp_name)
        imp_us_id = _normalize_us_item_id(item.get("us_item_id"))
        imp_upc = re.sub(r"\D+", "", str(item.get("upc") or ""))[:14]
        if not (8 <= len(imp_upc) <= 14):
            imp_upc = ""
        imp_upc_canon = _upc_canonical_key(imp_upc)
        ex_key = key
        ex = existing_history.get(key) if (key and isinstance(existing_history.get(key), dict)) else None
        if ex is None and imp_us_id and imp_us_id in hist_by_us_id:
            ex_key, ex = hist_by_us_id[imp_us_id]
        if ex is None and imp_upc:
            if imp_upc in hist_by_upc:
                ex_key, ex = hist_by_upc[imp_upc]
            elif imp_upc_canon and imp_upc_canon in hist_by_upc:
                ex_key, ex = hist_by_upc[imp_upc_canon]

        eff_name = imp_name or (str(ex.get("name") or "").strip() if ex else "")
        if not eff_name:
            continue
        if not ex_key:
            ex_key = _norm_key(eff_name)

        is_price_refresh_only = bool(item.get("price_refresh_only")) or int(item.get("count") or 0) <= 0
        is_new = ex is None
        if is_new:
            new_items_cnt += 1
            proj_count = max(1, int(item.get("count") or 0))
            prev_staple = False
        else:
            updated_items_cnt += 1
            prev_c = int(ex.get("count") or 1)
            if is_price_refresh_only:
                proj_count = prev_c
            else:
                imp_c = max(1, int(item.get("count") or 1))
                proj_count = max(prev_c, imp_c)
            prev_staple = bool(ex.get("is_staple", False))

        new_price = _parse_float(item.get("price"))
        prev_price, price_diff, price_changed = _compute_price_change_diff(ex, clean_store, new_price)
        if price_changed:
            price_changes_cnt += 1

        will_be_staple = prev_staple or (not is_price_refresh_only and auto_staples and proj_count >= min_cnt)
        if will_be_staple:
            auto_staples_cnt += 1
        if new_price is not None and new_price > 0:
            with_prices_cnt += 1
        if item.get("image_url"):
            with_images_cnt += 1
            ex_img = str(ex.get("image_url") or "") if ex else ""
            if item["image_url"].startswith(("http://", "https://")) and not ex_img.startswith("/local/"):
                thumb_candidates.append((ex_key, item["image_url"]))
        if item.get("department"):
            with_departments_cnt += 1
        if item.get("ingredients"):
            with_ingredients_cnt += 1
        if item.get("nutrient_claims"):
            with_claims_cnt += 1

        preview.append({
            "name": eff_name,
            "brand": item.get("brand") or (str(ex.get("brand") or "") if ex else ""),
            "aisle": item["aisle"] if item.get("aisle") not in ("", "other") else (str(ex.get("aisle") or item["aisle"]) if ex else item["aisle"]),
            "qty": "1",
            "price": new_price,
            "prev_price": prev_price,
            "price_diff": price_diff,
            "price_changed": price_changed,
            "count": proj_count,
            "price_refresh_only": is_price_refresh_only,
            "image_url": item.get("image_url") or "",
            "product_url": _clean_product_url(item.get("product_url")),
            "upc": imp_upc or (str(ex.get("upc") or "") if ex else ""),
            "us_item_id": imp_us_id,
            "department": item.get("department") or "",
            "department_path": list(item.get("department_path") or []),
            "nutrient_claims": list(item.get("nutrient_claims") or []),
            "ingredients": item.get("ingredients") or "",
            "allergens": list(item.get("allergens") or []),
            "will_be_staple": will_be_staple,
            "is_new": is_new,
        })

    summary = {
        "total_parsed": len(preview),
        "new_items": new_items_cnt,
        "updated_items": updated_items_cnt,
        "with_prices": with_prices_cnt,
        "with_images": with_images_cnt,
        "with_departments": with_departments_cnt,
        "with_ingredients": with_ingredients_cnt,
        "with_claims": with_claims_cnt,
        "auto_staples": auto_staples_cnt,
        "price_changes": price_changes_cnt,
        "active_items_updated": 0,
        "parse_mode": parse_mode,
        "store_id": clean_store,
    }

    if dry_run:
        preview.sort(
            key=lambda x: (
                0 if x.get("price_changed") else 1,
                -int(x["count"]),
                x["name"].lower(),
            )
        )
        return {
            "ok": True,
            "dry_run": True,
            "summary": summary,
            "preview": preview[:120],
        }

    # Download up to 40 missing thumbnails OUTSIDE shopping_lock
    local_thumbs: dict[str, str] = {}
    if download_thumbs and thumb_candidates:
        local_thumbs = await _download_history_thumbnails(hass, thumb_candidates)

    cfg = await _get_mealie_config(hass)
    mealie_info = {"configured": bool(cfg), "host": cfg["host"] if cfg else ""}

    # Commit into data['history'] AND sync refreshed prices to matching active unchecked items
    now = _now_ts()
    active_updated_cnt = 0
    commit_price_changes_cnt = 0
    async with _get_lock(hass):
        data = await _load_data(hass)
        hist = data.setdefault("history", {})
        commit_hist_by_us_id = _index_history_by_us_item_id(hist)
        commit_hist_by_upc = _index_history_by_upc(hist)
        imported_for_active_by_key: dict[str, dict[str, Any]] = {}
        imported_for_active_by_us_id: dict[str, dict[str, Any]] = {}
        imported_for_active_by_upc: dict[str, dict[str, Any]] = {}

        for item in parsed_items:
            imp_name = str(item.get("name") or "").strip()
            key = _norm_key(imp_name)
            imp_us_id = _normalize_us_item_id(item.get("us_item_id"))
            imp_upc = re.sub(r"\D+", "", str(item.get("upc") or ""))[:14]
            if not (8 <= len(imp_upc) <= 14):
                imp_upc = ""
            imp_upc_canon = _upc_canonical_key(imp_upc)
            ex_key = key
            ex = hist.get(key) if (key and isinstance(hist.get(key), dict)) else None
            if ex is None and imp_us_id and imp_us_id in commit_hist_by_us_id:
                ex_key, ex = commit_hist_by_us_id[imp_us_id]
            if ex is None and imp_upc:
                if imp_upc in commit_hist_by_upc:
                    ex_key, ex = commit_hist_by_upc[imp_upc]
                elif imp_upc_canon and imp_upc_canon in commit_hist_by_upc:
                    ex_key, ex = commit_hist_by_upc[imp_upc_canon]

            eff_name = imp_name or (str(ex.get("name") or "").strip() if ex else "")
            if not eff_name:
                continue
            if not ex_key:
                ex_key = _norm_key(eff_name)

            is_price_refresh_only = bool(item.get("price_refresh_only")) or int(item.get("count") or 0) <= 0
            imp_c = max(1, int(item.get("count") or 0))
            imp_price = _parse_float(item.get("price"))
            imp_brand = str(item.get("brand") or "").strip()
            imp_qty = "1"
            imp_dept, imp_dept_path = _normalize_department(item.get("department"), item.get("department_path"))
            imp_ing = str(item.get("ingredients") or "").strip()
            imp_claims = list(item.get("nutrient_claims") or [])
            imp_allergens = list(item.get("allergens") or [])
            local_thumb = local_thumbs.get(ex_key) or (local_thumbs.get(key) if key else "") or ""
            imp_img = local_thumb or str(item.get("image_url") or "").strip()
            imp_product_url = _clean_product_url(item.get("product_url"))

            _, _, commit_changed = _compute_price_change_diff(ex, clean_store, imp_price)
            if commit_changed:
                commit_price_changes_cnt += 1

            if ex is None:
                stores = [clean_store]
                sp: dict[str, dict[str, Any]] = {}
                eff_price: float | None = None
                eff_src = "est"
                if imp_price is not None and imp_price > 0:
                    eff_price = round(imp_price, 2)
                    eff_src = "exact"
                    sp[clean_store] = {"price": eff_price, "source": "exact"}
                su: dict[str, str] = {clean_store: imp_product_url} if imp_product_url else {}
                new_entry = {
                    "name": eff_name,
                    "brand": imp_brand,
                    "aisle": item["aisle"],
                    "qty": imp_qty,
                    "stores": stores,
                    "price": eff_price,
                    "price_source": eff_src,
                    "store_prices": sp,
                    "store_urls": su,
                    "image_url": imp_img,
                    "upc": imp_upc,
                    "us_item_id": imp_us_id,
                    "department": imp_dept,
                    "department_path": imp_dept_path,
                    "nutrient_claims": imp_claims,
                    "ingredients": imp_ing,
                    "allergens": imp_allergens,
                    "count": imp_c,
                    "is_staple": bool(not is_price_refresh_only and auto_staples and imp_c >= min_cnt),
                    "last_used": now,
                }
                hist[ex_key] = new_entry
                if imp_us_id:
                    commit_hist_by_us_id[imp_us_id] = (ex_key, new_entry)
                if imp_upc:
                    commit_hist_by_upc[imp_upc] = (ex_key, new_entry)
                    if imp_upc_canon:
                        commit_hist_by_upc[imp_upc_canon] = (ex_key, new_entry)
            else:
                prev_c = int(ex.get("count") or 1)
                if not is_price_refresh_only:
                    # Use max() rather than sum so re-importing overlapping store order histories
                    # is idempotent and does not double-count prior purchases.
                    new_c = max(prev_c, imp_c)
                    ex["count"] = new_c
                else:
                    new_c = prev_c

                if imp_brand and not ex.get("brand"):
                    ex["brand"] = imp_brand
                ex["qty"], _ = _normalize_qty(ex.get("qty"))
                if imp_upc and not ex.get("upc"):
                    ex["upc"] = imp_upc
                    commit_hist_by_upc[imp_upc] = (ex_key, ex)
                    if imp_upc_canon:
                        commit_hist_by_upc[imp_upc_canon] = (ex_key, ex)
                if imp_us_id and not ex.get("us_item_id"):
                    ex["us_item_id"] = imp_us_id
                    commit_hist_by_us_id[imp_us_id] = (ex_key, ex)
                if imp_dept:
                    if not ex.get("department"):
                        ex["department"] = imp_dept
                        ex["department_path"] = imp_dept_path
                    dept_aisle = _map_department_to_aisle(imp_dept, imp_dept_path)
                    if dept_aisle in VALID_AISLE_IDS:
                        ex["aisle"] = dept_aisle
                if ex.get("aisle") in ("", "other") and item["aisle"] in VALID_AISLE_IDS:
                    ex["aisle"] = item["aisle"]
                if imp_ing and not ex.get("ingredients"):
                    ex["ingredients"] = imp_ing
                if imp_claims:
                    ex["nutrient_claims"] = _extract_nutrient_claims(
                        "",
                        existing=list(ex.get("nutrient_claims") or []) + imp_claims,
                    )
                if imp_allergens:
                    ex["allergens"] = _extract_allergens(
                        "",
                        existing=list(ex.get("allergens") or []) + imp_allergens,
                    )

                prev_stores = list(ex.get("stores") or [])
                ex_sp = dict(ex.get("store_prices") or {})
                # Preserve legacy single-store base price before merging another store's price
                if not ex_sp and len(prev_stores) == 1 and prev_stores[0] != clean_store:
                    prev_base_p = _parse_float(ex.get("price"))
                    if prev_base_p is not None and prev_base_p > 0:
                        ex_sp[prev_stores[0]] = {
                            "price": round(prev_base_p, 2),
                            "source": "exact" if ex.get("price_source") == "exact" else "est",
                        }

                ex_stores = list(prev_stores)
                if clean_store not in ex_stores:
                    ex_stores.append(clean_store)
                ex["stores"] = ex_stores

                if imp_price is not None and imp_price > 0:
                    rounded_p = round(imp_price, 2)
                    ex_sp[clean_store] = {"price": rounded_p, "source": "exact"}
                    best_p, best_src = _derive_item_price(None, "exact", ex_sp, ex_stores)
                    if best_p is not None and best_p > 0:
                        ex["price"] = best_p
                        ex["price_source"] = best_src
                    else:
                        ex["price"] = rounded_p
                        ex["price_source"] = "exact"
                ex["store_prices"] = ex_sp

                ex_urls = _normalize_store_urls(ex.get("store_urls"))
                if imp_product_url:
                    ex_urls[clean_store] = imp_product_url
                ex["store_urls"] = ex_urls

                if local_thumb:
                    ex["image_url"] = local_thumb
                elif imp_img and not ex.get("image_url"):
                    ex["image_url"] = imp_img

                # Never unmark an existing staple; never auto-promote on quick price-only refresh
                if not is_price_refresh_only and auto_staples and new_c >= min_cnt:
                    ex["is_staple"] = True
                ex["last_used"] = now

            if (imp_price is not None and imp_price > 0) or imp_product_url:
                sync_rec = {
                    "price": round(imp_price, 2) if (imp_price is not None and imp_price > 0) else None,
                    "us_item_id": imp_us_id,
                    "upc": imp_upc,
                    "brand": imp_brand,
                    "department": imp_dept,
                    "department_path": list(imp_dept_path),
                    "ingredients": imp_ing,
                    "nutrient_claims": list(imp_claims),
                    "allergens": list(imp_allergens),
                    "image_url": imp_img,
                    "local_thumb": local_thumb,
                    "product_url": imp_product_url,
                }
                if key:
                    imported_for_active_by_key[key] = sync_rec
                if ex_key and ex_key != key:
                    imported_for_active_by_key[ex_key] = sync_rec
                if imp_us_id:
                    imported_for_active_by_us_id[imp_us_id] = sync_rec
                if imp_upc:
                    imported_for_active_by_upc[imp_upc] = sync_rec
                    if imp_upc_canon:
                        imported_for_active_by_upc[imp_upc_canon] = sync_rec

        # Sync refreshed prices & missing metadata to active unchecked shopping list items
        if imported_for_active_by_key or imported_for_active_by_us_id or imported_for_active_by_upc:
            for active_it in data.get("items") or []:
                if not isinstance(active_it, dict) or active_it.get("checked"):
                    continue
                act_key = _norm_key(active_it.get("name"))
                act_us_id = _normalize_us_item_id(active_it.get("us_item_id") or active_it.get("usItemId"))
                act_upc = re.sub(r"\D+", "", str(active_it.get("upc") or ""))[:14]
                act_upc_canon = _upc_canonical_key(act_upc)
                matched_imp = imported_for_active_by_key.get(act_key) if act_key else None
                if matched_imp is None and act_us_id:
                    matched_imp = imported_for_active_by_us_id.get(act_us_id)
                if matched_imp is None and act_upc:
                    matched_imp = imported_for_active_by_upc.get(act_upc) or (
                        imported_for_active_by_upc.get(act_upc_canon) if act_upc_canon else None
                    )
                if matched_imp is None:
                    continue

                if matched_imp["price"] is not None and matched_imp["price"] > 0:
                    rounded_p = round(float(matched_imp["price"]), 2)
                    active_stores = list(active_it.get("stores") or [])
                    active_sp = dict(active_it.get("store_prices") or {})
                    if not active_sp and len(active_stores) == 1 and active_stores[0] != clean_store:
                        prev_act_p = _parse_float(active_it.get("price"))
                        if prev_act_p is not None and prev_act_p > 0:
                            active_sp[active_stores[0]] = {
                                "price": round(prev_act_p, 2),
                                "source": "exact" if active_it.get("price_source") == "exact" else "est",
                            }
                    active_sp[clean_store] = {"price": rounded_p, "source": "exact"}
                    active_it["store_prices"] = active_sp

                    if not active_stores or clean_store in active_stores:
                        eff_p, eff_src = _derive_item_price(None, "exact", active_sp, active_stores)
                        if eff_p is not None and eff_p > 0:
                            active_it["price"] = eff_p
                            active_it["price_source"] = eff_src

                if matched_imp.get("product_url"):
                    active_urls = _normalize_store_urls(active_it.get("store_urls"))
                    active_urls[clean_store] = matched_imp["product_url"]
                    active_it["store_urls"] = active_urls

                if matched_imp["us_item_id"] and not active_it.get("us_item_id"):
                    active_it["us_item_id"] = matched_imp["us_item_id"]
                if matched_imp["upc"] and not active_it.get("upc"):
                    active_it["upc"] = matched_imp["upc"]
                if matched_imp["brand"] and not active_it.get("brand"):
                    active_it["brand"] = matched_imp["brand"]
                if matched_imp["department"] and not active_it.get("department"):
                    active_it["department"] = matched_imp["department"]
                    active_it["department_path"] = list(matched_imp["department_path"])
                    if active_it.get("aisle") in ("", "other"):
                        dept_aisle = _map_department_to_aisle(
                            matched_imp["department"],
                            matched_imp["department_path"],
                        )
                        if dept_aisle in VALID_AISLE_IDS:
                            active_it["aisle"] = dept_aisle
                if matched_imp["ingredients"] and not active_it.get("ingredients"):
                    active_it["ingredients"] = matched_imp["ingredients"]
                if matched_imp["nutrient_claims"]:
                    active_it["nutrient_claims"] = _extract_nutrient_claims(
                        "",
                        existing=list(active_it.get("nutrient_claims") or []) + matched_imp["nutrient_claims"],
                    )
                if matched_imp["allergens"]:
                    active_it["allergens"] = _extract_allergens(
                        "",
                        existing=list(active_it.get("allergens") or []) + matched_imp["allergens"],
                    )
                if matched_imp["local_thumb"] and not str(active_it.get("image_url") or "").startswith("/local/"):
                    active_it["image_url"] = matched_imp["local_thumb"]
                elif matched_imp["image_url"] and not active_it.get("image_url"):
                    active_it["image_url"] = matched_imp["image_url"]

                active_updated_cnt += 1

        summary["price_changes"] = commit_price_changes_cnt
        summary["active_items_updated"] = active_updated_cnt
        summary["thumbs_cached"] = len(local_thumbs)

        await _save_data(hass, data)
        status_payload = _build_payload(
            data,
            action_result={"imported": summary},
            mealie_info=mealie_info,
        )

    return {
        "ok": True,
        "dry_run": False,
        "summary": summary,
        "status": status_payload,
    }


async def async_enrich_product(
    hass: HomeAssistant,
    params: dict[str, Any],
) -> dict[str, Any]:
    """Enrich an active shopping item and/or catalog entry via live Open Food Facts lookup.

    Uses a split-lock pattern: resolves the lookup UPC/name under ``_get_lock(hass)``,
    queries Open Food Facts and caches its thumbnail outside the lock, then re-acquires
    the lock to merge ingredients, allergens, nutrient claims, department/aisle, brand,
    UPC, and image URL into both the active item and ``data["history"]``.

    Args:
        hass: Active Home Assistant instance.
        params: Lookup dict with at least one of ``id``, ``history_key``/``key``,
            ``upc``, or ``name``.

    Returns:
        dict[str, Any]: ``{"ok": bool, "enriched": dict, "status": full_payload}``
        (with ``error`` when no identifier is supplied or Open Food Facts has no match).
    """
    item_id = str(params.get("id") or "").strip()
    history_key = _norm_key(params.get("history_key") or params.get("key") or "")
    in_upc = re.sub(r"\D+", "", str(params.get("upc") or ""))
    in_name = str(params.get("name") or "").strip()

    async with _get_lock(hass):
        data = await _load_data(hass)
        hist = data.get("history") or {}
        target_item = next((it for it in data.get("items") or [] if it.get("id") == item_id), None) if item_id else None
        resolved_hkey = history_key or (_norm_key(target_item["name"]) if target_item else _norm_key(in_name))
        target_hist = hist.get(resolved_hkey) if (resolved_hkey and isinstance(hist.get(resolved_hkey), dict)) else None

        q_upc = (
            in_upc
            if 8 <= len(in_upc) <= 14
            else (
                re.sub(r"\D+", "", str(target_item.get("upc") or ""))
                if target_item and 8 <= len(re.sub(r"\D+", "", str(target_item.get("upc") or ""))) <= 14
                else (
                    re.sub(r"\D+", "", str(target_hist.get("upc") or ""))
                    if target_hist and 8 <= len(re.sub(r"\D+", "", str(target_hist.get("upc") or ""))) <= 14
                    else ""
                )
            )
        )
        q_name = in_name or (target_item["name"] if target_item else (target_hist["name"] if target_hist else ""))

        if not q_upc and not q_name:
            err_msg = "Provide id, history_key, upc, or name to enrich"
            return {
                "ok": False,
                "error": err_msg,
                "enriched": {},
                "status": _build_payload(data, ok=False, error=err_msg),
            }

    # Perform the external Open Food Facts network lookup outside shopping_lock, then
    # re-acquire to merge enriched nutrition/allergen/image fields into both item and history.
    slug_seed = q_upc or _norm_key(q_name) or item_id or resolved_hkey
    slug = f"off_{hashlib.sha256(slug_seed.encode('utf-8')).hexdigest()[:12]}"
    off = await _lookup_open_food_facts(hass, upc=q_upc, name=q_name, slug=slug, download_image=True)

    if not off.get("found"):
        async with _get_lock(hass):
            data = await _load_data(hass)
            err_msg = "No matching product found on Open Food Facts"
            return {
                "ok": False,
                "error": err_msg,
                "enriched": {},
                "status": _build_payload(data, ok=False, error=err_msg),
            }

    enriched: dict[str, Any] = {
        "source": off["source"],
        "name": off["name"],
        "brand": off["brand"],
        "qty": off["qty"],
        "upc": off["upc"] or q_upc,
        "department": off["department"],
        "department_path": list(off["department_path"]),
        "ingredients": off["ingredients"],
        "allergens": list(off["allergens"]),
        "nutrient_claims": list(off["nutrient_claims"]),
        "nutriscore_grade": off["nutriscore_grade"],
        "image_url": off["image_url"],
    }

    async with _get_lock(hass):
        data = await _load_data(hass)
        hist = data.setdefault("history", {})
        mutated = False

        target_item = next((it for it in data.get("items") or [] if it.get("id") == item_id), None) if item_id else None
        if target_item is not None:
            if enriched["ingredients"]:
                target_item["ingredients"] = enriched["ingredients"]
            if enriched["allergens"]:
                target_item["allergens"] = _extract_allergens(
                    target_item.get("ingredients") or "",
                    existing=list(target_item.get("allergens") or []) + enriched["allergens"],
                )
            if enriched["nutrient_claims"]:
                target_item["nutrient_claims"] = _extract_nutrient_claims(
                    f"{target_item['name']} {target_item.get('department') or ''} {target_item.get('ingredients') or ''}",
                    existing=list(target_item.get("nutrient_claims") or []) + enriched["nutrient_claims"],
                )
            if enriched["department"] and not target_item.get("department"):
                target_item["department"] = enriched["department"]
                target_item["department_path"] = list(enriched["department_path"])
                if target_item.get("aisle") in ("", "other"):
                    dept_aisle = _map_department_to_aisle(enriched["department"], enriched["department_path"])
                    if dept_aisle:
                        target_item["aisle"] = dept_aisle
            if enriched["brand"] and not target_item.get("brand"):
                target_item["brand"] = enriched["brand"]
            if enriched["upc"] and not target_item.get("upc"):
                target_item["upc"] = enriched["upc"]
            if enriched["image_url"] and not target_item.get("image_url"):
                target_item["image_url"] = enriched["image_url"]
            mutated = True
            resolved_hkey = _norm_key(target_item["name"])

        h_entry = hist.get(resolved_hkey) if (resolved_hkey and isinstance(hist.get(resolved_hkey), dict)) else None
        if h_entry is not None:
            if enriched["ingredients"]:
                h_entry["ingredients"] = enriched["ingredients"]
            if enriched["allergens"]:
                h_entry["allergens"] = _extract_allergens(
                    h_entry.get("ingredients") or "",
                    existing=list(h_entry.get("allergens") or []) + enriched["allergens"],
                )
            if enriched["nutrient_claims"]:
                h_entry["nutrient_claims"] = _extract_nutrient_claims(
                    f"{h_entry['name']} {h_entry.get('department') or ''} {h_entry.get('ingredients') or ''}",
                    existing=list(h_entry.get("nutrient_claims") or []) + enriched["nutrient_claims"],
                )
            if enriched["department"] and not h_entry.get("department"):
                h_entry["department"] = enriched["department"]
                h_entry["department_path"] = list(enriched["department_path"])
                if h_entry.get("aisle") in ("", "other"):
                    dept_aisle = _map_department_to_aisle(enriched["department"], enriched["department_path"])
                    if dept_aisle:
                        h_entry["aisle"] = dept_aisle
            if enriched["brand"] and not h_entry.get("brand"):
                h_entry["brand"] = enriched["brand"]
            if enriched["upc"] and not h_entry.get("upc"):
                h_entry["upc"] = enriched["upc"]
            if enriched["image_url"] and not h_entry.get("image_url"):
                h_entry["image_url"] = enriched["image_url"]
            h_entry["last_used"] = _now_ts()
            mutated = True
        elif target_item is not None:
            _update_history_entry(
                data,
                name=target_item["name"],
                brand=target_item.get("brand") or "",
                aisle=target_item.get("aisle") or "other",
                qty=target_item.get("qty") or "",
                stores=target_item.get("stores") or [],
                price=target_item.get("price"),
                price_source=target_item.get("price_source") or "est",
                store_prices=target_item.get("store_prices") or {},
                store_urls=target_item.get("store_urls") or {},
                image_url=target_item.get("image_url") or "",
                upc=target_item.get("upc") or "",
                us_item_id=target_item.get("us_item_id") or "",
                department=target_item.get("department") or "",
                department_path=target_item.get("department_path") or [],
                nutrient_claims=target_item.get("nutrient_claims") or [],
                ingredients=target_item.get("ingredients") or "",
                allergens=target_item.get("allergens") or [],
            )
            mutated = True

        if mutated:
            await _save_data(hass, data)
        status_payload = _build_payload(data, action_result={"enriched": enriched})

    return {
        "ok": True,
        "enriched": enriched,
        "status": status_payload,
    }


def _purge_item_from_data(
    data: dict[str, Any],
    *,
    key: str = "",
    raw_key: str = "",
    item_id: str = "",
    upc: str = "",
    us_item_id: str = "",
    also_remove_active: bool = True,
) -> tuple[str, bool, list[dict[str, Any]]]:
    """Permanently purge a product from ``data["history"]`` and optionally ``data["items"]``.

    Transitively expands matching name keys, ``us_item_id``s, and UPC/EAN variants across
    history entries so duplicate aliases and linked active rows are removed together.
    Mutates ``data`` in place; callers must save and remove returned active items from
    ``todo.shopping_list`` outside ``_get_lock(hass)``.

    Args:
        data: Mutable Shopping Hub storage dict.
        key: Normalized history key or product name.
        raw_key: Original unnormalized key from client params.
        item_id: Optional active item ID to match in ``data["items"]``.
        upc: Optional 8-14 digit barcode string to match across UPC variants.
        us_item_id: Optional retailer item ID to match.
        also_remove_active: If ``True``, also remove matching rows from ``data["items"]``.

    Returns:
        tuple[str, bool, list[dict[str, Any]]]:
        ``(purged_key, removed_from_history, removed_active_items)``.
    """
    hist = data.setdefault("history", {})
    items = data.get("items") or []

    norm_key = _norm_key(key or raw_key)
    target_name_keys: set[str] = set()
    if norm_key:
        target_name_keys.add(norm_key)

    target_us_ids: set[str] = set()
    init_us_id = _normalize_us_item_id(us_item_id)
    if init_us_id:
        target_us_ids.add(init_us_id)

    target_upc_keys: set[str] = set()

    def _collect_upc_keys(raw_u: Any) -> None:
        """Add raw, canonical, and zero-padded UPC/EAN variants to ``target_upc_keys``.

        Args:
            raw_u: Candidate barcode string or number.

        Returns:
            None
        """
        d = re.sub(r"\D+", "", str(raw_u or ""))[:14]
        if 8 <= len(d) <= 14:
            target_upc_keys.add(d)
            c = _upc_canonical_key(d)
            if c:
                target_upc_keys.add(c)
            for v in _upc_variants(d):
                target_upc_keys.add(v)

    _collect_upc_keys(upc)

    # Expand target identifiers transitively from any matching history record so duplicate
    # aliases, UPC variants, us_item_id links, and active list rows are purged together.
    for cand_k in (raw_key, norm_key):
        if cand_k and isinstance(hist.get(cand_k), dict):
            hv = hist[cand_k]
            hn = _norm_key(hv.get("name"))
            if hn:
                target_name_keys.add(hn)
            _collect_upc_keys(hv.get("upc"))
            hu = _normalize_us_item_id(hv.get("us_item_id") or hv.get("usItemId"))
            if hu:
                target_us_ids.add(hu)

    keys_to_delete: list[str] = []
    for hk, hv in list(hist.items()):
        matched = False
        if raw_key and hk == raw_key:
            matched = True
        elif norm_key and (hk == norm_key or _norm_key(hk) == norm_key):
            matched = True
        if not matched and isinstance(hv, dict):
            hn = _norm_key(hv.get("name"))
            if hn and hn in target_name_keys:
                matched = True
            if not matched and target_us_ids:
                hu = _normalize_us_item_id(hv.get("us_item_id") or hv.get("usItemId"))
                if hu and hu in target_us_ids:
                    matched = True
            if not matched and target_upc_keys:
                h_upc = re.sub(r"\D+", "", str(hv.get("upc") or ""))[:14]
                if 8 <= len(h_upc) <= 14:
                    h_canon = _upc_canonical_key(h_upc)
                    if h_upc in target_upc_keys or (h_canon and h_canon in target_upc_keys):
                        matched = True
        if matched:
            keys_to_delete.append(hk)
            if isinstance(hv, dict):
                hn = _norm_key(hv.get("name"))
                if hn:
                    target_name_keys.add(hn)
                _collect_upc_keys(hv.get("upc"))
                hu = _normalize_us_item_id(hv.get("us_item_id") or hv.get("usItemId"))
                if hu:
                    target_us_ids.add(hu)

    for dk in keys_to_delete:
        hist.pop(dk, None)
    removed_from_history = len(keys_to_delete) > 0

    removed_active: list[dict[str, Any]] = []
    if also_remove_active:
        next_items: list[dict[str, Any]] = []
        for it in items:
            if not isinstance(it, dict):
                continue
            is_match = False
            if item_id and it.get("id") == item_id:
                is_match = True
            elif _norm_key(it.get("name")) in target_name_keys:
                is_match = True
            elif target_us_ids and _normalize_us_item_id(it.get("us_item_id") or it.get("usItemId")) in target_us_ids:
                is_match = True
            elif target_upc_keys:
                i_upc = re.sub(r"\D+", "", str(it.get("upc") or ""))[:14]
                if 8 <= len(i_upc) <= 14:
                    i_canon = _upc_canonical_key(i_upc)
                    if i_upc in target_upc_keys or (i_canon and i_canon in target_upc_keys):
                        is_match = True
            if is_match:
                removed_active.append(it)
            else:
                next_items.append(it)
        data["items"] = next_items

    purged_key = norm_key or raw_key or (keys_to_delete[0] if keys_to_delete else "")
    return purged_key, removed_from_history, removed_active


# ---------------------------------------------------------------------------
# Unified Command Dispatcher (HTTP GET & HTTP POST)
# ---------------------------------------------------------------------------

async def _dispatch_shopping_cmd(
    hass: HomeAssistant,
    cmd: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    """Route Shopping Hub commands across all backend workflows.

    Handles barcode lookup & enrichment (``lookup_upc``, ``enrich_product``), Gemini
    Vision scanning & AI tools (``scan``, ``meal_suggest``, ``price_lookup``), catalog
    exports & imports (``walmart_ids``, ``sync_catalog``, ``catalog``, ``import_history``,
    ``update_history``, ``delete_history``, ``toggle_staple``), Mealie recipes & meal
    plans (``mealie_*``), active list CRUD (``status``, ``add``, ``bulk_add``, ``toggle``,
    ``update``, ``delete``, ``clear_checked``, ``check_all``), trips & baskets
    (``complete_trip``, ``delete_trip``, ``readd_trip``, ``save_basket``, ``load_basket``,
    ``delete_basket``, ``basket_remove_item``), kids requests (``kid_request``,
    ``approve_kid``, ``dismiss_kid``), and settings (``update_settings``).

    Enforces split-lock isolation: acquires ``_get_lock(hass)`` strictly around
    `.storage` read-modify-write blocks and performs external HTTP, Gemini, Mealie,
    ``todo.shopping_list``, and mobile notification calls outside the lock.

    Args:
        hass: Active Home Assistant instance.
        cmd: Command name (case-insensitive; defaults to ``"status"``).
        params: Merged query/body/service parameter dict.

    Returns:
        dict[str, Any]: Command-specific JSON response dict (most mutating and list
        commands return ``_build_payload(...)``; catalog/Mealie/scan commands return
        their dedicated schemas).
    """
    cmd = (cmd or "status").strip().lower()

    if cmd == "lookup_upc":
        raw_upc = str(params.get("upc") or params.get("code") or "").strip()
        digits = re.sub(r"\D+", "", raw_upc)
        if not (8 <= len(digits) <= 14):
            return {
                "ok": False,
                "found": False,
                "upc": digits,
                "product": None,
                "error": "Valid 8-14 digit UPC/EAN barcode is required",
            }
        async with _get_lock(hass):
            data_snap = await _load_data(hass)
        product = await async_lookup_upc_full(hass, digits, data_snap)
        return {
            "ok": True,
            "found": product is not None,
            "upc": digits,
            "product": product,
        }

    if cmd == "enrich_product":
        return await async_enrich_product(hass, params)

    if cmd == "scan":
        return await async_scan_image(
            hass,
            str(params.get("image_b64") or ""),
            str(params.get("mode") or "auto"),
        )

    if cmd == "bulk_add":
        raw_items = params.get("items") if "items" in params else params.get("items_json", "[]")
        added_by = str(params.get("added_by") or env_config.SHOPPING_DEFAULT_USER).strip()
        return await async_bulk_add_items(hass, raw_items, added_by=added_by)

    if cmd == "walmart_ids":
        return await _cmd_walmart_ids(hass)

    if cmd == "sync_catalog":
        return await _cmd_sync_catalog(hass)

    if cmd == "catalog":
        return await _cmd_catalog(hass, params)

    if cmd == "import_history":
        raw_payload = params.get("payload")
        if raw_payload is None:
            raw_payload = params.get("data")
        try:
            min_cnt = max(1, int(params.get("staple_min_count") or 2))
        except (TypeError, ValueError):
            min_cnt = 2
        return await async_import_history(
            hass,
            payload=raw_payload,
            store_id=str(params.get("store_id") or ""),
            auto_staples=_parse_bool(params.get("auto_staples"), True),
            staple_min_count=min_cnt,
            download_thumbs=_parse_bool(params.get("download_thumbs"), True),
            dry_run=_parse_bool(params.get("dry_run"), False),
        )

    if cmd == "mealie_status":
        return await _cmd_mealie_status(hass)

    if cmd == "mealie_recipes":
        return await _cmd_mealie_recipes(hass, params)

    if cmd == "mealie_recipe_detail":
        return await _cmd_mealie_recipe_detail(hass, str(params.get("slug") or ""))

    if cmd == "mealie_import_url":
        return await _cmd_mealie_import_url(hass, str(params.get("url") or ""))

    if cmd == "mealie_mealplan":
        return await _cmd_mealie_mealplan(hass, params)

    if cmd == "mealie_mealplan_add":
        return await _cmd_mealie_mealplan_add(hass, params)

    if cmd == "mealie_mealplan_delete":
        return await _cmd_mealie_mealplan_delete(hass, params.get("id"))

    if cmd == "mealie_mealplan_ingredients":
        return await _cmd_mealie_mealplan_ingredients(hass, params)

    if cmd == "mealie_save_recipe":
        return await async_mealie_save_recipe(
            hass,
            name=str(params.get("name") or ""),
            description=str(params.get("description") or ""),
            servings=params.get("servings"),
            ingredients=params.get("ingredients"),
            instructions=params.get("instructions"),
        )

    if cmd == "meal_suggest":
        meal = str(params.get("meal") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            stores_cfg = list(data.get("settings", {}).get("stores") or [])
        if not meal:
            return {
                **_build_payload(data, ok=False, error="Meal name required"),
                "meal": "",
                "suggestions": [],
            }
        suggestions, err = await _suggest_meal_items_gemini(hass, meal, stores_cfg)
        return {
            **_build_payload(
                data,
                ok=err is None,
                error=err,
                action_result={"meal": meal, "suggestions": suggestions},
            ),
            "meal": meal,
            "suggestions": suggestions,
        }

    if cmd == "price_lookup":
        item_id = str(params.get("id") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            stores_cfg = list(data.get("settings", {}).get("stores") or [])
            valid_store_ids = {s["id"] for s in stores_cfg}
            target = next((it for it in data.get("items") or [] if it.get("id") == item_id), None) if item_id else None

        if target is not None:
            q_name = target["name"]
            q_qty = target.get("qty") or ""
            q_brand = target.get("brand") or ""
            q_stores = _normalize_store_list(params.get("stores"), valid_store_ids) if params.get("stores") else list(target.get("stores") or [])
        else:
            q_name = str(params.get("name") or "").strip()
            q_qty = str(params.get("qty") or "").strip()
            q_brand = str(params.get("brand") or "").strip()
            q_stores = _normalize_store_list(params.get("stores"), valid_store_ids)

        if not q_name:
            return _build_payload(data, ok=False, error="Item id or name required for price_lookup")

        # Run Gemini pricing outside shopping_lock, then re-acquire to merge estimates without
        # overwriting exact prices or racing with concurrent edits.
        lookup = await _lookup_prices_gemini(
            hass,
            name=q_name,
            qty=q_qty,
            brand=q_brand,
            stores_cfg=stores_cfg,
            target_stores=q_stores,
        )

        async with _get_lock(hass):
            data = await _load_data(hass)
            if lookup.get("ok") and item_id:
                target = next((it for it in data.get("items") or [] if it.get("id") == item_id), None)
                if target is not None:
                    sp = dict(target.get("store_prices") or {})
                    for sid, sp_entry in (lookup.get("store_prices") or {}).items():
                        if sid not in sp or sp[sid].get("source") != "exact":
                            sp[sid] = sp_entry
                    target["store_prices"] = sp
                    if not target.get("stores") and lookup.get("suggested_stores"):
                        target["stores"] = list(lookup["suggested_stores"])
                    if target.get("price_source") != "exact" or not target.get("price"):
                        eff_p, eff_s = _derive_item_price(
                            lookup.get("est_price"),
                            "est",
                            sp,
                            target.get("stores") or [],
                        )
                        if eff_p is not None:
                            target["price"] = eff_p
                            target["price_source"] = eff_s
                    _update_history_entry(
                        data,
                        name=target["name"],
                        brand=target.get("brand") or "",
                        aisle=target.get("aisle") or "other",
                        qty=target.get("qty") or "",
                        stores=target.get("stores") or [],
                        price=target.get("price"),
                        price_source=target.get("price_source") or "est",
                        store_prices=target.get("store_prices") or {},
                        image_url=target.get("image_url") or "",
                    )
                    await _save_data(hass, data)
            return _build_payload(
                data,
                ok=bool(lookup.get("ok")),
                error=lookup.get("error"),
                action_result=lookup,
            )

    if cmd == "status":
        mealie_cfg = await _get_mealie_config(hass)
        mealie_info = {"configured": bool(mealie_cfg), "host": mealie_cfg["host"] if mealie_cfg else ""}
        async with _get_lock(hass):
            data = await _load_data(hass)
            dirty = await _sync_from_todo(hass, data)
            if dirty:
                await _save_data(hass, data)
            return _build_payload(data, mealie_info=mealie_info)

    if cmd == "add":
        raw_name = str(params.get("name") or "").strip()
        if not raw_name:
            async with _get_lock(hass):
                data = await _load_data(hass)
            return _build_payload(data, ok=False, error="Item name is required")

        raw_explicit_qty = str(params.get("qty") or "").strip()
        if not raw_explicit_qty and params.get("qty_num") is not None:
            raw_explicit_qty = str(params.get("qty_num")).strip()

        # If the user entered/scanned a bare UPC (optionally with a leading count like "2x 012345678901"),
        # resolve it via the multi-source UPC cascade before locking and reject unknown raw barcodes.
        upc_digits = _extract_pure_upc(raw_name)
        upc_found: dict[str, Any] | None = None
        if upc_digits:
            if not raw_explicit_qty:
                s_clean = re.sub(r"\s+", " ", raw_name)
                m_x_prefix = re.match(r"^(?:\d+\s*[x×]|[x×]\s*\d+)\s+", s_clean, re.IGNORECASE)
                m_num_upc = re.match(r"^(\d{1,2})\s+(\S+)$", s_clean)
                if m_x_prefix or (
                    m_num_upc
                    and re.fullmatch(r"\d{8,14}", re.sub(r"-+", "", m_num_upc.group(2)))
                ):
                    _, parsed_q, _ = _parse_name_and_qty(s_clean)
                    raw_explicit_qty = parsed_q
                else:
                    raw_explicit_qty = "1"
            async with _get_lock(hass):
                data_snap = await _load_data(hass)
            upc_found = await async_lookup_upc_full(hass, upc_digits, data_snap)
            if upc_found is None:
                return _build_payload(
                    data_snap,
                    ok=False,
                    error=(
                        f"UPC {upc_digits} not found in local history, Open Food Facts, or UPCitemdb — "
                        "try snapping a photo of the front of the package or enter the item name manually."
                    ),
                )

        async with _get_lock(hass):
            data = await _load_data(hass)
            valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
            stores_provided = "stores" in params and params.get("stores") is not None
            stores_list = _normalize_store_list(params.get("stores"), valid_store_ids) if stores_provided else []
            sp = _normalize_store_prices(params.get("store_prices_json") or params.get("store_prices"), valid_ids=valid_store_ids)
            su = _normalize_store_urls(params.get("store_urls_json") or params.get("store_urls"), valid_ids=valid_store_ids)
            price_val = _parse_float(params.get("price"))
            psrc = str(params.get("price_source") or "").strip().lower()

            eff_name = raw_name
            eff_aisle = str(params.get("aisle") or "").strip()
            eff_brand = str(params.get("brand") or "").strip()
            eff_image_url = str(params.get("image_url") or "").strip()
            eff_upc = str(params.get("upc") or "").strip()
            eff_us_item_id = str(params.get("us_item_id") or params.get("usItemId") or "").strip()
            eff_department = str(params.get("department") or "").strip()
            eff_department_path = params.get("department_path")
            eff_nutrient_claims = params.get("nutrient_claims")
            eff_ingredients = str(params.get("ingredients") or "").strip()
            eff_allergens = params.get("allergens")

            if upc_found is not None:
                eff_name = str(upc_found.get("name") or "").strip() or raw_name
                if not eff_brand:
                    eff_brand = str(upc_found.get("brand") or "").strip()
                if not eff_aisle:
                    eff_aisle = str(upc_found.get("aisle") or "").strip()
                if not eff_department:
                    eff_department = str(upc_found.get("department") or "").strip()
                if eff_department_path is None and upc_found.get("department_path"):
                    eff_department_path = list(upc_found.get("department_path") or [])
                if not eff_ingredients:
                    eff_ingredients = str(upc_found.get("ingredients") or "").strip()
                if eff_allergens is None and upc_found.get("allergens"):
                    eff_allergens = list(upc_found.get("allergens") or [])
                if eff_nutrient_claims is None and upc_found.get("nutrient_claims"):
                    eff_nutrient_claims = list(upc_found.get("nutrient_claims") or [])
                if not eff_image_url:
                    eff_image_url = str(upc_found.get("image_url") or "").strip()
                eff_upc = str(upc_found.get("upc") or upc_digits).strip()
                if not eff_us_item_id:
                    eff_us_item_id = str(upc_found.get("us_item_id") or "").strip()
                if not stores_provided and upc_found.get("stores"):
                    stores_list = _normalize_store_list(upc_found.get("stores"), valid_store_ids)
                    if stores_list:
                        stores_provided = True
                if upc_found.get("store_prices"):
                    upc_sp = _normalize_store_prices(
                        upc_found.get("store_prices"),
                        default_source=str(upc_found.get("price_source") or "est"),
                        valid_ids=valid_store_ids,
                    )
                    upc_sp.update(sp)
                    sp = upc_sp
                if upc_found.get("store_urls"):
                    upc_su = _normalize_store_urls(upc_found.get("store_urls"), valid_ids=valid_store_ids)
                    upc_su.update(su)
                    su = upc_su
                if price_val is None:
                    fp = _parse_float(upc_found.get("price"))
                    if fp is not None and fp > 0:
                        price_val = fp
                        if not psrc:
                            psrc = str(upc_found.get("price_source") or "est").strip().lower()

            item, is_new_or_unchecked, needs_price = _add_or_merge_item_in_data(
                data,
                raw_name=eff_name,
                explicit_qty=raw_explicit_qty,
                aisle=eff_aisle,
                stores=stores_list,
                stores_provided=stores_provided,
                note=str(params.get("note") or "").strip(),
                price=price_val,
                price_source=psrc,
                store_prices=sp,
                store_urls=su,
                brand=eff_brand,
                image_url=eff_image_url,
                upc=eff_upc,
                us_item_id=eff_us_item_id,
                department=eff_department,
                department_path=eff_department_path,
                nutrient_claims=eff_nutrient_claims,
                ingredients=eff_ingredients,
                allergens=eff_allergens,
                added_by=str(params.get("added_by") or env_config.SHOPPING_DEFAULT_USER).strip(),
            )
            auto_price_on = bool(data.get("settings", {}).get("auto_price", True))
            await _save_data(hass, data)
            action_res: dict[str, Any] = {"added": item}
            if upc_found is not None:
                action_res["item"] = item
                action_res["upc_resolved"] = True
                action_res["upc_source"] = str(upc_found.get("source") or "")
            payload = _build_payload(data, action_result=action_res)

        # Perform HA todo mirroring and background AI pricing outside shopping_lock.
        if is_new_or_unchecked:
            if item.get("todo_uid"):
                await _todo_update_item(hass, item, False)
            else:
                await _todo_add_item(hass, item["name"])
        if auto_price_on and needs_price:
            hass.async_create_task(_bg_auto_price_item(hass, item["id"]))
        return payload

    if cmd == "toggle":
        item_id = str(params.get("id") or "").strip()
        target_item: dict[str, Any] | None = None
        async with _get_lock(hass):
            data = await _load_data(hass)
            target_item = next((it for it in data.get("items") or [] if it.get("id") == item_id), None)
            if target_item is None:
                return _build_payload(data, ok=False, error=f"Item not found: {item_id}")
            target_item["checked"] = not bool(target_item.get("checked"))
            for req in data.get("kids_requests") or []:
                if req.get("linked_item_id") == item_id:
                    req["status"] = "in_cart" if target_item["checked"] else "approved"
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"item": dict(target_item)})
        await _todo_update_item(hass, target_item, bool(target_item["checked"]))
        return payload

    if cmd == "update":
        item_id = str(params.get("id") or "").strip()
        todo_checked_sync: bool | None = None
        target_item = None
        async with _get_lock(hass):
            data = await _load_data(hass)
            valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
            target_item = next((it for it in data.get("items") or [] if it.get("id") == item_id), None)
            if target_item is None:
                return _build_payload(data, ok=False, error=f"Item not found: {item_id}")

            if "name" in params and str(params.get("name") or "").strip():
                target_item["name"] = str(params["name"]).strip()
            if "brand" in params and params.get("brand") is not None:
                target_item["brand"] = str(params["brand"]).strip()
            if ("qty" in params and params.get("qty") is not None) or (
                "qty_num" in params and params.get("qty_num") is not None
            ):
                q_str, q_num = _normalize_qty(
                    params.get("qty") if "qty" in params else None,
                    params.get("qty_num") if "qty_num" in params else None,
                )
                target_item["qty"] = q_str
                target_item["qty_num"] = q_num
            dept_provided = ("department" in params and params.get("department") is not None) or (
                "department_path" in params and params.get("department_path") is not None
            )
            if dept_provided:
                d_str, d_path = _normalize_department(
                    params.get("department") if "department" in params else target_item.get("department"),
                    params.get("department_path") if "department_path" in params else None,
                )
                target_item["department"] = d_str
                target_item["department_path"] = d_path
            if "aisle" in params and params.get("aisle") is not None:
                target_item["aisle"] = _normalize_aisle(
                    params["aisle"],
                    target_item["name"],
                    target_item.get("brand") or "",
                    department=target_item.get("department") or "",
                )
            if "stores" in params and params.get("stores") is not None:
                target_item["stores"] = _normalize_store_list(params["stores"], valid_store_ids)
            if "note" in params and params.get("note") is not None:
                target_item["note"] = str(params["note"]).strip()
            if "image_url" in params and params.get("image_url") is not None:
                target_item["image_url"] = str(params["image_url"]).strip()
            upc_provided = "upc" in params and params.get("upc") is not None
            if upc_provided:
                target_item["upc"] = re.sub(r"\D+", "", str(params["upc"]))[:14]
            us_id_provided = ("us_item_id" in params and params.get("us_item_id") is not None) or (
                "usItemId" in params and params.get("usItemId") is not None
            )
            if us_id_provided:
                raw_us_id = params.get("us_item_id") if "us_item_id" in params else params.get("usItemId")
                target_item["us_item_id"] = _normalize_us_item_id(raw_us_id)
            ing_provided = "ingredients" in params and params.get("ingredients") is not None
            if ing_provided:
                target_item["ingredients"] = str(params["ingredients"]).strip()
            claims_provided = "nutrient_claims" in params and params.get("nutrient_claims") is not None
            if claims_provided:
                target_item["nutrient_claims"] = _extract_nutrient_claims("", existing=params["nutrient_claims"])
            allergens_provided = "allergens" in params and params.get("allergens") is not None
            if allergens_provided:
                target_item["allergens"] = _extract_allergens("", existing=params["allergens"])
            elif ing_provided and target_item.get("ingredients"):
                target_item["allergens"] = _extract_allergens(
                    target_item["ingredients"],
                    existing=target_item.get("allergens") or [],
                )
            if "checked" in params and params.get("checked") is not None:
                new_chk = _parse_bool(params["checked"], bool(target_item.get("checked")))
                if new_chk != bool(target_item.get("checked")):
                    target_item["checked"] = new_chk
                    todo_checked_sync = new_chk
                    for req in data.get("kids_requests") or []:
                        if req.get("linked_item_id") == item_id:
                            req["status"] = "in_cart" if new_chk else "approved"

            sp_raw = params.get("store_prices_json") if "store_prices_json" in params else params.get("store_prices")
            if sp_raw is not None:
                parsed_sp = _normalize_store_prices(sp_raw, default_source="exact", valid_ids=valid_store_ids)
                target_item["store_prices"] = parsed_sp

            su_raw = params.get("store_urls_json") if "store_urls_json" in params else params.get("store_urls")
            if su_raw is not None:
                target_item["store_urls"] = _normalize_store_urls(su_raw, valid_ids=valid_store_ids)

            if "price" in params and params.get("price") is not None:
                raw_p_str = str(params["price"]).strip()
                if raw_p_str == "":
                    eff_p, eff_s = _derive_item_price(
                        None,
                        "est",
                        target_item.get("store_prices") or {},
                        target_item.get("stores") or [],
                    )
                    target_item["price"] = eff_p
                    target_item["price_source"] = eff_s
                else:
                    p_val = _parse_float(raw_p_str)
                    if p_val is not None:
                        target_item["price"] = p_val if p_val > 0 else None
                        psrc = str(params.get("price_source") or "exact").strip().lower()
                        target_item["price_source"] = "est" if psrc == "est" else "exact"
            elif sp_raw is not None:
                eff_p, eff_s = _derive_item_price(
                    None,
                    "exact",
                    target_item.get("store_prices") or {},
                    target_item.get("stores") or [],
                )
                if eff_p is not None:
                    target_item["price"] = eff_p
                    target_item["price_source"] = eff_s

            is_staple_arg: bool | None = None
            if "is_staple" in params and params.get("is_staple") is not None and str(params.get("is_staple")).strip() != "":
                is_staple_arg = _parse_bool(params["is_staple"])

            _update_history_entry(
                data,
                name=target_item["name"],
                brand=target_item.get("brand") or "",
                aisle=target_item.get("aisle") or "other",
                qty=target_item.get("qty") or "",
                stores=target_item.get("stores") or [],
                price=target_item.get("price"),
                price_source=target_item.get("price_source") or "est",
                store_prices=target_item.get("store_prices") or {},
                store_urls=target_item.get("store_urls") or {},
                image_url=target_item.get("image_url") or "",
                upc=target_item.get("upc") or "",
                us_item_id=target_item.get("us_item_id") or "",
                department=target_item.get("department") or "",
                department_path=target_item.get("department_path") or [],
                nutrient_claims=target_item.get("nutrient_claims") or [],
                ingredients=target_item.get("ingredients") or "",
                allergens=target_item.get("allergens") or [],
                replace_department=dept_provided,
                replace_claims=claims_provided,
                replace_ingredients=ing_provided,
                replace_allergens=allergens_provided,
                replace_upc=upc_provided,
                replace_us_item_id=us_id_provided,
                is_staple=is_staple_arg,
            )
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"item": dict(target_item)})

        if todo_checked_sync is not None and target_item is not None:
            await _todo_update_item(hass, target_item, todo_checked_sync)
        return payload

    if cmd == "delete":
        item_id = str(params.get("id") or "").strip()
        purge = _parse_bool(params.get("purge"), False)
        todo_removals: list[dict[str, Any]] = []
        async with _get_lock(hass):
            data = await _load_data(hass)
            items = data.get("items") or []
            target_item = next((it for it in items if isinstance(it, dict) and it.get("id") == item_id), None)
            if target_item is None:
                return _build_payload(data, ok=False, error=f"Item not found: {item_id}")
            if purge:
                purged_key, _, todo_removals = _purge_item_from_data(
                    data,
                    key=_norm_key(target_item.get("name")),
                    item_id=item_id,
                    upc=str(target_item.get("upc") or ""),
                    us_item_id=str(target_item.get("us_item_id") or target_item.get("usItemId") or ""),
                    also_remove_active=True,
                )
                await _save_data(hass, data)
                payload = _build_payload(
                    data,
                    action_result={"deleted_id": item_id, "purged": True, "purged_key": purged_key},
                )
            else:
                data["items"] = [it for it in items if not (isinstance(it, dict) and it.get("id") == item_id)]
                todo_removals = [target_item]
                await _save_data(hass, data)
                payload = _build_payload(data, action_result={"deleted_id": item_id})
        for rem_it in todo_removals:
            await _todo_remove_item(hass, rem_it)
        return payload

    if cmd == "delete_history":
        raw_key = str(params.get("key") or "").strip()
        raw_name = str(params.get("name") or "").strip()
        raw_id = str(params.get("id") or "").strip()
        also_remove_active = _parse_bool(params.get("also_remove_active"), True)
        todo_removals = []
        async with _get_lock(hass):
            data = await _load_data(hass)
            id_item = (
                next((it for it in (data.get("items") or []) if isinstance(it, dict) and it.get("id") == raw_id), None)
                if raw_id
                else None
            )
            eff_key = _norm_key(raw_key or raw_name or (id_item.get("name") if id_item else ""))
            if not eff_key and not raw_key:
                return _build_payload(data, ok=False, error="key, name, or id is required")
            purged_key, removed_from_history, todo_removals = _purge_item_from_data(
                data,
                key=eff_key,
                raw_key=raw_key,
                item_id=raw_id,
                upc=str(id_item.get("upc") or "") if id_item else "",
                us_item_id=str(id_item.get("us_item_id") or id_item.get("usItemId") or "") if id_item else "",
                also_remove_active=also_remove_active,
            )
            await _save_data(hass, data)
            payload = _build_payload(
                data,
                action_result={
                    "purged": True,
                    "purged_key": purged_key,
                    "removed_from_history": removed_from_history,
                    "removed_active": len(todo_removals),
                },
            )
        for rem_it in todo_removals:
            await _todo_remove_item(hass, rem_it)
        return payload

    if cmd == "update_history":
        orig_key_raw = str(params.get("orig_key") or params.get("key") or "").strip()
        orig_key = _norm_key(orig_key_raw)
        new_name = str(params.get("name") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            hist = data.setdefault("history", {})
            valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}

            existing: dict[str, Any] | None = None
            resolved_orig_key = ""
            if orig_key_raw and isinstance(hist.get(orig_key_raw), dict):
                existing = hist[orig_key_raw]
                resolved_orig_key = orig_key_raw
            elif orig_key and isinstance(hist.get(orig_key), dict):
                existing = hist[orig_key]
                resolved_orig_key = orig_key

            if existing is None and not new_name:
                return _build_payload(data, ok=False, error="Catalog product key or name is required")

            eff_name = new_name or (str(existing.get("name") or "").strip() if existing else "")
            if not eff_name:
                return _build_payload(data, ok=False, error="Product name cannot be empty")
            new_key = _norm_key(eff_name)

            if existing is None:
                entry = _update_history_entry(data, name=eff_name)
                resolved_orig_key = new_key
            else:
                entry = dict(existing)
                entry["name"] = eff_name
                if resolved_orig_key and resolved_orig_key != new_key:
                    # On rename, remove the old key and sum purchase counts if merging onto an existing key.
                    hist.pop(resolved_orig_key, None)
                    target_existing = hist.get(new_key)
                    if isinstance(target_existing, dict):
                        entry["count"] = int(entry.get("count") or 0) + int(target_existing.get("count") or 0)
                hist[new_key] = entry

            if "brand" in params and params.get("brand") is not None:
                entry["brand"] = str(params["brand"]).strip()
            dept_provided = ("department" in params and params.get("department") is not None) or (
                "department_path" in params and params.get("department_path") is not None
            )
            if dept_provided:
                d_str, d_path = _normalize_department(
                    params.get("department") if "department" in params else entry.get("department"),
                    params.get("department_path") if "department_path" in params else None,
                )
                entry["department"] = d_str
                entry["department_path"] = d_path
            if "aisle" in params and params.get("aisle") is not None:
                entry["aisle"] = _normalize_aisle(
                    params["aisle"],
                    entry["name"],
                    entry.get("brand") or "",
                    department=entry.get("department") or "",
                )
            if "stores" in params and params.get("stores") is not None:
                entry["stores"] = _normalize_store_list(params["stores"], valid_store_ids)
            if "image_url" in params and params.get("image_url") is not None:
                entry["image_url"] = str(params["image_url"]).strip()
            if "upc" in params and params.get("upc") is not None:
                entry["upc"] = re.sub(r"\D+", "", str(params["upc"]))[:14]
            if ("us_item_id" in params and params.get("us_item_id") is not None) or (
                "usItemId" in params and params.get("usItemId") is not None
            ):
                raw_us_id = params.get("us_item_id") if "us_item_id" in params else params.get("usItemId")
                entry["us_item_id"] = _normalize_us_item_id(raw_us_id)
            if "ingredients" in params and params.get("ingredients") is not None:
                entry["ingredients"] = str(params["ingredients"]).strip()
            if "nutrient_claims" in params and params.get("nutrient_claims") is not None:
                entry["nutrient_claims"] = _extract_nutrient_claims("", existing=params["nutrient_claims"])
            if "allergens" in params and params.get("allergens") is not None:
                entry["allergens"] = _extract_allergens("", existing=params["allergens"])
            elif "ingredients" in params and entry.get("ingredients"):
                entry["allergens"] = _extract_allergens(
                    entry["ingredients"],
                    existing=entry.get("allergens") or [],
                )
            if "is_staple" in params and params.get("is_staple") is not None and str(params.get("is_staple")).strip() != "":
                entry["is_staple"] = _parse_bool(params["is_staple"], bool(entry.get("is_staple")))

            sp_raw = params.get("store_prices_json") if "store_prices_json" in params else params.get("store_prices")
            if sp_raw is not None:
                entry["store_prices"] = _normalize_store_prices(sp_raw, default_source="exact", valid_ids=valid_store_ids)

            su_raw = params.get("store_urls_json") if "store_urls_json" in params else params.get("store_urls")
            if su_raw is not None:
                entry["store_urls"] = _normalize_store_urls(su_raw, valid_ids=valid_store_ids)

            if "price" in params and params.get("price") is not None:
                raw_p_str = str(params["price"]).strip()
                if raw_p_str == "" or raw_p_str == "0":
                    eff_p, eff_s = _derive_item_price(
                        None,
                        "est",
                        entry.get("store_prices") or {},
                        entry.get("stores") or [],
                    )
                    entry["price"] = eff_p
                    entry["price_source"] = eff_s
                else:
                    p_val = _parse_float(raw_p_str)
                    if p_val is not None:
                        entry["price"] = p_val if p_val > 0 else None
                        psrc = str(params.get("price_source") or "exact").strip().lower()
                        entry["price_source"] = "est" if psrc == "est" else "exact"
            elif sp_raw is not None:
                eff_p, eff_s = _derive_item_price(
                    None,
                    "exact",
                    entry.get("store_prices") or {},
                    entry.get("stores") or [],
                )
                if eff_p is not None:
                    entry["price"] = eff_p
                    entry["price_source"] = eff_s

            entry["last_used"] = _now_ts()

            # Keep matching active shopping list item in sync with catalog edits
            match_keys = {k for k in (resolved_orig_key, orig_key, new_key) if k}
            for act_it in data.get("items") or []:
                if not isinstance(act_it, dict):
                    continue
                if _norm_key(act_it.get("name")) in match_keys:
                    act_it["name"] = entry["name"]
                    act_it["brand"] = entry.get("brand") or ""
                    act_it["aisle"] = entry.get("aisle") or "other"
                    act_it["stores"] = list(entry.get("stores") or [])
                    act_it["store_prices"] = dict(entry.get("store_prices") or {})
                    act_it["store_urls"] = dict(entry.get("store_urls") or {})
                    act_it["price"] = entry.get("price")
                    act_it["price_source"] = entry.get("price_source") or "est"
                    act_it["department"] = entry.get("department") or ""
                    act_it["department_path"] = list(entry.get("department_path") or [])
                    act_it["upc"] = entry.get("upc") or ""
                    act_it["us_item_id"] = entry.get("us_item_id") or ""
                    act_it["nutrient_claims"] = list(entry.get("nutrient_claims") or [])
                    act_it["allergens"] = list(entry.get("allergens") or [])
                    act_it["ingredients"] = entry.get("ingredients") or ""
                    if entry.get("image_url"):
                        act_it["image_url"] = entry["image_url"]

            await _save_data(hass, data)
            out_entry = dict(entry)
            out_entry["key"] = new_key
            return _build_payload(
                data,
                action_result={"entry": out_entry, "key": new_key, "orig_key": resolved_orig_key},
            )

    if cmd == "clear_checked":
        cleared: list[dict[str, Any]] = []
        async with _get_lock(hass):
            data = await _load_data(hass)
            items = data.get("items") or []
            remaining: list[dict[str, Any]] = []
            for it in items:
                if it.get("checked"):
                    cleared.append(it)
                else:
                    remaining.append(it)
            data["items"] = remaining
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"cleared_count": len(cleared)})
        await _todo_remove_completed(hass)
        return payload

    if cmd == "check_all":
        target_checked = _parse_bool(params.get("checked"), True)
        id_list = _parse_string_list_input(params.get("ids"))
        id_set = set(id_list)
        store_filter = str(params.get("store") or "").strip().lower()
        todo_sync_items: list[dict[str, Any]] = []
        updated_count = 0
        async with _get_lock(hass):
            data = await _load_data(hass)
            updated_ids: set[str] = set()
            for it in data.get("items") or []:
                if id_set:
                    if it.get("id") not in id_set:
                        continue
                elif store_filter and store_filter != "all":
                    it_stores = it.get("stores") or []
                    if store_filter == "any":
                        if it_stores:
                            continue
                    elif store_filter not in it_stores:
                        continue
                if bool(it.get("checked")) != target_checked:
                    it["checked"] = target_checked
                    updated_count += 1
                    if it.get("id"):
                        updated_ids.add(str(it["id"]))
                    if it.get("todo_uid"):
                        todo_sync_items.append(dict(it))
            if updated_ids:
                for req in data.get("kids_requests") or []:
                    if req.get("linked_item_id") in updated_ids and req.get("status") not in ("dismissed", "completed"):
                        req["status"] = "in_cart" if target_checked else "approved"
            await _save_data(hass, data)
            payload = _build_payload(
                data,
                action_result={"updated_count": updated_count, "checked": target_checked},
            )
        for sync_it in todo_sync_items:
            try:
                await _todo_update_item(hass, sync_it, target_checked)
            except Exception as err:
                _LOGGER.debug("check_all todo sync error (%s): %s", sync_it.get("id"), err)
        return payload

    if cmd == "complete_trip":
        raw_title = str(params.get("title") or "").strip()
        completed_by = str(params.get("completed_by") or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER
        id_list = _parse_string_list_input(params.get("ids"))
        id_set = set(id_list)
        clear_checked = _parse_bool(params.get("clear_checked"), True)
        async with _get_lock(hass):
            data = await _load_data(hass)
            stores_cfg = list(data.get("settings", {}).get("stores") or [])
            valid_store_ids = {s["id"] for s in stores_cfg}
            store_labels = {s["id"]: str(s.get("short") or s.get("name") or s["id"]).strip() for s in stores_cfg}

            if id_set:
                completed_items = [
                    it for it in (data.get("items") or [])
                    if it.get("id") in id_set and bool(it.get("checked"))
                ]
            else:
                completed_items = [
                    it for it in (data.get("items") or [])
                    if bool(it.get("checked"))
                ]

            if not completed_items:
                return _build_payload(data, ok=False, error="No checked items in cart to complete")

            unique_stores: list[str] = []
            for it in completed_items:
                for sid in it.get("stores") or []:
                    if sid in valid_store_ids and sid not in unique_stores:
                        unique_stores.append(sid)

            if raw_title:
                trip_title = raw_title
            elif len(unique_stores) == 1:
                s_label = store_labels.get(unique_stores[0]) or unique_stores[0].title()
                trip_title = f"{s_label} Trip"
            else:
                trip_title = "Shopping Trip"

            trip_total = _compute_items_trip_total(completed_items)
            snapshots: list[dict[str, Any]] = []
            for it in completed_items:
                snap = _snapshot_item(it, valid_store_ids)
                if snap is not None:
                    snapshots.append(snap)

            trip_obj: dict[str, Any] = {
                "id": _new_id("trp"),
                "title": trip_title,
                "store_ids": unique_stores,
                "completed_at": _now_ts(),
                "completed_by": completed_by,
                "item_count": len(snapshots),
                "total": round(trip_total, 2),
                "items": snapshots,
            }

            trips = data.setdefault("trip_history", [])
            trips.insert(0, trip_obj)
            if len(trips) > 100:
                data["trip_history"] = trips[:100]

            for it in completed_items:
                _update_history_entry(
                    data,
                    name=it["name"],
                    brand=it.get("brand") or "",
                    aisle=it.get("aisle") or "other",
                    qty=it.get("qty") or "",
                    stores=it.get("stores") or [],
                    price=it.get("price"),
                    price_source=it.get("price_source") or "est",
                    store_prices=it.get("store_prices") or {},
                    image_url=it.get("image_url") or "",
                    upc=it.get("upc") or "",
                    us_item_id=it.get("us_item_id") or "",
                    department=it.get("department") or "",
                    department_path=it.get("department_path") or [],
                    nutrient_claims=it.get("nutrient_claims") or [],
                    ingredients=it.get("ingredients") or "",
                    allergens=it.get("allergens") or [],
                    increment_count=True,
                )

            if clear_checked:
                completed_ids = {str(it.get("id") or "") for it in completed_items}
                data["items"] = [it for it in (data.get("items") or []) if str(it.get("id") or "") not in completed_ids]
                next_kids: list[dict[str, Any]] = []
                for req in data.get("kids_requests") or []:
                    if req.get("linked_item_id") in completed_ids:
                        if req.get("status") == "dismissed":
                            continue
                        if req.get("status") == "in_cart":
                            req["status"] = "completed"
                    next_kids.append(req)
                data["kids_requests"] = next_kids

            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"trip": dict(trip_obj)})

        if clear_checked:
            await _todo_remove_completed(hass)
        return payload

    if cmd == "delete_trip":
        trip_id = str(params.get("id") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            trips = data.get("trip_history") or []
            next_trips = [t for t in trips if t.get("id") != trip_id]
            if len(next_trips) == len(trips):
                return _build_payload(data, ok=False, error=f"Trip not found: {trip_id}")
            data["trip_history"] = next_trips
            await _save_data(hass, data)
            return _build_payload(data, action_result={"deleted_id": trip_id})

    if cmd == "readd_trip":
        trip_id = str(params.get("id") or "").strip()
        store_override = str(params.get("store") or "").strip().lower()
        added_by = str(params.get("added_by") or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER
        todo_adds: list[str] = []
        todo_unchecks: list[dict[str, Any]] = []
        bg_price_ids: list[str] = []
        async with _get_lock(hass):
            data = await _load_data(hass)
            trip = next((t for t in (data.get("trip_history") or []) if t.get("id") == trip_id), None)
            if trip is None:
                return _build_payload(data, ok=False, error=f"Trip not found: {trip_id}")
            added, skipped, todo_adds, todo_unchecks, bg_price_ids = _add_snapshot_items_to_list(
                data,
                list(trip.get("items") or []),
                store_override=store_override,
                added_by=added_by,
            )
            if added > 0:
                await _save_data(hass, data)
            payload = _build_payload(
                data,
                action_result={
                    "added_count": added,
                    "skipped_count": skipped,
                    "trip_title": str(trip.get("title") or "Shopping Trip"),
                },
            )
        for t_name in todo_adds:
            await _todo_add_item(hass, t_name)
        for t_item in todo_unchecks:
            await _todo_update_item(hass, t_item, False)
        for pid in bg_price_ids[:6]:
            hass.async_create_task(_bg_auto_price_item(hass, pid))
        return payload

    if cmd == "save_basket":
        return await async_save_basket(hass, params)

    if cmd == "load_basket":
        basket_id = str(params.get("id") or "").strip()
        store_override = str(params.get("store") or "").strip().lower()
        added_by = str(params.get("added_by") or env_config.SHOPPING_DEFAULT_USER).strip() or env_config.SHOPPING_DEFAULT_USER
        todo_adds: list[str] = []
        todo_unchecks: list[dict[str, Any]] = []
        bg_price_ids: list[str] = []
        async with _get_lock(hass):
            data = await _load_data(hass)
            basket = next((b for b in (data.get("baskets") or []) if b.get("id") == basket_id), None)
            if basket is None:
                return _build_payload(data, ok=False, error=f"Basket not found: {basket_id}")
            added, skipped, todo_adds, todo_unchecks, bg_price_ids = _add_snapshot_items_to_list(
                data,
                list(basket.get("items") or []),
                store_override=store_override,
                fallback_store=str(basket.get("store") or ""),
                added_by=added_by,
            )
            basket["last_used"] = _now_ts()
            await _save_data(hass, data)
            payload = _build_payload(
                data,
                action_result={
                    "added_count": added,
                    "skipped_count": skipped,
                    "basket_name": str(basket.get("name") or ""),
                },
            )
        for t_name in todo_adds:
            await _todo_add_item(hass, t_name)
        for t_item in todo_unchecks:
            await _todo_update_item(hass, t_item, False)
        for pid in bg_price_ids[:6]:
            hass.async_create_task(_bg_auto_price_item(hass, pid))
        return payload

    if cmd == "delete_basket":
        basket_id = str(params.get("id") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            baskets = data.get("baskets") or []
            next_baskets = [b for b in baskets if b.get("id") != basket_id]
            if len(next_baskets) == len(baskets):
                return _build_payload(data, ok=False, error=f"Basket not found: {basket_id}")
            data["baskets"] = next_baskets
            await _save_data(hass, data)
            return _build_payload(data, action_result={"deleted_id": basket_id})

    if cmd == "basket_remove_item":
        basket_id = str(params.get("id") or "").strip()
        try:
            item_index = int(params.get("item_index"))
        except (TypeError, ValueError):
            async with _get_lock(hass):
                data = await _load_data(hass)
            return _build_payload(data, ok=False, error="Valid item_index is required")
        async with _get_lock(hass):
            data = await _load_data(hass)
            basket = next((b for b in (data.get("baskets") or []) if b.get("id") == basket_id), None)
            if basket is None:
                return _build_payload(data, ok=False, error=f"Basket not found: {basket_id}")
            b_items = list(basket.get("items") or [])
            if item_index < 0 or item_index >= len(b_items):
                return _build_payload(data, ok=False, error=f"item_index out of range: {item_index}")
            b_items.pop(item_index)
            basket["items"] = b_items
            basket["updated_at"] = _now_ts()
            await _save_data(hass, data)
            return _build_payload(data, action_result={"basket": dict(basket)})

    if cmd == "kid_request":
        rname = str(params.get("name") or "").strip()
        if not rname:
            async with _get_lock(hass):
                data = await _load_data(hass)
            return _build_payload(data, ok=False, error="Request item name is required")
        rqty, _ = _normalize_qty(params.get("qty"))
        rnote = str(params.get("note") or "").strip()
        rby = str(params.get("requested_by") or env_config.SHOPPING_DEFAULT_KID).strip() or env_config.SHOPPING_DEFAULT_KID
        async with _get_lock(hass):
            data = await _load_data(hass)
            req: dict[str, Any] = {
                "id": _new_id("req"),
                "name": rname,
                "qty": rqty,
                "note": rnote,
                "requested_by": rby,
                "requested_at": _now_ts(),
                "status": "pending",
                "linked_item_id": "",
            }
            reqs = data.setdefault("kids_requests", [])
            reqs.append(req)
            # Keep history tidy (max 60 requests)
            if len(reqs) > 60:
                data["kids_requests"] = reqs[-60:]
            pending_count = sum(1 for r in data["kids_requests"] if r.get("status") == "pending")
            req_copy = dict(req)
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"request": req_copy})

        if _parse_bool(params.get("notify"), True):
            notif_res = await _notify_parents_kid_request(
                hass,
                req_copy,
                pending_count=pending_count,
                notify_service=params.get("notify_service"),
            )
            payload["action_result"]["notification"] = notif_res
        return payload

    if cmd == "approve_kid":
        req_id = str(params.get("req_id") or params.get("id") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            valid_store_ids = {s["id"] for s in (data.get("settings", {}).get("stores") or [])}
            req = next((r for r in data.get("kids_requests") or [] if r.get("id") == req_id), None)
            if req is None:
                return _build_payload(data, ok=False, error=f"Kid request not found: {req_id}")

            stores_provided = "stores" in params and bool(str(params.get("stores") or "").strip())
            stores_list = _normalize_store_list(params.get("stores"), valid_store_ids) if stores_provided else []
            item, is_new_or_unchecked, needs_price = _add_or_merge_item_in_data(
                data,
                raw_name=req["name"],
                explicit_qty=req.get("qty") or "",
                aisle=str(params.get("aisle") or "").strip(),
                stores=stores_list,
                stores_provided=stores_provided,
                note=req.get("note") or "",
                price=_parse_float(params.get("price")),
                price_source=str(params.get("price_source") or "").strip().lower(),
                added_by=req.get("requested_by") or "Kids",
            )
            req["status"] = "approved"
            req["linked_item_id"] = item["id"]
            auto_price_on = bool(data.get("settings", {}).get("auto_price", True))
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"request": dict(req), "item": dict(item)})

        if is_new_or_unchecked:
            if item.get("todo_uid"):
                await _todo_update_item(hass, item, False)
            else:
                await _todo_add_item(hass, item["name"])
        if auto_price_on and needs_price:
            hass.async_create_task(_bg_auto_price_item(hass, item["id"]))
        await _clear_kid_request_notification(hass, req_id)
        return payload

    if cmd == "dismiss_kid":
        req_id = str(params.get("req_id") or params.get("id") or "").strip()
        async with _get_lock(hass):
            data = await _load_data(hass)
            req = next((r for r in data.get("kids_requests") or [] if r.get("id") == req_id), None)
            if req is None:
                return _build_payload(data, ok=False, error=f"Kid request not found: {req_id}")
            req["status"] = "dismissed"
            await _save_data(hass, data)
            payload = _build_payload(data, action_result={"req_id": req_id, "status": "dismissed"})
        await _clear_kid_request_notification(hass, req_id)
        return payload

    if cmd == "toggle_staple":
        raw_key = str(params.get("key") or params.get("name") or "").strip()
        if not raw_key:
            async with _get_lock(hass):
                data = await _load_data(hass)
            return _build_payload(data, ok=False, error="key or name is required")
        norm_k = _norm_key(raw_key)
        async with _get_lock(hass):
            data = await _load_data(hass)
            hist = data.setdefault("history", {})
            entry = hist.get(norm_k)
            if not isinstance(entry, dict):
                # Seed from matching active item if present
                match_item = next((it for it in data.get("items") or [] if _norm_key(it.get("name")) == norm_k), None)
                if match_item is not None:
                    entry = _update_history_entry(
                        data,
                        name=match_item["name"],
                        brand=match_item.get("brand") or "",
                        aisle=match_item.get("aisle") or "other",
                        qty=match_item.get("qty") or "",
                        stores=match_item.get("stores") or [],
                        price=match_item.get("price"),
                        price_source=match_item.get("price_source") or "est",
                        store_prices=match_item.get("store_prices") or {},
                        image_url=match_item.get("image_url") or "",
                        upc=match_item.get("upc") or "",
                        us_item_id=match_item.get("us_item_id") or "",
                        department=match_item.get("department") or "",
                        department_path=match_item.get("department_path") or [],
                        nutrient_claims=match_item.get("nutrient_claims") or [],
                        ingredients=match_item.get("ingredients") or "",
                        allergens=match_item.get("allergens") or [],
                        is_staple=True,
                    )
                else:
                    entry = _update_history_entry(data, name=raw_key, is_staple=True)
            else:
                entry["is_staple"] = not bool(entry.get("is_staple"))
                entry["last_used"] = _now_ts()
            await _save_data(hass, data)
            return _build_payload(data, action_result={"key": norm_k, "is_staple": bool(entry["is_staple"])})

    if cmd == "update_settings":
        async with _get_lock(hass):
            data = await _load_data(hass)
            settings = data.setdefault("settings", {})
            if "store_mode" in params and params.get("store_mode") is not None:
                settings["store_mode"] = _parse_bool(params["store_mode"], bool(settings.get("store_mode", True)))
            if "auto_price" in params and params.get("auto_price") is not None:
                settings["auto_price"] = _parse_bool(params["auto_price"], bool(settings.get("auto_price", True)))
            stores_raw = params.get("stores_json") if "stores_json" in params else params.get("stores")
            if stores_raw is not None:
                if isinstance(stores_raw, str):
                    try:
                        parsed_stores = json.loads(stores_raw)
                    except Exception as err:
                        return _build_payload(data, ok=False, error=f"Invalid stores_json: {err}")
                else:
                    parsed_stores = stores_raw
                settings["stores"] = _normalize_stores_config(parsed_stores)
            await _save_data(hass, data)
            return _build_payload(data, action_result={"settings": dict(settings)})

    async with _get_lock(hass):
        data = await _load_data(hass)
    return _build_payload(data, ok=False, error=f"Unknown shopping_hub cmd: {cmd}")


# ---------------------------------------------------------------------------
# Kid Request Push Notifications
# ---------------------------------------------------------------------------

_SHOPPING_ENGINE_TOKEN = object()


async def _notify_parents_kid_request(
    hass: HomeAssistant,
    req: dict[str, Any],
    *,
    pending_count: int = 1,
    notify_service: Any = None,
) -> dict[str, Any]:
    """Send actionable mobile push notifications to configured parent devices for a kid request.

    Builds the notification payload (including Approve/Dismiss action buttons and a
    per-request tag for later dismissal) via ``build_kid_request_notification`` and
    dispatches concurrently across all resolved ``notify.*`` services with an 8 s timeout.

    Args:
        hass: Active Home Assistant instance.
        req: Newly created kid request dict from ``data["kids_requests"]``.
        pending_count: Total currently pending requests (used for badge/summary text).
        notify_service: Optional explicit notify service name(s); defaults to configured
            parent mobile devices from ``_normalize_notify_services``.

    Returns:
        dict[str, Any]: Delivery report with keys ``notify_services``, ``sent_to``,
        ``sent``, ``title``, ``message``, and ``errors``.
    """
    notify_services = _normalize_notify_services(notify_service, hass=hass)
    notif_payload = build_kid_request_notification(req, pending_count=pending_count)
    sent_to: list[str] = []
    errors: list[str] = []

    async def _send_one(nsvc: str) -> None:
        """Dispatch ``notif_payload`` to a single ``notify.<nsvc>`` target with an 8 s timeout.

        Appends ``nsvc`` to ``sent_to`` on success or appends an error message to ``errors``.

        Args:
            nsvc: Service suffix under the ``notify`` domain (e.g. ``"mobile_app_phone"``).

        Returns:
            None
        """
        try:
            await asyncio.wait_for(
                hass.services.async_call("notify", nsvc, notif_payload, blocking=True),
                timeout=8.0,
            )
            sent_to.append(nsvc)
        except Exception as err:
            errors.append(f"{nsvc}: {err}")
            _LOGGER.warning("Kid shopping request notify.%s failed: %s", nsvc, err)

    await asyncio.gather(*(_send_one(nsvc) for nsvc in notify_services))
    return {
        "notify_services": notify_services,
        "sent_to": sent_to,
        "sent": bool(sent_to),
        "title": notif_payload["title"],
        "message": notif_payload["message"],
        "errors": errors,
    }


async def _clear_kid_request_notification(
    hass: HomeAssistant,
    req_id: str,
    *,
    notify_service: Any = None,
) -> None:
    """Clear a handled kid shopping request push notification from all parent devices.

    Sends a ``clear_notification`` payload matching ``kid_request_notification_tag(req_id)``
    concurrently to each configured parent notify service with a 5 s timeout.

    Args:
        hass: Active Home Assistant instance.
        req_id: Kid request ID whose notification tag should be dismissed.
        notify_service: Optional explicit notify service override.

    Returns:
        None
    """
    if not req_id:
        return
    notify_services = _normalize_notify_services(notify_service)
    clear_payload: dict[str, Any] = {
        "message": "clear_notification",
        "data": {"tag": kid_request_notification_tag(req_id)},
    }

    async def _clear_one(nsvc: str) -> None:
        """Send ``clear_notification`` to a single ``notify.<nsvc>`` service with a 5 s timeout.

        Args:
            nsvc: Service suffix under the ``notify`` domain.

        Returns:
            None
        """
        try:
            await asyncio.wait_for(
                hass.services.async_call("notify", nsvc, clear_payload, blocking=True),
                timeout=5.0,
            )
        except Exception as err:
            _LOGGER.debug("Clear kid request notification on %s skipped: %s", nsvc, err)

    await asyncio.gather(*(_clear_one(nsvc) for nsvc in notify_services))


# ---------------------------------------------------------------------------
# HA Service Registration & HTTP View Handlers
# ---------------------------------------------------------------------------

def _ensure_shopping_engine(hass: HomeAssistant) -> None:
    """Register HA WebSocket services and mobile notification action listener (hot-reload safe).

    Idempotently primes Mealie fast config, replaces the ``mobile_app_notification_action``
    event listener once per module reload via ``_SHOPPING_ENGINE_TOKEN``, and registers the
    five ``home_hub.shopping_*`` WebSocket services with ``SupportsResponse.OPTIONAL`` so
    large payloads bypass HTTP GET URL limits without requiring an HA restart.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    _get_mealie_config_fast(hass)

    # Replace the mobile notification listener once per module reload using a fresh module-level
    # sentinel token so ?reload=1 hot-reloads never leave stale or duplicate event handlers attached.
    if domain_data.get("shopping_notif_token") is not _SHOPPING_ENGINE_TOKEN:
        old_unsub = domain_data.pop("shopping_notif_unsub", None)
        if callable(old_unsub):
            try:
                old_unsub()
            except Exception:
                pass

        def _on_shopping_notif_action(event: Any) -> None:
            """Handle Approve/Dismiss button taps from kid-request mobile push notifications.

            Parses ``event.data["action"]`` and schedules ``_dispatch_shopping_cmd`` as a
            background HA task when the action belongs to a Shopping Hub kid request.

            Args:
                event: Home Assistant ``mobile_app_notification_action`` event object.

            Returns:
                None
            """
            parsed = parse_kid_request_notification_action(event.data.get("action"))
            if parsed is None:
                return
            cmd_name, req_id = parsed
            hass.async_create_task(_dispatch_shopping_cmd(hass, cmd_name, {"req_id": req_id}))

        try:
            domain_data["shopping_notif_unsub"] = hass.bus.async_listen(
                "mobile_app_notification_action",
                _on_shopping_notif_action,
            )
            domain_data["shopping_notif_token"] = _SHOPPING_ENGINE_TOKEN
        except Exception as err:
            _LOGGER.debug("Register shopping notification listener error: %s", err)

    async def _handle_shopping_scan_svc(call: Any) -> dict[str, Any]:
        """WebSocket service handler for ``home_hub.shopping_scan`` (``SupportsResponse.OPTIONAL``).

        Args:
            call: HA ``ServiceCall`` containing ``image_b64`` and optional ``mode``.

        Returns:
            dict[str, Any]: Vision/UPC scan result from ``async_scan_image``.
        """
        image_b64 = str(call.data.get("image_b64") or "")
        mode = str(call.data.get("mode") or "auto")
        return await async_scan_image(hass, image_b64, mode=mode)

    async def _handle_shopping_bulk_add_svc(call: Any) -> dict[str, Any]:
        """WebSocket service handler for ``home_hub.shopping_bulk_add`` (``SupportsResponse.OPTIONAL``).

        Args:
            call: HA ``ServiceCall`` containing ``items`` (or ``items_json``) and optional ``added_by``.

        Returns:
            dict[str, Any]: Updated Shopping Hub payload from ``async_bulk_add_items``.
        """
        items = call.data.get("items")
        if items is None:
            items = call.data.get("items_json", [])
        added_by = str(call.data.get("added_by") or env_config.SHOPPING_DEFAULT_USER)
        return await async_bulk_add_items(hass, items, added_by=added_by)

    async def _handle_shopping_mealie_save_svc(call: Any) -> dict[str, Any]:
        """WebSocket service handler for ``home_hub.shopping_mealie_save`` (``SupportsResponse.OPTIONAL``).

        Args:
            call: HA ``ServiceCall`` containing ``name`` and optional ``description``,
                ``servings``, ``ingredients``, and ``instructions``.

        Returns:
            dict[str, Any]: Recipe creation result from ``async_mealie_save_recipe``.
        """
        return await async_mealie_save_recipe(
            hass,
            name=str(call.data.get("name") or ""),
            description=str(call.data.get("description") or ""),
            servings=call.data.get("servings"),
            ingredients=call.data.get("ingredients"),
            instructions=call.data.get("instructions"),
        )

    async def _handle_shopping_import_history_svc(call: Any) -> dict[str, Any]:
        """WebSocket service handler for ``home_hub.shopping_import_history`` (``SupportsResponse.OPTIONAL``).

        Args:
            call: HA ``ServiceCall`` containing ``payload``/``data``, ``store_id``,
                ``auto_staples``, ``staple_min_count``, ``download_thumbs``, and ``dry_run``.

        Returns:
            dict[str, Any]: Import preview or commit summary from ``async_import_history``.
        """
        raw_payload = call.data.get("payload")
        if raw_payload is None:
            raw_payload = call.data.get("data")
        try:
            min_cnt = max(1, int(call.data.get("staple_min_count") or 2))
        except (TypeError, ValueError):
            min_cnt = 2
        return await async_import_history(
            hass,
            payload=raw_payload,
            store_id=str(call.data.get("store_id") or "walmart"),
            auto_staples=_parse_bool(call.data.get("auto_staples"), True),
            staple_min_count=min_cnt,
            download_thumbs=_parse_bool(call.data.get("download_thumbs"), True),
            dry_run=_parse_bool(call.data.get("dry_run"), False),
        )

    async def _handle_shopping_save_basket_svc(call: Any) -> dict[str, Any]:
        """WebSocket service handler for ``home_hub.shopping_save_basket`` (``SupportsResponse.OPTIONAL``).

        Args:
            call: HA ``ServiceCall`` whose data dict is forwarded to ``async_save_basket``.

        Returns:
            dict[str, Any]: Updated Shopping Hub payload with saved basket from ``async_save_basket``.
        """
        return await async_save_basket(hass, dict(call.data))

    # Register WebSocket-callable services with SupportsResponse.OPTIONAL so large payloads
    # (base64 camera scans, full store history imports, baskets, recipes) bypass HTTP GET URL
    # length limits and re-bind cleanly across live ?reload=1 reloads without restarting HA.
    try:
        hass.services.async_register(
            DOMAIN,
            "shopping_scan",
            _handle_shopping_scan_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "shopping_bulk_add",
            _handle_shopping_bulk_add_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "shopping_mealie_save",
            _handle_shopping_mealie_save_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "shopping_import_history",
            _handle_shopping_import_history_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "shopping_save_basket",
            _handle_shopping_save_basket_svc,
            supports_response=SupportsResponse.OPTIONAL,
        )
    except Exception as err:
        _LOGGER.debug("Register shopping HA services error: %s", err)


async def handle_shopping_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP GET/POST entrypoint for ``/api/home_hub/status?action=shopping_hub``.

    Ensures WebSocket services and notification listeners are registered, merges query
    string and optional JSON POST body parameters, short-circuits binary image proxying
    for ``cmd=mealie_image``, and dispatches all other commands to ``_dispatch_shopping_cmd``.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming ``aiohttp.web.Request``.

    Returns:
        web.Response: JSON response (HTTP 200 or 400 on malformed JSON body) or binary
        image response for ``cmd=mealie_image``.
    """
    _ensure_shopping_engine(hass)
    params: dict[str, Any] = dict(request.query)
    if request.method.upper() == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                params.update(body)
        except Exception as err:
            return web.json_response({"ok": False, "error": f"Invalid JSON body: {err}"}, status=400)
    cmd = str(params.get("cmd") or "status").strip().lower()
    if cmd == "mealie_image":
        return await _handle_mealie_image(hass, str(params.get("recipe_id") or ""))
    result = await _dispatch_shopping_cmd(hass, cmd, params)
    if isinstance(result, web.Response):
        return result
    return web.json_response(result)
