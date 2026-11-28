/**
 * Home Hub — Interactive Roborock Floorplan Map Component (<hub-roborock-map>) v3
 *
 * Embedded Web Component hosted by UnifiedCleaningHub (also exports coordinate helpers
 * on window.HubRoborockMap). Communicates bidirectionally with the parent dashboard via
 * setState() and composed CustomEvents (`hub-room-toggle`, `hub-zones-change`,
 * `hub-map-toast`, `hub-live-refresh`).
 *
 * UI & State Responsibilities:
 *   - Tight auto-cropped SVG stage locking the live Roborock PNG 1:1 with room polygons,
 *     floating room pills, dock/robot indicators, and draggable/resizable cleaning zones.
 *   - Zero-flicker preloaded live map PNG updates + smooth CSS-interpolated robot puck
 *     with live heading cone, LIVE tracking pill, and 1-tap manual refresh button.
 *   - Clickable Rooms: click anywhere inside a room contour or its label pill to select/order
 *     rooms (1, 2, 3...), synced bidirectionally with UnifiedCleaningHub.
 *   - Selectable Zones: draw directly on the map or tap "+ Add Zone", drag to move, drag
 *     corner handles to resize, show real-world ft dimensions from exact Roborock mm
 *     calibration, delete individual zones, and convert 1:1 to `app_zoned_clean` coordinates.
 *   - Smooth zoom (+ / - / wheel / 2-finger pinch), drag pan, and Reset View camera controls.
 */
