"""Pure helpers for Home Hub User & Access Administration.

Pure, side-effect-free stdlib module (zero Home Assistant or ``aiohttp`` imports)
covering:
  - Canonical dashboard catalog and access policy presets (adult / kid / guest)
  - User creation & identifier validation
  - Policy normalization with anti-lockout guards for HA administrators
  - Lovelace view ``visible`` allowlist calculation across active human users
  - HA ``frontend.user_data_<uid>`` patch builders and ``window.HubAccess`` payloads
"""

from __future__ import annotations

from datetime import datetime, timezone
import re
from typing import Any

# --- Default Access Sets & Built-in System Panels ---
# Optional legacy hooks for matching default Kid Mode users when no saved policy exists.
LEGACY_KID_USER_IDS: tuple[str, ...] = ()
LEGACY_KID_USER_NAMES: tuple[str, ...] = ()

# Default dashboard subsets for restricted Kid Mode and Family/Guest presets.
DEFAULT_KID_DASHBOARDS: tuple[str, ...] = (
    "dashboard-calendar",
    "dashboard-school",
    "dashboard-shopping",
    "dashboard-roku",
    "dashboard-games",
)

DEFAULT_GUEST_DASHBOARDS: tuple[str, ...] = (
    "lovelace",
    "map",
    "dashboard-calendar",
    "dashboard-cameras",
    "dashboard-roku",
    "dashboard-music",
    "dashboard-shopping",
    "dashboard-meals",
    "dashboard-cleaning",
)

# Stock Home Assistant sidebar panels hidden when ``allow_ha_system_panels`` is False.
BUILTIN_SYSTEM_PANELS: tuple[str, ...] = (
    "energy",
    "history",
    "logbook",
    "media-browser",
    "todo",
    "calendar",
    "config",
    "developer-tools",
)

