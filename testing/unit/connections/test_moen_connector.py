"""Unit tests for home_hub.connections.moen."""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

from home_hub.connections import moen
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


def _invoker_ok(body: object) -> FakeResponse:
    """Wrap ``body`` in Moen's double-JSON-encoded AWS Lambda invoker envelope."""
    return FakeResponse(status=200, text_data=json.dumps({"StatusCode": 200, "Payload": json.dumps({"body": body})}))


class TestMoenConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Moen Smart Water credential/token persistence, 401 refresh retries, and faucet commands."""

    def test_load_and_save_creds_and_tokens_sync(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sec = Path(td) / "secrets.yaml"
            tok = Path(td) / "sub" / "moen_tokens.json"
            sec.write_text('moen_email: "user@example.com"\nmoen_password: "secret"\n', encoding="utf-8")
            moen.save_moen_tokens_sync(str(tok), {"access_token": "tok1"})

            email, pw, cache = moen.load_moen_creds_and_tokens_sync(str(sec), str(tok))
            self.assertEqual(email, "user@example.com")
            self.assertEqual(pw, "secret")
            self.assertEqual(cache["access_token"], "tok1")

    async def test_client_login_refresh_401_retry_and_faucet_commands(self) -> None:
        """Verify password login, transparent HTTP 401 token refresh + retry, and mL->microliter dispense scaling."""
        with tempfile.TemporaryDirectory() as td:
            tok_path = str(Path(td) / "moen.json")
            session = FakeClientSession(
                responses=[
                    # 1. Password login
                    FakeResponse(
                        status=200,
                        text_data=json.dumps(
                            {"token": {"access_token": "acc_1", "id_token": "id_1", "refresh_token": "ref_1", "expires_in": 3600}}
                        ),
                    ),
                    # 2. list_devices returns 401 -> triggers refresh_token -> retries invoke
                    FakeResponse(status=401, text_data="expired"),
                    FakeResponse(
                        status=200,
                        json_data={"token": {"access_token": "acc_2", "refresh_token": "ref_2", "expires_in": 3600}},
                    ),
                    _invoker_ok([{"clientId": "faucet-1", "name": "Kitchen"}]),
                    # 3. start, stop, dispense, shadow, daily usage, presets
                    _invoker_ok({"ok": True}),
                    _invoker_ok({"ok": True}),
                    _invoker_ok({"ok": True}),
                    _invoker_ok({"state": {"reported": {"temperature": 25.0}}}),
                    _invoker_ok({"current": {"total": 2_000_000}}),
                    _invoker_ok([{"name": "Coffee Pot"}]),
                ]
            )
            hass = FakeHomeAssistant(config_dir=td, clientsession=session)
            tok_cache: dict = {}
            client = moen.MoenSmartWaterClient(hass, session, "u@example.com", "pw", tok_cache, tok_path)

            devs = await client.list_devices()
            self.assertEqual(devs[0]["clientId"], "faucet-1")
            self.assertEqual(tok_cache["access_token"], "acc_2")

            await client.start_faucet("faucet-1", temperature="coldest", flow_rate=80)
            await client.stop_faucet("faucet-1")
            await client.dispense_faucet("faucet-1", volume_ml=500)
            shadow = await client.get_shadow("faucet-1")
            self.assertIn("state", shadow)
            usage = await client.get_daily_usage("faucet-1", -18000)
            self.assertEqual(usage["current"]["total"], 2_000_000)
            presets = await client.list_presets()
            self.assertEqual(presets[0]["name"], "Coffee Pot")

            # Verify dispense converts ml -> microliters
            disp_call = [c for c in session.calls if c.get("json", {}).get("body", {}).get("payload", {}).get("command") == "dispense"][0]
            self.assertEqual(disp_call["json"]["body"]["payload"]["volume"], 500_000)

    async def test_login_and_invoker_error_paths(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            # HTTP 400 on login raises
            sess_err = FakeClientSession(responses=[FakeResponse(status=400, text_data="bad creds")])
            c1 = moen.MoenSmartWaterClient(hass, sess_err, "u", "p", {}, str(Path(td) / "t.json"))
            with self.assertRaises(RuntimeError):
                await c1.login_password()

            # Unexpected invoker payload raises
            sess_bad = FakeClientSession(responses=[FakeResponse(status=200, text_data='{"StatusCode":500}')])
            c2 = moen.MoenSmartWaterClient(
                hass, sess_bad, "u", "p", {"access_token": "tok", "token_expiry": time.time() + 999}, str(Path(td) / "t.json")
            )
            with self.assertRaises(RuntimeError):
                await c2.invoke("fn", {})


if __name__ == "__main__":
    unittest.main()
