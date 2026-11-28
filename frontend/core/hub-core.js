/**
 * Home Hub — Centralized Core Utilities, Card Base, Calendar & User Access API (hub-core.js) v17
 *
 * Load-order role: Loaded immediately after `ha-modal-core.js` in Lovelace `extra_modules`.
 * Exposes foundational globals consumed by all subsequent core modules and custom dashboards:
 *   - `window.HubCore`: PTR guard, hot-upgradeable custom element registration, top-layer toast,
 *     clipboard copy, script loader, SPA navigation, responsive layout observer, HTML escaper, and formatters.
 *   - `window.HubProfile`: Non-secret household/environment configuration fetched from `?action=hub_profile`.
 *   - `window.HubCalendar`: Shared calendar metadata, multi-calendar range fetcher, and event modal launcher.
 *   - `window.HubAccess`: Per-user route, sidebar, and feature access control backed by Admin Hub.
 *   - `window.HubCardBase`: Shared `HTMLElement` base class inherited by custom Home Hub dashboards.
 *
 * Key entry points:
 *   - HubCore.installPtrGuard(el, { ignoreSelector })
 *   - HubCore.defineOrUpgrade(tag, Cls, ver, onUpgrade)
 *   - HubCore.registerCard(tag, Cls, ver, cardMeta, onUpgrade)
 *   - HubCore.toast(msg, { tone, duration })
 *   - HubCore.copyText(text, okMsg)
 *   - HubCore.loadScriptOnce(id, src)
 *   - HubCore.navigate(path)
 *   - HubCore.bindLayout(el, onChange)
 *   - HubCore.esc(str)
 *   - HubCore.fmtTime(isoOrDate) / HubCore.fmtDate(isoOrDate) / HubCore.fmt.{ago,duration,bytes,currency,num}
 *   - HubCardBase (extends HTMLElement — shared esc/toast/copy/api/ptr/layout/state/navigate/portal helpers)
 *   - HubCalendar.{meta,isIncluded,isMealieCalendar,fetchRange,fmtTimeRange,openEventModal}
 *   - HubAccess.{getCurrentUser,getPolicy,isRestricted,isKidMode,canUseAssist,canUseThemes,canUsePrivacyMode,usesFlatSidebar,isShoppingKidMode,canUseGamesAdmin,canUseSecurityAdmin,getDefaultPath,isAllowedPath,enforceRoute,applySidebarRestriction,syncFromServer}
 */