# --- Dashboard Catalog & Derived Lookups ---
# Canonical ordered catalog of all Home Hub custom dashboards.
# Entry contract:
#   - id / title / icon / group / description: UI metadata & sidebar grouping.
#   - path / aliases: Frontend routes allowed by HubAccess navigation guards.
#   - panel_ids / labels: Sidebar panel keys and label hints for hiding/reordering.
#   - storage_keys / lovelace_keys: Corresponding HA `.storage/lovelace*` targets.
#   - admin_only / kid_default: Role enforcement flags.
DASHBOARD_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "id": "lovelace",
        "title": "Overview",
        "icon": "🏠",
        "group": "home_family",
        "path": "/lovelace",
        "aliases": ("/", "/home"),
        "panel_ids": ("lovelace", "home"),
        "labels": ("overview",),
        "storage_keys": ("lovelace", "lovelace.home"),
        "lovelace_keys": (None, "home"),
        "admin_only": False,
        "kid_default": False,
        "description": "Whole-home rooms, lights, climate, appliances & quick controls",
    },
    {
        "id": "map",
        "title": "3D Map",
        "icon": "🗺️",
        "group": "home_family",
        "path": "/map",
        "aliases": (),
        "panel_ids": ("map",),
        "labels": ("3d map", "map"),
        "storage_keys": ("lovelace.map",),
        "lovelace_keys": ("map",),
        "admin_only": False,
        "kid_default": False,
        "description": "Interactive 3D floorplan dollhouse & room presence",
    },
    {
        "id": "dashboard-calendar",
        "title": "Calendar",
        "icon": "📅",
        "group": "home_family",
        "path": "/dashboard-calendar",
        "aliases": ("/calendar",),
        "panel_ids": ("dashboard-calendar",),
        "labels": ("calendar",),
        "storage_keys": ("lovelace.dashboard_calendar",),
        "lovelace_keys": ("dashboard-calendar",),
        "admin_only": False,
        "kid_default": True,
        "description": "Family, Household, School, Birthdays & Holidays calendars",
    },
    {
        "id": "dashboard-school",
        "title": "School",
        "icon": "🚌",
        "group": "home_family",
        "path": "/dashboard-school",
        "aliases": (),
        "panel_ids": ("dashboard-school",),
        "labels": ("school",),
        "storage_keys": ("lovelace.dashboard_school",),
        "lovelace_keys": ("dashboard-school",),
        "admin_only": False,
        "kid_default": True,
        "description": "Live bus tracker, school schedules & morning outfit advisor",
    },
    {
        "id": "dashboard-shopping",
        "title": "Shopping",
        "icon": "🛒",
        "group": "home_family",
        "path": "/dashboard-shopping",
        "aliases": (),
        "panel_ids": ("dashboard-shopping",),
        "labels": ("shopping",),
        "storage_keys": ("lovelace.dashboard_shopping",),
        "lovelace_keys": ("dashboard-shopping",),
        "admin_only": False,
        "kid_default": True,
        "description": "Grocery list, product catalog & Kids Requests mode",
    },
    {
        "id": "dashboard-meals",
        "title": "Meals",
        "icon": "📖",
        "group": "home_family",
        "path": "/dashboard-meals",
        "aliases": (),
        "panel_ids": ("dashboard-meals",),
        "labels": ("meals", "meal planning"),
        "storage_keys": ("lovelace.dashboard_meals",),
        "lovelace_keys": ("dashboard-meals",),
        "admin_only": False,
        "kid_default": False,
        "description": "Recipe book, 14-day meal calendar & AI meal planner",
    },
    {
        "id": "dashboard-cameras",
        "title": "Cameras",
        "icon": "📷",
        "group": "controllers",
        "path": "/dashboard-cameras",
        "aliases": (),
        "panel_ids": ("dashboard-cameras",),
        "labels": ("cameras", "camera"),
        "storage_keys": ("lovelace.dashboard_cameras",),
        "lovelace_keys": ("dashboard-cameras",),
        "admin_only": False,
        "kid_default": False,
        "description": "Live camera feeds, clips, activity & nearby lock/light controls",
    },
    {
        "id": "dashboard-roku",
        "title": "Remote",
        "icon": "📺",
        "group": "controllers",
        "path": "/dashboard-roku",
        "aliases": (),
        "panel_ids": ("dashboard-roku",),
        "labels": ("remote",),
        "storage_keys": ("lovelace.dashboard_roku",),
        "lovelace_keys": ("dashboard-roku",),
        "admin_only": False,
        "kid_default": True,
        "description": "Multi-room TV & streaming media remote with volume controls",
    },
    {
        "id": "dashboard-music",
        "title": "Music",
        "icon": "🎵",
        "group": "controllers",
        "path": "/dashboard-music",
        "aliases": (),
        "panel_ids": ("dashboard-music",),
        "labels": ("music",),
        "storage_keys": ("lovelace.dashboard_music",),
        "lovelace_keys": ("dashboard-music",),
        "admin_only": False,
        "kid_default": False,
        "description": "Whole-home speaker streaming, Spotify & YouTube Music queues",
    },
    {
        "id": "dashboard-cleaning",
        "title": "Cleaning",
        "icon": "🤖",
        "group": "controllers",
        "path": "/dashboard-cleaning",
        "aliases": (),
        "panel_ids": ("dashboard-cleaning",),
        "labels": ("cleaning",),
        "storage_keys": ("lovelace.dashboard_cleaning",),
        "lovelace_keys": ("dashboard-cleaning",),
        "admin_only": False,
        "kid_default": False,
        "description": "Interactive vacuum floorplans, room/zone cleaning & schedules",
    },
    {
        "id": "dashboard-vehicles",
        "title": "Vehicles",
        "icon": "🚗",
        "group": "controllers",
        "path": "/dashboard-vehicles",
        "aliases": (),
        "panel_ids": ("dashboard-vehicles",),
        "labels": ("vehicles",),
        "storage_keys": ("lovelace.dashboard_vehicles",),
        "lovelace_keys": ("dashboard-vehicles",),
        "admin_only": False,
        "kid_default": False,
        "description": "EV live telemetry, map tracking, charging & remote commands",
    },
    {
        "id": "dashboard-games",
        "title": "Game Servers",
        "icon": "🎮",
        "group": "controllers",
        "path": "/dashboard-games",
        "aliases": (),
        "panel_ids": ("dashboard-games",),
        "labels": ("game servers", "games"),
        "storage_keys": ("lovelace.dashboard_games",),
        "lovelace_keys": ("dashboard-games",),
        "admin_only": False,
        "kid_default": True,
        "description": "Dedicated game server controls, logs & optional admin tools",
    },
    {
        "id": "dashboard-network",
        "title": "Network",
        "icon": "🌐",
        "group": "system",
        "path": "/dashboard-network",
        "aliases": (),
        "panel_ids": ("dashboard-network",),
        "labels": ("network",),
        "storage_keys": ("lovelace.dashboard_network",),
        "lovelace_keys": ("dashboard-network",),
        "admin_only": False,
        "kid_default": False,
        "description": "Router, switch, Pi-hole DNS, Tailscale VPN & Proxmox console",
    },
    {
        "id": "dashboard-security",
        "title": "Security",
        "icon": "🛡️",
        "group": "system",
        "path": "/dashboard-security",
        "aliases": (),
        "panel_ids": ("dashboard-security",),
        "labels": ("security",),
        "storage_keys": ("lovelace.dashboard_security",),
        "lovelace_keys": ("dashboard-security",),
        "admin_only": False,
        "kid_default": False,
        "description": "Static analysis scanner, SonarQube quality gate & test reports",
    },
    {
        "id": "dashboard-admin",
        "title": "Admin",
        "icon": "🔐",
        "group": "system",
        "path": "/dashboard-admin",
        "aliases": (),
        "panel_ids": ("dashboard-admin",),
        "labels": ("admin", "user admin"),
        "storage_keys": ("lovelace.dashboard_admin",),
        "lovelace_keys": ("dashboard-admin",),
        "admin_only": True,
        "kid_default": False,
        "description": "Admin-only user access, dashboard visibility & kid mode console",
    },
)

