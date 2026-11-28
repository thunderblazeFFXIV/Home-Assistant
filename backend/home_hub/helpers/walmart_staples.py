"""Verified Walmart.com grocery staple catalog for Meal Planning alignment.

Pure, side-effect-free stdlib data module (zero Home Assistant or ``aiohttp``
imports). Supplies a curated catalog of common pantry, produce, dairy, meat,
and gluten-free baking staples so recipe ingredients can resolve to verified
Walmart.com ``us_item_id`` links (``https://www.walmart.com/ip/<slug>/<us_item_id>``).

Resolution precedence in ``meals_helpers``:
  1. User-pinned ``walmart_overrides`` (highest priority)
  2. The household's own Shopping Hub purchase history (``shopping_hub.json``)
  3. ``WALMART_GROCERY_STAPLES`` defined in this module (fallback)
"""

from __future__ import annotations

from typing import Any

# --- Curated Staple Catalog ---
# Read-only tuple of baseline grocery SKUs aligned to Walmart.com product pages.
# Entry schema (mirrors the Shopping Hub purchase-history item dict consumed by
# ``meals_helpers.build_walmart_catalog_index(..., include_staples=True)``):
#   - us_item_id (str): Verified numeric Walmart.com product ID for ``/ip/<slug>/<id>`` links.
#   - name (str): Canonical product title tokenized during recipe-ingredient similarity matching.
#   - brand (str): Brand label or generic department tag (e.g. ``"Fresh Produce"``).
#   - aisle (str): Normalized store department (``"produce"``, ``"meat"``, ``"dairy"``, ``"pantry"``).
#   - is_gf (bool): True when the referenced SKU is naturally or certified gluten-free.
# Entries are grouped below by department/pantry category for maintainability;
# consumers treat ``WALMART_GROCERY_STAPLES`` as a flat iterable.
WALMART_GROCERY_STAPLES: tuple[dict[str, Any], ...] = (
    # --- Produce & Fresh Herbs (aisle="produce") ---
    {"us_item_id": "44391100", "name": "Garlic Bulb Fresh Whole, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "51259212", "name": "Fresh Whole Yellow Onion, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "51259361", "name": "Fresh Whole Green Onion, 1 Bunch", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "17358255648", "name": "Fresh Whole Shallots, 16 oz", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "41752773", "name": "Fresh Yellow Lemons, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391064", "name": "Fresh Limes, 2 lb Bag", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44390949", "name": "Fresh Hass Avocados, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "160597260", "name": "Fresh Whole Green Cilantro Bunch", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391168", "name": "Fresh Italian Parsley Bunch", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "3107390475", "name": "Fresh Mint, 0.5 oz Clamshell", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "2623469649", "name": "Fresh Dill, 0.5 oz Clamshell", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "3456542685", "name": "Fresh Chives, 0.5 oz Clamshell", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "36240078", "name": "Marketside Organic Fresh Baby Spinach, 16 oz", "brand": "Marketside", "aisle": "produce", "is_gf": True},
    {"us_item_id": "51259411", "name": "Fresh Celery, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391005", "name": "Fresh Ginger Root", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391581", "name": "Fresh Red Bell Pepper, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391018", "name": "Fresh Jalapeno Pepper, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44390947", "name": "Fresh Zucchini, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391042", "name": "Fresh Green Cabbage, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44390964", "name": "Fresh Whole Sweet Potato", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44390944", "name": "Fresh Roma Tomato, Each", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44391605", "name": "Fresh Strawberries, 1 lb Container", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "44390957", "name": "Fresh Raspberries, 12 oz Container", "brand": "Fresh Produce", "aisle": "produce", "is_gf": True},
    {"us_item_id": "508140158", "name": "Natural Delights Pitted Medjool Dates, 8 oz", "brand": "Natural Delights", "aisle": "produce", "is_gf": True},

    # --- Meat & Seafood (aisle="meat") ---
    {"us_item_id": "51259017", "name": "Great Value Boneless Skinless Chicken Thighs, 3 lb", "brand": "Great Value", "aisle": "meat", "is_gf": True},
    {"us_item_id": "564272494", "name": "Great Value Raw Jumbo Tail-Off Shrimp, 16 oz", "brand": "Great Value", "aisle": "meat", "is_gf": True},
    {"us_item_id": "21656993", "name": "Great Value Wild Caught Pink Salmon Fillets, 2 lb", "brand": "Great Value", "aisle": "meat", "is_gf": True},

    # --- Dairy & Refrigerated (aisle="dairy") ---
    {"us_item_id": "10315054", "name": "Great Value Unsalted Sweet Cream Butter, 16 oz, 4 Sticks", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "10450339", "name": "Great Value Heavy Whipping Cream, 16 oz Carton", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "12335111", "name": "Great Value Original Sour Cream, 16 oz Tub", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "10452429", "name": "Great Value Cream Cheese Brick, 8 oz", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "10315402", "name": "Great Value Grated Parmesan Cheese, 8 oz", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "10452490", "name": "Great Value Shredded Low-Moisture Part-Skim Mozzarella Cheese, 16 oz", "brand": "Great Value", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "46400590", "name": "Athenos Traditional Crumbled Feta Cheese, 6 oz", "brand": "Athenos", "aisle": "dairy", "is_gf": True},
    {"us_item_id": "21291501", "name": "Chobani Non-Fat Plain Greek Yogurt, 5.3 oz Cup", "brand": "Chobani", "aisle": "dairy", "is_gf": True},

    # --- Salt, Spices & Dried Herbs (aisle="pantry") ---
    {"us_item_id": "10318925", "name": "Morton Kosher Salt Flakes, 3 lb", "brand": "Morton", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10849552", "name": "Morton All-Natural Fine Sea Salt, 17.6 oz", "brand": "Morton", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "44662573", "name": "Great Value Ground Black Pepper, 3 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "120416865", "name": "Great Value Paprika, 5.2 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "785841258", "name": "Great Value Smoked Paprika, 2 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "985501095", "name": "Great Value Ground Cumin, 2.5 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "676979470", "name": "Great Value Garlic Powder, 3.4 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "705601418", "name": "Great Value Onion Powder, 3.25 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "631368530", "name": "Great Value Oregano Leaves, 0.87 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "567535646", "name": "Great Value Thyme Leaves, 0.75 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "330313658", "name": "Great Value Basil Leaves, 0.8 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "349500889", "name": "Great Value Ground Cinnamon, 4.2 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "157643393", "name": "Great Value Chili Powder, 3 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "217612954", "name": "Great Value Crushed Red Pepper Flakes, 1.75 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "444055049", "name": "Great Value Cayenne Pepper, 2.25 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "637648335", "name": "Great Value Italian Seasoning, 0.95 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "226488899", "name": "Great Value Nutritional Yeast Flakes, 5 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},

    # --- Oils, Vinegars, Condiments & Sauces (aisle="pantry") ---
    {"us_item_id": "10315102", "name": "Great Value Extra Virgin Olive Oil, 17 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "535864229", "name": "Great Value Refined Avocado Oil, 25.5 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "146408163", "name": "Great Value Organic Unrefined Virgin Coconut Oil, 14 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10451695", "name": "Imperial Dragon 100% Pure Sesame Oil, 5 fl oz", "brand": "Imperial Dragon", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10801675", "name": "Grey Poupon Dijon Mustard, 10 oz", "brand": "Grey Poupon", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "12166718", "name": "Hellmann's Real Mayonnaise, 48 oz Jar", "brand": "Hellmann's", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "32590745", "name": "Bragg Organic Apple Cider Vinegar, 32 fl oz", "brand": "Bragg", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "184022143", "name": "Great Value Balsamic Vinegar of Modena, 16.9 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "524659395", "name": "Great Value White Wine Vinegar, 12.7 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "25896030", "name": "Marukan Organic Rice Vinegar, 12 fl oz", "brand": "Marukan", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "344839651", "name": "Kikkoman Gluten Free Tamari Soy Sauce, 10 oz", "brand": "Kikkoman", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10308272", "name": "Lea & Perrins Worcestershire Sauce, 10 fl oz", "brand": "Lea & Perrins", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "12512024", "name": "Great Value Lemon 100% Juice, 32 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "942620427", "name": "Great Value Lime 100% Juice, 15 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},

    # --- Canned Goods, Broths, Grains & Legumes (aisle="pantry") ---
    {"us_item_id": "10449227", "name": "Swanson 100% Natural Chicken Broth, 32 oz Carton", "brand": "Swanson", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "12018528", "name": "Swanson Beef Broth, 14.5 oz Can", "brand": "Swanson", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "54258473", "name": "Great Value Vegetable Broth, 32 oz Carton, Gluten-Free", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10415519", "name": "Great Value Tomato Paste, 6 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10415506", "name": "Great Value Tomato Sauce, 29 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "1522874513", "name": "Great Value Coconut Milk, 13.5 fl oz Can", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10534041", "name": "Great Value Garbanzos Chickpeas, 15.5 oz Can", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "24538777", "name": "Great Value 100% Pure Canned Pumpkin Puree, 15 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "51258776", "name": "Great Value Organic Tri-Color Quinoa, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "545884744", "name": "Great Value Lentils, 1 lb", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10314925", "name": "Great Value Whole Grain Old Fashioned Rolled Oats, 42 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},

    # --- Gluten-Free Baking, Nuts, Seeds & Nut Butters (aisle="pantry") ---
    {"us_item_id": "350880676", "name": "Great Value Superfine Blanched Almond Flour, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "225301474", "name": "Great Value Organic Coconut Flour, 36 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10314950", "name": "Great Value Pure Vanilla Extract, 2 fl oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10315486", "name": "Great Value Baking Soda, 1 lb", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "16627955", "name": "Great Value Double Acting Baking Powder, 8.1 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "54802256", "name": "Great Value Cornstarch, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "110307843", "name": "Great Value Baking Unsweetened Cocoa Powder, 8 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "42306176", "name": "Great Value Semi-Sweet Chocolate Baking Chips, 12 oz Bag", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "494188117", "name": "Great Value Organic Coconut Sugar, 32 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10315012", "name": "Great Value Light Brown Sugar, 32 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10315162", "name": "Great Value Pure Granulated White Sugar, 4 lb", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "10315401", "name": "Great Value Shredded Coconut Flakes, 14 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "862748103", "name": "Great Value Organic Chia Seeds, 32 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "3716446909", "name": "Great Value Creamy Peanut Butter, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "45595299", "name": "Great Value Whole Cashews, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "604801898", "name": "Great Value Pecan Halves, 16 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
    {"us_item_id": "753404940", "name": "Great Value Natural Walnut Halves, 7.25 oz", "brand": "Great Value", "aisle": "pantry", "is_gf": True},
)
