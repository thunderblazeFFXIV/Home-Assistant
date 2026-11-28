"""Pure Roborock map geometry, calibration, room polygon, zone & schedule helpers.

Pure, side-effect-free stdlib module (zero Home Assistant or ``aiohttp`` imports)
covering:
  - Room display icons, palette colors, and name formatting
  - Bidirectional least-squares affine calibration (map pixels <-> vacuum mm)
  - Binary ``.rr`` map decoding, visual-center distance transforms, and SVG polygon tracing
  - Rendered PNG RGB-grid fallback room extraction & label de-overlapping
  - Saved zone normalization, Roborock hardware mode lookups, and local/cloud schedule parsing
"""

from __future__ import annotations

import gzip
import math
import struct
import zlib
from typing import Any

# --- Room Display Metadata & Formatting ---

# Canonical room metadata fallback for both floors (matched by segment ID or name)
ROBOT_ROOM_ICONS: dict[str, str] = {
    "kitchen": "🍳",
    "family room": "🛋️",
    "dining room": "🍽️",
    "living room": "🪑",
    "hallway": "🚪",
    "upstairs hallway": "🚪",
    "laundry room": "🧺",
    "downstairs bath": "🚿",
    "downstairs bathroom": "🚿",
    "upstairs bath": "🚿",
    "upstairs bathroom": "🚿",
    "master bedroom": "🛏️",
    "master bathroom": "🛁",
    "office": "💻",
    "playroom": "🎮",
    "girl's room": "🧸",
    "girls room": "🧸",
    "guest bedroom": "🛌",
    "guest room": "🛌",
}

ROOM_ACCENT_COLORS: tuple[str, ...] = (
    "#38bdf8",
    "#34d399",
    "#fb923c",
    "#a78bfa",
    "#f472b6",
    "#facc15",
    "#2dd4bf",
    "#60a5fa",
)


def icon_for_room_name(name: str) -> str:
    """Return a clean emoji icon for a Roborock room name."""
    low = str(name or "").strip().lower()
    if low in ROBOT_ROOM_ICONS:
        return ROBOT_ROOM_ICONS[low]
    for key, icon in ROBOT_ROOM_ICONS.items():
        if key in low or low in key:
            return icon
    if "bath" in low or "toilet" in low:
        return "🚿"
    if "bed" in low:
        return "🛏️"
    if "kitchen" in low:
        return "🍳"
    if "dining" in low:
        return "🍽️"
    if "laundry" in low:
        return "🧺"
    if "office" in low or "study" in low:
        return "💻"
    if "hall" in low or "entry" in low:
        return "🚪"
    return "🏠"


# --- Bidirectional Affine Map Calibration & Coordinate Transforms ---


def _solve_3x3(mat: list[list[float]], rhs: list[float]) -> list[float] | None:
    """Solve a 3x3 linear system using partial pivoting Gaussian elimination."""
    # Build augmented [mat | rhs] matrix and reduce to identity via Gauss-Jordan elimination.
    a = [row[:] + [rhs[i]] for i, row in enumerate(mat)]
    for col in range(3):
        pivot_row = max(range(col, 3), key=lambda r: abs(a[r][col]))
        # Guard against singular/near-collinear calibration points.
        if abs(a[pivot_row][col]) < 1e-12:
            return None
        if pivot_row != col:
            a[col], a[pivot_row] = a[pivot_row], a[col]
        piv = a[col][col]
        for j in range(col, 4):
            a[col][j] /= piv
        for r in range(3):
            if r == col:
                continue
            factor = a[r][col]
            if factor:
                for j in range(col, 4):
                    a[r][j] -= factor * a[col][j]
    return [a[0][3], a[1][3], a[2][3]]


def _fit_affine_pairs(
    src_pts: list[tuple[float, float]],
    dst_pts: list[tuple[float, float]],
) -> tuple[float, float, float, float, float, float] | None:
    """Least-squares fit of x' = a*x + b*y + c, y' = d*x + e*y + f."""
    # An affine transform in 2D has 6 unknowns (3 per output axis), requiring >= 3 point pairs.
    n = min(len(src_pts), len(dst_pts))
    if n < 3:
        return None
    sxx = sxy = sx = syy = sy = 0.0
    rx = ry = r1 = 0.0
    qx = qy = q1 = 0.0
    for i in range(n):
        x, y = src_pts[i]
        u, v = dst_pts[i]
        sxx += x * x
        sxy += x * y
        sx += x
        syy += y * y
        sy += y
        rx += x * u
        ry += y * u
        r1 += u
        qx += x * v
        qy += y * v
        q1 += v
    # Normal equations matrix (A^T A) shared by both X and Y coordinate fits.
    m = [
        [sxx, sxy, sx],
        [sxy, syy, sy],
        [sx, sy, float(n)],
    ]
    cx = _solve_3x3(m, [rx, ry, r1])
    cy = _solve_3x3(m, [qx, qy, q1])
    if cx is None or cy is None:
        return None
    return (cx[0], cx[1], cx[2], cy[0], cy[1], cy[2])


def solve_affine_calibration(
    cal_points: list[dict[str, Any]] | None,
) -> dict[str, Any] | None:
    """Compute exact bidirectional affine matrices from Roborock calibration points.

    Each calibration point has the form:
      {"map": {"x": mx, "y": my}, "vacuum": {"x": vx, "y": vy}}
    """
    if not isinstance(cal_points, list) or len(cal_points) < 3:
        return None
    img_pts: list[tuple[float, float]] = []
    vac_pts: list[tuple[float, float]] = []
    for pt in cal_points:
        if not isinstance(pt, dict):
            continue
        mp = pt.get("map")
        vp = pt.get("vacuum")
        if not isinstance(mp, dict) or not isinstance(vp, dict):
            continue
        try:
            img_pts.append((float(mp["x"]), float(mp["y"])))
            vac_pts.append((float(vp["x"]), float(vp["y"])))
        except (KeyError, TypeError, ValueError):
            continue

    img_to_vac = _fit_affine_pairs(img_pts, vac_pts)
    vac_to_img = _fit_affine_pairs(vac_pts, img_pts)
    if img_to_vac is None or vac_to_img is None:
        return None

    # Column norms of the 2x2 linear submatrix give physical mm-per-pixel along each image axis.
    a, b, _, d, e, _ = img_to_vac
    scale_x = math.hypot(a, d)
    scale_y = math.hypot(b, e)
    mm_per_px = (scale_x + scale_y) / 2.0

    return {
        "img_to_vac": [round(v, 6) for v in img_to_vac],
        "vac_to_img": [round(v, 8) for v in vac_to_img],
        "mm_per_px": round(mm_per_px, 4),
    }


def apply_affine(
    mat: list[float] | tuple[float, ...],
    x: float,
    y: float,
) -> tuple[float, float]:
    """Apply a 6-element affine transform [a, b, c, d, e, f] to (x, y)."""
    a, b, c, d, e, f = mat[0], mat[1], mat[2], mat[3], mat[4], mat[5]
    return (a * x + b * y + c, d * x + e * y + f)


