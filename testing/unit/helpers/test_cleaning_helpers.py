"""Unit tests for pure Roborock map, zone, and schedule helpers in home_hub.helpers.cleaning_helpers.

Verifies room naming/icons, affine map-to-vacuum coordinate calibration, binary
.rr image-block parsing (raw/gzip/zlib, 24- and 28-byte headers), room polygon
extraction and label de-overlapping, saved-zone normalization, local schedule
matching, and Roborock cron/timer parsing.
"""

from __future__ import annotations

import gzip
import struct
import unittest
import zlib

from home_hub.helpers import cleaning_helpers as ch


# --- Binary Map Fixture Factory ---


def _build_rr_payload(
    width: int,
    height: int,
    pixels: bytes,
    top: int = 400,
    left: int = 400,
    hdr_len: int = 28,
    compress: str = "none",
) -> bytes:
    """Synthesize a valid Roborock .rr binary map payload containing an IMAGE block."""
    # File header: "RR" + hdr_len(20) + data_len + major(1) + minor(1) + map_idx(0) + seq(1)
    if hdr_len == 28:
        img_hdr = struct.pack("<HHIiiiiii", 2, 28, len(pixels), 0, top, left, height, width, 0)[:28]
    else:
        img_hdr = struct.pack("<HHIiiii", 2, 24, len(pixels), top, left, height, width)
    block = img_hdr + pixels
    file_hdr = struct.pack("<2sHIHHII", b"RR", 20, len(block), 1, 1, 0, 1)
    raw = file_hdr + block
    if compress == "gzip":
        return gzip.compress(raw)
    if compress == "zlib":
        return zlib.compress(raw)
    return raw


