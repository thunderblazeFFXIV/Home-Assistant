"""Unit tests for pure AI meal-planning helpers in home_hub.helpers.meals_planner_helpers.

Covers natural-language constraint parsing, ingredient/allergen avoidance
(including dairy-family exceptions like coconut milk), strict cookbook pool
filtering with transparent tool widening, date window construction, AI plan
validation/hydration against hallucinations, deterministic fallbacks, and
complete-meal slot guards.
"""

from __future__ import annotations

from datetime import date
import random
import unittest

from home_hub.helpers import meals_planner_helpers as mph


# --- Sample Cookbook Fixture ---


def _sample_recipes() -> list[dict]:
    """Return a diverse set of indexed recipes spanning tools, proteins, diets, and meal slots."""
    return [
        {
            "id": "r1",
            "slug": "slow-cooker-kalua-pork",
            "name": "Slow Cooker Kalua Pork",
            "description": "Tender Hawaiian pulled pork with sea salt.",
            "ingredient_lines": ["4 lbs pork butt", "1 tbsp sea salt", "1 tbsp liquid smoke"],
            "tools": ["slow_cooker"],
            "proteins": ["pork"],
            "courses": ["dinner"],
            "diets": ["gluten_free", "dairy_free", "paleo"],
            "total_minutes": 480,
            "has_detail": True,
            "image_url": "/img/1",
            "walmart_pct": 85,
        },
        {
            "id": "r2",
            "slug": "slow-cooker-garlic-chicken",
            "name": "Slow Cooker Garlic Chicken",
            "description": "Juicy chicken thighs with garlic and herbs.",
            "ingredient_lines": ["2 lbs chicken thighs", "6 garlic cloves", "1 tbsp olive oil"],
            "tools": ["slow_cooker"],
            "proteins": ["chicken"],
            "courses": ["dinner"],
            "diets": ["gluten_free", "dairy_free"],
            "total_minutes": 240,
            "has_detail": True,
            "walmart_pct": 90,
        },
        {
            "id": "r3",
            "slug": "slow-cooker-beef-barbacoa",
            "name": "Barbacoa (Slow Cooker)",
            "description": "Savory slow-cooked beef with optional stovetop sear.",
            "ingredient_lines": ["3 lbs beef chuck", "1 tbsp cumin", "2 limes"],
            "tools": ["slow_cooker", "stovetop"],
            "proteins": ["beef"],
            "courses": ["dinner"],
            "diets": ["gluten_free", "dairy_free", "paleo"],
            "total_minutes": 360,
            "has_detail": True,
            "walmart_pct": 80,
        },
        {
            "id": "r4",
            "slug": "pineapple-coconut-smoothie",
            "name": "Pineapple Coconut Smoothie",
            "description": "Refreshing tropical smoothie.",
            "ingredient_lines": ["1 cup pineapple", "1 cup coconut milk", "1 banana"],
            "tools": ["blender", "no_cook"],
            "proteins": ["meatless"],
            "courses": ["breakfast", "drink"],
            "diets": ["gluten_free", "dairy_free", "vegan"],
            "total_minutes": 5,
            "has_detail": True,
            "walmart_pct": 95,
        },
        {
            "id": "r5",
            "slug": "creamy-cheddar-broccoli-soup",
            "name": "Creamy Cheddar Broccoli Soup",
            "description": "Rich cheesy stovetop soup.",
            "ingredient_lines": ["4 cups broccoli", "2 cups cheddar cheese", "1 cup heavy cream", "2 cloves garlic"],
            "tools": ["stovetop", "blender"],
            "proteins": ["meatless"],
            "courses": ["soup", "lunch"],
            "diets": ["gluten_free"],
            "total_minutes": 30,
            "has_detail": True,
            "walmart_pct": 88,
        },
        {
            "id": "r6",
            "slug": "quick-lemon-salmon",
            "name": "Quick Lemon Herb Salmon",
            "description": "Fast baked salmon fillets with lemon and dill.",
            "ingredient_lines": ["4 salmon fillets", "1 lemon", "2 tbsp fresh dill", "1 tbsp olive oil"],
            "tools": ["oven"],
            "proteins": ["seafood"],
            "courses": ["dinner"],
            "diets": ["gluten_free", "dairy_free", "paleo"],
            "total_minutes": 20,
            "has_detail": True,
            "walmart_pct": 92,
        },
    ]