def img_rect_to_roborock_zone(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    affine: dict[str, Any],
    passes: int = 1,
) -> list[int] | None:
    """Convert an image-pixel rectangle to Roborock [vx1, vy1, vx2, vy2, passes] mm."""
    mat = affine.get("img_to_vac") if isinstance(affine, dict) else None
    if not mat or len(mat) < 6:
        return None
    # Transform all 4 corners so arbitrary map rotations/flips still yield the tight vacuum AABB.
    corners = [
        apply_affine(mat, float(x0), float(y0)),
        apply_affine(mat, float(x1), float(y0)),
        apply_affine(mat, float(x0), float(y1)),
        apply_affine(mat, float(x1), float(y1)),
    ]
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    vx1 = int(round(min(xs)))
    vy1 = int(round(min(ys)))
    vx2 = int(round(max(xs)))
    vy2 = int(round(max(ys)))
    # Reject sub-100 mm boxes too narrow for Roborock zone-cleaning firmware commands.
    if vx2 - vx1 < 100 or vy2 - vy1 < 100:
        return None
    rep = max(1, min(3, int(passes or 1)))
    return [vx1, vy1, vx2, vy2, rep]


def roborock_zone_to_img_rect(
    vx1: float,
    vy1: float,
    vx2: float,
    vy2: float,
    affine: dict[str, Any],
) -> list[float] | None:
    """Convert Roborock vacuum mm box to image-pixel [x0, y0, x1, y1]."""
    mat = affine.get("vac_to_img") if isinstance(affine, dict) else None
    if not mat or len(mat) < 6:
        return None
    corners = [
        apply_affine(mat, float(vx1), float(vy1)),
        apply_affine(mat, float(vx2), float(vy1)),
        apply_affine(mat, float(vx1), float(vy2)),
        apply_affine(mat, float(vx2), float(vy2)),
    ]
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    return [
        round(min(xs), 2),
        round(min(ys), 2),
        round(max(xs), 2),
        round(max(ys), 2),
    ]


# --- Roborock Binary (.rr) Map Parsing & Room Geometry ---


def parse_rr_image_block(raw_bytes: bytes) -> dict[str, Any] | None:
    """Parse the IMAGE block from a Roborock binary .rr map payload.

    Returns dict with keys: top, left, width, height, pixels (bytes),
    or None if the payload cannot be parsed.
    """
    if not raw_bytes or len(raw_bytes) < 20:
        return None
    buf = raw_bytes
    # Payloads arrive as raw "RR" binaries, gzip-wrapped (\x1f\x8b), or raw zlib streams.
    if buf[:2] == b"\x1f\x8b":
        try:
            buf = gzip.decompress(buf)
        except Exception:
            return None
    elif buf[:2] != b"RR":
        try:
            buf = zlib.decompress(buf)
        except Exception:
            return None
    if len(buf) < 20 or buf[:2] != b"RR":
        return None

    header_len = struct.unpack_from("<H", buf, 2)[0]
    offset = header_len
    buf_len = len(buf)

    # Walk TLV blocks: <H block_type, <H block_hdr_len, <I block_data_len.
    while offset + 8 <= buf_len:
        block_type, block_hdr_len, block_data_len = struct.unpack_from("<HHI", buf, offset)
        if block_hdr_len < 8 or offset + block_hdr_len + block_data_len > buf_len:
            break
        if block_type == 2:  # IMAGE block
            if block_hdr_len >= 28:
                # 28-byte header has 4-byte extra field before top/left/height/width
                top, left, height, width = struct.unpack_from("<iiii", buf, offset + 12)
            elif block_hdr_len >= 24:
                top, left, height, width = struct.unpack_from("<iiii", buf, offset + 8)
            else:
                return None
            if width <= 0 or height <= 0 or block_data_len < width * height:
                return None
            pix_start = offset + block_hdr_len
            pixels = buf[pix_start : pix_start + width * height]
            return {
                "top": top,
                "left": left,
                "width": width,
                "height": height,
                "pixels": pixels,
            }
        offset += block_hdr_len + block_data_len
    return None


def _compute_visual_center(
    mask: list[bytearray],
    grid_w: int,
    grid_h: int,
) -> tuple[float, float]:
    """Find the deepest interior cell (pole of inaccessibility) via Manhattan DT.

    Guarantees that room labels always land cleanly inside L-shaped / U-shaped rooms.
    """
    inf = grid_w + grid_h + 1
    dist = [[0 if mask[y][x] == 0 else inf for x in range(grid_w)] for y in range(grid_h)]
    # Forward pass
    for y in range(grid_h):
        row = dist[y]
        prev_row = dist[y - 1] if y > 0 else None
        for x in range(grid_w):
            if row[x] == 0:
                continue
            best = row[x]
            if y == 0 or x == 0 or y == grid_h - 1 or x == grid_w - 1:
                best = 1
            if prev_row is not None and prev_row[x] + 1 < best:
                best = prev_row[x] + 1
            if x > 0 and row[x - 1] + 1 < best:
                best = row[x - 1] + 1
            row[x] = best
    # Backward pass
    best_d = -1
    best_cells: list[tuple[int, int]] = []
    for y in range(grid_h - 1, -1, -1):
        row = dist[y]
        next_row = dist[y + 1] if y + 1 < grid_h else None
        for x in range(grid_w - 1, -1, -1):
            if row[x] == 0:
                continue
            d = row[x]
            if next_row is not None and next_row[x] + 1 < d:
                d = next_row[x] + 1
            if x + 1 < grid_w and row[x + 1] + 1 < d:
                d = row[x + 1] + 1
            row[x] = d
            if d > best_d:
                best_d = d
                best_cells = [(x, y)]
            elif d == best_d:
                best_cells.append((x, y))

    if not best_cells:
        return (grid_w / 2.0, grid_h / 2.0)
    # Pick the peak cell closest to the average of all peak cells
    avg_x = sum(c[0] for c in best_cells) / len(best_cells)
    avg_y = sum(c[1] for c in best_cells) / len(best_cells)
    chosen = min(best_cells, key=lambda c: (c[0] - avg_x) ** 2 + (c[1] - avg_y) ** 2)
    return (chosen[0] + 0.5, chosen[1] + 0.5)


