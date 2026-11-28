"""Unit tests for Lovelace resource versioning and dashboard registration in home_hub.dashboards.

Covers versions.json manifest loading, global extra_modules URL rotation,
purging of removed/duplicate dashboards (including legacy /calendar cleanup),
default dashboard creation, and per-user Lovelace visibility and sidebar
enforcement.
"""

from __future__ import annotations

import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from home_hub import dashboards
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


# --- Frontend Resource & URL Manager Stubs ---


class _FakeUrlMgr:
    """Minimal stand-in for HA's frontend_extra_module_url set manager."""
    def __init__(self, urls: list[str]) -> None:
        self.urls = set(urls)

    def remove(self, url: str) -> None:
        self.urls.discard(url)


class _FakeResourceCol:
    """Minimal stand-in for HA's Lovelace ResourceStorageCollection."""
    def __init__(self, items: list[dict]) -> None:
        self._items = list(items)
        self.created: list[dict] = []
        self.updated: list[tuple[str, dict]] = []

    async def async_load(self) -> None:
        return None

    def async_items(self) -> list[dict]:
        return list(self._items)

    async def async_create_item(self, data: dict) -> None:
        self.created.append(data)

    async def async_update_item(self, item_id: str, data: dict) -> None:
        self.updated.append((item_id, data))


class TestDashboardsDomain(unittest.IsolatedAsyncioTestCase):
    def test_load_versions_and_global_extra_modules(self) -> None:
        versions = dashboards.load_versions()
        self.assertGreaterEqual(len(versions["extra_modules"]), 12)
        entries = dashboards.get_all_resource_entries()
        self.assertGreaterEqual(len(entries), 24)
        self.assertEqual(dashboards._format_versioned_url({"url": ""}), "")
        self.assertEqual(dashboards._format_versioned_url({"url": "/local/a.js?v=2", "v": 3}), "/local/a.js?v=2")

        hass = FakeHomeAssistant()
        mgr = _FakeUrlMgr(["/local/hub/core/hub-core.js?v=1"])
        hass.data["frontend_extra_module_url"] = mgr
        info = dashboards._ensure_global_theme_extra_module(
            hass,
            theme_url="/local/hub/core/ha-seasonal-themes.js?v=999",
            modal_url="/local/hub/core/ha-modal-core.js?v=99",
        )
        self.assertTrue(info["registered"])
        self.assertIn("/local/hub/core/hub-core.js?v=1", info["removed"])
        self.assertEqual(info["url"], "/local/hub/core/ha-seasonal-themes.js?v=999")
        self.assertEqual(info["modal_url"], "/local/hub/core/ha-modal-core.js?v=99")

    async def test_purge_ensure_all_dashboards_and_enforce_user_access(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            # Seed storage files including legacy dashboards, duplicate calendar, and auth users
            (st_dir / "lovelace_resources").write_text(
                json.dumps({"data": {"items": [{"id": "old1", "url": "/local/hub/core/hub-core.js?v=1", "type": "js"}]}}),
                encoding="utf-8",
            )
            (st_dir / "lovelace_dashboards").write_text(
                json.dumps(
                    {
                        "data": {
                            "items": [
                                {"id": "dashboard_1", "url_path": "dashboard-1"},
                                {"id": "lovelace", "url_path": "lovelace"},
                                {"id": "calendar", "url_path": "calendar"},
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )
            (st_dir / "lovelace.dashboard_1").write_text("{}", encoding="utf-8")
            (st_dir / "lovelace.lovelace").write_text("{}", encoding="utf-8")
            (st_dir / "lovelace.calendar").write_text("{}", encoding="utf-8")

            res_col = _FakeResourceCol([{"id": "r1", "url": "/local/hub/core/hub-core.js?v=1"}])
            legacy_dash = types.SimpleNamespace(async_delete=AsyncMock())
            ll_obj = types.SimpleNamespace(resources=res_col, dashboards={"dashboard-1": legacy_dash})

            hass = FakeHomeAssistant(config_dir=td)
            hass.data["lovelace"] = ll_obj
            hass.data["frontend_panels"] = {"calendar": types.SimpleNamespace(component_name="lovelace")}
            hass.auth._users = [
                types.SimpleNamespace(id="admin_alex", name="Alex", is_admin=True, is_active=True, system_generated=False),
                types.SimpleNamespace(id="kid_sam_0001", name="Sam", is_admin=False, is_active=True, system_generated=False),
                types.SimpleNamespace(id="sys_1", name="Home Assistant", is_admin=True, is_active=True, system_generated=True),
            ]
            # Seed Admin Hub policy marking Sam as a kid-mode user
            (st_dir / "user_access_hub.json").write_text(
                json.dumps({"version": 1, "users": {"kid_sam_0001": {"preset": "kid"}}}),
                encoding="utf-8",
            )

            await dashboards._purge_removed_dashboards(hass)

            # Legacy files removed; lovelace.dashboard_calendar created; Sam user_data persisted
            self.assertFalse((st_dir / "lovelace.dashboard_1").exists())
            self.assertFalse((st_dir / "lovelace.calendar").exists())
            self.assertTrue((st_dir / "lovelace.dashboard_calendar").is_file())
            self.assertTrue((st_dir / "lovelace.dashboard_security").is_file())
            sam_ud = json.loads((st_dir / "frontend.user_data_kid_sam_0001").read_text(encoding="utf-8"))
            self.assertEqual(sam_ud["data"]["defaultPanel"], "dashboard-calendar")
            self.assertIn("dashboard-security", sam_ud["data"]["sidebarHiddenPanels"])

            # Verify calendar dashboard has NO visible restriction while security dashboard restricts to Alex
            sec_cfg = json.loads((st_dir / "lovelace.dashboard_security").read_text(encoding="utf-8"))
            self.assertEqual(sec_cfg["data"]["config"]["views"][0]["visible"], [{"user": "admin_alex"}])

            # HTTP endpoint apply_user_access
            resp = await dashboards.handle_apply_user_access(hass, FakeRequest({}))
            self.assertTrue(resp.json()["ok"])


if __name__ == "__main__":
    unittest.main()
