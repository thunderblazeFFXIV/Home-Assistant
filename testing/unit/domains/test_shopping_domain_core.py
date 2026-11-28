"""Unit tests for core shopping list CRUD, trips, baskets, and kid requests in home_hub.shopping.

Covers quantity/aisle/price/schema normalization, HA todo and legacy JSON list
sync, item add/merge/update/delete, kid request approval/dismissal, trip
completion and re-add, saved basket workflows, settings/staple toggles, and
actionable mobile push notifications for parent approvals.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import shopping
from home_hub.shared import DOMAIN
from unit.fixtures.ha_stubs import (
    FakeHomeAssistant,
    FakeRequest,
    FakeServices,
    FakeState,
)


class TestShoppingDomainCore(unittest.IsolatedAsyncioTestCase):
    # --- Pure Schema & Field Normalizers ---

    def test_qty_aisle_price_and_schema_normalizers(self) -> None:
        self.assertEqual(shopping._parse_name_and_qty("2x Milk"), ("Milk", "2", 2))
        self.assertEqual(shopping._parse_name_and_qty("x3 Eggs"), ("Eggs", "3", 3))
        self.assertEqual(shopping._parse_name_and_qty("4 Apples"), ("Apples", "4", 4))
        # Percentages and package sizes are never stripped as purchase counts
        self.assertEqual(shopping._parse_name_and_qty("2% Milk"), ("2% Milk", "1", 1))
        self.assertEqual(shopping._parse_name_and_qty("8 oz Cream Cheese"), ("8 oz Cream Cheese", "1", 1))
        self.assertEqual(shopping._parse_name_and_qty("2 fl oz Vanilla"), ("2 fl oz Vanilla", "1", 1))
        self.assertEqual(shopping._extract_qty_num("12 pack"), 1)
        self.assertEqual(shopping._extract_qty_num("5"), 5)
        self.assertEqual(shopping._normalize_qty(None, 3.0), ("3", 3))
        self.assertEqual(shopping._normalize_qty(None, "4"), ("4", 4))

        # Department & aisle classification
        self.assertEqual(shopping._map_department_to_aisle("Home Improvement / Tools"), "other")
        self.assertEqual(shopping._map_department_to_aisle("Home / Kitchen"), "household")
        self.assertEqual(shopping._map_department_to_aisle("Food / Dairy & Eggs"), "dairy")
        self.assertEqual(shopping._normalize_aisle("veggies", "Carrots"), "produce")
        self.assertEqual(shopping._normalize_aisle("", "Dino Nuggets"), "frozen")

        # Price derivation prefers store match & lowest price
        sp = shopping._normalize_store_prices('{"aldi": {"price": 2.49, "source": "exact"}, "market32": 3.49}')
        self.assertEqual(shopping._derive_item_price(None, "est", sp, ["aldi"]), (2.49, "exact"))
        self.assertEqual(shopping._derive_item_price(None, "est", sp, []), (2.49, "exact"))

        # Schema normalization migrates legacy data cleanly
        norm, dirty = shopping._normalize_data({
            "settings": {"store_mode": "1", "stores": [{"name": "Test Mart", "color": "bad"}]},
            "items": [{"name": "Milk", "qty": "8 oz", "stores": ["testmart"], "price": "3.50"}],
            "kids_requests": [{"name": "Cookies", "status": "bogus", "qty": "2 boxes"}],
            "baskets": [{"name": "Weekly", "items": [{"name": "Milk", "qty": "12 oz"}]}],
            "trip_history": [{"title": "Trip 1", "items": [{"name": "Milk", "qty": "2", "price": 3.5}]}],
        })
        self.assertTrue(dirty)
        self.assertEqual(norm["items"][0]["qty"], "1")
        self.assertEqual(norm["kids_requests"][0]["status"], "pending")
        self.assertEqual(norm["trip_history"][0]["total"], 7.0)

    # --- List CRUD, Todo Sync, Trips & Baskets ---

    async def test_core_crud_todo_sync_trips_baskets_kids_staples_and_settings(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / ".storage").mkdir()

            def todo_responder(dom: str, svc: str, data: dict):
                if dom == "todo" and svc == "get_items":
                    return {
                        "todo.shopping_list": {
                            "items": [
                                {"summary": "2x Bananas", "uid": "uid_ban", "status": "needs_action"},
                                {"summary": "Whole Milk", "uid": "uid_milk", "status": "completed"},
                            ]
                        }
                    }
                return None

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[FakeState("todo.shopping_list", "2")],
            )
            hass.services = FakeServices(call_responder=todo_responder)

            with patch.object(shopping.mealie_conn, "get_mealie_config", AsyncMock(return_value=None)):
                # 1. Status imports active todo items
                st = await shopping._dispatch_shopping_cmd(hass, "status", {})
                self.assertTrue(st["ok"])
                self.assertTrue(any(it["name"] == "Bananas" and it["qty"] == "2" for it in st["items"]))

                # 2. Add new item + merge existing item + error on blank name
                r_err = await shopping._dispatch_shopping_cmd(hass, "add", {"name": ""})
                self.assertFalse(r_err["ok"])

                r_add = await shopping._dispatch_shopping_cmd(
                    hass,
                    "add",
                    {
                        "name": "3 Yogurt",
                        "brand": "Chobani",
                        "stores": "market32,aldi",
                        "price": "5.49",
                        "price_source": "exact",
                        "store_prices_json": '{"aldi": 4.99, "market32": 5.49}',
                        "store_urls_json": '{"market32": "https://shop.example/yogurt"}',
                        "department": "Dairy",
                        "ingredients": "Cultured milk, live active cultures",
                        "allergens": ["milk"],
                        "nutrient_claims": ["High Protein"],
                    },
                )
                self.assertTrue(r_add["ok"])
                yogurt_id = r_add["action_result"]["added"]["id"]
                self.assertEqual(r_add["action_result"]["added"]["qty"], "3")

                # Re-add same item merges & unchecks
                r_tog = await shopping._dispatch_shopping_cmd(hass, "toggle", {"id": yogurt_id})
                self.assertTrue(r_tog["action_result"]["item"]["checked"])
                r_merge = await shopping._dispatch_shopping_cmd(hass, "add", {"name": "Yogurt", "qty": "2", "note": "Vanilla"})
                self.assertFalse(r_merge["action_result"]["added"]["checked"])
                self.assertEqual(r_merge["action_result"]["added"]["qty"], "2")

                # 3. Update item fields & store_prices
                r_upd = await shopping._dispatch_shopping_cmd(
                    hass,
                    "update",
                    {
                        "id": yogurt_id,
                        "name": "Greek Yogurt Tub",
                        "qty": "1",
                        "aisle": "dairy",
                        "stores": ["aldi"],
                        "price": "",
                        "store_prices": {"aldi": {"price": 4.49, "source": "exact"}},
                        "checked": "1",
                        "is_staple": "1",
                        "upc": "012345678905",
                        "us_item_id": "998877",
                        "ingredients": "Milk, cream",
                    },
                )
                self.assertTrue(r_upd["ok"])
                self.assertEqual(r_upd["action_result"]["item"]["price"], 4.49)

                # 4. Kids request -> approve -> toggle -> complete trip -> readd trip -> delete trip
                r_kr = await shopping._dispatch_shopping_cmd(
                    hass, "kid_request", {"name": "Goldfish Crackers", "qty": "2", "requested_by": "Sam", "note": "Cheddar"}
                )
                req_id = r_kr["action_result"]["request"]["id"]
                r_app = await shopping._dispatch_shopping_cmd(hass, "approve_kid", {"req_id": req_id, "stores": "target", "price": "3.29"})
                self.assertEqual(r_app["action_result"]["request"]["status"], "approved")
                gf_id = r_app["action_result"]["item"]["id"]

                # Dismiss second request
                r_kr2 = await shopping._dispatch_shopping_cmd(hass, "kid_request", {"name": "Giant Candy", "requested_by": "Jordan"})
                r_dis = await shopping._dispatch_shopping_cmd(hass, "dismiss_kid", {"req_id": r_kr2["action_result"]["request"]["id"]})
                self.assertEqual(r_dis["action_result"]["status"], "dismissed")

                # Check all items at target
                r_chk = await shopping._dispatch_shopping_cmd(hass, "check_all", {"checked": "1", "store": "target"})
                self.assertGreaterEqual(r_chk["action_result"]["updated_count"], 1)

                # Complete trip (records trip_history, clears checked items, marks kid request completed)
                r_trip = await shopping._dispatch_shopping_cmd(hass, "complete_trip", {"completed_by": "Alex"})
                self.assertTrue(r_trip["ok"])
                trip_id = r_trip["action_result"]["trip"]["id"]
                self.assertGreater(r_trip["action_result"]["trip"]["item_count"], 0)

                # Save basket from trip -> load basket -> remove item -> delete basket
                r_bsk = await shopping._dispatch_shopping_cmd(
                    hass, "save_basket", {"name": "Weekend Run", "source": "trip", "trip_id": trip_id, "store": "aldi"}
                )
                self.assertTrue(r_bsk["ok"])
                bsk_id = r_bsk["action_result"]["basket"]["id"]

                r_lb = await shopping._dispatch_shopping_cmd(hass, "load_basket", {"id": bsk_id, "store": "market32"})
                self.assertGreater(r_lb["action_result"]["added_count"], 0)

                r_brm = await shopping._dispatch_shopping_cmd(hass, "basket_remove_item", {"id": bsk_id, "item_index": "0"})
                self.assertTrue(r_brm["ok"])

                r_bdel = await shopping._dispatch_shopping_cmd(hass, "delete_basket", {"id": bsk_id})
                self.assertEqual(r_bdel["action_result"]["deleted_id"], bsk_id)

                # Re-add trip (skips already-active items or merges store) & delete trip
                r_rt = await shopping._dispatch_shopping_cmd(hass, "readd_trip", {"id": trip_id, "store": "walmart"})
                self.assertTrue(r_rt["ok"])
                r_dt = await shopping._dispatch_shopping_cmd(hass, "delete_trip", {"id": trip_id})
                self.assertEqual(r_dt["action_result"]["deleted_id"], trip_id)

                # History update, staple toggle, clear_checked, delete & delete_history
                r_uh = await shopping._dispatch_shopping_cmd(
                    hass,
                    "update_history",
                    {"orig_key": "greek yogurt tub", "name": "Greek Yogurt", "price": "4.29", "stores": ["aldi"], "is_staple": "1"},
                )
                self.assertEqual(r_uh["action_result"]["key"], "greek yogurt")

                r_st = await shopping._dispatch_shopping_cmd(hass, "toggle_staple", {"name": "New Staple Item"})
                self.assertTrue(r_st["action_result"]["is_staple"])

                r_set = await shopping._dispatch_shopping_cmd(
                    hass, "update_settings", {"store_mode": "1", "auto_price": "0", "stores_json": json.dumps(shopping.DEFAULT_STORES)}
                )
                self.assertFalse(r_set["action_result"]["settings"]["auto_price"])

                # Delete with purge & delete_history
                any_item_id = r_set["items"][0]["id"]
                r_del = await shopping._dispatch_shopping_cmd(hass, "delete", {"id": any_item_id, "purge": "1"})
                self.assertTrue(r_del["action_result"]["purged"])

                r_dh = await shopping._dispatch_shopping_cmd(hass, "delete_history", {"key": "greek yogurt"})
                self.assertTrue(r_dh["action_result"]["removed_from_history"])

                r_clr = await shopping._dispatch_shopping_cmd(hass, "clear_checked", {})
                self.assertTrue(r_clr["ok"])

                r_unk = await shopping._dispatch_shopping_cmd(hass, "not_a_cmd", {})
                self.assertFalse(r_unk["ok"])

            # Legacy .shopping_list.json fallback when todo.shopping_list missing
            (Path(td) / ".shopping_list.json").write_text(
                json.dumps([{"name": "Legacy Soap", "id": "leg1", "complete": False}]),
                encoding="utf-8",
            )
            hass_leg = FakeHomeAssistant(config_dir=td)
            leg_items = await shopping._fetch_native_todo_items(hass_leg)
            self.assertEqual(leg_items[0]["summary"], "Legacy Soap")

            # Service engine registration & HTTP GET/POST handlers
            shopping._ensure_shopping_engine(hass)
            self.assertIn("shopping_scan", hass.services.async_services()[DOMAIN])
            self.assertIn("shopping_bulk_add", hass.services.async_services()[DOMAIN])
            self.assertIn("shopping_save_basket", hass.services.async_services()[DOMAIN])

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

    # --- Kid Request Push Notifications & Mobile Actions ---

    async def test_kid_request_notifies_parents_and_handles_actions(self) -> None:
        from home_hub import env_config

        with tempfile.TemporaryDirectory() as td, patch.object(
            env_config, "NOTIFY_SERVICES", ("mobile_app_parent_a", "mobile_app_parent_b")
        ):
            (Path(td) / ".storage").mkdir()
            hass = FakeHomeAssistant(config_dir=td)

            # 1. Submitting a kid request notifies configured parent mobile apps
            r_kr = await shopping._dispatch_shopping_cmd(
                hass,
                "kid_request",
                {"name": "Goldfish Crackers", "qty": "2", "requested_by": "Sam", "note": "Cheddar"},
            )
            self.assertTrue(r_kr["ok"])
            req_id = r_kr["action_result"]["request"]["id"]
            notif_res = r_kr["action_result"]["notification"]
            self.assertTrue(notif_res["sent"])
            self.assertEqual(notif_res["notify_services"], ["mobile_app_parent_a", "mobile_app_parent_b"])
            self.assertEqual(set(notif_res["sent_to"]), {"mobile_app_parent_a", "mobile_app_parent_b"})
            self.assertEqual(notif_res["errors"], [])

            notify_calls = [c for c in hass.services.calls if c[0] == "notify"]
            self.assertEqual(len(notify_calls), 2)
            for _dom, svc, payload, blocking in notify_calls:
                self.assertIn(svc, ("mobile_app_parent_a", "mobile_app_parent_b"))
                self.assertTrue(blocking)
                self.assertEqual(payload["title"], "🛒 Shopping Request from Sam")
                self.assertEqual(payload["message"], 'Sam asked for 2× Goldfish Crackers — "Cheddar"')
                self.assertEqual(payload["data"]["url"], "/dashboard-shopping")
                self.assertEqual(payload["data"]["tag"], f"shopping-kid-req-{req_id}")
                self.assertEqual(payload["data"]["actions"][0]["action"], f"SHOP_APPROVE_KID:{req_id}")
                self.assertEqual(payload["data"]["actions"][1]["action"], f"SHOP_DISMISS_KID:{req_id}")

            # 2. Second pending request includes "(2 pending)" count & handles partial notify failure gracefully
            hass.services.calls.clear()

            def flaky_notify(dom: str, svc: str, data: dict):
                if dom == "notify" and svc == "mobile_app_parent_b" and data.get("message") != "clear_notification":
                    raise RuntimeError("APNS timeout")
                return None

            hass.services._call_responder = flaky_notify
            r_kr2 = await shopping._dispatch_shopping_cmd(
                hass,
                "kid_request",
                {"name": "Strawberries", "requested_by": "Jordan"},
            )
            self.assertTrue(r_kr2["ok"])
            req_id_2 = r_kr2["action_result"]["request"]["id"]
            notif_res_2 = r_kr2["action_result"]["notification"]
            self.assertTrue(notif_res_2["sent"])
            self.assertEqual(notif_res_2["sent_to"], ["mobile_app_parent_a"])
            self.assertEqual(len(notif_res_2["errors"]), 1)
            self.assertIn("(2 pending)", notif_res_2["message"])

            # 3. notify="0" suppresses notifications cleanly
            hass.services.calls.clear()
            r_kr3 = await shopping._dispatch_shopping_cmd(
                hass,
                "kid_request",
                {"name": "Pretzels", "requested_by": "Sam", "notify": "0"},
            )
            self.assertTrue(r_kr3["ok"])
            self.assertNotIn("notification", r_kr3["action_result"])
            self.assertEqual([c for c in hass.services.calls if c[0] == "notify"], [])

            # 4. Actionable mobile_app_notification_action listener approves & dismisses and clears notifications
            hass.services._call_responder = None
            hass.services.calls.clear()
            shopping._ensure_shopping_engine(hass)
            self.assertIn("mobile_app_notification_action", hass.bus.listeners)

            # Unrelated action is ignored
            hass.bus.async_fire("mobile_app_notification_action", {"action": "WATCH_ACT_OK"})
            await asyncio.sleep(0)

            # Approve req_id via iPhone notification button
            hass.bus.async_fire("mobile_app_notification_action", {"action": f"SHOP_APPROVE_KID:{req_id}"})
            await asyncio.gather(*hass.created_tasks, return_exceptions=True)
            hass.created_tasks.clear()

            st_after_approve = await shopping._dispatch_shopping_cmd(hass, "status", {})
            req1_state = next(r for r in st_after_approve["kids_requests"] if r["id"] == req_id)
            self.assertEqual(req1_state["status"], "approved")
            self.assertTrue(any(it["name"] == "Goldfish Crackers" for it in st_after_approve["items"]))
            clear_calls = [
                (svc, data)
                for dom, svc, data, _blk in hass.services.calls
                if dom == "notify" and data.get("message") == "clear_notification"
            ]
            self.assertEqual(len(clear_calls), 2)
            self.assertTrue(all(d["data"]["tag"] == f"shopping-kid-req-{req_id}" for _, d in clear_calls))

            # Dismiss req_id_2 via iPhone notification button
            hass.services.calls.clear()
            hass.bus.async_fire("mobile_app_notification_action", {"action": f"SHOP_DISMISS_KID:{req_id_2}"})
            await asyncio.gather(*hass.created_tasks, return_exceptions=True)
            hass.created_tasks.clear()

            st_after_dismiss = await shopping._dispatch_shopping_cmd(hass, "status", {})
            req2_state = next(r for r in st_after_dismiss["kids_requests"] if r["id"] == req_id_2)
            self.assertEqual(req2_state["status"], "dismissed")
            # Payload also exposes dynamic catalog-driven kid_quick_picks & categories
            self.assertIsInstance(st_after_dismiss.get("kid_quick_picks"), list)
            self.assertTrue(len(st_after_dismiss["kid_quick_picks"]) > 0)
            self.assertEqual(len(st_after_dismiss.get("kid_quick_categories") or []), 5)
            dismiss_clears = [
                (svc, data)
                for dom, svc, data, _blk in hass.services.calls
                if dom == "notify" and data.get("message") == "clear_notification"
            ]
            self.assertEqual(len(dismiss_clears), 2)
            self.assertTrue(all(d["data"]["tag"] == f"shopping-kid-req-{req_id_2}" for _, d in dismiss_clears))


if __name__ == "__main__":
    unittest.main()
