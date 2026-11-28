/**
 * Home Hub — Universal Slippy Map Web Component & Mercator Engine (hub-map.js) v1
 *
 * Load-order role: Loaded in `extra_modules` after `hub-core.js` so School Hub,
 * Vehicles Hub, and any future geo views share a zero-dependency interactive map
 * without pulling external mapping SDKs (`window.HubMap`, `<hub-slippy-map>`).
 *
 * Provides:
 *   1. `window.HubMap`:
 *      - Web Mercator math (`lat2tileY`, `lon2tileX`, `tileX2lon`, `tileY2lat`, `latLonToPixel`, `metersToPixels`, `computeBoundsFit`).
 *      - Keyless Esri ArcGIS MapServer tile URL builder (`World_Imagery` default Satellite,
 *        `World_Street_Map` Daylight, and CSS-filtered Dark Night — NEVER OSM or CARTO).
 *   2. `<hub-slippy-map>` Web Component:
 *      - Smooth 60fps `translate3d` GPU touch panning, 2-finger pinch-zoom, mouse drag,
 *        Ctrl/Cmd + wheel zoom, and `+` / `−` buttons with offscreen tile buffer ring.
 *      - Declarative API: `.configure(...)`, `.setData({ polylines, zones, markers })`,
 *        `.fitBounds(points, opts)`, `.setCenter(lat, lon, zoom)`, `.cycleStyle()`.
 */