(() => {
  const ROBOROCK_MAP_VER = 3;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_ZONES = 5;

  // === Coordinate Calibration & Real-World Dimension Helpers ===

  /** Applies a 2x3 row-major affine matrix [a, b, tx, c, d, ty] to a 2D point. */
  function applyAffine(mat, x, y) {
    if (!Array.isArray(mat) || mat.length < 6) return null;
    return [mat[0] * x + mat[1] * y + mat[2], mat[3] * x + mat[4] * y + mat[5]];
  }

  /**
   * Projects an image-pixel rectangle into Roborock vacuum millimeter bounds [x0, y0, x1, y1].
   * Transforms all 4 corners so axis flips or rotations in the calibration matrix stay accurate.
   */
  function imgRectToVacRect(rect, calibration) {
    const mat = calibration && calibration.img_to_vac;
    if (!mat || mat.length < 6) return null;
    const pts = [
      applyAffine(mat, rect.x0, rect.y0),
      applyAffine(mat, rect.x1, rect.y0),
      applyAffine(mat, rect.x0, rect.y1),
      applyAffine(mat, rect.x1, rect.y1),
    ];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return [
      Math.round(Math.min(...xs)),
      Math.round(Math.min(...ys)),
      Math.round(Math.max(...xs)),
      Math.round(Math.max(...ys)),
    ];
  }

  /** Inverse-projects a Roborock vacuum millimeter rect [x0, y0, x1, y1] back into image-pixel bounds. */
  function vacRectToImgRect(vacRect, calibration) {
    const mat = calibration && calibration.vac_to_img;
    if (!mat || mat.length < 6 || !Array.isArray(vacRect) || vacRect.length < 4) return null;
    const pts = [
      applyAffine(mat, vacRect[0], vacRect[1]),
      applyAffine(mat, vacRect[2], vacRect[1]),
      applyAffine(mat, vacRect[0], vacRect[3]),
      applyAffine(mat, vacRect[2], vacRect[3]),
    ];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return {
      x0: Math.min(...xs),
      y0: Math.min(...ys),
      x1: Math.max(...xs),
      y1: Math.max(...ys),
    };
  }

  /** Formats a zone's pixel span into real-world feet using calibrated mm-per-pixel scale (304.8 mm/ft). */
  function formatZoneDims(rect, calibration) {
    const mmPerPx = Number(calibration && calibration.mm_per_px) || 12.5;
    const wFt = (Math.abs(rect.x1 - rect.x0) * mmPerPx) / 304.8;
    const hFt = (Math.abs(rect.y1 - rect.y0) * mmPerPx) / 304.8;
    return `${wFt.toFixed(1)}×${hFt.toFixed(1)} ft`;
  }

  // === <hub-roborock-map> Custom Element Lifecycle & Public API ===

  class HubRoborockMap extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._ver = ROBOROCK_MAP_VER;
      this._state = {
        robotKey: 'downstairs',
        imageUrl: '',
        imageVersion: '',
        mapData: null,
        mode: 'rooms', // 'full' | 'rooms' | 'zones'
        selectedRooms: [], // ordered array of room IDs
        zones: [], // [{ id, x0, y0, x1, y1, passes, name }] in image px
        activeZoneId: null,
        passes: 1,
        isCleaning: false,
        liveActive: false,
        liveUpdatedAt: 0,
        liveRefreshing: false,
        statusText: '',
        currentRoomText: '',
        sessionText: '',
        hardwareText: '',
        hasWaterIssue: false,
        showExpandBtn: true,
        isFullscreen: false,
      };

      // ViewBox camera state (zoom/pan relative to content_bounds)
      this._baseBounds = [0, 0, 1000, 1000];
      this._zoom = 1;
      this._panX = 0; // SVG units offset from center of baseBounds
      this._panY = 0;
      this._lastRobotKey = '';
      this._lastBoundsSig = '';
      this._loadedImgUrl = '';
      this._pendingImgUrl = '';
      this._vacMarkerPlaced = false;
      this._vacRobotKey = '';

      // Pointer / touch interaction state
      this._drag = null;
      this._pinch = null;
      this._resizeObs = null;
      this._initialized = false;
    }

    connectedCallback() {
      if (!this._initialized) {
        this._renderShell();
        this._initialized = true;
      }
      if (!this._resizeObs && typeof ResizeObserver !== 'undefined') {
        this._resizeObs = new ResizeObserver(() => {
          this._renderOverlay();
        });
        this._resizeObs.observe(this);
      }
      this._syncView();
    }

    disconnectedCallback() {
      if (this._resizeObs) {
        this._resizeObs.disconnect();
        this._resizeObs = null;
      }
      this._endPointer();
    }

    /** Merges parent dashboard state into the map and resets camera pan/zoom on robot switch. */
    setState(patch) {
      const prevRobot = this._state.robotKey;
      Object.assign(this._state, patch || {});
      if (this._state.robotKey !== prevRobot) {
        this._zoom = 1;
        this._panX = 0;
        this._panY = 0;
        this._loadedImgUrl = '';
        this._pendingImgUrl = '';
        this._vacMarkerPlaced = false;
      }
      if (!this._initialized) {
        this._renderShell();
        this._initialized = true;
      }
      this._syncView();
    }

    /** Restores default 1x fit-to-floorplan camera framing. */
    resetView() {
      this._zoom = 1;
      this._panX = 0;
      this._panY = 0;
      this._applyViewBox();
      this._renderOverlay();
    }

    /** Scales camera zoom by `factor` (clamped to 1x–4.2x) and re-clamps pan offsets. */
    zoomBy(factor) {
      const next = Math.max(1, Math.min(4.2, this._zoom * factor));
      if (Math.abs(next - this._zoom) < 0.01) return;
      this._zoom = next;
      if (this._zoom <= 1.01) {
        this._zoom = 1;
        this._panX = 0;
        this._panY = 0;
      } else {
        this._clampPan();
      }
      this._applyViewBox();
      this._renderOverlay();
    }

    /** Drops a staggered ~2m x 1.8m cleaning zone near the current viewport center (up to MAX_ZONES). */
    addDefaultZone() {
      const zones = Array.isArray(this._state.zones) ? this._state.zones.slice() : [];
      if (zones.length >= MAX_ZONES) {
        this._emit('hub-map-toast', { message: `Maximum ${MAX_ZONES} zones at once.` });
        return null;
      }
      const [bx, by, bw, bh] = this._baseBounds;
      const mmPerPx = Number(this._state.mapData?.calibration?.mm_per_px) || 12.5;
      // Default ~2.0m x 1.8m box (or ~24% of floorplan)
      const boxW = Math.min(bw * 0.34, Math.max(bw * 0.16, 2000 / mmPerPx));
      const boxH = Math.min(bh * 0.3, Math.max(bh * 0.16, 1800 / mmPerPx));
      const offset = (zones.length % 4) * (Math.min(bw, bh) * 0.035);
      const cx = bx + bw * 0.5 + this._panX + offset;
      const cy = by + bh * 0.5 + this._panY + offset;
      const id = `zn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const newZone = {
        id,
        name: `Zone ${zones.length + 1}`,
        x0: cx - boxW / 2,
        y0: cy - boxH / 2,
        x1: cx + boxW / 2,
        y1: cy + boxH / 2,
        passes: this._state.passes || 1,
      };
      this._clampZoneRect(newZone);
      zones.push(newZone);
      this._state.zones = zones;
      this._state.activeZoneId = id;
      this._emitZones();
      this._renderOverlay();
      return newZone;
    }

    _emit(name, detail) {
      this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
    }

    _emitZones() {
      this._emit('hub-zones-change', {
        zones: this._state.zones.map((z) => ({ ...z })),
        activeZoneId: this._state.activeZoneId,
      });
    }

    // === Shadow DOM Shell, Camera ViewBox & Coordinate Transforms ===

    /** Builds the persistent Shadow DOM SVG stage, HUD overlays, and static gesture listeners. */
    _renderShell() {
      this.shadowRoot.innerHTML = `
        <style>
          :host {
            display: block;
            width: 100%;
            height: 100%;
            position: relative;
            user-select: none;
            -webkit-user-select: none;
          }
          .stage {
            position: relative;
            width: 100%;
            height: 100%;
            min-height: 320px;
            border-radius: 18px;
            background: radial-gradient(circle at 50% 44%, #182338 0%, #0b101b 70%, #070a12 100%);
            border: 1px solid rgba(255, 255, 255, 0.1);
            overflow: hidden;
            box-sizing: border-box;
            touch-action: pan-y;
          }
          .stage.interactive-lock {
            touch-action: none;
          }
          svg.map-svg {
            width: 100%;
            height: 100%;
            display: block;
            cursor: default;
          }
          .stage.mode-zones svg.map-svg {
            cursor: crosshair;
          }
          .stage.is-zoomed svg.map-svg {
            cursor: grab;
          }
          .stage.is-dragging svg.map-svg {
            cursor: grabbing;
          }

          /* Room polygon styling */
          .room-poly {
            fill: transparent;
            stroke: transparent;
            stroke-linejoin: round;
            vector-effect: non-scaling-stroke;
            cursor: pointer;
            transition: fill 0.16s ease, stroke 0.16s ease, opacity 0.16s ease;
          }
          .room-poly:hover {
            fill: rgba(56, 189, 248, 0.18);
            stroke: rgba(125, 211, 252, 0.72);
            stroke-width: 2px;
          }
          .room-poly.dimmed {
            fill: rgba(6, 10, 18, 0.44);
          }
          .room-poly.dimmed:hover {
            fill: rgba(56, 189, 248, 0.22);
            stroke: rgba(125, 211, 252, 0.8);
            stroke-width: 2px;
          }
          .room-poly.selected {
            fill: rgba(56, 189, 248, 0.28);
            stroke: #38bdf8;
            stroke-width: 3px;
          }
          .stage.mode-zones .room-poly {
            pointer-events: none;
            fill: transparent;
            stroke: transparent;
          }

          /* Room label pill groups */
          .room-label-g {
            cursor: pointer;
            transition: opacity 0.16s ease;
          }
          .stage.mode-zones .room-label-g {
            pointer-events: none;
            opacity: 0.58;
          }
          .room-label-g.dimmed {
            opacity: 0.74;
          }
          .room-label-g:hover .lbl-bg {
            stroke: #7dd3fc;
          }

          /* Selectable zones */
          .zone-rect {
            fill: rgba(56, 189, 248, 0.22);
            stroke: #38bdf8;
            stroke-width: 2.2px;
            stroke-dasharray: 7 4;
            vector-effect: non-scaling-stroke;
            cursor: move;
          }
          .zone-group.active .zone-rect {
            fill: rgba(56, 189, 248, 0.3);
            stroke: #e0f2fe;
            stroke-width: 2.6px;
            stroke-dasharray: none;
          }
          .zone-handle {
            fill: #ffffff;
            stroke: #0284c7;
            stroke-width: 2.5px;
            vector-effect: non-scaling-stroke;
            cursor: nwse-resize;
          }
          .zone-handle[data-corner="ne"],
          .zone-handle[data-corner="sw"] {
            cursor: nesw-resize;
          }
          .zone-del-g {
            cursor: pointer;
          }

          /* Live robot pulse & smooth glide */
          @keyframes vacPulse {
            0%   { opacity: 0.75; transform: scale(1); }
            100% { opacity: 0; transform: scale(2.35); }
          }
          .vac-pulse {
            transform-box: fill-box;
            transform-origin: center;
            animation: vacPulse 1.8s ease-out infinite;
          }
          .vac-marker-g {
            transition: transform 0.9s cubic-bezier(0.22, 1, 0.36, 1);
            will-change: transform;
          }
          .vac-marker-g.instant {
            transition: none !important;
          }
          @keyframes liveDotPulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.35; transform: scale(0.75); }
          }
          .hud-pill.live {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            background: rgba(6, 78, 59, 0.88);
            color: #a7f3d0;
            border-color: rgba(52, 211, 153, 0.6);
          }
          .live-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: #34d399;
            box-shadow: 0 0 8px #34d399;
            animation: liveDotPulse 1.4s ease-in-out infinite;
          }
          @keyframes spinBtn {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
          }
          .tool-btn.spinning {
            color: #38bdf8;
            border-color: rgba(56, 189, 248, 0.75);
            animation: spinBtn 0.85s linear infinite;
          }

          /* Floating HUD overlays */
          .hud-top {
            position: absolute;
            top: 10px;
            left: 10px;
            right: 54px;
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
            pointer-events: none;
            z-index: 4;
          }
          .hud-bottom {
            position: absolute;
            bottom: 10px;
            left: 10px;
            right: 10px;
            display: flex;
            justify-content: space-between;
            align-items: flex-end;
            gap: 6px;
            flex-wrap: wrap;
            pointer-events: none;
            z-index: 4;
          }
          .hud-pill {
            background: rgba(9, 13, 22, 0.84);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            border: 1px solid rgba(255, 255, 255, 0.14);
            border-radius: 99px;
            padding: 4px 10px;
            font-size: 11px;
            font-weight: 700;
            color: #e2e8f0;
            line-height: 1.25;
            white-space: nowrap;
          }
          .hud-pill.status {
            color: #38bdf8;
            border-color: rgba(56, 189, 248, 0.45);
          }
          .hud-pill.warn {
            background: rgba(127, 29, 29, 0.88);
            color: #fecaca;
            border-color: rgba(248, 113, 113, 0.65);
          }
          .hud-pill.hint {
            background: rgba(14, 116, 144, 0.85);
            color: #ecfeff;
            border-color: rgba(103, 232, 249, 0.55);
          }

          /* Right-side floating map zoom & expand controls */
          .map-tools {
            position: absolute;
            top: 10px;
            right: 10px;
            display: flex;
            flex-direction: column;
            gap: 6px;
            z-index: 6;
          }
          .tool-btn {
            width: 34px;
            height: 34px;
            border-radius: 11px;
            border: 1px solid rgba(255, 255, 255, 0.16);
            background: rgba(9, 13, 22, 0.86);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            color: #f8fafc;
            font-size: 15px;
            font-weight: 800;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            padding: 0;
            transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
          }
          .tool-btn:hover {
            border-color: rgba(56, 189, 248, 0.65);
            background: rgba(15, 23, 42, 0.95);
          }
          .tool-btn:active {
            transform: scale(0.92);
          }
          .tool-btn.hidden {
            display: none;
          }

          /* Floating quick +Add Zone button when in Zones mode */
          .zone-fab {
            position: absolute;
            bottom: 44px;
            right: 10px;
            z-index: 6;
            appearance: none;
            border: 1px solid rgba(56, 189, 248, 0.65);
            background: linear-gradient(135deg, rgba(2, 132, 199, 0.94), rgba(37, 99, 235, 0.94));
            color: #ffffff;
            font-size: 11.5px;
            font-weight: 800;
            padding: 7px 12px;
            border-radius: 99px;
            cursor: pointer;
            box-shadow: 0 6px 18px rgba(2, 132, 199, 0.42);
            display: none;
            align-items: center;
            gap: 5px;
            transition: transform 0.12s ease;
          }
          .zone-fab.visible {
            display: inline-flex;
          }
          .zone-fab:active {
            transform: scale(0.94);
          }
        </style>

        <div class="stage" id="stage">
          <svg class="map-svg" id="mapSvg" preserveAspectRatio="xMidYMid meet">
            <image id="mapImg" x="0" y="0" width="1000" height="1000" preserveAspectRatio="none" />
            <g id="roomsLayer"></g>
            <g id="nogoLayer"></g>
            <g id="markersLayer"></g>
            <g id="vacLayer"></g>
            <g id="labelsLayer"></g>
            <g id="zonesLayer"></g>
          </svg>

          <div class="hud-top">
            <span class="hud-pill status" id="pillStatus">● Docked</span>
            <span class="hud-pill live" id="pillLive" style="display:none;"><span class="live-dot"></span><span id="pillLiveTxt">LIVE</span></span>
            <span class="hud-pill" id="pillRoom">📍 Dock</span>
            <span class="hud-pill hint" id="pillHint" style="display:none;"></span>
          </div>

          <div class="map-tools">
            <button class="tool-btn" id="btnZoomIn" title="Zoom In">＋</button>
            <button class="tool-btn" id="btnZoomOut" title="Zoom Out">－</button>
            <button class="tool-btn" id="btnReset" title="Reset View">⌖</button>
            <button class="tool-btn" id="btnLiveRefresh" title="Refresh Live Map">↻</button>
          </div>

          <button class="zone-fab" id="btnAddZoneFab">＋ Add Zone</button>

          <div class="hud-bottom">
            <span class="hud-pill" id="pillSession">0.0 m² · 0 min</span>
            <span class="hud-pill" id="pillHardware">💧 Tanks OK</span>
          </div>
        </div>
      `;

      const sr = this.shadowRoot;
      sr.getElementById('btnZoomIn').addEventListener('click', (e) => {
        e.stopPropagation();
        this.zoomBy(1.35);
      });
      sr.getElementById('btnZoomOut').addEventListener('click', (e) => {
        e.stopPropagation();
        this.zoomBy(1 / 1.35);
      });
      sr.getElementById('btnReset').addEventListener('click', (e) => {
        e.stopPropagation();
        this.resetView();
      });
      sr.getElementById('btnLiveRefresh').addEventListener('click', (e) => {
        e.stopPropagation();
        this._emit('hub-live-refresh', { robotKey: this._state.robotKey });
      });
      sr.getElementById('btnAddZoneFab').addEventListener('click', (e) => {
        e.stopPropagation();
        this.addDefaultZone();
      });

      const svg = sr.getElementById('mapSvg');
      svg.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
      svg.addEventListener('pointerdown', (e) => this._onPointerDown(e));
      svg.addEventListener('pointermove', (e) => this._onPointerMove(e));
      svg.addEventListener('pointerup', (e) => this._onPointerUp(e));
      svg.addEventListener('pointercancel', (e) => this._onPointerUp(e));
      svg.addEventListener('touchstart', (e) => this._onTouchStart(e), { passive: false });
      svg.addEventListener('touchmove', (e) => this._onTouchMove(e), { passive: false });
      svg.addEventListener('touchend', () => { this._pinch = null; }, { passive: true });
    }

    /** Syncs HUD pills, stage interaction classes, base map image/bounds, viewBox, and SVG overlays. */
    _syncView() {
      const sr = this.shadowRoot;
      if (!sr) return;
      const st = this._state;
      const stage = sr.getElementById('stage');
      const img = sr.getElementById('mapImg');

      // Update HUD pills
      sr.getElementById('pillStatus').textContent = st.statusText || '● Docked';
      sr.getElementById('pillRoom').textContent = st.currentRoomText || '📍 Dock';
      sr.getElementById('pillSession').textContent = st.sessionText || '';
      const hw = sr.getElementById('pillHardware');
      hw.textContent = st.hardwareText || '';
      hw.className = `hud-pill ${st.hasWaterIssue ? 'warn' : ''}`;

      const pillLive = sr.getElementById('pillLive');
      const pillLiveTxt = sr.getElementById('pillLiveTxt');
      if (pillLive) {
        if (st.liveActive) {
          pillLive.style.display = 'inline-flex';
          if (pillLiveTxt) {
            const ageSec = st.liveUpdatedAt ? Math.max(0, Math.round(Date.now() / 1000 - st.liveUpdatedAt)) : null;
            pillLiveTxt.textContent = ageSec !== null && ageSec <= 120 ? `LIVE · ${ageSec}s` : 'LIVE';
          }
        } else {
          pillLive.style.display = 'none';
        }
      }
      const btnRefresh = sr.getElementById('btnLiveRefresh');
      if (btnRefresh) {
        btnRefresh.classList.toggle('spinning', !!st.liveRefreshing);
      }

      const hint = sr.getElementById('pillHint');
      if (st.mode === 'zones') {
        hint.style.display = '';
        hint.textContent = st.zones.length
          ? `📐 ${st.zones.length} Zone${st.zones.length > 1 ? 's' : ''} · Drag box or corners`
          : '📐 Drag on map or tap + Add Zone';
      } else if (st.mode === 'rooms' && st.selectedRooms.length > 0) {
        hint.style.display = '';
        hint.textContent = `✓ ${st.selectedRooms.length} Room${st.selectedRooms.length > 1 ? 's' : ''} selected`;
      } else {
        hint.style.display = 'none';
      }

      sr.getElementById('btnAddZoneFab').classList.toggle('visible', st.mode === 'zones');

      stage.classList.toggle('mode-zones', st.mode === 'zones');
      stage.classList.toggle('is-zoomed', this._zoom > 1.05);
      // Lock browser touch scrolling only while zoomed, dragging, or drawing zones so 1x mobile page scroll works
      stage.classList.toggle('interactive-lock', st.mode === 'zones' || this._zoom > 1.05 || !!this._drag);

      // Update base image (zero-flicker preload + cache-busting) and dimensions
      const md = st.mapData;
      const rawUrl = st.imageUrl || (md && (md.live_image_url || md.entity_picture)) || '';
      this._setMapImage(rawUrl, st.imageVersion || '');

      const w = Number(md && md.width) || 1000;
      const h = Number(md && md.height) || 1000;
      img.setAttribute('width', String(w));
      img.setAttribute('height', String(h));

      const cb = Array.isArray(md && md.content_bounds) && md.content_bounds.length === 4
        ? md.content_bounds.map(Number)
        : [0, 0, w, h];
      const bSig = `${st.robotKey}:${cb.join(',')}`;
      if (bSig !== this._lastBoundsSig) {
        this._baseBounds = cb;
        this._lastBoundsSig = bSig;
        if (st.robotKey !== this._lastRobotKey) {
          this._lastRobotKey = st.robotKey;
          this._zoom = 1;
          this._panX = 0;
          this._panY = 0;
        }
      }

      this._applyViewBox();
      this._renderOverlay();
    }

    /** Preloads updated PNG frames offscreen before swapping <image href> so live ticks never flash blank. */
    _setMapImage(rawUrl, imageVersion) {
      const img = this.shadowRoot && this.shadowRoot.getElementById('mapImg');
      if (!img || !rawUrl) return;
      let nextUrl = rawUrl;
      // Append HA image entity timestamp when using /api/image_proxy (its token stays static across refreshes)
      if (!rawUrl.includes('cmd=live_image') && imageVersion) {
        const sep = rawUrl.includes('?') ? '&' : '?';
        nextUrl = `${rawUrl}${sep}_img=${encodeURIComponent(imageVersion)}`;
      }
      if (nextUrl === this._loadedImgUrl || nextUrl === this._pendingImgUrl) return;

      // First paint or robot switch: assign immediately so floorplan renders without extra wait
      if (!this._loadedImgUrl || !img.getAttribute('href')) {
        img.setAttribute('href', nextUrl);
        this._loadedImgUrl = nextUrl;
        this._pendingImgUrl = '';
        return;
      }

      this._pendingImgUrl = nextUrl;
      const targetRobot = this._state.robotKey;
      const preloader = new Image();
      preloader.onload = () => {
        if (this._pendingImgUrl !== nextUrl || this._state.robotKey !== targetRobot) return;
        const curImg = this.shadowRoot && this.shadowRoot.getElementById('mapImg');
        if (curImg) curImg.setAttribute('href', nextUrl);
        this._loadedImgUrl = nextUrl;
        this._pendingImgUrl = '';
      };
      preloader.onerror = () => {
        if (this._pendingImgUrl === nextUrl) this._pendingImgUrl = '';
      };
      preloader.src = nextUrl;
    }

    /** Computes the active SVG viewBox [vx, vy, vw, vh] from base floorplan bounds, zoom, and pan. */
    _getCurrentViewBox() {
      const [bx, by, bw, bh] = this._baseBounds;
      const vw = bw / this._zoom;
      const vh = bh / this._zoom;
      const cx = bx + bw / 2 + this._panX;
      const cy = by + bh / 2 + this._panY;
      return [cx - vw / 2, cy - vh / 2, vw, vh];
    }

    /** Keeps pan offsets within 55% of the off-screen margin so the floorplan cannot be dragged out of view. */
    _clampPan() {
      const [, , bw, bh] = this._baseBounds;
      const maxX = Math.max(0, (bw - bw / this._zoom) * 0.55);
      const maxY = Math.max(0, (bh - bh / this._zoom) * 0.55);
      this._panX = Math.max(-maxX, Math.min(maxX, this._panX));
      this._panY = Math.max(-maxY, Math.min(maxY, this._panY));
    }

    _applyViewBox() {
      const svg = this.shadowRoot && this.shadowRoot.getElementById('mapSvg');
      if (!svg) return;
      const [vx, vy, vw, vh] = this._getCurrentViewBox();
      svg.setAttribute('viewBox', `${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`);
      const stage = this.shadowRoot.getElementById('stage');
      if (stage) {
        stage.classList.toggle('is-zoomed', this._zoom > 1.05);
        stage.classList.toggle('interactive-lock', this._state.mode === 'zones' || this._zoom > 1.05 || !!this._drag);
      }
    }

    /** Returns SVG units per CSS pixel so overlay labels, markers, and handles keep constant visual size across zoom levels. */
    _svgUnitsPerPx() {
      const svg = this.shadowRoot && this.shadowRoot.getElementById('mapSvg');
      if (!svg) return 2.5;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return 2.5;
      const [, , vw, vh] = this._getCurrentViewBox();
      return Math.max(vw / rect.width, vh / rect.height);
    }

    /** Converts viewport pointer coordinates to SVG image-space coordinates via CTM inversion (with bounding-rect fallback). */
    _clientToSvg(clientX, clientY) {
      const svg = this.shadowRoot && this.shadowRoot.getElementById('mapSvg');
      if (!svg) return { x: 0, y: 0 };
      const ctm = svg.getScreenCTM();
      if (ctm) {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        const res = pt.matrixTransform(ctm.inverse());
        return { x: res.x, y: res.y };
      }
      const rect = svg.getBoundingClientRect();
      const [vx, vy, vw, vh] = this._getCurrentViewBox();
      return {
        x: vx + ((clientX - rect.left) / Math.max(1, rect.width)) * vw,
        y: vy + ((clientY - rect.top) / Math.max(1, rect.height)) * vh,
      };
    }

    /** Normalizes inverted corners, enforces minimum draggable zone dimensions, and clamps inside map bounds. */
    _clampZoneRect(z) {
      const w = Number(this._state.mapData?.width) || 1600;
      const h = Number(this._state.mapData?.height) || 1600;
      const minSize = Math.max(24, (this._baseBounds[2] || 800) * 0.055);
      if (z.x0 > z.x1) { const t = z.x0; z.x0 = z.x1; z.x1 = t; }
      if (z.y0 > z.y1) { const t = z.y0; z.y0 = z.y1; z.y1 = t; }
      if (z.x1 - z.x0 < minSize) z.x1 = z.x0 + minSize;
      if (z.y1 - z.y0 < minSize) z.y1 = z.y0 + minSize;
      const spanW = z.x1 - z.x0;
      const spanH = z.y1 - z.y0;
      z.x0 = Math.max(0, Math.min(w - spanW, z.x0));
      z.y0 = Math.max(0, Math.min(h - spanH, z.y0));
      z.x1 = Math.min(w, z.x0 + spanW);
      z.y1 = Math.min(h, z.y0 + spanH);
    }

    // === SVG Overlay Rendering (Rooms, No-Go, Markers, Pills & Zones) ===

    /** Rebuilds all interactive SVG overlay layers scaled to the current viewBox zoom. */
    _renderOverlay() {
      const sr = this.shadowRoot;
      if (!sr) return;
      const md = this._state.mapData;
      const roomsLayer = sr.getElementById('roomsLayer');
      const nogoLayer = sr.getElementById('nogoLayer');
      const markersLayer = sr.getElementById('markersLayer');
      const labelsLayer = sr.getElementById('labelsLayer');
      const zonesLayer = sr.getElementById('zonesLayer');

      roomsLayer.innerHTML = '';
      nogoLayer.innerHTML = '';
      markersLayer.innerHTML = '';
      labelsLayer.innerHTML = '';
      zonesLayer.innerHTML = '';

      const u = this._svgUnitsPerPx();
      const rooms = Array.isArray(md && md.rooms) ? md.rooms : [];
      const selList = Array.isArray(this._state.selectedRooms) ? this._state.selectedRooms : [];
      const hasSel = selList.length > 0 && this._state.mode !== 'zones';

      // 1. Clickable Room Polygons
      for (const rm of rooms) {
        const paths = Array.isArray(rm.paths) ? rm.paths : [];
        if (!paths.length) continue;
        const selIdx = selList.indexOf(rm.id);
        const isSel = selIdx >= 0;
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', paths.join(' '));
        p.setAttribute('fill-rule', 'evenodd');
        p.setAttribute('data-room-id', String(rm.id));
        p.setAttribute('class', `room-poly ${isSel ? 'selected' : (hasSel ? 'dimmed' : '')}`);
        roomsLayer.appendChild(p);
      }

      // 2. No-Go / No-Mopping Areas (subtle red indicator if present)
      for (const area of (md && md.no_go_areas) || []) {
        if (!Array.isArray(area) || area.length < 4) continue;
        const poly = document.createElementNS(SVG_NS, 'polygon');
        poly.setAttribute('points', area.map((pt) => `${pt[0]},${pt[1]}`).join(' '));
        poly.setAttribute('fill', 'rgba(239, 68, 68, 0.16)');
        poly.setAttribute('stroke', 'rgba(248, 113, 113, 0.72)');
        poly.setAttribute('stroke-width', String(1.5 * u));
        poly.setAttribute('pointer-events', 'none');
        nogoLayer.appendChild(poly);
      }

      // 3. Charger & Live Vacuum Markers
      if (md && md.charger && Number.isFinite(md.charger.x)) {
        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('pointer-events', 'none');
        const rDock = 10 * u;
        const c = document.createElementNS(SVG_NS, 'circle');
        c.setAttribute('cx', String(md.charger.x));
        c.setAttribute('cy', String(md.charger.y));
        c.setAttribute('r', String(rDock));
        c.setAttribute('fill', '#10b981');
        c.setAttribute('stroke', '#ffffff');
        c.setAttribute('stroke-width', String(2 * u));
        g.appendChild(c);

        const t = document.createElementNS(SVG_NS, 'text');
        t.setAttribute('x', String(md.charger.x));
        t.setAttribute('y', String(md.charger.y + 3.8 * u));
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('font-size', String(11 * u));
        t.setAttribute('font-weight', '900');
        t.setAttribute('fill', '#ffffff');
        t.textContent = '⚡';
        g.appendChild(t);
        markersLayer.appendChild(g);
      }

      // 3b. Persistent Smooth-Gliding Live Vacuum Marker (CSS-interpolated translate + heading cone)
      this._renderVacuumMarker(md && md.vacuum, u);

      // 4. Floating Labeled Room Pills (Roborock-app style: icon/order badge + room name)
      const isCompact = (this.getBoundingClientRect().width || 400) < 420;
      const fontSize = (isCompact ? 10.5 : 11.5) * u;
      const pillH = (isCompact ? 22 : 24) * u;
      const badgeR = (isCompact ? 8.5 : 9.2) * u;

      for (const rm of rooms) {
        if (!Number.isFinite(rm.label_x) || !Number.isFinite(rm.label_y)) continue;
        const selIdx = selList.indexOf(rm.id);
        const isSel = selIdx >= 0;
        const displayName = String(rm.name || `Room ${rm.id}`);
        const shortName = isCompact && displayName.length > 14
          ? `${displayName.slice(0, 12)}…`
          : displayName;
        const estTextW = shortName.length * fontSize * 0.57;
        const pillW = badgeR * 2 + estTextW + 15 * u;
        const xLeft = rm.label_x - pillW / 2;
        const yTop = rm.label_y - pillH / 2;

        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', `room-label-g ${isSel ? 'selected' : (hasSel ? 'dimmed' : '')}`);
        g.setAttribute('data-room-id', String(rm.id));

        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('class', 'lbl-bg');
        rect.setAttribute('x', String(xLeft));
        rect.setAttribute('y', String(yTop));
        rect.setAttribute('width', String(pillW));
        rect.setAttribute('height', String(pillH));
        rect.setAttribute('rx', String(pillH / 2));
        rect.setAttribute('fill', isSel ? 'rgba(2, 132, 199, 0.94)' : 'rgba(11, 16, 28, 0.86)');
        rect.setAttribute('stroke', isSel ? '#bae6fd' : 'rgba(255, 255, 255, 0.28)');
        rect.setAttribute('stroke-width', String((isSel ? 1.8 : 1.1) * u));
        g.appendChild(rect);

        const dot = document.createElementNS(SVG_NS, 'circle');
        const dotCx = xLeft + badgeR + 3.2 * u;
        dot.setAttribute('cx', String(dotCx));
        dot.setAttribute('cy', String(rm.label_y));
        dot.setAttribute('r', String(badgeR));
        dot.setAttribute('fill', isSel ? '#ffffff' : (rm.color || '#38bdf8'));
        g.appendChild(dot);

        const badgeTxt = document.createElementNS(SVG_NS, 'text');
        badgeTxt.setAttribute('x', String(dotCx));
        badgeTxt.setAttribute('y', String(rm.label_y + (isSel ? 3.8 : 3.5) * u));
        badgeTxt.setAttribute('text-anchor', 'middle');
        badgeTxt.setAttribute('font-size', String((isSel ? 10.5 : 9.5) * u));
        badgeTxt.setAttribute('font-weight', '900');
        badgeTxt.setAttribute('fill', isSel ? '#0369a1' : '#0f172a');
        badgeTxt.textContent = isSel ? String(selIdx + 1) : (rm.icon || '🏠');
        g.appendChild(badgeTxt);

        const nameTxt = document.createElementNS(SVG_NS, 'text');
        nameTxt.setAttribute('x', String(dotCx + badgeR + 5 * u));
        nameTxt.setAttribute('y', String(rm.label_y + 3.8 * u));
        nameTxt.setAttribute('font-size', String(fontSize));
        nameTxt.setAttribute('font-weight', '800');
        nameTxt.setAttribute('fill', '#ffffff');
        nameTxt.textContent = shortName;
        g.appendChild(nameTxt);

        labelsLayer.appendChild(g);
      }

      // 5. Selectable Cleaning Zones
      const zones = Array.isArray(this._state.zones) ? this._state.zones : [];
      if (this._state.mode === 'zones' || zones.length > 0) {
        const handleR = (isCompact ? 9 : 8) * u;
        const delR = (isCompact ? 10.5 : 9.5) * u;
        for (let i = 0; i < zones.length; i++) {
          const z = zones[i];
          const isActive = z.id === this._state.activeZoneId;
          const x0 = Math.min(z.x0, z.x1);
          const y0 = Math.min(z.y0, z.y1);
          const zw = Math.max(4, Math.abs(z.x1 - z.x0));
          const zh = Math.max(4, Math.abs(z.y1 - z.y0));

          const g = document.createElementNS(SVG_NS, 'g');
          g.setAttribute('class', `zone-group ${isActive ? 'active' : ''}`);
          g.setAttribute('data-zone-id', z.id);

          const zr = document.createElementNS(SVG_NS, 'rect');
          zr.setAttribute('class', 'zone-rect');
          zr.setAttribute('x', String(x0));
          zr.setAttribute('y', String(y0));
          zr.setAttribute('width', String(zw));
          zr.setAttribute('height', String(zh));
          zr.setAttribute('rx', String(6 * u));
          zr.setAttribute('data-zone-drag', z.id);
          g.appendChild(zr);

          // Zone label + real-world dimensions badge
          const dims = formatZoneDims(z, md && md.calibration);
          const tagStr = `${z.name || `Zone ${i + 1}`} · ${dims}`;
          const tagFs = 10 * u;
          const tagW = tagStr.length * tagFs * 0.56 + 14 * u;
          const tagH = 19 * u;
          const tagBg = document.createElementNS(SVG_NS, 'rect');
          tagBg.setAttribute('x', String(x0 + 4 * u));
          tagBg.setAttribute('y', String(Math.max(4, y0 - tagH - 4 * u)));
          tagBg.setAttribute('width', String(tagW));
          tagBg.setAttribute('height', String(tagH));
          tagBg.setAttribute('rx', String(7 * u));
          tagBg.setAttribute('fill', isActive ? 'rgba(2, 132, 199, 0.95)' : 'rgba(15, 23, 42, 0.9)');
          tagBg.setAttribute('stroke', 'rgba(186, 230, 253, 0.65)');
          tagBg.setAttribute('stroke-width', String(1 * u));
          tagBg.setAttribute('pointer-events', 'none');
          g.appendChild(tagBg);

          const tagTxt = document.createElementNS(SVG_NS, 'text');
          tagTxt.setAttribute('x', String(x0 + 11 * u));
          tagTxt.setAttribute('y', String(Math.max(4, y0 - tagH - 4 * u) + 13 * u));
          tagTxt.setAttribute('font-size', String(tagFs));
          tagTxt.setAttribute('font-weight', '800');
          tagTxt.setAttribute('fill', '#ffffff');
          tagTxt.setAttribute('pointer-events', 'none');
          tagTxt.textContent = tagStr;
          g.appendChild(tagTxt);

          // Interactive corner handles + delete button (only in Zones mode; NE corner is reserved for Delete)
          if (this._state.mode === 'zones') {
            const corners = [
              ['nw', x0, y0],
              ['sw', x0, y0 + zh],
              ['se', x0 + zw, y0 + zh],
            ];
            for (const [cName, cx, cy] of corners) {
              const hnd = document.createElementNS(SVG_NS, 'circle');
              hnd.setAttribute('class', 'zone-handle');
              hnd.setAttribute('cx', String(cx));
              hnd.setAttribute('cy', String(cy));
              hnd.setAttribute('r', String(handleR));
              hnd.setAttribute('data-zone-resize', z.id);
              hnd.setAttribute('data-corner', cName);
              g.appendChild(hnd);
            }

            // Top-right Delete (X) button
            const delG = document.createElementNS(SVG_NS, 'g');
            delG.setAttribute('class', 'zone-del-g');
            delG.setAttribute('data-zone-delete', z.id);
            const delC = document.createElementNS(SVG_NS, 'circle');
            delC.setAttribute('cx', String(x0 + zw));
            delC.setAttribute('cy', String(y0));
            delC.setAttribute('r', String(delR));
            delC.setAttribute('fill', '#ef4444');
            delC.setAttribute('stroke', '#ffffff');
            delC.setAttribute('stroke-width', String(1.8 * u));
            delG.appendChild(delC);

            const delT = document.createElementNS(SVG_NS, 'text');
            delT.setAttribute('x', String(x0 + zw));
            delT.setAttribute('y', String(y0 + 3.8 * u));
            delT.setAttribute('text-anchor', 'middle');
            delT.setAttribute('font-size', String(11 * u));
            delT.setAttribute('font-weight', '900');
            delT.setAttribute('fill', '#ffffff');
            delT.textContent = '✕';
            delG.appendChild(delT);
            g.appendChild(delG);
          }

          zonesLayer.appendChild(g);
        }
      }
    }

    // === Pointer, Wheel & Two-Finger Pinch Gesture Handling ===

    _onWheel(e) {
      // Prevent parent page scroll while zooming smoothly inside the SVG stage
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      this.zoomBy(factor);
    }

    /** Captures initial 2-finger pinch distance and zoom baseline, cancelling any single-pointer drag. */
    _onTouchStart(e) {
      if (e.touches.length === 2) {
        e.preventDefault();
        this._endPointer();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        this._pinch = {
          dist: Math.hypot(dx, dy) || 1,
          startZoom: this._zoom,
        };
      }
    }

    _onTouchMove(e) {
      if (this._pinch && e.touches.length === 2) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const ratio = (Math.hypot(dx, dy) || 1) / this._pinch.dist;
        const next = Math.max(1, Math.min(4.2, this._pinch.startZoom * ratio));
        this._zoom = next;
        if (this._zoom <= 1.01) {
          this._zoom = 1;
          this._panX = 0;
          this._panY = 0;
        } else {
          this._clampPan();
        }
        this._applyViewBox();
        this._renderOverlay();
      }
    }

    /**
     * Dispatches primary pointer-down interactions in priority order:
     * zone delete -> zone resize handle -> zone body move -> new zone draw -> room tap / map pan.
     */
    _onPointerDown(e) {
      if (this._pinch) return;
      if (e.button !== undefined && e.button !== 0) return;
      const svg = this.shadowRoot.getElementById('mapSvg');
      const target = e.target;

      // 1. Delete zone button
      const delEl = target.closest && target.closest('[data-zone-delete]');
      if (delEl) {
        e.stopPropagation();
        const zid = delEl.getAttribute('data-zone-delete');
        this._state.zones = this._state.zones.filter((z) => z.id !== zid);
        if (this._state.activeZoneId === zid) {
          this._state.activeZoneId = this._state.zones[0]?.id || null;
        }
        this._emitZones();
        this._renderOverlay();
        return;
      }

      // 2. Resize zone handle
      const resizeId = target.getAttribute && target.getAttribute('data-zone-resize');
      if (resizeId && this._state.mode === 'zones') {
        e.stopPropagation();
        e.preventDefault();
        const corner = target.getAttribute('data-corner');
        const zone = this._state.zones.find((z) => z.id === resizeId);
        if (zone) {
          this._state.activeZoneId = resizeId;
          svg.setPointerCapture && svg.setPointerCapture(e.pointerId);
          this._drag = {
            kind: 'zone-resize',
            pointerId: e.pointerId,
            zoneId: resizeId,
            corner,
            orig: { ...zone },
          };
          this.shadowRoot.getElementById('stage').classList.add('is-dragging', 'interactive-lock');
          this._renderOverlay();
        }
        return;
      }

      // 3. Move zone body
      const dragZoneId = target.getAttribute && target.getAttribute('data-zone-drag');
      if (dragZoneId && this._state.mode === 'zones') {
        e.stopPropagation();
        e.preventDefault();
        const zone = this._state.zones.find((z) => z.id === dragZoneId);
        if (zone) {
          this._state.activeZoneId = dragZoneId;
          const pt = this._clientToSvg(e.clientX, e.clientY);
          svg.setPointerCapture && svg.setPointerCapture(e.pointerId);
          this._drag = {
            kind: 'zone-move',
            pointerId: e.pointerId,
            zoneId: dragZoneId,
            startSvg: pt,
            orig: { ...zone },
          };
          this.shadowRoot.getElementById('stage').classList.add('is-dragging', 'interactive-lock');
          this._renderOverlay();
        }
        return;
      }

      // 4. Click/drag in Zones mode on empty map -> draw new zone
      if (this._state.mode === 'zones') {
        e.stopPropagation();
        const pt = this._clientToSvg(e.clientX, e.clientY);
        if (this._state.zones.length >= MAX_ZONES) {
          this._emit('hub-map-toast', { message: `Maximum ${MAX_ZONES} zones at once.` });
          return;
        }
        svg.setPointerCapture && svg.setPointerCapture(e.pointerId);
        this._drag = {
          kind: 'zone-create',
          pointerId: e.pointerId,
          startClient: { x: e.clientX, y: e.clientY },
          startSvg: pt,
          createdId: null,
        };
        this.shadowRoot.getElementById('stage').classList.add('is-dragging', 'interactive-lock');
        return;
      }

      // 5. Rooms / Full mode: detect tap vs pan
      const roomEl = target.closest && target.closest('[data-room-id]');
      const roomId = roomEl ? Number(roomEl.getAttribute('data-room-id')) : null;
      this._drag = {
        kind: this._zoom > 1.05 ? 'pan' : 'tap-only',
        pointerId: e.pointerId,
        startClient: { x: e.clientX, y: e.clientY },
        startPanX: this._panX,
        startPanY: this._panY,
        roomId,
        moved: false,
      };
      if (this._zoom > 1.05) {
        svg.setPointerCapture && svg.setPointerCapture(e.pointerId);
      }
    }

    _onPointerMove(e) {
      if (!this._drag || this._pinch) return;
      if (this._drag.pointerId !== e.pointerId) return;

      const d = this._drag;
      if (d.kind === 'zone-move') {
        e.preventDefault();
        const pt = this._clientToSvg(e.clientX, e.clientY);
        const dx = pt.x - d.startSvg.x;
        const dy = pt.y - d.startSvg.y;
        const z = this._state.zones.find((item) => item.id === d.zoneId);
        if (z) {
          z.x0 = d.orig.x0 + dx;
          z.y0 = d.orig.y0 + dy;
          z.x1 = d.orig.x1 + dx;
          z.y1 = d.orig.y1 + dy;
          this._clampZoneRect(z);
          this._renderOverlay();
        }
        return;
      }

      if (d.kind === 'zone-resize') {
        e.preventDefault();
        const pt = this._clientToSvg(e.clientX, e.clientY);
        const z = this._state.zones.find((item) => item.id === d.zoneId);
        if (z) {
          const minSize = Math.max(28, (this._baseBounds[2] || 800) * 0.06);
          if (d.corner.includes('w')) z.x0 = Math.min(d.orig.x1 - minSize, pt.x);
          if (d.corner.includes('e')) z.x1 = Math.max(d.orig.x0 + minSize, pt.x);
          if (d.corner.includes('n')) z.y0 = Math.min(d.orig.y1 - minSize, pt.y);
          if (d.corner.includes('s')) z.y1 = Math.max(d.orig.y0 + minSize, pt.y);
          this._clampZoneRect(z);
          this._renderOverlay();
        }
        return;
      }

      if (d.kind === 'zone-create') {
        const distPx = Math.hypot(e.clientX - d.startClient.x, e.clientY - d.startClient.y);
        // Require a 10px drag threshold before spawning a zone so accidental taps do not create tiny boxes
        if (distPx < 10 && !d.createdId) return;
        e.preventDefault();
        const pt = this._clientToSvg(e.clientX, e.clientY);
        if (!d.createdId) {
          const id = `zn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          d.createdId = id;
          this._state.zones.push({
            id,
            name: `Zone ${this._state.zones.length + 1}`,
            x0: Math.min(d.startSvg.x, pt.x),
            y0: Math.min(d.startSvg.y, pt.y),
            x1: Math.max(d.startSvg.x, pt.x),
            y1: Math.max(d.startSvg.y, pt.y),
            passes: this._state.passes || 1,
          });
          this._state.activeZoneId = id;
        } else {
          const z = this._state.zones.find((item) => item.id === d.createdId);
          if (z) {
            z.x0 = Math.min(d.startSvg.x, pt.x);
            z.y0 = Math.min(d.startSvg.y, pt.y);
            z.x1 = Math.max(d.startSvg.x, pt.x);
            z.y1 = Math.max(d.startSvg.y, pt.y);
            this._clampZoneRect(z);
          }
        }
        this._renderOverlay();
        return;
      }

      const distPx = Math.hypot(e.clientX - d.startClient.x, e.clientY - d.startClient.y);
      // 7px deadzone distinguishes intentional pan drags from room-selection taps
      if (distPx > 7) {
        d.moved = true;
      }
      if (d.kind === 'pan' && d.moved) {
        e.preventDefault();
        const u = this._svgUnitsPerPx();
        this._panX = d.startPanX - (e.clientX - d.startClient.x) * u;
        this._panY = d.startPanY - (e.clientY - d.startClient.y) * u;
        this._clampPan();
        this._applyViewBox();
        this._renderOverlay();
      }
    }

    /** Commits finished zone edits/creations or emits a room toggle on clean non-dragged taps. */
    _onPointerUp(e) {
      if (!this._drag) return;
      const d = this._drag;
      this._endPointer();

      if (d.kind === 'zone-move' || d.kind === 'zone-resize') {
        this._emitZones();
        return;
      }
      if (d.kind === 'zone-create') {
        if (d.createdId) {
          const z = this._state.zones.find((item) => item.id === d.createdId);
          if (z) this._clampZoneRect(z);
          this._emitZones();
          this._renderOverlay();
        }
        return;
      }
      if (!d.moved && Number.isFinite(d.roomId)) {
        this._emit('hub-room-toggle', { roomId: d.roomId });
      }
    }

    /** Updates the persistent <g id="vacLayer"> robot marker so live position ticks glide smoothly. */
    _renderVacuumMarker(vac, u) {
      const vacLayer = this.shadowRoot && this.shadowRoot.getElementById('vacLayer');
      if (!vacLayer) return;
      if (!vac || !Number.isFinite(vac.x) || !Number.isFinite(vac.y)) {
        vacLayer.innerHTML = '';
        this._vacMarkerPlaced = false;
        return;
      }

      const rk = this._state.robotKey;
      const switchedFloor = this._vacRobotKey !== rk;
      let g = vacLayer.querySelector('#vacMarkerG');
      const isNew = !g;
      if (!g) {
        g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('id', 'vacMarkerG');
        g.setAttribute('pointer-events', 'none');
        g.setAttribute('class', 'vac-marker-g instant');
        vacLayer.appendChild(g);
      } else if (switchedFloor || !this._vacMarkerPlaced) {
        g.classList.add('instant');
      }

      const rVac = 10.5 * u;
      g.innerHTML = '';

      if (this._state.isCleaning) {
        const pulse = document.createElementNS(SVG_NS, 'circle');
        pulse.setAttribute('cx', '0');
        pulse.setAttribute('cy', '0');
        pulse.setAttribute('r', String(rVac));
        pulse.setAttribute('fill', 'rgba(56, 189, 248, 0.45)');
        pulse.setAttribute('class', 'vac-pulse');
        g.appendChild(pulse);

        const headingDeg = Number.isFinite(vac.heading_svg)
          ? Number(vac.heading_svg)
          : (Number.isFinite(vac.a) ? -Number(vac.a) : null);
        if (headingDeg !== null) {
          const cone = document.createElementNS(SVG_NS, 'path');
          const tip = rVac * 2.1;
          const halfW = rVac * 0.72;
          cone.setAttribute('d', `M 0,0 L ${tip.toFixed(1)},${(-halfW).toFixed(1)} A ${tip.toFixed(1)},${tip.toFixed(1)} 0 0,1 ${tip.toFixed(1)},${halfW.toFixed(1)} Z`);
          cone.setAttribute('fill', 'rgba(56, 189, 248, 0.34)');
          cone.setAttribute('transform', `rotate(${headingDeg.toFixed(1)})`);
          g.appendChild(cone);
        }
      }

      const outer = document.createElementNS(SVG_NS, 'circle');
      outer.setAttribute('cx', '0');
      outer.setAttribute('cy', '0');
      outer.setAttribute('r', String(rVac));
      outer.setAttribute('fill', '#ffffff');
      outer.setAttribute('stroke', '#0284c7');
      outer.setAttribute('stroke-width', String(2.5 * u));
      g.appendChild(outer);

      const inner = document.createElementNS(SVG_NS, 'circle');
      inner.setAttribute('cx', '0');
      inner.setAttribute('cy', '0');
      inner.setAttribute('r', String(4.2 * u));
      inner.setAttribute('fill', '#0284c7');
      g.appendChild(inner);

      g.style.transform = `translate(${vac.x.toFixed(1)}px, ${vac.y.toFixed(1)}px)`;
      this._vacRobotKey = rk;
      if (isNew || switchedFloor || !this._vacMarkerPlaced) {
        this._vacMarkerPlaced = true;
        requestAnimationFrame(() => {
          if (g) g.classList.remove('instant');
        });
      }
    }

    _endPointer() {
      this._drag = null;
      const stage = this.shadowRoot && this.shadowRoot.getElementById('stage');
      if (stage) {
        stage.classList.remove('is-dragging');
        stage.classList.toggle('interactive-lock', this._state.mode === 'zones' || this._zoom > 1.05);
      }
    }
  }

  // === Global API Export & Element Registration ===

  window.HubRoborockMap = {
    VERSION: ROBOROCK_MAP_VER,
    MAX_ZONES,
    imgRectToVacRect,
    vacRectToImgRect,
    formatZoneDims,
  };

  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-roborock-map', HubRoborockMap, ROBOROCK_MAP_VER, (el) => {
      if ((el._ver || 0) < ROBOROCK_MAP_VER) {
        el._ver = ROBOROCK_MAP_VER;
        el._loadedImgUrl = '';
        el._pendingImgUrl = '';
        el._vacMarkerPlaced = false;
        el._vacRobotKey = '';
        if (el._initialized && typeof el._renderShell === 'function') {
          el._renderShell();
          el._syncView();
        }
      }
    });
  } else if (!customElements.get('hub-roborock-map')) {
    customElements.define('hub-roborock-map', HubRoborockMap);
  }
})();
