"""Shared runtime utilities and persistence primitives for Home Hub.

Sits directly above the configuration modules in the backend DAG
(``env_config`` -> ``secrets_config`` -> ``profile_config`` -> ``shared`` ->
``helpers`` -> ``connections`` -> domain orchestrators). Provides the integration
``DOMAIN`` constant, logger, timezone helpers, pooled Home Assistant aiohttp session
access, atomic ``.storage/home_hub.*`` JSON persistence, unit/geo/timestamp helpers,
and multi-tier TTS speaker broadcasting.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime
import json
import logging
import math
import os
import re
import socket
import threading
from typing import Any, Callable, Iterable
from zoneinfo import ZoneInfo

from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import env_config

# ---------------------------------------------------------------------------
# Core Constants & Timezone Helpers
# ---------------------------------------------------------------------------
DOMAIN = "home_hub"
_LOGGER = logging.getLogger("custom_components.home_hub")


def get_local_tz(hass: HomeAssistant | None = None) -> ZoneInfo:
    """Resolve configured local timezone from ``TIMEZONE`` env var or HA config (fallback UTC)."""
    tz_name = str(env_config.TIMEZONE or "").strip()
    # Defer to HA's configured timezone when TIMEZONE is still at its unconfigured UTC default
    if (not tz_name or tz_name.upper() == "UTC") and hass is not None:
        try:
            ha_tz = str(getattr(hass.config, "time_zone", "") or "").strip()
            if ha_tz:
                tz_name = ha_tz
        except Exception:
            pass
    try:
        return ZoneInfo(tz_name or "UTC")
    except Exception:
        return ZoneInfo("UTC")


LOCAL_TZ = get_local_tz()
NY_TZ = LOCAL_TZ  # Backward-compatible alias

DEFAULT_HOME_LAT = env_config.HOME_LAT
DEFAULT_HOME_LON = env_config.HOME_LON


def now_local(hass: HomeAssistant | None = None) -> datetime:
    """Return the current timezone-aware datetime in the configured local timezone."""
    return datetime.now(get_local_tz(hass))


def now_ny(hass: HomeAssistant | None = None) -> datetime:
    """Backward-compatible alias for ``now_local``."""
    return now_local(hass)


# ---------------------------------------------------------------------------
# Home Assistant Runtime & Pooled HTTP Session
# ---------------------------------------------------------------------------
@asynccontextmanager
async def _pooled_session(hass: HomeAssistant):
    """Yield Home Assistant's shared aiohttp ClientSession without closing it.

    Reusing HA's managed connection pool avoids socket churn and leaked sessions
    across frequent connector polls.
    """
    yield async_get_clientsession(hass)


def get_domain_data(hass: HomeAssistant) -> dict[str, Any]:
    """Return the long-lived hass.data bucket for home_hub."""
    return hass.data.setdefault(DOMAIN, {})


# ---------------------------------------------------------------------------
# Atomic .storage JSON Persistence
# ---------------------------------------------------------------------------
def hub_storage_filename(filename: str) -> str:
    """Return the domain-prefixed `.storage/` filename (`home_hub.<name>`)."""
    clean = str(filename or "").strip()
    if not clean:
        return f"{DOMAIN}.data.json"
    prefix = f"{DOMAIN}."
    return clean if clean.startswith(prefix) else f"{prefix}{clean}"


def hub_storage_path(hass: HomeAssistant, filename: str) -> str:
    """Return the canonical `.storage/home_hub.<filename>` absolute path."""
    return hass.config.path(".storage", hub_storage_filename(filename))


def _auto_legacy_storage_paths(path: str, legacy_paths: Iterable[str] = ()) -> list[str]:
    """Build ordered fallback paths, auto-including `.storage/<name>` when `path` is `.storage/home_hub.<name>`."""
    out: list[str] = []
    prefix = f"{DOMAIN}."
    base = os.path.basename(path)
    parent = os.path.dirname(path)
    # Support transparent read-side migration from older unprefixed storage filenames
    if base.startswith(prefix) and len(base) > len(prefix):
        unprefixed = os.path.join(parent, base[len(prefix):]) if parent else base[len(prefix):]
        if unprefixed != path:
            out.append(unprefixed)
    for lp in legacy_paths:
        s = str(lp or "").strip()
        if s and s != path and s not in out:
            out.append(s)
    return out


def load_storage_json_sync(
    path: str,
    default_factory: Callable[[], Any],
    legacy_paths: Iterable[str] = (),
) -> Any:
    """Load a JSON file from disk synchronously, falling back to legacy paths before default_factory()."""
    for candidate in (path, *_auto_legacy_storage_paths(path, legacy_paths)):
        if candidate and os.path.isfile(candidate):
            try:
                # utf-8-sig handles BOM-prefixed JSON files without failing json.load
                with open(candidate, "r", encoding="utf-8-sig") as f:
                    return json.load(f)
            except Exception:
                continue
    return default_factory()


def save_storage_json_sync(path: str, data: Any, *, raise_on_error: bool = False) -> None:
    """Atomically persist a JSON payload to disk as UTF-8 without BOM (.tmp + fsync + os.replace)."""
    tmp_path = ""
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        # Include PID and thread ID so concurrent executor writes never collide on the same temp file
        tmp_path = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.flush()
            try:
                # Flush kernel buffers before atomic rename to prevent truncated files on power loss
                os.fsync(f.fileno())
            except OSError:
                pass
        os.replace(tmp_path, path)
    except Exception as err:
        _LOGGER.debug("Failed saving storage JSON %s: %s", path, err)
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        if raise_on_error:
            raise


async def async_load_storage_json(
    hass: HomeAssistant,
    filename: str,
    default_factory: Callable[[], Any],
    legacy_paths: Iterable[str] = (),
) -> Any:
    """Load a domain-prefixed `.storage/home_hub.<filename>` JSON file (with legacy fallback) via HA's executor."""
    path = hub_storage_path(hass, filename)
    return await hass.async_add_executor_job(
        load_storage_json_sync, path, default_factory, tuple(legacy_paths)
    )


