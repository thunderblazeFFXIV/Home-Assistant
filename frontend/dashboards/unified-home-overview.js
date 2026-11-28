/**
 * Unified Home Overview Dashboard
 * Custom Lovelace Panel Card: custom:unified-home-overview
 *
 * Executive floor-first & room-tabbed smart home control center:
 *  - Hero Banner: greeting, weather & dual-zone thermostat pills, whole-home KPI
 *    controls (lights, TVs, locks, EV battery summary), Guest Wi-Fi, and quick nav.
 *  - Collapsible Calendar & Compact Shopping strips (with photo/receipt scanner).
 *  - Tier 1 (Floors): All Home | First Floor | Second Floor | Basement | Outside.
 *  - Tier 2 (Rooms): Room tabs with active-glow indicators and categorized device
 *    cards (lights/fans/dimmers/color, climate, humidifiers/dehumidifiers/purifiers,
 *    locks, smoke/CO detectors, Powerwall, media/WoL, appliances, vacuums, EVs, cameras).
 *
 * Integrations: HubHomeRegistry (floor/room model), HubControls, HubCalendar,
 * HubAppliances, HubShoppingScan, HubGuestWifi, <hub-camera-view>, <hub-weather>,
 * and HubModal portals. Uses TTL-bounded optimistic overlays and entity signature
 * diffing to keep interactions snappy and suppress unrelated HA re-renders.
 */

