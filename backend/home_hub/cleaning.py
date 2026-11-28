"""Cleaning Hub domain orchestrator for dual-floor Roborock vacuums.

Extracts interactive multi-floor map geometry (affine calibration, SVG room
polygons, charger/vacuum coordinates, no-go zones), syncs live vacuum & dock
settings via Roborock traits and local commands, runs a 30s background local
scheduler, persists saved zones and custom schedules in `.storage/cleaning_hub.json`,
and serves the `action=cleaning_hub` HTTP API.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
import uuid
from typing import Any

from aiohttp import web
from homeassistant.core import HomeAssistant

from .helpers.cleaning_helpers import (
    CARPET_CLEAN_MODE_CODES,
    CARPET_CLEAN_MODE_LABELS,
    ROOM_ACCENT_COLORS,
    apply_affine,
    compute_content_bounds,
    compute_svg_heading_deg,
    deoverlap_room_labels,
    extract_live_pose_from_map_data,
    extract_room_shapes_from_rgb_grid,
    extract_room_shapes_from_rr,
    format_room_name,
    icon_for_room_name,
    is_robot_actively_moving,
    normalize_dock_guard,
    normalize_saved_zones,
    normalize_schedules,
    parse_hhmm,
    parse_roborock_timers,
    parse_rr_image_block,
    roborock_zone_to_img_rect,
    schedule_matches_moment,
    should_dock_guard_redock,
    solve_affine_calibration,
)
from .shared import (
    _LOGGER,
    async_load_storage_json,
    async_save_storage_json,
    get_domain_data,
    now_ny,
)

# --- Constants & Dual-Floor Robot Registry ---

STORAGE_FILE = "cleaning_hub.json"
MAP_CACHE_TTL_SEC = 12.0
LIVE_MAP_MIN_INTERVAL_SEC = 4.0
LIVE_MAP_FORCE_MIN_INTERVAL_SEC = 1.5
LIVE_MAP_REFRESH_TIMEOUT_SEC = 8.0
LIVE_MAP_ERROR_BACKOFF_SEC = 20.0
DOCK_GUARD_POLL_SEC = 10.0
DOCK_GUARD_COOLDOWN_SEC = 18.0
SCHEDULER_LOOP_VERSION = 2

ROBOT_CONFIGS: dict[str, dict[str, Any]] = {
    "downstairs": {
        "id": "downstairs",
        "name": "Downstairs Roborock",
        "vacuum_entity": "vacuum.downstairs_roborock",
        "status_sensor": "sensor.downstairs_roborock_status",
        "cleaning_binary": "binary_sensor.downstairs_roborock_cleaning",
        "charging_binary": "binary_sensor.downstairs_roborock_charging",
        "vacuum_error_sensor": "sensor.downstairs_roborock_vacuum_error",
        "map_image_entity": "image.downstairs_roborock_downstairs",
        "cleaning_mode_select": "select.dining_room_downstairs_roborock_cleaning_mode",
        "dock_empty_select": "select.downstairs_roborock_dock_empty_mode",
        "dnd_switch": "switch.downstairs_roborock_do_not_disturb",
        "dnd_begin": "time.downstairs_roborock_do_not_disturb_begin",
        "dnd_end": "time.downstairs_roborock_do_not_disturb_end",
        "child_lock_switch": "switch.downstairs_roborock_dock_child_lock",
        "volume_number": "number.downstairs_roborock_volume",
        "match_tokens": ("downstairs", "a97"),
        "fallback_rooms": [
            {"id": 20, "name": "Kitchen"},
            {"id": 19, "name": "Family Room"},
            {"id": 16, "name": "Dining Room"},
            {"id": 21, "name": "Living Room"},
            {"id": 22, "name": "Hallway"},
            {"id": 18, "name": "Laundry Room"},
            {"id": 17, "name": "Downstairs Bath"},
        ],
    },
    "upstairs": {
        "id": "upstairs",
        "name": "Upstairs Roborock",
        "vacuum_entity": "vacuum.upstairs_roborock",
        "status_sensor": "sensor.upstairs_roborock_status",
        "cleaning_binary": "binary_sensor.upstairs_roborock_cleaning",
        "charging_binary": "binary_sensor.upstairs_roborock_charging",
        "vacuum_error_sensor": "sensor.upstairs_roborock_vacuum_error",
        "map_image_entity": "image.upstairs_roborock_upstairs",
        "cleaning_mode_select": "select.office_upstairs_roborock_cleaning_mode",
        "dock_empty_select": "select.upstairs_roborock_dock_empty_mode",
        "dnd_switch": "switch.upstairs_roborock_do_not_disturb",
        "dnd_begin": "time.upstairs_roborock_do_not_disturb_begin",
        "dnd_end": "time.upstairs_roborock_do_not_disturb_end",
        "child_lock_switch": "switch.upstairs_roborock_dock_child_lock",
        "volume_number": "number.upstairs_roborock_volume",
        "match_tokens": ("upstairs", "a70"),
        "fallback_rooms": [
            {"id": 23, "name": "Master Bedroom"},
            {"id": 16, "name": "Master Bathroom"},
            {"id": 17, "name": "Office"},
            {"id": 22, "name": "Playroom"},
            {"id": 21, "name": "Girl's Room"},
            {"id": 19, "name": "Guest Bedroom"},
            {"id": 20, "name": "Upstairs Bath"},
            {"id": 18, "name": "Upstairs Hallway"},
        ],
    },
}


# --- Live Roborock Coordinator & Map Discovery ---


def _find_roborock_coordinators(hass: HomeAssistant) -> list[Any]:
    """Locate live Roborock coordinator objects across Home Assistant Core versions.

    Inspects modern `ConfigEntry.runtime_data` containers (`v1`,
    `v1_coordinators`, `coordinators`, or direct dicts/objects) before falling
    back to legacy `hass.data["roborock"]` layouts, deduplicating by object ID.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Deduplicated list of live Roborock coordinator objects.
    """
    found: list[Any] = []
    seen_ids: set[int] = set()

    def _add(obj: Any) -> None:
        """Append a non-None coordinator candidate once, deduplicating by `id(obj)`.

        Args:
            obj: Candidate coordinator object (ignored if `None` or already seen).

        Returns:
            None.
        """
        if obj is None:
            return
        oid = id(obj)
        if oid not in seen_ids:
            seen_ids.add(oid)
            found.append(obj)

    # Probe modern ConfigEntry.runtime_data first, then legacy hass.data["roborock"]
    for entry in hass.config_entries.async_entries("roborock"):
        rt = getattr(entry, "runtime_data", None)
        if rt is not None:
            for attr in ("v1", "v1_coordinators", "coordinators"):
                sub = getattr(rt, attr, None)
                if isinstance(sub, dict):
                    for v in sub.values():
                        _add(v)
                elif isinstance(sub, (list, tuple)):
                    for v in sub:
                        _add(v)
            if isinstance(rt, dict):
                for v in rt.values():
                    _add(v)
            elif hasattr(rt, "device") or hasattr(rt, "api"):
                _add(rt)

    # Legacy fallback for older HA Roborock versions storing coordinators under hass.data["roborock"]
    raw_data = hass.data.get("roborock")
    if isinstance(raw_data, dict):
        for val in raw_data.values():
            if isinstance(val, dict):
                for inner in val.values():
                    _add(inner)
            else:
                _add(val)

    return found


def _find_image_entity_obj(hass: HomeAssistant, entity_id: str) -> Any | None:
    """Locate the live HA `ImageEntity` instance for a Roborock map image entity.

    Checks `hass.data["entity_components"]["image"]` first and falls back to
    `hass.data["image"]` for compatibility across HA Core releases.

    Args:
        hass: Active Home Assistant instance.
        entity_id: Map image entity ID (e.g., `"image.downstairs_roborock_downstairs"`).

    Returns:
        Live `ImageEntity` instance if found, otherwise `None`.
    """
    # Primary lookup via HA's entity_components registry
    try:
        img_comp = hass.data.get("entity_components", {}).get("image")
        if img_comp is not None and hasattr(img_comp, "get_entity"):
            ent = img_comp.get_entity(entity_id)
            if ent is not None:
                return ent
    except Exception:
        pass
    # Secondary lookup via direct domain key in hass.data
    try:
        comp = hass.data.get("image")
        if comp is not None and hasattr(comp, "get_entity"):
            ent = comp.get_entity(entity_id)
            if ent is not None:
                return ent
    except Exception:
        pass
    return None


def _coordinator_matches_robot(coord: Any, robot_key: str) -> bool:
    """Check whether a Roborock coordinator corresponds to a configured floor robot.

    Collects name, model, product, and DUID strings from the coordinator and its
    nested device objects, matching against `ROBOT_CONFIGS[robot_key]["match_tokens"]`.

    Args:
        coord: Candidate Roborock coordinator object.
        robot_key: Configured robot identifier (`"downstairs"` or `"upstairs"`).

    Returns:
        True if any configured match token appears in the coordinator metadata.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    tokens = cfg["match_tokens"]
    haystacks: list[str] = []
    # Gather identifying strings from top-level coordinator, device wrapper, and inner device
    for attr in ("name", "device_name", "duid"):
        val = getattr(coord, attr, None)
        if val:
            haystacks.append(str(val).lower())
    dev = getattr(coord, "device", None) or getattr(coord, "roborock_device_info", None)
    if dev is not None:
        for attr in ("name", "model", "product", "duid"):
            val = getattr(dev, attr, None)
            if val:
                haystacks.append(str(val).lower())
        inner_dev = getattr(dev, "device", None)
        if inner_dev is not None:
            for attr in ("name", "duid"):
                val = getattr(inner_dev, attr, None)
                if val:
                    haystacks.append(str(val).lower())
    joined = " ".join(haystacks)
    return any(tok in joined for tok in tokens)


def _dig_map_objects(coord: Any, image_ent: Any | None) -> dict[str, Any]:
    """Defensively locate `MapData`, raw `.rr` bytes, PNG bytes, and room names.

    Performs a bounded breadth-first walk (depth <= 4) starting from
    `v1_properties.map_content`, the live `ImageEntity`, and the coordinator
    graph so map extraction remains resilient across Roborock library changes.

    Args:
        coord: Matched Roborock coordinator object (may be `None`).
        image_ent: Live HA `ImageEntity` for the robot's map (may be `None`).

    Returns:
        Dict with keys `map_data`, `raw_map_bytes`, `room_names` (`dict[int, str]`),
        `map_flag`, `image_bytes`, and `source` (class name or `"none"`).
    """
    out: dict[str, Any] = {
        "map_data": None,
        "raw_map_bytes": None,
        "room_names": {},
        "map_flag": None,
        "image_bytes": None,
        "source": "none",
    }

    # 1. Prioritize live v1_properties.map_content first (holds freshest MapData + PNG after refresh),
    # then inspect the live ImageEntity and remaining coordinator graph as fallback.
    candidates: list[Any] = []
    if coord is not None:
        dev = getattr(coord, "device", None)
        v1p = getattr(dev, "v1_properties", None) if dev is not None else None
        live_mc = getattr(v1p, "map_content", None) if v1p is not None else None
        if live_mc is not None:
            candidates.append(live_mc)

    if image_ent is not None:
        candidates.append(image_ent)
        for attr in ("coordinator", "_coordinator", "map_content", "_map_content", "map_data", "_map_data"):
            v = getattr(image_ent, attr, None)
            if v is not None:
                candidates.append(v)
        # Check map_flag on the image entity so multi-floor map dicts prefer the active floor
        for attr in ("map_flag", "_map_flag", "map_name", "_map_name"):
            v = getattr(image_ent, attr, None)
            if v is not None and out["map_flag"] is None and isinstance(v, int):
                out["map_flag"] = v

    if coord is not None:
        candidates.append(coord)
        for attr in ("data", "device", "api", "v1_properties", "map_coordinator", "maps"):
            v = getattr(coord, attr, None)
            if v is not None:
                candidates.append(v)

    # Walk up to 4 levels deep safely looking for MapData (has .calibration & .rooms & .image)
    visited: set[int] = set()
    queue: list[tuple[Any, int]] = [(c, 0) for c in candidates if c is not None]

    while queue:
        obj, depth = queue.pop(0)
        oid = id(obj)
        if oid in visited or depth > 4:
            continue
        visited.add(oid)

        # Check if obj IS a vacuum_map_parser MapData instance
        if hasattr(obj, "calibration") and callable(getattr(obj, "calibration")) and hasattr(obj, "image"):
            if out["map_data"] is None:
                out["map_data"] = obj
                out["source"] = type(obj).__name__

        # Check for raw RR bytes (RR header or gzip magic) or rendered PNG bytes
        if isinstance(obj, (bytes, bytearray)) and len(obj) > 64:
            b_val = bytes(obj)
            if (b_val[:2] in (b"RR", b"\x1f\x8b")) and out["raw_map_bytes"] is None:
                out["raw_map_bytes"] = b_val
            elif b_val[:4] == b"\x89PNG" and out["image_bytes"] is None:
                out["image_bytes"] = b_val
            continue

        # Check for RoborockMapContent (has image_content + map_data)
        mc_map_data = getattr(obj, "map_data", None)
        if mc_map_data is not None and id(mc_map_data) not in visited:
            queue.append((mc_map_data, depth + 1))
        mc_img = getattr(obj, "image_content", None)
        if isinstance(mc_img, (bytes, bytearray)) and len(mc_img) > 64:
            if bytes(mc_img[:4]) == b"\x89PNG" and out["image_bytes"] is None:
                out["image_bytes"] = bytes(mc_img)
            elif out["raw_map_bytes"] is None:
                out["raw_map_bytes"] = bytes(mc_img)

        # Traverse known map/room container attributes
        for attr in (
            "v1_properties",
            "maps",
            "map_content",
            "current_map_data",
            "cached_map",
            "raw_map",
            "map_info",
            "current_map_info",
            "rooms",
            "room_mapping",
            "_cached_image",
        ):
            sub = getattr(obj, attr, None)
            if sub is None:
                continue
            if attr == "rooms" and isinstance(sub, dict):
                # Could be dict[int, NamedRoomMapping] or dict[int, Room]
                for rk, rv in sub.items():
                    try:
                        rid = int(rk)
                    except (TypeError, ValueError):
                        continue
                    rname = getattr(rv, "name", None)
                    if rname and rid not in out["room_names"]:
                        out["room_names"][rid] = str(rname)
            if isinstance(sub, dict):
                # Prefer matching map_flag if available
                if out["map_flag"] is not None and out["map_flag"] in sub:
                    queue.insert(0, (sub[out["map_flag"]], depth + 1))
                for sv in sub.values():
                    if id(sv) not in visited:
                        queue.append((sv, depth + 1))
            elif isinstance(sub, (list, tuple)):
                for sv in sub[:10]:
                    if id(sv) not in visited:
                        queue.append((sv, depth + 1))
            elif id(sub) not in visited:
                queue.append((sub, depth + 1))

    return out