def _trace_mask_svg_paths(
    mask: list[bytearray],
    grid_w: int,
    grid_h: int,
    ox: float,
    oy: float,
    cell_w: float,
    cell_h: float,
) -> list[str]:
    """Trace exact orthogonal boundary loops around a binary 2D mask into SVG paths.

    Produces simplified collinear-merged closed SVG path strings (`M...L...Z`)
    in image pixel coordinates.
    """
    # Collect directed boundary unit edges with interior on the right
    outgoing: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for y in range(grid_h):
        row = mask[y]
        for x in range(grid_w):
            if not row[x]:
                continue
            # Top edge: (x, y) -> (x+1, y)
            if y == 0 or not mask[y - 1][x]:
                outgoing.setdefault((x, y), []).append((x + 1, y))
            # Right edge: (x+1, y) -> (x+1, y+1)
            if x + 1 == grid_w or not row[x + 1]:
                outgoing.setdefault((x + 1, y), []).append((x + 1, y + 1))
            # Bottom edge: (x+1, y+1) -> (x, y+1)
            if y + 1 == grid_h or not mask[y + 1][x]:
                outgoing.setdefault((x + 1, y + 1), []).append((x, y + 1))
            # Left edge: (x, y+1) -> (x, y)
            if x == 0 or not row[x - 1]:
                outgoing.setdefault((x, y + 1), []).append((x, y))

    if not outgoing:
        return []

    paths: list[str] = []
    # Walk all directed loops
    while outgoing:
        start = next(iter(outgoing))
        nxt = outgoing[start].pop()
        if not outgoing[start]:
            del outgoing[start]
        loop: list[tuple[int, int]] = [start]
        prev = start
        curr = nxt
        guard = grid_w * grid_h * 4 + 16
        while curr != start and guard > 0:
            guard -= 1
            loop.append(curr)
            cands = outgoing.get(curr)
            if not cands:
                break
            if len(cands) == 1:
                pick_idx = 0
            else:
                # Prefer right-turn at figure-8 saddle vertices to keep loops simple
                dx, dy = curr[0] - prev[0], curr[1] - prev[1]
                # Right turn vector is (-dy, dx)
                rx, ry = -dy, dx
                pick_idx = 0
                for idx, cand in enumerate(cands):
                    cdx, cdy = cand[0] - curr[0], cand[1] - curr[1]
                    if cdx == rx and cdy == ry:
                        pick_idx = idx
                        break
            nxt_v = cands.pop(pick_idx)
            if not cands:
                del outgoing[curr]
            prev = curr
            curr = nxt_v

        if len(loop) < 4:
            continue

        # Merge collinear consecutive points
        simplified: list[tuple[int, int]] = []
        m_len = len(loop)
        for i in range(m_len):
            p_prev = loop[(i - 1) % m_len]
            p_cur = loop[i]
            p_next = loop[(i + 1) % m_len]
            if (p_cur[0] - p_prev[0]) * (p_next[1] - p_cur[1]) != (p_cur[1] - p_prev[1]) * (p_next[0] - p_cur[0]):
                simplified.append(p_cur)

        if len(simplified) < 3:
            continue

        # Ignore tiny 1-cell speckles when larger loops exist (keep all if >= 2 cells area)
        parts: list[str] = []
        for idx, (gx, gy) in enumerate(simplified):
            px = round(ox + gx * cell_w, 1)
            py = round(oy + gy * cell_h, 1)
            parts.append(f"{'M' if idx == 0 else 'L'}{px:g},{py:g}")
        parts.append("Z")
        paths.append("".join(parts))

    return paths


def format_room_name(name: str) -> str:
    """Cleanly format Roborock room names (preserving apostrophes like Girl's Room)."""
    raw = str(name or "").strip().replace("’", "'")
    if not raw:
        return "Room"
    words = raw.split()
    out: list[str] = []
    for w in words:
        if any(ch.isupper() for ch in w[1:]):
            out.append(w)
        else:
            out.append(w[:1].upper() + w[1:])
    return " ".join(out)


def _keep_main_components(
    mask: list[bytearray],
    loc_w: int,
    loc_h: int,
    min_ratio: float = 0.08,
) -> tuple[list[bytearray], list[bytearray]]:
    """Remove tiny speckle islands and return (cleaned_mask, largest_component_mask)."""
    visited = [bytearray(loc_w) for _ in range(loc_h)]
    components: list[list[tuple[int, int]]] = []
    for y in range(loc_h):
        for x in range(loc_w):
            if not mask[y][x] or visited[y][x]:
                continue
            comp: list[tuple[int, int]] = []
            stack = [(x, y)]
            visited[y][x] = 1
            while stack:
                cx, cy = stack.pop()
                comp.append((cx, cy))
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < loc_w and 0 <= ny < loc_h and mask[ny][nx] and not visited[ny][nx]:
                        visited[ny][nx] = 1
                        stack.append((nx, ny))
            components.append(comp)

    if not components:
        return mask, mask

    components.sort(key=len, reverse=True)
    largest = components[0]
    min_size = max(3, int(len(largest) * min_ratio))

    cleaned = [bytearray(loc_w) for _ in range(loc_h)]
    largest_mask = [bytearray(loc_w) for _ in range(loc_h)]
    for cx, cy in largest:
        largest_mask[cy][cx] = 1
    for comp in components:
        if len(comp) >= min_size:
            for cx, cy in comp:
                cleaned[cy][cx] = 1
    return cleaned, largest_mask


def deoverlap_room_labels(
    rooms: list[dict[str, Any]],
    min_dist_px: float = 115.0,
) -> list[dict[str, Any]]:
    """Ensure room labels never sit directly on top of one another."""
    positioned = [
        r for r in rooms
        if isinstance(r.get("label_x"), (int, float)) and isinstance(r.get("label_y"), (int, float))
    ]
    for _ in range(4):
        moved = False
        for i in range(len(positioned)):
            for j in range(i + 1, len(positioned)):
                r1, r2 = positioned[i], positioned[j]
                dx = float(r2["label_x"]) - float(r1["label_x"])
                dy = float(r2["label_y"]) - float(r1["label_y"])
                dist = math.hypot(dx, dy)
                if dist < min_dist_px:
                    if dist < 1e-3:
                        dx, dy, dist = 1.0, 0.5, math.hypot(1.0, 0.5)
                    push = (min_dist_px - dist) / 2.0 + 4.0
                    ux, uy = dx / dist, dy / dist
                    for room, sign in ((r1, -1.0), (r2, 1.0)):
                        nx = float(room["label_x"]) + sign * ux * push
                        ny = float(room["label_y"]) + sign * uy * push
                        bbox = room.get("bbox")
                        if isinstance(bbox, list) and len(bbox) == 4:
                            pad_x = min(28.0, (bbox[2] - bbox[0]) * 0.25)
                            pad_y = min(24.0, (bbox[3] - bbox[1]) * 0.25)
                            nx = max(bbox[0] + pad_x, min(bbox[2] - pad_x, nx))
                            ny = max(bbox[1] + pad_y, min(bbox[3] - pad_y, ny))
                        room["label_x"] = round(nx, 1)
                        room["label_y"] = round(ny, 1)
                    moved = True
        if not moved:
            break
    return rooms


def compute_content_bounds(
    rooms: list[dict[str, Any]],
    img_width: int,
    img_height: int,
    charger: dict[str, Any] | None = None,
    vacuum: dict[str, Any] | None = None,
    pad: float = 52.0,
) -> list[float]:
    """Compute tight auto-crop viewBox [x, y, w, h] around the actual floorplan."""
    if img_width <= 0 or img_height <= 0:
        return [0.0, 0.0, 1000.0, 1000.0]
    xs: list[float] = []
    ys: list[float] = []
    for r in rooms:
        bb = r.get("bbox")
        if isinstance(bb, list) and len(bb) == 4:
            xs.extend([float(bb[0]), float(bb[2])])
            ys.extend([float(bb[1]), float(bb[3])])
    for pt in (charger, vacuum):
        if isinstance(pt, dict) and isinstance(pt.get("x"), (int, float)) and isinstance(pt.get("y"), (int, float)):
            xs.append(float(pt["x"]))
            ys.append(float(pt["y"]))
    if not xs or not ys:
        return [0.0, 0.0, float(img_width), float(img_height)]
    x0 = max(0.0, min(xs) - pad)
    y0 = max(0.0, min(ys) - pad)
    x1 = min(float(img_width), max(xs) + pad)
    y1 = min(float(img_height), max(ys) + pad)
    return [round(x0, 1), round(y0, 1), round(max(100.0, x1 - x0), 1), round(max(100.0, y1 - y0), 1)]


