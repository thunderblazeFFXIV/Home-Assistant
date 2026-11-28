"""Tyler Technologies My Ride K-12 authentication, REST, and SignalR connector.

Encapsulates three wire protocols used for school bus tracking:
1. AWS Cognito IDP JSON-RPC (``InitiateAuth`` / ``RespondToAuthChallenge``)
   for password, MFA, and ``REFRESH_TOKEN_AUTH`` token acquisition.
2. My Ride K-12 REST v2 endpoints (``/api/user`` tenant discovery,
   ``/api/student`` schedules/routes, and optional ``/api/bus`` fallback).
3. ASP.NET Core SignalR over WebSocket (``livevehiclehub``) using HTTP POST
   negotiation with 401 refresh retry and ``0x1E``-delimited JSON v1 framing
   for real-time ``NewLocation`` and ``NewETA`` events.

Pure WKT geometry, schedule, and event-parsing helpers live in
``home_hub.helpers.home_helpers`` (re-exported here for callers).
"""

from __future__ import annotations

import datetime
import json
import os
import time
from typing import Any, Awaitable, Callable
from urllib.parse import quote

import aiohttp

from .. import env_config
from ..helpers.home_helpers import (
    extract_run_leg,
    fmt_myride_time,
    myride_get_field,
    parse_bus_telemetry_payload,
    parse_myride_dt_ny,
    parse_new_eta_event,
    parse_new_location_event,
    parse_students_and_runs_payload,
    parse_wkt_linestring,
)
from ..shared import _LOGGER

MYRIDE_PORTAL_URL = "https://myridek12.tylerapp.com"
MYRIDE_API_BASE = "https://myridek12.tylerapi.com"
MYRIDE_WS_BASE = "wss://myridek12.tylerapi.com"
MYRIDE_COGNITO_URL = "https://cognito-idp.us-east-1.amazonaws.com/"
# Public vendor-wide AWS Cognito User Pool & Web Client ID served by myridek12.tylerapp.com
# (shared across all districts; personal credentials stay strictly in /config/secrets.yaml
# and the district tenant is discovered dynamically via /api/user after login).
MYRIDE_COGNITO_POOL = "us-east-1_sfRczsC0e"
MYRIDE_COGNITO_CLIENT_ID = "3c5382gsq7g13djnejo98p2d98"
MYRIDE_CLIENT_VERSION = "2026.4.14"
MYRIDE_USER_AGENT = "myridek12"
# ASCII Record Separator (0x1E) terminates every JSON frame in SignalR hub protocol v1.
SIGNALR_RECORD_SEP = "\x1e"


# --- Secrets & AWS Cognito Authentication ---


def read_myride_secrets_sync(sec_path: str) -> dict[str, str]:
    """Read My Ride K-12 credentials from ``secrets.yaml`` with a line-parsing fallback.

    Attempts ``yaml.safe_load`` first; if YAML parsing fails (for example due to
    an unclosed quote elsewhere in ``secrets.yaml``), falls back to scanning
    ``key: value`` lines directly for the three My Ride keys.

    Args:
        sec_path: Filesystem path to Home Assistant's ``secrets.yaml``.

    Returns:
        Dictionary containing up to three stripped string keys: ``email``,
        ``password``, and ``refresh_token``. Returns ``{}`` when ``sec_path``
        does not exist or cannot be read.

    Note:
        Synchronous disk I/O intended to run in an executor thread.
    """
    if not os.path.isfile(sec_path):
        return {}
    # Primary path: parse secrets.yaml via PyYAML for clean handling of YAML quoting/escaping.
    try:
        import yaml

        with open(sec_path, "r", encoding="utf-8") as sf:
            s_data = yaml.safe_load(sf) or {}
        if isinstance(s_data, dict):
            return {
                "email": str(s_data.get("myride_email") or "").strip().strip('"').strip("'"),
                "password": str(s_data.get("myride_password") or "").strip().strip('"').strip("'"),
                "refresh_token": str(s_data.get("myride_refresh_token") or "").strip().strip('"').strip("'"),
            }
    except Exception:
        pass
    # Line-based fallback in case secrets.yaml has an unclosed quote
    fallback_keys = {
        "myride_email": "email",
        "myride_password": "password",
        "myride_refresh_token": "refresh_token",
    }
    res_sec: dict[str, str] = {}
    try:
        with open(sec_path, "r", encoding="utf-8") as sf:
            for line in sf:
                stripped = line.strip()
                if not stripped or stripped.startswith("#") or ":" not in stripped:
                    continue
                key_part, val_part = stripped.split(":", 1)
                dest_key = fallback_keys.get(key_part.strip())
                val_clean = val_part.strip().strip('"').strip("'")
                if dest_key and val_clean:
                    res_sec[dest_key] = val_clean
    except Exception:
        pass
    return res_sec


