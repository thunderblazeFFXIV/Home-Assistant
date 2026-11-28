"""Centralized secrets.yaml loader and updater for Home Hub.

Sits in the base configuration layer of the backend DAG
(``env_config`` -> ``secrets_config`` -> ``profile_config`` -> ``shared`` ->
``helpers`` -> ``connections`` -> domain orchestrators) with no Home Assistant
runtime dependency at import time.

All credentials, API keys, tokens, passwords, and SNMP community strings belong in
Home Assistant's ``/config/secrets.yaml`` (never in ``/config/.env`` or ``.storage/*.json``).
Non-secret configurations (servers, hosts, ports, coordinates) belong in ``/config/.env``
via ``env_config.py``.
"""

from __future__ import annotations

import os
from pathlib import Path
import re
from typing import Any

import yaml

# Matches top-level "key: value" mappings when falling back from PyYAML or editing in-place
_KEY_LINE_RE = re.compile(r"^([A-Za-z0-9_.-]+)[ \t]*:(.*)$")


# ---------------------------------------------------------------------------
# Path Resolution & Fallback Parsing
# ---------------------------------------------------------------------------
def resolve_secrets_path(hass: Any = None, sec_path: str | Path | None = None) -> Path:
    """Resolve the active ``secrets.yaml`` path using ordered precedence.

    Search order: explicit ``sec_path`` -> ``hass.config.path("secrets.yaml")`` ->
    ``HOME_HUB_SECRETS_PATH`` env var -> ``/config/secrets.yaml`` -> repo-relative fallback.

    Args:
        hass: Optional Home Assistant instance used to resolve its configured
            ``secrets.yaml`` path.
        sec_path: Optional explicit path override (string or ``Path``).

    Returns:
        Resolved ``Path`` pointing to the target ``secrets.yaml`` file.
    """
    if sec_path is not None and str(sec_path).strip():
        return Path(sec_path)
    if hass is not None:
        try:
            return Path(hass.config.path("secrets.yaml"))
        except Exception:
            pass
    override = os.environ.get("HOME_HUB_SECRETS_PATH", "").strip()
    if override:
        return Path(override)
    cfg_path = Path("/config/secrets.yaml")
    if cfg_path.is_file():
        return cfg_path
    try:
        # Relative fallback for repo-local tests or custom_components layouts outside /config
        return Path(__file__).resolve().parents[2] / "secrets.yaml"
    except Exception:
        return cfg_path


def _parse_secrets_regex(raw_text: str) -> dict[str, str]:
    """Parse ``secrets.yaml`` line-by-line as a resilient fallback when PyYAML fails.

    Handles matching quotes, unclosed quotes on a single malformed line, and
    unquoted inline ``#`` comments without discarding other keys.

    Args:
        raw_text: Full UTF-8 text content of ``secrets.yaml``.

    Returns:
        Dictionary mapping stripped secret key names to extracted string values.
    """
    out: dict[str, str] = {}
    for raw_line in raw_text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        m = _KEY_LINE_RE.match(line)
        if not m:
            continue
        key = m.group(1).strip()
        val = m.group(2).strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            # Unwrap matching single or double quotes
            val = val[1:-1]
        elif val and val[0] in ('"', "'"):
            # Tolerate a malformed/unclosed quote on one line without failing other keys
            val = val[1:].rstrip("\"'")
        elif " #" in val:
            # Strip trailing inline comments for unquoted scalars
            val = val.split(" #", 1)[0].strip()
        out[key] = val
    return out


# ---------------------------------------------------------------------------
# Reading Secrets
# ---------------------------------------------------------------------------
def load_secrets_sync(sec_path: str | Path | None = None, hass: Any = None) -> dict[str, str]:
    """Read key-to-string pairs from ``secrets.yaml`` safely (PyYAML with regex fallback).

    Args:
        sec_path: Optional explicit path override to ``secrets.yaml``.
        hass: Optional Home Assistant instance for config directory resolution.

    Returns:
        Dictionary mapping stripped non-empty secret keys to stripped string
        values (converting ``None`` YAML values to ``""``), or ``{}`` when the
        file is missing or unreadable.
    """
    path = resolve_secrets_path(hass=hass, sec_path=sec_path)
    if not path.is_file():
        return {}
    try:
        # utf-8-sig transparently strips a UTF-8 BOM if the file was edited on Windows
        raw_text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return {}
    try:
        loaded = yaml.safe_load(raw_text)
        if isinstance(loaded, dict):
            return {
                str(k).strip(): ("" if v is None else str(v).strip())
                for k, v in loaded.items()
                if str(k).strip()
            }
    except Exception:
        pass
    # Fall back to line-wise regex extraction if any unrelated YAML line is malformed
    return _parse_secrets_regex(raw_text)