DASHBOARD_BY_ID: dict[str, dict[str, Any]] = {d["id"]: d for d in DASHBOARD_CATALOG}
ALL_DASHBOARD_IDS: tuple[str, ...] = tuple(d["id"] for d in DASHBOARD_CATALOG)
NON_ADMIN_DASHBOARD_IDS: tuple[str, ...] = tuple(
    d["id"] for d in DASHBOARD_CATALOG if not d["admin_only"]
)

# --- Access Policy Presets ---
# Baseline household role templates selectable in the Admin Hub UI.
ACCESS_PRESETS: dict[str, dict[str, Any]] = {
    "adult": {
        "id": "adult",
        "label": "Full Access",
        "icon": "🏠",
        "description": "All household dashboards, Gemini Assist, sidebar groups & full controls",
        "policy": {
            "restricted": False,
            "kid_mode": False,
            "allowed_dashboards": list(NON_ADMIN_DASHBOARD_IDS),
            "default_panel": "lovelace",
            "allow_assist": True,
            "allow_privacy_mode": True,
            "allow_sidebar_groups": True,
            "allow_ha_system_panels": True,
            "shopping_kid_mode": False,
            "games_admin_controls": True,
            "security_admin_controls": True,
        },
    },
    "kid": {
        "id": "kid",
        "label": "Kid Mode",
        "icon": "🧒",
        "description": "Calendar, School, Shopping (Kids Requests), Remote & Game Servers (safe controls); no Gemini Assist or HA Settings",
        "policy": {
            "restricted": True,
            "kid_mode": True,
            "allowed_dashboards": list(DEFAULT_KID_DASHBOARDS),
            "default_panel": "dashboard-calendar",
            "allow_assist": False,
            "allow_privacy_mode": False,
            "allow_sidebar_groups": False,
            "allow_ha_system_panels": False,
            "shopping_kid_mode": True,
            "games_admin_controls": False,
            "security_admin_controls": False,
        },
    },
    "guest": {
        "id": "guest",
        "label": "Family / Guest",
        "icon": "👥",
        "description": "Everyday home controls & media without Network, Security, Vehicles or HA system panels",
        "policy": {
            "restricted": True,
            "kid_mode": False,
            "allowed_dashboards": list(DEFAULT_GUEST_DASHBOARDS),
            "default_panel": "lovelace",
            "allow_assist": True,
            "allow_privacy_mode": False,
            "allow_sidebar_groups": True,
            "allow_ha_system_panels": False,
            "shopping_kid_mode": False,
            "games_admin_controls": False,
            "security_admin_controls": False,
        },
    },
}

# --- Input Validation & User Creation Helpers ---
# HA user IDs are 1-64 URL-safe chars; usernames must be lowercase slugs (2-64 chars) starting with alnum.
_USER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")


def sanitize_user_id(raw_id: Any) -> str:
    """Validate and clean a Home Assistant user ID."""
    cleaned = str(raw_id or "").strip()
    if not cleaned or not _USER_ID_RE.match(cleaned):
        return ""
    return cleaned


