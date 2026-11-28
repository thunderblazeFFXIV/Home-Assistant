"""Lightweight hermetic stubs for Home Assistant, aiohttp, yaml, and defusedxml.

Allows the entire Home Hub unit test suite to run with zero external package
dependencies and zero live network/HA connections, while remaining 100%
compatible when real Home Assistant / aiohttp / PyYAML packages are installed.

Organized into two layers:
1. **Module installers** (`install_stubs`): lazily inject minimal stdlib-backed
   shims into ``sys.modules`` (``defusedxml``, ``yaml``, ``aiohttp``,
   ``homeassistant``, plus a Windows DST-aware ``America/New_York`` ZoneInfo
   fallback). Passing ``force=True`` replaces real ``aiohttp``/``homeassistant``
   modules so subprocess runs remain hermetic even inside a live HA host.
2. **In-memory fakes** (``FakeHomeAssistant``, ``FakeClientSession``,
   ``FakeResponse``, ``FakeRequest`` and registry/service/bus sub-fakes): record
   outbound calls and state mutations for deterministic assertions.
"""

from __future__ import annotations

import asyncio
import datetime as _dt
import json
import os
import sys
import types
import xml.etree.ElementTree as std_et
import zoneinfo as _zoneinfo
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple


# ---------------------------------------------------------------------------
# Minimal Stub Modules (installed only if the real package is unavailable)
# ---------------------------------------------------------------------------

def _ensure_module(name: str, is_pkg: bool = False, *, force: bool = False) -> types.ModuleType:
    """Return an existing ``sys.modules`` entry or install a fresh stub module.

    When ``force=True``, always creates and registers a new module so tests do
    not leak state from previously imported third-party packages.
    """
    mod = None if force else sys.modules.get(name)
    if mod is None:
        mod = types.ModuleType(name)
        if is_pkg:
            # Setting __path__ marks the module as a package so submodule imports resolve.
            mod.__path__ = []  # type: ignore[attr-defined]
        sys.modules[name] = mod
    return mod


def _install_defusedxml_stub() -> None:
    """Shim ``defusedxml.ElementTree`` with stdlib ``xml.etree.ElementTree`` when absent."""
    try:
        import defusedxml.ElementTree  # noqa: F401
        return
    except ImportError:
        pass
    pkg = _ensure_module("defusedxml", is_pkg=True)
    sub = _ensure_module("defusedxml.ElementTree")
    sub.fromstring = std_et.fromstring
    sub.Element = std_et.Element
    sub.ParseError = std_et.ParseError
    pkg.ElementTree = sub


def _install_yaml_stub() -> None:
    """Install a minimal flat ``key: value`` ``yaml.safe_load`` stub when PyYAML is absent.

    Supports single/double-quoted strings, escape sequences, empty (``None``)
    values, and inline ``#`` comments. Raises ``ValueError`` on malformed lines
    or unclosed quotes so secrets-loader regex-fallback paths trigger just like
    PyYAML's ``YAMLError``.
    """
    try:
        import yaml  # noqa: F401
        return
    except ImportError:
        pass

    yaml_mod = _ensure_module("yaml")

    def safe_load(raw_text: Any) -> Any:
        """Parse a flat YAML mapping (sufficient for HA ``secrets.yaml`` tests)."""
        if raw_text is None:
            return None
        if hasattr(raw_text, "read"):
            raw_text = raw_text.read()
        lines = str(raw_text).splitlines()
        out: Dict[str, Any] = {}
        for raw_line in lines:
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if ":" not in line:
                raise ValueError(f"Invalid YAML line: {line}")
            key, val = line.split(":", 1)
            key = key.strip()
            val = val.strip()
            if val and val[0] in ('"', "'"):
                quote_ch = val[0]
                if len(val) < 2 or val[-1] != quote_ch:
                    raise ValueError(f"Unclosed quote in YAML: {line}")
                inner = val[1:-1]
                if quote_ch == '"':
                    inner = (
                        inner.replace('\\"', '"')
                        .replace("\\n", "\n")
                        .replace("\\r", "\r")
                        .replace("\\\\", "\\")
                    )
                out[key] = inner
            elif val == "":
                out[key] = None
            else:
                if " #" in val:
                    val = val.split(" #", 1)[0].strip()
                out[key] = val
        return out

    yaml_mod.safe_load = safe_load


