"""Pure sanitization, parsing, normalization, and formatting helpers for Shopping Hub.

Strictly stdlib-only (no Home Assistant, aiohttp, connection, or domain imports)
so barcode, Mealie, and Gemini connectors remain thin transport/API clients.
"""

from __future__ import annotations

from datetime import date, timedelta
import json
import logging
import os
import re
from typing import Any
from urllib.parse import quote as url_quote
import uuid

_LOGGER = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Product Claims, Allergens, Open Food Facts & Merchant Lookup Tables
# ---------------------------------------------------------------------------

CLAIM_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Gluten-Free", re.compile(r"\b(?:gluten[- ]?free|no gluten|free from gluten)\b", re.IGNORECASE)),
    ("Organic", re.compile(r"\b(?:usda\s+organic|organic|organically grown)\b", re.IGNORECASE)),
    ("No Salt Added", re.compile(r"\b(?:no salt added|unsalted|without added salt|salt[- ]?free|zero salt)\b", re.IGNORECASE)),
    ("Low Sodium", re.compile(r"\b(?:low[- ]?sodium|reduced[- ]?sodium|less sodium|lightly salted|low[- ]?salt|reduced[- ]?salt)\b", re.IGNORECASE)),
    ("No Sugar Added", re.compile(r"\b(?:no sugar added|no added sugar|unsweetened|without added sugar)\b", re.IGNORECASE)),
    ("Sugar-Free", re.compile(r"\b(?:sugar[- ]?free|zero sugar|0g?\s*sugar|no sugar(?!\s+added))\b", re.IGNORECASE)),
    ("Dairy-Free", re.compile(r"\b(?:dairy[- ]?free|non[- ]?dairy|no dairy|milk[- ]?free)\b", re.IGNORECASE)),
    ("Lactose-Free", re.compile(r"\b(?:lactose[- ]?free|no lactose)\b", re.IGNORECASE)),
    ("Nut-Free", re.compile(r"\b(?:tree[- ]?nut[- ]?free|nut[- ]?free|no nuts)\b", re.IGNORECASE)),
    ("Peanut-Free", re.compile(r"\b(?:peanut[- ]?free|no peanuts?)\b", re.IGNORECASE)),
    ("Soy-Free", re.compile(r"\b(?:soy[- ]?free|no soy)\b", re.IGNORECASE)),
    ("Non-GMO", re.compile(r"\b(?:non[- ]?gmo|gmo[- ]?free|no gmo|no bioengineered)\b", re.IGNORECASE)),
    ("High Protein", re.compile(r"\b(?:high[- ]?protein|protein[- ]?packed|extra protein|good source of protein|excellent source of protein)\b", re.IGNORECASE)),
    ("Whole Grain", re.compile(r"\b(?:100%\s*whole\s+grain|whole[- ]?grains?|whole[- ]?wheat)\b", re.IGNORECASE)),
    ("Keto", re.compile(r"\b(?:keto(?:[- ]?friendly|genic)?)\b", re.IGNORECASE)),
    ("Vegan", re.compile(r"\b(?:vegan|plant[- ]?based)\b", re.IGNORECASE)),
    ("Vegetarian", re.compile(r"\b(?:vegetarian)\b", re.IGNORECASE)),
    ("Kosher", re.compile(r"\b(?:kosher)\b", re.IGNORECASE)),
    ("Fat-Free", re.compile(r"\b(?:fat[- ]?free|0%\s*(?:milk)?fat|non[- ]?fat|zero fat|skim)\b", re.IGNORECASE)),
    ("Low Fat", re.compile(r"\b(?:low[- ]?fat|1%\s*(?:low[- ]?fat|milkfat|milk))\b", re.IGNORECASE)),
    ("Reduced Fat", re.compile(r"\b(?:reduced[- ]?fat|2%\s*(?:reduced[- ]?fat|milkfat|milk)|less fat)\b", re.IGNORECASE)),
    ("No Artificial Flavors", re.compile(r"\b(?:no artificial flavou?rs?|without artificial flavou?rs?|no artificial colors or flavou?rs?)\b", re.IGNORECASE)),
    ("No Artificial Colors/Dyes", re.compile(r"\b(?:no artificial colou?rs?|no artificial dyes?|no synthetic colou?rs?|no synthetic dyes?|dye[- ]?free|no artificial colou?rs? or flavou?rs?|no fd&c)\b", re.IGNORECASE)),
    ("No Preservatives", re.compile(r"\b(?:no preservatives?|no artificial preservatives?|preservative[- ]?free|without preservatives?)\b", re.IGNORECASE)),
    ("No High Fructose Corn Syrup", re.compile(r"\b(?:no high[- ]?fructose corn syrup|no hfcs|hfcs[- ]?free|without high[- ]?fructose corn syrup)\b", re.IGNORECASE)),
    ("Cage-Free", re.compile(r"\b(?:cage[- ]?free)\b", re.IGNORECASE)),
    ("Pasture-Raised", re.compile(r"\b(?:pasture[- ]?raised)\b", re.IGNORECASE)),
    ("Grass-Fed", re.compile(r"\b(?:grass[- ]?fed)\b", re.IGNORECASE)),
    ("Wild-Caught", re.compile(r"\b(?:wild[- ]?caught)\b", re.IGNORECASE)),
)
CANONICAL_CLAIM_LOOKUP: dict[str, str] = {c.lower(): c for c, _ in CLAIM_PATTERNS}

ALLERGEN_ALIASES: dict[str, str] = {
    "milk": "Milk",
    "dairy": "Milk",
    "whey": "Milk",
    "casein": "Milk",
    "lactose": "Milk",
    "egg": "Eggs",
    "eggs": "Eggs",
    "wheat": "Wheat",
    "durum wheat": "Wheat",
    "soy": "Soy",
    "soya": "Soy",
    "soybean": "Soy",
    "soybeans": "Soy",
    "soy lecithin": "Soy",
    "peanut": "Peanuts",
    "peanuts": "Peanuts",
    "tree nut": "Tree Nuts",
    "tree nuts": "Tree Nuts",
    "nuts": "Tree Nuts",
    "almond": "Tree Nuts",
    "almonds": "Tree Nuts",
    "walnut": "Tree Nuts",
    "walnuts": "Tree Nuts",
    "pecan": "Tree Nuts",
    "pecans": "Tree Nuts",
    "cashew": "Tree Nuts",
    "cashews": "Tree Nuts",
    "pistachio": "Tree Nuts",
    "pistachios": "Tree Nuts",
    "hazelnut": "Tree Nuts",
    "hazelnuts": "Tree Nuts",
    "macadamia": "Tree Nuts",
    "coconut": "Tree Nuts",
    "fish": "Fish",
    "salmon": "Fish",
    "cod": "Fish",
    "tuna": "Fish",
    "anchovy": "Fish",
    "anchovies": "Fish",
    "pollock": "Fish",
    "shellfish": "Shellfish",
    "crustacean": "Shellfish",
    "crustaceans": "Shellfish",
    "crustacean shellfish": "Shellfish",
    "shrimp": "Shellfish",
    "crab": "Shellfish",
    "lobster": "Shellfish",
    "mollusc": "Shellfish",
    "molluscs": "Shellfish",
    "sesame": "Sesame",
    "sesame seed": "Sesame",
    "sesame seeds": "Sesame",
    "gluten": "Gluten",
    "mustard": "Mustard",
    "celery": "Celery",
    "sulfite": "Sulfites",
    "sulfites": "Sulfites",
    "sulphite": "Sulfites",
    "sulphites": "Sulfites",
    "sulphur dioxide and sulphites": "Sulfites",
    "lupin": "Lupin",
}

OFF_LABEL_MAP: dict[str, str] = {
    "en:gluten-free": "Gluten-Free",
    "en:no-gluten": "Gluten-Free",
    "en:organic": "Organic",
    "en:usda-organic": "Organic",
    "en:eu-organic": "Organic",
    "en:certified-organic": "Organic",
    "en:no-added-sugar": "No Sugar Added",
    "en:no-sugar-added": "No Sugar Added",
    "en:unsweetened": "No Sugar Added",
    "en:sugar-free": "Sugar-Free",
    "en:zero-sugar": "Sugar-Free",
    "en:no-sugar": "Sugar-Free",
    "en:no-added-salt": "No Salt Added",
    "en:no-salt-added": "No Salt Added",
    "en:unsalted": "No Salt Added",
    "en:low-sodium": "Low Sodium",
    "en:low-salt": "Low Sodium",
    "en:reduced-sodium": "Low Sodium",
    "en:reduced-salt": "Low Sodium",
    "en:vegan": "Vegan",
    "en:vegetarian-vegan": "Vegan",
    "en:vegetarian": "Vegetarian",
    "en:kosher": "Kosher",
    "en:orthodox-union-kosher": "Kosher",
    "en:non-gmo": "Non-GMO",
    "en:no-gmos": "Non-GMO",
    "en:non-gmo-project": "Non-GMO",
    "en:gmo-free": "Non-GMO",
    "en:dairy-free": "Dairy-Free",
    "en:no-dairy": "Dairy-Free",
    "en:no-milk": "Dairy-Free",
    "en:lactose-free": "Lactose-Free",
    "en:no-lactose": "Lactose-Free",
    "en:nut-free": "Nut-Free",
    "en:no-nuts": "Nut-Free",
    "en:peanut-free": "Peanut-Free",
    "en:no-peanuts": "Peanut-Free",
    "en:soy-free": "Soy-Free",
    "en:no-soy": "Soy-Free",
    "en:high-protein": "High Protein",
    "en:source-of-protein": "High Protein",
    "en:high-in-protein": "High Protein",
    "en:whole-grain": "Whole Grain",
    "en:whole-wheat": "Whole Grain",
    "en:100-whole-grain": "Whole Grain",
    "en:keto": "Keto",
    "en:keto-friendly": "Keto",
    "en:fat-free": "Fat-Free",
    "en:no-fat": "Fat-Free",
    "en:0-fat": "Fat-Free",
    "en:low-fat": "Low Fat",
    "en:low-in-fat": "Low Fat",
    "en:reduced-fat": "Reduced Fat",
    "en:less-fat": "Reduced Fat",
    "en:no-artificial-flavors": "No Artificial Flavors",
    "en:no-artificial-flavours": "No Artificial Flavors",
    "en:no-artificial-colors": "No Artificial Colors/Dyes",
    "en:no-artificial-colours": "No Artificial Colors/Dyes",
    "en:no-artificial-dyes": "No Artificial Colors/Dyes",
    "en:no-colorings": "No Artificial Colors/Dyes",
    "en:no-preservatives": "No Preservatives",
    "en:no-artificial-preservatives": "No Preservatives",
    "en:no-high-fructose-corn-syrup": "No High Fructose Corn Syrup",
    "en:cage-free": "Cage-Free",
    "en:pasture-raised": "Pasture-Raised",
    "en:free-range": "Pasture-Raised",
    "en:grass-fed": "Grass-Fed",
    "en:wild-caught": "Wild-Caught",
}