def suggest_username_from_name(name: str) -> str:
    """Build a valid lowercase HA username slug from a display name."""
    slug = re.sub(r"[^a-z0-9._-]+", "_", str(name or "").strip().lower()).strip("._-")
    if len(slug) < 2:
        return ""
    return slug[:64]


def validate_create_user_payload(payload: dict[str, Any] | None) -> tuple[bool, dict[str, Any] | None, str]:
    """Validate fields for creating a new Home Assistant user & initial access policy."""
    if not isinstance(payload, dict):
        return False, None, "Invalid request payload."

    name = re.sub(r"\s+", " ", str(payload.get("name") or "").strip())
    if not name:
        return False, None, "Display name is required."
    if len(name) > 80:
        return False, None, "Display name must be 80 characters or fewer."

    is_admin = _coerce_bool(payload.get("is_admin"), False)
    local_only = _coerce_bool(payload.get("local_only"), False)
    create_login = _coerce_bool(payload.get("create_login"), True)
    create_person = _coerce_bool(payload.get("create_person"), True)

    username = ""
    password = ""
    if create_login:
        raw_user = str(payload.get("username") or "").strip().lower()
        username = raw_user or suggest_username_from_name(name)
        if not username or not _USERNAME_RE.match(username):
            return (
                False,
                None,
                "Username must be 2-64 characters using lowercase letters, numbers, '.', '_' or '-' (starting with a letter or number).",
            )
        password = str(payload.get("password") or "")
        if len(password) < 6:
            return False, None, "Password must be at least 6 characters long."
        if len(password) > 128:
            return False, None, "Password must be 128 characters or fewer."

    raw_preset = str(payload.get("preset") or "adult").strip().lower()
    if raw_preset not in ACCESS_PRESETS:
        raw_preset = "adult"
    if is_admin and raw_preset == "kid":
        raw_preset = "adult"

    notes = str(payload.get("notes") or "").strip()[:160]
    raw_policy = payload.get("policy") if isinstance(payload.get("policy"), dict) else None

    return (
        True,
        {
            "name": name,
            "username": username,
            "password": password,
            "is_admin": is_admin,
            "local_only": local_only,
            "create_login": create_login,
            "create_person": create_person,
            "preset": raw_preset,
            "notes": notes,
            "policy": raw_policy,
        },
        "",
    )


def is_default_kid_user(user_id: str, name: str = "", is_admin: bool = False) -> bool:
    """Return True if a user defaults to Kid Mode when no explicit policy exists."""
    if is_admin:
        return False
    uid = str(user_id or "").strip()
    uname = str(name or "").strip().lower()
    return uid in LEGACY_KID_USER_IDS or uname in LEGACY_KID_USER_NAMES


# --- Policy Normalization & Preset Resolution ---


def get_preset_policy(preset_id: str, *, is_admin: bool = False) -> dict[str, Any]:
    """Return a clean deep copy of a named access preset adjusted for admin status."""
    key = str(preset_id or "").strip().lower()
    preset = ACCESS_PRESETS.get(key) or ACCESS_PRESETS["adult"]
    base = dict(preset["policy"])
    dashboards = list(base["allowed_dashboards"])
    if is_admin:
        if "dashboard-admin" not in dashboards:
            dashboards.append("dashboard-admin")
        base["allow_ha_system_panels"] = True
        base["restricted"] = False
    else:
        dashboards = [d for d in dashboards if d != "dashboard-admin"]
    base["allowed_dashboards"] = dashboards
    base["preset"] = preset["id"]
    base["notes"] = ""
    return base


def _coerce_bool(val: Any, default: bool) -> bool:
    """Coerce bool, numeric, or common string truthy/falsy flags, falling back to ``default``."""
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        low = val.strip().lower()
        if low in ("1", "true", "yes", "on"):
            return True
        if low in ("0", "false", "no", "off"):
            return False
    return default


