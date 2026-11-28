"""Unit tests for pure access-control helpers in home_hub.helpers.admin_helpers.

Covers user ID sanitization, legacy kid-mode detection, role preset policies,
policy normalization/admin safety guards, effective dashboard visibility maps,
frontend user-data patches, and user-creation payload validation.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from home_hub.helpers import admin_helpers as ah


class TestAdminHelpers(unittest.TestCase):
    # --- Identity Sanitization & Role Presets ---

    def test_sanitize_user_id_and_default_kid_detection(self) -> None:
        self.assertEqual(ah.sanitize_user_id("abc_123-XYZ"), "abc_123-XYZ")
        self.assertEqual(ah.sanitize_user_id("  uid01  "), "uid01")
        self.assertEqual(ah.sanitize_user_id(""), "")
        self.assertEqual(ah.sanitize_user_id("../etc/passwd"), "")
        self.assertEqual(ah.sanitize_user_id("a" * 65), "")

        # With default empty legacy lists, no user is implicitly forced into kid mode
        self.assertFalse(ah.is_default_kid_user("uid_1", "Alex", is_admin=False))

        # When legacy IDs/names are configured, non-admin matches return True while admins return False
        with patch.object(ah, "LEGACY_KID_USER_IDS", ("kid_uid_1",)), patch.object(
            ah, "LEGACY_KID_USER_NAMES", ("kid_name",)
        ):
            self.assertTrue(ah.is_default_kid_user("kid_uid_1", "Someone", is_admin=False))
            self.assertTrue(ah.is_default_kid_user("new_uid", "Kid_Name", is_admin=False))
            self.assertFalse(ah.is_default_kid_user("kid_uid_1", "Kid_Name", is_admin=True))
            self.assertFalse(ah.is_default_kid_user("adult_1", "Alex", is_admin=False))

    def test_get_preset_policy_respects_admin_flag(self) -> None:
        kid_pol = ah.get_preset_policy("kid", is_admin=False)
        self.assertTrue(kid_pol["kid_mode"])
        self.assertFalse(kid_pol["allow_assist"])
        self.assertNotIn("dashboard-admin", kid_pol["allowed_dashboards"])
        self.assertEqual(kid_pol["default_panel"], "dashboard-calendar")

        admin_pol = ah.get_preset_policy("adult", is_admin=True)
        self.assertIn("dashboard-admin", admin_pol["allowed_dashboards"])
        self.assertTrue(admin_pol["allow_ha_system_panels"])
        self.assertFalse(admin_pol["restricted"])

        fallback_pol = ah.get_preset_policy("nonexistent", is_admin=False)
        self.assertEqual(fallback_pol["preset"], "adult")
        self.assertNotIn("dashboard-admin", fallback_pol["allowed_dashboards"])

    # --- Policy Normalization & Effective Visibility ---

    def test_normalize_user_policy_validation_and_guards(self) -> None:
        # Preset-only payload seeds cleanly
        guest = ah.normalize_user_policy({"preset": "guest"}, is_admin=False)
        self.assertEqual(guest["preset"], "guest")
        self.assertTrue(guest["restricted"])
        self.assertFalse(guest["kid_mode"])
        self.assertNotIn("dashboard-network", guest["allowed_dashboards"])

        # Aliases, unknown IDs, admin-only stripping, default_panel clamping, bool coercion, notes cap
        custom = ah.normalize_user_policy(
            {
                "allowed_dashboards": ["home", "dashboard-music", "dashboard-admin", "bogus"],
                "default_panel": "dashboard-vehicles",
                "kid_mode": "true",
                "allow_assist": "0",
                "allow_privacy_mode": "no",
                "allow_sidebar_groups": "off",
                "allow_ha_system_panels": "false",
                "shopping_kid_mode": "yes",
                "games_admin_controls": "invalid_bool",
                "security_admin_controls": False,
                "notes": "x" * 220,
            },
            is_admin=False,
        )
        self.assertEqual(custom["allowed_dashboards"], ["lovelace", "dashboard-music"])
        self.assertEqual(custom["default_panel"], "lovelace")
        self.assertTrue(custom["kid_mode"])
        self.assertFalse(custom["allow_assist"])
        self.assertFalse(custom["allow_privacy_mode"])
        self.assertFalse(custom["allow_sidebar_groups"])
        self.assertFalse(custom["allow_ha_system_panels"])
        self.assertTrue(custom["shopping_kid_mode"])
        self.assertFalse(custom["games_admin_controls"])
        self.assertEqual(len(custom["notes"]), 160)
        self.assertEqual(custom["preset"], "custom")

        # Empty allowed_dashboards falls back safely to dashboard-calendar
        empty_list = ah.normalize_user_policy({"allowed_dashboards": [], "default_panel": "home"}, is_admin=False)
        self.assertEqual(empty_list["allowed_dashboards"], ["dashboard-calendar"])
        self.assertEqual(empty_list["default_panel"], "dashboard-calendar")

        # Admin safety: cannot be put in kid_mode, keeps dashboard-admin & HA system panels
        admin_guarded = ah.normalize_user_policy(
            {
                "kid_mode": True,
                "allowed_dashboards": ["dashboard-calendar"],
                "allow_ha_system_panels": False,
            },
            is_admin=True,
        )
        self.assertFalse(admin_guarded["kid_mode"])
        self.assertFalse(admin_guarded["restricted"])
        self.assertTrue(admin_guarded["allow_ha_system_panels"])
        self.assertIn("dashboard-admin", admin_guarded["allowed_dashboards"])

    def test_effective_user_access_visibility_map_and_client_payload(self) -> None:
        owner = ah.build_effective_user_access(
            {"id": "u_owner", "name": "Owner", "is_owner": True, "is_admin": True, "person_state": "home"},
            None,
        )
        kid = ah.build_effective_user_access(
            {"id": "u_kid_1", "name": "Kid One", "is_admin": False},
            ah.get_preset_policy("kid", is_admin=False),
        )
        custom_guest = ah.build_effective_user_access(
            {"id": "u_guest", "name": "Guest", "is_admin": False},
            {"allowed_dashboards": ["lovelace", "dashboard-calendar", "dashboard-meals"], "default_panel": "lovelace", "allow_ha_system_panels": False},
        )

        self.assertFalse(owner["policy"]["restricted"])
        self.assertEqual(owner["default_path"], "/lovelace")
        self.assertIn("config", owner["allowed_panels"])

        self.assertTrue(kid["policy"]["kid_mode"])
        self.assertEqual(kid["default_path"], "/dashboard-calendar")
        self.assertIn("/dashboard-shopping", kid["allowed_paths"])
        self.assertIn("dashboard-security", kid["hidden_panels"])
        self.assertIn("config", kid["hidden_panels"])

        self.assertTrue(custom_guest["is_custom"])
        self.assertIn("/home", custom_guest["allowed_paths"])

        vis_map = ah.compute_dashboard_visibility_map([owner, kid, custom_guest])
        # Everyone has dashboard-calendar -> None (no Lovelace visible filter needed)
        self.assertIsNone(vis_map["dashboard-calendar"])
        # Owner + Guest have lovelace; Kid does not
        self.assertEqual(vis_map["lovelace"], [{"user": "u_guest"}, {"user": "u_owner"}])
        # Only Owner + Kid have dashboard-school
        self.assertEqual(
            vis_map["dashboard-school"],
            [{"user": "u_kid_1"}, {"user": "u_owner"}],
        )
        # Only Owner has dashboard-admin
        self.assertEqual(vis_map["dashboard-admin"], [{"user": "u_owner"}])

        # Empty list produces empty visibility map
        self.assertEqual(ah.compute_dashboard_visibility_map([]), {})

        # Patch & client payload serialization
        patch = ah.build_frontend_user_data_patch(kid)
        self.assertEqual(patch["defaultPanel"], "dashboard-calendar")
        self.assertIn("dashboard-network", patch["sidebarHiddenPanels"])
        self.assertIn("dashboard-calendar", patch["sidebarPanelOrder"])

        client = ah.build_client_access_payload(kid, policy_version=7)
        self.assertEqual(client["policy_version"], 7)
        self.assertTrue(client["kid_mode"])
        self.assertTrue(client["shopping_kid_mode"])
        self.assertFalse(client["allow_assist"])

        catalog = ah.serialize_dashboard_catalog()
        self.assertGreaterEqual(len(catalog), 15)
        self.assertTrue(any(d["id"] == "dashboard-admin" and d["admin_only"] for d in catalog))
        presets = ah.serialize_presets()
        self.assertEqual([p["id"] for p in presets], ["adult", "kid", "guest"])
        self.assertIn("T", ah.utc_now_iso())

    # --- User Creation Payload Validation ---

    def test_suggest_username_and_validate_create_user_payload(self) -> None:
        self.assertEqual(ah.suggest_username_from_name("Alex Smith!"), "alex_smith")
        self.assertEqual(ah.suggest_username_from_name("A"), "")

        # Invalid payload types & missing/bad fields
        ok, clean, err = ah.validate_create_user_payload(None)
        self.assertFalse(ok)
        self.assertIsNone(clean)
        self.assertIn("Invalid", err)

        ok, _, err = ah.validate_create_user_payload({"name": "   "})
        self.assertFalse(ok)
        self.assertIn("name", err.lower())

        ok, _, err = ah.validate_create_user_payload({"name": "A" * 81})
        self.assertFalse(ok)
        self.assertIn("80", err)

        ok, _, err = ah.validate_create_user_payload({"name": "Alex", "username": "!", "password": "secret123"})
        self.assertFalse(ok)
        self.assertIn("Username", err)

        ok, _, err = ah.validate_create_user_payload({"name": "Alex", "username": "alex", "password": "123"})
        self.assertFalse(ok)
        self.assertIn("6 characters", err)

        ok, _, err = ah.validate_create_user_payload({"name": "Alex", "username": "alex", "password": "p" * 129})
        self.assertFalse(ok)
        self.assertIn("128", err)

        # Valid auto-derived username + kid preset
        ok, clean, err = ah.validate_create_user_payload(
            {
                "name": "Sam Jr",
                "password": "password123",
                "preset": "kid",
                "local_only": True,
                "notes": "Tablet",
            }
        )
        self.assertTrue(ok)
        self.assertEqual(err, "")
        self.assertIsNotNone(clean)
        assert clean is not None
        self.assertEqual(clean["username"], "sam_jr")
        self.assertEqual(clean["preset"], "kid")
        self.assertTrue(clean["local_only"])
        self.assertTrue(clean["create_person"])

        # Admin user cannot start in kid preset; unknown preset falls back to adult; create_login=False skips creds
        ok, clean2, _ = ah.validate_create_user_payload(
            {
                "name": "Backup Admin",
                "create_login": False,
                "is_admin": True,
                "preset": "kid",
            }
        )
        self.assertTrue(ok)
        assert clean2 is not None
        self.assertEqual(clean2["preset"], "adult")
        self.assertEqual(clean2["username"], "")
        self.assertFalse(clean2["create_login"])

        ok, clean3, _ = ah.validate_create_user_payload(
            {"name": "Guest", "create_login": False, "preset": "unknown"}
        )
        self.assertTrue(ok)
        assert clean3 is not None
        self.assertEqual(clean3["preset"], "adult")
        self.assertEqual(clean3["birthday"], "")

        # Optional birthday validation in create_user payload
        ok, clean_bday, err_bday = ah.validate_create_user_payload(
            {"name": "Birthday User", "create_login": False, "birthday": "4/9"}
        )
        self.assertTrue(ok)
        self.assertEqual(err_bday, "")
        assert clean_bday is not None
        self.assertEqual(clean_bday["birthday"], "04-09")

        ok, _, err_bad_bday = ah.validate_create_user_payload(
            {"name": "Bad Birthday", "create_login": False, "birthday": "02-30"}
        )
        self.assertFalse(ok)
        self.assertIn("Birthday", err_bad_bday)

    def test_birthday_normalization_and_collection(self) -> None:
        self.assertEqual(ah.normalize_birthday("06-15"), "06-15")
        self.assertEqual(ah.normalize_birthday("6/5"), "06-05")
        self.assertEqual(ah.normalize_birthday("2015-02-29"), "02-29")
        self.assertEqual(ah.normalize_birthday((11, 3)), "11-03")
        self.assertEqual(ah.normalize_birthday(""), "")
        self.assertEqual(ah.normalize_birthday(None), "")
        self.assertEqual(ah.normalize_birthday("02-30"), "")
        self.assertEqual(ah.normalize_birthday("13-01"), "")
        self.assertEqual(ah.normalize_birthday(("bad", "val")), "")

        # Setting a birthday on an adult preset must not mark the user custom or restricted
        adult_bday = ah.normalize_user_policy({"preset": "adult", "birthday": "08-22"}, is_admin=False)
        self.assertEqual(adult_bday["birthday"], "08-22")
        self.assertEqual(adult_bday["preset"], "adult")
        self.assertFalse(adult_bday["restricted"])

        collected = ah.collect_user_birthdays(
            {
                "u1": {"birthday": "11-04"},
                "u2": {"birthday": "3/9"},
                "u3": {"birthday": "11-04"},
                "u4": {"birthday": "invalid"},
                "u5": "not_a_dict",
            }
        )
        self.assertEqual(collected, ["03-09", "11-04"])
        self.assertEqual(ah.collect_user_birthdays(None), [])


if __name__ == "__main__":
    unittest.main()
