"""Roku, Wake-on-LAN, LG webOS, and Vizio SmartCast media-device connector.

Isolates transport and hardware handshakes for four TV/streaming protocols:
- **Roku ECP-2 & HTTP ECP**: Authenticated WebSocket (`ws://<host>:8060/ecp-session`,
  subprotocol `ecp-2`, `Origin: iOS`, challenge-response auth) with legacy HTTP
  (`http://<host>:8060/{keypress,launch}`) fallbacks.
- **Roku Private Listening**: UDP RTP Opus audio receiver (port 6970) + RTCP
  control/keepalive (local port 6971 / remote port 5150), decoded via PyAV to
  48 kHz stereo s16 PCM and streamed over WebSocket to the browser.
- **Wake-on-LAN & LG webOS**: Multi-burst UDP magic packets (ports 9/7), ASUS
  router DHCP IP-drift lookup, SSAP TCP probe (ports 3000/3001), config-entry
  reload, and webOS IME/launcher calls.
- **Vizio SmartCast HTTPS API**: Self-signed HTTPS (`ssl=False`) with `AUTH`
  token header for `/key_command/`, `/state/device/power_mode`, and
  `/menu_native/dynamic/*`, plus a closed-loop HDMI-ARC CEC volume controller.

Pure key-encoding, XML, auth-hash, and magic-packet helpers live in
`home_hub.helpers.home_helpers`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import socket
import struct
import time
from typing import Any

import aiohttp
from aiohttp import web
from homeassistant.core import HomeAssistant

from .. import env_config
from ..helpers.home_helpers import (
    ROKU_AUTH_SEED,
    WEBOS_INACTIVE_STATES,
    _compute_auth_response,
    _is_tv_state_active,
    build_roku_type_keys,
    build_vizio_keylist,
    build_wol_magic_packets,
    compute_roku_auth_response,
    is_tv_state_active,
    parse_roku_apps_xml,
)
from ..shared import DOMAIN, _LOGGER, _get_local_ip, _pooled_session

# --- Roku Private Listening Protocol Constants ---

LOCAL_RTP_PORT = 6970
LOCAL_RTCP_PORT = 6971
DEFAULT_REMOTE_RTCP_PORT = 5150
VDLY_MICROSECONDS = 600000

# Pre-built RTCP packets (SSRC = 0):
#   0xc9 = Receiver Report (keepalive), 0xcb = BYE (session teardown),
#   0xcc = APP packets for Roku A/V sync delay (VDLY, in us) and client version (CVER = 2).
RTCP_RR_PACKET = b"\x80\xc9\x00\x01\x00\x00\x00\x00"
RTCP_BYE_PACKET = b"\x81\xcb\x00\x01\x00\x00\x00\x00"
RTCP_VDLY_PACKET = b"\x80\xcc\x00\x03\x00\x00\x00\x00VDLY" + struct.pack(">I", VDLY_MICROSECONDS)
RTCP_CVER_PACKET = b"\x80\xcc\x00\x03\x00\x00\x00\x00CVER" + struct.pack(">I", 2)


# --- Roku ECP-2 WebSocket & HTTP ECP Control ---


async def _ecp2_one_shot(roku_ip: str, req_payload: dict[str, Any], timeout: float = 5.0) -> dict[str, Any]:
    """Perform a single authenticated ECP-2 request over WebSocket and return the response dict."""
    async with aiohttp.ClientSession() as session:
        ecp_url = f"ws://{roku_ip}:8060/ecp-session"
        # Roku rejects ECP-2 WebSockets unless Origin matches an official mobile app value (e.g. "iOS").
        async with session.ws_connect(
            ecp_url,
            protocols=("ecp-2",),
            headers={"Origin": "iOS"},
            timeout=timeout,
        ) as ws:
            msg1 = await asyncio.wait_for(ws.receive_json(), timeout=timeout)
            challenge = msg1.get("param-challenge", "")
            if not challenge:
                raise RuntimeError(f"Missing challenge from {roku_ip}: {msg1}")

            auth_req = {
                "request": "authenticate",
                "request-id": "1",
                "param-response": _compute_auth_response(challenge),
                "param-client-friendly-name": "Wireless Speaker",
                "param-has-microphone": "false",
                "param-microphone-sample-rates": "1600",
            }
            await ws.send_str(json.dumps(auth_req))
            msg2 = await asyncio.wait_for(ws.receive_json(), timeout=timeout)
            if str(msg2.get("status")) != "200":
                raise RuntimeError(f"ECP-2 auth failed on {roku_ip}: {msg2}")

            req = dict(req_payload)
            req["request-id"] = "2"
            await ws.send_str(json.dumps(req))
            # Drain any unsolicited Roku notify frames until the matching response-id arrives.
            while True:
                msg = await asyncio.wait_for(ws.receive_json(), timeout=timeout)
                if msg.get("response-id") == "2":
                    return msg


async def _ecp2_send_keys(roku_ip: str, keys: list[str], timeout: float = 5.0) -> int:
    """Send a sequence of Roku keypresses over a single authenticated ECP-2 WebSocket session."""
    if not keys:
        return 0
    sent = 0
    async with aiohttp.ClientSession() as session:
        ecp_url = f"ws://{roku_ip}:8060/ecp-session"
        async with session.ws_connect(
            ecp_url,
            protocols=("ecp-2",),
            headers={"Origin": "iOS"},
            timeout=timeout,
        ) as ws:
            msg1 = await asyncio.wait_for(ws.receive_json(), timeout=timeout)
            challenge = msg1.get("param-challenge", "")
            if not challenge:
                raise RuntimeError(f"Missing challenge from {roku_ip}: {msg1}")

            auth_req = {
                "request": "authenticate",
                "request-id": "1",
                "param-response": _compute_auth_response(challenge),
                "param-client-friendly-name": "Wireless Speaker",
                "param-has-microphone": "false",
                "param-microphone-sample-rates": "1600",
            }
            await ws.send_str(json.dumps(auth_req))
            msg2 = await asyncio.wait_for(ws.receive_json(), timeout=timeout)
            if str(msg2.get("status")) != "200":
                raise RuntimeError(f"ECP-2 auth failed on {roku_ip}: {msg2}")

            for idx, k in enumerate(keys, start=2):
                req_id = str(idx)
                await ws.send_str(
                    json.dumps({
                        "request": "key-press",
                        "request-id": req_id,
                        "param-key": k,
                    })
                )
                try:
                    while True:
                        resp = await asyncio.wait_for(ws.receive_json(), timeout=1.5)
                        if str(resp.get("response-id")) == req_id:
                            break
                except asyncio.TimeoutError:
                    pass
                sent += 1
                # Pace multi-key text entry at 30ms so Roku on-screen keyboards do not coalesce keys.
                if len(keys) > 1:
                    await asyncio.sleep(0.03)
    return sent


async def roku_http_keypress(
    hass: HomeAssistant,
    roku_ip: str,
    key_name: str,
    *,
    fallback_remote_entity: str = "",
    timeout: float = 2.5,
) -> None:
    """Send a Roku ECP HTTP keypress with optional HA remote.send_command fallback."""
    if not roku_ip:
        return
    try:
        async with _pooled_session(hass) as session:
            async with session.post(f"http://{roku_ip}:8060/keypress/{key_name}", timeout=timeout) as _:
                pass
    except Exception:
        if fallback_remote_entity:
            try:
                await hass.services.async_call(
                    "remote",
                    "send_command",
                    {"entity_id": fallback_remote_entity, "command": key_name.lower()},
                    blocking=True,
                )
            except Exception:
                pass


async def roku_query_apps(roku_ip: str, *, timeout: float = 4.0) -> list[dict[str, str]]:
    """Query installed Roku channels via ECP-2 query-apps."""
    resp = await _ecp2_one_shot(roku_ip, {"request": "query-apps"}, timeout=timeout)
    b64_data = resp.get("content-data", "")
    xml_text = base64.b64decode(b64_data).decode("utf-8", errors="replace")
    return parse_roku_apps_xml(xml_text)


async def roku_query_icon(roku_ip: str, app_id: str, *, timeout: float = 5.0) -> tuple[bytes, str]:
    """Fetch a Roku channel icon over ECP-2, returning (image_bytes, content_type)."""
    resp = await _ecp2_one_shot(
        roku_ip,
        {"request": "query-icon", "param-channel-id": app_id},
        timeout=timeout,
    )
    b64_data = resp.get("content-data", "")
    img_bytes = base64.b64decode(b64_data)
    ctype = str(resp.get("content-type", "image/png"))
    return img_bytes, ctype


async def roku_launch_app(
    hass: HomeAssistant,
    roku_ip: str,
    app_id: str,
    *,
    content_id: str = "",
    media_type: str = "",
    allow_http_fallback: bool = False,
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Launch a Roku channel via ECP-2 (with optional HTTP ECP fallback)."""
    payload: dict[str, Any] = {
        "request": "launch",
        "param-channel-id": str(app_id),
    }
    if content_id:
        params_obj: dict[str, str] = {"contentId": content_id}
        if media_type:
            params_obj["mediaType"] = media_type
        payload["param-params"] = json.dumps(params_obj)
    try:
        return await _ecp2_one_shot(roku_ip, payload, timeout=timeout)
    except Exception:
        if not allow_http_fallback:
            raise
        async with _pooled_session(hass) as session:
            await session.post(f"http://{roku_ip}:8060/launch/{app_id}", timeout=3.0)
        return {"status": "200", "method": "http"}