def extract_room_shapes_from_rr(
    rr_block: dict[str, Any],
    affine: dict[str, Any],
    img_width: int,
    img_height: int,
    target_room_ids: set[int] | None = None,
    max_grid: int = 110,
) -> dict[int, dict[str, Any]]:
    """Extract exact SVG room polygons, bboxes & interior label points from an RR IMAGE block.

    Uses majority-vote per downsampled image cell so adjacent room polygons never
    overlap, plus connected-component speckle cleanup for crisp room outlines.
    """
    vac_to_img = affine.get("vac_to_img") if isinstance(affine, dict) else None
    if not vac_to_img or len(vac_to_img) < 6 or img_width <= 0 or img_height <= 0:
        return {}

    raw_w = int(rr_block.get("width") or 0)
    raw_h = int(rr_block.get("height") or 0)
    top = int(rr_block.get("top") or 0)
    left = int(rr_block.get("left") or 0)
    pixels = rr_block.get("pixels") or b""
    if raw_w <= 0 or raw_h <= 0 or len(pixels) < raw_w * raw_h:
        return {}

    mm_per_px = float(affine.get("mm_per_px") or 12.5)
    # Each raw .rr cell spans 50 mm; keep downsampled cells >= 1.15x raw pitch to avoid Moire gaps.
    min_cell_for_rr = (50.0 / max(0.5, mm_per_px)) * 1.15
    cell_size = max(1.0, min_cell_for_rr, max(img_width, img_height) / float(max_grid))
    grid_w = max(1, int(math.ceil(img_width / cell_size)))
    grid_h = max(1, int(math.ceil(img_height / cell_size)))

    a, b, c, d, e, f = vac_to_img
    # Majority-vote dictionary: (gx, gy) -> {seg_id: vote_count}
    cell_votes: dict[tuple[int, int], dict[int, int]] = {}
    step = 1 if (raw_w * raw_h <= 160_000) else 2

    for ry in range(0, raw_h, step):
        row_off = ry * raw_w
        vy = (top + ry + 0.5) * 50.0
        for rx in range(0, raw_w, step):
            pix = pixels[row_off + rx]
            if pix < 8 or pix == 255:
                continue
            # Roborock encodes room segment IDs (16..47) in the upper 5 bits of each pixel byte.
            seg_id = pix >> 3
            if seg_id < 16 or seg_id > 47:
                continue
            if target_room_ids is not None and seg_id not in target_room_ids:
                continue
            vx = (left + rx + 0.5) * 50.0
            px = a * vx + b * vy + c
            py = d * vx + e * vy + f
            gx = int(px / cell_size)
            gy = int(py / cell_size)
            if 0 <= gx < grid_w and 0 <= gy < grid_h:
                key = (gx, gy)
                votes = cell_votes.get(key)
                if votes is None:
                    cell_votes[key] = {seg_id: 1}
                else:
                    votes[seg_id] = votes.get(seg_id, 0) + 1

    # Assign each grid cell to its single winning room
    room_cells: dict[int, set[tuple[int, int]]] = {}
    for (gx, gy), votes in cell_votes.items():
        winner = max(votes.items(), key=lambda kv: kv[1])[0]
        room_cells.setdefault(winner, set()).add((gx, gy))

    results: dict[int, dict[str, Any]] = {}
    for seg_id, cells in room_cells.items():
        if not cells:
            continue
        xs = [pt[0] for pt in cells]
        ys = [pt[1] for pt in cells]
        min_gx, max_gx = min(xs), max(xs)
        min_gy, max_gy = min(ys), max(ys)
        loc_w = max_gx - min_gx + 1
        loc_h = max_gy - min_gy + 1
        mask = [bytearray(loc_w) for _ in range(loc_h)]
        for gx, gy in cells:
            mask[gy - min_gy][gx - min_gx] = 1

        # Fill 1-cell interior holes (furniture/chair legs) before component filtering
        if loc_w >= 3 and loc_h >= 3:
            for _ in range(2):
                to_fill: list[tuple[int, int]] = []
                for y in range(1, loc_h - 1):
                    for x in range(1, loc_w - 1):
                        if not mask[y][x]:
                            nbrs = mask[y - 1][x] + mask[y + 1][x] + mask[y][x - 1] + mask[y][x + 1]
                            if nbrs >= 3:
                                to_fill.append((x, y))
                if not to_fill:
                    break
                for x, y in to_fill:
                    mask[y][x] = 1

        cleaned_mask, largest_mask = _keep_main_components(mask, loc_w, loc_h)

        # Recompute tight bounds on cleaned mask
        c_xs: list[int] = []
        c_ys: list[int] = []
        for y in range(loc_h):
            for x in range(loc_w):
                if cleaned_mask[y][x]:
                    c_xs.append(x)
                    c_ys.append(y)
        if not c_xs:
            continue

        cx_loc, cy_loc = _compute_visual_center(largest_mask, loc_w, loc_h)
        label_x = round((min_gx + cx_loc) * cell_size, 1)
        label_y = round((min_gy + cy_loc) * cell_size, 1)
        svg_paths = _trace_mask_svg_paths(
            cleaned_mask,
            loc_w,
            loc_h,
            min_gx * cell_size,
            min_gy * cell_size,
            cell_size,
            cell_size,
        )
        bbox = [
            round((min_gx + min(c_xs)) * cell_size, 1),
            round((min_gy + min(c_ys)) * cell_size, 1),
            round((min_gx + max(c_xs) + 1) * cell_size, 1),
            round((min_gy + max(c_ys) + 1) * cell_size, 1),
        ]
        results[seg_id] = {
            "label_x": label_x,
            "label_y": label_y,
            "bbox": bbox,
            "paths": svg_paths,
            "area_cells": len(c_xs),
        }

    return results