def _install_aiohttp_stub(*, force: bool = False) -> None:
    """Install minimal ``aiohttp`` and ``aiohttp.web`` primitives used by connectors and views.

    Provides client types (``ClientTimeout``, ``BasicAuth``, ``FormData``,
    ``WSMsgType``) and server response wrappers (``Response``, ``FileResponse``,
    ``StreamResponse``, ``WebSocketResponse``, ``json_response``) that capture
    written payloads in memory for direct inspection by tests.
    """
    if not force:
        try:
            import aiohttp  # noqa: F401
            return
        except ImportError:
            pass

    aio = _ensure_module("aiohttp", is_pkg=True, force=force)
    web = _ensure_module("aiohttp.web", force=force)

    class ClientTimeout:
        def __init__(self, total: float | None = None, connect: float | None = None, sock_read: float | None = None) -> None:
            self.total = total
            self.connect = connect
            self.sock_read = sock_read

    class BasicAuth:
        def __init__(self, login: str, password: str = "", encoding: str = "latin1") -> None:
            self.login = login
            self.password = password
            self.encoding = encoding

        def __eq__(self, other: object) -> bool:
            return isinstance(other, BasicAuth) and self.login == other.login and self.password == other.password

    class FormData:
        """Records multipart form fields added by upload connectors (e.g. sec_scanner, sonarqube)."""

        def __init__(self) -> None:
            self.fields: List[Dict[str, Any]] = []

        def add_field(
            self,
            name: str,
            value: Any,
            *,
            content_type: str | None = None,
            filename: str | None = None,
        ) -> None:
            self.fields.append({
                "name": name,
                "value": value,
                "content_type": content_type,
                "filename": filename,
            })

    class ClientSession:
        pass

    class WSMsgType:
        """Numeric frame type constants mirroring ``aiohttp.WSMsgType``."""

        TEXT = 1
        BINARY = 2
        CLOSE = 8
        CLOSED = 257
        ERROR = 258

    class Response:
        """In-memory ``aiohttp.web.Response`` with sync ``.json()`` helper for view assertions."""

        def __init__(
            self,
            *,
            body: bytes = b"",
            text: str | None = None,
            status: int = 200,
            headers: Dict[str, str] | None = None,
            content_type: str | None = None,
            charset: str | None = None,
        ) -> None:
            self.status = status
            self.headers = dict(headers or {})
            if content_type:
                self.headers["Content-Type"] = content_type
            self.charset = charset
            if text is not None:
                self.text = text
                self.body = text.encode(charset or "utf-8")
            else:
                self.body = body
                self.text = body.decode(charset or "utf-8", errors="replace")

        def json(self) -> Any:
            return json.loads(self.text)

    class WebSocketResponse:
        """In-memory server WebSocket stub recording outbound JSON/binary frames."""

        def __init__(self, **_kwargs: Any) -> None:
            self.closed = False
            self.sent_json: List[Any] = []
            self.sent_bytes: List[bytes] = []
            self._incoming: List[Any] = []

        async def prepare(self, _request: Any) -> Any:
            return self

        async def send_json(self, data: Any) -> None:
            self.sent_json.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent_bytes.append(data)

        async def close(self) -> None:
            self.closed = True

        def __aiter__(self):
            self._idx = 0
            return self

        async def __anext__(self):
            if self._idx >= len(self._incoming):
                raise StopAsyncIteration
            item = self._incoming[self._idx]
            self._idx += 1
            return item

    class FileResponse(Response):
        """Records the requested local file path without reading from disk."""

        def __init__(self, path: str, *, headers: Dict[str, str] | None = None, status: int = 200) -> None:
            super().__init__(body=b"", status=status, headers=headers)
            self.path = path

    class StreamResponse:
        """Captures streamed byte chunks and EOF state for chunked-response handlers."""
        def __init__(self, *, status: int = 200, reason: str = "OK", headers: Dict[str, str] | None = None) -> None:
            self.status = status
            self.reason = reason
            self.headers = dict(headers or {})
            self.chunks: List[bytes] = []
            self.eof_written = False

        async def prepare(self, _request: Any) -> Any:
            return self

        async def write(self, data: bytes) -> None:
            self.chunks.append(data)

        async def write_eof(self) -> None:
            self.eof_written = True

    def json_response(data: Any, *, status: int = 200, headers: Dict[str, str] | None = None) -> Response:
        return Response(
            text=json.dumps(data),
            status=status,
            headers=headers,
            content_type="application/json",
        )

    class Request:
        pass

    aio.ClientTimeout = ClientTimeout
    aio.BasicAuth = BasicAuth
    aio.FormData = FormData
    aio.ClientSession = ClientSession
    aio.WSMsgType = WSMsgType
    aio.web = web
    web.Response = Response
    web.FileResponse = FileResponse
    web.StreamResponse = StreamResponse
    web.WebSocketResponse = WebSocketResponse
    web.Request = Request
    web.json_response = json_response


