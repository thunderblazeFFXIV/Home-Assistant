"""Unit tests for Mealie v3 and Gemini AI shopping commands in home_hub.shopping.

Covers fraction and freeform/structured ingredient parsing, Mealie recipe/
mealplan command forwarding, multi-recipe ingredient unit aggregation, image
proxying, Gemini meal suggestions and background auto-pricing, and multimodal
product/receipt image scanning with UPC enrichment.
"""

from __future__ import annotations

import asyncio
import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import shopping
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


class TestShoppingDomainMealieAndAI(unittest.IsolatedAsyncioTestCase):
    # --- Ingredient Parsing & Mealie Commands ---

    def test_fraction_and_ingredient_parsers(self) -> None:
        self.assertEqual(shopping._parse_fraction_str("1½"), 1.5)
        self.assertEqual(shopping._parse_fraction_str("1 1/2"), 1.5)
        self.assertEqual(shopping._parse_fraction_str("3/4"), 0.75)
        self.assertEqual(shopping._parse_fraction_str("2-3"), 2.0)
        self.assertIsNone(shopping._parse_fraction_str("bad"))

        n, q, qn, u = shopping._parse_freeform_ingredient_text("1 1/2 lbs chicken breast, diced")
        self.assertEqual((n, q, qn, u), ("chicken breast, diced", "1.5 lbs", 1.5, "lbs"))

        n2, q2, qn2, u2 = shopping._parse_freeform_ingredient_text("2 fl oz vanilla extract")
        self.assertEqual((n2, q2, qn2, u2), ("vanilla extract", "2 fl oz", 2.0, "fl oz"))

        n3, _, _, _ = shopping._parse_freeform_ingredient_text("2% milk")
        self.assertEqual(n3, "2% milk")

        # Structured & unparsed Mealie ingredient dicts + string + section header skip
        hist = {"chicken breast": {"aisle": "meat", "price": 7.99, "stores": ["market32"]}}
        active = {"milk"}
        parsed_struct = shopping._parse_mealie_ingredient(
            {"food": {"name": "Chicken Breast"}, "unit": {"abbreviation": "lb"}, "quantity": 2.0, "display": "2 lb Chicken Breast"},
            active,
            hist,
        )
        self.assertEqual(parsed_struct["aisle"], "meat")
        self.assertEqual(parsed_struct["qty"], "2 lb")

        parsed_str = shopping._parse_mealie_ingredient("1 cup milk", active, hist)
        self.assertTrue(parsed_str["already_on_list"])

        # Pure section header returns None
        self.assertIsNone(shopping._parse_mealie_ingredient({"title": "Sauce"}, active, hist))

    async def test_mealie_commands_and_mealplan_ingredient_aggregation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)

            sample_recipe_1 = {
                "id": "rec-1",
                "slug": "taco-tuesday",
                "name": "Taco Tuesday",
                "recipeServings": 4,
                "recipeInstructions": [{"text": "Brown beef"}],
                "recipeIngredient": [
                    {"food": {"name": "Ground Beef"}, "unit": {"abbreviation": "lb"}, "quantity": 1.0},
                    {"display": "2 cups cheddar cheese"},
                ],
            }
            sample_recipe_2 = {
                "id": "rec-2",
                "slug": "chili",
                "name": "Chili",
                "recipeInstructions": ["Simmer 30 min"],
                "recipeIngredient": [
                    {"food": {"name": "Ground Beef"}, "unit": {"abbreviation": "lb"}, "quantity": 1.5},
                    {"display": "1 bag cheddar cheese"},
                ],
            }

            with (
                patch.object(shopping.mealie_conn, "async_get_status", AsyncMock(return_value={"ok": True, "configured": True})),
                patch.object(shopping.mealie_conn, "async_list_recipes", AsyncMock(return_value={"ok": True, "items": []})),
                patch.object(shopping.mealie_conn, "async_get_recipe", AsyncMock(return_value=(True, sample_recipe_1))),
                patch.object(shopping.mealie_conn, "async_import_recipe_url", AsyncMock(return_value=(True, "taco-tuesday", None))),
                patch.object(shopping.mealie_conn, "async_list_mealplan", AsyncMock(return_value={"ok": True, "items": []})),
                patch.object(shopping.mealie_conn, "async_add_mealplan", AsyncMock(return_value={"ok": True, "id": 1})),
                patch.object(shopping.mealie_conn, "async_delete_mealplan", AsyncMock(return_value={"ok": True})),
                patch.object(shopping.mealie_conn, "async_get_mealplans_raw", AsyncMock(return_value=(True, {"items": [{"recipe": {"slug": "taco-tuesday"}}, {"recipe": {"slug": "chili"}}]}))),
                patch.object(shopping.mealie_conn, "async_fetch_recipes_batch", AsyncMock(return_value=[sample_recipe_1, sample_recipe_2])),
                patch.object(shopping.mealie_conn, "async_save_recipe", AsyncMock(return_value={"ok": True, "slug": "saved"})),
                patch.object(shopping.mealie_conn, "async_mealie_fetch_image", AsyncMock(side_effect=[(b"WEBP", "image/webp", None), (None, "", "404")])),
            ):
                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_status", {}))["ok"])
                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_recipes", {"q": "taco", "page": "1"}))["ok"])
                det = await shopping._dispatch_shopping_cmd(hass, "mealie_recipe_detail", {"slug": "taco-tuesday"})
                self.assertEqual(det["recipe"]["name"], "Taco Tuesday")

                imp = await shopping._dispatch_shopping_cmd(hass, "mealie_import_url", {"url": "https://food.example/taco"})
                self.assertEqual(imp["slug"], "taco-tuesday")

                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_mealplan", {}))["ok"])
                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_mealplan_add", {"date": "2026-11-25", "title": "Tacos"}))["ok"])
                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_mealplan_delete", {"id": 1}))["ok"])
                self.assertTrue((await shopping._dispatch_shopping_cmd(hass, "mealie_save_recipe", {"name": "Soup"}))["ok"])

                # Mealplan ingredient aggregation combines identical units (1 + 1.5 = 2.5 lb) & joins mismatched units ("2 cups + 1 bag")
                mp_ing = await shopping._dispatch_shopping_cmd(
                    hass, "mealie_mealplan_ingredients", {"start_date": "2026-11-25", "end_date": "2026-11-30"}
                )
                self.assertEqual(mp_ing["recipes_count"], 2)
                by_name = {i["name"].lower(): i for i in mp_ing["ingredients"]}
                self.assertEqual(by_name["ground beef"]["qty"], "2.5 lb")
                self.assertEqual(by_name["cheddar cheese"]["qty"], "2 cups + 1 bag")

                # Image proxy 200 & 404
                img_ok = await shopping._handle_mealie_image(hass, "rec-1")
                self.assertEqual(img_ok.status, 200)
                img_404 = await shopping._handle_mealie_image(hass, "missing")
                self.assertEqual(img_404.status, 404)

    # --- Gemini Meal Suggestions, Auto-Pricing & Image Scanning ---

    async def test_gemini_meal_suggest_price_lookup_auto_price_and_image_scan(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)

            # Add an unpriced item to test price_lookup & _bg_auto_price_item
            r_add = await shopping._dispatch_shopping_cmd(hass, "add", {"name": "Almond Butter"})
            item_id = r_add["action_result"]["added"]["id"]
            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

            # 1. meal_suggest (empty error + success)
            self.assertFalse((await shopping._dispatch_shopping_cmd(hass, "meal_suggest", {"meal": ""}))["ok"])
            with patch.object(
                shopping.gemini_conn,
                "async_gemini_generate_json",
                AsyncMock(return_value=({"suggestions": [{"name": "Taco Shells", "qty": "1", "aisle": "pantry", "est_price": 3.49, "suggested_stores": ["market32"]}]}, None)),
            ):
                ms = await shopping._dispatch_shopping_cmd(hass, "meal_suggest", {"meal": "Tacos"})
                self.assertTrue(ms["ok"])
                self.assertEqual(ms["suggestions"][0]["name"], "Taco Shells")

            # 2. price_lookup & _bg_auto_price_item
            gem_price = {"est_price": 7.99, "aisle": "pantry", "suggested_stores": ["aldi"], "store_prices": {"aldi": 6.99, "market32": 8.49}}
            with patch.object(shopping.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(gem_price, None))):
                pl = await shopping._dispatch_shopping_cmd(hass, "price_lookup", {"id": item_id})
                self.assertTrue(pl["ok"])
                self.assertEqual(pl["action_result"]["est_price"], 7.99)

                # Add another unpriced item and run _bg_auto_price_item directly
                r_add2 = await shopping._dispatch_shopping_cmd(hass, "add", {"name": "Tahini"})
                id2 = r_add2["action_result"]["added"]["id"]
                for t in hass.created_tasks:
                    t.cancel()
                await asyncio.sleep(0)
                await shopping._bg_auto_price_item(hass, id2)

            # 3. async_scan_image: empty/small error + product scan with UPC enrichment & image save
            self.assertFalse((await shopping.async_scan_image(hass, ""))["ok"])
            self.assertFalse((await shopping.async_scan_image(hass, base64.b64encode(b"tiny").decode()))["ok"])

            img_data_url = "data:image/jpg;base64," + base64.b64encode(b"\xff\xd8" + b"X" * 300).decode()
            gem_scan = {
                "scan_type": "product",
                "store_detected": "market32",
                "items": [
                    {
                        "name": "012345678905",
                        "brand": "",
                        "qty": "1",
                        "aisle": "other",
                        "est_price": 4.29,
                        "suggested_stores": ["market32"],
                        "store_prices": {"market32": 4.29},
                    }
                ],
            }
            upc_enriched = {
                "source": "open_food_facts",
                "name": "Crunchy Granola",
                "brand": "Nature Valley",
                "department": "Snacks / Granola",
                "department_path": ["Snacks", "Granola"],
                "ingredients": "Whole grain oats, honey",
                "allergens": ["Oats"],
                "nutrient_claims": ["Whole Grain"],
                "stores": ["aldi"],
                "store_prices": {"aldi": {"price": 3.49, "source": "exact"}},
                "price": 3.49,
                "price_source": "exact",
                "image_url": "",
                "upc": "012345678905",
            }
            with (
                patch.object(shopping.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=(gem_scan, None))),
                patch.object(shopping, "async_lookup_upc_full", AsyncMock(return_value=upc_enriched)),
            ):
                sc = await shopping._dispatch_shopping_cmd(hass, "scan", {"image_b64": img_data_url, "mode": "product"})
                self.assertTrue(sc["ok"])
                self.assertEqual(sc["items"][0]["name"], "Crunchy Granola")
                self.assertTrue(sc["items"][0]["image_url"].startswith("/local/hub/assets/shopping/"))

            # _call_gemini_json wrapper
            with patch.object(shopping.gemini_conn, "async_gemini_generate_json", AsyncMock(return_value=({"x": 1}, None))):
                parsed, err = await shopping._call_gemini_json(
                    hass,
                    [{"text": "hello"}, {"inline_data": {"data": "AAAA", "mime_type": "image/png"}}],
                )
                self.assertEqual(parsed, {"x": 1})
                self.assertIsNone(err)

            # HTTP GET handler (including mealie_image route)
            with patch.object(shopping.mealie_conn, "async_mealie_fetch_image", AsyncMock(return_value=(b"PNG", "image/png", None))):
                r_img = await shopping.handle_shopping_hub(hass, FakeRequest({"cmd": "mealie_image", "id": "rec-1"}))
                self.assertEqual(r_img.status, 200)


if __name__ == "__main__":
    unittest.main()