MERCHANT_STORE_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("walmart", ("walmart",)),
    ("target", ("target",)),
    ("bjs", ("bj's", "bjs", "bj wholesale")),
    ("costco", ("costco",)),
    ("hannaford", ("hannaford",)),
    ("aldi", ("aldi",)),
    ("market32", ("market 32", "market32", "price chopper", "pricechopper")),
)

MEALIE_SLOT_ORDER: dict[str, int] = {
    "breakfast": 0,
    "lunch": 1,
    "dinner": 2,
    "side": 3,
    "snack": 4,
    "drink": 5,
    "dessert": 6,
}
VALID_MEALIE_SLOTS: set[str] = set(MEALIE_SLOT_ORDER.keys())


# ---------------------------------------------------------------------------
# Numeric, List & URL Sanitization Helpers
# ---------------------------------------------------------------------------

def parse_float(val: Any) -> float | None:
    """Parse a non-negative float (stripping `$` and `,`) rounded to 2 decimal places.

    Args:
        val: Raw numeric or string value (booleans and `None` are rejected).

    Returns:
        Non-negative float rounded to 2 decimal places, or `None` if invalid/negative.
    """
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return round(f, 2) if f >= 0 else None
    # Strip currency symbols and thousands separators before float parsing
    s = str(val).strip().replace("$", "").replace(",", "")
    if not s:
        return None
    try:
        f = float(s)
        return round(f, 2) if f >= 0 else None
    except ValueError:
        return None


_parse_float = parse_float
_parse_positive_float = parse_float
parse_positive_float = parse_float


def format_num(val: float) -> str:
    """Format a float cleanly without trailing zeros (e.g. `4.0` -> `'4'`, `2.50` -> `'2.5'`).

    Args:
        val: Numeric value to format for display.

    Returns:
        Compact decimal string with up to 2 fractional digits and no redundant zeros.
    """
    if abs(val - round(val)) < 1e-6:
        return str(int(round(val)))
    return f"{val:.2f}".rstrip("0").rstrip(".")


_format_num = format_num


def parse_string_list_input(raw: Any) -> list[str]:
    """Parse a list, JSON array string, or delimiter-separated string into trimmed tokens.

    Args:
        raw: Input value as `list`/`tuple`/`set`, JSON array string, delimited string
            (commas, semicolons, pipes, or newlines), or `None`.

    Returns:
        List of non-empty stripped strings, or `[]` if `raw` is empty/unsupported.
    """
    if raw is None:
        return []
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return []
        # Attempt JSON array decode first when string looks like a serialized list
        if s.startswith("["):
            try:
                parsed = json.loads(s)
                if isinstance(parsed, list):
                    return [str(x or "").strip() for x in parsed if str(x or "").strip()]
            except Exception:
                pass
        return [p.strip() for p in re.split(r"[,;|\n]+", s) if p.strip()]
    if isinstance(raw, (list, tuple, set)):
        return [str(x or "").strip() for x in raw if str(x or "").strip()]
    return []


def normalize_department(department: Any = "", department_path: Any = None) -> tuple[str, list[str]]:
    """Normalize a department breadcrumb string and segment list cleanly.

    Args:
        department: Department string (optionally `>`-delimited) or sequence of segments.
        department_path: Optional explicit breadcrumb sequence, JSON array string, or
            `>`-delimited string; takes precedence over `department` when populated.

    Returns:
        Two-tuple `(dept_str, path)` where `dept_str` is joined by `" > "` (capped to
        240 chars) and `path` is a consecutively deduplicated list of up to 10 segments.
    """
    path: list[str] = []
    # Parse explicit department_path string (JSON list or '>' breadcrumb) into a sequence
    if isinstance(department_path, str):
        dp_s = department_path.strip()
        if dp_s.startswith("["):
            try:
                department_path = json.loads(dp_s)
            except Exception:
                department_path = [p.strip() for p in dp_s.split(">") if p.strip()]
        elif dp_s:
            department_path = [p.strip() for p in dp_s.split(">") if p.strip()]
    if isinstance(department_path, (list, tuple)):
        for seg in department_path:
            s = re.sub(r"\s+", " ", str(seg or "").strip())
            if s and (not path or path[-1].lower() != s.lower()):
                path.append(s)

    # Fall back to department argument when department_path produced no segments
    dept_str = ""
    if isinstance(department, (list, tuple)):
        if not path:
            for seg in department:
                s = re.sub(r"\s+", " ", str(seg or "").strip())
                if s and (not path or path[-1].lower() != s.lower()):
                    path.append(s)
    else:
        dept_str = re.sub(r"\s+", " ", str(department or "").strip())

    if dept_str and not path:
        if ">" in dept_str:
            parts = [p.strip() for p in dept_str.split(">") if p.strip()]
        else:
            parts = [dept_str]
        for p in parts:
            if not path or path[-1].lower() != p.lower():
                path.append(p)

    if path:
        dept_str = " > ".join(path)
    return dept_str[:240], path[:10]


def normalize_us_item_id(raw: Any = "", fallback_url: Any = "") -> str:
    """Extract a clean Walmart `usItemId` from a raw ID or `/ip/.../<id>` product URL.

    Args:
        raw: Direct `usItemId` string or Walmart URL candidate.
        fallback_url: Secondary URL candidate inspected if `raw` yields no valid ID.

    Returns:
        Sanitized `usItemId` string (up to 40 chars), or `""` if none could be extracted.
    """
    for candidate in (raw, fallback_url):
        s = str(candidate or "").strip()
        if not s:
            continue
        # Match Walmart product URL path pattern `/ip/<optional-slug>/<4-18 digit id>`
        m_ip = re.search(r"/ip/(?:[^/?#]+/)?(\d{4,18})\b", s)
        if m_ip:
            return m_ip.group(1)
        cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "", s)
        if cleaned and not s.startswith(("http://", "https://", "/")):
            return cleaned[:40]
    return ""


def clean_product_url(raw_val: Any) -> str:
    """Validate and normalize an `https://` product URL capped to 400 characters.

    Args:
        raw_val: Raw URL string from an external retailer or offer payload.

    Returns:
        Normalized `https://` URL string (max 400 chars), or `""` if invalid, non-HTTPS,
        contains whitespace, or lacks a dotted hostname.
    """
    s = str(raw_val or "").strip()
    if not s or any(ch in s for ch in (" ", "\r", "\n", "\t")):
        return ""
    if s[:8].lower() != "https://":
        return ""
    s = "https://" + s[8:]
    host = s[8:].split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if not host or "." not in host:
        return ""
    return s[:400]


def clean_image_url(raw_val: Any) -> str:
    """Validate and normalize a product image URL (`http`, `https`, protocol-relative, or `/local/`).

    Args:
        raw_val: Raw image URL candidate from catalog, OFF, or UPCitemdb metadata.

    Returns:
        Safe image URL string (upgrading `//...` to `https://...`), or `""` if invalid.
    """
    s = str(raw_val or "").strip()
    if s.startswith(("http://", "https://", "/local/")):
        return s
    if s.startswith("//"):
        return f"https:{s}"
    return ""


# ---------------------------------------------------------------------------
# Claims, Allergens, Barcodes & Product Parsing Helpers
# ---------------------------------------------------------------------------

def extract_nutrient_claims(text: Any = "", existing: Any = None) -> list[str]:
    """Extract and normalize canonical dietary/nutrient claims from text and existing claim list.

    Args:
        text: Free-form product title, labels, or ingredients text to scan against
            `CLAIM_PATTERNS`.
        existing: Optional pre-existing claims (list, JSON array string, or delimited string).

    Returns:
        Case-insensitively deduplicated list of canonical claim display strings (plus
        sanitized custom tokens capped to 48 chars).
    """
    out: list[str] = []
    seen: set[str] = set()

    def _add(val: str) -> None:
        """Append a whitespace-normalized claim once (case-insensitive deduplication).

        Args:
            val: Candidate claim string to normalize and record.

        Returns:
            None.
        """
        v = re.sub(r"\s+", " ", str(val or "").strip())
        if not v:
            return
        k = v.lower()
        if k not in seen:
            seen.add(k)
            out.append(v)

    # Normalize existing claims first (stripping OFF language prefixes like "en:")
    for raw_item in parse_string_list_input(existing):
        clean_tok = re.sub(r"^[a-z]{2}:", "", raw_item.strip(), flags=re.IGNORECASE).replace("_", " ").strip()
        if not clean_tok:
            continue
        low = clean_tok.lower()
        if low in CANONICAL_CLAIM_LOOKUP:
            _add(CANONICAL_CLAIM_LOOKUP[low])
            continue
        matched_any = False
        for canon, pat in CLAIM_PATTERNS:
            if pat.search(clean_tok):
                _add(canon)
                matched_any = True
        if not matched_any:
            _add(clean_tok[:48])

    # Scan combined product text for any additional canonical dietary claims
    src_text = str(text or "").strip()
    if src_text:
        for canon, pat in CLAIM_PATTERNS:
            if pat.search(src_text):
                _add(canon)
    return out


def normalize_allergen_token(raw_tok: Any) -> str:
    """Normalize a single allergen token into its canonical display name.

    Args:
        raw_tok: Raw allergen string (e.g. `"en:soybeans"`, `"Tree Nuts (Almonds)"`).

    Returns:
        Canonical allergen name from `ALLERGEN_ALIASES` (e.g. `"Milk"`, `"Tree Nuts"`),
        or `""` if the token does not match any known allergen alias.
    """
    # Strip OFF language prefix, punctuation, and parenthetical sub-details before matching
    tok = re.sub(r"^[a-z]{2}:", "", str(raw_tok or "").strip(), flags=re.IGNORECASE)
    tok = re.sub(r"[_-]+", " ", tok)
    tok = re.sub(r"\([^)]*\)", " ", tok)
    tok = re.sub(r"\s+", " ", tok).strip(" .:;,-")
    if not tok:
        return ""
    low = tok.lower()
    if low in ALLERGEN_ALIASES:
        return ALLERGEN_ALIASES[low]
    # Word-boundary scan catches phrases like "contains roasted peanuts"
    for alias, canon in ALLERGEN_ALIASES.items():
        if re.search(rf"\b{re.escape(alias)}\b", low):
            return canon
    return ""


