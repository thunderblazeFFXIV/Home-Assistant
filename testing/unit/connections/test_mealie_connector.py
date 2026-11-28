"""Unit tests for home_hub.connections.mealie."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from home_hub.connections import mealie
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class _Entry:
    def __init__(self, data=None, options=None) -> None:
        self.data = data or {}
        self.options = options or {}


class TestMealieConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Mealie v3 config discovery, recipe/mealplan CRUD, sitemap crawling, and metadata/ingredient syncing."""

    def _configured_hass(self, session: FakeClientSession) -> FakeHomeAssistant:
        return FakeHomeAssistant(
            config_entries={"mealie": [_Entry(data={"host": "192.168.1.169:9925", "api_token": "tok_m"})]},
            clientsession=session,
        )

    async def test_config_discovery_storage_fallback_and_unconfigured_status(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            # Unconfigured returns status with configured=False
            hass_none = FakeHomeAssistant(config_dir=td)
            st_none = await mealie.async_get_status(hass_none)
            self.assertFalse(st_none["mealie"]["configured"])
            self.assertEqual(mealie.get_last_mealie_info()["configured"], False)

            # Storage fallback reads core.config_entries
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            (st_dir / "core.config_entries").write_text(
                json.dumps({"data": {"entries": [{"domain": "mealie", "data": {"host": "http://192.168.1.169:9925", "api_token": "disk_tok"}}]}}),
                encoding="utf-8",
            )
            cfg = await mealie.get_mealie_config(hass_none)
            self.assertEqual(cfg["api_token"], "disk_tok")
            self.assertEqual(mealie.get_last_mealie_info()["host"], "http://192.168.1.169:9925")

    async def test_status_recipes_batch_import_save_and_mealplan_crud(self) -> None:
        """Exercise core Mealie CRUD plus PATCH->PUT fallback, min-original->original image fallback, and recipe_id path-traversal guard."""
        def responder(method: str, url: str, kwargs: dict):
            if url.endswith("/api/app/about"):
                return FakeResponse(status=200, text_data=json.dumps({"version": "3.0.1"}))
            if "/api/recipes/create/url" in url:
                return FakeResponse(status=201, text_data='"imported-chili"')
            if method == "POST" and url.endswith("/api/recipes"):
                return FakeResponse(status=201, text_data='"new-pasta"')
            if method == "PATCH" and url.endswith("/api/recipes/new-pasta"):
                return FakeResponse(status=405, text_data='{"detail":"use PUT"}')
            if method == "PUT" and url.endswith("/api/recipes/new-pasta"):
                return FakeResponse(status=200, text_data=json.dumps({"slug": "new-pasta"}))
            if "/api/recipes/new-pasta" in url or "/api/recipes/tacos" in url:
                return FakeResponse(status=200, text_data=json.dumps({"id": "r1", "slug": "tacos", "name": "Tacos"}))
            if "/api/recipes" in url:
                return FakeResponse(status=200, text_data=json.dumps({"total": 2, "items": [{"id": "r1", "slug": "tacos", "name": "Tacos"}]}))
            if method == "POST" and "/api/households/mealplans" in url:
                return FakeResponse(status=201, text_data=json.dumps({"id": 77, "title": "Tacos"}))
            if method == "DELETE" and "/api/households/mealplans/77" in url:
                return FakeResponse(status=204, text_data="")
            if "/api/households/mealplans" in url:
                return FakeResponse(
                    status=200,
                    text_data=json.dumps({"total": 1, "items": [{"id": 77, "date": "2026-11-25", "entryType": "dinner", "title": "Tacos"}]}),
                )
            if "/images/min-original.webp" in url:
                return FakeResponse(status=404)
            if "/images/original.webp" in url:
                return FakeResponse(status=200, raw_bytes=b"WEBPBYTES", headers={"Content-Type": "image/webp; charset=utf-8"})
            return FakeResponse(status=404, text_data="not found")

        hass = self._configured_hass(FakeClientSession(responder=responder))

        st = await mealie.async_get_status(hass)
        self.assertTrue(st["mealie"]["connected"])
        self.assertEqual(st["mealie"]["version"], "3.0.1")
        self.assertEqual(st["mealie"]["recipes_total"], 2)

        listed = await mealie.async_list_recipes(hass, query="taco")
        self.assertTrue(listed["ok"])
        self.assertEqual(listed["recipes"][0]["slug"], "tacos")

        batch = await mealie.async_fetch_recipes_batch(hass, ["tacos", ""])
        self.assertEqual(batch[0]["name"], "Tacos")
        self.assertIsNone(batch[1])

        ok_imp, slug_imp, err_imp = await mealie.async_import_recipe_url(hass, "https://example.com/chili")
        self.assertTrue(ok_imp)
        self.assertEqual(slug_imp, "imported-chili")
        self.assertEqual(err_imp, "")
        self.assertFalse((await mealie.async_import_recipe_url(hass, "ftp://bad"))[0])

        # Save recipe exercises PATCH -> PUT fallback
        saved = await mealie.async_save_recipe(
            hass, name="New Pasta", description="Yum", servings=4, ingredients=["1 lb pasta"], instructions=["Boil"]
        )
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["slug"], "new-pasta")
        self.assertFalse((await mealie.async_save_recipe(hass, name=""))["ok"])

        # Image proxy falls back from min-original to original
        img, ct, err = await mealie.async_mealie_fetch_image(hass, "r1")
        self.assertEqual((img, ct, err), (b"WEBPBYTES", "image/webp", ""))
        self.assertEqual((await mealie.async_mealie_fetch_image(hass, "../bad"))[2], "Invalid recipe_id")

        # Mealplan list, add, delete
        mp = await mealie.async_list_mealplan(hass, start_date="2026-11-25", end_date="2026-11-26")
        self.assertTrue(mp["ok"])
        self.assertEqual(mp["total_entries"], 1)

        added = await mealie.async_add_mealplan(hass, entry_date="2026-11-25", entry_type="bad_slot", title="Tacos", recipe_id="r1")
        self.assertTrue(added["ok"])
        self.assertFalse((await mealie.async_add_mealplan(hass))["ok"])

        deleted = await mealie.async_delete_mealplan(hass, "77")
        self.assertTrue(deleted["ok"])
        self.assertFalse((await mealie.async_delete_mealplan(hass, ""))["ok"])

        # Timeout handling
        hass_to = self._configured_hass(FakeClientSession(responses=[asyncio.TimeoutError()]))
        ok_to, code_to, msg_to = await mealie.async_mealie_request(hass_to, "GET", "/api/recipes")
        self.assertFalse(ok_to)
        self.assertEqual(code_to, 0)
        self.assertIn("timed out", msg_to)

    async def test_list_all_recipes_delete_and_sitemap_fetch(self) -> None:
        sitemap_index = """<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <sitemap><loc>https://downshiftology.com/recipes-sitemap.xml</loc></sitemap>
        </sitemapindex>"""
        recipe_sitemap = """<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url><loc>https://downshiftology.com/recipes/</loc></url>
          <url><loc>https://downshiftology.com/recipes/chicken-soup/</loc></url>
        </urlset>"""

        def responder(method: str, url: str, kwargs: dict):
            if url == "https://downshiftology.com/sitemap_index.xml":
                return FakeResponse(status=200, text_data=sitemap_index)
            if url == "https://downshiftology.com/recipes-sitemap.xml":
                return FakeResponse(status=200, text_data=recipe_sitemap)
            if method == "DELETE" and url.endswith("/api/recipes/old-slug"):
                return FakeResponse(status=204, text_data="")
            if "/api/recipes" in url:
                page = (kwargs.get("params") or {}).get("page", 1)
                if page == 1:
                    return FakeResponse(status=200, text_data=json.dumps({"total": 12, "items": [{"id": f"r{i}", "slug": f"s{i}", "name": f"N{i}"} for i in range(10)]}))
                return FakeResponse(status=200, text_data=json.dumps({"total": 12, "items": [{"id": "r10", "slug": "s10", "name": "N10"}, {"id": "r11", "slug": "s11", "name": "N11"}]}))
            return FakeResponse(status=404, text_data="not found")

        hass = self._configured_hass(FakeClientSession(responder=responder))

        ok_all, items_all, total_all, err_all = await mealie.async_list_all_recipes_raw(hass, per_page=10)
        self.assertTrue(ok_all)
        self.assertEqual(len(items_all), 12)
        self.assertEqual(total_all, 12)
        self.assertEqual(err_all, "")

        del_ok, del_err = await mealie.async_delete_recipe(hass, "old-slug")
        self.assertTrue(del_ok)
        self.assertEqual(del_err, "")
        self.assertFalse((await mealie.async_delete_recipe(hass, ""))[0])

        s_ok, s_urls, s_res, s_err = await mealie.async_fetch_sitemap_recipe_urls(hass, "https://downshiftology.com/sitemap_index.xml")
        self.assertTrue(s_ok)
        self.assertEqual(s_urls, ["https://downshiftology.com/recipes/chicken-soup/"])
        self.assertEqual(s_res, "https://downshiftology.com/recipes-sitemap.xml")
        self.assertEqual(s_err, "")
        self.assertFalse((await mealie.async_fetch_sitemap_recipe_urls(hass, ""))[0])

    async def test_normalize_and_patch_salt_and_pepper_ingredients(self) -> None:
        """Verify combined 'salt and pepper' lines split inside Mealie and remain idempotent (zero PATCH on repeat)."""
        patched_payloads: list[dict] = []

        def responder(method: str, url: str, kwargs: dict):
            if method == "PATCH" and url.endswith("/api/recipes/taco-soup"):
                patched_payloads.append(kwargs.get("json") or {})
                return FakeResponse(status=200, text_data=json.dumps({"slug": "taco-soup"}))
            if method == "GET" and url.endswith("/api/recipes/taco-soup"):
                return FakeResponse(
                    status=200,
                    text_data=json.dumps({
                        "id": "r1",
                        "slug": "taco-soup",
                        "name": "Taco Soup",
                        "recipeIngredient": [
                            {"note": "1 lb ground beef", "display": "1 lb ground beef", "referenceId": "a"},
                            {"note": "salt and pepper (to taste)", "display": "salt and pepper (to taste)", "referenceId": "b"},
                        ],
                    }),
                )
            return FakeResponse(status=404, text_data="not found")

        hass = self._configured_hass(FakeClientSession(responder=responder))
        ok, split_cnt, updated, err = await mealie.async_normalize_recipe_ingredients(hass, "taco-soup")
        self.assertTrue(ok)
        self.assertEqual(split_cnt, 1)
        self.assertEqual(err, "")
        self.assertEqual(len(patched_payloads), 1)
        displays = [x["display"] for x in updated["recipeIngredient"]]
        self.assertEqual(displays, ["1 lb ground beef", "salt (to taste)", "pepper (to taste)"])

        # Idempotent: calling again on already-split ingredients makes zero PATCH calls
        ok2, split_cnt2, _, _ = await mealie.async_normalize_recipe_ingredients(hass, "taco-soup", recipe_data=updated)
        self.assertTrue(ok2)
        self.assertEqual(split_cnt2, 0)
        self.assertEqual(len(patched_payloads), 1)

    async def test_ensure_organizers_and_sync_recipe_metadata_to_mealie(self) -> None:
        """Ensure missing categories/tags/tools are created, existing tags are preserved, and repeat syncs skip PATCH."""
        created_orgs: list[tuple[str, str]] = []
        patched_bodies: list[dict] = []

        def responder(method: str, url: str, kwargs: dict):
            if method == "GET" and "/api/organizers/" in url:
                return FakeResponse(status=200, text_data=json.dumps({"total": 0, "items": []}))
            if method == "POST" and "/api/organizers/" in url:
                kind = url.rsplit("/", 1)[-1]
                nm = (kwargs.get("json") or {}).get("name") or ""
                created_orgs.append((kind, nm))
                slug = nm.lower().replace(" ", "-")
                return FakeResponse(status=201, text_data=json.dumps({"id": f"{kind}-{slug}", "name": nm, "slug": slug}))
            if method == "PATCH" and url.endswith("/api/recipes/blueberry-muffins"):
                patched_bodies.append(kwargs.get("json") or {})
                return FakeResponse(status=200, text_data=json.dumps({"slug": "blueberry-muffins"}))
            return FakeResponse(status=404, text_data="not found")

        hass = self._configured_hass(FakeClientSession(responder=responder))
        rec = {
            "id": "r-muf",
            "slug": "blueberry-muffins",
            "name": "Blueberry Muffins",
            "recipeCategory": [],
            "tags": [{"id": "existing-tag", "name": "Existing", "slug": "existing"}],
            "tools": [],
        }
        ok, changed, updated, err = await mealie.async_sync_recipe_metadata_to_mealie(
            hass,
            "blueberry-muffins",
            recipe_data=rec,
            categories=["Breakfast", "Snack"],
            tags=["Breakfast", "Snack", "Gluten-Free"],
            tools=["Oven", "Muffin Tin", "Measuring Cups"],
        )
        self.assertTrue(ok)
        self.assertTrue(changed)
        self.assertEqual(err, "")
        self.assertEqual(len(patched_bodies), 1)
        self.assertEqual(len(updated["recipeCategory"]), 2)
        self.assertEqual(len(updated["tags"]), 4)  # preserved existing tag + added 3 canonical tags
        self.assertEqual([t["name"] for t in updated["tools"]], ["Oven", "Muffin Tin", "Measuring Cups"])

        # Idempotent second call makes 0 PATCH writes
        ok2, changed2, _, _ = await mealie.async_sync_recipe_metadata_to_mealie(
            hass,
            "blueberry-muffins",
            recipe_data=updated,
            categories=["Breakfast", "Snack"],
            tags=["Breakfast", "Snack", "Gluten-Free"],
            tools=["Oven", "Muffin Tin", "Measuring Cups"],
        )
        self.assertTrue(ok2)
        self.assertFalse(changed2)
        self.assertEqual(len(patched_bodies), 1)

    async def test_get_tools_inventory_and_household_self(self) -> None:
        def responder(method: str, url: str, kwargs: dict):
            if "/api/organizers/tools" in url:
                return FakeResponse(
                    status=200,
                    text_data=json.dumps({
                        "total": 2,
                        "items": [
                            {"id": "t1", "name": "Oven", "slug": "oven", "householdsWithTool": ["family"]},
                            {"id": "t2", "name": "Air Fryer", "slug": "air-fryer", "householdsWithTool": []},
                        ],
                    }),
                )
            if "/api/households/self" in url:
                return FakeResponse(status=200, text_data=json.dumps({"id": "hh-1", "slug": "family", "name": "Family"}))
            return FakeResponse(status=404, text_data="not found")

        hass = self._configured_hass(FakeClientSession(responder=responder))
        inv = await mealie.async_get_tools_inventory(hass, force=True)
        self.assertTrue(inv["ok"])
        self.assertEqual(len(inv["tools"]), 2)
        self.assertIn("family", inv["household_keys"])
        # Cached hit within TTL
        inv2 = await mealie.async_get_tools_inventory(hass, force=False)
        self.assertIs(inv2, inv)

    async def test_patch_retries_on_500_without_unsafe_put_and_only_puts_on_405(self) -> None:
        """Guard against data loss: transient 500 (e.g. SQLite busy) retries PATCH rather than full-replace PUT; PUT runs only on 405."""
        calls: list[str] = []

        def responder_500(method: str, url: str, kwargs: dict):
            calls.append(method)
            if method == "PATCH" and len(calls) == 1:
                return FakeResponse(status=500, text_data="sqlite busy")
            if method == "PATCH":
                return FakeResponse(status=200, text_data=json.dumps({"slug": "omelette"}))
            return FakeResponse(status=500, text_data="unexpected PUT")

        hass = self._configured_hass(FakeClientSession(responder=responder_500))
        ok, err = await mealie.async_patch_recipe_ingredients(
            hass,
            "omelette",
            [{"note": "2 large eggs", "display": "2 large eggs"}],
            current_recipe={"id": "r1", "slug": "omelette", "recipeInstructions": [{"text": "Cook"}]},
        )
        self.assertTrue(ok)
        self.assertEqual(err, "")
        self.assertEqual(calls, ["PATCH", "PATCH"])

        calls_405: list[str] = []

        def responder_405(method: str, url: str, kwargs: dict):
            calls_405.append(method)
            if method == "PATCH":
                return FakeResponse(status=405, text_data="method not allowed")
            if method == "PUT":
                return FakeResponse(status=200, text_data=json.dumps({"slug": "omelette"}))
            return FakeResponse(status=404, text_data="not found")

        hass2 = self._configured_hass(FakeClientSession(responder=responder_405))
        ok2, err2 = await mealie.async_patch_recipe_ingredients(
            hass2,
            "omelette",
            [{"note": "2 large eggs", "display": "2 large eggs"}],
            current_recipe={"id": "r1", "slug": "omelette"},
        )
        self.assertTrue(ok2)
        self.assertEqual(err2, "")
        self.assertEqual(calls_405, ["PATCH", "PUT"])


if __name__ == "__main__":
    unittest.main()
