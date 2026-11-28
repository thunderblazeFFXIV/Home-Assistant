"""Unit tests for pure recipe classification, search, sitemap, and Walmart alignment helpers in home_hub.helpers.meals_helpers.

Covers URL/domain and ISO-8601 duration parsing, XML sitemap discovery, kitchen
tool/protein/course/diet classification, faceted recipe search, Walmart product
matching guardrails and staples fallback, non-recipe how-to exclusions, salt &
pepper line splitting, Mealie-first enrichment and on-hand tool filtering, and
bundled WPRM multi-recipe HTML extraction.
"""

from __future__ import annotations

import unittest

from home_hub.helpers import meals_helpers as mh


class TestMealsHelpers(unittest.TestCase):
    # --- URL, Duration & Sitemap Parsers ---

    def test_url_and_domain_helpers(self) -> None:
        self.assertEqual(
            mh.normalize_source_url("https://www.Downshiftology.com/recipes/One-Pan-Chicken/?utm=1#top"),
            "downshiftology.com/recipes/one-pan-chicken",
        )
        self.assertEqual(mh.normalize_source_url("ftp://bad.example/x"), "")
        self.assertEqual(mh.normalize_source_url(""), "")

        self.assertEqual(mh.extract_source_domain("https://downshiftology.com/recipes/a/"), ("downshiftology.com", "Downshiftology"))
        self.assertEqual(mh.extract_source_domain("https://www.my-cool-blog.org/r"), ("my-cool-blog.org", "My Cool Blog"))
        self.assertEqual(mh.extract_source_domain("invalid"), ("", ""))

    def test_duration_parsers_and_formatting(self) -> None:
        self.assertEqual(mh.parse_duration_minutes("PT45M"), 45)
        self.assertEqual(mh.parse_duration_minutes("PT1H15M"), 75)
        self.assertEqual(mh.parse_duration_minutes("P1DT2H30S"), 1561)
        self.assertEqual(mh.parse_duration_minutes("1 hr 20 mins"), 80)
        self.assertEqual(mh.parse_duration_minutes("35"), 35)
        self.assertEqual(mh.parse_duration_minutes(25.4), 25)
        self.assertIsNone(mh.parse_duration_minutes(""))
        self.assertIsNone(mh.parse_duration_minutes(True))
        self.assertIsNone(mh.parse_duration_minutes("soon"))

        self.assertEqual(mh.format_minutes_label(25), "25 min")
        self.assertEqual(mh.format_minutes_label(60), "1h")
        self.assertEqual(mh.format_minutes_label(95), "1h 35m")
        self.assertEqual(mh.format_minutes_label(0), "")

    def test_sitemap_xml_parsing_and_child_selection(self) -> None:
        urlset_xml = """<?xml version="1.0" encoding="UTF-8"?>
        <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url><loc>https://downshiftology.com/recipes/</loc></url>
          <url><loc>https://downshiftology.com/recipes/chicken-soup/</loc></url>
          <url><loc>https://downshiftology.com/recipes/chicken-soup</loc></url>
          <url><loc>https://downshiftology.com/category/dinner/</loc></url>
          <url><loc>https://downshiftology.com/recipes/photo.jpg</loc></url>
          <url><loc>https://downshiftology.com/recipes/apple-crisp/</loc></url>
        </urlset>"""
        kind, urls = mh.parse_sitemap_xml(urlset_xml)
        self.assertEqual(kind, "urlset")
        self.assertEqual(
            urls,
            [
                "https://downshiftology.com/recipes/chicken-soup/",
                "https://downshiftology.com/recipes/apple-crisp/",
            ],
        )

        idx_xml = """<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <sitemap><loc>https://downshiftology.com/post-sitemap.xml</loc></sitemap>
          <sitemap><loc>https://downshiftology.com/recipes-sitemap.xml</loc></sitemap>
          <sitemap><loc>https://downshiftology.com/author-sitemap.xml</loc></sitemap>
        </sitemapindex>"""
        kind2, s_urls = mh.parse_sitemap_xml(idx_xml)
        self.assertEqual(kind2, "index")
        self.assertEqual(mh.choose_recipe_child_sitemaps(s_urls), ["https://downshiftology.com/recipes-sitemap.xml"])
        self.assertEqual(mh.choose_recipe_child_sitemaps(["https://a.com/post-sitemap.xml"]), ["https://a.com/post-sitemap.xml"])

        # Malformed XML falls back to regex
        bad_xml = "<urlset><url><loc>https://example.com/recipes/tacos/</loc><broken>"
        kind3, b_urls = mh.parse_sitemap_xml(bad_xml)
        self.assertEqual(kind3, "urlset")
        self.assertEqual(b_urls, ["https://example.com/recipes/tacos/"])

    # --- Classification, Indexing & Faceted Filtering ---

    def test_tool_protein_course_and_diet_detection(self) -> None:
        tools = mh.detect_kitchen_tools(
            "Preheat oven to 400 F. Sear in a large skillet, then pulse sauce in a food processor or blender.",
            has_instructions=True,
        )
        self.assertIn("oven", tools)
        self.assertIn("stovetop", tools)
        self.assertIn("food_processor", tools)
        self.assertIn("blender", tools)
        self.assertNotIn("no_cook", tools)

        # Microwave, air fryer, instant pot, slow cooker, grill, mixer
        more_tools = mh.detect_kitchen_tools(
            "Use microwave-safe bowl, air fryer basket, instant pot pressure cooker, slow cooker, outdoor grill, and stand mixer.",
            has_instructions=True,
        )
        for tid in ("microwave", "air_fryer", "instant_pot", "slow_cooker", "grill", "mixer"):
            self.assertIn(tid, more_tools)

        # No-cook smoothie with blender only
        no_cook_tools = mh.detect_kitchen_tools(
            "Add berries and almond milk to a high-speed blender and blend until smooth.",
            has_instructions=True,
        )
        self.assertEqual(no_cook_tools, ["blender", "no_cook"])

        # Broth/stock must NOT trigger false meat classification
        veggie_prots = mh.detect_proteins(
            "Creamy Vegetable Soup",
            ingredients_text="4 cups chicken broth, 2 carrots, 1 tbsp fish sauce, 1 eggplant",
            has_ingredients=True,
        )
        self.assertEqual(veggie_prots, ["meatless"])

        # Actual meats
        self.assertIn("chicken", mh.detect_proteins("One Pan Chicken", ingredients_text="5 chicken thighs"))
        self.assertIn("beef", mh.detect_proteins("Chili", ingredients_text="1 lb ground beef"))
        self.assertIn("pork", mh.detect_proteins("Stuffed Squash", ingredients_text="1 lb Italian sausage, 4 strips bacon"))
        self.assertIn("seafood", mh.detect_proteins("Garlic Salmon", ingredients_text="4 salmon fillets"))
        self.assertIn("eggs", mh.detect_proteins("Spinach Frittata", ingredients_text="8 large eggs"))

        # Courses & Diets (downshiftology auto gluten_free!)
        self.assertIn("soup", mh.detect_courses("Best Cabbage Roll Soup"))
        self.assertIn("dessert", mh.detect_courses("Best Apple Crisp"))
        self.assertIn("dinner", mh.detect_courses("Herb Rubbed Cutlets", proteins=["chicken"], ingredients_count=5))
        # Condiments, marinades, seasonings, compound butter, crisps, coleslaws, sides & breakfasts must NOT be tagged dinner
        self.assertNotIn("dinner", mh.detect_courses("Teriyaki Chicken Marinade", proteins=["chicken"], ingredients_count=6))
        self.assertIn("sauce", mh.detect_courses("Teriyaki Chicken Marinade", proteins=["chicken"], ingredients_count=6))
        self.assertNotIn("dinner", mh.detect_courses("Fajita Seasoning", ingredients_count=7))
        self.assertNotIn("dinner", mh.detect_courses("Herb Compound Butter", ingredients_count=5))
        self.assertNotIn("dinner", mh.detect_courses("Parmesan Crisps", ingredients_count=2))
        self.assertNotIn("dessert", mh.detect_courses("Parmesan Crisps", ingredients_count=2))
        self.assertNotIn("dinner", mh.detect_courses("Cilantro Lime Bacon Coleslaw", proteins=["pork"], ingredients_count=7))
        self.assertNotIn("dinner", mh.detect_courses("Balsamic Bacon Brussels Sprouts", proteins=["pork"], ingredients_count=5))
        self.assertNotIn("dinner", mh.detect_courses("Easy Breakfast Tacos", proteins=["pork", "eggs"], ingredients_count=6))
        self.assertIn("breakfast", mh.detect_courses("Easy Breakfast Tacos", proteins=["pork", "eggs"], ingredients_count=6))
        # Main dish that includes a sauce ("with ...") stays dinner
        self.assertIn("dinner", mh.detect_courses("Turkey Meatballs with Maple Mustard Sauce", proteins=["turkey"], ingredients_count=9))
        diets = mh.detect_diets(
            "Dairy-Free One-Pan Paleo Skillet",
            org_url="https://downshiftology.com/recipes/skillet/",
        )
        self.assertIn("gluten_free", diets)
        self.assertIn("dairy_free", diets)
        self.assertIn("paleo", diets)
        self.assertIn("one_pan", diets)

    def test_build_indexed_recipe_and_faceted_filtering(self) -> None:
        r1 = mh.build_indexed_recipe(
            {
                "id": "r1",
                "slug": "baked-chicken-rice",
                "name": "One Pan Chicken and Rice",
                "description": "Mediterranean dinner",
                "orgURL": "https://downshiftology.com/recipes/one-pan-chicken/",
                "prepTime": "15 min",
                "cookTime": "35 min",
                "recipeServings": 4,
                "image": "img.webp",
                "recipeIngredient": [{"display": "2 lbs chicken thighs"}, {"display": "1 cup jasmine rice"}],
                "recipeInstructions": [{"text": "Preheat your oven to 350 F and sear in skillet."}],
            }
        )
        r2 = mh.build_indexed_recipe(
            {
                "id": "r2",
                "slug": "berry-smoothie",
                "name": "Berry Avocado Smoothie",
                "description": "Refreshing breakfast smoothie",
                "orgURL": "https://downshiftology.com/recipes/berry-smoothie/",
                "totalTime": "PT10M",
                "recipeServings": 2,
                "recipeIngredient": [{"display": "1 avocado"}, {"display": "1 cup berries"}],
                "recipeInstructions": [{"text": "Combine in blender and blend until smooth."}],
            }
        )
        self.assertTrue(r1["has_detail"])
        self.assertEqual(r1["total_minutes"], 50)
        self.assertIn("oven", r1["tools"])
        self.assertIn("chicken", r1["proteins"])
        self.assertIn("gluten_free", r1["diets"])

        # Summary refresh preserves detail metadata from existing entry
        r1_refreshed = mh.build_indexed_recipe({"id": "r1", "slug": "baked-chicken-rice", "name": "One Pan Chicken and Rice"}, existing=r1)
        self.assertTrue(r1_refreshed["has_detail"])
        self.assertIn("oven", r1_refreshed["tools"])

        # Filter by ingredient search
        matched_ing, _ = mh.filter_and_sort_recipes([r1, r2], q="avocado")
        self.assertEqual([r["id"] for r in matched_ing], ["r2"])

        # Exclude tool ("No Oven")
        matched_no_oven, facets = mh.filter_and_sort_recipes([r1, r2], exclude_tools=["oven"])
        self.assertEqual([r["id"] for r in matched_no_oven], ["r2"])
        self.assertEqual(facets["tools"]["oven"], 1)
        self.assertEqual(facets["tools"]["blender"], 1)

        # Required tool + protein + max_minutes + favorites + sort
        matched_quick, _ = mh.filter_and_sort_recipes([r1, r2], max_minutes=20, sort="quickest")
        self.assertEqual([r["id"] for r in matched_quick], ["r2"])

        matched_fav, _ = mh.filter_and_sort_recipes([r1, r2], favorites_only=True, favorite_ids={"r1"}, sort="favorites")
        self.assertEqual([r["id"] for r in matched_fav], ["r1"])

    # --- Walmart Product Alignment & Guardrails ---

    def test_walmart_alignment_safety_guardrails_and_cart_url(self) -> None:
        history = {
            "black beans": {
                "name": "Great Value, No Salt Added, Canned Black Beans, 15 oz Can",
                "brand": "Great Value",
                "aisle": "pantry",
                "us_item_id": "39778876",
                "price": 0.82,
                "store_prices": {"walmart": {"price": 0.82}},
                "count": 5,
            },
            "ground beef": {
                "name": "73% Lean / 27% Fat Ground Beef, 1 lb Roll, Fresh",
                "brand": "Unbranded",
                "aisle": "meat",
                "us_item_id": "15136790",
                "price": 5.16,
                "count": 4,
            },
            "water softener salt": {
                "name": "Morton Clean and Protect Water Softener Salt Pellets, 40 lb",
                "brand": "Morton Salt",
                "aisle": "other",
                "us_item_id": "16674414",
                "price": 7.99,
            },
            "air wick": {
                "name": "Air Wick Plug-In Scented Oil Warmer Apple Cinnamon, 2 Piece",
                "brand": "Air Wick",
                "aisle": "household",
                "us_item_id": "16239254568",
                "price": 3.40,
            },
            "pepperoni": {
                "name": "Great Value Original Pepperoni Slices, 6 oz",
                "brand": "Great Value",
                "aisle": "dairy",
                "us_item_id": "40495518",
                "price": 2.49,
            },
            "almond milk": {
                "name": "Almond Breeze Vanilla Almond Milk, 96 FL OZ",
                "brand": "Almond Breeze",
                "aisle": "dairy",
                "us_item_id": "16777263",
                "price": 3.78,
            },
            "milk": {
                "name": "Great Value, 2% Reduced Fat Milk, Gallon",
                "brand": "Great Value",
                "aisle": "dairy",
                "us_item_id": "10450115",
                "price": 3.38,
            },
        }
        catalog = mh.build_walmart_catalog_index(history)
        # Non-food items (water softener salt, air wick) are filtered out
        uids = {c["us_item_id"] for c in catalog}
        self.assertIn("39778876", uids)
        self.assertNotIn("16674414", uids)
        self.assertNotIn("16239254568", uids)

        # Guardrails: "salt" must NOT match "No Salt Added Black Beans"; "black pepper" must NOT match pepperoni
        self.assertIsNone(mh.match_ingredient_to_walmart("1 tsp kosher salt", catalog))
        self.assertIsNone(mh.match_ingredient_to_walmart("1/2 tsp freshly ground black pepper", catalog))
        # Tap water is skipped
        self.assertIsNone(mh.match_ingredient_to_walmart("2 cups cold water", catalog))

        # Exact food matches & conflict guardrails (plain milk matches 2% milk, not almond milk)
        m_beans = mh.match_ingredient_to_walmart("2 cans black beans, rinsed and drained", catalog)
        self.assertIsNotNone(m_beans)
        self.assertEqual(m_beans["us_item_id"], "39778876")

        m_beef = mh.match_ingredient_to_walmart("2 lbs ground beef", catalog)
        self.assertIsNotNone(m_beef)
        self.assertEqual(m_beef["us_item_id"], "15136790")

        m_milk = mh.match_ingredient_to_walmart("1 cup milk", catalog)
        self.assertIsNotNone(m_milk)
        self.assertEqual(m_milk["us_item_id"], "10450115")

        # Manual override wins with pinned source
        m_ov = mh.match_ingredient_to_walmart(
            "kosher salt",
            catalog,
            overrides={"kosher salt": {"us_item_id": "10318920", "name": "Morton Kosher Salt", "price": 2.98}},
        )
        self.assertEqual(m_ov["match_source"], "pinned")
        self.assertEqual(m_ov["us_item_id"], "10318920")

        # Align list + purchase qty estimator + cart URL
        enriched, summary = mh.align_ingredients_to_walmart(
            [
                {"name": "ground beef", "qty": "2 lbs", "aisle": "meat"},
                {"name": "black beans", "qty": "2 cans", "aisle": "pantry"},
                {"name": "water", "qty": "1 cup", "aisle": "drinks"},
                {"name": "saffron threads", "qty": "1 pinch", "aisle": "pantry"},
            ],
            catalog,
        )
        self.assertEqual(summary["matched"], 2)
        self.assertEqual(summary["unmatched"], 1)
        self.assertEqual(summary["skipped"], 1)
        self.assertEqual(enriched[0]["walmart_qty"], 2)
        self.assertEqual(enriched[1]["walmart_qty"], 2)
        self.assertTrue(enriched[2]["skip_walmart"])

        url = mh.build_walmart_cart_url([{"us_item_id": "15136790", "qty": 2}, {"us_item_id": "39778876", "qty": 1}])
        self.assertEqual(url, "https://www.walmart.com/sc/cart/addToCart?items=15136790|2,39778876")

        m_cnt, b_cnt, pct = mh.compute_recipe_walmart_stats(["2 lbs ground beef", "1 cup water", "1 can black beans"], catalog)
        self.assertEqual((m_cnt, b_cnt, pct), (2, 2, 100))

    def test_walmart_precision_guardrails_and_staples_fallback(self) -> None:
        """Verify false-positive guardrails, household preference over staples, and staple fallback."""
        history = {
            "diced_tomatoes": {
                "name": "Great Value Diced Tomatoes in Tomato Juice, 28 oz",
                "brand": "Great Value",
                "aisle": "pantry",
                "us_item_id": "10415151",
                "price": 1.62,
            },
            "honey_bread": {
                "name": "Great Value Honey Wheat Bread, 20 oz",
                "brand": "Great Value",
                "aisle": "bakery",
                "us_item_id": "44391070",
                "price": 1.98,
            },
            "real_honey": {
                "name": "Busy Bee Classic American Honey, Popular 12 oz Squeeze Bear, 100% Honey, No Allergens",
                "brand": "Busy Bee",
                "aisle": "pantry",
                "us_item_id": "10292906",
                "price": 4.48,
            },
            "snapple": {
                "name": "Snapple Natural Lemon, Bottled Tea Drink, 64 fl oz",
                "brand": "Snapple",
                "aisle": "drinks",
                "us_item_id": "26862072",
                "price": 3.48,
            },
            "pancakes": {
                "name": "De Wafelbakkers Frozen Chocolate Chip Pancakes, 24 Count Pack",
                "brand": "De Wafelbakkers",
                "aisle": "frozen",
                "us_item_id": "23816593",
                "price": 5.98,
            },
            "veggie_straws": {
                "name": "Sensible&nbsp;Portions&nbsp;Garden&nbsp;Veggie&nbsp;Straws Made with Avocado Oil",
                "brand": "Sensible Portions",
                "aisle": "snacks",
                "us_item_id": "19029157720",
                "price": 3.98,
            },
            "canned_chicken": {
                "name": "Swanson Premium Chunk Chicken Breast with Rib Meat, 12.5 oz. (Pack of 2)",
                "brand": "Swanson",
                "aisle": "pantry",
                "us_item_id": "129054055",
                "price": 6.48,
            },
            "fresh_chicken": {
                "name": "Perdue, No Antibiotics Ever, Fresh Chicken Breast Tenderloins, 0.7-2.2 lbs. Tray",
                "brand": "Perdue",
                "aisle": "meat",
                "us_item_id": "150108762",
                "price": 5.99,
            },
            "uncrustables": {
                "name": "Smucker's Uncrustables Peanut Butter & Honey Spread Sandwiches, 10 Count, Frozen",
                "brand": "Smucker's",
                "aisle": "frozen",
                "us_item_id": "5139624129",
                "price": 9.48,
            },
            "mashed_potatoes": {
                "name": "Bob Evans Gluten-Free Sour Cream & Chives Mashed Potatoes, 24 oz Tray",
                "brand": "Bob Evans",
                "aisle": "pantry",
                "us_item_id": "10309112",
                "price": 4.98,
            },
            "russet": {
                "name": "Fresh Whole Russet Potatoes, 10 lb Bag",
                "brand": "Fresh Produce",
                "aisle": "produce",
                "us_item_id": "10449951",
                "price": 4.97,
            },
        }
        # Without staples: guardrails prevent false-positive trap matches
        cat_only = mh.build_walmart_catalog_index(history, include_staples=False)
        self.assertEqual(mh.match_ingredient_to_walmart("1 (28-oz) can diced tomatoes", cat_only)["us_item_id"], "10415151")
        self.assertEqual(mh.match_ingredient_to_walmart("2 tbsp honey", cat_only)["us_item_id"], "10292906")
        self.assertEqual(mh.match_ingredient_to_walmart("1 lb boneless skinless chicken breasts", cat_only)["us_item_id"], "150108762")
        self.assertEqual(mh.match_ingredient_to_walmart("3 large potatoes, cubed", cat_only)["us_item_id"], "10449951")
        self.assertIsNone(mh.match_ingredient_to_walmart("1 fresh lemon", cat_only))
        self.assertIsNone(mh.match_ingredient_to_walmart("1 cup chocolate chips", cat_only))
        self.assertIsNone(mh.match_ingredient_to_walmart("2 tbsp avocado oil", cat_only))
        self.assertIsNone(mh.match_ingredient_to_walmart("1/2 cup peanut butter", cat_only))
        self.assertIsNone(mh.match_ingredient_to_walmart("1/2 cup sour cream", cat_only))

        # With verified staples enabled: core pantry/produce align cleanly while respecting negative conflicts
        cat_full = mh.build_walmart_catalog_index(history, include_staples=True)
        m_garlic = mh.match_ingredient_to_walmart("4 garlic cloves, minced", cat_full)
        self.assertEqual(m_garlic["us_item_id"], "44391100")
        self.assertEqual(m_garlic["match_source"], "staple")
        self.assertEqual(mh.match_ingredient_to_walmart("2 tbsp extra-virgin olive oil", cat_full)["us_item_id"], "10315102")
        self.assertEqual(mh.match_ingredient_to_walmart("1 cup chocolate chips", cat_full)["us_item_id"], "42306176")
        self.assertEqual(mh.match_ingredient_to_walmart("1/2 cup peanut butter", cat_full)["us_item_id"], "3716446909")
        # Must NOT confuse wine with wine vinegar or fresh apple with apple cider vinegar
        self.assertIsNone(mh.match_ingredient_to_walmart("1/2 cup dry white wine", cat_full))
        self.assertIsNone(mh.match_ingredient_to_walmart("2 crisp apples, diced", cat_full))
        # Household catalog still wins over staple (e.g. Busy Bee Honey > any staple, Diced Tomatoes from history)
        m_honey = mh.match_ingredient_to_walmart("2 tbsp honey", cat_full)
        self.assertEqual(m_honey["us_item_id"], "10292906")
        self.assertEqual(m_honey["match_source"], "auto")

    # --- Ingestion Cleanup (How-To Exclusions & Line Splitting) ---

    def test_howto_exclusions_and_salt_and_pepper_splitting(self) -> None:
        # Pure how-to URLs and titles are excluded, while real dishes are preserved
        for url in (
            "https://downshiftology.com/recipes/how-to-carve-a-turkey-like-a-pro/",
            "https://downshiftology.com/recipes/how-to-spatchcock-a-chicken/",
            "https://downshiftology.com/recipes/how-to-cook-bacon-in-the-oven-easy-crispy/",
            "https://downshiftology.com/recipes/how-to-freeze-bananas-3-ways/",
            "https://downshiftology.com/recipes/easy-to-peel-hard-boiled-eggs/",
            "https://downshiftology.com/recipes/hard-boiled-eggs/",
            "https://downshiftology.com/recipes/perfect-soft-boiled-hard-boiled-eggs/",
            "https://downshiftology.com/recipes/poached-eggs/",
            "https://downshiftology.com/recipes/steamed-broccoli/",
        ):
            self.assertTrue(mh.is_non_recipe_howto_url(url), url)

        for url in (
            "https://downshiftology.com/recipes/lemon-garlic-spatchcock-chicken/",
            "https://downshiftology.com/recipes/how-to-make-an-omelette/",
            "https://downshiftology.com/recipes/how-to-make-homemade-marshmallows/",
            "https://downshiftology.com/recipes/taco-soup/",
        ):
            self.assertFalse(mh.is_non_recipe_howto_url(url), url)

        self.assertTrue(mh.is_non_recipe_howto_recipe("How to Carve a Turkey Like a Pro"))
        self.assertTrue(mh.is_non_recipe_howto_recipe("How to Steam Asparagus", ingredients_count=2))
        self.assertFalse(mh.is_non_recipe_howto_recipe("Lemon Garlic Spatchcock Chicken", ingredients_count=8))
        self.assertFalse(mh.is_non_recipe_howto_recipe("How to Make Homemade Nutella", ingredients_count=5))

        # Sitemap XML parser automatically filters out how-to guide URLs
        xml = """<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url><loc>https://downshiftology.com/recipes/how-to-carve-a-turkey-like-a-pro/</loc></url>
          <url><loc>https://downshiftology.com/recipes/taco-soup/</loc></url>
        </urlset>"""
        _, urls = mh.parse_sitemap_xml(xml)
        self.assertEqual(urls, ["https://downshiftology.com/recipes/taco-soup/"])

        # Consolidated salt and pepper splitting
        self.assertEqual(
            mh.split_salt_and_pepper_line("salt and pepper (to taste )"),
            ["salt (to taste)", "pepper (to taste)"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("kosher salt and freshly ground black pepper (to taste)"),
            ["kosher salt (to taste)", "freshly ground black pepper (to taste)"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("kosher salt and ground white pepper, to taste"),
            ["kosher salt, to taste", "ground white pepper, to taste"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("pinch of salt and pepper"),
            ["pinch of salt", "pinch of pepper"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("1 tsp kosher salt and 1/2 tsp freshly ground black pepper"),
            ["1 tsp kosher salt", "1/2 tsp freshly ground black pepper"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("1/2 tsp each salt and black pepper"),
            ["1/2 tsp salt", "1/2 tsp black pepper"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("Salt & freshly cracked black pepper"),
            ["Salt", "Freshly cracked black pepper"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("garlic powder, salt and pepper, for seasoning"),
            ["garlic powder, for seasoning", "salt, for seasoning", "pepper, for seasoning"],
        )
        self.assertEqual(
            mh.split_salt_and_pepper_line("optional: butter, salt and pepper for topping"),
            ["optional: butter for topping", "optional: salt for topping", "optional: pepper for topping"],
        )

        # False-positive guardrails (bell/chili peppers, lemon pepper, salted butter stay untouched)
        for keep in (
            "6 bell peppers (cut in half)",
            "1 tsp salt and 1/2 tsp red pepper flakes",
            "1 tsp lemon pepper seasoning",
            "1/2 cup salted butter",
            "1 tsp kosher salt",
        ):
            self.assertEqual(mh.split_salt_and_pepper_line(keep), [keep], keep)

        # Mealie recipeIngredient list splitter preserves section title on first row only
        raw_ings = [
            {"note": "2 lbs chicken thighs", "display": "2 lbs chicken thighs", "title": "Main", "referenceId": "id-1"},
            {"note": "kosher salt and ground black pepper (to taste)", "display": "kosher salt and ground black pepper (to taste)", "title": "Seasoning", "referenceId": "id-2"},
        ]
        updated, cnt = mh.split_mealie_recipe_ingredients(raw_ings)
        self.assertEqual(cnt, 1)
        self.assertEqual(len(updated), 3)
        self.assertEqual(updated[0]["display"], "2 lbs chicken thighs")
        self.assertEqual(updated[1]["display"], "kosher salt (to taste)")
        self.assertEqual(updated[1]["title"], "Seasoning")
        self.assertEqual(updated[1]["referenceId"], "id-2")
        self.assertEqual(updated[2]["display"], "ground black pepper (to taste)")
        self.assertIsNone(updated[2]["title"])
        self.assertNotEqual(updated[2]["referenceId"], "id-2")

        # Paired scraper-duplicate ingredients & instructions collapse cleanly while keeping non-adjacent section repeats
        dup_ings = [
            {"display": "2 large eggs", "note": "2 large eggs", "title": None},
            {"display": "2 large eggs", "note": "2 large eggs", "title": None},
            {"display": "1/4 cup diced yellow onion", "note": "1/4 cup diced yellow onion", "title": None},
            {"display": "1/4 cup diced yellow onion", "note": "1/4 cup diced yellow onion", "title": None},
            {"display": "1/4 cup diced yellow onion", "note": "1/4 cup diced yellow onion", "title": None},
            {"display": "1/4 cup diced yellow onion", "note": "1/4 cup diced yellow onion", "title": None},
        ]
        deduped_ings, removed_ing = mh.dedupe_paired_mealie_ingredients(dup_ings)
        self.assertEqual(removed_ing, 3)
        self.assertEqual([x["display"] for x in deduped_ings], ["2 large eggs", "1/4 cup diced yellow onion", "1/4 cup diced yellow onion"])

        dup_insts = [
            {"text": "Whisk eggs.", "title": ""},
            {"text": "Whisk eggs.", "title": ""},
            {"text": "Cook in pan.", "title": ""},
            {"text": "Cook in pan.", "title": ""},
        ]
        deduped_insts, removed_inst = mh.dedupe_paired_mealie_instructions(dup_insts)
        self.assertEqual(removed_inst, 2)
        self.assertEqual([x["text"] for x in deduped_insts], ["Whisk eggs.", "Cook in pan."])

    # --- Walmart Product HTML Parsing & Missing Ingredient Review ---

    def test_walmart_url_parser_html_metadata_and_missing_aggregation(self) -> None:
        # URL slug & ID parsing
        p1 = mh.parse_walmart_product_url("https://www.walmart.com/ip/Great-Value-Organic-Garlic-Powder-2-62-oz/10451506?athbdg=L1600")
        self.assertEqual(p1["us_item_id"], "10451506")
        self.assertEqual(p1["slug_name"], "Great Value Organic Garlic Powder 2.62 oz")

        p2 = mh.parse_walmart_product_url("https://www.walmart.com/ip/seort/39778876")
        self.assertEqual(p2["us_item_id"], "39778876")
        self.assertEqual(p2["slug_name"], "")

        p3 = mh.parse_walmart_product_url("10315102")
        self.assertEqual(p3["us_item_id"], "10315102")

        self.assertEqual(mh.parse_walmart_product_url("not-a-link")["us_item_id"], "")

        # HTML metadata extraction (JSON-LD, __NEXT_DATA__, OG fallback, and bot-challenge guard)
        ld_html = """<html><head>
          <script type="application/ld+json">{"@type":"Product","name":"Great Value Smoked Paprika, 2.5 oz","brand":{"name":"Great Value"},"image":"https://i5.walmartimages.com/p.jpg","offers":{"price":"1.48"}}</script>
        </head></html>"""
        meta = mh.extract_walmart_html_metadata(ld_html, "10451506")
        self.assertEqual(meta["name"], "Great Value Smoked Paprika, 2.5 oz")
        self.assertEqual(meta["brand"], "Great Value")
        self.assertEqual(meta["price"], 1.48)
        self.assertEqual(meta["image_url"], "https://i5.walmartimages.com/p.jpg")

        nd_html = """<html><script id="__NEXT_DATA__">{"props":{"pageProps":{"initialData":{"data":{"product":{"name":"Organic Tahini, 16 oz","brand":"Soom","imageInfo":{"thumbnailUrl":"https://i5.walmartimages.com/t.jpg"},"priceInfo":{"currentPrice":{"price":8.99}}}}}}}}</script></html>"""
        meta_nd = mh.extract_walmart_html_metadata(nd_html, "99887766")
        self.assertEqual(meta_nd["name"], "Organic Tahini, 16 oz")
        self.assertEqual(meta_nd["price"], 8.99)

        self.assertEqual(mh.extract_walmart_html_metadata("<html>Robot or human? Verify your identity</html>", "12345"), {})

        # Missing ingredient aggregation sorts most-to-least recipes missing & respects overrides/skips
        cat = mh.build_walmart_catalog_index({}, include_staples=True)
        recs = [
            {"slug": "r1", "name": "Hummus", "ingredient_lines": ["1/4 cup tahini", "1 cup water", "2 tbsp olive oil", "1 tsp zaatar"]},
            {"slug": "r2", "name": "Tahini Dressing", "ingredient_lines": ["1/2 cup tahini", "2 tbsp tahini", "1 lemon"]},
            {"slug": "r3", "name": "Tahini Cookies", "ingredient_lines": ["1/2 cup tahini", "1 tsp cardamom"]},
            {"slug": "r4", "name": "Spiced Roast", "ingredient_lines": ["1 tsp zaatar", "1 tsp cardamom"]},
        ]
        missing, summary = mh.aggregate_missing_walmart_ingredients(recs, cat)
        self.assertEqual(missing[0]["walmart_key"], "tahini")
        self.assertEqual(missing[0]["recipe_count"], 3)
        self.assertEqual([r["slug"] for r in missing[0]["sample_recipes"]], ["r1", "r2", "r3"])
        self.assertEqual({m["walmart_key"] for m in missing[1:3]}, {"cardamom", "zaatar"})
        self.assertEqual(missing[1]["recipe_count"], 2)
        self.assertEqual(summary["unique_missing"], 3)

        # Pinning an override removes it from missing aggregation immediately
        missing_after, _ = mh.aggregate_missing_walmart_ingredients(
            recs,
            cat,
            overrides={"tahini": {"us_item_id": "99887766", "name": "Soom Tahini"}},
        )
        self.assertNotIn("tahini", [m["walmart_key"] for m in missing_after])

    # --- Mealie-First Enrichment & On-Hand Tool Filtering ---

    def test_mealie_enrichment_alcohol_utensils_and_mealie_first_indexing(self) -> None:
        # Alcohol detection: cocktails yes, mocktails & cooked-wine dinner dishes no
        self.assertTrue(mh.detect_alcohol("Classic Margarita Recipe", "2 oz tequila, 1 oz lime juice"))
        self.assertTrue(mh.detect_alcohol("Aperol Spritz", "3 oz prosecco, 2 oz aperol"))
        self.assertFalse(mh.detect_alcohol("Virgin Mojito Mocktail", "mint, lime, soda"))
        self.assertFalse(mh.detect_alcohol("Chicken Piccata", "1/2 cup dry white wine, 4 chicken breasts"))

        # Full utensil & bakeware detection (including Muffin Tin & Measuring Cups/Spoons)
        tools = mh.detect_all_mealie_tools(
            "Preheat oven to 350F. Line a 12-cup muffin tin with paper liners. Whisk eggs in a large mixing bowl, fold in chopped apples.",
            "2 cups almond flour, 1 tsp baking powder, 2 apples chopped",
        )
        for expected in ("Oven", "Muffin Tin", "Baking Liners", "Whisk", "Mixing Bowl", "Measuring Cups", "Measuring Spoons", "Cutting Board", "Chef's Knife"):
            self.assertIn(expected, tools)
        self.assertNotIn("No-Cook", tools)

        # Stovetop Dutch oven + 'or' alternatives: NO false Oven, picks simpler Stockpot & Blender, no hallucinated gadgets
        leek_tools = mh.detect_all_mealie_tools(
            "Slice and chop leeks. Rinse in a colander. Heat olive oil in a large pot or Dutch oven over medium heat, sauté leeks, stir garlic. Simmer potatoes. Use an immersion blender to blend. Alternatively, blend in batches in a high-powered blender.",
            "2 tbsp olive oil, 3 leeks, 2 garlic cloves minced, 4 cups vegetable stock, 1 tsp kosher salt",
        )
        self.assertIn("Stovetop", leek_tools)
        self.assertIn("Stockpot", leek_tools)
        self.assertIn("Blender", leek_tools)
        self.assertIn("Colander", leek_tools)
        self.assertNotIn("Oven", leek_tools)
        self.assertNotIn("Dutch Oven", leek_tools)
        self.assertNotIn("Immersion Blender", leek_tools)
        self.assertNotIn("Wooden Spoon", leek_tools)
        self.assertNotIn("Garlic Press", leek_tools)
        self.assertNotIn("Ladle", leek_tools)

        # Duplicate tool canonicalization & 'or' simplification
        resolved = mh.resolve_tool_alternatives(
            ["Rubber Spatula", "Box Grater", "Casserole Dish", "Cast Iron Skillet", "Skillet", "Stand Mixer", "Hand Mixer"],
            "Sear in a cast iron skillet or large skillet.",
        )
        self.assertIn("Spatula", resolved)
        self.assertIn("Cheese Grater", resolved)
        self.assertIn("Baking Dish", resolved)
        self.assertIn("Skillet", resolved)
        self.assertIn("Hand Mixer", resolved)
        self.assertNotIn("Cast Iron Skillet", resolved)
        self.assertNotIn("Stand Mixer", resolved)

        # Deterministic enrichment plan + needs_enrichment check
        raw_un = {
            "id": "u1",
            "slug": "classic-margarita",
            "name": "Classic Margarita",
            "orgURL": "https://downshiftology.com/recipes/classic-margarita/",
            "recipeIngredient": [{"display": "2 oz tequila"}, {"display": "1 tbsp lime juice"}],
            "recipeInstructions": [{"text": "Shake in a cocktail shaker with ice."}],
            "recipeCategory": [],
            "tags": [],
            "tools": [],
        }
        self.assertTrue(mh.recipe_needs_mealie_enrichment(raw_un))
        plan = mh.build_deterministic_mealie_enrichment(raw_un)
        self.assertEqual(plan["categories"], ["Drink", "Alcohol"])
        self.assertIn("Gluten-Free", plan["tags"])
        self.assertIn("Cocktail Shaker", plan["tools"])
        self.assertIn("No-Cook", plan["tools"])

        # Mealie-first indexing trusts canonical Mealie categories, tags & tools directly without regex drift
        raw_enriched = dict(raw_un)
        raw_enriched["recipeCategory"] = [{"name": "Drink"}, {"name": "Alcohol"}]
        raw_enriched["tags"] = [{"name": "Drink"}, {"name": "Alcohol"}, {"name": "Gluten-Free"}, {"name": "Dairy-Free"}, {"name": "Meatless"}]
        raw_enriched["tools"] = [{"name": "Cocktail Shaker"}, {"name": "Measuring Spoons"}, {"name": "No-Cook"}]
        self.assertFalse(mh.recipe_needs_mealie_enrichment(raw_enriched))
        indexed = mh.build_indexed_recipe(raw_enriched)
        self.assertIn("drink", indexed["courses"])
        self.assertIn("alcohol", indexed["courses"])
        self.assertEqual(indexed["diets"], ["gluten_free", "dairy_free"])
        self.assertEqual(indexed["proteins"], ["meatless"])
        self.assertIn("no_cook", indexed["tools"])
        self.assertIn("cocktail_shaker", indexed["tools"])
        self.assertIn("measuring_spoons", indexed["tools"])
        self.assertIn("Cocktail Shaker", indexed["mealie_tools"])

        # Mealie Salad & Soup tags drive salad/soup courses directly, and dynamic taxonomies surface Mealie tools
        raw_soup = {
            "id": "u2",
            "slug": "roasted-tomato-soup",
            "name": "Roasted Tomato Soup",
            "recipeCategory": [{"name": "Lunch"}, {"name": "Dinner"}, {"name": "Holiday Favorite"}],
            "tags": [{"name": "Gluten-Free"}, {"name": "Soup"}, {"name": "Vegan"}, {"name": "Meatless"}],
            "tools": [{"name": "Oven"}, {"name": "Sheet Pan"}, {"name": "Immersion Blender"}, {"name": "Muffin Tin"}],
            "recipeIngredient": [{"display": "2 lbs tomatoes"}],
            "recipeInstructions": [{"text": "Roast and blend."}],
        }
        idx_soup = mh.build_indexed_recipe(raw_soup)
        self.assertIn("soup", idx_soup["courses"])
        self.assertIn("holiday_favorite", idx_soup["courses"])
        self.assertIn("oven", idx_soup["tools"])
        self.assertIn("blender", idx_soup["tools"])
        self.assertIn("sheet_pan", idx_soup["tools"])
        self.assertIn("muffin_tin", idx_soup["tools"])

        dyn_tax = mh.build_dynamic_mealie_taxonomies([indexed, idx_soup])
        tool_by_id = {t["id"]: t for t in dyn_tax["tools"]}
        self.assertEqual(tool_by_id["oven"]["tier"], "core")
        self.assertNotIn("instant_pot", tool_by_id)  # never emit ghost tools absent from Mealie
        self.assertEqual(tool_by_id["muffin_tin"]["tier"], "more")
        self.assertEqual(tool_by_id["muffin_tin"]["label"], "Muffin Tin")
        self.assertEqual(tool_by_id["cocktail_shaker"]["tier"], "more")
        course_ids = {c["id"] for c in dyn_tax["courses"]}
        self.assertIn("holiday_favorite", course_ids)

        # Mealie onHand / householdsWithTool extraction & on-hand recipe filtering
        raw_tools = [
            {"id": "t1", "name": "Oven", "slug": "oven", "householdsWithTool": ["family"]},
            {"id": "t2", "name": "Sheet Pan", "slug": "sheet-pan", "householdsWithTool": ["family"]},
            {"id": "t3", "name": "Immersion Blender", "slug": "immersion-blender", "householdsWithTool": ["family"]},
            {"id": "t4", "name": "Muffin Tin", "slug": "muffin-tin", "householdsWithTool": []},
            {"id": "t5", "name": "Cocktail Shaker", "slug": "cocktail-shaker", "onHand": True, "householdsWithTool": []},
            {"id": "t6", "name": "Measuring Spoons", "slug": "measuring-spoons", "householdsWithTool": ["family"]},
            {"id": "t7", "name": "No-Cook", "slug": "no-cook", "householdsWithTool": ["family"]},
        ]
        oh_ids, oh_names = mh.extract_on_hand_tool_ids(raw_tools, ["family"])
        self.assertIn("oven", oh_ids)
        self.assertIn("sheet_pan", oh_ids)
        self.assertIn("blender", oh_ids)
        self.assertIn("cocktail_shaker", oh_ids)
        self.assertNotIn("muffin_tin", oh_ids)
        self.assertIn("Oven", oh_names)

        # indexed (Cocktail Shaker, Measuring Spoons, No-Cook) is 100% on hand; idx_soup needs Muffin Tin (not on hand)
        self.assertTrue(mh.recipe_uses_only_on_hand_tools(indexed, oh_ids))
        self.assertFalse(mh.recipe_uses_only_on_hand_tools(idx_soup, oh_ids))

        dyn_oh = mh.build_dynamic_mealie_taxonomies([indexed, idx_soup], on_hand_tool_ids=oh_ids)
        oh_map = {t["id"]: t["on_hand"] for t in dyn_oh["tools"]}
        self.assertTrue(oh_map["oven"])
        self.assertTrue(oh_map["cocktail_shaker"])
        self.assertFalse(oh_map["muffin_tin"])

        oh_matched, oh_facets = mh.filter_and_sort_recipes([indexed, idx_soup], on_hand_only=True, on_hand_tool_ids=oh_ids)
        self.assertEqual([r["slug"] for r in oh_matched], ["classic-margarita"])
        self.assertEqual(oh_facets["quick"]["on_hand_tools"], 1)
        # Cross-filtered facets align with on_hand_only (idx_soup excluded -> muffin_tin=0, gluten_free=1)
        self.assertEqual(oh_facets["tools"].get("muffin_tin", 0), 0)
        self.assertEqual(oh_facets["diets"].get("gluten_free", 0), 1)
        self.assertEqual(oh_facets["courses"].get("drink", 0), 1)
        self.assertEqual(oh_facets["courses"].get("soup", 0), 0)

        top_miss = mh.compute_top_missing_on_hand_tools([indexed, idx_soup], oh_ids)
        self.assertEqual(top_miss[0]["id"], "muffin_tin")
        self.assertEqual(top_miss[0]["recipe_count"], 1)

        # Mealie timestamp normalization prevents '+00:00' (list) vs 'Z' (detail) infinite re-index loops
        self.assertEqual(
            mh.normalize_mealie_timestamp("2026-11-26T03:51:50.923349+00:00"),
            mh.normalize_mealie_timestamp("2026-11-26T03:51:50.923349Z"),
        )
        self.assertEqual(mh.normalize_mealie_timestamp("2026-11-26T03:51:50Z"), "2026-11-26T03:51:50Z")

    # --- WPRM Multi-Recipe Splitting & Edge-Case Parsers ---

    def test_extract_wprm_multi_recipes_splits_bundled_and_ignores_single_recipes(self) -> None:
        # Bundled Base + 3 Omelettes splits cleanly into 3 standalone recipes
        omelette_html = """
        <html><head><meta property="og:image" content="https://example.com/omelette.jpg"></head><body>
          <h2 class="wprm-recipe-name">How To Make An Omelette (Super Easy)</h2>
          <span class="wprm-recipe-servings">1</span>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Base Omelette Recipe</h4>
            <ul><li class="wprm-recipe-ingredient">2 large eggs</li><li class="wprm-recipe-ingredient">salt and pepper</li></ul>
          </div>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Spinach Mushroom Omelette</h4>
            <ul><li class="wprm-recipe-ingredient">1/2 cup mushrooms</li><li class="wprm-recipe-ingredient">1/2 cup spinach</li></ul>
          </div>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Western Omelette</h4>
            <ul><li class="wprm-recipe-ingredient">1/4 cup diced ham</li></ul>
          </div>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Tuscan Omelette</h4>
            <ul><li class="wprm-recipe-ingredient">1/4 cup sundried tomatoes</li></ul>
          </div>
          <div class="wprm-recipe-instruction-group">
            <ul><li class="wprm-recipe-instruction">Whisk eggs and cook in pan.</li></ul>
          </div>
        </body></html>"""
        splits = mh.extract_wprm_multi_recipes_from_html(omelette_html, page_url="https://downshiftology.com/recipes/how-to-make-an-omelette/")
        self.assertEqual(len(splits), 3)
        self.assertEqual([s["name"] for s in splits], ["Spinach Mushroom Omelette", "Western Omelette", "Tuscan Omelette"])
        self.assertIn("2 large eggs", splits[0]["ingredients"])
        self.assertIn("1/2 cup mushrooms", splits[0]["ingredients"])
        self.assertEqual(splits[0]["image_url"], "https://example.com/omelette.jpg")
        self.assertEqual(splits[0]["servings"], 1)

        # Single recipe with Sauce + Chicken sub-groups must NOT be split
        single_html = """
        <h2 class="wprm-recipe-name">Butter Chicken</h2>
        <div class="wprm-recipe-ingredient-group"><h4 class="wprm-recipe-ingredient-group-name">Chicken</h4><ul><li class="wprm-recipe-ingredient">2 lbs chicken</li></ul></div>
        <div class="wprm-recipe-ingredient-group"><h4 class="wprm-recipe-ingredient-group-name">Sauce</h4><ul><li class="wprm-recipe-ingredient">1 can tomatoes</li></ul></div>
        <div class="wprm-recipe-ingredient-group"><h4 class="wprm-recipe-ingredient-group-name">Marinade</h4><ul><li class="wprm-recipe-ingredient">1 cup yogurt</li></ul></div>
        """
        self.assertEqual(mh.extract_wprm_multi_recipes_from_html(single_html), [])

        # Reversed og:image attributes, servings container wrapper, nested spans, title "- 3 Ways" suffix, and per-variation instructions
        muffins_html = """
        <html><head><meta content="https://example.com/muffins.jpg" property="og:image"></head><body>
          <h2 class="wprm-recipe-name"><span>Easy Egg Muffins</span> - 3 Ways</h2>
          <span class="wprm-recipe-servings-container">Servings: <span class="wprm-recipe-servings">12</span></span>
          <div class="wprm-recipe-ingredient-group">
            <div class="inner">
              <h4 class="wprm-recipe-ingredient-group-name">Base</h4>
              <ul>
                <li class="wprm-recipe-ingredient"><span>6</span> <span>large eggs</span></li>
                <li class="wprm-recipe-ingredient">*Note: optional</li>
              </ul>
            </div>
          </div>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Spinach Feta</h4>
            <ul><li class="wprm-recipe-ingredient">1/2 cup spinach , chopped</li></ul>
          </div>
          <div class="wprm-recipe-ingredient-group">
            <h4 class="wprm-recipe-ingredient-group-name">Bacon Cheddar</h4>
            <ul><li class="wprm-recipe-ingredient">1/4 cup bacon</li></ul>
          </div>
          <div class="wprm-recipe-instruction-group">
            <h4 class="wprm-recipe-instruction-group-name">Base</h4>
            <ul><li class="wprm-recipe-instruction">Preheat oven to 350F.</li></ul>
          </div>
          <div class="wprm-recipe-instruction-group">
            <h4 class="wprm-recipe-instruction-group-name">Spinach Feta</h4>
            <ul><li class="wprm-recipe-instruction">Fold in spinach and feta.</li></ul>
          </div>
        </body></html>"""
        muffins = mh.extract_wprm_multi_recipes_from_html(muffins_html)
        self.assertEqual(len(muffins), 2)
        self.assertEqual(muffins[0]["name"], "Spinach Feta Egg Muffins")
        self.assertEqual(muffins[1]["name"], "Bacon Cheddar Egg Muffins")
        self.assertEqual(muffins[0]["image_url"], "https://example.com/muffins.jpg")
        self.assertEqual(muffins[0]["servings"], 12)
        self.assertIn("6 large eggs", muffins[0]["ingredients"])
        self.assertIn("1/2 cup spinach, chopped", muffins[0]["ingredients"])
        self.assertIn("Fold in spinach and feta.", muffins[0]["instructions"])

    def test_walmart_html_og_fallback_and_duration_qty_edge_cases(self) -> None:
        # OpenGraph fallback strips trailing "- Walmart.com" or "| Walmart.com" cleanly
        og_html = """<html><head>
          <script type="application/ld+json">{bad json</script>
          <meta content="Organic Smoked Paprika, 2 oz - Walmart.com" property="og:title" />
          <meta property="og:image" content="https://i5.walmartimages.com/og.jpg" />
        </head></html>"""
        meta = mh.extract_walmart_html_metadata(og_html, "123456")
        self.assertEqual(meta["name"], "Organic Smoked Paprika, 2 oz")
        self.assertEqual(meta["image_url"], "https://i5.walmartimages.com/og.jpg")

        og_pipe = """<html><meta property="og:title" content="Kosher Salt | Walmart.com"></html>"""
        self.assertEqual(mh.extract_walmart_html_metadata(og_pipe, "777")["name"], "Kosher Salt")

        # Duration parsing without redundant regex alternatives
        self.assertEqual(mh.parse_duration_minutes("2 hr 15 min"), 135)
        self.assertEqual(mh.parse_duration_minutes("2 hrs 15 mins"), 135)
        self.assertEqual(mh.parse_duration_minutes("1d 2h 3m"), 1563)

        # Quantity estimator handles decimals, spaces, no-space units, and small culinary units
        self.assertEqual(mh.estimate_walmart_purchase_qty("2.5 cans"), 3)
        self.assertEqual(mh.estimate_walmart_purchase_qty("2cans"), 2)
        self.assertEqual(mh.estimate_walmart_purchase_qty("3 tsp"), 1)
        self.assertEqual(mh.estimate_walmart_purchase_qty("2.2 lbs", "Ground Beef, 1 lb"), 3)
        self.assertEqual(mh.estimate_walmart_purchase_qty("2 lbs", "Ground Beef, 5 lb"), 1)

    def test_mealie_v3_time_seconds_indexing_and_max_minutes_filter(self) -> None:
        raw_fast = {
            "id": "t-fast",
            "slug": "quick-salmon",
            "name": "Quick Salmon",
            "totalTime": None,
            "prepTime": None,
            "performTime": None,
            "totalTimeSeconds": 1500,
            "prepTimeSeconds": 300,
            "performTimeSeconds": 1200,
            "recipeCategory": [{"name": "Dinner"}],
            "tags": [{"name": "Gluten-Free"}, {"name": "Seafood"}],
            "tools": [{"name": "Stovetop"}],
        }
        raw_slow = {
            "id": "t-slow",
            "slug": "braised-roast",
            "name": "Braised Roast",
            "totalTime": None,
            "prepTime": None,
            "performTime": None,
            "totalTimeSeconds": 7200,
            "prepTimeSeconds": 900,
            "performTimeSeconds": 6300,
            "recipeCategory": [{"name": "Dinner"}],
            "tags": [{"name": "Gluten-Free"}, {"name": "Beef"}],
            "tools": [{"name": "Oven"}],
        }
        idx_fast = mh.build_indexed_recipe(raw_fast)
        idx_slow = mh.build_indexed_recipe(raw_slow)
        self.assertEqual(idx_fast["total_minutes"], 25)
        self.assertEqual(idx_fast["totalTime"], "25 min")
        self.assertEqual(idx_fast["prepTime"], "5 min")
        self.assertEqual(idx_fast["cookTime"], "20 min")
        self.assertEqual(idx_slow["total_minutes"], 120)
        self.assertEqual(idx_slow["totalTime"], "2h")

        matched_30, _ = mh.filter_and_sort_recipes([idx_fast, idx_slow], max_minutes=30)
        self.assertEqual([r["slug"] for r in matched_30], ["quick-salmon"])


if __name__ == "__main__":
    unittest.main()