# --- Map Geometry & Room Polygon Extraction ---


def _extract_map_geometry_sync(
    map_data: Any | None,
    raw_map_bytes: bytes | None,
    room_names: dict[int, str],
    fallback_rooms: list[dict[str, Any]],
) -> dict[str, Any]:
    """Run CPU-bound PIL / `.rr` room polygon and coordinate extraction in an executor.

    Computes the vacuum-to-image affine calibration, extracts per-room SVG
    polygons (preferring raw `.rr` segment masks over RGB color segmentation,
    falling back to rectangular bounding boxes), de-overlaps room labels, and
    projects charger, vacuum pose, and no-go/no-mop polygons into image space.

    Args:
        map_data: Live `vacuum_map_parser` `MapData` object (or `None`).
        raw_map_bytes: Optional raw/gzipped `.rr` binary map payload.
        room_names: Mapping of integer Roborock segment ID to room name.
        fallback_rooms: Configured fallback room list (`[{"id", "name"}, ...]`).

    Returns:
        Interactive map geometry dict with keys `available`, `width`, `height`,
        `content_bounds` (when available), `calibration`, `calibration_points`
        (when available), `rooms`, `charger`, `vacuum`, `no_go_areas`,
        `no_mopping_areas`, and `shape_source` (when available).
    """
    fallback_by_id = {int(r["id"]): str(r["name"]) for r in fallback_rooms}
    merged_names = {**fallback_by_id, **room_names}

    # Return a minimal fallback room roster when no MapData is currently loaded
    if map_data is None:
        return {
            "available": False,
            "width": 0,
            "height": 0,
            "calibration": None,
            "rooms": [
                {
                    "id": int(r["id"]),
                    "name": str(r["name"]),
                    "icon": icon_for_room_name(str(r["name"])),
                    "color": ROOM_ACCENT_COLORS[idx % len(ROOM_ACCENT_COLORS)],
                    "label_x": None,
                    "label_y": None,
                    "bbox": None,
                    "paths": [],
                }
                for idx, r in enumerate(fallback_rooms)
            ],
            "charger": None,
            "vacuum": None,
            "no_go_areas": [],
            "no_mopping_areas": [],
        }

    # 1. Image dimensions
    img_obj = getattr(map_data, "image", None)
    pil_img = getattr(img_obj, "data", None) if img_obj is not None else None
    img_w = 0
    img_h = 0
    if pil_img is not None and hasattr(pil_img, "size"):
        img_w, img_h = int(pil_img.size[0]), int(pil_img.size[1])
    elif img_obj is not None and hasattr(img_obj, "size"):
        sz = img_obj.size
        img_w = int(getattr(sz, "x", 0) or 0)
        img_h = int(getattr(sz, "y", 0) or 0)

    # 2. Calibration points & exact affine matrices
    raw_cal = None
    try:
        raw_cal = map_data.calibration()
    except Exception:
        raw_cal = None
    affine = solve_affine_calibration(raw_cal)

    # 3. MapData.rooms bounding boxes in image coordinates
    md_rooms = getattr(map_data, "rooms", None) or {}
    room_boxes_img: dict[int, list[float]] = {}
    room_centers_img: dict[int, tuple[float, float]] = {}

    if isinstance(md_rooms, dict) and affine is not None:
        for rk, r_obj in md_rooms.items():
            try:
                rid = int(getattr(r_obj, "number", rk))
            except (TypeError, ValueError):
                continue
            rname = getattr(r_obj, "name", None)
            if rname:
                merged_names[rid] = str(rname)
            x0 = getattr(r_obj, "x0", None)
            y0 = getattr(r_obj, "y0", None)
            x1 = getattr(r_obj, "x1", None)
            y1 = getattr(r_obj, "y1", None)
            if None not in (x0, y0, x1, y1):
                box_img = roborock_zone_to_img_rect(x0, y0, x1, y1, affine)
                if box_img is not None:
                    room_boxes_img[rid] = box_img
            try:
                pt = r_obj.point() if hasattr(r_obj, "point") and callable(r_obj.point) else None
                if pt is not None:
                    px, py = apply_affine(affine["vac_to_img"], float(pt.x), float(pt.y))
                    room_centers_img[rid] = (round(px, 1), round(py, 1))
            except Exception:
                pass

    # 4. Extract pixel-accurate SVG polygons & visual interior centers
    shapes: dict[int, dict[str, Any]] = {}
    target_ids = set(merged_names.keys()) | set(room_boxes_img.keys())

    # Prefer raw .rr IMAGE block for exact per-pixel segment IDs without RGB palette collisions
    if raw_map_bytes and affine is not None and img_w > 0 and img_h > 0:
        rr_block = parse_rr_image_block(raw_map_bytes)
        if rr_block is not None:
            shapes = extract_room_shapes_from_rr(
                rr_block,
                affine,
                img_w,
                img_h,
                target_room_ids=target_ids or None,
            )

    # Fallback to rendered PIL RGB color segmentation inside room bounding boxes
    if not shapes and pil_img is not None and img_w > 0 and img_h > 0 and room_boxes_img:
        try:
            rgb_img = pil_img.convert("RGB")
            shapes = extract_room_shapes_from_rgb_grid(
                rgb_img.tobytes(),
                img_w,
                img_h,
                room_boxes_img,
            )
        except Exception as err:
            _LOGGER.debug("Roborock RGB room polygon fallback failed: %s", err)

    # 5. Build clean ordered rooms payload (fallback order first, then any newly discovered IDs)
    ordered_ids: list[int] = []
    for r in fallback_rooms:
        rid = int(r["id"])
        if rid not in ordered_ids:
            ordered_ids.append(rid)
    for rid in sorted(target_ids):
        if rid not in ordered_ids:
            ordered_ids.append(rid)

    rooms_out: list[dict[str, Any]] = []
    for idx, rid in enumerate(ordered_ids):
        name = format_room_name(merged_names.get(rid, f"Room {rid}"))
        sh = shapes.get(rid)
        bbox = (sh.get("bbox") if sh else None) or room_boxes_img.get(rid)
        paths = (sh.get("paths") if sh else None) or []
        label_x = sh.get("label_x") if sh else None
        label_y = sh.get("label_y") if sh else None
        if label_x is None or label_y is None:
            if rid in room_centers_img:
                label_x, label_y = room_centers_img[rid]
            elif bbox:
                label_x = round((bbox[0] + bbox[2]) / 2.0, 1)
                label_y = round((bbox[1] + bbox[3]) / 2.0, 1)
        if not paths and bbox:
            rect_path = f"M{bbox[0]:g},{bbox[1]:g}L{bbox[2]:g},{bbox[1]:g}L{bbox[2]:g},{bbox[3]:g}L{bbox[0]:g},{bbox[3]:g}Z"
            paths = [rect_path]
        rooms_out.append(
            {
                "id": rid,
                "name": name,
                "icon": icon_for_room_name(name),
                "color": ROOM_ACCENT_COLORS[idx % len(ROOM_ACCENT_COLORS)],
                "label_x": label_x,
                "label_y": label_y,
                "bbox": bbox,
                "paths": paths,
            }
        )

    # Nudge nearby room label anchors apart so dense floor plans stay legible
    deoverlap_room_labels(rooms_out)

    # 6. Charger & live vacuum markers in image pixel space
    charger_img = None
    vac_img = None
    if affine is not None:
        ch = getattr(map_data, "charger", None)
        if ch is not None and hasattr(ch, "x") and hasattr(ch, "y"):
            cx, cy = apply_affine(affine["vac_to_img"], float(ch.x), float(ch.y))
            charger_img = {"x": round(cx, 1), "y": round(cy, 1)}
        vp = getattr(map_data, "vacuum_position", None)
        if vp is not None and hasattr(vp, "x") and hasattr(vp, "y"):
            vx, vy = apply_affine(affine["vac_to_img"], float(vp.x), float(vp.y))
            raw_a = float(getattr(vp, "a", 0) or 0)
            vac_img = {
                "x": round(vx, 1),
                "y": round(vy, 1),
                "a": raw_a,
                "heading_svg": compute_svg_heading_deg(raw_a, affine),
            }

    # 7. No-go / No-mopping zones in image pixel space (if present)
    def _extract_areas(attr_name: str) -> list[list[list[float]]]:
        """Project 4-corner restricted zone polygons from vacuum space to image pixels.

        Args:
            attr_name: `MapData` attribute name (`"no_go_areas"` or
                `"no_mopping_areas"`).

        Returns:
            List of 4-vertex polygons (`[[x, y], ...]`) in rounded image pixel
            coordinates.
        """
        raw_areas = getattr(map_data, attr_name, None) or []
        out_areas: list[list[list[float]]] = []
        if affine is None:
            return out_areas
        for area in raw_areas:
            pts: list[list[float]] = []
            for p_idx in range(4):
                ax = getattr(area, f"x{p_idx}", None)
                ay = getattr(area, f"y{p_idx}", None)
                if ax is not None and ay is not None:
                    px, py = apply_affine(affine["vac_to_img"], float(ax), float(ay))
                    pts.append([round(px, 1), round(py, 1)])
            if len(pts) == 4:
                out_areas.append(pts)
        return out_areas

    content_bounds = compute_content_bounds(rooms_out, img_w, img_h, charger_img, vac_img)

    return {
        "available": bool(img_w > 0 and img_h > 0 and affine is not None),
        "width": img_w,
        "height": img_h,
        "content_bounds": content_bounds,
        "calibration": affine,
        "calibration_points": raw_cal or [],
        "rooms": rooms_out,
        "charger": charger_img,
        "vacuum": vac_img,
        "no_go_areas": _extract_areas("no_go_areas"),
        "no_mopping_areas": _extract_areas("no_mopping_areas"),
        "shape_source": "rr" if (raw_map_bytes and shapes) else ("rgb" if shapes else "bbox"),
    }


# --- Persistent Storage (Saved Zones & Schedules) ---


async def _load_store(hass: HomeAssistant) -> dict[str, Any]:
    """Load and normalize saved zones, schedules, and dock guard state from storage.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Normalized store dict with keys `saved_zones`, `schedules`, and
        `dock_guard`, each keyed by robot ID.
    """
    raw = await async_load_storage_json(hass, STORAGE_FILE, dict)
    if not isinstance(raw, dict):
        raw = {}
    return {
        "saved_zones": normalize_saved_zones(raw.get("saved_zones")),
        "schedules": normalize_schedules(raw.get("schedules")),
        "dock_guard": normalize_dock_guard(raw.get("dock_guard")),
    }