def extract_room_shapes_from_rgb_grid(
    rgb_bytes: bytes,
    img_width: int,
    img_height: int,
    room_boxes: dict[int, list[float]],
    max_grid: int = 88,
) -> dict[int, dict[str, Any]]:
    """Fallback room polygon extractor using the rendered PNG's distinct room RGB colors.

    Works whenever MapData provides room bounding boxes and a rendered RGB image
    even if the raw .rr binary bytes are unavailable.
    """
    if not rgb_bytes or img_width <= 0 or img_height <= 0 or not room_boxes:
        return {}
    if len(rgb_bytes) < img_width * img_height * 3:
        return {}

    cell_size = max(1.0, max(img_width, img_height) / float(max_grid))
    grid_w = max(1, int(math.ceil(img_width / cell_size)))
    grid_h = max(1, int(math.ceil(img_height / cell_size)))

    # Sample the center color of each cell (skip dark/near-white background & walls)
    def _sample_rgb(gx: int, gy: int) -> tuple[int, int, int]:
        px = min(img_width - 1, max(0, int((gx + 0.5) * cell_size)))
        py = min(img_height - 1, max(0, int((gy + 0.5) * cell_size)))
        idx = (py * img_width + px) * 3
        return (rgb_bytes[idx], rgb_bytes[idx + 1], rgb_bytes[idx + 2])

    def _is_room_color(rgb: tuple[int, int, int]) -> bool:
        r, g, b = rgb
        # Exclude pure black/near-black background, pure white, and low-saturation neutral gray walls
        mx, mn = max(r, g, b), min(r, g, b)
        if mx < 45:
            return False
        if mn > 235:
            return False
        return (mx - mn) >= 18

    grid_rgb: list[list[tuple[int, int, int]]] = [
        [_sample_rgb(gx, gy) for gx in range(grid_w)] for gy in range(grid_h)
    ]

    # Determine the dominant chromatic color inside each room's bounding box
    room_dominant: dict[int, tuple[int, int, int]] = {}
    for seg_id, bbox in room_boxes.items():
        if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
            continue
        gx0 = max(0, int(bbox[0] / cell_size))
        gy0 = max(0, int(bbox[1] / cell_size))
        gx1 = min(grid_w - 1, int(bbox[2] / cell_size))
        gy1 = min(grid_h - 1, int(bbox[3] / cell_size))
        counts: dict[tuple[int, int, int], int] = {}
        for gy in range(gy0, gy1 + 1):
            for gx in range(gx0, gx1 + 1):
                c = grid_rgb[gy][gx]
                if _is_room_color(c):
                    # Quantize slightly to absorb anti-aliasing
                    qc = (c[0] // 8 * 8, c[1] // 8 * 8, c[2] // 8 * 8)
                    counts[qc] = counts.get(qc, 0) + 1
        if counts:
            room_dominant[seg_id] = max(counts.items(), key=lambda kv: kv[1])[0]

    results: dict[int, dict[str, Any]] = {}
    for seg_id, bbox in room_boxes.items():
        dom = room_dominant.get(seg_id)
        if dom is None:
            continue
        gx0 = max(0, int(bbox[0] / cell_size))
        gy0 = max(0, int(bbox[1] / cell_size))
        gx1 = min(grid_w - 1, int(bbox[2] / cell_size))
        gy1 = min(grid_h - 1, int(bbox[3] / cell_size))
        loc_w = max(1, gx1 - gx0 + 1)
        loc_h = max(1, gy1 - gy0 + 1)
        mask = [bytearray(loc_w) for _ in range(loc_h)]
        count = 0
        for gy in range(gy0, gy1 + 1):
            for gx in range(gx0, gx1 + 1):
                c = grid_rgb[gy][gx]
                if (
                    abs(c[0] - dom[0]) <= 22
                    and abs(c[1] - dom[1]) <= 22
                    and abs(c[2] - dom[2]) <= 22
                ):
                    mask[gy - gy0][gx - gx0] = 1
                    count += 1
        if count < 2:
            continue
        cx_loc, cy_loc = _compute_visual_center(mask, loc_w, loc_h)
        svg_paths = _trace_mask_svg_paths(
            mask,
            loc_w,
            loc_h,
            gx0 * cell_size,
            gy0 * cell_size,
            cell_size,
            cell_size,
        )
        results[seg_id] = {
            "label_x": round((gx0 + cx_loc) * cell_size, 1),
            "label_y": round((gy0 + cy_loc) * cell_size, 1),
            "bbox": [round(float(v), 1) for v in bbox[:4]],
            "paths": svg_paths,
            "area_cells": count,
        }
    return results


# --- Saved Zones & Cleaning Hardware Constants ---


def normalize_saved_zones(raw: Any) -> dict[str, list[dict[str, Any]]]:
    """Sanitize persisted saved zones dictionary keyed by robot ('downstairs'|'upstairs')."""
    out: dict[str, list[dict[str, Any]]] = {"downstairs": [], "upstairs": []}
    if not isinstance(raw, dict):
        return out
    for key in ("downstairs", "upstairs"):
        items = raw.get(key)
        if not isinstance(items, list):
            continue
        seen_ids: set[str] = set()
        # Cap stored zones per floor at 24 and enforce normalized >= 100 mm bounding boxes.
        for idx, z in enumerate(items[:24]):
            if not isinstance(z, dict):
                continue
            rect = z.get("rect")
            if not isinstance(rect, list) or len(rect) < 4:
                continue
            try:
                vx1 = int(round(float(rect[0])))
                vy1 = int(round(float(rect[1])))
                vx2 = int(round(float(rect[2])))
                vy2 = int(round(float(rect[3])))
            except (TypeError, ValueError):
                continue
            if vx1 > vx2:
                vx1, vx2 = vx2, vx1
            if vy1 > vy2:
                vy1, vy2 = vy2, vy1
            if vx2 - vx1 < 100 or vy2 - vy1 < 100:
                continue
            zid = str(z.get("id") or f"z_{key}_{idx}").strip()[:48]
            if not zid or zid in seen_ids:
                continue
            seen_ids.add(zid)
            name = str(z.get("name") or f"Zone {idx + 1}").strip()[:40]
            passes = max(1, min(3, int(z.get("passes") or 1)))
            out[key].append(
                {
                    "id": zid,
                    "name": name,
                    "rect": [vx1, vy1, vx2, vy2],
                    "passes": passes,
                }
            )
    return out


# Roborock firmware carpet-handling enum codes and mop-wash interval presets (seconds).
CARPET_CLEAN_MODE_LABELS: dict[int, str] = {
    0: "avoid",
    1: "rise",
    2: "ignore",
    3: "cross",
}

CARPET_CLEAN_MODE_CODES: dict[str, int] = {v: k for k, v in CARPET_CLEAN_MODE_LABELS.items()}

WASH_INTERVAL_OPTIONS: tuple[int, ...] = (600, 900, 1200, 1500)


# --- Local & Cloud Cleaning Schedules / Timers ---


def parse_hhmm(raw: Any, default: str = "09:00") -> str:
    """Validate and normalize an HH:MM 24-hour time string."""
    text = str(raw or "").strip()
    parts = text.split(":")
    if len(parts) < 2:
        return default
    try:
        hh = int(parts[0])
        mm = int(parts[1])
    except ValueError:
        return default
    if 0 <= hh <= 23 and 0 <= mm <= 59:
        return f"{hh:02d}:{mm:02d}"
    return default


def normalize_schedules(raw: Any) -> dict[str, list[dict[str, Any]]]:
    """Sanitize persisted per-robot cleaning schedules."""
    out: dict[str, list[dict[str, Any]]] = {"downstairs": [], "upstairs": []}
    if not isinstance(raw, dict):
        return out
    for key in ("downstairs", "upstairs"):
        items = raw.get(key)
        if not isinstance(items, list):
            continue
        seen: set[str] = set()
        for idx, item in enumerate(items[:24]):
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or f"sch_{key}_{idx}").strip()[:48]
            if not sid or sid in seen:
                continue
            seen.add(sid)
            name = str(item.get("name") or f"Schedule {idx + 1}").strip()[:48]
            time_str = parse_hhmm(item.get("time"), "09:00")
            raw_days = item.get("days")
            days: list[int] = []
            if isinstance(raw_days, list):
                for d in raw_days:
                    try:
                        di = int(d)
                        if 0 <= di <= 6 and di not in days:
                            days.append(di)
                    except (TypeError, ValueError):
                        continue
            days.sort()
            if not days:
                days = [1, 2, 3, 4, 5]

            target_type = str(item.get("target_type") or "rooms").strip().lower()
            if target_type not in ("rooms", "zones"):
                target_type = "rooms"

            room_ids: list[int] = []
            if isinstance(item.get("room_ids"), list):
                for rid in item["room_ids"]:
                    try:
                        ri = int(rid)
                        if ri not in room_ids:
                            room_ids.append(ri)
                    except (TypeError, ValueError):
                        continue

            zone_ids: list[str] = []
            if isinstance(item.get("zone_ids"), list):
                for zid in item["zone_ids"]:
                    zs = str(zid or "").strip()[:48]
                    if zs and zs not in zone_ids:
                        zone_ids.append(zs)

            passes = max(1, min(3, int(item.get("passes") or 1)))
            cleaning_mode = str(item.get("cleaning_mode") or "").strip().lower()
            if cleaning_mode not in ("", "vacuum", "vac_and_mop", "mop", "smart_mode", "custom"):
                cleaning_mode = ""

            out[key].append(
                {
                    "id": sid,
                    "name": name,
                    "enabled": bool(item.get("enabled", True)),
                    "time": time_str,
                    "days": days,  # 0=Sun, 1=Mon, ..., 6=Sat
                    "target_type": target_type,
                    "room_ids": room_ids,
                    "zone_ids": zone_ids,
                    "passes": passes,
                    "cleaning_mode": cleaning_mode,
                    "last_run_date": str(item.get("last_run_date") or "").strip()[:20],
                }
            )
    return out


