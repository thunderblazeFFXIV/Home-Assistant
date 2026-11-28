"""Netgear GS724TPv3 managed PoE+ switch SNMPv2c UDP connector.

Performs zero-dependency SNMPv2c GetRequest polling over UDP port 161 (offloaded
to Home Assistant's executor pool) using the community string supplied by the
caller from ``/config/secrets.yaml``. Queries system uptime, PoE power
budget/consumption (POWER-ETHERNET-MIB), and per-port operational status
(IF-MIB) across two bounded OID batches.

Pure ASN.1/BER packet encoding and response decoding live in
``home_hub.helpers.network_helpers`` (re-exported here for callers).
"""

from __future__ import annotations

import secrets
import socket
from typing import Any

from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.network_helpers import (
    _ber_decode_oid,
    _ber_int,
    _ber_len,
    _ber_oid,
    _ber_read_tlv,
    _ber_tlv,
    ber_decode_oid,
    ber_int,
    ber_len,
    ber_oid,
    ber_read_tlv,
    ber_tlv,
    build_snmp_v2c_get_packet,
    parse_snmp_v2c_response,
)

DEFAULT_NETGEAR_HOST = env_config.NETGEAR_SWITCH_HOST
DEFAULT_NETGEAR_COMMUNITY = "public"


def snmp_v2c_get_sync(
    host: str,
    community: str,
    oids: list[str],
    timeout: float = 1.1,
) -> dict[str, int | None]:
    """Perform a blocking pure-Python SNMPv2c GetRequest over UDP port 161.

    Builds an ASN.1/BER-encoded SNMPv2c GetRequest packet with a randomized
    request ID, sends a single UDP datagram, waits up to ``timeout`` seconds
    for one reply (up to 4096 bytes), and parses the returned varbinds.

    Args:
        host: IPv4 address or hostname of the target SNMP agent.
        community: SNMPv2c read community string.
        oids: Dotted-decimal OID strings to request in a single PDU batch.
        timeout: Socket send/receive timeout in seconds.

    Returns:
        Mapping of dotted-decimal OID string to its decoded integer value (or
        ``None`` for non-integer / exception varbinds).

    Note:
        Blocking socket I/O; callers running on the Home Assistant event loop
        should offload this via ``hass.async_add_executor_job``.
    """
    # Randomize the SNMP request-id per datagram to prevent stale UDP reply collisions.
    req_id = 1000 + secrets.randbelow(999_000)
    # Encode the SNMPv2c GetRequest PDU using pure BER helpers before opening the UDP socket.
    pkt = build_snmp_v2c_get_packet(community, oids, req_id)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        sock.sendto(pkt, (host, 161))
        resp, _ = sock.recvfrom(4096)
    finally:
        # Always release the UDP file descriptor even on timeout or socket error.
        sock.close()
    # Decode the BER GetResponse varbind list into {oid: value}.
    return parse_snmp_v2c_response(resp)


