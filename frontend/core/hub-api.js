/**
 * Home Hub — Centralized API Client, WebSocket Bridge & Store Endpoint Registry (hub-api.js) v2
 *
 * Load-order role: Loaded in `extra_modules` immediately after `hub-core.js` and before
 * shared widgets or Lovelace dashboards so every backend HTTP poll, WebSocket service call,
 * and retail deep-link shares a single transport layer (`window.HubApi`).
 *
 * Single source of truth for Home Hub HTTP/WS endpoints, HA service wrappers,
 * and multi-store shopping portal/origin registries (`window.HubApi`):
 *   - HubApi.VERSION (= 2), STATUS_PATH, WS_PATH
 *   - HubApi.STORE_PORTALS, ALLOWED_SYNC_ORIGINS
 *   - HubApi.walmartCartUrl(entries), walmartProductUrl(usItemId), walmartSearchUrl(query)
 *   - HubApi.url(action, params, { nocache }), HubApi.wsUrl(params)
 *   - HubApi.get(action, params, { nocache, signal, raw })
 *   - HubApi.post(action, body, params, { signal })
 *   - HubApi.request(action, params, { maxQueryLen, signal })
 *   - HubApi.service(hass, service, serviceData, { domain, returnResponse })
 *   - HubApi.serviceOrPost(hass, service, action, cmd, payload, opts)
 */