async def async_save_storage_json(
    hass: HomeAssistant,
    filename: str,
    data: Any,
) -> None:
    """Atomically save a domain-prefixed `.storage/home_hub.<filename>` JSON file via HA's executor."""
    path = hub_storage_path(hass, filename)
    await hass.async_add_executor_job(save_storage_json_sync, path, data)


# ---------------------------------------------------------------------------
# Network, Notification & Unit Conversion Helpers
# ---------------------------------------------------------------------------
def _get_local_ip(target_ip: str) -> str:
    """Determine the local outbound interface IP routed toward ``target_ip`` via a UDP connect probe."""
    # UDP connect() queries the OS routing table without transmitting any network packets
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect((target_ip, 8060))
        return s.getsockname()[0]
    finally:
        s.close()


def _normalize_notify_services(raw: Any, hass: HomeAssistant | None = None) -> list[str]:
    """Normalize notify service targets into a deduplicated list of bare service names.

    Accepts a sequence or comma-separated string, falls back to ``env_config.NOTIFY_SERVICES``
    and then auto-discovered ``mobile_app_*`` services when ``hass`` is supplied, and strips
    any leading ``notify.`` domain prefix.
    """
    if isinstance(raw, (list, tuple, set)):
        items = [str(x).strip() for x in raw if str(x).strip()]
    elif isinstance(raw, str) and raw.strip():
        items = [x.strip() for x in raw.split(",") if x.strip()]
    else:
        items = []
    if not items:
        items = list(env_config.NOTIFY_SERVICES or ())
    if not items and hass is not None:
        try:
            notify_svcs = (hass.services.async_services() or {}).get("notify") or {}
            items = sorted(k for k in notify_svcs if str(k).startswith("mobile_app_"))
        except Exception:
            items = []
    out: list[str] = []
    for svc in items:
        if svc.startswith("notify."):
            svc = svc[7:]
        if svc and svc not in out:
            out.append(svc)
    return out