def _normalize_dashboard_list(raw_list: Any, *, is_admin: bool, fallback: list[str]) -> list[str]:
    """Validate, deduplicate, and canonically order an allowed dashboard ID list."""
    if not isinstance(raw_list, (list, tuple, set)):
        items = list(fallback)
    else:
        items = []
        seen: set[str] = set()
        for entry in raw_list:
            did = str(entry or "").strip().lower()
            # Map legacy "home" alias onto the canonical "lovelace" Overview dashboard ID.
            if did == "home":
                did = "lovelace"
            if did not in DASHBOARD_BY_ID:
                continue
            if DASHBOARD_BY_ID[did]["admin_only"] and not is_admin:
                continue
            if did not in seen:
                seen.add(did)
                items.append(did)

    # Preserve canonical catalog ordering while keeping user's enabled set
    ordered = [d["id"] for d in DASHBOARD_CATALOG if d["id"] in set(items)]

    # Admin safety: HA admins always keep dashboard-admin so they can never lock themselves out
    if is_admin and "dashboard-admin" not in ordered:
        ordered.append("dashboard-admin")

    # Guarantee at least one dashboard is always available
    if not ordered:
        ordered = ["dashboard-calendar"]
    return ordered


def detect_policy_preset(policy: dict[str, Any], *, is_admin: bool = False) -> str:
    """Classify a normalized policy as 'adult', 'kid', 'guest', or 'custom'."""
    compare_keys = (
        "kid_mode",
        "allow_assist",
        "allow_privacy_mode",
        "allow_sidebar_groups",
        "allow_ha_system_panels",
        "shopping_kid_mode",
        "games_admin_controls",
        "security_admin_controls",
        "default_panel",
    )
    pol_dashes = set(policy.get("allowed_dashboards") or [])
    for preset_id in ("adult", "kid", "guest"):
        ref = get_preset_policy(preset_id, is_admin=is_admin)
        if set(ref["allowed_dashboards"]) != pol_dashes:
            continue
        if all(policy.get(k) == ref.get(k) for k in compare_keys):
            return preset_id
    return "custom"


def normalize_user_policy(
    raw: dict[str, Any] | None,
    *,
    is_admin: bool = False,
    default_kid: bool = False,
) -> dict[str, Any]:
    """Validate and normalize a raw user access policy dict with safe defaults & guards."""
    base = get_preset_policy("kid" if default_kid else "adult", is_admin=is_admin)
    src = raw if isinstance(raw, dict) else {}

    # If caller explicitly requested a preset with no custom fields, seed from that preset
    req_preset = str(src.get("preset") or "").strip().lower()
    if req_preset in ACCESS_PRESETS and "allowed_dashboards" not in src and "kid_mode" not in src:
        base = get_preset_policy(req_preset, is_admin=is_admin)

    kid_mode = _coerce_bool(src.get("kid_mode"), base["kid_mode"])
    if is_admin:
        # HA admins cannot be locked into kid_mode lockout; allow explicit opt-in only for non-admins
        kid_mode = False

    allowed_dashboards = _normalize_dashboard_list(
        src.get("allowed_dashboards"),
        is_admin=is_admin,
        fallback=list(base["allowed_dashboards"]),
    )

    raw_def = str(src.get("default_panel") or base["default_panel"]).strip().lower()
    if raw_def == "home":
        raw_def = "lovelace"
    if raw_def not in allowed_dashboards:
        raw_def = allowed_dashboards[0]

    allow_assist = _coerce_bool(src.get("allow_assist"), base["allow_assist"])
    allow_privacy_mode = _coerce_bool(src.get("allow_privacy_mode"), base["allow_privacy_mode"])
    allow_sidebar_groups = _coerce_bool(src.get("allow_sidebar_groups"), base["allow_sidebar_groups"])
    allow_ha_system_panels = _coerce_bool(
        src.get("allow_ha_system_panels"),
        base["allow_ha_system_panels"],
    )
    if is_admin:
        allow_ha_system_panels = True

    shopping_kid_mode = _coerce_bool(
        src.get("shopping_kid_mode"),
        True if kid_mode else base["shopping_kid_mode"],
    )
    games_admin_controls = _coerce_bool(
        src.get("games_admin_controls"),
        False if kid_mode else base["games_admin_controls"],
    )
    security_admin_controls = _coerce_bool(
        src.get("security_admin_controls"),
        False if kid_mode else base["security_admin_controls"],
    )

    # Derive ``restricted`` strictly from effective flags rather than trusting raw input.
    full_set = set(ALL_DASHBOARD_IDS if is_admin else NON_ADMIN_DASHBOARD_IDS)
    has_hidden_dashboards = set(allowed_dashboards) != full_set
    restricted = bool(
        not is_admin
        and (
            kid_mode
            or has_hidden_dashboards
            or not allow_ha_system_panels
            or not allow_assist
            or shopping_kid_mode
        )
    )

    notes = str(src.get("notes") or "").strip()[:160]
    updated_at = str(src.get("updated_at") or "").strip()

    normalized: dict[str, Any] = {
        "restricted": restricted,
        "kid_mode": kid_mode,
        "allowed_dashboards": allowed_dashboards,
        "default_panel": raw_def,
        "allow_assist": allow_assist,
        "allow_privacy_mode": allow_privacy_mode,
        "allow_sidebar_groups": allow_sidebar_groups,
        "allow_ha_system_panels": allow_ha_system_panels,
        "shopping_kid_mode": shopping_kid_mode,
        "games_admin_controls": games_admin_controls,
        "security_admin_controls": security_admin_controls,
        "notes": notes,
        "updated_at": updated_at,
    }
    normalized["preset"] = detect_policy_preset(normalized, is_admin=is_admin)
    return normalized


