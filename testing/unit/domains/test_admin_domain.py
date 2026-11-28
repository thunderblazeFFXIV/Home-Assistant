"""Unit tests for the user and access-control orchestrator in home_hub.admin.

Verifies HA user discovery (including .storage/auth fallback and person
enrichment), admin-gated policy persistence and reset, Lovelace visibility
enforcement on disk and in memory, HTTP/WebSocket command routing, and full HA
user creation/deletion with credential rollback and linked Person cleanup.
"""

from __future__ import annotations

import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from home_hub import admin
from home_hub.helpers import admin_helpers as ah
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest, FakeState


# --- Mock Lovelace Dashboard ---


class _FakeLovelaceDash:
    """In-memory Lovelace dashboard stub recording saved view configs."""
    def __init__(self, cfg: dict) -> None:
        self.cfg = cfg
        self.saved: list[dict] = []

    async def async_load(self, _force: bool = False) -> dict:
        return self.cfg

    async def async_save(self, cfg: dict) -> None:
        self.cfg = cfg
        self.saved.append(cfg)


class TestAdminDomain(unittest.IsolatedAsyncioTestCase):
    def _seed_storage_dashboards(self, st_dir: Path) -> None:
        """Write minimal Lovelace storage files for every cataloged dashboard."""
        for dash in ah.DASHBOARD_CATALOG:
            for sk in dash["storage_keys"]:
                payload = {
                    "version": 1,
                    "minor_version": 1,
                    "key": sk,
                    "data": {
                        "config": {
                            "title": dash["title"],
                            "views": [{"title": dash["title"], "path": "default_view", "cards": []}],
                        }
                    },
                }
                (st_dir / sk).write_text(json.dumps(payload), encoding="utf-8")

    # --- User Discovery & Policy Enforcement ---

    async def test_discover_users_auth_fallback_and_person_enrichment(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            (st_dir / "auth").write_text(
                json.dumps(
                    {
                        "data": {
                            "users": [
                                {"id": "u_admin", "name": "Alex", "is_owner": True, "is_active": True, "group_ids": ["system-admin"]},
                                {"id": "u_kid", "name": "Sam", "is_owner": False, "is_active": True, "group_ids": ["system-users"]},
                                {"id": "u_sys", "name": "Supervisor", "system_generated": True, "is_active": True},
                                {"id": "u_off", "name": "Old", "is_active": False},
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )

            hass = FakeHomeAssistant(config_dir=td)
            hass.auth._users = []  # trigger .storage/auth fallback
            hass.states._states["person.alex"] = FakeState(
                "person.alex",
                "home",
                {"user_id": "u_admin", "entity_picture": "/local/alex.jpg"},
            )

            users = await admin.async_discover_ha_users(hass)
            self.assertEqual([u["id"] for u in users], ["u_admin", "u_kid"])
            self.assertTrue(users[0]["is_admin"])
            self.assertEqual(users[0]["person_state"], "home")
            self.assertEqual(users[0]["entity_picture"], "/local/alex.jpg")
            self.assertFalse(users[1]["is_admin"])

            self.assertTrue(await admin.async_is_admin_user(hass, "u_admin"))
            self.assertFalse(await admin.async_is_admin_user(hass, "u_kid"))
            self.assertFalse(await admin.async_is_admin_user(hass, ""))

    async def test_save_enforce_reset_and_client_access_flow(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            self._seed_storage_dashboards(st_dir)

            hass = FakeHomeAssistant(config_dir=td)
            hass.auth._users = [
                types.SimpleNamespace(id="u_admin", name="Alex", is_admin=True, is_owner=True, is_active=True, system_generated=False),
                types.SimpleNamespace(id="u_adult", name="Taylor", is_admin=False, is_owner=False, is_active=True, system_generated=False),
                types.SimpleNamespace(id="kid_sam_0001", name="Sam", is_admin=False, is_owner=False, is_active=True, system_generated=False),
            ]
            mem_meals = _FakeLovelaceDash({"views": [{"title": "Meals", "cards": []}]})
            mem_cal = _FakeLovelaceDash({"views": [{"title": "Calendar", "visible": [{"user": "u_admin"}], "cards": []}]})
            hass.data["lovelace"] = types.SimpleNamespace(
                dashboards={"dashboard-meals": mem_meals, "dashboard-calendar": mem_cal}
            )

            # Non-admin save rejected with 403
            denied = await admin.async_save_user_policy(
                hass,
                {"user_id": "u_adult", "policy": {"kid_mode": True}},
                caller_user_id="u_adult",
            )
            self.assertFalse(denied["ok"])
            self.assertEqual(denied["status"], 403)

            # Invalid / unknown user IDs
            bad_id = await admin.async_save_user_policy(hass, {"user_id": "../bad"}, caller_user_id="u_admin")
            self.assertEqual(bad_id["status"], 400)
            missing_u = await admin.async_save_user_policy(hass, {"user_id": "no_such_user"}, caller_user_id="u_admin")
            self.assertEqual(missing_u["status"], 404)

            # Admin grants Sam Meals + Music and disables Shopping Kid Mode, while restricting Taylor to Overview + Calendar
            saved_sam = await admin.async_save_user_policy(
                hass,
                {
                    "user_id": "kid_sam_0001",
                    "policy": {
                        "kid_mode": True,
                        "allowed_dashboards": ["dashboard-calendar", "dashboard-meals", "dashboard-music"],
                        "default_panel": "dashboard-meals",
                        "allow_assist": False,
                        "shopping_kid_mode": False,
                        "birthday": "04-18",
                        "notes": "iPad profile",
                    },
                },
                caller_user_id="u_admin",
            )
            self.assertTrue(saved_sam["ok"])
            self.assertEqual(saved_sam["policy_version"], 2)
            self.assertEqual(saved_sam["user"]["policy"]["default_panel"], "dashboard-meals")
            self.assertEqual(saved_sam["user"]["policy"]["notes"], "iPad profile")
            self.assertEqual(saved_sam["user"]["policy"]["birthday"], "04-18")
            self.assertEqual(await admin.async_get_configured_birthdays(hass), ["04-18"])

            # Verify Lovelace storage + in-memory dashboards updated
            # Meals is visible to u_admin, u_adult, AND Sam -> ALL active users -> no `visible` restriction!
            meals_disk = json.loads((st_dir / "lovelace.dashboard_meals").read_text(encoding="utf-8"))
            self.assertNotIn("visible", meals_disk["data"]["config"]["views"][0])
            self.assertNotIn("visible", mem_meals.cfg["views"][0])
            # Calendar had stale visible filter -> cleared because everyone has it
            self.assertNotIn("visible", mem_cal.cfg["views"][0])
            # Security is visible to u_admin + u_adult only (not Sam)
            sec_disk = json.loads((st_dir / "lovelace.dashboard_security").read_text(encoding="utf-8"))
            self.assertEqual(
                sec_disk["data"]["config"]["views"][0]["visible"],
                [{"user": "u_admin"}, {"user": "u_adult"}],
            )
            # Sam frontend.user_data updated to defaultPanel=dashboard-meals
            sam_ud = json.loads((st_dir / "frontend.user_data_kid_sam_0001").read_text(encoding="utf-8"))
            self.assertEqual(sam_ud["data"]["defaultPanel"], "dashboard-meals")

            # Client access lookup
            my_acc = await admin.async_get_client_access_for_user(hass, "kid_sam_0001")
            self.assertTrue(my_acc["found"])
            self.assertEqual(my_acc["access"]["default_path"], "/dashboard-meals")
            self.assertFalse(my_acc["access"]["shopping_kid_mode"])
            missing_acc = await admin.async_get_client_access_for_user(hass, "unknown_uid")
            self.assertFalse(missing_acc["found"])

            # Reset kid user back to default role (no custom override)
            denied_reset = await admin.async_reset_user_policy(hass, "kid_sam_0001", caller_user_id="u_adult")
            self.assertEqual(denied_reset["status"], 403)
            reset_res = await admin.async_reset_user_policy(hass, "kid_sam_0001", caller_user_id="u_admin")
            self.assertTrue(reset_res["ok"])
            self.assertTrue(reset_res["removed"])
            self.assertFalse(reset_res["user"]["is_custom"])
            self.assertEqual(reset_res["user"]["policy"]["default_panel"], "lovelace")

    # --- HTTP / WebSocket Dispatch & User Lifecycle ---

    async def test_http_handler_and_ws_services(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            self._seed_storage_dashboards(st_dir)

            hass = FakeHomeAssistant(config_dir=td)
            hass.auth._users = [
                types.SimpleNamespace(id="u_admin", name="AdminUser", is_admin=True, is_owner=True, is_active=True, system_generated=False),
                types.SimpleNamespace(id="u_user", name="Alex", is_admin=False, is_owner=False, is_active=True, system_generated=False),
            ]

            # GET status
            r_status = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "status"}))
            j_status = r_status.json()
            self.assertTrue(j_status["ok"])
            self.assertEqual(len(j_status["users"]), 2)
            self.assertGreaterEqual(len(j_status["dashboards"]), 15)
            self.assertEqual(len(j_status["presets"]), 3)

            # GET my_access
            r_my = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "my_access", "user_id": "u_user"}))
            self.assertTrue(r_my.json()["found"])

            # POST save_user
            r_save = await admin.handle_admin_hub(
                hass,
                FakeRequest(
                    {"cmd": "save_user"},
                    method="POST",
                    body={
                        "user_id": "u_user",
                        "caller_user_id": "u_admin",
                        "policy": {"preset": "guest"},
                    },
                ),
            )
            self.assertEqual(r_save.status, 200)
            self.assertEqual(r_save.json()["user"]["policy"]["preset"], "guest")

            # GET apply_all (denied for non-admin, allowed for admin)
            r_app_deny = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "apply_all", "caller_user_id": "u_user"}))
            self.assertEqual(r_app_deny.status, 403)
            r_app_ok = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "apply_all", "caller_user_id": "u_admin"}))
            self.assertEqual(r_app_ok.status, 200)
            self.assertTrue(r_app_ok.json()["ok"])

            # GET reset_user with data JSON param
            r_reset = await admin.handle_admin_hub(
                hass,
                FakeRequest({"cmd": "reset_user", "data": json.dumps({"user_id": "u_user", "caller_user_id": "u_admin"})}),
            )
            self.assertEqual(r_reset.status, 200)
            self.assertTrue(r_reset.json()["removed"])

            # Unknown cmd -> 400
            r_unk = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "bogus"}))
            self.assertEqual(r_unk.status, 400)

            # Registered WebSocket services
            admin._ensure_admin_engine(hass)
            svcs = hass.services._registered.get("home_hub", {})
            self.assertIn("admin_save_user_access", svcs)
            self.assertIn("admin_reset_user_access", svcs)
            self.assertIn("admin_apply_all", svcs)

            admin_ctx = types.SimpleNamespace(user_id="u_admin")
            user_ctx = types.SimpleNamespace(user_id="u_user")

            ws_save_ok = await svcs["admin_save_user_access"](
                types.SimpleNamespace(data={"user_id": "u_user", "policy": {"kid_mode": True}}, context=admin_ctx)
            )
            self.assertTrue(ws_save_ok["ok"])
            ws_apply_deny = await svcs["admin_apply_all"](types.SimpleNamespace(data={}, context=user_ctx))
            self.assertFalse(ws_apply_deny["ok"])
            ws_apply_ok = await svcs["admin_apply_all"](types.SimpleNamespace(data={}, context=admin_ctx))
            self.assertTrue(ws_apply_ok["ok"])
            ws_reset_ok = await svcs["admin_reset_user_access"](
                types.SimpleNamespace(data={"user_id": "u_user"}, context=admin_ctx)
            )
            self.assertTrue(ws_reset_ok["ok"])

    async def test_create_and_delete_ha_user_with_creds_person_and_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            self._seed_storage_dashboards(st_dir)

            class _FakeProvider:
                type = "homeassistant"

                def __init__(self) -> None:
                    self.users: list[dict] = [{"username": "existing"}]
                    self.data = types.SimpleNamespace(users=self.users)
                    self.removed: list[str] = []
                    self.fail_add = False

                async def async_initialize(self) -> None:
                    return None

                async def async_add_auth(self, username: str, _password: str) -> None:
                    if self.fail_add:
                        raise RuntimeError("Credential store error")
                    self.users.append({"username": username})

                async def async_get_or_create_credentials(self, data: dict) -> types.SimpleNamespace:
                    return types.SimpleNamespace(auth_provider_type="homeassistant", data=dict(data))

                async def async_remove_auth(self, username: str) -> None:
                    self.removed.append(username)
                    self.users[:] = [u for u in self.users if u.get("username") != username]

            class _FakePersonCol:
                def __init__(self) -> None:
                    self.items: list[dict] = []

                def async_items(self) -> list[dict]:
                    return list(self.items)

                async def async_create_item(self, payload: dict) -> dict:
                    item = {"id": f"p_{len(self.items) + 1}", **payload}
                    self.items.append(item)
                    return item

                async def async_delete_item(self, item_id: str) -> None:
                    self.items[:] = [i for i in self.items if i.get("id") != item_id]

            provider = _FakeProvider()
            person_col = _FakePersonCol()
            hass = FakeHomeAssistant(config_dir=td)
            hass.data["person"] = (None, person_col)

            owner_u = types.SimpleNamespace(
                id="u_owner", name="AdminUser", is_admin=True, is_owner=True, is_active=True, system_generated=False, credentials=[]
            )
            adult_u = types.SimpleNamespace(
                id="u_adult", name="Alex", is_admin=False, is_owner=False, is_active=True, system_generated=False, credentials=[]
            )
            hass.auth._users = [owner_u, adult_u]
            hass.auth.auth_providers = [provider]

            async def _create_user(name: str, *, group_ids: list[str] | None = None, local_only: bool = False) -> Any:
                uid = f"u_new_{len(hass.auth._users) + 1}"
                u_obj = types.SimpleNamespace(
                    id=uid,
                    name=name,
                    is_admin="system-admin" in (group_ids or []),
                    is_owner=False,
                    is_active=True,
                    local_only=local_only,
                    system_generated=False,
                    credentials=[],
                )
                hass.auth._users.append(u_obj)
                return u_obj

            async def _link_user(user_obj: Any, creds: Any) -> None:
                user_obj.credentials.append(creds)

            async def _remove_user(user_obj: Any) -> None:
                hass.auth._users[:] = [u for u in hass.auth._users if u.id != user_obj.id]

            async def _get_user(uid: str) -> Any:
                return next((u for u in hass.auth._users if u.id == uid), None)

            hass.auth.async_create_user = _create_user  # type: ignore[attr-defined]
            hass.auth.async_link_user = _link_user  # type: ignore[attr-defined]
            hass.auth.async_remove_user = _remove_user  # type: ignore[attr-defined]
            hass.auth.async_get_user = _get_user  # type: ignore[attr-defined]

            # GET create_user rejected with 405
            r_get = await admin.handle_admin_hub(hass, FakeRequest({"cmd": "create_user"}, method="GET"))
            self.assertEqual(r_get.status, 405)

            # Non-admin create rejected with 403
            r_deny = await admin.async_create_ha_user(
                hass,
                {"name": "Sam", "username": "sam", "password": "password123"},
                caller_user_id="u_adult",
            )
            self.assertEqual(r_deny["status"], 403)

            # Duplicate username rejected with 409
            r_dup = await admin.async_create_ha_user(
                hass,
                {"name": "Existing", "username": "existing", "password": "password123"},
                caller_user_id="u_owner",
            )
            self.assertEqual(r_dup["status"], 409)

            # Credential failure rolls back partial user creation
            provider.fail_add = True
            r_fail = await admin.async_create_ha_user(
                hass,
                {"name": "Rollback", "username": "rollback", "password": "password123"},
                caller_user_id="u_owner",
            )
            self.assertFalse(r_fail["ok"])
            self.assertEqual(len(hass.auth._users), 2)
            provider.fail_add = False

            # Successful POST create_user with Kid Mode preset + linked Person
            r_ok = await admin.handle_admin_hub(
                hass,
                FakeRequest(
                    {"cmd": "create_user"},
                    method="POST",
                    body={
                        "name": "Charlie",
                        "username": "charlie",
                        "password": "password123",
                        "preset": "kid",
                        "local_only": True,
                        "create_person": True,
                        "birthday": "09-12",
                        "notes": "Kid iPad",
                        "caller_user_id": "u_owner",
                    },
                ),
            )
            self.assertEqual(r_ok.status, 200)
            j_ok = r_ok.json()
            self.assertTrue(j_ok["ok"])
            self.assertTrue(j_ok["person_created"])
            self.assertEqual(j_ok["username"], "charlie")
            self.assertTrue(j_ok["user"]["policy"]["kid_mode"])
            self.assertEqual(j_ok["user"]["policy"]["default_panel"], "dashboard-calendar")
            self.assertEqual(j_ok["user"]["policy"]["birthday"], "09-12")
            self.assertEqual(await admin.async_get_configured_birthdays(hass), ["09-12"])
            created_uid = j_ok["user"]["user_id"]
            self.assertEqual(len(person_col.items), 1)

            # Delete guards: non-admin 403, self 400, owner 403, unknown 404
            self.assertEqual(
                (await admin.async_delete_ha_user(hass, created_uid, caller_user_id="u_adult"))["status"],
                403,
            )
            self.assertEqual(
                (await admin.async_delete_ha_user(hass, "u_owner", caller_user_id="u_owner"))["status"],
                400,
            )
            self.assertEqual(
                (await admin.async_delete_ha_user(hass, "u_owner", caller_user_id=None))["status"],
                403,
            )
            self.assertEqual(
                (await admin.async_delete_ha_user(hass, "missing_id", caller_user_id="u_owner"))["status"],
                404,
            )

            # Delete created user via HTTP + delete_person=True
            r_del = await admin.handle_admin_hub(
                hass,
                FakeRequest(
                    {"cmd": "delete_user"},
                    method="POST",
                    body={"user_id": created_uid, "delete_person": True, "caller_user_id": "u_owner"},
                ),
            )
            self.assertEqual(r_del.status, 200)
            j_del = r_del.json()
            self.assertTrue(j_del["ok"])
            self.assertTrue(j_del["person_deleted"])
            self.assertIn("charlie", provider.removed)
            self.assertEqual(len(person_col.items), 0)

            # WS services admin_create_user & admin_delete_user
            admin._ensure_admin_engine(hass)
            svcs = hass.services._registered.get("home_hub", {})
            admin_ctx = types.SimpleNamespace(user_id="u_owner")
            ws_c = await svcs["admin_create_user"](
                types.SimpleNamespace(
                    data={"name": "WS Guest", "create_login": False, "preset": "guest", "create_person": False},
                    context=admin_ctx,
                )
            )
            self.assertTrue(ws_c["ok"])
            ws_d = await svcs["admin_delete_user"](
                types.SimpleNamespace(
                    data={"user_id": ws_c["user"]["user_id"], "delete_person": False},
                    context=admin_ctx,
                )
            )
            self.assertTrue(ws_d["ok"])


if __name__ == "__main__":
    unittest.main()