def _install_homeassistant_stub(*, force: bool = False) -> None:
    """Install minimal ``homeassistant.*`` module stubs into ``sys.modules``.

    Covers core primitives, HTTP views, config flows, frontend/Lovelace panel
    registration, assist pipeline/STT/TTS hooks, and registry accessors. Each
    helper delegates to attributes on ``FakeHomeAssistant`` (e.g.,
    ``_clientsession``, ``_entity_registry``, ``hass.data``) so tests control
    state per-instance without global cross-talk.
    """
    if not force:
        try:
            import homeassistant.core  # noqa: F401
            return
        except ImportError:
            pass

    ha = _ensure_module("homeassistant", is_pkg=True, force=force)
    ha_core = _ensure_module("homeassistant.core", force=force)
    ha_ce = _ensure_module("homeassistant.config_entries", force=force)
    ha_def = _ensure_module("homeassistant.data_entry_flow", force=force)
    ha_comp = _ensure_module("homeassistant.components", is_pkg=True, force=force)
    ha_http = _ensure_module("homeassistant.components.http", force=force)
    ha_helpers = _ensure_module("homeassistant.helpers", is_pkg=True, force=force)
    ha_aio = _ensure_module("homeassistant.helpers.aiohttp_client", force=force)
    ha_er = _ensure_module("homeassistant.helpers.entity_registry", force=force)
    ha_dr = _ensure_module("homeassistant.helpers.device_registry", force=force)
    ha_ar = _ensure_module("homeassistant.helpers.area_registry", force=force)
    ha_fr = _ensure_module("homeassistant.helpers.floor_registry", force=force)
    ha_lr = _ensure_module("homeassistant.helpers.label_registry", force=force)
    ha_cr = _ensure_module("homeassistant.helpers.category_registry", force=force)
    ha_fe = _ensure_module("homeassistant.components.frontend", force=force)
    ha_comp_ha = _ensure_module("homeassistant.components.homeassistant", is_pkg=True, force=force)
    ha_exposed = _ensure_module("homeassistant.components.homeassistant.exposed_entities", force=force)
    ha_ap = _ensure_module("homeassistant.components.assist_pipeline", is_pkg=True, force=force)
    ha_ap_pipe = _ensure_module("homeassistant.components.assist_pipeline.pipeline", force=force)
    ha_stt = _ensure_module("homeassistant.components.stt", force=force)
    ha_tts = _ensure_module("homeassistant.components.tts", is_pkg=True, force=force)
    ha_tts_helper = _ensure_module("homeassistant.components.tts.helper", force=force)

    class HomeAssistant:
        pass

    class SupportsResponse:
        NONE = "none"
        OPTIONAL = "optional"
        ONLY = "only"

    class ServiceCall:
        def __init__(self, data: Dict[str, Any] | None = None) -> None:
            self.data = dict(data or {})

    class ConfigEntry:
        def __init__(
            self,
            entry_id: str = "entry_1",
            domain: str = "home_hub",
            data: Dict[str, Any] | None = None,
            options: Dict[str, Any] | None = None,
            runtime_data: Any = None,
        ) -> None:
            self.entry_id = entry_id
            self.domain = domain
            self.data = dict(data or {})
            self.options = dict(options or {})
            self.runtime_data = runtime_data

    class ConfigFlow:
        """Minimal HA ConfigFlow base supporting domain subclassing and duplicate-ID aborts."""

        def __init_subclass__(cls, domain: str = "", **kwargs: Any) -> None:
            super().__init_subclass__(**kwargs)
            cls.domain = domain

        def __init__(self) -> None:
            self._unique_id: Optional[str] = None
            self._configured_ids: set[str] = set()

        async def async_set_unique_id(self, unique_id: str) -> None:
            self._unique_id = unique_id

        def _abort_if_unique_id_configured(self) -> None:
            if self._unique_id in self._configured_ids:
                raise RuntimeError("already_configured")

        def async_create_entry(self, *, title: str, data: Dict[str, Any]) -> Dict[str, Any]:
            return {"type": "create_entry", "title": title, "data": data}

    class HomeAssistantView:
        """Minimal HA HTTP view base exposing ``.json(result, status_code)``."""

        url: str = ""
        name: str = ""
        requires_auth: bool = True

        def json(self, result: Any, status_code: int = 200) -> Any:
            import aiohttp.web as web
            return web.json_response(result, status=status_code)

    def async_get_clientsession(hass: Any) -> Any:
        # Returns the FakeClientSession injected into FakeHomeAssistant (or None).
        return getattr(hass, "_clientsession", None)

    # Wire stubbed HA core classes and registry/frontend accessors to FakeHomeAssistant attributes.

    ha_core.HomeAssistant = HomeAssistant
    ha_core.ServiceCall = ServiceCall
    ha_core.SupportsResponse = SupportsResponse
    ha_ce.ConfigEntry = ConfigEntry
    ha_ce.ConfigFlow = ConfigFlow
    ha_def.FlowResult = Dict[str, Any]
    ha_http.HomeAssistantView = HomeAssistantView
    ha_aio.async_get_clientsession = async_get_clientsession
    ha_er.async_get = lambda hass: getattr(hass, "_entity_registry", None)
    ha_er.async_entries_for_device = lambda reg, dev_id, include_disabled_entities=False: [
        e for e in (getattr(reg, "entities", {}) or {}).values()
        if getattr(e, "device_id", None) == dev_id and (include_disabled_entities or not getattr(e, "disabled_by", None))
    ]
    ha_dr.async_get = lambda hass: getattr(hass, "_device_registry", None)
    ha_dr.CONNECTION_NETWORK_MAC = "mac"
    ha_ar.async_get = lambda hass: getattr(hass, "_area_registry", None)
    ha_fr.async_get = lambda hass: getattr(hass, "_floor_registry", None)
    ha_lr.async_get = lambda hass: getattr(hass, "_label_registry", None)
    ha_cr.async_get = lambda hass: getattr(hass, "_category_registry", None)
    ha_exposed.async_expose_entity = lambda hass, assistant, entity_id, should_expose: hass.data.setdefault("_exposed_entities", {}).setdefault(assistant, {}).__setitem__(entity_id, bool(should_expose))
    ha_exposed.async_should_expose = lambda hass, assistant, entity_id: bool(hass.data.get("_exposed_entities", {}).get(assistant, {}).get(entity_id, True))
    ha_comp_ha.exposed_entities = ha_exposed
    ha_ap_pipe.DATA_PIPELINE = "assist_pipeline"
    ha_ap.pipeline = ha_ap_pipe
    ha_stt.async_get_speech_to_text_entity = lambda hass, eid: hass.data.get("_stt_entities", {}).get(eid)
    ha_tts_helper.get_engine_instance = lambda hass, eid: hass.data.get("_tts_entities", {}).get(eid)
    ha_tts.helper = ha_tts_helper
    ha_fe.DATA_EXTRA_MODULE_URL = "frontend_extra_module_url"
    ha_fe.add_extra_js_url = lambda hass, url: hass.data.setdefault("_extra_js_urls", []).append(url)
    ha_fe.async_register_built_in_panel = lambda hass, comp, **kw: hass.data.setdefault("frontend_panels", {}).__setitem__(
        kw.get("frontend_url_path") or comp, types.SimpleNamespace(component_name=comp, **kw)
    )
    ha_fe.async_remove_panel = lambda hass, url_path, **_kw: hass.data.setdefault("frontend_panels", {}).pop(url_path, None)

    ha_ll = _ensure_module("homeassistant.components.lovelace", is_pkg=True)
    ha_ll_dash = _ensure_module("homeassistant.components.lovelace.dashboard")

    class LovelaceStorage:
        """In-memory Lovelace dashboard storage stub recording every saved config."""

        def __init__(self, hass: Any, config: Any) -> None:
            self.hass = hass
            self.config = config
            self.saved_configs: List[Any] = []
            self._loaded: Any = None

        async def async_load(self, _force: bool = False) -> Any:
            return self._loaded

        async def async_save(self, config: Any) -> None:
            self._loaded = config
            self.saved_configs.append(config)

        async def async_delete(self) -> None:
            self._loaded = None

    ha_ll_dash.LovelaceStorage = LovelaceStorage
    ha_ll.dashboard = ha_ll_dash
    ha_comp.lovelace = ha_ll

    ha.core = ha_core
    ha.config_entries = ha_ce
    ha.data_entry_flow = ha_def
    ha.components = ha_comp
    ha.helpers = ha_helpers
    ha_comp.http = ha_http
    ha_comp.frontend = ha_fe
    ha_helpers.aiohttp_client = ha_aio
    ha_helpers.entity_registry = ha_er
    ha_helpers.device_registry = ha_dr
    ha_helpers.area_registry = ha_ar
    ha_helpers.floor_registry = ha_fr
    ha_helpers.label_registry = ha_lr
    ha_helpers.category_registry = ha_cr
    ha_comp.homeassistant = ha_comp_ha
    ha_comp.assist_pipeline = ha_ap
    ha_comp.stt = ha_stt
    ha_comp.tts = ha_tts


