"""Unit tests for home_hub.connections.gemini."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from home_hub.connections import gemini
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class _Entry:
    def __init__(self, data=None, options=None) -> None:
        self.data = data or {}
        self.options = options or {}


class TestGeminiConnector(unittest.IsolatedAsyncioTestCase):
    """Covers Gemini API key discovery, multi-model 404 fallback, and fenced JSON extraction."""

    async def test_get_gemini_api_key_from_config_entry_and_storage_fallback(self) -> None:
        """Prefer live HA config entries and fall back to reading .storage/core.config_entries on disk."""
        hass_ce = FakeHomeAssistant(
            config_entries={"google_generative_ai_conversation": [_Entry(data={"api_key": "key_from_ce"})]}
        )
        self.assertEqual(await gemini.get_gemini_api_key(hass_ce), "key_from_ce")

        with tempfile.TemporaryDirectory() as td:
            st_dir = Path(td) / ".storage"
            st_dir.mkdir()
            (st_dir / "core.config_entries").write_text(
                json.dumps(
                    {
                        "data": {
                            "entries": [
                                {"domain": "google_generative_ai_conversation", "options": {"api_key": "key_from_disk"}}
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )
            hass_disk = FakeHomeAssistant(config_dir=td)
            self.assertEqual(await gemini.get_gemini_api_key(hass_disk), "key_from_disk")

    async def test_async_gemini_generate_and_json_model_fallback(self) -> None:
        """Verify missing-key/empty-prompt guards, HTTP 404 model cascade, and markdown-fenced JSON parsing."""
        # Missing API key fails cleanly (hermetic empty config_dir so live /config/.storage is never read)
        with tempfile.TemporaryDirectory() as empty_td:
            txt_no_key, err_no_key = await gemini.async_gemini_generate(FakeHomeAssistant(config_dir=empty_td), "hi")
        self.assertIsNone(txt_no_key)
        self.assertIn("not configured", err_no_key)

        # Empty prompt fails cleanly
        hass_empty = FakeHomeAssistant(
            config_entries={"google_generative_ai_conversation": [_Entry(data={"api_key": "k1"})]}
        )
        self.assertEqual((await gemini.async_gemini_generate(hass_empty, ""))[1], "Gemini prompt is empty")

        # 404 on first model falls back to second model and parses JSON
        session = FakeClientSession(
            responses=[
                FakeResponse(status=404, text_data="not found"),
                FakeResponse(
                    status=200,
                    text_data=json.dumps(
                        {"candidates": [{"content": {"parts": [{"text": '```json\n{"item":"Milk"}\n```'}]}}]}
                    ),
                ),
            ]
        )
        hass = FakeHomeAssistant(
            config_entries={"google_generative_ai_conversation": [_Entry(data={"api_key": "k1"})]},
            clientsession=session,
        )
        parsed, err = await gemini.async_gemini_generate_json(hass, "Extract item")
        self.assertIsNone(err)
        self.assertEqual(parsed, {"item": "Milk"})
        self.assertEqual(len(session.calls), 2)

        # Invalid JSON from model reports parse error
        session_bad = FakeClientSession(
            responses=[
                FakeResponse(
                    status=200,
                    text_data=json.dumps({"candidates": [{"content": {"parts": [{"text": "not json at all"}]}}]}),
                )
            ]
        )
        hass_bad = FakeHomeAssistant(
            config_entries={"google_generative_ai_conversation": [_Entry(data={"api_key": "k1"})]},
            clientsession=session_bad,
        )
        bad_res, bad_err = await gemini.async_gemini_generate_json(hass_bad, "Extract", models=("gemini-2.5-flash",))
        self.assertIsNone(bad_res)
        self.assertIsNotNone(bad_err)


if __name__ == "__main__":
    unittest.main()