# --- Effective Access, Lovelace Visibility & Frontend Payloads ---


def build_effective_user_access(
    user_info: dict[str, Any],
    saved_policy: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Combine an HA user record with its optional saved policy into full effective access."""
    uid = sanitize_user_id(user_info.get("id") or user_info.get("user_id"))
    name = str(user_info.get("name") or "User").strip() or "User"
    is_owner = bool(user_info.get("is_owner", False))
    is_admin = bool(user_info.get("is_admin", False) or is_owner)
    default_kid = is_default_kid_user(uid, name, is_admin=is_admin)
    is_custom = isinstance(saved_policy, dict) and bool(saved_policy)

    pol = normalize_user_policy(
        saved_policy if is_custom else None,
        is_admin=is_admin,
        default_kid=default_kid,
    )

    allowed_set = set(pol["allowed_dashboards"])
    allowed_paths: list[str] = []
    allowed_panels: list[str] = []
    allowed_labels: list[str] = []
    hidden_panels: list[str] = []

    for dash in DASHBOARD_CATALOG:
        did = dash["id"]
        if did in allowed_set:
            if dash["path"] not in allowed_paths:
                allowed_paths.append(dash["path"])
            for al in dash["aliases"]:
                if al not in allowed_paths:
                    allowed_paths.append(al)
            for pid in dash["panel_ids"]:
                if pid not in allowed_panels:
                    allowed_panels.append(pid)
            for lbl in dash["labels"]:
                if lbl not in allowed_labels:
                    allowed_labels.append(lbl)
        else:
            for pid in dash["panel_ids"]:
                if pid not in hidden_panels:
                    hidden_panels.append(pid)

    if not pol["allow_ha_system_panels"]:
        for sp in BUILTIN_SYSTEM_PANELS:
            if sp not in hidden_panels:
                hidden_panels.append(sp)
    else:
        for sp in BUILTIN_SYSTEM_PANELS:
            if sp not in allowed_panels:
                allowed_panels.append(sp)

    def_dash = DASHBOARD_BY_ID.get(pol["default_panel"]) or DASHBOARD_BY_ID["dashboard-calendar"]
    default_path = str(def_dash["path"])

    return {
        "user_id": uid,
        "name": name,
        "is_admin": is_admin,
        "is_owner": is_owner,
        "is_active": bool(user_info.get("is_active", True)),
        "is_custom": is_custom,
        "default_role": "admin" if is_admin else ("kid" if default_kid else "adult"),
        "person_entity_id": str(user_info.get("person_entity_id") or ""),
        "person_state": str(user_info.get("person_state") or ""),
        "entity_picture": str(user_info.get("entity_picture") or ""),
        "policy": pol,
        "allowed_paths": allowed_paths,
        "allowed_panels": allowed_panels,
        "allowed_labels": allowed_labels,
        "hidden_panels": hidden_panels,
        "panel_order": list(pol["allowed_dashboards"]),
        "default_path": default_path,
    }


def compute_dashboard_visibility_map(
    effective_users: list[dict[str, Any]],
) -> dict[str, list[dict[str, str]] | None]:
    """Compute Lovelace view `visible` allowlists per dashboard ID across all active human users.

    Returns `None` for any dashboard visible to ALL active human users (meaning no
    `visible` filter key should be written on its Lovelace view), or a sorted
    `[{"user": uid}, ...]` allowlist when one or more users should be excluded.
    """
    active_users = [
        u for u in effective_users
        if isinstance(u, dict) and u.get("user_id") and u.get("is_active", True)
    ]
    all_uids = sorted({str(u["user_id"]) for u in active_users})
    result: dict[str, list[dict[str, str]] | None] = {}
    if not all_uids:
        return result

    for dash in DASHBOARD_CATALOG:
        did = dash["id"]
        viewers = sorted(
            {
                str(u["user_id"])
                for u in active_users
                if did in (u.get("policy") or {}).get("allowed_dashboards", [])
            }
        )
        # Admin-only views always keep an explicit allowlist even if all active users are admins.
        if viewers == all_uids and not dash["admin_only"]:
            result[did] = None
        else:
            result[did] = [{"user": uid} for uid in viewers]
    return result


def build_frontend_user_data_patch(effective_user: dict[str, Any]) -> dict[str, Any]:
    """Build the HA `.storage/frontend.user_data_<uid>` settings for a user."""
    pol = effective_user.get("policy") or {}
    default_panel = str(pol.get("default_panel") or "lovelace")
    hidden = list(effective_user.get("hidden_panels") or [])
    order = list(effective_user.get("panel_order") or [])
    return {
        "defaultPanel": default_panel,
        "sidebarHiddenPanels": hidden,
        "sidebarPanelOrder": order,
    }


def build_client_access_payload(
    effective_user: dict[str, Any],
    *,
    policy_version: int = 1,
) -> dict[str, Any]:
    """Return the compact JSON payload consumed by frontend `window.HubAccess`."""
    pol = effective_user.get("policy") or {}
    return {
        "user_id": effective_user.get("user_id", ""),
        "name": effective_user.get("name", ""),
        "is_admin": bool(effective_user.get("is_admin", False)),
        "is_owner": bool(effective_user.get("is_owner", False)),
        "preset": pol.get("preset", "adult"),
        "restricted": bool(pol.get("restricted", False)),
        "kid_mode": bool(pol.get("kid_mode", False)),
        "allowed_dashboards": list(pol.get("allowed_dashboards") or []),
        "allowed_paths": list(effective_user.get("allowed_paths") or []),
        "allowed_panels": list(effective_user.get("allowed_panels") or []),
        "allowed_labels": list(effective_user.get("allowed_labels") or []),
        "hidden_panels": list(effective_user.get("hidden_panels") or []),
        "panel_order": list(effective_user.get("panel_order") or []),
        "default_panel": str(pol.get("default_panel") or "lovelace"),
        "default_path": str(effective_user.get("default_path") or "/lovelace"),
        "allow_assist": bool(pol.get("allow_assist", True)),
        "allow_privacy_mode": bool(pol.get("allow_privacy_mode", True)),
        "allow_sidebar_groups": bool(pol.get("allow_sidebar_groups", True)),
        "allow_ha_system_panels": bool(pol.get("allow_ha_system_panels", True)),
        "shopping_kid_mode": bool(pol.get("shopping_kid_mode", False)),
        "games_admin_controls": bool(pol.get("games_admin_controls", True)),
        "security_admin_controls": bool(pol.get("security_admin_controls", True)),
        "policy_version": int(policy_version),
    }


def serialize_dashboard_catalog() -> list[dict[str, Any]]:
    """Serialize DASHBOARD_CATALOG into JSON-friendly dicts for the Admin Hub frontend."""
    return [
        {
            "id": d["id"],
            "title": d["title"],
            "icon": d["icon"],
            "group": d["group"],
            "path": d["path"],
            "admin_only": bool(d["admin_only"]),
            "kid_default": bool(d["kid_default"]),
            "description": d["description"],
        }
        for d in DASHBOARD_CATALOG
    ]


def serialize_presets() -> list[dict[str, Any]]:
    """Serialize ACCESS_PRESETS into JSON-friendly dicts for the Admin Hub frontend."""
    out: list[dict[str, Any]] = []
    for pid in ("adult", "kid", "guest"):
        p = ACCESS_PRESETS[pid]
        out.append(
            {
                "id": p["id"],
                "label": p["label"],
                "icon": p["icon"],
                "description": p["description"],
                "policy": dict(p["policy"]),
            }
        )
    return out


def utc_now_iso() -> str:
    """Return an ISO8601 UTC timestamp string."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()