def _install_zoneinfo_fallback() -> None:
    """Provide a DST-aware America/New_York ZoneInfo fallback on Windows without tzdata."""
    try:
        _zoneinfo.ZoneInfo("America/New_York")
        return
    except Exception:
        pass

    _orig_zi = _zoneinfo.ZoneInfo

    class _FallbackUSNY(_dt.tzinfo):
        """Pure-stdlib US Eastern (EST/EDT) tzinfo used when IANA tzdata is absent."""

        key = "America/New_York"

        def _is_dst(self, dt: _dt.datetime | None) -> bool:
            if dt is None:
                return False
            # US Eastern DST: 2nd Sunday in March 02:00 -> 1st Sunday in November 02:00
            y = dt.year
            mar1 = _dt.datetime(y, 3, 1)
            dst_start = _dt.datetime(y, 3, 1 + (6 - mar1.weekday()) % 7 + 7, 2, 0)
            nov1 = _dt.datetime(y, 11, 1)
            dst_end = _dt.datetime(y, 11, 1 + (6 - nov1.weekday()) % 7, 2, 0)
            naive = dt.replace(tzinfo=None)
            return dst_start <= naive < dst_end

        def utcoffset(self, dt: _dt.datetime | None) -> _dt.timedelta:
            return _dt.timedelta(hours=-4 if self._is_dst(dt) else -5)

        def dst(self, dt: _dt.datetime | None) -> _dt.timedelta:
            return _dt.timedelta(hours=1 if self._is_dst(dt) else 0)

        def tzname(self, dt: _dt.datetime | None) -> str:
            return "EDT" if self._is_dst(dt) else "EST"

    def _safe_zoneinfo(key: str) -> Any:
        try:
            return _orig_zi(key)
        except Exception:
            if key == "America/New_York":
                return _FallbackUSNY()
            if key in ("UTC", "Etc/UTC"):
                return _dt.timezone.utc
            raise

    _zoneinfo.ZoneInfo = _safe_zoneinfo  # type: ignore[misc, assignment]


