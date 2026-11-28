/**
 * Unified Roborock Fleet & Cleaning Hub Dashboard (custom:unified-cleaning-hub) — v46
 * Home Hub — Dual-Floor Roborock + RockDock Ultra Command Center
 *
 * Views & Controls:
 *   - Independent per-robot state for Downstairs and Upstairs vacuums, switchable
 *     via top tabs or horizontal shell swipe gestures
 *   - Per-robot sub-tabs: Map & Clean (interactive LiDAR room/zone selection,
 *     live 4s active position/PNG tracking, Silent Auto-Redock dock-glitch guard,
 *     multi-pass tuning, dock controls, tank diagnostics, consumables, stats),
 *     Schedules, and Settings
 *
 * Integrations & Submodules:
 *   - Lazy-loads `<hub-roborock-map>` and `<hub-cleaning-settings>` via
 *     `HubCore.loadScriptOnce` and bridges their custom events to `action=cleaning_hub`
 *     (`HubApi.get`) and HA `vacuum` / `switch` / `select` / `button` services
 *   - Core modules: HubCardBase, HubApi, HubCore
 */
class UnifiedCleaningHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle & Dual-Robot Configuration ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._initialized = false;
    this._cleaningHubVersion = 46;
    this._lastSignature = '';

    // Keep selections, zones, schedules, and map geometry keyed per robot so
    // switching floors never clobbers the other robot's in-progress state.
    this._activeRobot = 'downstairs'; // 'downstairs' | 'upstairs'
    this._activeTab = {
      downstairs: 'map', // 'map' | 'schedules' | 'settings'
      upstairs: 'map'
    };
    this._selectedRooms = {
      downstairs: new Set(),
      upstairs: new Set()
    };
    this._roomPasses = {
      downstairs: 1,
      upstairs: 1
    };
    this._mapMode = {
      downstairs: 'rooms', // 'rooms' | 'zones'
      upstairs: 'rooms'
    };
    this._activeZones = {
      downstairs: [],
      upstairs: []
    };
    this._activeZoneId = {
      downstairs: null,
      upstairs: null
    };
    this._savedZones = {
      downstairs: [],
      upstairs: []
    };
    this._schedules = {
      downstairs: [],
      upstairs: []
    };
    this._settingsData = {
      downstairs: null,
      upstairs: null
    };
    this._settingsLoading = {
      downstairs: false,
      upstairs: false
    };
    this._mapDataByRobot = {
      downstairs: null,
      upstairs: null
    };
    this._capabilitiesByRobot = {
      downstairs: { can_drain_water: false },
      upstairs: { can_drain_water: false }
    };
    this._dockGuardByRobot = {
      downstairs: { enabled: false, saved_volume: 90, redock_count: 0, last_redock_at: 0 },
      upstairs: { enabled: false, saved_volume: 90, redock_count: 0, last_redock_at: 0 }
    };
    this._dockGuardBusy = false;
    this._dockDrainArmed = false;
    this._dockDrainTimer = null;
    this._mapFetchInFlight = false;
    this._livePollTimer = null;
    this._livePollInFlight = false;
    this._liveRefreshing = false;
    this._liveImageUrlByRobot = {
      downstairs: '',
      upstairs: ''
    };
    this._liveUpdatedAtByRobot = {
      downstairs: 0,
      upstairs: 0
    };
    this._wasRobotActive = {
      downstairs: false,
      upstairs: false
    };
    this._lastMapEntityState = {
      downstairs: '',
      upstairs: ''
    };
    this._boundVisibilityChange = () => this._onVisibilityChange();

    // Collapsible expander states
    this._expanded = {
      rooms: true,
      modes: false,
      dock: false,
      consumables: false,
      stats: false
    };

    this._resizeObserver = null;
    this._boundUpdateLayout = () => this._updateLayoutMode();

    this._robots = {
      downstairs: {
        id: 'downstairs',
        name: 'Downstairs Roborock',
        shortName: 'Downstairs',
        model: 'Roborock a97 · RockDock Ultra (Dining Room)',
        vacuumEntity: 'vacuum.downstairs_roborock',
        mapImageEntity: 'image.downstairs_roborock_downstairs',
        selectedMapSelect: 'select.downstairs_roborock_selected_map',
        statusSensor: 'sensor.downstairs_roborock_status',
        batterySensor: 'sensor.downstairs_roborock_battery',
        currentRoomSensor: 'sensor.downstairs_roborock_current_room',
        progressSensor: 'sensor.downstairs_roborock_cleaning_progress',
        areaSensor: 'sensor.downstairs_roborock_cleaning_area',
        timeSensor: 'sensor.downstairs_roborock_cleaning_time',
        lastCleanBegin: 'sensor.downstairs_roborock_last_clean_begin',
        lastCleanEnd: 'sensor.downstairs_roborock_last_clean_end',
        totalAreaSensor: 'sensor.downstairs_roborock_total_cleaning_area',
        totalCountSensor: 'sensor.downstairs_roborock_total_cleaning_count',
        totalTimeSensor: 'sensor.downstairs_roborock_total_cleaning_time',
        vacuumErrorSensor: 'sensor.downstairs_roborock_vacuum_error',
        dockErrorSensor: 'sensor.downstairs_roborock_dock_dock_error',
        resolveDockErrorBtn: 'button.dining_room_downstairs_roborock_dock_resolve_dock_error',

        // Modes & Selects
        cleaningModeSelect: 'select.dining_room_downstairs_roborock_cleaning_mode',
        mopIntensitySelect: 'select.downstairs_roborock_mop_intensity',
        mopModeSelect: 'select.downstairs_roborock_mop_mode',
        dockEmptyModeSelect: 'select.downstairs_roborock_dock_empty_mode',

        // Active Dock Switches (Non-Deprecated replacements for binary_sensor.*_dock_mop_drying)
        mopWashingSwitch: 'switch.dining_room_downstairs_roborock_dock_mop_washing',
        dustEmptyingSwitch: 'switch.dining_room_downstairs_roborock_dock_dust_emptying',
        mopDryingSwitch: 'switch.dining_room_downstairs_roborock_dock_mop_drying',
        mopDryingTimeSensor: 'sensor.downstairs_roborock_dock_mop_drying_remaining_time',

        // Binary Diagnostics
        chargingBinary: 'binary_sensor.downstairs_roborock_charging',
        cleaningBinary: 'binary_sensor.downstairs_roborock_cleaning',
        cleanWaterProblem: 'binary_sensor.downstairs_roborock_dock_clean_water_box',
        cleaningFluidProblem: 'binary_sensor.downstairs_roborock_dock_cleaning_fluid',
        dirtyWaterProblem: 'binary_sensor.downstairs_roborock_dock_dirty_water_box',
        waterShortageProblem: 'binary_sensor.downstairs_roborock_water_shortage',
        mopAttachedBinary: 'binary_sensor.downstairs_roborock_mop_attached',
        waterBoxAttachedBinary: 'binary_sensor.downstairs_roborock_water_box_attached',

        // Settings
        volumeNumber: 'number.downstairs_roborock_volume',
        dndSwitch: 'switch.downstairs_roborock_do_not_disturb',
        dndBegin: 'time.downstairs_roborock_do_not_disturb_begin',
        dndEnd: 'time.downstairs_roborock_do_not_disturb_end',
        childLockSwitch: 'switch.downstairs_roborock_dock_child_lock',

        // Mapped Room Segments (from roborock.get_maps)
        rooms: [
          { id: 20, name: 'Kitchen', icon: '🍳' },
          { id: 19, name: 'Family Room', icon: '🛋️' },
          { id: 16, name: 'Dining Room', icon: '🍽️' },
          { id: 21, name: 'Living Room', icon: '🪑' },
          { id: 22, name: 'Hallway', icon: '🚪' },
          { id: 18, name: 'Laundry Room', icon: '🧺' },
          { id: 17, name: 'Downstairs Bath', icon: '🚿' }
        ],

        // Consumables & Reset Buttons
        consumables: [
          {
            label: 'Main Brush',
            sensor: 'sensor.downstairs_roborock_main_brush_time_left',
            unit: 's',
            maxHours: 300,
            resetBtn: 'button.downstairs_roborock_reset_main_brush_consumable'
          },
          {
            label: 'Side Brush',
            sensor: 'sensor.downstairs_roborock_side_brush_time_left',
            unit: 's',
            maxHours: 200,
            resetBtn: 'button.downstairs_roborock_reset_side_brush_consumable'
          },
          {
            label: 'Air Filter',
            sensor: 'sensor.downstairs_roborock_filter_time_left',
            unit: 's',
            maxHours: 150,
            resetBtn: 'button.downstairs_roborock_reset_air_filter_consumable'
          },
          {
            label: 'Sensors',
            sensor: 'sensor.downstairs_roborock_sensor_time_left',
            unit: 's',
            maxHours: 30,
            resetBtn: 'button.downstairs_roborock_reset_sensor_consumable'
          },
          {
            label: 'Dock Maint. Brush',
            sensor: 'sensor.downstairs_roborock_dock_maintenance_brush_time_left',
            unit: 'h',
            maxHours: 300,
            resetBtn: 'button.dining_room_downstairs_roborock_dock_reset_cleaning_brush_consumable'
          },
          {
            label: 'Dock Water Strainer',
            sensor: 'sensor.downstairs_roborock_dock_strainer_time_left',
            unit: 'h',
            maxHours: 150,
            resetBtn: 'button.dining_room_downstairs_roborock_dock_reset_strainer_consumable'
          }
        ]
      },

      upstairs: {
        id: 'upstairs',
        name: 'Upstairs Roborock',
        shortName: 'Upstairs',
        model: 'Roborock a70 · RockDock Ultra (Office)',
        vacuumEntity: 'vacuum.upstairs_roborock',
        mapImageEntity: 'image.upstairs_roborock_upstairs',
        selectedMapSelect: 'select.upstairs_roborock_selected_map',
        statusSensor: 'sensor.upstairs_roborock_status',
        batterySensor: 'sensor.upstairs_roborock_battery',
        currentRoomSensor: 'sensor.upstairs_roborock_current_room',
        progressSensor: 'sensor.upstairs_roborock_cleaning_progress',
        areaSensor: 'sensor.upstairs_roborock_cleaning_area',
        timeSensor: 'sensor.upstairs_roborock_cleaning_time',
        lastCleanBegin: 'sensor.upstairs_roborock_last_clean_begin',
        lastCleanEnd: 'sensor.upstairs_roborock_last_clean_end',
        totalAreaSensor: 'sensor.upstairs_roborock_total_cleaning_area',
        totalCountSensor: 'sensor.upstairs_roborock_total_cleaning_count',
        totalTimeSensor: 'sensor.upstairs_roborock_total_cleaning_time',
        vacuumErrorSensor: 'sensor.upstairs_roborock_vacuum_error',
        dockErrorSensor: 'sensor.upstairs_roborock_dock_dock_error',
        resolveDockErrorBtn: 'button.upstairs_roborock_dock_resolve_dock_error',

        // Modes & Selects
        cleaningModeSelect: 'select.office_upstairs_roborock_cleaning_mode',
        mopIntensitySelect: 'select.upstairs_roborock_mop_intensity',
        mopModeSelect: 'select.upstairs_roborock_mop_mode',
        dockEmptyModeSelect: 'select.upstairs_roborock_dock_empty_mode',

        // Active Dock Switches (Non-Deprecated replacements for binary_sensor.*_dock_mop_drying)
        mopWashingSwitch: 'switch.upstairs_roborock_dock_mop_washing',
        dustEmptyingSwitch: 'switch.upstairs_roborock_dock_dust_emptying',
        mopDryingSwitch: 'switch.upstairs_roborock_dock_mop_drying',
        mopDryingTimeSensor: 'sensor.upstairs_roborock_dock_mop_drying_remaining_time',

        // Binary Diagnostics
        chargingBinary: 'binary_sensor.upstairs_roborock_charging',
        cleaningBinary: 'binary_sensor.upstairs_roborock_cleaning',
        cleanWaterProblem: 'binary_sensor.upstairs_roborock_dock_clean_water_box',
        cleaningFluidProblem: 'binary_sensor.upstairs_roborock_dock_cleaning_fluid',
        dirtyWaterProblem: 'binary_sensor.upstairs_roborock_dock_dirty_water_box',
        waterShortageProblem: 'binary_sensor.upstairs_roborock_water_shortage',
        mopAttachedBinary: 'binary_sensor.upstairs_roborock_mop_attached',
        waterBoxAttachedBinary: 'binary_sensor.upstairs_roborock_water_box_attached',

        // Settings
        volumeNumber: 'number.upstairs_roborock_volume',
        dndSwitch: 'switch.upstairs_roborock_do_not_disturb',
        dndBegin: 'time.upstairs_roborock_do_not_disturb_begin',
        dndEnd: 'time.upstairs_roborock_do_not_disturb_end',
        childLockSwitch: 'switch.upstairs_roborock_dock_child_lock',

        // Mapped Room Segments (from roborock.get_maps)
        rooms: [
          { id: 23, name: 'Master Bedroom', icon: '🛏️' },
          { id: 16, name: 'Master Bathroom', icon: '🛁' },
          { id: 17, name: 'Office', icon: '💻' },
          { id: 22, name: 'Playroom', icon: '🎮' },
          { id: 21, name: "Girl's Room", icon: '🧸' },
          { id: 19, name: 'Guest Bedroom', icon: '🛌' },
          { id: 20, name: 'Upstairs Bath', icon: '🚿' },
          { id: 18, name: 'Upstairs Hallway', icon: '🚪' }
        ],

        // Consumables & Reset Buttons
        consumables: [
          {
            label: 'Main Brush',
            sensor: 'sensor.upstairs_roborock_main_brush_time_left',
            unit: 's',
            maxHours: 300,
            resetBtn: 'button.upstairs_roborock_reset_main_brush_consumable'
          },
          {
            label: 'Side Brush',
            sensor: 'sensor.upstairs_roborock_side_brush_time_left',
            unit: 's',
            maxHours: 200,
            resetBtn: 'button.upstairs_roborock_reset_side_brush_consumable'
          },
          {
            label: 'Air Filter',
            sensor: 'sensor.upstairs_roborock_filter_time_left',
            unit: 's',
            maxHours: 150,
            resetBtn: 'button.upstairs_roborock_reset_air_filter_consumable'
          },
          {
            label: 'Sensors',
            sensor: 'sensor.upstairs_roborock_sensor_time_left',
            unit: 's',
            maxHours: 30,
            resetBtn: 'button.upstairs_roborock_reset_sensor_consumable'
          },
          {
            label: 'Dock Maint. Brush',
            sensor: 'sensor.upstairs_roborock_dock_maintenance_brush_time_left',
            unit: 'h',
            maxHours: 300,
            resetBtn: 'button.upstairs_roborock_dock_reset_cleaning_brush_consumable'
          },
          {
            label: 'Dock Water Strainer',
            sensor: 'sensor.upstairs_roborock_dock_strainer_time_left',
            unit: 'h',
            maxHours: 150,
            resetBtn: 'button.upstairs_roborock_dock_reset_strainer_consumable'
          }
        ]
      }
    };

    this._prettyLabels = {
      vacuum: 'Vacuum Only',
      vac_and_mop: 'Vac & Mop',
      mop: 'Mop Only',
      smart_mode: 'Smart Plan',
      custom: 'Custom',
      quiet: 'Quiet',
      balanced: 'Balanced',
      turbo: 'Turbo',
      max: 'Max',
      max_plus: 'Max+',
      off: 'Off',
      mild: 'Mild',
      standard: 'Standard',
      intense: 'Intense',
      extreme: 'Extreme',
      deep: 'Deep',
      deep_plus: 'Deep+',
      fast: 'Fast',
      smart: 'Smart',
      light: 'Light'
    };
  }

  connectedCallback() {
    this._installPullToRefreshBlocker();
    this._bindResponsiveLayout(() => this._updateLayoutMode());
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._boundVisibilityChange);
    }
    void this._ensureCleaningModules();
    void this._fetchMapGeometry(false);
    this._ensureLivePollState();
  }

  disconnectedCallback() {
    this._unbindResponsiveLayout();
    this._stopLivePollLoop();
    this._disarmDockDrain();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._boundVisibilityChange);
    }
  }

  _disarmDockDrain() {
    this._dockDrainArmed = false;
    if (this._dockDrainTimer) {
      clearTimeout(this._dockDrainTimer);
      this._dockDrainTimer = null;
    }
  }

  // === Submodule Loading & Backend API Integration ===

  // Lazy-load the map canvas and settings/schedules custom elements once,
  // re-loading if an older cached submodule version is currently registered.
  async _ensureCleaningModules() {
    if (!window.HubCore || typeof window.HubCore.loadScriptOnce !== 'function') return;
    const tasks = [];
    if (!customElements.get('hub-roborock-map') || (window.HubRoborockMap?.VERSION || 0) < 3) {
      tasks.push(
        window.HubCore.loadScriptOnce('hub-cleaning-map-v3', '/local/hub/dashboards/cleaning/cleaning-map.js?v=3')
      );
    }
    if (!customElements.get('hub-cleaning-settings') || (window.HubCleaningSettings?.VERSION || 0) < 8) {
      tasks.push(
        window.HubCore.loadScriptOnce('hub-cleaning-settings-v8', '/local/hub/dashboards/cleaning/cleaning-settings.js?v=8')
      );
    }
    if (tasks.length) {
      try {
        await Promise.all(tasks);
        this._syncMapComponents();
        this._syncSettingsPanel();
      } catch (err) {
        console.warn('Failed loading cleaning submodules:', err);
      }
    }
  }

  _isRobotActivelyMoving(robotKey = null) {
    const rk = robotKey || this._activeRobot;
    const r = this._robots[rk];
    if (!r || !this._hass) return false;
    if (this._getState(r.cleaningBinary, 'off') === 'on') return true;
    const vacSt = String(this._getState(r.vacuumEntity, '')).toLowerCase();
    const statSt = String(this._getState(r.statusSensor, '')).toLowerCase();
    const activeSet = new Set([
      'cleaning', 'segment_cleaning', 'zoned_cleaning', 'spot_cleaning',
      'returning', 'returning_home', 'docking', 'going_to_target',
      'going_to_wash_the_mop', 'back_to_dock_washing_duster',
      'mapping', 'patrol', 'manual_mode', 'remote_control_active',
      'robot_status_mopping', 'clean_mop_cleaning', 'clean_mop_mopping',
      'segment_mopping', 'segment_clean_mop_cleaning', 'segment_clean_mop_mopping',
      'zoned_mopping', 'zoned_clean_mop_cleaning', 'zoned_clean_mop_mopping',
    ]);
    return activeSet.has(vacSt) || activeSet.has(statSt);
  }

  _canLivePoll() {
    if (!this.isConnected) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return (this._activeTab[this._activeRobot] || 'map') === 'map';
  }

  _stopLivePollLoop() {
    if (this._livePollTimer) {
      clearTimeout(this._livePollTimer);
      this._livePollTimer = null;
    }
  }

  _scheduleLivePoll(delayMs = 4000) {
    this._stopLivePollLoop();
    if (!this._canLivePoll()) return;
    if (!this._isRobotActivelyMoving(this._activeRobot)) return;
    const clamped = Math.max(2000, Math.min(25000, Number(delayMs) || 4000));
    this._livePollTimer = setTimeout(() => {
      this._livePollTimer = null;
      void this._pollLiveMap(false, true);
    }, clamped);
  }

  _ensureLivePollState(immediate = false) {
    if (!this._canLivePoll()) {
      this._stopLivePollLoop();
      return;
    }
    const rk = this._activeRobot;
    const isMoving = this._isRobotActivelyMoving(rk);
    if (isMoving) {
      if (immediate) {
        this._stopLivePollLoop();
        void this._pollLiveMap(false, true);
      } else if (!this._livePollTimer && !this._livePollInFlight) {
        this._scheduleLivePoll(1200);
      }
    } else {
      this._stopLivePollLoop();
    }
  }

  _onVisibilityChange() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this._stopLivePollLoop();
    } else {
      this._ensureLivePollState(true);
    }
  }

  async _pollLiveMap(force = false, allowRefresh = true) {
    if (this._livePollInFlight) return;
    if (!force && !this._canLivePoll()) return;
    const rk = this._activeRobot;
    this._livePollInFlight = true;
    if (force) {
      this._liveRefreshing = true;
      this._syncMapComponents();
    }
    let nextDelay = 4000;
    try {
      const params = {
        cmd: 'live_map',
        robot: rk,
        refresh: allowRefresh ? '1' : '0',
      };
      if (force) params.force = '1';
      let data = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        data = await window.HubApi.get('cleaning_hub', params, { nocache: true });
      } else {
        const qs = new URLSearchParams({ action: 'cleaning_hub', ...params, _ts: String(Date.now()) });
        const resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
        data = await resp.json();
      }
      if (data && data.ok) {
        if (!this._mapDataByRobot[rk]) {
          // Geometry not hydrated yet; trigger background geometry load while keeping live pose
          void this._fetchMapGeometry(false);
          this._mapDataByRobot[rk] = {
            available: !!data.available,
            width: data.width || 1000,
            height: data.height || 1000,
            vacuum: data.vacuum || null,
            charger: data.charger || null,
            rooms: [],
            entity_picture: data.entity_picture || '',
            live_image_url: data.image_url || '',
            updated_at: data.updated_at || Math.floor(Date.now() / 1000),
          };
        } else {
          const md = this._mapDataByRobot[rk];
          if (data.vacuum) md.vacuum = data.vacuum;
          if (data.charger) md.charger = data.charger;
          if (data.image_url) md.live_image_url = data.image_url;
          if (data.image_seq) md.image_seq = data.image_seq;
          if (data.updated_at) md.updated_at = data.updated_at;
        }
        if (data.image_url) {
          this._liveImageUrlByRobot[rk] = data.image_url;
        }
        this._liveUpdatedAtByRobot[rk] = data.updated_at || Math.floor(Date.now() / 1000);
        if (Number(data.next_poll_ms) > 0) {
          nextDelay = Number(data.next_poll_ms);
        }
        this._syncMapComponents();
      }
    } catch (err) {
      nextDelay = 12000;
      console.warn(`cleaning_hub live_map poll failed (${rk}):`, err);
    } finally {
      this._livePollInFlight = false;
      if (this._liveRefreshing) {
        this._liveRefreshing = false;
        this._syncMapComponents();
      }
      if (this._canLivePoll() && this._isRobotActivelyMoving(this._activeRobot)) {
        this._scheduleLivePoll(nextDelay);
      }
    }
  }

  // Fetch calibrated LiDAR floorplan geometry, saved zones, and schedules for
  // both robots from `cleaning_hub` (deduplicated via `_mapFetchInFlight`).
  async _fetchMapGeometry(force = false) {
    if (this._mapFetchInFlight) return;
    this._mapFetchInFlight = true;
    try {
      const params = force ? { cmd: 'status', force: '1' } : { cmd: 'status' };
      let data = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        data = await window.HubApi.get('cleaning_hub', params, { nocache: true });
      } else {
        const qs = force ? '&force=1' : '';
        const resp = await fetch(`/api/home_hub/status?action=cleaning_hub&cmd=status${qs}&_ts=${Date.now()}`);
        data = await resp.json();
      }
      if (data && data.ok) {
        if (data.maps) {
          this._mapDataByRobot.downstairs = data.maps.downstairs || this._mapDataByRobot.downstairs;
          this._mapDataByRobot.upstairs = data.maps.upstairs || this._mapDataByRobot.upstairs;
        }
        if (data.capabilities) {
          if (data.capabilities.downstairs) this._capabilitiesByRobot.downstairs = data.capabilities.downstairs;
          if (data.capabilities.upstairs) this._capabilitiesByRobot.upstairs = data.capabilities.upstairs;
        }
        if (data.dock_guard) {
          if (data.dock_guard.downstairs) this._dockGuardByRobot.downstairs = data.dock_guard.downstairs;
          if (data.dock_guard.upstairs) this._dockGuardByRobot.upstairs = data.dock_guard.upstairs;
        }
        if (data.saved_zones) {
          this._savedZones.downstairs = Array.isArray(data.saved_zones.downstairs) ? data.saved_zones.downstairs : [];
          this._savedZones.upstairs = Array.isArray(data.saved_zones.upstairs) ? data.saved_zones.upstairs : [];
        }
        if (data.schedules) {
          this._schedules.downstairs = Array.isArray(data.schedules.downstairs) ? data.schedules.downstairs : [];
          this._schedules.upstairs = Array.isArray(data.schedules.upstairs) ? data.schedules.upstairs : [];
        }
        this._lastSignature = '';
        this._updateUI();
      }
    } catch (err) {
      console.warn('cleaning_hub map fetch failed:', err);
    } finally {
      this._mapFetchInFlight = false;
    }
  }

  async _fetchRobotSettings(robotKey = null) {
    const rk = robotKey || this._activeRobot;
    if (this._settingsLoading[rk]) return;
    this._settingsLoading[rk] = true;
    this._syncSettingsPanel();
    try {
      let data = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        data = await window.HubApi.get('cleaning_hub', { cmd: 'settings', robot: rk }, { nocache: true });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=cleaning_hub&cmd=settings&robot=${rk}&_ts=${Date.now()}`);
        data = await resp.json();
      }
      if (data && data.ok) {
        this._settingsData[rk] = data;
        if (data.settings && typeof data.settings.can_drain_water === 'boolean') {
          this._capabilitiesByRobot[rk] = {
            ...(this._capabilitiesByRobot[rk] || {}),
            can_drain_water: data.settings.can_drain_water,
          };
        }
        if (data.settings && data.settings.dock_guard) {
          this._dockGuardByRobot[rk] = data.settings.dock_guard;
        }
        if (Array.isArray(data.schedules)) this._schedules[rk] = data.schedules;
        if (Array.isArray(data.saved_zones)) this._savedZones[rk] = data.saved_zones;
      }
    } catch (err) {
      console.warn(`cleaning_hub settings fetch failed (${rk}):`, err);
    } finally {
      this._settingsLoading[rk] = false;
      this._lastSignature = '';
      this._updateUI();
    }
  }

  // Route cleaning mutations over GET query params (`action=cleaning_hub`)
  // because the Home Hub status view only registers GET handlers at HA boot.
  async _callCleaningPost(cmd, payload = {}) {
    const rk = this._activeRobot;
    const body = { ...payload, cmd, robot: rk };
    const encoded = JSON.stringify(body);
    if (window.HubApi && typeof window.HubApi.get === 'function') {
      return window.HubApi.get('cleaning_hub', { cmd, robot: rk, data: encoded }, { nocache: true });
    }
    const qs = new URLSearchParams({
      action: 'cleaning_hub',
      cmd,
      robot: rk,
      data: encoded,
      _ts: String(Date.now()),
    });
    const resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
    return resp.json();
  }

  _setVacTab(tab) {
    if (tab !== 'map' && tab !== 'schedules' && tab !== 'settings') return;
    const rk = this._activeRobot;
    this._activeTab[rk] = tab;
    if (tab === 'schedules' || tab === 'settings') {
      this._stopLivePollLoop();
      void this._fetchRobotSettings(rk);
    } else {
      this._ensureLivePollState(true);
    }
    this._lastSignature = '';
    this._updateUI();
  }

  // === Responsive Layout, HA State & Change Signature ===

  // Select one of four layout classes based on host width and viewport height
  // to balance map height against side-by-side expanders across phone/wall views.
  _updateLayoutMode() {
    if (!this.shadowRoot) return;
    const shell = this.shadowRoot.getElementById('cleaningShell');
    if (!shell) return;

    const hostWidth = this.getBoundingClientRect().width || window.innerWidth;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isLandscapeViewport = vw > vh;

    shell.classList.remove('mode-portrait', 'mode-phone-landscape', 'mode-wide', 'mode-ultrawide');

    if (isLandscapeViewport && vh <= 540 && hostWidth >= 460) {
      shell.classList.add('mode-phone-landscape');
    } else if (hostWidth >= 1020 && vh > 540) {
      shell.classList.add('mode-ultrawide');
    } else if (hostWidth >= 640) {
      shell.classList.add('mode-wide');
    } else {
      shell.classList.add('mode-portrait');
    }
  }

  setConfig(config) {
    this._config = config || {};
    if (this._config.default_robot && this._robots[this._config.default_robot]) {
      this._activeRobot = this._config.default_robot;
    }
  }

  set hass(hass) {
    this._hass = hass;
    const sig = this._computeSignature(hass);
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
      this._updateLayoutMode();
    }

    // Track HA map image timestamp changes and active->idle transitions for the viewed robot
    const rk = this._activeRobot;
    const r = this._robots[rk];
    if (r && hass && hass.states) {
      const imgState = (hass.states[r.mapImageEntity] && hass.states[r.mapImageEntity].state) || '';
      const prevImgState = this._lastMapEntityState[rk] || '';
      if (imgState && imgState !== prevImgState) {
        this._lastMapEntityState[rk] = imgState;
        if (prevImgState && this._canLivePoll()) {
          void this._pollLiveMap(false, false);
        }
      }
      const isMovingNow = this._isRobotActivelyMoving(rk);
      const wasMoving = !!this._wasRobotActive[rk];
      this._wasRobotActive[rk] = isMovingNow;
      if (isMovingNow && !wasMoving) {
        this._ensureLivePollState(true);
      } else if (isMovingNow && !this._livePollTimer && !this._livePollInFlight) {
        this._ensureLivePollState(false);
      } else if (!isMovingNow && wasMoving) {
        this._stopLivePollLoop();
        if (this._canLivePoll()) {
          this._livePollTimer = setTimeout(() => {
            this._livePollTimer = null;
            void this._pollLiveMap(false, false);
          }, 3000);
        }
      }
    }

    if (sig !== this._lastSignature) {
      this._lastSignature = sig;
      this._updateUI();
    }
  }

  _getState(entityId, fallback = '') {
    if (!this._hass || !entityId || !this._hass.states[entityId]) return fallback;
    return this._hass.states[entityId].state;
  }

  _getAttr(entityId, attr, fallback = null) {
    if (!this._hass || !entityId || !this._hass.states[entityId]) return fallback;
    const a = this._hass.states[entityId].attributes;
    return a && a[attr] !== undefined ? a[attr] : fallback;
  }

  // Hash UI selections plus all watched entities across both robots so unrelated
  // Home Assistant state updates do not trigger full DOM re-renders.
  _computeSignature(hass) {
    const parts = [
      this._activeRobot,
      this._activeTab.downstairs,
      this._activeTab.upstairs,
      JSON.stringify(this._expanded),
      Array.from(this._selectedRooms.downstairs).join(','),
      Array.from(this._selectedRooms.upstairs).join(','),
      this._roomPasses.downstairs,
      this._roomPasses.upstairs,
      this._mapMode.downstairs,
      this._mapMode.upstairs,
      (this._activeZones.downstairs || []).length,
      (this._activeZones.upstairs || []).length,
      (this._savedZones.downstairs || []).length,
      (this._savedZones.upstairs || []).length,
      (this._schedules.downstairs || []).length,
      (this._schedules.upstairs || []).length,
      this._mapDataByRobot.downstairs?.updated_at || 0,
      this._mapDataByRobot.upstairs?.updated_at || 0
    ];
    for (const key of ['downstairs', 'upstairs']) {
      const r = this._robots[key];
      const entities = [
        r.vacuumEntity, r.mapImageEntity, r.statusSensor, r.batterySensor,
        r.currentRoomSensor, r.progressSensor, r.areaSensor, r.timeSensor,
        r.lastCleanEnd, r.totalAreaSensor, r.totalCountSensor, r.totalTimeSensor,
        r.vacuumErrorSensor, r.dockErrorSensor, r.cleaningModeSelect,
        r.mopIntensitySelect, r.mopModeSelect, r.dockEmptyModeSelect,
        r.mopWashingSwitch, r.dustEmptyingSwitch, r.mopDryingSwitch,
        r.mopDryingTimeSensor, r.cleanWaterProblem, r.cleaningFluidProblem,
        r.dirtyWaterProblem, r.waterShortageProblem, r.mopAttachedBinary,
        r.waterBoxAttachedBinary, r.volumeNumber, r.dndSwitch, r.childLockSwitch,
        ...r.consumables.map((c) => c.sensor)
      ];
      for (const eid of entities) {
        const st = hass.states[eid];
        if (st) {
          parts.push(`${eid}:${st.state}:${st.attributes.fan_speed || ''}:${st.attributes.entity_picture || ''}`);
        }
      }
    }
    return parts.join('|');
  }

  // === Robot Selection, Room/Zone State & Saved Zones ===

  _toggleExpander(sectionKey) {
    this._expanded[sectionKey] = !this._expanded[sectionKey];
    this._lastSignature = '';
    this._updateUI();
  }

  _showToast(msg, tone = 'info') {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone, duration: 5000 });
    }
  }

  _selectRobot(key) {
    if (!this._robots[key]) return;
    this._activeRobot = key;
    this._disarmDockDrain();
    const tab = this._activeTab[key] || 'map';
    if ((tab === 'schedules' || tab === 'settings') && !this._settingsData[key]) {
      this._stopLivePollLoop();
      void this._fetchRobotSettings(key);
    } else if (tab === 'map') {
      this._ensureLivePollState(true);
    }
    this._lastSignature = '';
    this._updateUI();
  }

  _toggleRoomSelection(roomId) {
    const set = this._selectedRooms[this._activeRobot];
    if (set.has(roomId)) {
      set.delete(roomId);
    } else {
      set.add(roomId);
    }
    this._lastSignature = '';
    this._updateUI();
  }

  _selectAllRooms() {
    const r = this._robots[this._activeRobot];
    const set = this._selectedRooms[this._activeRobot];
    if (set.size === r.rooms.length) {
      set.clear();
    } else {
      r.rooms.forEach((rm) => set.add(rm.id));
    }
    this._lastSignature = '';
    this._updateUI();
  }

  _setMapMode(mode) {
    if (mode !== 'rooms' && mode !== 'zones') return;
    this._mapMode[this._activeRobot] = mode;
    this._lastSignature = '';
    this._updateUI();
  }

  _setRoomPasses(passes) {
    const clean = Math.max(1, Math.min(3, Number(passes) || 1));
    this._roomPasses[this._activeRobot] = clean;
    for (const z of this._activeZones[this._activeRobot] || []) {
      z.passes = clean;
    }
    this._lastSignature = '';
    this._updateUI();
  }

  _clearActiveZones() {
    this._activeZones[this._activeRobot] = [];
    this._activeZoneId[this._activeRobot] = null;
    this._lastSignature = '';
    this._updateUI();
  }

  _addZoneOnMap(targetMapEl = null) {
    const mapEl = targetMapEl || (this.shadowRoot && this.shadowRoot.getElementById('roborockMap'));
    if (mapEl && typeof mapEl.addDefaultZone === 'function') {
      mapEl.addDefaultZone();
    }
  }

  // Convert a saved zone's vacuum-millimeter rect into map image pixels using
  // the floor's calibrated transform and push it onto the active map overlay.
  _loadSavedZone(zoneObj) {
    const rk = this._activeRobot;
    const md = this._mapDataByRobot[rk];
    const cal = md && md.calibration;
    if (!cal || !window.HubRoborockMap) {
      this._showToast('Map calibration is still loading — try again in a moment.');
      return;
    }
    const zones = this._activeZones[rk];
    if (zones.length >= window.HubRoborockMap.MAX_ZONES) {
      this._showToast(`Maximum ${window.HubRoborockMap.MAX_ZONES} zones at once.`);
      return;
    }
    const imgRect = window.HubRoborockMap.vacRectToImgRect(zoneObj.rect, cal);
    if (!imgRect) return;
    this._zoneSeq = (this._zoneSeq || 0) + 1;
    const id = `zn_${Date.now().toString(36)}_${this._zoneSeq.toString(36)}`;
    zones.push({
      id,
      name: zoneObj.name || 'Saved Zone',
      x0: imgRect.x0,
      y0: imgRect.y0,
      x1: imgRect.x1,
      y1: imgRect.y1,
      passes: zoneObj.passes || this._roomPasses[rk] || 1,
    });
    this._activeZoneId[rk] = id;
    this._mapMode[rk] = 'zones';
    this._lastSignature = '';
    this._updateUI();
  }

  // Project the active drawn map box back into vacuum coordinates and persist it
  // as a named favorite zone via `cleaning_hub`.
  async _saveActiveZone() {
    const rk = this._activeRobot;
    const zones = this._activeZones[rk] || [];
    const active = zones.find((z) => z.id === this._activeZoneId[rk]) || zones[zones.length - 1];
    if (!active) {
      this._showToast('Add or draw a zone on the map first.');
      return;
    }
    const md = this._mapDataByRobot[rk];
    const cal = md && md.calibration;
    if (!cal || !window.HubRoborockMap) {
      this._showToast('Map calibration is not ready yet.');
      return;
    }
    const vacRect = window.HubRoborockMap.imgRectToVacRect(active, cal);
    if (!vacRect) {
      this._showToast('Zone is too small to save.');
      return;
    }
    const suggested = active.name && !/^Zone \d+$/.test(active.name) ? active.name : 'Under Dining Table';
    const label = window.prompt('Name this favorite cleaning zone:', suggested);
    if (!label || !label.trim()) return;
    const cleanName = label.trim().slice(0, 40);
    active.name = cleanName;
    try {
      const res = await this._callCleaningPost('save_zone', {
        name: cleanName,
        rect: vacRect,
        passes: this._roomPasses[rk] || 1,
      });
      if (res && res.ok) {
        this._savedZones[rk] = res.saved_zones || this._savedZones[rk];
        this._showToast(`⭐ Saved zone "${cleanName}"`);
        this._lastSignature = '';
        this._updateUI();
      } else {
        this._showToast((res && res.error) || 'Failed to save zone.', 'error');
      }
    } catch (err) {
      this._showToast(`Failed to save zone: ${err.message || err}`, 'error');
    }
  }

  async _deleteSavedZone(zoneId) {
    const rk = this._activeRobot;
    try {
      let res = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        res = await window.HubApi.get('cleaning_hub', { cmd: 'delete_zone', robot: rk, id: zoneId }, { nocache: true });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=cleaning_hub&cmd=delete_zone&robot=${rk}&id=${encodeURIComponent(zoneId)}`);
        res = await resp.json();
      }
      if (res && res.ok) {
        this._savedZones[rk] = res.saved_zones || [];
        this._showToast('Removed saved zone.');
        this._lastSignature = '';
        this._updateUI();
      }
    } catch (err) {
      this._showToast('Could not remove saved zone.', 'error');
    }
  }

  // Convert active zone boxes to Roborock `[x0, y0, x1, y1, repeats]` tuples,
  // skipping degenerate (<100mm) rectangles, and dispatch `app_zoned_clean`.
  _startSelectedZonesClean() {
    if (!this._hass) return;
    const rk = this._activeRobot;
    const r = this._robots[rk];
    const zones = this._activeZones[rk] || [];
    if (!zones.length) {
      this._showToast('Draw a zone on the map or tap "+ Add Zone" first.');
      return;
    }
    const md = this._mapDataByRobot[rk];
    const cal = md && md.calibration;
    if (!cal || !window.HubRoborockMap) {
      this._showToast('Map calibration unavailable — tap refresh and try again.', 'error');
      return;
    }
    const repeats = this._roomPasses[rk] || 1;
    const params = [];
    for (const z of zones) {
      const vr = window.HubRoborockMap.imgRectToVacRect(z, cal);
      if (vr && vr[2] - vr[0] >= 100 && vr[3] - vr[1] >= 100) {
        params.push([vr[0], vr[1], vr[2], vr[3], repeats]);
      }
    }
    if (!params.length) {
      this._showToast('Selected zone is too small to clean.');
      return;
    }
    this._showToast(`▶ Dispatching ${r.shortName} Roborock to ${params.length} zone${params.length > 1 ? 's' : ''} (${repeats}×)`);
    this._hass.callService('vacuum', 'send_command', {
      entity_id: r.vacuumEntity,
      command: 'app_zoned_clean',
      params
    });
  }

  _handlePrimaryCleanAction() {
    const rk = this._activeRobot;
    const mode = this._mapMode[rk] || 'rooms';
    if (mode === 'zones') {
      this._startSelectedZonesClean();
      return;
    }
    this._startSelectedRoomsClean();
  }

  // === Submodule Event Wiring & Prop Sync ===

  // Attach `<hub-roborock-map>` event listeners once (`_hubBound` guard).
  _bindMapEvents(mapEl) {
    if (!mapEl || mapEl._hubBound) return;
    mapEl._hubBound = true;
    mapEl.addEventListener('hub-room-toggle', (e) => {
      const roomId = Number(e.detail && e.detail.roomId);
      if (!Number.isFinite(roomId)) return;
      this._toggleRoomSelection(roomId);
    });
    mapEl.addEventListener('hub-zones-change', (e) => {
      const rk = this._activeRobot;
      this._activeZones[rk] = Array.isArray(e.detail && e.detail.zones) ? e.detail.zones : [];
      this._activeZoneId[rk] = (e.detail && e.detail.activeZoneId) || null;
      this._lastSignature = '';
      this._updateUI();
    });
    mapEl.addEventListener('hub-map-toast', (e) => {
      if (e.detail && e.detail.message) this._showToast(e.detail.message);
    });
    mapEl.addEventListener('hub-live-refresh', () => {
      void this._pollLiveMap(true, true);
    });
  }

  // Attach `<hub-cleaning-settings>` event listeners once (`_hubBound` guard)
  // and forward schedule, app-timer, routine, and setting mutations to backend.
  _bindSettingsEvents(settingsEl) {
    if (!settingsEl || settingsEl._hubBound) return;
    settingsEl._hubBound = true;

    settingsEl.addEventListener('hub-settings-refresh', () => {
      void this._fetchRobotSettings(this._activeRobot);
    });

    settingsEl.addEventListener('hub-map-refresh', () => {
      this._showToast('🔄 Refreshing live Roborock floorplan geometry...');
      void this._fetchMapGeometry(true);
    });

    settingsEl.addEventListener('hub-drain-water', () => {
      void this._drainRobotWater();
    });

    settingsEl.addEventListener('hub-setting-update', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('set_setting', e.detail || {});
        if (res && res.ok) {
          this._settingsData[rk] = res;
          if (res.settings && res.settings.dock_guard) {
            this._dockGuardByRobot[rk] = res.settings.dock_guard;
          }
          if (res.message) this._showToast(`✓ ${res.message}`);
          this._lastSignature = '';
          this._updateUI();
        } else {
          this._showToast((res && res.error) || 'Could not update setting.', 'error');
        }
      } catch (err) {
        this._showToast(`Setting update failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-app-timer-toggle', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('toggle_app_timer', e.detail || {});
        if (res && res.ok) {
          this._settingsData[rk] = res;
          if (res.message) this._showToast(`✓ ${res.message}`);
          this._lastSignature = '';
          this._updateUI();
        } else {
          this._showToast((res && res.error) || 'Could not update schedule.', 'error');
        }
      } catch (err) {
        this._showToast(`Schedule update failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-app-timer-delete', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('delete_app_timer', e.detail || {});
        if (res && res.ok) {
          this._settingsData[rk] = res;
          if (res.message) this._showToast(`✓ ${res.message}`);
          this._lastSignature = '';
          this._updateUI();
        } else {
          this._showToast((res && res.error) || 'Could not delete schedule from robot.', 'error');
        }
      } catch (err) {
        this._showToast(`Delete failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-app-timer-run', async (e) => {
      try {
        const res = await this._callCleaningPost('run_app_timer', e.detail || {});
        if (res && res.ok) this._showToast(`▶ ${res.message || 'Started Roborock schedule'}`);
        else this._showToast((res && res.error) || 'Could not start schedule.', 'error');
      } catch (err) {
        this._showToast(`Run failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-routine-run', async (e) => {
      try {
        const res = await this._callCleaningPost('run_routine', e.detail || {});
        if (res && res.ok) this._showToast(`▶ ${res.message || 'Started routine'}`);
        else this._showToast((res && res.error) || 'Could not start routine.', 'error');
      } catch (err) {
        this._showToast(`Routine failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-schedule-save', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('save_schedule', e.detail || {});
        if (res && res.ok) {
          this._schedules[rk] = res.schedules || [];
          this._settingsData[rk] = res;
          this._showToast(`✓ Saved schedule "${(res.schedule && res.schedule.name) || 'Schedule'}"`);
          this._lastSignature = '';
          this._updateUI();
        } else {
          this._showToast((res && res.error) || 'Could not save schedule.', 'error');
        }
      } catch (err) {
        this._showToast(`Save schedule failed: ${err.message || err}`, 'error');
      }
    });

    settingsEl.addEventListener('hub-schedule-toggle', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('toggle_schedule', e.detail || {});
        if (res && res.ok) {
          this._schedules[rk] = res.schedules || [];
          if (this._settingsData[rk]) this._settingsData[rk].schedules = this._schedules[rk];
          this._lastSignature = '';
          this._updateUI();
        }
      } catch (err) {
        this._showToast('Could not toggle schedule.', 'error');
      }
    });

    settingsEl.addEventListener('hub-schedule-delete', async (e) => {
      const rk = this._activeRobot;
      try {
        const res = await this._callCleaningPost('delete_schedule', e.detail || {});
        if (res && res.ok) {
          this._schedules[rk] = res.schedules || [];
          if (this._settingsData[rk]) this._settingsData[rk].schedules = this._schedules[rk];
          this._showToast('Deleted schedule.');
          this._lastSignature = '';
          this._updateUI();
        }
      } catch (err) {
        this._showToast('Could not delete schedule.', 'error');
      }
    });

    settingsEl.addEventListener('hub-schedule-run', async (e) => {
      try {
        const res = await this._callCleaningPost('run_schedule', e.detail || {});
        if (res && res.ok) this._showToast(`▶ ${res.message || 'Schedule started'}`);
        else this._showToast((res && res.error) || 'Could not run schedule.', 'error');
      } catch (err) {
        this._showToast(`Schedule run failed: ${err.message || err}`, 'error');
      }
    });
  }

  _syncSettingsPanel() {
    const el = this.shadowRoot && this.shadowRoot.getElementById('cleaningSettings');
    if (!el || typeof el.setState !== 'function') return;
    const rk = this._activeRobot;
    const r = this._robots[rk];
    const sd = this._settingsData[rk];
    const tab = this._activeTab[rk] || 'map';
    el.setState({
      view: tab === 'schedules' ? 'schedules' : 'settings',
      robotKey: rk,
      robotName: r.name,
      rooms: r.rooms,
      savedZones: this._savedZones[rk] || [],
      settings: (sd && sd.settings) || null,
      schedules: this._schedules[rk] || (sd && sd.schedules) || [],
      appTimers: (sd && sd.app_timers) || [],
      routines: (sd && sd.routines) || [],
      loading: !!this._settingsLoading[rk],
    });
  }

  _getPrimaryCtaLabel() {
    const rk = this._activeRobot;
    const mode = this._mapMode[rk] || 'rooms';
    const passes = this._roomPasses[rk] || 1;
    if (mode === 'zones') {
      const n = (this._activeZones[rk] || []).length;
      return n > 0 ? `▶ Clean ${n} ${n === 1 ? 'Zone' : 'Zones'} (${passes}×)` : '▶ Draw Zone to Clean';
    }
    const n = this._selectedRooms[rk].size;
    return n > 0 ? `▶ Clean ${n} ${n === 1 ? 'Room' : 'Rooms'} (${passes}×)` : '▶ Tap Rooms to Clean';
  }

  // Push live vacuum telemetry, tank status, room selections, and drawn zones
  // into the `<hub-roborock-map>` submodule.
  _syncMapComponents() {
    if (!this._hass || !this._initialized) return;
    const rk = this._activeRobot;
    const r = this._robots[rk];
    const md = this._mapDataByRobot[rk];
    const mapPic = this._getAttr(r.mapImageEntity, 'entity_picture', '') || (md && md.entity_picture) || '';
    const mapImgState = this._getState(r.mapImageEntity, '');
    const liveImgUrl = this._liveImageUrlByRobot[rk] || (md && md.live_image_url) || mapPic;
    const statusStr = this._getState(r.statusSensor, 'charging').replace(/_/g, ' ').toUpperCase();
    const curRoomStr = this._getState(r.currentRoomSensor, 'Dock');
    const areaVal = Number(this._getState(r.areaSensor, 0)).toFixed(1);
    const timeMins = Math.round(Number(this._getState(r.timeSensor, 0)) / 60);
    const progVal = this._getState(r.progressSensor, 0);
    const isCleaning = this._isRobotActivelyMoving(rk);
    const mopAtt = this._getState(r.mopAttachedBinary, 'on') === 'on';
    const wbAtt = this._getState(r.waterBoxAttachedBinary, 'on') === 'on';
    const dockErr = this._getState(r.dockErrorSensor, 'ok');
    const cleanWaterEmpty = this._getState(r.cleanWaterProblem, 'off') === 'on';
    const dirtyFull = this._getState(r.dirtyWaterProblem, 'off') === 'on';
    const waterShort = this._getState(r.waterShortageProblem, 'off') === 'on';
    const hasWaterIssue = cleanWaterEmpty || dirtyFull || waterShort || dockErr === 'water_empty' || !wbAtt;

    let tankShortStatus = '💧 Tanks OK';
    if (!wbAtt) tankShortStatus = '⚠️ Tank Removed';
    else if (cleanWaterEmpty || dockErr === 'water_empty') tankShortStatus = '⚠️ Water Empty';
    else if (dirtyFull) tankShortStatus = '⚠️ Dirty Full';
    else if (waterShort) tankShortStatus = '⚠️ Water Low';

    const payload = {
      robotKey: rk,
      imageUrl: liveImgUrl,
      imageVersion: mapImgState,
      mapData: md,
      mode: this._mapMode[rk] === 'zones' ? 'zones' : 'rooms',
      selectedRooms: Array.from(this._selectedRooms[rk]),
      zones: this._activeZones[rk] || [],
      activeZoneId: this._activeZoneId[rk] || null,
      passes: this._roomPasses[rk] || 1,
      isCleaning,
      liveActive: isCleaning,
      liveUpdatedAt: this._liveUpdatedAtByRobot[rk] || (md && md.updated_at) || 0,
      liveRefreshing: !!this._liveRefreshing,
      statusText: `● ${statusStr}`,
      currentRoomText: `📍 ${curRoomStr}`,
      sessionText: `${areaVal} m² · ${timeMins} min${Number(progVal) > 0 ? ` · ${progVal}%` : ''}`,
      hardwareText: `${tankShortStatus} · ${mopAtt ? '🧽 Mop On' : '⚠️ No Mop'}`,
      hasWaterIssue,
    };

    const inlineMap = this.shadowRoot && this.shadowRoot.getElementById('roborockMap');
    if (inlineMap && typeof inlineMap.setState === 'function') {
      inlineMap.setState(payload);
    }
  }

  // === Vacuum & Dock Service Dispatchers ===

  // Dispatch `app_segment_clean` (Roborock firmware expects a flat segment ID
  // array for 1x pass and `[{ segments, repeat }]` for multi-pass runs).
  _startSelectedRoomsClean() {
    if (!this._hass) return;
    const r = this._robots[this._activeRobot];
    const segments = Array.from(this._selectedRooms[this._activeRobot]);
    if (segments.length === 0) {
      this._showToast('Select one or more rooms to clean.');
      return;
    }
    const repeats = this._roomPasses[this._activeRobot] || 1;
    const roomNames = r.rooms.filter((rm) => segments.includes(rm.id)).map((rm) => rm.name).join(', ');
    this._showToast(`▶ Dispatching ${r.shortName} Roborock to: ${roomNames} (${repeats}×)`);

    const params = repeats > 1 ? [{ segments, repeat: repeats }] : segments;
    this._hass.callService('vacuum', 'send_command', {
      entity_id: r.vacuumEntity,
      command: 'app_segment_clean',
      params
    });
  }

  _isVacuumPaused(robotKey = null) {
    const rk = robotKey || this._activeRobot;
    const r = this._robots[rk];
    if (!r) return false;
    const vacState = String(this._getState(r.vacuumEntity, '')).toLowerCase();
    const statusState = String(this._getState(r.statusSensor, '')).toLowerCase();
    return vacState === 'paused' || statusState === 'paused';
  }

  // Prefer backend `cleaning_hub&cmd=resume` so paused segment/zone jobs resume
  // cleanly instead of restarting a full clean, falling back to `vacuum.start`.
  async _resumeVacuum() {
    if (!this._hass) return;
    const r = this._robots[this._activeRobot];
    this._showToast(`▶ Resuming ${r.shortName} Roborock...`);
    try {
      const res = await this._callCleaningPost('resume', {});
      if (res && res.ok) {
        if (res.message) this._showToast(`▶ ${r.shortName}: ${res.message}`);
        return;
      }
    } catch (_) {
      // Fall back to standard HA vacuum.start service
    }
    this._hass.callService('vacuum', 'start', {
      entity_id: r.vacuumEntity
    });
  }

  async _toggleDockGuard() {
    if (this._dockGuardBusy) return;
    const rk = this._activeRobot;
    const cur = Boolean(this._dockGuardByRobot[rk] && this._dockGuardByRobot[rk].enabled);
    const next = !cur;
    this._dockGuardBusy = true;
    try {
      const res = await this._callCleaningPost('set_dock_guard', { enabled: next });
      if (res && res.ok) {
        if (res.dock_guard) {
          if (res.dock_guard.downstairs) this._dockGuardByRobot.downstairs = res.dock_guard.downstairs;
          if (res.dock_guard.upstairs) this._dockGuardByRobot.upstairs = res.dock_guard.upstairs;
        }
        if (this._settingsData[rk] && this._settingsData[rk].settings) {
          this._settingsData[rk].settings.dock_guard = this._dockGuardByRobot[rk];
        }
        this._showToast(`✓ ${res.message || `Silent Auto-Redock ${next ? 'ON' : 'OFF'}`}`);
        this._lastSignature = '';
        this._updateUI();
      } else {
        this._showToast((res && res.error) || 'Could not toggle Silent Auto-Redock.', 'error');
      }
    } catch (err) {
      this._showToast(`Silent Auto-Redock failed: ${err.message || err}`, 'error');
    } finally {
      this._dockGuardBusy = false;
    }
  }

  async _drainRobotWater() {
    const rk = this._activeRobot;
    const r = this._robots[rk];
    this._showToast(`🚰 Sending drain water command to ${r ? r.shortName : rk} Roborock...`);
    try {
      const res = await this._callCleaningPost('drain_water', {});
      if (res && res.ok) {
        this._showToast(`✓ ${res.message || 'Started draining water into dirty tank'}`);
      } else {
        this._showToast((res && res.error) || 'Could not drain water.', 'error');
      }
    } catch (err) {
      this._showToast(`Drain water failed: ${err.message || err}`, 'error');
    }
  }

  _vacuumAction(service) {
    if (!this._hass) return;
    const r = this._robots[this._activeRobot];
    this._showToast(`▶ ${r.shortName} Roborock: ${service.replace(/_/g, ' ')}`);
    this._hass.callService('vacuum', service, {
      entity_id: r.vacuumEntity
    });
  }

  _toggleSwitch(entityId, label) {
    if (!this._hass || !entityId) return;
    const cur = this._getState(entityId, 'off') === 'on';
    this._showToast(`${cur ? '⏹ Stopping' : '▶ Starting'} ${label}...`);
    this._hass.callService('switch', cur ? 'turn_off' : 'turn_on', {
      entity_id: entityId
    });
  }

  _pressButton(entityId, label) {
    if (!this._hass || !entityId) return;
    this._showToast(`✓ Triggered: ${label}`);
    this._hass.callService('button', 'press', {
      entity_id: entityId
    });
  }

  _setSelectOption(entityId, option) {
    if (!this._hass || !entityId || !option) return;
    this._hass.callService('select', 'select_option', {
      entity_id: entityId,
      option
    });
  }

  _setFanSpeed(speed) {
    if (!this._hass || !speed) return;
    const r = this._robots[this._activeRobot];
    this._hass.callService('vacuum', 'set_fan_speed', {
      entity_id: r.vacuumEntity,
      fan_speed: speed
    });
  }

  // === Skeleton DOM, Styles & Gesture/Control Bindings ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          user-select: none;
          -webkit-user-select: none;
          padding: clamp(4px, 1.5vw, 8px);
          box-sizing: border-box;
        }

        .cleaning-shell {
          width: 100%;
          max-width: 480px;
          margin: 0 auto;
          background: linear-gradient(160deg, #121722 0%, #0b0e16 55%, #07090e 100%);
          border-radius: clamp(22px, 6vw, 32px);
          padding: clamp(12px, 2vh, 18px) clamp(10px, 3vw, 16px) clamp(14px, 2.5vh, 22px);
          color: #f8fafc;
          box-shadow:
            0 24px 60px rgba(0, 0, 0, 0.7),
            inset 0 1px 1px rgba(255, 255, 255, 0.12),
            0 0 0 1px rgba(255, 255, 255, 0.06);
          position: relative;
          overflow: hidden;
          box-sizing: border-box;
          display: grid;
          grid-template-columns: 1fr;
          grid-template-areas:
            "header"
            "mapdeck"
            "expanders";
          gap: clamp(10px, 1.5vh, 14px);
          transition: max-width 0.25s ease;
        }

        .zone-header    { grid-area: header; min-width: 0; }
        .zone-mapdeck   { grid-area: mapdeck; min-width: 0; }
        .zone-expanders { grid-area: expanders; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
        .zone-settings  { grid-column: 1 / -1; min-width: 0; display: none; }

        .cleaning-shell.tab-settings .zone-mapdeck,
        .cleaning-shell.tab-settings .zone-expanders {
          display: none;
        }
        .cleaning-shell.tab-settings .zone-settings {
          display: block;
        }

        /* Per-Vacuum Sub-Tab Bar (Map & Clean | Schedules | Settings) */
        .vac-subtabs {
          margin-top: 10px;
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 6px;
          background: rgba(255, 255, 255, 0.035);
          padding: 4px;
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.07);
        }
        .vac-subtab {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 12px;
          font-weight: 800;
          padding: 9px 10px;
          border-radius: 12px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          transition: all 0.16s ease;
        }
        .vac-subtab.active {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.24), rgba(37, 99, 235, 0.2));
          color: #ffffff;
          box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.5);
        }
        .subtab-badge {
          font-size: 10px;
          font-weight: 800;
          padding: 1px 6px;
          border-radius: 99px;
          background: rgba(56, 189, 248, 0.2);
          color: #7dd3fc;
          border: 1px solid rgba(56, 189, 248, 0.4);
        }

        /* Responsive Modes */
        .cleaning-shell.mode-wide {
          max-width: 1080px;
          padding: 20px 22px;
          grid-template-columns: 1.24fr 0.92fr;
          grid-template-areas:
            "header   header"
            "mapdeck  expanders";
          column-gap: 20px;
          row-gap: 16px;
          align-items: start;
        }

        .cleaning-shell.mode-ultrawide {
          max-width: 1380px;
          padding: 22px 26px;
          grid-template-columns: 1.3fr 0.92fr;
          grid-template-areas:
            "header   header"
            "mapdeck  expanders";
          column-gap: 24px;
          row-gap: 18px;
          align-items: start;
        }

        .cleaning-shell.mode-phone-landscape {
          max-width: 100%;
          border-radius: 24px;
          padding: 12px 16px;
          grid-template-columns: 1.15fr 0.95fr;
          grid-template-areas:
            "header   header"
            "mapdeck  expanders";
          column-gap: 14px;
          row-gap: 10px;
          align-items: start;
        }

        /* Header & Robot Selector Tabs */
        .robot-tabs {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 8px;
          background: rgba(255, 255, 255, 0.04);
          padding: 5px;
          border-radius: 20px;
          border: 1px solid rgba(255, 255, 255, 0.08);
        }
        .robot-tab {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          padding: 10px 12px;
          border-radius: 15px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: stretch;
          justify-content: center;
          gap: 4px;
          transition: all 0.2s ease;
          text-align: left;
          min-width: 0;
          overflow: hidden;
        }
        .robot-tab.active {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(99, 102, 241, 0.2));
          color: #ffffff;
          box-shadow:
            0 4px 14px rgba(0, 0, 0, 0.35),
            inset 0 0 0 1px rgba(56, 189, 248, 0.5);
        }
        .rt-top-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          min-width: 0;
        }
        .rt-left {
          display: flex;
          align-items: center;
          gap: 7px;
          min-width: 0;
          flex: 1;
          overflow: hidden;
        }
        .rt-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #22c55e;
          box-shadow: 0 0 8px #22c55e;
          flex-shrink: 0;
        }
        .rt-dot.warn {
          background: #f59e0b;
          box-shadow: 0 0 8px #f59e0b;
        }
        .rt-dot.cleaning {
          background: #38bdf8;
          box-shadow: 0 0 10px #38bdf8;
        }
        .rt-name {
          font-size: 13px;
          font-weight: 800;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .rt-sub {
          font-size: 11px;
          color: #94a3b8;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
          padding-left: 15px;
        }
        .robot-tab.active .rt-sub {
          color: #bae6fd;
        }
        .rt-batt {
          font-size: 10.5px;
          font-weight: 800;
          padding: 2px 7px;
          border-radius: 99px;
          background: rgba(34, 197, 94, 0.16);
          color: #4ade80;
          border: 1px solid rgba(34, 197, 94, 0.35);
          flex-shrink: 0;
          white-space: nowrap;
        }

        /* Alert & Toast Banners */
        .alert-banner {
          margin-top: 10px;
          padding: 11px 14px;
          border-radius: 16px;
          background: rgba(245, 158, 11, 0.14);
          border: 1px solid rgba(245, 158, 11, 0.45);
          color: #fef3c7;
          font-size: 12px;
          font-weight: 600;
          display: none;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .alert-banner.visible {
          display: flex;
        }
        .resolve-btn {
          appearance: none;
          border: 1px solid rgba(251, 191, 36, 0.5);
          background: rgba(251, 191, 36, 0.22);
          color: #fef3c7;
          font-size: 11px;
          font-weight: 800;
          padding: 6px 11px;
          border-radius: 10px;
          cursor: pointer;
          white-space: nowrap;
        }

        /* Section Header */
        .section-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #64748b;
          margin: 0 4px 8px;
        }

        .card-box {
          background: rgba(10, 13, 20, 0.82);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 24px;
          padding: 15px;
          box-shadow: inset 0 2px 12px rgba(0, 0, 0, 0.5);
        }

        /* Enlarged Interactive Map Viewport */
        .map-frame {
          position: relative;
          width: 100%;
          height: clamp(360px, 52vh, 500px);
          border-radius: 18px;
          overflow: hidden;
          margin-bottom: 12px;
        }
        .cleaning-shell.mode-wide .map-frame {
          height: clamp(460px, 58vh, 620px);
        }
        .cleaning-shell.mode-ultrawide .map-frame {
          height: clamp(500px, 64vh, 680px);
        }
        .cleaning-shell.mode-phone-landscape .map-frame {
          height: clamp(290px, 72vh, 420px);
        }
        .map-frame hub-roborock-map {
          width: 100%;
          height: 100%;
          display: block;
        }

        /* Roborock-Style Mode Bar (Rooms | Zones) */
        .map-mode-tabs {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 6px;
          background: rgba(255, 255, 255, 0.045);
          padding: 4px;
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          margin-bottom: 10px;
        }
        .map-mode-tab {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 12px;
          font-weight: 800;
          padding: 8px 6px;
          border-radius: 12px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          transition: all 0.16s ease;
        }
        .map-mode-tab.active {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.26), rgba(37, 99, 235, 0.22));
          color: #ffffff;
          box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.55);
        }

        .map-subbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
          margin-bottom: 10px;
          padding: 7px 10px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid rgba(255, 255, 255, 0.07);
        }
        .map-subbar-info {
          font-size: 11.5px;
          font-weight: 700;
          color: #cbd5e1;
          min-width: 0;
          flex: 1;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .map-subbar-actions {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          flex-wrap: wrap;
        }
        .mini-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.06);
          color: #e2e8f0;
          font-size: 11px;
          font-weight: 800;
          padding: 5px 9px;
          border-radius: 9px;
          cursor: pointer;
        }
        .mini-btn.accent {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.55);
          color: #e0f2fe;
        }
        .mini-btn.hidden {
          display: none;
        }

        .saved-zones-strip {
          display: none;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
          margin-bottom: 10px;
        }
        .saved-zones-strip.visible {
          display: flex;
        }
        .saved-zone-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: rgba(56, 189, 248, 0.12);
          border: 1px solid rgba(56, 189, 248, 0.35);
          border-radius: 99px;
          padding: 4px 8px 4px 10px;
          font-size: 11px;
          font-weight: 700;
          color: #bae6fd;
          cursor: pointer;
        }
        .saved-zone-del {
          appearance: none;
          border: none;
          background: rgba(255, 255, 255, 0.14);
          color: #f8fafc;
          width: 16px;
          height: 16px;
          border-radius: 50%;
          font-size: 10px;
          line-height: 1;
          cursor: pointer;
          padding: 0;
        }

        /* Roborock Primary Action Dock */
        .roborock-dock-bar {
          display: grid;
          grid-template-columns: auto 1fr auto;
          gap: 8px;
          align-items: center;
          margin-bottom: 10px;
        }
        .dock-side-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: linear-gradient(180deg, #212839 0%, #141925 100%);
          color: #e2e8f0;
          border-radius: 15px;
          padding: 9px 12px;
          font-size: 11.5px;
          font-weight: 800;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 2px;
          min-width: 76px;
          transition: all 0.14s ease;
        }
        .dock-side-btn:hover {
          border-color: rgba(56, 189, 248, 0.45);
        }
        .dock-side-btn:active {
          transform: scale(0.95);
        }
        .primary-clean-btn {
          appearance: none;
          border: 1px solid rgba(125, 211, 252, 0.55);
          background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
          color: #ffffff;
          border-radius: 16px;
          padding: 13px 12px;
          font-size: 13px;
          font-weight: 900;
          cursor: pointer;
          box-shadow: 0 8px 22px rgba(37, 99, 235, 0.38);
          transition: transform 0.12s ease, background 0.15s ease;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .primary-clean-btn.armed-warn {
          background: linear-gradient(135deg, #d97706 0%, #ea580c 100%);
          border-color: rgba(253, 186, 116, 0.7);
          box-shadow: 0 8px 22px rgba(234, 88, 12, 0.4);
        }
        .primary-clean-btn:active {
          transform: scale(0.97);
        }

        /* 3-Button Secondary Robot Control Bar */
        .action-grid-3 {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 8px;
        }
        .dock-grid-3 {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 8px;
          margin-bottom: 12px;
        }
        .ctrl-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.09);
          background: linear-gradient(180deg, #232838 0%, #161a24 100%);
          color: #e2e8f0;
          border-radius: 14px;
          padding: 10px 4px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 4px;
          transition: all 0.14s ease;
        }
        .ctrl-btn:hover {
          border-color: rgba(56, 189, 248, 0.45);
        }
        .ctrl-btn:active {
          transform: scale(0.94);
        }
        .ctrl-btn.active-dock {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.28), rgba(99, 102, 241, 0.22));
          border-color: #38bdf8;
          color: #ffffff;
          box-shadow: 0 0 14px rgba(56, 189, 248, 0.3);
        }
        .ctrl-btn.active-resume {
          background: linear-gradient(135deg, rgba(16, 185, 129, 0.32), rgba(5, 150, 105, 0.24));
          border-color: #34d399;
          color: #ffffff;
          box-shadow: 0 0 14px rgba(16, 185, 129, 0.34);
        }

        /* Collapsible Expander Cards */
        .expander-card {
          background: rgba(10, 13, 20, 0.82);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 20px;
          overflow: hidden;
          transition: border-color 0.2s ease;
        }
        .expander-card.open {
          border-color: rgba(56, 189, 248, 0.32);
        }
        .expander-header {
          width: 100%;
          appearance: none;
          border: none;
          background: rgba(255, 255, 255, 0.025);
          color: #f8fafc;
          padding: 14px 16px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          text-align: left;
          transition: background 0.15s ease;
        }
        .expander-header:hover {
          background: rgba(255, 255, 255, 0.055);
        }
        .exp-title-wrap {
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
        }
        .exp-icon {
          font-size: 16px;
          flex-shrink: 0;
        }
        .exp-title {
          font-size: 13.5px;
          font-weight: 800;
          color: #f8fafc;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .exp-right {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
        }
        .exp-badge {
          font-size: 11px;
          font-weight: 700;
          padding: 3px 9px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.07);
          color: #94a3b8;
          border: 1px solid rgba(255, 255, 255, 0.1);
        }
        .exp-badge.highlight {
          background: rgba(56, 189, 248, 0.16);
          color: #7dd3fc;
          border-color: rgba(56, 189, 248, 0.4);
        }
        .exp-badge.warn {
          background: rgba(239, 68, 68, 0.18);
          color: #fca5a5;
          border-color: rgba(239, 68, 68, 0.45);
        }
        .exp-chevron {
          font-size: 12px;
          color: #64748b;
          transition: transform 0.2s ease;
        }
        .expander-card.open .exp-chevron {
          transform: rotate(180deg);
          color: #38bdf8;
        }
        .expander-body {
          display: none;
          padding: 14px 16px 16px;
          border-top: 1px solid rgba(255, 255, 255, 0.06);
        }
        .expander-card.open .expander-body {
          display: block;
        }

        /* Room Selection Grid */
        .rooms-toolbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 10px;
          gap: 8px;
        }
        .pass-pills {
          display: inline-flex;
          background: rgba(255, 255, 255, 0.05);
          border-radius: 12px;
          padding: 3px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          gap: 4px;
        }
        .pass-pill {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 11px;
          font-weight: 800;
          padding: 5px 10px;
          border-radius: 9px;
          cursor: pointer;
        }
        .pass-pill.active {
          background: rgba(56, 189, 248, 0.24);
          color: #e0f2fe;
        }
        .select-all-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: rgba(255, 255, 255, 0.04);
          color: #cbd5e1;
          font-size: 11px;
          font-weight: 700;
          padding: 6px 11px;
          border-radius: 10px;
          cursor: pointer;
        }

        .rooms-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 8px;
          margin-bottom: 12px;
        }
        .room-chip {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.04);
          color: #e2e8f0;
          border-radius: 14px;
          padding: 10px 11px;
          font-size: 12.5px;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          transition: all 0.15s ease;
        }
        .room-chip:active {
          transform: scale(0.96);
        }
        .room-chip.selected {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.25), rgba(99, 102, 241, 0.2));
          border-color: #38bdf8;
          color: #ffffff;
          box-shadow: 0 0 14px rgba(56, 189, 248, 0.22);
        }
        .room-check {
          width: 18px;
          height: 18px;
          border-radius: 50%;
          border: 1.5px solid #475569;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 10px;
          flex-shrink: 0;
        }
        .room-chip.selected .room-check {
          border-color: #38bdf8;
          background: #38bdf8;
          color: #090d16;
          font-weight: 900;
        }

        .dispatch-rooms-btn {
          width: 100%;
          appearance: none;
          border: 1px solid rgba(56, 189, 248, 0.5);
          background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
          color: #ffffff;
          font-size: 13px;
          font-weight: 800;
          padding: 12px;
          border-radius: 15px;
          cursor: pointer;
          box-shadow: 0 6px 18px rgba(37, 99, 235, 0.35);
          transition: transform 0.12s ease, opacity 0.15s ease;
        }
        .dispatch-rooms-btn:active {
          transform: scale(0.97);
        }

        /* Cleaning Modes & Parameters */
        .mode-group {
          margin-bottom: 12px;
        }
        .mode-group:last-child {
          margin-bottom: 0;
        }
        .mode-label {
          font-size: 10.5px;
          font-weight: 700;
          color: #94a3b8;
          margin-bottom: 6px;
          display: flex;
          justify-content: space-between;
        }
        .pills-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .opt-pill {
          flex: 1;
          min-width: 68px;
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.04);
          color: #cbd5e1;
          font-size: 11px;
          font-weight: 700;
          padding: 8px 6px;
          border-radius: 11px;
          cursor: pointer;
          text-align: center;
          transition: all 0.14s ease;
        }
        .opt-pill.active {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.6);
          color: #ffffff;
        }

        /* Diagnostics, Consumables & Settings */
        .tanks-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 8px;
        }
        .tank-pill {
          padding: 9px 10px;
          border-radius: 13px;
          background: rgba(34, 197, 94, 0.1);
          border: 1px solid rgba(34, 197, 94, 0.3);
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 11.5px;
          font-weight: 700;
          color: #bbf7d0;
        }
        .tank-pill.problem {
          background: rgba(239, 68, 68, 0.18);
          border-color: rgba(239, 68, 68, 0.55);
          color: #fecaca;
        }
        .tank-pill.info {
          background: rgba(148, 163, 184, 0.1);
          border-color: rgba(148, 163, 184, 0.28);
          color: #94a3b8;
        }

        .consumables-list {
          display: flex;
          flex-direction: column;
          gap: 9px;
        }
        .cons-row {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .cons-info {
          flex: 1;
          min-width: 0;
        }
        .cons-top {
          display: flex;
          justify-content: space-between;
          font-size: 11.5px;
          font-weight: 700;
          margin-bottom: 4px;
        }
        .cons-bar-bg {
          width: 100%;
          height: 6px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.1);
          overflow: hidden;
        }
        .cons-bar-fill {
          height: 100%;
          border-radius: 99px;
          background: #22c55e;
        }
        .cons-bar-fill.warn {
          background: #f59e0b;
        }
        .cons-bar-fill.overdue {
          background: #ef4444;
        }
        .cons-reset-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          font-size: 10.5px;
          font-weight: 700;
          padding: 5px 9px;
          border-radius: 9px;
          cursor: pointer;
          flex-shrink: 0;
        }
        .cons-reset-btn.overdue-btn {
          border-color: rgba(239, 68, 68, 0.55);
          background: rgba(239, 68, 68, 0.2);
          color: #fca5a5;
        }

        .stats-strip {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 8px;
          margin-bottom: 12px;
        }
        .stat-box {
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(255, 255, 255, 0.07);
          border-radius: 13px;
          padding: 8px;
          text-align: center;
        }
        .stat-val {
          font-size: 14px;
          font-weight: 800;
          color: #38bdf8;
        }
        .stat-lbl {
          font-size: 10px;
          color: #64748b;
          margin-top: 2px;
        }

        .settings-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding-top: 10px;
          border-top: 1px solid rgba(255, 255, 255, 0.07);
          font-size: 11.5px;
          color: #cbd5e1;
        }
        .swipe-bar {
          display: flex;
          align-items: center;
          justify-content: flex-end;
          gap: 6px;
          font-size: 10.5px;
          font-weight: 600;
          color: #64748b;
        }
        .swipe-dots {
          display: inline-flex;
          gap: 5px;
        }
        .swipe-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #334155;
          transition: all 0.2s ease;
        }
        .swipe-dot.active {
          width: 16px;
          border-radius: 99px;
          background: #38bdf8;
        }
        .dock-guard-bar {
          margin-top: 9px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 9px 12px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(255, 255, 255, 0.08);
          cursor: pointer;
          transition: border-color 0.16s ease, background 0.16s ease;
        }
        .dock-guard-bar.active {
          background: rgba(14, 116, 144, 0.22);
          border-color: rgba(56, 189, 248, 0.55);
        }
        .dg-meta {
          min-width: 0;
          flex: 1;
        }
        .dg-title {
          font-size: 12px;
          font-weight: 800;
          color: #f1f5f9;
        }
        .dg-sub {
          font-size: 10.5px;
          color: #94a3b8;
          margin-top: 1px;
        }
        .dock-guard-bar.active .dg-sub {
          color: #bae6fd;
        }
        .dg-toggle {
          position: relative;
          width: 42px;
          height: 24px;
          border-radius: 99px;
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(51, 65, 85, 0.85);
          cursor: pointer;
          flex-shrink: 0;
          padding: 0;
          transition: background 0.18s ease, border-color 0.18s ease;
        }
        .dg-toggle::after {
          content: '';
          position: absolute;
          top: 2px;
          left: 2px;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #e2e8f0;
          transition: transform 0.18s ease, background 0.18s ease;
        }
        .dg-toggle.on {
          background: #0284c7;
          border-color: #38bdf8;
        }
        .dg-toggle.on::after {
          transform: translateX(18px);
          background: #ffffff;
        }
      </style>

      <div class="cleaning-shell mode-portrait" id="cleaningShell">
        <!-- ZONE 1: ROBOT SELECTOR + PER-VACUUM SUB-TABS + DOCK ALERTS -->
        <div class="zone-header">
          <div class="robot-tabs" id="robotTabs"></div>
          <div class="vac-subtabs" id="vacSubTabs">
            <button class="vac-subtab active" data-vac-tab="map"><span>🗺️</span><span>Map</span></button>
            <button class="vac-subtab" data-vac-tab="schedules"><span>📅</span><span>Schedules</span><span class="subtab-badge" id="badgeSchedCount" style="display:none;">0</span></button>
            <button class="vac-subtab" data-vac-tab="settings"><span>⚙️</span><span>Settings</span></button>
          </div>
          <div class="alert-banner" id="dockAlertBanner">
            <span id="dockAlertText"></span>
            <button class="resolve-btn" id="resolveDockBtn">Resolve Dock Alert</button>
          </div>
        </div>

        <!-- ZONE 2: ENLARGED INTERACTIVE LIDAR FLOOR MAP + ROBOROCK CONTROLS -->
        <div class="zone-mapdeck">
          <div class="section-header">
            <span id="mapHeaderTitle">Live LiDAR Map</span>
            <div class="swipe-bar">
              <span id="lastCleanLabel">Last Clean</span>
              <div class="swipe-dots">
                <span class="swipe-dot active" id="dotDownstairs"></span>
                <span class="swipe-dot" id="dotUpstairs"></span>
              </div>
            </div>
          </div>
          <div class="card-box">
            <div class="map-frame">
              <hub-roborock-map id="roborockMap"></hub-roborock-map>
            </div>

            <!-- Roborock Mode Bar: Rooms | Zones -->
            <div class="map-mode-tabs">
              <button class="map-mode-tab active" data-map-mode="rooms"><span>🚪</span><span>Rooms</span></button>
              <button class="map-mode-tab" data-map-mode="zones"><span>📐</span><span>Zones</span></button>
            </div>

            <!-- Contextual Sub-bar: Selected summary / Zone tools / Passes -->
            <div class="map-subbar">
              <span class="map-subbar-info" id="mapSubInfo">Tap rooms on the map to select</span>
              <div class="map-subbar-actions">
                <button class="mini-btn accent hidden" id="btnMapAddZone">＋ Zone</button>
                <button class="mini-btn hidden" id="btnMapSaveZone">⭐ Save</button>
                <button class="mini-btn hidden" id="btnMapClearSel">Clear</button>
                <div class="pass-pills" style="padding:2px;">
                  <button class="pass-pill active" data-map-pass="1">1×</button>
                  <button class="pass-pill" data-map-pass="2">2×</button>
                  <button class="pass-pill" data-map-pass="3">3×</button>
                </div>
              </div>
            </div>

            <!-- Saved Favorite Zones Strip (visible in Zones mode when saved zones exist) -->
            <div class="saved-zones-strip" id="savedZonesStrip"></div>

            <!-- Roborock-style Primary Action Dock -->
            <div class="roborock-dock-bar">
              <button class="dock-side-btn" id="btnQuickMode">
                <span style="font-size:14px;">🫧</span>
                <span id="lblQuickMode">Vac & Mop</span>
              </button>
              <button class="primary-clean-btn" id="btnPrimaryClean">▶ Tap Rooms to Clean</button>
              <button class="dock-side-btn" id="btnDock">
                <span style="font-size:14px;">⚡</span>
                <span>Dock</span>
              </button>
            </div>

            <div class="action-grid-3">
              <button class="ctrl-btn" id="btnPause"><span id="icoPause">⏸</span><span id="lblPause">Pause</span></button>
              <button class="ctrl-btn" id="btnStop"><span>⏹</span><span>Stop</span></button>
              <button class="ctrl-btn" id="btnLocate"><span>🔊</span><span>Locate</span></button>
            </div>

            <div class="dock-guard-bar" id="dockGuardBar" role="switch" aria-checked="false">
              <div class="dg-meta">
                <div class="dg-title">🔇 Silent Auto-Redock</div>
                <div class="dg-sub" id="dockGuardSub">Auto-return silently if dock disconnects</div>
              </div>
              <button type="button" class="dg-toggle" id="btnDockGuardToggle" aria-label="Toggle Silent Auto-Redock"></button>
            </div>
          </div>
        </div>

        <!-- ZONE 3: COLLAPSIBLE EXPANDERS -->
        <div class="zone-expanders">

          <!-- EXPANDER 1: SELECTIVE ROOM CLEANING -->
          <div class="expander-card open" id="expCardRooms">
            <button class="expander-header" data-exp="rooms">
              <div class="exp-title-wrap">
                <span class="exp-icon">🚪</span>
                <span class="exp-title">Selective Room Cleaning</span>
              </div>
              <div class="exp-right">
                <span class="exp-badge highlight" id="badgeRooms">0 Selected</span>
                <span class="exp-chevron">▼</span>
              </div>
            </button>
            <div class="expander-body">
              <div class="rooms-toolbar">
                <div class="pass-pills">
                  <button class="pass-pill active" id="pass1Btn">1× Pass</button>
                  <button class="pass-pill" id="pass2Btn">2× Passes</button>
                  <button class="pass-pill" id="pass3Btn">3× Deep</button>
                </div>
                <button class="select-all-btn" id="selectAllRoomsBtn">Select All</button>
              </div>
              <div class="rooms-grid" id="roomsGrid"></div>
              <button class="dispatch-rooms-btn" id="dispatchRoomsBtn">▶ Clean Selected Rooms</button>
            </div>
          </div>

          <!-- EXPANDER 2: CLEANING MODE, SUCTION & MOP TUNING -->
          <div class="expander-card" id="expCardModes">
            <button class="expander-header" data-exp="modes">
              <div class="exp-title-wrap">
                <span class="exp-icon">⚙️</span>
                <span class="exp-title">Cleaning Mode, Suction & Mop Tuning</span>
              </div>
              <div class="exp-right">
                <span class="exp-badge" id="badgeModes">Vac & Mop</span>
                <span class="exp-chevron">▼</span>
              </div>
            </button>
            <div class="expander-body">
              <div class="mode-group">
                <div class="mode-label"><span>Task Mode</span><span id="curTaskMode"></span></div>
                <div class="pills-row" id="cleaningModePills"></div>
              </div>
              <div class="mode-group">
                <div class="mode-label"><span>Vacuum Suction Power</span><span id="curFanSpeed"></span></div>
                <div class="pills-row" id="fanSpeedPills"></div>
              </div>
              <div class="mode-group">
                <div class="mode-label"><span>Mop Scrub / Water Flow</span><span id="curMopIntensity"></span></div>
                <div class="pills-row" id="mopIntensityPills"></div>
              </div>
              <div class="mode-group">
                <div class="mode-label"><span>Mop Route Pattern</span><span id="curMopMode"></span></div>
                <div class="pills-row" id="mopModePills"></div>
              </div>
              <div class="mode-group">
                <div class="mode-label"><span>Dock Auto-Empty &amp; More Settings</span><span style="color:#38bdf8;font-weight:800;">⚙️ Settings &amp; Schedules Tab</span></div>
              </div>
            </div>
          </div>

          <!-- EXPANDER 3: ROCKDOCK ULTRA STATION & WATER TANKS -->
          <div class="expander-card" id="expCardDock">
            <button class="expander-header" data-exp="dock">
              <div class="exp-title-wrap">
                <span class="exp-icon">🫧</span>
                <span class="exp-title">RockDock Station & Water Tanks</span>
              </div>
              <div class="exp-right">
                <span class="exp-badge" id="badgeDock">OK</span>
                <span class="exp-chevron">▼</span>
              </div>
            </button>
            <div class="expander-body">
              <div class="dock-grid-3">
                <button class="ctrl-btn" id="btnWashMop"><span>🫧</span><span id="lblWashMop">Wash Mop</span></button>
                <button class="ctrl-btn" id="btnEmptyBin"><span>🌪</span><span id="lblEmptyBin">Empty Bin</span></button>
                <button class="ctrl-btn" id="btnDryMop"><span>🔥</span><span id="lblDryMop">Dry Mop</span></button>
              </div>
              <button class="ctrl-btn" id="btnDrainWater" style="display:none;width:100%;margin-top:8px;flex-direction:row;justify-content:center;gap:7px;padding:9px 12px;">
                <span>🚰</span><span id="lblDrainWater">Drain On-Board / Dock Water</span>
              </button>
              <div class="tanks-grid" id="tanksGrid"></div>
            </div>
          </div>

          <!-- EXPANDER 4: CONSUMABLES HEALTH & RESET -->
          <div class="expander-card" id="expCardConsumables">
            <button class="expander-header" data-exp="consumables">
              <div class="exp-title-wrap">
                <span class="exp-icon">🔧</span>
                <span class="exp-title">Consumables Lifespan & Reset</span>
              </div>
              <div class="exp-right">
                <span class="exp-badge" id="badgeConsumables">6 Parts</span>
                <span class="exp-chevron">▼</span>
              </div>
            </button>
            <div class="expander-body">
              <div class="consumables-list" id="consumablesList"></div>
            </div>
          </div>

          <!-- EXPANDER 5: LIFETIME STATS & ROBOT SETTINGS -->
          <div class="expander-card" id="expCardStats">
            <button class="expander-header" data-exp="stats">
              <div class="exp-title-wrap">
                <span class="exp-icon">📊</span>
                <span class="exp-title">Lifetime Stats & Robot Settings</span>
              </div>
              <div class="exp-right">
                <span class="exp-badge" id="badgeStats">Stats</span>
                <span class="exp-chevron">▼</span>
              </div>
            </button>
            <div class="expander-body">
              <div class="stats-strip" id="statsStrip"></div>
              <div class="settings-row">
                <button class="cons-reset-btn" id="toggleDndBtn">🌙 DND</button>
                <button class="cons-reset-btn" id="toggleChildLockBtn">🔒 Child Lock</button>
                <span id="robotVolLabel">🔊 Vol: 90%</span>
              </div>
            </div>
          </div>

        </div>

        <!-- ZONE 4: PER-VACUUM SETTINGS & SCHEDULES TAB -->
        <div class="zone-settings" id="zoneSettings">
          <hub-cleaning-settings id="cleaningSettings"></hub-cleaning-settings>
        </div>
      </div>
    `;

    this.shadowRoot.getElementById('resolveDockBtn').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._pressButton(r.resolveDockErrorBtn, `${r.shortName} Dock Resolve Error`);
    });

    this.shadowRoot.querySelectorAll('[data-vac-tab]').forEach((btn) => {
      btn.addEventListener('click', () => this._setVacTab(btn.getAttribute('data-vac-tab')));
    });

    const inlineMap = this.shadowRoot.getElementById('roborockMap');
    this._bindMapEvents(inlineMap);

    const settingsPanel = this.shadowRoot.getElementById('cleaningSettings');
    this._bindSettingsEvents(settingsPanel);

    this.shadowRoot.getElementById('btnPrimaryClean').addEventListener('click', () => this._handlePrimaryCleanAction());
    this.shadowRoot.getElementById('btnQuickMode').addEventListener('click', () => {
      this._expanded.modes = !this._expanded.modes;
      this._lastSignature = '';
      this._updateUI();
      const el = this.shadowRoot.getElementById('expCardModes');
      if (this._expanded.modes && el && el.scrollIntoView) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });

    this.shadowRoot.querySelectorAll('[data-map-mode]').forEach((btn) => {
      btn.addEventListener('click', () => this._setMapMode(btn.getAttribute('data-map-mode')));
    });
    this.shadowRoot.querySelectorAll('[data-map-pass]').forEach((btn) => {
      btn.addEventListener('click', () => this._setRoomPasses(Number(btn.getAttribute('data-map-pass'))));
    });
    this.shadowRoot.getElementById('btnMapAddZone').addEventListener('click', () => this._addZoneOnMap(inlineMap));
    this.shadowRoot.getElementById('btnMapSaveZone').addEventListener('click', () => {
      void this._saveActiveZone();
    });
    this.shadowRoot.getElementById('btnMapClearSel').addEventListener('click', () => {
      if ((this._mapMode[this._activeRobot] || 'rooms') === 'zones') {
        this._clearActiveZones();
      } else {
        this._selectedRooms[this._activeRobot].clear();
        this._lastSignature = '';
        this._updateUI();
      }
    });

    this.shadowRoot.getElementById('btnPause').addEventListener('click', () => {
      if (this._isVacuumPaused()) {
        void this._resumeVacuum();
      } else {
        this._vacuumAction('pause');
      }
    });
    this.shadowRoot.getElementById('btnStop').addEventListener('click', () => this._vacuumAction('stop'));
    this.shadowRoot.getElementById('btnDock').addEventListener('click', () => this._vacuumAction('return_to_base'));
    this.shadowRoot.getElementById('btnLocate').addEventListener('click', () => this._vacuumAction('locate'));
    this.shadowRoot.getElementById('dockGuardBar').addEventListener('click', () => {
      void this._toggleDockGuard();
    });

    this.shadowRoot.getElementById('btnWashMop').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._toggleSwitch(r.mopWashingSwitch, 'Mop Washing');
    });
    this.shadowRoot.getElementById('btnEmptyBin').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._toggleSwitch(r.dustEmptyingSwitch, 'Dustbin Emptying');
    });
    this.shadowRoot.getElementById('btnDryMop').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._toggleSwitch(r.mopDryingSwitch, 'Mop Drying');
    });
    this.shadowRoot.getElementById('btnDrainWater').addEventListener('click', () => {
      if (!this._dockDrainArmed) {
        this._dockDrainArmed = true;
        if (this._dockDrainTimer) clearTimeout(this._dockDrainTimer);
        this._dockDrainTimer = setTimeout(() => {
          this._disarmDockDrain();
          this._lastSignature = '';
          this._updateUI();
        }, 5000);
        this._lastSignature = '';
        this._updateUI();
        return;
      }
      this._disarmDockDrain();
      this._lastSignature = '';
      this._updateUI();
      void this._drainRobotWater();
    });

    this.shadowRoot.getElementById('pass1Btn').addEventListener('click', () => this._setRoomPasses(1));
    this.shadowRoot.getElementById('pass2Btn').addEventListener('click', () => this._setRoomPasses(2));
    this.shadowRoot.getElementById('pass3Btn').addEventListener('click', () => this._setRoomPasses(3));
    this.shadowRoot.getElementById('selectAllRoomsBtn').addEventListener('click', () => this._selectAllRooms());
    this.shadowRoot.getElementById('dispatchRoomsBtn').addEventListener('click', () => this._startSelectedRoomsClean());

    this.shadowRoot.getElementById('toggleDndBtn').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._toggleSwitch(r.dndSwitch, 'Do Not Disturb');
    });
    this.shadowRoot.getElementById('toggleChildLockBtn').addEventListener('click', () => {
      const r = this._robots[this._activeRobot];
      this._toggleSwitch(r.childLockSwitch, 'Dock Child Lock');
    });

    this.shadowRoot.querySelectorAll('[data-exp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._toggleExpander(btn.getAttribute('data-exp'));
      });
    });

    // Horizontal Swipe to Switch Floors (Downstairs <-> Upstairs) — ignore gestures inside interactive map
    const shell = this.shadowRoot.getElementById('cleaningShell');
    let startX = null;
    let startY = null;
    const isInsideMap = (ev) => {
      const path = ev.composedPath ? ev.composedPath() : [];
      return path.some((n) => n && (
        n.tagName === 'HUB-ROBOROCK-MAP' ||
        n.tagName === 'HUB-CLEANING-SETTINGS' ||
        (n.classList && n.classList.contains('map-frame'))
      ));
    };

    shell.addEventListener('touchstart', (e) => {
      if (isInsideMap(e)) {
        startX = null;
        startY = null;
        return;
      }
      if (e.touches.length === 1) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      }
    }, { passive: true });

    shell.addEventListener('touchend', (e) => {
      if (startX === null || e.changedTouches.length === 0) return;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        if (dx < 0) {
          this._selectRobot('upstairs');
        } else {
          this._selectRobot('downstairs');
        }
      }
      startX = null;
      startY = null;
    }, { passive: true });

    shell.addEventListener('mousedown', (e) => {
      if (isInsideMap(e)) {
        startX = null;
        startY = null;
        return;
      }
      startX = e.clientX;
      startY = e.clientY;
    });
    shell.addEventListener('mouseup', (e) => {
      if (startX === null) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        if (dx < 0) {
          this._selectRobot('upstairs');
        } else {
          this._selectRobot('downstairs');
        }
      }
      startX = null;
      startY = null;
    });
  }

  // === UI Synchronization ===

  _renderOptionPills(containerId, curLabelId, options, currentVal, onSelect) {
    const el = this.shadowRoot.getElementById(containerId);
    const lbl = this.shadowRoot.getElementById(curLabelId);
    if (lbl) {
      lbl.textContent = this._prettyLabels[currentVal] || currentVal;
    }
    el.innerHTML = '';
    for (const opt of options) {
      if (opt === 'unknown') continue;
      const btn = document.createElement('button');
      btn.className = `opt-pill ${opt === currentVal ? 'active' : ''}`;
      btn.textContent = this._prettyLabels[opt] || opt;
      btn.addEventListener('click', () => onSelect(opt));
      el.appendChild(btn);
    }
  }

  _updateUI() {
    if (!this._hass || !this._initialized) return;
    this._updateLayoutMode();

    const r = this._robots[this._activeRobot];

    // Update Expander open/closed classes
    const expMap = {
      rooms: 'expCardRooms',
      modes: 'expCardModes',
      dock: 'expCardDock',
      consumables: 'expCardConsumables',
      stats: 'expCardStats'
    };
    for (const [k, cardId] of Object.entries(expMap)) {
      const cardEl = this.shadowRoot.getElementById(cardId);
      if (cardEl) {
        cardEl.className = `expander-card ${this._expanded[k] ? 'open' : ''}`;
      }
    }

    // 1. Robot Switcher Tabs & Swipe Dots
    const dotDown = this.shadowRoot.getElementById('dotDownstairs');
    const dotUp = this.shadowRoot.getElementById('dotUpstairs');
    if (dotDown && dotUp) {
      dotDown.className = `swipe-dot ${this._activeRobot === 'downstairs' ? 'active' : ''}`;
      dotUp.className = `swipe-dot ${this._activeRobot === 'upstairs' ? 'active' : ''}`;
    }
    const tabsEl = this.shadowRoot.getElementById('robotTabs');
    tabsEl.innerHTML = '';
    for (const key of ['downstairs', 'upstairs']) {
      const rob = this._robots[key];
      const status = this._getState(rob.statusSensor, 'docked').replace(/_/g, ' ');
      const batt = this._getState(rob.batterySensor, '100');
      const curRoom = this._getState(rob.currentRoomSensor, '');
      const dockErr = this._getState(rob.dockErrorSensor, 'ok');
      const isCleaning = this._getState(rob.cleaningBinary, 'off') === 'on';
      const isFluidDockErr = /cleaning_(fluid|solution)/i.test(String(dockErr || ''));
      const hasWarn = (dockErr !== 'ok' && !isFluidDockErr) || this._getState(rob.cleanWaterProblem, 'off') === 'on';

      const btn = document.createElement('button');
      btn.className = `robot-tab ${key === this._activeRobot ? 'active' : ''}`;
      btn.innerHTML = `
        <div class="rt-top-row">
          <div class="rt-left">
            <span class="rt-dot ${isCleaning ? 'cleaning' : (hasWarn ? 'warn' : '')}"></span>
            <span class="rt-name">${rob.shortName}</span>
          </div>
          <span class="rt-batt">🔋 ${batt}%</span>
        </div>
        <div class="rt-sub">${status}${curRoom ? ` · ${curRoom}` : ''}</div>
      `;
      btn.addEventListener('click', () => this._selectRobot(key));
      tabsEl.appendChild(btn);
    }

    // 1b. Active Per-Vacuum Sub-Tab (Map | Schedules | Settings)
    const activeTab = this._activeTab[this._activeRobot] || 'map';
    const shellEl = this.shadowRoot.getElementById('cleaningShell');
    if (shellEl) {
      shellEl.classList.toggle('tab-settings', activeTab === 'schedules' || activeTab === 'settings');
    }
    this.shadowRoot.querySelectorAll('[data-vac-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-vac-tab') === activeTab);
    });
    const schedCount = (this._schedules[this._activeRobot] || []).filter((s) => s.enabled).length;
    const schedBadge = this.shadowRoot.getElementById('badgeSchedCount');
    if (schedBadge) {
      schedBadge.style.display = schedCount > 0 ? '' : 'none';
      schedBadge.textContent = String(schedCount);
    }
    this._syncSettingsPanel();

    // 2. Dock / Robot Alert Banner
    // Suppress optional cleaning-fluid alerts so they don't raise a warning banner.
    const dockErr = this._getState(r.dockErrorSensor, 'ok');
    const isFluidDockErr = /cleaning_(fluid|solution)/i.test(String(dockErr || ''));
    const effectiveDockErr = isFluidDockErr ? 'ok' : dockErr;
    const cleanWaterEmpty = this._getState(r.cleanWaterProblem, 'off') === 'on';
    const fluidEmpty = this._getState(r.cleaningFluidProblem, 'off') === 'on';
    const dirtyFull = this._getState(r.dirtyWaterProblem, 'off') === 'on';
    const waterShort = this._getState(r.waterShortageProblem, 'off') === 'on';
    const vacErr = this._getState(r.vacuumErrorSensor, 'none');

    const alerts = [];
    if (effectiveDockErr && effectiveDockErr !== 'ok') alerts.push(`Dock: ${effectiveDockErr.replace(/_/g, ' ')}`);
    if (cleanWaterEmpty) alerts.push('Clean Water Box Empty');
    if (dirtyFull) alerts.push('Dirty Water Tank Full');
    if (waterShort) alerts.push('Robot Water Tank Low');
    if (vacErr && vacErr !== 'none') alerts.push(`Vacuum: ${vacErr.replace(/_/g, ' ')}`);

    const alertBanner = this.shadowRoot.getElementById('dockAlertBanner');
    if (alerts.length > 0) {
      this.shadowRoot.getElementById('dockAlertText').textContent = `⚠️ ${r.shortName} Alert: ${alerts.join(' · ')}`;
      alertBanner.className = 'alert-banner visible';
    } else {
      alertBanner.className = 'alert-banner';
    }

    // 3. Enlarged Interactive Map, Mode Bar & Live Telemetry
    this.shadowRoot.getElementById('mapHeaderTitle').textContent = `${r.shortName} Interactive Map`;
    const lastEndRaw = this._getState(r.lastCleanEnd, '');
    if (lastEndRaw && lastEndRaw !== 'unknown') {
      const dt = new Date(lastEndRaw);
      this.shadowRoot.getElementById('lastCleanLabel').textContent = `Last: ${dt.toLocaleDateString()}`;
    } else {
      this.shadowRoot.getElementById('lastCleanLabel').textContent = r.shortName;
    }

    this._syncMapComponents();

    const mapMode = this._mapMode[this._activeRobot] === 'zones' ? 'zones' : 'rooms';
    const selSet = this._selectedRooms[this._activeRobot];
    const selArr = Array.from(selSet);
    const passes = this._roomPasses[this._activeRobot] || 1;
    const activeZones = this._activeZones[this._activeRobot] || [];
    const savedZones = this._savedZones[this._activeRobot] || [];

    this.shadowRoot.querySelectorAll('[data-map-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-map-mode') === mapMode);
    });
    this.shadowRoot.querySelectorAll('[data-map-pass]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-map-pass')) === passes);
    });

    const subInfo = this.shadowRoot.getElementById('mapSubInfo');
    if (mapMode === 'zones') {
      subInfo.textContent = activeZones.length > 0
        ? `${activeZones.length} zone${activeZones.length > 1 ? 's' : ''} ready · Drag box or corners`
        : 'Drag on the map or tap ＋ Zone';
    } else if (selArr.length > 0) {
      const names = selArr
        .map((rid) => (r.rooms.find((x) => x.id === rid) || {}).name || `Room ${rid}`)
        .join(' → ');
      subInfo.textContent = `Order: ${names}`;
    } else {
      subInfo.textContent = 'Tap labeled rooms directly on the map';
    }

    this.shadowRoot.getElementById('btnMapAddZone').classList.toggle('hidden', mapMode !== 'zones');
    this.shadowRoot.getElementById('btnMapSaveZone').classList.toggle('hidden', !(mapMode === 'zones' && activeZones.length > 0));
    this.shadowRoot.getElementById('btnMapClearSel').classList.toggle(
      'hidden',
      !((mapMode === 'zones' && activeZones.length > 0) || (mapMode === 'rooms' && selArr.length > 0))
    );

    const savedStrip = this.shadowRoot.getElementById('savedZonesStrip');
    savedStrip.innerHTML = '';
    savedStrip.classList.toggle('visible', mapMode === 'zones' && savedZones.length > 0);
    if (mapMode === 'zones' && savedZones.length > 0) {
      for (const sz of savedZones) {
        const chip = document.createElement('div');
        chip.className = 'saved-zone-chip';
        const lbl = document.createElement('span');
        lbl.textContent = `⭐ ${sz.name}`;
        lbl.addEventListener('click', () => this._loadSavedZone(sz));
        const del = document.createElement('button');
        del.className = 'saved-zone-del';
        del.title = 'Delete Saved Zone';
        del.textContent = '×';
        del.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void this._deleteSavedZone(sz.id);
        });
        chip.appendChild(lbl);
        chip.appendChild(del);
        savedStrip.appendChild(chip);
      }
    }

    const curModeVal = this._getState(r.cleaningModeSelect, 'vac_and_mop');
    this.shadowRoot.getElementById('lblQuickMode').textContent = this._prettyLabels[curModeVal] || curModeVal;
    const primaryBtn = this.shadowRoot.getElementById('btnPrimaryClean');
    primaryBtn.textContent = this._getPrimaryCtaLabel();

    const isPaused = this._isVacuumPaused(this._activeRobot);
    const btnPause = this.shadowRoot.getElementById('btnPause');
    const icoPause = this.shadowRoot.getElementById('icoPause');
    const lblPause = this.shadowRoot.getElementById('lblPause');
    if (btnPause && icoPause && lblPause) {
      btnPause.className = `ctrl-btn ${isPaused ? 'active-resume' : ''}`;
      icoPause.textContent = isPaused ? '▶' : '⏸';
      lblPause.textContent = isPaused ? 'Resume' : 'Pause';
    }

    const dg = this._dockGuardByRobot[this._activeRobot] || { enabled: false, saved_volume: 90, redock_count: 0 };
    const dgBar = this.shadowRoot.getElementById('dockGuardBar');
    const dgSub = this.shadowRoot.getElementById('dockGuardSub');
    const dgBtn = this.shadowRoot.getElementById('btnDockGuardToggle');
    if (dgBar && dgSub && dgBtn) {
      const on = !!dg.enabled;
      dgBar.className = `dock-guard-bar ${on ? 'active' : ''}`;
      dgBar.setAttribute('aria-checked', on ? 'true' : 'false');
      dgBtn.className = `dg-toggle ${on ? 'on' : ''}`;
      const rc = Number(dg.redock_count || 0);
      dgSub.textContent = on
        ? `ON · Muted (restores ${Number(dg.saved_volume || 90)}%)${rc > 0 ? ` · ${rc} redock${rc === 1 ? '' : 's'}` : ' · Watching dock'}`
        : 'Auto-return silently if dock disconnects';
    }

    // 4. Expander 1: Selective Room Cleaning Grid
    this.shadowRoot.getElementById('pass1Btn').className = `pass-pill ${passes === 1 ? 'active' : ''}`;
    this.shadowRoot.getElementById('pass2Btn').className = `pass-pill ${passes === 2 ? 'active' : ''}`;
    this.shadowRoot.getElementById('pass3Btn').className = `pass-pill ${passes === 3 ? 'active' : ''}`;
    this.shadowRoot.getElementById('badgeRooms').textContent =
      selSet.size > 0 ? `${selSet.size} Selected · ${passes}×` : `${r.rooms.length} Rooms`;
    this.shadowRoot.getElementById('selectAllRoomsBtn').textContent = selSet.size === r.rooms.length ? 'Clear All' : 'Select All';

    const roomsGrid = this.shadowRoot.getElementById('roomsGrid');
    roomsGrid.innerHTML = '';
    for (const rm of r.rooms) {
      const selIdx = selArr.indexOf(rm.id);
      const isSel = selIdx >= 0;
      const chip = document.createElement('button');
      chip.className = `room-chip ${isSel ? 'selected' : ''}`;
      chip.innerHTML = `
        <span>${rm.icon} ${rm.name}</span>
        <span class="room-check">${isSel ? String(selIdx + 1) : ''}</span>
      `;
      chip.addEventListener('click', () => this._toggleRoomSelection(rm.id));
      roomsGrid.appendChild(chip);
    }

    const dispBtn = this.shadowRoot.getElementById('dispatchRoomsBtn');
    dispBtn.textContent = selSet.size > 0
      ? `▶ Clean ${selSet.size} Selected ${selSet.size === 1 ? 'Room' : 'Rooms'} (${passes}× Pass)`
      : `Select Rooms on Map or Above to Dispatch ${r.shortName}`;

    // 5. Expander 2: Cleaning Modes & Parameters
    const curFanVal = this._getAttr(r.vacuumEntity, 'fan_speed', 'max');
    const curMopIntVal = this._getState(r.mopIntensitySelect, 'intense');
    this.shadowRoot.getElementById('badgeModes').textContent =
      `${this._prettyLabels[curModeVal] || curModeVal} · ${this._prettyLabels[curFanVal] || curFanVal} · ${this._prettyLabels[curMopIntVal] || curMopIntVal}`;

    this._renderOptionPills(
      'cleaningModePills',
      'curTaskMode',
      this._getAttr(r.cleaningModeSelect, 'options', ['vacuum', 'vac_and_mop', 'mop']),
      curModeVal,
      (opt) => this._setSelectOption(r.cleaningModeSelect, opt)
    );

    this._renderOptionPills(
      'fanSpeedPills',
      'curFanSpeed',
      this._getAttr(r.vacuumEntity, 'fan_speed_list', ['quiet', 'balanced', 'turbo', 'max', 'max_plus']),
      curFanVal,
      (opt) => this._setFanSpeed(opt)
    );

    this._renderOptionPills(
      'mopIntensityPills',
      'curMopIntensity',
      this._getAttr(r.mopIntensitySelect, 'options', ['off', 'mild', 'standard', 'intense']),
      curMopIntVal,
      (opt) => this._setSelectOption(r.mopIntensitySelect, opt)
    );

    this._renderOptionPills(
      'mopModePills',
      'curMopMode',
      this._getAttr(r.mopModeSelect, 'options', ['standard', 'deep', 'deep_plus', 'fast']),
      this._getState(r.mopModeSelect, 'standard'),
      (opt) => this._setSelectOption(r.mopModeSelect, opt)
    );

    // 6. Expander 3: RockDock Ultra Station & Water Tanks
    const isWashing = this._getState(r.mopWashingSwitch, 'off') === 'on';
    const isEmptying = this._getState(r.dustEmptyingSwitch, 'off') === 'on';
    const isDrying = this._getState(r.mopDryingSwitch, 'off') === 'on';
    const dryRemSec = Number(this._getState(r.mopDryingTimeSensor, 0));

    this.shadowRoot.getElementById('btnWashMop').className = `ctrl-btn ${isWashing ? 'active-dock' : ''}`;
    this.shadowRoot.getElementById('lblWashMop').textContent = isWashing ? 'Washing...' : 'Wash Mop';

    this.shadowRoot.getElementById('btnEmptyBin').className = `ctrl-btn ${isEmptying ? 'active-dock' : ''}`;
    this.shadowRoot.getElementById('lblEmptyBin').textContent = isEmptying ? 'Emptying...' : 'Empty Bin';

    this.shadowRoot.getElementById('btnDryMop').className = `ctrl-btn ${isDrying ? 'active-dock' : ''}`;
    this.shadowRoot.getElementById('lblDryMop').textContent = isDrying
      ? `Drying${dryRemSec > 0 ? ` (${Math.round(dryRemSec / 60)}m)` : ''}`
      : 'Dry Mop';

    const canDrain = Boolean(this._capabilitiesByRobot[this._activeRobot]?.can_drain_water);
    const btnDrain = this.shadowRoot.getElementById('btnDrainWater');
    const lblDrain = this.shadowRoot.getElementById('lblDrainWater');
    if (btnDrain && lblDrain) {
      btnDrain.style.display = canDrain ? 'flex' : 'none';
      btnDrain.className = `ctrl-btn ${this._dockDrainArmed ? 'active-dock' : ''}`;
      lblDrain.textContent = this._dockDrainArmed ? '⚠️ Tap Again to Confirm Drain Water' : 'Drain On-Board / Dock Water';
    }

    const hasTankProblem = cleanWaterEmpty || dirtyFull || waterShort || effectiveDockErr !== 'ok';
    const badgeDock = this.shadowRoot.getElementById('badgeDock');
    badgeDock.textContent = hasTankProblem ? '⚠️ Needs Refill/Check' : '✓ All Tanks OK';
    badgeDock.className = `exp-badge ${hasTankProblem ? 'warn' : ''}`;

    const tanksGrid = this.shadowRoot.getElementById('tanksGrid');
    tanksGrid.innerHTML = `
      <div class="tank-pill ${cleanWaterEmpty ? 'problem' : ''}">
        <span>💧 Clean Water</span><span>${cleanWaterEmpty ? 'Refill!' : 'OK'}</span>
      </div>
      <div class="tank-pill ${fluidEmpty ? 'info' : ''}">
        <span>🧴 Cleaning Fluid</span><span>${fluidEmpty ? 'ℹ️ Optional' : 'OK'}</span>
      </div>
      <div class="tank-pill ${dirtyFull ? 'problem' : ''}">
        <span>🪣 Dirty Tank</span><span>${dirtyFull ? 'Full!' : 'OK'}</span>
      </div>
      <div class="tank-pill ${waterShort ? 'problem' : ''}">
        <span>🚰 Robot Tank</span><span>${waterShort ? 'Low!' : 'OK'}</span>
      </div>
    `;

    // 7. Expander 4: Consumables Health & Reset
    const consList = this.shadowRoot.getElementById('consumablesList');
    consList.innerHTML = '';
    let overdueCount = 0;
    for (const c of r.consumables) {
      const rawVal = Number(this._getState(c.sensor, 0));
      const hoursLeft = c.unit === 's' ? Math.round(rawVal / 3600) : Math.round(rawVal);
      const pct = Math.max(0, Math.min(100, Math.round((hoursLeft / c.maxHours) * 100)));
      const isOverdue = hoursLeft <= 0;
      if (isOverdue) overdueCount++;
      const isWarn = !isOverdue && pct <= 20;

      const row = document.createElement('div');
      row.className = 'cons-row';
      row.innerHTML = `
        <div class="cons-info">
          <div class="cons-top">
            <span>${c.label}</span>
            <span style="color:${isOverdue ? '#f87171' : (isWarn ? '#fbbf24' : '#94a3b8')}">
              ${isOverdue ? `Overdue (${hoursLeft}h)` : `${hoursLeft}h left (${pct}%)`}
            </span>
          </div>
          <div class="cons-bar-bg">
            <div class="cons-bar-fill ${isOverdue ? 'overdue' : (isWarn ? 'warn' : '')}" style="width:${isOverdue ? 100 : pct}%"></div>
          </div>
        </div>
        <button class="cons-reset-btn ${isOverdue ? 'overdue-btn' : ''}">Reset</button>
      `;
      row.querySelector('button').addEventListener('click', () => {
        this._pressButton(c.resetBtn, `Reset ${r.shortName} ${c.label}`);
      });
      consList.appendChild(row);
    }

    const badgeCons = this.shadowRoot.getElementById('badgeConsumables');
    badgeCons.textContent = overdueCount > 0 ? `${overdueCount} Overdue` : 'All OK';
    badgeCons.className = `exp-badge ${overdueCount > 0 ? 'warn' : ''}`;

    // 8. Expander 5: Lifetime Stats & Settings
    const totalArea = Math.round(Number(this._getState(r.totalAreaSensor, 0))).toLocaleString();
    const totalCount = this._getState(r.totalCountSensor, '0');
    const totalHours = Math.round(Number(this._getState(r.totalTimeSensor, 0)) / 3600);
    this.shadowRoot.getElementById('badgeStats').textContent = `${totalCount} Cleans · ${totalArea} m²`;
    this.shadowRoot.getElementById('statsStrip').innerHTML = `
      <div class="stat-box"><div class="stat-val">${totalCount}</div><div class="stat-lbl">Total Cleans</div></div>
      <div class="stat-box"><div class="stat-val">${totalArea} m²</div><div class="stat-lbl">Total Area</div></div>
      <div class="stat-box"><div class="stat-val">${totalHours} hrs</div><div class="stat-lbl">Total Time</div></div>
    `;

    const dndOn = this._getState(r.dndSwitch, 'off') === 'on';
    const childOn = this._getState(r.childLockSwitch, 'off') === 'on';
    const vol = Math.round(Number(this._getState(r.volumeNumber, 90)));
    this.shadowRoot.getElementById('toggleDndBtn').textContent = `🌙 DND: ${dndOn ? 'ON' : 'OFF'}`;
    this.shadowRoot.getElementById('toggleChildLockBtn').textContent = `🔒 Child Lock: ${childOn ? 'ON' : 'OFF'}`;
    this.shadowRoot.getElementById('robotVolLabel').textContent = `🔊 Voice: ${vol}%`;
  }

  getCardSize() {
    return 8;
  }
}