async def _save_store(hass: HomeAssistant, store: dict[str, Any]) -> None:
    """Atomically persist normalized zones, schedules, and dock guard state.

    Args:
        hass: Active Home Assistant instance.
        store: Store dict containing `saved_zones`, `schedules`, and `dock_guard`.

    Returns:
        None. Writes `.storage/home_hub.cleaning_hub.json` with an `updated_at`
        Unix timestamp.
    """
    payload = {
        "saved_zones": normalize_saved_zones(store.get("saved_zones")),
        "schedules": normalize_schedules(store.get("schedules")),
        "dock_guard": normalize_dock_guard(store.get("dock_guard")),
        "updated_at": int(time.time()),
    }
    await async_save_storage_json(hass, STORAGE_FILE, payload)


async def _load_saved_zones(hass: HomeAssistant) -> dict[str, list[dict[str, Any]]]:
    """Return persisted per-robot saved rectangular cleaning zones.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Dict mapping robot key (`"downstairs"`, `"upstairs"`) to its list of
        saved zone dicts.
    """
    return (await _load_store(hass))["saved_zones"]


async def _save_saved_zones(hass: HomeAssistant, zones: dict[str, list[dict[str, Any]]]) -> None:
    """Update only `saved_zones` in storage while preserving schedules and dock guard.

    Args:
        hass: Active Home Assistant instance.
        zones: Per-robot saved zone mapping to normalize and save.

    Returns:
        None.
    """
    store = await _load_store(hass)
    store["saved_zones"] = normalize_saved_zones(zones)
    await _save_store(hass, store)


# --- Vacuum & Dock Settings Sync ---


def _get_v1_properties(hass: HomeAssistant, robot_key: str) -> Any | None:
    """Return the live Roborock `v1_properties` trait container for a robot, if loaded.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        The matched coordinator's `device.v1_properties` object, or `None`.
    """
    coords = _find_roborock_coordinators(hass)
    coord = next((c for c in coords if _coordinator_matches_robot(c, robot_key)), None)
    if coord is None:
        return None
    dev = getattr(coord, "device", None)
    return getattr(dev, "v1_properties", None) if dev is not None else None


def _get_robot_capabilities(hass: HomeAssistant, robot_key: str) -> dict[str, bool]:
    """Return hardware-detected per-robot dock/water capabilities from `device_features`.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        Dict with boolean flags `can_drain_water` and `can_hot_wash`.
    """
    v1p = _get_v1_properties(hass, robot_key)
    df = getattr(v1p, "device_features", None) if v1p is not None else None
    can_drain_water = bool(
        df is not None
        and (
            getattr(df, "is_left_water_drain_supported", False)
            or getattr(df, "is_pumping_water_supported", False)
        )
    )
    can_hot_wash = bool(df is not None and getattr(df, "is_hot_wash_towel_supported", False))
    return {
        "can_drain_water": can_drain_water,
        "can_hot_wash": can_hot_wash,
    }


def _read_trait_bool(trait: Any, attr: str = "is_on") -> bool | None:
    """Safely read a boolean flag from a Roborock trait property or zero-arg predicate.

    Args:
        trait: Roborock trait object (may be `None`).
        attr: Attribute or method name to inspect (default `"is_on"`).

    Returns:
        Boolean value if present, or `None` when the trait or attribute is missing.
    """
    if trait is None or not hasattr(trait, attr):
        return None
    val = getattr(trait, attr)
    return bool(val()) if callable(val) else bool(val)


