"""Unit tests for home_hub.connections.myride."""

from __future__ import annotations

import json
import tempfile
import types
import unittest
from pathlib import Path
from zoneinfo import ZoneInfo

import aiohttp

from home_hub.connections import myride
from unit.fixtures.ha_stubs import FakeClientSession, FakeResponse
from unit.fixtures.sample_payloads import sample_myride_students_payload


class _FakeSignalRWS:
    """Minimal async WebSocket stub replaying pre-canned SignalR frames and recording outbound messages."""

    def __init__(self, messages: list[object]) -> None:
        self._messages = list(messages)
        self.sent: list[str] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    async def send_str(self, data: str) -> None:
        self.sent.append(data)

    def __aiter__(self):
        self._idx = 0
        return self

    async def __anext__(self):
        if self._idx >= len(self._messages):
            raise StopAsyncIteration
        item = self._messages[self._idx]
        self._idx += 1
        return item


class TestMyRideConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Tyler My Ride K-12 secrets fallback, Cognito auth, REST tenant/run pulls, and SignalR streaming."""

    def test_read_myride_secrets_yaml_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sec = Path(td) / "secrets.yaml"
            sec.write_text(
                'myride_email: "parent@example.com"\n'
                'myride_password: "pw"\n'
                'myride_refresh_token: "ref_tok"\n',
                encoding="utf-8",
            )
            res = myride.read_myride_secrets_sync(str(sec))
            self.assertEqual(res["email"], "parent@example.com")
            self.assertEqual(res["refresh_token"], "ref_tok")

            # Unclosed quote falls back to line-based parser
            broken = Path(td) / "broken.yaml"
            broken.write_text('# cmt\nmyride_email: "parent@example.com\nmyride_password: pw2\n', encoding="utf-8")
            res2 = myride.read_myride_secrets_sync(str(broken))
            self.assertEqual(res2["email"], "parent@example.com")
            self.assertEqual(res2["password"], "pw2")
            self.assertEqual(myride.read_myride_secrets_sync(str(Path(td) / "missing.yaml")), {})

    async def test_cognito_rest_headers_tenant_students_and_bus_fallback(self) -> None:
        session = FakeClientSession(
            responses=[
                FakeResponse(status=200, json_data={"AuthenticationResult": {"AccessToken": "acc1"}}),
                FakeResponse(status=200, json_data={"ChallengeName": "SMS_MFA", "Session": "s1"}),
                FakeResponse(status=200, json_data={"AuthenticationResult": {"AccessToken": "acc2"}}),
                FakeResponse(status=401),
                FakeResponse(status=200, json_data={"groups": [{"groupGuid": "tenant-1", "name": "Springfield USD"}]}),
                FakeResponse(status=200, json_data=sample_myride_students_payload()),
                FakeResponse(status=200, json_data=[{"assetUniqueId": "42", "latitude": 42.78, "longitude": -73.96}]),
            ]
        )

        refreshed = await myride.cognito_refresh_token(session, "ref")
        self.assertEqual(refreshed["AccessToken"], "acc1")

        pw_res = await myride.cognito_password_auth(session, "u", "p")
        self.assertEqual(pw_res["ChallengeName"], "SMS_MFA")

        mfa_res = await myride.cognito_respond_mfa(session, "u", "SOFTWARE_TOKEN_MFA", "s1", "123456")
        self.assertEqual(mfa_res["AuthenticationResult"]["AccessToken"], "acc2")

        hdrs = myride.build_rest_headers("acc1")
        tenant, district = await myride.fetch_user_tenant(session, hdrs, id_tok="id_tok", bearer="acc1")
        self.assertEqual((tenant, district), ("tenant-1", "Springfield USD"))
        self.assertEqual(hdrs["x-tenant-id"], "tenant-1")

        found, summary, runs = await myride.fetch_students_and_runs(session, hdrs)
        self.assertEqual(len(found), 2)
        self.assertIn(501, runs)

        bus = await myride.fetch_bus_telemetry_fallback(session, hdrs)
        self.assertIn("42", bus)

    async def test_negotiate_signalr_401_refresh_and_stream_dispatch(self) -> None:
        """Verify negotiate 401->Cognito refresh callback, record-separator (0x1e) framing, type-6 ping echo, and malformed-JSON resilience."""
        refreshed_cb_args: list[tuple] = []

        async def on_ref(at: str, it: str, exp: int) -> None:
            refreshed_cb_args.append((at, it, exp))

        neg_sess = FakeClientSession(
            responses=[
                FakeResponse(status=401),
                FakeResponse(status=200, json_data={"AuthenticationResult": {"AccessToken": "new_acc", "IdToken": "new_id", "ExpiresIn": 3600}}),
                FakeResponse(status=200, json_data={"connectionToken": "conn_xyz"}),
            ]
        )
        ws_url, headers, active_tok, exp = await myride.negotiate_signalr_ws(
            neg_sess, "tenant-1", "old_acc", refresh_tok="ref_1", on_tokens_refreshed=on_ref
        )
        self.assertIn("conn_xyz", ws_url)
        self.assertEqual(active_tok, "new_acc")
        self.assertIsNotNone(exp)
        self.assertEqual(len(refreshed_cb_args), 1)

        # SignalR streaming: ping (type 6), NewLocation, NewETA, then CLOSE
        sep = myride.SIGNALR_RECORD_SEP
        text_frame = (
            '{"type":6}' + sep
            + json.dumps({"type": 1, "target": "NewLocation", "arguments": [{"assetUniqueId": "42", "latitude": 42.78, "longitude": -73.96, "speed": 20}]}) + sep
            + json.dumps({"type": 1, "target": "NewETA", "arguments": [{"runId": 501, "stopId": 10, "eta": "2026-11-25T13:05:00", "plannedTime": "2026-11-25T13:00:00"}]}) + sep
            + "not-json" + sep
        )
        fake_ws = _FakeSignalRWS([
            types.SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=text_frame),
            types.SimpleNamespace(type=aiohttp.WSMsgType.CLOSE, data=None),
        ])
        ws_sess = FakeClientSession(responses=[fake_ws])
        locs: list[dict] = []
        etas: list[dict] = []
        connected: list[bool] = []
        ts_list: list[int] = []

        await myride.stream_signalr_livevehiclehub(
            ws_sess,
            ws_url,
            headers,
            ny_tz=ZoneInfo("America/New_York"),
            should_disconnect=lambda: False,
            on_connected=lambda: connected.append(True),
            on_message_ts=lambda t: ts_list.append(t),
            on_location=lambda r: locs.append(r),
            on_eta=lambda e: etas.append(e),
        )
        self.assertTrue(connected)
        self.assertEqual(len(locs), 1)
        self.assertEqual(len(etas), 1)
        self.assertIn('{"type":6}' + sep, fake_ws.sent)


if __name__ == "__main__":
    unittest.main()