async def poll_netgear_snmp(
    hass: HomeAssistant,
    host: str,
    community: str = DEFAULT_NETGEAR_COMMUNITY,
) -> dict[str, Any]:
    """Query a Netgear managed PoE+ switch via SNMPv2c for uptime, PoE, and port status.

    Executes up to three offloaded UDP GetRequest batches:
    1. System uptime (``sysUpTime.0``) plus PoE budget and consumption from
       ``POWER-ETHERNET-MIB``.
    2. ``IF-MIB`` operational status (``ifOperStatus``) for ports 1..13.
    3. ``IF-MIB`` operational status (``ifOperStatus``) for ports 14..26.

    Args:
        hass: Active Home Assistant instance used to offload blocking UDP calls.
        host: IPv4 address or hostname of the Netgear switch.
        community: SNMPv2c read community string (typically from ``secrets.yaml``).

    Returns:
        Status dictionary with keys:
        - ``host`` (str): Target switch host.
        - ``community`` (str): Always empty string to prevent leaking secrets.
        - ``has_community`` (bool): Whether a non-empty community string was supplied.
        - ``reachable`` (bool): ``True`` if the initial system/PoE batch succeeded.
        - ``uptime_sec`` (int | None): Switch uptime in whole seconds.
        - ``poe_watts`` (int | None): Current PoE power draw in watts.
        - ``poe_budget_watts`` (int | None): Total PoE power budget in watts.
        - ``active_ports`` (int | None): Count of ports reporting ``ifOperStatus == 1``.
        - ``total_ports`` (int): Number of valid ports discovered (defaults to 26).
        - ``ports`` (list[dict[str, Any]], optional): Present when at least one port
          responded, containing ``{"port": int, "up": bool}`` entries.

    Note:
        All UDP/SNMP errors are swallowed so callers receive a partial or
        ``reachable=False`` snapshot rather than an unhandled exception.
    """
    out: dict[str, Any] = {
        "host": host,
        "community": "",  # Never echo the SNMP community string back into API responses.
        "has_community": bool(community),
        "reachable": False,
        "uptime_sec": None,
        "poe_watts": None,
        "poe_budget_watts": None,
        "active_ports": None,
        "total_ports": 26,
    }
    # Short-circuit when switch host or community credentials are not configured.
    if not host or not community:
        return out
    try:
        base_oids = [
            "1.3.6.1.2.1.1.3.0",            # sysUpTime.0 (1/100s)
            "1.3.6.1.2.1.105.1.3.1.1.2.1",  # pethMainPsePower (PoE budget W)
            "1.3.6.1.2.1.105.1.3.1.1.4.1",  # pethMainPseConsumptionPower (PoE used W)
        ]
        # Offload blocking UDP socket I/O to HA's executor pool.
        res1 = await hass.async_add_executor_job(snmp_v2c_get_sync, host, community, base_oids, 1.0)
        out["reachable"] = True
        up_ticks = res1.get("1.3.6.1.2.1.1.3.0")
        if isinstance(up_ticks, int):
            # SNMP TimeTicks are expressed in centiseconds (1/100s).
            out["uptime_sec"] = int(up_ticks // 100)
        poe_b = res1.get("1.3.6.1.2.1.105.1.3.1.1.2.1")
        poe_u = res1.get("1.3.6.1.2.1.105.1.3.1.1.4.1")
        if isinstance(poe_b, int) and poe_b > 0:
            out["poe_budget_watts"] = poe_b
        if isinstance(poe_u, int) and poe_u >= 0:
            out["poe_watts"] = poe_u

        # Query IF-MIB ifOperStatus for ports 1..26 in two 13-OID batches to stay within switch UDP/PDU limits.
        active_cnt = 0
        valid_ports = 0
        port_states: list[dict[str, Any]] = []
        for start_p in (1, 14):
            port_oids = [f"1.3.6.1.2.1.2.2.1.8.{p}" for p in range(start_p, min(27, start_p + 13))]
            try:
                pres = await hass.async_add_executor_job(snmp_v2c_get_sync, host, community, port_oids, 0.9)
                for p in range(start_p, min(27, start_p + 13)):
                    pv = pres.get(f"1.3.6.1.2.1.2.2.1.8.{p}")
                    if isinstance(pv, int):
                        valid_ports += 1
                        # RFC 2863 ifOperStatus: 1 == up, 2 == down.
                        is_up = pv == 1
                        if is_up:
                            active_cnt += 1
                        port_states.append({"port": p, "up": is_up})
            except Exception:
                # Tolerate a dropped port batch so the other half and base telemetry still populate.
                pass
        # Only overwrite port summary fields when at least one port returned a valid status.
        if valid_ports > 0:
            out["active_ports"] = active_cnt
            out["total_ports"] = valid_ports
            out["ports"] = port_states
    except Exception:
        # Leave reachable=False (or partial fields) if the initial SNMP query times out or fails.
        pass
    return out


__all__ = [
    "DEFAULT_NETGEAR_COMMUNITY",
    "DEFAULT_NETGEAR_HOST",
    "_ber_decode_oid",
    "_ber_int",
    "_ber_len",
    "_ber_oid",
    "_ber_read_tlv",
    "_ber_tlv",
    "ber_decode_oid",
    "ber_int",
    "ber_len",
    "ber_oid",
    "ber_read_tlv",
    "ber_tlv",
    "poll_netgear_snmp",
    "snmp_v2c_get_sync",
]
