/**
 * Unified Tesla Vehicle & Charger Hub
 * Custom Lovelace Panel Card: custom:unified-vehicle-hub
 *
 * Responsive fleet telemetry, home energy & live navigation dashboard backed by:
 *   - Backend API: /api/home_hub/status?action=vehicle_hub (Tesla Fleet telemetry,
 *     Wall Connector & Powerwall 3 status, remote vehicle commands, OSRM routing)
 *   - Shared Web Components: <hub-slippy-map> (keyless Esri satellite/street/night
 *     tiles, Home/Work geofences, live vehicle markers & active route polylines)
 */
class UnifiedVehicleHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle, State & Fleet Polling ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._initialized = false;
    this._data = null;
    this._loading = false;
    this._pinging = { both: false };
    this._controlling = {};
    this._sendingDest = false;

    // View state
    this._activeFilter = 'both'; // 'both' | <vehicleId>
    this._destTargetVehicle = '';
    this._destQuery = '';
    this._cabinView = {};

    // Interactive Slippy Map state (<hub-slippy-map>)
    this._mapEl = null;
    this._mapStyle = 'satellite'; // 'satellite' | 'street' | 'dark'
    this._mapFocusMode = 'all'; // 'all' | <vehicleId> | 'route' | 'manual'
    this._vehicleHubVersion = 46;
    this._autoFittedOnce = false;
    this._pendingFitOpts = null;

    this._toastMessage = null;
    this._toastTimer = null;
    this._pollTimer = null;
  }

  setConfig(config) {
    this._config = config || {};
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._initialized) {
      this._initialized = true;
      this._render();
      void this._fetchHubData(false);
    }
  }

  connectedCallback() {
    // Allow touch pan/zoom on the slippy map while blocking iOS pull-to-refresh elsewhere
    this._installPullToRefreshBlocker({ ignoreSelector: 'hub-slippy-map, #vh-map-slot' });
    this._bindResponsiveLayout((layout) => {
      if (this._mapEl) {
        this._mapEl.configure({
          height: layout === 'mobile' ? '360px' : '460px',
          mobileHeight: '360px',
        });
      }
    });
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => this._fetchHubData(true), 20000);
    }
  }

  disconnectedCallback() {
    this._unbindResponsiveLayout();
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _showToast(msg, durationMs = 4200) {
    super._toast(msg, 'info', durationMs);
  }

  // === Fleet Telemetry, Remote Commands & Destination Routing ===

  _vehicleKeys() {
    const vehs = (this._data && this._data.vehicles) || {};
    return Object.keys(vehs);
  }

  _firstVehicleKey() {
    return this._vehicleKeys()[0] || '';
  }

  _vehicleName(vKey) {
    const v = this._data && this._data.vehicles && this._data.vehicles[vKey];
    if (v && (v.short_name || v.name)) return v.short_name || v.name;
    return vKey ? String(vKey).replace(/_/g, ' ') : 'Vehicle';
  }

  // Polls fleet status, Wall Connector, Powerwall, and zones; tracks a pinned car and skips redraws during map drags.
  async _fetchHubData(silent = false) {
    if (this._loading && silent) return;
    if (!silent) {
      this._loading = true;
      this._updateUI();
    }
    try {
      const json = await this._apiGet('vehicle_hub', { cmd: 'status' });
      if (json && json.ok) {
        this._data = json;
        if (!this._destTargetVehicle) this._destTargetVehicle = this._firstVehicleKey();
        if (!this._autoFittedOnce) {
          this._autoFittedOnce = true;
          this._fitMapToActiveItems(false);
        } else if (this._mapFocusMode && !['all', 'route', 'manual'].includes(this._mapFocusMode) && json.vehicles && json.vehicles[this._mapFocusMode]) {
          // Keep the map centered on a specifically pinned vehicle as its GPS coordinates update
          const fv = json.vehicles[this._mapFocusMode];
          if (typeof fv.latitude === 'number' && typeof fv.longitude === 'number') {
            this._ensureMapEl().setCenter(fv.latitude, fv.longitude);
          }
        }
      }
    } catch (e) {
      if (!silent) this._showToast('Could not refresh vehicle telemetry');
    } finally {
      this._loading = false;
      // Avoid rebuilding DOM while the user is mid-drag on the interactive map
      if (!this._mapEl || !this._mapEl.isDragging) {
        this._updateUI();
      }
    }
  }

  // Wakes and refreshes live GPS & battery state for one vehicle or the whole fleet ('both').
  async _pingVehicle(target) {
    if (this._pinging[target]) return;
    this._pinging[target] = true;
    const label = target === 'both'
      ? 'All Vehicles'
      : this._vehicleName(target);
    this._showToast(`📡 Pinging ${label} (waking & refreshing GPS)...`, 15000);
    this._updateUI();
    try {
      const resp = await this._apiGet('vehicle_hub', { cmd: 'ping', vehicle: target }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._data = json;
        if (target && target !== 'both' && json.vehicles && json.vehicles[target]) {
          this._focusVehicleOnMap(target, false);
        } else {
          this._fitMapToActiveItems();
        }
        this._showToast(`✅ Location & battery updated for ${label}`);
      } else {
        this._showToast(`⚠️ Ping incomplete for ${label}`);
      }
    } catch (e) {
      this._showToast(`⚠️ Error pinging ${label}`);
    } finally {
      this._pinging[target] = false;
      this._updateUI();
    }
  }

  // Dispatches a Tesla Fleet control action with a per-(vehicle, op) busy guard to prevent double-taps.
  async _sendControl(vehicle, op, value = '', friendlyLabel = '') {
    const key = `${vehicle}_${op}`;
    if (this._controlling[key]) return;
    this._controlling[key] = true;
    const vName = this._vehicleName(vehicle);
    this._showToast(`⚡ Sending ${friendlyLabel || op} to ${vName}...`, 12000);
    this._updateUI();
    try {
      const resp = await this._apiGet('vehicle_hub', {
        cmd: 'control',
        vehicle,
        op,
        value,
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._data = json;
        if (json.action_result && json.action_result.ok === false) {
          this._showToast(`⚠️ ${json.action_result.error || 'Command failed'}`);
        } else {
          this._showToast(`✅ ${vName}: ${friendlyLabel || op} complete`);
        }
      }
    } catch (e) {
      this._showToast(`⚠️ Failed to send command to ${vName}`);
    } finally {
      this._controlling[key] = false;
      this._updateUI();
    }
  }

  // Geocodes a destination, plots its OSRM route on the map, and optionally sends navigation to the vehicle.
  async _setDestination(sendToCar = false, presetQuery = '') {
    const q = (presetQuery || this._destQuery || '').trim();
    const vKey = this._destTargetVehicle || this._firstVehicleKey();
    const vName = this._vehicleName(vKey);
    if (!q) {
      this._showToast('Enter a destination or tap a quick location chip first');
      return;
    }
    this._sendingDest = true;
    this._showToast(
      sendToCar
        ? `🚀 Geocoding "${q}" & sending route to ${vName}...`
        : `🗺️ Plotting "${q}" alongside ${vName} on map...`,
      12000
    );
    this._updateUI();
    try {
      const resp = await this._apiGet('vehicle_hub', {
        cmd: 'set_destination',
        vehicle: vKey,
        q,
        send_to_car: sendToCar ? '1' : '0',
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._data = json;
        this._destQuery = q;
        this._focusVehicleOnMap(vKey, true);
        if (sendToCar) {
          this._showToast(`✅ Sent "${q}" to ${vName} & plotted route on map`);
        } else {
          this._showToast(`🗺️ Plotted route to "${q}" alongside ${vName}`);
        }
      } else {
        this._showToast(`⚠️ ${json && json.error ? json.error : `Could not find "${q}"`}`);
      }
    } catch (e) {
      this._showToast(`⚠️ Error plotting destination "${q}"`);
    } finally {
      this._sendingDest = false;
      this._updateUI();
    }
  }

  // Clears an active plotted destination route for the given vehicle and re-fits the fleet map.
  async _clearDestination(vKey) {
    try {
      const json = await this._apiGet('vehicle_hub', { cmd: 'clear_destination', vehicle: vKey });
      if (json && json.ok) {
        this._data = json;
        this._fitMapToActiveItems();
        this._showToast('Cleared plotted destination route');
      }
    } catch (e) {
      // ignore
    } finally {
      this._updateUI();
    }
  }

  // === Interactive Fleet Map & Geofence Framing (<hub-slippy-map>) ===

  _getVehicleMapMarkerCss() {
    return `
      .home-marker { display: flex; flex-direction: column; align-items: center; z-index: 12; cursor: pointer; }
      .hm-dot {
        width: 26px; height: 26px; border-radius: 50%;
        background: rgba(15, 23, 42, 0.92); border: 2px solid #38bdf8;
        display: flex; align-items: center; justify-content: center;
        font-size: 13px; box-shadow: 0 3px 10px rgba(0, 0, 0, 0.55);
      }
      .hm-label {
        margin-top: 2px; font-size: 9.5px; font-weight: 800;
        background: rgba(9, 13, 24, 0.85); color: #bae6fd;
        padding: 1px 6px; border-radius: 5px; white-space: nowrap;
      }
      .zone-marker {
        display: flex; flex-direction: column; align-items: center; z-index: 13;
        cursor: pointer; transition: transform 0.15s ease;
      }
      .zone-marker:hover { transform: translate(-50%, -50%) scale(1.07); }
      .zm-dot {
        width: 26px; height: 26px; border-radius: 50%;
        background: rgba(15, 23, 42, 0.92); border: 2px solid #34d399;
        display: flex; align-items: center; justify-content: center;
        font-size: 13px; box-shadow: 0 3px 10px rgba(0, 0, 0, 0.58);
      }
      .zm-label {
        margin-top: 2px; font-size: 9.5px; font-weight: 800;
        background: rgba(9, 13, 24, 0.9); border: 1px solid rgba(52, 211, 153, 0.5);
        color: #f8fafc; padding: 1px 7px; border-radius: 999px;
        white-space: nowrap; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
      }
      .car-marker {
        display: flex; flex-direction: column; align-items: center; cursor: pointer;
        transform: translate(-50%, -100%); transition: transform 0.18s ease, opacity 0.18s ease;
      }
      .car-marker:hover { transform: translate(-50%, -100%) scale(1.06); }
      .car-marker.focused-marker .cm-pill {
        border-color: #38bdf8;
        box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.35), 0 8px 22px rgba(0, 0, 0, 0.72);
      }
      .muted-marker { opacity: 0.68; }
      .cm-pill {
        display: flex; align-items: center; gap: 5px; padding: 4px 9px;
        border-radius: 999px; border: 1.8px solid rgba(255, 255, 255, 0.92);
        color: #ffffff; font-size: 11.5px; font-weight: 800; white-space: nowrap;
        box-shadow: 0 5px 16px rgba(0, 0, 0, 0.65);
      }
      .cm-dot {
        width: 8px; height: 8px; border-radius: 50%;
        border: 1px solid #ffffff; flex-shrink: 0;
      }
      .cm-batt {
        background: rgba(0, 0, 0, 0.38); padding: 1px 6px;
        border-radius: 999px; font-size: 10.5px; color: #34d399;
      }
      .cm-spd {
        background: rgba(245, 158, 11, 0.25); color: #fde68a;
        padding: 1px 5px; border-radius: 999px; font-size: 10px; font-weight: 800;
      }
      .cm-pin-tip {
        width: 0; height: 0;
        border-left: 6px solid transparent; border-right: 6px solid transparent;
        border-top: 7px solid #2563eb; margin-top: -1px;
        filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.6));
      }
      .dest-marker { position: absolute; z-index: 25; }
      .dm-pin {
        width: 28px; height: 28px; border-radius: 50%; background: #0f172a;
        border: 2px solid #38bdf8; display: flex; align-items: center;
        justify-content: center; font-size: 14px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.65);
      }
      .dm-pill {
        position: absolute; left: 50%; transform: translateX(-50%);
        display: inline-flex; align-items: center; gap: 5px;
        background: rgba(9, 13, 24, 0.92); border: 1.5px solid #38bdf8;
        border-radius: 999px; padding: 2px 8px; white-space: nowrap;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.65); pointer-events: none;
      }
      .dest-marker.label-top .dm-pill { bottom: calc(100% + 5px); }
      .dest-marker.label-bottom .dm-pill { top: calc(100% + 5px); }
      .dm-pill-name {
        font-size: 10.5px; font-weight: 800; color: #ffffff;
        max-width: 145px; overflow: hidden; text-overflow: ellipsis;
      }
      .dm-pill-eta { font-size: 10px; font-weight: 900; color: #34d399; }
    `;
  }

  _syncMapStyleBtn() {
    const btn = this.shadowRoot && this.shadowRoot.querySelector('[data-action="cycle-map-style"]');
    if (btn) {
      btn.textContent = this._mapStyle === 'dark' ? '🌙 Night' : (this._mapStyle === 'street' ? '🗺️ Street' : '🛰️ Satellite');
    }
  }

  // Lazily instantiates <hub-slippy-map>; any manual pan/zoom switches focus mode to 'manual'.
  _ensureMapEl() {
    if (!this._mapEl) {
      const isMob = this.getAttribute('data-layout') === 'mobile';
      this._mapEl = document.createElement('hub-slippy-map');
      this._mapEl.configure({
        mapStyle: this._mapStyle,
        height: isMob ? '360px' : '460px',
        mobileHeight: '360px',
        minZoom: 5,
        maxZoom: 18,
        extraCss: this._getVehicleMapMarkerCss(),
        onUserInteract: () => {
          this._mapFocusMode = 'manual';
          this._updateMapToolbarActive();
        },
        onStyleChange: (st) => {
          this._mapStyle = st;
          this._syncMapStyleBtn();
        },
      });
    }
    return this._mapEl;
  }

  // Centers the map on a geofence (Home/Work/custom zone) with zoom scaled to its radius.
  _focusZone(lat, lon, radiusM, name) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    this._mapFocusMode = 'manual';
    this._ensureMapEl().setCenter(lat, lon, radiusM >= 300 ? 15 : 16);
    this._updateMapToolbarActive();
    this._showToast(`Centered on ${name || 'Zone'}`);
  }

  // Fits the viewport to valid coordinates and caches opts so deferred fits run once the map mounts.
  _fitBoundsOnMap(points, renderNow = true, maxZoom = 17) {
    if (!points || !points.length) return;
    const valid = points.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)));
    if (!valid.length) return;
    this._pendingFitOpts = { points: valid, maxZoom };
    const vw = Math.min(window.innerWidth || 1024, (document.documentElement && document.documentElement.clientWidth) || 1024);
    this._ensureMapEl().fitBounds(valid, {
      maxZoom,
      minZoom: 8,
      singleZoom: Math.min(maxZoom, 17),
      padX: vw <= 680 ? 96 : 140,
      padY: vw <= 680 ? 96 : 120,
      render: renderNow,
    });
  }

  // Frames all currently filtered vehicles and their active navigation destinations (or Home fallback).
  _fitMapToActiveItems(renderNow = true) {
    if (!this._data || !this._data.vehicles) return;
    this._mapFocusMode = 'all';
    const pts = [];
    const vehs = this._data.vehicles;
    const allKeys = this._vehicleKeys();
    const keys = this._activeFilter === 'both' ? allKeys : [this._activeFilter];
    for (const k of keys) {
      const v = vehs[k];
      if (!v) continue;
      if (typeof v.latitude === 'number' && typeof v.longitude === 'number') {
        pts.push({ lat: v.latitude, lon: v.longitude });
      }
      if (v.route && v.route.active && typeof v.route.destination_latitude === 'number') {
        pts.push({ lat: v.route.destination_latitude, lon: v.route.destination_longitude });
      }
    }
    if (this._data.home_zone && pts.length === 0) {
      pts.push({ lat: this._data.home_zone.latitude, lon: this._data.home_zone.longitude });
    }
    this._fitBoundsOnMap(pts, renderNow, 16);
  }

  // Frames the active vehicle navigation route using sampled OSRM geometry points.
  _fitActiveRouteOnMap() {
    if (!this._data || !this._data.vehicles) return;
    const vehs = this._data.vehicles;
    const allKeys = this._vehicleKeys();
    const preferredOrder = (this._mapFocusMode && vehs[this._mapFocusMode])
      ? [this._mapFocusMode, ...allKeys.filter((k) => k !== this._mapFocusMode)]
      : [...allKeys].reverse();
    for (const k of preferredOrder) {
      const v = vehs[k];
      if (v && v.route && v.route.active && typeof v.route.destination_latitude === 'number') {
        this._mapFocusMode = 'route';
        const pts = [
          { lat: v.latitude, lon: v.longitude },
          { lat: v.route.destination_latitude, lon: v.route.destination_longitude },
        ];
        if (Array.isArray(v.route.geometry) && v.route.geometry.length >= 2) {
          const step = Math.max(1, Math.floor(v.route.geometry.length / 8));
          for (let i = 0; i < v.route.geometry.length; i += step) {
            const g = v.route.geometry[i];
            if (Array.isArray(g) && g.length >= 2) pts.push({ lat: Number(g[0]), lon: Number(g[1]) });
          }
        }
        this._fitBoundsOnMap(pts, true, 16);
        this._updateMapToolbarActive();
        return;
      }
    }
    this._fitMapToActiveItems(true);
    this._updateMapToolbarActive();
  }

  _updateMapToolbarActive() {
    if (!this.shadowRoot) return;
    const btns = this.shadowRoot.querySelectorAll('.map-toolbar .map-tool-btn');
    btns.forEach((b) => {
      const act = b.getAttribute('data-action');
      const veh = b.getAttribute('data-vehicle');
      const isOn = (act === 'map-fit-all' && this._mapFocusMode === 'all')
        || (act === 'focus-map' && veh === this._mapFocusMode)
        || (act === 'map-fit-route' && this._mapFocusMode === 'route');
      b.classList.toggle('active-tool', isOn);
    });
  }

  // Centers tightly on a vehicle (zoom 17) or fits its active route, then scrolls the map into view.
  _focusVehicleOnMap(vKey, includeDestination = false) {
    if (!this._data || !this._data.vehicles || !this._data.vehicles[vKey]) return;
    const v = this._data.vehicles[vKey];
    if (typeof v.latitude !== 'number' || typeof v.longitude !== 'number') return;

    if (includeDestination && v.route && v.route.active && typeof v.route.destination_latitude === 'number') {
      this._mapFocusMode = 'route';
      const pts = [
        { lat: v.latitude, lon: v.longitude },
        { lat: v.route.destination_latitude, lon: v.route.destination_longitude },
      ];
      this._fitBoundsOnMap(pts, true, 16);
    } else {
      // Zoom tightly onto the selected vehicle at street level (zoom 17)
      this._mapFocusMode = vKey;
      this._pendingFitOpts = null;
      this._ensureMapEl().setCenter(v.latitude, v.longitude, 17);
    }
    this._updateMapToolbarActive();

    const mapEl = this.shadowRoot && this.shadowRoot.getElementById('vh-map-section');
    if (mapEl && mapEl.scrollIntoView) {
      mapEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // === Vehicle Cards, Top-Down Cabin Schematic & Map Canvas Rendering ===

  _formatTimeAgo(unixSec) {
    if (!unixSec) return 'Just now';
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - unixSec));
    if (diff < 45) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  // Renders the top-down SVG chassis (headlight style, 5- vs 7-seat cabin, charge LED) and 4-corner TPMS/door status.
  _buildTopDownCabinSvg(v) {
    const isSevenSeat = Number(v.seats || 5) >= 7 || Number(v.rows || 2) >= 3;
    const isJuniper = v.style === 'juniper' || Boolean(v.has_seat_cooling);
    const bodyStroke = v.exterior_hex || '#cbd5e1';
    const bodyFill = 'rgba(148, 163, 184, 0.16)';
    const tp = v.tpms || {};
    const op = v.openings || {};
    const fmtPsi = (val) => (val !== null && val !== undefined ? `${val} psi` : '41.0 psi');
    const psiColor = (val) => {
      if (!val) return '#38bdf8';
      return val < 36.0 ? '#f59e0b' : '#34d399';
    };

    return `
      <div class="cabin-schematic-wrap">
        <div class="cabin-schematic-header">
          <div>
            <div class="cabin-title">🪑 ${v.interior || (isSevenSeat ? '7-Seater Interior (3-Row)' : '5-Seater Interior (2-Row)')}</div>
            <div class="cabin-sub">Recommended Tire Pressure: ${tp.recommended_psi || 42.0} PSI · Odometer: ${(v.odometer_mi || 0).toLocaleString()} mi</div>
          </div>
          <span class="cabin-badge">${v.wheels || '19" Aero Wheels'}</span>
        </div>

        <div class="cabin-grid">
          <!-- Front Left Tire -->
          <div class="tpms-box fl">
            <span class="tpms-corner">FRONT LEFT</span>
            <span class="tpms-val" style="color:${psiColor(tp.fl)}">${fmtPsi(tp.fl)}</span>
            <span class="tpms-door">${op.front_left_door ? '🔓 Door Open' : '🔒 Door Closed'}</span>
          </div>

          <!-- Top-Down Chassis + Seats SVG -->
          <div class="chassis-svg-box">
            <svg viewBox="0 0 220 360" class="chassis-svg">
              <!-- Outer Body -->
              <rect x="35" y="18" width="150" height="324" rx="46" ry="46" fill="${bodyFill}" stroke="${bodyStroke}" stroke-width="2.5"/>
              <!-- Front Lightbar vs Classic Swept Headlights -->
              ${isJuniper
                ? `<path d="M 52 28 Q 110 17 168 28" fill="none" stroke="#e0f2fe" stroke-width="4" stroke-linecap="round"/>`
                : `<path d="M 48 36 Q 62 24 78 28" fill="none" stroke="#bae6fd" stroke-width="3.5" stroke-linecap="round"/>
                   <path d="M 172 36 Q 158 24 142 28" fill="none" stroke="#bae6fd" stroke-width="3.5" stroke-linecap="round"/>`
              }
              <!-- Frunk label -->
              <text x="110" y="56" text-anchor="middle" fill="${op.frunk ? '#fbbf24' : '#94a3b8'}" font-size="10" font-weight="700">FRUNK ${op.frunk ? '(OPEN)' : ''}</text>

              <!-- Panoramic Glass Roof / Cabin Frame -->
              <rect x="48" y="74" width="124" height="214" rx="24" ry="24" fill="rgba(9, 13, 24, 0.82)" stroke="rgba(255,255,255,0.18)" stroke-width="1.5"/>

              <!-- Row 1: Bucket Seats (Driver + Passenger) -->
              <g class="white-seats-row1">
                <rect x="58" y="96" width="44" height="52" rx="12" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/>
                <rect x="64" y="88" width="32" height="12" rx="6" fill="#e2e8f0"/>
                <rect x="118" y="96" width="44" height="52" rx="12" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/>
                <rect x="124" y="88" width="32" height="12" rx="6" fill="#e2e8f0"/>
                ${isJuniper ? `
                  <text x="80" y="126" text-anchor="middle" fill="#0284c7" font-size="8" font-weight="800">❄/♨</text>
                  <text x="140" y="126" text-anchor="middle" fill="#0284c7" font-size="8" font-weight="800">❄/♨</text>
                ` : `
                  <text x="80" y="126" text-anchor="middle" fill="#475569" font-size="8" font-weight="700">ROW 1</text>
                  <text x="140" y="126" text-anchor="middle" fill="#475569" font-size="8" font-weight="700">ROW 1</text>
                `}
              </g>

              <!-- Row 2: 3-Across Bench Seats -->
              <g class="white-seats-row2">
                <rect x="56" y="164" width="34" height="46" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
                <rect x="93" y="164" width="34" height="46" rx="9" fill="#f1f5f9" stroke="#cbd5e1" stroke-width="1.2"/>
                <rect x="130" y="164" width="34" height="46" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
                <text x="110" y="191" text-anchor="middle" fill="#334155" font-size="8" font-weight="800">2ND ROW (3)</text>
              </g>

              <!-- Row 3 (7-Seater Only) vs Expanded Cargo (5-Seater) -->
              ${isSevenSeat ? `
                <g class="white-seats-row3">
                  <rect x="64" y="224" width="42" height="40" rx="9" fill="#f8fafc" stroke="#93c5fd" stroke-width="1.5"/>
                  <rect x="114" y="224" width="42" height="40" rx="9" fill="#f8fafc" stroke="#93c5fd" stroke-width="1.5"/>
                  <text x="110" y="248" text-anchor="middle" fill="#1e40af" font-size="8" font-weight="800">3RD ROW (2)</text>
                </g>
              ` : `
                <g class="cargo-5seat">
                  <rect x="60" y="222" width="100" height="48" rx="10" fill="rgba(255,255,255,0.04)" stroke="rgba(255,255,255,0.12)" stroke-dasharray="4,3"/>
                  <text x="110" y="250" text-anchor="middle" fill="#94a3b8" font-size="9" font-weight="700">5-SEAT CARGO BAY</text>
                </g>
              `}

              <!-- Rear Trunk & Charge Port Indicator -->
              <text x="110" y="314" text-anchor="middle" fill="${op.trunk ? '#fbbf24' : '#94a3b8'}" font-size="10" font-weight="700">TRUNK ${op.trunk ? '(OPEN)' : ''}</text>
              <!-- Left Rear Charge Port LED -->
              <circle cx="35" cy="285" r="6" fill="${v.is_charging ? '#10b981' : (v.is_on_charger ? '#38bdf8' : '#475569')}" stroke="#0f172a" stroke-width="2"/>
            </svg>
          </div>

          <!-- Front Right Tire -->
          <div class="tpms-box fr">
            <span class="tpms-corner">FRONT RIGHT</span>
            <span class="tpms-val" style="color:${psiColor(tp.fr)}">${fmtPsi(tp.fr)}</span>
            <span class="tpms-door">${op.front_right_door ? '🔓 Door Open' : '🔒 Door Closed'}</span>
          </div>

          <!-- Rear Left Tire -->
          <div class="tpms-box rl">
            <span class="tpms-corner">REAR LEFT</span>
            <span class="tpms-val" style="color:${psiColor(tp.rl)}">${fmtPsi(tp.rl)}</span>
            <span class="tpms-door">${v.is_on_charger ? '🔌 Charge Port Latched' : (op.charge_port ? '⚡ Port Open' : '⚡ Port Closed')}</span>
          </div>

          <!-- Rear Right Tire -->
          <div class="tpms-box rr">
            <span class="tpms-corner">REAR RIGHT</span>
            <span class="tpms-val" style="color:${psiColor(tp.rr)}">${fmtPsi(tp.rr)}</span>
            <span class="tpms-door">${op.windows_open ? '🪟 Windows Vent' : '🪟 Windows Closed'}</span>
          </div>
        </div>
      </div>
    `;
  }

  // Builds an individual vehicle card (hero/cabin toggle, battery & charger banner, GPS/nav telemetry, quick controls).
  _buildVehicleCardHtml(v) {
    if (!v) return '';
    const cardAccent = v.accent_hex || v.exterior_hex || '#38bdf8';
    const isPinging = Boolean(this._pinging[v.id] || this._pinging.both);
    const batt = v.battery_level || 0;
    const limit = v.charge_limit_soc || 80;
    const battColor = batt >= 50 ? 'linear-gradient(90deg, #10b981, #34d399)'
      : (batt >= 25 ? 'linear-gradient(90deg, #f59e0b, #fbbf24)' : 'linear-gradient(90deg, #ef4444, #f87171)');

    let chargerBadgeClass = 'unplugged';
    let chargerIcon = '🔋';
    let chargerTitle = 'NOT ON CHARGER · UNPLUGGED';
    let chargerDetail = `Last Charge Session: +${v.charge_energy_added_kwh || 0} kWh (+${v.charge_miles_added || 0} mi)`;

    if (v.is_charging) {
      chargerBadgeClass = 'charging';
      chargerIcon = '⚡';
      chargerTitle = v.on_wall_connector ? 'ON CHARGER · GARAGE WALL CONNECTOR' : 'ON CHARGER · ACTIVELY CHARGING';
      const hrs = Math.floor((v.minutes_to_full_charge || 0) / 60);
      const mins = (v.minutes_to_full_charge || 0) % 60;
      const timeStr = (hrs > 0 || mins > 0) ? ` · ${hrs > 0 ? `${hrs}h ` : ''}${mins}m to ${limit}%` : '';
      chargerDetail = `${v.charger_power_kw} kW (${v.charge_rate_mph} mph) · ${v.charger_voltage}V / ${v.charger_amps}A${timeStr}`;
    } else if (v.is_on_charger) {
      chargerBadgeClass = 'plugged';
      chargerIcon = '🔌';
      chargerTitle = v.on_wall_connector
        ? `ON CHARGER · PLUGGED INTO WALL CONNECTOR (${v.charging_state.toUpperCase()})`
        : `ON CHARGER · CABLE CONNECTED (${v.charging_state.toUpperCase()})`;
      chargerDetail = `Target Limit: ${limit}% · Session Added: +${v.charge_energy_added_kwh || 0} kWh (+${v.charge_miles_added || 0} mi)`;
    }

    const rt = v.route || {};
    const showCabin = Boolean(this._cabinView[v.id]);

    return `
      <div class="vehicle-card" style="border-top:3px solid ${cardAccent};">
        <!-- Card Header -->
        <div class="vc-header">
          <div class="vc-title-group">
            <div class="vc-eyebrow">
              <span class="color-dot" style="background:${v.exterior_hex}"></span>
              <span>${v.model_year} TESLA MODEL Y · ${v.exterior_color.toUpperCase()}</span>
            </div>
            <h2 class="vc-name">${v.name}</h2>
            <div class="vc-spec-pills">
              <span class="spec-pill highlight">${v.trim_badge}</span>
              <span class="spec-pill white-int">🤍 ${v.seats}-Seater White Interior</span>
              <span class="spec-pill">${v.wheels}</span>
            </div>
          </div>
          <div class="vc-status-badges">
            <span class="status-pill ${v.is_awake ? 'awake' : 'asleep'}">
              <span class="pulse-dot"></span>
              ${v.is_awake ? 'Online' : 'Asleep'}
            </span>
            <span class="gear-badge" title="Shift State">${v.shift_state || 'P'}</span>
          </div>
        </div>

        <!-- Studio Hero Render + Interactive Schematic Switcher -->
        <div class="vc-hero-box">
          ${!showCabin ? `
            <img class="vc-hero-img" src="${v.hero_image}" alt="${v.name}" loading="eager" />
            <div class="vc-hero-overlay-top">
              <span class="hero-chip">${v.locked ? '🔒 Locked' : '🔓 Unlocked'}</span>
              <span class="hero-chip">🌡️ Cabin ${v.inside_temp_f}°F · Out ${v.outside_temp_f}°F</span>
              <span class="hero-chip">🛞 TPMS ${v.tpms && v.tpms.fl ? `${v.tpms.fl} psi` : 'OK'}</span>
            </div>
          ` : this._buildTopDownCabinSvg(v)}
          <div class="vc-hero-overlay-bottom">
            <button class="hero-toggle-btn" data-action="toggle-cabin" data-vehicle="${v.id}">
              ${showCabin ? '🚘 Show Studio Exterior View' : `🪑 View ${v.seats}-Seat White Interior & Tire Pressures`}
            </button>
          </div>
        </div>

        <!-- Battery & Charger Section -->
        <div class="vc-battery-section">
          <div class="batt-top-row">
            <div class="batt-main-numbers">
              <span class="batt-pct">${batt}<small>%</small></span>
              <span class="batt-range">${v.battery_range} <small>mi range</small></span>
            </div>
            <div class="batt-limit-info">
              <span>Charge Limit: <strong>${limit}%</strong></span>
            </div>
          </div>

          <div class="batt-bar-track">
            <div class="batt-bar-fill ${v.is_charging ? 'charging-anim' : ''}"
              style="width:${Math.min(100, Math.max(0, batt))}%; background:${battColor}"></div>
            <div class="batt-limit-marker" style="left:${Math.min(100, Math.max(0, limit))}%"
              title="Charge Limit ${limit}%"></div>
          </div>

          <!-- Charger Status Banner -->
          <div class="charger-banner ${chargerBadgeClass}">
            <div class="cb-icon">${chargerIcon}</div>
            <div class="cb-text">
              <div class="cb-title">${chargerTitle}</div>
              <div class="cb-detail">${chargerDetail}</div>
            </div>
            <div class="cb-actions">
              <button class="cb-btn" data-action="control" data-vehicle="${v.id}" data-op="charge_port_toggle" data-label="Charge Port Door">
                ${v.charge_port_door_open ? 'Close Port' : 'Open Port'}
              </button>
              ${v.is_on_charger ? `
                <button class="cb-btn primary" data-action="control" data-vehicle="${v.id}" data-op="charge_toggle" data-label="${v.is_charging ? 'Stop Charging' : 'Start Charging'}">
                  ${v.is_charging ? '⏸ Stop' : '⚡ Charge'}
                </button>
              ` : ''}
            </div>
          </div>
        </div>

        <!-- Location, Ping & Destination Telemetry Box -->
        <div class="vc-location-section">
          <div class="loc-header-row">
            <div class="loc-zone-info">
              <span class="loc-zone-badge ${v.at_home ? 'at-home' : (v.location_zone && v.location_zone !== 'Away' && v.location_zone !== 'Driving' ? 'at-zone' : 'away')}">
                ${v.location_zone === 'Driving' ? `🛣️ Driving · ${v.speed_mph} mph` : (v.at_home ? '🏠 Parked at Home' : (v.location_zone && v.location_zone !== 'Away' ? `💼 Parked at ${v.location_zone}` : `📍 Away (${v.distance_from_home_mi} mi from Home)`))}
              </span>
              <span class="loc-ping-age">Pinged ${this._formatTimeAgo(v.last_ping_at)}</span>
            </div>
            <div class="loc-action-btns">
              <button class="ping-btn ${isPinging ? 'loading' : ''}" data-action="ping" data-vehicle="${v.id}">
                ${isPinging ? '📡 Pinging GPS...' : '📍 Ping Location'}
              </button>
              <button class="map-focus-btn" data-action="focus-map" data-vehicle="${v.id}">
                🗺️ Show on Map
              </button>
            </div>
          </div>

          <div class="loc-address-line">
            <span class="loc-pin-icon">📍</span>
            <div class="loc-addr-text">
              <strong>Current Location:</strong> ${v.address}
              <div class="loc-coords">${v.latitude.toFixed(5)}, ${v.longitude.toFixed(5)} · Heading ${v.heading}° (${v.heading_cardinal}) · ${(v.odometer_mi || 0).toLocaleString()} mi</div>
            </div>
          </div>

          <!-- Active Destination alongside Current Location -->
          <div class="dest-box ${rt.active ? 'active-route' : 'no-route'}">
            ${rt.active ? `
              <div class="dest-active-header">
                <div class="dest-title-wrap">
                  <span class="dest-flag">🏁</span>
                  <div>
                    <div class="dest-label">ACTIVE TESLA NAVIGATION DESTINATION</div>
                    <div class="dest-name">${rt.destination_name}</div>
                    <div class="dest-addr">${rt.destination_address || ''}</div>
                  </div>
                </div>
              </div>
              <div class="dest-metrics-row">
                <div class="dest-metric">
                  <span class="dm-label">DISTANCE</span>
                  <span class="dm-val">${rt.miles_to_arrival} mi</span>
                </div>
                <div class="dest-metric">
                  <span class="dm-label">DRIVE TIME / ETA</span>
                  <span class="dm-val">${rt.minutes_to_arrival} min <small>(${rt.eta_formatted || 'ETA'})</small></span>
                </div>
                <div class="dest-metric">
                  <span class="dm-label">ARRIVAL BATTERY</span>
                  <span class="dm-val" style="color:${(rt.arrival_soc || 0) >= 20 ? '#34d399' : '#f59e0b'}">${rt.arrival_soc}%</span>
                </div>
              </div>
            ` : `
              <div class="dest-idle-row">
                <div>
                  <div class="dest-idle-title">🏁 Active Destination: None (${v.location_zone === 'Driving' ? 'Driving · No Nav Route Set' : 'Parked'})</div>
                  <div class="dest-idle-sub">Automatically displays ${v.owner}’s destination, route, ETA &amp; arrival battery % whenever Tesla Navigation is active.</div>
                </div>
              </div>
            `}
          </div>
        </div>

        <!-- 1-Tap Quick Vehicle Controls -->
        <div class="vc-controls-grid">
          <button class="vc-ctrl-btn ${v.locked ? 'active-lock' : 'warn'}"
            data-action="control" data-vehicle="${v.id}" data-op="${v.locked ? 'unlock' : 'lock'}"
            data-label="${v.locked ? 'Unlock Doors' : 'Lock Doors'}">
            <span class="ctrl-ic">${v.locked ? '🔒' : '🔓'}</span>
            <span class="ctrl-lbl">${v.locked ? 'Locked' : 'Unlocked'}</span>
          </button>
          <button class="vc-ctrl-btn ${v.climate_on ? 'active-climate' : ''}"
            data-action="control" data-vehicle="${v.id}" data-op="climate_toggle"
            data-label="${v.climate_on ? 'Turn Off Climate' : 'Start Climate'}">
            <span class="ctrl-ic">❄️</span>
            <span class="ctrl-lbl">${v.climate_on ? `On (${v.target_temp_f}°F)` : `Climate (${v.inside_temp_f}°F)`}</span>
          </button>
          <button class="vc-ctrl-btn ${v.defrost_on ? 'active-defrost' : ''}"
            data-action="control" data-vehicle="${v.id}" data-op="defrost_toggle"
            data-label="Toggle Max Defrost">
            <span class="ctrl-ic">♨️</span>
            <span class="ctrl-lbl">${v.defrost_on ? 'Defrost On' : 'Defrost'}</span>
          </button>
          <button class="vc-ctrl-btn"
            data-action="control" data-vehicle="${v.id}" data-op="flash_lights"
            data-label="Flash Headlights">
            <span class="ctrl-ic">💡</span>
            <span class="ctrl-lbl">Flash</span>
          </button>
          <button class="vc-ctrl-btn"
            data-action="control" data-vehicle="${v.id}" data-op="honk_horn"
            data-label="Honk Horn">
            <span class="ctrl-ic">📢</span>
            <span class="ctrl-lbl">Honk</span>
          </button>
        </div>
      </div>
    `;
  }

  // Populates <hub-slippy-map> with Home/custom geofence circles, active route polylines, destination flags, and vehicle pins.
  _renderMapCanvas() {
    if (!this._data || !this._data.vehicles) return;
    const mapEl = this._ensureMapEl();
    mapEl.configure({ mapStyle: this._mapStyle });

    const esc = (s) => (window.HubCore && window.HubCore.esc ? window.HubCore.esc(s) : String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const hz = this._data.home_zone || {
      latitude: Number(window.HubProfile && window.HubProfile.getEnv('home_lat', 0)) || 39.8283,
      longitude: Number(window.HubProfile && window.HubProfile.getEnv('home_lon', 0)) || -98.5795,
      address: (window.HubProfile && window.HubProfile.getHousehold('home_address_label')) || 'Home',
    };
    const vehs = this._data.vehicles;
    const allKeys = this._vehicleKeys();
    const keys = this._activeFilter === 'both' ? allKeys : [this._activeFilter];
    const anyAtHome = keys.some((k) => vehs[k] && vehs[k].at_home);

    const zones = [];
    const polylines = [];
    const markers = [];

    zones.push({
      lat: hz.latitude,
      lon: hz.longitude,
      radiusM: hz.radius_m || 100,
      fill: 'rgba(56, 189, 248, 0.10)',
      stroke: 'rgba(56, 189, 248, 0.52)',
      strokeWidth: 1.5,
      dasharray: '5,4',
      minPx: 12,
    });

    markers.push({
      lat: hz.latitude,
      lon: hz.longitude,
      zIndex: 12,
      clickable: true,
      className: 'home-marker',
      title: `Home · ${hz.address || 'Home'}`,
      html: `<div class="hm-dot">🏠</div>${!anyAtHome ? '<div class="hm-label">Home</div>' : ''}`,
      onClick: () => this._focusZone(hz.latitude, hz.longitude, hz.radius_m || 100, 'Home'),
    });

    const customZones = Array.isArray(this._data.zones)
      ? this._data.zones.filter((zn) => zn && !zn.is_home && typeof zn.latitude === 'number' && typeof zn.longitude === 'number')
      : [];
    for (const zn of customZones) {
      const isWork = /work|briefcase/i.test(`${zn.name || ''} ${zn.icon || ''}`);
      const zStroke = isWork ? '#34d399' : '#a78bfa';
      const zFill = isWork ? 'rgba(16, 185, 129, 0.14)' : 'rgba(167, 139, 250, 0.14)';
      const zIcon = isWork ? '💼' : '📍';
      const carParkedInZone = keys.some((k) => vehs[k] && vehs[k].zone_id && vehs[k].zone_id === zn.id);

      zones.push({
        lat: zn.latitude,
        lon: zn.longitude,
        radiusM: zn.radius_m || 150,
        fill: zFill,
        stroke: zStroke,
        strokeWidth: 1.8,
        dasharray: '6,4',
        minPx: 10,
      });
      markers.push({
        lat: zn.latitude,
        lon: zn.longitude,
        zIndex: 13,
        clickable: true,
        className: 'zone-marker',
        title: `${zn.name} · ${Math.round(zn.radius_m || 150)}m zone`,
        html: `<div class="zm-dot" style="border-color:${zStroke}">${zIcon}</div>${!carParkedInZone ? `<div class="zm-label" style="border-color:${zStroke}">${esc(zn.name)}</div>` : ''}`,
        onClick: () => this._focusZone(zn.latitude, zn.longitude, zn.radius_m || 150, zn.name),
      });
    }

    // Track when multiple visible cars are parked at Home so markers can be vertically separated at lower zooms
    const bothAtHome = keys.filter((k) => vehs[k] && vehs[k].at_home).length >= 2;

    keys.forEach((k, idx) => {
      const v = vehs[k];
      if (!v || typeof v.latitude !== 'number' || typeof v.longitude !== 'number') return;
      const isFirst = idx === 0;
      const isFocused = this._mapFocusMode === k;
      const isDeemphasized = Boolean(this._mapFocusMode && !['all', 'route', 'manual'].includes(this._mapFocusMode) && !isFocused);
      const color = v.exterior_hex || (isFirst ? '#cbd5e1' : '#3b82f6');
      const routeColor = v.accent_hex || (isFirst ? '#38bdf8' : '#60a5fa');
      const badgeBg = isFirst
        ? 'linear-gradient(135deg, #334155, #475569)'
        : 'linear-gradient(135deg, #1d4ed8, #2563eb)';

      const rt = v.route || {};
      if (rt.active && typeof rt.destination_latitude === 'number' && typeof rt.destination_longitude === 'number') {
        const geom = Array.isArray(rt.geometry) && rt.geometry.length >= 2
          ? rt.geometry
          : [[v.latitude, v.longitude], [rt.destination_latitude, rt.destination_longitude]];
        polylines.push({
          points: geom,
          casingColor: 'rgba(15, 23, 42, 0.72)',
          casingWidth: 8,
          color: routeColor,
          width: 4,
          dasharray: '8,6',
        });

        // Orient destination pill away from the vehicle's latitude to reduce marker overlap
        const destLabelAbove = Number(v.latitude) <= Number(rt.destination_latitude);
        const destTrimmed = String(rt.destination_name || 'Destination').trim();
        const lowerDest = destTrimmed.toLowerCase();
        let shortDestName = destTrimmed;
        for (const suffix of [' school', ' center', ' plaza']) {
          if (lowerDest.endsWith(suffix)) {
            shortDestName = destTrimmed.slice(0, -suffix.length).trim();
            break;
          }
        }
        const shortEta = rt.minutes_to_arrival !== undefined ? `${Math.round(Number(rt.minutes_to_arrival))}m` : '';

        markers.push({
          lat: rt.destination_latitude,
          lon: rt.destination_longitude,
          zIndex: 25,
          className: `dest-marker ${destLabelAbove ? 'label-top' : 'label-bottom'} ${isDeemphasized ? 'muted-marker' : ''}`,
          title: `${v.owner}’s Destination: ${rt.destination_name} (${rt.miles_to_arrival} mi · ${rt.minutes_to_arrival} min · ${rt.arrival_soc}% SOC)`,
          html: `
            <div class="dm-pin" style="border-color:${routeColor}">🏁</div>
            <div class="dm-pill" style="border-color:${routeColor}">
              <span class="dm-pill-name">${esc(shortDestName)}</span>
              ${shortEta ? `<span class="dm-pill-eta">${esc(shortEta)}</span>` : ''}
            </div>
          `,
        });
      }

      const speedTag = v.location_zone === 'Driving' && Number(v.speed_mph || 0) > 0
        ? `<span class="cm-spd">${esc(v.speed_mph)} mph</span>`
        : '';
      const zIdx = isFocused ? 34 : (22 + idx);

      markers.push({
        lat: v.latitude,
        lon: v.longitude,
        zIndex: zIdx,
        clickable: true,
        // Separate stacked pins vertically when two cars are parked at Home below street-level zoom
        offset: (z) => ({ x: 0, y: (bothAtHome && z < 18) ? (isFirst ? -26 : 26) : 0 }),
        className: `car-marker ${isFocused ? 'focused-marker' : ''} ${isDeemphasized ? 'muted-marker' : ''} ${this._pinging[k] || this._pinging.both ? 'pinging' : ''}`,
        title: `${v.name} · ${v.battery_level}% · ${v.location_zone === 'Driving' ? `${v.speed_mph} mph ${v.heading_cardinal}` : (v.at_home ? 'Parked at Home' : v.address)}`,
        html: `
          <div class="cm-pill" style="background:${badgeBg}">
            <span class="cm-dot" style="background:${color}"></span>
            <span class="cm-name">${esc(v.owner || v.short_name || v.name)}</span>
            <span class="cm-batt">${esc(v.battery_level)}%</span>
            ${speedTag}
            ${v.is_on_charger ? '<span class="cm-plug" title="On Charger">⚡</span>' : ''}
          </div>
          <div class="cm-pin-tip" style="border-top-color:${isFirst ? '#475569' : '#2563eb'}"></div>
        `,
        onClick: () => this._focusVehicleOnMap(k, false),
      });
    });

    mapEl.setData({ polylines, zones, markers });
    if (this._pendingFitOpts && this._mapFocusMode === 'all') {
      const { points, maxZoom } = this._pendingFitOpts;
      this._pendingFitOpts = null;
      this._fitBoundsOnMap(points, true, maxZoom);
    }
  }

  // Rebuilds topbar, Wall Connector/Powerwall strip, vehicle grid, and map container while keeping <hub-slippy-map> mounted.
  _updateUI() {
    if (!this.shadowRoot) return;
    const root = this.shadowRoot.getElementById('vh-content');
    if (!root) return;

    if (!this._data || !this._data.vehicles) {
      root.innerHTML = `
        <div class="vh-loading-state">
          <div class="spinner"></div>
          <div>Loading Vehicle Fleet Telemetry...</div>
        </div>
      `;
      return;
    }

    const vehs = this._data.vehicles;
    const allKeys = this._vehicleKeys();
    const allVehicles = allKeys.map((k) => vehs[k]).filter(Boolean);
    const wc = this._data.wall_connector || {};
    const pw = this._data.powerwall || {};
    const anyPinging = Boolean(this._pinging.both || allKeys.some((k) => this._pinging[k]));

    const visibleVehicles = this._activeFilter === 'both'
      ? allVehicles
      : (vehs[this._activeFilter] ? [vehs[this._activeFilter]] : allVehicles);

    root.innerHTML = `
      <!-- Top Fleet Header -->
      <div class="vh-topbar">
        <div class="vh-brand">
          <div class="vh-logo">⚡</div>
          <div>
            <h1 class="vh-title">Vehicle Fleet &amp; Charger Hub</h1>
            <div class="vh-subtitle">Live Battery, Wall Connector Status, GPS Ping &amp; Active Destination Map</div>
          </div>
        </div>

        <div class="vh-filter-tabs">
          <button class="filter-tab ${this._activeFilter === 'both' ? 'active' : ''}" data-action="set-filter" data-filter="both">
            🚘 All Vehicles (${allVehicles.length})
          </button>
          ${allVehicles.map((v) => `
            <button class="filter-tab ${this._activeFilter === v.id ? 'active' : ''}" data-action="set-filter" data-filter="${v.id}">
              <span class="tab-dot" style="background:${v.exterior_hex || '#38bdf8'}"></span>
              ${v.short_name || v.name} (${v.battery_level != null ? v.battery_level : '--'}%)
            </button>
          `).join('')}
        </div>

        <div class="vh-global-actions">
          <button class="global-ping-btn ${anyPinging ? 'loading' : ''}" data-action="ping" data-vehicle="both">
            ${anyPinging ? '📡 Pinging Fleet GPS...' : '📡 Ping All Locations'}
          </button>
        </div>
      </div>

      <!-- Garage Wall Connector & Home Powerwall 3 Summary Strip -->
      <div class="energy-strip">
        <div class="wc-card ${wc.vehicle_connected ? 'connected' : ''}">
          <div class="wc-left">
            <div class="wc-icon">${wc.contactor_closed ? '⚡' : '🔌'}</div>
            <div>
              <div class="wc-eyebrow">GARAGE TESLA WALL CONNECTOR · GEN 3 UNIVERSAL</div>
              <div class="wc-status-line">
                <strong>${wc.contactor_closed ? `Actively Charging (${wc.power_kw} kW)` : (wc.vehicle_connected ? `Vehicle Connected (${wc.connected_vehicle_name || 'Plugged In'})` : 'Standby · No Vehicle Plugged In')}</strong>
              </div>
            </div>
          </div>
          <div class="wc-metrics">
            <div class="wc-stat">
              <span class="wcs-lbl">GRID VOLTAGE</span>
              <span class="wcs-val">${wc.grid_voltage} V</span>
            </div>
            <div class="wc-stat">
              <span class="wcs-lbl">LAST SESSION</span>
              <span class="wcs-val">+${wc.session_energy_kwh} kWh</span>
            </div>
            <div class="wc-stat">
              <span class="wcs-lbl">LIFETIME CHARGED</span>
              <span class="wcs-val">${(wc.lifetime_energy_kwh || 0).toLocaleString()} kWh</span>
            </div>
            <div class="wc-stat">
              <span class="wcs-lbl">HANDLE TEMP</span>
              <span class="wcs-val">${wc.handle_temp_f}°F</span>
            </div>
          </div>
        </div>

        <div class="pw-card">
          <div class="pw-left">
            <div class="pw-icon">🔋</div>
            <div>
              <div class="wc-eyebrow">HOME POWERWALL 3</div>
              <div class="wc-status-line">
                <strong>${pw.percentage_charged}% Charged</strong>
                <span class="pw-sub">(${pw.backup_reserve}% Backup Reserve)</span>
              </div>
            </div>
          </div>
          <div class="pw-metrics">
            <div class="wc-stat">
              <span class="wcs-lbl">HOME LOAD</span>
              <span class="wcs-val">${pw.load_power_kw} kW</span>
            </div>
            <div class="wc-stat">
              <span class="wcs-lbl">SOLAR</span>
              <span class="wcs-val">${pw.solar_power_kw} kW</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Vehicle Cards Grid -->
      <div class="vehicles-grid ${visibleVehicles.length <= 1 ? 'single-vehicle' : ''}">
        ${visibleVehicles.length
          ? visibleVehicles.map((v) => this._buildVehicleCardHtml(v)).join('')
          : `<div class="vehicle-card" style="text-align:center;padding:28px;"><div style="font-size:15px;font-weight:800;color:#f8fafc;">No Vehicles Configured Yet</div><div style="font-size:12.5px;color:#94a3b8;margin-top:6px;">Add your vehicle entity prefixes in <code>/config/home_hub_profile.json</code> (see <code>config/home_hub_profile.example.json</code>).</div></div>`}
      </div>

      <!-- Interactive Live GPS & Destination Map Section -->
      <div class="map-section" id="vh-map-section">
        <div class="map-header">
          <h2 class="map-title">🗺️ Live Fleet Map</h2>
          <div class="map-toolbar">
            <button class="map-tool-btn ${this._mapFocusMode === 'all' ? 'active-tool' : ''}" data-action="map-fit-all">🚘 Fit All</button>
            ${allVehicles.map((v) => `
              <button class="map-tool-btn ${this._mapFocusMode === v.id ? 'active-tool' : ''}" data-action="focus-map" data-vehicle="${v.id}">🚘 ${v.owner || v.short_name || v.name}</button>
            `).join('')}
            ${allVehicles.some((v) => v && v.route && v.route.active) ? `
              <button class="map-tool-btn ${this._mapFocusMode === 'route' ? 'active-tool' : ''}" data-action="map-fit-route">🏁 Route</button>
            ` : ''}
            <button class="map-tool-btn" data-action="cycle-map-style">
              ${this._mapStyle === 'dark' ? '🌙 Night' : (this._mapStyle === 'street' ? '🗺️ Street' : '🛰️ Satellite')}
            </button>
          </div>
        </div>

        <!-- Interactive Slippy Map Viewport (<hub-slippy-map>) -->
        <div id="vh-map-slot" style="width:100%;min-width:0;"></div>

        <!-- Clean Below-Map Active Trip & Legend Strip (never covers the map!) -->
        <div class="map-footer-bar">
          ${visibleVehicles.filter((v) => v && v.route && v.route.active).map((v) => `
            <button class="map-trip-pill" data-action="map-fit-route" title="Fit active route on map">
              <span class="l-dot" style="background:${v.exterior_hex || '#38bdf8'}"></span>
              <strong>${v.owner || v.short_name || v.name}</strong> → 🏁 ${v.route.destination_name}
              <span class="mtp-meta">${v.route.miles_to_arrival} mi · ${v.route.minutes_to_arrival} min (${v.route.eta_formatted || 'ETA'}) · 🔋 ${v.route.arrival_soc}%</span>
            </button>
          `).join('')}
          <div class="map-legend-inline">
            ${allVehicles.map((v) => `<span class="legend-item"><span class="l-dot" style="background:${v.exterior_hex || '#38bdf8'}"></span> ${v.owner || v.short_name || v.name}</span>`).join('')}
            <span class="legend-item">🏁 Dest</span>
            <span class="legend-item">🏠 Home</span>
            <span class="legend-item">💼 Work</span>
          </div>
        </div>
      </div>
    `;

    const mapSlot = root.querySelector('#vh-map-slot');
    if (mapSlot) {
      mapSlot.appendChild(this._ensureMapEl());
    }
    this._renderMapCanvas();
    this._bindDynamicEvents();
  }

  // === Event Delegation, Static Shadow DOM Shell & Card Registration ===

  // Binds input and Enter-key handlers to the destination search field once per rendered element.
  _bindDynamicEvents() {
    if (!this.shadowRoot) return;
    const inputEl = this.shadowRoot.getElementById('vh-dest-input');
    if (inputEl && !inputEl._inputBound) {
      inputEl._inputBound = true;
      inputEl.addEventListener('input', (e) => {
        this._destQuery = e.target.value;
      });
      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void this._setDestination(false);
        }
      });
    }
  }

  // Single delegated Shadow DOM click dispatcher for fleet filters, pings, map focus, and vehicle controls.
  _handleClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const vehicle = btn.getAttribute('data-vehicle') || '';

    if (action === 'set-filter') {
      this._activeFilter = btn.getAttribute('data-filter') || 'both';
      if (this._activeFilter !== 'both') {
        this._destTargetVehicle = this._activeFilter;
      }
      this._updateUI();
      this._fitMapToActiveItems();
    } else if (action === 'ping') {
      void this._pingVehicle(vehicle || 'both');
    } else if (action === 'focus-map') {
      this._focusVehicleOnMap(vehicle || this._firstVehicleKey(), false);
    } else if (action === 'focus-zone') {
      const zLat = Number.parseFloat(btn.getAttribute('data-lat'));
      const zLon = Number.parseFloat(btn.getAttribute('data-lon'));
      const zRad = Number.parseFloat(btn.getAttribute('data-radius') || '150');
      const zName = btn.getAttribute('data-name') || 'Zone';
      this._focusZone(zLat, zLon, zRad, zName);
    } else if (action === 'map-fit-all') {
      this._fitMapToActiveItems(true);
      this._updateMapToolbarActive();
    } else if (action === 'map-fit-route') {
      this._fitActiveRouteOnMap();
    } else if (action === 'cycle-map-style') {
      this._ensureMapEl().cycleStyle();
    } else if (action === 'toggle-cabin') {
      this._cabinView[vehicle] = !this._cabinView[vehicle];
      this._updateUI();
    } else if (action === 'set-limit') {
      const pct = btn.getAttribute('data-value') || '80';
      void this._sendControl(vehicle, 'set_charge_limit', pct, `Charge Limit ${pct}%`);
    } else if (action === 'control') {
      const op = btn.getAttribute('data-op') || '';
      const lbl = btn.getAttribute('data-label') || op;
      void this._sendControl(vehicle, op, '', lbl);
    } else if (action === 'select-dest-veh') {
      this._destTargetVehicle = vehicle || this._firstVehicleKey();
      this._updateUI();
    } else if (action === 'plan-dest-for') {
      this._destTargetVehicle = vehicle || this._firstVehicleKey();
      this._updateUI();
      const inp = this.shadowRoot && this.shadowRoot.getElementById('vh-dest-input');
      if (inp) {
        inp.focus();
        inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } else if (action === 'plot-dest') {
      void this._setDestination(false);
    } else if (action === 'send-dest-car') {
      void this._setDestination(true);
    } else if (action === 'preset-dest') {
      const q = btn.getAttribute('data-query') || '';
      this._destQuery = q;
      void this._setDestination(false, q);
    } else if (action === 'clear-dest') {
      void this._clearDestination(vehicle);
    }
  }

  // Mounts the static Shadow DOM stylesheet and container shell once.
  _render() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          min-height: 100vh;
          background: radial-gradient(circle at 15% 0%, #131c31 0%, #090d16 55%, #060911 100%);
          color: #f8fafc;
          font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Segoe UI', Roboto, sans-serif;
          box-sizing: border-box;
          padding: 18px 22px 48px;
          user-select: none;
        }
        :host([data-layout="mobile"]) {
          padding: 10px 10px 36px;
        }
        * {
          box-sizing: border-box;
        }

        .vh-container {
          max-width: 1460px;
          margin: 0 auto;
          display: flex;
          flex-direction: column;
          gap: 18px;
        }

        /* Top Bar */
        .vh-topbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 14px;
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 20px;
          padding: 16px 20px;
          backdrop-filter: blur(16px);
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
        }
        .vh-brand {
          display: flex;
          align-items: center;
          gap: 14px;
        }
        .vh-logo {
          width: 46px;
          height: 46px;
          border-radius: 14px;
          background: linear-gradient(135deg, #0284c7, #2563eb);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 23px;
          box-shadow: 0 6px 18px rgba(37, 99, 235, 0.4);
        }
        .vh-title {
          margin: 0;
          font-size: 20px;
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #f8fafc;
        }
        .vh-subtitle {
          font-size: 12.5px;
          color: #94a3b8;
          margin-top: 2px;
        }

        .vh-filter-tabs {
          display: flex;
          gap: 8px;
          background: rgba(9, 13, 22, 0.65);
          padding: 5px;
          border-radius: 14px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          flex-wrap: wrap;
        }
        .filter-tab {
          background: transparent;
          color: #94a3b8;
          border: none;
          padding: 8px 14px;
          border-radius: 10px;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 7px;
          transition: all 0.18s ease;
        }
        .filter-tab:hover {
          color: #f8fafc;
          background: rgba(255, 255, 255, 0.06);
        }
        .filter-tab.active {
          background: linear-gradient(135deg, #1e293b, #334155);
          color: #ffffff;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
        }
        .tab-dot {
          width: 9px;
          height: 9px;
          border-radius: 50%;
          display: inline-block;
        }

        .global-ping-btn {
          background: linear-gradient(135deg, #0ea5e9, #2563eb);
          color: #ffffff;
          border: none;
          padding: 10px 18px;
          border-radius: 13px;
          font-size: 13.5px;
          font-weight: 800;
          cursor: pointer;
          box-shadow: 0 6px 20px rgba(14, 165, 233, 0.35);
          transition: transform 0.15s ease, box-shadow 0.15s ease;
        }
        .global-ping-btn:hover {
          transform: translateY(-1px);
          box-shadow: 0 8px 24px rgba(14, 165, 233, 0.5);
        }
        .global-ping-btn.loading {
          opacity: 0.8;
          cursor: wait;
        }

        /* Garage Wall Connector & Powerwall Strip */
        .energy-strip {
          display: grid;
          grid-template-columns: 1.7fr 1fr;
          gap: 14px;
        }
        :host([data-layout="tablet"]) .energy-strip,
        :host([data-layout="mobile"]) .energy-strip {
          grid-template-columns: 1fr;
        }
        .wc-card, .pw-card {
          background: rgba(15, 23, 42, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 18px;
          padding: 14px 18px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 12px;
        }
        .wc-card.connected {
          border-color: rgba(16, 185, 129, 0.45);
          background: linear-gradient(135deg, rgba(6, 78, 59, 0.35), rgba(15, 23, 42, 0.85));
        }
        .wc-left, .pw-left {
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .wc-icon, .pw-icon {
          width: 40px;
          height: 40px;
          border-radius: 12px;
          background: rgba(56, 189, 248, 0.14);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 20px;
        }
        .wc-eyebrow {
          font-size: 10.5px;
          font-weight: 800;
          letter-spacing: 0.07em;
          color: #94a3b8;
        }
        .wc-status-line {
          font-size: 14px;
          color: #f8fafc;
          margin-top: 2px;
        }
        .pw-sub {
          color: #94a3b8;
          font-size: 12px;
          margin-left: 6px;
        }
        .wc-metrics, .pw-metrics {
          display: flex;
          gap: 18px;
          flex-wrap: wrap;
        }
        .wc-stat {
          display: flex;
          flex-direction: column;
        }
        .wcs-lbl {
          font-size: 10px;
          font-weight: 700;
          color: #64748b;
          letter-spacing: 0.05em;
        }
        .wcs-val {
          font-size: 13.5px;
          font-weight: 800;
          color: #e2e8f0;
        }

        /* Vehicles Grid */
        .vehicles-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 18px;
        }
        .vehicles-grid.single-vehicle {
          grid-template-columns: 1fr;
          max-width: 860px;
          margin: 0 auto;
          width: 100%;
        }
        :host([data-layout="tablet"]) .vehicles-grid,
        :host([data-layout="mobile"]) .vehicles-grid {
          grid-template-columns: 1fr;
        }

        .vehicle-card {
          background: rgba(15, 23, 42, 0.82);
          border-radius: 22px;
          padding: 20px;
          display: flex;
          flex-direction: column;
          gap: 16px;
          border: 1px solid rgba(148, 163, 184, 0.18);
          box-shadow: 0 16px 40px rgba(0, 0, 0, 0.42);
          position: relative;
          overflow: hidden;
        }
        .vehicle-card {
          border-top: 3px solid #38bdf8;
        }

        .vc-header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 12px;
        }
        .vc-eyebrow {
          display: flex;
          align-items: center;
          gap: 7px;
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.07em;
          color: #94a3b8;
        }
        .color-dot {
          width: 10px;
          height: 10px;
          border-radius: 50%;
          border: 1px solid rgba(255, 255, 255, 0.5);
        }
        .vc-name {
          margin: 4px 0 8px;
          font-size: 24px;
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #ffffff;
        }
        .vc-spec-pills {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .spec-pill {
          font-size: 11.5px;
          font-weight: 700;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(30, 41, 59, 0.9);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.2);
        }
        .spec-pill.highlight {
          background: rgba(56, 189, 248, 0.14);
          color: #7dd3fc;
          border-color: rgba(56, 189, 248, 0.35);
        }
        .spec-pill.white-int {
          background: rgba(248, 250, 252, 0.12);
          color: #f8fafc;
          border-color: rgba(248, 250, 252, 0.3);
        }

        .vc-status-badges {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .status-pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 12px;
          font-weight: 700;
          padding: 5px 11px;
          border-radius: 999px;
        }
        .status-pill.awake {
          background: rgba(16, 185, 129, 0.16);
          color: #34d399;
          border: 1px solid rgba(16, 185, 129, 0.35);
        }
        .status-pill.asleep {
          background: rgba(148, 163, 184, 0.14);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.25);
        }
        .pulse-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: currentColor;
        }
        .gear-badge {
          width: 30px;
          height: 30px;
          border-radius: 9px;
          background: rgba(30, 41, 59, 0.9);
          border: 1px solid rgba(148, 163, 184, 0.3);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 13px;
          font-weight: 900;
          color: #38bdf8;
        }

        /* Hero Car Box */
        .vc-hero-box {
          position: relative;
          border-radius: 18px;
          overflow: hidden;
          background: #0b101e;
          border: 1px solid rgba(148, 163, 184, 0.16);
          min-height: 235px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }
        .vc-hero-img {
          width: 100%;
          height: 255px;
          object-fit: cover;
          object-position: center 55%;
          display: block;
        }
        :host([data-layout="mobile"]) .vc-hero-img {
          height: 205px;
        }
        .vc-hero-overlay-top {
          position: absolute;
          top: 10px;
          left: 10px;
          right: 10px;
          display: flex;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px;
          pointer-events: none;
        }
        .hero-chip {
          background: rgba(9, 13, 24, 0.76);
          backdrop-filter: blur(8px);
          border: 1px solid rgba(255, 255, 255, 0.14);
          color: #e2e8f0;
          padding: 4px 10px;
          border-radius: 999px;
          font-size: 11.5px;
          font-weight: 700;
        }
        .vc-hero-overlay-bottom {
          position: absolute;
          bottom: 10px;
          right: 10px;
          z-index: 3;
        }
        .hero-toggle-btn {
          background: rgba(15, 23, 42, 0.86);
          backdrop-filter: blur(10px);
          color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.35);
          padding: 6px 12px;
          border-radius: 10px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          transition: all 0.15s ease;
        }
        .hero-toggle-btn:hover {
          background: rgba(30, 41, 59, 0.95);
          border-color: #38bdf8;
        }

        /* Cabin & TPMS Top-Down Schematic */
        .cabin-schematic-wrap {
          padding: 14px 16px 46px;
          background: radial-gradient(circle at center, #111a2e 0%, #090d18 100%);
        }
        .cabin-schematic-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 10px;
        }
        .cabin-title {
          font-size: 13px;
          font-weight: 800;
          color: #f8fafc;
        }
        .cabin-sub {
          font-size: 11px;
          color: #94a3b8;
        }
        .cabin-badge {
          font-size: 11px;
          font-weight: 700;
          padding: 3px 9px;
          border-radius: 8px;
          background: rgba(255, 255, 255, 0.08);
          color: #cbd5e1;
        }
        .cabin-grid {
          display: grid;
          grid-template-columns: 1fr 165px 1fr;
          grid-template-rows: 1fr 1fr;
          align-items: center;
          gap: 10px;
        }
        .chassis-svg-box {
          grid-column: 2;
          grid-row: 1 / span 2;
          display: flex;
          justify-content: center;
        }
        .chassis-svg {
          width: 150px;
          height: 235px;
        }
        .tpms-box {
          background: rgba(15, 23, 42, 0.8);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 12px;
          padding: 8px 10px;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .tpms-box.fl { grid-column: 1; grid-row: 1; text-align: right; }
        .tpms-box.fr { grid-column: 3; grid-row: 1; text-align: left; }
        .tpms-box.rl { grid-column: 1; grid-row: 2; text-align: right; }
        .tpms-box.rr { grid-column: 3; grid-row: 2; text-align: left; }
        .tpms-corner {
          font-size: 10px;
          font-weight: 800;
          color: #64748b;
        }
        .tpms-val {
          font-size: 15px;
          font-weight: 900;
        }
        .tpms-door {
          font-size: 10.5px;
          color: #94a3b8;
        }

        /* Battery & Charger Section */
        .vc-battery-section {
          background: rgba(9, 13, 24, 0.65);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 16px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .batt-top-row {
          display: flex;
          justify-content: space-between;
          align-items: flex-end;
          flex-wrap: wrap;
          gap: 10px;
        }
        .batt-main-numbers {
          display: flex;
          align-items: baseline;
          gap: 12px;
        }
        .batt-pct {
          font-size: 36px;
          font-weight: 900;
          line-height: 1;
          color: #ffffff;
          letter-spacing: -0.03em;
        }
        .batt-pct small {
          font-size: 20px;
          font-weight: 700;
          color: #94a3b8;
        }
        .batt-range {
          font-size: 18px;
          font-weight: 800;
          color: #38bdf8;
        }
        .batt-range small {
          font-size: 13px;
          font-weight: 600;
          color: #94a3b8;
        }
        .batt-limit-info {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 5px;
          font-size: 12px;
          color: #94a3b8;
        }
        .limit-quick-btns {
          display: flex;
          gap: 4px;
        }
        .limit-chip {
          background: rgba(30, 41, 59, 0.85);
          color: #94a3b8;
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 7px;
          padding: 3px 8px;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        .limit-chip.active {
          background: #0284c7;
          color: #ffffff;
          border-color: #38bdf8;
        }

        .batt-bar-track {
          position: relative;
          height: 14px;
          background: rgba(30, 41, 59, 0.9);
          border-radius: 999px;
          overflow: visible;
        }
        .batt-bar-fill {
          height: 100%;
          border-radius: 999px;
          transition: width 0.4s ease;
          box-shadow: 0 0 14px rgba(16, 185, 129, 0.35);
        }
        .batt-limit-marker {
          position: absolute;
          top: -3px;
          bottom: -3px;
          width: 3px;
          background: #f8fafc;
          border-radius: 2px;
          box-shadow: 0 0 6px rgba(255, 255, 255, 0.9);
        }

        .charger-banner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 11px 14px;
          border-radius: 13px;
          flex-wrap: wrap;
        }
        .charger-banner.charging {
          background: rgba(16, 185, 129, 0.16);
          border: 1px solid rgba(16, 185, 129, 0.45);
        }
        .charger-banner.plugged {
          background: rgba(14, 165, 233, 0.15);
          border: 1px solid rgba(56, 189, 248, 0.4);
        }
        .charger-banner.unplugged {
          background: rgba(30, 41, 59, 0.65);
          border: 1px solid rgba(148, 163, 184, 0.18);
        }
        .cb-icon {
          font-size: 20px;
        }
        .cb-text {
          flex: 1;
          min-width: 180px;
        }
        .cb-title {
          font-size: 12px;
          font-weight: 800;
          letter-spacing: 0.04em;
          color: #f8fafc;
        }
        .cb-detail {
          font-size: 12px;
          color: #94a3b8;
          margin-top: 2px;
        }
        .cb-actions {
          display: flex;
          gap: 6px;
        }
        .cb-btn {
          background: rgba(15, 23, 42, 0.85);
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.3);
          border-radius: 9px;
          padding: 6px 11px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .cb-btn.primary {
          background: #10b981;
          color: #06281e;
          border-color: #34d399;
        }

        /* Location, Ping & Destination Section */
        .vc-location-section {
          background: rgba(9, 13, 24, 0.65);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 16px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .loc-header-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
        }
        .loc-zone-info {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .loc-zone-badge {
          font-size: 12px;
          font-weight: 800;
          padding: 4px 10px;
          border-radius: 8px;
        }
        .loc-zone-badge.at-home {
          background: rgba(56, 189, 248, 0.15);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.3);
        }
        .loc-zone-badge.away {
          background: rgba(245, 158, 11, 0.16);
          color: #fbbf24;
          border: 1px solid rgba(245, 158, 11, 0.35);
        }
        .loc-ping-age {
          font-size: 11.5px;
          color: #64748b;
        }
        .loc-action-btns {
          display: flex;
          gap: 6px;
        }
        .ping-btn {
          background: linear-gradient(135deg, #0284c7, #2563eb);
          color: #ffffff;
          border: none;
          padding: 7px 13px;
          border-radius: 10px;
          font-size: 12px;
          font-weight: 800;
          cursor: pointer;
          box-shadow: 0 4px 12px rgba(37, 99, 235, 0.35);
        }
        .ping-btn.loading {
          opacity: 0.75;
          cursor: wait;
        }
        .map-focus-btn {
          background: rgba(30, 41, 59, 0.9);
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.25);
          padding: 7px 11px;
          border-radius: 10px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
        }

        .loc-address-line {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          font-size: 13px;
          color: #e2e8f0;
        }
        .loc-coords {
          font-size: 11.5px;
          color: #64748b;
          margin-top: 2px;
        }

        .dest-box {
          border-radius: 13px;
          padding: 11px 13px;
        }
        .dest-box.active-route {
          background: linear-gradient(135deg, rgba(14, 165, 233, 0.16), rgba(37, 99, 235, 0.12));
          border: 1px solid rgba(56, 189, 248, 0.45);
        }
        .dest-box.no-route {
          background: rgba(15, 23, 42, 0.65);
          border: 1px dashed rgba(148, 163, 184, 0.25);
        }
        .dest-active-header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 8px;
        }
        .dest-title-wrap {
          display: flex;
          gap: 9px;
          align-items: flex-start;
        }
        .dest-flag {
          font-size: 18px;
        }
        .dest-label {
          font-size: 10px;
          font-weight: 800;
          letter-spacing: 0.06em;
          color: #38bdf8;
        }
        .dest-name {
          font-size: 14.5px;
          font-weight: 800;
          color: #ffffff;
          margin-top: 1px;
        }
        .dest-addr {
          font-size: 11.5px;
          color: #94a3b8;
        }
        .dest-clear-btn {
          background: rgba(15, 23, 42, 0.7);
          color: #94a3b8;
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 7px;
          width: 26px;
          height: 26px;
          cursor: pointer;
        }
        .dest-metrics-row {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 10px;
          margin-top: 10px;
          padding-top: 9px;
          border-top: 1px solid rgba(255, 255, 255, 0.1);
        }
        .dest-metric {
          display: flex;
          flex-direction: column;
        }
        .dm-label {
          font-size: 10px;
          font-weight: 700;
          color: #94a3b8;
        }
        .dm-val {
          font-size: 14px;
          font-weight: 800;
          color: #f8fafc;
        }
        .dest-idle-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .dest-idle-title {
          font-size: 12.5px;
          font-weight: 700;
          color: #cbd5e1;
        }
        .dest-idle-sub {
          font-size: 11.5px;
          color: #64748b;
          margin-top: 2px;
        }
        .dest-plan-btn {
          background: rgba(56, 189, 248, 0.15);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.35);
          border-radius: 9px;
          padding: 6px 11px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }

        /* 1-Tap Vehicle Controls Grid */
        .vc-controls-grid {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 8px;
        }
        :host([data-layout="mobile"]) .vc-controls-grid {
          grid-template-columns: repeat(5, 1fr);
        }
        .vc-ctrl-btn {
          background: rgba(30, 41, 59, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 13px;
          padding: 10px 6px;
          color: #cbd5e1;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 5px;
          transition: all 0.15s ease;
        }
        .vc-ctrl-btn:hover {
          background: rgba(51, 65, 85, 0.85);
          color: #ffffff;
          transform: translateY(-1px);
        }
        .vc-ctrl-btn.active-lock {
          border-color: rgba(16, 185, 129, 0.4);
          color: #34d399;
        }
        .vc-ctrl-btn.active-climate {
          background: rgba(14, 165, 233, 0.2);
          border-color: rgba(56, 189, 248, 0.5);
          color: #7dd3fc;
        }
        .vc-ctrl-btn.active-defrost {
          background: rgba(239, 68, 68, 0.2);
          border-color: rgba(248, 113, 113, 0.5);
          color: #fca5a5;
        }
        .vc-ctrl-btn.active-sentry {
          background: rgba(239, 68, 68, 0.16);
          border-color: rgba(248, 113, 113, 0.45);
          color: #f87171;
        }
        .ctrl-ic {
          font-size: 18px;
        }
        .ctrl-lbl {
          font-size: 11px;
          font-weight: 700;
          text-align: center;
        }

        /* Live Map Section */
        .map-section {
          background: rgba(15, 23, 42, 0.84);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 22px;
          padding: 20px;
          display: flex;
          flex-direction: column;
          gap: 14px;
          box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
        }
        .map-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 12px;
        }
        .map-title {
          margin: 0;
          font-size: 20px;
          font-weight: 800;
          color: #ffffff;
        }
        .map-subtitle {
          font-size: 12.5px;
          color: #94a3b8;
          margin-top: 2px;
        }
        .map-toolbar {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }
        .map-tool-btn {
          background: rgba(30, 41, 59, 0.9);
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 10px;
          padding: 6px 11px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          white-space: nowrap;
        }
        .map-tool-btn:hover {
          border-color: #38bdf8;
          color: #ffffff;
        }
        .map-tool-btn.active-tool {
          background: rgba(56, 189, 248, 0.22);
          border-color: #38bdf8;
          color: #ffffff;
          box-shadow: 0 0 12px rgba(56, 189, 248, 0.28);
        }

        /* Destination Planner Bar */
        .dest-planner-bar {
          background: rgba(9, 13, 24, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 16px;
          padding: 13px 16px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .dp-target-select, .dp-presets-row {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
        }
        .dp-lbl {
          font-size: 10.5px;
          font-weight: 800;
          letter-spacing: 0.06em;
          color: #64748b;
        }
        .dp-veh-chip {
          background: rgba(30, 41, 59, 0.8);
          color: #94a3b8;
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 9px;
          padding: 5px 12px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
        }
        .dp-veh-chip.active {
          background: rgba(14, 165, 233, 0.22);
          color: #ffffff;
          border-color: #38bdf8;
        }
        .dp-search-row {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
        }
        .dp-input {
          flex: 1;
          min-width: 220px;
          background: rgba(15, 23, 42, 0.9);
          border: 1px solid rgba(148, 163, 184, 0.3);
          border-radius: 11px;
          padding: 10px 14px;
          color: #f8fafc;
          font-size: 13.5px;
          outline: none;
        }
        .dp-input:focus {
          border-color: #38bdf8;
        }
        .dp-btn {
          border: none;
          border-radius: 11px;
          padding: 10px 15px;
          font-size: 12.5px;
          font-weight: 800;
          cursor: pointer;
        }
        .dp-btn.plot {
          background: rgba(56, 189, 248, 0.18);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.4);
        }
        .dp-btn.send {
          background: linear-gradient(135deg, #0284c7, #2563eb);
          color: #ffffff;
        }
        .dp-preset-chip {
          background: rgba(30, 41, 59, 0.75);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 999px;
          padding: 4px 11px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .dp-preset-chip:hover {
          border-color: #38bdf8;
          color: #ffffff;
        }

        .legend-zone-chip {
          appearance: none;
          background: rgba(30, 41, 59, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.28);
          border-radius: 999px;
          color: #e2e8f0;
          font-size: 11px;
          font-weight: 700;
          padding: 2px 9px;
          cursor: pointer;
          transition: border-color 0.15s ease, background 0.15s ease;
        }
        .legend-zone-chip:hover {
          border-color: #38bdf8;
          background: rgba(56, 189, 248, 0.18);
          color: #ffffff;
        }
        .loc-zone-badge.at-zone {
          background: rgba(16, 185, 129, 0.18);
          color: #6ee7b7;
          border: 1px solid rgba(52, 211, 153, 0.42);
        }
        .map-footer-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px 12px;
          padding-top: 2px;
        }
        .map-trip-pill {
          display: inline-flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
          background: rgba(30, 41, 59, 0.72);
          border: 1px solid rgba(56, 189, 248, 0.35);
          border-radius: 10px;
          padding: 6px 10px;
          color: #f8fafc;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          text-align: left;
        }
        .map-trip-pill:hover {
          border-color: #38bdf8;
        }
        .mtp-meta {
          color: #34d399;
          font-weight: 800;
        }
        .map-legend-inline {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 10px;
          font-size: 11px;
          font-weight: 700;
          color: #94a3b8;
        }
        .legend-item {
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .l-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex-shrink: 0;
        }

        /* Toast Notification */
        .vh-toast {
          position: fixed;
          bottom: 24px;
          left: 50%;
          transform: translateX(-50%) translateY(20px);
          background: rgba(15, 23, 42, 0.96);
          color: #f8fafc;
          border: 1px solid rgba(56, 189, 248, 0.45);
          border-radius: 999px;
          padding: 10px 20px;
          font-size: 13.5px;
          font-weight: 700;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
          opacity: 0;
          pointer-events: none;
          transition: all 0.22s ease;
          z-index: 9999;
        }
        .vh-toast.visible {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }

        .vh-loading-state {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 14px;
          padding: 80px 20px;
          color: #94a3b8;
          font-size: 15px;
          font-weight: 700;
        }
        .spinner {
          width: 36px;
          height: 36px;
          border-radius: 50%;
          border: 3px solid rgba(56, 189, 248, 0.2);
          border-top-color: #38bdf8;
          animation: spin 0.9s linear infinite;
        }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
      </style>
      <div class="vh-container" id="vh-content"></div>
      <div class="vh-toast" id="vh-toast"></div>
    `;

    this.shadowRoot.addEventListener('click', (e) => this._handleClick(e));
    this._updateUI();
  }

  getCardSize() {
    return 12;
  }
}

// === Card Registration & Live Hot-Upgrade Hook ===
const VEHICLE_HUB_VER = 45;
window.HubCore.registerCard(
  'unified-vehicle-hub',
  UnifiedVehicleHub,
  VEHICLE_HUB_VER,
  {
    name: 'Unified Tesla Vehicle & Charger Hub',
    description: 'Dual Model Y telemetry, charger status, GPS location ping, and active destination map.',
  },
  (el, ver) => {
    if ((el._vehicleHubVersion || 0) < ver) {
      el._vehicleHubVersion = ver;
      el._mapEl = null;
      el._autoFittedOnce = false;
      if (el._pollTimer) { clearInterval(el._pollTimer); el._pollTimer = null; }
      if (typeof el.connectedCallback === 'function') el.connectedCallback();
      if (typeof el._render === 'function') el._render();
      if (typeof el._fetchHubData === 'function') el._fetchHubData(false);
    }
  }
);