class TestCleaningHelpers(unittest.TestCase):
    # --- Room Formatting & Coordinate Calibration ---

    def test_room_icons_and_name_formatting(self) -> None:
        self.assertEqual(ch.icon_for_room_name("Kitchen"), "🍳")
        self.assertEqual(ch.icon_for_room_name("Downstairs Bathroom"), "🚿")
        self.assertEqual(ch.icon_for_room_name("Master Bedroom"), "🛏️")
        self.assertEqual(ch.icon_for_room_name("Dining room"), "🍽️")
        self.assertEqual(ch.icon_for_room_name("Laundry Room"), "🧺")
        self.assertEqual(ch.icon_for_room_name("Study"), "💻")
        self.assertEqual(ch.icon_for_room_name("Entryway Hall"), "🚪")
        self.assertEqual(ch.icon_for_room_name("Sunroom"), "🏠")

        self.assertEqual(ch.format_room_name("dining room"), "Dining Room")
        self.assertEqual(ch.format_room_name("Girl’s Room"), "Girl's Room")
        self.assertEqual(ch.format_room_name("iPad Room"), "iPad Room")
        self.assertEqual(ch.format_room_name(""), "Room")

    def test_affine_calibration_and_zone_round_trip(self) -> None:
        self.assertIsNone(ch.solve_affine_calibration([]))
        self.assertIsNone(ch.solve_affine_calibration([{"map": {"x": 0}, "vacuum": {"x": 0}}]))

        cal_pts = [
            {"vacuum": {"x": 25500, "y": 25500}, "map": {"x": 744.0, "y": 512.0}},
            {"vacuum": {"x": 35500, "y": 25500}, "map": {"x": 1544.0, "y": 512.0}},
            {"vacuum": {"x": 25500, "y": 35500}, "map": {"x": 744.0, "y": -288.0}},
        ]
        affine = ch.solve_affine_calibration(cal_pts)
        self.assertIsNotNone(affine)
        assert affine is not None
        self.assertAlmostEqual(affine["mm_per_px"], 12.5, places=2)

        # Round-trip a box from image -> vacuum -> image
        vac_zone = ch.img_rect_to_roborock_zone(600, 400, 800, 600, affine, passes=2)
        self.assertIsNotNone(vac_zone)
        assert vac_zone is not None
        self.assertEqual(vac_zone[4], 2)
        self.assertLess(vac_zone[0], vac_zone[2])
        self.assertLess(vac_zone[1], vac_zone[3])

        back = ch.roborock_zone_to_img_rect(vac_zone[0], vac_zone[1], vac_zone[2], vac_zone[3], affine)
        self.assertIsNotNone(back)
        assert back is not None
        self.assertAlmostEqual(back[0], 600.0, places=1)
        self.assertAlmostEqual(back[1], 400.0, places=1)
        self.assertAlmostEqual(back[2], 800.0, places=1)
        self.assertAlmostEqual(back[3], 600.0, places=1)

        # Too-small box returns None
        self.assertIsNone(ch.img_rect_to_roborock_zone(600, 400, 602, 402, affine, passes=1))
        self.assertIsNone(ch.img_rect_to_roborock_zone(0, 0, 100, 100, {}))
        self.assertIsNone(ch.roborock_zone_to_img_rect(0, 0, 100, 100, {}))

    # --- Binary Map Parsing & Room Shape Extraction ---

    def test_parse_rr_image_block_variants(self) -> None:
        self.assertIsNone(ch.parse_rr_image_block(b""))
        self.assertIsNone(ch.parse_rr_image_block(b"NOT_RR_DATA" * 4))

        pix = bytes([20 << 3] * 16)
        raw = _build_rr_payload(4, 4, pix, top=500, left=510, hdr_len=28, compress="none")
        blk = ch.parse_rr_image_block(raw)
        self.assertIsNotNone(blk)
        assert blk is not None
        self.assertEqual((blk["top"], blk["left"], blk["width"], blk["height"]), (500, 510, 4, 4))

        # Gzip & zlib compressed + 24-byte header variant
        gz = _build_rr_payload(4, 4, pix, top=420, left=430, hdr_len=24, compress="gzip")
        blk_gz = ch.parse_rr_image_block(gz)
        self.assertIsNotNone(blk_gz)
        assert blk_gz is not None
        self.assertEqual((blk_gz["top"], blk_gz["left"]), (420, 430))

        zl = _build_rr_payload(4, 4, pix, top=410, left=415, hdr_len=28, compress="zlib")
        self.assertIsNotNone(ch.parse_rr_image_block(zl))

    def test_extract_room_shapes_from_rr_and_rgb_and_deoverlap(self) -> None:
        cal_pts = [
            {"vacuum": {"x": 20000, "y": 20000}, "map": {"x": 0.0, "y": 400.0}},
            {"vacuum": {"x": 30000, "y": 20000}, "map": {"x": 400.0, "y": 400.0}},
            {"vacuum": {"x": 20000, "y": 30000}, "map": {"x": 0.0, "y": 0.0}},
        ]
        affine = ch.solve_affine_calibration(cal_pts)
        assert affine is not None

        # Build a 40x40 RR grid containing Room 20 (left half) and Room 19 (right half) + a stray speckle
        w, h = 40, 40
        buf = bytearray(w * h)
        for y in range(5, 35):
            for x in range(4, 18):
                buf[y * w + x] = 20 << 3
            for x in range(22, 36):
                buf[y * w + x] = 19 << 3
        # Add 1-cell hole inside room 20 to exercise hole filling
        buf[20 * w + 10] = 0
        # Add unassigned floor 255 pixel
        buf[0] = 255

        rr_blk = {"top": 400, "left": 400, "width": w, "height": h, "pixels": bytes(buf)}
        shapes = ch.extract_room_shapes_from_rr(rr_blk, affine, 400, 400, target_room_ids={19, 20})
        self.assertIn(20, shapes)
        self.assertIn(19, shapes)
        self.assertTrue(len(shapes[20]["paths"]) >= 1)
        self.assertTrue(shapes[20]["paths"][0].startswith("M"))
        self.assertTrue(shapes[20]["paths"][0].endswith("Z"))

        # RGB fallback extraction
        rgb = bytearray(100 * 100 * 3)
        for y in range(10, 45):
            for x in range(10, 45):
                idx = (y * 100 + x) * 3
                rgb[idx : idx + 3] = bytes((30, 180, 210))
        rgb_shapes = ch.extract_room_shapes_from_rgb_grid(bytes(rgb), 100, 100, {20: [8, 8, 48, 48]})
        self.assertIn(20, rgb_shapes)
        self.assertTrue(rgb_shapes[20]["paths"])

        # Label de-overlap separates identical label points
        rooms = [
            {"id": 1, "label_x": 100.0, "label_y": 100.0, "bbox": [20.0, 20.0, 220.0, 220.0]},
            {"id": 2, "label_x": 105.0, "label_y": 100.0, "bbox": [20.0, 20.0, 220.0, 220.0]},
        ]
        ch.deoverlap_room_labels(rooms, min_dist_px=90.0)
        dist = abs(rooms[1]["label_x"] - rooms[0]["label_x"])
        self.assertGreater(dist, 50.0)

        # Content bounds tightly wraps rooms + charger
        bounds = ch.compute_content_bounds(
            rooms, 500, 500, charger={"x": 240.0, "y": 50.0}, vacuum={"x": 100.0, "y": 100.0}, pad=10.0
        )
        self.assertEqual(len(bounds), 4)
        self.assertGreater(bounds[2], 200.0)

    # --- Saved Zones, Schedules & Roborock Timers ---

    def test_normalize_saved_zones(self) -> None:
        raw = {
            "downstairs": [
                {"id": "z1", "name": "Under Table", "rect": [26000, 24000, 24000, 22000], "passes": 2},
                {"id": "z1", "name": "Duplicate", "rect": [20000, 20000, 22000, 22000], "passes": 1},
                {"id": "tiny", "name": "Too Small", "rect": [20000, 20000, 20020, 20020], "passes": 1},
                {"id": "bad", "name": "Bad", "rect": ["x", "y", "z", "w"]},
            ],
            "upstairs": [
                {"name": "Office Desk", "rect": [15000, 15000, 17000, 17000], "passes": 9},
            ],
        }
        clean = ch.normalize_saved_zones(raw)
        self.assertEqual(len(clean["downstairs"]), 1)
        self.assertEqual(clean["downstairs"][0]["rect"], [24000, 22000, 26000, 24000])
        self.assertEqual(clean["downstairs"][0]["passes"], 2)
        self.assertEqual(len(clean["upstairs"]), 1)
        self.assertEqual(clean["upstairs"][0]["passes"], 3)
        self.assertEqual(ch.normalize_saved_zones("bad"), {"downstairs": [], "upstairs": []})

    def test_schedules_hhmm_matching_and_timer_parsers(self) -> None:
        self.assertEqual(ch.parse_hhmm("7:5"), "07:05")
        self.assertEqual(ch.parse_hhmm("25:99", "08:00"), "08:00")
        self.assertEqual(ch.parse_hhmm("bad", "09:30"), "09:30")

        norm = ch.normalize_schedules(
            {
                "downstairs": [
                    {
                        "id": "s1",
                        "name": "Weekday Kitchen",
                        "enabled": True,
                        "time": "9:30",
                        "days": [5, 1, 1, 9],
                        "target_type": "rooms",
                        "room_ids": [20, 16, "bad"],
                        "passes": 2,
                        "cleaning_mode": "vac_and_mop",
                    },
                    {"id": "s1", "name": "Dup"},
                ],
                "upstairs": [
                    {
                        "id": "s2",
                        "name": "Zone Run",
                        "enabled": True,
                        "time": "14:00",
                        "days": [],
                        "target_type": "zones",
                        "zone_ids": ["z_1"],
                        "passes": 9,
                        "cleaning_mode": "invalid",
                    }
                ],
            }
        )
        self.assertEqual(len(norm["downstairs"]), 1)
        s1 = norm["downstairs"][0]
        self.assertEqual(s1["time"], "09:30")
        self.assertEqual(s1["days"], [1, 5])
        self.assertEqual(s1["room_ids"], [20, 16])
        self.assertTrue(ch.schedule_matches_moment(s1, 1, "09:30", "2026-11-25"))
        self.assertFalse(ch.schedule_matches_moment(s1, 2, "09:30", "2026-11-25"))
        self.assertFalse(ch.schedule_matches_moment({**s1, "last_run_date": "2026-11-25"}, 1, "09:30", "2026-11-25"))
        self.assertFalse(ch.schedule_matches_moment({**s1, "enabled": False}, 1, "09:30", "2026-11-25"))

        s2 = norm["upstairs"][0]
        self.assertEqual(s2["days"], [1, 2, 3, 4, 5])
        self.assertEqual(s2["passes"], 3)
        self.assertEqual(s2["cleaning_mode"], "")
        self.assertTrue(ch.schedule_matches_moment(s2, 3, "14:00", "2026-11-25"))

        self.assertEqual(ch.parse_roborock_cron("15 23 * * ?"), {"time": "23:15", "days": [0, 1, 2, 3, 4, 5, 6]})
        self.assertEqual(ch.parse_roborock_cron("30 8 * * 1-5"), {"time": "08:30", "days": [1, 2, 3, 4, 5]})
        self.assertEqual(ch.parse_roborock_cron("00 9 * * MON,WED,FRI"), {"time": "09:00", "days": [1, 3, 5]})

        timers = ch.parse_roborock_timers(
            [["1001", "on", ["30 9 * * 1,3,5"]]],
            [["1733544687117", "off", 0]],
            [
                {
                    "id": 2385360,
                    "cron": "00 9 * * ?",
                    "repeated": True,
                    "enabled": False,
                    "param": {
                        "params": [
                            {
                                "repeat": 2,
                                "water_box_mode": 202,
                                "segments": "16,20",
                                "fan_power": 102,
                                "mop_mode": 300,
                                "name": "1733544687117",
                            }
                        ]
                    },
                },
                {
                    "id": 999,
                    "cron": "30 6 * * ?",
                    "repeated": True,
                    "enabled": True,
                    "param": {
                        "params": [
                            {
                                "repeat": 1,
                                "water_box_mode": 200,
                                "segments": "23",
                                "fan_power": 108,
                                "mop_mode": 300,
                                "name": "extra_cloud_only",
                            }
                        ]
                    },
                },
            ],
        )
        self.assertEqual(len(timers), 3)
        # Sorted chronologically: 06:30, 09:00, 09:30
        self.assertEqual(timers[0]["time"], "06:30")
        self.assertEqual(timers[0]["cleaning_mode"], "vacuum")
        self.assertEqual(timers[0]["fan_label"], "Max+")
        self.assertEqual(timers[1]["time"], "09:00")
        self.assertEqual(timers[1]["room_ids"], [16, 20])
        self.assertEqual(timers[1]["passes"], 2)
        self.assertEqual(timers[1]["cleaning_mode"], "vac_and_mop")
        self.assertEqual(timers[2]["kind"], "local")

    def test_live_pose_heading_and_active_state_helpers(self) -> None:
        from types import SimpleNamespace

        self.assertTrue(ch.is_robot_actively_moving("cleaning", "docked", "off"))
        self.assertTrue(ch.is_robot_actively_moving("idle", "segment_cleaning", "off"))
        self.assertTrue(ch.is_robot_actively_moving("idle", "charging", "on"))
        self.assertTrue(ch.is_robot_actively_moving("returning", "returning_home", "off"))
        self.assertFalse(ch.is_robot_actively_moving("docked", "charging", "off"))
        self.assertFalse(ch.is_robot_actively_moving("paused", "paused", "off"))

        cal = ch.solve_affine_calibration(
            [
                {"vacuum": {"x": 20000, "y": 20000}, "map": {"x": 0.0, "y": 400.0}},
                {"vacuum": {"x": 21200, "y": 20000}, "map": {"x": 400.0, "y": 400.0}},
                {"vacuum": {"x": 20000, "y": 21200}, "map": {"x": 0.0, "y": 0.0}},
            ]
        )
        self.assertIsNotNone(cal)
        # +90 deg in vacuum Y-up space points straight up (-90 deg in SVG Y-down space)
        self.assertAlmostEqual(ch.compute_svg_heading_deg(90.0, cal), -90.0, places=1)
        self.assertAlmostEqual(ch.compute_svg_heading_deg(0.0, cal), 0.0, places=1)
        self.assertAlmostEqual(ch.compute_svg_heading_deg(90.0, None), -90.0, places=1)

        empty = ch.extract_live_pose_from_map_data(None)
        self.assertFalse(empty["available"])
        self.assertEqual(empty["path"], [])

        fake_md = SimpleNamespace(
            image=SimpleNamespace(size=SimpleNamespace(x=400, y=400), data=None),
            charger=SimpleNamespace(x=20000, y=20000),
            vacuum_position=SimpleNamespace(x=20600, y=20600, a=90.0),
            path=SimpleNamespace(
                path=[
                    [
                        SimpleNamespace(x=20000, y=20000),
                        SimpleNamespace(x=20001, y=20001),  # filtered by min_path_step_px
                        SimpleNamespace(x=20600, y=20600),
                    ]
                ]
            ),
            calibration=lambda: [
                {"vacuum": {"x": 20000, "y": 20000}, "map": {"x": 0.0, "y": 400.0}},
                {"vacuum": {"x": 21200, "y": 20000}, "map": {"x": 400.0, "y": 400.0}},
                {"vacuum": {"x": 20000, "y": 21200}, "map": {"x": 0.0, "y": 0.0}},
            ],
        )
        pose = ch.extract_live_pose_from_map_data(fake_md)
        self.assertTrue(pose["available"])
        self.assertEqual(pose["width"], 400)
        self.assertAlmostEqual(pose["vacuum"]["x"], 200.0, places=1)
        self.assertAlmostEqual(pose["vacuum"]["y"], 200.0, places=1)
        self.assertAlmostEqual(pose["vacuum"]["heading_svg"], -90.0, places=1)
        self.assertEqual(len(pose["path"]), 1)
        self.assertEqual(len(pose["path"][0]), 2)

    def test_dock_guard_normalization_and_redock_decision_matrix(self) -> None:
        norm = ch.normalize_dock_guard({"upstairs": {"enabled": True, "saved_volume": 85, "redock_count": 3}})
        self.assertTrue(norm["upstairs"]["enabled"])
        self.assertEqual(norm["upstairs"]["saved_volume"], 85)
        self.assertEqual(norm["upstairs"]["redock_count"], 3)
        self.assertFalse(norm["downstairs"]["enabled"])
        self.assertEqual(norm["downstairs"]["saved_volume"], 90)

        # Classic dock glitch: idle + charger_disconnected + charging_error + charging off -> REDOCK
        ok, reason = ch.should_dock_guard_redock("idle", "charger_disconnected", "off", "off", "charging_error")
        self.assertTrue(ok)
        self.assertEqual(reason, "charger_disconnected")

        # Idle off dock without explicit error -> REDOCK
        ok2, _ = ch.should_dock_guard_redock("idle", "idle", "off", "off", "none")
        self.assertTrue(ok2)

        # Securely docked & charging / charging_complete -> DO NOT redock
        self.assertFalse(ch.should_dock_guard_redock("docked", "charging", "on", "off", "none")[0])
        self.assertFalse(ch.should_dock_guard_redock("docked", "charging_complete", "off", "off", "none")[0])

        # Active cleaning, returning, paused, or dock washing -> DO NOT interrupt
        self.assertFalse(ch.should_dock_guard_redock("cleaning", "segment_cleaning", "off", "on", "none")[0])
        self.assertFalse(ch.should_dock_guard_redock("returning", "returning_home", "off", "off", "none")[0])
        self.assertFalse(ch.should_dock_guard_redock("paused", "paused", "off", "off", "none")[0])
        self.assertFalse(ch.should_dock_guard_redock("docked", "washing_the_mop", "off", "off", "none")[0])

        # Mechanical/trapped hardware fault -> DO NOT blindly drive
        self.assertFalse(ch.should_dock_guard_redock("error", "error", "off", "off", "wheels_suspended")[0])


if __name__ == "__main__":
    unittest.main()
