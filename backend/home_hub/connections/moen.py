"""Moen Smart Water AWS Cognito OAuth2 and Lambda Invoker API connector.

Handles credential loading from ``secrets.yaml``, persistent OAuth2 token
caching with automatic refresh/password fallback, and RPC calls through Moen's
AWS API Gateway ``/invoker`` proxy (device discovery, shadow state reads,
run/stop/dispense commands, daily water usage, and presets).

Pure temperature conversion and daily-usage parsing helpers live in
``home_hub.helpers.home_helpers``.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

import aiohttp
from homeassistant.core import HomeAssistant

from ..helpers.home_helpers import (
    moen_c_to_f,
    parse_moen_daily_usage_liters,
    parse_moen_temperature,
)
from ..shared import (
    _LOGGER,
    load_storage_json_sync,
    save_storage_json_sync,
)

MOEN_OAUTH_BASE = "https://4j1gkf0vji.execute-api.us-east-2.amazonaws.com/prod/v1"
MOEN_API_BASE = "https://api.prod.iot.moen.com/v3"
MOEN_INVOKER_BASE = "https://exo9f857n8.execute-api.us-east-2.amazonaws.com/prod/v1"
MOEN_CLIENT_ID = "6qn9pep31dglq6ed4fvlq6rp5t"
MOEN_USER_AGENT = "Smartwater-iOS-prod-3.39.0"

# Moen's API Gateway OAuth endpoint expects form-urlencoded header even though the body is JSON.
MOEN_OAUTH_HEADERS: dict[str, str] = {
    "Accept": "*/*",
    "Content-Type": "application/x-www-form-urlencoded",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": MOEN_USER_AGENT,
    "priority": "u=3",
}


# --- Credential & Token Persistence ---


def load_moen_creds_and_tokens_sync(sec_path: str, tok_path: str) -> tuple[str, str, dict[str, Any]]:
    """Read Moen email/password from secrets.yaml and cached OAuth tokens from disk."""
    import yaml as _yaml

    email_v = ""
    pass_v = ""
    try:
        if os.path.isfile(sec_path):
            with open(sec_path, "r", encoding="utf-8") as fh:
                sec = _yaml.safe_load(fh) or {}
            if isinstance(sec, dict):
                email_v = str(sec.get("moen_email") or "").strip()
                pass_v = str(sec.get("moen_password") or "").strip()
    except Exception:
        pass
    loaded = load_storage_json_sync(tok_path, dict)
    tok_d: dict[str, Any] = loaded if isinstance(loaded, dict) else {}
    return email_v, pass_v, tok_d


def save_moen_tokens_sync(tok_path: str, tok_d: dict[str, Any]) -> None:
    """Atomically persist Moen OAuth tokens as UTF-8 JSON without BOM."""
    try:
        save_storage_json_sync(tok_path, tok_d, raise_on_error=True)
    except OSError as serr:
        _LOGGER.warning("Moen session cache save failed (%s): %s", type(serr).__name__, serr.strerror or serr.errno)
    except Exception as serr:
        _LOGGER.warning("Moen session cache save failed (%s)", type(serr).__name__)


# --- Async Moen Smart Water API Client ---


class MoenSmartWaterClient:
    """Direct async Moen Smart Water AWS Cognito OAuth + Invoker API client."""

    def __init__(
        self,
        hass: HomeAssistant,
        session: aiohttp.ClientSession,
        email: str,
        password: str,
        tok_cache: dict[str, Any],
        tok_path: str,
    ) -> None:
        """Bind an aiohttp session, credentials, and shared in-memory/on-disk token cache."""
        self.hass = hass
        self.session = session
        self.email = email
        self.password = password
        self.tok_cache = tok_cache
        self.tok_path = tok_path

    async def login_password(self) -> str:
        """Authenticate with email/password against Moen's OAuth2 endpoint and persist tokens."""
        payload = {
            "client_id": MOEN_CLIENT_ID,
            "username": self.email,
            "password": self.password,
        }
        async with self.session.post(
            f"{MOEN_OAUTH_BASE}/oauth2/token",
            data=json.dumps(payload),
            headers=MOEN_OAUTH_HEADERS,
            timeout=aiohttp.ClientTimeout(total=20.0),
        ) as resp:
            txt = await resp.text()
            if resp.status >= 400:
                raise RuntimeError(f"Moen login HTTP {resp.status}: {txt[:300]}")
            data = json.loads(txt)
            td = data.get("token") if isinstance(data, dict) else None
            if not isinstance(td, dict) or not td.get("access_token"):
                raise RuntimeError(f"Moen login missing token: {txt[:300]}")
            # Refresh 90s ahead of actual JWT expiry to avoid mid-flight 401 failures.
            new_cache = {
                "username": self.email,
                "access_token": td.get("access_token"),
                "id_token": td.get("id_token"),
                "refresh_token": td.get("refresh_token"),
                "token_expiry": time.time() + float(td.get("expires_in") or 3600) - 90.0,
            }
            # Mutate the caller-owned cache dict in place so shared references stay in sync.
            self.tok_cache.clear()
            self.tok_cache.update(new_cache)
            await self.hass.async_add_executor_job(save_moen_tokens_sync, self.tok_path, dict(self.tok_cache))
            return str(self.tok_cache["access_token"])

    async def ensure_token(self, force_refresh: bool = False) -> str:
        """Return a valid Bearer access token (cached -> refresh_token grant -> password login)."""
        if (
            not force_refresh
            and self.tok_cache.get("access_token")
            and time.time() < float(self.tok_cache.get("token_expiry") or 0)
        ):
            return str(self.tok_cache["access_token"])
        if self.tok_cache.get("refresh_token"):
            try:
                r_payload = {
                    "grant_type": "refresh_token",
                    "refresh_token": self.tok_cache["refresh_token"],
                    "client_id": MOEN_CLIENT_ID,
                }
                async with self.session.post(
                    f"{MOEN_OAUTH_BASE}/oauth2/token",
                    data=json.dumps(r_payload),
                    headers=MOEN_OAUTH_HEADERS,
                    timeout=aiohttp.ClientTimeout(total=20.0),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        td = data.get("token") if isinstance(data, dict) else None
                        if isinstance(td, dict) and td.get("access_token"):
                            self.tok_cache["access_token"] = td["access_token"]
                            if td.get("id_token"):
                                self.tok_cache["id_token"] = td["id_token"]
                            if td.get("refresh_token"):
                                self.tok_cache["refresh_token"] = td["refresh_token"]
                            self.tok_cache["token_expiry"] = time.time() + float(td.get("expires_in") or 3600) - 90.0
                            await self.hass.async_add_executor_job(
                                save_moen_tokens_sync, self.tok_path, dict(self.tok_cache)
                            )
                            return str(self.tok_cache["access_token"])
            except Exception:
                pass
        return await self.login_password()

    async def invoke(self, fn_name: str, body: dict[str, Any], retry_auth: bool = True) -> Any:
        """Invoke a Moen cloud Lambda RPC via /invoker, unwrapping its double-encoded JSON envelope."""
        token = await self.ensure_token()
        hdrs = {
            "Authorization": f"Bearer {token}",
            "User-Agent": MOEN_USER_AGENT,
            "Content-Type": "application/json",
        }
        req_body = {"parse": False, "escape": False, "fn": fn_name, "body": body}
        async with self.session.post(
            f"{MOEN_INVOKER_BASE}/invoker",
            json=req_body,
            headers=hdrs,
            timeout=aiohttp.ClientTimeout(total=20.0),
        ) as resp:
            # Retry once with a forced token refresh when a cached JWT is rejected mid-validity.
            if resp.status == 401 and retry_auth:
                await self.ensure_token(force_refresh=True)
                return await self.invoke(fn_name, body, retry_auth=False)
            txt = await resp.text()
            if resp.status >= 400:
                raise RuntimeError(f"Invoker {fn_name} HTTP {resp.status}: {txt[:300]}")
            # The Lambda proxy returns {"StatusCode": 200, "Payload": "<json-string>"}.
            outer = json.loads(txt)
            if isinstance(outer, dict) and outer.get("StatusCode") == 200 and "Payload" in outer:
                inner = json.loads(outer["Payload"])
                if isinstance(inner, dict):
                    return inner.get("body", inner)
                return inner
            raise RuntimeError(f"Invoker {fn_name} unexpected payload: {txt[:300]}")

    async def list_devices(self) -> list[dict[str, Any]]:
        """List all Moen Smart Water devices registered on the account."""
        all_devs = await self.invoke("smartwater-app-device-api-prod-list", {"locale": "en_US"})
        return all_devs if isinstance(all_devs, list) else []

    async def start_faucet(self, client_id: str, *, temperature: str | float = "coldest", flow_rate: int = 100) -> Any:
        """Start continuous faucet flow at the requested temperature preset/value and flow percentage."""
        return await self.invoke(
            "smartwater-app-shadow-api-prod-update",
            {
                "clientId": client_id,
                "locale": "en_US",
                "payload": {
                    "commandSrc": "app",
                    "command": "run",
                    "temperature": temperature,
                    "flowRate": flow_rate,
                },
            },
        )

    async def stop_faucet(self, client_id: str) -> Any:
        """Send an immediate stop command to the faucet shadow."""
        return await self.invoke(
            "smartwater-app-shadow-api-prod-update",
            {
                "clientId": client_id,
                "locale": "en_US",
                "payload": {"commandSrc": "app", "command": "stop"},
            },
        )

    async def dispense_faucet(
        self,
        client_id: str,
        *,
        volume_ml: int = 240,
        temperature: str | float = "coldest",
        flow_rate: int = 100,
    ) -> Any:
        """Dispense a measured volume (in mL) at the target temperature and flow rate."""
        return await self.invoke(
            "smartwater-app-shadow-api-prod-update",
            {
                "clientId": client_id,
                "locale": "en_US",
                "payload": {
                    "commandSrc": "app",
                    "command": "dispense",
                    "volume": volume_ml * 1000,  # Moen shadow API expects microliters (uL).
                    "temperature": temperature,
                    "flowRate": flow_rate,
                },
            },
        )

    async def get_shadow(self, client_id: str) -> dict[str, Any]:
        """Fetch the latest reported/desired IoT shadow document for a faucet."""
        shadow = await self.invoke(
            "smartwater-app-shadow-api-prod-get",
            {"clientId": client_id, "shadow": True, "locale": "en_US"},
        )
        return shadow if isinstance(shadow, dict) else {}

    async def get_daily_usage(self, client_id: str, timezone_offset: int) -> Any:
        """Query daily water consumption telemetry for the given device and UTC offset."""
        return await self.invoke(
            "smartwater-app-usage-api-prod-get-v1",
            {
                "devices": [client_id],
                "timezoneOffset": timezone_offset,
                "depth": "DAILY",
                "locale": "en_US",
                "queryDate": int(time.time()),
                "future": True,
            },
        )

    async def list_presets(self) -> Any:
        """List saved user faucet dispense presets from the Moen account."""
        return await self.invoke("smartwater-app-preset-api-prod-list", {"locale": "en_US"})