async def _get_robot_settings_and_schedules(
    hass: HomeAssistant,
    robot_key: str,
) -> dict[str, Any]:
    """Pull live Roborock settings, app timers, routines, and Home Hub schedules.

    Starts from HA entity state defaults, overlays trait-cached Roborock
    `v1_properties` values, queries direct local RPCs (dryer, carpet,
    collision avoidance, local/server timers) plus optional cloud schedule
    definitions, and bundles persisted Home Hub schedules and saved zones.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        Dict with keys `robot`, `settings`, `schedules`, `saved_zones`,
        `app_timers`, and `routines`.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    v1p = _get_v1_properties(hass, robot_key)
    store = await _load_store(hass)

    def _ha_state(eid: str, fallback: str = "") -> str:
        """Read an HA entity state string, returning `fallback` when unavailable.

        Args:
            eid: Home Assistant entity ID.
            fallback: Default value if the entity is missing.

        Returns:
            Entity state string or `fallback`.
        """
        st = hass.states.get(eid)
        return st.state if st is not None else fallback

    # Base settings with safe HA entity fallbacks
    dnd_begin_str = parse_hhmm(_ha_state(cfg["dnd_begin"], "22:00"), "22:00")
    dnd_end_str = parse_hhmm(_ha_state(cfg["dnd_end"], "07:00"), "07:00")
    try:
        vol_val = int(round(float(_ha_state(cfg["volume_number"], "90"))))
    except ValueError:
        vol_val = 90

    settings: dict[str, Any] = {
        "carpet_boost": None,
        "carpet_clean_mode": None,
        "collision_avoid": None,
        "led_status": None,
        "child_lock": _ha_state(cfg["child_lock_switch"], "off") == "on",
        "sound_volume": vol_val,
        "dnd": {
            "enabled": _ha_state(cfg["dnd_switch"], "off") == "on",
            "start": dnd_begin_str,
            "end": dnd_end_str,
        },
        "valley_timer": {
            "enabled": False,
            "start": "23:00",
            "end": "07:00",
        },
        "wash_towel_mode": None,
        "wash_towel_options": ["smart", "light", "balanced", "deep"],
        "smart_wash": {
            "by_room": False,
            "interval_sec": 900,
        },
        "mop_dryer_auto": None,
        "mop_dryer_duration": 10800,
        "dock_empty_mode": _ha_state(cfg["dock_empty_select"], "max"),
        "can_drain_water": _get_robot_capabilities(hass, robot_key)["can_drain_water"],
        "dock_guard": dict(store["dock_guard"].get(robot_key, {})),
    }

    app_timers: list[dict[str, Any]] = []
    routines: list[dict[str, Any]] = []

    if v1p is not None:
        # 1. Trait-cached live settings (DND, child lock, LED, volume, valley timer, mop wash/dry)
        dnd_t = getattr(v1p, "dnd", None)
        if dnd_t is not None and hasattr(dnd_t, "as_dict"):
            try:
                dd = dnd_t.as_dict()
                if isinstance(dd, dict):
                    settings["dnd"] = {
                        "enabled": bool(dd.get("enabled")),
                        "start": f"{int(dd.get('startHour', 22)):02d}:{int(dd.get('startMinute', 0)):02d}",
                        "end": f"{int(dd.get('endHour', 7)):02d}:{int(dd.get('endMinute', 0)):02d}",
                    }
            except Exception:
                pass

        cl_val = _read_trait_bool(getattr(v1p, "child_lock", None))
        if cl_val is not None:
            settings["child_lock"] = cl_val

        led_val = _read_trait_bool(getattr(v1p, "led_status", None))
        if led_val is not None:
            settings["led_status"] = led_val

        vol_t = getattr(v1p, "sound_volume", None)
        if vol_t is not None and getattr(vol_t, "volume", None) is not None:
            try:
                settings["sound_volume"] = int(vol_t.volume)
            except (TypeError, ValueError):
                pass

        vt_t = getattr(v1p, "valley_electricity_timer", None)
        if vt_t is not None and hasattr(vt_t, "as_dict"):
            try:
                vd = vt_t.as_dict()
                if isinstance(vd, dict):
                    sh = int(vd.get("startHour", 23) or 0)
                    sm = int(vd.get("startMinute", 0) or 0)
                    eh = int(vd.get("endHour", 7) or 0)
                    em = int(vd.get("endMinute", 0) or 0)
                    enabled = bool(vd.get("enabled"))
                    settings["valley_timer"] = {
                        "enabled": enabled,
                        "start": f"{sh:02d}:{sm:02d}" if (enabled or sh or eh) else "23:00",
                        "end": f"{eh:02d}:{em:02d}" if (enabled or sh or eh) else "07:00",
                    }
            except Exception:
                pass

        wt_t = getattr(v1p, "wash_towel_mode", None)
        if wt_t is not None:
            try:
                wm = getattr(wt_t, "wash_mode", None)
                if wm is not None:
                    settings["wash_towel_mode"] = str(getattr(wm, "name", wm)).lower()
                opts = getattr(wt_t, "wash_towel_mode_options", None)
                if isinstance(opts, (list, tuple)) and opts:
                    settings["wash_towel_options"] = [str(o).lower() for o in opts]
            except Exception:
                pass

        sw_t = getattr(v1p, "smart_wash_params", None)
        if sw_t is not None and hasattr(sw_t, "as_dict"):
            try:
                sd = sw_t.as_dict()
                if isinstance(sd, dict):
                    settings["smart_wash"] = {
                        "by_room": bool(sd.get("smartWash")),
                        "interval_sec": int(sd.get("washInterval") or 900),
                    }
            except Exception:
                pass

        md_t = getattr(v1p, "mop_dryer", None)
        if md_t is not None:
            try:
                if getattr(md_t, "status", None) is None and hasattr(md_t, "refresh"):
                    await md_t.refresh()
                if getattr(md_t, "status", None) is not None:
                    settings["mop_dryer_auto"] = bool(md_t.status)
                else:
                    md_val = _read_trait_bool(md_t)
                    if md_val is not None:
                        settings["mop_dryer_auto"] = md_val
                on_prof = getattr(md_t, "on", None)
                dt_val = getattr(on_prof, "dry_time", None) if on_prof is not None else None
                if dt_val is not None:
                    settings["mop_dryer_duration"] = int(dt_val)
            except Exception:
                pass

        # 2. Direct Roborock local commands for carpet, obstacle avoidance, dryer & timers
        cmd_t = getattr(v1p, "command", None)
        if cmd_t is not None and hasattr(cmd_t, "send"):
            try:
                ds = await cmd_t.send("app_get_dryer_setting")
                if isinstance(ds, dict) and "status" in ds:
                    settings["mop_dryer_auto"] = bool(int(ds.get("status") or 0))
                    on_d = ds.get("on")
                    if isinstance(on_d, dict) and on_d.get("dry_time"):
                        settings["mop_dryer_duration"] = int(on_d["dry_time"])
            except Exception:
                pass
            try:
                cm = await cmd_t.send("get_carpet_mode")
                if isinstance(cm, list) and cm and isinstance(cm[0], dict):
                    settings["carpet_boost"] = bool(cm[0].get("enable"))
            except Exception:
                pass
            try:
                ccm = await cmd_t.send("get_carpet_clean_mode")
                if isinstance(ccm, list) and ccm and isinstance(ccm[0], dict):
                    code = int(ccm[0].get("carpet_clean_mode", 1))
                    settings["carpet_clean_mode"] = CARPET_CLEAN_MODE_LABELS.get(code, "rise")
            except Exception:
                pass
            try:
                ca = await cmd_t.send("get_collision_avoid_status")
                if isinstance(ca, dict) and "status" in ca:
                    settings["collision_avoid"] = bool(ca.get("status"))
            except Exception:
                pass
            local_t = None
            server_t = None
            cloud_scheds: list[dict[str, Any]] = []
            try:
                local_t = await cmd_t.send("get_timer")
            except Exception:
                pass
            try:
                server_t = await cmd_t.send("get_server_timer")
            except Exception:
                pass
            # Fetch full Roborock cloud schedule definitions (cron, rooms, suction, mop)
            rt_t = getattr(v1p, "routines", None)
            wapi = getattr(rt_t, "_web_api", None) if rt_t is not None else None
            inner_api = getattr(wapi, "_web_api", None) if wapi is not None else None
            user_data = getattr(wapi, "_user_data", None) if wapi is not None else None
            dev_id = getattr(rt_t, "_device_id", None) if rt_t is not None else None
            if inner_api is not None and hasattr(inner_api, "get_schedules") and user_data and dev_id:
                try:
                    raw_cs = await inner_api.get_schedules(user_data, dev_id)
                    if isinstance(raw_cs, list):
                        for item in raw_cs:
                            if hasattr(item, "as_dict"):
                                cloud_scheds.append(item.as_dict())
                            elif isinstance(item, dict):
                                cloud_scheds.append(item)
                except Exception as err:
                    _LOGGER.debug("Roborock cloud get_schedules skipped for %s: %s", robot_key, err)
            app_timers = parse_roborock_timers(local_t, server_t, cloud_scheds)

        # 3. Roborock App Routines
        rt_t = getattr(v1p, "routines", None)
        if rt_t is not None and hasattr(rt_t, "get_routines"):
            try:
                r_list = await rt_t.get_routines()
                for item in r_list or []:
                    routines.append(
                        {
                            "id": getattr(item, "id", None),
                            "name": str(getattr(item, "name", "Routine")),
                            "enabled": bool(getattr(item, "enabled", True)),
                        }
                    )
            except Exception:
                pass

    return {
        "robot": robot_key,
        "settings": settings,
        "schedules": store["schedules"].get(robot_key, []),
        "saved_zones": store["saved_zones"].get(robot_key, []),
        "app_timers": app_timers,
        "routines": routines,
    }


async def _apply_robot_setting(
    hass: HomeAssistant,
    robot_key: str,
    setting: str,
    value: Any,
    payload: dict[str, Any],
) -> tuple[bool, str]:
    """Write a single vacuum or dock setting live to the target Roborock.

    Routes each supported `setting` key to the appropriate transport: direct
    local RPC (`carpet_boost`, `carpet_clean_mode`, `collision_avoid`,
    `smart_wash`, `mop_dryer`, `mop_dryer_duration`, `dnd`, `valley_timer`),
    Roborock trait (`led_status`, `wash_towel_mode`), HA entity service
    (`child_lock`, `sound_volume`, `dock_empty_mode`), or local Home Hub state
    (`dock_guard`).

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        setting: Lowercase setting identifier to update.
        value: Primary setting value from the request.
        payload: Full parsed request payload for multi-field settings (such as
            `smart_wash`, `dnd`, `valley_timer`, `mop_dryer`).

    Returns:
        Tuple of `(ok, message)` describing whether the setting was applied.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    v1p = _get_v1_properties(hass, robot_key)
    cmd_t = getattr(v1p, "command", None) if v1p is not None else None

    # Carpet & navigation RPC settings
    if setting == "carpet_boost":
        if cmd_t is None:
            return False, "Roborock local command interface unavailable"
        en = 1 if bool(value) else 0
        await cmd_t.send(
            "set_carpet_mode",
            [{"enable": en, "current_integral": 1000, "current_high": 500, "current_low": 1000, "stall_time": 10}],
        )
        return True, f"Carpet Boost {'ON' if en else 'OFF'}"

    if setting == "carpet_clean_mode":
        if cmd_t is None:
            return False, "Roborock local command interface unavailable"
        key = str(value or "").strip().lower()
        code = CARPET_CLEAN_MODE_CODES.get(key)
        if code is None:
            return False, f"Unknown carpet clean mode: {key}"
        await cmd_t.send("set_carpet_clean_mode", {"carpet_clean_mode": code})
        return True, f"Carpet behavior set to {key}"

    if setting == "collision_avoid":
        if cmd_t is None:
            return False, "Roborock local command interface unavailable"
        st_val = 1 if bool(value) else 0
        await cmd_t.send("set_collision_avoid_status", {"status": st_val})
        return True, f"Obstacle Avoidance {'ON' if st_val else 'OFF'}"

    # Hardware indicator, child lock, voice volume, and auto-empty dock mode
    if setting == "led_status":
        led_t = getattr(v1p, "led_status", None) if v1p is not None else None
        if led_t is None:
            return False, "LED status trait unavailable"
        if bool(value):
            await led_t.enable()
        else:
            await led_t.disable()
        if hasattr(led_t, "refresh"):
            await led_t.refresh()
        return True, f"Status Light {'ON' if bool(value) else 'OFF'}"

    if setting == "child_lock":
        en = bool(value)
        await hass.services.async_call(
            "switch",
            "turn_on" if en else "turn_off",
            {"entity_id": cfg["child_lock_switch"]},
            blocking=True,
        )
        return True, f"Dock Child Lock {'ON' if en else 'OFF'}"

    if setting == "sound_volume":
        vol = max(0, min(100, int(round(float(value)))))
        await hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": cfg["volume_number"], "value": vol},
            blocking=True,
        )
        return True, f"Voice volume set to {vol}%"

    if setting == "dock_empty_mode":
        opt = str(value or "").strip().lower()
        if opt not in ("smart", "light", "balanced", "max"):
            return False, f"Invalid dock empty mode: {opt}"
        await hass.services.async_call(
            "select",
            "select_option",
            {"entity_id": cfg["dock_empty_select"], "option": opt},
            blocking=True,
        )
        return True, f"Auto-Empty mode set to {opt}"

    # Mop washing & heated drying dock settings
    if setting == "wash_towel_mode":
        wt_t = getattr(v1p, "wash_towel_mode", None) if v1p is not None else None
        if wt_t is None or not hasattr(wt_t, "set_wash_towel_mode"):
            return False, "Mop wash mode trait unavailable"
        mode = str(value or "").strip().lower()
        await wt_t.set_wash_towel_mode(mode)
        if hasattr(wt_t, "refresh"):
            await wt_t.refresh()
        return True, f"Mop wash mode set to {mode}"

    if setting == "smart_wash":
        if cmd_t is None:
            return False, "Roborock local command interface unavailable"
        by_room = bool(payload.get("by_room", False))
        interval_sec = int(payload.get("interval_sec", 900) or 900)
        interval_sec = max(600, min(1800, interval_sec))
        await cmd_t.send("set_smart_wash_params", {"smart_wash": 1 if by_room else 0, "wash_interval": interval_sec})
        sw_t = getattr(v1p, "smart_wash_params", None)
        if sw_t is not None and hasattr(sw_t, "refresh"):
            await sw_t.refresh()
        return True, "Mop wash interval updated"

    if setting in ("mop_dryer", "mop_dryer_duration"):
        md_t = getattr(v1p, "mop_dryer", None) if v1p is not None else None
        if cmd_t is not None and hasattr(cmd_t, "send"):
            # Read-modify-write full dryer profile: firmware rejects partial payloads or resets omitted fields
            cur_ds: dict[str, Any] = {}
            try:
                got = await cmd_t.send("app_get_dryer_setting")
                if isinstance(got, dict):
                    cur_ds = dict(got)
            except Exception:
                cur_ds = {}
            on_prof = dict(cur_ds.get("on") or {}) if isinstance(cur_ds.get("on"), dict) else {}
            off_prof = dict(cur_ds.get("off") or {}) if isinstance(cur_ds.get("off"), dict) else {}
            on_prof.setdefault("cliff_on", 1000)
            on_prof.setdefault("cliff_off", 1000)
            on_prof.setdefault("count", 10)
            on_prof.setdefault("dry_time", 10800)
            off_prof.setdefault("cliff_on", 500)
            off_prof.setdefault("cliff_off", 500)
            off_prof.setdefault("count", 10)

            if setting == "mop_dryer":
                en = 1 if bool(value) else 0
                if payload.get("duration"):
                    on_prof["dry_time"] = max(7200, min(14400, int(payload["duration"])))
                new_ds = {"status": en, "on": on_prof, "off": off_prof}
                await cmd_t.send("app_set_dryer_setting", new_ds)
                if md_t is not None and hasattr(md_t, "refresh"):
                    await md_t.refresh()
                return True, f"Auto Drying {'ON' if en else 'OFF'}"

            dur = int(value or 10800)
            if dur not in (7200, 10800, 14400):
                return False, f"Invalid drying duration: {dur}"
            on_prof["dry_time"] = dur
            cur_status = int(cur_ds.get("status", 1))
            new_ds = {"status": cur_status, "on": on_prof, "off": off_prof}
            await cmd_t.send("app_set_dryer_setting", new_ds)
            if md_t is not None and hasattr(md_t, "refresh"):
                await md_t.refresh()
            hrs = dur // 3600
            return True, f"Drying duration set to {hrs}h"

        if md_t is None or setting != "mop_dryer":
            return False, "Mop dryer trait unavailable"
        if bool(value):
            await md_t.enable()
        else:
            await md_t.disable()
        if hasattr(md_t, "refresh"):
            await md_t.refresh()
        return True, f"Auto Drying {'ON' if bool(value) else 'OFF'}"

    # Quiet-hours (DND), off-peak valley charging, and Home Hub Silent Auto-Redock guard
    if setting == "dnd":
        enabled = bool(payload.get("enabled", value))
        start_s = parse_hhmm(payload.get("start"), "22:00")
        end_s = parse_hhmm(payload.get("end"), "07:00")
        sh, sm = (int(x) for x in start_s.split(":"))
        eh, em = (int(x) for x in end_s.split(":"))
        if cmd_t is not None:
            if enabled:
                await cmd_t.send("set_dnd_timer", [sh, sm, eh, em])
            else:
                await cmd_t.send("close_dnd_timer")
            dnd_t = getattr(v1p, "dnd", None)
            if dnd_t is not None and hasattr(dnd_t, "refresh"):
                await dnd_t.refresh()
        else:
            await hass.services.async_call(
                "switch",
                "turn_on" if enabled else "turn_off",
                {"entity_id": cfg["dnd_switch"]},
                blocking=True,
            )
            await hass.services.async_call(
                "time", "set_value", {"entity_id": cfg["dnd_begin"], "time": f"{start_s}:00"}, blocking=True
            )
            await hass.services.async_call(
                "time", "set_value", {"entity_id": cfg["dnd_end"], "time": f"{end_s}:00"}, blocking=True
            )
        return True, f"Do Not Disturb {'ON' if enabled else 'OFF'} ({start_s}–{end_s})"

    if setting == "valley_timer":
        vt_t = getattr(v1p, "valley_electricity_timer", None) if v1p is not None else None
        if cmd_t is None and vt_t is None:
            return False, "Off-peak charging timer unavailable"
        enabled = bool(payload.get("enabled", value))
        start_s = parse_hhmm(payload.get("start"), "23:00")
        end_s = parse_hhmm(payload.get("end"), "07:00")
        sh, sm = (int(x) for x in start_s.split(":"))
        eh, em = (int(x) for x in end_s.split(":"))
        if enabled and cmd_t is not None:
            await cmd_t.send("set_valley_electricity_timer", [sh, sm, eh, em])
        elif not enabled and vt_t is not None and hasattr(vt_t, "disable"):
            await vt_t.disable()
        elif not enabled and cmd_t is not None:
            await cmd_t.send("close_valley_electricity_timer")
        if vt_t is not None and hasattr(vt_t, "refresh"):
            await vt_t.refresh()
        return True, f"Off-Peak Charging {'ON' if enabled else 'OFF'}"

    if setting == "dock_guard":
        enabled = bool(payload.get("enabled", value))
        ok, msg, _ = await _set_robot_dock_guard(hass, robot_key, enabled)
        return ok, msg

    return False, f"Unsupported setting: {setting}"


# --- Local Cleaning Scheduler & Background Loop ---


