"""Pure network sanitizers, lookup tables, encoders, and protocol codecs.

Contains only side-effect-free helpers (stdlib + optional ``segno``) with no
Home Assistant, aiohttp, connector, or domain imports.
"""

from __future__ import annotations

import base64
import io
import ipaddress
import logging
import re
import time
from typing import Any
from urllib.parse import urlparse, urlunparse

_LOGGER = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# ASUS / LAN OUI Lookup & Wi-Fi Helpers
# ---------------------------------------------------------------------------

OUI_VENDORS: dict[str, str] = {
    "00:07:a6": "Leviton",
    "5c:fc:e1": "Resideo / First Alert",
    "48:a2:e6": "Resideo",
    "3c:62:f0": "Sercomm (ADT)",
    "24:e8:53": "LG Electronics",
    "b0:37:95": "LG Electronics",
    "00:bd:3e": "Vizio",
    "20:1b:a5": "Vizio",
    "0c:8b:7d": "Vizio",
    "b0:4a:39": "Roborock",
    "30:de:4b": "TP-Link",
    "78:8c:b5": "TP-Link",
    "24:e5:0f": "Google",
    "dc:e5:5b": "Google",
    "38:86:f7": "Google",
    "ac:67:84": "Google",
    "64:16:66": "Google Nest",
    "cc:a7:c1": "Google Nest",
    "44:bb:3b": "Google Nest",
    "fc:91:5d": "Google Nest",
    "20:1f:3b": "Google Nest",
    "20:ef:bd": "Roku",
    "60:92:c8": "Roku",
    "88:de:a9": "Roku",
    "c8:3a:6b": "Roku",
    "54:ef:44": "Aqara",
    "00:9b:08": "Tesla",
    "54:f8:f0": "Tesla",
    "0c:29:8f": "Tesla",
    "bc:24:11": "Proxmox",
    "94:18:65": "Netgear",
    "2c:cf:67": "Raspberry Pi",
    "60:cf:84": "ASUS",
    "0c:4e:a0": "VeSync / Levoit",
    "b0:81:84": "VeSync / Levoit",
    "50:5a:65": "Valve (Steam Deck)",
    "2c:3b:70": "Valve (Steam Deck)",
    "64:b5:c6": "Nintendo",
    "00:24:e4": "Withings",
    "d0:b0:cd": "Moen",
    "24:6e:96": "Dell",
    "18:66:da": "Dell",
    "98:b7:85": "Intel / PC",
    "44:f7:9f": "Brother",
    "20:50:e7": "Vizio",
    "bc:04:35": "Midea",
    "30:c9:22": "Pura",
    "e4:65:b8": "Pura",
    "e8:6b:ea": "Pura",
    "cc:7b:5c": "Pura",
    "ac:16:15": "Apple",
    "28:d5:b1": "Apple",
    "f4:cb:e7": "Apple",
    "78:6c:84": "Amazon",
    "08:91:15": "Amazon",
    "b8:27:eb": "Raspberry Pi",
    "84:72:07": "Espressif",
    "90:38:0c": "Espressif",
}

ASUS_BAND_MAP: dict[str, str] = {
    "0": "Wired",
    "1": "2.4G",
    "2": "5G",
    "3": "5G-2",
    "4": "6G",
}