async def roku_send_type_keys(
    hass: HomeAssistant,
    roku_ip: str,
    roku_keys: list[str],
    *,
    timeout: float = 5.0,
) -> tuple[str, int]:
    """Send Roku keypress list via ECP-2 with HTTP ECP fallback. Returns (method, sent_count)."""
    try:
        sent_cnt = await _ecp2_send_keys(roku_ip, roku_keys, timeout=timeout)
        return "ecp2", sent_cnt
    except Exception as ecp_err:
        _LOGGER.debug("ECP-2 key-press failed on %s (%s), trying HTTP ECP fallback", roku_ip, ecp_err)
        sent_cnt = 0
        async with _pooled_session(hass) as session:
            for k in roku_keys:
                async with session.post(
                    f"http://{roku_ip}:8060/keypress/{k}",
                    timeout=aiohttp.ClientTimeout(total=3.0),
                ) as resp:
                    if resp.status < 400:
                        sent_cnt += 1
                if len(roku_keys) > 1:
                    await asyncio.sleep(0.03)
        return "http", sent_cnt


# --- Roku Private Listening (RTP / RTCP / Opus Audio Bridge) ---


class _RtpProtocol(asyncio.DatagramProtocol):
    """UDP DatagramProtocol forwarding incoming Roku RTP packets to the session."""

    def __init__(self, session: RokuHeadphonesSession) -> None:
        self.session = session
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, addr: tuple[str, int]) -> None:
        self.session.on_rtp_datagram(data, addr)


class _RtcpProtocol(asyncio.DatagramProtocol):
    """UDP DatagramProtocol forwarding incoming Roku RTCP control packets to the session."""

    def __init__(self, session: RokuHeadphonesSession) -> None:
        self.session = session
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, addr: tuple[str, int]) -> None:
        self.session.on_rtcp_datagram(data, addr)


