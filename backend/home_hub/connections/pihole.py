"""Pi-hole v6 REST API connector for Home Hub.

Supports primary and secondary Pi-hole v6 FTL nodes over HTTP/HTTPS (`ssl=False`
for self-signed LAN certificates) using app-password authentication (`POST /api/auth`)
with cached `X-FTL-SID` / `X-FTL-CSRF` session headers and automatic 401 refresh.

Endpoints used:
- Auth: `/api/auth`
- Telemetry: `/api/stats/summary`, `/api/dns/blocking`, `/api/stats/top_domains`,
  `/api/stats/top_clients`, `/api/info/version`, `/api/info/system`,
  `/api/history`, `/api/queries`, `/api/network/devices`
- Controls: `POST /api/dns/blocking`, `POST /api/domains/{allow,deny}/exact`,
  `DELETE /api/domains/allow/exact/{domain}`
"""

from __future__ import annotations

import asyncio
import time
from typing import Any
from urllib.parse import quote as _url_quote

import aiohttp
from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.network_helpers import (
    extract_url_host_port,
    get_active_temp_allows,
    normalize_pihole_history,
    normalize_pihole_recent_blocked,
    normalize_pihole_system,
    normalize_pihole_top_blocked,
    normalize_pihole_top_clients,
    normalize_pihole_versions,
)
from ..shared import _LOGGER, _pooled_session

DEFAULT_PIHOLE_PRIMARY_URL = env_config.PIHOLE_PRIMARY_URL
DEFAULT_PIHOLE_SECONDARY_URL = env_config.PIHOLE_SECONDARY_URL


# --- Reachability & Session Auth ---


async def probe_host(host: str, ports: list[int], timeout: float = 1.6) -> dict[str, Any]:
    """Perform a TCP reachability and round-trip latency probe across candidate ports.

    Args:
        host: Hostname or IP address to probe.
        ports: Ordered list of TCP ports to attempt until one connects.
        timeout: Per-port connection timeout in seconds.

    Returns:
        Dict with keys ``online`` (bool), ``latency_ms`` (float | None), and ``port`` (int | None).

    Notes:
        Short-circuits on the first responsive port and closes the socket cleanly.
    """
    for port in ports:
        t0 = time.monotonic()
        try:
            _reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
            rtt_ms = round((time.monotonic() - t0) * 1000.0, 1)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return {"online": True, "latency_ms": rtt_ms, "port": port}
        except Exception:
            continue
    return {"online": False, "latency_ms": None, "port": None}


async def pihole_auth(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    sessions_cache: dict[str, dict[str, Any]],
    force: bool = False,
) -> tuple[dict[str, str], str | None]:
    """Authenticate against Pi-hole v6 `/api/auth` and cache SID/CSRF headers.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict with ``id``, ``url``, and optional ``password``.
        sessions_cache: Mutable per-node cache mapping node IDs to ``url``, ``sid``, ``csrf``,
            and ``expires`` epoch timestamps.
        force: When True, bypasses the cached session and requests a fresh FTL token.

    Returns:
        Tuple ``(headers, error)`` where ``headers`` maps ``X-FTL-SID`` and/or ``X-FTL-CSRF``
        on success (empty dict for passwordless nodes or failures) and ``error`` is ``None``
        or an error message string.

    Notes:
        Reuses cached sessions while at least 30s remain before expiry and trims 45s off the
        server-reported validity window to renew proactively. Disables TLS verification
        (``ssl=False``) for self-signed LAN certificates.
    """
    ph_id = str(ph.get("id") or "pihole")
    base_url = str(ph.get("url") or "").rstrip("/")
    pw = str(ph.get("password") or "")
    now_ts = time.time()
    cached = sessions_cache.get(ph_id)
    # Require a 30s buffer before expiry so requests do not race FTL session eviction.
    if not force and cached and cached.get("url") == base_url and float(cached.get("expires", 0)) > now_ts + 30:
        hdrs: dict[str, str] = {}
        if cached.get("sid"):
            hdrs["X-FTL-SID"] = str(cached["sid"])
        if cached.get("csrf"):
            hdrs["X-FTL-CSRF"] = str(cached["csrf"])
        return hdrs, None

    # Allow passwordless Pi-hole setups to proceed without calling /api/auth.
    if not pw:
        return {}, None

    try:
        async with session.post(
            f"{base_url}/api/auth",
            json={"password": pw},
            timeout=aiohttp.ClientTimeout(total=3.5),
            ssl=False,
        ) as resp:
            data = await resp.json(content_type=None)
            sess_obj = data.get("session") if isinstance(data, dict) else None
            if resp.status == 200 and isinstance(sess_obj, dict) and sess_obj.get("valid"):
                sid = str(sess_obj.get("sid") or "")
                csrf = str(sess_obj.get("csrf") or "")
                validity = float(sess_obj.get("validity") or 1800)
                sessions_cache[ph_id] = {
                    "url": base_url,
                    "sid": sid,
                    "csrf": csrf,
                    # Trim 45s off server-reported validity to renew proactively.
                    "expires": now_ts + max(60.0, validity - 45.0),
                }
                hdrs = {}
                if sid:
                    hdrs["X-FTL-SID"] = sid
                if csrf:
                    hdrs["X-FTL-CSRF"] = csrf
                return hdrs, None
            msg = (sess_obj.get("message") if isinstance(sess_obj, dict) else None) or f"Auth HTTP {resp.status}"
            return {}, str(msg)
    except Exception as err:
        return {}, str(err)


