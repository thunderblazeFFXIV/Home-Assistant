---
name: mealie-governor
description: >-
  Governs the Mealie v3 recipe server and its Home Assistant integration (Meals & Recipe Book Hub,
  home_hub/meals.py, connections/mealie.py, helpers/meals_helpers.py). Enforces Mealie as the single
  source of truth for all recipes, ingredients, categories, tags, kitchen tools, and meal plans so
  Home Assistant pulls clean, drift-free data directly from Mealie. Any data, categorization, tool,
  tag, ingredient, or pulling issue MUST be fixed in Mealie and its automated ingestion/enrichment
  pipeline to prevent recurrence. Invoke with /mealie-governor or whenever working on Mealie,
  recipes, meal planning, cookbook filters, ingredients, or Meals Hub.
---

# Mealie Governor (`mealie-governor`)

This skill governs all work involving **Mealie** (Mealie v3, configured via `MEALIE_DEFAULT_HOST` in `/config/.env` or HA's `mealie` config entry) and every Home Assistant component that reads from or writes to Mealie (`backend/home_hub/connections/mealie.py`, `backend/home_hub/meals.py`, `backend/home_hub/helpers/meals_helpers.py`, `backend/home_hub/helpers/meals_planner_helpers.py`, `frontend/dashboards/unified-meals-hub.js`, and `frontend/dashboards/meals/*.js`).

For exact Mealie API endpoints, organizer taxonomies, concurrency limits, pagination rules, and verification commands, read [references/mealie-architecture.md](./references/mealie-architecture.md).

---

## 1. Prime Directive — Mealie Is the Single Source of Truth

1. **Maintain Everything in Mealie:** Mealie is the authoritative datastore for all recipe titles, descriptions, ingredients, instructions, meal plans, **Categories** (`recipeCategory`), **Tags** (`tags`), and **Tools** (`tools`).
2. **Home Assistant Is a Faithful Consumer:** Home Assistant (`meals.py` + `unified-meals-hub.js`) must pull its filter groups (**Kitchen Tools**, **Meat & Protein**, **Course & Dish Type**, **Diet**), dynamic tool/category taxonomies, and recipe details **directly from Mealie** — never maintaining a shadow taxonomy or parallel local overrides for recipe metadata.
   - *Exception:* Walmart grocery product alignment pins (`walmart_overrides` in `.storage/home_hub.meals_hub.json`) live in HA because Mealie has no Walmart SKU/cart catalog.
3. **Fix Pulling & Data Issues at the Source (No HA-Only Band-Aids):**
   - Whenever a recipe shows up under the wrong course, misses a kitchen tool, lacks a dietary/protein tag, has dirty ingredient lines, fails to import, or pulls inconsistently into HA, **fix the root cause in Mealie first**:
     1. **Remediate existing data in Mealie** (create missing organizers, patch affected recipes, or remove invalid non-recipe entries in Mealie).
     2. **Harden the automated Mealie write/enrichment pipeline** (`async_enrich_recipe_in_mealie`, `async_normalize_recipe_salt_and_pepper`, how-to guards) so every future imported or saved recipe is written cleanly into Mealie automatically.
     3. **Re-index HA from Mealie** (`cmd=reindex&full=1`) and verify HA reflects Mealie 1:1.
   - Never hide bad Mealie data with HA-side display hacks, local regex overrides on already-enriched recipes, or hardcoded filter lists that diverge from Mealie.

---

## 2. Mandatory Mealie Data Standards

Every existing and newly added Mealie recipe must conform to these standards:

| Field in Mealie | Canonical Standard | Prevention / Enforcement |
| :--- | :--- | :--- |
| **`recipeCategory` (Meant-For)** | Strictly canonical meal-role categories: `Breakfast`, `Lunch`, `Dinner`, `Side`, `Snack`, `Dessert`, `Drink`, `Alcohol`, `Sauce & Condiment`. Multi-category combinations are encouraged (e.g., `Lunch` + `Dinner`, `Drink` + `Alcohol`). | Never tag condiments, marinades, seasonings, side dishes, or single-ingredient prep guides as `Dinner`. |
| **`tags` (Diets, Proteins, Dish Types)** | **Diets:** `Gluten-Free`, `Dairy-Free`, `Paleo`, `Whole30`, `Low-Carb`, `Vegan`, `One-Pan`.<br>**Dish Types:** `Salad`, `Soup`.<br>**Proteins:** `Chicken`, `Beef`, `Pork`, `Turkey`, `Seafood`, `Lamb`, `Eggs`, `Meatless`. | Every recipe from `downshiftology.com` MUST carry `Gluten-Free` in Mealie (and `Gluten-Free` must always remain visible in HA filters). Broth/stock/fish sauce must never trigger meat tags. |
| **`tools` (Appliances, Cookware & Utensils)** | Include **both** core cooking appliances (`Oven`, `Stovetop`, `Blender`, `Food Processor`, `Slow Cooker`, `Instant Pot`, `Air Fryer`, `Microwave`, `Grill`, `Mixer`, `No-Cook`) **and** cookware/bakeware/utensils (`Measuring Spoons`, `Measuring Cups`, `Chef's Knife`, `Cutting Board`, `Mixing Bowl`, `Skillet`, `Sheet Pan`, `Muffin Tin`, `Dutch Oven`, `Whisk`, `Cocktail Shaker`, etc.). | `No-Cook` is mutually exclusive with heat appliances (`Oven`, `Stovetop`, `Slow Cooker`, `Instant Pot`, `Air Fryer`, `Microwave`, `Grill`, `Waffle Maker`). |
| **`recipeIngredient`** | One distinct ingredient per line. Consolidated salt-and-pepper lines (`"salt and pepper (to taste)"`, `"1 tsp salt and 1/2 tsp black pepper"`) MUST be split into two separate lines in Mealie. | Enforced automatically on every import/save via `split_mealie_recipe_ingredients` + `async_normalize_recipe_salt_and_pepper` (with guardrails for `bell peppers`, `red pepper flakes`, `lemon pepper`, `salted butter`). |
| **Non-Recipe How-To Guides** | Exclude pure technique/prep how-to articles (e.g., carving turkey, cooking plain bacon, freezing fruit, boiling/poaching plain eggs) from Mealie. | Blocked at sitemap parse, URL import, and `cmd=cleanup_mealie` via `is_non_recipe_howto_url` / `is_non_recipe_howto_recipe`. |

---

## 3. Sustainable Ingestion & Pull-Safety Rules

1. **Every Mealie Write Path Must Auto-Normalize & Enrich:**
   - `import_url`, `sitemap_import_start`, `save_recipe`, `cmd=cleanup_mealie`, and `cmd=enrich_mealie` must all run how-to exclusion -> salt-and-pepper splitting -> `async_enrich_recipe_in_mealie` (Gemini + deterministic utensil/diet/protein/salad/soup/alcohol merge -> `async_sync_recipe_metadata_to_mealie`).
2. **Zero-Drop HA Indexing (`meals.py`):**
   - `_sync_recipe_list_into_index` MUST always pass `existing=idx.get(rid)` into `build_indexed_recipe` so cached `ingredient_lines` and detail metadata are **never wiped to empty** during summary syncs or full re-indexes.
   - `async_sync_recipe_metadata_to_mealie` MUST copy Mealie's returned `updatedAt` / `dateUpdated` after every `PATCH`/`PUT` so HA does not enter a stale-timestamp re-index loop.
   - `build_indexed_recipe` must trust Mealie's `tools`, `recipeCategory`, and `tags` directly without re-running local regex detectors on top of enriched Mealie records, and preserve full metadata caps (`tags[:40]`, `categories[:16]`, `mealie_tools[:30]`).
3. **Mealie Server Write Safety (SQLite/PostgreSQL & Pagination):**
   - **Concurrency:** Cap bulk parallel writes to **`max_workers=2`** with retry/backoff when targeting SQLite instances (PostgreSQL + `pg_trgm` is recommended via `infra/mealie/`).
   - **Organizer Pagination:** Always paginate `/api/organizers/{kind}?page=N&perPage=500` checking **unique `seen_ids` count against `total`** (never lookup-dict size, which double-counts `name` + `slug` and causes premature termination / `HTTP 409 Conflict`).
4. **Large-Scale Classification Workflow:**
   - For bulk semantic audits or taxonomy backfills across hundreds of recipes, dump full Mealie recipes locally, shard across parallel subagents for high-accuracy semantic classification, validate & normalize outputs against canonical taxonomies, push back to Mealie at `max_workers=2`, and update the deterministic/Gemini auto-enrichment code so new recipes inherit the same rules automatically.

---

## 4. Required Verification Workflow

After any Mealie data update, ingestion fix, or Meals Hub change:

1. **Unit Tests & Coverage Gate:** Run `.\testing\run_tests.ps1` (must pass 100% with >= 80% coverage across `meals_helpers.py`, `meals_planner_helpers.py`, `connections/mealie.py`, and `meals.py`).
2. **Deploy via `ha-governor`:** Stage locally in this repo and deploy via `./deploy.ps1` or `./deploy.sh` (bumping internal `VER` + `MEALS_HUB_VER` + `versions.json` when frontend files change).
3. **Live Re-Index & Pull Verification:**
   - Trigger `action=meals_hub&cmd=reindex&full=1`.
   - Verify `cmd=walmart_missing_review` stays stable during and after indexing (never drops to `0%`, pinned overrides intact).
   - Verify `cmd=recipes` returns dynamic Mealie `taxonomies` and facet counts matching Mealie 1:1.