class RokuHeadphonesSession:
    """Manages an active Roku Private Listening (Headphones Mode) session."""

    def __init__(self, hass: HomeAssistant, roku_ip: str, browser_ws: web.WebSocketResponse) -> None:
        self.hass = hass
        self.roku_ip = roku_ip
        self.browser_ws = browser_ws
        self.local_ip = _get_local_ip(roku_ip)
        self.remote_rtcp_port = DEFAULT_REMOTE_RTCP_PORT

        self.rtp_transport: asyncio.DatagramTransport | None = None
        self.rtcp_transport: asyncio.DatagramTransport | None = None
        self.ecp_session: aiohttp.ClientSession | None = None
        self.ecp_ws: aiohttp.ClientWebSocketResponse | None = None

        self.got_xdly = asyncio.Event()
        self.got_ncli = asyncio.Event()
        self.closed = False
        self._streaming_ready = False
        self.rtp_packets_received = 0
        self.rtcp_packets_received = 0
        self.started_at = time.time()

        self._tasks: list[asyncio.Task[Any]] = []
        self._pcm_buffer = bytearray()
        self._send_queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=40)

        # Initialize PyAV Opus decoder (48kHz stereo signed 16-bit interleaved PCM)
        import av

        self._codec = av.CodecContext.create("opus", "r")
        self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)

    def on_rtcp_datagram(self, data: bytes, addr: tuple[str, int]) -> None:
        """Process incoming RTCP APP acknowledgments (XDLY/NCLI) from the Roku."""
        self.rtcp_packets_received += 1
        # PT 204 = RTCP APP; Roku replies XDLY to VDLY and NCLI to CVER.
        if len(data) >= 12 and data[1] == 204:
            name = data[8:12]
            if name == b"XDLY":
                self.got_xdly.set()
            elif name == b"NCLI":
                self.got_ncli.set()

    def on_rtp_datagram(self, data: bytes, addr: tuple[str, int]) -> None:
        """Decode an incoming RTP Opus packet into 20ms PCM chunks queued for the browser."""
        if self.closed or len(data) < 12:
            return
        # Demux RTCP packets (PT 200-204) when Roku multiplexes them onto the RTP port.
        if data[1] in (200, 201, 203, 204):
            self.on_rtcp_datagram(data, addr)
            return

        if not self._streaming_ready:
            return

        # Validate RTP v2 header and dynamic Opus payload type 97 negotiated in set-audio-output.
        b0, b1 = data[0], data[1]
        if (b0 >> 6) != 2:
            return
        pt = b1 & 0x7F
        if pt != 97:
            return

        # Advance past fixed 12-byte RTP header, CSRC list, and optional RFC 3550 extension header.
        cc = b0 & 0x0F
        offset = 12 + cc * 4
        if b0 & 0x10:
            if len(data) < offset + 4:
                return
            ext_words = struct.unpack(">H", data[offset + 2 : offset + 4])[0]
            offset += 4 + ext_words * 4

        if offset >= len(data):
            return

        opus_payload = data[offset:]
        self.rtp_packets_received += 1

        try:
            import av

            pkt = av.Packet(opus_payload)
            for frame in self._codec.decode(pkt):
                for rframe in self._resampler.resample(frame):
                    # 4 bytes per stereo s16 frame (2 channels * 2 bytes/sample); slice trims PyAV plane padding.
                    valid_bytes = rframe.samples * 4
                    self._pcm_buffer.extend(memoryview(rframe.planes[0])[:valid_bytes])

            # Emit 3840-byte chunks (960 stereo s16 samples = 20ms at 48kHz), dropping oldest on backpressure.
            while len(self._pcm_buffer) >= 3840:
                chunk = bytes(self._pcm_buffer[:3840])
                del self._pcm_buffer[:3840]
                if self._send_queue.full():
                    try:
                        self._send_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                try:
                    self._send_queue.put_nowait(chunk)
                except asyncio.QueueFull:
                    pass
        except Exception as err:
            if self.rtp_packets_received <= 5:
                _LOGGER.warning("Opus decode error: %s", err)

    async def _ws_sender_loop(self) -> None:
        """Drain decoded PCM audio frames onto the browser WebSocket."""
        while not self.closed and not self.browser_ws.closed:
            try:
                chunk = await self._send_queue.get()
                if self.closed or self.browser_ws.closed:
                    break
                await self.browser_ws.send_bytes(chunk)
            except asyncio.CancelledError:
                raise
            except Exception:
                await self.stop()
                break

    async def start(self) -> None:
        """Bind RTP/RTCP sockets, authenticate ECP-2, enable datagram audio, and spawn background loops."""
        loop = asyncio.get_running_loop()

        rtp_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        rtp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            rtp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except AttributeError:
            pass
        rtp_sock.bind((self.local_ip, LOCAL_RTP_PORT))
        rtp_sock.setblocking(False)

        rtcp_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        rtcp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            rtcp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except AttributeError:
            pass
        rtcp_sock.bind((self.local_ip, LOCAL_RTCP_PORT))
        rtcp_sock.setblocking(False)

        self.rtp_transport, _ = await loop.create_datagram_endpoint(lambda: _RtpProtocol(self), sock=rtp_sock)
        self.rtcp_transport, _ = await loop.create_datagram_endpoint(lambda: _RtcpProtocol(self), sock=rtcp_sock)

        self.ecp_session = aiohttp.ClientSession()
        ecp_url = f"ws://{self.roku_ip}:8060/ecp-session"
        self.ecp_ws = await self.ecp_session.ws_connect(
            ecp_url,
            protocols=("ecp-2",),
            headers={"Origin": "iOS"},
            timeout=5.0,
        )

        msg1 = await asyncio.wait_for(self.ecp_ws.receive_json(), timeout=5.0)
        challenge = msg1.get("param-challenge", "")
        if not challenge:
            raise RuntimeError(f"Unexpected ECP challenge message: {msg1}")

        auth_req = {
            "request": "authenticate",
            "request-id": "1",
            "param-response": _compute_auth_response(challenge),
            "param-client-friendly-name": "Wireless Speaker",
            "param-has-microphone": "false",
            "param-microphone-sample-rates": "1600",
        }
        await self.ecp_ws.send_str(json.dumps(auth_req))
        msg2 = await asyncio.wait_for(self.ecp_ws.receive_json(), timeout=5.0)
        if str(msg2.get("status")) != "200":
            raise RuntimeError(f"ECP auth failed: {msg2}")

        # Format: "<local_ip>:<rtp_port>:<opus_pt>:<samples_per_20ms_frame_at_48kHz>".
        devname = f"{self.local_ip}:{LOCAL_RTP_PORT}:97:960"
        audio_req = {
            "request": "set-audio-output",
            "request-id": "2",
            "param-audio-output": "datagram",
            "param-devname": devname,
        }
        await self.ecp_ws.send_str(json.dumps(audio_req))
        msg3 = await asyncio.wait_for(self.ecp_ws.receive_json(), timeout=5.0)
        if str(msg3.get("status")) != "200":
            raise RuntimeError(f"ECP set-audio-output failed: {msg3}")

        await self.browser_ws.send_json({
            "type": "state",
            "state": "streaming",
            "roku_ip": self.roku_ip,
            "local_ip": self.local_ip,
            "sample_rate": 48000,
            "channels": 2,
        })
        self._streaming_ready = True

        self._tasks.append(asyncio.create_task(self._ws_sender_loop()))
        self._tasks.append(asyncio.create_task(self._rtcp_rr_loop()))
        self._tasks.append(asyncio.create_task(self._rtcp_handshake()))
        self._tasks.append(asyncio.create_task(self._ecp_reader_loop()))

    def _send_rtcp(self, packet: bytes) -> None:
        """Transmit an RTCP packet from the RTP socket so Roku matches our registered source port."""
        if self.rtp_transport is not None and not self.closed:
            self.rtp_transport.sendto(packet, (self.roku_ip, self.remote_rtcp_port))

    async def _rtcp_rr_loop(self) -> None:
        """Send 1 Hz RTCP Receiver Reports to prevent Roku from timing out Private Listening."""
        while not self.closed:
            self._send_rtcp(RTCP_RR_PACKET)
            await asyncio.sleep(1.0)

    async def _rtcp_handshake(self) -> None:
        """Complete Roku's VDLY->XDLY and CVER->NCLI RTCP APP handshake with retries."""
        for _ in range(6):
            if self.closed:
                return
            self._send_rtcp(RTCP_VDLY_PACKET)
            try:
                await asyncio.wait_for(self.got_xdly.wait(), timeout=1.0)
                break
            except asyncio.TimeoutError:
                pass

        for _ in range(6):
            if self.closed:
                return
            self._send_rtcp(RTCP_CVER_PACKET)
            try:
                await asyncio.wait_for(self.got_ncli.wait(), timeout=1.0)
                break
            except asyncio.TimeoutError:
                pass

    async def _ecp_reader_loop(self) -> None:
        """Keep reading the ECP-2 WebSocket until Roku or local teardown closes it."""
        if self.ecp_ws is None:
            return
        try:
            async for msg in self.ecp_ws:
                if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                    break
        except Exception:
            pass

    async def stop(self) -> None:
        """Cancel background tasks, send RTCP BYE to restore TV speakers, and close transports."""
        if self.closed:
            return
        self.closed = True
        self._streaming_ready = False
        for t in self._tasks:
            t.cancel()
        self._tasks.clear()

        try:
            if self.rtp_transport is not None:
                self.rtp_transport.sendto(RTCP_BYE_PACKET, (self.roku_ip, self.remote_rtcp_port))
        except Exception:
            pass

        if self.rtp_transport is not None:
            self.rtp_transport.close()
            self.rtp_transport = None
        if self.rtcp_transport is not None:
            self.rtcp_transport.close()
            self.rtcp_transport = None

        if self.ecp_ws is not None and not self.ecp_ws.closed:
            await self.ecp_ws.close()
        if self.ecp_session is not None and not self.ecp_session.closed:
            await self.ecp_session.close()


