"""Unit tests for home_hub.connections.sec_scanner."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from home_hub import env_config
from home_hub.connections import sec_scanner
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestSecScannerConnector(unittest.IsolatedAsyncioTestCase):
    """Covers air-gapped sec-scanner FastAPI health, scan listing, multipart upload field discovery, and LAN spec fetching."""

    def setUp(self) -> None:
        sec_scanner._CACHED_UPLOAD_FIELD = ""
        self._env_patch = patch.object(env_config, "SEC_SCANNER_URL", "http://192.168.1.139:8090")
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def _make_hass(self, td: str, session: FakeClientSession, *, with_key: bool = True) -> FakeHomeAssistant:
        if with_key:
            (Path(td) / "secrets.yaml").write_text('sec_scanner_api_key: "test-sec-key"\n', encoding="utf-8")
        return FakeHomeAssistant(config_dir=td, clientsession=session)

    async def test_health_list_get_and_upload_with_422_retry(self) -> None:
        """Verify OpenAPI upload-field detection, HTTP 422 fallback ('file'->'archive') with caching, and job_id path-traversal blocking."""
        with tempfile.TemporaryDirectory() as td:
            openapi_doc = {
                "paths": {
                    "/scans/upload": {
                        "post": {
                            "requestBody": {
                                "content": {
                                    "multipart/form-data": {
                                        "schema": {"properties": {"file": {"format": "binary"}}}
                                    }
                                }
                            }
                        }
                    }
                }
            }
            session = FakeClientSession(
                responses=[
                    FakeResponse(status=200, text_data=json.dumps({"status": "ok", "tools": ["gitleaks", "semgrep"]})),
                    FakeResponse(status=200, text_data=json.dumps({"scans": [{"job_id": "j1", "target": "ha", "status": "completed"}]})),
                    FakeResponse(status=200, text_data=json.dumps({"job_id": "j1", "status": "completed", "findings": []})),
                    FakeResponse(status=200, text_data=json.dumps(openapi_doc)),
                    FakeResponse(status=422, text_data='{"detail":"wrong field"}'),
                    FakeResponse(status=202, text_data=json.dumps({"job_id": "j2", "status": "queued"})),
                ]
            )
            hass = self._make_hass(td, session)

            health = await sec_scanner.async_get_health(hass)
            self.assertTrue(health["online"])
            self.assertTrue(health["tools"]["gitleaks"])

            ok_l, scans, err_l = await sec_scanner.async_list_scans(hass)
            self.assertTrue(ok_l)
            self.assertEqual(err_l, "")
            self.assertEqual(scans[0]["job_id"], "j1")

            ok_g, detail, _ = await sec_scanner.async_get_scan(hass, "j1")
            self.assertTrue(ok_g)
            self.assertEqual(detail["job_id"], "j1")

            # Invalid job_id blocked before HTTP call
            self.assertEqual((await sec_scanner.async_get_scan(hass, "../bad"))[0], False)
            # Empty zip blocked
            self.assertEqual((await sec_scanner.async_upload_scan(hass, target_name="t", tools=["gitleaks"], zip_bytes=b""))[0], False)

            # Upload detects field via /openapi.json, gets 422 on "file", retries with "archive" and caches it
            ok_u, summary, err_u = await sec_scanner.async_upload_scan(
                hass, target_name="ha-backend", tools=["gitleaks"], zip_bytes=b"PK\x03\x04zipdata"
            )
            self.assertTrue(ok_u)
            self.assertEqual(err_u, "")
            self.assertEqual(summary["job_id"], "j2")
            self.assertEqual(sec_scanner._CACHED_UPLOAD_FIELD, "archive")

    async def test_missing_key_timeout_and_fetch_lan_spec(self) -> None:
        """Verify missing-key enforcement, timeout degradation, and SSRF guard blocking non-LAN OpenAPI URLs."""
        with tempfile.TemporaryDirectory() as td:
            # Missing API key blocks authenticated endpoints
            hass_nokey = self._make_hass(td, FakeClientSession(), with_key=False)
            ok, _, err = await sec_scanner.async_list_scans(hass_nokey)
            self.assertFalse(ok)
            self.assertIn("sec_scanner_api_key", err)

            # Timeout error handled gracefully
            hass_to = self._make_hass(td, FakeClientSession(responses=[asyncio.TimeoutError()]))
            health = await sec_scanner.async_get_health(hass_to)
            self.assertFalse(health["online"])
            self.assertIn("timed out", health["error"])

            # LAN OpenAPI fetch blocks external URLs, succeeds on LAN YAML
            session_spec = FakeClientSession(
                responses=[
                    FakeResponse(status=200, raw_bytes=b"openapi: 3.1.0", headers={"Content-Type": "application/yaml"}),
                    FakeResponse(status=404, raw_bytes=b""),
                ]
            )
            hass_spec = self._make_hass(td, session_spec)
            self.assertFalse((await sec_scanner.async_fetch_lan_spec(hass_spec, "https://public.example.com/spec.json"))[0])
            ok_s, raw_s, fname_s, err_s = await sec_scanner.async_fetch_lan_spec(hass_spec, "http://192.168.1.139:8090/spec")
            self.assertTrue(ok_s)
            self.assertEqual(fname_s, "openapi.yaml")
            self.assertEqual(raw_s, b"openapi: 3.1.0")
            self.assertEqual(err_s, "")

            ok_404, _, _, err_404 = await sec_scanner.async_fetch_lan_spec(hass_spec, "http://192.168.1.139:8090/missing")
            self.assertFalse(ok_404)
            self.assertIn("404", err_404)


if __name__ == "__main__":
    unittest.main()