async def cognito_refresh_token(
    session: aiohttp.ClientSession,
    refresh_token: str,
    *,
    timeout: float = 10.0,
) -> dict[str, Any] | None:
    """Exchange an AWS Cognito refresh token for a fresh ``AuthenticationResult``.

    Calls ``AWSCognitoIdentityProviderService.InitiateAuth`` using the
    ``REFRESH_TOKEN_AUTH`` flow against the My Ride K-12 Cognito User Pool.

    Args:
        session: Active ``aiohttp.ClientSession`` for the HTTPS request.
        refresh_token: Cognito refresh token string from prior login or ``secrets.yaml``.
        timeout: Total HTTP request timeout in seconds.

    Returns:
        Cognito ``AuthenticationResult`` dictionary (guaranteed to contain a
        non-empty ``AccessToken``, and usually ``IdToken`` and ``ExpiresIn``),
        or ``None`` if refresh failed or did not yield an access token.
    """
    cog_h = {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
    }
    cog_p = {
        "AuthFlow": "REFRESH_TOKEN_AUTH",
        "ClientId": MYRIDE_COGNITO_CLIENT_ID,
        "AuthParameters": {"REFRESH_TOKEN": refresh_token},
    }
    async with session.post(
        MYRIDE_COGNITO_URL,
        headers=cog_h,
        json=cog_p,
        timeout=aiohttp.ClientTimeout(total=timeout),
    ) as rr:
        # Cognito returns Content-Type: application/x-amz-json-1.1, so disable aiohttp's strict MIME check.
        r_json = await rr.json(content_type=None)
        auth_r = r_json.get("AuthenticationResult") if isinstance(r_json, dict) else None
        if isinstance(auth_r, dict) and auth_r.get("AccessToken"):
            return auth_r
    return None


async def cognito_password_auth(
    session: aiohttp.ClientSession,
    username: str,
    password: str,
    *,
    timeout: float = 8.0,
) -> dict[str, Any]:
    """Perform AWS Cognito ``USER_PASSWORD_AUTH`` ``InitiateAuth`` for My Ride K-12.

    Args:
        session: Active ``aiohttp.ClientSession`` for the HTTPS request.
        username: Account login email/username.
        password: Account password.
        timeout: Total HTTP request timeout in seconds.

    Returns:
        Raw Cognito JSON response dict. On success without MFA this contains
        ``AuthenticationResult``; when MFA is required it contains
        ``ChallengeName`` and ``Session``; on failure it contains Cognito error
        fields (or ``{}`` for non-dict bodies).
    """
    cog_headers = {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
    }
    cog_payload = {
        "AuthFlow": "USER_PASSWORD_AUTH",
        "ClientId": MYRIDE_COGNITO_CLIENT_ID,
        "AuthParameters": {
            "USERNAME": username,
            "PASSWORD": password,
        },
    }
    async with session.post(
        MYRIDE_COGNITO_URL,
        headers=cog_headers,
        json=cog_payload,
        timeout=aiohttp.ClientTimeout(total=timeout),
    ) as c_resp:
        # Disable strict MIME check because AWS Cognito replies with application/x-amz-json-1.1.
        data = await c_resp.json(content_type=None)
        return data if isinstance(data, dict) else {}