# --- Wake-on-LAN & LG webOS TV Wake / Input Control ---


def _send_wol_packets_sync(mac_list: list[str], bursts: int = 1) -> list[str]:
    """Send a single synchronous Wake-on-LAN UDP magic packet burst (no blocking sleep)."""
    sent: list[str] = []
    valid = build_wol_magic_packets(mac_list)
    if not valid:
        return sent
    # Transmit to both limited broadcast and directed LAN broadcast on ports 9 & 7 for NIC compatibility.
    bcast_targets = tuple(dict.fromkeys(("255.255.255.255", env_config.LAN_BROADCAST_IP)))
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    try:
        for _ in range(max(1, bursts)):
            for m, pkt in valid:
                try:
                    for bcast in bcast_targets:
                        for port in (9, 7):
                            sock.sendto(pkt, (bcast, port))
                    if m not in sent:
                        sent.append(m)
                except Exception:
                    pass
    finally:
        sock.close()
    return sent


async def async_send_wol_packets(
    hass: HomeAssistant,
    mac_list: list[str],
    bursts: int = 3,
    interval_sec: float = 0.15,
) -> list[str]:
    """Send Wake-on-LAN UDP magic packet bursts spaced with non-blocking asyncio.sleep."""
    sent: list[str] = []
    count = max(1, bursts)
    for b_idx in range(count):
        batch = await hass.async_add_executor_job(_send_wol_packets_sync, mac_list, 1)
        for m in batch:
            if m not in sent:
                sent.append(m)
        if b_idx + 1 < count and interval_sec > 0:
            await asyncio.sleep(interval_sec)
    return sent


async def _find_live_ip_for_macs(hass: HomeAssistant, mac_list: list[str]) -> str:
    """Query HA's asuswrt integration for the current DHCP IP of any matching MAC."""
    mac_set = {m.strip().lower() for m in mac_list if m.strip()}
    if not mac_set:
        return ""
    try:
        for ce in hass.config_entries.async_entries("asuswrt"):
            rt = getattr(ce, "runtime_data", None)
            api = getattr(rt, "_api", None) if rt is not None else None
            if api is not None and hasattr(api, "async_get_connected_devices"):
                devs = await asyncio.wait_for(api.async_get_connected_devices(), timeout=4.0)
                if isinstance(devs, dict):
                    for d_mac, d_obj in devs.items():
                        m_lo = str(d_mac or "").strip().lower()
                        if m_lo in mac_set:
                            d_ip = str(getattr(d_obj, "ip", None) or getattr(d_obj, "ip_address", None) or "").strip()
                            if d_ip and d_ip != "0.0.0.0":
                                return d_ip
    except Exception:
        pass
    return ""


async def _probe_tcp_any(host: str, ports: tuple[int, ...] = (3000, 3001), timeout: float = 0.75) -> bool:
    """Return True as soon as any TCP port in `ports` accepts a connection (used for webOS SSAP)."""
    if not host:
        return False
    for port in ports:
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return True
        except Exception:
            continue
    return False


async def _launch_webos_app_on_entity(
    hass: HomeAssistant,
    entity_id: str,
    launch_source: str = "",
    launch_app_id: str = "",
) -> bool:
    """Launch an app/input on an LG webOS entity via source_list match, SSAP launcher, or raw source."""
    st = hass.states.get(entity_id)
    src_list = list(st.attributes.get("source_list") or []) if st else []
    matched_src = ""
    # Prefer exact case-insensitive source match, then substring match against HA's known source_list.
    if launch_source:
        ls_lo = launch_source.strip().lower()
        for s in src_list:
            if str(s).strip().lower() == ls_lo:
                matched_src = str(s)
                break
        if not matched_src:
            for s in src_list:
                if ls_lo in str(s).strip().lower():
                    matched_src = str(s)
                    break

    if matched_src:
        try:
            await hass.services.async_call(
                "media_player",
                "select_source",
                {"entity_id": entity_id, "source": matched_src},
                blocking=True,
            )
            return True
        except Exception as err:
            _LOGGER.warning("webOS select_source(%s) failed on %s: %s", matched_src, entity_id, err)

    if launch_app_id:
        try:
            await hass.services.async_call(
                "webostv",
                "command",
                {
                    "entity_id": entity_id,
                    "command": "system.launcher/launch",
                    "payload": {"id": launch_app_id},
                },
                blocking=True,
            )
            return True
        except Exception as err:
            _LOGGER.warning("webOS system.launcher/launch(%s) failed on %s: %s", launch_app_id, entity_id, err)

    if launch_source and not matched_src:
        try:
            await hass.services.async_call(
                "media_player",
                "select_source",
                {"entity_id": entity_id, "source": launch_source},
                blocking=True,
            )
            return True
        except Exception as err:
            _LOGGER.warning("webOS fallback select_source(%s) failed on %s: %s", launch_source, entity_id, err)
    return False