def extract_allergens(ingredients: Any = "", existing: Any = None) -> list[str]:
    """Parse `CONTAINS: ...` allergen clauses from ingredients and merge with existing allergens.

    Args:
        ingredients: Full ingredient statement string to scan for FDA/label allergen clauses.
        existing: Optional pre-existing allergen list/tags (e.g. Open Food Facts `allergens_tags`).

    Returns:
        Deduplicated list of canonical allergen names, excluding advisory `"May contain ..."`
        disclaimers and FDA non-allergen boilerplate (such as `"contains less than 2%"`).
    """
    out: list[str] = []
    seen: set[str] = set()

    def _add(val: str) -> None:
        """Append a whitespace-normalized allergen once (case-insensitive deduplication).

        Args:
            val: Candidate allergen label to record.

        Returns:
            None.
        """
        v = re.sub(r"\s+", " ", str(val or "").strip())
        if not v:
            return
        k = v.lower()
        if k not in seen:
            seen.add(k)
            out.append(v)

    # Normalize existing allergen tags, preserving unrecognized short custom entries
    for raw_item in parse_string_list_input(existing):
        canon = normalize_allergen_token(raw_item)
        if canon:
            _add(canon)
        else:
            cleaned = re.sub(r"^[a-z]{2}:", "", raw_item.strip(), flags=re.IGNORECASE).replace("-", " ").strip(" .:;,-")
            if cleaned and len(cleaned) <= 32:
                _add(cleaned.title() if cleaned.islower() or cleaned.isupper() else cleaned)

    # Scan ingredient statement for explicit "Contains:" / "Allergens:" declarations
    ing_text = str(ingredients or "").strip()
    if ing_text:
        ing_len = len(ing_text)
        # Negative lookbehind excludes advisory "May contain ..." cross-contamination disclaimers
        for m in re.finditer(
            r"(?<!\bmay\s)\b(?:contains|allergens?)\b",
            ing_text,
            flags=re.IGNORECASE,
        ):
            pos = m.end()
            while pos < ing_len and ing_text[pos].isspace():
                pos += 1
            if pos < ing_len and ing_text[pos] == ":":
                pos += 1
                while pos < ing_len and ing_text[pos].isspace():
                    pos += 1
            # Advance to the end of the current sentence/clause
            end_pos = pos
            while end_pos < ing_len and ing_text[end_pos] not in ".;\n":
                end_pos += 1
            clause = ing_text[pos:end_pos].strip()
            if not clause:
                continue
            # Skip non-allergen FDA labeling boilerplate (e.g. "contains less than 2% of...", "bioengineered")
            if re.match(
                r"^(?:less\s+than\b|\d+\s*%|one\s+or\s+more\b|a\s+bioengineered\b|bioengineered\b|no\b|added\b|traces?\b)",
                clause,
                flags=re.IGNORECASE,
            ):
                continue
            for part in re.split(r",|\band\b|&|/", clause, flags=re.IGNORECASE):
                canon = normalize_allergen_token(part)
                if canon:
                    _add(canon)
    return out


def upc_canonical_key(raw_upc: Any) -> str:
    """Return canonical leading-zero-stripped barcode key for cross-store UPC/EAN/GTIN matching.

    Args:
        raw_upc: Raw barcode value (8–14 digits with optional formatting characters).

    Returns:
        Digit-only string stripped of leading zeros (at least 6 digits), or `""` if invalid.
    """
    digits = re.sub(r"\D+", "", str(raw_upc or ""))
    if not (8 <= len(digits) <= 14):
        return ""
    core = digits.lstrip("0")
    if len(core) < 6:
        return ""
    return core


def extract_pure_upc(raw_name: str) -> str:
    """Return an 8–14 digit barcode if `raw_name` (after optional leading qty prefix) is a pure UPC/EAN.

    Args:
        raw_name: Raw item entry text (e.g. `"012345678905"`, `"2x 012345678905"`,
            `"2 012345678905"`, or `"0 12345 67890 5"`).

    Returns:
        Digit-only 8–14 character barcode string, or `""` if `raw_name` is a normal item name.
    """
    s = re.sub(r"\s+", " ", str(raw_name or "").strip())
    if not s:
        return ""
    # Disambiguate a leading quantity ("2 012345678905") from a space-grouped barcode ("0 12345 67890 5")
    m_lead_num = re.match(r"^(\d{1,2}) (\S.*)$", s)
    if m_lead_num and re.fullmatch(r"[\d\s-]+", s):
        rest_tokens = m_lead_num.group(2).strip()
        rest_digits = re.sub(r"[\s-]+", "", rest_tokens)
        if " " not in rest_tokens and re.fullmatch(r"\d{8,14}", rest_digits):
            return rest_digits
        all_digits = re.sub(r"[\s-]+", "", s)
        return all_digits if re.fullmatch(r"\d{8,14}", all_digits) else ""

    # Strip explicit quantity multipliers ("2x <upc>", "x2 <upc>", "2 <upc>") before validating digits
    candidate = s
    m_mult = re.match(r"^(\d+) ?[x×] (\S.*)$", candidate, re.IGNORECASE)
    if m_mult and m_mult.group(2).strip():
        candidate = m_mult.group(2).strip()
    else:
        m_xlead = re.match(r"^[x×] ?(\d+) (\S.*)$", candidate, re.IGNORECASE)
        if m_xlead and m_xlead.group(2).strip():
            candidate = m_xlead.group(2).strip()
        else:
            m_cnt = re.match(r"^(\d+) ([^\s%].*)$", candidate)
            if m_cnt:
                raw_num = int(m_cnt.group(1))
                rest = m_cnt.group(2).strip()
                if rest and 1 <= raw_num <= 99 and not rest.startswith(("%", "-", "/")):
                    candidate = rest

    digits = re.sub(r"[\s-]+", "", candidate)
    if re.fullmatch(r"\d{8,14}", digits):
        return digits
    return ""


def upc_variants(upc: str) -> list[str]:
    """Build deduplicated candidate barcode variants in priority order for upstream lookups.

    Args:
        upc: Raw 8–14 digit barcode string (non-digits stripped automatically).

    Returns:
        Ordered list of candidate UPC-A / EAN-13 / GTIN-14 / zero-stripped variants
        (including GS1 mod-10 check-digit completion for 11-digit scans), or `[]` if invalid.
    """
    digits = re.sub(r"\D+", "", str(upc or ""))
    if not (8 <= len(digits) <= 14):
        return []
    out: list[str] = []

    def _add(code: str) -> None:
        """Append a non-empty barcode variant while preserving priority order.

        Args:
            code: Candidate digit string to append if not already present.

        Returns:
            None.
        """
        if code and code not in out:
            out.append(code)

    _add(digits)
    n = len(digits)
    if n == 11:
        # 11-digit reads may be zero-stripped UPC-A/EAN-13 OR a UPC-A missing its trailing GS1 check digit
        _add("0" + digits)
        _add("00" + digits)
        # Compute GS1 mod-10 check digit (3 * odd-indexed + even-indexed positions, 1-based from left)
        odd_sum = sum(int(c) for c in digits[0::2])
        even_sum = sum(int(c) for c in digits[1::2])
        check_digit = (10 - ((3 * odd_sum + even_sum) % 10)) % 10
        completed = f"{digits}{check_digit}"
        _add(completed)
        _add("0" + completed)
        stripped = digits.lstrip("0")
        if len(stripped) >= 6:
            _add(stripped)
    elif n == 12:
        # Try EAN-13 zero-padded and leading-zero-stripped forms
        _add("0" + digits)
        stripped = digits.lstrip("0")
        if len(stripped) >= 6:
            _add(stripped)
    elif n == 13:
        # Strip leading zero to obtain UPC-A plus canonical stripped key
        if digits.startswith("0"):
            _add(digits[1:])
        stripped = digits.lstrip("0")
        if len(stripped) >= 6:
            _add(stripped)
    elif n == 14:
        # Unwrap GTIN-14 padding down to EAN-13 / UPC-A
        if digits.startswith("0"):
            _add(digits[1:])
        if digits.startswith("00"):
            _add(digits[2:])
        stripped = digits.lstrip("0")
        if len(stripped) >= 6:
            _add(stripped)
    return out


def match_merchant_store_id(merchant: Any, domain: Any = "") -> str:
    """Map an external retailer merchant name or domain string to a configured store ID.

    Args:
        merchant: Retailer display name from an offer payload (e.g. `"Walmart"`).
        domain: Optional offer domain string (e.g. `"walmart.com"`).

    Returns:
        Configured store slug from `MERCHANT_STORE_PATTERNS`, or `""` if unrecognized.
    """
    text = f" {str(merchant or '').lower()} {str(domain or '').lower()} "
    for store_id, tokens in MERCHANT_STORE_PATTERNS:
        if any(tok in text for tok in tokens):
            return store_id
    return ""


def save_image_bytes_sync(path: str, img_bytes: bytes) -> bool:
    """Persist downloaded shopping asset bytes to disk synchronously (for executor use).

    Args:
        path: Target filesystem path for the image asset (parent directories auto-created).
        img_bytes: Raw image bytes to write.

    Returns:
        `True` if written successfully, or `False` on any filesystem error.
    """
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as f:
            f.write(img_bytes)
        return True
    except Exception as err:
        _LOGGER.debug("Failed writing shopping asset %s: %s", path, err)
        return False


def parse_off_product(prod: dict[str, Any]) -> dict[str, Any]:
    """Extract normalized product metadata, ingredients, allergens, claims, and department from Open Food Facts.

    Args:
        prod: Raw Open Food Facts product dict from barcode or search API responses.

    Returns:
        Normalized product dict with keys `name`, `brand`, `qty`, `upc`, `department`,
        `department_path`, `ingredients`, `allergens`, `nutrient_claims`,
        `nutriscore_grade`, `image_remote`, and `image_url` (empty until cached locally).
    """
    name = str(prod.get("product_name_en") or prod.get("product_name") or "").strip()
    brand = str(prod.get("brands") or "").split(",")[0].strip()
    qty = str(prod.get("quantity") or "").strip()
    upc = re.sub(r"\D+", "", str(prod.get("code") or ""))
    if not (8 <= len(upc) <= 14):
        upc = ""
    ingredients = str(prod.get("ingredients_text_en") or prod.get("ingredients_text") or "").strip()

    # Combine structured OFF allergen tags with ingredient-statement allergen extraction
    raw_allergen_tags: list[str] = []
    if isinstance(prod.get("allergens_tags"), list):
        raw_allergen_tags.extend(str(t) for t in prod["allergens_tags"] if t)
    if prod.get("allergens_from_ingredients"):
        raw_allergen_tags.extend(parse_string_list_input(prod.get("allergens_from_ingredients")))
    allergens = extract_allergens(ingredients, existing=raw_allergen_tags)

    # Map OFF `labels_tags` through OFF_LABEL_MAP and regex fallback before merging with text claims
    mapped_labels: list[str] = []
    if isinstance(prod.get("labels_tags"), list):
        for tag in prod["labels_tags"]:
            t_low = str(tag or "").strip().lower()
            if not t_low:
                continue
            if t_low in OFF_LABEL_MAP:
                mapped_labels.append(OFF_LABEL_MAP[t_low])
            else:
                cleaned_tag = re.sub(r"^[a-z]{2}:", "", t_low).replace("-", " ")
                for canon, pat in CLAIM_PATTERNS:
                    if pat.search(cleaned_tag):
                        mapped_labels.append(canon)
    labels_text = str(prod.get("labels") or "")
    nutrient_claims = extract_nutrient_claims(
        f"{name} {labels_text} {ingredients}",
        existing=mapped_labels,
    )

    # Build department breadcrumb from structured OFF hierarchy, else comma-separated categories
    dept_segments: list[str] = []
    if isinstance(prod.get("categories_hierarchy"), list) and prod["categories_hierarchy"]:
        for seg in prod["categories_hierarchy"]:
            s = re.sub(r"^[a-z]{2}:", "", str(seg or "").strip(), flags=re.IGNORECASE)
            s = re.sub(r"[-_]+", " ", s).strip()
            if s:
                dept_segments.append(s.title())
    elif prod.get("categories"):
        for seg in str(prod.get("categories") or "").split(","):
            s = re.sub(r"^[a-z]{2}:", "", seg.strip(), flags=re.IGNORECASE).strip()
            if s:
                dept_segments.append(s)
    department, department_path = normalize_department("", dept_segments)

    nutriscore = str(prod.get("nutriscore_grade") or "").strip().lower()
    if nutriscore not in ("a", "b", "c", "d", "e"):
        nutriscore = ""

    img_remote = str(
        prod.get("image_front_small_url")
        or prod.get("image_front_url")
        or prod.get("image_url")
        or ""
    ).strip()

    return {
        "name": name,
        "brand": brand,
        "qty": qty,
        "upc": upc,
        "department": department,
        "department_path": department_path,
        "ingredients": ingredients,
        "allergens": allergens,
        "nutrient_claims": nutrient_claims,
        "nutriscore_grade": nutriscore,
        "image_remote": img_remote,
        "image_url": "",
    }