// === Custom Element Registration ===

const CLEANING_HUB_VER = 46;
window.HubCore.registerCard(
  'unified-cleaning-hub',
  UnifiedCleaningHub,
  CLEANING_HUB_VER,
  {
    name: 'Unified Roborock Fleet & Cleaning Hub',
    description: 'Custom-designed dual Roborock + RockDock Ultra cleaning command center.',
  },
  (el) => {
    if ((el._cleaningHubVersion || 0) < CLEANING_HUB_VER) {
      el._cleaningHubVersion = CLEANING_HUB_VER;
      el._activeTab = el._activeTab || { downstairs: 'map', upstairs: 'map' };
      el._mapMode = el._mapMode || { downstairs: 'rooms', upstairs: 'rooms' };
      if (el._mapMode.downstairs === 'full') el._mapMode.downstairs = 'rooms';
      if (el._mapMode.upstairs === 'full') el._mapMode.upstairs = 'rooms';
      el._activeZones = el._activeZones || { downstairs: [], upstairs: [] };
      el._activeZoneId = el._activeZoneId || { downstairs: null, upstairs: null };
      el._savedZones = el._savedZones || { downstairs: [], upstairs: [] };
      el._schedules = el._schedules || { downstairs: [], upstairs: [] };
      el._settingsData = el._settingsData || { downstairs: null, upstairs: null };
      el._settingsLoading = el._settingsLoading || { downstairs: false, upstairs: false };
      el._mapDataByRobot = el._mapDataByRobot || { downstairs: null, upstairs: null };
      el._capabilitiesByRobot = el._capabilitiesByRobot || { downstairs: { can_drain_water: false }, upstairs: { can_drain_water: false } };
      el._dockGuardByRobot = el._dockGuardByRobot || {
        downstairs: { enabled: false, saved_volume: 90, redock_count: 0, last_redock_at: 0 },
        upstairs: { enabled: false, saved_volume: 90, redock_count: 0, last_redock_at: 0 }
      };
      el._liveImageUrlByRobot = el._liveImageUrlByRobot || { downstairs: '', upstairs: '' };
      el._liveUpdatedAtByRobot = el._liveUpdatedAtByRobot || { downstairs: 0, upstairs: 0 };
      el._wasRobotActive = el._wasRobotActive || { downstairs: false, upstairs: false };
      el._lastMapEntityState = el._lastMapEntityState || { downstairs: '', upstairs: '' };
      el._boundVisibilityChange = el._boundVisibilityChange || (() => el._onVisibilityChange && el._onVisibilityChange());
      el._lastSignature = '';
      if (el._ensureCleaningModules) void el._ensureCleaningModules();
      if (el._fetchMapGeometry) void el._fetchMapGeometry(false);
      if (el._initialized) el._renderSkeleton();
      if (el._hass) el._updateUI();
      if (el._ensureLivePollState) el._ensureLivePollState(true);
    }
  }
);