def _schedule_webos_wake_and_sync(
    hass: HomeAssistant,
    entity_id: str,
    mac_list: list[str],
    launch_source: str = "",
    launch_app_id: str = "",
) -> None:
    """Spawn a background watcher that reconciles DHCP IP drift, reloads webostv on boot, and launches an app."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    tasks_map: dict[str, asyncio.Task[Any]] = domain_data.setdefault("webos_wake_tasks", {})
    # Supersede any prior wake watcher for the same TV so concurrent wake presses do not race.
    old_task = tasks_map.get(entity_id)
    if old_task is not None and not old_task.done():
        old_task.cancel()

    async def _watcher() -> None:
        """Poll up to 42s for webOS boot, reload the config entry once SSAP responds, then launch."""
        try:
            deadline = time.monotonic() + 42.0
            reloads_done = 0
            last_reload_ts = 0.0
            last_ip_check_ts = 0.0
            webos_entries = list(hass.config_entries.async_entries("webostv"))
            target_entry = webos_entries[0] if webos_entries else None

            while time.monotonic() < deadline:
                st = hass.states.get(entity_id)
                if st is not None and _is_tv_state_active(st.state):
                    if launch_source or launch_app_id:
                        await asyncio.sleep(1.0)
                        ok = await _launch_webos_app_on_entity(hass, entity_id, launch_source, launch_app_id)
                        if not ok:
                            await asyncio.sleep(2.0)
                            await _launch_webos_app_on_entity(hass, entity_id, launch_source, launch_app_id)
                    return

                now = time.monotonic()
                cur_host = str(target_entry.data.get("host") or "").strip() if target_entry else ""

                # Periodically check ASUS router for DHCP IP drift on the LG TV's MACs
                if target_entry is not None and mac_list and (now - last_ip_check_ts) >= 3.0:
                    last_ip_check_ts = now
                    live_ip = await _find_live_ip_for_macs(hass, mac_list)
                    if live_ip and live_ip != cur_host:
                        _LOGGER.info("LG webOS TV IP changed %s -> %s; updating webostv config entry", cur_host, live_ip)
                        new_data = dict(target_entry.data)
                        new_data["host"] = live_ip
                        hass.config_entries.async_update_entry(target_entry, data=new_data)
                        cur_host = live_ip
                        reloads_done = 0  # Force fresh reload against new IP

                # As soon as webOS SSAP (3000/3001) responds, force immediate webostv reconnect
                if target_entry is not None and cur_host and reloads_done < 3 and (now - last_reload_ts) >= 5.5:
                    if await _probe_tcp_any(cur_host, (3000, 3001), timeout=0.75):
                        last_reload_ts = time.monotonic()
                        reloads_done += 1
                        _LOGGER.info(
                            "LG webOS TV reachable at %s; reloading webostv entry (attempt %d)",
                            cur_host,
                            reloads_done,
                        )
                        try:
                            await hass.config_entries.async_reload(target_entry.entry_id)
                        except Exception as rerr:
                            _LOGGER.warning("webostv reload error: %s", rerr)
                        await asyncio.sleep(2.0)
                        continue

                await asyncio.sleep(1.5)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _LOGGER.warning("webOS wake watcher error for %s: %s", entity_id, err)

    tasks_map[entity_id] = hass.async_create_task(_watcher())


async def webos_send_type_input(
    hass: HomeAssistant,
    tv_entity: str,
    *,
    text: str = "",
    special_key: str = "",
) -> None:
    """Send text or special navigation/IME keys to an LG webOS TV entity."""
    if text:
        await hass.services.async_call(
            "webostv",
            "command",
            {
                "entity_id": tv_entity,
                "command": "com.webos.service.ime/insertText",
                "payload": {"text": text, "replace": 0},
            },
            blocking=True,
        )
    if special_key:
        sk = special_key.lower()
        if sk == "backspace":
            await hass.services.async_call(
                "webostv",
                "command",
                {
                    "entity_id": tv_entity,
                    "command": "com.webos.service.ime/deleteCharacters",
                    "payload": {"count": 1},
                },
                blocking=True,
            )
        elif sk in ("enter", "return"):
            await hass.services.async_call(
                "webostv",
                "command",
                {
                    "entity_id": tv_entity,
                    "command": "com.webos.service.ime/sendEnterKey",
                },
                blocking=True,
            )
        elif sk in ("select", "ok", "search"):
            await hass.services.async_call(
                "webostv",
                "button",
                {"entity_id": tv_entity, "button": "ENTER"},
                blocking=True,
            )
        elif sk == "back":
            await hass.services.async_call(
                "webostv",
                "button",
                {"entity_id": tv_entity, "button": "BACK"},
                blocking=True,
            )


# --- Vizio SmartCast HTTPS API & Closed-Loop CEC Volume Control ---


def vizio_lookup_connection(hass: HomeAssistant, tv_entity: str, tv_remote: str) -> tuple[str, str]:
    """Look up Vizio SmartCast host and auth token from HA's vizio config entry."""
    vizio_host = ""
    vizio_token = ""
    try:
        from homeassistant.helpers import entity_registry as er

        ent_reg = er.async_get(hass)
        for cand_eid in (tv_entity, tv_remote):
            if not cand_eid:
                continue
            ent_entry = ent_reg.async_get(cand_eid)
            if ent_entry and ent_entry.config_entry_id:
                cfg_entry = hass.config_entries.async_get_entry(ent_entry.config_entry_id)
                if cfg_entry and cfg_entry.domain == "vizio":
                    vizio_host = str(cfg_entry.data.get("host") or "").strip()
                    # Check both modern "access_token" and legacy "auth_token" HA config keys.
                    vizio_token = str(
                        cfg_entry.data.get("access_token") or cfg_entry.data.get("auth_token") or ""
                    ).strip()
                    if vizio_host:
                        break
    except Exception as er_err:
        _LOGGER.debug("Vizio entity registry lookup error: %s", er_err)
    return vizio_host, vizio_token


async def vizio_send_key_command(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    text: str = "",
    special_key: str = "",
) -> tuple[str, int] | None:
    """Send SmartCast key_command batches to a Vizio TV. Returns (normalized_host, sent_count) or None."""
    keylist = build_vizio_keylist(text=text, special_key=special_key)
    if not vizio_host or not keylist:
        return None

    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    url = f"https://{host_port}/key_command/"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token

    sent_cnt = 0
    async with _pooled_session(hass) as session:
        # Send in small batches of 6 keys so SmartCast on-screen keyboard never drops input
        for i in range(0, len(keylist), 6):
            chunk = keylist[i : i + 6]
            async with session.put(
                url,
                json={"KEYLIST": chunk},
                headers=headers,
                ssl=False,
                timeout=aiohttp.ClientTimeout(total=4.0),
            ) as resp:
                if resp.status < 400:
                    sent_cnt += len(chunk)
            if i + 6 < len(keylist):
                await asyncio.sleep(0.06)
    return host_port, sent_cnt


