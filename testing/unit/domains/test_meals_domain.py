"""Unit tests for the Meals & Recipe Book orchestrator in home_hub.meals.

Covers cookbook indexing and faceted filtering, favorite toggles, URL and bulk
sitemap importing with deduplication, meal-plan CRUD and AI Chef generation,
Walmart catalog alignment/overrides/cart URLs, AI meal planning with fallback,
Mealie cleanup and Gemini metadata enrichment, on-hand tool filtering, and
re-index timestamp regression guards.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import meals
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


class TestMealsDomain(unittest.IsolatedAsyncioTestCase):
    def _sample_recipes(self) -> list[dict]:
        """Return two raw Mealie recipe payloads (oven chicken dish and blender smoothie)."""
        return [
            {
                "id": "rec-1",
                "slug": "one-pan-chicken",
                "name": "One Pan Chicken",
                "description": "Juicy chicken thighs",
                "orgURL": "https://downshiftology.com/recipes/one-pan-chicken/",
                "totalTime": "40 min",
                "recipeServings": 4,
                "image": "a.webp",
                "recipeIngredient": [{"display": "2 lbs chicken thighs"}, {"display": "2 tbsp olive oil"}],
                "recipeInstructions": [{"text": "Preheat oven to 400 F and bake."}],
            },
            {
                "id": "rec-2",
                "slug": "green-smoothie",
                "name": "Green Smoothie",
                "description": "Fast healthy smoothie",
                "orgURL": "https://downshiftology.com/recipes/green-smoothie/",
                "totalTime": "5 min",
                "recipeServings": 2,
                "image": "b.webp",
                "recipeIngredient": [{"display": "2 cups spinach"}, {"display": "1 banana"}],
                "recipeInstructions": [{"text": "Place everything in blender and blend smooth."}],
            },
        ]

    # --- Indexing, Search, Sitemap Import & Meal Plan ---

    async def test_status_recipes_detail_favorites_reindex_and_import_url(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)
            recs = self._sample_recipes()

            with (
                patch.object(meals.mealie_conn, "async_get_status", AsyncMock(return_value={"ok": True, "mealie": {"configured": True, "connected": True, "host": "http://192.168.1.169:9925", "recipes_total": 2}})),
                patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, recs, 2, ""))),
                patch.object(meals.mealie_conn, "async_fetch_recipes_batch", AsyncMock(return_value=recs)),
                patch.object(meals.mealie_conn, "async_get_recipe", AsyncMock(return_value=(True, recs[0]))),
                patch.object(meals.mealie_conn, "async_import_recipe_url", AsyncMock(return_value=(True, "one-pan-chicken", ""))),
            ):
                # Status bootstraps index
                st = await meals._dispatch_meals_cmd(hass, "status", {})
                self.assertTrue(st["ok"])
                self.assertEqual(st["index"]["total"], 2)
                self.assertTrue(st["taxonomies"]["tools"])

                # Recipes search + tool filter + exclude_tools
                res_oven = await meals._dispatch_meals_cmd(hass, "recipes", {"tools": "oven"})
                self.assertTrue(res_oven["ok"])
                self.assertEqual(res_oven["total"], 1)
                self.assertEqual(res_oven["recipes"][0]["slug"], "one-pan-chicken")

                res_no_oven = await meals._dispatch_meals_cmd(hass, "recipes", {"exclude_tools": "oven"})
                self.assertEqual(res_no_oven["total"], 1)
                self.assertEqual(res_no_oven["recipes"][0]["slug"], "green-smoothie")

                # Toggle favorite on & off
                fav_on = await meals._dispatch_meals_cmd(hass, "toggle_favorite", {"id": "rec-1", "slug": "one-pan-chicken"})
                self.assertTrue(fav_on["is_favorite"])
                fav_list = await meals._dispatch_meals_cmd(hass, "recipes", {"favorites": "1"})
                self.assertEqual(fav_list["total"], 1)
                fav_off = await meals._dispatch_meals_cmd(hass, "toggle_favorite", {"id": "rec-1", "slug": "one-pan-chicken"})
                self.assertFalse(fav_off["is_favorite"])

                # Detail & Import URL
                det = await meals._dispatch_meals_cmd(hass, "recipe_detail", {"slug": "one-pan-chicken"})
                self.assertTrue(det["ok"])
                self.assertIn("oven", det["recipe"]["tools"])
                self.assertIn("chicken", det["recipe"]["proteins"])

                imp = await meals._dispatch_meals_cmd(hass, "import_url", {"url": "https://downshiftology.com/recipes/one-pan-chicken/"})
                self.assertTrue(imp["ok"])
                self.assertEqual(imp["slug"], "one-pan-chicken")

                # Full reindex runs background task cleanly
                ri = await meals._dispatch_meals_cmd(hass, "reindex", {"full": "1"})
                self.assertTrue(ri["ok"])
                for t in list(hass.created_tasks):
                    await t

    async def test_sitemap_preview_and_bulk_import_deduplication(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)
            recs = self._sample_recipes()
            sitemap_urls = [
                "https://downshiftology.com/recipes/one-pan-chicken/",
                "https://downshiftology.com/recipes/beef-stew/",
                "https://downshiftology.com/recipes/salmon-cakes/",
            ]
            new_stew = {
                "id": "rec-3",
                "slug": "beef-stew",
                "name": "Beef Stew",
                "orgURL": "https://downshiftology.com/recipes/beef-stew/",
                "recipeIngredient": [{"display": "2 lbs beef chuck"}],
                "recipeInstructions": [{"text": "Cook in slow cooker for 8 hours."}],
            }

            async def fake_import(_hass, url, **_kwargs):
                if "beef-stew" in url:
                    return True, "beef-stew", ""
                return False, "", "404 Not Found"

            with (
                patch.object(meals.mealie_conn, "async_fetch_sitemap_recipe_urls", AsyncMock(return_value=(True, sitemap_urls, "https://downshiftology.com/recipes-sitemap.xml", ""))),
                patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, recs, 2, ""))),
                patch.object(meals.mealie_conn, "async_import_recipe_url", AsyncMock(side_effect=fake_import)),
                patch.object(meals.mealie_conn, "async_get_recipe", AsyncMock(return_value=(True, new_stew))),
                patch.object(meals.asyncio, "sleep", AsyncMock(return_value=None)),
            ):
                prev = await meals._dispatch_meals_cmd(hass, "sitemap_preview", {})
                self.assertTrue(prev["ok"])
                self.assertEqual(prev["total_found"], 3)
                self.assertEqual(prev["already_existing"], 1)
                self.assertEqual(prev["new_to_import"], 2)

                started = await meals._dispatch_meals_cmd(hass, "sitemap_import_start", {})
                self.assertTrue(started["ok"])
                for t in list(hass.created_tasks):
                    await t

                status = await meals._dispatch_meals_cmd(hass, "sitemap_import_status", {})
                job = status["import_job"]
                self.assertFalse(job["running"])
                self.assertEqual(job["already_existing"], 1)
                self.assertEqual(job["imported"], 1)
                self.assertEqual(job["failed"], 1)

                stopped = await meals._dispatch_meals_cmd(hass, "sitemap_import_stop", {})
                self.assertTrue(stopped["stopping"])

    async def test_mealplan_ai_chef_save_and_http_handler(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)
            ai_payload = {
                "name": "GF Lemon Chicken",
                "description": "Bright weeknight dinner",
                "servings": 4,
                "prep_time": "10 min",
                "cook_time": "25 min",
                "total_time": "35 min",
                "tools": ["Oven"],
                "ingredients": [{"name": "Chicken Breast", "qty": "2 lbs", "aisle": "meat", "est_price": 8.99}],
                "instructions": ["Bake at 400 F for 25 minutes."],
            }
            with (
                patch.object(meals.mealie_conn, "async_list_mealplan", AsyncMock(return_value={"ok": True, "days": [{"date": "2026-11-25", "entries": [{"recipe": {"id": "r1", "image_url": "/api/home_hub/status?action=shopping_hub&cmd=mealie_image&recipe_id=r1"}}]}]})),
                patch.object(meals.mealie_conn, "async_add_mealplan", AsyncMock(return_value={"ok": True, "entry": {"id": 9}})),
                patch.object(meals.mealie_conn, "async_delete_mealplan", AsyncMock(return_value={"ok": True, "deleted_id": "9"})),
                patch.object(meals.shopping, "_cmd_mealie_mealplan_ingredients", AsyncMock(return_value={"ok": True, "ingredients": []})),
                patch.object(meals.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(ai_payload, None))),
                patch.object(meals.mealie_conn, "async_save_recipe", AsyncMock(return_value={"ok": True, "slug": "gf-lemon-chicken"})),
                patch.object(meals.mealie_conn, "async_get_recipe", AsyncMock(return_value=(True, {"id": "r9", "slug": "gf-lemon-chicken", "name": "GF Lemon Chicken"}))),
                patch.object(meals.shopping, "_handle_mealie_image", AsyncMock(return_value=meals.web.Response(body=b"IMG", content_type="image/webp"))),
            ):
                mp = await meals._dispatch_meals_cmd(hass, "mealplan", {})
                self.assertIn("action=meals_hub&cmd=image", mp["days"][0]["entries"][0]["recipe"]["image_url"])
                self.assertTrue((await meals._dispatch_meals_cmd(hass, "mealplan_add", {"date": "2026-11-25", "title": "Tacos"}))["ok"])
                self.assertTrue((await meals._dispatch_meals_cmd(hass, "mealplan_delete", {"id": "9"}))["ok"])
                self.assertTrue((await meals._dispatch_meals_cmd(hass, "mealplan_ingredients", {}))["ok"])

                ai = await meals._dispatch_meals_cmd(hass, "ai_suggest", {"meal": "Lemon chicken"})
                self.assertTrue(ai["ok"])
                self.assertEqual(ai["recipe"]["name"], "GF Lemon Chicken")
                self.assertFalse((await meals._dispatch_meals_cmd(hass, "ai_suggest", {"meal": ""}))["ok"])

                saved = await meals._dispatch_meals_cmd(hass, "save_recipe", {"name": "GF Lemon Chicken"})
                self.assertTrue(saved["ok"])

                # HTTP handler GET image, POST save, invalid JSON, unknown cmd
                img_resp = await meals.handle_meals_hub(hass, FakeRequest({"cmd": "image", "recipe_id": "r1"}))
                self.assertEqual(img_resp.status, 200)

                post_resp = await meals.handle_meals_hub(hass, FakeRequest({"cmd": "unknown_cmd"}, method="POST", body=json.dumps({})))
                self.assertFalse(post_resp.json()["ok"])

                bad_resp = await meals.handle_meals_hub(hass, FakeRequest({"cmd": "status"}, method="POST", body="{bad"))
                self.assertEqual(bad_resp.status, 400)

    # --- Walmart Cart Alignment & AI Meal Planner ---

    async def test_walmart_cart_catalog_search_override_and_align_all(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            # Seed Shopping Hub history with real edible Walmart products
            (st_dir / "shopping_hub.json").write_text(
                json.dumps({
                    "items": [],
                    "history": {
                        "ground beef": {
                            "name": "73% Lean Ground Beef, 1 lb Roll",
                            "brand": "Great Value",
                            "aisle": "meat",
                            "us_item_id": "15136790",
                            "price": 5.16,
                            "store_prices": {"walmart": {"price": 5.16}},
                            "count": 5,
                        },
                        "black beans": {
                            "name": "Great Value No Salt Added Canned Black Beans, 15 oz",
                            "brand": "Great Value",
                            "aisle": "pantry",
                            "us_item_id": "39778876",
                            "price": 0.82,
                            "store_prices": {"walmart": {"price": 0.82}},
                            "count": 4,
                        },
                    },
                }),
                encoding="utf-8",
            )
            hass = FakeHomeAssistant(config_dir=td)
            chili_rec = {
                "id": "rec-chili",
                "slug": "turkey-beef-chili",
                "name": "Chili",
                "orgURL": "https://downshiftology.com/recipes/chili/",
                "recipeIngredient": [
                    {"display": "2 lbs ground beef"},
                    {"display": "2 cans black beans"},
                    {"display": "1 cup water"},
                    {"display": "1 tbsp chili powder"},
                    {"display": "1 pinch saffron threads"},
                ],
                "recipeInstructions": [{"text": "Simmer in pot."}],
            }
            with (
                patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, [chili_rec], 1, ""))),
                patch.object(meals.mealie_conn, "async_get_recipe", AsyncMock(return_value=(True, chili_rec))),
                patch.object(
                    meals.shopping,
                    "_cmd_mealie_mealplan_ingredients",
                    AsyncMock(return_value={
                        "ok": True,
                        "start_date": "2026-11-25",
                        "end_date": "2026-11-25",
                        "recipe_names": ["Chili"],
                        "ingredients": [
                            {"name": "ground beef", "qty": "2 lbs", "aisle": "meat", "from_recipes": ["Chili"], "already_on_list": False},
                            {"name": "black beans", "qty": "2 cans", "aisle": "pantry", "from_recipes": ["Chili"], "already_on_list": False},
                            {"name": "water", "qty": "1 cup", "aisle": "drinks", "from_recipes": ["Chili"], "already_on_list": False},
                            {"name": "chili powder", "qty": "1 tbsp", "aisle": "pantry", "from_recipes": ["Chili"], "already_on_list": False},
                            {"name": "saffron threads", "qty": "1 pinch", "aisle": "pantry", "from_recipes": ["Chili"], "already_on_list": False},
                        ],
                    }),
                ),
            ):
                # Sync & align all (2 from household history + 1 from verified staples = 3 matched, 1 unmatched)
                await meals._dispatch_meals_cmd(hass, "recipes", {"force": "1"})
                aligned = await meals._dispatch_meals_cmd(hass, "walmart_align_all", {})
                self.assertTrue(aligned["ok"])
                self.assertEqual(aligned["recipes_with_matches"], 1)
                self.assertEqual(aligned["ingredients_matched"], 3)

                # Walmart cart for a Day
                day_cart = await meals._dispatch_meals_cmd(hass, "walmart_cart", {"start_date": "2026-11-25", "end_date": "2026-11-25", "label": "Wed"})
                self.assertTrue(day_cart["ok"])
                self.assertEqual(len(day_cart["ready"]), 3)
                self.assertEqual(len(day_cart["unmatched"]), 1)
                self.assertIn("15136790|2", day_cart["cart_url"])

                # Walmart cart for a Single Recipe
                rec_cart = await meals._dispatch_meals_cmd(hass, "walmart_cart", {"slug": "turkey-beef-chili"})
                self.assertTrue(rec_cart["ok"])
                self.assertEqual(len(rec_cart["ready"]), 3)

                # Catalog search
                cat_res = await meals._dispatch_meals_cmd(hass, "walmart_catalog_search", {"q": "black beans"})
                self.assertGreaterEqual(cat_res["total"], 1)
                self.assertEqual(cat_res["items"][0]["us_item_id"], "39778876")

                # Pin custom override for saffron threads & verify it moves to ready!
                pin_res = await meals._dispatch_meals_cmd(
                    hass,
                    "walmart_align_save",
                    {"ingredient": "saffron threads", "us_item_id": "10448211", "name": "McCormick Saffron Threads", "price": "12.98"},
                )
                self.assertTrue(pin_res["ok"])
                day_cart_2 = await meals._dispatch_meals_cmd(hass, "walmart_cart", {"start_date": "2026-11-25", "end_date": "2026-11-25"})
                self.assertEqual(len(day_cart_2["ready"]), 4)
                self.assertEqual(len(day_cart_2["unmatched"]), 0)

                # Clear override & invalid ID validation
                clr_res = await meals._dispatch_meals_cmd(hass, "walmart_align_save", {"ingredient": "saffron threads", "clear": "1"})
                self.assertTrue(clr_res["cleared"])
                bad_pin = await meals._dispatch_meals_cmd(hass, "walmart_align_save", {"ingredient": "saffron threads", "us_item_id": "12"})
                self.assertFalse(bad_pin["ok"])

    async def test_ai_plan_and_mealplan_bulk_add(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            raw_recs = [
                {
                    "id": "sc-pork",
                    "slug": "slow-cooker-kalua-pork",
                    "name": "Slow Cooker Kalua Pork",
                    "orgURL": "https://downshiftology.com/recipes/kalua-pork/",
                    "recipeIngredient": [{"display": "4 lbs pork butt"}, {"display": "1 tbsp sea salt"}],
                    "recipeInstructions": [{"text": "Cook on low in slow cooker for 8 hours."}],
                },
                {
                    "id": "sc-chk",
                    "slug": "slow-cooker-garlic-chicken",
                    "name": "Slow Cooker Garlic Chicken",
                    "orgURL": "https://downshiftology.com/recipes/garlic-chicken/",
                    "recipeIngredient": [{"display": "2 lbs chicken thighs"}, {"display": "4 garlic cloves"}],
                    "recipeInstructions": [{"text": "Cook on low in slow cooker for 4 hours."}],
                },
            ]
            ai_json = {
                "chef_summary": "Hands-off slow cooker dinner with zero garlic or chicken.",
                "days": [
                    {
                        "date": "2026-12-01",
                        "meals": [
                            {"slot": "dinner", "slug": "slow-cooker-kalua-pork", "reason": "Tender slow-cooker pork without garlic."},
                        ],
                    }
                ],
            }
            with (
                patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, raw_recs, 2, ""))),
                patch.object(meals.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(ai_json, ""))),
            ):
                await meals._dispatch_meals_cmd(hass, "recipes", {"force": "1"})
                plan = await meals._dispatch_meals_cmd(
                    hass,
                    "ai_plan",
                    {
                        "scope": "day",
                        "start_date": "2026-12-01",
                        "slots": "dinner",
                        "specs": "avoid garlic, chicken. Use slow cooker only",
                    },
                )
                self.assertTrue(plan["ok"])
                self.assertTrue(plan["used_ai"])
                self.assertEqual(plan["matching_pool_count"], 1)
                self.assertEqual(plan["days"][0]["meals"][0]["slug"], "slow-cooker-kalua-pork")

                # Impossible constraint returns clean error
                empty_plan = await meals._dispatch_meals_cmd(
                    hass,
                    "ai_plan",
                    {"scope": "day", "specs": "use microwave only"},
                )
                self.assertFalse(empty_plan["ok"])
                self.assertEqual(empty_plan["matching_pool_count"], 0)

            # Fallback when Gemini returns error
            with patch.object(meals.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(None, "quota"))):
                fb_plan = await meals._dispatch_meals_cmd(
                    hass,
                    "ai_plan",
                    {"scope": "day", "start_date": "2026-12-02", "slots": "dinner", "specs": "avoid garlic, chicken"},
                )
                self.assertTrue(fb_plan["ok"])
                self.assertFalse(fb_plan["used_ai"])
                self.assertEqual(fb_plan["days"][0]["meals"][0]["slug"], "slow-cooker-kalua-pork")

            # Bulk apply to meal calendar with replace_existing=1
            del_mock = AsyncMock(return_value={"ok": True})
            add_mock = AsyncMock(return_value={"ok": True, "id": 99})
            with (
                patch.object(
                    meals.mealie_conn,
                    "async_list_mealplan",
                    AsyncMock(return_value={"ok": True, "days": [{"date": "2026-12-01", "entries": [{"id": 55}]}]}),
                ),
                patch.object(meals.mealie_conn, "async_delete_mealplan", del_mock),
                patch.object(meals.mealie_conn, "async_add_mealplan", add_mock),
            ):
                bulk = await meals._dispatch_meals_cmd(
                    hass,
                    "mealplan_bulk_add",
                    {
                        "replace_existing": "1",
                        "entries": [
                            {"date": "2026-12-01", "slot": "dinner", "recipe_id": "sc-pork", "title": "Slow Cooker Kalua Pork"},
                        ],
                    },
                )
                self.assertTrue(bulk["ok"])
                self.assertEqual(bulk["added"], 1)
                self.assertEqual(bulk["removed"], 1)
                del_mock.assert_awaited_once()
                add_mock.assert_awaited_once()

    # --- Missing Review, Mealie Cleanup, Enrichment & Index Regressions ---

    async def test_walmart_missing_review_bulk_align_and_cleanup_mealie(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            raw_recs = [
                {
                    "id": "r1",
                    "slug": "hummus-bowl",
                    "name": "Hummus Bowl",
                    "recipeIngredient": [
                        {"display": "1/4 cup tahini"},
                        {"display": "1 tsp zaatar"},
                        {"display": "salt and pepper (to taste)"},
                    ],
                },
                {
                    "id": "r2",
                    "slug": "tahini-salad",
                    "name": "Tahini Salad",
                    "recipeIngredient": [
                        {"display": "2 tbsp tahini"},
                        {"display": "1 tbsp olive oil"},
                    ],
                },
                {
                    "id": "r3",
                    "slug": "how-to-carve-a-turkey-like-a-pro",
                    "name": "How to Carve a Turkey Like a Pro",
                    "orgURL": "https://downshiftology.com/recipes/how-to-carve-a-turkey-like-a-pro/",
                    "recipeIngredient": [{"display": "1 turkey"}],
                },
            ]
            with (
                patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, raw_recs, 3, ""))),
                patch.object(meals.mealie_conn, "async_fetch_recipes_batch", AsyncMock(return_value=raw_recs)),
                patch.object(meals.mealie_conn, "async_delete_recipe", AsyncMock(return_value=(True, ""))),
                patch.object(meals.mealie_conn, "async_patch_recipe_ingredients", AsyncMock(return_value=(True, ""))),
                patch.object(meals.shopping, "_load_data", AsyncMock(return_value={"items": [], "history": {}})),
            ):
                # Sync index & fetch missing ingredient review sorted most-to-least
                await meals._dispatch_meals_cmd(hass, "recipes", {"force": "1"})
                rev = await meals._dispatch_meals_cmd(hass, "walmart_missing_review", {})
                self.assertTrue(rev["ok"])
                self.assertEqual(rev["items"][0]["walmart_key"], "tahini")
                self.assertEqual(rev["items"][0]["recipe_count"], 2)

                # Bulk extract & pin from pasted Walmart product link + reject invalid link cleanly
                with patch.object(
                    meals,
                    "_resolve_walmart_product_from_link",
                    AsyncMock(
                        side_effect=[
                            ({"us_item_id": "55112233", "name": "Soom Organic Tahini 16 oz", "brand": "Soom", "price": 8.99, "image_url": "", "extract_source": "url_slug"}, ""),
                            (None, "Invalid link"),
                        ]
                    ),
                ):
                    bulk = await meals._dispatch_meals_cmd(
                        hass,
                        "walmart_align_bulk",
                        {
                            "entries": [
                                {"ingredient": "tahini", "walmart_url": "https://www.walmart.com/ip/Soom-Organic-Tahini-16-oz/55112233"},
                                {"ingredient": "zaatar", "walmart_url": "not-a-url"},
                            ]
                        },
                    )
                    self.assertTrue(bulk["ok"])
                    self.assertEqual(bulk["saved_count"], 1)
                    self.assertEqual(len(bulk["errors"]), 1)

                # tahini is now gone from missing review
                rev2 = await meals._dispatch_meals_cmd(hass, "walmart_missing_review", {})
                self.assertNotIn("tahini", [it["walmart_key"] for it in rev2["items"]])

                # import_url blocks how-to URLs
                skipped = await meals._dispatch_meals_cmd(
                    hass,
                    "import_url",
                    {"url": "https://downshiftology.com/recipes/how-to-carve-a-turkey-like-a-pro/"},
                )
                self.assertFalse(skipped["ok"])
                self.assertTrue(skipped["skipped_howto"])

                # cleanup_mealie removes how-to and splits salt and pepper
                clean = await meals._dispatch_meals_cmd(hass, "cleanup_mealie", {"dry_run": "1"})
                self.assertTrue(clean["ok"])
                self.assertEqual(clean["howtos_removed_count"], 1)
                self.assertEqual(clean["recipes_split"], 1)
                self.assertEqual(clean["lines_split"], 1)

                # enrich_mealie classifies with Gemini + merges utensils + pushes to Mealie
                ai_cls = {"meant_for": ["Lunch", "Dinner"], "diets": ["Gluten-Free", "Vegan"], "tools": ["Mixing Bowl"]}
                sync_mock = AsyncMock(return_value=(True, True, raw_recs[0], ""))
                with (
                    patch.object(meals.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(ai_cls, ""))),
                    patch.object(meals.mealie_conn, "async_sync_recipe_metadata_to_mealie", sync_mock),
                ):
                    enr = await meals._dispatch_meals_cmd(hass, "enrich_mealie", {"limit": "2"})
                    self.assertTrue(enr["ok"])
                    self.assertEqual(enr["recipes_enriched"], 2)
                    self.assertEqual(sync_mock.await_count, 2)

                # Regression: summary refresh with updatedAt change or force_full=True MUST preserve cached ingredient_lines
                # so Missing Ingredient Match Review coverage numbers never drop to 0% during re-indexing
                summary_changed = [
                    {"id": "r1", "slug": "hummus-bowl", "name": "Hummus Bowl", "updatedAt": "2026-11-26T99:00:00Z"},
                    {"id": "r2", "slug": "tahini-salad", "name": "Tahini Salad", "updatedAt": "2026-11-26T99:00:00Z"},
                ]
                with patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, summary_changed, 2, ""))):
                    ok_sync, _, needs_detail, _ = await meals._sync_recipe_list_into_index(hass, force_full=True)
                    self.assertTrue(ok_sync)
                    data = await meals._load_store(hass)
                    self.assertEqual(len(needs_detail), 2)
                    self.assertTrue(data["index"]["r1"]["ingredient_lines"])
                    self.assertTrue(data["index"]["r2"]["ingredient_lines"])
                    rev_mid = await meals._dispatch_meals_cmd(hass, "walmart_missing_review", {})
                    self.assertGreater(rev_mid["summary"]["matched_occurrences"] + rev_mid["summary"]["missing_occurrences"], 0)
                    self.assertIn("indexed_detailed", rev_mid["summary"])

                # On-hand tools filter pulls directly from Mealie's /api/organizers/tools householdsWithTool
                oh_inv = {
                    "ok": True,
                    "household_keys": ["family"],
                    "tools": [
                        {"id": "t1", "name": "Oven", "slug": "oven", "householdsWithTool": ["family"]},
                        {"id": "t2", "name": "Slow Cooker", "slug": "slow-cooker", "householdsWithTool": []},
                    ],
                }
                rec_a = {"id": "oh-1", "slug": "oven-dish", "name": "Oven Dish", "tools": [{"name": "Oven"}], "recipeIngredient": [{"display": "1 chicken"}]}
                rec_b = {"id": "oh-2", "slug": "crock-dish", "name": "Crock Dish", "tools": [{"name": "Slow Cooker"}], "recipeIngredient": [{"display": "1 beef"}]}
                with (
                    patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, [rec_a, rec_b], 2, ""))),
                    patch.object(meals.mealie_conn, "async_get_tools_inventory", AsyncMock(return_value=oh_inv)),
                ):
                    res_oh = await meals._dispatch_meals_cmd(hass, "recipes", {"force": "1", "on_hand_tools": "1"})
                    self.assertTrue(res_oh["ok"])
                    self.assertEqual(res_oh["on_hand_tools"]["count"], 1)
                    self.assertEqual([r["slug"] for r in res_oh["recipes"]], ["oven-dish"])


                # Regression: Mealie summary '+00:00' vs detail 'Z' timestamp format MUST produce 0 unnecessary re-indexes
                rec_z = {
                    "id": "ts-1",
                    "slug": "ts-dish",
                    "name": "TS Dish",
                    "updatedAt": "2026-11-26T03:51:50.923349Z",
                    "recipeIngredient": [{"display": "1 chicken"}],
                }
                rec_plus = {
                    "id": "ts-1",
                    "slug": "ts-dish",
                    "name": "TS Dish",
                    "updatedAt": "2026-11-26T03:51:50.923349+00:00",
                }
                with patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, [rec_z], 1, ""))):
                    await meals._sync_recipe_list_into_index(hass, force_full=False)
                with patch.object(meals.mealie_conn, "async_list_all_recipes_raw", AsyncMock(return_value=(True, [rec_plus], 1, ""))):
                    ok_ts, _, needs_ts, _ = await meals._sync_recipe_list_into_index(hass, force_full=False)
                    self.assertTrue(ok_ts)
                    self.assertEqual(needs_ts, [])


if __name__ == "__main__":
    unittest.main()