class UnifiedHomeOverview extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle & State Initialization ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._overviewVersion = 42;
    this._guestWifi = null;
    this._climateModalOpen = false;
    this._lastClimateModalSig = '';
    this._weatherModalOpen = false;
    this._weatherViewEl = null;
    this._teslaFallback = null;
    this._teslaFallbackAt = 0;
    this._teslaFallbackLoading = false;
    this._initialized = false;
    this._activeFloor = 'home';   // 'home' | 'first_floor' | 'second_floor' | 'basement' | 'outside'
    this._activeRoom = 'all';     // 'all' | <roomId>
    this._lastSig = '';
    this._ensureRuntimeState();
    this._isDraggingSlider = false;
    this._cameraModal = null;
    this._camViewEl = null;
    this._boundGuestChange = (e) => {
      if (e && e.detail && e.detail.data) {
        this._guestWifi = e.detail.data;
        this._renderHero();
      }
    };
    // Re-initialize floor/room model if HubHomeRegistry finished loading after this element constructed.
    this._boundRegistryReady = () => {
      if (!this._rooms || !this._rooms.length) {
        this._initModel();
        this._lastSig = '';
        this._updateUI();
      }
    };

    this._initCalendarState();
    this._initShoppingState();

    try {
      const savedFloor = window.sessionStorage.getItem('hub_overview_floor');
      const savedRoom = window.sessionStorage.getItem('hub_overview_room');
      if (savedFloor) this._activeFloor = savedFloor;
      if (savedRoom) this._activeRoom = savedRoom;
    } catch (_) {}

    this._initModel();
  }

  _initCalendarState() {
    this._calRange = 'week'; // 'today' | 'week' | 'two_weeks' | 'month'
    this._calFilter = 'all'; // 'all' | <entity_id>
    this._calRawEvents = [];
    this._calEvents = [];
    this._calLoading = false;
    this._calError = '';
    this._calLastFetch = 0;
    this._calExpanded = false;
    this._calCollapsed = false;
    this._calModalEvent = null;
    this._calTimer = null;
    try {
      const savedRange = window.sessionStorage.getItem('hub_overview_cal_range');
      if (savedRange && ['today', 'week', 'two_weeks', 'month'].includes(savedRange)) this._calRange = savedRange;
      const savedFilter = window.sessionStorage.getItem('hub_overview_cal_filter');
      if (savedFilter) this._calFilter = savedFilter;
      const savedCollapsed = window.sessionStorage.getItem('hub_overview_cal_collapsed');
      if (savedCollapsed === '1') this._calCollapsed = true;
    } catch (_) {}
    this._collapsedFloors = {};
    try {
      const savedFloors = window.sessionStorage.getItem('hub_overview_floor_collapsed');
      if (savedFloors) {
        const parsed = JSON.parse(savedFloors);
        if (parsed && typeof parsed === 'object') this._collapsedFloors = parsed;
      }
    } catch (_) {}
  }

  _initShoppingState() {
    this._shopData = null;
    this._shopLoading = false;
    this._shopLastFetch = 0;
    this._shopTimer = null;
    this._shopScanDraft = null;
    this._shopCollapsed = false;
    try {
      if (window.sessionStorage.getItem('hub_overview_shop_collapsed') === '1') this._shopCollapsed = true;
    } catch (_) {}
  }

  _initModel() {
    const model = window.HubHomeRegistry ? window.HubHomeRegistry.getOverviewModel() : { floors: [], rooms: [] };
    this._floors = model.floors;
    this._rooms = model.rooms;
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 10;
  }

  // Initializes transient maps and shares the optimistic state map across hot-upgraded card instances.
  _ensureRuntimeState() {
    window.__hubOverviewOptimistic = window.__hubOverviewOptimistic || {};
    this._optimistic = window.__hubOverviewOptimistic;
    if (!this._sliderTimers || typeof this._sliderTimers !== 'object') this._sliderTimers = {};
    if (!this._climateTimers || typeof this._climateTimers !== 'object') this._climateTimers = {};
    if (!this._vehBusy || typeof this._vehBusy !== 'object') this._vehBusy = {};
    if (!this._dwBusy || typeof this._dwBusy !== 'object') this._dwBusy = {};
    if (typeof this._moenBusy === 'undefined') this._moenBusy = false;
    if (!this._moenTemp) this._moenTemp = 'coldest';
    if (typeof this._toastTimer === 'undefined') this._toastTimer = null;
  }

  connectedCallback() {
    this._ensureRuntimeState();
    if ((!this._rooms || !this._rooms.length) && window.HubHomeRegistry) this._initModel();
    this._installPullToRefreshBlocker();
    window.addEventListener('hub-guest-wifi-change', this._boundGuestChange);
    window.addEventListener('hub-home-registry-ready', this._boundRegistryReady);
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    this._ensureCalendarTimer();
    this._ensureShoppingTimer();
    if (this._hass) {
      this._lastSig = '';
      this._updateUI();
      void this._fetchCalendarEvents(false);
      void this._fetchShoppingStatus(false);
    }
  }

  // Tears down background timers, active WebRTC camera streams, event listeners, and modal portals.
  disconnectedCallback() {
    window.removeEventListener('hub-guest-wifi-change', this._boundGuestChange);
    window.removeEventListener('hub-home-registry-ready', this._boundRegistryReady);
    if (this._calTimer) {
      clearInterval(this._calTimer);
      this._calTimer = null;
    }
    if (this._shopTimer) {
      clearInterval(this._shopTimer);
      this._shopTimer = null;
    }
    if (this._camViewEl && typeof this._camViewEl.teardown === 'function') {
      this._camViewEl.teardown();
    }
    this._camViewEl = null;
    this._weatherViewEl = null;
    this._closePortals(['ov-cam', 'ov-cal', 'hub-guest-wifi', 'ov-climate', 'ov-weather', 'hub-shop-scan']);
  }

  set hass(hass) {
    this._ensureRuntimeState();
    this._hass = hass;
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    if (!this._calLastFetch && !this._calLoading) {
      this._ensureCalendarTimer();
      void this._fetchCalendarEvents(false);
    }
    if (!this._shopLastFetch && !this._shopLoading) {
      this._ensureShoppingTimer();
      void this._fetchShoppingStatus(false);
    }
    // Skip DOM rebuilds while the user is actively dragging a slider thumb, and only
    // re-render when the tracked entity signature actually changes.
    if (this._isDraggingSlider) return;
    const sig = this._computeSig(hass);
    if (sig !== this._lastSig) {
      this._lastSig = sig;
      this._updateUI();
    }
  }

  // === Entity State & Optimistic Overlay Helpers ===

  _getState(entityId) {
    if (!this._hass || !entityId) return null;
    return this._hass.states[entityId] || null;
  }

  _isEntityAvailable(entityId) {
    const st = this._getState(entityId);
    return Boolean(st && st.state !== 'unavailable' && st.state !== 'unknown');
  }

  // Returns the unexpired optimistic state if present, otherwise falls back to live HA state.
  _getEffectiveState(entityId) {
    const opt = this._optimistic[entityId];
    if (opt && Date.now() < opt.expires) return opt.state;
    const st = this._getState(entityId);
    return st ? st.state : 'unavailable';
  }

  _getEffectiveBrightnessPct(entityId) {
    const opt = this._optimistic[entityId];
    if (opt && Date.now() < opt.expires && typeof opt.brightness === 'number') return opt.brightness;
    const st = this._getState(entityId);
    if (!st || st.state !== 'on') return 0;
    if (entityId.startsWith('fan.') && typeof st.attributes.percentage === 'number') {
      return Math.max(1, Math.round(st.attributes.percentage));
    }
    if (typeof st.attributes.brightness === 'number') {
      return Math.max(1, Math.round((st.attributes.brightness / 255) * 100));
    }
    return 100;
  }

  _isDimmable(entityId) {
    return window.HubControls ? window.HubControls.isDimmable(this._getState(entityId), entityId) : false;
  }

  _supportsColor(entityId) {
    return window.HubControls ? window.HubControls.supportsColor(this._getState(entityId), entityId) : false;
  }

  _getVisibleLights(room) {
    return (room.lights || []).filter((l) => {
      const st = this._getState(l.id);
      if (!st) return false;
      if (l.optional && (st.state === 'unavailable' || st.state === 'unknown')) return false;
      return true;
    });
  }

  // Aggregates active device counts, alerts, and environmental readings for room cards and tab dots.
  _getRoomActiveStats(room) {
    const lights = this._getVisibleLights(room);
    let lightsOn = 0;
    let fansOn = 0;
    for (const l of lights) {
      if (this._getEffectiveState(l.id) === 'on') {
        if (l.isFan) fansOn++;
        else lightsOn++;
      }
    }
    let mediaActive = false;
    for (const m of room.media || []) {
      const s = this._getEffectiveState(m.id);
      if (s === 'playing' || s === 'on' || s === 'buffering') mediaActive = true;
    }
    const humOn = room.humidifier && this._getEffectiveState(room.humidifier.id) === 'on';
    const dehumOn = room.dehumidifier && this._getEffectiveState(room.dehumidifier.id) === 'on';
    const purifierOn = room.airPurifier && this._getEffectiveState(room.airPurifier.id) === 'on';
    const purifierIaq = room.airPurifier && room.airPurifier.iaqSensor ? this._getState(room.airPurifier.iaqSensor)?.state : null;
    const vacActive = room.vacuum && ['cleaning', 'returning'].includes(this._getEffectiveState(room.vacuum.id));
    const lockUnlocked = (room.locks || []).some((lk) => this._getEffectiveState(lk.id) === 'unlocked');
    const smokeAlert = (room.smokeDetectors || []).some((sd) => {
      const s = this._getState(sd.smokeAlarm || sd.id)?.state;
      const c = this._getState(sd.coAlarm)?.state;
      const b = this._getState(sd.batteryLow)?.state;
      const m = this._getState(sd.malfunction)?.state;
      return s === 'on' || c === 'on' || b === 'on' || m === 'on';
    });
    const dwMachine = room.dishwasher ? String(this._getEffectiveState(room.dishwasher.machineState) || '').toLowerCase() : '';
    const dwJob = room.dishwasher ? String(this._getEffectiveState(room.dishwasher.jobState) || '').toLowerCase() : '';
    const dwRunning = Boolean(
      room.dishwasher
      && (dwMachine === 'run' || dwMachine === 'pause' || (dwJob && !['none', 'unknown', 'unavailable', 'finish', ''].includes(dwJob)))
    );
    const faucetState = room.faucet ? String(this._getEffectiveState(room.faucet.id) || '').toLowerCase() : '';
    const faucetRunning = faucetState === 'running' || faucetState === 'dispensing';

    const tempSt = room.tempSensor ? this._getState(room.tempSensor) : null;
    const humSt = room.humSensor ? this._getState(room.humSensor) : null;
    const temp = this._readTempF(tempSt);
    const hum = humSt && !Number.isNaN(Number(humSt.state)) ? Math.round(Number(humSt.state)) : null;

    return {
      lightsOn,
      fansOn,
      totalLights: lights.filter((l) => !l.isFan).length,
      mediaActive,
      humOn,
      dehumOn,
      purifierOn,
      purifierIaq: purifierIaq && !['unavailable', 'unknown', ''].includes(String(purifierIaq).toLowerCase()) ? String(purifierIaq) : null,
      vacActive,
      dwRunning,
      faucetRunning,
      lockUnlocked,
      smokeAlert,
      anyActive: lightsOn > 0 || fansOn > 0 || mediaActive || humOn || dehumOn || purifierOn || vacActive || dwRunning || faucetRunning || smokeAlert,
      temp,
      hum,
    };
  }

  _readTempF(st) {
    if (!st || st.state === 'unavailable' || st.state === 'unknown') return null;
    const raw = Number(st.state);
    if (Number.isNaN(raw)) return null;
    const unit = String(st.attributes?.unit_of_measurement || '').trim();
    if (unit === '°C' || unit === 'C') return Math.round((raw * 9) / 5 + 32);
    return Math.round(raw);
  }

  _getFloorRooms(floorId) {
    return this._rooms.filter((r) => r.floor === floorId);
  }

  _getFloorLights(floorId, includeFans = false) {
    const out = [];
    const seen = new Set();
    const rooms = floorId === 'home' ? this._rooms : this._getFloorRooms(floorId);
    for (const r of rooms) {
      for (const l of this._getVisibleLights(r)) {
        if (!includeFans && l.isFan) continue;
        if (!seen.has(l.id)) {
          seen.add(l.id);
          out.push(l.id);
        }
      }
    }
    return out;
  }

  // Builds a compact fingerprint across only overview-relevant entities, active navigation,
  // and optimistic overrides so unrelated Home Assistant state updates do not trigger re-renders.
  _computeSig(hass) {
    const parts = [
      this._activeFloor,
      this._activeRoom,
      this._cameraModal ? `${this._cameraModal.id}:${this._camTick}` : '',
      JSON.stringify(this._optimistic),
    ];
    const checkIds = new Set(['weather.forecast_home', 'lock.aqara_smart_lock_u100', 'sensor.aqara_smart_lock_u100_battery', 'lock.aqara_smart_lock_u400', 'sensor.aqara_smart_lock_u400_battery', 'climate.kitchen', 'climate.upstairs_hallway', 'sensor.kitchen_faucet']);
    for (const r of this._rooms) {
      (r.lights || []).forEach((l) => checkIds.add(l.id));
      (r.media || []).forEach((m) => checkIds.add(m.id));
      (r.locks || []).forEach((lk) => { checkIds.add(lk.id); if (lk.battery) checkIds.add(lk.battery); });
      (r.smokeDetectors || []).forEach((sd) => {
        [
          sd.id, sd.smokeAlarm, sd.coAlarm, sd.connectivity, sd.batteryLow,
          sd.malfunction, sd.endOfLife, sd.testMode, sd.silenced, sd.earlyWarning,
          sd.batteryStatus, sd.powerSource, sd.lastSeen,
        ].forEach((eid) => { if (eid) checkIds.add(eid); });
      });
      if (r.dishwasher) {
        [
          r.dishwasher.power,
          r.dishwasher.machineState,
          r.dishwasher.jobState,
          r.dishwasher.completionTime,
          r.dishwasher.remoteControl,
          r.dishwasher.cycle,
          r.dishwasher.powerW,
          r.dishwasher.sanitize,
          r.dishwasher.highTemp,
          r.dishwasher.speedBooster,
        ].forEach((eid) => { if (eid) checkIds.add(eid); });
      }
      (r.cameras || []).forEach((c) => checkIds.add(c.id));
      if (r.climate) checkIds.add(r.climate);
      if (r.tempSensor) checkIds.add(r.tempSensor);
      if (r.humSensor) checkIds.add(r.humSensor);
      if (r.humidifier) {
        checkIds.add(r.humidifier.id);
        if (r.humidifier.humSensor) checkIds.add(r.humidifier.humSensor);
        if (r.humidifier.lowWater) checkIds.add(r.humidifier.lowWater);
        if (r.humidifier.displaySwitch) checkIds.add(r.humidifier.displaySwitch);
      }
      if (r.dehumidifier) {
        [
          r.dehumidifier.id,
          r.dehumidifier.humSensor,
          r.dehumidifier.tempSensor,
          r.dehumidifier.tankFull,
          r.dehumidifier.tankLevel,
          r.dehumidifier.filterCleaning,
          r.dehumidifier.fanSpeed,
          r.dehumidifier.waterLevelSetting,
          r.dehumidifier.pumpSwitch,
          r.dehumidifier.childLock,
          r.dehumidifier.promptTone,
        ].forEach((eid) => { if (eid) checkIds.add(eid); });
      }
      if (r.airPurifier) {
        [
          r.airPurifier.id,
          r.airPurifier.iaqSensor,
          r.airPurifier.pm10Sensor,
          r.airPurifier.preFilter,
          r.airPurifier.max2Filter,
          r.airPurifier.lightSwitch,
          r.airPurifier.timerSelect,
          r.airPurifier.timerRemaining,
          r.airPurifier.sensitivitySelect,
          r.airPurifier.washFreqSelect,
        ].forEach((eid) => { if (eid) checkIds.add(eid); });
      }
      if (r.vacuum) {
        checkIds.add(r.vacuum.id);
        if (r.vacuum.battery) checkIds.add(r.vacuum.battery);
      }
      (r.vehicles || []).forEach((v) => {
        [v.battery, v.range, v.lock, v.climate, v.sentry, v.temp].forEach((x) => x && checkIds.add(x));
      });
      if (r.powerwall) {
        Object.values(r.powerwall).forEach((x) => x && checkIds.add(x));
      }
    }
    for (const eid of checkIds) {
      const st = hass.states[eid];
      if (!st) continue;
      const a = st.attributes || {};
      parts.push(`${eid}:${st.state}:${a.brightness || ''}:${a.percentage || ''}:${a.temperature ?? ''}:${a.target_temp_low ?? ''}:${a.target_temp_high ?? ''}:${a.current_temperature ?? ''}:${a.humidity ?? ''}:${a.current_humidity ?? ''}:${a.mode || ''}:${a.action || ''}:${a.hvac_action || ''}:${a.preset_mode || ''}:${a.volume_level ?? ''}:${a.media_title || ''}:${a.battery_pct ?? ''}:${a.daily_usage_gal ?? ''}:${a.temperature_f ?? ''}:${a.last_temp_f ?? ''}:${a.cold_temp_f ?? ''}:${a.warm_temp_f ?? ''}:${a.hot_temp_f ?? ''}`);
    }
    return parts.join('|');
  }

  // === Floor/Room Navigation & Device Control Actions ===

  _selectFloor(floorId, roomId = 'all') {
    this._activeFloor = floorId;
    // Basement is a single-zone floor without sub-room tabs; jump straight into its detail view.
    if (floorId === 'basement') {
      this._activeRoom = 'basement_main';
    } else {
      this._activeRoom = roomId;
    }
    try {
      window.sessionStorage.setItem('hub_overview_floor', this._activeFloor);
      window.sessionStorage.setItem('hub_overview_room', this._activeRoom);
    } catch (_) {}
    this._lastSig = '';
    this._updateUI();
  }

  _selectRoom(roomId) {
    this._activeRoom = roomId;
    try {
      window.sessionStorage.setItem('hub_overview_room', this._activeRoom);
    } catch (_) {}
    this._lastSig = '';
    this._updateUI();
  }

  // Calls an HA service with optional delayed entity refresh and automatic optimistic rollback on error.
  async _callServiceSafe(domain, service, data, opts = {}) {
    if (!this._hass) return false;
    try {
      await this._hass.callService(domain, service, data);
      if (opts.refreshEntity) {
        setTimeout(() => {
          try {
            this._hass.callService('homeassistant', 'update_entity', { entity_id: opts.refreshEntity }).catch(() => {});
          } catch (_) {}
        }, 1200);
      }
      return true;
    } catch (err) {
      if (opts.rollbackId) {
        delete this._optimistic[opts.rollbackId];
        this._lastSig = '';
        this._updateUI();
      }
      const errTxt = (err && (err.message || err.error || String(err))) || `${domain}.${service} failed`;
      this._showToast(`⚠️ ${opts.label ? `${opts.label}: ` : ''}${errTxt}`, true);
      return false;
    }
  }

  // Tracks pointer drag state on range inputs so incoming HA updates cannot reset the thumb mid-drag.
  _bindSliderDragGuards(sl) {
    if (!sl) return;
    const clearDrag = () => {
      if (this._isDraggingSlider) {
        this._isDraggingSlider = false;
      }
    };
    sl.addEventListener('pointerdown', () => { this._isDraggingSlider = true; });
    sl.addEventListener('pointerup', clearDrag);
    sl.addEventListener('pointercancel', clearDrag);
    sl.addEventListener('blur', clearDrag);
  }

  _toggleLight(entityId) {
    if (!this._hass || !entityId) return;
    const raw = this._getState(entityId);
    if (!raw || raw.state === 'unavailable' || raw.state === 'unknown') {
      this._showToast('Device is currently offline', true);
      return;
    }
    const isOn = this._getEffectiveState(entityId) === 'on';
    const next = isOn ? 'off' : 'on';
    const dom = entityId.split('.')[0];
    this._optimistic[entityId] = {
      state: next,
      brightness: next === 'on' ? (this._getEffectiveBrightnessPct(entityId) || 100) : 0,
      expires: Date.now() + 4500,
    };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe(dom, isOn ? 'turn_off' : 'turn_on', { entity_id: entityId }, { rollbackId: entityId });
  }

  _setLightBrightness(entityId, pct, debounceMs = 100) {
    if (!this._hass || !entityId) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct))));
    const isFan = entityId.startsWith('fan.');
    this._optimistic[entityId] = {
      state: clamped > 0 ? 'on' : 'off',
      brightness: clamped,
      expires: Date.now() + 5000,
    };
    if (this._sliderTimers[entityId]) clearTimeout(this._sliderTimers[entityId]);
    const commit = () => {
      delete this._sliderTimers[entityId];
      if (clamped <= 0) {
        void this._callServiceSafe(isFan ? 'fan' : 'light', 'turn_off', { entity_id: entityId }, { rollbackId: entityId });
      } else if (isFan) {
        void this._callServiceSafe('fan', 'set_percentage', { entity_id: entityId, percentage: clamped }, { rollbackId: entityId });
      } else {
        void this._callServiceSafe('light', 'turn_on', { entity_id: entityId, brightness_pct: clamped }, { rollbackId: entityId });
      }
    };
    if (debounceMs > 0) this._sliderTimers[entityId] = setTimeout(commit, debounceMs);
    else commit();
  }

  _setLightColor(entityId, rgb) {
    if (!this._hass || !entityId) return;
    this._optimistic[entityId] = { state: 'on', brightness: this._getEffectiveBrightnessPct(entityId) || 100, expires: Date.now() + 4500 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('light', 'turn_on', { entity_id: entityId, rgb_color: rgb }, { rollbackId: entityId });
  }

  _toggleRoomLights(room, forceState = null) {
    if (!this._hass || !room) return;
    const nonFanLights = this._getVisibleLights(room).filter((l) => !l.isFan).map((l) => l.id);
    const targets = nonFanLights.length ? nonFanLights : this._getVisibleLights(room).map((l) => l.id);
    if (!targets.length) return;
    const anyOn = targets.some((id) => this._getEffectiveState(id) === 'on');
    const turnOn = forceState !== null ? forceState : !anyOn;
    targets.forEach((id) => {
      this._optimistic[id] = { state: turnOn ? 'on' : 'off', brightness: turnOn ? 100 : 0, expires: Date.now() + 5000 };
    });
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('homeassistant', turnOn ? 'turn_on' : 'turn_off', { entity_id: targets });
  }

  _turnOffFloorLights(floorId) {
    if (!this._hass) return;
    const onIds = this._getFloorLights(floorId, false).filter((id) => this._getEffectiveState(id) === 'on');
    if (!onIds.length) return;
    onIds.forEach((id) => {
      this._optimistic[id] = { state: 'off', brightness: 0, expires: Date.now() + 5000 };
    });
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('homeassistant', 'turn_off', { entity_id: onIds });
  }

  _turnOnFloorLights(floorId) {
    if (!this._hass) return;
    const ids = this._getFloorLights(floorId, false);
    if (!ids.length) return;
    ids.forEach((id) => {
      this._optimistic[id] = { state: 'on', brightness: 100, expires: Date.now() + 5000 };
    });
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('homeassistant', 'turn_on', { entity_id: ids });
  }

  _toggleLock(entityId) {
    if (!this._hass || !entityId) return;
    const raw = this._getState(entityId);
    if (!raw || raw.state === 'unavailable' || raw.state === 'unknown') {
      this._showToast('Lock is currently offline', true);
      return;
    }
    const isLocked = this._getEffectiveState(entityId) === 'locked';
    this._optimistic[entityId] = { state: isLocked ? 'unlocked' : 'locked', expires: Date.now() + 6000 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('lock', isLocked ? 'unlock' : 'lock', { entity_id: entityId }, { rollbackId: entityId, label: 'Lock' });
  }

  _toggleSwitch(entityId) {
    if (!this._hass || !entityId) return;
    const raw = this._getState(entityId);
    if (!raw || raw.state === 'unavailable' || raw.state === 'unknown') {
      this._showToast('Switch is currently offline', true);
      return;
    }
    const isOn = this._getEffectiveState(entityId) === 'on';
    this._optimistic[entityId] = { state: isOn ? 'off' : 'on', expires: Date.now() + 4500 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('switch', isOn ? 'turn_off' : 'turn_on', { entity_id: entityId }, { rollbackId: entityId });
  }

  _getEffectiveClimate(entityId) {
    const st = this._getState(entityId);
    const a = (st && st.attributes) || {};
    const opt = this._optimistic[entityId];
    const validOpt = opt && Date.now() < opt.expires ? opt : null;
    const mode = (validOpt && validOpt.state) || (st ? st.state : 'unavailable');
    const temp = validOpt && typeof validOpt.temperature === 'number'
      ? validOpt.temperature
      : (a.temperature != null && !Number.isNaN(Number(a.temperature)) ? Number(a.temperature) : null);
    const low = validOpt && typeof validOpt.target_temp_low === 'number'
      ? validOpt.target_temp_low
      : (a.target_temp_low != null && !Number.isNaN(Number(a.target_temp_low)) ? Number(a.target_temp_low) : null);
    const high = validOpt && typeof validOpt.target_temp_high === 'number'
      ? validOpt.target_temp_high
      : (a.target_temp_high != null && !Number.isNaN(Number(a.target_temp_high)) ? Number(a.target_temp_high) : null);
    const preset = (validOpt && validOpt.preset_mode) || a.preset_mode || 'none';
    return {
      st,
      a,
      mode,
      temp,
      low,
      high,
      preset,
      minTemp: typeof a.min_temp === 'number' ? a.min_temp : 50,
      maxTemp: typeof a.max_temp === 'number' ? a.max_temp : 90,
    };
  }

  // Adjusts thermostat target with 350ms debounce; preserves deadband span in heat_cool mode
  // and clears Nest Eco preset before applying the new setpoint.
  _adjustClimateTemp(entityId, delta) {
    this._ensureRuntimeState();
    if (!this._hass || !entityId) return;
    const cur = this._getEffectiveClimate(entityId);
    if (!cur.st || cur.mode === 'unavailable' || cur.mode === 'unknown') {
      this._showToast('Thermostat is currently offline', true);
      return;
    }
    if (cur.mode === 'off') {
      this._showToast('Thermostat is Off — tap Heat or Cool first', true);
      return;
    }

    const prevOpt = (this._optimistic[entityId] && Date.now() < this._optimistic[entityId].expires)
      ? this._optimistic[entityId]
      : {};
    let svcData = { entity_id: entityId };
    let nextOpt = { ...prevOpt, state: cur.mode, preset_mode: 'none', expires: Date.now() + 18000 };
    let labelVal = '';

    if (cur.mode === 'heat_cool') {
      const baseLow = cur.low != null ? cur.low : Math.round((cur.a.current_temperature ?? 70) - 2);
      const baseHigh = cur.high != null ? cur.high : Math.round(baseLow + 4);
      const span = Math.max(2, Math.round(baseHigh - baseLow));
      let nextLow = Math.max(cur.minTemp, Math.min(cur.maxTemp - span, Math.round(baseLow + delta)));
      let nextHigh = Math.min(cur.maxTemp, nextLow + span);
      nextOpt.target_temp_low = nextLow;
      nextOpt.target_temp_high = nextHigh;
      svcData.target_temp_low = nextLow;
      svcData.target_temp_high = nextHigh;
      labelVal = `${nextLow}°–${nextHigh}°`;
    } else {
      const baseTemp = cur.temp != null ? cur.temp : Number(cur.a.current_temperature ?? 70);
      const nextTemp = Math.max(cur.minTemp, Math.min(cur.maxTemp, Math.round(baseTemp + delta)));
      nextOpt.temperature = nextTemp;
      svcData.temperature = nextTemp;
      labelVal = `${nextTemp}°F`;
    }

    this._optimistic[entityId] = nextOpt;
    this._lastSig = '';
    this._updateUI();

    if (this._climateTimers[entityId]) clearTimeout(this._climateTimers[entityId]);
    this._climateTimers[entityId] = setTimeout(async () => {
      delete this._climateTimers[entityId];
      if (cur.preset === 'eco') {
        await this._callServiceSafe('climate', 'set_preset_mode', { entity_id: entityId, preset_mode: 'none' });
      }
      const ok = await this._callServiceSafe('climate', 'set_temperature', svcData, {
        rollbackId: entityId,
        label: 'Thermostat',
        refreshEntity: entityId,
      });
      if (ok) this._showToast(`🌡️ Target set to ${labelVal}`);
    }, 350);
  }

  _setClimateMode(entityId, mode) {
    this._ensureRuntimeState();
    if (!this._hass || !entityId) return;
    const prevOpt = (this._optimistic[entityId] && Date.now() < this._optimistic[entityId].expires)
      ? this._optimistic[entityId]
      : {};
    this._optimistic[entityId] = { ...prevOpt, state: mode, expires: Date.now() + 10000 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('climate', 'set_hvac_mode', { entity_id: entityId, hvac_mode: mode }, {
      rollbackId: entityId,
      label: 'Thermostat',
      refreshEntity: entityId,
    }).then((ok) => {
      if (ok) this._showToast(`🌡️ Mode set to ${mode.replace('_', '/')}`);
    }).catch(() => {});
  }

  _toggleHumidifier(entityId) {
    if (!this._hass || !entityId) return;
    const raw = this._getState(entityId);
    if (!raw || raw.state === 'unavailable' || raw.state === 'unknown') {
      this._showToast('Humidifier is currently offline', true);
      return;
    }
    const isOn = this._getEffectiveState(entityId) === 'on';
    const prevOpt = (this._optimistic[entityId] && Date.now() < this._optimistic[entityId].expires)
      ? this._optimistic[entityId]
      : {};
    this._optimistic[entityId] = { ...prevOpt, state: isOn ? 'off' : 'on', expires: Date.now() + 5500 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('humidifier', isOn ? 'turn_off' : 'turn_on', { entity_id: entityId }, { rollbackId: entityId, label: 'Humidifier' });
  }

  _setHumidityTarget(entityId, pct, debounceMs = 150) {
    if (!this._hass || !entityId) return;
    const val = Math.round(Number(pct));
    const prevOpt = (this._optimistic[entityId] && Date.now() < this._optimistic[entityId].expires)
      ? this._optimistic[entityId]
      : {};
    this._optimistic[entityId] = {
      ...prevOpt,
      state: this._getEffectiveState(entityId),
      humidity: val,
      expires: Date.now() + 6000,
    };
    if (this._sliderTimers[entityId]) clearTimeout(this._sliderTimers[entityId]);
    const commit = () => {
      delete this._sliderTimers[entityId];
      void this._callServiceSafe('humidifier', 'set_humidity', { entity_id: entityId, humidity: val }, { rollbackId: entityId, label: 'Humidifier' });
    };
    if (debounceMs > 0) this._sliderTimers[entityId] = setTimeout(commit, debounceMs);
    else commit();
  }

  // Dispatches media player controls, routing Wake-on-LAN TVs through the backend when waking from off.
  async _mediaAction(m, service) {
    const entityId = typeof m === 'string' ? m : (m && m.id);
    if (!this._hass || !entityId) return;
    if (service === 'turn_on' && m && m.wolMac) {
      this._optimistic[entityId] = { state: 'on', expires: Date.now() + 8000 };
      this._lastSig = '';
      this._updateUI();
      try {
        let ok = false;
        if (window.HubApi && typeof window.HubApi.get === 'function') {
          const resp = await window.HubApi.get('wol', { mac: m.wolMac, entity_id: entityId }, { raw: true });
          ok = resp.ok;
        } else {
          const resp = await fetch(`/api/home_hub/status?action=wol&mac=${encodeURIComponent(m.wolMac)}&entity_id=${encodeURIComponent(entityId)}&_t=${Date.now()}`);
          ok = resp.ok;
        }
        if (ok) this._showToast(`📺 Waking ${m.name || 'TV'} via Wake-on-LAN`);
        else this._showToast('⚠️ Failed to wake TV', true);
      } catch (_) {
        this._showToast('⚠️ Failed to wake TV', true);
      }
      return;
    }
    const raw = this._getState(entityId);
    if (!raw || raw.state === 'unavailable' || raw.state === 'unknown') {
      this._showToast(`${(m && m.name) || 'Device'} is currently offline`, true);
      return;
    }
    const curState = this._getEffectiveState(entityId);
    if (service === 'turn_off') {
      this._optimistic[entityId] = { state: 'off', expires: Date.now() + 5000 };
    } else if (service === 'turn_on') {
      this._optimistic[entityId] = { state: 'on', expires: Date.now() + 5000 };
    } else if (service === 'media_play_pause') {
      this._optimistic[entityId] = { state: curState === 'playing' ? 'paused' : 'playing', expires: Date.now() + 4500 };
    }
    this._lastSig = '';
    this._updateUI();
    await this._callServiceSafe('media_player', service, { entity_id: entityId }, { rollbackId: entityId, label: (m && m.name) || 'Media' });
  }

  _mediaVolume(entityId, pct, debounceMs = 120) {
    if (!this._hass || !entityId) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct))));
    const prevOpt = (this._optimistic[entityId] && Date.now() < this._optimistic[entityId].expires)
      ? this._optimistic[entityId]
      : {};
    this._optimistic[entityId] = { ...prevOpt, state: this._getEffectiveState(entityId), volume: clamped, expires: Date.now() + 4500 };
    if (this._sliderTimers[`vol:${entityId}`]) clearTimeout(this._sliderTimers[`vol:${entityId}`]);
    const commit = () => {
      delete this._sliderTimers[`vol:${entityId}`];
      void this._callServiceSafe('media_player', 'volume_set', {
        entity_id: entityId,
        volume_level: clamped / 100,
      }, { label: 'Volume' });
    };
    if (debounceMs > 0) this._sliderTimers[`vol:${entityId}`] = setTimeout(commit, debounceMs);
    else commit();
  }

  _vacuumAction(v, service) {
    if (!this._hass || !v || !v.id) return;
    const nextState = service === 'start' ? 'cleaning' : (service === 'return_to_base' ? 'returning' : 'paused');
    this._optimistic[v.id] = { state: nextState, expires: Date.now() + 6000 };
    this._lastSig = '';
    this._updateUI();
    void this._callServiceSafe('vacuum', service, { entity_id: v.id }, { rollbackId: v.id, label: v.name }).then((ok) => {
      if (ok) this._showToast(`🤖 ${v.name}: ${service.replace(/_/g, ' ')}`);
    }).catch(() => {});
  }

  // Sends Tesla vehicle commands via backend with per-operation busy locks and optimistic lock/climate state.
  async _vehicleControl(v, op, friendlyLabel) {
    this._ensureRuntimeState();
    if (!v || !v.id) return;
    const busyKey = `${v.id}:${op}`;
    if (this._vehBusy[busyKey]) return;
    this._vehBusy[busyKey] = true;
    this._lastSig = '';
    this._updateUI();
    this._showToast(`⚡ ${v.name}: Sending ${friendlyLabel}…`);
    try {
      let json;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        json = await window.HubApi.get('vehicle_hub', { cmd: 'control', vehicle: v.id, op });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=vehicle_hub&cmd=control&vehicle=${encodeURIComponent(v.id)}&op=${encodeURIComponent(op)}&_t=${Date.now()}`);
        json = await resp.json();
      }
      if (json && json.ok && (!json.action_result || json.action_result.ok !== false)) {
        if (op === 'lock' || op === 'unlock') {
          this._optimistic[v.lock] = { state: op === 'lock' ? 'locked' : 'unlocked', expires: Date.now() + 10000 };
        } else if (op === 'climate_on' || op === 'climate_off') {
          this._optimistic[v.climate] = { state: op === 'climate_on' ? 'heat_cool' : 'off', expires: Date.now() + 10000 };
        }
        this._showToast(`✅ ${v.name}: ${friendlyLabel} sent`);
      } else {
        const errMsg = (json && json.action_result && json.action_result.error) || (json && json.error) || 'Command failed';
        this._showToast(`⚠️ ${v.name}: ${errMsg}`, true);
      }
    } catch (_) {
      this._showToast(`⚠️ ${v.name}: Request failed`, true);
    } finally {
      delete this._vehBusy[busyKey];
      this._lastSig = '';
      this._updateUI();
    }
  }

  async _dishwasherPress(eid, label) {
    this._ensureRuntimeState();
    if (!this._hass || !eid || this._dwBusy[eid]) return;
    this._dwBusy[eid] = true;
    this._lastSig = '';
    this._updateUI();
    const ok = await this._callServiceSafe('button', 'press', { entity_id: eid }, { label: `Dishwasher ${label}` });
    if (ok) this._showToast(`🍽️ Dishwasher: ${label}`);
    setTimeout(() => {
      delete this._dwBusy[eid];
      this._lastSig = '';
      this._updateUI();
    }, 1200);
  }

  // Sends Moen Smart Faucet commands and schedules a 3s follow-up status poll after start/dispense.
  async _moenCommand(cmd, params = {}, label = '') {
    this._ensureRuntimeState();
    if (this._moenBusy) return;
    this._moenBusy = true;
    if (cmd === 'start') {
      this._optimistic['sensor.kitchen_faucet'] = { state: 'running', expires: Date.now() + 8000 };
    } else if (cmd === 'dispense') {
      this._optimistic['sensor.kitchen_faucet'] = { state: 'dispensing', expires: Date.now() + 10000 };
    } else if (cmd === 'stop') {
      this._optimistic['sensor.kitchen_faucet'] = { state: 'idle', expires: Date.now() + 8000 };
    }
    this._lastSig = '';
    this._updateUI();
    try {
      let json;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        json = await window.HubApi.get('moen_hub', { ...(params || {}), cmd });
      } else {
        const qs = new URLSearchParams({ action: 'moen_hub', cmd, ...params, _t: String(Date.now()) });
        const resp = await fetch(`/api/home_hub/status?${qs.toString()}`);
        json = await resp.json();
      }
      if (json && json.ok) {
        if (cmd === 'dispense') {
          this._showToast(`🚰 ${label} armed — wave hand at faucet to start`);
        } else {
          this._showToast(`🚰 ${label || `Faucet ${cmd}`}`);
        }
        if (cmd === 'start' || cmd === 'dispense') {
          setTimeout(() => {
            if (window.HubApi && typeof window.HubApi.get === 'function') {
              window.HubApi.get('moen_hub', { cmd: 'status' }).catch(() => {});
            } else {
              fetch(`/api/home_hub/status?action=moen_hub&cmd=status&_t=${Date.now()}`).catch(() => {});
            }
          }, 3000);
        }
      } else {
        delete this._optimistic['sensor.kitchen_faucet'];
        this._showToast(`⚠️ Faucet: ${(json && json.error) || 'Command failed'}`, true);
      }
    } catch (_) {
      delete this._optimistic['sensor.kitchen_faucet'];
      this._showToast('⚠️ Faucet command failed', true);
    } finally {
      this._moenBusy = false;
      this._lastSig = '';
      this._updateUI();
    }
  }

  _openCameraModal(cam) {
    this._cameraModal = cam;
    this._lastSig = '';
    this._updateUI();
  }

  _closeCameraModal() {
    this._cameraModal = null;
    if (this._camViewEl && typeof this._camViewEl.teardown === 'function') {
      this._camViewEl.teardown();
    }
    this._camViewEl = null;
    if (window.HubModal) window.HubModal.closePortal('ov-cam', true);
    this._lastSig = '';
    this._updateUI();
  }

  _getModalExtraCss() {
    const st = this.shadowRoot && this.shadowRoot.getElementById('ovBaseStyle');
    return st ? st.textContent : '';
  }

  _formatWeatherCond(raw) {
    if (window.HubWeather && typeof window.HubWeather.formatCondition === 'function') {
      return window.HubWeather.formatCondition(raw);
    }
    const key = String(raw || '').trim().toLowerCase();
    if (!key) return '';
    return key === 'partlycloudy' ? 'Partly Cloudy' : String(raw).replace(/[-_]/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  _greetingText() {
    const hr = new Date().getHours();
    if (hr < 12) return 'Good Morning';
    if (hr < 17) return 'Good Afternoon';
    return 'Good Evening';
  }

  _weatherIcon(cond) {
    return window.HubWeather && typeof window.HubWeather.iconForCondition === 'function'
      ? window.HubWeather.iconForCondition(cond)
      : '🌤️';
  }

  // === Skeleton Layout & Core Render Orchestration ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style id="ovBaseStyle">
        ${window.HubUI ? window.HubUI.BASE_CSS : ''}
        :host { padding: clamp(8px, 1.8vw, 18px); }

        .ov-shell {
          max-width: 1220px;
          margin: 0 auto;
          display: flex;
          flex-direction: column;
          gap: 14px;
          padding-bottom: 36px;
        }

        /* Hero Banner */
        .hero-card {
          background: linear-gradient(145deg, rgba(20, 29, 48, 0.92), rgba(11, 16, 28, 0.95));
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 24px;
          padding: 16px 18px;
          box-shadow: 0 18px 42px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .hero-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
        }
        .hero-title-wrap {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .hero-greeting {
          font-size: clamp(20px, 3vw, 26px);
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #ffffff;
          line-height: 1.15;
        }
        .hero-sub {
          font-size: 12.5px;
          font-weight: 600;
          color: #94a3b8;
        }
        .hero-top-pills {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .weather-pill {
          appearance: none;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          background: rgba(56, 189, 248, 0.14);
          border: 1px solid rgba(56, 189, 248, 0.32);
          border-radius: 999px;
          padding: 7px 13px;
          font-size: 13px;
          font-weight: 700;
          color: #e0f2fe;
          cursor: pointer;
          transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
        }
        .weather-pill:hover {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.52);
        }
        .weather-pill:active { transform: scale(0.96); }
        .thermo-pill {
          appearance: none;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          background: rgba(245, 158, 11, 0.14);
          border: 1px solid rgba(251, 191, 36, 0.36);
          border-radius: 999px;
          padding: 7px 13px;
          font-size: 13px;
          font-weight: 700;
          color: #fef3c7;
          cursor: pointer;
          transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
        }
        .thermo-pill:hover {
          background: rgba(245, 158, 11, 0.22);
          border-color: rgba(251, 191, 36, 0.56);
        }
        .thermo-pill:active { transform: scale(0.96); }

        /* Status KPI Strip */
        .kpi-strip {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }
        .kpi-chip {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 7px 12px;
          border-radius: 13px;
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.09);
          color: #e2e8f0;
          font-size: 12.5px;
          font-weight: 700;
          cursor: pointer;
          transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
        }
        .kpi-chip:active { transform: scale(0.95); }
        .kpi-chip.warm {
          background: rgba(245, 158, 11, 0.16);
          border-color: rgba(251, 191, 36, 0.42);
          color: #fde68a;
        }
        .kpi-chip.ok {
          background: rgba(16, 185, 129, 0.15);
          border-color: rgba(52, 211, 153, 0.38);
          color: #a7f3d0;
        }
        .kpi-chip.warn {
          background: rgba(239, 68, 68, 0.18);
          border-color: rgba(248, 113, 113, 0.48);
          color: #fecaca;
        }
        .kpi-chip.cool {
          background: rgba(56, 189, 248, 0.13);
          border-color: rgba(56, 189, 248, 0.32);
          color: #bae6fd;
        }

        /* Quick Dashboard Nav Strip */
        .hub-nav-row {
          display: flex;
          gap: 7px;
          overflow-x: auto;
          scrollbar-width: none;
          padding-bottom: 2px;
        }
        .hub-nav-row::-webkit-scrollbar { display: none; }
        .hub-nav-btn {
          flex-shrink: 0;
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.09);
          background: rgba(255, 255, 255, 0.04);
          color: #cbd5e1;
          border-radius: 11px;
          padding: 6px 11px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          transition: background 0.15s ease, transform 0.1s ease;
        }
        .hub-nav-btn:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
        .hub-nav-btn:active { transform: scale(0.95); }

        /* Tier 1: High-Level Floor Tabs */
        .floor-bar {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 7px;
          background: rgba(15, 23, 42, 0.85);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 18px;
          padding: 6px;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
        }
        .floor-tab {
          appearance: none;
          border: 1px solid transparent;
          background: transparent;
          color: #94a3b8;
          border-radius: 13px;
          padding: 10px 8px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 3px;
          position: relative;
          transition: all 0.16s ease;
        }
        .floor-tab:hover { color: #e2e8f0; background: rgba(255, 255, 255, 0.04); }
        .floor-tab.active {
          background: linear-gradient(145deg, rgba(56, 189, 248, 0.24), rgba(99, 102, 241, 0.22));
          border-color: rgba(56, 189, 248, 0.55);
          color: #ffffff;
          box-shadow: 0 4px 16px rgba(56, 189, 248, 0.2);
        }
        .floor-tab-top {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          font-size: 13px;
          font-weight: 800;
        }
        .floor-tab-meta {
          font-size: 10.5px;
          font-weight: 700;
          color: #94a3b8;
        }
        .floor-tab.active .floor-tab-meta { color: #bae6fd; }
        .floor-lit-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #fbbf24;
          box-shadow: 0 0 8px #fbbf24;
        }

        /* Tier 2: Room Tabs Bar */
        .room-tabs-wrap {
          display: flex;
          gap: 8px;
          overflow-x: auto;
          scrollbar-width: none;
          padding: 2px 2px 4px;
        }
        .room-tabs-wrap::-webkit-scrollbar { display: none; }
        .room-tab {
          flex-shrink: 0;
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.18);
          background: rgba(15, 23, 42, 0.78);
          color: #cbd5e1;
          border-radius: 999px;
          padding: 8px 14px;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          transition: all 0.15s ease;
        }
        .room-tab:hover { background: rgba(30, 41, 59, 0.9); color: #fff; }
        .room-tab.active {
          background: linear-gradient(135deg, rgba(245, 158, 11, 0.26), rgba(234, 88, 12, 0.22));
          border-color: rgba(251, 191, 36, 0.6);
          color: #ffffff;
          box-shadow: 0 4px 14px rgba(245, 158, 11, 0.22);
        }
        .room-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #fbbf24;
          box-shadow: 0 0 7px #fbbf24;
        }
        .room-dot.cool { background: #38bdf8; box-shadow: 0 0 7px #38bdf8; }

        #roomTabsContainer:empty {
          display: none;
        }
        #mainContent {
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        /* Floor Section Header (in All Home / All Floor views) */
        .floor-section {
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .floor-section:not(.is-collapsed) {
          margin-bottom: 4px;
        }
        .floor-sec-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
          padding: 9px 12px;
          border-radius: 15px;
          background: rgba(15, 23, 42, 0.56);
          border: 1px solid rgba(148, 163, 184, 0.18);
          transition: background 0.16s ease, border-color 0.16s ease, transform 0.1s ease;
        }
        .floor-sec-head.expandable {
          cursor: pointer;
          user-select: none;
          -webkit-tap-highlight-color: transparent;
        }
        .floor-sec-head.expandable:hover {
          background: rgba(30, 41, 59, 0.76);
          border-color: rgba(56, 189, 248, 0.42);
        }
        .floor-sec-head.expandable:active {
          transform: scale(0.992);
        }
        .floor-sec-head.collapsed {
          background: rgba(15, 23, 42, 0.42);
          border-color: rgba(148, 163, 184, 0.14);
        }
        .sec-chevron-pill {
          width: 24px;
          height: 24px;
          border-radius: 8px;
          background: rgba(56, 189, 248, 0.14);
          border: 1px solid rgba(56, 189, 248, 0.30);
          color: #7dd3fc;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition: transform 0.2s ease, background 0.16s ease, border-color 0.16s ease;
        }
        .sec-chevron-pill svg {
          width: 14px;
          height: 14px;
          display: block;
        }
        .collapsed .sec-chevron-pill {
          transform: rotate(-90deg);
          background: rgba(148, 163, 184, 0.12);
          border-color: rgba(148, 163, 184, 0.25);
          color: #cbd5e1;
        }
        .sec-expand-hint {
          font-size: 11px;
          font-weight: 700;
          color: #7dd3fc;
          background: rgba(56, 189, 248, 0.12);
          border: 1px solid rgba(56, 189, 248, 0.26);
          padding: 2px 8px;
          border-radius: 999px;
          white-space: nowrap;
        }
        .floor-sec-title {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 16px;
          font-weight: 800;
          color: #f8fafc;
        }
        .floor-sec-badge {
          font-size: 11px;
          font-weight: 800;
          padding: 3px 9px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.07);
          color: #cbd5e1;
        }
        .floor-sec-badge.lit {
          background: rgba(245, 158, 11, 0.2);
          color: #fde68a;
          border: 1px solid rgba(251, 191, 36, 0.35);
        }
        .floor-sec-actions {
          display: flex;
          align-items: center;
          gap: 7px;
        }
        .mini-action-btn {
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(255, 255, 255, 0.06);
          color: #e2e8f0;
          border-radius: 10px;
          padding: 6px 11px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          transition: background 0.14s ease, transform 0.1s ease;
        }
        .mini-action-btn:hover { background: rgba(255, 255, 255, 0.12); }
        .mini-action-btn:active { transform: scale(0.95); }
        .mini-action-btn.amber {
          background: rgba(245, 158, 11, 0.18);
          border-color: rgba(251, 191, 36, 0.42);
          color: #fde68a;
        }

        /* Room Overview Cards Grid */
        .rooms-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(195px, 1fr));
          gap: 11px;
        }
        .room-card {
          position: relative;
          background: linear-gradient(155deg, rgba(22, 31, 50, 0.88), rgba(13, 18, 32, 0.94));
          border: 1px solid rgba(148, 163, 184, 0.15);
          border-radius: 20px;
          padding: 14px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          gap: 12px;
          cursor: pointer;
          min-height: 116px;
          transition: transform 0.14s ease, border-color 0.2s ease, box-shadow 0.2s ease;
          overflow: hidden;
        }
        .room-card:hover {
          transform: translateY(-2px);
          border-color: rgba(148, 163, 184, 0.32);
        }
        .room-card.lit {
          background: linear-gradient(155deg, rgba(66, 42, 14, 0.62), rgba(20, 24, 38, 0.94));
          border-color: rgba(251, 191, 36, 0.48);
          box-shadow: 0 8px 24px rgba(245, 158, 11, 0.16), inset 0 1px 0 rgba(254, 243, 199, 0.16);
        }
        .room-card.active-cool {
          background: linear-gradient(155deg, rgba(14, 48, 72, 0.6), rgba(15, 22, 36, 0.94));
          border-color: rgba(56, 189, 248, 0.45);
          box-shadow: 0 8px 24px rgba(56, 189, 248, 0.14);
        }
        .room-card-top {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 8px;
        }
        .room-icon-circle {
          width: 42px;
          height: 42px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.07);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 21px;
        }
        .room-card.lit .room-icon-circle {
          background: rgba(251, 191, 36, 0.22);
          box-shadow: 0 0 16px rgba(251, 191, 36, 0.35);
        }
        .room-pwr-btn {
          width: 34px;
          height: 34px;
          border-radius: 50%;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.06);
          color: #94a3b8;
          font-size: 14px;
          font-weight: 800;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: all 0.12s ease;
        }
        .room-pwr-btn.on {
          background: linear-gradient(135deg, #f59e0b, #ea580c);
          border-color: #fde68a;
          color: #ffffff;
          box-shadow: 0 0 12px rgba(245, 158, 11, 0.55);
        }
        .room-pwr-btn:active { transform: scale(0.88); }
        .room-card-name {
          font-size: 15px;
          font-weight: 800;
          color: #ffffff;
          line-height: 1.2;
        }
        .room-card-sub {
          font-size: 11.5px;
          font-weight: 600;
          color: #94a3b8;
          margin-top: 3px;
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          align-items: center;
        }
        .room-card.lit .room-card-sub { color: #fde68a; }

        /* Detailed Room View */
        .room-detail-banner {
          background: linear-gradient(145deg, rgba(24, 34, 56, 0.92), rgba(13, 18, 32, 0.95));
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 22px;
          padding: 16px 18px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
        }
        .rdb-left {
          display: flex;
          align-items: center;
          gap: 13px;
        }
        .rdb-icon {
          width: 48px;
          height: 48px;
          border-radius: 16px;
          background: rgba(56, 189, 248, 0.15);
          border: 1px solid rgba(56, 189, 248, 0.3);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 24px;
        }
        .rdb-title { font-size: 20px; font-weight: 800; color: #fff; }
        .rdb-sub { font-size: 12.5px; font-weight: 600; color: #94a3b8; margin-top: 2px; }
        .rdb-actions { display: flex; gap: 8px; flex-wrap: wrap; }

        .section-label {
          font-size: 11.5px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #94a3b8;
          padding-left: 4px;
          margin-top: 4px;
        }

        /* Device Control Cards Grid */
        .devices-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(min(100%, 285px), 1fr));
          gap: 11px;
        }
        .dev-card {
          background: linear-gradient(155deg, rgba(21, 30, 48, 0.9), rgba(12, 17, 30, 0.95));
          border: 1px solid rgba(148, 163, 184, 0.15);
          border-radius: 18px;
          padding: 13px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          transition: border-color 0.18s ease, box-shadow 0.18s ease;
        }
        .dev-card.lit {
          background: linear-gradient(155deg, rgba(64, 41, 14, 0.58), rgba(18, 22, 36, 0.95));
          border-color: rgba(251, 191, 36, 0.5);
          box-shadow: 0 6px 20px rgba(245, 158, 11, 0.15);
        }
        .dev-card.cool-on {
          background: linear-gradient(155deg, rgba(14, 52, 78, 0.58), rgba(15, 22, 36, 0.95));
          border-color: rgba(56, 189, 248, 0.48);
        }
        .dev-card.ok-on {
          background: linear-gradient(155deg, rgba(12, 58, 44, 0.58), rgba(15, 22, 36, 0.95));
          border-color: rgba(52, 211, 153, 0.48);
        }
        .dev-card.warn-on {
          background: linear-gradient(155deg, rgba(78, 22, 26, 0.6), rgba(18, 20, 32, 0.95));
          border-color: rgba(248, 113, 113, 0.52);
        }
        .dev-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          cursor: pointer;
        }
        .dev-info {
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
        }
        .dev-icon {
          width: 38px;
          height: 38px;
          border-radius: 12px;
          background: rgba(255, 255, 255, 0.07);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 18px;
          flex-shrink: 0;
        }
        .dev-card.lit .dev-icon { background: rgba(251, 191, 36, 0.24); }
        .dev-card.cool-on .dev-icon { background: rgba(56, 189, 248, 0.22); }
        .dev-card.ok-on .dev-icon { background: rgba(52, 211, 153, 0.22); }
        .dev-name {
          font-size: 14px;
          font-weight: 800;
          color: #f8fafc;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .dev-state {
          font-size: 11.5px;
          font-weight: 600;
          color: #94a3b8;
        }
        .dev-card.lit .dev-state { color: #fde68a; }
        .dev-card.cool-on .dev-state { color: #bae6fd; }
        .dev-card.ok-on .dev-state { color: #a7f3d0; }

        .pill-toggle {
          flex-shrink: 0;
          padding: 6px 12px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.07);
          color: #cbd5e1;
          font-size: 11.5px;
          font-weight: 800;
          cursor: pointer;
        }
        .pill-toggle.on {
          background: linear-gradient(135deg, #f59e0b, #ea580c);
          border-color: #fde68a;
          color: #ffffff;
        }
        .pill-toggle.cool {
          background: linear-gradient(135deg, #0284c7, #2563eb);
          border-color: #7dd3fc;
          color: #ffffff;
        }
        .pill-toggle.ok {
          background: linear-gradient(135deg, #059669, #10b981);
          border-color: #6ee7b7;
          color: #ffffff;
        }
        .pill-toggle.danger {
          background: linear-gradient(135deg, #dc2626, #ef4444);
          border-color: #fca5a5;
          color: #ffffff;
        }

        /* Sliders & Swatches */
        .slider-row {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .ov-slider {
          flex: 1;
          -webkit-appearance: none;
          appearance: none;
          height: 7px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.14);
          outline: none;
        }
        .ov-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #fbbf24;
          border: 2px solid #ffffff;
          cursor: pointer;
          box-shadow: 0 0 8px rgba(251, 191, 36, 0.65);
        }
        .ov-slider.cool::-webkit-slider-thumb {
          background: #38bdf8;
          box-shadow: 0 0 8px rgba(56, 189, 248, 0.65);
        }
        .slider-val {
          font-size: 11.5px;
          font-weight: 800;
          color: #cbd5e1;
          min-width: 34px;
          text-align: right;
          font-variant-numeric: tabular-nums;
        }
        .swatch-row {
          display: flex;
          gap: 6px;
          align-items: center;
        }
        .color-dot {
          width: 20px;
          height: 20px;
          border-radius: 50%;
          border: 2px solid rgba(255, 255, 255, 0.35);
          cursor: pointer;
          padding: 0;
        }
        .color-dot:active { transform: scale(0.88); }

        /* Climate Card */
        .climate-controls {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .temp-stepper {
          display: inline-flex;
          align-items: center;
          gap: 10px;
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.1);
          border-radius: 14px;
          padding: 4px 8px;
        }
        .step-btn {
          width: 30px;
          height: 30px;
          border-radius: 10px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.08);
          color: #fff;
          font-size: 16px;
          font-weight: 800;
          cursor: pointer;
        }
        .step-btn:active { transform: scale(0.9); }
        .setpoint-val {
          font-size: 18px;
          font-weight: 900;
          color: #fff;
          min-width: 44px;
          text-align: center;
        }
        .mode-pills {
          display: flex;
          gap: 5px;
          flex-wrap: wrap;
        }
        .mode-pill {
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: #94a3b8;
          border-radius: 9px;
          padding: 5px 9px;
          font-size: 11px;
          font-weight: 800;
          text-transform: uppercase;
          cursor: pointer;
        }
        .mode-pill.active-heat { background: rgba(234, 88, 12, 0.3); border-color: #fb923c; color: #ffedd5; }
        .mode-pill.active-cool { background: rgba(2, 132, 199, 0.3); border-color: #38bdf8; color: #e0f2fe; }
        .mode-pill.active-auto { background: rgba(16, 185, 129, 0.28); border-color: #34d399; color: #d1fae5; }
        .mode-pill.active-off { background: rgba(100, 116, 139, 0.32); border-color: #94a3b8; color: #f1f5f9; }

        /* Media & Camera Cards */
        .media-btns {
          display: flex;
          gap: 6px;
          flex-wrap: wrap;
        }
        .cam-card {
          position: relative;
          border-radius: 18px;
          overflow: hidden;
          border: 1px solid rgba(148, 163, 184, 0.2);
          background: #0b1120;
          cursor: pointer;
          aspect-ratio: 16 / 9;
        }
        .cam-card img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .cam-overlay {
          position: absolute;
          left: 0; right: 0; bottom: 0;
          padding: 8px 12px;
          background: linear-gradient(0deg, rgba(2, 6, 23, 0.88), transparent);
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 12.5px;
          font-weight: 800;
          color: #f8fafc;
        }

        /* Calendar Upcoming Schedule Strip */
        .cal-strip {
          background: linear-gradient(145deg, rgba(15, 23, 42, 0.84), rgba(15, 23, 42, 0.68));
          border: 1px solid rgba(148, 163, 184, 0.20);
          border-radius: 20px;
          padding: 12px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          backdrop-filter: blur(12px);
          box-shadow: 0 8px 26px rgba(2, 6, 23, 0.32);
        }
        .cal-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
          cursor: pointer;
          user-select: none;
          -webkit-tap-highlight-color: transparent;
          padding: 4px 6px;
          margin: -4px -6px;
          border-radius: 13px;
          border: 1px solid transparent;
          transition: background 0.16s ease, border-color 0.16s ease;
        }
        .cal-head:hover {
          background: rgba(56, 189, 248, 0.08);
          border-color: rgba(56, 189, 248, 0.26);
        }
        .cal-head-left {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .cal-title {
          font-size: 13.5px;
          font-weight: 800;
          color: #f8fafc;
          letter-spacing: -0.01em;
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .cal-today-pill {
          font-size: 11px;
          font-weight: 800;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(56, 189, 248, 0.16);
          border: 1px solid rgba(56, 189, 248, 0.35);
          color: #bae6fd;
          white-space: nowrap;
        }
        .cal-today-pill.quiet {
          background: rgba(148, 163, 184, 0.12);
          border-color: rgba(148, 163, 184, 0.22);
          color: #94a3b8;
        }
        .cal-date-sub {
          font-size: 11.5px;
          font-weight: 600;
          color: #94a3b8;
          white-space: nowrap;
        }
        .cal-controls {
          display: flex;
          align-items: center;
          gap: 5px;
          flex-wrap: wrap;
        }
        .cal-range-group {
          display: inline-flex;
          background: rgba(2, 6, 23, 0.45);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 10px;
          padding: 2px;
          gap: 2px;
        }
        .cal-range-btn {
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 11px;
          font-weight: 700;
          padding: 4px 8px;
          border-radius: 8px;
          cursor: pointer;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .cal-range-btn.active {
          background: rgba(56, 189, 248, 0.22);
          color: #e0f2fe;
        }
        .cal-icon-btn {
          border: 1px solid rgba(148, 163, 184, 0.2);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          border-radius: 9px;
          padding: 4px 8px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .cal-icon-btn:active { transform: scale(0.95); }
        .cal-filters {
          display: flex;
          align-items: center;
          gap: 6px;
          overflow-x: auto;
          scrollbar-width: none;
          padding-bottom: 1px;
        }
        .cal-filters::-webkit-scrollbar { display: none; }
        .cal-filter-pill {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          border: 1px solid rgba(148, 163, 184, 0.18);
          background: rgba(255, 255, 255, 0.04);
          color: #94a3b8;
          font-size: 11px;
          font-weight: 700;
          padding: 4px 9px;
          border-radius: 999px;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
        }
        .cal-filter-pill.active {
          background: rgba(56, 189, 248, 0.18);
          border-color: rgba(56, 189, 248, 0.45);
          color: #f8fafc;
        }
        .cal-filter-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          flex-shrink: 0;
        }
        .cal-list {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
          gap: 8px;
        }
        .cal-event {
          display: flex;
          align-items: stretch;
          gap: 10px;
          padding: 9px 11px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.045);
          border: 1px solid rgba(148, 163, 184, 0.14);
          cursor: pointer;
          text-align: left;
          color: inherit;
          transition: background 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
          min-width: 0;
        }
        .cal-event:hover {
          background: rgba(255, 255, 255, 0.075);
          border-color: rgba(148, 163, 184, 0.28);
        }
        .cal-event:active { transform: scale(0.985); }
        .cal-event.is-now {
          background: rgba(56, 189, 248, 0.12);
          border-color: rgba(56, 189, 248, 0.42);
        }
        .cal-event.is-today {
          border-color: rgba(148, 163, 184, 0.26);
        }
        .cal-accent {
          width: 4px;
          border-radius: 99px;
          flex-shrink: 0;
        }
        .cal-ev-body {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
          flex: 1;
        }
        .cal-ev-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .cal-ev-when {
          font-size: 11px;
          font-weight: 800;
          color: #94a3b8;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .cal-ev-when .day-tag {
          color: #e2e8f0;
        }
        .cal-ev-when .day-tag.today {
          color: #7dd3fc;
        }
        .cal-live-dot {
          font-size: 9.5px;
          font-weight: 900;
          letter-spacing: 0.04em;
          padding: 1px 6px;
          border-radius: 99px;
          background: rgba(16, 185, 129, 0.25);
          border: 1px solid rgba(52, 211, 153, 0.55);
          color: #a7f3d0;
          text-transform: uppercase;
        }
        .cal-src-tag {
          font-size: 10px;
          font-weight: 800;
          padding: 1px 6px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.06);
          color: #cbd5e1;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .cal-ev-title {
          font-size: 13.5px;
          font-weight: 800;
          color: #f8fafc;
          white-space: normal;
          overflow-wrap: anywhere;
          line-height: 1.25;
        }
        .cal-ev-loc {
          font-size: 11px;
          color: #94a3b8;
          white-space: normal;
          overflow-wrap: anywhere;
          line-height: 1.25;
        }
        .cal-empty {
          font-size: 12.5px;
          color: #94a3b8;
          padding: 4px 2px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .cal-footer {
          display: flex;
          justify-content: center;
          padding-top: 2px;
        }
        .cal-more-btn {
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          font-size: 11.5px;
          font-weight: 700;
          padding: 4px 12px;
          border-radius: 999px;
          cursor: pointer;
        }
        .cal-modal-body {
          padding: 14px 16px 18px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          color: #e2e8f0;
          font-size: 13.5px;
          line-height: 1.45;
        }
        .cal-modal-meta {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
          font-size: 12.5px;
          color: #cbd5e1;
        }
        .cal-modal-desc {
          background: rgba(2, 6, 23, 0.45);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 12px;
          padding: 10px 12px;
          white-space: pre-wrap;
          word-break: break-word;
          color: #cbd5e1;
          font-size: 12.5px;
          max-height: 40vh;
          overflow-y: auto;
        }

        /* Compact Shopping Strip */
        .shop-strip {
          background: linear-gradient(145deg, rgba(15, 23, 42, 0.84), rgba(15, 23, 42, 0.68));
          border: 1px solid rgba(148, 163, 184, 0.20);
          border-radius: 20px;
          padding: 12px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          backdrop-filter: blur(12px);
          box-shadow: 0 8px 26px rgba(2, 6, 23, 0.32);
        }
        .ov-shop-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
        }
        .ov-shop-head-left {
          display: flex;
          align-items: center;
          gap: 7px;
          flex-wrap: wrap;
          min-width: 0;
        }
        .ov-shop-est-pill {
          font-size: 11px;
          font-weight: 800;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(245, 158, 11, 0.16);
          border: 1px solid rgba(251, 191, 36, 0.36);
          color: #fde68a;
          font-variant-numeric: tabular-nums;
        }
        .ov-shop-kid-pill {
          appearance: none;
          font-size: 11px;
          font-weight: 800;
          padding: 2px 9px;
          border-radius: 999px;
          background: rgba(236, 72, 153, 0.22);
          border: 1px solid rgba(244, 114, 182, 0.48);
          color: #fbcfe8;
          cursor: pointer;
        }
        .ov-shop-add-row {
          display: flex;
          align-items: center;
          gap: 7px;
          min-width: 0;
        }
        .ov-shop-input {
          flex: 1 1 auto;
          min-width: 0;
          background: rgba(2, 6, 23, 0.52);
          border: 1px solid rgba(148, 163, 184, 0.24);
          border-radius: 11px;
          color: #f8fafc;
          font-size: 13.5px;
          font-weight: 600;
          padding: 8px 11px;
          outline: none;
          font-family: inherit;
        }
        .ov-shop-input:focus { border-color: rgba(56, 189, 248, 0.6); }
        .ov-shop-input::placeholder { color: #94a3b8; }
        .ov-shop-add-btn {
          appearance: none;
          border: 1px solid rgba(56, 189, 248, 0.5);
          background: linear-gradient(135deg, rgba(14, 165, 233, 0.36), rgba(37, 99, 235, 0.28));
          color: #f0f9ff;
          border-radius: 11px;
          padding: 8px 12px;
          font-size: 12.5px;
          font-weight: 800;
          cursor: pointer;
          white-space: nowrap;
        }
        .ov-shop-add-btn:active { transform: scale(0.96); }
        .ov-shop-chips {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .ov-shop-chip {
          appearance: none;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          border: 1px solid rgba(148, 163, 184, 0.20);
          background: rgba(255, 255, 255, 0.05);
          color: #f1f5f9;
          border-radius: 999px;
          padding: 6px 11px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          max-width: 100%;
          transition: background 0.14s ease, border-color 0.14s ease;
        }
        .ov-shop-chip:hover {
          background: rgba(52, 211, 153, 0.15);
          border-color: rgba(52, 211, 153, 0.45);
        }
        .ov-shop-chip.more {
          background: rgba(56, 189, 248, 0.14);
          border-color: rgba(56, 189, 248, 0.36);
          color: #bae6fd;
        }
        .ov-shop-chk {
          width: 15px;
          height: 15px;
          border-radius: 50%;
          border: 1.5px solid rgba(148, 163, 184, 0.65);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          font-size: 9px;
          flex-shrink: 0;
        }
        .ov-shop-price {
          font-size: 11px;
          font-weight: 800;
          color: #fde68a;
          font-variant-numeric: tabular-nums;
        }
        .ov-shop-empty {
          font-size: 12px;
          color: #94a3b8;
          font-weight: 600;
        }
        @media (max-width: 640px) {
          .shop-strip { padding: 11px 12px; }
          .ov-shop-input { font-size: 16px; }
        }

        .ov-toast {
          position: fixed;
          left: 50%;
          bottom: calc(20px + env(safe-area-inset-bottom, 0px));
          transform: translateX(-50%) translateY(16px);
          z-index: 10050;
          padding: 9px 15px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.96);
          border: 1px solid rgba(56, 189, 248, 0.45);
          color: #f8fafc;
          font-size: 12.5px;
          font-weight: 700;
          box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
          opacity: 0;
          pointer-events: none;
          transition: opacity 0.18s ease, transform 0.18s ease;
          max-width: min(92vw, 460px);
          text-align: center;
        }
        .ov-toast.show {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }
        .ov-toast.err {
          border-color: rgba(248, 113, 113, 0.65);
          background: rgba(69, 10, 10, 0.96);
          color: #fecaca;
        }

        /* Responsive Mobile Polish */
        @media (max-width: 640px) {
          .cal-strip { padding: 11px 12px; }
          .cal-list { grid-template-columns: 1fr; gap: 7px; }
          .cal-date-sub { display: none; }
          .floor-bar { gap: 4px; padding: 5px; }
          .floor-tab { padding: 8px 4px; }
          .floor-tab-top { font-size: 11.5px; gap: 3px; }
          .floor-tab-meta { font-size: 9.5px; }
          .rooms-grid { grid-template-columns: repeat(2, 1fr); gap: 9px; }
          .devices-grid { grid-template-columns: 1fr; }
          .room-card { padding: 12px; min-height: 106px; }
          .room-card-name { font-size: 14px; }
        }
      </style>

      <div class="ov-shell" id="ovShell">
        <div class="hero-card" id="heroCard"></div>
        <div class="cal-strip" id="calStrip"></div>
        <div class="shop-strip" id="shopStrip">
          <div id="ovShopHead"></div>
          <div class="ov-shop-add-row" id="ovShopAddRow">
            <input type="file" id="ovShopFileInput" accept="image/*" capture="environment" style="display:none;">
            <input type="text" class="ov-shop-input" id="ovShopAddInput" placeholder="Quick add item (e.g. 2x Milk)..." autocomplete="off">
            <button type="button" class="ov-shop-add-btn" id="ovShopAddBtn">+ Add</button>
            <button type="button" class="cal-icon-btn" id="ovShopScanBtn" title="Scan photo, barcode, or receipt">📷</button>
          </div>
          <div id="ovShopChips"></div>
        </div>
        <div class="floor-bar" id="floorBar"></div>
        <div id="roomTabsContainer"></div>
        <div id="mainContent"></div>
      </div>
      <div class="ov-toast" id="ovToast"></div>
    `;

    this._bindShoppingStripEvents();
    void this._fetchGuestWifi('status');
  }

  // Re-renders all overview regions and any open modal portals in response to state changes.
  _updateUI() {
    this._ensureRuntimeState();
    if ((!this._rooms || !this._rooms.length) && window.HubHomeRegistry) this._initModel();
    if (!this._hass || !this._initialized) return;
    this._renderHero();
    this._renderCalendarStrip();
    this._renderShoppingStrip();
    this._renderFloorBar();
    this._renderRoomTabs();
    this._renderMainContent();
    this._renderCameraModal();
    this._renderCalModal();
    this._renderClimateModal();
    this._renderWeatherModal();
  }

  // Queries backend Tesla telemetry as a fallback when native HA vehicle battery sensors are asleep/unavailable.
  async _fetchTeslaFallback() {
    this._teslaFallbackLoading = true;
    this._teslaFallbackAt = Date.now();
    try {
      let json = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        json = await window.HubApi.get('vehicle_hub', { cmd: 'status' });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=vehicle_hub&cmd=status&_t=${Date.now()}`);
        if (!resp.ok) return;
        json = await resp.json();
      }
      const vehs = json && json.vehicles;
      if (vehs && typeof vehs === 'object') {
        const fbMap = {};
        for (const [vk, vObj] of Object.entries(vehs)) {
          if (!vObj || typeof vObj !== 'object') continue;
          const b = vObj.battery_level != null && !Number.isNaN(Number(vObj.battery_level))
            ? Math.round(Number(vObj.battery_level)) : null;
          const r = vObj.range_miles != null && !Number.isNaN(Number(vObj.range_miles))
            ? Math.round(Number(vObj.range_miles)) : null;
          fbMap[vk] = { battery: b, range: r, name: vObj.short_name || vObj.name || vk };
        }
        this._teslaFallback = fbMap;
        this._renderHero();
        if (this._activeRoom === 'garage') this._renderMainContent();
      }
    } catch (_) {
      // Ignore transient fetch errors
    } finally {
      this._teslaFallbackLoading = false;
    }
  }

  // Renders the top hero card: greeting, weather & dual-zone thermostat pills, whole-home KPI toggles, and quick nav.
  _renderHero() {
    const hero = this.shadowRoot.getElementById('heroCard');
    const wx = this._getState('weather.forecast_home');
    const wxUnit = wx && wx.attributes && wx.attributes.temperature_unit
      ? String(wx.attributes.temperature_unit).replace(/^°+/, '')
      : 'F';
    const wxTemp = wx && wx.attributes && typeof wx.attributes.temperature === 'number'
      ? `${Math.round(wx.attributes.temperature)}°${wxUnit}`
      : '';
    const wxCond = wx ? this._formatWeatherCond(wx.state) : '';

    const allLightIds = this._getFloorLights('home', false);
    const totalLightsOn = allLightIds.filter((id) => this._getEffectiveState(id) === 'on').length;

    const physicalTvIds = [
      'media_player.master_bedroom_vizio',
      'media_player.family_room_tv',
      'media_player.playroom_tv',
      'media_player.master_bedroom_tv',
      'media_player.lg_webos_tv_43un6955zuf',
    ];
    const activeTvIds = physicalTvIds.filter((id) => {
      const s = this._getEffectiveState(id);
      return !['off', 'standby', 'unavailable', 'unknown'].includes(s);
    });
    const totalTvsOn = activeTvIds.length;

    const fmtThermPill = (eid) => {
      const c = this._getEffectiveClimate(eid);
      const curNum = c.a && c.a.current_temperature != null ? Math.round(Number(c.a.current_temperature)) : null;
      const curTxt = curNum != null ? `${curNum}°` : '--';
      if (c.mode === 'off') return `${curTxt} Off`;
      if (c.mode === 'heat_cool' && c.low != null && c.high != null) {
        return `${curTxt}→${Math.round(c.low)}-${Math.round(c.high)}°`;
      }
      if (c.temp != null) {
        const tgtNum = Math.round(c.temp);
        if (curNum == null || tgtNum !== curNum) return `${curTxt}→${tgtNum}°`;
      }
      return curTxt;
    };
    const kTemp = fmtThermPill('climate.kitchen');
    const uTemp = fmtThermPill('climate.upstairs_hallway');

    const frontLockState = this._getEffectiveState('lock.aqara_smart_lock_u400');
    const frontLockLocked = frontLockState === 'locked';
    const frontLockBatt = this._getState('sensor.aqara_smart_lock_u400_battery');
    const frontLockBattTxt = frontLockBatt && !Number.isNaN(Number(frontLockBatt.state)) ? ` · ${Math.round(Number(frontLockBatt.state))}%` : '';

    const lockState = this._getEffectiveState('lock.aqara_smart_lock_u100');
    const lockLocked = lockState === 'locked';
    const lockBatt = this._getState('sensor.aqara_smart_lock_u100_battery');
    const lockBattTxt = lockBatt && !Number.isNaN(Number(lockBatt.state)) ? ` · ${Math.round(Number(lockBatt.state))}%` : '';

    const garageRoom = (this._rooms || []).find((r) => r.id === 'garage');
    const configuredVehs = (garageRoom && Array.isArray(garageRoom.vehicles)) ? garageRoom.vehicles : [];
    const vehPcts = [];
    let needsVehFallback = false;
    for (const vSpec of configuredVehs) {
      const batSt = vSpec.battery ? this._getState(vSpec.battery) : null;
      const livePct = batSt && !Number.isNaN(Number(batSt.state)) ? Math.round(Number(batSt.state)) : null;
      if (livePct === null) needsVehFallback = true;
      const fbEntry = this._teslaFallback && this._teslaFallback[vSpec.id];
      const effPct = livePct !== null ? livePct : (fbEntry && fbEntry.battery !== null ? fbEntry.battery : null);
      if (batSt || effPct !== null) vehPcts.push(effPct !== null ? `${effPct}%` : '--');
    }
    if (!configuredVehs.length && this._teslaFallback && typeof this._teslaFallback === 'object') {
      for (const fbEntry of Object.values(this._teslaFallback)) {
        if (fbEntry && fbEntry.battery !== null) vehPcts.push(`${fbEntry.battery}%`);
      }
    }
    if ((needsVehFallback || !configuredVehs.length) && !this._teslaFallbackLoading && (Date.now() - (this._teslaFallbackAt || 0) > 300000)) {
      void this._fetchTeslaFallback();
    }
    const teslaTxt = vehPcts.length ? `⚡ EVs ${vehPcts.join(' / ')}` : '';

    hero.innerHTML = `
      <div class="hero-top">
        <div class="hero-title-wrap">
          <div class="hero-greeting">${this._greetingText()}, Home</div>
          <div class="hero-sub">Organized by Floor & Room · Live Smart Home Control</div>
        </div>
        <div class="hero-top-pills">
          ${wx ? `<button type="button" class="weather-pill" id="heroWeatherBtn" title="View Today & 7-Day Forecast"><span>${this._weatherIcon(wx.state)}</span><span>${wxTemp}</span><span style="opacity:.85;text-transform:capitalize;">${wxCond}</span></button>` : ''}
          <button type="button" class="thermo-pill" id="kpiClimate1F" title="Open Whole-Home Thermostat Controls">🌡️ 1F ${kTemp} · 2F ${uTemp}</button>
        </div>
      </div>
      <div class="kpi-strip">
        <button type="button" class="kpi-chip ${totalLightsOn > 0 ? 'warm' : ''}" id="kpiLightsBtn" ${totalLightsOn === 0 ? 'style="cursor:default;opacity:0.85;"' : ''}>
          💡 ${totalLightsOn > 0 ? `${totalLightsOn} Light${totalLightsOn === 1 ? '' : 's'} On · Tap All Off` : 'All Lights Off'}
        </button>
        <button type="button" class="kpi-chip ${totalTvsOn > 0 ? 'cool' : ''}" id="kpiTvsBtn" ${totalTvsOn === 0 ? 'style="opacity:0.9;"' : ''}>
          📺 ${totalTvsOn > 0 ? `${totalTvsOn} TV${totalTvsOn === 1 ? '' : 's'} On · Tap All Off` : 'All TVs Off'}
        </button>
        ${frontLockState !== 'unavailable' && frontLockState !== 'unknown' ? `
          <button type="button" class="kpi-chip ${frontLockLocked ? 'ok' : 'warn'}" id="kpiFrontLockBtn">
            ${frontLockLocked ? '🔒 Front Locked' : '🔓 Front Unlocked'}${frontLockBattTxt}
          </button>
        ` : ''}
        ${lockState !== 'unavailable' && lockState !== 'unknown' ? `
          <button type="button" class="kpi-chip ${lockLocked ? 'ok' : 'warn'}" id="kpiLockBtn">
            ${lockLocked ? '🔒 Garage Locked' : '🔓 Garage Unlocked'}${lockBattTxt}
          </button>
        ` : ''}
        ${teslaTxt ? `<button type="button" class="kpi-chip" id="kpiTeslaBtn">${teslaTxt}</button>` : ''}
      </div>
      <div class="hub-nav-row">
        <button class="hub-nav-btn" id="openGuestWifiBtn" style="${this._guestWifi && this._guestWifi.active ? 'background:rgba(16,185,129,0.2);border-color:rgba(52,211,153,0.5);color:#a7f3d0;' : ''}">${this._guestWifi && this._guestWifi.active ? `📶 Guest ON${this._guestWifi.remaining_sec ? ` · ${this._fmtGuestRem(this._guestWifi.remaining_sec)}` : ''}` : '📶 Guest Wi-Fi'}</button>
        <button class="hub-nav-btn" data-nav="/map">🗺️ 3D Map</button>
        <button class="hub-nav-btn" data-nav="/dashboard-music">🎵 Music</button>
        <button class="hub-nav-btn" data-nav="/dashboard-roku">📺 Remote</button>
        <button class="hub-nav-btn" data-nav="/dashboard-cleaning">🤖 Cleaning</button>
        <button class="hub-nav-btn" data-nav="/dashboard-vehicles">⚡ Vehicles</button>
        <button class="hub-nav-btn" data-nav="/dashboard-cameras">📷 Cameras</button>
        <button class="hub-nav-btn" data-nav="/dashboard-school">🚌 School</button>
      </div>
    `;

    const wxBtn = hero.querySelector('#heroWeatherBtn');
    if (wxBtn) wxBtn.addEventListener('click', () => this._openWeatherModal());
    const kpiClim = hero.querySelector('#kpiClimate1F');
    if (kpiClim) kpiClim.addEventListener('click', () => this._openClimateModal());
    const kpiLights = hero.querySelector('#kpiLightsBtn');
    if (kpiLights && totalLightsOn > 0) {
      kpiLights.addEventListener('click', () => this._turnOffFloorLights('home'));
    }
    const kpiTvs = hero.querySelector('#kpiTvsBtn');
    if (kpiTvs) {
      kpiTvs.addEventListener('click', () => this._turnOffAllTvs(activeTvIds));
    }
    const kpiFrontLock = hero.querySelector('#kpiFrontLockBtn');
    if (kpiFrontLock) kpiFrontLock.addEventListener('click', () => this._toggleLock('lock.aqara_smart_lock_u400'));
    const kpiLock = hero.querySelector('#kpiLockBtn');
    if (kpiLock) kpiLock.addEventListener('click', () => this._toggleLock('lock.aqara_smart_lock_u100'));
    const kpiTesla = hero.querySelector('#kpiTeslaBtn');
    if (kpiTesla) kpiTesla.addEventListener('click', () => this._selectFloor('first_floor', 'garage'));
    const guestBtn = hero.querySelector('#openGuestWifiBtn');
    if (guestBtn) guestBtn.addEventListener('click', () => this._openGuestModal());
    hero.querySelectorAll('.hub-nav-btn[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => this._navigate(btn.getAttribute('data-nav')));
    });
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

  // === Calendar Strip (Multi-Calendar Fetch & Render) ===

  _ensureCalendarTimer() {
    if (this._calTimer) return;
    this._calTimer = setInterval(() => {
      if (this._hass && !this._isDraggingSlider) {
        void this._fetchCalendarEvents(false);
      }
    }, 5 * 60 * 1000);
  }

  _getCalendarMeta(entityId) {
    if (window.HubCalendar && typeof window.HubCalendar.meta === 'function') {
      return window.HubCalendar.meta(entityId, this._hass);
    }
    const primaryCal = (window.HubProfile && window.HubProfile.getHousehold('primary_calendar_entity')) || '';
    if (primaryCal && entityId === primaryCal) {
      const lbl = (window.HubProfile && window.HubProfile.getHousehold('primary_calendar_label')) || 'Family';
      return { label: lbl, color: '#0ea5e9', priority: 1 };
    }
    if (entityId === 'calendar.household') {
      return { label: 'Household', color: '#f97316', priority: 2 };
    }
    if (entityId === 'calendar.school') {
      return { label: 'School', color: '#c084fc', priority: 3 };
    }
    if (entityId === 'calendar.birthdays') {
      return { label: 'Birthdays', color: '#34d399', priority: 4 };
    }
    if (entityId === 'calendar.holidays_in_united_states') {
      return { label: 'Holidays', color: '#22c55e', priority: 5 };
    }
    const st = this._getState(entityId);
    const raw = (st && st.attributes && st.attributes.friendly_name) || entityId.replace(/^calendar\./, '').replace(/_/g, ' ');
    const clean = raw.split('@')[0].trim() || 'Calendar';
    return { label: clean, color: '#fbbf24', priority: 6 };
  }

  _getCalendarEntities() {
    if (!this._hass || !this._hass.states) return [];
    const ids = Object.keys(this._hass.states).filter((id) => {
      const ok = window.HubCalendar && typeof window.HubCalendar.isIncluded === 'function'
        ? window.HubCalendar.isIncluded(id)
        : (id.startsWith('calendar.') && id !== 'calendar.working_location');
      if (!ok) return false;
      const st = this._hass.states[id];
      return st && st.state !== 'unavailable' && st.state !== 'unknown';
    });
    ids.sort((a, b) => this._getCalendarMeta(a).priority - this._getCalendarMeta(b).priority);
    return ids;
  }

  _fmtLocalIso(dt) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }

  _parseCalDate(rawVal) {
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

  // Fetches upcoming events across all active HA calendars via batch WS `calendar.get_events`
  // with per-calendar REST fallback; maintains both raw and cross-calendar deduplicated lists.
  async _fetchCalendarEvents(force = false) {
    if (!this._hass) return;
    if (this._calLoading && !force) return;
    const calIds = this._getCalendarEntities();
    if (!calIds.length) {
      this._calEvents = [];
      this._calLastFetch = Date.now();
      this._renderCalendarStrip();
      return;
    }

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const daysAhead = this._calRange === 'today' ? 1 : (this._calRange === 'month' ? 30 : (this._calRange === 'two_weeks' ? 14 : 7));
    const rangeEnd = new Date(startOfToday.getTime() + daysAhead * 24 * 60 * 60 * 1000 - 1000);

    const startLocal = this._fmtLocalIso(startOfToday);
    const endLocal = this._fmtLocalIso(rangeEnd);
    const startIso = startOfToday.toISOString();
    const endIso = rangeEnd.toISOString();

    this._calLoading = true;
    this._calError = '';
    if (!this._calLastFetch || force) {
      this._renderCalendarStrip();
    }

    try {
      const rawByCal = {};
      let wsOk = false;
      try {
        const wsRes = await this._hass.callWS({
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

      if (!wsOk) {
        await Promise.all(calIds.map(async (cid) => {
          try {
            const arr = await this._hass.callApi(
              'GET',
              `calendars/${encodeURIComponent(cid)}?start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}`
            );
            if (Array.isArray(arr)) rawByCal[cid] = arr;
          } catch (_) {}
        }));
      }

      const parsed = [];
      for (const cid of calIds) {
        const meta = this._getCalendarMeta(cid);
        const list = rawByCal[cid] || [];
        for (const ev of list) {
          const st = this._parseCalDate(ev.start);
          const en = this._parseCalDate(ev.end);
          if (!st.date) continue;
          const endDate = en.date || new Date(st.date.getTime() + (st.isAllDay ? 86400000 : 3600000));
          // Filter out timed events that already ended; keep all-day events still active today
          if (st.isAllDay) {
            if (endDate <= startOfToday) continue;
          } else {
            if (endDate <= now) continue;
          }
          parsed.push({
            entityId: cid,
            calLabel: meta.label,
            calColor: meta.color,
            priority: meta.priority,
            summary: String(ev.summary || '(Untitled Event)').trim(),
            description: String(ev.description || '').trim(),
            location: String(ev.location || '').trim(),
            startDate: st.date,
            endDate,
            isAllDay: st.isAllDay,
          });
        }
      }

      // Sort chronologically; keep raw list for per-calendar filter and deduplicated list for "All"
      parsed.sort((a, b) => {
        if (a.startDate.getTime() !== b.startDate.getTime()) return a.startDate.getTime() - b.startDate.getTime();
        if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
        return a.priority - b.priority;
      });

      const deduped = [];
      const seen = new Set();
      for (const item of parsed) {
        const key = `${item.summary.toLowerCase()}|${item.isAllDay ? item.startDate.toDateString() : item.startDate.getTime()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }

      this._calRawEvents = parsed;
      this._calEvents = deduped;
      this._calLastFetch = Date.now();
    } catch (err) {
      this._calError = 'Unable to load calendar events';
    } finally {
      this._calLoading = false;
      this._renderCalendarStrip();
    }
  }

  _setCalRange(range) {
    if (this._calRange === range) return;
    this._calRange = range;
    this._calExpanded = false;
    try {
      window.sessionStorage.setItem('hub_overview_cal_range', range);
    } catch (_) {}
    void this._fetchCalendarEvents(true);
  }

  _setCalFilter(filterId) {
    if (this._calFilter === filterId) return;
    this._calFilter = filterId;
    this._calExpanded = false;
    try {
      window.sessionStorage.setItem('hub_overview_cal_filter', filterId);
    } catch (_) {}
    this._renderCalendarStrip();
  }

  _formatEventWhen(ev, now, startOfToday) {
    const startOfTomorrow = new Date(startOfToday.getTime() + 86400000);
    const startOfDayAfter = new Date(startOfToday.getTime() + 2 * 86400000);
    const evDayStart = new Date(ev.startDate.getFullYear(), ev.startDate.getMonth(), ev.startDate.getDate(), 0, 0, 0, 0);

    let isNow = false;
    let isToday = false;
    if (ev.isAllDay) {
      isToday = ev.startDate < startOfTomorrow && ev.endDate > startOfToday;
      isNow = isToday;
    } else {
      isToday = evDayStart.getTime() === startOfToday.getTime() || (ev.startDate <= now && ev.endDate > now);
      isNow = ev.startDate <= now && ev.endDate > now;
    }

    let dayLabel = '';
    if (isToday) {
      dayLabel = 'Today';
    } else if (evDayStart.getTime() === startOfTomorrow.getTime()) {
      dayLabel = 'Tomorrow';
    } else {
      dayLabel = ev.startDate.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    }

    let timeLabel = 'All Day';
    if (!ev.isAllDay) {
      const fmtT = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      timeLabel = `${fmtT(ev.startDate)} – ${fmtT(ev.endDate)}`;
    } else {
      const spanDays = Math.round((ev.endDate.getTime() - ev.startDate.getTime()) / 86400000);
      if (spanDays > 1) {
        const lastInc = new Date(ev.endDate.getTime() - 86400000);
        timeLabel = `All Day · thru ${lastInc.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
      }
    }

    return { dayLabel, timeLabel, isToday, isNow };
  }

  // Renders the collapsible calendar strip while preserving horizontal scroll of filter pills.
  _renderCalendarStrip() {
    const strip = this.shadowRoot && this.shadowRoot.getElementById('calStrip');
    if (!strip) return;
    const calIds = this._getCalendarEntities();
    if (!calIds.length) {
      strip.style.display = 'none';
      return;
    }
    strip.style.display = '';

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const todayStr = now.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

    if (this._calFilter !== 'all' && !calIds.includes(this._calFilter)) {
      this._calFilter = 'all';
    }

    const baseEvents = this._calFilter === 'all'
      ? (this._calEvents || [])
      : (this._calRawEvents || []).filter((ev) => ev.entityId === this._calFilter);

    const enriched = baseEvents.map((ev) => ({
      ev,
      meta: this._formatEventWhen(ev, now, startOfToday),
    }));
    const todayCount = (this._calEvents || []).filter((ev) => this._formatEventWhen(ev, now, startOfToday).isToday).length;

    const maxDefault = 4;
    const visible = this._calExpanded ? enriched : enriched.slice(0, maxDefault);
    const hiddenCount = Math.max(0, enriched.length - visible.length);

    let filtersHtml = '';
    if (!this._calCollapsed && calIds.length > 1) {
      const pills = [
        `<button class="cal-filter-pill ${this._calFilter === 'all' ? 'active' : ''}" data-cal-filter="all">All (${(this._calEvents || []).length})</button>`,
        ...calIds.map((cid) => {
          const meta = this._getCalendarMeta(cid);
          const cnt = (this._calRawEvents || []).filter((e) => e.entityId === cid).length;
          return `<button class="cal-filter-pill ${this._calFilter === cid ? 'active' : ''}" data-cal-filter="${this._escHtml(cid)}"><span class="cal-filter-dot" style="background:${meta.color};"></span>${this._escHtml(meta.label)}${cnt > 0 ? ` (${cnt})` : ''}</button>`;
        }),
      ];
      filtersHtml = `<div class="cal-filters">${pills.join('')}</div>`;
    }

    let bodyHtml = '';
    if (this._calCollapsed) {
      bodyHtml = '';
    } else if (this._calLoading && !enriched.length) {
      bodyHtml = `<div class="cal-empty"><span>Loading upcoming events…</span></div>`;
    } else if (this._calError && !enriched.length) {
      bodyHtml = `<div class="cal-empty"><span>${this._escHtml(this._calError)}</span><button class="cal-icon-btn" id="calRetryBtn">Retry</button></div>`;
    } else if (!enriched.length) {
      const rangeText = this._calRange === 'today' ? 'today' : (this._calRange === 'month' ? 'the next 30 days' : (this._calRange === 'two_weeks' ? 'the next 14 days' : 'the next 7 days'));
      const filterText = this._calFilter === 'all' ? '' : ` on ${this._getCalendarMeta(this._calFilter).label}`;
      bodyHtml = `<div class="cal-empty"><span>No events scheduled${this._escHtml(filterText)} for ${rangeText}.</span></div>`;
    } else {
      const cardsHtml = visible.map(({ ev, meta }, idx) => `
        <button class="cal-event ${meta.isNow && !ev.isAllDay ? 'is-now' : (meta.isToday ? 'is-today' : '')}" data-cal-idx="${idx}">
          <span class="cal-accent" style="background:${ev.calColor};"></span>
          <span class="cal-ev-body">
            <span class="cal-ev-top">
              <span class="cal-ev-when">
                ${meta.isNow && !ev.isAllDay ? `<span class="cal-live-dot">Now</span>` : ''}
                <span class="day-tag ${meta.isToday ? 'today' : ''}">${this._escHtml(meta.dayLabel)}</span>
                <span>· ${this._escHtml(meta.timeLabel)}</span>
              </span>
              <span class="cal-src-tag" style="border:1px solid ${ev.calColor}44;color:${ev.calColor};">${this._escHtml(ev.calLabel)}</span>
            </span>
            <span class="cal-ev-title">${this._escHtml(ev.summary)}</span>
            ${ev.location ? `<span class="cal-ev-loc">📍 ${this._escHtml(ev.location)}</span>` : ''}
          </span>
        </button>
      `).join('');

      const moreHtml = hiddenCount > 0
        ? `<div class="cal-footer"><button class="cal-more-btn" id="calMoreBtn">+ ${hiddenCount} more event${hiddenCount === 1 ? '' : 's'}</button></div>`
        : (this._calExpanded && enriched.length > maxDefault
          ? `<div class="cal-footer"><button class="cal-more-btn" id="calMoreBtn">Show fewer</button></div>`
          : '');

      bodyHtml = `<div class="cal-list">${cardsHtml}</div>${moreHtml}`;
    }

    const prevCalFiltersLeft = strip.querySelector('.cal-filters')?.scrollLeft || 0;
    const chevronSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
    strip.innerHTML = `
      <div class="cal-head ${this._calCollapsed ? 'collapsed' : ''}" id="calHeaderToggle" role="button" tabindex="0" aria-expanded="${!this._calCollapsed}" title="${this._calCollapsed ? 'Tap header to expand calendar' : 'Tap header to collapse calendar'}">
        <div class="cal-head-left">
          <span class="sec-chevron-pill" aria-hidden="true">${chevronSvg}</span>
          <span class="cal-title">📅 Calendar</span>
          <span class="cal-today-pill ${todayCount === 0 ? 'quiet' : ''}">${todayCount > 0 ? `${todayCount} Today` : 'Clear Today'}</span>
          <span class="cal-date-sub">${this._escHtml(todayStr)}</span>
          ${this._calCollapsed ? '<span class="sec-expand-hint">Tap to expand</span>' : ''}
        </div>
        <div class="cal-controls">
          <div class="cal-range-group">
            <button class="cal-range-btn ${this._calRange === 'today' ? 'active' : ''}" data-range="today">Today</button>
            <button class="cal-range-btn ${this._calRange === 'week' ? 'active' : ''}" data-range="week">7d</button>
            <button class="cal-range-btn ${this._calRange === 'two_weeks' ? 'active' : ''}" data-range="two_weeks">14d</button>
            <button class="cal-range-btn ${this._calRange === 'month' ? 'active' : ''}" data-range="month">30d</button>
          </div>
          <button class="cal-icon-btn" id="calRefreshBtn" title="Refresh calendar">${this._calLoading ? '…' : '↻'}</button>
          <button class="cal-icon-btn" id="calOpenBtn" title="Open full calendar">Full ↗</button>
        </div>
      </div>
      ${filtersHtml}
      ${bodyHtml}
    `;
    const nextCalFilters = strip.querySelector('.cal-filters');
    if (nextCalFilters && prevCalFiltersLeft) nextCalFilters.scrollLeft = prevCalFiltersLeft;

    const toggleCalCollapse = () => {
      this._calCollapsed = !this._calCollapsed;
      try { window.sessionStorage.setItem('hub_overview_cal_collapsed', this._calCollapsed ? '1' : '0'); } catch (_) {}
      this._renderCalendarStrip();
    };
    const calHdr = strip.querySelector('#calHeaderToggle');
    if (calHdr) {
      calHdr.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        toggleCalCollapse();
      });
      calHdr.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) {
          e.preventDefault();
          toggleCalCollapse();
        }
      });
    }

    strip.querySelectorAll('.cal-range-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this._calCollapsed) {
          this._calCollapsed = false;
          try { window.sessionStorage.setItem('hub_overview_cal_collapsed', '0'); } catch (_) {}
        }
        this._setCalRange(btn.getAttribute('data-range'));
      });
    });
    strip.querySelectorAll('.cal-filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => this._setCalFilter(btn.getAttribute('data-cal-filter')));
    });
    const refBtn = strip.querySelector('#calRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', (e) => { e.stopPropagation(); void this._fetchCalendarEvents(true); });
    const retryBtn = strip.querySelector('#calRetryBtn');
    if (retryBtn) retryBtn.addEventListener('click', () => this._fetchCalendarEvents(true));
    const openBtn = strip.querySelector('#calOpenBtn');
    if (openBtn) openBtn.addEventListener('click', (e) => { e.stopPropagation(); this._navigate('/dashboard-calendar'); });
    const moreBtn = strip.querySelector('#calMoreBtn');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        this._calExpanded = !this._calExpanded;
        this._renderCalendarStrip();
      });
    }
    strip.querySelectorAll('.cal-event').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-cal-idx'));
        if (visible[idx]) this._openCalModal(visible[idx].ev);
      });
    });
  }

  // === Compact Shopping Strip & Quick Scanner ===

  // Polls Shopping Hub every 45s while no modal or active scan workflow is open.
  _ensureShoppingTimer() {
    if (this._shopTimer) return;
    this._shopTimer = setInterval(() => {
      if (this._hass && !this._shopScanDraft && !this._cameraModal && !this._calModalEvent && !this._guestModalOpen && !this._climateModalOpen && !this._weatherModalOpen) {
        void this._fetchShoppingStatus(true);
      }
    }, 45000);
  }

  _shopUserName() {
    const raw = String((this._hass && this._hass.user && this._hass.user.name) || 'Family').trim();
    const first = raw.split(/\s+/)[0];
    return first ? first.charAt(0).toUpperCase() + first.slice(1) : 'Family';
  }

  async _fetchShoppingStatus(silent = false) {
    if (this._shopLoading && silent) return;
    this._shopLoading = true;
    try {
      let json = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        json = await window.HubApi.get('shopping_hub', { cmd: 'status' });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=shopping_hub&cmd=status&_t=${Date.now()}`, { cache: 'no-store' });
        if (resp.ok) json = await resp.json();
      }
      if (json && json.ok !== false) {
        this._shopData = json;
        this._shopLastFetch = Date.now();
        this._renderShoppingStrip();
      }
    } catch (_) {
      // ignore transient errors
    } finally {
      this._shopLoading = false;
    }
  }

  _bindShoppingStripEvents() {
    const addIn = this.shadowRoot.getElementById('ovShopAddInput');
    const addBtn = this.shadowRoot.getElementById('ovShopAddBtn');
    const scanBtn = this.shadowRoot.getElementById('ovShopScanBtn');
    const fileIn = this.shadowRoot.getElementById('ovShopFileInput');

    const submitAdd = async () => {
      const name = addIn ? addIn.value.trim() : '';
      if (!name) return;
      if (addBtn) addBtn.disabled = true;
      try {
        let json;
        if (window.HubApi && typeof window.HubApi.get === 'function') {
          json = await window.HubApi.get('shopping_hub', {
            cmd: 'add',
            name,
            added_by: this._shopUserName(),
          });
        } else {
          const qs = new URLSearchParams({
            action: 'shopping_hub',
            cmd: 'add',
            name,
            added_by: this._shopUserName(),
            _t: String(Date.now()),
          });
          const resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          json = await resp.json();
        }
        if (json && json.ok !== false) {
          this._shopData = json;
          this._shopLastFetch = Date.now();
          if (addIn) addIn.value = '';
          this._renderShoppingStrip();
          this._showToast(`🛒 Added ${name}`);
        }
      } catch (err) {
        this._showToast(`⚠️ ${err.message || 'Could not add item'}`, true);
      } finally {
        if (addBtn) addBtn.disabled = false;
      }
    };

    if (addBtn) addBtn.addEventListener('click', submitAdd);
    if (addIn) addIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitAdd(); } });
    if (scanBtn && fileIn) {
      scanBtn.addEventListener('click', () => fileIn.click());
      fileIn.addEventListener('change', async () => {
        const file = fileIn.files && fileIn.files[0];
        fileIn.value = '';
        if (file) await this._handleOverviewScanFile(file);
      });
    }
  }

  async _handleOverviewScanFile(file) {
    if (!window.HubShoppingScan) {
      this._showToast('Scanner module not loaded yet', true);
      return;
    }
    const shopData = this._shopData || {};
    await window.HubShoppingScan.scanFile(this._hass, file, {
      userName: this._shopUserName(),
      aisles: shopData.aisles,
      stores: shopData.settings && shopData.settings.stores,
      onRetake: () => this.shadowRoot && this.shadowRoot.getElementById('ovShopScanFile')?.click(),
      onUpdated: (updated) => {
        if (updated && updated.ok !== false && Array.isArray(updated.items)) {
          this._shopData = updated;
          this._shopLastFetch = Date.now();
          this._renderShoppingStrip();
        } else {
          void this._fetchShoppingStatus(true);
        }
      },
    });
  }

  // Renders the top-level quick-add shopping strip (hidden on individual floor/room views).
  _renderShoppingStrip() {
    const strip = this.shadowRoot && this.shadowRoot.getElementById('shopStrip');
    if (!strip) return;
    if (this._activeFloor !== 'home') {
      strip.style.display = 'none';
      return;
    }
    strip.style.display = '';

    const headEl = this.shadowRoot.getElementById('ovShopHead');
    const addRow = this.shadowRoot.getElementById('ovShopAddRow');
    const chipsEl = this.shadowRoot.getElementById('ovShopChips');
    if (!headEl || !chipsEl) return;

    const data = this._shopData;
    const items = (data && Array.isArray(data.items)) ? data.items : [];
    const activeItems = items.filter((i) => !i.checked);
    const totals = (data && data.totals) || {};
    const activeCount = Number(totals.active_count ?? activeItems.length);
    const listTotal = Number(totals.list_total ?? activeItems.reduce((s, it) => s + (Number(it.price) || 0), 0));
    const pendingKids = Number(totals.pending_kids_count ?? ((data && Array.isArray(data.kids_requests))
      ? data.kids_requests.filter((r) => r && r.status === 'pending').length
      : 0));

    headEl.innerHTML = `
      <div class="ov-shop-head">
        <div class="ov-shop-head-left">
          <span class="cal-title">🛒 Shopping List</span>
          <span class="cal-today-pill ${activeCount === 0 ? 'quiet' : ''}">${activeCount > 0 ? `${activeCount} Active` : 'List Clear'}</span>
          ${listTotal > 0 ? `<span class="ov-shop-est-pill">Est. $${listTotal.toFixed(2)}</span>` : ''}
          ${pendingKids > 0 ? `<button type="button" class="ov-shop-kid-pill" id="ovShopKidReqBtn">👧 ${pendingKids} Kid Request${pendingKids === 1 ? '' : 's'}</button>` : ''}
        </div>
        <button type="button" class="cal-icon-btn" id="ovShopOpenBtn">Open →</button>
      </div>
    `;

    headEl.querySelector('#ovShopOpenBtn')?.addEventListener('click', () => this._navigate('/dashboard-shopping'));
    headEl.querySelector('#ovShopKidReqBtn')?.addEventListener('click', () => this._navigate('/dashboard-shopping'));

    if (addRow) addRow.style.display = this._shopCollapsed ? 'none' : '';
    chipsEl.style.display = this._shopCollapsed ? 'none' : '';

    if (!data) {
      chipsEl.innerHTML = `<div class="ov-shop-empty">Loading shopping list...</div>`;
      return;
    }

    if (!activeItems.length) {
      chipsEl.innerHTML = `<div class="ov-shop-empty">🎉 Shopping list is clear! Add items above or open the full list.</div>`;
      return;
    }

    const preview = activeItems.slice(0, 5);
    const extra = activeItems.length - preview.length;
    chipsEl.innerHTML = `
      <div class="ov-shop-chips">
        ${preview.map((it) => {
          const p = Number(it.price);
          return `
            <button type="button" class="ov-shop-chip" data-ov-shop-toggle="${this._escHtml(it.id)}" title="Tap to check off">
              <span class="ov-shop-chk"></span>
              <span>${this._escHtml(it.name)}${it.qty && it.qty !== '1' ? ` (${this._escHtml(it.qty)})` : ''}</span>
              ${Number.isFinite(p) && p > 0 ? `<span class="ov-shop-price">${it.price_source === 'exact' ? '' : '~'}$${p.toFixed(2)}</span>` : ''}
            </button>
          `;
        }).join('')}
        ${extra > 0 ? `<button type="button" class="ov-shop-chip more" id="ovShopMoreBtn">+${extra} more →</button>` : ''}
      </div>
    `;

    chipsEl.querySelector('#ovShopMoreBtn')?.addEventListener('click', () => this._navigate('/dashboard-shopping'));
    chipsEl.querySelectorAll('[data-ov-shop-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-ov-shop-toggle');
        const target = items.find((x) => x.id === id);
        if (target) {
          target.checked = true;
          this._renderShoppingStrip();
        }
        try {
          let json = null;
          if (window.HubApi && typeof window.HubApi.get === 'function') {
            json = await window.HubApi.get('shopping_hub', { cmd: 'toggle', id });
          } else {
            const qs = new URLSearchParams({ action: 'shopping_hub', cmd: 'toggle', id, _t: String(Date.now()) });
            const resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
            if (resp.ok) json = await resp.json();
          }
          if (json && json.ok !== false) {
            this._shopData = json;
            this._shopLastFetch = Date.now();
            this._renderShoppingStrip();
          }
          if (target) this._showToast(`✅ Checked off ${target.name}`);
        } catch (_) {
          void this._fetchShoppingStatus(true);
        }
      });
    });
  }

  _openCalModal(ev) {
    this._calModalEvent = ev;
    this._renderCalModal();
  }

  _closeCalModal() {
    this._calModalEvent = null;
    if (window.HubModal) window.HubModal.closePortal('ov-cal', true);
    this._renderCalModal();
  }

  _renderCalModal() {
    if (!this._calModalEvent) {
      if (window.HubModal) window.HubModal.closePortal('ov-cal', true);
      return;
    }
    if (window.HubCalendar && typeof window.HubCalendar.openEventModal === 'function') {
      window.HubCalendar.openEventModal(this._calModalEvent, {
        portalId: 'ov-cal',
        openFullPath: '/dashboard-calendar',
        onNavigate: (p) => this._navigate(p),
        onClose: () => { this._calModalEvent = null; },
      });
    }
  }

  // === Floor Bar, Room Tabs & Main Content Views ===

  _renderFloorBar() {
    const bar = this.shadowRoot.getElementById('floorBar');
    bar.innerHTML = '';
    for (const fl of this._floors) {
      const lights = this._getFloorLights(fl.id, false);
      const onCount = lights.filter((id) => this._getEffectiveState(id) === 'on').length;
      const tempSt = fl.tempSensor ? this._getState(fl.tempSensor) : null;
      const tempVal = this._readTempF(tempSt);
      const tempStr = tempVal !== null ? `${tempVal}°` : '';
      let meta = '';
      if (onCount > 0) {
        meta = `${onCount} on${tempStr ? ` · ${tempStr}` : ''}`;
      } else if (tempStr) {
        meta = tempStr;
      } else if (fl.id === 'basement' || fl.id === 'outside') {
        meta = 'All off';
      } else if (fl.id === 'home') {
        const indoorCount = this._rooms.filter((r) => r.floor === 'first_floor' || r.floor === 'second_floor').length;
        meta = `${indoorCount} rooms`;
      } else {
        const cnt = this._getFloorRooms(fl.id).length;
        meta = `${cnt} ${cnt === 1 ? 'room' : 'rooms'}`;
      }

      const btn = document.createElement('button');
      btn.className = `floor-tab ${this._activeFloor === fl.id ? 'active' : ''}`;
      btn.innerHTML = `
        <span class="floor-tab-top">
          <span>${fl.icon}</span>
          <span>${fl.shortLabel}</span>
          ${onCount > 0 ? `<span class="floor-lit-dot"></span>` : ''}
        </span>
        <span class="floor-tab-meta">${meta}</span>
      `;
      const defaultRoom = fl.id === 'basement' ? 'basement_main' : (fl.id === 'outside' ? 'outside_main' : 'all');
      btn.addEventListener('click', () => this._selectFloor(fl.id, defaultRoom));
      bar.appendChild(btn);
    }
  }

  // Renders Tier 2 room pills for multi-room floors, preserving horizontal scroll across refreshes.
  _renderRoomTabs() {
    const wrap = this.shadowRoot.getElementById('roomTabsContainer');
    if (this._activeFloor === 'home' || this._activeFloor === 'basement' || this._activeFloor === 'outside') {
      wrap.innerHTML = '';
      return;
    }
    const rooms = this._getFloorRooms(this._activeFloor);
    const fl = this._floors.find((f) => f.id === this._activeFloor);
    const row = document.createElement('div');
    row.className = 'room-tabs-wrap';

    const allBtn = document.createElement('button');
    allBtn.className = `room-tab ${this._activeRoom === 'all' ? 'active' : ''}`;
    allBtn.innerHTML = `<span>✨ All ${fl ? fl.shortLabel : ''}</span>`;
    allBtn.addEventListener('click', () => this._selectRoom('all'));
    row.appendChild(allBtn);

    for (const r of rooms) {
      const stats = this._getRoomActiveStats(r);
      const btn = document.createElement('button');
      btn.className = `room-tab ${this._activeRoom === r.id ? 'active' : ''}`;
      btn.innerHTML = `
        <span>${r.icon}</span>
        <span>${r.short}</span>
        ${stats.lightsOn > 0 ? `<span class="room-dot"></span>` : (stats.anyActive ? `<span class="room-dot cool"></span>` : '')}
      `;
      btn.addEventListener('click', () => this._selectRoom(r.id));
      row.appendChild(btn);
    }

    const prevRoomTabsLeft = wrap.querySelector('.room-tabs-wrap')?.scrollLeft || 0;
    wrap.innerHTML = '';
    wrap.appendChild(row);
    if (prevRoomTabsLeft) row.scrollLeft = prevRoomTabsLeft;
  }

  _renderMainContent() {
    const main = this.shadowRoot.getElementById('mainContent');
    main.innerHTML = '';

    if (this._activeFloor === 'home') {
      // Render all 4 floors in clear high-level order: First Floor -> Second Floor -> Basement -> Outside
      for (const flId of ['first_floor', 'second_floor', 'basement', 'outside']) {
        main.appendChild(this._buildFloorOverviewSection(flId, true));
      }
      return;
    }

    if (this._activeFloor === 'basement' || this._activeFloor === 'outside') {
      const directRoom = this._getFloorRooms(this._activeFloor)[0];
      if (directRoom) main.appendChild(this._buildRoomDetailView(directRoom));
      return;
    }

    if (this._activeRoom === 'all') {
      main.appendChild(this._buildFloorOverviewSection(this._activeFloor, false));
      return;
    }

    const room = this._rooms.find((r) => r.id === this._activeRoom) || this._getFloorRooms(this._activeFloor)[0];
    if (room) {
      main.appendChild(this._buildRoomDetailView(room));
    }
  }

  // Builds a collapsible floor section; single-zone floors (basement/outside) inline device cards directly.
  _buildFloorOverviewSection(floorId, showExploreBtn) {
    const fl = this._floors.find((f) => f.id === floorId);
    const rooms = this._getFloorRooms(floorId);
    const lightIds = this._getFloorLights(floorId, false);
    const onCount = lightIds.filter((id) => this._getEffectiveState(id) === 'on').length;

    const sec = document.createElement('div');
    sec.className = 'floor-section';

    const tempSt = fl && fl.tempSensor ? this._getState(fl.tempSensor) : null;
    const humSt = fl && fl.humSensor ? this._getState(fl.humSensor) : null;
    const tempVal = this._readTempF(tempSt);
    const climateChip = tempVal !== null
      ? `<span class="floor-sec-badge">🌡️ ${tempVal}°F${humSt && !Number.isNaN(Number(humSt.state)) ? ` · ${Math.round(Number(humSt.state))}%` : ''}</span>`
      : (humSt && !Number.isNaN(Number(humSt.state))
        ? `<span class="floor-sec-badge">💧 ${Math.round(Number(humSt.state))}%</span>`
        : '');

    const isExpandable = Boolean(showExploreBtn);
    const isCollapsed = isExpandable && Boolean(this._collapsedFloors && this._collapsedFloors[floorId]);
    if (isCollapsed) sec.classList.add('is-collapsed');
    const chevronSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`;

    const head = document.createElement('div');
    head.className = `floor-sec-head ${isExpandable ? 'expandable' : ''} ${isCollapsed ? 'collapsed' : ''}`;
    if (isExpandable) {
      head.setAttribute('role', 'button');
      head.setAttribute('tabindex', '0');
      head.setAttribute('aria-expanded', String(!isCollapsed));
      head.title = isCollapsed ? `Tap to expand ${fl.label}` : `Tap to collapse ${fl.label}`;
    }
    head.innerHTML = `
      <div class="floor-sec-title">
        ${isExpandable ? `<span class="sec-chevron-pill" aria-hidden="true">${chevronSvg}</span>` : ''}
        <span>${fl.icon}</span>
        <span>${fl.label}</span>
        <span class="floor-sec-badge ${onCount > 0 ? 'lit' : ''}">${onCount > 0 ? `${onCount} light${onCount === 1 ? '' : 's'} on` : 'All off'}</span>
        ${climateChip}
        ${isCollapsed ? '<span class="sec-expand-hint">Tap to expand</span>' : ''}
      </div>
      <div class="floor-sec-actions">
        ${onCount > 0 ? `<button class="mini-action-btn amber" data-fl-off="${floorId}">💡 All Off</button>` : `<button class="mini-action-btn" data-fl-on="${floorId}">💡 All On</button>`}
        ${showExploreBtn ? `<button class="mini-action-btn" data-fl-open="${floorId}">Open ${fl.shortLabel} →</button>` : ''}
      </div>
    `;
    const offBtn = head.querySelector('[data-fl-off]');
    if (offBtn) offBtn.addEventListener('click', (e) => { e.stopPropagation(); this._turnOffFloorLights(floorId); });
    const onBtn = head.querySelector('[data-fl-on]');
    if (onBtn) onBtn.addEventListener('click', (e) => { e.stopPropagation(); this._turnOnFloorLights(floorId); });
    const openBtn = head.querySelector('[data-fl-open]');
    if (openBtn) {
      const defaultRoom = floorId === 'basement' ? 'basement_main' : (floorId === 'outside' ? 'outside_main' : 'all');
      openBtn.addEventListener('click', (e) => { e.stopPropagation(); this._selectFloor(floorId, defaultRoom); });
    }
    if (isExpandable) {
      const toggleFloorCollapse = () => {
        this._collapsedFloors = this._collapsedFloors || {};
        this._collapsedFloors[floorId] = !this._collapsedFloors[floorId];
        try { window.sessionStorage.setItem('hub_overview_floor_collapsed', JSON.stringify(this._collapsedFloors)); } catch (_) {}
        this._renderMainContent();
      };
      head.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        toggleFloorCollapse();
      });
      head.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) {
          e.preventDefault();
          toggleFloorCollapse();
        }
      });
    }
    sec.appendChild(head);
    if (isCollapsed) return sec;

    // Basement & Outside have no sub-rooms: render their devices directly in All Home view
    if (floorId === 'basement' || floorId === 'outside') {
      const directRoom = rooms[0];
      if (directRoom) {
        const devGrid = document.createElement('div');
        devGrid.className = 'devices-grid';
        for (const l of this._getVisibleLights(directRoom)) {
          devGrid.appendChild(this._buildLightCard(l));
        }
        if (directRoom.dehumidifier && this._getState(directRoom.dehumidifier.id)) {
          devGrid.appendChild(this._buildDehumidifierCard(directRoom.dehumidifier));
        }
        if (directRoom.powerwall) {
          devGrid.appendChild(this._buildPowerwallCard(directRoom.powerwall));
        }
        for (const m of (directRoom.media || []).filter((x) => this._getState(x.id))) {
          devGrid.appendChild(this._buildMediaCard(m));
        }
        for (const c of (directRoom.cameras || []).filter((x) => this._getState(x.id))) {
          devGrid.appendChild(this._buildCameraCard(c));
        }
        sec.appendChild(devGrid);
      }
      return sec;
    }

    // If we're on a dedicated Floor "All" tab and that floor has a thermostat, show an inline thermostat strip!
    if (!showExploreBtn && fl && fl.climate && this._getState(fl.climate)) {
      const cWrap = document.createElement('div');
      cWrap.className = 'devices-grid';
      cWrap.appendChild(this._buildClimateCard(fl.climate, `${fl.label} Thermostat`, fl.humSensor));
      sec.appendChild(cWrap);
    }

    const grid = document.createElement('div');
    grid.className = 'rooms-grid';
    for (const r of rooms) {
      const stats = this._getRoomActiveStats(r);
      const card = document.createElement('div');
      const cardCls = stats.lightsOn > 0 ? 'lit' : (stats.anyActive ? 'active-cool' : '');
      card.className = `room-card ${cardCls}`;

      const subParts = [];
      if (stats.lightsOn > 0) subParts.push(`${stats.lightsOn} light${stats.lightsOn === 1 ? '' : 's'} on`);
      if (stats.fansOn > 0) subParts.push(`🌀 Fan on`);
      if (stats.mediaActive) subParts.push(`🎵 Active`);
      if (stats.humOn) subParts.push(`💧 Humidifier`);
      if (stats.dehumOn) subParts.push(`🌬️ Dehumidifier`);
      if (stats.purifierOn) subParts.push(stats.purifierIaq ? `🍃 Air ${stats.purifierIaq}` : `🍃 Purifier`);
      if (stats.vacActive) subParts.push(`🤖 Cleaning`);
      if (stats.dwRunning) subParts.push(`🫧 Dishwasher`);
      if (stats.faucetRunning) subParts.push(`🚰 Faucet`);
      if (stats.lockUnlocked) subParts.push(`🔓 Unlocked`);
      if (stats.smokeAlert) subParts.push(`🚨 Smoke/CO Alert`);
      if (!subParts.length) subParts.push(stats.totalLights > 0 ? 'All off' : 'Standby');
      if (stats.temp !== null) subParts.push(`${stats.temp}°F`);
      if (stats.hum !== null) subParts.push(`${stats.hum}%`);

      const hasToggleable = this._getVisibleLights(r).length > 0;
      const roomLit = stats.lightsOn > 0 || (stats.totalLights === 0 && stats.fansOn > 0);

      card.innerHTML = `
        <div class="room-card-top">
          <div class="room-icon-circle">${r.icon}</div>
          ${hasToggleable ? `<button class="room-pwr-btn ${roomLit ? 'on' : ''}" title="Toggle ${r.name} lights">⏻</button>` : ''}
        </div>
        <div>
          <div class="room-card-name">${r.name}</div>
          <div class="room-card-sub">${subParts.join(' · ')}</div>
        </div>
      `;

      const pwrBtn = card.querySelector('.room-pwr-btn');
      if (pwrBtn) {
        pwrBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._toggleRoomLights(r);
        });
      }
      card.addEventListener('click', () => this._selectFloor(r.floor, r.id));
      grid.appendChild(card);
    }

    sec.appendChild(grid);
    return sec;
  }

  // Builds the full categorized device grid for a single room (lights, climate, security, media, appliances, cameras).
  _buildRoomDetailView(room) {
    const frag = document.createElement('div');
    frag.className = 'floor-section';
    const stats = this._getRoomActiveStats(room);
    const fl = this._floors.find((f) => f.id === room.floor);

    const subBits = [fl ? fl.label : ''];
    if (stats.temp !== null) subBits.push(`🌡️ ${stats.temp}°F`);
    if (stats.hum !== null) subBits.push(`💧 ${stats.hum}% RH`);
    if (stats.lightsOn > 0) subBits.push(`💡 ${stats.lightsOn} on`);

    const banner = document.createElement('div');
    banner.className = 'room-detail-banner';
    const visLights = this._getVisibleLights(room);
    banner.innerHTML = `
      <div class="rdb-left">
        <div class="rdb-icon">${room.icon}</div>
        <div>
          <div class="rdb-title">${room.name}</div>
          <div class="rdb-sub">${subBits.filter(Boolean).join(' · ')}</div>
        </div>
      </div>
      <div class="rdb-actions">
        ${visLights.length > 0 ? `
          <button class="mini-action-btn amber" id="btnRoomAllOn">💡 Lights On</button>
          <button class="mini-action-btn" id="btnRoomAllOff">🌑 Lights Off</button>
        ` : ''}
      </div>
    `;
    const btnOn = banner.querySelector('#btnRoomAllOn');
    const btnOff = banner.querySelector('#btnRoomAllOff');
    if (btnOn) btnOn.addEventListener('click', () => this._toggleRoomLights(room, true));
    if (btnOff) btnOff.addEventListener('click', () => this._toggleRoomLights(room, false));
    frag.appendChild(banner);

    // 1. Lights & Fans
    if (visLights.length > 0) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Lights & Fans';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      for (const l of visLights) {
        grid.appendChild(this._buildLightCard(l));
      }
      frag.appendChild(grid);
    }

    // 2. Climate, Humidifiers, Dehumidifiers & Air Purifiers
    if (room.climate || room.humidifier || room.dehumidifier || room.airPurifier) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Climate & Air';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      if (room.climate && this._getState(room.climate)) {
        grid.appendChild(this._buildClimateCard(room.climate, `${room.short} Thermostat`, room.humSensor));
      }
      if (room.humidifier && this._getState(room.humidifier.id)) {
        grid.appendChild(this._buildHumidifierCard(room.humidifier));
      }
      if (room.dehumidifier && this._getState(room.dehumidifier.id)) {
        grid.appendChild(this._buildDehumidifierCard(room.dehumidifier));
      }
      if (room.airPurifier && this._getState(room.airPurifier.id)) {
        grid.appendChild(this._buildAirPurifierCard(room.airPurifier));
      }
      frag.appendChild(grid);
    }

    // 3. Security, Safety & Power
    if ((room.locks && room.locks.length) || (room.smokeDetectors && room.smokeDetectors.length) || room.powerwall) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = (room.smokeDetectors && room.smokeDetectors.length && !room.powerwall)
        ? 'Safety & Detectors'
        : ((room.locks && room.locks.length && !room.powerwall) ? 'Security & Locks' : 'Security & Power');
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      for (const lk of room.locks || []) {
        if (this._getState(lk.id)) grid.appendChild(this._buildLockCard(lk));
      }
      for (const sd of room.smokeDetectors || []) {
        if (this._getState(sd.smokeAlarm || sd.id)) grid.appendChild(this._buildSmokeDetectorCard(sd));
      }
      if (room.powerwall) {
        grid.appendChild(this._buildPowerwallCard(room.powerwall));
      }
      frag.appendChild(grid);
    }

    // 4. Media & Speakers
    const visMedia = (room.media || []).filter((m) => this._getState(m.id));
    if (visMedia.length > 0) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Media & Audio';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      for (const m of visMedia) {
        grid.appendChild(this._buildMediaCard(m));
      }
      frag.appendChild(grid);
    }

    // 4b. Kitchen Appliances (Moen Faucet + Dishwasher)
    const hasDishwasher = Boolean(room.dishwasher && (this._getState(room.dishwasher.machineState) || this._getState(room.dishwasher.power)));
    const hasFaucet = Boolean(room.faucet);
    if (hasFaucet || hasDishwasher) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Appliances & Fixtures';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      if (hasFaucet) grid.appendChild(this._buildFaucetCard(room.faucet));
      if (hasDishwasher) grid.appendChild(this._buildDishwasherCard(room.dishwasher));
      frag.appendChild(grid);
    }

    // 5. Vacuums & Vehicles
    if (room.vacuum || (room.vehicles && room.vehicles.length)) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = room.vehicles ? 'Vehicles & Charging' : 'Cleaning';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      if (room.vacuum && this._getState(room.vacuum.id)) {
        grid.appendChild(this._buildVacuumCard(room.vacuum));
      }
      for (const v of room.vehicles || []) {
        grid.appendChild(this._buildVehicleCard(v));
      }
      frag.appendChild(grid);
    }

    // 6. Cameras
    const visCams = (room.cameras || []).filter((c) => this._getState(c.id));
    if (visCams.length > 0) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Cameras';
      frag.appendChild(lbl);

      const grid = document.createElement('div');
      grid.className = 'devices-grid';
      for (const c of visCams) {
        grid.appendChild(this._buildCameraCard(c));
      }
      frag.appendChild(grid);
    }

    return frag;
  }

  // === Device Card Builders ===

  _buildLightCard(l) {
    const rawState = this._getEffectiveState(l.id);
    const offline = rawState === 'unavailable' || rawState === 'unknown';
    const isOn = rawState === 'on';
    const dim = !offline && this._isDimmable(l.id);
    const hasColor = !offline && l.color && this._supportsColor(l.id);
    const bri = this._getEffectiveBrightnessPct(l.id);

    const card = document.createElement('div');
    card.className = `dev-card ${isOn ? (l.isFan ? 'cool-on' : 'lit') : ''}`;
    card.innerHTML = `
      <div class="dev-top" ${offline ? 'style="cursor:default;opacity:0.68;"' : ''}>
        <div class="dev-info">
          <div class="dev-icon">${l.icon}</div>
          <div style="min-width:0;">
            <div class="dev-name">${l.name}</div>
            <div class="dev-state">${offline ? 'Offline' : (isOn ? (dim ? `On · ${bri}%` : 'On') : 'Off')}</div>
          </div>
        </div>
        <button class="pill-toggle ${isOn ? (l.isFan ? 'cool' : 'on') : ''}" ${offline ? 'disabled style="opacity:0.55;cursor:default;"' : ''}>${offline ? 'OFFLINE' : (isOn ? 'ON' : 'OFF')}</button>
      </div>
      ${dim ? `
        <div class="slider-row">
          <input type="range" min="0" max="100" value="${bri}" class="ov-slider ${l.isFan ? 'cool' : ''}" />
          <span class="slider-val">${bri}%</span>
        </div>
      ` : ''}
      ${hasColor && isOn ? `
        <div class="swatch-row">
          ${window.HubControls ? window.HubControls.renderColorSwatchesHtml('color-dot') : ''}
        </div>
      ` : ''}
    `;

    card.querySelector('.dev-top').addEventListener('click', () => this._toggleLight(l.id));
    const sl = card.querySelector('.ov-slider');
    const sv = card.querySelector('.slider-val');
    if (sl) {
      this._bindSliderDragGuards(sl);
      sl.addEventListener('input', (e) => {
        sv.textContent = `${e.target.value}%`;
        this._setLightBrightness(l.id, e.target.value, 140);
      });
      sl.addEventListener('change', (e) => {
        this._isDraggingSlider = false;
        this._setLightBrightness(l.id, e.target.value, 0);
        this._lastSig = '';
        this._updateUI();
      });
    }
    card.querySelectorAll('.color-dot').forEach((dot) => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const rgb = dot.getAttribute('data-rgb').split(',').map(Number);
        this._setLightColor(l.id, rgb);
      });
    });
    return card;
  }

  _buildClimateCard(entityId, title, humSensor) {
    const cur = this._getEffectiveClimate(entityId);
    const a = cur.a;
    const mode = cur.mode;
    const offline = mode === 'unavailable' || mode === 'unknown';
    const curT = a.current_temperature != null ? `${Math.round(a.current_temperature)}°F` : '--';
    let tgtT = '--';
    if (mode === 'off') {
      tgtT = 'Off';
    } else if (mode === 'heat_cool') {
      if (cur.low != null && cur.high != null) tgtT = `${Math.round(cur.low)}°–${Math.round(cur.high)}°`;
      else if (cur.temp != null) tgtT = `${Math.round(cur.temp)}°`;
    } else if (cur.temp != null) {
      tgtT = `${Math.round(cur.temp)}°`;
    }
    const humSt = humSensor ? this._getState(humSensor) : null;
    const humTxt = humSt && !Number.isNaN(Number(humSt.state)) ? ` · ${Math.round(Number(humSt.state))}% RH` : '';
    const action = a.hvac_action ? ` (${a.hvac_action})` : '';
    const ecoTxt = cur.preset === 'eco' ? ' · Eco' : '';
    const modes = Array.isArray(a.hvac_modes) ? a.hvac_modes : ['heat', 'cool', 'off'];
    const stepDisabled = offline || mode === 'off';

    const card = document.createElement('div');
    card.className = `dev-card ${mode === 'heat' ? 'lit' : (mode === 'cool' ? 'cool-on' : (mode === 'heat_cool' ? 'ok-on' : ''))}`;
    card.innerHTML = `
      <div class="dev-top" style="cursor:default;">
        <div class="dev-info">
          <div class="dev-icon">🌡️</div>
          <div>
            <div class="dev-name">${title}</div>
            <div class="dev-state">${offline ? 'Offline' : `Now ${curT}${humTxt}${action}${ecoTxt}`}</div>
          </div>
        </div>
        <div class="temp-stepper">
          <button type="button" class="step-btn" data-d="-1" ${stepDisabled ? 'style="opacity:0.45;"' : ''} aria-label="Decrease temperature">−</button>
          <span class="setpoint-val" style="${mode === 'heat_cool' ? 'font-size:14.5px;min-width:60px;' : ''}">${tgtT}</span>
          <button type="button" class="step-btn" data-d="1" ${stepDisabled ? 'style="opacity:0.45;"' : ''} aria-label="Increase temperature">+</button>
        </div>
      </div>
      <div class="mode-pills">
        ${modes.map((m) => `<button type="button" class="mode-pill ${mode === m ? `active-${m === 'heat_cool' ? 'auto' : m}` : ''}" data-mode="${m}" ${offline ? 'disabled style="opacity:0.5;"' : ''}>${m.replace('_', '/')}</button>`).join('')}
      </div>
    `;

    card.querySelectorAll('.step-btn').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this._adjustClimateTemp(entityId, Number(b.getAttribute('data-d')));
      });
    });
    card.querySelectorAll('.mode-pill').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this._setClimateMode(entityId, b.getAttribute('data-mode'));
      });
    });
    return card;
  }

  _buildHumidifierCard(h) {
    const st = this._getState(h.id);
    const effState = this._getEffectiveState(h.id);
    const offline = effState === 'unavailable' || effState === 'unknown';
    const isOn = effState === 'on';
    const opt = this._optimistic[h.id];
    const minH = (st && st.attributes && typeof st.attributes.min_humidity === 'number') ? st.attributes.min_humidity : 30;
    const maxH = (st && st.attributes && typeof st.attributes.max_humidity === 'number') ? st.attributes.max_humidity : 80;
    const target = (opt && Date.now() < opt.expires && typeof opt.humidity === 'number')
      ? opt.humidity
      : ((st && st.attributes && typeof st.attributes.humidity === 'number') ? st.attributes.humidity : 45);
    const humSt = h.humSensor ? this._getState(h.humSensor) : null;
    const curHum = humSt && !Number.isNaN(Number(humSt.state)) ? `${Math.round(Number(humSt.state))}% RH` : '--';
    const lowW = !offline && h.lowWater && this._getEffectiveState(h.lowWater) === 'on';

    const card = document.createElement('div');
    card.className = `dev-card ${lowW ? 'warn-on' : (isOn ? 'cool-on' : '')}`;
    card.innerHTML = `
      <div class="dev-top" ${offline ? 'style="cursor:default;opacity:0.68;"' : ''}>
        <div class="dev-info">
          <div class="dev-icon">💧</div>
          <div>
            <div class="dev-name">${h.name}</div>
            <div class="dev-state">${offline ? 'Offline / Unplugged' : (lowW ? '⚠️ Refill Water Tank' : `${isOn ? 'Running' : 'Off'} · Now ${curHum}`)}</div>
          </div>
        </div>
        <button type="button" class="pill-toggle ${isOn ? 'cool' : ''}" ${offline ? 'disabled style="opacity:0.55;cursor:default;"' : ''}>${offline ? 'OFFLINE' : (isOn ? 'ON' : 'OFF')}</button>
      </div>
      ${!offline ? `
        <div class="slider-row">
          <span style="font-size:11px;color:#94a3b8;font-weight:700;">Target</span>
          <input type="range" min="${minH}" max="${maxH}" value="${target}" class="ov-slider cool" />
          <span class="slider-val">${target}%</span>
        </div>
      ` : ''}
    `;
    card.querySelector('.dev-top').addEventListener('click', () => this._toggleHumidifier(h.id));
    const sl = card.querySelector('.ov-slider');
    const sv = card.querySelector('.slider-val');
    if (sl) {
      this._bindSliderDragGuards(sl);
      sl.addEventListener('input', (e) => {
        sv.textContent = `${e.target.value}%`;
        this._setHumidityTarget(h.id, e.target.value, 220);
      });
      sl.addEventListener('change', (e) => {
        this._isDraggingSlider = false;
        this._setHumidityTarget(h.id, e.target.value, 0);
        this._lastSig = '';
        this._updateUI();
      });
    }
    return card;
  }

  _buildLockCard(lk) {
    const state = this._getEffectiveState(lk.id);
    const offline = state === 'unavailable' || state === 'unknown';
    const locked = state === 'locked';
    const battSt = lk.battery ? this._getState(lk.battery) : null;
    const battTxt = battSt && !Number.isNaN(Number(battSt.state)) ? ` · 🔋 ${Math.round(Number(battSt.state))}%` : '';

    const card = document.createElement('div');
    card.className = `dev-card ${offline ? '' : (locked ? 'ok-on' : 'warn-on')}`;
    card.innerHTML = `
      <div class="dev-top" ${offline ? 'style="cursor:default;opacity:0.72;"' : ''}>
        <div class="dev-info">
          <div class="dev-icon">${offline ? '⚠️' : (locked ? '🔒' : '🔓')}</div>
          <div>
            <div class="dev-name">${lk.name}</div>
            <div class="dev-state">${offline ? 'Offline / Unavailable' : (locked ? 'Locked & Secure' : 'Unlocked')}${battTxt}</div>
          </div>
        </div>
        <button type="button" class="pill-toggle ${offline ? '' : (locked ? 'ok' : 'danger')}" ${offline ? 'disabled style="opacity:0.55;cursor:default;"' : ''}>${offline ? 'Offline' : (locked ? 'Unlock' : 'Lock')}</button>
      </div>
    `;
    card.querySelector('.dev-top').addEventListener('click', () => this._toggleLock(lk.id));
    return card;
  }

  _buildPowerwallCard(pw) {
    const batSt = this._getState(pw.battery);
    const solarSt = this._getState(pw.solar);
    const pwrSt = this._getState(pw.power);
    const swState = this._getEffectiveState(pw.stormWatch);
    const swOffline = swState === 'unavailable' || swState === 'unknown';
    const swOn = swState === 'on';

    const batNum = batSt && !Number.isNaN(Number(batSt.state)) ? Math.max(0, Math.min(100, Math.round(Number(batSt.state)))) : null;
    const solarVal = solarSt && !Number.isNaN(Number(solarSt.state)) ? `${Number(solarSt.state).toFixed(1)} kW` : null;
    const pwrVal = pwrSt && !Number.isNaN(Number(pwrSt.state)) ? `${Number(pwrSt.state).toFixed(1)} kW` : null;

    const batColor = batNum === null ? '#10b981' : (batNum <= 20 ? '#ef4444' : (batNum <= 45 ? '#f59e0b' : '#10b981'));
    const statusParts = [];
    if (batNum !== null) statusParts.push(`Battery: ${batNum}%`);
    if (solarVal !== null) statusParts.push(`Solar: ${solarVal}`);
    else if (pwrVal !== null) statusParts.push(`Power: ${pwrVal}`);
    statusParts.push(`Storm Watch ${swOffline ? 'Offline' : (swOn ? 'On' : 'Off')}`);

    const card = document.createElement('div');
    card.className = `dev-card ok-on`;
    card.innerHTML = `
      <div class="dev-top" style="cursor:default;">
        <div class="dev-info">
          <div class="dev-icon">🔋</div>
          <div style="min-width:0;flex:1;">
            <div class="dev-name">Tesla Powerwall${batNum !== null ? ` · <span style="color:${batColor};">${batNum}%</span>` : ''}</div>
            <div class="dev-state">${statusParts.join(' · ')}</div>
            ${batNum !== null ? `<div style="margin-top:6px;height:5px;width:100%;max-width:210px;border-radius:999px;background:rgba(148,163,184,0.22);overflow:hidden;"><div style="height:100%;width:${batNum}%;background:${batColor};border-radius:999px;"></div></div>` : ''}
          </div>
        </div>
        <button type="button" class="pill-toggle ${swOn ? 'cool' : ''}" id="pwStormBtn" ${swOffline ? 'disabled style="opacity:0.55;cursor:default;"' : ''}>⛈️ ${swOffline ? 'N/A' : (swOn ? 'ON' : 'OFF')}</button>
      </div>
    `;
    card.querySelector('#pwStormBtn').addEventListener('click', () => this._toggleSwitch(pw.stormWatch));
    return card;
  }

  _buildMediaCard(m) {
    const st = this._getState(m.id);
    const s = this._getEffectiveState(m.id);
    const offline = s === 'unavailable' || s === 'unknown';
    const canWakeWol = Boolean(m.wolMac);
    const isActive = ['playing', 'paused', 'on', 'buffering', 'idle'].includes(s) && !(m.kind === 'roku' && s === 'off');
    const title = st && st.attributes && st.attributes.media_title
      ? st.attributes.media_title
      : (offline ? (canWakeWol ? 'Off (Wake-on-LAN)' : 'Offline') : (s === 'off' ? 'Off' : s));
    const opt = this._optimistic[m.id];
    const vol = (opt && Date.now() < opt.expires && typeof opt.volume === 'number')
      ? opt.volume
      : (st && st.attributes && typeof st.attributes.volume_level === 'number'
        ? Math.round(st.attributes.volume_level * 100)
        : null);

    const card = document.createElement('div');
    card.className = `dev-card ${isActive ? 'cool-on' : ''}`;
    card.innerHTML = `
      <div class="dev-top" style="cursor:default;">
        <div class="dev-info">
          <div class="dev-icon">${m.icon}</div>
          <div style="min-width:0;">
            <div class="dev-name">${m.name}</div>
            <div class="dev-state">${this._escHtml(title)}</div>
          </div>
        </div>
        <button type="button" class="pill-toggle ${isActive ? 'cool' : ''}" data-ma="${isActive ? 'turn_off' : 'turn_on'}" ${offline && !canWakeWol ? 'disabled style="opacity:0.55;cursor:default;"' : ''}>${isActive ? '⏻ Off' : '⏻ On'}</button>
      </div>
      <div class="media-btns">
        ${!offline ? `<button type="button" class="mini-action-btn" data-ma="media_play_pause">${s === 'playing' ? '⏸ Pause' : '▶ Play'}</button>` : ''}
        <button type="button" class="mini-action-btn" data-nav="${m.kind === 'speaker' ? '/dashboard-music' : '/dashboard-roku'}">Open ${m.kind === 'speaker' ? 'Music' : 'Remote'} →</button>
      </div>
      ${vol !== null && !offline ? `
        <div class="slider-row">
          <span style="font-size:12px;">🔊</span>
          <input type="range" min="0" max="100" value="${vol}" class="ov-slider cool" />
          <span class="slider-val">${vol}%</span>
        </div>
      ` : ''}
    `;

    card.querySelectorAll('[data-ma]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        void this._mediaAction(m, b.getAttribute('data-ma'));
      });
    });
    const navBtn = card.querySelector('[data-nav]');
    if (navBtn) navBtn.addEventListener('click', (e) => { e.stopPropagation(); this._navigate(navBtn.getAttribute('data-nav')); });
    const sl = card.querySelector('.ov-slider');
    const sv = card.querySelector('.slider-val');
    if (sl) {
      this._bindSliderDragGuards(sl);
      sl.addEventListener('input', (e) => {
        sv.textContent = `${e.target.value}%`;
        this._mediaVolume(m.id, e.target.value, 140);
      });
      sl.addEventListener('change', (e) => {
        this._isDraggingSlider = false;
        this._mediaVolume(m.id, e.target.value, 0);
        this._lastSig = '';
        this._updateUI();
      });
    }
    return card;
  }

  // Shared appliance cards delegate to window.HubAppliances and lazy-load hub-appliances.js if not yet registered.
  _buildFaucetCard(fc) {
    if (window.HubAppliances && typeof window.HubAppliances.createFaucetCard === 'function') {
      return window.HubAppliances.createFaucetCard(this._hass, fc);
    }
    const placeholder = document.createElement('div');
    placeholder.className = 'dev-card';
    placeholder.textContent = `Loading ${fc.name || 'Kitchen Faucet'}…`;
    if (!document.getElementById('hub-appliances-lazy')) {
      const s = document.createElement('script');
      s.id = 'hub-appliances-lazy';
      s.src = '/local/hub/core/hub-appliances.js?v=1';
      s.onload = () => { this._lastSig = ''; this._updateUI(); };
      (document.head || document.documentElement).appendChild(s);
    }
    return placeholder;
  }

  _buildDishwasherCard(dw) {
    if (window.HubAppliances && typeof window.HubAppliances.createDishwasherCard === 'function') {
      return window.HubAppliances.createDishwasherCard(this._hass, dw);
    }
    const placeholder = document.createElement('div');
    placeholder.className = 'dev-card';
    placeholder.textContent = `Loading ${dw.name || 'Samsung Dishwasher'}…`;
    if (!document.getElementById('hub-appliances-lazy')) {
      const s = document.createElement('script');
      s.id = 'hub-appliances-lazy';
      s.src = '/local/hub/core/hub-appliances.js?v=3';
      s.onload = () => { this._lastSig = ''; this._updateUI(); };
      (document.head || document.documentElement).appendChild(s);
    }
    return placeholder;
  }

  _buildDehumidifierCard(dh) {
    if (window.HubAppliances && typeof window.HubAppliances.createDehumidifierCard === 'function') {
      return window.HubAppliances.createDehumidifierCard(this._hass, dh);
    }
    const placeholder = document.createElement('div');
    placeholder.className = 'dev-card';
    placeholder.textContent = `Loading ${dh.name || 'Basement Dehumidifier'}…`;
    if (!document.getElementById('hub-appliances-lazy')) {
      const s = document.createElement('script');
      s.id = 'hub-appliances-lazy';
      s.src = '/local/hub/core/hub-appliances.js?v=4';
      s.onload = () => { this._lastSig = ''; this._updateUI(); };
      (document.head || document.documentElement).appendChild(s);
    }
    return placeholder;
  }

  _buildAirPurifierCard(ap) {
    if (window.HubAppliances && typeof window.HubAppliances.createAirPurifierCard === 'function') {
      return window.HubAppliances.createAirPurifierCard(this._hass, ap);
    }
    const placeholder = document.createElement('div');
    placeholder.className = 'dev-card';
    placeholder.textContent = `Loading ${ap.name || 'Air Purifier'}…`;
    if (!document.getElementById('hub-appliances-lazy')) {
      const s = document.createElement('script');
      s.id = 'hub-appliances-lazy';
      s.src = '/local/hub/core/hub-appliances.js?v=5';
      s.onload = () => { this._lastSig = ''; this._updateUI(); };
      (document.head || document.documentElement).appendChild(s);
    }
    return placeholder;
  }

  _buildSmokeDetectorCard(sd) {
    if (window.HubAppliances && typeof window.HubAppliances.createSmokeDetectorCard === 'function') {
      return window.HubAppliances.createSmokeDetectorCard(this._hass, sd);
    }
    const placeholder = document.createElement('div');
    placeholder.className = 'dev-card';
    placeholder.textContent = `Loading ${sd.name || 'Smoke & CO Detector'}…`;
    if (!document.getElementById('hub-appliances-lazy')) {
      const s = document.createElement('script');
      s.id = 'hub-appliances-lazy';
      s.src = '/local/hub/core/hub-appliances.js?v=5';
      s.onload = () => { this._lastSig = ''; this._updateUI(); };
      (document.head || document.documentElement).appendChild(s);
    }
    return placeholder;
  }

  _buildVacuumCard(v) {
    const s = this._getEffectiveState(v.id);
    const active = s === 'cleaning' || s === 'returning';
    const batSt = v.battery ? this._getState(v.battery) : null;
    const batTxt = batSt && !Number.isNaN(Number(batSt.state)) ? ` · 🔋 ${Math.round(Number(batSt.state))}%` : '';

    const card = document.createElement('div');
    card.className = `dev-card ${active ? 'cool-on' : ''}`;
    card.innerHTML = `
      <div class="dev-top" style="cursor:default;">
        <div class="dev-info">
          <div class="dev-icon">🤖</div>
          <div>
            <div class="dev-name">${v.name}</div>
            <div class="dev-state" style="text-transform:capitalize;">${s}${batTxt}</div>
          </div>
        </div>
        <button type="button" class="mini-action-btn" data-nav="/dashboard-cleaning">Cleaning Hub →</button>
      </div>
      <div class="media-btns">
        <button type="button" class="mini-action-btn amber" data-vac="start">▶ Clean</button>
        <button type="button" class="mini-action-btn" data-vac="pause">⏸ Pause</button>
        <button type="button" class="mini-action-btn" data-vac="return_to_base">🏠 Dock</button>
      </div>
    `;
    card.querySelectorAll('[data-vac]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this._vacuumAction(v, b.getAttribute('data-vac'));
      });
    });
    card.querySelector('[data-nav]').addEventListener('click', (e) => { e.stopPropagation(); this._navigate('/dashboard-cleaning'); });
    return card;
  }

  _buildVehicleCard(v) {
    const bat = this._getState(v.battery);
    const rng = this._getState(v.range);
    const lockState = this._getEffectiveState(v.lock);
    const locked = lockState === 'locked';
    const climState = this._getEffectiveState(v.climate);
    const climOn = climState !== 'off' && climState !== 'unavailable' && climState !== 'unknown';
    const fbBat = this._teslaFallback && v.id ? this._teslaFallback[v.id] : null;
    const fbRng = this._teslaFallback && v.id ? this._teslaFallback[`${v.id}Range`] : null;
    const liveBat = bat && !Number.isNaN(Number(bat.state)) ? Math.round(Number(bat.state)) : fbBat;
    const liveRng = rng && !Number.isNaN(Number(rng.state)) ? Math.round(Number(rng.state)) : fbRng;
    const batTxt = liveBat != null ? `${liveBat}%` : '--';
    const rngTxt = liveRng != null ? ` · ${liveRng} mi` : '';
    const lockBusy = Boolean(this._vehBusy[`${v.id}:lock`] || this._vehBusy[`${v.id}:unlock`]);
    const climBusy = Boolean(this._vehBusy[`${v.id}:climate_on`] || this._vehBusy[`${v.id}:climate_off`]);

    const card = document.createElement('div');
    card.className = `dev-card ${climOn ? 'cool-on' : 'ok-on'}`;
    card.innerHTML = `
      <div class="dev-top" style="cursor:default;">
        <div class="dev-info">
          <div class="dev-icon">⚡</div>
          <div>
            <div class="dev-name">${v.name}</div>
            <div class="dev-state">🔋 ${batTxt}${rngTxt} · ${locked ? '🔒 Locked' : '🔓 Unlocked'}</div>
          </div>
        </div>
        <button type="button" class="mini-action-btn" data-nav="/dashboard-vehicles">Vehicles →</button>
      </div>
      <div class="media-btns">
        <button type="button" class="mini-action-btn" id="vehLockBtn" ${lockBusy ? 'disabled' : ''}>${lockBusy ? '⏳ Working…' : (locked ? '🔓 Unlock' : '🔒 Lock')}</button>
        <button type="button" class="mini-action-btn ${climOn ? 'amber' : ''}" id="vehClimBtn" ${climBusy ? 'disabled' : ''}>${climBusy ? '⏳ Working…' : `❄️ Climate ${climOn ? 'On' : 'Off'}`}</button>
      </div>
    `;
    card.querySelector('[data-nav]').addEventListener('click', (e) => { e.stopPropagation(); this._navigate('/dashboard-vehicles'); });
    card.querySelector('#vehLockBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      void this._vehicleControl(v, locked ? 'unlock' : 'lock', locked ? 'Unlock' : 'Lock');
    });
    card.querySelector('#vehClimBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      void this._vehicleControl(v, climOn ? 'climate_off' : 'climate_on', climOn ? 'Climate Off' : 'Climate On');
    });
    return card;
  }

  _buildCameraCard(c) {
    const st = this._getState(c.id);
    const pic = st && st.attributes && st.attributes.entity_picture ? st.attributes.entity_picture : '';
    const card = document.createElement('div');
    card.className = 'cam-card';
    card.innerHTML = `
      ${pic ? `<img src="${pic}" alt="${c.name}" loading="lazy" />` : `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#64748b;font-weight:700;">📷 ${c.name}</div>`}
      <div class="cam-overlay">
        <span>📷 ${c.name}</span>
        <span style="font-size:11px;opacity:.8;">Tap to Expand</span>
      </div>
    `;
    card.addEventListener('click', () => this._openCameraModal(c));
    return card;
  }

  // === Modals (Camera, Guest Wi-Fi, Climate & Weather) ===

  // Reuses a single <hub-camera-view> WebRTC element inside the portal to avoid restarting the stream on hass ticks.
  _renderCameraModal() {
    if (!window.HubModal) return;
    if (!this._cameraModal) {
      if (this._camViewEl && typeof this._camViewEl.teardown === 'function') {
        this._camViewEl.teardown();
      }
      this._camViewEl = null;
      window.HubModal.closePortal('ov-cam', true);
      return;
    }
    const meta = (window.HubCamera && typeof window.HubCamera.getMeta === 'function')
      ? window.HubCamera.getMeta(this._cameraModal.id, this._hass)
      : this._cameraModal;
    const portal = window.HubModal.getPortal('ov-cam', {
      title: `📷 ${meta.name || this._cameraModal.name}`,
      maxWidth: '760px',
      flush: true,
      extraCss: this._getModalExtraCss(),
      onClose: () => {
        this._cameraModal = null;
        if (this._camViewEl && typeof this._camViewEl.teardown === 'function') {
          this._camViewEl.teardown();
        }
        this._camViewEl = null;
      },
    });
    portal.open();

    if (customElements.get('hub-camera-view')) {
      if (!this._camViewEl || this._camViewEl.parentNode !== portal.bodyEl) {
        portal.bodyEl.innerHTML = '';
        this._camViewEl = document.createElement('hub-camera-view');
        this._camViewEl.style.setProperty('--hcv-object-fit', 'contain');
        this._camViewEl.style.maxHeight = '70vh';
        portal.bodyEl.appendChild(this._camViewEl);
      }
      this._camViewEl.controls = true;
      this._camViewEl.muted = true;
      this._camViewEl.mode = 'live';
      this._camViewEl.entityId = this._cameraModal.id;
      this._camViewEl.hass = this._hass;
    } else {
      const st = this._getState(this._cameraModal.id);
      const src = (st && st.attributes && st.attributes.entity_picture)
        ? `${st.attributes.entity_picture}&_ts=${Date.now()}`
        : '';
      let img = portal.bodyEl.querySelector('#camModalImg');
      if (!img) {
        portal.bodyEl.innerHTML = `<img id="camModalImg" alt="Camera feed" style="width:100%;display:block;max-height:70vh;object-fit:contain;background:#020617;" />`;
        img = portal.bodyEl.querySelector('#camModalImg');
      }
      if (img && src) img.src = src;
    }
  }

  _fmtGuestRem(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${Math.max(1, m)}m`;
  }

  _openGuestModal() {
    if (window.HubGuestWifi) {
      window.HubGuestWifi.openModal({
        onChange: (gw) => {
          this._guestWifi = gw;
          this._renderHero();
        },
      });
    }
  }

  _closeGuestModal() {
    if (window.HubGuestWifi) window.HubGuestWifi.closeModal();
  }

  async _fetchGuestWifi(cmd = 'status', extraQuery = '') {
    if (window.HubGuestWifi) {
      this._guestWifi = await window.HubGuestWifi.fetch(cmd, extraQuery);
      this._renderHero();
    }
  }

  // Invokes the whole-house HA all_tvs_off script with optimistic off state across active TVs.
  async _turnOffAllTvs(activeTvIds = []) {
    if (!this._hass) return;
    if (!activeTvIds.length) {
      this._showToast('📺 All TVs are already off');
      return;
    }
    activeTvIds.forEach((id) => {
      this._optimistic[id] = { state: 'off', expires: Date.now() + 6000 };
    });
    this._lastSig = '';
    this._updateUI();
    const ok = await this._callServiceSafe('script', 'all_tvs_off', {}, { label: 'All TVs Off' });
    if (ok) {
      this._showToast(`📺 Turned off ${activeTvIds.length} active TV${activeTvIds.length === 1 ? '' : 's'}`);
    }
  }

  _openClimateModal() {
    this._climateModalOpen = true;
    this._lastClimateModalSig = '';
    this._renderClimateModal();
  }

  _closeClimateModal() {
    this._climateModalOpen = false;
    this._lastClimateModalSig = '';
    if (window.HubModal) window.HubModal.closePortal('ov-climate', true);
    this._renderClimateModal();
  }

  _computeClimateModalSig() {
    const ids = ['climate.kitchen', 'sensor.kitchen_humidity', 'climate.upstairs_hallway', 'sensor.upstairs_hallway_humidity'];
    return ids.map((id) => {
      const st = this._getState(id);
      const a = (st && st.attributes) || {};
      const opt = this._optimistic && this._optimistic[id];
      const optStr = opt && Date.now() < opt.expires
        ? `${opt.state || ''}:${opt.temperature ?? ''}:${opt.target_temp_low ?? ''}:${opt.target_temp_high ?? ''}`
        : '';
      return `${id}=${st ? st.state : ''}|${a.current_temperature ?? ''}|${a.temperature ?? ''}|${a.target_temp_low ?? ''}|${a.target_temp_high ?? ''}|${a.hvac_action ?? ''}|${optStr}`;
    }).join(';');
  }

  // Re-renders the dual-zone thermostat modal only when its climate signature changes, preserving scroll position.
  _renderClimateModal() {
    if (!window.HubModal) return;
    if (!this._climateModalOpen) {
      this._lastClimateModalSig = '';
      window.HubModal.closePortal('ov-climate', true);
      return;
    }
    const portal = window.HubModal.getPortal('ov-climate', {
      title: '🌡️ Whole-Home Thermostats',
      maxWidth: '520px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => {
        this._climateModalOpen = false;
        this._lastClimateModalSig = '';
      },
    });
    const sig = this._computeClimateModalSig();
    if (portal.isOpen && this._lastClimateModalSig === sig && portal.bodyEl.childElementCount > 0) {
      return;
    }
    portal.open();
    this._lastClimateModalSig = sig;
    const body = portal.bodyEl;
    const prevScroll = body.scrollTop || 0;
    body.innerHTML = '';
    const stack = document.createElement('div');
    stack.style.display = 'flex';
    stack.style.flexDirection = 'column';
    stack.style.gap = '12px';
    if (this._getState('climate.kitchen')) {
      stack.appendChild(this._buildClimateCard('climate.kitchen', '1st Floor · Kitchen', 'sensor.kitchen_humidity'));
    }
    if (this._getState('climate.upstairs_hallway')) {
      stack.appendChild(this._buildClimateCard('climate.upstairs_hallway', '2nd Floor · Upstairs', 'sensor.upstairs_hallway_humidity'));
    }
    body.appendChild(stack);
    if (prevScroll > 0) body.scrollTop = prevScroll;
  }

  _openWeatherModal() {
    this._weatherModalOpen = true;
    this._renderWeatherModal();
    if (this._weatherViewEl && typeof this._weatherViewEl.refresh === 'function') {
      this._weatherViewEl.refresh(false);
    }
  }

  _closeWeatherModal() {
    this._weatherModalOpen = false;
    if (window.HubModal) window.HubModal.closePortal('ov-weather', true);
    this._renderWeatherModal();
  }

  // Mounts and reuses <hub-weather mode="modal"> inside the weather portal, with a static fallback if unloaded.
  _renderWeatherModal() {
    if (!window.HubModal) return;
    if (!this._weatherModalOpen) {
      window.HubModal.closePortal('ov-weather', true);
      return;
    }
    const portal = window.HubModal.getPortal('ov-weather', {
      title: '🌤️ Weather · Today & 7-Day Forecast',
      maxWidth: '540px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => { this._weatherModalOpen = false; },
    });
    portal.open();
    const body = portal.bodyEl;

    if (customElements.get('hub-weather')) {
      if (!this._weatherViewEl || this._weatherViewEl.parentNode !== body) {
        body.innerHTML = '';
        this._weatherViewEl = document.createElement('hub-weather');
        this._weatherViewEl.setAttribute('mode', 'modal');
        this._weatherViewEl.setAttribute('hourly-source', '24h');
        this._weatherViewEl.setAttribute('show-hourly', '');
        this._weatherViewEl.setAttribute('show-daily', '');
        body.appendChild(this._weatherViewEl);
      }
      this._weatherViewEl.hass = this._hass;
      return;
    }

    const wx = this._getState('weather.forecast_home');
    const a = (wx && wx.attributes) || {};
    const curTemp = typeof a.temperature === 'number' ? `${Math.round(a.temperature)}°F` : '--';
    const condTxt = wx ? this._formatWeatherCond(wx.state) : '';
    body.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;padding:12px;">
        <span style="font-size:36px;">${wx ? this._weatherIcon(wx.state) : '🌤️'}</span>
        <div>
          <div style="font-size:26px;font-weight:900;color:#fff;">${curTemp}</div>
          <div style="font-size:13px;font-weight:700;color:#bae6fd;">${this._escHtml(condTxt)}</div>
        </div>
      </div>
    `;
  }
}

// === Custom Element Registration & Hot-Upgrade Hook ===

const OVERVIEW_VER = 42;
window.HubCore.registerCard(
  'unified-home-overview',
  UnifiedHomeOverview,
  OVERVIEW_VER,
  {
    name: 'Unified Home Overview (Floors & Rooms)',
    description: 'Floor-first & room-tabbed smart home control center for Home Assistant.',
  },
  (el, ver) => {
    if ((el._overviewVersion || 0) < ver) {
      el._overviewVersion = ver;
      el._ensureRuntimeState();
      el._initCalendarState();
      el._initShoppingState();
      el._initModel();
      el._renderSkeleton();
      el._lastSig = '';
      el._ensureCalendarTimer();
      el._ensureShoppingTimer();
      if (el._hass) {
        el._updateUI();
        el._fetchCalendarEvents(true);
        el._fetchShoppingStatus(true);
      }
    }
  }
);