_parse_off_product = parse_off_product


def pick_best_off_search_product(products: Any) -> dict[str, Any] | None:
    """Select the richest Open Food Facts search candidate (preferring ingredients, labels, categories).

    Args:
        products: Raw `products` list from an Open Food Facts search response.

    Returns:
        Highest-completeness product dict, or `None` if `products` has no valid dict entries.
    """
    if not isinstance(products, list) or not products:
        return None
    valid_prods = [p for p in products if isinstance(p, dict)]
    if not valid_prods:
        return None
    # Prefer candidates containing ingredients first, then label tags, then category hierarchy
    valid_prods.sort(
        key=lambda p: (
            bool(p.get("ingredients_text_en") or p.get("ingredients_text")),
            bool(p.get("labels_tags")),
            bool(p.get("categories_hierarchy") or p.get("categories")),
        ),
        reverse=True,
    )
    return valid_prods[0]


def best_offer_price(
    store_prices: dict[str, dict[str, Any]],
    stores: list[str],
) -> tuple[float | None, str]:
    """Return the lowest positive price and source tag across preferred stores (or all offers).

    Args:
        store_prices: Mapping of store ID to offer dicts (`{"price": float, "source": str}`).
        stores: Ordered list of preferred store IDs to check before falling back to all offers.

    Returns:
        Two-tuple `(best_price, best_source)` where `best_price` is the lowest positive
        float (or `None`) and `best_source` is `"exact"` or `"est"`.
    """
    if not store_prices:
        return None, "est"
    preferred = [store_prices[s] for s in stores if s in store_prices and parse_float(store_prices[s].get("price"))]
    pool = preferred if preferred else list(store_prices.values())
    best_price: float | None = None
    best_src = "est"
    for entry in pool:
        p = parse_float(entry.get("price"))
        if p is None or p <= 0:
            continue
        if best_price is None or p < best_price:
            best_price = p
            best_src = "exact" if entry.get("source") == "exact" else "est"
    return best_price, best_src


_best_offer_price = best_offer_price


def parse_upcitemdb_item(item0: dict[str, Any], fallback_code: str = "") -> dict[str, Any] | None:
    """Normalize a single UPCitemdb item payload (including offers, prices, URLs, and claims).

    Args:
        item0: First matching item dict from a UPCitemdb API response.
        fallback_code: Queried barcode string used when `item0` omits `upc`/`ean`.

    Returns:
        Normalized item dict (`name`, `brand`, `stores`, `price`, `price_source`,
        `store_prices`, `store_urls`, `image_remote`, `upc`, `us_item_id`, `department`,
        `department_path`, `nutrient_claims`), or `None` if `title` is missing.
    """
    title = str(item0.get("title") or "").strip()
    if not title:
        return None
    brand = str(item0.get("brand") or "").strip()
    raw_cat = str(item0.get("category") or "").strip()
    department, department_path = normalize_department(raw_cat)

    # Pick the first valid product image URL from the UPCitemdb images list
    img_remote = ""
    raw_images = item0.get("images")
    if isinstance(raw_images, list):
        for img_cand in raw_images:
            cleaned_img = clean_image_url(img_cand)
            if cleaned_img:
                img_remote = cleaned_img
                break

    # Extract lowest offer price, product URL, and Walmart usItemId across known merchants
    store_prices: dict[str, dict[str, Any]] = {}
    store_urls: dict[str, str] = {}
    stores: list[str] = []
    us_item_id = ""
    raw_offers = item0.get("offers")
    if isinstance(raw_offers, list):
        for offer in raw_offers:
            if not isinstance(offer, dict):
                continue
            sid = match_merchant_store_id(offer.get("merchant"), offer.get("domain"))
            if not sid:
                continue
            offer_price = parse_float(offer.get("price"))
            if offer_price is not None and offer_price > 0:
                prev_sp = store_prices.get(sid)
                if prev_sp is None or offer_price < float(prev_sp["price"]):
                    store_prices[sid] = {"price": offer_price, "source": "est"}
                if sid not in stores:
                    stores.append(sid)
            raw_offer_link = str(offer.get("link") or "").strip()
            if sid == "walmart" and not us_item_id and raw_offer_link:
                wm_id = normalize_us_item_id("", raw_offer_link)
                if wm_id:
                    us_item_id = wm_id
            offer_link = clean_product_url(raw_offer_link)
            if offer_link and sid not in store_urls:
                store_urls[sid] = offer_link

    # Fall back to UPCitemdb's lowest_recorded_price when no matched store offer had a price
    lowest_price = parse_float(item0.get("lowest_recorded_price"))
    if lowest_price is not None and lowest_price <= 0:
        lowest_price = None
    eff_price, eff_src = best_offer_price(store_prices, stores)
    if eff_price is None and lowest_price is not None:
        eff_price = lowest_price
        eff_src = "est"

    resolved_upc = re.sub(r"\D+", "", str(item0.get("upc") or item0.get("ean") or fallback_code))[:14] or fallback_code
    claims = extract_nutrient_claims(f"{title} {brand} {department}")

    return {
        "name": title,
        "brand": brand,
        "stores": stores,
        "price": eff_price,
        "price_source": eff_src,
        "store_prices": store_prices,
        "store_urls": store_urls,
        "image_remote": img_remote,
        "upc": resolved_upc,
        "us_item_id": us_item_id,
        "department": department,
        "department_path": department_path,
        "nutrient_claims": claims,
    }


# ---------------------------------------------------------------------------
# Mealie Parsing, Normalization & Formatting Helpers
# ---------------------------------------------------------------------------

def normalize_mealie_host(raw_host: Any) -> str:
    """Ensure a Mealie host string has an HTTP(S) scheme and no trailing slash.

    Args:
        raw_host: Raw host or URL value (e.g. `"mealie.local:9925"` or `"http://host/"`).

    Returns:
        Normalized base URL string, or `""` when `raw_host` is blank.
    """
    h = str(raw_host or "").strip().rstrip("/")
    if not h:
        return ""
    if not h.startswith(("http://", "https://")):
        h = f"http://{h}"
    return h


def extract_mealie_error(status: int, body_text: str) -> str:
    """Format a concise HTTP error message from a Mealie API error response body.

    Args:
        status: HTTP status code returned by Mealie.
        body_text: Raw response body text (plain text or FastAPI/Mealie JSON error object).

    Returns:
        Formatted error string (`"Mealie HTTP <status>: <detail>"`, detail capped to 220 chars).
    """
    txt = str(body_text or "").strip()
    if txt:
        # Unwrap common FastAPI/Mealie JSON error shapes (`detail` str/dict/list, `message`, `error`)
        try:
            parsed = json.loads(txt)
            if isinstance(parsed, dict):
                detail = parsed.get("detail") or parsed.get("message") or parsed.get("error")
                if isinstance(detail, dict):
                    msg = detail.get("message") or detail.get("detail") or json.dumps(detail)
                    return f"Mealie HTTP {status}: {str(msg)[:220]}"
                if isinstance(detail, list) and detail:
                    first = detail[0]
                    if isinstance(first, dict):
                        msg = first.get("msg") or json.dumps(first)
                        return f"Mealie HTTP {status}: {str(msg)[:220]}"
                    return f"Mealie HTTP {status}: {str(first)[:220]}"
                if detail:
                    return f"Mealie HTTP {status}: {str(detail)[:220]}"
        except Exception:
            pass
        return f"Mealie HTTP {status}: {txt[:220]}"
    return f"Mealie HTTP {status}"


def mealie_image_url(recipe_id: Any, image_field: Any) -> str:
    """Build a Home Hub proxy URL for a Mealie recipe thumbnail when an image is present.

    Args:
        recipe_id: Mealie recipe UUID string.
        image_field: Raw `image` field from the Mealie recipe object.

    Returns:
        Relative `/api/home_hub/status?action=shopping_hub&cmd=mealie_image&recipe_id=...`
        URL, or `""` if the recipe has no image.
    """
    rid = str(recipe_id or "").strip()
    if not rid:
        return ""
    img_str = str(image_field or "").strip()
    if not img_str or img_str.lower() in ("none", "null", "false", "no image"):
        return ""
    return f"/api/home_hub/status?action=shopping_hub&cmd=mealie_image&recipe_id={url_quote(rid, safe='')}"


def mealie_names_list(raw: Any) -> list[str]:
    """Extract deduplicated tag/category names from a Mealie list field.

    Args:
        raw: List of Mealie tag/category dicts (`{"name", "slug"}`) or plain strings.

    Returns:
        Order-preserving deduplicated list of non-empty names.
    """
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for entry in raw:
        if isinstance(entry, dict):
            n = str(entry.get("name") or entry.get("slug") or "").strip()
        else:
            n = str(entry or "").strip()
        if n and n not in out:
            out.append(n)
    return out


def extract_mealie_total(payload: Any) -> int:
    """Extract the total record count from a paginated or flat Mealie API response.

    Args:
        payload: Parsed Mealie API JSON response (`{"total": int, "items": list}` or `list`).

    Returns:
        Non-negative integer count of total matching records (or `0` if unrecognized).
    """
    if isinstance(payload, dict):
        t = payload.get("total")
        if isinstance(t, int):
            return max(0, t)
        items = payload.get("items")
        if isinstance(items, list):
            return len(items)
    elif isinstance(payload, list):
        return len(payload)
    return 0


def extract_mealie_items(payload: Any) -> list[dict[str, Any]]:
    """Extract dict item records from a Mealie API list or paginated envelope.

    Args:
        payload: Parsed Mealie API JSON response (`{"items": [...]}` or `[...]`).

    Returns:
        List containing only `dict` elements from the payload, or `[]`.
    """
    if isinstance(payload, dict) and isinstance(payload.get("items"), list):
        return [x for x in payload["items"] if isinstance(x, dict)]
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    return []


