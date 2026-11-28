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
    """Discover Gemini API key from HA's ``google_generative_ai_conversation`` entry or ``.storage`` fallback.

    Args:
        hass: Active Home Assistant instance used to inspect loaded config entries
            and resolve the ``.storage/core.config_entries`` path.

    Returns:
        Stripped Gemini API key string, or ``""`` if no configured key is found.

    Notes:
        Checks in-memory config entries first (``data`` then ``options``) before
        offloading the ``.storage/core.config_entries`` disk fallback to HA's executor.
    """
    # Primary path: inspect live google_generative_ai_conversation config entries in memory.
    try:
        for entry in hass.config_entries.async_entries("google_generative_ai_conversation"):
            key = str(entry.data.get("api_key") or entry.options.get("api_key") or "").strip()
            if key:
                return key
    except Exception:
        pass

    def _read_from_storage() -> str:
        """Fallback reader for ``.storage/core.config_entries`` when the entry is not loaded in memory.

        Returns:
            Stripped Gemini API key string found in persisted config entries, or
            ``""`` if the file is missing, unreadable, or lacks a matching entry.

        Notes:
            Runs synchronously inside HA's executor thread pool and uses ``utf-8-sig``
            to tolerate files written with a UTF-8 BOM.
        """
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
    """Call Gemini ``generateContent`` across fallback models and return ``(raw_text, error)``.

    Args:
        hass: Active Home Assistant instance for API key discovery and pooled HTTP session.
        prompt: Primary text prompt sent to Gemini.
        image_b64: Optional Base64-encoded inline image payload for multimodal prompts.
        mime_type: MIME type for ``image_b64`` (defaults to ``"image/jpeg"``).
        models: Ordered sequence of Gemini model IDs to try; defaults to ``GEMINI_MODELS``.
        timeout: Per-model HTTP request timeout in seconds.
        temperature: Sampling temperature passed in ``generationConfig``.
        max_output_tokens: Optional positive token cap for ``generationConfig.maxOutputTokens``.
        response_mime_type: Optional structured output MIME type (e.g. ``"application/json"``).
        extra_parts: Optional additional Gemini content parts appended via
            ``build_gemini_content_parts``.

    Returns:
        Tuple ``(raw_text, error)`` where ``(str, None)`` indicates the first non-empty
        candidate text from the fallback chain, and ``(None, str)`` indicates failure
        across all candidate models or missing configuration.

    Notes:
        Advances to the next fallback model on HTTP 404 (retired alias), non-200 HTTP
        status, empty candidates (such as safety blocks), blank text, or network errors.
    """
    # Fail fast when no API key is configured or no content parts can be built.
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

    # Assemble generationConfig with optional token limit and response MIME constraints.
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
        # Walk the fallback model list until one produces non-empty candidate text.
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
                    # Concatenate all text parts from the top candidate and reject whitespace-only replies.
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
    """Call Gemini with JSON output mode and parse the response, falling back across models.

    Args:
        hass: Active Home Assistant instance.
        prompt: Primary text prompt requesting JSON output.
        image_b64: Optional Base64-encoded inline image payload.
        mime_type: MIME type for ``image_b64`` (defaults to ``"image/jpeg"``).
        models: Ordered sequence of Gemini model IDs to try; defaults to ``GEMINI_MODELS``.
        timeout: Per-model HTTP request timeout in seconds.
        temperature: Sampling temperature passed in ``generationConfig``.
        max_output_tokens: Optional positive output token cap.
        extra_parts: Optional additional Gemini content parts.

    Returns:
        Tuple ``(parsed_json, error)`` where ``(Any, None)`` holds the decoded Python
        value from ``extract_gemini_json`` on success, and ``(None, str)`` holds the
        final failure reason if all models fail or return unparseable JSON.

    Notes:
        Calls ``async_gemini_generate`` one model at a time with
        ``response_mime_type="application/json"`` so truncated or malformed JSON from
        one model cleanly falls through to the next fallback model.
    """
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
        # Parse strict/fenced JSON; fall through to the next model if decoding fails.
        try:
            return extract_gemini_json(raw_text), None
        except Exception as parse_err:
            last_err = f"{model}: {parse_err}"
            _LOGGER.debug("Gemini JSON parse error (%s): %s", model, parse_err)
    return None, last_err
