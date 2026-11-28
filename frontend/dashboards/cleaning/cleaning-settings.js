/**
 * Home Hub — Roborock Settings & Schedules Panel (<hub-cleaning-settings>) v8
 *
 * Embedded Web Component hosted by UnifiedCleaningHub. Receives per-vacuum state via
 * setState() and emits composed CustomEvents (`hub-setting-update`, `hub-drain-water`,
 * `hub-schedule-*`, `hub-app-timer-*`, `hub-routine-run`, `hub-settings-refresh`,
 * `hub-map-refresh`) upward for backend execution.
 *
 * UI & State Responsibilities (`view: 'schedules' | 'settings'`):
 *   - Schedules View:
 *       * Home Hub Room & Zone Cleaning Schedules (click any card -> <hub-modal> editor)
 *       * Synced Roborock App Schedules with full decoded time, days, rooms, suction & mop mode
 *         (click any card -> <hub-modal> inspector & editor to edit, run now, toggle, or delete)
 *       * Roborock App Routines (1-tap execute)
 *   - Settings View:
 *       * Carpet & Obstacle Intelligence (Carpet Boost, Carpet Mop Behavior, Obstacle Avoidance)
 *       * RockDock Mop Wash, Auto Drying (+ 2h/3h/4h Duration), Auto-Empty & Drain Water (hardware-gated)
 *       * Robot Preferences & Quiet Hours (Voice Volume, Silent Auto-Redock, LED, Child Lock, DND, Off-Peak Charging)
 */