async def _execute_schedule(
    hass: HomeAssistant,
    robot_key: str,
    sched: dict[str, Any],
    saved_zones: list[dict[str, Any]],
) -> tuple[bool, str]:
    """Dispatch a single room or saved-zone schedule to the target Roborock.

    Optionally updates the robot's cleaning mode `select.*` entity before
    sending either `app_zoned_clean` (for saved rectangular zones) or
    `app_segment_clean` (for room segment IDs) via `vacuum.send_command`.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        sched: Normalized schedule dictionary (`target_type`, `room_ids`,
            `zone_ids`, `passes`, `cleaning_mode`, `name`).
        saved_zones: List of saved zone dicts for `robot_key`.

    Returns:
        Tuple of `(ok, message)` describing dispatch outcome.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    # Apply optional cleaning mode (e.g., vac/mop preset) prior to launching the clean
    cleaning_mode = str(sched.get("cleaning_mode") or "").strip().lower()
    if cleaning_mode:
        try:
            await hass.services.async_call(
                "select",
                "select_option",
                {"entity_id": cfg["cleaning_mode_select"], "option": cleaning_mode},
                blocking=True,
            )
        except Exception as err:
            _LOGGER.debug("Schedule cleaning mode select failed: %s", err)

    passes = max(1, min(3, int(sched.get("passes") or 1)))
    target_type = sched.get("target_type", "rooms")

    # Zone-based schedule: resolve saved zone IDs to [x1, y1, x2, y2, passes] rects
    if target_type == "zones":
        zone_map = {z["id"]: z for z in saved_zones if isinstance(z, dict) and z.get("id")}
        params: list[list[int]] = []
        for zid in sched.get("zone_ids") or []:
            z = zone_map.get(zid)
            if z and isinstance(z.get("rect"), list) and len(z["rect"]) == 4:
                r = z["rect"]
                params.append([int(r[0]), int(r[1]), int(r[2]), int(r[3]), passes])
        if not params:
            return False, "No valid saved zones found for this schedule"
        await hass.services.async_call(
            "vacuum",
            "send_command",
            {"entity_id": cfg["vacuum_entity"], "command": "app_zoned_clean", "params": params},
            blocking=True,
        )
        return True, f"Started {sched.get('name', 'Schedule')} ({len(params)} zone(s), {passes}×)"

    # Room-based schedule: send Roborock segment IDs with single- or multi-pass encoding
    segments = [int(rid) for rid in (sched.get("room_ids") or [])]
    if not segments:
        return False, "No rooms selected for this schedule"
    # Roborock app_segment_clean takes a flat list for 1 pass, or a dict wrapper when repeat > 1
    seg_params: Any = [{"segments": segments, "repeat": passes}] if passes > 1 else segments
    await hass.services.async_call(
        "vacuum",
        "send_command",
        {"entity_id": cfg["vacuum_entity"], "command": "app_segment_clean", "params": seg_params},
        blocking=True,
    )
    return True, f"Started {sched.get('name', 'Schedule')} ({len(segments)} room(s), {passes}×)"


async def _run_scheduler_tick(hass: HomeAssistant) -> int:
    """Evaluate all enabled local cleaning schedules for the current local minute.

    Loads persisted schedules from `.storage/home_hub.cleaning_hub.json`, fires
    each matching schedule once per calendar day (updating `last_run_date`), and
    saves the store when at least one schedule executes.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Count of schedules dispatched during this tick.
    """
    now = now_ny()
    # Convert Python weekday (Mon=0..Sun=6) to UI convention (Sun=0..Sat=6)
    weekday_sun0 = (now.weekday() + 1) % 7
    hhmm = now.strftime("%H:%M")
    ymd = now.strftime("%Y-%m-%d")

    store = await _load_store(hass)
    fired = 0
    changed = False

    # Evaluate both downstairs and upstairs schedule lists independently
    for robot_key in ("downstairs", "upstairs"):
        scheds = store["schedules"].get(robot_key, [])
        zones = store["saved_zones"].get(robot_key, [])
        for sch in scheds:
            if schedule_matches_moment(sch, weekday_sun0, hhmm, ymd):
                try:
                    ok, msg = await _execute_schedule(hass, robot_key, sch, zones)
                    if ok:
                        sch["last_run_date"] = ymd
                        changed = True
                        fired += 1
                        _LOGGER.info("Cleaning schedule fired (%s): %s", robot_key, msg)
                except Exception as err:
                    _LOGGER.warning("Cleaning schedule failed (%s/%s): %s", robot_key, sch.get("id"), err)

    if changed:
        await _save_store(hass, store)
    return fired


# --- Silent Auto-Redock (Dock Disconnect Glitch Guard) ---


async def _set_robot_volume_silent_safe(hass: HomeAssistant, robot_key: str, volume: int) -> None:
    """Set robot voice prompt volume via HA `number.set_value` with direct RPC fallback.

    Clamps `volume` to `[0, 100]` and silently ignores transport failures so
    background dock-guard ticks never crash.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        volume: Desired voice prompt volume percentage (`0`–`100`).

    Returns:
        None.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    vol = max(0, min(100, int(volume)))
    # Primary path: HA number entity service
    try:
        await hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": cfg["volume_number"], "value": vol},
            blocking=True,
        )
        return
    except Exception:
        pass
    # Fallback path: direct Roborock local RPC
    v1p = _get_v1_properties(hass, robot_key)
    cmd_t = getattr(v1p, "command", None) if v1p is not None else None
    if cmd_t is not None and hasattr(cmd_t, "send"):
        try:
            await cmd_t.send("change_sound_volume", [vol])
        except Exception:
            pass


def _read_current_robot_volume(hass: HomeAssistant, robot_key: str) -> int | None:
    """Read the current integer voice volume (`0`–`100`) from HA state or live trait.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        Clamped integer volume (`0`–`100`), or `None` if unavailable.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    st = hass.states.get(cfg["volume_number"])
    if st is not None:
        try:
            return max(0, min(100, int(round(float(st.state)))))
        except (TypeError, ValueError):
            pass
    v1p = _get_v1_properties(hass, robot_key)
    vol_t = getattr(v1p, "sound_volume", None) if v1p is not None else None
    if vol_t is not None and getattr(vol_t, "volume", None) is not None:
        try:
            return max(0, min(100, int(vol_t.volume)))
        except (TypeError, ValueError):
            pass
    return None


async def _run_dock_guard_tick(
    hass: HomeAssistant,
    target_robot: str | None = None,
    bypass_cooldown: bool = False,
) -> int:
    """Silently return dock-guard-enabled robots back to base whenever disconnected.

    Keeps guarded robots muted (`0%` volume), evaluates `should_dock_guard_redock`
    against live vacuum/charging/error entities, enforces `DOCK_GUARD_COOLDOWN_SEC`
    (unless `bypass_cooldown=True`), calls `vacuum.return_to_base`, and persists
    incremented `redock_count` / `last_redock_at` counters to storage.

    Args:
        hass: Active Home Assistant instance.
        target_robot: Optional single robot key to check; checks both robots if `None`.
        bypass_cooldown: When True, dispatch immediately regardless of cooldown
            (used when toggling Dock Guard ON).

    Returns:
        Number of `vacuum.return_to_base` commands dispatched during this tick.
    """
    store = await _load_store(hass)
    dg_map = store["dock_guard"]
    domain_data = get_domain_data(hass)
    runtime = domain_data.setdefault("cleaning_dock_guard_runtime", {})
    now = time.time()
    dispatched = 0
    changed = False

    robots = (target_robot,) if target_robot in ROBOT_CONFIGS else ("downstairs", "upstairs")
    for rk in robots:
        entry = dg_map.get(rk)
        if not isinstance(entry, dict) or not entry.get("enabled"):
            continue
        cfg = ROBOT_CONFIGS[rk]
        vac_st = hass.states.get(cfg["vacuum_entity"])
        stat_st = hass.states.get(cfg.get("status_sensor", ""))
        chg_st = hass.states.get(cfg.get("charging_binary", ""))
        cln_st = hass.states.get(cfg.get("cleaning_binary", ""))
        err_st = hass.states.get(cfg.get("vacuum_error_sensor", ""))

        # Keep robot voice volume muted to 0% while Silent Auto-Redock is active
        cur_vol = _read_current_robot_volume(hass, rk)
        if cur_vol is not None and cur_vol > 0:
            await _set_robot_volume_silent_safe(hass, rk, 0)

        # Skip if the robot is charging normally, actively cleaning, or already returning
        should_redock, reason = should_dock_guard_redock(
            vac_st.state if vac_st is not None else None,
            stat_st.state if stat_st is not None else None,
            chg_st.state if chg_st is not None else None,
            cln_st.state if cln_st is not None else None,
            err_st.state if err_st is not None else None,
        )
        if not should_redock:
            continue

        # Throttle repeated return_to_base commands so dock glitches don't spam the vacuum
        last_try = float(runtime.get(rk) or 0.0)
        if not bypass_cooldown and (now - last_try) < DOCK_GUARD_COOLDOWN_SEC:
            continue

        runtime[rk] = now
        try:
            await hass.services.async_call(
                "vacuum",
                "return_to_base",
                {"entity_id": cfg["vacuum_entity"]},
                blocking=True,
            )
            entry["redock_count"] = int(entry.get("redock_count") or 0) + 1
            entry["last_redock_at"] = int(now)
            changed = True
            dispatched += 1
            _LOGGER.info("Silent Auto-Redock dispatched for %s (reason=%s, count=%d)", rk, reason, entry["redock_count"])
        except Exception as err:
            _LOGGER.warning("Silent Auto-Redock failed for %s: %s", rk, err)

    if changed:
        await _save_store(hass, store)
    return dispatched


async def _set_robot_dock_guard(
    hass: HomeAssistant,
    robot_key: str,
    enabled: bool,
) -> tuple[bool, str, dict[str, dict[str, Any]]]:
    """Enable or disable Silent Auto-Redock for one robot, managing mute/restore volume.

    On enable: snapshots the current non-zero volume into `saved_volume`, resets
    redock counters if newly enabled, persists state, mutes the robot to `0%`,
    and triggers an immediate dock-guard tick bypassing cooldown.
    On disable: persists `enabled=False` and restores `saved_volume`.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        enabled: Desired Silent Auto-Redock state.

    Returns:
        Tuple of `(ok, message, dock_guard_map)` where `dock_guard_map` is the
        updated per-robot dock guard dictionary from storage.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    store = await _load_store(hass)
    entry = store["dock_guard"][robot_key]

    if enabled:
        # Preserve current audible volume so disabling Dock Guard restores it accurately
        cur_vol = _read_current_robot_volume(hass, robot_key)
        if cur_vol is not None and cur_vol > 0:
            entry["saved_volume"] = cur_vol
        elif int(entry.get("saved_volume") or 0) <= 0:
            entry["saved_volume"] = 90
        if not entry.get("enabled"):
            entry["redock_count"] = 0
            entry["last_redock_at"] = 0
        entry["enabled"] = True
        await _save_store(hass, store)
        await _set_robot_volume_silent_safe(hass, robot_key, 0)
        # Immediately return to dock if already disconnected when toggled ON
        await _run_dock_guard_tick(hass, target_robot=robot_key, bypass_cooldown=True)
        store = await _load_store(hass)
        return (
            True,
            f"Silent Auto-Redock ON for {cfg['name']} (muted; saved {entry['saved_volume']}% vol)",
            store["dock_guard"],
        )

    # Disabling: persist off state and restore the previously saved voice volume
    entry["enabled"] = False
    restore_vol = int(entry.get("saved_volume") or 90)
    await _save_store(hass, store)
    if restore_vol > 0:
        await _set_robot_volume_silent_safe(hass, robot_key, restore_vol)
    return (
        True,
        f"Silent Auto-Redock OFF for {cfg['name']} (restored volume to {restore_vol}%)",
        store["dock_guard"],
    )


def _ensure_cleaning_scheduler(hass: HomeAssistant) -> None:
    """Start or upgrade the unified background loop for Dock Guard and local schedules.

    Runs `_run_dock_guard_tick` every `DOCK_GUARD_POLL_SEC` (10s) and
    `_run_scheduler_tick` every 3rd tick (30s). Cancels any older task when
    `SCHEDULER_LOOP_VERSION` changes across `?reload=1` hot-reloads.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        None. Stores task handle and version under `hass.data[DOMAIN]`.
    """
    domain_data = get_domain_data(hass)
    existing = domain_data.get("cleaning_scheduler_task")
    existing_ver = int(domain_data.get("cleaning_scheduler_ver") or 0)
    if existing is not None and not existing.done() and existing_ver == SCHEDULER_LOOP_VERSION:
        return
    if existing is not None and not existing.done():
        existing.cancel()

    async def _loop() -> None:
        """Background coroutine polling Dock Guard (10s) and local schedules (30s).

        Propagates `asyncio.CancelledError` cleanly on shutdown or hot-reload,
        while logging and isolating transient tick exceptions.

        Returns:
            None (runs indefinitely until cancelled).
        """
        tick_idx = 0
        while True:
            try:
                await _run_dock_guard_tick(hass)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _LOGGER.debug("Cleaning dock guard tick error: %s", err)
            if tick_idx % 3 == 0:
                try:
                    await _run_scheduler_tick(hass)
                except asyncio.CancelledError:
                    raise
                except Exception as err:
                    _LOGGER.debug("Cleaning scheduler tick error: %s", err)
            tick_idx += 1
            await asyncio.sleep(DOCK_GUARD_POLL_SEC)

    try:
        domain_data["cleaning_scheduler_ver"] = SCHEDULER_LOOP_VERSION
        domain_data["cleaning_scheduler_task"] = hass.async_create_task(_loop())
    except Exception:
        pass


# --- Live Map Refresh, PNG Cache & Diagnostic Introspection ---


def _get_live_state(hass: HomeAssistant, robot_key: str) -> dict[str, Any]:
    """Return or initialize the per-robot live map refresh state bucket.

    Ensures the bucket exists under `hass.data[DOMAIN]["cleaning_live_state"]`
    and carries an active `asyncio.Lock` to serialize concurrent refresh calls.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        Mutable per-robot state dict tracking `lock`, `last_refresh_ts`,
        `backoff_until_ts`, `image_seq`, `image_sig`, `last_png`,
        `last_refresh_ms`, and `last_error`.
    """
    domain_data = get_domain_data(hass)
    buckets = domain_data.setdefault("cleaning_live_state", {})
    bucket = buckets.get(robot_key)
    if not isinstance(bucket, dict):
        bucket = {
            "lock": asyncio.Lock(),
            "last_refresh_ts": 0.0,
            "backoff_until_ts": 0.0,
            "image_seq": 0,
            "image_sig": "",
            "last_png": None,
            "last_refresh_ms": 0,
            "last_error": "",
        }
        buckets[robot_key] = bucket
    elif not isinstance(bucket.get("lock"), asyncio.Lock):
        bucket["lock"] = asyncio.Lock()
    return bucket