def extract_mealie_slug(payload: Any) -> str:
    """Extract a recipe slug from a Mealie create/import API response.

    Args:
        payload: Parsed response from Mealie (either a quoted slug string or a recipe dict).

    Returns:
        Stripped recipe slug string, or `""` if missing.
    """
    if isinstance(payload, str):
        return payload.strip().strip('"')
    if isinstance(payload, dict):
        return str(payload.get("slug") or "").strip()
    return ""


def parse_iso_date_str(val: Any) -> date | None:
    """Parse a leading `YYYY-MM-DD` prefix into a `datetime.date` object, or `None` if invalid.

    Args:
        val: ISO date/datetime string or arbitrary value.

    Returns:
        Parsed `date` object, or `None` if blank or malformed.
    """
    s = str(val or "").strip()[:10]
    if not s:
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def normalize_recipe_summary(r: dict[str, Any]) -> dict[str, Any]:
    """Normalize a Mealie recipe summary object for Shopping Hub UI consumption.

    Args:
        r: Raw Mealie recipe summary dict.

    Returns:
        Normalized recipe dict with keys `id`, `slug`, `name`, `description`, `rating`,
        `totalTime`, `prepTime`, `cookTime`, `recipeServings`, `tags`, `categories`,
        and `image_url`.
    """
    rid = str(r.get("id") or "").strip()
    slug = str(r.get("slug") or "").strip()
    # Prefer numeric recipeServings, falling back to the first number found in recipeYield text
    servings = r.get("recipeServings")
    if isinstance(servings, (int, float)) and servings > 0:
        servings_out: int | float | None = (
            int(servings) if float(servings).is_integer() else round(float(servings), 1)
        )
    else:
        servings_out = None
        ry = str(r.get("recipeYield") or "").strip()
        m_y = re.search(r"(\d+(?:\.\d+)?)", ry)
        if m_y:
            try:
                v = float(m_y.group(1))
                if v > 0:
                    servings_out = int(v) if v.is_integer() else round(v, 1)
            except ValueError:
                pass

    def _fmt_time(str_val: Any, secs_val: Any) -> str:
        """Format a Mealie duration preferring positive seconds over raw display text.

        Args:
            str_val: Fallback pre-formatted duration string (e.g. `"30 min"`).
            secs_val: Optional duration in seconds (booleans ignored).

        Returns:
            Human-readable duration string (`"45 min"`, `"1h 30m"`, `"2h"`, or fallback text).
        """
        if secs_val is not None and not isinstance(secs_val, bool):
            try:
                secs = float(secs_val)
                if secs > 0:
                    mins = max(1, int(round(secs / 60.0)))
                    if mins < 60:
                        return f"{mins} min"
                    hrs, rem = divmod(mins, 60)
                    return f"{hrs}h {rem}m" if rem else f"{hrs}h"
            except (TypeError, ValueError):
                pass
        return str(str_val or "").strip()

    return {
        "id": rid,
        "slug": slug,
        "name": str(r.get("name") or slug or "Untitled Recipe").strip(),
        "description": str(r.get("description") or "").strip(),
        "rating": r.get("rating"),
        "totalTime": _fmt_time(r.get("totalTime"), r.get("totalTimeSeconds")),
        "prepTime": _fmt_time(r.get("prepTime"), r.get("prepTimeSeconds")),
        "cookTime": _fmt_time(
            r.get("cookTime") or r.get("performTime"),
            r.get("performTimeSeconds") if r.get("performTimeSeconds") is not None else r.get("cookTimeSeconds"),
        ),
        "recipeServings": servings_out,
        "tags": mealie_names_list(r.get("tags")),
        "categories": mealie_names_list(r.get("recipeCategory") or r.get("categories")),
        "image_url": mealie_image_url(rid, r.get("image")),
    }


def format_mealie_recipe_ingredients(ingredients: Any) -> list[dict[str, Any]]:
    """Convert raw ingredient strings/dicts into Mealie v3 `recipeIngredient` payloads.

    Args:
        ingredients: List of ingredient strings/dicts (`{"qty", "name"|"display"|"note"}`),
            JSON array string, or newline-delimited text.

    Returns:
        List of Mealie v3 ingredient payload dicts with fresh UUID `referenceId` values.
    """
    ing_raw = ingredients
    if isinstance(ing_raw, str):
        s_ing = ing_raw.strip()
        if s_ing.startswith("["):
            try:
                ing_raw = json.loads(s_ing)
            except Exception:
                ing_raw = [ln.strip() for ln in s_ing.splitlines() if ln.strip()]
        else:
            ing_raw = [ln.strip() for ln in s_ing.splitlines() if ln.strip()]
    if not isinstance(ing_raw, list):
        ing_raw = []

    formatted: list[dict[str, Any]] = []
    for item in ing_raw:
        if isinstance(item, dict):
            iqty = str(item.get("qty") or "").strip()
            iname = str(item.get("name") or item.get("display") or item.get("note") or "").strip()
            if not iname:
                continue
            # Avoid duplicating qty prefix if the display name already starts with it
            if iqty and not iname.lower().startswith(iqty.lower()):
                line = f"{iqty} {iname}".strip()
            else:
                line = iname
        else:
            line = str(item or "").strip()
        if not line:
            continue
        formatted.append({
            "quantity": None,
            "unit": None,
            "food": None,
            "note": line,
            "display": line,
            "title": "",
            "originalText": line,
            "referenceId": str(uuid.uuid4()),
        })
    return formatted


def format_mealie_recipe_instructions(instructions: Any) -> list[dict[str, Any]]:
    """Convert raw instruction strings/dicts into Mealie v3 `recipeInstructions` payloads.

    Args:
        instructions: List of step strings/dicts (`{"text"}`), JSON array string, or
            newline-delimited text.

    Returns:
        List of Mealie v3 instruction step dicts with fresh UUID `id` values.
    """
    inst_raw = instructions
    if isinstance(inst_raw, str):
        s_inst = inst_raw.strip()
        if s_inst.startswith("["):
            try:
                inst_raw = json.loads(s_inst)
            except Exception:
                inst_raw = [ln.strip() for ln in s_inst.splitlines() if ln.strip()]
        else:
            inst_raw = [ln.strip() for ln in s_inst.splitlines() if ln.strip()]
    if not isinstance(inst_raw, list):
        inst_raw = []

    formatted: list[dict[str, Any]] = []
    for step in inst_raw:
        txt = str(step.get("text") or "").strip() if isinstance(step, dict) else str(step or "").strip()
        if txt:
            formatted.append({
                "id": str(uuid.uuid4()),
                "title": "",
                "text": txt,
                "ingredientReferences": [],
            })
    return formatted


def group_mealplan_days(
    raw_entries: list[dict[str, Any]],
    start_d: date,
    end_d: date,
    today: date,
) -> tuple[list[dict[str, Any]], int]:
    """Normalize raw Mealie mealplan entries and group them into ordered daily buckets.

    Args:
        raw_entries: Raw Mealie mealplan entry dicts.
        start_d: Inclusive start date of the returned calendar window.
        end_d: Inclusive end date of the returned calendar window.
        today: Current local date used to flag `is_today` on each day bucket.

    Returns:
        Two-tuple `(days, total_entries)` where `days` is an inclusive date-ordered list
        of day buckets (`date`, `weekday`, `label`, `is_today`, `entries` sorted by
        `MEALIE_SLOT_ORDER`) and `total_entries` is the count of entries within `[start_d, end_d]`.
    """
    by_date: dict[str, list[dict[str, Any]]] = {}
    for e in raw_entries:
        e_date = str(e.get("date") or "").strip()[:10]
        if not e_date:
            continue
        # Extract lightweight recipe summary if the mealplan entry links to a Mealie recipe
        rec_raw = e.get("recipe")
        rec_obj: dict[str, Any] | None = None
        if isinstance(rec_raw, dict) and (rec_raw.get("id") or rec_raw.get("slug")):
            rid = str(rec_raw.get("id") or "").strip()
            rec_obj = {
                "id": rid,
                "slug": str(rec_raw.get("slug") or "").strip(),
                "name": str(rec_raw.get("name") or "").strip(),
                "image_url": mealie_image_url(rid, rec_raw.get("image")),
            }
        entry_type = str(e.get("entryType") or "dinner").strip().lower()
        if entry_type not in VALID_MEALIE_SLOTS:
            entry_type = "dinner"
        norm_entry = {
            "id": e.get("id"),
            "date": e_date,
            "entryType": entry_type,
            "title": str(e.get("title") or "").strip(),
            "text": str(e.get("text") or "").strip(),
            "recipeId": str(e.get("recipeId") or (rec_obj["id"] if rec_obj else "") or "").strip(),
            "recipe": rec_obj,
        }
        by_date.setdefault(e_date, []).append(norm_entry)

    # Emit one day bucket per calendar day in [start_d, end_d], even for empty days
    days: list[dict[str, Any]] = []
    total_entries = 0
    cur = start_d
    while cur <= end_d:
        iso = cur.isoformat()
        day_entries = sorted(
            by_date.get(iso, []),
            key=lambda x: (MEALIE_SLOT_ORDER.get(x["entryType"], 9), str(x.get("title") or "")),
        )
        total_entries += len(day_entries)
        days.append({
            "date": iso,
            "weekday": cur.strftime("%a"),
            "label": f"{cur.strftime('%a')}, {cur.strftime('%b')} {cur.day}",
            "is_today": cur == today,
            "entries": day_entries,
        })
        cur += timedelta(days=1)
    return days, total_entries


# ---------------------------------------------------------------------------
# Gemini Prompt & JSON Response Helpers
# ---------------------------------------------------------------------------

def strip_json_fences(text: str) -> str:
    """Strip surrounding Markdown code fences (`` ```json ... ``` ``) from model text.

    Args:
        text: Raw response string returned by a language model.

    Returns:
        Trimmed string with any leading/trailing triple-backtick fence removed.
    """
    s = str(text or "").strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", s)
        if s.endswith("```"):
            s = s[:-3]
    return s.strip()


def extract_gemini_json(text: str) -> Any:
    """Extract and parse a JSON object or array from Gemini response text.

    Args:
        text: Raw model output, optionally wrapped in Markdown fences or surrounding prose.

    Returns:
        Parsed JSON value (`dict`, `list`, etc.). Raises `ValueError` on empty text or
        `json.JSONDecodeError` if no valid JSON container can be recovered.
    """
    cleaned = strip_json_fences(text)
    if not cleaned:
        raise ValueError("Gemini returned empty text")
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        # Recover embedded JSON when the model wraps output in prose; try the earliest '{' or '[' container first
        obj_start = cleaned.find("{")
        arr_start = cleaned.find("[")
        candidates: list[tuple[int, str, str]] = []
        if obj_start != -1:
            candidates.append((obj_start, "{", "}"))
        if arr_start != -1:
            candidates.append((arr_start, "[", "]"))
        candidates.sort(key=lambda item: item[0])
        for start_idx, _, end_ch in candidates:
            end_idx = cleaned.rfind(end_ch)
            if end_idx > start_idx:
                try:
                    return json.loads(cleaned[start_idx : end_idx + 1])
                except json.JSONDecodeError:
                    continue
        raise