class TestMealsPlannerHelpers(unittest.TestCase):
    # --- Constraint Parsing & Strict Cookbook Filtering ---

    def test_parse_ai_plan_spec_natural_language_and_explicit_filters(self) -> None:
        spec = mph.parse_ai_plan_spec(
            "Avoid garlic, chicken. Use slow cooker only, dairy-free, under 45 min",
            scope="week",
            slots="dinner",
        )
        self.assertEqual(spec["scope"], "week")
        self.assertEqual(spec["slots"], ["dinner"])
        self.assertIn("garlic", spec["avoid_ingredients"])
        self.assertIn("chicken", spec["exclude_proteins"])
        self.assertEqual(spec["only_tools"], ["slow_cooker"])
        self.assertIn("dairy_free", spec["diets"])
        self.assertEqual(spec["max_minutes"], 45)

        spec_day = mph.parse_ai_plan_spec(
            "no oven or microwave, vegetarian, quick, use no-cook only",
            scope="day",
            avoid_ingredients="mushrooms, cilantro",
        )
        self.assertEqual(spec_day["scope"], "day")
        self.assertEqual(spec_day["slots"], ["breakfast", "lunch", "dinner"])
        self.assertIn("oven", spec_day["exclude_tools"])
        self.assertIn("microwave", spec_day["exclude_tools"])
        self.assertIn("no_cook", spec_day["only_tools"])
        self.assertIn("chicken", spec_day["exclude_proteins"])
        self.assertIn("beef", spec_day["exclude_proteins"])
        self.assertEqual(spec_day["max_minutes"], 35)
        self.assertIn("mushrooms", spec_day["avoid_ingredients"])
        self.assertIn("cilantro", spec_day["avoid_ingredients"])

    def test_recipe_avoids_ingredient_and_dairy_family(self) -> None:
        recs = {r["slug"]: r for r in _sample_recipes()}
        # Garlic blocked accurately
        self.assertFalse(mph.recipe_avoids_ingredient(recs["slow-cooker-garlic-chicken"], "garlic"))
        self.assertTrue(mph.recipe_avoids_ingredient(recs["slow-cooker-kalua-pork"], "garlic"))
        # Dairy blocks cheddar/heavy cream, but allows "coconut milk" in dairy-free smoothie!
        self.assertFalse(mph.recipe_avoids_ingredient(recs["creamy-cheddar-broccoli-soup"], "dairy"))
        self.assertTrue(mph.recipe_avoids_ingredient(recs["pineapple-coconut-smoothie"], "dairy"))

    def test_filter_recipes_hard_rules_and_only_tools_widening(self) -> None:
        recs = _sample_recipes()
        # Slow cooker only + avoid garlic & chicken -> 1 strict exclusive (Kalua Pork),
        # and if min_needed=2, widens transparently to include Barbacoa (slow_cooker + stovetop)
        # while NEVER letting Garlic Chicken through!
        spec = mph.parse_ai_plan_spec("avoid garlic, chicken. Use slow cooker only")
        strict_pool, strict_notes, _ = mph.filter_recipes_for_ai_plan(recs, spec, min_needed=1)
        self.assertEqual([r["slug"] for r in strict_pool], ["slow-cooker-kalua-pork"])
        self.assertEqual(strict_notes, [])

        wide_pool, wide_notes, summary = mph.filter_recipes_for_ai_plan(recs, spec, min_needed=3)
        self.assertEqual([r["slug"] for r in wide_pool], ["slow-cooker-kalua-pork", "slow-cooker-beef-barbacoa"])
        self.assertTrue(any("exclusive slow cooker" in n.lower() for n in wide_notes))
        self.assertEqual(summary["avoid_ingredients"], ["garlic"])
        self.assertEqual(summary["exclude_proteins"], ["chicken"])

        # Under 25 minutes + dairy-free
        spec_fast = mph.parse_ai_plan_spec("dairy-free, under 25 min")
        fast_pool, _, _ = mph.filter_recipes_for_ai_plan(recs, spec_fast)
        self.assertEqual({r["slug"] for r in fast_pool}, {"pineapple-coconut-smoothie", "quick-lemon-salmon"})

    # --- Plan Hydration, Fallbacks & Complete-Meal Guards ---

    def test_dates_shortlist_validation_fallback_and_alternatives(self) -> None:
        dates = mph.build_ai_plan_dates("2026-12-01", "week")
        self.assertEqual(len(dates), 7)
        self.assertEqual(dates[0]["date"], "2026-12-01")
        self.assertEqual(dates[-1]["date"], "2026-12-07")

        day_dates = mph.build_ai_plan_dates("bad-date", "day", today=date(2026, 11, 26))
        self.assertEqual(len(day_dates), 1)
        self.assertEqual(day_dates[0]["date"], "2026-11-26")

        recs = _sample_recipes()
        shortlist = mph.select_candidate_pool_for_prompt(
            recs,
            slots=["breakfast", "dinner"],
            num_days=2,
            favorites_first=True,
            max_candidates=4,
            rng=random.Random(7),
        )
        self.assertEqual(len(shortlist), 4)

        # Validate rejects hallucinated slug and fills from compliant pool cleanly
        two_days = mph.build_ai_plan_dates("2026-12-01", "day")
        raw_ai = [
            {
                "date": "2026-12-01",
                "meals": [
                    {"slot": "breakfast", "slug": "pineapple-coconut-smoothie", "reason": "Tropical GF start"},
                    {"slot": "dinner", "slug": "hallucinated-fake-slug", "reason": "Nope"},
                ],
            }
        ]
        hydrated = mph.validate_and_hydrate_ai_plan(
            raw_ai,
            recs,
            dates=two_days,
            slots=["breakfast", "dinner"],
            rng=random.Random(3),
        )
        self.assertEqual(len(hydrated), 1)
        self.assertEqual(hydrated[0]["meals"][0]["slug"], "pineapple-coconut-smoothie")
        self.assertEqual(hydrated[0]["meals"][0]["reason"], "Tropical GF start")
        self.assertIn(hydrated[0]["meals"][1]["slug"], {r["slug"] for r in recs})
        self.assertNotEqual(hydrated[0]["meals"][1]["slug"], "hallucinated-fake-slug")

        # Fallback & swap alternatives
        fb = mph.build_fallback_ai_meal_plan(
            recs,
            dates=dates[:3],
            slots=["dinner"],
            rng=random.Random(1),
        )
        self.assertEqual(len(fb), 3)
        used = {m["slug"] for d in fb for m in d["meals"]}
        self.assertEqual(len(used), 3)
        alts = mph.build_alternatives_by_slot(recs, slots=["dinner"], used_slugs=used)
        self.assertGreaterEqual(len(alts["dinner"]), 3)

    def test_chronological_slots_and_complete_meal_guards(self) -> None:
        # Meal slots must always be ordered chronologically (Breakfast -> Lunch -> Dinner)
        spec = mph.parse_ai_plan_spec("", scope="week", slots="dinner,lunch,breakfast")
        self.assertEqual(spec["slots"], ["breakfast", "lunch", "dinner"])

        bacon = {
            "id": "b1",
            "slug": "oven-bacon",
            "name": "Crispy Oven Bacon",
            "ingredient_lines": ["1 lb bacon"],
            "courses": ["dinner"],
            "proteins": ["pork"],
        }
        eggs = {
            "id": "b2",
            "slug": "scrambled-eggs",
            "name": "Scrambled Eggs",
            "ingredient_lines": ["4 eggs", "1 tbsp butter"],
            "courses": ["breakfast", "dinner"],
            "proteins": ["eggs"],
        }
        marinade = {
            "id": "b3",
            "slug": "teriyaki-chicken-marinade",
            "name": "Teriyaki Chicken Marinade",
            "ingredient_lines": ["1/2 cup tamari", "2 tbsp honey", "1 tbsp ginger", "1 tbsp oil"],
            "courses": ["sauce", "dinner"],
            "proteins": ["chicken"],
        }
        slaw = {
            "id": "b4",
            "slug": "bacon-coleslaw",
            "name": "Cilantro Lime Bacon Coleslaw",
            "ingredient_lines": ["1 cabbage", "4 strips bacon", "1 lime", "1/4 cup mayo"],
            "courses": ["side", "salad"],
            "proteins": ["pork"],
        }
        entree = _sample_recipes()[0]  # Slow Cooker Kalua Pork

        self.assertFalse(mph.is_complete_meal_for_slot(bacon, "dinner"))
        self.assertFalse(mph.is_complete_meal_for_slot(eggs, "dinner"))
        self.assertFalse(mph.is_complete_meal_for_slot(marinade, "dinner"))
        self.assertFalse(mph.is_complete_meal_for_slot(slaw, "dinner"))
        self.assertTrue(mph.is_complete_meal_for_slot(entree, "dinner"))

        # Planner excludes non-complete dinners from fallback & swap alternatives when real dinners exist
        pool = [bacon, eggs, marinade, slaw, entree, _sample_recipes()[5]]
        fb = mph.build_fallback_ai_meal_plan(
            pool,
            dates=mph.build_ai_plan_dates("2026-12-01", "day"),
            slots=["dinner"],
            rng=random.Random(2),
        )
        chosen_slug = fb[0]["meals"][0]["slug"]
        self.assertIn(chosen_slug, {"slow-cooker-kalua-pork", "quick-lemon-salmon"})
        alts = mph.build_alternatives_by_slot(pool, slots=["dinner"], used_slugs={chosen_slug})
        alt_slugs = {a["slug"] for a in alts["dinner"]}
        self.assertNotIn("oven-bacon", alt_slugs)
        self.assertNotIn("scrambled-eggs", alt_slugs)
        self.assertNotIn("teriyaki-chicken-marinade", alt_slugs)
        self.assertNotIn("bacon-coleslaw", alt_slugs)


if __name__ == "__main__":
    unittest.main()