async def cognito_respond_mfa(
    session: aiohttp.ClientSession,
    username: str,
    challenge_name: str,
    session_token: str,
    mfa_code: str,
    *,
    timeout: float = 8.0,
) -> dict[str, Any]:
    """Submit a one-time MFA code to AWS Cognito ``RespondToAuthChallenge``.

    Maps the Cognito ``challenge_name`` (``SOFTWARE_TOKEN_MFA``, ``EMAIL_OTP``,
    or SMS fallback) to its corresponding ``ChallengeResponses`` key.

    Args:
        session: Active ``aiohttp.ClientSession`` for the HTTPS request.
        username: Account login email/username matching the initial challenge.
        challenge_name: Cognito challenge identifier returned by ``InitiateAuth``.
        session_token: Opaque Cognito ``Session`` string from ``InitiateAuth``.
        mfa_code: User-provided OTP/TOTP verification code.
        timeout: Total HTTP request timeout in seconds.

    Returns:
        Raw Cognito JSON response dict (containing ``AuthenticationResult`` on
        success, or Cognito error metadata / ``{}`` on failure).
    """
    cog_headers = {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.RespondToAuthChallenge",
    }
    # Select the challenge-specific response field expected by Cognito's RespondToAuthChallenge API.
    resp_key = (
        "SOFTWARE_TOKEN_MFA_CODE"
        if challenge_name == "SOFTWARE_TOKEN_MFA"
        else ("EMAIL_OTP_CODE" if challenge_name == "EMAIL_OTP" else "SMS_MFA_CODE")
    )
    cog_payload = {
        "ChallengeName": challenge_name,
        "ClientId": MYRIDE_COGNITO_CLIENT_ID,
        "Session": session_token,
        "ChallengeResponses": {
            "USERNAME": username,
            resp_key: mfa_code,
        },
    }
    async with session.post(
        MYRIDE_COGNITO_URL,
        headers=cog_headers,
        json=cog_payload,
        timeout=aiohttp.ClientTimeout(total=timeout),
    ) as c_resp:
        # Disable strict MIME check because AWS Cognito replies with application/x-amz-json-1.1.
        data = await c_resp.json(content_type=None)
        return data if isinstance(data, dict) else {}


# --- REST API Headers & Data Fetchers ---


def build_rest_headers(bearer: str, tenant_id: str = "") -> dict[str, str]:
    """Build standard My Ride K-12 REST v2 HTTP request headers.

    Args:
        bearer: Cognito Bearer token (AccessToken or IdToken).
        tenant_id: Optional district ``x-tenant-id`` GUID; omitted when empty.

    Returns:
        Header dictionary populated with My Ride web client metadata,
        ``Authorization``, and (when provided) ``x-tenant-id``.
    """
    headers: dict[str, str] = {
        "x-version": "2.0",
        "x-client-version": MYRIDE_CLIENT_VERSION,
        "x-device-type": "Web",
        "x-client-language": "en-US",
        "Origin": MYRIDE_PORTAL_URL,
        "Referer": f"{MYRIDE_PORTAL_URL}/",
        "Authorization": f"Bearer {bearer}",
        "User-Agent": MYRIDE_USER_AGENT,
    }
    if tenant_id:
        headers["x-tenant-id"] = tenant_id
    return headers


def build_signalr_headers(access_token: str, tenant_id: str) -> dict[str, str]:
    """Build HTTP headers required for SignalR ``livevehiclehub`` negotiation and WebSocket upgrade.

    Args:
        access_token: Cognito Bearer access token.
        tenant_id: District tenant GUID required by ``livevehiclehub``.

    Returns:
        Header dictionary tailored for Tyler's SignalR hub negotiation and WS connect.
    """
    return {
        "Authorization": f"Bearer {access_token}",
        "x-device-type": "browser",
        "x-client-version": MYRIDE_CLIENT_VERSION,
        "User-Agent": MYRIDE_USER_AGENT,
        "x-tenant-id": tenant_id,
    }