def _record_live_png(bucket: dict[str, Any], png_bytes: bytes | None) -> int:
    """Update cached PNG bytes and bump monotonic `image_seq` only when content changes.

    Validates the PNG magic header (`\\x89PNG`) and hashes the image with
    8-byte BLAKE2b so the frontend only re-fetches the map image when pixels
    actually changed.

    Args:
        bucket: Per-robot live state dict from `_get_live_state`.
        png_bytes: Candidate rendered PNG bytes (or `None`).

    Returns:
        Current monotonic integer `image_seq`.
    """
    if not png_bytes or len(png_bytes) < 64 or png_bytes[:4] != b"\x89PNG":
        return int(bucket.get("image_seq") or 0)
    sig = hashlib.blake2b(png_bytes, digest_size=8).hexdigest()
    if sig != bucket.get("image_sig"):
        bucket["image_sig"] = sig
        bucket["image_seq"] = int(bucket.get("image_seq") or 0) + 1
    bucket["last_png"] = png_bytes
    return int(bucket["image_seq"])


def _is_robot_active(hass: HomeAssistant, robot_key: str) -> bool:
    """Check whether the specified Roborock is actively moving or cleaning.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        True if the robot's vacuum, status, or cleaning entities indicate
        active movement; otherwise False.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    vac_st = hass.states.get(cfg["vacuum_entity"])
    stat_st = hass.states.get(cfg.get("status_sensor", ""))
    bin_st = hass.states.get(cfg.get("cleaning_binary", ""))
    return is_robot_actively_moving(
        vac_st.state if vac_st is not None else None,
        stat_st.state if stat_st is not None else None,
        bin_st.state if bin_st is not None else None,
    )


def _extract_live_map_data_and_png(
    matched_coord: Any | None,
    image_ent: Any | None,
) -> tuple[Any | None, bytes | None]:
    """Read freshest `MapData` and rendered PNG from `v1_properties.map_content`.

    Fast-paths directly to `coordinator.device.v1_properties.map_content` and
    falls back to `_dig_map_objects` only if either `MapData` or PNG bytes are
    missing.

    Args:
        matched_coord: Matched Roborock coordinator object (or `None`).
        image_ent: Live HA `ImageEntity` for the robot's map (or `None`).

    Returns:
        Tuple of `(map_data, png_bytes)` where either element may be `None`.
    """
    map_data = None
    png_bytes = None
    # Fast path: inspect v1_properties.map_content populated by map_content.refresh()
    dev = getattr(matched_coord, "device", None) if matched_coord is not None else None
    v1p = getattr(dev, "v1_properties", None) if dev is not None else None
    mc = getattr(v1p, "map_content", None) if v1p is not None else None
    if mc is not None:
        md = getattr(mc, "map_data", None)
        if md is not None and hasattr(md, "calibration"):
            map_data = md
        img = getattr(mc, "image_content", None)
        if isinstance(img, (bytes, bytearray)) and len(img) > 64 and bytes(img[:4]) == b"\x89PNG":
            png_bytes = bytes(img)

    # Fallback: bounded BFS across coordinator and ImageEntity graph
    if map_data is None or png_bytes is None:
        dug = _dig_map_objects(matched_coord, image_ent)
        if map_data is None:
            map_data = dug["map_data"]
        if png_bytes is None:
            png_bytes = dug["image_bytes"]

    return map_data, png_bytes


async def _get_robot_live_map(
    hass: HomeAssistant,
    robot_key: str,
    allow_refresh: bool = True,
    force: bool = False,
) -> dict[str, Any]:
    """Return fast live vacuum pose/path and PNG sequence with throttled refresh.

    When the robot is active (or `force=True`), refreshes `map_content` under a
    per-robot `asyncio.Lock` with double-checked interval gating, timeout
    enforcement (`LIVE_MAP_REFRESH_TIMEOUT_SEC`), and error backoff
    (`LIVE_MAP_ERROR_BACKOFF_SEC`). Also keeps the cached full map payload's
    live vacuum/charger markers and image sequence synchronized.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        allow_refresh: When True, permit calling `map_content.refresh()`.
        force: When True, bypass error backoff and use the shorter forced
            minimum refresh interval.

    Returns:
        Live map status dict with keys `ok`, `robot`, `active`, `refreshed`,
        `backoff`, `refresh_ms`, `updated_at`, `last_refresh_at`, `image_seq`,
        `image_url`, `entity_picture`, `entity_image_state`, `available`,
        `width`, `height`, `vacuum`, `charger`, `path`, and `next_poll_ms`.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    bucket = _get_live_state(hass, robot_key)
    active = _is_robot_active(hass, robot_key)
    coords = _find_roborock_coordinators(hass)
    matched_coord = next((c for c in coords if _coordinator_matches_robot(c, robot_key)), None)
    image_ent = _find_image_entity_obj(hass, cfg["map_image_entity"])

    dev = getattr(matched_coord, "device", None) if matched_coord is not None else None
    v1p = getattr(dev, "v1_properties", None) if dev is not None else None
    map_content_trait = getattr(v1p, "map_content", None) if v1p is not None else None

    now = time.time()
    refreshed = False
    backoff = False
    refresh_ms = 0

    should_try_refresh = (
        allow_refresh
        and map_content_trait is not None
        and callable(getattr(map_content_trait, "refresh", None))
        and (active or force)
    )
    min_interval = LIVE_MAP_FORCE_MIN_INTERVAL_SEC if force else LIVE_MAP_MIN_INTERVAL_SEC

    # Double-checked lock avoids redundant Roborock cloud/local map pulls under concurrent polling
    if should_try_refresh:
        if now < float(bucket.get("backoff_until_ts") or 0.0) and not force:
            backoff = True
        elif (now - float(bucket.get("last_refresh_ts") or 0.0)) >= min_interval:
            async with bucket["lock"]:
                now_in = time.time()
                if (now_in - float(bucket.get("last_refresh_ts") or 0.0)) >= min_interval and (
                    force or now_in >= float(bucket.get("backoff_until_ts") or 0.0)
                ):
                    t0 = time.monotonic()
                    try:
                        await asyncio.wait_for(
                            map_content_trait.refresh(),
                            timeout=LIVE_MAP_REFRESH_TIMEOUT_SEC,
                        )
                        refresh_ms = int(round((time.monotonic() - t0) * 1000))
                        bucket["last_refresh_ts"] = time.time()
                        bucket["backoff_until_ts"] = 0.0
                        bucket["last_refresh_ms"] = refresh_ms
                        bucket["last_error"] = ""
                        refreshed = True
                    except Exception as err:
                        bucket["backoff_until_ts"] = time.time() + LIVE_MAP_ERROR_BACKOFF_SEC
                        bucket["last_error"] = str(err)[:160]
                        backoff = True
                        _LOGGER.debug(
                            "Roborock live map refresh backed off for %s: %s",
                            robot_key,
                            err,
                        )

    # Extract latest MapData and rendered PNG bytes and update sequence counter
    map_data, png_bytes = _extract_live_map_data_and_png(matched_coord, image_ent)
    img_seq = _record_live_png(bucket, png_bytes)

    domain_data = get_domain_data(hass)
    cache = domain_data.setdefault("cleaning_map_cache", {})
    cached = cache.get(robot_key)
    cached_affine = None
    if isinstance(cached, dict) and isinstance(cached.get("payload"), dict):
        cached_affine = cached["payload"].get("calibration")

    # Solve calibration fresh if dimensions changed or no cached affine exists yet
    pose = extract_live_pose_from_map_data(map_data, affine=None)
    if not pose.get("calibration") and cached_affine:
        pose = extract_live_pose_from_map_data(map_data, affine=cached_affine)

    img_state = hass.states.get(cfg["map_image_entity"])
    entity_picture = img_state.attributes.get("entity_picture", "") if img_state else ""
    img_updated_str = img_state.state if img_state else ""
    live_image_url = (
        f"/api/home_hub/status?action=cleaning_hub&cmd=live_image&robot={robot_key}&seq={img_seq}"
        if img_seq > 0 and bucket.get("last_png")
        else entity_picture
    )

    now_done = time.time()
    # Keep cached full map payload's live coordinates synchronized
    if isinstance(cached, dict) and isinstance(cached.get("payload"), dict):
        cp = cached["payload"]
        if pose.get("vacuum") is not None:
            cp["vacuum"] = pose["vacuum"]
        if pose.get("charger") is not None:
            cp["charger"] = pose["charger"]
        if img_seq > 0:
            cp["image_seq"] = img_seq
            cp["live_image_url"] = live_image_url
        cp["updated_at"] = int(now_done)

    return {
        "ok": True,
        "robot": robot_key,
        "active": active,
        "refreshed": refreshed,
        "backoff": backoff,
        "refresh_ms": refresh_ms or int(bucket.get("last_refresh_ms") or 0),
        "updated_at": int(now_done),
        "last_refresh_at": int(bucket.get("last_refresh_ts") or 0),
        "image_seq": img_seq,
        "image_url": live_image_url,
        "entity_picture": entity_picture,
        "entity_image_state": img_updated_str,
        "available": bool(pose.get("available")),
        "width": pose.get("width") or 0,
        "height": pose.get("height") or 0,
        "vacuum": pose.get("vacuum"),
        "charger": pose.get("charger"),
        "path": pose.get("path") or [],
        "next_poll_ms": int((LIVE_MAP_ERROR_BACKOFF_SEC if backoff else LIVE_MAP_MIN_INTERVAL_SEC) * 1000)
        if active
        else 0,
    }


def _get_robot_live_image_bytes(hass: HomeAssistant, robot_key: str) -> bytes | None:
    """Return latest live PNG map bytes for a robot from cache or live traits.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).

    Returns:
        Raw PNG byte payload if available, otherwise `None`.
    """
    bucket = _get_live_state(hass, robot_key)
    cached_png = bucket.get("last_png")
    if isinstance(cached_png, (bytes, bytearray)) and len(cached_png) > 64 and bytes(cached_png[:4]) == b"\x89PNG":
        return bytes(cached_png)

    # Cache miss: extract PNG bytes from live coordinator/ImageEntity and warm cache
    cfg = ROBOT_CONFIGS[robot_key]
    coords = _find_roborock_coordinators(hass)
    matched_coord = next((c for c in coords if _coordinator_matches_robot(c, robot_key)), None)
    image_ent = _find_image_entity_obj(hass, cfg["map_image_entity"])
    _, png_bytes = _extract_live_map_data_and_png(matched_coord, image_ent)
    if png_bytes:
        _record_live_png(bucket, png_bytes)
        return png_bytes
    return None


