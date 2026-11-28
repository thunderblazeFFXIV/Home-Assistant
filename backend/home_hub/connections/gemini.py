"""Google Gemini API transport and key discovery connector for Home Hub.

Talks directly to Google's ``generativelanguage.googleapis.com/v1beta``
``generateContent`` REST endpoint using a multi-model fallback chain
(``GEMINI_MODELS``). Reuses the API key already configured in Home Assistant's
``google_generative_ai_conversation`` integration (with a disk fallback to
``.storage/core.config_entries``).

Pure fence stripping, JSON extraction, and multimodal content-part formatting
helpers live in ``home_hub.helpers.shopping_helpers`` (re-exported here).
"""

from __future__ import annotations

from collections.abc import Sequence
import json
import os
from typing import Any

import aiohttp
from homeassistant.core import HomeAssistant

from ..helpers.shopping_helpers import (
    _build_content_parts,
    build_gemini_content_parts,
    extract_gemini_json,
    strip_json_fences,
)
from ..shared import _LOGGER, _pooled_session

# Ordered fallback chain: try the latest Flash alias first, then explicit Flash / Flash-Lite tiers.
GEMINI_MODELS: tuple[str, ...] = ("gemini-flash-latest", "gemini-3.5-flash", "gemini-3.5-flash-lite")
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

__all__ = [
    "GEMINI_API_BASE",
    "GEMINI_MODELS",
    "_build_content_parts",
    "async_gemini_generate",
    "async_gemini_generate_json",
    "build_gemini_content_parts",
    "extract_gemini_json",
    "get_gemini_api_key",
    "strip_json_fences",
]


async def get_gemini_api_key(hass: HomeAssistant) -> str:
    """Discover Gemini API key from HA's google_generative_ai_conversation entry or .storage fallback."""
    try:
        for entry in hass.config_entries.async_entries("google_generative_ai_conversation"):
            key = str(entry.data.get("api_key") or entry.options.get("api_key") or "").strip()
            if key:
                return key
    except Exception:
        pass

    def _read_from_storage() -> str:
        """Fallback reader for .storage/core.config_entries when the entry is not loaded in memory."""
        fp = hass.config.path(".storage", "core.config_entries")
        if not os.path.isfile(fp):
            return ""
        try:
            # utf-8-sig tolerates files written with a UTF-8 BOM.
            with open(fp, "r", encoding="utf-8-sig") as f:
                raw = json.load(f)
            for entry in raw.get("data", {}).get("entries", []):
                if entry.get("domain") == "google_generative_ai_conversation":
                    d = entry.get("data") or {}
                    o = entry.get("options") or {}
                    key = str(d.get("api_key") or o.get("api_key") or "").strip()
                    if key:
                        return key
        except Exception:
            pass
        return ""

    return await hass.async_add_executor_job(_read_from_storage)


async def async_gemini_generate(
    hass: HomeAssistant,
    prompt: str,
    *,
    image_b64: str = "",
    mime_type: str = "image/jpeg",
    models: Sequence[str] = GEMINI_MODELS,
    timeout: float = 25.0,
    temperature: float = 0.2,
    max_output_tokens: int | None = None,
    response_mime_type: str | None = None,
    extra_parts: list[dict[str, Any]] | None = None,
) -> tuple[str | None, str | None]:
    """Call Gemini generateContent across fallback models and return (raw_text, error)."""
    api_key = await get_gemini_api_key(hass)
    if not api_key:
        return None, "Gemini API key not configured in google_generative_ai_conversation"

    parts = build_gemini_content_parts(
        prompt,
        image_b64=image_b64,
        mime_type=mime_type,
        extra_parts=extra_parts,
    )
    if not parts:
        return None, "Gemini prompt is empty"

    gen_cfg: dict[str, Any] = {"temperature": temperature}
    if max_output_tokens is not None and int(max_output_tokens) > 0:
        gen_cfg["maxOutputTokens"] = int(max_output_tokens)
    if response_mime_type:
        gen_cfg["responseMimeType"] = response_mime_type

    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": gen_cfg,
    }
    model_list = tuple(models) if models else GEMINI_MODELS
    last_err = "Gemini request failed"
    async with _pooled_session(hass) as session:
        for model in model_list:
            url = f"{GEMINI_API_BASE}/{model}:generateContent?key={api_key}"
            try:
                async with session.post(
                    url,
                    json=payload,
                    timeout=aiohttp.ClientTimeout(total=timeout),
                ) as resp:
                    # 404 means the model alias is retired/unavailable; advance to the next fallback model.
                    if resp.status == 404:
                        last_err = f"Model {model} not found (404)"
                        continue
                    body = await resp.text()
                    if resp.status != 200:
                        last_err = f"Gemini HTTP {resp.status}: {body[:180]}"
                        continue
                    res_json = json.loads(body)
                    candidates = res_json.get("candidates") or []
                    if not candidates:
                        # Empty candidates (e.g. safety block) also fall through to the next model.
                        last_err = "Gemini returned no candidates"
                        continue
                    c_parts = (candidates[0].get("content") or {}).get("parts") or []
                    raw_text = "".join(str(p.get("text") or "") for p in c_parts if isinstance(p, dict))
                    if not raw_text.strip():
                        last_err = "Gemini returned empty text"
                        continue
                    return raw_text, None
            except Exception as err:
                last_err = f"{model}: {err}"
                _LOGGER.debug("Gemini call error (%s): %s", model, err)
    return None, last_err


async def async_gemini_generate_json(
    hass: HomeAssistant,
    prompt: str,
    *,
    image_b64: str = "",
    mime_type: str = "image/jpeg",
    models: Sequence[str] = GEMINI_MODELS,
    timeout: float = 25.0,
    temperature: float = 0.2,
    max_output_tokens: int | None = None,
    extra_parts: list[dict[str, Any]] | None = None,
) -> tuple[Any | None, str | None]:
    """Call Gemini with JSON output mode and parse the response, falling back across models."""
    api_key = await get_gemini_api_key(hass)
    if not api_key:
        return None, "Gemini API key not configured in google_generative_ai_conversation"

    model_list = tuple(models) if models else GEMINI_MODELS
    last_err = "Gemini request failed"
    # Invoke one model at a time so truncated or unparseable JSON triggers fallback to the next model.
    for model in model_list:
        raw_text, err = await async_gemini_generate(
            hass,
            prompt,
            image_b64=image_b64,
            mime_type=mime_type,
            models=(model,),
            timeout=timeout,
            temperature=temperature,
            max_output_tokens=max_output_tokens,
            response_mime_type="application/json",
            extra_parts=extra_parts,
        )
        if err or raw_text is None:
            last_err = err or last_err
            continue
        try:
            return extract_gemini_json(raw_text), None
        except Exception as parse_err:
            last_err = f"{model}: {parse_err}"
            _LOGGER.debug("Gemini JSON parse error (%s): %s", model, parse_err)
    return None, last_err