def schedule_matches_moment(
    sched: dict[str, Any],
    weekday_sun0: int,
    hhmm: str,
    ymd: str,
) -> bool:
    """Return True if an enabled schedule is due at (weekday_sun0, hhmm) and hasn't run on ymd."""
    if not isinstance(sched, dict) or not sched.get("enabled"):
        return False
    if str(sched.get("last_run_date") or "") == ymd:
        return False
    if str(sched.get("time") or "") != hhmm:
        return False
    days = sched.get("days")
    if not isinstance(days, list) or weekday_sun0 not in days:
        return False
    target_type = sched.get("target_type", "rooms")
    if target_type == "rooms":
        return bool(sched.get("room_ids"))
    if target_type == "zones":
        return bool(sched.get("zone_ids"))
    return False


# Roborock protocol numeric codes for suction power, water-box flow, and mop route pattern.
FAN_POWER_LABELS: dict[int, str] = {
    101: "Quiet",
    102: "Balanced",
    103: "Turbo",
    104: "Max",
    105: "Off",
    106: "Custom",
    108: "Max+",
    110: "Smart",
}

WATER_BOX_LABELS: dict[int, str] = {
    200: "Off",
    201: "Mild",
    202: "Standard",
    203: "Intense",
    204: "Custom",
    207: "Extreme",
    209: "Smart",
}

MOP_MODE_LABELS: dict[int, str] = {
    300: "Standard",
    301: "Deep",
    302: "Custom",
    303: "Deep+",
    304: "Fast",
}

_CRON_DOW_NAMES: dict[str, int] = {
    "SUN": 0,
    "MON": 1,
    "TUE": 2,
    "WED": 3,
    "THU": 4,
    "FRI": 5,
    "SAT": 6,
}


def parse_roborock_cron(cron_str: Any) -> dict[str, Any]:
    """Parse Roborock 5-field cron ('MM HH * * <dow>') into {'time': 'HH:MM', 'days': [0..6]}."""
    parts = str(cron_str or "").strip().split()
    if len(parts) < 5:
        return {"time": "", "days": [0, 1, 2, 3, 4, 5, 6]}
    mm_raw, hh_raw, _, _, dow_raw = parts[:5]
    try:
        hh = max(0, min(23, int(hh_raw)))
        mm = max(0, min(59, int(mm_raw)))
        time_str = f"{hh:02d}:{mm:02d}"
    except ValueError:
        time_str = ""

    dow = dow_raw.strip().upper()
    if dow in ("*", "?", "0-6", "1-7", "0,1,2,3,4,5,6"):
        days = [0, 1, 2, 3, 4, 5, 6]
    else:
        days_set: set[int] = set()
        for tok in dow.split(","):
            tok = tok.strip()
            if not tok:
                continue
            if "-" in tok:
                lo_s, hi_s = tok.split("-", 1)
                lo = _CRON_DOW_NAMES.get(lo_s, int(lo_s) if lo_s.isdigit() else -1)
                hi = _CRON_DOW_NAMES.get(hi_s, int(hi_s) if hi_s.isdigit() else -1)
                if 0 <= lo <= 7 and 0 <= hi <= 7:
                    # Normalize both cron Sunday conventions (0 and 7) into 0..6 via modulo 7.
                    for v in range(lo, hi + 1):
                        days_set.add(v % 7)
            elif tok in _CRON_DOW_NAMES:
                days_set.add(_CRON_DOW_NAMES[tok])
            elif tok.isdigit():
                days_set.add(int(tok) % 7)
        days = sorted(days_set) if days_set else [0, 1, 2, 3, 4, 5, 6]
    return {"time": time_str, "days": days}


def _decode_cloud_schedule_params(sched: dict[str, Any]) -> dict[str, Any]:
    """Extract clean rooms, passes, and mode metadata from a Roborock HomeDataSchedule dict."""
    cron_str = str(sched.get("cron") or "")
    parsed_cron = parse_roborock_cron(cron_str)
    param_obj = sched.get("param") if isinstance(sched.get("param"), dict) else {}
    params_list = param_obj.get("params") if isinstance(param_obj.get("params"), list) else []
    p0 = params_list[0] if params_list and isinstance(params_list[0], dict) else {}

    seg_raw = str(p0.get("segments") or "").strip()
    room_ids: list[int] = []
    if seg_raw and seg_raw != "0":
        for tok in seg_raw.split(","):
            tok = tok.strip()
            if tok.isdigit() and int(tok) > 0:
                room_ids.append(int(tok))
    is_all_rooms = len(room_ids) == 0

    try:
        repeat = max(1, min(3, int(p0.get("repeat") or 1)))
    except (TypeError, ValueError):
        repeat = 1
    try:
        fan_code = int(p0.get("fan_power")) if p0.get("fan_power") is not None else None
    except (TypeError, ValueError):
        fan_code = None
    try:
        water_code = int(p0.get("water_box_mode")) if p0.get("water_box_mode") is not None else None
    except (TypeError, ValueError):
        water_code = None
    try:
        mop_code = int(p0.get("mop_mode")) if p0.get("mop_mode") is not None else None
    except (TypeError, ValueError):
        mop_code = None

    # Infer high-level mode from Roborock sentinel codes (105 = suction off, 200 = water off).
    if fan_code == 105 and water_code not in (None, 200):
        cleaning_mode = "mop"
    elif water_code == 200:
        cleaning_mode = "vacuum"
    else:
        cleaning_mode = "vac_and_mop"

    return {
        "cloud_id": sched.get("id"),
        "timer_name": str(p0.get("name") or ""),
        "cron": cron_str,
        "time": parsed_cron["time"],
        "days": parsed_cron["days"],
        "repeated": bool(sched.get("repeated", True)),
        "enabled": bool(sched.get("enabled", False)),
        "room_ids": room_ids,
        "is_all_rooms": is_all_rooms,
        "passes": repeat,
        "cleaning_mode": cleaning_mode,
        "fan_label": FAN_POWER_LABELS.get(fan_code, "") if fan_code is not None else "",
        "water_label": WATER_BOX_LABELS.get(water_code, "") if water_code is not None else "",
        "mop_label": MOP_MODE_LABELS.get(mop_code, "") if mop_code is not None else "",
    }