async def _get_robot_map_payload(
    hass: HomeAssistant,
    robot_key: str,
    force: bool = False,
) -> dict[str, Any]:
    """Return cached or freshly extracted interactive map geometry payload for a robot.

    Serves cached geometry for `MAP_CACHE_TTL_SEC` unless `force=True`. On cache
    miss, digs live map objects, optionally enriches room names via the
    `roborock.get_maps` service, runs `_extract_map_geometry_sync` in an
    executor thread, records the live PNG sequence, and caches the payload.

    Args:
        hass: Active Home Assistant instance.
        robot_key: Configured robot key (`"downstairs"` or `"upstairs"`).
        force: When True, bypass the TTL cache and recompute map geometry.

    Returns:
        Interactive map payload dict enriched with `robot`, `entity_picture`,
        `image_seq`, `live_image_url`, and `updated_at`.
    """
    cfg = ROBOT_CONFIGS[robot_key]
    domain_data = get_domain_data(hass)
    cache = domain_data.setdefault("cleaning_map_cache", {})
    now = time.time()
    cached = cache.get(robot_key)
    if not force and isinstance(cached, dict) and (now - float(cached.get("_ts") or 0)) < MAP_CACHE_TTL_SEC:
        return dict(cached["payload"])

    image_ent = _find_image_entity_obj(hass, cfg["map_image_entity"])
    coords = _find_roborock_coordinators(hass)
    matched_coord = next((c for c in coords if _coordinator_matches_robot(c, robot_key)), None)

    dug = _dig_map_objects(matched_coord, image_ent)

    # Also attempt roborock.get_maps service if room_names are empty
    rr_svcs = hass.services.async_services().get("roborock") or {}
    if not dug["room_names"] and "get_maps" in rr_svcs:
        try:
            resp = await hass.services.async_call(
                "roborock",
                "get_maps",
                {"entity_id": cfg["vacuum_entity"]},
                blocking=True,
                return_response=True,
            )
            if isinstance(resp, dict):
                ent_data = resp.get(cfg["vacuum_entity"]) or {}
                maps_list = ent_data.get("maps") if isinstance(ent_data, dict) else []
                if isinstance(maps_list, list) and maps_list:
                    rooms_map = maps_list[0].get("rooms") or {}
                    if isinstance(rooms_map, dict):
                        for rk, rv in rooms_map.items():
                            try:
                                dug["room_names"][int(rk)] = str(rv)
                            except (TypeError, ValueError):
                                pass
        except Exception as err:
            _LOGGER.debug("roborock.get_maps lookup skipped for %s: %s", robot_key, err)

    # Offload CPU-heavy .rr / PIL polygon tracing to HA's thread pool
    geom = await hass.async_add_executor_job(
        _extract_map_geometry_sync,
        dug["map_data"],
        dug["raw_map_bytes"],
        dug["room_names"],
        cfg["fallback_rooms"],
    )

    # Record PNG bytes so live_image_url can serve cache-busted frames immediately
    bucket = _get_live_state(hass, robot_key)
    img_seq = _record_live_png(bucket, dug["image_bytes"])

    img_state = hass.states.get(cfg["map_image_entity"])
    entity_picture = img_state.attributes.get("entity_picture", "") if img_state else ""
    geom["robot"] = robot_key
    geom["entity_picture"] = entity_picture
    geom["image_seq"] = img_seq
    geom["live_image_url"] = (
        f"/api/home_hub/status?action=cleaning_hub&cmd=live_image&robot={robot_key}&seq={img_seq}"
        if img_seq > 0 and bucket.get("last_png")
        else entity_picture
    )
    geom["updated_at"] = int(now)

    cache[robot_key] = {"_ts": now, "payload": geom}
    return dict(geom)


def _build_debug_snapshot(hass: HomeAssistant) -> dict[str, Any]:
    """Build a read-only structural introspection snapshot of live Roborock objects.

    Collects coordinator attribute names, `v1_properties` types, primitive
    `device_features` flags, matching HA entities/automations, registered
    Roborock services/commands, and map `ImageEntity` availability while
    filtering out token-bearing attributes so no secrets leak.

    Args:
        hass: Active Home Assistant instance.

    Returns:
        Diagnostic dict with keys `coordinator_count`, `coordinators`,
        `roborock_services`, `roborock_commands`, `roborock_entities`,
        `roborock_automations`, and `image_entities`.
    """
    # Summarize up to 6 live coordinators, their v1_properties traits, and device_features
    coords = _find_roborock_coordinators(hass)
    coord_summaries: list[dict[str, Any]] = []
    for c in coords[:6]:
        attrs = [a for a in dir(c) if not a.startswith("__")][:40]
        dev = getattr(c, "device", None)
        dev_attrs = [a for a in dir(dev) if not a.startswith("__")][:40] if dev is not None else []
        v1p = getattr(dev, "v1_properties", None) if dev is not None else None
        v1p_attrs = [a for a in dir(v1p) if not a.startswith("__")] if v1p is not None else []
        v1p_types = {}
        if v1p is not None:
            for a in v1p_attrs:
                if a.startswith("_"):
                    continue
                try:
                    sub = getattr(v1p, a, None)
                    v1p_types[a] = type(sub).__name__
                except Exception:
                    v1p_types[a] = "err"
        maps_obj = getattr(v1p, "maps", None) if v1p is not None else getattr(c, "maps", None)
        maps_attrs = [a for a in dir(maps_obj) if not a.startswith("__")][:30] if maps_obj is not None else []
        df_obj = getattr(v1p, "device_features", None) if v1p is not None else None
        df_flags: dict[str, Any] = {}
        if df_obj is not None:
            for a in dir(df_obj):
                if a.startswith("_"):
                    continue
                try:
                    val = getattr(df_obj, a)
                    if isinstance(val, (bool, int, float, str)):
                        df_flags[a] = val
                except Exception:
                    pass
        coord_summaries.append(
            {
                "type": type(c).__name__,
                "name": str(getattr(c, "name", "")),
                "dev_name": str(getattr(dev, "name", "")),
                "attrs": attrs,
                "dev_type": type(dev).__name__ if dev is not None else None,
                "dev_attrs": dev_attrs,
                "v1p_types": v1p_types,
                "device_features": df_flags,
                "maps_type": type(maps_obj).__name__ if maps_obj is not None else None,
                "maps_attrs": maps_attrs,
            }
        )

    # Enumerate Roborock entities and cleaning-related automations in HA state machine
    rr_entities: list[dict[str, Any]] = []
    for st in hass.states.async_all():
        eid = st.entity_id
        if "roborock" in eid:
            rr_entities.append(
                {
                    "entity_id": eid,
                    "state": st.state,
                    "friendly_name": st.attributes.get("friendly_name", ""),
                    "options": st.attributes.get("options"),
                    "min": st.attributes.get("min"),
                    "max": st.attributes.get("max"),
                    "unit": st.attributes.get("unit_of_measurement"),
                }
            )

    rr_automations: list[dict[str, Any]] = []
    for st in hass.states.async_all("automation"):
        eid = st.entity_id
        fn = str(st.attributes.get("friendly_name", ""))
        if any(tok in eid.lower() or tok in fn.lower() for tok in ("roborock", "vacuum", "clean", "mop")):
            rr_automations.append(
                {
                    "entity_id": eid,
                    "state": st.state,
                    "friendly_name": fn,
                    "last_triggered": st.attributes.get("last_triggered"),
                }
            )

    # Enumerate registered Roborock services and library command enum values
    rr_services = list((hass.services.async_services().get("roborock") or {}).keys())
    rr_commands: list[str] = []
    try:
        from roborock.roborock_typing import RoborockCommand

        rr_commands = sorted(str(getattr(c, "value", c)) for c in RoborockCommand)
    except Exception:
        pass

    # Inspect map ImageEntity objects for MapData, raw .rr bytes, and PNG availability
    img_summaries: dict[str, Any] = {}
    for key, cfg in ROBOT_CONFIGS.items():
        ent = _find_image_entity_obj(hass, cfg["map_image_entity"])
        if ent is None:
            img_summaries[key] = {"found": False}
        else:
            ent_attrs = [a for a in dir(ent) if not a.startswith("__") and "token" not in a.lower()][:40]
            dug = _dig_map_objects(None, ent)
            img_summaries[key] = {
                "found": True,
                "type": type(ent).__name__,
                "attrs": ent_attrs,
                "has_map_data": dug["map_data"] is not None,
                "has_raw_rr": dug["raw_map_bytes"] is not None,
                "has_png": dug["image_bytes"] is not None,
                "room_names_count": len(dug["room_names"]),
                "map_flag": dug["map_flag"],
            }

    return {
        "coordinator_count": len(coords),
        "coordinators": coord_summaries,
        "roborock_services": rr_services,
        "roborock_commands": rr_commands,
        "roborock_entities": rr_entities,
        "roborock_automations": rr_automations,
        "image_entities": img_summaries,
    }


# --- HTTP Action Dispatcher ---


async def _parse_body_json(request: web.Request) -> dict[str, Any]:
    """Parse a JSON object payload from a POST body or GET `data` query parameter.

    Args:
        request: Incoming aiohttp HTTP request.

    Returns:
        Parsed dictionary payload, or an empty dict if absent/invalid.
    """
    if request.method == "POST":
        try:
            raw = await request.text()
            if raw:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return parsed
        except Exception:
            pass
    raw_q = request.query.get("data")
    if raw_q:
        try:
            parsed = json.loads(raw_q)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {}