def install_stubs(*, force: bool = False) -> None:
    """Install all missing third-party / HA stubs safely (idempotent).

    When ``force=True``, replaces ``aiohttp`` and ``homeassistant`` in
    ``sys.modules`` with lightweight hermetic stubs so subprocess unit tests
    behave identically even inside a live Home Assistant Python environment.
    """
    _install_zoneinfo_fallback()
    _install_defusedxml_stub()
    _install_yaml_stub()
    _install_aiohttp_stub(force=force)
    _install_homeassistant_stub(force=force)


# ---------------------------------------------------------------------------
# Reusable Hermetic Fakes — HA State, Services, Registries & Bus
# ---------------------------------------------------------------------------

@dataclass
class FakeState:
    """In-memory HA ``State`` object with derived ``domain`` and ``name`` properties."""

    entity_id: str
    state: str
    attributes: Dict[str, Any] = field(default_factory=dict)
    last_changed: Any = None
    last_updated: Any = None

    @property
    def domain(self) -> str:
        return self.entity_id.split(".", 1)[0] if "." in self.entity_id else ""

    @property
    def name(self) -> str:
        return str(self.attributes.get("friendly_name") or self.entity_id)


class FakeStates:
    """In-memory HA state machine supporting sync/async mutations and domain filtering."""

    def __init__(self, initial: Iterable[FakeState] = ()) -> None:
        self._states: Dict[str, FakeState] = {st.entity_id: st for st in initial}

    def set(self, entity_id: str, state: str, attributes: Dict[str, Any] | None = None) -> None:
        self._states[entity_id] = FakeState(entity_id, state, dict(attributes or {}))

    def async_set(self, entity_id: str, state: str, attributes: Dict[str, Any] | None = None) -> None:
        self.set(entity_id, state, attributes)

    def async_remove(self, entity_id: str) -> bool:
        return self._states.pop(entity_id, None) is not None

    def get(self, entity_id: str) -> FakeState | None:
        return self._states.get(entity_id)

    def async_all(self, domain: str | Iterable[str] | None = None) -> List[FakeState]:
        if not domain:
            return list(self._states.values())
        if isinstance(domain, str):
            prefix = f"{domain}."
            return [st for eid, st in self._states.items() if eid.startswith(prefix)]
        prefixes = tuple(f"{d}." for d in domain)
        return [st for eid, st in self._states.items() if eid.startswith(prefixes)]