def _haversine_miles(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return the great-circle distance in statute miles between two lat/lon coordinates."""
    r = 3958.7613
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * (2 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a))))


def _heading_to_cardinal(deg: Any) -> str:
    """Convert a compass bearing in degrees into a 16-point cardinal direction (or ``""``)."""
    if not isinstance(deg, (int, float)):
        return ""
    dirs = ("N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW")
    idx = int(round((float(deg) % 360.0) / 22.5)) % 16
    return dirs[idx]


def _c_to_f(val_c: Any) -> float | None:
    """Convert Celsius to Fahrenheit rounded to 1 decimal place, or ``None`` if non-numeric."""
    if isinstance(val_c, (int, float)):
        return round(float(val_c) * 9.0 / 5.0 + 32.0, 1)
    return None


def _bar_to_psi(val_bar: Any) -> float | None:
    """Convert positive pressure in bar to PSI rounded to 1 decimal place, or ``None`` if invalid."""
    if isinstance(val_bar, (int, float)) and float(val_bar) > 0:
        return round(float(val_bar) * 14.5037738, 1)
    return None


def _parse_iso_epoch(raw: Any) -> int | None:
    """Parse ISO8601 timestamp string into Unix epoch seconds (returns None for zero-time)."""
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    # Filter Go/.NET zero-value sentinel timestamps before parsing
    if not s or s.startswith("0001-01-01"):
        return None
    try:
        m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$", s)
        if m:
            base, frac, tz = m.group(1), m.group(2) or "", m.group(3) or "Z"
            # Normalize arbitrary sub-second precision (e.g., nanoseconds) to 6-digit microseconds
            frac6 = (frac[:6]).ljust(6, "0") if frac else ""
            tz_norm = "+00:00" if tz == "Z" else tz
            iso = f"{base}.{frac6}{tz_norm}" if frac6 else f"{base}{tz_norm}"
            ts = int(datetime.fromisoformat(iso).timestamp())
            # Reject pre-2000 sentinel epochs (946684800 == 2000-01-01T00:00:00Z)
            return ts if ts > 946684800 else None
        ts = int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
        return ts if ts > 946684800 else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Text-to-Speech Speaker Broadcast
# ---------------------------------------------------------------------------
async def _broadcast_tts_to_speakers(
    hass: HomeAssistant,
    target_entity: str,
    message: str,
) -> dict[str, Any]:
    """Broadcast a spoken announcement to a Google Cast speaker/group using HA TTS (with safe fallbacks).

    Fallback chain:
      1. Modern ``tts.speak`` service (preferring Google -> Cloud -> Piper -> other entities).
      2. Preferred legacy ``tts.*_say`` services.
      3. Any remaining registered ``tts.*_say`` service.
      4. Direct ``media_player.play_media`` streaming from Home Hub's ``tts_audio`` proxy endpoint.
    """
    from urllib.parse import quote as _url_quote

    all_svcs = hass.services.async_services()
    tts_svcs = all_svcs.get("tts") or {}
    tts_entities = [st.entity_id for st in hass.states.async_all("tts") if st.state not in ("unavailable",)]
    # Rank TTS engines by preferred voice quality
    tts_entities.sort(
        key=lambda eid: (
            0 if "google" in eid else (1 if "cloud" in eid else (2 if "piper" in eid else 3)),
            eid,
        )
    )

    if "speak" in tts_svcs and tts_entities:
        tts_eid = tts_entities[0]
        speak_data: dict[str, Any] = {
            "entity_id": tts_eid,
            "media_player_entity_id": target_entity,
            "message": message,
            "cache": True,
        }
        if tts_eid == "tts.google_ai_tts":
            speak_data["language"] = "en-US"
            speak_data["options"] = {"voice": "sulafat"}
        await hass.services.async_call(
            "tts",
            "speak",
            speak_data,
            blocking=True,
        )
        return {"ok": True, "method": f"tts.speak ({tts_eid}, sulafat)", "target": target_entity, "message": message}

    for svc_name in ("google_translate_say", "cloud_say", "google_say"):
        if svc_name in tts_svcs:
            await hass.services.async_call(
                "tts",
                svc_name,
                {"entity_id": target_entity, "message": message},
                blocking=True,
            )
            return {"ok": True, "method": f"tts.{svc_name}", "target": target_entity, "message": message}

    for svc_name in tts_svcs:
        if svc_name.endswith("_say"):
            await hass.services.async_call(
                "tts",
                svc_name,
                {"entity_id": target_entity, "message": message},
                blocking=True,
            )
            return {"ok": True, "method": f"tts.{svc_name}", "target": target_entity, "message": message}

    # Final fallback: stream synthesized audio through Home Hub's own HTTP proxy endpoint
    ha_ip = _get_local_ip(env_config.MAIN_ROUTER_HOST)
    tts_url = f"http://{ha_ip}:8123/api/home_hub/status?action=tts_audio&text={_url_quote(message, safe='')}"
    await hass.services.async_call(
        "media_player",
        "play_media",
        {
            "entity_id": target_entity,
            "media_content_id": tts_url,
            "media_content_type": "music",
            "announce": True,
        },
        blocking=True,
    )
    return {"ok": True, "method": "media_player.play_media (tts_audio)", "target": target_entity, "message": message}