(() => {
  const HUB_API_VER = 2;
  if ((window.__hubApiVer || 0) >= HUB_API_VER && window.HubApi) {
    return;
  }
  window.__hubApiVer = HUB_API_VER;

  // ===========================================================================
  // 1. Endpoint & Store Portal Registries
  // ===========================================================================
  const STATUS_PATH = '/api/home_hub/status';
  const WS_PATH = '/api/home_hub/ws';

  /** Supported retail portals surfaced in Shopping Hub quick-launch chips and cart sync. */
  const STORE_PORTALS = Object.freeze([
    Object.freeze({
      id: 'walmart',
      name: 'Walmart',
      short: 'Walmart',
      label: 'Walmart Orders ↗',
      url: 'https://www.walmart.com/orders',
      color: '#0ea5e9',
    }),
    Object.freeze({
      id: 'market32',
      name: 'Market 32 / Price Chopper',
      short: 'Market 32',
      label: 'Market 32 ↗',
      url: 'https://shop.pricechopper.com',
      color: '#ef4444',
    }),
    Object.freeze({
      id: 'hannaford',
      name: 'Hannaford',
      short: 'Hannaford',
      label: 'Hannaford ↗',
      url: 'https://www.hannaford.com',
      color: '#dc2626',
    }),
    Object.freeze({
      id: 'target',
      name: 'Target',
      short: 'Target',
      label: 'Target Purchases ↗',
      url: 'https://www.target.com/orders',
      color: '#f43f5e',
    }),
    Object.freeze({
      id: 'bjs',
      name: "BJ's Wholesale",
      short: "BJ's",
      label: "BJ's Orders ↗",
      url: 'https://www.bjs.com/myAccount/orderHistory',
      color: '#e11d48',
    }),
    Object.freeze({
      id: 'costco',
      name: 'Costco',
      short: 'Costco',
      label: 'Costco Orders ↗',
      url: 'https://www.costco.com/OrderStatusCmd',
      color: '#1d4ed8',
    }),
    Object.freeze({
      id: 'aldi',
      name: 'Aldi',
      short: 'Aldi',
      label: 'Aldi Online ↗',
      url: 'https://shop.aldi.us',
      color: '#2563eb',
    }),
  ]);

  /** Allowlisted retail origins permitted to post bookmarklet/order-sync payloads. */
  const ALLOWED_SYNC_ORIGINS = Object.freeze({
    'https://www.walmart.com': 'walmart',
    'https://shop.pricechopper.com': 'market32',
    'https://www.pricechopper.com': 'market32',
    'https://www.hannaford.com': 'hannaford',
    'https://www.target.com': 'target',
    'https://www.bjs.com': 'bjs',
    'https://www.costco.com': 'costco',
    'https://www.aldi.us': 'aldi',
    'https://shop.aldi.us': 'aldi',
    'https://www.instacart.com': 'instacart',
  });

  // ===========================================================================
  // 2. Walmart Deep-Link Builders
  // ===========================================================================
  /**
   * Builds a multi-item Walmart add-to-cart deep link (`items=id|qty,...`) from
   * selected shopping entries that carry a numeric `us_item_id`.
   */
  function walmartCartUrl(entries) {
    const parts = [];
    for (const e of (Array.isArray(entries) ? entries : [])) {
      if (!e || e.selected === false) continue;
      const rawId = e.us_item_id || e.usItemId || e.itemId || (/^\d+$/.test(String(e.id || '')) ? e.id : '');
      const cleanId = String(rawId || '').trim();
      if (!cleanId) continue;
      const q = Math.max(1, Math.min(99, Number.parseInt(e.qty, 10) || 1));
      const enc = encodeURIComponent(cleanId);
      parts.push(q > 1 ? `${enc}|${q}` : enc);
    }
    return parts.length ? `https://www.walmart.com/sc/cart/addToCart?items=${parts.join(',')}` : '';
  }

  /** Builds a direct Walmart product page URL for a `us_item_id`. */
  function walmartProductUrl(usItemId) {
    const clean = String(usItemId == null ? '' : usItemId).trim();
    return clean ? `https://www.walmart.com/ip/${encodeURIComponent(clean)}` : '';
  }

  /** Builds a Walmart catalog search URL for fallback item lookup. */
  function walmartSearchUrl(query) {
    return `https://www.walmart.com/search?q=${encodeURIComponent(String(query == null ? '' : query))}`;
  }

  // ===========================================================================
  // 3. URL Builders & HTTP Transport
  // ===========================================================================
  function _buildSearchParams(action, params = {}, { nocache = false } = {}) {
    const qs = new URLSearchParams();
    if (action !== undefined && action !== null && action !== '') {
      qs.set('action', String(action));
    }
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) {
          qs.set(k, String(v));
        }
      }
    }
    // Append a timestamp cache-buster so iOS WKWebView never serves stale GET polls.
    if (nocache && !qs.has('_t')) {
      qs.set('_t', String(Date.now()));
    }
    return qs;
  }

  /** Constructs a `/api/home_hub/status` URL for `action` and optional query params. */
  function url(action, params = {}, { nocache = true } = {}) {
    const qs = _buildSearchParams(action, params, { nocache });
    const q = qs.toString();
    return q ? `${STATUS_PATH}?${q}` : STATUS_PATH;
  }

  /** Constructs a protocol-matched (`ws:` / `wss:`) URL for the Home Hub WebSocket endpoint. */
  function wsUrl(params = {}) {
    const proto = (typeof window !== 'undefined' && window.location && window.location.protocol === 'https:')
      ? 'wss:'
      : 'ws:';
    const host = (typeof window !== 'undefined' && window.location && window.location.host)
      ? window.location.host
      : '';
    const qs = _buildSearchParams(null, params, { nocache: false });
    const q = qs.toString();
    const base = host ? `${proto}//${host}${WS_PATH}` : WS_PATH;
    return q ? `${base}?${q}` : base;
  }

  /** Extracts a readable backend error message (JSON or plain text) and throws with `.status`. */
  async function _throwHttpError(resp, label = '') {
    let detail = '';
    try {
      const txt = await resp.text();
      if (txt) {
        try {
          const parsed = JSON.parse(txt);
          detail = (parsed && (parsed.error || parsed.message || parsed.note))
            ? String(parsed.error || parsed.message || parsed.note)
            : txt.slice(0, 200);
        } catch (_) {
          detail = txt.slice(0, 200);
        }
      }
    } catch (_) {}
    const prefix = label ? `${label}: ` : '';
    const err = new Error(detail ? `${prefix}HTTP ${resp.status} — ${detail}` : `${prefix}HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }

  /** Executes a no-store HTTP GET against `/api/home_hub/status`, returning parsed JSON (or raw Response). */
  async function get(action, params = {}, { nocache = true, signal, raw = false } = {}) {
    const targetUrl = url(action, params, { nocache });
    const fetchOpts = { cache: 'no-store' };
    if (signal) fetchOpts.signal = signal;
    const resp = await fetch(targetUrl, fetchOpts);
    if (raw) return resp;
    if (!resp.ok) {
      await _throwHttpError(resp, action ? `GET ${action}` : 'GET');
    }
    return await resp.json();
  }

  /** Executes a no-store JSON HTTP POST against `/api/home_hub/status`. */
  async function post(action, body = {}, params = {}, { signal } = {}) {
    const targetUrl = url(action, params, { nocache: true });
    const fetchOpts = {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body == null ? {} : body),
    };
    if (signal) fetchOpts.signal = signal;
    const resp = await fetch(targetUrl, fetchOpts);
    if (!resp.ok) {
      await _throwHttpError(resp, action ? `POST ${action}` : 'POST');
    }
    return await resp.json();
  }

  /**
   * Smart transport helper: uses GET for short flat queries, and automatically
   * promotes to JSON POST when params contain nested objects or exceed `maxQueryLen`.
   */
  async function request(action, params = {}, { maxQueryLen = 2400, signal } = {}) {
    const safeParams = (params && typeof params === 'object') ? params : {};
    const hasComplexVal = Object.values(safeParams).some((v) => v !== null && typeof v === 'object');
    if (!hasComplexVal) {
      const qs = _buildSearchParams(action, safeParams, { nocache: true });
      if (qs.toString().length <= maxQueryLen) {
        return get(action, safeParams, { nocache: true, signal });
      }
    }
    const queryParams = (safeParams.cmd !== undefined && safeParams.cmd !== null)
      ? { cmd: safeParams.cmd }
      : {};
    return post(action, safeParams, queryParams, { signal });
  }

  // ===========================================================================
  // 4. Home Assistant WebSocket Service Bridge
  // ===========================================================================
  /**
   * Invokes an HA service over `hass.callWS` (defaulting to `home_hub` domain with
   * `return_response: true`) and unwraps the inner `.response` envelope when present.
   */
  async function service(hass, svcName, serviceData = {}, { domain = 'home_hub', returnResponse = true } = {}) {
    if (!hass || typeof hass.callWS !== 'function') {
      throw new Error('Home Assistant WebSocket unavailable');
    }
    const wsRes = await hass.callWS({
      type: 'call_service',
      domain,
      service: svcName,
      service_data: serviceData || {},
      return_response: returnResponse,
    });
    if (wsRes && typeof wsRes === 'object' && wsRes.response !== undefined && wsRes.response !== null) {
      return wsRes.response;
    }
    return wsRes;
  }

  /**
   * Prefers HA WebSocket service calls for large payloads (hot-registered without
   * HA restart) and falls back to HTTP POST only on WS transport unavailability.
   * Domain-level `{ ok: false }` errors are rethrown immediately without retrying via POST.
   */
  async function serviceOrPost(hass, svcName, action, cmd, payload = {}, opts = {}) {
    const bodyPayload = (payload && typeof payload === 'object') ? payload : {};
    if (hass && typeof hass.callWS === 'function') {
      try {
        const res = await service(hass, svcName, bodyPayload, opts);
        if (res && typeof res === 'object') {
          if (res.ok === false) {
            const svcErr = new Error(res.error || res.note || `${svcName} failed`);
            svcErr.isServiceError = true;
            svcErr.payload = res;
            throw svcErr;
          }
          return res;
        }
        if (res !== undefined) return res;
      } catch (wsErr) {
        // Propagate explicit backend rejections; swallow only WS transport failures so POST fallback can run.
        if (wsErr && wsErr.isServiceError) {
          throw wsErr;
        }
      }
    }
    const postBody = { ...bodyPayload };
    if (cmd !== undefined && cmd !== null && cmd !== '' && postBody.cmd === undefined) {
      postBody.cmd = cmd;
    }
    const queryParams = (cmd !== undefined && cmd !== null && cmd !== '') ? { cmd } : {};
    return post(action, postBody, queryParams, opts);
  }

  // ===========================================================================
  // 5. Public API Export
  // ===========================================================================
  window.HubApi = Object.freeze({
    VERSION: HUB_API_VER,
    STATUS_PATH,
    WS_PATH,
    STORE_PORTALS,
    ALLOWED_SYNC_ORIGINS,
    walmartCartUrl,
    walmartProductUrl,
    walmartSearchUrl,
    url,
    wsUrl,
    get,
    post,
    request,
    service,
    serviceOrPost,
  });
})();
