"""Unit tests for the Moen Smart Water faucet orchestrator in home_hub.appliances.

Covers missing-credential error reporting, cached OAuth token status polling,
device shadow/usage/preset aggregation, start/dispense/stop HTTP commands, and
registered Home Assistant faucet services (cups, oz, start, stop).
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import appliances
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeRequest, FakeResponse


def _invoker_resp(body: object) -> FakeResponse:
    """Wrap a payload in the nested Lambda Invoker JSON envelope returned by Moen's API."""
    return FakeResponse(status=200, text_data=json.dumps({"StatusCode": 200, "Payload": json.dumps({"body": body})}))


class TestAppliancesDomain(unittest.IsolatedAsyncioTestCase):
    async def test_missing_secrets_and_no_devices_errors(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession())
            res = await appliances.handle_moen_hub(hass, FakeRequest({"cmd": "status"}))
            self.assertFalse(res.json()["ok"])
            self.assertIn("Missing moen_email", res.json()["error"])
            # Cancel background watchdog task
            for t in hass.created_tasks:
                t.cancel()

    async def test_moen_status_start_stop_dispense_and_services(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "secrets.yaml").write_text('moen_email: "u@example.com"\nmoen_password: "pw"\n', encoding="utf-8")
            tok_dir = Path(td) / ".storage"
            tok_dir.mkdir()
            (tok_dir / "moen_hub_tokens.json").write_text(
                json.dumps({"username": "u@example.com", "access_token": "tok_live", "token_expiry": 9999999999}),
                encoding="utf-8",
            )

            def responder(method: str, url: str, kwargs: dict):
                fn = (kwargs.get("json") or {}).get("fn", "")
                if fn.endswith("-list") and "device" in fn:
                    return _invoker_resp([
                        {
                            "clientId": "faucet-1",
                            "nickname": "Kitchen Faucet",
                            "deviceType": "VAK",
                            "connected": True,
                            "firmwareVersion": "3.1",
                        }
                    ])
                if fn.endswith("-update"):
                    return _invoker_resp({"updated": True})
                if fn.endswith("-get"):
                    return _invoker_resp(
                        {
                            "state": {
                                "reported": {
                                    "connected": True,
                                    "state": "running",
                                    "flowRate": 85,
                                    "batteryPercentage": 92,
                                    "temperature": 26.0,
                                    "temperatureLast": 22.0,
                                    "learnedMinTemp": 12.0,
                                    "setpointWarmTemp": 35.0,
                                    "safetyModeEnabled": True,
                                    "safetyLimitTemp": 49.0,
                                    "learnedMaxTemp": 55.0,
                                    "wifiRssi": -55,
                                }
                            }
                        }
                    )
                if "usage" in fn:
                    return _invoker_resp({"current": {"total": 3_000_000}})
                if "preset" in fn:
                    return _invoker_resp([{"name": "1 Cup"}])
                return _invoker_resp({})

            hass = FakeHomeAssistant(config_dir=td, clientsession=FakeClientSession(responder=responder))

            with patch("home_hub.appliances.asyncio.sleep", AsyncMock()):
                st_resp = await appliances.handle_moen_hub(hass, FakeRequest({"cmd": "status", "debug": "1"}))
                body = st_resp.json()
                self.assertTrue(body["ok"])
                self.assertEqual(body["state"], "running")
                self.assertEqual(body["battery_pct"], 92)
                self.assertEqual(body["daily_usage_l"], 3.0)
                self.assertIn("debug_shadow", body)
                self.assertEqual(hass.states.get("sensor.kitchen_faucet").state, "running")

                r_start = await appliances.handle_moen_hub(hass, FakeRequest({"cmd": "start", "temperature": "warm", "flow_rate": "80"}))
                self.assertTrue(r_start.json()["ok"])

                r_disp = await appliances.handle_moen_hub(hass, FakeRequest({"cmd": "dispense", "volume_ml": "300", "temperature": "hot"}))
                self.assertTrue(r_disp.json()["ok"])

                r_stop = await appliances.handle_moen_hub(hass, FakeRequest({"cmd": "stop"}))
                self.assertTrue(r_stop.json()["ok"])

                # Registered HA services (cups / oz / start / stop)
                svcs = hass.services.async_services()["home_hub"]
                await svcs["moen_faucet_start"](type("Call", (), {"data": {"temperature": "cold", "flow_rate": 100}})())
                await svcs["moen_faucet_dispense"](type("Call", (), {"data": {"cups": 2}})())
                await svcs["moen_faucet_dispense"](type("Call", (), {"data": {"oz": 8}})())
                await svcs["moen_faucet_stop"](type("Call", (), {"data": {}})())

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)


if __name__ == "__main__":
    unittest.main()
