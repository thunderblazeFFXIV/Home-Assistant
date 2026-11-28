/**
 * Home Hub — Canonical House Registry & Shared Device Controls (hub-home-registry.js) v8
 *
 * Load-order role: Loaded in `extra_modules` after `hub-core.js` so Overview,
 * 3D House Map, and device popups share one entity catalog and capability layer.
 * Consults `window.HubProfile` for optional server-side house layout overrides
 * and dispatches `hub-home-registry-ready` once registered.
 *
 * Single source of truth for:
 *   1. window.HubHomeRegistry — Floors, Rooms, Lights, Fans, Climate, Humidifiers,
 *      Dehumidifiers, Air Purifiers, Smoke/CO Detectors, Locks, Appliances, Vacuums, Cameras, Media Players, Vehicles, and Powerwall.
 *      Eliminates duplicate entity catalogs across Overview and 3D House Map.
 *   2. window.HubControls — Canonical RGB color presets, entity capability helpers,
 *      and reusable interactive device inspector controls shared across dashboards.
 */
(() => {
  const HUB_HOME_REG_VER = 8;
  if ((window.__hubHomeRegVer || 0) >= HUB_HOME_REG_VER && window.HubHomeRegistry && window.HubControls) {
    return;
  }
  window.__hubHomeRegVer = HUB_HOME_REG_VER;

  // ===========================================================================
  // 1. Floor Definitions
  // ===========================================================================
  const FLOORS = [
    { id: 'home', label: 'All Home', shortLabel: 'Home', icon: '🏠', accent: '#38bdf8' },
    {
      id: 'first_floor',
      label: 'First Floor',
      shortLabel: '1st Floor',
      icon: '1️⃣',
      accent: '#f59e0b',
      climate: 'climate.kitchen',
      tempSensor: 'sensor.kitchen_temperature',
      humSensor: 'sensor.kitchen_humidity',
      vacuum: 'vacuum.downstairs_roborock',
    },
    {
      id: 'second_floor',
      label: 'Second Floor',
      shortLabel: '2nd Floor',
      icon: '2️⃣',
      accent: '#a78bfa',
      climate: 'climate.upstairs_hallway',
      tempSensor: 'sensor.upstairs_hallway_temperature',
      humSensor: 'sensor.upstairs_hallway_humidity',
      vacuum: 'vacuum.upstairs_roborock',
    },
    {
      id: 'basement',
      label: 'Basement',
      shortLabel: 'Basement',
      icon: '🪜',
      accent: '#64748b',
      tempSensor: 'sensor.basement_basement_dehumidifier_temperature',
      humSensor: 'sensor.basement_basement_dehumidifier_humidity',
    },
    { id: 'outside', label: 'Outside', shortLabel: 'Outside', icon: '🌿', accent: '#34d399' },
  ];

  // ===========================================================================
  // 2. Multi-Entity Appliance & Safety Specs
  // ===========================================================================
  const DEHUMIDIFIER_SPEC = {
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

  const AIR_PURIFIER_SPEC = {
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

  /** Builds the standardized entity-ID bundle for a First Alert Z-Wave/Matter Smoke & CO detector. */
  function makeFirstAlertSpec(prefix, name) {
    return {
      id: `binary_sensor.${prefix}_smoke_alarm`,
      name,
      smokeAlarm: `binary_sensor.${prefix}_smoke_alarm`,
      coAlarm: `binary_sensor.${prefix}_co_alarm`,
      connectivity: `binary_sensor.${prefix}_connectivity`,
      batteryLow: `binary_sensor.${prefix}_battery_low`,
      malfunction: `binary_sensor.${prefix}_malfunction`,
      endOfLife: `binary_sensor.${prefix}_end_of_life`,
      testMode: `binary_sensor.${prefix}_test_mode`,
      silenced: `binary_sensor.${prefix}_silenced`,
      earlyWarning: `binary_sensor.${prefix}_early_warning`,
      batteryStatus: `sensor.${prefix}_battery_status`,
      powerSource: `sensor.${prefix}_power_source`,
      lastSeen: `sensor.${prefix}_last_seen`,
    };
  }

  const SMOKE_DETECTORS = {
    laundry: makeFirstAlertSpec('laundry_room_laundry_smoke_detector', 'Laundry Smoke & CO Detector'),
    upstairs_hallway_1: makeFirstAlertSpec('upstairs_hallway_upstairs_hallway_1', 'Upstairs Hallway 1 Smoke & CO'),
    upstairs_hallway_2: makeFirstAlertSpec('upstairs_hallway_upstairs_hallway_2', 'Upstairs Hallway 2 Smoke & CO'),
  };

  const DISHWASHER_SPEC = {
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

  // ===========================================================================
  // 3. Canonical Room & Entity Catalog (Default Fallback Model)
  // ===========================================================================
  const ROOMS = [
    // ===================== FIRST FLOOR =====================
    {
      id: 'family_room',
      floor: 'first_floor',
      name: 'Family Room',
      short: 'Family Room',
      icon: '🛋️',
      lights: [
        { id: 'light.family_room_center_light_2', name: 'Center Light', icon: '💡' },
        { id: 'light.family_room_ceiling_fan_light', name: 'Ceiling Fan', icon: '🌀', isFan: true },
        { id: 'light.family_room_ceiling_lights', name: 'Ceiling Fan Lights', icon: '🔆', color: true },
      ],
      media: [
        { id: 'media_player.family_room_tv', name: 'Family Room TV', icon: '📺', kind: 'tv' },
        { id: 'media_player.family_room_roku', name: 'Family Room Roku', icon: '🎬', kind: 'roku' },
        { id: 'media_player.family_room_speaker', name: 'Nest Speaker', icon: '🔊', kind: 'speaker' },
      ],
    },
    {
      id: 'kitchen',
      floor: 'first_floor',
      name: 'Kitchen',
      short: 'Kitchen',
      icon: '🍳',
      tempSensor: 'sensor.kitchen_temperature',
      humSensor: 'sensor.kitchen_humidity',
      climate: 'climate.kitchen',
      lights: [
        { id: 'light.kitchen_light_2', name: 'Main Light', icon: '💡' },
        { id: 'light.kitchen_recessed_lights_2', name: 'Recessed Lights', icon: '✨' },
      ],
      media: [{ id: 'media_player.kitchen_display', name: 'Kitchen Nest Hub', icon: '🖥️', kind: 'speaker' }],
      faucet: { id: 'sensor.kitchen_faucet', name: 'Moen Kitchen Faucet' },
      dishwasher: { ...DISHWASHER_SPEC },
      cameras: [{ id: 'camera.kitchen_display', name: 'Kitchen Hub Cam' }],
    },
    {
      id: 'dining_room',
      floor: 'first_floor',
      name: 'Dining Room',
      short: 'Dining',
      icon: '🍽️',
      tempSensor: 'sensor.downstairs_humidifier_temperature',
      humSensor: 'sensor.downstairs_humidifier_humidity',
      lights: [
        { id: 'light.dining_room_light_2', name: 'Chandelier', icon: '🕯️' },
        { id: 'light.dining_room_counter_light_2', name: 'Buffet Counter', icon: '💡' },
      ],
      humidifier: {
        id: 'humidifier.downstairs_humidifier',
        name: 'Downstairs Humidifier',
        humSensor: 'sensor.downstairs_humidifier_humidity',
        tempSensor: 'sensor.downstairs_humidifier_temperature',
        lowWater: 'binary_sensor.downstairs_humidifier_low_water',
        displaySwitch: 'switch.downstairs_humidifier_display',
      },
      airPurifier: { ...AIR_PURIFIER_SPEC },
      vacuum: {
        id: 'vacuum.downstairs_roborock',
        name: 'Downstairs Roborock',
        battery: 'sensor.downstairs_roborock_battery',
      },
    },
    {
      id: 'living_room',
      floor: 'first_floor',
      name: 'Living Room',
      short: 'Living Room',
      icon: '🔥',
      lights: [{ id: 'switch.tree_1', name: 'Christmas Tree', icon: '🎄', optional: true }],
      locks: [{
        id: 'lock.aqara_smart_lock_u400',
        name: 'Front Door Lock (U400)',
        battery: 'sensor.aqara_smart_lock_u400_battery',
      }],
      media: [{ id: 'media_player.living_room_speaker', name: 'Nest Speaker', icon: '🔊', kind: 'speaker' }],
    },
    {
      id: 'laundry_room',
      floor: 'first_floor',
      name: 'Laundry Room',
      short: 'Laundry',
      icon: '🧺',
      lights: [{ id: 'light.laundry_room_light', name: 'Laundry Light', icon: '💡' }],
      smokeDetectors: [{ ...SMOKE_DETECTORS.laundry }],
      cameras: [{ id: 'camera.laundry_room_laundry_room_camera', name: 'Laundry Camera' }],
    },
    {
      id: 'downstairs_bathroom',
      floor: 'first_floor',
      name: '1st Floor Bath',
      short: '1F Bath',
      icon: '🚿',
      lights: [{ id: 'light.downstairs_bathroom_light', name: 'Bathroom Light', icon: '💡' }],
    },
    {
      id: 'downstairs_hallway',
      floor: 'first_floor',
      name: '1st Floor Hall & Entry',
      short: '1F Hall',
      icon: '🚪',
      lights: [{ id: 'light.downstairs_hallway_light', name: 'Hallway Light', icon: '💡' }],
    },
    {
      id: 'garage',
      floor: 'first_floor',
      name: 'Garage & Teslas',
      short: 'Garage',
      icon: '🚗',
      lights: [{ id: 'light.garage_light', name: 'Garage Light', icon: '💡' }],
      locks: [{
        id: 'lock.aqara_smart_lock_u100',
        name: 'Garage Door Lock (U100)',
        battery: 'sensor.aqara_smart_lock_u100_battery',
      }],
      vehicles: [],
    },
    // ===================== SECOND FLOOR =====================
    {
      id: 'master_bedroom',
      floor: 'second_floor',
      name: 'Master Bedroom',
      short: 'Master Bed',
      icon: '🛏️',
      tempSensor: 'sensor.master_bedroom_humidifier_temperature',
      humSensor: 'sensor.master_bedroom_humidifier_humidity_2',
      lights: [
        { id: 'light.master_bedroom_ceiling_light', name: 'Ceiling Light', icon: '💡' },
        { id: 'fan.master_bedroom_ceiling_fan', name: 'Ceiling Fan', icon: '🌀', isFan: true },
        { id: 'light.master_bedroom_hallway_light', name: 'Hallway Light', icon: '💡' },
        { id: 'light.master_bedroom_closet_light', name: 'Closet Light', icon: '🚪' },
        { id: 'switch.master_bedroom_fan', name: 'Floor Fan', icon: '🌀', isFan: true, optional: true },
      ],
      humidifier: {
        id: 'humidifier.master_bedroom_humidifier_2',
        name: 'Master Humidifier',
        humSensor: 'sensor.master_bedroom_humidifier_humidity_2',
        tempSensor: 'sensor.master_bedroom_humidifier_temperature',
        lowWater: 'binary_sensor.master_bedroom_humidifier_low_water_2',
        displaySwitch: 'switch.master_bedroom_humidifier_display_2',
      },
      media: [
        { id: 'media_player.master_bedroom_vizio', name: 'Master Vizio TV', icon: '📺', kind: 'tv' },
        { id: 'media_player.master_bedroom_master_bedroom_roku', name: 'Master Roku', icon: '🎬', kind: 'roku' },
        { id: 'media_player.master_bedroom_display', name: 'Master Nest Hub', icon: '🖥️', kind: 'speaker' },
        { id: 'media_player.master_bedroom', name: 'Master Audio Group', icon: '🔊', kind: 'speaker' },
      ],
    },
    {
      id: 'master_bathroom',
      floor: 'second_floor',
      name: 'Master Bathroom',
      short: 'Master Bath',
      icon: '🛁',
      lights: [
        { id: 'light.vanity_lights_2', name: 'Vanity Lights', icon: '🪞' },
        { id: 'light.bathtub_light_2', name: 'Bathtub Light', icon: '🛁' },
        { id: 'light.shower_light', name: 'Shower Light', icon: '🚿' },
        { id: 'light.shower_fan', name: 'Shower Exhaust Fan', icon: '💨', isFan: true },
      ],
      media: [{ id: 'media_player.master_bathroom_speaker', name: 'Master Bath Speaker', icon: '🔊', kind: 'speaker' }],
    },
    {
      id: 'office',
      floor: 'second_floor',
      name: 'Office',
      short: 'Office',
      icon: '💻',
      lights: [
        { id: 'light.office_light_2', name: 'Office Light', icon: '💡' },
        { id: 'switch.office_desk_fan', name: 'Desk Fan', icon: '🌀', isFan: true, optional: true },
      ],
      media: [{ id: 'media_player.office_display', name: 'Office Nest Hub', icon: '🖥️', kind: 'speaker' }],
      vacuum: {
        id: 'vacuum.upstairs_roborock',
        name: 'Upstairs Roborock',
        battery: 'sensor.upstairs_roborock_battery',
      },
    },
    {
      id: 'playroom',
      floor: 'second_floor',
      name: 'Playroom',
      short: 'Playroom',
      icon: '🎮',
      lights: [
        { id: 'light.playroom_ceiling_light_2', name: 'Ceiling Light', icon: '💡' },
        { id: 'fan.playroom_ceiling_fan', name: 'Ceiling Fan', icon: '🌀', isFan: true },
      ],
      media: [
        { id: 'media_player.playroom_tv', name: 'Playroom TV', icon: '📺', kind: 'tv' },
        { id: 'media_player.playroom_roku', name: 'Playroom Roku', icon: '🎬', kind: 'roku' },
        { id: 'media_player.playroom_display', name: 'Playroom Hub', icon: '🖥️', kind: 'speaker' },
      ],
      cameras: [{ id: 'camera.playroom', name: 'Playroom Camera' }],
    },
    {
      id: 'girls_room',
      floor: 'second_floor',
      name: "Girl's Room",
      short: "Girl's Room",
      icon: '🎀',
      humSensor: 'sensor.girls_room_humidifier_humidity',
      lights: [
        { id: 'light.girl_s_room_ceiling_light_2', name: 'Ceiling Light', icon: '💡' },
        { id: 'fan.girl_s_room_ceiling_fan', name: 'Ceiling Fan', icon: '🌀', isFan: true },
      ],
      humidifier: {
        id: 'humidifier.girls_room_humidifier',
        name: "Girl's Humidifier",
        humSensor: 'sensor.girls_room_humidifier_humidity',
        lowWater: 'binary_sensor.girls_room_humidifier_low_water',
        displaySwitch: 'switch.girls_room_humidifier_display',
      },
    },
    {
      id: 'girls_bathroom',
      floor: 'second_floor',
      name: "Girl's Bathroom",
      short: "Girl's Bath",
      icon: '🪥',
      lights: [
        { id: 'light.girl_s_bathroom_light', name: 'Bathroom Light', icon: '💡' },
        { id: 'light.girl_s_bathroom_fan', name: 'Exhaust Fan', icon: '💨', isFan: true },
      ],
    },
    {
      id: 'guest_room',
      floor: 'second_floor',
      name: 'Guest Room',
      short: 'Guest Room',
      icon: '🛌',
      lights: [
        { id: 'light.guest_room_ceiling_fan_light', name: 'Ceiling Light', icon: '💡' },
        { id: 'fan.guest_room_ceiling_fan', name: 'Ceiling Fan', icon: '🌀', isFan: true },
      ],
      media: [
        { id: 'media_player.master_bedroom_tv', name: 'Guest TV', icon: '📺', kind: 'tv' },
        { id: 'media_player.master_bedroom_roku', name: 'Guest Roku', icon: '🎬', kind: 'roku' },
        { id: 'media_player.guest_room_speaker', name: 'Guest Room Speaker', icon: '🔊', kind: 'speaker' },
      ],
    },
    {
      id: 'upstairs_hallway',
      floor: 'second_floor',
      name: 'Upstairs Hallway',
      short: '2F Hall',
      icon: '🪜',
      tempSensor: 'sensor.upstairs_hallway_temperature',
      humSensor: 'sensor.upstairs_hallway_humidity',
      climate: 'climate.upstairs_hallway',
      lights: [{ id: 'light.upstairs_hallway_closet', name: 'Hallway Closet', icon: '💡', optional: true }],
      smokeDetectors: [
        { ...SMOKE_DETECTORS.upstairs_hallway_1 },
        { ...SMOKE_DETECTORS.upstairs_hallway_2 },
      ],
    },
    // ===================== BASEMENT =====================
    {
      id: 'basement_main',
      floor: 'basement',
      name: 'Basement',
      short: 'Basement',
      icon: '🪜',
      tempSensor: 'sensor.basement_basement_dehumidifier_temperature',
      humSensor: 'sensor.basement_basement_dehumidifier_humidity',
      lights: [{ id: 'light.basement_main_light', name: 'Basement Main Light', icon: '💡' }],
      dehumidifier: { ...DEHUMIDIFIER_SPEC },
      media: [{
        id: 'media_player.basement_tv',
        name: 'Basement TV',
        icon: '📺',
        kind: 'tv',
        wolMac: '',
      }],
      cameras: [{ id: 'camera.basement_camera', name: 'Basement Camera' }],
    },
    // ===================== OUTSIDE =====================
    {
      id: 'outside_main',
      floor: 'outside',
      name: 'Outside',
      short: 'Outside',
      icon: '🌿',
      lights: [
        { id: 'light.driveway_light', name: 'Driveway Light', icon: '💡' },
        { id: 'light.backyard_left_light', name: 'Patio Left Light', icon: '💡' },
        { id: 'light.backyard_middle_light', name: 'Patio Center Light', icon: '💡' },
        { id: 'light.backyard_right_light', name: 'Patio Right Light', icon: '💡' },
      ],
      cameras: [{ id: 'camera.front_door_doorbell', name: 'Front Doorbell' }],
      powerwall: {
        battery: 'sensor.front_yard_powerwall_percentage_charged',
        solar: 'sensor.front_yard_powerwall_solar_power',
        power: 'sensor.front_yard_powerwall_battery_power',
        load: 'sensor.front_yard_powerwall_load_power',
        backup: 'binary_sensor.front_yard_powerwall_backup_capable',
        stormWatch: 'switch.front_yard_powerwall_storm_watch',
        gridCharge: 'switch.front_yard_powerwall_allow_charging_from_grid',
      },
    },
  ];

  // ===========================================================================
  // 4. Device Capability & Color Helpers (window.HubControls)
  // ===========================================================================
  // Return defensive clones from registry accessors so per-card UI mutations never corrupt shared state.
  const deepClone = (obj) => JSON.parse(JSON.stringify(obj));

  const COLOR_PRESETS = Object.freeze([
    Object.freeze({ name: 'Warm White', rgb: [255, 214, 170], hex: '#ffd6aa' }),
    Object.freeze({ name: 'Daylight', rgb: [255, 250, 244], hex: '#fffaf4' }),
    Object.freeze({ name: 'Cozy Amber', rgb: [255, 147, 41], hex: '#ff9329' }),
    Object.freeze({ name: 'Cinema Blue', rgb: [56, 189, 248], hex: '#38bdf8' }),
    Object.freeze({ name: 'Sunset Pink', rgb: [236, 72, 153], hex: '#ec4899' }),
    Object.freeze({ name: 'Emerald', rgb: [16, 185, 129], hex: '#10b981' }),
    Object.freeze({ name: 'Royal Purple', rgb: [168, 85, 247], hex: '#a855f7' }),
  ]);

  /** Returns true if a light supports brightness dimming or a fan exposes variable percentage speed. */
  function isDimmable(st, entityId = '') {
    if (!st || !st.attributes) return false;
    const a = st.attributes;
    if (String(entityId).startsWith('fan.')) {
      return typeof a.percentage === 'number' || typeof a.percentage_step === 'number';
    }
    return typeof a.brightness === 'number'
      || (Array.isArray(a.supported_color_modes) && a.supported_color_modes.some((m) => m !== 'onoff'));
  }

  /** Returns true if a light entity advertises RGB/HS/XY color modes in Home Assistant. */
  function supportsColor(st, entityId = '') {
    if (!st || !st.attributes || String(entityId).startsWith('fan.')) return false;
    const modes = st.attributes.supported_color_modes;
    return Array.isArray(modes) && modes.some((m) => ['rgb', 'hs', 'xy', 'rgbw', 'rgbww'].includes(m));
  }

  /** Normalizes HA light `brightness` (0–255) or fan `percentage` (0–100) into an integer percent. */
  function getBrightnessPct(st, entityId = '') {
    if (!st) return 0;
    const s = String(st.state || '').toLowerCase();
    const a = st.attributes || {};
    if (String(entityId).startsWith('fan.')) {
      return typeof a.percentage === 'number' ? Math.round(a.percentage) : (s === 'on' ? 100 : 0);
    }
    if (typeof a.brightness === 'number') {
      return Math.max(1, Math.round((a.brightness / 255) * 100));
    }
    return s === 'on' ? 100 : 0;
  }

  /** Renders clickable RGB preset swatch buttons carrying `data-rgb="r,g,b"`. */
  function renderColorSwatchesHtml(cls = 'hub-color-swatch') {
    return COLOR_PRESETS.map(
      (c) => `<button type="button" class="${cls}" data-rgb="${c.rgb.join(',')}" style="background:${c.hex};" title="${c.name}"></button>`
    ).join('');
  }

  // ===========================================================================
  // 5. Profile-Aware Model Accessors & Public Exports
  // ===========================================================================
  /** Prefers server-supplied `HubProfile.get().house.floors` over the built-in fallback catalog. */
  function getActiveFloors() {
    const profHouse = window.HubProfile && window.HubProfile.get().house;
    if (profHouse && Array.isArray(profHouse.floors) && profHouse.floors.length) {
      return deepClone(profHouse.floors);
    }
    return deepClone(FLOORS);
  }

  /** Prefers server-supplied `HubProfile.get().house.rooms` over the built-in fallback catalog. */
  function getActiveRooms() {
    const profHouse = window.HubProfile && window.HubProfile.get().house;
    if (profHouse && Array.isArray(profHouse.rooms) && profHouse.rooms.length) {
      return deepClone(profHouse.rooms);
    }
    return deepClone(ROOMS);
  }

  window.HubHomeRegistry = Object.freeze({
    VERSION: HUB_HOME_REG_VER,
    DISHWASHER_SPEC: Object.freeze({ ...DISHWASHER_SPEC }),
    DEHUMIDIFIER_SPEC: Object.freeze({ ...DEHUMIDIFIER_SPEC }),
    AIR_PURIFIER_SPEC: Object.freeze({ ...AIR_PURIFIER_SPEC }),
    SMOKE_DETECTORS: Object.freeze({ ...SMOKE_DETECTORS }),
    getOverviewModel: () => ({ floors: getActiveFloors(), rooms: getActiveRooms() }),
    getFloor: (id) => getActiveFloors().find((f) => f.id === id) || null,
    getRoom: (id) => getActiveRooms().find((r) => r.id === id) || null,
  });

  window.HubControls = Object.freeze({
    VERSION: HUB_HOME_REG_VER,
    COLOR_PRESETS,
    isDimmable,
    supportsColor,
    getBrightnessPct,
    renderColorSwatchesHtml,
  });

  try {
    window.dispatchEvent(new Event('hub-home-registry-ready'));
  } catch (_) {}
})();