def build_gemini_content_parts(
    prompt: str,
    *,
    image_b64: str = "",
    mime_type: str = "image/jpeg",
    extra_parts: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Build Gemini API `contents[0].parts` list from text, optional base64 image, and extra parts.

    Args:
        prompt: Text prompt string (omitted if empty).
        image_b64: Optional raw base64 image or `data:image/...;base64,...` data URI.
        mime_type: Fallback MIME type when `image_b64` has no data URI header
            (`"image/jpg"` is normalized to `"image/jpeg"`).
        extra_parts: Optional additional pre-formatted Gemini part dicts to append.

    Returns:
        Ordered list of Gemini `Part` dicts (`{"text": ...}`, `{"inline_data": ...}`, etc.).
    """
    parts: list[dict[str, Any]] = []
    if prompt:
        parts.append({"text": str(prompt)})
    raw_b64 = str(image_b64 or "").strip()
    if raw_b64:
        eff_mime = str(mime_type or "image/jpeg").strip().lower() or "image/jpeg"
        # Strip optional browser data: URI header and normalize non-standard image/jpg for Gemini REST API
        m_data = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", raw_b64, re.DOTALL)
        if m_data:
            eff_mime = m_data.group(1).lower()
            clean_b64 = re.sub(r"\s+", "", m_data.group(2))
        else:
            clean_b64 = re.sub(r"\s+", "", raw_b64)
        if eff_mime == "image/jpg":
            eff_mime = "image/jpeg"
        if clean_b64:
            parts.append({"inline_data": {"mime_type": eff_mime, "data": clean_b64}})
    if extra_parts:
        for p in extra_parts:
            if isinstance(p, dict):
                parts.append(p)
    return parts


_build_content_parts = build_gemini_content_parts


# ---------------------------------------------------------------------------
# Product Catalog Filtering & Sorting
# ---------------------------------------------------------------------------


def _catalog_row_price(row: dict[str, Any], store: str = "") -> float | None:
    """Resolve effective numeric unit price for sorting/filtering a catalog entry.

    Args:
        row: Catalog history item dict containing optional `store_prices` and `price`.
        store: Optional active store filter slug (ignored when empty, `"all"`, or `"any"`).

    Returns:
        Positive float rounded to 2 decimal places following precedence: active store
        price -> item's base price -> lowest positive offer across all stores, or `None`.
    """
    sp = row.get("store_prices")
    # 1. Prefer exact offer for the actively filtered store
    if store and store not in ("all", "any") and isinstance(sp, dict):
        entry = sp.get(store)
        raw = entry.get("price") if isinstance(entry, dict) else entry
        try:
            p = float(raw)
            if p > 0:
                return round(p, 2)
        except (TypeError, ValueError):
            pass
    # 2. Fall back to the item's top-level base price
    try:
        base = float(row.get("price"))
        if base > 0:
            return round(base, 2)
    except (TypeError, ValueError):
        pass
    # 3. Finally scan all store offers for the lowest positive price
    if isinstance(sp, dict):
        best: float | None = None
        for val in sp.values():
            raw = val.get("price") if isinstance(val, dict) else val
            try:
                p = float(raw)
                if p > 0 and (best is None or p < best):
                    best = round(p, 2)
            except (TypeError, ValueError):
                continue
        if best is not None:
            return best
    return None


def filter_and_sort_catalog(
    history_map: dict[str, Any],
    *,
    q: str = "",
    aisle: str = "",
    store: str = "",
    claim: str = "",
    staples_only: bool = False,
    priced_only: bool = False,
    sort: str = "popular",
    store_names: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Build, filter, and sort the full uncapped product catalog from history storage.

    Args:
        history_map: Mapping of normalized item keys to catalog/history item dicts.
        q: Optional whitespace-tokenized search query matched across name, brand, UPC,
            Walmart ID, aisle, department, claims, stores, ingredients, and allergens.
        aisle: Optional aisle slug filter (`""` or `"all"` disables filtering).
        store: Optional store slug filter (`"any"` matches unassigned items with no stores).
        claim: Optional exact case-insensitive dietary claim filter.
        staples_only: When `True`, keep only rows marked `is_staple`.
        priced_only: When `True`, keep only rows with a positive effective price.
        sort: Ordering mode (`"popular"`, `"recent"`, `"name"`, `"price_asc"`, `"price_desc"`).
        store_names: Optional store ID -> display label map included in search haystacks.

    Returns:
        Two-tuple `(filtered_rows, total_count)` where `filtered_rows` are shallow copies
        with `"key"` injected and `total_count` is the total valid catalog size pre-filter.
    """
    if not isinstance(history_map, dict):
        return [], 0

    all_rows: list[dict[str, Any]] = []
    for k, h in history_map.items():
        if not isinstance(h, dict):
            continue
        row = dict(h)
        row["key"] = str(k)
        all_rows.append(row)

    total_count = len(all_rows)
    aisle_f = str(aisle or "").strip().lower()
    if aisle_f == "all":
        aisle_f = ""
    store_f = str(store or "").strip().lower()
    if store_f == "all":
        store_f = ""
    claim_f = str(claim or "").strip().lower()
    q_tokens = [tok for tok in str(q or "").strip().lower().split() if tok]
    s_names = store_names or {}

    filtered: list[tuple[int, dict[str, Any]]] = []
    q_full = " ".join(q_tokens)
    for row in all_rows:
        # Apply structural facet filters (staple, aisle, store, claim, priced)
        if staples_only and not row.get("is_staple"):
            continue
        row_aisle = str(row.get("aisle") or "other").strip().lower() or "other"
        if aisle_f and row_aisle != aisle_f:
            continue

        row_stores = [str(s).strip().lower() for s in (row.get("stores") or []) if str(s).strip()]
        row_sp = row.get("store_prices") if isinstance(row.get("store_prices"), dict) else {}
        if store_f:
            if store_f == "any":
                if row_stores:
                    continue
            else:
                if store_f not in row_stores and store_f not in row_sp:
                    continue

        row_claims = [str(c).strip() for c in (row.get("nutrient_claims") or []) if str(c).strip()]
        if claim_f and not any(c.lower() == claim_f for c in row_claims):
            continue

        eff_price = _catalog_row_price(row, store_f)
        if priced_only and (eff_price is None or eff_price <= 0):
            continue

        # Multi-tier full-text search across progressively broader metadata haystacks
        match_tier = 0
        if q_tokens:
            name_low = str(row.get("name") or "").lower()
            brand_low = str(row.get("brand") or "").lower()
            upc_low = str(row.get("upc") or "").lower()
            us_id_low = str(row.get("us_item_id") or "").lower()
            primary_hay = f"{name_low} {brand_low} {upc_low} {us_id_low}"
            store_labels = " ".join(
                f"{sid} {s_names.get(sid, '')}"
                for sid in set(row_stores) | set(str(x).lower() for x in row_sp.keys())
            ).lower()
            meta_hay = " ".join(
                [
                    primary_hay,
                    row_aisle,
                    str(row.get("department") or "").lower(),
                    " ".join(row_claims).lower(),
                    store_labels,
                ]
            )
            full_hay = " ".join(
                [
                    meta_hay,
                    str(row.get("ingredients") or "").lower(),
                    " ".join(str(a) for a in (row.get("allergens") or [])).lower(),
                ]
            )
            if not all(tok in full_hay for tok in q_tokens):
                continue
            # Rank search hits into 5 relevance tiers (0: exact/prefix name .. 4: ingredients/allergens only)
            if name_low == q_full or name_low.startswith(q_full):
                match_tier = 0
            elif all(tok in name_low for tok in q_tokens):
                match_tier = 1
            elif all(tok in primary_hay for tok in q_tokens):
                match_tier = 2
            elif all(tok in meta_hay for tok in q_tokens):
                match_tier = 3
            else:
                match_tier = 4

        filtered.append((match_tier, row))

    # Apply requested sort ordering (preserving search relevance tier on popular/recent sorts)
    sort_key = str(sort or "popular").strip().lower()
    if sort_key == "recent":
        filtered.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                -int(pair[1].get("last_used") or 0),
                -int(pair[1].get("count") or 0),
                str(pair[1].get("name") or "").lower(),
            )
        )
    elif sort_key == "name":
        filtered.sort(key=lambda pair: str(pair[1].get("name") or "").lower())
    elif sort_key == "price_asc":
        # Push unpriced items (price <= 0 / None) to the bottom regardless of sort direction
        filtered.sort(
            key=lambda pair: (
                0 if (_catalog_row_price(pair[1], store_f) or 0) > 0 else 1,
                _catalog_row_price(pair[1], store_f) or 999999.0,
                str(pair[1].get("name") or "").lower(),
            )
        )
    elif sort_key == "price_desc":
        filtered.sort(
            key=lambda pair: (
                0 if (_catalog_row_price(pair[1], store_f) or 0) > 0 else 1,
                -(_catalog_row_price(pair[1], store_f) or 0.0),
                str(pair[1].get("name") or "").lower(),
            )
        )
    else:
        filtered.sort(
            key=lambda pair: (
                pair[0] if q_tokens else 0,
                -int(pair[1].get("count") or 0),
                -int(pair[1].get("last_used") or 0),
                str(pair[1].get("name") or "").lower(),
            )
        )

    return [pair[1] for pair in filtered], total_count


# ---------------------------------------------------------------------------
# Kids Request Mobile Notification Helpers
# ---------------------------------------------------------------------------

KID_REQUEST_NOTIFY_GROUP = "shopping-kid-requests"
KID_REQUEST_ACTION_APPROVE_PREFIX = "SHOP_APPROVE_KID:"
KID_REQUEST_ACTION_DISMISS_PREFIX = "SHOP_DISMISS_KID:"


def kid_request_notification_tag(req_id: Any) -> str:
    """Return a deterministic iOS/Android notification tag for a kid shopping request.

    Args:
        req_id: Kid request identifier (non-alphanumeric characters stripped).

    Returns:
        Tag string `"shopping-kid-req-<clean_id>"` (or `"shopping-kid-req"` if empty),
        used to update or clear the exact mobile notification when acted upon.
    """
    clean_id = re.sub(r"[^a-zA-Z0-9_-]+", "", str(req_id or "").strip())
    return f"shopping-kid-req-{clean_id}" if clean_id else "shopping-kid-req"