_MAC_COLON_RE = re.compile(r"^[0-9a-f]{2}(:[0-9a-f]{2}){5}$", re.I)
_IPV4_RE = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")
_PROXMOX_DISK_KEY_RE = re.compile(r"^(?:scsi|sata|virtio|ide|efidisk|tpmstate|unused|mp)\d+$|^rootfs$")
_PROXMOX_SIZE_RE = re.compile(r"(?:^|,)size=([^,]+)")
_PROXMOX_SIZE_UNIT_RE = re.compile(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([kmgtp]?)(?:i?b)?\s*$", re.I)
_PROXMOX_FS_SLOT_RE = re.compile(r"drive-((?:scsi|virtio|sata|ide)\d+)", re.I)
_PROXMOX_VIRTUAL_FS_TYPES = frozenset({
    "tmpfs",
    "devtmpfs",
    "ramfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "overlay",
    "squashfs",
    "iso9660",
    "udf",
    "fuse.lxcfs",
    "autofs",
    "tracefs",
    "debugfs",
    "efivarfs",
})


def lookup_oui_vendor(mac_val: str) -> str:
    """Resolve vendor name from the first 3 octets (OUI) of a MAC address."""
    mv = str(mac_val or "").lower().strip()
    if len(mv) >= 8:
        return OUI_VENDORS.get(mv[:8], "")
    return ""


def host_to_entity_slug(host: str) -> str:
    """Convert an IP/hostname (e.g. router host) into a Home Assistant entity ID slug."""
    return re.sub(r"[^a-z0-9]+", "_", str(host or "").strip().lower()).strip("_")


def clean_asus_vendor(v_raw: str) -> str:
    """Drop noisy DHCP class identifiers reported by ASUSWRT as vendor strings."""
    v = str(v_raw or "").strip()
    if not v or v.lower().startswith(("dhcpcd-", "android-dhcp", "msft ")):
        return ""
    return v


def parse_asus_appget_payload(
    body: dict[str, Any],
    db_body: dict[str, Any] | None,
    *,
    excluded_ips: set[str] | None = None,
) -> tuple[dict[str, dict[str, Any]], set[str]]:
    """Parse ASUS appGet.cgi live + JSON database payloads into normalized client dicts and router MACs."""
    skip_ips = {"0.0.0.0"}
    if excluded_ips:
        skip_ips.update(excluded_ips)

    # Collect router and AiMesh node BSSIDs first so AP radios are never listed as LAN clients
    router_node_macs: set[str] = set()
    cfg_nodes = body.get("get_cfg_clientlist")
    if isinstance(cfg_nodes, list):
        for nd in cfg_nodes:
            if not isinstance(nd, dict):
                continue
            for mk in ("mac", "ap2g", "ap5g", "ap5g1", "ap6g", "ap6g1", "ap_mac"):
                mv = str(nd.get(mk) or "").lower().strip()
                if _MAC_COLON_RE.match(mv):
                    router_node_macs.add(mv)

    clients_by_mac: dict[str, dict[str, Any]] = {}
    cl_raw = body.get("get_clientlist")
    if isinstance(cl_raw, dict):
        for mk, cv in cl_raw.items():
            if not isinstance(cv, dict):
                continue
            m_lo = str(cv.get("mac") or mk or "").lower().strip()
            if not _MAC_COLON_RE.match(m_lo) or m_lo in router_node_macs:
                continue
            if str(cv.get("isGateway") or "0") == "1":
                router_node_macs.add(m_lo)
                continue
            is_on = str(cv.get("isOnline") or "0").strip() == "1"
            ip_v = str(cv.get("ip") or "").strip()
            if not _IPV4_RE.match(ip_v) or ip_v in skip_ips:
                ip_v = ""
            nick_v = str(cv.get("nickName") or "").strip()
            name_v = str(cv.get("name") or "").strip()
            best_nm = nick_v or name_v or m_lo.upper()
            vend_v = clean_asus_vendor(cv.get("vendor") or "")
            wl_v = str(cv.get("isWL") or "").strip()
            band_v = ASUS_BAND_MAP.get(wl_v, "")
            rssi_raw = str(cv.get("rssi") or "").strip()
            rssi_val: int | None = None
            try:
                ri = int(rssi_raw)
                # Bound valid Wi-Fi dBm readings to ignore 0/placeholder values on wired or stale entries
                if -110 <= ri <= -1:
                    rssi_val = ri
            except Exception:
                pass
            is_mesh = str(cv.get("amesh_isReClient") or "0").strip() == "1"
            clients_by_mac[m_lo] = {
                "mac": m_lo,
                "ip": ip_v,
                "name": best_nm,
                "nick": nick_v,
                "vendor": vend_v,
                "connected": is_on,
                "conn_band": band_v if is_on else "",
                "rssi": rssi_val if is_on else None,
                "aimesh": is_mesh if is_on else False,
                "conn_ts": None,
            }

    # Merge the separate JSON database POST to backfill offline history, nicknames, and last-connect timestamps
    db_raw = db_body.get("get_clientlist_from_json_database") if isinstance(db_body, dict) else None
    if isinstance(db_raw, dict):
        for mk, cv in db_raw.items():
            if not isinstance(cv, dict):
                continue
            m_lo = str(cv.get("mac") or mk or "").lower().strip()
            if not _MAC_COLON_RE.match(m_lo) or m_lo in router_node_macs:
                continue
            db_on = str(cv.get("online") or "0").strip() == "1"
            nick_v = str(cv.get("nickName") or "").strip()
            name_v = str(cv.get("name") or "").strip()
            vend_v = clean_asus_vendor(cv.get("vendor") or "")
            conn_ts_val: int | None = None
            try:
                cts = int(cv.get("conn_ts") or 0)
                # Ignore epoch-zero or corrupt pre-2020 timestamps reported by router firmware
                if cts > 1600000000:
                    conn_ts_val = cts
            except Exception:
                pass
            wl_i = str(cv.get("wireless") or "").strip()
            db_band = ASUS_BAND_MAP.get(wl_i, "")

            if m_lo in clients_by_mac:
                ex = clients_by_mac[m_lo]
                if db_on and not ex["connected"]:
                    ex["connected"] = True
                    if not ex["conn_band"] and db_band:
                        ex["conn_band"] = db_band
                if nick_v and not ex.get("nick"):
                    ex["name"] = nick_v
                    ex["nick"] = nick_v
                if vend_v and not ex["vendor"]:
                    ex["vendor"] = vend_v
                if conn_ts_val:
                    ex["conn_ts"] = conn_ts_val
            else:
                best_nm = nick_v or name_v or m_lo.upper()
                clients_by_mac[m_lo] = {
                    "mac": m_lo,
                    "ip": "",
                    "name": best_nm,
                    "nick": nick_v,
                    "vendor": vend_v,
                    "connected": db_on,
                    "conn_band": db_band if db_on else "",
                    "rssi": None,
                    "aimesh": False,
                    "conn_ts": conn_ts_val,
                }

    return clients_by_mac, router_node_macs


def parse_asus_guest_wifi_output(lines: list[str]) -> dict[str, Any]:
    """Parse stdout lines from the ASUS Broadcom `wl` guest Wi-Fi SSH probe."""
    parsed_ifaces: list[dict[str, Any]] = []
    ssid_v = ""
    hide_v = False
    sec_v = ""
    for ln in lines or []:
        if ln.startswith("SSID="):
            ssid_v = ln[5:].strip()
        elif ln.startswith("HIDE="):
            hide_v = ln[5:].strip() == "1"
        elif ln.startswith("SEC="):
            sec_v = ln[4:].strip()
        elif ln.startswith("IF|"):
            ps = ln.split("|")
            kv: dict[str, str] = {}
            for item in ps[2:]:
                if "=" in item:
                    k, v = item.split("=", 1)
                    kv[k] = v
            parsed_ifaces.append({
                "ifname": ps[1],
                "bss": kv.get("bss", ""),
                "closed": kv.get("closed", "") == "1",
                "clients": int(kv.get("cnt", "0") or 0),
            })
    return {
        "ssid": ssid_v,
        "hidden": hide_v,
        "sec": sec_v,
        "interfaces": parsed_ifaces,
    }


def parse_apg_password(sec_raw: str) -> str:
    """Extract WPA PSK from ASUSWRT `apg1_security` NVRAM string."""
    # ASUSWRT encodes APG security profiles as '<idx>auth_mode>crypto>psk>' segments
    for seg in str(sec_raw or "").split("<"):
        if not seg:
            continue
        parts = seg.split(">")
        if len(parts) >= 4 and "psk" in parts[1].lower() and parts[3]:
            return parts[3].strip()
    return ""


def _esc_wifi_qr(val: str) -> str:
    """Escape special characters in a Wi-Fi QR onboarding payload field."""
    out = str(val or "")
    for ch in ("\\", ";", ",", '"', ":"):
        out = out.replace(ch, f"\\{ch}")
    return out


esc_wifi_qr = _esc_wifi_qr


def build_wifi_qr_data_uri(ssid: str, password: str, hidden: bool) -> str:
    """Build a local offline SVG data URI QR code for Wi-Fi onboarding."""
    try:
        # Lazy import because `segno` is an optional dependency in minimal test environments
        import segno

        sec_part = f"T:WPA;P:{_esc_wifi_qr(password)};" if password else "T:nopass;"
        hid_part = "H:true;" if hidden else ""
        payload = f"WIFI:{sec_part}S:{_esc_wifi_qr(ssid)};{hid_part};"
        qr = segno.make(payload, error="m")
        buf = io.BytesIO()
        qr.save(buf, kind="svg", scale=8, border=3, dark="#0f172a", light="#ffffff")
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        return f"data:image/svg+xml;base64,{b64}"
    except Exception as qerr:
        _LOGGER.warning("Guest Wi-Fi QR generation error: %s", qerr)
        return ""


# ---------------------------------------------------------------------------
# Tailscale Hardware Model & Route Helpers
# ---------------------------------------------------------------------------

APPLE_HARDWARE_MODELS: dict[str, str] = {
    "iphone184": "iPhone Air",
    "iphone183": "iPhone 17",
    "iphone182": "iPhone 17 Pro Max",
    "iphone181": "iPhone 17 Pro",
    "iphone175": "iPhone 16e",
    "iphone174": "iPhone 16 Plus",
    "iphone173": "iPhone 16",
    "iphone172": "iPhone 16 Pro Max",
    "iphone171": "iPhone 16 Pro",
    "iphone162": "iPhone 15 Pro Max",
    "iphone161": "iPhone 15 Pro",
    "iphone155": "iPhone 15 Plus",
    "iphone154": "iPhone 15",
    "iphone153": "iPhone 14 Pro Max",
    "iphone152": "iPhone 14 Pro",
    "iphone148": "iPhone 14 Plus",
    "iphone147": "iPhone 14",
    "iphone143": "iPhone 13 Pro Max",
    "iphone142": "iPhone 13 Pro",
    "iphone145": "iPhone 13",
}


def decode_apple_model(raw_slug: str) -> str | None:
    """Decode an Apple Tailscale host slug (e.g. `iphone182` or `iPhone18,2`) to a marketing model name."""
    slug_norm = re.sub(r"[^a-z0-9]", "", str(raw_slug or "").lower())
    return APPLE_HARDWARE_MODELS.get(slug_norm)


def extract_tailscale_routes(raw_routes: list[Any], is_exit_opt: bool = False) -> tuple[list[str], bool]:
    """Filter Tailscale subnet routes and detect whether exit-node default routes are advertised."""
    subnets: list[str] = []
    is_exit = bool(is_exit_opt)
    for r in raw_routes:
        rs = str(r or "").strip()
        if not rs:
            continue
        if rs in ("0.0.0.0/0", "::/0"):
            is_exit = True
            continue
        # Exclude single-host routes so only real advertised LAN subnets are reported
        if rs.endswith(("/32", "/128")):
            continue
        if rs not in subnets:
            subnets.append(rs)
    return subnets, is_exit


# ---------------------------------------------------------------------------
# Netgear / SNMPv2c ASN.1 BER Codec Helpers
# ---------------------------------------------------------------------------

def _ber_len(n: int) -> bytes:
    """Encode a BER length field."""
    # Short form (<128) fits in 1 byte; long form prefixes (0x80 | byte_count) before big-endian length
    if n < 0x80:
        return bytes([n])
    buf = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(buf)]) + buf