(() => {
  const HUB_MAP_VER = 1;
  if ((window.__hubMapVer || 0) >= HUB_MAP_VER && customElements.get('hub-slippy-map') && window.HubMap) {
    return;
  }
  window.__hubMapVer = HUB_MAP_VER;

  // ===========================================================================
  // 1. Web Mercator Projection & Keyless Esri ArcGIS Tile Math
  // ===========================================================================
  const STYLES = ['satellite', 'street', 'dark'];
  // CSS filter inverts Daylight World_Street_Map tiles into a cohesive Dark Night basemap without an API key.
  const DARK_TILE_FILTER = 'invert(95%) hue-rotate(180deg) brightness(94%) contrast(92%) saturate(85%)';

  /** Converts WGS-84 latitude to fractional Web Mercator Y tile coordinate at `zoom`. */
  function lat2tileY(lat, zoom) {
    // Clamp to standard Web Mercator pole cutoff (±85.0511°) where tan/sec diverge.
    const clamped = Math.max(-85.0511, Math.min(85.0511, Number(lat) || 0));
    const rad = (clamped * Math.PI) / 180;
    const n = Math.pow(2, zoom);
    return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  }

  /** Converts WGS-84 longitude to fractional Web Mercator X tile coordinate at `zoom`. */
  function lon2tileX(lon, zoom) {
    const n = Math.pow(2, zoom);
    return (((Number(lon) || 0) + 180) / 360) * n;
  }

  /** Inverse Web Mercator X: converts fractional tile X coordinate back to longitude degrees. */
  function tileX2lon(x, zoom) {
    const n = Math.pow(2, zoom);
    return (x / n) * 360 - 180;
  }

  /** Inverse Web Mercator Y: converts fractional tile Y coordinate back to latitude degrees. */
  function tileY2lat(y, zoom) {
    const n = Math.pow(2, zoom);
    const rad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
    return (rad * 180) / Math.PI;
  }

  /** Projects a lat/lon coordinate to viewport pixel coordinates relative to `(centerLat, centerLon)`. */
  function latLonToPixel(lat, lon, centerLat, centerLon, zoom, width, height) {
    const centerTileX = lon2tileX(centerLon, zoom);
    const centerTileY = lat2tileY(centerLat, zoom);
    const ptTileX = lon2tileX(lon, zoom);
    const ptTileY = lat2tileY(lat, zoom);
    return {
      x: width / 2 + (ptTileX - centerTileX) * 256,
      y: height / 2 + (ptTileY - centerTileY) * 256,
    };
  }

  /**
   * Converts a ground radius in meters to screen pixels at `latDeg` and `zoom`
   * using the equatorial zoom-0 ground resolution (156,543.03392 m/px) scaled by cos(lat).
   */
  function metersToPixels(latDeg, radiusM, zoom) {
    const mPerPx = (156543.03392 * Math.cos(((Number(latDeg) || 0) * Math.PI) / 180)) / Math.pow(2, zoom);
    return Math.max(10, Math.min(240, (Number(radiusM) || 120) / Math.max(0.01, mPerPx)));
  }

  /**
   * Builds a keyless Esri ArcGIS MapServer tile URL with horizontal antimeridian wrapping.
   * Note: Esri MapServer paths use `/{z}/{y}/{x}` (row before column), unlike XYZ `/{z}/{x}/{y}`.
   */
  function tileUrl(style, z, tx, ty) {
    const n = Math.pow(2, z);
    const wrappedTx = ((tx % n) + n) % n;
    if (style === 'street' || style === 'dark') {
      return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${ty}/${wrappedTx}`;
    }
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${wrappedTx}`;
  }

  /**
   * Computes the bounding center and highest integer zoom level where all `points`
   * fit inside `(width, height)` with responsive edge padding.
   */
  function computeBoundsFit(points, width, height, opts = {}) {
    const maxZoom = opts.maxZoom != null ? Number(opts.maxZoom) : 17;
    const minZoom = opts.minZoom != null ? Number(opts.minZoom) : 8;
    const singleZoom = opts.singleZoom != null ? Number(opts.singleZoom) : Math.min(maxZoom, 16);
    const valid = (points || [])
      .map((p) => (Array.isArray(p) ? { lat: Number(p[0]), lon: Number(p[1]) } : { lat: Number(p && p.lat), lon: Number(p && p.lon) }))
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
    if (!valid.length) return null;
    if (valid.length === 1) {
      return {
        center: { lat: valid[0].lat, lon: valid[0].lon },
        zoom: Math.max(minZoom, Math.min(maxZoom, singleZoom)),
      };
    }

    let minLat = 90;
    let maxLat = -90;
    let minLon = 180;
    let maxLon = -180;
    for (const p of valid) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }

    const vw = Math.min(window.innerWidth || 1024, (document.documentElement && document.documentElement.clientWidth) || 1024);
    const padX = opts.padX != null ? Number(opts.padX) : (vw <= 680 ? 84 : 116);
    const padY = opts.padY != null ? Number(opts.padY) : (vw <= 680 ? 96 : 116);
    const availW = Math.max(120, (Number(width) || 660) - padX);
    const availH = Math.max(120, (Number(height) || 400) - padY);

    let chosenZ = minZoom;
    for (let z = maxZoom; z >= minZoom; z--) {
      const spanX = Math.abs(lon2tileX(maxLon, z) - lon2tileX(minLon, z)) * 256;
      const spanY = Math.abs(lat2tileY(minLat, z) - lat2tileY(maxLat, z)) * 256;
      if (spanX <= availW && spanY <= availH) {
        chosenZ = z;
        break;
      }
    }

    return {
      center: { lat: (minLat + maxLat) / 2, lon: (minLon + maxLon) / 2 },
      zoom: chosenZ,
    };
  }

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

  // ===========================================================================
  // 2. Component Styles
  // ===========================================================================
  const MAP_CSS = `
    :host {
      display: block;
      width: 100%;
      position: relative;
      box-sizing: border-box;
    }
    * { box-sizing: border-box; }
    .hm-viewport {
      width: 100%;
      position: relative;
      height: var(--hub-map-height, 430px);
      border-radius: 18px;
      overflow: hidden;
      background: #0a101d;
      border: 1px solid var(--ht-border, rgba(148, 163, 184, 0.25));
      cursor: grab;
      touch-action: none;
      user-select: none;
    }
    .hm-viewport:active { cursor: grabbing; }
    @media (max-width: 680px) {
      .hm-viewport { height: var(--hub-map-height-mobile, var(--hub-map-height, 320px)); }
    }
    .hm-canvas, .hm-stage, .hm-tiles, .hm-svg, .hm-markers {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
    }
    .hm-stage {
      will-change: transform;
      backface-visibility: hidden;
      transform-origin: 50% 50%;
    }
    .hm-svg {
      pointer-events: none;
      z-index: 5;
    }
    .hm-markers {
      pointer-events: none;
      z-index: 10;
    }
    .hm-tile {
      position: absolute;
      user-select: none;
      pointer-events: none;
    }
    .map-marker {
      position: absolute;
      transform: translate(-50%, -50%);
      pointer-events: auto;
    }
    .hm-zoom-controls {
      position: absolute;
      top: 12px;
      right: 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      z-index: 30;
    }
    .hm-zoom-btn {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.92);
      color: #ffffff;
      border: 1px solid rgba(148, 163, 184, 0.35);
      font-size: 18px;
      font-weight: 800;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      line-height: 1;
      touch-action: manipulation;
    }
    .hm-zoom-btn:active { transform: scale(0.92); }
  `;

  // ===========================================================================
  // 3. <hub-slippy-map> Interactive Web Component
  // ===========================================================================
  /**
   * Shadow DOM interactive tile map with GPU-accelerated touch/mouse panning,
   * pinch-zoom, SVG zone/polyline overlays, and positioned HTML markers.
   */
  class HubSlippyMapElement extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._mapStyle = 'satellite';
      const profLat = Number(window.HubProfile && window.HubProfile.getEnv('home_lat', 0)) || 39.8283;
      const profLon = Number(window.HubProfile && window.HubProfile.getEnv('home_lon', 0)) || -98.5795;
      this._center = { lat: profLat, lon: profLon };
      this._zoom = 15;
      this._minZoom = 5;
      this._maxZoom = 18;
      this._data = { polylines: [], zones: [], markers: [] };
      this._lastWidth = 660;
      this._lastHeight = 430;
      this._onUserInteract = null;
      this._onStyleChange = null;
      this._onMarkerClick = null;

      this._isDragging = false;
      this._dragStart = { x: 0, y: 0, tileX: 0, tileY: 0 };
      this._dragDeltaX = 0;
      this._dragDeltaY = 0;
      this._dragRaf = null;
      this._pinchStartDist = 0;
      this._pinchScale = 1;
      this._resizeObs = null;

      this.shadowRoot.innerHTML = `
        <style>${MAP_CSS}</style>
        <style id="hmExtraCss"></style>
        <div class="hm-viewport" id="hmViewport">
          <div class="hm-canvas" id="hmCanvas">
            <div class="hm-stage" id="hmStage">
              <div class="hm-tiles" id="hmTiles"></div>
              <svg class="hm-svg" id="hmSvg"></svg>
              <div class="hm-markers" id="hmMarkers"></div>
            </div>
          </div>
          <div class="hm-zoom-controls">
            <button type="button" class="hm-zoom-btn" id="hmZoomIn" title="Zoom In">+</button>
            <button type="button" class="hm-zoom-btn" id="hmZoomOut" title="Zoom Out">−</button>
          </div>
        </div>
      `;

      this._viewport = this.shadowRoot.getElementById('hmViewport');
      this._stage = this.shadowRoot.getElementById('hmStage');
      this._tilesEl = this.shadowRoot.getElementById('hmTiles');
      this._svgEl = this.shadowRoot.getElementById('hmSvg');
      this._markersEl = this.shadowRoot.getElementById('hmMarkers');
      this._extraCssEl = this.shadowRoot.getElementById('hmExtraCss');

      this._boundWinMove = (e) => {
        if (this._isDragging) this._moveDrag(e.clientX, e.clientY);
      };
      this._boundWinUp = () => {
        if (this._isDragging) this._endDrag();
      };

      this._bindEvents();
    }

    get mapStyle() { return this._mapStyle; }
    get center() { return { ...this._center }; }
    get zoom() { return this._zoom; }
    get isDragging() { return this._isDragging; }

    connectedCallback() {
      window.addEventListener('mousemove', this._boundWinMove, { passive: true });
      window.addEventListener('mouseup', this._boundWinUp, { passive: true });
      if (!this._resizeObs && window.ResizeObserver) {
        this._resizeObs = new ResizeObserver(() => {
          const rect = this._viewport && this._viewport.getBoundingClientRect();
          if (rect && rect.width > 40 && rect.height > 40) {
            if (Math.abs(rect.width - this._lastWidth) > 2 || Math.abs(rect.height - this._lastHeight) > 2) {
              this.render();
            }
          }
        });
        this._resizeObs.observe(this._viewport);
      }
      requestAnimationFrame(() => this.render());
    }

    disconnectedCallback() {
      window.removeEventListener('mousemove', this._boundWinMove);
      window.removeEventListener('mouseup', this._boundWinUp);
      if (this._dragRaf) {
        cancelAnimationFrame(this._dragRaf);
        this._dragRaf = null;
      }
      if (this._resizeObs) {
        this._resizeObs.disconnect();
        this._resizeObs = null;
      }
    }

    /** Updates map styling, height tokens, zoom bounds, extra CSS, and interaction callbacks. */
    configure({ mapStyle, height, mobileHeight, minZoom, maxZoom, extraCss, onUserInteract, onStyleChange, onMarkerClick } = {}) {
      let needsRender = false;
      if (mapStyle && STYLES.includes(mapStyle) && mapStyle !== this._mapStyle) {
        this._mapStyle = mapStyle;
        needsRender = true;
      }
      if (height) {
        this.style.setProperty('--hub-map-height', typeof height === 'number' ? `${height}px` : String(height));
        needsRender = true;
      }
      if (mobileHeight) {
        this.style.setProperty('--hub-map-height-mobile', typeof mobileHeight === 'number' ? `${mobileHeight}px` : String(mobileHeight));
      }
      if (minZoom != null) this._minZoom = Number(minZoom);
      if (maxZoom != null) this._maxZoom = Number(maxZoom);
      if (typeof extraCss === 'string' && this._extraCssEl && this._extraCssEl.textContent !== extraCss) {
        this._extraCssEl.textContent = extraCss;
      }
      if (typeof onUserInteract === 'function') this._onUserInteract = onUserInteract;
      if (typeof onStyleChange === 'function') this._onStyleChange = onStyleChange;
      if (typeof onMarkerClick === 'function') this._onMarkerClick = onMarkerClick;
      if (needsRender && this.isConnected) this.render();
      return this;
    }

    /** Replaces overlay layers (polylines, geofence zones, HTML markers); defers render mid-drag to avoid jitter. */
    setData({ polylines, zones, markers } = {}) {
      this._data = {
        polylines: Array.isArray(polylines) ? polylines : [],
        zones: Array.isArray(zones) ? zones : [],
        markers: Array.isArray(markers) ? markers : [],
      };
      if (!this._isDragging) {
        this.render();
      }
      return this;
    }

    /** Moves the map viewport to `(lat, lon)` and optional clamped integer `zoom`, then re-renders. */
    setCenter(lat, lon, zoom) {
      const la = Number(lat);
      const lo = Number(lon);
      if (Number.isFinite(la) && Number.isFinite(lo)) {
        this._center = { lat: Math.max(-85, Math.min(85, la)), lon: lo };
      }
      if (zoom != null && Number.isFinite(Number(zoom))) {
        this._zoom = Math.max(this._minZoom, Math.min(this._maxZoom, Math.round(Number(zoom))));
      }
      this.render();
      return this;
    }

    /** Auto-centers and zooms the map to enclose all given coordinates within the current viewport. */
    fitBounds(points, opts = {}) {
      const rect = this._viewport ? this._viewport.getBoundingClientRect() : null;
      const vw = Math.min(window.innerWidth || 1024, (document.documentElement && document.documentElement.clientWidth) || 1024);
      const width = Math.max(280, (rect && rect.width) || this._lastWidth || (vw <= 680 ? vw - 36 : 660));
      const height = Math.max(260, (rect && rect.height) || this._lastHeight || 400);
      const fit = computeBoundsFit(points, width, height, {
        minZoom: opts.minZoom != null ? opts.minZoom : this._minZoom,
        maxZoom: opts.maxZoom != null ? opts.maxZoom : this._maxZoom,
        singleZoom: opts.singleZoom != null ? opts.singleZoom : 16,
        padX: opts.padX,
        padY: opts.padY,
      });
      if (!fit) return this;
      this._center = fit.center;
      this._zoom = fit.zoom;
      if (opts.render !== false) this.render();
      return this;
    }

    /** Cycles basemap style (`satellite` -> `street` -> `dark`) and emits `hub-map-style`. */
    cycleStyle() {
      const next = STYLES[(STYLES.indexOf(this._mapStyle) + 1) % STYLES.length];
      this._mapStyle = next;
      this.render();
      if (typeof this._onStyleChange === 'function') {
        try { this._onStyleChange(next); } catch (_) {}
      }
      this.dispatchEvent(new CustomEvent('hub-map-style', { detail: { style: next }, bubbles: true, composed: true }));
      return next;
    }

    /** Adjusts zoom level by `delta`, notifying user-interaction listeners when `userDriven` is true. */
    zoomBy(delta, userDriven = false) {
      const nextZ = Math.max(this._minZoom, Math.min(this._maxZoom, this._zoom + delta));
      if (nextZ !== this._zoom) {
        this._zoom = nextZ;
        this.render();
      }
      if (userDriven) this._notifyInteract('zoom');
      return this._zoom;
    }

    _notifyInteract(reason) {
      if (typeof this._onUserInteract === 'function') {
        try { this._onUserInteract({ reason, center: { ...this._center }, zoom: this._zoom }); } catch (_) {}
      }
      this.dispatchEvent(new CustomEvent('hub-map-interact', {
        detail: { reason, center: { ...this._center }, zoom: this._zoom },
        bubbles: true,
        composed: true,
      }));
    }

    /** Applies live GPU translate3d/scale to `.hm-stage` during pan/pinch without rebuilding tiles. */
    _applyStageTransform() {
      this._dragRaf = null;
      if (!this._stage) return;
      if (this._pinchScale && this._pinchScale !== 1) {
        this._stage.style.transform = `translate3d(${this._dragDeltaX}px, ${this._dragDeltaY}px, 0) scale(${this._pinchScale.toFixed(3)})`;
      } else {
        this._stage.style.transform = `translate3d(${this._dragDeltaX}px, ${this._dragDeltaY}px, 0)`;
      }
    }

    _startDrag(clientX, clientY) {
      this._isDragging = true;
      this._dragDeltaX = 0;
      this._dragDeltaY = 0;
      this._pinchScale = 1;
      this._dragStart = {
        x: clientX,
        y: clientY,
        tileX: lon2tileX(this._center.lon, this._zoom),
        tileY: lat2tileY(this._center.lat, this._zoom),
      };
    }

    _moveDrag(clientX, clientY) {
      if (!this._isDragging) return;
      this._dragDeltaX = clientX - this._dragStart.x;
      this._dragDeltaY = clientY - this._dragStart.y;
      if (!this._dragRaf) {
        this._dragRaf = requestAnimationFrame(() => this._applyStageTransform());
      }
    }

    /** Commits the accumulated pan/pinch deltas back into Mercator lat/lon & integer zoom, then re-renders. */
    _endDrag() {
      if (!this._isDragging) return;
      this._isDragging = false;
      if (this._dragRaf) {
        cancelAnimationFrame(this._dragRaf);
        this._dragRaf = null;
      }
      const dx = this._dragDeltaX || 0;
      const dy = this._dragDeltaY || 0;
      const pScale = this._pinchScale || 1;
      this._dragDeltaX = 0;
      this._dragDeltaY = 0;
      this._pinchScale = 1;
      this._pinchStartDist = 0;

      let changed = false;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        const newTileX = this._dragStart.tileX - dx / 256;
        const newTileY = this._dragStart.tileY - dy / 256;
        this._center = {
          lat: Math.max(-85, Math.min(85, tileY2lat(newTileY, this._zoom))),
          lon: tileX2lon(newTileX, this._zoom),
        };
        changed = true;
      }
      if (Math.abs(pScale - 1) > 0.15) {
        const zoomDelta = Math.round(Math.log2(pScale));
        if (zoomDelta !== 0) {
          this._zoom = Math.max(this._minZoom, Math.min(this._maxZoom, this._zoom + zoomDelta));
          changed = true;
        }
      }

      if (this._stage) this._stage.style.transform = 'translate3d(0px,0px,0px)';
      if (changed) {
        this._notifyInteract('drag');
        this.render();
      }
    }

    _bindEvents() {
      this.shadowRoot.getElementById('hmZoomIn').addEventListener('click', (e) => {
        e.stopPropagation();
        this.zoomBy(1, true);
      });
      this.shadowRoot.getElementById('hmZoomOut').addEventListener('click', (e) => {
        e.stopPropagation();
        this.zoomBy(-1, true);
      });

      this._markersEl.addEventListener('click', (e) => {
        const mEl = e.target.closest('[data-marker-idx]');
        if (!mEl) return;
        const idx = Number(mEl.getAttribute('data-marker-idx'));
        const marker = this._data.markers[idx];
        if (!marker) return;
        e.stopPropagation();
        if (typeof marker.onClick === 'function') {
          try { marker.onClick(marker, e); } catch (_) {}
        }
        if (typeof this._onMarkerClick === 'function') {
          try { this._onMarkerClick(marker, e); } catch (_) {}
        }
        this.dispatchEvent(new CustomEvent('hub-marker-click', {
          detail: { marker, originalEvent: e },
          bubbles: true,
          composed: true,
        }));
      });

      this._viewport.addEventListener('mousedown', (e) => {
        if (e.target.closest('button') || e.target.closest('[data-marker-clickable="1"]')) return;
        this._startDrag(e.clientX, e.clientY);
      });

      this._viewport.addEventListener('touchstart', (e) => {
        if (e.target.closest('button') || e.target.closest('[data-marker-clickable="1"]')) return;
        if (e.touches.length === 1) {
          this._startDrag(e.touches[0].clientX, e.touches[0].clientY);
        } else if (e.touches.length === 2) {
          const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          this._startDrag(mx, my);
          this._pinchStartDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
        }
      }, { passive: true });

      this._viewport.addEventListener('touchmove', (e) => {
        if (!this._isDragging) return;
        if (e.cancelable) e.preventDefault();
        if (e.touches.length === 1) {
          this._moveDrag(e.touches[0].clientX, e.touches[0].clientY);
        } else if (e.touches.length === 2 && this._pinchStartDist > 10) {
          const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          const curDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          this._pinchScale = Math.max(0.5, Math.min(2.2, curDist / this._pinchStartDist));
          this._moveDrag(mx, my);
        }
      }, { passive: false });

      this._viewport.addEventListener('touchend', () => this._endDrag(), { passive: true });
      this._viewport.addEventListener('touchcancel', () => this._endDrag(), { passive: true });

      // Require Ctrl/Cmd (or trackpad pinch, which sets ctrlKey) so normal vertical page scroll is never hijacked.
      this._viewport.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        this.zoomBy(e.deltaY < 0 ? 1 : -1, true);
      }, { passive: false });
    }

    /** Rebuilds the Esri tile grid (with a 2-tile offscreen pan buffer), SVG overlays, and HTML markers. */
    render() {
      if (!this._viewport) return;
      const rect = this._viewport.getBoundingClientRect();
      const width = Math.max(280, rect.width || this._lastWidth || 660);
      const height = Math.max(260, rect.height || this._lastHeight || 430);
      this._lastWidth = width;
      this._lastHeight = height;

      const z = this._zoom;
      const n = Math.pow(2, z);
      const centerTileX = lon2tileX(this._center.lon, z);
      const centerTileY = lat2tileY(this._center.lat, z);

      // Offscreen tile buffer ring for smooth 60fps GPU touch panning
      const halfTilesX = Math.ceil(width / 512) + 2;
      const halfTilesY = Math.ceil(height / 512) + 2;
      const baseTileX = Math.floor(centerTileX);
      const baseTileY = Math.floor(centerTileY);
      const tileFilter = this._mapStyle === 'dark' ? `filter:${DARK_TILE_FILTER};` : '';

      let tilesHtml = '';
      for (let dx = -halfTilesX; dx <= halfTilesX; dx++) {
        for (let dy = -halfTilesY; dy <= halfTilesY; dy++) {
          const tx = baseTileX + dx;
          const ty = baseTileY + dy;
          if (ty < 0 || ty >= n) continue;
          const px = Math.round(width / 2 + (tx - centerTileX) * 256);
          const py = Math.round(height / 2 + (ty - centerTileY) * 256);
          const url = tileUrl(this._mapStyle, z, tx, ty);
          tilesHtml += `<img class="hm-tile" src="${url}" referrerpolicy="no-referrer" decoding="async" style="left:${px}px;top:${py}px;width:256px;height:256px;${tileFilter}" draggable="false" alt="" />`;
        }
      }
      this._tilesEl.innerHTML = tilesHtml;

      // SVG zones + polylines
      let svgHtml = '';
      for (const zn of (this._data.zones || [])) {
        if (!zn || !Number.isFinite(Number(zn.lat)) || !Number.isFinite(Number(zn.lon))) continue;
        const pt = latLonToPixel(Number(zn.lat), Number(zn.lon), this._center.lat, this._center.lon, z, width, height);
        const radPx = metersToPixels(Number(zn.lat), zn.radiusM != null ? Number(zn.radiusM) : 150, z);
        if (radPx >= (zn.minPx != null ? Number(zn.minPx) : 10)) {
          svgHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${radPx.toFixed(1)}" fill="${esc(zn.fill || 'rgba(56,189,248,0.12)')}" stroke="${esc(zn.stroke || '#38bdf8')}" stroke-width="${zn.strokeWidth != null ? zn.strokeWidth : 1.5}" ${zn.dasharray ? `stroke-dasharray="${esc(zn.dasharray)}"` : ''} />`;
        }
      }

      for (const pl of (this._data.polylines || [])) {
        if (!pl || !Array.isArray(pl.points) || pl.points.length < 2) continue;
        const ptsStr = pl.points.map((p) => {
          const la = Array.isArray(p) ? Number(p[0]) : Number(p.lat);
          const lo = Array.isArray(p) ? Number(p[1]) : Number(p.lon);
          const px = latLonToPixel(la, lo, this._center.lat, this._center.lon, z, width, height);
          return `${px.x.toFixed(1)},${px.y.toFixed(1)}`;
        }).join(' ');
        if (pl.casingColor) {
          svgHtml += `<polyline points="${ptsStr}" fill="none" stroke="${esc(pl.casingColor)}" stroke-width="${pl.casingWidth || (Number(pl.width || 4) + 5)}" stroke-linecap="round" stroke-linejoin="round" />`;
        }
        svgHtml += `<polyline points="${ptsStr}" fill="none" stroke="${esc(pl.color || '#38bdf8')}" stroke-width="${pl.width || 4}" ${pl.dasharray ? `stroke-dasharray="${esc(pl.dasharray)}"` : ''} stroke-linecap="round" stroke-linejoin="round" />`;
      }

      this._svgEl.setAttribute('viewBox', `0 0 ${width} ${height}`);
      this._svgEl.setAttribute('width', String(width));
      this._svgEl.setAttribute('height', String(height));
      this._svgEl.innerHTML = svgHtml;

      // Markers
      let markersHtml = '';
      (this._data.markers || []).forEach((m, idx) => {
        if (!m || !Number.isFinite(Number(m.lat)) || !Number.isFinite(Number(m.lon))) return;
        const basePt = latLonToPixel(Number(m.lat), Number(m.lon), this._center.lat, this._center.lon, z, width, height);
        let ox = Number(m.offsetX || 0);
        let oy = Number(m.offsetY || 0);
        if (typeof m.offset === 'function') {
          const dyn = m.offset(z) || {};
          ox += Number(dyn.x || 0);
          oy += Number(dyn.y || 0);
        }
        const left = basePt.x + ox;
        const top = basePt.y + oy;
        const clickable = (typeof m.onClick === 'function' || m.clickable) ? 'data-marker-clickable="1"' : '';
        const zStyle = m.zIndex != null ? `z-index:${Number(m.zIndex)};` : '';
        const idAttr = m.id ? `id="${esc(m.id)}"` : '';
        markersHtml += `
          <div ${idAttr} class="map-marker ${esc(m.className || '')}" data-marker-idx="${idx}" ${clickable}
            style="left:${left}px;top:${top}px;${zStyle}" title="${esc(m.title || '')}">
            ${m.html || ''}
          </div>
        `;
      });
      this._markersEl.innerHTML = markersHtml;
    }
  }

  // ===========================================================================
  // 4. Custom Element Registration & Public API Export (window.HubMap)
  // ===========================================================================
  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-slippy-map', HubSlippyMapElement, HUB_MAP_VER, (el) => {
      if (typeof el.render === 'function') el.render();
    });
  } else {
    // Fallback in-place prototype patch when loaded before hub-core.js.
    const Existing = customElements.get('hub-slippy-map');
    if (!Existing) {
      customElements.define('hub-slippy-map', HubSlippyMapElement);
    } else {
      for (const prop of Object.getOwnPropertyNames(HubSlippyMapElement.prototype)) {
        if (prop === 'constructor') continue;
        const desc = Object.getOwnPropertyDescriptor(HubSlippyMapElement.prototype, prop);
        if (desc) {
          try { Object.defineProperty(Existing.prototype, prop, desc); } catch (_) {}
        }
      }
    }
  }

  window.HubMap = {
    version: HUB_MAP_VER,
    lat2tileY,
    lon2tileX,
    tileX2lon,
    tileY2lat,
    latLonToPixel,
    metersToPixels,
    tileUrl,
    computeBoundsFit,
    STYLES,
  };
})();