def parse_roborock_timers(
    local_timers: Any,
    server_timers: Any,
    cloud_schedules: Any = None,
) -> list[dict[str, Any]]:
    """Normalize local `get_timer`, cloud `get_server_timer`, and `get_schedules` details."""
    cloud_by_name: dict[str, dict[str, Any]] = {}
    if isinstance(cloud_schedules, list):
        for cs in cloud_schedules:
            if not isinstance(cs, dict):
                continue
            dec = _decode_cloud_schedule_params(cs)
            if dec["timer_name"]:
                cloud_by_name[dec["timer_name"]] = dec

    out: list[dict[str, Any]] = []
    if isinstance(local_timers, list):
        for entry in local_timers:
            if not isinstance(entry, list) or len(entry) < 3:
                continue
            tid = str(entry[0])
            enabled = str(entry[1]).lower() == "on"
            detail = entry[2] if isinstance(entry[2], list) else []
            cron_str = str(detail[0]) if detail else ""
            pc = parse_roborock_cron(cron_str)
            out.append(
                {
                    "id": tid,
                    "kind": "local",
                    "enabled": enabled,
                    "cron": cron_str,
                    "time": pc["time"],
                    "days": pc["days"],
                    "room_ids": [],
                    "is_all_rooms": True,
                    "passes": 1,
                    "cleaning_mode": "vac_and_mop",
                    "fan_label": "",
                    "water_label": "",
                    "mop_label": "",
                    "label": cron_str or f"Device Timer {tid[-4:]}",
                }
            )

    seen_server: set[str] = set()
    if isinstance(server_timers, list):
        for idx, entry in enumerate(server_timers):
            if not isinstance(entry, list) or len(entry) < 2:
                continue
            tid = str(entry[0])
            seen_server.add(tid)
            enabled = str(entry[1]).lower() == "on"
            dec = cloud_by_name.get(tid)
            if dec:
                out.append(
                    {
                        "id": tid,
                        "cloud_id": dec["cloud_id"],
                        "kind": "server",
                        "enabled": enabled,
                        "cron": dec["cron"],
                        "time": dec["time"],
                        "days": dec["days"],
                        "room_ids": dec["room_ids"],
                        "is_all_rooms": dec["is_all_rooms"],
                        "passes": dec["passes"],
                        "cleaning_mode": dec["cleaning_mode"],
                        "fan_label": dec["fan_label"],
                        "water_label": dec["water_label"],
                        "mop_label": dec["mop_label"],
                        "label": f"Roborock Schedule #{idx + 1}",
                    }
                )
            else:
                out.append(
                    {
                        "id": tid,
                        "kind": "server",
                        "enabled": enabled,
                        "cron": "",
                        "time": "",
                        "days": [0, 1, 2, 3, 4, 5, 6],
                        "room_ids": [],
                        "is_all_rooms": True,
                        "passes": 1,
                        "cleaning_mode": "",
                        "fan_label": "",
                        "water_label": "",
                        "mop_label": "",
                        "label": f"Roborock App Timer #{idx + 1}",
                    }
                )

    # Include any cloud schedules not listed in get_server_timer
    for tname, dec in cloud_by_name.items():
        if tname not in seen_server:
            out.append(
                {
                    "id": tname,
                    "cloud_id": dec["cloud_id"],
                    "kind": "server",
                    "enabled": dec["enabled"],
                    "cron": dec["cron"],
                    "time": dec["time"],
                    "days": dec["days"],
                    "room_ids": dec["room_ids"],
                    "is_all_rooms": dec["is_all_rooms"],
                    "passes": dec["passes"],
                    "cleaning_mode": dec["cleaning_mode"],
                    "fan_label": dec["fan_label"],
                    "water_label": dec["water_label"],
                    "mop_label": dec["mop_label"],
                    "label": "Roborock App Schedule",
                }
            )

    out.sort(key=lambda item: (item.get("time") or "99:99", item.get("id") or ""))
    return out


# --- Live Tracking State & Lightweight Pose / Path Extraction ---

ACTIVE_VACUUM_STATES: frozenset[str] = frozenset(
    {
        "cleaning",
        "segment_cleaning",
        "zoned_cleaning",
        "spot_cleaning",
        "returning",
        "returning_home",
        "docking",
        "going_to_target",
        "going_to_wash_the_mop",
        "back_to_dock_washing_duster",
        "mapping",
        "patrol",
        "manual_mode",
        "remote_control_active",
        "robot_status_mopping",
        "clean_mop_cleaning",
        "clean_mop_mopping",
        "segment_mopping",
        "segment_clean_mop_cleaning",
        "segment_clean_mop_mopping",
        "zoned_mopping",
        "zoned_clean_mop_cleaning",
        "zoned_clean_mop_mopping",
    }
)


def is_robot_actively_moving(
    vacuum_state: str | None,
    status_state: str | None = None,
    cleaning_binary: str | None = None,
) -> bool:
    """Return True when a Roborock is actively moving/cleaning on the floorplan."""
    if str(cleaning_binary or "").strip().lower() == "on":
        return True
    vac = str(vacuum_state or "").strip().lower()
    st = str(status_state or "").strip().lower()
    return vac in ACTIVE_VACUUM_STATES or st in ACTIVE_VACUUM_STATES


def compute_svg_heading_deg(
    vac_angle_deg: float,
    affine: dict[str, Any] | None,
) -> float:
    """Project a Roborock heading angle (degrees in vacuum space) into SVG image degrees."""
    rad = math.radians(float(vac_angle_deg or 0.0))
    dx_v = math.cos(rad)
    dy_v = math.sin(rad)
    mat = affine.get("vac_to_img") if isinstance(affine, dict) else None
    if isinstance(mat, (list, tuple)) and len(mat) >= 6:
        dx_i = float(mat[0]) * dx_v + float(mat[1]) * dy_v
        dy_i = float(mat[3]) * dx_v + float(mat[4]) * dy_v
    else:
        dx_i = dx_v
        dy_i = -dy_v
    if abs(dx_i) < 1e-9 and abs(dy_i) < 1e-9:
        return 0.0
    return round(math.degrees(math.atan2(dy_i, dx_i)), 1)