(() => {
  const HUB_CORE_VER = 17;
  if (window.__hubCoreVer && window.__hubCoreVer >= HUB_CORE_VER) {
    return;
  }
  window.__hubCoreVer = HUB_CORE_VER;

  // ===========================================================================
  // 1. Centralized iOS Pull-to-Refresh Guard
  // ===========================================================================
  /** Disables native rubber-band pull-to-refresh on root html/body without touching inner scrollers. */
  function ensurePtrStyle() {
    if (document.getElementById('ha-disable-ptr-style')) return;
    const st = document.createElement('style');
    st.id = 'ha-disable-ptr-style';
    st.textContent = 'html, body { overscroll-behavior-y: none !important; overscroll-behavior: none !important; }';
    (document.head || document.documentElement).appendChild(st);
  }

  /**
   * Removes `overscroll-behavior` from intermediate Shadow DOM ancestors of `el`.
   * On iOS WKWebView, setting `overscroll-behavior-y: none` on intermediate containers
   * can freeze vertical momentum scrolling entirely.
   */
  function clearAncestorOverscroll(el) {
    let node = el;
    while (node) {
      if (node.style && node !== document.documentElement) {
        node.style.removeProperty('overscroll-behavior-y');
        node.style.removeProperty('overscroll-behavior');
      }
      if (node.parentNode) {
        node = node.parentNode;
      } else if (node.host) {
        node = node.host;
      } else {
        break;
      }
    }
  }

  function matchesIgnoreSelector(path, target, ignoreSelector) {
    if (!ignoreSelector) return false;
    try {
      for (let i = 0; i < path.length; i++) {
        const n = path[i];
        if (!n || n.nodeType !== 1) continue;
        if (typeof n.matches === 'function' && n.matches(ignoreSelector)) return true;
      }
      if (target && typeof target.closest === 'function' && target.closest(ignoreSelector)) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  // Exempt HA's native sidebar/drawer elements so drawer scrolling is never cancelled.
  const PTR_EXEMPT_TAGS = new Set(['HA-SIDEBAR', 'WA-DRAWER']);

  function isInsidePtrExempt(path) {
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (n && n.tagName && PTR_EXEMPT_TAGS.has(n.tagName)) return true;
    }
    return false;
  }

  /**
   * Installs a touchmove guard on a dashboard root element that suppresses accidental
   * iOS pull-to-refresh at `scrollTop === 0` while allowing nested scrollers and interactive zones.
   */
  function installPtrGuard(el, { ignoreSelector = '' } = {}) {
    ensurePtrStyle();
    if (!el) return;
    clearAncestorOverscroll(el);

    el.__hubPtrConfig = { ignoreSelector: String(ignoreSelector || '') };
    if (typeof el.addEventListener !== 'function') return;
    if (el.__hubPtrBoundVer && el.__hubPtrBoundVer >= HUB_CORE_VER) return;
    if (typeof el.__hubPtrCleanup === 'function') {
      try { el.__hubPtrCleanup(); } catch (_) {}
    }
    el.__hubPtrBound = true;
    el.__hubPtrBoundVer = HUB_CORE_VER;

    let startY = 0;
    let startX = 0;
    let tracking = false;

    const onTouchStart = (e) => {
      if (e.touches && e.touches.length === 1) {
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
        tracking = true;
      } else {
        tracking = false;
      }
    };

    const onTouchEnd = () => {
      tracking = false;
    };

    const onTouchMove = (e) => {
      if (!tracking || !e.touches || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - startY;
      const dx = e.touches[0].clientX - startX;
      if (dy < 6 || Math.abs(dx) > Math.abs(dy)) return;

      const path = typeof e.composedPath === 'function' ? e.composedPath() : (e.target ? [e.target] : []);
      if (isInsidePtrExempt(path)) return;
      const sel = el.__hubPtrConfig && el.__hubPtrConfig.ignoreSelector;
      if (sel && matchesIgnoreSelector(path, e.target, sel)) return;

      for (let i = 0; i < path.length; i++) {
        const n = path[i];
        if (n && n.scrollTop && n.scrollTop > 0) return;
      }

      if ((window.scrollY || document.documentElement.scrollTop || 0) <= 0) {
        if (e.cancelable) e.preventDefault();
      }
    };

    // Capture phase on touchstart/end/cancel so child elements calling e.stopPropagation()
    // on touchstart (such as HA's <ha-drawer> / <wa-drawer> modal sidebar) never leave
    // startY stale and falsely block downward touch scrolling.
    el.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    el.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });

    el.__hubPtrCleanup = () => {
      el.removeEventListener('touchstart', onTouchStart, { capture: true });
      el.removeEventListener('touchend', onTouchEnd, { capture: true });
      el.removeEventListener('touchcancel', onTouchEnd, { capture: true });
      el.removeEventListener('touchmove', onTouchMove);
    };
  }

  // ===========================================================================
  // 2. Centralized Custom Element Registration & In-Place Hot-Upgrader
  // ===========================================================================
  // Bridges pre-manifest window version flags so open tabs upgrade seamlessly across deploys.
  const LEGACY_VER_KEYS = {
    'unified-home-overview': '__unifiedHomeOverviewVer',
    'unified-house-3d-map': '__unifiedHouseMapVer',
    'unified-calendar-hub': '__unifiedCalendarHubVer',
    'unified-cameras-hub': '__unifiedCamerasHubVer',
    'unified-cleaning-hub': '__unifiedCleaningHubVer',
    'unified-music-hub': '__unifiedMusicHubVer',
    'unified-network-hub': '__unifiedNetworkHubVer',
    'unified-security-hub': '__unifiedSecurityHubVer',
    'unified-media-remote': '__unifiedMediaRemoteVer',
    'unified-school-hub': '__unifiedSchoolHubVer',
    'unified-shopping-hub': '__unifiedShoppingHubVer',
    'unified-meals-hub': '__unifiedMealsHubVer',
    'unified-vehicle-hub': '__unifiedVehicleHubVer',
    'unified-games-hub': '__unifiedGamesHubVer',
    'unified-admin-hub': '__unifiedAdminHubVer',
  };

  /**
   * Registers a custom element on first load, or hot-upgrades its prototype in-place
   * when a higher `ver` is loaded (since `customElements.define` forbids re-definition).
   * Walks open Shadow roots to invoke `onUpgrade(el, nextVer)` on already-mounted instances.
   */
  function defineOrUpgrade(tag, Cls, ver, onUpgrade) {
    const normTag = String(tag || '').trim().toLowerCase();
    if (!normTag || !Cls) return 'invalid';
    const nextVer = Number(ver) || 1;

    window.__hubElementVers = window.__hubElementVers || {};
    const legacyKey = LEGACY_VER_KEYS[normTag] || null;
    const prevVer = Math.max(
      Number(window.__hubElementVers[normTag] || 0),
      legacyKey ? Number(window[legacyKey] || 0) : 0
    );

    const ExistingCtor = customElements.get(normTag);
    if (!ExistingCtor) {
      window.__hubElementVers[normTag] = nextVer;
      if (legacyKey) window[legacyKey] = nextVer;
      customElements.define(normTag, Cls);
      return 'defined';
    }

    if (prevVer >= nextVer) {
      return 'noop';
    }

    window.__hubElementVers[normTag] = nextVer;
    if (legacyKey) window[legacyKey] = nextVer;

    // Keep prototype inheritance in sync when an element hot-upgrades onto HubCardBase
    try {
      const nextProtoParent = Object.getPrototypeOf(Cls.prototype);
      const curProtoParent = Object.getPrototypeOf(ExistingCtor.prototype);
      if (nextProtoParent && nextProtoParent !== curProtoParent && nextProtoParent !== Object.prototype) {
        Object.setPrototypeOf(ExistingCtor.prototype, nextProtoParent);
      }
    } catch (_) {}

    for (const prop of Object.getOwnPropertyNames(Cls.prototype)) {
      if (prop === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(Cls.prototype, prop);
      if (desc) {
        try {
          Object.defineProperty(ExistingCtor.prototype, prop, desc);
        } catch (_) {}
      }
    }

    const upperTag = normTag.toUpperCase();
    const walk = (rootNode) => {
      if (!rootNode || !rootNode.querySelectorAll) return;
      for (const el of rootNode.querySelectorAll('*')) {
        if (el.tagName === upperTag && typeof onUpgrade === 'function') {
          try {
            onUpgrade(el, nextVer);
          } catch (_) {}
        }
        if (el.shadowRoot) {
          walk(el.shadowRoot);
        }
      }
    };
    try {
      walk(document);
    } catch (_) {}

    return 'upgraded';
  }

  /** Registers (or hot-upgrades) a custom element and advertises it in HA's `window.customCards` picker. */
  function registerCard(tag, Cls, ver, cardMeta = null, onUpgrade = null) {
    const normTag = String(tag || '').trim().toLowerCase();
    const status = defineOrUpgrade(normTag, Cls, ver, onUpgrade);
    if (cardMeta && typeof cardMeta === 'object' && normTag) {
      window.customCards = window.customCards || [];
      if (!window.customCards.some((c) => c && c.type === normTag)) {
        window.customCards.push({
          type: normTag,
          name: cardMeta.name || normTag,
          description: cardMeta.description || '',
          ...(cardMeta.preview !== undefined ? { preview: Boolean(cardMeta.preview) } : {}),
        });
      }
    }
    return status;
  }

  /**
   * Copies text via the async Clipboard API on secure origins, falling back to an
   * offscreen `<textarea>` + `execCommand('copy')` on plain HTTP LAN origins.
   */
  async function copyText(text, okMsg = '') {
    const str = String(text == null ? '' : text);
    if (!str) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        if (okMsg) toast(okMsg, { tone: 'success', duration: 3000 });
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) {
        if (okMsg) toast(okMsg, { tone: 'success', duration: 3000 });
        return true;
      }
    } catch (_) {}
    if (okMsg) toast('⚠️ Clipboard unavailable in this browser context', { tone: 'warn', duration: 3600 });
    return false;
  }

  /** Deduplicated external `<script>` loader keyed by DOM `id` (used for lazy vendor assets like Three.js). */
  function loadScriptOnce(id, src) {
    return new Promise((resolve, reject) => {
      const existing = id ? document.getElementById(id) : null;
      if (existing) {
        if (existing.dataset.loaded === '1') {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(`Failed to load script: ${src}`)), { once: true });
        return;
      }
      const s = document.createElement('script');
      if (id) s.id = id;
      s.src = src;
      s.onload = () => {
        s.dataset.loaded = '1';
        resolve();
      };
      s.onerror = () => reject(new Error(`Failed to load script: ${src}`));
      (document.head || document.documentElement).appendChild(s);
    });
  }

  /** Triggers an in-app Home Assistant SPA navigation via `history.pushState` + `location-changed`. */
  function navigate(path) {
    const target = String(path || '/').trim() || '/';
    try {
      window.history.pushState(null, '', target);
      window.dispatchEvent(new Event('location-changed'));
    } catch (_) {
      window.location.href = target;
    }
  }

  // ===========================================================================
  // 3. Global Top-Layer-Safe Toast Banner (#hub-global-toast)
  // ===========================================================================
  let toastHideTimer = null;
  let toastPopHideTimer = null;

  function ensureToastStyle() {
    if (document.getElementById('hub-global-toast-css')) return;
    const st = document.createElement('style');
    st.id = 'hub-global-toast-css';
    st.textContent = `
      #hub-global-toast {
        position: fixed;
        inset: auto;
        left: 50%;
        bottom: calc(22px + env(safe-area-inset-bottom, 0px));
        transform: translateX(-50%) translateY(16px);
        width: fit-content;
        max-width: min(92vw, 540px);
        height: auto;
        margin: 0;
        padding: 10px 18px;
        border-radius: 999px;
        border: 1.5px solid var(--ht-accent, rgba(56, 189, 248, 0.55));
        background: var(--ht-card-bg, rgba(15, 23, 42, 0.94));
        background-image: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(10, 15, 28, 0.96));
        color: var(--ht-title-color, #f8fafc);
        font-family: var(--ht-font-body, -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif);
        font-size: 13px;
        font-weight: 700;
        line-height: 1.35;
        text-align: center;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 22px var(--ht-accent-glow, rgba(56, 189, 248, 0.28));
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        opacity: 0;
        pointer-events: none;
        z-index: 2147483647;
        transition: opacity 0.2s ease, transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
      }
      #hub-global-toast::backdrop {
        display: none;
        background: transparent;
      }
      #hub-global-toast.visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      #hub-global-toast[data-tone="success"] {
        border-color: rgba(52, 211, 153, 0.65);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 22px rgba(16, 185, 129, 0.28);
        color: #ecfdf5;
      }
      #hub-global-toast[data-tone="warn"] {
        border-color: rgba(251, 191, 36, 0.68);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 22px rgba(245, 158, 11, 0.28);
        color: #fef3c7;
      }
      #hub-global-toast[data-tone="error"] {
        border-color: rgba(248, 113, 113, 0.72);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 22px rgba(239, 68, 68, 0.32);
        color: #fee2e2;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureToastEl() {
    ensureToastStyle();
    let el = document.getElementById('hub-global-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hub-global-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      if (typeof el.showPopover === 'function') {
        try {
          el.setAttribute('popover', 'manual');
        } catch (_) {}
      }
    }
    const host = document.body || document.documentElement;
    if (host && el.parentNode !== host) {
      host.appendChild(el);
    }
    return el;
  }

  function hideToastEl(el) {
    if (!el) return;
    el.classList.remove('visible');
    if (toastPopHideTimer) clearTimeout(toastPopHideTimer);
    toastPopHideTimer = setTimeout(() => {
      if (el.classList.contains('visible')) return;
      if (typeof el.hidePopover === 'function') {
        try {
          if (el.matches(':popover-open')) el.hidePopover();
        } catch (_) {}
      }
    }, 220);
  }

  /**
   * Displays a floating status toast using the Popover Top Layer (`popover="manual"`)
   * when supported so notifications remain visible even above open `<dialog>.showModal()` modals.
   */
  function toast(msg, opts = {}) {
    const cfg = typeof opts === 'number' ? { duration: opts } : (opts || {});
    const tone = cfg.tone || 'info';
    const duration = cfg.duration !== undefined ? Number(cfg.duration) : 3500;
    const text = msg == null ? '' : String(msg).trim();

    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    if (toastPopHideTimer) {
      clearTimeout(toastPopHideTimer);
      toastPopHideTimer = null;
    }

    const el = ensureToastEl();
    if (!text) {
      hideToastEl(el);
      return el;
    }

    el.setAttribute('data-tone', tone);
    el.textContent = text;

    if (typeof el.showPopover === 'function') {
      // Re-open the manual popover so it always re-stacks on top of the newest open <dialog>.
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch (_) {}
      try {
        el.showPopover();
      } catch (_) {}
    }

    // Trigger transition cleanly on next frame
    el.classList.remove('visible');
    void el.offsetWidth;
    el.classList.add('visible');

    if (Number.isFinite(duration) && duration > 0) {
      toastHideTimer = setTimeout(() => {
        hideToastEl(el);
      }, duration);
    }
    return el;
  }

  // ===========================================================================
  // 4. Centralized Responsive Layout Binder
  // ===========================================================================
  /** Maps container width to canonical breakpoints (`mobile` <=680, `tablet` <=1080, `desktop` <1440, `large` >=1440). */
  function computeLayoutName(width) {
    if (width <= 680) return 'mobile';
    if (width <= 1080) return 'tablet';
    if (width < 1440) return 'desktop';
    return 'large';
  }

  /**
   * Stamps `data-layout` onto `el` and invokes `onChange(layout, metrics)` via
   * ResizeObserver + window resize/orientation listeners. Returns a `disconnect()` handle.
   */
  function bindLayout(el, onChange) {
    if (!el) {
      const noop = () => {};
      noop.disconnect = noop;
      return noop;
    }

    let lastLayout = '';
    let lastW = -1;
    let lastVw = -1;
    let lastVh = -1;

    const update = () => {
      const rectW = el.getBoundingClientRect ? Math.round(el.getBoundingClientRect().width) : 0;
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      const width = rectW > 0 ? rectW : vw;
      const layout = computeLayoutName(width);

      if (el.getAttribute('data-layout') !== layout) {
        el.setAttribute('data-layout', layout);
      }

      if (layout !== lastLayout || width !== lastW || vw !== lastVw || vh !== lastVh) {
        lastLayout = layout;
        lastW = width;
        lastVw = vw;
        lastVh = vh;
        if (typeof onChange === 'function') {
          try {
            onChange(layout, {
              width,
              vw,
              vh,
              isLandscape: vw > vh,
            });
          } catch (_) {}
        }
      }
    };

    let ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(() => update());
      try {
        ro.observe(el);
      } catch (_) {}
    }
    window.addEventListener('resize', update, { passive: true });
    window.addEventListener('orientationchange', update, { passive: true });
    update();

    const disconnect = () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      if (ro) {
        try { ro.disconnect(); } catch (_) {}
        ro = null;
      }
    };
    disconnect.disconnect = disconnect;
    return disconnect;
  }

  // ===========================================================================
  // 5. Formatting & Escaping Helpers
  // ===========================================================================
  /** Escapes HTML special characters for safe template literal interpolation. */
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Parses Date, epoch ms, ISO strings, or HA calendar `{ date, dateTime }` objects.
   * Bare `YYYY-MM-DD` strings are constructed at local midnight so JS does not interpret
   * them as UTC midnight (which shifts dates backward by one day in negative UTC offsets).
   */
  function parseDateInput(val) {
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
    if (typeof val === 'number') {
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    if (!val) return null;
    if (typeof val === 'object') {
      val = val.dateTime || val.date || '';
      if (!val) return null;
    }
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [y, m, d] = s.split('-').map(Number);
      return new Date(y, m - 1, d, 0, 0, 0, 0);
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function fmtTime(isoOrDate, opts) {
    const d = parseDateInput(isoOrDate);
    if (!d) return '';
    return d.toLocaleTimeString(undefined, opts || { hour: 'numeric', minute: '2-digit' });
  }

  function fmtDate(isoOrDate, opts) {
    const d = parseDateInput(isoOrDate);
    if (!d) return '';
    return d.toLocaleDateString(undefined, opts || { month: 'short', day: 'numeric', year: 'numeric' });
  }

  /** Shared formatting utilities (`ago`, `duration`, `bytes`, `currency`, `num`). */
  const fmt = Object.freeze({
    ago(tsOrIso) {
      if (tsOrIso == null || tsOrIso === '') return '—';
      // Treat numeric timestamps under 1e12 as Unix seconds rather than milliseconds.
      const ms = typeof tsOrIso === 'number'
        ? (tsOrIso < 1e12 ? tsOrIso * 1000 : tsOrIso)
        : (parseDateInput(tsOrIso)?.getTime() ?? Number.NaN);
      if (!Number.isFinite(ms)) return String(tsOrIso);
      const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (diffSec < 45) return 'just now';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
      if (diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)}d ago`;
      return fmtDate(ms);
    },
    duration(sec, { compact = false } = {}) {
      const s = Math.max(0, Math.round(Number(sec || 0)));
      const d = Math.floor(s / 86400);
      const h = Math.floor((s % 86400) / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = s % 60;
      if (d > 0) return `${d}d ${h}h`;
      if (h > 0) return `${h}h ${m}m`;
      if (m > 0) return compact ? `${m}m` : (r > 0 && m < 10 ? `${m}m ${r}s` : `${m}m`);
      return compact ? '1m' : `${r}s`;
    },
    bytes(n) {
      const val = Number(n);
      if (!Number.isFinite(val) || val < 0) return '—';
      if (val < 1024) return `${Math.round(val)} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let u = -1;
      let v = val;
      do {
        v /= 1024;
        u++;
      } while (v >= 1024 && u < units.length - 1);
      return `${v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${units[u]}`;
    },
    currency(n, { symbol = '$', fallback = '' } = {}) {
      const val = Number(n);
      if (!Number.isFinite(val)) return fallback;
      return `${symbol}${val.toFixed(2)}`;
    },
    num(n, decimals = 0) {
      const val = Number(n);
      if (!Number.isFinite(val)) return '—';
      return val.toLocaleString(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
    },
  });

  // ===========================================================================
  // 5b. Shared Non-Secret Household & Environment Profile (window.HubProfile)
  // ===========================================================================
  // Hydrate synchronously from sessionStorage to eliminate initial-paint flicker before the async fetch resolves.
  const PROFILE_CACHE_KEY = 'hub_profile_cache_v1';
  let _profileData = null;
  let _profilePromise = null;
  try {
    const cached = window.sessionStorage.getItem(PROFILE_CACHE_KEY);
    if (cached) _profileData = JSON.parse(cached);
  } catch (_) {}

  /** Fetches the non-secret runtime profile from the backend and broadcasts `hub-profile-ready`. */
  function _refreshProfile(force = false) {
    if (!force && _profilePromise) return _profilePromise;
    _profilePromise = fetch('/api/home_hub/status?action=hub_profile', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.ok) {
          _profileData = data;
          try { window.sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(data)); } catch (_) {}
          try { window.dispatchEvent(new CustomEvent('hub-profile-ready', { detail: data })); } catch (_) {}
        }
        return _profileData;
      })
      .catch(() => _profileData);
    return _profilePromise;
  }
  _refreshProfile(false);

  window.HubProfile = Object.freeze({
    get: () => _profileData || {},
    refresh: () => _refreshProfile(true),
    whenReady: () => _profilePromise || Promise.resolve(_profileData || {}),
    getEnv: (k, defVal = '') => {
      const env = _profileData && _profileData.env;
      return env && env[k] !== undefined && env[k] !== '' ? env[k] : defVal;
    },
    getHousehold: (k, defVal = '') => {
      const hh = _profileData && _profileData.household;
      return hh && hh[k] !== undefined && hh[k] !== '' ? hh[k] : defVal;
    },
    isDashboardEnabled: (dashId) => {
      const enabled = _profileData && Array.isArray(_profileData.enabled_dashboards) ? _profileData.enabled_dashboards : null;
      if (!enabled || !enabled.length) return true;
      return enabled.includes(String(dashId || ''));
    },
  });

  // ===========================================================================
  // 6. Shared Home Calendar Metadata & Range Fetcher (window.HubCalendar)
  // ===========================================================================
  const KNOWN_CALENDARS = {
    'calendar.family': {
      label: 'Family',
      short: 'Family',
      color: '#0ea5e9',
      priority: 1,
      writable: true,
    },
    'calendar.household': {
      label: 'Household',
      short: 'Household',
      color: '#f97316',
      priority: 2,
      writable: true,
    },
    'calendar.school': {
      label: 'School',
      short: 'School',
      color: '#c084fc',
      priority: 3,
      writable: true,
    },
    'calendar.birthdays': {
      label: 'Birthdays',
      short: 'Birthdays',
      color: '#34d399',
      priority: 4,
      writable: false,
    },
    'calendar.holidays_in_united_states': {
      label: 'Holidays',
      short: 'Holidays',
      color: '#22c55e',
      priority: 5,
      writable: false,
    },
  };

  function isMealieCalendar(entityId) {
    return /^calendar\.mealie_/i.test(String(entityId || ''));
  }

  /** Excludes working-location and Mealie calendars (managed separately in Meals Hub) from household views. */
  function isCalendarIncluded(entityId) {
    const id = String(entityId || '');
    return id.startsWith('calendar.') && id !== 'calendar.working_location' && !isMealieCalendar(id);
  }

  /** Returns display metadata (`label`, `short`, `color`, `priority`, `writable`) for any calendar entity. */
  function getCalendarMeta(entityId, hass = null) {
    const id = String(entityId || '');
    if (KNOWN_CALENDARS[id]) {
      return { ...KNOWN_CALENDARS[id] };
    }
    const haEl = typeof document !== 'undefined' ? document.querySelector('home-assistant') : null;
    const h = hass || (haEl && haEl.hass) || null;
    const st = h && h.states ? h.states[id] : null;
    const raw = (st && st.attributes && st.attributes.friendly_name) || id.replace(/^calendar\./, '').replace(/_/g, ' ');
    const atIdx = raw.indexOf('@');
    const clean = (atIdx >= 0 ? raw.slice(0, atIdx) : raw).trim() || 'Calendar';
    return { label: clean, short: clean, color: '#fbbf24', priority: 6, writable: true };
  }

  function toLocalIso(dt) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }

  function parseCalEventDate(rawVal) {
    if (!rawVal) return { date: null, isAllDay: false };
    let val = rawVal;
    if (typeof rawVal === 'object') {
      if (rawVal.dateTime) val = rawVal.dateTime;
      else if (rawVal.date) val = rawVal.date;
      else return { date: null, isAllDay: false };
    }
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [y, m, d] = s.split('-').map(Number);
      return { date: new Date(y, m - 1, d, 0, 0, 0, 0), isAllDay: true };
    }
    const parsed = new Date(s);
    if (Number.isNaN(parsed.getTime())) return { date: null, isAllDay: false };
    return { date: parsed, isAllDay: false };
  }

  /**
   * Fetches and merges events across all included calendars in `[startIso, endIso]`.
   * Prefers a single batched HA WebSocket `calendar.get_events` call (local ISO times)
   * and falls back to parallel REST `GET calendars/<id>` requests (UTC ISO bounds).
   */
  async function fetchCalendarRange(hass, startIso, endIso, entityIds = null) {
    if (!hass) return [];
    const startDt = parseDateInput(startIso);
    const endDt = parseDateInput(endIso);
    if (!startDt || !endDt) return [];

    let calIds = Array.isArray(entityIds) && entityIds.length
      ? entityIds.filter((id) => isCalendarIncluded(id))
      : Object.keys(hass.states || {}).filter((id) => {
          if (!isCalendarIncluded(id)) return false;
          const st = hass.states[id];
          return st && st.state !== 'unavailable' && st.state !== 'unknown';
        });

    calIds = calIds.slice().sort((a, b) => getCalendarMeta(a, hass).priority - getCalendarMeta(b, hass).priority);
    if (!calIds.length) return [];

    const startLocal = toLocalIso(startDt);
    const endLocal = toLocalIso(endDt);
    const startUtc = startDt.toISOString();
    const endUtc = endDt.toISOString();

    const rawByCal = {};
    let wsOk = false;

    if (typeof hass.callWS === 'function') {
      try {
        const wsRes = await hass.callWS({
          type: 'call_service',
          domain: 'calendar',
          service: 'get_events',
          service_data: {
            entity_id: calIds,
            start_date_time: startLocal,
            end_date_time: endLocal,
          },
          return_response: true,
        });
        const resp = wsRes && wsRes.response ? wsRes.response : wsRes;
        if (resp && typeof resp === 'object') {
          for (const cid of calIds) {
            if (resp[cid] && Array.isArray(resp[cid].events)) {
              rawByCal[cid] = resp[cid].events;
              wsOk = true;
            }
          }
        }
      } catch (_) {
        wsOk = false;
      }
    }

    if (!wsOk && typeof hass.callApi === 'function') {
      await Promise.all(calIds.map(async (cid) => {
        try {
          const arr = await hass.callApi(
            'GET',
            `calendars/${encodeURIComponent(cid)}?start=${encodeURIComponent(startUtc)}&end=${encodeURIComponent(endUtc)}`
          );
          if (Array.isArray(arr)) rawByCal[cid] = arr;
        } catch (_) {}
      }));
    }

    const merged = [];
    for (const cid of calIds) {
      const m = getCalendarMeta(cid, hass);
      const list = rawByCal[cid] || [];
      for (const ev of list) {
        const st = parseCalEventDate(ev.start);
        const en = parseCalEventDate(ev.end);
        if (!st.date) continue;
        const endDate = en.date || new Date(st.date.getTime() + (st.isAllDay ? 86400000 : 3600000));
        merged.push({
          uid: ev.uid || `${cid}_${st.date.getTime()}_${String(ev.summary || '')}`,
          entityId: cid,
          calLabel: m.label,
          calShort: m.short,
          calColor: m.color,
          priority: m.priority,
          writable: m.writable,
          summary: String(ev.summary || '(Untitled Event)').trim(),
          description: String(ev.description || '').trim(),
          location: String(ev.location || '').trim(),
          start: ev.start,
          end: ev.end,
          startDate: st.date,
          endDate,
          isAllDay: st.isAllDay,
        });
      }
    }

    merged.sort((a, b) => {
      if (a.startDate.getTime() !== b.startDate.getTime()) {
        return a.startDate.getTime() - b.startDate.getTime();
      }
      if (a.isAllDay !== b.isAllDay) {
        return a.isAllDay ? -1 : 1;
      }
      return a.priority - b.priority;
    });

    return merged;
  }

  /** Formats an event's time span, adjusting HA/iCal exclusive all-day end dates to inclusive end labels. */
  function fmtCalendarTimeRange(ev) {
    if (!ev || !ev.startDate) return '';
    if (ev.isAllDay) {
      const endMs = ev.endDate ? ev.endDate.getTime() : ev.startDate.getTime();
      const spanDays = Math.round((endMs - ev.startDate.getTime()) / 86400000);
      if (spanDays > 1) {
        const lastInc = new Date(endMs - 86400000);
        return `All Day (through ${lastInc.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })})`;
      }
      return 'All Day';
    }
    const startStr = fmtTime(ev.startDate);
    const endStr = ev.endDate ? fmtTime(ev.endDate) : '';
    return endStr && endStr !== startStr ? `${startStr} – ${endStr}` : startStr;
  }

  /** Opens a standardized top-layer `<hub-modal>` detail popup for a normalized calendar event. */
  function openCalendarEventModal(ev, {
    portalId = 'hub-cal-detail',
    openFullPath = '',
    onNavigate = null,
    onClose = null,
  } = {}) {
    if (!ev || !window.HubModal || typeof window.HubModal.getPortal !== 'function') return null;
    const portal = window.HubModal.getPortal(portalId, {
      title: `📅 ${ev.summary || 'Event'}`,
      maxWidth: '520px',
      flush: false,
      onClose: () => {
        if (typeof onClose === 'function') {
          try { onClose(); } catch (_) {}
        }
      },
    });
    const fullDate = ev.startDate
      ? ev.startDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
      : '';
    const timeStr = fmtCalendarTimeRange(ev);
    const calColor = ev.calColor || '#38bdf8';
    const body = portal.bodyEl;
    body.innerHTML = `
      <div class="hub-meta-row">
        <span class="hub-pill" style="background:${esc(calColor)}24;border-color:${esc(calColor)}66;color:${esc(calColor)};">${esc(ev.calLabel || 'Calendar')}</span>
        ${fullDate ? `<span>🗓️ ${esc(fullDate)}</span>` : ''}
        ${timeStr ? `<span>🕒 ${esc(timeStr)}</span>` : ''}
      </div>
      ${ev.location ? `<div style="font-size:13.5px;color:#e2e8f0;">📍 <strong>Location:</strong> ${esc(ev.location)}</div>` : ''}
      ${ev.description ? `<div class="hub-desc-box">${esc(ev.description)}</div>` : ''}
      ${openFullPath ? `
        <div class="hub-form-actions" style="padding-top:4px;">
          <button type="button" class="hub-btn sm" id="hubCalOpenFullBtn">Open Calendar ↗</button>
        </div>
      ` : ''}
    `;
    const fullBtn = body.querySelector('#hubCalOpenFullBtn');
    if (fullBtn) {
      fullBtn.addEventListener('click', () => {
        window.HubModal.closePortal(portalId, true);
        if (typeof onNavigate === 'function') {
          onNavigate(openFullPath);
        } else {
          navigate(openFullPath);
        }
      });
    }
    portal.open();
    return portal;
  }

  // ===========================================================================
  // 7. Centralized Dynamic Per-User Access Control (backed by Admin Hub)
  // ===========================================================================
  const RESTRICTED_USER_IDS = new Set();
  const RESTRICTED_USER_NAMES = new Set();
  const ALLOWED_RESTRICTED_PREFIXES = [
    '/dashboard-calendar',
    '/dashboard-school',
    '/dashboard-roku',
    '/dashboard-shopping',
    '/dashboard-games',
  ];
  const DEFAULT_RESTRICTED_PATH = '/dashboard-calendar';
  const ALLOWED_RESTRICTED_PANELS = new Set([
    'dashboard-calendar',
    'dashboard-school',
    'dashboard-roku',
    'dashboard-shopping',
    'dashboard-games',
  ]);
  const ALLOWED_RESTRICTED_LABELS = new Set(['calendar', 'school', 'remote', 'shopping', 'game servers', 'games']);
  const HIDDEN_PANELS_LIST = [
    'lovelace', 'home', 'map', 'dashboard-cameras', 'dashboard-music',
    'dashboard-cleaning', 'dashboard-vehicles', 'dashboard-meals', 'dashboard-network', 'dashboard-security',
    'dashboard-admin', 'energy', 'history', 'logbook', 'media-browser', 'todo', 'calendar',
    'config', 'developer-tools',
  ];
  const ACCESS_CACHE_PREFIX = 'hub_user_access_v1_';

  const _accessCacheByUid = new Map();
  let _accessSyncInFlight = null;
  let _accessLastSyncUid = '';
  let _accessLastSyncTs = 0;

  function getActiveHass(hass) {
    if (hass && hass.user) return hass;
    try {
      const ha = document.querySelector('home-assistant');
      if (ha && ha.hass) return ha.hass;
    } catch (_) {}
    return null;
  }

  function getCurrentUser(hass) {
    const h = getActiveHass(hass);
    const u = h && h.user;
    if (!u || !u.id) return null;
    const id = String(u.id).trim();
    if (!id) return null;
    return {
      id,
      name: String(u.name || '').trim(),
      isAdmin: Boolean(u.is_admin),
      isOwner: Boolean(u.is_owner),
    };
  }

  function _readCachedAccess(uid) {
    if (!uid) return null;
    if (_accessCacheByUid.has(uid)) return _accessCacheByUid.get(uid);
    try {
      const raw = window.localStorage.getItem(`${ACCESS_CACHE_PREFIX}${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && String(parsed.user_id || '') === uid) {
          _accessCacheByUid.set(uid, parsed);
          return parsed;
        }
      }
    } catch (_) {}
    return null;
  }

  function _writeCachedAccess(uid, payload) {
    if (!uid || !payload || typeof payload !== 'object') return;
    _accessCacheByUid.set(uid, payload);
    try {
      window.localStorage.setItem(`${ACCESS_CACHE_PREFIX}${uid}`, JSON.stringify(payload));
    } catch (_) {}
  }

  function _buildFallbackPolicy(user) {
    if (!user) {
      return {
        user_id: '',
        name: '',
        is_admin: false,
        is_owner: false,
        preset: 'adult',
        restricted: false,
        kid_mode: false,
        allowed_dashboards: [],
        allowed_paths: [],
        allowed_panels: [],
        allowed_labels: [],
        hidden_panels: [],
        panel_order: [],
        default_panel: 'lovelace',
        default_path: '/lovelace',
        allow_assist: true,
        allow_themes: true,
        allow_privacy_mode: true,
        allow_sidebar_groups: true,
        allow_ha_system_panels: true,
        shopping_kid_mode: false,
        games_admin_controls: true,
        security_admin_controls: true,
        _fallback: true,
      };
    }
    const isAdmin = Boolean(user.isAdmin || user.isOwner);
    const uid = String(user.id || '').trim();
    const uname = String(user.name || '').trim().toLowerCase();
    const isDefaultKid = !isAdmin && (RESTRICTED_USER_IDS.has(uid) || RESTRICTED_USER_NAMES.has(uname));
    if (isDefaultKid) {
      return {
        user_id: uid,
        name: user.name || '',
        is_admin: false,
        is_owner: false,
        preset: 'kid',
        restricted: true,
        kid_mode: true,
        allowed_dashboards: ['dashboard-calendar', 'dashboard-school', 'dashboard-shopping', 'dashboard-roku', 'dashboard-games'],
        allowed_paths: ALLOWED_RESTRICTED_PREFIXES.slice(),
        allowed_panels: Array.from(ALLOWED_RESTRICTED_PANELS),
        allowed_labels: Array.from(ALLOWED_RESTRICTED_LABELS),
        hidden_panels: HIDDEN_PANELS_LIST.slice(),
        panel_order: ['dashboard-calendar', 'dashboard-school', 'dashboard-shopping', 'dashboard-roku', 'dashboard-games'],
        default_panel: 'dashboard-calendar',
        default_path: DEFAULT_RESTRICTED_PATH,
        allow_assist: false,
        allow_themes: true,
        allow_privacy_mode: false,
        allow_sidebar_groups: false,
        allow_ha_system_panels: false,
        shopping_kid_mode: true,
        games_admin_controls: false,
        security_admin_controls: false,
        _fallback: true,
      };
    }
    return {
      user_id: uid,
      name: user.name || '',
      is_admin: isAdmin,
      is_owner: Boolean(user.isOwner),
      preset: 'adult',
      restricted: false,
      kid_mode: false,
      allowed_dashboards: [],
      allowed_paths: [],
      allowed_panels: [],
      allowed_labels: [],
      hidden_panels: isAdmin ? [] : ['dashboard-admin'],
      panel_order: [],
      default_panel: 'lovelace',
      default_path: '/lovelace',
      allow_assist: true,
      allow_themes: true,
      allow_privacy_mode: true,
      allow_sidebar_groups: true,
      allow_ha_system_panels: true,
      shopping_kid_mode: false,
      games_admin_controls: true,
      security_admin_controls: true,
      _fallback: true,
    };
  }

  /** Returns the active user's policy (cached server policy first, then role-based fallback). */
  function getUserPolicy(hass) {
    const u = getCurrentUser(hass);
    if (!u) return _buildFallbackPolicy(null);
    const cached = _readCachedAccess(u.id);
    if (cached) return cached;
    return _buildFallbackPolicy(u);
  }

  function isRestrictedUser(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    if (u.isOwner || u.isAdmin) return false;
    const pol = getUserPolicy(hass);
    return Boolean(pol.restricted || pol.kid_mode);
  }

  function isKidModeUser(hass) {
    const u = getCurrentUser(hass);
    if (!u || u.isOwner || u.isAdmin) return false;
    return Boolean(getUserPolicy(hass).kid_mode);
  }

  function canUseAssist(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    if (u.isOwner || u.isAdmin) return true;
    const pol = getUserPolicy(hass);
    return pol.allow_assist !== false;
  }

  function canUseThemes() {
    return true;
  }

  function canUsePrivacyMode(hass) {
    const u = getCurrentUser(hass);
    if (!u || u.isOwner || u.isAdmin) return true;
    return getUserPolicy(hass).allow_privacy_mode !== false;
  }

  function usesFlatSidebar(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    const pol = getUserPolicy(hass);
    return pol.allow_sidebar_groups === false;
  }

  function isShoppingKidMode(hass) {
    const u = getCurrentUser(hass);
    if (!u || u.isOwner || u.isAdmin) return false;
    const pol = getUserPolicy(hass);
    return Boolean(pol.shopping_kid_mode);
  }

  function canUseGamesAdmin(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    if (u.isOwner || u.isAdmin) return true;
    return getUserPolicy(hass).games_admin_controls !== false;
  }

  function canUseSecurityAdmin(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    if (u.isOwner || u.isAdmin) return true;
    return getUserPolicy(hass).security_admin_controls !== false;
  }

  function getDefaultPath(hass) {
    const pol = getUserPolicy(hass);
    return String(pol.default_path || DEFAULT_RESTRICTED_PATH);
  }

  function isAllowedRestrictedPath(pathname, allowProfile = true, hass = null) {
    const p = String(pathname || '/').trim().toLowerCase();
    const u = getCurrentUser(hass);
    const pol = getUserPolicy(hass);

    // Non-admins can never access /dashboard-admin
    if (u && !u.isAdmin && !u.isOwner && (p === '/dashboard-admin' || p.startsWith('/dashboard-admin/'))) {
      return false;
    }

    // Unrestricted users can access everything except admin-only handled above
    if (u && !pol.restricted && !pol.kid_mode && !(Array.isArray(pol.hidden_panels) && pol.hidden_panels.length > (u.isAdmin ? 0 : 1))) {
      return true;
    }

    const prefixes = (Array.isArray(pol.allowed_paths) && pol.allowed_paths.length)
      ? pol.allowed_paths
      : ALLOWED_RESTRICTED_PREFIXES;
    for (const rawPref of prefixes) {
      const prefix = String(rawPref || '').trim().toLowerCase();
      if (!prefix) continue;
      if (prefix === '/') {
        if (p === '/') return true;
      } else if (p === prefix || p.startsWith(`${prefix}/`)) {
        return true;
      }
    }
    if (pol.allow_ha_system_panels) {
      for (const sysPref of ['/energy', '/history', '/logbook', '/media-browser', '/todo', '/config', '/developer-tools']) {
        if (p === sysPref || p.startsWith(`${sysPref}/`)) return true;
      }
    }
    if (allowProfile && (p === '/profile' || p.startsWith('/profile/'))) return true;
    return false;
  }

  /**
   * Redirects restricted or non-admin users away from disallowed routes using
   * `history.replaceState` (throttled to 120ms to avoid rapid navigation loops).
   */
  let _lastAccessRedirectTs = 0;
  function enforceRouteAccess(hass) {
    const u = getCurrentUser(hass);
    if (!u) return false;
    const pol = getUserPolicy(hass);
    const curPath = window.location.pathname || '/';
    const isAdminPath = curPath.toLowerCase() === '/dashboard-admin' || curPath.toLowerCase().startsWith('/dashboard-admin/');
    if (!isRestrictedUser(hass) && !isAdminPath) return false;
    if (isAllowedRestrictedPath(curPath, true, hass)) return false;
    const now = Date.now();
    if (now - _lastAccessRedirectTs < 120) return true;
    _lastAccessRedirectTs = now;
    const targetPath = String(pol.default_path || DEFAULT_RESTRICTED_PATH);
    try {
      window.history.replaceState(null, '', targetPath);
      window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: true } }));
    } catch (_) {
      window.location.replace(targetPath);
    }
    return true;
  }

  function extractRowPath(el) {
    if (!el) return '';
    let raw = '';
    try {
      raw = el.getAttribute('href')
        || (typeof el.href === 'string' ? el.href : '')
        || (el.id && el.id.startsWith('sidebar-panel-') ? '/' + el.id.slice('sidebar-panel-'.length) : '')
        || el.getAttribute('data-panel')
        || (el.dataset && el.dataset.panel)
        || (el.querySelector && el.querySelector('a[href]') ? el.querySelector('a[href]').getAttribute('href') : '')
        || (el.shadowRoot && el.shadowRoot.querySelector('a[href]') ? el.shadowRoot.querySelector('a[href]').getAttribute('href') : '')
        || '';
    } catch (_) {}
    raw = String(raw || '').trim();
    if (!raw) return '';
    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      try { raw = new URL(raw).pathname || ''; } catch (_) {}
    }
    if (!raw.startsWith('/')) raw = `/${raw}`;
    return raw.toLowerCase();
  }

  function syncRestrictedLocalStorage(hass) {
    if (!isRestrictedUser(hass)) return;
    const pol = getUserPolicy(hass);
    try {
      const wantedHidden = JSON.stringify(Array.isArray(pol.hidden_panels) ? pol.hidden_panels : HIDDEN_PANELS_LIST);
      if (window.localStorage.getItem('hiddenPanels') !== wantedHidden) {
        window.localStorage.setItem('hiddenPanels', wantedHidden);
      }
      const wantedDef = JSON.stringify(String(pol.default_panel || 'dashboard-calendar'));
      if (window.localStorage.getItem('defaultPanel') !== wantedDef) {
        window.localStorage.setItem('defaultPanel', wantedDef);
      }
      const wantedOrder = JSON.stringify(
        Array.isArray(pol.panel_order) && pol.panel_order.length
          ? pol.panel_order
          : ['dashboard-calendar', 'dashboard-school', 'dashboard-shopping', 'dashboard-roku', 'dashboard-games']
      );
      if (window.localStorage.getItem('panelOrder') !== wantedOrder) {
        window.localStorage.setItem('panelOrder', wantedOrder);
      }
    } catch (_) {}
  }

  /**
   * Enforces restricted-user sidebar visibility inside HA's `<ha-sidebar>` Shadow DOM:
   * syncs HA's localStorage panel keys, hides disallowed links, and installs a
   * MutationObserver so dynamic sidebar re-renders stay filtered.
   */
  function applySidebarRestriction(sbRoot, hass) {
    if (!sbRoot) return;
    const restricted = isRestrictedUser(hass);
    const pol = getUserPolicy(hass);
    let st = sbRoot.getElementById('hub-restricted-sidebar-css');
    if (!restricted) {
      if (st) st.remove();
      try {
        sbRoot.querySelectorAll('[data-hub-access-hidden="1"]').forEach((el) => {
          el.removeAttribute('data-hub-access-hidden');
          el.style.removeProperty('display');
        });
      } catch (_) {}
      return;
    }

    syncRestrictedLocalStorage(hass);

    const hideSystemCss = pol.allow_ha_system_panels
      ? `[data-hub-access-hidden="1"] { display: none !important; }`
      : `
        [data-hub-access-hidden="1"] { display: none !important; }
        .configuration, .notifications, .divider,
        a[href="/config"], a[href="/developer-tools"],
        ha-icon-button[data-action="edit"], .edit-button, .title ha-icon-button {
          display: none !important;
        }
      `;
    if (!st) {
      st = document.createElement('style');
      st.id = 'hub-restricted-sidebar-css';
      sbRoot.appendChild(st);
    }
    if (st.textContent !== hideSystemCss) {
      st.textContent = hideSystemCss;
    }

    const allowedPanelsSet = new Set(
      (Array.isArray(pol.allowed_panels) && pol.allowed_panels.length)
        ? pol.allowed_panels.map((p) => String(p || '').toLowerCase())
        : Array.from(ALLOWED_RESTRICTED_PANELS)
    );
    const allowedLabelsSet = new Set(
      (Array.isArray(pol.allowed_labels) && pol.allowed_labels.length)
        ? pol.allowed_labels.map((l) => String(l || '').toLowerCase())
        : Array.from(ALLOWED_RESTRICTED_LABELS)
    );

    const filterTree = (root) => {
      if (!root || !root.querySelectorAll) return;
      const rows = root.querySelectorAll(
        'ha-list-item-button, ha-md-list-item, ha-list-item, ha-item, paper-icon-item, a[href], [data-panel], [role="option"]'
      );
      for (const el of rows) {
        if (el.classList && el.classList.contains('menu')) continue;
        if (el.closest && el.closest('.menu')) continue;
        if (el.tagName === 'A' && el.parentElement && el.parentElement.matches && el.parentElement.matches('ha-md-list-item, ha-list-item, ha-item, paper-icon-item')) {
          continue;
        }
        const path = extractRowPath(el);
        const panelKey = path.replace(/^\/+/, '').split('/')[0];
        const txt = String(el.textContent || '').trim().toLowerCase();
        const isProfile = path === '/profile'
          || path.startsWith('/profile/')
          || (el.classList && el.classList.contains('profile'))
          || Boolean(el.querySelector && el.querySelector('ha-user-badge'));
        const isSystemChrome = Boolean(pol.allow_ha_system_panels) && (
          path === '/config' || path.startsWith('/config/')
          || path === '/developer-tools' || path.startsWith('/developer-tools/')
          || (el.classList && (el.classList.contains('configuration') || el.classList.contains('notifications')))
        );
        const allowed = isProfile
          || isSystemChrome
          || (path && isAllowedRestrictedPath(path, false, hass))
          || (panelKey && allowedPanelsSet.has(panelKey))
          || (!path && allowedLabelsSet.has(txt));

        if (!allowed) {
          el.setAttribute('data-hub-access-hidden', '1');
          el.style.setProperty('display', 'none', 'important');
        } else {
          el.removeAttribute('data-hub-access-hidden');
          el.style.removeProperty('display');
        }
      }
      for (const child of root.querySelectorAll('*')) {
        if (child.shadowRoot && child.tagName !== 'HA-ICON' && child.tagName !== 'HA-SVG-ICON' && child.tagName !== 'HA-MD-LIST-ITEM') {
          filterTree(child.shadowRoot);
        }
      }
    };

    try { filterTree(sbRoot); } catch (_) {}

    if (!sbRoot.__hubAccessObserver && typeof MutationObserver !== 'undefined') {
      const obs = new MutationObserver(() => {
        try {
          if (isRestrictedUser()) filterTree(sbRoot);
        } catch (_) {}
      });
      obs.observe(sbRoot, { childList: true, subtree: true });
      sbRoot.__hubAccessObserver = obs;
    }
  }

  /**
   * Refreshes the active user's access policy from `admin_hub` (`my_access`),
   * caches it in localStorage, and broadcasts `hub-access-change` when permissions change.
   */
  async function syncAccessFromServer(hass = null, force = false) {
    const u = getCurrentUser(hass);
    if (!u || !u.id) return null;
    const now = Date.now();
    if (!force && _accessLastSyncUid === u.id && (now - _accessLastSyncTs) < 25000) {
      return getUserPolicy(hass);
    }
    if (_accessSyncInFlight) return _accessSyncInFlight;
    _accessSyncInFlight = (async () => {
      try {
        const res = (window.HubApi && typeof window.HubApi.get === 'function')
          ? await window.HubApi.get('admin_hub', { cmd: 'my_access', user_id: u.id })
          : await fetch(`/api/home_hub/status?action=admin_hub&cmd=my_access&user_id=${encodeURIComponent(u.id)}&_t=${Date.now()}`, { cache: 'no-store' }).then((r) => r.json());
        if (res && res.ok && res.access && typeof res.access === 'object') {
          const prevStr = JSON.stringify(_readCachedAccess(u.id) || {});
          const nextStr = JSON.stringify(res.access);
          _writeCachedAccess(u.id, res.access);
          _accessLastSyncUid = u.id;
          _accessLastSyncTs = Date.now();
          if (prevStr !== nextStr) {
            enforceRouteAccess(hass);
            try {
              window.dispatchEvent(new CustomEvent('hub-access-change', { detail: res.access }));
            } catch (_) {}
            if (window.HubSidebar && typeof window.HubSidebar.refresh === 'function') {
              try { window.HubSidebar.refresh(); } catch (_) {}
            }
          }
          return res.access;
        }
      } catch (_) {}
      return getUserPolicy(hass);
    })().finally(() => {
      _accessSyncInFlight = null;
    });
    return _accessSyncInFlight;
  }

  if (typeof window.__hubAccessCleanup === 'function') {
    try { window.__hubAccessCleanup(); } catch (_) {}
  }
  const _onAccessRoute = () => enforceRouteAccess();
  const _onAccessRefreshReq = () => { void syncAccessFromServer(null, true); };
  window.addEventListener('location-changed', _onAccessRoute);
  window.addEventListener('popstate', _onAccessRoute);
  window.addEventListener('hub-access-refresh', _onAccessRefreshReq);
  // Poll briefly during boot (250ms up to 15s) until <home-assistant>.hass.user hydrates, then refresh every 60s.
  const _accessBootTimer = setInterval(() => {
    const h = getActiveHass();
    if (h && h.user) {
      enforceRouteAccess(h);
      void syncAccessFromServer(h, false);
      clearInterval(_accessBootTimer);
    }
  }, 250);
  const _accessPollTimer = setInterval(() => {
    const h = getActiveHass();
    if (h && h.user) {
      void syncAccessFromServer(h, false);
    }
  }, 60000);
  setTimeout(() => clearInterval(_accessBootTimer), 15000);
  window.__hubAccessCleanup = () => {
    window.removeEventListener('location-changed', _onAccessRoute);
    window.removeEventListener('popstate', _onAccessRoute);
    window.removeEventListener('hub-access-refresh', _onAccessRefreshReq);
    clearInterval(_accessBootTimer);
    clearInterval(_accessPollTimer);
  };

  // ===========================================================================
  // 8. Universal Base Class for Custom Home Hub Dashboards (window.HubCardBase)
  // ===========================================================================
  /**
   * Shared `HTMLElement` base class inherited by Home Hub Lovelace cards.
   * Provides consistent escaping, toast/clipboard wrappers, PTR guard, responsive
   * layout binding, modal portal cleanup, and `HubApi` helpers with inline fallbacks.
   */
  class HubCardBase extends HTMLElement {
    _esc(str) {
      return esc(str);
    }

    _escHtml(str) {
      return esc(str);
    }

    _toast(msg, toneOrErr = 'info', duration = 3500) {
      const tone = typeof toneOrErr === 'boolean' ? (toneOrErr ? 'error' : 'info') : (toneOrErr || 'info');
      toast(msg, { tone, duration });
    }

    _showToast(msg, isErrOrTone = false, duration = 3500) {
      const tone = typeof isErrOrTone === 'boolean' ? (isErrOrTone ? 'error' : 'info') : (isErrOrTone || 'info');
      toast(msg, { tone, duration });
    }

    _copyText(text, okMsg = 'Copied to clipboard') {
      return copyText(text, okMsg);
    }

    _installPullToRefreshBlocker(opts = {}) {
      installPtrGuard(this, opts);
    }

    _bindResponsiveLayout(onChange) {
      if (this._hubLayoutOff) {
        try { this._hubLayoutOff(); } catch (_) {}
      }
      this._hubLayoutOff = bindLayout(this, onChange);
      return this._hubLayoutOff;
    }

    _unbindResponsiveLayout() {
      if (this._hubLayoutOff) {
        try { this._hubLayoutOff(); } catch (_) {}
        this._hubLayoutOff = null;
      }
    }

    _closePortals(ids = []) {
      if (!window.HubModal || typeof window.HubModal.closePortal !== 'function') return;
      for (const id of ids) {
        try { window.HubModal.closePortal(id, true); } catch (_) {}
      }
    }

    _getState(entityId) {
      return (this._hass && this._hass.states && this._hass.states[entityId]) || null;
    }

    _navigate(path) {
      navigate(path);
    }

    _apiUrl(action, params = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.url === 'function') {
        return window.HubApi.url(action, params, opts);
      }
      const qs = new URLSearchParams({ action: String(action || ''), ...(params || {}) });
      if (opts.nocache !== false) qs.set('_t', String(Date.now()));
      return `/api/home_hub/status?${qs.toString()}`;
    }

    _apiGet(action, params = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        return window.HubApi.get(action, params, opts);
      }
      return fetch(this._apiUrl(action, params, opts), { cache: 'no-store' }).then((r) => (opts.raw ? r : r.json()));
    }

    _apiPost(action, body = {}, params = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.post === 'function') {
        return window.HubApi.post(action, body, params, opts);
      }
      return fetch(this._apiUrl(action, params, { nocache: true }), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body || {}),
      }).then((r) => r.json());
    }

    _apiRequest(action, params = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.request === 'function') {
        return window.HubApi.request(action, params, opts);
      }
      return this._apiGet(action, params, opts);
    }

    _apiService(svcName, data = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.service === 'function') {
        return window.HubApi.service(this._hass, svcName, data, opts);
      }
      return Promise.reject(new Error('HubApi unavailable'));
    }

    _apiServiceOrPost(svcName, action, cmd, payload = {}, opts = {}) {
      if (window.HubApi && typeof window.HubApi.serviceOrPost === 'function') {
        return window.HubApi.serviceOrPost(this._hass, svcName, action, cmd, payload, opts);
      }
      return this._apiPost(action, { ...payload, cmd }, { cmd }, opts);
    }
  }

  window.HubCardBase = HubCardBase;

  window.HubCore = {
    version: HUB_CORE_VER,
    installPtrGuard,
    defineOrUpgrade,
    registerCard,
    toast,
    copyText,
    loadScriptOnce,
    navigate,
    bindLayout,
    esc,
    fmtTime,
    fmtDate,
    fmt,
  };

  window.HubCalendar = {
    version: HUB_CORE_VER,
    meta: getCalendarMeta,
    isIncluded: isCalendarIncluded,
    isMealieCalendar,
    fetchRange: fetchCalendarRange,
    parseDate: parseCalEventDate,
    toLocalIso,
    fmtTimeRange: fmtCalendarTimeRange,
    openEventModal: openCalendarEventModal,
  };

  window.HubAccess = {
    version: HUB_CORE_VER,
    allowedPaths: ALLOWED_RESTRICTED_PREFIXES.slice(),
    defaultPath: DEFAULT_RESTRICTED_PATH,
    getCurrentUser,
    getPolicy: getUserPolicy,
    isRestricted: isRestrictedUser,
    isKidMode: isKidModeUser,
    canUseAssist,
    canUseThemes,
    canUsePrivacyMode,
    usesFlatSidebar,
    isShoppingKidMode,
    canUseGamesAdmin,
    canUseSecurityAdmin,
    getDefaultPath,
    isAllowedPath: isAllowedRestrictedPath,
    enforceRoute: enforceRouteAccess,
    applySidebarRestriction,
    syncFromServer: syncAccessFromServer,
  };
})();
