/**
 * Home Hub — Shared Smart Appliances & Fixtures Controls (hub-appliances.js) v7
 *
 * Load order: Global core `extra_module` loaded after `hub-core.js` and `hub-api.js`
 * (uses `HubCore.esc`, `HubCore.toast`, `HubCore.defineOrUpgrade`, and `HubApi.get` with
 * inline fallbacks) and before Lovelace dashboards.
 *
 * Single source of truth for Moen Smart Kitchen Faucet, Samsung SmartThings Dishwasher,
 * Midea Basement Dehumidifier, Coway Air Purifier, and First Alert Smoke/CO Detector controls —
 * reused identically across Home Overview, 3D House Map, and any future card.
 *
 * Exports:
 *   - Custom Elements: <hub-faucet-card>, <hub-dishwasher-card>, <hub-dehumidifier-card>, <hub-air-purifier-card>, <hub-smoke-detector-card>
 *   - window.HubAppliances:
 *       VERSION, DEFAULT_FAUCET, DEFAULT_DISHWASHER, DEFAULT_DEHUMIDIFIER, DEFAULT_AIR_PURIFIER,
 *       createFaucetCard(hass, config), createDishwasherCard(hass, config),
 *       createDehumidifierCard(hass, config), createAirPurifierCard(hass, config),
 *       createSmokeDetectorCard(hass, config), sendMoenCommand(cmd, params, label)
 */