(() => {
  const CLEANING_SETTINGS_VER = 8;
  const MODAL_PORTAL_ID = 'cleaning-schedule-edit';

  // === Modal Styles, Option Catalogs & Formatting Helpers ===

  const SCHEDULE_MODAL_CSS = `
    .sm-form { display: flex; flex-direction: column; gap: 13px; color: #f8fafc; font-family: inherit; }
    .sm-subhdr { font-size: 12px; font-weight: 700; color: #94a3b8; margin-top: -4px; }
    .sm-app-banner {
      padding: 11px 13px; border-radius: 14px;
      background: rgba(14, 116, 144, 0.16); border: 1px solid rgba(56, 189, 248, 0.38);
    }
    .sm-lbl {
      font-size: 11px; font-weight: 800; color: #94a3b8;
      text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 5px;
    }
    .sm-input, .sm-time {
      background: rgba(15, 23, 42, 0.92); border: 1px solid rgba(255, 255, 255, 0.18);
      color: #f8fafc; border-radius: 11px; padding: 8px 11px;
      font-size: 13px; font-weight: 700; color-scheme: dark; box-sizing: border-box;
    }
    .sm-input { width: 100%; }
    .sm-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .sm-pills { display: flex; flex-wrap: wrap; gap: 6px; }
    .sm-pill {
      appearance: none; border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.05); color: #cbd5e1;
      font-size: 11.5px; font-weight: 700; padding: 7px 10px; border-radius: 10px; cursor: pointer;
    }
    .sm-pill.active {
      background: rgba(56, 189, 248, 0.28); border-color: #38bdf8; color: #ffffff;
    }
    .sm-days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 5px; }
    .sm-day {
      appearance: none; border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.05); color: #94a3b8;
      font-size: 11.5px; font-weight: 800; padding: 8px 2px; border-radius: 10px; cursor: pointer;
    }
    .sm-day.active {
      background: rgba(56, 189, 248, 0.28); border-color: #38bdf8; color: #ffffff;
    }
    .sm-toggle {
      position: relative; width: 44px; height: 25px; border-radius: 99px;
      border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(51, 65, 85, 0.85);
      cursor: pointer; flex-shrink: 0; padding: 0;
    }
    .sm-toggle::after {
      content: ''; position: absolute; top: 2px; left: 2px; width: 19px; height: 19px;
      border-radius: 50%; background: #e2e8f0; transition: transform 0.18s ease;
    }
    .sm-toggle.on { background: #0284c7; border-color: #38bdf8; }
    .sm-toggle.on::after { transform: translateX(19px); background: #ffffff; }
    .sm-note {
      font-size: 12px; color: #94a3b8; padding: 10px; border-radius: 11px;
      background: rgba(255, 255, 255, 0.03); border: 1px dashed rgba(255, 255, 255, 0.12);
    }
    .sm-footer {
      display: flex; align-items: center; justify-content: space-between;
      gap: 8px; flex-wrap: wrap; padding-top: 10px;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
    }
    .sm-btn {
      appearance: none; border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.07); color: #f1f5f9;
      font-size: 12px; font-weight: 800; padding: 9px 13px; border-radius: 11px; cursor: pointer;
    }
    .sm-btn.primary {
      background: linear-gradient(135deg, #0284c7, #2563eb);
      border-color: rgba(125, 211, 252, 0.55); color: #ffffff;
    }
    .sm-btn.danger {
      background: rgba(239, 68, 68, 0.18); border-color: rgba(239, 68, 68, 0.45); color: #fca5a5;
    }
  `;
  const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const CARPET_OPTIONS = [
    { key: 'avoid', label: 'Avoid' },
    { key: 'rise', label: 'Auto-Lift Mop' },
    { key: 'ignore', label: 'Ignore' },
    { key: 'cross', label: 'Vac Carpet First' },
  ];

  const WASH_MODE_LABELS = {
    smart: 'Smart',
    light: 'Light',
    balanced: 'Balanced',
    deep: 'Deep',
    super_deep: 'Super Deep',
  };

  const DRYER_DURATION_CHOICES = [
    { sec: 7200, label: '2h · Quick' },
    { sec: 10800, label: '3h · Standard' },
    { sec: 14400, label: '4h · Deep' },
  ];

  const WASH_INTERVAL_CHOICES = [
    { key: 'by_room', label: 'By Room', by_room: true, interval_sec: 900 },
    { key: '600', label: '10m', by_room: false, interval_sec: 600 },
    { key: '900', label: '15m', by_room: false, interval_sec: 900 },
    { key: '1200', label: '20m', by_room: false, interval_sec: 1200 },
    { key: '1500', label: '25m', by_room: false, interval_sec: 1500 },
  ];

  const EMPTY_MODE_CHOICES = [
    { key: 'smart', label: 'Smart' },
    { key: 'light', label: 'Light' },
    { key: 'balanced', label: 'Balanced' },
    { key: 'max', label: 'Max' },
  ];

  const CLEAN_MODE_CHOICES = [
    { key: '', label: 'Keep Current' },
    { key: 'vac_and_mop', label: 'Vac & Mop' },
    { key: 'vacuum', label: 'Vacuum Only' },
    { key: 'mop', label: 'Mop Only' },
  ];

  /** Escapes HTML entities, delegating to HubCore.esc when available. */
  function esc(val) {
    if (window.HubCore && typeof window.HubCore.esc === 'function') {
      return window.HubCore.esc(val);
    }
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Converts a 24-hour "HH:MM" string into 12-hour "h:MM AM/PM" display format. */
  function formatTime12(hhmm) {
    if (!hhmm) return 'Scheduled';
    const parts = String(hhmm).split(':');
    const h = Number(parts[0]);
    const m = Number(parts[1] || 0);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return String(hhmm);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  }

  /** Summarizes sorted day indices (0=Sun..6=Sat) into "Every Day", "Weekdays", "Weekends", or day names. */
  function formatDaysSummary(days) {
    const arr = Array.isArray(days) ? days.slice().sort((a, b) => a - b) : [];
    if (arr.length === 7) return 'Every Day';
    if (arr.length === 5 && arr.join(',') === '1,2,3,4,5') return 'Weekdays';
    if (arr.length === 2 && arr.join(',') === '0,6') return 'Weekends';
    return arr.map((d) => DAY_LABELS[d] || '').filter(Boolean).join(', ') || 'No Days';
  }

  function modeLabel(modeKey) {
    const found = CLEAN_MODE_CHOICES.find((c) => c.key === modeKey);
    return found ? found.label : (modeKey || '');
  }

  /** Builds a concise card/modal title from a synced Roborock App timer's target rooms. */
  function summarizeAppTimerTitle(timer, roomMap) {
    if (timer.is_all_rooms || !Array.isArray(timer.room_ids) || !timer.room_ids.length) {
      return 'All Rooms';
    }
    const names = timer.room_ids.map((rid) => (roomMap.get(rid) || {}).name || `Room ${rid}`);
    if (names.length <= 2) return names.join(' & ');
    return `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
  }

  // === <hub-cleaning-settings> Custom Element Lifecycle & State ===

  class HubCleaningSettings extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._ver = CLEANING_SETTINGS_VER;
      this._initialized = false;
      this._state = {
        view: 'settings', // 'schedules' | 'settings'
        robotKey: 'downstairs',
        robotName: 'Downstairs Roborock',
        rooms: [],
        savedZones: [],
        settings: null,
        schedules: [],
        appTimers: [],
        routines: [],
        loading: false,
      };
      this._draft = null;
      this._drainArmed = false;
      this._drainArmTimer = null;
    }

    connectedCallback() {
      if (!this._initialized) {
        this._renderShell();
        this._initialized = true;
      }
      this._renderContent();
    }

    disconnectedCallback() {
      this._closeModal();
      this._disarmDrain();
    }

    _disarmDrain() {
      this._drainArmed = false;
      if (this._drainArmTimer) {
        clearTimeout(this._drainArmTimer);
        this._drainArmTimer = null;
      }
    }

    /** Updates component state from UnifiedCleaningHub and closes any open modal when switching robots. */
    setState(patch) {
      const prevRobot = this._state.robotKey;
      Object.assign(this._state, patch || {});
      if (this._state.robotKey !== prevRobot) {
        // Prevent a schedule draft for one floor's vacuum from being saved to another
        this._closeModal();
        this._disarmDrain();
      }
      if (!this._initialized) {
        this._renderShell();
        this._initialized = true;
      }
      this._renderContent();
    }

    _emit(name, detail) {
      this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
    }

    // === Schedule Editor & Roborock App Timer Modal Builder ===

    _closeModal() {
      this._draft = null;
      if (window.HubModal && typeof window.HubModal.closePortal === 'function') {
        window.HubModal.closePortal(MODAL_PORTAL_ID, true);
      }
    }

    /** Opens the schedule modal pre-populated for a new weekday Home Hub schedule. */
    _openNewScheduleModal() {
      const defaultRooms = (this._state.rooms || []).slice(0, 2).map((r) => r.id);
      this._draft = {
        source: 'new',
        id: '',
        name: '',
        enabled: true,
        time: '09:30',
        days: [1, 2, 3, 4, 5],
        target_type: 'rooms',
        room_ids: defaultRooms,
        zone_ids: [],
        passes: 1,
        cleaning_mode: 'vac_and_mop',
      };
      this._renderScheduleModal();
    }

    /** Opens the schedule modal pre-populated with an existing Home Hub schedule draft. */
    _openEditScheduleModal(sch) {
      this._draft = {
        source: 'hub',
        id: sch.id || '',
        name: sch.name || '',
        enabled: sch.enabled !== false,
        time: sch.time || '09:00',
        days: Array.isArray(sch.days) ? sch.days.slice() : [1, 2, 3, 4, 5],
        target_type: sch.target_type || 'rooms',
        room_ids: Array.isArray(sch.room_ids) ? sch.room_ids.slice() : [],
        zone_ids: Array.isArray(sch.zone_ids) ? sch.zone_ids.slice() : [],
        passes: Number(sch.passes) || 1,
        cleaning_mode: sch.cleaning_mode || '',
      };
      this._renderScheduleModal();
    }

    /**
     * Opens the modal for a synced Roborock App timer so the user can toggle, run, delete,
     * or save a customized Home Hub copy that automatically disables the Roborock App original.
     */
    _openEditAppTimerModal(timer) {
      const rooms = Array.isArray(this._state.rooms) ? this._state.rooms : [];
      const roomMap = new Map(rooms.map((r) => [r.id, r]));
      const preselectedRooms = (!timer.is_all_rooms && Array.isArray(timer.room_ids) && timer.room_ids.length)
        ? timer.room_ids.slice()
        : rooms.map((r) => r.id);

      this._draft = {
        source: 'roborock',
        appTimerId: timer.id,
        appTimerKind: timer.kind || 'server',
        appTimerEnabled: !!timer.enabled,
        fanLabel: timer.fan_label || '',
        waterLabel: timer.water_label || '',
        mopLabel: timer.mop_label || '',
        cron: timer.cron || '',
        id: '',
        name: summarizeAppTimerTitle(timer, roomMap),
        enabled: true,
        time: timer.time || '09:00',
        days: Array.isArray(timer.days) && timer.days.length ? timer.days.slice() : [0, 1, 2, 3, 4, 5, 6],
        target_type: 'rooms',
        room_ids: preselectedRooms,
        zone_ids: [],
        passes: Number(timer.passes) || 1,
        cleaning_mode: timer.cleaning_mode || 'vac_and_mop',
      };
      this._renderScheduleModal();
    }

    /** Renders and binds the shared <hub-modal> portal for creating/editing Home Hub or Roborock App schedules. */
    _renderScheduleModal() {
      const d = this._draft;
      if (!d || !window.HubModal || typeof window.HubModal.getPortal !== 'function') return;

      const rooms = Array.isArray(this._state.rooms) ? this._state.rooms : [];
      const savedZones = Array.isArray(this._state.savedZones) ? this._state.savedZones : [];
      const isApp = d.source === 'roborock';
      const isEditHub = d.source === 'hub';

      const title = isApp
        ? `🤖 Edit Roborock Schedule`
        : (isEditHub ? `✏️ Edit Schedule` : `＋ New Cleaning Schedule`);
      const subtitle = `${this._state.robotName}${isApp && d.time ? ` · Synced (${formatTime12(d.time)})` : ''}`;

      const portal = window.HubModal.getPortal(MODAL_PORTAL_ID, {
        title,
        maxWidth: 'min(620px, 95vw)',
        extraCss: SCHEDULE_MODAL_CSS,
        onClose: () => {
          this._draft = null;
        },
      });
      const b = portal && portal.bodyEl;
      if (!b) return;

      const targetChips = d.target_type === 'zones'
        ? (savedZones.length
          ? savedZones.map((z) => `
              <button type="button" class="sm-pill ${d.zone_ids.includes(z.id) ? 'active' : ''}" data-m-zone="${esc(z.id)}">⭐ ${esc(z.name)}</button>
            `).join('')
          : '<div class="sm-note">No saved zones yet. Draw &amp; save a zone on the Map tab first.</div>')
        : rooms.map((rm) => `
            <button type="button" class="sm-pill ${d.room_ids.includes(rm.id) ? 'active' : ''}" data-m-room="${rm.id}">${esc(rm.icon)} ${esc(rm.name)}</button>
          `).join('');

      const appMetaParts = [];
      if (d.fanLabel) appMetaParts.push(`Suction: ${d.fanLabel}`);
      if (d.waterLabel) appMetaParts.push(`Mop Flow: ${d.waterLabel}`);
      if (d.mopLabel) appMetaParts.push(`Route: ${d.mopLabel}`);

      const appBanner = isApp
        ? `
          <div class="sm-app-banner">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
              <div>
                <div style="font-size:13px;font-weight:800;color:#f8fafc;">Schedule Enabled</div>
                <div style="font-size:11.5px;color:${d.appTimerEnabled ? '#7dd3fc' : '#94a3b8'};margin-top:2px;">
                  ${d.appTimerEnabled ? 'Active — runs automatically on Roborock' : 'Paused — will not run until enabled'}
                </div>
              </div>
              <button type="button" class="sm-toggle ${d.appTimerEnabled ? 'on' : ''}" id="mBtnAppToggle" aria-label="Toggle Roborock Schedule"></button>
            </div>
            <div style="margin-top:10px;padding-top:9px;border-top:1px solid rgba(56, 189, 248, 0.22);display:flex;flex-direction:column;gap:4px;">
              <div style="font-size:11px;font-weight:700;color:#cbd5e1;">
                🤖 Synced from Roborock App${appMetaParts.length ? ` · ${esc(appMetaParts.join(' · '))}` : ''}
              </div>
              <div style="font-size:11px;color:#94a3b8;line-height:1.35;">
                Edit any option below and tap <strong style="color:#e2e8f0;">Save Schedule</strong> to manage it in Home Hub (turns off the Roborock App copy automatically).
              </div>
            </div>
          </div>
        `
        : '';

      b.innerHTML = `
        <div class="sm-form">
          <div class="sm-subhdr">${esc(subtitle)}</div>
          ${appBanner}

          <div style="display:flex;align-items:flex-end;gap:12px;">
            <div style="flex:1;">
              <div class="sm-lbl">Schedule Name</div>
              <input class="sm-input" id="mDraftName" type="text" maxlength="48" placeholder="e.g. Morning Kitchen & Dining" value="${esc(d.name)}" />
            </div>
            ${!isApp ? `
              <div style="display:flex;flex-direction:column;align-items:center;gap:4px;">
                <div class="sm-lbl" style="margin:0;">Enabled</div>
                <button type="button" class="sm-toggle ${d.enabled ? 'on' : ''}" id="mDraftEnabled"></button>
              </div>
            ` : ''}
          </div>

          <div class="sm-row">
            <div>
              <div class="sm-lbl">Start Time</div>
              <input class="sm-time" id="mDraftTime" type="time" value="${esc(d.time)}" />
            </div>
            <div style="flex:1;min-width:180px;">
              <div class="sm-lbl">Day Presets</div>
              <div class="sm-pills">
                <button type="button" class="sm-pill" data-m-preset="everyday">Every Day</button>
                <button type="button" class="sm-pill" data-m-preset="weekdays">Weekdays</button>
                <button type="button" class="sm-pill" data-m-preset="weekends">Weekends</button>
              </div>
            </div>
          </div>

          <div>
            <div class="sm-lbl">Repeat Days</div>
            <div class="sm-days">
              ${DAY_LABELS.map((lbl, idx) => `
                <button type="button" class="sm-day ${d.days.includes(idx) ? 'active' : ''}" data-m-day="${idx}">${lbl}</button>
              `).join('')}
            </div>
          </div>

          <div>
            <div class="sm-lbl">Clean Target</div>
            <div class="sm-pills" style="margin-bottom:8px;">
              <button type="button" class="sm-pill ${d.target_type === 'rooms' ? 'active' : ''}" data-m-ttype="rooms">🚪 Rooms</button>
              <button type="button" class="sm-pill ${d.target_type === 'zones' ? 'active' : ''}" data-m-ttype="zones">📐 Saved Zones</button>
            </div>
            <div class="sm-pills">${targetChips}</div>
          </div>

          <div style="display:grid;grid-template-columns:auto 1fr;gap:12px;align-items:start;">
            <div>
              <div class="sm-lbl">Passes</div>
              <div class="sm-pills">
                ${[1, 2, 3].map((p) => `
                  <button type="button" class="sm-pill ${d.passes === p ? 'active' : ''}" data-m-pass="${p}">${p}×</button>
                `).join('')}
              </div>
            </div>
            <div>
              <div class="sm-lbl">Task Mode</div>
              <div class="sm-pills">
                ${CLEAN_MODE_CHOICES.map((m) => `
                  <button type="button" class="sm-pill ${d.cleaning_mode === m.key ? 'active' : ''}" data-m-cmode="${esc(m.key)}">${esc(m.label)}</button>
                `).join('')}
              </div>
            </div>
          </div>

          <div class="sm-footer">
            <div class="sm-row" style="gap:6px;">
              ${(isEditHub || isApp) ? `<button type="button" class="sm-btn" id="mBtnRun">▶ Run Now</button>` : ''}
              ${isEditHub ? `<button type="button" class="sm-btn danger" id="mBtnDelete">🗑️ Delete</button>` : ''}
              ${isApp ? `<button type="button" class="sm-btn danger" id="mBtnDeleteApp">🗑️ Delete from Robot</button>` : ''}
            </div>
            <div class="sm-row" style="gap:6px;">
              <button type="button" class="sm-btn" id="mBtnCancel">Cancel</button>
              <button type="button" class="sm-btn primary" id="mBtnSave">💾 Save Schedule</button>
            </div>
          </div>
        </div>
      `;

      b.querySelector('#mDraftName')?.addEventListener('input', (e) => { d.name = e.target.value; });
      b.querySelector('#mDraftTime')?.addEventListener('change', (e) => { d.time = e.target.value; });
      b.querySelector('#mDraftEnabled')?.addEventListener('click', () => {
        d.enabled = !d.enabled;
        this._renderScheduleModal();
      });
      b.querySelector('#mBtnAppToggle')?.addEventListener('click', () => {
        d.appTimerEnabled = !d.appTimerEnabled;
        this._emit('hub-app-timer-toggle', {
          id: d.appTimerId,
          kind: d.appTimerKind,
          enabled: d.appTimerEnabled,
        });
        this._renderScheduleModal();
      });
      b.querySelectorAll('[data-m-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = btn.getAttribute('data-m-preset');
          d.days = p === 'weekdays' ? [1, 2, 3, 4, 5] : (p === 'weekends' ? [0, 6] : [0, 1, 2, 3, 4, 5, 6]);
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-day]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const day = Number(btn.getAttribute('data-m-day'));
          if (d.days.includes(day)) d.days = d.days.filter((x) => x !== day);
          else d.days = [...d.days, day].sort((a, b2) => a - b2);
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-ttype]').forEach((btn) => {
        btn.addEventListener('click', () => {
          d.target_type = btn.getAttribute('data-m-ttype');
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-room]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const rid = Number(btn.getAttribute('data-m-room'));
          if (d.room_ids.includes(rid)) d.room_ids = d.room_ids.filter((x) => x !== rid);
          else d.room_ids = [...d.room_ids, rid];
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-zone]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const zid = btn.getAttribute('data-m-zone');
          if (d.zone_ids.includes(zid)) d.zone_ids = d.zone_ids.filter((x) => x !== zid);
          else d.zone_ids = [...d.zone_ids, zid];
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-pass]').forEach((btn) => {
        btn.addEventListener('click', () => {
          d.passes = Number(btn.getAttribute('data-m-pass')) || 1;
          this._renderScheduleModal();
        });
      });
      b.querySelectorAll('[data-m-cmode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          d.cleaning_mode = btn.getAttribute('data-m-cmode') || '';
          this._renderScheduleModal();
        });
      });

      b.querySelector('#mBtnCancel')?.addEventListener('click', () => this._closeModal());

      b.querySelector('#mBtnRun')?.addEventListener('click', () => {
        if (isEditHub && d.id) {
          this._emit('hub-schedule-run', { id: d.id });
        } else if (isApp) {
          this._emit('hub-app-timer-run', {
            name: d.name || 'Roborock Schedule',
            room_ids: d.room_ids,
            passes: d.passes,
            cleaning_mode: d.cleaning_mode,
          });
        }
        this._closeModal();
      });

      b.querySelector('#mBtnDelete')?.addEventListener('click', () => {
        if (d.id) this._emit('hub-schedule-delete', { id: d.id });
        this._closeModal();
      });

      b.querySelector('#mBtnDeleteApp')?.addEventListener('click', () => {
        if (d.appTimerId) {
          this._emit('hub-app-timer-delete', { id: d.appTimerId, kind: d.appTimerKind });
        }
        this._closeModal();
      });

      b.querySelector('#mBtnSave')?.addEventListener('click', () => {
        const payload = {
          id: isEditHub ? d.id : '',
          name: (d.name || '').trim() || (d.target_type === 'zones' ? 'Scheduled Zone Clean' : 'Scheduled Room Clean'),
          enabled: d.enabled,
          time: d.time,
          days: d.days,
          target_type: d.target_type,
          room_ids: d.room_ids,
          zone_ids: d.zone_ids,
          passes: d.passes,
          cleaning_mode: d.cleaning_mode,
        };
        if (isApp && d.appTimerId) {
          // Instruct backend to disable the synced Roborock App timer so the new Home Hub schedule won't double-run
          payload.replace_app_timer_id = d.appTimerId;
          payload.replace_app_timer_kind = d.appTimerKind;
        }
        this._emit('hub-schedule-save', payload);
        this._closeModal();
      });

      portal.open();
    }

    // === Shadow DOM Shell & View Rendering (Schedules & Settings) ===

    _renderShell() {
      this.shadowRoot.innerHTML = `
        <style>
          :host {
            display: block;
            width: 100%;
            box-sizing: border-box;
            color: #f8fafc;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          }
          .settings-grid {
            display: grid;
            grid-template-columns: 1fr;
            gap: 14px;
            align-items: start;
          }
          @media (min-width: 820px) {
            .settings-grid {
              grid-template-columns: 1.05fr 0.95fr;
            }
          }
          .col-stack {
            display: flex;
            flex-direction: column;
            gap: 14px;
            min-width: 0;
          }
          .panel {
            background: rgba(10, 13, 20, 0.84);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 22px;
            padding: 16px;
            box-shadow: inset 0 2px 12px rgba(0, 0, 0, 0.45);
            min-width: 0;
          }
          .panel-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin-bottom: 12px;
            flex-wrap: wrap;
          }
          .panel-title {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 14px;
            font-weight: 800;
            color: #f8fafc;
          }
          .panel-sub {
            font-size: 11px;
            color: #94a3b8;
            font-weight: 600;
          }
          .btn {
            appearance: none;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.06);
            color: #e2e8f0;
            font-size: 11.5px;
            font-weight: 800;
            padding: 7px 11px;
            border-radius: 11px;
            cursor: pointer;
            transition: all 0.14s ease;
          }
          .btn:hover {
            border-color: rgba(56, 189, 248, 0.5);
          }
          .btn.primary {
            background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
            border-color: rgba(125, 211, 252, 0.55);
            color: #ffffff;
          }
          .btn.sm {
            padding: 5px 8px;
            font-size: 11px;
            border-radius: 9px;
          }

          /* Setting rows */
          .setting-list {
            display: flex;
            flex-direction: column;
            gap: 11px;
          }
          .setting-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 10px 12px;
            border-radius: 14px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.06);
          }
          .setting-block {
            padding: 11px 12px;
            border-radius: 14px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.06);
            display: flex;
            flex-direction: column;
            gap: 8px;
          }
          .s-meta { min-width: 0; flex: 1; }
          .s-name { font-size: 12.5px; font-weight: 800; color: #f1f5f9; }
          .s-desc { font-size: 11px; color: #94a3b8; margin-top: 2px; }

          /* Toggle Switch */
          .toggle {
            position: relative;
            width: 44px;
            height: 25px;
            border-radius: 99px;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(51, 65, 85, 0.8);
            cursor: pointer;
            flex-shrink: 0;
            transition: background 0.18s ease, border-color 0.18s ease;
            padding: 0;
          }
          .toggle::after {
            content: '';
            position: absolute;
            top: 2px;
            left: 2px;
            width: 19px;
            height: 19px;
            border-radius: 50%;
            background: #e2e8f0;
            transition: transform 0.18s ease, background 0.18s ease;
          }
          .toggle.on { background: #0284c7; border-color: #38bdf8; }
          .toggle.on::after { transform: translateX(19px); background: #ffffff; }

          /* Option pills */
          .pills-row { display: flex; flex-wrap: wrap; gap: 6px; }
          .pill {
            flex: 1;
            min-width: 64px;
            appearance: none;
            border: 1px solid rgba(255, 255, 255, 0.09);
            background: rgba(255, 255, 255, 0.04);
            color: #cbd5e1;
            font-size: 11px;
            font-weight: 700;
            padding: 7px 8px;
            border-radius: 10px;
            cursor: pointer;
            text-align: center;
          }
          .pill.active {
            background: rgba(56, 189, 248, 0.24);
            border-color: #38bdf8;
            color: #ffffff;
          }

          /* Time window inputs & sliders */
          .time-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
          .time-input {
            background: rgba(15, 23, 42, 0.9);
            border: 1px solid rgba(255, 255, 255, 0.16);
            color: #f8fafc;
            border-radius: 10px;
            padding: 6px 9px;
            font-size: 12px;
            font-weight: 700;
            color-scheme: dark;
          }
          .vol-slider { width: 100%; accent-color: #38bdf8; cursor: pointer; }

          /* Clickable Schedule Cards */
          .sched-list { display: flex; flex-direction: column; gap: 9px; }
          .sched-card {
            padding: 12px 13px;
            border-radius: 16px;
            background: rgba(255, 255, 255, 0.035);
            border: 1px solid rgba(255, 255, 255, 0.09);
            display: flex;
            flex-direction: column;
            gap: 7px;
            cursor: pointer;
            transition: border-color 0.16s ease, background 0.16s ease, transform 0.12s ease;
          }
          .sched-card:hover {
            border-color: rgba(56, 189, 248, 0.55);
            background: rgba(56, 189, 248, 0.08);
          }
          .sched-card:active {
            transform: scale(0.99);
          }
          .sched-card.disabled { opacity: 0.72; }
          .sched-top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
          }
          .sched-time-row {
            display: flex;
            align-items: baseline;
            gap: 8px;
            flex-wrap: wrap;
          }
          .sched-time {
            font-size: 17px;
            font-weight: 900;
            color: #38bdf8;
            letter-spacing: -0.02em;
          }
          .sched-title {
            font-size: 13px;
            font-weight: 800;
            color: #f8fafc;
          }
          .sched-meta {
            font-size: 11px;
            color: #94a3b8;
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            align-items: center;
          }
          .sched-edit-hint {
            margin-left: auto;
            font-size: 11px;
            font-weight: 800;
            color: #7dd3fc;
          }
          .tag {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 3px 8px;
            border-radius: 99px;
            background: rgba(56, 189, 248, 0.14);
            border: 1px solid rgba(56, 189, 248, 0.3);
            color: #bae6fd;
            font-size: 10.5px;
            font-weight: 700;
          }
          .tag.mode {
            background: rgba(139, 92, 246, 0.16);
            border-color: rgba(167, 139, 250, 0.35);
            color: #ddd6fe;
          }
          .empty-note {
            font-size: 12px;
            color: #94a3b8;
            padding: 14px;
            border-radius: 13px;
            background: rgba(255, 255, 255, 0.025);
            border: 1px dashed rgba(255, 255, 255, 0.1);
            text-align: center;
          }
          .sub-divider {
            margin-top: 12px;
            padding-top: 12px;
            border-top: 1px solid rgba(255, 255, 255, 0.08);
          }
        </style>
        <div id="root"></div>
      `;
    }

    /** Renders either the per-robot Schedules view or Hardware/Dock Settings view into #root. */
    _renderContent() {
      const root = this.shadowRoot && this.shadowRoot.getElementById('root');
      if (!root) return;
      const st = this._state;
      const s = st.settings;
      const schedules = Array.isArray(st.schedules) ? st.schedules : [];
      const appTimers = Array.isArray(st.appTimers) ? st.appTimers : [];
      const routines = Array.isArray(st.routines) ? st.routines : [];
      const rooms = Array.isArray(st.rooms) ? st.rooms : [];
      const savedZones = Array.isArray(st.savedZones) ? st.savedZones : [];

      const roomMap = new Map(rooms.map((r) => [r.id, r]));
      const zoneMap = new Map(savedZones.map((z) => [z.id, z]));

      // 1. Home Hub Schedules list (clickable -> opens modal)
      const schedListHtml = schedules.length
        ? `<div class="sched-list">${schedules.map((sch) => {
            const targetTags = sch.target_type === 'zones'
              ? (sch.zone_ids || []).map((zid) => `<span class="tag">📐 ${esc((zoneMap.get(zid) || {}).name || 'Zone')}</span>`).join('')
              : (sch.room_ids || []).map((rid) => {
                  const rm = roomMap.get(rid);
                  return `<span class="tag">${esc(rm ? `${rm.icon} ${rm.name}` : `Room ${rid}`)}</span>`;
                }).join('');
            const modeTag = sch.cleaning_mode
              ? `<span class="tag mode">🫧 ${esc(modeLabel(sch.cleaning_mode))}</span>`
              : '';
            return `
              <div class="sched-card ${sch.enabled ? '' : 'disabled'}" data-open-hub-sch="${esc(sch.id)}">
                <div class="sched-top">
                  <div class="sched-time-row">
                    <span class="sched-time">${esc(formatTime12(sch.time))}</span>
                    <span class="sched-title">${esc(sch.name)}</span>
                  </div>
                  <button type="button" class="toggle ${sch.enabled ? 'on' : ''}" data-sch-toggle="${esc(sch.id)}" aria-label="Toggle schedule"></button>
                </div>
                <div class="sched-meta">
                  <span>📅 ${esc(formatDaysSummary(sch.days))}</span>
                  <span>· ${sch.passes || 1}× Pass${(sch.passes || 1) > 1 ? 'es' : ''}</span>
                  ${sch.last_run_date ? `<span>· Last: ${esc(sch.last_run_date)}</span>` : ''}
                  <span class="sched-edit-hint">Edit ›</span>
                </div>
                <div class="pills-row">${targetTags}${modeTag}</div>
              </div>
            `;
          }).join('')}</div>`
        : `<div class="empty-note">No Home Hub schedules yet for ${esc(st.robotName)}. Tap <strong>＋ Add Schedule</strong> or click any Roborock App schedule to customize it.</div>`;

      // 2. Synced Roborock App Schedules (fully decoded + clickable -> opens edit modal!)
      const appTimersHtml = appTimers.length
        ? `
          <div class="panel-head" style="margin-bottom:10px;">
            <div>
              <div class="panel-title">🤖 Roborock App Schedules (${appTimers.length})</div>
              <div class="panel-sub">Tap any schedule to inspect, run, or edit</div>
            </div>
            <button type="button" class="btn sm" id="btnRefreshSchedules">🔄 Sync</button>
          </div>
          <div class="sched-list">
            ${appTimers.map((t) => {
              const title = summarizeAppTimerTitle(t, roomMap);
              const roomTags = t.is_all_rooms || !Array.isArray(t.room_ids) || !t.room_ids.length
                ? `<span class="tag">🏠 All Rooms</span>`
                : t.room_ids.map((rid) => {
                    const rm = roomMap.get(rid);
                    return `<span class="tag">${esc(rm ? `${rm.icon} ${rm.name}` : `Room ${rid}`)}</span>`;
                  }).join('');
              const modeParts = [];
              if (t.cleaning_mode) modeParts.push(modeLabel(t.cleaning_mode));
              if (t.fan_label && t.fan_label !== 'Off') modeParts.push(t.fan_label);
              if (t.water_label && t.water_label !== 'Off') modeParts.push(`Mop: ${t.water_label}`);
              const modeTag = modeParts.length
                ? `<span class="tag mode">🫧 ${esc(modeParts.join(' · '))}</span>`
                : '';
              return `
                <div class="sched-card ${t.enabled ? '' : 'disabled'}" data-open-app-timer="${esc(t.id)}">
                  <div class="sched-top">
                    <div class="sched-time-row">
                      <span class="sched-time">${esc(formatTime12(t.time))}</span>
                      <span class="sched-title">${esc(title)}</span>
                    </div>
                    <button type="button" class="toggle ${t.enabled ? 'on' : ''}" data-app-timer-id="${esc(t.id)}" data-app-timer-kind="${esc(t.kind || 'server')}" data-app-timer-on="${t.enabled ? '1' : '0'}" aria-label="Toggle Roborock schedule"></button>
                  </div>
                  <div class="sched-meta">
                    <span>📅 ${esc(formatDaysSummary(t.days))}</span>
                    <span>· ${t.passes || 1}× Pass${(t.passes || 1) > 1 ? 'es' : ''}</span>
                    <span class="sched-edit-hint">Edit ›</span>
                  </div>
                  <div class="pills-row">${roomTags}${modeTag}</div>
                </div>
              `;
            }).join('')}
          </div>
        `
        : '';

      const routinesHtml = routines.length
        ? `
          <div class="sub-divider">
            <div class="panel-head" style="margin-bottom:8px;">
              <div class="panel-title" style="font-size:12.5px;">⚡ Roborock App Routines</div>
            </div>
            <div class="pills-row">
              ${routines.map((rt) => `
                <button type="button" class="btn primary" data-run-routine="${esc(rt.id)}">▶ ${esc(rt.name)}</button>
              `).join('')}
            </div>
          </div>
        `
        : '';

      // 3. Dedicated Settings View HTML
      let settingsLeftHtml = '';
      let settingsRightHtml = '';
      if (!s) {
        settingsLeftHtml = `<div class="panel"><div class="empty-note">${st.loading ? 'Loading live Roborock settings…' : 'Live Roborock settings unavailable.'}</div></div>`;
      } else {
        const washOpts = Array.isArray(s.wash_towel_options) && s.wash_towel_options.length
          ? s.wash_towel_options
          : ['smart', 'light', 'balanced', 'deep'];
        const curSwKey = s.smart_wash && s.smart_wash.by_room
          ? 'by_room'
          : String((s.smart_wash && s.smart_wash.interval_sec) || 900);

        settingsLeftHtml = `
          <div class="panel">
            <div class="panel-head">
              <div class="panel-title">🧠 Carpet &amp; Obstacle Settings</div>
              <button type="button" class="btn sm" id="btnRefreshSettings">🔄 Refresh</button>
            </div>
            <div class="setting-list">
              ${s.carpet_boost !== null ? `
                <div class="setting-row">
                  <div class="s-meta">
                    <div class="s-name">Carpet Boost</div>
                    <div class="s-desc">Automatically increase suction power on carpets</div>
                  </div>
                  <button type="button" class="toggle ${s.carpet_boost ? 'on' : ''}" data-set-bool="carpet_boost" data-cur="${s.carpet_boost ? '1' : '0'}"></button>
                </div>
              ` : ''}
              ${s.carpet_clean_mode !== null ? `
                <div class="setting-block">
                  <div class="s-meta">
                    <div class="s-name">Carpet Cleaning Behavior</div>
                    <div class="s-desc">How the robot handles rugs &amp; carpets while mopping</div>
                  </div>
                  <div class="pills-row">
                    ${CARPET_OPTIONS.map((opt) => `
                      <button type="button" class="pill ${s.carpet_clean_mode === opt.key ? 'active' : ''}" data-set-val="carpet_clean_mode" data-val="${opt.key}">${opt.label}</button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
              ${s.collision_avoid !== null ? `
                <div class="setting-row">
                  <div class="s-meta">
                    <div class="s-name">Reactive Obstacle Avoidance</div>
                    <div class="s-desc">Detect &amp; steer around cords, toys, and shoes</div>
                  </div>
                  <button type="button" class="toggle ${s.collision_avoid ? 'on' : ''}" data-set-bool="collision_avoid" data-cur="${s.collision_avoid ? '1' : '0'}"></button>
                </div>
              ` : ''}
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div class="panel-title">🫧 RockDock Mop Wash, Dry &amp; Empty</div>
            </div>
            <div class="setting-list">
              ${s.wash_towel_mode !== null ? `
                <div class="setting-block">
                  <div class="s-meta">
                    <div class="s-name">Mop Wash Mode</div>
                    <div class="s-desc">Wash cycle intensity at the RockDock</div>
                  </div>
                  <div class="pills-row">
                    ${washOpts.map((opt) => `
                      <button type="button" class="pill ${s.wash_towel_mode === opt ? 'active' : ''}" data-set-val="wash_towel_mode" data-val="${esc(opt)}">${esc(WASH_MODE_LABELS[opt] || opt)}</button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
              <div class="setting-block">
                <div class="s-meta">
                  <div class="s-name">Auto Mop Wash Interval</div>
                  <div class="s-desc">Return to dock to rinse mops by room or timer</div>
                </div>
                <div class="pills-row">
                  ${WASH_INTERVAL_CHOICES.map((opt) => `
                    <button type="button" class="pill ${curSwKey === opt.key ? 'active' : ''}" data-smart-wash="${opt.key}">${opt.label}</button>
                  `).join('')}
                </div>
              </div>
              ${s.mop_dryer_auto !== null ? `
                <div class="setting-block">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                    <div class="s-meta">
                      <div class="s-name">Auto Drying</div>
                      <div class="s-desc">Drying will automatically start after mop washing ends</div>
                    </div>
                    <button type="button" class="toggle ${s.mop_dryer_auto ? 'on' : ''}" data-set-bool="mop_dryer" data-cur="${s.mop_dryer_auto ? '1' : '0'}"></button>
                  </div>
                  <div class="pills-row">
                    ${DRYER_DURATION_CHOICES.map((opt) => `
                      <button type="button" class="pill ${Number(s.mop_dryer_duration || 10800) === opt.sec ? 'active' : ''}" data-set-val="mop_dryer_duration" data-val="${opt.sec}">${opt.label}</button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
              <div class="setting-block">
                <div class="s-meta">
                  <div class="s-name">Dock Auto-Empty Mode</div>
                  <div class="s-desc">Dustbin emptying suction strength</div>
                </div>
                <div class="pills-row">
                  ${EMPTY_MODE_CHOICES.map((opt) => `
                    <button type="button" class="pill ${s.dock_empty_mode === opt.key ? 'active' : ''}" data-set-val="dock_empty_mode" data-val="${opt.key}">${opt.label}</button>
                  `).join('')}
                </div>
              </div>
              ${s.can_drain_water ? `
                <div class="setting-row">
                  <div class="s-meta">
                    <div class="s-name">🚰 Drain On-Board / Dock Water</div>
                    <div class="s-desc">Empties residual rinse &amp; on-board water into the dirty tank (robot must be docked)</div>
                  </div>
                  <button type="button" class="btn ${this._drainArmed ? 'primary' : ''}" id="btnDrainWaterSettings" style="flex-shrink:0;">
                    ${this._drainArmed ? '⚠️ Confirm Drain' : '🚰 Drain Water'}
                  </button>
                </div>
              ` : ''}
            </div>
          </div>
        `;

        settingsRightHtml = `
          <div class="panel">
            <div class="panel-head">
              <div class="panel-title">🎛️ Robot Preferences &amp; Quiet Hours</div>
            </div>
            <div class="setting-list">
              <div class="setting-row">
                <div class="s-meta">
                  <div class="s-name">🔇 Silent Auto-Redock (Dock Glitch Guard)</div>
                  <div class="s-desc">${s.dock_guard && s.dock_guard.enabled
                    ? `Active · Volume muted (restores ${Number(s.dock_guard.saved_volume || 90)}% when off)${Number(s.dock_guard.redock_count || 0) > 0 ? ` · ${s.dock_guard.redock_count} redock${s.dock_guard.redock_count === 1 ? '' : 's'}` : ' · Watching dock'}`
                    : 'Continuously returns robot silently to dock whenever it disconnects (mutes voice until turned off)'}</div>
                </div>
                <button type="button" class="toggle ${s.dock_guard && s.dock_guard.enabled ? 'on' : ''}" data-set-bool="dock_guard" data-cur="${s.dock_guard && s.dock_guard.enabled ? '1' : '0'}"></button>
              </div>

              <div class="setting-block">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <div class="s-name">🔊 Voice Prompt Volume</div>
                  <span style="font-size:12px;font-weight:800;color:#38bdf8;" id="volValLbl">${Number(s.sound_volume ?? 90)}%</span>
                </div>
                <input class="vol-slider" id="volSlider" type="range" min="0" max="100" step="5" value="${Number(s.sound_volume ?? 90)}" />
              </div>

              ${s.led_status !== null ? `
                <div class="setting-row">
                  <div class="s-meta">
                    <div class="s-name">💡 Robot Status Indicator Light</div>
                    <div class="s-desc">Power / button LED ring on the vacuum</div>
                  </div>
                  <button type="button" class="toggle ${s.led_status ? 'on' : ''}" data-set-bool="led_status" data-cur="${s.led_status ? '1' : '0'}"></button>
                </div>
              ` : ''}

              <div class="setting-row">
                <div class="s-meta">
                  <div class="s-name">🔒 Dock Child Lock</div>
                  <div class="s-desc">Disable physical buttons on robot &amp; dock</div>
                </div>
                <button type="button" class="toggle ${s.child_lock ? 'on' : ''}" data-set-bool="child_lock" data-cur="${s.child_lock ? '1' : '0'}"></button>
              </div>

              <div class="setting-block">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                  <div class="s-meta">
                    <div class="s-name">🌙 Do Not Disturb (DND)</div>
                    <div class="s-desc">Mute voice &amp; pause auto-empty during quiet hours</div>
                  </div>
                  <button type="button" class="toggle ${s.dnd && s.dnd.enabled ? 'on' : ''}" id="btnToggleDnd"></button>
                </div>
                <div class="time-row">
                  <input class="time-input" id="dndStart" type="time" value="${esc((s.dnd && s.dnd.start) || '22:00')}" />
                  <span style="color:#64748b;font-weight:800;">to</span>
                  <input class="time-input" id="dndEnd" type="time" value="${esc((s.dnd && s.dnd.end) || '07:00')}" />
                  <button type="button" class="btn sm" id="btnSaveDnd">Apply</button>
                </div>
              </div>

              <div class="setting-block">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                  <div class="s-meta">
                    <div class="s-name">⚡ Off-Peak Charging</div>
                    <div class="s-desc">Charge primarily during off-peak utility hours</div>
                  </div>
                  <button type="button" class="toggle ${s.valley_timer && s.valley_timer.enabled ? 'on' : ''}" id="btnToggleValley"></button>
                </div>
                <div class="time-row">
                  <input class="time-input" id="valleyStart" type="time" value="${esc((s.valley_timer && s.valley_timer.start) || '23:00')}" />
                  <span style="color:#64748b;font-weight:800;">to</span>
                  <input class="time-input" id="valleyEnd" type="time" value="${esc((s.valley_timer && s.valley_timer.end) || '07:00')}" />
                  <button type="button" class="btn sm" id="btnSaveValley">Apply</button>
                </div>
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div class="panel-title">🗺️ Floorplan Map Geometry</div>
            </div>
            <div class="setting-block">
              <div class="s-meta">
                <div class="s-name">Refresh Map Boundaries &amp; Calibration</div>
                <div class="s-desc">Re-reads room outlines, room labels, and zone coordinates from the Roborock integration. Only needed if you rename, split, merge, or remap rooms in the Roborock app.</div>
              </div>
              <div style="display:flex;justify-content:flex-start;margin-top:2px;">
                <button type="button" class="btn" id="btnRefreshMapGeometry">🔄 Refresh Floorplan Map</button>
              </div>
            </div>
          </div>
        `;
      }

      if (st.view === 'schedules') {
        const hasRight = !!(appTimersHtml || routinesHtml);
        root.innerHTML = `
          <div class="settings-grid" style="${hasRight ? '' : 'grid-template-columns:1fr;'}">
            <div class="col-stack">
              <div class="panel">
                <div class="panel-head">
                  <div>
                    <div class="panel-title">📅 Home Hub Schedules</div>
                    <div class="panel-sub">${esc(st.robotName)} · Tap any card to edit</div>
                  </div>
                  <button type="button" class="btn primary" id="btnNewSchedule">＋ Add Schedule</button>
                </div>
                ${schedListHtml}
              </div>
            </div>
            ${hasRight ? `
              <div class="col-stack">
                <div class="panel">
                  ${appTimersHtml}
                  ${routinesHtml}
                </div>
              </div>
            ` : ''}
          </div>
        `;
      } else {
        root.innerHTML = s
          ? `
            <div class="settings-grid">
              <div class="col-stack">${settingsLeftHtml}</div>
              <div class="col-stack">${settingsRightHtml}</div>
            </div>
          `
          : settingsLeftHtml;
      }

      this._bindHandlers();
    }

    // === Event Delegation & Upstream Action Emitters ===

    /** Wires rendered controls to modal builders and upstream CustomEvents handled by UnifiedCleaningHub. */
    _bindHandlers() {
      const sr = this.shadowRoot;
      sr.getElementById('btnNewSchedule')?.addEventListener('click', () => this._openNewScheduleModal());
      sr.getElementById('btnRefreshSettings')?.addEventListener('click', () => this._emit('hub-settings-refresh', {}));
      sr.getElementById('btnRefreshSchedules')?.addEventListener('click', () => this._emit('hub-settings-refresh', {}));
      sr.getElementById('btnRefreshMapGeometry')?.addEventListener('click', () => this._emit('hub-map-refresh', {}));
      sr.getElementById('btnDrainWaterSettings')?.addEventListener('click', () => {
        if (!this._drainArmed) {
          this._drainArmed = true;
          if (this._drainArmTimer) clearTimeout(this._drainArmTimer);
          this._drainArmTimer = setTimeout(() => {
            this._disarmDrain();
            this._renderContent();
          }, 5000);
          this._renderContent();
          return;
        }
        this._disarmDrain();
        this._renderContent();
        this._emit('hub-drain-water', { robotKey: this._state.robotKey });
      });

      // Clickable Home Hub schedule cards -> open edit modal
      sr.querySelectorAll('[data-open-hub-sch]').forEach((card) => {
        card.addEventListener('click', () => {
          const sid = card.getAttribute('data-open-hub-sch');
          const found = (this._state.schedules || []).find((x) => x.id === sid);
          if (found) this._openEditScheduleModal(found);
        });
      });

      // Toggle switch on Home Hub schedule card (stopPropagation so it doesn't open modal)
      sr.querySelectorAll('[data-sch-toggle]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._emit('hub-schedule-toggle', { id: btn.getAttribute('data-sch-toggle') });
        });
      });

      // Clickable Synced Roborock App schedule cards -> open edit modal
      sr.querySelectorAll('[data-open-app-timer]').forEach((card) => {
        card.addEventListener('click', () => {
          const tid = card.getAttribute('data-open-app-timer');
          const found = (this._state.appTimers || []).find((x) => x.id === tid);
          if (found) this._openEditAppTimerModal(found);
        });
      });

      // Toggle switch on Roborock App schedule card
      sr.querySelectorAll('[data-app-timer-id]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const curOn = btn.getAttribute('data-app-timer-on') === '1';
          this._emit('hub-app-timer-toggle', {
            id: btn.getAttribute('data-app-timer-id'),
            kind: btn.getAttribute('data-app-timer-kind') || 'server',
            enabled: !curOn,
          });
        });
      });

      sr.querySelectorAll('[data-run-routine]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._emit('hub-routine-run', { id: Number(btn.getAttribute('data-run-routine')) });
        });
      });

      // Settings controls
      sr.querySelectorAll('[data-set-bool]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const setting = btn.getAttribute('data-set-bool');
          const next = btn.getAttribute('data-cur') !== '1';
          this._emit('hub-setting-update', { setting, value: next });
        });
      });
      sr.querySelectorAll('[data-set-val]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._emit('hub-setting-update', {
            setting: btn.getAttribute('data-set-val'),
            value: btn.getAttribute('data-val'),
          });
        });
      });
      sr.querySelectorAll('[data-smart-wash]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const key = btn.getAttribute('data-smart-wash');
          const choice = WASH_INTERVAL_CHOICES.find((c) => c.key === key);
          if (choice) {
            this._emit('hub-setting-update', {
              setting: 'smart_wash',
              by_room: choice.by_room,
              interval_sec: choice.interval_sec,
            });
          }
        });
      });

      const volSlider = sr.getElementById('volSlider');
      const volLbl = sr.getElementById('volValLbl');
      if (volSlider) {
        // Preview slider readout live while dragging; emit backend write only on release ('change')
        volSlider.addEventListener('input', () => {
          if (volLbl) volLbl.textContent = `${volSlider.value}%`;
        });
        volSlider.addEventListener('change', () => {
          this._emit('hub-setting-update', { setting: 'sound_volume', value: Number(volSlider.value) });
        });
      }

      const emitDnd = (enabledVal) => {
        const start = sr.getElementById('dndStart')?.value || '22:00';
        const end = sr.getElementById('dndEnd')?.value || '07:00';
        this._emit('hub-setting-update', { setting: 'dnd', enabled: enabledVal, start, end });
      };
      sr.getElementById('btnToggleDnd')?.addEventListener('click', () => {
        const cur = Boolean(this._state.settings && this._state.settings.dnd && this._state.settings.dnd.enabled);
        emitDnd(!cur);
      });
      sr.getElementById('btnSaveDnd')?.addEventListener('click', () => {
        const cur = Boolean(this._state.settings && this._state.settings.dnd && this._state.settings.dnd.enabled);
        emitDnd(cur);
      });

      const emitValley = (enabledVal) => {
        const start = sr.getElementById('valleyStart')?.value || '23:00';
        const end = sr.getElementById('valleyEnd')?.value || '07:00';
        this._emit('hub-setting-update', { setting: 'valley_timer', enabled: enabledVal, start, end });
      };
      sr.getElementById('btnToggleValley')?.addEventListener('click', () => {
        const cur = Boolean(this._state.settings && this._state.settings.valley_timer && this._state.settings.valley_timer.enabled);
        emitValley(!cur);
      });
      sr.getElementById('btnSaveValley')?.addEventListener('click', () => {
        const cur = Boolean(this._state.settings && this._state.settings.valley_timer && this._state.settings.valley_timer.enabled);
        emitValley(cur);
      });
    }
  }

  // === Global Registration ===

  window.HubCleaningSettings = { VERSION: CLEANING_SETTINGS_VER };
  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-cleaning-settings', HubCleaningSettings, CLEANING_SETTINGS_VER);
  } else if (!customElements.get('hub-cleaning-settings')) {
    customElements.define('hub-cleaning-settings', HubCleaningSettings);
  }
})();
