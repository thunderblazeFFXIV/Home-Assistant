/**
 * Unified Kids School Bus & Weather Hub
 * Custom Lovelace Panel Card: custom:unified-school-hub
 *
 * Responsive two-column morning & afternoon school companion backed by:
 *   - Backend API: /api/home_hub/status?action=school_hub (My Ride K-12 SignalR GPS,
 *     OSRM route geometry, scheduled fallback & calendar no-school overrides)
 *   - Shared Web Components: <hub-slippy-map>, <hub-weather>, and <hub-modal>
 */
class UnifiedSchoolHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle, School-Day Windows & Adaptive Polling ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._initialized = false;
    this._data = null;
    this._loading = false;
    this._showSettingsModal = false;
    this._simTimer = null;
    this._isSimulating = false;

    // Interactive Slippy Map & Weather Web Components
    this._mapEl = null;
    this._weatherEl = null;
    this._mapStyle = 'satellite'; // Default to Satellite imagery, toggleable to 'street' or 'dark'
    this._autoFittedOnce = false;
    this._autoZoom = true;
    this._lastActiveRunId = null;
    this._previewWeekdayOnWeekend = false;
    this._schoolHubVersion = 59;

    this._toastMessage = null;
    this._toastTimer = null;
    this._pollTimer = null;
    this._liveTicker = null;
    this._lastRefreshTs = Date.now();
    this._pendingRefreshAfterDrag = false;
  }

  setConfig(config) {
    this._config = config || {};
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._initialized) {
      this._initialized = true;
      this._render();
      void this._fetchSchoolData(false);
    }
  }

  // Returns true on Mon-Fri unless backend calendar/tracker marks today as a no-school day.
  _isSchoolDayMonFri() {
    const bt = (this._data && this._data.bus_tracker) || {};
    const day = new Date().getDay(); // 0 = Sun, 1..5 = Mon..Fri, 6 = Sat
    const localMonFri = day >= 1 && day <= 5;
    if (bt.is_school_day === false || bt.is_weekend === true || bt.status_code === 'no_school') return false;
    return localMonFri;
  }

  // True during the morning live pickup window (7:00-8:20 AM Mon-Fri) when live SignalR polling is elevated.
  _isLiveMorningWindow() {
    if (!this._isSchoolDayMonFri()) return false;
    const bt = (this._data && this._data.bus_tracker) || {};
    if (bt.is_live_morning_window === true) return true;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    // 7:00 AM (420) to 8:20 AM (500) M-F
    return mins >= 420 && mins <= 500;
  }

  connectedCallback() {
    // Allow touch gestures inside the slippy map while blocking iOS pull-to-refresh elsewhere
    this._installPullToRefreshBlocker({ ignoreSelector: 'hub-slippy-map, #sh-map-slot' });
    this._bindResponsiveLayout((layout) => this._syncMapHeightForLayout(layout));
    // Automatic backstop refresh timer (paused on weekends when there is no school)
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => {
        if (!this._isSimulating && !this._showSettingsModal && this._getRefreshIntervalSec() > 0) {
          // Defer redraws while the user is actively panning/zooming the map
          if (this._mapEl && this._mapEl.isDragging) {
            this._pendingRefreshAfterDrag = true;
          } else {
            void this._fetchSchoolData(true);
          }
        }
      }, 60000);
    }
    if (!this._liveTicker) {
      this._liveTicker = setInterval(() => this._onLiveSecondTick(), 1000);
    }
  }

  // Gate automatic polling to weekday school hours so overnight/weekend sessions stay idle.
  _isActiveSchoolHours() {
    if (!this._isSchoolDayMonFri()) return false;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    // Strictly 7:00 AM (420) to 4:30 PM (990) Mon-Fri
    return mins >= 420 && mins <= 990;
  }

  // Adaptive refresh cadence: honors server hint (5-60s) or tightens to 10s as the bus nears the stop.
  _getRefreshIntervalSec() {
    if (!this._isActiveSchoolHours()) return 0;
    const bt = (this._data && this._data.bus_tracker) || {};
    if (bt.refresh_interval_sec === 0) return 0;
    const srv = Number(bt.refresh_interval_sec);
    if (Number.isFinite(srv) && srv >= 5 && srv <= 60) return Math.round(srv);
    const rt = String(bt.run_type || '');
    const sc = String(bt.status_code || '');
    const mRem = Number(bt.minutes_remaining);
    const miRem = Number(bt.miles_remaining);
    if ((rt === 'am_pickup' || rt === 'pm_dropoff') && (
      sc === 'approaching' || sc === 'due_now' || sc === 'at_stop'
      || (Number.isFinite(mRem) && mRem <= 3)
      || (Number.isFinite(miRem) && miRem <= 0.8)
    )) return 10;
    if (sc === 'en_route' || sc === 'en_route_school') return 20;
    if (sc === 'live_morning_staging' || sc === 'boarding') return 30;
    return 60;
  }

  // 1-second UI tick: updates the live clock/countdown in place and fires adaptive polls when due.
  _onLiveSecondTick() {
    if (this._isSimulating || this._showSettingsModal || !this.shadowRoot) return;
    const isLiveWin = this._isLiveMorningWindow();
    const intervalSec = this._getRefreshIntervalSec();
    const elapsedSec = Math.floor((Date.now() - (this._lastRefreshTs || Date.now())) / 1000);
    const nextRefreshSec = intervalSec > 0 ? Math.max(0, intervalSec - elapsedSec) : 0;

    // Adaptive refresh strictly during Mon-Fri 7:00 AM - 4:30 PM
    if (intervalSec > 0 && elapsedSec >= intervalSec && !this._loading) {
      if (this._mapEl && this._mapEl.isDragging) {
        this._pendingRefreshAfterDrag = true;
      } else {
        void this._fetchSchoolData(true);
      }
    }

    const clockEl = this.shadowRoot.getElementById('sh-live-clock-val');
    if (clockEl) {
      clockEl.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    }
    const cdEl = this.shadowRoot.getElementById('sh-live-refresh-cd');
    if (cdEl) {
      const bt = (this._data && this._data.bus_tracker) || {};
      const hasLiveGps = Boolean(bt.has_live_gps);
      const noSchoolPausedLbl = bt.is_calendar_no_school ? 'No School · Polling paused' : 'Weekend · Polling paused';
      cdEl.textContent = intervalSec === 0
        ? (!this._isSchoolDayMonFri() ? noSchoolPausedLbl : 'Off-hours · Polling paused (7 AM–4:30 PM)')
        : (hasLiveGps
          ? `GPS ${intervalSec}s · next in ${nextRefreshSec}s`
          : `Est. ${intervalSec}s · next in ${nextRefreshSec}s`);
    }
  }

  disconnectedCallback() {
    this._unbindResponsiveLayout();
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._liveTicker) {
      clearInterval(this._liveTicker);
      this._liveTicker = null;
    }
    this._stopSimulation();
    this._closePortals(['school-settings']);
  }

  _syncMapHeightForLayout(layout) {
    if (!this._mapEl) return;
    const h = layout === 'large' ? '510px' : (layout === 'mobile' ? '295px' : '430px');
    this._mapEl.configure({ height: h, mobileHeight: '295px' });
  }

  _showToast(msg, durationMs = 4000) {
    super._toast(msg, 'info', durationMs);
  }

  // === Backend Data Fetching, Run Selection & Simulation ===

  // Pulls bus tracker, OSRM route geometry, and school-day weather; auto-fits map on initial load or run switch.
  async _fetchSchoolData(silent = false) {
    if (this._loading && silent) return;
    if (!silent) {
      this._loading = true;
      this._updateUI();
    }
    this._lastRefreshTs = Date.now();
    const params = { cmd: 'status' };
    if (this._isLiveMorningWindow()) params.live = '1';
    if (!silent) params.init = '1';
    try {
      const json = await this._apiGet('school_hub', params);
      if (json && json.ok) {
        const prevRunId = this._lastActiveRunId;
        const nextRunId = json.bus_tracker && json.bus_tracker.active_run_id;
        this._data = json;
        // Re-enable auto-zoom whenever the active AM/PM run changes so the new route stays framed
        if (!this._autoFittedOnce || (nextRunId && prevRunId !== nextRunId)) {
          this._autoFittedOnce = true;
          this._lastActiveRunId = nextRunId;
          this._autoZoom = true;
          this._autoFitBusApproachOnMap(false);
        } else if (this._autoZoom) {
          this._autoFitBusApproachOnMap(false);
        }
      }
    } catch (e) {
      if (!silent) this._showToast('Could not refresh School & Bus Hub data');
    } finally {
      this._loading = false;
      if (!this._mapEl || !this._mapEl.isDragging) {
        this._updateUI();
      } else {
        this._pendingRefreshAfterDrag = true;
      }
    }
  }

  // Drives backend route-progress override (used by the interactive arrival simulation).
  async _setBusProgress(progressPct, runType = '') {
    try {
      const params = { cmd: 'set_progress', progress: progressPct };
      if (runType) params.run_type = runType;
      const json = await this._apiGet('school_hub', params);
      if (json && json.ok) {
        this._data = json;
        if (this._autoZoom) {
          this._autoFitBusApproachOnMap(false);
        }
        this._updateUI();
      }
    } catch (e) {
      // ignore
    }
  }

  // Switches between automatic daily run selection ('auto') and a specific assigned AM/PM run.
  async _selectRun(runId) {
    try {
      const json = await this._apiGet('school_hub', { cmd: 'select_run', run_id: runId });
      if (json && json.ok) {
        this._data = json;
        this._autoZoom = true;
        this._autoFitBusApproachOnMap(false);
        const bt = json.bus_tracker || {};
        this._showToast(
          runId === 'auto'
            ? `✨ Auto-selected Today’s Active Run: ${bt.bus_number} (${bt.active_run_name} → ${bt.active_stop_short})`
            : `🚌 Viewing ${bt.bus_number} · ${bt.active_run_name} (${bt.origin_short} → ${bt.destination_short})`
        );
      }
    } catch (e) {
      this._showToast('⚠️ Could not switch My Ride K-12 run');
    } finally {
      this._updateUI();
    }
  }

  // Steps a demo arrival simulation (+8% every 1.8s) along the route until stop arrival.
  _toggleSimulation() {
    if (this._isSimulating) {
      this._stopSimulation();
      this._showToast('⏸ Stopped live bus demo');
      this._updateUI();
      return;
    }
    this._isSimulating = true;
    this._showToast('🚌 Running live My Ride K-12 bus arrival simulation along route...');
    let curProg = (this._data && this._data.bus_tracker && this._data.bus_tracker.progress_pct) || 15;
    if (curProg >= 96) curProg = 10;
    void this._setBusProgress(curProg, 'am_pickup');
    this._simTimer = setInterval(() => {
      if (!this._data || !this._data.bus_tracker) return;
      let p = (this._data.bus_tracker.progress_pct || 0) + 8;
      if (p >= 100) {
        p = 100;
        void this._setBusProgress(100);
        this._stopSimulation();
        const stopName = (this._data && this._data.bus_tracker && this._data.bus_tracker.active_stop_short) || 'Bus Stop';
        this._showToast(`🚏 Bus has arrived at ${stopName}!`);
        return;
      }
      void this._setBusProgress(p);
    }, 1800);
    this._updateUI();
  }

  _stopSimulation() {
    this._isSimulating = false;
    if (this._simTimer) {
      clearInterval(this._simTimer);
      this._simTimer = null;
    }
  }

  // Forces an immediate server-side My Ride K-12 telemetry and local weather refresh.
  async _syncMyRide() {
    this._showToast('📡 Syncing My Ride K-12 Bus Telemetry & Weather Forecast...');
    try {
      const json = await this._apiGet('school_hub', { cmd: 'myride_sync' });
      if (json && json.ok) {
        this._data = json;
        this._fitBusRouteOnMap();
        this._showToast('✅ Synced My Ride K-12 Route & Local Weather');
      }
    } catch (e) {
      this._showToast('⚠️ Error syncing My Ride K-12');
    } finally {
      this._updateUI();
    }
  }

  // === My Ride K-12 Cloud Auth & Settings Modal Helpers ===

  // Reads a settings input from the portalized <hub-modal> body first, falling back to Shadow DOM.
  _getModalFieldVal(id) {
    const portal = window.HubModal && window.HubModal.getPortal('school-settings');
    const inPortal = portal && portal.bodyEl && portal.bodyEl.querySelector(`#${id}`);
    if (inPortal) return inPortal.value.trim();
    const inShadow = this.shadowRoot && this.shadowRoot.getElementById(id);
    return inShadow ? inShadow.value.trim() : '';
  }

  // Authenticates the server-side My Ride K-12 cloud session (with optional 2FA verification code).
  async _connectMyRideCloudFromModal() {
    const email = this._getModalFieldVal('sh-cfg-myride-email') || this._getModalFieldVal('sh-inline-myride-email');
    const password = this._getModalFieldVal('sh-cfg-myride-password') || this._getModalFieldVal('sh-inline-myride-password');
    const mfaCode = this._getModalFieldVal('sh-cfg-myride-mfa') || this._getModalFieldVal('sh-inline-myride-mfa');
    if (!email && !mfaCode) {
      this._showToast('⚠️ Enter your My Ride K-12 Email & Password first');
      return;
    }
    this._showToast('☁️ Authenticating directly with Tyler Technologies My Ride K-12 Cloud API...');
    try {
      const resp = await this._apiGet('school_hub', {
        cmd: 'myride_sync',
        email,
        password,
        mfa_code: mfaCode,
      }, { raw: true });
      const json = await resp.json();
      if (json) {
        this._data = json;
        const ar = json.action_result || {};
        this._showToast(ar.note || '✅ Linked My Ride K-12 Cloud Account on Home Assistant Server');
      }
    } catch (e) {
      this._showToast('⚠️ Could not reach My Ride K-12 Cloud Bridge');
    } finally {
      this._updateUI();
    }
  }

  // Persists bus config and chains cloud auth when credentials/MFA are provided; stays open if MFA is pending.
  async _saveSettingsFromModal() {
    const emailVal = this._getModalFieldVal('sh-cfg-myride-email');
    const passVal = this._getModalFieldVal('sh-cfg-myride-password');
    const mfaVal = this._getModalFieldVal('sh-cfg-myride-mfa');

    this._showToast('💾 Saving School Bus & My Ride K-12 Settings...');
    try {
      const resp = await this._apiGet('school_hub', {
        cmd: 'save_config',
        school_id: (this._data && this._data.config && this._data.config.school_id) || 'local_school',
        bus_number: this._getModalFieldVal('sh-cfg-bus-num'),
        myride_email: emailVal,
      }, { raw: true });
      let json = await resp.json();
      if ((passVal || mfaVal) && emailVal) {
        const authResp = await this._apiGet('school_hub', {
          cmd: 'myride_sync',
          email: emailVal,
          password: passVal,
          mfa_code: mfaVal,
        }, { raw: true });
        json = await authResp.json();
      }
      if (json && json.ok) {
        this._data = json;
        const ar = json.action_result || {};
        if (!ar.mfa_required) {
          this._showSettingsModal = false;
          if (window.HubModal) window.HubModal.closePortal('school-settings', true);
        }
        this._fitBusRouteOnMap();
        this._showToast(ar.note || '✅ Saved School Bus & My Ride K-12 Settings');
      }
    } catch (e) {
      this._showToast('⚠️ Failed to save settings');
    } finally {
      this._updateUI();
    }
  }

  // === Interactive Bus Route Map (<hub-slippy-map>) ===

  // Updates the Auto-Zoom toggle button in place without triggering a full Shadow DOM re-render.
  _setAutoZoomState(enabled) {
    if (this._autoZoom === enabled) return;
    this._autoZoom = enabled;
    const btn = this.shadowRoot && this.shadowRoot.querySelector('[data-action="toggle-auto-zoom"]');
    if (btn) {
      btn.classList.toggle('active-tool', enabled);
      btn.textContent = enabled ? '🎯 Auto-Zoom: ON' : '🎯 Auto-Zoom: OFF';
    }
  }

  _syncMapStyleBtn() {
    const btn = this.shadowRoot && this.shadowRoot.querySelector('[data-action="cycle-map-style"]');
    if (btn) {
      btn.textContent = this._mapStyle === 'satellite' ? '🎨 🛰️ Satellite' : (this._mapStyle === 'street' ? '🎨 🗺️ Daylight' : '🎨 🌙 Night');
    }
  }

  _getSchoolMapMarkerCss() {
    return `
      .school-marker, .home-stop-marker { position: absolute; z-index: 20; }
      .sm-pin {
        width: 28px; height: 28px; border-radius: 50%;
        background: #0f172a; border: 2px solid #38bdf8;
        display: flex; align-items: center; justify-content: center;
        font-size: 14px; box-shadow: 0 3px 10px rgba(0, 0, 0, 0.55);
      }
      .sm-label {
        position: absolute; left: 50%; transform: translateX(-50%);
        background: rgba(15, 23, 42, 0.88); color: #bae6fd;
        border: 1px solid rgba(56, 189, 248, 0.45); font-size: 9.5px;
        font-weight: 800; padding: 2px 6px; border-radius: 999px;
        white-space: nowrap; pointer-events: none;
      }
      .school-marker.label-top .sm-label { bottom: calc(100% + 4px); }
      .school-marker.label-bottom .sm-label { top: calc(100% + 4px); }
      .hsm-ring {
        position: absolute; width: 46px; height: 46px; border-radius: 50%;
        background: rgba(16, 185, 129, 0.14); border: 1.5px dashed rgba(52, 211, 153, 0.6);
        top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;
      }
      .hsm-pin {
        width: 30px; height: 30px; border-radius: 50%;
        background: #064e3b; border: 2px solid #34d399;
        display: flex; align-items: center; justify-content: center;
        font-size: 15px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.6);
      }
      .hsm-pill {
        position: absolute; left: 50%; transform: translateX(-50%);
        background: rgba(9, 13, 24, 0.88); border: 1px solid rgba(52, 211, 153, 0.75);
        color: #ecfdf5; border-radius: 999px; padding: 2px 8px;
        font-size: 10px; font-weight: 800; white-space: nowrap;
        box-shadow: 0 3px 10px rgba(0, 0, 0, 0.55); pointer-events: none;
      }
      .home-stop-marker.label-top .hsm-pill { bottom: calc(100% + 5px); }
      .home-stop-marker.label-bottom .hsm-pill { top: calc(100% + 5px); }
      .mid-stop-marker { cursor: pointer; z-index: 15; }
      .msm-dot {
        width: 18px; height: 18px; border-radius: 50%;
        background: #1e293b; border: 1.5px solid #fbbf24; color: #fde68a;
        font-size: 9px; font-weight: 900; display: flex; align-items: center;
        justify-content: center; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
      }
      .mid-stop-marker.passed .msm-dot { background: #065f46; border-color: #34d399; color: #ffffff; }
      .bus-live-marker {
        display: flex; flex-direction: column; align-items: center;
        transition: left 0.35s ease, top 0.35s ease;
      }
      .bus-pill {
        background: linear-gradient(135deg, #f59e0b, #eab308); color: #0f172a;
        border: 2px solid #ffffff; border-radius: 999px; padding: 4px 8px;
        display: flex; align-items: center; gap: 5px; font-size: 11.5px;
        font-weight: 900; white-space: nowrap; box-shadow: 0 5px 16px rgba(0, 0, 0, 0.65);
      }
      .bus-eta-tag {
        background: #0f172a; color: #fbbf24; padding: 1px 6px;
        border-radius: 999px; font-size: 10px;
      }
      @media (max-width: 680px) {
        .hm-viewport { border-radius: 14px; }
        .school-marker, .home-stop-marker, .bus-live-marker {
          transform: translate(-50%, -50%) scale(0.86);
        }
      }
    `;
  }

  // Lazily creates and configures the reusable <hub-slippy-map> instance; manual pan/zoom disables auto-zoom.
  _ensureMapEl() {
    if (!this._mapEl) {
      this._mapEl = document.createElement('hub-slippy-map');
      const layout = this.getAttribute('data-layout') || 'desktop';
      const h = layout === 'large' ? '510px' : (layout === 'mobile' ? '295px' : '430px');
      this._mapEl.configure({
        mapStyle: this._mapStyle,
        height: h,
        mobileHeight: '295px',
        minZoom: 10,
        maxZoom: 18,
        extraCss: this._getSchoolMapMarkerCss(),
        onUserInteract: () => {
          this._setAutoZoomState(false);
          if (this._pendingRefreshAfterDrag) {
            this._pendingRefreshAfterDrag = false;
          }
        },
        onStyleChange: (st) => {
          this._mapStyle = st;
          this._syncMapStyleBtn();
        },
      });
    }
    return this._mapEl;
  }

  // Fits the map viewport to valid coordinates, caching opts so deferred fits apply once mounted.
  _fitBoundsOnMap(points, renderNow = true, maxZoom = 17) {
    if (!points || !points.length) return;
    const valid = points.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)));
    if (!valid.length) return;
    this._pendingFitOpts = { points: valid, maxZoom };
    const mapEl = this._ensureMapEl();
    const vw = Math.min(window.innerWidth || 1024, (document.documentElement && document.documentElement.clientWidth) || 1024);
    mapEl.fitBounds(valid, {
      maxZoom,
      minZoom: 11,
      singleZoom: Math.min(maxZoom, 16),
      padX: vw <= 680 ? 78 : 110,
      padY: vw <= 680 ? 96 : 110,
      render: renderNow,
    });
  }

  // Frames the bus's remaining approach (live bus, sampled remaining OSRM polyline, and target stop).
  _autoFitBusApproachOnMap(renderNow = true) {
    if (!this._data || !this._data.config || !this._data.bus_tracker) return;
    const cfg = this._data.config;
    const bt = this._data.bus_tracker;
    const busLat = Number(bt.latitude);
    const busLon = Number(bt.longitude);
    const stopLat = Number(bt.active_stop_lat || cfg.stop_lat);
    const stopLon = Number(bt.active_stop_lon || cfg.stop_lon);

    const pts = [];
    if (Number.isFinite(busLat) && Number.isFinite(busLon)) {
      pts.push({ lat: busLat, lon: busLon });
    }
    if (Number.isFinite(stopLat) && Number.isFinite(stopLon)) {
      pts.push({ lat: stopLat, lon: stopLon });
    }
    const geom = Array.isArray(bt.route_geometry) ? bt.route_geometry : [];
    if (geom.length >= 2) {
      const splitIdx = Number.isFinite(Number(bt.route_nearest_idx))
        ? Math.min(geom.length - 1, Math.max(0, Math.round(Number(bt.route_nearest_idx))))
        : Math.min(geom.length - 1, Math.max(0, Math.round(((bt.progress_pct || 0) / 100) * (geom.length - 1))));
      const rem = geom.slice(splitIdx);
      const step = Math.max(1, Math.floor(rem.length / 8));
      for (let i = 0; i < rem.length; i += step) {
        const g = rem[i];
        if (Array.isArray(g) && g.length >= 2) {
          pts.push({ lat: Number(g[0]), lon: Number(g[1]) });
        }
      }
    }
    this._fitBoundsOnMap(pts, renderNow, 17);
  }

  // Frames the entire school-to-stop route including sampled OSRM geometry points.
  _fitBusRouteOnMap() {
    if (!this._data || !this._data.config || !this._data.bus_tracker) return;
    const cfg = this._data.config;
    const bt = this._data.bus_tracker;
    const pts = [
      { lat: Number(cfg.school_lat), lon: Number(cfg.school_lon) },
      { lat: Number(bt.active_stop_lat || cfg.stop_lat), lon: Number(bt.active_stop_lon || cfg.stop_lon) },
      { lat: Number(bt.latitude), lon: Number(bt.longitude) },
    ];
    if (Array.isArray(bt.route_geometry)) {
      for (let i = 0; i < bt.route_geometry.length; i += Math.max(1, Math.floor(bt.route_geometry.length / 8))) {
        const g = bt.route_geometry[i];
        if (Array.isArray(g) && g.length >= 2) {
          pts.push({ lat: Number(g[0]), lon: Number(g[1]) });
        }
      }
    }
    this._fitBoundsOnMap(pts, true, 16);
  }

  // Renders OSRM completed/remaining route polylines, stop pins, and the live bus badge onto the map.
  _renderMapCanvas() {
    if (!this._data || !this._data.bus_tracker) return;
    const mapEl = this._ensureMapEl();
    mapEl.configure({ mapStyle: this._mapStyle });

    const esc = (s) => (window.HubCore && window.HubCore.esc ? window.HubCore.esc(s) : String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const cfg = this._data.config || {};
    const bt = this._data.bus_tracker || {};
    const geom = Array.isArray(bt.route_geometry) && bt.route_geometry.length >= 2
      ? bt.route_geometry
      : [[cfg.school_lat, cfg.school_lon], [bt.active_stop_lat || cfg.stop_lat, bt.active_stop_lon || cfg.stop_lon]];

    // Split route polyline at the bus's nearest geometry index (or progress_pct fallback) into completed vs remaining legs
    const splitIdx = Number.isFinite(Number(bt.route_nearest_idx))
      ? Math.min(geom.length - 1, Math.max(0, Math.round(Number(bt.route_nearest_idx))))
      : Math.min(geom.length - 1, Math.max(0, Math.round(((bt.progress_pct || 0) / 100) * (geom.length - 1))));
    const completedGeom = geom.slice(0, splitIdx + 1);
    const remainingGeom = geom.slice(splitIdx);

    const polylines = [];
    if (geom.length >= 2) {
      // Dark outer casing keeps cyan/amber route strokes legible over satellite imagery
      polylines.push({ points: geom, color: 'rgba(15, 23, 42, 0.72)', width: 11 });
    }
    if (completedGeom.length >= 2) {
      polylines.push({ points: completedGeom, color: '#38bdf8', width: 5 });
    }
    if (remainingGeom.length >= 2) {
      polylines.push({ points: remainingGeom, color: '#f59e0b', width: 6, dasharray: '10,6' });
    }

    const markers = [];
    const stops = bt.route_stops || [];
    const activeStopTitle = bt.active_stop_short || cfg.stop_short || cfg.stop_name || 'Bus Stop';
    const activeStopTooltip = `${bt.active_run_direction === 'pm' ? 'Drop-off' : 'Pickup'}: ${bt.active_stop_name || cfg.stop_name} · ${bt.bus_number || ''} @ ${bt.active_stop_time || ''}`;
    const busLat = Number(bt.latitude);
    const busLon = Number(bt.longitude);

    stops.forEach((stp) => {
      // Flip stop labels away from the bus's latitude to avoid colliding with the live bus pill
      const labelAbove = busLat <= Number(stp.latitude);
      if (stp.is_school) {
        const rawSchool = String(cfg.school_name || 'School').trim();
        const interIdx = rawSchool.toLowerCase().indexOf(' intermediate');
        const schoolShort = (interIdx >= 0 ? rawSchool.slice(0, interIdx) : rawSchool).trim() || 'School';
        markers.push({
          lat: stp.latitude,
          lon: stp.longitude,
          zIndex: 20,
          className: `school-marker ${labelAbove ? 'label-top' : 'label-bottom'}`,
          title: cfg.school_name || 'School',
          html: `<div class="sm-pin">🏫</div><div class="sm-label">${esc(schoolShort)}</div>`,
        });
      } else if (stp.is_home_stop) {
        markers.push({
          lat: stp.latitude,
          lon: stp.longitude,
          zIndex: 20,
          className: `home-stop-marker ${labelAbove ? 'label-top' : 'label-bottom'}`,
          title: activeStopTooltip,
          html: `<div class="hsm-ring"></div><div class="hsm-pin">${bt.active_run_direction === 'pm' ? '📍' : '🏠'}</div><div class="hsm-pill">${esc(activeStopTitle)}</div>`,
        });
      } else {
        markers.push({
          lat: stp.latitude,
          lon: stp.longitude,
          zIndex: 15,
          className: `mid-stop-marker ${stp.passed ? 'passed' : ''}`,
          title: stp.name || '',
          html: `<div class="msm-dot">${stp.passed ? '✓' : esc(stp.index)}</div>`,
        });
      }
    });

    const busShortNum = String(bt.bus_number || 'Bus').replace(/^Bus\s+/i, '');
    const busTagText = bt.status_code === 'at_school'
      ? 'SCHOOL'
      : (bt.status_code === 'boarding'
        ? 'BOARDING'
        : (bt.status_code === 'completed'
          ? 'DONE'
          : (bt.status_code === 'at_stop'
            ? 'HERE'
            : (bt.status_code === 'due_now'
              ? 'DUE'
              : (bt.status_code === 'live_morning_staging'
                ? (bt.active_stop_time || '7:59 AM')
                : (bt.status_code === 'scheduled' || bt.status_code === 'scheduled_pm'
                  ? (bt.active_stop_time || 'SCHED')
                  : (bt.minutes_remaining <= 0 ? '<1m' : `${bt.minutes_remaining}m`)))))));
    markers.push({
      id: 'sh-bus-live-marker',
      lat: busLat,
      lon: busLon,
      zIndex: 35,
      className: 'bus-live-marker',
      title: `${bt.bus_number || ''} · ${bt.current_street || ''}`,
      html: `
        <div class="bus-pulse"></div>
        <div class="bus-pill">
          <span class="bus-emoji">🚌</span>
          <span class="bus-num">${esc(busShortNum)}</span>
          <span class="bus-eta-tag">${esc(busTagText)}</span>
        </div>
      `,
    });

    mapEl.setData({ polylines, zones: [], markers });
    if (this._pendingFitOpts && this._autoZoom) {
      const { points, maxZoom } = this._pendingFitOpts;
      this._pendingFitOpts = null;
      this._fitBoundsOnMap(points, true, maxZoom);
    }
  }

  // === Settings Modal Portal & Main Dashboard Rendering ===

  _getSettingsModalCss() {
    return `
      .modal-sub { font-size: 12px; color: #94a3b8; margin-bottom: 4px; }
      .modal-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      @media (max-width: 680px) { .modal-form-grid { grid-template-columns: 1fr; } }
      .form-field { display: flex; flex-direction: column; gap: 5px; }
      .form-field label { font-size: 11px; font-weight: 800; color: #94a3b8; }
      .form-field input, .form-field select {
        background: #090d16; color: #f8fafc; border: 1px solid rgba(148, 163, 184, 0.3);
        border-radius: 10px; padding: 9px 12px; font-size: 13px; outline: none;
      }
      .webhook-tip-box {
        background: rgba(14, 165, 233, 0.1); border: 1px solid rgba(56, 189, 248, 0.3);
        border-radius: 13px; padding: 11px 14px; font-size: 12px; color: #cbd5e1;
      }
      .wt-title { font-weight: 800; color: #38bdf8; margin-bottom: 4px; }
      .wt-text code {
        display: inline-block; padding: 2px 6px; background: rgba(9, 13, 24, 0.85);
        border-radius: 6px; font-size: 11px; color: #fde68a;
      }
      .modal-footer { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
      .portal-link-btn { color: #38bdf8; font-size: 12.5px; font-weight: 700; text-decoration: none; }
      .modal-footer-right { display: flex; gap: 8px; }
      .modal-cancel-btn {
        background: rgba(30, 41, 59, 0.9); color: #cbd5e1;
        border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 10px;
        padding: 9px 15px; font-size: 12.5px; font-weight: 700; cursor: pointer;
      }
      .modal-save-btn {
        background: linear-gradient(135deg, #f59e0b, #d97706); color: #0f172a;
        border: none; border-radius: 10px; padding: 9px 18px;
        font-size: 12.5px; font-weight: 900; cursor: pointer;
        display: inline-flex; align-items: center; gap: 6px;
      }
    `;
  }

  // Renders the My Ride K-12 settings modal in a top-level <hub-modal> portal, preserving scroll position.
  _renderSettingsModal() {
    if (!window.HubModal) return;
    if (!this._showSettingsModal) {
      window.HubModal.closePortal('school-settings', true);
      return;
    }
    const cfg = (this._data && this._data.config) || {};
    const myride = (this._data && this._data.myride) || {};
    const schoolName = String(cfg.school_name || 'Local School').trim();
    const schoolAddr = String(cfg.school_address || '').trim();
    const districtName = String(myride.district || cfg.district_name || 'School District').trim();
    const haHost = (window.HubProfile && window.HubProfile.getEnv('ha_host')) || window.location.hostname || 'homeassistant.local';
    const portal = window.HubModal.getPortal('school-settings', {
      title: `☁️ My Ride K-12 Account & School Bus Link`,
      maxWidth: '680px',
      flush: false,
      extraCss: this._getSettingsModalCss(),
      onClose: () => { this._showSettingsModal = false; },
    });
    portal.open();

    const body = portal.bodyEl;
    const prevScroll = body.scrollTop || 0;
    body.innerHTML = `
      <div class="modal-sub">${schoolName}${schoolAddr ? ` (${schoolAddr})` : ''}${districtName ? ` · ${districtName}` : ''}</div>
      <div class="modal-form-grid">
        <div class="form-field">
          <label>My Ride K-12 Account Email</label>
          <input id="sh-cfg-myride-email" type="email" value="${(myride.email || '').replace(/"/g, '&quot;')}" placeholder="parent@email.com" />
        </div>
        <div class="form-field">
          <label>My Ride K-12 Password (Stored on HA Server)</label>
          <input id="sh-cfg-myride-password" type="password" value="" placeholder="${myride.cloud_authenticated ? '•••••••• (Cloud Token Saved)' : 'Enter My Ride K-12 Password'}" />
        </div>
        <div class="form-field">
          <label>Bus Number</label>
          <input id="sh-cfg-bus-num" type="text" value="${(cfg.bus_number || 'School Bus').replace(/"/g, '&quot;')}" />
        </div>
        <div class="form-field">
          <label>2FA / Verification Code (Only if prompted)</label>
          <input id="sh-cfg-myride-mfa" type="text" value="" placeholder="${myride.mfa_session ? 'Enter 6-digit code sent to you' : 'Optional 6-digit MFA code'}" />
        </div>
      </div>

      <div class="webhook-tip-box">
        <div class="wt-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span>☁️ Direct Home Assistant Server → My Ride K-12 Cloud Polling</span>
          <span style="font-size:11px;padding:3px 9px;border-radius:999px;background:${myride.cloud_authenticated ? 'rgba(16,185,129,0.2)' : 'rgba(245,158,11,0.2)'};color:${myride.cloud_authenticated ? '#34d399' : '#fbbf24'};">
            ${myride.cloud_authenticated ? '🟢 Direct Server Cloud Auth Active' : '🟡 Ready for Server Sign-In'}
          </span>
        </div>
        <div class="wt-text" style="margin-bottom:10px;">
          Your Home Assistant server (<code>${haHost}</code>) logs directly into Tyler Technologies’ <strong>My Ride K-12 Cloud API</strong> (<code>myridek12.tylerapi.com</code>) and polls live bus GPS &amp; ETA automatically with zero dependency on your phone.
        </div>
        <button class="modal-save-btn" style="width:100%;justify-content:center;" data-action="connect-myride-cloud">
          ☁️ Sign In &amp; Link My Ride K-12 Directly on Home Assistant Server
        </button>
      </div>

      <div class="modal-footer">
        <a class="portal-link-btn" href="https://myridek12.tylerapp.com" target="_blank" rel="noopener">
          🌐 Open Official My Ride K-12 Web Portal
        </a>
        <div class="modal-footer-right">
          <button class="modal-cancel-btn" data-action="close-settings">Cancel</button>
          <button class="modal-save-btn" data-action="save-settings">💾 Save</button>
        </div>
      </div>
    `;
    if (prevScroll) body.scrollTop = prevScroll;

    body.querySelectorAll('[data-action="close-settings"]').forEach((b) => {
      b.addEventListener('click', () => {
        this._showSettingsModal = false;
        window.HubModal.closePortal('school-settings', true);
      });
    });
    body.querySelector('[data-action="save-settings"]')?.addEventListener('click', () => this._saveSettingsFromModal());
    body.querySelector('[data-action="connect-myride-cloud"]')?.addEventListener('click', () => this._connectMyRideCloudFromModal());
  }

  // Rebuilds dynamic dashboard markup and re-attaches persistent <hub-weather> and <hub-slippy-map> elements.
  _updateUI() {
    if (!this.shadowRoot) return;
    const root = this.shadowRoot.getElementById('sh-content');
    if (!root) return;

    if (!this._data || !this._data.bus_tracker || !this._data.weather) {
      root.innerHTML = `
        <div class="sh-loading">
          <div class="spinner"></div>
          <div>Loading School Bus Tracker &amp; Weather Forecast...</div>
        </div>
      `;
      return;
    }

    const cfg = this._data.config || {};
    const myride = this._data.myride || {};
    const bt = this._data.bus_tracker || {};
    const w = this._data.weather || {};
    const stops = bt.route_stops || [];
    const allRuns = Array.isArray(bt.all_runs) ? bt.all_runs : [];
    const selRunId = String(bt.selected_run_id || 'auto');

    const esc = (s) => (window.HubCore && window.HubCore.esc
      ? window.HubCore.esc(s)
      : String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const isMonFriSchoolDay = this._isSchoolDayMonFri();
    const isCalNoSchool = Boolean(bt.is_calendar_no_school);
    const noSchoolReason = String(bt.no_school_reason || (bt.is_weekend ? 'Weekend' : '')).trim();
    const specialSchedule = String(bt.special_schedule || '').trim();
    const nextSchoolLabel = String(bt.next_school_day_label || 'Monday').trim();
    const nextSchoolFull = String(bt.next_school_day_full || 'Monday').trim();
    const showBusInfo = isMonFriSchoolDay || this._previewWeekdayOnWeekend;
    const isLiveMorning = this._isLiveMorningWindow();
    const hasLiveGps = Boolean(bt.has_live_gps);
    const trackingSource = String(bt.tracking_source || (hasLiveGps ? 'live_gps' : 'schedule'));
    const signalrConnected = Boolean(bt.signalr_connected);
    const gpsAgeSec = Number.isFinite(Number(bt.gps_age_sec)) ? Number(bt.gps_age_sec) : null;
    const delayMin = Number(bt.delay_min || 0);
    const delayStatus = String(bt.delay_status || (delayMin >= 1 ? 'delayed' : (delayMin <= -1 ? 'early' : 'on_time')));
    const pickupDiffers = Boolean(bt.pickup_differs);
    const dropoffDiffers = Boolean(bt.dropoff_differs);
    const pickupDelayMin = Number(bt.pickup_delay_min || 0);
    const dropoffDelayMin = Number(bt.dropoff_delay_min || 0);
    const schedPickupTime = bt.scheduled_pickup_time || (bt.active_run_direction === 'am' ? cfg.am_pickup_time : cfg.pm_departure_time) || '7:59 AM';
    const estPickupTime = bt.estimated_pickup_time || schedPickupTime;
    const schedDropoffTime = bt.scheduled_dropoff_time || (bt.active_run_direction === 'am' ? cfg.am_school_arrival : cfg.pm_dropoff_time) || '8:20 AM';
    const estDropoffTime = bt.estimated_dropoff_time || schedDropoffTime;
    const estRideMinutes = Number(bt.est_ride_minutes || 0);
    const schoolNameFull = String(cfg.school_name || 'Local School').trim();
    const schoolShort = schoolNameFull.split(' Intermediate')[0].split(' Elementary')[0].split(' School')[0].trim() || 'School';
    const schoolAddr = String(cfg.school_address || '').trim();
    const districtName = String(myride.district || cfg.district_name || 'School District').trim();
    const isAmRun = bt.active_run_direction === 'am';
    const pickupPlaceLabel = isAmRun ? (bt.active_stop_short || cfg.am_stop_name || 'Home Stop') : schoolShort;
    const dropoffPlaceLabel = isAmRun ? schoolShort : (bt.active_stop_short || cfg.pm_stop_name || 'Drop-Off Stop');

    const formatDelayPill = (dMin) => {
      if (dMin >= 1) return `<span class="pt-delta delayed">+${dMin}m Delayed</span>`;
      if (dMin <= -1) return `<span class="pt-delta early">${Math.abs(dMin)}m Early</span>`;
      return '<span class="pt-delta ontime">On Time</span>';
    };

    const statusBadgeClass = delayStatus === 'delayed'
      ? 'delayed'
      : (hasLiveGps
        ? 'live-gps'
        : (bt.progress_pct >= 98 ? 'arrived' : (bt.status_code === 'approaching' ? 'approaching' : 'schedule-est')));

    const gpsAgeTxt = gpsAgeSec !== null
      ? (gpsAgeSec < 60 ? `${gpsAgeSec}s ago` : `${Math.round(gpsAgeSec / 60)}m ago`)
      : '';
    const liveBannerClass = hasLiveGps
      ? (delayStatus === 'delayed' ? 'active-live delayed-banner' : 'live-gps-banner')
      : (trackingSource === 'live_eta' ? 'live-gps-banner' : 'schedule-banner');
    const liveBannerText = hasLiveGps
      ? `🟢 <strong>LIVE GPS ACTIVE (SignalR)</strong> · ${bt.bus_number} transponder ${gpsAgeTxt ? `updated ${gpsAgeTxt}` : 'streaming live'}${delayMin >= 1 ? ` · <strong>Delayed +${delayMin} min</strong>` : (delayMin <= -1 ? ` · <strong>Early ${Math.abs(delayMin)} min</strong>` : '')}`
      : (trackingSource === 'live_eta'
        ? `📡 <strong>LIVE MY RIDE K-12 ETA (SignalR)</strong> · Awaiting ${bt.bus_number} GPS coordinates`
        : `⏱️ <strong>SCHEDULE ESTIMATE (No Live Bus GPS)</strong> · SignalR ${signalrConnected ? 'Connected' : 'Standby'} · Live GPS starts automatically when ${bt.bus_number} begins run`);

    const intervalSecNow = this._getRefreshIntervalSec();
    const elapsedSec = Math.floor((Date.now() - (this._lastRefreshTs || Date.now())) / 1000);
    const nextRefreshSec = intervalSecNow > 0 ? Math.max(0, intervalSecNow - elapsedSec) : 0;
    const liveClockStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });

    // Preserve horizontal scroll on the mobile run-switcher strip across live redraws
    const prevRunsScrollLeft = root.querySelector('.myride-runs-strip')?.scrollLeft || 0;

    root.innerHTML = `
      <!-- Top School & Bus Header -->
      <div class="sh-topbar">
        <div class="sh-brand">
          <div class="sh-logo">🚌</div>
          <div>
            <div class="sh-eyebrow">MY RIDE K-12 LIVE BUS TRACKER · <span data-privacy-mask="district">${esc(districtName.toUpperCase())}</span></div>
            <h1 class="sh-title"><span data-privacy-mask="school">${esc(schoolNameFull)}</span> &amp; Weather Hub</h1>
            <div class="sh-kids-pills">
              <span class="kid-pill">👧 ${esc(bt.students_label || 'Students')}</span>
              <span class="school-pill">🏫 <span data-privacy-mask="school">${esc(schoolNameFull)}</span>${schoolAddr ? ` (${esc(schoolAddr)})` : ''}</span>
              ${showBusInfo ? `
                <span class="bus-pill">🌅 AM: ${esc(bt.am_summary_pill || `${cfg.am_bus_number || 'AM Bus'} · ${cfg.am_stop_name || 'Home Stop'} (${cfg.am_pickup_time || ''})`)}</span>
                <span class="bus-pill">🏡 PM: ${esc(bt.pm_summary_pill || `${cfg.pm_bus_number || 'PM Bus'} · ${cfg.pm_stop_name || 'Drop-Off Stop'} (${cfg.pm_dropoff_time || ''})`)}</span>
                ${specialSchedule ? `<span class="bus-pill">⏰ ${esc(specialSchedule)}</span>` : ''}
              ` : `
                <span class="bus-pill">📅 ${isCalNoSchool && noSchoolReason ? esc(noSchoolReason) : 'No School Today'} · Resumes ${esc(nextSchoolLabel)}</span>
              `}
            </div>
          </div>
        </div>

        <div class="sh-top-actions">
          <button class="sync-btn" data-action="sync-myride">
            📡 Sync My Ride K-12
          </button>
        </div>
      </div>

      <!-- Main Two-Column Split: Left = My Ride K-12 Bus Tracker & Map (M-F Only), Right = Today's School Weather & Outfit Forecast -->
      <div class="sh-main-grid">

        <!-- LEFT COLUMN: My Ride K-12 Bus Location, Route Progress & Live Map (Monday-Friday Only, else No School) -->
        <div class="sh-panel bus-panel">
          ${showBusInfo ? `
            <div class="panel-header">
              <div>
                <div class="panel-eyebrow">TYLER TECHNOLOGIES · MY RIDE K-12 · ${(bt.active_run_days || 'MON–FRI').toUpperCase()}</div>
                <h2 class="panel-title">🚌 ${bt.bus_number} · ${bt.active_run_name || `${schoolShort} Route`}</h2>
              </div>
              <span class="bus-status-badge ${statusBadgeClass}">
                <span class="pulse-dot"></span>
                ${bt.status_badge}
              </span>
            </div>

            <!-- Live SignalR GPS vs Schedule Estimate Status Strip -->
            <div class="live-morning-banner ${liveBannerClass}">
              <div class="lmb-left">
                <span class="lmb-dot ${hasLiveGps ? 'pulsing-green' : (isLiveMorning ? 'pulsing' : '')}"></span>
                <span>${liveBannerText}</span>
              </div>
              <div class="lmb-right">
                <span id="sh-live-clock-val">${liveClockStr}</span>
                <span>·</span>
                <span id="sh-live-refresh-cd">${intervalSecNow === 0 ? 'Polling paused' : (hasLiveGps ? `GPS ${intervalSecNow}s · next in ${nextRefreshSec}s` : `Est. ${intervalSecNow}s · next in ${nextRefreshSec}s`)}</span>
                ${!isMonFriSchoolDay && this._previewWeekdayOnWeekend ? `
                  <button class="lmb-exit-preview" data-action="toggle-weekend-preview">✖ Exit Preview</button>
                ` : ''}
              </div>
            </div>

            ${allRuns.length > 0 ? `
              <!-- My Ride K-12 Assigned Runs & Destinations Switcher -->
              <div class="myride-runs-strip">
                <button class="myride-run-chip ${selRunId === 'auto' ? 'active' : ''}" data-action="select-run" data-run-id="auto">
                  ✨ Auto (${bt.day_of_week || 'Today'} · ${bt.active_run_direction === 'am' ? 'AM Pickup' : 'PM Drop-Off'})
                </button>
                ${allRuns.map((r) => `
                  <button class="myride-run-chip ${r.is_active ? 'active' : ''}"
                    data-action="select-run" data-run-id="${r.run_id}"
                    title="${r.run_name} (${r.days}) · ${r.bus_number} · ${r.stop_address_full}">
                    <span>${r.direction === 'am' ? '🌅' : '🏡'}</span>
                    <strong>${r.bus_number}</strong>
                    <span>· ${r.stop_address} (${r.direction === 'am' ? r.pickup_time : r.dropoff_time}${r.days === 'Wed' ? ' · Wed' : (r.days === 'Mon,Tue,Thu,Fri' ? ' · M/T/Th/F' : '')}) ${r.is_active ? '✓' : ''}</span>
                  </button>
                `).join('')}
              </div>
            ` : ''}

            <!-- Big Live Arrival Countdown Card -->
            <div class="bus-hero-card">
              <div class="bh-left">
                <div class="bh-bus-icon">🚌</div>
                <div>
                  <div class="bh-bus-title">${bt.bus_number} · ${bt.run_title || bt.active_run_name || `${schoolNameFull} Route`}</div>
                  <div class="bh-status-line">${bt.status_label}</div>
                  <div class="bh-stop-line">
                    📍 <strong data-privacy-mask="address">${bt.origin_label || schoolNameFull}</strong> → <strong data-privacy-mask="address">${bt.destination_label || bt.active_stop_short}</strong>
                    ${bt.driver_name ? ` · 👨‍✈️ <span data-privacy-mask="name">${bt.driver_name}</span>` : ''}
                  </div>
                </div>
              </div>

              <div class="bh-eta-box ${delayStatus === 'delayed' ? 'eta-delayed' : (delayStatus === 'early' ? 'eta-early' : '')}">
                <div class="bh-eta-num" id="sh-hero-eta-num" style="font-size:${String(bt.hero_eta_main || '').length > 5 ? '23px' : '32px'}">${bt.hero_eta_main || `${bt.minutes_remaining} MIN`}</div>
                <div class="bh-eta-sub">${bt.hero_eta_sub || `Est. ${bt.eta_clock}`}</div>
              </div>
            </div>

            <!-- Pickup & Dropoff Live vs. Scheduled Times Strip -->
            <div class="pickup-diff-strip">
              <div class="pt-card ${pickupDiffers ? (pickupDelayMin >= 1 ? 'pt-delayed' : 'pt-early') : ''}">
                <div class="pt-top">
                  <span class="pt-lbl">🚏 PICKUP · ${pickupPlaceLabel}</span>
                  ${formatDelayPill(pickupDelayMin)}
                </div>
                <div class="pt-time-row">
                  <span class="pt-actual">${estPickupTime}</span>
                  ${pickupDiffers
                    ? `<span class="pt-was">was ${schedPickupTime}</span>`
                    : `<span class="pt-sched-ok">Scheduled</span>`}
                </div>
              </div>
              <div class="pt-card ${dropoffDiffers ? (dropoffDelayMin >= 1 ? 'pt-delayed' : 'pt-early') : ''}">
                <div class="pt-top">
                  <span class="pt-lbl">${isAmRun ? '🏫' : '📍'} DROPOFF · ${dropoffPlaceLabel}</span>
                  ${dropoffDiffers ? formatDelayPill(dropoffDelayMin) : (estRideMinutes > 0 ? `<span class="pt-ride-min">Est. ${estRideMinutes}m on bus</span>` : '<span class="pt-delta ontime">On Time</span>')}
                </div>
                <div class="pt-time-row">
                  <span class="pt-actual">${estDropoffTime}</span>
                  ${dropoffDiffers
                    ? `<span class="pt-was">was ${schedDropoffTime}</span>`
                    : `<span class="pt-sched-ok">${estRideMinutes > 0 ? `Scheduled` : 'Scheduled'}</span>`}
                </div>
              </div>
            </div>

            <!-- Key Telemetry Metrics Row -->
            <div class="bus-metrics-strip">
              <div class="bm-card">
                <span class="bm-lbl">${hasLiveGps ? 'LIVE LOCATION' : 'EST. LOCATION'}</span>
                <span class="bm-val">🛣️ ${bt.current_street}</span>
              </div>
              <div class="bm-card">
                <span class="bm-lbl">${hasLiveGps ? 'LIVE DISTANCE' : 'ROUTE DISTANCE'}</span>
                <span class="bm-val">📏 ${bt.miles_remaining} mi</span>
              </div>
              <div class="bm-card">
                <span class="bm-lbl">CHECKPOINTS LEFT</span>
                <span class="bm-val">🚏 ${bt.stops_remaining}</span>
              </div>
              <div class="bm-card">
                <span class="bm-lbl">BUS SPEED</span>
                <span class="bm-val">${hasLiveGps ? `⚡ ${bt.speed_mph} mph${bt.bus_heading_cardinal ? ` · ${bt.bus_heading_cardinal}` : ''}` : '⏱️ Sched. Est.'}</span>
              </div>
            </div>

            <!-- Stop-by-Stop Visual Timeline (Dynamic Origin -> Destination) -->
            <div class="route-timeline-box">
              <div class="rt-header">
                <span class="rt-title">🚏 ${bt.origin_short || 'Origin'} → ${bt.destination_short || bt.active_stop_short || 'Stop'} Route Checkpoints (${bt.progress_pct}%)</span>
              </div>

              <div class="rt-progress-track">
                <div class="rt-progress-fill" id="sh-rt-progress-fill" style="width:${bt.progress_pct}%"></div>
                <div class="rt-bus-knob" id="sh-rt-bus-knob" style="left:${bt.progress_pct}%" title="${bt.bus_number} (${bt.progress_pct}%)">🚌</div>
              </div>

              <div class="rt-stops-row">
                ${stops.map((stp) => `
                  <div class="rt-stop-node ${stp.passed ? 'passed' : ''} ${stp.is_home_stop ? 'home-node' : ''}">
                    <span class="rsn-dot">${stp.is_school ? '🏫' : (stp.is_home_stop ? (bt.active_run_direction === 'pm' ? '📍' : '🏠') : (stp.passed ? '✓' : stp.index))}</span>
                    <span class="rsn-lbl">${stp.short_name || stp.name}</span>
                  </div>
                `).join('')}
              </div>
            </div>

            <!-- Interactive Bus Route Map -->
            <div class="bus-map-toolbar">
              <div class="bmt-left">
                <button class="map-tool-btn ${this._autoZoom ? 'active-tool' : ''}" data-action="toggle-auto-zoom">🎯 Auto-Zoom: ${this._autoZoom ? 'ON' : 'OFF'}</button>
              </div>
              <button class="map-tool-btn" data-action="cycle-map-style">
                🎨 ${this._mapStyle === 'satellite' ? '🛰️ Satellite' : (this._mapStyle === 'street' ? '🗺️ Daylight' : '🌙 Night')}
              </button>
            </div>

            <div id="sh-map-slot" style="width:100%;min-width:0;"></div>

            <!-- My Ride K-12 Assigned Bus Runs & Destinations Footer -->
            <div class="schedule-footer ${allRuns.length >= 3 ? 'three-cols' : ''}">
              ${allRuns.length > 0 ? allRuns.map((r) => `
                <div class="sf-item ${r.is_active ? 'active-run-card' : ''}">
                  <span class="sf-ic">${r.direction === 'am' ? '🌅' : '🏡'}</span>
                  <div>
                    <div class="sf-lbl" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                      <span>${r.direction === 'am' ? 'MORNING PICKUP' : 'AFTERNOON DROP-OFF'} · ${r.bus_number.toUpperCase()} (${(r.days || '').toUpperCase()})</span>
                      ${r.is_active
                        ? `<span style="background:rgba(245,158,11,0.25);color:#fde68a;border:1px solid rgba(251,191,36,0.65);border-radius:999px;padding:1px 8px;font-size:9.5px;font-weight:900;">ACTIVE · ${(bt.day_of_week || 'TODAY').toUpperCase()}</span>`
                        : `<button data-action="select-run" data-run-id="${r.run_id}" style="background:rgba(30,41,59,0.9);color:#94a3b8;border:1px solid rgba(148,163,184,0.28);border-radius:999px;padding:1px 8px;font-size:9.5px;font-weight:800;cursor:pointer;">View</button>`}
                    </div>
                    <div class="sf-val">
                      ${r.direction === 'am'
                        ? `<strong>${r.stop_address}</strong> (${r.pickup_time}) → ${esc(schoolShort)} (${r.dropoff_time})`
                        : `${esc(schoolShort)} (${r.pickup_time}) → <strong>${r.stop_address}</strong> (${r.dropoff_time})`}
                    </div>
                  </div>
                </div>
              `).join('') : `
                <div class="sf-item">
                  <span class="sf-ic">🌅</span>
                  <div>
                    <div class="sf-lbl">MORNING PICKUP · ${(cfg.am_bus_number || 'AM BUS').toUpperCase()}</div>
                    <div class="sf-val">${cfg.am_stop_name || 'Home Stop'} (${cfg.am_pickup_time}) → ${esc(schoolShort)} (${cfg.am_school_arrival})</div>
                  </div>
                </div>
                <div class="sf-item">
                  <span class="sf-ic">🏡</span>
                  <div>
                    <div class="sf-lbl">AFTERNOON DROP-OFF · ${(cfg.pm_bus_number || 'PM BUS').toUpperCase()}</div>
                    <div class="sf-val">${esc(schoolShort)} (${cfg.pm_departure_time}) → ${cfg.pm_stop_name || 'Drop-Off Stop'} (${cfg.pm_dropoff_time})</div>
                  </div>
                </div>
              `}
            </div>
          ` : `
            <!-- Weekend / Calendar No-School Day View: Hide Bus Telemetry & Show No School Card -->
            <div class="panel-header">
              <div>
                <div class="panel-eyebrow">${isCalNoSchool ? 'CALENDAR OVERRIDE · SCHOOL NOT IN SESSION' : `${esc(schoolNameFull.toUpperCase())} · ${esc(districtName.toUpperCase())}`}</div>
                <h2 class="panel-title">🏫 No School Today</h2>
              </div>
              <span class="bus-status-badge arrived">
                <span class="pulse-dot"></span>
                ${isCalNoSchool ? 'NO SCHOOL · CALENDAR' : 'NO SCHOOL TODAY'}
              </span>
            </div>

            <div class="no-school-card">
              <div class="nsc-icon">${isCalNoSchool ? '📅' : '🏫'}</div>
              <h3 class="nsc-title">${isCalNoSchool && noSchoolReason ? esc(noSchoolReason) : 'No School Today · Enjoy the Weekend!'}</h3>
              <p class="nsc-desc">
                ${isCalNoSchool
                  ? `Your calendar shows <strong>${esc(noSchoolReason || 'No School')}</strong> today, so bus tracking and arrival announcements are automatically paused (overriding My Ride K-12).`
                  : 'Bus information and live route tracking are only displayed <strong>Monday – Friday</strong> on school days.'}
              </p>
              <div class="nsc-info-pills">
                <span class="nsc-pill">🚌 Next Pickup: <strong>${esc(nextSchoolFull)} · ${esc(cfg.am_bus_number || 'AM Bus')} at ${esc(cfg.am_stop_name || 'Home Stop')} (${esc(cfg.am_pickup_time || '7:55 AM')})</strong></span>
                <span class="nsc-pill">🌅 Morning Live Window: <strong>School Days 7:00 AM – 8:20 AM</strong> (Paused on No-School Days)</span>
              </div>
              <button class="nsc-preview-btn" data-action="toggle-weekend-preview">
                👀 Preview Bus Map &amp; Schedule
              </button>
            </div>
          `}
        </div>

        <!-- RIGHT COLUMN: Current Weather & Full School-Day Forecast (<hub-weather>) -->
        <div id="sh-weather-slot" style="width:100%;min-width:0;"></div>
      </div>
    `;

    const nextRuns = root.querySelector('.myride-runs-strip');
    if (nextRuns && prevRunsScrollLeft) nextRuns.scrollLeft = prevRunsScrollLeft;

    // Reuse existing <hub-weather> and <hub-slippy-map> instances so tile caches & scroll state survive redraws
    const weatherSlot = root.querySelector('#sh-weather-slot');
    if (weatherSlot) {
      if (!this._weatherEl) {
        this._weatherEl = document.createElement('hub-weather');
        this._weatherEl.setAttribute('mode', 'panel');
        this._weatherEl.setAttribute('show-header', '');
        this._weatherEl.setAttribute('show-windows', '');
        this._weatherEl.setAttribute('show-outfit', '');
        this._weatherEl.setAttribute('show-hourly', '');
        this._weatherEl.setAttribute('show-daily', '');
        this._weatherEl.setAttribute('hourly-source', 'school');
      }
      this._weatherEl.locationBadge = bt.active_stop_short || cfg.stop_short || 'Local Area';
      this._weatherEl.data = w;
      weatherSlot.appendChild(this._weatherEl);
    }

    if (showBusInfo) {
      const mapSlot = root.querySelector('#sh-map-slot');
      if (mapSlot) {
        const mapEl = this._ensureMapEl();
        mapSlot.appendChild(mapEl);
      }
      this._renderMapCanvas();
    }

    if (this._showSettingsModal) {
      this._renderSettingsModal();
    }
  }

  // === Event Delegation & Static Shadow DOM Shell ===

  // Single delegated Shadow DOM click dispatcher for all [data-action] controls.
  _handleClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');

    if (action === 'sync-myride') {
      void this._syncMyRide();
    } else if (action === 'select-run') {
      const rId = btn.getAttribute('data-run-id') || 'auto';
      void this._selectRun(rId);
    } else if (action === 'toggle-weekend-preview') {
      this._previewWeekdayOnWeekend = !this._previewWeekdayOnWeekend;
      this._updateUI();
    } else if (action === 'open-settings') {
      this._showSettingsModal = true;
      this._renderSettingsModal();
    } else if (action === 'close-settings') {
      this._showSettingsModal = false;
      if (window.HubModal) window.HubModal.closePortal('school-settings', true);
    } else if (action === 'save-settings') {
      void this._saveSettingsFromModal();
    } else if (action === 'connect-myride-cloud') {
      void this._connectMyRideCloudFromModal();
    } else if (action === 'toggle-sim') {
      this._toggleSimulation();
    } else if (action === 'set-progress') {
      this._stopSimulation();
      const p = Number(btn.getAttribute('data-progress') || 68);
      const r = btn.getAttribute('data-run') || '';
      void this._setBusProgress(p, r);
    } else if (action === 'toggle-auto-zoom') {
      this._setAutoZoomState(!this._autoZoom);
      if (this._autoZoom) {
        this._autoFitBusApproachOnMap(true);
      }
    } else if (action === 'map-fit-route') {
      this._setAutoZoomState(false);
      this._fitBusRouteOnMap();
    } else if (action === 'map-focus-bus') {
      if (this._data && this._data.bus_tracker) {
        this._setAutoZoomState(false);
        this._fitBoundsOnMap([{ lat: this._data.bus_tracker.latitude, lon: this._data.bus_tracker.longitude }]);
      }
    } else if (action === 'map-focus-stop') {
      if (this._data && this._data.config) {
        this._setAutoZoomState(false);
        const bt = this._data.bus_tracker || {};
        this._fitBoundsOnMap([{ lat: Number(bt.active_stop_lat || this._data.config.stop_lat), lon: Number(bt.active_stop_lon || this._data.config.stop_lon) }]);
      }
    } else if (action === 'map-focus-school') {
      if (this._data && this._data.config) {
        this._setAutoZoomState(false);
        this._fitBoundsOnMap([{ lat: Number(this._data.config.school_lat), lon: Number(this._data.config.school_lon) }]);
      }
    } else if (action === 'cycle-map-style') {
      this._ensureMapEl().cycleStyle();
    }
  }

  // Mounts the static Shadow DOM stylesheet and container shell once.
  _render() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          max-width: 100vw;
          min-height: 100vh;
          overflow-x: clip;
          background-color: #090e1a;
          background-image: radial-gradient(circle at 12% 0%, #17233b 0%, #0b111e 55%, #070b14 100%);
          color: #f8fafc;
          font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Segoe UI', Roboto, sans-serif;
          box-sizing: border-box;
          padding: 18px 22px 48px;
          user-select: none;
        }
        :host([data-layout="large"]) {
          padding: 24px 32px 52px;
        }
        :host([data-layout="mobile"]) {
          padding: 8px 10px 32px;
        }
        @media (max-width: 680px) {
          :host {
            padding: 8px 10px 32px;
          }
        }
        * {
          box-sizing: border-box;
        }

        .sh-container {
          width: 100%;
          max-width: 1560px;
          min-width: 0;
          margin: 0 auto;
          display: flex;
          flex-direction: column;
          gap: 18px;
          overflow-x: clip;
        }
        :host([data-layout="large"]) .sh-container {
          max-width: 1880px;
          gap: 22px;
        }
        :host([data-layout="mobile"]) .sh-container {
          gap: 12px;
        }

        /* Top Bar - Opaque-backed surface prevents any background bleed / two-tone split */
        .sh-topbar {
          width: 100%;
          min-width: 0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 14px;
          background-color: #0e1628;
          background-image: linear-gradient(165deg, rgba(18, 28, 49, 0.97), rgba(11, 17, 30, 0.98));
          border: 1px solid rgba(251, 191, 36, 0.28);
          border-radius: 22px;
          padding: 16px 20px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
          overflow: hidden;
        }
        .sh-brand {
          display: flex;
          align-items: center;
          gap: 15px;
          min-width: 0;
          flex: 1 1 260px;
        }
        .sh-brand > div:last-child {
          min-width: 0;
          flex: 1;
        }
        .sh-logo {
          width: 52px;
          height: 52px;
          border-radius: 16px;
          background: linear-gradient(135deg, #f59e0b, #eab308);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 27px;
          flex-shrink: 0;
          box-shadow: 0 6px 20px rgba(245, 158, 11, 0.4);
        }
        .sh-eyebrow {
          font-size: 10.5px;
          font-weight: 800;
          letter-spacing: 0.08em;
          color: #fbbf24;
          overflow-wrap: anywhere;
        }
        .sh-title {
          margin: 2px 0 7px;
          font-size: 22px;
          font-weight: 900;
          letter-spacing: -0.02em;
          color: #ffffff;
          line-height: 1.2;
          overflow-wrap: anywhere;
        }
        :host([data-layout="large"]) .sh-title {
          font-size: 25px;
        }
        .sh-kids-pills {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          min-width: 0;
        }
        .kid-pill, .school-pill, .bus-pill {
          font-size: 11.5px;
          font-weight: 700;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(30, 41, 59, 0.95);
          border: 1px solid rgba(148, 163, 184, 0.22);
          color: #e2e8f0;
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        :host([data-layout="large"]) .kid-pill,
        :host([data-layout="large"]) .school-pill,
        :host([data-layout="large"]) .bus-pill {
          font-size: 12.5px;
          padding: 5px 12px;
        }
        .kid-pill {
          background: rgba(244, 114, 182, 0.16);
          border-color: rgba(244, 114, 182, 0.38);
          color: #fbcfe8;
        }
        .school-pill {
          background: rgba(56, 189, 248, 0.16);
          border-color: rgba(56, 189, 248, 0.38);
          color: #bae6fd;
        }
        .bus-pill {
          background: rgba(245, 158, 11, 0.2);
          border-color: rgba(245, 158, 11, 0.48);
          color: #fde68a;
        }

        .sh-top-actions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          flex-shrink: 0;
        }
        .myride-portal-btn, .sync-btn, .settings-btn {
          border-radius: 12px;
          padding: 9px 14px;
          font-size: 12.5px;
          font-weight: 800;
          cursor: pointer;
          text-decoration: none;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
        }
        .myride-portal-btn {
          background: rgba(30, 41, 59, 0.95);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.35);
        }
        .sync-btn {
          background: linear-gradient(135deg, #f59e0b, #d97706);
          color: #0f172a;
          border: none;
          box-shadow: 0 4px 14px rgba(245, 158, 11, 0.35);
        }
        .settings-btn {
          background: rgba(30, 41, 59, 0.95);
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.28);
        }

        /* Main Split Grid - minmax(0, ...) guarantees children never blow out width */
        .sh-main-grid {
          width: 100%;
          min-width: 0;
          display: grid;
          grid-template-columns: minmax(0, 1.18fr) minmax(0, 1fr);
          gap: 18px;
          align-items: start;
        }
        :host([data-layout="large"]) .sh-main-grid {
          grid-template-columns: minmax(0, 1.24fr) minmax(0, 1fr);
          gap: 24px;
        }
        :host([data-layout="tablet"]) .sh-main-grid,
        :host([data-layout="mobile"]) .sh-main-grid {
          grid-template-columns: minmax(0, 1fr);
        }
        @media (max-width: 1080px) {
          .sh-main-grid {
            grid-template-columns: minmax(0, 1fr);
          }
        }

        /* Panels - Opaque surface eliminates any two-tone background split */
        .sh-panel {
          width: 100%;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
          background-color: #0e1628;
          background-image: linear-gradient(165deg, rgba(18, 28, 49, 0.97), rgba(10, 15, 28, 0.99));
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 22px;
          padding: 20px;
          display: flex;
          flex-direction: column;
          gap: 15px;
          box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
        }
        :host([data-layout="large"]) .sh-panel {
          padding: 24px;
          gap: 18px;
        }
        .bus-panel {
          border-top: 3px solid #f59e0b;
        }
        .weather-panel {
          border-top: 3px solid #38bdf8;
        }

        .panel-header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 10px;
          flex-wrap: wrap;
          min-width: 0;
        }
        .panel-header > div:first-child {
          min-width: 0;
          flex: 1;
        }
        .panel-eyebrow {
          font-size: 10.5px;
          font-weight: 800;
          letter-spacing: 0.07em;
          color: #94a3b8;
          overflow-wrap: anywhere;
        }
        .panel-title {
          margin: 3px 0 0;
          font-size: 20px;
          font-weight: 800;
          color: #ffffff;
          line-height: 1.25;
          overflow-wrap: anywhere;
        }
        :host([data-layout="large"]) .panel-title {
          font-size: 23px;
        }

        .bus-status-badge {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11.5px;
          font-weight: 800;
          padding: 5px 12px;
          border-radius: 999px;
          flex-shrink: 0;
        }
        .bus-status-badge.enroute {
          background: rgba(16, 185, 129, 0.18);
          color: #34d399;
          border: 1px solid rgba(16, 185, 129, 0.45);
        }
        .bus-status-badge.approaching {
          background: rgba(245, 158, 11, 0.22);
          color: #fbbf24;
          border: 1px solid rgba(245, 158, 11, 0.52);
        }
        .bus-status-badge.arrived {
          background: rgba(56, 189, 248, 0.22);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.52);
        }
        .bus-status-badge.live-window {
          background: rgba(239, 68, 68, 0.24);
          color: #fca5a5;
          border: 1px solid rgba(239, 68, 68, 0.65);
          box-shadow: 0 0 14px rgba(239, 68, 68, 0.35);
        }
        .bus-status-badge.live-gps {
          background: rgba(16, 185, 129, 0.22);
          color: #6ee7b7;
          border: 1px solid rgba(52, 211, 153, 0.62);
          box-shadow: 0 0 14px rgba(16, 185, 129, 0.3);
        }
        .bus-status-badge.delayed {
          background: rgba(245, 158, 11, 0.26);
          color: #fde68a;
          border: 1px solid rgba(245, 158, 11, 0.72);
          box-shadow: 0 0 14px rgba(245, 158, 11, 0.32);
        }
        .bus-status-badge.schedule-est {
          background: rgba(51, 65, 85, 0.55);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.38);
        }
        .pulse-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: currentColor;
          flex-shrink: 0;
        }

        /* Live SignalR GPS vs Schedule Estimate Status Strip */
        .live-morning-banner {
          width: 100%;
          min-width: 0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px;
          padding: 9px 14px;
          border-radius: 13px;
          font-size: 11.5px;
          font-weight: 700;
        }
        .live-morning-banner.active-live,
        .live-morning-banner.delayed-banner {
          background: linear-gradient(135deg, rgba(245, 158, 11, 0.24), rgba(239, 68, 68, 0.16));
          border: 1px solid rgba(251, 191, 36, 0.58);
          color: #fef3c7;
          box-shadow: 0 4px 16px rgba(245, 158, 11, 0.18);
        }
        .live-morning-banner.live-gps-banner {
          background: linear-gradient(135deg, rgba(16, 185, 129, 0.2), rgba(14, 165, 233, 0.14));
          border: 1px solid rgba(52, 211, 153, 0.52);
          color: #d1fae5;
          box-shadow: 0 4px 16px rgba(16, 185, 129, 0.18);
        }
        .live-morning-banner.armed-live,
        .live-morning-banner.schedule-banner {
          background: #0a101f;
          border: 1px solid rgba(148, 163, 184, 0.3);
          color: #cbd5e1;
        }
        .lmb-left {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          flex: 1 1 200px;
        }
        .lmb-dot {
          width: 9px;
          height: 9px;
          border-radius: 50%;
          background: #94a3b8;
          flex-shrink: 0;
        }
        .lmb-dot.pulsing {
          background: #f59e0b;
          box-shadow: 0 0 8px #f59e0b;
          animation: lmbPulse 1.2s infinite ease-in-out;
        }
        .lmb-dot.pulsing-green {
          background: #10b981;
          box-shadow: 0 0 8px #10b981;
          animation: lmbPulse 1.2s infinite ease-in-out;
        }
        @keyframes lmbPulse {
          0%, 100% { transform: scale(1); opacity: 1; }
          50% { transform: scale(1.35); opacity: 0.55; }
        }
        .lmb-right {
          display: flex;
          align-items: center;
          gap: 7px;
          color: #cbd5e1;
          font-size: 11px;
          font-variant-numeric: tabular-nums;
          flex-shrink: 0;
        }
        .lmb-exit-preview {
          background: rgba(239, 68, 68, 0.2);
          color: #fca5a5;
          border: 1px solid rgba(239, 68, 68, 0.45);
          border-radius: 8px;
          padding: 2px 8px;
          font-size: 10.5px;
          font-weight: 800;
          cursor: pointer;
        }

        /* Weekend / No School Card */
        .no-school-card {
          background: linear-gradient(145deg, #152036, #0d1424);
          border: 1px solid rgba(56, 189, 248, 0.3);
          border-radius: 20px;
          padding: 36px 20px;
          text-align: center;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 12px;
        }
        .nsc-icon {
          width: 72px;
          height: 72px;
          border-radius: 22px;
          background: rgba(56, 189, 248, 0.14);
          border: 1.5px solid rgba(56, 189, 248, 0.4);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 38px;
        }
        .nsc-title {
          margin: 4px 0 0;
          font-size: 21px;
          font-weight: 900;
          color: #ffffff;
        }
        .nsc-desc {
          margin: 0;
          max-width: 460px;
          font-size: 13.5px;
          line-height: 1.5;
          color: #cbd5e1;
        }
        .nsc-info-pills {
          display: flex;
          flex-direction: column;
          gap: 8px;
          margin-top: 6px;
          width: 100%;
          max-width: 460px;
        }
        .nsc-pill {
          background: #090e1a;
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 12px;
          padding: 10px 14px;
          font-size: 12.5px;
          color: #e2e8f0;
        }
        .nsc-preview-btn {
          margin-top: 8px;
          background: #1e293b;
          color: #bae6fd;
          border: 1px solid rgba(56, 189, 248, 0.38);
          border-radius: 11px;
          padding: 8px 16px;
          font-size: 12px;
          font-weight: 800;
          cursor: pointer;
        }
        .nsc-preview-btn:hover {
          border-color: #38bdf8;
          color: #ffffff;
        }

        /* Bus Hero Arrival Countdown */
        .bus-hero-card {
          width: 100%;
          min-width: 0;
          background-color: #141c2c;
          background-image: linear-gradient(135deg, rgba(245, 158, 11, 0.18), rgba(14, 21, 37, 0.98));
          border: 1px solid rgba(245, 158, 11, 0.42);
          border-radius: 18px;
          padding: 16px 18px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 14px;
          flex-wrap: wrap;
        }
        :host([data-layout="large"]) .bus-hero-card {
          padding: 20px 22px;
        }
        .bh-left {
          display: flex;
          align-items: center;
          gap: 14px;
          flex: 1 1 200px;
          min-width: 0;
        }
        .bh-left > div:last-child {
          min-width: 0;
          flex: 1;
        }
        .bh-bus-icon {
          width: 54px;
          height: 54px;
          border-radius: 15px;
          background: rgba(245, 158, 11, 0.22);
          border: 1.5px solid rgba(251, 191, 36, 0.5);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 30px;
          flex-shrink: 0;
        }
        :host([data-layout="large"]) .bh-bus-icon {
          width: 62px;
          height: 62px;
          font-size: 34px;
        }
        .bh-bus-title {
          font-size: 16px;
          font-weight: 900;
          color: #fde68a;
          line-height: 1.25;
          overflow-wrap: anywhere;
        }
        :host([data-layout="large"]) .bh-bus-title {
          font-size: 18.5px;
        }
        .bh-status-line {
          font-size: 13.5px;
          font-weight: 700;
          color: #ffffff;
          margin-top: 3px;
          line-height: 1.35;
          overflow-wrap: anywhere;
        }
        :host([data-layout="large"]) .bh-status-line {
          font-size: 14.5px;
        }
        .bh-stop-line {
          font-size: 12px;
          color: #cbd5e1;
          margin-top: 4px;
          line-height: 1.35;
          overflow-wrap: anywhere;
        }
        .bh-eta-box {
          background: #090d18;
          border: 1.5px solid rgba(251, 191, 36, 0.55);
          border-radius: 15px;
          padding: 10px 18px;
          text-align: center;
          min-width: 112px;
          flex-shrink: 0;
        }
        .bh-eta-box.eta-delayed {
          border-color: rgba(245, 158, 11, 0.85);
          background: linear-gradient(160deg, rgba(245, 158, 11, 0.14), #090d18);
        }
        .bh-eta-box.eta-early {
          border-color: rgba(52, 211, 153, 0.75);
          background: linear-gradient(160deg, rgba(16, 185, 129, 0.14), #090d18);
        }
        .bh-eta-num {
          font-size: 30px;
          font-weight: 900;
          color: #fbbf24;
          line-height: 1;
        }
        :host([data-layout="large"]) .bh-eta-num {
          font-size: 36px;
        }
        .bh-eta-num small {
          font-size: 15px;
          font-weight: 700;
        }
        .bh-eta-sub {
          font-size: 11.5px;
          font-weight: 700;
          color: #94a3b8;
          margin-top: 3px;
        }
        .bh-eta-box.eta-delayed .bh-eta-sub {
          color: #fde68a;
        }

        /* Pickup & Dropoff Live vs Scheduled Diff Strip */
        .pickup-diff-strip {
          width: 100%;
          min-width: 0;
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }
        .pt-card {
          min-width: 0;
          background: #0a101e;
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 14px;
          padding: 10px 13px;
          display: flex;
          flex-direction: column;
          gap: 5px;
        }
        .pt-card.pt-delayed {
          background: linear-gradient(145deg, rgba(245, 158, 11, 0.16), rgba(15, 23, 42, 0.96));
          border-color: rgba(251, 191, 36, 0.58);
        }
        .pt-card.pt-early {
          background: linear-gradient(145deg, rgba(16, 185, 129, 0.16), rgba(15, 23, 42, 0.96));
          border-color: rgba(52, 211, 153, 0.55);
        }
        .pt-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          flex-wrap: wrap;
        }
        .pt-lbl {
          font-size: 10px;
          font-weight: 800;
          letter-spacing: 0.04em;
          color: #94a3b8;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pt-delta {
          font-size: 10px;
          font-weight: 900;
          padding: 2px 7px;
          border-radius: 999px;
          white-space: nowrap;
        }
        .pt-delta.delayed {
          background: rgba(245, 158, 11, 0.24);
          color: #fde68a;
          border: 1px solid rgba(251, 191, 36, 0.6);
        }
        .pt-delta.early {
          background: rgba(16, 185, 129, 0.22);
          color: #6ee7b7;
          border: 1px solid rgba(52, 211, 153, 0.55);
        }
        .pt-delta.ontime {
          background: rgba(56, 189, 248, 0.15);
          color: #7dd3fc;
          border: 1px solid rgba(56, 189, 248, 0.35);
        }
        .pt-ride-min {
          font-size: 10px;
          font-weight: 700;
          color: #94a3b8;
          white-space: nowrap;
        }
        .pt-time-row {
          display: flex;
          align-items: baseline;
          gap: 8px;
          flex-wrap: wrap;
        }
        .pt-actual {
          font-size: 19px;
          font-weight: 900;
          color: #ffffff;
          font-variant-numeric: tabular-nums;
          line-height: 1.1;
        }
        .pt-card.pt-delayed .pt-actual {
          color: #fbbf24;
        }
        .pt-card.pt-early .pt-actual {
          color: #34d399;
        }
        .pt-was {
          font-size: 12px;
          font-weight: 700;
          font-style: italic;
          color: #fca5a5;
          text-decoration: line-through;
          text-decoration-color: rgba(252, 165, 165, 0.55);
        }
        .pt-sched-ok {
          font-size: 11px;
          font-weight: 700;
          color: #64748b;
        }

        /* Bus Telemetry Strip */
        .bus-metrics-strip {
          width: 100%;
          min-width: 0;
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 10px;
        }
        .bm-card {
          min-width: 0;
          background: #0a101e;
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 13px;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 3px;
          overflow: hidden;
        }
        .bm-lbl {
          font-size: 10px;
          font-weight: 800;
          color: #64748b;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .bm-val {
          font-size: 13.5px;
          font-weight: 800;
          color: #f8fafc;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        :host([data-layout="large"]) .bm-val {
          font-size: 15px;
        }

        /* Stop-by-Stop Timeline */
        .route-timeline-box {
          width: 100%;
          min-width: 0;
          background: #0a101e;
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 16px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 14px;
          overflow: hidden;
        }
        .rt-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          min-width: 0;
        }
        .rt-title {
          font-size: 12.5px;
          font-weight: 800;
          color: #e2e8f0;
          overflow-wrap: anywhere;
        }

        .rt-progress-track {
          position: relative;
          height: 10px;
          background: #1e293b;
          border-radius: 999px;
          margin: 6px 12px;
        }
        .rt-progress-fill {
          height: 100%;
          border-radius: 999px;
          background: linear-gradient(90deg, #38bdf8, #f59e0b);
          transition: width 0.35s ease;
        }
        .rt-bus-knob {
          position: absolute;
          top: 50%;
          transform: translate(-50%, -50%);
          width: 30px;
          height: 30px;
          border-radius: 50%;
          background: #f59e0b;
          border: 2px solid #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 15px;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
          transition: left 0.35s ease;
        }

        .rt-stops-row {
          width: 100%;
          min-width: 0;
          display: grid;
          grid-template-columns: repeat(5, minmax(0, 1fr));
          gap: 4px;
        }
        .rt-stop-node {
          min-width: 0;
          background: transparent;
          border: none;
          color: #94a3b8;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 4px;
          padding: 2px;
          overflow: hidden;
        }
        .rsn-dot {
          width: 26px;
          height: 26px;
          border-radius: 50%;
          background: #1e293b;
          border: 1.5px solid rgba(148, 163, 184, 0.35);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 12px;
          font-weight: 800;
          color: #cbd5e1;
          flex-shrink: 0;
        }
        .rt-stop-node.passed .rsn-dot {
          background: rgba(16, 185, 129, 0.22);
          border-color: #34d399;
          color: #34d399;
        }
        .rt-stop-node.home-node .rsn-dot {
          background: rgba(245, 158, 11, 0.24);
          border-color: #fbbf24;
        }
        .rsn-lbl {
          width: 100%;
          font-size: 10.5px;
          font-weight: 700;
          text-align: center;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        /* Bus Map Viewport - Dual-purpose sizing (tall 430-510px on Desktop/Large Screen, compact 295px on Phone) */
        .bus-map-toolbar {
          width: 100%;
          min-width: 0;
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
        }
        .bmt-left {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          min-width: 0;
        }
        .map-tool-btn {
          background: #1e293b;
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.28);
          border-radius: 9px;
          padding: 6px 11px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          white-space: nowrap;
        }
        .map-tool-btn:hover {
          border-color: #fbbf24;
          color: #ffffff;
        }
        .map-tool-btn.active-tool {
          background: rgba(16, 185, 129, 0.22);
          border-color: rgba(52, 211, 153, 0.65);
          color: #a7f3d0;
        }

        .myride-runs-strip {
          width: 100%;
          min-width: 0;
          display: flex;
          flex-wrap: wrap;
          gap: 7px;
        }
        .myride-run-chip {
          background: #0b1120;
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 999px;
          padding: 6px 12px;
          font-size: 11.5px;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          transition: all 0.18s ease;
          max-width: 100%;
        }
        .myride-run-chip:hover {
          border-color: rgba(251, 191, 36, 0.55);
          color: #f8fafc;
        }
        .myride-run-chip.active {
          background: linear-gradient(135deg, rgba(245, 158, 11, 0.24), rgba(234, 179, 8, 0.14));
          color: #fde68a;
          border-color: rgba(251, 191, 36, 0.75);
          box-shadow: 0 2px 10px rgba(245, 158, 11, 0.2);
        }

        .schedule-footer {
          width: 100%;
          min-width: 0;
          display: grid;
          grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
          gap: 10px;
        }
        .schedule-footer.three-cols {
          grid-template-columns: minmax(0, 1fr);
        }
        .sf-item {
          min-width: 0;
          background: #0a101e;
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 13px;
          padding: 10px 13px;
          display: flex;
          align-items: center;
          gap: 10px;
          transition: all 0.18s ease;
          overflow: hidden;
        }
        .sf-item > div:last-child {
          min-width: 0;
          flex: 1;
        }
        .sf-item.active-run-card {
          background: rgba(245, 158, 11, 0.14);
          border-color: rgba(251, 191, 36, 0.55);
        }
        .sf-ic {
          font-size: 20px;
          flex-shrink: 0;
        }
        .sf-lbl {
          font-size: 10px;
          font-weight: 800;
          color: #64748b;
          overflow-wrap: anywhere;
        }
        .sf-val {
          font-size: 12.5px;
          font-weight: 800;
          color: #e2e8f0;
          margin-top: 1px;
          overflow-wrap: anywhere;
        }

        /* =========================================================
         * PHONE VIEW SIZING (data-layout="mobile" & <= 680px)
         * Compact, thumb-friendly, zero horizontal overflow
         * ========================================================= */
        :host([data-layout="mobile"]) .sh-topbar {
          padding: 12px 13px;
          border-radius: 17px;
          gap: 10px;
        }
        :host([data-layout="mobile"]) .sh-logo {
          width: 42px;
          height: 42px;
          font-size: 22px;
          border-radius: 13px;
        }
        :host([data-layout="mobile"]) .sh-eyebrow {
          font-size: 9.5px;
        }
        :host([data-layout="mobile"]) .sh-title {
          font-size: 17px;
          margin: 2px 0 5px;
        }
        :host([data-layout="mobile"]) .kid-pill,
        :host([data-layout="mobile"]) .school-pill,
        :host([data-layout="mobile"]) .bus-pill {
          font-size: 10.5px;
          padding: 3px 8px;
        }
        :host([data-layout="mobile"]) .sh-top-actions {
          width: 100%;
        }
        :host([data-layout="mobile"]) .sync-btn {
          width: 100%;
          padding: 8px 12px;
          font-size: 12px;
        }
        :host([data-layout="mobile"]) .sh-panel {
          padding: 13px 12px;
          border-radius: 18px;
          gap: 11px;
        }
        :host([data-layout="mobile"]) .panel-title {
          font-size: 17px;
        }
        :host([data-layout="mobile"]) .bus-status-badge {
          font-size: 10.5px;
          padding: 4px 9px;
        }
        :host([data-layout="mobile"]) .live-morning-banner {
          padding: 8px 10px;
          font-size: 10.5px;
        }
        :host([data-layout="mobile"]) .myride-runs-strip {
          flex-wrap: nowrap;
          overflow-x: auto;
          padding-bottom: 4px;
          -webkit-overflow-scrolling: touch;
        }
        :host([data-layout="mobile"]) .myride-run-chip {
          flex-shrink: 0;
          font-size: 10.5px;
          padding: 5px 10px;
        }
        :host([data-layout="mobile"]) .bus-hero-card {
          flex-direction: column;
          align-items: stretch;
          padding: 12px;
          gap: 10px;
        }
        :host([data-layout="mobile"]) .bh-left {
          flex: 1 1 auto;
          gap: 10px;
        }
        :host([data-layout="mobile"]) .bh-bus-icon {
          width: 44px;
          height: 44px;
          font-size: 24px;
        }
        :host([data-layout="mobile"]) .bh-bus-title {
          font-size: 14.5px;
        }
        :host([data-layout="mobile"]) .bh-status-line {
          font-size: 12px;
        }
        :host([data-layout="mobile"]) .bh-stop-line {
          font-size: 11px;
        }
        :host([data-layout="mobile"]) .bh-eta-box {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 8px 14px;
          width: 100%;
        }
        :host([data-layout="mobile"]) .bh-eta-num {
          font-size: 22px !important;
        }
        :host([data-layout="mobile"]) .bh-eta-sub {
          margin-top: 0;
          font-size: 11px;
        }
        :host([data-layout="mobile"]) .bus-metrics-strip {
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 8px;
        }
        :host([data-layout="mobile"]) .bm-card {
          padding: 8px 10px;
        }
        :host([data-layout="mobile"]) .bm-val {
          font-size: 12px;
        }
        :host([data-layout="mobile"]) .route-timeline-box {
          padding: 11px 10px;
          gap: 10px;
        }
        :host([data-layout="mobile"]) .rt-title {
          font-size: 11.5px;
        }
        :host([data-layout="mobile"]) .rsn-dot {
          width: 23px;
          height: 23px;
          font-size: 11px;
        }
        :host([data-layout="mobile"]) .rsn-lbl {
          font-size: 9.5px;
        }
        :host([data-layout="mobile"]) .map-tool-btn {
          padding: 5px 8px;
          font-size: 10.5px;
        }
        :host([data-layout="mobile"]) .schedule-footer {
          grid-template-columns: minmax(0, 1fr);
          gap: 8px;
        }
        :host([data-layout="mobile"]) .sf-item {
          padding: 9px 11px;
        }
        :host([data-layout="mobile"]) .sf-val {
          font-size: 11.5px;
        }

        /* Media query fallback for phone viewports */
        @media (max-width: 680px) {
          .sh-topbar { padding: 12px 13px; border-radius: 17px; gap: 10px; }
          .sh-logo { width: 42px; height: 42px; font-size: 22px; }
          .sh-title { font-size: 17px; }
          .sh-panel { padding: 13px 12px; border-radius: 18px; gap: 11px; }
          .panel-title { font-size: 17px; }
          .myride-runs-strip { flex-wrap: nowrap; overflow-x: auto; }
          .myride-run-chip { flex-shrink: 0; font-size: 10.5px; }
          .bus-hero-card { flex-direction: column; align-items: stretch; padding: 12px; }
          .bh-eta-box { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 8px 14px; }
          .bus-metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .schedule-footer { grid-template-columns: minmax(0, 1fr); }
        }

        /* Toast */
        .sh-toast {
          position: fixed;
          bottom: 24px;
          left: 50%;
          transform: translateX(-50%) translateY(20px);
          background: rgba(15, 23, 42, 0.96);
          color: #f8fafc;
          border: 1px solid rgba(251, 191, 36, 0.5);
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
        .sh-toast.visible {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }

        .sh-loading {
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
          border: 3px solid rgba(245, 158, 11, 0.2);
          border-top-color: #f59e0b;
          animation: spin 0.9s linear infinite;
        }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
      </style>
      <div class="sh-container" id="sh-content"></div>
      <div class="sh-toast" id="sh-toast"></div>
    `;

    this.shadowRoot.addEventListener('click', (e) => this._handleClick(e));
    this._bindResponsiveLayout((layout) => this._syncMapHeightForLayout(layout));
    this._updateUI();
  }

  getCardSize() {
    return 12;
  }
}

// === Card Registration & Live Hot-Upgrade Hook ===
const SCHOOL_HUB_VER = 61;
window.HubCore.registerCard(
  'unified-school-hub',
  UnifiedSchoolHub,
  SCHOOL_HUB_VER,
  {
    name: 'Unified Kids School Bus & Weather Hub',
    description: 'My Ride K-12 live school bus route tracker alongside school-day weather and bus stop outfit advisor.',
  },
  (el, ver) => {
    if ((el._schoolHubVersion || 0) < ver) {
      el._schoolHubVersion = ver;
      el._mapStyle = el._mapStyle || 'satellite';
      el._autoZoom = true;
      el._mapEl = null;
      el._weatherEl = null;
      el._autoFittedOnce = false;
      el._lastActiveRunId = null;
      el._previewWeekdayOnWeekend = false;
      el._lastRefreshTs = Date.now();
      if (el._pollTimer) { clearInterval(el._pollTimer); el._pollTimer = null; }
      if (el._liveTicker) { clearInterval(el._liveTicker); el._liveTicker = null; }
      if (typeof el.connectedCallback === 'function') el.connectedCallback();
      if (typeof el._render === 'function') el._render();
      if (typeof el._fetchSchoolData === 'function') el._fetchSchoolData(false);
    }
  }
);