(() => {
  const HUB_APPLIANCES_VER = 7;
  if (window.HubAppliances && window.HubAppliances.VERSION >= HUB_APPLIANCES_VER) {
    return;
  }

  // === Default Entity Maps ===

  const DEFAULT_FAUCET = {
    id: 'sensor.kitchen_faucet',
    name: 'Moen Kitchen Faucet',
  };

  const DEFAULT_DISHWASHER = {
    name: 'Samsung Dishwasher',
    power: 'binary_sensor.kitchen_dishwasher_power',
    machineState: 'sensor.kitchen_dishwasher_machine_state',
    jobState: 'sensor.kitchen_dishwasher_job_state',
    completionTime: 'sensor.kitchen_dishwasher_completion_time',
    remoteControl: 'binary_sensor.kitchen_dishwasher_remote_control',
    cycle: 'select.kitchen_dishwasher_cycle',
    powerW: 'sensor.kitchen_dishwasher_power',
    startBtn: 'button.kitchen_dishwasher_start',
    pauseBtn: 'button.kitchen_dishwasher_pause',
    resumeBtn: 'button.kitchen_dishwasher_resume',
    cancelBtn: 'button.kitchen_dishwasher_cancel',
    cancelDrainBtn: 'button.kitchen_dishwasher_cancel_and_drain',
    sanitize: 'switch.kitchen_dishwasher_sanitize',
    highTemp: 'switch.kitchen_dishwasher_high_temp_wash',
    speedBooster: 'switch.kitchen_dishwasher_speed_booster',
  };

  const DEFAULT_DEHUMIDIFIER = {
    id: 'humidifier.basement_basement_dehumidifier',
    name: 'Basement Dehumidifier',
    humSensor: 'sensor.basement_basement_dehumidifier_humidity',
    tempSensor: 'sensor.basement_basement_dehumidifier_temperature',
    tankFull: 'binary_sensor.basement_basement_dehumidifier_tank_full',
    tankLevel: 'sensor.basement_basement_dehumidifier_tank_level',
    filterCleaning: 'binary_sensor.basement_basement_dehumidifier_filter_cleaning',
    fanSpeed: 'select.basement_basement_dehumidifier_fan_speed',
    waterLevelSetting: 'select.basement_basement_dehumidifier_water_level_setting',
    pumpSwitch: 'switch.basement_basement_dehumidifier_pump',
    childLock: 'switch.basement_basement_dehumidifier_child_lock',
    promptTone: 'switch.basement_basement_dehumidifier_prompt_tone',
  };

  const DEFAULT_AIR_PURIFIER = {
    id: 'fan.dining_room_downstairs_air_purifier_purifier',
    name: 'Downstairs Air Purifier',
    iaqSensor: 'sensor.dining_room_downstairs_air_purifier_indoor_air_quality',
    pm10Sensor: 'sensor.dining_room_downstairs_air_purifier_particulate_matter_10',
    preFilter: 'sensor.dining_room_downstairs_air_purifier_pre_filter',
    max2Filter: 'sensor.dining_room_downstairs_air_purifier_max2_filter',
    lightSwitch: 'switch.dining_room_downstairs_air_purifier_light',
    timerSelect: 'select.dining_room_downstairs_air_purifier_current_timer',
    timerRemaining: 'sensor.dining_room_downstairs_air_purifier_timer_remaining',
    sensitivitySelect: 'select.dining_room_downstairs_air_purifier_smart_mode_sensitivity',
    washFreqSelect: 'select.dining_room_downstairs_air_purifier_pre_filter_wash_frequency',
  };

  // === Shared Optimistic State & Transport Helpers ===

  // Cross-card state bus keeping duplicate appliance cards (e.g. Overview + 3D Map) synchronized
  // during cloud/API command latency via short-lived TTL-bounded optimistic overrides.
  const _sharedState = {
    moenBusy: false,
    moenTemp: 'coldest',
    optimistic: {}, // { [entityId]: { state, expires } }
    dwBusy: {},
    listeners: new Set(),
  };

  function _notify() {
    _sharedState.listeners.forEach((fn) => {
      try {
        fn();
      } catch (_) {}
    });
  }

  function _esc(str) {
    if (window.HubCore && typeof window.HubCore.esc === 'function') {
      return window.HubCore.esc(str);
    }
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _toast(msg, isErr = false) {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone: isErr ? 'error' : 'info', duration: 2800 });
    }
  }

  /** Return the active optimistic state if unexpired, otherwise fall back to live HA state. */
  function _getEffectiveState(hass, entityId) {
    const opt = _sharedState.optimistic[entityId];
    if (opt && Date.now() < opt.expires) {
      return opt.state;
    }
    if (opt) delete _sharedState.optimistic[entityId];
    const st = hass && hass.states ? hass.states[entityId] : null;
    return st ? st.state : null;
  }

  /**
   * Dispatch a Moen Smart Water command (`start`, `dispense`, `stop`) through the backend
   * `moen_hub` action with overlap locking, optimistic UI feedback, and a delayed status re-poll.
   */
  async function sendMoenCommand(cmd, params = {}, label = '', entityId = DEFAULT_FAUCET.id) {
    if (_sharedState.moenBusy) return false;
    _sharedState.moenBusy = true;
    if (cmd === 'start') {
      _sharedState.optimistic[entityId] = { state: 'running', expires: Date.now() + 8000 };
    } else if (cmd === 'dispense') {
      _sharedState.optimistic[entityId] = { state: 'dispensing', expires: Date.now() + 10000 };
    } else if (cmd === 'stop') {
      _sharedState.optimistic[entityId] = { state: 'idle', expires: Date.now() + 8000 };
    }
    _notify();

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
          _toast(`🚰 ${label} armed — wave hand at faucet to start`);
        } else {
          _toast(`🚰 ${label || `Faucet ${cmd}`}`);
        }
        // Trigger a delayed backend poll so live flow/temperature telemetry catches up after valve actuation
        if (cmd === 'start' || cmd === 'dispense') {
          setTimeout(() => {
            if (window.HubApi && typeof window.HubApi.get === 'function') {
              window.HubApi.get('moen_hub', { cmd: 'status' }).catch(() => {});
            } else {
              fetch(`/api/home_hub/status?action=moen_hub&cmd=status&_t=${Date.now()}`).catch(() => {});
            }
          }, 3000);
        }
        return true;
      }
      delete _sharedState.optimistic[entityId];
      _toast(`⚠️ Faucet: ${(json && json.error) || 'Command failed'}`, true);
      return false;
    } catch (_) {
      delete _sharedState.optimistic[entityId];
      _toast('⚠️ Faucet command failed', true);
      return false;
    } finally {
      _sharedState.moenBusy = false;
      _notify();
    }
  }

  // === Shared Appliance Card Styles ===

  const SHARED_CARD_CSS = `
    :host {
      display: block;
      width: 100%;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    button {
      font-family: inherit;
      touch-action: manipulation;
      -webkit-tap-highlight-color: transparent;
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
      background: linear-gradient(155deg, rgba(78, 22, 26, 0.62), rgba(18, 20, 34, 0.95));
      border-color: rgba(248, 113, 113, 0.55);
      box-shadow: 0 6px 20px rgba(239, 68, 68, 0.16);
    }
    .dev-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      cursor: default;
    }
    .dev-top.clickable {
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
    .dev-card.warn-on .dev-icon { background: rgba(248, 113, 113, 0.24); }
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
    .dev-card.warn-on .dev-state { color: #fecaca; }
    .pill-toggle {
      flex-shrink: 0;
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.07);
      color: #cbd5e1;
      font-size: 11.5px;
      font-weight: 800;
      pointer-events: none;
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
    .pill-toggle.danger {
      background: linear-gradient(135deg, #dc2626, #b91c1c);
      border-color: #fca5a5;
      color: #ffffff;
    }
    .pill-toggle.ok {
      background: linear-gradient(135deg, #059669, #047857);
      border-color: #6ee7b7;
      color: #ffffff;
    }
    .slider-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .ov-slider {
      flex: 1;
      height: 6px;
      border-radius: 999px;
      accent-color: #38bdf8;
      cursor: pointer;
    }
    .slider-val {
      min-width: 38px;
      text-align: right;
      font-size: 12px;
      font-weight: 800;
      color: #e2e8f0;
    }
    .alert-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 9px;
      border-radius: 9px;
      background: rgba(245, 158, 11, 0.18);
      border: 1px solid rgba(251, 191, 36, 0.42);
      color: #fde68a;
      font-size: 11px;
      font-weight: 800;
    }
    .alert-pill.good {
      background: rgba(16, 185, 129, 0.16);
      border-color: rgba(52, 211, 153, 0.4);
      color: #a7f3d0;
    }
    .alert-pill.bad {
      background: rgba(239, 68, 68, 0.2);
      border-color: rgba(248, 113, 113, 0.48);
      color: #fecaca;
    }
    .alert-pill.info {
      background: rgba(56, 189, 248, 0.14);
      border-color: rgba(56, 189, 248, 0.34);
      color: #bae6fd;
    }
    .mini-action-btn.cool {
      background: rgba(2, 132, 199, 0.24);
      border-color: rgba(56, 189, 248, 0.5);
      color: #e0f2fe;
    }
    .media-btns {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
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
    .mini-action-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .mini-action-btn.amber {
      background: rgba(245, 158, 11, 0.18);
      border-color: rgba(251, 191, 36, 0.42);
      color: #fde68a;
    }
    .mini-action-btn.hot {
      background: rgba(239, 68, 68, 0.16);
      border-color: rgba(248, 113, 113, 0.4);
      color: #fecaca;
    }
    .mini-action-btn.stop-active {
      background: rgba(239, 68, 68, 0.22);
      border-color: rgba(248, 113, 113, 0.5);
      color: #fecaca;
    }
    .disp-section {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding-top: 6px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
    .disp-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .disp-lbl {
      font-size: 11px;
      font-weight: 800;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .temp-pills {
      display: inline-flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .mode-pill {
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.05);
      color: #94a3b8;
      border-radius: 9px;
      padding: 3px 7px;
      font-size: 10.5px;
      font-weight: 800;
      text-transform: uppercase;
      cursor: pointer;
    }
    .mode-pill.active-heat { background: rgba(234, 88, 12, 0.3); border-color: #fb923c; color: #ffedd5; }
    .mode-pill.active-cool { background: rgba(2, 132, 199, 0.3); border-color: #38bdf8; color: #e0f2fe; }
    .mode-pill.active-auto { background: rgba(16, 185, 129, 0.28); border-color: #34d399; color: #d1fae5; }
  `;

  // ---------------------------------------------------------------------------
  // 1. <hub-faucet-card> — Canonical Moen Smart Kitchen Faucet Control
  // ---------------------------------------------------------------------------
  class HubFaucetCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = { ...DEFAULT_FAUCET };
      this._onSharedUpdate = () => this._render();
    }

    set config(cfg) {
      this._config = { ...DEFAULT_FAUCET, ...(cfg || {}) };
      this._render();
    }

    get config() {
      return this._config;
    }

    set hass(h) {
      this._hass = h;
      this._render();
    }

    connectedCallback() {
      _sharedState.listeners.add(this._onSharedUpdate);
      this._render();
    }

    disconnectedCallback() {
      _sharedState.listeners.delete(this._onSharedUpdate);
    }

    _render() {
      const fc = this._config || DEFAULT_FAUCET;
      const st = this._hass && this._hass.states ? this._hass.states[fc.id] : null;
      const a = (st && st.attributes) || {};
      const effState = String(_getEffectiveState(this._hass, fc.id) || 'idle').toLowerCase();
      const offline = st ? (effState === 'offline' || effState === 'unavailable' || a.online === false) : false;
      const isRunning = effState === 'running';
      const isDispensing = effState === 'dispensing';
      const isActive = isRunning || isDispensing;

      const bat = a.battery_pct != null && !Number.isNaN(Number(a.battery_pct)) ? `🔋 ${Math.round(Number(a.battery_pct))}%` : '';
      const gal = a.daily_usage_gal != null && !Number.isNaN(Number(a.daily_usage_gal)) ? `💧 ${Number(a.daily_usage_gal).toFixed(2)} gal today` : '';
      const liveTempNum = a.temperature_f != null && !Number.isNaN(Number(a.temperature_f)) ? Math.round(Number(a.temperature_f)) : null;
      const lastTempNum = a.last_temp_f != null && !Number.isNaN(Number(a.last_temp_f)) ? Math.round(Number(a.last_temp_f)) : null;
      const coldF = a.cold_temp_f != null && !Number.isNaN(Number(a.cold_temp_f)) ? Math.round(Number(a.cold_temp_f)) : null;
      const warmF = a.warm_temp_f != null && !Number.isNaN(Number(a.warm_temp_f)) ? Math.round(Number(a.warm_temp_f)) : null;
      const hotF = a.hot_temp_f != null && !Number.isNaN(Number(a.hot_temp_f)) ? Math.round(Number(a.hot_temp_f)) : null;
      const curTempTxt = liveTempNum != null
        ? `🌡️ Now ${liveTempNum}°F`
        : (lastTempNum != null ? `🌡️ Last ${lastTempNum}°F` : '');
      const flowTxt = isRunning && a.flow_rate ? `${a.flow_rate}% flow` : '';

      let statusLine = '';
      if (!st) {
        statusLine = 'Connecting to Moen Smart Water…';
      } else if (offline) {
        statusLine = ['Offline', bat].filter(Boolean).join(' · ');
      } else if (isDispensing) {
        statusLine = ['Dispense Armed · Wave hand to start', curTempTxt, bat].filter(Boolean).join(' · ');
      } else if (isRunning) {
        statusLine = ['Running', curTempTxt, flowTxt, bat].filter(Boolean).join(' · ');
      } else {
        statusLine = ['Idle', curTempTxt, bat, gal].filter(Boolean).join(' · ');
      }

      const badgeTxt = offline
        ? 'Offline'
        : (liveTempNum != null
          ? `${isDispensing ? 'Disp' : 'On'} · ${liveTempNum}°F`
          : (isDispensing ? 'Dispensing' : (isRunning ? 'Running' : (lastTempNum != null ? `Idle · ${lastTempNum}°F` : 'Idle'))));

      const selTemp = _sharedState.moenTemp || 'coldest';
      const coldLbl = coldF != null ? `❄️ Cold · ${coldF}°F` : '❄️ Cold';
      const warmLbl = warmF != null ? `💧 Warm · ${warmF}°F` : '💧 Warm';
      const hotLbl = hotF != null ? `🔥 Hot · ${hotF}°F` : '🔥 Hot';
      const tempOpts = [
        { id: 'coldest', lbl: coldLbl },
        { id: 'equal', lbl: warmLbl },
        { id: 'hottest', lbl: hotLbl },
      ];
      const volOpts = [
        { ml: 237, lbl: '1 Cup' },
        { ml: 473, lbl: '16 oz' },
        { ml: 946, lbl: '32 oz' },
        { ml: 1500, lbl: '1.5 L' },
      ];
      const busy = Boolean(_sharedState.moenBusy);

      this.shadowRoot.innerHTML = `
        <style>${SHARED_CARD_CSS}</style>
        <div class="dev-card ${isActive ? 'cool-on' : ''}">
          <div class="dev-top">
            <div class="dev-info">
              <div class="dev-icon">🚰</div>
              <div style="min-width:0;">
                <div class="dev-name">${_esc(a.friendly_name || fc.name)}</div>
                <div class="dev-state">${_esc(statusLine)}</div>
              </div>
            </div>
            <span class="pill-toggle ${isActive ? 'cool' : ''}">${_esc(badgeTxt)}</span>
          </div>
          <div class="media-btns">
            ${isActive ? `
              <button type="button" class="mini-action-btn stop-active" id="moenStopBtn" ${busy ? 'disabled' : ''}>${busy ? '⏳…' : '⏹ Stop Water'}</button>
            ` : `
              <button type="button" class="mini-action-btn" data-moen-start="coldest" ${busy || offline ? 'disabled' : ''}>${coldLbl}</button>
              <button type="button" class="mini-action-btn amber" data-moen-start="equal" ${busy || offline ? 'disabled' : ''}>${warmLbl}</button>
              <button type="button" class="mini-action-btn hot" data-moen-start="hottest" ${busy || offline ? 'disabled' : ''}>${hotLbl}</button>
              <button type="button" class="mini-action-btn" id="moenStopBtn" ${busy || offline ? 'disabled' : ''}>⏹ Stop</button>
            `}
          </div>
          <div class="disp-section">
            <div class="disp-hdr">
              <span class="disp-lbl">Measured Dispense</span>
              <div class="temp-pills">
                ${tempOpts.map((t) => `<button type="button" class="mode-pill ${selTemp === t.id ? (t.id === 'coldest' ? 'active-cool' : (t.id === 'hottest' ? 'active-heat' : 'active-auto')) : ''}" data-moen-temp="${t.id}">${t.lbl}</button>`).join('')}
              </div>
            </div>
            <div class="media-btns">
              ${volOpts.map((v) => `<button type="button" class="mini-action-btn" data-moen-disp="${v.ml}" data-moen-lbl="${v.lbl}" ${busy || offline ? 'disabled' : ''}>🫗 ${v.lbl}</button>`).join('')}
            </div>
          </div>
        </div>
      `;

      const stopBtn = this.shadowRoot.getElementById('moenStopBtn');
      if (stopBtn) {
        stopBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void sendMoenCommand('stop', {}, 'Kitchen Faucet stopped', fc.id);
        });
      }
      this.shadowRoot.querySelectorAll('[data-moen-start]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const t = b.getAttribute('data-moen-start');
          const lblMap = { coldest: `${coldLbl} started`, equal: `${warmLbl} started`, hottest: `${hotLbl} started` };
          void sendMoenCommand('start', { temperature: t, flow_rate: '100' }, lblMap[t] || 'Water started', fc.id);
        });
      });
      this.shadowRoot.querySelectorAll('[data-moen-temp]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          _sharedState.moenTemp = b.getAttribute('data-moen-temp') || 'coldest';
          _notify();
        });
      });
      this.shadowRoot.querySelectorAll('[data-moen-disp]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const ml = b.getAttribute('data-moen-disp');
          const vLbl = b.getAttribute('data-moen-lbl');
          const tLbl = selTemp === 'coldest' ? coldLbl : (selTemp === 'hottest' ? hotLbl : warmLbl);
          void sendMoenCommand('dispense', { volume_ml: ml, temperature: selTemp, flow_rate: '100' }, `Dispense ${vLbl} (${tLbl})`, fc.id);
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. <hub-dishwasher-card> — Canonical Samsung SmartThings Dishwasher Control
  // ---------------------------------------------------------------------------
  class HubDishwasherCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = { ...DEFAULT_DISHWASHER };
      this._onSharedUpdate = () => this._render();
    }

    set config(cfg) {
      this._config = { ...DEFAULT_DISHWASHER, ...(cfg || {}) };
      this._render();
    }

    get config() {
      return this._config;
    }

    set hass(h) {
      this._hass = h;
      this._render();
    }

    connectedCallback() {
      _sharedState.listeners.add(this._onSharedUpdate);
      this._render();
    }

    disconnectedCallback() {
      _sharedState.listeners.delete(this._onSharedUpdate);
    }

    /** Press a SmartThings button entity with a 1.2s per-entity cooldown to prevent double taps. */
    async _pressBtn(eid, label) {
      if (!this._hass || !eid || _sharedState.dwBusy[eid]) return;
      _sharedState.dwBusy[eid] = true;
      _notify();
      try {
        await this._hass.callService('button', 'press', { entity_id: eid });
        _toast(`🍽️ Dishwasher: ${label}`);
      } catch (err) {
        _toast(`⚠️ Dishwasher ${label}: ${(err && err.message) || 'Failed'}`, true);
      } finally {
        setTimeout(() => {
          delete _sharedState.dwBusy[eid];
          _notify();
        }, 1200);
      }
    }

    async _selectCycle(eid, option) {
      if (!this._hass || !eid || !option) return;
      try {
        await this._hass.callService('select', 'select_option', { entity_id: eid, option });
        _toast(`🍽️ Dishwasher cycle → ${option.replace(/_/g, ' ')}`);
      } catch (err) {
        _toast(`⚠️ Dishwasher cycle: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _toggleOpt(eid, label) {
      if (!this._hass || !eid) return;
      try {
        await this._hass.callService('switch', 'toggle', { entity_id: eid });
        _toast(`🍽️ Dishwasher: ${label}`);
      } catch (err) {
        _toast(`⚠️ Dishwasher ${label}: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    _getState(eid) {
      return this._hass && this._hass.states && eid ? this._hass.states[eid] : null;
    }

    _render() {
      const dw = this._config || DEFAULT_DISHWASHER;
      const pwrSt = this._getState(dw.power);
      const machSt = this._getState(dw.machineState);
      const jobSt = this._getState(dw.jobState);
      const compSt = this._getState(dw.completionTime);
      const remSt = this._getState(dw.remoteControl);
      const cycSt = this._getState(dw.cycle);
      const wattsSt = this._getState(dw.powerW);
      const sanSt = this._getState(dw.sanitize);
      const hiSt = this._getState(dw.highTemp);
      const spdSt = this._getState(dw.speedBooster);

      const machRaw = machSt ? String(machSt.state || '').toLowerCase() : 'unavailable';
      const jobRaw = jobSt ? String(jobSt.state || '').toLowerCase() : 'unavailable';
      const pwrRaw = pwrSt ? String(pwrSt.state || '').toLowerCase() : 'unavailable';
      const isOffline = ['unavailable', 'unknown', ''].includes(machRaw) && ['unavailable', 'unknown', ''].includes(pwrRaw);
      const isRunning = machRaw === 'run';
      const isPaused = machRaw === 'pause';
      const isPowerOn = pwrRaw === 'on' || isRunning || isPaused;
      const remoteOn = remSt && String(remSt.state || '').toLowerCase() === 'on';

      const jobLabels = {
        wash: 'Washing',
        rinse: 'Rinsing',
        dry: 'Drying',
        airwash: 'Air Wash',
        prewash: 'Pre-Wash',
        finish: 'Cycle Complete',
        complete: 'Cycle Complete',
        delaywash: 'Delay Start',
        none: '',
      };
      const niceJob = jobLabels[jobRaw] || (jobRaw && !['unavailable', 'unknown', 'none'].includes(jobRaw) ? jobRaw.replace(/_/g, ' ') : '');
      const curCycle = cycSt && cycSt.state && !['unavailable', 'unknown', 'none'].includes(String(cycSt.state).toLowerCase())
        ? String(cycSt.state)
        : '';
      const niceCycle = curCycle ? curCycle.replace(/_/g, ' ') : '';
      const cycleOpts = Array.isArray(cycSt?.attributes?.options) ? cycSt.attributes.options : [];

      let etaText = '';
      if (compSt && compSt.state && !['unavailable', 'unknown'].includes(String(compSt.state).toLowerCase())) {
        const dt = new Date(compSt.state);
        if (!Number.isNaN(dt.getTime())) {
          const diffMin = Math.round((dt.getTime() - Date.now()) / 60000);
          const timeStr = dt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
          if (diffMin > 0 && diffMin < 720) {
            const hrs = Math.floor(diffMin / 60);
            const mins = diffMin % 60;
            const remStr = hrs > 0 ? `${hrs}h ${mins}m left` : `${mins}m left`;
            etaText = `Done ${timeStr} (${remStr})`;
          } else if (isRunning) {
            etaText = `Done ${timeStr}`;
          }
        }
      }

      const wattsNum = wattsSt && !Number.isNaN(Number(wattsSt.state)) ? Math.round(Number(wattsSt.state)) : null;
      let statusLine = '';
      if (isOffline || !isPowerOn) {
        statusLine = 'Off / Idle · Wi-Fi sleeps while powered off';
      } else if (isRunning) {
        statusLine = [niceJob || 'Running', niceCycle, etaText, wattsNum && wattsNum > 3 ? `${wattsNum}W` : ''].filter(Boolean).join(' · ');
      } else if (isPaused) {
        statusLine = ['Paused', niceJob, niceCycle, etaText].filter(Boolean).join(' · ');
      } else {
        statusLine = [niceJob || 'Ready', niceCycle, remoteOn ? '📱 Smart Control Armed' : 'On'].filter(Boolean).join(' · ');
      }

      const badgeText = isRunning ? 'Running' : (isPaused ? 'Paused' : (isPowerOn ? (remoteOn ? 'Smart Ready' : 'Standby') : 'Off'));
      const cardCls = isRunning ? 'cool-on' : (isPaused ? 'lit' : '');

      this.shadowRoot.innerHTML = `
        <style>${SHARED_CARD_CSS}</style>
        <div class="dev-card ${cardCls}">
          <div class="dev-top">
            <div class="dev-info">
              <div class="dev-icon">${isRunning ? '🫧' : '🍽️'}</div>
              <div style="min-width:0;">
                <div class="dev-name">${_esc(dw.name)}</div>
                <div class="dev-state">${_esc(statusLine)}</div>
              </div>
            </div>
            <span class="pill-toggle ${isRunning ? 'cool' : (isPowerOn ? 'on' : '')}">${_esc(badgeText)}</span>
          </div>
          ${(isPowerOn && (remoteOn || isRunning || isPaused)) ? `
            <div class="media-btns">
              ${(!isRunning && !isPaused && remoteOn) ? `<button type="button" class="mini-action-btn amber" data-dw-btn="${dw.startBtn}" data-dw-lbl="Start" ${_sharedState.dwBusy[dw.startBtn] ? 'disabled' : ''}>${_sharedState.dwBusy[dw.startBtn] ? '…' : '▶ Start'}</button>` : ''}
              ${isRunning ? `<button type="button" class="mini-action-btn" data-dw-btn="${dw.pauseBtn}" data-dw-lbl="Pause" ${_sharedState.dwBusy[dw.pauseBtn] ? 'disabled' : ''}>${_sharedState.dwBusy[dw.pauseBtn] ? '…' : '⏸ Pause'}</button>` : ''}
              ${isPaused ? `<button type="button" class="mini-action-btn amber" data-dw-btn="${dw.resumeBtn}" data-dw-lbl="Resume" ${_sharedState.dwBusy[dw.resumeBtn] ? 'disabled' : ''}>${_sharedState.dwBusy[dw.resumeBtn] ? '…' : '▶ Resume'}</button>` : ''}
              ${(isRunning || isPaused) ? `<button type="button" class="mini-action-btn" data-dw-btn="${dw.cancelBtn}" data-dw-lbl="Cancel" ${_sharedState.dwBusy[dw.cancelBtn] ? 'disabled' : ''}>${_sharedState.dwBusy[dw.cancelBtn] ? '…' : '⏹ Cancel'}</button>` : ''}
            </div>
          ` : ''}
          ${(isPowerOn && remoteOn && !isRunning && cycleOpts.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Wash Cycle &amp; Options</span>
              </div>
              <div class="temp-pills">
                ${cycleOpts.map((opt) => `<button type="button" class="mode-pill ${opt === curCycle ? 'active-cool' : ''}" data-dw-cycle="${_esc(opt)}">${_esc(opt.replace(/_/g, ' '))}</button>`).join('')}
              </div>
              <div class="media-btns">
                ${dw.sanitize ? `<button type="button" class="mini-action-btn ${sanSt?.state === 'on' ? 'amber' : ''}" data-dw-sw="${dw.sanitize}" data-dw-lbl="Sanitize">🧼 Sanitize</button>` : ''}
                ${dw.highTemp ? `<button type="button" class="mini-action-btn ${hiSt?.state === 'on' ? 'amber' : ''}" data-dw-sw="${dw.highTemp}" data-dw-lbl="High Temp">🔥 High Temp</button>` : ''}
                ${dw.speedBooster ? `<button type="button" class="mini-action-btn ${spdSt?.state === 'on' ? 'amber' : ''}" data-dw-sw="${dw.speedBooster}" data-dw-lbl="Speed Boost">⚡ Speed Boost</button>` : ''}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      this.shadowRoot.querySelectorAll('[data-dw-btn]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._pressBtn(b.getAttribute('data-dw-btn'), b.getAttribute('data-dw-lbl') || 'Command');
        });
      });
      this.shadowRoot.querySelectorAll('[data-dw-cycle]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._selectCycle(dw.cycle, b.getAttribute('data-dw-cycle'));
        });
      });
      this.shadowRoot.querySelectorAll('[data-dw-sw]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._toggleOpt(b.getAttribute('data-dw-sw'), b.getAttribute('data-dw-lbl') || 'Option');
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 3. <hub-dehumidifier-card> — Canonical Midea Basement Dehumidifier Control
  // ---------------------------------------------------------------------------
  class HubDehumidifierCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = { ...DEFAULT_DEHUMIDIFIER };
      // Pause re-renders while the user drags the humidity slider so incoming hass ticks do not snap the thumb back
      this._isDragging = false;
      this._sliderTimer = null;
      this._onSharedUpdate = () => {
        if (!this._isDragging) this._render();
      };
    }

    set config(cfg) {
      this._config = { ...DEFAULT_DEHUMIDIFIER, ...(cfg || {}) };
      if (!this._isDragging) this._render();
    }

    get config() {
      return this._config;
    }

    set hass(h) {
      this._hass = h;
      if (!this._isDragging) this._render();
    }

    connectedCallback() {
      _sharedState.listeners.add(this._onSharedUpdate);
      this._render();
    }

    disconnectedCallback() {
      _sharedState.listeners.delete(this._onSharedUpdate);
      if (this._sliderTimer) {
        clearTimeout(this._sliderTimer);
        this._sliderTimer = null;
      }
    }

    _getState(eid) {
      return this._hass && this._hass.states && eid ? this._hass.states[eid] : null;
    }

    _fmtLabel(raw) {
      return String(raw || '')
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
    }

    _fmtTemp(st) {
      if (!st || st.state === 'unavailable' || st.state === 'unknown') return '';
      const v = Number(st.state);
      if (Number.isNaN(v)) return '';
      const unit = String(st.attributes?.unit_of_measurement || '').trim();
      if (unit === '°C' || unit === 'C') {
        return `${Math.round((v * 9) / 5 + 32)}°F`;
      }
      return `${Math.round(v)}${unit || '°F'}`;
    }

    async _togglePower() {
      const dh = this._config || DEFAULT_DEHUMIDIFIER;
      if (!this._hass || !dh.id) return;
      const st = this._getState(dh.id);
      if (!st || st.state === 'unavailable' || st.state === 'unknown') {
        _toast('⚠️ Dehumidifier is currently offline', true);
        return;
      }
      const isOn = String(_getEffectiveState(this._hass, dh.id) || '').toLowerCase() === 'on';
      const next = isOn ? 'off' : 'on';
      _sharedState.optimistic[dh.id] = { state: next, expires: Date.now() + 5500 };
      _notify();
      try {
        await this._hass.callService('humidifier', next === 'on' ? 'turn_on' : 'turn_off', { entity_id: dh.id });
        _toast(`🌬️ ${dh.name} turned ${next.toUpperCase()}`);
      } catch (err) {
        delete _sharedState.optimistic[dh.id];
        _notify();
        _toast(`⚠️ ${dh.name}: ${(err && err.message) || 'Command failed'}`, true);
      }
    }

    /** Apply target humidity optimistically and debounce service calls while sliding (`debounceMs = 0` commits immediately). */
    _setHumidity(pct, debounceMs = 180) {
      const dh = this._config || DEFAULT_DEHUMIDIFIER;
      if (!this._hass || !dh.id) return;
      const val = Math.round(Number(pct));
      if (Number.isNaN(val)) return;
      const prev = _sharedState.optimistic[dh.id] && Date.now() < _sharedState.optimistic[dh.id].expires
        ? _sharedState.optimistic[dh.id]
        : {};
      _sharedState.optimistic[dh.id] = {
        ...prev,
        state: _getEffectiveState(this._hass, dh.id) || 'on',
        humidity: val,
        expires: Date.now() + 6000,
      };
      if (this._sliderTimer) clearTimeout(this._sliderTimer);
      const commit = async () => {
        this._sliderTimer = null;
        try {
          await this._hass.callService('humidifier', 'set_humidity', { entity_id: dh.id, humidity: val });
          _toast(`🌬️ ${dh.name} target → ${val}%`);
        } catch (err) {
          delete _sharedState.optimistic[dh.id];
          _notify();
          _toast(`⚠️ ${dh.name} target: ${(err && err.message) || 'Failed'}`, true);
        }
      };
      if (debounceMs > 0) this._sliderTimer = setTimeout(() => { void commit(); }, debounceMs);
      else void commit();
    }

    async _setMode(mode) {
      const dh = this._config || DEFAULT_DEHUMIDIFIER;
      if (!this._hass || !dh.id || !mode) return;
      try {
        await this._hass.callService('humidifier', 'set_mode', { entity_id: dh.id, mode });
        _toast(`🌬️ ${dh.name} mode → ${this._fmtLabel(mode)}`);
      } catch (err) {
        _toast(`⚠️ ${dh.name} mode: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _selectOption(eid, option, label) {
      if (!this._hass || !eid || !option) return;
      try {
        await this._hass.callService('select', 'select_option', { entity_id: eid, option });
        _toast(`🌬️ ${label} → ${this._fmtLabel(option)}`);
      } catch (err) {
        _toast(`⚠️ ${label}: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _toggleSwitch(eid, label) {
      if (!this._hass || !eid) return;
      try {
        await this._hass.callService('switch', 'toggle', { entity_id: eid });
        _toast(`🌬️ ${label} toggled`);
      } catch (err) {
        _toast(`⚠️ ${label}: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    _render() {
      const dh = this._config || DEFAULT_DEHUMIDIFIER;
      const st = this._getState(dh.id);
      const a = (st && st.attributes) || {};
      const effState = String(_getEffectiveState(this._hass, dh.id) || 'unavailable').toLowerCase();
      const offline = !st || effState === 'unavailable' || effState === 'unknown';
      const isOn = effState === 'on';

      const opt = _sharedState.optimistic[dh.id];
      const minH = typeof a.min_humidity === 'number' ? a.min_humidity : 35;
      const maxH = typeof a.max_humidity === 'number' ? a.max_humidity : 85;
      const target = (opt && Date.now() < opt.expires && typeof opt.humidity === 'number')
        ? opt.humidity
        : (typeof a.humidity === 'number' ? Math.round(a.humidity) : 50);

      const humSt = this._getState(dh.humSensor);
      const curHumNum = humSt && !Number.isNaN(Number(humSt.state))
        ? Math.round(Number(humSt.state))
        : (typeof a.current_humidity === 'number' ? Math.round(a.current_humidity) : null);
      const curTempTxt = this._fmtTemp(this._getState(dh.tempSensor));

      const tankFullSt = this._getState(dh.tankFull);
      const isTankFull = !offline && tankFullSt && String(tankFullSt.state || '').toLowerCase() === 'on';

      const filterSt = this._getState(dh.filterCleaning);
      const needsFilter = !offline && filterSt && String(filterSt.state || '').toLowerCase() === 'on';

      const tankLvlSt = this._getState(dh.tankLevel);
      let tankLvlTxt = '';
      if (tankLvlSt && tankLvlSt.state && !['unavailable', 'unknown'].includes(String(tankLvlSt.state).toLowerCase())) {
        const u = String(tankLvlSt.attributes?.unit_of_measurement || '').trim();
        const num = Number(tankLvlSt.state);
        tankLvlTxt = !Number.isNaN(num) ? `Tank ${Math.round(num)}${u || '%'}` : `Tank ${this._fmtLabel(tankLvlSt.state)}`;
      }

      const actionRaw = String(a.action || '').toLowerCase();
      const stateWord = isOn
        ? (actionRaw === 'drying' ? 'Dehumidifying' : (actionRaw === 'idle' ? 'Idle' : 'Running'))
        : 'Off';

      let statusLine = '';
      if (offline) {
        statusLine = 'Offline / Unavailable';
      } else if (isTankFull) {
        statusLine = ['⚠️ Water Tank Full — Empty Bucket', curHumNum != null ? `${curHumNum}% RH` : '', curTempTxt].filter(Boolean).join(' · ');
      } else {
        statusLine = [
          stateWord,
          curHumNum != null ? `Now ${curHumNum}% RH` : '',
          curTempTxt,
          tankLvlTxt,
        ].filter(Boolean).join(' · ');
      }

      const modes = Array.isArray(a.available_modes) ? a.available_modes : [];
      const curMode = String(a.mode || '');

      const fanSt = this._getState(dh.fanSpeed);
      const fanOpts = Array.isArray(fanSt?.attributes?.options) ? fanSt.attributes.options : [];
      const curFan = fanSt && !['unavailable', 'unknown'].includes(String(fanSt.state || '').toLowerCase()) ? String(fanSt.state) : '';

      const wlSt = this._getState(dh.waterLevelSetting);
      const wlOpts = Array.isArray(wlSt?.attributes?.options) ? wlSt.attributes.options : [];
      const curWl = wlSt && !['unavailable', 'unknown'].includes(String(wlSt.state || '').toLowerCase()) ? String(wlSt.state) : '';

      const pumpSt = this._getState(dh.pumpSwitch);
      const lockSt = this._getState(dh.childLock);
      const toneSt = this._getState(dh.promptTone);
      const hasSwitchRow = Boolean(
        (pumpSt && !['unavailable', 'unknown'].includes(String(pumpSt.state || '').toLowerCase()))
        || (lockSt && !['unavailable', 'unknown'].includes(String(lockSt.state || '').toLowerCase()))
        || (toneSt && !['unavailable', 'unknown'].includes(String(toneSt.state || '').toLowerCase()))
      );

      const presets = [40, 45, 50, 55, 60].filter((p) => p >= minH && p <= maxH);
      const cardCls = isTankFull ? 'warn-on' : (isOn ? 'cool-on' : '');
      const pillCls = isTankFull ? 'danger' : (isOn ? 'cool' : '');
      const pillTxt = offline ? 'OFFLINE' : (isTankFull ? 'TANK FULL' : (isOn ? 'ON' : 'OFF'));

      this.shadowRoot.innerHTML = `
        <style>${SHARED_CARD_CSS}</style>
        <div class="dev-card ${cardCls}">
          <div class="dev-top ${offline ? '' : 'clickable'}" id="dhTop" ${offline ? 'style="opacity:0.68;"' : ''}>
            <div class="dev-info">
              <div class="dev-icon">${isTankFull ? '⚠️' : '🌬️'}</div>
              <div style="min-width:0;">
                <div class="dev-name">${_esc(dh.name)}</div>
                <div class="dev-state">${_esc(statusLine)}</div>
              </div>
            </div>
            <span class="pill-toggle ${pillCls}">${_esc(pillTxt)}</span>
          </div>
          ${needsFilter ? `<div class="media-btns"><span class="alert-pill">🧹 Filter Cleaning Due</span></div>` : ''}
          ${!offline ? `
            <div class="slider-row">
              <span style="font-size:11px;color:#94a3b8;font-weight:700;">Target</span>
              <input type="range" min="${minH}" max="${maxH}" step="1" value="${target}" class="ov-slider" id="dhSlider" />
              <span class="slider-val" id="dhSliderVal">${target}%</span>
            </div>
            ${presets.length ? `
              <div class="temp-pills">
                ${presets.map((p) => `<button type="button" class="mode-pill ${target === p ? 'active-cool' : ''}" data-dh-preset="${p}">${p}%</button>`).join('')}
              </div>
            ` : ''}
          ` : ''}
          ${(!offline && modes.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Mode</span>
                <div class="temp-pills">
                  ${modes.map((m) => `<button type="button" class="mode-pill ${m === curMode ? 'active-cool' : ''}" data-dh-mode="${_esc(m)}">${_esc(this._fmtLabel(m))}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${(!offline && fanOpts.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Fan Speed</span>
                <div class="temp-pills">
                  ${fanOpts.map((optVal) => `<button type="button" class="mode-pill ${optVal === curFan ? 'active-auto' : ''}" data-dh-fan="${_esc(optVal)}">${_esc(this._fmtLabel(optVal))}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${(!offline && wlOpts.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Bucket Level</span>
                <div class="temp-pills">
                  ${wlOpts.map((optVal) => `<button type="button" class="mode-pill ${optVal === curWl ? 'active-cool' : ''}" data-dh-wl="${_esc(optVal)}">${_esc(this._fmtLabel(optVal))}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${(!offline && hasSwitchRow) ? `
            <div class="media-btns">
              ${(pumpSt && !['unavailable', 'unknown'].includes(String(pumpSt.state || '').toLowerCase())) ? `<button type="button" class="mini-action-btn ${pumpSt.state === 'on' ? 'cool' : ''}" data-dh-sw="${dh.pumpSwitch}" data-dh-lbl="Drain Pump">💦 Pump ${pumpSt.state === 'on' ? 'On' : 'Off'}</button>` : ''}
              ${(lockSt && !['unavailable', 'unknown'].includes(String(lockSt.state || '').toLowerCase())) ? `<button type="button" class="mini-action-btn ${lockSt.state === 'on' ? 'amber' : ''}" data-dh-sw="${dh.childLock}" data-dh-lbl="Child Lock">🔒 Lock ${lockSt.state === 'on' ? 'On' : 'Off'}</button>` : ''}
              ${(toneSt && !['unavailable', 'unknown'].includes(String(toneSt.state || '').toLowerCase())) ? `<button type="button" class="mini-action-btn ${toneSt.state === 'on' ? 'amber' : ''}" data-dh-sw="${dh.promptTone}" data-dh-lbl="Prompt Tone">🔔 Beep ${toneSt.state === 'on' ? 'On' : 'Off'}</button>` : ''}
            </div>
          ` : ''}
        </div>
      `;

      const top = this.shadowRoot.getElementById('dhTop');
      if (top && !offline) {
        top.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._togglePower();
        });
      }

      const sl = this.shadowRoot.getElementById('dhSlider');
      const sv = this.shadowRoot.getElementById('dhSliderVal');
      if (sl) {
        const startDrag = () => { this._isDragging = true; };
        const endDrag = () => { this._isDragging = false; };
        sl.addEventListener('pointerdown', startDrag);
        sl.addEventListener('touchstart', startDrag, { passive: true });
        sl.addEventListener('pointerup', endDrag);
        sl.addEventListener('pointercancel', endDrag);
        sl.addEventListener('touchend', endDrag, { passive: true });
        sl.addEventListener('input', (e) => {
          if (sv) sv.textContent = `${e.target.value}%`;
          this._setHumidity(e.target.value, 220);
        });
        sl.addEventListener('change', (e) => {
          this._isDragging = false;
          this._setHumidity(e.target.value, 0);
          _notify();
        });
      }

      this.shadowRoot.querySelectorAll('[data-dh-preset]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          this._setHumidity(b.getAttribute('data-dh-preset'), 0);
          _notify();
        });
      });

      this.shadowRoot.querySelectorAll('[data-dh-mode]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._setMode(b.getAttribute('data-dh-mode'));
        });
      });

      this.shadowRoot.querySelectorAll('[data-dh-fan]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._selectOption(dh.fanSpeed, b.getAttribute('data-dh-fan'), 'Fan Speed');
        });
      });

      this.shadowRoot.querySelectorAll('[data-dh-wl]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._selectOption(dh.waterLevelSetting, b.getAttribute('data-dh-wl'), 'Bucket Level');
        });
      });

      this.shadowRoot.querySelectorAll('[data-dh-sw]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._toggleSwitch(b.getAttribute('data-dh-sw'), b.getAttribute('data-dh-lbl') || 'Option');
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 4. <hub-air-purifier-card> — Canonical Coway Airmega Air Purifier Control
  // ---------------------------------------------------------------------------
  class HubAirPurifierCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = { ...DEFAULT_AIR_PURIFIER };
      this._onSharedUpdate = () => this._render();
    }

    set config(cfg) {
      this._config = { ...DEFAULT_AIR_PURIFIER, ...(cfg || {}) };
      this._render();
    }

    get config() {
      return this._config;
    }

    set hass(h) {
      this._hass = h;
      this._render();
    }

    connectedCallback() {
      _sharedState.listeners.add(this._onSharedUpdate);
      this._render();
    }

    disconnectedCallback() {
      _sharedState.listeners.delete(this._onSharedUpdate);
    }

    _getState(eid) {
      return this._hass && this._hass.states && eid ? this._hass.states[eid] : null;
    }

    async _togglePower() {
      const ap = this._config || DEFAULT_AIR_PURIFIER;
      if (!this._hass || !ap.id) return;
      const st = this._getState(ap.id);
      if (!st || st.state === 'unavailable' || st.state === 'unknown') {
        _toast('⚠️ Air purifier is currently offline', true);
        return;
      }
      const isOn = String(_getEffectiveState(this._hass, ap.id) || '').toLowerCase() === 'on';
      const next = isOn ? 'off' : 'on';
      _sharedState.optimistic[ap.id] = { state: next, expires: Date.now() + 6000 };
      _notify();
      try {
        await this._hass.callService('fan', next === 'on' ? 'turn_on' : 'turn_off', { entity_id: ap.id });
        _toast(`🍃 ${ap.name} turned ${next.toUpperCase()}`);
      } catch (err) {
        delete _sharedState.optimistic[ap.id];
        _notify();
        _toast(`⚠️ ${ap.name}: ${(err && err.message) || 'Command failed'}`, true);
      }
    }

    /** Switch Coway preset mode; `Auto (Eco)` is hardware-managed and ignored as read-only. */
    async _setPreset(preset) {
      const ap = this._config || DEFAULT_AIR_PURIFIER;
      if (!this._hass || !ap.id || !preset) return;
      if (String(preset).toLowerCase() === 'auto (eco)') return;
      _sharedState.optimistic[ap.id] = { state: 'on', expires: Date.now() + 6500 };
      _notify();
      try {
        await this._hass.callService('fan', 'set_preset_mode', { entity_id: ap.id, preset_mode: preset });
        _toast(`🍃 ${ap.name} → ${preset}`);
      } catch (err) {
        delete _sharedState.optimistic[ap.id];
        _notify();
        _toast(`⚠️ ${ap.name} mode: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _setSpeed(pct, label) {
      const ap = this._config || DEFAULT_AIR_PURIFIER;
      if (!this._hass || !ap.id) return;
      _sharedState.optimistic[ap.id] = { state: 'on', expires: Date.now() + 6500 };
      _notify();
      try {
        await this._hass.callService('fan', 'set_percentage', { entity_id: ap.id, percentage: Number(pct) });
        _toast(`🍃 ${ap.name} speed → ${label}`);
      } catch (err) {
        delete _sharedState.optimistic[ap.id];
        _notify();
        _toast(`⚠️ ${ap.name} speed: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _selectOption(eid, option, label) {
      if (!this._hass || !eid || !option) return;
      try {
        await this._hass.callService('select', 'select_option', { entity_id: eid, option });
        _toast(`🍃 ${label} → ${option}`);
      } catch (err) {
        _toast(`⚠️ ${label}: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    async _toggleSwitch(eid, label) {
      if (!this._hass || !eid) return;
      try {
        await this._hass.callService('switch', 'toggle', { entity_id: eid });
        _toast(`🍃 ${label} toggled`);
      } catch (err) {
        _toast(`⚠️ ${label}: ${(err && err.message) || 'Failed'}`, true);
      }
    }

    _fmtTimerShort(opt) {
      const s = String(opt || '').trim();
      if (s.toUpperCase() === 'OFF') return 'Off';
      const m = s.match(/^(\d+)\s*Hour/i);
      return m ? `${m[1]}h` : s;
    }

    _render() {
      const ap = this._config || DEFAULT_AIR_PURIFIER;
      const st = this._getState(ap.id);
      const a = (st && st.attributes) || {};
      const effState = String(_getEffectiveState(this._hass, ap.id) || 'unavailable').toLowerCase();
      const offline = !st || effState === 'unavailable' || effState === 'unknown';
      const isOn = effState === 'on';

      const pct = typeof a.percentage === 'number' ? Math.round(a.percentage) : 0;
      const curPreset = a.preset_mode ? String(a.preset_mode) : '';
      const presetModes = Array.isArray(a.preset_modes) ? a.preset_modes : [];

      const iaqSt = this._getState(ap.iaqSensor);
      const iaqVal = iaqSt && !['unavailable', 'unknown', ''].includes(String(iaqSt.state || '').toLowerCase())
        ? String(iaqSt.state).trim()
        : '';
      const iaqLow = iaqVal.toLowerCase();
      const iaqCls = iaqLow.includes('good')
        ? 'good'
        : (iaqLow.includes('very') || iaqLow.includes('unhealthy') || iaqLow.includes('poor') ? 'bad' : '');

      const pm10St = this._getState(ap.pm10Sensor);
      const pm10Num = pm10St && !Number.isNaN(Number(pm10St.state)) ? Math.round(Number(pm10St.state)) : null;

      const preSt = this._getState(ap.preFilter);
      const prePct = preSt && !Number.isNaN(Number(preSt.state)) ? Math.round(Number(preSt.state)) : null;

      const max2St = this._getState(ap.max2Filter);
      const max2Pct = max2St && !Number.isNaN(Number(max2St.state)) ? Math.round(Number(max2St.state)) : null;

      const remSt = this._getState(ap.timerRemaining);
      const remVal = remSt && remSt.state && !['unavailable', 'unknown', '00:00', '0:00', 'none'].includes(String(remSt.state).toLowerCase())
        ? String(remSt.state)
        : '';

      const lightSt = this._getState(ap.lightSwitch);
      const hasLight = Boolean(lightSt && !['unavailable', 'unknown'].includes(String(lightSt.state || '').toLowerCase()));

      const timerSt = this._getState(ap.timerSelect);
      const timerOpts = Array.isArray(timerSt?.attributes?.options) ? timerSt.attributes.options : [];
      const curTimer = timerSt && !['unavailable', 'unknown'].includes(String(timerSt.state || '').toLowerCase()) ? String(timerSt.state) : '';

      const sensSt = this._getState(ap.sensitivitySelect);
      const sensOpts = Array.isArray(sensSt?.attributes?.options) ? sensSt.attributes.options : [];
      const curSens = sensSt && !['unavailable', 'unknown'].includes(String(sensSt.state || '').toLowerCase()) ? String(sensSt.state) : '';

      const speedLabel = pct >= 85 ? 'High' : (pct >= 50 ? 'Medium' : (pct > 0 ? 'Low' : ''));
      const modeText = curPreset || speedLabel || (isOn ? 'Running' : 'Off');

      let statusLine = '';
      if (offline) {
        statusLine = 'Offline / Unavailable';
      } else if (!isOn) {
        statusLine = ['Off', iaqVal ? `Air: ${iaqVal}` : '', pm10Num != null ? `PM10 ${pm10Num} µg/m³` : ''].filter(Boolean).join(' · ');
      } else {
        statusLine = [
          modeText,
          iaqVal ? `Air: ${iaqVal}` : '',
          pm10Num != null ? `PM10 ${pm10Num} µg/m³` : '',
          remVal ? `⏱ ${remVal}` : '',
        ].filter(Boolean).join(' · ');
      }

      const lowFilter = (prePct != null && prePct <= 15) || (max2Pct != null && max2Pct <= 15);
      const isBadAir = iaqCls === 'bad';
      const cardCls = isBadAir ? 'warn-on' : (isOn ? 'ok-on' : '');
      const pillCls = isBadAir ? 'danger' : (isOn ? 'cool' : '');
      const pillTxt = offline
        ? 'OFFLINE'
        : (!isOn ? 'OFF' : (curPreset ? curPreset.toUpperCase() : (speedLabel ? speedLabel.toUpperCase() : 'ON')));

      const speedChoices = [
        { pct: 33, lbl: 'Low' },
        { pct: 66, lbl: 'Med' },
        { pct: 100, lbl: 'High' },
      ];
      const activeSpeedPct = (isOn && !curPreset && pct > 0)
        ? (pct >= 85 ? 100 : (pct >= 50 ? 66 : 33))
        : 0;

      const filterBadge = (lbl, val) => {
        if (val == null) return '';
        const cls = val <= 10 ? 'bad' : (val <= 20 ? '' : 'info');
        return `<span class="alert-pill ${cls}">🧹 ${lbl} ${val}%</span>`;
      };

      this.shadowRoot.innerHTML = `
        <style>${SHARED_CARD_CSS}</style>
        <div class="dev-card ${cardCls}">
          <div class="dev-top ${offline ? '' : 'clickable'}" id="apTop" ${offline ? 'style="opacity:0.68;"' : ''}>
            <div class="dev-info">
              <div class="dev-icon">${isBadAir ? '⚠️' : '🍃'}</div>
              <div style="min-width:0;">
                <div class="dev-name">${_esc(ap.name)}</div>
                <div class="dev-state">${_esc(statusLine)}</div>
              </div>
            </div>
            <span class="pill-toggle ${pillCls}">${_esc(pillTxt)}</span>
          </div>
          ${(!offline && (iaqVal || pm10Num != null || prePct != null || max2Pct != null)) ? `
            <div class="media-btns">
              ${iaqVal ? `<span class="alert-pill ${iaqCls}">🌬️ ${_esc(iaqVal)}</span>` : ''}
              ${pm10Num != null ? `<span class="alert-pill info">PM10 ${pm10Num} µg/m³</span>` : ''}
              ${filterBadge('Pre-Filter', prePct)}
              ${filterBadge('MAX2', max2Pct)}
            </div>
          ` : ''}
          ${(!offline && presetModes.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Mode</span>
                <div class="temp-pills">
                  ${presetModes.map((m) => {
                    const isEcoReadonly = String(m).toLowerCase() === 'auto (eco)';
                    const active = isOn && m === curPreset;
                    return `<button type="button" class="mode-pill ${active ? 'active-auto' : ''}" data-ap-preset="${_esc(m)}" ${isEcoReadonly ? 'disabled title="Auto (Eco) activates automatically in Auto mode"' : ''}>${_esc(m)}</button>`;
                  }).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${!offline ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Fan Speed</span>
                <div class="temp-pills">
                  ${speedChoices.map((sp) => `<button type="button" class="mode-pill ${activeSpeedPct === sp.pct ? 'active-cool' : ''}" data-ap-speed="${sp.pct}" data-ap-speed-lbl="${sp.lbl}">${sp.lbl}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${(!offline && isOn && timerOpts.length) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">Timer</span>
                <div class="temp-pills">
                  ${timerOpts.map((optVal) => `<button type="button" class="mode-pill ${optVal === curTimer ? 'active-cool' : ''}" data-ap-timer="${_esc(optVal)}">${_esc(this._fmtTimerShort(optVal))}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${(!offline && isOn && (hasLight || sensOpts.length)) ? `
            <div class="disp-section">
              <div class="disp-hdr">
                <span class="disp-lbl">${hasLight ? 'Controls' : 'Sensitivity'}</span>
                <div class="temp-pills">
                  ${hasLight ? `<button type="button" class="mini-action-btn ${lightSt.state === 'on' ? 'amber' : ''}" data-ap-sw="${ap.lightSwitch}" data-ap-lbl="LED Light">💡 LED ${lightSt.state === 'on' ? 'On' : 'Off'}</button>` : ''}
                  ${sensOpts.map((optVal) => `<button type="button" class="mode-pill ${optVal === curSens ? 'active-auto' : ''}" data-ap-sens="${_esc(optVal)}">${_esc(optVal)}</button>`).join('')}
                </div>
              </div>
            </div>
          ` : ''}
          ${lowFilter ? `<div class="media-btns"><span class="alert-pill">⚠️ Filter maintenance due soon</span></div>` : ''}
        </div>
      `;

      const top = this.shadowRoot.getElementById('apTop');
      if (top && !offline) {
        top.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._togglePower();
        });
      }
      this.shadowRoot.querySelectorAll('[data-ap-preset]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._setPreset(b.getAttribute('data-ap-preset'));
        });
      });
      this.shadowRoot.querySelectorAll('[data-ap-speed]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._setSpeed(b.getAttribute('data-ap-speed'), b.getAttribute('data-ap-speed-lbl') || 'Speed');
        });
      });
      this.shadowRoot.querySelectorAll('[data-ap-timer]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._selectOption(ap.timerSelect, b.getAttribute('data-ap-timer'), 'Purifier Timer');
        });
      });
      this.shadowRoot.querySelectorAll('[data-ap-sens]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._selectOption(ap.sensitivitySelect, b.getAttribute('data-ap-sens'), 'Smart Sensitivity');
        });
      });
      this.shadowRoot.querySelectorAll('[data-ap-sw]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._toggleSwitch(b.getAttribute('data-ap-sw'), b.getAttribute('data-ap-lbl') || 'Option');
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 5. <hub-smoke-detector-card> — Canonical First Alert / Resideo Smoke & CO Card
  // ---------------------------------------------------------------------------
  class HubSmokeDetectorCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = { name: 'Smoke & CO Detector' };
    }

    set config(cfg) {
      this._config = { name: 'Smoke & CO Detector', ...(cfg || {}) };
      this._render();
    }

    get config() {
      return this._config;
    }

    set hass(h) {
      this._hass = h;
      this._render();
    }

    connectedCallback() {
      this._render();
    }

    _getState(eid) {
      return this._hass && this._hass.states && eid ? this._hass.states[eid] : null;
    }

    _isOn(eid) {
      const st = this._getState(eid);
      return Boolean(st && String(st.state || '').toLowerCase() === 'on');
    }

    _fmtAgo(iso) {
      if (!iso || ['unavailable', 'unknown'].includes(String(iso).toLowerCase())) return '';
      const ms = Date.now() - Date.parse(iso);
      if (Number.isNaN(ms) || ms < 0) return '';
      const mins = Math.round(ms / 60000);
      if (mins < 2) return 'Just now';
      if (mins < 60) return `${mins}m ago`;
      const hrs = Math.round(mins / 60);
      if (hrs < 48) return `${hrs}h ago`;
      return `${Math.round(hrs / 24)}d ago`;
    }

    _render() {
      const sd = this._config || {};
      const smokeSt = this._getState(sd.smokeAlarm || sd.id);
      const connSt = this._getState(sd.connectivity);
      const smokeRaw = smokeSt ? String(smokeSt.state || '').toLowerCase() : 'unavailable';
      const connRaw = connSt ? String(connSt.state || '').toLowerCase() : '';
      const offline = !smokeSt || smokeRaw === 'unavailable' || smokeRaw === 'unknown' || connRaw === 'off';

      const smokeAlarm = !offline && this._isOn(sd.smokeAlarm || sd.id);
      const coAlarm = !offline && this._isOn(sd.coAlarm);
      const batLow = !offline && this._isOn(sd.batteryLow);
      const malf = !offline && this._isOn(sd.malfunction);
      const eol = !offline && this._isOn(sd.endOfLife);
      const testMode = !offline && this._isOn(sd.testMode);
      const silenced = !offline && this._isOn(sd.silenced);
      const earlyWarn = !offline && this._isOn(sd.earlyWarning);

      const pwrSt = this._getState(sd.powerSource);
      const pwrRaw = pwrSt && !['unavailable', 'unknown'].includes(String(pwrSt.state || '').toLowerCase())
        ? String(pwrSt.state).toLowerCase()
        : '';
      const pwrLbl = pwrRaw === 'ac' ? '⚡ AC Power' : (pwrRaw === 'battery' ? '🔋 Battery Power' : (pwrRaw ? `⚡ ${pwrRaw.toUpperCase()}` : ''));

      const batSt = this._getState(sd.batteryStatus);
      const batRaw = batSt && !['unavailable', 'unknown'].includes(String(batSt.state || '').toLowerCase())
        ? String(batSt.state).toLowerCase()
        : '';
      const batLbl = batLow || batRaw === 'low' ? '🪫 Battery Low' : (batRaw === 'good' ? '🔋 Battery Good' : '');

      const lastSeenSt = this._getState(sd.lastSeen);
      const agoTxt = lastSeenSt ? this._fmtAgo(lastSeenSt.state) : '';

      const isAlarm = smokeAlarm || coAlarm;
      const isWarn = batLow || malf || eol || testMode;
      const cardCls = isAlarm ? 'warn-on' : (isWarn ? 'lit' : (!offline ? 'ok-on' : ''));
      const pillCls = isAlarm ? 'danger' : (isWarn ? 'on' : (!offline ? 'ok' : ''));
      const pillTxt = offline
        ? 'OFFLINE'
        : (smokeAlarm ? 'SMOKE!' : (coAlarm ? 'CO!' : (testMode ? 'TESTING' : (malf ? 'FAULT' : (batLow ? 'LOW BAT' : 'ALL CLEAR')))));
      const icon = isAlarm ? '🚨' : (malf || eol ? '⚠️' : (testMode ? '🧪' : '🛡️'));

      let statusLine = '';
      if (offline) {
        statusLine = ['Offline / Unreachable', agoTxt ? `Last seen ${agoTxt}` : ''].filter(Boolean).join(' · ');
      } else if (isAlarm) {
        statusLine = [smokeAlarm ? 'SMOKE DETECTED' : '', coAlarm ? 'CARBON MONOXIDE DETECTED' : '', silenced ? 'Silenced' : ''].filter(Boolean).join(' · ');
      } else {
        statusLine = [
          testMode ? 'Test Mode Active' : (malf ? 'Malfunction Reported' : (eol ? 'End of Life' : 'All Clear')),
          pwrLbl,
          batLbl,
          agoTxt ? `Checked ${agoTxt}` : '',
        ].filter(Boolean).join(' · ');
      }

      this.shadowRoot.innerHTML = `
        <style>${SHARED_CARD_CSS}</style>
        <div class="dev-card ${cardCls}">
          <div class="dev-top">
            <div class="dev-info">
              <div class="dev-icon">${icon}</div>
              <div style="min-width:0;">
                <div class="dev-name">${_esc(sd.name || 'Smoke & CO Detector')}</div>
                <div class="dev-state">${_esc(statusLine)}</div>
              </div>
            </div>
            <span class="pill-toggle ${pillCls}">${_esc(pillTxt)}</span>
          </div>
          ${!offline ? `
            <div class="media-btns">
              <span class="alert-pill ${smokeAlarm ? 'bad' : 'good'}">🔥 Smoke: ${smokeAlarm ? 'ALARM' : 'Clear'}</span>
              <span class="alert-pill ${coAlarm ? 'bad' : 'good'}">💨 CO: ${coAlarm ? 'ALARM' : 'Clear'}</span>
              ${pwrLbl ? `<span class="alert-pill info">${_esc(pwrLbl)}</span>` : ''}
              ${batLbl ? `<span class="alert-pill ${batLow || batRaw === 'low' ? 'bad' : 'good'}">${_esc(batLbl)}</span>` : ''}
              ${earlyWarn ? `<span class="alert-pill info">🔔 Heads-Up Enabled</span>` : ''}
              ${silenced ? `<span class="alert-pill">🔕 Silenced</span>` : ''}
              ${testMode ? `<span class="alert-pill">🧪 Test Mode</span>` : ''}
              ${malf ? `<span class="alert-pill bad">⚠️ Malfunction</span>` : ''}
              ${eol ? `<span class="alert-pill bad">⚠️ End of Life</span>` : ''}
            </div>
          ` : ''}
        </div>
      `;
    }
  }

  // === Custom Element Registration & Global API ===

  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-faucet-card', HubFaucetCard, HUB_APPLIANCES_VER, (el) => el._render());
    window.HubCore.defineOrUpgrade('hub-dishwasher-card', HubDishwasherCard, HUB_APPLIANCES_VER, (el) => el._render());
    window.HubCore.defineOrUpgrade('hub-dehumidifier-card', HubDehumidifierCard, HUB_APPLIANCES_VER, (el) => el._render());
    window.HubCore.defineOrUpgrade('hub-air-purifier-card', HubAirPurifierCard, HUB_APPLIANCES_VER, (el) => el._render());
    window.HubCore.defineOrUpgrade('hub-smoke-detector-card', HubSmokeDetectorCard, HUB_APPLIANCES_VER, (el) => el._render());
  } else {
    if (!customElements.get('hub-faucet-card')) customElements.define('hub-faucet-card', HubFaucetCard);
    if (!customElements.get('hub-dishwasher-card')) customElements.define('hub-dishwasher-card', HubDishwasherCard);
    if (!customElements.get('hub-dehumidifier-card')) customElements.define('hub-dehumidifier-card', HubDehumidifierCard);
    if (!customElements.get('hub-air-purifier-card')) customElements.define('hub-air-purifier-card', HubAirPurifierCard);
    if (!customElements.get('hub-smoke-detector-card')) customElements.define('hub-smoke-detector-card', HubSmokeDetectorCard);
  }

  window.HubAppliances = {
    VERSION: HUB_APPLIANCES_VER,
    DEFAULT_FAUCET,
    DEFAULT_DISHWASHER,
    DEFAULT_DEHUMIDIFIER,
    DEFAULT_AIR_PURIFIER,
    sendMoenCommand,
    createFaucetCard(hass, config) {
      const el = document.createElement('hub-faucet-card');
      if (config) el.config = config;
      if (hass) el.hass = hass;
      return el;
    },
    createDishwasherCard(hass, config) {
      const el = document.createElement('hub-dishwasher-card');
      if (config) el.config = config;
      if (hass) el.hass = hass;
      return el;
    },
    createDehumidifierCard(hass, config) {
      const el = document.createElement('hub-dehumidifier-card');
      if (config) el.config = config;
      if (hass) el.hass = hass;
      return el;
    },
    createAirPurifierCard(hass, config) {
      const el = document.createElement('hub-air-purifier-card');
      if (config) el.config = config;
      if (hass) el.hass = hass;
      return el;
    },
    createSmokeDetectorCard(hass, config) {
      const el = document.createElement('hub-smoke-detector-card');
      if (config) el.config = config;
      if (hass) el.hass = hass;
      return el;
    },
  };
})();