async def fetch_user_tenant(
    session: aiohttp.ClientSession,
    api_headers: dict[str, str],
    *,
    id_tok: str = "",
    bearer: str = "",
    timeout: float = 8.0,
) -> tuple[str, str]:
    """Query ``/api/user`` to discover the district ``tenant_id`` and district name.

    Side effects:
        Mutates ``api_headers`` in place: swaps ``Authorization`` to ``id_tok``
        if the initial request returns HTTP 401 and ``id_tok`` differs from
        ``bearer``, and sets ``api_headers["x-tenant-id"]`` once a tenant GUID
        is extracted.

    Args:
        session: Active ``aiohttp.ClientSession`` for the REST request.
        api_headers: Mutable My Ride REST headers dict (from ``build_rest_headers``).
        id_tok: Optional Cognito IdToken used as a 401 fallback on districts that
            require IdToken instead of AccessToken.
        bearer: The token currently placed in ``api_headers["Authorization"]``.
        timeout: Request timeout in seconds.

    Returns:
        Tuple ``(tenant_id, district_name)``, defaulting to ``("", "")`` when
        unavailable or on network/parse error.
    """
    tenant_id = ""
    district = ""
    try:
        async with session.get(f"{MYRIDE_API_BASE}/api/user", headers=api_headers, timeout=timeout) as ur:
            # Some Tyler districts validate the Cognito IdToken rather than AccessToken on /api/user.
            if ur.status == 401 and id_tok and bearer != id_tok:
                api_headers["Authorization"] = f"Bearer {id_tok}"
                async with session.get(f"{MYRIDE_API_BASE}/api/user", headers=api_headers, timeout=timeout) as ur2:
                    if ur2.status == 200:
                        u_data = await ur2.json(content_type=None)
                    else:
                        u_data = None
            elif ur.status == 200:
                u_data = await ur.json(content_type=None)
            else:
                u_data = None

            if isinstance(u_data, dict):
                # Prefer the first group entry (groupGuid + district name), handling PascalCase/camelCase variants.
                groups_arr = u_data.get("groups") or u_data.get("Groups") or []
                if isinstance(groups_arr, list) and groups_arr and isinstance(groups_arr[0], dict):
                    tenant_id = str(
                        groups_arr[0].get("groupGuid") or groups_arr[0].get("GroupGuid") or ""
                    ).strip()
                    district = str(groups_arr[0].get("name") or groups_arr[0].get("Name") or "").strip()
                # Fall back to top-level tenant/district GUID fields when groups[] is absent or empty.
                if not tenant_id:
                    tenant_id = str(
                        u_data.get("districtId")
                        or u_data.get("DistrictId")
                        or u_data.get("tenantId")
                        or u_data.get("TenantId")
                        or u_data.get("districtGuid")
                        or u_data.get("parentPortalDistrictGuid")
                        or ""
                    ).strip()
                if tenant_id:
                    api_headers["x-tenant-id"] = tenant_id
    except Exception:
        pass
    return tenant_id, district


async def fetch_students_and_runs(
    session: aiohttp.ClientSession,
    api_headers: dict[str, str],
    *,
    home_lat: float | None = None,
    home_lon: float | None = None,
    cfg: dict[str, Any] | None = None,
    timeout: float = 10.0,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[int, dict[str, Any]]]:
    """Fetch ``/api/student`` and parse linked students, bus stops, and run geometry.

    Args:
        session: Active ``aiohttp.ClientSession`` for the REST request.
        api_headers: Authenticated My Ride REST headers (including ``x-tenant-id``).
        home_lat: Optional home latitude override for stop-distance calculations
            (defaults to ``env_config.HOME_LAT``).
        home_lon: Optional home longitude override for stop-distance calculations
            (defaults to ``env_config.HOME_LON``).
        cfg: Optional household/school configuration dictionary forwarded to
            ``parse_students_and_runs_payload``.
        timeout: Request timeout in seconds.

    Returns:
        Three-tuple ``(students, runs, run_map_by_id)`` produced by
        ``parse_students_and_runs_payload``, or ``([], [], {})`` on HTTP or parse
        failure.
    """
    eff_home_lat = env_config.HOME_LAT if home_lat is None else home_lat
    eff_home_lon = env_config.HOME_LON if home_lon is None else home_lon
    try:
        async with session.get(f"{MYRIDE_API_BASE}/api/student", headers=api_headers, timeout=timeout) as sr:
            if sr.status == 200:
                s_data = await sr.json(content_type=None)
                return parse_students_and_runs_payload(
                    s_data,
                    home_lat=eff_home_lat,
                    home_lon=eff_home_lon,
                    cfg=cfg,
                )
    except Exception as st_err:
        _LOGGER.debug("My Ride K-12 /api/student parse error: %s", st_err)
    return [], [], {}


async def fetch_bus_telemetry_fallback(
    session: aiohttp.ClientSession,
    api_headers: dict[str, str],
    *,
    timeout: float = 4.0,
) -> dict[str, dict[str, Any]]:
    """Query the legacy ``/api/bus`` REST endpoint as a silent fallback when SignalR is offline.

    Args:
        session: Active ``aiohttp.ClientSession`` for the REST request.
        api_headers: Authenticated My Ride REST headers; copied internally so
            ``x-version`` can be stripped without mutating the caller's dict.
        timeout: Request timeout in seconds.

    Returns:
        Parsed bus telemetry dictionary keyed by bus/vehicle identifier from
        ``parse_bus_telemetry_payload``, or ``{}`` if unsupported or unreachable.
    """
    try:
        bus_headers = dict(api_headers)
        # /api/bus is a legacy unversioned endpoint that rejects the x-version: 2.0 header.
        bus_headers.pop("x-version", None)
        async with session.get(f"{MYRIDE_API_BASE}/api/bus", headers=bus_headers, timeout=timeout) as br:
            if br.status == 200:
                b_data = await br.json(content_type=None)
                return parse_bus_telemetry_payload(b_data)
    except Exception:
        pass
    return {}