def build_kid_request_notification(
    req: dict[str, Any],
    *,
    pending_count: int = 1,
) -> dict[str, Any]:
    """Build the Home Assistant `mobile_app` actionable notification payload for a kid shopping request.

    Args:
        req: Kid request dict with keys `id`, `name`, optional `qty`, `note`, and `requested_by`.
        pending_count: Total pending kid requests (appended to message when `> 1`).

    Returns:
        Notification service payload dict with keys `title`, `message`, and `data`
        (including deep-link URL, group/tag, push sound, and Approve/Dismiss action buttons
        when `req["id"]` is present).
    """
    req_id = str(req.get("id") or "").strip()
    name = re.sub(r"\s+", " ", str(req.get("name") or "").strip()) or "an item"
    qty = str(req.get("qty") or "1").strip()
    note = re.sub(r"\s+", " ", str(req.get("note") or "").strip())
    requested_by = re.sub(r"\s+", " ", str(req.get("requested_by") or "").strip()) or "Kids"

    item_label = f"{qty}× {name}" if qty and qty != "1" else name
    message = f"{requested_by} asked for {item_label}"
    if note:
        message = f'{message} — "{note}"'
    if pending_count > 1:
        message = f"{message} ({pending_count} pending)"

    data: dict[str, Any] = {
        "url": "/dashboard-shopping",
        "clickAction": "/dashboard-shopping",
        "group": KID_REQUEST_NOTIFY_GROUP,
        "tag": kid_request_notification_tag(req_id),
        "push": {"sound": "default"},
    }
    # Attach inline Approve / Dismiss mobile notification buttons when request ID is known
    if req_id:
        data["actions"] = [
            {
                "action": f"{KID_REQUEST_ACTION_APPROVE_PREFIX}{req_id}",
                "title": "✅ Add to List",
                "icon": "sfsymbols:checkmark.circle.fill",
            },
            {
                "action": f"{KID_REQUEST_ACTION_DISMISS_PREFIX}{req_id}",
                "title": "✖️ Dismiss",
                "icon": "sfsymbols:xmark.circle.fill",
            },
        ]

    return {
        "title": f"🛒 Shopping Request from {requested_by}",
        "message": message,
        "data": data,
    }


def parse_kid_request_notification_action(raw_action: Any) -> tuple[str, str] | None:
    """Parse an iOS/Android actionable notification action ID into `('approve_kid'|'dismiss_kid', req_id)`.

    Args:
        raw_action: Action identifier string from a `mobile_app_notification_action` event.

    Returns:
        Two-tuple `(command, req_id)` when `raw_action` matches one of the kid-request
        prefixes and carries a non-empty ID, or `None` otherwise.
    """
    act = str(raw_action or "").strip()
    if not act:
        return None
    upper = act.upper()
    if upper.startswith(KID_REQUEST_ACTION_APPROVE_PREFIX):
        req_id = act[len(KID_REQUEST_ACTION_APPROVE_PREFIX):].strip()
        return ("approve_kid", req_id) if req_id else None
    if upper.startswith(KID_REQUEST_ACTION_DISMISS_PREFIX):
        req_id = act[len(KID_REQUEST_ACTION_DISMISS_PREFIX):].strip()
        return ("dismiss_kid", req_id) if req_id else None
    return None


# ---------------------------------------------------------------------------
# Catalog-Driven Kids Quick Request Picks
# ---------------------------------------------------------------------------

KID_QUICK_CATEGORIES: tuple[dict[str, str], ...] = (
    {"id": "snacks", "label": "Snacks & Lunch", "emoji": "🥨"},
    {"id": "fruit", "label": "Fruit & Veggies", "emoji": "🍓"},
    {"id": "treats", "label": "Frozen & Treats", "emoji": "🍨"},
    {"id": "breakfast", "label": "Breakfast & Yogurt", "emoji": "🥞"},
    {"id": "drinks", "label": "Drinks", "emoji": "🧃"},
)

_KID_EXCLUDED_AISLES: set[str] = {"household", "personal", "other"}

_KID_EXCLUDE_RE = re.compile(
    r"\b(?:"
    r"coffee|espresso|creamer|cappuccino|macchiato|latte|alani|caffeine|energy drink|red bull|monster|"
    r"seltzer|sparkling water|sparkling ice|purified drinking water|spring water|bottled water|"
    r"beer|wine|vodka|whiskey|hard cider|kombucha|tea bags|herbal tea|iced tea|snapple|"
    r"jalape\w*|habanero|spicy|hot and spicy|buffalo|chili|hot sauce|sriracha|"
    r"spam|tuna|salmon|shrimp|tilapia|ground beef|beef chuck|chicken breast|pork|steak|roast|bacon|sausage|meatballs|"
    r"butter|margarine|half\s*(?:and|&)\s*half|heavy cream|sour cream|cream cheese|shredded cheese|shredded blend|eggs?|"
    r"whole milk|2%\s*reduced\s*fat\s*milk|organic milk|"
    r"lettuce|romaine|salad|onion|potatoes|mashed potatoes|garlic|bell pepper|fajita|broccoli|green beans|sweet peas|corn|"
    r"black beans|kidney beans|chili beans|diced tomatoes|crushed tomatoes|tomato paste|pasta sauce|marinara|"
    r"seasoning|spices|poultry|broth|soup|penne|spaghetti|elbows|lasagna|pad thai|alfredo|rigatoni|cauliflower|"
    r"tortillas?|taco shells?|crescent rolls?|sourdough|wheat bread|\bbread\b|olive oil|vegetable oil|vinegar|flour|honey\b(?!.*uncrustables)|"
    r"hallmark|greeting card|birthday card|halloween|holiday cane|stocking|plunger|detergent|bleach|tissues?|toilet paper|paper towels?|"
    r"hydration multiplier|liquid i\.v\.|mouthwash|cough drops?|antacid|tums|tylenol|bandages?|dog treats?|"
    r"chunky salsa|medium salsa|mild salsa|whipped topping"
    r")\b",
    re.IGNORECASE,
)

