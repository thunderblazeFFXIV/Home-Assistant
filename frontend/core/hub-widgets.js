/**
 * Home Hub — Universal Cross-Dashboard Widgets (hub-widgets.js) v3
 *
 * Load-order role: Loaded in `extra_modules` after `ha-modal-core.js`, `hub-core.js`,
 * `hub-api.js`, and `hub-ui.js` so Overview, Network Hub, and Shopping Hub share one
 * synchronized implementation of interactive cross-dashboard widgets.
 *
 * Centralizes cross-dashboard interactive widgets so Overview, Network Hub,
 * and Shopping Hub share a single canonical implementation:
 *   1. <hub-guest-wifi> + window.HubGuestWifi (Zero-drop Temporary Guest Wi-Fi QR & timer)
 *   2. window.HubShoppingScan (AI Photo/Barcode/Receipt Scanner + Manual UPC fallback modal)
 */
(() => {
  const HUB_WIDGETS_VER = 3;
  if ((window.__hubWidgetsVer || 0) >= HUB_WIDGETS_VER && window.HubGuestWifi && window.HubShoppingScan) {
    return;
  }
  window.__hubWidgetsVer = HUB_WIDGETS_VER;

  // Safe shims delegating to HubCore so widget markup remains resilient if load order shifts.
  const esc = (s) => (window.HubCore && window.HubCore.esc ? window.HubCore.esc(s) : String(s == null ? '' : s));
  const toast = (msg, tone = 'info', duration = 3400) => {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone, duration });
    }
  };
  const copyText = (txt, okMsg) => (
    window.HubCore && typeof window.HubCore.copyText === 'function'
      ? window.HubCore.copyText(txt, okMsg)
      : Promise.resolve(false)
  );

  // ===========================================================================
  // 1. Universal Guest Wi-Fi Controller (<hub-guest-wifi> & window.HubGuestWifi)
  // ===========================================================================
  const GW_DUR_OPTS = [
    { v: '120', lbl: '2 Hours', short: '2h' },
    { v: '240', lbl: '4 Hours', short: '4h' },
    { v: '480', lbl: '8 Hours', short: '8h' },
    { v: 'midnight', lbl: 'Until Midnight', short: 'Midnight' },
    { v: '0', lbl: 'Stay On', short: 'Stay On' },
  ];

  // Shared singleton state kept in sync across all mounted `<hub-guest-wifi>` cards and the modal.
  const gwState = {
    data: null,
    busy: false,
    showPw: false,
    copied: false,
    duration: '240',
    modalOpen: false,
    onModalChange: null,
  };

  /** Formats remaining Guest Wi-Fi countdown seconds into compact human text (e.g. `2h 15m`). */
  function fmtGuestRem(sec) {
    if (window.HubCore && window.HubCore.fmt) {
      return window.HubCore.fmt.duration(sec, { compact: true });
    }
    const s = Math.max(0, Math.round(Number(sec || 0)));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
  }

  /** Broadcasts `hub-guest-wifi-change` so mounted cards, the open modal, and callers stay synchronized. */
  function notifyGuestChange() {
    try {
      window.dispatchEvent(new CustomEvent('hub-guest-wifi-change', {
        detail: { data: gwState.data, busy: gwState.busy },
      }));
    } catch (_) {}
    if (gwState.modalOpen) renderGuestModal();
    if (typeof gwState.onModalChange === 'function') {
      try { gwState.onModalChange(gwState.data); } catch (_) {}
    }
  }

  /** Calls `/api/home_hub/status?action=guest_wifi` (`status`, `start`, `extend`, `stop`) and notifies listeners. */
  async function fetchGuestWifi(cmd = 'status', extraParams = {}) {
    if (cmd !== 'status') {
      gwState.busy = true;
      notifyGuestChange();
    }
    try {
      const params = { cmd };
      if (extraParams && typeof extraParams === 'object') {
        Object.assign(params, extraParams);
      } else if (typeof extraParams === 'string' && extraParams.trim()) {
        new URLSearchParams(extraParams.replace(/^[?&]+/, '')).forEach((v, k) => {
          params[k] = v;
        });
      }
      const data = await window.HubApi.get('guest_wifi', params);
      if (data) {
        gwState.data = data;
        const defaultSsid = (window.HubProfile && window.HubProfile.getEnv('guest_wifi_ssid')) || 'GuestWiFi';
        if (cmd === 'start') {
          toast(`Guest Wi-Fi started (${data.ssid || defaultSsid}) — zero main Wi-Fi drop.`, 'success');
        } else if (cmd === 'extend') {
          toast('Extended Guest Wi-Fi timer by +2 hours.', 'success');
        } else if (cmd === 'stop') {
          toast('Guest Wi-Fi turned OFF — zero main Wi-Fi drop.', 'info');
        }
      }
      return gwState.data;
    } catch (err) {
      if (cmd !== 'status') toast(`Guest Wi-Fi error: ${err.message || err}`, 'error');
      return gwState.data;
    } finally {
      gwState.busy = false;
      notifyGuestChange();
    }
  }

  /** Renders Guest Wi-Fi markup tailored for either inline `card` mode or compact `modal` mode. */
  function buildGuestMarkup(mode = 'modal') {
    const gw = gwState.data;
    const busy = gwState.busy;
    const isCard = mode === 'card';
    if (!gw) {
      return isCard
        ? `<div class="gw-card"><div class="gw-row-between"><strong class="gw-title">📶 Temporary Guest Wi-Fi</strong><span class="gw-muted">Checking router...</span></div></div>`
        : `<div class="hub-empty">Checking Guest Wi-Fi status...</div>`;
    }
    if (gw.active) {
      const remTxt = gw.remaining_sec != null
        ? `${fmtGuestRem(gw.remaining_sec)} ${isCard ? 'left' : 'remaining'}`
        : (isCard ? 'Manual (no timer)' : 'No auto-off timer');
      const pwDisp = gwState.showPw ? esc(gw.password || '') : '••••••••••••••••';
      const qrSize = isCard ? 176 : 220;
      const qrBlock = gw.qr_data_uri ? `
        <div class="gw-qr-box ${isCard ? 'compact' : ''}">
          <img src="${esc(gw.qr_data_uri)}" alt="Guest Wi-Fi QR Code" style="width:${qrSize}px;height:${qrSize}px;display:block;border-radius:8px;" />
          <div class="gw-qr-cap">${isCard ? 'Scan with phone camera to join' : 'Point phone camera to join automatically'}</div>
        </div>
      ` : '';
      const credsBlock = `
        <div class="gw-creds">
          <div class="gw-cred-row">
            <span class="gw-cred-lbl">NETWORK</span>
            <span class="gw-cred-val">${esc(gw.ssid || (window.HubProfile && window.HubProfile.getEnv('guest_wifi_ssid')) || 'GuestWiFi')}${gw.hidden ? ' <span class="gw-hidden-tag">(Hidden)</span>' : ''}</span>
          </div>
          <div class="gw-cred-row">
            <span class="gw-cred-lbl">PASSWORD</span>
            <div class="gw-pw-actions">
              <code class="gw-pw-code">${pwDisp}</code>
              <button type="button" class="hub-btn xs" data-gw-act="toggle-pw">${gwState.showPw ? 'Hide' : 'Show'}</button>
              <button type="button" class="hub-btn xs ok" data-gw-act="copy-pw">${gwState.copied ? '✓ Copied' : 'Copy'}</button>
            </div>
          </div>
        </div>
      `;
      if (isCard) {
        return `
          <div class="gw-card active">
            <div class="gw-row-between" style="margin-bottom:12px;">
              <div class="gw-head-left">
                <span class="gw-title">📶 Temporary Guest Wi-Fi</span>
                <span class="hub-pill ok">● LIVE · ${esc(remTxt)}</span>
                <span class="gw-muted">👥 ${gw.guest_clients || 0} connected</span>
              </div>
              <div class="hub-btn-row">
                <button type="button" class="hub-btn sm" data-gw-act="extend" ${busy ? 'disabled' : ''}>+2 Hours</button>
                <button type="button" class="hub-btn sm danger" data-gw-act="stop" ${busy ? 'disabled' : ''}>${busy ? 'Stopping...' : 'Turn Off Now'}</button>
              </div>
            </div>
            <div class="gw-card-body">${qrBlock}<div style="flex:1;min-width:220px;">${credsBlock}</div></div>
          </div>
        `;
      }
      return `
        <div class="gw-row-between">
          <span class="hub-pill ok">● LIVE · ${esc(remTxt)}</span>
          <span class="gw-muted">👥 ${gw.guest_clients || 0} connected</span>
        </div>
        ${qrBlock}
        ${credsBlock}
        <div class="hub-btn-row" style="margin-top:4px;">
          <button type="button" class="hub-btn primary" style="flex:1;" data-gw-act="extend" ${busy ? 'disabled' : ''}>+2 Hours</button>
          <button type="button" class="hub-btn danger" style="flex:1;" data-gw-act="stop" ${busy ? 'disabled' : ''}>${busy ? 'Stopping...' : 'Turn Off Now'}</button>
        </div>
      `;
    }

    if (isCard) {
      return `
        <div class="gw-card">
          <div class="gw-row-between">
            <div>
              <div class="gw-head-left">
                <span class="gw-title">📶 Temporary Guest Wi-Fi</span>
                <span class="hub-pill muted">OFF</span>
              </div>
              <div class="gw-muted" style="margin-top:3px;">${esc(gw.ssid || (window.HubProfile && window.HubProfile.getEnv('guest_wifi_ssid')) || 'GuestWiFi')} · Isolated Guest VLAN · Zero-drop toggle</div>
            </div>
            <div class="hub-btn-row">
              ${GW_DUR_OPTS.map((o) => `<button type="button" class="hub-btn sm ${gwState.duration === o.v ? 'ok' : ''}" data-gw-dur="${o.v}">${o.short}</button>`).join('')}
              <button type="button" class="hub-btn sm ok" data-gw-act="start" ${busy ? 'disabled' : ''}>${busy ? 'Starting...' : '▶ Start & Show QR'}</button>
            </div>
          </div>
        </div>
      `;
    }
    return `
      <div class="gw-row-between">
        <span class="hub-pill muted">○ OFF THE AIR</span>
        <span class="gw-muted">${esc(gw.ssid || (window.HubProfile && window.HubProfile.getEnv('guest_wifi_ssid')) || 'GuestWiFi')}</span>
      </div>
      <div style="font-size:12.5px;color:#94a3b8;line-height:1.45;">
        Starts your isolated Guest Wi-Fi on your router &amp; mesh nodes with <strong style="color:#e2e8f0;">zero interruption</strong> to Main or IoT Wi-Fi, then shows a scannable QR code.
      </div>
      <div class="hub-btn-row">
        ${GW_DUR_OPTS.map((o) => `<button type="button" class="hub-btn sm ${gwState.duration === o.v ? 'ok' : ''}" data-gw-dur="${o.v}">${o.lbl}</button>`).join('')}
      </div>
      <button type="button" class="hub-btn ok full" style="margin-top:6px;padding:11px 14px;font-size:13.5px;" data-gw-act="start" ${busy ? 'disabled' : ''}>
        ${busy ? 'Starting Guest Wi-Fi...' : '📶 Start Guest Wi-Fi & Show QR Code'}
      </button>
    `;
  }

  const GW_CSS = `
    .gw-card {
      background: var(--hub-surface, linear-gradient(155deg, rgba(18, 26, 46, 0.90), rgba(10, 15, 28, 0.95)));
      border: 1px solid var(--hub-border, rgba(148, 163, 184, 0.20));
      border-radius: 18px;
      padding: 14px 16px;
      margin-bottom: 14px;
    }
    .gw-card.active {
      border-color: rgba(52, 211, 153, 0.42);
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.12), rgba(15, 23, 42, 0.88));
    }
    .gw-row-between { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .gw-head-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .gw-title { font-size: 15px; font-weight: 800; color: #f8fafc; }
    .gw-muted { font-size: 12px; color: #94a3b8; font-weight: 700; }
    .gw-card-body { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
    .gw-qr-box {
      display: flex; flex-direction: column; align-items: center; gap: 8px;
      padding: 12px; background: #ffffff; border-radius: 16px; margin: 4px auto; width: fit-content;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.4);
    }
    .gw-qr-box.compact { margin: 0; padding: 10px; border-radius: 14px; gap: 5px; }
    .gw-qr-cap { color: #0f172a; font-size: 11.5px; font-weight: 800; }
    .gw-creds {
      background: rgba(2, 6, 23, 0.5); border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;
    }
    .gw-cred-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .gw-cred-lbl { font-size: 11px; color: #94a3b8; font-weight: 700; letter-spacing: 0.04em; }
    .gw-cred-val { font-size: 13.5px; color: #f8fafc; font-weight: 800; }
    .gw-hidden-tag { font-size: 10.5px; color: #fbbf24; font-weight: 700; }
    .gw-pw-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .gw-pw-code { font-size: 13.5px; color: #e2e8f0; font-weight: 700; }
  `;

  /** Wires duration chips, password reveal/copy, and start/extend/stop controls inside `root`. */
  function bindGuestEvents(root, rerender) {
    root.querySelectorAll('[data-gw-dur]').forEach((b) => {
      b.addEventListener('click', () => {
        gwState.duration = b.getAttribute('data-gw-dur');
        rerender();
      });
    });
    root.querySelector('[data-gw-act="toggle-pw"]')?.addEventListener('click', () => {
      gwState.showPw = !gwState.showPw;
      rerender();
    });
    root.querySelector('[data-gw-act="copy-pw"]')?.addEventListener('click', async () => {
      await copyText((gwState.data && gwState.data.password) || '', 'Guest Wi-Fi password copied');
      gwState.copied = true;
      rerender();
    });
    root.querySelector('[data-gw-act="start"]')?.addEventListener('click', () => {
      void fetchGuestWifi('start', { minutes: gwState.duration });
    });
    root.querySelector('[data-gw-act="extend"]')?.addEventListener('click', () => {
      void fetchGuestWifi('extend', { minutes: '120' });
    });
    root.querySelector('[data-gw-act="stop"]')?.addEventListener('click', () => {
      void fetchGuestWifi('stop');
    });
  }

  /** Renders or closes the `hub-guest-wifi` top-layer modal portal while preserving body scroll position. */
  function renderGuestModal() {
    if (!window.HubModal) return;
    if (!gwState.modalOpen) {
      window.HubModal.closePortal('hub-guest-wifi', true);
      return;
    }
    const portal = window.HubModal.getPortal('hub-guest-wifi', {
      title: '📶 Temporary Guest Wi-Fi',
      maxWidth: '440px',
      flush: false,
      extraCss: GW_CSS,
      onClose: () => { gwState.modalOpen = false; },
    });
    portal.open();
    const prevScroll = portal.bodyEl.scrollTop || 0;
    portal.bodyEl.innerHTML = buildGuestMarkup('modal');
    if (prevScroll > 0) portal.bodyEl.scrollTop = prevScroll;
    bindGuestEvents(portal.bodyEl, renderGuestModal);
  }

  /** Inline `<hub-guest-wifi>` Web Component mirroring the shared `gwState` controller. */
  class HubGuestWifiElement extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._onChange = () => this._render();
    }

    connectedCallback() {
      window.addEventListener('hub-guest-wifi-change', this._onChange);
      this._render();
      if (!gwState.data) void fetchGuestWifi('status');
    }

    disconnectedCallback() {
      window.removeEventListener('hub-guest-wifi-change', this._onChange);
    }

    refresh() {
      return fetchGuestWifi('status');
    }

    _render() {
      const mode = this.getAttribute('mode') || 'card';
      const base = window.HubUI ? window.HubUI.BASE_CSS : '';
      this.shadowRoot.innerHTML = `<style>${base}\n${GW_CSS}</style>${buildGuestMarkup(mode)}`;
      bindGuestEvents(this.shadowRoot, () => this._render());
    }
  }

  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-guest-wifi', HubGuestWifiElement, HUB_WIDGETS_VER, (el) => el._render());
  } else if (!customElements.get('hub-guest-wifi')) {
    customElements.define('hub-guest-wifi', HubGuestWifiElement);
  }

  window.HubGuestWifi = Object.freeze({
    VERSION: HUB_WIDGETS_VER,
    getState: () => gwState.data,
    fetch: fetchGuestWifi,
    fmtRem: fmtGuestRem,
    openModal({ onChange = null } = {}) {
      gwState.modalOpen = true;
      gwState.copied = false;
      gwState.onModalChange = onChange;
      renderGuestModal();
      void fetchGuestWifi('status');
    },
    closeModal() {
      gwState.modalOpen = false;
      if (window.HubModal) window.HubModal.closePortal('hub-guest-wifi', true);
    },
  });

  // ===========================================================================
  // 2. Universal Shopping AI Photo / Barcode / Receipt Scanner (HubShoppingScan)
  // ===========================================================================
  const DEFAULT_AISLES = [
    { id: 'produce', name: 'Produce', emoji: '🥬' },
    { id: 'dairy', name: 'Dairy & Eggs', emoji: '🥛' },
    { id: 'meat', name: 'Meat & Seafood', emoji: '🥩' },
    { id: 'bakery', name: 'Bakery & Bread', emoji: '🥖' },
    { id: 'pantry', name: 'Pantry & Dry Goods', emoji: '🥫' },
    { id: 'frozen', name: 'Frozen', emoji: '🧊' },
    { id: 'snacks', name: 'Snacks & Sweets', emoji: '🍿' },
    { id: 'beverages', name: 'Beverages', emoji: '🥤' },
    { id: 'household', name: 'Household & Cleaning', emoji: '🧻' },
    { id: 'personal', name: 'Personal Care', emoji: '🧴' },
    { id: 'pets', name: 'Pets', emoji: '🐾' },
    { id: 'other', name: 'Other', emoji: '🛒' },
  ];

  const SCAN_CSS = `
    .hscan-form { display: flex; flex-direction: column; gap: 11px; }
    .hscan-preview {
      display: flex; align-items: center; gap: 10px; padding: 9px 10px;
      border-radius: 13px; background: rgba(2, 6, 23, 0.48); border: 1px solid rgba(148, 163, 184, 0.18);
    }
    .hscan-img { width: 54px; height: 54px; border-radius: 10px; object-fit: cover; flex-shrink: 0; }
    .hscan-upc-bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .hscan-upc-card {
      display: flex; gap: 10px; align-items: flex-start; padding: 10px;
      border-radius: 12px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.32);
    }
    .hscan-upc-thumb { width: 54px; height: 54px; border-radius: 10px; object-fit: cover; flex-shrink: 0; background: #fff; }
    .hscan-upc-emoji {
      width: 54px; height: 54px; border-radius: 10px; display: flex; align-items: center; justify-content: center;
      font-size: 26px; background: rgba(255, 255, 255, 0.06); flex-shrink: 0;
    }
    .hscan-item {
      display: flex; flex-direction: column; gap: 8px; padding: 10px;
      border-radius: 13px; background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.16);
    }
    .hscan-item-top { display: flex; align-items: center; gap: 8px; }
    .hscan-chk { width: 18px; height: 18px; accent-color: #38bdf8; flex-shrink: 0; }
    .hscan-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .hscan-chips { display: flex; flex-wrap: wrap; gap: 5px; }
    .hscan-chip {
      display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 999px;
      font-size: 11px; font-weight: 700; cursor: pointer; color: #cbd5e1;
      background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(148, 163, 184, 0.24);
    }
    .hscan-chip.on { background: rgba(56, 189, 248, 0.20); border-color: var(--chip-col, #38bdf8); color: #ffffff; }
    .hscan-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    @media (max-width: 540px) { .hscan-row { grid-template-columns: 1fr; } }
  `;

  let activeScan = null;

  /**
   * Downscales a captured camera/upload image via an offscreen canvas to a bounded
   * JPEG (default <=960px, quality 0.82) so WebSocket frames and Gemini vision calls stay fast.
   */
  async function resizeImageToBase64(file, maxDim = 960, quality = 0.82) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read image'));
      reader.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Invalid image'));
      i.src = dataUrl;
    });
    const w = img.naturalWidth || img.width || 1;
    const h = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const jpegUrl = canvas.toDataURL('image/jpeg', quality);
    const idx = jpegUrl.indexOf(',');
    return {
      previewUrl: jpegUrl,
      imageB64: idx >= 0 ? jpegUrl.slice(idx + 1) : jpegUrl,
    };
  }

  /** Maps backend UPC source identifiers into human-readable attribution badges. */
  function formatUpcSource(src) {
    const s = String(src || '').toLowerCase();
    if (s.includes('history') || s.includes('local') || s.includes('catalog')) return 'Saved Catalog';
    if (s.includes('open_food') || s.includes('off')) return 'Open Food Facts';
    if (s.includes('upcitemdb')) return 'UPCitemdb';
    if (s.includes('open_product')) return 'Open Products';
    return src || 'Barcode DB';
  }

  /** Clamps scanned item quantities into a clean integer string in `[1, 99]`. */
  function normQty(raw) {
    const m = String(raw == null ? '1' : raw).match(/\d+/);
    const n = m ? Number.parseInt(m[0], 10) : 1;
    return String(Math.max(1, Math.min(99, Number.isFinite(n) ? n : 1)));
  }

  /** Snapshots in-progress form edits from the modal DOM back into `activeScan.draft` before re-rendering. */
  function syncScanDom(body) {
    if (!body || !activeScan) return;
    const d = activeScan.draft;
    const upcIn = body.querySelector('#hubScanUpcInput');
    if (upcIn) d.upcQuery = upcIn.value;
    d.items.forEach((it, idx) => {
      const chk = body.querySelector(`[data-hsc-chk="${idx}"]`);
      const nm = body.querySelector(`[data-hsc-name="${idx}"]`);
      const br = body.querySelector(`[data-hsc-brand="${idx}"]`);
      const qty = body.querySelector(`[data-hsc-qty="${idx}"]`);
      const aisle = body.querySelector(`[data-hsc-aisle="${idx}"]`);
      const pr = body.querySelector(`[data-hsc-price="${idx}"]`);
      if (chk) it.selected = chk.checked;
      if (nm) it.name = nm.value;
      if (br) it.brand = br.value;
      if (qty) it.qty = qty.value;
      if (aisle) it.aisle = aisle.value;
      if (pr) it.price = pr.value;
    });
  }

  /** Looks up an 8–14 digit UPC/EAN via `shopping_hub` and guards against stale responses if the modal reset. */
  async function lookupScanUpc(body) {
    if (!activeScan) return;
    syncScanDom(body);
    const d = activeScan.draft;
    const cleanUpc = String(d.upcQuery || '').replace(/\D+/g, '');
    if (!/^\d{8,14}$/.test(cleanUpc)) {
      d.upcError = 'Enter an 8 to 14 digit UPC / EAN barcode.';
      d.upcResult = null;
      renderScanModal();
      return;
    }
    d.upcQuery = cleanUpc;
    d.upcBusy = true;
    d.upcError = '';
    d.upcResult = null;
    d.upcAdded = false;
    renderScanModal();
    try {
      const res = await window.HubApi.request('shopping_hub', { cmd: 'lookup_upc', upc: cleanUpc });
      // Drop late response if the user closed or started a new scan session while waiting.
      if (!activeScan || activeScan.draft !== d) return;
      if (res && res.found && res.product) {
        d.upcResult = res.product;
        toast(`📊 Found "${res.product.name}" (${formatUpcSource(res.product.source)})`, 'success');
      } else {
        d.upcError = `UPC ${cleanUpc} not found in local history, Open Food Facts, or UPCitemdb.`;
        toast(`⚠️ UPC ${cleanUpc} not found`, 'warn');
      }
    } catch (err) {
      if (!activeScan || activeScan.draft !== d) return;
      d.upcError = err.message || 'UPC lookup failed';
      toast(`⚠️ ${d.upcError}`, 'error');
    } finally {
      if (activeScan && activeScan.draft === d) {
        d.upcBusy = false;
        renderScanModal();
      }
    }
  }

  /** Submits the currently matched manual UPC product directly to the shopping list. */
  async function addScanUpcResult(body) {
    if (!activeScan) return;
    const { draft: d, opts } = activeScan;
    if (!d.upcResult || d.upcBusy || d.busy) return;
    syncScanDom(body);
    const p = d.upcResult;
    const params = {
      cmd: 'add',
      name: String(p.name || '').trim(),
      qty: '1',
      aisle: p.aisle || 'other',
      added_by: opts.userName || 'Household',
    };
    if (!params.name) return;
    if (p.brand) params.brand = p.brand;
    if (p.upc) params.upc = p.upc;
    if (p.us_item_id || p.usItemId) params.us_item_id = String(p.us_item_id || p.usItemId);
    if (p.department) params.department = p.department;
    if (Array.isArray(p.department_path) && p.department_path.length) params.department_path = JSON.stringify(p.department_path);
    if (Array.isArray(p.nutrient_claims) && p.nutrient_claims.length) params.nutrient_claims = p.nutrient_claims.join(', ');
    if (p.ingredients) params.ingredients = p.ingredients;
    if (Array.isArray(p.allergens) && p.allergens.length) params.allergens = p.allergens.join(', ');
    if (p.image_url) params.image_url = p.image_url;
    const rawPrice = p.price != null ? p.price : p.est_price;
    if (rawPrice != null && Number(rawPrice) > 0) {
      params.price = Number(rawPrice);
      params.price_source = p.price_source || 'est';
    }
    if (p.store_prices && typeof p.store_prices === 'object' && Object.keys(p.store_prices).length) {
      params.store_prices_json = JSON.stringify(p.store_prices);
    }
    if (p.store_urls && typeof p.store_urls === 'object' && Object.keys(p.store_urls).length) {
      params.store_urls_json = JSON.stringify(p.store_urls);
    }
    if (Array.isArray(p.stores) && p.stores.length) {
      params.stores = p.stores.join(',');
    } else if (opts.defaultStore && opts.defaultStore !== 'all' && opts.defaultStore !== 'any') {
      params.stores = opts.defaultStore;
    }

    d.upcBusy = true;
    renderScanModal();
    try {
      const updated = await window.HubApi.request('shopping_hub', params);
      toast(`📊 Added "${params.name}" to list!`, 'success');
      if (typeof opts.onUpdated === 'function') opts.onUpdated(updated);
      if (d.items.length === 0) {
        activeScan = null;
        window.HubModal.closePortal('hub-shop-scan', true);
      } else {
        d.upcBusy = false;
        d.upcAdded = true;
        renderScanModal();
      }
    } catch (err) {
      if (activeScan && activeScan.draft === d) {
        d.upcBusy = false;
        renderScanModal();
      }
      toast(`⚠️ ${err.message || 'Add failed'}`, 'error');
    }
  }

  /** Renders the interactive scan review & manual UPC modal inside the `hub-shop-scan` portal. */
  function renderScanModal() {
    if (!window.HubModal) return;
    if (!activeScan) {
      window.HubModal.closePortal('hub-shop-scan', true);
      return;
    }
    const { hass, draft: d, opts } = activeScan;
    const aisles = Array.isArray(opts.aisles) && opts.aisles.length ? opts.aisles : DEFAULT_AISLES;
    const aisleMap = Object.fromEntries(aisles.map((a) => [a.id, a]));
    const stores = Array.isArray(opts.stores) && opts.stores.length
      ? opts.stores
      : (window.HubApi && window.HubApi.STORE_PORTALS ? window.HubApi.STORE_PORTALS : []);
    const selCount = d.items.filter((i) => i.selected && i.name.trim()).length;
    const firstThumb = (d.items[0] && d.items[0].image_url) || d.previewUrl;
    const modalTitle = d.scanError
      ? '📷 Scan · Manual UPC Fallback'
      : (d.items.length ? `📷 Scan Review · ${d.items.length} Item${d.items.length === 1 ? '' : 's'}` : '📷 Barcode / UPC Lookup');

    const portal = window.HubModal.getPortal('hub-shop-scan', {
      title: modalTitle,
      maxWidth: '620px',
      flush: false,
      extraCss: SCAN_CSS,
      onClose: () => { activeScan = null; },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScroll = body.scrollTop || 0;
    const upcRes = d.upcResult;
    const upcAisle = upcRes ? (aisleMap[upcRes.aisle] || { name: upcRes.aisle || 'Other', emoji: '🛒' }) : null;
    const upcPriceNum = Number(upcRes ? (upcRes.price != null ? upcRes.price : upcRes.est_price) : Number.NaN);

    body.innerHTML = `
      <div class="hscan-form">
        <div class="hscan-preview">
          ${firstThumb ? `<img class="hscan-img" src="${esc(firstThumb)}" alt="">` : ''}
          <div style="flex:1;min-width:0;">
            ${d.scanError ? `
              <div style="font-weight:800;color:#fde68a;">Could not recognize items from photo</div>
              <div style="font-size:12px;color:#cbd5e1;">${esc(d.scanError)}</div>
            ` : `
              <div style="font-weight:800;color:#fff;text-transform:capitalize;">${d.items.length ? `Detected: ${esc(d.scan_type)}${d.store_detected ? ` · ${esc(d.store_detected)}` : ''}` : 'Scan photo or enter barcode'}</div>
              <div style="font-size:12px;color:#94a3b8;">Review &amp; edit before adding to your shopping list</div>
            `}
          </div>
          ${typeof opts.onRetake === 'function' ? `<button type="button" class="hub-btn sm" id="hubScanRetakeBtn">📷 ${d.scanError ? 'Retake' : 'New Photo'}</button>` : ''}
        </div>

        <div class="hub-ctrl-group">
          <div class="hub-ctrl-label">
            <span style="color:#bae6fd;">📊 Manual UPC Lookup</span>
            <span style="font-size:11px;font-weight:600;text-transform:none;">History · Open Food Facts · UPCitemdb</span>
          </div>
          <div class="hscan-upc-bar">
            <input class="hub-input" id="hubScanUpcInput" inputmode="numeric" value="${esc(d.upcQuery || '')}" placeholder="Enter 8–14 digit barcode (e.g. 078742100456)..." style="flex:1 1 200px;">
            <button type="button" class="hub-btn primary" id="hubScanUpcBtn" ${d.upcBusy || d.busy ? 'disabled' : ''}>
              ${d.upcBusy ? '⏳ Searching...' : '🔍 Lookup UPC'}
            </button>
          </div>
          ${d.upcError ? `<div class="hub-form-err">⚠️ ${esc(d.upcError)}</div>` : ''}
          ${upcRes ? `
            <div class="hscan-upc-card">
              ${upcRes.image_url
                ? `<img class="hscan-upc-thumb" src="${esc(upcRes.image_url)}" alt="">`
                : `<div class="hscan-upc-emoji">${upcAisle.emoji}</div>`}
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span style="font-weight:900;font-size:14px;color:#fff;">${esc(upcRes.name)}</span>
                  ${upcRes.brand ? `<span class="hub-pill muted">${esc(upcRes.brand)}</span>` : ''}
                </div>
                <div class="hub-meta-row" style="font-size:11.5px;">
                  <span>${upcAisle.emoji} ${esc(upcAisle.name)}</span>
                  <span class="hub-pill ok">${esc(formatUpcSource(upcRes.source))}</span>
                  ${upcRes.upc ? `<span style="color:#94a3b8;">#${esc(upcRes.upc)}</span>` : ''}
                  ${Number.isFinite(upcPriceNum) && upcPriceNum > 0 ? `<span style="color:#fde68a;font-weight:800;">$${upcPriceNum.toFixed(2)}</span>` : ''}
                </div>
                <div class="hub-form-actions">
                  <button type="button" class="hub-btn ok sm" id="hubScanUpcAddBtn" ${d.upcBusy || d.busy ? 'disabled' : ''}>
                    ${d.upcAdded ? '✓ Added · Add Again' : '+ Add to List'}
                  </button>
                </div>
              </div>
            </div>
          ` : ''}
        </div>

        ${d.items.map((it, idx) => `
          <div class="hscan-item">
            <div class="hscan-item-top">
              <input type="checkbox" class="hscan-chk" data-hsc-chk="${idx}" ${it.selected ? 'checked' : ''}>
              <input class="hub-input" data-hsc-name="${idx}" value="${esc(it.name)}" placeholder="Item name" style="flex:1;">
              <input class="hub-input" data-hsc-qty="${idx}" inputmode="numeric" value="${esc(it.qty)}" placeholder="Qty" style="width:72px;flex:0 0 auto;">
            </div>
            <div class="hscan-row">
              <select class="hub-select" data-hsc-aisle="${idx}">
                ${aisles.map((a) => `<option value="${esc(a.id)}" ${it.aisle === a.id ? 'selected' : ''}>${a.emoji} ${esc(a.name)}</option>`).join('')}
              </select>
              <div style="display:flex;gap:6px;">
                <input class="hub-input" data-hsc-brand="${idx}" value="${esc(it.brand)}" placeholder="Brand">
                <input class="hub-input" type="number" step="0.01" min="0" data-hsc-price="${idx}" value="${esc(it.price)}" placeholder="$0.00" style="width:88px;flex:0 0 auto;">
              </div>
            </div>
            ${stores.length ? `
              <div class="hscan-chips">
                ${stores.map((st) => {
                  const on = it.stores.includes(st.id);
                  return `
                    <button type="button" class="hscan-chip ${on ? 'on' : ''}" data-hsc-idx="${idx}" data-hsc-store="${esc(st.id)}" style="--chip-col:${esc(st.color || '#38bdf8')};">
                      <span class="hscan-dot" style="background:${esc(st.color || '#38bdf8')};"></span>
                      <span>${esc(st.short || st.name)}</span>
                    </button>
                  `;
                }).join('')}
              </div>
            ` : ''}
          </div>
        `).join('')}

        ${d.items.length ? `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;">
            <div class="hub-btn-row">
              <button type="button" class="hub-btn sm" id="hubScAllBtn">All</button>
              <button type="button" class="hub-btn sm" id="hubScNoneBtn">None</button>
            </div>
            <div class="hub-btn-row">
              <button type="button" class="hub-btn" id="hubScCancelBtn">Cancel</button>
              <button type="button" class="hub-btn ok" id="hubScAddBtn" ${d.busy || selCount === 0 ? 'disabled' : ''}>
                ${d.busy ? '⏳ Adding...' : `➕ Add Selected (${selCount})`}
              </button>
            </div>
          </div>
        ` : `
          <div class="hub-form-actions"><button type="button" class="hub-btn" id="hubScCancelBtn">Close</button></div>
        `}
      </div>
    `;
    if (prevScroll > 0) body.scrollTop = prevScroll;

    body.querySelector('#hubScanRetakeBtn')?.addEventListener('click', () => {
      if (typeof opts.onRetake === 'function') opts.onRetake();
    });
    body.querySelector('#hubScanUpcBtn')?.addEventListener('click', () => lookupScanUpc(body));
    body.querySelector('#hubScanUpcInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void lookupScanUpc(body); }
    });
    body.querySelector('#hubScanUpcAddBtn')?.addEventListener('click', () => addScanUpcResult(body));
    body.querySelector('.hscan-upc-thumb')?.addEventListener('error', (e) => {
      const box = document.createElement('div');
      box.className = 'hscan-upc-emoji';
      box.textContent = upcAisle ? upcAisle.emoji : '🛒';
      e.target.replaceWith(box);
    });
    body.querySelectorAll('[data-hsc-chk]').forEach((chk) => {
      chk.addEventListener('change', () => {
        syncScanDom(body);
        const c = d.items.filter((i) => i.selected && i.name.trim()).length;
        const ab = body.querySelector('#hubScAddBtn');
        if (ab) {
          ab.disabled = d.busy || c === 0;
          ab.textContent = `➕ Add Selected (${c})`;
        }
      });
    });
    body.querySelectorAll('[data-hsc-store]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncScanDom(body);
        const idx = Number(btn.getAttribute('data-hsc-idx'));
        const sid = btn.getAttribute('data-hsc-store');
        const it = d.items[idx];
        if (!it) return;
        const pos = it.stores.indexOf(sid);
        if (pos >= 0) it.stores.splice(pos, 1);
        else it.stores.push(sid);
        renderScanModal();
      });
    });
    body.querySelector('#hubScAllBtn')?.addEventListener('click', () => {
      syncScanDom(body);
      d.items.forEach((i) => { i.selected = true; });
      renderScanModal();
    });
    body.querySelector('#hubScNoneBtn')?.addEventListener('click', () => {
      syncScanDom(body);
      d.items.forEach((i) => { i.selected = false; });
      renderScanModal();
    });
    body.querySelector('#hubScCancelBtn')?.addEventListener('click', () => {
      activeScan = null;
      window.HubModal.closePortal('hub-shop-scan', true);
    });
    body.querySelector('#hubScAddBtn')?.addEventListener('click', async () => {
      syncScanDom(body);
      const chosen = d.items.filter((i) => i.selected && i.name.trim()).map((i) => ({
        name: i.name.trim(),
        brand: i.brand.trim(),
        qty: normQty(i.qty),
        aisle: i.aisle || 'other',
        upc: i.upc || '',
        us_item_id: i.us_item_id || '',
        department: i.department || '',
        ingredients: i.ingredients || '',
        allergens: i.allergens || [],
        nutrient_claims: i.nutrient_claims || [],
        price: Number.parseFloat(i.price) > 0 ? Number.parseFloat(i.price) : 0,
        price_source: i.price_source || 'est',
        stores: i.stores,
        store_prices: i.store_prices || {},
        image_url: i.image_url || '',
        note: i.note || '',
      }));
      if (!chosen.length) return;
      d.busy = true;
      renderScanModal();
      try {
        let updated = null;
        if (typeof opts.onBulkAdd === 'function') {
          updated = await opts.onBulkAdd(chosen);
        } else {
          updated = await window.HubApi.serviceOrPost(hass, 'shopping_bulk_add', 'shopping_hub', 'bulk_add', {
            items: chosen,
            added_by: opts.userName || 'Household',
          });
        }
        activeScan = null;
        window.HubModal.closePortal('hub-shop-scan', true);
        if (typeof opts.onUpdated === 'function') opts.onUpdated(updated);
        toast(`🛒 Added ${chosen.length} scanned item${chosen.length === 1 ? '' : 's'}!`, 'success');
      } catch (err) {
        d.busy = false;
        renderScanModal();
        toast(`⚠️ ${err.message || 'Add failed'}`, 'error');
      }
    });
  }

  /**
   * Resizes a photo/receipt file and submits it to `home_hub.shopping_scan` via WS.
   * On recognition or transport failure, seamlessly opens the manual UPC fallback modal
   * while preserving the photo preview so the user can retry or type the barcode.
   */
  async function scanFile(hass, file, opts = {}) {
    let previewUrl = '';
    toast('📷 Resizing & scanning with Gemini AI...', 'info', 8000);
    try {
      const resized = await resizeImageToBase64(file, 960, 0.82);
      previewUrl = resized.previewUrl;
      if (!hass || typeof hass.callWS !== 'function') {
        throw new Error('Home Assistant WebSocket unavailable — enter a UPC barcode below');
      }
      const res = (await window.HubApi.service(hass, 'shopping_scan', { image_b64: resized.imageB64, mode: 'auto' })) || {};
      if (!res || res.ok === false) {
        throw new Error((res && res.error) || 'Scan did not recognize any items');
      }
      const rawItems = Array.isArray(res.items) ? res.items : [];
      if (!rawItems.length) {
        throw new Error('No grocery items found in image');
      }
      const storeDet = res.store_detected || '';
      activeScan = {
        hass,
        opts,
        draft: {
          scan_type: res.scan_type || 'product',
          store_detected: storeDet,
          scanError: '',
          previewUrl,
          busy: false,
          upcQuery: '',
          upcBusy: false,
          upcError: '',
          upcResult: null,
          upcAdded: false,
          items: rawItems.map((it) => {
            const sug = Array.isArray(it.suggested_stores) ? it.suggested_stores.slice() : [];
            if (storeDet && !sug.includes(storeDet)) sug.unshift(storeDet);
            return {
              selected: true,
              name: it.name || '',
              brand: it.brand || '',
              qty: normQty(it.qty),
              aisle: it.aisle || 'other',
              upc: it.upc || '',
              us_item_id: it.us_item_id || '',
              department: it.department || '',
              ingredients: it.ingredients || '',
              allergens: Array.isArray(it.allergens) ? it.allergens : [],
              nutrient_claims: Array.isArray(it.nutrient_claims) ? it.nutrient_claims : [],
              price: it.est_price != null && Number(it.est_price) > 0 ? String(Number(it.est_price).toFixed(2)) : '',
              price_source: it.price_source === 'exact' ? 'exact' : 'est',
              stores: sug,
              store_prices: it.store_prices || {},
              image_url: it.image_url || '',
              note: it.note || '',
            };
          }),
        },
      };
      toast(`✅ Found ${rawItems.length} item${rawItems.length === 1 ? '' : 's'}!`, 'success', 2500);
      renderScanModal();
    } catch (err) {
      const errMsg = (err && err.message) || 'Photo scan failed';
      toast(`⚠️ ${errMsg}`, 'warn', 4500);
      activeScan = {
        hass,
        opts,
        draft: {
          scan_type: 'fallback',
          store_detected: '',
          scanError: errMsg,
          previewUrl,
          busy: false,
          upcQuery: '',
          upcBusy: false,
          upcError: '',
          upcResult: null,
          upcAdded: false,
          items: [],
        },
      };
      renderScanModal();
    }
  }

  window.HubShoppingScan = Object.freeze({
    VERSION: HUB_WIDGETS_VER,
    resizeImageToBase64,
    formatUpcSource,
    scanFile,
    openManualUpc(hass, opts = {}) {
      activeScan = {
        hass,
        opts,
        draft: {
          scan_type: 'upc',
          store_detected: '',
          scanError: '',
          previewUrl: '',
          busy: false,
          upcQuery: '',
          upcBusy: false,
          upcError: '',
          upcResult: null,
          upcAdded: false,
          items: [],
        },
      };
      renderScanModal();
    },
    close() {
      activeScan = null;
      if (window.HubModal) window.HubModal.closePortal('hub-shop-scan', true);
    },
  });
})();
