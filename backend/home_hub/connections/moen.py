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
# Public vendor-wide AWS Cognito App Client ID bundled in Moen's Smart Water iOS app
# (shared by all Moen accounts; personal credentials stay strictly in /config/secrets.yaml).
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
    """Read Moen credentials from ``secrets.yaml`` and cached OAuth2 tokens from disk.

    Args:
        sec_path: Filesystem path to Home Assistant's ``secrets.yaml``.
        tok_path: Filesystem path to the persisted Moen OAuth token JSON store.

    Returns:
        Tuple ``(email, password, token_cache_dict)`` where missing or unreadable
        fields default to empty strings and an empty dictionary.

    Note:
        Synchronous file I/O intended to run inside an executor thread. YAML
        parse errors are suppressed so callers can still inspect cached tokens.
    """
    import yaml as _yaml

    email_v = ""
    pass_v = ""
    # Load Moen account credentials from secrets.yaml if present and valid YAML.
    try:
        if os.path.isfile(sec_path):
            with open(sec_path, "r", encoding="utf-8") as fh:
                sec = _yaml.safe_load(fh) or {}
            if isinstance(sec, dict):
                email_v = str(sec.get("moen_email") or "").strip()
                pass_v = str(sec.get("moen_password") or "").strip()
    except Exception:
        pass
    # Load previously cached OAuth2 tokens (if any) from atomic storage.
    loaded = load_storage_json_sync(tok_path, dict)
    tok_d: dict[str, Any] = loaded if isinstance(loaded, dict) else {}
    return email_v, pass_v, tok_d


