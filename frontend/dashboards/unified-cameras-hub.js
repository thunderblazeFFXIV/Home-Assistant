/**
 * Unified Cameras & Security Hub Dashboard (custom:unified-cameras-hub) — v15
 * Home Hub — Multi-Camera NVR Grid, Live Nest WebRTC, Clips & Activity Feed
 *
 * Views & Controls:
 *   - Zone-filtered NVR Grid and single-camera Focus layout, Live vs Eco (snapshot)
 *     mode, recent motion/chime activity strip, and nearby smart-lock/light chips
 *   - Fullscreen Theater modal (`cam-theater` portal) with Live, Nest Clips, and
 *     7-day Activity History tabs
 *
 * Integrations & Reliability:
 *   - Uses persistent `<hub-camera-view>` cards (backed by `<ha-camera-stream>`)
 *     and borrows live stream elements into the Theater modal to avoid reconnect
 *     flicker and extra Nest SDM API calls
 *   - Battery doorbell defaults to on-demand standby; initial live WebRTC mounts
 *     are staggered (1.8s) to guard against Nest 429 rate-limit bursts
 *   - Core modules: HubCardBase, HubCamera, HubModal, HubCore
 */

class UnifiedCamerasHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle, Stream Readiness & Snapshot Polling ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._camerasHubVersion = 15;
    this._initialized = false;

    this._zone = 'all';        // 'all' | 'outside' | 'first_floor' | 'second_floor' | 'basement'
    this._layout = 'grid';     // 'grid' | 'focus'
    this._streamMode = 'live'; // 'live' | 'snapshot'
    this._pausedCams = new Set(['camera.front_door_doorbell']); // Battery doorbell starts on-demand so it doesn't error/drain battery
    this._modalCamId = null;
    this._modalMuted = true;
    this._modalTab = 'live';   // 'live' | 'clips' | 'activity'
    this._modalClips = [];
    this._modalClipsLoading = false;
    this._modalActivity = [];
    this._modalActivityLoading = false;
    this._modalActiveClip = null; // { title, url, mimeType, media_content_id }
    this._modalClipLoading = false;
    this._nestMediaRoot = null;
    this._streamElReady = Boolean(customElements.get('ha-camera-stream'));
    this._cardNodes = new Map();
    this._modalStreamEl = null;
    this._modalCamViewEl = null;
    this._lastSig = '';
    this._snapTick = 0;
    this._snapTimer = null;

    // Restore zone filter, grid/focus layout, and live/snapshot preference.
    try {
      const savedZone = window.sessionStorage.getItem('hub_cams_zone');
      if (savedZone) this._zone = savedZone;
      const savedLayout = window.sessionStorage.getItem('hub_cams_layout');
      if (savedLayout && ['grid', 'focus'].includes(savedLayout)) this._layout = savedLayout;
      const savedMode = window.sessionStorage.getItem('hub_cams_stream_mode');
      if (savedMode && ['live', 'snapshot'].includes(savedMode)) this._streamMode = savedMode;
    } catch (_) {}

    this._initModel();
  }

  _initModel() {
    this._zones = (window.HubCamera && window.HubCamera.ZONES) ? window.HubCamera.ZONES : [];
    this._cameras = (window.HubCamera && window.HubCamera.CAMERAS) ? window.HubCamera.CAMERAS : [];
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._installPullToRefreshBlocker();
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    void this._ensureCameraStreamElement().catch(() => {});
    this._ensureSnapTimer();
    if (this._hass) {
      this._lastSig = '';
      this._updateUI();
    }
  }

  disconnectedCallback() {
    if (this._snapTimer) {
      clearInterval(this._snapTimer);
      this._snapTimer = null;
    }
    this._teardownAllStreams();
    if (window.HubModal) {
      window.HubModal.closePortal('cam-theater', true);
    }
  }

  async _ensureCameraStreamElement() {
    if (window.HubCamera && typeof window.HubCamera.ensureStreamElement === 'function') {
      const ready = await window.HubCamera.ensureStreamElement();
      if (ready) {
        this._streamElReady = true;
        this._syncAllCameraCards();
        if (this._modalCamId) this._syncModalStream();
      }
    }
  }

  // Periodically refresh relative event timestamps without rebuilding video nodes.
  _ensureSnapTimer() {
    if (this._snapTimer) return;
    this._snapTimer = setInterval(() => {
      if (!this._hass) return;
      this._snapTick++;
      this._renderActivityStrip();
      this._syncCardFootersAndSnapshots();
    }, 15000);
  }

  _reconnectCamera(camId) {
    this._pausedCams.delete(camId);
    const node = this._cardNodes.get(camId);
    if (node && node.viewEl && typeof node.viewEl.reconnect === 'function') {
      node.viewEl.reconnect();
    }
    this._lastSig = '';
    this._updateUI();
  }

  _teardownAllStreams() {
    for (const node of this._cardNodes.values()) {
      if (node.viewEl && typeof node.viewEl.teardown === 'function') {
        node.viewEl.teardown();
      }
    }
    if (this._modalStreamEl && this._modalStreamEl.parentNode) {
      this._modalStreamEl.parentNode.removeChild(this._modalStreamEl);
    }
    this._modalStreamEl = null;
    if (this._modalCamViewEl && typeof this._modalCamViewEl.teardown === 'function') {
      this._modalCamViewEl.teardown();
    }
    this._modalCamViewEl = null;
  }

  // Propagate `hass` directly into persistent camera views and any open Theater
  // stream, and only re-render UI chrome when watched camera/lock states change.
  set hass(hass) {
    this._hass = hass;
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    for (const [, node] of this._cardNodes.entries()) {
      if (node.viewEl) {
        node.viewEl.hass = hass;
      }
    }
    if (this._modalStreamEl && this._modalCamId) {
      const mst = hass.states[this._modalCamId];
      this._modalStreamEl.hass = hass;
      if (mst) this._modalStreamEl.stateObj = mst;
    }
    if (this._modalCamViewEl) {
      this._modalCamViewEl.hass = hass;
    }

    const sig = this._computeSig(hass);
    if (sig !== this._lastSig) {
      this._lastSig = sig;
      this._updateUI();
    }
  }

  // === State Helpers, Change Signature & Device Controls ===

  _getState(entityId) {
    if (!this._hass || !entityId) return null;
    return this._hass.states[entityId] || null;
  }

  _escHtml(str) {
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

  _getAllCameras() {
    if (window.HubCamera && typeof window.HubCamera.getAllCameras === 'function') {
      return window.HubCamera.getAllCameras(this._hass);
    }
    const known = new Set(this._cameras.map((c) => c.id));
    const list = this._cameras.filter((c) => this._getState(c.id) !== null || c.batteryPowered);
    if (this._hass && this._hass.states) {
      for (const id of Object.keys(this._hass.states)) {
        if (id.startsWith('camera.') && !known.has(id)) {
          const st = this._hass.states[id];
          list.push({
            id,
            name: (st.attributes && st.attributes.friendly_name) || id.replace(/^camera\./, '').replace(/_/g, ' '),
            zone: 'outside',
            zoneLabel: 'Camera',
            icon: '📷',
            controls: [],
          });
        }
      }
    }
    return list;
  }

  _isCameraOnline(cam) {
    if (window.HubCamera && typeof window.HubCamera.isOnline === 'function') {
      return window.HubCamera.isOnline(this._hass, cam.id);
    }
    const st = this._getState(cam.id);
    if (!st) return false;
    const s = String(st.state || '').toLowerCase();
    return s !== 'unavailable' && s !== 'unknown' && s !== 'off';
  }

  // Build a compact signature over UI filters, camera entities, motion/chime
  // events, and nearby lock/light controls to ignore unrelated HA state ticks.
  _computeSig(hass) {
    const parts = [
      this._zone,
      this._layout,
      this._streamMode,
      Array.from(this._pausedCams).sort((a, b) => a.localeCompare(b)).join(','),
      this._modalCamId || '',
      this._modalMuted ? '1' : '0',
    ];
    const checkIds = new Set(['lock.aqara_smart_lock_u100', 'sensor.aqara_smart_lock_u100_battery', 'lock.aqara_smart_lock_u400', 'sensor.aqara_smart_lock_u400_battery']);
    for (const c of this._cameras) {
      checkIds.add(c.id);
      if (c.motionEvent) checkIds.add(c.motionEvent);
      if (c.chimeEvent) checkIds.add(c.chimeEvent);
      (c.controls || []).forEach((ctrl) => checkIds.add(ctrl.id));
    }
    for (const id of checkIds) {
      const st = hass.states[id];
      if (!st) { parts.push(`${id}:-`); continue; }
      const et = st.attributes && st.attributes.event_type ? st.attributes.event_type : '';
      parts.push(`${id}:${st.state}:${et}`);
    }
    return parts.join('|');
  }

  _formatRelativeTime(isoStr) {
    if (window.HubCamera && typeof window.HubCamera.formatRelativeTime === 'function') {
      return window.HubCamera.formatRelativeTime(isoStr);
    }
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

  _getLatestCameraEvent(cam) {
    if (window.HubCamera && typeof window.HubCamera.getLatestEvent === 'function') {
      return window.HubCamera.getLatestEvent(this._hass, cam);
    }
    const candidates = [];
    for (const [eid, fallbackLabel] of [[cam.chimeEvent, 'Chime'], [cam.motionEvent, 'Motion']]) {
      if (!eid) continue;
      const st = this._getState(eid);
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

  _openMoreInfo(entityId) {
    try {
      this.dispatchEvent(new CustomEvent('hass-more-info', {
        bubbles: true,
        composed: true,
        detail: { entityId },
      }));
    } catch (_) {}
  }

  _toggleControl(ctrl) {
    if (!this._hass || !ctrl) return;
    const st = this._getState(ctrl.id);
    if (!st) return;
    if (ctrl.type === 'light') {
      this._hass.callService('light', st.state === 'on' ? 'turn_off' : 'turn_on', { entity_id: ctrl.id });
    } else if (ctrl.type === 'lock') {
      this._hass.callService('lock', st.state === 'locked' ? 'unlock' : 'lock', { entity_id: ctrl.id });
    }
  }

  // === View Filters, Stream Borrowing & Theater Modal State ===

  _setZone(z) {
    if (this._zone === z) return;
    this._zone = z;
    try { window.sessionStorage.setItem('hub_cams_zone', z); } catch (_) {}
    this._lastSig = '';
    this._updateUI();
  }

  _setLayout(l) {
    if (this._layout === l) return;
    this._layout = l;
    try { window.sessionStorage.setItem('hub_cams_layout', l); } catch (_) {}
    this._lastSig = '';
    this._updateUI();
  }

  _setStreamMode(m) {
    if (this._streamMode === m) return;
    this._streamMode = m;
    try { window.sessionStorage.setItem('hub_cams_stream_mode', m); } catch (_) {}
    this._lastSig = '';
    this._updateUI();
  }

  _togglePauseCam(camId) {
    if (this._pausedCams.has(camId)) this._pausedCams.delete(camId);
    else this._pausedCams.add(camId);
    this._lastSig = '';
    this._updateUI();
  }

  // Return a borrowed `<ha-camera-stream>` back to its originating grid card on
  // modal close or clip switch so the live WebRTC session stays uninterrupted.
  _returnBorrowedModalStream() {
    if (this._modalBorrowedFrom && this._modalStreamEl) {
      const origNode = this._cardNodes.get(this._modalBorrowedFrom);
      if (origNode && origNode.viewEl && typeof origNode.viewEl.attachStreamEl === 'function') {
        origNode.viewEl.attachStreamEl(this._modalStreamEl);
      } else if (this._modalStreamEl.parentNode) {
        this._modalStreamEl.parentNode.removeChild(this._modalStreamEl);
      }
      this._modalStreamEl = null;
      this._modalBorrowedFrom = null;
    } else if (this._modalStreamEl && this._modalStreamEl.parentNode) {
      this._modalStreamEl.parentNode.removeChild(this._modalStreamEl);
      this._modalStreamEl = null;
    }
    if (this._modalCamViewEl && typeof this._modalCamViewEl.teardown === 'function') {
      this._modalCamViewEl.teardown();
    }
    this._modalCamViewEl = null;
  }

  _openModal(camId, initialTab = 'live') {
    this._returnBorrowedModalStream();
    this._modalCamId = camId;
    this._modalMuted = true;
    this._modalTab = initialTab;
    this._modalActiveClip = null;
    this._modalClips = [];
    this._modalActivity = [];
    this._renderModal();
    void this._loadModalHistory(camId, false).catch(() => {});
  }

  _onTheaterModalClose() {
    this._returnBorrowedModalStream();
    this._modalCamId = null;
    this._modalActiveClip = null;
  }

  _closeModal() {
    this._onTheaterModalClose();
    if (window.HubModal) window.HubModal.closePortal('cam-theater', true);
  }

  // === Skeleton Layout & Theater Modal Styles ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          min-height: 100vh;
          box-sizing: border-box;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif;
          color: #f8fafc;
          background: radial-gradient(circle at 18% 0%, #151f38 0%, #090d16 58%, #05080f 100%);
          -webkit-tap-highlight-color: transparent;
        }
        * { box-sizing: border-box; }

        .cams-shell {
          max-width: 1360px;
          margin: 0 auto;
          padding: 14px 14px calc(28px + env(safe-area-inset-bottom, 0px));
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        /* Header Card */
        .cams-header {
          background: linear-gradient(145deg, rgba(15, 23, 42, 0.88), rgba(15, 23, 42, 0.72));
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 22px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          backdrop-filter: blur(14px);
          box-shadow: 0 10px 30px rgba(2, 6, 23, 0.4);
        }
        .hdr-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .hdr-title-group {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .hdr-title {
          font-size: 20px;
          font-weight: 900;
          letter-spacing: -0.02em;
          color: #f8fafc;
        }
        .status-pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 4px 10px;
          border-radius: 999px;
          font-size: 11.5px;
          font-weight: 800;
          border: 1px solid rgba(148, 163, 184, 0.24);
          background: rgba(255, 255, 255, 0.06);
          color: #e2e8f0;
          cursor: default;
        }
        .status-pill.ok {
          background: rgba(16, 185, 129, 0.16);
          border-color: rgba(52, 211, 153, 0.42);
          color: #a7f3d0;
        }
        .status-pill.warn {
          background: rgba(245, 158, 11, 0.16);
          border-color: rgba(251, 191, 36, 0.45);
          color: #fde68a;
        }
        .status-pill.clickable { cursor: pointer; }
        .status-pill.clickable:active { transform: scale(0.96); }
        .pulse-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #34d399;
          box-shadow: 0 0 8px #34d399;
        }
        .hdr-controls {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .seg-group {
          display: inline-flex;
          background: rgba(2, 6, 23, 0.48);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 12px;
          padding: 3px;
          gap: 2px;
        }
        .seg-btn {
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 12px;
          font-weight: 800;
          padding: 5px 10px;
          border-radius: 9px;
          cursor: pointer;
          white-space: nowrap;
        }
        .seg-btn.active {
          background: rgba(56, 189, 248, 0.24);
          color: #e0f2fe;
        }
        .zone-row {
          display: flex;
          align-items: center;
          gap: 6px;
          overflow-x: auto;
          scrollbar-width: none;
        }
        .zone-row::-webkit-scrollbar { display: none; }
        .zone-pill {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          border: 1px solid rgba(148, 163, 184, 0.2);
          background: rgba(255, 255, 255, 0.045);
          color: #cbd5e1;
          font-size: 12px;
          font-weight: 700;
          padding: 5px 11px;
          border-radius: 999px;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .zone-pill.active {
          background: rgba(56, 189, 248, 0.2);
          border-color: rgba(56, 189, 248, 0.5);
          color: #f0f9ff;
        }

        /* Recent Activity Strip */
        .activity-strip {
          display: flex;
          align-items: center;
          gap: 8px;
          overflow-x: auto;
          scrollbar-width: none;
          padding: 2px 0;
        }
        .activity-strip::-webkit-scrollbar { display: none; }
        .act-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 6px 11px;
          border-radius: 12px;
          background: rgba(15, 23, 42, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.18);
          color: #e2e8f0;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .act-chip:hover { border-color: rgba(56, 189, 248, 0.42); }
        .act-time { color: #94a3b8; font-weight: 600; }

        /* Camera Grid */
        .cams-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 14px;
        }
        .cams-grid.focus {
          grid-template-columns: 1fr;
          max-width: 960px;
          margin: 0 auto;
          width: 100%;
        }

        .cam-card {
          background: linear-gradient(160deg, rgba(15, 23, 42, 0.88), rgba(15, 23, 42, 0.72));
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 22px;
          overflow: hidden;
          display: flex;
          flex-direction: column;
          box-shadow: 0 12px 32px rgba(2, 6, 23, 0.42);
          transition: border-color 0.16s ease, transform 0.16s ease;
        }
        .cam-card:hover {
          border-color: rgba(148, 163, 184, 0.36);
        }
        .cam-card.is-offline {
          border-color: rgba(245, 158, 11, 0.32);
        }

        .cam-viewport {
          position: relative;
          width: 100%;
          aspect-ratio: 16 / 9;
          background: #020617;
          overflow: hidden;
          cursor: pointer;
        }
        .cam-viewport ha-camera-stream {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          display: block;
          --video-max-height: 100%;
        }
        .cam-snap-img {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }

        /* HUD Overlays */
        .hud-top {
          position: absolute;
          top: 10px;
          left: 10px;
          right: 10px;
          z-index: 4;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          pointer-events: none;
        }
        .hud-left, .hud-right {
          display: flex;
          align-items: center;
          gap: 6px;
          pointer-events: auto;
        }
        .live-badge {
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
        }
        .live-badge.snap {
          border-color: rgba(56, 189, 248, 0.45);
          color: #bae6fd;
        }
        .live-badge.paused {
          border-color: rgba(148, 163, 184, 0.4);
          color: #cbd5e1;
        }
        .live-badge.offline {
          border-color: rgba(251, 191, 36, 0.55);
          color: #fde68a;
        }
        .zone-tag {
          padding: 4px 8px;
          border-radius: 999px;
          font-size: 10.5px;
          font-weight: 800;
          background: rgba(2, 6, 23, 0.68);
          border: 1px solid rgba(148, 163, 184, 0.28);
          color: #e2e8f0;
          backdrop-filter: blur(8px);
        }
        .hud-btn {
          border: 1px solid rgba(148, 163, 184, 0.3);
          background: rgba(2, 6, 23, 0.72);
          color: #f8fafc;
          border-radius: 10px;
          padding: 5px 8px;
          font-size: 12px;
          font-weight: 800;
          cursor: pointer;
          backdrop-filter: blur(8px);
        }
        .hud-btn:hover { background: rgba(15, 23, 42, 0.9); border-color: rgba(56, 189, 248, 0.5); }
        .hud-btn:active { transform: scale(0.94); }

        /* Offline / Needs Charging Overlay */
        .offline-overlay {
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
        .offline-overlay.show { display: flex; }
        .off-icon {
          font-size: 32px;
          line-height: 1;
        }
        .off-title {
          font-size: 15px;
          font-weight: 900;
          color: #fde68a;
        }
        .off-sub {
          font-size: 12.5px;
          color: #94a3b8;
          max-width: 280px;
          line-height: 1.4;
        }

        /* Card Footer */
        .cam-footer {
          padding: 12px 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .cam-meta {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
        }
        .cam-name {
          font-size: 15px;
          font-weight: 900;
          color: #f8fafc;
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .cam-ev-sub {
          font-size: 12px;
          color: #94a3b8;
          font-weight: 600;
        }
        .cam-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .ctrl-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          border: 1px solid rgba(148, 163, 184, 0.24);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          font-size: 11.5px;
          font-weight: 800;
          padding: 6px 10px;
          border-radius: 11px;
          cursor: pointer;
          transition: background 0.14s ease, border-color 0.14s ease;
        }
        .ctrl-chip:active { transform: scale(0.95); }
        .ctrl-chip.lit {
          background: rgba(245, 158, 11, 0.22);
          border-color: rgba(251, 191, 36, 0.55);
          color: #fef3c7;
        }
        .ctrl-chip.locked {
          background: rgba(16, 185, 129, 0.18);
          border-color: rgba(52, 211, 153, 0.48);
          color: #a7f3d0;
        }
        .ctrl-chip.unlocked {
          background: rgba(239, 68, 68, 0.22);
          border-color: rgba(248, 113, 113, 0.55);
          color: #fecaca;
        }

        @media (max-width: 780px) {
          .cams-grid { grid-template-columns: 1fr; gap: 12px; }
          .cams-shell { padding: 10px 10px calc(24px + env(safe-area-inset-bottom, 0px)); }
          .cams-header { padding: 12px; border-radius: 18px; }
          .hdr-title { font-size: 18px; }
          .cam-card { border-radius: 18px; }
        }
      </style>

      <div class="cams-shell">
        <div class="cams-header" id="camsHeader"></div>
        <div class="activity-strip" id="activityStrip"></div>
        <div class="cams-grid" id="camsGrid"></div>
      </div>
    `;
  }

  _getTheaterModalCss() {
    return `
      .theater-tabs-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 14px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        background: rgba(15, 23, 42, 0.55);
        flex-shrink: 0;
        flex-wrap: wrap;
      }
      .seg-group {
        display: inline-flex;
        background: rgba(2, 6, 23, 0.48);
        border: 1px solid rgba(148, 163, 184, 0.2);
        border-radius: 12px;
        padding: 3px;
        gap: 2px;
      }
      .seg-btn {
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 12px;
        font-weight: 800;
        padding: 5px 10px;
        border-radius: 9px;
        cursor: pointer;
        white-space: nowrap;
      }
      .seg-btn.active {
        background: rgba(56, 189, 248, 0.24);
        color: #e0f2fe;
      }
      .hud-btn {
        border: 1px solid rgba(148, 163, 184, 0.3);
        background: rgba(2, 6, 23, 0.72);
        color: #f8fafc;
        border-radius: 10px;
        padding: 5px 8px;
        font-size: 12px;
        font-weight: 800;
        cursor: pointer;
        backdrop-filter: blur(8px);
      }
      .hud-btn:hover { background: rgba(15, 23, 42, 0.9); border-color: rgba(56, 189, 248, 0.5); }
      .modal-scroll {
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
      }
      .modal-stage {
        position: relative;
        width: 100%;
        aspect-ratio: 16 / 9;
        max-height: 52vh;
        background: #020617;
        flex-shrink: 0;
      }
      .modal-stage hub-camera-view,
      .modal-stage ha-camera-stream,
      .modal-stage video,
      .modal-stage img.modal-clip-media,
      .modal-stage img.cam-snap-img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        display: block;
        object-fit: contain;
        background: #020617;
      }
      .offline-overlay {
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
      .offline-overlay.show { display: flex; }
      .off-icon { font-size: 32px; line-height: 1; }
      .off-title { font-size: 15px; font-weight: 900; color: #fde68a; }
      .off-sub { font-size: 12.5px; color: #94a3b8; max-width: 280px; line-height: 1.4; }
      .clip-stage-bar {
        position: absolute;
        top: 10px;
        left: 10px;
        right: 10px;
        z-index: 6;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        pointer-events: none;
      }
      .clip-stage-bar > * { pointer-events: auto; }
      .clip-stage-lbl {
        background: rgba(2, 6, 23, 0.82);
        border: 1px solid rgba(56, 189, 248, 0.45);
        color: #e0f2fe;
        padding: 5px 10px;
        border-radius: 999px;
        font-size: 11.5px;
        font-weight: 800;
        backdrop-filter: blur(8px);
        max-width: 70%;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .modal-history {
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        border-top: 1px solid rgba(148, 163, 184, 0.14);
        background: rgba(2, 6, 23, 0.35);
      }
      .hist-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .hist-title { font-size: 12.5px; font-weight: 800; color: #cbd5e1; text-transform: uppercase; letter-spacing: 0.05em; }
      .clips-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(155px, 1fr)); gap: 9px; }
      .clip-card {
        position: relative; border: 1px solid rgba(148, 163, 184, 0.2);
        background: rgba(15, 23, 42, 0.85); border-radius: 12px; overflow: hidden;
        cursor: pointer; padding: 0; text-align: left; color: inherit;
        display: flex; flex-direction: column; transition: border-color 0.14s ease, transform 0.12s ease;
      }
      .clip-card:hover { border-color: rgba(56, 189, 248, 0.55); }
      .clip-card:active { transform: scale(0.97); }
      .clip-card.active { border-color: #38bdf8; box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.5); }
      .clip-thumb-wrap {
        position: relative; width: 100%; aspect-ratio: 16 / 9; background: #020617;
        display: flex; align-items: center; justify-content: center; color: #64748b; font-size: 20px;
      }
      .clip-thumb-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .clip-play-badge {
        position: absolute; right: 6px; bottom: 6px; background: rgba(2, 6, 23, 0.78);
        border: 1px solid rgba(255, 255, 255, 0.25); color: #f8fafc;
        font-size: 10px; font-weight: 800; padding: 2px 6px; border-radius: 6px;
      }
      .clip-meta { padding: 7px 8px; display: flex; flex-direction: column; gap: 2px; }
      .clip-kind { font-size: 11.5px; font-weight: 800; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .clip-when { font-size: 10.5px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .act-timeline { display: flex; flex-direction: column; gap: 6px; }
      .act-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 8px 11px; border-radius: 11px; background: rgba(255, 255, 255, 0.045);
        border: 1px solid rgba(148, 163, 184, 0.14); font-size: 12.5px;
      }
      .act-row-left { display: flex; align-items: center; gap: 8px; font-weight: 800; color: #f8fafc; }
      .act-row-right { font-size: 11.5px; color: #94a3b8; font-weight: 600; text-align: right; }
      .hist-empty { font-size: 12.5px; color: #94a3b8; padding: 10px 2px; }
      .modal-foot {
        padding: 11px 14px; display: flex; align-items: center; justify-content: space-between;
        gap: 10px; flex-wrap: wrap; border-top: 1px solid rgba(148, 163, 184, 0.14); flex-shrink: 0;
      }
      .cam-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .ctrl-chip {
        display: inline-flex; align-items: center; gap: 5px;
        border: 1px solid rgba(148, 163, 184, 0.24); background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1; font-size: 11.5px; font-weight: 800;
        padding: 6px 10px; border-radius: 11px; cursor: pointer;
      }
      .ctrl-chip.lit { background: rgba(245, 158, 11, 0.22); border-color: rgba(251, 191, 36, 0.55); color: #fef3c7; }
      .ctrl-chip.locked { background: rgba(16, 185, 129, 0.18); border-color: rgba(52, 211, 153, 0.48); color: #a7f3d0; }
      .ctrl-chip.unlocked { background: rgba(239, 68, 68, 0.22); border-color: rgba(248, 113, 113, 0.55); color: #fecaca; }
      @media (max-width: 780px) {
        .clips-grid { grid-template-columns: repeat(2, 1fr); gap: 7px; }
      }
    `;
  }

  // === Header, Activity Strip & Persistent Camera Grid ===

  _updateUI() {
    if (!this._hass || !this._initialized) return;
    this._renderHeader();
    this._renderActivityStrip();
    this._syncAllCameraCards();
    if (this._modalCamId) this._renderModalFooter();
  }

  _renderHeader() {
    const hdr = this.shadowRoot && this.shadowRoot.getElementById('camsHeader');
    if (!hdr) return;
    const allCams = this._getAllCameras();
    const onlineCams = allCams.filter((c) => this._isCameraOnline(c));
    const offlineCams = allCams.filter((c) => !this._isCameraOnline(c));

    const frontLockSt = this._getState('lock.aqara_smart_lock_u400');
    const frontLockLocked = frontLockSt && frontLockSt.state === 'locked';
    const frontLockBatt = this._getState('sensor.aqara_smart_lock_u400_battery');
    const frontLockBattTxt = frontLockBatt && !Number.isNaN(Number(frontLockBatt.state)) ? ` · ${Math.round(Number(frontLockBatt.state))}%` : '';

    const lockSt = this._getState('lock.aqara_smart_lock_u100');
    const lockLocked = lockSt && lockSt.state === 'locked';
    const lockBatt = this._getState('sensor.aqara_smart_lock_u100_battery');
    const lockBattTxt = lockBatt && !Number.isNaN(Number(lockBatt.state)) ? ` · ${Math.round(Number(lockBatt.state))}%` : '';

    const offlineNotice = offlineCams.length
      ? offlineCams.map((c) => c.batteryPowered ? `🔋 ${c.name} · Needs Charging` : `⚠️ ${c.name} Offline`).join(' · ')
      : (this._pausedCams.has('camera.front_door_doorbell') ? '🔋 Front Doorbell · On-Demand (Needs Charge)' : '');

    const zonePills = this._zones.map((z) => {
      const cnt = z.id === 'all' ? allCams.length : allCams.filter((c) => c.zone === z.id).length;
      if (z.id !== 'all' && cnt === 0) return '';
      return `<button class="zone-pill ${this._zone === z.id ? 'active' : ''}" data-zone="${z.id}">${z.icon} ${z.label} (${cnt})</button>`;
    }).join('');

    const prevZoneLeft = hdr.querySelector('.zone-row')?.scrollLeft || 0;
    hdr.innerHTML = `
      <div class="hdr-top">
        <div class="hdr-title-group">
          <div class="hdr-title">📷 Cameras</div>
          <span class="status-pill ok"><span class="pulse-dot"></span>${onlineCams.length}/${allCams.length} Online</span>
          ${offlineNotice ? `<span class="status-pill warn">${this._escHtml(offlineNotice)}</span>` : ''}
          ${frontLockSt && frontLockSt.state !== 'unavailable' ? `
            <button class="status-pill clickable ${frontLockLocked ? 'ok' : 'warn'}" id="hdrFrontLockBtn">
              ${frontLockLocked ? '🔒 Front Locked' : '🔓 Front Unlocked'}${frontLockBattTxt}
            </button>
          ` : ''}
          ${lockSt && lockSt.state !== 'unavailable' ? `
            <button class="status-pill clickable ${lockLocked ? 'ok' : 'warn'}" id="hdrLockBtn">
              ${lockLocked ? '🔒 Garage Locked' : '🔓 Garage Unlocked'}${lockBattTxt}
            </button>
          ` : ''}
        </div>
        <div class="hdr-controls">
          <div class="seg-group">
            <button class="seg-btn ${this._streamMode === 'live' ? 'active' : ''}" data-stream="live">● Live</button>
            <button class="seg-btn ${this._streamMode === 'snapshot' ? 'active' : ''}" data-stream="snapshot">🖼 Eco</button>
          </div>
          <div class="seg-group">
            <button class="seg-btn ${this._layout === 'grid' ? 'active' : ''}" data-layout="grid">⊞ Grid</button>
            <button class="seg-btn ${this._layout === 'focus' ? 'active' : ''}" data-layout="focus">▢ Focus</button>
          </div>
        </div>
      </div>
      <div class="zone-row">${zonePills}</div>
    `;
    const nextZoneRow = hdr.querySelector('.zone-row');
    if (nextZoneRow && prevZoneLeft) nextZoneRow.scrollLeft = prevZoneLeft;

    hdr.querySelectorAll('[data-zone]').forEach((b) => {
      b.addEventListener('click', () => this._setZone(b.getAttribute('data-zone')));
    });
    hdr.querySelectorAll('[data-layout]').forEach((b) => {
      b.addEventListener('click', () => this._setLayout(b.getAttribute('data-layout')));
    });
    hdr.querySelectorAll('[data-stream]').forEach((b) => {
      b.addEventListener('click', () => this._setStreamMode(b.getAttribute('data-stream')));
    });
    const frontLockBtn = hdr.querySelector('#hdrFrontLockBtn');
    if (frontLockBtn) {
      frontLockBtn.addEventListener('click', () => this._toggleControl({ type: 'lock', id: 'lock.aqara_smart_lock_u400' }));
    }
    const lockBtn = hdr.querySelector('#hdrLockBtn');
    if (lockBtn) {
      lockBtn.addEventListener('click', () => this._toggleControl({ type: 'lock', id: 'lock.aqara_smart_lock_u100' }));
    }
  }

  _renderActivityStrip() {
    const strip = this.shadowRoot && this.shadowRoot.getElementById('activityStrip');
    if (!strip) return;
    const allCams = this._getAllCameras();
    const events = [];
    for (const c of allCams) {
      const latest = this._getLatestCameraEvent(c);
      if (latest) events.push({ cam: c, latest });
    }
    events.sort((a, b) => b.latest.ts - a.latest.ts);
    if (!events.length) {
      strip.style.display = 'none';
      return;
    }
    strip.style.display = 'flex';
    const prevActLeft = strip.scrollLeft || 0;
    strip.innerHTML = events.map(({ cam, latest }) => `
      <button class="act-chip" data-act-cam="${this._escHtml(cam.id)}">
        <span>${cam.icon}</span>
        <span>${this._escHtml(cam.name)}</span>
        <span style="color:#7dd3fc;">${this._escHtml(latest.label)}</span>
        <span class="act-time">${this._escHtml(this._formatRelativeTime(latest.iso))}</span>
      </button>
    `).join('');
    if (prevActLeft) strip.scrollLeft = prevActLeft;
    strip.querySelectorAll('[data-act-cam]').forEach((btn) => {
      btn.addEventListener('click', () => this._openModal(btn.getAttribute('data-act-cam')));
    });
  }

  // Reconcile visible camera cards in-place (preserving live stream DOM nodes),
  // tear down hidden zones, and stagger initial live mounts by 1.8s (Nest 429 guard).
  _syncAllCameraCards() {
    const grid = this.shadowRoot && this.shadowRoot.getElementById('camsGrid');
    if (!grid) return;
    grid.className = `cams-grid ${this._layout === 'focus' ? 'focus' : ''}`;

    const allCams = this._getAllCameras();
    const visibleCams = this._zone === 'all' ? allCams : allCams.filter((c) => c.zone === this._zone);
    const visibleIds = new Set(visibleCams.map((c) => c.id));

    // Hide/detach streams for filtered-out cameras so WebRTC doesn't stay active in background
    for (const [cid, node] of this._cardNodes.entries()) {
      if (!visibleIds.has(cid)) {
        if (node.cardEl.parentNode === grid) grid.removeChild(node.cardEl);
        if (node.viewEl && typeof node.viewEl.teardown === 'function' && this._modalBorrowedFrom !== cid) {
          node.viewEl.teardown();
        }
      }
    }

    let liveMountIdx = 0;
    for (const cam of visibleCams) {
      let node = this._cardNodes.get(cam.id);
      if (!node) {
        node = this._createCameraCardNode(cam);
        this._cardNodes.set(cam.id, node);
      }
      if (node.cardEl.parentNode !== grid) {
        grid.appendChild(node.cardEl);
      }
      const needsStagger = this._isCameraOnline(cam)
        && !this._pausedCams.has(cam.id)
        && this._streamMode === 'live'
        && node.viewEl && !node.viewEl.hasStream;
      const staggerMs = needsStagger ? (liveMountIdx++ * 1800) : 0;
      this._updateCameraCardNode(cam, node, staggerMs);
    }
  }

  // Build a persistent camera card backed by `<hub-camera-view>` and wire HUD
  // buttons plus `hub-camera-state` pause/standby/error badge synchronization.
  _createCameraCardNode(cam) {
    const cardEl = document.createElement('div');
    cardEl.className = 'cam-card';
    cardEl.innerHTML = `
      <div class="cam-viewport">
        <hub-camera-view class="cam-view-el"></hub-camera-view>
        <div class="hud-top">
          <div class="hud-left">
            <span class="live-badge">● LIVE</span>
            <span class="zone-tag">${this._escHtml(cam.zoneLabel)}</span>
          </div>
          <div class="hud-right">
            <button class="hud-btn btn-reconnect" title="Reconnect stream">↻</button>
            <button class="hud-btn btn-pause" title="Pause / Resume stream">⏸</button>
            <button class="hud-btn btn-clips" title="Event clips & info">🎞️</button>
            <button class="hud-btn btn-expand" title="Expand fullscreen">⤢</button>
          </div>
        </div>
      </div>
      <div class="cam-footer">
        <div class="cam-meta">
          <div class="cam-name"><span>${cam.icon}</span><span>${this._escHtml(cam.name)}</span></div>
          <div class="cam-ev-sub">Standby</div>
        </div>
        <div class="cam-actions"></div>
      </div>
    `;

    const viewportEl = cardEl.querySelector('.cam-viewport');
    const viewEl = cardEl.querySelector('.cam-view-el');
    const statusBadgeEl = cardEl.querySelector('.live-badge');
    const eventBadgeEl = cardEl.querySelector('.cam-ev-sub');
    const actionsEl = cardEl.querySelector('.cam-actions');
    const reconnectBtn = cardEl.querySelector('.btn-reconnect');
    const pauseBtn = cardEl.querySelector('.btn-pause');
    const clipsBtn = cardEl.querySelector('.btn-clips');
    const expandBtn = cardEl.querySelector('.btn-expand');

    viewEl.style.position = 'absolute';
    viewEl.style.inset = '0';
    viewEl.style.width = '100%';
    viewEl.style.height = '100%';
    viewEl.controls = false;
    viewEl.muted = true;
    viewEl.entityId = cam.id;
    viewEl.paused = this._pausedCams.has(cam.id);

    const node = {
      cardEl,
      viewportEl,
      viewEl,
      statusBadgeEl,
      eventBadgeEl,
      actionsEl,
      reconnectBtn,
      pauseBtn,
    };

    viewEl.addEventListener('hub-camera-state', (ev) => {
      const stInfo = ev.detail || {};
      if (stInfo.paused === false && this._pausedCams.has(cam.id)) {
        this._pausedCams.delete(cam.id);
      } else if (stInfo.paused === true && !this._pausedCams.has(cam.id)) {
        this._pausedCams.add(cam.id);
      }
      this._syncCardStatusFromView(cam, node, stInfo);
    });

    viewportEl.addEventListener('click', (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      if (e.target.closest('.hud-right') || path.some((n) => n && n.classList && n.classList.contains('hcv-btn'))) return;
      this._openModal(cam.id);
    });
    reconnectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._reconnectCamera(cam.id);
    });
    pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._togglePauseCam(cam.id);
    });
    clipsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openModal(cam.id, 'clips');
    });
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openModal(cam.id);
    });

    return node;
  }

  _syncCardStatusFromView(cam, node, stInfo) {
    if (!stInfo) return;
    const isErrOrOff = !stInfo.online || stInfo.batteryStandby || Boolean(stInfo.error);
    node.cardEl.className = `cam-card ${isErrOrOff ? 'is-offline' : ''}`;
    node.pauseBtn.style.display = stInfo.online ? '' : 'none';
    node.reconnectBtn.style.display = stInfo.online ? '' : 'none';
    node.pauseBtn.textContent = stInfo.paused ? '▶' : '⏸';
    node.statusBadgeEl.className = `live-badge ${stInfo.badgeKind === 'live' ? '' : stInfo.badgeKind}`;
    node.statusBadgeEl.textContent = stInfo.badgeText;
  }

  _updateCameraCardNode(cam, node, staggerMs = 0) {
    const paused = this._pausedCams.has(cam.id);
    const online = this._isCameraOnline(cam);
    if (node.viewEl) {
      node.viewEl.staggerMs = staggerMs;
      node.viewEl.mode = this._streamMode;
      node.viewEl.paused = paused;
      node.viewEl.hass = this._hass;
      if (typeof node.viewEl.getStatus === 'function') {
        this._syncCardStatusFromView(cam, node, node.viewEl.getStatus());
      }
    }

    const latest = this._getLatestCameraEvent(cam);
    if (latest) {
      node.eventBadgeEl.textContent = `${latest.label} · ${this._formatRelativeTime(latest.iso)}`;
    } else {
      node.eventBadgeEl.textContent = online ? 'No recent motion' : (cam.batteryPowered ? 'Needs charging' : 'Offline');
    }

    const ctrls = (cam.controls || []).filter((ctrl) => this._getState(ctrl.id) !== null);
    node.actionsEl.innerHTML = '';
    for (const ctrl of ctrls) {
      const cst = this._getState(ctrl.id);
      const btn = document.createElement('button');
      if (ctrl.type === 'light') {
        const isOn = cst.state === 'on';
        btn.className = `ctrl-chip ${isOn ? 'lit' : ''}`;
        btn.textContent = `${ctrl.icon} ${ctrl.label}${isOn ? ' · On' : ''}`;
      } else if (ctrl.type === 'lock') {
        const locked = cst.state === 'locked';
        btn.className = `ctrl-chip ${locked ? 'locked' : 'unlocked'}`;
        btn.textContent = `${locked ? '🔒' : '🔓'} ${ctrl.label}`;
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._toggleControl(ctrl);
      });
      node.actionsEl.appendChild(btn);
    }
  }

  _syncCardFootersAndSnapshots() {
    for (const cam of this._getAllCameras()) {
      const node = this._cardNodes.get(cam.id);
      if (!node || !node.cardEl.parentNode) continue;
      const latest = this._getLatestCameraEvent(cam);
      if (latest) {
        node.eventBadgeEl.textContent = `${latest.label} · ${this._formatRelativeTime(latest.iso)}`;
      }
    }
  }

  // === Nest Media Clips & 7-Day Event History ===

  _getModalBody() {
    const portal = window.HubModal && window.HubModal.getPortal('cam-theater');
    return portal ? portal.bodyEl : null;
  }

  _syncModalTabsUI() {
    const body = this._getModalBody();
    if (!body) return;
    body.querySelectorAll('#modalTabs [data-mtab]').forEach((btn) => {
      const t = btn.getAttribute('data-mtab');
      btn.className = `seg-btn ${this._modalTab === t ? 'active' : ''}`;
      if (t === 'clips') {
        btn.textContent = `🎞️ Clips${this._modalClips.length ? ` (${this._modalClips.length})` : ''}`;
      } else if (t === 'activity') {
        btn.textContent = `🕒 History${this._modalActivity.length ? ` (${this._modalActivity.length})` : ''}`;
      }
    });
  }

  // Fuzzy-match a camera to its `media-source://nest` folder since Nest titles
  // may differ from entity IDs or include `: Recent Events`.
  _matchNestMediaChild(cam, children) {
    if (!Array.isArray(children) || !children.length) return null;
    const st = this._getState(cam.id);
    const fn = st && st.attributes && st.attributes.friendly_name ? String(st.attributes.friendly_name) : '';
    const norm = (s) => String(s || '').toLowerCase().replace(/:\s*recent events$/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const targets = [norm(fn), norm(cam.name), norm(cam.id.replace(/^camera\./, ''))].filter(Boolean);
    for (const ch of children) {
      const ct = norm(ch.title);
      if (!ct) continue;
      if (targets.some((t) => ct === t || ct.includes(t) || t.includes(ct))) {
        return ch;
      }
    }
    return null;
  }

  // Sign relative HA media URLs (5-minute TTL) so `<img>`/`<video>` tags load
  // cleanly inside Shadow DOM and mobile webviews without cookie reliance.
  async _signMediaPath(rawPath) {
    if (!rawPath || !this._hass) return rawPath || '';
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://') || rawPath.includes('authSig=')) {
      return rawPath;
    }
    try {
      const res = await this._hass.callWS({ type: 'auth/sign_path', path: rawPath, expires: 300 });
      if (res && res.path) return res.path;
    } catch (_) {}
    return rawPath;
  }

  // Fetch Nest clips and 7-day motion/chime history in parallel, discarding
  // stale responses if the user switched to another camera mid-flight.
  async _loadModalHistory(camId, force = false) {
    if (!this._hass || this._modalCamId !== camId) return;
    const cam = this._getAllCameras().find((c) => c.id === camId);
    if (!cam) return;

    this._modalClipsLoading = true;
    this._modalActivityLoading = true;
    this._renderModalHistory();

    // 1. Fetch Nest recorded event clips from media-source://nest
    const clipsTask = (async () => {
      try {
        if (!this._nestMediaRoot || force) {
          this._nestMediaRoot = await this._hass.callWS({
            type: 'media_source/browse_media',
            media_content_id: 'media-source://nest',
          });
        }
        const rootKids = this._nestMediaRoot && Array.isArray(this._nestMediaRoot.children)
          ? this._nestMediaRoot.children
          : [];
        const folder = this._matchNestMediaChild(cam, rootKids);
        if (!folder) {
          this._modalClips = [];
          return;
        }
        const sub = await this._hass.callWS({
          type: 'media_source/browse_media',
          media_content_id: folder.media_content_id,
        });
        const items = sub && Array.isArray(sub.children) ? sub.children.slice(0, 24) : [];
        const signed = await Promise.all(items.map(async (it) => {
          const thumb = it.thumbnail ? await this._signMediaPath(it.thumbnail) : '';
          const rawTitle = String(it.title || 'Event');
          const parts = rawTitle.split('@');
          const kind = parts[0].trim();
          const whenRaw = parts.length > 1 ? parts.slice(1).join('@').trim() : '';
          let whenFmt = whenRaw;
          if (whenRaw) {
            const parsed = new Date(whenRaw.replace(' ', 'T'));
            if (!Number.isNaN(parsed.getTime())) {
              whenFmt = parsed.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
            }
          }
          return {
            title: rawTitle,
            kind,
            when: whenFmt,
            media_content_id: it.media_content_id,
            media_content_type: it.media_content_type || '',
            thumbnail: thumb,
          };
        }));
        if (this._modalCamId === camId) {
          this._modalClips = signed;
        }
      } catch (_) {
        if (this._modalCamId === camId) this._modalClips = [];
      } finally {
        if (this._modalCamId === camId) {
          this._modalClipsLoading = false;
          this._syncModalTabsUI();
          this._renderModalHistory();
        }
      }
    })();

    // 2. Fetch 7-day motion/chime event history via history/history_during_period
    const activityTask = (async () => {
      try {
        const eids = [cam.chimeEvent, cam.motionEvent].filter((id) => id && this._getState(id));
        if (!eids.length) {
          this._modalActivity = [];
          return;
        }
        const end = new Date();
        const start = new Date(end.getTime() - 7 * 86400000);
        const res = await this._hass.callWS({
          type: 'history/history_during_period',
          start_time: start.toISOString(),
          end_time: end.toISOString(),
          entity_ids: eids,
          minimal_response: false,
          no_attributes: false,
          significant_changes_only: false,
        });
        const rows = [];
        const seen = new Set();
        for (const eid of eids) {
          const arr = res && Array.isArray(res[eid]) ? res[eid] : [];
          const isChime = eid === cam.chimeEvent;
          for (const rec of arr) {
            const sVal = rec.s || rec.state;
            if (!sVal || sVal === 'unknown' || sVal === 'unavailable') continue;
            const dt = new Date(sVal);
            if (Number.isNaN(dt.getTime())) continue;
            const attrs = rec.a || rec.attributes || {};
            const rawType = attrs.event_type || (isChime ? 'chime' : 'motion');
            const label = String(rawType).replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
            const key = `${eid}|${dt.getTime()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push({
              ts: dt.getTime(),
              iso: dt.toISOString(),
              label,
              icon: isChime ? '🔔' : (label.toLowerCase().includes('person') ? '🚶' : '👁️'),
            });
          }
        }
        rows.sort((a, b) => b.ts - a.ts);
        if (this._modalCamId === camId) {
          this._modalActivity = rows.slice(0, 40);
        }
      } catch (_) {
        if (this._modalCamId === camId) this._modalActivity = [];
      } finally {
        if (this._modalCamId === camId) {
          this._modalActivityLoading = false;
          this._syncModalTabsUI();
          this._renderModalHistory();
        }
      }
    })();

    await Promise.all([clipsTask, activityTask]);
  }

  // Render the clip thumbnail immediately, then resolve and sign the playable
  // media URL via `media_source/resolve_media`.
  async _playModalClip(clip) {
    if (!this._hass || !clip || !this._modalCamId) return;
    this._modalClipLoading = true;
    this._modalActiveClip = {
      title: clip.title,
      kind: clip.kind,
      when: clip.when,
      media_content_id: clip.media_content_id,
      url: clip.thumbnail || '',
      mimeType: clip.media_content_type && clip.media_content_type.startsWith('video') ? 'video/mp4' : 'image/jpeg',
    };
    this._syncModalStream();
    this._renderModalHistory();

    try {
      const resolved = await this._hass.callWS({
        type: 'media_source/resolve_media',
        media_content_id: clip.media_content_id,
      });
      if (resolved && resolved.url && this._modalActiveClip && this._modalActiveClip.media_content_id === clip.media_content_id) {
        const signedUrl = await this._signMediaPath(resolved.url);
        this._modalActiveClip = {
          ...this._modalActiveClip,
          url: signedUrl,
          mimeType: resolved.mime_type || this._modalActiveClip.mimeType,
        };
      }
    } catch (_) {
      // keep thumbnail fallback if resolve_media fails
    } finally {
      this._modalClipLoading = false;
      this._syncModalStream();
    }
  }

  // === Theater Modal Rendering & Stream Hand-Off ===

  _renderModal() {
    if (!window.HubModal || !this._modalCamId) return;
    const cam = this._getAllCameras().find((c) => c.id === this._modalCamId);
    if (!cam) return;

    const portal = window.HubModal.getPortal('cam-theater', {
      title: `${cam.icon} ${cam.name} · ${cam.zoneLabel}`,
      maxWidth: '1040px',
      flush: true,
      extraCss: this._getTheaterModalCss(),
      onClose: () => this._onTheaterModalClose(),
    });
    portal.open();

    const body = portal.bodyEl;
    if (!body.querySelector('#modalStage') || body.getAttribute('data-cam-id') !== cam.id) {
      body.setAttribute('data-cam-id', cam.id);
      body.innerHTML = `
        <div class="theater-tabs-bar">
          <div class="seg-group" id="modalTabs">
            <button class="seg-btn active" data-mtab="live">● Live</button>
            <button class="seg-btn" data-mtab="clips">🎞️ Clips</button>
            <button class="seg-btn" data-mtab="activity">🕒 History</button>
          </div>
        </div>
        <div class="modal-scroll">
          <div class="modal-stage" id="modalStage"></div>
          <div class="modal-history" id="modalHistory"></div>
        </div>
        <div class="modal-foot" id="modalFoot"></div>
      `;
      body.querySelectorAll('#modalTabs [data-mtab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tab = btn.getAttribute('data-mtab');
          if (this._modalTab === tab && !this._modalActiveClip) return;
          this._modalTab = tab;
          if (tab === 'live') {
            this._modalActiveClip = null;
            this._syncModalStream();
          }
          this._syncModalTabsUI();
          this._renderModalHistory();
        });
      });
    }

    this._syncModalTabsUI();
    this._syncModalStream();
    this._renderModalHistory();
    this._renderModalFooter();
  }

  // Mount clip media, borrow the grid card's active `<ha-camera-stream>` (0 new
  // Nest API calls), or create a fallback `<hub-camera-view>` on the modal stage.
  _syncModalStream() {
    const body = this._getModalBody();
    const stage = body && body.querySelector('#modalStage');
    if (!stage || !this._modalCamId) return;
    const cam = this._getAllCameras().find((c) => c.id === this._modalCamId);
    const st = this._getState(this._modalCamId);

    // If a recorded history clip is selected, park any borrowed live stream back on its card (zero API calls!)
    if (this._modalActiveClip) {
      this._returnBorrowedModalStream();
      const ac = this._modalActiveClip;
      const isVideo = String(ac.mimeType || '').startsWith('video/');
      const mediaHtml = this._modalClipLoading && !ac.url
        ? `<div class="offline-overlay show"><div class="off-title">Loading Clip…</div></div>`
        : (isVideo
          ? `<video src="${this._escHtml(ac.url)}" controls autoplay playsinline></video>`
          : `<img class="modal-clip-media" src="${this._escHtml(ac.url)}" alt="${this._escHtml(ac.title)}" />`);

      stage.innerHTML = `
        ${mediaHtml}
        <div class="clip-stage-bar">
          <span class="clip-stage-lbl">🎞️ ${this._escHtml(ac.kind || ac.title)}${ac.when ? ` · ${this._escHtml(ac.when)}` : ''}</span>
          <button class="hud-btn" id="backToLiveBtn">← Back to Live</button>
        </div>
      `;
      const backBtn = stage.querySelector('#backToLiveBtn');
      if (backBtn) {
        backBtn.addEventListener('click', () => {
          this._modalActiveClip = null;
          this._modalTab = 'live';
          this._syncModalTabsUI();
          this._syncModalStream();
          this._renderModalHistory();
        });
      }
      return;
    }

    // If we already have the borrowed stream or <hub-camera-view> mounted in modalStage, keep it untouched
    if (this._modalStreamEl && this._modalStreamEl.parentNode === stage) {
      this._modalStreamEl.hass = this._hass;
      if (st) this._modalStreamEl.stateObj = st;
      return;
    }
    if (this._modalCamViewEl && this._modalCamViewEl.parentNode === stage) {
      this._modalCamViewEl.hass = this._hass;
      return;
    }

    stage.innerHTML = '';

    // Reuse the card's existing live stream element if already connected (0 Nest API calls!)
    const cardNode = this._cardNodes.get(this._modalCamId);
    if (cardNode && cardNode.viewEl && cardNode.viewEl.hasStream) {
      const borrowed = cardNode.viewEl.detachStreamEl();
      if (borrowed) {
        borrowed.controls = true;
        borrowed.muted = this._modalMuted;
        borrowed.hass = this._hass;
        if (st) borrowed.stateObj = st;
        stage.appendChild(borrowed);
        this._modalStreamEl = borrowed;
        this._modalBorrowedFrom = this._modalCamId;
        return;
      }
    }

    // Otherwise mount <hub-camera-view> inside Theater stage (handles WebRTC, Snapshot, & battery on-demand overlay)
    const camView = document.createElement('hub-camera-view');
    camView.style.setProperty('--hcv-object-fit', 'contain');
    camView.controls = true;
    camView.muted = this._modalMuted;
    camView.mode = 'live';
    camView.entityId = this._modalCamId;
    camView.paused = Boolean(cam && this._pausedCams.has(cam.id));
    camView.hass = this._hass;
    camView.addEventListener('hub-camera-state', (ev) => {
      const info = ev.detail || {};
      if (cam && info.paused === false && this._pausedCams.has(cam.id)) {
        this._pausedCams.delete(cam.id);
        this._syncAllCameraCards();
      }
    });
    stage.appendChild(camView);
    this._modalCamViewEl = camView;
    this._modalBorrowedFrom = null;
  }

  _renderModalHistory() {
    const body = this._getModalBody();
    const panel = body && body.querySelector('#modalHistory');
    if (!panel || !this._modalCamId) return;
    const camId = this._modalCamId;

    const renderClipsBlock = (limit) => {
      if (this._modalClipsLoading) {
        return `<div class="hist-empty">Loading Nest event clips…</div>`;
      }
      if (!this._modalClips.length) {
        return `<div class="hist-empty">No recent Nest event clips stored for this camera.</div>`;
      }
      const list = limit ? this._modalClips.slice(0, limit) : this._modalClips;
      return `
        <div class="clips-grid">
          ${list.map((c, idx) => {
            const isAct = this._modalActiveClip && this._modalActiveClip.media_content_id === c.media_content_id;
            const isVid = String(c.media_content_type || '').startsWith('video');
            return `
              <button class="clip-card ${isAct ? 'active' : ''}" data-clip-idx="${idx}">
                <div class="clip-thumb-wrap">
                  ${c.thumbnail ? `<img src="${this._escHtml(c.thumbnail)}" alt="${this._escHtml(c.title)}" loading="lazy" />` : '🎞️'}
                  <span class="clip-play-badge">${isVid ? '▶ Clip' : '🖼 Event'}</span>
                </div>
                <div class="clip-meta">
                  <span class="clip-kind">${this._escHtml(c.kind || c.title)}</span>
                  <span class="clip-when">${this._escHtml(c.when || '')}</span>
                </div>
              </button>
            `;
          }).join('')}
        </div>
      `;
    };

    const renderActivityBlock = (limit) => {
      if (this._modalActivityLoading) {
        return `<div class="hist-empty">Loading 7-day activity history…</div>`;
      }
      if (!this._modalActivity.length) {
        return `<div class="hist-empty">No motion or chime events recorded in the last 7 days.</div>`;
      }
      const list = limit ? this._modalActivity.slice(0, limit) : this._modalActivity;
      return `
        <div class="act-timeline">
          ${list.map((ev) => {
            const dt = new Date(ev.ts);
            const exact = dt.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
            return `
              <div class="act-row">
                <span class="act-row-left"><span>${ev.icon}</span><span>${this._escHtml(ev.label)}</span></span>
                <span class="act-row-right">${this._escHtml(exact)} · ${this._escHtml(this._formatRelativeTime(ev.iso))}</span>
              </div>
            `;
          }).join('')}
        </div>
      `;
    };

    if (this._modalTab === 'clips') {
      panel.innerHTML = `
        <div class="hist-head">
          <span class="hist-title">🎞️ Recorded Nest Event Clips (${this._modalClips.length})</span>
          <div style="display:flex;gap:6px;">
            <button class="hud-btn" id="histRefreshBtn">↻ Refresh</button>
            <button class="hud-btn" id="histHaMediaBtn">HA Info ↗</button>
          </div>
        </div>
        ${renderClipsBlock(0)}
      `;
    } else if (this._modalTab === 'activity') {
      panel.innerHTML = `
        <div class="hist-head">
          <span class="hist-title">🕒 7-Day Activity Log (${this._modalActivity.length})</span>
          <button class="hud-btn" id="histRefreshBtn">↻ Refresh</button>
        </div>
        ${renderActivityBlock(0)}
      `;
    } else {
      const hasClips = this._modalClips.length > 0;
      panel.innerHTML = `
        <div class="hist-head">
          <span class="hist-title">${hasClips ? `🎞️ Recent Clips (${this._modalClips.length})` : `🕒 Recent Activity (${this._modalActivity.length})`}</span>
          <div style="display:flex;gap:6px;">
            ${hasClips ? `<button class="hud-btn" id="histSeeAllClips">All Clips →</button>` : ''}
            <button class="hud-btn" id="histSeeAllAct">7-Day Log →</button>
            <button class="hud-btn" id="histRefreshBtn">↻</button>
          </div>
        </div>
        ${hasClips ? renderClipsBlock(4) : renderActivityBlock(5)}
      `;
    }

    const refBtn = panel.querySelector('#histRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', () => this._loadModalHistory(camId, true));
    const haBtn = panel.querySelector('#histHaMediaBtn');
    if (haBtn) {
      haBtn.addEventListener('click', () => {
        this._closeModal();
        this._openMoreInfo(camId);
      });
    }
    const allClipsBtn = panel.querySelector('#histSeeAllClips');
    if (allClipsBtn) {
      allClipsBtn.addEventListener('click', () => {
        this._modalTab = 'clips';
        this._syncModalTabsUI();
        this._renderModalHistory();
      });
    }
    const allActBtn = panel.querySelector('#histSeeAllAct');
    if (allActBtn) {
      allActBtn.addEventListener('click', () => {
        this._modalTab = 'activity';
        this._syncModalTabsUI();
        this._renderModalHistory();
      });
    }
    panel.querySelectorAll('[data-clip-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-clip-idx'));
        if (this._modalClips[idx]) void this._playModalClip(this._modalClips[idx]).catch(() => {});
      });
    });
  }

  _renderModalFooter() {
    const body = this._getModalBody();
    const foot = body && body.querySelector('#modalFoot');
    if (!foot || !this._modalCamId) return;
    const cam = this._getAllCameras().find((c) => c.id === this._modalCamId);
    if (!cam) return;

    const latest = this._getLatestCameraEvent(cam);
    foot.innerHTML = `
      <div style="font-size:12.5px;color:#94a3b8;font-weight:700;">
        ${latest ? `Last Activity: <span style="color:#e2e8f0;">${this._escHtml(latest.label)} · ${this._escHtml(this._formatRelativeTime(latest.iso))}</span>` : 'No recent motion recorded'}
      </div>
      <div class="cam-actions" id="modalCtrlWrap"></div>
    `;
    const wrap = foot.querySelector('#modalCtrlWrap');
    for (const ctrl of (cam.controls || [])) {
      const cst = this._getState(ctrl.id);
      if (!cst) continue;
      const btn = document.createElement('button');
      if (ctrl.type === 'light') {
        const isOn = cst.state === 'on';
        btn.className = `ctrl-chip ${isOn ? 'lit' : ''}`;
        btn.textContent = `${ctrl.icon} ${ctrl.label}${isOn ? ' · On' : ''}`;
      } else if (ctrl.type === 'lock') {
        const locked = cst.state === 'locked';
        btn.className = `ctrl-chip ${locked ? 'locked' : 'unlocked'}`;
        btn.textContent = `${locked ? '🔒' : '🔓'} ${ctrl.label}`;
      }
      btn.addEventListener('click', () => this._toggleControl(ctrl));
      wrap.appendChild(btn);
    }
  }
}

// === Custom Element Registration ===

const CAMERAS_HUB_VER = 15;
window.HubCore.registerCard(
  'unified-cameras-hub',
  UnifiedCamerasHub,
  CAMERAS_HUB_VER,
  {
    name: 'Unified Cameras Hub',
    description: 'Modern multi-camera live security dashboard for Home Assistant.',
  },
  (el, ver) => {
    if ((el._camerasHubVersion || 0) < ver) {
      el._camerasHubVersion = ver;
      el._modalTab = 'live';
      el._modalClips = [];
      el._modalActivity = [];
      el._modalActiveClip = null;
      el._modalClipsLoading = false;
      el._modalActivityLoading = false;
      el._modalClipLoading = false;
      el._nestMediaRoot = null;
      el._teardownAllStreams();
      el._cardNodes = new Map();
      el._pausedCams = new Set(['camera.front_door_doorbell']);
      el._initModel();
      el._renderSkeleton();
      el._lastSig = '';
      if (el._hass) el._updateUI();
    }
  }
);
