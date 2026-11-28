/**
 * Home Hub — Universal Camera Registry & Live/Snapshot Stream View (hub-camera.js) v3
 *
 * Load order: Global core `extra_module` loaded after `hub-core.js` (optionally uses
 * `HubCore.esc` and `HubCore.defineOrUpgrade`) and before Lovelace dashboards.
 *
 * Provides:
 *   1. `window.HubCamera`:
 *      - Centralized registry `CAMERAS` (5 Nest cameras with zone, battery/on-demand flag,
 *        motion/chime event entities, and nearby quick-control entities) + `ZONES`.
 *      - Helpers: `getMeta`, `getAllCameras`, `isOnline`, `getLatestEvent`,
 *        `formatRelativeTime`, `ensureStreamElement`.
 *   2. `<hub-camera-view>` Web Component:
 *      - Persistent `<ha-camera-stream>` WebRTC node (flicker-free across state updates).
 *      - Snapshot fallback (`entity_picture` / `/api/camera_proxy/<id>`).
 *      - Battery on-demand Play/Pause overlay (`camera.front_door_doorbell` never auto-streams
 *        until user explicitly taps Connect Live).
 *      - Nest 429 rate-limit error detection (never auto-retries).
 */

(() => {
  const HUB_CAMERA_VER = 3;
  if ((window.__hubCameraVer || 0) >= HUB_CAMERA_VER && customElements.get('hub-camera-view') && window.HubCamera) {
    return;
  }
  window.__hubCameraVer = HUB_CAMERA_VER;

  // === Camera Registry & Zone Definitions ===

  const ZONES = [
    { id: 'all', label: 'All Cameras', icon: '📷' },
    { id: 'outside', label: 'Outside', icon: '🌿' },
    { id: 'first_floor', label: '1st Floor', icon: '1️⃣' },
    { id: 'second_floor', label: '2nd Floor', icon: '2️⃣' },
    { id: 'basement', label: 'Basement', icon: '🪜' },
  ];

  const CAMERAS = [
    {
      id: 'camera.front_door_doorbell',
      name: 'Front Doorbell',
      zone: 'outside',
      zoneLabel: 'Outside',
      icon: '🔔',
      batteryPowered: true,
      onDemand: true,
      needsChargeNote: 'Battery Doorbell · Needs Charging',
      motionEvent: 'event.front_door_doorbell_motion',
      chimeEvent: 'event.front_door_doorbell_chime',
      controls: [
        { type: 'light', id: 'light.driveway_light', label: 'Driveway', icon: '💡' },
        { type: 'lock', id: 'lock.aqara_smart_lock_u400', label: 'Front Lock', icon: '🔒' },
      ],
    },
    {
      id: 'camera.kitchen_display',
      name: 'Kitchen Display',
      zone: 'first_floor',
      zoneLabel: '1st Floor',
      icon: '🍳',
      batteryPowered: false,
      onDemand: false,
      motionEvent: 'event.kitchen_display_motion',
      controls: [
        { type: 'light', id: 'light.kitchen_light_2', label: 'Kitchen', icon: '💡' },
        { type: 'light', id: 'light.kitchen_recessed_lights_2', label: 'Recessed', icon: '✨' },
      ],
    },
    {
      id: 'camera.laundry_room_laundry_room_camera',
      name: 'Laundry Room',
      zone: 'first_floor',
      zoneLabel: '1st Floor',
      icon: '🧺',
      batteryPowered: false,
      onDemand: false,
      motionEvent: 'event.laundry_room_laundry_room_camera_motion',
      controls: [
        { type: 'light', id: 'light.laundry_room_light', label: 'Laundry Light', icon: '💡' },
        { type: 'lock', id: 'lock.aqara_smart_lock_u100', label: 'Garage Lock', icon: '🔒' },
      ],
    },
    {
      id: 'camera.playroom',
      name: 'Playroom',
      zone: 'second_floor',
      zoneLabel: '2nd Floor',
      icon: '🧸',
      batteryPowered: false,
      onDemand: false,
      motionEvent: 'event.playroom_motion',
      controls: [
        { type: 'light', id: 'light.playroom_ceiling_light_2', label: 'Playroom Light', icon: '💡' },
        { type: 'light', id: 'light.playroom_ceiling_fan', label: 'Fan', icon: '🌀' },
      ],
    },
    {
      id: 'camera.basement_camera',
      name: 'Basement',
      zone: 'basement',
      zoneLabel: 'Basement',
      icon: '🪜',
      batteryPowered: false,
      onDemand: false,
      motionEvent: 'event.basement_camera_motion',
      controls: [
        { type: 'light', id: 'light.basement_main_light', label: 'Basement', icon: '💡' },
      ],
    },
  ];

  // === Registry Lookups & Stream Discovery Helpers ===

  const CAMERA_BY_ID = new Map(CAMERAS.map((c) => [c.id, c]));
  let _streamLoadPromise = null;

  /** Escape HTML entities, delegating to HubCore.esc when loaded. */
  function esc(str) {
    if (window.HubCore && typeof window.HubCore.esc === 'function') {
      return window.HubCore.esc(str);
    }
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Return canonical registry metadata for a camera entity, synthesizing defaults for unknown cameras. */
  function getMeta(entityId, hass = null) {
    const known = CAMERA_BY_ID.get(entityId);
    if (known) return known;
    const st = hass && hass.states ? hass.states[entityId] : null;
    return {
      id: entityId,
      name: (st && st.attributes && st.attributes.friendly_name) || String(entityId || '').replace(/^camera\./, '').replace(/_/g, ' ') || 'Camera',
      zone: 'outside',
      zoneLabel: 'Camera',
      icon: '📷',
      batteryPowered: false,
      onDemand: false,
      controls: [],
    };
  }

  /** Return all active registered cameras (always retaining battery cameras so charging state stays visible) plus any extra HA camera entities. */
  function getAllCameras(hass) {
    const list = CAMERAS.filter((c) => (hass && hass.states && hass.states[c.id]) || c.batteryPowered);
    if (hass && hass.states) {
      for (const id of Object.keys(hass.states)) {
        if (id.startsWith('camera.') && !CAMERA_BY_ID.has(id)) {
          list.push(getMeta(id, hass));
        }
      }
    }
    return list;
  }

  function isOnline(hass, entityId) {
    const st = hass && hass.states ? hass.states[entityId] : null;
    if (!st) return false;
    const s = String(st.state || '').toLowerCase();
    return s !== 'unavailable' && s !== 'unknown' && s !== 'off';
  }

  function formatRelativeTime(isoStr) {
    if (!isoStr || isoStr === 'unknown' || isoStr === 'unavailable') return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    const days = Math.floor(diffSec / 86400);
    if (days === 1) return 'Yesterday';
    if (days < 7) return `${days}d ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /** Pick the most recent valid chime or motion event timestamp for a camera. */
  function getLatestEvent(hass, camMetaOrId) {
    const cam = typeof camMetaOrId === 'string' ? getMeta(camMetaOrId, hass) : camMetaOrId;
    if (!cam || !hass || !hass.states) return null;
    const candidates = [];
    for (const [eid, fallbackLabel] of [[cam.chimeEvent, 'Chime'], [cam.motionEvent, 'Motion']]) {
      if (!eid) continue;
      const st = hass.states[eid];
      if (!st || !st.state || st.state === 'unknown' || st.state === 'unavailable') continue;
      const dt = new Date(st.state);
      if (Number.isNaN(dt.getTime())) continue;
      const rawType = (st.attributes && st.attributes.event_type) || fallbackLabel;
      const label = String(rawType).replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
      candidates.push({ ts: dt.getTime(), iso: st.state, label });
    }
    candidates.sort((a, b) => b.ts - a.ts);
    return candidates[0] || null;
  }

  /**
   * Ensure HA's lazy-loaded `<ha-camera-stream>` custom element is registered.
   * HA only loads its camera stream chunk when a live picture-entity card is instantiated,
   * so we trigger a detached card creation once and await registration with a 4s cap.
   */
  function ensureStreamElement() {
    if (customElements.get('ha-camera-stream')) return Promise.resolve(true);
    if (_streamLoadPromise) return _streamLoadPromise;
    _streamLoadPromise = (async () => {
      try {
        if (typeof window.loadCardHelpers === 'function') {
          const helpers = await window.loadCardHelpers();
          if (helpers && typeof helpers.createCardElement === 'function') {
            helpers.createCardElement({
              type: 'picture-entity',
              entity: 'camera.kitchen_display',
              camera_view: 'live',
            });
          }
        }
      } catch (_) {}
      try {
        await Promise.race([
          customElements.whenDefined('ha-camera-stream'),
          new Promise((res) => setTimeout(res, 4000)),
        ]);
      } catch (_) {}
      return Boolean(customElements.get('ha-camera-stream'));
    })();
    return _streamLoadPromise;
  }

  /**
   * Walk nested shadow roots inside `<ha-camera-stream>` (bounded to 80 nodes)
   * to surface `<ha-alert>` WebRTC/Nest error banners for rate-limit handling.
   */
  function findStreamErrorText(rootEl) {
    if (!rootEl) return '';
    const stack = [rootEl];
    let guard = 0;
    while (stack.length && guard++ < 80) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.tagName === 'HA-ALERT') {
        const txt = String(cur.textContent || cur.getAttribute('title') || '').trim();
        if (txt) return txt;
      }
      if (cur.shadowRoot) {
        const kids = cur.shadowRoot.querySelectorAll ? cur.shadowRoot.querySelectorAll('*') : [];
        for (const k of kids) stack.push(k);
      }
      if (cur.children && cur.children.length) {
        for (const k of cur.children) stack.push(k);
      }
    }
    return '';
  }

  // === Shadow DOM Styles ===

  const CAM_VIEW_CSS = `
    :host {
      display: block;
      position: relative;
      width: 100%;
      aspect-ratio: var(--hcv-aspect, 16 / 9);
      background: #020617;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif;
      color: #f8fafc;
    }
    * { box-sizing: border-box; }
    .hcv-stage {
      position: relative;
      width: 100%;
      height: 100%;
      background: #020617;
    }
    .hcv-stage ha-camera-stream {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      display: block;
      --video-max-height: 100%;
    }
    .hcv-snap-img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: var(--hcv-object-fit, cover);
      display: block;
      background: #020617;
    }
    .hcv-hud-badge {
      position: absolute;
      top: 10px;
      left: 10px;
      z-index: 5;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 900;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      background: rgba(2, 6, 23, 0.72);
      border: 1px solid rgba(52, 211, 153, 0.5);
      color: #a7f3d0;
      backdrop-filter: blur(8px);
      pointer-events: none;
    }
    .hcv-hud-badge.snap { border-color: rgba(56, 189, 248, 0.45); color: #bae6fd; }
    .hcv-hud-badge.paused { border-color: rgba(148, 163, 184, 0.4); color: #cbd5e1; }
    .hcv-hud-badge.offline { border-color: rgba(251, 191, 36, 0.55); color: #fde68a; }
    .hcv-overlay {
      position: absolute;
      inset: 0;
      z-index: 3;
      background: radial-gradient(circle at 50% 35%, rgba(30, 41, 59, 0.92), rgba(2, 6, 23, 0.96));
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 20px;
      gap: 8px;
    }
    .hcv-overlay.show { display: flex; }
    .hcv-off-icon { font-size: 32px; line-height: 1; }
    .hcv-off-title { font-size: 15px; font-weight: 900; color: #fde68a; }
    .hcv-off-sub { font-size: 12.5px; color: #94a3b8; max-width: 280px; line-height: 1.4; }
    .hcv-btn {
      border: 1px solid rgba(56, 189, 248, 0.55);
      background: rgba(2, 6, 23, 0.76);
      color: #e0f2fe;
      border-radius: 10px;
      padding: 7px 14px;
      font-size: 12px;
      font-weight: 800;
      cursor: pointer;
      backdrop-filter: blur(8px);
      touch-action: manipulation;
    }
    .hcv-btn:hover { background: rgba(15, 23, 42, 0.92); }
    .hcv-btn:active { transform: scale(0.95); }
    .hcv-overlay-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      justify-content: center;
      margin-top: 4px;
    }
  `;

  // === <hub-camera-view> Web Component ===

  /**
   * Reusable camera viewport supporting persistent WebRTC streams, periodic snapshots,
   * battery on-demand standby overlays, stream borrowing across modals, and Nest 429 protection.
   */
  class HubCameraViewElement extends HTMLElement {
    static get observedAttributes() {
      return ['entity-id', 'mode', 'controls', 'muted', 'paused', 'show-hud'];
    }

    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._entityId = '';
      this._hass = null;
      this._mode = 'live';
      this._controls = false;
      this._muted = true;
      this._paused = null; // null = auto (paused if battery/onDemand)
      this._staggerMs = 0;
      this._showHud = false;
      this._snapIntervalMs = 15000;
      this._snapTick = 0;
      this._streamError = '';
      this._streamEl = null;
      this._imgEl = null;
      this._staggerTimer = null;
      this._snapTimer = null;
      this._errTimer = null;
      this._borrowedOut = false;
      this._lastStatusSig = '';

      this.shadowRoot.innerHTML = `
        <style>${CAM_VIEW_CSS}</style>
        <div class="hcv-stage" id="hcvStage">
          <div class="hcv-hud-badge" id="hcvBadge" style="display:none;"></div>
          <div class="hcv-overlay" id="hcvOverlay">
            <div class="hcv-off-icon" id="hcvOffIcon">📷</div>
            <div class="hcv-off-title" id="hcvOffTitle"></div>
            <div class="hcv-off-sub" id="hcvOffSub"></div>
            <div class="hcv-overlay-actions" id="hcvOffActions"></div>
          </div>
          <slot></slot>
        </div>
      `;

      this._stage = this.shadowRoot.getElementById('hcvStage');
      this._badge = this.shadowRoot.getElementById('hcvBadge');
      this._overlay = this.shadowRoot.getElementById('hcvOverlay');
      this._offIcon = this.shadowRoot.getElementById('hcvOffIcon');
      this._offTitle = this.shadowRoot.getElementById('hcvOffTitle');
      this._offSub = this.shadowRoot.getElementById('hcvOffSub');
      this._offActions = this.shadowRoot.getElementById('hcvOffActions');
    }

    connectedCallback() {
      this._startTimers();
      ensureStreamElement().then((ready) => {
        if (ready && this.isConnected) this._sync();
      });
      this._sync();
    }

    disconnectedCallback() {
      this._stopTimers();
      if (!this._borrowedOut) {
        this._clearStreamEl();
      }
    }

    attributeChangedCallback(name, _oldVal, newVal) {
      if (name === 'entity-id') this._entityId = newVal || '';
      if (name === 'mode' && newVal) this._mode = newVal;
      if (name === 'controls') this._controls = newVal !== null && newVal !== 'false';
      if (name === 'muted') this._muted = newVal !== 'false';
      if (name === 'paused') this._paused = newVal === null ? null : (newVal !== 'false');
      if (name === 'show-hud') this._showHud = newVal !== null && newVal !== 'false';
      this._sync();
    }

    get entityId() { return this._entityId || this.getAttribute('entity-id') || ''; }
    set entityId(v) {
      const next = String(v || '');
      if (next !== this._entityId) {
        this._clearStreamEl();
        this._clearImgEl();
        this._streamError = '';
        this._entityId = next;
        this._paused = null;
      }
      this._sync();
    }

    get hass() { return this._hass; }
    set hass(v) {
      this._hass = v;
      if (this._streamEl && this.entityId) {
        const st = v && v.states ? v.states[this.entityId] : null;
        this._streamEl.hass = v;
        if (st) this._streamEl.stateObj = st;
      }
      this._sync();
    }

    get mode() { return this._mode; }
    set mode(v) {
      this._mode = v === 'snapshot' ? 'snapshot' : 'live';
      this._sync();
    }

    get controls() { return this._controls; }
    set controls(v) {
      this._controls = Boolean(v);
      if (this._streamEl) this._streamEl.controls = this._controls;
    }

    get muted() { return this._muted; }
    set muted(v) {
      this._muted = Boolean(v);
      if (this._streamEl) this._streamEl.muted = this._muted;
    }

    get paused() {
      if (this._paused !== null) return this._paused;
      const meta = getMeta(this.entityId, this._hass);
      return Boolean(meta.batteryPowered || meta.onDemand);
    }
    set paused(v) {
      this._paused = v == null ? null : Boolean(v);
      this._sync();
    }

    get staggerMs() { return this._staggerMs; }
    set staggerMs(v) { this._staggerMs = Math.max(0, Number(v) || 0); }

    get showHud() { return this._showHud; }
    set showHud(v) { this._showHud = Boolean(v); this._sync(); }

    get hasStream() { return Boolean(this._streamEl && this._streamEl.parentNode === this._stage); }

    setPaused(val) {
      this._paused = Boolean(val);
      this._sync();
    }

    togglePause() {
      this.setPaused(!this.paused);
    }

    reconnect() {
      this._streamError = '';
      this._paused = false;
      this._mode = 'live';
      this._clearStaggerTimer();
      this._clearStreamEl();
      this._sync();
    }

    refreshSnapshot() {
      this._snapTick++;
      this._sync();
    }

    teardown() {
      this._clearStaggerTimer();
      this._clearStreamEl();
      this._clearImgEl();
    }

    /**
     * Temporarily hand the live `<ha-camera-stream>` DOM node to another host (e.g. a
     * fullscreen lightbox modal) without tearing down the active WebRTC peer connection.
     */
    detachStreamEl() {
      this._clearStaggerTimer();
      if (!this._streamEl) return null;
      const el = this._streamEl;
      if (el.parentNode) el.parentNode.removeChild(el);
      this._streamEl = null;
      this._borrowedOut = true;
      return el;
    }

    /** Re-attach a previously detached `<ha-camera-stream>` node and resume local sync. */
    attachStreamEl(streamEl) {
      this._borrowedOut = false;
      if (!streamEl) return;
      this._clearStreamEl();
      this._clearImgEl();
      streamEl.controls = this._controls;
      streamEl.muted = this._muted;
      streamEl.style.display = '';
      if (this._hass) {
        streamEl.hass = this._hass;
        const st = this._hass.states[this.entityId];
        if (st) streamEl.stateObj = st;
      }
      this._stage.insertBefore(streamEl, this._stage.firstChild);
      this._streamEl = streamEl;
      this._sync();
    }

    getStatus() {
      const id = this.entityId;
      const meta = getMeta(id, this._hass);
      const online = isOnline(this._hass, id);
      const isPaused = this.paused;
      const batteryStandby = Boolean((meta.batteryPowered || meta.onDemand) && isPaused);
      let badgeKind = 'live';
      let badgeText = '● LIVE';
      if (this._streamError) {
        badgeKind = 'offline';
        badgeText = '⚠️ STREAM ERR';
      } else if (!online) {
        badgeKind = 'offline';
        badgeText = meta.batteryPowered ? '🔋 NEEDS CHARGE' : 'OFFLINE';
      } else if (batteryStandby) {
        badgeKind = 'offline';
        badgeText = '🔋 STANDBY · CHARGE';
      } else if (isPaused) {
        badgeKind = 'paused';
        badgeText = 'PAUSED';
      } else if (this._mode === 'snapshot' || !customElements.get('ha-camera-stream')) {
        badgeKind = 'snap';
        badgeText = 'SNAPSHOT';
      } else if (this._staggerTimer) {
        badgeKind = 'snap';
        badgeText = 'CONNECTING…';
      }
      return {
        entityId: id,
        meta,
        online,
        paused: isPaused,
        batteryStandby,
        error: this._streamError,
        badgeKind,
        badgeText,
        hasStream: this.hasStream,
      };
    }

    _startTimers() {
      if (!this._snapTimer) {
        this._snapTimer = setInterval(() => {
          if (!this._hass || !this._imgEl || this.paused) return;
          this._snapTick++;
          this._updateSnapshotSrc();
        }, this._snapIntervalMs);
      }
      if (!this._errTimer) {
        this._errTimer = setInterval(() => this._checkStreamError(), 2000);
      }
    }

    _stopTimers() {
      this._clearStaggerTimer();
      if (this._snapTimer) {
        clearInterval(this._snapTimer);
        this._snapTimer = null;
      }
      if (this._errTimer) {
        clearInterval(this._errTimer);
        this._errTimer = null;
      }
    }

    _clearStaggerTimer() {
      if (this._staggerTimer) {
        clearTimeout(this._staggerTimer);
        this._staggerTimer = null;
      }
    }

    _clearStreamEl() {
      if (this._streamEl && this._streamEl.parentNode) {
        this._streamEl.parentNode.removeChild(this._streamEl);
      }
      this._streamEl = null;
    }

    _clearImgEl() {
      if (this._imgEl && this._imgEl.parentNode) {
        this._imgEl.parentNode.removeChild(this._imgEl);
      }
      this._imgEl = null;
    }

    _checkStreamError() {
      if (!this._hass || !this._streamEl || this._streamEl.parentNode !== this._stage) return;
      const errTxt = findStreamErrorText(this._streamEl);
      if (!errTxt) return;
      // Never auto-retry Nest WebRTC errors (auto-retrying triggers Google Nest 429 rate limits)
      this._clearStreamEl();
      const isRateLimit = /429|RESOURCE_EXHAUSTED|rate.?limit/i.test(errTxt);
      this._streamError = isRateLimit
        ? 'Google Nest API rate limit (429). Wait ~60 seconds, then tap Retry.'
        : (errTxt.replace(/^Failed to start (the )?WebRTC stream:\s*/i, '').slice(0, 150) || 'Stream error from Nest.');
      this._sync();
    }

    _updateSnapshotSrc() {
      if (!this._imgEl || !this._hass || !this.entityId) return;
      const st = this._hass.states[this.entityId];
      const pic = (st && st.attributes && st.attributes.entity_picture)
        ? st.attributes.entity_picture
        : `/api/camera_proxy/${encodeURIComponent(this.entityId)}`;
      const sep = pic.includes('?') ? '&' : '?';
      this._imgEl.src = `${pic}${sep}_ts=${this._snapTick}`;
    }

    /** Mount or update the persistent `<ha-camera-stream>` node in place to prevent WebRTC flicker. */
    _mountStreamNow() {
      const id = this.entityId;
      if (!this._hass || !id) return;
      const meta = getMeta(id, this._hass);
      const online = isOnline(this._hass, id);
      if (!online || this.paused || this._mode !== 'live' || this._streamError) return;
      if (!customElements.get('ha-camera-stream')) return;
      const st = this._hass.states[id];
      if (!st) return;

      this._overlay.className = 'hcv-overlay';
      this._clearImgEl();
      if (!this._streamEl) {
        const s = document.createElement('ha-camera-stream');
        s.muted = this._muted;
        s.controls = this._controls;
        s.allowExoPlayer = true;
        s.hass = this._hass;
        s.stateObj = st;
        this._stage.insertBefore(s, this._stage.firstChild);
        this._streamEl = s;
      } else {
        this._streamEl.muted = this._muted;
        this._streamEl.controls = this._controls;
        this._streamEl.hass = this._hass;
        this._streamEl.stateObj = st;
      }
      this._emitStatus(meta);
    }

    _emitStatus() {
      const status = this.getStatus();
      const sig = `${status.entityId}|${status.online}|${status.paused}|${status.error}|${status.badgeKind}|${status.badgeText}|${status.hasStream}`;
      if (sig === this._lastStatusSig) return;
      this._lastStatusSig = sig;
      this.dispatchEvent(new CustomEvent('hub-camera-state', { detail: status, bubbles: true, composed: true }));
    }

    /**
     * Reconcile stage content in priority order:
     *   1. Offline / battery standby / Nest stream error overlay (stream torn down)
     *   2. Live WebRTC `<ha-camera-stream>` (with optional handshake stagger delay)
     *   3. Periodic `<img>` snapshot fallback
     */
    _sync() {
      const id = this.entityId;
      if (!id || !this._stage) return;
      if (this._borrowedOut) {
        this._emitStatus();
        return;
      }

      const meta = getMeta(id, this._hass);
      const online = isOnline(this._hass, id);
      const isPaused = this.paused;
      const batteryStandby = Boolean((meta.batteryPowered || meta.onDemand) && isPaused);
      const wantLive = online && !isPaused && !this._streamError && this._mode === 'live';

      if (!online || batteryStandby || this._streamError) {
        this._clearStaggerTimer();
        this._clearStreamEl();
        this._clearImgEl();
        this._overlay.className = 'hcv-overlay show';
        this._offActions.innerHTML = '';

        const latest = getLatestEvent(this._hass, meta);
        if (this._streamError) {
          this._offIcon.textContent = '⚠️';
          this._offTitle.textContent = 'Nest Stream Error';
          this._offSub.textContent = this._streamError;
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'hcv-btn';
          retryBtn.textContent = '↻ Retry Stream';
          retryBtn.addEventListener('click', (e) => { e.stopPropagation(); this.reconnect(); });
          this._offActions.appendChild(retryBtn);
        } else if (meta.batteryPowered || meta.onDemand) {
          this._offIcon.textContent = '🔋';
          this._offTitle.textContent = 'Needs Charging · On-Demand Stream';
          this._offSub.textContent = latest
            ? `Battery doorbell paused to save power · Last ${latest.label.toLowerCase()} ${formatRelativeTime(latest.iso)}.`
            : 'Battery doorbell paused · Tap Connect Live once charged.';
          if (online) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hcv-btn';
            btn.textContent = '▶ Connect Live';
            btn.addEventListener('click', (e) => { e.stopPropagation(); this.reconnect(); });
            this._offActions.appendChild(btn);
          }
        } else {
          this._offIcon.textContent = '📷';
          this._offTitle.textContent = 'Camera Offline';
          this._offSub.textContent = 'Camera is currently unavailable in Home Assistant.';
        }
      } else if (wantLive && customElements.get('ha-camera-stream')) {
        if (this._streamEl) {
          this._overlay.className = 'hcv-overlay';
          this._streamEl.muted = this._muted;
          this._streamEl.controls = this._controls;
          if (this._hass) {
            this._streamEl.hass = this._hass;
            const st = this._hass.states[id];
            if (st) this._streamEl.stateObj = st;
          }
        } else if (this._staggerMs > 0 && !this._staggerTimer) {
          this._overlay.className = 'hcv-overlay show';
          this._offIcon.textContent = meta.icon || '📷';
          this._offTitle.textContent = 'Connecting Live Feed…';
          this._offSub.textContent = 'Staggering WebRTC handshake for stability.';
          this._offActions.innerHTML = '';
          this._staggerTimer = setTimeout(() => {
            this._staggerTimer = null;
            if (this.isConnected) this._mountStreamNow();
          }, this._staggerMs);
        } else if (!this._staggerTimer) {
          this._mountStreamNow();
        }
      } else {
        this._clearStaggerTimer();
        this._clearStreamEl();
        this._overlay.className = 'hcv-overlay';
        if (!this._imgEl) {
          const img = document.createElement('img');
          img.className = 'hcv-snap-img';
          img.alt = meta.name || 'Camera';
          this._stage.insertBefore(img, this._stage.firstChild);
          this._imgEl = img;
          this._updateSnapshotSrc();
        } else if (!isPaused) {
          this._updateSnapshotSrc();
        }
      }

      const status = this.getStatus();
      if (this._showHud) {
        this._badge.style.display = 'inline-flex';
        this._badge.className = `hcv-hud-badge ${status.badgeKind === 'live' ? '' : status.badgeKind}`;
        this._badge.textContent = status.badgeText;
      } else {
        this._badge.style.display = 'none';
      }
      this._emitStatus();
    }
  }

  // === Custom Element Registration & Global API ===

  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-camera-view', HubCameraViewElement, HUB_CAMERA_VER, (el) => {
      if (typeof el._sync === 'function') el._sync();
    });
  } else {
    // Fallback prototype hot-patch when loaded before HubCore in already-open tabs
    const Existing = customElements.get('hub-camera-view');
    if (!Existing) {
      customElements.define('hub-camera-view', HubCameraViewElement);
    } else {
      for (const prop of Object.getOwnPropertyNames(HubCameraViewElement.prototype)) {
        if (prop === 'constructor') continue;
        const desc = Object.getOwnPropertyDescriptor(HubCameraViewElement.prototype, prop);
        if (desc) {
          try { Object.defineProperty(Existing.prototype, prop, desc); } catch (_) {}
        }
      }
    }
  }

  window.HubCamera = {
    version: HUB_CAMERA_VER,
    ZONES,
    CAMERAS,
    getMeta,
    getAllCameras,
    isOnline,
    getLatestEvent,
    formatRelativeTime,
    ensureStreamElement,
  };
})();
