"""Smart Appliances domain orchestrator for Home Hub (Moen Smart Water Faucet).

Orchestrates device discovery, valve control (`start`/`stop`/`dispense`), cloud
shadow normalization, daily usage/preset caching, and live `sensor.kitchen_faucet`
state publishing. Persists OAuth tokens in `.storage/moen_hub_tokens.json`
(credentials in `secrets.yaml`), registers `home_hub.moen_faucet_*` HA services
plus a 60s background watchdog poller, and serves `action=moen_hub`.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
import time
from typing import Any
from zoneinfo import ZoneInfo

from aiohttp import web
from homeassistant.core import HomeAssistant

from .connections.moen import (
    MOEN_API_BASE,
    MOEN_CLIENT_ID,
    MOEN_INVOKER_BASE,
    MOEN_OAUTH_BASE,
    MOEN_USER_AGENT,
    MoenSmartWaterClient,
    load_moen_creds_and_tokens_sync,
)
from .helpers.home_helpers import (
    moen_c_to_f,
    parse_moen_daily_usage_liters,
    parse_moen_temperature,
)
from .shared import (
    DOMAIN,
    _LOGGER,
    _pooled_session,
    hub_storage_path,
)


# --- Moen Faucet Orchestration & State Normalization ---


async def _handle_moen_hub_request(
    hass: HomeAssistant,
    cmd: str,
    query: Any,
) -> dict[str, Any]:
    """Direct async Moen Smart Water faucet controller (no HACS / no external add-ons)."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    _ensure_moen_watchdog(hass)
    tok_path = hub_storage_path(hass, "moen_hub_tokens.json")
    sec_path = hass.config.path("secrets.yaml")

    moen_email, moen_pass, tok_cache = await hass.async_add_executor_job(
        load_moen_creds_and_tokens_sync, sec_path, tok_path
    )
    if not moen_email or not moen_pass:
        return {"ok": False, "error": "Missing moen_email or moen_password in secrets.yaml"}

    # Invalidate cached token if username changed
    if tok_cache.get("username") and tok_cache.get("username") != moen_email:
        tok_cache = {}

    async with _pooled_session(hass) as sess:
        client = MoenSmartWaterClient(hass, sess, moen_email, moen_pass, tok_cache, tok_path)
        try:
            # 1. Discover faucet device(s) (cache clientId for 10 min)
            now_ts = time.time()
            cached_dev = domain_data.get("moen_primary_device")
            if not cached_dev or (now_ts - float(domain_data.get("moen_dev_ts") or 0)) > 600.0 or cmd == "refresh":
                all_devs = await client.list_devices()
                # Prefer Moen's "VAK" smart faucet deviceType over other water devices on the account
                vak_devs = [
                    d for d in all_devs if isinstance(d, dict) and str(d.get("deviceType") or "").upper() == "VAK"
                ]
                primary = vak_devs[0] if vak_devs else (all_devs[0] if all_devs else None)
                domain_data["moen_all_devices"] = all_devs
                domain_data["moen_primary_device"] = primary
                domain_data["moen_dev_ts"] = now_ts
                cached_dev = primary

            if not isinstance(cached_dev, dict):
                return {
                    "ok": False,
                    "error": "No Moen Smart Faucet found on this account yet",
                    "devices_found": domain_data.get("moen_all_devices") or [],
                }

            client_id = str(cached_dev.get("clientId") or cached_dev.get("id") or "")
            dev_name = str(cached_dev.get("nickname") or cached_dev.get("name") or "Kitchen Faucet")
            dev_model = str(cached_dev.get("deviceType") or cached_dev.get("model") or "VAK")

            cmd_res: Any = None
            if cmd == "start":
                temp_v = parse_moen_temperature(
                    query.get("temperature", "coldest") if hasattr(query, "get") else "coldest"
                )
                try:
                    fr = max(10, min(100, int(float(query.get("flow_rate", "100") if hasattr(query, "get") else "100"))))
                except ValueError:
                    fr = 100
                cmd_res = await client.start_faucet(client_id, temperature=temp_v, flow_rate=fr)
                # Brief pause so Moen's cloud shadow reflects the new valve state before polling
                await asyncio.sleep(0.6)
            elif cmd == "stop":
                cmd_res = await client.stop_faucet(client_id)
                await asyncio.sleep(0.5)
            elif cmd == "dispense":
                temp_v = parse_moen_temperature(
                    query.get("temperature", "coldest") if hasattr(query, "get") else "coldest"
                )
                try:
                    vol_ml = max(
                        50, min(5000, int(float(query.get("volume_ml", "240") if hasattr(query, "get") else "240")))
                    )
                except ValueError:
                    vol_ml = 240
                try:
                    fr = max(10, min(100, int(float(query.get("flow_rate", "100") if hasattr(query, "get") else "100"))))
                except ValueError:
                    fr = 100
                cmd_res = await client.dispense_faucet(
                    client_id, volume_ml=vol_ml, temperature=temp_v, flow_rate=fr
                )
                await asyncio.sleep(0.6)

            # 2. Fetch live shadow (+ periodic usage & presets)
            shadow = await client.get_shadow(client_id)
            rep = shadow.get("state", {}).get("reported", {}) if isinstance(shadow.get("state"), dict) else shadow
            if not isinstance(rep, dict) or not rep:
                rep = shadow

            # Periodic daily usage & presets (every 5 min)
            if (now_ts - float(domain_data.get("moen_meta_ts") or 0)) > 300.0 or cmd == "refresh":
                try:
                    from .shared import get_local_tz

                    tz_off = int(datetime.now(get_local_tz(hass)).utcoffset().total_seconds() // 3600)
                except Exception:
                    tz_off = 0
                try:
                    domain_data["moen_usage"] = await client.get_daily_usage(client_id, tz_off)
                except Exception:
                    pass
                try:
                    domain_data["moen_presets"] = await client.list_presets()
                except Exception:
                    pass
                domain_data["moen_meta_ts"] = now_ts

            usage_raw = domain_data.get("moen_usage")
            presets_raw = domain_data.get("moen_presets") or []

            # Normalize key shadow fields cleanly across Moen firmware schemas
            online = bool(rep.get("connected", cached_dev.get("connected", True)))
            raw_state = str(rep.get("state") or rep.get("valveState") or "").strip().lower()
            flow_rate = rep.get("flowRate")
            if flow_rate is None:
                flow_rate = rep.get("flow_rate", 0)
            try:
                flow_num = int(round(float(flow_rate or 0)))
            except (TypeError, ValueError):
                flow_num = 0

            is_dispensing = raw_state in ("dispensing", "dispense", "dispense_wait", "waiting")
            is_running = raw_state in ("running", "open", "on", "flowing", "active") or (
                flow_num > 0 and raw_state not in ("idle", "off", "closed", "stopped")
            )
            norm_state = (
                "offline" if not online else ("dispensing" if is_dispensing else ("running" if is_running else "idle"))
            )

            bat_raw = rep.get("batteryPercentage")
            if bat_raw is None:
                bat_raw = rep.get("battery")
            if bat_raw is None:
                bat_raw = cached_dev.get("batteryPercentage")
            bat_pct = None
            try:
                if bat_raw is not None:
                    bat_pct = int(round(float(bat_raw)))
            except (TypeError, ValueError):
                bat_pct = None

            temp_c_raw = rep.get("temperature")
            if temp_c_raw is None:
                temp_c_raw = rep.get("waterTemperature")
            # Only expose live water temperature while flowing; idle probe readings reflect ambient pipe temp
            temp_f = moen_c_to_f(temp_c_raw) if (is_running or is_dispensing) else None
            last_temp_f = moen_c_to_f(
                rep.get("temperatureLast")
                if rep.get("temperatureLast") is not None
                else cached_dev.get("temperatureLast")
            )
            cold_temp_f = moen_c_to_f(
                rep.get("learnedMinTemp")
                if rep.get("learnedMinTemp") is not None
                else cached_dev.get("learnedMinTemp")
            )
            warm_temp_f = moen_c_to_f(
                rep.get("setpointWarmTemp")
                if rep.get("setpointWarmTemp") is not None
                else cached_dev.get("setpointWarmTemp")
            )
            safety_on = bool(
                rep.get("safetyModeEnabled")
                if rep.get("safetyModeEnabled") is not None
                else cached_dev.get("safetyModeEnabled", True)
            )
            safety_limit_f = moen_c_to_f(
                rep.get("safetyLimitTemp")
                if rep.get("safetyLimitTemp") is not None
                else cached_dev.get("safetyLimitTemp")
            )
            learned_max_f = moen_c_to_f(
                rep.get("learnedMaxTemp")
                if rep.get("learnedMaxTemp") is not None
                else cached_dev.get("learnedMaxTemp")
            )
            # Effective hot ceiling is capped by the scald safety limit whenever safety mode is enabled
            hot_temp_f = safety_limit_f if (safety_on and safety_limit_f is not None) else learned_max_f

            daily_l = parse_moen_daily_usage_liters(usage_raw)
            daily_gal = round(daily_l * 0.264172, 2) if daily_l is not None else None

            rssi = rep.get("wifiRssi") or rep.get("rssi") or cached_dev.get("wifiRssi")
            fw = rep.get("firmwareVersion") or cached_dev.get("firmwareVersion") or ""

            result_obj = {
                "ok": True,
                "cmd": cmd,
                "client_id": client_id,
                "device_name": dev_name,
                "model": dev_model,
                "firmware": fw,
                "online": online,
                "state": norm_state,
                "raw_state": raw_state,
                "running": is_running,
                "dispensing": is_dispensing,
                "flow_rate": flow_num,
                "temperature_f": temp_f,
                "last_temp_f": last_temp_f,
                "cold_temp_f": cold_temp_f,
                "warm_temp_f": warm_temp_f,
                "hot_temp_f": hot_temp_f,
                "learned_max_temp_f": learned_max_f,
                "safety_mode": safety_on,
                "battery_pct": bat_pct,
                "wifi_rssi": rssi,
                "daily_usage_l": daily_l,
                "daily_usage_gal": daily_gal,
                "presets": presets_raw if isinstance(presets_raw, list) else [],
                "cmd_result": cmd_res,
                "updated_at": int(time.time()),
            }
            if hasattr(query, "get") and query.get("debug") == "1":
                result_obj["debug_device"] = cached_dev
                result_obj["debug_shadow"] = shadow
                result_obj["debug_usage"] = usage_raw

            domain_data["moen_last_status"] = result_obj

            # Publish live HA entity state for Overview, Automations & Gemini Assist
            try:
                hass.states.async_set(
                    "sensor.kitchen_faucet",
                    norm_state,
                    {
                        "friendly_name": dev_name,
                        "icon": "mdi:faucet" if (is_running or is_dispensing) else "mdi:faucet-variant",
                        "client_id": client_id,
                        "model": dev_model,
                        "firmware": fw,
                        "online": online,
                        "running": is_running,
                        "dispensing": is_dispensing,
                        "flow_rate": flow_num,
                        "temperature_f": temp_f,
                        "last_temp_f": last_temp_f,
                        "cold_temp_f": cold_temp_f,
                        "warm_temp_f": warm_temp_f,
                        "hot_temp_f": hot_temp_f,
                        "learned_max_temp_f": learned_max_f,
                        "safety_mode": safety_on,
                        "battery_pct": bat_pct,
                        "wifi_rssi": rssi,
                        "daily_usage_gal": daily_gal,
                        "daily_usage_l": daily_l,
                        "raw_state": raw_state,
                    },
                )
            except Exception:
                pass

            return result_obj
        except Exception as err:
            _LOGGER.warning("Moen hub error (%s): %s", cmd, err)
            return {"ok": False, "cmd": cmd, "error": str(err)}


# --- Background Watchdog & HA Service Registration ---


def _ensure_moen_watchdog(hass: HomeAssistant) -> None:
    """Register Moen faucet HA services and start the background 60s status poller."""
    domain_data = hass.data.setdefault(DOMAIN, {})

    async def _handle_moen_start_svc(call: Any) -> None:
        await _handle_moen_hub_request(hass, "start", {
            "temperature": str(call.data.get("temperature", "coldest")),
            "flow_rate": str(call.data.get("flow_rate", 100)),
        })

    async def _handle_moen_stop_svc(call: Any) -> None:
        await _handle_moen_hub_request(hass, "stop", {})

    async def _handle_moen_dispense_svc(call: Any) -> None:
        q: dict[str, str] = {
            "temperature": str(call.data.get("temperature", "coldest")),
            "flow_rate": str(call.data.get("flow_rate", 100)),
        }
        if call.data.get("volume_ml") is not None:
            q["volume_ml"] = str(call.data["volume_ml"])
        elif call.data.get("cups") is not None:
            q["volume_ml"] = str(int(round(float(call.data["cups"]) * 236.588)))
        elif call.data.get("oz") is not None:
            q["volume_ml"] = str(int(round(float(call.data["oz"]) * 29.5735)))
        else:
            q["volume_ml"] = "240"
        await _handle_moen_hub_request(hass, "dispense", q)

    hass.services.async_register(DOMAIN, "moen_faucet_start", _handle_moen_start_svc)
    hass.services.async_register(DOMAIN, "moen_faucet_stop", _handle_moen_stop_svc)
    hass.services.async_register(DOMAIN, "moen_faucet_dispense", _handle_moen_dispense_svc)

    existing = domain_data.get("moen_watchdog_task")
    if existing is not None and not existing.done():
        return

    async def _poll_loop() -> None:
        # Defer first cloud poll so HA boot is not delayed while networking initializes
        await asyncio.sleep(10.0)
        while True:
            try:
                await _handle_moen_hub_request(hass, "status", {})
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _LOGGER.debug("Moen poll error: %s", err)
            await asyncio.sleep(60.0)

    domain_data["moen_watchdog_task"] = hass.async_create_task(_poll_loop())


# --- HTTP Action Dispatcher ---


async def handle_moen_hub(hass: HomeAssistant, request: web.Request) -> web.Response:
    """HTTP router for `action=moen_hub` (`status`, `refresh`, `start`, `stop`, `dispense`)."""
    cmd = request.query.get("cmd", "status").strip().lower()
    res = await _handle_moen_hub_request(hass, cmd, request.query)
    return web.json_response(res)
