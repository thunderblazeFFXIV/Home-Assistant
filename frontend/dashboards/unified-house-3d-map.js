/**
 * Unified 3D House Map & Room Presence Hub (custom:unified-house-3d-map) — v4 (True 3D WebGL / Three.js Dollhouse)
 * Home Hub — True 3D Interactive Architectural Dollhouse with Real 3D Walls, Furniture, Lighting & Avatars
 *
 * Architecture Overview:
 *  - Floorplan & Device Catalog: Polygon rooms traced from floorplan coordinates, device pins, and profile-backed people.
 *  - State & Presence Engine: Optimistic local overlays, signature-based HA state diffing, and BLE/GPS/schedule presence resolution.
 *  - Three.js WebGL Engine: On-demand rendering (_requestRender), shared singleton WebGLRenderer (prevents iOS WKWebView context
 *    exhaustion), zero-PointLight emissive room shader architecture, procedural canvas textures, and architectural primitives.
 *  - Camera, Raycasting & 2D HUD: Spherical orbit/pan/pinch controls, floor-mesh raycasting for tap-to-toggle & long-press inspect,
 *    and 3D-to-2D projected HUD badges/orbs updated via transform caching.
 *  - Shell, Panels & Modals: Delegated touch/pointerup + click handling (zero missed taps on iOS), diffed side panels, and
 *    <hub-modal> device/room/people inspectors with live WebRTC camera stream borrowing and shared appliance cards.
 */

class UnifiedHouse3DMap extends (window.HubCardBase || HTMLElement) {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._rendered = false;
    this._houseMapVersion = 61;
    this._modalCamViewEl = null;
    this._modalApplianceEl = null;
    this._lastModalTargetKey = '';

    // View & Camera State
    this._activeFloor = 'downstairs'; // 'downstairs' | 'upstairs' | 'both' | 'exterior'
    this._filterCategory = 'all';     // 'all' | 'active' | 'lights' | 'media' | 'climate'
    this._pinMode = 'smart';          // 'smart' (1 clean primary light orb + active devices per room) | 'all' (every bulb)
    this._showPeople = false;         // Hidden automatically until real room-presence sensors (e.g. Bermuda BLE) are configured
    this._showLabels = false;         // false = compact circular glowing orbs (like Reddit 3D demo), true = show text labels
    this._selectedRoomId = null;
    this._modal = null;               // { type: 'device' | 'room' | 'people', entityId?, roomId? }

    // Optimistic state cache for instant visual & 3D light feedback
    this._optimistic = {};
    this._presenceStore = { overrides: {}, sensor_map: {}, updated_at: 0 };
    this._peopleResolved = [];
    this._discoveredPresenceSensors = [];
    this._initialStoreFetched = false;

    // Interaction guards & HTML diff caches so set hass() never wipes DOM mid-tap or flickers
    this._isInteracting = false;
    this._suppressClickUntil = 0;
    this._lastActivationTs = 0;
    this._longPressTimer = null;
    this._downPos = null;
    this._downTime = 0;
    this._lastWhatsOnHtml = '';
    this._lastPeopleHtml = '';
    this._lastRoomsHtml = '';
    this._lastPeople3DSig = '';

    // Three.js WebGL Engine state
    this._threeLoaded = false;
    this._threeLoading = false;
    this._scene = null;
    this._camera = null;
    this._renderer = null;
    this._raycaster = null;
    this._rafId = null;
    this._needsRender = false;
    this._roomMeshes = {};     // { [roomId]: { floorMesh, floorMat, wallMeshes, wallMat, glowMesh, borderLine, borderMat, group, worldCenter } }
    this._device3DNodes = {};  // { [entityId]: { dev, orbMesh, orbMat, leaderLine, lineMat, worldPos } }
    this._person3DNodes = {};  // { [personId]: { person, group, worldPos } }
    this._hudNodes = {};       // { [key]: HTMLElement }

    // Custom 3D Orbit Camera Spherical Coordinates (smoothly damped toward _camGoal)
    this._camTarget = { x: 0, y: 0.15, z: 0.45 };
    this._camTheta = -0.26;    // Horizontal azimuth angle (radians)
    this._camPhi = 0.94;       // Interior perspective angle (radians)
    this._camDistance = 17.2;  // Closer framing so the 3D dollhouse fills the canvas
    this._camGoal = {
      x: 0,
      y: 0.15,
      z: 0.45,
      theta: -0.26,
      phi: 0.94,
      distance: 17.2,
    };
    this._camAnimating = false;
    this._orbitDrag = null;

    this._initCatalog();
  }

  // ============================================================================
  // FLOORPLAN, ROOM & DEVICE CATALOG
  // ============================================================================

  // Populate per-floor room polygons, landmarks, device catalogs, and O(1) lookup indices (_roomById / _deviceById)
  _initCatalog() {
    const profHouse = (window.HubProfile && window.HubProfile.get().house) || {};
    this._peopleCatalog = Array.isArray(profHouse.people) && profHouse.people.length
      ? profHouse.people
      : [];

    // Pixel-accurate floorplan polygons in 0..100% map space traced directly from the Downstairs & Upstairs Roborock LiDAR maps
    this._floors = {
      downstairs: {
        id: 'downstairs',
        title: '1st Floor · Downstairs & Tandem Garage',
        shortTitle: '1️⃣ Downstairs (1F)',
        subtitle: 'Exact 1F Floorplan + Attached Tandem 2-Car Tesla Garage · Door to Garage & Backyard',
        roborockEntity: 'vacuum.downstairs_roborock',
        roborockRoomSensor: 'sensor.downstairs_roborock_current_room',
        thermostatEntity: 'climate.kitchen',
        landmarks: [
          { id: 'lm_front_door', label: '🚪 Front Door', x: 37.5, y: 92, h: 0.45 },
          { id: 'lm_stairs_up', label: '🪜 Stairs UP to 2F', x: 35, y: 74, h: 1.65 },
          { id: 'lm_basement_door', label: '🚪 Basement Door', x: 35, y: 62.5, h: 0.9 },
          { id: 'lm_fireplace', label: '🔥 Fireplace', x: 83.5, y: 79.5, h: 0.95 },
          { id: 'lm_garage_door_int', label: '🚪 Door to Garage', x: 85, y: 31, h: 1.25 },
          { id: 'lm_laundry_backyard_door', label: '🌿 Backyard Door', x: 19, y: 9, h: 1.1 },
          { id: 'lm_backyard_door', label: '🌿 Garage Back Door', x: 91.5, y: 9, h: 1.1 },
          { id: 'lm_overhead_garage', label: '🚗 Garage Door', x: 95.5, y: 92, h: 0.65 },
        ],
        rooms: [
          {
            id: 'backyard',
            name: 'Back Yard & Patio',
            shortName: 'Backyard',
            floor: 'downstairs',
            poly: [[10, 0], [105, 0], [105, 10], [10, 10]],
            rect: { x: 10, y: 0, w: 95, h: 10 },
            labelPos: [58, 4.5],
            floorHex: 0x3b6e3c,
            floorType: 'grass',
            borderHex: 0x4ade80,
            isOutdoor: true,
            devices: [
              { id: 'light.backyard_middle_light', name: 'Patio Center Light', short: 'Center', kind: 'light', icon: '💡', mapX: 63, mapY: 8.4, primary: true },
              { id: 'light.backyard_left_light', name: 'Backyard Left Light', short: 'Left', kind: 'light', icon: '💡', mapX: 19, mapY: 8.4 },
              { id: 'light.backyard_right_light', name: 'Patio Right Light', short: 'Right', kind: 'light', icon: '💡', mapX: 78, mapY: 8.4 },
            ],
          },
          {
            id: 'laundry_room',
            name: 'Laundry Room',
            shortName: 'Laundry',
            floor: 'downstairs',
            // Flush West wall at X:10 & flush South edge at Y:36 matching Family Room!
            poly: [[10, 10], [28, 10], [28, 36], [10, 36]],
            rect: { x: 10, y: 10, w: 18, h: 26 },
            labelPos: [19, 23],
            floorHex: 0xe6dfd5,
            floorType: 'tile',
            wallHex: 0xa27e9c,
            borderHex: 0xc084fc,
            devices: [
              { id: 'light.laundry_room_light', name: 'Laundry Light', short: 'Light', kind: 'light', icon: '💡', mapX: 19, mapY: 22, primary: true },
              { id: 'camera.laundry_room_laundry_room_camera', name: 'Laundry Camera', short: 'Cam', kind: 'camera', icon: '📷', mapX: 12.5, mapY: 27, primary: true },
              {
                id: 'binary_sensor.laundry_room_laundry_smoke_detector_smoke_alarm',
                name: 'Laundry Smoke & CO Detector',
                short: 'Smoke/CO',
                kind: 'smoke_detector',
                icon: '🛡️',
                mapX: 24.5,
                mapY: 14.5,
                smokeAlarm: 'binary_sensor.laundry_room_laundry_smoke_detector_smoke_alarm',
                coAlarm: 'binary_sensor.laundry_room_laundry_smoke_detector_co_alarm',
                connectivity: 'binary_sensor.laundry_room_laundry_smoke_detector_connectivity',
                batteryLow: 'binary_sensor.laundry_room_laundry_smoke_detector_battery_low',
                malfunction: 'binary_sensor.laundry_room_laundry_smoke_detector_malfunction',
                endOfLife: 'binary_sensor.laundry_room_laundry_smoke_detector_end_of_life',
                testMode: 'binary_sensor.laundry_room_laundry_smoke_detector_test_mode',
                silenced: 'binary_sensor.laundry_room_laundry_smoke_detector_silenced',
                earlyWarning: 'binary_sensor.laundry_room_laundry_smoke_detector_early_warning',
                batteryStatus: 'sensor.laundry_room_laundry_smoke_detector_battery_status',
                powerSource: 'sensor.laundry_room_laundry_smoke_detector_power_source',
                lastSeen: 'sensor.laundry_room_laundry_smoke_detector_last_seen',
              },
            ],
          },
          {
            id: 'downstairs_bathroom',
            name: 'Downstairs Bath',
            shortName: '1F Bath',
            floor: 'downstairs',
            poly: [[28, 10], [42, 10], [42, 25], [28, 25]],
            rect: { x: 28, y: 10, w: 14, h: 15 },
            labelPos: [35, 18],
            floorHex: 0xd6d3d1,
            floorType: 'tile',
            borderHex: 0xf59e0b,
            devices: [
              { id: 'light.downstairs_bathroom_light', name: 'Downstairs Bath Light', short: 'Light', kind: 'light', icon: '💡', mapX: 35, mapY: 16, primary: true },
            ],
          },
          {
            id: 'downstairs_hallway',
            name: 'Downstairs Hallway',
            shortName: '1F Hall',
            floor: 'downstairs',
            poly: [[28, 25], [42, 25], [42, 36], [28, 36]],
            rect: { x: 28, y: 25, w: 14, h: 11 },
            labelPos: [35, 31],
            floorHex: 0xe2e8f0,
            floorType: 'tile',
            borderHex: 0x2dd4bf,
            devices: [
              { id: 'light.downstairs_hallway_light', name: 'Downstairs Hallway Light', short: 'Hall Light', kind: 'light', icon: '💡', mapX: 35, mapY: 30, primary: true },
            ],
          },
          {
            id: 'dining_room',
            name: 'Dining Room',
            shortName: 'Dining Room',
            floor: 'downstairs',
            poly: [[42, 10], [85, 10], [85, 36], [42, 36]],
            rect: { x: 42, y: 10, w: 43, h: 26 },
            labelPos: [63, 24],
            floorHex: 0x8a5e3c,
            floorType: 'wood',
            borderHex: 0x60a5fa,
            tempSensor: 'sensor.downstairs_humidifier_temperature',
            humSensor: 'sensor.downstairs_humidifier_humidity',
            devices: [
              { id: 'light.dining_room_light_2', name: 'Dining Chandelier', short: 'Chandelier', kind: 'light', icon: '💡', mapX: 63, mapY: 22, primary: true },
              { id: 'light.dining_room_counter_light_2', name: 'Dining Counter Light', short: 'Counter', kind: 'light', icon: '💡', mapX: 46, mapY: 25 },
              { id: 'vacuum.downstairs_roborock', name: 'Downstairs Roborock', short: 'Roborock', kind: 'vacuum', icon: '🤖', mapX: 46, mapY: 13, primary: true },
              { id: 'humidifier.downstairs_humidifier', name: 'Downstairs Humidifier', short: 'Humidifier', kind: 'humidifier', icon: '💨', mapX: 44.2, mapY: 36.0, primary: true, humSensor: 'sensor.downstairs_humidifier_humidity', tempSensor: 'sensor.downstairs_humidifier_temperature', mistEntity: 'number.downstairs_humidifier_mist_level', displaySwitch: 'switch.downstairs_humidifier_display' },
              {
                id: 'fan.dining_room_downstairs_air_purifier_purifier',
                name: 'Downstairs Air Purifier',
                short: 'Purifier',
                kind: 'air_purifier',
                icon: '🍃',
                mapX: 81.5,
                mapY: 14.5,
                primary: true,
                iaqSensor: 'sensor.dining_room_downstairs_air_purifier_indoor_air_quality',
                pm10Sensor: 'sensor.dining_room_downstairs_air_purifier_particulate_matter_10',
                preFilter: 'sensor.dining_room_downstairs_air_purifier_pre_filter',
                max2Filter: 'sensor.dining_room_downstairs_air_purifier_max2_filter',
                lightSwitch: 'switch.dining_room_downstairs_air_purifier_light',
                timerSelect: 'select.dining_room_downstairs_air_purifier_current_timer',
                timerRemaining: 'sensor.dining_room_downstairs_air_purifier_timer_remaining',
                sensitivitySelect: 'select.dining_room_downstairs_air_purifier_smart_mode_sensitivity',
                washFreqSelect: 'select.dining_room_downstairs_air_purifier_pre_filter_wash_frequency',
              },
            ],
          },
          {
            id: 'kitchen',
            name: 'Kitchen',
            shortName: 'Kitchen',
            floor: 'downstairs',
            // Flush to X:85 (shared interior wall with Attached Garage, matching Photo 1 cabinets & range!)
            poly: [[48, 36], [85, 36], [85, 64], [48, 64]],
            rect: { x: 48, y: 36, w: 37, h: 28 },
            labelPos: [66, 52],
            floorHex: 0x8a5e3c,
            floorType: 'wood',
            borderHex: 0x2dd4bf,
            tempSensor: 'sensor.kitchen_temperature',
            humSensor: 'sensor.kitchen_humidity',
            devices: [
              { id: 'light.kitchen_light_2', name: 'Kitchen Main Light', short: 'Main Light', kind: 'light', icon: '💡', mapX: 73, mapY: 54, primary: true },
              { id: 'light.kitchen_recessed_lights_2', name: 'Kitchen Recessed Lights', short: 'Recessed', kind: 'light', icon: '💡', mapX: 62, mapY: 42 },
              { id: 'sensor.kitchen_faucet', name: 'Moen Kitchen Faucet', short: 'Faucet', kind: 'faucet', icon: '🚰', mapX: 57.2, mapY: 47.4, primary: true },
              {
                id: 'sensor.kitchen_dishwasher_machine_state',
                name: 'Kitchen Dishwasher',
                short: 'Dishwasher',
                kind: 'dishwasher',
                icon: '🍽️',
                mapX: 68.2,
                mapY: 44.8,
                primary: true,
                powerEntity: 'binary_sensor.kitchen_dishwasher_power',
                jobState: 'sensor.kitchen_dishwasher_job_state',
                completionTime: 'sensor.kitchen_dishwasher_completion_time',
                remoteControl: 'binary_sensor.kitchen_dishwasher_remote_control',
                cycleEntity: 'select.kitchen_dishwasher_cycle',
                powerW: 'sensor.kitchen_dishwasher_power',
                startBtn: 'button.kitchen_dishwasher_start',
                pauseBtn: 'button.kitchen_dishwasher_pause',
                resumeBtn: 'button.kitchen_dishwasher_resume',
                cancelBtn: 'button.kitchen_dishwasher_cancel',
                cancelDrainBtn: 'button.kitchen_dishwasher_cancel_and_drain',
                sanitizeSwitch: 'switch.kitchen_dishwasher_sanitize',
                highTempSwitch: 'switch.kitchen_dishwasher_high_temp_wash',
                speedBoosterSwitch: 'switch.kitchen_dishwasher_speed_booster',
              },
              { id: 'climate.kitchen', name: 'Downstairs Thermostat', short: 'Climate', kind: 'climate', icon: '🌡️', mapX: 49.5, mapY: 59, primary: true, tempSensor: 'sensor.kitchen_temperature', humSensor: 'sensor.kitchen_humidity' },
              { id: 'media_player.kitchen_display', name: 'Kitchen Nest Hub', short: 'Nest Hub', kind: 'speaker', icon: '🖥️', mapX: 80, mapY: 56, primary: true, cameraEntity: 'camera.kitchen_display' },
            ],
          },
          {
            id: 'family_room',
            name: 'Family Room',
            shortName: 'Family Room',
            floor: 'downstairs',
            // Exact Roborock L-Shape open to Kitchen/Dining & wrapping above/left of Staircase (X:30..40, Y:63..84) + flush threshold at Y:64 into Living Room doorway
            poly: [[10, 36], [48, 36], [48, 64], [40, 64], [40, 63], [30, 63], [30, 90], [10, 90]],
            rect: { x: 10, y: 36, w: 38, h: 54 },
            labelPos: [23, 56],
            floorHex: 0x8a5e3c,
            floorType: 'wood',
            borderHex: 0xf97316,
            devices: [
              { id: 'light.family_room_center_light_2', name: 'Family Center Light', short: 'Lights', kind: 'light', icon: '💡', mapX: 25, mapY: 54, primary: true },
              { id: 'light.family_room_ceiling_fan_light', name: 'Family Ceiling Fan', short: 'Fan', kind: 'fan_light', icon: '🌀', mapX: 21, mapY: 46, primary: true },
              { id: 'light.family_room_ceiling_lights', name: 'Ceiling Fan Lights', short: 'Fan Lights', kind: 'light', icon: '🔆', mapX: 24, mapY: 50 },
              { id: 'switch.tree_1', name: 'Family Tree Light', short: 'Tree', kind: 'light', icon: '🌲', mapX: 13, mapY: 42, primary: true },
              { id: 'media_player.family_room_tv', name: 'Family Room TV', short: 'TV', kind: 'tv', icon: '📺', mapX: 19, mapY: 37.5, primary: true, pairedRoku: 'media_player.family_room_roku' },
              { id: 'media_player.stream_soundbar', name: 'Stream Soundbar', short: 'Soundbar', kind: 'speaker', icon: '🎵', mapX: 19, mapY: 40.5, primary: true },
              { id: 'media_player.family_room_roku', name: 'Family Room Roku', short: 'Roku', kind: 'roku', icon: '🎬', mapX: 24, mapY: 38 },
              { id: 'media_player.family_room_speaker', name: 'Family Room Speaker', short: 'Speaker', kind: 'speaker', icon: '🔊', mapX: 14.5, mapY: 39, primary: true },
            ],
          },
          {
            id: 'living_room',
            name: 'Living Room & Front Entry',
            shortName: 'Living Room',
            floor: 'downstairs',
            // Exact Roborock Blue Polygon flush to Garage wall at X:85 + Entry Foyer strip in front of Staircase & Front Door
            poly: [[40, 64], [85, 64], [85, 90], [30, 90], [30, 84], [40, 84]],
            rect: { x: 30, y: 64, w: 55, h: 26 },
            labelPos: [64, 77],
            floorHex: 0x8a5e3c,
            floorType: 'wood',
            borderHex: 0x38bdf8,
            devices: [
              { id: 'media_player.living_room_speaker', name: 'Living Room Nest Audio', short: 'Nest Audio', kind: 'speaker', icon: '🔊', mapX: 83.2, mapY: 73.5, primary: true },
              {
                id: 'lock.aqara_smart_lock_u400',
                name: 'Front Door Lock (U400)',
                short: 'Front Lock',
                kind: 'lock',
                icon: '🔒',
                mapX: 37.5,
                mapY: 88.5,
                primary: true,
                batterySensor: 'sensor.aqara_smart_lock_u400_battery',
              },
            ],
          },
          {
            id: 'garage',
            name: 'Tandem 2-Car Tesla Garage',
            shortName: 'Tandem Garage',
            floor: 'downstairs',
            // Attached Tandem Garage flush with house exterior perimeter (X:85..105, Y:10..90)!
            poly: [[85, 10], [105, 10], [105, 90], [85, 90]],
            rect: { x: 85, y: 10, w: 20, h: 80 },
            labelPos: [95.5, 52],
            floorHex: 0x9ca3af,
            floorType: 'concrete',
            wallStyle: 'garage',
            borderHex: 0x10b981,
            devices: [
              { id: 'light.garage_light', name: 'Garage Shop Light', short: 'Light', kind: 'light', icon: '💡', mapX: 95.5, mapY: 52, primary: true },
              {
                id: 'lock.aqara_smart_lock_u100',
                name: 'Garage Door Lock (U100)',
                short: 'Garage Lock',
                kind: 'lock',
                icon: '🔒',
                mapX: 86.2,
                mapY: 50,
                primary: true,
                batterySensor: 'sensor.aqara_smart_lock_u100_battery',
              },
              {
                id: 'lock.vehicle_1_lock',
                name: 'Vehicle 1 (Front Bay)',
                short: 'EV 1',
                kind: 'tesla',
                icon: '🚘',
                mapX: 95.5,
                mapY: 36,
                primary: true,
                carKey: 'vehicle_1',
                lockEntity: 'lock.vehicle_1_lock',
                chargeSwitch: 'switch.vehicle_1_charge',
                climateEntity: 'climate.vehicle_1_climate',
                batterySensor: 'sensor.vehicle_1_battery_level',
                rangeSensor: 'sensor.vehicle_1_battery_range',
              },
              {
                id: 'lock.vehicle_2_lock',
                name: 'Vehicle 2 (Rear Bay)',
                short: 'EV 2',
                kind: 'tesla',
                icon: '🚙',
                mapX: 95.5,
                mapY: 69,
                primary: true,
                carKey: 'vehicle_2',
                lockEntity: 'lock.vehicle_2_lock',
                chargeSwitch: 'switch.vehicle_2_charge',
                climateEntity: 'climate.vehicle_2_climate',
                batterySensor: 'sensor.vehicle_2_battery_level',
                rangeSensor: 'sensor.vehicle_2_battery_range',
              },
              {
                id: 'sensor.front_yard_powerwall_percentage_charged',
                name: 'Tesla Powerwall 3 & Solar',
                short: 'Powerwall',
                kind: 'powerwall',
                icon: '🔋',
                mapX: 102.5,
                mapY: 22,
                primary: true,
                socSensor: 'sensor.front_yard_powerwall_percentage_charged',
                solarSensor: 'sensor.front_yard_powerwall_solar_power',
                loadSensor: 'sensor.front_yard_powerwall_load_power',
              },
            ],
          },
        ],
      },

      upstairs: {
        id: 'upstairs',
        title: '2nd Floor · Upstairs',
        shortTitle: '2️⃣ Upstairs (2F)',
        subtitle: 'Exact Roborock 2F Map · Red Line Stairs Down · 1st L: Closet · 1st R: Playroom · 2nd L: Master Bed · Straight: Guest Bed · Opposite: Girls Bath · Corner: Girls Bed',
        roborockEntity: 'vacuum.upstairs_roborock',
        roborockRoomSensor: 'sensor.upstairs_roborock_current_room',
        thermostatEntity: 'climate.upstairs_hallway',
        landmarks: [
          { id: 'lm_stairs_down', label: '🛑 Red Line · ⬇ Stairs DOWN', x: 26, y: 28, h: 0.25, isRed: true },
          { id: 'lm_1l_closet', label: '🚪 1st L: Closet', x: 51, y: 29.5, h: 0.7 },
          { id: 'lm_1r_playroom', label: '🚪 1st R: Playroom', x: 35, y: 37, h: 0.7 },
          { id: 'lm_2l_master', label: '🚪 2nd L: Master', x: 50, y: 37, h: 0.7 },
        ],
        rooms: [
          {
            id: 'office',
            name: 'Office',
            shortName: 'Office',
            floor: 'upstairs',
            // Flush with Master Bedroom West wall (X:38) & Stairwell North edge (Y:25) — warm cherry hardwood floor & light grey walls!
            poly: [[6, 4], [38, 4], [38, 25], [6, 25]],
            rect: { x: 6, y: 4, w: 32, h: 21 },
            labelPos: [20, 15],
            floorHex: 0x8b4513,
            floorTintHex: 0xd98a5b,
            floorType: 'wood',
            wallHex: 0xd3d8df,
            borderHex: 0x2dd4bf,
            devices: [
              { id: 'light.office_light_2', name: 'Office Ceiling Light', short: 'Light', kind: 'light', icon: '💡', mapX: 21, mapY: 15, primary: true },
              { id: 'switch.office_desk_fan', name: 'Office Desk Fan', short: 'Desk Fan', kind: 'fan_light', icon: '🌀', mapX: 12.5, mapY: 8.5, primary: true },
              { id: 'media_player.office_display', name: 'Office Nest Hub', short: 'Nest Hub', kind: 'speaker', icon: '🖥️', mapX: 28.5, mapY: 7.5, primary: true },
              { id: 'vacuum.upstairs_roborock', name: 'Upstairs Roborock', short: 'Roborock', kind: 'vacuum', icon: '🤖', mapX: 33.2, mapY: 7.0, primary: true },
            ],
          },
          {
            id: 'bedroom',
            name: 'Master Bedroom (2nd Door Left)',
            shortName: 'Master Bed',
            floor: 'upstairs',
            // Flush North (Y:4) & East (X:92) perimeter walls; NW corridor (Y:4..12.5) connects straight into Office, Walk-In Closet sits South of corridor!
            poly: [[38, 4], [92, 4], [92, 45], [47, 45], [47, 33], [54, 33], [54, 25], [38, 25]],
            rect: { x: 38, y: 4, w: 54, h: 41 },
            labelPos: [72, 24],
            floorHex: 0xcabca6,
            floorType: 'carpet',
            wallHex: 0xdfd3be,
            borderHex: 0x60a5fa,
            tempSensor: 'sensor.master_bedroom_humidifier_temperature',
            humSensor: 'sensor.master_bedroom_humidifier_humidity_2',
            devices: [
              { id: 'light.master_bedroom_ceiling_light', name: 'Master Ceiling Light', short: 'Light', kind: 'light', icon: '💡', mapX: 72, mapY: 23, primary: true },
              { id: 'fan.master_bedroom_ceiling_fan', name: 'Master Ceiling Fan', short: 'Ceil Fan', kind: 'fan_light', icon: '🌀', mapX: 72, mapY: 16, primary: true },
              { id: 'switch.master_bedroom_fan', name: 'Master Bedroom Fan', short: 'Bed Fan', kind: 'fan_light', icon: '🌬️', mapX: 79.5, mapY: 36 },
              { id: 'light.master_bedroom_closet_light', name: 'Master Walk-In Closet Light', short: 'Walk-In Closet', kind: 'light', icon: '💡', mapX: 46, mapY: 19 },
              { id: 'light.master_bedroom_hallway_light', name: 'Master Entry Light', short: 'Entry', kind: 'light', icon: '💡', mapX: 46.5, mapY: 8.5 },
              { id: 'media_player.master_bedroom_vizio', name: 'Master Bedroom TV', short: 'TV', kind: 'tv', icon: '📺', mapX: 88.5, mapY: 22.5, primary: true, pairedRoku: 'media_player.master_bedroom_roku' },
              { id: 'media_player.master_bedroom_roku', name: 'Master Bedroom Roku', short: 'Roku', kind: 'roku', icon: '🎬', mapX: 88.5, mapY: 27.5 },
              { id: 'media_player.master_bedroom_display', name: 'Master Nest Hub', short: 'Nest Hub', kind: 'speaker', icon: '🖥️', mapX: 57.5, mapY: 15.5, primary: true },
              { id: 'humidifier.master_bedroom_humidifier_2', name: 'Master Humidifier', short: 'Humidifier', kind: 'humidifier', icon: '💨', mapX: 64.5, mapY: 8.5, primary: true, humSensor: 'sensor.master_bedroom_humidifier_humidity_2', tempSensor: 'sensor.master_bedroom_humidifier_temperature', mistEntity: 'number.master_bedroom_humidifier_mist_level_2', displaySwitch: 'switch.master_bedroom_humidifier_display_2' },
            ],
          },
          {
            id: 'playroom',
            name: 'Playroom (1st Door Right)',
            shortName: 'Playroom',
            floor: 'upstairs',
            // Flush West wall at X:6 meeting Guest Bedroom cleanly at Y:64 (start of 45° hallway chamfer!)
            poly: [[6, 32], [37, 32], [37, 64], [6, 64]],
            rect: { x: 6, y: 32, w: 31, h: 32 },
            labelPos: [21, 48],
            floorHex: 0xc5b7a2,
            floorType: 'carpet',
            borderHex: 0x2dd4bf,
            devices: [
              { id: 'light.playroom_ceiling_light_2', name: 'Playroom Ceiling Light', short: 'Light', kind: 'light', icon: '💡', mapX: 21, mapY: 48, primary: true },
              { id: 'fan.playroom_ceiling_fan', name: 'Playroom Ceiling Fan', short: 'Fan', kind: 'fan_light', icon: '🌀', mapX: 21, mapY: 40, primary: true },
              { id: 'media_player.playroom_tv', name: 'Playroom TV', short: 'TV', kind: 'tv', icon: '📺', mapX: 11, mapY: 49, primary: true, pairedRoku: 'media_player.playroom_roku' },
              { id: 'media_player.playroom_roku', name: 'Playroom Roku', short: 'Roku', kind: 'roku', icon: '🎬', mapX: 11, mapY: 57 },
              { id: 'media_player.playroom_display', name: 'Playroom Nest Hub', short: 'Nest Hub', kind: 'speaker', icon: '🖥️', mapX: 30, mapY: 42 },
              { id: 'camera.playroom', name: 'Playroom Camera', short: 'Cam', kind: 'camera', icon: '📷', mapX: 30, mapY: 58, primary: true },
            ],
          },
          {
            id: 'upstairs_hallway',
            name: 'Upstairs Hallway & Closet (1st Door Left)',
            shortName: '2F Hall',
            floor: 'upstairs',
            // Exact Roborock & photo geometry: Red Line stairs (X:37, Y:25..32), 1st L Closet alcove, Nest Thermostat on West wall,
            // 45° chamfered end vestibule with angled Guest Bed 6-panel door (SW), flat dead-end wall (S), open Girls Bed doorway (E), & angled Girls Bath doorway (NE)!
            poly: [[37, 25], [54, 25], [54, 33], [47, 33], [47, 57], [57, 67], [57, 75], [48, 75], [37, 64]],
            rect: { x: 37, y: 25, w: 20, h: 50 },
            labelPos: [42, 48],
            floorHex: 0xd1bfa5,
            floorType: 'carpet',
            borderHex: 0xf97316,
            tempSensor: 'sensor.upstairs_hallway_temperature',
            humSensor: 'sensor.upstairs_hallway_humidity',
            devices: [
              { id: 'light.upstairs_hallway_closet', name: 'Hallway Closet Light (1st Door Left)', short: '1L Closet', kind: 'light', icon: '💡', mapX: 50.5, mapY: 29.5, primary: true },
              { id: 'climate.upstairs_hallway', name: 'Upstairs Thermostat', short: 'Climate', kind: 'climate', icon: '🌡️', mapX: 39.5, mapY: 59.5, primary: true, tempSensor: 'sensor.upstairs_hallway_temperature', humSensor: 'sensor.upstairs_hallway_humidity' },
              {
                id: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_smoke_alarm',
                name: 'Upstairs Hallway 1 Smoke & CO',
                short: 'Hall 1 CO',
                kind: 'smoke_detector',
                icon: '🛡️',
                mapX: 42,
                mapY: 36,
                smokeAlarm: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_smoke_alarm',
                coAlarm: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_co_alarm',
                connectivity: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_connectivity',
                batteryLow: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_battery_low',
                malfunction: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_malfunction',
                endOfLife: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_end_of_life',
                testMode: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_test_mode',
                silenced: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_silenced',
                earlyWarning: 'binary_sensor.upstairs_hallway_upstairs_hallway_1_early_warning',
                batteryStatus: 'sensor.upstairs_hallway_upstairs_hallway_1_battery_status',
                powerSource: 'sensor.upstairs_hallway_upstairs_hallway_1_power_source',
                lastSeen: 'sensor.upstairs_hallway_upstairs_hallway_1_last_seen',
              },
              {
                id: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_smoke_alarm',
                name: 'Upstairs Hallway 2 Smoke & CO',
                short: 'Hall 2 CO',
                kind: 'smoke_detector',
                icon: '🛡️',
                mapX: 49,
                mapY: 68,
                smokeAlarm: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_smoke_alarm',
                coAlarm: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_co_alarm',
                connectivity: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_connectivity',
                batteryLow: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_battery_low',
                malfunction: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_malfunction',
                endOfLife: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_end_of_life',
                testMode: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_test_mode',
                silenced: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_silenced',
                earlyWarning: 'binary_sensor.upstairs_hallway_upstairs_hallway_2_early_warning',
                batteryStatus: 'sensor.upstairs_hallway_upstairs_hallway_2_battery_status',
                powerSource: 'sensor.upstairs_hallway_upstairs_hallway_2_power_source',
                lastSeen: 'sensor.upstairs_hallway_upstairs_hallway_2_last_seen',
              },
            ],
          },
          {
            id: 'girl_s_bathroom',
            name: 'Girls Bathroom (Opposite Guest Bed)',
            shortName: 'Girls Bath',
            floor: 'upstairs',
            // Watertight polygon flush with Master Bed (Y:45), Master Bath (X:65), Girls Bed (Y:67), & exact 45° Hallway diagonal [47,57]->[57,67]!
            poly: [[47, 45], [65, 45], [65, 67], [57, 67], [47, 57]],
            rect: { x: 47, y: 45, w: 18, h: 22 },
            labelPos: [56, 54],
            floorHex: 0xdbeafe,
            floorType: 'tile',
            borderHex: 0x2dd4bf,
            devices: [
              { id: 'light.girl_s_bathroom_light', name: 'Girls Bath Light', short: 'Light', kind: 'light', icon: '💡', mapX: 56, mapY: 53, primary: true },
              { id: 'light.girl_s_bathroom_fan', name: 'Girls Bath Exhaust Fan', short: 'Exhaust', kind: 'fan_light', icon: '🌀', mapX: 60, mapY: 60 },
            ],
          },
          {
            id: 'master_bathroom',
            name: 'Master Bathroom (En-Suite)',
            shortName: 'Master Bath',
            floor: 'upstairs',
            // Warm travertine tile floor, West double-sink oak vanity, NE glass walk-in shower, SE raised travertine jetted garden tub, & SW toilet!
            poly: [[65, 45], [92, 45], [92, 67], [65, 67]],
            rect: { x: 65, y: 45, w: 27, h: 22 },
            labelPos: [76, 56],
            floorHex: 0xb59c7c,
            floorTintHex: 0xeadcc8,
            floorType: 'travertine',
            wallHex: 0x87765c,
            borderHex: 0xf59e0b,
            devices: [
              { id: 'light.vanity_lights_2', name: 'Master Vanity Lights', short: 'Vanity', kind: 'light', icon: '💡', mapX: 68.5, mapY: 55.5, primary: true, alwaysShow: true },
              { id: 'light.bathtub_light_2', name: 'Bathtub Light', short: 'Tub', kind: 'light', icon: '🛁', mapX: 85.2, mapY: 61.6, primary: true, alwaysShow: true },
              {
                id: 'light.shower_light',
                name: 'Shower Light & Fan',
                short: 'Shower',
                kind: 'light',
                icon: '🚿',
                mapX: 87.2,
                mapY: 49.8,
                primary: true,
                alwaysShow: true,
                pairedFan: 'light.shower_fan',
                pairedFanName: 'Shower Exhaust Fan',
              },
              { id: 'media_player.master_bathroom_speaker', name: 'Master Bathroom Speaker', short: 'Speaker', kind: 'speaker', icon: '🔊', mapX: 68.0, mapY: 49.5, primary: true },
            ],
          },
          {
            id: 'guest_room',
            name: 'Guest Bedroom (Straight Down Hall)',
            shortName: 'Guest Bed',
            floor: 'upstairs',
            // Watertight polygon matching Playroom (Y:64), exact 45° angled Guest Bed door wall [37,64]->[48,75], flat end wall (Y:75), & Girls Bed (X:54)!
            poly: [[6, 64], [37, 64], [48, 75], [54, 75], [54, 96], [6, 96]],
            rect: { x: 6, y: 64, w: 48, h: 32 },
            labelPos: [27, 83],
            floorHex: 0xc8bba7,
            floorType: 'carpet',
            borderHex: 0x60a5fa,
            devices: [
              { id: 'light.guest_room_ceiling_fan_light', name: 'Guest Ceiling Light', short: 'Light', kind: 'light', icon: '💡', mapX: 27, mapY: 83, primary: true },
              { id: 'fan.guest_room_ceiling_fan', name: 'Guest Ceiling Fan', short: 'Fan', kind: 'fan_light', icon: '🌀', mapX: 27, mapY: 77 },
              { id: 'media_player.guest_bedroom_tv', name: 'Guest Bedroom TV', short: 'TV', kind: 'tv', icon: '📺', mapX: 18, mapY: 91, primary: true },
              { id: 'media_player.guest_room_speaker', name: 'Guest Room Speaker', short: 'Speaker', kind: 'speaker', icon: '🔊', mapX: 25, mapY: 91, primary: true },
            ],
          },
          {
            id: 'girl_s_room',
            name: 'Girls Bedroom (Around Corner)',
            shortName: 'Girls Bed',
            floor: 'upstairs',
            // Flush East (X:92) & South (Y:96) walls meeting Girls Bath (Y:67), Hallway open doorway (X:57, Y:67..75), & Guest Bed (X:54)!
            poly: [[57, 67], [92, 67], [92, 96], [54, 96], [54, 75], [57, 75]],
            rect: { x: 54, y: 67, w: 38, h: 29 },
            labelPos: [75, 82],
            floorHex: 0xd0c2b4,
            floorType: 'carpet',
            borderHex: 0xa855f7,
            humSensor: 'sensor.girls_room_humidifier_humidity',
            devices: [
              { id: 'light.girl_s_room_ceiling_light_2', name: 'Girls Ceiling Light', short: 'Light', kind: 'light', icon: '💡', mapX: 75, mapY: 81, primary: true },
              { id: 'fan.girl_s_room_ceiling_fan', name: 'Girls Ceiling Fan', short: 'Fan', kind: 'fan_light', icon: '🌀', mapX: 75, mapY: 74 },
              { id: 'humidifier.girls_room_humidifier', name: 'Girls Room Humidifier', short: 'Humidifier', kind: 'humidifier', icon: '💨', mapX: 65, mapY: 89, primary: true, humSensor: 'sensor.girls_room_humidifier_humidity', mistEntity: 'number.girls_room_humidifier_mist_level', displaySwitch: 'switch.girls_room_humidifier_display' },
            ],
          },
        ],
      },

      exterior: {
        id: 'exterior',
        title: 'Basement · Front Driveway',
        shortTitle: '🏠 Basement & Driveway',
        subtitle: 'Finished Basement Lounge (via Under-Stair Basement Door) & Front Yard Driveway',
        landmarks: [
          { id: 'lm_bsmt_stairs', label: '🪜 Stairs UP to 1F', x: 35, y: 40, h: 1.4 },
        ],
        rooms: [
          {
            id: 'front_yard',
            name: 'Front Yard & Driveway',
            shortName: 'Driveway',
            floor: 'exterior',
            rect: { x: 8, y: 6, w: 84, h: 24 },
            floorHex: 0x64748b,
            floorType: 'concrete',
            borderHex: 0x38bdf8,
            isOutdoor: true,
            devices: [
              { id: 'light.driveway_light', name: 'Driveway Light', short: 'Driveway', kind: 'light', icon: '💡', x: 32, y: 50, primary: true },
              { id: 'camera.front_door_doorbell', name: 'Front Doorbell Camera', short: 'Doorbell', kind: 'camera', icon: '🔔', x: 72, y: 52, primary: true },
            ],
          },
          {
            id: 'basement',
            name: 'Basement Lounge',
            shortName: 'Basement',
            floor: 'exterior',
            rect: { x: 18, y: 34, w: 64, h: 56 },
            floorHex: 0x6b7280,
            floorType: 'carpet',
            borderHex: 0x6366f1,
            tempSensor: 'sensor.basement_basement_dehumidifier_temperature',
            humSensor: 'sensor.basement_basement_dehumidifier_humidity',
            devices: [
              { id: 'light.basement_main_light', name: 'Basement Main Light', short: 'Light', kind: 'light', icon: '💡', x: 46, y: 28, primary: true },
              { id: 'media_player.lg_webos_tv_43un6955zuf', name: 'Basement LG TV', short: 'LG TV', kind: 'tv', icon: '📺', x: 46, y: 56, primary: true },
              { id: 'camera.basement_camera', name: 'Basement Camera', short: 'Cam', kind: 'camera', icon: '📷', x: 46, y: 82, primary: true },
              {
                id: 'humidifier.basement_basement_dehumidifier',
                name: 'Basement Dehumidifier',
                short: 'Dehumidifier',
                kind: 'dehumidifier',
                icon: '🌬️',
                x: 80,
                y: 44,
                primary: true,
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
              },
            ],
          },
        ],
      },
    };

    this._roomById = {};
    this._deviceById = {};
    Object.values(this._floors).forEach((fl) => {
      fl.rooms.forEach((rm) => {
        this._roomById[rm.id] = rm;
        rm.devices.forEach((dev) => {
          this._deviceById[dev.id] = { ...dev, roomId: rm.id, roomName: rm.name, floorId: fl.id };
        });
      });
    });
  }

  // ============================================================================
  // CUSTOM ELEMENT LIFECYCLE, HA STATE DIFFING & PRESENCE STORE
  // ============================================================================

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._installPullToRefreshBlocker();
    if (!this._rendered) {
      this._renderShell();
      this._rendered = true;
    }
    void this._ensureThreeJSAndInit().catch(() => {});
    if (this._hass && !this._initialStoreFetched) {
      this._initialStoreFetched = true;
      void this._fetchBackendStore().catch(() => {});
    }
  }

  // Cancel timers, pending rAF frames, ResizeObserver, WebRTC camera streams, and open modals on unmount.
  // The singleton WebGLRenderer is intentionally retained across remounts to avoid iOS WKWebView context exhaustion.
  disconnectedCallback() {
    if (this._pollInterval) {
      clearInterval(this._pollInterval);
      this._pollInterval = null;
    }
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._needsRender = false;
    if (this._resizeObs) {
      this._resizeObs.disconnect();
      this._resizeObs = null;
    }
    this._teardownModalCamera();
    if (window.HubModal) window.HubModal.closePortal('map-inspector', true);
  }

  // Keep native pull-to-refresh unobstructed across Shadow DOM ancestors while guarding canvas drag interactions
  _installPullToRefreshBlocker() {
    if (window.HubCore?.installPtrGuard) {
      window.HubCore.installPtrGuard(this);
      return;
    }
    let node = this;
    while (node) {
      if (node.style && node !== document.documentElement) {
        node.style.removeProperty('overscroll-behavior-y');
        node.style.removeProperty('overscroll-behavior');
      }
      node = node.parentNode || node.host || null;
    }
  }

  // Propagate HA state updates to active modal widgets and trigger diffed UI/3D sync when tracked entities change
  set hass(hass) {
    const firstHass = !this._hass;
    this._hass = hass;
    if (this._modalCamViewEl && this._modalCamViewEl.isConnected) {
      this._modalCamViewEl.hass = hass;
    }
    if (this._modalApplianceEl && this._modalApplianceEl.isConnected) {
      this._modalApplianceEl.hass = hass;
    }
    if (!this._rendered) {
      this._renderShell();
      this._rendered = true;
      void this._ensureThreeJSAndInit().catch(() => {});
    }
    if (!this._initialStoreFetched) {
      this._initialStoreFetched = true;
      void this._fetchBackendStore().catch(() => {});
    }
    if (firstHass) {
      this._lastSig = this._computeStateSignature(hass);
      this._refreshAllStates();
      return;
    }
    // Never destroy or re-render DOM while the user's finger/mouse is down or dragging
    if (this._isInteracting || this._orbitDrag) {
      this._pendingStateSync = true;
      return;
    }
    const sig = this._computeStateSignature(hass);
    if (sig !== this._lastSig) {
      this._lastSig = sig;
      this._refreshAllStates();
    }
  }

  // Build a deterministic fingerprint of view settings, tracked devices, and person states so unrelated HA entity churn is ignored
  _computeStateSignature(hass) {
    if (!hass || !hass.states) return '';
    const parts = [
      this._activeFloor,
      this._filterCategory,
      this._pinMode,
      this._showPeople ? '1' : '0',
      this._showLabels ? '1' : '0',
      JSON.stringify(this._presenceStore.overrides || {}),
    ];
    Object.keys(this._deviceById).forEach((eid) => {
      const dev = this._deviceById[eid];
      const st = this._getEntityState(eid);
      if (st) {
        const a = st.attributes || {};
        const bri = typeof a.brightness === 'number' ? Math.round(a.brightness / 5) : '';
        const t = typeof a.temperature === 'number' ? Math.round(a.temperature) : '';
        const ct = typeof a.current_temperature === 'number' ? Math.round(a.current_temperature) : '';
        const hum = typeof a.humidity === 'number' ? Math.round(a.humidity) : '';
        const extra = dev?.kind === 'dishwasher'
          ? `:${this._getEntityState(dev.jobState)?.state || ''}:${this._getEntityState(dev.powerEntity)?.state || ''}:${this._getEntityState(dev.completionTime)?.state || ''}`
          : dev?.kind === 'faucet'
            ? `:${a.flow_rate || 0}:${a.temperature_f || ''}:${a.battery_pct || ''}`
            : dev?.kind === 'dehumidifier'
              ? `:${a.mode || ''}:${a.current_humidity ?? ''}:${this._getEntityState(dev.humSensor)?.state || ''}:${this._getEntityState(dev.tempSensor)?.state || ''}:${this._getEntityState(dev.tankFull)?.state || ''}:${this._getEntityState(dev.tankLevel)?.state || ''}:${this._getEntityState(dev.filterCleaning)?.state || ''}:${this._getEntityState(dev.fanSpeed)?.state || ''}:${this._getEntityState(dev.pumpSwitch)?.state || ''}:${this._getEntityState(dev.childLock)?.state || ''}`
              : dev?.kind === 'air_purifier'
                ? `:${a.preset_mode || ''}:${a.percentage ?? ''}:${this._getEntityState(dev.iaqSensor)?.state || ''}:${this._getEntityState(dev.pm10Sensor)?.state || ''}:${this._getEntityState(dev.preFilter)?.state || ''}:${this._getEntityState(dev.max2Filter)?.state || ''}:${this._getEntityState(dev.lightSwitch)?.state || ''}:${this._getEntityState(dev.timerSelect)?.state || ''}:${this._getEntityState(dev.timerRemaining)?.state || ''}:${this._getEntityState(dev.sensitivitySelect)?.state || ''}`
                : dev?.kind === 'smoke_detector'
                  ? `:${this._getEntityState(dev.coAlarm)?.state || ''}:${this._getEntityState(dev.connectivity)?.state || ''}:${this._getEntityState(dev.batteryLow)?.state || ''}:${this._getEntityState(dev.malfunction)?.state || ''}:${this._getEntityState(dev.testMode)?.state || ''}:${this._getEntityState(dev.powerSource)?.state || ''}`
                  : dev?.kind === 'lock'
                    ? `:${this._getEntityState(dev.batterySensor)?.state || ''}`
                    : '';
        parts.push(`${eid}:${st.state}:${bri}:${t}:${ct}:${hum}:${a.media_title || ''}${extra}`);
      }
    });
    this._peopleCatalog.forEach((p) => {
      const pst = hass.states[p.personEntity];
      if (pst) parts.push(`${p.personEntity}:${pst.state}`);
    });
    return parts.join('|');
  }

  // Centralized home_hub GET wrapper using HubApi with direct HA callApi fallback
  async _apiGet(action, params = {}, opts = {}) {
    if (window.HubApi && typeof window.HubApi.get === 'function') {
      return window.HubApi.get(action, params, opts);
    }
    const qs = new URLSearchParams({ action });
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
    }
    return this._hass.callApi('GET', `home_hub/status?${qs.toString()}`);
  }

  // Sync persisted room-presence pin overrides from backend house_map store (falling back to localStorage offline)
  async _fetchBackendStore(params = {}) {
    if (!this._hass) return;
    try {
      const res = await this._apiGet('house_map', { cmd: params.cmd || 'status', ...params });
      if (res && res.house_map) {
        const oldJson = JSON.stringify(this._presenceStore.overrides || {});
        const newJson = JSON.stringify(res.house_map.overrides || {});
        this._presenceStore = res.house_map;
        if (oldJson !== newJson && !this._isInteracting) {
          this._lastSig = '';
          this._refreshAllStates();
        }
      }
    } catch (_) {
      try {
        const raw = localStorage.getItem('hub_house_3d_map_v1');
        if (raw) this._presenceStore = JSON.parse(raw);
      } catch (_e) {}
    }
  }

  // Optimistically pin a person to a room (or 'away'/'auto') in localStorage + UI, then persist to backend
  async _setPersonRoomOverride(personId, roomId) {
    this._presenceStore.overrides = this._presenceStore.overrides || {};
    if (!roomId || roomId === 'auto') {
      delete this._presenceStore.overrides[personId];
    } else {
      this._presenceStore.overrides[personId] = roomId;
    }
    try {
      localStorage.setItem('hub_house_3d_map_v1', JSON.stringify(this._presenceStore));
    } catch (_) {}
    this._lastSig = '';
    this._refreshAllStates();
    if (this._modal) this._renderModal();
    const person = this._peopleCatalog.find((p) => p.id === personId);
    const roomName = !roomId || roomId === 'auto' ? 'Auto Sensor / Smart' : (roomId === 'away' ? 'Away' : (this._roomById[roomId]?.name || roomId));
    this._showToast(`📍 ${person ? person.name : personId} → ${roomName}`);
    await this._fetchBackendStore({ cmd: 'set_person_room', person: personId, room: roomId || 'auto' });
  }

  // ============================================================================
  // ENTITY STATE, TELEMETRY & ROOM PRESENCE RESOLUTION
  // ============================================================================

  // Return live HA state merged with any active optimistic override (4.2s TTL, auto-cleared once HA catches up)
  _getEntityState(entityId) {
    if (!this._hass || !this._hass.states || !entityId) return null;
    const real = this._hass.states[entityId];
    const opt = this._optimistic[entityId];
    if (opt && Date.now() - opt.ts < 4200) {
      if (real && real.state === opt.state) {
        delete this._optimistic[entityId];
        return real;
      }
      return {
        ...(real || { entity_id: entityId, attributes: {} }),
        state: opt.state,
        attributes: { ...(real ? real.attributes : {}), ...(opt.attrs || {}) },
      };
    }
    return real || null;
  }

  // Normalize "active/lit/running/alerting" semantics across all supported device kinds
  _isDeviceActive(dev) {
    const st = this._getEntityState(dev.id);
    if (!st) return false;
    const s = String(st.state || '').toLowerCase();
    if (dev.kind === 'light' || dev.kind === 'fan_light' || dev.kind === 'humidifier' || dev.kind === 'dehumidifier' || dev.kind === 'air_purifier') {
      if (s === 'on') return true;
      if (dev.pairedFan) {
        return String(this._getEntityState(dev.pairedFan)?.state || '').toLowerCase() === 'on';
      }
      return false;
    }
    if (dev.kind === 'tv' || dev.kind === 'roku' || dev.kind === 'speaker') {
      return ['playing', 'on', 'buffering', 'paused'].includes(s);
    }
    if (dev.kind === 'vacuum') {
      return ['cleaning', 'returning', 'segment_cleaning', 'zoned_cleaning', 'spot_cleaning'].includes(s);
    }
    if (dev.kind === 'climate') {
      const hvacAction = String(st.attributes?.hvac_action || '').toLowerCase();
      return ['heating', 'cooling', 'drying', 'fan'].includes(hvacAction);
    }
    if (dev.kind === 'lock') {
      return s === 'unlocked';
    }
    if (dev.kind === 'tesla') {
      const chg = this._getEntityState(dev.chargeSwitch);
      const clm = this._getEntityState(dev.climateEntity);
      return s === 'unlocked' || (chg && chg.state === 'on') || (clm && clm.state !== 'off' && clm.state !== 'unavailable');
    }
    if (dev.kind === 'faucet') {
      return s === 'running' || s === 'dispensing' || s === 'on';
    }
    if (dev.kind === 'dishwasher') {
      const job = String(this._getEntityState(dev.jobState)?.state || '').toLowerCase();
      return (
        ['run', 'running', 'pause', 'paused'].includes(s) ||
        ['wash', 'rinse', 'dry', 'prewash', 'finishing', 'cooling', 'drain'].includes(job)
      );
    }
    if (dev.kind === 'smoke_detector') {
      const co = String(this._getEntityState(dev.coAlarm)?.state || '').toLowerCase();
      const bat = String(this._getEntityState(dev.batteryLow)?.state || '').toLowerCase();
      const malf = String(this._getEntityState(dev.malfunction)?.state || '').toLowerCase();
      const test = String(this._getEntityState(dev.testMode)?.state || '').toLowerCase();
      return s === 'on' || co === 'on' || bat === 'on' || malf === 'on' || test === 'on';
    }
    return s === 'on' || s === 'playing';
  }

  // Format a compact human-readable status pill for chips, "What's On" strip, and inspector lists
  _getDeviceStatusSummary(dev) {
    const st = this._getEntityState(dev.id);
    if (!st) return 'Offline';
    const s = String(st.state || '').toLowerCase();
    const a = st.attributes || {};
    if (dev.kind === 'faucet') {
      const tf = typeof a.temperature_f === 'number' ? `${Math.round(a.temperature_f)}°F` : '';
      const bat = typeof a.battery_pct === 'number' ? `${Math.round(a.battery_pct)}%🔋` : '';
      if (s === 'running') return tf ? `Running · ${tf}` : 'Running';
      if (s === 'dispensing') return tf ? `Dispensing · ${tf}` : 'Dispensing';
      if (s === 'offline' || s === 'unavailable') return 'Offline';
      return bat ? `Idle · ${bat}` : 'Idle';
    }
    if (dev.kind === 'dishwasher') {
      const pwr = String(this._getEntityState(dev.powerEntity)?.state || '').toLowerCase();
      const job = String(this._getEntityState(dev.jobState)?.state || '').toLowerCase();
      const comp = this._getEntityState(dev.completionTime)?.state;
      let eta = '';
      if (comp && comp !== 'unknown' && comp !== 'unavailable') {
        const ms = Date.parse(comp) - Date.now();
        if (!Number.isNaN(ms) && ms > 30000) {
          const mins = Math.round(ms / 60000);
          eta = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
        }
      }
      if (s === 'run' || s === 'running') {
        const stage = job && !['none', 'unknown', 'unavailable', 'finish'].includes(job)
          ? job.charAt(0).toUpperCase() + job.slice(1)
          : 'Running';
        return eta ? `${stage} · ${eta}` : stage;
      }
      if (s === 'pause' || s === 'paused') return 'Paused';
      if (pwr === 'on') return 'Ready';
      return 'Off';
    }
    if (dev.kind === 'light' || dev.kind === 'fan_light') {
      if (dev.pairedFan) {
        const fanOn = String(this._getEntityState(dev.pairedFan)?.state || '').toLowerCase() === 'on';
        const lightOn = s === 'on';
        if (lightOn && fanOn) return 'Light + Fan';
        if (lightOn) return 'Light On';
        if (fanOn) return 'Fan On';
        return 'Off';
      }
      if (s !== 'on') return 'Off';
      if (typeof a.brightness === 'number') return `${Math.max(1, Math.round((a.brightness / 255) * 100))}%`;
      return 'On';
    }
    if (dev.kind === 'humidifier' || dev.kind === 'dehumidifier') {
      const humSt = dev.humSensor ? this._getEntityState(dev.humSensor) : null;
      const curHum = humSt && !Number.isNaN(Number.parseFloat(humSt.state))
        ? `${Math.round(Number.parseFloat(humSt.state))}%`
        : (typeof a.current_humidity === 'number' ? `${Math.round(a.current_humidity)}%` : '');
      const tankFull = dev.tankFull && String(this._getEntityState(dev.tankFull)?.state || '').toLowerCase() === 'on';
      if (tankFull) return '⚠️ Tank Full';
      if (s !== 'on') return curHum ? `Off · ${curHum}` : 'Off';
      return curHum ? `${curHum} → ${a.humidity || 50}%` : 'On';
    }
    if (dev.kind === 'air_purifier') {
      const iaqSt = dev.iaqSensor ? this._getEntityState(dev.iaqSensor) : null;
      const iaq = iaqSt && !['unavailable', 'unknown', ''].includes(String(iaqSt.state || '').toLowerCase()) ? String(iaqSt.state) : '';
      if (s !== 'on') return iaq ? `Off · ${iaq}` : 'Off';
      const mode = a.preset_mode || (typeof a.percentage === 'number' && a.percentage > 0 ? `${Math.round(a.percentage)}%` : 'On');
      return iaq ? `${mode} · ${iaq}` : mode;
    }
    if (dev.kind === 'smoke_detector') {
      const conn = String(this._getEntityState(dev.connectivity)?.state || '').toLowerCase();
      if (s === 'unavailable' || s === 'unknown' || conn === 'off') return 'Offline';
      if (s === 'on') return '🚨 SMOKE!';
      if (String(this._getEntityState(dev.coAlarm)?.state || '').toLowerCase() === 'on') return '🚨 CO!';
      if (String(this._getEntityState(dev.malfunction)?.state || '').toLowerCase() === 'on') return '⚠️ Fault';
      if (String(this._getEntityState(dev.batteryLow)?.state || '').toLowerCase() === 'on') return '🪫 Low Bat';
      if (String(this._getEntityState(dev.testMode)?.state || '').toLowerCase() === 'on') return '🧪 Testing';
      return 'Clear';
    }
    if (dev.kind === 'climate') {
      const tSt = dev.tempSensor ? this._getEntityState(dev.tempSensor) : null;
      const curT = tSt && !Number.isNaN(Number.parseFloat(tSt.state)) ? Math.round(Number.parseFloat(tSt.state)) : (a.current_temperature ? Math.round(a.current_temperature) : null);
      const tgtT = a.temperature ? Math.round(a.temperature) : null;
      return curT && tgtT ? `${curT}°→${tgtT}°F` : (curT ? `${curT}°F` : s.toUpperCase());
    }
    if (dev.kind === 'tv' || dev.kind === 'roku' || dev.kind === 'speaker') {
      if (['off', 'standby', 'idle', 'unavailable', 'unknown'].includes(s)) return 'Off';
      const title = a.media_title || a.app_name || a.source || '';
      return title ? String(title).slice(0, 14) : (s === 'playing' ? 'Playing' : 'On');
    }
    if (dev.kind === 'vacuum') {
      return s === 'cleaning' ? 'Cleaning' : (s === 'returning' ? 'Docking' : 'Docked');
    }
    if (dev.kind === 'lock') {
      if (s === 'unavailable' || s === 'unknown') return 'Offline';
      const bat = dev.batterySensor ? this._getEntityState(dev.batterySensor) : null;
      const pct = bat && !Number.isNaN(Number.parseFloat(bat.state)) ? ` · ${Math.round(Number.parseFloat(bat.state))}%` : '';
      return `${s === 'locked' ? '🔒 Locked' : '🔓 Unlocked'}${pct}`;
    }
    if (dev.kind === 'tesla') {
      const bat = dev.batterySensor ? this._getEntityState(dev.batterySensor) : null;
      const pct = bat && !Number.isNaN(Number.parseFloat(bat.state)) ? `${Math.round(Number.parseFloat(bat.state))}%` : '';
      return `${s === 'unlocked' ? '🔓' : '🔒'} ${pct}`.trim();
    }
    if (dev.kind === 'powerwall') {
      const pct = !Number.isNaN(Number.parseFloat(st.state)) ? `${Math.round(Number.parseFloat(st.state))}%` : '';
      return `🔋 ${pct}`.trim();
    }
    if (dev.kind === 'camera') return 'Live';
    return st.state;
  }

  // Aggregate lighting counts, RGB tint, media/climate activity, and temperature/humidity for a room
  _getRoomTelemetry(room) {
    let lightsOn = 0;
    let lightsTotal = 0;
    let mediaPlaying = 0;
    let climateActive = false;
    let vacuumCleaning = false;
    let customRgbHex = null;

    room.devices.forEach((dev) => {
      const active = this._isDeviceActive(dev);
      const st = this._getEntityState(dev.id);
      if (dev.kind === 'light' || dev.kind === 'fan_light') {
        lightsTotal++;
        if (active) {
          lightsOn++;
          const rgb = st?.attributes?.rgb_color;
          if (Array.isArray(rgb) && rgb.length === 3) {
            customRgbHex = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
          }
        }
      } else if (dev.kind === 'tv' || dev.kind === 'roku' || dev.kind === 'speaker') {
        const s = String(st?.state || '').toLowerCase();
        if (['playing', 'on', 'buffering'].includes(s)) mediaPlaying++;
      } else if ((dev.kind === 'humidifier' || dev.kind === 'dehumidifier' || dev.kind === 'air_purifier' || dev.kind === 'faucet' || dev.kind === 'dishwasher') && active) {
        climateActive = true;
      } else if (dev.kind === 'vacuum' && active) {
        vacuumCleaning = true;
      }
    });

    let tempVal = null;
    let humVal = null;
    if (room.tempSensor) {
      const ts = this._getEntityState(room.tempSensor);
      if (ts && !Number.isNaN(Number.parseFloat(ts.state))) tempVal = Math.round(Number.parseFloat(ts.state));
    }
    if (room.humSensor) {
      const hs = this._getEntityState(room.humSensor);
      if (hs && !Number.isNaN(Number.parseFloat(hs.state))) humVal = Math.round(Number.parseFloat(hs.state));
    }
    // Fallback to floor thermostat temp for rooms on that floor if room has no dedicated sensor
    if (tempVal === null) {
      const fl = this._floors[room.floor];
      if (fl && fl.thermostatEntity) {
        const thSt = this._getEntityState(fl.thermostatEntity);
        const curT = thSt?.attributes?.current_temperature;
        if (typeof curT === 'number') tempVal = Math.round(curT);
      }
    }

    return {
      lightsOn,
      lightsTotal,
      mediaPlaying,
      climateActive,
      vacuumCleaning,
      isLit: lightsOn > 0,
      hasActivity: lightsOn > 0 || mediaPlaying > 0 || climateActive || vacuumCleaning,
      lightColorHex: customRgbHex || 0xffcf6e,
      tempVal,
      humVal,
    };
  }

  // Resolve each person's room in priority order: manual pin -> BLE room sensor -> GPS/schedule -> device activity hints
  _resolvePeoplePresence() {
    if (!this._hass || !this._hass.states) return [];
    const states = this._hass.states;
    const allStateKeys = Object.keys(states);

    const matchRoomName = (rawStr) => {
      if (!rawStr) return null;
      const s = String(rawStr).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      if (!s || ['unknown', 'unavailable', 'not_home', 'away', 'none', 'off'].includes(s)) return null;
      if (this._roomById[s]) return s;
      const aliases = {
        master_bedroom: 'bedroom',
        master_bed: 'bedroom',
        primary_bedroom: 'bedroom',
        upstairs_bathroom: 'girl_s_bathroom',
        girls_bathroom: 'girl_s_bathroom',
        girls_room: 'girl_s_room',
        guest_bedroom: 'guest_room',
        hallway: 'downstairs_hallway',
        patio: 'backyard',
        back_yard: 'backyard',
      };
      if (aliases[s]) return aliases[s];
      for (const rm of Object.values(this._roomById)) {
        const rn = rm.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (s.includes(rn) || rn.includes(s)) return rm.id;
      }
      return null;
    };

    const discoveredSensors = [];
    allStateKeys.forEach((eid) => {
      if (
        eid.includes('room_presence') ||
        eid.includes('bermuda') ||
        eid.includes('espresense') ||
        eid.includes('everything_presence') ||
        (eid.startsWith('binary_sensor.') && (eid.endsWith('_presence') || eid.endsWith('_occupancy')))
      ) {
        discoveredSensors.push(eid);
      }
    });
    this._discoveredPresenceSensors = discoveredSensors;

    const now = new Date();
    const day = now.getDay();
    const mins = now.getHours() * 60 + now.getMinutes();
    const isSchoolHours = day >= 1 && day <= 5 && mins >= 480 && mins <= 915;

    return this._peopleCatalog.map((p) => {
      const overrideRoom = (this._presenceStore.overrides || {})[p.id];
      if (overrideRoom && overrideRoom !== 'auto') {
        if (overrideRoom === 'away') {
          return { ...p, status: 'Away (Pinned)', roomId: null, floorId: null, source: 'Manual Pin', isHome: false, isPinned: true };
        }
        const rm = this._roomById[overrideRoom];
        if (rm) {
          return { ...p, status: rm.name, roomId: rm.id, floorId: rm.floor, source: 'Pinned on 3D Map', isHome: true, isPinned: true };
        }
      }

      for (const hint of p.bleHints || []) {
        const candIds = [
          `sensor.${hint}_room_presence`,
          `sensor.${hint}_area`,
          `sensor.bermuda_${hint}_area`,
          `sensor.espresense_${hint}`,
        ];
        for (const cid of candIds) {
          if (states[cid]) {
            const matched = matchRoomName(states[cid].state);
            if (matched && this._roomById[matched]) {
              const rm = this._roomById[matched];
              return { ...p, status: rm.name, roomId: rm.id, floorId: rm.floor, source: `BLE Sensor (${cid})`, isHome: true, isPinned: false };
            }
          }
        }
      }

      const pState = states[p.personEntity];
      let trackerState = pState ? String(pState.state).toLowerCase() : null;
      if (!trackerState || trackerState === 'unknown') {
        for (const tid of p.trackers || []) {
          if (states[tid] && states[tid].state !== 'unknown') {
            trackerState = String(states[tid].state).toLowerCase();
            break;
          }
        }
      }

      if (p.isStudent && !trackerState) {
        if (isSchoolHours) {
          return { ...p, status: 'At School', roomId: null, floorId: null, source: 'School Schedule', isHome: false, isPinned: false };
        }
        const rm = this._roomById[p.defaultHomeRoom];
        return { ...p, status: rm ? rm.name : 'Home', roomId: rm ? rm.id : null, floorId: rm ? rm.floor : null, source: 'Smart Schedule', isHome: true, isPinned: false };
      }

      const isHome = trackerState === 'home';
      if (!isHome && trackerState) {
        const label = trackerState === 'not_home' ? 'Away' : trackerState.replace(/_/g, ' ');
        return { ...p, status: label.charAt(0).toUpperCase() + label.slice(1), roomId: null, floorId: null, source: 'GPS Tracker', isHome: false, isPinned: false };
      }

      let inferredRoomId = p.defaultHomeRoom;
      if (Array.isArray(p.activityHints)) {
        for (const hint of p.activityHints) {
          if (hint && hint.entity && this._isDeviceActive({ id: hint.entity, kind: hint.kind || 'light' })) {
            inferredRoomId = hint.roomId;
            break;
          }
        }
      }

      const rm = this._roomById[inferredRoomId];
      return {
        ...p,
        status: rm ? rm.name : 'Home',
        roomId: rm ? rm.id : null,
        floorId: rm ? rm.floor : null,
        source: isHome ? 'Live Smart Presence' : 'Home Default',
        isHome: true,
        isPinned: false,
      };
    });
  }

  // ============================================================================
  // DEVICE & BULK CONTROL ACTIONS
  // ============================================================================

  // Short-click / tap handler for any device pin or chip (optimistic UI + HA service call, or opens modal for complex devices)
  async _handleDeviceQuickToggle(dev) {
    if (!this._hass || !dev) return;
    // In smart pin mode, tapping Family Room's primary light orb toggles all lights in Family Room if any are on
    if (this._pinMode === 'smart' && dev.id === 'light.family_room_center_light_2') {
      await this._toggleAllRoomLights('family_room');
      return;
    }
    const st = this._getEntityState(dev.id);
    const curState = String(st?.state || '').toLowerCase();

    if (dev.kind === 'light' || dev.kind === 'fan_light') {
      if (dev.pairedFan) {
        const fanState = String(this._getEntityState(dev.pairedFan)?.state || '').toLowerCase();
        const anyOn = curState === 'on' || fanState === 'on';
        const nextState = anyOn ? 'off' : 'on';
        const dom1 = dev.id.split('.')[0];
        const dom2 = dev.pairedFan.split('.')[0];
        this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
        this._optimistic[dev.pairedFan] = { state: nextState, ts: Date.now() };
        this._refreshAllStates();
        this._showToast(`${nextState === 'on' ? '🚿 Turned ON' : '🌑 Turned OFF'} ${dev.name}`);
        try {
          await Promise.all([
            this._hass.callService(dom1, nextState === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.id }),
            this._hass.callService(dom2, nextState === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.pairedFan }),
          ]);
        } catch (err) {
          this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Command failed'}`);
        }
        return;
      }
      const nextState = curState === 'on' ? 'off' : 'on';
      const dom = dev.id.split('.')[0];
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${nextState === 'on' ? (dom === 'fan' || dev.kind === 'fan_light' ? '🌀 Turned ON' : '💡 Turned ON') : '🌑 Turned OFF'} ${dev.name}`);
      try {
        await this._hass.callService(dom, nextState === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.id });
      } catch (err) {
        this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Command failed'}`);
      }
      return;
    }

    if (dev.kind === 'humidifier' || dev.kind === 'dehumidifier') {
      const nextState = curState === 'on' ? 'off' : 'on';
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${nextState === 'on' ? (dev.kind === 'dehumidifier' ? '🌬️ Turned ON' : '💨 Turned ON') : '⏹️ Turned OFF'} ${dev.name}`);
      try {
        await this._hass.callService('humidifier', nextState === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.id });
      } catch (err) {
        this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Command failed'}`);
      }
      return;
    }

    if (dev.kind === 'air_purifier') {
      const nextState = curState === 'on' ? 'off' : 'on';
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${nextState === 'on' ? '🍃 Turned ON' : '⏹️ Turned OFF'} ${dev.name}`);
      try {
        await this._hass.callService('fan', nextState === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.id });
      } catch (err) {
        this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Command failed'}`);
      }
      return;
    }

    if (dev.kind === 'smoke_detector') {
      this._openDeviceModal(dev);
      return;
    }

    if (dev.kind === 'tv' || dev.kind === 'roku' || dev.kind === 'speaker') {
      if (['playing', 'paused', 'buffering'].includes(curState)) {
        const nextState = curState === 'playing' ? 'paused' : 'playing';
        this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
        this._refreshAllStates();
        this._showToast(`${nextState === 'playing' ? '▶️ Resumed' : '⏸️ Paused'} ${dev.name}`);
        await this._hass.callService('media_player', 'media_play_pause', { entity_id: dev.id });
      } else {
        const isOn = curState === 'on';
        const nextState = isOn ? 'off' : 'on';
        this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
        this._refreshAllStates();
        this._showToast(`${nextState === 'on' ? '📺 Turned ON' : '⏹️ Turned OFF'} ${dev.name}`);
        await this._hass.callService('media_player', isOn ? 'turn_off' : 'turn_on', { entity_id: dev.id });
      }
      return;
    }

    if (dev.kind === 'vacuum') {
      const isCleaning = ['cleaning', 'segment_cleaning', 'zoned_cleaning'].includes(curState);
      const nextState = isCleaning ? 'paused' : 'cleaning';
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${isCleaning ? '⏸️ Paused' : '🤖 Started'} ${dev.name}`);
      await this._hass.callService('vacuum', isCleaning ? 'pause' : 'start', { entity_id: dev.id });
      return;
    }

    if (dev.kind === 'lock') {
      if (curState === 'unavailable' || curState === 'unknown') {
        this._showToast(`⚠️ ${dev.name} is offline`);
        return;
      }
      const isLocked = curState === 'locked';
      const nextState = isLocked ? 'unlocked' : 'locked';
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${isLocked ? '🔓 Unlocking' : '🔒 Locking'} ${dev.name}`);
      try {
        await this._hass.callService('lock', isLocked ? 'unlock' : 'lock', { entity_id: dev.id });
      } catch (err) {
        this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Command failed'}`);
      }
      return;
    }

    if (dev.kind === 'tesla') {
      const isUnlocked = curState === 'unlocked';
      const nextState = isUnlocked ? 'locked' : 'unlocked';
      this._optimistic[dev.id] = { state: nextState, ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`${isUnlocked ? '🔒 Locked' : '🔓 Unlocked'} ${dev.name}`);
      await this._hass.callService('lock', isUnlocked ? 'lock' : 'unlock', { entity_id: dev.id });
      return;
    }

    if (dev.kind === 'faucet' && (curState === 'running' || curState === 'dispensing')) {
      this._optimistic[dev.id] = { state: 'idle', ts: Date.now() };
      this._refreshAllStates();
      this._showToast(`⏹️ Stopping ${dev.name}`);
      try {
        await this._apiGet('moen_hub', { cmd: 'stop' });
      } catch (err) {
        this._showToast(`⚠️ ${dev.name}: ${err?.message || 'Stop failed'}`);
      }
      return;
    }

    this._openDeviceModal(dev.id);
  }

  // Toggle every light/fan_light in a room simultaneously (falls back to room modal if room has no lights)
  async _toggleAllRoomLights(roomId, forceState = null) {
    if (!this._hass) return;
    const room = this._roomById[roomId];
    if (!room) return;
    const lightDevs = room.devices.filter((d) => d.kind === 'light' || d.kind === 'fan_light');
    if (!lightDevs.length) {
      this._openRoomModal(roomId);
      return;
    }
    const anyOn = lightDevs.some((d) => this._isDeviceActive(d));
    const targetOn = forceState !== null ? forceState : !anyOn;
    const ids = lightDevs.map((d) => d.id);
    ids.forEach((id) => {
      this._optimistic[id] = { state: targetOn ? 'on' : 'off', ts: Date.now() };
    });
    this._refreshAllStates();
    if (this._modal) this._renderModal();
    this._showToast(`${targetOn ? '💡 Turned ON' : '🌑 Turned OFF'} ${room.name} lights (${ids.length})`);
    try {
      await this._hass.callService('homeassistant', targetOn ? 'turn_on' : 'turn_off', { entity_id: ids });
    } catch (err) {
      this._showToast(`⚠️ ${room.name}: ${err?.message || 'Light command failed'}`);
    }
  }

  // Bulk switch all lights on a specific floor (or across both main floors)
  async _toggleFloorLights(floorId, targetOn = false) {
    if (!this._hass) return;
    const floors =
      floorId === 'all' || floorId === 'both'
        ? [this._floors.downstairs, this._floors.upstairs]
        : [this._floors[floorId]].filter(Boolean);
    const ids = [];
    floors.forEach((fl) => {
      fl.rooms.forEach((rm) => {
        rm.devices.forEach((d) => {
          if (d.kind === 'light' || d.kind === 'fan_light') ids.push(d.id);
        });
      });
    });
    if (!ids.length) return;
    ids.forEach((id) => {
      this._optimistic[id] = { state: targetOn ? 'on' : 'off', ts: Date.now() };
    });
    this._refreshAllStates();
    const scopeName = floorId === 'all' || floorId === 'both' ? 'House' : (this._floors[floorId]?.shortTitle || floorId);
    this._showToast(`${targetOn ? '💡 Turned ON' : '🌑 Turned OFF'} ${scopeName} lights (${ids.length})`);
    try {
      await this._hass.callService('homeassistant', targetOn ? 'turn_on' : 'turn_off', { entity_id: ids });
    } catch (err) {
      this._showToast(`⚠️ ${err?.message || 'Light command failed'}`);
    }
  }

  // Turn off every currently active TV, Roku, or speaker across the house
  async _stopAllMedia() {
    if (!this._hass) return;
    const mediaIds = [];
    Object.values(this._deviceById).forEach((d) => {
      if (['tv', 'roku', 'speaker'].includes(d.kind) && this._isDeviceActive(d)) {
        mediaIds.push(d.id);
      }
    });
    if (!mediaIds.length) {
      this._showToast('🎵 All speakers & TVs are currently idle');
      return;
    }
    mediaIds.forEach((id) => {
      this._optimistic[id] = { state: 'off', ts: Date.now() };
    });
    this._refreshAllStates();
    this._showToast(`⏹️ Stopped ${mediaIds.length} active media device(s)`);
    await this._hass.callService('media_player', 'turn_off', { entity_id: mediaIds });
  }

  // ============================================================================
  // THREE.JS WEBGL 3D DOLLHOUSE ENGINE
  // ============================================================================

  // Lazy-load Three.js r128 and shared Hub3DPrimitives helper bundle once, then bootstrap the WebGL scene
  async _ensureThreeJSAndInit() {
    if (window.THREE && window.Hub3DPrimitives && (window.Hub3DPrimitives.VERSION || 0) >= 4) {
      this._threeLoaded = true;
      this._initThreeScene();
      return;
    }
    if (this._threeLoading) return;
    this._threeLoading = true;
    try {
      if (!window.THREE) {
        await window.HubCore.loadScriptOnce('hub-three-js', '/local/hub/assets/three.min.js?v=128');
      }
      if (window.THREE && (!window.Hub3DPrimitives || (window.Hub3DPrimitives.VERSION || 0) < 5)) {
        try {
          await window.HubCore.loadScriptOnce('hub-3d-primitives-js-v5', '/local/hub/assets/hub-3d-primitives.js?v=5');
        } catch (_) {}
      }
      this._threeLoaded = Boolean(window.THREE);
    } catch (_) {
      this._threeLoaded = false;
    }
    this._threeLoading = false;
    if (this._threeLoaded) {
      this._initThreeScene();
    }
  }

  // Convert 0..100% floorplan coordinates to 3D world meters (X: -10..+10, Z: -8.5..+8.5)
  _pctToWorld(pctX, pctY, floorOffsetY = 0, floorOffsetX = 0) {
    const wx = ((pctX - 50) / 100) * 20.0 + floorOffsetX;
    const wz = ((pctY - 50) / 100) * 17.2;
    return { x: wx, y: floorOffsetY, z: wz };
  }

  // Return cached procedural architectural CanvasTextures (delegating to Hub3DPrimitives when loaded)
  _getTextures() {
    if (window.Hub3DPrimitives?.getTextures) {
      this._texCache = window.Hub3DPrimitives.getTextures();
      return this._texCache;
    }
    if (this._texCache) return this._texCache;
    const THREE = window.THREE;
    if (!THREE) return {};

    const makeCanvasTex = (w, h, drawFn, repeatX = 1, repeatY = 1) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      drawFn(ctx, w, h);
      const tex = new THREE.CanvasTexture(c);
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(repeatX, repeatY);
      tex.anisotropy = 4;
      return tex;
    };

    // 1. Rich Dark Walnut Hardwood Planks (matching real 1F hardwood in Photos A, B, 1!)
    const wood = makeCanvasTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#5a3a24';
      ctx.fillRect(0, 0, w, h);
      const planks = 8;
      const ph = h / planks;
      const tones = ['#5a3b25', '#654229', '#4f321e', '#6c472c', '#563722', '#603e26'];
      for (let i = 0; i < planks; i++) {
        const y = i * ph;
        ctx.fillStyle = tones[i % tones.length];
        ctx.fillRect(0, y, w, ph);
        // Wood grain streaks
        ctx.strokeStyle = 'rgba(30, 16, 8, 0.22)';
        ctx.lineWidth = 1;
        for (let g = 0; g < 6; g++) {
          ctx.beginPath();
          const gy = y + ((g + 0.5) / 6) * ph;
          ctx.moveTo(0, gy);
          ctx.bezierCurveTo(w * 0.33, gy + ((i + g) % 2 ? 2 : -2), w * 0.66, gy + ((i + g) % 2 ? -2 : 2), w, gy);
          ctx.stroke();
        }
        // Plank horizontal seam
        ctx.fillStyle = 'rgba(20, 10, 4, 0.55)';
        ctx.fillRect(0, y, w, 1.5);
        // Staggered vertical plank end joint
        const jx = ((i * 97 + 41) % (w - 30)) + 15;
        ctx.fillRect(jx, y, 1.5, ph);
      }
    }, 0.36, 0.36);

    // 2. Light Ceramic Floor Tile (1F Hallway, Laundry, Bathrooms)
    const tile = makeCanvasTex(128, 128, (ctx, w, h) => {
      ctx.fillStyle = '#cbd5e1';
      ctx.fillRect(0, 0, w, h);
      const step = 64;
      for (let y = 0; y < h; y += step) {
        for (let x = 0; x < w; x += step) {
          ctx.fillStyle = (x + y) % 128 === 0 ? '#dde3ea' : '#d5dce4';
          ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
        }
      }
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 2;
      ctx.strokeRect(1, 1, w - 2, h - 2);
      ctx.beginPath();
      ctx.moveTo(64, 0); ctx.lineTo(64, h);
      ctx.moveTo(0, 64); ctx.lineTo(w, 64);
      ctx.stroke();
    }, 0.85, 0.85);

    // 3. Plush Warm Beige Carpet (Upstairs Hallway & Bedrooms, Photo 2!)
    const carpet = makeCanvasTex(128, 128, (ctx, w, h) => {
      ctx.fillStyle = '#c8b8a2';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 950; i++) {
        const x = (i * 53) % w;
        const y = (i * 97) % h;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(255,248,235,0.18)' : 'rgba(92,72,50,0.16)';
        ctx.fillRect(x, y, 2, 2);
      }
    }, 0.65, 0.65);

    // 4. Brushed Concrete Garage Floor (Photos 2 & 3!)
    const concrete = makeCanvasTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#9ca3af';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 1400; i++) {
        const x = (i * 73) % w;
        const y = (i * 131) % h;
        ctx.fillStyle = i % 3 === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(30,41,59,0.14)';
        ctx.fillRect(x, y, 2, 2);
      }
      ctx.strokeStyle = 'rgba(51,65,85,0.32)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, 128); ctx.lineTo(w, 128);
      ctx.moveTo(128, 0); ctx.lineTo(128, h);
      ctx.stroke();
    }, 0.25, 0.25);

    // 5. Lush Backyard Grass Lawn
    const grass = makeCanvasTex(128, 128, (ctx, w, h) => {
      ctx.fillStyle = '#3b6f3b';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 700; i++) {
        const x = (i * 41) % w;
        const y = (i * 83) % h;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(74,222,128,0.18)' : 'rgba(20,56,24,0.22)';
        ctx.fillRect(x, y, 2, 3);
      }
    }, 0.55, 0.55);

    // 6. Speckled Light Granite / Quartz Kitchen Countertop (Photo 1!)
    const granite = makeCanvasTex(128, 128, (ctx, w, h) => {
      ctx.fillStyle = '#e7dfd3';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 650; i++) {
        const x = (i * 37) % w;
        const y = (i * 71) % h;
        ctx.fillStyle = i % 3 === 0 ? 'rgba(120,100,80,0.35)' : (i % 3 === 1 ? 'rgba(255,255,255,0.55)' : 'rgba(60,50,42,0.28)');
        ctx.fillRect(x, y, 2, 2);
      }
    }, 2, 1);

    // 7. Glass-Mosaic Kitchen Tile Backsplash (Photo 1!)
    const backsplash = makeCanvasTex(128, 64, (ctx, w, h) => {
      ctx.fillStyle = '#475569';
      ctx.fillRect(0, 0, w, h);
      const colors = ['#334155', '#64748b', '#78716c', '#94a3b8', '#44403c', '#57534e'];
      const rows = 8;
      const rh = h / rows;
      for (let r = 0; r < rows; r++) {
        let x = (r % 2) * -10;
        let idx = r * 3;
        while (x < w) {
          const bw = 14 + ((idx * 7) % 14);
          ctx.fillStyle = colors[idx % colors.length];
          ctx.fillRect(x + 1, r * rh + 1, bw - 2, rh - 2);
          x += bw;
          idx++;
        }
      }
    }, 3, 1);

    // 8. Garage Taped/Mudded Drywall Wall Texture (Photos 2 & 3!)
    const garageWall = makeCanvasTex(256, 128, (ctx, w, h) => {
      ctx.fillStyle = '#ccb696';
      ctx.fillRect(0, 0, w, h);
      // Horizontal white drywall tape seam
      ctx.fillStyle = 'rgba(248, 245, 240, 0.72)';
      ctx.fillRect(0, 58, w, 9);
      ctx.fillRect(122, 0, 8, h);
      // Nail-head mud dabs
      for (let i = 0; i < 24; i++) {
        const nx = (i * 43 + 12) % w;
        const ny = (i * 29 + 14) % h;
        ctx.beginPath();
        ctx.arc(nx, ny, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }, 2, 1);

    // 9. Living Room Red & Cream Oriental Rug (Photo 1!)
    const rugOriental = makeCanvasTex(256, 192, (ctx, w, h) => {
      ctx.fillStyle = '#f5e6c8';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#991b1b';
      ctx.lineWidth = 10;
      ctx.strokeRect(10, 10, w - 20, h - 20);
      ctx.fillStyle = '#881337';
      ctx.fillRect(26, 26, w - 52, h - 52);
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = 3;
      ctx.strokeRect(32, 32, w - 64, h - 64);
      // Center medallion
      ctx.fillStyle = '#fef3c7';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 42, 28, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#7f1d1d';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 24, 15, 0, 0, Math.PI * 2);
      ctx.fill();
    }, 1, 1);

    // 10. Family Room Grey/Charcoal Medallion Rug (Photo B!)
    const rugFamily = makeCanvasTex(192, 256, (ctx, w, h) => {
      ctx.fillStyle = '#27272a';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#a1a1aa';
      ctx.lineWidth = 8;
      ctx.strokeRect(12, 12, w - 24, h - 24);
      ctx.fillStyle = '#71717a';
      ctx.fillRect(24, 24, w - 48, h - 48);
      ctx.strokeStyle = '#27272a';
      ctx.lineWidth = 4;
      ctx.strokeRect(34, 34, w - 68, h - 68);
      ctx.fillStyle = '#3f3f46';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 36, 54, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#d4d4d8';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 18, 28, 0, 0, Math.PI * 2);
      ctx.fill();
    }, 1, 1);

    // 11. Stacked Grey Brick / Stone Fireplace (Photo 1!)
    const stone = makeCanvasTex(128, 128, (ctx, w, h) => {
      ctx.fillStyle = '#475569';
      ctx.fillRect(0, 0, w, h);
      const shades = ['#64748b', '#78716c', '#57534e', '#475569', '#94a3b8'];
      const rows = 10;
      const rh = h / rows;
      for (let r = 0; r < rows; r++) {
        let x = (r % 2) * -14;
        let i = r * 5;
        while (x < w) {
          const bw = 22 + ((i * 11) % 18);
          ctx.fillStyle = shades[i % shades.length];
          ctx.fillRect(x + 1, r * rh + 1, bw - 2, rh - 2);
          x += bw;
          i++;
        }
      }
    }, 2, 2);

    // 12. Warm Honey-Taupe Travertine Natural Stone Tile (Master Bathroom floor, wainscot & tub surround — Photos 4, 5 & 6!)
    const travertineTile = makeCanvasTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#685744'; // Warm brown-taupe grout
      ctx.fillRect(0, 0, w, h);
      const grid = 4;
      const sz = w / grid;
      const tones = ['#b59d7d', '#a68d6c', '#c1a989', '#9c8363', '#b09675', '#ab9272'];
      for (let r = 0; r < grid; r++) {
        for (let c = 0; c < grid; c++) {
          const x = c * sz + 2;
          const y = r * sz + 2;
          const tw = sz - 4;
          const th = sz - 4;
          ctx.fillStyle = tones[(r * 3 + c * 5) % tones.length];
          ctx.fillRect(x, y, tw, th);
          // Organic wavy travertine stone bands (creamy limestone & deeper umber veins matching Photos 4 & 5!)
          ctx.fillStyle = 'rgba(232, 215, 188, 0.36)';
          ctx.fillRect(x + 2, y + ((r * 13 + c * 19) % 22) + 5, tw - 4, 9);
          ctx.fillStyle = 'rgba(222, 203, 173, 0.28)';
          ctx.fillRect(x + 4, y + ((r * 7 + c * 23) % 24) + 32, tw - 8, 7);
          ctx.fillStyle = 'rgba(104, 82, 56, 0.24)';
          ctx.fillRect(x + 3, y + ((r * 21 + c * 11) % 26) + 18, tw - 6, 6);
        }
      }
    }, 3, 3);

    this._texCache = { wood, tile, travertineTile, carpet, concrete, grass, granite, backsplash, garageWall, rugOriental, rugFamily, stone };
    return this._texCache;
  }

  // Initialize the Three.js scene, camera, ACES tone-mapped singleton WebGLRenderer, raycaster, and ResizeObserver
  _initThreeScene() {
    const THREE = window.THREE;
    if (!THREE) return;
    const container = this.shadowRoot.getElementById('hm-webgl-container');
    if (!container) return;

    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }

    const width = Math.max(300, container.clientWidth || 800);
    const height = Math.max(340, container.clientHeight || 520);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0d1526);
    scene.fog = new THREE.FogExp2(0x0d1526, 0.0075);
    this._scene = scene;

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.5, 160);
    this._camera = camera;

    // Reuse a single global WebGLRenderer across remounts so iOS WKWebView never allocates multiple WebGL contexts.
    // One-time migration: if an old pre-v34 cached canvas has unremovable legacy orbit listeners, replace it cleanly.
    let renderer = this._renderer || window.__hubHouse3DRenderer || null;
    if (renderer && renderer.domElement && renderer.domElement._orbitBound && !renderer.domElement._orbitAbort) {
      try {
        renderer.dispose?.();
        renderer.domElement.remove?.();
      } catch (_) {}
      renderer = null;
      window.__hubHouse3DRenderer = null;
      this._renderer = null;
    }
    if (!renderer) {
      try {
        renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'default', alpha: false });
        window.__hubHouse3DRenderer = renderer;
      } catch (e) {
        return;
      }
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (THREE.ACESFilmicToneMapping) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.12;
    }
    const studioEnv = window.Hub3DPrimitives?.getStudioEnvMap?.(renderer);
    if (studioEnv) {
      scene.environment = studioEnv;
    }
    this._renderer = renderer;
    renderer.setSize(width, height);

    const oldCanvas = container.querySelector('canvas');
    if (oldCanvas && oldCanvas !== renderer.domElement) oldCanvas.remove();
    if (renderer.domElement.parentNode !== container) {
      renderer.domElement.style.display = 'block';
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      container.insertBefore(renderer.domElement, container.firstChild);
    }

    this._raycaster = new THREE.Raycaster();
    this._bindCanvasOrbitAndRaycast(renderer.domElement);

    if (!this._resizeObs && window.ResizeObserver) {
      this._resizeObs = new ResizeObserver(() => {
        if (!this._renderer || !this._camera) return;
        const c = this.shadowRoot.getElementById('hm-webgl-container');
        if (!c) return;
        const w = c.clientWidth;
        const h = c.clientHeight;
        if (w > 50 && h > 50) {
          this._camera.aspect = w / h;
          this._camera.updateProjectionMatrix();
          this._renderer.setSize(w, h);
          this._requestRender();
        }
      });
      this._resizeObs.observe(container);
    }

    this._rebuild3DHouseGeometry();
  }

  // Clear and reconstruct the 3D scene graph, studio lights, floor assemblies, and default camera framing for the active floor
  _rebuild3DHouseGeometry() {
    const THREE = window.THREE;
    if (!THREE || !this._scene) return;

    while (this._scene.children.length > 0) {
      this._scene.remove(this._scene.children[0]);
    }
    this._roomMeshes = {};
    this._device3DNodes = {};
    this._person3DNodes = {};
    this._landmark3DNodes = {};
    this._lastPeople3DSig = '';

    // Rich 3-Point Architectural Studio Lighting + 1 Soft PCF Shadow Sun (0 dynamic PointLights = instant iOS shader compile)
    const hemiLight = new THREE.HemisphereLight(0xf8fafc, 0x3b2f28, 0.88);
    hemiLight.position.set(0, 28, 0);
    this._scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(0xfff6e6, 0.86);
    sunLight.position.set(13, 27, 16);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.width = 1024;
    sunLight.shadow.mapSize.height = 1024;
    sunLight.shadow.camera.near = 6;
    sunLight.shadow.camera.far = 56;
    const sd = this._activeFloor === 'both' ? 24 : 15;
    sunLight.shadow.camera.left = -sd;
    sunLight.shadow.camera.right = sd;
    sunLight.shadow.camera.top = sd;
    sunLight.shadow.camera.bottom = -sd;
    sunLight.shadow.bias = -0.0005;
    sunLight.shadow.normalBias = 0.03;
    sunLight.shadow.radius = 3.2;
    this._scene.add(sunLight);

    const rimLight = new THREE.DirectionalLight(0xbfdbfe, 0.36);
    rimLight.position.set(-16, 16, -14);
    this._scene.add(rimLight);

    // Subtle dark architectural backdrop plane below recessed stairwell (-1.95m)
    const gridHelper = new THREE.GridHelper(70, 35, 0x1e293b, 0x111a2c);
    gridHelper.position.y = -1.96;
    this._scene.add(gridHelper);

    const container = this.shadowRoot.getElementById('hm-webgl-container');
    const aspect = container && container.clientHeight > 0 ? Math.max(0.55, container.clientWidth / container.clientHeight) : 1.3;

    // 2nd Floor real-world alignment: rotated 90° CCW (+PI/2) & scaled (0.8813, 1.0900) so 2F matches 1F + Garage (18.05m × 14.40m) flush!
    const upScaleX = 14.40 / 16.34; // 0.8813 -> local X (86u) becomes 14.40m North-South depth matching 1F (Y:10..90)
    const upScaleZ = 18.05 / 16.56; // 1.0900 -> local Z (92u) becomes 18.05m East-West width matching 1F + Garage (X:10..105)
    const upOffsetZ = -0.19 * upScaleX; // Aligns rotated North & South outer walls identically to 1F (-7.20m .. +7.20m)

    if (this._activeFloor === 'both') {
      this._buildSingleFloor3D(this._floors.downstairs, 0, -11.9, 0, 0, 1, 1);
      this._buildSingleFloor3D(this._floors.upstairs, 0, 10.48, Math.PI / 2, upOffsetZ, upScaleX, upScaleZ);
      this._camTarget = { x: 0.0, y: -0.2, z: 0.2 };
      this._camTheta = -0.04;
      this._camPhi = 0.62;
      this._camDistance = aspect < 1.0 ? Math.min(56, 44.5 / aspect) : 39.0;
    } else if (this._activeFloor === 'downstairs') {
      this._buildSingleFloor3D(this._floors.downstairs, 0, 0, 0, 0, 1, 1);
      this._camTarget = { x: 1.25, y: -0.2, z: 0.25 };
      this._camTheta = -0.08;
      this._camPhi = 0.66;
      this._camDistance = aspect < 1.0 ? Math.min(35.0, 24.0 / aspect) : 22.8;
    } else if (this._activeFloor === 'upstairs') {
      this._buildSingleFloor3D(this._floors.upstairs, 0, 0, Math.PI / 2, upOffsetZ, upScaleX, upScaleZ);
      this._camTarget = { x: 0.0, y: -0.2, z: 0.25 };
      this._camTheta = -0.08;
      this._camPhi = 0.66;
      this._camDistance = aspect < 1.0 ? Math.min(35.0, 24.0 / aspect) : 22.8;
    } else {
      const fl = this._floors[this._activeFloor] || this._floors.exterior;
      this._buildSingleFloor3D(fl, 0, 0, 0, 0, 1, 1);
      this._camTarget = { x: 0, y: -0.25, z: 0.35 };
      this._camTheta = -0.08;
      this._camPhi = 0.68;
      this._camDistance = aspect < 1.0 ? Math.min(31.5, 21.8 / aspect) : 20.5;
    }
    this._camGoal = {
      x: this._camTarget.x,
      y: this._camTarget.y,
      z: this._camTarget.z,
      theta: this._camTheta,
      phi: this._camPhi,
      distance: this._camDistance,
    };

    this._buildHUDMarkersDOM();
    this._sync3DSceneWithStates();
    this._updateCameraTransform();
  }

  // Map 0..100 floorplan percentage coordinates into local 3D floor meters (19m × 18m footprint)
  _mapX(mx) {
    return ((mx - 50) / 100) * 19.0;
  }

  _mapZ(my) {
    return ((my - 50) / 100) * 18.0;
  }

  // Assemble one floor group: plinth, staircase, extruded room slabs, deduplicated cutaway walls, furniture, and 3D device orbs
  _buildSingleFloor3D(floorCfg, offsetY = 0, offsetX = 0, rotY = 0, offsetZ = 0, scaleX = 1, scaleZ = 1) {
    const THREE = window.THREE;
    const tex = this._getTextures();
    const floorGroup = new THREE.Group();
    floorGroup.position.set(offsetX, offsetY, offsetZ);
    floorGroup.rotation.y = rotY;
    floorGroup.scale.set(scaleX, 1, scaleZ);
    this._scene.add(floorGroup);

    const cosR = Math.cos(rotY);
    const sinR = Math.sin(rotY);
    const toWorldPos = (lx, ly, lz) => {
      const sx = lx * scaleX;
      const sz = lz * scaleZ;
      return new THREE.Vector3(sx * cosR + sz * sinR + offsetX, ly + offsetY, -sx * sinR + sz * cosR + offsetZ);
    };

    const wallCapMat = new THREE.MeshStandardMaterial({
      color: 0x334155, // Clean architectural slate cutaway wall top cap
      roughness: 0.65,
      metalness: 0.1,
    });

    // Smoothly beveled dark architectural plinth slab flush beneath the house footprint
    const addPlinth = (px, pz, pw, pd) => {
      if (window.Hub3DPrimitives?.addRoundedBox) {
        window.Hub3DPrimitives.addRoundedBox(floorGroup, px, -0.24, pz, pw, 0.24, pd, 0x162033, {
          roughness: 0.72,
          metalness: 0.14,
          radius: 0.28,
          bevel: 0.06,
          segments: 4,
          castShadow: false,
          receiveShadow: true,
        });
      } else {
        this._addBox(floorGroup, px, -0.22, pz, pw, 0.22, pd, 0x162033, 0.85, 0.08);
      }
    };
    if (floorCfg.id === 'downstairs') {
      addPlinth(this._mapX(57.5), this._mapZ(50), 18.6, 15.0);
    } else if (floorCfg.id === 'upstairs') {
      addPlinth(this._mapX(49), this._mapZ(50), 17.02, 17.06);
      // Continuous flush outer West exterior wall spanning the recessed stairwell opening (X:6, Y:24..32)
      this._addBox(floorGroup, this._mapX(6), 0.0, this._mapZ(28), 0.13, 2.15, this._mapZ(32) - this._mapZ(24) + 0.14, 0xebe6de, 0.72);
    } else {
      addPlinth(this._mapX(50), this._mapZ(48), 17.0, 16.4);
    }

    // Build exact floor-specific staircases:
    if (floorCfg.id === 'downstairs') {
      this._buildDownstairsStaircaseUp(floorGroup);
    } else if (floorCfg.id === 'upstairs') {
      this._buildUpstairsStaircaseDown(floorGroup);
    }

    // Track floor landmarks for 2D HUD projection
    this._landmark3DNodes = this._landmark3DNodes || {};
    (floorCfg.landmarks || []).forEach((lm) => {
      const lx = this._mapX(lm.x);
      const lz = this._mapZ(lm.y);
      this._landmark3DNodes[`${floorCfg.id}_${lm.id}`] = {
        ...lm,
        key: `${floorCfg.id}_${lm.id}`,
        worldPos: toWorldPos(lx, lm.h || 0.5, lz),
      };
    });

    floorCfg.rooms.forEach((rm) => {
      const rmGroup = new THREE.Group();
      floorGroup.add(rmGroup);

      // Exact polygon vertices in 0..100% map space (fallback to rect if poly not specified)
      const polyPct =
        Array.isArray(rm.poly) && rm.poly.length >= 3
          ? rm.poly
          : [
              [rm.rect.x, rm.rect.y],
              [rm.rect.x + rm.rect.w, rm.rect.y],
              [rm.rect.x + rm.rect.w, rm.rect.y + rm.rect.h],
              [rm.rect.x, rm.rect.y + rm.rect.h],
            ];

      // Convert polygon vertices to 3D world XZ coordinates
      const polyW = polyPct.map(([px, py]) => [this._mapX(px), this._mapZ(py)]);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      polyW.forEach(([wx, wz]) => {
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      });
      const wMeters = Math.max(0.5, maxX - minX);
      const dMeters = Math.max(0.5, maxZ - minZ);
      const localX = rm.labelPos ? this._mapX(rm.labelPos[0]) : (minX + maxX) / 2;
      const localZ = rm.labelPos ? this._mapZ(rm.labelPos[1]) : (minZ + maxZ) / 2;

      // Realistic per-room wall material (warm tan/butterscotch 1F drywall, crisp soft white 2F drywall, taped drywall in Garage!)
      const isGarage = rm.wallStyle === 'garage';
      const is1F = floorCfg.id === 'downstairs';
      const rmWallMat = new THREE.MeshStandardMaterial({
        color: rm.wallHex || (isGarage ? 0xffffff : (is1F ? 0xd9c2a3 : 0xebe6de)),
        map: isGarage ? tex.garageWall : null,
        emissive: 0xffb74d,
        emissiveIntensity: 0.03,
        roughness: isGarage ? 0.85 : 0.72,
        metalness: 0.02,
      });

      // 1. Exact Extruded 3D Polygon Floor Slab with Procedural Architectural Texture!
      const floorShape = new THREE.Shape();
      floorShape.moveTo(polyW[0][0], -polyW[0][1]);
      for (let i = 1; i < polyW.length; i++) {
        floorShape.lineTo(polyW[i][0], -polyW[i][1]);
      }
      floorShape.closePath();

      const floorGeo = new THREE.ExtrudeGeometry(floorShape, { depth: 0.08, bevelEnabled: false });
      const fTex =
        rm.floorType === 'wood' ? tex.wood :
        rm.floorType === 'travertine' ? tex.travertineTile :
        rm.floorType === 'tile' ? tex.tile :
        rm.floorType === 'carpet' ? tex.carpet :
        rm.floorType === 'concrete' ? tex.concrete :
        rm.floorType === 'grass' ? tex.grass : null;

      const fBump =
        rm.floorType === 'wood' ? (tex.woodBump || null) :
        (rm.floorType === 'tile' || rm.floorType === 'travertine') ? (tex.tileBump || null) : null;

      const floorMat = new THREE.MeshStandardMaterial({
        color: fTex
          ? (rm.floorTintHex || (rm.floorType === 'wood' ? 0xb59c89 : (rm.floorType === 'grass' ? 0xc8ecc8 : 0xf3f4f6)))
          : (rm.floorHex || 0x475569),
        map: fTex,
        bumpMap: fBump,
        bumpScale: rm.floorType === 'wood' ? 0.012 : 0.008,
        emissive: 0xffa726,
        emissiveIntensity: 0.0,
        roughness: rm.floorType === 'wood' ? 0.34 : (rm.floorType === 'tile' ? 0.3 : (rm.floorType === 'carpet' ? 0.92 : 0.78)),
        metalness: rm.floorType === 'wood' ? 0.1 : (rm.floorType === 'tile' ? 0.14 : 0.03),
      });
      const floorMesh = new THREE.Mesh(floorGeo, floorMat);
      floorMesh.rotation.x = -Math.PI / 2;
      floorMesh.position.y = 0;
      floorMesh.receiveShadow = true;
      floorMesh.userData = { roomId: rm.id, isRoomFloor: true };
      rmGroup.add(floorMesh);

      // Exact Polygon Warm Light-Wash Glow Plane (illuminates exact room polygon when lights are ON)
      const glowGeo = new THREE.ShapeGeometry(floorShape);
      const glowMat = new THREE.MeshBasicMaterial({
        color: 0xffcf6e,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
      });
      const glowMesh = new THREE.Mesh(glowGeo, glowMat);
      glowMesh.rotation.x = -Math.PI / 2;
      glowMesh.position.y = 0.095;
      rmGroup.add(glowMesh);

      // 2. Subtle Architectural Room Perimeter Accent (soft when off, warm golden glow when lights are ON)
      const borderPts = polyW.map(([wx, wz]) => new THREE.Vector3(wx, 0.105, wz));
      borderPts.push(new THREE.Vector3(polyW[0][0], 0.105, polyW[0][1]));
      const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts);
      const borderMat = new THREE.LineBasicMaterial({
        color: rm.borderHex || 0x64748b,
        transparent: true,
        opacity: 0.24,
      });
      const borderLine = new THREE.Line(borderGeo, borderMat);
      rmGroup.add(borderLine);

      // 3. Exact Polygon Edge Cutaway 3D Architectural Walls (supports L-shapes, diagonal bends, doorways & baseboards!)
      if (!rm.isOutdoor) {
        const wallThick = 0.13;
        for (let i = 0; i < polyPct.length; i++) {
          const [px1, py1] = polyPct[i];
          const [px2, py2] = polyPct[(i + 1) % polyPct.length];
          const [x1, z1] = polyW[i];
          const [x2, z2] = polyW[(i + 1) % polyW.length];
          const edgeLen = Math.hypot(x2 - x1, z2 - z1);
          if (edgeLen < 0.25) continue;

          // Skip blocking open staircase/hallway transitions & 1F open-concept pass-throughs (Photo A, Photo B & Front Door photos!)
          const isStairOpening2F = rm.id === 'upstairs_hallway' && Math.abs(px1 - 37) < 1 && Math.abs(px2 - 37) < 1;
          // Deduplicate ALL 2F shared interior walls around the upstairs hallway & bedrooms so every wall renders ONCE at flush 1.25m height!
          const is2FHallSharedEast = rm.id === 'upstairs_hallway' && Math.abs(px1 - 47) < 1 && Math.abs(px2 - 47) < 1;
          const is2FMasterSharedCloset =
            rm.id === 'bedroom' &&
            ((Math.abs(px1 - 38) < 1 && Math.abs(px2 - 38) < 1) ||
              (Math.abs(py1 - 25) < 1 && Math.abs(py2 - 25) < 1) ||
              (Math.abs(px1 - 54) < 1 && Math.abs(px2 - 54) < 1) ||
              (Math.abs(py1 - 33) < 1 && Math.abs(py2 - 33) < 1));
          const is2FPlayroomSharedSouth = rm.id === 'playroom' && Math.abs(py1 - 64) < 1 && Math.abs(py2 - 64) < 1;
          const is2FGirlsBathShared =
            rm.id === 'girl_s_bathroom' &&
            ((Math.abs(py1 - 45) < 1 && Math.abs(py2 - 45) < 1) ||
              (Math.abs(px1 - 65) < 1 && Math.abs(px2 - 65) < 1) ||
              (Math.abs(py1 - 67) < 1 && Math.abs(py2 - 67) < 1) ||
              (Math.abs(px1 - px2) > 2 && Math.abs(py1 - py2) > 2));
          const is2FMasterBathShared =
            rm.id === 'master_bathroom' &&
            ((Math.abs(py1 - 45) < 1 && Math.abs(py2 - 45) < 1) || (Math.abs(py1 - 67) < 1 && Math.abs(py2 - 67) < 1));
          const is2FGuestSharedHall =
            rm.id === 'guest_room' &&
            ((Math.abs(px1 - px2) > 2 && Math.abs(py1 - py2) > 2) || (Math.abs(py1 - 75) < 1 && Math.abs(py2 - 75) < 1));
          const is2FGirlsRoomShared =
            rm.id === 'girl_s_room' &&
            ((Math.abs(px1 - 54) < 1 && Math.abs(px2 - 54) < 1) ||
              (Math.abs(py1 - 75) < 1 && Math.abs(py2 - 75) < 1) ||
              (Math.abs(px1 - 57) < 1 && Math.abs(px2 - 57) < 1));
          const isOpenFamToKitchen = (rm.id === 'family_room' || rm.id === 'kitchen') && Math.abs(px1 - 48) < 1 && Math.abs(px2 - 48) < 1;
          const isOpenDiningArch =
            (rm.id === 'dining_room' || rm.id === 'kitchen') &&
            Math.abs(py1 - 36) < 1 &&
            Math.abs(py2 - 36) < 1 &&
            Math.max(px1, px2) > 46;
          // Open path from Front Door past bottom of stairs into Family Room + open doorway threshold at Y:64 into Living Room!
          const isOpenFamStairAndEntry =
            rm.id === 'family_room' &&
            ((Math.abs(px1 - 30) < 1 && Math.abs(px2 - 30) < 1) ||
              (Math.abs(px1 - 40) < 1 && Math.abs(px2 - 40) < 1) ||
              (Math.abs(py1 - 63) < 1 && Math.abs(py2 - 63) < 1) ||
              (Math.abs(py1 - 64) < 1 && Math.abs(py2 - 64) < 1));
          const isOpenLivingStairAndEntry =
            rm.id === 'living_room' &&
            ((Math.abs(px1 - 30) < 1 && Math.abs(px2 - 30) < 1) ||
              (Math.abs(py1 - 84) < 1 && Math.abs(py2 - 84) < 1) ||
              (Math.abs(px1 - 40) < 1 && Math.abs(px2 - 40) < 1));
          const isOpen1FHallSouth = rm.id === 'downstairs_hallway' && Math.abs(py1 - 36) < 1 && Math.abs(py2 - 36) < 1;
          // Skip 1F Hall North edge at Y:25 because 1F Bath renders ONE clean dividing wall with doorway!
          const is1FHallSharedNorth = rm.id === 'downstairs_hallway' && Math.abs(py1 - 25) < 1 && Math.abs(py2 - 25) < 1;
          // Skip Garage's West edge because Dining/Kitchen/Living already render that shared interior wall at X:85!
          const isGarageSharedWest = rm.id === 'garage' && Math.abs(px1 - 85) < 1 && Math.abs(px2 - 85) < 1;
          // Skip 1F Bath & 1F Hall East edge at X:42 because Dining Room renders ONE full-height solid wall behind the West buffet & upper hutch!
          const isBathHallSharedEast =
            (rm.id === 'downstairs_bathroom' || rm.id === 'downstairs_hallway') &&
            Math.abs(px1 - 42) < 1 &&
            Math.abs(px2 - 42) < 1;
          // Skip 1F Bath & 1F Hall West edge at X:28 because Laundry Room renders ONE clean East wall with doorway into 1F Hallway!
          const isBathHallSharedWest =
            (rm.id === 'downstairs_bathroom' || rm.id === 'downstairs_hallway') &&
            Math.abs(px1 - 28) < 1 &&
            Math.abs(px2 - 28) < 1;
          // Skip Laundry Room South wall at Y:36 because Family Room renders the dividing wall (Laundry adds its own mauve interior liner)!
          const isLaundrySharedSouth = rm.id === 'laundry_room' && Math.abs(py1 - 36) < 1 && Math.abs(py2 - 36) < 1;

          if (
            isStairOpening2F ||
            is2FHallSharedEast ||
            is2FMasterSharedCloset ||
            is2FPlayroomSharedSouth ||
            is2FGirlsBathShared ||
            is2FMasterBathShared ||
            is2FGuestSharedHall ||
            is2FGirlsRoomShared ||
            isOpenFamToKitchen ||
            isOpenDiningArch ||
            isOpenFamStairAndEntry ||
            isOpenLivingStairAndEntry ||
            isOpen1FHallSouth ||
            is1FHallSharedNorth ||
            isGarageSharedWest ||
            isBathHallSharedEast ||
            isBathHallSharedWest ||
            isLaundrySharedSouth
          ) {
            continue;
          }

          // =========================================================================
          // 2ND FLOOR CLEAN SINGLE-OWNER ARCHITECTURAL WALLS (Raised unified 1.85m interior height!)
          // =========================================================================
          const h2F = 1.85;
          // Office East wall (X:38, Y:4..25) -> open doorway (Y:5.8..11.2) directly into Master Bedroom -> Office corridor (Photos 1 & 2!)
          if (rm.id === 'office' && Math.abs(px1 - 38) < 1 && Math.abs(px2 - 38) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(38), this._mapZ(4), this._mapX(38), this._mapZ(5.8), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(38), this._mapZ(11.2), this._mapX(38), this._mapZ(25), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addBox(rmGroup, this._mapX(38), 0.06, this._mapZ(5.8), wallThick + 0.035, h2F - 0.04, 0.06, 0xf8fafc, 0.42);
            this._addBox(rmGroup, this._mapX(38), 0.06, this._mapZ(11.2), wallThick + 0.035, h2F - 0.04, 0.06, 0xf8fafc, 0.42);
            continue;
          }
          // Office South wall (Y:25, X:6..38) -> flush closed white 6-panel Office Closet door at X:7.4..12.8 opening into wall cavity (X:6..13, Y:25..32)!
          if (rm.id === 'office' && Math.abs(py1 - 25) < 1 && Math.abs(py2 - 25) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(6), this._mapZ(25), this._mapX(7.4), this._mapZ(25), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(12.8), this._mapZ(25), this._mapX(38), this._mapZ(25), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addWhitePanelDoor3D(rmGroup, this._mapX(10.1), this._mapZ(25), 0.88, h2F - 0.07, 0, false);
            continue;
          }
          // Playroom East wall (X:37, Y:32..64) -> 1st Right doorway (Y:34.5..39.5) + solid Nest Thermostat wall (Y:39.5..64)
          if (rm.id === 'playroom' && Math.abs(px1 - 37) < 1 && Math.abs(px2 - 37) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(37), this._mapZ(32), this._mapX(37), this._mapZ(34.5), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(37), this._mapZ(39.5), this._mapX(37), this._mapZ(64), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }
          // Master Bedroom West wall along Hallway (X:47, Y:33..45) -> 2nd Left doorway (Y:34.5..39.5)
          if (rm.id === 'bedroom' && Math.abs(px1 - 47) < 1 && Math.abs(px2 - 47) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(47), this._mapZ(33), this._mapX(47), this._mapZ(34.5), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(47), this._mapZ(39.5), this._mapX(47), this._mapZ(45), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }
          // Master Bedroom South wall (Y:45, X:47..92) -> solid behind Girls Bath + white-trimmed En-Suite doorway into Master Bath (X:72..77)
          if (rm.id === 'bedroom' && Math.abs(py1 - 45) < 1 && Math.abs(py2 - 45) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(47), this._mapZ(45), this._mapX(72), this._mapZ(45), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(77), this._mapZ(45), this._mapX(92), this._mapZ(45), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addBox(rmGroup, this._mapX(72), 0.06, this._mapZ(45), 0.06, h2F - 0.04, wallThick + 0.035, 0xf8fafc, 0.42);
            this._addBox(rmGroup, this._mapX(77), 0.06, this._mapZ(45), 0.06, h2F - 0.04, wallThick + 0.035, 0xf8fafc, 0.42);
            continue;
          }
          // Upstairs Hallway END VESTIBULE (exact match to hallway photo!):
          // 1. Diagonal NE wall [47,57]->[57,67]: Girls Bathroom doorway (t = 0.32..0.68)
          if (rm.id === 'upstairs_hallway' && Math.abs(px1 - 47) < 1 && Math.abs(py1 - 57) < 1 && Math.abs(px2 - 57) < 1 && Math.abs(py2 - 67) < 1) {
            const dx = x2 - x1;
            const dz = z2 - z1;
            this._addPolygonWallSegment(rmGroup, x1, z1, x1 + dx * 0.32, z1 + dz * 0.32, h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, x1 + dx * 0.68, z1 + dz * 0.68, x2, z2, h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            // Crisp white door jamb casings on Girls Bath doorway
            const ang = Math.atan2(-dz, dx);
            [0.32, 0.68].forEach((t) => {
              const jamb = new THREE.Mesh(new THREE.BoxGeometry(0.06, h2F + 0.01, wallThick + 0.03), new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.42 }));
              jamb.position.set(x1 + dx * t, h2F / 2, z1 + dz * t);
              jamb.rotation.y = ang;
              rmGroup.add(jamb);
            });
            continue;
          }
          // 2. East end wall [57,67]->[57,75]: Open white-trimmed doorway into purple Girls Bedroom (Y:68.4..73.6)!
          if (rm.id === 'upstairs_hallway' && Math.abs(px1 - 57) < 1 && Math.abs(px2 - 57) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(57), this._mapZ(67), this._mapX(57), this._mapZ(68.4), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(57), this._mapZ(73.6), this._mapX(57), this._mapZ(75), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            // Crisp white doorway casing jambs (visible on left of hallway photo!)
            this._addBox(rmGroup, this._mapX(57), 0.06, this._mapZ(68.4), wallThick + 0.035, h2F - 0.04, 0.06, 0xf8fafc, 0.42);
            this._addBox(rmGroup, this._mapX(57), 0.06, this._mapZ(73.6), wallThick + 0.035, h2F - 0.04, 0.06, 0xf8fafc, 0.42);
            continue;
          }
          // 3. South flat dead-end wall [57,75]->[48,75]: ONE single clean blank white wall straight ahead!
          if (rm.id === 'upstairs_hallway' && Math.abs(py1 - 75) < 1 && Math.abs(py2 - 75) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(48), this._mapZ(75), this._mapX(57), this._mapZ(75), h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }
          // 4. Southwest 45° diagonal wall [48,75]->[37,64]: Angled Guest Bedroom closed white 6-panel door (brass knob on left) + light switch!
          if (rm.id === 'upstairs_hallway' && Math.abs(px1 - 48) < 1 && Math.abs(py1 - 75) < 1 && Math.abs(px2 - 37) < 1 && Math.abs(py2 - 64) < 1) {
            const gx1 = this._mapX(37);
            const gz1 = this._mapZ(64);
            const gx2 = this._mapX(48);
            const gz2 = this._mapZ(75);
            const dx = gx2 - gx1;
            const dz = gz2 - gz1;
            const len = Math.hypot(dx, dz);
            const ang = Math.atan2(-dz, dx);
            const doorW = 0.84;
            const tMid = 0.45;
            const halfGap = (doorW / 2 + 0.08) / len;
            const tDoorStart = tMid - halfGap;
            const tDoorEnd = tMid + halfGap;
            this._addPolygonWallSegment(rmGroup, gx1, gz1, gx1 + dx * tDoorStart, gz1 + dz * tDoorStart, h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, gx1 + dx * tDoorEnd, gz1 + dz * tDoorEnd, gx2, gz2, h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            // ONE flush closed white 6-panel Guest Bedroom door inside the angled opening (brass knob toward SE / left side!)
            this._addWhitePanelDoor3D(rmGroup, gx1 + dx * tMid, gz1 + dz * tMid, doorW, h2F - 0.07, ang, false);
            // White wall light switch plate on hallway-facing (NE) side just left of Guest Bedroom door!
            const nx = dz / len;
            const nz = -dx / len;
            const sw = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.125, 0.018), new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.35 }));
            sw.position.set(gx1 + dx * 0.74 + nx * (wallThick * 0.54), 0.82, gz1 + dz * 0.74 + nz * (wallThick * 0.54));
            sw.rotation.y = ang;
            rmGroup.add(sw);
            continue;
          }
          // Other 2F interior walls (1L Closet, Playroom North, Girls Bath West, Master Bath West, Guest Bed North/East, Girls Bed North) -> unified flush 1.25m solid!
          if (
            floorCfg.id === 'upstairs' &&
            ((rm.id === 'upstairs_hallway' && (Math.abs(py1 - 25) < 1 || Math.abs(px1 - 54) < 1 || Math.abs(py1 - 33) < 1)) ||
              (rm.id === 'playroom' && Math.abs(py1 - 32) < 1 && Math.abs(py2 - 32) < 1) ||
              (rm.id === 'girl_s_bathroom' && Math.abs(px1 - 47) < 1 && Math.abs(px2 - 47) < 1) ||
              (rm.id === 'master_bathroom' && Math.abs(px1 - 65) < 1 && Math.abs(px2 - 65) < 1) ||
              (rm.id === 'guest_room' && ((Math.abs(py1 - 64) < 1 && Math.abs(py2 - 64) < 1) || (Math.abs(px1 - 54) < 1 && Math.abs(px2 - 54) < 1))) ||
              (rm.id === 'girl_s_room' && Math.abs(py1 - 67) < 1 && Math.abs(py2 - 67) < 1))
          ) {
            this._addPolygonWallSegment(rmGroup, x1, z1, x2, z2, h2F, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Laundry Room North wall (Y:10, X:10..28) -> cutout at X:15.8..22.2 for Closed White 9-Pane Backyard Door (Photo 3!)
          if (rm.id === 'laundry_room' && Math.abs(py1 - 10) < 1 && Math.abs(py2 - 10) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(10), this._mapZ(10), this._mapX(15.8), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(22.2), this._mapZ(10), this._mapX(28), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Laundry Room East wall (X:28, Y:10..36) -> solid wall behind Sink/Washer/Dryer (Y:10..29.0) + real doorway cutout to 1F Hall (Y:29.0..35.0, aligned at 1.85m)
          if (rm.id === 'laundry_room' && Math.abs(px1 - 28) < 1 && Math.abs(px2 - 28) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(28), this._mapZ(10), this._mapX(28), this._mapZ(29.0), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(28), this._mapZ(35.0), this._mapX(28), this._mapZ(36), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // 1F Bath South wall (Y:25, X:28..42) -> single clean dividing wall with doorway into 1F Hall (aligned at 1.85m)
          if (rm.id === 'downstairs_bathroom' && Math.abs(py1 - 25) < 1 && Math.abs(py2 - 25) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(28), this._mapZ(25), this._mapX(42), this._mapZ(25), 1.85, wallThick, true, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Dining Room West wall (X:42, Y:10..36) -> single flush interior wall behind Built-In Buffet & Upper Cabinets (aligned at 1.85m to meet Family Room North pier seamlessly!)
          if (rm.id === 'dining_room' && Math.abs(px1 - 42) < 1 && Math.abs(px2 - 42) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(42), this._mapZ(10), this._mapX(42), this._mapZ(36), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Dining Room North wall (Y:10, X:42..85) -> real floor-to-header opening cutout at X:55..71 for White Sliding Glass Patio Door!
          if (rm.id === 'dining_room' && Math.abs(py1 - 10) < 1 && Math.abs(py2 - 10) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(42), this._mapZ(10), this._mapX(55), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            this._addPolygonWallSegment(rmGroup, this._mapX(71), this._mapZ(10), this._mapX(85), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            continue;
          }

          // Dining Room East wall (X:85, Y:10..36) -> real doorway cutout at Y:27.5..34.5 for Door to Garage (Photo 1!)
          if (rm.id === 'dining_room' && Math.abs(px1 - 85) < 1 && Math.abs(px2 - 85) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(10), this._mapX(85), this._mapZ(27.5), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(34.5), this._mapX(85), this._mapZ(36), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Kitchen East wall (X:85, Y:36..64) -> solid full-height cabinet & backsplash wall (Photo 1!)
          if (rm.id === 'kitchen' && Math.abs(px1 - 85) < 1 && Math.abs(px2 - 85) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(36), this._mapX(85), this._mapZ(64), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Kitchen South wall (Y:64, X:48..85) -> skip here so Living Room renders ONE clean solid dividing wall with no false doorway!
          if (rm.id === 'kitchen' && Math.abs(py1 - 64) < 1 && Math.abs(py2 - 64) < 1) {
            continue;
          }

          // Living Room North wall (Y:64, X:40..85) -> short stub beside stairs (X:39.8..41.2) + WIDE OPEN walkthrough doorway (X:41.2..48.2) into Kitchen/Dining + solid wall (X:48.2..85)!
          if (rm.id === 'living_room' && Math.abs(py1 - 64) < 1 && Math.abs(py2 - 64) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(39.8), this._mapZ(64), this._mapX(41.2), this._mapZ(64), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(48.2), this._mapZ(64), this._mapX(85), this._mapZ(64), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Living Room East wall (X:85, Y:64..90) -> raised flush solid fireplace wall shared with Garage!
          if (rm.id === 'living_room' && Math.abs(px1 - 85) < 1 && Math.abs(px2 - 85) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(64), this._mapX(85), this._mapZ(90), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Living Room South exterior wall (Y:90, X:30..85) -> raised 2.15m wall with clean Front Door cutout (X:34.8..40.2)!
          if (rm.id === 'living_room' && Math.abs(py1 - 90) < 1 && Math.abs(py2 - 90) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(30), this._mapZ(90), this._mapX(34.8), this._mapZ(90), 2.15, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(40.2), this._mapZ(90), this._mapX(85), this._mapZ(90), 2.15, wallThick, false, rmWallMat, wallCapMat, false, true);
            continue;
          }

          // Garage North wall (Y:10, X:85..105 — flush with Dining/Bath/Laundry North wall!) with cutout for 9-pane Backyard Door (X:88.5..94.5, Photo 2!)
          if (rm.id === 'garage' && Math.abs(py1 - 10) < 1 && Math.abs(py2 - 10) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(10), this._mapX(88.5), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            this._addPolygonWallSegment(rmGroup, this._mapX(94.5), this._mapZ(10), this._mapX(105), this._mapZ(10), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            continue;
          }

          // Garage South wall (Y:90, X:85..105) -> raised 2.15m side jambs framing the overhead garage door!
          if (rm.id === 'garage' && Math.abs(py1 - 90) < 1 && Math.abs(py2 - 90) < 1) {
            this._addPolygonWallSegment(rmGroup, this._mapX(85), this._mapZ(90), this._mapX(87.2), this._mapZ(90), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            this._addPolygonWallSegment(rmGroup, this._mapX(102.8), this._mapZ(90), this._mapX(105), this._mapZ(90), 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            continue;
          }

          // Garage East exterior wall (X:105, Y:10..90) -> raised full-height 2.15m exterior wall!
          if (rm.id === 'garage' && Math.abs(px1 - 105) < 1 && Math.abs(px2 - 105) < 1) {
            this._addPolygonWallSegment(rmGroup, x1, z1, x2, z2, 2.15, wallThick, false, rmWallMat, wallCapMat, false, false);
            continue;
          }

          const isOuterNorth = py1 <= 11 && py2 <= 11;
          const isOuterWest = px1 <= 11 && px2 <= 11;
          const isOuterSouth = py1 >= 88 && py2 >= 88;
          const isOuterEast = floorCfg.id === 'upstairs' ? (px1 >= 89 && px2 >= 89) : (px1 >= 104 && px2 >= 104);

          let hWall = 1.85;
          let hasDoorway = true;
          if (isOuterNorth || isOuterWest || isOuterSouth || isOuterEast) {
            hWall = 2.15;
            hasDoorway = false;
          } else if (rm.id === 'upstairs_hallway') {
            hWall = 1.85;
            hasDoorway = true;
          } else if (rm.id === 'family_room' && Math.abs(py1 - 36) < 1 && Math.abs(py2 - 36) < 1) {
            // North wall of Family Room: solid behind TV & bookcase (X:10..29), open doorway to tiled 1F Hall (X:29..35.8), ONE single clean flat wall pier (X:35.8..42.0) meeting Dining Room West wall at (42, 36)!
            this._addPolygonWallSegment(rmGroup, this._mapX(10), this._mapZ(36), this._mapX(29), this._mapZ(36), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            this._addPolygonWallSegment(rmGroup, this._mapX(35.8), this._mapZ(36), this._mapX(42.0), this._mapZ(36), 1.85, wallThick, false, rmWallMat, wallCapMat, false, true);
            // White cold-air return vent grille at base of center wall pier
            this._addBox(rmGroup, this._mapX(38.9), 0.10, this._mapZ(36.42), 0.72, 0.22, 0.025, 0xf1f5f9, 0.45);
            continue;
          }

          this._addPolygonWallSegment(rmGroup, x1, z1, x2, z2, hWall, wallThick, hasDoorway, rmWallMat, wallCapMat, isOuterNorth, !isGarage);
        }
      } else {
        // Low cedar wood fence / patio border along North edge of Backyard
        this._addPolygonWallSegment(rmGroup, polyW[0][0], polyW[0][1], polyW[1][0], polyW[1][1], 0.42, 0.09, false, new THREE.MeshStandardMaterial({ color: 0x7c5434, roughness: 0.78 }), wallCapMat, false, false);
      }

      // 4. Build Detailed 3D Furniture & Architectural Props Inside This Room
      this._populateRoom3DFurniture(rmGroup, rm, localX, localZ, wMeters, dMeters);

      // 5. Build 3D Light Fixtures & Device Nodes inside this room
      const firstPrimaryLight = rm.devices.find((d) => (d.kind === 'light' || d.kind === 'fan_light') && d.primary) || rm.devices[0];
      rm.devices.forEach((dev) => {
        dev._isRoomMainOrb = Boolean(firstPrimaryLight && dev.id === firstPrimaryLight.id);
        const devWorldX =
          typeof dev.mapX === 'number'
            ? this._mapX(dev.mapX)
            : (minX + maxX) / 2 + (((dev.x || 50) - 50) / 100) * (wMeters * 0.78);
        const devWorldZ =
          typeof dev.mapY === 'number'
            ? this._mapZ(dev.mapY)
            : (minZ + maxZ) / 2 + (((dev.y || 50) - 50) / 100) * (dMeters * 0.78);
        const pinHeight = dev.kind === 'light' || dev.kind === 'fan_light' ? 1.85 : 1.3;

        const orbGeo = new THREE.SphereGeometry(0.11, 18, 14);
        const orbMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
        const orbMesh = new THREE.Mesh(orbGeo, orbMat);
        orbMesh.position.set(devWorldX, pinHeight * 0.62, devWorldZ);
        orbMesh.userData = { entityId: dev.id, isDeviceOrb: true };
        rmGroup.add(orbMesh);

        const linePts = [
          new THREE.Vector3(devWorldX, 0.14, devWorldZ),
          new THREE.Vector3(devWorldX, pinHeight, devWorldZ),
        ];
        const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
        const lineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.38 });
        const leaderLine = new THREE.Line(lineGeo, lineMat);
        rmGroup.add(leaderLine);

        this._device3DNodes[dev.id] = {
          dev,
          orbMesh,
          orbMat,
          leaderLine,
          lineMat,
          worldPos: toWorldPos(devWorldX, pinHeight, devWorldZ),
        };
      });

      this._roomMeshes[rm.id] = {
        room: rm,
        floorMesh,
        floorMat,
        rmWallMat,
        glowMesh,
        glowMat,
        borderLine,
        borderMat,
        group: rmGroup,
        worldCenter: toWorldPos(localX, 0.22, localZ),
        localCenter: { x: localX, z: localZ, w: wMeters, d: dMeters, offsetX, offsetY, offsetZ, rotY, scaleX, scaleZ },
      };
    });
  }

  // Extrude a single cutaway wall segment between (x1,z1) and (x2,z2) with top cap, mitered corner beads, optional doorway gap, and baseboard
  _addPolygonWallSegment(group, x1, z1, x2, z2, height, thickness, hasDoorway, wallMat, capMat, addSconce = false, addBaseboard = true) {
    const THREE = window.THREE;
    const dx = x2 - x1;
    const dz = z2 - z1;
    const length = Math.hypot(dx, dz);
    if (length < 0.2) return;
    const angle = -Math.atan2(dz, dx);

    if (!this._baseboardMat) {
      this._baseboardMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.45, metalness: 0.04 });
    }

    const placeSeg = (t0, t1) => {
      const segLen = (t1 - t0) * length;
      if (segLen < 0.16) return;
      const tm = (t0 + t1) / 2;
      const mx = x1 + dx * tm;
      const mz = z1 + dz * tm;

      const wMesh = new THREE.Mesh(new THREE.BoxGeometry(segLen, height, thickness), wallMat);
      wMesh.position.set(mx, height / 2, mz);
      wMesh.rotation.y = angle;
      wMesh.castShadow = height >= 0.4;
      wMesh.receiveShadow = true;
      group.add(wMesh);

      const capGeo = window.Hub3DPrimitives?.createRoundedBoxGeo
        ? window.Hub3DPrimitives.createRoundedBoxGeo(segLen + 0.025, 0.06, thickness + 0.03, 0.022, 0.015, 2)
        : new THREE.BoxGeometry(segLen + 0.015, 0.055, thickness + 0.025);
      const cMesh = new THREE.Mesh(capGeo, capMat);
      cMesh.position.set(mx, height + 0.026, mz);
      cMesh.rotation.y = angle;
      cMesh.castShadow = true;
      cMesh.receiveShadow = true;
      group.add(cMesh);

      // Subtle rounded corner beads at wall segment endpoints so corners miter cleanly without sharp gaps
      if (height >= 0.35) {
        const cornerR = thickness * 0.505;
        const cornerGeo = new THREE.CylinderGeometry(cornerR, cornerR, height, 10);
        const capCornerGeo = new THREE.CylinderGeometry(cornerR + 0.014, cornerR + 0.014, 0.058, 10);
        [t0, t1].forEach((tEnd) => {
          if (tEnd !== 0 && tEnd !== 1) return;
          const ex = x1 + dx * tEnd;
          const ez = z1 + dz * tEnd;
          const post = new THREE.Mesh(cornerGeo, wallMat);
          post.position.set(ex, height / 2, ez);
          post.receiveShadow = true;
          group.add(post);
          const capPost = new THREE.Mesh(capCornerGeo, capMat);
          capPost.position.set(ex, height + 0.026, ez);
          group.add(capPost);
        });
      }

      // Crisp white architectural baseboard trim along bottom of walls
      if (addBaseboard && height >= 0.45) {
        const bb = new THREE.Mesh(new THREE.BoxGeometry(segLen, 0.11, thickness + 0.028), this._baseboardMat);
        bb.position.set(mx, 0.135, mz);
        bb.rotation.y = angle;
        bb.receiveShadow = true;
        group.add(bb);
      }

      if (addSconce && segLen > 1.4 && height > 1.8) {
        const sc = new THREE.Mesh(
          new THREE.BoxGeometry(segLen * 0.56, 0.045, 0.04),
          new THREE.MeshBasicMaterial({ color: 0xfde68a })
        );
        sc.position.set(mx, height - 0.18, mz + 0.085);
        sc.rotation.y = angle;
        group.add(sc);
      }
    };

    if (!hasDoorway || length < 2.2) {
      placeSeg(0, 1);
      return;
    }

    const doorFrac = Math.min(0.42, 0.95 / length);
    placeSeg(0, 0.5 - doorFrac / 2);
    placeSeg(0.5 + doorFrac / 2, 1);
  }

  // ============================================================================
  // ARCHITECTURAL FIXTURES & REUSABLE 3D PRIMITIVES
  // ============================================================================

  // Build the 1F ascending staircase (delegating to smooth Hub3DPrimitives geometry when available)
  _buildDownstairsStaircaseUp(floorGroup) {
    if (window.Hub3DPrimitives?.addSmoothStaircaseUp) {
      window.Hub3DPrimitives.addSmoothStaircaseUp(
        floorGroup,
        (px) => this._mapX(px),
        (py) => this._mapZ(py),
        (g, x, z, w, h, rotY) => this._addWhitePanelDoor3D(g, x, z, w, h, rotY)
      );
      return;
    }
    // Fallback if primitives module is unavailable
    const xMin = this._mapX(30.5);
    const xMax = this._mapX(39.5);
    const zBot = this._mapZ(84); // Bottom step near Front Door (+6.12m)
    const zTop = this._mapZ(63); // High North end with Basement Door underneath (+2.34m)
    const cx = (xMin + xMax) / 2;
    const stairW = xMax - xMin;
    const totalRun = zBot - zTop;
    const steps = 11;
    const stepD = totalRun / steps;
    const maxH = 2.15;

    // North wall enclosing the high end under the stairs + White 6-Panel BASEMENT DOOR (Photo B left foreground!)
    this._addBox(floorGroup, cx, 0.04, zTop - 0.04, stairW + 0.14, 1.85, 0.12, 0xd9c2a3, 0.72);
    this._addWhitePanelDoor3D(floorGroup, cx, zTop - 0.12, 0.88, 1.55, 0);

    // Short West partition wall ONLY on the upper/North 42% of the staircase (leaving lower oak spindles & Front Door -> Family Room path 100% WIDE OPEN!)
    this._addBox(floorGroup, xMin - 0.06, 0.04, zTop + totalRun * 0.21, 0.12, 1.65, totalRun * 0.42, 0xd9c2a3, 0.72);
    this._addBox(floorGroup, xMin - 0.06, 0.08, zTop + totalRun * 0.21, 0.145, 0.11, totalRun * 0.42, 0xf8fafc, 0.45);

    // 11 Ascending Steps from South (zBot, h=0.2m) UP to North (zTop, h=2.15m)
    const THREE = window.THREE;
    const oakMat = new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.42, metalness: 0.05 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x92400e, roughness: 0.35, metalness: 0.06 });

    // Signature Double-Bullnose Rounded Oak Starter Step at bottom of stairs (exact match to Front Door photos!)
    this._addBox(floorGroup, cx, 0.02, zBot - stepD * 0.45, stairW + 0.16, 0.19, stepD * 1.05, 0xa16207, 0.45);
    [xMin - 0.06, xMax + 0.06].forEach((bx) => {
      const bullnose = new THREE.Mesh(new THREE.CylinderGeometry(stepD * 0.54, stepD * 0.54, 0.2, 16), oakMat);
      bullnose.position.set(bx, 0.12, zBot - stepD * 0.45);
      floorGroup.add(bullnose);
    });

    for (let i = 0; i < steps; i++) {
      const h = ((i + 1) / steps) * maxH;
      const sz = zBot - i * stepD - stepD / 2;
      this._addBox(floorGroup, cx, 0.02, sz, stairW, h - 0.04, stepD * 0.96, 0x9a5b25, 0.55);
      this._addBox(floorGroup, cx, h - 0.02, sz, stairW * 0.9, 0.06, stepD * 1.02, 0xd6c7b2, 0.88);
      // Open turned oak spindles & handrail along East (Living Room) edge (Photo 1!)
      this._addBox(floorGroup, xMax - 0.04, h + 0.04, sz, 0.036, 0.72, 0.036, 0xb45309, 0.42);
      this._addBox(floorGroup, xMax - 0.04, h + 0.74, sz, 0.085, 0.055, stepD * 1.15, 0x854d0e, 0.32);
      // Open turned oak spindles & handrail along West (Family Room) edge (lower 6 steps open like Front Door & Family Room photos!)
      if (i < 6) {
        this._addBox(floorGroup, xMin + 0.04, h + 0.04, sz, 0.036, 0.72, 0.036, 0xb45309, 0.42);
        this._addBox(floorGroup, xMin + 0.04, h + 0.74, sz, 0.085, 0.055, stepD * 1.15, 0x854d0e, 0.32);
      }
    }
    // Twin Turned Oak Newel Posts with Spiral Volute Handrail Caps at bottom bullnose (both sides — exact match to photos!)
    [xMin - 0.04, xMax + 0.04].forEach((nx) => {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.062, 0.96, 12), oakMat);
      post.position.set(nx, 0.62, zBot - stepD * 0.45);
      floorGroup.add(post);
      const volute = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.11, 0.065, 16), railMat);
      volute.position.set(nx, 1.12, zBot - stepD * 0.45);
      floorGroup.add(volute);
    });
  }

  _buildUpstairsStaircaseDown(floorGroup) {
    const THREE = window.THREE;
    // =========================================================================
    // EXACT 2F STAIRCASE GOING DOWN TO 1ST FLOOR (Roborock X:13..37, Y:25..31)
    // Located between Office (Y:4..24) and Playroom (Y:32..66)!
    // Red Cliff Line at X:37 (top landing meeting Upstairs Hallway).
    // Steps descend DEEP DOWNWARD below the 2nd floor (y = 0.0m -> y = -1.75m)
    // going East (X:37) -> West (X:13) so it is unmistakably a stairwell going DOWN!
    // =========================================================================
    const xTop = this._mapX(37);  // Top landing at Red Line (-2.47m)
    const xBot = this._mapX(13);  // Bottom of recessed flight (-7.03m)
    const zMin = this._mapZ(25);  // North edge along Office (-4.50m)
    const zMax = this._mapZ(31.5);// South edge along Playroom (-3.33m)
    const cz = (zMin + zMax) / 2;
    const stairW = zMax - zMin;   // ~1.17m
    const totalRun = xTop - xBot; // ~4.56m
    const steps = 10;
    const stepLen = totalRun / steps;

    // Dark recessed stairwell shaft enclosure BELOW the 2nd floor (y = -1.85m .. 0.08m)
    this._addBox(floorGroup, (xTop + xBot) / 2, -1.88, cz, totalRun + 0.2, 0.08, stairW + 0.2, 0x050811, 0.95);
    this._addBox(floorGroup, (xTop + xBot) / 2, -1.85, zMin - 0.06, totalRun + 0.2, 1.93, 0.12, 0x1e293b, 0.8);
    this._addBox(floorGroup, (xTop + xBot) / 2, -1.85, zMax + 0.06, totalRun + 0.2, 1.93, 0.12, 0x1e293b, 0.8);
    this._addBox(floorGroup, xBot - 0.06, -1.85, cz, 0.12, 1.93, stairW + 0.2, 0x1e293b, 0.8);

    // 10 Steps descending DOWNWARD from East (xTop, y = -0.06m) down to West (xBot, y = -1.72m)!
    for (let i = 0; i < steps; i++) {
      // i=0 is top step right next to Red Line (y = -0.16m); i=9 is deepest step at West (y = -1.72m)
      const stepY = -((i + 1) / steps) * 1.72;
      const sx = xTop - i * stepLen - stepLen / 2;
      // Dark riser backing + beige carpeted tread stepping DOWN into the well
      this._addBox(floorGroup, sx, stepY - 0.12, cz, stepLen * 0.94, 0.12, stairW * 0.94, 0x78350f, 0.7);
      this._addBox(floorGroup, sx, stepY, cz, stepLen * 0.94, 0.05, stairW * 0.94, 0xd6c7b2, 0.85);
    }

    // Low Oak Safety Guardrail around the open stairwell pit (stays flat at floor height, never slopes up!)
    this._addBox(floorGroup, (xTop + xBot) / 2, 0.08, zMax + 0.04, totalRun, 0.45, 0.06, 0x78350f, 0.45);
    this._addBox(floorGroup, (xTop + xBot) / 2, 0.08, zMin - 0.04, totalRun, 0.45, 0.06, 0x78350f, 0.45);

    // SIGNATURE ROBOROCK RED CLIFF LINE AT TOP EDGE OF STAIRS (X:37, Y:25..31.5)
    const redLineMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 0.08, stairW + 0.22),
      new THREE.MeshBasicMaterial({ color: 0xef4444 })
    );
    redLineMesh.position.set(xTop, 0.13, cz);
    floorGroup.add(redLineMesh);

    // Two Red Cliff Warning Posts (!) at the ends of the Red Line (matching Upstairs Roborock map!)
    [zMin - 0.06, zMax + 0.06].forEach((pz) => {
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.12, 0.12, 0.16, 14),
        new THREE.MeshBasicMaterial({ color: 0xdc2626 })
      );
      post.position.set(xTop, 0.16, pz);
      floorGroup.add(post);
    });
  }

  _addWhitePanelDoor3D(group, x, z, width = 0.78, height = 1.25, rotY = 0, hasKeypad = false) {
    const THREE = window.THREE;
    const doorGroup = new THREE.Group();
    doorGroup.position.set(x, 0.06, z);
    doorGroup.rotation.y = rotY;
    group.add(doorGroup);

    // Crisp white door casing / frame jambs
    this._addBox(doorGroup, -width / 2 - 0.03, 0, 0, 0.06, height + 0.06, 0.14, 0xf8fafc, 0.45);
    this._addBox(doorGroup, width / 2 + 0.03, 0, 0, 0.06, height + 0.06, 0.14, 0xf8fafc, 0.45);
    this._addBox(doorGroup, 0, height, 0, width + 0.12, 0.06, 0.14, 0xf8fafc, 0.45);

    // Door slab
    this._addBox(doorGroup, 0, 0, 0, width, height, 0.065, 0xf8fafc, 0.38);

    // 6-panel recessed decorative trim moldings (front & back)
    const pW = width * 0.34;
    const pH = height * 0.24;
    [-width * 0.21, width * 0.21].forEach((px) => {
      [height * 0.14, height * 0.44, height * 0.73].forEach((py) => {
        this._addBox(doorGroup, px, py, 0.035, pW, pH, 0.012, 0xe2e8f0, 0.5);
        this._addBox(doorGroup, px, py, -0.035, pW, pH, 0.012, 0xe2e8f0, 0.5);
      });
    });

    // Brass or Satin Nickel doorknob
    const knobGeo = new THREE.SphereGeometry(0.042, 8, 8);
    const knobMat = new THREE.MeshStandardMaterial({ color: hasKeypad ? 0xcbd5e1 : 0xd97706, roughness: 0.22, metalness: 0.88 });
    const knob1 = new THREE.Mesh(knobGeo, knobMat);
    knob1.position.set(width * 0.35, height * 0.46, 0.055);
    doorGroup.add(knob1);
    const knob2 = new THREE.Mesh(knobGeo, knobMat);
    knob2.position.set(width * 0.35, height * 0.46, -0.055);
    doorGroup.add(knob2);

    // Silver Smart Keypad Deadbolt (e.g. Dining Room -> Garage door in Photo 1!)
    if (hasKeypad) {
      this._addBox(doorGroup, width * 0.35, height * 0.54, 0.048, 0.07, 0.13, 0.03, 0x94a3b8, 0.25, 0.8);
      this._addBox(doorGroup, width * 0.35, height * 0.54, -0.048, 0.07, 0.13, 0.03, 0x94a3b8, 0.25, 0.8);
    }
  }

  _addBackyardGlassDoor3D(group, x, z, width = 0.96, height = 1.85, rotY = 0) {
    // Exact 9-pane glass-top white exterior door leading from Garage to Backyard (Photo 2!)
    const THREE = window.THREE;
    const g = new THREE.Group();
    g.position.set(x, 0.06, z);
    g.rotation.y = rotY;
    group.add(g);

    // White exterior frame
    this._addBox(g, -width / 2 - 0.04, 0, 0, 0.08, height + 0.08, 0.16, 0xf8fafc, 0.42);
    this._addBox(g, width / 2 + 0.04, 0, 0, 0.08, height + 0.08, 0.16, 0xf8fafc, 0.42);
    this._addBox(g, 0, height, 0, width + 0.16, 0.08, 0.16, 0xf8fafc, 0.42);

    // Solid white bottom half + side stiles + top rail
    const glassBot = height * 0.46;
    const glassH = height * 0.44;
    const glassW = width * 0.68;
    this._addBox(g, 0, 0, 0, width, glassBot, 0.075, 0xf8fafc, 0.4);
    this._addBox(g, 0, glassBot + glassH, 0, width, height - (glassBot + glassH), 0.075, 0xf8fafc, 0.4);
    this._addBox(g, -width / 2 + (width - glassW) / 4, glassBot, 0, (width - glassW) / 2, glassH, 0.075, 0xf8fafc, 0.4);
    this._addBox(g, width / 2 - (width - glassW) / 4, glassBot, 0, (width - glassW) / 2, glassH, 0.075, 0xf8fafc, 0.4);

    // Translucent 9-pane window glass + 3x3 white muntin bars
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.36, roughness: 0.1, metalness: 0.25 });
    const glassPane = new THREE.Mesh(new THREE.BoxGeometry(glassW, glassH, 0.02), glassMat);
    glassPane.position.set(0, glassBot + glassH / 2, 0);
    g.add(glassPane);

    [-glassW / 6, glassW / 6].forEach((gx) => {
      this._addBox(g, gx, glassBot, 0, 0.025, glassH, 0.04, 0xfef9c3, 0.4);
    });
    [glassBot + glassH / 3, glassBot + (2 * glassH) / 3].forEach((gy) => {
      this._addBox(g, 0, gy, 0, glassW, 0.025, 0.04, 0xfef9c3, 0.4);
    });

    // Chrome deadbolt & handle
    this._addBox(g, -width * 0.38, height * 0.42, 0.055, 0.055, 0.055, 0.04, 0xcbd5e1, 0.2, 0.85);
    this._addBox(g, -width * 0.38, height * 0.5, 0.055, 0.05, 0.05, 0.035, 0x94a3b8, 0.2, 0.85);
  }

  _addFrontGlassDoor3D(group, x, z, width = 0.98, height = 1.68, rotY = 0) {
    // Exact White Front Entry Door with Tall Decorative Leaded-Glass Insert + Black/Silver Smart Deadbolt (Front Door photos!)
    const THREE = window.THREE;
    const g = new THREE.Group();
    g.position.set(x, 0.06, z);
    g.rotation.y = rotY;
    group.add(g);

    // Crisp white exterior door casing
    this._addBox(g, -width / 2 - 0.04, 0, 0, 0.08, height + 0.08, 0.16, 0xf8fafc, 0.42);
    this._addBox(g, width / 2 + 0.04, 0, 0, 0.08, height + 0.08, 0.16, 0xf8fafc, 0.42);
    this._addBox(g, 0, height, 0, width + 0.16, 0.08, 0.16, 0xf8fafc, 0.42);

    // Solid bottom panel + side stiles + top rail
    const glassBot = height * 0.32;
    const glassH = height * 0.56;
    const glassW = width * 0.58;
    this._addBox(g, 0, 0, 0, width, glassBot, 0.075, 0xf8fafc, 0.38);
    this._addBox(g, 0, glassBot + glassH, 0, width, height - (glassBot + glassH), 0.075, 0xf8fafc, 0.38);
    this._addBox(g, -width / 2 + (width - glassW) / 4, glassBot, 0, (width - glassW) / 2, glassH, 0.075, 0xf8fafc, 0.38);
    this._addBox(g, width / 2 - (width - glassW) / 4, glassBot, 0, (width - glassW) / 2, glassH, 0.075, 0xf8fafc, 0.38);

    // Frosted beveled leaded-glass insert + decorative metallic diamond filigree
    const glassMat = new THREE.MeshStandardMaterial({ color: 0xe0f2fe, transparent: true, opacity: 0.48, roughness: 0.12, metalness: 0.3 });
    const pane = new THREE.Mesh(new THREE.BoxGeometry(glassW, glassH, 0.025), glassMat);
    pane.position.set(0, glassBot + glassH / 2, 0);
    g.add(pane);
    // Decorative leaded filigree border & center diamond accent
    this._addBox(g, 0, glassBot + 0.06, 0, glassW - 0.1, 0.02, 0.035, 0x94a3b8, 0.3, 0.75);
    this._addBox(g, 0, glassBot + glassH - 0.08, 0, glassW - 0.1, 0.02, 0.035, 0x94a3b8, 0.3, 0.75);
    this._addBox(g, 0, glassBot + 0.06, 0, 0.02, glassH - 0.12, 0.035, 0x94a3b8, 0.3, 0.75);
    const diamond = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 0.16, 0.036),
      new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.2, metalness: 0.85 })
    );
    diamond.position.set(0, glassBot + glassH * 0.52, 0);
    diamond.rotation.z = Math.PI / 4;
    g.add(diamond);

    // Black/Silver Smart Deadbolt Lock + Satin Nickel Knob (on East/left latch side looking out, matching photos!)
    this._addBox(g, width * 0.38, height * 0.48, -0.052, 0.075, 0.14, 0.038, 0x1e293b, 0.3, 0.7);
    this._addBox(g, width * 0.38, height * 0.48, 0.052, 0.075, 0.14, 0.038, 0x1e293b, 0.3, 0.7);
    const knobGeo = new THREE.SphereGeometry(0.044, 8, 8);
    const knobMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.22, metalness: 0.85 });
    const k1 = new THREE.Mesh(knobGeo, knobMat);
    k1.position.set(width * 0.38, height * 0.38, -0.058);
    g.add(k1);
    const k2 = new THREE.Mesh(knobGeo, knobMat);
    k2.position.set(width * 0.38, height * 0.38, 0.058);
    g.add(k2);
  }

  _addOverheadGarageDoor3D(group, x, z, width = 3.05, height = 1.05) {
    // White sectional overhead garage door with 4 rectangular top glass windows + ceiling rails & opener (Photo 3!)
    const THREE = window.THREE;
    const g = new THREE.Group();
    g.position.set(x, 0.08, z);
    group.add(g);

    // Lower cutaway sectional panels (kept at ~1.05m so rear Blue Tesla stays completely visible in 3D!)
    this._addBox(g, 0, 0, 0, width, 0.58, 0.09, 0xf1f5f9, 0.45);
    this._addBox(g, 0, 0.29, 0.05, width, 0.02, 0.015, 0x94a3b8, 0.5); // Panel seam
    // Top window section frame
    this._addBox(g, 0, 0.58, 0, width, 0.08, 0.09, 0xf1f5f9, 0.45);
    this._addBox(g, 0, 0.94, 0, width, 0.09, 0.09, 0xf1f5f9, 0.45);
    // 4 Glass Garage Door Windows across top (exact match to Photo 3!)
    const winGlassMat = new THREE.MeshStandardMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.45, roughness: 0.1, metalness: 0.3 });
    const winW = (width - 0.5) / 4;
    for (let i = 0; i < 4; i++) {
      const wx = -width / 2 + 0.1 + winW / 2 + i * (winW + 0.1);
      const pane = new THREE.Mesh(new THREE.BoxGeometry(winW, 0.28, 0.03), winGlassMat);
      pane.position.set(wx, 0.8, 0);
      g.add(pane);
      // Center muntin cross
      this._addBox(g, wx, 0.66, 0, 0.02, 0.28, 0.04, 0xf8fafc, 0.4);
      this._addBox(g, wx, 0.79, 0, winW, 0.02, 0.04, 0xf8fafc, 0.4);
    }
    // Overhead metal tracks + ceiling garage door opener motor extending North into garage
    this._addBox(g, -width / 2 + 0.12, 1.95, -1.6, 0.05, 0.05, 3.2, 0x64748b, 0.3, 0.8);
    this._addBox(g, width / 2 - 0.12, 1.95, -1.6, 0.05, 0.05, 3.2, 0x64748b, 0.3, 0.8);
    this._addBox(g, 0, 1.95, -1.7, 0.06, 0.05, 3.4, 0x475569, 0.35, 0.8);
    this._addBox(g, 0, 1.82, -2.9, 0.36, 0.22, 0.46, 0x334155, 0.35, 0.65); // Garage opener motor unit
  }

  _addWindow3D(group, x, y, z, width = 1.6, height = 1.0, rotY = 0) {
    const THREE = window.THREE;
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    group.add(g);

    // White frame perimeter
    this._addBox(g, 0, -height / 2, 0, width + 0.1, 0.07, 0.16, 0xf8fafc, 0.4);
    this._addBox(g, 0, height / 2, 0, width + 0.1, 0.07, 0.16, 0xf8fafc, 0.4);
    this._addBox(g, -width / 2, -height / 2, 0, 0.07, height, 0.16, 0xf8fafc, 0.4);
    this._addBox(g, width / 2, -height / 2, 0, 0.07, height, 0.16, 0xf8fafc, 0.4);

    // Translucent glass pane + white blinds lines
    const glassMat = new THREE.MeshStandardMaterial({ color: 0xbae6fd, transparent: true, opacity: 0.42, roughness: 0.08, metalness: 0.3 });
    const pane = new THREE.Mesh(new THREE.BoxGeometry(width - 0.06, height - 0.06, 0.03), glassMat);
    g.add(pane);
    this._addBox(g, 0, -height / 2, 0, 0.035, height, 0.06, 0xf8fafc, 0.4);
  }

  // Place a floor-anchored box (grounded at y, centered at y + h/2); delegates to rounded beveled geometry when Hub3DPrimitives is loaded
  _addBox(group, x, y, z, w, h, d, colorHex, roughness = 0.6, metalness = 0.1, mapTex = null) {
    if (window.Hub3DPrimitives?.addRoundedBox) {
      const minD = Math.min(w, h, d);
      const isFlatMap = Boolean(mapTex) && minD < 0.08;
      const radius = isFlatMap || minD < 0.05 ? 0 : Math.min(0.032, minD * 0.16);
      const bevel = radius > 0 ? Math.min(0.016, radius * 0.65) : 0;
      return window.Hub3DPrimitives.addRoundedBox(group, x, y, z, w, h, d, colorHex, {
        roughness,
        metalness,
        map: mapTex || null,
        radius,
        bevel,
        segments: 2,
        castShadow: h >= 0.08,
        receiveShadow: true,
      });
    }
    const THREE = window.THREE;
    const geo = new THREE.BoxGeometry(w, h, d);
    const mat = new THREE.MeshStandardMaterial({ color: colorHex, roughness, metalness, map: mapTex || null });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y + h / 2, z);
    group.add(mesh);
    return mesh;
  }

  _addPottedPlant(group, x, z, scale = 1.0) {
    if (window.Hub3DPrimitives?.addSmoothPottedPlant) {
      return window.Hub3DPrimitives.addSmoothPottedPlant(group, x, z, scale);
    }
    const THREE = window.THREE;
    const pot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22 * scale, 0.16 * scale, 0.38 * scale, 10),
      new THREE.MeshStandardMaterial({ color: 0x9a5b32, roughness: 0.8 })
    );
    pot.position.set(x, 0.19 * scale, z);
    group.add(pot);

    const trk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.05 * scale, 0.07 * scale, 0.65 * scale, 8),
      new THREE.MeshStandardMaterial({ color: 0x5c3a21, roughness: 0.9 })
    );
    trk.position.set(x, 0.55 * scale, z);
    group.add(trk);

    const leafMat = new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.65 });
    [
      [0, 0.95, 0, 0.34],
      [0.16, 0.82, 0.12, 0.24],
      [-0.16, 0.85, -0.1, 0.25],
      [0.08, 1.15, -0.08, 0.26],
    ].forEach(([dx, dy, dz, r]) => {
      const sp = new THREE.Mesh(new THREE.SphereGeometry(r * scale, 9, 9), leafMat);
      sp.position.set(x + dx * scale, dy * scale, z + dz * scale);
      group.add(sp);
    });
  }

  _addCeilingFan3D(group, x, y, z) {
    if (window.Hub3DPrimitives?.addSmoothCeilingFan) {
      return window.Hub3DPrimitives.addSmoothCeilingFan(group, x, y, z);
    }
    const THREE = window.THREE;
    const hub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.18, 0.12, 12),
      new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.65, roughness: 0.28 })
    );
    hub.position.set(x, y, z);
    group.add(hub);

    [
      [0.48, 0, 0.8, 0.14],
      [-0.48, 0, 0.8, 0.14],
      [0, 0.48, 0.14, 0.8],
      [0, -0.48, 0.14, 0.8],
    ].forEach(([dx, dz, bw, bd]) => {
      this._addBox(group, x + dx, y, z + dz, bw, 0.025, bd, 0x854d27, 0.45);
    });

    [
      [0.14, 0.14],
      [-0.14, 0.14],
      [0.14, -0.14],
      [-0.14, -0.14],
    ].forEach(([dx, dz]) => {
      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.075, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xfef08a })
      );
      bulb.position.set(x + dx, y - 0.1, z + dz);
      group.add(bulb);
    });
  }

  _addBed3D(group, x, z, w, d, blanketHex = 0x3b82f6, rotate90 = false) {
    if (window.Hub3DPrimitives?.addSmoothBed) {
      return window.Hub3DPrimitives.addSmoothBed(group, x, z, w, d, blanketHex, rotate90);
    }
    const bw = rotate90 ? d : w;
    const bd = rotate90 ? w : d;
    this._addBox(group, x, 0.08, z, bw, 0.26, bd, 0x4a3728, 0.65);
    this._addBox(group, x, 0.34, z, bw * 0.94, 0.24, bd * 0.94, 0xf8fafc, 0.82);
    const blZ = rotate90 ? z : z + bd * 0.14;
    const blX = rotate90 ? x + bw * 0.14 : x;
    this._addBox(group, blX, 0.36, blZ, rotate90 ? bw * 0.68 : bw * 0.96, 0.26, rotate90 ? bd * 0.96 : bd * 0.68, blanketHex, 0.78);
    const thX = rotate90 ? x + bw * 0.36 : x;
    const thZ = rotate90 ? z : z + bd * 0.36;
    this._addBox(group, thX, 0.44, thZ, rotate90 ? bw * 0.22 : bw * 0.97, 0.2, rotate90 ? bd * 0.97 : bd * 0.22, 0xe2e8f0, 0.85);
    const hbX = rotate90 ? x - bw / 2 + 0.08 : x;
    const hbZ = rotate90 ? z : z - bd / 2 + 0.08;
    this._addBox(group, hbX, 0.08, hbZ, rotate90 ? 0.14 : bw, 1.05, rotate90 ? bd : 0.14, 0x3f2e21, 0.55);
    if (!rotate90) {
      this._addBox(group, x - bw * 0.22, 0.58, z - bd * 0.32, bw * 0.36, 0.12, 0.38, 0xffffff, 0.82);
      if (w > 1.4) this._addBox(group, x + bw * 0.22, 0.58, z - bd * 0.32, bw * 0.36, 0.12, 0.38, 0xffffff, 0.82);
    } else {
      this._addBox(group, x - bw * 0.32, 0.58, z - bd * 0.22, 0.38, 0.12, bd * 0.36, 0xffffff, 0.82);
      this._addBox(group, x - bw * 0.32, 0.58, z + bd * 0.22, 0.38, 0.12, bd * 0.36, 0xffffff, 0.82);
    }
  }

  _addTesla3D(group, x, z, bodyHex, whiteInterior = true, scale = 1.0, isJuniper = false, sevenSeater = false) {
    if (window.Hub3DPrimitives?.addTeslaModelY) {
      return window.Hub3DPrimitives.addTeslaModelY(group, x, z, bodyHex, whiteInterior, scale, isJuniper, sevenSeater);
    }
    const THREE = window.THREE;
    const car = new THREE.Group();
    car.position.set(x, 0.08, z);
    car.scale.set(scale, scale, scale);
    group.add(car);
    this._addBox(car, 0, 0.22, 0, 1.84, 0.52, 4.2, bodyHex, 0.2, 0.7);
  }

  // ============================================================================
  // ROOM-BY-ROOM 3D FURNITURE & PROP BUILDER
  // ============================================================================

  // Populate room-specific architectural furniture, appliances, cabinetry, and parked vehicles inside rmGroup
  _populateRoom3DFurniture(group, rm, cx, cz, w, d) {
    const THREE = window.THREE;
    const tex = this._getTextures();
    const mx = (px) => this._mapX(px);
    const mz = (py) => this._mapZ(py);

    if (rm.id === 'backyard') {
      // Wooden cedar patio deck behind Dining Room (X:44..82, Y:1..9.5) + Stepping-stone walkway outside Garage Backyard Door (X:91.5, Y:2..13.5)
      this._addBox(group, mx(63), 0.082, mz(5.2), 7.2, 0.04, 1.55, 0x8c5c38, 0.72, 0.04, tex.wood);
      // Patio outdoor table & chairs
      this._addBox(group, mx(63), 0.48, mz(5.2), 1.45, 0.06, 0.85, 0x475569, 0.5);
      this._addBox(group, mx(63), 0.12, mz(5.2), 0.12, 0.36, 0.12, 0x334155, 0.5);
      // Stepping stones from Garage 9-pane Backyard Door onto backyard lawn
      [8.2, 5.2, 2.4].forEach((sy) => {
        this._addBox(group, mx(91.5), 0.085, mz(sy), 0.72, 0.03, 0.48, 0xcbd5e1, 0.85);
      });
      this._addPottedPlant(group, mx(81), mz(4.5), 1.0);
      this._addPottedPlant(group, mx(101), mz(5.5), 1.15);
    } else if (rm.id === 'living_room') {
      // =========================================================================
      // EXACT PHOTO 1 + DOWNSTAIRS ROBOROCK LIVING ROOM:
      // =========================================================================
      // 1. Exact Leaded-Glass Front Entry Door on South wall directly in front of the bottom bullnose of the staircase!
      this._addFrontGlassDoor3D(group, mx(37.5), mz(89.8), 0.98, 1.85, 0);
      this._addBox(group, mx(37.5), 0.085, mz(87.2), 1.05, 0.02, 0.65, 0x78350f, 0.9); // Welcome mat

      // 2. Tall Dark Walnut Cabinet / Bookcase on the RIGHT (East) side of the open Living Room -> Kitchen walkthrough doorway!
      this._addBox(group, mx(52.6), 0.08, mz(66.4), 1.02, 1.48, 0.44, 0x4a2f1e, 0.52);
      this._addBox(group, mx(52.6), 0.14, mz(67.65), 0.92, 0.72, 0.03, 0x3b2316, 0.56); // Lower cabinet doors
      this._addBox(group, mx(52.6), 0.96, mz(66.65), 0.92, 0.04, 0.38, 0x2f1c11, 0.6);  // Upper open shelf 1
      this._addBox(group, mx(52.6), 1.24, mz(66.65), 0.92, 0.04, 0.38, 0x2f1c11, 0.6);  // Upper open shelf 2

      // 3. Textured Red & Cream Oriental Area Rug + Smooth Pedestal Round Coffee Table (Photo 1!)
      const sx = mx(65);
      const sz = mz(77);
      this._addBox(group, sx, 0.086, sz, 2.95, 0.018, 2.05, 0xffffff, 0.9, 0.02, tex.rugOriental);
      if (window.Hub3DPrimitives?.addSmoothCoffeeTable) {
        window.Hub3DPrimitives.addSmoothCoffeeTable(group, sx - 0.1, sz);
      } else {
        const tblMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.54, 0.5, 0.36, 24),
          new THREE.MeshStandardMaterial({ color: 0x2b1d17, roughness: 0.45 })
        );
        tblMesh.position.set(sx - 0.1, 0.27, sz);
        group.add(tblMesh);
      }

      // 4. Twin Plush Charcoal-Grey Sofas with Domed Cushions & Rolled Armrests (Photo 1!)
      if (window.Hub3DPrimitives?.addPlushSofa) {
        window.Hub3DPrimitives.addPlushSofa(group, sx, mz(69), true, 2.75, 3);
        window.Hub3DPrimitives.addPlushSofa(group, sx, mz(85.2), false, 2.75, 3);
      } else {
        const drawPlushSofa = (sofaX, sofaZ, faceSouth) => {
          const backZ = faceSouth ? sofaZ - 0.34 : sofaZ + 0.34;
          this._addBox(group, sofaX, 0.08, sofaZ, 2.75, 0.24, 0.88, 0x27303f, 0.85);
          [-0.82, 0, 0.82].forEach((dx) => {
            this._addBox(group, sofaX + dx, 0.32, sofaZ + (faceSouth ? 0.06 : -0.06), 0.78, 0.18, 0.72, 0x3b4657, 0.82);
            this._addBox(group, sofaX + dx, 0.48, backZ, 0.78, 0.44, 0.26, 0x334155, 0.82);
          });
          this._addBox(group, sofaX - 1.28, 0.24, sofaZ, 0.22, 0.42, 0.88, 0x27303f, 0.85);
          this._addBox(group, sofaX + 1.28, 0.24, sofaZ, 0.22, 0.42, 0.88, 0x27303f, 0.85);
        };
        drawPlushSofa(sx, mz(69), true);
        drawPlushSofa(sx, mz(85.2), false);
      }

      // 5. Dark Wood Entryway Console Table on South wall near Front Door (Photo 1 right foreground!)
      this._addBox(group, mx(49), 0.08, mz(88), 1.15, 0.72, 0.42, 0x221a17, 0.48);

      // 6. Textured Stacked Grey Brick Fireplace + Mantel + Black Hearth Screen on East wall (Photo 1!)
      if (window.Hub3DPrimitives?.addRoundedBox) {
        window.Hub3DPrimitives.addRoundedBox(group, mx(83.6), 0.08, sz, 0.56, 1.35, 1.95, 0xcbd5e1, {
          roughness: 0.86,
          metalness: 0.04,
          map: tex.stone,
          bumpMap: tex.stoneBump || null,
          bumpScale: 0.025,
          radius: 0.03,
          bevel: 0.015,
        });
      } else {
        this._addBox(group, mx(83.6), 0.08, sz, 0.56, 1.35, 1.95, 0xcbd5e1, 0.88, 0.05, tex.stone);
      }
      this._addBox(group, mx(83.6), 1.43, sz, 0.66, 0.1, 2.1, 0x475569, 0.65);
      // Living Room Google Nest Audio speaker sitting on the Fireplace mantel!
      if (window.Hub3DPrimitives?.addRoundedBox) {
        window.Hub3DPrimitives.addRoundedBox(group, mx(83.2), 1.53, mz(73.5), 0.12, 0.25, 0.17, 0xe5e7eb, {
          roughness: 0.78,
          metalness: 0.04,
          radius: 0.055,
          bevel: 0.032,
          segments: 4,
        });
      } else {
        this._addBox(group, mx(83.2), 1.53, mz(73.5), 0.12, 0.25, 0.17, 0xe5e7eb, 0.78);
      }
      this._addBox(group, mx(82.0), 0.12, sz, 0.08, 0.82, 1.15, 0x0f172a, 0.4, 0.6);
      // Warm glowing ember accent inside fireplace hearth
      this._addBox(group, mx(82.2), 0.16, sz, 0.12, 0.18, 0.65, 0x7c2d12, 0.9);

      // 7. South Window (full-height on raised 2.15m South exterior wall!)
      this._addWindow3D(group, sx, 1.20, mz(89.8), 1.55, 1.15, 0);

      // 8. Ceiling Fan with 4 Lights overhead
      this._addCeilingFan3D(group, sx, 1.98, sz);
    } else if (rm.id === 'upstairs_hallway') {
      this._addWhitePanelDoor3D(group, mx(47), mz(29.5), 0.72, 1.78, Math.PI / 2); // 1st Left: Closet
      this._addWhitePanelDoor3D(group, mx(37), mz(37), 0.80, 1.78, Math.PI / 2);   // 1st Right: Playroom
      this._addWhitePanelDoor3D(group, mx(48.2), mz(36.2), 0.80, 1.78, 0.42);      // 2nd Left: Master Bedroom (ajar open!)

      // Wall-mounted silver Nest Thermostat on West wall (X:37, Y:59.5) right before the 45° Guest Bed wall chamfer (visible on right of hallway photo!)
      this._addBox(group, mx(37.40), 0.88, mz(59.5), 0.015, 0.14, 0.14, 0xf8fafc, 0.32); // White wall backplate
      const nestRing = new THREE.Mesh(
        new THREE.CylinderGeometry(0.052, 0.052, 0.038, 18),
        new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.22, metalness: 0.88 })
      );
      nestRing.rotation.z = Math.PI / 2;
      nestRing.position.set(mx(37.52), 0.95, mz(59.5));
      group.add(nestRing);
      const nestFace = new THREE.Mesh(
        new THREE.CylinderGeometry(0.042, 0.042, 0.008, 18),
        new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.12, metalness: 0.35 })
      );
      nestFace.rotation.z = Math.PI / 2;
      nestFace.position.set(mx(37.63), 0.95, mz(59.5));
      group.add(nestFace);
    } else if (rm.id === 'dining_room') {
      // =========================================================================
      // EXACT DINING ROOM FROM ALL 4 REAL PHOTOS:
      // 1. West Wall Built-In Golden-Oak Buffet / Coffee Bar & 4-Door Fluted-Glass China Hutch (X:42..46.6, Y:16.5..33.5):
      //    - Lower oak cabinets (door, 3-drawer center stack, door) + speckled light-granite counter & low backsplash
      //    - 4 upper fluted-glass oak display cabinets (staggered bridge silhouette: taller outer doors, higher center pair)
      //    - Stainless countertop toaster/convection oven + 'coffee' sign + black drip coffee maker + clear pitcher
      //    - 2 recessed ceiling downlights (Dining Counter Light)
      // 2. North Wall White 2-Panel Sliding Glass Patio Door with 4x4 Colonial Muntin Grids + Wood Handle + Wall Switch & Vent
      // 3. East Wall White 6-Panel Door w/ Silver Keypad Deadbolt to Garage (X:85, Y:31) + 3-Column White Gardyn Tower (X:81.5, Y:19.5)
      // 4. Dining Table w/ Draped Light Tablecloth, South Dark Espresso Bench, West Pair of Warm-Oak Slatted Chairs,
      //    North & East Dark Slatted Chairs, & Overhead Brushed-Nickel 5-Arm Frosted-Bell Chandelier
      // 5. White/Grey Humidifier at South Archway Stub (X:44.2, Y:35.8) + Downstairs Roborock Dock in NW Corner (X:45.2, Y:12.5)
      // =========================================================================
      const SX = 0.19; // world units per map X unit (_mapX scale = 19.0 / 100)
      const SZ = 0.18; // world units per map Y unit (_mapZ scale = 18.0 / 100)
      const oakHex = 0xc68b4e;
      const oakDark = 0x9b6530;
      const graniteHex = 0xe5dfd3;
      const espressoHex = 0x3b2314;

      // 1. Built-In Golden-Oak Buffet / Coffee Bar & Fluted-Glass Upper China Hutch along West Wall (X:42..46.6, Y:16.5..33.5)
      const bufX = mx(44.35);
      const bufZ = mz(25.0);
      const bufW = (46.6 - 42.1) * SX; // depth protruding East from West wall
      const bufL = (33.5 - 16.5) * SZ; // total North-South span along West wall

      // Lower golden-oak buffet base + toe-kick
      this._addBox(group, bufX - 0.04, 0.06, bufZ, bufW - 0.06, 0.08, bufL - 0.06, 0x5c3a21, 0.72);
      this._addBox(group, bufX, 0.14, bufZ, bufW, 0.72, bufL, oakHex, 0.56);
      // Speckled light-granite countertop + 4" granite backsplash along West wall
      this._addBox(group, bufX + 0.03, 0.86, bufZ, bufW + 0.08, 0.045, bufL + 0.08, graniteHex, 0.34);
      this._addBox(group, mx(42.22), 0.905, bufZ, 0.04, 0.1, bufL + 0.04, graniteHex, 0.36);

      // Detailed East-facing cabinet doors & center 3-drawer stack on the lower buffet
      const bufFrontX = bufX + bufW / 2 + 0.012;
      // South bay (Y:28..33.2): top drawer + lower raised-panel door
      this._addBox(group, bufFrontX, 0.71, mz(30.6), 0.022, 0.12, 5.0 * SZ, oakDark, 0.58);
      this._addBox(group, bufFrontX + 0.008, 0.73, mz(30.6), 0.012, 0.08, 4.4 * SZ, oakHex, 0.52);
      this._addBox(group, bufFrontX, 0.19, mz(30.6), 0.022, 0.48, 5.0 * SZ, oakDark, 0.58);
      this._addBox(group, bufFrontX + 0.008, 0.23, mz(30.6), 0.012, 0.40, 4.4 * SZ, oakHex, 0.52);
      // Center bay (Y:22..27.6): 3-drawer stack (top shallow + 2 deep drawers)
      [
        [0.71, 0.12],
        [0.45, 0.22],
        [0.19, 0.22],
      ].forEach(([dy, dh]) => {
        this._addBox(group, bufFrontX, dy, mz(24.8), 0.022, dh, 5.3 * SZ, oakDark, 0.58);
        this._addBox(group, bufFrontX + 0.008, dy + 0.02, mz(24.8), 0.012, dh - 0.04, 4.7 * SZ, oakHex, 0.52);
      });
      // North bay (Y:16.8..21.6): top drawer + lower raised-panel door
      this._addBox(group, bufFrontX, 0.71, mz(19.2), 0.022, 0.12, 4.6 * SZ, oakDark, 0.58);
      this._addBox(group, bufFrontX + 0.008, 0.73, mz(19.2), 0.012, 0.08, 4.0 * SZ, oakHex, 0.52);
      this._addBox(group, bufFrontX, 0.19, mz(19.2), 0.022, 0.48, 4.6 * SZ, oakDark, 0.58);
      this._addBox(group, bufFrontX + 0.008, 0.23, mz(19.2), 0.012, 0.40, 4.0 * SZ, oakHex, 0.52);

      // 4 Upper Fluted-Glass-Front Golden-Oak Display Cabinets (exact staggered bridge silhouette!)
      const upX = mx(43.3);
      const upD = 2.4 * SX;
      const upperCabs = [
        { y1: 29.3, y2: 33.4, bot: 1.24, top: 1.94 }, // Outer South (taller)
        { y1: 25.1, y2: 29.1, bot: 1.35, top: 1.94 }, // Inner South center (raised over toaster oven)
        { y1: 20.9, y2: 24.9, bot: 1.35, top: 1.94 }, // Inner North center (raised)
        { y1: 16.7, y2: 20.7, bot: 1.24, top: 1.94 }, // Outer North (taller)
      ];
      const flutedGlassMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        transparent: true,
        opacity: 0.58,
        roughness: 0.22,
        metalness: 0.25,
      });
      upperCabs.forEach((uc) => {
        const cz = mz((uc.y1 + uc.y2) / 2);
        const cl = (uc.y2 - uc.y1) * SZ;
        const ch = uc.top - uc.bot;
        // Cabinet carcase + dark interior shelf shadow
        this._addBox(group, upX, uc.bot, cz, upD, ch, cl, oakHex, 0.55);
        this._addBox(group, upX + upD / 2 - 0.02, uc.bot + 0.06, cz, 0.05, ch - 0.12, cl - 0.1, 0x1e1b18, 0.85);
        // Oak door frame (top, bottom, left, right rails)
        const fX = upX + upD / 2 + 0.01;
        this._addBox(group, fX, uc.top - 0.055, cz, 0.024, 0.055, cl, oakHex, 0.52);
        this._addBox(group, fX, uc.bot, cz, 0.024, 0.055, cl, oakHex, 0.52);
        this._addBox(group, fX, uc.bot, cz - cl / 2 + 0.028, 0.024, ch, 0.055, oakHex, 0.52);
        this._addBox(group, fX, uc.bot, cz + cl / 2 - 0.028, 0.024, ch, 0.055, oakHex, 0.52);
        // Translucent fluted glass pane + vertical ribbed glass lines
        const pane = new THREE.Mesh(new THREE.BoxGeometry(0.012, ch - 0.11, cl - 0.11), flutedGlassMat);
        pane.position.set(fX + 0.002, uc.bot + ch / 2, cz);
        group.add(pane);
        for (let ri = -2; ri <= 2; ri++) {
          this._addBox(group, fX + 0.01, uc.bot + 0.06, cz + ri * ((cl - 0.14) / 5.5), 0.006, ch - 0.12, 0.012, 0x94a3b8, 0.35, 0.25);
        }
      });

      // Countertop Appliances on Buffet (exact match to Photo 1!)
      // a) Stainless Steel Countertop Toaster / Convection Oven (center-South, Y:27.5)
      this._addBox(group, mx(43.8), 0.905, mz(27.5), 0.36, 0.24, 0.48, 0xd1d5db, 0.25, 0.72);
      this._addBox(group, mx(43.8) + 0.185, 0.94, mz(27.8), 0.015, 0.16, 0.32, 0x1e293b, 0.18, 0.4); // Oven glass window
      this._addBox(group, mx(43.8) + 0.20, 1.07, mz(27.8), 0.015, 0.02, 0.28, 0xf8fafc, 0.2, 0.85);  // Stainless handle
      // Small black 'coffee' decorative plaque on top/behind toaster oven
      this._addBox(group, mx(42.55), 1.15, mz(27.2), 0.04, 0.16, 0.22, 0x1e293b, 0.7);
      // b) Clear water pitcher (Y:22.4)
      const pitcher = new THREE.Mesh(
        new THREE.CylinderGeometry(0.075, 0.065, 0.21, 10),
        new THREE.MeshStandardMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.65, roughness: 0.2 })
      );
      pitcher.position.set(mx(44.2), 1.01, mz(22.4));
      group.add(pitcher);
      // c) Black Drip Coffee Maker with Glass Carafe (North end of buffet, Y:19.2)
      this._addBox(group, mx(43.6), 0.905, mz(19.2), 0.24, 0.32, 0.22, 0x111827, 0.38);
      this._addBox(group, mx(43.82), 0.92, mz(19.2), 0.12, 0.16, 0.14, 0x334155, 0.2, 0.4);

      // d) 2 Recessed Downlights directly above the buffet counter (Dining Counter Light)
      [21.0, 29.0].forEach((ly) => {
        const dl = new THREE.Mesh(
          new THREE.CylinderGeometry(0.11, 0.11, 0.025, 14),
          new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
        );
        dl.position.set(mx(45.8), 2.02, mz(ly));
        group.add(dl);
      });

      // 2. Interior Door to Garage (East wall X:85, Y:31, Photo 1!)
      this._addWhitePanelDoor3D(group, mx(85), mz(31), 0.92, 1.72, Math.PI / 2, true);

      // 3. North Wall White 2-Panel Sliding Glass Patio Door with 4x4 Colonial Muntin Grids (cutout X:55..71, centered at X:63 directly inside Patio Center Light!)
      const patX = mx(63.0);
      const patZ = mz(10.0);
      const patW = 16.0 * SX;
      const patH = 1.94;
      // Crisp white outer patio door casing, sill, top header & center meeting rail
      this._addBox(group, patX, 0.06, patZ, patW + 0.16, 0.07, 0.18, 0xf8fafc, 0.4);
      this._addBox(group, patX, 0.06 + patH, patZ, patW + 0.16, 0.15, 0.18, 0xf8fafc, 0.4);
      this._addBox(group, patX - patW / 2 - 0.04, 0.06, patZ, 0.08, patH, 0.18, 0xf8fafc, 0.4);
      this._addBox(group, patX + patW / 2 + 0.04, 0.06, patZ, 0.08, patH, 0.18, 0xf8fafc, 0.4);
      this._addBox(group, patX, 0.06, patZ, 0.08, patH, 0.14, 0xf8fafc, 0.4); // Center meeting rail
      // Translucent daylight patio glass
      const patioGlassMat = new THREE.MeshStandardMaterial({
        color: 0x7dd3fc,
        transparent: true,
        opacity: 0.34,
        roughness: 0.08,
        metalness: 0.2,
      });
      const patioPane = new THREE.Mesh(new THREE.BoxGeometry(patW - 0.08, patH - 0.1, 0.025), patioGlassMat);
      patioPane.position.set(patX, 0.06 + patH / 2, patZ);
      group.add(patioPane);
      // White colonial muntin grids (3 verticals per panel + 3 horizontals across both panels)
      [-0.375, -0.25, -0.125, 0.125, 0.25, 0.375].forEach((f) => {
        this._addBox(group, patX + patW * f, 0.12, patZ, 0.022, patH - 0.12, 0.045, 0xf8fafc, 0.45);
      });
      [0.25, 0.5, 0.75].forEach((f) => {
        this._addBox(group, patX, 0.06 + patH * f, patZ, patW - 0.06, 0.022, 0.045, 0xf8fafc, 0.45);
      });
      // Warm-wood sliding handle on left (West) panel
      this._addBox(group, patX - patW / 2 + 0.09, 0.88, patZ + 0.07, 0.03, 0.22, 0.04, 0xd97706, 0.5);
      // Exterior Backyard Center Light fixture mounted directly outside the sliding patio door!
      this._addBox(group, patX, 1.92, mz(9.55), 0.14, 0.18, 0.12, 0x1e293b, 0.4, 0.6);
      const extBulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.065, 10, 10),
        new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
      );
      extBulb.position.set(patX, 1.96, mz(9.45));
      group.add(extBulb);
      // White wall switch plate (West of patio door) & baseboard floor vent
      this._addBox(group, mx(52.5), 1.02, mz(10.22), 0.06, 0.11, 0.02, 0xf8fafc, 0.4);
      this._addBox(group, mx(49.5), 0.08, mz(10.75), 0.28, 0.02, 0.12, 0xe2e8f0, 0.5);

      // 4. Dining Table with Softly Rounded Draped Tablecloth, South Dark Bench & Tapered Slatted Chairs
      const tx = mx(63.0);
      const tz = mz(22.5);
      if (window.Hub3DPrimitives?.addContactShadow) {
        window.Hub3DPrimitives.addContactShadow(group, tx, 0.082, tz, 3.1, 2.05, 0.34);
      }
      if (window.Hub3DPrimitives?.addRoundedBox) {
        window.Hub3DPrimitives.addRoundedBox(group, tx, 0.64, tz, 2.38, 0.16, 1.28, 0xe8edf3, {
          roughness: 0.76,
          radius: 0.09,
          bevel: 0.045,
          segments: 4,
        });
      } else {
        this._addBox(group, tx, 0.64, tz, 2.35, 0.16, 1.25, 0xe2e8f0, 0.75);
      }
      this._addBox(group, tx - 0.85, 0.08, tz, 0.14, 0.58, 0.72, espressoHex, 0.58);
      this._addBox(group, tx + 0.85, 0.08, tz, 0.14, 0.58, 0.72, espressoHex, 0.58);

      // Helper for realistic smooth slatted-back dining chair
      const addSlattedChair = (cx, cz, rotY, woodCol) => {
        if (window.Hub3DPrimitives?.addSmoothDiningChair) {
          window.Hub3DPrimitives.addSmoothDiningChair(group, cx, cz, rotY, woodCol);
          return;
        }
        const cg = new THREE.Group();
        cg.position.set(cx, 0.06, cz);
        cg.rotation.y = rotY;
        group.add(cg);
        [[-0.18, -0.18], [0.18, -0.18], [-0.18, 0.18], [0.18, 0.18]].forEach(([lx, lz]) => {
          this._addBox(cg, lx, 0, lz, 0.045, 0.38, 0.045, woodCol, 0.62);
        });
        this._addBox(cg, 0, 0.36, 0, 0.43, 0.055, 0.43, woodCol, 0.58);
      };

      // South side: Dark espresso wooden bench (exact match to both photos!)
      this._addBox(group, tx, 0.42, tz + 0.78, 1.85, 0.07, 0.4, espressoHex, 0.62);
      this._addBox(group, tx - 0.75, 0.08, tz + 0.78, 0.1, 0.34, 0.36, 0x2a180d, 0.68);
      this._addBox(group, tx + 0.75, 0.08, tz + 0.78, 0.1, 0.34, 0.36, 0x2a180d, 0.68);
      // North side: 2 dark espresso slatted chairs facing South
      addSlattedChair(tx - 0.58, tz - 0.80, 0, espressoHex);
      addSlattedChair(tx + 0.58, tz - 0.80, 0, espressoHex);
      // West end (facing Buffet): 2 warm golden-oak slatted chairs side-by-side (Photo 1 & Photo 2!)
      addSlattedChair(tx - 1.42, tz - 0.28, Math.PI / 2, 0xb57b3d);
      addSlattedChair(tx - 1.42, tz + 0.28, Math.PI / 2, 0xb57b3d);
      // East end (facing Garage Door): dark espresso slatted chair
      addSlattedChair(tx + 1.42, tz, -Math.PI / 2, espressoHex);

      // 5. Overhead Brushed-Nickel 5-Arm Dining Chandelier with Frosted Bell Glass Shades (Photo 1 & 2!)
      const chY = 1.84;
      const nickelMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.28, metalness: 0.82 });
      const shadeMat = new THREE.MeshStandardMaterial({ color: 0xfef3c7, emissive: 0xfde68a, emissiveIntensity: 0.35, roughness: 0.45 });
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.42, 8), nickelMat);
      stem.position.set(tx, chY + 0.22, tz);
      group.add(stem);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.018, 8, 20), nickelMat);
      ring.rotation.x = Math.PI / 2;
      ring.position.set(tx, chY, tz);
      group.add(ring);
      for (let ai = 0; ai < 5; ai++) {
        const ang = (ai / 5) * Math.PI * 2;
        const ax = Math.cos(ang) * 0.34;
        const az = Math.sin(ang) * 0.34;
        const bell = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.045, 0.14, 10), shadeMat);
        bell.position.set(tx + ax, chY + 0.08, tz + az);
        group.add(bell);
      }

      // 6. Black-Framed 3-Column White Vertical Hydroponic Garden Tower (exact match to Photo 2!)
      const gx = mx(81.5);
      const gz = mz(19.5);
      this._addBox(group, gx, 0.08, gz, 0.45, 0.24, 0.88, 0xf1f5f9, 0.4); // Reservoir base
      this._addBox(group, gx, 0.32, gz - 0.42, 0.04, 1.38, 0.04, 0x111827, 0.4); // Left black upright
      this._addBox(group, gx, 0.32, gz + 0.42, 0.04, 1.38, 0.04, 0x111827, 0.4); // Right black upright
      this._addBox(group, gx, 1.68, gz, 0.04, 0.04, 0.88, 0x111827, 0.4);         // Top black bar
      [-0.22, 0, 0.22].forEach((dz) => {
        const col = new THREE.Mesh(
          new THREE.CylinderGeometry(0.065, 0.065, 1.3, 10),
          new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.35 })
        );
        col.position.set(gx, 0.98, gz + dz);
        group.add(col);
      });

      // 7. Downstairs Roborock Dock in NW corner of Dining Room (clear of buffet!)
      this._addBox(group, mx(45.2), 0.08, mz(12.2), 0.52, 0.52, 0.46, 0x1e293b, 0.4);
      if (window.Hub3DPrimitives?.addSmoothRoborock) {
        window.Hub3DPrimitives.addSmoothRoborock(group, mx(45.2), mz(14.8));
      } else {
        const vacMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.22, 0.22, 0.1, 20),
          new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
        );
        vacMesh.position.set(mx(45.2), 0.14, mz(14.8));
        group.add(vacMesh);
      }

      // 8. White/Grey Downstairs Humidifier tucked cleanly beside the East edge of the (X:42, Y:36) wall pier in front of the buffet!
      this._addBox(group, mx(43.3), 0.08, mz(35.6), 0.36, 0.36, 0.36, 0xe2e8f0, 0.32); // Lower white tank
      this._addBox(group, mx(43.3), 0.44, mz(35.6), 0.36, 0.28, 0.36, 0xf8fafc, 0.28); // Upper white housing
      this._addBox(group, mx(43.3), 0.46, mz(36.65), 0.26, 0.18, 0.015, 0x64748b, 0.45); // South-facing intake grille
      this._addBox(group, mx(43.3), 0.72, mz(35.6), 0.34, 0.05, 0.34, 0x1e293b, 0.35); // Black top exhaust ring
    } else if (rm.id === 'kitchen') {
      // =========================================================================
      // EXACT KITCHEN LAYOUT FROM FULL KITCHEN PHOTO + GARAGE-DOOR PHOTO:
      // 1. Freestanding Angled Boomerang / V-Shaped Island (X:51..73.5, Y:40.5..54):
      //    - Seamless extruded warm golden-oak base + overhanging speckled light-granite countertop!
      //    - East/North Wing: Built-in Stainless Steel Dishwasher on South/inner kitchen face
      //    - Angled Southwest Wing (~135° bend): Recessed Stainless Sink + Tall Chrome Goose-Neck Faucet + Small RO Drinking Tap
      //    - Open hardwood walkways around BOTH ends (East toward Garage Door, SW toward Tall Pantry/Family Room!)
      // 2. East Wall (X:85, Y:37..63 — Left side of kitchen photo):
      //    - North lower & upper oak cabinets + mosaic backsplash
      //    - Center Black & Stainless Gas Range/Oven + Stainless Over-Range Microwave + short oak cabinet above
      //    - South lower & upper oak cabinets + Kitchen Nest Hub on counter + 45° Diagonal Corner Upper Cabinet!
      // 3. South Wall (Y:64, X:49..84 — Back/Right wall of kitchen photo):
      //    - East-to-Center: Full run of oak lower cabinets + speckled granite + mosaic backsplash + 4 oak upper cabinets
      //    - West-of-Center: Stainless Steel Bottom-Freezer Refrigerator (with kids' artwork magnets + upper cabinet above)
      //    - Far West: Tall Floor-to-Ceiling Double-Door Warm Golden-Oak Pantry Cabinet!
      // 4. Center Flush-Mount Ceiling Dome Light!
      // =========================================================================
      const oakHex = 0xc68b4e;
      const oakDark = 0x9b6530;

      // 1. Seamless Extruded Boomerang / Angled V-Shaped Freestanding Island!
      const islandBasePts = [
        [60.6, 40.8], // Outer bend corner (NW)
        [73.2, 40.8], // Outer East end (NE)
        [73.2, 45.6], // Inner East end (SE)
        [62.8, 45.6], // Inner bend corner
        [55.3, 53.6], // Inner SW end (facing Fridge/Pantry)
        [51.4, 50.0], // Outer SW end (facing Family Room)
      ];
      const islandTopPts = [
        [60.1, 40.1],
        [73.8, 40.1],
        [73.8, 46.2],
        [63.2, 46.2],
        [55.6, 54.3],
        [50.7, 49.9],
      ];
      const makeExtrudedPoly = (ptsPct, yBase, height, mat, bevelCfg = null) => {
        const sh = new THREE.Shape();
        ptsPct.forEach(([px, py], idx) => {
          const wx = mx(px);
          const wz = mz(py);
          if (idx === 0) sh.moveTo(wx, -wz);
          else sh.lineTo(wx, -wz);
        });
        sh.closePath();
        const opts = bevelCfg
          ? { depth: height, bevelEnabled: true, ...bevelCfg }
          : { depth: height, bevelEnabled: false };
        const geo = new THREE.ExtrudeGeometry(sh, opts);
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, mat);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = yBase;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);
        return mesh;
      };
      if (window.Hub3DPrimitives?.addContactShadow) {
        window.Hub3DPrimitives.addContactShadow(group, mx(64.0), 0.082, mz(45.2), 3.4, 2.2, 0.3);
      }
      makeExtrudedPoly(
        islandBasePts,
        0.08,
        0.85,
        new THREE.MeshStandardMaterial({ color: oakHex, roughness: 0.48, metalness: 0.05 }),
        { bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2 }
      );
      makeExtrudedPoly(
        islandTopPts,
        0.94,
        0.052,
        new THREE.MeshStandardMaterial({ color: 0xf7f2ea, map: tex.granite, roughness: 0.24, metalness: 0.08 }),
        { bevelThickness: 0.016, bevelSize: 0.02, bevelSegments: 3 }
      );

      // Built-in Stainless Steel Dishwasher on South/inner face of the East wing (Photo 1!)
      this._addBox(group, mx(68.2), 0.1, mz(45.95), 0.94, 0.8, 0.1, 0x94a3b8, 0.22, 0.78);
      this._addBox(group, mx(68.2), 0.82, mz(46.02), 0.92, 0.06, 0.04, 0x334155, 0.3, 0.72);

      // Recessed Stainless Kitchen Sink + Smooth Curved Chrome Gooseneck Faucet & RO Filter Tap on the Angled SW Wing!
      const sinkGroup = new THREE.Group();
      sinkGroup.position.set(mx(57.2), 1.01, mz(47.4));
      sinkGroup.rotation.y = 0.76; // Aligned cleanly with the ~45° angled SW island wing
      group.add(sinkGroup);
      this._addBox(sinkGroup, 0, 0, 0, 0.86, 0.025, 0.56, 0x64748b, 0.2, 0.85);       // Stainless sink basin
      this._addBox(sinkGroup, 0, 0.02, 0, 0.76, 0.015, 0.46, 0x334155, 0.3, 0.7);      // Basin interior depth
      if (window.Hub3DPrimitives?.addCurvedFaucet) {
        window.Hub3DPrimitives.addCurvedFaucet(sinkGroup, 0.08, 0.02, -0.32, 1.0, false);
        window.Hub3DPrimitives.addCurvedFaucet(sinkGroup, -0.16, 0.02, -0.32, 0.95, true);
      } else {
        this._addBox(sinkGroup, 0.08, 0.02, -0.34, 0.045, 0.42, 0.045, 0xe2e8f0, 0.12, 0.92);
        this._addBox(sinkGroup, 0.08, 0.42, -0.22, 0.045, 0.045, 0.26, 0xe2e8f0, 0.12, 0.92);
        this._addBox(sinkGroup, 0.08, 0.31, -0.1, 0.04, 0.12, 0.04, 0xe2e8f0, 0.12, 0.92);
      }

      // 2. EAST KITCHEN WALL (X:85, Y:37..63 — Left side of kitchen photo!)
      // 2A. North lower & upper cabinets (Y:37..45.2)
      this._addBox(group, mx(82.6), 0.08, mz(41.2), 0.82, 0.86, 1.48, oakHex, 0.48);
      this._addBox(group, mx(82.4), 0.94, mz(41.2), 0.9, 0.065, 1.54, 0xf7f2ea, 0.28, 0.06, tex.granite);
      this._addBox(group, mx(84.45), 1.0, mz(41.2), 0.06, 0.46, 1.52, 0xffffff, 0.35, 0.25, tex.backsplash);
      this._addBox(group, mx(83.3), 1.46, mz(41.2), 0.52, 0.72, 1.48, oakHex, 0.48);
      [39.0, 43.2].forEach((cy) => {
        this._addBox(group, mx(80.4), 0.18, mz(cy), 0.04, 0.68, 0.62, oakDark, 0.52);
        this._addBox(group, mx(81.9), 1.52, mz(cy), 0.04, 0.58, 0.62, oakDark, 0.52);
      });

      // 2B. Center Black & Stainless Gas Range/Oven + Stainless Over-Range Microwave (Y:46..52)
      this._addBox(group, mx(82.4), 0.08, mz(49.0), 0.92, 0.94, 1.08, 0x1e293b, 0.35, 0.6);
      this._addBox(group, mx(82.4), 1.02, mz(49.0), 0.86, 0.04, 1.02, 0x090d16, 0.45, 0.3); // Black cooktop & grates
      this._addBox(group, mx(79.95), 0.18, mz(49.0), 0.04, 0.56, 0.82, 0x94a3b8, 0.22, 0.8); // Stainless oven door
      this._addBox(group, mx(79.88), 0.34, mz(49.0), 0.03, 0.34, 0.64, 0x0f172a, 0.12, 0.5); // Oven window
      this._addBox(group, mx(84.45), 1.0, mz(49.0), 0.06, 0.48, 1.12, 0xffffff, 0.35, 0.25, tex.backsplash);
      // Stainless Over-Range Microwave + Short Oak Cabinet above it
      this._addBox(group, mx(83.1), 1.46, mz(49.0), 0.56, 0.46, 1.06, 0x94a3b8, 0.22, 0.8);
      this._addBox(group, mx(81.6), 1.54, mz(49.0), 0.03, 0.3, 0.66, 0x0f172a, 0.15, 0.5); // Microwave window
      this._addBox(group, mx(83.3), 1.92, mz(49.0), 0.52, 0.36, 1.06, oakHex, 0.48);       // Short upper oak cabinet above microwave

      // 2C. South-of-Range East Cabinets + Kitchen Nest Hub on counter + 45° Diagonal SE Corner Upper Cabinet (Y:52.8..63)
      this._addBox(group, mx(82.6), 0.08, mz(57.8), 0.82, 0.86, 1.85, oakHex, 0.48);
      this._addBox(group, mx(82.4), 0.94, mz(57.8), 0.9, 0.065, 1.92, 0xf7f2ea, 0.28, 0.06, tex.granite);
      this._addBox(group, mx(84.45), 1.0, mz(57.8), 0.06, 0.46, 1.9, 0xffffff, 0.35, 0.25, tex.backsplash);
      this._addBox(group, mx(83.3), 1.46, mz(56.5), 0.52, 0.72, 1.4, oakHex, 0.48);
      // Kitchen Nest Hub Smart Display sitting on the East counter beside the stove (exact match to photo!)
      this._addBox(group, mx(82.4), 1.01, mz(55.4), 0.12, 0.18, 0.28, 0xf8fafc, 0.25);
      this._addBox(group, mx(82.05), 1.04, mz(55.4), 0.03, 0.13, 0.24, 0x38bdf8, 0.1);
      // Angled 45° Diagonal Corner Upper Cabinet in SE corner (X:82, Y:61.2)
      const cornerCab = new THREE.Mesh(
        new THREE.BoxGeometry(0.68, 0.76, 0.68),
        new THREE.MeshStandardMaterial({ color: oakHex, roughness: 0.48 })
      );
      cornerCab.position.set(mx(82.2), 1.84, mz(61.0));
      cornerCab.rotation.y = Math.PI / 4;
      group.add(cornerCab);

      // 3. SOUTH KITCHEN WALL (Y:64, X:49..83 — Back/Right wall of kitchen photo!)
      // 3A. East-to-Center Lower Cabinets + Granite Counter + Glass-Mosaic Backsplash + 4 Upper Oak Cabinets (X:64.8..80.8)
      this._addBox(group, mx(73.0), 0.08, mz(61.5), 3.15, 0.86, 0.82, oakHex, 0.48);
      this._addBox(group, mx(73.0), 0.94, mz(61.3), 3.22, 0.065, 0.9, 0xf7f2ea, 0.28, 0.06, tex.granite);
      this._addBox(group, mx(73.0), 1.0, mz(63.45), 3.2, 0.46, 0.06, 0xffffff, 0.35, 0.25, tex.backsplash);
      this._addBox(group, mx(73.0), 1.46, mz(62.2), 3.05, 0.72, 0.52, oakHex, 0.48);
      [67.0, 71.0, 75.0, 79.0].forEach((cxCab) => {
        this._addBox(group, mx(cxCab), 0.18, mz(59.1), 0.64, 0.68, 0.04, oakDark, 0.52);
        this._addBox(group, mx(cxCab), 1.52, mz(60.7), 0.64, 0.58, 0.04, oakDark, 0.52);
      });

      // 3B. Stainless Steel Bottom-Freezer Refrigerator + Upper Oak Cabinet above it (X:57.5..64.2, exact match to photo!)
      this._addBox(group, mx(60.8), 0.08, mz(60.9), 1.15, 1.72, 1.02, 0xcbd5e1, 0.22, 0.8);
      this._addBox(group, mx(60.8), 0.64, mz(58.0), 1.08, 0.04, 0.05, 0x475569, 0.25, 0.85); // Bottom freezer pull handle
      this._addBox(group, mx(63.2), 1.15, mz(58.0), 0.05, 0.55, 0.05, 0x475569, 0.25, 0.85); // Side fridge handle
      // Subtle colorful kids' artwork magnets on fridge door (fun realistic detail from photo!)
      this._addBox(group, mx(59.5), 1.12, mz(57.95), 0.24, 0.3, 0.02, 0xfef3c7, 0.8);
      this._addBox(group, mx(61.8), 1.32, mz(57.95), 0.22, 0.26, 0.02, 0xbae6fd, 0.8);
      this._addBox(group, mx(61.5), 0.92, mz(57.95), 0.2, 0.22, 0.02, 0xfb923c, 0.8);
      // Upper oak cabinet directly above refrigerator
      this._addBox(group, mx(60.8), 1.82, mz(61.4), 1.18, 0.42, 0.72, oakHex, 0.48);

      // 3C. Tall Floor-to-Ceiling Double-Door Warm Golden-Oak Pantry Cabinet (Far West X:50.5..56.5, right edge of photo!)
      this._addBox(group, mx(53.4), 0.08, mz(61.2), 1.18, 2.16, 0.86, oakHex, 0.48);
      [-0.28, 0.28].forEach((dx) => {
        this._addBox(group, mx(53.4) + dx, 0.18, mz(58.7), 0.5, 0.88, 0.04, oakDark, 0.52);
        this._addBox(group, mx(53.4) + dx, 1.16, mz(58.7), 0.5, 0.96, 0.04, oakDark, 0.52);
      });

      // 4. Center Flush-Mount Warm Ceiling Dome Light (top center of photo!)
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(0.24, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
      );
      dome.rotation.x = Math.PI;
      dome.position.set(mx(68), 2.08, mz(51));
      group.add(dome);
    } else if (rm.id === 'garage') {
      // =========================================================================
      // EXACT PHOTOS 2 & 3 ATTACHED TANDEM 2-CAR TESLA GARAGE (X:85..105, Y:14..90):
      // - North Wall (Y:14): White 9-Pane Glass Backyard Door (X:91.5) leading directly outside to Backyard!
      // - NW Corner (X:87.8, Y:20): White Garage Fridge + Red Fire Extinguisher + Black Tesla Mobile Case (Photo 2!)
      // - Front/North Tandem Spot (X:95.8, Y:36): Vehicle 1 (Quicksilver SUV, facing North)
      // - Rear/South Tandem Spot (X:95.8, Y:69): Vehicle 2 (Deep Blue SUV, facing North)
      // - South Wall (Y:90): White 4-Window Overhead Sectional Garage Door + Ceiling Opener & Steel Rails (Photo 3!)
      // - East Wall (X:104.5): Dark-Curtained Window (Photo 3!) + Tesla Powerwall 3!
      // =========================================================================
      // 1. White 9-Pane Glass Exterior Door leading to Backyard (flush North wall Y:10, Photo 2!)
      this._addBackyardGlassDoor3D(group, mx(91.5), mz(10.1), 0.98, 1.85, 0);

      // 2. White Garage Fridge + Red Fire Extinguisher + Black Tesla Case right next to Backyard Door (Photo 2 foreground!)
      this._addBox(group, mx(87.8), 0.08, mz(16.5), 0.82, 1.48, 0.82, 0xf8fafc, 0.32, 0.15);
      // Red Fire Extinguisher standing on top of fridge (Photo 2!)
      const ext = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.08, 0.44, 12),
        new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.25, metalness: 0.4 })
      );
      ext.position.set(mx(88.2), 1.78, mz(17.1));
      group.add(ext);
      // Black Tesla Mobile Connector zip case on top of fridge
      this._addBox(group, mx(87.3), 1.56, mz(15.8), 0.36, 0.08, 0.28, 0x111827, 0.55);

      // 3. TANDEM PARKING — Two Sculpted Parametric Tesla Model Ys parked nose-to-tail facing North!
      // Front/North Tandem Car: 5-Seat EV SUV
      this._addTesla3D(group, mx(96.2), mz(36.5), 0xc8d2de, true, 1.04, true, false);
      // Rear/South Tandem Car: 7-Seat EV SUV
      this._addTesla3D(group, mx(96.2), mz(69.5), 0x0c2461, true, 1.04, false, true);

      // 4. White Sectional 4-Window Overhead Garage Door on South Wall (Photo 3!)
      this._addOverheadGarageDoor3D(group, mx(95), mz(89.9), 2.95, 1.95);

      // 5. Overhead LED Shop Light Strip (Photo 3 ceiling!)
      const shopLight = new THREE.Mesh(
        new THREE.BoxGeometry(0.14, 0.05, 1.8),
        new THREE.MeshBasicMaterial({ color: 0xf8fafc })
      );
      shopLight.position.set(mx(95.5), 2.08, mz(53));
      group.add(shopLight);

      // 6. Dark-Curtained Garage Window on East Wall (Photo 3!)
      this._addBox(group, mx(104.3), 0.28, mz(58), 0.08, 0.65, 1.35, 0x4b3832, 0.85);

      // 7. Tesla Powerwall 3 mounted on Northeast Garage Wall
      this._addBox(group, mx(103.6), 0.32, mz(22), 0.2, 1.15, 0.72, 0xf8fafc, 0.25, 0.45);
      this._addBox(group, mx(103.42), 0.42, mz(22), 0.04, 0.92, 0.06, 0x10b981, 0.1);
    } else if (rm.id === 'family_room') {
      // =========================================================================
      // EXACT PHOTO A & PHOTO B FAMILY ROOM:
      // =========================================================================
      // 1. North Wall TV + Soundbar + Black Media Console + Black Bookcase (Photo A!)
      this._addBox(group, mx(19), 0.08, mz(38.2), 2.55, 0.58, 0.48, 0x111827, 0.45);
      this._addBox(group, mx(19), 0.66, mz(38.2), 2.6, 0.04, 0.52, 0xb47b44, 0.5);
      this._addBox(group, mx(19), 0.98, mz(37.2), 1.98, 1.1, 0.08, 0x030712, 0.12, 0.55);
      this._addBox(group, mx(19), 0.82, mz(37.4), 1.2, 0.09, 0.1, 0x1f2937, 0.35);
      this._addBox(group, mx(26.8), 0.08, mz(38.2), 0.72, 1.48, 0.44, 0x111827, 0.48);

      // 2. Textured Grey/Black Medallion Rectangular Area Rug (Photo B center!)
      this._addBox(group, mx(22.5), 0.086, mz(72), 2.15, 0.018, 2.95, 0xffffff, 0.9, 0.02, tex.rugFamily);

      // 3. Plush Dark Charcoal-Grey Reclining L-Shaped Sectional Sofa with Cup-Holder Console & Pillows (Photo B!)
      if (window.Hub3DPrimitives?.addPlushSectional) {
        window.Hub3DPrimitives.addPlushSectional(group, mx, mz);
      } else {
        this._addBox(group, mx(14.5), 0.08, mz(68), 1.12, 0.28, 5.5, 0x374151, 0.85);
        this._addBox(group, mx(19.6), 0.08, mz(85.4), 2.65, 0.28, 1.1, 0x374151, 0.85);
      }

      // 4. West Tall Window (straight ahead in Front Door photo!) & Full-Height South Triple Window on raised 2.15m South exterior wall!
      this._addWindow3D(group, mx(10.2), 1.25, mz(77), 1.05, 1.25, Math.PI / 2);
      this._addWindow3D(group, mx(20.5), 1.20, mz(89.8), 2.15, 1.15, 0);

      // 5. Overhead Family Room Ceiling Fan + Entryway Flush-Mount Dome Light (visible in Front Door photo!)
      this._addCeilingFan3D(group, mx(22), 1.98, mz(58));
      const entryDome = new THREE.Mesh(
        new THREE.SphereGeometry(0.22, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
      );
      entryDome.rotation.x = Math.PI;
      entryDome.position.set(mx(25.5), 2.04, mz(80));
      group.add(entryDome);
    } else if (rm.id === 'laundry_room') {
      // EXACT LAUNDRY ROOM LAYOUT FROM ALL 3 PHOTOS:
      // - Mauve-lavender walls (0xa27e9c) + crisp white lower wainscoting on East/NE sink-washer wall
      // - North Wall (Y:10): Closed White 9-Pane Glass Backyard Door (X:15.8..22.2) + Backyard Left exterior sconce outside!
      // - East Wall (X:28, N->S): White Utility Sink -> Dark Graphite Samsung Washer -> Silver LG Dryer + White Shelf above + Open 6-Panel Door to 1F Hallway
      // - South Wall (Y:36): Mauve liner + Upper White Shelf (Kleenex & TP packs) + Chrome Hanging Clothes Rod
      // - West Wall (X:10): White Base Folding Cabinet (beige top, snowman blanket, pink tray, orange bucket) + NW White Trash Bin & Stacked Laundry Baskets

      // 0. Mauve interior South-wall liner & White Half-Wall Wainscoting along East & NE walls (Photos 1-3)
      this._addBox(group, mx(19), 0.08, mz(35.65), 2.86, 1.74, 0.04, 0xa27e9c, 0.78);
      this._addBox(group, mx(27.55), 0.08, mz(19.6), 0.04, 0.96, 2.28, 0xf5f5f4, 0.45);
      this._addBox(group, mx(27.52), 1.04, mz(19.6), 0.06, 0.04, 2.28, 0xffffff, 0.35);
      this._addBox(group, mx(25.0), 0.08, mz(10.32), 0.88, 0.96, 0.04, 0xf5f5f4, 0.45);

      // 1. NORTH WALL: Closed White Exterior Backyard Door with 3x3 9-Pane Frosted Glass Window (Photo 3!)
      const bDoorX = mx(19.0);
      const bDoorZ = mz(10.05);
      // White door casing/trim & header
      this._addBox(group, mx(15.85), 0.08, bDoorZ, 0.09, 2.02, 0.16, 0xf8fafc, 0.32);
      this._addBox(group, mx(22.15), 0.08, bDoorZ, 0.09, 2.02, 0.16, 0xf8fafc, 0.32);
      this._addBox(group, bDoorX, 2.04, bDoorZ, 1.12, 0.11, 0.16, 0xf8fafc, 0.32);
      // Solid white closed door leaf
      this._addBox(group, bDoorX, 0.09, bDoorZ, 0.96, 1.94, 0.06, 0xf8fafc, 0.38);
      // Lower 2 recessed/raised door panels
      this._addBox(group, bDoorX - 0.21, 0.22, bDoorZ + 0.035, 0.34, 0.56, 0.015, 0xe2e8f0, 0.48);
      this._addBox(group, bDoorX + 0.21, 0.22, bDoorZ + 0.035, 0.34, 0.56, 0.015, 0xe2e8f0, 0.48);
      // Upper 9-pane frosted glass window + 3x3 cream/wood colonial grid mullions
      const glassMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.25, metalness: 0.15, transparent: true, opacity: 0.72 });
      const bGlass = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.96, 0.075), glassMat);
      bGlass.position.set(bDoorX, 1.44, bDoorZ);
      group.add(bGlass);
      // Mullion frame & 3x3 bars
      [-0.31, -0.105, 0.105, 0.31].forEach((ox) => {
        this._addBox(group, bDoorX + ox, 0.96, bDoorZ, 0.025, 0.96, 0.082, 0xe7dec8, 0.5);
      });
      [0.96, 1.28, 1.60, 1.91].forEach((gy) => {
        this._addBox(group, bDoorX, gy, bDoorZ, 0.64, 0.025, 0.082, 0xe7dec8, 0.5);
      });
      // Silver doorknob & deadbolt on West (left) edge of closed Backyard Door
      this._addBox(group, bDoorX - 0.39, 0.92, bDoorZ + 0.045, 0.055, 0.055, 0.05, 0xcbd5e1, 0.2, 0.8);
      this._addBox(group, bDoorX - 0.39, 1.03, bDoorZ + 0.042, 0.045, 0.045, 0.035, 0x94a3b8, 0.25, 0.8);
      // Exterior Backyard Left Wall Sconce right outside the Laundry Backyard Door!
      this._addBox(group, mx(15.2), 1.48, mz(9.72), 0.14, 0.24, 0.08, 0x1e293b, 0.35, 0.5);
      const extLantern = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.05, 0.16, 10), new THREE.MeshBasicMaterial({ color: 0xfef3c7 }));
      extLantern.position.set(mx(15.2), 1.52, mz(9.55));
      group.add(extLantern);

      // 2. EAST WALL (North -> South): White Utility Sink -> Dark Samsung Washer -> Silver LG Dryer + Upper Shelf (Photo 2!)
      // 2a. White Freestanding Utility Sink / Laundry Tub (NE corner, Y:13.2)
      this._addBox(group, mx(25.7), 0.56, mz(13.2), 0.58, 0.36, 0.62, 0xf8fafc, 0.32);
      this._addBox(group, mx(25.7), 0.72, mz(13.2), 0.46, 0.22, 0.50, 0xe2e8f0, 0.42); // recessed tub interior
      // 4 white utility sink legs + lower shelf
      [[-0.24, -0.26], [0.24, -0.26], [-0.24, 0.26], [0.24, 0.26]].forEach(([lx, lz]) => {
        this._addBox(group, mx(25.7) + lx, 0.08, mz(13.2) + lz, 0.05, 0.50, 0.05, 0xf1f5f9, 0.45);
      });
      this._addBox(group, mx(25.7), 0.22, mz(13.2), 0.50, 0.03, 0.52, 0xe2e8f0, 0.5);
      // Chrome utility faucet
      this._addBox(group, mx(26.75), 0.92, mz(13.2), 0.08, 0.05, 0.22, 0xcbd5e1, 0.18, 0.85);
      this._addBox(group, mx(26.25), 1.00, mz(13.2), 0.18, 0.035, 0.035, 0xe2e8f0, 0.15, 0.88);

      // 2b. Dark Graphite Samsung Front-Load Washer (Y:19.4, facing West!)
      this._addBox(group, mx(25.3), 0.08, mz(19.4), 0.78, 0.94, 0.74, 0x374151, 0.28, 0.45);
      // Angled dark control panel + chrome dial on West face
      this._addBox(group, mx(23.1), 0.86, mz(19.4), 0.06, 0.16, 0.72, 0x1f2937, 0.22, 0.55);
      const wDial = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 0.04, 14), new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.85, roughness: 0.2 }));
      wDial.rotation.z = Math.PI / 2;
      wDial.position.set(mx(22.9), 0.93, mz(19.4));
      group.add(wDial);
      // Circular dark tinted glass drum door with metallic ring
      const wDrum = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.06, 20), new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.15, metalness: 0.65 }));
      wDrum.rotation.z = Math.PI / 2;
      wDrum.position.set(mx(22.95), 0.50, mz(19.4));
      group.add(wDrum);
      // Detergent bottles on top of Samsung Washer (white jug, blue Downy, white/orange Tide Pods tub)
      this._addBox(group, mx(25.0), 1.02, mz(17.9), 0.14, 0.22, 0.12, 0xf8fafc, 0.35);
      this._addBox(group, mx(24.7), 1.02, mz(19.3), 0.09, 0.21, 0.09, 0x38bdf8, 0.32);
      this._addBox(group, mx(24.7), 1.02, mz(20.6), 0.16, 0.16, 0.16, 0xfef3c7, 0.35);

      // 2c. Silver/Titanium LG Sensor Dry Front-Load Dryer (Y:25.6, facing West!)
      this._addBox(group, mx(25.3), 0.08, mz(25.6), 0.78, 0.94, 0.74, 0x94a3b8, 0.26, 0.58);
      this._addBox(group, mx(23.1), 0.86, mz(25.6), 0.06, 0.16, 0.72, 0x64748b, 0.24, 0.62);
      const dDial = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.04, 14), new THREE.MeshStandardMaterial({ color: 0xf1f5f9, metalness: 0.85, roughness: 0.2 }));
      dDial.rotation.z = Math.PI / 2;
      dDial.position.set(mx(22.9), 0.93, mz(25.6));
      group.add(dDial);
      // Rounded-square LG tinted glass dryer door
      this._addBox(group, mx(22.95), 0.26, mz(25.6), 0.06, 0.50, 0.50, 0x1e293b, 0.18, 0.55);

      // 2d. Upper White Bracketed Shelf above Washer & Dryer (Photo 2!)
      this._addBox(group, mx(26.6), 1.46, mz(22.4), 0.34, 0.04, 1.62, 0xf8fafc, 0.35);
      [17.8, 20.8, 24.0, 27.0].forEach((by) => {
        this._addBox(group, mx(27.25), 1.24, mz(by), 0.04, 0.22, 0.04, 0xe2e8f0, 0.45);
      });
      // Blue laundry jug & folded red plaid blanket on upper shelf
      this._addBox(group, mx(26.5), 1.50, mz(18.5), 0.14, 0.24, 0.14, 0x2563eb, 0.35);
      this._addBox(group, mx(26.4), 1.50, mz(22.4), 0.28, 0.20, 0.56, 0x991b1b, 0.85);

      // 3. OPEN WHITE 6-PANEL INTERIOR DOOR TO 1F HALLWAY (East Wall SE corner, swung inward toward South wall, Photo 1!)
      this._addBox(group, mx(27.95), 0.08, mz(29.05), 0.15, 1.94, 0.08, 0xf8fafc, 0.35);
      this._addBox(group, mx(27.95), 0.08, mz(34.95), 0.15, 1.94, 0.08, 0xf8fafc, 0.35);
      const openDoorGrp = new THREE.Group();
      openDoorGrp.position.set(mx(27.75), 0.09, mz(34.7));
      openDoorGrp.rotation.y = 0.22; // Swung wide open resting near South wall!
      const leafMesh = new THREE.Mesh(new THREE.BoxGeometry(0.84, 1.88, 0.055), new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.42 }));
      leafMesh.position.set(-0.42, 0.94, 0);
      openDoorGrp.add(leafMesh);
      // Brass doorknob
      const knobMesh = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 10), new THREE.MeshStandardMaterial({ color: 0xd4a346, metalness: 0.82, roughness: 0.25 }));
      knobMesh.position.set(-0.74, 0.90, -0.045);
      openDoorGrp.add(knobMesh);
      group.add(openDoorGrp);

      // 4. SOUTH WALL: White Upper Storage Shelf (Kleenex + TP) & Chrome Clothes Hanging Rod (Photo 1!)
      this._addBox(group, mx(17.2), 1.48, mz(34.4), 1.75, 0.04, 0.32, 0xf8fafc, 0.38);
      const rodMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 1.72, 10), new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.85, roughness: 0.2 }));
      rodMesh.rotation.z = Math.PI / 2;
      rodMesh.position.set(mx(17.2), 1.34, mz(34.25));
      group.add(rodMesh);
      // Hanging clothes & bags along the rod
      [
        [15.2, 0xe879f9, 0.62],
        [16.8, 0xd4a373, 0.50],
        [18.2, 0x6366f1, 0.48],
        [19.8, 0x1d4ed8, 0.46],
        [21.2, 0xbe123c, 0.58],
      ].forEach(([cx, col, h]) => {
        this._addBox(group, mx(cx), 1.32 - h, mz(34.2), 0.20, h, 0.16, col, 0.82);
      });
      // Blue Kleenex boxes & stacked white Toilet Paper rolls on South upper shelf (Photo 1 right side -> West end of South wall!)
      this._addBox(group, mx(14.8), 1.52, mz(34.35), 0.24, 0.28, 0.18, 0x2563eb, 0.45);
      this._addBox(group, mx(12.8), 1.52, mz(34.35), 0.46, 0.34, 0.24, 0xf8fafc, 0.65);

      // 5. WEST WALL: White Folding Base Cabinet + NW Corner White Trash Bin & Stacked Laundry Baskets (Photos 1 & 3!)
      // White Base Cabinet with speckled beige/cream laminate countertop (Y:22.5..33.0)
      this._addBox(group, mx(12.2), 0.08, mz(27.8), 0.62, 0.82, 1.38, 0xf8fafc, 0.38);
      this._addBox(group, mx(12.3), 0.90, mz(27.8), 0.66, 0.05, 1.42, 0xe7dcc8, 0.35);
      // Folded navy-blue snowman blanket, pink organizer tray & orange Home Depot bucket on top of cabinet!
      this._addBox(group, mx(12.2), 0.95, mz(29.8), 0.52, 0.30, 0.58, 0x1e3a8a, 0.88);
      this._addBox(group, mx(12.4), 0.95, mz(26.6), 0.28, 0.09, 0.34, 0xf472b6, 0.42);
      const hdBucket = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.13, 0.32, 14), new THREE.MeshStandardMaterial({ color: 0xea580c, roughness: 0.45 }));
      hdBucket.position.set(mx(12.2), 1.11, mz(24.4));
      group.add(hdBucket);
      // NW Corner: White flip-top trash bin & stacked white laundry baskets (Photo 3 left of Backyard Door!)
      this._addBox(group, mx(11.8), 0.08, mz(13.2), 0.36, 0.58, 0.42, 0xf1f5f9, 0.42);
      this._addBox(group, mx(12.3), 0.08, mz(17.6), 0.46, 0.44, 0.58, 0xe2e8f0, 0.48);
    } else if (rm.id === 'bedroom') {
      // =========================================================================
      // EXACT MASTER BEDROOM + PRIVATE OFFICE CORRIDOR + WALK-IN CLOSET (Photos 1, 3 & 7!)
      // =========================================================================
      const partWallMat = new THREE.MeshStandardMaterial({ color: 0xdfd3be, roughness: 0.72, metalness: 0.02 });
      const partCapMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.65, metalness: 0.1 });
      // 1. Interior Partition Walls: Master -> Office Corridor (Y:4..12.5) + Walk-In Closet (X:38..54, Y:12.5..25) + Bed Headboard Wall (X:54, Y:12.5..33)
      this._addPolygonWallSegment(group, mx(38), mz(12.5), mx(43.8), mz(12.5), 1.85, 0.13, false, partWallMat, partCapMat, false, true);
      this._addPolygonWallSegment(group, mx(49.4), mz(12.5), mx(54), mz(12.5), 1.85, 0.13, false, partWallMat, partCapMat, false, true);
      // Closed white 6-panel Walk-In Closet door on South wall of Office Corridor (Photo 1 left wall!) + light switch
      this._addWhitePanelDoor3D(group, mx(46.6), mz(12.5), 0.84, 1.78, 0, false);
      this._addBox(group, mx(50.8), 0.96, mz(12.1), 0.075, 0.125, 0.018, 0xf8fafc, 0.35);
      // Solid Headboard / Closet East Wall (X:54, Y:12.5..33) connecting flush to 1L Hallway Closet!
      this._addPolygonWallSegment(group, mx(54), mz(12.5), mx(54), mz(33), 1.85, 0.13, false, partWallMat, partCapMat, false, true);
      // Walk-In Closet interior matching photo (X:38..54, Y:12.5..25 — dual side shelves/rods, black suitcase, pink gift box, & center back floor mirror!)
      // West wall (right side looking in): white upper shelf, black rolling suitcase, folded clothes, hanging shirts/jackets, cardboard box & white laundry basket
      this._addBox(group, mx(39.4), 1.00, mz(18.8), 0.38, 0.04, 1.88, 0xf8fafc, 0.38);
      this._addBox(group, mx(39.5), 1.04, mz(21.2), 0.34, 0.22, 0.62, 0x111827, 0.55); // Black rolling suitcase
      this._addBox(group, mx(39.5), 1.04, mz(16.2), 0.30, 0.16, 0.42, 0x334155, 0.78); // Folded clothes + hat
      [14.5, 16.2, 17.9, 19.6, 21.3, 23.0].forEach((cy, idx) => {
        const cols = [0x1e293b, 0x991b1b, 0x3b82f6, 0x475569, 0x7c2d12, 0x1e3a8a];
        this._addBox(group, mx(39.6), 0.44, mz(cy), 0.32, 0.54, 0.24, cols[idx % cols.length], 0.84);
      });
      this._addBox(group, mx(39.8), 0.08, mz(15.2), 0.42, 0.32, 0.50, 0xf1f5f9, 0.48); // White laundry basket
      this._addBox(group, mx(39.8), 0.08, mz(21.5), 0.42, 0.34, 0.54, 0xb08968, 0.78); // Cardboard storage box
      // East wall (left side looking in): white upper shelf, pink star gift box, hanging dark/blue clothes, & storage totes below
      this._addBox(group, mx(52.6), 1.00, mz(18.8), 0.38, 0.04, 1.88, 0xf8fafc, 0.38);
      this._addBox(group, mx(52.5), 1.04, mz(16.2), 0.28, 0.26, 0.40, 0xf472b6, 0.65); // Pink star gift box
      [15.0, 17.0, 19.0, 21.0, 23.0].forEach((cy, idx) => {
        const cols = [0x1e293b, 0x1d4ed8, 0x334155, 0x0f172a, 0x475569];
        this._addBox(group, mx(52.4), 0.44, mz(cy), 0.32, 0.54, 0.26, cols[idx % cols.length], 0.84);
      });
      this._addBox(group, mx(52.0), 0.08, mz(21.8), 0.44, 0.30, 0.52, 0x1d4ed8, 0.55); // Blue storage tote
      this._addBox(group, mx(51.8), 0.08, mz(17.5), 0.40, 0.24, 0.48, 0x64748b, 0.55); // Grey bin
      // Back South wall (Y:24.4): tall full-length dark-framed leaning floor mirror
      this._addBox(group, mx(46.2), 0.08, mz(24.4), 0.52, 1.12, 0.05, 0x1e293b, 0.48);
      this._addBox(group, mx(46.2), 0.12, mz(24.22), 0.44, 1.04, 0.02, 0xbae6fd, 0.08, 0.88);

      // 2. Dark Espresso Sleigh King Bed against Headboard Wall (X:54, facing East toward TV — Photos 3 & 7!)
      this._addBed3D(group, mx(62.5), mz(22.5), 2.15, 2.35, 0xd8d1c5, true);
      // Dark espresso sleigh headboard & curved footboard accents
      this._addBox(group, mx(55.4), 0.08, mz(22.5), 0.11, 1.12, 2.18, 0x2f1b10, 0.52);
      this._addBox(group, mx(69.5), 0.08, mz(22.5), 0.10, 0.72, 2.18, 0x2f1b10, 0.52);
      // Warm wood nightstand on North side of bed with Master Nest Hub & small bedside fan (Photo 7!)
      this._addBox(group, mx(56.8), 0.08, mz(15.2), 0.48, 0.54, 0.50, 0x9b6530, 0.58);
      this._addBox(group, mx(57.1), 0.62, mz(15.4), 0.06, 0.14, 0.20, 0xf8fafc, 0.28); // Nest Hub
      const bedFan = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.10, 0.07, 14), new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45 }));
      bedFan.rotation.z = Math.PI / 2;
      bedFan.position.set(mx(56.9), 0.72, mz(14.5));
      group.add(bedFan);

      // 3. North Exterior Wall (Y:4, West -> East — Photo 7!): Side Table, White 2-Tier Master Humidifier, North Window, Box Fan/Ottoman, Espresso Dresser + Large Mirror
      this._addBox(group, mx(61.5), 0.08, mz(7.0), 0.48, 0.54, 0.46, 0xb07d4b, 0.58);
      // White 2-tier Master Humidifier beside side table (X:64.5, Y:7.0)
      this._addBox(group, mx(64.5), 0.08, mz(7.0), 0.34, 0.34, 0.34, 0xe2e8f0, 0.32);
      this._addBox(group, mx(64.5), 0.42, mz(7.0), 0.34, 0.26, 0.34, 0xf8fafc, 0.28);
      this._addBox(group, mx(64.5), 0.68, mz(7.0), 0.32, 0.04, 0.32, 0x1e293b, 0.35);
      // Single tall white North Exterior Window (X:71, Y:4.2) + dark ottoman & white box fan below
      this._addWindow3D(group, mx(71), 1.2, mz(4.2), 1.35, 1.15, 0);
      this._addBox(group, mx(72.5), 0.08, mz(7.2), 0.56, 0.38, 0.48, 0x1f2937, 0.75);
      this._addBox(group, mx(69.5), 0.08, mz(7.6), 0.46, 0.46, 0.12, 0xf8fafc, 0.45); // White square box fan
      // Wide Dark Espresso 6-Drawer Dresser + Tall Framed Mirror in NE corner (X:83, Y:7.2 — Photo 7!)
      this._addBox(group, mx(83), 0.08, mz(7.2), 1.75, 0.84, 0.54, 0x3b2314, 0.54);
      this._addBox(group, mx(83), 0.94, mz(4.6), 1.25, 1.05, 0.06, 0x2f1b10, 0.50); // Mirror frame
      this._addBox(group, mx(83), 1.00, mz(4.78), 1.12, 0.92, 0.03, 0xbae6fd, 0.08, 0.88); // Mirror glass

      // 4. East Exterior Wall (X:92, North -> South — Photos 3 & 7!): Golden-Oak TV Console + Vizio TV + Soundbar, Red Blanket Rack, East Window, Black Leather Recliner + Pedestal Fan
      this._addBox(group, mx(89.2), 0.08, mz(22.5), 0.52, 0.72, 1.28, 0xc68b4e, 0.56); // Warm oak 2-door console
      this._addBox(group, mx(89.6), 0.86, mz(22.5), 0.09, 0.92, 1.56, 0x030712, 0.14, 0.55); // Large Vizio TV
      this._addBox(group, mx(88.8), 0.80, mz(22.5), 0.10, 0.07, 1.12, 0x1e293b, 0.35); // Black soundbar
      // Rustic wooden blanket rack with draped red throw + small bench (Y:28.5..32)
      this._addBox(group, mx(89.6), 0.08, mz(28.5), 0.38, 0.68, 0.78, 0x5c3a21, 0.65);
      this._addBox(group, mx(89.4), 0.24, mz(28.5), 0.42, 0.46, 0.62, 0x991b1b, 0.85);
      // East Exterior Full-Height Window on raised 2.15m East exterior wall (X:91.8, Y:36.5)
      this._addWindow3D(group, mx(91.8), 1.20, mz(36.5), 1.35, 1.15, Math.PI / 2);
      // Plush Black Leather Recliner angled toward bed/TV + Black Pedestal Floor Fan (Photo 3!)
      const recGrp = new THREE.Group();
      recGrp.position.set(mx(83.5), 0.08, mz(36.5));
      recGrp.rotation.y = 0.65;
      this._addBox(recGrp, 0, 0, 0, 0.94, 0.42, 0.92, 0x111827, 0.42);
      this._addBox(recGrp, 0, 0.42, 0.32, 0.92, 0.62, 0.28, 0x1f2937, 0.40);
      this._addBox(recGrp, -0.42, 0.28, 0.04, 0.18, 0.32, 0.86, 0x111827, 0.42);
      this._addBox(recGrp, 0.42, 0.28, 0.04, 0.18, 0.32, 0.86, 0x111827, 0.42);
      group.add(recGrp);
      const pedPole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.78, 10), new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }));
      pedPole.position.set(mx(79.5), 0.47, mz(37.2));
      group.add(pedPole);
      const pedHead = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.20, 0.11, 16), new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.38 }));
      pedHead.rotation.z = Math.PI / 2;
      pedHead.position.set(mx(79.5), 0.86, mz(37.2));
      group.add(pedHead);

      // 5. South Wall (Y:45 — Photo 3 right foreground!): Grey Plush Dog Bed + Black Storage Ottoman
      this._addBox(group, mx(53.5), 0.08, mz(41.2), 1.05, 0.14, 0.82, 0x6b7280, 0.88);
      this._addBox(group, mx(61.5), 0.08, mz(42.2), 0.78, 0.40, 0.48, 0x111827, 0.48);

      // 6. Dark Bronze 5-Blade Ceiling Fan with 5 Frosted-Glass Shades (Photo 7!)
      this._addCeilingFan3D(group, mx(72), 1.98, mz(23));
    } else if (rm.id === 'office') {
      // =========================================================================
      // EXACT OFFICE FROM PHOTOS 1 & 2 (Cherry Hardwood Floor, Light Grey Walls,
      // Open Door from Master Corridor, Roborock Dock, Mini-Fridge + Nest Hub,
      // North Window, Walnut Rolling Gaming Desk w/ ROG Hyperion PC & Ultrawide!)
      // =========================================================================
      // 1. Open White 6-Panel Door swinging inward toward North wall at East doorway (X:38, Y:5.8..11.2 — Photo 2!)
      const offDoorGrp = new THREE.Group();
      offDoorGrp.position.set(mx(37.7), 0.09, mz(5.9));
      offDoorGrp.rotation.y = 0.22; // Swung inward beside Roborock!
      const offLeaf = new THREE.Mesh(new THREE.BoxGeometry(0.84, 1.78, 0.055), new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.42 }));
      offLeaf.position.set(-0.42, 0.89, 0);
      offDoorGrp.add(offLeaf);
      const offKnob = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 10), new THREE.MeshStandardMaterial({ color: 0xd4a346, metalness: 0.82, roughness: 0.25 }));
      offKnob.position.set(-0.74, 0.86, 0.045);
      offDoorGrp.add(offKnob);
      group.add(offDoorGrp);

      // 2. White Upstairs Roborock Auto-Empty Dock + Robot right beside open Office door (X:33.2, Y:6.4 — Photos 1 & 2!)
      this._addBox(group, mx(33.2), 0.08, mz(5.6), 0.40, 0.46, 0.36, 0xf8fafc, 0.32);
      if (window.Hub3DPrimitives?.addSmoothRoborock) {
        window.Hub3DPrimitives.addSmoothRoborock(group, mx(33.2), mz(7.4));
      } else {
        const vacMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.22, 0.22, 0.1, 20),
          new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
        );
        vacMesh.position.set(mx(33.2), 0.14, mz(7.4));
        group.add(vacMesh);
      }

      // 3. Stainless/Black Mini-Fridge beneath North Window w/ Office Nest Hub on top (X:28.5, Y:6.6 — Photo 2!)
      this._addBox(group, mx(28.5), 0.08, mz(6.6), 0.56, 0.84, 0.58, 0x1f2937, 0.32, 0.55);
      this._addBox(group, mx(28.5), 0.10, mz(8.25), 0.54, 0.80, 0.03, 0x64748b, 0.26, 0.72); // Stainless front door
      this._addBox(group, mx(28.2), 0.92, mz(6.8), 0.22, 0.14, 0.07, 0xf8fafc, 0.28); // Office Nest Hub display on top
      this._addWindow3D(group, mx(27.5), 1.2, mz(4.2), 1.25, 1.18, 0); // Tall North Window w/ white blinds

      // 4. Walnut Butcher-Block Rolling Gaming Desk along North Wall (X:11.5..24.5, Y:7.2 — Photo 2!)
      this._addBox(group, mx(18.0), 0.74, mz(7.2), 2.45, 0.06, 0.82, 0x6b4226, 0.48); // Walnut top
      [-1.12, 1.12].forEach((lx) => {
        this._addBox(group, mx(18.0) + lx, 0.08, mz(7.2), 0.08, 0.66, 0.72, 0x111827, 0.45, 0.5); // Black steel legs
      });
      // ASUS ROG Hyperion angular black full-tower PC w/ subtle cyan/magenta RGB strips on East end of desk (X:23.5)
      this._addBox(group, mx(23.2), 0.80, mz(7.2), 0.28, 0.66, 0.64, 0x0f172a, 0.28, 0.55);
      this._addBox(group, mx(23.2), 0.84, mz(8.98), 0.22, 0.03, 0.02, 0x22d3ee, 0.2); // Cyan RGB accent
      this._addBox(group, mx(23.2), 1.40, mz(8.98), 0.22, 0.03, 0.02, 0xe879f9, 0.2); // Magenta RGB accent
      // Ultrawide Curved Gaming Monitor (center of desk, X:17.2) + Framed Diploma on North wall above
      this._addBox(group, mx(17.2), 0.88, mz(6.2), 1.05, 0.42, 0.06, 0x020617, 0.16, 0.45);
      this._addBox(group, mx(17.2), 0.90, mz(6.38), 0.99, 0.36, 0.015, 0xe0f2fe, 0.25); // Glowing screen
      this._addBox(group, mx(17.2), 0.80, mz(6.2), 0.10, 0.18, 0.12, 0x1e293b, 0.4); // Monitor stand
      this._addBox(group, mx(18.5), 1.48, mz(4.42), 0.46, 0.36, 0.03, 0x1e293b, 0.5); // Framed diploma
      this._addBox(group, mx(18.5), 1.51, mz(4.52), 0.38, 0.28, 0.015, 0xf8fafc, 0.6);
      // Black Desk Fan on West end of desk (X:12.4 — switch.office_desk_fan!)
      const deskFan = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.09, 16), new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.42 }));
      deskFan.rotation.x = Math.PI / 2;
      deskFan.position.set(mx(12.4), 0.96, mz(7.0));
      group.add(deskFan);
      // Grey/White Ergonomic Mesh Office Chair in front of desk (X:17.2, Y:12.6)
      this._addBox(group, mx(17.2), 0.44, mz(12.6), 0.54, 0.08, 0.52, 0x334155, 0.72); // Seat
      this._addBox(group, mx(17.2), 0.52, mz(14.1), 0.48, 0.56, 0.07, 0x94a3b8, 0.65); // Mesh backrest
      this._addBox(group, mx(17.2), 1.10, mz(14.1), 0.28, 0.16, 0.06, 0x94a3b8, 0.65); // Headrest
      this._addBox(group, mx(17.2), 0.08, mz(12.6), 0.08, 0.36, 0.08, 0x1e293b, 0.45); // Pedestal
      // Raised dog bowl stand on East wall South of doorway (Photo 2 & South-half photo left edge!)
      this._addBox(group, mx(35.8), 0.08, mz(13.8), 0.44, 0.20, 0.26, 0x78716c, 0.68);

      // 5. SE Corner Dark Wood L-Shaped Desk + PC Tower + Monitor + Printer + Twin ASUS Routers + Black Leather Swivel Chair (South-half photo!)
      // East wing (X:35.2, Y:16.4..24.2) + South wing (X:24.8..37.2, Y:22.8)
      this._addBox(group, mx(35.2), 0.08, mz(20.3), 0.72, 0.72, 1.42, 0x2f1b10, 0.56);
      this._addBox(group, mx(30.8), 0.08, mz(22.8), 2.25, 0.72, 0.68, 0x2f1b10, 0.56);
      // Tall Silver/Black PC Tower & Monitor on East wing
      this._addBox(group, mx(35.6), 0.80, mz(17.5), 0.28, 0.62, 0.52, 0x475569, 0.35, 0.55);
      this._addBox(group, mx(36.0), 0.84, mz(20.4), 0.08, 0.42, 0.68, 0x0f172a, 0.18, 0.45);
      // White Printer in SE corner + Twin Multi-Antenna Black ASUS Routers on South wing
      this._addBox(group, mx(34.6), 0.80, mz(23.0), 0.44, 0.22, 0.36, 0xe2e8f0, 0.38);
      [27.2, 30.2].forEach((rx) => {
        this._addBox(group, mx(rx), 0.80, mz(23.0), 0.34, 0.08, 0.24, 0x111827, 0.35);
        [-0.12, 0, 0.12].forEach((ax) => {
          this._addBox(group, mx(rx) + ax, 0.88, mz(23.5), 0.02, 0.24, 0.02, 0x1e293b, 0.4);
        });
      });
      // Black Executive Leather Swivel Office Chair facing SE L-desk
      this._addBox(group, mx(31.2), 0.44, mz(19.6), 0.56, 0.10, 0.54, 0x111827, 0.45);
      this._addBox(group, mx(30.3), 0.54, mz(18.6), 0.52, 0.68, 0.10, 0x1f2937, 0.42);
      this._addBox(group, mx(31.2), 0.08, mz(19.6), 0.08, 0.36, 0.08, 0x1e293b, 0.45);

      // 6. South Wall (East -> West): Stainless Step-Can Trash Bin, Tall Golden-Oak 5-Shelf Bookcase w/ Clip Lamp, & Recessed Office Closet in Wall Cavity (X:6..13, Y:25..32)!
      this._addBox(group, mx(21.8), 0.08, mz(23.2), 0.42, 0.68, 0.32, 0x94a3b8, 0.28, 0.72); // Stainless trash bin
      this._addBox(group, mx(21.8), 0.76, mz(23.2), 0.43, 0.05, 0.33, 0x334155, 0.38); // Dark bin lid

      // Tall Warm Golden-Oak 5-Shelf Bookcase immediately East of flush Office Closet door (X:16.4, Y:23.4)
      this._addBox(group, mx(16.4), 0.08, mz(23.5), 1.02, 1.38, 0.36, 0xc68b4e, 0.56);
      [0.32, 0.58, 0.84, 1.10, 1.34].forEach((sy, sIdx) => {
        this._addBox(group, mx(16.4), sy, mz(23.3), 0.94, 0.03, 0.32, 0x9b6530, 0.58);
        const bookCols = [0x1e3a8a, 0x991b1b, 0x166534, 0xf8fafc, 0xd97706];
        this._addBox(group, mx(15.8), sy + 0.03, mz(23.25), 0.34, 0.19, 0.22, bookCols[sIdx % bookCols.length], 0.72);
        this._addBox(group, mx(17.2), sy + 0.03, mz(23.25), 0.30, 0.17, 0.22, bookCols[(sIdx + 2) % bookCols.length], 0.72);
      });
      // Silver angled desk lamp clipped on top of bookcase
      this._addBox(group, mx(15.2), 1.48, mz(23.5), 0.04, 0.24, 0.04, 0x94a3b8, 0.3, 0.7);
      this._addBox(group, mx(16.0), 1.70, mz(23.4), 0.26, 0.08, 0.10, 0xcbd5e1, 0.28, 0.72);

      // Recessed Office Closet Cavity tucked INTO the wall behind the closed door (X:6..13, Y:25..32 — beside stairwell!)
      const clWallMat = new THREE.MeshStandardMaterial({ color: 0xd3d8df, roughness: 0.72, metalness: 0.02 });
      const clCapMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.65, metalness: 0.1 });
      this._addBox(group, mx(9.5), 0.0, mz(28.5), 1.32, 0.08, 1.24, 0x8b4513, 0.45); // Cherry hardwood closet floor
      this._addPolygonWallSegment(group, mx(13), mz(25), mx(13), mz(32), 1.85, 0.11, false, clWallMat, clCapMat, false, true);
      // Dual white closet shelves + twin ROG GT-BE98 Pro boxes, red fire extinguisher, RTX box, totes, & white box fan inside the recessed closet!
      this._addBox(group, mx(9.5), 0.96, mz(30.6), 1.24, 0.035, 0.42, 0xf8fafc, 0.40);
      this._addBox(group, mx(9.5), 1.38, mz(30.6), 1.24, 0.035, 0.42, 0xf8fafc, 0.40);
      this._addBox(group, mx(11.0), 1.42, mz(30.6), 0.40, 0.14, 0.28, 0x14532d, 0.55); // RTX box
      this._addBox(group, mx(8.0), 1.42, mz(30.6), 0.40, 0.18, 0.30, 0x166534, 0.52); // Green tote
      this._addBox(group, mx(10.3), 1.00, mz(30.6), 0.20, 0.28, 0.22, 0x0f172a, 0.35); // GT-BE98 Pro box 1
      this._addBox(group, mx(9.2), 1.00, mz(30.6), 0.20, 0.28, 0.22, 0x0f172a, 0.35);  // GT-BE98 Pro box 2
      const extCyl = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.28, 12), new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.32 }));
      extCyl.position.set(mx(7.8), 1.14, mz(30.6));
      group.add(extCyl);
      this._addBox(group, mx(9.2), 0.38, mz(28.4), 0.48, 0.48, 0.10, 0xf8fafc, 0.42); // White square box fan
      this._addBox(group, mx(8.6), 0.08, mz(30.4), 0.44, 0.36, 0.36, 0x14532d, 0.55); // Lower tote
      this._addBox(group, mx(10.8), 0.08, mz(27.8), 0.40, 0.12, 0.28, 0xb91c1c, 0.48); // Red ROG Strix box
    } else if (rm.id === 'playroom') {
      this._addBox(group, mx(22), 0.085, mz(49), 2.5, 0.02, 2.5, 0x0d9488, 0.85);
      this._addBox(group, mx(10.5), 0.08, mz(49), 0.5, 0.48, 1.9, 0x334155, 0.55);
      this._addBox(group, mx(9.8), 0.6, mz(49), 0.1, 0.88, 1.55, 0x0f172a, 0.15, 0.5);
      this._addBox(group, mx(29), 0.08, mz(49), 0.85, 0.45, 2.2, 0xd97706, 0.72);
      this._addWindow3D(group, mx(6.2), 1.2, mz(49), 1.6, 1.1, Math.PI / 2);
    } else if (rm.id === 'guest_room') {
      // Guest Bedroom modeled from room photo: bed near West double window, mahogany desk + black glossy top along South wall w/ Guest TV, chalk Google Home Speaker & PC tower
      this._addBed3D(group, mx(20), mz(80), 1.75, 2.05, 0xe2e8f0, true);
      // West Double Window + Full-Height South Single Window on raised 2.15m South exterior wall
      this._addWindow3D(group, mx(6.2), 1.2, mz(82), 2.1, 1.1, Math.PI / 2);
      this._addWindow3D(group, mx(30), 1.20, mz(95.8), 1.35, 1.15, 0);
      // Mahogany Executive Desk + Glossy Black Top along South wall near SW corner
      this._addBox(group, mx(15.5), 0.08, mz(91.6), 0.56, 0.7, 0.72, 0x451a03, 0.55);
      this._addBox(group, mx(24.0), 0.08, mz(91.6), 0.56, 0.7, 0.72, 0x451a03, 0.55);
      this._addBox(group, mx(19.75), 0.74, mz(91.6), 2.25, 0.07, 0.82, 0x0f172a, 0.2, 0.35);
      // Guest Bedroom Flat-Screen TV sitting on desk facing bed
      this._addBox(group, mx(18.0), 0.84, mz(91.9), 1.26, 0.74, 0.08, 0x030712, 0.14, 0.55);
      // Chalk-White Spherical Google Home Speaker on left (East) end of desk beside TV
      const guestSpk = new THREE.Mesh(
        new THREE.SphereGeometry(0.115, 16, 12),
        new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.72, metalness: 0.04 })
      );
      guestSpk.scale.set(1.0, 0.8, 1.0);
      guestSpk.position.set(mx(24.8), 0.89, mz(91.1));
      group.add(guestSpk);
      // Black PC Tower to the left (East) of desk beneath South window
      this._addBox(group, mx(28.8), 0.08, mz(91.8), 0.32, 0.58, 0.54, 0x111827, 0.42, 0.35);
      // Overhead Ceiling Fan with 4 glass light shades
      this._addCeilingFan3D(group, mx(27), 1.98, mz(83));
    } else if (rm.id === 'girl_s_room') {
      // Soft purple interior accent wall liners matching Girls Bedroom photo (tucked neatly inside raised 1.85m walls!)
      this._addBox(group, mx(74.4), 0.08, mz(67.45), (91.2 - 57.6) * 0.19, 1.76, 0.025, 0x8b5cf6, 0.78);
      this._addBox(group, mx(54.45), 0.08, mz(85.4), 0.025, 1.76, (95.2 - 75.6) * 0.18, 0x8b5cf6, 0.78);
      this._addBed3D(group, mx(79), mz(83), 1.65, 2.0, 0xec4899, false);
      this._addBox(group, mx(64), 0.08, mz(82), 0.55, 0.75, 1.5, 0xf8fafc, 0.55);
    } else if (rm.id === 'master_bathroom') {
      // =========================================================================
      // EXACT MASTER BATHROOM FROM PHOTOS 4, 5 & 6:
      // - Warm Travertine Tile Floor + Travertine Wall Tile Wainscoting (1.08m tall w/ dark mosaic border!) around all 4 walls
      // - West Wall (X:65): Long Warm-Oak Double-Sink Vanity, Stone Top, Dual White Oval Sinks, Wood Mirrors, Vanity Sconces & Speaker
      // - South Wall (Y:67): SW White Porcelain Toilet, Center Trash Cans, SE Raised Travertine Brick-Tile Deck w/ Jetted Garden Tub & Chrome Roman Faucet
      // - East Wall (X:92): NE Recessed Dark-Slate & Travertine Walk-In Glass Shower (1.78m!) + Full-Height East Window over Tub!
      // =========================================================================
      const travHex = 0xcbb89d;
      const slateHex = 0x57534e;
      const tex = this._getTextures();
      const travMat = new THREE.MeshStandardMaterial({
        color: 0xeadcc8,
        map: tex.travertineWall || tex.travertineTile || null,
        bumpMap: tex.tileBump || null,
        bumpScale: 0.008,
        roughness: 0.44,
        metalness: 0.04,
      });
      const mosaicMat = new THREE.MeshStandardMaterial({
        color: 0x5c4f41,
        map: tex.backsplash || null,
        roughness: 0.38,
        metalness: 0.10,
      });
      const addTiledWainscot = (cx, cz, w, d, h = 1.08) => {
        const wTile = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), travMat);
        wTile.position.set(cx, 0.08 + h / 2, cz);
        wTile.receiveShadow = true;
        group.add(wTile);
        const band = new THREE.Mesh(new THREE.BoxGeometry(w + 0.008, 0.085, d + 0.008), mosaicMat);
        band.position.set(cx, 0.08 + h + 0.04, cz);
        group.add(band);
      };

      // 0. Travertine Wall Tile Wainscoting + Dark Mosaic Border Band around ALL 4 Master Bathroom walls (Photos 4, 5 & 6!)
      addTiledWainscot(mx(65.45), mz(56.0), 0.03, (66.4 - 45.6) * 0.18, 1.08); // West wall behind vanity
      addTiledWainscot(mx(78.5), mz(66.55), (91.4 - 65.6) * 0.19, 0.03, 1.08); // South wall behind toilet & tub
      addTiledWainscot(mx(91.55), mz(60.5), 0.03, (66.4 - 54.6) * 0.18, 1.08); // East wall behind tub & window
      addTiledWainscot(mx(68.7), mz(45.45), (71.8 - 65.6) * 0.19, 0.03, 1.08); // North wall West of doorway
      addTiledWainscot(mx(80.0), mz(45.45), (82.6 - 77.2) * 0.19, 0.03, 1.08); // North wall East of doorway
      // Full-height Travertine Tile inside Walk-In Shower (NE corner: North, East & South shower interior walls, 1.78m!)
      addTiledWainscot(mx(87.0), mz(45.45), (91.4 - 82.6) * 0.19, 0.03, 1.72);
      addTiledWainscot(mx(91.55), mz(49.9), 0.03, (54.3 - 45.5) * 0.18, 1.72);

      // 1. WEST WALL (X:65, Y:47.5..61.5): Long Warm-Oak Double-Sink Vanity (Photo 5 right side!)
      this._addBox(group, mx(67.6), 0.08, mz(54.5), 0.62, 0.80, 2.52, 0x8b5a2b, 0.55); // Warm oak vanity cabinetry
      this._addBox(group, mx(67.7), 0.88, mz(54.5), 0.66, 0.05, 2.58, 0xd6c7b2, 0.34); // Travertine/stone counter
      // Two scalloped white oval drop-in sinks + chrome faucets + full-height wood-framed mirrors & sconces (Y:51 & Y:58)
      [51.0, 58.0].forEach((sy) => {
        const sink = new THREE.Mesh(
          new THREE.CylinderGeometry(0.22, 0.18, 0.06, 18),
          new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.22 })
        );
        sink.scale.set(0.82, 1, 1.12);
        sink.position.set(mx(67.9), 0.92, mz(sy));
        group.add(sink);
        this._addBox(group, mx(66.5), 0.93, mz(sy), 0.14, 0.08, 0.05, 0xcbd5e1, 0.18, 0.88);
        // Wood-framed mirror & brushed-nickel sconce bar above each sink
        this._addBox(group, mx(65.58), 1.06, mz(sy), 0.04, 0.68, 0.72, 0x7c4a21, 0.52);
        this._addBox(group, mx(65.72), 1.10, mz(sy), 0.02, 0.60, 0.64, 0xbae6fd, 0.08, 0.88);
      });
      // Chalk-White Spherical Google Home Speaker on North end of Master Bath vanity
      const masterBathSpk = new THREE.Mesh(
        new THREE.SphereGeometry(0.115, 16, 12),
        new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.72, metalness: 0.04 })
      );
      masterBathSpk.scale.set(1.0, 0.8, 1.0);
      masterBathSpk.position.set(mx(67.8), 1.01, mz(48.8));
      group.add(masterBathSpk);

      // 2. SOUTH-WEST CORNER (X:71.8, Y:63.8): White Porcelain Toilet facing North (Photos 4 & 5!)
      this._addBox(group, mx(71.8), 0.42, mz(65.6), 0.44, 0.42, 0.20, 0xf8fafc, 0.24); // Toilet tank
      const bowl = new THREE.Mesh(
        new THREE.CylinderGeometry(0.20, 0.15, 0.38, 16),
        new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.22 })
      );
      bowl.scale.set(0.92, 1, 1.18);
      bowl.position.set(mx(71.8), 0.27, mz(63.6));
      group.add(bowl);
      // Tall white step-can trash bin + marble wastebasket between toilet & tub deck (Photos 4 & 5!)
      this._addBox(group, mx(77.2), 0.08, mz(64.6), 0.30, 0.62, 0.26, 0xf1f5f9, 0.35);
      const bin2 = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.12, 0.30, 14), new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.42 }));
      bin2.position.set(mx(74.9), 0.23, mz(64.6));
      group.add(bin2);

      // 3. SOUTH-EAST CORNER (X:85.2, Y:61.6): Built-In Raised Travertine Brick-Tile Deck + White Jetted Garden Bathtub (Photos 4 & 5!)
      const tubDeck = new THREE.Mesh(new THREE.BoxGeometry(2.25, 0.56, 1.72), travMat);
      tubDeck.position.set(mx(85.2), 0.36, mz(61.6));
      tubDeck.castShadow = true;
      tubDeck.receiveShadow = true;
      group.add(tubDeck);
      this._addBox(group, mx(85.2), 0.62, mz(61.6), 2.29, 0.04, 1.76, slateHex, 0.45); // Dark mosaic stone lip border
      // White drop-in oval-basin jetted tub inset into deck
      this._addBox(group, mx(85.2), 0.64, mz(61.6), 1.82, 0.05, 1.24, 0xf8fafc, 0.22);
      const tubBasin = new THREE.Mesh(
        new THREE.CylinderGeometry(0.68, 0.56, 0.34, 24),
        new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.20 })
      );
      tubBasin.scale.set(1.22, 1, 0.78);
      tubBasin.position.set(mx(85.2), 0.54, mz(61.6));
      group.add(tubBasin);
      // Chrome curved Roman gooseneck tub filler + twin handles on front/North-West deck edge (Photo 4!)
      this._addBox(group, mx(82.4), 0.68, mz(58.4), 0.05, 0.24, 0.05, 0xdbeafe, 0.15, 0.90);
      this._addBox(group, mx(82.7), 0.90, mz(58.9), 0.05, 0.05, 0.22, 0xdbeafe, 0.15, 0.90);

      // 4. NORTH-EAST CORNER (X:87.2, Y:49.8): Recessed Walk-In Travertine & Dark-Slate Glass Shower Enclosure (Raised 1.78m — Photo 6!)
      const shWall = new THREE.Mesh(new THREE.BoxGeometry(1.65, 1.78, 0.13), travMat);
      shWall.position.set(mx(87.0), 0.97, mz(54.4));
      shWall.castShadow = true;
      shWall.receiveShadow = true;
      group.add(shWall);
      // Dark-slate entrance pillars on West shower opening (X:82.6, Y:46.2 & Y:54.2)
      this._addBox(group, mx(82.6), 0.08, mz(46.5), 0.14, 1.78, 0.24, slateHex, 0.48);
      this._addBox(group, mx(82.6), 0.08, mz(54.0), 0.14, 1.78, 0.24, slateHex, 0.48);
      // Chrome-framed clear glass shower door facing West toward the vanity (Photo 6!)
      const shGlass = new THREE.Mesh(
        new THREE.BoxGeometry(0.03, 1.70, 1.14),
        new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.12, metalness: 0.22, transparent: true, opacity: 0.45 })
      );
      shGlass.position.set(mx(82.6), 0.95, mz(50.25));
      group.add(shGlass);
      // Chrome vertical door frames + handle
      this._addBox(group, mx(82.6), 0.09, mz(47.2), 0.055, 1.72, 0.055, 0xe2e8f0, 0.18, 0.88);
      this._addBox(group, mx(82.6), 0.09, mz(53.3), 0.055, 1.72, 0.055, 0xe2e8f0, 0.18, 0.88);
      // Showerhead & handheld wand inside NE shower
      this._addBox(group, mx(87.8), 1.56, mz(46.2), 0.06, 0.06, 0.24, 0xcbd5e1, 0.18, 0.88);
      // Full-Height East Exterior Window on raised 2.15m East wall right between Shower & Tub (Photo 6 right edge!)
      this._addWindow3D(group, mx(91.8), 1.20, mz(57.2), 0.95, 1.15, Math.PI / 2);

      // 5. Center Soft Beige Bath Mat on Travertine Tile Floor (Photo 5!)
      this._addBox(group, mx(75.5), 0.085, mz(56.0), 0.68, 0.02, 1.05, 0xd6cfc2, 0.92);

      // 6. Ceiling Light Fixtures: Flush-Mount Frosted Dome Light above Bathtub (Photos 4 & 5!) + Recessed Combo Light/Exhaust Fan inside NE Shower!
      const tubRim = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.19, 0.04, 16),
        new THREE.MeshStandardMaterial({ color: 0x57534e, roughness: 0.35, metalness: 0.65 })
      );
      tubRim.position.set(mx(85.2), 2.02, mz(61.6));
      group.add(tubRim);
      const tubDome = new THREE.Mesh(
        new THREE.SphereGeometry(0.16, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
      );
      tubDome.rotation.x = Math.PI;
      tubDome.position.set(mx(85.2), 2.00, mz(61.6));
      group.add(tubDome);
      // Recessed Combo Shower Light + Exhaust Fan Grille inside NE Walk-In Shower (X:87.2, Y:49.8)
      this._addBox(group, mx(87.2), 2.00, mz(49.8), 0.34, 0.03, 0.34, 0xf1f5f9, 0.42);
      const shLamp = new THREE.Mesh(
        new THREE.CylinderGeometry(0.095, 0.095, 0.025, 14),
        new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
      );
      shLamp.position.set(mx(87.2), 1.985, mz(49.8));
      group.add(shLamp);
    } else if (rm.id === 'girl_s_bathroom') {
      this._addBox(group, mx(56), 0.08, mz(49.5), 1.1, 0.82, 0.5, 0xf8fafc, 0.35);
      this._addBox(group, mx(56), 0.92, mz(48.3), 0.95, 0.68, 0.04, 0xbae6fd, 0.1, 0.85);
    } else if (rm.id === 'downstairs_bathroom') {
      this._addBox(group, mx(35), 0.08, mz(13.5), 1.0, 0.82, 0.48, 0xf8fafc, 0.35);
      this._addBox(group, mx(35), 0.92, mz(12.2), 0.85, 0.65, 0.04, 0xbae6fd, 0.1, 0.85);
    } else if (rm.id === 'basement') {
      // Basement Lounge + Stairs going UP to the 1F Under-Stair Basement Door!
      if (window.Hub3DPrimitives?.addPlushSofa) {
        window.Hub3DPrimitives.addPlushSofa(group, cx, cz + 1.2, false, 2.8, 3);
      } else {
        this._addBox(group, cx, 0.08, cz + 1.2, 2.8, 0.48, 0.95, 0x374151, 0.82);
      }
      this._addBox(group, cx, 0.08, cz - 1.5, 1.9, 0.52, 0.48, 0x1e293b, 0.55);
      this._addBox(group, cx, 0.64, cz - 1.5, 1.65, 0.92, 0.08, 0x0f172a, 0.15, 0.5);
      // Basement staircase going UP to 1F
      for (let i = 0; i < 8; i++) {
        this._addBox(group, mx(35), 0.08, mz(48 - i * 1.8), 1.15, (i + 1) * 0.22, 0.3, 0x78350f, 0.65);
      }
      // Midea Cube Basement Dehumidifier against East wall
      this._addBox(group, mx(71), 0.08, mz(58), 0.42, 0.56, 0.42, 0xe2e8f0, 0.38, 0.12);
      this._addBox(group, mx(71), 0.64, mz(58), 0.36, 0.04, 0.36, 0x1e293b, 0.45, 0.25);
    }
  }

  // ============================================================================
  // DYNAMIC 3D PEOPLE AVATARS & LIVE STATE SYNC
  // ============================================================================

  // Diff-guarded rebuild of 3D standing human avatars grouped side-by-side in each occupied room
  _rebuild3DPeopleFigures() {
    const THREE = window.THREE;
    if (!THREE || !this._scene) return;

    const sig = !this._showPeople
      ? 'hidden'
      : (this._peopleResolved || []).map((p) => `${p.id}:${p.roomId || 'away'}`).join('|');
    if (sig === this._lastPeople3DSig) return;
    this._lastPeople3DSig = sig;

    // Remove previous 3D person figures
    Object.values(this._person3DNodes).forEach((n) => {
      if (n.group && n.group.parent) n.group.parent.remove(n.group);
    });
    this._person3DNodes = {};

    if (!this._showPeople || !this._peopleResolved) return;

    // Group people by room so multiple people in the same room stand side-by-side
    const byRoom = {};
    this._peopleResolved.forEach((p) => {
      if (!p.roomId || !this._roomMeshes[p.roomId]) return;
      byRoom[p.roomId] = byRoom[p.roomId] || [];
      byRoom[p.roomId].push(p);
    });

    Object.entries(byRoom).forEach(([roomId, pList]) => {
      const rmNode = this._roomMeshes[roomId];
      if (!rmNode) return;
      const { x, z, offsetX, offsetY, offsetZ = 0, rotY = 0, scaleX = 1, scaleZ = 1 } = rmNode.localCenter;
      const cosR = Math.cos(rotY);
      const sinR = Math.sin(rotY);

      pList.forEach((p, idx) => {
        const spreadX = (idx - (pList.length - 1) / 2) * 0.72;
        const px = x + spreadX;
        const pz = z + 0.15;

        // Build smooth 3D standing human figure
        const pGroup = new THREE.Group();
        pGroup.position.set(px, 0.08, pz);
        rmNode.group.add(pGroup);

        if (window.Hub3DPrimitives?.addSmoothPersonFigure) {
          window.Hub3DPrimitives.addSmoothPersonFigure(pGroup, p.hex || 0x38bdf8);
        } else {
          const ring = new THREE.Mesh(
            new THREE.RingGeometry(0.24, 0.34, 24),
            new THREE.MeshBasicMaterial({ color: p.hex || 0x38bdf8, side: THREE.DoubleSide })
          );
          ring.rotation.x = -Math.PI / 2;
          ring.position.y = 0.03;
          pGroup.add(ring);

          const legs = new THREE.Mesh(
            new THREE.CylinderGeometry(0.14, 0.16, 0.65, 16),
            new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 })
          );
          legs.position.y = 0.33;
          pGroup.add(legs);

          const torso = new THREE.Mesh(
            new THREE.CylinderGeometry(0.22, 0.17, 0.68, 16),
            new THREE.MeshStandardMaterial({ color: p.hex || 0x38bdf8, roughness: 0.45 })
          );
          torso.position.y = 0.96;
          pGroup.add(torso);

          const head = new THREE.Mesh(
            new THREE.SphereGeometry(0.19, 18, 14),
            new THREE.MeshStandardMaterial({ color: 0xfde68a, roughness: 0.5 })
          );
          head.position.y = 1.48;
          pGroup.add(head);
        }

        this._person3DNodes[p.id] = {
          person: p,
          group: pGroup,
          worldPos: new THREE.Vector3(
            px * scaleX * cosR + pz * scaleZ * sinR + offsetX,
            2.02 + offsetY,
            -px * scaleX * sinR + pz * scaleZ * cosR + offsetZ
          ),
        };
      });
    });
  }

  // Push live HA lighting/device/presence states into room emissive materials, glow planes, 3D orbs, and avatars
  _sync3DSceneWithStates() {
    const THREE = window.THREE;
    if (!THREE || !this._scene) return;

    // 1. Update each room's emissive wall/floor lighting, warm glow plane, and subtle/golden perimeter border
    Object.values(this._roomMeshes).forEach((rmNode) => {
      const tel = this._getRoomTelemetry(rmNode.room);
      if (tel.isLit) {
        if (rmNode.rmWallMat) {
          rmNode.rmWallMat.emissive.setHex(tel.lightColorHex);
          rmNode.rmWallMat.emissiveIntensity = 0.34;
        }
        if (rmNode.floorMat) {
          rmNode.floorMat.emissive.setHex(tel.lightColorHex);
          rmNode.floorMat.emissiveIntensity = 0.22;
        }
        if (rmNode.glowMat) {
          rmNode.glowMat.color.setHex(tel.lightColorHex);
          rmNode.glowMat.opacity = 0.22;
        }
        rmNode.borderMat.color.setHex(0xfbbf24);
        rmNode.borderMat.opacity = 0.92;
      } else {
        if (rmNode.rmWallMat) {
          rmNode.rmWallMat.emissive.setHex(0xffb74d);
          rmNode.rmWallMat.emissiveIntensity = 0.03;
        }
        if (rmNode.floorMat) {
          rmNode.floorMat.emissiveIntensity = 0.0;
        }
        if (rmNode.glowMat) {
          rmNode.glowMat.opacity = 0.0;
        }
        rmNode.borderMat.color.setHex(rmNode.room.borderHex || 0x64748b);
        rmNode.borderMat.opacity = 0.22;
      }
    });

    // 2. Update each 3D device emitter orb visibility & color
    Object.values(this._device3DNodes).forEach((dNode) => {
      const showPin = this._shouldShowDevicePin(dNode.dev);
      const active = this._isDeviceActive(dNode.dev);
      dNode.orbMesh.visible = showPin;
      dNode.leaderLine.visible = showPin;
      if (showPin) {
        const hex = active
          ? (dNode.dev.kind === 'light' || dNode.dev.kind === 'fan_light' ? 0xfacc15 : 0x38bdf8)
          : 0x38bdf8;
        dNode.orbMat.color.setHex(hex);
        dNode.lineMat.color.setHex(hex);
        dNode.lineMat.opacity = active ? 0.85 : 0.38;
      }
    });

    // 3. Rebuild 3D standing person avatars if room assignments changed
    this._rebuild3DPeopleFigures();
    this._requestRender();
  }

  // ============================================================================
  // ORBIT CAMERA, RAYCAST CONTROLS & ON-DEMAND RENDER LOOP
  // ============================================================================

  // Apply spherical camera coordinates (_camTheta, _camPhi, _camDistance) immediately around _camTarget and schedule a render
  _updateCameraTransform() {
    if (!this._camera) return;
    this._camAnimating = false;
    const r = this._camDistance;
    const phi = Math.max(0.12, Math.min(1.32, this._camPhi));
    const theta = this._camTheta;
    this._camPhi = phi;
    this._camGoal = {
      x: this._camTarget.x,
      y: this._camTarget.y,
      z: this._camTarget.z,
      theta,
      phi,
      distance: r,
    };

    const cx = this._camTarget.x + r * Math.sin(phi) * Math.sin(theta);
    const cy = this._camTarget.y + r * Math.cos(phi);
    const cz = this._camTarget.z + r * Math.sin(phi) * Math.cos(theta);

    this._camera.position.set(cx, cy, cz);
    this._camera.lookAt(this._camTarget.x, this._camTarget.y, this._camTarget.z);
    this._requestRender();
  }

  // Exponentially ease the camera toward _camGoal; returns true while motion remains above convergence threshold
  _stepCameraDamping() {
    if (!this._camera || !this._camGoal || !this._camAnimating) return false;
    const g = this._camGoal;
    const dt = g.theta - this._camTheta;
    const dp = g.phi - this._camPhi;
    const dd = g.distance - this._camDistance;
    const dx = g.x - this._camTarget.x;
    const dy = g.y - this._camTarget.y;
    const dz = g.z - this._camTarget.z;
    const maxDelta = Math.max(Math.abs(dt), Math.abs(dp), Math.abs(dd) * 0.05, Math.abs(dx) * 0.2, Math.abs(dy) * 0.2, Math.abs(dz) * 0.2);
    if (maxDelta < 0.0008) {
      this._camAnimating = false;
      if (maxDelta > 0) {
        this._camTheta = g.theta;
        this._camPhi = g.phi;
        this._camDistance = g.distance;
        this._camTarget.x = g.x;
        this._camTarget.y = g.y;
        this._camTarget.z = g.z;
        const r = this._camDistance;
        const phi = Math.max(0.12, Math.min(1.32, this._camPhi));
        this._camera.position.set(
          this._camTarget.x + r * Math.sin(phi) * Math.sin(this._camTheta),
          this._camTarget.y + r * Math.cos(phi),
          this._camTarget.z + r * Math.sin(phi) * Math.cos(this._camTheta)
        );
        this._camera.lookAt(this._camTarget.x, this._camTarget.y, this._camTarget.z);
      }
      return false;
    }
    const k = 0.22;
    this._camTheta += dt * k;
    this._camPhi += dp * k;
    this._camDistance += dd * k;
    this._camTarget.x += dx * k;
    this._camTarget.y += dy * k;
    this._camTarget.z += dz * k;
    const r = this._camDistance;
    const phi = Math.max(0.12, Math.min(1.32, this._camPhi));
    this._camera.position.set(
      this._camTarget.x + r * Math.sin(phi) * Math.sin(this._camTheta),
      this._camTarget.y + r * Math.cos(phi),
      this._camTarget.z + r * Math.sin(phi) * Math.cos(this._camTheta)
    );
    this._camera.lookAt(this._camTarget.x, this._camTarget.y, this._camTarget.z);
    return true;
  }

  // Attach AbortController-managed orbit, pan, 2-finger pinch-zoom, Ctrl/Cmd wheel zoom, and room-floor raycasting to the shared WebGL canvas
  _bindCanvasOrbitAndRaycast(canvas) {
    // Rebind cleanly via AbortController because the WebGL canvas is reused as a singleton across remounts
    canvas._ownerMap = this;
    if (canvas._orbitAbort) {
      try {
        canvas._orbitAbort.abort();
      } catch (_) {}
    }
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    canvas._orbitAbort = ac;
    canvas._orbitBound = true;
    const opt = ac ? { signal: ac.signal } : undefined;

    let pointers = new Map();
    let pinchStartDist = 0;
    let pinchStartCamDist = 17.5;
    let downTime = 0;
    let downX = 0;
    let downY = 0;
    let moved = false;
    let canvasLongPressTimer = null;

    const getOwner = () => canvas._ownerMap || this;

    const raycastRoomAtClientXY = (clientX, clientY) => {
      const self = getOwner();
      if (!self._camera || !self._raycaster) return null;
      const rect = canvas.getBoundingClientRect();
      const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
      const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
      self._raycaster.setFromCamera({ x: ndcX, y: ndcY }, self._camera);
      const floorMeshes = Object.values(self._roomMeshes).map((n) => n.floorMesh);
      const hits = self._raycaster.intersectObjects(floorMeshes, false);
      if (hits.length > 0 && hits[0].object?.userData?.roomId) {
        return hits[0].object.userData.roomId;
      }
      return null;
    };

    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    }, opt);

    canvas.addEventListener('pointerdown', (e) => {
      const self = getOwner();
      self._camAnimating = false;
      // A desktop mouse only ever has 1 active pointer; clear any stale IDs so phantom 2-finger pinch never triggers
      if (e.pointerType === 'mouse') {
        pointers.clear();
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        canvas.setPointerCapture?.(e.pointerId);
      } catch (_) {}

      if (pointers.size === 1) {
        downTime = Date.now();
        downX = e.clientX;
        downY = e.clientY;
        moved = false;
        self._orbitDrag = {
          startX: e.clientX,
          startY: e.clientY,
          startTheta: self._camTheta,
          startPhi: self._camPhi,
          startTargetX: self._camTarget.x,
          startTargetZ: self._camTarget.z,
          isPan: e.button === 2 || e.shiftKey,
        };

        if (canvasLongPressTimer) clearTimeout(canvasLongPressTimer);
        canvasLongPressTimer = setTimeout(() => {
          if (!moved && pointers.size === 1) {
            const hitRoom = raycastRoomAtClientXY(downX, downY);
            if (hitRoom) {
              self._orbitDrag = null;
              if (navigator.vibrate) navigator.vibrate(25);
              self._openRoomModal(hitRoom);
            }
          }
        }, 480);
      } else if (pointers.size === 2) {
        if (canvasLongPressTimer) {
          clearTimeout(canvasLongPressTimer);
          canvasLongPressTimer = null;
        }
        const pts = Array.from(pointers.values());
        pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        pinchStartCamDist = self._camDistance;
      }
    }, opt);

    canvas.addEventListener('pointermove', (e) => {
      const self = getOwner();
      if (!pointers.has(e.pointerId)) return;
      // If mouse button was released outside the window, cleanly end drag immediately
      if (e.pointerType === 'mouse' && e.buttons === 0) {
        pointers.clear();
        self._orbitDrag = null;
        return;
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 2 && pinchStartDist > 10) {
        moved = true;
        const pts = Array.from(pointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const ratio = pinchStartDist / Math.max(20, dist);
        self._camDistance = Math.max(9, Math.min(45, pinchStartCamDist * ratio));
        self._updateCameraTransform();
        return;
      }

      if (!self._orbitDrag || pointers.size !== 1) return;
      const dx = e.clientX - self._orbitDrag.startX;
      const dy = e.clientY - self._orbitDrag.startY;
      if (Math.hypot(dx, dy) > 6) {
        moved = true;
        if (canvasLongPressTimer) {
          clearTimeout(canvasLongPressTimer);
          canvasLongPressTimer = null;
        }
      }
      if (!moved) return;

      if (self._orbitDrag.isPan) {
        self._camTarget.x = Math.max(-14, Math.min(14, self._orbitDrag.startTargetX - dx * 0.03));
        self._camTarget.z = Math.max(-10, Math.min(10, self._orbitDrag.startTargetZ - dy * 0.03));
      } else {
        self._camTheta = self._orbitDrag.startTheta - dx * 0.0075;
        self._camPhi = Math.max(0.14, Math.min(1.28, self._orbitDrag.startPhi - dy * 0.0065));
      }
      self._updateCameraTransform();
    }, opt);

    const endPointer = (e) => {
      const self = getOwner();
      pointers.delete(e.pointerId);
      if (e.pointerType === 'mouse') pointers.clear();
      if (canvasLongPressTimer) {
        clearTimeout(canvasLongPressTimer);
        canvasLongPressTimer = null;
      }
      // Clean short tap directly on a 3D room floor (< 380ms, < 6px movement) toggles that room's lights!
      if (!moved && Date.now() - downTime < 380 && e.type === 'pointerup' && (!e.button || e.button === 0)) {
        const hitRoom = raycastRoomAtClientXY(e.clientX, e.clientY);
        if (hitRoom) {
          self._toggleAllRoomLights(hitRoom);
        }
      }
      if (pointers.size === 0) {
        self._orbitDrag = null;
        if (self._pendingStateSync) {
          self._pendingStateSync = false;
          setTimeout(() => self._refreshAllStates(), 80);
        }
      }
    };

    canvas.addEventListener('pointerup', endPointer, opt);
    canvas.addEventListener('pointercancel', endPointer, opt);
    canvas.addEventListener('lostpointercapture', endPointer, opt);

    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        const self = getOwner();
        e.preventDefault();
        const delta = e.deltaY > 0 ? 1.5 : -1.5;
        const g = self._camGoal || {
          x: self._camTarget.x,
          y: self._camTarget.y,
          z: self._camTarget.z,
          theta: self._camTheta,
          phi: self._camPhi,
          distance: self._camDistance,
        };
        g.distance = Math.max(9, Math.min(45, g.distance + delta));
        self._camGoal = g;
        self._camAnimating = true;
        self._requestRender();
      },
      ac ? { passive: false, signal: ac.signal } : { passive: false }
    );
  }

  // Coalesce scene/camera updates into a single requestAnimationFrame pass (0% idle GPU/CPU when stationary)
  _requestRender() {
    if (this._rafId) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = null;
      this._renderFrame();
    });
  }

  // Render one WebGL frame and project visible 3D room/device/person/landmark anchors onto cached 2D HUD overlay transforms
  _renderFrame() {
    const THREE = window.THREE;
    if (!THREE || !this._renderer || !this._scene || !this._camera) return;

    const stillMoving = this._stepCameraDamping();
    this._renderer.render(this._scene, this._camera);
    if (stillMoving) {
      this._requestRender();
    }

    const hud = this.shadowRoot.getElementById('hm-hud-overlay');
    if (!hud) return;
    const w = hud.clientWidth;
    const h = hud.clientHeight;
    if (w <= 0 || h <= 0) return;

    if (!this._projVec) this._projVec = new THREE.Vector3();
    const projVec = this._projVec;

    const setHudPos = (el, visible, tx) => {
      if (!el) return;
      const nextDisp = visible ? 'inline-flex' : 'none';
      if (el._lastDisp !== nextDisp) {
        el._lastDisp = nextDisp;
        el.style.display = nextDisp;
      }
      if (visible && el._lastTx !== tx) {
        el._lastTx = tx;
        el.style.transform = tx;
      }
    };

    // 1. Project Room Labels
    Object.entries(this._roomMeshes).forEach(([roomId, rmNode]) => {
      const el = this._hudNodes[`room_${roomId}`];
      if (!el) return;
      projVec.copy(rmNode.worldCenter).project(this._camera);
      if (projVec.z > 1) {
        setHudPos(el, false, '');
        return;
      }
      const sx = Math.round((projVec.x * 0.5 + 0.5) * w);
      const sy = Math.round((-(projVec.y * 0.5) + 0.5) * h);
      setHudPos(el, true, `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -50%)`);
    });

    // 2. Project Device Orbs
    Object.entries(this._device3DNodes).forEach(([entityId, dNode]) => {
      const el = this._hudNodes[`dev_${entityId}`];
      if (!el) return;
      if (!this._shouldShowDevicePin(dNode.dev)) {
        setHudPos(el, false, '');
        return;
      }
      projVec.copy(dNode.worldPos).project(this._camera);
      if (projVec.z > 1) {
        setHudPos(el, false, '');
        return;
      }
      const sx = Math.round((projVec.x * 0.5 + 0.5) * w);
      const sy = Math.round((-(projVec.y * 0.5) + 0.5) * h);
      setHudPos(el, true, `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -50%)`);
    });

    // 3. Project Standing Person Name Badges
    Object.values(this._peopleCatalog).forEach((p) => {
      const el = this._hudNodes[`person_${p.id}`];
      if (!el) return;
      const pNode = this._person3DNodes[p.id];
      if (!pNode || !this._showPeople) {
        setHudPos(el, false, '');
        return;
      }
      projVec.copy(pNode.worldPos).project(this._camera);
      if (projVec.z > 1) {
        setHudPos(el, false, '');
        return;
      }
      const sx = Math.round((projVec.x * 0.5 + 0.5) * w);
      const sy = Math.round((-(projVec.y * 0.5) + 0.5) * h);
      setHudPos(el, true, `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -100%)`);
    });

    // 4. Project Architectural Landmarks (Front Door, Stairs to 2F, Red Line Stairs Down, Hallway Doors)
    Object.values(this._landmark3DNodes || {}).forEach((lm) => {
      const el = this._hudNodes[`lm_${lm.key}`];
      if (!el) return;
      projVec.copy(lm.worldPos).project(this._camera);
      if (projVec.z > 1) {
        setHudPos(el, false, '');
        return;
      }
      const sx = Math.round((projVec.x * 0.5 + 0.5) * w);
      const sy = Math.round((-(projVec.y * 0.5) + 0.5) * h);
      setHudPos(el, true, `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -50%)`);
    });
  }

  // Determine whether a device pin should appear under the active category filter and smart/all pin density mode
  _shouldShowDevicePin(dev) {
    const active = this._isDeviceActive(dev);
    if (this._filterCategory === 'active') return active;
    if (this._filterCategory === 'lights') {
      if (dev.kind !== 'light' && dev.kind !== 'fan_light') return false;
      return this._pinMode === 'all' ? true : (dev.primary || active);
    }
    if (this._filterCategory === 'media') return ['tv', 'roku', 'speaker'].includes(dev.kind);
    if (this._filterCategory === 'climate') return ['climate', 'humidifier', 'dehumidifier', 'air_purifier', 'smoke_detector', 'lock', 'vacuum', 'powerwall', 'tesla', 'faucet', 'dishwasher'].includes(dev.kind);

    // Default ('all') in 'smart' mode: show 1 main light pin per room + any active device + Teslas/Powerwall/Faucet/Dishwasher/Dehumidifier/Air Purifier/Locks
    if (this._pinMode === 'smart') {
      return Boolean(
        dev._isRoomMainOrb ||
        dev.alwaysShow ||
        active ||
        dev.kind === 'tesla' ||
        dev.kind === 'powerwall' ||
        dev.kind === 'faucet' ||
        dev.kind === 'dishwasher' ||
        dev.kind === 'dehumidifier' ||
        dev.kind === 'air_purifier' ||
        dev.kind === 'smoke_detector' ||
        dev.kind === 'lock'
      );
    }
    return true;
  }

  // Build the 2D HTML overlay nodes projected over the WebGL canvas and cache direct DOM references in _hudNodes
  _buildHUDMarkersDOM() {
    const hud = this.shadowRoot.getElementById('hm-hud-overlay');
    if (!hud) return;
    this._hudNodes = {};
    const htmlParts = [];

    // 1. Sleek Room Floor Name + Live Temp Labels (populated immediately so temps never start blank or flicker!)
    Object.values(this._roomMeshes).forEach(({ room }) => {
      const tel = this._getRoomTelemetry(room);
      const metaParts = [];
      if (tel.tempVal !== null) metaParts.push(`${tel.tempVal}°`);
      if (tel.humVal !== null) metaParts.push(`${tel.humVal}%`);
      if (tel.lightsOn > 0) metaParts.push(`💡${tel.lightsOn}`);
      const metaStr = metaParts.join(' · ');

      htmlParts.push(`
        <button type="button" class="hud-room-badge ${tel.isLit ? 'is-lit' : ''}" id="hud-room-${room.id}" data-room-label="${room.id}" title="Tap to switch ${room.name} lights · Hold for room controls">
          <span class="rm-title">${room.shortName}</span>
          <span class="rm-meta" id="hud-room-meta-${room.id}">${metaStr}</span>
        </button>
      `);
    });

    // 2. Compact Glowing 3D Device Orbs (matching Reddit 3D glowing pins!)
    Object.values(this._device3DNodes).forEach(({ dev }) => {
      const active = this._isDeviceActive(dev);
      let cls = 'hud-dev-orb';
      if (this._showLabels || active) cls += ' show-lbl';
      if (active) {
        if (dev.kind === 'light' || dev.kind === 'fan_light') cls += ' active-light';
        else if (['tv', 'roku', 'speaker'].includes(dev.kind)) cls += ' active-media';
        else cls += ' active-climate';
      }
      htmlParts.push(`
        <button type="button" class="${cls}" id="hud-dev-${dev.id}" data-dev-pin="${dev.id}" title="${dev.name} — Tap to toggle · Hold for options">
          <span class="orb-ico">${dev.icon}</span>
          <span class="orb-lbl" id="hud-dev-lbl-${dev.id}">${dev.short}</span>
        </button>
      `);
    });

    // 3. Standing Person Name Tags
    this._peopleCatalog.forEach((p) => {
      htmlParts.push(`
        <button type="button" class="hud-person-tag" id="hud-person-${p.id}" data-person-pin="${p.id}" style="border-color:${p.color};">
          <span>${p.avatar}</span>
          <span>${p.name}</span>
        </button>
      `);
    });

    // 4. Architectural Landmark Badges (Front Door, Stairs to 2F, Red Line Stairs Down, 1st L Closet, 1st R Playroom, 2nd L Master)
    Object.values(this._landmark3DNodes || {}).forEach((lm) => {
      htmlParts.push(`
        <div class="hud-landmark-tag ${lm.isRed ? 'is-red' : ''}" id="hud-lm-${lm.key}">
          <span>${lm.label}</span>
        </div>
      `);
    });

    hud.innerHTML = htmlParts.join('');

    Object.keys(this._roomMeshes).forEach((rid) => {
      this._hudNodes[`room_${rid}`] = hud.querySelector(`#hud-room-${rid}`);
    });
    Object.keys(this._device3DNodes).forEach((eid) => {
      this._hudNodes[`dev_${eid}`] = hud.querySelector(`[data-dev-pin="${eid}"]`);
    });
    this._peopleCatalog.forEach((p) => {
      this._hudNodes[`person_${p.id}`] = hud.querySelector(`#hud-person-${p.id}`);
    });
    Object.keys(this._landmark3DNodes || {}).forEach((k) => {
      this._hudNodes[`lm_${k}`] = hud.querySelector(`#hud-lm-${k}`);
    });
  }

  // ============================================================================
  // SHELL & IN-PLACE UI UPDATES (DELEGATED EVENTS — ZERO LOST TAPS!)
  // ============================================================================

  _renderShell() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          max-width: 100vw;
          min-height: 100vh;
          box-sizing: border-box;
          overflow-x: clip;
          background: radial-gradient(circle at 50% 0%, #152238 0%, #0a101d 65%, #070b14 100%);
          color: #f8fafc;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          user-select: none;
          -webkit-user-select: none;
        }
        *, *::before, *::after {
          box-sizing: border-box;
        }
        button {
          font-family: inherit;
          touch-action: manipulation;
          -webkit-tap-highlight-color: transparent;
        }

        .hm-wrap {
          width: 100%;
          max-width: 1700px;
          margin: 0 auto;
          padding: 10px 12px 92px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          overflow-x: clip;
        }

        /* Top Control Bar */
        .hm-topbar {
          background: #0e1628;
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 20px;
          padding: 13px 15px;
          display: flex;
          flex-direction: column;
          gap: 11px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        }
        .hm-title-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .hm-brand {
          display: flex;
          align-items: center;
          gap: 11px;
          min-width: 0;
        }
        .hm-brand-icon {
          width: 42px;
          height: 42px;
          border-radius: 13px;
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.28), rgba(99, 102, 241, 0.28));
          border: 1px solid rgba(56, 189, 248, 0.5);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 21px;
          flex-shrink: 0;
        }
        .hm-brand-text h1 {
          margin: 0;
          font-size: 18.5px;
          font-weight: 800;
          letter-spacing: -0.02em;
          color: #f8fafc;
        }
        .hm-brand-text p {
          margin: 2px 0 0;
          font-size: 11.5px;
          color: #94a3b8;
        }

        .hm-quick-kpis {
          display: flex;
          align-items: center;
          gap: 7px;
          flex-wrap: wrap;
        }
        .hm-kpi-pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 7px 12px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.9);
          border: 1px solid rgba(148, 163, 184, 0.24);
          font-size: 12px;
          font-weight: 700;
          color: #e2e8f0;
          cursor: pointer;
        }
        .hm-kpi-pill.lit {
          background: rgba(250, 204, 21, 0.18);
          border-color: rgba(250, 204, 21, 0.55);
          color: #fef08a;
        }
        .hm-kpi-pill.media {
          background: rgba(56, 189, 248, 0.18);
          border-color: rgba(56, 189, 248, 0.55);
          color: #bae6fd;
        }
        .hm-kpi-pill.people {
          background: rgba(168, 85, 247, 0.2);
          border-color: rgba(168, 85, 247, 0.55);
          color: #e9d5ff;
        }

        .hm-controls-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 9px;
          flex-wrap: wrap;
        }
        .hm-floor-tabs, .hm-filter-pills {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .hm-tab-btn {
          padding: 8px 13px;
          border-radius: 12px;
          border: 1px solid rgba(148, 163, 184, 0.24);
          background: rgba(15, 23, 42, 0.8);
          color: #cbd5e1;
          font-size: 12.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .hm-tab-btn.active {
          background: linear-gradient(135deg, #0284c7, #2563eb);
          border-color: #38bdf8;
          color: #ffffff;
          box-shadow: 0 4px 14px rgba(37, 99, 235, 0.4);
        }
        .hm-filter-btn {
          padding: 6px 11px;
          border-radius: 999px;
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(15, 23, 42, 0.7);
          color: #94a3b8;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .hm-filter-btn.active {
          background: rgba(56, 189, 248, 0.22);
          border-color: #38bdf8;
          color: #e0f2fe;
        }

        /* Active What's On Strip */
        .hm-whatson-strip {
          background: #0e1628;
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 16px;
          padding: 9px 14px;
          display: flex;
          align-items: center;
          gap: 8px;
          overflow-x: auto;
        }
        .hm-whatson-label {
          font-size: 11px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          color: #94a3b8;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .hm-whatson-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 5px 10px;
          border-radius: 10px;
          background: rgba(30, 41, 59, 0.92);
          border: 1px solid rgba(250, 204, 21, 0.45);
          color: #fef08a;
          font-size: 11.5px;
          font-weight: 700;
          white-space: nowrap;
          cursor: pointer;
          flex-shrink: 0;
        }
        .hm-whatson-chip.media {
          border-color: rgba(56, 189, 248, 0.5);
          color: #bae6fd;
        }

        /* Main Layout Grid: 3D Dollhouse Viewport + Sidebar */
        .hm-main-grid {
          display: grid;
          grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr);
          gap: 14px;
          width: 100%;
          align-items: start;
        }

        .hm-stage-card {
          background: #0e1628;
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 22px;
          padding: 12px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
          min-width: 0;
          overflow: hidden;
        }
        .hm-stage-toolbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
        }
        .hm-cam-controls {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .hm-cam-btn {
          padding: 6px 10px;
          border-radius: 10px;
          border: 1px solid rgba(148, 163, 184, 0.24);
          background: rgba(15, 23, 42, 0.88);
          color: #cbd5e1;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .hm-cam-btn.active {
          background: rgba(56, 189, 248, 0.24);
          border-color: #38bdf8;
          color: #bae6fd;
        }

        /* WebGL 3D Dollhouse Container + Projected 2D HUD Overlay */
        .hm-webgl-container {
          position: relative;
          width: 100%;
          height: 580px;
          border-radius: 18px;
          background: #0b101d;
          border: 1px solid rgba(56, 189, 248, 0.22);
          overflow: hidden;
          touch-action: none;
          cursor: grab;
        }
        .hm-webgl-container:active {
          cursor: grabbing;
        }

        .hm-hud-overlay {
          position: absolute;
          inset: 0;
          pointer-events: none;
          overflow: hidden;
          z-index: 10;
        }

        /* Reddit-style Live Banner Badge in bottom-left of 3D stage */
        .hm-live-caption-pill {
          position: absolute;
          bottom: 14px;
          left: 14px;
          z-index: 20;
          background: rgba(15, 23, 42, 0.86);
          backdrop-filter: blur(8px);
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 12px;
          padding: 7px 13px;
          font-size: 12px;
          font-weight: 700;
          color: #f8fafc;
          pointer-events: none;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
        }

        /* Projected Room Floor Label (like Reddit 3D room name + temp label) */
        .hud-room-badge {
          position: absolute;
          top: 0;
          left: 0;
          pointer-events: auto;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 7px;
          border-radius: 6px;
          background: rgba(9, 14, 26, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.22);
          color: #e2e8f0;
          font-size: 9.5px;
          font-weight: 800;
          white-space: nowrap;
          cursor: pointer;
          backdrop-filter: blur(3px);
          box-shadow: 0 3px 8px rgba(0, 0, 0, 0.45);
          will-change: transform;
          z-index: 12;
        }
        .hud-room-badge::after {
          content: '';
          position: absolute;
          inset: -6px;
        }
        .hud-room-badge.is-lit {
          border-color: rgba(250, 204, 21, 0.85);
          color: #fef08a;
          background: rgba(20, 18, 10, 0.85);
          box-shadow: 0 0 12px rgba(250, 204, 21, 0.35);
        }
        .hud-room-badge .rm-meta {
          font-size: 9px;
          color: #38bdf8;
          font-weight: 700;
        }

        /* Projected Floating 3D Circular Device Orb (compact glowing blue/amber pins like the Reddit screenshot!) */
        .hud-dev-orb {
          position: absolute;
          top: 0;
          left: 0;
          pointer-events: auto;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 3px;
          min-width: 24px;
          height: 24px;
          padding: 0 5px;
          border-radius: 999px;
          background: radial-gradient(circle at 35% 35%, rgba(37, 99, 235, 0.96), rgba(15, 23, 42, 0.96));
          border: 1.5px solid rgba(56, 189, 248, 0.9);
          color: #f8fafc;
          font-size: 10px;
          font-weight: 800;
          cursor: pointer;
          box-shadow: 0 0 12px rgba(56, 189, 248, 0.55), 0 3px 8px rgba(0, 0, 0, 0.65);
          will-change: transform;
          z-index: 16;
        }
        /* Expanded 36x36px invisible touch target so compact 24px 3D orbs are effortless to tap on iPhone */
        .hud-dev-orb::after {
          content: '';
          position: absolute;
          inset: -7px;
        }
        .hud-dev-orb .orb-ico {
          font-size: 11.5px;
          line-height: 1;
        }
        .hud-dev-orb .orb-lbl {
          display: none;
          font-size: 9.5px;
          max-width: 64px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .hud-dev-orb.show-lbl .orb-lbl,
        .hud-dev-orb:hover .orb-lbl {
          display: inline;
        }
        .hud-dev-orb.active-light {
          background: radial-gradient(circle at 35% 35%, #fde047, #ca8a04);
          border-color: #fef9c3;
          color: #0f172a;
          box-shadow: 0 0 18px rgba(250, 204, 21, 0.95), 0 3px 10px rgba(0, 0, 0, 0.65);
          z-index: 22;
        }
        .hud-dev-orb.active-media {
          background: radial-gradient(circle at 35% 35%, #38bdf8, #2563eb);
          border-color: #e0f2fe;
          color: #ffffff;
          box-shadow: 0 0 18px rgba(56, 189, 248, 0.95), 0 3px 10px rgba(0, 0, 0, 0.65);
          z-index: 22;
        }
        .hud-dev-orb.active-climate {
          background: radial-gradient(circle at 35% 35%, #34d399, #059669);
          border-color: #d1fae5;
          color: #ffffff;
          box-shadow: 0 0 16px rgba(16, 185, 129, 0.85);
          z-index: 21;
        }

        /* Projected Standing 3D Person Floating Name Badge */
        .hud-person-tag {
          position: absolute;
          top: 0;
          left: 0;
          pointer-events: auto;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.92);
          border: 1.5px solid #38bdf8;
          color: #ffffff;
          font-size: 10.5px;
          font-weight: 800;
          cursor: pointer;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.7);
          z-index: 26;
          will-change: transform;
        }
        .hud-person-tag::after {
          content: '';
          position: absolute;
          inset: -6px;
        }

        /* Architectural Landmark Callout Tag (Front Door, Stairs to 2F, Red Line Stairs Down, Hallway Doors) */
        .hud-landmark-tag {
          position: absolute;
          top: 0;
          left: 0;
          pointer-events: none;
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 1.5px 6px;
          border-radius: 5px;
          background: rgba(15, 23, 42, 0.78);
          border: 1px dashed rgba(251, 191, 36, 0.55);
          color: #fde68a;
          font-size: 8.5px;
          font-weight: 800;
          white-space: nowrap;
          z-index: 11;
          will-change: transform;
        }
        .hud-landmark-tag.is-red {
          background: rgba(69, 10, 10, 0.88);
          border: 1px solid #ef4444;
          color: #fecaca;
          box-shadow: 0 0 10px rgba(239, 68, 68, 0.45);
        }

        /* Right Sidebar */
        .hm-sidebar {
          display: flex;
          flex-direction: column;
          gap: 12px;
          min-width: 0;
        }
        .hm-panel {
          background: #0e1628;
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 20px;
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          box-shadow: 0 12px 28px rgba(0, 0, 0, 0.4);
          min-width: 0;
        }
        .hm-panel-hdr {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
        }
        .hm-panel-title {
          font-size: 14.5px;
          font-weight: 800;
          color: #f8fafc;
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .hm-people-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
          gap: 8px;
        }
        .hm-person-card {
          background: rgba(15, 23, 42, 0.85);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 14px;
          padding: 8px 10px;
          display: flex;
          align-items: center;
          gap: 8px;
          cursor: pointer;
          min-width: 0;
        }
        .hm-person-av {
          width: 32px;
          height: 32px;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 17px;
          background: rgba(30, 41, 59, 0.9);
          border: 2px solid #38bdf8;
          flex-shrink: 0;
        }
        .hm-person-meta {
          min-width: 0;
          flex: 1;
        }
        .hm-person-name {
          font-size: 12px;
          font-weight: 800;
          color: #f8fafc;
          line-height: 1.2;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .hm-person-loc {
          font-size: 11px;
          font-weight: 600;
          line-height: 1.2;
          white-space: normal;
          overflow-wrap: anywhere;
        }

        .hm-rooms-list {
          display: flex;
          flex-direction: column;
          gap: 10px;
          max-height: 600px;
          overflow-y: auto;
        }
        .hm-room-card {
          background: rgba(15, 23, 42, 0.85);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 16px;
          padding: 11px 12px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .hm-room-card.lit {
          border-color: rgba(250, 204, 21, 0.5);
          background: linear-gradient(135deg, rgba(250, 204, 21, 0.08), rgba(15, 23, 42, 0.92));
        }
        .hm-room-card-hdr {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .hm-room-card-title {
          font-size: 13.5px;
          font-weight: 800;
          color: #f8fafc;
          display: flex;
          align-items: center;
          gap: 7px;
          cursor: pointer;
        }
        .hm-mini-btn {
          padding: 5px 10px;
          border-radius: 9px;
          border: 1px solid rgba(148, 163, 184, 0.28);
          background: rgba(30, 41, 59, 0.9);
          color: #e2e8f0;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        .hm-mini-btn.lit {
          background: rgba(250, 204, 21, 0.22);
          border-color: rgba(250, 204, 21, 0.65);
          color: #fef08a;
        }
        .hm-room-devs-wrap {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .hm-dev-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 6px 10px;
          border-radius: 10px;
          background: rgba(30, 41, 59, 0.88);
          border: 1px solid rgba(148, 163, 184, 0.24);
          color: #cbd5e1;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .hm-dev-chip.on-light {
          background: rgba(250, 204, 21, 0.2);
          border-color: rgba(250, 204, 21, 0.65);
          color: #fef08a;
        }
        .hm-dev-chip.on-media {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.65);
          color: #bae6fd;
        }
        .hm-dev-chip.on-climate {
          background: rgba(16, 185, 129, 0.22);
          border-color: rgba(16, 185, 129, 0.6);
          color: #a7f3d0;
        }
        .hm-dev-chip .more-dots {
          opacity: 0.75;
          font-weight: 900;
          padding-left: 3px;
        }

        .hm-toast {
          position: fixed;
          bottom: 24px;
          left: 50%;
          transform: translateX(-50%) translateY(20px);
          background: rgba(15, 23, 42, 0.96);
          border: 1px solid #38bdf8;
          color: #f8fafc;
          padding: 10px 18px;
          border-radius: 999px;
          font-size: 13px;
          font-weight: 700;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.7);
          opacity: 0;
          pointer-events: none;
          transition: all 0.22s ease;
          z-index: 10005;
          white-space: nowrap;
        }
        .hm-toast.show {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }

        @media (max-width: 1080px) {
          .hm-main-grid {
            grid-template-columns: minmax(0, 1fr);
          }
        }
        @media (max-width: 680px) {
          .hm-wrap {
            padding: 8px 8px 88px;
            gap: 10px;
          }
          .hm-webgl-container {
            height: 460px;
          }
          .hud-dev-orb {
            min-width: 22px;
            height: 22px;
            padding: 0 4px;
          }
          .hud-dev-orb .orb-ico {
            font-size: 11px;
          }
        }
        @media (min-width: 1440px) {
          .hm-webgl-container {
            height: 680px;
          }
        }
      </style>

      <div id="hm-delegated-root">
        <div class="hm-wrap">
          <div class="hm-topbar hm-card">
            <div class="hm-title-row">
              <div class="hm-brand">
                <div class="hm-brand-icon">🏡</div>
                <div class="hm-brand-text">
                  <h1>Home Assistant in 3D · Smart Home</h1>
                  <p>Interactive 3D Smart Home · Tap any room or orb to toggle · Hold 0.4s for sliders &amp; options</p>
                </div>
              </div>
              <div class="hm-quick-kpis">
                <button type="button" class="hm-kpi-pill" id="kpi-lights" data-action="kpi-lights">💡 0 Lights On</button>
                <button type="button" class="hm-kpi-pill" id="kpi-media" data-action="kpi-media">🎵 0 Media Playing</button>
                <button type="button" class="hm-kpi-pill people" id="kpi-people" data-action="open-people" style="display:none;">👥 Presence</button>
              </div>
            </div>

            <div class="hm-controls-bar">
              <div class="hm-floor-tabs" id="hm-floor-tabs">
                <button type="button" class="hm-tab-btn active" data-floor="downstairs">1️⃣ Downstairs (1F)</button>
                <button type="button" class="hm-tab-btn" data-floor="upstairs">2️⃣ Upstairs (2F)</button>
                <button type="button" class="hm-tab-btn" data-floor="both">🏠 Both Floors</button>
                <button type="button" class="hm-tab-btn" data-floor="exterior">🏠 Basement &amp; Driveway</button>
              </div>
              <div class="hm-filter-pills" id="hm-filter-pills">
                <button type="button" class="hm-filter-btn active" data-filter="all">All Devices</button>
                <button type="button" class="hm-filter-btn" data-filter="active">⚡ Active Only</button>
                <button type="button" class="hm-filter-btn" data-filter="lights">💡 Lights</button>
                <button type="button" class="hm-filter-btn" data-filter="media">📺 Media &amp; TV</button>
                <button type="button" class="hm-filter-btn" data-filter="climate">🌡️ Climate &amp; Vacuums</button>
              </div>
            </div>
          </div>

          <div class="hm-whatson-strip hm-card" id="hm-whatson"></div>

          <div class="hm-main-grid">
            <div class="hm-stage-card hm-card">
              <div class="hm-stage-toolbar">
                <div class="hm-cam-controls">
                  <button type="button" class="hm-cam-btn active" data-cam="dollhouse">🧊 3D Dollhouse</button>
                  <button type="button" class="hm-cam-btn" data-cam="interior">👁️ Low Interior Angle</button>
                  <button type="button" class="hm-cam-btn" data-cam="topdown">📐 Top-Down</button>
                  <button type="button" class="hm-cam-btn" data-cam="zoom-in">➕</button>
                  <button type="button" class="hm-cam-btn" data-cam="zoom-out">➖</button>
                  <button type="button" class="hm-cam-btn" id="btn-pin-mode" data-action="toggle-pin-mode">🎯 Smart Orbs</button>
                  <button type="button" class="hm-cam-btn" id="btn-show-labels" data-action="toggle-labels">🏷️ Labels</button>
                  <button type="button" class="hm-cam-btn" id="btn-show-people" data-action="toggle-people" style="display:none;">👥 People</button>
                </div>
              </div>

              <div class="hm-webgl-container" id="hm-webgl-container">
                <div class="hm-hud-overlay" id="hm-hud-overlay"></div>
                <div class="hm-live-caption-pill" id="hm-live-caption">Drag to orbit 3D · Pinch to zoom · Tap room to switch lights</div>
              </div>
            </div>

            <div class="hm-sidebar">
              <div class="hm-panel hm-card" id="hm-people-panel" style="display:none;"></div>
              <div class="hm-panel hm-card" id="hm-rooms-panel"></div>
            </div>
          </div>
        </div>

        <div class="hm-toast" id="hm-toast"></div>
      </div>
    `;

    this._lastWhatsOnHtml = '';
    this._lastPeopleHtml = '';
    this._lastRoomsHtml = '';
    this._bindDelegatedEvents();
  }

  // Dispatch all dashboard toolbar, camera preset, HUD orb/room badge, and sidebar chip interactions
  _handleDashboardAction(target, e) {
    if (!target || !target.closest) return false;

    // 1. Floor switcher tabs
    const floorBtn = target.closest('[data-floor]');
    if (floorBtn) {
      const nextFl = floorBtn.getAttribute('data-floor');
      if (nextFl && nextFl !== this._activeFloor) {
        this._activeFloor = nextFl;
        this._rebuild3DHouseGeometry();
        this._refreshAllStates();
      }
      return true;
    }

    // 2. Device category filter pills
    const filterBtn = target.closest('[data-filter]');
    if (filterBtn) {
      this._filterCategory = filterBtn.getAttribute('data-filter') || 'all';
      this._refreshAllStates();
      return true;
    }

    // 3. Camera angle & zoom controls (smooth damped glide)
    const camBtn = target.closest('[data-cam]');
    if (camBtn) {
      const mode = camBtn.getAttribute('data-cam');
      const c = this.shadowRoot.getElementById('hm-webgl-container');
      const aspect = c && c.clientHeight > 0 ? Math.max(0.55, c.clientWidth / c.clientHeight) : 1.3;
      const g = this._camGoal || {
        theta: this._camTheta,
        phi: this._camPhi,
        distance: this._camDistance,
        x: this._camTarget.x,
        y: this._camTarget.y,
        z: this._camTarget.z,
      };
      this._camGoal = g;
      if (mode === 'dollhouse') {
        g.theta = -0.08;
        g.phi = this._activeFloor === 'downstairs' ? 0.66 : 0.68;
        g.distance =
          this._activeFloor === 'both'
            ? (aspect < 1 ? Math.min(54, 43 / aspect) : 37.5)
            : this._activeFloor === 'downstairs'
              ? (aspect < 1 ? Math.min(35, 24 / aspect) : 22.8)
              : (aspect < 1 ? Math.min(31.5, 21.8 / aspect) : 20.5);
      } else if (mode === 'interior') {
        g.theta = -0.22;
        g.phi = 1.04;
        g.distance =
          this._activeFloor === 'both'
            ? 34
            : this._activeFloor === 'downstairs'
              ? (aspect < 1 ? Math.min(28.5, 19.5 / aspect) : 18.5)
              : (aspect < 1 ? Math.min(26, 17.5 / aspect) : 16.5);
      } else if (mode === 'topdown') {
        g.theta = 0;
        g.phi = 0.12;
        g.distance =
          this._activeFloor === 'both'
            ? 46
            : this._activeFloor === 'downstairs'
              ? (aspect < 1 ? Math.min(39, 27 / aspect) : 26)
              : (aspect < 1 ? Math.min(35, 24.5 / aspect) : 23.5);
      } else if (mode === 'zoom-in') {
        g.distance = Math.max(9, g.distance - 2.4);
      } else if (mode === 'zoom-out') {
        g.distance = Math.min(52, g.distance + 2.4);
      }
      this.shadowRoot.querySelectorAll('[data-cam]').forEach((b) => {
        const m = b.getAttribute('data-cam');
        if (['dollhouse', 'interior', 'topdown'].includes(m)) {
          b.classList.toggle('active', m === mode);
        }
      });
      this._camAnimating = true;
      this._requestRender();
      return true;
    }

    // 4. Top & toolbar quick actions
    const actEl = target.closest('[data-action]');
    if (actEl) {
      const act = actEl.getAttribute('data-action');
      if (act === 'kpi-lights') {
        let totalLightsOn = 0;
        Object.values(this._floors).forEach((fl) => fl.rooms.forEach((rm) => (totalLightsOn += this._getRoomTelemetry(rm).lightsOn)));
        if (totalLightsOn > 0) void this._toggleFloorLights('all', false).catch(() => {});
        else void this._toggleFloorLights(this._activeFloor, true).catch(() => {});
      } else if (act === 'kpi-media') {
        void this._stopAllMedia().catch(() => {});
      } else if (act === 'open-people') {
        this._openPeopleModal();
      } else if (act === 'toggle-pin-mode') {
        this._pinMode = this._pinMode === 'smart' ? 'all' : 'smart';
        this._refreshAllStates();
      } else if (act === 'toggle-labels') {
        this._showLabels = !this._showLabels;
        this._refreshAllStates();
      } else if (act === 'toggle-people') {
        this._showPeople = !this._showPeople;
        this._refreshAllStates();
      } else if (act === 'floor-all-on') {
        void this._toggleFloorLights(this._activeFloor, true).catch(() => {});
      } else if (act === 'floor-all-off') {
        void this._toggleFloorLights(this._activeFloor, false).catch(() => {});
      }
      return true;
    }

    // 5. Room "⋯" More Options button
    const rmMore = target.closest('[data-room-more], [data-open-room]');
    if (rmMore) {
      if (e) e.stopPropagation();
      this._openRoomModal(rmMore.getAttribute('data-room-more') || rmMore.getAttribute('data-open-room'));
      return true;
    }

    // 6. Device "⋯" More Options dots inside chip
    const devMore = target.closest('[data-chip-more]');
    if (devMore) {
      if (e) e.stopPropagation();
      this._openDeviceModal(devMore.getAttribute('data-chip-more'));
      return true;
    }

    // 7. 3D Room Floor HUD Badge tap -> switches room lights ON/OFF!
    const rmLbl = target.closest('[data-room-label], [data-toggle-room-lights]');
    if (rmLbl) {
      const rid = rmLbl.getAttribute('data-room-label') || rmLbl.getAttribute('data-toggle-room-lights');
      void this._toggleAllRoomLights(rid).catch(() => {});
      return true;
    }

    // 8. 3D Floating Device Orb or Sidebar Device Chip tap -> toggles device ON/OFF!
    const devPin = target.closest('[data-dev-pin], [data-dev-chip]');
    if (devPin) {
      const eid = devPin.getAttribute('data-dev-pin') || devPin.getAttribute('data-dev-chip');
      const dev = this._deviceById[eid];
      if (dev) void this._handleDeviceQuickToggle(dev).catch(() => {});
      return true;
    }

    // 9. Person tag or card tap -> opens People & Room Presence modal
    const personEl = target.closest('[data-person-pin], [data-person-card]');
    if (personEl) {
      const pid = personEl.getAttribute('data-person-pin') || personEl.getAttribute('data-person-card');
      const p = (this._peopleResolved || []).find((x) => x.id === pid);
      if (p && p.floorId && p.floorId !== this._activeFloor && this._activeFloor !== 'both') {
        this._activeFloor = p.floorId;
        this._rebuild3DHouseGeometry();
        this._refreshAllStates();
      }
      this._openPeopleModal();
      return true;
    }

    return false;
  }

  // Wire delegated pointer/click/contextmenu listeners with 440ms long-press inspect and iOS pointerup deduplication
  _bindDelegatedEvents() {
    const root = this.shadowRoot.getElementById('hm-delegated-root');
    if (!root) return;

    let downMoved = false;

    const clearLP = () => {
      if (this._longPressTimer) {
        clearTimeout(this._longPressTimer);
        this._longPressTimer = null;
      }
      this._isInteracting = false;
      if (this._pendingStateSync) {
        setTimeout(() => {
          if (this._pendingStateSync && !this._isInteracting) {
            this._pendingStateSync = false;
            this._refreshAllStates();
          }
        }, 120);
      }
    };

    root.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.button && e.button !== 0) return;
      downMoved = false;
      this._downPos = { x: e.clientX, y: e.clientY };
      this._downTime = Date.now();

      const devPin = e.target.closest('[data-dev-pin], [data-dev-chip]');
      const roomLbl = e.target.closest('[data-room-label]');
      if (!devPin && !roomLbl) return;

      this._isInteracting = true;
      if (this._longPressTimer) clearTimeout(this._longPressTimer);

      const entityId = devPin ? (devPin.getAttribute('data-dev-pin') || devPin.getAttribute('data-dev-chip')) : null;
      const roomId = roomLbl ? roomLbl.getAttribute('data-room-label') : null;

      this._longPressTimer = setTimeout(() => {
        this._longPressTimer = null;
        this._suppressClickUntil = Date.now() + 700;
        this._isInteracting = false;
        if (navigator.vibrate) navigator.vibrate(25);
        if (entityId) {
          this._openDeviceModal(entityId);
        } else if (roomId) {
          this._openRoomModal(roomId);
        }
      }, 440);
    });

    root.addEventListener('pointermove', (e) => {
      if (!this._downPos) return;
      if (Math.hypot(e.clientX - this._downPos.x, e.clientY - this._downPos.y) > 12) {
        downMoved = true;
        if (this._longPressTimer) {
          clearTimeout(this._longPressTimer);
          this._longPressTimer = null;
        }
      }
    });

    root.addEventListener('pointerup', (e) => {
      e.stopPropagation();
      const wasShortTap = !downMoved && Date.now() - this._downTime < 420 && (!e.button || e.button === 0);
      clearLP();
      if (Date.now() < this._suppressClickUntil) return;
      // Instant iOS touch response on finger lift (deduplicated with synthetic click via _lastActivationTs)
      if (wasShortTap && Date.now() - this._lastActivationTs > 350) {
        if (this._handleDashboardAction(e.target, e)) {
          this._lastActivationTs = Date.now();
        }
      }
    });

    root.addEventListener('pointercancel', clearLP);

    // Right-click contextmenu opens More Options immediately
    root.addEventListener('contextmenu', (e) => {
      const devEl = e.target.closest('[data-dev-pin], [data-dev-chip]');
      if (devEl) {
        e.preventDefault();
        e.stopPropagation();
        clearLP();
        this._openDeviceModal(devEl.getAttribute('data-dev-pin') || devEl.getAttribute('data-dev-chip'));
        return;
      }
      const rmEl = e.target.closest('[data-room-label]');
      if (rmEl) {
        e.preventDefault();
        e.stopPropagation();
        clearLP();
        this._openRoomModal(rmEl.getAttribute('data-room-label'));
      }
    });

    // Standard Click Handler (deduplicated if pointerup already handled the tap)
    root.addEventListener('click', (e) => {
      e.stopPropagation();
      if (Date.now() < this._suppressClickUntil) {
        e.preventDefault();
        return;
      }
      if (Date.now() - this._lastActivationTs < 380) {
        return;
      }
      if (this._handleDashboardAction(e.target, e)) {
        this._lastActivationTs = Date.now();
      }
    });
  }

  // Synchronize topbar KPIs, HUD markers, 3D scene emissives/orbs, and HTML-diffed sidebar panels without losing focus or scroll
  _refreshAllStates() {
    if (!this._rendered || !this._hass) return;
    this._peopleResolved = this._resolvePeoplePresence();

    // 1. Update Topbar KPIs & Active Tab classes in-place (without destroying buttons!)
    let totalLightsOn = 0;
    let totalMediaOn = 0;
    Object.values(this._floors).forEach((fl) => {
      fl.rooms.forEach((rm) => {
        const tel = this._getRoomTelemetry(rm);
        totalLightsOn += tel.lightsOn;
        totalMediaOn += tel.mediaPlaying;
      });
    });
    const homePeopleCount = this._peopleResolved.filter((p) => p.isHome).length;

    const kpiLights = this.shadowRoot.getElementById('kpi-lights');
    if (kpiLights) {
      kpiLights.textContent = `💡 ${totalLightsOn} Light${totalLightsOn === 1 ? '' : 's'} On`;
      kpiLights.className = `hm-kpi-pill ${totalLightsOn > 0 ? 'lit' : ''}`;
    }
    const kpiMedia = this.shadowRoot.getElementById('kpi-media');
    if (kpiMedia) {
      kpiMedia.textContent = `🎵 ${totalMediaOn} Media Playing`;
      kpiMedia.className = `hm-kpi-pill ${totalMediaOn > 0 ? 'media' : ''}`;
    }
    const hasPresenceSensors = (this._discoveredPresenceSensors || []).length > 0;
    if (!hasPresenceSensors) this._showPeople = false;

    const kpiPeople = this.shadowRoot.getElementById('kpi-people');
    if (kpiPeople) {
      kpiPeople.style.display = hasPresenceSensors ? '' : 'none';
      if (hasPresenceSensors) kpiPeople.textContent = `👥 ${homePeopleCount} Home · Presence`;
    }

    this.shadowRoot.querySelectorAll('[data-floor]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-floor') === this._activeFloor);
    });
    this.shadowRoot.querySelectorAll('[data-filter]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-filter') === this._filterCategory);
    });

    const btnPinMode = this.shadowRoot.getElementById('btn-pin-mode');
    if (btnPinMode) {
      btnPinMode.textContent = this._pinMode === 'smart' ? '🎯 Smart Orbs' : '📍 All Bulbs';
      btnPinMode.classList.toggle('active', this._pinMode === 'all');
    }
    const btnLabels = this.shadowRoot.getElementById('btn-show-labels');
    if (btnLabels) btnLabels.classList.toggle('active', this._showLabels);
    const btnPeople = this.shadowRoot.getElementById('btn-show-people');
    if (btnPeople) {
      btnPeople.style.display = hasPresenceSensors ? '' : 'none';
      btnPeople.classList.toggle('active', this._showPeople);
    }

    // 2. Update Projected HUD Orbs & Room Labels in-place (only mutating textContent if changed)
    Object.values(this._roomMeshes).forEach(({ room }) => {
      const badge = this._hudNodes[`room_${room.id}`];
      const meta = this.shadowRoot.getElementById(`hud-room-meta-${room.id}`);
      if (!badge || !meta) return;
      const tel = this._getRoomTelemetry(room);
      badge.classList.toggle('is-lit', tel.isLit);
      const metaParts = [];
      if (tel.tempVal !== null) metaParts.push(`${tel.tempVal}°`);
      if (tel.humVal !== null) metaParts.push(`${tel.humVal}%`);
      if (tel.lightsOn > 0) metaParts.push(`💡${tel.lightsOn}`);
      const nextMeta = metaParts.join(' · ');
      if (meta.textContent !== nextMeta) meta.textContent = nextMeta;
    });

    Object.values(this._device3DNodes).forEach(({ dev }) => {
      const orb = this._hudNodes[`dev_${dev.id}`];
      if (!orb) return;
      const active = this._isDeviceActive(dev);
      let cls = 'hud-dev-orb';
      if (this._showLabels || active) cls += ' show-lbl';
      if (active) {
        if (dev.kind === 'light' || dev.kind === 'fan_light') cls += ' active-light';
        else if (['tv', 'roku', 'speaker'].includes(dev.kind)) cls += ' active-media';
        else cls += ' active-climate';
      }
      if (orb.className !== cls) orb.className = cls;
    });

    // 3. Update 3D WebGL Lights & Standing Person Figures
    this._sync3DSceneWithStates();

    // 4. Update What's On Strip & Sidebar Panels (diffed so DOM is only touched when content changes)
    this._renderWhatsOnStrip();
    this._renderPeoplePanel();
    this._renderRoomsPanel();
  }

  // Render the horizontal "What's On" quick-toggle bar (diffed against _lastWhatsOnHtml to preserve scrollLeft)
  _renderWhatsOnStrip() {
    const el = this.shadowRoot.getElementById('hm-whatson');
    if (!el) return;
    const activeDevs = [];
    Object.values(this._deviceById).forEach((dev) => {
      if (dev.kind === 'camera' || dev.kind === 'powerwall') return;
      if (this._isDeviceActive(dev)) activeDevs.push(dev);
    });

    const html = !activeDevs.length
      ? `
        <div class="hm-whatson-label">✨ What's On Right Now:</div>
        <span style="font-size:12px;color:#94a3b8;">All lights, TVs, speakers &amp; appliances are currently off or docked. Tap any 3D room or orb below to switch it on!</span>
      `
      : `
      <div class="hm-whatson-label">⚡ Active Now (${activeDevs.length}):</div>
      ${activeDevs
        .map((d) => {
          const isMedia = ['tv', 'roku', 'speaker'].includes(d.kind);
          const sum = this._getDeviceStatusSummary(d);
          return `
            <button type="button" class="hm-whatson-chip ${isMedia ? 'media' : ''}" data-dev-chip="${d.id}">
              <span>${d.icon}</span>
              <span>${d.name}</span>
              <span style="opacity:0.8;font-size:10.5px;">(${sum})</span>
            </button>
          `;
        })
        .join('')}
    `;
    if (this._lastWhatsOnHtml !== html) {
      const prevLeft = el.scrollLeft || 0;
      this._lastWhatsOnHtml = html;
      el.innerHTML = html;
      if (prevLeft) el.scrollLeft = prevLeft;
    }
  }

  // Render the room-presence panel when real presence sensors are discovered in HA
  _renderPeoplePanel() {
    const el = this.shadowRoot.getElementById('hm-people-panel');
    if (!el) return;
    const people = this._peopleResolved || [];
    const sensorCount = (this._discoveredPresenceSensors || []).length;
    if (sensorCount === 0) {
      el.style.display = 'none';
      return;
    }
    el.style.display = '';

    const html = `
      <div class="hm-panel-hdr">
        <div class="hm-panel-title">
          <span>👥 Who Is In Which Room</span>
          <span style="font-size:11px;color:#38bdf8;font-weight:700;">
            ${sensorCount > 0 ? `(${sensorCount} Sensor${sensorCount === 1 ? '' : 's'})` : '(Live + Pinning)'}
          </span>
        </div>
        <button type="button" class="hm-mini-btn" data-action="open-people">⚙️ Assign / Setup</button>
      </div>
      <div class="hm-people-grid">
        ${people
          .map(
            (p) => `
          <div class="hm-person-card" data-person-card="${p.id}">
            <div class="hm-person-av" style="border-color:${p.color};">${p.avatar}</div>
            <div class="hm-person-meta">
              <div class="hm-person-name">${p.name} ${p.isPinned ? '📌' : ''}</div>
              <div class="hm-person-loc" style="color:${p.isHome ? p.color : '#94a3b8'};">${p.status}</div>
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
    if (this._lastPeopleHtml !== html) {
      this._lastPeopleHtml = html;
      el.innerHTML = html;
    }
  }

  // Render room-by-room control cards for the active floor(s), preserving list scroll position across diffs
  _renderRoomsPanel() {
    const el = this.shadowRoot.getElementById('hm-rooms-panel');
    if (!el) return;

    const floorsToList =
      this._activeFloor === 'both'
        ? [this._floors.downstairs, this._floors.upstairs]
        : [this._floors[this._activeFloor] || this._floors.downstairs];

    const rooms = [];
    floorsToList.forEach((fl) => fl.rooms.forEach((rm) => rooms.push(rm)));

    const html = `
      <div class="hm-panel-hdr">
        <div class="hm-panel-title"><span>🛋️ Room-by-Room Controls (${rooms.length})</span></div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="hm-mini-btn" data-action="floor-all-on">💡 Floor ON</button>
          <button type="button" class="hm-mini-btn" data-action="floor-all-off">🌑 Floor OFF</button>
        </div>
      </div>
      <div class="hm-rooms-list">
        ${rooms
          .map((rm) => {
            const tel = this._getRoomTelemetry(rm);
            return `
              <div class="hm-room-card ${tel.isLit ? 'lit' : ''}">
                <div class="hm-room-card-hdr">
                  <div class="hm-room-card-title" data-open-room="${rm.id}">
                    <span>${rm.name}</span>
                    ${tel.tempVal !== null ? `<span style="font-size:11.5px;color:#38bdf8;">${tel.tempVal}°F</span>` : ''}
                    ${tel.humVal !== null ? `<span style="font-size:11.5px;color:#94a3b8;">${tel.humVal}%💧</span>` : ''}
                  </div>
                  <div style="display:flex;gap:6px;">
                    ${
                      tel.lightsTotal > 0
                        ? `<button type="button" class="hm-mini-btn ${tel.isLit ? 'lit' : ''}" data-toggle-room-lights="${rm.id}">
                            💡 ${tel.lightsOn}/${tel.lightsTotal}
                          </button>`
                        : ''
                    }
                    <button type="button" class="hm-mini-btn" data-open-room="${rm.id}">⋯</button>
                  </div>
                </div>
                <div class="hm-room-devs-wrap">
                  ${rm.devices
                    .map((dev) => {
                      const active = this._isDeviceActive(dev);
                      let chipCls = '';
                      if (active) {
                        if (dev.kind === 'light' || dev.kind === 'fan_light') chipCls = 'on-light';
                        else if (['tv', 'roku', 'speaker'].includes(dev.kind)) chipCls = 'on-media';
                        else chipCls = 'on-climate';
                      }
                      const sum = this._getDeviceStatusSummary(dev);
                      return `
                        <button type="button" class="hm-dev-chip ${chipCls}" data-dev-chip="${dev.id}">
                          <span>${dev.icon}</span>
                          <span>${dev.name}</span>
                          <span style="opacity:0.78;font-size:10.5px;">${sum}</span>
                          <span class="more-dots" data-chip-more="${dev.id}">⋯</span>
                        </button>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
    if (this._lastRoomsHtml !== html) {
      const prevRoomsList = el.querySelector('.hm-rooms-list');
      const prevScrollTop = prevRoomsList ? prevRoomsList.scrollTop : 0;
      this._lastRoomsHtml = html;
      el.innerHTML = html;
      const nextRoomsList = el.querySelector('.hm-rooms-list');
      if (nextRoomsList && prevScrollTop) nextRoomsList.scrollTop = prevScrollTop;
    }
  }

  // ============================================================================
  // MODALS (MORE OPTIONS FOR DEVICES, ROOMS, AND PEOPLE PRESENCE)
  // ============================================================================

  _openDeviceModal(entityId) {
    const dev = this._deviceById[entityId];
    if (!dev) return;
    this._modal = { type: 'device', entityId, dev };
    this._renderModal();
  }

  _openRoomModal(roomId) {
    const room = this._roomById[roomId];
    if (!room) return;
    this._modal = { type: 'room', roomId, room };
    this._renderModal();
  }

  _openPeopleModal() {
    this._modal = { type: 'people' };
    this._renderModal();
  }

  // Release any active <hub-camera-view> WebRTC/snapshot stream before switching targets or closing the modal
  _teardownModalCamera() {
    if (this._modalCamViewEl) {
      try {
        if (typeof this._modalCamViewEl.teardown === 'function') this._modalCamViewEl.teardown();
      } catch (_) {}
      if (this._modalCamViewEl.parentNode) {
        this._modalCamViewEl.parentNode.removeChild(this._modalCamViewEl);
      }
      this._modalCamViewEl = null;
    }
  }

  _closeModal(fromPortal = false) {
    this._modal = null;
    this._teardownModalCamera();
    if (!fromPortal && window.HubModal) {
      window.HubModal.closePortal('map-inspector', true);
    }
  }

  _getInspectorModalCss() {
    return `
      .hm-inspector-body {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .hm-inspector-sub {
        font-size: 12px;
        color: #94a3b8;
        font-weight: 600;
        margin-top: -4px;
      }
      .hm-ctrl-group {
        background: rgba(15, 23, 42, 0.88);
        border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 16px;
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .hm-ctrl-label {
        font-size: 11.5px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #94a3b8;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .hm-slider {
        width: 100%;
        accent-color: #38bdf8;
        height: 8px;
        cursor: pointer;
      }
      .hm-btn-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      .hm-act-btn {
        flex: 1 1 auto;
        min-width: 70px;
        padding: 9px 12px;
        border-radius: 12px;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.92);
        color: #f8fafc;
        font-size: 12.5px;
        font-weight: 700;
        cursor: pointer;
        text-align: center;
      }
      .hm-act-btn.primary {
        background: linear-gradient(135deg, #0284c7, #2563eb);
        border-color: #38bdf8;
        color: #fff;
      }
      .hm-act-btn.gold {
        background: linear-gradient(135deg, #ca8a04, #eab308);
        border-color: #fef08a;
        color: #0f172a;
      }
      .hm-color-swatch {
        width: 34px;
        height: 34px;
        border-radius: 50%;
        border: 2px solid rgba(255, 255, 255, 0.5);
        cursor: pointer;
      }
      .hm-mini-btn {
        padding: 5px 10px;
        border-radius: 9px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(30, 41, 59, 0.9);
        color: #e2e8f0;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
      }
      .hm-mini-btn.lit {
        background: rgba(250, 204, 21, 0.22);
        border-color: rgba(250, 204, 21, 0.65);
        color: #fef08a;
      }
      .hm-person-av {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 17px;
        background: rgba(30, 41, 59, 0.9);
        border: 2px solid #38bdf8;
        flex-shrink: 0;
      }
      .hm-cam-slot {
        width: 100%;
        border-radius: 14px;
        overflow: hidden;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: #020617;
      }
    `;
  }

  // Open or refresh the shared <hub-modal> portal ('map-inspector'), preserving scroll when updating the same target
  _renderModal() {
    if (!this._modal) {
      this._lastModalTargetKey = '';
      this._teardownModalCamera();
      if (window.HubModal) window.HubModal.closePortal('map-inspector', true);
      return;
    }
    if (!window.HubModal?.getPortal) return;

    let title = 'Inspector';
    let maxWidth = '540px';
    if (this._modal.type === 'device' && this._modal.dev) {
      title = `${this._modal.dev.icon} ${this._modal.dev.name}`;
    } else if (this._modal.type === 'room' && this._modal.room) {
      title = `🛋️ ${this._modal.room.name}`;
    } else if (this._modal.type === 'people') {
      title = '👥 3D Room Presence & Person Tracking';
      maxWidth = '600px';
    }

    const targetKey = `${this._modal.type}|${this._modal.entityId || ''}|${this._modal.roomId || ''}`;
    const portal = window.HubModal.getPortal('map-inspector', {
      title,
      maxWidth,
      extraCss: this._getInspectorModalCss(),
      onClose: () => this._closeModal(true),
    });
    if (!portal || !portal.bodyEl) return;

    const sameTargetOpen = Boolean(portal.isOpen && this._lastModalTargetKey === targetKey);
    const prevScroll = sameTargetOpen ? (portal.bodyEl.scrollTop || 0) : 0;
    if (!sameTargetOpen && typeof portal.resetScroll === 'function') {
      portal.resetScroll();
    }
    this._lastModalTargetKey = targetKey;

    if (this._modal.type === 'device') {
      this._renderDeviceInspectorModal(portal.bodyEl, this._modal.dev);
    } else if (this._modal.type === 'room') {
      this._renderRoomInspectorModal(portal.bodyEl, this._modal.room);
    } else if (this._modal.type === 'people') {
      this._renderPeopleInspectorModal(portal.bodyEl);
    }
    portal.open();
    if (sameTargetOpen && prevScroll > 0) {
      portal.bodyEl.scrollTop = prevScroll;
    }
  }

  // Render kind-specific controls inside the device inspector (borrows active camera WebRTC stream across re-renders, lazy-mounts HubAppliances cards)
  _renderDeviceInspectorModal(root, dev) {
    if (!dev) return;
    // Borrow any live WebRTC stream element for the same camera before replacing innerHTML so the feed stays uninterrupted
    let borrowedCamStream = null;
    if (dev.kind === 'camera' && this._modalCamViewEl && this._modalCamViewEl.entityId === dev.id) {
      borrowedCamStream = this._modalCamViewEl.detachStreamEl?.() || null;
      if (this._modalCamViewEl.parentNode) {
        this._modalCamViewEl.parentNode.removeChild(this._modalCamViewEl);
      }
    } else {
      this._teardownModalCamera();
    }

    const st = this._getEntityState(dev.id);
    const s = String(st?.state || 'unavailable').toLowerCase();
    const a = st?.attributes || {};
    const active = this._isDeviceActive(dev);

    let bodyHTML = '';

    if (dev.kind === 'light' || dev.kind === 'fan_light') {
      const isFanDom = dev.id.startsWith('fan.');
      const hasBrightness = window.HubControls ? window.HubControls.isDimmable(st, dev.id) : false;
      const briPct = window.HubControls ? window.HubControls.getBrightnessPct(st, dev.id) : (s === 'on' ? 100 : 0);
      const hasColor = window.HubControls ? window.HubControls.supportsColor(st, dev.id) : false;
      const lightOn = s === 'on';
      const pairedFanOn = dev.pairedFan ? String(this._getEntityState(dev.pairedFan)?.state || '').toLowerCase() === 'on' : false;

      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label">
            <span>Power State</span>
            <span style="color:${active ? '#fef08a' : '#94a3b8'};">${dev.pairedFan ? (lightOn && pairedFanOn ? 'LIGHT + FAN ON' : lightOn ? 'LIGHT ON' : pairedFanOn ? 'FAN ON' : 'OFF') : (active ? 'ON' : 'OFF')}</span>
          </div>
          <div class="hm-btn-row">
            ${
              dev.pairedFan
                ? `
              <button type="button" class="hm-act-btn ${lightOn ? 'gold' : 'primary'}" id="mdl-toggle-light-only">
                ${lightOn ? '💡 Light: ON' : '💡 Light: OFF'}
              </button>
              <button type="button" class="hm-act-btn ${pairedFanOn ? 'gold' : 'primary'}" id="mdl-toggle-fan-only">
                ${pairedFanOn ? '🌀 Fan: ON' : '🌀 Fan: OFF'}
              </button>
              <button type="button" class="hm-act-btn ${active ? 'gold' : ''}" id="mdl-toggle-power">
                ${active ? '🌑 Both Off' : '🚿 Both On'}
              </button>
            `
                : `
              <button type="button" class="hm-act-btn ${active ? 'gold' : 'primary'}" id="mdl-toggle-power">
                ${active ? '🌑 Turn Off' : '💡 Turn On'}
              </button>
            `
            }
            <button type="button" class="hm-act-btn" id="mdl-open-room">🛋️ All ${dev.roomName} Controls</button>
          </div>
        </div>
        ${
          hasBrightness
            ? `
          <div class="hm-ctrl-group">
            <div class="hm-ctrl-label"><span>${isFanDom ? 'Fan Speed' : 'Brightness Level'}</span><span id="mdl-bri-val">${briPct}%</span></div>
            <input type="range" class="hm-slider" id="mdl-bri-slider" min="1" max="100" value="${briPct}">
            <div class="hm-btn-row">
              ${[10, 25, 50, 75, 100].map((pct) => `<button type="button" class="hm-act-btn" data-bri-preset="${pct}">${pct}%</button>`).join('')}
            </div>
          </div>
        `
            : ''
        }
        ${
          hasColor
            ? `
          <div class="hm-ctrl-group">
            <div class="hm-ctrl-label"><span>Color &amp; Ambience Presets</span></div>
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              ${window.HubControls ? window.HubControls.renderColorSwatchesHtml('hm-color-swatch') : ''}
            </div>
          </div>
        `
            : ''
        }
      `;
    } else if (['tv', 'roku', 'speaker'].includes(dev.kind)) {
      const volPct = typeof a.volume_level === 'number' ? Math.round(a.volume_level * 100) : 35;
      const mediaTitle = a.media_title || a.app_name || a.source || st?.state || 'Idle';
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Now Playing / Source</span><span style="color:#38bdf8;">${s.toUpperCase()}</span></div>
          <div style="font-size:15px;font-weight:800;color:#f8fafc;">${mediaTitle}</div>
          <div class="hm-btn-row" style="margin-top:4px;">
            <button type="button" class="hm-act-btn" id="mdl-media-prev">⏮️ Prev</button>
            <button type="button" class="hm-act-btn primary" id="mdl-media-pp">⏯️ Play / Pause</button>
            <button type="button" class="hm-act-btn" id="mdl-media-next">⏭️ Next</button>
            <button type="button" class="hm-act-btn" id="mdl-media-power">⏻ Power Off</button>
          </div>
        </div>
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Speaker Volume</span><span id="mdl-vol-val">${volPct}%</span></div>
          <input type="range" class="hm-slider" id="mdl-vol-slider" min="0" max="100" value="${volPct}">
          <div class="hm-btn-row">
            ${[15, 30, 50, 70].map((v) => `<button type="button" class="hm-act-btn" data-vol-preset="${v}">${v}%</button>`).join('')}
          </div>
        </div>
        <div class="hm-ctrl-group">
          <div class="hm-btn-row">
            ${
              dev.kind === 'tv' || dev.kind === 'roku'
                ? `<button type="button" class="hm-act-btn primary" id="mdl-goto-roku">📺 Open Remote &amp; Headphones Hub</button>`
                : `<button type="button" class="hm-act-btn primary" id="mdl-goto-music">🎵 Open Whole-House Music Hub</button>`
            }
          </div>
        </div>
      `;
    } else if (dev.kind === 'humidifier') {
      const tgtHum = a.humidity || 50;
      const humSt = dev.humSensor ? this._getEntityState(dev.humSensor) : null;
      const curHum = humSt ? humSt.state : (a.current_humidity || '--');
      const mistSt = dev.mistEntity ? this._getEntityState(dev.mistEntity) : null;
      const curMist = mistSt && !Number.isNaN(Number.parseFloat(mistSt.state)) ? Math.round(Number.parseFloat(mistSt.state)) : 5;
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Room Humidity</span><span style="color:#10b981;">${curHum}% RH</span></div>
          <div class="hm-btn-row">
            <button type="button" class="hm-act-btn ${active ? 'gold' : 'primary'}" id="mdl-toggle-power">
              ${active ? '⏹️ Turn Off Humidifier' : '💨 Turn On Humidifier'}
            </button>
          </div>
        </div>
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Target Humidity</span><span id="mdl-hum-val">${tgtHum}%</span></div>
          <input type="range" class="hm-slider" id="mdl-hum-slider" min="30" max="80" value="${tgtHum}">
          <div class="hm-btn-row">
            ${[40, 45, 50, 55, 60].map((h) => `<button type="button" class="hm-act-btn" data-hum-preset="${h}">${h}%</button>`).join('')}
          </div>
        </div>
        ${
          dev.mistEntity
            ? `
          <div class="hm-ctrl-group">
            <div class="hm-ctrl-label"><span>Mist Level (1–9)</span><span>Level ${curMist}</span></div>
            <input type="range" class="hm-slider" id="mdl-mist-slider" min="1" max="9" value="${curMist}">
          </div>
        `
            : ''
        }
      `;
    } else if (dev.kind === 'climate') {
      const curTemp = a.current_temperature || '--';
      const tgtTemp = a.temperature || 70;
      const modes = a.hvac_modes || ['off', 'heat', 'cool', 'heat_cool'];
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Indoor Climate (${dev.roomName})</span><span style="color:#38bdf8;">Current: ${curTemp}°F</span></div>
          <div style="display:flex;align-items:center;justify-content:center;gap:18px;padding:6px 0;">
            <button type="button" class="hm-act-btn" id="mdl-temp-down" style="max-width:60px;font-size:18px;">➖</button>
            <div style="text-align:center;">
              <div style="font-size:28px;font-weight:900;color:#f8fafc;">${tgtTemp}°F</div>
              <div style="font-size:11.5px;color:#94a3b8;">Target Setpoint</div>
            </div>
            <button type="button" class="hm-act-btn" id="mdl-temp-up" style="max-width:60px;font-size:18px;">➕</button>
          </div>
        </div>
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>HVAC Mode</span></div>
          <div class="hm-btn-row">
            ${modes.map((m) => `<button type="button" class="hm-act-btn ${s === m ? 'primary' : ''}" data-hvac-mode="${m}">${m.toUpperCase().replace('_', '/')}</button>`).join('')}
          </div>
        </div>
      `;
    } else if (dev.kind === 'vacuum') {
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Roborock Status</span><span style="color:#a855f7;">${s.toUpperCase()}</span></div>
          <div class="hm-btn-row">
            <button type="button" class="hm-act-btn primary" id="mdl-vac-start">▶️ Start Clean</button>
            <button type="button" class="hm-act-btn" id="mdl-vac-pause">⏸️ Pause</button>
            <button type="button" class="hm-act-btn" id="mdl-vac-dock">🔌 Return to Dock</button>
          </div>
          <div class="hm-btn-row" style="margin-top:6px;">
            <button type="button" class="hm-act-btn primary" id="mdl-goto-cleaning">🧹 Open Full Roborock Cleaning Hub</button>
          </div>
        </div>
      `;
    } else if (dev.kind === 'camera') {
      const camMeta = window.HubCamera?.getMeta?.(dev.id, this._hass);
      const isBattery = Boolean(camMeta?.batteryPowered || camMeta?.onDemand);
      const pic = a.entity_picture ? `${a.entity_picture}&_ts=${Date.now()}` : '';
      const hasHubCam = Boolean(customElements.get('hub-camera-view'));
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label">
            <span>${isBattery ? 'On-Demand Camera Feed' : 'Live Camera Feed'}</span>
            <span style="color:#10b981;">${s.toUpperCase()}</span>
          </div>
          ${
            hasHubCam
              ? `<div class="hm-cam-slot" id="mdl-cam-slot"></div>`
              : pic
                ? `<img src="${pic}" style="width:100%;border-radius:14px;border:1px solid rgba(148,163,184,0.25);min-height:180px;object-fit:cover;background:#020617;" alt="${dev.name}">`
                : `<div style="padding:32px;text-align:center;color:#94a3b8;">Camera snapshot ready when active</div>`
          }
          <div class="hm-btn-row">
            <button type="button" class="hm-act-btn primary" id="mdl-cam-refresh">${hasHubCam ? (isBattery ? '▶️ Play / Reconnect' : '🔄 Reconnect Live') : '🔄 Refresh Snapshot'}</button>
            ${hasHubCam ? `<button type="button" class="hm-act-btn" id="mdl-cam-snap">📸 Snapshot</button>` : ''}
          </div>
        </div>
      `;
    } else if (dev.kind === 'lock') {
      const locked = s === 'locked';
      const offline = s === 'unavailable' || s === 'unknown';
      const batSt = dev.batterySensor ? this._getEntityState(dev.batterySensor) : null;
      const batPct = batSt && !Number.isNaN(Number.parseFloat(batSt.state)) ? `${Math.round(Number.parseFloat(batSt.state))}%` : '';
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label">
            <span>Door Lock Status</span>
            <span style="color:${offline ? '#94a3b8' : (locked ? '#34d399' : '#fbbf24')};">${offline ? 'Offline' : (locked ? '🔒 Locked & Secure' : '🔓 Unlocked')}${batPct ? ` · 🔋 ${batPct}` : ''}</span>
          </div>
          <div class="hm-btn-row">
            <button type="button" class="hm-act-btn primary" id="mdl-door-lock" ${offline ? 'disabled' : ''}>${offline ? 'Offline' : (locked ? '🔓 Unlock Door' : '🔒 Lock Door')}</button>
          </div>
        </div>
      `;
    } else if (dev.kind === 'tesla' || dev.kind === 'powerwall') {
      const bat = dev.batterySensor ? this._getEntityState(dev.batterySensor)?.state : st?.state;
      const rng = dev.rangeSensor ? this._getEntityState(dev.rangeSensor)?.state : '';
      const clm = dev.climateEntity ? this._getEntityState(dev.climateEntity)?.state : '';
      const chg = dev.chargeSwitch ? this._getEntityState(dev.chargeSwitch)?.state : '';
      bodyHTML = `
        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Telemetry</span><span style="color:#38bdf8;">${bat ? `${Math.round(Number.parseFloat(bat))}%` : ''} ${rng ? `· ${Math.round(Number.parseFloat(rng))} mi` : ''}</span></div>
          ${
            dev.kind === 'tesla'
              ? `
            <div class="hm-btn-row">
              <button type="button" class="hm-act-btn primary" id="mdl-tesla-lock">${s === 'unlocked' ? '🔒 Lock Vehicle' : '🔓 Unlock Vehicle'}</button>
              <button type="button" class="hm-act-btn" id="mdl-tesla-climate">❄️ Climate (${clm === 'off' ? 'Start' : 'Stop'})</button>
              <button type="button" class="hm-act-btn" id="mdl-tesla-charge">⚡ Charge (${chg === 'on' ? 'Stop' : 'Start'})</button>
            </div>
          `
              : ''
          }
          <div class="hm-btn-row" style="margin-top:6px;">
            <button type="button" class="hm-act-btn primary" id="mdl-goto-vehicles">🚘 Open Tesla Fleet &amp; Powerwall Hub</button>
          </div>
        </div>
      `;
    } else if (dev.kind === 'faucet' || dev.kind === 'dishwasher' || dev.kind === 'dehumidifier' || dev.kind === 'air_purifier' || dev.kind === 'smoke_detector') {
      bodyHTML = `<div id="mdl-appliance-slot"></div>`;
    }

    root.innerHTML = `
      <div class="hm-inspector-body">
        <div class="hm-inspector-sub">${dev.roomName} · ${dev.id}</div>
        ${bodyHTML}
      </div>
    `;

    this._modalApplianceEl = null;
    if (dev.kind === 'faucet' || dev.kind === 'dishwasher' || dev.kind === 'dehumidifier' || dev.kind === 'air_purifier' || dev.kind === 'smoke_detector') {
      const slot = root.querySelector('#mdl-appliance-slot');
      const mountShared = () => {
        if (!slot || !slot.isConnected) return;
        slot.innerHTML = '';
        if (dev.kind === 'faucet' && window.HubAppliances?.createFaucetCard) {
          const el = window.HubAppliances.createFaucetCard(this._hass, { id: dev.id, name: dev.name });
          slot.appendChild(el);
          this._modalApplianceEl = el;
        } else if (dev.kind === 'dishwasher' && window.HubAppliances?.createDishwasherCard) {
          const el = window.HubAppliances.createDishwasherCard(this._hass, {
            name: dev.name,
            power: dev.powerEntity,
            machineState: dev.id,
            jobState: dev.jobState,
            completionTime: dev.completionTime,
            remoteControl: dev.remoteControl,
            cycle: dev.cycleEntity,
            powerW: dev.powerW,
            startBtn: dev.startBtn,
            pauseBtn: dev.pauseBtn,
            resumeBtn: dev.resumeBtn,
            cancelBtn: dev.cancelBtn,
            cancelDrainBtn: dev.cancelDrainBtn,
            sanitize: dev.sanitizeSwitch,
            highTemp: dev.highTempSwitch,
            speedBooster: dev.speedBoosterSwitch,
          });
          slot.appendChild(el);
          this._modalApplianceEl = el;
        } else if (dev.kind === 'dehumidifier' && window.HubAppliances?.createDehumidifierCard) {
          const el = window.HubAppliances.createDehumidifierCard(this._hass, {
            id: dev.id,
            name: dev.name,
            humSensor: dev.humSensor,
            tempSensor: dev.tempSensor,
            tankFull: dev.tankFull,
            tankLevel: dev.tankLevel,
            filterCleaning: dev.filterCleaning,
            fanSpeed: dev.fanSpeed,
            waterLevelSetting: dev.waterLevelSetting,
            pumpSwitch: dev.pumpSwitch,
            childLock: dev.childLock,
            promptTone: dev.promptTone,
          });
          slot.appendChild(el);
          this._modalApplianceEl = el;
        } else if (dev.kind === 'air_purifier' && window.HubAppliances?.createAirPurifierCard) {
          const el = window.HubAppliances.createAirPurifierCard(this._hass, {
            id: dev.id,
            name: dev.name,
            iaqSensor: dev.iaqSensor,
            pm10Sensor: dev.pm10Sensor,
            preFilter: dev.preFilter,
            max2Filter: dev.max2Filter,
            lightSwitch: dev.lightSwitch,
            timerSelect: dev.timerSelect,
            timerRemaining: dev.timerRemaining,
            sensitivitySelect: dev.sensitivitySelect,
            washFreqSelect: dev.washFreqSelect,
          });
          slot.appendChild(el);
          this._modalApplianceEl = el;
        } else if (dev.kind === 'smoke_detector' && window.HubAppliances?.createSmokeDetectorCard) {
          const el = window.HubAppliances.createSmokeDetectorCard(this._hass, {
            id: dev.id,
            name: dev.name,
            smokeAlarm: dev.smokeAlarm,
            coAlarm: dev.coAlarm,
            connectivity: dev.connectivity,
            batteryLow: dev.batteryLow,
            malfunction: dev.malfunction,
            endOfLife: dev.endOfLife,
            testMode: dev.testMode,
            silenced: dev.silenced,
            earlyWarning: dev.earlyWarning,
            batteryStatus: dev.batteryStatus,
            powerSource: dev.powerSource,
            lastSeen: dev.lastSeen,
          });
          slot.appendChild(el);
          this._modalApplianceEl = el;
        }
      };
      if (window.HubAppliances) {
        mountShared();
      } else if (slot) {
        slot.innerHTML = `<div style="padding:14px;color:#94a3b8;font-size:12.5px;">Loading ${dev.name} controls…</div>`;
        if (!document.getElementById('hub-appliances-lazy')) {
          const s = document.createElement('script');
          s.id = 'hub-appliances-lazy';
          s.src = '/local/hub/core/hub-appliances.js?v=5';
          s.onload = mountShared;
          (document.head || document.documentElement).appendChild(s);
        } else {
          document.getElementById('hub-appliances-lazy').addEventListener('load', mountShared, { once: true });
        }
      }
    }

    if (dev.kind === 'camera' && customElements.get('hub-camera-view')) {
      const slot = root.querySelector('#mdl-cam-slot');
      if (slot) {
        if (this._modalCamViewEl && this._modalCamViewEl.entityId === dev.id) {
          this._modalCamViewEl.hass = this._hass;
          slot.appendChild(this._modalCamViewEl);
          if (borrowedCamStream) this._modalCamViewEl.attachStreamEl?.(borrowedCamStream);
        } else {
          this._teardownModalCamera();
          const camView = document.createElement('hub-camera-view');
          camView.entityId = dev.id;
          camView.mode = 'live';
          camView.controls = true;
          camView.muted = true;
          camView.showHud = true;
          camView.hass = this._hass;
          slot.appendChild(camView);
          this._modalCamViewEl = camView;
        }
      }
    }

    root.querySelector('#mdl-toggle-power')?.addEventListener('click', async () => {
      await this._handleDeviceQuickToggle(dev);
      this._renderModal();
    });
    root.querySelector('#mdl-toggle-light-only')?.addEventListener('click', async () => {
      const cur = String(this._getEntityState(dev.id)?.state || '').toLowerCase();
      const next = cur === 'on' ? 'off' : 'on';
      const dom = dev.id.split('.')[0];
      this._optimistic[dev.id] = { state: next, ts: Date.now() };
      this._refreshAllStates();
      this._renderModal();
      this._showToast(`${next === 'on' ? '💡 Turned ON' : '🌑 Turned OFF'} Shower Light`);
      await this._hass.callService(dom, next === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.id });
    });
    root.querySelector('#mdl-toggle-fan-only')?.addEventListener('click', async () => {
      if (!dev.pairedFan) return;
      const cur = String(this._getEntityState(dev.pairedFan)?.state || '').toLowerCase();
      const next = cur === 'on' ? 'off' : 'on';
      const dom = dev.pairedFan.split('.')[0];
      this._optimistic[dev.pairedFan] = { state: next, ts: Date.now() };
      this._refreshAllStates();
      this._renderModal();
      this._showToast(`${next === 'on' ? '🌀 Turned ON' : '🌑 Turned OFF'} ${dev.pairedFanName || 'Exhaust Fan'}`);
      await this._hass.callService(dom, next === 'on' ? 'turn_on' : 'turn_off', { entity_id: dev.pairedFan });
    });
    root.querySelector('#mdl-open-room')?.addEventListener('click', () => this._openRoomModal(dev.roomId));

    const briSlider = root.querySelector('#mdl-bri-slider');
    if (briSlider) {
      briSlider.addEventListener('input', () => {
        const lbl = root.querySelector('#mdl-bri-val');
        if (lbl) lbl.textContent = `${briSlider.value}%`;
      });
      briSlider.addEventListener('change', async () => {
        const pct = Number.parseInt(briSlider.value, 10);
        const isFanDom = dev.id.startsWith('fan.');
        this._optimistic[dev.id] = { state: 'on', ts: Date.now(), attrs: isFanDom ? { percentage: pct } : { brightness: Math.round((pct / 100) * 255) } };
        this._refreshAllStates();
        this._showToast(`${isFanDom ? '🌀' : '💡'} ${dev.name} → ${pct}%`);
        if (isFanDom) {
          await this._hass.callService('fan', 'set_percentage', { entity_id: dev.id, percentage: pct });
        } else {
          await this._hass.callService('light', 'turn_on', { entity_id: dev.id, brightness_pct: pct });
        }
      });
    }
    root.querySelectorAll('[data-bri-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pct = Number.parseInt(btn.getAttribute('data-bri-preset'), 10);
        const isFanDom = dev.id.startsWith('fan.');
        this._optimistic[dev.id] = { state: 'on', ts: Date.now(), attrs: isFanDom ? { percentage: pct } : { brightness: Math.round((pct / 100) * 255) } };
        this._refreshAllStates();
        this._renderModal();
        this._showToast(`${isFanDom ? '🌀' : '💡'} ${dev.name} → ${pct}%`);
        if (isFanDom) {
          await this._hass.callService('fan', 'set_percentage', { entity_id: dev.id, percentage: pct });
        } else {
          await this._hass.callService('light', 'turn_on', { entity_id: dev.id, brightness_pct: pct });
        }
      });
    });
    root.querySelectorAll('[data-rgb]').forEach((sw) => {
      sw.addEventListener('click', async () => {
        const rgb = sw.getAttribute('data-rgb').split(',').map((n) => Number.parseInt(n, 10));
        this._optimistic[dev.id] = { state: 'on', ts: Date.now(), attrs: { rgb_color: rgb } };
        this._refreshAllStates();
        this._showToast(`🎨 Updated ${dev.name} color`);
        await this._hass.callService('light', 'turn_on', { entity_id: dev.id, rgb_color: rgb });
      });
    });

    root.querySelector('#mdl-media-pp')?.addEventListener('click', () => this._handleDeviceQuickToggle(dev));
    root.querySelector('#mdl-media-prev')?.addEventListener('click', () => this._hass.callService('media_player', 'media_previous_track', { entity_id: dev.id }));
    root.querySelector('#mdl-media-next')?.addEventListener('click', () => this._hass.callService('media_player', 'media_next_track', { entity_id: dev.id }));
    root.querySelector('#mdl-media-power')?.addEventListener('click', async () => {
      this._optimistic[dev.id] = { state: 'off', ts: Date.now() };
      this._refreshAllStates();
      await this._hass.callService('media_player', 'turn_off', { entity_id: dev.id });
    });

    const volSlider = root.querySelector('#mdl-vol-slider');
    if (volSlider) {
      volSlider.addEventListener('input', () => {
        const lbl = root.querySelector('#mdl-vol-val');
        if (lbl) lbl.textContent = `${volSlider.value}%`;
      });
      volSlider.addEventListener('change', async () => {
        const v = Number.parseInt(volSlider.value, 10) / 100;
        this._showToast(`🔊 ${dev.name} volume → ${volSlider.value}%`);
        await this._hass.callService('media_player', 'volume_set', { entity_id: dev.id, volume_level: v });
      });
    }
    root.querySelectorAll('[data-vol-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pct = Number.parseInt(btn.getAttribute('data-vol-preset'), 10);
        this._showToast(`🔊 ${dev.name} volume → ${pct}%`);
        await this._hass.callService('media_player', 'volume_set', { entity_id: dev.id, volume_level: pct / 100 });
      });
    });

    root.querySelector('#mdl-goto-roku')?.addEventListener('click', () => {
      this._closeModal();
      this._navigatePath('/dashboard-roku');
    });
    root.querySelector('#mdl-goto-music')?.addEventListener('click', () => {
      this._closeModal();
      this._navigatePath('/dashboard-music');
    });
    root.querySelector('#mdl-goto-cleaning')?.addEventListener('click', () => {
      this._closeModal();
      this._navigatePath('/dashboard-cleaning');
    });
    root.querySelector('#mdl-goto-vehicles')?.addEventListener('click', () => {
      this._closeModal();
      this._navigatePath('/dashboard-vehicles');
    });

    const humSlider = root.querySelector('#mdl-hum-slider');
    if (humSlider) {
      humSlider.addEventListener('change', async () => {
        const h = Number.parseInt(humSlider.value, 10);
        this._showToast(`💨 ${dev.name} target → ${h}%`);
        await this._hass.callService('humidifier', 'set_humidity', { entity_id: dev.id, humidity: h });
      });
    }
    root.querySelectorAll('[data-hum-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const h = Number.parseInt(btn.getAttribute('data-hum-preset'), 10);
        this._showToast(`💨 ${dev.name} target → ${h}%`);
        await this._hass.callService('humidifier', 'set_humidity', { entity_id: dev.id, humidity: h });
      });
    });
    const mistSlider = root.querySelector('#mdl-mist-slider');
    if (mistSlider && dev.mistEntity) {
      mistSlider.addEventListener('change', async () => {
        const lv = Number.parseInt(mistSlider.value, 10);
        this._showToast(`💨 ${dev.name} mist → Level ${lv}`);
        await this._hass.callService('number', 'set_value', { entity_id: dev.mistEntity, value: lv });
      });
    }

    root.querySelector('#mdl-temp-down')?.addEventListener('click', async () => {
      const cur = Number(a.temperature || 70) - 1;
      this._showToast(`🌡️ ${dev.name} → ${cur}°F`);
      await this._hass.callService('climate', 'set_temperature', { entity_id: dev.id, temperature: cur });
    });
    root.querySelector('#mdl-temp-up')?.addEventListener('click', async () => {
      const cur = Number(a.temperature || 70) + 1;
      this._showToast(`🌡️ ${dev.name} → ${cur}°F`);
      await this._hass.callService('climate', 'set_temperature', { entity_id: dev.id, temperature: cur });
    });
    root.querySelectorAll('[data-hvac-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const m = btn.getAttribute('data-hvac-mode');
        this._showToast(`🌡️ ${dev.name} mode → ${m.toUpperCase()}`);
        await this._hass.callService('climate', 'set_hvac_mode', { entity_id: dev.id, hvac_mode: m });
      });
    });

    root.querySelector('#mdl-vac-start')?.addEventListener('click', () => this._hass.callService('vacuum', 'start', { entity_id: dev.id }));
    root.querySelector('#mdl-vac-pause')?.addEventListener('click', () => this._hass.callService('vacuum', 'pause', { entity_id: dev.id }));
    root.querySelector('#mdl-vac-dock')?.addEventListener('click', () => this._hass.callService('vacuum', 'return_to_base', { entity_id: dev.id }));
    root.querySelector('#mdl-cam-refresh')?.addEventListener('click', () => {
      if (this._modalCamViewEl) {
        this._modalCamViewEl.mode = 'live';
        this._modalCamViewEl.reconnect();
      } else {
        this._renderModal();
      }
    });
    root.querySelector('#mdl-cam-snap')?.addEventListener('click', () => {
      if (this._modalCamViewEl) {
        this._modalCamViewEl.mode = 'snapshot';
        this._modalCamViewEl.paused = false;
        this._modalCamViewEl.refreshSnapshot();
      }
    });

    root.querySelector('#mdl-door-lock')?.addEventListener('click', () => this._handleDeviceQuickToggle(dev));
    root.querySelector('#mdl-tesla-lock')?.addEventListener('click', () => this._handleDeviceQuickToggle(dev));
    root.querySelector('#mdl-tesla-climate')?.addEventListener('click', async () => {
      if (!dev.climateEntity) return;
      const clmSt = this._getEntityState(dev.climateEntity)?.state;
      await this._hass.callService('climate', clmSt === 'off' ? 'turn_on' : 'turn_off', { entity_id: dev.climateEntity });
      this._showToast(`❄️ Toggled ${dev.name} climate`);
    });
    root.querySelector('#mdl-tesla-charge')?.addEventListener('click', async () => {
      if (!dev.chargeSwitch) return;
      await this._hass.callService('switch', 'toggle', { entity_id: dev.chargeSwitch });
      this._showToast(`⚡ Toggled ${dev.name} charging`);
    });
  }

  // Render the room-level inspector with bulk light controls, per-device toggles/sliders, and manual person room pins
  _renderRoomInspectorModal(root, room) {
    if (!room) return;
    const tel = this._getRoomTelemetry(room);

    root.innerHTML = `
      <div class="hm-inspector-body">
        <div class="hm-inspector-sub">
          ${tel.lightsOn}/${tel.lightsTotal} Lights On
          ${tel.tempVal !== null ? ` · ${tel.tempVal}°F` : ''}
          ${tel.humVal !== null ? ` · ${tel.humVal}% RH` : ''}
        </div>

        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Room Quick Actions</span></div>
          <div class="hm-btn-row">
            <button type="button" class="hm-act-btn gold" id="rm-all-on">💡 All Lights ON</button>
            <button type="button" class="hm-act-btn" id="rm-all-off">🌑 All Lights OFF</button>
          </div>
        </div>

        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>Devices in ${room.name} (${room.devices.length})</span></div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${room.devices
              .map((dev) => {
                const active = this._isDeviceActive(dev);
                const sum = this._getDeviceStatusSummary(dev);
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:12px;background:rgba(30,41,59,0.88);border:1px solid ${active ? 'rgba(250,204,21,0.55)' : 'rgba(148,163,184,0.2)'};">
                    <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                      <span style="font-size:17px;">${dev.icon}</span>
                      <div style="min-width:0;">
                        <div style="font-size:13px;font-weight:700;color:#f8fafc;">${dev.name}</div>
                        <div style="font-size:11px;color:${active ? '#fef08a' : '#94a3b8'};">${sum}</div>
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-shrink:0;">
                      <button type="button" class="hm-mini-btn ${active ? 'lit' : ''}" data-rm-toggle="${dev.id}">${active ? 'ON' : 'OFF'}</button>
                      <button type="button" class="hm-mini-btn" data-rm-inspect="${dev.id}">Sliders ⋯</button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label"><span>📍 Place 3D Person Avatar in ${room.name}</span></div>
          <div class="hm-btn-row">
            ${this._peopleCatalog
              .map((p) => {
                const isHere = (this._peopleResolved || []).find((x) => x.id === p.id)?.roomId === room.id;
                return `<button type="button" class="hm-act-btn ${isHere ? 'primary' : ''}" data-pin-person="${p.id}">${p.avatar} ${p.name} ${isHere ? '✓' : ''}</button>`;
              })
              .join('')}
          </div>
        </div>
      </div>
    `;

    root.querySelector('#rm-all-on')?.addEventListener('click', () => this._toggleAllRoomLights(room.id, true));
    root.querySelector('#rm-all-off')?.addEventListener('click', () => this._toggleAllRoomLights(room.id, false));

    root.querySelectorAll('[data-rm-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const dev = this._deviceById[btn.getAttribute('data-rm-toggle')];
        await this._handleDeviceQuickToggle(dev);
        this._renderModal();
      });
    });
    root.querySelectorAll('[data-rm-inspect]').forEach((btn) => {
      btn.addEventListener('click', () => this._openDeviceModal(btn.getAttribute('data-rm-inspect')));
    });
    root.querySelectorAll('[data-pin-person]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-pin-person');
        const curOv = (this._presenceStore.overrides || {})[pid];
        void this._setPersonRoomOverride(pid, curOv === room.id ? 'auto' : room.id).catch(() => {});
      });
    });
  }

  // Render the presence configuration modal with per-person room override selectors and detected sensor diagnostics
  _renderPeopleInspectorModal(root) {
    const people = this._peopleResolved || [];
    const allRooms = Object.values(this._roomById);
    const discovered = this._discoveredPresenceSensors || [];

    root.innerHTML = `
      <div class="hm-inspector-body">
        <div class="hm-inspector-sub">
          Who is in which room on every floor · Live 3D Avatars
        </div>

        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label">
            <span>Family Members (Assign Room or Auto Sensor)</span>
            <button type="button" class="hm-mini-btn" id="btn-reset-all-auto">🔄 All Auto</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${people
              .map((p) => {
                const curOv = (this._presenceStore.overrides || {})[p.id] || 'auto';
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 11px;border-radius:12px;background:rgba(30,41,59,0.88);border:1px solid rgba(148,163,184,0.22);flex-wrap:wrap;">
                    <div style="display:flex;align-items:center;gap:10px;">
                      <div class="hm-person-av" style="border-color:${p.color};">${p.avatar}</div>
                      <div>
                        <div style="font-size:13.5px;font-weight:800;color:#f8fafc;">${p.name}</div>
                        <div style="font-size:11.5px;color:${p.color};">${p.status} · <span style="color:#94a3b8;">${p.source}</span></div>
                      </div>
                    </div>
                    <select data-person-room-select="${p.id}" style="background:#0f172a;color:#f8fafc;border:1px solid #38bdf8;border-radius:10px;padding:7px 10px;font-size:12px;font-weight:700;cursor:pointer;">
                      <option value="auto" ${curOv === 'auto' ? 'selected' : ''}>🤖 Auto (Sensor / Smart)</option>
                      <option value="away" ${curOv === 'away' ? 'selected' : ''}>🚗 Away</option>
                      ${allRooms.map((rm) => `<option value="${rm.id}" ${curOv === rm.id ? 'selected' : ''}>📍 ${rm.name}</option>`).join('')}
                    </select>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="hm-ctrl-group">
          <div class="hm-ctrl-label">
            <span>📡 Room Presence Hardware Status</span>
            <span style="color:#10b981;">${discovered.length > 0 ? `${discovered.length} Sensor(s) Linked` : 'Plug-and-Play Ready'}</span>
          </div>
          <div style="font-size:12px;color:#cbd5e1;line-height:1.5;">
            This 3D dollhouse automatically binds to room-level presence sensors as soon as they are added:
            <ul style="margin:6px 0 0;padding-left:18px;color:#94a3b8;">
              <li><b>ESP32 Bluetooth Proxies + Bermuda BLE</b>: Tracks configured phones &amp; smartwatches room-by-room (<code>sensor.*_room_presence</code> / <code>sensor.bermuda_*</code>).</li>
              <li><b>mmWave Presence Sensors (Aqara FP2 / Everything Presence)</b>: Auto-detects <code>binary_sensor.&lt;room&gt;_presence</code> or <code>binary_sensor.&lt;room&gt;_occupancy</code> in every room.</li>
            </ul>
          </div>
        </div>
      </div>
    `;

    root.querySelector('#btn-reset-all-auto')?.addEventListener('click', async () => {
      this._presenceStore.overrides = {};
      try {
        localStorage.removeItem('hub_house_3d_map_v1');
      } catch (_) {}
      this._refreshAllStates();
      this._renderModal();
      this._showToast('🤖 All family members set to Auto Sensor / Smart Detection');
      await this._fetchBackendStore({ cmd: 'reset_all' });
    });
    root.querySelectorAll('[data-person-room-select]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const pid = sel.getAttribute('data-person-room-select');
        void this._setPersonRoomOverride(pid, sel.value).catch(() => {});
      });
    });
  }

  _navigatePath(path) {
    this._navigate(path);
  }
}

// ============================================================================
// CARD REGISTRATION & LIVE HOT-UPGRADE HANDLER
// ============================================================================
const HOUSE_MAP_VER = 61;
window.HubCore.registerCard(
  'unified-house-3d-map',
  UnifiedHouse3DMap,
  HOUSE_MAP_VER,
  {
    name: 'Unified 3D House Map & Presence Hub',
    description: 'True 3D WebGL architectural dollhouse with real 3D furniture, dynamic room lighting, and live room presence.',
  },
  (el) => {
    if (el._rafId) {
      cancelAnimationFrame(el._rafId);
      el._rafId = null;
    }
    if (el._pollInterval) {
      clearInterval(el._pollInterval);
      el._pollInterval = null;
    }
    if (typeof el._teardownModalCamera === 'function') el._teardownModalCamera();
    el._houseMapVersion = HOUSE_MAP_VER;
    el._showPeople = false;
    el._rendered = false;
    el._texCache = null;
    el._lastActivationTs = 0;
    el._suppressClickUntil = 0;
    el._initCatalog();
    el.connectedCallback();
    if (el._hass) el._refreshAllStates();
  }
);
