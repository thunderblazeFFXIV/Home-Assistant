"""Unit tests for pure shopping, barcode, Mealie, and kid-mode helpers in home_hub.helpers.shopping_helpers.

Covers numeric/department/URL sanitizers, nutrient claims and allergen extraction,
UPC canonicalization and check-digit variants, Open Food Facts and UPCitemdb
parsers, Mealie and Gemini payload helpers, catalog filtering/sorting, actionable
kid-request notifications, and catalog-driven kid quick-pick curation.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from datetime import date

from home_hub.helpers import shopping_helpers as sh


# --- Sanitizers, Allergens & UPC Variants ---


class TestShoppingSanitizersAndBarcodes(unittest.TestCase):
    def test_numeric_list_department_and_url_helpers(self) -> None:
        self.assertEqual(sh.parse_float("$1,234.567"), 1234.57)
        self.assertIsNone(sh.parse_float(-1))
        self.assertIsNone(sh.parse_float(True))
        self.assertIsNone(sh.parse_float("abc"))

        self.assertEqual(sh.format_num(4.0), "4")
        self.assertEqual(sh.format_num(2.50), "2.5")

        self.assertEqual(sh.parse_string_list_input('["a", "b"]'), ["a", "b"])
        self.assertEqual(sh.parse_string_list_input("a, b; c | d"), ["a", "b", "c", "d"])
        self.assertEqual(sh.parse_string_list_input([" x ", ""]), ["x"])
        self.assertEqual(sh.parse_string_list_input(None), [])

        self.assertEqual(
            sh.normalize_department("Food > Dairy > Dairy", None),
            ("Food > Dairy", ["Food", "Dairy"]),
        )
        self.assertEqual(
            sh.normalize_department("", '["Produce", "Fruit"]'),
            ("Produce > Fruit", ["Produce", "Fruit"]),
        )
        self.assertEqual(
            sh.normalize_department(["Snacks", "Chips"]),
            ("Snacks > Chips", ["Snacks", "Chips"]),
        )

        self.assertEqual(
            sh.normalize_us_item_id("", "https://www.walmart.com/ip/Organic-Milk/10450114?athbdg=L1"),
            "10450114",
        )
        self.assertEqual(sh.normalize_us_item_id("99887766"), "99887766")
        self.assertEqual(sh.clean_product_url("HTTPS://www.walmart.com/ip/123"), "https://www.walmart.com/ip/123")
        self.assertEqual(sh.clean_product_url("http://insecure.com/p"), "")
        self.assertEqual(sh.clean_product_url("https://bad host/p"), "")
        self.assertEqual(sh.clean_image_url("//cdn.example.com/a.jpg"), "https://cdn.example.com/a.jpg")
        self.assertEqual(sh.clean_image_url("/local/hub/a.jpg"), "/local/hub/a.jpg")
        self.assertEqual(sh.clean_image_url("javascript:alert(1)"), "")

    def test_claims_allergens_and_upc_helpers(self) -> None:
        claims = sh.extract_nutrient_claims(
            "USDA Organic Gluten Free 0g sugar snack",
            existing=["en:non-gmo", "Custom Claim"],
        )
        for expected in ("Non-GMO", "Custom Claim", "Organic", "Gluten-Free", "Sugar-Free"):
            self.assertIn(expected, claims)

        self.assertEqual(sh.normalize_allergen_token("en:tree-nuts (almonds)"), "Tree Nuts")
        self.assertEqual(sh.normalize_allergen_token("whey"), "Milk")
        allergens = sh.extract_allergens(
            "Sugar, Contains less than 2% salt. May contain peanuts. CONTAINS: MILK, SOY LECITHIN AND WHEAT.",
            existing=["en:eggs", "en:custom-item"],
        )
        self.assertIn("Eggs", allergens)
        self.assertIn("Milk", allergens)
        self.assertIn("Soy", allergens)
        self.assertIn("Wheat", allergens)
        self.assertNotIn("Peanuts", allergens)

        self.assertEqual(sh.upc_canonical_key("0001234567890"), "1234567890")
        self.assertEqual(sh.upc_canonical_key("12345"), "")
        self.assertEqual(sh.extract_pure_upc("2 012345678905"), "012345678905")
        self.assertEqual(sh.extract_pure_upc("3x 012345678905"), "012345678905")
        self.assertEqual(sh.extract_pure_upc("x2 012345678905"), "012345678905")
        self.assertEqual(sh.extract_pure_upc("2% milk"), "")

        # 11-digit UPC computes valid UPC-A check digit (03600029145 -> check digit 2)
        v11 = sh.upc_variants("03600029145")
        self.assertIn("036000291452", v11)
        self.assertIn("0036000291452", v11)
        self.assertIn("0012345678905", sh.upc_variants("012345678905"))
        self.assertIn("123456789012", sh.upc_variants("0123456789012"))
        self.assertIn("123456789012", sh.upc_variants("00123456789012"))
        self.assertEqual(sh.upc_variants("123"), [])

        self.assertEqual(sh.match_merchant_store_id("Price Chopper", ""), "market32")
        self.assertEqual(sh.match_merchant_store_id("BJ's Wholesale", ""), "bjs")
        self.assertEqual(sh.match_merchant_store_id("Unknown Shop", ""), "")

        with tempfile.TemporaryDirectory() as td:
            fp = os.path.join(td, "sub", "img.png")
            self.assertTrue(sh.save_image_bytes_sync(fp, b"\x89PNG"))
            self.assertEqual(open(fp, "rb").read(), b"\x89PNG")


# --- External Product Parsers, Catalog Filtering & Kid Mode Helpers ---


class TestOffUpcMealieGeminiAndCatalog(unittest.TestCase):
    def test_off_and_upcitemdb_parsers(self) -> None:
        off_prod = {
            "product_name_en": "Organic Almond Milk",
            "brands": "Silk, Danone",
            "quantity": "64 fl oz",
            "code": "0025293001367",
            "ingredients_text_en": "Filtered water, almonds. CONTAINS: ALMONDS.",
            "allergens_tags": ["en:nuts"],
            "labels_tags": ["en:usda-organic", "en:dairy-free", "en:custom-gluten-free"],
            "categories_hierarchy": ["en:beverages", "en:plant-based-milks"],
            "nutriscore_grade": "A",
            "image_front_small_url": "https://images.off.org/milk.jpg",
        }
        parsed = sh.parse_off_product(off_prod)
        self.assertEqual(parsed["brand"], "Silk")
        self.assertEqual(parsed["nutriscore_grade"], "a")
        self.assertIn("Tree Nuts", parsed["allergens"])
        self.assertIn("Organic", parsed["nutrient_claims"])
        self.assertEqual(parsed["department"], "Beverages > Plant Based Milks")

        best = sh.pick_best_off_search_product([{"product_name": "Sparse"}, off_prod])
        self.assertEqual(best["code"], "0025293001367")
        self.assertIsNone(sh.pick_best_off_search_product([]))

        item = sh.parse_upcitemdb_item(
            {
                "title": "Organic Oats",
                "brand": "Quaker",
                "category": "Food > Cereal",
                "images": ["//img.test/oats.jpg"],
                "lowest_recorded_price": 4.99,
                "offers": [
                    {"merchant": "Walmart", "price": 3.49, "link": "https://www.walmart.com/ip/Oats/55512345"},
                    {"merchant": "Target", "price": 3.99, "link": "https://www.target.com/p/oats"},
                ],
            },
            fallback_code="0030000010204",
        )
        self.assertEqual(item["price"], 3.49)
        self.assertEqual(item["us_item_id"], "55512345")
        self.assertEqual(item["image_remote"], "https://img.test/oats.jpg")
        self.assertIsNone(sh.parse_upcitemdb_item({}))

    def test_mealie_and_gemini_helpers(self) -> None:
        self.assertEqual(sh.normalize_mealie_host("192.168.1.169:9925/"), "http://192.168.1.169:9925")
        self.assertEqual(sh.normalize_mealie_host(""), "")
        self.assertIn("Bad input", sh.extract_mealie_error(400, '{"detail":{"message":"Bad input"}}'))
        self.assertIn("missing", sh.extract_mealie_error(422, '{"detail":[{"msg":"missing"}]}'))
        self.assertIn("Mealie HTTP 500", sh.extract_mealie_error(500, ""))

        self.assertIn("recipe_id=abc", sh.mealie_image_url("abc", "img.jpg"))
        self.assertEqual(sh.mealie_image_url("abc", "none"), "")
        self.assertEqual(sh.mealie_names_list([{"name": "Quick"}, {"slug": "easy"}, "Quick"]), ["Quick", "easy"])
        self.assertEqual(sh.extract_mealie_total({"total": 12}), 12)
        self.assertEqual(sh.extract_mealie_total([1, 2]), 2)
        self.assertEqual(len(sh.extract_mealie_items({"items": [{"id": 1}, "x"]})), 1)
        self.assertEqual(sh.extract_mealie_slug('"tacos"'), "tacos")
        self.assertEqual(sh.extract_mealie_slug({"slug": "chili"}), "chili")
        self.assertEqual(sh.parse_iso_date_str("2026-11-25T10:00:00"), date(2026, 11, 25))
        self.assertIsNone(sh.parse_iso_date_str("invalid"))

        rec = sh.normalize_recipe_summary({
            "id": "r1",
            "slug": "pasta",
            "name": "Pasta",
            "recipeYield": "4 servings",
            "image": "yes",
        })
        self.assertEqual(rec["recipeServings"], 4)
        self.assertTrue(rec["image_url"])

        ings = sh.format_mealie_recipe_ingredients([{"qty": "2 cups", "name": "flour"}, "1 tsp salt"])
        self.assertEqual([i["display"] for i in ings], ["2 cups flour", "1 tsp salt"])
        insts = sh.format_mealie_recipe_instructions("Boil water\nAdd pasta")
        self.assertEqual([i["text"] for i in insts], ["Boil water", "Add pasta"])

        days, total = sh.group_mealplan_days(
            [
                {"id": 1, "date": "2026-11-25", "entryType": "dinner", "title": "Tacos", "recipe": {"id": "r1", "slug": "tacos", "name": "Tacos"}},
                {"id": 2, "date": "2026-11-25", "entryType": "breakfast", "title": "Eggs"},
                {"id": 3, "date": "2026-11-25", "entryType": "invalid_slot", "title": "Extra"},
            ],
            date(2026, 11, 25),
            date(2026, 11, 26),
            date(2026, 11, 25),
        )
        self.assertEqual(total, 3)
        self.assertTrue(days[0]["is_today"])
        self.assertEqual(days[0]["entries"][0]["entryType"], "breakfast")

        # Gemini helpers
        self.assertEqual(sh.strip_json_fences('```json\n{"a": 1}\n```'), '{"a": 1}')
        self.assertEqual(sh.extract_gemini_json('Here is JSON:\n```json\n{"ok": true}\n```'), {"ok": True})
        self.assertEqual(sh.extract_gemini_json("Result: [1, 2, 3] done."), [1, 2, 3])
        with self.assertRaises(ValueError):
            sh.extract_gemini_json("   ")

        parts = sh.build_gemini_content_parts(
            "Identify item",
            image_b64="data:image/jpg;base64,QUJD",
            extra_parts=[{"text": "extra"}],
        )
        self.assertEqual(parts[1]["inline_data"]["mime_type"], "image/jpeg")
        self.assertEqual(len(parts), 3)

    def test_filter_and_sort_catalog(self) -> None:
        history = {
            "milk": {
                "name": "Organic Whole Milk",
                "brand": "Horizon",
                "aisle": "dairy",
                "stores": ["walmart", "target"],
                "price": 5.49,
                "store_prices": {"walmart": {"price": 4.99}, "target": {"price": 5.49}},
                "nutrient_claims": ["Organic"],
                "is_staple": True,
                "count": 20,
                "last_used": 200,
            },
            "chips": {
                "name": "Tortilla Chips",
                "brand": "Tostitos",
                "aisle": "snacks",
                "stores": ["walmart"],
                "price": 3.99,
                "is_staple": False,
                "count": 5,
                "last_used": 300,
            },
            "water": {
                "name": "Sparkling Water",
                "aisle": "beverages",
                "stores": [],
                "count": 10,
                "last_used": 100,
            },
        }
        rows, total = sh.filter_and_sort_catalog(history, staples_only=True, store="walmart", claim="Organic", priced_only=True, q="milk")
        self.assertEqual(total, 3)
        self.assertEqual([r["key"] for r in rows], ["milk"])

        any_store, _ = sh.filter_and_sort_catalog(history, store="any")
        self.assertEqual([r["key"] for r in any_store], ["water"])

        by_price_asc, _ = sh.filter_and_sort_catalog(history, sort="price_asc")
        self.assertEqual([r["key"] for r in by_price_asc], ["chips", "milk", "water"])

        by_price_desc, _ = sh.filter_and_sort_catalog(history, sort="price_desc")
        self.assertEqual([r["key"] for r in by_price_desc], ["milk", "chips", "water"])

        by_recent, _ = sh.filter_and_sort_catalog(history, sort="recent")
        self.assertEqual(by_recent[0]["key"], "chips")

        by_name, _ = sh.filter_and_sort_catalog(history, sort="name")
        self.assertEqual([r["key"] for r in by_name], ["milk", "water", "chips"])

    # --- Kid Request Notifications & Quick-Pick Curation ---

    def test_kid_request_notification_helpers(self) -> None:
        self.assertEqual(sh.kid_request_notification_tag("req_abc123"), "shopping-kid-req-req_abc123")
        self.assertEqual(sh.kid_request_notification_tag("  "), "shopping-kid-req")

        # Single item with qty=1 and no note
        p1 = sh.build_kid_request_notification(
            {"id": "req_1", "name": "Goldfish Crackers", "qty": "1", "note": "", "requested_by": "Sam"},
            pending_count=1,
        )
        self.assertEqual(p1["title"], "🛒 Shopping Request from Sam")
        self.assertEqual(p1["message"], "Sam asked for Goldfish Crackers")
        self.assertEqual(p1["data"]["url"], "/dashboard-shopping")
        self.assertEqual(p1["data"]["clickAction"], "/dashboard-shopping")
        self.assertEqual(p1["data"]["group"], sh.KID_REQUEST_NOTIFY_GROUP)
        self.assertEqual(p1["data"]["tag"], "shopping-kid-req-req_1")
        self.assertEqual(p1["data"]["push"], {"sound": "default"})
        self.assertEqual(p1["data"]["actions"][0]["action"], "SHOP_APPROVE_KID:req_1")
        self.assertEqual(p1["data"]["actions"][1]["action"], "SHOP_DISMISS_KID:req_1")

        # Multiple qty + note + multiple pending requests
        p2 = sh.build_kid_request_notification(
            {"id": "req_2", "name": "Fruit Snacks", "qty": "2", "note": "Berry flavor", "requested_by": "Jordan"},
            pending_count=3,
        )
        self.assertEqual(p2["title"], "🛒 Shopping Request from Jordan")
        self.assertEqual(p2["message"], 'Jordan asked for 2× Fruit Snacks — "Berry flavor" (3 pending)')

        # Missing id omits actions and falls back to generic requester/item labels
        p3 = sh.build_kid_request_notification({"name": "", "requested_by": ""})
        self.assertEqual(p3["title"], "🛒 Shopping Request from Kids")
        self.assertEqual(p3["message"], "Kids asked for an item")
        self.assertNotIn("actions", p3["data"])

        # Action parser handles approve, dismiss, case-insensitivity, and ignores unrelated actions
        self.assertEqual(sh.parse_kid_request_notification_action("SHOP_APPROVE_KID:req_1"), ("approve_kid", "req_1"))
        self.assertEqual(sh.parse_kid_request_notification_action("shop_dismiss_kid:req_2"), ("dismiss_kid", "req_2"))
        self.assertIsNone(sh.parse_kid_request_notification_action("SHOP_APPROVE_KID:"))
        self.assertIsNone(sh.parse_kid_request_notification_action("WATCH_ACT_OK"))
        self.assertIsNone(sh.parse_kid_request_notification_action(""))

    def test_build_kid_quick_picks_from_catalog(self) -> None:
        self.assertEqual(sh.build_kid_quick_picks({}), [])
        self.assertEqual(sh.format_kid_quick_label(""), "")
        self.assertEqual(
            sh.format_kid_quick_label("Great Value Freeze Dried Fruit Crisps, Variety Pack, 6 Count, 2.26 oz"),
            "Freeze Dried Fruit Crisps",
        )
        self.assertEqual(
            sh.format_kid_quick_label("Maple Syrup Chex Cereal, Gluten Free, Homemade Chex Mix Ingredient, Family Size, 20.5 oz"),
            "Maple Syrup Chex Cereal",
        )
        self.assertEqual(
            sh.format_kid_quick_label("Country Time Ready to Drink Flavored Drink, 10 Pouches, for School Lunches"),
            "Country Time Pouches",
        )
        self.assertEqual(
            sh.format_kid_quick_label("Gatorade Thirst Quencher Electrolyte Sports Drink, Cool Blue, 12 fl oz, 12 Count"),
            "Gatorade Cool Blue",
        )

        # Classification excludes household, personal care, adult/coffee/spicy/cooking items
        self.assertIsNone(sh.classify_kid_quick_item("Kleenex Tissues", "household"))
        self.assertIsNone(sh.classify_kid_quick_item("Tums Berry Antacid", "personal"))
        self.assertIsNone(sh.classify_kid_quick_item("Alani Nu Cotton Candy Energy Drink", "drinks"))
        self.assertIsNone(sh.classify_kid_quick_item("Great Value Black Beans, 15 oz", "pantry"))
        self.assertIsNone(sh.classify_kid_quick_item("Feel Good Foods Crispy Jalapeño Bites", "snacks"))
        self.assertEqual(sh.classify_kid_quick_item("Eggo Blueberry Waffles, 10 Count", "frozen"), "breakfast")
        self.assertEqual(sh.classify_kid_quick_item("Haagen Dazs White Chocolate Raspberry Truffle Ice Cream", "frozen"), "treats")
        self.assertEqual(sh.classify_kid_quick_item("Lunchables Nachos with Cheese Dip and Salsa", "meat"), "snacks")
        self.assertEqual(sh.classify_kid_quick_item("Fresh Mini Cucumbers, 16 oz", "pantry"), "fruit")
        self.assertEqual(sh.classify_kid_quick_item("Capri Sun Juice Drink Pouches", "drinks"), "drinks")

        history = {
            "crisps": {
                "name": "Great Value Freeze Dried Fruit Crisps, Variety Pack, 6 Count, 2.26 oz",
                "brand": "Great Value",
                "aisle": "snacks",
                "count": 17,
                "is_staple": True,
                "image_url": "/local/hub/assets/shopping/crisps.jpg",
                "last_used": 500,
            },
            "italian_ice": {
                "name": "Lindy’s Homemade Gluten Free Lemon Italian Ice Cups, 6 fl oz, 6 Count",
                "brand": "Lindy's",
                "aisle": "frozen",
                "count": 14,
                "is_staple": True,
                "image_url": "/local/hub/assets/shopping/ice.jpg",
                "last_used": 450,
            },
            "blueberries": {
                "name": "Fresh Blueberries, 18 oz. Container",
                "brand": "Fresh Produce",
                "aisle": "produce",
                "count": 13,
                "is_staple": True,
                "image_url": "/local/hub/assets/shopping/blue.jpg",
                "last_used": 400,
            },
            "waffles": {
                "name": "Eggo Blueberry Waffles, Breakfast Food, 12.3 oz, 10 Count (Frozen)",
                "brand": "Eggo",
                "aisle": "frozen",
                "count": 5,
                "is_staple": True,
                "image_url": "/local/hub/assets/shopping/waffles.jpg",
                "last_used": 350,
            },
            "country_time": {
                "name": "Country Time Ready to Drink Flavored Drink, 10 Pouches, for School Lunches",
                "brand": "Country Time",
                "aisle": "drinks",
                "count": 5,
                "is_staple": True,
                "image_url": "/local/hub/assets/shopping/ct.jpg",
                "last_used": 300,
            },
            "coffee": {
                "name": "International Delight Iced Coffee, 64 fl oz",
                "brand": "International Delight",
                "aisle": "drinks",
                "count": 20,
                "is_staple": True,
            },
            "bleach": {
                "name": "Clorox Bleach",
                "aisle": "household",
                "count": 15,
                "is_staple": True,
            },
            "goldfish_dup_no_img": {
                "name": "Blueberries",
                "aisle": "produce",
                "count": 3,
                "is_staple": False,
            },
            "special_kid_item": {
                "name": "Special Star Pretzel Bites",
                "aisle": "pantry",
                "count": 1,
                "is_staple": False,
            },
        }
        picks = sh.build_kid_quick_picks(
            history,
            kids_requests=[{"name": "Special Star Pretzel Bites", "status": "approved"}],
            max_items=10,
        )
        labels = [p["label"] for p in picks]
        self.assertEqual(labels[0], "Freeze Dried Fruit Crisps")
        self.assertIn("Lemon Italian Ice Cups", labels)
        self.assertIn("Blueberries", labels)
        self.assertIn("Eggo Blueberry Waffles", labels)
        self.assertIn("Country Time Pouches", labels)
        self.assertIn("Special Star Pretzel Bites", labels)
        # Deduplicates duplicate "Blueberries" label preferring the image-backed catalog entry
        self.assertEqual(labels.count("Blueberries"), 1)
        # Excludes coffee and household items
        self.assertFalse(any("Coffee" in lbl or "Bleach" in lbl for lbl in labels))

        # Cover long-title filler stripping, ellipsis truncation, comma collapse, and emoji fallbacks
        self.assertEqual(
            sh.format_kid_quick_label("Organic Super Crunchy Cinnamon Apple Straws"),
            "Super Crunchy Cinnamon Apple…",
        )
        self.assertEqual(
            sh.format_kid_quick_label("Snack, , Bites, Gluten Free"),
            "Snack, Bites",
        )
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Snack", "snacks"), "🥨")
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Berry", "fruit"), "🍓")
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Sweet", "treats"), "🍨")
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Morning", "breakfast"), "🥞")
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Sip", "drinks"), "🧃")
        self.assertEqual(sh.pick_kid_quick_emoji("Mystery Thing", "other"), "✨")

        # Cover empty name, aisle="snacks" fallback, malformed rows, boosted pantry item, and balanced max_items cap
        self.assertIsNone(sh.classify_kid_quick_item("", "snacks"))
        self.assertEqual(sh.classify_kid_quick_item("Mystery Crunchers", "snacks"), "snacks")
        many_history = dict(history)
        many_history["bad_row"] = "not-a-dict"
        many_history["empty_name"] = {"name": "   ", "aisle": "snacks"}
        many_history["boosted_pantry"] = {"name": "Cinnamon Bear Squares", "aisle": "pantry", "count": 2}
        many_history["only_symbols"] = {"name": "®™", "aisle": "snacks"}
        for idx, (nm, aisle) in enumerate([
            ("Goldfish Cheddar Crackers", "snacks"),
            ("Popcorn Sea Salt", "snacks"),
            ("Pretzel Sticks", "snacks"),
            ("Animal Crackers", "snacks"),
            ("Strawberries Fresh", "produce"),
            ("Bananas Organic", "produce"),
            ("Green Grapes", "produce"),
            ("Honeycrisp Apples", "produce"),
            ("Oreo Chocolate Cookies", "snacks"),
            ("Vanilla Ice Cream Cups", "frozen"),
            ("Chocolate Pudding Cups", "dairy"),
            ("Fudge Popsicles", "frozen"),
            ("Mini Pancakes Frozen", "frozen"),
            ("Frosted Flakes Cereal", "pantry"),
            ("Gogurt Strawberry Yogurt", "dairy"),
            ("Apple Juice Boxes", "drinks"),
            ("Chocolate Milk Cartons", "dairy"),
            ("Gatorade Fruit Punch", "drinks"),
        ]):
            many_history[f"extra_{idx}"] = {
                "name": nm,
                "aisle": aisle,
                "count": 20 - idx,
                "is_staple": idx % 2 == 0,
                "image_url": f"/local/hub/assets/shopping/e{idx}.jpg",
                "last_used": 1000 - idx,
            }
        capped = sh.build_kid_quick_picks(
            many_history,
            kids_requests=["not-a-dict", {"name": "Cinnamon Bear Squares", "status": "approved"}],
            max_items=8,
        )
        self.assertEqual(len(capped), 8)
        self.assertGreaterEqual(len({p["category"] for p in capped}), 3)
        capped_small = sh.build_kid_quick_picks(many_history, max_items=4)
        self.assertEqual(len(capped_small), 4)


if __name__ == "__main__":
    unittest.main()