class FakeServices:
    """In-memory HA service registry recording calls as ``(domain, service, data, blocking)``.

    An optional ``call_responder(domain, service, data)`` callback (sync or
    async) can return synthetic service responses (e.g., ``SupportsResponse``).
    """

    def __init__(
        self,
        registered: Dict[str, Dict[str, Any]] | None = None,
        call_responder: Callable[[str, str, Dict[str, Any]], Any] | None = None,
    ) -> None:
        self._registered: Dict[str, Dict[str, Any]] = dict(registered or {})
        self.calls: List[Tuple[str, str, Dict[str, Any], bool]] = []
        self._call_responder = call_responder

    def async_services(self) -> Dict[str, Dict[str, Any]]:
        return self._registered

    def async_register(self, domain: str, service: str, handler: Any, **_kwargs: Any) -> None:
        self._registered.setdefault(domain, {})[service] = handler

    async def async_call(
        self,
        domain: str,
        service: str,
        service_data: Dict[str, Any] | None = None,
        *,
        blocking: bool = False,
        **_kwargs: Any,
    ) -> Any:
        data = dict(service_data or {})
        self.calls.append((domain, service, data, blocking))
        if self._call_responder is not None:
            res = self._call_responder(domain, service, data)
            if asyncio.iscoroutine(res):
                return await res
            return res
        return None


class FakeConfigEntries:
    """In-memory HA config entry store tracking reloads, removals, and data updates."""

    def __init__(self, entries_by_domain: Dict[str, List[Any]] | None = None) -> None:
        self._entries: Dict[str, List[Any]] = dict(entries_by_domain or {})
        self.reloaded: List[str] = []
        self.removed: List[str] = []
        self.updated: List[Tuple[Any, Dict[str, Any]]] = []
        self.subentry_updates: List[Tuple[Any, Any, Dict[str, Any]]] = []
        self.flow: Any = None

    def async_entries(self, domain: str | None = None) -> List[Any]:
        if domain is None:
            out: List[Any] = []
            for lst in self._entries.values():
                out.extend(lst)
            return out
        return list(self._entries.get(domain, []))

    def async_get_entry(self, entry_id: str) -> Any:
        for entries in self._entries.values():
            for e in entries:
                if getattr(e, "entry_id", None) == entry_id:
                    return e
        return None

    def async_update_entry(self, entry: Any, *, data: Dict[str, Any] | None = None, **_kw: Any) -> None:
        if data is not None:
            entry.data = dict(data)
        self.updated.append((entry, dict(data or {})))

    def async_update_subentry(self, entry: Any, subentry: Any, *, data: Dict[str, Any] | None = None, **_kw: Any) -> None:
        if data is not None:
            subentry.data = dict(data)
        self.subentry_updates.append((entry, subentry, dict(data or {})))

    async def async_remove(self, entry_id: str) -> bool:
        self.removed.append(entry_id)
        for dom, lst in list(self._entries.items()):
            self._entries[dom] = [e for e in lst if getattr(e, "entry_id", None) != entry_id]
        return True

    async def async_reload(self, entry_id: str) -> bool:
        self.reloaded.append(entry_id)
        return True


class FakeConfig:
    """Minimal ``hass.config`` fake resolving paths relative to a temp config directory."""

    def __init__(self, root_dir: str | Path) -> None:
        self.config_dir = str(root_dir)
        self.components: set[str] = set()

    def path(self, *parts: str) -> str:
        return os.path.join(self.config_dir, *parts)