# Order matters: check specific multi-word food types before generic fruit words
# (so "Blueberry Waffles" -> breakfast, "Raspberry Ice Cream" -> treats, "Apple Crisps" -> snacks)
_KID_CATEGORY_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "treats",
        re.compile(
            r"\b(?:"
            r"italian ice|ice cream|sherbet|popsicles?|fruit bars?|ice pops?|gelato|sorbet|"
            r"frozen pizza|pizza rolls?|pizza snack rolls?|red baron|tombstone|digiorno|totino|"
            r"texas toast|filled sandwiches?|rice pudding|pudding|jello|brownies?|cupcakes?|donuts?"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "breakfast",
        re.compile(
            r"\b(?:"
            r"pancakes?|waffles?|eggo|cereal|chex|cheerios|mini muffins?|little bites|muffins?|"
            r"yogurt|chobani|gogurt|oatmeal(?!\s+cookies?)|pop[- ]?tarts?|french toast|bagels?|granola(?!\s+bars?)"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "drinks",
        re.compile(
            r"\b(?:"
            r"juice box\w*|capri sun|country time|gatorade|powerade|bodyarmor|honest kids|"
            r"lemonade|fruit punch|chocolate milk|apple juice|orange juice|almond milk|"
            r"smoothie|hot chocolate|cocoa"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "snacks",
        re.compile(
            r"\b(?:"
            r"fruit crisps?|apple crisps?|lunchmakers?|lunchables?|uncrustables?|snack(?:ing)? (?:pack|plate|bar|mix|sticks?)|"
            r"goldfish|fruit snacks?|cheez[- ]?it|crackers?|cookies?|chips ahoy|oreos?|granola bars?|"
            r"cheese ?balls?|cheeseball|cheese sticks?|cheese snack|string cheese|pepperoni(?:\s+(?:slices|and cheese))?|"
            r"pretzels?|popcorn|rice cakes?|veggie straws?|cheetos|doritos|potato chips|tortilla chips|"
            r"applesauce|squeeze pouch|gogosqueez|mac\s*(?:&|and)\s*cheese|candy|chocolate|gummies|"
            r"slim jim|jerky|trail mix|animal crackers|teddy grahams|puffs"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "fruit",
        re.compile(
            r"\b(?:"
            r"strawberr\w*|blueberr\w*|raspberr\w*|blackberr\w*|bananas?|apples?(?!\s*(?:spice|cinnamon|crisp|sauce))|"
            r"grapes?|oranges?|clementines?|tangerines?|watermelon|cantaloupe|melon|pineapple|mango|peaches?|pears?|"
            r"cherries|kiwi|fruit tray|fruit cocktail|mini cucumbers?|baby(?: peeled)? carrots?|berries"
            r")\b",
            re.IGNORECASE,
        ),
    ),
)

_KID_EMOJI_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("🍕", re.compile(r"\bpizza", re.IGNORECASE)),
    ("🌮", re.compile(r"\bnachos?", re.IGNORECASE)),
    ("🥞", re.compile(r"\bpancake", re.IGNORECASE)),
    ("🧇", re.compile(r"\bwaffle", re.IGNORECASE)),
    ("🥣", re.compile(r"\b(?:cereal|chex|cheerios|oatmeal(?!\s+cookie))", re.IGNORECASE)),
    ("🧁", re.compile(r"\b(?:muffin|cupcake|little bites)", re.IGNORECASE)),
    ("🍪", re.compile(r"\b(?:cookie|chips ahoy|oreo)", re.IGNORECASE)),
    ("🍋", re.compile(r"\b(?:italian ice|lemonade|country time)", re.IGNORECASE)),
    ("🍨", re.compile(r"\b(?:ice cream|sherbet|gelato|sorbet|fruit bars?|popsicle|pudding)", re.IGNORECASE)),
    ("🍦", re.compile(r"\b(?:yogurt|chobani|gogurt)", re.IGNORECASE)),
    ("🥪", re.compile(r"\b(?:uncrustables?|sandwich|lunchmakers?|lunchables?)", re.IGNORECASE)),
    ("🧀", re.compile(r"\b(?:goldfish|cheese|cheetos|mac\s*(?:&|and)\s*cheese)", re.IGNORECASE)),
    ("🥨", re.compile(r"\bpretzel", re.IGNORECASE)),
    ("🍿", re.compile(r"\bpopcorn", re.IGNORECASE)),
    ("🍬", re.compile(r"\b(?:fruit snacks?|gumm)", re.IGNORECASE)),
    ("🍫", re.compile(r"\b(?:chocolate|hershey|candy|granola bar)", re.IGNORECASE)),
    ("🧃", re.compile(r"\b(?:juice|capri sun|gatorade|drink|pouch)", re.IGNORECASE)),
    ("🥛", re.compile(r"\bmilk", re.IGNORECASE)),
    ("🍓", re.compile(r"\bstrawberr", re.IGNORECASE)),
    ("🫐", re.compile(r"\bblueberr", re.IGNORECASE)),
    ("🍌", re.compile(r"\bbanana", re.IGNORECASE)),
    ("🍎", re.compile(r"\bapple", re.IGNORECASE)),
    ("🍇", re.compile(r"\bgrape", re.IGNORECASE)),
    ("🍊", re.compile(r"\b(?:orange|clementine|tangerine)", re.IGNORECASE)),
    ("🍉", re.compile(r"\bwatermelon", re.IGNORECASE)),
    ("🥒", re.compile(r"\bcucumber", re.IGNORECASE)),
    ("🥕", re.compile(r"\bcarrot", re.IGNORECASE)),
    ("🍟", re.compile(r"\b(?:chips|crisps|straws|rice cakes?|crackers?)", re.IGNORECASE)),
)

# Only strip generic store/private-label prefixes — preserve iconic kid brands (Goldfish, Eggo, Gatorade, etc.)
_STORE_BRAND_PREFIX_RE = re.compile(
    r"^(?:\(\d+\s*pack\)\s*)?(?:great value|marketside|freshness guaranteed|fresh|armour|"
    r"de wafelbakkers|new york bakery|lindy['’]s homemade|taylor farms|hillshire snacking|"
    r"smucker['’]s|stouffer['’]s|sensible portions|good thins|pepperidge farm|utz|"
    r"almond breeze|cape cod|tostitos|on the border)\b[,:\s-]*",
    re.IGNORECASE,
)

_INLINE_FLUFF_RE = re.compile(
    r"\b(?:ready[- ]to[- ]eat|ready to drink|thirst quencher electrolyte sports drink,?\s*|"
    r"flavored drink|breakfast food,?\s*|gluten[- ]?free\s+|homemade\s+|"
    r"all natural uncured\s+|single serve,?\s*|for school lunches.*$)\b",
    re.IGNORECASE,
)

_PACK_TAIL_RE = re.compile(
    r"(?:,\s*|\s+-\s+|\s+–\s+|\s*\()(?:"
    r"\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|oz|ounce|ounces|lb|lbs|g|kg|ml|l|count|ct|pack|pk|pouch\w*|bars?|cups?|rolls?|sticks?|tray|bag|box|tub|carton|container|bottle|bottles|can|cans|each|bunch)\b.*|"
    r"(?:frozen|refrigerated|fresh|regular|variety pack|multi pack|family size|party size|value pack|single serve|ready[- ]to[- ]eat|ready to drink|breakfast food|for school lunches|fat free|non[- ]gmo|all natural|hero batch|holiday box|homemade chex mix).*|"
    r"gluten[- ]?free\b.*"
    r")$",
    re.IGNORECASE,
)


def _decode_html_entities_basic(text: str) -> str:
    """Decode the common HTML entities found in scraped retailer product titles.

    Args:
        text: Raw retailer product title string.

    Returns:
        String with `&nbsp;`, `&amp;`, `&apos;`, `&#39;`, and `&quot;` decoded.
    """
    return (
        text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&quot;", '"')
    )


def format_kid_quick_label(raw_name: Any, brand: Any = "") -> str:
    """Turn a long store product title into a short, readable kid-friendly chip label.

    Args:
        raw_name: Full catalog product name (potentially containing store prefixes,
            trademark symbols, pack sizes, and marketing tails).
        brand: Optional product brand string (reserved for signature compatibility).

    Returns:
        Clean short label capped to 34 characters (with trailing `…` if truncated),
        or `""` if `raw_name` is blank.
    """
    s = _decode_html_entities_basic(str(raw_name or "").strip())
    s = re.sub(r"[®™]", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        return ""

    # Strip leading "(2 pack) " and generic store-brand prefixes when enough title remains
    stripped = _STORE_BRAND_PREFIX_RE.sub("", s).strip(" ,-–—")
    if len(stripped) >= 6:
        s = stripped

    # Iteratively peel stacked packaging/size/marketing tails (e.g. ", 12 oz, Family Size, Gluten Free")
    for _ in range(5):
        nxt = _PACK_TAIL_RE.sub("", s).strip(" ,-–—(")
        if nxt == s or len(nxt) < 4:
            break
        s = nxt

    # Remove verbose marketing filler while keeping product identity intact
    cleaned = _INLINE_FLUFF_RE.sub("", s)
    cleaned = ", ".join(p.strip() for p in cleaned.split(",") if p.strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" ,-–—")
    if len(cleaned) >= 6:
        s = cleaned

    # Clean stray leading filler words only if still long
    if len(s) > 30:
        s2 = re.sub(r"^(?:organic|original|natural|frozen|fresh)\s+", "", s, flags=re.IGNORECASE).strip()
        if len(s2) >= 6:
            s = s2

    # Special polish for Country Time pouches where store title is generic
    if s.lower() == "country time":
        s = "Country Time Pouches"

    if len(s) > 34:
        s = s[:33].rsplit(" ", 1)[0].rstrip(" ,-–—") + "…"
    return s


def pick_kid_quick_emoji(name: str, category: str) -> str:
    """Choose a playful emoji matching a kid quick-request item or its category.

    Args:
        name: Product name to test against `_KID_EMOJI_RULES`.
        category: Assigned kid quick-pick category slug (`snacks`, `fruit`, `treats`,
            `breakfast`, or `drinks`).

    Returns:
        Single emoji string matching the item name, its category default, or `"✨"`.
    """
    for emoji, pat in _KID_EMOJI_RULES:
        if pat.search(name):
            return emoji
    cat_defaults = {
        "snacks": "🥨",
        "fruit": "🍓",
        "treats": "🍨",
        "breakfast": "🥞",
        "drinks": "🧃",
    }
    return cat_defaults.get(category, "✨")


def classify_kid_quick_item(
    name: Any,
    aisle: Any = "",
    *,
    brand: Any = "",
    department: Any = "",
) -> str | None:
    """Classify a catalog item into a kid quick-pick category, or `None` if excluded.

    Args:
        name: Product title string.
        aisle: Normalized aisle slug (rows in `_KID_EXCLUDED_AISLES` are rejected).
        brand: Optional brand string appended to text matching.
        department: Optional department string (reserved for caller flexibility).

    Returns:
        Category slug (`"snacks"`, `"fruit"`, `"treats"`, `"breakfast"`, or `"drinks"`),
        or `None` for adult/cooking/household/excluded items.
    """
    clean_name = _decode_html_entities_basic(str(name or "").strip())
    if not clean_name:
        return None
    aisle_low = str(aisle or "").strip().lower()
    if aisle_low in _KID_EXCLUDED_AISLES:
        return None

    full_text = f"{clean_name} {brand or ''}".strip()
    # Filter out adult drinks, raw cooking ingredients, spicy foods, and non-food items
    if _KID_EXCLUDE_RE.search(full_text):
        return None

    # Special case: "White Chocolate Raspberry Truffle" / "Frozen Pizza" / "Italian Ice"
    for cat_id, pat in _KID_CATEGORY_RULES:
        if pat.search(full_text):
            return cat_id

    # Default remaining snacks-aisle items into the snacks bucket
    if aisle_low == "snacks":
        return "snacks"
    return None


def build_kid_quick_picks(
    history_map: dict[str, dict[str, Any]] | None,
    kids_requests: list[dict[str, Any]] | None = None,
    *,
    max_items: int = 36,
) -> list[dict[str, Any]]:
    """Derive balanced, kid-friendly 1-tap quick-request items from the live shopping catalog.

    Args:
        history_map: Catalog history mapping of item keys to product dicts.
        kids_requests: Optional historical kid request list used to boost previously
            requested/approved items.
        max_items: Maximum number of quick-pick chips to return (default `36`).

    Returns:
        Popularity-ordered list of kid quick-pick dicts (`key`, `name`, `label`, `brand`,
        `category`, `aisle`, `emoji`, `image_url`, `count`, `is_staple`) deduplicated by
        short label and balanced to reserve up to 3 top picks per category.
    """
    if not isinstance(history_map, dict) or not history_map:
        return []

    # Boost items that kids have previously requested and had approved/completed
    kid_req_boost: dict[str, int] = {}
    for req in kids_requests or []:
        if not isinstance(req, dict):
            continue
        if str(req.get("status") or "") in ("pending", "approved", "in_cart", "completed"):
            rk = re.sub(r"\s+", " ", str(req.get("name") or "").strip().lower())
            if rk:
                kid_req_boost[rk] = kid_req_boost.get(rk, 0) + 1

    # Classify, format, and score every eligible kid-friendly catalog entry
    candidates: list[tuple[tuple[int, int, int, int, int, str], dict[str, Any]]] = []
    for key, row in history_map.items():
        if not isinstance(row, dict):
            continue
        raw_name = _decode_html_entities_basic(str(row.get("name") or "").strip())
        if not raw_name:
            continue
        brand = str(row.get("brand") or "").strip()
        aisle = str(row.get("aisle") or "").strip().lower()
        dept = str(row.get("department") or "").strip()
        norm_k = re.sub(r"\s+", " ", raw_name.lower())

        cat = classify_kid_quick_item(raw_name, aisle, brand=brand, department=dept)
        boost = kid_req_boost.get(norm_k, 0)
        # Allow previously kid-requested food items that missed regex rules to surface under snacks
        if cat is None and boost > 0 and aisle not in _KID_EXCLUDED_AISLES and not _KID_EXCLUDE_RE.search(raw_name):
            cat = "snacks"
        if cat is None:
            continue

        label = format_kid_quick_label(raw_name, brand)
        if not label:
            continue
        img = clean_image_url(row.get("image_url"))
        count = max(0, int(row.get("count") or 0))
        is_staple = bool(row.get("is_staple"))
        last_used = int(row.get("last_used") or 0)

        entry = {
            "key": str(key or norm_k),
            "name": raw_name,
            "label": label,
            "brand": brand,
            "category": cat,
            "aisle": aisle,
            "emoji": pick_kid_quick_emoji(raw_name, cat),
            "image_url": img,
            "count": count,
            "is_staple": is_staple,
        }
        # Rank: real photo + kid boost + purchase count + staple + recency
        score_key = (
            -(count + boost * 4 + (3 if img else 0) + (2 if is_staple else 0)),
            -(1 if img else 0),
            -count,
            -(1 if is_staple else 0),
            -last_used,
            label.lower(),
        )
        candidates.append((score_key, entry))

    candidates.sort(key=lambda pair: pair[0])

    # Deduplicate by normalized short label so generic seed + branded product don't both appear
    deduped: list[dict[str, Any]] = []
    seen_labels: set[str] = set()
    for _score, item in candidates:
        lbl_key = re.sub(r"[^a-z0-9]+", " ", item["label"].lower()).strip()
        if not lbl_key or lbl_key in seen_labels:
            continue
        seen_labels.add(lbl_key)
        deduped.append(item)

    if len(deduped) <= max_items:
        return deduped

    # Ensure balanced coverage across categories while keeping top overall favorites first
    by_cat: dict[str, list[dict[str, Any]]] = {c["id"]: [] for c in KID_QUICK_CATEGORIES}
    for it in deduped:
        by_cat.setdefault(it["category"], []).append(it)

    picked: list[dict[str, Any]] = []
    picked_keys: set[str] = set()
    # Reserve up to 3 top picks per category first so every tab has rich choices
    for cat_meta in KID_QUICK_CATEGORIES:
        for it in by_cat.get(cat_meta["id"], [])[:3]:
            if len(picked) >= max_items:
                break
            if it["key"] not in picked_keys:
                picked.append(it)
                picked_keys.add(it["key"])

    # Fill remaining slots by overall popularity score
    for it in deduped:
        if len(picked) >= max_items:
            break
        if it["key"] not in picked_keys:
            picked.append(it)
            picked_keys.add(it["key"])

    # Re-sort picked in overall popularity order (with images & highest counts at top)
    order_idx = {it["key"]: idx for idx, it in enumerate(deduped)}
    picked.sort(key=lambda it: order_idx.get(it["key"], 9999))
    return picked