async def vizio_get_audio_settings(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    timeout: float = 4.0,
) -> dict[str, Any] | None:
    """Read Vizio SmartCast /menu_native/dynamic/tv_settings/audio (non-mutating)."""
    if not vizio_host:
        return None
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    url = f"https://{host_port}/menu_native/dynamic/tv_settings/audio"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token
    async with _pooled_session(hass) as session:
        async with session.get(
            url,
            headers=headers,
            ssl=False,
            timeout=aiohttp.ClientTimeout(total=timeout),
        ) as resp:
            if resp.status >= 400:
                return {"error": f"HTTP {resp.status}", "host": host_port}
            data = await resp.json(content_type=None)
            items = []
            for it in (data.get("ITEMS") or []):
                if isinstance(it, dict):
                    items.append({
                        "cname": it.get("CNAME"),
                        "name": it.get("NAME"),
                        "value": it.get("VALUE"),
                        "type": it.get("TYPE"),
                        "min": it.get("MINIMUM"),
                        "max": it.get("MAXIMUM"),
                        "enabled": it.get("ENABLED"),
                    })
            return {"host": host_port, "status": data.get("STATUS"), "items": items}


async def vizio_get_volume_info(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    timeout: float = 3.0,
) -> dict[str, Any]:
    """Read live Vizio SmartCast volume, hashval, and enabled flag directly from the TV."""
    if not vizio_host:
        return {"volume": None, "hashval": None, "enabled": None}
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token

    async def _fetch_endpoint(path: str) -> list[dict[str, Any]]:
        url = f"https://{host_port}{path}"
        async with _pooled_session(hass) as session:
            async with session.get(
                url,
                headers=headers,
                ssl=False,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status >= 400:
                    return []
                payload = await resp.json(content_type=None)
                items = payload.get("ITEMS") if isinstance(payload, dict) else None
                return [it for it in (items or []) if isinstance(it, dict)]

    vol_val: int | None = None
    hashval: int | None = None
    enabled: str | None = None
    tv_speakers: str | None = None

    # Probe TV-specific and soundbar-specific menu_native paths in priority order.
    for path in (
        "/menu_native/dynamic/tv_settings/audio/volume",
        "/menu_native/dynamic/tv_settings/audio",
        "/menu_native/dynamic/audio_settings/volume",
    ):
        try:
            items = await _fetch_endpoint(path)
        except Exception:
            items = []
        for it in items:
            cname = str(it.get("CNAME") or "").lower()
            if cname == "volume" and isinstance(it.get("VALUE"), (int, float)):
                vol_val = max(0, min(100, int(round(float(it["VALUE"])))))
                if it.get("HASHVAL") is not None:
                    try:
                        hashval = int(it["HASHVAL"])
                    except (TypeError, ValueError):
                        hashval = None
                if it.get("ENABLED") is not None:
                    enabled = str(it["ENABLED"])
            elif cname == "tv_speakers" and it.get("VALUE") is not None:
                tv_speakers = str(it["VALUE"])
        if vol_val is not None:
            break

    return {
        "volume": vol_val,
        "hashval": hashval,
        "enabled": enabled,
        "tv_speakers": tv_speakers,
        "host": host_port,
    }


async def vizio_set_mute(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    muted: bool = False,
    timeout: float = 3.0,
) -> bool:
    """Send explicit SmartCast MUTE_OFF (5, 2) or MUTE_ON (5, 3) keypress (idempotent)."""
    if not vizio_host:
        return False
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    url = f"https://{host_port}/key_command/"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token
    code = 3 if muted else 2
    try:
        async with _pooled_session(hass) as session:
            async with session.put(
                url,
                json={"KEYLIST": [{"CODESET": 5, "CODE": code, "ACTION": "KEYPRESS"}]},
                headers=headers,
                ssl=False,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                return resp.status < 400
    except Exception:
        return False


async def vizio_get_live_audio_state(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    timeout: float = 2.5,
) -> dict[str, Any]:
    """Quickly read live Vizio volume & mute state (works even in Quick Start standby)."""
    if not vizio_host:
        return {"volume": None, "muted": None, "enabled": None}
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token

    async def _get_mute() -> bool | None:
        url = f"https://{host_port}/menu_native/dynamic/tv_settings/audio/mute"
        try:
            async with _pooled_session(hass) as session:
                async with session.get(
                    url,
                    headers=headers,
                    ssl=False,
                    timeout=aiohttp.ClientTimeout(total=timeout),
                ) as resp:
                    if resp.status >= 400:
                        return None
                    payload = await resp.json(content_type=None)
                    for it in (payload.get("ITEMS") or []):
                        if isinstance(it, dict) and str(it.get("CNAME") or "").lower() == "mute":
                            val = str(it.get("VALUE") or "").strip().lower()
                            if val in ("on", "true", "1"):
                                return True
                            if val in ("off", "false", "0"):
                                return False
        except Exception:
            return None
        return None

    vol_info, muted_val = await asyncio.gather(
        vizio_get_volume_info(hass, vizio_host, vizio_token, timeout=timeout),
        _get_mute(),
    )
    return {
        "volume": vol_info.get("volume"),
        "muted": muted_val,
        "enabled": vol_info.get("enabled"),
        "host": host_port,
    }


async def vizio_get_power_and_input(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    *,
    timeout: float = 2.5,
) -> dict[str, Any]:
    """Read live Vizio SmartCast power state and current HDMI input in parallel."""
    if not vizio_host:
        return {"power_on": None, "current_input": None, "host": ""}
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token

    async def _fetch_power() -> bool | None:
        url = f"https://{host_port}/state/device/power_mode"
        try:
            async with _pooled_session(hass) as session:
                async with session.get(
                    url,
                    headers=headers,
                    ssl=False,
                    timeout=aiohttp.ClientTimeout(total=timeout),
                ) as resp:
                    if resp.status >= 400:
                        return None
                    payload = await resp.json(content_type=None)
                    for it in (payload.get("ITEMS") or []):
                        if isinstance(it, dict) and str(it.get("CNAME") or "").lower() == "power_mode":
                            val = it.get("VALUE")
                            if isinstance(val, (int, float)):
                                return int(val) == 1
                            s_val = str(val or "").strip().lower()
                            if s_val in ("1", "on", "true"):
                                return True
                            if s_val in ("0", "off", "false"):
                                return False
        except Exception:
            return None
        return None

    async def _fetch_input() -> str | None:
        url = f"https://{host_port}/menu_native/dynamic/tv_settings/devices/current_input"
        try:
            async with _pooled_session(hass) as session:
                async with session.get(
                    url,
                    headers=headers,
                    ssl=False,
                    timeout=aiohttp.ClientTimeout(total=timeout),
                ) as resp:
                    if resp.status >= 400:
                        return None
                    payload = await resp.json(content_type=None)
                    for it in (payload.get("ITEMS") or []):
                        if isinstance(it, dict) and str(it.get("CNAME") or "").lower() == "current_input":
                            val = str(it.get("VALUE") or "").strip()
                            if val:
                                return val
        except Exception:
            return None
        return None

    power_on, cur_input = await asyncio.gather(_fetch_power(), _fetch_input())
    return {
        "power_on": power_on,
        "current_input": cur_input,
        "host": host_port,
    }


async def vizio_send_volume_steps(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    direction: int,
    count: int,
    *,
    chunk_size: int = 4,
    chunk_delay: float = 0.12,
    timeout: float = 4.0,
) -> int:
    """Send paced Vizio SmartCast VOL_UP/VOL_DOWN keypresses in CEC-safe small chunks."""
    if not vizio_host or count <= 0 or direction == 0:
        return 0
    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    url = f"https://{host_port}/key_command/"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token
    code = 1 if direction > 0 else 0
    key_obj = {"CODESET": 5, "CODE": code, "ACTION": "KEYPRESS"}
    csize = max(1, min(6, int(chunk_size)))

    sent = 0
    async with _pooled_session(hass) as session:
        rem = int(count)
        while rem > 0:
            batch_n = min(csize, rem)
            async with session.put(
                url,
                json={"KEYLIST": [key_obj] * batch_n},
                headers=headers,
                ssl=False,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status < 400:
                    sent += batch_n
            rem -= batch_n
            if rem > 0 and chunk_delay > 0:
                await asyncio.sleep(chunk_delay)
    return sent


async def vizio_set_volume_closed_loop(
    hass: HomeAssistant,
    vizio_host: str,
    vizio_token: str,
    target_vol: int,
    *,
    timeout: float = 3.5,
    ha_read_volume: Any = None,
    on_unmuted: Any = None,
    max_volume: int = 100,
) -> dict[str, Any]:
    """Set Vizio volume accurately across both internal TV speakers and HDMI-ARC CEC soundbars.

    Tries direct SmartCast MODIFY when volume setting is enabled (internal speakers),
    then falls back to hardware-matched paced closed-loop stepping that prevents CEC queue
    overflow, enforces `max_volume` ceiling trims if CEC overshoots, auto-unmutes when
    moving up from 0, and filters transient 0s.
    """
    cap_vol = max(1, min(100, int(round(float(max_volume)))))
    target = max(0, min(cap_vol, int(round(float(target_vol)))))
    if not vizio_host:
        return {"ok": False, "error": "Missing vizio_host", "target": target}

    host_port = vizio_host if ":" in vizio_host else f"{vizio_host}:{env_config.VIZIO_DEFAULT_PORT}"
    headers = {"Content-Type": "application/json"}
    if vizio_token:
        headers["AUTH"] = vizio_token

    async def _read_vol_now() -> dict[str, Any]:
        inf = await vizio_get_volume_info(hass, vizio_host, vizio_token, timeout=timeout)
        if inf.get("volume") is None and callable(ha_read_volume):
            try:
                hv = await ha_read_volume()
                if isinstance(hv, (int, float)):
                    inf["volume"] = max(0, min(100, int(round(float(hv)))))
                    inf["source"] = "ha_entity"
            except Exception:
                pass
        return inf

    info = await _read_vol_now()
    cur = info.get("volume")
    if cur is None:
        await asyncio.sleep(0.25)
        info = await _read_vol_now()
        cur = info.get("volume")
    if cur is None:
        return {"ok": False, "error": "Unable to read Vizio volume", "target": target, "host": host_port}

    if cur == target:
        did_unmute = False
        if target > 0:
            did_unmute = await vizio_set_mute(hass, vizio_host, vizio_token, muted=False, timeout=timeout)
            if did_unmute and callable(on_unmuted):
                try:
                    await on_unmuted()
                except Exception:
                    pass
        return {
            "ok": True,
            "volume": cur,
            "target": target,
            "method": "noop",
            "steps_sent": 0,
            "unmuted": did_unmute,
        }

    # Direct MODIFY only works when volume setting is ENABLED (internal TV speakers).
    # When ENABLED="FALSE" (HDMI-ARC soundbars), Vizio temporarily accepts MODIFY in its
    # local cache and then snaps right back to the soundbar's real CEC volume 2s later!
    modify_resp_status: str | None = None
    if info.get("hashval") is not None and str(info.get("enabled") or "").upper() != "FALSE":
        try:
            url = f"https://{host_port}/menu_native/dynamic/tv_settings/audio/volume"
            async with _pooled_session(hass) as session:
                async with session.put(
                    url,
                    json={"REQUEST": "MODIFY", "VALUE": target, "HASHVAL": info["hashval"]},
                    headers=headers,
                    ssl=False,
                    timeout=aiohttp.ClientTimeout(total=timeout),
                ) as resp:
                    if resp.status < 400:
                        try:
                            mdata = await resp.json(content_type=None)
                            modify_resp_status = str((mdata.get("STATUS") or {}).get("RESULT") or "")
                        except Exception:
                            modify_resp_status = str(resp.status)
                        await asyncio.sleep(0.45)
                        after = await _read_vol_now()
                        after_v = after.get("volume")
                        if after_v is not None and abs(after_v - target) <= 1:
                            did_unmute = False
                            if target > 0 and cur == 0:
                                did_unmute = await vizio_set_mute(hass, vizio_host, vizio_token, muted=False, timeout=timeout)
                                if did_unmute and callable(on_unmuted):
                                    try:
                                        await on_unmuted()
                                    except Exception:
                                        pass
                            return {
                                "ok": True,
                                "volume": after_v,
                                "target": target,
                                "initial": cur,
                                "method": "modify",
                                "modify_status": modify_resp_status,
                                "steps_sent": 0,
                                "unmuted": did_unmute,
                            }
                        if after_v is not None and not (target > cur and cur > 0 and after_v == 0):
                            cur = after_v
        except Exception as merr:
            _LOGGER.debug("Vizio MODIFY volume fallback (%s): %s", host_port, merr)

    # Hardware-matched single-key-per-PUT closed-loop stepping for HDMI-ARC CEC soundbars:
    # Live benchmarks on Vizio + VIZIO AIO soundbar proved the physical HDMI-CEC ceiling is
    # ~4-5 steps/sec (even with KEYDOWN press-and-hold!). Sending faster than ~6 keys/sec
    # overflows the TV's CEC queue and drops keys without making the soundbar move faster.
    # Sending 1 key per PUT at 0.11s spacing (~5.5-6 keys/sec including RTT) in <=16-click
    # budget-capped chunks runs right at the hardware speed limit with minimal drops,
    # auto-unmutes when rising off 0, and ALWAYS settles before returning so the slider
    # never snaps back to a stale mid-drain reading.
    initial_cur = cur
    initial_dir = 1 if target > cur else -1
    # Require exact match at endpoints (0 / cap / 100), allowing +/-1 mid-scale to avoid CEC hunting.
    tol = 0 if target in (0, cap_vol, 100) else 1
    step_gain = 1.0
    total_steps = 0
    leg_start_vol = cur
    leg_steps_sent = 0
    reversals = 0
    cap_trims = 0
    stalls = 0
    did_unmute = False
    last_settled = True
    last_dir = initial_dir
    last_sent = 0
    passes_log: list[dict[str, Any]] = []

    async def _read_valid_once(direction: int, prev_vol: int) -> int | None:
        """Read volume once, discarding transient 0 glitches reported mid-rise over HDMI-CEC."""
        after = await _read_vol_now()
        cand = after.get("volume")
        if cand is not None and not (direction > 0 and prev_vol > 0 and cand == 0):
            return cand
        return None

    async def _wait_settled_volume(direction: int, prev_vol: int, clicks_sent: int) -> int | None:
        """Wait for the CEC command queue to drain until two consecutive reads match."""
        await asyncio.sleep(min(1.9, 0.70 + 0.09 * min(clicks_sent, 14)))
        last_valid: int | None = None
        for _ in range(7):
            cand = await _read_valid_once(direction, prev_vol)
            if cand is not None:
                if last_valid is not None and cand == last_valid:
                    return cand
                last_valid = cand
                await asyncio.sleep(0.50)
            else:
                await asyncio.sleep(0.45)
        return last_valid

    for pass_num in range(1, 17):
        err = target - cur
        over_cap = cur > cap_vol
        if (abs(err) <= tol and not over_cap) or total_steps >= 165:
            break
        direction = 1 if err > 0 else -1
        if direction != initial_dir:
            if over_cap and direction < 0:
                if cap_trims >= 3:
                    break
                cap_trims += 1
            else:
                if reversals >= 1:
                    break
                reversals += 1
            leg_start_vol = cur
            leg_steps_sent = 0

        leg_est_total = max(1, int(round(abs(target - leg_start_vol) / max(1.0, step_gain))))
        leg_rem_budget = max(0, leg_est_total - leg_steps_sent)

        if pass_num == 1:
            clicks = abs(err) if abs(err) <= 10 else 6
        else:
            est_clicks = max(1, int(round(abs(err) / max(1.0, step_gain))))
            max_chunk = 8 if direction != initial_dir else 16
            if leg_rem_budget > 0:
                clicks = min(max_chunk, est_clicks, leg_rem_budget)
            else:
                clicks = min(max_chunk, est_clicks)
            clicks = max(1, clicks)

        sent = await vizio_send_volume_steps(
            hass,
            vizio_host,
            vizio_token,
            direction,
            clicks,
            chunk_size=1,
            chunk_delay=0.11,
            timeout=timeout,
        )
        total_steps += sent
        leg_steps_sent += sent
        last_dir = direction
        last_sent = sent
        if sent <= 0:
            break

        # If lifting volume off 0 (which auto-mutes Vizio TVs/soundbars), immediately send
        # explicit MUTE_OFF (5, 2) once volume has started rising so audio & UI unmute right away
        if target > 0 and not did_unmute and (initial_cur == 0 or cur == 0) and direction > 0:
            did_unmute = await vizio_set_mute(hass, vizio_host, vizio_token, muted=False, timeout=timeout)
            if did_unmute and callable(on_unmuted):
                try:
                    await on_unmuted()
                except Exception:
                    pass

        rem_budget_after = leg_est_total - leg_steps_sent
        est_rem = abs(err) - sent * step_gain
        is_small_first = (pass_num == 1 and abs(err) <= 10)
        need_full_settle = (
            is_small_first
            or (rem_budget_after <= 0)
            or (est_rem <= 8)
            or (direction != initial_dir)
            or (total_steps >= 165)
        )

        if need_full_settle:
            next_v = await _wait_settled_volume(direction, cur, sent)
            last_settled = True
        elif pass_num == 1:
            await asyncio.sleep(0.50)
            next_v = await _read_valid_once(direction, cur)
            last_settled = False
            if next_v is None:
                next_v = await _wait_settled_volume(direction, cur, sent)
                last_settled = True
        else:
            # Minimal cruising pause; GET RTT itself provides ~100ms drain window
            await asyncio.sleep(0.25)
            next_v = await _read_valid_once(direction, cur)
            last_settled = False
            if next_v is None:
                next_v = await _wait_settled_volume(direction, cur, sent)
                last_settled = True

        if next_v is None:
            stalls += 1
            if stalls >= 2:
                break
            continue

        moved = (next_v - cur) * direction
        passes_log.append({"pass": pass_num, "from": cur, "sent": sent * direction, "to": next_v})
        cur = next_v

        if need_full_settle:
            leg_start_vol = cur
            leg_steps_sent = 0

        if moved <= 0:
            stalls += 1
            if stalls >= 2:
                break
        else:
            stalls = 0
            # Calibrate step_gain only on Pass 1 so late-draining cruising clicks never inflate gain
            if pass_num == 1 and moved > sent + 1:
                step_gain = max(1.0, min(6.0, moved / max(1, sent)))

    if not last_settled and total_steps > 0:
        final_v = await _wait_settled_volume(last_dir, cur, last_sent)
        if final_v is not None:
            cur = final_v

    return {
        "ok": True,
        "volume": cur,
        "target": target,
        "initial": initial_cur,
        "method": "closed_loop",
        "modify_status": modify_resp_status,
        "steps_sent": total_steps,
        "unmuted": did_unmute,
        "passes": passes_log,
    }