class FakeBus:
    """In-memory HA event bus that dispatches listeners synchronously and records fired events."""

    def __init__(self) -> None:
        self.listeners: Dict[str, List[Callable[..., Any]]] = {}
        self.fired: List[Tuple[str, Dict[str, Any]]] = []

    def async_listen(self, event_type: str, listener: Callable[..., Any]) -> Callable[[], None]:
        self.listeners.setdefault(event_type, []).append(listener)

        def _unsub() -> None:
            if listener in self.listeners.get(event_type, []):
                self.listeners[event_type].remove(listener)

        return _unsub

    def async_fire(self, event_type: str, event_data: Dict[str, Any] | None = None) -> None:
        self.fired.append((event_type, dict(event_data or {})))
        ev = types.SimpleNamespace(event_type=event_type, data=dict(event_data or {}))
        for cb in list(self.listeners.get(event_type, [])):
            cb(ev)


class FakeAuth:
    """In-memory ``hass.auth`` fake returning a fixed list of user objects."""

    def __init__(self, users: Iterable[Any] = ()) -> None:
        self._users = list(users)

    async def async_get_users(self) -> List[Any]:
        return list(self._users)


class FakeHttp:
    """Records HTTP views registered via ``hass.http.register_view(...)``."""

    def __init__(self) -> None:
        self.views: List[Any] = []

    def register_view(self, view: Any) -> None:
        self.views.append(view)


class FakeEntityEntry:
    """Lightweight stand-in for HA ``RegistryEntry`` used in entity-registry tests."""

    def __init__(
        self,
        entity_id: str,
        disabled_by: str | None = None,
        config_entry_id: str | None = None,
        *,
        platform: str = "",
        unique_id: str = "",
        device_id: str | None = None,
        area_id: str | None = None,
        labels: set[str] | None = None,
        aliases: set[str] | None = None,
        categories: Dict[str, str] | None = None,
        icon: str | None = None,
        name: str | None = None,
        original_name: str | None = None,
        entity_category: str | None = None,
    ) -> None:
        self.entity_id = entity_id
        self.domain = entity_id.split(".", 1)[0] if "." in entity_id else ""
        self.disabled_by = disabled_by
        self.config_entry_id = config_entry_id
        self.platform = platform
        self.unique_id = unique_id
        self.device_id = device_id
        self.area_id = area_id
        self.labels = set(labels or set())
        self.aliases = set(aliases or set())
        self.categories = dict(categories or {})
        self.icon = icon
        self.name = name
        self.original_name = original_name
        self.entity_category = entity_category


class FakeEntityRegistry:
    """In-memory entity registry exposing ``.entities`` (matching real HA) and an ``.updates`` log."""

    def __init__(self, entries: Iterable[FakeEntityEntry] = ()) -> None:
        self._entries = {e.entity_id: e for e in entries}
        # Alias matches real HA's EntityRegistry.entities mapping used by async_entries_for_device.
        self.entities = self._entries
        self.updates: List[Tuple[str, Dict[str, Any]]] = []

    def async_get(self, entity_id: str) -> FakeEntityEntry | None:
        return self._entries.get(entity_id)

    def async_update_entity(self, entity_id: str, **kwargs: Any) -> FakeEntityEntry | None:
        self.updates.append((entity_id, kwargs))
        ent = self._entries.get(entity_id)
        if ent is not None:
            for k, v in kwargs.items():
                if hasattr(ent, k):
                    setattr(ent, k, v)
        return ent

    def async_remove(self, entity_id: str) -> None:
        self._entries.pop(entity_id, None)


class FakeHomeAssistant:
    """In-memory HomeAssistant fake for deterministic unit testing.

    ``async_add_executor_job`` runs synchronously inline (no threadpool needed),
    and ``async_create_task`` schedules on the active event loop while recording
    tasks in ``created_tasks`` so teardown/assertions can inspect or cancel them.
    """

    def __init__(
        self,
        config_dir: str | Path = ".",
        *,
        states: Iterable[FakeState] = (),
        services: Dict[str, Dict[str, Any]] | None = None,
        config_entries: Dict[str, List[Any]] | None = None,
        clientsession: Any = None,
        entity_registry: FakeEntityRegistry | None = None,
    ) -> None:
        self.data: Dict[str, Any] = {}
        self.config = FakeConfig(config_dir)
        self.states = FakeStates(states)
        self.services = FakeServices(services)
        self.config_entries = FakeConfigEntries(config_entries)
        self.http = FakeHttp()
        self.bus = FakeBus()
        self.auth = FakeAuth()
        self._clientsession = clientsession
        self._entity_registry = entity_registry
        self.created_tasks: List[Any] = []

    async def async_add_executor_job(self, func: Callable[..., Any], *args: Any) -> Any:
        # Execute directly on the test loop so file/socket mocks stay deterministic.
        return func(*args)

    def async_create_task(self, coro: Any) -> Any:
        task = asyncio.create_task(coro)
        self.created_tasks.append(task)
        return task