# --- SignalR Live Vehicle WebSocket Transport ---


async def negotiate_signalr_ws(
    session: aiohttp.ClientSession,
    tenant_id: str,
    access_tok: str,
    *,
    refresh_tok: str = "",
    id_tok: str = "",
    on_tokens_refreshed: Callable[[str, str, int], Awaitable[None]] | None = None,
    timeout: float = 10.0,
) -> tuple[str, dict[str, str], str, int | None]:
    """Negotiate a My Ride K-12 SignalR ``livevehiclehub`` connection token.

    POSTs to ``/livevehiclehub/negotiate`` to obtain a connection token/ID and
    builds the upgraded ``wss://`` URL. When the initial negotiation returns
    HTTP 401 and ``refresh_tok`` is available, refreshes Cognito tokens once,
    invokes ``on_tokens_refreshed`` (if supplied), and retries the POST.

    Args:
        session: Active ``aiohttp.ClientSession`` for negotiation and refresh calls.
        tenant_id: District tenant GUID passed in both query string and headers.
        access_tok: Current Cognito Bearer access token.
        refresh_tok: Optional Cognito refresh token for single 401 retry.
        id_tok: Existing Cognito IdToken preserved if Cognito omits ``IdToken`` on refresh.
        on_tokens_refreshed: Optional async callback ``(access_tok, id_tok, exp_epoch)``
            invoked after a successful 401 token refresh so callers can persist tokens.
        timeout: Total HTTP timeout in seconds per request.

    Returns:
        Four-tuple ``(ws_url, headers, active_access_tok, refreshed_exp_ts_or_none)``
        ready to pass to ``stream_signalr_livevehiclehub``.

    Note:
        Raises ``RuntimeError`` when negotiation fails (``negotiate_http_<status>``,
        ``negotiate_retry_http_<status>``) or returns no ``connectionToken``/``connectionId``.
    """
    headers = build_signalr_headers(access_tok, tenant_id)
    neg_url = f"{MYRIDE_API_BASE}/livevehiclehub/negotiate?x-tenant-id={quote(tenant_id)}"
    refreshed_exp: int | None = None

    async with session.post(neg_url, headers=headers, timeout=aiohttp.ClientTimeout(total=timeout)) as nresp:
        # On 401 with a refresh token, mint a fresh Cognito access token and retry negotiation once.
        if nresp.status == 401 and refresh_tok:
            ar = await cognito_refresh_token(session, refresh_tok, timeout=timeout)
            if isinstance(ar, dict) and ar.get("AccessToken"):
                access_tok = str(ar["AccessToken"])
                new_id_tok = str(ar.get("IdToken") or id_tok)
                refreshed_exp = int(time.time()) + int(ar.get("ExpiresIn") or 3600)
                if on_tokens_refreshed is not None:
                    await on_tokens_refreshed(access_tok, new_id_tok, refreshed_exp)
                headers["Authorization"] = f"Bearer {access_tok}"
            async with session.post(neg_url, headers=headers, timeout=aiohttp.ClientTimeout(total=timeout)) as nresp2:
                if nresp2.status != 200:
                    raise RuntimeError(f"negotiate_retry_http_{nresp2.status}")
                neg_data = await nresp2.json(content_type=None)
        elif nresp.status != 200:
            raise RuntimeError(f"negotiate_http_{nresp.status}")
        else:
            neg_data = await nresp.json(content_type=None)

    # ASP.NET Core SignalR returns connectionToken (v2+) or connectionId (legacy).
    conn_tok = str((neg_data or {}).get("connectionToken") or (neg_data or {}).get("connectionId") or "").strip()
    if not conn_tok:
        raise RuntimeError("missing_connection_token")

    ws_url = f"{MYRIDE_WS_BASE}/livevehiclehub?x-tenant-id={quote(tenant_id)}&id={quote(conn_tok)}"
    return ws_url, headers, access_tok, refreshed_exp