def save_moen_tokens_sync(tok_path: str, tok_d: dict[str, Any]) -> None:
    """Atomically persist Moen OAuth2 tokens as UTF-8 JSON without BOM.

    Args:
        tok_path: Target path in ``.storage`` for the token cache file.
        tok_d: Token dictionary containing ``access_token``, ``id_token``,
            ``refresh_token``, ``username``, and ``token_expiry``.

    Returns:
        None. Write failures are logged as warnings without raising so active
        API operations can continue using the in-memory token cache.
    """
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
        """Initialize the Moen Smart Water API client with shared session and token cache.

        Args:
            hass: Active Home Assistant instance for executor-offloaded disk saves.
            session: Pooled ``aiohttp.ClientSession`` used for OAuth and Invoker requests.
            email: Moen Smart Water account email address.
            password: Moen Smart Water account password.
            tok_cache: Caller-owned mutable token dictionary updated in place on refresh/login.
            tok_path: Disk path where refreshed OAuth tokens are persisted.

        Returns:
            None.
        """
        self.hass = hass
        self.session = session
        self.email = email
        self.password = password
        self.tok_cache = tok_cache
        self.tok_path = tok_path

    async def login_password(self) -> str:
        """Authenticate with email/password against Moen's OAuth2 endpoint and persist tokens.

        Mutates ``self.tok_cache`` in place with the new access, ID, and refresh
        tokens (setting ``token_expiry`` 90 seconds early) and writes a snapshot
        to ``self.tok_path`` via the executor pool.

        Returns:
            Fresh Bearer ``access_token`` string.

        Note:
            Raises ``RuntimeError`` on HTTP 4xx/5xx responses or when the
            response JSON omits ``token.access_token``.
        """
        payload = {
            "client_id": MOEN_CLIENT_ID,
            "username": self.email,
            "password": self.password,
        }
        # Moen's API Gateway endpoint requires a JSON body paired with form-urlencoded Content-Type.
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
        """Return a valid Bearer access token using cache, refresh grant, or password fallback.

        Resolution order:
        1. Return cached ``access_token`` if ``force_refresh`` is ``False`` and
           the token has not reached its early-expiry threshold.
        2. Attempt an OAuth2 ``refresh_token`` grant if a refresh token is cached,
           updating ``self.tok_cache`` in place and persisting to disk on success.
        3. Fall back to a full ``login_password()`` flow if refresh fails or no
           refresh token exists.

        Args:
            force_refresh: When ``True``, bypass the cached access token check
                (typically after receiving an HTTP 401 from ``invoke``).

        Returns:
            Valid Bearer ``access_token`` string.
        """
        # Fast path: reuse the in-memory access token while still within its safety window.
        if (
            not force_refresh
            and self.tok_cache.get("access_token")
            and time.time() < float(self.tok_cache.get("token_expiry") or 0)
        ):
            return str(self.tok_cache["access_token"])
        # Second path: exchange the cached refresh_token for a new JWT without re-sending credentials.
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
                            # Preserve existing id_token/refresh_token when omitted from a refresh response.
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
                # Swallow transient refresh errors and fall through to password authentication.
                pass
        # Final fallback: perform full password login and replace the token cache.
        return await self.login_password()

    async def invoke(self, fn_name: str, body: dict[str, Any], retry_auth: bool = True) -> Any:
        """Invoke a Moen cloud Lambda RPC via ``/invoker`` and unwrap its nested JSON envelope.

        Args:
            fn_name: Target AWS Lambda function name (e.g. ``smartwater-app-device-api-prod-list``).
            body: RPC request payload dictionary forwarded inside the invoker wrapper.
            retry_auth: When ``True``, automatically retry once after a forced
                token refresh on HTTP 401.

        Returns:
            Unwrapped ``inner["body"]`` if the decoded Lambda ``Payload`` is a
            dict containing ``"body"``, otherwise the decoded ``inner`` value.

        Note:
            Raises ``RuntimeError`` on HTTP 4xx/5xx responses (after any 401
            retry) or when the response does not contain a ``StatusCode == 200``
            envelope with a JSON-encoded ``Payload`` string.
        """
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
                # Decode the stringified inner Lambda response and unwrap its "body" key if present.
                inner = json.loads(outer["Payload"])
                if isinstance(inner, dict):
                    return inner.get("body", inner)
                return inner
            raise RuntimeError(f"Invoker {fn_name} unexpected payload: {txt[:300]}")

    async def list_devices(self) -> list[dict[str, Any]]:
        """List all Moen Smart Water devices registered on the authenticated account.

        Returns:
            List of device metadata dicts returned by ``smartwater-app-device-api-prod-list``,
            or an empty list if the API returns a non-list payload.
        """
        all_devs = await self.invoke("smartwater-app-device-api-prod-list", {"locale": "en_US"})
        return all_devs if isinstance(all_devs, list) else []

    async def start_faucet(self, client_id: str, *, temperature: str | float = "coldest", flow_rate: int = 100) -> Any:
        """Start continuous faucet water flow at a target temperature and flow percentage.

        Args:
            client_id: Moen IoT device ``clientId`` identifier.
            temperature: Named temperature preset (e.g. ``"coldest"``, ``"warm"``)
                or numeric temperature value expected by the Moen shadow API.
            flow_rate: Flow rate percentage (typically ``1`` to ``100``).

        Returns:
            Raw unwrapped shadow-update response payload from Moen's Invoker API.
        """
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
        """Send an immediate ``stop`` command to a faucet's IoT shadow.

        Args:
            client_id: Moen IoT device ``clientId`` identifier.

        Returns:
            Raw unwrapped shadow-update response payload from Moen's Invoker API.
        """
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
        """Dispense a measured volume of water at the requested temperature and flow rate.

        Args:
            client_id: Moen IoT device ``clientId`` identifier.
            volume_ml: Volume to dispense in milliliters (converted to microliters
                on the wire for Moen's shadow API).
            temperature: Named temperature preset or numeric temperature target.
            flow_rate: Flow rate percentage (typically ``1`` to ``100``).

        Returns:
            Raw unwrapped shadow-update response payload from Moen's Invoker API.
        """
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
        """Fetch the latest reported/desired IoT shadow document for a Moen device.

        Args:
            client_id: Moen IoT device ``clientId`` identifier.

        Returns:
            Shadow state dictionary, or an empty dict if the response is not a dict.
        """
        shadow = await self.invoke(
            "smartwater-app-shadow-api-prod-get",
            {"clientId": client_id, "shadow": True, "locale": "en_US"},
        )
        return shadow if isinstance(shadow, dict) else {}

    async def get_daily_usage(self, client_id: str, timezone_offset: int) -> Any:
        """Query daily water consumption telemetry for a device.

        Args:
            client_id: Moen IoT device ``clientId`` identifier.
            timezone_offset: Local UTC offset expected by Moen's usage API.

        Returns:
            Raw unwrapped daily usage response payload (for parsing via
            ``parse_moen_daily_usage_liters``).
        """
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
        """List saved user faucet dispense presets from the authenticated Moen account.

        Returns:
            Raw unwrapped preset list/payload returned by
            ``smartwater-app-preset-api-prod-list``.
        """
        return await self.invoke("smartwater-app-preset-api-prod-list", {"locale": "en_US"})