def get_secret_sync(
    key: str,
    default: str = "",
    *,
    sec_path: str | Path | None = None,
    hass: Any = None,
) -> str:
    """Return a single secret string from ``secrets.yaml``, or ``default`` if missing or empty.

    Args:
        key: Secret key name to retrieve.
        default: Fallback string returned when ``key`` is absent or empty.
        sec_path: Optional explicit path override to ``secrets.yaml``.
        hass: Optional Home Assistant instance for config directory resolution.

    Returns:
        The resolved secret string, or ``default`` if unset/empty.
    """
    secrets = load_secrets_sync(sec_path=sec_path, hass=hass)
    val = secrets.get(key)
    return val if val else default


# ---------------------------------------------------------------------------
# Writing & Updating Secrets
# ---------------------------------------------------------------------------
def _format_yaml_secret_value(val: str) -> str:
    """Safely double-quote and escape a secret string for YAML output.

    Quoting and escaping prevents YAML scalar type coercion (e.g., numeric or
    boolean-like tokens) and preserves embedded colons, quotes, backslashes, or
    newlines.

    Args:
        val: Raw secret string value to encode.

    Returns:
        Double-quoted YAML scalar string safe for single-line ``key: value`` emission.
    """
    escaped = (
        val.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )
    return f'"{escaped}"'


def upsert_secrets_sync(
    updates: dict[str, str | None],
    *,
    sec_path: str | Path | None = None,
    hass: Any = None,
    section_comment: str | None = None,
) -> None:
    """Update existing keys in-place or append new keys to ``secrets.yaml`` (UTF-8 no BOM).

    Rewrites lines directly instead of round-tripping through ``yaml.dump`` so
    existing user comments, key ordering, and unrelated formatting are preserved.

    Args:
        updates: Mapping of secret keys to replacement string values (``None``
            values are serialized as empty strings; blank keys are ignored).
        sec_path: Optional explicit path override to ``secrets.yaml``.
        hass: Optional Home Assistant instance for config directory resolution.
        section_comment: Optional comment heading inserted above newly appended
            keys if not already present in the file.

    Returns:
        ``None``. Writes the updated file to disk and best-effort sets ``0o600``
        permissions on POSIX hosts.
    """
    # Normalize keys and coerce None values to empty strings; exit early if nothing valid remains
    clean_updates = {
        str(k).strip(): ("" if v is None else str(v))
        for k, v in updates.items()
        if str(k).strip()
    }
    if not clean_updates:
        return

    path = resolve_secrets_path(hass=hass, sec_path=sec_path)
    existing_lines: list[str] = []
    if path.is_file():
        try:
            existing_lines = path.read_text(encoding="utf-8-sig").splitlines()
        except OSError:
            existing_lines = []

    # Replace matching top-level keys in place while preserving all unrelated lines verbatim
    remaining = dict(clean_updates)
    new_lines: list[str] = []
    for raw_line in existing_lines:
        m = _KEY_LINE_RE.match(raw_line.strip())
        if m and m.group(1).strip() in remaining:
            k = m.group(1).strip()
            val = remaining.pop(k)
            new_lines.append(f"{k}: {_format_yaml_secret_value(val)}")
        else:
            new_lines.append(raw_line)

    # Append any new keys not yet present in the file, optionally under a section header
    if remaining:
        if new_lines and new_lines[-1].strip() != "":
            new_lines.append("")
        if section_comment:
            header = f"# {section_comment.lstrip('# ')}"
            if not any(ln.strip() == header for ln in new_lines):
                new_lines.append(header)
        for k, val in remaining.items():
            new_lines.append(f"{k}: {_format_yaml_secret_value(val)}")

    text = "\n".join(new_lines) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    # Write UTF-8 without BOM so Home Assistant's YAML loader always parses cleanly
    path.write_text(text, encoding="utf-8")
    try:
        # Restrict secret file readability to the owner on POSIX hosts (no-op where unsupported)
        os.chmod(path, 0o600)
    except Exception:
        pass