async def stream_signalr_livevehiclehub(
    session: aiohttp.ClientSession,
    ws_url: str,
    headers: dict[str, str],
    *,
    ny_tz: Any,
    should_disconnect: Callable[[], bool],
    on_connected: Callable[[], None],
    on_message_ts: Callable[[int], None],
    on_location: Callable[[dict[str, Any]], None],
    on_eta: Callable[[dict[str, Any]], None],
) -> None:
    """Connect to My Ride K-12 SignalR ``livevehiclehub`` and stream parsed telemetry events.

    Upgrades to WebSocket, sends the ``0x1E``-terminated SignalR JSON v1
    handshake, echoes SignalR keepalive pings (type 6), and dispatches type 1
    ``NewLocation`` and ``NewETA`` invocations until ``should_disconnect()``
    returns ``True`` or the socket closes/errors.

    Args:
        session: Active ``aiohttp.ClientSession`` for the WebSocket connection.
        ws_url: Negotiated ``wss://`` hub URL (from ``negotiate_signalr_ws``).
        headers: SignalR WebSocket headers (from ``negotiate_signalr_ws``).
        ny_tz: Timezone object used to timestamp parsed bus location/ETA events.
        should_disconnect: Zero-arg predicate checked on every incoming message;
            returning ``True`` exits the receive loop cleanly.
        on_connected: Callback invoked immediately after sending the JSON handshake.
        on_message_ts: Callback receiving the Unix epoch seconds of every valid
            JSON frame received from the hub.
        on_location: Callback receiving normalized ``NewLocation`` event dicts.
        on_eta: Callback receiving normalized ``NewETA`` event dicts.

    Returns:
        None. Returns when the WebSocket closes, errors, or ``should_disconnect``
        signals termination.
    """
    async with session.ws_connect(ws_url, headers=headers, heartbeat=20.0, timeout=15.0) as ws:
        # Send the mandatory SignalR JSON protocol v1 handshake before receiving hub frames.
        await ws.send_str('{"protocol":"json","version":1}' + SIGNALR_RECORD_SEP)
        on_connected()

        async for msg in ws:
            # Exit cleanly if the caller requested shutdown (e.g. outside bus hours or HA stopping).
            if should_disconnect():
                break

            if msg.type == aiohttp.WSMsgType.TEXT:
                # Multiple SignalR JSON frames can arrive coalesced in a single WebSocket text message.
                for part in msg.data.split(SIGNALR_RECORD_SEP):
                    if not part:
                        continue
                    try:
                        pkt = json.loads(part)
                    except Exception:
                        continue
                    if not isinstance(pkt, dict):
                        continue
                    on_message_ts(int(time.time()))
                    m_type = pkt.get("type")
                    if m_type == 6:
                        # Type 6 is SignalR Ping; echo back immediately to keep the hub session alive.
                        try:
                            await ws.send_str('{"type":6}' + SIGNALR_RECORD_SEP)
                        except Exception:
                            pass
                    elif m_type == 1:
                        # Type 1 is a server-to-client Invocation carrying NewLocation or NewETA telemetry.
                        target = str(pkt.get("target") or "")
                        args = pkt.get("arguments") or []
                        if not args or not isinstance(args[0], dict):
                            continue
                        payload = args[0]
                        now_ep = time.time()
                        now_ny_ev = datetime.datetime.now(ny_tz)
                        if target == "NewLocation":
                            rec = parse_new_location_event(payload, ny_tz, now_ny_ev, now_ep)
                            if rec is not None:
                                on_location(rec)
                        elif target == "NewETA":
                            eta_rec = parse_new_eta_event(payload, ny_tz, now_ny_ev, now_ep)
                            if eta_rec is not None:
                                on_eta(eta_rec)

            elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                # Stop streaming on remote close or transport error so the supervisor can reconnect.
                break


__all__ = [
    "MYRIDE_API_BASE",
    "MYRIDE_CLIENT_VERSION",
    "MYRIDE_COGNITO_CLIENT_ID",
    "MYRIDE_COGNITO_POOL",
    "MYRIDE_COGNITO_URL",
    "MYRIDE_PORTAL_URL",
    "MYRIDE_USER_AGENT",
    "MYRIDE_WS_BASE",
    "SIGNALR_RECORD_SEP",
    "build_rest_headers",
    "build_signalr_headers",
    "cognito_password_auth",
    "cognito_refresh_token",
    "cognito_respond_mfa",
    "extract_run_leg",
    "fetch_bus_telemetry_fallback",
    "fetch_students_and_runs",
    "fetch_user_tenant",
    "fmt_myride_time",
    "myride_get_field",
    "negotiate_signalr_ws",
    "parse_bus_telemetry_payload",
    "parse_myride_dt_ny",
    "parse_new_eta_event",
    "parse_new_location_event",
    "parse_students_and_runs_payload",
    "parse_wkt_linestring",
    "read_myride_secrets_sync",
    "stream_signalr_livevehiclehub",
]