def _ber_tlv(tag: int, val: bytes) -> bytes:
    """Encode a BER Tag-Length-Value tuple."""
    return bytes([tag]) + _ber_len(len(val)) + val


def _ber_int(n: int) -> bytes:
    """Encode a signed integer as a BER INTEGER (tag 0x02)."""
    if n == 0:
        return _ber_tlv(0x02, b"\x00")
    # Reserve an extra sign bit so positive values with MSB=1 get a leading 0x00 byte
    b = n.to_bytes((n.bit_length() + 8) // 8, "big", signed=True)
    return _ber_tlv(0x02, b)


def _ber_oid(oid_str: str) -> bytes:
    """Encode a dotted OID string as a BER OBJECT IDENTIFIER (tag 0x06)."""
    parts = [int(x) for x in oid_str.strip(".").split(".")]
    # ASN.1 packs the first two OID arcs into a single octet: (arc0 * 40) + arc1
    out = bytearray([parts[0] * 40 + parts[1]])
    for p in parts[2:]:
        if p < 0x80:
            out.append(p)
        else:
            # Multi-byte subidentifiers use base-128 VLQ with bit 0x80 set on all bytes except the last
            enc = []
            while p:
                enc.append(p & 0x7F)
                p >>= 7
            enc.reverse()
            for i, b in enumerate(enc):
                out.append(b | (0x80 if i < len(enc) - 1 else 0))
    return _ber_tlv(0x06, bytes(out))


def _ber_read_tlv(data: bytes, pos: int) -> tuple[int, bytes, int]:
    """Decode one BER Tag-Length-Value at `pos` and return `(tag, value, next_pos)`."""
    tag = data[pos]
    pos += 1
    first = data[pos]
    pos += 1
    if first < 0x80:
        length = first
    else:
        nbytes = first & 0x7F
        length = int.from_bytes(data[pos : pos + nbytes], "big")
        pos += nbytes
    return tag, data[pos : pos + length], pos + length


def _ber_decode_oid(raw: bytes) -> str:
    """Decode raw BER OID value bytes into a dotted numeric string."""
    if not raw:
        return ""
    nums = [raw[0] // 40, raw[0] % 40]
    val = 0
    for b in raw[1:]:
        # Accumulate 7-bit base-128 chunks until continuation bit (0x80) clears
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            nums.append(val)
            val = 0
    return ".".join(str(x) for x in nums)


ber_len = _ber_len
ber_tlv = _ber_tlv
ber_int = _ber_int
ber_oid = _ber_oid
ber_read_tlv = _ber_read_tlv
ber_decode_oid = _ber_decode_oid


def build_snmp_v2c_get_packet(community: str, oids: list[str], req_id: int) -> bytes:
    """Encode a complete SNMPv2c GetRequest packet for the requested OIDs."""
    # Each VarBind is SEQUENCE(0x30) { OID, NULL(0x05 0x00) } inside GetRequest-PDU(0xA0) with version=1 (SNMPv2c)
    vbs = b"".join(_ber_tlv(0x30, _ber_oid(o) + b"\x05\x00") for o in oids)
    pdu = _ber_tlv(0xA0, _ber_int(req_id) + _ber_int(0) + _ber_int(0) + _ber_tlv(0x30, vbs))
    return _ber_tlv(0x30, _ber_int(1) + _ber_tlv(0x04, community.encode("utf-8")) + pdu)


def parse_snmp_v2c_response(resp: bytes) -> dict[str, int | None]:
    """Parse an SNMPv2c GetResponse packet into `{oid: int_or_none}`."""
    _, seq, _ = _ber_read_tlv(resp, 0)
    pos = 0
    _, _, pos = _ber_read_tlv(seq, pos)  # version
    _, _, pos = _ber_read_tlv(seq, pos)  # community
    _, rpdu, _ = _ber_read_tlv(seq, pos)  # GetResponse PDU
    p2 = 0
    _, _, p2 = _ber_read_tlv(rpdu, p2)  # req_id
    _, _, p2 = _ber_read_tlv(rpdu, p2)  # err_status
    _, _, p2 = _ber_read_tlv(rpdu, p2)  # err_index
    _, vblist, _ = _ber_read_tlv(rpdu, p2)
    out: dict[str, int | None] = {}
    vp = 0
    while vp < len(vblist):
        _, vb, vp = _ber_read_tlv(vblist, vp)
        _, raw_oid, k = _ber_read_tlv(vb, 0)
        vtag, vraw, _ = _ber_read_tlv(vb, k)
        oid_s = _ber_decode_oid(raw_oid)
        if vtag in (0x02, 0x41, 0x42, 0x43):  # INTEGER, Counter32, Gauge32, TimeTicks
            out[oid_s] = int.from_bytes(vraw, "big", signed=(vtag == 0x02))
        else:
            out[oid_s] = None
    return out


# ---------------------------------------------------------------------------
# Pi-hole URL & Response Sanitizers / Normalizers
# ---------------------------------------------------------------------------

def strip_url_to_host(raw_url: str) -> str:
    """Extract the bare hostname or IPv4 address from a URL or host:port string."""
    cleaned = re.sub(r"^https?://", "", str(raw_url or "").strip())
    return cleaned.split("/")[0].split(":")[0].strip()


def extract_url_host_port(base_url: str) -> tuple[str, int]:
    """Extract `(host, port)` from an HTTP(S) base URL with default 80/443 fallback."""
    url_s = str(base_url or "").strip().rstrip("/")
    netloc = re.sub(r"^https?://", "", url_s).split("/")[0]
    host_only = netloc.split(":")[0]
    port_m = re.search(r":(\d+)$", netloc)
    probe_port = int(port_m.group(1)) if port_m else (443 if url_s.startswith("https://") else 80)
    return host_only, probe_port


def normalize_pihole_top_blocked(raw_domains: Any, limit: int = 8) -> list[dict[str, Any]]:
    """Normalize Pi-hole `/api/stats/top_domains` response list."""
    if not isinstance(raw_domains, list):
        return []
    return [
        {"domain": str(d.get("domain", "")), "count": int(d.get("count", 0))}
        for d in raw_domains[:limit]
        if isinstance(d, dict) and d.get("domain")
    ]


def normalize_pihole_top_clients(raw_clients: Any, limit: int = 6) -> list[dict[str, Any]]:
    """Normalize Pi-hole `/api/stats/top_clients` response list."""
    if not isinstance(raw_clients, list):
        return []
    return [
        {
            "name": str(c.get("name") or c.get("ip") or ""),
            "ip": str(c.get("ip") or ""),
            "count": int(c.get("count", 0)),
        }
        for c in raw_clients[:limit]
        if isinstance(c, dict)
    ]


def normalize_pihole_versions(raw_version: Any) -> dict[str, Any] | None:
    """Extract local core/ftl/web versions from Pi-hole `/api/info/version`."""
    if not isinstance(raw_version, dict):
        return None
    return {
        "core": ((raw_version.get("core") or {}).get("local") or {}).get("version"),
        "ftl": ((raw_version.get("ftl") or {}).get("local") or {}).get("version"),
        "web": ((raw_version.get("web") or {}).get("local") or {}).get("version"),
    }


def normalize_pihole_system(raw_system: Any) -> dict[str, Any] | None:
    """Extract uptime, CPU %, and RAM % from Pi-hole `/api/info/system`."""
    if not isinstance(raw_system, dict):
        return None
    cpu_obj = raw_system.get("cpu") or {}
    mem_obj = (raw_system.get("memory") or {}).get("ram") or {}
    return {
        "uptime": raw_system.get("uptime"),
        "cpu_pct": cpu_obj.get("%cpu"),
        "ram_pct": mem_obj.get("%used"),
    }


def normalize_pihole_history(raw_history: Any) -> list[dict[str, int]]:
    """Normalize Pi-hole `/api/history` buckets."""
    if not isinstance(raw_history, list):
        return []
    return [
        {
            "ts": int(b.get("timestamp", 0)),
            "total": int(b.get("total", 0)),
            "blocked": int(b.get("blocked", 0)),
        }
        for b in raw_history
        if isinstance(b, dict) and b.get("timestamp")
    ]


def normalize_pihole_recent_blocked(
    raw_queries: Any,
    server_name: str,
    server_id: str,
    limit: int = 25,
) -> list[dict[str, Any]]:
    """Filter and normalize blocked DNS queries from Pi-hole `/api/queries`."""
    if not isinstance(raw_queries, list):
        return []
    blk_rows: list[dict[str, Any]] = []
    for row in raw_queries:
        if not isinstance(row, dict):
            continue
        st_s = str(row.get("status") or "").upper()
        if any(tok in st_s for tok in ("GRAVITY", "DENY", "BLOCK", "REGEX", "SPECIAL")):
            cli = row.get("client")
            if isinstance(cli, dict):
                c_name = str(cli.get("name") or cli.get("ip") or "")
                c_ip = str(cli.get("ip") or "")
            else:
                c_name = str(cli or "")
                c_ip = c_name
            blk_rows.append({
                "ts": float(row.get("time") or 0),
                "domain": str(row.get("domain") or ""),
                "client": c_name,
                "ip": c_ip,
                "status": st_s,
                "server": server_name,
                "server_id": server_id,
            })
            if len(blk_rows) >= limit:
                break
    return blk_rows


def get_active_temp_allows(domain_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Return active (non-expired) temporary Pi-hole allow entries for status payloads."""
    now_ta = time.time()
    raw_ta = domain_data.get("temp_allows") or {}
    return [
        {
            "domain": d,
            "remaining_sec": max(1, int(round(float(v.get("expires_at", 0)) - now_ta))),
            "expires_at": float(v.get("expires_at", 0)),
        }
        for d, v in list(raw_ta.items())
        if isinstance(v, dict) and float(v.get("expires_at", 0)) > now_ta
    ]


# ---------------------------------------------------------------------------
# Proxmox Config / Interface / RRD Parsers
# ---------------------------------------------------------------------------

def parse_proxmox_size_to_gb(size_str: str) -> float | None:
    """Convert a Proxmox disk config size token (e.g. '32G', '4M', '1.5T') into GiB."""
    s = str(size_str or "").strip()
    if not s:
        return None
    m = _PROXMOX_SIZE_UNIT_RE.match(s)
    if not m:
        return None
    val = float(m.group(1))
    if val <= 0:
        return None
    unit = m.group(2).upper()
    if unit == "P":
        return val * (1024.0 ** 2)
    if unit == "T":
        return val * 1024.0
    if unit == "G":
        return val
    if unit == "M":
        return val / 1024.0
    if unit == "K":
        return val / (1024.0 ** 2)
    return val / (1024.0 ** 3)


def parse_proxmox_guest_disks(cdata: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    """Extract and sort attached disk definitions and storage pool names from a Proxmox guest config."""
    disks_found: list[dict[str, Any]] = []
    pools_seen: list[str] = []
    for k, v in (cdata or {}).items():
        if not _PROXMOX_DISK_KEY_RE.match(str(k)) or not isinstance(v, str):
            continue
        v_str = v.strip()
        if not v_str or v_str.startswith("none") or ":" not in v_str:
            continue
        first_tok = v_str.split(",", 1)[0].strip()
        if ":" not in first_tok:
            continue
        pool_name = first_tok.split(":", 1)[0].strip()
        if not pool_name or pool_name.startswith("/"):
            continue
        is_cd = "media=cdrom" in v_str
        sz_m = _PROXMOX_SIZE_RE.search(v_str)
        sz_str = sz_m.group(1).strip() if sz_m else ""
        sz_gb = parse_proxmox_size_to_gb(sz_str)
        disks_found.append({
            "slot": str(k),
            "storage": pool_name,
            "volid": first_tok,
            "size": sz_str,
            "size_gb": round(sz_gb, 3) if sz_gb is not None else None,
            "is_cdrom": is_cd,
        })
        if pool_name not in pools_seen:
            pools_seen.append(pool_name)

    def _disk_sort_key(d: dict[str, Any]) -> tuple[int, str]:
        # Order primary boot/root disks first (0), data disks (1), firmware/unused (2), CD-ROMs last (3)
        sl = d["slot"]
        if d["is_cdrom"]:
            return (3, sl)
        if sl.startswith(("efidisk", "tpmstate", "unused")):
            return (2, sl)
        return (0 if sl in ("rootfs", "scsi0", "virtio0", "sata0", "ide0") else 1, sl)

    disks_found.sort(key=_disk_sort_key)
    return disks_found, pools_seen


def parse_proxmox_fsinfo(fs_list: Any) -> dict[str, Any]:
    """Summarize QEMU Guest Agent `get-fsinfo` filesystems into real disk used/total GB and per-slot stats."""
    empty: dict[str, Any] = {"used_gb": None, "total_gb": None, "pct": None, "by_slot": {}}
    if not isinstance(fs_list, list) or not fs_list:
        return empty

    candidates: list[dict[str, Any]] = []
    any_has_disk = False
    for item in fs_list:
        if not isinstance(item, dict):
            continue
        total_b = item.get("total-bytes")
        used_b = item.get("used-bytes")
        if not isinstance(total_b, (int, float)) or not isinstance(used_b, (int, float)):
            continue
        if total_b <= 0 or used_b < 0:
            continue
        fstype = str(item.get("type") or "").strip().lower()
        if fstype in _PROXMOX_VIRTUAL_FS_TYPES:
            continue
        dev_name = str(item.get("name") or "").strip()
        dev_low = dev_name.lower()
        if dev_low.startswith(("zram", "loop", "sr", "cdrom")):
            continue
        disks_meta = item.get("disk") if isinstance(item.get("disk"), list) else []
        if disks_meta:
            any_has_disk = True
        slot_name: str | None = None
        for dm in disks_meta:
            if not isinstance(dm, dict):
                continue
            serial = str(dm.get("serial") or "")
            sm = _PROXMOX_FS_SLOT_RE.search(serial)
            if sm:
                slot_name = sm.group(1).lower()
                break
        candidates.append({
            "key": dev_low or str(item.get("mountpoint") or "").strip(),
            "used": float(used_b),
            "total": float(total_b),
            "has_disk": bool(disks_meta),
            "slot": slot_name,
        })

    if not candidates:
        return empty

    # When any entry reports backing block-device metadata, drop virtual/bind mounts lacking disk backing
    if any_has_disk:
        candidates = [c for c in candidates if c["has_disk"]]

    # Deduplicate bind-mounted views of the same block device by keeping the largest (total, used) report
    deduped: dict[str, dict[str, Any]] = {}
    for idx, c in enumerate(candidates):
        k = c["key"] or f"fs_{idx}"
        prev = deduped.get(k)
        if prev is None or (c["total"], c["used"]) > (prev["total"], prev["used"]):
            deduped[k] = c

    gb = float(1024 ** 3)
    total_used_b = 0.0
    total_cap_b = 0.0
    slot_acc: dict[str, list[float]] = {}
    for c in deduped.values():
        total_used_b += c["used"]
        total_cap_b += c["total"]
        if c["slot"]:
            acc = slot_acc.setdefault(c["slot"], [0.0, 0.0])
            acc[0] += c["used"]
            acc[1] += c["total"]

    if total_cap_b <= 0:
        return empty

    by_slot: dict[str, dict[str, Any]] = {}
    for sl, (su, st) in slot_acc.items():
        if st > 0:
            by_slot[sl] = {
                "used_gb": round(su / gb, 1),
                "total_gb": round(st / gb, 1),
                "pct": round((su / st) * 100.0, 1),
            }

    return {
        "used_gb": round(total_used_b / gb, 1),
        "total_gb": round(total_cap_b / gb, 1),
        "pct": round((total_used_b / total_cap_b) * 100.0, 1),
        "by_slot": by_slot,
    }


def parse_proxmox_ts_interfaces(ts_ifaces: list[dict[str, Any]]) -> dict[str, Any]:
    """Extract LAN IP, MAC, Tailscale IPv4/IPv6, and tunnel state from LXC interfaces."""
    ts_lan_ip: str | None = None
    ts_mac: str | None = None
    ts_vpn_ip: str | None = None
    ts_vpn_ip6: str | None = None
    ts_tunnel_up = False
    for ifc in ts_ifaces or []:
        if not isinstance(ifc, dict):
            continue
        iname = str(ifc.get("name") or "").strip().lower()
        inet_raw = str(ifc.get("inet") or "").strip()
        ip_only = inet_raw.split("/", 1)[0].strip() if inet_raw else ""
        if iname == "eth0":
            if ip_only:
                ts_lan_ip = ip_only
            hw = str(ifc.get("hwaddr") or ifc.get("hardware-address") or "").strip().lower()
            if hw and hw != "00:00:00:00:00:00":
                ts_mac = hw
        elif iname.startswith("tailscale"):
            if ip_only:
                ts_vpn_ip = ip_only
                ts_tunnel_up = True
            for ip_rec in (ifc.get("ip-addresses") or []):
                if not isinstance(ip_rec, dict):
                    continue
                addr = str(ip_rec.get("ip-address") or "").strip()
                atype = str(ip_rec.get("ip-address-type") or "").strip().lower()
                if atype == "inet" and addr and not ts_vpn_ip:
                    ts_vpn_ip = addr
                    ts_tunnel_up = True
                elif atype == "inet6" and addr.startswith("fd7a:"):
                    # Tailscale assigns IPv6 addresses exclusively inside its fd7a:115c:a1e0::/48 ULA prefix
                    ts_vpn_ip6 = addr
    return {
        "lan_ip": ts_lan_ip,
        "mac": ts_mac,
        "tailscale_ip": ts_vpn_ip,
        "tailscale_ipv6": ts_vpn_ip6,
        "tunnel_up": ts_tunnel_up,
    }


def normalize_proxmox_rrd_history(
    ts_rrd: list[dict[str, Any]],
    limit: int = 60,
) -> tuple[list[dict[str, Any]], float | None, float | None]:
    """Normalize Proxmox hourly RRD samples into `(history, last_rx_bps, last_tx_bps)`."""
    ts_hist: list[dict[str, Any]] = []
    last_rrd_rx: float | None = None
    last_rrd_tx: float | None = None
    for pt in ts_rrd or []:
        if not isinstance(pt, dict):
            continue
        t_s = pt.get("time")
        ni = pt.get("netin")
        no = pt.get("netout")
        if t_s is None or (ni is None and no is None):
            continue
        rx_v = round(max(0.0, float(ni or 0.0)), 1)
        tx_v = round(max(0.0, float(no or 0.0)), 1)
        ts_hist.append({"ts": int(t_s), "rx_bps": rx_v, "tx_bps": tx_v})
        last_rrd_rx = rx_v
        last_rrd_tx = tx_v
    return ts_hist[-limit:], last_rrd_rx, last_rrd_tx


# ---------------------------------------------------------------------------
# LAN CIDR & SSRF-Safe URL Validation Helpers
# ---------------------------------------------------------------------------

_LAN_IPV4_NETS: tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("10.0.0.0/8"),       # RFC1918 private LAN
    ipaddress.IPv4Network("172.16.0.0/12"),    # RFC1918 private LAN
    ipaddress.IPv4Network("192.168.0.0/16"),   # RFC1918 private LAN
    ipaddress.IPv4Network("127.0.0.0/8"),      # Loopback
    ipaddress.IPv4Network("169.254.0.0/16"),   # Link-local
    ipaddress.IPv4Network("100.64.0.0/10"),    # Tailscale CGNAT
)
_LAN_IPV6_NETS: tuple[ipaddress.IPv6Network, ...] = (
    ipaddress.IPv6Network("::1/128"),          # Loopback
    ipaddress.IPv6Network("fc00::/7"),         # Unique Local Address (incl. Tailscale fd7a::)
    ipaddress.IPv6Network("fe80::/10"),        # Link-local
)


def is_lan_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True if ip_obj falls strictly inside private LAN, loopback, link-local, or Tailscale CIDRs."""
    if isinstance(ip_obj, ipaddress.IPv4Address):
        return any(ip_obj in net for net in _LAN_IPV4_NETS)
    return any(ip_obj in net for net in _LAN_IPV6_NETS)


def normalize_lan_url(
    raw_url: str,
    default_scheme: str = "http",
    *,
    strip_trailing_slash: bool = True,
) -> tuple[bool, str, str]:
    """Validate and normalize a local/LAN/Tailscale service URL to prevent SSRF."""
    val = str(raw_url or "").strip()
    if strip_trailing_slash:
        val = val.rstrip("/")
    if not val:
        return True, "", ""

    scheme_def = "https" if default_scheme == "https" else "http"
    candidate = val if "://" in val else f"{scheme_def}://{val}"
    parsed = urlparse(candidate)
    if parsed.scheme not in ("http", "https"):
        return False, "", "Only http:// and https:// URLs are supported"
    if parsed.username or parsed.password:
        return False, "", "Embedded credentials are not allowed in service URLs"

    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "", "Missing hostname"

    allowed_host = host in ("localhost", "homeassistant.local") or host.endswith((".local", ".lan"))
    if not allowed_host:
        try:
            ip = ipaddress.ip_address(host)
            allowed_host = is_lan_ip(ip)
        except ValueError:
            allowed_host = False

    if not allowed_host:
        return False, "", f"Refusing non-LAN host ({host}); only private LAN, Tailscale, or .local hosts are allowed"

    try:
        port = parsed.port
    except ValueError:
        return False, "", "Invalid port number"

    # Wrap bare IPv6 literals in brackets when rebuilding netloc
    host_fmt = f"[{host}]" if ":" in host else host
    netloc = f"{host_fmt}:{port}" if port is not None else host_fmt
    clean_path = parsed.path.rstrip("/") if strip_trailing_slash else parsed.path
    normalized = urlunparse((parsed.scheme, netloc, clean_path, "", parsed.query, ""))
    return True, normalized, ""


__all__ = [
    "APPLE_HARDWARE_MODELS",
    "ASUS_BAND_MAP",
    "OUI_VENDORS",
    "_ber_decode_oid",
    "_ber_int",
    "_ber_len",
    "_ber_oid",
    "_ber_read_tlv",
    "_ber_tlv",
    "_esc_wifi_qr",
    "ber_decode_oid",
    "ber_int",
    "ber_len",
    "ber_oid",
    "ber_read_tlv",
    "ber_tlv",
    "build_snmp_v2c_get_packet",
    "build_wifi_qr_data_uri",
    "clean_asus_vendor",
    "decode_apple_model",
    "esc_wifi_qr",
    "extract_tailscale_routes",
    "extract_url_host_port",
    "get_active_temp_allows",
    "host_to_entity_slug",
    "is_lan_ip",
    "lookup_oui_vendor",
    "normalize_lan_url",
    "normalize_pihole_history",
    "normalize_pihole_recent_blocked",
    "normalize_pihole_system",
    "normalize_pihole_top_blocked",
    "normalize_pihole_top_clients",
    "normalize_pihole_versions",
    "normalize_proxmox_rrd_history",
    "parse_apg_password",
    "parse_asus_appget_payload",
    "parse_asus_guest_wifi_output",
    "parse_proxmox_fsinfo",
    "parse_proxmox_guest_disks",
    "parse_proxmox_size_to_gb",
    "parse_proxmox_ts_interfaces",
    "parse_snmp_v2c_response",
    "strip_url_to_host",
]