# ---------------------------------------------------------------------------
# Reusable Hermetic Fakes — HTTP Client Session, Response & Server Request
# ---------------------------------------------------------------------------

class FakeResponse:
    """Async context-manager HTTP response fake for aiohttp connector tests.

    Implements both ``__await__`` and ``__aenter__``/``__aexit__`` to mirror
    aiohttp's ``_RequestContextManager`` (usable with either ``async with`` or
    direct ``await``). Payload getters (``json()``, ``text()``, ``read()``)
    automatically coerce between ``json_data``, ``text_data``, and ``raw_bytes``.
    """

    def __init__(
        self,
        *,
        status: int = 200,
        json_data: Any = None,
        text_data: str | None = None,
        raw_bytes: bytes | None = None,
        headers: Dict[str, str] | None = None,
    ) -> None:
        self.status = status
        self._json_data = json_data
        self._text_data = text_data
        self._raw_bytes = raw_bytes
        self.headers = dict(headers or {})

    def __await__(self):
        async def _ret() -> "FakeResponse":
            return self
        return _ret().__await__()

    async def __aenter__(self) -> "FakeResponse":
        return self

    async def __aexit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> bool:
        return False

    async def json(self, **_kwargs: Any) -> Any:
        if self._json_data is not None:
            return self._json_data
        if self._text_data is not None:
            return json.loads(self._text_data)
        return {}

    async def text(self) -> str:
        if self._text_data is not None:
            return self._text_data
        if self._json_data is not None:
            return json.dumps(self._json_data)
        if self._raw_bytes is not None:
            return self._raw_bytes.decode("utf-8", errors="replace")
        return ""

    async def read(self) -> bytes:
        if self._raw_bytes is not None:
            return self._raw_bytes
        return (await self.text()).encode("utf-8")


class FakeClientSession:
    """Queue/callback-driven aiohttp.ClientSession fake recording every outbound call.

    Supply either a dynamic ``responder(method, url, kwargs)`` or a FIFO
    ``responses`` iterable. Items that are ``BaseException`` instances are raised
    immediately (simulating timeouts/network errors). Exhausting the queue raises
    ``AssertionError`` so unexpected extra HTTP calls fail loudly.
    """

    def __init__(
        self,
        responder: Callable[[str, str, Dict[str, Any]], Any] | None = None,
        responses: Iterable[Any] | None = None,
    ) -> None:
        self._responder = responder
        self._queue: List[Any] = list(responses or [])
        self.calls: List[Dict[str, Any]] = []

    def _dispatch(self, method: str, url: str, kwargs: Dict[str, Any]) -> Any:
        self.calls.append({"method": method.upper(), "url": url, **kwargs})
        if self._responder is not None:
            outcome = self._responder(method.upper(), url, kwargs)
        elif self._queue:
            outcome = self._queue.pop(0)
        else:
            raise AssertionError(f"Unexpected HTTP call: {method.upper()} {url}")
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def get(self, url: str, **kwargs: Any) -> Any:
        return self._dispatch("GET", url, kwargs)

    def post(self, url: str, **kwargs: Any) -> Any:
        return self._dispatch("POST", url, kwargs)

    def put(self, url: str, **kwargs: Any) -> Any:
        return self._dispatch("PUT", url, kwargs)

    def delete(self, url: str, **kwargs: Any) -> Any:
        return self._dispatch("DELETE", url, kwargs)

    def ws_connect(self, url: str, **kwargs: Any) -> Any:
        return self._dispatch("WS", url, kwargs)

    def request(self, method: str, url: str, **kwargs: Any) -> Any:
        return self._dispatch(method, url, kwargs)


class FakeRequest:
    """Minimal ``aiohttp.web.Request`` fake with query params, headers, and JSON/text body."""

    def __init__(
        self,
        query: Dict[str, str] | None = None,
        *,
        body: Any = None,
        method: str = "GET",
        headers: Dict[str, str] | None = None,
    ) -> None:
        self.query = dict(query or {})
        self._body = body
        self.method = method
        self.headers = dict(headers or {})

    async def json(self) -> Any:
        if isinstance(self._body, str):
            return json.loads(self._body)
        return self._body

    async def text(self) -> str:
        if isinstance(self._body, str):
            return self._body
        return json.dumps(self._body or {})