async def handle_cleaning_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """Dispatch HTTP `action=cleaning_hub` commands for dual-floor Roborock control.

    Routes `cmd` across diagnostics (`debug`), settings & app timers
    (`settings`, `set_setting`, `toggle_app_timer`, `delete_app_timer`,
    `run_app_timer`), dock maintenance & control (`drain_water`/`empty_water`,
    `set_dock_guard`, `resume`, `run_routine`), local Home Hub schedules
    (`save_schedule`, `toggle_schedule`, `delete_schedule`, `run_schedule`),
    live/full map delivery (`live_map`, `live_image`, `map_data`), saved zones
    (`save_zone`, `delete_zone`), and default combined `status`.

    Args:
        hass: Active Home Assistant instance.
        request: Incoming aiohttp HTTP request.

    Returns:
        aiohttp JSON response (or binary `image/png` response for `live_image`).
    """
    q = request.query
    body = await _parse_body_json(request)
    cmd = str(q.get("cmd") or body.get("cmd") or "status").strip().lower()
    robot = str(q.get("robot") or body.get("robot") or "downstairs").strip().lower()
    if robot not in ROBOT_CONFIGS:
        robot = "downstairs"

    # Diagnostics & live vacuum/dock settings
    if cmd == "debug":
        return web.json_response({"ok": True, "debug": _build_debug_snapshot(hass)})

    if cmd == "settings":
        data = await _get_robot_settings_and_schedules(hass, robot)
        return web.json_response({"ok": True, **data})

    if cmd == "set_setting":
        setting = str(body.get("setting") or q.get("setting") or "").strip().lower()
        val = body.get("value") if "value" in body else q.get("value")
        if isinstance(val, str) and val.lower() in ("true", "false"):
            val = val.lower() == "true"
        if not setting:
            return web.json_response({"ok": False, "error": "Missing setting name"}, status=400)
        try:
            ok, msg = await _apply_robot_setting(hass, robot, setting, val, body)
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        if not ok:
            return web.json_response({"ok": False, "error": msg}, status=400)
        fresh = await _get_robot_settings_and_schedules(hass, robot)
        return web.json_response({"ok": True, "message": msg, **fresh})

    # Native Roborock app/cloud timer controls
    if cmd == "toggle_app_timer":
        tid = str(body.get("id") or q.get("id") or "").strip()
        kind = str(body.get("kind") or q.get("kind") or "server").strip().lower()
        state = "on" if str(body.get("enabled") if "enabled" in body else q.get("enabled", "")).lower() in ("true", "1", "on") else "off"
        v1p = _get_v1_properties(hass, robot)
        cmd_t = getattr(v1p, "command", None) if v1p is not None else None
        if not tid or cmd_t is None:
            return web.json_response({"ok": False, "error": "Timer id missing or robot command unavailable"}, status=400)
        try:
            if kind == "local":
                await cmd_t.send("upd_timer", [tid, state])
            else:
                await cmd_t.send("upd_server_timer", [[tid, state]])
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        fresh = await _get_robot_settings_and_schedules(hass, robot)
        return web.json_response({"ok": True, "message": f"Roborock schedule turned {state.upper()}", **fresh})

    if cmd == "delete_app_timer":
        tid = str(body.get("id") or q.get("id") or "").strip()
        kind = str(body.get("kind") or q.get("kind") or "server").strip().lower()
        v1p = _get_v1_properties(hass, robot)
        cmd_t = getattr(v1p, "command", None) if v1p is not None else None
        if not tid or cmd_t is None:
            return web.json_response({"ok": False, "error": "Timer id missing or robot command unavailable"}, status=400)
        try:
            if kind == "local":
                await cmd_t.send("del_timer", [tid])
            else:
                await cmd_t.send("del_server_timer", [tid])
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        fresh = await _get_robot_settings_and_schedules(hass, robot)
        return web.json_response({"ok": True, "message": "Removed schedule from Roborock", **fresh})

    if cmd == "run_app_timer":
        room_ids = body.get("room_ids") or []
        passes = max(1, min(3, int(body.get("passes") or 1)))
        cleaning_mode = str(body.get("cleaning_mode") or "").strip().lower()
        name = str(body.get("name") or "Roborock Schedule").strip()[:48]
        cfg = ROBOT_CONFIGS[robot]
        if not room_ids:
            room_ids = [int(r["id"]) for r in cfg["fallback_rooms"]]
        ok, msg = await _execute_schedule(
            hass,
            robot,
            {
                "name": name,
                "target_type": "rooms",
                "room_ids": [int(x) for x in room_ids],
                "passes": passes,
                "cleaning_mode": cleaning_mode,
            },
            [],
        )
        if not ok:
            return web.json_response({"ok": False, "error": msg}, status=400)
        return web.json_response({"ok": True, "message": msg})

    # Dock maintenance, Silent Auto-Redock, queue-aware resume, and app routines
    if cmd in ("drain_water", "empty_water"):
        cfg = ROBOT_CONFIGS[robot]
        caps = _get_robot_capabilities(hass, robot)
        if not caps["can_drain_water"]:
            return web.json_response(
                {"ok": False, "error": f"{cfg['name']} does not support draining dock/on-board water"},
                status=400,
            )
        if _is_robot_active(hass, robot):
            return web.json_response(
                {"ok": False, "error": "Robot must be docked before draining water"},
                status=400,
            )
        vac_st = hass.states.get(cfg["vacuum_entity"])
        if vac_st is not None and str(vac_st.state).strip().lower() not in ("docked", "idle", "unknown", ""):
            return web.json_response(
                {"ok": False, "error": "Place the robot on its dock before draining water"},
                status=400,
            )
        v1p = _get_v1_properties(hass, robot)
        cmd_t = getattr(v1p, "command", None) if v1p is not None else None
        if cmd_t is None or not hasattr(cmd_t, "send"):
            return web.json_response(
                {"ok": False, "error": "Roborock local command interface unavailable"},
                status=400,
            )
        try:
            res = await cmd_t.send("app_empty_rinse_tank_water")
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        return web.json_response(
            {
                "ok": True,
                "robot": robot,
                "command": "app_empty_rinse_tank_water",
                "result": res if isinstance(res, (dict, list, str, int, float, bool)) else str(res),
                "message": f"Started draining water on {cfg['name']}",
            }
        )

    if cmd == "set_dock_guard":
        raw_en = body.get("enabled") if "enabled" in body else q.get("enabled")
        if isinstance(raw_en, str):
            enabled = raw_en.strip().lower() in ("1", "true", "yes", "on")
        else:
            enabled = bool(raw_en)
        try:
            ok, msg, dg_all = await _set_robot_dock_guard(hass, robot, enabled)
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        return web.json_response(
            {
                "ok": ok,
                "robot": robot,
                "message": msg,
                "dock_guard": dg_all,
            }
        )

    if cmd == "resume":
        cfg = ROBOT_CONFIGS[robot]
        v1p = _get_v1_properties(hass, robot)
        cmd_t = getattr(v1p, "command", None) if v1p is not None else None
        status_t = getattr(v1p, "status", None) if v1p is not None else None
        in_cleaning_raw = getattr(status_t, "in_cleaning", None) if status_t is not None else None
        try:
            in_cleaning = int(in_cleaning_raw) if in_cleaning_raw is not None else 0
        except (TypeError, ValueError):
            in_cleaning = 0
        try:
            # Match Roborock in_cleaning codes (3=paused room clean, 2=paused zone clean) so queues aren't lost
            if cmd_t is not None and hasattr(cmd_t, "send") and in_cleaning == 3:
                await cmd_t.send("resume_segment_clean")
                return web.json_response({"ok": True, "robot": robot, "method": "resume_segment_clean", "message": "Resumed room cleaning"})
            if cmd_t is not None and hasattr(cmd_t, "send") and in_cleaning == 2:
                await cmd_t.send("resume_zoned_clean")
                return web.json_response({"ok": True, "robot": robot, "method": "resume_zoned_clean", "message": "Resumed zone cleaning"})
            await hass.services.async_call("vacuum", "start", {"entity_id": cfg["vacuum_entity"]}, blocking=True)
            return web.json_response({"ok": True, "robot": robot, "method": "vacuum.start", "message": "Resumed cleaning"})
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)

    if cmd == "run_routine":
        rid_raw = body.get("id") if "id" in body else q.get("id")
        v1p = _get_v1_properties(hass, robot)
        rt_t = getattr(v1p, "routines", None) if v1p is not None else None
        if rid_raw is None or rt_t is None or not hasattr(rt_t, "execute_routine"):
            return web.json_response({"ok": False, "error": "Routine id missing or routines unavailable"}, status=400)
        try:
            await rt_t.execute_routine(int(rid_raw))
        except Exception as err:
            return web.json_response({"ok": False, "error": str(err)}, status=500)
        return web.json_response({"ok": True, "message": "Started Roborock routine"})

    # Local Home Hub schedules CRUD & manual execution
    if cmd == "save_schedule":
        store = await _load_store(hass)
        sid = str(body.get("id") or q.get("id") or f"sch_{uuid.uuid4().hex[:8]}").strip()[:48]
        existing = next((s for s in store["schedules"].get(robot, []) if s.get("id") == sid), {})
        candidate = {
            "id": sid,
            "name": str(body.get("name") or q.get("name") or existing.get("name") or "Scheduled Clean").strip()[:48],
            "enabled": bool(body.get("enabled", existing.get("enabled", True))),
            "time": parse_hhmm(body.get("time") or q.get("time") or existing.get("time"), "09:00"),
            "days": body.get("days", existing.get("days", [1, 2, 3, 4, 5])),
            "target_type": body.get("target_type", existing.get("target_type", "rooms")),
            "room_ids": body.get("room_ids", existing.get("room_ids", [])),
            "zone_ids": body.get("zone_ids", existing.get("zone_ids", [])),
            "passes": body.get("passes", existing.get("passes", 1)),
            "cleaning_mode": body.get("cleaning_mode", existing.get("cleaning_mode", "")),
            "last_run_date": existing.get("last_run_date", ""),
        }
        norm = normalize_schedules({robot: [candidate]})[robot]
        if not norm:
            return web.json_response({"ok": False, "error": "Invalid schedule data"}, status=400)
        entry = norm[0]
        if entry["target_type"] == "rooms" and not entry["room_ids"]:
            return web.json_response({"ok": False, "error": "Select at least one room"}, status=400)
        if entry["target_type"] == "zones" and not entry["zone_ids"]:
            return web.json_response({"ok": False, "error": "Select at least one saved zone"}, status=400)
        cur_list = [s for s in store["schedules"].get(robot, []) if s.get("id") != sid]
        cur_list.append(entry)
        store["schedules"][robot] = cur_list
        await _save_store(hass, store)

        # If replacing/converting a synced Roborock App timer, disable the old cloud timer so it won't double-run
        replace_tid = str(body.get("replace_app_timer_id") or "").strip()
        replace_kind = str(body.get("replace_app_timer_kind") or "server").strip().lower()
        if replace_tid:
            v1p = _get_v1_properties(hass, robot)
            cmd_t = getattr(v1p, "command", None) if v1p is not None else None
            if cmd_t is not None and hasattr(cmd_t, "send"):
                try:
                    if replace_kind == "local":
                        await cmd_t.send("upd_timer", [replace_tid, "off"])
                    else:
                        await cmd_t.send("upd_server_timer", [[replace_tid, "off"]])
                except Exception:
                    pass
        fresh = await _get_robot_settings_and_schedules(hass, robot)
        return web.json_response({"ok": True, "robot": robot, "schedule": entry, **fresh})

    if cmd == "toggle_schedule":
        sid = str(body.get("id") or q.get("id") or "").strip()
        if not sid:
            return web.json_response({"ok": False, "error": "Missing schedule id"}, status=400)
        store = await _load_store(hass)
        found = None
        for s in store["schedules"].get(robot, []):
            if s.get("id") == sid:
                if "enabled" in body:
                    s["enabled"] = bool(body["enabled"])
                else:
                    s["enabled"] = not bool(s.get("enabled"))
                found = s
                break
        if found is None:
            return web.json_response({"ok": False, "error": "Schedule not found"}, status=404)
        await _save_store(hass, store)
        return web.json_response({"ok": True, "robot": robot, "schedule": found, "schedules": store["schedules"][robot]})

    if cmd == "delete_schedule":
        sid = str(body.get("id") or q.get("id") or "").strip()
        if not sid:
            return web.json_response({"ok": False, "error": "Missing schedule id"}, status=400)
        store = await _load_store(hass)
        store["schedules"][robot] = [s for s in store["schedules"].get(robot, []) if s.get("id") != sid]
        await _save_store(hass, store)
        return web.json_response({"ok": True, "robot": robot, "schedules": store["schedules"][robot]})

    if cmd == "run_schedule":
        sid = str(body.get("id") or q.get("id") or "").strip()
        store = await _load_store(hass)
        sched = next((s for s in store["schedules"].get(robot, []) if s.get("id") == sid), None)
        if sched is None:
            return web.json_response({"ok": False, "error": "Schedule not found"}, status=404)
        ok, msg = await _execute_schedule(hass, robot, sched, store["saved_zones"].get(robot, []))
        if not ok:
            return web.json_response({"ok": False, "error": msg}, status=400)
        return web.json_response({"ok": True, "message": msg})

    # Live map polling, binary PNG frame delivery, and full map geometry
    if cmd == "live_map":
        allow_refresh = str(q.get("refresh") if "refresh" in q else body.get("refresh", "1")).lower() not in (
            "0",
            "false",
            "no",
        )
        force = str(q.get("force") or body.get("force") or "").lower() in ("1", "true", "yes")
        live_payload = await _get_robot_live_map(
            hass,
            robot,
            allow_refresh=allow_refresh,
            force=force,
        )
        return web.json_response(live_payload)

    if cmd == "live_image":
        png_bytes = _get_robot_live_image_bytes(hass, robot)
        if not png_bytes:
            return web.Response(status=404, text="Map image unavailable")
        return web.Response(
            body=png_bytes,
            content_type="image/png",
            headers={"Cache-Control": "no-store, max-age=0"},
        )

    if cmd == "map_data":
        force = str(q.get("force") or body.get("force") or "") in ("1", "true", "yes")
        payload = await _get_robot_map_payload(hass, robot, force=force)
        saved_zones = await _load_saved_zones(hass)
        return web.json_response(
            {
                "ok": True,
                "robot": robot,
                "map": payload,
                "saved_zones": saved_zones.get(robot, []),
            }
        )

    # Saved rectangular cleaning zones CRUD
    if cmd == "save_zone":
        name = str(body.get("name") or q.get("name") or "").strip()[:40]
        rect_raw = body.get("rect")
        if rect_raw is None and q.get("rect"):
            try:
                rect_raw = json.loads(q.get("rect", "[]"))
            except Exception:
                rect_raw = None
        passes_raw = body.get("passes") or q.get("passes") or 1
        if not name or not isinstance(rect_raw, list) or len(rect_raw) < 4:
            return web.json_response({"ok": False, "error": "Missing zone name or rect [vx1,vy1,vx2,vy2]"}, status=400)
        try:
            vx1, vy1, vx2, vy2 = (int(round(float(rect_raw[i]))) for i in range(4))
            passes = max(1, min(3, int(passes_raw)))
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "Invalid zone coordinates"}, status=400)
        if vx1 > vx2:
            vx1, vx2 = vx2, vx1
        if vy1 > vy2:
            vy1, vy2 = vy2, vy1
        if vx2 - vx1 < 100 or vy2 - vy1 < 100:
            return web.json_response({"ok": False, "error": "Zone is too small"}, status=400)

        zones = await _load_saved_zones(hass)
        zid = str(body.get("id") or q.get("id") or f"z_{uuid.uuid4().hex[:8]}").strip()[:48]
        entry = {"id": zid, "name": name, "rect": [vx1, vy1, vx2, vy2], "passes": passes}
        cur_list = [z for z in zones.get(robot, []) if z.get("id") != zid]
        cur_list.append(entry)
        zones[robot] = cur_list
        await _save_saved_zones(hass, zones)
        return web.json_response({"ok": True, "robot": robot, "zone": entry, "saved_zones": zones[robot]})

    if cmd == "delete_zone":
        zid = str(body.get("id") or q.get("id") or "").strip()
        if not zid:
            return web.json_response({"ok": False, "error": "Missing zone id"}, status=400)
        zones = await _load_saved_zones(hass)
        zones[robot] = [z for z in zones.get(robot, []) if z.get("id") != zid]
        await _save_saved_zones(hass, zones)
        return web.json_response({"ok": True, "robot": robot, "saved_zones": zones[robot]})

    # Default: status (returns both robots' map metadata + saved zones + schedules)
    force = str(q.get("force") or "") in ("1", "true", "yes")
    down_map = await _get_robot_map_payload(hass, "downstairs", force=force)
    up_map = await _get_robot_map_payload(hass, "upstairs", force=force)
    store = await _load_store(hass)
    return web.json_response(
        {
            "ok": True,
            "maps": {
                "downstairs": down_map,
                "upstairs": up_map,
            },
            "capabilities": {
                "downstairs": _get_robot_capabilities(hass, "downstairs"),
                "upstairs": _get_robot_capabilities(hass, "upstairs"),
            },
            "dock_guard": store["dock_guard"],
            "saved_zones": store["saved_zones"],
            "schedules": store["schedules"],
        }
    )