async def pihole_get_json(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    path: str,
    hdrs: dict[str, str],
) -> tuple[int, Any]:
    """Perform a GET JSON request against a Pi-hole v6 instance.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict containing ``url``.
        path: API path (including leading slash and optional query string).
        hdrs: Request headers (typically ``X-FTL-SID`` / ``X-FTL-CSRF``).

    Returns:
        Tuple ``(status_code, body)`` where ``body`` is the decoded JSON payload (or ``None``
        if decoding fails). Returns ``(0, {"error": <msg>})`` on transport exceptions.

    Notes:
        Uses ``ssl=False`` for self-signed LAN TLS and ``content_type=None`` to tolerate
        non-standard JSON MIME types.
    """
    base_url = str(ph.get("url") or "").rstrip("/")
    try:
        async with session.get(
            f"{base_url}{path}",
            headers=hdrs,
            timeout=aiohttp.ClientTimeout(total=3.5),
            ssl=False,
        ) as resp:
            try:
                body = await resp.json(content_type=None)
            except Exception:
                # Non-JSON error bodies still return their HTTP status for caller handling.
                body = None
            return resp.status, body
    except Exception as err:
        return 0, {"error": str(err)}


# --- Telemetry Polling ---


async def poll_pihole(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    sessions_cache: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Poll a Pi-hole v6 node for summary, blocking status, top lists, versions, system, history, and live feed.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict with ``id``, ``name``, ``url``, and optional ``password``.
        sessions_cache: Mutable session cache passed through to ``pihole_auth``.

    Returns:
        Dict with keys ``id``, ``name``, ``url``, ``host``, ``has_password``, ``online``,
        ``latency_ms``, ``authenticated``, ``auth_required``, ``error``, ``blocking``,
        ``timer``, ``summary``, ``top_blocked``, ``top_clients``, ``versions``, ``system``,
        plus ``history`` and ``recent_blocked`` once authenticated.

    Notes:
        Performs a fast TCP reachability probe before HTTP calls, retries once with a forced
        auth refresh on HTTP 401 (e.g., after an FTL restart), and fans out the remaining 7
        telemetry endpoints concurrently via ``asyncio.gather(..., return_exceptions=True)``.
    """
    ph_id = str(ph.get("id") or "pihole")
    base_url = str(ph.get("url") or "").rstrip("/")
    has_pw = bool(str(ph.get("password") or "").strip())
    host_only, probe_port = extract_url_host_port(base_url)

    # Fast TCP probe avoids burning full HTTP timeouts on unreachable secondary nodes.
    probe = await probe_host(host_only, [probe_port])
    out: dict[str, Any] = {
        "id": ph_id,
        "name": str(ph.get("name") or ph_id),
        "url": base_url,
        "host": host_only,
        "has_password": has_pw,
        "online": probe["online"],
        "latency_ms": probe["latency_ms"],
        "authenticated": False,
        "auth_required": False,
        "error": None,
        "blocking": None,
        "timer": None,
        "summary": None,
        "top_blocked": [],
        "top_clients": [],
        "versions": None,
        "system": None,
    }
    if not probe["online"]:
        out["error"] = "Host unreachable"
        return out

    hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=False)
    if auth_err:
        out["auth_required"] = True
        out["error"] = auth_err
        return out

    # Validate the cached SID on /stats/summary first; refresh once on 401 (e.g. after FTL restart).
    st_code, summary = await pihole_get_json(session, ph, "/api/stats/summary", hdrs)
    if st_code == 401 and has_pw:
        sessions_cache.pop(ph_id, None)
        hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=True)
        if auth_err:
            out["auth_required"] = True
            out["error"] = auth_err
            return out
        st_code, summary = await pihole_get_json(session, ph, "/api/stats/summary", hdrs)

    if st_code == 401:
        out["auth_required"] = True
        out["error"] = "App password required"
        return out
    if st_code != 200 or not isinstance(summary, dict):
        out["error"] = f"Pi-hole API error (HTTP {st_code})"
        return out

    out["authenticated"] = True
    out["summary"] = summary

    # Fan out remaining telemetry calls in parallel so one slow endpoint does not stall the rest.
    blk_res, top_d_res, top_c_res, ver_res, sys_res, hist_res, qry_res = await asyncio.gather(
        pihole_get_json(session, ph, "/api/dns/blocking", hdrs),
        pihole_get_json(session, ph, "/api/stats/top_domains?blocked=true&count=8", hdrs),
        pihole_get_json(session, ph, "/api/stats/top_clients?count=6", hdrs),
        pihole_get_json(session, ph, "/api/info/version", hdrs),
        pihole_get_json(session, ph, "/api/info/system", hdrs),
        pihole_get_json(session, ph, "/api/history", hdrs),
        pihole_get_json(session, ph, "/api/queries?length=80", hdrs),
        return_exceptions=True,
    )

    # Normalize each endpoint defensively so partial failures leave other metrics intact.
    if isinstance(blk_res, tuple) and blk_res[0] == 200 and isinstance(blk_res[1], dict):
        out["blocking"] = blk_res[1].get("blocking")
        out["timer"] = blk_res[1].get("timer")
    if isinstance(top_d_res, tuple) and top_d_res[0] == 200 and isinstance(top_d_res[1], dict):
        out["top_blocked"] = normalize_pihole_top_blocked(top_d_res[1].get("domains"), limit=8)
    if isinstance(top_c_res, tuple) and top_c_res[0] == 200 and isinstance(top_c_res[1], dict):
        out["top_clients"] = normalize_pihole_top_clients(top_c_res[1].get("clients"), limit=6)
    if isinstance(ver_res, tuple) and ver_res[0] == 200 and isinstance(ver_res[1], dict):
        out["versions"] = normalize_pihole_versions(ver_res[1].get("version"))
    if isinstance(sys_res, tuple) and sys_res[0] == 200 and isinstance(sys_res[1], dict):
        out["system"] = normalize_pihole_system(sys_res[1].get("system"))
    out["history"] = (
        normalize_pihole_history(hist_res[1].get("history"))
        if isinstance(hist_res, tuple) and hist_res[0] == 200 and isinstance(hist_res[1], dict)
        else []
    )
    out["recent_blocked"] = (
        normalize_pihole_recent_blocked(qry_res[1].get("queries"), out["name"], ph_id, limit=25)
        if isinstance(qry_res, tuple) and qry_res[0] == 200 and isinstance(qry_res[1], dict)
        else []
    )
    return out


async def fetch_pihole_network_devices(
    session: aiohttp.ClientSession,
    piholes: list[dict[str, Any]],
    sessions_cache: dict[str, dict[str, Any]],
    domain_data: dict[str, Any],
    cache_ttl: float = 180.0,
) -> list[dict[str, Any]]:
    """Fetch Pi-hole v6 `/api/network/devices` across instances with TTL caching.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        piholes: List of Pi-hole node configuration dicts to query.
        sessions_cache: Mutable session cache passed to ``pihole_auth``.
        domain_data: Mutable HA domain state dict storing ``pihole_netdevs_cache``.
        cache_ttl: Cache lifetime in seconds before refreshing from Pi-hole FTL.

    Returns:
        Shallow copy of the aggregated list of raw Pi-hole network device dicts.

    Notes:
        Updates ``domain_data["pihole_netdevs_cache"]`` in place when stale and silently
        skips nodes that fail authentication or return non-200 responses.
    """
    # Cache ARP/client table across polls to minimize FTL SQLite reads.
    nd_cache = domain_data.get("pihole_netdevs_cache") or {}
    if time.time() - float(nd_cache.get("ts") or 0) > cache_ttl:
        ph_nd_list: list[dict[str, Any]] = []
        for ph in piholes:
            hdrs_nd, err_nd = await pihole_auth(session, ph, sessions_cache, force=False)
            if err_nd:
                continue
            sc_nd, body_nd = await pihole_get_json(session, ph, "/api/network/devices?max_addresses=25", hdrs_nd)
            if sc_nd == 200 and isinstance(body_nd, dict) and isinstance(body_nd.get("devices"), list):
                ph_nd_list.extend(body_nd["devices"])
        nd_cache = {"ts": time.time(), "devices": ph_nd_list}
        domain_data["pihole_netdevs_cache"] = nd_cache
    return list(nd_cache.get("devices") or [])


# --- Blocking & Domain Rule Controls ---


async def set_pihole_blocking(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    sessions_cache: dict[str, dict[str, Any]],
    enable_blk: bool,
    timer_val: int | None = None,
) -> dict[str, Any]:
    """Enable or pause DNS blocking on a single Pi-hole v6 instance.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict with ``id``, ``url``, and optional ``password``.
        sessions_cache: Mutable session cache passed to ``pihole_auth``.
        enable_blk: True to enable blocking; False to disable/pause blocking.
        timer_val: Optional pause duration in seconds (ignored when ``enable_blk`` is True).

    Returns:
        Dict containing ``id`` and ``ok`` (bool), plus ``status`` and ``data`` on HTTP
        completion or ``error`` on authentication/transport failure.

    Notes:
        Retries once with a forced session refresh if Pi-hole returns HTTP 401.
    """
    ph_id = str(ph.get("id") or "pihole")
    base_url = str(ph.get("url") or "").rstrip("/")
    hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=False)
    if auth_err:
        return {"id": ph_id, "ok": False, "error": auth_err}
    # Always clear timer when re-enabling blocking so FTL does not preserve a pause countdown.
    body = {"blocking": enable_blk, "timer": None if enable_blk else timer_val}
    try:
        async with session.post(
            f"{base_url}/api/dns/blocking",
            headers=hdrs,
            json=body,
            timeout=aiohttp.ClientTimeout(total=4.0),
            ssl=False,
        ) as resp:
            # Refresh SID/CSRF once if FTL invalidated the cached session.
            if resp.status == 401 and ph.get("password"):
                sessions_cache.pop(ph_id, None)
                hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=True)
                if auth_err:
                    return {"id": ph_id, "ok": False, "error": auth_err}
                async with session.post(
                    f"{base_url}/api/dns/blocking",
                    headers=hdrs,
                    json=body,
                    timeout=aiohttp.ClientTimeout(total=4.0),
                    ssl=False,
                ) as resp2:
                    d2 = await resp2.json(content_type=None)
                    return {"id": ph_id, "ok": resp2.status == 200, "status": resp2.status, "data": d2}
            d1 = await resp.json(content_type=None)
            return {"id": ph_id, "ok": resp.status == 200, "status": resp.status, "data": d1}
    except Exception as err:
        return {"id": ph_id, "ok": False, "error": str(err)}


async def delete_pihole_allow_domain(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    sessions_cache: dict[str, dict[str, Any]],
    target_dom: str,
) -> dict[str, Any]:
    """Remove an exact allow-list domain rule from a single Pi-hole v6 instance.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict with ``id``, ``url``, and optional ``password``.
        sessions_cache: Mutable session cache passed to ``pihole_auth``.
        target_dom: Exact domain name to delete from the allow list.

    Returns:
        Dict containing ``id``, ``ok`` (bool), and either ``status`` (int) or ``error`` (str).

    Notes:
        URL-encodes ``target_dom``, retries once on HTTP 401, and treats HTTP 404 as success
        so multi-node revocations remain idempotent.
    """
    ph_id = str(ph.get("id") or "pihole")
    base_url = str(ph.get("url") or "").rstrip("/")
    hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=False)
    if auth_err:
        return {"id": ph_id, "ok": False, "error": auth_err}
    endpoint = f"{base_url}/api/domains/allow/exact/{_url_quote(target_dom, safe='')}"
    try:
        async with session.delete(
            endpoint,
            headers=hdrs,
            timeout=aiohttp.ClientTimeout(total=4.0),
            ssl=False,
        ) as resp:
            # Refresh SID/CSRF once if FTL invalidated the cached session.
            if resp.status == 401 and ph.get("password"):
                sessions_cache.pop(ph_id, None)
                hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=True)
                if auth_err:
                    return {"id": ph_id, "ok": False, "error": auth_err}
                async with session.delete(
                    endpoint,
                    headers=hdrs,
                    timeout=aiohttp.ClientTimeout(total=4.0),
                    ssl=False,
                ) as resp2:
                    # Treat 404 as success so dual-node removal stays idempotent.
                    return {"id": ph_id, "ok": resp2.status in (200, 204, 404), "status": resp2.status}
            return {"id": ph_id, "ok": resp.status in (200, 204, 404), "status": resp.status}
    except Exception as err:
        return {"id": ph_id, "ok": False, "error": str(err)}


async def add_pihole_domain(
    session: aiohttp.ClientSession,
    ph: dict[str, Any],
    sessions_cache: dict[str, dict[str, Any]],
    list_type: str,
    dom: str,
    comment_txt: str,
) -> dict[str, Any]:
    """Add an exact allow or deny domain rule to a single Pi-hole v6 instance.

    Args:
        session: Shared ``aiohttp.ClientSession`` for HTTP/HTTPS calls.
        ph: Pi-hole node config dict with ``id``, ``url``, and optional ``password``.
        sessions_cache: Mutable session cache passed to ``pihole_auth``.
        list_type: Pi-hole domain list type (``"allow"`` or ``"deny"``).
        dom: Exact domain name to add.
        comment_txt: Human-readable rule comment stored in Pi-hole gravity/domain DB.

    Returns:
        Dict containing ``id`` and ``ok`` (bool), plus ``status`` and ``data`` on HTTP
        completion or ``error`` on authentication/transport failure.

    Notes:
        Retries once with a forced auth refresh on HTTP 401 and treats HTTP 200/201 as success.
    """
    ph_id = str(ph.get("id") or "pihole")
    base_url = str(ph.get("url") or "").rstrip("/")
    hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=False)
    if auth_err:
        return {"id": ph_id, "ok": False, "error": auth_err}
    body = {"domain": dom, "comment": comment_txt, "enabled": True}
    endpoint = f"{base_url}/api/domains/{list_type}/exact"
    try:
        async with session.post(
            endpoint,
            headers=hdrs,
            json=body,
            timeout=aiohttp.ClientTimeout(total=4.0),
            ssl=False,
        ) as resp:
            # Refresh SID/CSRF once if FTL invalidated the cached session.
            if resp.status == 401 and ph.get("password"):
                sessions_cache.pop(ph_id, None)
                hdrs, auth_err = await pihole_auth(session, ph, sessions_cache, force=True)
                if auth_err:
                    return {"id": ph_id, "ok": False, "error": auth_err}
                async with session.post(
                    endpoint,
                    headers=hdrs,
                    json=body,
                    timeout=aiohttp.ClientTimeout(total=4.0),
                    ssl=False,
                ) as resp2:
                    d2 = await resp2.json(content_type=None)
                    return {"id": ph_id, "ok": resp2.status in (200, 201), "status": resp2.status, "data": d2}
            d1 = await resp.json(content_type=None)
            return {"id": ph_id, "ok": resp.status in (200, 201), "status": resp.status, "data": d1}
    except Exception as err:
        return {"id": ph_id, "ok": False, "error": str(err)}


async def apply_pihole_domain_rule(
    hass: HomeAssistant,
    piholes: list[dict[str, Any]],
    sessions_cache: dict[str, dict[str, Any]],
    domain_data: dict[str, Any],
    op: str,
    dom: str,
    ttl_sec: int = 0,
) -> dict[str, Any]:
    """Apply allow, temp-allow (with auto-revoke timer), remove_allow, or deny across all Pi-hole nodes.

    Args:
        hass: Active Home Assistant instance for pooled HTTP sessions and background tasks.
        piholes: List of configured Pi-hole node dicts to update in parallel.
        sessions_cache: Mutable per-node auth session cache.
        domain_data: Mutable HA domain state dict tracking active ``temp_allows`` timers.
        op: Operation name (``"remove_allow"``, ``"deny"``/``"block"``/``"blacklist"``, or allow).
        dom: Exact domain name to add or remove.
        ttl_sec: Optional temporary-allow lifetime in seconds; ``0`` makes an allow permanent.

    Returns:
        Dict with keys ``ok`` (bool, True only if every node succeeded), ``op`` (normalized
        operation/list type), ``domain`` (str), ``results`` (per-node result list), and
        ``ttl`` (int, present for allow/deny operations).

    Notes:
        Side effects: updates ``domain_data["temp_allows"]`` and schedules or cancels
        Home Assistant background tasks to auto-revoke temporary allow rules when ``ttl_sec > 0``.
    """
    temp_allows: dict[str, dict[str, Any]] = domain_data.setdefault("temp_allows", {})

    if op == "remove_allow":
        # Cancel any pending auto-revoke timer before deleting the rule across all nodes.
        prev_entry = temp_allows.pop(dom, None)
        if prev_entry and prev_entry.get("task") and not prev_entry["task"].done():
            prev_entry["task"].cancel()
        async with _pooled_session(hass) as session:
            results = await asyncio.gather(
                *[delete_pihole_allow_domain(session, ph, sessions_cache, dom) for ph in piholes]
            )
        return {
            "ok": all(r.get("ok") for r in results),
            "op": "remove_allow",
            "domain": dom,
            "results": list(results),
        }

    # Normalize caller aliases to Pi-hole v6's "allow" / "deny" endpoint path segments.
    list_type = "deny" if op in ("deny", "block", "blacklist") else "allow"
    comment_txt = (
        f"Temp allow ({ttl_sec}s) via HA Network Hub"
        if (list_type == "allow" and ttl_sec > 0)
        else "Added from HA Network Hub"
    )

    # Fan out rule creation across all configured Pi-hole instances concurrently.
    async with _pooled_session(hass) as session:
        results = await asyncio.gather(
            *[add_pihole_domain(session, ph, sessions_cache, list_type, dom, comment_txt) for ph in piholes]
        )

    all_ok = all(r.get("ok") for r in results)
    if list_type == "allow" and ttl_sec > 0 and all_ok:
        # Cancel any prior expiration task for this domain before scheduling a new window.
        prev_entry = temp_allows.pop(dom, None)
        if prev_entry and prev_entry.get("task") and not prev_entry["task"].done():
            prev_entry["task"].cancel()

        # Snapshot node configs so a live config reload cannot mutate the delayed revoke targets.
        pihole_snapshot = [dict(p) for p in piholes]
        expires_at = time.time() + ttl_sec

        async def _auto_revoke_temp_allow(target_dom: str, wait_s: int) -> None:
            """Sleep until a temp-allow TTL elapses, then delete the allow rule from all nodes.

            Args:
                target_dom: Exact domain name to revoke after the wait window.
                wait_s: Duration in seconds to sleep before revoking.

            Returns:
                None.

            Notes:
                Re-raises ``asyncio.CancelledError`` on cancellation and guards cleanup with
                ``expires_at`` so a superseded timer never evicts a newer entry.
            """
            try:
                await asyncio.sleep(wait_s)
                async with _pooled_session(hass) as rev_sess:
                    await asyncio.gather(
                        *[delete_pihole_allow_domain(rev_sess, ph, sessions_cache, target_dom) for ph in pihole_snapshot]
                    )
            except asyncio.CancelledError:
                raise
            except Exception as rev_err:
                _LOGGER.debug("Temp allow revoke error for %s: %s", target_dom, rev_err)
            finally:
                # Guard with expires_at so a superseded task never removes a newer timer's entry.
                cur_e = temp_allows.get(target_dom)
                if cur_e and cur_e.get("expires_at") == expires_at:
                    temp_allows.pop(target_dom, None)

        rev_task = hass.async_create_task(_auto_revoke_temp_allow(dom, ttl_sec))
        temp_allows[dom] = {"domain": dom, "expires_at": expires_at, "ttl": ttl_sec, "task": rev_task}
    elif list_type == "allow" and ttl_sec == 0:
        # Promoting a temp-allow to permanent cancels its pending auto-revoke task.
        prev_entry = temp_allows.pop(dom, None)
        if prev_entry and prev_entry.get("task") and not prev_entry["task"].done():
            prev_entry["task"].cancel()

    return {
        "ok": all_ok,
        "op": list_type,
        "domain": dom,
        "ttl": ttl_sec,
        "results": list(results),
    }


__all__ = [
    "DEFAULT_PIHOLE_PRIMARY_URL",
    "DEFAULT_PIHOLE_SECONDARY_URL",
    "add_pihole_domain",
    "apply_pihole_domain_rule",
    "delete_pihole_allow_domain",
    "fetch_pihole_network_devices",
    "get_active_temp_allows",
    "pihole_auth",
    "pihole_get_json",
    "poll_pihole",
    "probe_host",
    "set_pihole_blocking",
]
