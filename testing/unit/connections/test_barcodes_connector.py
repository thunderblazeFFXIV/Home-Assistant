"""Unit tests for home_hub.connections.barcodes."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from home_hub.connections import barcodes
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestBarcodesConnector(unittest.IsolatedAsyncioTestCase):
    """Covers local UPC thumbnail caching and multi-provider external barcode lookup cascades."""

    async def test_cache_upc_image_downloads_caches_and_reuses(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            img_bytes = b"\xff\xd8\xff" + b"0" * 600
            session = FakeClientSession(responses=[FakeResponse(status=200, raw_bytes=img_bytes)])
            hass = FakeHomeAssistant(config_dir=td, clientsession=session)

            # Empty / already local / invalid URLs
            self.assertEqual(await barcodes.cache_upc_image(hass, session, "012345678905", ""), "")
            self.assertEqual(await barcodes.cache_upc_image(hass, session, "012345678905", "/local/a.jpg"), "/local/a.jpg")
            self.assertEqual(await barcodes.cache_upc_image(hass, session, "012345678905", "ftp://bad"), "")

            # Downloads and saves to www/hub/assets/shopping/upc_<upc>.jpg
            local_url = await barcodes.cache_upc_image(hass, session, "012345678905", "https://cdn.test/item.jpg")
            self.assertEqual(local_url, "/local/hub/assets/shopping/upc_012345678905.jpg")
            self.assertTrue((Path(td) / "www/hub/assets/shopping/upc_012345678905.jpg").is_file())

            # Second call hits disk cache without HTTP
            local_url2 = await barcodes.cache_upc_image(hass, session, "012345678905", "https://cdn.test/item.jpg")
            self.assertEqual(local_url2, local_url)
            self.assertEqual(len(session.calls), 1)

            # Remote download failure falls back to remote URL
            err_sess = FakeClientSession(responses=[RuntimeError("net err")])
            fb = await barcodes.cache_upc_image(hass, err_sess, "999999999999", "https://cdn.test/fail.jpg")
            self.assertEqual(fb, "https://cdn.test/fail.jpg")

    async def test_async_lookup_open_food_facts_upc_and_search_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            off_prod = {
                "product_name_en": "Organic Oats",
                "brands": "Quaker",
                "code": "0030000010204",
                "ingredients_text_en": "Whole grain oats",
                "image_front_small_url": "https://img.off.org/oats.jpg",
            }
            img_bytes = b"\xff\xd8\xff" + b"1" * 700
            session = FakeClientSession(
                responses=[
                    FakeResponse(status=200, json_data={"status": 1, "product": off_prod}),
                    FakeResponse(status=200, raw_bytes=img_bytes),
                ]
            )
            hass = FakeHomeAssistant(config_dir=td, clientsession=session)

            # Empty input short-circuits
            empty = await barcodes.async_lookup_open_food_facts(hass)
            self.assertFalse(empty["found"])

            # Direct UPC lookup + image cache
            res = await barcodes.async_lookup_open_food_facts(hass, upc="0030000010204")
            self.assertTrue(res["found"])
            self.assertEqual(res["source"], "upc")
            self.assertEqual(res["name"], "Organic Oats")
            self.assertTrue(res["image_url"].startswith("/local/hub/assets/shopping/"))

            # Search fallback when UPC not provided
            srch_sess = FakeClientSession(
                responses=[FakeResponse(status=200, json_data={"products": [off_prod]})]
            )
            res_s = await barcodes.async_lookup_open_food_facts(
                FakeHomeAssistant(config_dir=td, clientsession=srch_sess),
                name="Organic Oats",
                download_image=False,
            )
            self.assertTrue(res_s["found"])
            self.assertEqual(res_s["source"], "search")

    async def test_async_lookup_external_upc_cascade_off_upcitemdb_and_open_products(self) -> None:
        """Verify 3-provider fallback cascade (Open Food Facts -> UPCitemdb -> Open Products Facts), surviving HTTP 429s."""
        with tempfile.TemporaryDirectory() as td:
            # Invalid barcode returns None
            self.assertIsNone(await barcodes.async_lookup_external_upc(FakeHomeAssistant(config_dir=td), "123"))

            # 1. Open Food Facts hit
            def resp_off(method: str, url: str, _kw: dict):
                if "openfoodfacts.org" in url:
                    return FakeResponse(status=200, json_data={"status": 1, "product": {"product_name": "Milk", "code": "012345678905"}})
                return FakeResponse(status=404)

            res1 = await barcodes.async_lookup_external_upc(
                FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession(responder=resp_off)),
                "012345678905",
                classify_aisle=lambda n, d, b: "dairy",
            )
            self.assertEqual(res1["source"], "open_food_facts")
            self.assertEqual(res1["aisle"], "dairy")

            # 2. OFF miss -> UPCitemdb hit
            def resp_uidb(method: str, url: str, _kw: dict):
                if "upcitemdb.com" in url:
                    return FakeResponse(
                        status=200,
                        json_data={"items": [{"title": "Paper Towels", "brand": "Bounty", "lowest_recorded_price": 12.99}]},
                    )
                return FakeResponse(status=404)

            res2 = await barcodes.async_lookup_external_upc(
                FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession(responder=resp_uidb)),
                "012345678905",
                classify_aisle=lambda n, d, b: "household",
            )
            self.assertEqual(res2["source"], "upcitemdb")
            self.assertEqual(res2["price"], 12.99)
            self.assertEqual(res2["aisle"], "household")

            # 3. OFF miss -> UPCitemdb 429 rate-limit -> Open Products Facts hit
            def resp_opf(method: str, url: str, _kw: dict):
                if "upcitemdb.com" in url:
                    return FakeResponse(status=429)
                if "openproductsfacts.org" in url:
                    return FakeResponse(status=200, json_data={"status": 1, "product": {"product_name": "Dish Soap", "code": "012345678905"}})
                return FakeResponse(status=404)

            res3 = await barcodes.async_lookup_external_upc(
                FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession(responder=resp_opf)),
                "012345678905",
            )
            self.assertEqual(res3["source"], "open_products_facts")
            self.assertEqual(res3["name"], "Dish Soap")


if __name__ == "__main__":
    unittest.main()
