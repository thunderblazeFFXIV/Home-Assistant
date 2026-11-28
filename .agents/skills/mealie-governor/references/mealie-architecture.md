# Mealie Governor — Technical Architecture & API Reference

## 1. Server & Integration Topology

- **Mealie Server:** `http://<MEALIE_HOST>:9925` (Docker `ghcr.io/mealie-recipes/mealie:latest`, Mealie v3, recommended **PostgreSQL 16 + `pg_trgm`** backend — see `infra/mealie/`).
- **Mealie AI Provider:** Optional OpenAI-compatible AI endpoint (e.g., Google Gemini `https://generativelanguage.googleapis.com/v1beta/openai/`) configured in Mealie Group AI Settings for text/ingredient parsing and image vision import.
- **Event-Driven Push Sync:** Mealie Household Event Notification (`Home Assistant Push Sync`) posts `recipeCreated`/`recipeUpdated`/`recipeDeleted`/`mealplanEntry*` events directly to HA's native webhook `POST http://<HA_HOST>:8123/api/webhook/home_hub_mealie_sync` (debounced 2s, invalidates on-hand tools cache & runs incremental re-index immediately).
- **Pre-Import Multi-Recipe Auto-Split:** `extract_wprm_multi_recipes_from_html` in `meals_helpers.py` inspects recipe HTML before Mealie import and splits bundled multi-variation cards into clean standalone Mealie recipes on day one, with `include_tags=False` so noisy blog SEO tags never re-enter Mealie.
- **Configuration & Auth:**
  - Non-secret host spec: `/config/.env` (`MEALIE_DEFAULT_HOST`) via `backend/home_hub/env_config.py` (with automatic discovery from HA's native `mealie` config entry).
  - Secret API token: HA `mealie` config entry (`api_token` in `.storage/core.config_entries`) or `/config/secrets.yaml` — never hardcoded in source or frontend files.

### Codebase Ownership Map

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| **Pure Helpers** | `backend/home_hub/helpers/meals_helpers.py` | Mealie-first `build_indexed_recipe`, dynamic `build_dynamic_mealie_taxonomies`, canonical category/tag/tool maps, `detect_all_mealie_tools`, `detect_alcohol`, `build_deterministic_mealie_enrichment`, `recipe_needs_mealie_enrichment`, `split_mealie_recipe_ingredients`, `is_non_recipe_howto_*`, XML sitemap parser, Walmart matching & missing aggregation (zero HA/`aiohttp` imports). |
| **AI Planner Helpers** | `backend/home_hub/helpers/meals_planner_helpers.py` | Natural-language constraint parser, strict cookbook filter, chronological slot ordering (`breakfast` -> `lunch` -> `dinner` -> `side` -> `snack` -> `dessert`), complete-meal guards, plan hydration & swap alternatives. |
| **Mealie Transport Connector** | `backend/home_hub/connections/mealie.py` | Mealie v3 REST client: auth discovery, `async_list_all_recipes_raw`, `async_fetch_recipes_batch`, `async_get_recipe`, `async_import_recipe_url`, `async_save_recipe`, `async_delete_recipe`, `async_patch_recipe_ingredients`, `async_normalize_recipe_salt_and_pepper`, `async_ensure_organizers`, `async_sync_recipe_metadata_to_mealie` (syncs returned `updatedAt`), mealplan CRUD, sitemap fetch. |
| **Domain Orchestrator** | `backend/home_hub/meals.py` | `/api/home_hub/status?action=meals_hub&cmd=...` + WS services (`home_hub.meals_save_recipe`, `home_hub.meals_bulk_plan`, `home_hub.meals_walmart_align_bulk`), non-destructive `_sync_recipe_list_into_index`, background detail indexer, `async_enrich_recipe_in_mealie`, `cleanup_mealie`, `enrich_mealie`, `ai_plan`, `walmart_missing_review`. |
| **Frontend Dashboard** | `frontend/dashboards/unified-meals-hub.js` + `frontend/dashboards/meals/*.js` | Recipe Book w/ dynamic Mealie tools drawer, 14-day Meal Calendar, AI Chef & Day/Week Planner, Bulk Importer, and Missing Ingredient Match Review modal w/ indexing guard. |

---

## 2. Mealie v3 REST API Patterns & Quirks

### Endpoints Used
- `GET /api/recipes?page={p}&perPage=200` — Paginated recipe summaries (check `total` / `items`).
- `GET /api/recipes/{slug}` — Full recipe payload (`recipeIngredient`, `recipeInstructions`, `recipeCategory`, `tags`, `tools`, `updatedAt`, `orgURL`).
- `PATCH /api/recipes/{slug}` — Partial update for `recipeIngredient`, `recipeCategory`, `tags`, `tools`. Returns updated recipe including new `updatedAt`.
- `POST /api/recipes/create/url` — Scrape & import recipe from URL (returns created slug).
- `DELETE /api/recipes/{slug}` — Permanently delete non-recipe how-to guides.
- `GET /api/organizers/{categories|tags|tools}?page={p}&perPage=500` — List organizers. For `tools`, Mealie returns `householdsWithTool` backing the UI's **On Hand** toggle.
- `GET /api/households/self` — Active household metadata (`id`, `slug`, `name`).
- `POST /api/organizers/{categories|tags|tools}` (`{"name": "..."}`) — Create organizer.
- `GET/POST/DELETE /api/households/mealplans` — Meal calendar CRUD.

### Critical Operational Quirks
1. **SQLite Write Locking:** On SQLite-backed Mealie v3 instances, never exceed **`max_workers=2`** for concurrent writes and include exponential backoff retry on HTTP `500`/`502`/`503`. Migrating to PostgreSQL (`infra/mealie/` or `scripts/migrate_mealie_to_postgres.sh`) eliminates SQLite lock contention.
2. **Organizer Pagination Trap:** When paginating `/api/organizers/tags?page=N&perPage=500`, stop only when `len(seen_ids) >= total` or `len(items) < perPage` (never compare `len(lookup_dict) >= total` if storing both `name` and `slug`).
3. **Timestamp Loop Prevention (`+00:00` vs `Z` Quirk):** Compare and store timestamps through `normalize_mealie_timestamp(...)` (canonical UTC `YYYY-MM-DDTHH:MM:SSZ`), and copy Mealie's returned `updatedAt`/`dateUpdated` after every `PATCH`/`PUT`.
4. **Non-Destructive Summary Sync:** Summary endpoints (`/api/recipes`) omit `recipeIngredient` and `recipeInstructions`. Always pass `existing=idx.get(rid)` into `build_indexed_recipe(raw, existing=existing)` so cached details are never wiped during summary refreshes.
5. **Concurrent Recipe Write Duplication Guard:** Serialize all HA writes to `/api/recipes/{slug}` through `_get_mealie_write_lock(hass)` with `PATCH`-only retries on 5xx (restricting `PUT` fallback strictly to HTTP 405/422).
6. **Mealie v3.31 Native Duration Fields (`*TimeSeconds`):** Read `*TimeSeconds` first via `parse_mealie_time_minutes(...)` and populate `*TimeSeconds` whenever creating/patching recipes.

---

## 3. Canonical Mealie Taxonomies

- **Categories (`recipeCategory`):** `Breakfast` · `Lunch` · `Dinner` · `Side` · `Snack` · `Dessert` · `Drink` · `Alcohol` · `Sauce & Condiment`
- **Tags (`tags`):**
  - *Diets:* `Gluten-Free`, `Dairy-Free`, `Paleo`, `Whole30`, `Low-Carb`, `Vegan`, `One-Pan`
  - *Dish Types:* `Salad`, `Soup`
  - *Proteins:* `Chicken`, `Beef`, `Pork`, `Turkey`, `Seafood`, `Lamb`, `Eggs`, `Meatless`
- **Tools (`tools`):**
  - *Core Appliances:* `Oven`, `Stovetop`, `Blender`, `Food Processor`, `Slow Cooker`, `Instant Pot`, `Air Fryer`, `Microwave`, `Grill`, `Mixer`, `No-Cook`
  - *Cookware & Utensils:* Dynamically surfaced from Mealie in the `+ More Mealie Tools` drawer.

---

## 4. Built-In Maintenance & Verification Commands

All commands run via `GET http://<HA_HOST>:8123/api/home_hub/status?action=meals_hub&cmd=...`:

- **Full non-destructive re-index from Mealie:** `cmd=reindex&full=1`
- **Clean up how-to guides & split salt/pepper lines in Mealie:** `cmd=cleanup_mealie&dry_run=1` / `cmd=cleanup_mealie`
- **Enrich unenriched recipes & push organizers to Mealie:** `cmd=enrich_mealie&limit=50`
- **Verify dynamic taxonomies & facet counts:** `cmd=recipes&per_page=1`
- **Verify Walmart match stability:** `cmd=walmart_missing_review&limit=5`
- **Backend unit test suite:** `powershell -ExecutionPolicy Bypass -File ".\testing\run_tests.ps1"`
