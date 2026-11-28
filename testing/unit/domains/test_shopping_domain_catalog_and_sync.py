"""Unit tests for catalog, UPC lookup, history import, and enrichment in home_hub.shopping.

Covers external UPC lookup cascading and local history hits, add-by-UPC
quantity parsing, bulk item additions, Walmart ID/catalog sync endpoints,
JSON/CSV/AI-text purchase-history imports (with thumbnail caching and active
price sync), and Open Food Facts product enrichment.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import shopping
from unit.fixtures.ha_stubs import (
    FakeClientSession,
    FakeHomeAssistant,
    FakeResponse,
)


class TestShoppingDomainCatalogAndSync(unittest.IsolatedAsyncioTestCase):
    # --- UPC Lookup, Bulk Add & Catalog Endpoints ---

    async def test_upc_lookup_add_by_upc_bulk_add_and_catalog_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)

            # Invalid UPC rejected
            r_bad = await shopping._dispatch_shopping_cmd(hass, "lookup_upc", {"upc": "123"})
            self.assertFalse(r_bad["ok"])

            # External UPC lookup cascade via barcodes_conn
            ext_prod = {
                "source": "open_food_facts",
                "name": "Organic Whole Milk",
                "brand": "Horizon",
                "aisle": "dairy",
                "stores": ["walmart"],
                "price": 5.49,
                "price_source": "exact",
                "store_prices": {"walmart": {"price": 5.49, "source": "exact"}},
                "store_urls": {"walmart": "https://www.walmart.com/ip/123456"},
                "image_url": "/local/hub/assets/shopping/milk.jpg",
                "upc": "074236500123",
                "us_item_id": "123456",
                "department": "Food / Dairy",
                "department_path": ["Food", "Dairy"],
                "nutrient_claims": ["Organic"],
                "ingredients": "Organic Grade A Milk",
                "allergens": ["Milk"],
            }
            with patch.object(shopping.barcodes_conn, "async_lookup_external_upc", AsyncMock(return_value=ext_prod)):
                r_ext = await shopping._dispatch_shopping_cmd(hass, "lookup_upc", {"upc": "074236500123"})
                self.assertTrue(r_ext["found"])
                self.assertEqual(r_ext["product"]["name"], "Organic Whole Milk")

                # Add by pure UPC string resolves product automatically
                r_add_upc = await shopping._dispatch_shopping_cmd(hass, "add", {"name": "2x 074236500123"})
                self.assertTrue(r_add_upc["ok"])
                self.assertTrue(r_add_upc["action_result"]["upc_resolved"])
                self.assertEqual(r_add_upc["action_result"]["added"]["qty"], "2")

            # Subsequent lookup hits local history (no external call needed)
            r_hist = await shopping._dispatch_shopping_cmd(hass, "lookup_upc", {"upc": "074236500123"})
            self.assertTrue(r_hist["found"])
            self.assertEqual(r_hist["product"]["source"], "history")

            # Unknown UPC on add returns friendly error
            with patch.object(shopping.barcodes_conn, "async_lookup_external_upc", AsyncMock(return_value=None)):
                r_miss = await shopping._dispatch_shopping_cmd(hass, "add", {"name": "999999999999"})
                self.assertFalse(r_miss["ok"])
                self.assertIn("not found", r_miss["error"])

            # Bulk add (valid JSON + invalid JSON error)
            r_bulk_bad = await shopping._dispatch_shopping_cmd(hass, "bulk_add", {"items_json": "{bad"})
            self.assertFalse(r_bulk_bad["ok"])

            r_bulk = await shopping._dispatch_shopping_cmd(
                hass,
                "bulk_add",
                {
                    "items": [
                        {"name": "Sourdough Bread", "qty": "1", "aisle": "bakery", "price": 4.99, "stores": ["market32"]},
                        {"name": "Cheddar Cheese", "qty": "2", "est_price": 3.79, "suggested_stores": ["aldi"]},
                    ]
                },
            )
            self.assertEqual(r_bulk["action_result"]["added_count"], 2)

            # walmart_ids, sync_catalog, catalog filters
            r_wids = await shopping._dispatch_shopping_cmd(hass, "walmart_ids", {})
            self.assertIn("123456", r_wids["us_item_ids"])

            r_sc = await shopping._dispatch_shopping_cmd(hass, "sync_catalog", {})
            self.assertIn("123456", r_sc["walmart_ids"])
            self.assertGreater(len(r_sc["top_items"]), 0)

            r_cat = await shopping._dispatch_shopping_cmd(hass, "catalog", {"q": "milk", "priced_only": "1"})
            self.assertTrue(r_cat["ok"])
            self.assertGreaterEqual(r_cat["matched"], 1)

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

    # --- Multi-Format History Import & Product Enrichment ---

    async def test_import_history_json_csv_text_ai_and_enrich_product(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(
                config_dir=td,
                clientsession=FakeClientSession(
                    responder=lambda _m, _u, _kw: FakeResponse(status=200, raw_bytes=b"\xff\xd8" + b"0" * 1024)
                ),
            )
            # Pre-add an active item to verify active price sync during import
            add_r = await shopping._dispatch_shopping_cmd(
                hass, "add", {"name": "Great Value Pasta", "price": "2.00", "stores": ["walmart"], "us_item_id": "555111"}
            )
            active_id = add_r["action_result"]["added"]["id"]

            # 1. JSON orders payload (dry_run + commit with thumbnail download + price diff + active sync)
            wm_payload = {
                "source": "walmart",
                "orders": [
                    {
                        "items": [
                            {
                                "name": "Great Value Pasta, 16 oz, 1 Count",
                                "brand": "Great Value",
                                "price": "$1.48",
                                "count": 3,
                                "usItemId": "555111",
                                "upc": "078742000111",
                                "imageUrl": "https://i5.walmartimages.com/pasta.jpg",
                                "productUrl": "https://www.walmart.com/ip/555111",
                                "department": "Food / Pasta & Grains",
                                "ingredients": "Enriched wheat flour",
                                "allergens": ["wheat"],
                                "claims": ["Non-GMO"],
                            },
                            {
                                "name": "Great Value Pasta",
                                "price": 1.38,
                                "count": 1,
                                "usItemId": "555111",
                            },
                            {"name": "Subtotal", "price": 10.0},  # noise filtered out
                        ]
                    }
                ],
            }
            with patch.object(shopping.mealie_conn, "get_mealie_config", AsyncMock(return_value=None)):
                r_dry = await shopping._dispatch_shopping_cmd(
                    hass, "import_history", {"payload": wm_payload, "dry_run": "1"}
                )
                self.assertTrue(r_dry["ok"])
                self.assertTrue(r_dry["dry_run"])
                self.assertEqual(r_dry["summary"]["parse_mode"], "json")
                self.assertEqual(r_dry["summary"]["total_parsed"], 1)

                r_imp = await shopping._dispatch_shopping_cmd(
                    hass, "import_history", {"payload": wm_payload, "dry_run": "0", "download_thumbs": "1"}
                )
                self.assertTrue(r_imp["ok"])
                self.assertEqual(r_imp["summary"]["thumbs_cached"], 1)
                self.assertGreaterEqual(r_imp["summary"]["active_items_updated"], 1)

            # 2. CSV payload
            csv_text = (
                "name,brand,price,count,department,upc\n"
                "Honeycrisp Apples,Local,4.99,2,Produce,011122233344\n"
            )
            with patch.object(shopping.mealie_conn, "get_mealie_config", AsyncMock(return_value=None)):
                r_csv = await shopping._dispatch_shopping_cmd(
                    hass, "import_history", {"payload": csv_text, "store_id": "market32", "download_thumbs": "0"}
                )
                self.assertTrue(r_csv["ok"])
                self.assertEqual(r_csv["summary"]["parse_mode"], "csv")

            # 3. Raw pasted text -> Gemini fallback
            with (
                patch.object(
                    shopping.gemini_conn,
                    "async_gemini_generate_json",
                    AsyncMock(return_value=({"items": [{"name": "Paper Towels", "price": 12.99, "count": 2}]}, None)),
                ),
                patch.object(shopping.mealie_conn, "get_mealie_config", AsyncMock(return_value=None)),
            ):
                r_ai = await shopping._dispatch_shopping_cmd(
                    hass, "import_history", {"payload": "Bought Paper Towels $12.99 twice at Target", "store_id": "target", "download_thumbs": "0"}
                )
                self.assertTrue(r_ai["ok"])
                self.assertEqual(r_ai["summary"]["parse_mode"], "text_ai")

            # 4. enrich_product (missing params -> error; OFF miss -> error; OFF hit -> enriches active & history)
            r_e_err = await shopping._dispatch_shopping_cmd(hass, "enrich_product", {})
            self.assertFalse(r_e_err["ok"])

            with patch.object(shopping, "_lookup_open_food_facts", AsyncMock(return_value={"found": False})):
                r_e_miss = await shopping._dispatch_shopping_cmd(hass, "enrich_product", {"id": active_id})
                self.assertFalse(r_e_miss["ok"])

            off_hit = {
                "found": True,
                "source": "open_food_facts",
                "name": "Great Value Pasta",
                "brand": "Great Value",
                "qty": "16 oz",
                "upc": "078742000111",
                "department": "Pantry / Pasta",
                "department_path": ["Pantry", "Pasta"],
                "ingredients": "Durum wheat semolina",
                "allergens": ["Wheat"],
                "nutrient_claims": ["Low Fat"],
                "nutriscore_grade": "a",
                "image_url": "/local/hub/assets/shopping/off_pasta.jpg",
            }
            with patch.object(shopping, "_lookup_open_food_facts", AsyncMock(return_value=off_hit)):
                r_e_ok = await shopping._dispatch_shopping_cmd(hass, "enrich_product", {"id": active_id})
                self.assertTrue(r_e_ok["ok"])
                self.assertEqual(r_e_ok["enriched"]["nutriscore_grade"], "a")

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)


if __name__ == "__main__":
    unittest.main()