def extract_live_pose_from_map_data(
    map_data: Any | None,
    affine: dict[str, Any] | None = None,
    min_path_step_px: float = 2.5,
    max_path_points: int = 450,
) -> dict[str, Any]:
    """Extract lightweight live vacuum pose, charger, and cleaning path from MapData.

    Avoids PIL image decoding and room polygon tracing so it runs in sub-millisecond
    time on every live poll tick.
    """
    if map_data is None:
        return {
            "available": False,
            "width": 0,
            "height": 0,
            "calibration": affine,
            "vacuum": None,
            "charger": None,
            "path": [],
        }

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

    resolved_affine = affine
    if resolved_affine is None and hasattr(map_data, "calibration") and callable(map_data.calibration):
        try:
            resolved_affine = solve_affine_calibration(map_data.calibration())
        except Exception:
            resolved_affine = None

    charger_img = None
    vac_img = None
    path_polylines: list[list[list[float]]] = []

    if resolved_affine is not None and isinstance(resolved_affine.get("vac_to_img"), (list, tuple)):
        v2i = resolved_affine["vac_to_img"]
        ch = getattr(map_data, "charger", None)
        if ch is not None and hasattr(ch, "x") and hasattr(ch, "y"):
            cx, cy = apply_affine(v2i, float(ch.x), float(ch.y))
            charger_img = {"x": round(cx, 1), "y": round(cy, 1)}

        vp = getattr(map_data, "vacuum_position", None)
        if vp is not None and hasattr(vp, "x") and hasattr(vp, "y"):
            vx, vy = apply_affine(v2i, float(vp.x), float(vp.y))
            raw_a = float(getattr(vp, "a", 0) or 0)
            vac_img = {
                "x": round(vx, 1),
                "y": round(vy, 1),
                "a": raw_a,
                "heading_svg": compute_svg_heading_deg(raw_a, resolved_affine),
            }

        # Extract downsampled cleaning trail polylines (if MapData.path is present)
        raw_path = getattr(map_data, "path", None)
        raw_segs = getattr(raw_path, "path", None) if raw_path is not None else None
        if isinstance(raw_segs, (list, tuple)):
            step_sq = max(0.25, float(min_path_step_px) ** 2)
            total_pts = 0
            for seg in raw_segs:
                if total_pts >= max_path_points:
                    break
                if not isinstance(seg, (list, tuple)) or not seg:
                    continue
                poly: list[list[float]] = []
                last_x: float | None = None
                last_y: float | None = None
                for pt in seg:
                    if total_pts >= max_path_points:
                        break
                    px_raw = getattr(pt, "x", None)
                    py_raw = getattr(pt, "y", None)
                    if px_raw is None or py_raw is None:
                        continue
                    ix, iy = apply_affine(v2i, float(px_raw), float(py_raw))
                    if last_x is not None and last_y is not None:
                        if (ix - last_x) ** 2 + (iy - last_y) ** 2 < step_sq:
                            continue
                    rx, ry = round(ix, 1), round(iy, 1)
                    poly.append([rx, ry])
                    last_x, last_y = rx, ry
                    total_pts += 1
                if len(poly) >= 2:
                    path_polylines.append(poly)

    return {
        "available": bool(resolved_affine is not None and (vac_img is not None or img_w > 0)),
        "width": img_w,
        "height": img_h,
        "calibration": resolved_affine,
        "vacuum": vac_img,
        "charger": charger_img,
        "path": path_polylines,
    }


# --- Silent Auto-Redock (Dock Disconnect Glitch Guard) Helpers ---

DOCK_GUARD_BUSY_STATUSES: frozenset[str] = frozenset(
    {
        "paused",
        "washing_the_mop",
        "emptying_the_bin",
        "attaching_the_mop",
        "detaching_the_mop",
        "air_drying_stopping",
        "updating",
        "shutting_down",
        "device_offline",
        "locked",
        "in_call",
    }
)

DOCK_GUARD_RECOVERABLE_ERRORS: frozenset[str] = frozenset(
    {
        "",
        "none",
        "unknown",
        "unavailable",
        "charging_error",
        "dock_locator_error",
        "return_to_dock_fail",
        "dock",
        "low_battery",
    }
)


def normalize_dock_guard(raw: Any) -> dict[str, dict[str, Any]]:
    """Normalize persisted per-robot Silent Auto-Redock watchdog configuration."""
    out: dict[str, dict[str, Any]] = {}
    src = raw if isinstance(raw, dict) else {}
    for rk in ("downstairs", "upstairs"):
        entry = src.get(rk) if isinstance(src.get(rk), dict) else {}
        try:
            saved_vol = max(0, min(100, int(round(float(entry.get("saved_volume", 90))))))
        except (TypeError, ValueError):
            saved_vol = 90
        try:
            count = max(0, int(entry.get("redock_count", 0) or 0))
        except (TypeError, ValueError):
            count = 0
        try:
            last_at = max(0, int(entry.get("last_redock_at", 0) or 0))
        except (TypeError, ValueError):
            last_at = 0
        out[rk] = {
            "enabled": bool(entry.get("enabled", False)),
            "saved_volume": saved_vol,
            "redock_count": count,
            "last_redock_at": last_at,
        }
    return out


def should_dock_guard_redock(
    vacuum_state: str | None,
    status_state: str | None = None,
    charging_binary: str | None = None,
    cleaning_binary: str | None = None,
    vacuum_error: str | None = None,
) -> tuple[bool, str]:
    """Decide whether Silent Auto-Redock should dispatch `return_to_base` now.

    Returns ``(should_redock, reason)``. Never interrupts active cleaning,
    intentional pauses, dock washing/emptying, or an in-progress return trip,
    and avoids driving into mechanical/trapped hardware faults.
    """
    vac = str(vacuum_state or "").strip().lower()
    st = str(status_state or "").strip().lower()
    chg = str(charging_binary or "").strip().lower()
    cln = str(cleaning_binary or "").strip().lower()
    err = str(vacuum_error or "").strip().lower()

    if cln == "on":
        return False, "cleaning"
    if st in ACTIVE_VACUUM_STATES:
        return False, st
    if vac in ("cleaning", "returning", "paused", "unavailable", "unknown", ""):
        return False, vac or "unknown"
    if st in DOCK_GUARD_BUSY_STATUSES:
        return False, st
    if err not in DOCK_GUARD_RECOVERABLE_ERRORS:
        return False, f"error:{err}"

    # Already securely charging or topped off on the dock with no charging fault
    if st == "charging_complete" and vac == "docked" and err in ("", "none", "unknown", "unavailable"):
        return False, "charging_complete"
    if st == "charging" and vac == "docked" and chg != "off" and err in ("", "none", "unknown", "unavailable"):
        return False, "charging"

    if st in ("charger_disconnected", "charging_problem"):
        return True, st
    if err in ("charging_error", "return_to_dock_fail", "dock_locator_error"):
        return True, err
    if vac in ("idle", "error") or st == "idle":
        return True, "idle_off_dock"
    if chg == "off" and st != "charging_complete":
        return True, "not_charging"
    return False, "ok"



